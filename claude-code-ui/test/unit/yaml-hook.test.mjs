/*
 * The pre-save YAML check, run the way Claude Code runs it: the command from
 * plugin.json, with the tool call as JSON on stdin. The version before this one
 * read an environment variable that is never set, so it passed everything.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'homeassistant-config');
const [{ matcher, hooks: [{ command }] }] =
  JSON.parse(readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8')).hooks.PreToolUse;

let dir;
before(() => { dir = mkdtempSync(path.join(tmpdir(), 'yaml-hook-')); });
after(() => rmSync(dir, { recursive: true, force: true }));

const raw = (input) => spawnSync('bash', ['-c', command],
  { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN } });
const hook = (tool_name, tool_input) =>
  raw(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input }));
const write = (content, name = 'automations.yaml') => hook('Write', { file_path: path.join(dir, name), content });
function edit(current, old_string, new_string, extra = {}) {
  const file_path = path.join(dir, 'edited.yaml');
  writeFileSync(file_path, current);
  return hook('Edit', { file_path, old_string, new_string, ...extra });
}
const allowed = (r) => assert.equal(r.status, 0, r.stderr);
const blocked = (r) => { assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /Not saved/); };

test('it is registered for both tools that save files', () => assert.equal(matcher, 'Write|Edit'));

describe('Write', () => {
  test('valid YAML passes', () => allowed(write('- alias: Lights\n  triggers: []\n')));
  test('broken YAML is blocked, with the reason and line on stderr', () => {
    const r = write('a: [1, 2\nb: 3\n');
    blocked(r);
    assert.match(r.stderr, /line \d+/);
  });
  test('tab indentation is blocked, and says so', () => {
    const r = write('light:\n\t- platform: group\n');
    blocked(r);
    assert.match(r.stderr, /never tabs/);
  });
  test("Home Assistant's and ESPHome's own tags pass", () => allowed(write([
    'automation: !include automations.yaml',
    'packages: !include_dir_named packages',
    'password: !secret db',
    'host: !env_var HOST localhost',
    'entity_id: !input target',
    'lambda: !lambda |-',
    '  return x * 2;',
    '',
  ].join('\n'))));
  test('templates and an empty file pass', () => {
    allowed(write('value: "{{ states(\'sensor.x\') }}"\nother: >\n  {% if a %}\n\n    b\n  {% endif %}\n'));
    allowed(write(''));
  });
  test('other file types are not checked', () => allowed(write('a: [1', 'notes.txt')));
});

describe('Edit', () => {
  test('is judged on the whole file it leaves behind', () => {
    allowed(edit('a: [1, 2]\n', '2]', '2, 3]'));   // "2, 3]" alone is not YAML
    blocked(edit('a: [1, 2]\n', ', 2]', ', 2'));
  });
  test('honours replace_all', () => {
    allowed(edit('a: "x"\nb: "x"\n', '"x"', "'x'", { replace_all: true }));
    blocked(edit('a: "x"\nb: "x"\n', '"x"', '"x', { replace_all: true }));
  });
  test('may work towards repairing a file that is already broken', () =>
    allowed(edit('a: [1\nb: [2\n', 'a: [1', 'a: [1]')));
  test('leaves an edit that cannot match for Claude Code to refuse', () =>
    allowed(edit('a: 1\n', 'nope', 'a: [')));
});

test('input it cannot read is reported, not passed off as a check', () => {
  const r = raw('');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not run/);
});
