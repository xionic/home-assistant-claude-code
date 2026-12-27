# Diagnostics, MCP and other apps' configs

### Diagnostics

The `/diag` routes exist only while the `debug` app option is on (default off);
otherwise a request falls through to the SPA. Turn it on in the app's **Configuration**
tab, or `POST` the *full* options object to `/addons/local_claude-code-ui/options`, then
restart.

| Route | Does |
|---|---|
| `GET /diag` | which credentials work from inside the container: token, `ha-tools`, REST, dashboards; plus the MCP state in `~/.claude.json` |
| `GET /diag/config` | dumps the Claude config files settings and MCP servers can come from |
| `GET /diag/query?q=…` | **runs a real headless turn, tools auto-approved** (120 s limit), and returns its events: the quickest way to see which tools load and what errors come back |
| `GET /diag/feed?q=…` | **runs a real turn** in `auto` mode through the persistence path (record, save, resume) |
| `GET /diag/conv` | the chat a new tab opens on. `?clear=1` **stops every running chat** and clears that pointer; no transcript is deleted |
| `GET /diag/autocontinue` | auto-continue state. `?simulate=<seconds>` arms a real resume |
| `GET /diag/grep`, `/diag/sesslist`, `/diag/sessions` | search and list the stored transcripts |
| `GET /diag/uvx` | whether `uv` works in the image |

`/diag/query` builds its own SDK options. It has the `/addon_configs` guard and
`MCP_FREE_SETTINGS`, but **not the restart guard**, so a prompt there can restart HA
without asking.

```bash
IP=$(ha apps info local_claude-code-ui --raw-json | jq -r .data.ip_address)
# HA_TOKEN: Profile → Security → Long-lived access tokens, on an admin account.
curl -H "Authorization: Bearer $HA_TOKEN" http://$IP:7681/diag | jq .
```

#### They need a Home Assistant admin token (`server/lib/ha-auth.js`)

Every route needs `Authorization: Bearer <token>`, a **long-lived access token** of an
HA **admin**. Missing or rejected is 401, not an admin is 403, HA unreachable is 503: it
**fails closed**. The port is unpublished, but every other app, Core and the Supervisor
can reach it, and these routes execute code and return transcripts. The guard is on the
whole group (`app.use('/diag', requireHaAdmin)`), so a new route is covered automatically.

**Validate against Core directly (`homeassistant:8123`), never the Supervisor proxy.**
The proxy answers 200 to any app's own `SUPERVISOR_TOKEN`, so it would accept every
app's credentials as an admin's; Core answers 401 to those. One WebSocket round trip
proves the token and reads `is_admin` (`auth/current_user`; REST has no equivalent).
Verdicts, good and bad, are cached for 5 minutes under a hash of the token;
`unreachable` is never cached.

### MCP: none, on purpose

**The SDK does not invoke `canUseTool` for MCP tools**, so an MCP server's tools would
run with no prompt in any mode. The app configures none (ha-mcp was removed) and keeps
out the two ways one can arrive by itself. Both guards are in `server/lib/mcp.js`; **do
not remove either**:

- **Persisted servers.** The CLI saves MCP servers in `~/.claude.json` and loads them on
  every run. An early build left one there that kept failing long after its removal.
  `sanitizeMcpState()` strips them, global and per project, at startup.
- **The account's claude.ai connectors** (Gmail, Drive, Calendar …). Since SDK 0.3.26x
  the CLI fetches these from the signed-in account, so no file shows them.
  `settings: MCP_FREE_SETTINGS` (`disableClaudeAiConnectors`) goes on every query,
  including `/diag/query`.

### Other apps' configs (`/addon_configs`)

The `all_app_configs` map mounts every other app's config folder at
`/addon_configs/<repo>_<slug>/`. HA folder maps can't depend on an option, so the mount
is always there and access is gated in the app: unless `allow_addon_configs` is on
(default off), a PreToolUse hook (`ADDON_CONFIGS_HOOKS`, `server/lib/permissions.js`)
denies any tool call whose input mentions `/addon_configs`.

- It is a hook rather than `canUseTool` because hooks run in **every** mode, `auto` included.
- **ESPHome exception:** with `enable_esphome` on and its configs in `/addon_configs`,
  calls that touch only that folder are allowed (`touchesOnlyEsphome()`).
- `ha-context.sh` tells the agent about the folder only when access is on.
