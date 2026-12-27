# Chats, runs, permissions and prompts

Moved word for word from `claude-code-ui/CLAUDE.md`, which keeps the short rules.

## Conversation Persistence

**Chats are Claude Code's own sessions, and several can run at once.** The
transcripts live in the CLI's store (`sessions.js` reads them); the app keeps
only a pointer, `runtime.lastViewedSessionId` (`/data/active-session.json`) —
**what a newly connected tab opens on**, nothing more.

- **Each tab views its own chat** (`ws.viewSessionId`). Switching chats or
  starting a new one moves *that tab only* and **stops nothing** — the run
  belongs to its chat and carries on, whichever tab (or none) is looking.
  `toSession(sessionId, msg)` sends an event only to tabs viewing that chat and
  tags it with `sessionId`; only genuinely global things (model catalog, sign-in,
  settings, `ha_links`) use `broadcast()`. The client drops a scoped event whose
  `sessionId` is not the one it shows (`SESSION_SCOPED` in `connection.js`), so
  an event in flight across a switch cannot land in the wrong transcript.
- **`runs.js` is the registry** — `runs: sessionId → Run`, where a Run carries
  what used to be process-wide singletons: abort handle, input channel, SDK query,
  `phase`, `permMode`, `backgroundTasks`, cached context usage. `runQuery` takes a
  `sessionId`; the prompt handler supplies it from the tab's view.
- **A new chat is named before it starts**: with no chat in view (or a stale one),
  the prompt handler mints a UUID and `runQuery` passes it as `options.sessionId`
  (not `resume`), so the run is registered — and the tab told via `session` —
  before the SDK's first event. If an SDK ever files it under another id, the
  `init` handler logs a WARN and `rekey()`s the run and its viewers.
- **The cap.** `max_concurrent_chats` (app option, default 3, 1–10 →
  `MAX_CONCURRENT_CHATS`): each running chat is its own Claude Code process. A
  prompt that would start a run past it is answered with `run_refused` and starts
  nothing; a prompt into a chat that already has a run **joins** that run (below).
  A run in its background phase still counts.
