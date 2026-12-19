/*
 * Multi-session browsing, built directly on Claude Code's own JSONL store so
 * sessions stay interchangeable with the CLI.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, userLine, assistantLine } from '../helpers/server-harness.mjs';

describe('the session list', () => {
  let h;
  before(async () => {
    h = await startServer({
      sessions: {
        'one': [userLine('  Why did the heating fire at 3am?  '), assistantLine([{ type: 'text', text: 'Because…' }])],
        'two': [userLine('Tidy the dashboard')],
        // No user message at all — an empty shell the CLI left behind.
        'junk': [assistantLine([{ type: 'text', text: 'orphaned' }])],
        // Only a background-task notification, never a real human message —
        // same shell-session case as 'junk', just via a different route.
        'notif-only': [userLine('<task-notification><status>completed</status></task-notification>',
          { origin: { kind: 'task-notification' } })],
        // The notification arrives first; the title should skip it and come
        // from the real message that follows.
        'notif-then-real': [
          userLine('<task-notification><status>completed</status></task-notification>',
            { origin: { kind: 'task-notification' } }),
          userLine('Check the thermostat schedule'),
        ],
      },
      data: { 'active-session.json': { sessionId: 'one' } },
    });
  });
  after(async () => { await h.stop(); });

  test('titles each session from its first real user message, whitespace tidied', async () => {
    const c = await h.connect();
    const s = await c.waitFor('sessions');
    const titles = s.sessions.map((x) => x.title);
    assert.ok(titles.includes('Why did the heating fire at 3am?'));
    assert.ok(titles.includes('Tidy the dashboard'));
  });

  test('hides sessions with nothing in them', async () => {
    const c = await h.connect();
    const s = await c.waitFor('sessions');
    assert.equal(s.sessions.find((x) => x.id === 'junk'), undefined);
  });

  test('hides a session that only ever got a background-task notification', async () => {
    const c = await h.connect();
    const s = await c.waitFor('sessions');
    assert.equal(s.sessions.find((x) => x.id === 'notif-only'), undefined);
  });

  test('titles from the first real message, skipping a leading task-notification', async () => {
    const c = await h.connect();
    const s = await c.waitFor('sessions');
    const row = s.sessions.find((x) => x.id === 'notif-then-real');
    assert.equal(row.title, 'Check the thermostat schedule');
  });

  test('switching loads that transcript for that tab only', async () => {
    const a = await h.connect();
    const b = await h.connect();
    await Promise.all([a.waitFor('history'), b.waitFor('history')]);
    const histories = b.all('history').length;
    a.send({ type: 'session_switch', id: 'two' });

    const hist = await a.waitFor((m) => m.type === 'history' && m.items.some((i) => i.text === 'Tidy the dashboard'));
    assert.equal(hist.running, false);
    assert.equal(hist.sessionId, 'two');

    // A tab is its own to move: `b` was not dragged along.
    const lists = b.all('sessions').length;
    b.send({ type: 'sessions_list' });
    const list = await b.waitFor((m) => m.type === 'sessions' && b.all('sessions').length > lists);
    assert.notEqual(list.activeId, 'two');
    assert.equal(b.all('history').length, histories);
    // ...but a tab opened later starts on the chat last looked at anywhere.
    assert.equal(h.readData('active-session.json').sessionId, 'two');
  });

  test('deleting removes it from the store and clears the chat if it was open', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'session_switch', id: 'two' });
    await c.waitFor((m) => m.type === 'sessions' && m.activeId === 'two');

    c.send({ type: 'session_delete', id: 'two' });
    await c.waitFor('cleared');
    assert.equal(existsSync(path.join(h.store, 'two.jsonl')), false);
    const s = await c.waitFor((m) => m.type === 'sessions' && m.activeId === null);
    assert.equal(s.sessions.find((x) => x.id === 'two'), undefined);
  });

  test('New chat clears the active pointer without touching the transcripts', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'new_session' });
    await c.waitFor('cleared');
    assert.equal(h.readData('active-session.json').sessionId, null);
    assert.equal(existsSync(path.join(h.store, 'one.jsonl')), true);
  });
});

describe('reading a transcript', () => {
  let h;
  before(async () => {
    h = await startServer({
      sessions: {
        's': [
          userLine('a real question'),
          // Slash-command plumbing the CLI records as a user message.
          userLine('<command-name>/compact</command-name>'),
          userLine('<local-command-stdout>compacted</local-command-stdout>'),
          { type: 'user', isMeta: true, message: { role: 'user', content: 'meta noise' } },
          { type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent chatter' } },
          assistantLine([
            { type: 'text', text: 'the answer' },
            { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } },
          ]),
          { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'file list' },
          ] } },
          // A background task finishing, and a subagent's delivered report —
          // never a user bubble, never raw harness XML (the bug this fixes).
          userLine('<task-notification><task-id>t1</task-id><status>completed</status>' +
            '<summary>Background agent finished</summary></task-notification>',
            { origin: { kind: 'task-notification' } }),
          userLine('ignored', { origin: { kind: 'peer', name: 'background agent', body: 'Report text.' } }),
          'not json at all',
        ],
      },
      data: { 'active-session.json': { sessionId: 's' } },
    });
  });
  after(async () => { await h.stop(); });

  test('drops slash-command echoes, meta and sidechain lines, and survives a corrupt line', async () => {
    const c = await h.connect();
    const hist = await c.waitFor('history');
    assert.deepEqual(hist.items.map((i) => i.kind),
      ['user', 'text', 'tool_use', 'tool_result', 'task_notice', 'agent_report']);
    assert.equal(hist.items[0].text, 'a real question');
    assert.equal(hist.items[2].name, 'Bash');
    assert.equal(hist.items[3].output, 'file list');
  });

  test('a background-task notification never reaches the chat as a user message', async () => {
    const c = await h.connect();
    const hist = await c.waitFor('history');
    const notice = hist.items.find((i) => i.kind === 'task_notice');
    assert.equal(notice.status, 'completed');
    assert.equal(notice.summary, 'Background agent finished');
    // No raw harness XML anywhere in the rendered history, live or reloaded.
    assert.ok(!hist.items.some((i) => typeof i.text === 'string' && i.text.includes('<task-notification>')));
  });

  test("a delivered subagent report is labelled, not shown as the user's own message", async () => {
    const c = await h.connect();
    const hist = await c.waitFor('history');
    const report = hist.items.find((i) => i.kind === 'agent_report');
    assert.equal(report.from, 'background agent');
    assert.equal(report.text, 'Report text.');
  });
});

describe('a session pointer left over from a deleted session', () => {
  let h;
  before(async () => {
    h = await startServer({ data: { 'active-session.json': { sessionId: 'gone' } } });
  });
  after(async () => { await h.stop(); });

  test('is dropped on boot rather than replaying an empty chat forever', async () => {
    const c = await h.connect();
    const hist = await c.waitFor('history');
    assert.deepEqual(hist.items, []);
    assert.equal((await c.waitFor('sessions')).activeId, null);
  });
});

describe('the conversation across a restart', () => {
  test('is still there, because it lives in the store rather than in memory', async () => {
    const first = await startServer({
      scenario: { runs: [{ steps: [{ text: 'first answer' }] }] },
    });
    const c = await first.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'hello', permissionMode: 'bypass' });
    const session = await c.waitFor('session');
    await c.waitFor('result');

    // The SDK owns the transcript file; write what it would have written.
    writeFileSync(path.join(first.store, `${session.id}.jsonl`),
      [userLine('hello'), assistantLine([{ type: 'text', text: 'first answer' }])]
        .map((l) => JSON.stringify(l)).join('\n') + '\n');

    await first.stopServer();
    const second = await startServer({ reuse: first.root });
    try {
      const c2 = await second.connect();
      const hist = await c2.waitFor('history');
      assert.deepEqual(hist.items.map((i) => i.text), ['hello', 'first answer']);
    } finally {
      await second.stop();
    }
  });
});

describe('persisted MCP servers', () => {
  test('are stripped at startup so a stale one cannot keep loading', async () => {
    const first = await startServer({});
    const file = path.join(first.home, '.claude.json');
    writeFileSync(file, JSON.stringify({
      mcpServers: { 'left-over': { command: 'x' } },
      projects: { '/config': { mcpServers: { 'home-assistant': { command: 'y' } } } },
      otherSettings: { keepMe: true },
    }));
    await first.stopServer();

    const restarted = await startServer({ reuse: first.root });
    try {
      const cleaned = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(cleaned.mcpServers, {});
      assert.deepEqual(cleaned.projects['/config'].mcpServers, {});
      assert.deepEqual(cleaned.otherSettings, { keepMe: true }, 'the rest of the file is left alone');
    } finally {
      await restarted.stop();
    }
  });

  // The account's claude.ai connectors arrive over the network rather than from
  // a file, so stripping .claude.json cannot stop them. They would also bypass
  // every permission prompt, because the SDK does not call canUseTool for MCP
  // tools — see MCP_FREE_SETTINGS in server/lib/mcp.js.
  test('and every run asks the CLI not to fetch the account\'s claude.ai connectors', async () => {
    const h = await startServer({ scenario: { runs: [{ steps: [{ text: 'ok' }] }] } });
    try {
      const c = await h.connect();
      await c.waitFor('history');
      c.send({ type: 'prompt', text: 'hello', permissionMode: 'bypass' });

      const q = await h.waitForRecord((r) => r.kind === 'query');
      assert.equal(q.options.settings?.disableClaudeAiConnectors, true);
    } finally {
      await h.stop();
    }
  });
});

// What a browser sends is not trusted to be well-formed: one bad message must
// not take every chat down, and a chat id must not reach outside the store.
describe('malformed messages', () => {
  let h;
  before(async () => { h = await startServer({}); });
  after(async () => { await h.stop(); });

  test('a prompt with no text, or text that is not a string, starts nothing and crashes nothing (BH-006)', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    for (const msg of [{ type: 'prompt' }, { type: 'prompt', text: 42 }, { type: 'prompt', text: null, attachments: 'x' }, { type: 'prompt', text: '   ' }]) {
      c.send(msg);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.records('query').length, 0, 'nothing was started');
    assert.equal(h.proc.exitCode, null, 'the server is still running');
    const res = await h.get('/');
    assert.equal(res.status, 200);
    // …and an ordinary prompt still works afterwards.
    c.send({ type: 'prompt', text: 'still here?' });
    await c.waitFor('result');
  });

  test('a chat id with a path in it reads and deletes nothing outside the store (BH-007)', async () => {
    const outside = path.join(h.root, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify(userLine('OUTSIDE THE STORE')) + '\n');
    const rel = path.relative(h.store, outside).replace(/\.jsonl$/, '');
    const c = await h.connect();
    await c.waitFor('history');
    const before = c.messages.length;
    c.send({ type: 'session_switch', id: rel });
    c.send({ type: 'session_delete', id: rel });
    await new Promise((r) => setTimeout(r, 300));
    const seen = JSON.stringify(c.messages.slice(before));
    assert.ok(!seen.includes('OUTSIDE THE STORE'), 'nothing read from outside the store');
    assert.ok(existsSync(outside), 'nothing deleted outside the store');
  });
});

// BH-009: an error in a later turn is a failed turn, not a lost chat. Only a
// chat the CLI can't open at all is started afresh — and the tab is told.
describe('a turn that fails in an existing chat', () => {
  let h;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [
          { steps: [{ text: 'first reply' }] },
          { steps: [{ text: 'about to fail' }, { throw: 'API Error: 529 Overloaded' }] },
          { steps: [{ text: 'still here' }] },
          { failBeforeInit: 'No conversation found with session ID' },
          { steps: [{ text: 'new chat' }] },
        ],
      },
    });
  });
  after(async () => { await h.stop(); });

  test('the next message continues the same chat', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({ type: 'prompt', text: 'remember PELICAN' });
    const { id } = await c.waitFor('session');
    await c.waitFor('result');

    c.send({ type: 'prompt', text: 'fail please' });
    await c.waitFor('error');
    c.messages.length = 0;

    c.send({ type: 'prompt', text: 'what was the word?' });
    await c.waitFor('result');
    const q = h.records('query').at(-1);
    assert.equal(q.options.resume, id, 'resumed the chat that had the error');
    assert.ok(!c.all('session').some((m) => m.id !== id), 'no new chat was started');
  });

  test('a chat the CLI cannot open starts afresh, and says so', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    const { sessionId: old } = c.all('history').at(-1);
    c.send({ type: 'prompt', text: 'hello again' });
    await c.waitFor('error');
    c.messages.length = 0;

    c.send({ type: 'prompt', text: 'and again' });
    const s = await c.waitFor('session');
    assert.notEqual(s.id, old);
    assert.equal(s.replaced, old, 'the tab is told which chat was replaced');
    await c.waitFor('result');
  });
});
