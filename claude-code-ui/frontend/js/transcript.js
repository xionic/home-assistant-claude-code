/*
 * Building the transcript: user bubbles, assistant text, tool calls and their
 * results, and rebuilding the whole thing from stored history on reconnect.
 */
import { S } from './state.js';
import { clearScreen } from './commands.js';
import { messagesEl } from './dom.js';

// Where the append* functions put what they build: the transcript itself, or —
// while an earlier stretch of a long chat is being rendered to go on top of
// what's already there — a detached fragment (see loadEarlier()).
let target = messagesEl;
import { addCopyButton, renderMarkdown } from './links.js';
import { scrollBottom } from './scroll.js';

// ── Message rendering ──────────────────────────────────────────────────────

// Compact HH:MM timestamp shown on each message. `ts` (epoch ms) comes from the
// stored transcript on reload; live messages pass nothing and get stamped now.
// Tool call elements by id, so a result can be attached to the call it came
// from — a tool_result event carries only the id.
export const toolCallEls = new Map();

// One formatter, not toLocaleTimeString() per message: that builds a fresh
// formatter every call, which profiled at ~10% of rebuilding a long chat.
const timeFmt = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });
export function fmtTime(ms) {
  return timeFmt.format(ms ? new Date(ms) : new Date());
}
export function addTime(bubble, ts) {
  const t = document.createElement('span');
  t.className = 'msg-time';
  t.textContent = fmtTime(ts);
  t.title = (ts ? new Date(ts) : new Date()).toLocaleString();
  bubble.appendChild(t);
}

export function appendUserBubble(text, ts, atts) {
  S.lastAssistantBubble = null;
  endToolGroup();
  const div = mkBubble('user');
  const content = div.querySelector('.bubble-content');
  // Attachment thumbnails/chips above the text: data URLs on a live send,
  // `uploads/…` URLs from a reloaded transcript or another tab.
  if (atts && atts.length) {
    const wrap = document.createElement('div');
    wrap.className = 'bubble-attachments';
    for (const a of atts) {
      const chip = (note = '') => {
        const c = document.createElement('span');
        c.className = 'bubble-attach-file'; c.textContent = '📎 ' + a.name + note;
        return c;
      };
      const src = a.dataUrl || a.url;
      if (a.isImage && src) {
        const img = document.createElement('img');
        img.className = 'bubble-attach-img'; img.src = src; img.alt = a.name;
        // Uploads are pruned after a week: an old chat names the file instead.
        img.addEventListener('error', () => img.replaceWith(chip(' (no longer available)')), { once: true });
        wrap.appendChild(img);
      } else {
        wrap.appendChild(chip());
      }
    }
    content.appendChild(wrap);
  }
  if (text) {
    const t = document.createElement('div');
    t.textContent = text;
    content.appendChild(t);
  }
  addTime(div, ts);
  target.appendChild(div);
  scrollBottom();
  return div;
}

export function appendAssistantText(text, ts) {
  if (!S.lastAssistantBubble) {
    endToolGroup();
    S.lastAssistantBubble = mkBubble('assistant');
    addTime(S.lastAssistantBubble, ts);
    target.appendChild(S.lastAssistantBubble);
  }
  const content = S.lastAssistantBubble.querySelector('.bubble-content');
  content._rawMd = (content._rawMd || '') + text;
  renderMarkdown(content, content._rawMd);
  scrollBottom();
}

export function appendToolUse(id, name, input) {
  const el = document.createElement('div');
  el.className = 'tool-call';

  const header = document.createElement('div');
  header.className = 'tool-call-header';

  const icon = document.createElement('span');
  icon.className = 'tool-icon';
  icon.textContent = '⚙';

  const nameEl = document.createElement('span');
  nameEl.className = 'tool-call-name';
  nameEl.textContent = name;

  const summaryEl = document.createElement('span');
  summaryEl.className = 'tool-call-summary';
  summaryEl.textContent = getInputSummary(name, input);

  const statusEl = document.createElement('span');
  statusEl.className = 'tool-call-status status-running';

  const chevron = document.createElement('span');
  chevron.className = 'tool-call-chevron';
  chevron.textContent = '▾';

  header.append(icon, nameEl, summaryEl, statusEl, chevron);

  const body = document.createElement('div');
  body.className = 'tool-call-body';
  body.appendChild(renderToolInput(name, input));

  el.append(header, body);
  header.onclick = () => el.classList.toggle('expanded');

  const group = ensureToolGroup();
  const st = group._st;
  st.count++;
  st.running.add(el);
  if (st.names[st.names.length - 1] !== name) st.names.push(name);
  group.querySelector('.tool-group-body').appendChild(el);
  refreshToolGroup(group);

  scrollBottom();

  toolCallEls.set(id, el);
}

