/*
 * hunt-sdk — a prompt-driven stand-in for @anthropic-ai/claude-agent-sdk, for
 * bug hunting. Unlike test/helpers/stub-sdk.mjs (scripted by run index), what a
 * turn does is decided by the prompt you type, so a person (or a probe) can
 * drive any behaviour from the real UI. It also writes the transcript to the
 * CLI's store, like the real CLI, so reloads / restarts / the sessions list /
 * search behave as they would live.
 *
 * Prompt directives (anything else gets an echo reply in markdown):
 *   !tool <Name> <json input>      one tool call (goes through hooks + canUseTool)
 *   !tools <n>                     n Bash calls in a row
 *   !ask                           an AskUserQuestion with two questions
 *   !slow <n>                      n text chunks, 400 ms apart
 *   !bg <seconds>                  a background task that ends after <seconds>
 *   !limit                         a five_hour rejection, then the lying success + throw
 *   !usage <5h%> <7d%>             a rate_limit_event carrying both windows
 *   !throw <msg>                   the generator throws mid-turn
 *   !long <n>                      one reply with n paragraphs
 *   !html                          a reply full of hostile markup
 *   !compact                       a compact_boundary
 *   !steps <json array>            raw steps, same kinds as test/helpers/stub-sdk.mjs
 * Prompts after the first, in the same run (the server's input channel), are
 * each treated as a new turn with the same rules.
 */
import { appendFileSync, mkdirSync } from 'fs';
import { randomUUID } from 'crypto';
import path from 'path';

