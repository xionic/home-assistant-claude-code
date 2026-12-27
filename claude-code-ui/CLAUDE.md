# Claude Code Chat — Home Assistant App

A browser-based Claude Code interface running as an HA app. Provides a chat UI backed by the Claude Agent SDK with direct access to Home Assistant config and state.

## Naming — display name vs identifiers

The app was renamed from "Claude Code UI" to **Claude Code Chat**. Only the
*display* name changed (`name:` in config.yaml, repository.yaml, page title, docs,
logs, notification title). **Do not rename the identifiers** — doing so is a new
app to Home Assistant and breaks every install: `slug: claude-code-ui` (keys the
`/data` volume, options, ingress URL and `local_claude-code-ui`), the image
`ghcr.io/xionic/claude-code-ui`, the `claude-code-ui/` directory, the notification
tag, and the `claude_code_ui_attention` event (users' automations listen for it).

An installed app keeps showing its **old** name until the next version update.
The Supervisor copies the store's metadata into the installed record only on
install or update. `rebuild` and `ha store reload` don't do it: the store
listing says "Claude Code Chat" while `ha apps info` still says "Claude Code UI".

## Read before you touch

Detail lives in `.claude/docs/` **at the repo root** (one level above this file).
Read the matching file before editing that area: most entries exist because
something broke. A section named in **bold** in any of these files is in one of them.

| Touching | Read |
|---|---|
| copying to the HA box by hand, `ha` over SSH, rebuild errors | `deploy.md` |
| `ha-tools`, `scripts/commands/`, traces, time handling, HA logs | `ha-tools.md` |
| `/diag`, the admin-token guard, MCP and connectors, `/addon_configs` | `diagnostics-and-mcp.md` |
| sessions, runs, permission modes, background tasks, questions and permission prompts, compaction, "chat hangs" | `chats-and-runs.md` |
| the model picker, auto-continue, usage limits, notifications | `models-limits-notifications.md` |
| transcript rendering, viewport, scrolling, chat search | `chat-ui.md` |

## Architecture

```
browser  ←→  WebSocket  ←→  server/lib/  ←→  @anthropic-ai/claude-agent-sdk
                                  ↓
                          ha-tools (this app's one CLI: states, services, registries,
                            history, automation & script traces, running work,
                            dashboards, logs)
                          plugins/homeassistant-config/
```

- **`server/index.js`** — the composition root; wires `server/lib/` together and listens
- **`server/lib/`** — one module per concern (see **Server layout** below)
- **`frontend/app.js`** — the browser composition root; `frontend/js/` holds the modules (see **Frontend layout**)
- **`run.sh`** — App entrypoint; initialises `/data` environment, runs context generation, starts Node
- **`plugins/homeassistant-config/`** — Local plugin with SKILL.md and pre-save YAML validation hook
- **`scripts/`** — `ha-context.sh` (writes the generated HA context to `~/.claude/ha-context.md`), `browser-capture.sh` (auth flow URL capture), and the `ha-tools` helper suite:
  - `ha-tools.sh` — dispatcher; the single entry point (see below)
  - `ha-tools.cjs` — the dispatcher: one command table loaded from `commands/`, one generated `--help`
  - `commands/*.cjs` — every command: `basic` (states, services, templates), `registry` and `registry-edit` (labels, entity/device edits, config entries), `history` (history / stats / timeline / logbook …), `monitor`, `automation` (automation, config-check, reload), `lovelace`, and `traces` (automation **and script** traces, `running`, `trace-stuck`, `trace-watch`); see **ha-tools** below
  - `lib/ha-ws.cjs` — shared connect/auth/request client (and subscriptions)
  - `lib/ha-args.cjs`, `lib/ha-output.cjs`, `lib/ha-command.cjs` — argument parsing, the three output shapes, and the `--help`/usage/clock wrapper every `commands/*.cjs` command gets
  - `lib/ha-trace.cjs` — pure trace helpers (config-at-path, open steps, breadcrumbs), unit-tested
  - `lib/ha-time.cjs` — one clock for all output (see "Time" below)
  - `lib/ha-rest.cjs` — the few Supervisor REST endpoints with no WebSocket equivalent
  - `lib/ha-log-scan.cjs` — pure helpers for reading the errors HA logs about itself during an operation
  - `ha-logs.sh` — Supervisor journald log reader, reached as `ha-tools logs` (the one command that is not Node)

### Server layout

`server/index.js` is a composition root and nothing else: it wires the modules,
loads the persisted state, and listens. Everything with behaviour lives in
`server/lib/`, one module per concern.

| Module | Owns |
|---|---|
| `config.js` | every environment variable and derived path |
| `state.js` | the mutable values that span the process (`runtime`) |
| `runs.js` | the runs in flight, one per chat (`runs`), the cap check, `abortRun()`, and the "sessions list changed" signal |
| `broadcast.js` | connected sockets, `send()` / `broadcast()` (everyone) / `toSession()` (the tabs viewing one chat) |
| `auth.js` | credentials, auth-error detection, the device-login flow |
| `sessions.js` | Claude Code's on-disk transcript store, and reading it |
| `search.js` | searching every chat (see **Chat UI notes**) |
| `dialogs.js` | AskUserQuestion interception and pending questions |
| `permissions.js` | the `/addon_configs` guard and `canUseTool` |
| `auto-continue.js` | scheduling and firing a resume after a usage limit |
| `run-query.js` | one turn: SDK options in, wire events out |
| `ws-protocol.js` | the greeting, each tab's view of its chat (`sendView`), the per-tab sessions list, and a dispatch table of client messages |
| `diag.js` | the `/diag` routes (registered only when `debug` is on) |
| `ha-auth.js` | the HA admin-token guard those routes sit behind |
| `usage-limits.js` | the subscription's 5-hour / 7-day usage, folded from each turn's `rate_limit_event` (see **Usage limits**) |
| `atomic-write.js` | `writeFileAtomic()` — temp + fsync + rename, for every state file under `/data` |
| `uploads.js`, `ha-links.js`, `mcp.js`, `exec.js`, `log.js` | attachments, entity link targets, MCP hygiene, shelling out, logging |

Rules that keep it readable: **no top-level side effects** beyond pure
constants (the composition root does the starting); anything genuinely shared
and mutable goes on `runtime` in `state.js` rather than becoming another
file-scope `let`; and the module graph is **one-way** — `run-query` imports
`auto-continue`, and the resume runner is injected back at startup rather than
closing the cycle.

**Adding a `COPY` to the Dockerfile:** `server/lib/` is copied as a directory.
A new top-level file under `server/` needs its own `COPY` line, and
`ARG SCRIPTS_VER` must be bumped or Docker will serve the cached layer.

### Frontend layout

`frontend/app.js` is likewise a composition root; the modules are in
`frontend/js/`, loaded with `<script type="module">`. **There is no build step
and there should not be one** — the files are served straight from the
container and loaded through the ingress, and relative module specifiers
resolve correctly there.

`marked.min.js` stays a classic `<script>` before the module (it sets a
global; classic scripts run before deferred modules).

The one thing to know before editing: an ES module's exported binding is
**read-only in the importing module**, so a value more than one module writes
cannot be an exported `let`. Those live on the `S` object in `js/state.js`.
Anything only one module touches stays a plain `let` in that module — do not
add to `S` reflexively.

## Deploying to a Home Assistant box

```bash
tools/deploy-to-ha.sh              # copy + rebuild
tools/deploy-to-ha.sh --prune      # ...and list files on the box that no longer exist locally
tools/deploy-to-ha.sh --live       # ...and run the live smoke suite afterwards
tools/deploy-to-ha.sh --no-rebuild # copy only
```

It lives outside `claude-code-ui/` on purpose — CI triggers on
`claude-code-ui/**`, and editing a deploy script should not queue an image
build. The manual sequence is still documented in `.claude/docs/deploy.md`;
the script exists because that sequence has traps in it (chiefly: copying the
repo restores the `image:` key, which then has to be stripped again or the
rebuild fails with `AppRebuildImageBasedError`).

**A rebuild restarts the app**, so any in-progress chat drops.

## Testing

```bash
cd claude-code-ui
npm install                # dev-only; server/package.json is the runtime manifest
npm test                   # unit + server integration + CLI
npm run test:browser       # the real UI in headless Chrome (needs Chrome; CHROME_PATH to point it)
npm run test:live          # smoke test against the deployed app on the real HA box
npm run test:live -- --with-agent    # ...plus one real agent turn (spends tokens)
npm run test:live -- --mutating      # ...plus a write to the live conversation
```

`test/` is **not** copied into the image, and its dependencies live in
`claude-code-ui/package.json` rather than `server/package.json` — adding a test
dependency must never bust the Dockerfile's `npm install` layer. A unit test
asserts the two manifests agree on anything they share.

| Layer | What it does |
|---|---|
| `test/unit/` | pure functions — transcript parsing, the clock, permission labels |
| `test/integration/` | boots the real `server/index.js` in a child process and drives the real WebSocket protocol. The Agent SDK is replaced by a **scripted stub** via a module-resolution hook (`--import test/helpers/sdk-loader.mjs`), so production code is untouched and no 240 MB SDK is needed |
| `test/cli/` | runs the real `ha-tools` (incl. `logs`) / `ha-context` against a fake Home Assistant (WebSocket + Supervisor REST) |
| `test/browser/` | drives the actual UI in headless Chrome, and asserts a clean console — in a no-build-step app there is nothing else to catch a typo'd identifier. `ui.test.mjs` is the main flow plus the two phone-layout suites (the app alone, and the app inside a stand-in for HA's panel page — request-interception serves that shell same-origin, and it is deliberately 100px taller than the screen, which is the geometry that broke), `modules.test.mjs` proves every module loads and runs, `interactions.test.mjs` goes deeper into the paths no wire assertion can stand in for (setting a question aside, paging a dialog, opening a folded run, find navigation, scroll anchoring) |
| `test/parity/` | `npm run test:parity` — the old `ha-ws-client` binary this app once shipped (pinned by sha256) and the built-in one, run against the same fake HA inside an unprivileged user+network namespace (the old binary hard-codes `ws://supervisor`), `--json` compared command by command. Not part of `npm test`: it downloads a binary |
| `test/live/` | the part only the real thing can answer: does the Supervisor token authenticate, do the tools reach a live instance, is the log endpoint still there. Read-only by default |

