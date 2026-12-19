/*
 * Background tasks that outlive the foreground turn's own `result` — the bug
 * fixed by streaming the prompt (server/lib/input-channel.js) instead of
 * handing the SDK a plain string. Confirmed live against the real SDK/CLI
 * (0.3.284 / 2.1.284): a string prompt makes the SDK close the CLI's stdin as
 * soon as `result` arrives, and every control request after that — a
 * PreToolUse hook, a canUseTool ask — is then denied inside the CLI with its
 * canned "doesn't want to take this action" text, with no host code ever
 * running. These assertions pin the wire contract the fix relies on: the
 * channel stays open, a tool call after `result` still goes through
 * canUseTool, and the run only ends once no background task is left.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers/server-harness.mjs';

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function backgroundRunSteps() {
  return [
    // The model spawns a background subagent; the foreground turn ends.
    { emit: { type: 'system', subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'bg1', task_type: 'local_agent', description: 'Background subagent' }] } },
    { text: 'spawned' },
    { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
    { sleep: 30 },
    // The subagent is still working — a tool call reaches this host well after
    // that `result`. With a string prompt this would be denied locally inside
    // the CLI before the hook/canUseTool ever ran; with the streamed channel it
    // goes through normally.
    { emit: { type: 'system', subtype: 'task_progress', task_id: 'bg1', last_tool_name: 'Bash', summary: 'running' } },
    { tool: { name: 'Bash', input: { command: 'echo hi' }, id: 'bgtool1', output: 'hi' } },
    // The subagent finishes and hands back control.
    { emit: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } },
    { emit: { type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed',
      summary: 'Background agent finished' } },
    { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.02, num_turns: 1, usage } },
  ];
}

describe('a background task outliving the foreground turn', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: backgroundRunSteps(), noResult: true }] } });
  });
  after(async () => { await h.stop(); });

  test('the wire shows it running, a result still names it, and the post-result tool call is not silently denied', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    // bypass still routes every tool through canUseTool (only 'auto' has none),
    // so an 'allow' tool_decision here proves the control channel was live for
    // a call placed well after the first `result`.
    c.send({ type: 'prompt', text: 'spawn it', permissionMode: 'bypass' });

    const running = await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 1);
    assert.equal(running.tasks[0].id, 'bg1');
    assert.equal(running.tasks[0].description, 'Background subagent');

    const firstResult = await c.waitFor('result');
    assert.equal(firstResult.background, true, 'result arrived while a background task is still live');

    const decision = await h.waitForRecord((r) => r.kind === 'tool_decision' && r.tool === 'Bash');
    assert.equal(decision.outcome.behavior, 'allow',
      'the Bash call after `result` must still reach canUseTool, not be auto-denied');

    const empty = await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 0);
    assert.deepEqual(empty.tasks, []);

    const notice = await c.waitFor((m) => m.type === 'task_notice');
    assert.equal(notice.status, 'completed');
    assert.equal(notice.summary, 'Background agent finished');

    const results = c.all('result');
    assert.equal(results.length, 2, 'one streamed query legitimately emits a result per turn');
    assert.equal(results.at(-1).background, false);

    // No stall WARN fires while waiting on the background task — the watchdog
    // is exempt in that phase (see run-query.js's runPhase).
    assert.ok(!h.stdout.includes('query quiet'), 'the stall watchdog must not fire during the background phase');
  });

});

describe('a tab reconnecting while a background task is still running', () => {
  let h;
  before(async () => {
    // Only one scripted run, and it never reaches a second `result` — the
    // scenario stays in the background phase for as long as the test needs,
    // rather than racing a second prompt against a run the scenario doesn't have.
    h = await startServer({
      scenario: {
        runs: [{
          steps: [
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg3', task_type: 'local_agent', description: 'Background subagent' }] } },
            { text: 'spawned' },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            { sleep: 2000 },
          ],
          noResult: true,
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('is told a background task is running, in both history and a replayed background_tasks', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'spawn it', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 1);

    const c2 = await h.connect();
    const hist = await c2.waitFor('history');
    assert.equal(hist.background, true);
    const greeted = await c2.waitFor('background_tasks');
    assert.equal(greeted.tasks.length, 1);
    assert.equal(greeted.tasks[0].id, 'bg3');
  });
});

describe('a prompt sent while a background task is still finishing', () => {
  let h;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          steps: [
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg2', task_type: 'local_bash', description: 'Sleeping command' }] } },
            { text: 'spawned' },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
          ],
          noResult: true,
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('is queued into the same run rather than aborting the background task', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'go', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 1);
    await c.waitFor('result');

    c.send({ type: 'prompt', text: 'are you done yet?', permissionMode: 'bypass' });

    // The new prompt is shown locally and queued — not a second `query()` call,
    // which would mean the background task was aborted to start a fresh run.
    await h.waitForRecord((r) => r.kind === 'input' && r.text === 'are you done yet?');
    assert.equal(h.records('query').length, 1, 'the backgrounded run must not be aborted and restarted');
    assert.equal(c.all('aborted').length, 0);
  });
});

describe('a task-notification or handback report arriving live', () => {
  let h;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          steps: [
            { emit: { type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content:
              '<task-notification>\n<task-id>bg5</task-id>\n<status>completed</status>\n' +
              '<summary>Background agent finished</summary>\n</task-notification>' } } },
            { emit: { type: 'user', origin: { kind: 'peer', name: 'background agent', body: 'All done here.' },
              message: { role: 'user', content: 'ignored — origin.body is the real text' } } },
            { text: 'noted' },
          ],
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('is mapped to task_notice / agent_report, never a raw user bubble', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'go', permissionMode: 'bypass' });

    const notice = await c.waitFor('task_notice');
    assert.equal(notice.taskId, 'bg5');
    assert.equal(notice.status, 'completed');
    assert.equal(notice.summary, 'Background agent finished');

    const report = await c.waitFor('agent_report');
    assert.equal(report.from, 'background agent');
    assert.equal(report.text, 'All done here.');

    // Neither has array content, so without the origin check both would
    // silently vanish (no indicator at all) rather than show up mis-rendered —
    // still worth pinning, since the whole point is that they are now visible.
    assert.equal(c.all('tool_result').length, 0);
  });
});

describe('the stall watchdog', () => {
  // Real STALL_CHECK_MS/STALL_WARN_MS (15s/20s) are too slow to exercise in a
  // test; both are overridable (config.js). The idle measurement itself rounds
  // to whole seconds (see run-query.js's watchdog), so the override still has
  // to clear a 1s floor — hence 1.5s sleeps rather than sub-second ones.
  const env = { STALL_CHECK_MS: '100', STALL_WARN_MS: '500' };

  test('still fires for an ordinary quiet turn (the gate below is not just a timing fluke)', async () => {
    const h = await startServer({
      env, scenario: { runs: [{ steps: [{ sleep: 1500 }, { text: 'done' }] }] },
    });
    try {
      const c = await h.connect();
      await c.waitFor('history');
      c.send({ type: 'prompt', text: 'go', permissionMode: 'bypass' });
      await c.waitFor('result');
      assert.ok(h.stdout.includes('query quiet'), 'a quiet foreground turn should trip the watchdog');
    } finally { await h.stop(); }
  });

  test('does not fire while only a background task is quiet', async () => {
    const h = await startServer({
      env,
      scenario: {
        runs: [{
          steps: [
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg4', task_type: 'local_agent', description: 'Background subagent' }] } },
            { text: 'spawned' },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            { sleep: 1500 },
            { emit: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.02, num_turns: 1, usage } },
          ],
          noResult: true,
        }],
      },
    });
    try {
      const c = await h.connect();
      await c.waitFor('history');
      c.send({ type: 'prompt', text: 'go', permissionMode: 'bypass' });
      await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 1);
      await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 0);
      assert.ok(!h.stdout.includes('query quiet'), 'the background phase must stay exempt from the stall watchdog');
    } finally { await h.stop(); }
  });
});

// The lost-message bug, from a real session's feedback: the user sent a message,
// the chat showed it, and the model never saw it. Once the last background task
// finishes, the run closes its input but stays registered as 'background' while
// the CLI takes a follow-up turn about that task. A prompt sent in that window
// was pushed into the closed channel and dropped without a word.
describe('a prompt sent while a finished background run is winding down', () => {
  let h;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          noResult: true,
          steps: [
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg1', task_type: 'local_bash', description: 'watcher' }] } },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            { sleep: 30 },
            { emit: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } },
            // The CLI's follow-up turn about the finished task — the window.
            { sleep: 1500 },
            { text: 'the watcher finished' },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
          ],
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('reaches the model in a run of its own instead of vanishing', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'watch it', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 1);
    await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 0);

    c.send({ type: 'prompt', text: 'and then it goes', permissionMode: 'bypass' });
    await h.waitForRecord((r) => r.kind === 'query' && r.prompt === 'and then it goes');
  });
});

describe('a follow-up turn the CLI takes after a background task ends', () => {
  let h;
  const state = (s) => ({ emit: { type: 'system', subtype: 'session_state_changed', state: s } });
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          noResult: true,
          steps: [
            state('running'),
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg1', task_type: 'local_bash', description: 'watcher' }] } },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            state('idle'),
            { sleep: 30 },
            state('running'),
            { emit: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } },
            { sleep: 600 },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            state('idle'),
          ],
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('keeps the input open until the CLI is idle again, so a prompt then joins the same run', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'watch it', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'background_tasks' && m.tasks.length === 0);

    c.send({ type: 'prompt', text: 'still there?', permissionMode: 'bypass' });
    await h.waitForRecord((r) => r.kind === 'input' && r.text === 'still there?');
    assert.equal(h.records('query').length, 1, 'the follow-up turn must not be aborted for a new run');
  });
});

// Seen live on the first real-turn test of the idle gate: the CLI sends `idle` a
// moment after `result`. A prompt in that gap found the run still in phase
// 'turn' and aborted it, killing the background task it was meant to join.
describe('a prompt sent right after a turn\'s result (before idle, during the context-usage call)', () => {
  let h;
  const state = (s) => ({ emit: { type: 'system', subtype: 'session_state_changed', state: s } });
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          noResult: true,
          // The context-usage round-trip after `result` is slow here, as it can be
          // on a Pi: the prompt below lands during it.
          contextUsageDelayMs: 300,
          steps: [
            state('running'),
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg1', task_type: 'local_bash', description: 'sleep' }] } },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            { sleep: 400 },
            state('idle'),
            { sleep: 400 },
          ],
        }],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('joins the backgrounded run instead of aborting it', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'start it', permissionMode: 'bypass' });
    await c.waitFor('result');
    c.send({ type: 'prompt', text: 'while it runs', permissionMode: 'bypass' });
    await h.waitForRecord((r) => r.kind === 'input' && r.text === 'while it runs');
    assert.equal(h.records('query').length, 1, 'the run must not be aborted and restarted');
    assert.equal(c.all('aborted').length, 0);
  });
});

// A message sent while Claude is mid-turn joins the turn; it used to abort the
// run and start another (killing any background task, and — seen live — the old
// run's late `aborted` then cleared the new run's working state in the UI).
describe('a prompt sent mid-turn', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: [{ text: 'first' }, { sleep: 800 }] }] } });
  });
  after(async () => { await h.stop(); });

  test('joins the running turn instead of aborting it', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'one', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'text' && m.text === 'first');
    c.send({ type: 'prompt', text: 'and also this', permissionMode: 'bypass' });
    await h.waitForRecord((r) => r.kind === 'input' && r.text === 'and also this');
    assert.equal(h.records('query').length, 1, 'no second run');
    assert.equal(c.all('aborted').length, 0);
  });
});

describe('Stop on a running chat', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: [{ text: 'working' }, { sleep: 3000 }] }] } });
  });
  after(async () => { await h.stop(); });

  test('still reports aborted', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'go', permissionMode: 'bypass' });
    await c.waitFor((m) => m.type === 'text' && m.text === 'working');
    c.send({ type: 'abort' });
    await c.waitFor('aborted');
  });
});

// BH-012: the tab keeps Stop through the background phase, so it has to be told
// when the run is really over — and a run that starts is announced, so a prompt
// sent as the previous one ended doesn't lose its Stop to that run's end.
describe('a run announces its start and its end', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: backgroundRunSteps(), noResult: true }] } });
  });
  after(async () => { await h.stop(); });

  test('run_started first, run_ended only after the background work', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'spawn it', permissionMode: 'bypass' });
    await c.waitFor('run_ended');
    const order = c.messages.map((m) => m.type)
      .filter((t) => ['run_started', 'result', 'run_ended'].includes(t) || t === 'background_tasks');
    assert.equal(order[0], 'run_started');
    assert.equal(order.at(-1), 'run_ended');
    assert.equal(c.all('run_started').length, 1);
    assert.equal(c.all('run_ended').length, 1);
    const ended = c.messages.findIndex((m) => m.type === 'run_ended');
    const emptied = c.messages.findIndex((m) => m.type === 'background_tasks' && m.tasks.length === 0);
    assert.ok(emptied < ended, 'not before the background task is done');
  });
});
