/*
 * The connected browsers, and the ways to talk to them.
 *
 * A run belongs to the app, not to one tab — but a *chat* is shown by the tabs
 * that are viewing it. So events about a chat go to every tab viewing that
 * chat (`toSession`), and only genuinely global things (the model catalog,
 * sign-in state, settings) go to everyone (`broadcast`).
 */
export const connections = new Set();

export function send(ws, data) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(data)); } catch {}
  }
}

export function broadcast(msg) {
  for (const ws of connections) send(ws, msg);
}

/** Send to every tab currently viewing `sessionId`, optionally skipping one
 *  (the tab that sent the prompt and already rendered it). The message carries
 *  the id so a client mid-switch can drop an event for the chat it just left. */
export function toSession(sessionId, msg, except = null) {
  const tagged = { ...msg, sessionId };
  for (const ws of connections) {
    if (ws !== except && ws.viewSessionId === sessionId) send(ws, tagged);
  }
}
