/*
 * repairs, http and ws — the commands for Home Assistant itself — plus the
 * config-check warning about a leftover `http:` block.
 *
 * The http API's shape and its restart / 5-minute-promote behaviour come from
 * homeassistant/components/http/{websocket_api,config}.py; the fake below acts
 * it out: configure stages a pending config and "restarts" (Core stops answering
 * for a moment), and the new config only becomes stable when promoted.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startFakeHa, runTool } from '../helpers/fake-ha.mjs';

const tool = (args, opts) => runTool('ha-tools', args, opts);
const sent = (ha, type) => ha.requests.filter((r) => r.ws === type).map((r) => r.message);

const ISSUES = [
  { domain: 'http', issue_id: 'yaml_still_present_after_migration', severity: 'warning', breaks_in_ha_version: '2027.2.0',
    ignored: false, is_fixable: false, learn_more_url: null, translation_key: 'yaml_still_present_after_migration',
    translation_placeholders: null, created: '2026-11-01T10:00:00+00:00', dismissed_version: null },
  { domain: 'hue', issue_id: 'old_bridge', severity: 'error', breaks_in_ha_version: null, ignored: false, is_fixable: true },
  { domain: 'zha', issue_id: 'quiet', severity: 'warning', ignored: true, is_fixable: false, dismissed_version: '2026.10.0' },
];

describe('repairs', () => {
  let ha;
  before(async () => {
    ha = await startFakeHa({ commands: { 'repairs/list_issues': { issues: ISSUES }, 'repairs/ignore_issue': null } });
  });
  after(async () => { await ha.close(); });

  test('lists active, not-ignored issues, most severe first', async () => {
    const r = await tool(['repairs', '--json'], { ha });
    assert.equal(r.code, 0);
    assert.equal(r.json.success, true);
    assert.deepEqual(r.json.data.map((i) => `${i.domain}/${i.issue_id}`), ['hue/old_bridge', 'http/yaml_still_present_after_migration']);
    assert.equal(r.json.data[1].breaks_in_ha_version, '2027.2.0');
  });

  test('--all includes ignored ones', async () => {
    const r = await tool(['repairs', '--all', '--json'], { ha });
    assert.equal(r.json.count, 3);
  });

  test('text output names the domain, issue and when it breaks', async () => {
    const r = await tool(['repairs'], { ha });
    assert.match(r.stdout, /warning {2}· {2}http \/ yaml_still_present_after_migration {2}· {2}breaks in 2027\.2\.0/);
  });

  test('ignore sends repairs/ignore_issue', async () => {
    const r = await tool(['repairs', 'ignore', 'http', 'yaml_still_present_after_migration'], { ha });
    assert.equal(r.code, 0);
    assert.deepEqual(sent(ha, 'repairs/ignore_issue').at(-1),
      { type: 'repairs/ignore_issue', domain: 'http', issue_id: 'yaml_still_present_after_migration', ignore: true,
        id: sent(ha, 'repairs/ignore_issue').at(-1).id });
  });

  test('ignore without an issue is a usage error', async () => {
    const r = await tool(['repairs', 'ignore', 'http'], { ha });
    assert.equal(r.code, 2);
  });
});

const DEFAULT = { server_port: 8123, cors_allowed_origins: ['https://cast.home-assistant.io'], login_attempts_threshold: -1,
  ip_ban_enabled: true, use_x_frame_options: true, ssl_profile: 'intermediate_v6' };

/** A fake HA whose http config behaves like core's: configure → pending + restart, promote → stable. */
async function httpHa({ applyFails = false } = {}) {
  const store = {
    stable: { ...DEFAULT, created_at: '2026-08-07T09:00:00+00:00', error: null, error_message: null },
    pending: null, revert_at: null, active_config_type: 'stable', default: DEFAULT,
  };
  const status = {};
  const ha = await startFakeHa({
    status,
    rest: { 'core/api/config': { state: 'RUNNING' } },
    commands: {
      'http/config': () => store,
      'http/config/configure': (msg) => {
        if ('created_at' in msg.config || 'error' in msg.config) throw new Error('extra keys not allowed');
        const changed = JSON.stringify(msg.config) !== JSON.stringify(store.pending);
        store.pending = { ...msg.config, created_at: '2026-11-30T10:00:00+00:00', error: null, error_message: null };
        if (changed) {
          // The restart: Core stops answering for a moment, then starts on the pending config.
          status['core/api/config'] = 503;
          setTimeout(() => {
            delete status['core/api/config'];
            if (applyFails) {
              store.pending = { ...store.pending, error: 'apply_failed', error_message: 'port 80 in use' };
            } else {
              store.active_config_type = 'pending';
              store.revert_at = '2026-11-30T10:05:00+00:00';
            }
          }, 300);
        }
        return { restart: changed };
      },
      'http/config/promote': () => {
        if (!store.pending || store.pending.error) throw new Error('not_allowed');
        store.stable = store.pending;
        store.pending = null;
        store.revert_at = null;
        store.active_config_type = 'stable';
        return null;
      },
    },
  });
  return { ha, store };
}