// A tool call's input, rendered as something readable where the shape is known.
// A question is the case that matters most: {questions:[…]} as raw JSON is
// unreadable, and it's the one tool call whose input is addressed to a person.
export function renderToolInput(name, input) {
  if (name === 'AskUserQuestion' && Array.isArray(input && input.questions)) {
    const wrap = document.createElement('div');
    wrap.className = 'tool-call-questions';
    for (const q of input.questions) {
      const h = document.createElement('div');
      h.className = 'tool-call-q';
      h.textContent = q.question || q.header || '';
      wrap.appendChild(h);
      if (Array.isArray(q.options) && q.options.length) {
        const ul = document.createElement('ul');
        ul.className = 'tool-call-q-opts';
        for (const o of q.options) {
          const li = document.createElement('li');
          li.textContent = (o && o.label) || String(o);
          ul.appendChild(li);
        }
        wrap.appendChild(ul);
      }
    }
    return wrap;
  }
  const pre = document.createElement('pre');
  pre.className = 'tool-call-input';
  const raw = JSON.stringify(input || {}, null, 2);
  pre.textContent = raw.length > 600 ? raw.slice(0, 600) + '\n…' : raw;
  addCopyButton(pre);
  return pre;
}

// ── Runs of tool calls ───────────────────────────────────────────────────────
// A turn is often twenty Reads and Bashes in a row, which buries the prose on
// either side of it. Adjacent calls collapse into a single row — and they do it
// *as they arrive*, not once the turn ends: a run only folded away at the end
// meant watching the transcript unfurl into a wall of tool calls first, which is
// exactly the mess the folding exists to prevent.
//
// Nothing is hidden that you were actually watching: the folded header names the
// call that's running right now, and afterwards which tools ran and whether any
// failed. Clicking it opens the run — and once you've done that, later calls
// joining the run must not fold it back up under you (`_touched`).
export function ensureToolGroup() {
  if (S.currentToolGroup) return S.currentToolGroup;
  const group = document.createElement('div');
  group.className = 'tool-group';
  group._st = { count: 0, failed: 0, running: new Set(), names: [], touched: false };

  const gh = document.createElement('div');
  gh.className = 'tool-group-header hidden';
  gh.innerHTML =
    '<span class="tool-group-icon">⚙</span>' +
    '<span class="tool-group-count"></span>' +
    '<span class="tool-group-summary"></span>' +
    '<span class="tool-group-chevron">▾</span>';
  gh.onclick = () => {
    group._st.touched = true;
    group.classList.toggle('collapsed');
  };

  const body = document.createElement('div');
  body.className = 'tool-group-body';

  group.append(gh, body);
  target.appendChild(group);
  S.currentToolGroup = group;
  return group;
}

// What a folded run says about itself: while something is running, the call
// still going; once it's done, which tools ran. Consecutive repeats collapse to
// one entry — six Reads in a row reads "Read", not "Read · Read · Read · …".
export function groupSummary(st) {
  const running = [...st.running].pop();
  if (running) {
    const name = (running.querySelector('.tool-call-name') || {}).textContent || '';
    const arg = (running.querySelector('.tool-call-summary') || {}).textContent || '';
    return arg ? `${name} ${arg}` : name;
  }
  return st.names.length > 6
    ? `${st.names.slice(0, 6).join(' · ')} +${st.names.length - 6}`
    : st.names.join(' · ');
}

export function refreshToolGroup(group) {
  const st = group && group._st;
  if (!st) return;
  const gh = group.querySelector('.tool-group-header');

  // One call speaks for itself; the group only takes over once there's a run.
  gh.classList.toggle('hidden', st.count < 2);
  if (st.count < 2) group.classList.remove('collapsed');
  else if (!st.touched) group.classList.add('collapsed');

  gh.querySelector('.tool-group-count').textContent =
    `${st.count} tool call${st.count !== 1 ? 's' : ''}${st.failed ? ` · ${st.failed} failed` : ''}`;
  gh.querySelector('.tool-group-summary').textContent = groupSummary(st);
  gh.classList.toggle('has-error', st.failed > 0);
  group.classList.toggle('running', st.running.size > 0);
}

export function endToolGroup() {
  if (!S.currentToolGroup) return;
  refreshToolGroup(S.currentToolGroup);
  S.currentToolGroup = null;
}

