#!/bin/bash

# HA Smart Context — generates Home Assistant context memory
# Written to ~/.claude/ha-context.md and @-imported by ~/.claude/CLAUDE.md (which
# run.sh seeds once), so Claude Code auto-loads it for every session regardless
# of the working directory while the user's own CLAUDE.md edits are never
# clobbered on restart.
#
# Adapted from heytcass/home-assistant-addons (MIT)
# https://github.com/heytcass/home-assistant-addons
#
# Usage:
#   ha-context          Generate medium-detail context (default)
#   ha-context --full   Include entity ID listings per domain
#   ha-context --help   Show usage

SUPERVISOR_URL="${HA_SUPERVISOR_URL:-http://supervisor}"
OUTPUT_FILE="${HOME}/.claude/ha-context.md"
FULL_MODE=false

# Parse arguments
while [[ $# -gt 0 ]]; do
    case "$1" in
        --full)
            FULL_MODE=true
            shift
            ;;
        --output)
            OUTPUT_FILE="$2"
            shift 2
            ;;
        --help)
            echo "Usage: ha-context [OPTIONS]"
            echo ""
            echo "Generate Home Assistant context for Claude Code sessions."
            echo "Writes a CLAUDE.md file that Claude automatically loads."
            echo ""
            echo "Options:"
            echo "  --full       Include entity ID listings (detailed mode)"
            echo "  --output F   Write to file F instead of \$HOME/CLAUDE.md"
            echo "  --help       Show this help"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            echo "Run 'ha-context --help' for usage" >&2
            exit 1
            ;;
    esac
done

# --- API helpers ---

api_call() {
    local endpoint="$1"
    curl -s -m 10 \
        -H "Authorization: Bearer ${SUPERVISOR_TOKEN}" \
        -H "Content-Type: application/json" \
        "${SUPERVISOR_URL}/${endpoint}" 2>/dev/null
}

ha_api_call() {
    local endpoint="$1"
    api_call "core/api/${endpoint}"
}

# Supervisor journald log endpoints (core/logs, host/logs, addons/self/logs, …).
# These return plain text rather than JSON, coloured with ANSI escapes — strip
# those or the codes end up in the generated markdown. `Accept: text/plain` is
# what Supervisor serves by default today; sending it explicitly keeps this
# independent of that default.
#
# Returns non-zero on any non-200 so the caller can tell "no errors logged" from
# "the endpoint moved". Error bodies are short, plausible-looking text, so a
# caller checking only for empty output would print them as if they were logs.
logs_call() {
    local endpoint="$1" code
    local tmp
    tmp=$(mktemp)
    code=$(curl -s -m 10 -o "$tmp" -w '%{http_code}' \
        -H "Authorization: Bearer ${SUPERVISOR_TOKEN}" \
        -H "Accept: text/plain" \
        "${SUPERVISOR_URL}/${endpoint}" 2>/dev/null)
    if [ "$code" = "200" ]; then
        sed 's/\x1b\[[0-9;]*m//g' "$tmp"
        rm -f "$tmp"
        return 0
    fi
    rm -f "$tmp"
    return 1
}

check_prerequisites() {
    if [ -z "$SUPERVISOR_TOKEN" ]; then
        echo "Error: SUPERVISOR_TOKEN not set. This script must run inside a Home Assistant app." >&2
        exit 1
    fi

    for cmd in curl jq; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            echo "Error: '$cmd' is required but not installed." >&2
            exit 1
        fi
    done
}

# --- Section generators ---
# Each function outputs markdown to stdout. Failures produce fallback text.

section_system_info() {
    local core_info ha_config host_info

    core_info=$(api_call "core/info")
    host_info=$(api_call "host/info")
    ha_config=$(ha_api_call "config")

    local ha_version machine ha_os
    ha_version=$(echo "$core_info" | jq -r '.data.version // empty' 2>/dev/null)
    machine=$(echo "$core_info" | jq -r '.data.machine // empty' 2>/dev/null)
    ha_os=$(echo "$host_info" | jq -r '.data.operating_system // empty' 2>/dev/null)

    local hostname timezone location_name
    hostname=$(echo "$host_info" | jq -r '.data.hostname // empty' 2>/dev/null)
    timezone=$(echo "$ha_config" | jq -r '.time_zone // empty' 2>/dev/null)
    location_name=$(echo "$ha_config" | jq -r '.location_name // empty' 2>/dev/null)

    if [ -z "$ha_version" ]; then
        echo "Unable to retrieve system information."
        return
    fi

    echo "- **Home Assistant**: ${ha_version}"
    [ -n "$machine" ] && echo "- **Machine**: ${machine}"
    [ -n "$ha_os" ] && echo "- **OS**: ${ha_os}"
    [ -n "$hostname" ] && echo "- **Hostname**: ${hostname}"
    [ -n "$location_name" ] && echo "- **Location**: ${location_name}"
    [ -n "$timezone" ] && echo "- **Timezone**: ${timezone}"
}