const FAST = { HA_TOOLS_POLL_MS: '50' };

describe('http', () => {
  test('show prints the stable settings and marks what differs from the default', async () => {
    const { ha } = await httpHa();
    try {
      const r = await tool(['http', 'show'], { ha });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /Active config: stable/);
      assert.match(r.stdout, /login_attempts_threshold\s+-1\n/);
    } finally { await ha.close(); }
  });

  test('set without --yes refuses before connecting, and says why', async () => {
    const { ha } = await httpHa();
    try {
      const r = await tool(['http', 'set', 'ip_ban_enabled=true'], { ha });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /restarts Home Assistant/);
      assert.equal(ha.requests.filter((x) => x.ws).length, 0, 'nothing was sent');
    } finally { await ha.close(); }
  });

  test('set merges, applies, waits out the restart, then promotes', async () => {
    const { ha, store } = await httpHa();
    try {
      const r = await tool(['http', 'set', 'login_attempts_threshold=5', 'cors_allowed_origins=', '--yes', '--json'], { ha, env: FAST });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.promoted, true);
      const config = sent(ha, 'http/config/configure')[0].config;
      assert.equal(config.login_attempts_threshold, 5);
      assert.equal(config.ip_ban_enabled, true, 'untouched keys are kept');
      assert.equal('cors_allowed_origins' in config, false, 'an empty value removes the key');
      assert.equal('created_at' in config, false, 'meta keys are not sent');
      assert.equal(sent(ha, 'http/config/promote').length, 1);
      assert.equal(store.stable.login_attempts_threshold, 5);
      assert.equal(store.pending, null);
    } finally { await ha.close(); }
  });

  test('a config HA could not apply is reported as a failure, not promoted', async () => {
    const { ha } = await httpHa({ applyFails: true });
    try {
      const r = await tool(['http', 'set', 'server_port=80', '--yes', '--json'], { ha, env: FAST });
      assert.equal(r.code, 1);
      assert.equal(r.json.success, false);
      assert.match(r.json.error, /apply_failed: port 80 in use/);
      assert.equal(sent(ha, 'http/config/promote').length, 0);
    } finally { await ha.close(); }
  });

  test('when HA says nothing changed, it does not wait for a restart', async () => {
    const ha = await startFakeHa({
      commands: {
        'http/config': { stable: DEFAULT, pending: null, active_config_type: 'stable', default: DEFAULT },
        'http/config/configure': { restart: false },
      },
    });
    try {
      const r = await tool(['http', 'set', 'ip_ban_enabled=true', '--yes', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.changed, false);
      assert.equal(sent(ha, 'http/config/promote').length, 0);
    } finally { await ha.close(); }
  });

  test('bad values are usage errors', async () => {
    for (const bad of ['login_attempts_threshold=0', 'ip_ban_enabled=maybe', 'server_port=70000', 'nonsense=1']) {
      const r = await tool(['http', 'set', bad, '--yes']);
      assert.equal(r.code, 2, bad);
    }
  });
});

describe('ws', () => {
  let ha;
  before(async () => {
    ha = await startFakeHa({ commands: { 'config/label_registry/list': [{ label_id: 'claude', name: 'Claude' }] } });
  });
  after(async () => { await ha.close(); });

  test('sends the type with the fields merged in, and prints the result', async () => {
    const r = await tool(['ws', 'config/label_registry/list', '{"extra":1,"id":99}', '--json'], { ha });
    assert.equal(r.code, 0);
    assert.deepEqual(r.json.data, [{ label_id: 'claude', name: 'Claude' }]);
    const m = sent(ha, 'config/label_registry/list').at(-1);
    assert.equal(m.extra, 1);
    assert.notEqual(m.id, 99, 'the id is ours, not the caller\'s');
  });

  test('an error from Home Assistant exits 1 with its message', async () => {
    const r = await tool(['ws', 'no/such/thing'], { ha });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown_command/);
  });

  test('invalid JSON is a usage error', async () => {
    const r = await tool(['ws', 'a/b', '{nope'], { ha });
    assert.equal(r.code, 2);
  });
});

describe('config-check and a leftover http: block', () => {
  test('warns, without failing the check', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ha-cfg-'));
    writeFileSync(path.join(dir, 'configuration.yaml'), 'default_config:\n\nhttp:\n  ip_ban_enabled: true\n');
    const ha = await startFakeHa({ rest: { 'core/api/config/core/check_config': { result: 'valid', errors: null } } });
    try {
      const r = await tool(['config-check', '--no-log-scan', '--json'], { ha, env: { HA_CONFIG_DIR: dir } });
      assert.equal(r.code, 0);
      assert.equal(r.json.success, true);
      assert.match(r.json.data.warnings[0], /line 3: a top-level http: block.*IGNORED/);
    } finally { await ha.close(); }
  });
});
