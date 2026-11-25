/*
 * Several chats at once.
 *
 * A run belongs to its chat, not to the app's single "current" one: switching to
 * another chat (or starting a new one) leaves it going, each tab sees only the
 * chat it is viewing, and a prompt waiting on an answer in one chat does not
 * interrupt another. These are the behaviours that used to be impossible —
 * switching aborted the run — so they are asserted on the wire, per tab.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, userLine } from '../helpers/server-harness.mjs';

const OTHER = 'aaaaaaaa-0000-0000-0000-00000000000a';
const bashTool = () => ({ name: 'Bash', input: { command: 'ls' }, id: 'tool-bash' });
const seeded = { sessions: { [OTHER]: [userLine('an unrelated chat')] } };
const quiet = (ms = 250) => new Promise((r) => setTimeout(r, ms));

/** The next `sessions` message after now, so a test reads a fresh list. */
async function freshSessions(c) {
  const n = c.all('sessions').length;
  c.send({ type: 'sessions_list' });
  return c.waitFor((m) => m.type === 'sessions' && c.all('sessions').length > n);
}

describe('switching away from a running chat', () => {
  let h, a, b, chat;
  before(async () => {
    h = await startServer({
      ...seeded,
      scenario: { runs: [{ steps: [{ text: 'working on it' }, { sleep: 700 }, { text: 'finished the long job' }] }] },
    });
    a = await h.connect();
    b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
    a.send({ type: 'prompt', text: 'a long job', permissionMode: 'bypass' });
    ({ id: chat } = await a.waitFor('session'));
    await a.waitFor((m) => m.type === 'text');
    a.send({ type: 'session_switch', id: OTHER });
    await a.waitFor((m) => m.type === 'history' && m.sessionId === OTHER);
  });
  after(async () => { await h.stop(); });

  test('does not stop it', async () => {
    b.send({ type: 'session_switch', id: chat });
    const hist = await b.waitFor((m) => m.type === 'history' && m.sessionId === chat);
    assert.equal(hist.running, true, 'the chat should still be running when another tab opens it');

    await b.waitFor('result');
    assert.equal(b.all('aborted').length, 0);
    assert.equal(b.all('text').some((m) => m.text === 'finished the long job'), true);
  });

  test('and the tab that left hears nothing more about it', async () => {
    assert.equal(a.all('result').length, 0);
    assert.equal(a.all('text').some((m) => m.text === 'finished the long job'), false);
  });
});

describe('two chats running together', () => {
  let h, a, b, chatA, chatB;
  before(async () => {
    h = await startServer({
      ...seeded,
      scenario: {
        runs: [
          { steps: [{ text: 'A is thinking' }, { sleep: 900 }, { text: 'A is done' }] },
          { steps: [{ text: 'B is done' }] },
        ],
      },
    });
    a = await h.connect();
    b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
  });
  after(async () => { await h.stop(); });

  test('each gets its own run, and the sessions list says which are working', async () => {
    a.send({ type: 'prompt', text: 'long one', permissionMode: 'bypass' });
    ({ id: chatA } = await a.waitFor('session'));
    await a.waitFor((m) => m.type === 'text' && m.text === 'A is thinking');

    // The transcript does not exist yet in this fake, so the row is the run's own.
    const list = await freshSessions(b);
    const row = list.sessions.find((r) => r.id === chatA);
    assert.ok(row, 'a running chat with no transcript yet is still listed');
    assert.equal(row.running, true);
    assert.equal(row.title, 'long one');

    b.send({ type: 'new_session' });
    await b.waitFor('cleared');
    b.send({ type: 'prompt', text: 'quick one', permissionMode: 'bypass' });
    ({ id: chatB } = await b.waitFor('session'));
    assert.notEqual(chatB, chatA);
    await b.waitFor((m) => m.type === 'result' && m.sessionId === chatB);
  });

  test('and each tab sees only its own chat', async () => {
    await a.waitFor((m) => m.type === 'result' && m.sessionId === chatA);
    assert.equal(a.all('text').some((m) => m.text === 'B is done'), false);
    assert.equal(b.all('text').some((m) => m.text === 'A is done'), false);
    assert.deepEqual(h.records('query').map((r) => r.sessionId).sort(), [chatA, chatB].sort());
  });
});

describe('a new chat', () => {
  let h;
  before(async () => { h = await startServer({ ...seeded }); });
  after(async () => { await h.stop(); });

  test('names its session up front, rather than resuming', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'hello', permissionMode: 'bypass' });
    const { id } = await c.waitFor('session');
    await c.waitFor('result');

    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const q = h.records('query')[0];
    assert.equal(q.options.sessionId, id);
    assert.equal(q.options.resume, null);
  });

  test('and an existing one resumes, without naming it again', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'session_switch', id: OTHER });
    await c.waitFor((m) => m.type === 'history' && m.sessionId === OTHER);
    c.send({ type: 'prompt', text: 'carry on', permissionMode: 'bypass' });
    await c.waitFor('result');
    const q = h.records('query').at(-1);
    assert.equal(q.options.resume, OTHER);
    assert.equal(q.options.sessionId, null);
  });
});

