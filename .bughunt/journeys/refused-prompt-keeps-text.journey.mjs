// When every chat slot is busy the prompt is refused — the text I wrote must
// come back to the composer (the handler's own comment promises it).
export default {
  description: 'a prompt refused by the concurrency cap is given back, not lost',
  knownBug: 'BH-002',
  async run(j) {
    const { page } = j;
    const busy = [];
    try {
      await j.step('fill every chat slot', async () => {
        for (let i = 0; i < 3; i++) {
          const c = await j.ws(); busy.push(c);
          await c.waitFor('history');
          c.send({ type: 'new_session' }); await c.waitFor('cleared');
          c.send({ type: 'prompt', text: '!slow 60', permissionMode: 'default' });
          await c.waitFor('session');
        }
      });
      await j.step('send a fourth', async () => {
        await page.goto(j.inst.url);
        await page.waitFor(`!!document.querySelector('#messages') && document.querySelector('#status-dot').className.includes('connected')`);
        await j.sleep(500);   // let the greeting's history land before starting a new chat
        await page.click('#new-session-btn');
        await page.type('#prompt-input', 'my carefully written prompt', { clear: true });
        await page.click('#send-btn');
        await page.waitFor(`document.querySelector('#messages').innerText.includes('chats are already running')`, { what: 'refusal shown' });
        j.eq('text back in the composer', await page.value('#prompt-input'), 'my carefully written prompt');
      });
    } finally {
      for (const c of busy) { c.send({ type: 'abort' }); }
      await j.sleep(300);
      busy.forEach((c) => c.close());
    }
  },
};
