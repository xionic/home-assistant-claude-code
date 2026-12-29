/*
 * Sessions, read from Claude Code's own on-disk store.
 *
 * Multi-session browsing is built on the canonical JSONL transcripts at
 * ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl — the same files the CLI
 * writes, so a session started here can be picked up there and vice versa. The
 * only thing this app keeps of its own is a pointer to the chat last viewed.
 */
import {
  existsSync, readFileSync, readdirSync, statSync, unlinkSync, openSync, readSync, closeSync,
} from 'fs';
import path from 'path';
import { STORE_DIR, ACTIVE_FILE } from './config.js';
import { runtime } from './state.js';
import { writeFileAtomic } from './atomic-write.js';
import { splitAttachmentNote } from './uploads.js';

/**
 * Whether `id` can name a chat: Claude Code's ids are UUIDs, and nothing that
 * reaches the store from a browser may carry a dot or a slash — `../x` would
 * otherwise read or delete `x.jsonl` anywhere on the volume.
 */
export function isSessionId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

export function sessionFile(id) {
  return path.join(STORE_DIR, `${id}.jsonl`);
}

export function loadActive() {
  try {
    if (existsSync(ACTIVE_FILE)) {
      runtime.lastViewedSessionId = JSON.parse(readFileSync(ACTIVE_FILE, 'utf8')).sessionId || null;
    }
  } catch (e) { console.warn('Could not load active session:', e.message); }
  // A pointer to a session that no longer exists would replay an empty chat for
  // ever, so drop it.
  if (runtime.lastViewedSessionId && !existsSync(sessionFile(runtime.lastViewedSessionId))) {
    runtime.lastViewedSessionId = null;
  }
}

export function saveActive() {
  try { writeFileAtomic(ACTIVE_FILE, JSON.stringify({ sessionId: runtime.lastViewedSessionId })); }
  catch (e) { console.warn('Could not save active session:', e.message); }
}

export function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === 'string' ? b : b.text || '')).join('');
  return JSON.stringify(content);
}

/**
 * Slash commands (e.g. /compact) are recorded in the transcript as user messages
 * wrapped in <command-name>…/<local-command-stdout>… tags. They are plumbing,
 * not conversation, so they are dropped from the rendered history.
 */
export function isCommandEcho(text) {
  return typeof text === 'string' &&
    (text.includes('<command-name>') || text.includes('<local-command-stdout>'));
}

/**
 * Any harness-authored envelope that can land as a `user`-role transcript line
 * without being a thing the human actually typed: a slash-command echo, a
 * stray task-notification (see below), or a system reminder. Generic beyond
 * isCommandEcho() because origin alone does not always distinguish these —
 * some CLI builds write a task-notification's body without stamping origin.
 */
export function isHarnessEcho(text) {
  return typeof text === 'string' &&
    (isCommandEcho(text) || text.includes('<task-notification>') || text.includes('<system-reminder>'));
}

/**
 * `origin.kind` values the SDK stamps on a `user`-role message that was never
 * typed by the human at the keyboard: a background task finishing
 * ('task-notification'), another of the user's own sessions sending a message
 * ('peer'), or anything else machine-originated. 'human' and an absent origin
 * (older transcripts, or this app's own synthesized turns) are the only kinds
 * rendered as an ordinary user bubble.
 */
const NON_HUMAN_ORIGIN_KINDS = new Set([
  'task-notification', 'peer', 'channel', 'coordinator', 'observer', 'auto-continuation', 'observer-activity',
]);

/**
 * Pull the handful of fields a task-notification's injected text carries, for
 * the cases (older CLI builds) where it arrives as plain content rather than a
 * stamped origin. Tolerant of tag order and missing fields — this is read-only
 * display, never something to act on.
 */
export function parseTaskNotification(text) {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return null;
  const field = (tag) => text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
  return {
    taskId: field('task-id') || null,
    status: field('status') || 'completed',
    summary: field('summary') || 'Background task finished',
  };
}

// The two messages formatQuestionDenial() can produce. Fixed strings, so
// matching them is safe — and only ever consulted for a tool_result whose
// tool_use isn't in `toolNames` (a transcript truncated above the call).
const QUESTION_ANSWER_RE = /^The user (answered your question\(s\):|closed the question dialog without answering\.)/;

/**
 * An AskUserQuestion is answered by *denying* the tool call with the answer as
 * the message, so it lands in the transcript as is_error:true on a perfectly
 * ordinary reply. That is a deliberate choice made for the model's benefit, not
 * a failure the reader should see in red.
 */
export function isQuestionAnswer(toolName, isError, text) {
  if (!isError) return false;
  if (toolName === 'AskUserQuestion') return true;
  return toolName === undefined && QUESTION_ANSWER_RE.test(text);
}

/** Cap a tool result so one chatty command cannot flood the transcript. */
export function truncateOutput(raw) {
  return raw.length > 4000 ? raw.slice(0, 4000) + '\n…[truncated]' : raw;
}

