/*
 * The WebSocket: connecting, reconnecting, authentication, and the dispatch of
 * every message the server sends.
 */
import { S } from './state.js';
import { appendLimitNotice, hideAcBanner, refreshBgTasksStrip, showAcBanner } from './banners.js';
import { clearScreen } from './commands.js';
import { restoreRefusedPrompt, setStatus, updateSendBtn } from './composer.js';
import { closePermission, dropDialog, reconcilePending, resetPending, showPermissionPrompt, showUserDialog } from './dialogs.js';
import { autoContinueToggle, loginBtn, loginCodeForm, loginCodeInput, loginDesc, loginScreen, loginTitle, loginUrlEl, loginUrlSect, loginWaiting, modelSelect, permModeSelect, sessionsPanel, wsUrl } from './dom.js';
import { relinkRenderedBubbles } from './links.js';
import { announcePresence, applyNotifyState, attentionCue, showNotifyTestResult } from './notify.js';
import { applyModelCatalog, ensureModelOption, updateCtxHint } from './model.js';
import { handleSearchResults, renderSessions, updateSessionsBadge } from './sessions.js';
import { showFind } from './find.js';
import { setAutoContinueSupported } from './settings.js';
import { hideThinking, showThinking } from './thinking.js';
import { appendAgentReport, appendAssistantText, appendCompactedDivider, appendErrorBubble, appendInfoLine, appendResultLine, appendTaskNotice, appendToolResult, appendToolUse, appendUserBubble, endToolGroup, renderHistory } from './transcript.js';
import { updateUsageLimits } from './usage-limits.js';

// ── WebSocket ─────────────────────────────────────────────────────────────

export function connect() {
  S.ws = new WebSocket(wsUrl);

  S.ws.onopen    = () => { S.isConnected = true;  setStatus('connected'); announcePresence(); };
  S.ws.onclose   = () => { S.isConnected = false; S.isRunning = false; setStatus('disconnected'); updateSendBtn(); setTimeout(connect, 3000); };
  S.ws.onerror   = () => S.ws.close();
  S.ws.onmessage = (e) => handleServerMessage(JSON.parse(e.data));
}

export function setAuthenticated(authenticated) {
  if (authenticated) {
    loginScreen.classList.add('hidden');
  } else {
    loginScreen.classList.remove('hidden');
    // Default (first-time / signed-out) copy; showReauth() overrides for expiry.
    loginTitle.textContent = 'Connect to Anthropic';
    loginDesc.textContent = 'Sign in to your Anthropic account to use Claude.';
    loginBtn.classList.remove('hidden');
    loginUrlSect.classList.add('hidden');
    loginCodeForm.classList.add('hidden');
    loginWaiting.classList.add('hidden');
    loginBtn.disabled = false;
    loginBtn.textContent = 'Sign in with Anthropic';
  }
}

// Credentials expired (or were rejected) mid-use — surface the login screen with
// a re-auth message so there's a clear button to sign in again.
export function showReauth(subscription) {
  setAuthenticated(false);
  if (subscription === false) {
    // API-key auth: a device-flow login won't help, so point at the option.
    loginTitle.textContent = 'Authentication failed';
    loginDesc.textContent = 'Your Anthropic API key was rejected — check it in the app options.';
    loginBtn.classList.add('hidden');
  } else {
    loginTitle.textContent = 'Session expired';
    loginDesc.textContent = 'Your Claude sign-in has expired. Sign in again to continue.';
  }
}

loginBtn.onclick = () => {
  loginBtn.disabled = true;
  loginBtn.textContent = 'Opening…';
  S.ws.send(JSON.stringify({ type: 'auth_login' }));
};

loginCodeForm.onsubmit = (e) => {
  e.preventDefault();
  const code = loginCodeInput.value.trim();
  if (!code) return;
  S.ws.send(JSON.stringify({ type: 'auth_code', code }));
  loginCodeForm.classList.add('hidden');
  loginWaiting.classList.remove('hidden');
};

