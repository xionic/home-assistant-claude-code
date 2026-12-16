/*
 * Making rendered markdown safe to put in the page.
 *
 * Claude's replies routinely repeat text it read — a log line, an entity name a
 * device chose, a web page, a file — and markdown passes raw HTML straight
 * through. This page is served through ingress, same-origin with Home
 * Assistant's own frontend, so a script that ran here could reach the parent
 * page and the signed-in user's HA session. Two layers stop that:
 *
 *   1. `escapeHtml` — links.js tells marked to print raw HTML *as text*. Claude
 *      writing "add a <ha-card> element" then shows exactly that, rather than
 *      an invisible unknown element (or a live <img onerror>).
 *   2. `sanitizeTree` — whatever marked produced is then walked against an
 *      allow-list of the elements and attributes markdown itself generates, and
 *      every link/image URL must be http(s), mailto or relative. This catches
 *      what layer 1 cannot: `[x](javascript:…)` is markdown, not HTML.
 *
 * `isSafeUrl` and `escapeHtml` are pure, so they are unit-tested from node.
 */

export function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/**
 * A URL that may go in an href or src: http(s), mailto (links only), or one
 * with no scheme at all (relative, absolute-path, fragment). Control characters
 * and whitespace are stripped first, as browsers do — `java\tscript:` is
 * `javascript:` to a browser.
 */
export function isSafeUrl(url, { allowMailto = true } = {}) {
  // eslint-disable-next-line no-control-regex
  const u = String(url ?? '').replace(/[\u0000- \u007f-\u009f]/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(u);
  if (!scheme) return true;
  const s = scheme[1].toLowerCase();
  return s === 'http' || s === 'https' || (allowMailto && s === 'mailto');
}

// Element → the attributes it may keep. Exactly what marked emits for GFM.
const ALLOWED = {
  P: [], BR: [], HR: [], H1: [], H2: [], H3: [], H4: [], H5: [], H6: [],
  STRONG: [], EM: [], DEL: [], CODE: ['class'], PRE: [], BLOCKQUOTE: [],
  OL: ['start'], UL: [], LI: [], A: ['href', 'title'], IMG: ['src', 'alt', 'title'],
  TABLE: [], THEAD: [], TBODY: [], TR: [], TH: ['align'], TD: ['align'],
  INPUT: ['type', 'checked', 'disabled'],
};
// Dropped with everything inside; anything else unknown is unwrapped (its text kept).
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT',
  'FRAME', 'FRAMESET', 'LINK', 'META', 'BASE', 'FORM', 'TEXTAREA', 'SELECT', 'BUTTON', 'SVG', 'MATH']);

/** Remove from `root` every element and attribute markdown would not have produced. */
export function sanitizeTree(root) {
  const els = [...root.querySelectorAll('*')];
  for (const el of els) {
    if (!root.contains(el)) continue;   // went with an ancestor that was dropped
    const tag = el.tagName.toUpperCase();
    if (DROP.has(tag)) { el.remove(); continue; }
    const keep = ALLOWED[tag];
    if (!keep) { el.replaceWith(...el.childNodes); continue; }
    for (const attr of [...el.attributes]) {
      if (!keep.includes(attr.name.toLowerCase())) el.removeAttribute(attr.name);
    }
    if (tag === 'A' && el.hasAttribute('href') && !isSafeUrl(el.getAttribute('href'))) el.removeAttribute('href');
    if (tag === 'IMG' && !isSafeUrl(el.getAttribute('src'), { allowMailto: false })) el.removeAttribute('src');
    if (tag === 'INPUT' && el.getAttribute('type') !== 'checkbox') el.remove();
    else if (tag === 'INPUT') el.setAttribute('disabled', '');
  }
  return root;
}
