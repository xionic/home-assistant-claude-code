/*
 * Bug-hunt adapter for Claude Code Chat (the HA app in claude-code-ui/).
 *
 * Boots the real server/index.js against a scratch /data, /config and HOME
 * under the run dir, with the Agent SDK swapped for .bughunt/stub/hunt-sdk.mjs
 * (prompt-driven, no tokens, writes real transcripts). No SUPERVISOR_TOKEN, so
 * nothing reaches a Home Assistant; no ANTHROPIC_API_KEY; a fake
 * .credentials.json so the app believes it is a signed-in subscription.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'claude-code-ui');
const LOADER = path.join(ROOT, '.bughunt', 'stub', 'loader.mjs');
const LIVE_PORT = 7681;

function paths(runDir) {
  const data = path.join(runDir, 'data');
  const home = path.join(runDir, 'home');
  const work = path.join(runDir, 'config');
  return {
    data, home, work,
    claudeConfig: path.join(data, '.config', 'claude'),
    store: path.join(home, '.claude', 'projects', work.replace(/\//g, '-')),
  };
}

function serve(inst, tools) {
  const p = paths(inst.dataDir);
  const log = path.join(inst.dataDir, 'server.log');
  inst.pid = tools.spawnService({
    runId: inst.runId, cmd: process.execPath, args: ['--import', LOADER, path.join(APP, 'server', 'index.js')],
    cwd: APP, log,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', NODE_PATH: '',
      SERVER_HOST: '127.0.0.1', SERVER_PORT: String(inst.port),
      WORK_DIR: p.work, DATA_DIR: p.data, HOME: p.home, ANTHROPIC_CONFIG_DIR: p.claudeConfig,
      FRONTEND_DIR: path.join(APP, 'frontend'),
      PLUGIN_DIR: path.join(APP, 'plugins', 'homeassistant-config'),
      MAX_CONCURRENT_CHATS: inst.maxChats || '3',
      VERBOSE_LOGGING: 'true',
      HA_SUPERVISOR_URL: 'http://127.0.0.1:9', HA_CORE_URL: 'http://127.0.0.1:9',
    },
  });
  return tools.waitHttp(inst.url, { log });
}

export default {
  name: 'Claude Code Chat',
  async start({ root, runId, runDir, tools }) {
    const port = await tools.freePort(root, 8860, [LIVE_PORT]);
    const p = paths(runDir);
    for (const d of [p.data, p.home, p.work, p.claudeConfig, p.store]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(p.claudeConfig, '.credentials.json'), JSON.stringify({ stub: true }));
    fs.writeFileSync(path.join(p.work, 'configuration.yaml'), 'homeassistant:\n  name: Bughunt\n');
    const inst = { runId, port, url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws`,
      dataDir: runDir, store: p.store, appData: p.data, workDir: p.work };
    await serve(inst, tools);
    return inst;
  },
  async restart(inst, tools) {
    await tools.stopService({ runId: inst.runId, pid: inst.pid, port: inst.port });
    const next = { ...inst };
    await serve(next, tools);
    return next;
  },
  stop: (inst, tools) => tools.stopService({ runId: inst.runId, pid: inst.pid, port: inst.port }),
  async context(j, inst) {
    const require = createRequire(path.join(APP, 'package.json'));
    const { WebSocket } = require('ws');
    /** A raw protocol client, as a second "tab" without a browser. */
    const ws = async () => {
      const sock = new WebSocket(inst.wsUrl);
      const msgs = [];
      sock.on('message', (r) => { try { msgs.push(JSON.parse(r)); } catch {} });
      await new Promise((res, rej) => { sock.once('open', res); sock.once('error', rej); });
      return {
        msgs, sock,
        send: (m) => sock.send(JSON.stringify(m)),
        async waitFor(pred, timeout = 5000) {
          const test = typeof pred === 'string' ? (m) => m.type === pred : pred;
          const t0 = Date.now();
          for (;;) {
            const hit = msgs.find(test);
            if (hit) return hit;
            if (Date.now() - t0 > timeout) throw new Error(`ws timeout; saw ${msgs.map((m) => m.type).join(',')}`);
            await new Promise((r) => setTimeout(r, 25));
          }
        },
        close: () => sock.close(),
      };
    };
    const transcripts = () => fs.existsSync(inst.store)
      ? fs.readdirSync(inst.store).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, '')) : [];
    const readTranscript = (id) => fs.readFileSync(path.join(inst.store, `${id}.jsonl`), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const serverLog = () => fs.readFileSync(path.join(inst.dataDir, 'server.log'), 'utf8');
    return { ws, transcripts, readTranscript, serverLog };
  },
};
