# Claude Code Chat — Home Assistant App

A browser chat UI for Claude Code, running as a Home Assistant app: a Node server
drives the Claude Agent SDK, with direct access to HA's config and state.

## Naming — display name vs identifiers

The app was renamed from "Claude Code UI" to **Claude Code Chat**, display name
only. **Do not rename the identifiers**: to Home Assistant that is a new app, and it
breaks every install. They are the slug `claude-code-ui` (keys `/data`, the options, the
ingress URL and `local_claude-code-ui`), the image `ghcr.io/xionic/claude-code-ui`,
the `claude-code-ui/` directory, the notification tag, and the
`claude_code_ui_attention` event (users' automations listen for it).

An installed app shows a changed name only after a version update; `rebuild` and
`ha store reload` don't refresh it.

## Read before you touch

Detail lives in `.claude/docs/` **at the repo root** (one level above this file).
Read the matching file before editing that area: most entries exist because
something broke. A section named in **bold** in any of these files is in one of them.

| Touching | Read |
|---|---|
| the HA box over SSH, `ha` commands, rebuild errors | `deploy.md` |
| `ha-tools`, `scripts/commands/`, traces, time handling, HA logs | `ha-tools.md` |
| `/diag`, the admin-token guard, MCP and connectors, `/addon_configs` | `diagnostics-and-mcp.md` |
| sessions, runs, permission modes, background tasks, questions and permission prompts, compaction, "chat hangs" | `chats-and-runs.md` |
| the model picker, auto-continue, usage limits, notifications | `models-limits-notifications.md` |
| transcript rendering, viewport, scrolling, chat search | `chat-ui.md` |

## Architecture

```
browser  ←→  WebSocket  ←→  server/lib/  ←→  @anthropic-ai/claude-agent-sdk
                                                 ↓ Bash
                                             ha-tools (scripts/) → Home Assistant
```

`run.sh` is the entrypoint: it sets up `/data`, generates the HA context and starts
Node. `plugins/homeassistant-config/` is the bundled skill (`SKILL.md` is the agent's
full `ha-tools` reference); `plugins/esphome/` is the optional ESPHome one.

`hooks/validate-before-save.py` in the first refuses a Write or Edit that would leave a
YAML file unparseable. It is syntax only, so any tag passes (`!include`, `!secret`), and
files written from the shell aren't checked. Hook input is JSON on **stdin**: the
first version read an environment variable that doesn't exist, and passed everything.

### Server layout

`server/index.js` is the composition root: it wires the modules, loads persisted
state and listens. Behaviour lives in `server/lib/`, one module per concern, each with
a header comment saying what it owns. The ones that aren't obvious from the name:

| Module | Owns |
|---|---|
| `state.js` | the mutable values that span the process (`runtime`) |
| `runs.js` | the runs in flight, one per chat, and the "sessions list changed" signal |
| `run-query.js` | one run: SDK options in, wire events out, the stall watchdog |
| `input-channel.js` | the streamed prompt input that keeps the CLI's stdin open |
| `broadcast.js` | `broadcast()` (every tab) and `toSession()` (the tabs viewing one chat) |
| `ws-protocol.js` | the greeting, each tab's view, the sessions list, client-message dispatch |
| `sessions.js` | reading Claude Code's on-disk transcripts |
| `permissions.js` | `canUseTool`, the restart guard and the `/addon_configs` guard |
| `dialogs.js` | AskUserQuestion interception |
| `waiting.js` | the questions and permission prompts waiting on the user, in every chat |
| `security-headers.js` | the CSP; the page is same-origin with HA, so script in it could use the user's HA session |
| `atomic-write.js` | `writeFileAtomic()`: use it for every state file under `/data` |

- **No top-level side effects** beyond constants; the composition root does the starting.
- Shared mutable values go on `runtime` in `state.js`, not in another file-scope `let`.
- The module graph is **one-way**: `run-query` imports `auto-continue`, and the resume
  runner is injected back at startup rather than closing the cycle.
- **Dockerfile:** `server/lib/`, `frontend/`, `scripts/` and `plugins/` are copied as
  directories; a new top-level file under `server/` needs its own `COPY`. Bump
  `ARG SCRIPTS_VER` if a rebuild serves a stale layer.

### Frontend layout

`frontend/app.js` is the composition root (its header lists the modules in
`frontend/js/`). **There is no build step and there should not be one.**
`marked.min.js` stays a classic `<script>` before the module, because it sets a global.

An ES module's exported binding is **read-only in the importing module**, so a value
that more than one module writes lives on the `S` object in `js/state.js`. Anything
only one module touches stays a plain `let` there; don't add to `S` reflexively.

## Deploying to a Home Assistant box

```bash
tools/deploy-to-ha.sh              # copy, then rebuild (or update, if the version differs)
tools/deploy-to-ha.sh --prune      # ...and list files on the box that no longer exist locally
tools/deploy-to-ha.sh --live       # ...and run the live smoke suite afterwards
tools/deploy-to-ha.sh --no-rebuild # copy only
```

**This restarts the app**, so any in-progress chat drops. Use the script rather than
copying by hand; its header lists the traps it handles. It lives outside
`claude-code-ui/` so that editing it doesn't trigger CI.

## Testing

```bash
cd claude-code-ui
npm install                # dev-only; server/package.json is the runtime manifest
npm test                   # unit + server integration + CLI
npm run test:browser       # the real UI in headless Chrome (CHROME_PATH to point it)
npm run test:parity        # ha-tools against the old ha-ws-client binary (downloads it)
npm run test:live          # read-only smoke test against the deployed app on the real box
npm run test:live -- --with-agent    # ...plus one real agent turn (spends tokens)
npm run test:live -- --mutating      # ...plus a write to the live conversation
```

- `test/` is not in the image. **Test dependencies go in `claude-code-ui/package.json`,
  never `server/package.json`**, whose changes bust the image's `npm install` layer. A
  unit test asserts the two agree on anything they share.
- **Integration tests** boot the real `server/index.js` and drive the real WebSocket,
  with the Agent SDK replaced by a scripted stub (`test/helpers/sdk-loader.mjs`). So
  they can't show that a new SDK works: that takes the image smoke test or `--with-agent`.
- They are **characterisation tests**. When one fails, ask whether the behaviour was
  meant to change, not whether to update the assertion.
- **Browser tests** also assert a clean console: with no build step, nothing else
  catches a mistyped identifier. `ui.test.mjs` includes the app inside a stand-in for
  HA's panel page that is deliberately taller than the screen, the geometry that broke.
- **The live suite** needs the `debug` app option on (otherwise `/diag` isn't registered
  and probes get the SPA) and an HA admin token, or its `/diag` checks are *skipped*:
  `prsecret Home-assistant-token-nick -- npm run test:live`. It reaches the container
  over SSH; `HA_SSH_*` overrides the target, `--local` runs it inside the container.

### Agent memory (CLAUDE.md)

This is the deployed agent's memory, not this file. `ha-context.sh` regenerates
`~/.claude/ha-context.md` on every start. `run.sh` seeds `~/.claude/CLAUDE.md` **once**
with an `@ha-context.md` import and never overwrites it: it belongs to the user.

## Releasing

**Do not bump `version:` on every commit.** Home Assistant reads it straight off
`master` to offer updates, so **a bump *is* the release**: if no matching image has
been published, users' updates fail. CI runs on every push touching
`claude-code-ui/**`, but publishes only a version GHCR doesn't have yet.

Land changes with the version untouched, under `## Unreleased` at the top of
`CHANGELOG.md`. To cut a release, run **`tools/release.sh 1.20.0`**, never a bump
pushed to master. It renames `## Unreleased`, bumps `config.yaml` and pushes that
commit to `release/1.20.0`. CI tests the branch, publishes the image, and only then
fast-forwards master (the `promote` job). So users are offered the version only once
its image exists. If the tests fail, master is untouched: fix it on master and run
the script again. After it succeeds, `git pull --ff-only`.

**A published version is never promoted later.** `promote` moves master only to the
commit its own run just published, so master's source always matches the image. A
release branch whose version is already in GHCR fails outright. If promote itself
fails (master moved on), the version is published but not offered: release a new one.

1.19.0 was bumped on master directly: it was offered while CI was still running, its
tests then failed, and updates failed until a fix was published. A bump on master
still publishes, but the version job warns about it.

`workflow_dispatch` has a `force` input that overwrites a published version; use it
only to repair a broken publish.

**Agent SDK updates** arrive as weekly Dependabot PRs, which run the tests plus an
**image smoke test** and never publish. Merging one is not a release: add a line under
`## Unreleased` and ship it with the next bump.

## Prebuilt images (CI)

`.github/workflows/build.yml` pushes a multi-arch image to
`ghcr.io/xionic/claude-code-ui:<version>` and `:latest`. The HA builder actions don't
read `build.yaml`, so the workflow passes `BUILD_FROM` itself: change the base image in
**both**. Store installs pull this image through `image:` in `config.yaml`; a local
build needs that key stripped, which the deploy script does. The GHCR package must
stay **public**.

## Environment

- **Platform**: Raspberry Pi 4 (aarch64), Home Assistant OS
- **`SUPERVISOR_TOKEN`**: injected by the Supervisor; authenticates REST calls via `http://supervisor/core/api/`
- **`ANTHROPIC_CONFIG_DIR`**: `/data/.config/claude`. The app's own code reads this; the
  Claude CLI gets there through the `~/.claude` symlink `run.sh` makes (`HOME` is `/data/home`)
- **`WORK_DIR`**: `/config` (HA config directory, mounted read-write)

### Folder maps

`config.yaml` pins explicit paths on the Supervisor's map types:
`homeassistant_config` → `/config` and `all_app_configs` → `/addon_configs`. **Keep the
pins.** The Supervisor's defaults (`/homeassistant`, `/app_configs`) would break
`WORK_DIR`, saved chats (Claude keys them on the project directory, `/config`), the
`/addon_configs` guard and the ESPHome fallback in `run.sh`. `all_app_configs` needs
Supervisor 2026.07+.

## Authentication

Claude signs in by device flow (`claude auth login`) or `ANTHROPIC_API_KEY` from the app options. Credentials persist in `/data/.config/claude/.credentials.json`; the server checks on connect and shows a login screen if there are none.

## HA Tool Access

- **`ha-tools` is the one CLI.** A new command is a definition in
  `scripts/commands/*.cjs`, not another script or alias. Never state an inferred
  cause as fact in its output; empty is `[]`, broken is a non-zero exit.
- **Restarting HA needs the user's permission, and that is enforced in every mode**,
  Bypass and Auto included, by `restartGuardHook` (`server/lib/permissions.js`). It
  matches command text, so it is a backstop: a script that restarts HA without naming a
  known command gets past it. `/diag/query` doesn't carry it.
- **`.storage` and the recorder DB** are off limits to the agent without asking, by
  instruction only (`ha-context.sh` and `SKILL.md`). Nothing enforces it.
- **Every `/diag` route needs a Home Assistant admin token and fails closed.**
  Validate against Core directly, never the Supervisor proxy, which accepts any app's token.
- **Do not remove `sanitizeMcpState()` or `MCP_FREE_SETTINGS`** (`server/lib/mcp.js`).
  The SDK does not invoke `canUseTool` for MCP tools, so a stray MCP server or
  claude.ai connector would run with no prompt in any mode.
- **`/addon_configs` is blocked by a PreToolUse hook**, not `canUseTool`, because
  `auto` mode has no `canUseTool`.
- `/config/home-assistant.log` and `/api/error_log` no longer exist; logs come from
  the Supervisor's journald endpoints. Validate on the HTTP status, never the body.

## Chats, runs, prompts and the UI

The docs above have the full account. The rules most easily broken:

- **Each tab views its own chat, and switching stops nothing.** Send a chat's
  events with `toSession(sessionId, …)`; `broadcast()` is for global things. A new
  chat-scoped event also goes in `SESSION_SCOPED` in `connection.js`.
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
