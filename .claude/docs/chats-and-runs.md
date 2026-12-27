# Chats, runs, permissions and prompts

## Conversation Persistence

**Chats are Claude Code's own sessions, and several can run at once.** The CLI stores
the transcripts and `sessions.js` reads them. The app keeps one pointer,
`runtime.lastViewedSessionId` (`/data/active-session.json`): the chat a new tab opens on.

- **Each tab views its own chat** (`ws.viewSessionId`). Switching or starting a chat
  moves *that tab only* and **stops nothing**.
- **`toSession(sessionId, msg)`** sends to the tabs viewing that chat, tagged with its id;
  `broadcast()` is for global things (models, sign-in, settings, `ha_links`). The client
  drops a scoped event for a chat it isn't showing, so one in flight across a switch can't
  land in the wrong transcript. That relies on the type being in `SESSION_SCOPED`
  (`connection.js`): **add new chat-scoped types there.**
- **`runs.js` is the registry**, `sessionId → Run`. A Run holds its abort handle, input
  channel, SDK query, `phase`, `permMode`, `backgroundTasks` and context usage.
- **A new chat is named before it starts.** The prompt handler mints a UUID and passes it
  as `options.sessionId` (not `resume`), so the run is registered before the SDK's first
  event. If the SDK files it under another id, `rekey()` moves the run and its viewers.
- **The cap** is `max_concurrent_chats` (default 3, 1–10): each running chat is its own
  Claude Code process. A prompt past it gets `run_refused` and starts nothing. A run in its
  background phase still counts.
- **The sessions list is per tab** and is re-sent whenever `sessionsChanged()` fires. Rows
  carry `running` / `background` / `waiting`.
- **Stop and mode changes act on the viewed chat**, via `getRun(ws.viewSessionId)`.
- **Stale chats:** if a resume fails **before the CLI produced a single event** (and not on
  sign-in or a limit), the id goes in `staleSessions`; the next prompt starts a new chat and
  the tab says so (`session.replaced`). An error *after* the chat opened is just a failed
  turn: marking those stale silently moved users to a chat with no context (BH-009).
- **On connect or switch, `sendView()`** sends that chat's `history`, then its background
  tasks, context usage, pending prompts and auto-continue state. `history.pending` lists
  what is still waiting, so a reconnecting tab closes cards answered elsewhere.

## Permission Modes

The default for new chats is the `default_permission_mode` option; the user's own choice
(localStorage) wins.

| Mode | How it works |
|---|---|
| **Ask** | `canUseTool` prompts for each tool call |
| **Plan** | the SDK's own `plan` mode, which restricts the tools itself, so `canUseTool` allows everything except `ExitPlanMode` (approving the plan) |
| **Accept Edits** | `canUseTool` allows `EDIT_TOOLS` and prompts for the rest |
| **Bypass** | `canUseTool` allows everything. Not the SDK's `bypassPermissions`: the CLI refuses it as root and exits 1 |
| **Auto** | the SDK's own `auto` mode: a classifier decides, and there is **no `canUseTool`** |

- **Switching mid-run works at once** between every mode but Auto: `canUseTool` reads the
  run's `permMode` at call time. A run *started* in Auto can't be switched; the change
  applies to the next one. Switching to Bypass or Accept Edits also answers the waiting
  prompts it would have allowed, except the restart guard's.
- **Plan has to reach the SDK.** `setRunMode()` calls `setPermissionMode()`, and Plan's
  silent allows apply only once the SDK confirms (`run.sdkPlan`). Without that, switching an
  Ask run to Plan approved *every* tool (BH-008).
- **`canUseTool` is never called for MCP tools** (see `diagnostics-and-mcp.md`).

**The restart guard.** `restartGuardHook` (`permissions.js`) is a PreToolUse hook on `Bash`
in every mode. `restartReason()` matches HA restart/stop through `ha-tools`, REST or a
service call, `ha core restart|stop|rebuild|update`, host reboot/shutdown, the Supervisor
endpoints, and `ha-tools http set`. It raises an ordinary permission card through
`promptUser()`; a hook's `allow` means `canUseTool` isn't asked again. Its prompts are
flagged `guarded`, so switching to Bypass never answers them.

## Background Tasks

A subagent or a backgrounded command can outlive the reply that started it, so a run
doesn't end at `result`.

**The prompt is a streamed `AsyncIterable` (`input-channel.js`), never a plain string.**
With a string, the SDK closes the CLI's stdin once the session goes idle after `result`,
even while a task is running. From then on the CLI can't ask the host anything
(`canUseTool` or a hook), so every request is denied *inside the CLI* with "The user doesn't
want to take this action right now", and no host code runs. That broke every mode
(confirmed live on SDK 0.3.284).

- **Phases:** `run.phase` is `'turn'`, then `'background'` once `result` has arrived with a
  task still live. `maybeEndRun()` closes the channel only when the result is in, no task
  is left, and the CLI is `idle`. One run can emit several `result`s, one per follow-up turn.