section_entity_summary() {
    local states
    states=$(ha_api_call "states")

    if [ -z "$states" ] || ! echo "$states" | jq -e '.' >/dev/null 2>&1; then
        echo "Unable to retrieve entity states."
        return
    fi

    local total
    total=$(echo "$states" | jq 'length')

    local summary
    summary=$(echo "$states" | jq -r '
        [.[].entity_id | split(".")[0]] | group_by(.) |
        map({domain: .[0], count: length}) |
        sort_by(-.count) |
        .[] | "| \(.domain) | \(.count) |"
    ' 2>/dev/null)

    if [ -z "$summary" ]; then
        echo "0 entities found."
        return
    fi

    echo "| Domain | Count |"
    echo "|--------|-------|"
    echo "$summary"
    echo ""
    echo "**Total: ${total} entities**"

    if [ "$FULL_MODE" = true ]; then
        echo ""
        echo "### Entity Details"
        echo ""

        local domains
        domains=$(echo "$states" | jq -r '
            [.[].entity_id | split(".")[0]] | unique | sort | .[]
        ' 2>/dev/null)

        for domain in $domains; do
            local entities count
            entities=$(echo "$states" | jq -r --arg d "$domain" '
                [.[] | select(.entity_id | startswith($d + ".")) | .entity_id] | sort | .[]
            ' 2>/dev/null)
            count=$(echo "$entities" | wc -l)

            echo "**${domain}** (${count}):"

            local shown=0
            while IFS= read -r entity_id; do
                [ -z "$entity_id" ] && continue
                echo "- \`${entity_id}\`"
                shown=$((shown + 1))
                if [ "$shown" -ge 10 ] && [ "$count" -gt 10 ]; then
                    local remaining=$((count - 10))
                    echo "- *...and ${remaining} more*"
                    break
                fi
            done <<< "$entities"
            echo ""
        done
    fi
}

section_addons() {
    local addons_data
    addons_data=$(api_call "addons")

    if [ -z "$addons_data" ] || ! echo "$addons_data" | jq -e '.data.addons' >/dev/null 2>&1; then
        echo "Unable to retrieve app information."
        return
    fi

    echo "$addons_data" | jq -r '
        .data.addons[] |
        select(.installed == true) |
        "- \(.name) v\(.version) (\(.state))"
    ' 2>/dev/null | sort
}

# HA 2025.11 removed /config/home-assistant.log on HAOS/Supervised installs and
# moved Core logging to the systemd journal. The Core REST endpoint this used to
# call, `/api/error_log`, went with it and now 404s (undocumented — it's still in
# the dev docs). Read the journal through the Supervisor instead; `hassio_api`
# in config.yaml is what grants access.
section_recent_errors() {
    local log_text
    # The old check only rejected empty output, so once the endpoint began
    # 404ing its body ("404: Not Found") was pasted in verbatim as though it
    # were log content — the failure read as data and went unnoticed. Fail on
    # the status code instead, and say so out loud.
    if ! log_text=$(logs_call "core/logs?lines=200"); then
        echo "Unable to retrieve the Home Assistant log (\`core/logs\`). Try \`ha-tools logs\` for details."
        return
    fi

    local errors
    errors=$(echo "$log_text" | grep -E ' (ERROR|WARNING) ' | tail -20 | cut -c1-200)

    if [ -z "$errors" ]; then
        echo "No recent errors or warnings."
        return
    fi

    echo '```'
    echo "$errors"
    echo '```'
}

# Repairs are what Settings → Repairs shows — often the "warning" a user asks
# about, and in neither the log nor config-check. WebSocket-only, so this goes
# through ha-tools rather than curl.
section_repairs() {
    local tools json
    tools="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/ha-tools.sh"
    if [ -z "${HA_WS_URL:-}" ] && [ -n "${HA_SUPERVISOR_URL:-}" ]; then
        export HA_WS_URL="${HA_SUPERVISOR_URL/#http/ws}/core/api/websocket"
    fi
    if ! json=$(timeout 20 bash "$tools" repairs --json 2>/dev/null) \
        || ! echo "$json" | jq -e '.success == true' >/dev/null 2>&1; then
        echo "Unable to retrieve repair issues. Try \`ha-tools repairs\`."
        return
    fi
    if [ "$(echo "$json" | jq '.data | length')" = "0" ]; then
        echo "No active repair issues."
        return
    fi
    echo "$json" | jq -r '.data[] |
        "- **\(.severity)** `\(.domain)` / `\(.issue_id)`" +
        (if .breaks_in_ha_version then " — breaks in \(.breaks_in_ha_version)" else "" end)'
    echo ""
    echo "Details: \`ha-tools repairs\`. Fix the cause; only ignore one if the user asks."
}

# --- Main generation ---

generate_claude_md() {
    local timestamp
    timestamp=$(date '+%Y-%m-%d %H:%M:%S')

    local tmp_file
    tmp_file=$(mktemp "${OUTPUT_FILE}.XXXXXX")

    cat > "$tmp_file" << HEADER
# Home Assistant Context

> Auto-generated by Claude Code Chat app. Run \`ha-context\` to refresh.
> Last updated: ${timestamp}

## System

HEADER

    section_system_info >> "$tmp_file"

    cat >> "$tmp_file" << 'DIVIDER'

## Entities

DIVIDER

    section_entity_summary >> "$tmp_file"

    cat >> "$tmp_file" << 'DIVIDER'

## Installed Apps

DIVIDER

    section_addons >> "$tmp_file"

    cat >> "$tmp_file" << 'DIVIDER'

## Recent Errors

DIVIDER

    section_recent_errors >> "$tmp_file"

    cat >> "$tmp_file" << 'DIVIDER'

## Repairs (Settings → Repairs)

DIVIDER

    section_repairs >> "$tmp_file"

    cat >> "$tmp_file" << 'APIREF'

## ⚠️ Never restart Home Assistant without the user's permission

**Ask the user before anything that restarts or stops Home Assistant** —
`homeassistant.restart` / `homeassistant.stop`, `ha core restart`, a host
reboot, or `ha-tools http set` (which restarts HA to apply the settings). A
restart takes every automation, dashboard and device offline for a minute or
more. Prefer a reload (`ha-tools reload <domain>`), which needs no permission.
If a change genuinely needs a restart, say so and let the user choose when.
The app also stops and asks the user itself when a command looks like a
restart, in every permission mode; if they decline, do not try another route.

## ⚠️ Safety — never touch `.storage` or the database directly

**Always ask the user before editing anything under `/config/.storage/` or the
recorder database (`home-assistant_v2.db`).** Those files are HA's internal
state: they only load on a full restart (not a reload), bypass HA's validation,
and a stray byte corrupts them. Prefer service calls, `ha-tools`, and YAML
edits — all of which apply cleanly via a reload.

- To set a helper's value, **call its service** — don't edit `.storage`:
  `ha-tools call input_number set_value '{"entity_id":"input_number.x","value":42}'`
  `ha-tools call input_text set_value '{"entity_id":"input_text.note","value":"hi"}'`
- **The `http:` block in `configuration.yaml` is ignored since HA 2026.8** —
  the HTTP server settings (ip_ban_enabled, login_attempts_threshold, trusted
  proxies, CORS, port, SSL) moved to `.storage/http`. Don't edit either: read
  them with `ha-tools http show`, change them with `ha-tools http set k=v --yes`
  (restarts HA — ask first). A leftover `http:` block raises a repair.
- **Template sensors are read-only** — they recompute from other entities and
  reset to `unknown` on every reload, so you can't "seed and revert" a value into
  one. For a persistent user-set value use an `input_number` / `input_text` helper.
- **Integration credentials** (API keys, tokens, passwords) live in
  `.storage/core.config_entries`. **Ask the user before reading them**, even
  read-only, and never print, log or echo one — pass it straight into the one
  command that needs it.

## Live Home Assistant Access — USE THESE TOOLS

There is **no Home Assistant MCP server**. Interact with HA using these
pre-installed CLI tools via Bash. Authentication is automatic via
`$SUPERVISOR_TOKEN` — **never ask the user for a token**.

```bash
# ONE tool: ha-tools. `ha-tools --help` lists every command; `ha-tools <command> --help`
# gives its options and examples. Flags work in any position. --json prints one line,
# {"success":…,"command":…,"data":…}, and `success` always agrees with the exit code.
# Times are in HA's timezone with an offset; --utc for UTC. The container's own clock
# (`date`, `date -d 17:00`) is set to HA's timezone too.

# What is a thing doing / what is it now?
ha-tools state sensor.car_12v_battery_voltage --json
ha-tools states-filter "sensor.*battery*" --show-age   # flags entities not updated for an hour
ha-tools entities battery --json                       # search the entity registry
ha-tools template '{{ states("sensor.temperature") }}'
ha-tools device-health cover.x                         # is it responsive?

# What happened, and in what order?  (window: `... 6` hours, --hours, --days, or --from/--to)
ha-tools timeline light.hall binary_sensor.stairs --days 3 --between 22:00-07:00   # several entities, one clock
ha-tools history sensor.temperature 6                  # one entity, last 6 hours (--full adds attributes)
ha-tools stats sensor.energy_cost --days 14            # long-term statistics (--period day|week|month)
ha-tools logbook light.hall 6

# Why did an automation or SCRIPT do that?  Start small; `trace`/`trace-latest` print the whole raw trace.
ha-tools running                                       # what is executing now, for how long, in what mode
ha-tools trace-stuck script.x                          # which step/branch an unfinished run waits on
ha-tools trace-timeline script.x                       # every step of the newest run, in order
ha-tools trace-summary automation.x                    # run counts, latest run, what started it
ha-tools traces --domain script                        # stored runs (--domain automation is the default)
ha-tools trace-watch automation.x --timeout 100s       # block until it really fires (for longer: run in background)

# Editing automations safely.   [these change HA: call, fire-event, reload, lovelace save/create/delete, http set, repairs ignore, ws, label, entity, device remove, reload-entry]
ha-tools automation show automation.x                  # the config HA has loaded right now
ha-tools automation yaml automation.x                  # its automations.yaml block, numbered
ha-tools config-check                                  # validate BEFORE reloading (exit 1 = invalid)
ha-tools reload                                        # reload automations (or: reload all)
ha-tools reload template --expect cover.x              # ...and fail if the entity isn't there
ha-tools call light turn_on '{"entity_id": "light.living_room", "brightness_pct": 80}'

# Home Assistant itself
ha-tools repairs                                       # Settings → Repairs: the "warnings" users mean
ha-tools http show                                     # HTTP server settings (NOT the http: YAML)
ha-tools ws <type> '<json>'                            # any raw WebSocket command, when nothing below fits — never write your own client

# Registry edits (these change HA). Labels are `ha-tools label …`, NOT raw ws.
ha-tools label list                                    # labels: label_id, name, icon, color
ha-tools label add light.x claude [--create]           # entity_id or device id; keeps existing labels (a label is its id or its name)
ha-tools label remove light.x claude ; ha-tools label create "Claude" --icon mdi:robot
ha-tools entity rename sensor.a sensor.b               # also: entity name <id> "Text", entity remove <id>, entity show <id>
ha-tools device remove <device_id> [--entry <entry_id>]   # detaches from a config entry; HA refuses if the integration can't
ha-tools entries [domain]                              # config entries: entry_id, domain, title, state, reason
ha-tools reload-entry <entry_id|domain|title>          # reload one integration, report its final state (exit 1 unless loaded)

# Logs. There is NO /config/home-assistant.log and the REST endpoint /api/error_log
# returns 404 (both removed in HA 2025.11 when Core logging moved to the systemd
# journal) — do not try to read either.
ha-tools logs                                          # last 100 lines of the Core log
ha-tools logs --errors -n 500                          # -n is a line budget applied BEFORE --errors
ha-tools logs self -n 200                              # this app's own log; also: supervisor, host, <app id> (see --units)

# Dashboards (WebSocket; REST /api/lovelace/* returns 404, do NOT use it)
ha-tools lovelace list
ha-tools lovelace get my-dashboard > /tmp/d.json       # edit the file, then:
ha-tools lovelace save /tmp/d.json my-dashboard
ha-tools lovelace create my-room "My Room"             # url_path needs a hyphen; new dashboards start empty
ha-tools lovelace delete my-room

# REST is fine for states/services only:
curl -H "Authorization: Bearer $SUPERVISOR_TOKEN" http://supervisor/core/api/states
```

For YAML-mode dashboards (not listed by `ha-tools lovelace list`), edit the YAML files
in `/config` directly. See the `homeassistant-config` skill for YAML patterns.

## Waiting for something

`ha-tools call` waits until Home Assistant has finished the service, which for
`automation trigger` or a script is the whole run. It stops waiting after 100s
(`--timeout` to change it) and says the call is still running; `--no-wait`
returns straight away. Then follow it with `ha-tools running` / `trace-stuck`.
**Don't trigger an automation to "test" it** if it acts on real devices or
services: its actions run for real.

To wait for something:
- **Up to about 2 hours, in this chat:** run a polling loop in the background
  (`until <check>; do sleep 30; done`), or use the Monitor tool if you have it.
  Don't chain foreground `sleep`s.
- **Longer, or anything that must happen at a set time:** background jobs end
  after 2 hours, or when the app restarts, and nothing is left behind. Create a
  temporary Home Assistant automation instead (labelled like anything else you
  create), name it as temporary, and tell the user it exists. Have it disable
  itself after it runs, or remind the user to remove it.
- The container clock is in Home Assistant's timezone, so `date -d 17:00` is
  local time.

## Linking to Home Assistant in your replies

The chat UI turns any bare `entity_id` you mention into a link automatically —
just write `sensor.kitchen_temp` or `automation.garage_check` normally, no markup
needed. (It links only real entities, and skips fenced code blocks.)

For anything without an entity_id — a **dashboard** especially — write a markdown
link yourself, using a root-relative path so it works on any HA URL:

```markdown
[My Room](/my-room)                       <!-- dashboard, by its url_path -->
[Garage check](/config/automation/edit/1637680802337)   <!-- automation, by its `id` attribute -->
[Kitchen temp](/history?entity_id=sensor.kitchen_temp)  <!-- entity history -->
```

When you create or change something, link it so the user can jump straight to it.
APIREF

    # Other apps' config folders — only advertised when the option enables it.
    # While disabled, /addon_configs is blocked at the tool layer, so we don't
    # mention it (Claude would only hit a denial).
    if [ "${ALLOW_ADDON_CONFIGS:-false}" = "true" ]; then
        cat >> "$tmp_file" << 'ADDONCFG'

## Other Apps' Configuration — `/addon_configs`

Access to other apps' config folders is **enabled**. Each app's config is
mounted at `/addon_configs/<repo>_<slug>/` — e.g. `/addon_configs/local_myaddon/`
or `/addon_configs/a0d7b954_zwavejs/` (`local_` for locally-installed apps, a
short hash for store apps). Read and edit these to help configure other
apps. Treat them as carefully as `/config`: they often hold secrets, and the
owning app usually needs a restart to pick up changes — confirm with the user
before editing.
ADDONCFG
    fi

    # ESPHome capability — only advertised when enabled, so Claude doesn't reach
    # for a CLI that isn't installed.
    if [ "${ENABLE_ESPHOME:-false}" = "true" ]; then
        cat >> "$tmp_file" << ESPHOMEMD

## ESPHome (\`enable_esphome\` is on)

The \`esphome\` CLI is available. Device YAML lives in \`${ESPHOME_CONFIG_DIR:-the ESPHome app config folder}\`
(also in \`\$ESPHOME_CONFIG_DIR\`). Validate → compile → flash → debug:

\`\`\`bash
esphome config  "\$ESPHOME_CONFIG_DIR/<device>.yaml"   # validate (do this first)
esphome compile "\$ESPHOME_CONFIG_DIR/<device>.yaml"   # build firmware
esphome upload  "\$ESPHOME_CONFIG_DIR/<device>.yaml"   # OTA flash (confirm with the user first)
esphome logs    "\$ESPHOME_CONFIG_DIR/<device>.yaml"   # stream device logs to debug
\`\`\`

Always validate before compiling/flashing; confirm before you flash real hardware;
never print \`secrets.yaml\` values. See the **esphome** skill for the full workflow.
If \`esphome\` reports it isn't installed, first-time background setup is still
running — tell the user to wait a few minutes, don't try to install it yourself.
ESPHOMEMD
    fi

    chmod 644 "$tmp_file"
    mv "$tmp_file" "$OUTPUT_FILE"
}

main() {
    check_prerequisites
    echo "Generating Home Assistant context..." >&2
    generate_claude_md
    local detail="medium"
    [ "$FULL_MODE" = true ] && detail="full"
    echo "HA context (${detail}) written to ${OUTPUT_FILE}" >&2
}

main "$@"
