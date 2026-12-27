/*
 * Auto-continue on a usage-limit reset (subscription auth only).
 *
 * When a claude.ai subscription 5-hour limit is hit mid-run, the SDK emits a
 * `rate_limit_event` with status 'rejected' and a `resetsAt` epoch. If the user
 * has enabled auto-continue we persist that and resume the conversation once the
 * limit resets. Only the 5-hour limit is auto-resumed — waiting out a 7-day
 * limit unattended is rarely what anyone wants.
 *
 * The state is server-owned and persisted, because the whole point is that the
 * resume fires with no browser open.
 */
import { existsSync, readFileSync } from 'fs';
import {
  AUTO_CONTINUE_FILE, AUTO_CONTINUE_BUFFER_MS, AUTO_CONTINUE_MAX_ATTEMPTS,
  AUTO_CONTINUE_PROMPT, AUTO_CONTINUE_RETRY_MS, LIMIT_OFFER_GRACE_MS, MAX_CONCURRENT_CHATS,
} from './config.js';
import { log, vlog } from './log.js';
import { broadcast } from './broadcast.js';
import { runtime } from './state.js';
import { isSubscriptionAuth } from './auth.js';
import { getRun, runningCount } from './runs.js';
import { writeFileAtomic } from './atomic-write.js';

/**
 * `enabled` is the user toggle. `pending` holds the scheduled resumes and
 * `offers` the other half: limits that stopped a run while nothing could be
 * scheduled. Nothing will happen for an offer, but its reset time is what lets
 * the UI say when the limit lifts and offer to pick the run up then.
 *
 * Both have at most one record per chat, each with its `sessionId`. The limit is
 * the account's, so chats running side by side hit it together; with a single
 * slot the last to stop replaced the others, which then never resumed.
 */
export const autoContinue = { enabled: false, pending: [], offers: [] };

const timers = new Map();   // sessionId → the timer that fires its resume

const find = (list, sessionId) => list.find((r) => r.sessionId === sessionId) || null;
const without = (list, sessionId) => list.filter((r) => r.sessionId !== sessionId);
const expired = (offer) => Date.now() > offer.resetsAt * 1000 + LIMIT_OFFER_GRACE_MS;

// Injected by index.js — run-query.js imports this module, so importing it back
// would be a cycle. Keeping the dependency one-way and explicit is clearer than
// relying on hoisting to resolve it.
let runQuery = null;
export function setResumeRunner(fn) { runQuery = fn; }

/**
 * Older versions saved one `pending` object and one `offer`, and older still
 * saved them without a session: those belong to the chat last viewed (index.js
 * loads that first).
 */
function records(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const byChat = new Map();
  for (const r of list) {
    const sessionId = r?.sessionId || runtime.lastViewedSessionId;
    if (sessionId && Number.isFinite(r?.resetsAt)) byChat.set(sessionId, { ...r, sessionId });
  }
  return [...byChat.values()];
}

export function load() {
  try {
    if (existsSync(AUTO_CONTINUE_FILE)) {
      const d = JSON.parse(readFileSync(AUTO_CONTINUE_FILE, 'utf8'));
      autoContinue.enabled = !!d.enabled;
      autoContinue.pending = records(d.pending);
      autoContinue.offers = records(d.offers ?? d.offer);
      if (!Array.isArray(d.pending) || !Array.isArray(d.offers)) save();   // now in today's shape
    }
  } catch (e) { console.warn('Could not load auto-continue state:', e.message); }
}

export function save() {
  try { writeFileAtomic(AUTO_CONTINUE_FILE, JSON.stringify(autoContinue)); }
  catch (e) { console.warn('Could not save auto-continue state:', e.message); }
}

/** The resume scheduled for this chat, if any. */
export function pendingFor(sessionId) { return find(autoContinue.pending, sessionId); }

/** This chat's offer, if its reset is not long past. */
export function liveLimitOffer(sessionId) {
  const o = find(autoContinue.offers, sessionId);
  return o && !expired(o) ? o : null;
}

export function clearLimitOffer(reason, sessionId) {
  if (!find(autoContinue.offers, sessionId)) return;
  autoContinue.offers = without(autoContinue.offers, sessionId);
  save();
  vlog(`limit offer cleared (${reason})`);
  broadcast({ type: 'limit_offer_cleared', sessionId });
}

function clearTimer(sessionId) {
  clearTimeout(timers.get(sessionId));
  timers.delete(sessionId);
}

function setTimer(sessionId, delay) {
  clearTimer(sessionId);
  timers.set(sessionId, setTimeout(() => fire(sessionId), delay));
}

export function isTimerArmed() { return timers.size > 0; }

/**
 * Arm (or re-arm) the resume of `pending.sessionId`. Safe to call on startup: the
 * delay is recomputed from `resetsAt`, so a reset that already elapsed during
 * downtime fires almost immediately. setTimeout's ~24.8-day ceiling comfortably covers a 5-hour wait.
 */
export function schedule(pending) {
  const { sessionId } = pending;
  autoContinue.pending = [...without(autoContinue.pending, sessionId), pending];
  save();
  const fireAt = pending.resetsAt * 1000 + AUTO_CONTINUE_BUFFER_MS;
  const delay = Math.max(0, fireAt - Date.now());
  log('INFO', `auto-continue: ${pending.rateLimitType} limit hit; resuming at ` +
    `${new Date(fireAt).toISOString()} (in ${Math.round(delay / 1000)}s, attempt ${pending.attempts})`);
  broadcast({ type: 'auto_continue_pending', resetsAt: pending.resetsAt,
    rateLimitType: pending.rateLimitType, attempts: pending.attempts, sessionId });
  setTimer(sessionId, delay);
}

