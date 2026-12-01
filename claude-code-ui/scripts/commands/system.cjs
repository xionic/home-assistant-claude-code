/*
 * system — Home Assistant's own health and settings: `repairs`, `http`, and the
 * raw `ws` escape hatch.
 *
 * Why these exist: a real session was asked to "deal with the http config
 * warning" and found that none of it was reachable. The warning was a *repair*
 * (not in the log, not in config-check), the `http:` YAML it tried to edit had
 * been ignored since HA 2026.8 moved the settings into `.storage/http`, and the
 * only supported way to change them was an undocumented WebSocket API — which it
 * reached by writing its own WebSocket client, twice.
 *
 * The http API, as read from homeassistant/components/http/{websocket_api,config}.py
 * (dev, 2026-11) — all three commands are admin-only:
 *
 *   http/config            → { stable, pending, revert_at, active_config_type, default }
 *   http/config/configure  { config }  stages `config` as *pending*, answers
 *                          { restart: bool }, then itself calls homeassistant.restart
 *                          when the pending slot changed. Refused unless HA is running.
 *   http/config/promote    pending → stable. Must happen within 5 minutes of the start
 *                          that brought the pending config up; otherwise HA marks it
 *                          `error: not_promoted`, reverts to stable and RESTARTS AGAIN.
 *                          A pending config that could not be applied at all (a port that
 *                          will not bind) is marked `apply_failed` and HA starts on stable.
 *
 * So `http set` is configure → wait for HA to go down and come back → re-read →
 * promote. Stopping after the first restart, as a naive client would, gets the
 * change silently undone five minutes later.
 */
const { connect } = require('../lib/ha-ws.cjs');
const { UsageError } = require('../lib/ha-args.cjs');
const { core } = require('../lib/ha-rest.cjs');
const { parseDuration } = require('../lib/ha-time.cjs');

/* ---------------------------------------------------------------- repairs */

/** Active, not-ignored issues — what Settings → Repairs shows. */
async function activeRepairs(ws, { includeIgnored = false } = {}) {
  const result = await ws.send({ type: 'repairs/list_issues' });
  return (result?.issues || [])
    .filter((i) => includeIgnored || !i.ignored)
    .map((i) => ({
      domain: i.domain,
      issue_id: i.issue_id,
      severity: i.severity,
      breaks_in_ha_version: i.breaks_in_ha_version ?? null,
      is_fixable: Boolean(i.is_fixable),
      ignored: Boolean(i.ignored),
      learn_more_url: i.learn_more_url ?? null,
      translation_key: i.translation_key ?? null,
      translation_placeholders: i.translation_placeholders ?? null,
      created: i.created ?? null,
    }));
}

const SEVERITY_ORDER = { critical: 0, error: 1, warning: 2 };

const repairs = {
  name: 'repairs',
  mutates: true,
  mutatesNote: '`ignore` / `unignore` change Home Assistant; `list` (the default) only reads.',
  usage: '[list | ignore <domain> <issue_id> | unignore <domain> <issue_id>] [--all]',
  summary: 'Repair issues Home Assistant is raising (Settings → Repairs) — often the "warning" a user means. Not in the log or config-check.',
  details: '  list (default)        active issues that are not ignored: domain, issue_id, severity, breaks_in_ha_version\n' +
    '  ignore <d> <id>       hide an issue, as the UI\'s "Ignore" does (it stays recorded)\n' +
    '  unignore <d> <id>     show it again\n' +
    'Fix the cause rather than ignoring an issue unless the user asks — an ignored issue still breaks in breaks_in_ha_version.',
  flags: { all: 'bool' },
  flagHelp: { '--all': 'list ignored issues too' },
  max: 3,
  examples: [
    [''],
    ['--json'],
    ['ignore http yaml_still_present_after_migration', 'only if the user asks'],
  ],
  async run({ ws, pos, opt, out }) {
    const [action = 'list', domain, issueId] = pos;
    if (action === 'list') {
      if (pos.length > 1) throw new UsageError('list takes no arguments');
      const rows = (await activeRepairs(ws, { includeIgnored: opt.all }))
        .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9)
          || a.domain.localeCompare(b.domain) || a.issue_id.localeCompare(b.issue_id));
      if (out.isJson || out.isCompact) {
        out.data(rows, { command: 'repairs', count: rows.length });
        return;
      }
      if (!rows.length) { console.log(opt.all ? 'No repair issues.' : 'No active repair issues.'); return; }
      for (const r of rows) {
        const bits = [r.severity, `${r.domain} / ${r.issue_id}`];
        if (r.breaks_in_ha_version) bits.push(`breaks in ${r.breaks_in_ha_version}`);
        if (r.is_fixable) bits.push('fixable in the UI');
        if (r.ignored) bits.push('ignored');
        console.log(bits.join('  ·  '));
        const ph = r.translation_placeholders && Object.keys(r.translation_placeholders).length
          ? `    ${JSON.stringify(r.translation_placeholders)}` : null;
        if (ph) console.log(ph);
        if (r.learn_more_url) console.log(`    ${r.learn_more_url}`);
      }
      if (out.showHeaders) console.log(`\n${rows.length} issue${rows.length === 1 ? '' : 's'}`);
      return;
    }
    if (action !== 'ignore' && action !== 'unignore') {
      throw new UsageError(`unknown action "${action}" (expected list, ignore or unignore)`);
    }
    if (!domain || !issueId) throw new UsageError(`${action} needs a domain and an issue_id (see \`ha-tools repairs\`)`);
    await ws.send({ type: 'repairs/ignore_issue', domain, issue_id: issueId, ignore: action === 'ignore' });
    out.data({ domain, issue_id: issueId, ignored: action === 'ignore' }, { command: 'repairs' });
  },
};

