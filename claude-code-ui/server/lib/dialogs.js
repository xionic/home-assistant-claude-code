/*
 * AskUserQuestion.
 *
 * The SDK's own dialog transport (`onUserDialog`) is never actually reached for
 * this tool: the call completes inside the CLI subprocess with a canned "The
 * user did not answer the questions." and no request_user_dialog is ever sent,
 * whatever `toolConfig.askUserQuestion` declares. That is why the tool used to
 * be disallowed outright.
 *
 * It is driven by hand instead: intercept the call before it runs, put the
 * question to the browser, and turn whatever comes back into a *denial* whose
 * message is the user's answer. `canUseTool` has no "succeeded with this result"
 * shape, and a denial's message is what reaches the model as the tool result —
 * verified live: the model reads it as the answer and carries on normally.
 *
 * Pending questions are module-level, not per-connection: a question belongs to
 * the run (and so to its chat), so any tab viewing that chat may answer it and a
 * tab that opens the chat later is shown the one still waiting.
 */
import { randomUUID } from 'crypto';
import { toSession } from './broadcast.js';
import { notify, clearAttention } from './notify.js';
import { getRun, chatLabel, sessionsChanged } from './runs.js';

export const pendingDialogs = new Map();   // id → { payload, resolve, sessionId }

export function formatQuestionDenial(toolInput, result) {
  if (!result || (!result.answers && !Array.isArray(result.byIndex))) {
    return {
      behavior: 'deny',
      message: 'The user closed the question dialog without answering. Ask again if you still need the answer, ' +
        'or carry on using your best judgement.',
    };
  }
  const questions = toolInput.questions || [];
  // Headers are short chip labels and can repeat ("Light", "Light"), or be
  // missing; keyed by header, the second answer overwrote the first and Claude
  // was told it twice (BH-010). `byIndex` (one entry per question, in order) is
  // what the browser sends now; `answers` by header stays for an older tab.
  const byIndex = Array.isArray(result.byIndex) ? result.byIndex : null;
  const count = new Map();
  for (const q of questions) count.set(q.header, (count.get(q.header) || 0) + 1);
  const lines = questions.map((q, i) => {
    const a = byIndex ? byIndex[i] : result.answers?.[q.header];
    const text = Array.isArray(a) ? a.join(', ') : (a || '(no answer given)');
    // An ambiguous header gets its question alongside, so each answer is tied
    // to what was asked.
    const label = q.header && count.get(q.header) === 1 ? q.header
      : `${q.header || 'Question ' + (i + 1)} (${q.question || ''})`;
    return `- ${label}: ${text}`;
  });
  return { behavior: 'deny', message: `The user answered your question(s):\n${lines.join('\n')}` };
}

/**
 * Put a question to whoever is connected and wait — however long that takes.
 * Resolves with the raw answer payload, or null if it was skipped or aborted.
 *
 * Deliberately waits even with nobody connected right now (an unattended
 * auto-continue resume, or a phone mid-reconnect): broadcast() to zero clients
 * is a no-op, and a client that connects later is shown every entry still
 * pending. The question is just as answerable in ten minutes, or tomorrow, as it
 * was the instant it was asked. The only things that end the wait are an answer,
 * Skip, or the run itself ending.
 */
export function askQuestion(toolInput, signal, sessionId) {
  return new Promise((resolve) => {
    const id = randomUUID();
    pendingDialogs.set(id, { payload: toolInput, resolve, sessionId });
    toSession(sessionId, { type: 'user_dialog', id, dialogKind: 'askUserQuestion', payload: toolInput });
    sessionsChanged();
    notify('question', {
      title: 'Claude has a question',
      message: (toolInput?.questions?.[0]?.question || toolInput?.questions?.[0]?.header || 'Waiting for your answer') +
        chatLabel(getRun(sessionId)),
    });
    signal?.addEventListener('abort', () => {
      if (pendingDialogs.delete(id)) {
        // Without telling the clients, the question would sit on screen as
        // still-waiting after Stop had already ended the turn.
        toSession(sessionId, { type: 'user_dialog_cancelled', id });
        if (!pendingDialogs.size) clearAttention();
        sessionsChanged();
        resolve(null);
      }
    }, { once: true });
  });
}

/** Answer a pending question. Returns false if it is no longer waiting. */
export function answerDialog(id, result) {
  const entry = pendingDialogs.get(id);
  if (!entry) return false;
  pendingDialogs.delete(id);
  toSession(entry.sessionId, { type: 'user_dialog_cancelled', id });   // close it on every other tab
  if (!pendingDialogs.size) clearAttention();
  sessionsChanged();
  entry.resolve(result || null);
  return true;
}

/**
 * The `auto` permission mode is SDK-native and has no canUseTool, so the same
 * interception happens as a PreToolUse hook — which runs in every mode and
 * short-circuits the tool before it executes.
 */
export async function askQuestionHook(input, _toolUseID, options, sessionId) {
  if (input?.tool_name !== 'AskUserQuestion') return { continue: true };
  const toolInput = input.tool_input || {};
  const answer = await askQuestion(toolInput, options?.signal, sessionId);
  const denial = formatQuestionDenial(toolInput, answer);
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denial.message,
    },
  };
}
