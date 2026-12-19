/*
 * One turn: build the SDK options, run the query, and map its events onto the
 * wire protocol the browser speaks.
 *
 * The run is owned by the app, not by the socket that started it. It lives in
 * the registry in runs.js (one per chat, so several chats can work at once), so
 * navigating away — or switching to another chat — does not cancel it, and every
 * event goes to the tabs viewing that chat rather than being replied to.
 *
 * The prompt is a streamed AsyncIterable (`input-channel.js`), not a plain
 * string — confirmed live: a string prompt makes the SDK close the CLI's
 * stdin as soon as the turn's own `result` arrives, and once stdin is closed
 * the CLI can no longer send ANY control request back to this host (a
 * PreToolUse hook callback, a canUseTool ask). Every one is then denied
 * locally inside the CLI with its canned "The user doesn't want to take this
 * action right now" text — including a background subagent trying to deliver
 * its report through SubagentHandback, which is exactly the failure this
 * fixes. Keeping the channel open until every background task this run
 * spawned has actually finished defers that close until it is genuinely safe.
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  WORK_DIR, PLUGINS, EFFORT_LEVELS, DEFAULT_PERMISSION_MODE, STALL_WARN_MS, STALL_CHECK_MS,
  MAX_CONCURRENT_CHATS,
} from './config.js';
import { log, vlog } from './log.js';
import { runtime } from './state.js';
import { send, broadcast, toSession } from './broadcast.js';
import { runs, staleSessions, getRun, runningCount, abortRun, rekey, chatLabel, sessionsChanged } from './runs.js';
import { isAuthError, isSubscriptionAuth } from './auth.js';
import { splitAttachmentNote } from './uploads.js';
import { saveActive, sessionTitle, isQuestionAnswer, parseTaskNotification, truncateOutput } from './sessions.js';
import { hooksFor, makeCanUseTool, setRunMode } from './permissions.js';
import { askQuestion } from './dialogs.js';
import { refreshHaLinks } from './ha-links.js';
import { MCP_FREE_SETTINGS } from './mcp.js';
import { usableSlashCommands } from './slash-commands.js';
import { makeInputChannel } from './input-channel.js';
import { notify } from './notify.js';
import * as autoContinue from './auto-continue.js';
import * as usageLimits from './usage-limits.js';

// STALL_WARN_MS / STALL_CHECK_MS (config.js): how long the SDK may go quiet
// before the log says so, and how often it checks — only while a turn is
// actively in flight. A run waiting on a background task is expected to be
// quiet for a long time, so the watchdog is exempt in that phase (see
// runPhase below) and instead logs an occasional heartbeat.
const BACKGROUND_HEARTBEAT_TICKS = Math.max(1, Math.round(300000 / STALL_CHECK_MS)); // ~5 min

const clip = (text) => {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
};

/**
 * Run one turn in the chat `sessionId`. `isNew` means the caller just minted the
 * id for a chat that does not exist yet: the SDK is told to use it
 * (`options.sessionId`) instead of resuming, so the run can be registered — and
 * the tabs pointed at it — before the first event arrives.
 *
 * Resolves with 'refused' when every slot (MAX_CONCURRENT_CHATS) is taken.
 */