/* ------------------------------------------------------------------- http */

// What the storage schema accepts, and how a `key=value` is read. Everything not
// listed here (created_at, error, error_message) is set by HA and must not be sent.
const HTTP_KEYS = {
  login_attempts_threshold: 'threshold',
  ip_ban_enabled: 'bool',
  use_x_frame_options: 'bool',
  use_x_forwarded_for: 'bool',
  ssl_peer_certificate_remote: 'bool',
  server_port: 'port',
  cors_allowed_origins: 'list',
  trusted_proxies: 'list',
  server_host: 'list',
  ssl_certificate: 'string',
  ssl_key: 'string',
  ssl_peer_certificate: 'string',
  ssl_profile: 'string',
};
const META_KEYS = ['created_at', 'error', 'error_message'];

function stripMeta(config) {
  const c = { ...(config || {}) };
  for (const k of META_KEYS) delete c[k];
  return c;
}

/** Parse one `key=value`. An empty value removes the key (HA then uses its default). */
function parseAssignment(arg) {
  const eq = arg.indexOf('=');
  if (eq < 1) throw new UsageError(`expected key=value, got "${arg}"`);
  const key = arg.slice(0, eq).trim();
  const raw = arg.slice(eq + 1).trim();
  const kind = HTTP_KEYS[key];
  if (!kind) throw new UsageError(`unknown http setting "${key}" (known: ${Object.keys(HTTP_KEYS).join(', ')})`);
  if (raw === '') return [key, undefined];
  switch (kind) {
    case 'bool':
      if (/^(true|yes|on|1)$/i.test(raw)) return [key, true];
      if (/^(false|no|off|0)$/i.test(raw)) return [key, false];
      throw new UsageError(`${key} must be true or false`);
    case 'threshold': {
      const n = Number(raw);
      if (!Number.isInteger(n) || (n < 1 && n !== -1)) throw new UsageError(`${key} must be a positive whole number, or -1 for no limit`);
      return [key, n];
    }
    case 'port': {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError(`${key} must be a port number (1-65535)`);
      return [key, n];
    }
    case 'list': {
      if (raw.startsWith('[')) {
        let v;
        try { v = JSON.parse(raw); } catch (e) { throw new UsageError(`${key}: invalid JSON list (${e.message})`); }
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new UsageError(`${key} must be a list of strings`);
        return [key, v];
      }
      return [key, raw.split(',').map((s) => s.trim()).filter(Boolean)];
    }
    default:
      return [key, raw];
  }
}

