/*
 * label, entity, device, entries and reload-entry — registry edits.
 * The fake keeps real state, so "labels replace the list" is acted out: an update
 * with `labels` overwrites what was there, which is why the tool must merge.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeHa, runTool } from '../helpers/fake-ha.mjs';

const tool = (args, opts) => runTool('ha-tools', args, { env: { HA_TOOLS_POLL_MS: '30' }, ...opts });
const sent = (ha, type) => ha.requests.filter((r) => r.ws === type).map((r) => r.message);

const DEV = 'aaaabbbbccccddddeeeeffff00001111';
const DEV2 = '11112222333344445555666677778888';

let world;
function reset() {
  world = {
    labels: [
      { label_id: 'claude', name: 'Claude', icon: 'mdi:robot', color: null },
      { label_id: 'energy', name: 'Energy', icon: null, color: 'yellow' },
    ],
    entities: {
      'light.hall': { entity_id: 'light.hall', name: null, labels: ['energy'] },
      'sensor.old': { entity_id: 'sensor.old', name: 'Old', labels: [] },
    },
    devices: [
      { id: DEV, name: 'Plug', config_entries: ['E1'], labels: ['energy'] },
      { id: DEV2, name: 'Shared', config_entries: ['E1', 'E2'], labels: [] },
    ],
    entries: [
      { entry_id: 'E1', domain: 'octopus_energy', title: 'Octopus Energy', state: 'loaded', disabled_by: null },
      { entry_id: 'E2', domain: 'myskoda', title: 'MySkoda', state: 'loaded', disabled_by: null },
      { entry_id: 'E3', domain: 'hue', title: 'Hue Upstairs', state: 'loaded', disabled_by: null },
      { entry_id: 'E4', domain: 'hue', title: 'Hue Downstairs', state: 'loaded', disabled_by: null },
    ],
    reloadState: 'loaded',      // what an entry ends up as
    inProgressPolls: 0,         // how many reads show setup_in_progress first
  };
}

async function fake() {
  return startFakeHa({
    commands: {
      'config/label_registry/list': () => world.labels,
      'config/label_registry/create': (m) => {
        const l = { label_id: m.name.toLowerCase().replace(/\W+/g, '_'), name: m.name, icon: m.icon ?? null, color: m.color ?? null };
        world.labels.push(l);
        return l;
      },
      'config/entity_registry/get': (m) => {
        if (!world.entities[m.entity_id]) throw new Error('Entity not found');
        return world.entities[m.entity_id];
      },
      'config/entity_registry/update': (m) => {
        const e = world.entities[m.entity_id];
        if ('labels' in m) e.labels = m.labels;           // REPLACES
        if ('name' in m) e.name = m.name;
        if (m.new_entity_id) {
          delete world.entities[m.entity_id];
          e.entity_id = m.new_entity_id;
          world.entities[m.new_entity_id] = e;
        }
        return { entity_entry: e };
      },
      'config/entity_registry/remove': (m) => { delete world.entities[m.entity_id]; return null; },
      'config/device_registry/list': () => world.devices,
      'config/device_registry/update': (m) => { world.devices.find((d) => d.id === m.device_id).labels = m.labels; return {}; },
      'config/device_registry/remove_config_entry': (m) => {
        if (m.config_entry_id === 'E2') throw new Error('Config entry does not support device removal');
        return { config_entries: [] };
      },
      'config_entries/get': (m) => {
        const rows = world.entries.filter((e) => !m.domain || e.domain === m.domain);
        // After a reload an entry reads setup_in_progress for a few polls, then its final state.
        return rows.map((e) => {
          if (e.reloading) {
            if (world.inProgressPolls > 0) { world.inProgressPolls -= 1; return { ...e, state: 'setup_in_progress' }; }
            return { ...e, state: world.reloadState, reason: world.reloadState === 'setup_retry' ? 'Timeout connecting' : undefined };
          }
          return e;
        });
      },
      call_service: (m) => {
        assert.equal(m.domain, 'homeassistant');
        assert.equal(m.service, 'reload_config_entry');
        world.entries.find((e) => e.entry_id === m.service_data.entry_id).reloading = true;
        return { context: { id: 'X' } };
      },
    },
  });
}

describe('registry edits', () => {
  let ha;
  before(async () => { ha = await fake(); });
  after(async () => { await ha.close(); });
  beforeEach(reset);

  describe('label', () => {
    test('list: --json envelope with count', async () => {
      const r = await tool(['label', 'list', '--json'], { ha });
      assert.equal(r.code, 0);
      assert.equal(r.json.success, true);
      assert.equal(r.json.command, 'label');
      assert.equal(r.json.count, 2);
      assert.equal(r.json.data[0].label_id, 'claude');
    });

    test('add merges with existing labels rather than replacing them', async () => {
      const r = await tool(['label', 'add', 'light.hall', 'claude', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(world.entities['light.hall'].labels, ['energy', 'claude']);
      assert.deepEqual(r.json.data.labels, ['energy', 'claude']);
      assert.equal(r.json.data.changed, true);
      assert.deepEqual(sent(ha, 'config/entity_registry/update').at(-1).labels, ['energy', 'claude']);
    });

    test('a label is found by name, case-insensitively', async () => {
      const r = await tool(['label', 'add', 'sensor.old', 'ENERGY'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(world.entities['sensor.old'].labels, ['energy']);
    });

    test('adding a label already present sends no update', async () => {
      const before = sent(ha, 'config/entity_registry/update').length;
      const r = await tool(['label', 'add', 'light.hall', 'energy', '--json'], { ha });
      assert.equal(r.code, 0);
      assert.equal(r.json.data.changed, false);
      assert.equal(sent(ha, 'config/entity_registry/update').length, before);
    });

    test('remove takes off only the named label', async () => {
      world.entities['light.hall'].labels = ['energy', 'claude'];
      const r = await tool(['label', 'remove', 'light.hall', 'Energy'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(world.entities['light.hall'].labels, ['claude']);
    });

    test('an unknown label is an error unless --create, which creates it first', async () => {
      const bad = await tool(['label', 'add', 'light.hall', 'robots', '--json'], { ha });
      assert.equal(bad.code, 1);
      assert.equal(bad.json.success, false);
      assert.match(bad.json.error, /no label "robots"/);
      assert.deepEqual(world.entities['light.hall'].labels, ['energy']);

      const ok = await tool(['label', 'add', 'light.hall', 'robots', '--create', '--json'], { ha });
      assert.equal(ok.code, 0, ok.stderr);
      assert.deepEqual(ok.json.data.created_labels, ['robots']);
      assert.deepEqual(world.entities['light.hall'].labels, ['energy', 'robots']);
    });

    test('works on a device: merges into the device labels', async () => {
      const r = await tool(['label', 'add', DEV, 'claude', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.kind, 'device');
      assert.deepEqual(world.devices[0].labels, ['energy', 'claude']);
      assert.deepEqual(sent(ha, 'config/device_registry/update').at(-1).labels, ['energy', 'claude']);
    });

    test('create sends name, icon and colour; a duplicate name is refused', async () => {
      const r = await tool(['label', 'create', 'Tidy', '--icon', 'mdi:broom', '--color', 'red', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.label_id, 'tidy');
      const msg = sent(ha, 'config/label_registry/create').at(-1);
      assert.equal(msg.icon, 'mdi:broom');
      assert.equal(msg.color, 'red');
      const dup = await tool(['label', 'create', 'claude'], { ha });
      assert.equal(dup.code, 1);
      assert.match(dup.stderr, /already exists/);
    });

    test('a missing entity is a clean error and nothing is written', async () => {
      const before = sent(ha, 'config/entity_registry/update').length;
      const r = await tool(['label', 'add', 'light.nope', 'claude', '--json'], { ha });
      assert.equal(r.code, 1);
      assert.equal(r.json.success, false);
      assert.match(r.json.error, /light\.nope is not in the entity registry/);
      assert.equal(sent(ha, 'config/entity_registry/update').length, before);
    });

    test('usage errors exit 2', async () => {
      assert.equal((await tool(['label', 'add', 'light.hall'], { ha })).code, 2);
      assert.equal((await tool(['label', 'list', '--icon', 'x'], { ha })).code, 2);
      assert.equal((await tool(['label', 'add', 'notanid', 'claude'], { ha })).code, 2);
    });

    test('--help marks it as changing HA and has examples', async () => {
      const r = await tool(['label', '--help']);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /change Home Assistant/);
      assert.match(r.stdout, /Examples:/);
    });
  });

  describe('entity', () => {
    test('rename sends new_entity_id after reading the entry', async () => {
      const r = await tool(['entity', 'rename', 'sensor.old', 'sensor.new', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.entity_id, 'sensor.new');
      assert.equal(r.json.data.previous_entity_id, 'sensor.old');
      assert.ok(world.entities['sensor.new']);
      assert.equal(sent(ha, 'config/entity_registry/update').at(-1).new_entity_id, 'sensor.new');
    });

    test('name sets, and "" clears (null)', async () => {
      await tool(['entity', 'name', 'light.hall', 'Hall ceiling'], { ha });
      assert.equal(world.entities['light.hall'].name, 'Hall ceiling');
      const r = await tool(['entity', 'name', 'light.hall', '', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(world.entities['light.hall'].name, null);
    });

    test('remove deletes the registry entry', async () => {
      const r = await tool(['entity', 'remove', 'sensor.old', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.json.data, { entity_id: 'sensor.old', removed: true });
      assert.equal(world.entities['sensor.old'], undefined);
    });

    test('a typo\'d entity_id is a clear error, with no update or remove sent', async () => {
      const removes = sent(ha, 'config/entity_registry/remove').length;
      const r = await tool(['entity', 'remove', 'sensor.olld'], { ha });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /sensor\.olld is not in the entity registry/);
      assert.equal(sent(ha, 'config/entity_registry/remove').length, removes);
    });

    test('rename to an invalid id is a usage error', async () => {
      assert.equal((await tool(['entity', 'rename', 'sensor.old', 'Bad Id'], { ha })).code, 2);
    });
  });

  describe('device', () => {
    test('remove uses the only config entry', async () => {
      const r = await tool(['device', 'remove', DEV, '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(sent(ha, 'config/device_registry/remove_config_entry').at(-1),
        { type: 'config/device_registry/remove_config_entry', device_id: DEV, config_entry_id: 'E1',
          id: sent(ha, 'config/device_registry/remove_config_entry').at(-1).id });
      assert.equal(r.json.data.config_entry_id, 'E1');
    });

    test('several config entries need --entry', async () => {
      const r = await tool(['device', 'remove', DEV2], { ha });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /E1, E2/);
    });

    test('HA\'s refusal is reported as it came, exit 1', async () => {
      const r = await tool(['device', 'remove', DEV2, '--entry', 'E2', '--json'], { ha });
      assert.equal(r.code, 1);
      assert.equal(r.json.success, false);
      assert.match(r.json.error, /Config entry does not support device removal/);
    });

    test('an unknown device is an error', async () => {
      const r = await tool(['device', 'remove', 'f'.repeat(32)], { ha });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no device with id/);
    });
  });

  describe('entries', () => {
    test('lists with the documented fields; --json has count', async () => {
      const r = await tool(['entries', '--json'], { ha });
      assert.equal(r.code, 0);
      assert.equal(r.json.count, 4);
      assert.deepEqual(Object.keys(r.json.data[0]), ['entry_id', 'domain', 'title', 'state', 'disabled_by', 'reason']);
    });

    test('a domain filter is sent to HA', async () => {
      const r = await tool(['entries', 'hue', '--json'], { ha });
      assert.deepEqual(r.json.data.map((e) => e.entry_id), ['E3', 'E4']);
      assert.equal(sent(ha, 'config_entries/get').at(-1).domain, 'hue');
    });

    test('an empty result is [] and exit 0', async () => {
      const r = await tool(['entries', 'nothing_here', '--json'], { ha });
      assert.equal(r.code, 0);
      assert.deepEqual(r.json.data, []);
    });
  });

  describe('reload-entry', () => {
    test('by title, polls past setup_in_progress and reports loaded', async () => {
      world.inProgressPolls = 2;
      const r = await tool(['reload-entry', 'myskoda', '--json'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.data.state, 'loaded');
      assert.equal(r.json.data.entry_id, 'E2');
      assert.equal(world.inProgressPolls, 0);
      const call = sent(ha, 'call_service').at(-1);
      assert.deepEqual(call.service_data, { entry_id: 'E2' });
    });

    test('by entry_id', async () => {
      const r = await tool(['reload-entry', 'E1'], { ha });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /loaded/);
    });

    test('an ambiguous domain lists the matches, exits 1 and reloads nothing', async () => {
      const calls = sent(ha, 'call_service').length;
      const r = await tool(['reload-entry', 'hue', '--json'], { ha });
      assert.equal(r.code, 1);
      assert.equal(r.json.success, false);
      assert.deepEqual(r.json.data.map((e) => e.entry_id), ['E3', 'E4']);
      assert.match(r.json.error, /matches 2 config entries/);
      assert.equal(sent(ha, 'call_service').length, calls);
    });

    test('an entry that ends setup_retry exits 1 and says so', async () => {
      world.reloadState = 'setup_retry';
      const r = await tool(['reload-entry', 'E1', '--json'], { ha });
      assert.equal(r.code, 1);
      assert.equal(r.json.success, false);
      assert.equal(r.json.data.state, 'setup_retry');
      assert.equal(r.json.data.reason, 'Timeout connecting');
    });

    test('still setup_in_progress at the timeout is a failure, not a guess', async () => {
      world.inProgressPolls = 1000;
      const r = await tool(['reload-entry', 'E1', '--timeout', '1s'], { ha });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /still setup_in_progress/);
    });

    test('nothing matching is an error', async () => {
      const r = await tool(['reload-entry', 'zzz'], { ha });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no config entry matches/);
    });
  });
});
