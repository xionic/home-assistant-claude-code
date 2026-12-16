/*
 * The HTTP surface: the SPA, attachments, and the diagnostic routes — which must
 * be genuinely absent (not merely refusing) unless the `debug` option is on.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { startServer, userLine } from '../helpers/server-harness.mjs';
import { startFakeCore } from '../helpers/fake-core.mjs';

describe('with debug off', () => {
  let h;
  before(async () => { h = await startServer({}); });
  after(async () => { await h.stop(); });

  test('serves the app', async () => {
    const res = await h.get('/');
    assert.equal(res.status, 200);
    assert.match(res.text, /<title>/i);
  });

  test('falls through unknown paths to the app, so ingress deep links work', async () => {
    const res = await h.get('/some/deep/link');
    assert.equal(res.status, 200);
    assert.match(res.text, /<title>/i);
  });

  // The page is same-origin with Home Assistant's frontend (ingress), so the
  // policy is what stops a slip in the markdown sanitiser running anything. BH-003.
  test('the app is served with a script-only-from-here policy', async () => {
    for (const p of ['/', '/app.js', '/some/deep/link']) {
      const res = await fetch(h.baseUrl + p);
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /script-src 'self'(;|$)/, `${p}: ${csp}`);
      assert.match(csp, /object-src 'none'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }
  });

  test('an uploaded .html file is served sandboxed, so it cannot run here', async () => {
    writeFileSync(path.join(h.dataDir, 'uploads', 'evil.html'), '<script>parent.x=1</script>');
    const res = await fetch(h.baseUrl + '/uploads/evil.html');
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /sandbox/);
    assert.match(csp, /default-src 'none'/);
  });

  test('has no diagnostic routes at all', async () => {
    for (const route of ['/diag', '/diag/config', '/diag/sesslist', '/diag/conv']) {
      const res = await h.get(route);
      assert.equal(res.json, null, `${route} answered with JSON while debug is off`);
      assert.match(res.text, /<title>/i);
    }
  });
});

// Every /diag route needs an admin's Home Assistant token now, so these cases
// carry one. The guard itself — who is refused, and with which status — is
// diag-auth.test.mjs; here the token is just the price of entry.
describe('with debug on', () => {
  let h, core;
  const ADMIN = 'admin-token';
  const as = { token: ADMIN };

  before(async () => {
    core = await startFakeCore({ tokens: { [ADMIN]: { isAdmin: true, name: 'Nick' } } });
    h = await startServer({
      env: { DEBUG_MODE: 'true', HA_CORE_WS_URL: core.wsUrl },
      sessions: { 'sess': [userLine('a question')] },
      data: { 'active-session.json': { sessionId: 'sess' } },
    });
  });
  after(async () => { await h.stop(); await core.stop(); });

  test('/diag reports the environment and runs its probes', async () => {
    const res = await h.get('/diag', as);
    assert.equal(res.status, 200);
    assert.equal(res.json.env.has_SUPERVISOR_TOKEN, false, 'no token in the test environment');
    assert.ok('ws_ping' in res.json.tests);
    assert.ok('rest_states' in res.json.tests);
  });

  test('/diag/conv shows the active session and its transcript', async () => {
    const res = await h.get('/diag/conv', as);
    assert.equal(res.json.activeSessionId, 'sess');
    assert.equal(res.json.count, 1);
    assert.equal(res.json.sessionCount, 1);
  });

  test('/diag/sesslist lists the store, and ?id= dumps one transcript', async () => {
    const list = await h.get('/diag/sesslist', as);
    assert.deepEqual(list.json.sessions.map((s) => s.id), ['sess']);
    const one = await h.get('/diag/sesslist?id=sess', as);
    assert.equal(one.json.items[0].text, 'a question');
  });

  test('/diag/grep searches across every stored session', async () => {
    const res = await h.get('/diag/grep?q=question', as);
    assert.equal(res.json.sessionsWithHits, 1);
    assert.match(res.json.results[0].snippets[0].text, /a question/);
  });

  test('/diag/config reports which Claude config files exist', async () => {
    const res = await h.get('/diag/config', as);
    assert.equal(res.json.WORK_DIR, h.workDir);
    assert.ok(Object.keys(res.json.files).length > 0);
  });

  test('/diag/autocontinue can arm a resume without waiting for a real limit', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    const res = await h.get('/diag/autocontinue?simulate=1', as);
    assert.equal(res.json.enabled, true);
    assert.equal(res.json.timerArmed, true);
    const pending = await c.waitFor('auto_continue_pending');
    assert.equal(pending.rateLimitType, 'five_hour');
  });
});

describe('attachments', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: [{ text: 'I can see it' }] }] } });
  });
  after(async () => { await h.stop(); });

  test('are written to disk and referenced by path so Claude can read them', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({
      type: 'prompt', text: 'what is this?', permissionMode: 'bypass',
      attachments: [{ name: 'photo.png', mediaType: 'image/png', data: 'data:image/png;base64,aGVsbG8=' }],
    });
    await c.waitFor('result');

    const sent = h.records('query').at(-1).prompt;
    assert.match(sent, /what is this\?/);
    assert.match(sent, /The user attached 1 file/);
    assert.match(sent, /Use the Read tool/);

    const uploads = readdirSync(path.join(h.dataDir, 'uploads'));
    assert.equal(uploads.length, 1);
    assert.match(uploads[0], /photo\.png$/);
    assert.match(sent, new RegExp(uploads[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  test('are served back so the UI can show a thumbnail', async () => {
    const name = readdirSync(path.join(h.dataDir, 'uploads'))[0];
    const res = await h.get(`/uploads/${name}`);
    assert.equal(res.status, 200);
    assert.equal(res.text, 'hello');
  });

  test('with a hostile filename cannot escape the upload directory', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    c.send({
      type: 'prompt', text: 'and this', permissionMode: 'bypass',
      attachments: [{ name: '../../etc/passwd', mediaType: 'text/plain', data: 'eA==' }],
    });
    await h.waitForRecord((r) => r.kind === 'query' && r.prompt.includes('and this'));
    for (const f of readdirSync(path.join(h.dataDir, 'uploads'))) {
      assert.ok(!f.includes('/'), `upload name ${f} contains a path separator`);
    }
    assert.equal(existsSync(path.join(h.root, 'etc', 'passwd')), false);
  });
});

describe('old attachments', () => {
  test('are cleaned up on boot so /data cannot grow without bound', async () => {
    const first = await startServer({});
    const stale = path.join(first.dataDir, 'uploads', 'stale.png');
    const fresh = path.join(first.dataDir, 'uploads', 'fresh.png');
    writeFileSync(stale, 'x');
    writeFileSync(fresh, 'x');
    const longAgo = Date.now() / 1000 - 30 * 24 * 3600;
    utimesSync(stale, longAgo, longAgo);

    await first.stopServer();
    const second = await startServer({ reuse: first.root });
    try {
      assert.equal(existsSync(stale), false);
      assert.equal(existsSync(fresh), true);
    } finally {
      await second.stop();
    }
  });
});
