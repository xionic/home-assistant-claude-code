/*
 * stub-sdk — a scripted stand-in for `query()` from @anthropic-ai/claude-agent-sdk.
 *
 * The server is booted with `--import test/helpers/sdk-loader.mjs`, which
 * redirects the SDK specifier here. Production code is not modified to
 * accommodate this: from server/index.js's point of view it imported the real
 * package.
 *
 * A run is scripted as JSON (path in $STUB_SDK_SCENARIO). Each call to query()
 * consumes the next entry of `runs`; once they are exhausted a trivial
 * init → result run is replayed, so a test only has to script the turns it
 * actually cares about.
 *
 *   { "runs": [ { "steps": [ … ] } ] }
 *
 * Step kinds:
 *   { "text": "hello" }                  assistant text block
 *   { "emit": { …raw SDK event… } }      yielded verbatim
 *   { "tool": { name, input, id?,        full tool lifecycle: assistant tool_use,
 *               output?, isError? } }    then hooks → canUseTool, then the
 *                                        tool_result the decision implies
 *   { "hook": { tool_name, tool_input } } run PreToolUse hooks only
 *   { "contextUsage": { … } }            what the next getContextUsage() returns
 *   { "sleep": 250 }
 *   { "throw": "message" }               generator throws (post-result throws included)
 *
 * Per-run `contextUsageDelayMs` delays getContextUsage(), like a real control round-trip.
 * Per-run `setPermissionModeThrow` (string) makes setPermissionMode() reject.
 * Per-run `failBeforeInit` (string) throws before even system/init.
 * Per-run `models` (array) overrides the default supportedModels() catalog;
 * `modelsThrow` (string) makes that call reject instead, as an older CLI would.
 *
 * `{{SESSION_ID}}` anywhere in an emitted event is replaced with the run's
 * session id, so a scripted `result`/`init` matches what the server resumed.
 *
 * Everything the server hands the SDK, and every decision the SDK gets back, is
 * appended as JSONL to $STUB_SDK_RECORD — that is how tests assert on the
 * options the server built (suggestions, permissionMode, hooks, resume …)
 * without reaching into its internals.
 */
import { appendFileSync, readFileSync } from 'fs';

const SCENARIO_FILE = process.env.STUB_SDK_SCENARIO || '';
const RECORD_FILE = process.env.STUB_SDK_RECORD || '';

let scenario = { runs: [] };

// The catalog a real CLI of this era reports back from query.supportedModels() —
// mirrors the rows the /model picker offers, filtered to what an account can run.
const DEFAULT_MODELS = [
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Fable 5.1 - most capable for your hardest and longest-running tasks' },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Opus 5.5 - best for everyday, complex tasks' },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Sonnet 5.5 - efficient for routine tasks. Generally recommended for most coding tasks' },
  { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Haiku 5.5 - fastest for quick answers. Lower cost but less capable than Sonnet 5.5.' },
];
if (SCENARIO_FILE) {
  try { scenario = JSON.parse(readFileSync(SCENARIO_FILE, 'utf8')); }
  catch (e) { console.error(`[stub-sdk] could not read scenario: ${e.message}`); }
}

let runIndex = 0;
let sessionCounter = 0;

function record(entry) {
  if (!RECORD_FILE) return;
  try { appendFileSync(RECORD_FILE, JSON.stringify(entry) + '\n'); } catch {}
}

/** Options are full of functions and AbortControllers — keep only what asserts. */
function describeOptions(options = {}) {
  return {
    cwd: options.cwd,
    model: options.model ?? null,
    effort: options.effort ?? null,
    permissionMode: options.permissionMode ?? null,
    resume: options.resume ?? null,
    sessionId: options.sessionId ?? null,
    hasCanUseTool: typeof options.canUseTool === 'function',
    preToolUseHooks: (options.hooks?.PreToolUse || []).reduce((n, m) => n + (m.hooks?.length || 0), 0),
    supportedDialogKinds: options.supportedDialogKinds ?? null,
    toolConfig: options.toolConfig ?? null,
    plugins: (options.plugins || []).map((p) => p.path),
    settings: options.settings ?? null,
  };
}

