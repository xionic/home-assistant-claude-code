// Claude repeats text it read (logs, entity names, web pages). Markup in a
// reply — or in what I typed — must render as text or safe HTML, never run.
export default {
  description: 'HTML/script in a reply or a prompt never executes, live or after reload',
  knownBug: 'BH-003',
  async run(j) {
    const { page } = j;
    const ran = `window.__xss || null`;
    await j.step('open a new chat', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await j.sleep(500);
      await page.click('#new-session-btn');
    });
    await j.step('a reply carrying markup', async () => {
      await page.type('#prompt-input', '!html', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#messages').innerText.includes('An entity')`, { what: 'reply' });
      await j.sleep(500);   // onerror fires after the image fails to load
      j.eq('nothing executed', await page.eval(ran), null);
      j.eq('no javascript: links', await page.eval(`[...document.querySelectorAll('#messages a[href^="javascript:" i]')].length`), 0);
    });
    await j.step('my own prompt carrying markup, after a reload', async () => {
      await page.type('#prompt-input', '<img src=x onerror="window.__xss=\'prompt\'"> hi', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Echo')`);
      await page.reload();
      await page.waitFor(`document.querySelector('#messages').innerText.includes('An entity')`);
      await j.sleep(500);
      j.eq('nothing executed after reload', await page.eval(ran), null);
    });
  },
};
