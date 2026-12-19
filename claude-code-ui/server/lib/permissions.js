/*
 * How a tool call gets approved: the /addon_configs guard, and the canUseTool
 * that backs the ask / acceptEdits / bypass / plan modes.
 *
 * Two mechanisms, deliberately. A PreToolUse *hook* is used for the
 * /addon_configs guard because it runs in **all** permission modes — including
 * `auto`, which has no canUseTool at all — and its deny short-circuits the tool
 * before it executes. canUseTool is used for anything the user should be asked
 * about, because only it can carry a decision back from the browser.
 */
import { randomUUID } from 'crypto';
import {
  ALLOW_ADDON_CONFIGS, ADDON_CONFIGS_PATH, ENABLE_ESPHOME, ESPHOME_CONFIG_DIR, EDIT_TOOLS,
} from './config.js';
import { log } from './log.js';
import { toSession } from './broadcast.js';
import { askQuestion, formatQuestionDenial, askQuestionHook, pendingDialogs } from './dialogs.js';
import { notify, clearAttention } from './notify.js';
import { sessionsChanged, chatLabel } from './runs.js';

/**
 * Render the SDK's suggested permission rules into a short human label for the
 * "Always" button (e.g. "Bash(git status:*)" or "Read").
 */
export function describeSuggestions(suggestions) {
  const rules = [];
  for (const s of suggestions || []) {
    if ((s.type === 'addRules' || s.type === 'replaceRules') && Array.isArray(s.rules)) {
      for (const r of s.rules) rules.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
    } else if (s.type === 'setMode') {
      rules.push(`mode: ${s.mode}`);
    }
  }
  return [...new Set(rules)].join(', ');
}

/**
 * When ESPHome is enabled, its config folder under /addon_configs is a
 * legitimate target even if broad access is off — but only that folder. A tool
 * call qualifies when *every* /addon_configs reference in it is inside that dir.
 */
export function touchesOnlyEsphome(blob) {
  if (!ENABLE_ESPHOME || !ESPHOME_CONFIG_DIR) return false;
  const refs = blob.match(/\/addon_configs\/[^"'\s)]+/g) || [];
  return refs.length > 0 && refs.every((r) => r === ESPHOME_CONFIG_DIR || r.startsWith(ESPHOME_CONFIG_DIR + '/'));
}

/**
 * Matching the absolute path in the serialized tool input catches Read/Edit/Write
 * (file_path), Glob/Grep (path) and Bash (command) uniformly; nothing under
 * /addon_configs is reachable from the /config cwd without naming that path.
 */
export function addonConfigsDenyHook(input) {
  const blob = JSON.stringify(input?.tool_input ?? '');
  if (!blob.includes(ADDON_CONFIGS_PATH)) return { continue: true };
  if (touchesOnlyEsphome(blob)) return { continue: true };
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'Access to /addon_configs (other apps’ configuration) is disabled. ' +
        'Turn on "Allow access to other app configs" in the app Configuration tab to enable it.',
    },
  };
}

// Registered only when access is disabled: with it enabled there is no guard to
// run, so this avoids a per-tool-call round trip to the subprocess.
const ADDON_CONFIGS_HOOK = ALLOW_ADDON_CONFIGS ? null : async (input) => addonConfigsDenyHook(input);

export const ADDON_CONFIGS_HOOKS = ADDON_CONFIGS_HOOK
  ? { PreToolUse: [{ hooks: [ADDON_CONFIGS_HOOK] }] }
  : undefined;

/*
 * The restart guard: Home Assistant is never restarted (or stopped, or its host
 * rebooted) without the user saying so, in ANY permission mode — Bypass and Auto
 * included. A restart takes every automation, dashboard and device offline for
 * a minute or so, and in a house that is not a reversible "tool call".
 *
 * It is a PreToolUse hook for the same reason the /addon_configs guard is: hooks
 * run in every mode, and `auto` has no canUseTool. Unlike that guard it does not
 * just deny — it puts a normal permission card in front of the user (promptUser)
 * and turns the answer into the hook's decision, so "yes" lets the call through
 * without a second prompt from canUseTool.
 *
 * The match is on the Bash command text, so it is a backstop, not a sandbox: a
 * script file that restarts HA without naming any of these in the command line
 * gets past it. The agent is also told, in ha-context.md and the skill, to ask
 * before restarting; this catches the times it doesn't.
 */
