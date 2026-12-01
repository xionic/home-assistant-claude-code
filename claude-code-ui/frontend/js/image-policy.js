/*
 * Whether an attached image is sent as the user's own file or re-encoded.
 *
 * Re-encoding (downscale to MAX_IMG_DIM, JPEG at 0.85) keeps payloads small and
 * turns HEIC and friends into something Claude can read — but it also flattens
 * an animated GIF to one frame and drops a PNG's transparency, which is exactly
 * what a user attaching a dashboard icon or an animation wants kept. A fork of
 * this app hit the GIF case for real. So a file Claude already reads, that is
 * small enough to send as it is, goes as it is.
 *
 * Pure (no DOM), so it is unit-tested from node.
 */
export const MAX_IMG_DIM = 1568;
// Claude's API takes images up to 5 MB; base64 adds a third, so ~3.75 MB raw.
export const MAX_ORIGINAL_BYTES = 3.75 * 1024 * 1024;
const NATIVE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * @param {{type: string, size: number}} file
 * @param {{width: number, height: number}|null} dims  decoded size, or null if unknown
 */
export function keepOriginal(file, dims) {
  if (!NATIVE.has(file.type) || file.size > MAX_ORIGINAL_BYTES) return false;
  // Downscaling a GIF would also stop it moving: keep it whatever its size on screen.
  if (file.type === 'image/gif') return true;
  if (!dims) return false;
  return Math.max(dims.width, dims.height) <= MAX_IMG_DIM;
}
