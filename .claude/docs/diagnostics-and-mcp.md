# Diagnostics, MCP and other apps' configs

Moved word for word from `claude-code-ui/CLAUDE.md`, which keeps the short rules.

### Diagnostics

`GET /diag` runs a read-only auth/connectivity probe from inside the container: reports `$SUPERVISOR_TOKEN` presence, then exercises `ha-tools`, REST, and `ha-tools lovelace` with the live token. Use it to confirm what authenticates without theorising.

All diagnostic routes are **only registered when the `debug` app option is `true`** (default `false`); otherwise they're absent and requests fall through to the SPA. Enable via the app **Configuration** tab, or the Supervisor API (`POST /addons/local_claude-code-ui/options` with the full options object incl. `"debug": true`, then restart). The Supervisor token is available as `$SUPERVISOR_TOKEN` inside the SSH & Web Terminal app.

#### They need a Home Assistant admin token (`server/lib/ha-auth.js`)

Every `/diag` route requires `Authorization: Bearer <token>`, where the token is a
Home Assistant **long-lived access token** belonging to an **admin** user. Missing
or rejected → 401, valid but not an admin → 403, Home Assistant unreachable → 503:
it **fails closed**, because an unvalidatable token must never be treated as valid.

These endpoints were unauthenticated until 1.14.0, which mattered more than
"diagnostics" suggests: `/diag/query` and `/diag/feed` run a real turn with every
tool auto-approved (code execution, `/config` write access), `/diag/conv?clear=1`
clears the conversation, and `/diag/grep` / `/diag/sesslist` hand back transcripts.
Nothing on the LAN could reach them — the port is unpublished and the container
sits on the `hassio` bridge alone — but every other app, Core and the Supervisor
could. The guard is mounted on the group (`app.use('/diag', requireHaAdmin)`), so a
route added later is covered without anyone remembering to.

**Validated against Core directly (`homeassistant:8123`), never the Supervisor
proxy.** Measured: `http://supervisor/core/api/` answers **200** to this app's own
`SUPERVISOR_TOKEN`, so validating there would accept the add-on's own credentials —
and every other app's — as a user key; Core answers **401** to that token and 200
only to real Core tokens. One WebSocket round-trip does both jobs: the `auth`
handshake proves the token is genuine, then `auth/current_user` reports `is_admin`
(there is no REST endpoint for the second part). Verdicts are cached ~5 min keyed on
a SHA-256 of the token, never the token itself; `unreachable` is never cached.

The live suite reads the token from `HA_API_TOKEN` or `HOME_ASSISTANT_TOKEN_NICK`
(what privd delivers), and **skips** the /diag checks when neither is set:
`prsecret Home-assistant-token-nick -- npm run test:live`.

Endpoints:
- `GET /diag` — env + auth probes (`ha-tools`, REST, `ha-tools lovelace`) and the persisted-MCP extract from `~/.claude.json`.
- `GET /diag/config` — dumps the Claude config files the SDK may load settings/MCP from.
- `GET /diag/query?q=...` — runs a **real headless agent query** with tools auto-approved and returns the streamed events (init `mcp_servers`/`tools`, every `tool_use`/`tool_result`, text, result). This is the fastest way to emulate a user prompt and see which tools load and what errors come back.
- `GET /diag/conv` — inspect the persisted conversation (transcript length, resume id, file status). `?clear=1` clears it.
- `GET /diag/feed?q=...` — drive one real turn through the persistence path (records + saves + resumes), for verifying chat persistence without a browser.

```bash
IP=$(ha apps info local_claude-code-ui --raw-json | jq -r .data.ip_address)
# HA_TOKEN: Profile → Security → Long-lived access tokens, on an admin account.
curl -H "Authorization: Bearer $HA_TOKEN" http://$IP:7681/diag | jq .
curl -H "Authorization: Bearer $HA_TOKEN" \
  "http://$IP:7681/diag/query?q=Tell%20me%20the%20car%20battery%20state" | jq '.events'
```

**ha-mcp has been removed entirely** — it was unreliable (broken WebSocket auth; mis-reports dashboards; the SDK doesn't invoke `canUseTool` for MCP tools so they bypass prompts). Use `ha-tools` + direct YAML edits, which run as Bash/Edit calls and honour the permission mode. The `enable_ha_mcp` / `ha_token` app options are gone.

**Important — persisted MCP state:** the Claude CLI persists MCP servers into `~/.claude.json` (`projects["/config"].mcpServers`), and the SDK auto-loads them on every run. An early MCP-enabled build wrote a `home-assistant` server there, which kept loading and causing "Invalid authentication token" errors long after we stopped configuring it. `sanitizeMcpState()` in `server/index.js` strips persisted `mcpServers` (global + per-project) at startup so the app never loads a stale MCP server. **Do not remove it** even though we no longer configure any MCP servers ourselves.

**Important — the account's claude.ai connectors:** from Agent SDK **0.3.26x** the
CLI also auto-fetches the *claude.ai account's* cloud connectors (Gmail, Drive,
Calendar …) and connects them. They arrive over the network from the logged-in
account, not from any file, so `sanitizeMcpState()` cannot see them — the live
suite caught three loading straight after the 0.3.237 → 0.3.274 bump. Every run
therefore passes `settings: MCP_FREE_SETTINGS` (`disableClaudeAiConnectors`,
`server/lib/mcp.js`), which is any-source-true and highest priority as an inline
`settings` object. This is a permission matter, not tidiness: **the SDK does not
invoke `canUseTool` for MCP tools**, so a connector's tools would run with no
prompt in any mode — outside the permission mode the user picked, and reaching
their mailbox rather than their house. `/diag/query` passes the same settings, or
it would report connectors a real turn does not have.

### Other apps' configs (`/addon_configs`)

The `all_app_configs` map in `config.yaml` mounts every other app's config folder at `/addon_configs/<repo>_<slug>/`. HA folder maps are **static** (always mounted; can't be toggled per-option), so access is gated in the app instead: the `allow_addon_configs` option (default **false**) → `ALLOW_ADDON_CONFIGS` env → a **PreToolUse hook** (`ADDON_CONFIGS_HOOKS` in `server/index.js`) that returns `permissionDecision: 'deny'` for any tool call whose serialized input contains `/addon_configs`. A PreToolUse hook is used rather than `canUseTool` because it runs in **every** permission mode — including `auto`, which has no `canUseTool` — and its deny short-circuits the tool before it runs. The hook is only attached when access is disabled (no per-call overhead when enabled). When enabled, `ha-context.sh` appends a section telling Claude the folder exists and how it's laid out; when disabled it's not advertised at all.
