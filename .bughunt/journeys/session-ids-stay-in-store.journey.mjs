// A chat id names a transcript in the store; it must never reach a file elsewhere.
import fs from 'fs';
import path from 'path';
export default {
  description: 'session_delete / session_switch with a ../ id cannot touch files outside the transcript store',
  async run(j) {
    const outside = path.join(j.inst.dataDir, 'outside.jsonl');
    await j.step('delete via ../', async () => {
      fs.writeFileSync(outside, JSON.stringify({ type: 'user', message: { role: 'user', content: 'OUTSIDE' }, timestamp: new Date().toISOString() }) + '\n');
      const c = await j.ws();
      await c.waitFor('history');
      c.send({ type: 'session_switch', id: '../../../../outside' });
      // Refused ids get no answer at all; a history for one must not carry the file.
      await j.sleep(400);
      const h = c.msgs.find((m) => m.type === 'history' && m.sessionId === '../../../../outside');
      j.eq('nothing read from outside the store', JSON.stringify(h?.items || []).includes('OUTSIDE'), false);
      c.send({ type: 'session_delete', id: '../../../../outside' });
      await j.sleep(400);
      j.eq('file outside the store still there', fs.existsSync(outside), true);
      c.send({ type: 'new_session' });
      await j.sleep(200);
      c.close();
    });
  },
};
