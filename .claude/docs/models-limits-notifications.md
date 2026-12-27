# Models, limits and notifications

Moved word for word from `claude-code-ui/CLAUDE.md`, which keeps the short rules.

## The model picker

**The `<option>` list in `index.html` is a fallback, not the source of truth. Do
not "fix" a stale model list by editing it.** After `system/init`, `run-query.js`
asks the live query for `supportedModels()` — the catalog Claude Code's own
`/model` picker is built from, already filtered to what the logged-in account may
run — caches it on `runtime.cachedModels`, and broadcasts `models`. The client
rebuilds the dropdown from that. It is cached and replayed in the greeting
exactly like `cachedSlashCommands`, so a tab connecting later gets it without
waiting for a turn; the static options only ever show before the first run of a
boot.

The call is fire-and-forget and wrapped in try/catch: a CLI that doesn't
implement it leaves the static list in place rather than emptying the dropdown.

Two things about the live catalog that the shapes have to tolerate, both seen on
a real account:

- **Its `value`s are mostly aliases, not ids** — `sonnet`, `haiku`, `opus[1m]`,
  `default` — while this app has always stored full ids. Every row also carries
  `resolvedModel` (`sonnet` → `claude-sonnet-5`), which is what matches a stored
  id to its row; without it a stored `claude-sonnet-5` would look absent and be
  appended as a duplicate. A stored id that matches nothing is *kept* and shown
  by name (`ensureModelOption`), never silently swapped for another model.
- **A row's `value` can differ between runs** — the Fable row arrived as
  `claude-fable-5-1` on one turn and `claude-fable-5-1[1m]` on the next. The
  catalog is forwarded verbatim; both spellings run.

## Auto-Continue on Usage Limit

When a **claude.ai subscription** hits its **5-hour** usage limit mid-run, the SDK emits a `rate_limit_event` with `status: 'rejected'`, `rateLimitType: 'five_hour'`, and a `resetsAt` epoch. If the **Auto-continue on limit** Settings toggle is on, the server persists that and resumes the conversation automatically once the limit resets. (This is a genuine, first-class SDK signal — not log-scraping.)

- **Subscription-only.** Gated on `isSubscriptionAuth()` (`!ANTHROPIC_API_KEY && .credentials.json` present). API-key auth surfaces plain 429s with no reset time to schedule against, so the toggle is shown disabled. The `rate_limit_event` itself is only emitted for subscription users.
- **5-hour only.** `seven_day`/`overage` rejections are broadcast (`rate_limit`) and logged but never auto-resumed — waiting out a week unattended is not the intent.
- **State is server-owned**, persisted to `/data/auto-continue.json` as `{ enabled, pending }`. The toggle is *not* localStorage (the resume must fire with **no browser open**). `enabled` is the user toggle; `pending` is a scheduled resume `{ resetsAt, rateLimitType, model, effort, permissionMode, attempts }`.
- **Survives restarts.** On boot, `loadAutoContinue()` + a re-arm block reschedule a saved `pending` (fires ~immediately if `resetsAt` already elapsed during downtime). `setTimeout`'s ~24.8-day ceiling covers a 5-hour wait.
- **Loop safety.** `attempts` is capped at `AUTO_CONTINUE_MAX_ATTEMPTS` (3): if a resume is immediately re-limited it backs off and eventually gives up (`auto_continue_gaveup`).
- **The resume** is a headless `runQuery` (a fake `{ readyState: 3 }` socket) with a short "continue where you left off" prompt, reusing the interrupted run's model/effort/permission mode. If that run needs a **permission prompt**, it is broadcast to whatever's connected — and now **waits** even if nothing is, exactly like a question, rather than denying to end the run cleanly (see `pendingPermissions` under Interactive Tools above). An unattended resume can therefore sit waiting on an unanswered prompt until someone opens the app. The pending resume records the chat that hit the limit (`pending.sessionId`) and `fire()` resumes *that* chat whichever one is on screen (retrying in 30 s while it has a run or the cap is full). Only a prompt **in that chat**, or deleting it, supersedes it — switching or starting a new chat leaves it alone.
- **When it's off, the limit is still surfaced.** `autoContinue.offer` (persisted alongside `enabled`/`pending`) records a limit that stopped a run while nothing could be scheduled. The client shows the reset time and a **Resume automatically** button; pressing it just sends `set_auto_continue`, and the server schedules *that* offer rather than only affecting the next limit. An offer is tied to its chat (`offer.sessionId`) and shown only on tabs viewing it; it is dropped on a new prompt in that chat, when it is deleted, or once `resetsAt` is more than `LIMIT_OFFER_GRACE_MS` past (`liveLimitOffer()`).
- **Wire protocol:** server→client `auto_continue_pending` (banner + countdown), `auto_continue_resuming`, `auto_continue_cancelled`, `auto_continue_gaveup`, `auto_continue_state`, `limit_notice` (the in-transcript note at the point the run stopped), `limit_offer` / `limit_offer_cleared`, plus raw `rate_limit`; client→server `set_auto_continue`, `cancel_auto_continue`. Connect `config` carries `autoContinue` + `autoContinueSupported`, and replays `auto_continue_pending` or `limit_offer`.
- **Testing without a real limit:** `GET /diag/autocontinue?simulate=<seconds>` (debug option on) arms a resume that fires after N seconds against the active session, exercising the full schedule→resume path.
- **A rejection can still throw, and the throw lies.** Confirmed live: `rate_limit_event(status:'rejected')` fires (setting `limitHit`) — then the query still emits a `'result'` event claiming `subtype:'success'` (cost $0, 1 turn) — then the async generator *throws*, landing in the `catch` block with `err.message` like `"Claude Code returned an error result: You've hit your session limit · resets 1am (Europe/London)"`. None of that later noise is trustworthy: `limitHit`, set from the real `rate_limit_event`, is. So once `limitHit` is set for a run, the `'result'` handler no longer touches an `endedSuccessfully` flag (removed — a `'success'` subtype can't override a rejection that already happened), and the `catch` block skips both the generic `error` broadcast (the `finally` block's `limit_notice` already explains it) **and** the stale-resume-id drop (`resuming` branch) — that drop used to fire here every time, silently swapping `activeSessionId` to `null` so the *next* prompt started a brand-new session instead of resuming the interrupted one. Nothing was actually lost (the old transcript is still on disk, just no longer `activeSessionId`, findable in the session list), but it read as if the conversation had vanished.