// `answered` marks an AskUserQuestion result: it comes back as an error (the
// answer rides on a denial — see the server's formatQuestionDenial) but is a
// perfectly ordinary reply, so it must not be rendered in red.
export function appendToolResult(id, output, isError, answered) {
  const el = toolCallEls.get(id);
  toolCallEls.delete(id);

  const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
  const truncated = text.length > 800 ? text.slice(0, 800) + '\n…' : text;

  if (el) {
    const statusEl = el.querySelector('.tool-call-status');
    statusEl.className = 'tool-call-status ' + (isError ? 'status-error' : 'status-done');

    const body = el.querySelector('.tool-call-body');
    if (answered) {
      const label = document.createElement('div');
      label.className = 'tool-call-answer-label';
      label.textContent = 'Answer';
      body.appendChild(label);
    }
    const resultEl = document.createElement('pre');
    resultEl.className = 'tool-call-result' + (isError ? ' result-error' : '');
    resultEl.textContent = truncated;
    body.appendChild(resultEl);
    addCopyButton(resultEl);

    // The run's header reports what happened while it's folded away, so it has
    // to hear about the call finishing (and failing) too.
    const group = el.closest('.tool-group');
    const st = group && group._st;
    if (st) {
      st.running.delete(el);
      if (isError) st.failed++;
      refreshToolGroup(group);
    }
  } else {
    const div = document.createElement('div');
    div.className = 'tool-result' + (isError ? ' tool-result-error' : '');
    const pre = document.createElement('pre');
    pre.textContent = truncated;
    div.appendChild(pre);
    addCopyButton(pre);
    target.appendChild(div);
    scrollBottom();
  }
}

// The one-line gist of a call, shown beside the tool name on the collapsed row.
// Named tools get the argument that actually identifies the call; anything else
// falls back to the first string in the input.
export function getInputSummary(name, input) {
  if (!input || typeof input !== 'object') return '';
  const clip = (s) => (s && s.length > 52 ? s.slice(0, 52) + '…' : s || '');
  switch (name) {
    case 'Bash': return clip(input.command);
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return clip(input.file_path || input.path);
    case 'Glob': return clip(input.pattern);
    case 'Grep': return clip(`${input.pattern || ''}${input.path ? ` in ${input.path}` : ''}`);
    case 'WebFetch': return clip(input.url);
    case 'WebSearch': return clip(input.query);
    case 'Task': case 'Agent': return clip(input.description || (input.prompt || '').slice(0, 80));
    case 'TodoWrite': return `${(input.todos || []).length} items`;
    // {questions:[…]} has no top-level string, so the fallback would find
    // nothing and the row would read as a bare "AskUserQuestion".
    case 'AskUserQuestion': {
      const q = (input.questions || [])[0] || {};
      return clip(q.question || q.header);
    }
    default: {
      const entries = Object.entries(input);
      if (!entries.length) return '';
      const [, val] = entries[0];
      const head = clip(typeof val === 'string' ? val : JSON.stringify(val));
      return entries.length > 1 ? `${head}  +${entries.length - 1}` : head;
    }
  }
}

export function appendResultLine({ success, turns }) {
  endToolGroup();
  const div = document.createElement('div');
  div.className = 'result-line';
  const parts = [success ? 'Done' : 'Finished with errors'];
  if (turns != null) parts.push(`${turns} turn${turns !== 1 ? 's' : ''}`);
  div.textContent = parts.join(' · ');
  target.appendChild(div);
  scrollBottom();
}

export function appendCompactedDivider({ trigger, preTokens, postTokens }) {
  endToolGroup();
  S.lastAssistantBubble = null;
  const div = document.createElement('div');
  div.className = 'compacted-divider';
  let label = trigger === 'auto' ? 'Context auto-compacted' : 'Context compacted';
  if (preTokens && postTokens) label += ` — ${fmtTokens(preTokens)} → ${fmtTokens(postTokens)} tokens`;
  div.textContent = '⟳ ' + label;
  target.appendChild(div);
  scrollBottom();
}

export function appendErrorBubble(message) {
  endToolGroup();
  const div = document.createElement('div');
  div.className = 'error-bubble';
  div.textContent = message;
  target.appendChild(div);
  scrollBottom();
}

// A neutral, centered status line in the transcript (e.g. an auto-continue note).
export function appendInfoLine(text) {
  endToolGroup();
  S.lastAssistantBubble = null;
  const div = document.createElement('div');
  div.className = 'result-line';
  div.textContent = text;
  target.appendChild(div);
  scrollBottom();
}