const RESTART_PATTERNS = [
  // Service calls: ha-tools call homeassistant restart, homeassistant.restart
  // via REST (/api/services/homeassistant/restart), or a call_service payload.
  [/\bha-tools(\.sh)?\b[^|;&\n]*\bcall\s+homeassistant[\s.]+(restart|stop)\b/i, 'calls homeassistant.$2'],
  [/services\/homeassistant\/(restart|stop)\b/i, 'calls homeassistant.$1'],
  [/["']domain["']\s*:\s*["']homeassistant["'][^}]*["']service["']\s*:\s*["'](restart|stop)["']/i, 'calls homeassistant.$1'],
  [/["']service["']\s*:\s*["'](restart|stop)["'][^}]*["']domain["']\s*:\s*["']homeassistant["']/i, 'calls homeassistant.$1'],
  // The Supervisor: `ha core restart`, or its REST endpoints.
  [/\bha\s+core\s+(restart|stop|rebuild|update)\b/i, 'ha core $1'],
  [/\bha\s+host\s+(reboot|shutdown)\b/i, 'ha host $1'],
  [/supervisor\/core\/(restart|stop|rebuild|update)\b/i, 'Supervisor core/$1'],
  [/supervisor\/host\/(reboot|shutdown)\b/i, 'Supervisor host/$1'],
  // Changing the HTTP server settings restarts Home Assistant immediately.
  [/\bha-tools(\.sh)?\b[^|;&\n]*\bhttp\s+set\b/i, 'changes the HTTP server settings, which restarts Home Assistant'],
  [/http\/config\/configure\b/i, 'changes the HTTP server settings, which restarts Home Assistant'],
];

/** Why a Bash command would restart Home Assistant, or null if it wouldn't. */
export function restartReason(command) {
  if (typeof command !== 'string') return null;
  for (const [re, why] of RESTART_PATTERNS) {
    const m = command.match(re);
    if (m) return why.replace(/\$(\d)/g, (_, n) => (m[n] || '').toLowerCase());
  }
  return null;
}

/** The PreToolUse hook; `run` is read at call time so a rekeyed chat still prompts in the right place. */
export async function restartGuardHook(input, _toolUseID, options, run) {
  if (input?.tool_name !== 'Bash') return { continue: true };
  const command = input.tool_input?.command;
  const why = restartReason(command);
  if (!why) return { continue: true };

  log('INFO', `restart guard: asking before a command that ${why}`);
  const decision = await promptUser(run, {
    toolName: 'Bash',
    input: input.tool_input,
    title: 'Restart Home Assistant?',
    description: `This command ${why}. Home Assistant will be offline for a minute or so.`,
    signal: options?.signal,
    guarded: true,
  });
  const allowed = decision === 'allow' || decision === 'always';
  log('INFO', `restart guard: ${allowed ? 'allowed' : decision}`);
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: allowed ? 'allow' : 'deny',
      permissionDecisionReason: allowed
        ? 'The user approved restarting Home Assistant.'
        : 'The user did not approve restarting Home Assistant. Do not restart it another way; ' +
          'tell the user what still needs a restart and let them decide when.',
    },
  };
}

/**
 * PreToolUse hooks for a run: the guard, plus the question interceptor in
 * `auto`. The question interceptor is scoped to AskUserQuestion by matcher —
 * every other tool call in `auto` mode used to round-trip through it too
 * (checking `tool_name !== 'AskUserQuestion'` and returning `{continue:true}`
 * unchanged), one more control-protocol message per call for nothing.
 */
export function hooksFor(run) {
  const pre = [];
  if (ADDON_CONFIGS_HOOK) pre.push({ hooks: [ADDON_CONFIGS_HOOK] });
  // Every mode: a restart is asked about even in Bypass and Auto.
  pre.push({ matcher: 'Bash', hooks: [(input, id, options) => restartGuardHook(input, id, options, run)] });
  if (run.permMode === 'auto') {
    pre.push({
      matcher: 'AskUserQuestion',
      hooks: [(input, id, options) => askQuestionHook(input, id, options, run.sessionId)],
    });
  }
  return { PreToolUse: pre };
}

/**
 * Pending permission prompts, keyed by request id — module-level, not
 * per-connection. A prompt belongs to the run that asked it, not to the socket
 * that happened to be open at the time: closing that tab (backgrounding the
 * app, a phone sleeping) must not auto-deny a tool call that is still
 * genuinely waiting on an answer, any more than an AskUserQuestion does (see
 * dialogs.js's pendingDialogs, which this mirrors). It also covers a headless
 * auto-continue resume, which has no originating socket at all: the same map,
 * answerable from any tab that connects.
 */
export const pendingPermissions = new Map();   // id → { toolName, req, resolve, sessionId, guarded }

/** Resolve a prompt the user answered, from any connected tab. */
export function resolvePermission(id, decision) {
  const entry = pendingPermissions.get(id);
  if (!entry) return false;
  pendingPermissions.delete(id);
  entry.resolve(decision);
  // The prompt is replayed to every tab viewing its chat (see ws-protocol.js's
  // sendView()), so answering it on one must dismiss it on the others too.
  toSession(entry.sessionId, { type: 'permission_resolved', id });
  clearIfSettled();
  sessionsChanged();
  return true;
}

/** The phone notification is about "something is waiting"; take it down once nothing is. */
function clearIfSettled() {
  if (!pendingPermissions.size && !pendingDialogs.size) clearAttention();
}

/**
 * Switching to a more permissive mode mid-prompt should not leave a card on
 * screen that the new mode would now allow — across every tab.
 */
export function resolvePromptsAllowedBy(mode, sessionId) {
  if (mode !== 'bypass' && mode !== 'acceptEdits') return;
  const permits = (toolName) => mode === 'bypass' || EDIT_TOOLS.has(toolName);

  for (const [id, entry] of pendingPermissions) {
    // A guarded prompt (a Home Assistant restart) asks in every mode, so a
    // mode switch must not answer it on the user's behalf.
    if (entry.sessionId !== sessionId || entry.guarded || !permits(entry.toolName)) continue;
    pendingPermissions.delete(id);
    entry.resolve('allow');
    toSession(sessionId, { type: 'permission_resolved', id });
  }
  clearIfSettled();
  sessionsChanged();
}

/**
 * Put one permission card in front of the user and wait for the answer:
 * 'allow' | 'always' | 'deny', or 'aborted' if the call's own signal fires first.
 *
 * Shared by canUseTool and the restart guard (a PreToolUse hook), so a guarded
 * call looks and behaves exactly like any other prompt: sent to every tab
 * viewing the chat, replayed to tabs that connect later, a phone notification,
 * and a wait that only an answer or an abort ends — a disconnecting tab does not.
 */
export function promptUser(run, { toolName, input, title, description, suggestions = [], signal, guarded = false }) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const req = {
      type: 'permission_request',
      id,
      toolName,
      input,
      title,
      description,
      canAlways: suggestions.length > 0,
      alwaysLabel: describeSuggestions(suggestions),
      sessionId: run.sessionId,
    };

    // Sent to every tab viewing the run's chat, not just the asking tab — the
    // prompt belongs to the run, not to whichever socket happened to be open
    // when it was raised, exactly like askQuestion(). A tab on another chat
    // does not see it (the sessions list flags the chat as waiting instead).
    toSession(run.sessionId, req);
    notify('permission', {
      title: 'Claude needs permission',
      message: (title || `Allow ${toolName}?`) + chatLabel(run),
    });

    // `req` is kept too (not just toolName/resolve) so a tab connecting
    // after the prompt was raised — not just one that was open for it — can
    // be shown the same card on replay (see ws-protocol.js's greet()).
    pendingPermissions.set(id, { toolName, req, resolve, sessionId: run.sessionId, guarded });
    sessionsChanged();
    // The only things that end the wait: an answer, or the call's own abort
    // signal (Stop, a new prompt, a session switch, or — for a backgrounded
    // run — the whole run finally ending). A disconnecting tab does not.
    signal?.addEventListener('abort', () => {
      if (pendingPermissions.delete(id)) {
        toSession(run.sessionId, { type: 'permission_resolved', id });
        clearIfSettled();
        sessionsChanged();
      }
      resolve('aborted');
    }, { once: true });
  });
}

