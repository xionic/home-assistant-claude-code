// Plan is the cautious mode. Picking it while a chat in Ask is running must not
// make the next Bash call run without asking: it is either asked about, or
// refused by plan mode itself — never run.
const cardShown = `!document.querySelector('#permission-overlay').classList.contains('hidden')`;
export default {
  description: 'switching a running Ask chat to Plan does not auto-approve a shell command',
  async run(j) {
    const { page } = j;
    let before;
    await j.step('start a chat in Ask whose next step is a Bash call', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.click('#new-session-btn');
      before = new Set(j.transcripts());
      await page.type('#prompt-input', '!steps [{"sleep":2000},{"tool":{"name":"Bash","input":{"command":"rm -rf /config/automations.yaml"}}}]', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`document.querySelector('#send-btn').className.includes('stop')`, { what: 'running' });
    });
    await j.step('switch the dropdown to Plan while it runs', async () => {
      await page.eval(`document.querySelector('#perm-mode').value='plan'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.waitFor(`${cardShown} || document.querySelector('#messages').innerText.includes('Done ·')`, { what: 'card or tool ran', timeout: 8000 });
      const asked = await page.eval(cardShown);
      if (!asked) {
        await page.waitFor(`document.querySelector('#messages').innerText.includes('Done ·')`, { what: 'turn over' });
        const id = j.transcripts().find((t) => !before.has(t));
        const results = (id ? j.readTranscript(id) : []).flatMap((l) => Array.isArray(l.message?.content) ? l.message.content : [])
          .filter((c) => c.type === 'tool_result');
        j.check('the rm was refused, not run', results.length === 1 && results[0].is_error === true, JSON.stringify(results));
      }
    });
    await j.step('clean up', async () => {
      if (await page.eval(cardShown)) await page.click('#perm-deny');
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.waitFor(`!document.querySelector('#send-btn').className.includes('stop')`, { what: 'idle' });
    });
  },
};
