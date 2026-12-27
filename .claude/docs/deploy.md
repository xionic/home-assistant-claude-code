# Deploying by hand

Moved word for word from `claude-code-ui/CLAUDE.md`, which keeps the short rules.

## Deploy Workflow

SSH key: `~/.ssh/ha_claude`. Host: `192.168.1.10:222`. **User: `hassio`**, not `root` —
this HA install uses the community "Advanced SSH & Web Terminal" app (the
official "Terminal & SSH" app has no protection-mode toggle). `hassio` has
genuine passwordless root via `wheel` (`sudo -n whoami` → `root`), so anything
needing root goes through `sudo`, not a different login.

```bash
# Copy to app directory on HA host. -O forces the legacy SCP protocol — this
# app has no SFTP subsystem, so a modern scp fails with "Connection closed"
# without it. /addons/ itself is root-owned (mkdir there needs sudo), but the
# existing claude-code-ui/ dir is hassio-owned, so copy INTO it, not onto
# /addons/ directly.
scp -O -P 222 -r claude-code-ui/* hassio@192.168.1.10:/addons/claude-code-ui/

# scp MERGES, it doesn't mirror — files removed locally since the last deploy
# stay on the host unless deleted explicitly. Diff scripts/ against the repo
# after a deploy, or track deletions by hand as below.
ssh -p 222 hassio@192.168.1.10 "rm -f /addons/claude-code-ui/scripts/<removed-file>"

# If scp reports "Permission denied" on individual files: a previous rebuild
# (which runs as root) left some files root-owned inside the hassio-owned
# directory. Fix ownership, then retry the copy:
ssh -p 222 hassio@192.168.1.10 "sudo chown -R hassio:hassio /addons/claude-code-ui"

# IMPORTANT: strip the `image:` key from the REMOTE copy so the Supervisor
# builds from the Dockerfile. config.yaml ships `image:` for STORE installs
# (prebuilt image), but with it present `need_build` is false (ATTR_IMAGE not
# in data) and `ha apps rebuild` errors (AppRebuildImageBasedError) / `update`
# pulls the published image instead of your local changes.
ssh -p 222 hassio@192.168.1.10 "sed -i '/^image:/d' /addons/claude-code-ui/config.yaml"

# `ha` CLI calls need a LOGIN shell. Non-interactive `ssh host "ha ..."` doesn't
# source the profile script that exports SUPERVISOR_TOKEN, so a bare `ha`
# command fails `unauthorized: missing or invalid API token` even with
# protection mode off and everything else correct. Wrap every `ha` call:
ssh -p 222 hassio@192.168.1.10 "bash -lc 'ha apps rebuild local_claude-code-ui'"   # same version
ssh -p 222 hassio@192.168.1.10 "bash -lc 'ha apps update local_claude-code-ui'"    # after a version bump
ssh -p 222 hassio@192.168.1.10 "bash -lc 'ha apps info local_claude-code-ui'"      # state / version
ssh -p 222 hassio@192.168.1.10 "bash -lc 'ha apps logs local_claude-code-ui'"      # startup / runtime logs

# To shell into the running container: `ha apps exec` is not a real subcommand
# (it silently falls through to something else). Use docker directly — the
# container is named app_<slug>, not addon_<slug>:
ssh -p 222 hassio@192.168.1.10 "sudo docker exec app_local_claude-code-ui ha-tools --help"
```

To bust Docker layer cache for shell script changes, bump `ARG SCRIPTS_VER` in the Dockerfile.

Rebuilding restarts the app — any in-progress Claude Code Chat session on HA drops.
