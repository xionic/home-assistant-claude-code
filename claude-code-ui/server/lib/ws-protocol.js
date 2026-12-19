/*
 * The WebSocket protocol: what a connecting browser is told, and what it may
 * ask for.
 *
 * The inbound half is a dispatch table rather than a chain of `else if`s, so the
 * set of messages the client may send is a list you can read.
 */
import { randomUUID } from 'crypto';
import { DEFAULT_PERMISSION_MODE } from './config.js';
import { log } from './log.js';
import { runtime } from './state.js';
import { connections, send, broadcast } from './broadcast.js';
import {
  isAuthenticated, isSubscriptionAuth, startLoginFlow, loginUrl, loginProcess,
} from './auth.js';
import { listSessions, parseSession, deleteSession, saveActive, isSessionId } from './sessions.js';
import { searchSessions, ensureIndexed } from './search.js';
import { pendingDialogs, answerDialog } from './dialogs.js';
import { pendingPermissions, resolvePermission, resolvePromptsAllowedBy, setRunMode } from './permissions.js';
import { saveAttachments, describeAttachments } from './uploads.js';
import { runQuery } from './run-query.js';
import { runs, staleSessions, getRun, abortRun, onSessionsChanged } from './runs.js';
import * as autoContinue from './auto-continue.js';
import * as notifier from './notify.js';

/** Everything a newly connected (or reconnected) tab needs to render the app. */
function greet(ws) {
  send(ws, { type: 'connected' });
  send(ws, {
    type: 'config',
    defaultPermMode: DEFAULT_PERMISSION_MODE,
    autoContinue: autoContinue.autoContinue.enabled,
    autoContinueSupported: isSubscriptionAuth(),
  });
  sendNotifyState(ws);
  send(ws, { type: 'auth_status', authenticated: isAuthenticated() && !runtime.credentialsExpired });
  if (runtime.credentialsExpired) send(ws, { type: 'auth_expired', subscription: isSubscriptionAuth() });
  // A login is mid-flight (reconnected while waiting to paste the code) — restore
  // the URL and code box, so switching to the browser and back does not lose it.
  const url = loginUrl();
  if (url) send(ws, { type: 'auth_url', url });
  send(ws, { type: 'slash_commands', commands: runtime.cachedSlashCommands });
  send(ws, { type: 'models', models: runtime.cachedModels });
  if (runtime.usageLimits) send(ws, { type: 'usage_limits', ...runtime.usageLimits });
  send(ws, { type: 'ha_links', entities: runtime.haLinks.entities, automations: runtime.haLinks.automations });
  sendSessions(ws);
  sendView(ws);
}

/**
 * The chat this tab is showing: its transcript, whether it is running, and
 * everything that belongs to that run and was raised while this tab was elsewhere
 * (background tasks, a pending question or permission prompt, a scheduled
 * resume). Sent on connect and again on every switch — a tab that is viewing a
 * different chat is told nothing about this one until it opens it.
 */
function sendView(ws) {
  const id = ws.viewSessionId;
  const run = getRun(id);
  send(ws, {
    type: 'history',
    sessionId: id,
    items: parseSession(id),
    running: !!run,
    // The foreground turn is done but a background task it spawned (a
    // subagent, a backgrounded shell command) is still running — distinct from
    // `running` so the UI can show "finishing up in the background" rather
    // than either idle or the ordinary thinking indicator.
    background: !!run && run.backgroundTasks.size > 0,
    // Every question and permission prompt still waiting in this chat. They are
    // replayed right behind this message; the list lets a tab that already
    // shows some (a reconnect) drop the ones answered elsewhere while it was
    // away, or lost with a restart, instead of keeping a dead card up.
    pending: [
      ...[...pendingDialogs].filter(([, d]) => d.sessionId === id).map(([pid]) => pid),
      ...[...pendingPermissions].filter(([, e]) => e.sessionId === id).map(([pid]) => pid),
    ],
  });
  if (run?.backgroundTasks.size) {
    send(ws, { type: 'background_tasks', sessionId: id, tasks: [...run.backgroundTasks.values()] });
  }
  if (run?.ctxUsage) send(ws, { ...run.ctxUsage, sessionId: id });

  // Replay a scheduled resume so a reconnecting tab shows the countdown, or —
  // when nothing is scheduled — the standing offer to turn one on. Only for the
  // chat that hit the limit.
  const pending = autoContinue.autoContinue.pending;
  const offer = autoContinue.liveLimitOffer(id);
  if (pending && (!pending.sessionId || pending.sessionId === id)) {
    send(ws, { type: 'auto_continue_pending', sessionId: id, resetsAt: pending.resetsAt,
      rateLimitType: pending.rateLimitType, attempts: pending.attempts });
  } else if (offer) {
    send(ws, { type: 'limit_offer', sessionId: id, resetsAt: offer.resetsAt,
      rateLimitType: offer.rateLimitType, supported: isSubscriptionAuth() });
  }

  // A question Claude asked while this tab was away belongs to the run, not to
  // the socket that happened to be open — so it is still waiting, and this is
  // what shows it rather than leaving the turn silently paused.
  for (const [pid, d] of pendingDialogs) {
    if (d.sessionId !== id) continue;
    send(ws, { type: 'user_dialog', sessionId: id, id: pid, dialogKind: 'askUserQuestion', payload: d.payload });
  }

  // Likewise a permission prompt: it belongs to the run, not to whichever tab
  // was open when it was asked (see permissions.js's pendingPermissions).
  for (const [, entry] of pendingPermissions) {
    if (entry.sessionId === id) send(ws, entry.req);
  }
}

