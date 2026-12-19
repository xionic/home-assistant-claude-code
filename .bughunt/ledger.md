# Bug hunt ledger

## Open

## Closed

### BH-008 — Switching a running chat to Plan approves every tool without asking (high)
- **Found:** 2026-12-16, hunt (whole app, second pass)
- **What:** Ask run, pick Plan mid-run (or a follow-up joins with Plan selected): the next Bash/Write runs with no card.
- **Cause:** `claude-code-ui/server/lib/permissions.js:300-302` auto-allows all but ExitPlanMode in plan, trusting the SDK's read-only restriction, which only exists when the run *started* in plan (`run-query.js:166`); a live switch never calls `q.setPermissionMode()`.
- **Suggested fix:** `setPermissionMode` on the live query, or only auto-allow when the run started in plan.
- **Repro:** `journeys/plan-switch-still-asks.journey.mjs`
- **Closed:** 2026-12-19 — fixed in 4777026; journey passes

### BH-009 — An error in a later turn moves the next message to a new chat (high)
- **Found:** 2026-12-16, hunt (whole app, second pass)
- **What:** any non-auth, non-limit error while resuming marks the chat stale; the next prompt silently starts a new chat with no context, on the same screen.
- **Cause:** `claude-code-ui/server/lib/run-query.js:519-523`; client swaps id silently at `frontend/js/connection.js:94`.
- **Suggested fix:** only mark stale if the run failed before producing anything / on the CLI's unknown-session error; tell the user when a new chat starts.
- **Repro:** `journeys/error-keeps-the-chat.journey.mjs`
- **Closed:** 2026-12-19 — fixed in 1c47223; journey passes

### BH-010 — Same-header questions: Claude gets the second answer for both (medium)
- **Found:** 2026-12-16, hunt (whole app, second pass)
- **Cause:** answers keyed by `header`: `claude-code-ui/frontend/js/dialogs.js:273`, `claude-code-ui/server/lib/dialogs.js:36`.
- **Suggested fix:** answers in question order; quote the question in the reply to Claude.
- **Repro:** `journeys/question-answers-stay-apart.journey.mjs`
- **Closed:** 2026-12-19 — fixed in d0691da; journey passes

### BH-011 — Attachments vanish on reload; bubble shows the internal attachment note (medium)
- **Found:** 2026-12-16, hunt (whole app, second pass)
- **Cause:** `claude-code-ui/server/lib/uploads.js:57` rewrites the stored prompt; `sessions.js` `lineToItems` never parses it back.
- **Suggested fix:** parse the note into an attachments list in `lineToItems` and render thumbnails/chips.
- **Repro:** `journeys/attachments-survive-reload.journey.mjs`
- **Closed:** 2026-12-19 — fixed in 158cf27; journey passes

### BH-012 — Reload during a background task shows "Working…" + Stop; live shows neither (low)
- **Found:** 2026-12-16, hunt (whole app, second pass)
- **Cause:** `claude-code-ui/frontend/js/connection.js:173-174` ignores `history.background`; live `result` clears `isRunning`, so no Stop in the background phase.
- **Suggested fix:** one rule for both: no thinking indicator in the background phase, but Stop still reachable.
- **Repro:** `journeys/background-phase-same-after-reload.journey.mjs`
- **Closed:** 2026-12-19 — fixed in 77df9a4; journey passes

### BH-001 — Answered/dead prompts stay open after a reconnect (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** a permission card / question answered on another device while this tab was disconnected, or one lost to a server restart, stays shown (or in the strip) after reconnect; answering it does nothing. Reload fixes.
- **Cause:** `claude-code-ui/frontend/js/connection.js:168` keeps `pendingPerms`/`pendingDialogs` on a same-chat `history` without reconciling with the replay.
- **Suggested fix:** drop pending entries the greeting doesn't replay.
- **Repro:** `journeys/answered-elsewhere-while-away.journey.mjs`
- **Fixed:** 2026-12-16, e7ab024 — `history.pending` lists what is still waiting; a same-chat reconnect drops the rest