export function appendInfoBubble(text) {
  S.lastAssistantBubble = null;
  endToolGroup();
  const div = mkBubble('assistant');
  const content = div.querySelector('.bubble-content');
  content._rawMd = text;
  renderMarkdown(content, text);
  target.appendChild(div);
  scrollBottom();
}

// A background task (a subagent, a backgrounded shell command) finishing up
// after the model's own reply already ended. The server has already stripped
// this down to {status, summary} — see sessions.js's parseTaskNotification —
// so what lands here is never the harness's raw <task-notification> XML.
export function appendTaskNotice({ status, summary }) {
  endToolGroup();
  S.lastAssistantBubble = null;
  const div = document.createElement('div');
  // Matches the other metadata pills (appendResultLine, appendInfoLine): no
  // per-message timestamp — the pill itself is the "when", right where it
  // happened in the transcript.
  div.className = 'result-line task-notice';
  const verb = status === 'failed' ? 'failed' : status === 'stopped' ? 'stopped' : 'finished';
  div.textContent = `Background agent ${verb}: ${summary}`;
  target.appendChild(div);
  scrollBottom();
}

// A report a background subagent delivered through SubagentHandback — model
// output, not the user's own words (see sessions.js: origin.kind === 'peer').
// Collapsible, like a folded tool-call group, so a long report doesn't push
// the reply that actually matters off screen.
export function appendAgentReport({ from, text, ts }) {
  endToolGroup();
  S.lastAssistantBubble = null;
  const details = document.createElement('details');
  details.className = 'agent-report';
  const summary = document.createElement('summary');
  summary.textContent = `Report from ${from || 'background agent'}`;
  addTime(summary, ts);
  // mkBubble('assistant'), not a bare div — the markdown typography (headings,
  // lists, code blocks) is scoped to .bubble-assistant .bubble-content in CSS.
  const bubble = mkBubble('assistant');
  const content = bubble.querySelector('.bubble-content');
  content._rawMd = text;
  renderMarkdown(content, text);
  details.append(summary, bubble);
  target.appendChild(details);
  scrollBottom();
}

// ── History ─────────────────────────────────────────────────────────────────
// A long chat is hundreds of turns, and building (then laying out) every one of
// them is what made opening it lag — measured on a real 800-item chat, the
// browser spent well over a second on it with a phone-class CPU. So only the
// tail is rendered at first; earlier turns are rendered a chunk at a time as
// the reader scrolls up towards them (or all at once for Find, which has to
// see everything). The full item list is kept here, so that costs no round trip.
const HISTORY_TAIL = 150;          // items rendered on open (rounded back to a prompt)
const HISTORY_CHUNK = 150;         // items added per step upwards
const LOAD_EARLIER_PX = 600;       // this close to the top starts the next step

let hist = { items: [], from: 0, sessionId: undefined };
let moreEl = null;                 // the "earlier messages" row at the top

// Where to start rendering so that at least `want` items show, moved back to
// the nearest prompt so a turn is never cut in half (a tool result would lose
// the call it belongs to, a reply the question it answers).
function startFor(items, end, want) {
  let i = Math.max(0, end - want);
  while (i > 0 && items[i].kind !== 'user') i--;
  return i;
}

// Coalesce adjacent assistant text first: appendAssistantText re-renders the
// whole bubble's markdown on every call, so a reply stored as many text blocks
// would otherwise be parsed over and over.
function renderItems(items) {
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    switch (it.kind) {
      case 'user':        appendUserBubble(it.text, it.ts, it.attachments); break;
      case 'text': {
        let text = it.text;
        while (items[k + 1]?.kind === 'text') text += items[++k].text;
        appendAssistantText(text, it.ts);
        break;
      }
      case 'tool_use':    S.lastAssistantBubble = null; appendToolUse(it.id, it.name, it.input); break;
      case 'tool_result': appendToolResult(it.id, it.output, it.isError, it.answered); break;
      case 'result':      S.lastAssistantBubble = null; appendResultLine(it); break;
      case 'error':       S.lastAssistantBubble = null; appendErrorBubble(it.message); break;
      case 'task_notice': appendTaskNotice(it); break;
      case 'agent_report': appendAgentReport(it); break;
    }
  }
  S.lastAssistantBubble = null;
  endToolGroup();   // finalise (and collapse) any trailing tool-call group
}

function countUsage(items) {
  for (const it of items) {
    if (it.kind === 'user') S.usage.messages++;
    else if (it.kind === 'result') {
      S.usage.turns        += it.turns       || 0;
      S.usage.cost         += it.cost        || 0;
      S.usage.inputTokens  += it.inputTokens  || 0;
      S.usage.outputTokens += it.outputTokens || 0;
      S.usage.cacheReadTokens  += it.cacheReadTokens  || 0;
      S.usage.cacheWriteTokens += it.cacheWriteTokens || 0;
    }
  }
}

