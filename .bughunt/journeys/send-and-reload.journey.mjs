// The basic promise: what I send and what Claude replies are still there after a reload.
export default {
  description: 'send a prompt, see the reply, reload — both still shown and on disk',
  async run(j) {
    const { page } = j;
    await j.step('open', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`document.querySelector('#status-dot') && !document.querySelector('#login-screen:not(.hidden)')`, { what: 'app loaded' });
    });
    await j.step('send', async () => {
      const before = j.transcripts().length;
      await page.click('#new-session-btn');
      await page.type('#prompt-input', 'hello from the journey', { clear: true });
      await page.click('#send-btn');   // plain Enter is a newline; Ctrl+Enter or the button sends
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Echo (22 chars)')`, { what: 'echo reply' });
      j.eq('a new transcript on disk', j.transcripts().length, before + 1);
    });
    await j.step('reload', async () => {
      await page.reload();
      await page.waitFor(`document.querySelector('#messages').innerText.includes('hello from the journey') && document.querySelector('#messages').innerText.includes('Echo (22 chars)')`, { what: 'transcript after reload' });
    });
  },
};