### BH-004 — Limit offer banner shows on other chats; its button schedules nothing there (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** after a limit in chat A, New chat / switching keeps the banner; "Resume automatically" there enables the toggle but schedules no resume.
- **Cause:** `claude-code-ui/frontend/js/connection.js:164,195` never hide the banner; `claude-code-ui/server/lib/auto-continue.js:163` looks up the offer by the viewed chat.
- **Suggested fix:** hide the banner and clear `S.limitOffer` on `cleared` / another chat's `history`.
- **Repro:** `journeys/limit-offer-stays-with-its-chat.journey.mjs`
- **Fixed:** 2026-12-16, 6e2a425 — the banner is cleared on `cleared` and every `history`; the server replays it for the right chat

### BH-002 — Prompt refused by the chat cap loses its text (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** composer and draft cleared on send; `run_refused` doesn't restore them despite its comment.
- **Cause:** `claude-code-ui/frontend/js/composer.js:76-77`, `claude-code-ui/frontend/js/connection.js:302-309`.
- **Suggested fix:** hold the sent text/attachments until the run starts; restore on `run_refused`.
- **Repro:** `journeys/refused-prompt-keeps-text.journey.mjs`
- **Closed:** 2026-12-16 — journey passes (fixed in another session's commits 095aa34)

### BH-003 — Markup in replies and prompts executes as script (high)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** `<img onerror>`, `<script>`, `javascript:` links in a reply (or typed by the user) render live and run, live and after reload.
- **Cause:** `claude-code-ui/frontend/js/links.js:152` — `innerHTML = marked.parse(raw)`, no sanitiser, no CSP. Ingress is same-origin with HA's frontend.
- **Suggested fix:** sanitise marked output (DOMPurify or an escaping renderer + href allow-list); add a CSP.
- **Repro:** `journeys/reply-markup-is-inert.journey.mjs`
- **Closed:** 2026-12-16 — journey passes (fixed in another session's commits 215e423)

### BH-005 — Search query > 200 chars stuck on "Searching…" (low)
- **Found:** 2026-12-16, hunt (whole app)
- **Cause:** `claude-code-ui/server/lib/ws-protocol.js:212` truncates and echoes `q`; `claude-code-ui/frontend/js/sessions.js:71` requires an exact `q` match.
- **Suggested fix:** truncate client-side too, or match on `seq`.
- **Repro:** `journeys/long-search-query-answers.journey.mjs`
- **Closed:** 2026-12-16 — journey passes (fixed in another session's commits 591bfbf)

### BH-006 — `{type:'prompt'}` without text crashes the server (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** unhandled rejection from `runQuery` kills the process and every chat.
- **Cause:** `claude-code-ui/server/lib/run-query.js:229` (`text.length`); async, so `ws-protocol.js:312` try/catch doesn't cover it.
- **Suggested fix:** validate `msg.text`; `.catch()` the `runQuery` promise.
- **Repro:** `journeys/malformed-prompt-survives.journey.mjs`
- **Closed:** 2026-12-16 — journey passes (fixed in another session's commits 98e4c34)

### BH-007 — Chat ids with `../` read/delete `.jsonl` files outside the store (low)
- **Found:** 2026-12-16, hunt (whole app)
- **Cause:** `claude-code-ui/server/lib/sessions.js:17` joins any id; `ws-protocol.js:221,227`.
- **Suggested fix:** accept UUID-shaped ids only.
- **Repro:** `journeys/session-ids-stay-in-store.journey.mjs`
- **Closed:** 2026-12-16 — journey passes (fixed in another session's commits 98e4c34)

## Coverage

| Date | Mode | Scope | Tried | Found |
|---|---|---|---|---|
| 2026-12-16 | hunt | whole app (first run) | 15 charters (4 partial): restarts, two tabs, joining, cap, delete, modes, XSS, long chat/find, search, limits, protocol, phone, attachments | BH-001…BH-007 |
| 2026-12-16 | hunt | whole app, second pass (gaps of the first) | 13 charters (3 partial, 2 not reached): live mode switches, background phase, questions, auto mode, errors, auto-continue, notify, phone cards, attachments | BH-008…BH-012; BH-002/003/005/006/007 replay as fixed |