/**
 * Build the canUseTool for one run.
 *
 * It reads `run.permMode` at call time rather than closing over the
 * mode it was built with, which is what makes switching modes mid-prompt take
 * effect immediately.
 */
export function makeCanUseTool(run) {
  return (toolName, input, options) => {
    // A question is Claude asking the human something, not an action needing
    // approval — it never reaches the permission modes below.
    if (toolName === 'AskUserQuestion') {
      return askQuestion(input, options.signal, run.sessionId).then((answer) => formatQuestionDenial(input, answer));
    }

    const mode = run.permMode;
    if (mode === 'bypass' || (mode === 'acceptEdits' && EDIT_TOOLS.has(toolName))) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    // Plan mode: the SDK restricts the model to read-only tools, so allow those
    // silently and only prompt when it proposes leaving plan mode. Only once
    // the SDK itself is in plan mode (`run.sdkPlan`): a chat switched to Plan
    // mid-run is not restricted until setPermissionMode() has gone through, and
    // auto-allowing there ran a Bash `rm` with no card at all (BH-008).
    if (mode === 'plan' && run.sdkPlan && toolName !== 'ExitPlanMode') {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }

    // The SDK hands us `suggestions`: permission rules that would stop it
    // asking again for this kind of call (e.g. Bash(git status:*)). Handing
    // them straight back as `updatedPermissions` on an allow is what makes a
    // decision stick to the *tool* rather than to this one call.
    const suggestions = Array.isArray(options.suggestions) ? options.suggestions : [];
    return promptUser(run, {
      toolName, input, title: options.title, description: options.description, suggestions, signal: options.signal,
    }).then((decision) => {
      if (decision === 'always' && suggestions.length) {
        log('INFO', `permission: always-allow ${describeSuggestions(suggestions)}`);
        return { behavior: 'allow', updatedInput: input, updatedPermissions: suggestions };
      }
      if (decision === 'always' || decision === 'allow') return { behavior: 'allow', updatedInput: input };
      return { behavior: 'deny', message: decision === 'aborted' ? 'Aborted' : 'Denied by user' };
    });
  };
}

