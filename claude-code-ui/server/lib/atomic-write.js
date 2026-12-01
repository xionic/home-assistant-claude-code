/*
 * Write a small state file so that a crash, a power cut or an app restart part
 * way through can never leave it truncated: write a sibling temp file, flush it
 * to disk, then rename it over the target (rename is atomic on one filesystem).
 *
 * The plain writeFileSync this replaces truncates first and writes second, so a
 * stop between the two left an empty or half-written JSON file — and every one
 * of these files is read back at startup (auto-continue's pending resume, the
 * notification settings, the last-viewed chat, ~/.claude.json). A fork of this
 * app fixed the same thing for auto-continue. A Pi on an SD card is exactly
 * where a write gets cut short.
 */
import { openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'fs';
import { randomBytes } from 'crypto';

export function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let fd;
  try {
    fd = openSync(tmp, 'w', 0o600);
    writeSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already failing */ } }
    try { unlinkSync(tmp); } catch { /* never created, or already renamed */ }
    throw e;
  }
}
