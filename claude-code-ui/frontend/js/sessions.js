/*
 * The sessions panel — past conversations, read from Claude Code's own store.
 */
import { S } from './state.js';
import { sessionsBtn, sessionsListEl, sessionsPanel } from './dom.js';
import { confirmAction } from './confirm.js';

// ── Sessions ─────────────────────────────────────────────────────────────────
export function relTime(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

export function renderSessions() {
  sessionsListEl.innerHTML = '';
  if (!S.sessions.length) {
    const empty = document.createElement('div');
    empty.className = 'sessions-empty';
    empty.textContent = 'No saved sessions yet.';
    sessionsListEl.appendChild(empty);
    return;
  }
  for (const s of S.sessions) {
    const item = document.createElement('div');
    item.className = 'session-item' + (s.id === S.viewSessionId ? ' active' : '');

    const main = document.createElement('div');
    main.className = 'session-main';
    const title = document.createElement('div');
    title.className = 'session-title';
    title.textContent = s.title;
    const time = document.createElement('div');
    time.className = 'session-time';
    time.textContent = relTime(s.updatedAt);
    main.append(title, time);

    // A chat keeps working while you look at another; say which are.
    const state = s.waiting ? 'waiting' : s.running ? (s.background ? 'background' : 'running') : null;
    if (state) {
      const badge = document.createElement('span');
      badge.className = `session-state ${state}`;
      badge.textContent = { waiting: 'needs you', background: 'finishing up', running: 'working' }[state];
      badge.title = { waiting: 'Waiting for your answer', background: 'Waiting on a background task', running: 'Claude is working on this chat' }[state];
      item.classList.add('is-' + state);
      main.append(badge);
    }

    const del = document.createElement('button');
    del.className = 'session-del';
    del.textContent = '✕';
    del.title = 'Delete session';
    del.onclick = async (e) => {
      e.stopPropagation();
      const ok = await confirmAction({
        title: 'Delete this conversation?',
        body: 'It will be removed from the store permanently. This cannot be undone.',
        confirm: 'Delete',
        cancel: 'Keep it',
      });
      if (!ok) return;
      if (S.ws && S.isConnected) S.ws.send(JSON.stringify({ type: 'session_delete', id: s.id }));
    };

    item.onclick = () => {
      if (s.id === S.viewSessionId) return closeSessions();
      // Nothing is stopped: the chat this tab is leaving carries on in the
      // background, and shows as working in this list.
      if (S.ws && S.isConnected) {
        S.ws.send(JSON.stringify({ type: 'session_switch', id: s.id }));
      }
      closeSessions();
    };

    item.append(main, del);
    sessionsListEl.appendChild(item);
  }
}

/** A dot on the Sessions button when a chat other than this one is working or
 *  waiting on you — the cue that something is going on out of sight. */
export function updateSessionsBadge() {
  const others = S.sessions.filter((s) => s.id !== S.viewSessionId);
  sessionsBtn.classList.toggle('others-waiting', others.some((s) => s.waiting));
  sessionsBtn.classList.toggle('others-busy', !others.some((s) => s.waiting) && others.some((s) => s.running));
}

export function openSessions() {
  if (S.ws && S.isConnected) S.ws.send(JSON.stringify({ type: 'sessions_list' }));
  renderSessions();
  sessionsPanel.classList.remove('hidden');
  sessionsBtn.classList.add('active');
}
export function closeSessions() {
  sessionsPanel.classList.add('hidden');
  sessionsBtn.classList.remove('active');
}
