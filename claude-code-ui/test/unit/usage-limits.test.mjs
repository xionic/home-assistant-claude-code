/*
 * The 5-hour / weekly usage line: folding rate_limit_event infos in
 * (server/lib/usage-limits.js) and how it reads (frontend/js/usage-format.js).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeLimits } from '../../frontend/js/usage-format.js';

process.env.DATA_DIR ||= '/tmp';
const { limitsFromInfo } = await import('../../server/lib/usage-limits.js');

// The shape a real Pro account's rate_limit_event carried (SDK 0.3.330, 2026-12-01).
const REAL = {
  status: 'allowed', resetsAt: 1796155200, rateLimitType: 'five_hour',
  overageStatus: 'rejected', isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.15, resetsAt: 1796155200, status: 'allowed' },
    seven_day: { utilization: 0.19, resetsAt: 1796252400, status: 'allowed' },
  },
};

test('both windows come out of unifiedWindows', () => {
  const l = limitsFromInfo(REAL, null, 1000);
  assert.deepEqual(l, {
    fiveHour: { utilization: 0.15, resetsAt: 1796155200, status: 'allowed' },
    sevenDay: { utilization: 0.19, resetsAt: 1796252400, status: 'allowed' },
    at: 1000,
  });
});

test('an older one-window event fills that window and keeps the other', () => {
  const prev = limitsFromInfo(REAL, null, 1000);
  const l = limitsFromInfo({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 1796252400 }, prev, 2000);
  assert.equal(l.sevenDay.utilization, 0.8);
  assert.deepEqual(l.fiveHour, prev.fiveHour);
});

test('an event with no figures changes nothing', () => {
  assert.equal(limitsFromInfo({ status: 'allowed', rateLimitType: 'five_hour' }), null);
  assert.equal(limitsFromInfo(null), null);
});

test('reads as "5h 15% · week 19%", with reset times in the details', () => {
  const now = (1796155200 - 3600) * 1000;
  const d = describeLimits(limitsFromInfo(REAL, null, now), now);
  assert.equal(d.text, '5h 15% · week 19%');
  assert.equal(d.level, 'ok');
  assert.match(d.details, /5-hour limit: 15% used, resets /);
  assert.match(d.details, /Weekly limit: 19% used, resets /);
  assert.match(d.details, /As of /);
});

test('warns at 75%, and is red at 90% or once a limit is reached', () => {
  const at = (u, status = 'allowed') => ({ fiveHour: { utilization: u, resetsAt: 9e9, status }, sevenDay: null, at: 1 });
  assert.equal(describeLimits(at(0.74)).level, 'ok');
  assert.equal(describeLimits(at(0.75)).level, 'warn');
  assert.equal(describeLimits(at(0.9)).level, 'danger');
  assert.equal(describeLimits(at(0.5, 'rejected')).level, 'danger');
});

test('a window that has reset since the figure was taken says so instead of a stale %', () => {
  const now = 2_000_000_000_000;
  const d = describeLimits({ fiveHour: { utilization: 0.95, resetsAt: now / 1000 - 60, status: 'allowed' },
    sevenDay: { utilization: 0.4, resetsAt: now / 1000 + 86400, status: 'allowed' }, at: now - 3600_000 }, now);
  assert.equal(d.text, '5h reset · week 40%');
  assert.equal(d.level, 'ok', 'the stale 95% must not colour it');
});

test('nothing to show without figures (an API-key account)', () => {
  assert.equal(describeLimits(null), null);
  assert.equal(describeLimits({ fiveHour: null, sevenDay: null }), null);
});