## Usage limits

The line above the message box (`5h 15% · week 19%`, amber ≥75%, red ≥90% or
when a limit is hit; tap for reset times; `/usage` lists them too) comes from
data the app already receives: every turn's `rate_limit_event` carries
`rate_limit_info.unifiedWindows` with **both** windows —
`{ five_hour: { utilization, resetsAt, status }, seven_day: {…} }` — verified on
a real Pro account (SDK 0.3.330, 2026-12-01). Nothing is polled and no
undocumented endpoint is called. `usage-limits.js` folds it into
`runtime.usageLimits` (`limitsFromInfo()`, pure: also accepts the older
one-window shape), persists `/data/usage-limits.json`, broadcasts
`usage_limits` (account-wide, so not session-scoped), and the greeting replays
it. The figure is as fresh as the last turn; the client marks a window
`reset` once its `resetsAt` has passed rather than showing the stale
percentage (`frontend/js/usage-format.js`, pure, unit-tested). API-key accounts
get no such events, so the line never appears for them.

## Notifications

"Tell me when Claude needs me" is **server-delivered through Home Assistant**, not
a browser feature: a phone that has backgrounded the page drops the WebSocket and
suspends JS, so only the server (which outlives the socket) can reach it. The cues
are the SDK's own, not heuristics:

- **needs permission** — `canUseTool` being invoked (`permissions.js`);
- **asks a question** — `askQuestion()` (`dialogs.js`), which covers the
  `canUseTool` and auto-mode hook paths;
- **reply finished** — `system/session_state_changed` with `state: 'idle'`, the
  SDK's "authoritative turn-over signal". The CLI only emits it when
  `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, which `run-query.js` passes via
  `opts.env`. If a CLI never sends it, the run's genuine end (the `finally`) stands
  in. **Not** `result`: one run can emit several.

`server/lib/notify.js` owns settings (`/data/notify.json`, server-owned like
auto-continue), the pure `shouldPush()` rule (service chosen, kind enabled, no
visible tab, 10 s per-kind cooldown), the `notify.<service>` call (tag
`claude-code-ui`, `url`/`clickAction` = the ingress panel), a matching
`claude_code_ui_attention` bus event, and `clear_notification` once nothing is
pending. Tabs report `presence` (`visibilityState` + focus); a dropped socket
counts as not watching. `frontend/js/notify.js` adds the title badge / optional
`Notification` for desktop. Wire: `presence`, `set_notify`, `test_notify` →
`notify_state`, `notify_test`.
