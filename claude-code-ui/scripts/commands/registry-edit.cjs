/*
 * registry-edit — changing the registries: labels, entities, devices and config
 * entries (`label`, `entity`, `device`, `entries`, `reload-entry`).
 *
 * Why these exist: an agent kept writing raw WebSocket clients in Python for
 * registry work — tagging what it created with a label, renaming an entity_id,
 * removing entities and devices, listing config entries and reloading one
 * integration by its entry_id. The WebSocket APIs used:
 *
 *   config/label_registry/{list,create}      create takes { name, icon?, color? }
 *   config/entity_registry/get               { entity_id } -> the entry (error if absent)
 *   config/entity_registry/update            { entity_id, labels?, new_entity_id?, name? }
 *                                            `labels` REPLACES the whole list, so we read, merge, write
 *   config/entity_registry/remove            { entity_id }
 *   config/device_registry/list, /update     { device_id, labels }
 *   config/device_registry/remove_config_entry  { device_id, config_entry_id } — HA has no plain
 *                                            device delete; it only works if the integration allows it
 *   config_entries/get                       { domain? } -> entry_id, domain, title, state, disabled_by, reason
 *   call_service homeassistant.reload_config_entry { entry_id }
 */
const { UsageError } = require('../lib/ha-args.cjs');
const { parseDuration } = require('../lib/ha-time.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** HA's refusals arrive as the JSON of its error object; show them as `code: message`. */
function haMessage(e) {
  try {
    const err = JSON.parse(e.message);
    if (err && (err.message || err.code)) return [err.code, err.message].filter(Boolean).join(': ');
  } catch { /* not HA's JSON */ }
  return e.message;
}

/** Re-throw a WebSocket failure with HA's own words, prefixed by what we were doing. */
async function ha(ws, message, doing) {
  try {
    return await ws.send(message);
  } catch (e) {
    throw new Error(`${doing} — Home Assistant said: ${haMessage(e)}`);
  }
}

const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const DEVICE_ID = /^[0-9a-f]{32}$/;

async function getEntity(ws, entityId) {
  if (!ENTITY_ID.test(entityId)) throw new UsageError(`"${entityId}" is not an entity_id (expected domain.object_id)`);
  try {
    return await ws.send({ type: 'config/entity_registry/get', entity_id: entityId });
  } catch (e) {
    throw new Error(`${entityId} is not in the entity registry (config/entity_registry/get failed: ${haMessage(e)}). Check the id with \`ha-tools entities <pattern>\`; an entity without a unique_id cannot be edited.`);
  }
}

/* ------------------------------------------------------------------ label */

async function listLabels(ws) {
  return (await ws.send({ type: 'config/label_registry/list' })) || [];
}

/** A label by id, else by name (case-insensitive). Returns the registry entry or null. */
function findLabel(labels, ref) {
  return labels.find((l) => l.label_id === ref)
    || labels.find((l) => String(l.name).toLowerCase() === ref.toLowerCase())
    || null;
}

const label = {
  name: 'label',
  mutates: true,
  mutatesNote: '`create`, `add` and `remove` change Home Assistant; `list` (the default) only reads.',
  usage: '[list | create <name> [--icon mdi:x] [--color c] | add <target> <label>… [--create] | remove <target> <label>…]',
  summary: 'Labels (Settings → Areas, labels & zones): list, create, and add or remove them on an entity or a device.',
  details: '  list (default)           every label: label_id, name, icon, color\n' +
    '  create <name>            a new label (its label_id is derived from the name by HA)\n' +
    '  add <target> <label>…    tag an entity or device; the existing labels are kept (HA\'s API replaces the list, so this reads and merges)\n' +
    '  remove <target> <label>… take labels off, leaving the others\n' +
    'target is an entity_id (light.hall) or a device id (32 hex characters, see `ha-tools devices`).\n' +
    'A label is its label_id or its name (case-insensitive). An unknown label is an error; with --create, `add` creates it first.',
  flags: { icon: 'string', color: 'string', create: 'bool' },
  flagHelp: {
    '--icon I': 'create: icon, e.g. mdi:robot',
    '--color C': 'create: colour name or hex as HA accepts it',
    '--create': 'add: create a label that does not exist yet, instead of failing',
  },
  max: 12,
  examples: [
    [''],
    ['create claude --icon mdi:robot'],
    ['add light.hall claude', 'keeps the labels it already has'],
    ['add light.hall claude robot --create', 'several labels at once; missing ones are created'],
    ['remove light.hall claude'],
  ],
  validate(parsed) {
    const [action = 'list', ...rest] = parsed.pos;
    const { opt } = parsed;
    if (!['list', 'create', 'add', 'remove'].includes(action)) {
      throw new UsageError(`unknown action "${action}" (expected list, create, add or remove)`);
    }
    if (action === 'list' && rest.length) throw new UsageError('list takes no arguments');
    if (action === 'create' && rest.length !== 1) throw new UsageError('create needs exactly one name');
    if ((action === 'add' || action === 'remove') && rest.length < 2) {
      throw new UsageError(`${action} needs a target (entity_id or device id) and at least one label`);
    }
    if ((opt.icon || opt.color) && action !== 'create') throw new UsageError('--icon and --color only apply to create');
    if (opt.create && action !== 'add') throw new UsageError('--create only applies to add');
  },
  async run({ ws, pos, opt, out }) {
    const [action = 'list', ...rest] = pos;
    if (action === 'list') {
      const items = await listLabels(ws);
      out.list(items, {
        title: 'Labels',
        command: 'label',
        formatter: (l) => `${l.label_id}: ${l.name}${l.icon ? ` (${l.icon})` : ''}${l.color ? ` [${l.color}]` : ''}`,
      });
      return;
    }
    if (action === 'create') {
      const [name] = rest;
      const existing = findLabel(await listLabels(ws), name);
      if (existing) throw new Error(`a label "${existing.name}" already exists (label_id ${existing.label_id})`);
      const msg = { type: 'config/label_registry/create', name };
      if (opt.icon) msg.icon = opt.icon;
      if (opt.color) msg.color = opt.color;
      const created = await ha(ws, msg, `creating label "${name}"`);
      out.data(created, { command: 'label', summary: `Created label ${created?.label_id ?? name}` });
      return;
    }

    const [target, ...refs] = rest;
    const isEntity = ENTITY_ID.test(target);
    if (!isEntity && !DEVICE_ID.test(target)) {
      throw new UsageError(`"${target}" is neither an entity_id (domain.object_id) nor a device id (32 hex characters)`);
    }
    // Read the current list first: `labels` in the update REPLACES it.
    let current;
    let device = null;
    if (isEntity) {
      current = (await getEntity(ws, target)).labels || [];
    } else {
      device = ((await ws.send({ type: 'config/device_registry/list' })) || []).find((d) => d.id === target);
      if (!device) throw new Error(`no device with id ${target} in the device registry (find ids with \`ha-tools devices <pattern>\`)`);
      current = device.labels || [];
    }

    const known = await listLabels(ws);
    const ids = [];
    const created = [];
    for (const ref of refs) {
      let found = findLabel(known, ref);
      if (!found && action === 'add' && opt.create) {
        found = await ha(ws, { type: 'config/label_registry/create', name: ref }, `creating label "${ref}"`);
        known.push(found);
        created.push(found.label_id);
      }
      if (!found) {
        throw new Error(`no label "${ref}" (known: ${known.map((l) => l.label_id).join(', ') || 'none'}). Create it with \`ha-tools label create "${ref}"\`${action === 'add' ? ' or pass --create' : ''}.`);
      }
      if (!ids.includes(found.label_id)) ids.push(found.label_id);
    }

    const next = action === 'add'
      ? [...current, ...ids.filter((id) => !current.includes(id))]
      : current.filter((id) => !ids.includes(id));
    const changed = next.length !== current.length || next.some((id, i) => id !== current[i]);
    const result = { target, kind: isEntity ? 'entity' : 'device', labels: next, changed, created_labels: created };
    if (changed) {
      const msg = isEntity
        ? { type: 'config/entity_registry/update', entity_id: target, labels: next }
        : { type: 'config/device_registry/update', device_id: target, labels: next };
      await ha(ws, msg, `updating the labels of ${target}`);
    }
    out.data(result, {
      command: 'label',
      summary: changed ? `${target} now has labels: ${next.join(', ') || '(none)'}`
        : `No change — ${target} already ${action === 'add' ? 'has' : 'lacks'} ${ids.join(', ')}.`,
    });
  },
};

/* ----------------------------------------------------------------- entity */

const entity = {
  name: 'entity',
  mutates: true,
  mutatesNote: '`rename`, `name` and `remove` change Home Assistant; `show` only reads.',
  usage: '<show <entity_id> | rename <entity_id> <new_entity_id> | name <entity_id> <friendly name> | remove <entity_id>>',
  summary: 'One entity-registry entry: show it, rename its entity_id, set its friendly name, or remove it from the registry.',
  details: '  show <id>                 the registry entry (labels, area, device_id, disabled_by …)\n' +
    '  rename <id> <new_id>      change the entity_id (same domain). Automations, scripts and dashboards that use the old id are NOT updated\n' +
    '  name <id> <text>          set the friendly name; "" clears it back to the integration\'s own name\n' +
    '  remove <id>               delete the registry entry. An entity its integration still provides comes back on the next reload\n' +
    'The entry is read first, so a mistyped id is a clear error rather than a failed update.',
  min: 2,
  max: 3,
  examples: [
    ['show light.hall'],
    ['rename sensor.octopus_energy_x sensor.electricity_import'],
    ['name light.hall "Hall ceiling"'],
    ['remove sensor.old_thing'],
  ],
  validate(parsed) {
    const [action, id, extra] = parsed.pos;
    if (!['show', 'rename', 'name', 'remove'].includes(action)) {
      throw new UsageError(`unknown action "${action}" (expected show, rename, name or remove)`);
    }
    if (id === undefined) throw new UsageError(`${action} needs an entity_id`);
    if ((action === 'rename' || action === 'name') && extra === undefined) {
      throw new UsageError(action === 'rename' ? 'rename needs the new entity_id' : 'name needs the friendly name (use "" to clear it)');
    }
    if ((action === 'show' || action === 'remove') && extra !== undefined) throw new UsageError(`${action} takes only an entity_id`);
    if (action === 'rename' && !ENTITY_ID.test(extra)) throw new UsageError(`"${extra}" is not a valid entity_id (domain.object_id)`);
  },
  async run({ ws, pos, out }) {
    const [action, id, extra] = pos;
    const entry = await getEntity(ws, id);
    if (action === 'show') { out.data(entry, { command: 'entity' }); return; }
    if (action === 'remove') {
      await ha(ws, { type: 'config/entity_registry/remove', entity_id: id }, `removing ${id}`);
      out.data({ entity_id: id, removed: true }, { command: 'entity', summary: `Removed ${id} from the entity registry.` });
      return;
    }
    if (action === 'rename') {
      if (extra === id) throw new Error(`${id} already has that entity_id`);
      const result = await ha(ws, { type: 'config/entity_registry/update', entity_id: id, new_entity_id: extra }, `renaming ${id}`);
      out.data({ entity_id: extra, previous_entity_id: id, entry: result?.entity_entry ?? null }, {
        command: 'entity',
        summary: `Renamed ${id} to ${extra}. References to the old id (automations, scripts, dashboards) were not changed.`,
      });
      return;
    }
    const name = extra === '' ? null : extra;
    const result = await ha(ws, { type: 'config/entity_registry/update', entity_id: id, name }, `naming ${id}`);
    out.data({ entity_id: id, name, entry: result?.entity_entry ?? null }, {
      command: 'entity',
      summary: name === null ? `Cleared the friendly name of ${id}.` : `Set the friendly name of ${id} to "${name}".`,
    });
  },
};

/* ----------------------------------------------------------------- device */

const device = {
  name: 'device',
  mutates: true,
  mutatesNote: '`remove` changes Home Assistant; `show` only reads.',
  usage: '<show <device_id> | remove <device_id> [--entry <entry_id>]>',
  summary: 'One device-registry entry: show it, or remove it from a config entry (HA has no plain device delete).',
  details: '  show <id>                  the device entry (config_entries, labels, area …)\n' +
    '  remove <id> [--entry E]    config/device_registry/remove_config_entry: detach the device from one config entry.\n' +
    '                             When it was the last one the device is deleted. Only works if the integration supports\n' +
    '                             removing devices — otherwise Home Assistant refuses, and its error is printed as it came.\n' +
    '                             A device with several config entries needs --entry (they are listed).',
  flags: { entry: 'string' },
  flagHelp: { '--entry E': 'remove: the config entry_id to detach it from (required if it has more than one)' },
  min: 2,
  max: 2,
  examples: [
    ['show 0a1b2c3d4e5f60718293a4b5c6d7e8f9'],
    ['remove 0a1b2c3d4e5f60718293a4b5c6d7e8f9'],
    ['remove 0a1b2c3d4e5f60718293a4b5c6d7e8f9 --entry 01JABCDEF', 'when it belongs to several entries'],
  ],
  validate(parsed) {
    const [action, id] = parsed.pos;
    if (!['show', 'remove'].includes(action)) throw new UsageError(`unknown action "${action}" (expected show or remove)`);
    if (!DEVICE_ID.test(id)) throw new UsageError(`"${id}" is not a device id (32 hex characters; see \`ha-tools devices\`)`);
    if (parsed.opt.entry && action !== 'remove') throw new UsageError('--entry only applies to remove');
  },
  async run({ ws, pos, opt, out }) {
    const [action, id] = pos;
    const dev = ((await ws.send({ type: 'config/device_registry/list' })) || []).find((d) => d.id === id);
    if (!dev) throw new Error(`no device with id ${id} in the device registry (find ids with \`ha-tools devices <pattern>\`)`);
    if (action === 'show') { out.data(dev, { command: 'device' }); return; }

    const entries = dev.config_entries || [];
    let entryId = opt.entry;
    if (entryId) {
      if (!entries.includes(entryId)) throw new Error(`device ${id} does not belong to config entry ${entryId} (its entries: ${entries.join(', ') || 'none'})`);
    } else if (entries.length === 1) {
      entryId = entries[0];
    } else if (entries.length === 0) {
      throw new Error(`device ${id} has no config entries to remove it from`);
    } else {
      throw new UsageError(`device ${id} belongs to ${entries.length} config entries (${entries.join(', ')}); say which with --entry <entry_id>`);
    }
    const result = await ha(ws, { type: 'config/device_registry/remove_config_entry', device_id: id, config_entry_id: entryId },
      `removing device ${id} from config entry ${entryId}`);
    out.data({ device_id: id, config_entry_id: entryId, result: result ?? null }, {
      command: 'device',
      summary: `Asked Home Assistant to remove device ${id} from config entry ${entryId}. Home Assistant accepted it.`,
    });
  },
};

/* ---------------------------------------------------------------- entries */

const entryRow = (e) => ({
  entry_id: e.entry_id,
  domain: e.domain,
  title: e.title,
  state: e.state,
  disabled_by: e.disabled_by ?? null,
  reason: e.reason ?? null,
});

async function getEntries(ws, domain) {
  const msg = { type: 'config_entries/get' };
  if (domain) msg.domain = domain;
  return ((await ws.send(msg)) || []).map(entryRow);
}

const entries = {
  name: 'entries',
  listing: true,
  usage: '[domain]',
  summary: 'Config entries (Settings → Devices & services): entry_id, domain, title, state, disabled_by and reason.',
  examples: [[''], ['octopus_energy'], ['--json']],
  max: 1,
  async run({ ws, pos, out }) {
    const rows = await getEntries(ws, pos[0]);
    out.list(rows, {
      title: 'Config entries',
      command: 'entries',
      formatter: (e) => {
        const bits = [`${e.entry_id}  ${e.domain}  "${e.title}"  ${e.state}`];
        if (e.disabled_by) bits.push(`disabled_by=${e.disabled_by}`);
        if (e.reason) bits.push(`reason: ${e.reason}`);
        return bits.join('  ');
      },
    });
  },
};

/* ----------------------------------------------------------- reload-entry */

/** entry_id, else domain, else exact title, else part of a title — the first rule that matches anything. */
function matchEntries(all, ref) {
  const lower = ref.toLowerCase();
  const rules = [
    (e) => e.entry_id === ref,
    (e) => e.domain === ref,
    (e) => String(e.title).toLowerCase() === lower,
    (e) => String(e.title).toLowerCase().includes(lower),
  ];
  for (const rule of rules) {
    const hit = all.filter(rule);
    if (hit.length) return hit;
  }
  return [];
}

const reloadEntry = {
  name: 'reload-entry',
  mutates: true,
  usage: '<entry_id | domain | title> [--timeout 10s]',
  summary: 'Reload one config entry (an integration instance) and report the state it ends in. Exits 1 unless it ends `loaded`.',
  details: 'The argument is matched as an entry_id, then a domain, then a title. If more than one entry matches, they are listed\n' +
    'and nothing is reloaded (exit 1) — repeat with an entry_id. Reloads with homeassistant.reload_config_entry, then re-reads\n' +
    'the entry until it is no longer setup_in_progress (bounded by --timeout) and prints the final state:\n' +
    'loaded, setup_retry, setup_error, setup_in_progress (timed out), failed_unload, not_loaded, …\n' +
    'This is for an integration instance; for YAML/domain reloads use `ha-tools reload <domain>`.',
  flags: { timeout: 'string' },
  flagHelp: { '--timeout D': 'how long to wait for setup to finish (default 10s)' },
  min: 1,
  max: 1,
  examples: [
    ['01JABCDEF123456789'],
    ['octopus_energy'],
    ['"MySkoda" --timeout 30s'],
  ],
  validate(parsed) {
    let timeoutMs = 10000;
    if (parsed.opt.timeout) {
      try { timeoutMs = parseDuration(parsed.opt.timeout); } catch (e) { throw new UsageError(e.message); }
    }
    parsed.fields = { timeoutMs };
  },
  async run({ ws, pos, out, fields }) {
    const [ref] = pos;
    const all = await getEntries(ws);
    const hits = matchEntries(all, ref);
    if (!hits.length) throw new Error(`no config entry matches "${ref}" as an entry_id, domain or title (list them with \`ha-tools entries\`)`);
    if (hits.length > 1) {
      // The message already lists them; the document is only for --json.
      out.fail(out.isJson ? hits : undefined, {
        command: 'reload-entry',
        message: `Error: "${ref}" matches ${hits.length} config entries; nothing was reloaded. Repeat with one entry_id:\n` +
          hits.map((e) => `  ${e.entry_id}  ${e.domain}  "${e.title}"  ${e.state}`).join('\n'),
      });
      return;
    }
    const [entry] = hits;
    await ha(ws, { type: 'call_service', domain: 'homeassistant', service: 'reload_config_entry', service_data: { entry_id: entry.entry_id } },
      `reloading ${entry.domain} "${entry.title}" (${entry.entry_id})`);

    const pollMs = Number(process.env.HA_TOOLS_POLL_MS) || 500;
    const deadline = Date.now() + fields.timeoutMs;
    let now = entry;
    for (;;) {
      const fresh = (await getEntries(ws, entry.domain)).find((e) => e.entry_id === entry.entry_id);
      if (!fresh) throw new Error(`config entry ${entry.entry_id} is gone after the reload`);
      now = fresh;
      if (now.state !== 'setup_in_progress' || Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    const data = { ...now, previous_state: entry.state };
    const detail = now.reason ? ` (reason: ${now.reason})` : '';
    if (now.state === 'loaded') {
      out.data(data, { command: 'reload-entry', summary: `${now.domain} "${now.title}" reloaded; state: loaded` });
    } else {
      out.fail(data, {
        command: 'reload-entry',
        message: now.state === 'setup_in_progress'
          ? `Error: ${now.domain} "${now.title}" was still setup_in_progress after ${Math.round(fields.timeoutMs / 1000)}s${detail}; check again with \`ha-tools entries ${now.domain}\``
          : `Error: ${now.domain} "${now.title}" reloaded but its state is ${now.state}${detail}, not loaded`,
      });
    }
  },
};

module.exports = { commands: [label, entity, device, entries, reloadEntry], findLabel, matchEntries };
