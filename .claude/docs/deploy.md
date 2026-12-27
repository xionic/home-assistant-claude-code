# Deploying, and the HA box over SSH

Use `tools/deploy-to-ha.sh`. Its header explains each trap it handles: the `image:`
key, login shells, tar instead of scp, rebuild versus update. This file is for what the
script doesn't do.

**Connection:** `ssh -i ~/.ssh/ha_claude -p 222 hassio@192.168.1.10`. The user is
`hassio`, not `root` (the community "Advanced SSH & Web Terminal" app); it has
passwordless `sudo`.

**Every `ha` command needs a login shell.** Without one `SUPERVISOR_TOKEN` isn't set and
it fails with `unauthorized: missing or invalid API token`:

```bash
ssh -i ~/.ssh/ha_claude -p 222 hassio@192.168.1.10 "bash -lc 'ha apps info local_claude-code-ui'"   # state, version, IP
ssh -i ~/.ssh/ha_claude -p 222 hassio@192.168.1.10 "bash -lc 'ha apps logs local_claude-code-ui'"   # app log
```

**A shell in the container** goes through docker: `ha apps exec` isn't a real
subcommand, and falls through to something else silently. The container is
`app_<slug>`, not `addon_<slug>`:

```bash
ssh -i ~/.ssh/ha_claude -p 222 hassio@192.168.1.10 "sudo docker exec app_local_claude-code-ui ha-tools --help"
```

**Troubleshooting**

- **"Permission denied" on some files while copying:** an earlier rebuild left them
  root-owned. `sudo chown -R hassio:hassio /addons/claude-code-ui` on the box, then retry.
- **`AppRebuildImageBasedError`, or an update that installs the published image instead
  of your changes:** `image:` is back in the box's `config.yaml`. Strip it with
  `sed -i '/^image:/d' /addons/claude-code-ui/config.yaml`.
- **"Local and store versions … differ, use Update instead of Rebuild":** run
  `ha store reload`, then `ha apps update`. Without the reload, `update` does nothing.
- **A deleted file still runs:** copying merges, it doesn't mirror. `--prune` lists what
  to remove.
- **A changed script doesn't show up:** bump `ARG SCRIPTS_VER` in the Dockerfile.