- **The sessions list is per tab** (`activeId` is that tab's view) and each row
  carries `running` / `background` / `waiting` (a permission prompt or question is
  pending). A run whose transcript does not exist yet gets a synthetic row. It is
  re-sent to every tab whenever `sessionsChanged()` fires (run start/end, init,
  background tasks, a prompt raised or answered). The UI marks rows, and puts a dot
  on the Sessions button when a chat *other than the one on screen* is working
  (blue) or needs you (amber).
- **Stop, mode changes and auto-continue act on the viewed chat.** `abort` and
  `set_perm_mode` apply to `getRun(ws.viewSessionId)`.
- A stale resume id (a non-auth, non-limit failure while resuming **before the
  CLI produced a single event**) goes in `staleSessions`; the next prompt in
  that chat starts fresh, and the tab is told (`session.replaced`) so it can say
  so. An error *after* the chat opened (an overloaded API, a crash mid-turn) is
  a failed turn, not a stale chat: marking those sent the next message to a new
  chat with no context, looking like the same conversation (BH-009).
- On connect, `sendView()` replays `{ type: 'history', sessionId, items, running }`
  plus that chat's background tasks, context usage, pending questions/permission
  prompts and auto-continue state — never another chat's.

## Permission Modes

Selectable in the UI per-prompt; the **default for new chats** comes from the `default_permission_mode` app option (`DEFAULT_PERMISSION_MODE` → sent to the client in the `config` connect message; localStorage overrides it once the user picks one).

- **Ask** — `canUseTool` prompts the user for each tool call
- **Plan** — SDK-native plan mode (`permissionMode: 'plan'`): the model is restricted to read-only tools and proposes a plan. Routed through `canUseTool` too, which auto-allows read-only tools and only prompts on `ExitPlanMode` (the plan-approval step). A chat can be switched into or out of Plan mid-run: `setRunMode()` (`permissions.js`) passes it to the live query with `setPermissionMode()`, and the silent allows only apply once the SDK has confirmed it (`run.sdkPlan`). Before that fix, switching an Ask run to Plan auto-approved *every* tool, because the SDK never knew and so restricted nothing (BH-008).
- **Accept Edits** — file edits (`EDIT_TOOLS`) auto-approved, other tools prompt
- **Bypass** — all tools auto-approved (auto-allow `canUseTool`, not the SDK `bypassPermissions` mode, which the CLI refuses when running as root — it exits 1)
- **Auto** — a model classifier approves/denies each tool, no prompts (`permissionMode: 'auto'`, no `canUseTool`)

**Reasoning effort:** the Settings panel has an effort selector (Low→Max) sent as `effort` on the prompt; the server sets `opts.effort` only when a level is chosen (else the SDK model default, high). Higher effort means longer, quieter thinking — a common cause of the "chat looks stuck" perception.

## Background Tasks

An `Agent` (subagent) or a backgrounded shell command can keep running after the
model's own reply has already ended and the SDK has reported `result`. That used
to break every permission mode, confirmed live against the real SDK/CLI (0.3.284
/ 2.1.284): **`run-query.js` passes the prompt as a streamed `AsyncIterable`
(`lib/input-channel.js`), never a plain string.** A string prompt makes the SDK
mark the query single-turn, and once the session goes idle after `result` it
closes the CLI's stdin — even while a background task is still running. From
then on the CLI can no longer send **any** control request back to this host (a
PreToolUse hook callback, a `canUseTool` ask): every one is denied *inside the
CLI itself*, with its canned "The user doesn't want to take this action right
now" text, before any host code runs at all. A background subagent trying to
deliver its report through SubagentHandback loses exactly this way — repro'd
with a real 120s backgrounded sleep: the hand-back was denied ~110s after
`result`, with no PreToolUse hook log preceding it. Keeping the channel open
until nothing is left running fixes it for every mode (ask/acceptEdits/plan/
bypass go through `canUseTool`; `auto` goes through the PreToolUse hook — both
need the same open channel).

- **Run phase.** Each chat's Run (`runs.js`) is `{channel, q, phase, …}`: `phase` is
  `'turn'` while the model is actively responding, `'background'` once that
  turn's own `result` has arrived but a task it spawned is still live. The
  channel only closes (`maybeEndRun()` in `run-query.js`) once `resultSeen` **and**
  the run's `backgroundTasks` is empty — a single streamed query can legitimately
  emit more than one `result`, one per follow-up turn, which is expected and not
  treated as a fresh prompt.
- **Task tracking.** `system/background_tasks_changed` is the authoritative
  membership signal (REPLACE semantics — swap the set, don't diff it; `ambient`
  tasks are excluded, they're housekeeping not activity). `task_progress` only
  enriches entries already there (`lastTool`/`summary`). `task_notification` is
  what becomes the chat-visible `task_notice` (see Interactive Tools below) —
  it is not relied on for membership.
- **A prompt for a chat whose run is still open joins it — in any phase** (mid-turn,
  winding down, or waiting on a background task): `run.pushPrompt()` puts it in the
  same channel and the CLI takes it as the next user turn. It never aborts — that
  killed background work, and a fork of this app made the same call after typing had
  stopped runs by accident. In the UI the button is Stop while Claude works and the
  box is empty, and Send (joins the reply) once something is typed. An `idle` with
  nothing left queued counts as the turn being over (`channel.queued()`), so a
  pushed prompt the CLI folds into the turn already running cannot hold the run open. `abortRun(sessionId)` (Stop, deleting the chat) still ends it, closing
  the channel and clearing the run's `backgroundTasks`. Switching to another chat
  or starting a new one no longer ends anything.
- **Race windows, all seen live with real turns (2026-12-01).** (1) The `result`
  handler sets `resultSeen` and calls `maybeEndRun()` *before* awaiting
  `getContextUsage()` — a prompt landing during that round-trip otherwise found the
  run still in phase `'turn'`, aborted it and killed its background task. (2) Only
  the channel *close* waits for the CLI's `idle` (`cliState`); the switch to
  `'background'` never does. (3) The background branch uses `run.pushPrompt()`,
  which returns false once the channel is closed (the last task ended, the CLI is
  winding down) — the prompt then starts a new run instead of being dropped, which
  is what silently lost a user's message. (4) A run replaced by a new prompt is
  marked `superseded` and reports neither `aborted` nor an empty task list: those
  arrived after the new run had started and the UI applied them to it.
- **The stall watchdog is exempt in the background phase** — that silence is
  expected, not a stall — and logs an occasional heartbeat (~5 min) instead.
  `STALL_WARN_MS`/`STALL_CHECK_MS` (`config.js`) are overridable so a test can
  see the watchdog actually fire without a real 20s wait; the idle measurement
  itself rounds to whole seconds, so an override still needs to clear a 1s floor.
- **Wire protocol:** `background_tasks` (the full current list, replayed on
  reconnect alongside `history.background`), `task_notice` (one background
  task ending), `agent_report` (a delivered SubagentHandback report, live),
  `run_started` / `run_ended` (a run began on the chat / is over, background
  work included; sent in order, so a prompt racing the old run's end still
  finishes with Stop). The
  UI shows a strip above the composer while the list is non-empty
  (`frontend/js/banners.js`'s `refreshBgTasksStrip`).
- **The background phase looks the same live and after a reload:** no
  "Working…" (Claude isn't replying), but the run is still running, so Stop is
  there and the mode dropdown still reaches it. Live, a `result` with
  `background: true` keeps `S.isRunning`; `history.background` does the same
  on reconnect; `run_ended` or a later result clears it. Before, the live view
  dropped Stop at the result while a reload showed "Working…" and Stop (BH-012).
- **Never raw harness XML.** A background task's own `<task-notification>` and
  a delivered hand-back report arrive as `user`-role transcript lines stamped
  `origin.kind` (`'task-notification'` / `'peer'`) — never `'human'` and never
  unstamped. `sessions.js`'s `lineToItems`/`sessionTitle` route every non-human
  origin away from an ordinary user bubble/title; `isHarnessEcho` and
  `parseTaskNotification` do the same for older-CLI shapes with no origin at
  all. This covers both the live stream and a reloaded transcript — the actual
  incident was a `<task-notification>` rendering as if the user had typed it.

## Logging & the "chat hangs" symptom

Reported symptom: a response stops coming, then resumes minutes later (not a true hang — usually long silent thinking, a slow tool, a retry/backoff, or auto-compaction). Instrumentation added for it:
- **Server** (`server/index.js`): milestone logs always at INFO — query start (mode/effort/model/resume), result (duration/turns/cost), compaction, errors. A **stall watchdog** logs a WARN when no SDK event arrives for ≥20s during a run. Context usage is logged each turn (WARN ≥90%). The `verbose_logging` app option (`VERBOSE_LOGGING`) adds per-event DEBUG logs (each text/tool_use/tool_result). All go to the app log.
- **Frontend**: the Working indicator shows **elapsed seconds** (restarts each quiet stretch) and the context indicator turns amber→red with a `/compact` nudge as the window fills.
- **/compact echo**: slash-command runs are recorded in the transcript as user messages wrapped in `<command-name>…`/`<local-command-stdout>…`. `isCommandEcho()` in `lineToItems` filters them so `/compact` doesn't pollute the chat.

**Live mid-prompt switching:** ask/acceptEdits/bypass all route through a single `canUseTool` that reads the run's own `permMode` (`makeCanUseTool(run)`) at call time, so changing the dropdown mid-run takes effect immediately (the client sends `set_perm_mode`). Switching to bypass/acceptEdits also auto-resolves any pending permission prompt (server emits `permission_resolved` so the UI dismisses the card). **Caveat:** `auto` is SDK-native with no `canUseTool`, so a run *started* in auto can't be live-switched — the change applies to the next prompt. `canUseTool` is also not invoked for external MCP server tools (none are configured now).

## Interactive Tools & Context Usage

- **AskUserQuestion** is intercepted before the tool runs, and never executes. The SDK's own dialog transport is not the route it takes: the tool call completes inside the CLI subprocess with a canned "The user did not answer the questions." and no `request_user_dialog` is ever sent, whatever `supportedDialogKinds`/`toolConfig` declare. (That silent failure is why the tool used to be in `disallowedTools`.) Instead:
  - `canUseTool` short-circuits `AskUserQuestion`, emits the existing `user_dialog` message, and turns the answer into a **`deny` whose message is the user's answer** — `canUseTool` has no "succeeded with this result" shape, and a denial's message is what reaches the model as the tool result. See `formatQuestionDenial()`.
  - `auto` mode has no `canUseTool`, so there the same interception runs as a **PreToolUse hook** (`askQuestionHook`), registered only for `auto` and scoped to `matcher: 'AskUserQuestion'` — every other tool call in `auto` mode skips it rather than round-tripping through it for nothing. `hooksFor(mode)` composes it with the (unmatched, sees every call) `/addon_configs` guard.
  - Because the answer arrives as `is_error: true`, both the live stream and `parseSession` correlate `tool_use` id → tool name and flag it `answered` so the UI renders it as an answer, not a failure (`isQuestionAnswer()`).
  - Pending questions live in a **module-level** `pendingDialogs` map, not per-connection (each entry carries its `sessionId`, and is sent only to tabs viewing that chat — as is a permission prompt; a tab on another chat sees the chat flagged `waiting` in the list instead and is replayed the prompt when it opens it), and **wait indefinitely** — a tab disconnecting (backgrounded app, phone asleep, closed browser) does *not* cancel one, however long it's been. A question belongs to the run, not to the socket that happened to be open when it was asked: any tab can answer it, and one that connects later — in ten minutes or tomorrow — is shown every entry still in `pendingDialogs` and can answer it then. The only things that end the wait are an actual answer, Skip, or the run itself ending (the tool call's own abort signal — Stop, a new prompt, a session switch). This used to auto-cancel on the last disconnect on the theory that nobody would come back; a phone backgrounding its browser drops the WebSocket routinely, so that read as the question silently vanishing while you were away. **Permission prompts now get the same treatment.** `permissions.js`'s `pendingPermissions` is module-level too — a prompt is `broadcast()` to every connected tab (not just the one that triggered it), replayed to a tab that connects afterwards (`greet()`), and answerable from any of them; answering on one dismisses it on the rest via `permission_resolved`. It is **not** denied just because nobody is connected at the moment it's raised (including a headless auto-continue resume with no browser open) — it waits, exactly like a question. Only an abort (Stop, a new prompt, a session switch, or the run itself ending) ends it. **More than one can be pending at once** — a main agent and a background subagent can each have a tool call waiting on an answer simultaneously (see Background Tasks above). The frontend (`dialogs.js`) queues them in `pendingPerms`: `showPermissionPrompt` only opens a card when none is already showing, `closePermission(id)` removes whichever one just resolved — even if it was never shown, because it was answered elsewhere before its turn came — and opens the next queued one, and `laterPermission` sets aside only the one on screen, never jumping the queue. The strip's count (`refreshQuestionStrip`) reflects every pending one, shown or not.
  - `onUserDialog` + `supportedDialogKinds` + `toolConfig` are still registered — the documented contract, harmless, and it feeds the same map should a future CLI build start using it. If it ever does, remove the by-hand path rather than leaving the two racing.
- **Questions and permission prompts can be set aside.** ✕ (or a backdrop tap) hides the card without answering; the request stays pending server-side and `#question-strip` above the composer is the way back. A dismissed question is not re-opened by the reconnect replay.
- **Context indicator** uses `query.getContextUsage()` (cache-inclusive `totalTokens` / `maxTokens` / `autoCompactThreshold` / `isAutoCompactEnabled`), broadcast as `context_usage` after each result and after compaction. The frontend shows tokens and **% toward auto-compaction**. The old input+output math undercounted because it ignored `cache_read_input_tokens`.
- **Compaction** is handled by the SDK (auto + `/compact`); the server forwards the `system`/`compact_boundary` event as `compacted` so the UI shows a divider and refreshes the indicator.
