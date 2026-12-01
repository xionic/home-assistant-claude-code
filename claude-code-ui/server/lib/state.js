/*
 * The handful of values that genuinely span the whole process.
 *
 * They are gathered into one object rather than scattered as module-level `let`s
 * so that "what is mutable here, and who writes it" is answerable by reading one
 * file — and so a reader can tell shared state from a module's own bookkeeping.
 */
import { DEFAULT_PERMISSION_MODE } from './config.js';

export const runtime = {
  /** The chat most recently looked at in any tab — what a newly connected tab
   *  opens on. Persisted as a pointer in ACTIVE_FILE. Each tab's own view is
   *  `ws.viewSessionId`; the runs themselves live in runs.js, one per chat. */
  lastViewedSessionId: null,

  /** Plugin/agent slash commands from the SDK init event, cached so a newly
   *  connected client can populate its autocomplete immediately. */
  cachedSlashCommands: [],

  /** The SDK's own model catalog (query.supportedModels()), account-filtered —
   *  the same list Claude Code's /model picker uses. Cached so a newly
   *  connected client can rebuild its dropdown immediately; the static options
   *  in index.html are only the fallback shown before the first turn. */
  cachedModels: [],

  /** Set when a query fails for an auth reason. The credentials file still
   *  exists in that case, so isAuthenticated() alone would keep hiding the login
   *  screen; this is what lets the UI show a re-auth prompt instead. */
  credentialsExpired: false,

  /** The subscription's 5-hour / 7-day usage as the SDK last reported it
   *  ({ fiveHour, sevenDay, at }), or null — see usage-limits.js. */
  usageLimits: null,

  /** Link targets so replies can turn entity ids into Home Assistant links. */
  haLinks: { entities: [], automations: {} },
};
