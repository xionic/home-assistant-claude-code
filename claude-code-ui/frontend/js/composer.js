/*
 * The message box: sending, stopping, the send button's two states, and the
 * keyboard shortcuts.
 */
import { S } from './state.js';
import { addFiles, attachments, clearAttachments, fileToDataURL } from './attachments.js';
import { SEND_ICON, STOP_ICON, UI_COMMANDS, clearScreen, hideCmdMenu, showHelp, showUsage } from './commands.js';
import { inputForm, permModeSelect, promptInput, sendBtn, statusDot } from './dom.js';
import { openFind } from './find.js';
import { scrollBottom } from './scroll.js';
import { openSessions } from './sessions.js';
import { hideThinking, showThinking } from './thinking.js';
import { appendErrorBubble, appendUserBubble } from './transcript.js';

// ── Input form ─────────────────────────────────────────────────────────────

// While Claude works the button is Stop — unless something is typed, when it
// is Send and the message joins the reply in progress (the server pushes it into
// the running turn; it never stops it). Stop is only ever an empty box's button.
function hasDraft() { return Boolean(promptInput.value.trim() || attachments.length); }

sendBtn.onclick = (e) => {
  if (S.isRunning && !hasDraft()) {
    e.preventDefault();
    S.isRunning = false;
    hideThinking();
    updateSendBtn();
    if (S.ws && S.isConnected) S.ws.send(JSON.stringify({ type: 'abort' }));
  }
};

inputForm.onsubmit = async (e) => {
  e.preventDefault();
  hideCmdMenu();
  const text = promptInput.value.trim();
  const hasAtt = attachments.length > 0;
  if ((!text && !hasAtt) || !S.isConnected) return;

  // UI slash command? handle locally (only when there's no attachment).
  const ui = !hasAtt && UI_COMMANDS.find((c) => '/' + c.name === text);
  if (ui) {
    runUiCommand(ui.name);
    promptInput.value = '';
    localStorage.removeItem('draft');
    resizeTextarea();
    updateSendBtn();
    return;
  }

  // Sent while Claude is working: it joins the running turn (see sendBtn above).
  const joining = S.isRunning;

  // Read the attachments to base64 for upload + the message bubble thumbnails.
  const pending = attachments.slice();
  let payload = [];
  let bubbleAtts = [];
  let readFailed = 0;
  for (const a of pending) {
    let dataUrl = null;
    try { dataUrl = await fileToDataURL(a.file, a.isImage); } catch { dataUrl = null; }
    if (!dataUrl) { readFailed++; continue; }
    // The media type / extension may have changed (e.g. an image re-encoded to JPEG).
    const mt = (dataUrl.match(/^data:([^;]+);/) || [])[1] || a.mediaType || 'application/octet-stream';
    let name = a.name;
    if (a.isImage && /jpeg/.test(mt) && !/\.jpe?g$/i.test(name)) name = name.replace(/\.[^.]+$/, '') + '.jpg';
    payload.push({ name, mediaType: mt, data: dataUrl });
    bubbleAtts.push({ name, isImage: a.isImage, dataUrl });
  }
  if (readFailed) appendErrorBubble(`${readFailed} attachment${readFailed > 1 ? 's' : ''} could not be read and ${readFailed > 1 ? 'were' : 'was'} skipped.`);
  if (!payload.length && !text) { updateSendBtn(); return; }   // nothing usable to send

  const bubble = appendUserBubble(text, undefined, bubbleAtts);
  lastSent = { text, files: pending.map((a) => a.file), bubble };
  scrollBottom(true);   // sending a prompt re-pins to the bottom
  promptInput.value = '';
  localStorage.removeItem('draft');
  clearAttachments();
  resizeTextarea();
  S.isRunning = true;
  S.usage.messages++;
  updateSendBtn();
  if (!joining) showThinking();

  // Only send a model override if the user explicitly picked one; otherwise let
  // the SDK use its default (which it reports back via the 'model' event).
  S.ws.send(JSON.stringify({
    type: 'prompt',
    text,
    attachments: payload.length ? payload : undefined,
    permissionMode: permModeSelect.value,
    model: localStorage.getItem('model') || undefined,
    effort: localStorage.getItem('effort') || undefined,
  }));
};

// What this tab sent last, until the server either runs it or refuses it — so
// a refusal (every chat slot busy) can hand it back rather than losing it.
let lastSent = null;

/**
 * The server refused the last prompt (`run_refused`): nothing was started, so
 * take back the bubble that said it was sent, and put the text and attachments
 * back in the box — unless something new has been typed there meanwhile, which
 * is not ours to overwrite.
 */
export function restoreRefusedPrompt() {
  const sent = lastSent;
  lastSent = null;
  if (!sent) return;
  sent.bubble?.remove();
  if (hasDraft()) return;
  promptInput.value = sent.text;
  if (sent.text) localStorage.setItem('draft', sent.text);
  if (sent.files.length) addFiles(sent.files);
  resizeTextarea();
  updateSendBtn();
}

export function doNewSession() {
  clearScreen();
  S.isRunning = false;
  updateSendBtn();
  if (S.ws && S.isConnected) S.ws.send(JSON.stringify({ type: 'new_session' }));
}

/**
 * Start a new chat. Every route to one goes through here — the button, /new.
 * Nothing is stopped: a chat that is mid-turn carries on in the background and
 * stays in the Sessions list.
 */
export function requestNewSession() {
  doNewSession();
}

export function runUiCommand(name) {
  if (name === 'new')   requestNewSession();
  else if (name === 'clear') clearScreen();
  else if (name === 'usage') showUsage();
  else if (name === 'resume') openSessions();
  else if (name === 'find')  openFind();
  else if (name === 'help')  showHelp();
}

export function resizeTextarea() {
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 200) + 'px';
}

export function updateSendBtn() {
  if (S.isRunning && hasDraft() && S.isConnected) {
    sendBtn.disabled = false;
    sendBtn.innerHTML = SEND_ICON;
    sendBtn.setAttribute('aria-label', 'Send — adds to the reply in progress');
    sendBtn.title = 'Adds to the reply in progress (empty the box to get Stop back)';
    sendBtn.classList.remove('stop');
  } else if (S.isRunning) {
    sendBtn.disabled = false;
    sendBtn.innerHTML = STOP_ICON;
    sendBtn.setAttribute('aria-label', 'Stop');
    sendBtn.title = 'Stop';
    sendBtn.classList.add('stop');
  } else {
    sendBtn.title = '';
    sendBtn.disabled = (!promptInput.value.trim() && !attachments.length) || !S.isConnected;
    sendBtn.innerHTML = SEND_ICON;
    sendBtn.setAttribute('aria-label', 'Send');
    sendBtn.classList.remove('stop');
  }
}

export function setStatus(state) {
  statusDot.className = `status-dot ${state}`;
}

// Auto-scroll only when the user is already pinned to the bottom. If they've
// scrolled up to read or copy something, incoming responses must NOT yank them
// back down. `S.stickToBottom` tracks whether the viewport is at (or near) the
// bottom; it's updated on every user scroll and re-armed when the user sends a
// prompt or the screen is reset. Pass force=true to re-pin explicitly.
