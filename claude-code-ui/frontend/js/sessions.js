/*
 * The sessions panel — past conversations, read from Claude Code's own store.
 */
import { S } from './state.js';
import { sessionsBtn, sessionsListEl, sessionsPanel, sessionsSearch } from './dom.js';
import { confirmAction } from './confirm.js';
import { showFind } from './find.js';

// ── Search ───────────────────────────────────────────────────────────────────
// Typing filters the list by title at once, in the browser; a moment later the
// server's answer replaces it — every chat's text, ranked, with a snippet.
let query = '';
let searchSeq = 0;
let searchTimer = null;
let serverResults = null;   // { seq, q, results } for the query in the box, once it arrives
const SEARCH_DELAY_MS = 150;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const queryTerms = (q) => q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** `text` as nodes, with each place one of `words` starts a word marked. */
function highlighted(text, words) {
  const frag = document.createDocumentFragment();
  if (!words.length) { frag.append(text); return frag; }
  const alts = [...words].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})`, 'giu');
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (!m[0]) { re.lastIndex++; continue; }
    if (m.index > last) frag.append(text.slice(last, m.index));
    const mark = document.createElement('mark');
    mark.textContent = m[0];
    frag.append(mark);
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

/** What to look for once the chat opens: the whole query if the snippet shows
 *  it as typed, else the matched word the snippet shows, else any matched word. */
function findTermFor(r) {
  const snip = (r.snippet || '').toLowerCase();
  const q = query.toLowerCase();
  if (snip.includes(q)) return query;
  return r.words.find((w) => snip.includes(w)) || r.words[0] || query;
}

/** The rows to show for the query in the box, best first. */
function searchRows() {
  const byId = new Map(S.sessions.map((s) => [s.id, s]));
  if (serverResults && serverResults.q === query) {
    return serverResults.results.filter((r) => byId.has(r.id))
      .map((r) => ({ ...byId.get(r.id), snippet: r.snippet, words: r.words, findTerm: findTermFor(r) }));
  }
  // Until the server answers: every query word somewhere in the title.
  const terms = queryTerms(query);
  return S.sessions.filter((s) => { const t = s.title.toLowerCase(); return terms.every((w) => t.includes(w)); })
    .map((s) => ({ ...s, words: terms, findTerm: query }));
}

function sendSearch() {
  clearTimeout(searchTimer);
  searchTimer = null;
  if (!query || !S.ws || !S.isConnected) return;
  S.ws.send(JSON.stringify({ type: 'sessions_search', q: query, seq: searchSeq }));
}

/** The server's answer to a search; anything but the latest is stale. */
export function handleSearchResults(msg) {
  // Matched on `seq` alone: the server may normalise `q` (it caps it at 200
  // characters), so its echo is not always the box's text — comparing the two
  // left a long query on "Searching…" for ever. setQuery() bumps `seq`, so an
  // answer to anything but what is in the box now is still discarded.
  if (msg.seq !== searchSeq) return;
  serverResults = { seq: msg.seq, q: query, results: Array.isArray(msg.results) ? msg.results : [] };
  if (!sessionsPanel.classList.contains('hidden')) renderSessions();
}

function setQuery(q) {
  query = q.trim();
  searchSeq++;            // whatever is in flight answers a different query now
  serverResults = null;
  clearTimeout(searchTimer);
  searchTimer = query ? setTimeout(sendSearch, SEARCH_DELAY_MS) : null;
  renderSessions();
}

/** Open a chat — and, from a search, land on what was searched for. */
function openChat(s) {
  const term = query ? s.findTerm : null;
  if (s.id === S.viewSessionId) {
    closeSessions();
    if (term) showFind(term);
    return;
  }
  // Nothing is stopped: the chat this tab is leaving carries on in the
  // background, and shows as working in this list.
  if (S.ws && S.isConnected) {
    S.pendingFind = term;
    S.ws.send(JSON.stringify({ type: 'session_switch', id: s.id }));
  }
  closeSessions();
}

sessionsSearch.oninput = () => setQuery(sessionsSearch.value);
sessionsSearch.onkeydown = (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    if (sessionsSearch.value) { sessionsSearch.value = ''; setQuery(''); }
    else closeSessions();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    // Don't open whatever the title filter happened to put first while the
    // real answer is a keystroke behind it.
    if (searchTimer) sendSearch();
    if (query && !(serverResults && serverResults.q === query)) return;
    const first = query ? searchRows()[0] : null;
    if (first) openChat(first);
  }
};

// ── Sessions ─────────────────────────────────────────────────────────────────
export function relTime(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

function emptyNote(text) {
  const empty = document.createElement('div');
  empty.className = 'sessions-empty';
  empty.textContent = text;
  sessionsListEl.appendChild(empty);
}

export function renderSessions() {
  sessionsListEl.innerHTML = '';
  if (!S.sessions.length) return emptyNote('No saved sessions yet.');
  const searching = !!query;
  const rows = searching ? searchRows() : S.sessions;
  const answered = searching && serverResults && serverResults.q === query;
  if (searching && !rows.length) return emptyNote(answered ? 'No chats match.' : 'Searching…');
  for (const s of rows) {
    const item = document.createElement('div');
    item.className = 'session-item' + (s.id === S.viewSessionId ? ' active' : '');

    const main = document.createElement('div');
    main.className = 'session-main';
    const title = document.createElement('div');
    title.className = 'session-title';
    if (searching) title.append(highlighted(s.title, s.words)); else title.textContent = s.title;
    main.append(title);
    if (searching && s.snippet) {
      const snip = document.createElement('div');
      snip.className = 'session-snippet';
      snip.append(highlighted(s.snippet, s.words));
      main.append(snip);
    }
    const time = document.createElement('div');
    time.className = 'session-time';
    time.textContent = relTime(s.updatedAt);
    main.append(time);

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

    item.onclick = () => openChat(s);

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
  // Each opening starts from the whole list.
  sessionsSearch.value = '';
  query = '';
  searchSeq++;
  serverResults = null;
  renderSessions();
  sessionsPanel.classList.remove('hidden');
  sessionsBtn.classList.add('active');
  // Ready to type at a keyboard; on a touch screen, focusing would throw the
  // on-screen keyboard over the list you opened the panel to look at.
  if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) sessionsSearch.focus();
}
export function closeSessions() {
  sessionsPanel.classList.add('hidden');
  sessionsBtn.classList.remove('active');
}
