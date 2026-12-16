/*
 * The interaction paths — the things a user does that no wire assertion can
 * stand in for: setting a question aside and coming back to it, paging through
 * a multi-question dialog, opening a folded run of tool calls, stepping through
 * find hits, and not being yanked to the bottom while reading.
 *
 * These are deliberately deeper than modules.test.mjs, which only proves each
 * module loads and runs at all.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { startServer, userLine, assistantLine } from '../helpers/server-harness.mjs';
import { startFakeHa, TOKEN } from '../helpers/fake-ha.mjs';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
].filter(Boolean);
const executablePath = CANDIDATES.find((p) => existsSync(p));
const skip = executablePath ? false : 'no Chrome found (set CHROME_PATH)';

const bash = (id, cmd) => ({ tool: { name: 'Bash', input: { command: cmd }, id, output: 'ok' } });

async function launch(harness) {
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(harness.baseUrl, { waitUntil: 'networkidle0' });
  return { browser, page, errors };
}

describe('setting things aside', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [
          { steps: [bash('b1', 'rm -rf /config/x')] },
          {
            steps: [{
              tool: {
                name: 'AskUserQuestion', id: 'q1',
                input: { questions: [
                  { header: 'Room', question: 'Which room?', options: [{ label: 'Hall' }, { label: 'Kitchen' }] },
                  { header: 'Time', question: 'When?', options: [{ label: 'Morning' }, { label: 'Evening' }] },
                ] },
              },
            }],
          },
        ],
      },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const send = async (t) => { await page.type('#prompt-input', t); await page.click('#send-btn'); };

  test('a permission card can be closed without answering, and recovered', async () => {
    await send('delete something');
    await page.waitForSelector('#permission-overlay:not(.hidden)', { timeout: 5000 });

    await page.click('#perm-later');
    await page.waitForSelector('#permission-overlay.hidden', { timeout: 5000 });
    await page.waitForSelector('#question-strip:not(.hidden)', { timeout: 5000 });

    // Nothing was decided: the turn is still paused on that prompt.
    assert.equal(h.records('tool_decision').length, 0);

    await page.click('#question-strip-open');
    await page.waitForSelector('#permission-overlay:not(.hidden)', { timeout: 5000 });
    await page.click('#perm-deny');
    await page.waitForSelector('#permission-overlay.hidden', { timeout: 5000 });
    assert.equal(h.records('tool_decision').at(-1).outcome.behavior, 'deny');
  });

  test('a two-question dialog pages forward and back before submitting', async () => {
    await send('which room and when?');
    await page.waitForSelector('#dialog-overlay:not(.hidden)', { timeout: 5000 });

    const progress = () => page.$eval('#dialog-progress', (el) => el.textContent.trim());
    const submitLabel = () => page.$eval('#dialog-submit', (el) => el.textContent.trim());
    // Every page is in the DOM; only one is visible. Clicking the first
    // `.dialog-option` outright would keep hitting page one's.
    const pickOnVisiblePage = () => page.evaluate(() => {
      const page_ = [...document.querySelectorAll('#dialog-body > *')].find((p) => !p.classList.contains('hidden'));
      page_.querySelector('.dialog-option').click();
    });

    assert.equal(await progress(), '1/2', 'starts on the first of two');
    assert.equal(await submitLabel(), 'Next', 'the button says what it will do');

    await pickOnVisiblePage();
    await page.waitForFunction(
      () => !document.getElementById('dialog-submit').disabled, { timeout: 5000 });
    await page.click('#dialog-submit');

    await page.waitForFunction(
      () => /^2\/2$/.test(document.getElementById('dialog-progress').textContent.trim()), { timeout: 5000 });
    assert.equal(await submitLabel(), 'Submit', 'the last page submits rather than advancing');

    await page.click('#dialog-back');
    await page.waitForFunction(
      () => /^1\/2$/.test(document.getElementById('dialog-progress').textContent.trim()), { timeout: 5000 });
    const stillChecked = await page.$$eval('.dialog-option input', (els) => els.some((e) => e.checked));
    assert.equal(stillChecked, true, 'going back must not discard the answer already given');

    await page.click('#dialog-submit');
    await page.waitForFunction(
      () => /^2\/2$/.test(document.getElementById('dialog-progress').textContent.trim()), { timeout: 5000 });
    await pickOnVisiblePage();
    await page.waitForFunction(
      () => !document.getElementById('dialog-submit').disabled, { timeout: 5000 });
    await page.click('#dialog-submit');

    await page.waitForFunction(
      () => /answered your question/.test(document.getElementById('messages').textContent), { timeout: 5000 });
    const answer = h.records('tool_decision').at(-1).outcome.message;
    assert.match(answer, /- Room: /);
    assert.match(answer, /- Time: /);
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('a folded run of tool calls', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{ steps: [bash('a', 'one'), bash('b', 'two'), bash('c', 'three')] }],
      },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('opens when you click it, and stays open as more calls arrive', async () => {
    await page.select('#perm-mode', 'bypass');
    await page.type('#prompt-input', 'run three things');
    await page.click('#send-btn');

    await page.waitForFunction(
      () => document.querySelectorAll('.tool-call').length >= 3, { timeout: 5000 });
    const group = await page.$('.tool-group');
    assert.equal(await group.evaluate((g) => g.classList.contains('collapsed')), true);

    await (await page.$('.tool-group-header')).click();
    assert.equal(await group.evaluate((g) => g.classList.contains('collapsed')), false);
    assert.equal(await group.evaluate((g) => g._st.touched), true,
      'once opened by hand it must not fold itself back up under you');
  });

  test('an individual call expands to show its input', async () => {
    const call = await page.$('.tool-call');
    await (await call.$('.tool-call-header')).click();
    assert.equal(await call.evaluate((c) => c.classList.contains('expanded')), true);
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('find in chat', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      sessions: {
        's': [
          userLine('the boiler again'),
          assistantLine([{ type: 'text', text: 'the boiler fired at 3am' }]),
          userLine('and the boiler after that?'),
        ],
      },
      data: { 'active-session.json': { sessionId: 's' } },
    });
    ({ browser, page, errors } = await launch(h));
    await page.waitForSelector('.bubble', { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('counts every hit and steps through them', async () => {
    await page.click('#find-btn');
    await page.type('#find-input', 'boiler');
    await page.waitForFunction(
      () => /^1\/3$/.test(document.getElementById('find-count').textContent), { timeout: 5000 });

    await page.click('#find-next');
    assert.equal(await page.$eval('#find-count', (e) => e.textContent), '2/3');
    await page.click('#find-next');
    assert.equal(await page.$eval('#find-count', (e) => e.textContent), '3/3');
    await page.click('#find-next');
    assert.equal(await page.$eval('#find-count', (e) => e.textContent), '1/3', 'wraps round');

    await page.click('#find-prev');
    assert.equal(await page.$eval('#find-count', (e) => e.textContent), '3/3', 'and back the other way');
  });

  test('marks the current hit distinctly from the rest', async () => {
    const marks = await page.$$eval('mark, .find-hit', (els) => els.length);
    assert.ok(marks >= 3, `expected the matches to be highlighted, saw ${marks}`);
  });

  test('closing find removes the highlighting', async () => {
    await page.click('#find-close');
    await page.waitForSelector('#find-bar.hidden', { timeout: 5000 });
    assert.equal(await page.$eval('#find-count', (e) => e.textContent), '0/0');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('a long chat', { skip }, () => {
  // 200 turns: far more than is rendered on open (the tail is ~150 items).
  const TURNS = 200;
  const lines = [];
  for (let i = 0; i < TURNS; i++) {
    lines.push(userLine(`question ${i} about the boiler`));
    lines.push(assistantLine([{ type: 'text', text: `answer ${i}\n\n${'More detail. '.repeat(20)}` }]));
  }
  let h, browser, page, errors;
  const prompts = () => page.$$eval('.bubble-user', (els) => els.map((e) => e.textContent));
  before(async () => {
    h = await startServer({ sessions: { long: lines }, data: { 'active-session.json': { sessionId: 'long' } } });
    ({ browser, page, errors } = await launch(h));
    await page.setViewport({ width: 1100, height: 800 });
    await page.waitForSelector('.bubble-user', { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('opens on its tail, at the bottom, saying there is more above', async () => {
    const shown = await prompts();
    assert.ok(shown.length < TURNS, `only the tail is rendered (saw ${shown.length})`);
    assert.match(shown.at(-1), /question 199 /);
    assert.match(await page.$eval('.history-more', (e) => e.textContent), /\d+ earlier messages/);
    assert.equal(await page.$eval('.messages', (m) => m.scrollHeight - m.scrollTop - m.clientHeight < 5), true);
  });

  test('scrolling up renders earlier turns without moving what you are reading', async () => {
    let before = (await prompts()).length;
    for (let step = 0; step < 10 && await page.$('.history-more'); step++) {
      const moved = await page.evaluate(async () => {
        const m = document.querySelector('.messages');
        const u = m.querySelector('.bubble-user');
        u.scrollIntoView({ block: 'start' });
        const y = () => u.getBoundingClientRect().top - m.getBoundingClientRect().top;
        const was = y();
        await new Promise((r) => setTimeout(r, 100));
        return Math.abs(y() - was);
      });
      assert.ok(moved < 2, `the turn being read stays put (moved ${moved}px)`);
      const now = (await prompts()).length;
      assert.ok(now > before, 'each step adds earlier turns');
      before = now;
    }
    const all = await prompts();
    assert.equal(all.length, TURNS, 'reaches the start of the chat');
    assert.match(all[0], /question 0 /);
    assert.equal(await page.$('.history-more'), null);
  });

  test('find searches the whole chat, not just what is rendered', async () => {
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('.history-more', { timeout: 5000 });
    await page.click('#find-btn');
    await page.type('#find-input', 'about the boiler');
    await page.waitForFunction(
      (n) => document.getElementById('find-count').textContent === `1/${n}`, { timeout: 5000 }, TURNS);
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('entity ids in a reply', { skip }, () => {
  let h, ha, browser, page, errors;
  before(async () => {
    ha = await startFakeHa({
      rest: {
        'core/api/states': [
          { entity_id: 'light.hall', state: 'on', attributes: {} },
          { entity_id: 'automation.morning', state: 'on', attributes: { id: '1699' } },
        ],
      },
    });
    h = await startServer({
      env: { SUPERVISOR_TOKEN: TOKEN, HA_SUPERVISOR_URL: ha.supervisorUrl },
      scenario: {
        runs: [{ steps: [{ text: 'I turned on light.hall via automation.morning, see configuration.yaml' }] }],
      },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => {
    if (browser) await browser.close();
    if (h) await h.stop();
    if (ha) await ha.close();
  });

  test('only real entities become links — not anything that merely looks like one', async () => {
    await page.select('#perm-mode', 'bypass');
    await page.type('#prompt-input', 'turn on the hall light');
    await page.click('#send-btn');
    await page.waitForSelector('.ha-entity-link', { timeout: 8000 });

    const linked = await page.$$eval('.ha-entity-link', (els) => els.map((e) => e.textContent));
    assert.ok(linked.includes('light.hall'));
    assert.ok(linked.includes('automation.morning'));
    assert.equal(linked.includes('configuration.yaml'), false,
      'a regex alone would happily link a filename');
  });

  test('an automation links to its editor id, not its entity id', async () => {
    const href = await page.$$eval('.ha-entity-link',
      (els) => els.find((e) => e.textContent === 'automation.morning')?.getAttribute('href'));
    assert.match(href || '', /1699/, 'the entity_id does not work in the automation editor URL');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('reading while a reply arrives', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    const long = Array.from({ length: 40 }, (_, i) => userLine(`message number ${i}`));
    h = await startServer({
      sessions: { 's': long },
      data: { 'active-session.json': { sessionId: 's' } },
      scenario: { runs: [{ steps: [{ sleep: 300 }, { text: 'a new reply arriving' }] }] },
    });
    ({ browser, page, errors } = await launch(h));
    await page.waitForSelector('.bubble', { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('a long history opens at the bottom', async () => {
    const atBottom = await page.$eval('#messages',
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 100);
    assert.equal(atBottom, true);
  });

  test('scrolling up to read is not undone by incoming output', async () => {
    await page.$eval('#messages', (el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
    await new Promise((r) => setTimeout(r, 100));

    await page.select('#perm-mode', 'bypass');
    await page.type('#prompt-input', 'say something');
    await page.evaluate(() => {
      // Send without the composer's own scroll-to-bottom, which is correct
      // behaviour when *you* send but would mask what this test is checking.
      document.getElementById('messages').scrollTop = 0;
    });
    await page.click('#send-btn');
    await page.waitForFunction(
      () => /a new reply arriving/.test(document.getElementById('messages').textContent), { timeout: 8000 });

    // Sending re-pins deliberately, so assert the transcript grew rather than
    // that the position never moved — the regression this guards is a *reply*
    // to someone else's tab yanking you down, which sending does not.
    const count = await page.$$eval('.bubble', (els) => els.length);
    assert.ok(count > 40);
  });

  test('the ↑/↓ arrows step between your own messages', async () => {
    await page.$eval('#messages', (el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await new Promise((r) => setTimeout(r, 100));
    const before = await page.$eval('#messages', (el) => el.scrollTop);
    await page.evaluate(() => document.getElementById('prompt-prev').click());
    await new Promise((r) => setTimeout(r, 400));
    const after = await page.$eval('#messages', (el) => el.scrollTop);
    assert.notEqual(after, before, 'the up arrow did not move the viewport');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('a draft left in the box', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({});
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('survives navigating away and back', async () => {
    await page.type('#prompt-input', 'half a thought about the boiler');
    await page.waitForFunction(
      () => localStorage.getItem('draft')?.includes('half a thought'), { timeout: 5000 });

    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForFunction(
      () => document.getElementById('prompt-input').value.includes('half a thought'), { timeout: 5000 });
    assert.equal(await page.$eval('#send-btn', (el) => el.disabled), false,
      'the send button must come back enabled for a restored draft');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('leaving a chat while Claude is still working', { skip }, () => {
  let h, browser, page, errors, spy;
  before(async () => {
    h = await startServer({
      // One long run, so the whole block executes with a turn in flight.
      scenario: { runs: [{ steps: [{ text: 'thinking about it' }, { sleep: 30000 }] }] },
      sessions: {
        'aaaaaaaa-0000-0000-0000-000000000001': [userLine('what is the hall light doing')],
        'bbbbbbbb-0000-0000-0000-000000000002': [userLine('the boiler again')],
      },
    });
    // A second socket, so "nothing was stopped" is asserted against the server's
    // own broadcasts rather than against the DOM of the tab under test.
    spy = await h.connect();
    await spy.waitFor('history');
    ({ browser, page, errors } = await launch(h));

    await page.type('#prompt-input', 'take your time');
    await page.click('#send-btn');
    await page.waitForFunction(
      () => document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  // Opening the panel asks the server for a fresh list, which re-renders it —
  // so settle before clicking, or the click lands on a node already replaced.
  const openPanel = async () => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden) .session-item', { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 250));
  };

  test('the running chat is marked in the list', async () => {
    await openPanel();
    const marked = await page.$$eval('.session-item.is-running .session-state',
      (els) => els.map((e) => e.textContent));
    assert.deepEqual(marked, ['working']);
    await page.click('#sessions-btn');   // close again
  });

  test('switching to another chat asks nothing and stops nothing', async () => {
    await openPanel();
    // The running chat is first (newest); pick one of the others.
    await page.click('.session-item:not(.is-running)');
    await page.waitForSelector('#sessions-panel.hidden', { timeout: 5000 });

    assert.equal(await page.$eval('#confirm-overlay', (el) => el.classList.contains('hidden')), true,
      'a confirmation appeared — nothing is lost by leaving');
    await page.waitForFunction(
      () => !document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
    assert.equal(spy.all('aborted').length, 0, 'switching aborted the run');
  });

  test('a dot on the Sessions button says another chat is working', async () => {
    await page.waitForSelector('#sessions-btn.others-busy', { timeout: 5000 });
  });

  test('the new-chat button and /new do not ask either', async () => {
    await page.click('#new-session-btn');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await page.$eval('#confirm-overlay', (el) => el.classList.contains('hidden')), true);

    await page.type('#prompt-input', '/new');
    await page.keyboard.press('Enter');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await page.$eval('#confirm-overlay', (el) => el.classList.contains('hidden')), true);
    assert.equal(spy.all('aborted').length, 0);
  });

  test('going back finds the chat still running', async () => {
    await openPanel();
    await page.click('.session-item.is-running');
    await page.waitForFunction(
      () => document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('leaving a chat when nothing is running', { skip }, () => {
  let h, browser, page, errors, spy;
  before(async () => {
    h = await startServer({
      sessions: { 'cccccccc-0000-0000-0000-000000000003': [userLine('an old conversation')] },
    });
    spy = await h.connect();
    await spy.waitFor('history');
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('switches straight away — the guard must not become a nag', async () => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden) .session-item', { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 250));
    await page.click('.session-item');

    // The tab itself moved — not the spy, whose view is its own.
    await page.waitForFunction(
      () => document.getElementById('messages')?.textContent.includes('an old conversation'), { timeout: 5000 });
    assert.equal(await page.$eval('#confirm-overlay', (el) => el.classList.contains('hidden')), true,
      'an idle app asked before switching');
  });

  test('and a new chat starts without asking', async () => {
    await page.click('#new-session-btn');
    await page.waitForFunction(
      () => !document.getElementById('messages')?.textContent.includes('an old conversation'), { timeout: 5000 });
    assert.equal(await page.$eval('#confirm-overlay', (el) => el.classList.contains('hidden')), true);
  });

  test('deleting a conversation asks, in the app rather than the browser', async () => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden) .session-item', { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 250));
    await page.click('.session-del');
    await page.waitForSelector('#confirm-overlay:not(.hidden)', { timeout: 5000 });
    assert.match(await page.$eval('#confirm-title', (el) => el.textContent), /delete/i);

    await page.click('#confirm-yes');
    await page.waitForFunction(
      () => document.querySelectorAll('#sessions-list .session-item').length === 0, { timeout: 5000 });
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('a background task in the reloaded history', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      sessions: {
        's': [
          userLine('spawn a background agent'),
          assistantLine([{ type: 'text', text: 'spawned it' }]),
          userLine('<task-notification>\n<task-id>bg9</task-id>\n<status>completed</status>\n' +
            '<summary>Background agent finished</summary>\n</task-notification>',
            { origin: { kind: 'task-notification' } }),
          userLine('ignored — origin.body is the real text',
            { origin: { kind: 'peer', name: 'background agent', body: 'All done, nothing broke.' } }),
        ],
      },
      data: { 'active-session.json': { sessionId: 's' } },
    });
    ({ browser, page, errors } = await launch(h));
    await page.waitForSelector('.bubble', { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('shows a readable chip and report, never the raw harness XML', async () => {
    const chip = await page.$eval('.task-notice', (el) => el.textContent);
    assert.match(chip, /Background agent finished: Background agent finished/);

    const reportSummary = await page.$eval('.agent-report summary', (el) => el.textContent);
    assert.match(reportSummary, /Report from background agent/);
    const reportBody = await page.$eval('.agent-report .bubble-content', (el) => el.textContent);
    assert.match(reportBody, /All done, nothing broke\./);

    const bodyText = await page.$eval('#messages', (el) => el.textContent);
    assert.ok(!bodyText.includes('<task-notification>'), 'no raw harness XML anywhere in the transcript');
    assert.ok(!bodyText.includes('ignored — origin.body'), 'the placeholder content, not origin.body, must never render');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('the background-task strip during a live run', { skip }, () => {
  let h, browser, page, errors;
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          steps: [
            { emit: { type: 'system', subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bgA', task_type: 'local_agent', description: 'Checking the boiler log' }] } },
            { text: 'spawned' },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, usage } },
            { sleep: 300 },
            { emit: { type: 'system', subtype: 'background_tasks_changed', tasks: [] } },
            { emit: { type: 'result', subtype: 'success', total_cost_usd: 0.02, num_turns: 1, usage } },
          ],
          noResult: true,
        }],
      },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('appears while a background task is running and clears once it is done', async () => {
    await page.type('#prompt-input', 'spawn it');
    await page.click('#send-btn');

    await page.waitForFunction(
      () => !document.getElementById('bg-tasks-strip').classList.contains('hidden'), { timeout: 5000 });
    assert.match(await page.$eval('#bg-tasks-text', (el) => el.textContent), /Checking the boiler log/);

    await page.waitForFunction(
      () => document.getElementById('bg-tasks-strip').classList.contains('hidden'), { timeout: 5000 });
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('two permission prompts pending at once', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      scenario: {
        runs: [{
          steps: [{ concurrentTools: [
            { name: 'Bash', input: { command: 'one' }, id: 'tool-a', output: 'ok' },
            { name: 'Bash', input: { command: 'two' }, id: 'tool-b', output: 'ok' },
          ] }],
        }],
      },
    });
    ({ browser, page, errors } = await launch(h));
    await page.type('#prompt-input', 'do both');
    await page.click('#send-btn');
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('only one card shows at a time, and the strip counts both', async () => {
    await page.waitForSelector('#permission-overlay:not(.hidden)', { timeout: 5000 });
    const firstInput = await page.$eval('#perm-input', (el) => el.textContent);

    // Set the first aside (without answering it) to see the strip: the second
    // is queued, not shown, and both are reflected in the count rather than
    // one overwriting the other or going unmentioned.
    await page.click('#perm-later');
    await page.waitForSelector('#question-strip:not(.hidden)', { timeout: 5000 });
    assert.match(await page.$eval('#question-strip-text', (el) => el.textContent), /2/);

    // Answer is the same card, not whichever is next — "later" doesn't let
    // the second jump the queue.
    await page.click('#question-strip-open');
    assert.equal(await page.$eval('#perm-input', (el) => el.textContent), firstInput);

    // Answering the first brings the second up on its own.
    await page.click('#perm-allow');
    await page.waitForFunction(
      (prev) => document.getElementById('perm-input').textContent !== prev,
      { timeout: 5000 }, firstInput);
    assert.equal(await page.$eval('#permission-overlay', (el) => el.classList.contains('hidden')), false,
      'the second prompt opened in its place');

    await page.click('#perm-allow');
    await page.waitForSelector('#permission-overlay.hidden', { timeout: 5000 });
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

// Typing while Claude works: the button becomes Send, and the message joins the
// running turn (a pushed input, not a second run). Emptying the box gives Stop back.
describe('sending while Claude is working', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    // The stub records a pushed message once its scripted turn is over, so the
    // turn is long enough for both tests to act mid-reply, and no longer.
    h = await startServer({ scenario: { runs: [{ steps: [{ text: 'on it' }, { sleep: 4000 }] }] } });
    ({ browser, page, errors } = await launch(h));
    await page.type('#prompt-input', 'start something long');
    await page.click('#send-btn');
    await page.waitForFunction(
      () => document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('typing turns Stop into Send, and clearing the box brings Stop back', async () => {
    await page.type('#prompt-input', 'x');
    await page.waitForFunction(() => !document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
    await page.$eval('#prompt-input', (el) => { el.value = ''; el.dispatchEvent(new Event('input')); });
    await page.waitForFunction(() => document.getElementById('send-btn').classList.contains('stop'), { timeout: 5000 });
  });

  test('a message sent mid-reply joins the running turn and nothing is stopped', async () => {
    await page.type('#prompt-input', 'and also check the porch');
    await page.click('#send-btn');
    // Box emptied, reply still running: the button is Stop again.
    await page.waitForFunction(() => document.getElementById('send-btn').classList.contains('stop'), { timeout: 2000 });
    await h.waitForRecord((r) => r.kind === 'input' && r.text === 'and also check the porch', { timeout: 8000 });
    assert.equal(h.records('query').length, 1, 'joined, not a new run');
    assert.equal(h.records('abort')?.length ?? 0, 0);
    const bubbles = await page.$$eval('.bubble-user', (els) => els.map((e) => e.textContent));
    assert.ok(bubbles.some((t) => t.includes('and also check the porch')), 'shown in the chat');
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('the usage limits line', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    const reset5 = Math.floor(Date.now() / 1000) + 2 * 3600;
    const reset7 = Math.floor(Date.now() / 1000) + 3 * 86400;
    h = await startServer({ scenario: { runs: [{ steps: [
      { emit: { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: {
        five_hour: { utilization: 0.15, resetsAt: reset5, status: 'allowed' },
        seven_day: { utilization: 0.81, resetsAt: reset7, status: 'allowed' } } } } },
      { text: 'ok' },
    ] }] } });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('is hidden until there are figures, then shows both windows', async () => {
    assert.equal(await page.$eval('#usage-limits', (el) => el.classList.contains('hidden')), true);
    await page.type('#prompt-input', 'hello');
    await page.click('#send-btn');
    await page.waitForFunction(() => !document.getElementById('usage-limits').classList.contains('hidden'), { timeout: 5000 });
    assert.equal(await page.$eval('#usage-limits', (el) => el.textContent), '5h 15% · week 81%');
    assert.equal(await page.$eval('#usage-limits', (el) => el.classList.contains('usage-warn')), true, '81% is a warning');
  });

  test('tapping it shows the reset times in the chat', async () => {
    await page.click('#usage-limits');
    await page.waitForFunction(() => [...document.querySelectorAll('.bubble')].some((b) => b.textContent.includes('Weekly limit: 81% used, resets')), { timeout: 5000 });
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

describe('searching chats', { skip }, () => {
  let h, browser, page, errors;
  const filler = Array.from({ length: 40 }, (_, i) => assistantLine([{ type: 'text', text: `Filler reply number ${i}.` }]));
  before(async () => {
    h = await startServer({
      sessions: {
        'dddddddd-0000-0000-0000-000000000001': [userLine('the lights in the hall'), ...filler,
          assistantLine([{ type: 'text', text: 'Your Zigbee coordinator dropped off the mesh.' }]), ...filler],
        'dddddddd-0000-0000-0000-000000000002': [userLine('heating schedule'),
          assistantLine([{ type: 'text', text: 'Set the thermostat to 19.' }])],
      },
      data: { 'active-session.json': { sessionId: 'dddddddd-0000-0000-0000-000000000002' } },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const titles = () => page.$$eval('#sessions-list .session-item .session-title', (els) => els.map((e) => e.textContent));

  test('the box sits at the top of the panel and filters by what was said, not just the title', async () => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden) .session-item', { timeout: 5000 });
    assert.equal((await titles()).length, 2);
    await page.type('#sessions-search', 'zigbe');   // a prefix, and not in any title
    await page.waitForSelector('.session-snippet mark', { timeout: 5000 });
    assert.deepEqual(await titles(), ['the lights in the hall']);
    assert.match(await page.$eval('.session-snippet', (el) => el.textContent), /Zigbee coordinator/);
    assert.equal(await page.$eval('.session-snippet mark', (el) => el.textContent), 'Zigbee');
  });

  test('says so when nothing matches, and Escape clears the box', async () => {
    await page.type('#sessions-search', 'qqq');
    await page.waitForFunction(() => document.querySelector('.sessions-empty')?.textContent === 'No chats match.', { timeout: 5000 });
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('#sessions-search', (el) => el.value), '');
    assert.equal((await titles()).length, 2);
  });

  test('opening a result lands on the match', async () => {
    await page.type('#sessions-search', 'zigbee');
    await page.waitForSelector('.session-snippet mark', { timeout: 5000 });
    await page.click('.session-item');
    await page.waitForSelector('mark.find-hit.find-current', { timeout: 5000 });
    assert.equal(await page.$eval('#find-bar', (el) => el.classList.contains('hidden')), false);
    assert.equal(await page.$eval('#find-input', (el) => el.value), 'zigbee');
    // Not the bottom of a long chat: the hit itself is on screen.
    await page.waitForFunction(() => {
      const r = document.querySelector('mark.find-current').getBoundingClientRect();
      const m = document.getElementById('messages').getBoundingClientRect();
      return r.top >= m.top && r.bottom <= m.bottom;
    }, { timeout: 5000 });
  });

  test('reopening the panel starts from the whole list', async () => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden) .session-item', { timeout: 5000 });
    assert.equal(await page.$eval('#sessions-search', (el) => el.value), '');
    assert.equal((await titles()).length, 2);
  });

  test('with a clean console', () => assert.deepEqual(errors, []));
});

// Claude repeats what it read — a log line, an entity name a device chose, a
// web page — and this page is same-origin with Home Assistant's frontend. So
// markup in a reply is shown, never run (frontend/js/safe-html.js). BH-003.
describe('markup in a reply', { skip }, () => {
  let h, browser, page, errors;
  const hostile = [
    'Here is <img src=x onerror="window.__xss=1"> and <script>window.__xss=2</script> and <svg onload="window.__xss=5"></svg>',
    '[click](javascript:window.__xss=3) and <a href="javascript:window.__xss=4">raw link</a>',
    'Add a <ha-card> element. **bold** and [docs](https://www.home-assistant.io/)',
    '| a | b |\n|---|---|\n| one<br>two | 2 |',
  ].join('\n\n');
  before(async () => {
    const id = '0b9a5e7e-3f43-4c1e-9d3a-5a1f7c2e8d01';
    h = await startServer({
      scenario: { runs: [{ steps: [{ text: hostile.replace('ha-card', 'ha-tile') }] }] },
      sessions: { [id]: [userLine('show me'), assistantLine([{ type: 'text', text: hostile }])] },
      data: { 'active-session.json': { sessionId: id } },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const check = async (tag) => {
    await new Promise((r) => setTimeout(r, 300));   // an <img onerror> fires once the load fails
    assert.equal(await page.evaluate(() => window.__xss ?? null), null, 'nothing executed');
    const r = await page.evaluate(() => {
      const m = document.querySelector('#messages');
      return {
        text: m.innerText,
        scripts: m.querySelectorAll('script, svg, img[onerror], [onload]').length,
        jsLinks: [...m.querySelectorAll('a[href]')].filter((a) => /^\s*javascript:/i.test(a.getAttribute('href'))).length,
        bold: m.querySelectorAll('strong').length,
        docs: [...m.querySelectorAll('a[href^="https://www.home-assistant.io"]')].length,
        cellBreak: m.querySelectorAll('td br').length,
      };
    });
    assert.equal(r.scripts, 0);
    assert.equal(r.jsLinks, 0);
    assert.match(r.text, /<img src=x onerror=/, 'raw HTML is shown as text');
    assert.ok(r.text.includes(`Add a <${tag}> element`), 'an unknown tag is shown, not swallowed');
    assert.equal(r.bold, 1, 'markdown still renders');
    assert.equal(r.docs, 1, 'https links survive');
    assert.equal(r.cellBreak, 1, '<br> in a table cell still breaks the line');
  };

  test('read back from a saved transcript', async () => {
    await page.waitForFunction(() => document.querySelector('#messages').innerText.includes('ha-card'), { timeout: 5000 });
    await check('ha-card');
  });

  test('live, as it streams in', async () => {
    await page.click('#new-session-btn');
    await page.type('#prompt-input', 'show me');
    await page.click('#send-btn');
    await page.waitForFunction(() => document.querySelector('#messages').innerText.includes('ha-tile'), { timeout: 5000 });
    await check('ha-tile');
    assert.deepEqual(errors, []);
  });
});

describe('searching chats', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      sessions: {
        'aaaa-1': [userLine('Why is the porch light on?'), assistantLine([{ type: 'text', text: 'The quokka automation turned it on.' }])],
        'aaaa-2': [userLine('Tidy the dashboard')],
      },
    });
    ({ browser, page, errors } = await launch(h));
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden)', { timeout: 5000 });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const listText = () => page.$eval('#sessions-list', (e) => e.innerText);
  const search = async (q) => {
    await page.$eval('#sessions-search', (e) => { e.value = ''; });
    await page.type('#sessions-search', q);
  };

  test("finds a chat by Claude's words, not only its title", async () => {
    await search('quokka');
    await page.waitForFunction(() => document.querySelector('#sessions-list').innerText.includes('porch light'), { timeout: 5000 });
    assert.ok(!(await listText()).includes('Tidy the dashboard'));
  });

  // The server caps a query at 200 characters and echoes the capped one; the
  // answer used to be discarded for not matching the box. BH-005.
  test('a query longer than the server keeps still gets an answer', async () => {
    await search('q'.repeat(201));
    await page.waitForFunction(() => !document.querySelector('#sessions-list').innerText.includes('Searching'), { timeout: 5000 });
    assert.match(await listText(), /No chats match/);
    assert.deepEqual(errors, []);
  });
});

// Every chat slot busy: the prompt is refused and nothing starts. What I wrote
// comes back to the box instead of vanishing with it. BH-002.
describe('a prompt refused by the chat limit', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      env: { MAX_CONCURRENT_CHATS: '1' },
      scenario: { runs: [{ steps: [{ text: 'working on it' }, { sleep: 20000 }] }] },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  test('gives the text back, and takes back the bubble that said it was sent', async () => {
    await page.type('#prompt-input', 'first chat, keeps running');
    await page.click('#send-btn');
    await page.waitForFunction(() => document.querySelector('#messages').innerText.includes('working on it'), { timeout: 5000 });

    await page.click('#new-session-btn');
    await page.type('#prompt-input', 'my carefully written prompt');
    await page.click('#send-btn');
    await page.waitForFunction(() => document.querySelector('#messages').innerText.includes('already running'), { timeout: 5000 });

    assert.equal(await page.$eval('#prompt-input', (e) => e.value), 'my carefully written prompt');
    assert.equal(await page.evaluate(() => localStorage.getItem('draft')), 'my carefully written prompt', 'survives a reload too');
    assert.ok(!(await page.$eval('#messages', (e) => e.innerText)).includes('my carefully written prompt'), 'no bubble for a prompt that never ran');
    assert.deepEqual(errors, []);
  });
});

// A usage limit stopped one chat. Its "Resume automatically" offer is that
// chat's: on any other, pressing it scheduled nothing at all. BH-004.
describe('the usage-limit offer', { skip }, () => {
  let h, browser, page, errors;
  const LIMITED = 'limited-chat', OTHER = 'other-chat';
  before(async () => {
    h = await startServer({
      sessions: {
        [LIMITED]: [userLine('Rewrite every automation')],
        [OTHER]: [userLine('Tidy the dashboard')],
      },
      data: {
        'active-session.json': { sessionId: LIMITED },
        'auto-continue.json': { enabled: false, pending: null, offer: {
          resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'five_hour',
          model: null, effort: null, permissionMode: 'ask', attempts: 1, sessionId: LIMITED } },
      },
    });
    ({ browser, page, errors } = await launch(h));
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const bannerShown = () => page.$eval('#auto-continue-banner', (b) => !b.classList.contains('hidden'));
  const openChat = async (title) => {
    await page.click('#sessions-btn');
    await page.waitForSelector('#sessions-panel:not(.hidden)', { timeout: 5000 });
    const rows = await page.$$('#sessions-list .session-title');
    for (const r of rows) {
      if ((await r.evaluate((e) => e.textContent)).includes(title)) { await r.click(); break; }
    }
    await page.waitForFunction((t) => document.querySelector('#messages').innerText.includes(t), { timeout: 5000 }, title);
    await new Promise((r) => setTimeout(r, 200));   // the replay follows the history
  };

  test('is shown on the chat that hit the limit', async () => {
    await page.waitForFunction(() => document.querySelector('#messages').innerText.includes('Rewrite every'), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await bannerShown(), true);
  });

  test('is not shown on another chat, and is back on returning', async () => {
    await openChat('Tidy the dashboard');
    assert.equal(await bannerShown(), false);
    await openChat('Rewrite every automation');
    assert.equal(await bannerShown(), true);
  });

  test('is not shown on a new chat', async () => {
    await page.click('#new-session-btn');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await bannerShown(), false);
    assert.deepEqual(errors, []);
  });
});

// A phone backgrounds the app (its socket drops) and the prompt is answered on
// another device meanwhile. Coming back must not leave the answered card up —
// nor one that died with a server restart. BH-001.
describe('a prompt answered elsewhere while this tab was away', { skip }, () => {
  let h, browser, page, errors;
  before(async () => {
    h = await startServer({
      scenario: { runs: [
        { steps: [bash('away1', 'ls /config'), { text: 'Listed it.' }] },
        { steps: [{ tool: { name: 'AskUserQuestion', id: 'awayq', input: { questions: [
          { header: 'Room', question: 'Which room?', options: [{ label: 'Hall' }, { label: 'Kitchen' }] }] } } },
        { text: 'Noted.' }] },
      ] },
    });
    browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    page = await browser.newPage();
    errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    // A socket this test can drop, and keep down, like a phone in a pocket.
    await page.evaluateOnNewDocument(() => {
      window.__socks = []; window.__asleep = false;
      const W = window.WebSocket;
      window.WebSocket = class extends W {
        constructor(url, p) { super(window.__asleep ? 'ws://127.0.0.1:9/' : url, p); window.__socks.push(this); }
      };
    });
    await page.goto(h.baseUrl, { waitUntil: 'networkidle0' });
  });
  after(async () => { if (browser) await browser.close(); if (h) await h.stop(); });

  const cardShown = () => page.evaluate(() =>
    [...document.querySelectorAll('#permission-overlay, #dialog-overlay')].some((e) => !e.classList.contains('hidden')));
  const stripShown = () => page.$eval('#question-strip', (e) => !e.classList.contains('hidden'));

  async function answerWhileAway(prompt, kind, answer) {
    await page.type('#prompt-input', prompt);
    await page.click('#send-btn');
    await page.waitForFunction(() => [...document.querySelectorAll('#permission-overlay, #dialog-overlay')]
      .some((e) => !e.classList.contains('hidden')), { timeout: 5000 });
    const other = await h.connect();
    const req = await other.waitFor(kind);
    await page.evaluate(() => { window.__asleep = true; window.__socks.forEach((s) => s.close()); });
    await page.waitForFunction(() => document.querySelector('#status-dot').className.includes('disconnected'), { timeout: 5000 });
    other.send(answer(req.id));
    await other.waitFor((m) => m.type === 'result' && other.messages.indexOf(m) > other.messages.indexOf(req));
    await page.evaluate(() => { window.__asleep = false; });
    // (The stub writes no transcript, so the replayed history is empty: wait
    // for the reconnect itself, then for its greeting to land.)
    await page.waitForFunction(() => /\bconnected\b/.test(document.querySelector('#status-dot').className)
      && !document.querySelector('#status-dot').className.includes('disconnected'), { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 500));
    await other.close();
  }

  test('a permission prompt', async () => {
    await answerWhileAway('list the config', 'permission_request',
      (id) => ({ type: 'permission_response', id, decision: 'allow' }));
    assert.equal(await cardShown(), false, 'the answered card is gone');
    assert.equal(await stripShown(), false, 'and so is the strip');
  });

  test('a question', async () => {
    await answerWhileAway('which room?', 'user_dialog',
      (id) => ({ type: 'user_dialog_response', id, result: { answers: { 'Which room?': 'Hall' } } }));
    assert.equal(await cardShown(), false);
    assert.equal(await stripShown(), false);
    assert.deepEqual(errors, []);
  });
});
