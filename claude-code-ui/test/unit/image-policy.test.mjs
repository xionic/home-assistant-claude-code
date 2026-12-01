/*
 * Which attached images are sent untouched (frontend/js/image-policy.js). A fork
 * of this app found GIFs losing their animation; re-encoding to JPEG also drops
 * PNG transparency.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepOriginal, MAX_IMG_DIM, MAX_ORIGINAL_BYTES } from '../../frontend/js/image-policy.js';

const KB = 1024;

test('a GIF is kept as it is at any on-screen size, so it keeps moving', () => {
  assert.equal(keepOriginal({ type: 'image/gif', size: 900 * KB }, null), true);
  assert.equal(keepOriginal({ type: 'image/gif', size: 900 * KB }, { width: 4000, height: 3000 }), true);
});

test('a small PNG / JPEG / WebP is kept (transparency survives)', () => {
  for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
    assert.equal(keepOriginal({ type, size: 200 * KB }, { width: 512, height: 512 }), true, type);
  }
});

test('a large photo is still downscaled and re-encoded', () => {
  assert.equal(keepOriginal({ type: 'image/jpeg', size: 3 * 1024 * KB }, { width: 4032, height: 3024 }), false);
  assert.equal(keepOriginal({ type: 'image/png', size: 100 * KB }, { width: MAX_IMG_DIM + 1, height: 10 }), false);
});

test('anything over the size Claude accepts, or not a format it reads, is re-encoded', () => {
  assert.equal(keepOriginal({ type: 'image/gif', size: MAX_ORIGINAL_BYTES + 1 }, null), false);
  assert.equal(keepOriginal({ type: 'image/heic', size: 100 * KB }, { width: 100, height: 100 }), false);
  assert.equal(keepOriginal({ type: 'image/png', size: 100 * KB }, null), false, 'a PNG needs its size known first');
});
