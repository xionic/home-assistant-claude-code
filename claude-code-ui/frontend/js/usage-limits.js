/*
 * The 5-hour / weekly usage line above the message box (left of the context
 * hint). Hidden until the server has figures — API-key accounts never do. Tap it
 * for the reset times, since a phone has no hover tooltip.
 */
import { S } from './state.js';
import { appendInfoBubble } from './transcript.js';
import { describeLimits } from './usage-format.js';

const el = document.getElementById('usage-limits');

export function updateUsageLimits() {
  const d = describeLimits(S.usageLimits);
  el.classList.remove('usage-warn', 'usage-danger');
  if (!d) { el.classList.add('hidden'); return; }
  el.textContent = d.text;
  el.title = d.details;
  if (d.level !== 'ok') el.classList.add(`usage-${d.level}`);
  el.classList.remove('hidden');
}

el.addEventListener('click', () => {
  const d = describeLimits(S.usageLimits);
  if (d) appendInfoBubble(d.details);
});

// A window can reset while the page sits open; re-read the clock now and then.
setInterval(updateUsageLimits, 60_000);
