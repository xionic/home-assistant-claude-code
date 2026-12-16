// One malformed message from any client must not take every chat down with it.
export default {
  description: 'a prompt message with no text does not crash the server',
  knownBug: 'BH-006',
  async run(j) {
    try {
      await j.step('send {type: prompt} with no text', async () => {
        const c = await j.ws();
        await c.waitFor('history');
        c.send({ type: 'prompt' });
        await j.sleep(800);
        c.close();
      });
      await j.step('server still answers', async () => {
        let up = true;
        try { await fetch(j.inst.url, { signal: AbortSignal.timeout(2000) }); } catch { up = false; }
        j.eq('HTTP still up', up, true);
      });
    } finally {
      await j.restartServer();
    }
  },
};
