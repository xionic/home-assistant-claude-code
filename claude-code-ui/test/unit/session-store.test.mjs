/*
 * Reading transcripts off disk quickly: skipping the lines that never render,
 * re-reading only what the CLI appended since the last read, and taking a
 * chat's title from the head of its file. Each shortcut must give exactly what
 * a full parse of the whole file gives.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// config.js derives the store from HOME/WORK_DIR when it is first imported.
const home = mkdtempSync(path.join(tmpdir(), 'ccui-store-'));
process.env.HOME = home;
process.env.WORK_DIR = '/config';
const store = path.join(home, '.claude', 'projects', '-config');
mkdirSync(store, { recursive: true });
const { parseSession, sessionTitle, lineToItems, deleteSession } = await import('../../server/lib/sessions.js');

const at = '2026-07-15T09:30:00.000Z';
const user = (text, extra = {}) => ({ parentUuid: null, type: 'user', timestamp: at, message: { role: 'user', content: text }, ...extra });
const reply = (text) => ({ parentUuid: 'x', type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const call = (id) => ({ parentUuid: 'x', type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: {} }] } });
const answer = (id) => ({ parentUuid: 'x', type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'The user answered your question(s): Hall' }] } });
// The CLI's own bookkeeping — the bulk of a long chat's file, never rendered.
const bulk = (n) => ({ type: 'api-request', sessionId: 's', body: 'x'.repeat(n) });

const file = (id) => path.join(store, `${id}.jsonl`);
const write = (id, lines) => writeFileSync(file(id), lines.map((l) => JSON.stringify(l) + '\n').join(''));

/** What parseSession must equal: every line parsed, nothing skipped or cached. */
function reference(id) {
  const names = new Map();
  return readFileSync(file(id), 'utf8').split('\n').filter((l) => l.trim())
    .flatMap((l) => { try { return lineToItems(JSON.parse(l), names); } catch { return []; } });
}

describe('parseSession', () => {
  test('skips bookkeeping lines but keeps every message, whichever key leads', () => {
    write('a', [
      bulk(10), user('first'), bulk(10),
      // A message line that leads with `type` (as test fixtures and older CLIs
      // write it) must not be mistaken for bookkeeping.
      { type: 'user', timestamp: at, message: { role: 'user', content: 'type-first' } },
      { type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      reply('second'),
    ]);
    const items = parseSession('a');
    assert.deepEqual(items.map((i) => i.text), ['first', 'type-first', 'ok', 'second']);
    assert.deepEqual(items, reference('a'));
  });

  test('reading only what was appended gives the same as reading it all', () => {
    const lines = [user('q'), call('t1'), bulk(5000), answer('t1'), reply('a'), user('q2'), reply('a2')];
    const whole = lines.map((l) => JSON.stringify(l) + '\n').join('');
    writeFileSync(file('b'), '');
    // Append in uneven slices that cut lines in half, reading after each — a
    // line the CLI is half-way through writing must wait, not be lost.
    for (let pos = 0; pos < whole.length;) {
      const next = Math.min(whole.length, pos + 37 + (pos % 211));
      appendFileSync(file('b'), whole.slice(pos, next));
      parseSession('b');
      pos = next;
    }
    const items = parseSession('b');
    assert.deepEqual(items, reference('b'));
    // The tool name was carried across reads, so the answer still reads as one.
    assert.equal(items.find((i) => i.kind === 'tool_result').answered, true);
  });

  test('starts again when the file is replaced by a shorter one', () => {
    write('c', [user('one'), reply('two'), user('three')]);
    assert.equal(parseSession('c').length, 3);
    write('c', [user('only')]);
    assert.deepEqual(parseSession('c').map((i) => i.text), ['only']);
  });

  test('hands out a copy, so a caller cannot change what the next one sees', () => {
    write('d', [user('x')]);
    parseSession('d').push({ kind: 'user', text: 'intruder' });
    assert.equal(parseSession('d').length, 1);
  });

  test('a deleted chat is empty, not served from memory', () => {
    write('e', [user('x')]);
    parseSession('e');
    deleteSession('e');
    assert.deepEqual(parseSession('e'), []);
  });
});

describe('sessionTitle', () => {
  test('is the first thing the user typed, found past bookkeeping and non-human lines', () => {
    write('t1', [
      bulk(200_000),   // bigger than one read, so the title is in a later chunk
      user('<task-notification><summary>done</summary></task-notification>'),
      user('ignored', { origin: { kind: 'peer', body: 'report' } }),
      user('  Why did   the boiler fire?  '),
      user('later'),
    ]);
    assert.equal(sessionTitle('t1'), 'Why did the boiler fire?');
  });

  test('a chat with no title yet gets one once the user has typed', () => {
    write('t2', [bulk(10)]);
    assert.equal(sessionTitle('t2'), null);
    appendFileSync(file('t2'), JSON.stringify(user('now')) + '\n');
    assert.equal(sessionTitle('t2'), 'now');
  });

  test('a missing file has no title', () => {
    assert.equal(sessionTitle('nope'), null);
  });
});

process.on('exit', () => rmSync(home, { recursive: true, force: true }));