The integration tests are **characterisation tests**: they were written against
the behaviour as it was, and they are what makes a restructure safe. When one
fails after a change, the question is whether the behaviour was meant to change
— not whether to update the assertion.

The live suite needs the **`debug` app option on**; without it the `/diag`
routes are not registered and every probe returns the SPA. It also needs an **HA
admin token** for the `/diag` checks (`HA_API_TOKEN`, or `HOME_ASSISTANT_TOKEN_NICK`
as privd delivers it — `prsecret Home-assistant-token-nick -- npm run test:live`);
without one those checks are *skipped*, not failed. It reaches the
container through SSH (the app's IP is on Docker's internal network) — override
with `HA_SSH_HOST` / `HA_SSH_PORT` / `HA_SSH_USER` / `HA_SSH_KEY`, or pass
`--local` when running inside the container.

### Agent memory (CLAUDE.md)

`ha-context.sh` writes the live Home Assistant context to `~/.claude/ha-context.md` (i.e. `/data/home/.claude/ha-context.md`), regenerated on every start. `run.sh` seeds `~/.claude/CLAUDE.md` **once** with a `@ha-context.md` import line and never overwrites it, so the user's own instructions are user-editable and persist across restarts/updates (everything under `/data` is persistent). Claude Code resolves the `@ha-context.md` import relative to CLAUDE.md's directory.

