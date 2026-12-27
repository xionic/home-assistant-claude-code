# Chat UI

## Chat UI notes

### Layout: one fixed frame, one scroller

`#app` is a fixed frame and `.messages` the only scroller. `overscroll-behavior` (`none` on
the page, `contain` on the scroller) stops a swipe past the end from scrolling the Home
Assistant page behind the iframe, which carried both headers out of reach.

**The frame is measured (`js/viewport.js`), not assumed.** HA sizes the ingress iframe for a
phone with its URL bar *hidden*, so `100dvh` inside it runs past the bottom of the screen and
takes the composer with it. Ingress is same-origin, so the module walks up the frames,
intersects the iframe with the top window's `visualViewport`, and publishes `--app-top` and
`--app-height`. The on-screen keyboard shrinks the same viewport, so the composer stays above it.

- **Use `var(--app-height, 100dvh)`, never bare `vh`**, and place dialogs with
  `position: absolute` inside `#app`, not `fixed`, which sizes them to the iframe again.
- **Keep the `100dvh` fallback reachable.** When the parent can't be read, the properties go
  unset and `html.viewport-unmeasured` allows scroll chaining again: if the app might not
  fit, the user must be able to scroll the page behind it.
- **`keepChromeOnScreen()` scrolls HA's page back to the top.** Dragging HA's toolbar pushes
  it off screen, and because the app refits to the space, HA's menu button would be gone with
  no sign why. It waits 200 ms for the gesture to finish, and leaves alone an ancestor that
  has scrolling of its own. `ui.test.mjs` covers both.
- **`.chat-scroll` exists to anchor the ↑/↓ prompt arrows**; as children of `.messages` they
  would scroll away. Call `markProgrammaticScroll()` before the app scrolls by itself, or
  streamed text flashes the arrows on.

### Transcript

- **Tool calls fold as they arrive** (`refreshToolGroup()`), from the second one, unless the
  user or a search hit opened the group (`_st.touched`). The folded header names the running
  call, then the tools used and any failures.
- **A long chat renders only its tail**: the last 150 items or so, moved back to a prompt so
  no turn is split. More goes on top when the reader comes within 600 px, or everything at
  once for Find, which walks the DOM (`renderFullHistory()`). The server always sends every item.
- **`loadEarlier()` renders into a fragment** with the append functions' state
  (`lastAssistantBubble`, `currentToolGroup`, `toolCallEls`) set aside, then keeps the first
  visible element where it was. New state carried between appends has to be set aside too.
- **A reconnect to the same chat** keeps as much rendered as before, so the reader's position
  holds. A different chat opens at the bottom.

### Reading transcripts (`sessions.js`)

Transcripts reach tens of MB, and reading one is synchronous, so it blocks every chat's
events. On the Pi, a 23 MB chat took about a second per switch before these:

- `parseSession` caches 6 chats and reads only what was appended since, up to the last
  newline. A file that shrank or was replaced is read afresh.
- Lines whose type isn't user or assistant are skipped without `JSON.parse`; they were most
  of that file.
- `sessionTitle` reads the start of the file in 64 KB chunks and caches the title.

### Searching chats (`search.js`)

- An in-memory index of what the user typed and Claude's replies, **never tool calls, tool
  output or thinking**. It also reads only what was appended, and yields between files. It is
  warmed when a tab connects: a cold build takes a few seconds on the Pi.
- **Matching:** every query word is required, exactly, as a prefix, or with one typo (words of
  4+ letters; two typos from 8). At most 30 results.
- **Ranking:** the user's words count 3× Claude's, a title match adds a lot, recency a little.
- The browser filters titles at once, then shows the server's answer. `seq` discards stale
  answers; don't compare the query text, which the server may shorten.
- Opening a result sets `S.pendingFind`, and the find bar opens on it once `history` arrives,
  without focus, so a phone keeps its keyboard down.