function substitute(value, sessionId) {
  if (typeof value === 'string') return value.replaceAll('{{SESSION_ID}}', sessionId);
  if (Array.isArray(value)) return value.map((v) => substitute(v, sessionId));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, sessionId);
    return out;
  }
  return value;
}

/** Run every PreToolUse hook whose matcher accepts this tool, returning the
 *  first deny (matching SDK precedence). An absent `matcher` runs on every
 *  tool, exactly like the real SDK's PreToolUse matcher semantics. */
async function runPreToolUseHooks(options, toolName, toolInput, toolUseID, signal) {
  const matchers = options.hooks?.PreToolUse || [];
  for (const matcher of matchers) {
    if (matcher.matcher && matcher.matcher !== toolName) continue;
    for (const hook of matcher.hooks || []) {
      const out = await hook({ tool_name: toolName, tool_input: toolInput }, toolUseID, { signal });
      const spec = out?.hookSpecificOutput;
      if (spec?.permissionDecision === 'deny') {
        return { denied: true, reason: spec.permissionDecisionReason };
      }
      if (spec?.permissionDecision === 'allow') return { denied: false, allowed: true };
    }
  }
  return { denied: false };
}

/**
 * `prompt` is a plain string from an older scenario/assertion, or the real
 * server's AsyncIterable<SDKUserMessage> (see server/lib/input-channel.js).
 * For the iterable form, pulls just the first message and hands back its text
 * plus the iterator itself — `generate()` below is what reads the rest, once
 * its scripted steps are exhausted, so only one piece of code ever calls
 * `it.next()`.
 */
async function firstPromptMessage(prompt) {
  if (typeof prompt === 'string') return { text: prompt, it: null };
  const it = prompt[Symbol.asyncIterator]();
  const first = await it.next();
  const c = first.done ? '' : (first.value?.message?.content ?? '');
  return { text: typeof c === 'string' ? c : JSON.stringify(c), it };
}

/** Run hooks then canUseTool for one scripted tool, and return its tool_result
 *  event. Hooks first — a deny short-circuits the tool before canUseTool,
 *  which is exactly why the /addon_configs guard is a hook and not canUseTool. */
async function decideTool(t, id, options, signal) {
  const hookResult = await runPreToolUseHooks(options, t.name, t.input || {}, id, signal);
  let outcome;
  if (hookResult.denied) {
    outcome = { behavior: 'deny', message: hookResult.reason, via: 'hook' };
  } else if (hookResult.allowed) {
    // A hook's allow settles the call: the real SDK does not then ask canUseTool.
    outcome = { behavior: 'allow', via: 'hook' };
  } else if (typeof options.canUseTool === 'function') {
    const decision = await options.canUseTool(t.name, t.input || {}, {
      signal: signal || new AbortController().signal,
      suggestions: t.suggestions || [],
      title: t.title,
      description: t.description,
    });
    outcome = { ...decision, via: 'canUseTool' };
  } else {
    outcome = { behavior: 'allow', via: 'none' };
  }
  record({ kind: 'tool_decision', tool: t.name, id, outcome });

  const denied = outcome.behavior === 'deny';
  const output = denied ? (outcome.message || 'Denied') : (t.output ?? `${t.name} ran`);
  return {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: denied || !!t.isError }] },
  };
}