/**
 * Change a running chat's permission mode, from the dropdown or a prompt that
 * joins the run. ask/acceptEdits/bypass need nothing more: canUseTool reads
 * `run.permMode` at call time. Plan is different, because its "allow silently"
 * is only safe while the SDK is restricting the model to read-only tools — so
 * entering or leaving it is passed to the live query, and `run.sdkPlan` follows
 * what the SDK has actually confirmed. Leaving plan drops it at once (the safe
 * direction: tools prompt again); entering it waits for the SDK. A run started
 * in `auto` has no canUseTool and keeps its classifier regardless.
 */
const MODES = new Set(['ask', 'default', 'plan', 'acceptEdits', 'bypass', 'auto']);

export function setRunMode(run, mode) {
  if (!MODES.has(mode) || mode === run.permMode) return;
  run.permMode = mode;
  if (run.startedMode === 'auto') return;
  const wantPlan = mode === 'plan';
  if (!wantPlan) run.sdkPlan = false;
  const q = run.q;
  if (!q?.setPermissionMode) return;
  q.setPermissionMode(wantPlan ? 'plan' : 'default').then(() => {
    // Still what the user wants? Another switch may have overtaken this one.
    if (run.permMode === mode) run.sdkPlan = wantPlan;
  }).catch((e) => log('WARN', `setPermissionMode(${mode}) on a running chat failed: ${e?.message || e}`));
}
