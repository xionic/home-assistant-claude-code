/*
 * The subscription's usage limits — the 5-hour and 7-day windows — as last
 * reported by the SDK, for the bar above the message box.
 *
 * Source: every turn's `rate_limit_event`. Its `rate_limit_info.unifiedWindows`
 * carries both windows with exact figures, observed on a real Pro account
 * (SDK 0.3.330, 2026-12-01):
 *   { five_hour: { utilization: 0.15, resetsAt: 1796155200, status: 'allowed' },
 *     seven_day: { utilization: 0.19, resetsAt: 1796252400, status: 'allowed' } }
 * So nothing is polled and no undocumented endpoint is called: the figures are
 * as fresh as the last turn, and the UI says when that was. API-key accounts
 * never get these events, so for them there is simply nothing to show.
 *
 * Kept on `runtime.usageLimits` and persisted, so a restart still shows the
 * last-known figures (with their age) instead of nothing.
 */
import { existsSync, readFileSync } from 'fs';
import { USAGE_LIMITS_FILE } from './config.js';
import { runtime } from './state.js';
import { broadcast } from './broadcast.js';
import { writeFileAtomic } from './atomic-write.js';
import { vlog } from './log.js';

function windowOf(w) {
  if (!w || typeof w !== 'object') return null;
  const utilization = Number(w.utilization);
  if (!Number.isFinite(utilization)) return null;
  return {
    utilization,
    resetsAt: Number.isFinite(Number(w.resetsAt)) ? Number(w.resetsAt) : null,
    status: typeof w.status === 'string' ? w.status : null,
  };
}

/**
 * The two windows from one rate_limit_info, or null if it carries neither.
 * An older event shape (one window, named by rateLimitType, with top-level
 * utilization) fills just that window, keeping the other from `previous`.
 */
export function limitsFromInfo(info, previous = null, now = Date.now()) {
  if (!info || typeof info !== 'object') return null;
  const uw = info.unifiedWindows;
  let fiveHour = windowOf(uw?.five_hour);
  let sevenDay = windowOf(uw?.seven_day);
  if (!fiveHour && !sevenDay && info.utilization !== undefined) {
    const one = windowOf({ utilization: info.utilization, resetsAt: info.resetsAt, status: info.status });
    if (info.rateLimitType === 'five_hour') fiveHour = one;
    else if (info.rateLimitType === 'seven_day') sevenDay = one;
  }
  if (!fiveHour && !sevenDay) return null;
  return {
    fiveHour: fiveHour || previous?.fiveHour || null,
    sevenDay: sevenDay || previous?.sevenDay || null,
    at: now,
  };
}

export function load() {
  try {
    if (existsSync(USAGE_LIMITS_FILE)) runtime.usageLimits = JSON.parse(readFileSync(USAGE_LIMITS_FILE, 'utf8'));
  } catch (e) { vlog(`usage limits: could not read ${USAGE_LIMITS_FILE}: ${e.message}`); }
}

/** Fold one rate_limit_event's info in; tell every tab if it said anything. */
export function update(info) {
  const next = limitsFromInfo(info, runtime.usageLimits);
  if (!next) return;
  runtime.usageLimits = next;
  try { writeFileAtomic(USAGE_LIMITS_FILE, JSON.stringify(next)); }
  catch (e) { vlog(`usage limits: could not save: ${e.message}`); }
  broadcast({ type: 'usage_limits', ...next });
}