/** The sessions list as one tab should see it: each chat's run state, plus the
 *  chat that tab is on. A run whose transcript does not exist yet (a brand-new
 *  chat mid-first-turn) gets a row of its own so it is not invisible. */
function sessionRows() {
  const rows = listSessions();
  const known = new Set(rows.map((r) => r.id));
  for (const run of runs.values()) {
    if (!known.has(run.sessionId)) {
      rows.unshift({ id: run.sessionId, title: run.title, updatedAt: run.startedAt });
    }
  }
  const waiting = new Set([
    ...[...pendingPermissions.values()].map((e) => e.sessionId),
    ...[...pendingDialogs.values()].map((d) => d.sessionId),
  ]);
  return rows.map((r) => {
    const run = runs.get(r.id);
    return {
      ...r,
      running: !!run,
      background: !!run && run.backgroundTasks.size > 0,
      waiting: waiting.has(r.id),
    };
  });
}

function sendSessions(ws) {
  send(ws, { type: 'sessions', sessions: sessionRows(), activeId: ws.viewSessionId || null });
}

function broadcastSessions() {
  const rows = sessionRows();
  for (const ws of connections) send(ws, { type: 'sessions', sessions: rows, activeId: ws.viewSessionId || null });
}

/** Point a tab at a chat (or at none), and remember it as the one new tabs open on. */
function view(ws, id) {
  ws.viewSessionId = id || null;
  runtime.lastViewedSessionId = ws.viewSessionId;
  saveActive();
}

function sendNotifyState(ws) {
  notifier.listNotifyServices().then((services) =>
    send(ws, { type: 'notify_state', ...notifier.notifySettings, services }));
}

/** Bring the search index up to date in the background (it yields between files). */
function warmSearch() {
  ensureIndexed().catch((e) => log('WARN', `search index: ${e?.message || e}`));
}

