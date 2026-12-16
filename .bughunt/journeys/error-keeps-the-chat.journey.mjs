// A turn that fails (an overloaded API, a crashed CLI) must not cost the
// conversation: the next message continues the same chat, with its context.
const msgs = `document.querySelector('#messages').innerText`;
export default {
  description: 'after an error mid-turn, the next message continues the same chat',
  knownBug: 'BH-009',
  async run(j) {
    const { page } = j;
    let before;
    await j.step('a chat with some history', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.click('#new-session-btn');
      await page.type('#prompt-input', 'remember the code word PELICAN', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`${msgs}.includes('Done')`, { what: 'first reply' });
      before = new Set(j.transcripts());
    });
    await j.step('the second turn fails', async () => {
      await page.type('#prompt-input', '!throw API Error: 529 Overloaded', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`${msgs}.split('529').length >= 3 && !document.querySelector('#send-btn').className.includes('stop')`, { what: 'error shown, idle' });
    });
    await j.step('the next message goes to the same chat', async () => {
      await page.type('#prompt-input', 'what was the code word?', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`${msgs}.includes('(23 chars)')`, { what: 'reply' });
      j.eq('no new chat was started', j.transcripts().filter((id) => !before.has(id)), []);
    });
    await j.step('reload shows the whole conversation', async () => {
      await page.reload();
      await page.waitFor(`${msgs}.includes('code word?')`, { what: 'history' });
      j.check('earlier turns still on screen', await page.eval(`${msgs}.includes('PELICAN')`));
    });
  },
};
