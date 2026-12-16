// A phone drops its socket (backgrounded); the prompt is answered on another
// device meanwhile. When the phone reconnects it must not still show the card.
const SLEEPY_SOCKETS = `
  window.__socks = []; window.__asleep = false;
  const W = window.WebSocket;
  window.WebSocket = class extends W {
    constructor(url, p) { super(window.__asleep ? 'ws://127.0.0.1:9/' : url, p); window.__socks.push(this); }
  };`;
const cardShown = `[...document.querySelectorAll('#permission-overlay,#dialog-overlay')].some(e => !e.classList.contains('hidden'))`;

export default {
  description: 'a prompt answered on another device while this tab was disconnected is gone when it reconnects',
  knownBug: 'BH-001',
  async run(j) {
    const { page } = j;
    let other, req;
    await j.step('raise a permission prompt', async () => {
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SLEEPY_SOCKETS });
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.click('#new-session-btn');
      await page.type('#prompt-input', '!tool Bash {"command":"ls"}', { clear: true });
      await page.click('#send-btn');
      await page.waitFor(cardShown, { what: 'permission card' });
    });
    await j.step('phone drops off; other device answers', async () => {
      other = await j.ws();
      await other.waitFor('history');
      req = await other.waitFor('permission_request');
      await page.eval(`window.__asleep = true; window.__socks.forEach(s => s.close()); 1`);
      await page.waitFor(`document.querySelector('#status-dot').className.includes('disconnected')`, { what: 'disconnected' });
      other.send({ type: 'permission_response', id: req.id, decision: 'allow' });
      await other.waitFor((m) => m.type === 'result');
    });
    await j.step('phone reconnects', async () => {
      await page.eval(`window.__asleep = false; 1`);
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Done with Bash.')`, { what: 'replayed transcript' });
      await j.sleep(500);
      j.eq('no permission card left open', await page.eval(cardShown), false);
      j.eq('no pending strip', await page.eval(`!document.querySelector('#question-strip').offsetParent`), true);
      other.close();
    });
  },
};