/** One line per key, marking what differs from HA's defaults. */
function describeConfig(label, config, defaults) {
  if (!config) return [`${label}: (none)`];
  const lines = [`${label}:`];
  for (const [k, v] of Object.entries(config)) {
    if (META_KEYS.includes(k) && (v === null || v === undefined)) continue;
    const isDefault = defaults && k in defaults && JSON.stringify(defaults[k]) === JSON.stringify(v);
    lines.push(`  ${k.padEnd(28)}${JSON.stringify(v)}${isDefault ? '' : (defaults && !META_KEYS.includes(k) ? '   (changed from default)' : '')}`);
  }
  return lines;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Is Core answering, and fully started? (`/api/config` reports state RUNNING once it is.) */
async function coreRunning() {
  try {
    const cfg = await core('config', { timeoutMs: 5000 });
    return !cfg?.state || cfg.state === 'RUNNING';
  } catch {
    return false;
  }
}

/**
 * Wait for the restart configure triggered: first for Core to stop answering
 * (it answers configure *before* restarting, so "it's up" right away proves
 * nothing), then for it to be running again.
 */
async function waitForRestart(deadline, log) {
  const pollMs = Number(process.env.HA_TOOLS_POLL_MS) || 2000;
  const downBy = Math.min(deadline, Date.now() + 60000);
  let wentDown = false;
  while (Date.now() < downBy) {
    if (!(await coreRunning())) { wentDown = true; break; }
    await sleep(pollMs);
  }
  log(wentDown ? 'Home Assistant is restarting…' : 'Home Assistant did not visibly go down; checking whether it restarted anyway…');
  do {
    if (await coreRunning()) return true;
    await sleep(pollMs);
  } while (Date.now() < deadline);
  return false;
}

/** Promote a pending config if HA is running on it; report what happened. */
async function settlePending(ws2) {
  const state = await ws2.send({ type: 'http/config' });
  const pending = state?.pending;
  if (pending?.error) {
    return { ok: false, state, message: `the new settings were rejected (${pending.error}${pending.error_message ? `: ${pending.error_message}` : ''}); Home Assistant is running on the previous ones` };
  }
  if (pending && state.active_config_type === 'pending') {
    await ws2.send({ type: 'http/config/promote' });
    const after = await ws2.send({ type: 'http/config' });
    return { ok: true, promoted: true, state: after };
  }
  if (pending) {
    return { ok: false, state, message: `a pending config exists but Home Assistant is running on "${state.active_config_type}", so it was not promoted` };
  }
  return { ok: true, promoted: false, state };
}

const http = {
  name: 'http',
  mutates: true,
  mutatesNote: '`set` and `promote` change Home Assistant, and `set` RESTARTS it. Ask the user before running `set`.',
  usage: '<show | set key=value… --yes | promote>',
  summary: 'Home Assistant\'s HTTP server settings (ip_ban_enabled, login_attempts_threshold, cors, proxies, port, SSL). Since 2026.8 these live in .storage/http and the http: YAML is IGNORED.',
  details: '  show                       the stable settings, and any pending (unconfirmed) config and its revert time\n' +
    '  set k=v [k=v…] --yes       merge into the stable settings, apply (restarts HA), wait for it to come back, then confirm\n' +
    '                             (promote) the new settings so HA does not revert them 5 minutes later. An empty value\n' +
    '                             (k=) removes a key so HA uses its default; lists are comma-separated or a JSON array.\n' +
    '  promote                    confirm a pending config by hand — only needed if `set` timed out before HA came back\n' +
    `Settings: ${Object.keys(HTTP_KEYS).join(', ')}.\n` +
    'Do not edit the http: block in configuration.yaml (ignored, and raises a repair) or .storage/http by hand.',
  flags: { yes: 'bool', timeout: 'string' },
  flagHelp: {
    '--yes': 'required for `set`: you have the user\'s permission to restart Home Assistant',
    '--timeout D': 'how long `set` waits for HA to come back (default 100s; run in the background for longer)',
  },
  min: 1,
  examples: [
    ['show'],
    ['set ip_ban_enabled=true login_attempts_threshold=5 --yes', 'restarts Home Assistant — ask first'],
    ['set trusted_proxies=172.30.33.0/24 use_x_forwarded_for=true --yes'],
    ['promote', 'after a `set` that timed out'],
  ],
  // Every `set` mistake is a usage error before anything connects — and certainly
  // before anything restarts.
  validate(parsed) {
    const [action, ...rest] = parsed.pos;
    if (!['show', 'set', 'promote'].includes(action)) {
      throw new UsageError(`unknown action "${action}" (expected show, set or promote)`);
    }
    if (action !== 'set') return;
    if (!rest.length) throw new UsageError('set needs at least one key=value');
    const changes = rest.map(parseAssignment);
    if (!parsed.opt.yes) {
      throw new UsageError('`http set` restarts Home Assistant. Ask the user first, then re-run with --yes.');
    }
    let timeoutMs = 100000;
    if (parsed.opt.timeout) {
      try { timeoutMs = parseDuration(parsed.opt.timeout); } catch (e) { throw new UsageError(e.message); }
    }
    parsed.fields = { changes, timeoutMs };
  },
  async run({ ws, pos, out, fields: parsedSet }) {
    const [action, ...rest] = pos;
    if (action === 'show') {
      if (rest.length) throw new UsageError('show takes no arguments');
      const state = await ws.send({ type: 'http/config' });
      if (out.isJson || out.isCompact) { out.data(state, { command: 'http' }); return; }
      const lines = [`Active config: ${state.active_config_type}`];
      lines.push(...describeConfig('Stable (confirmed) settings', state.stable, state.default));
      if (state.pending) {
        lines.push('', ...describeConfig('PENDING (not yet confirmed) settings', state.pending, state.default));
        if (state.revert_at) lines.push(`Reverts to stable at ${state.revert_at} unless promoted (\`ha-tools http promote\`).`);
      }
      console.log(lines.join('\n'));
      return;
    }

    if (action === 'promote') {
      if (rest.length) throw new UsageError('promote takes no arguments');
      const result = await settlePending(ws);
      if (!result.ok) { out.fail(result.state, { command: 'http', message: `Error: ${result.message}` }); return; }
      if (!result.promoted) { out.data(result.state, { command: 'http', summary: 'Nothing pending — the stable settings are in use.' }); return; }
      out.data(result.state, { command: 'http', summary: 'Pending settings promoted to stable.' });
      return;
    }

    const { changes, timeoutMs } = parsedSet;

    const before = await ws.send({ type: 'http/config' });
    if (before.pending && !before.pending.error) {
      throw new Error('a pending HTTP config is already waiting to be confirmed — inspect it with `ha-tools http show` and run `ha-tools http promote` (or let it revert) first');
    }
    const config = stripMeta(before.stable || before.default);
    for (const [k, v] of changes) {
      if (v === undefined) delete config[k];
      else config[k] = v;
    }
    if (config.use_x_forwarded_for && !(config.trusted_proxies || []).length) {
      throw new UsageError('use_x_forwarded_for=true needs at least one trusted_proxies entry');
    }

    const log = (m) => console.error(m);
    const answer = await ws.send({ type: 'http/config/configure', config });
    if (!answer?.restart) {
      out.data({ changed: false, config: before.stable }, { command: 'http', summary: 'No change — those are already the stable settings. Home Assistant was not restarted.' });
      return;
    }
    log('Settings staged; Home Assistant is restarting to apply them.');
    ws.close();

    const back = await waitForRestart(Date.now() + timeoutMs, log);
    if (!back) {
      out.fail({ changed: true, promoted: false }, {
        command: 'http',
        message: `Error: Home Assistant did not come back within ${Math.round(timeoutMs / 1000)}s. Once it is up, run \`ha-tools http promote\` within 5 minutes of it starting, or the change is reverted (with another restart).`,
      });
      return;
    }
    const ws2 = await connect();
    try {
      const result = await settlePending(ws2);
      if (!result.ok) { out.fail(result.state, { command: 'http', message: `Error: ${result.message}` }); return; }
      out.data({ changed: true, promoted: result.promoted, stable: result.state.stable }, {
        command: 'http',
        summary: result.promoted
          ? 'Home Assistant restarted on the new settings, and they are now confirmed (stable).'
          : 'Home Assistant restarted; no pending config remained, so nothing needed confirming.',
      });
    } finally {
      ws2.close();
    }
  },
};

/* --------------------------------------------------------------------- ws */

/** Every other ha-tools command's name, read from the sibling modules. */
function otherCommandNames() {
  const fs = require('fs');
  const names = new Set();
  for (const f of fs.readdirSync(__dirname)) {
    if (!f.endsWith('.cjs') || f === 'system.cjs') continue;
    for (const def of require(`./${f}`).commands || []) names.add(def.name);
  }
  return names;
}

// The escape hatch: any WebSocket command, so a session never writes its own
// client again (the one that prompted this wrote two). Prefer a real command
// when one exists — this has no output shaping and no guard rails.
const wsCmd = {
  name: 'ws',
  mutates: true,
  mutatesNote: 'Sends whatever you give it — it can change Home Assistant. Prefer a dedicated command when one exists.',
  usage: '<type> [json_fields | -]',
  summary: 'Send one raw WebSocket command and print its result — for APIs ha-tools has no command for.',
  details: 'json_fields is merged into {"type": <type>} (no "id" — that is added for you); "-" reads it from stdin.\n' +
    'Errors from Home Assistant exit 1 with its error code and message.',
  min: 1,
  max: 2,
  examples: [
    ['config/label_registry/list'],
    ['config/entity_registry/update \'{"entity_id":"light.hall","labels":["claude"]}\''],
    ['repairs/list_issues --json'],
  ],
  // Checked before connecting, so a mistake is a usage error (exit 2), not a round trip.
  validate(parsed) {
    const [type, raw] = parsed.pos;
    // The old ha-ws-client took `ws <command> …`; an agent with that habit gets pointed home.
    if (!type.includes('/') && otherCommandNames().has(type)) {
      throw new UsageError(`\`ws\` sends a raw WebSocket message type — did you mean \`ha-tools ${type}\`?`);
    }
    let fields = {};
    if (raw !== undefined) {
      const text = raw === '-' ? require('fs').readFileSync(0, 'utf8') : raw;
      try { fields = JSON.parse(text); } catch (e) { throw new UsageError(`invalid JSON: ${e.message}`); }
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new UsageError('the JSON must be an object of fields');
    }
    parsed.fields = fields;
  },
  async run({ ws, pos, out, fields }) {
    const [type] = pos;
    delete fields.id;
    const result = await ws.send({ ...fields, type });
    out.data(result ?? null, { command: 'ws' });
  },
};

module.exports = { commands: [repairs, http, wsCmd], activeRepairs, parseAssignment, HTTP_KEYS };