const HOME = process.env.HOME;
const WORK_DIR = process.env.WORK_DIR || '/config';
const STORE = path.join(HOME, '.claude', 'projects', WORK_DIR.replace(/\//g, '-'));

const MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (Opus 5.5)', description: 'Opus 5.5' },
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Fable 5.1 - most capable' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Sonnet 5.5' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Haiku 5.5' },
];

const sleep = (ms, signal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return '';
}

async function runHooks(options, name, input, id, signal) {
  for (const m of options.hooks?.PreToolUse || []) {
    if (m.matcher && m.matcher !== name) continue;
    for (const h of m.hooks || []) {
      const out = await h({ tool_name: name, tool_input: input }, id, { signal });
      const s = out?.hookSpecificOutput;
      if (s?.permissionDecision === 'deny') return { behavior: 'deny', message: s.permissionDecisionReason };
      if (s?.permissionDecision === 'allow') return { behavior: 'allow' };
    }
  }
  return null;
}

export function query({ prompt, options = {} }) {
  const sessionId = options.resume || options.sessionId || randomUUID();
  const signal = options.abortController?.signal;
  const file = path.join(STORE, `${sessionId}.jsonl`);
  let parent = null;
  let ctxTokens = 1200;
  // Like the real CLI, plan mode refuses anything that isn't read-only, and
  // setPermissionMode() moves a live query in and out of it.
  let mode = options.permissionMode || 'default';
  const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'ExitPlanMode', 'AskUserQuestion', 'TodoWrite']);

  function write(line) {
    try {
      mkdirSync(STORE, { recursive: true });
      const uuid = randomUUID();
      appendFileSync(file, JSON.stringify({
        parentUuid: parent, isSidechain: false, cwd: WORK_DIR, sessionId, uuid,
        timestamp: new Date().toISOString(), ...line,
      }) + '\n');
      parent = uuid;
    } catch {}
  }
  const assistant = (content) => {
    const ev = { type: 'assistant', message: { role: 'assistant', content } };
    write(ev);
    return ev;
  };

  async function* tool(name, input, extraOut) {
    const id = `toolu_${Math.random().toString(36).slice(2, 10)}`;
    yield assistant([{ type: 'tool_use', id, name, input }]);
    let d = await runHooks(options, name, input, id, signal);
    if (!d && mode === 'plan' && !READ_ONLY.has(name)) d = { behavior: 'deny', message: 'Plan mode: only read-only tools may run.' };
    if (!d && typeof options.canUseTool === 'function') {
      d = await options.canUseTool(name, input, { signal: signal || new AbortController().signal, suggestions: [], toolUseID: id });
    }
    d = d || { behavior: 'allow' };
    const denied = d.behavior === 'deny';
    const out = denied ? (d.message || 'Denied') : (extraOut ?? `${name} ran with ${JSON.stringify(input).slice(0, 80)}`);
    const ev = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out, is_error: denied }] } };
    write(ev);
    yield ev;
  }

  async function* turn(content) {
    const text = textOf(content).trim();
    write({ type: 'user', message: { role: 'user', content } });
    yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: sessionId };
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = text.slice(cmd.length).trim();

    if (cmd === '!tool') {
      const name = rest[0] || 'Bash';
      let input = { command: 'ls /config' };
      try { if (rest.length > 1) input = JSON.parse(arg.slice(name.length).trim()); } catch {}
      yield* tool(name, input);
      yield assistant([{ type: 'text', text: `Done with ${name}.` }]);
    } else if (cmd === '!tools') {
      const n = Math.min(50, parseInt(rest[0], 10) || 3);
      for (let i = 0; i < n && !signal?.aborted; i++) yield* tool('Bash', { command: `echo step ${i}` }, `step ${i}`);
      yield assistant([{ type: 'text', text: `Ran ${n} commands.` }]);
    } else if (cmd === '!ask') {
      yield* tool('AskUserQuestion', { questions: [
        { question: 'Which light should I change?', header: 'Light', multiSelect: false,
          options: [{ label: 'Kitchen', description: 'light.kitchen' }, { label: 'Hall', description: 'light.hall' }] },
        { question: 'Which rooms?', header: 'Rooms', multiSelect: true,
          options: [{ label: 'Lounge', description: '' }, { label: 'Bedroom', description: '' }, { label: 'Office', description: '' }] },
      ] });
      yield assistant([{ type: 'text', text: 'Thanks, noted.' }]);
    } else if (cmd === '!slow') {
      const n = Math.min(200, parseInt(rest[0], 10) || 5);
      for (let i = 0; i < n && !signal?.aborted; i++) {
        yield assistant([{ type: 'text', text: `chunk ${i + 1} of ${n}` }]);
        await sleep(400, signal);
      }
    } else if (cmd === '!bg') {
      const secs = parseFloat(rest[0]) || 5;
      const taskId = `task_${Math.random().toString(36).slice(2, 8)}`;
      yield* tool('Agent', { description: 'background research', prompt: 'look around', run_in_background: true }, 'Started in background');
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: taskId, description: 'background research', task_type: 'local_agent' }] };
      yield assistant([{ type: 'text', text: `Started a background task for ${secs}s.` }]);
      yield { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage: { input_tokens: 10, output_tokens: 20 } };
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sessionId };
      await sleep(secs * 1000, signal);
      if (signal?.aborted) return;
      yield { type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', summary: 'background research finished' };
      yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] };
      yield { type: 'system', subtype: 'session_state_changed', state: 'running', session_id: sessionId };
      yield assistant([{ type: 'text', text: 'The background task reported back.' }]);
    } else if (cmd === '!limit') {
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt, utilization: 1,
        unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' }, seven_day: { utilization: 0.4, resetsAt: resetsAt + 86400 * 3, status: 'allowed' } } } };
      yield { type: 'result', subtype: 'success', total_cost_usd: 0, num_turns: 1, usage: {} };
      throw new Error( `Claude Code returned an error result: You've hit your session limit · resets ${new Date(resetsAt * 1000).toISOString()}`);
    } else if (cmd === '!usage') {
      const f = (parseFloat(rest[0]) || 15) / 100, s = (parseFloat(rest[1]) || 19) / 100;
      const now = Math.floor(Date.now() / 1000);
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: now + 7200, utilization: f,
        unifiedWindows: { five_hour: { utilization: f, resetsAt: now + 7200, status: 'allowed' }, seven_day: { utilization: s, resetsAt: now + 86400 * 4, status: 'allowed' } } } };
      yield assistant([{ type: 'text', text: `Usage now ${Math.round(f * 100)}% / ${Math.round(s * 100)}%.` }]);
    } else if (cmd === '!throw') {
      yield assistant([{ type: 'text', text: 'About to fail…' }]);
      throw new Error(arg || 'stub failure');
    } else if (cmd === '!long') {
      const n = Math.min(5000, parseInt(rest[0], 10) || 100);
      const paras = Array.from({ length: n }, (_, i) => `Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog.`);
      yield assistant([{ type: 'text', text: paras.join('\n\n') }]);
    } else if (cmd === '!html') {
      yield assistant([{ type: 'text', text: [
        'Here is <img src=x onerror="window.__xss=1"> and <script>window.__xss=2</script>',
        '[click](javascript:window.__xss=3) and <a href="javascript:window.__xss=4">link</a>',
        '```html\n<b>not bold</b>\n```', '| a | b |\n|---|---|\n| 1 | 2 |',
        'An entity: light.kitchen and sensor.temp_1',
      ].join('\n\n') }]);
    } else if (cmd === '!compact') {
      ctxTokens = 30000;
      yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 150000, post_tokens: 30000 } };
      yield assistant([{ type: 'text', text: 'Compacted.' }]);
    } else if (cmd === '!steps') {
      let steps = [];
      try { steps = JSON.parse(arg); } catch (e) { steps = [{ text: `bad !steps json: ${e.message}` }]; }
      for (const s of steps) {
        if (signal?.aborted) return;
        if (s.sleep) await sleep(s.sleep, signal);
        else if (s.throw) throw new Error(s.throw);
        else if (s.text != null) yield assistant([{ type: 'text', text: s.text }]);
        else if (s.emit) yield s.emit;
        else if (s.tool) yield* tool(s.tool.name, s.tool.input || {}, s.tool.output);
        else if (s.contextTokens) ctxTokens = s.contextTokens;
      }
    } else {
      yield assistant([{ type: 'text', text: `**Echo** (${text.length} chars):\n\n> ${text.slice(0, 500).replace(/\n/g, '\n> ')}` }]);
    }

    ctxTokens += 800;
    yield { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle', session_id: sessionId };
  }

  async function* generate() {
    const it = typeof prompt === 'string' ? null : prompt[Symbol.asyncIterator]();
    yield {
      type: 'system', subtype: 'init', session_id: sessionId, model: options.model || 'claude-opus-5-5',
      slash_commands: ['compact', 'clear', 'context', 'usage', 'exit', 'statusline'], mcp_servers: [],
    };
    if (!it) { yield* turn(prompt); return; }
    for (let r = await it.next(); !r.done; r = await it.next()) {
      if (signal?.aborted) return;
      yield* turn(r.value?.message?.content ?? '');
    }
  }

  const g = generate();
  return {
    [Symbol.asyncIterator]() { return this; },
    next: (...a) => g.next(...a),
    return: (...a) => g.return(...a),
    throw: (...a) => g.throw(...a),
    getContextUsage: async () => ({ totalTokens: ctxTokens, maxTokens: 200000, autoCompactThreshold: 160000, isAutoCompactEnabled: true }),
    supportedModels: async () => MODELS,
    setModel: async () => {},
    setPermissionMode: async (m) => { mode = m; },
    interrupt: async () => {},
  };
}
export default { query };
