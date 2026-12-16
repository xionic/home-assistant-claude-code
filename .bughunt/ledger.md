# Bug hunt ledger

## Open

### BH-003 — Markup in replies and prompts executes as script (high)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** `<img onerror>`, `<script>`, `javascript:` links in a reply (or typed by the user) render live and run, live and after reload.
- **Cause:** `claude-code-ui/frontend/js/links.js:152` — `innerHTML = marked.parse(raw)`, no sanitiser, no CSP. Ingress is same-origin with HA's frontend.
- **Suggested fix:** sanitise marked output (DOMPurify or an escaping renderer + href allow-list); add a CSP.
- **Repro:** `journeys/reply-markup-is-inert.journey.mjs`

### BH-001 — Answered/dead prompts stay open after a reconnect (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** a permission card / question answered on another device while this tab was disconnected, or one lost to a server restart, stays shown (or in the strip) after reconnect; answering it does nothing. Reload fixes.
- **Cause:** `claude-code-ui/frontend/js/connection.js:168` keeps `pendingPerms`/`pendingDialogs` on a same-chat `history` without reconciling with the replay.
- **Suggested fix:** drop pending entries the greeting doesn't replay.
- **Repro:** `journeys/answered-elsewhere-while-away.journey.mjs`

### BH-002 — Prompt refused by the chat cap loses its text (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** composer and draft cleared on send; `run_refused` doesn't restore them despite its comment.
- **Cause:** `claude-code-ui/frontend/js/composer.js:76-77`, `claude-code-ui/frontend/js/connection.js:302-309`.
- **Suggested fix:** hold the sent text/attachments until the run starts; restore on `run_refused`.
- **Repro:** `journeys/refused-prompt-keeps-text.journey.mjs`

### BH-004 — Limit offer banner shows on other chats; its button schedules nothing there (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** after a limit in chat A, New chat / switching keeps the banner; "Resume automatically" there enables the toggle but schedules no resume.
- **Cause:** `claude-code-ui/frontend/js/connection.js:164,195` never hide the banner; `claude-code-ui/server/lib/auto-continue.js:163` looks up the offer by the viewed chat.
- **Suggested fix:** hide the banner and clear `S.limitOffer` on `cleared` / another chat's `history`.
- **Repro:** `journeys/limit-offer-stays-with-its-chat.journey.mjs`

### BH-006 — `{type:'prompt'}` without text crashes the server (medium)
- **Found:** 2026-12-16, hunt (whole app)
- **What:** unhandled rejection from `runQuery` kills the process and every chat.
- **Cause:** `claude-code-ui/server/lib/run-query.js:229` (`text.length`); async, so `ws-protocol.js:312` try/catch doesn't cover it.
- **Suggested fix:** validate `msg.text`; `.catch()` the `runQuery` promise.
- **Repro:** `journeys/malformed-prompt-survives.journey.mjs`

### BH-007 — Chat ids with `../` read/delete `.jsonl` files outside the store (low)
- **Found:** 2026-12-16, hunt (whole app)
- **Cause:** `claude-code-ui/server/lib/sessions.js:17` joins any id; `ws-protocol.js:221,227`.
- **Suggested fix:** accept UUID-shaped ids only.
- **Repro:** `journeys/session-ids-stay-in-store.journey.mjs`

### BH-005 — Search query > 200 chars stuck on "Searching…" (low)
- **Found:** 2026-12-16, hunt (whole app)
- **Cause:** `claude-code-ui/server/lib/ws-protocol.js:212` truncates and echoes `q`; `claude-code-ui/frontend/js/sessions.js:71` requires an exact `q` match.
- **Suggested fix:** truncate client-side too, or match on `seq`.
- **Repro:** `journeys/long-search-query-answers.journey.mjs`

## Closed

## Coverage

| Date | Mode | Scope | Tried | Found |
|---|---|---|---|---|
| 2026-12-16 | hunt | whole app (first run) | 15 charters (4 partial): restarts, two tabs, joining, cap, delete, modes, XSS, long chat/find, search, limits, protocol, phone, attachments | BH-001…BH-007 |
