#!/usr/bin/env node
/*
 * Regenerate the README screenshots in docs/images/.
 *
 *   node tools/screenshots.mjs            # needs Chromium (or CHROME_PATH)
 *
 * It boots the real server and frontend with the test suite's scripted Agent SDK
 * (claude-code-ui/test/helpers) and a tiny fake Supervisor that knows a handful
 * of invented demo entities, then drives headless Chromium through each scene.
 * Nothing comes from a real Home Assistant or a real Claude account.
 *
 * It lives in tools/ rather than claude-code-ui/ so editing it doesn't queue a CI
 * image build. Run `npm install` in claude-code-ui first (it uses puppeteer-core
 * and ws from there).
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const APP = path.join(REPO, 'claude-code-ui');
const OUT = path.join(REPO, 'docs', 'images');

const { startServer, userLine, assistantLine } = await import(
  pathToFileURL(path.join(APP, 'test', 'helpers', 'server-harness.mjs')));
const require = createRequire(path.join(APP, 'package.json'));
const puppeteer = (await import(pathToFileURL(require.resolve('puppeteer-core')))).default;

const executablePath = [process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].filter(Boolean).find((p) => existsSync(p));
if (!executablePath) { console.error('No Chrome found; set CHROME_PATH.'); process.exit(1); }

// ── Demo world ───────────────────────────────────────────────────────────────
const STATES = [
  { entity_id: 'automation.evening_lights', state: 'on', attributes: { id: '1733240000001', friendly_name: 'Evening lights' } },
  { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: 'Living room' } },
  { entity_id: 'light.hallway', state: 'off', attributes: { friendly_name: 'Hallway' } },
  { entity_id: 'sensor.outdoor_illuminance', state: '42', attributes: { unit_of_measurement: 'lx' } },
  { entity_id: 'binary_sensor.hallway_motion', state: 'off', attributes: {} },
  { entity_id: 'sensor.energy_today', state: '7.4', attributes: { unit_of_measurement: 'kWh' } },
];
const SERVICES = [
  { domain: 'notify', services: { mobile_app_pixel_9: {}, mobile_app_ipad: {}, send_message: {}, persistent_notification: {} } },
  { domain: 'light', services: { turn_on: {}, turn_off: {} } },
];

function fakeSupervisor() {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const route = new URL(req.url, 'http://x').pathname;
      let body = {};
      if (route === '/core/api/states') body = STATES;
      else if (route === '/core/api/services') body = SERVICES;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// ── The scripted turns, consumed in order by each query() ────────────────────
const hour = 3600;
const now = Math.floor(Date.now() / 1000);
const rateLimit = {
  emit: {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: 0.15, resetsAt: now + 3 * hour, status: 'allowed' },
        seven_day: { utilization: 0.19, resetsAt: now + 4 * 24 * hour, status: 'allowed' },
      },
    },
  },
};

const REPLY = `Done — I've added an automation and reloaded it.

automation.evening_lights turns on light.living_room when sensor.outdoor_illuminance drops below 15 lx, but only between 16:00 and 23:00 so it won't fire at dawn.

\`\`\`yaml
- alias: Evening lights
  triggers:
    - trigger: numeric_state
      entity_id: sensor.outdoor_illuminance
      below: 15
  conditions:
    - condition: time
      after: "16:00:00"
      before: "23:00:00"
  actions:
    - action: light.turn_on
      target: { entity_id: light.living_room }
\`\`\`

It's live now — tap it above to open the editor, or check sensor.outdoor_illuminance to see the current reading.`;

const bash = (command, description, extra = {}) =>
  ({ tool: { name: 'Bash', input: { command, description }, output: 'ok', ...extra } });

const scenario = {
  runs: [
    // 1. The main chat: four tool calls fold into one row, then the reply.
    {
      steps: [
        { sleep: 150 },
        bash('ha-tools states-filter "*illuminance*"', 'Find the outdoor light sensor'),
        bash('ha-tools history sensor.outdoor_illuminance --days 3', 'See what dusk looks like'),
        { tool: { name: 'Edit', input: { file_path: '/config/automations.yaml', old_string: '', new_string: '- alias: Evening lights' }, output: 'ok' } },
        bash('ha-tools reload automation --expect automation.evening_lights', 'Reload and check it loaded'),
        { contextUsage: { totalTokens: 31200, maxTokens: 200000, autoCompactThreshold: 160000 } },
        rateLimit,
        { text: REPLY },
      ],
    },
    // 2. A permission prompt with an "Always" rule.
    {
      steps: [
        { text: "I'll switch it on so you can see it works." },
        bash('ha-tools call light turn_on --entity light.living_room', 'Turn on the living room light', {
          output: 'light.turn_on completed',
          suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings',
            rules: [{ toolName: 'Bash', ruleContent: 'ha-tools call:*' }] }],
        }),
        { contextUsage: { totalTokens: 33800, maxTokens: 200000, autoCompactThreshold: 160000 } },
        { text: 'The living room light is on.' },
      ],
    },
    // 3. A second chat, left waiting on a permission prompt.
    {
      steps: [
        bash('ha-tools timeline binary_sensor.hallway_motion light.hallway --days 1 --between 22:00-07:00',
          'Line up motion and the hallway light overnight'),
        { text: 'Found it.' },
      ],
    },
    // 4. A third chat, still working when the Sessions list is shown.
    {
      steps: [
        { text: 'Looking at your energy sensors…' },
        { sleep: 120000 },
      ],
    },
  ],
};

// Older chats, so the Sessions list looks lived in.
const DAY = 24 * hour * 1000;
// Each has a reply, so a search has something to find besides titles.
const OLD = {
  'a1b2c3d4-0000-4000-8000-000000000001': ['Why did the heating come on at 3am?', 2 * DAY,
    "The heating came on for the boiler's frost protection: climate.hallway read 6.8 °C at 02:57, below its 7 °C floor, so it ran for twenty minutes. Nothing is wrong."],
  'a1b2c3d4-0000-4000-8000-000000000002': ['Tidy up the kitchen dashboard', 3 * DAY,
    'Done. The kitchen view now has the blinds, the under-cabinet lights and the oven power. I moved the heating card to the main view with the other thermostats.'],
  'a1b2c3d4-0000-4000-8000-000000000003': ['Add a low-battery alert for door sensors', 6 * DAY,
    'Added automation.door_sensor_low_battery. It notifies your phone when any door sensor drops below 15%, once a day at 18:00.'],
};

// ── Drive it ────────────────────────────────────────────────────────────────
const sup = await fakeSupervisor();
const sessions = Object.fromEntries(Object.entries(OLD).map(([id, [title, , reply]]) =>
  [id, [userLine(title), assistantLine([{ type: 'text', text: reply }])]]));
const h = await startServer({
  scenario,
  sessions,
  env: {
    SUPERVISOR_TOKEN: 'demo',
    HA_SUPERVISOR_URL: `http://127.0.0.1:${sup.address().port}`,
    MAX_CONCURRENT_CHATS: '3',
  },
});
for (const [id, [, age]] of Object.entries(OLD)) {
  const t = new Date(Date.now() - age);
  utimesSync(path.join(h.store, `${id}.jsonl`), t, t);
}

const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.emulateTimezone('Europe/London');
  await (await page.createCDPSession()).send('Emulation.setLocaleOverride', { locale: 'en-GB' });
  await page.setViewport({ width: 430, height: 780, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.goto(h.baseUrl, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.getElementById('status-dot')?.classList.contains('connected'),
    { timeout: 5000 }).catch(() => {});

  mkdirSync(OUT, { recursive: true });
  const shot = async (name) => {
    await new Promise((r) => setTimeout(r, 400));   // let transitions settle
    await page.screenshot({ path: path.join(OUT, name) });
    console.log('wrote', path.join('docs/images', name));
  };
  const waitText = (t, timeout = 10000) =>
    page.waitForFunction((s) => document.body.innerText.includes(s), { timeout }, t);
  const send = async (text) => {
    await page.click('#prompt-input');
    await page.type('#prompt-input', text);
    await page.click('#send-btn');
  };
  const setMode = async (mode) => {
    await page.select('#perm-mode', mode);
  };

  // Scene 1 — the chat.
  await setMode('bypass');
  await send('Turn the living room lights on automatically when it gets dark, and tell me what you set up.');
  await waitText("It's live now");
  await page.waitForFunction(() => !document.querySelector('.working, .thinking:not(.hidden)'), { timeout: 5000 }).catch(() => {});
  await setMode('ask');
  await page.evaluate(() => { const m = document.querySelector('.messages'); m.scrollTop = 0; });
  await shot('chat.png');

  // Scene 2 — a permission prompt.
  await send('Turn it on now so I can check it.');
  await page.waitForSelector('#permission-overlay:not(.hidden)', { timeout: 10000 });
  await shot('permission.png');
  await page.click('#perm-allow');
  await waitText('The living room light is on.');

  // Scene 3 — settings.
  await page.click('#settings-btn');
  await page.waitForSelector('#settings-panel:not(.hidden)');
  await page.evaluate(() => {
    const pick = (sel, match) => {
      const el = document.querySelector(sel);
      const opt = [...el.options].find((o) => match(o));
      if (opt) { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    pick('#model-select', (o) => /Opus 5\.5/.test(o.textContent));
    pick('#notify-service', (o) => /pixel/.test(o.value));
    const ac = document.getElementById('auto-continue-toggle');
    if (ac && !ac.checked && !ac.disabled) ac.click();
  });
  await shot('settings.png');
  await page.click('#settings-btn');

  // Scene 4 — several chats: one waiting on you, one working.
  await page.click('#new-session-btn');
  await send('Why did the hallway light stay on last night?');
  await page.waitForSelector('#permission-overlay:not(.hidden)', { timeout: 10000 });
  await page.click('#perm-later');                 // set it aside; the chat stays waiting
  await page.waitForSelector('#permission-overlay.hidden');
  await page.click('#new-session-btn');
  await send('Make a dashboard for the energy sensors');
  try { await waitText('Looking at your energy sensors'); }
  catch (e) {
    await page.screenshot({ path: '/tmp/ss-debug.png' });
    console.error(h.stdout.split('\n').slice(-40).join('\n'));
    throw e;
  }
  await page.click('#sessions-btn');
  await page.waitForSelector('#sessions-panel:not(.hidden)');
  await shot('sessions.png');

  // Scene 5 — searching every chat: a title hit, then a passing mention.
  await page.type('#sessions-search', 'heating');
  await page.waitForSelector('.session-snippet mark', { timeout: 5000 });
  await shot('search.png');
} finally {
  await browser.close();
  await h.stop();
  sup.close();
}
if (errors.length) { console.error('Console errors:\n' + errors.join('\n')); process.exitCode = 1; }