/**
 * Turn one stored JSONL line into render item(s), matching the live event
 * shapes. Each item carries `ts` (epoch ms) so the UI can show when a message
 * happened after a reload.
 *
 * `toolNames` is tool_use id → tool name, carried across the whole transcript by
 * parseSession: a tool_result line only ever carries the id.
 */
export function lineToItems(line, toolNames = new Map()) {
  const items = [];
  const msg = line.message;
  if (line.isMeta || line.isSidechain || line.isCompactSummary || !msg) return items;
  const ts = line.timestamp ? Date.parse(line.timestamp) || undefined : undefined;
  const push = (o) => items.push(ts ? { ...o, ts } : o);

  if (line.type === 'user') {
    const content = msg.content;
    const originKind = line.origin?.kind;

    // A task-notification is the harness telling the host a background task
    // finished — never something the human typed. It must never render as a
    // user bubble, live or after reloading history (see lineToItems tests).
    if (originKind === 'task-notification') {
      const text = typeof content === 'string' ? content : blockText(content);
      const n = parseTaskNotification(text) || {};
      push({ kind: 'task_notice', taskId: n.taskId || null, status: n.status || 'completed',
        summary: n.summary || 'Background task finished' });
      return items;
    }
    // A delivered SubagentHandback report: a peer session (here, a background
    // subagent) sending a message, with the harness envelope already stripped
    // into `body`. Shown as a labelled report, not as if the user said it.
    if (originKind === 'peer' && typeof line.origin.body === 'string') {
      push({ kind: 'agent_report', from: line.origin.name || line.origin.from || 'background agent',
        text: line.origin.body });
      return items;
    }
    // Any other non-human origin (channel, coordinator, observer, …): never a
    // user bubble, but not worth a dedicated rendering either.
    if (NON_HUMAN_ORIGIN_KINDS.has(originKind)) return items;

    // What the user typed, and the files they attached, as two things again
    // (the stored prompt carries the attachment note we wrote for Claude).
    const userItem = (raw) => {
      const { text, attachments } = splitAttachmentNote(raw);
      return attachments.length ? { kind: 'user', text, attachments } : { kind: 'user', text };
    };
    if (typeof content === 'string') {
      if (content.trim() && !isHarnessEcho(content)) push(userItem(content));
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (b.type === 'text' && b.text) {
          if (!isHarnessEcho(b.text)) push(userItem(b.text));
        } else if (b.type === 'tool_result') {
          const raw = blockText(b.content);
          const answered = isQuestionAnswer(toolNames.get(b.tool_use_id), !!b.is_error, raw);
          push({ kind: 'tool_result', id: b.tool_use_id, output: truncateOutput(raw),
            isError: !!b.is_error && !answered, answered });
        }
      }
    }
  } else if (line.type === 'assistant') {
    for (const b of (msg.content || [])) {
      if (b.type === 'text' && b.text) push({ kind: 'text', text: b.text });
      else if (b.type === 'tool_use') {
        toolNames.set(b.id, b.name);
        push({ kind: 'tool_use', id: b.id, name: b.name, input: b.input });
      }
    }
  }
  return items;
}

// A transcript is mostly lines that never render: on a long chat the CLI's own
// `api-request` bookkeeping alone was 17.7 MB of a 23 MB file (measured on a
// real one), and JSON.parse-ing it took most of a second on a Pi. Those lines
// begin `{"type":"<kind>"` while message lines lead with `parentUuid`, so a
// line whose leading type is anything but user/assistant is skipped unparsed.
// Anything not matching the prefix exactly is still parsed — this only ever
// skips, never guesses.
const SKIP_PREFIX_RE = /^\{"type":"(?!user"|assistant")/;
const TYPE_PREFIX = Buffer.from('{"type":"');
const KEEP_TYPES = [Buffer.from('user"'), Buffer.from('assistant"')];

/** The same test on raw bytes, so a skipped line is never even decoded. */
function skipLine(buf, start, end) {
  const p = TYPE_PREFIX.length;
  if (end - start < p || buf.compare(TYPE_PREFIX, 0, p, start, start + p) !== 0) return false;
  return !KEEP_TYPES.some((k) => end - start >= p + k.length && buf.compare(k, 0, k.length, start + p, start + p + k.length) === 0);
}

/**
 * Parsed transcripts, kept so reopening a chat — every switch, every reconnect —
 * reads only what the CLI has appended since. JSONL is append-only; a file that
 * shrank or was replaced is parsed from scratch. A handful of entries, least
 * recently used dropped first.
 */
const parseCache = new Map();   // id → { ino, size, offset, items, toolNames }
const PARSE_CACHE_MAX = 6;

/** Read [from, to) of a file as bytes. */
function readRange(file, from, to) {
  const buf = Buffer.allocUnsafe(Math.max(0, to - from));
  const fd = openSync(file, 'r');
  try {
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (!n) break;
      got += n;
    }
    return got < buf.length ? buf.subarray(0, got) : buf;
  } finally { closeSync(fd); }
}

