/*
 * How the subscription's usage limits read above the message box. Pure (no DOM),
 * so it is unit-tested from node; usage-limits.js puts it on screen.
 *
 * `limits` is the server's usage_limits message: { fiveHour, sevenDay, at },
 * each window { utilization: 0..1, resetsAt: epoch seconds, status }.
 */
const WINDOWS = [['fiveHour', '5h', '5-hour limit'], ['sevenDay', 'week', 'Weekly limit']];

function resetLabel(resetsAtSec, now) {
  const d = new Date(resetsAtSec * 1000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay = d.toDateString() === new Date(now).toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** @returns {{ text: string, level: 'ok'|'warn'|'danger', details: string } | null} */
export function describeLimits(limits, now = Date.now()) {
  if (!limits || (!limits.fiveHour && !limits.sevenDay)) return null;
  const parts = [];
  const lines = [];
  let worst = 0;
  let rejected = false;
  for (const [key, short, long] of WINDOWS) {
    const w = limits[key];
    if (!w) continue;
    // A window whose reset time has passed has reset since this figure was
    // taken: showing the old percentage would overstate it.
    if (w.resetsAt && w.resetsAt * 1000 <= now) {
      parts.push(`${short} reset`);
      lines.push(`${long}: has reset since the last reply; the new figure comes with the next one`);
      continue;
    }
    const pct = Math.round(w.utilization * 100);
    worst = Math.max(worst, pct);
    if (w.status === 'rejected') rejected = true;
    parts.push(`${short} ${pct}%`);
    lines.push(`${long}: ${pct}% used` + (w.resetsAt ? `, resets ${resetLabel(w.resetsAt, now)}` : '') +
      (w.status === 'rejected' ? ' — limit reached' : ''));
  }
  if (!parts.length) return null;
  const level = rejected || worst >= 90 ? 'danger' : worst >= 75 ? 'warn' : 'ok';
  const asOf = limits.at ? new Date(limits.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  if (asOf) lines.push(`As of ${asOf} (updated after each reply)`);
  return { text: parts.join(' · '), level, details: lines.join('\n') };
}
