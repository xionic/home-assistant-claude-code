# ha-tools and Home Assistant logs

### ha-tools

`ha-tools` is the app's one CLI, on purpose. Its user is an agent: a second spelling is a
choice it has to make for no benefit, and every alias is more context to carry. The full
command reference is `ha-tools --help`, `ha-tools <command> --help`, and the plugin's
`SKILL.md`, which is what the agent reads: update it with any change here.

`ha-tools.sh` execs `ha-tools.cjs` for everything except `logs` (a bash script). Commands
use the WebSocket API (`ws://supervisor/core/api/websocket`) with `$SUPERVISOR_TOKEN`;
`config-check` and `reload` are REST-only. Dashboards are WebSocket-only
(`/api/lovelace/*` is a 404).

#### Adding a command (`commands/*.cjs`)

`ha-tools.cjs` loads every module in `commands/` and generates the help. A command is a
definition, and `lib/ha-command.cjs` gives it argument parsing, `--help`, usage errors
(exit 2), the clock and the output shapes:

- **Basics:** `name`, `usage`, `summary`, `details`, `examples`, `flags`, `flagHelp`,
  `min`, `max`, `validate(parsed)`, `run(ctx)`.
- **`mutates: true`** marks it `[changes HA]` in the help, so an agent can tell a read
  from a write; `mutatesNote` says which parts do.
- **`ws: false`** for a REST-only command, which must work without a WebSocket.
- **`listing`, `range`, `showAge`** opt in to `--max-items`, `--from`/`--to` and
  `--show-age`. `formats: ['tsv']` adds a `--format`.

Also add its name to a category in `ha-tools.cjs`, or the help lists it under "Other".

#### The output contract

- **A command accepts a flag only if it acts on it.** An ignored flag is an agent
  believing it filtered when it didn't. The shared flags (`--json`, `--compact`,
  `--format`, `--no-headers`, `--utc`) work in any position.
- **`--json` is one envelope, on one line:**
  `{"success":…,"command":…,"data":…,"count"?:…,"timezone"?:…}`. **`success` always
  agrees with the exit code.** A failure has `error`, and keeps its `data` where there is
  some (an invalid `config-check`, a `reload --expect` that missed). `data` is HA's raw value.
- **`--compact` is lossless:** one line per item, or the complete document on one line.
- **A document command prints bare JSON by default**, so `lovelace get x > f` then
  `lovelace save f` round-trips.
- **Windows are spelled one way** (`history`, `stats`, `timeline`, `logbook`, `attrs`): a
  trailing hours number, `--hours`, `--days`, or `--from`/`--to`. Two of the first three
  is a usage error. With no `--to`, no `end_time` is sent, which HA reads as "up to now".
- **Nothing waits longer than about 100 s by default.** The agent's foreground commands
  are cut off at about two minutes, so a longer default meant it never saw the result.
  `trace-watch` and `call` default to 100 s and take `--timeout`; `call --no-wait` waits
  2 s, enough to catch a refusal. HA answers a service call only when the service
  *finishes* (for a script, the whole run). Past the wait, `call` exits 0 with
  `completed: false`, and the action carries on in HA.

#### Design rules (the consumer is an agent, not a person)

A person discards a bad diagnostic; an agent believes it and spends three calls acting on it.

- **Never state an inferred cause as fact.** Say what failed
  (`websocket automation/config failed (…)`), not what you guess caused it.
- **Empty is `[]`, broken is a non-zero exit.** `success: true` with `null` looks like a
  failed query. `timeline` also names entities that returned nothing, since "no events"
  and a mistyped entity_id otherwise look the same.
- **Output shape is an API.** Flat rows with a header, or JSON with a documented top level.
- **Do the plumbing here**, so the agent doesn't write the same script every session.

#### Traces, scripts and running work (`commands/traces.cjs`)

Commands take `--domain script|automation` or read it from `script.x` / `automation.x`. A
bare name tries automation, then script. The traps are in HA's API:

- **HA lists traces oldest first.** The newest run is the newest `timestamp.start`, never
  the first listed. `traces --json` keeps HA's order.
- **Trace keys:** an automation's is its `attributes.id`; a script's is its object id,
  with the registry `unique_id` as fallback.
- **Script steps are `sequence/…`, automation steps `action/…`.** Nested paths
  (`sequence/1/parallel/0/sequence/2`) resolve into the config with `configAt()`
  (`lib/ha-trace.cjs`). HA writes `condition` under `if` where the config has the list directly.
- **`running`** counts automations with `current > 0`, since `on` only means enabled. An
  unknown duration is `null`/`?`, never guessed from `last_triggered`. The effect column
  says what the mode does to the next trigger; it never says "stuck".
- **`trace-stuck`** lists every open step. One the trace records as waiting is explicit;
  one taken from `last_step` is marked `[inferred from last_step]`. It follows script
  calls 5 deep, and renders a `wait_template` as of now, without the run's variables.

#### Commands with a trap

- **`config-check`, `reload`:** HA only *logs* a per-entity error, so both read the Core
  log across the call (`--no-log-scan` opts out). `reload --expect <entity_id>` asserts
  that the entity appeared.
- **`label add/remove`:** HA's update *replaces* the label list, so these merge first.
- **`http`:** HA 2026.8+ keeps HTTP settings in `.storage/http` and ignores `http:` in
  YAML. `http set` restarts HA and must then **promote** the change, or HA reverts it
  after 5 minutes with another restart.
- **`reload-entry`** refuses an ambiguous match, and exits 1 unless the entry ends `loaded`.

#### Time

`lib/ha-time.cjs` is the only place that formats a timestamp: Home Assistant's timezone,
with an explicit offset (`--utc` opts out). HA hands out epoch floats (history), UTC ISO
(attributes) and local time (`now()` in templates); `toMillis()` normalises all three.

`run.sh` sets `TZ` to HA's zone for the agent's own shell scripts. `ha-tools` never
relies on it, and **reads a zoneless `--from`/`--to` as UTC**.

#### Parity with ha-ws-client

`ha-tools` replaced a third-party Go binary, `ha-ws-client` (MIT, see
`scripts/commands/NOTICE`). `npm run test:parity` runs the pinned old binary and ours
against the same fake HA and compares their `--json`. Intended differences are written
down in the test; anything else is a regression. Run it before changing a ported command.

### Logs — journald only (HA 2025.11+)

**`/config/home-assistant.log` and `/api/error_log` are gone.** The second is a 404 even
though HA's developer docs still list it. Logs come from the Supervisor: `core/logs`,
`host/logs`, `supervisor/logs`, `addons/self/logs`, `host/logs/identifiers[/<id>]`,
`host/logs/boots` (`?lines=N`, `?boot=N`, `?verbose`, `?follow`). They return plain text
with ANSI colours, which need stripping. `scripts/ha-logs.sh` (`ha-tools logs`) does this;
`ha-context.sh` reads `core/logs` for the startup context.

- **Validate on the HTTP status, never on the body.** `404: Not Found` is short,
  plausible text, and was once pasted into Claude's context as if it were the error log
  for months. An app's log has no fixed format, so the content can't tell you.
- An unknown identifier answers **200 with an empty body**, like a quiet one; `ha-logs.sh`
  checks the identifier list to tell them apart.
