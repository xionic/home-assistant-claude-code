# ha-tools and Home Assistant logs

Moved word for word from `claude-code-ui/CLAUDE.md`, which keeps the short rules.

Patterns for interacting with HA at runtime:

| Tool | Use case | Auth |
|------|----------|------|
| **ha-tools state / states-filter / entities / template / call …** | Entity states, registry search, Jinja templates, service calls (`call` changes HA) | `$SUPERVISOR_TOKEN` auto |
| **ha-tools running / trace-stuck / trace-timeline / trace-summary / traces** | Automation **and script** traces (`--domain script\|automation`, or `script.x`), what is executing right now and for how long, and which step an unfinished run is waiting on. `trace` / `trace-latest` print the whole raw trace | `$SUPERVISOR_TOKEN` auto |
| **ha-tools history** / **stats** | State history / long-term statistics over a window (a trailing hours number, `--hours`, `--days`, or `--from`/`--to`) — wraps `history/history_during_period` + `recorder/statistics_during_period` | `$SUPERVISOR_TOKEN` auto |
| **ha-tools timeline** | Several entities' state changes merged onto one clock (`--between HH:MM-HH:MM`) — the core automation-debugging move | `$SUPERVISOR_TOKEN` auto |
| **ha-tools automation** | `list` / `show` (config HA has loaded) / `yaml` (its block in `automations.yaml`, numbered) | `$SUPERVISOR_TOKEN` auto |
| **ha-tools config-check** / **reload** | Validate config then reload a domain — REST-only, previously hand-rolled curl. Both read the Core log across the call to catch per-entity errors HA only logs (`--no-log-scan` opts out); `reload --expect <entity_id>` asserts the entity materialised | `$SUPERVISOR_TOKEN` auto |
| **ha-tools trace-watch** | Block until an automation actually fires, then report the trace (incl. condition-blocked runs). Waits 100s by default | `$SUPERVISOR_TOKEN` auto |
| **ha-tools lovelace** | Lovelace dashboards (list / get / save / create / delete) over WebSocket | `$SUPERVISOR_TOKEN` auto |
| **ha-tools logs** | Core / host / Supervisor / per-app logs via the Supervisor journald endpoints | `$SUPERVISOR_TOKEN` auto |
| **ha-tools label** / **entity** / **device** / **entries** / **reload-entry** | Registry edits (`commands/registry-edit.cjs`): labels (`label list\|create\|add\|remove` on an entity or device — by label id or name, merging because HA's update replaces the list; `--create` to make a missing one), entity rename / friendly name / remove, device remove (`remove_config_entry`; `--entry` when it has several), config-entry listing, and `reload-entry <entry_id\|domain\|title>` (refuses an ambiguous match, polls past `setup_in_progress`, exits 1 unless `loaded`) | `$SUPERVISOR_TOKEN` auto |
| **ha-tools repairs** / **http** / **ws** | Settings → Repairs (`repairs/list_issues`, `ignore_issue`); the HTTP server settings, which since HA 2026.8 live in `.storage/http` and ignore the `http:` YAML (`http show`, `http set k=v --yes`: configure → wait out the restart → **promote**, or HA reverts it after 5 min with another restart — see `commands/system.cjs`); any raw WebSocket command | `$SUPERVISOR_TOKEN` auto |
| **REST curl** | States, services (`/api/...`) | `Authorization: Bearer $SUPERVISOR_TOKEN` |
| **Direct YAML edit** | YAML-mode dashboards & all config files in `/config` | file is on disk, no auth |

### ha-tools

`ha-tools` is this app's one CLI — a single name, on purpose. The consumer is an
agent: two spellings of a tool are a choice it has to make for no benefit, and every
alias is another line in the context it carries. (The third-party `ha-ws-client`
binary and the `ha-history` / `ha-stats` / `ha-timeline` / `ha-lovelace` / `ha-logs`
shortcuts were removed outright, along with the duplicate commands `trace-debug`,
`history-full`, `states-json` and `watch` — a clean break, no compatibility shims.)
`ha-tools --help` maps every HA command available in the container. `ha-tools.sh`
execs Node for everything except `logs`, which is a bash script.

The WebSocket subcommands share `scripts/lib/ha-ws.cjs`, which owns the connect →
`auth_required` → `auth_ok` handshake and turns each command into a promise keyed
on the message id. Add a new helper by adding a definition to `commands/*.cjs`
(see below) — not a function in `ha-tools.cjs`, and not another top-level script.

#### One tool, one contract (`commands/*.cjs`)

`ha-tools.cjs` is only a dispatcher: it loads every module in `commands/` into one
table and generates `--help` from it. Each command is a plain definition —
`{ name, usage, summary, flags, min, examples, run }` — and `lib/ha-command.cjs`
supplies argument parsing, `--help` (stdout, exit 0, with examples), usage errors
(stderr, exit 2), the HA-timezone clock and the output shapes. A new command is its
definition and its `run()`; `ha-tools.sh` has no command list to forget. Definition
options beyond the above: `formats: ['tsv']` (extra `--format` values), `ws: false`
(REST-only commands — `config-check` and `reload` — must not need a WebSocket to
work), `validate(parsed)`, `mutates: true` (marks the command `[changes HA]` in the
help — an agent under a permission mode should be able to tell a read from a write),
and `listing` / `range` / `showAge`, which opt in to `--max-items`, `--from`/`--to` and
`--show-age`.

- **Shared flags work in any position**, including before the command
  (`ha-tools --json state x`): `--json`, `--compact`, `--format`, `--no-headers`,
  `--utc`. **A command accepts a flag only if it acts on it**: `--max-items`,
  `--from`/`--to` and `--show-age` are opt-in per command, and an undeclared flag is a
  usage error — an ignored flag is an agent believing it filtered when it didn't.
  (`--no-timestamps` was accepted by everything and honoured by nothing; it is gone.)
  `--compact` is lossless: a list is one line per item, a document is its complete JSON
  on one line — never a prefix of it.
- **`--json` is one envelope everywhere**, on one line:
  `{"success":…,"command":…,"data":…,"count"?:…,"timezone"?:…}`. A list command's
  `data` is the array and `count` its length; `timezone` is present whenever the
  command formatted times, so the zone travels with them. **`success` always agrees
  with the exit code**: a failure prints `{"success":false,"command":…,"error":…}`
  (an invalid `config-check` or a `reload --expect` that missed keeps its `data`
  too), on top of the stderr message and the non-zero exit. The default output of a
  *document* command (`lovelace get`, `automation show`, `config-check`, `reload`,
  `state`, the traces) is the bare pretty JSON, so `lovelace get x > f` followed by
  `lovelace save f` round-trips — and `save` accepts a `--json` envelope too.
- **Windows are spelled one way across `history`, `stats`, `timeline`, `logbook`,
  `attrs`:** a trailing hours number (`history x 6`), `--hours N`, `--days N` (may be
  a fraction), or `--from`/`--to`. Two of the first three is a usage error, not a
  quiet pick. With no `--to` no `end_time` is sent: HA reads that as "up to now".
  (They used to mean two different things — a date range under `ha-tools`, "last N hours"
  under `ha-ws-client` — which is why they were merged.)
- **Where the Go tool re-serialised HA's data through a struct** (dropping most
  fields), `data` is HA's raw value — a superset, which `npm run test:parity` checks.
