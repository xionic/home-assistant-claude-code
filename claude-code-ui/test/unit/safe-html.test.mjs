/*
 * The pure halves of frontend/js/safe-html.js. Claude repeats text it read, and
 * this page is same-origin with Home Assistant's frontend, so nothing in a
 * reply may become live HTML or a javascript: link. (The DOM half is exercised
 * in test/browser/interactions.test.mjs.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, isSafeUrl } from '../../frontend/js/safe-html.js';

test('escapeHtml leaves no markup behind', () => {
  assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
});

test('http(s), mailto and relative URLs are allowed', () => {
  for (const u of ['https://example.com', 'http://x', 'mailto:a@b', '/config/automation', '#top', 'foo/bar', '?q=1', '']) {
    assert.equal(isSafeUrl(u), true, u);
  }
});

test('script-capable schemes are refused, however they are disguised', () => {
  for (const u of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:x', 'java\tscript:x', 'java\nscript:x',
    '\u0000javascript:x', 'vbscript:x', 'data:text/html,<script>x</script>', 'blob:https://x/1', 'file:///etc/passwd']) {
    assert.equal(isSafeUrl(u), false, JSON.stringify(u));
  }
});

test('mailto is a link, not an image source', () => {
  assert.equal(isSafeUrl('mailto:a@b', { allowMailto: false }), false);
});