/** Everything the browser may send. One entry per message type. */
const handlers = {
  auth_check(ws) {
    send(ws, { type: 'auth_status', authenticated: isAuthenticated() });
  },

  auth_login() {
    startLoginFlow(broadcast, () => { runtime.credentialsExpired = false; });
  },

  auth_code(_ws, msg) {
    const proc = loginProcess();
    if (proc && proc.stdin) proc.stdin.write(msg.code + '\n');
  },

  prompt(ws, msg) {
    // Anything but a string is a client bug; with no text and nothing attached
    // there is nothing to send. (A missing `text` once crashed the whole server.)
    if (typeof msg.text !== 'string') msg.text = '';
    const attaching = Array.isArray(msg.attachments) && msg.attachments.length > 0;
    if (!msg.text.trim() && !attaching) return;
    if (attaching) {
      msg.text = describeAttachments(msg.text, saveAttachments(msg.attachments));
    }
    delete msg.attachments;   // do not carry the base64 payload any further

    // The chat is whichever this tab is looking at. With none (a new chat), or
    // one whose resume already failed, mint an id now: the SDK is told to use
    // it, so the run is registered under it before its first event.
    let sessionId = ws.viewSessionId;
    let isNew = false;
    if (!sessionId || staleSessions.has(sessionId)) {
      // A chat the CLI couldn't reopen: say so, or the reply looks like it
      // continues a conversation the model has never seen.
      const replaced = sessionId && staleSessions.has(sessionId) ? sessionId : undefined;
      staleSessions.delete(sessionId);
      sessionId = randomUUID();
      isNew = true;
      view(ws, sessionId);
      send(ws, { type: 'session', id: sessionId, replaced });
    }
    return runQuery(ws, { ...msg, sessionId, isNew });
  },

  abort(ws) {
    abortRun(ws.viewSessionId);
  },

  // Neither starting a new chat nor switching to another stops anything: a run
  // belongs to its chat, and carries on while this tab looks elsewhere.
  new_session(ws) {
    view(ws, null);
    send(ws, { type: 'cleared' });
    broadcastSessions();
  },

  sessions_list(ws) {
    sendSessions(ws);
    warmSearch();
  },

  // `seq` comes back untouched: answers can arrive out of order, and the
  // browser keeps only the one for what is in the box now.
  sessions_search(ws, msg) {
    const q = String(msg.q || '').slice(0, 200);
    searchSessions(q)
      .then((results) => send(ws, { type: 'sessions_search', seq: msg.seq, q, results }))
      .catch((e) => {
        log('ERROR', `session search failed: ${e?.message || e}`);
        send(ws, { type: 'sessions_search', seq: msg.seq, q, results: [], error: true });
      });
  },

  session_switch(ws, msg) {
    if (!isSessionId(msg.id)) return;
    view(ws, msg.id);
    sendView(ws);
    broadcastSessions();
  },

  session_delete(_ws, msg) {
    if (!isSessionId(msg.id)) return;
    abortRun(msg.id);
    autoContinue.cancel('session-deleted', msg.id);
    autoContinue.clearLimitOffer('session-deleted', msg.id);
    deleteSession(msg.id);
    for (const c of connections) {
      if (c.viewSessionId !== msg.id) continue;
      c.viewSessionId = null;
      send(c, { type: 'cleared' });
    }
    if (msg.id === runtime.lastViewedSessionId) { runtime.lastViewedSessionId = null; saveActive(); }
    broadcastSessions();
  },

  permission_response(_ws, msg) {
    // 'allow' | 'always' | 'deny' — 'always' also persists the SDK's suggested
    // rule so this tool stops prompting. Answerable from any tab — the prompt
    // is not tied to the one that raised it (see permissions.js).
    resolvePermission(msg.id, msg.decision);
  },

  user_dialog_response(_ws, msg) {
    // An answer to an AskUserQuestion. `result` absent means Skip — Claude is
    // told nobody answered and carries on. (Closing the card to read the chat
    // first sends nothing at all: the question stays pending, and the strip above
    // the composer is the way back to it.)
    answerDialog(msg.id, msg.result);
  },

  set_perm_mode(ws, msg) {
    // The chat this tab is on. Takes effect immediately for ask/acceptEdits/
    // bypass, which route through canUseTool. A run started in 'auto' keeps the
    // SDK classifier for its duration. With nothing running there is nothing to
    // change — the mode travels with the next prompt.
    const run = getRun(ws.viewSessionId);
    if (!run) return;
    setRunMode(run, msg.mode);
    resolvePromptsAllowedBy(msg.mode, run.sessionId);
  },

  set_auto_continue(ws, msg) {
    autoContinue.setEnabled(msg.enabled, ws.viewSessionId);
  },

  cancel_auto_continue(ws) {
    autoContinue.cancel('user', ws.viewSessionId);
  },

  // Whether this tab is on screen right now. The push is suppressed while any
  // tab is — a dropped or hidden socket is exactly the phone-in-pocket case.
  presence(ws, msg) {
    ws.visible = !!msg.visible;
  },

  set_notify(_ws, msg) {
    notifier.setSettings(msg);
    broadcast({ type: 'notify_state', ...notifier.notifySettings });
  },

  async test_notify(ws) {
    send(ws, { type: 'notify_test', ...(await notifier.sendTest()) });
  },
};

export function attach(wss) {
  // A run started or ended, a chat began or stopped waiting on an answer: the
  // list every tab shows changes with it.
  onSessionsChanged(broadcastSessions);

  wss.on('connection', (ws) => {
    connections.add(ws);
    // A new tab opens on the chat last looked at anywhere; after that it is its
    // own to move.
    ws.viewSessionId = runtime.lastViewedSessionId;

    greet(ws);
    // Building the search index from cold takes ~3 s on a Pi for 60 MB of
    // chats. Start it now, so it's ready before anyone opens the panel to search.
    warmSearch();

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const handler = handlers[msg.type];
      if (!handler) return;
      const failed = (e) => log('ERROR', `handling ${msg.type} failed: ${e?.message || e}`);
      try {
        // An async handler's failure is a rejected promise, which the try
        // cannot see — and an unhandled rejection ends the process.
        const r = handler(ws, msg);
        if (r && typeof r.catch === 'function') r.catch(failed);
      } catch (e) {
        failed(e);
      }
    });

    ws.on('close', () => {
      connections.delete(ws);
      // The chat's run is deliberately NOT aborted: it keeps running and
      // persisting, so the chat is complete when the user navigates back.
      // Pending permission prompts and questions are NOT cleared here either —
      // neither is tied to a connection. A phone backgrounding its browser
      // drops the socket routinely, and auto-denying (or auto-answering) on
      // that used to read as the request silently vanishing while the user was
      // away. Both belong to the run, not the socket that happened to be open
      // when they were raised: any tab may still answer, including one that
      // connects later (see greet()'s replay, and dialogs.js / permissions.js).
      // The run itself owns the wait via the tool call's own abort signal, so
      // Stop, a new prompt, or a session switch already end it correctly.
    });
  });
}