## Releasing

**Do not bump `version:` on every commit.** Home Assistant reads that value
straight off `master` to decide whether an update is available, so bumping it
tells every installed user there's a new release — and if CI hasn't published a
matching image tag yet, their update *fails*. The version and the published
image must stay in lockstep.

The rule is therefore: **`version:` in `config.yaml` names the latest released
image; a bump *is* the release.** Ordinary commits leave it alone. CI enforces
this — it runs on every push touching `claude-code-ui/**`, but the `version` job
checks GHCR and skips the build entirely when that version is already published,
so a published tag is never silently overwritten.

Day to day, land changes with the version untouched and add them under
`## Unreleased` at the top of `CHANGELOG.md`. To cut a release:

1. Rename the `## Unreleased` heading to the new version number
2. Bump `version:` in `config.yaml` to match
3. Commit and push — CI sees the new version and publishes it

`workflow_dispatch` takes a `force` input to rebuild and overwrite an
already-published version; use it only to repair a broken publish.

**Agent SDK updates** arrive as Dependabot PRs (`.github/dependabot.yml`:
weekly, SDK only, held back until a release is 3 days old). A PR runs the tests
plus an **image smoke test** — builds the amd64 image, runs `claude --version`,
imports `query` — and never publishes. Merging one is not a release: add a line
under `## Unreleased` and ship it with the next version bump.

## Prebuilt images (CI)

`.github/workflows/build.yml` builds a multi-arch image with the Home Assistant
`builder` composite actions (`prepare-multi-arch-matrix` → `build-image` →
`publish-multi-arch-manifest`, pinned to `2026.06.0`) and pushes it to
`ghcr.io/xionic/claude-code-ui:<version>` + `:latest` — but only when that
version isn't already published (see **Releasing** above). The new builder does **not** read
`build.yaml`, so the workflow passes `BUILD_FROM` per arch. Store installs pull
this image (via the `image:` key in config.yaml); local dev builds from source
after stripping that key (`.claude/docs/deploy.md`). **One-time GHCR setup:** after the first successful
run, set the `claude-code-ui` package visibility to **public** so users can pull
anonymously.

## Environment