/** Cancel one chat's resume. Another chat's is left alone. */
export function cancel(reason, sessionId) {
  if (!pendingFor(sessionId)) return;
  clearTimer(sessionId);
  autoContinue.pending = without(autoContinue.pending, sessionId);
  save();
  log('INFO', `auto-continue: pending resume cancelled (${reason})`);
  broadcast({ type: 'auto_continue_cancelled', reason, sessionId });
}

function cancelAll(reason) {
  for (const { sessionId } of [...autoContinue.pending]) cancel(reason, sessionId);
}

function fire(sessionId) {
  clearTimer(sessionId);
  const pending = pendingFor(sessionId);
  if (!pending) return;
  if (!autoContinue.enabled) return cancel('disabled', sessionId);
  if (!isSubscriptionAuth()) return cancel('not-subscription', sessionId);
  // That chat already has a run, or every slot is taken — wait and retry rather
  // than overlap it or be refused. With several chats due at the same reset,
  // this is what queues the ones past the cap.
  if (getRun(sessionId) || runningCount() >= MAX_CONCURRENT_CHATS) { setTimer(sessionId, AUTO_CONTINUE_RETRY_MS); return; }

  autoContinue.pending = without(autoContinue.pending, sessionId);
  save();
  log('INFO', `auto-continue: resuming session ${sessionId} (attempt ${pending.attempts})`);
  broadcast({ type: 'auto_continue_resuming', attempts: pending.attempts, sessionId });

  // Headless run: a fake never-open socket, so send() no-ops and it is not in
  // `connections`. Its user message still broadcasts to real tabs, and any
  // permission prompt it raises goes to the shared pendingPermissions map
  // (module-level, not per-connection), answerable from whichever tab connects.
  runQuery({ readyState: 3 }, {
    sessionId,
    text: AUTO_CONTINUE_PROMPT,
    permissionMode: pending.permissionMode,
    model: pending.model,
    effort: pending.effort,
    autoAttempts: pending.attempts,
  });
}

/** Turning the toggle on while a limit is still in force schedules *that*
 *  resume, not just the next one — which is the point of offering the switch at
 *  the moment you find out you have been cut off. */
export function setEnabled(enabled, sessionId) {
  autoContinue.enabled = !!enabled;
  save();
  log('INFO', `auto-continue ${autoContinue.enabled ? 'enabled' : 'disabled'}`);
  broadcast({ type: 'auto_continue_state', enabled: autoContinue.enabled, supported: isSubscriptionAuth() });

  if (!autoContinue.enabled) return cancelAll('disabled');

  const offer = liveLimitOffer(sessionId);
  if (offer && isSubscriptionAuth() && !pendingFor(sessionId) && !getRun(sessionId)) {
    clearLimitOffer('scheduled', sessionId);
    schedule(offer);
  }
}

/**
 * What to do when a run ends having hit a 5-hour limit: mark the place in the
 * conversation where it stopped, and either schedule the resume or remember
 * enough to schedule one if the user turns the toggle on after reading the
 * notice.
 */
export function handleLimitHit(limitHit, { sessionId, model, effort, permissionMode, autoAttempts }) {
  const supported = isSubscriptionAuth();
  const willResume = autoContinue.enabled && supported && autoAttempts < AUTO_CONTINUE_MAX_ATTEMPTS;

  broadcast({
    type: 'limit_notice',
    resetsAt: limitHit.resetsAt,
    rateLimitType: limitHit.rateLimitType,
    scheduled: willResume,
    supported,
    sessionId,
  });

  if (autoContinue.enabled && supported) {
    const attempts = autoAttempts + 1;
    if (attempts > AUTO_CONTINUE_MAX_ATTEMPTS) {
      log('WARN', `auto-continue: still limited after ${AUTO_CONTINUE_MAX_ATTEMPTS} attempts — giving up`);
      broadcast({ type: 'auto_continue_gaveup', attempts: AUTO_CONTINUE_MAX_ATTEMPTS, sessionId });
    } else {
      clearLimitOffer('scheduled', sessionId);
      schedule({
        sessionId,
        resetsAt: limitHit.resetsAt,
        rateLimitType: limitHit.rateLimitType,
        model: model || null,
        effort: effort || null,
        permissionMode,
        attempts,
      });
    }
    return;
  }

  log('INFO', `usage limit hit; auto-continue ${autoContinue.enabled ? 'needs subscription auth' : 'is off'}`);
  const offer = {
    resetsAt: limitHit.resetsAt,
    rateLimitType: limitHit.rateLimitType,
    model: model || null,
    effort: effort || null,
    permissionMode,
    attempts: autoAttempts + 1,
    sessionId,
  };
  autoContinue.offers = [...without(autoContinue.offers, sessionId).filter((o) => !expired(o)), offer];
  save();
  broadcast({ type: 'limit_offer', resetsAt: limitHit.resetsAt, rateLimitType: limitHit.rateLimitType, supported, sessionId });
}

/**
 * Re-arm the resumes scheduled before a restart (one fires almost immediately if
 * its reset elapsed while we were down); otherwise drop the now-ineligible ones.
 */
export function rearmOnBoot() {
  if (!autoContinue.pending.length) return;
  const eligible = autoContinue.enabled && isSubscriptionAuth();
  autoContinue.pending = autoContinue.pending.filter((p) => eligible && p.attempts <= AUTO_CONTINUE_MAX_ATTEMPTS);
  save();
  for (const p of autoContinue.pending) schedule(p);
}
