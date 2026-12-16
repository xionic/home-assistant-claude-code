// A usage limit stopped chat A. The "Resume automatically" offer belongs to A:
// it must not follow me to another chat, where pressing it schedules nothing.
const banner = `(() => { const b = document.querySelector('#auto-continue-banner'); return !!b.offsetParent; })()`;
export default {
  description: 'the limit offer is shown only on the chat that hit the limit',
  knownBug: 'BH-004',
  async run(j) {
    const { page } = j;
    await j.step('hit a limit in a new chat', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await j.sleep(500);
      await page.click('#new-session-btn');
      await page.type('#prompt-input', '!limit', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Usage limit reached')`, { what: 'limit notice' });
      j.eq('offer shown on that chat', await page.eval(banner), true);
    });
    await j.step('start another chat', async () => {
      await page.click('#new-session-btn');
      await j.sleep(500);
      j.eq('offer not shown on the new chat', await page.eval(banner), false);
    });
  },
};
