/*
 * The runs in flight — one per chat (SDK session), so several chats can work at
 * once. Switching to another chat, or starting a new one, no longer touches them.
 *
 * A Run is created by run-query.js and carries everything that used to be a
 * process-wide singleton: the abort handle, the input channel, the SDK query,
 * the phase ('turn' while the model is responding, 'background' once its turn
 * has reported `result` but a task it spawned is still going), the permission
 * mode, and the background tasks. Keyed by session id.
 */
import { EventEmitter } from 'events';
import { connections, toSession } from './broadcast.js';

export const runs = new Map();   // sessionId → Run

/** Sessions whose resume failed for a reason other than auth or a usage limit.
 *  The next prompt in one starts a fresh chat instead of failing again. */
export const staleSessions = new Set();

const events = new EventEmitter();
/** Something that changes how the sessions list looks (a run started or ended,
 *  a prompt began or stopped waiting) happened. ws-protocol re-sends the list. */
export function sessionsChanged() { events.emit('changed'); }
export function onSessionsChanged(fn) { events.on('changed', fn); }

export function getRun(id) { return id ? runs.get(id) : undefined; }
export function runningCount() { return runs.size; }

/** " (in “title”)" when more than one chat is live, so a push says which one needs
 *  you; empty otherwise — with a single chat there is nothing to tell apart. */
export function chatLabel(run) {
  return run && runs.size > 1 && run.title ? ` (in “${run.title}”)` : '';
}

/** End one chat's run: abort it, close its input channel, forget it. Clears its
 *  background tasks too (they die with the process). Safe if nothing is running. */
export function abortRun(id) {
  const run = runs.get(id);
  if (!run) return false;
  runs.delete(id);
  run.abortController.abort();
  // Close eagerly (not just in the run's own `finally`), so a prompt arriving in
  // the gap between abort() and that cleanup cannot be pushed into a channel
  // whose run is already being torn down.
  run.channel.close();
  if (run.backgroundTasks.size) {
    run.backgroundTasks = new Map();
    toSession(run.sessionId, { type: 'background_tasks', tasks: [] });
  }
  sessionsChanged();
  return true;
}

export function abortAll() {
  for (const id of [...runs.keys()]) abortRun(id);
}

/** The run turned out to be filed under a different id than the one we chose
 *  (an SDK that ignores `options.sessionId`). Move it, and the tabs viewing it. */
export function rekey(run, newId) {
  const oldId = run.sessionId;
  if (oldId === newId) return;
  if (runs.get(oldId) === run) runs.delete(oldId);
  run.sessionId = newId;
  runs.set(newId, run);
  for (const ws of connections) if (ws.viewSessionId === oldId) ws.viewSessionId = newId;
}
