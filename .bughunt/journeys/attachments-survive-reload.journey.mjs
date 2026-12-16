// A photo I attached is part of what I said. After a reload it should still be
// there, and the bubble should hold my words, not the app's note to Claude.
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

function png(w, h) {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x80)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export default {
  description: 'an attached photo is still shown after a reload, without the internal attachment note',
  knownBug: 'BH-011',
  async run(j) {
    const { page } = j;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-attach-'));
    const file = path.join(dir, 'photo.png');
    fs.writeFileSync(file, png(400, 300));
    await j.step('attach a photo and send', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.click('#new-session-btn');
      const doc = await page.send('DOM.getDocument', {});
      const { nodeId } = await page.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#attach-input' });
      await page.send('DOM.setFileInputFiles', { nodeId, files: [file] });
      await page.waitFor(`document.querySelectorAll('#attach-preview > *').length >= 1`, { what: 'preview' });
      await page.type('#prompt-input', 'what is in this photo?', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Done')`, { what: 'reply' });
      j.eq('photo shown live', await page.eval(`document.querySelectorAll('#messages img').length`), 1);
    });
    await j.step('reload', async () => {
      await page.reload();
      await page.waitFor(`document.querySelector('#messages').innerText.includes('what is in this photo?')`, { what: 'history' });
      await j.sleep(500);
      j.eq('photo still shown', await page.eval(`document.querySelectorAll('#messages img').length`), 1);
      const bubble = await page.eval(`document.querySelector('#messages').innerText.split('Echo')[0]`);
      j.check('my bubble has no internal note', !bubble.includes('[The user attached'), bubble);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  },
};
