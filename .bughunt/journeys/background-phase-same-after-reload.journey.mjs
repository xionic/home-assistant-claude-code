// While a background task finishes up, the chat should look the same before
// and after a reload: "finishing up", not "Working…" with a Stop button that
// only appears once you reload.
const working = `document.querySelector('#messages').innerText.includes('Working…')`;
const stopBtn = `document.querySelector('#send-btn').className.includes('stop')`;
export default {
  description: 'a chat finishing a background task shows the same state live and after reload',
  async run(j) {
    const { page } = j;
    let live;
    await j.step('start a background task', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.eval(`document.querySelector('#perm-mode').value='bypass'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
      await page.click('#new-session-btn');
      await page.type('#prompt-input', '!bg 8', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`!document.querySelector('#bg-tasks-strip').classList.contains('hidden') && document.querySelector('#messages').innerText.includes('Done')`, { what: 'background phase' });
      live = { working: await page.eval(working), stop: await page.eval(stopBtn) };
      j.eq('Stop is there while the task runs, without Working…', live, { working: false, stop: true });
    });
    await j.step('reload during the background phase', async () => {
      await page.reload();
      await page.waitFor(`!document.querySelector('#bg-tasks-strip').classList.contains('hidden')`, { what: 'strip after reload' });
      await j.sleep(400);
      j.eq('same state as before the reload', { working: await page.eval(working), stop: await page.eval(stopBtn) }, live);
    });
    await j.step('task ends', async () => {
      await page.waitFor(`document.querySelector('#bg-tasks-strip').classList.contains('hidden')`, { what: 'task over', timeout: 15000 });
      await page.waitFor(`!${stopBtn}`, { what: 'Stop gone once the run is over' });
      await page.eval(`document.querySelector('#perm-mode').value='ask'; document.querySelector('#perm-mode').dispatchEvent(new Event('change')); 1`);
    });
  },
};
