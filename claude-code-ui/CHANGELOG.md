## Unreleased
- **Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 are in the model picker.** The Claude Code engine is updated to the latest version (Agent SDK 0.3.358). Which models you see depends on your plan
- **Search your chats.** The Sessions list has a search box at the top. It searches everything you and Claude wrote, not just chat titles, shows where each chat matched, and puts the best matches first. Part of a word is enough ("autom" finds "automation"), and small typos still match. Opening a result takes you to the match in that chat
- **Your plan's usage limits are shown above the message box**, for example "5h 15% · week 19%". The line turns amber at 75% and red at 90%. Tap it to see when each limit resets (`/usage` lists them too). The figures update after every reply. They only appear with a Claude subscription, not with an API key
- **You can send a message while Claude is working.** Type while it works and the Stop button becomes Send. Your message is added to the reply in progress instead of stopping it (Stop is still there when the box is empty). A message from another tab or your phone is added the same way, so it no longer cuts off the reply or kills a background task
- **Settings can't be corrupted by a restart or power cut.** The auto-continue, notification and last-opened-chat settings are now saved in a way that can't leave a half-written file
- **Attached GIFs keep moving and PNGs keep their transparency.** Every attached image used to be converted to JPEG; now one that is already a normal size is sent unchanged, and only large photos (or formats like HEIC) are shrunk
- **About 350 MB smaller.** The image no longer includes a second copy of the Claude Code engine built for a different kind of Linux, which could never run here. Updates download faster, especially on a Raspberry Pi
- **Tapping a notification opens the app again.** It went to an old Home Assistant address that now shows "not found"
- **Text in Claude's replies can no longer run as code.** If a reply contained HTML (for example a log line or a web page Claude was quoting), the app drew it as real page content, and some of it could run as script inside Home Assistant's page. HTML in a reply is now shown as plain text, links can only go to normal web addresses, and the app tells the browser to refuse any script it didn't ship itself
- **One malformed message can no longer stop every chat.** A message to the app with no text in it crashed the whole server, ending every running reply; it is now ignored. Chat names sent by the browser are also checked, so they can only ever refer to a saved chat
- **A long search no longer hangs.** Typing or pasting more than 200 characters into the chat search left it on "Searching…" for ever
- **A message refused because too many chats are running is no longer lost.** Your text and attachments go back into the message box, ready to send again once a chat finishes. Before, the box was emptied and the message was gone
- **The usage-limit banner stays with the chat that hit the limit.** It used to follow you to other chats and new ones, where its Resume automatically button turned the setting on without scheduling anything, so the stopped chat never carried on
- **A prompt you've answered on another device no longer stays open when you come back.** If your phone lost its connection (for example the app was in the background) while you answered a permission prompt or question elsewhere, it showed the old card again when it reconnected, and answering it did nothing. The same happened after the app restarted. Only prompts that are still waiting are shown now
- **Switching to Plan while Claude is working now actually holds it to Plan.** The switch never reached Claude, so it carried on as before, but the app approved every action it took without asking, including commands that change or delete files. Now Claude is put into Plan mode, and until it has switched you're still asked
- **A reply that fails partway no longer loses the conversation.** After an error (for example Anthropic's servers being busy), your next message silently went to a brand-new chat that knew nothing of what came before, while the screen looked like the same chat. It now carries on in the same chat. If a chat really can't be reopened, the app says it has started a new one
- **Answers to questions with the same heading are kept apart.** When Claude asked two questions under the same short heading (for example two marked "Light"), the second answer overwrote the first and Claude was told it twice
- **Attached photos and files are still shown after a reload.** They disappeared from the chat when you reloaded or opened it later, and your message showed the app's note to Claude, with file paths, instead. They're shown again, or named, if the file has since been cleared out (uploads are kept for a week)
- **A chat finishing a background task looks the same before and after a reload.** It used to lose its Stop button once Claude's reply ended, though the task was still running, while a reload showed "Working…" instead. Now Stop stays until the task is done, with no "Working…" while Claude isn't replying
- **Broken YAML is now caught before it's saved.** The check that should stop Claude saving a `.yaml` file with a syntax error never ran, so every file went through. It works now, and tells Claude which line is wrong so it can fix it. Home Assistant's own tags, such as `!include` and `!secret`, are fine
- **Every chat stopped by the usage limit carries on.** If two or more chats hit the limit together, only the last one to stop was resumed, or offered the Resume automatically button. Now each chat has its own
- **The phone notification stays until nothing needs you.** Answering a question removed it even when a permission prompt was still waiting

## 1.18.0
- **Claude can edit the registries without writing its own WebSocket client.** New `ha-tools label` (list, create, add to or remove from an entity or device — by label name or id, keeping the labels already there), `ha-tools entity` (rename an entity_id, set its friendly name, remove it from the registry), `ha-tools device remove`, `ha-tools entries` (list integrations' config entries and their state) and `ha-tools reload-entry` (reload one integration by entry id, domain or title, wait for it to finish and report whether it ended up loaded; if the name matches several it lists them instead of guessing)
- **A message sent just as a background task finished could be lost.** If Claude had a background task running (a watcher, a subagent) and it finished just as you sent a message, your message appeared in the chat but never reached Claude. It now always arrives. Claude's own follow-up after a background task finishes is also no longer cut off partway through, which could make its tool calls fail
- **Sending a message right after Claude replies no longer stops its background task**, and the chat no longer loses its "working" indicator when a new message replaces a reply in progress
- **The app's clock now uses Home Assistant's timezone.** Shell commands Claude runs (`date`, or scheduling with `date -d 17:00`) used UTC, which is an hour out in summer. `uptime`, `ps` and `free` are also now available
- **`ha-tools call` no longer hangs on a long automation or script.** It stops waiting after 100 seconds (change this with `--timeout`), or straight away with `--no-wait`, and reports that the call is still running in Home Assistant. Before, triggering an automation that has waits could run past the 2-minute command limit and carry on unwatched
- **Better guidance for Claude** on waiting (a temporary automation for anything over two hours, instead of background jobs that die), on not triggering real automations just to test them, and on asking before it reads an integration's stored credentials
- **`ha-tools lovelace save` confirms the save.** It used to print just `null` when it worked
- **Claude no longer restarts Home Assistant without asking you.** Anything that would restart or stop Home Assistant (or reboot its host) now stops and shows a permission prompt first — in every permission mode, including Bypass and Auto, and switching modes doesn't answer it for you. Say no and Claude is told not to look for another way. Claude is also instructed to prefer a reload, and to leave the timing of any restart to you
- **Repairs are visible to Claude.** The warnings under Settings → Repairs appear in neither the log nor a config check, so Claude couldn't see them. They're now listed in its startup context, and a new `ha-tools repairs` command lists them (and can ignore one if you ask)
- **Home Assistant's HTTP settings can be read and changed properly.** Since Home Assistant 2026.8 the `http:` section of `configuration.yaml` is ignored (the settings moved to Settings → System → Network), so Claude's edits there silently did nothing. `ha-tools http show` reads the real settings, and `ha-tools http set` changes them. It restarts Home Assistant, so it asks you first, and it confirms the new settings once HA is back up, which stops Home Assistant undoing them five minutes later. `ha-tools config-check` now warns about a leftover `http:` block
- **`ha-tools ws`** sends any Home Assistant WebSocket command directly, so Claude no longer writes its own client for things like labels
- **Long chats open much faster.** Only the most recent part of a chat is drawn when you open it, and earlier messages appear as you scroll up to them (Find still searches the whole chat). Reading a chat back from disk, and building the Sessions list, no longer re-reads every file in full each time — on a Raspberry Pi a long chat took about a second to load before anything was shown, and the Sessions list almost as long again
- **Renamed to Claude Code Chat** (formerly "Claude Code UI"). Only the name shown in Home Assistant and in the app changed — existing installs update in place, keeping their settings, chats, ingress link, and the `claude_code_ui_attention` event
- **Chats can run at the same time.** Switching to another chat, or starting a new one, no longer stops the one that's working — it carries on in the background and its reply is there when you go back. Each tab (or phone) now picks its own chat, so you can watch one on your phone while another runs on your desktop. The **Sessions** list marks chats that are working, finishing up in the background, or waiting for your answer, and the Sessions button shows a dot when a chat other than the one on screen is working or needs you. Notifications name the chat when more than one is running. Stop, and the permission-mode picker, apply to the chat you're looking at; a usage-limit auto-resume continues the chat that hit the limit even if you're on another. Each running chat is its own Claude Code process and uses memory, so there's a new **Maximum chats running at once** option (default 3) — a prompt that would go over it is refused with a message instead of being started
- **Updated to the current Claude Code engine** (Agent SDK 0.3.330, from 0.3.302)

## 1.17.0
- **Notifications.** Settings has a new **Notify** section: pick one of Home Assistant's `notify.*` services (e.g. your phone's companion app) and choose whether to be told when a reply finishes and/or when Claude needs you (a permission prompt or a question). The server sends the push, so it reaches a phone whose browser has gone to sleep; tapping it opens the app, and it clears itself once answered. Nothing is sent while a tab is open and visible. Each alert also fires a `claude_code_ui_attention` event for your own automations. Desktop tabs get a title badge and, if allowed, a browser notification.
- **Script traces, and "what is running right now".** Claude can now read the trace of a *script* the same way it always could an automation's — every trace command takes `--domain script` or just a qualified name like `script.nick_blind_creep_open` — including steps nested inside `parallel`, `choose` and `if`, which it can place back in the script (`sequence[1] › parallel branch 0 › sequence[2]`). Two new commands: **`ha-tools running`** lists every automation and script executing right now, how long each has been going, its run mode and when it last triggered — so a `mode: single` script that is quietly swallowing every new trigger is obvious at a glance — and **`ha-tools trace-stuck script.x`** shows which step an unfinished run is on and what it is waiting for (a delay and how much of it is left, a `wait_template` and whether it would pass right now, or another script it called, which it follows into)
- **One command-line tool, one name: `ha-tools`.** Claude's Home Assistant commands were spread over six names (`ha-ws-client`, `ha-history`, `ha-stats`, `ha-timeline`, `ha-lovelace`, `ha-logs`) that behaved differently; they are now one tool, so every command takes `--help` with examples and the same flags in any position, and `--json` means the same thing everywhere: one line, `{"success":…,"data":…}`, where `success` always agrees with the exit code (an invalid `config-check`, or a `reload --expect` that missed, now says `success:false` as well as exiting 1). `ha-ws-client` used to be a separate downloaded program; it is built in now and the app downloads nothing for it. **This is a clean break — the old names are gone:** `ha-history sensor.x` is `ha-tools history sensor.x`, and so on for `stats`, `timeline`, `lovelace` and `logs`. Four duplicate commands were removed (`trace-debug` is `trace`, `history-full` is `history --full`, `watch` is `monitor`, `states-json` is `states-filter '*'`). What changes in practice:
  - `history`, `stats` and `timeline` accept either a date range or a plain "last N hours" (`ha-tools history sensor.x 6`)
  - **JSON shapes changed:** `history` and `stats` used to print Home Assistant's raw object by default and with `--format json` — the default is now readable text and `--json` gives the envelope (the raw points are in `data`); `timeline --format json` and `automation list` use the same envelope (their zone moved to `timezone`, their rows into `data`)
  - a command refuses an option it would ignore (`--max-items`, `--from`/`--to`, `--show-age` exist only where they do something), and `--no-timestamps`, which nothing honoured, is gone
  - `--compact` never drops fields, and the help marks the commands that change Home Assistant (`call`, `fire-event`, `reload`, dashboard `save`/`create`/`delete`)
  - `trace-watch` now waits 100 seconds by default instead of 15 minutes — a command that runs in the foreground is cut off after about two minutes, so the longer wait never got to report. Pass `--timeout` and run it in the background for a longer one
  - fixed along the way: the "latest" trace was the *oldest* stored one, trace timelines and variables came out in random order, `trace-actions` found nothing for a script, and `stats-multi` would occasionally crash


## 1.16.0
- **Claude Haiku 5.5 is here** — it takes Haiku 4.5's place in the menu; if you'd already picked Haiku 4.5 it keeps working and still shows by name
- **Updated to the current Claude Code engine** (Agent SDK 0.3.302, from 0.3.284)
- **A background agent can now deliver its report after Claude's own reply has already finished.** When Claude spawned a background subagent and moved on, a real conversation could end up where the subagent's hand-off and every tool call after it were silently refused — reported as if the user had declined, with no indication anything had gone wrong. The underlying cause: the app was telling the engine the turn was a one-shot exchange, so once Claude's own reply ended, the engine closed its side of the connection to the background work — even though it was still running. The app now keeps that connection open until everything it started has actually finished, in every permission mode
- **A background task finishing no longer shows up as a stray message from "you".** The system's own note that a background task completed could appear in the chat as if you had typed it — confusing on its own, and worse if the one ending with "the task was not delivered" looked like your own words. It's now a plain "Background agent finished: …" line, and a delivered report is clearly labelled as coming from the background agent, not from you
- **A "background task running" note appears above the message box** while a subagent or a backgrounded command is still finishing up, and the app log no longer claims the conversation is stuck quiet while that's all that's happening
- **A permission prompt survives closing the tab it appeared on.** Backgrounding the app or losing the connection while a tool call is waiting on you used to mean it gave up and refused that call; it now waits, exactly like a question Claude asks you, and any tab you open afterwards can still answer it. The one exception: an unattended auto-continue resume with nobody around will now wait for someone to open the app, rather than refusing and ending the run on its own

## 1.15.0
- **Claude Sonnet 5.5 is here** — it takes Sonnet 5's place in the menu; if you'd already picked Sonnet 5 it keeps working and still shows by name
- The Home Assistant suggestions subagent now runs on Sonnet 5.5
- **Updated to the current Claude Code engine** (Agent SDK 0.3.284, from 0.3.282)

## 1.14.0
- **The diagnostic endpoints now require a Home Assistant admin token.** With **Debug mode** switched on, the app exposed a set of `/diag` endpoints that anything else on Home Assistant's internal app network could call with no credential at all — including one that runs a prompt with every tool auto-approved, and others that hand back your conversation transcripts. They now need a long-lived access token belonging to an **admin** user (`Authorization: Bearer <token>`), checked against Home Assistant itself, and refuse everything else. Nothing on your home network could ever reach them, and Debug mode is off by default, so a normal install was never exposed — but if you have it on, or you script `/diag`, you now need the header

## 1.13.0
- **Claude Opus 5.5 is here** — Anthropic's new default Opus, with a 1M-token context window. It takes Opus 5's place in the menu; if you'd already picked Opus 5 it keeps working and still shows by name
- **Updated to the current Claude Code engine** (Agent SDK 0.3.282, from 0.3.274)

## 1.12.0
- **Claude Fable 5.1 is now in the model picker** — Anthropic's most capable model, for the hardest and longest-running jobs. It sits above Opus, and costs accordingly, so it's there when you want it rather than as the default
- **The model list now follows Claude Code instead of going stale.** It used to be a list written into this app by hand, which meant every new Anthropic model needed an app update before you could pick it — and it would happily offer you models your account can't actually run. The app now asks Claude Code which models *your* account may use and builds the menu from that, with the same names and descriptions you'd see in the terminal. A model you'd already picked is kept, by name, even if it's no longer on the list
- **Updated to the current Claude Code engine** (Agent SDK 0.3.274, from 0.3.237 — about two months of fixes and model updates)
- **Your claude.ai connectors no longer load into Home Assistant.** The newer engine brings the Gmail, Drive and Calendar connectors from your claude.ai account into every session automatically. That's welcome in a terminal and wrong here: this app is for your house, their tools would have appeared with no permission prompt at all — not even in Ask mode — and reached your mailbox. They're now switched off for this app; nothing else about your claude.ai account changes

## 1.11.0
- **The message box no longer sits below the bottom of the screen on a phone browser.** Opened in Safari or Chrome rather than the Home Assistant app, the chat was laid out against the full height of the page Home Assistant gives it — which, while the browser's address bar is showing, is taller than the screen. The message box and send button fell off the bottom, nothing you could swipe would bring them back, and dragging Home Assistant's own toolbar to reach them pushed this app's header off the top instead. It now measures how much of the screen it can actually see and fits itself to that, following along as the address bar comes and goes. Permission prompts and questions do the same, so their buttons can't end up out of reach either — and the on-screen keyboard no longer covers what you're typing. Home Assistant's own toolbar stays put too: if its page gets scrolled and the menu button disappears off the top, the app puts it back rather than quietly spreading into the gap
- **Switching to another chat while Claude is working now asks first.** Picking a past conversation from Sessions silently stopped the turn in progress, which looked exactly like the reply having been lost. It now says what will happen and waits for you — and the same warning covers the new-chat button and `/new`, which could previously slip past it
- **`ha-tools config-check` catches the errors it used to miss.** It reported "valid" for a config Home Assistant would load *without* the entity you had just written: a bad option in a `template:` or platform entry doesn't stop the config loading, it just makes Home Assistant drop that entity and carry on — and the endpoint the check relied on never mentioned it. Claude followed the tool's own advice, reloaded, and moved on believing a blind was set up that did not exist. The check now reads what Home Assistant logs *while it is checking*, names the file, line and key, and fails
- **`ha-tools reload` verifies the reload instead of the phone call.** It used to report success whenever the request went through. It now surfaces the same errors, and `--expect <entity_id>` will fail if the entity you just wrote doesn't actually appear

## 1.10.0
- **Updated to the current Claude Code engine** (Agent SDK 0.3.237, from 0.3.165 — about two and a half months of fixes and model updates). Nothing changes in how the app is used
- **The slash-command menu only lists commands that do something here.** Commands that exist to control a terminal — `/exit`, `/statusline` and the like — were being offered in the browser, where there is no terminal to exit; they are now filtered out
- **Claude can ask you questions properly again.** When it needs a decision it now puts the options on screen — one question per screen, with an "Other" box for when none of them fit — instead of burying the question in a paragraph of text. It had been switched off because the question never actually reached the browser; it's now intercepted before it runs, so the answer reliably gets back to Claude. A question **waits indefinitely** — backgrounding the app or letting your phone sleep no longer answers it "closed without answering" behind your back; it's still there, on the strip above the message box, whenever you come back
- **A question or permission prompt can be set aside without answering it.** Close it with ✕ and the chat is yours to read; a bar above the message box keeps the request and takes you back to it when you've worked out the answer. Nothing is decided for you, and the turn stays paused
- **Usage limits now say what happens next, where you'll actually see it — and actually get detected.** A limit can throw its own error *after* falsely reporting the turn as successful, which was slipping past detection entirely: no notice, nothing scheduled, and the conversation wrongly marked stale (so the next message started a new chat instead of continuing it — nothing was lost, but it looked like it). The chat now gets a note at the exact point it stopped — when the limit resets, and whether anything is going to pick it up — and if auto-continue is off, the bar above the message box offers to switch it on for *this* limit rather than only the next one
- **Runs of tool calls fold away as they happen**, not once the turn ends — a long turn no longer unfurls into a wall of tool calls before tidying itself up. The folded row names the call that's running right now, and afterwards which tools ran and whether any failed
- **↑ / ↓ arrows to step through your own messages** in a long chat, at the top and bottom right. They appear when you scroll and fade again when you stop
- **Fixed the controls scrolling out of reach on a mobile browser** — scrolling the chat past its end no longer drags the Home Assistant page (and this app's own header) away with it
- **Claude can read your Home Assistant logs again.** Home Assistant 2025.11 stopped writing `home-assistant.log` and removed the API this app used to read it, so the "Recent Errors" section of Claude's startup context had quietly been showing `404: Not Found` instead of your actual errors. It now reads the real log
- **New `ha-logs` tool** — Claude can pull the Core, Supervisor, host, or any app's log on demand (`ha-logs --errors`, `ha-logs self`, `ha-logs app_core_mosquitto`), so "why did my automation fail last night?" can actually be answered. Previously it had no way to reach the logs at all
- A failed log fetch now says so plainly in Claude's context rather than passing the error text off as log content
- **Claude can now debug automations properly.** New `ha-timeline` merges several entities' state changes onto one clock (`ha-timeline light.hall binary_sensor.stairs --days 3 --between 22:00-07:00`) — the "what happened, in what order?" question behind most automation timing bugs, which previously meant Claude writing a throwaway script every time
- **Safe automation edits end to end** — `ha-tools config-check` checks your config's syntax and structure before a reload (and fails loudly if it won't load at all), `ha-tools reload` applies it without restarting HA, and `ha-tools automation show` / `yaml` show what HA actually has loaded versus what's in your `automations.yaml`
- **`ha-tools trace-watch` waits for an automation to genuinely fire** and reports what happened — including runs that its conditions blocked, which is usually the answer when "it just doesn't work". Previously the only way to test a changed trigger was to physically trigger it and hope Claude was still watching
- **Times are consistent everywhere now.** Every helper prints your Home Assistant timezone with an explicit offset (`2026-08-12 23:27:42+01:00`) instead of a mix of raw epoch numbers and UTC — Claude was converting between three different formats by hand, one arithmetic slip away from quietly telling you the wrong time
- **All of Claude's Home Assistant helpers are now one `ha-tools` command** — `ha-tools history / stats / lovelace / logs`, plus `ha-tools ws` for entity states and service calls. `ha-tools --help` lists everything in one place, so Claude can check what it has instead of guessing. Nothing you or Claude already use changes: `ha-history`, `ha-stats`, `ha-lovelace` and `ha-logs` still work exactly as before, as names for the same command

## 1.9.3
- Model picker updated to the current Claude models: **Opus 5** and **Sonnet 5** replace Opus 4.8 and Sonnet 4.6 (Haiku 4.5 is unchanged). If you'd already picked an older model it keeps working and still shows by name — switch in **Settings → Model** to move up
- The Home Assistant suggestions subagent now runs on Sonnet 5

## 1.9.2
- Wording brought in line with Home Assistant's current terminology — add-ons are **apps**, and the install steps in the README now match the real path (**Settings → Apps → Install app → ⋮ → Repositories**). Thanks to Sir_Goodenough on the community forum for flagging it
- Folder mappings updated to Home Assistant's current names (`homeassistant_config` and `all_app_configs`), replacing the deprecated `config` / `all_addon_configs`. Nothing moves inside the app — Home Assistant's config stays at `/config` and other apps' configs at `/addon_configs`. **Now requires Supervisor 2026.07 or newer**
- Fixed the chat jumping to the bottom while you were reading it — a background reconnect replayed the whole conversation, which lost your scroll position and dragged the view down
- Removed the scroll-to-bottom animation when the chat loads; it now opens at the bottom instantly instead of visibly racing down from the top

## 1.9.1
- Composer redesigned so the attach and send buttons sit on their own row below the text — the typing area now spans the full width, like the Claude app
- Fixed attaching **multiple** photos silently failing on mobile (files the picker reported as zero-size were being dropped)
- Attached images are now downscaled before sending, so photos upload far faster and many fit at once (also normalizes formats like HEIC)

## 1.9.0
- **Attach images, photos, and files** to a message — via the paperclip button, pasting a screenshot, or drag-and-drop. Claude reads them (it sees images/PDFs and reads text/code). On mobile the picker offers the camera and photo library

## 1.8.3
- Fixed: after re-authenticating in a long chat, typing "continue" started a new empty session instead of resuming — an auth failure no longer discards the current session

## 1.8.2
- Fixed the sign-in code box vanishing when you switch to the browser and back during (re-)authentication — an in-progress login is now restored on reconnect, and login success is detected only when fresh credentials are written

## 1.8.1
- When your Claude sign-in expires, the chat now shows a "Session expired" screen with a Sign-in button to re-authenticate, instead of just failing with an error

## 1.8.0
- ESPHome build dependencies (patch, compilers, etc.) now install automatically when ESPHome is enabled and reinstall after app upgrades, so compiles keep working without manual apt installs

## 1.7.2
- Fixed the mobile header jittering up and down when scrolling near the bottom of a long chat

## 1.7.1
- App option descriptions trimmed to one or two sentences

## 1.7.0
- **Fixed a host-crash risk from ESPHome builds:** ESPHome/PlatformIO write multi-GB, tens-of-thousands-of-files build caches under `/data`, which the nightly backup was tarring — the tiny-file IO storm starved the host watchdog and hard-reset the Pi. Those caches are now **excluded from backups** (`backup_exclude`), and compiles run at **idle CPU/IO priority** (`nice`/`ionice`) so a build can't starve the host. Caches still persist under `/data` for fast rebuilds
- **Copy button on code blocks and tool output** — hover (or tap on mobile) any code block or tool result to copy it
- **Auto-hiding header on mobile** — on small screens the top bar slides away as you scroll down a long chat and reappears the moment you scroll up, so you don't have to scroll to the very top to reach settings. On larger screens it stays pinned

## 1.6.0
- **ESPHome support** (new `enable_esphome` option, off by default): bundles the ESPHome CLI so Claude can validate, compile, OTA-flash, and stream device logs for boards you manage with the ESPHome app — working directly on that app's config folder. Ships as an opt-in capability module (its own skill + the `esphome` tool); the toolchain installs in the background on first enable, and compilers download on the first build
- The app now runs on a **Debian base** (was Alpine) — required so the ESPHome/PlatformIO compilers can run. No user-visible change beyond that

## 1.5.2
- Fixed: **Plan** can now be set as the default permission mode in the app options. It was offered in the app's dropdown but rejected by the options schema, so you could pick it per-chat but never default to it

## 1.5.1
- Entity links now open **inside** Home Assistant instead of bouncing you out to a web page — clicking an entity opens its usual more-info dialog (a switch gets its toggle, a thermostat its controls, a sensor its history), and automations/dashboards navigate the app without a page reload

## 1.5.0
- **"Always" on permission prompts** — Allow now only covers that one call; the new **Always** button makes the decision stick to the tool so it stops asking (uses the SDK's own suggested permission rules, shown on the prompt so you can see exactly what you're allowing)
- **Home Assistant deep links in replies** — entity ids Claude mentions become links: automations open their editor, other entities open their history. Links open the real HA page outside the app's frame, and only real entities are linked (YAML blocks are left alone)

## 1.4.0
- **Auto-continue on usage limit** (new Settings toggle): when you're signed in with a Claude subscription and hit the 5-hour usage limit mid-response, the app can automatically resume the conversation once the limit resets — no need to come back and nudge it. A banner shows the countdown (with a Cancel), the scheduled resume survives an app/HA restart, and it's off by default. Only offered on subscription sign-in (an API key has no reset time to schedule against); the 7-day limit is not auto-resumed.

## 1.3.1
- Chat no longer auto-scrolls to the bottom when you've scrolled up to read or copy something — incoming responses only pull the view down if you're already at the bottom (sending a prompt re-pins you there)

## 1.3.0
- **Plan mode** added to the permission dropdown — Claude researches read-only and proposes a plan before making changes; you approve the plan to proceed
- **Reasoning effort** selector in Settings (Low → Max) so you can trade speed for depth per chat
- **Message timestamps** — a compact time now appears on each message (live and after a reload)
- **Working indicator shows elapsed seconds** on long turns, so a quiet stretch (deep thinking, a slow tool, or compaction) reads as "still going" rather than stuck
- **Context warning** — the token indicator turns amber, then red with a "run /compact" nudge as the window fills
- **New-dashboard support** — `ha-lovelace create`/`delete` let Claude make and remove Lovelace dashboards (previously it could only edit existing ones)
- **/compact no longer clutters the chat** — the slash-command echo (`<command-name>…`) is filtered from the transcript
- **App logging** — query start/end (with duration), compaction, errors, and a stall watchdog now log to the app log; a new **Verbose logging** option adds per-event detail for diagnosing hangs

## 1.2.0
- New **Allow access to other app configs** option (off by default): when enabled, Claude can read and edit other apps' config folders under `/addon_configs`; while disabled, any tool call touching that path is blocked at the tool layer (enforced in every permission mode, including Auto)

## 1.1.0
- AskUserQuestion no longer fails with a red X: the tool is disabled at the SDK level so Claude asks questions in conversational text instead
- Context indicator now shows real, cache-inclusive usage and **% toward auto-compaction** (from `query.getContextUsage()`) rather than an undercounted input+output figure
- Compaction is now visible — a "Context compacted" divider appears when `/compact` or auto-compaction runs, and the context indicator updates immediately
- CLAUDE.md is now user-editable and persistent: generated HA context moves to `~/.claude/ha-context.md` (refreshed each start) and is `@`-imported by a `~/.claude/CLAUDE.md` that the app seeds once and never overwrites

## 1.0.4
- Context token indicator above the input box shows how many tokens the next send will consume and what % of the model's context window that represents

## 1.0.3
- /usage now shows token counts (input, output, cache read/write, total) and explains what turns means

## 1.0.2
- Typed-but-not-submitted text is preserved when navigating away and back

## 1.0.1
- Markdown rendering in chat responses — tables, code blocks, headers, bold/italic, lists, and inline code now display correctly

## 1.0.0
- Multi-session support, find-in-chat, model/permission persistence, and UX improvements