- **Task list:** `background_tasks_changed` is authoritative: replace the set, don't diff
  it, and skip `ambient` tasks. `task_progress` only adds detail. `task_notification` is
  only for the chat's "background agent finished" line.
- **A prompt for a chat with an open run joins it, in any phase.** `run.pushPrompt()` puts
  it in the same channel as the next user turn. Only Stop or deleting the chat ends a run
  early (`abortRun()`). In the UI, the button is Stop while the box is empty and Send once
  something is typed.
- **The stall watchdog skips the background phase**, where silence is expected, and logs a
  heartbeat about every 5 minutes.
- **It looks the same live and after a reload:** no "Working…", but Stop is there and the
  mode dropdown still applies (BH-012). `result.background` and `history.background` carry it.

**Orderings that look harmless to change and aren't** (each one failed with real turns):

1. The `result` handler sets `resultSeen` and calls `maybeEndRun()` *before* awaiting
   `getContextUsage()`, so a prompt arriving during that await sees the right phase.
2. Only the channel *close* waits for `idle`; the switch to `'background'` never does.
3. `pushPrompt()` returns false once the channel is closed, and the prompt then starts a
   new run. Pushing into a closed channel silently lost the message.
4. A run replaced that way is `superseded` and says nothing more: its `aborted` or
   `run_ended` would otherwise land on the new run.
5. `idle` with nothing queued (`channel.queued()`) counts as the turn being over: the CLI
   can fold a pushed prompt into the current turn, giving one `result` instead of two.

**Never show raw harness XML.** Task notifications and hand-back reports arrive as
`user`-role lines with `origin.kind` `'task-notification'` or `'peer'`. The live stream
(`run-query.js`) and the stored transcript (`lineToItems`, `sessionTitle`) both have to
route them away from user bubbles and titles. `isHarnessEcho()` and
`parseTaskNotification()` cover older lines with no origin, and `/compact`'s
`<command-name>` echoes.

**Wire messages:** `background_tasks` (the full list), `task_notice`, `agent_report`,
`run_started`, `run_ended` (background work included).

## Interactive Tools & Context Usage

**AskUserQuestion is intercepted and never executes.** Left to itself, the CLI answers it
with "The user did not answer the questions", and never sends the documented
`request_user_dialog`, whatever options are set.

- `canUseTool` raises the question and returns a **`deny` whose message is the user's
  answer**, the only way to hand back a result (`formatQuestionDenial()`). `auto` has no
  `canUseTool`, so there `askQuestionHook` does the same as a PreToolUse hook.
- The answer therefore arrives as `is_error: true`. The live stream and the transcript
  reader both flag it `answered` (`isQuestionAnswer()`), so it doesn't render as a failure.
- `onUserDialog`, `supportedDialogKinds` and `toolConfig` are registered in case a future
  CLI uses them. If one does, remove the by-hand route rather than let the two race.

**Questions and permission prompts wait indefinitely.** They belong to the run, not to the
tab that was open: phones drop the socket routinely.

- They live in module-level maps (`pendingDialogs`, `pendingPermissions` in `waiting.js`),
  each entry with its `sessionId`. Tabs viewing that chat get the card, now or whenever they open it; other
  tabs see `waiting` in the list.
- Any tab can answer, and the card closes on the rest (`permission_resolved`,
  `user_dialog_cancelled`).
- The wait ends **only** with an answer, Skip (questions), a switch to a mode that allows
  the call, or the run ending (Stop, an error, deleting the chat). A new prompt, a switch or a
  disconnect doesn't end it. An unattended resume waits too.
- **Several can wait at once**: the main agent and a subagent each can. `dialogs.js` queues
  permission cards and shows one at a time. A queued one answered elsewhere must never pop up.
- **✕ or a backdrop tap sets a card aside** without answering. The strip above the composer
  brings it back; a reconnect doesn't reopen it.

**The context indicator** uses `query.getContextUsage()`, sent as `context_usage` after each
result and compaction. Adding up input and output tokens undercounts, because it misses cache
reads. Compaction is the SDK's; `compact_boundary` is forwarded as `compacted` for the divider.

## Logging & the "chat hangs" symptom

A reply that stops and resumes minutes later is usually long silent thinking (higher effort
means more of it), a slow tool, a retry, or auto-compaction. To tell which, read the app log:

- Always logged: query start, results, compaction, errors, and a **WARN when no SDK event
  has arrived for 20 s** during a turn. Context at 90% or more also logs a WARN.
- The `verbose_logging` option adds every text, tool call and result.
- In the UI, the Working indicator counts the seconds since the last activity.

Tests shorten the watchdog with `STALL_WARN_MS` / `STALL_CHECK_MS`; idle time rounds to
whole seconds, so stay above 1 s.