- **Platform**: Raspberry Pi 4 (aarch64), Home Assistant OS
- **`SUPERVISOR_TOKEN`**: Injected automatically by HA Supervisor; authenticates REST calls via `http://supervisor/core/api/`
- **`ANTHROPIC_CONFIG_DIR`**: `/data/.config/claude` — persists Claude auth credentials across restarts
- **`WORK_DIR`**: `/config` (HA config directory, mounted read-write)

### Folder maps

`config.yaml` uses the current Supervisor map types with **explicit `path` pins**:
`homeassistant_config` → `/config` (its default is `/homeassistant`) and
`all_app_configs` → `/addon_configs` (its default is `/app_configs`). The pins are
deliberate — `WORK_DIR`, the persisted Claude session keys (`~/.claude.json` is
keyed on the project dir `/config`), the `/addon_configs` guard in
`server/index.js`, and the ESPHome fallback in `run.sh` are all written against
these paths, so taking the new defaults would be a breaking change, not a rename.
The legacy names (`config`, `all_addon_configs`) still work but log deprecation
advisories; `all_app_configs` requires **Supervisor 2026.07+**.

## Authentication

Claude authenticates via device flow (`claude auth login`) or `ANTHROPIC_API_KEY` in app config. Credentials persist in `/data/.config/claude/.credentials.json`. The server checks this on connect and shows a login screen if unauthenticated.

## HA Tool Access

**Safety:** the agent is instructed (via `ha-context.sh` CLAUDE.md + the plugin SKILL.md) to never edit `/config/.storage/*` or the recorder DB without asking the user first — they need a restart, bypass validation, and corrupt easily.

**Restarts need the user's permission — enforced, not just instructed.** `restartGuardHook` in
`server/lib/permissions.js` is a PreToolUse hook (matcher `Bash`) registered for **every**
mode, Bypass and Auto included. When `restartReason()` matches the command
(`homeassistant.restart`/`stop` by `ha-tools call`, REST or a `call_service` payload; `ha
core restart|stop|rebuild|update`; host reboot/shutdown; Supervisor `core/…`/`host/…`;
`ha-tools http set` and `http/config/configure`), it raises an ordinary permission card via
`promptUser()` (the same path `canUseTool` uses) and returns `allow`/`deny` from the answer
— an `allow` from a hook means canUseTool is not asked again. These prompts are flagged
`guarded`, so `resolvePromptsAllowedBy()` (switching to Bypass) never answers them. It
matches command text, so it's a backstop: a script that restarts HA without naming any of
these gets past it. The agent is also told in ha-context.md and SKILL.md to ask first.

More in the docs above; these must hold whatever you are editing:

- **`ha-tools` is the one CLI.** A new command is a definition in
  `scripts/commands/*.cjs`, not another script or alias. Never state an inferred
  cause as fact in its output; empty is `[]`, broken is a non-zero exit.
- **Every `/diag` route needs a Home Assistant admin token and fails closed.**
  Validate against Core directly, never the Supervisor proxy, which accepts any app's token.
- **Do not remove `sanitizeMcpState()` or `MCP_FREE_SETTINGS`.** The SDK does not
  invoke `canUseTool` for MCP tools, so a stray MCP server or claude.ai connector
  would run with no prompt in any mode.
- **`/addon_configs` is blocked by a PreToolUse hook**, not `canUseTool`, because
  `auto` mode has no `canUseTool`.
- `/config/home-assistant.log` and `/api/error_log` no longer exist; logs come from
  the Supervisor's journald endpoints. Validate on the HTTP status, never the body.


## Chats, runs, prompts and the UI

The docs above have the full account. The rules most easily broken:

- **Each tab views its own chat, and switching stops nothing.** Send a chat's
  events with `toSession(sessionId, …)`; `broadcast()` is only for global things.
- **The prompt goes to the SDK as a streamed `AsyncIterable`, never a plain
  string.** A string closes the CLI's stdin at `result`, and every later
  permission request from a background task is then denied inside the CLI.
- **A prompt into a running chat joins its run; it never aborts it.**
- **Questions and permission prompts wait indefinitely** and any tab can answer
  them. A tab disconnecting never cancels one.
- **Bypass is an auto-allow `canUseTool`**, not the SDK's `bypassPermissions`,
  which the CLI refuses as root.
- **`result` is not the end of a run** (there can be several), and after a real
  `rate_limit_event` rejection a `success` result can't be trusted.
- **The model `<option>` list in `index.html` is only a fallback.** Don't fix a
  stale list by editing it.
- **The app is one fixed frame measured by `js/viewport.js`.** Use
  `var(--app-height, 100dvh)`, never bare `vh`, and keep that fallback reachable.
