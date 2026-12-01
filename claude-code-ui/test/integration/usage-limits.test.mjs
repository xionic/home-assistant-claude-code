/*
 * The 5-hour / weekly usage line, on the wire: a turn's rate_limit_event becomes
 * a usage_limits broadcast, a tab connecting later is given the last figures,
 * and they survive a restart.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers/server-harness.mjs';

const RATE = {
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed', resetsAt: 1796155200, rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 0.15, resetsAt: 1796155200, status: 'allowed' },
      seven_day: { utilization: 0.19, resetsAt: 1796252400, status: 'allowed' },
    },
  },
};

describe('usage limits', () => {
  let h;
  before(async () => {
    h = await startServer({ scenario: { runs: [{ steps: [{ emit: RATE }, { text: 'ok' }] }] } });
  });
  after(async () => { await h.stop(); });

  test('a turn\'s rate_limit_event reaches every tab as usage_limits', async () => {
    const a = await h.connect();
    const b = await h.connect();
    await a.waitFor('history'); await b.waitFor('history');
    a.send({ type: 'prompt', text: 'hi', permissionMode: 'bypass' });
    for (const c of [a, b]) {
      const m = await c.waitFor('usage_limits');
      assert.equal(m.fiveHour.utilization, 0.15);
      assert.equal(m.sevenDay.utilization, 0.19);
      assert.equal(m.sevenDay.resetsAt, 1796252400);
      assert.ok(m.at > 0);
    }
  });

  test('a tab that connects later is given the last figures', async () => {
    const c = await h.connect();
    const m = await c.waitFor('usage_limits');
    assert.equal(m.fiveHour.utilization, 0.15);
  });

  test('they are saved, and replayed after a restart', async () => {
    assert.equal(h.readData('usage-limits.json').sevenDay.utilization, 0.19);
    const root = h.root;
    await h.stopServer();
    h = await startServer({ reuse: root });
    const c = await h.connect();
    const m = await c.waitFor('usage_limits');
    assert.equal(m.sevenDay.utilization, 0.19);
  });
});

describe('usage limits with no figures yet', () => {
  let h;
  before(async () => { h = await startServer(); });
  after(async () => { await h.stop(); });

  test('nothing is sent', async () => {
    const c = await h.connect();
    await c.waitFor('history');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(c.all('usage_limits').length, 0);
  });
});