describe('a permission prompt in a chat nobody is looking at', () => {
  let h, a, b, chat;
  before(async () => {
    h = await startServer({ ...seeded, scenario: { runs: [{ steps: [{ tool: bashTool() }] }] } });
    a = await h.connect();
    b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
    b.send({ type: 'session_switch', id: OTHER });
    await b.waitFor((m) => m.type === 'history' && m.sessionId === OTHER);
    a.send({ type: 'prompt', text: 'do it', permissionMode: 'ask' });
    ({ id: chat } = await a.waitFor('session'));
    await a.waitFor('permission_request');
  });
  after(async () => { await h.stop(); });

  test('is not shown on a tab viewing another chat, but the list flags it', async () => {
    await quiet();
    assert.equal(b.all('permission_request').length, 0);
    const list = await freshSessions(b);
    assert.equal(list.sessions.find((r) => r.id === chat).waiting, true);
  });

  test("changing the mode there does not touch that chat's prompt", async () => {
    b.send({ type: 'set_perm_mode', mode: 'bypass' });
    await quiet();
    assert.equal(a.all('permission_resolved').length, 0, "another chat's mode change answered this prompt");
  });

  test('is replayed when that chat is opened, and answerable there', async () => {
    b.send({ type: 'session_switch', id: chat });
    const req = await b.waitFor('permission_request');
    b.send({ type: 'permission_response', id: req.id, decision: 'allow' });
    const decision = await h.waitForRecord((r) => r.kind === 'tool_decision');
    assert.equal(decision.outcome.behavior, 'allow');
    await a.waitFor('permission_resolved');
  });
});

describe('the limit on chats running at once', () => {
  let h;
  before(async () => {
    h = await startServer({
      ...seeded,
      env: { MAX_CONCURRENT_CHATS: '1' },
      scenario: { runs: [{ steps: [{ text: 'busy' }, { sleep: 600 }] }] },
    });
  });
  after(async () => { await h.stop(); });

  test('refuses a second chat with a reason, and starts nothing', async () => {
    const a = await h.connect();
    const b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
    a.send({ type: 'prompt', text: 'first', permissionMode: 'bypass' });
    await a.waitFor((m) => m.type === 'text' && m.text === 'busy');

    b.send({ type: 'session_switch', id: OTHER });
    await b.waitFor((m) => m.type === 'history' && m.sessionId === OTHER);
    b.send({ type: 'prompt', text: 'second', permissionMode: 'bypass' });
    const refused = await b.waitFor('run_refused');
    assert.match(refused.message, /limit is 1/);
    assert.equal(h.records('query').length, 1);

    // Once the first finishes there is room again.
    await a.waitFor('result');
    b.send({ type: 'prompt', text: 'second, again', permissionMode: 'bypass' });
    await b.waitFor((m) => m.type === 'result' && m.sessionId === OTHER);
    assert.equal(h.records('query').length, 2);
  });
});

describe('deleting a chat that is running', () => {
  let h;
  before(async () => {
    h = await startServer({ ...seeded, scenario: { runs: [{ steps: [{ text: 'going' }, { sleep: 5000 }] }] } });
  });
  after(async () => { await h.stop(); });

  test('stops it and clears every tab that was showing it', async () => {
    const a = await h.connect();
    const b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
    a.send({ type: 'prompt', text: 'doomed', permissionMode: 'bypass' });
    const { id } = await a.waitFor('session');
    await a.waitFor((m) => m.type === 'text');
    b.send({ type: 'session_switch', id });
    await b.waitFor((m) => m.type === 'history' && m.sessionId === id);

    b.send({ type: 'session_delete', id });
    await a.waitFor('cleared');
    await b.waitFor('cleared');
    const list = await freshSessions(a);
    assert.equal(list.sessions.some((r) => r.running), false, 'a deleted chat must not be left running');
  });
});

describe('a scheduled resume', () => {
  let h;
  const WAITING = 'bbbbbbbb-0000-0000-0000-00000000000b';
  before(async () => {
    h = await startServer({
      sessions: { [WAITING]: [userLine('hit the limit here')], [OTHER]: [userLine('the one on screen')] },
      // The chat last looked at is not the one that was cut off.
      data: {
        'active-session.json': { sessionId: OTHER },
        'auto-continue.json': {
          enabled: true, offer: null,
          pending: { sessionId: WAITING, resetsAt: 1, rateLimitType: 'five_hour', permissionMode: 'bypass', attempts: 1 },
        },
      },
    });
  });
  after(async () => { await h.stop(); });

  test('resumes the chat that hit the limit, not the one on screen', async () => {
    const q = await h.waitForRecord((r) => r.kind === 'query');
    assert.equal(q.options.resume, WAITING);
  });
});
