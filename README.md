<img src="claude-code-ui/icon.png" width="84" align="right" alt="Claude">

# Claude Code Chat for Home Assistant

A Home Assistant app that runs **Claude Code as a mobile-friendly chat** in your
browser, with direct access to your Home Assistant configuration and live state.
It's a self-contained chat UI built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)
and running inside HA. It gives you Claude Code's features in a friendlier form
than a terminal app.

Ask it to build an automation, explain why the heating fired at 3am, or tidy up a
dashboard. It can read your config, entity states, history, traces and logs, and
you choose how much it may do without asking.

[![Add app repository to My Home Assistant.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fxionic%2Fhome-assistant-claude-code)

|              Chat              |            Permissions             |           Settings            |
| :----------------------------: | :--------------------------------: | :---------------------------: |
| ![Chat](docs/images/chat.png)  | ![Permissions](docs/images/permission.png) | ![Settings](docs/images/settings.png) |
| Entity names link into HA      | Approve once, or always            | Model, effort, auto-continue  |

<sub>Screenshots use invented demo entities, not a real home.</sub>

## Features

### The chat

- 📱 **Mobile-first UI.** Plain JavaScript with no build step. It works well in the Home Assistant companion app on Android and iOS, and in a phone browser: it fits itself to the visible screen as the address bar and keyboard come and go
- 💬 **Several chats at once.** Switching chats or starting a new one doesn't stop the one that's working; it carries on in the background. Each tab or phone views its own chat. The **Sessions** list shows which chats are working, finishing up or waiting for you. Chats are Claude Code's own sessions (`~/.claude/projects`), so they work with the Claude CLI too
- ✍️ **Send while Claude works.** A message typed while Claude is working joins the reply in progress instead of stopping it. Stop is still there when the box is empty
- 📎 **Attachments.** Add images, photos, PDFs and text files with the paperclip, by pasting a screenshot, or by drag-and-drop. On a phone the picker offers the camera. Large photos (and HEIC) are shrunk before sending; normal-sized images go as they are
- ❓ **Questions and prompts that wait.** When Claude needs a decision it shows the options, one question at a time, with an "Other" box. Questions and permission prompts wait until you answer, even if you close the tab or your phone sleeps. You can set one aside with ✕ to read the chat first
- 🔗 **Links into Home Assistant.** Entity names in replies can be tapped. Each opens its normal more-info dialog in place: a switch gets its toggle, a thermostat its controls, a sensor its history. Automations open in their editor
- 🔔 **Notifications.** Choose one of your `notify.*` services (e.g. the companion app) to be told when a reply finishes or Claude needs you. The server sends the push, so it reaches a phone that has gone to sleep. Each alert also fires a `claude_code_ui_attention` event for your own automations
- 🔎 **Find in chat.** Use the header search, `/find`, or Ctrl/Cmd+F. Long chats open fast: earlier messages load as you scroll up, and Find still searches the whole chat
- ⌨️ **Slash commands** with autocomplete. The app's own are `/new`, `/clear`, `/usage`, `/resume`, `/find` and `/help`. Claude Code's own (e.g. `/compact`) and plugin commands are also offered, but terminal-only ones are hidden
- ⏳ **Live feedback.** You get a working indicator with elapsed time, a stop button and message timestamps. Runs of tool calls fold into one line as they happen. A note shows while a background task is still running

### Model, usage and limits

- 🤖 **Model and effort.** Switch between Fable, Opus, Sonnet and Haiku, and choose how hard it thinks (Low to Max). The list comes from Claude Code, so it shows only the models your account can run
- 📊 **Context and plan usage.** A context meter shows how close the chat is to auto-compaction. With a Claude subscription, a line above the message box shows your 5-hour and weekly usage (e.g. `5h 15% · week 19%`). It turns amber at 75% and red at 90%
- ♻️ **Auto-continue on usage limit** *(optional)*. If the 5-hour limit interrupts a reply, the chat resumes on its own when the limit resets. This survives an app or HA restart

### Working with Home Assistant

- 🧠 **Knows your setup.** Each session starts with your HA version, an entity summary, installed apps, recent errors and open Repairs already in Claude's context
- 🔧 **One tool for live HA access: `ha-tools`.** It covers states, service calls, templates, registries (labels, entity renames, devices, config entries), history and statistics, automation **and script** traces (including what is running now and which step a run is waiting on), dashboards, Repairs, HTTP settings and logs. It authenticates with the app's `$SUPERVISOR_TOKEN`, so **there's no token to set up**. See [below](#how-claude-talks-to-home-assistant)
- ✅ **Safe config edits.** `ha-tools config-check` finds the per-entity errors HA only logs. `ha-tools reload` applies a change without a restart and can check the new entity really appeared
- 🔌 **ESPHome** *(optional)*. With `enable_esphome` on, Claude can validate, compile, OTA-flash and stream logs for your ESPHome devices. It uses **its own ESPHome toolchain** inside this app, not the ESPHome app's, but works on the same device configs in `/config/esphome`

### Control and safety

- 🔐 **Permission modes.** Choose Ask, Plan, Auto (a model classifier decides), Accept edits or Bypass, and switch mid-reply. On a prompt, **Always** stops it asking again for that kind of call
- 🛑 **No surprise restarts.** Anything that would restart or stop Home Assistant, or reboot the host, always asks you first, in every mode including Bypass and Auto
- 🗂️ **Other apps' configs stay closed** unless you turn on `allow_addon_configs`. Your claude.ai connectors (Gmail, Drive, Calendar…) are switched off in this app
- 🔒 **HA ingress auth.** Home Assistant protects the app, and there's no separate login. Your Claude sign-in (subscription or API key) is kept across restarts
- 🏗️ **Multi-arch.** It runs on aarch64 and amd64 and installs from a **prebuilt image**, so nothing is built on your Pi

## Installation

Requires **Home Assistant OS** (or Supervised) with **Supervisor 2026.07 or
newer**. Apps aren't available on Core or Container installs.

Click the badge above to add the repository to your Home Assistant in one step, then
install **Claude Code Chat** (formerly *Claude Code UI*) from the App store. Or do it manually:

1. In Home Assistant, go to **Settings → Apps**, and select **Install app**
2. In the top-right corner, select the three-dots menu → **Repositories**
3. Add `https://github.com/xionic/home-assistant-claude-code` and select **Add**, then close the dialog
4. Find **Claude Code Chat** in the App store and install it. It pulls a prebuilt image, so there's no long local build
5. Start it, open the UI, and sign in with your Anthropic account (or set an API key in the options)

Upgrading from *Claude Code UI*: it's the same app under a new name. It updates in
place and keeps your settings, chats, ingress link and the `claude_code_ui_attention` event.

## Configuration

### App options

These are set on the app's **Configuration** tab in Home Assistant.

| Option | Default | Description |
|--------|---------|-------------|
| `anthropic_api_key` | `""` | Optional. Use an API key instead of signing in with a Claude subscription |
| `default_permission_mode` | `ask` | Permission mode for new chats: `ask`, `plan`, `auto`, `acceptEdits` or `bypass`. You can still change it per chat |
| `max_concurrent_chats` | `3` | How many chats may be working at once (1–10). Each running chat is its own Claude Code process and uses memory, so lower this on a small device. A message that would go over the limit is refused with a note rather than started |
| `ha_smart_context` | `true` | Build a context file each session (HA version, entity summary, apps, recent errors, Repairs, tool reference) so Claude understands your setup |
| `allow_addon_configs` | `false` | Let Claude read and edit **other apps'** config folders under `/addon_configs`. While off, any tool call touching that path is blocked, in every permission mode |
| `enable_esphome` | `false` | Install **this app's own** ESPHome CLI so Claude can validate, compile, OTA-flash and stream logs, working on your device configs in `/config/esphome`. It's separate from the ESPHome app (see the note below). The first time you turn it on, the toolchain installs in the background, which takes a few minutes |
| `verbose_logging` | `false` | Log every event (each text chunk, tool call, result and context update) to the app log, to diagnose a chat that seems to hang. Milestones (query start and end, compaction, stalls, errors) are always logged |
| `debug` | `false` | Turns on `/diag` troubleshooting endpoints on the app network. One of them runs any prompt with all tools auto-approved. They need a long-lived access token from an **admin** user (`Authorization: Bearer <token>`). Leave this off unless you're debugging |

> **Note on ESPHome:** `enable_esphome` installs a **separate, self-contained ESPHome toolchain inside this app** (in `/data`). It does **not** use or depend on the official ESPHome app. Both just read and write the same device YAML in `/config/esphome`, so you can keep editing in the ESPHome dashboard while Claude compiles and flashes with its own copy. Because it's a separate install, it has its own compile cache (so the first build is slow) and its own version, which can drift from the ESPHome app's. Its build caches are left out of backups, and compiles run at low CPU and disk priority so they can't starve the host.

### In-app settings

The ⚙ panel in the chat holds settings that apply as you use it:

- **Model** and **Effort**: which Claude model, and how long it thinks before answering
- **Auto-continue on limit**: resume a chat when the 5-hour limit resets (subscription only; the weekly limit isn't auto-resumed)
- **Notify**: a `notify.*` service, and whether to push **when a reply finishes** and/or **when Claude needs me**. Nothing is pushed while a tab is open and visible, and the notification clears itself once you answer. Every alert also fires a `claude_code_ui_attention` event

## How Claude talks to Home Assistant

Claude runs `ha-tools`, a command-line tool built into the app, plus the
Supervisor REST API. Everything is authenticated automatically with
`$SUPERVISOR_TOKEN`. `ha-tools --help` lists every command, and each command has
its own `--help` with examples. In outline:

- **Entities and services:** `state`, `states-filter`, `template`, `call`, `fire-event`, `services`, `compare`, `device-health`
- **Registries:** `entities`, `devices`, `areas`, `entries`. To change them: `label` (create, add, remove), `entity` (rename the entity_id, set the friendly name, remove), `device remove`, and `reload-entry` (reload one integration and report whether it loaded)
- **Automations and scripts:** `running` shows what is executing right now and for how long, and `trace-stuck script.x` shows which step an unfinished run is waiting on. `trace-summary`, `trace-timeline` and `traces` read the traces of automations and scripts alike. `trace-watch` waits for an automation to actually fire and reports what happened, including runs its conditions blocked. `automation` shows what HA has loaded next to the matching block in `automations.yaml`
- **Change and verify:** `config-check` validates the config and reports the file, line and key of per-entity errors. `reload` applies it without restarting HA (`--expect <entity_id>` checks the entity really appeared)
- **History:** `history`, `stats`, `logbook`, and `timeline`, which merges several entities' state changes onto one clock (`--between 22:00-07:00`). That's how most automation timing bugs get found
- **Dashboards:** `lovelace list | get | save | create | delete` over the WebSocket API
- **Home Assistant itself:** `repairs` lists Settings → Repairs. `http show | set` reads and changes the HTTP server settings, which moved out of `configuration.yaml` in HA 2026.8. `ws` sends any raw WebSocket command
- **Logs:** `logs` reads the Core, Supervisor, host or any app's log from the journal
- **Live:** `monitor` and `monitor-multi` watch state changes for a set time

Times are printed in your Home Assistant timezone with an explicit offset, and
the app's own clock uses that timezone too. `--json` gives one line,
`{"success":…,"data":…}`, where `success` always matches the exit code.

Claude also reads and edits your `/config` YAML directly. A plugin hook checks
YAML syntax before a config file is saved.

All of this runs as ordinary Bash calls, so it **follows your chosen permission
mode**. There is no MCP server: an early experiment was dropped because MCP tool
calls bypassed the permission prompts.

### Safety rails

- **Restarts always ask.** A command that would restart or stop Home Assistant, reboot the host, or apply `ha-tools http set` (which restarts HA) shows a permission prompt in every mode. Switching modes doesn't answer it for you. Claude is told to prefer a reload, and to leave when to restart up to you
- **`.storage` and the database.** Claude is told never to edit `/config/.storage/*` or the recorder database without asking. Those files bypass HA's validation and corrupt easily. It also asks before reading an integration's stored credentials
- **Other apps' configs** under `/addon_configs` are blocked unless `allow_addon_configs` is on
- **claude.ai connectors** from your account are switched off, because their tools would skip the permission prompts

## Architecture

```
browser ⇄ WebSocket ⇄ server/index.js ⇄ @anthropic-ai/claude-agent-sdk (one Claude Code process per running chat)
                          │
                          └── server/lib/   sessions · runs · permissions & restart guard · dialogs
                                            auto-continue · usage limits · notifications · uploads · /diag

Claude Code ── Bash ──► ha-tools            (scripts/ha-tools.cjs + commands/*.cjs; logs via journald)
            ── plugins/homeassistant-config (skill, YAML pre-save hook, ha-suggestions subagent)
            ── plugins/esphome              (skill + esphome CLI, when enable_esphome is on)
            ── ~/.claude/projects/*.jsonl   (Claude Code's own session store)

HA Supervisor → Ingress proxy → port 7681 → chat UI   (no port is published; ingress is the only way in)
```

The frontend is plain ES modules (`claude-code-ui/frontend/`), served as they are,
with no build step. `run.sh` prepares `/data`, writes the HA context file and starts
the server. Developer notes are in [`claude-code-ui/CLAUDE.md`](claude-code-ui/CLAUDE.md),
and changes in each release are in the [changelog](claude-code-ui/CHANGELOG.md).

## Credits

- [heytcass/home-assistant-addons](https://github.com/heytcass/home-assistant-addons): the original Claude Terminal app and the HA integration patterns that the context generation is adapted from (MIT)
- [schoolboyqueue](https://github.com/schoolboyqueue/home-assistant-blueprints): the `ha-ws-client` Go binary this app used to download. Its commands were ported into `ha-tools` (MIT, see `claude-code-ui/scripts/commands/NOTICE`)
- [Anthropic](https://www.anthropic.com): Claude and the Claude Agent SDK

## License

See [LICENSE](LICENSE). HA integration scripts in `claude-code-ui/scripts/` are
adapted from [heytcass/home-assistant-addons](https://github.com/heytcass/home-assistant-addons)
under the MIT license; original copyright remains with that project.