- **`fire-event` is new** — SKILL.md documented it but the Go tool never had it.
- **`ha-history` / `ha-stats` used to print HA's raw object by default**; now `--json` is
  the envelope (the raw points are its `data`) and the default is text.
- **`trace-watch` waits 100s by default**, not 15 minutes: a foreground command is cut off at
  about two minutes, so a longer default meant the agent never saw a result. For a longer wait
  it passes `--timeout` and runs the command in the background.
- **`call` stops waiting too** (default 100s, `--timeout`, or `--no-wait` = 2s, enough to catch HA
  refusing the call). HA answers `call_service` only when the service finishes — for `automation
  trigger` or a script, the whole run — and a real session's trigger outlived the foreground limit,
  was backgrounded, and became an unwatched real action. Past the wait it exits 0 with
  `completed: false`; closing the socket does not cancel the call (HA runs WS handlers as
  background tasks).

#### Traces, scripts and running work (`commands/traces.cjs`)

HA's trace API is domain-generic (`trace/list` / `trace/get` take `domain:
"automation" | "script"`); the Go tool hard-coded `automation`. Every trace command now
takes `--domain script|automation` **or** reads it from `script.x` / `automation.x`
(a conflict is exit 2; a bare name tries automation first and falls back to script,
saying so on stderr).

- **item_id.** An automation's trace key is its `attributes.id`. A script's was verified
  live to be its **object id** (`nick_blind_creep_open`); the resolver still checks the
  trace list and falls back to the registry `unique_id`, rather than assuming.
- **Newest run = newest `timestamp.start`, never "the first listed".** HA lists traces
  **oldest first** (verified live), so the Go tool's `traces[0]` "latest" was actually
  the *oldest* stored run for `trace-latest` / `trace-summary` / `automation-config`.
- **Script steps are `sequence/…`, not `action/…`.** The Go tool's `trace-actions` kept
  only `action/` paths, so it was empty for scripts; it is now every step except
  top-level trigger/condition. Nested paths (`sequence/1/parallel/0/sequence/2`,
  `…/choose/0/sequence/0`, `…/default/0`, `…/if/condition/0`, `…/then/0`,
  `…/repeat/sequence/0`) resolve back into the config via `lib/ha-trace.cjs`'s
  `configAt()`. HA writes the word `condition` under `if` where the config has the
  list directly — a real-instance finding the fixtures didn't have.
- **Timeline and vars are chronological.** The Go tool iterated a map, so order was random.
- **`running`** lists scripts that are `on` and automations with `current > 0` (an
  automation's `on` only means *enabled*), joined to the running traces (`state:
  running`) for how long. If no running trace is stored the duration is `null`/`?` —
  never guessed from `last_triggered`. The **effect** column states what the mode does
  to the next trigger (`single` → dropped, `queued` → queues or drops when full, …);
  it never says "stuck", per the design rules below.
- **`trace-stuck`** finds open steps: one a trace records as mid-wait (`delay` with
  `done: false`, `wait` with `completed: false`), or the trace's own `last_step` with no
  result yet. The first kind is *explicit*; the second is flagged `[inferred from
  last_step]`. A parallel script can wait in several branches — all are listed, deepest
  first. A step with a `child_id` (a script call) is followed into the child's run, to a
  depth of 5. A `wait_template` is rendered once, now, without the run's variables
  (and says so); `--no-render` skips that.

#### Design rules (the consumer is an agent, not a person)

These came out of a real debugging session's feedback and are worth holding to,
because the failure modes are asymmetric: a human discards a bad diagnostic, an
agent believes it and spends three tool calls acting on it.

- **Never state an inferred cause as fact.** Say what failed
  (`websocket automation/config failed (…)`), not what you guess caused it. The
  the old upstream `ha-ws-client automation-config` announced "blueprint automation with
  no stored traces" from a branch that can only run when the automation is *not*
  a blueprint, and while traces exist — that message cost an agent several calls.
- **Empty is `[]`, broken is a non-zero exit.** `success: true` with a `null`
  payload is indistinguishable from a failed query, so an agent abandons the tool.
  `timeline` goes further and names entities that returned nothing at all, since
  "no events" and "you typo'd the entity_id" otherwise look identical.
- **Output shape is an API.** Flat rows with a header, or JSON with a documented
  top level. If the shape is unknown-nested, the caller writes a recursive walker
  to find the payload — a whole tool call spent on plumbing.
- **Do the plumbing here.** Merging several entities' histories onto one clock is
  the common debugging move, so it's `timeline`, not a script the agent rewrites
  each session.

#### Time

`lib/ha-time.cjs` is the only place that formats a timestamp. Everything prints
Home Assistant's configured timezone (fetched per-run via `get_config`) with an
explicit offset — `2026-08-12 23:27:42+01:00` — and `--utc` opts out.

The image's clock is UTC. `run.sh` exports `TZ` from the Supervisor's timezone
(`bashio::info.timezone`) so the agent's own shell scripts (`date -d 17:00`) are
local — but ha-tools never relies on that: it formats with HA's zone explicitly,
and parses zoneless `--from`/`--to` as UTC, so a missing or stale `TZ` changes nothing. HA also
hands out three formats depending on the API — epoch floats (history), UTC ISO
(state attributes), local (`now()` in templates) — and an agent doing arithmetic
across two of them gets it wrong quietly. `toMillis()` normalises all three.

`ha-ws-client` was a third-party MIT Go binary
([schoolboyqueue/home-assistant-blueprints](https://github.com/schoolboyqueue/home-assistant-blueprints)
v1.8.1, downloaded per-arch in the Dockerfile) and was deliberately left alone while it
was good enough. **It was absorbed on 2026-10-18**: it hard-coded the `automation` trace
domain, reported the *oldest* run as the latest, panicked now and then ("concurrent write
to websocket connection" in `stats-multi`), and could not be extended without owning Go
and cross-compilation. Its name is not kept as an alias (one name for the agent);
`scripts/commands/NOTICE` carries its MIT licence.
**`npm run test:parity` is the regression net**: it runs the pinned old binary and the
built-in implementation against the same fake Home Assistant and compares their `--json`
for every command, with each *intended* difference written down in the test (anything
else is a regression). Run it before changing a ported command.

Everything here connects to
`ws://supervisor/core/api/websocket` with `$SUPERVISOR_TOKEN`. Lovelace is
WebSocket-only (the REST `/api/lovelace/*` endpoints 404). Full command reference
is in `plugins/homeassistant-config/skills/homeassistant-config/SKILL.md`.

