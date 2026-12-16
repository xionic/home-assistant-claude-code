// Pasting a long phrase into the chat search must end in results or "No chats
// match", never "Searching…" for ever.
export default {
  description: 'a search query over 200 characters still gets an answer',
  knownBug: 'BH-005',
  async run(j) {
    const { page } = j;
    await j.step('open the sessions panel', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await j.sleep(500);
      await page.click('#sessions-btn');
    });
    await j.step('search 201 characters', async () => {
      await page.type('#sessions-search', 'q'.repeat(201), { clear: true });
      await j.sleep(2500);
      j.check('not stuck on Searching…', !(await page.text('#sessions-list')).includes('Searching'),
        await page.text('#sessions-list'));
    });
  },
};
