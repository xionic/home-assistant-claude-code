# Models, limits and notifications

## The model picker

**The `<option>` list in `index.html` is a fallback. Do not "fix" a stale model list by
editing it.** After `system/init`, `run-query.js` asks the live query for
`supportedModels()`: the catalog behind Claude Code's own `/model`, filtered to the
account. It is cached (`runtime.cachedModels`), broadcast as `models` and replayed to
tabs that connect later, so the static list shows only before the first run after a start,
or if the CLI doesn't support the call.

- **Catalog `value`s are mostly aliases** (`sonnet`, `opus[1m]`, `default`), while the app
  stores what the user picked, which may be a full id. `resolvedModel` matches an id to its
  row. A stored id that matches nothing is *kept* and shown by name (`ensureModelOption`),
  never swapped for another model.
- **A row's `value` can differ between runs** (`claude-fable-5-1`, then
  `claude-fable-5-1[1m]`). It is forwarded as is; both work.

## Auto-Continue on Usage Limit

When a Claude subscription hits its **5-hour** limit mid-run, the SDK sends a
`rate_limit_event` with `status: 'rejected'`, `rateLimitType: 'five_hour'` and `resetsAt`.
With **Auto-continue on limit** on, the server resumes that chat 15 s after the reset.

- **Subscription only** (`isSubscriptionAuth()`): API-key errors carry no reset time.
- **5-hour only.** A weekly rejection is never scheduled, and shows as an ordinary error.
- **The server owns the state** (`/data/auto-continue.json`: `enabled`, `pending`, `offers`),
  because the resume has to fire with no browser open and survive a restart.
- **The resume** is a headless `runQuery` in the chat that hit the limit, with the same
  model, effort and mode. While that chat has a run, or the cap is full, it retries every
  30 s. A permission prompt it raises waits for someone to open the app.
- **What cancels it:** a prompt in that chat, deleting that chat, the banner's Cancel, or
  turning the toggle off. Switching or starting another chat doesn't.
- **If the resume is limited again**, it is rescheduled for the new reset time, up to 3
  attempts, then `auto_continue_gaveup`.
- **When nothing could be scheduled,** an offer records the limit and the chat shows a
  **Resume automatically** button, which sends `set_auto_continue`; the server then schedules
  *that* offer. It goes with a new prompt in the chat, or 30 minutes after the reset
  (`LIMIT_OFFER_GRACE_MS`).
- **`pending` and `offers` hold one record per chat**, and each resume has its own timer.
  The limit is the account's, so chats running side by side hit it together, and are due
  together: the retry is what queues the ones past the cap.

**After a rejection, trust `limitHit` and nothing else.** The query still emits a `result`
claiming `subtype: 'success'`, and then *throws* ("You've hit your session limit …"). So once
`limitHit` is set, the `catch` block must neither show an error nor mark the chat stale. It
once did, and the next prompt silently started a new, empty chat.

**Testing without a real limit:** `GET /diag/autocontinue?simulate=<seconds>`.

**Wire messages:** server → client `auto_continue_pending`, `_resuming`, `_cancelled`,
`_gaveup`, `_state`, `limit_notice` (the note in the transcript), `limit_offer`,
`limit_offer_cleared`; client → server `set_auto_continue`, `cancel_auto_continue`.

## Usage limits

The line above the message box (`5h 15% · week 19%`, amber from 75%, red from 90% or at a
limit) comes from data the app already gets: `rate_limit_info.unifiedWindows` on each turn's
`rate_limit_event` has both windows. **Nothing is polled and no undocumented endpoint is
called.** `usage-limits.js` folds it (`limitsFromInfo()`, which also takes the older
one-window shape), saves `/data/usage-limits.json` and broadcasts `usage_limits`, since it is
account-wide.

It is as fresh as the last reply. Once `resetsAt` has passed, the client shows `reset`
rather than an old percentage (`usage-format.js`). API-key accounts get no such events, so
the line never appears for them.

## Notifications

**The server delivers these, through Home Assistant**, because a phone that has backgrounded
the page has no socket and no running JS. `server/lib/notify.js` owns the settings
(`/data/notify.json`), the `notify.<service>` call and a matching
`claude_code_ui_attention` event.

| Kind | Raised when |
|---|---|
| `permission` | a permission prompt is raised |
| `question` | `askQuestion()` runs, in any mode |
| `reply` | `session_state_changed` reports `idle`. **Not `result`**, which can come several times |
| `stopped` | the run failed, or hit the 5-hour limit |

- The CLI sends `session_state_changed` only with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`,
  which `run-query.js` sets. Without those events, the end of the run stands in.
- **`shouldPush()`** decides, and is pure: a service is chosen, the kind is enabled, no tab is
  visible, and that kind hasn't fired in the last 10 s. Tabs report `presence` (visible and
  focused); a dropped socket counts as not watching. When the service refuses the call, the
  app log has a WARN.
- **The link in the notification is `/<slug>`.** The old `/hassio/ingress/<slug>` is a 404.
- It is cleared once **nothing** is waiting in any chat, question or permission prompt
  (`clearIfSettled()`). Clearing works only for `mobile_app_*` services.
- `frontend/js/notify.js` adds the title badge and an optional desktop `Notification`.