// Messages about one chat. Several run at once, and a tab is told only about the
// one it is viewing — but a tab that has just switched can still have an event for
// the chat it left in flight, and that must not land in the new one's transcript.
const SESSION_SCOPED = new Set([
  'text', 'tool_use', 'tool_result', 'result', 'context_usage', 'compacted', 'task_notice',
  'agent_report', 'background_tasks', 'aborted', 'run_started', 'run_ended', 'error', 'user', 'model', 'rate_limit',
  'permission_request', 'permission_resolved', 'user_dialog', 'user_dialog_cancelled',
  'auto_continue_pending', 'auto_continue_resuming', 'auto_continue_cancelled',
  'auto_continue_gaveup', 'limit_notice', 'limit_offer', 'limit_offer_cleared',
]);

export function handleServerMessage(msg) {
  if (msg.sessionId !== undefined && SESSION_SCOPED.has(msg.type) && msg.sessionId !== S.viewSessionId) return;
  switch (msg.type) {
    case 'connected': break;
    case 'session':
      S.viewSessionId = msg.id || null;
      // The chat on screen couldn't be reopened, so this message began a new
      // one: without a word here it looks like the same conversation continuing.
      if (msg.replaced) appendInfoLine('That chat couldn’t be reopened, so this message started a new one.');
      break;

    case 'config':
      // Server-provided default permission mode for new chats. The user's own
      // saved choice (localStorage) always wins.
      if (!localStorage.getItem('permMode') && msg.defaultPermMode) {
        permModeSelect.value = msg.defaultPermMode;
      }
      // Auto-continue state is server-owned (persisted in /data), so the server
      // is the source of truth — just reflect it.
      if (msg.autoContinue != null) autoContinueToggle.checked = !!msg.autoContinue;
      setAutoContinueSupported(msg.autoContinueSupported !== false);
      break;

    case 'notify_state':
      applyNotifyState(msg);
      break;

    case 'notify_test':
      showNotifyTestResult(msg);
      break;

    case 'auth_status':
      setAuthenticated(msg.authenticated);
      break;

    case 'auth_expired':
      showReauth(msg.subscription);
      break;

    case 'slash_commands':
      S.pluginCommands = Array.isArray(msg.commands) ? msg.commands : [];
      break;

    case 'models':
      // The SDK's own model catalog — account-filtered, same list the CLI's
      // /model picker uses. Rebuilds the dropdown; the static options in
      // index.html are only the fallback shown before the first turn.
      applyModelCatalog(msg.models);
      break;

    case 'ha_links': {
      // Entity/automation link targets. These usually land just after the
      // history replay, so re-render already-rendered bubbles to pick up links.
      const had = S.haEntities.size;
      S.haEntities = new Set(Array.isArray(msg.entities) ? msg.entities : []);
      S.haAutomationIds = msg.automations || {};
      if (!had && S.haEntities.size) relinkRenderedBubbles();
      break;
    }

    case 'model':
      // The model actually in use, reported by the SDK init event
      if (msg.model) {
        ensureModelOption(msg.model);
        if (!localStorage.getItem('model')) modelSelect.value = msg.model;
      }
      break;

    case 'sessions':
      S.sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
      S.viewSessionId = msg.activeId || null;
      updateSessionsBadge();
      if (!sessionsPanel.classList.contains('hidden')) renderSessions();
      break;

    case 'sessions_search':
      handleSearchResults(msg);
      break;

    case 'history':
      // A different chat from the one on screen: what was waiting on an answer
      // belonged to that one. (The same chat again — a reconnect — keeps it, so a
      // question set aside stays set aside.)
      if ((msg.sessionId || null) !== S.viewSessionId) resetPending();
      else if (Array.isArray(msg.pending)) reconcilePending(msg.pending);
      // A usage-limit banner belongs to the chat that hit the limit. The server
      // replays it right behind this history if this is that chat, so clear
      // whatever another chat left up rather than let it follow us here (BH-004).
      S.limitOffer = null;
      hideAcBanner();
      S.viewSessionId = msg.sessionId || null;
      renderHistory(msg.items || [], msg.sessionId || null);
      // Opened from a search: land on what was searched for.
      if (S.pendingFind) { const t = S.pendingFind; S.pendingFind = null; showFind(t); }
      S.isRunning = !!msg.running;
      // A run in its background phase is still running (Stop reaches it) but
      // Claude isn't replying, so no "Working…" — the strip says what's going
      // on. The same as the live view after that turn's result (BH-012).
      if (S.isRunning && !msg.background) showThinking();
      // The task list itself follows right behind, in the same greeting burst
      // (see ws-protocol.js's greet()) — this just avoids a flash of "nothing
      // running" in between for a run that is backgrounded.
      if (!msg.background) { S.backgroundTasks = []; refreshBgTasksStrip(); }
      updateSendBtn();
      break;

    case 'background_tasks':
      S.backgroundTasks = msg.tasks || [];
      refreshBgTasksStrip();
      break;

    case 'task_notice':
      appendTaskNotice(msg);
      break;

    case 'agent_report':
      appendAgentReport(msg);
      break;

    case 'cleared':
      S.viewSessionId = null;
      resetPending();
      S.limitOffer = null;     // a new chat has hit no limit (see 'history')
      hideAcBanner();
      clearScreen();
      S.isRunning = false;
      S.backgroundTasks = [];
      refreshBgTasksStrip();
      updateSendBtn();
      break;

    case 'user':
      // A prompt sent from another connected client/tab
      appendUserBubble(msg.text, undefined, msg.attachments);
      break;

    case 'auth_url':
      // A login is in progress — make sure the login screen is up (it may be a
      // replay after a mid-login reconnect) and show the URL + code box.
      loginScreen.classList.remove('hidden');
      loginBtn.disabled = true;
      loginBtn.textContent = 'Waiting for sign-in…';
      loginUrlSect.classList.remove('hidden');
      loginUrlEl.href = msg.url;
      loginUrlEl.textContent = msg.url;
      loginCodeForm.classList.remove('hidden');
      loginCodeInput.focus();
      break;

    case 'text':
      hideThinking();
      appendAssistantText(msg.text);
      break;

    case 'tool_use':
      hideThinking();
      S.lastAssistantBubble = null;
      appendToolUse(msg.id, msg.name, msg.input);
      break;

    case 'tool_result':
      appendToolResult(msg.id, msg.output, msg.isError, msg.answered);
      // Still running → Claude is deciding its next step
      if (S.isRunning) showThinking();
      break;

    case 'permission_request':
      hideThinking();
      attentionCue('Claude needs permission', msg.title || `Allow ${msg.toolName}?`);
      showPermissionPrompt(msg);
      break;

    case 'permission_resolved':
      // The server resolved this prompt without this tab's input: the mode was
      // switched to Bypass/Accept edits mid-run, it was answered on another
      // tab, or the run itself ended. closePermission() drops it from the
      // queue whether or not it was the one currently on screen — a prompt
      // queued behind another, resolved before its turn ever came, must not
      // pop up stale once it would have been shown.
      closePermission(msg.id);
      break;

    case 'result':
      hideThinking();
      S.lastAssistantBubble = null;
      appendResultLine(msg);
      S.usage.turns       += msg.turns       || 0;
      S.usage.cost        += msg.cost        || 0;
      S.usage.inputTokens  += msg.inputTokens  || 0;
      S.usage.outputTokens += msg.outputTokens || 0;
      S.usage.cacheReadTokens  += msg.cacheReadTokens  || 0;
      S.usage.cacheWriteTokens += msg.cacheWriteTokens || 0;
      // A background task still running keeps the run open: Stop stays, until
      // a later result or 'run_ended' (BH-012).
      S.isRunning = !!msg.background;
      updateSendBtn();
      if (!msg.background) attentionCue('Claude finished', 'Your reply is ready.');
      break;

    // The chat's run is over (its background work included). Normally a
    // result has already said so; this covers a run that ends with no
    // further turn once its last background task is done.
    // A run began on this chat (from this tab or another). It follows any
    // run_ended for the run before it, so a prompt sent as that one finished
    // ends up with Stop, not stranded without it.
    case 'run_started':
      if (!S.isRunning) { S.isRunning = true; showThinking(); }
      updateSendBtn();
      break;

    case 'run_ended':
      hideThinking();
      S.isRunning = false;
      updateSendBtn();
      break;

    case 'context_usage':
      S.ctxUsage = {
        totalTokens: msg.totalTokens || 0,
        maxTokens: msg.maxTokens || 0,
        autoCompactThreshold: msg.autoCompactThreshold || 0,
        autoCompactEnabled: !!msg.autoCompactEnabled,
      };
      updateCtxHint();
      break;

    case 'compacted':
      appendCompactedDivider(msg);
      break;

    case 'usage_limits':
      S.usageLimits = { fiveHour: msg.fiveHour, sevenDay: msg.sevenDay, at: msg.at };
      updateUsageLimits();
      break;

    case 'user_dialog':
      hideThinking();
      attentionCue('Claude has a question', msg.payload?.questions?.[0]?.question || 'Waiting for your answer');
      showUserDialog(msg);
      break;

    case 'user_dialog_cancelled':
      // Answered on another tab, or the turn was stopped — either way there's
      // nothing left to answer here.
      dropDialog(msg.id);
      break;

    case 'run_refused':
      // Every chat slot is busy — nothing was started. Say so, and give the
      // unsent text back rather than losing it.
      hideThinking();
      restoreRefusedPrompt();
      appendErrorBubble(msg.message);
      S.isRunning = false;
      updateSendBtn();
      break;

    case 'error':
      hideThinking();
      S.lastAssistantBubble = null;
      appendErrorBubble(msg.message);
      S.isRunning = false;
      updateSendBtn();
      break;

    case 'aborted':
      hideThinking();
      S.lastAssistantBubble = null;
      endToolGroup();
      S.isRunning = false;
      S.backgroundTasks = [];
      refreshBgTasksStrip();
      updateSendBtn();
      break;

    case 'auto_continue_state':
      autoContinueToggle.checked = !!msg.enabled;
      if (msg.supported != null) setAutoContinueSupported(!!msg.supported);
      if (!msg.enabled) hideAcBanner();
      break;

    case 'auto_continue_pending':
      S.limitOffer = null;
      showAcBanner(msg.resetsAt, msg.rateLimitType, msg.attempts);
      break;

    case 'auto_continue_cancelled':
      hideAcBanner();
      break;

    case 'limit_notice':
      appendLimitNotice(msg);
      break;

    case 'limit_offer':
      // A S.usage limit stopped the run and nothing is scheduled. Say when it
      // lifts, and offer to have the chat pick itself up then.
      S.limitOffer = { resetsAt: msg.resetsAt, supported: msg.supported !== false };
      showAcBanner(msg.resetsAt, msg.rateLimitType, 0, true);
      break;

    case 'limit_offer_cleared':
      S.limitOffer = null;
      hideAcBanner();
      break;

    case 'auto_continue_resuming':
      hideAcBanner();
      appendInfoLine('⏳ Usage limit reset — continuing automatically…');
      S.isRunning = true;
      updateSendBtn();
      showThinking();
      break;

    case 'auto_continue_gaveup':
      hideAcBanner();
      appendErrorBubble('Auto-continue stopped — still rate-limited after several attempts. Try again later.');
      S.isRunning = false;
      updateSendBtn();
      break;

    case 'rate_limit':
      // Live utilization telemetry; the banner is driven by the pending/cancel
      // messages, so nothing to render here for now.
      break;
  }
}