function refreshMore() {
  if (!hist.from) { moreEl?.remove(); moreEl = null; return; }
  if (!moreEl) {
    moreEl = document.createElement('button');
    moreEl.type = 'button';
    moreEl.className = 'history-more';
    moreEl.onclick = () => loadEarlier();
  }
  const n = hist.items.slice(0, hist.from).filter((it) => it.kind === 'user').length;
  moreEl.textContent = `↑ ${n} earlier message${n !== 1 ? 's' : ''}`;
  if (messagesEl.firstChild !== moreEl) messagesEl.prepend(moreEl);
}

/**
 * Render the stretch of history just above what's on screen, and put it on
 * top without moving what the reader is looking at. `all` renders everything
 * that's left (Find).
 */
export function loadEarlier(all = false) {
  // No row on screen means nothing is left to load — or the screen was
  // cleared since (a new chat), and what's in `hist` belongs to another view.
  if (!hist.from || !moreEl?.isConnected) return;
  const end = hist.from;
  const from = all ? 0 : startFor(hist.items, end, HISTORY_CHUNK);

  // The append* functions carry state between calls (the open bubble, the
  // open tool group, calls awaiting results). Rendering an older stretch must
  // neither see nor disturb the live tail's.
  const saved = { bubble: S.lastAssistantBubble, group: S.currentToolGroup, calls: new Map(toolCallEls) };
  const frag = document.createDocumentFragment();
  S.lastAssistantBubble = null;
  S.currentToolGroup = null;
  toolCallEls.clear();
  target = frag;
  S.suppressAutoScroll = true;
  try {
    renderItems(hist.items.slice(from, end));
  } finally {
    target = messagesEl;
    S.suppressAutoScroll = false;
    S.lastAssistantBubble = saved.bubble;
    S.currentToolGroup = saved.group;
    toolCallEls.clear();
    for (const [k, v] of saved.calls) toolCallEls.set(k, v);
  }

  // Keep the reader's place by pinning the element that was first on screen
  // (what they were looking at, or near it) — measured, so it comes out right
  // whether or not the browser's own scroll anchoring has already compensated,
  // and with the "earlier" row itself appearing or going.
  const anchor = moreEl.nextElementSibling;
  const before = anchor?.getBoundingClientRect().top;
  moreEl.after(frag);
  hist.from = from;
  refreshMore();
  if (anchor) messagesEl.scrollTop += anchor.getBoundingClientRect().top - before;
}

/** Everything, for a search that must not miss the start of the chat. */
export function renderFullHistory() { loadEarlier(true); }

messagesEl.addEventListener('scroll', () => {
  if (hist.from && messagesEl.scrollTop < LOAD_EARLIER_PX && !S.suppressAutoScroll) loadEarlier();
}, { passive: true });

// Rebuild the chat from a persisted transcript (on connect / reconnect / switch).
// A reconnect replays the *whole* transcript, and clearScreen() empties the
// list — which resets scrollTop to 0 and re-pins S.stickToBottom. Left alone,
// every re-appended bubble then calls scrollBottom() and the view jumps back
// to the bottom while the user is reading. So: suppress the per-item
// auto-scroll, rebuild, then restore where they were in one silent move.
//
// The same chat again (a reconnect) keeps at least as much rendered as before:
// the transcript only grows at the end, so with the same items above the
// reader their old scrollTop still points at the same place.
export function renderHistory(items, sessionId) {
  const wasPinned = S.stickToBottom;
  const prevTop   = messagesEl.scrollTop;
  const same = sessionId !== undefined && sessionId === hist.sessionId;
  const from = Math.min(startFor(items, items.length, HISTORY_TAIL),
    same ? hist.from : Infinity);
  S.suppressAutoScroll = true;
  clearScreen();
  moreEl = null;
  hist = { items, from, sessionId };
  try {
    countUsage(items);
    renderItems(items.slice(from));
  } finally {
    S.suppressAutoScroll = false;
  }
  refreshMore();
  S.stickToBottom = same ? wasPinned : true;
  messagesEl.scrollTop = S.stickToBottom ? messagesEl.scrollHeight : prevTop;
}

export function mkBubble(role) {
  const div = document.createElement('div');
  div.className = `bubble bubble-${role}`;
  const content = document.createElement('div');
  content.className = 'bubble-content';
  div.appendChild(content);
  return div;
}
