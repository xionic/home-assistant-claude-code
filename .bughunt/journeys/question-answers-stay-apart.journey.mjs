// Two questions in one card can share a header ("Light", "Light"). Each answer
// must reach Claude against its own question.
export default {
  description: 'answers to two questions with the same header are both passed on',
  knownBug: 'BH-010',
  async run(j) {
    const { page } = j;
    const steps = [{ tool: { name: 'AskUserQuestion', input: { questions: [
      { question: 'Which light should turn on at sunset?', header: 'Light', multiSelect: false, options: [{ label: 'Kitchen' }, { label: 'Hall' }] },
      { question: 'Which light should turn off at midnight?', header: 'Light', multiSelect: false, options: [{ label: 'Kitchen' }, { label: 'Hall' }] },
    ] } } }];
    let before;
    await j.step('Claude asks two questions', async () => {
      await page.goto(j.inst.url);
      await page.waitFor(`!!document.querySelector('#messages')`);
      await page.click('#new-session-btn');
      before = new Set(j.transcripts());
      await page.type('#prompt-input', '!steps ' + JSON.stringify(steps), { clear: true });
      await page.click('#send-btn');
      await page.waitFor(`!document.querySelector('#dialog-overlay').classList.contains('hidden')`, { what: 'question card' });
    });
    await j.step('Kitchen for the first, Hall for the second', async () => {
      await page.eval(`document.querySelectorAll('.dialog-q')[0].querySelectorAll('input')[0].click(); 1`);
      await page.click('#dialog-submit');
      await page.eval(`document.querySelectorAll('.dialog-q')[1].querySelectorAll('input')[1].click(); 1`);
      await page.click('#dialog-submit');
      await page.waitFor(`document.querySelector('#messages').innerText.includes('Done')`, { what: 'turn over' });
    });
    await j.step('Claude was told both answers', async () => {
      const id = j.transcripts().find((t) => !before.has(t));
      j.check('the chat has a transcript', !!id, [...before].join(','));
      const told = (id ? j.readTranscript(id) : []).flatMap((l) => Array.isArray(l.message?.content) ? l.message.content : [])
        .filter((c) => c.type === 'tool_result').map((c) => c.content).join('\n');
      j.check('Kitchen reached Claude', told.includes('Kitchen'), told);
      j.check('Hall reached Claude', told.includes('Hall'), told);
    });
  },
};
