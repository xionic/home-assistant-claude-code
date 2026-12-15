/*
 * Searching every chat: words required, prefixes and typos found, the user's
 * own words and the title ranked first, a snippet at the match — and an index
 * that follows the files as the CLI appends to, replaces and deletes them.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(tmpdir(), 'ccui-search-'));
process.env.HOME = home;
process.env.WORK_DIR = '/config';
const store = path.join(home, '.claude', 'projects', '-config');
mkdirSync(store, { recursive: true });
const { searchSessions, tokenize, editDistance, resetIndex } = await import('../../server/lib/search.js');

const at = '2026-07-15T09:30:00.000Z';
const user = (text) => ({ parentUuid: null, type: 'user', timestamp: at, message: { role: 'user', content: text } });
const reply = (text) => ({ parentUuid: 'x', type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tool = (cmd) => ({ parentUuid: 'x', type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: cmd } }] } });
const result = (out) => ({ parentUuid: 'x', type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: out }] } });

const file = (id) => path.join(store, `${id}.jsonl`);
const line = (l) => JSON.stringify(l) + '\n';
/** Write a chat, last touched `daysAgo` days ago. */
function write(id, lines, daysAgo = 1) {
  writeFileSync(file(id), lines.map(line).join(''));
  const t = (Date.now() - daysAgo * 86400e3) / 1000;
  utimesSync(file(id), t, t);
}
const ids = async (q) => (await searchSessions(q)).map((r) => r.id);

beforeEach(() => {
  for (const f of readdirSync(store)) rmSync(path.join(store, f));
  resetIndex();
});

describe('tokenize / editDistance', () => {
  test('splits entity ids and punctuation into findable words', () => {
    assert.deepEqual(tokenize('light.Kitchen_main, 2 lamps!'), ['light', 'kitchen', 'main', '2', 'lamps']);
  });
  test('gives up past the limit', () => {
    assert.equal(editDistance('zigbee', 'zigbe', 1), 1);
    assert.equal(editDistance('zigbee', 'zwave', 1), 2);
  });
});

describe('searchSessions', () => {
  test('finds a chat by a word deep in a reply, not just the title', async () => {
    write('a', [user('the lights are odd'), reply('Your Zigbee coordinator dropped off the mesh.')]);
    write('b', [user('heating schedule'), reply('Set the thermostat to 19.')]);
    assert.deepEqual(await ids('zigbee'), ['a']);
  });

  test('every word is required', async () => {
    write('a', [user('garage door'), reply('The notification is set up.')]);
    write('b', [user('garage lights')]);
    assert.deepEqual(await ids('garage notification'), ['a']);
  });

  test('a word prefix matches, and so does a typo', async () => {
    write('a', [user('fix my automations')]);
    write('b', [user('the zigbee mesh')]);
    assert.deepEqual(await ids('autom'), ['a']);
    assert.deepEqual(await ids('zigbe'), ['b']);
    assert.deepEqual(await ids('zigbea'), ['b']);
    assert.deepEqual(await ids('qqqq'), []);
  });

  test('tool calls and their output are not searched', async () => {
    write('a', [user('check something'), tool('grep secretword /config'), result('secretword found')]);
    assert.deepEqual(await ids('secretword'), []);
  });

  test('a title hit outranks a passing mention, whatever the age', async () => {
    write('old', [user('heating schedule for winter')], 200);
    write('new', [user('lights'), reply('Unrelated, but the heating looked fine.')], 0);
    assert.deepEqual(await ids('heating'), ['old', 'new']);
  });

  test('the snippet is taken from where it matched', async () => {
    const long = 'Lorem ipsum dolor sit amet. '.repeat(20) + 'The boiler relay is on GPIO 5. ' + 'More filler text here. '.repeat(20);
    write('a', [user('hello'), reply(long)]);
    const [r] = await searchSessions('boiler');
    assert.match(r.snippet, /^….*The boiler relay is on GPIO 5\..*…$/);
    assert.deepEqual(r.words, ['boiler']);
  });

  test('the snippet never repeats the title, and is empty if the title was the only match', async () => {
    write('a', [user('heating schedule'), reply('I moved the heating to 06:30.')]);
    write('b', [user('heating is noisy'), reply('Bleed the radiators.')]);
    const byId = Object.fromEntries((await searchSessions('heating')).map((r) => [r.id, r.snippet]));
    assert.equal(byId.a, 'I moved the heating to 06:30.');
    assert.equal(byId.b, '');
  });

  test('follows appends, replacements and deletions', async () => {
    write('a', [user('first message')]);
    assert.deepEqual(await ids('porch'), []);
    appendFileSync(file('a'), line(reply('Added a porch light automation.')));
    assert.deepEqual(await ids('porch'), ['a']);

    write('a', [user('first message'), reply('something else entirely')]);   // replaced: shorter
    assert.deepEqual(await ids('porch'), []);
    assert.deepEqual(await ids('entirely'), ['a']);

    rmSync(file('a'));
    assert.deepEqual(await ids('first'), []);
  });

  test('a line still being written is left for the next read', async () => {
    write('a', [user('first')]);
    appendFileSync(file('a'), line(reply('half written greenhouse')).slice(0, -10));
    assert.deepEqual(await ids('greenhouse'), []);
    appendFileSync(file('a'), line(reply('half written greenhouse')).slice(-10));
    assert.deepEqual(await ids('greenhouse'), ['a']);
  });

  test('an empty or punctuation-only query finds nothing', async () => {
    write('a', [user('anything')]);
    assert.deepEqual(await ids(''), []);
    assert.deepEqual(await ids('  ...  '), []);
  });
});