export async function runQuery(ws, { sessionId, isNew = false, text, permissionMode, model, effort, autoAttempts = 0 }) {
  const existing = getRun(sessionId);

  // A prompt for a chat whose run is still open JOINS that run — whatever it
  // is doing: mid-turn, finishing up, or waiting on a background task. It is
  // pushed into the same input channel and the CLI takes it as the next user
  // turn. It never aborts: that killed background work, and a message typed
  // while Claude works is an addition, not a cancellation (a fork of this app
  // made the same call after typing had stopped runs by accident). Stop is the
  // way to stop. (autoAttempts !== 0 is a headless auto-continue resume, which
  // always starts its own run.)
  //
  // The push can fail: once the run's input is closed (its last turn and
  // background task are over and the CLI is winding down) there is nothing to
  // join. The prompt then falls through and starts a run of its own — it used
  // to be pushed into the closed channel and silently dropped, the user seeing
  // their message in the chat and the model never seeing it.
  if (autoAttempts === 0 && existing && !existing.superseded && existing.pushPrompt?.(text)) {
    toSession(sessionId, { type: 'user', ...splitAttachmentNote(text) }, ws);
    log('INFO', `prompt joined the running chat (phase ${existing.phase}, ` +
      `${existing.backgroundTasks.size} background task(s)): promptLen=${text.length}`);
    if (model && model !== existing.model) {
      existing.model = model;
      existing.q?.setModel(model).catch((e) => log('WARN', `setModel on a running chat failed: ${e?.message || e}`));
    }
    // Mode changes for ask/acceptEdits/bypass/plan are already picked up live by
    // makeCanUseTool reading run.permMode at call time; a run that started in
    // 'auto' can't be live-switched regardless of this path.
    if (permissionMode) setRunMode(existing, permissionMode);
    return;
  }
  if (autoAttempts === 0 && existing) {
    log('INFO', 'the running chat has already closed its input — starting a new run for this prompt');
  }

  if (existing) {
    existing.superseded = true;   // its end must not be reported to the chat — see the finally block
    abortRun(sessionId);
  } else if (runningCount() >= MAX_CONCURRENT_CHATS) {
    const n = runningCount();
    log('WARN', `prompt refused: ${n} chat(s) already running (limit ${MAX_CONCURRENT_CHATS})`);
    send(ws, {
      type: 'run_refused', sessionId,
      message: `${n} chat${n === 1 ? ' is' : 's are'} already running — the limit is ${MAX_CONCURRENT_CHATS}. ` +
        'Wait for one to finish or stop one, then send this again.',
    });
    return 'refused';
  }

  // A run that is not itself the auto-continue firing supersedes any scheduled
  // resume — the user has taken over. (fire() clears `pending` before calling in
  // here, so this is a no-op for that path.)
  if (autoAttempts === 0) {
    if (autoContinue.autoContinue.pending) autoContinue.cancel('superseded-by-prompt', sessionId);
    autoContinue.clearLimitOffer('superseded-by-prompt', sessionId);
  }

  const abortController = new AbortController();
  const startedAt = Date.now();
  // Everything that used to be a process-wide singleton, for this chat alone.
  // `q` is filled in once the query exists; `phase`/`permMode`/`backgroundTasks`
  // change over the run's life and are read live by other modules.
  const run = {
    sessionId, abortController, channel: null, q: null, phase: 'turn',
    title: (isNew ? null : sessionTitle(sessionId)) || clip(text),
    model, effort, permMode: permissionMode || DEFAULT_PERMISSION_MODE,
    backgroundTasks: new Map(), ctxUsage: null, startedAt,
  };
  // What the SDK itself was started in. Plan's silent allows depend on it
  // (see makeCanUseTool / setRunMode), and an `auto` run can't be live-switched.
  run.startedMode = run.permMode;
  run.sdkPlan = run.permMode === 'plan';
  /** An event about this chat, to the tabs viewing it. Reads run.sessionId live
   *  so it follows a rekey. */
  const emit = (msg) => toSession(run.sessionId, msg);

  // Set if a 5-hour usage-limit rejection stops this run. Trusted over anything
  // that follows it — see the note by the 'result' handler.
  let limitHit = null;
  // tool_use id → tool name for this run: a tool_result carries only the id, and
  // an answered question has to be told apart from a real failure.
  const liveToolNames = new Map();

  // Show the user's message on the other tabs viewing this chat (the sender
  // rendered it locally, and the SDK persists it to the session store, so
  // nothing is recorded here).
  toSession(sessionId, { type: 'user', ...splitAttachmentNote(text) }, ws);
  // Every tab on the chat now has a run to Stop — including the sender, which
  // may just have been told the previous run ended (run_ended is sent in order,
  // so this always lands after it).
  toSession(sessionId, { type: 'run_started' });

  // The CLI only sends `session_state_changed` (idle / running / requires_action)
  // when asked — it is the SDK's own "the turn is over" signal, which is what the
  // reply notification keys off rather than a guess from `result`.
  const opts = {
    cwd: WORK_DIR, abortController, plugins: PLUGINS, settings: MCP_FREE_SETTINGS,
    env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
  };
  if (model) opts.model = model;
  // Only override effort when the UI asked for a level; otherwise the SDK's own
  // model default applies.
  if (effort && EFFORT_LEVELS.has(effort)) opts.effort = effort;

  opts.hooks = hooksFor(run);

  if (run.permMode === 'auto') {
    // A model classifier approves or denies each tool — no prompts, no canUseTool.
    opts.permissionMode = 'auto';
  } else {
    // 'plan' is SDK-native (read-only, produces a plan) but still routes through
    // canUseTool so the ExitPlanMode approval surfaces as a normal prompt.
    if (run.permMode === 'plan') opts.permissionMode = 'plan';
    opts.canUseTool = makeCanUseTool(run);
  }

  // AskUserQuestion is intercepted before it runs (canUseTool, or the PreToolUse
  // hook in `auto` mode), so the tool never executes and the CLI's canned "the
  // user did not answer" cannot happen. `onUserDialog` is still registered — it
  // is the documented contract and costs nothing — in case a future SDK build
  // starts using it; it feeds the same pending-dialog map, so the browser side is
  // identical either way. (It does nothing on its own: the CLI fails closed on
  // any dialog_kind not also in supportedDialogKinds, and the tool needs its
  // toolConfig entry.)
  opts.supportedDialogKinds = ['askUserQuestion'];
  opts.toolConfig = { askUserQuestion: { previewFormat: 'html' } };
  opts.onUserDialog = (request, { signal }) => {
    log('INFO', `onUserDialog: ${request.dialogKind}`);
    return askQuestion(request.payload || {}, signal, run.sessionId)
      .then((answer) => (answer ? { behavior: 'completed', result: answer } : { behavior: 'cancelled' }));
  };

  const resuming = !isNew;
  if (isNew) opts.sessionId = sessionId;
  else opts.resume = sessionId;

  /** Cache-inclusive context usage, pushed to every client after each result. */
  const reportContextUsage = async (q) => {
    try {
      const u = await q.getContextUsage();
      run.ctxUsage = {
        type: 'context_usage',
        totalTokens: u.totalTokens,
        maxTokens: u.maxTokens,
        autoCompactThreshold: u.autoCompactThreshold,
        autoCompactEnabled: u.isAutoCompactEnabled,
      };
      emit(run.ctxUsage);
      const limit = (u.isAutoCompactEnabled && u.autoCompactThreshold) || u.maxTokens;
      const pct = limit ? Math.round((u.totalTokens / limit) * 100) : 0;
      const detail = `context ${u.totalTokens}/${limit} tokens (${pct}%)` +
        ` maxTokens=${u.maxTokens} autoCompact=${u.isAutoCompactEnabled ? 'on' : 'off'}` +
        ` threshold=${u.autoCompactThreshold || 'n/a'}`;
      if (pct >= 90) log('WARN', `${detail} — near auto-compact; a turn may pause while it compacts`);
      else vlog(detail);
    } catch (e) { vlog(`getContextUsage failed: ${e?.message || e}`); }
  };

  // The SDK's own model catalog — account-filtered, the same list Claude Code's
  // /model picker is built from. Fire-and-forget: never awaited in the event
  // loop, so a slow or unimplemented control request cannot delay the stream,
  // and the catch means an older CLI simply leaves the static list in place.
  const reportModelCatalog = async (q) => {
    try {
      const rows = await q.supportedModels();
      const models = (rows || []).map(({ value, resolvedModel, displayName, description }) =>
        ({ value, resolvedModel, displayName, description }));
      if (!models.length) return;
      runtime.cachedModels = models;
      broadcast({ type: 'models', models });
      vlog(`models: ${models.length} offered`);
    } catch (e) { vlog(`supportedModels failed: ${e?.message || e}`); }
  };

  log('INFO', `query start: mode=${run.permMode} effort=${opts.effort || 'default'} ` +
    `model=${model || 'default'} resume=${resuming} session=${sessionId} running=${runningCount() + 1} promptLen=${text.length}`);

  // Streamed input — see the file header. Kept open until every background
  // task this run spawns has finished (maybeEndRun below), not just until the
  // foreground turn's own `result`.
  const channel = makeInputChannel(text);
  run.channel = channel;
  runs.set(sessionId, run);
  sessionsChanged();

  // Background tasks spawned by this run (subagents, backgrounded shell
  // commands). `background_tasks_changed` is the authoritative membership
  // signal (REPLACE semantics); `task_progress` only enriches the entries
  // already there. Ambient tasks (housekeeping, not activity) are excluded.
  let resultSeen = false;
  // If this CLI never sends session_state_changed, the run's genuine end (the
  // `finally` below) stands in for it, so a reply is still announced.
  let sawStateEvents = false;
  let failed = false;
  let runPhase = 'turn';
  let backgroundHeartbeatTicks = 0;
  // The CLI's own idle/running/requires_action (session_state_changed). When it
  // sends them, the channel is only closed while it is idle — never under a
  // follow-up turn it is still taking (one per finished background task), whose
  // tool calls would otherwise be denied inside the CLI once its stdin closed.
  let cliState = null;

  /** Queue a prompt into this run's still-open input (see the background branch
   *  at the top of runQuery). False once the input is closed. A queued prompt
   *  starts a turn of its own, so the channel must stay open until that turn's
   *  `result` too — not close because an earlier turn's result was seen. */
  run.pushPrompt = (t) => {
    if (!channel.push(t)) return false;
    resultSeen = false;
    return true;
  };

  const syncBackgroundTasks = (tasks) => {
    const next = new Map();
    for (const t of (tasks || [])) {
      if (t.ambient) continue;
      const prev = run.backgroundTasks.get(t.task_id);
      next.set(t.task_id, {
        id: t.task_id, description: t.description, type: t.task_type,
        lastTool: prev?.lastTool, summary: prev?.summary,
      });
    }
    run.backgroundTasks = next;
    emit({ type: 'background_tasks', tasks: [...next.values()] });
    sessionsChanged();
    maybeEndRun();
  };

  const updateBackgroundTaskProgress = (event) => {
    const t = run.backgroundTasks.get(event.task_id);
    if (!t) return;
    if (event.last_tool_name !== undefined) t.lastTool = event.last_tool_name;
    if (event.summary !== undefined) t.summary = event.summary;
    emit({ type: 'background_tasks', tasks: [...run.backgroundTasks.values()] });
  };

  /** Once the foreground turn has reported `result` AND no background task is
   *  left running, the input channel can close — only then is this run
   *  genuinely over. */
  function maybeEndRun() {
    if (!resultSeen) return;
    if (run.backgroundTasks.size > 0) {
      if (runPhase !== 'background') {
        runPhase = 'background';
        run.phase = 'background';
        log('INFO', `turn finished; waiting on ${run.backgroundTasks.size} background task(s): ` +
          [...run.backgroundTasks.values()].map((t) => t.description).join(', '));
      }
      return;
    }
    // Only the CLOSE waits for idle — never the switch to 'background' above.
    // The CLI reports idle a moment after `result`, and a prompt landing in that
    // gap must already find the run in its background phase, or it is taken for
    // a mid-turn prompt and aborts the run, killing the background task (seen
    // live on the first real-turn test of this change).
    if (sawStateEvents && cliState !== 'idle') return;
    if (runPhase === 'background') log('INFO', 'background task(s) finished; ending run');
    channel.close();
  }

  // Stall watchdog — the reported "chat hangs" symptom. If no SDK event arrives
  // for a while during an active TURN (long thinking, a slow tool, a retry, or
  // auto-compaction), log how long it has been quiet so the app log shows
  // whether it is truly stuck or just working. Exempt while waiting on a
  // background task: that silence is expected, not a stall.
  let lastEventAt = Date.now();
  let lastEventKind = 'start';
  const watchdog = setInterval(() => {
    if (abortController.signal.aborted) return;
    if (runPhase === 'background') {
      backgroundHeartbeatTicks += 1;
      if (backgroundHeartbeatTicks % BACKGROUND_HEARTBEAT_TICKS === 0) {
        vlog(`still waiting on ${run.backgroundTasks.size} background task(s)`);
      }
      return;
    }
    const idleS = Math.round((Date.now() - lastEventAt) / 1000);
    if (idleS * 1000 >= STALL_WARN_MS) {
      log('WARN', `query quiet for ${idleS}s (last event: ${lastEventKind}) — still awaiting the SDK`);
    }
  }, STALL_CHECK_MS);

  let q;
  // Whether the CLI produced anything at all. A resume id it doesn't know fails
  // before the first event; an error after that (an overloaded API, a crash, a
  // dropped connection) is a failed turn in a perfectly good chat.
  let sawEvent = false;
  try {
    q = query({ prompt: channel.iterable, options: opts });
    run.q = q;
    for await (const event of q) {
      lastEventAt = Date.now();
      sawEvent = true;
      lastEventKind = event.type === 'system' ? `system/${event.subtype}` : event.type;

      if (event.type === 'system' && event.subtype === 'init') {
        if (event.session_id && event.session_id !== run.sessionId) {
          // The SDK filed the chat under a different id than the one asked for
          // (it ignored options.sessionId). Follow it: move the run, and point
          // the tabs viewing it, so nothing is left watching an id with no run.
          log('WARN', `SDK reported session ${event.session_id}, expected ${run.sessionId} — re-filing the run`);
          const wasViewed = runtime.lastViewedSessionId === run.sessionId;
          rekey(run, event.session_id);
          if (wasViewed) { runtime.lastViewedSessionId = event.session_id; saveActive(); }
        }
        emit({ type: 'session', id: run.sessionId });
        if (event.model) emit({ type: 'model', model: event.model });
        sessionsChanged();   // the transcript exists now
        // Terminal-only commands (/exit, /statusline …) are dropped here rather
        // than in the browser, so there is one place that knows this is a
        // remote UI — see slash-commands.js.
        const commands = usableSlashCommands(event);
        if (commands) {
          runtime.cachedSlashCommands = commands;
          broadcast({ type: 'slash_commands', commands });
          const hidden = event.slash_commands.length - commands.length;
          vlog(`slash commands: ${commands.length} offered${hidden ? `, ${hidden} terminal-only hidden` : ''}`);
        }
        vlog(`init: session=${event.session_id} model=${event.model}`);
        void reportModelCatalog(q);

      } else if (event.type === 'system' && event.subtype === 'compact_boundary') {
        const m = event.compact_metadata || {};
        log('INFO', `compaction (${m.trigger || 'manual'}): ${m.pre_tokens || '?'} → ${m.post_tokens || '?'} tokens`);
        emit({ type: 'compacted', trigger: m.trigger, preTokens: m.pre_tokens, postTokens: m.post_tokens });
        await reportContextUsage(q);

      } else if (event.type === 'system' && event.subtype === 'session_state_changed') {
        sawStateEvents = true;
        cliState = event.state;
        vlog(`session state: ${event.state}`);
        if (event.state === 'idle') {
          notify('reply', { title: 'Claude finished', message: 'Your reply is ready.' + chatLabel(run) });
          // Idle with nothing left in our queue means every prompt has been
          // answered, even if the CLI folded one pushed mid-turn into the turn
          // already running (one `result`, not two) — so a pushed prompt can
          // never hold the run open for ever.
          if (channel.queued() === 0) resultSeen = true;
          maybeEndRun();
        }

      } else if (event.type === 'system' && event.subtype === 'background_tasks_changed') {
        syncBackgroundTasks(event.tasks);

      } else if (event.type === 'system' && event.subtype === 'task_progress') {
        updateBackgroundTaskProgress(event);

      } else if (event.type === 'system' && event.subtype === 'task_notification') {
        // A background task ending — the chat-visible "background agent
        // finished" chip (see sessions.js lineToItems for the stored-transcript
        // equivalent). Ambient/non-transcript tasks say nothing here either.
        if (!event.ambient && !event.skip_transcript) {
          emit({ type: 'task_notice', taskId: event.task_id, status: event.status, summary: event.summary });
        }

      } else if (event.type === 'assistant') {
        for (const block of (event.message?.content || [])) {
          if (block.type === 'text' && block.text) {
            vlog(`text: ${block.text.length} chars`);
            emit({ type: 'text', text: block.text });
          } else if (block.type === 'tool_use') {
            vlog(`tool_use: ${block.name}`);
            liveToolNames.set(block.id, block.name);
            emit({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
          }
        }

      } else if (event.type === 'user') {
        const content = event.message?.content;
        const originKind = event.origin?.kind;
        // A background task's own notification, or a delivered SubagentHandback
        // report, arriving live — never raw harness XML, never a user bubble.
        // Mirrors sessions.js's lineToItems for the exact same record read back
        // from the stored transcript after a reload.
        if (originKind === 'task-notification') {
          const notificationText = typeof content === 'string' ? content : '';
          const n = parseTaskNotification(notificationText) || {};
          emit({ type: 'task_notice', taskId: n.taskId || null,
            status: n.status || 'completed', summary: n.summary || 'Background task finished' });
        } else if (originKind === 'peer' && typeof event.origin.body === 'string') {
          emit({ type: 'agent_report', from: event.origin.name || event.origin.from || 'background agent',
            text: event.origin.body });
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type !== 'tool_result') continue;
            const raw = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((b) => b.text || '').join('')
                : JSON.stringify(block.content);
            vlog(`tool_result: ${raw.length} chars${block.is_error ? ' (error)' : ''}`);
            // An answered question comes back as an error and must not be
            // rendered as one — see isQuestionAnswer().
            const answered = isQuestionAnswer(liveToolNames.get(block.tool_use_id), !!block.is_error, raw);
            liveToolNames.delete(block.tool_use_id);
            emit({ type: 'tool_result', id: block.tool_use_id, output: truncateOutput(raw),
              isError: !!block.is_error && !answered, answered });
          }
        }

      } else if (event.type === 'rate_limit_event') {
        // Subscription usage-limit telemetry. A 'rejected' five_hour is the
        // auto-continue trigger; warnings are surfaced but ignored.
        const info = event.rate_limit_info || {};
        vlog(`rate_limit: status=${info.status} type=${info.rateLimitType} ` +
          `resetsAt=${info.resetsAt || 'n/a'} util=${info.utilization ?? 'n/a'}`);
        emit({ type: 'rate_limit', status: info.status, rateLimitType: info.rateLimitType,
          resetsAt: info.resetsAt, utilization: info.utilization });
        usageLimits.update(info);   // the 5-hour / 7-day bar, for every tab
        if (info.status === 'rejected' && info.rateLimitType === 'five_hour' && info.resetsAt) {
          limitHit = { resetsAt: info.resetsAt, rateLimitType: info.rateLimitType };
          log('WARN', `usage limit reached (five_hour); resets at ${new Date(info.resetsAt * 1000).toISOString()}`);
        }

      } else if (event.type === 'result') {
        // Not trusted to mean the turn finished: a usage-limit rejection can be
        // followed by a 'result' claiming subtype:'success' (cost $0, 1 turn)
        // before the generator throws for real — confirmed live. `limitHit`, set
        // from the actual rate_limit_event, is what the `finally` block acts on.
        if (runtime.credentialsExpired) {
          runtime.credentialsExpired = false;
          broadcast({ type: 'auth_status', authenticated: true });
        }
        const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
        log('INFO', `result: ${event.subtype} in ${secs}s, ${event.num_turns} turns, ` +
          `$${(event.total_cost_usd || 0).toFixed(4)}`);
        emit({
          type: 'result',
          success: event.subtype === 'success',
          cost: event.total_cost_usd,
          turns: event.num_turns,
          inputTokens: event.usage?.input_tokens ?? 0,
          outputTokens: event.usage?.output_tokens ?? 0,
          cacheReadTokens: event.usage?.cache_read_input_tokens ?? 0,
          cacheWriteTokens: event.usage?.cache_creation_input_tokens ?? 0,
          background: run.backgroundTasks.size > 0,
        });
        // A single streamed query can legitimately emit more than one `result`
        // — confirmed live: once for the foreground turn, then another each
        // time a background task's completion hands control back for a short
        // follow-up turn. Only close the channel once nothing is left running.
        //
        // Before the context-usage round-trip, not after: until maybeEndRun()
        // runs, a run with a background task is still in phase 'turn', and a
        // prompt arriving during that await was taken for a mid-turn prompt —
        // it aborted the run and killed the background task (seen live, with a
        // prompt sent right after the reply).
        resultSeen = true;
        maybeEndRun();
        await reportContextUsage(q);
      }
    }
  } catch (err) {
    if (!abortController.signal.aborted) {
      const message = String(err?.message || err);
      log('ERROR', `query failed after ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${message}`);
      // A usage-limit rejection throws from HERE rather than ending quietly —
      // confirmed live, with wrapped text like "Claude Code returned an error
      // result: You've hit your session limit · resets …". None of that is a
      // fresh failure, so this branch does nothing when `limitHit` is set: the
      // `finally` block covers it, with no stale-session drop and no raw error
      // bubble on top of the notice.
      if (!limitHit) {
        if (isAuthError(message)) {
          // The SESSION is fine — keep it so the conversation resumes after
          // re-login. Dropping it here made a later "continue" start a new,
          // empty session.
          runtime.credentialsExpired = true;
          log('WARN', 'query failed on authentication — prompting re-login');
          broadcast({ type: 'auth_expired', subscription: isSubscriptionAuth() });
        } else if (resuming && !sawEvent) {
          // A genuinely stale resume id — the CLI could not open the chat at
          // all — so the next prompt in it starts fresh. Only then: marking it
          // on any error sent the next message to a brand-new chat with no
          // context after a single overloaded turn (BH-009). (A limit-hit
          // session is not stale either: auto-continue resumes from it.)
          staleSessions.add(run.sessionId);
        }
        emit({ type: 'error', message });
        failed = true;
        notify('stopped', { title: 'Claude stopped', message: message.slice(0, 200) + chatLabel(run) });
      }
    }
  } finally {
    clearInterval(watchdog);
    channel.close();   // idempotent — tidy up on an error/abort path too
    // Only forget the run if it is still this one — a prompt that superseded it
    // has already registered its own under the same id.
    if (runs.get(run.sessionId) === run) runs.delete(run.sessionId);
    const superseded = Boolean(run.superseded);
    // A superseded run says nothing more to the chat: its end arrives after the
    // run that replaced it has started, and 'aborted' / an empty task list would
    // land on THAT run — the UI dropped its working indicator and send state
    // while the new reply was still coming (seen live).
    if (run.backgroundTasks.size) {
      run.backgroundTasks = new Map();
      if (!superseded) emit({ type: 'background_tasks', tasks: [] });
    }
    if (abortController.signal.aborted) {
      log('INFO', `query ${superseded ? 'replaced by a new prompt' : 'aborted by user'} after ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
      if (!superseded) emit({ type: 'aborted' });
    }
    // The run is over, background work and all. A tab kept Stop up through the
    // background phase (BH-012) and has no other way to learn that a run which
    // ended without a further turn is done.
    if (!superseded) emit({ type: 'run_ended' });

    if (!sawStateEvents && !failed && !limitHit && !abortController.signal.aborted && resultSeen) {
      notify('reply', { title: 'Claude finished', message: 'Your reply is ready.' + chatLabel(run) });
    }

    // The new or updated session (and its title) should appear in the list.
    sessionsChanged();

    // Anything the run just created — a new automation, a new entity — should be
    // linkable in the reply that announces it.
    refreshHaLinks().then(() =>
      broadcast({ type: 'ha_links', entities: runtime.haLinks.entities, automations: runtime.haLinks.automations }));

    if (limitHit && !abortController.signal.aborted) {
      notify('stopped', { title: 'Claude hit the usage limit', message: 'The 5-hour limit was reached.' + chatLabel(run) });
      autoContinue.handleLimitHit(limitHit, {
        sessionId: run.sessionId,
        model, effort,
        permissionMode: permissionMode || DEFAULT_PERMISSION_MODE,
        autoAttempts,
      });
    }
  }
}
