import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { writeFileAtomic } from '../../server/lib/atomic-write.js';

test('replaces the file in one step and leaves no temp file behind', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'atomic-'));
  try {
    const f = path.join(dir, 'state.json');
    writeFileSync(f, '{"old":true}');
    writeFileAtomic(f, '{"new":true}');
    assert.equal(readFileSync(f, 'utf8'), '{"new":true}');
    assert.deepEqual(readdirSync(dir), ['state.json']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed write leaves the old file intact and cleans up', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'atomic-'));
  try {
    // The target is a directory, so the final rename fails after the temp is written.
    const f = path.join(dir, 'state.json');
    mkdirSync(f);
    assert.throws(() => writeFileAtomic(f, 'x'));
    assert.deepEqual(readdirSync(dir), ['state.json'], 'no temp file left beside it');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