// `query()` stays synchronous — like the real SDK, it returns the iterator
// object immediately; nothing here awaits before that return.
export function query({ prompt, options = {} }) {
  const run = scenario.runs?.[runIndex] || { steps: [{ text: 'ok' }] };
  runIndex += 1;

  // Resuming keeps the session id; a chat the host named (options.sessionId) uses
  // that; otherwise a fresh run mints one, as the CLI does.
  const sessionId = options.resume || options.sessionId || `stub-session-${++sessionCounter}`;

  let contextUsage = {
    totalTokens: 1000, maxTokens: 200000,
    autoCompactThreshold: 160000, isAutoCompactEnabled: true,
  };

  const signal = options.abortController?.signal;

  async function* generate() {
    const { text: promptText, it } = await firstPromptMessage(prompt);
    record({ kind: 'query', prompt: promptText, options: describeOptions(options), sessionId });

    // `failBeforeInit` (per run): the CLI dies before producing anything, as it
    // does for a resume id it has no transcript for.
    if (run.failBeforeInit) throw new Error(run.failBeforeInit);

    // Every real run opens with system/init; scripts never have to say so.
    yield {
      type: 'system', subtype: 'init', session_id: sessionId,
      model: options.model || 'claude-opus-5',
      slash_commands: ['compact', 'clear'],
      mcp_servers: [],
    };

    for (const step of run.steps || []) {
      if (signal?.aborted) return;

      if (step.sleep) {
        await new Promise((r) => setTimeout(r, step.sleep));

      } else if (step.throw) {
        throw new Error(step.throw);

      } else if (step.contextUsage) {
        contextUsage = { ...contextUsage, ...step.contextUsage };

      } else if (step.text != null) {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: step.text }] } };

      } else if (step.emit) {
        yield substitute(step.emit, sessionId);

      } else if (step.hook) {
        const r = await runPreToolUseHooks(options, step.hook.tool_name, step.hook.tool_input, 'hook-only', signal);
        record({ kind: 'hook', tool: step.hook.tool_name, result: r });

      } else if (step.tool) {
        const t = step.tool;
        const id = t.id || `toolu_${Math.random().toString(36).slice(2, 10)}`;
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: t.name, input: t.input || {} }] } };
        yield await decideTool(t, id, options, signal);

      } else if (step.concurrentTools) {
        // Two (or more) tool calls genuinely pending at once — a real turn can
        // emit several tool_use blocks together, and the SDK does not wait for
        // one's canUseTool to resolve before another's starts (confirmed live:
        // a background subagent's own tool call can be mid-ask while the
        // foreground turn is doing something else entirely). `step.tool`
        // above cannot reproduce this — it awaits each decision in turn — so
        // this exists specifically to exercise a client showing more than one
        // pending permission request at the same time.
        const withId = step.concurrentTools.map((t) =>
          ({ t, id: t.id || `toolu_${Math.random().toString(36).slice(2, 10)}` }));
        for (const { t, id } of withId) {
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: t.name, input: t.input || {} }] } };
        }
        const results = await Promise.all(withId.map(({ t, id }) => decideTool(t, id, options, signal)));
        for (const r of results) yield r;
      }
    }

    // …and every real run closes with a result, unless the script threw first.
    if (!run.noResult) {
      yield {
        type: 'result', subtype: run.resultSubtype || 'success',
        total_cost_usd: 0.01, num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      };
      // A usage-limit rejection can throw *after* claiming success — the case
      // the server has to see through. `throwAfterResult` reproduces it.
      if (run.throwAfterResult) throw new Error(run.throwAfterResult);
    }

    // The script has nothing more scripted, but — exactly like the real
    // CLI — that is not the same as the run being over: with a streamed
    // prompt, the host keeps the channel open while a background task is
    // still live, and this process has to stay alive and keep reading it
    // until that channel closes. Each later message (the server injecting a
    // prompt into a still-open, backgrounded run) is recorded as it arrives.
    if (it) {
      for (let r = await it.next(); !r.done; r = await it.next()) {
        record({ kind: 'input', sessionId, text: r.value?.message?.content });
      }
    }
  }

  const iterator = generate();
  return {
    [Symbol.asyncIterator]() { return this; },
    next: (...a) => iterator.next(...a),
    return: (...a) => iterator.return(...a),
    throw: (...a) => iterator.throw(...a),
    // `contextUsageDelayMs` (per run): how long the control round-trip takes. A
    // real one is not instant, and the server must not leave a gap behind it.
    getContextUsage: async () => {
      if (run.contextUsageDelayMs) await new Promise((r) => setTimeout(r, run.contextUsageDelayMs));
      return contextUsage;
    },
    supportedModels: async () => {
      if (run.modelsThrow) throw new Error(run.modelsThrow);
      return run.models || DEFAULT_MODELS;
    },
    setModel: async (m) => { record({ kind: 'setModel', sessionId, model: m }); },
    // `setPermissionModeThrow` (per run): reject, as a CLI that can't switch would.
    setPermissionMode: async (m) => {
      record({ kind: 'setPermissionMode', sessionId, mode: m });
      if (run.setPermissionModeThrow) throw new Error(run.setPermissionModeThrow);
    },
  };
}

export default { query };
