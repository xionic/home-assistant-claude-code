/*
 * Searching every chat: what the user typed and what Claude replied, ranked,
 * with a snippet showing where it matched.
 *
 * The index holds only conversation text — tool calls, tool output and thinking
 * are left out, which is most of a transcript's bytes and almost none of what a
 * person remembers a chat by. Like parseSession(), each transcript is read once
 * and then only for what the CLI has appended since; a file that shrank or was
 * replaced is read from scratch, and a deleted one drops out.
 *
 * Matching is per word, every query word required: a word matches exactly, as
 * the start of a longer word ("autom" → "automation"), or within a typo or two
 * ("zigbe" → "zigbee"), in that order of weight. Words the user typed count for
 * more than words in Claude's replies, and the title (the first message) most.
 */
import { statSync } from 'fs';
import { sessionFile, scanMessageLines, lineToItems, listSessions, resetTitleCache } from './sessions.js';

const index = new Map();   // id → { ino, size, offset, toolNames, docs, words }
const vocab = new Map();   // word → how many chats contain it

const USER_WEIGHT = 3;
const TEXT_WEIGHT = 1;
const MAX_RESULTS = 30;
const SNIPPET_BEFORE = 40;
const SNIPPET_LEN = 160;

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Lower-cased words, split on anything that isn't a letter or digit — so
 *  `light.kitchen_main` is three words, and each is findable on its own. */
export function tokenize(text) {
  return (String(text).toLowerCase().match(WORD_RE) || []);
}

function addWords(entry, text, weight) {
  for (const w of tokenize(text)) {
    if (w.length < 2 && !/\d/.test(w)) continue;
    const had = entry.words.get(w);
    if (had === undefined) vocab.set(w, (vocab.get(w) || 0) + 1);
    entry.words.set(w, (had || 0) + weight);
  }
}

function dropEntry(id) {
  const entry = index.get(id);
  if (!entry) return;
  for (const w of entry.words.keys()) {
    const n = vocab.get(w) - 1;
    if (n > 0) vocab.set(w, n); else vocab.delete(w);
  }
  index.delete(id);
}

/** Bring one chat's entry up to date with its file. */
function refresh(id) {
  const file = sessionFile(id);
  let st;
  try { st = statSync(file); } catch { dropEntry(id); return; }
  let entry = index.get(id);
  if (entry && (entry.ino !== st.ino || st.size < entry.size)) { dropEntry(id); entry = null; }
  if (!entry) {
    entry = { ino: st.ino, size: 0, offset: 0, toolNames: new Map(), docs: [], words: new Map() };
    index.set(id, entry);
  }
  if (st.size > entry.offset) {
    entry.offset += scanMessageLines(file, entry.offset, st.size, (obj) => {
      for (const it of lineToItems(obj, entry.toolNames)) {
        if (it.kind !== 'user' && it.kind !== 'text') continue;
        const text = it.text.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        entry.docs.push({ user: it.kind === 'user', text, lower: text.toLowerCase() });
        addWords(entry, text, it.kind === 'user' ? USER_WEIGHT : TEXT_WEIGHT);
      }
    });
  }
  entry.size = st.size;
}

let pending = null;

/**
 * Bring the whole index up to date. Yields to the event loop between files, so
 * the first search after a restart — which reads every transcript — doesn't
 * stall a chat that is streaming meanwhile. Concurrent callers share one pass.
 */
export function ensureIndexed() {
  if (pending) return pending;
  pending = (async () => {
    const rows = listSessions();
    const live = new Set(rows.map((r) => r.id));
    for (const id of [...index.keys()]) if (!live.has(id)) dropEntry(id);
    for (const r of rows) {
      try { refresh(r.id); } catch {}
      await new Promise((resolve) => setImmediate(resolve));
    }
    return rows;
  })().finally(() => { pending = null; });
  return pending;
}

/** Edit distance, giving up (returning max + 1) once it can't be within `max`. */
export function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Every indexed word a query word stands for, with how much a hit on it is worth. */
function expand(term) {
  const out = new Map([[term, 1]]);
  const typos = term.length >= 8 ? 2 : term.length >= 4 ? 1 : 0;
  for (const w of vocab.keys()) {
    if (w === term) continue;
    if (w.startsWith(term)) out.set(w, 0.7);
    else if (typos && /\D/.test(term) && editDistance(term, w, typos) <= typos) out.set(w, 0.4);
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A slice of text around the first place any of `words` starts a word —
 *  never from the message that is the chat's title, which the list already
 *  shows, highlighted. A chat that matched only there gets no snippet. */
function snippetFor(entry, words, phrase, title) {
  const alts = [...words].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})`, 'u');
  const head = title.replace(/…$/, '');
  const docs = entry.docs.filter((d) => !(d.user && d.text.startsWith(head)));
  // The whole query as typed, then the user's own words, then Claude's.
  const pick = (phrase && docs.find((d) => d.lower.includes(phrase)))
    || docs.find((d) => d.user && re.test(d.lower))
    || docs.find((d) => re.test(d.lower));
  if (!pick) return '';
  const at = phrase && pick.lower.includes(phrase) ? pick.lower.indexOf(phrase) : pick.lower.search(re);
  let from = Math.max(0, at - SNIPPET_BEFORE);
  if (from > 0) { const sp = pick.text.indexOf(' ', from); if (sp !== -1 && sp < at) from = sp + 1; }
  const to = Math.min(pick.text.length, from + SNIPPET_LEN);
  return (from > 0 ? '…' : '') + pick.text.slice(from, to) + (to < pick.text.length ? '…' : '');
}

/**
 * Search every chat. Returns at most MAX_RESULTS rows, best first:
 * `{ id, snippet, words }`, where `words` are the indexed words that matched —
 * what the browser highlights, and what it opens find-in-chat on.
 */
export async function searchSessions(query) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return [];
  const rows = await ensureIndexed();
  const phrase = String(query).toLowerCase().replace(/\s+/g, ' ').trim();
  const expansions = terms.map(expand);
  const now = Date.now();

  const hits = [];
  for (const r of rows) {
    const entry = index.get(r.id);
    if (!entry) continue;
    const titleWords = new Set(tokenize(r.title));
    let score = 0;
    const matched = new Set();
    let all = true;
    for (const ex of expansions) {
      let s = 0, inTitle = 0;
      for (const [w, f] of ex) {
        const n = entry.words.get(w);
        if (!n) continue;
        s += n * f;
        matched.add(w);
        if (titleWords.has(w)) inTitle = Math.max(inTitle, f);
      }
      if (!s) { all = false; break; }
      // Diminishing returns: a chat that says a word fifty times isn't fifty
      // times the match, it's just about that thing.
      score += Math.log2(1 + s) + inTitle * 4;
    }
    if (!all) continue;
    if (terms.length > 1 && entry.docs.some((d) => d.lower.includes(phrase))) score += 3;
    // A gentle nudge towards recent chats, enough to break near-ties.
    score += 1 / (1 + (now - r.updatedAt) / (30 * 86400e3));
    hits.push({ id: r.id, score, matched, title: r.title });
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, MAX_RESULTS).map((h) => {
    const entry = index.get(h.id);
    return { id: h.id, snippet: snippetFor(entry, h.matched, terms.length > 1 ? phrase : null, h.title), words: [...h.matched] };
  });
}

/** For tests: forget everything. */
export function resetIndex() { index.clear(); vocab.clear(); resetTitleCache(); }
