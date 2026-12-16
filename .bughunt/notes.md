# Bug hunting Claude Code Chat (claude-code-ui/)

## Never
- The real app on the HA box (192.168.1.10, ingress, container port 7681), its
  `/data`, or its Claude credentials. No `tools/deploy-to-ha.sh`, no `npm run test:live`.
- The real Agent SDK. The hunt instance loads `.bughunt/stub/hunt-sdk.mjs` in
  its place; nothing here should ever need a real turn.
- `SUPERVISOR_TOKEN` / HA tokens: the instance has none, and HA URLs point at
  127.0.0.1:9 (refused) so nothing can reach Home Assistant.

## Costs money or reaches a person — ask first
- A real agent turn (the live suite's `--with-agent`, `/diag/query`) — tokens.
- Notifications go through `notify.<service>` on HA; with no Supervisor in the
  hunt instance they fail harmlessly, but never point it at a real HA.

## Driving the stub
The reply is decided by the prompt (see the header of `stub/hunt-sdk.mjs`):
`!tool Bash {"command":"ls"}`, `!tools 5`, `!ask`, `!slow 20`, `!bg 10`,
`!limit`, `!usage 80 40`, `!throw msg`, `!long 500`, `!html`, `!compact`,
`!steps [...]`; anything else is echoed back as `**Echo** (N chars):`. It
writes the transcript to the CLI store like the real CLI, so reload, restart,
the sessions list and search all read real files.

## Where the invariants are
- `claude-code-ui/CLAUDE.md` — Conversation Persistence (per-tab view, cap,
  joining a running run), Background Tasks (race windows), Permission Modes
  (live switching), Interactive Tools (questions/prompts wait forever, any tab
  answers, set-aside), Auto-continue, Chat UI notes (folding, long chats,
  search, viewport).

## Harness lessons
- **Enter is a newline in the composer.** Ctrl+Enter or `#send-btn` sends.
- A newly connected tab opens on the last-viewed chat (`active-session.json`),
  so a journey must click `#new-session-btn` first, or it lands in whatever the
  previous journey left on screen.
- `ws` comes from `claude-code-ui/node_modules` (the adapter's `j.ws()`); a
  probe in /tmp has to `createRequire` from `claude-code-ui/package.json`.
- **Offline emulation (`page.offline`) does not drop an open WebSocket.** To
  simulate a phone losing its socket, wrap `WebSocket` with
  `Page.addScriptToEvaluateOnNewDocument` and close it by hand (see
  `journeys/answered-elsewhere-while-away.journey.mjs`).
- **A refused/limit test leaves state behind**: `auto-continue.json` keeps the
  offer, and the banner shows on whichever chat opens next (BH-004). Start
  journeys with `#new-session-btn` and don't assert "no banner" elsewhere.
- **BH-006's journey kills the server** and restarts it in `finally`; keep that
  if you edit it, or every later journey in the run fails.
