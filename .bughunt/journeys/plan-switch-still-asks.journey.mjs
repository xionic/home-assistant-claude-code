// Plan is the cautious mode. Picking it while a chat in Ask is running must not
// make the next Bash call run without asking.
const cardShown = `!document.querySelector('#permission-overlay').classList.contains('hidden')`;
export default {
  description: 'switching a running Ask chat to Plan does not auto-approve a shell command',
  knownBug: 'BH-008',
  async run(j) {
    const { page } = j;
    await j.step('start a chat in Ask whose next step is a Bash call', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.click('#new-session-btn');
      await page.type('#prompt-input', '!steps [{"sleep":2000},{"tool":{"name":"Bash","input":{"command":"rm -rf /config/automations.yaml"}}}]', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#send-btn').className.includes('stop')`, { what: 'running' });
    });
    await j.step('switch the dropdown to Plan while it runs', async () => {
      await page.eval(`document.querySelector('#perm-mode').value='plan'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.waitFor(`${cardShown} || document.querySelector('#messages').innerText.includes('Done ·')`, { what: 'card or tool ran', timeout: 8000 });
      j.eq('a permission card is shown for the rm', await page.eval(cardShown), true);
    });
    await j.step('clean up', async () => {
      if (await page.eval(cardShown)) await page.click('#perm-deny');
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.waitFor(`!document.querySelector('#send-btn').className.includes('stop')`, { what: 'idle' });
    });
  },
};