### Logs — journald only (HA 2025.11+)

**`/config/home-assistant.log` no longer exists** on HAOS/Supervised, and the Core
REST endpoint **`/api/error_log` was removed with it** — it returns 404 while
remaining listed in the HA developer docs, so it looks available and isn't.
Verified against Core 2026.8.1: `/api/config` and `/api/states` answer 401
unauthenticated (route present) while `/api/error_log` answers 404, same as a
nonexistent route.

Logs now come from the Supervisor's journald endpoints, which need `hassio_api`
(config.yaml grants it): `core/logs`, `host/logs`, `supervisor/logs`,
`addons/self/logs`, `host/logs/identifiers[/<id>]`, `host/logs/boots`. They take
`?lines=N`, `?boot=N`, `?verbose`, `?follow`, return **plain text**, not JSON,
and **colour it with ANSI escapes** — strip with `sed 's/\x1b\[[0-9;]*m//g'` or
the codes land in whatever you generate. `scripts/ha-logs.sh` (exposed as
`ha-tools logs`) wraps all of this; `section_recent_errors()` in `ha-context.sh` uses
`core/logs` for the startup context.

**Validate on the HTTP status, never on the body.** This endpoint's removal went
unnoticed for months precisely because `section_recent_errors()` only checked for
*empty* output: the body `404: Not Found` is short, non-empty, plausible text, so
it was pasted into Claude's context as though it were the error log. Content
sniffing can't fix that either — only Core/host/Supervisor logs are
timestamp-first; an app's log is raw container stdout with no guaranteed shape.