/**
 * Hand every user/assistant line in [from, to) of a transcript to `onLine`,
 * parsed, skipping the bookkeeping unparsed. Returns how many bytes were
 * consumed: only up to the last newline, so a line the CLI is still writing is
 * left for next time rather than dropped as unparseable.
 */
export function scanMessageLines(file, from, to, onLine) {
  const buf = readRange(file, from, to);
  const end = buf.lastIndexOf(0x0a) + 1;
  for (let start = 0, nl; start < end; start = nl + 1) {
    nl = buf.indexOf(0x0a, start);
    if (nl - start < 2 || skipLine(buf, start, nl)) continue;
    let obj; try { obj = JSON.parse(buf.toString('utf8', start, nl)); } catch { continue; }
    onLine(obj);
  }
  return end;
}

export function parseSession(id) {
  const file = sessionFile(id);
  if (!id || !existsSync(file)) { parseCache.delete(id); return []; }
  let st;
  try { st = statSync(file); } catch { return []; }

  let entry = parseCache.get(id);
  if (!entry || entry.ino !== st.ino || st.size < entry.size) {
    entry = { ino: st.ino, size: 0, offset: 0, items: [], toolNames: new Map() };
  }
  if (st.size > entry.offset) {
    entry.offset += scanMessageLines(file, entry.offset, st.size,
      (obj) => entry.items.push(...lineToItems(obj, entry.toolNames)));
  }
  entry.size = st.size;
  parseCache.delete(id);
  parseCache.set(id, entry);
  while (parseCache.size > PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value);
  return entry.items.slice();
}

/**
 * The first thing the user typed, as the chat's title. Read from the head of
 * the file only — it is near the top, and the sessions list asks for every
 * chat's title each time it is sent, which used to mean reading every
 * transcript in full (0.8 s for 42 chats / 49 MB on a Pi). A found title never
 * changes, so it is cached until the file is replaced; "no title yet" is
 * cached against the file's size and re-read once it grows.
 */
const titleCache = new Map();   // id → { ino, size, title }
const TITLE_CHUNK = 64 * 1024;

function titleFromLine(ln) {
  if (!ln.trim() || SKIP_PREFIX_RE.test(ln)) return null;
  let obj; try { obj = JSON.parse(ln); } catch { return null; }
  if (obj.type !== 'user' || obj.isMeta || obj.isSidechain || obj.isCompactSummary) return null;
  // A task-notification, a delivered subagent report, or any other
  // non-human origin was never typed by the user and must not become the
  // title — same rule as lineToItems().
  if (NON_HUMAN_ORIGIN_KINDS.has(obj.origin?.kind)) return null;
  const c = obj.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((b) => b.type === 'text')?.text || '') : '';
  if (isHarnessEcho(text) || parseTaskNotification(text)) return null;
  const split = splitAttachmentNote(text || '');
  const t = (split.text || (split.attachments.length ? `📎 ${split.attachments.map((a) => a.name).join(', ')}` : ''))
    .replace(/\s+/g, ' ').trim();
  return t ? (t.length > 80 ? t.slice(0, 80) + '…' : t) : null;
}

/** For tests: forget cached titles. A file deleted and written again can get
 *  the same inode back, and then a longer one keeps the old file's title. */
export function resetTitleCache() { titleCache.clear(); }

export function sessionTitle(id) {
  const file = sessionFile(id);
  let st;
  try { st = statSync(file); } catch { titleCache.delete(id); return null; }
  const hit = titleCache.get(id);
  if (hit && hit.ino === st.ino && (hit.title ? st.size >= hit.size : st.size === hit.size)) return hit.title;

  let title = null;
  try {
    let pos = 0;
    let carry = Buffer.alloc(0);
    while (!title && pos < st.size) {
      const chunk = readRange(file, pos, Math.min(st.size, pos + TITLE_CHUNK));
      if (!chunk.length) break;
      pos += chunk.length;
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0, nl;
      while (!title && (nl = buf.indexOf(0x0a, start)) !== -1) {
        title = titleFromLine(buf.subarray(start, nl).toString('utf8'));
        start = nl + 1;
      }
      carry = buf.subarray(start);
    }
    if (!title && carry.length) title = titleFromLine(carry.toString('utf8'));
  } catch {}
  titleCache.set(id, { ino: st.ino, size: st.size, title });
  return title;
}

export function listSessions() {
  if (!existsSync(STORE_DIR)) return [];
  const out = [];
  for (const f of readdirSync(STORE_DIR)) {
    if (!f.endsWith('.jsonl')) continue;
    const id = f.slice(0, -6);
    let mtime = 0; try { mtime = statSync(path.join(STORE_DIR, f)).mtimeMs; } catch {}
    const title = sessionTitle(id);
    if (!title) continue;   // an empty shell the CLI left behind, not a conversation
    out.push({ id, title, updatedAt: mtime });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteSession(id) {
  if (!isSessionId(id)) return false;
  parseCache.delete(id);
  titleCache.delete(id);
  try { unlinkSync(sessionFile(id)); return true; }
  catch (e) { console.warn('Could not delete session:', e.message); return false; }
}
