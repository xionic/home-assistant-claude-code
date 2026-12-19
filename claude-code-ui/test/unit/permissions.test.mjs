/*
 * The pure halves of permissions and dialogs: what the Always button says, what
 * the /addon_configs guard matches, and how an answer is worded for the model.
 *
 * These modules read their configuration from the environment at import time, so
 * the /addon_configs cases are covered end-to-end in the integration suite (one
 * server per configuration). What is here is what does not depend on it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { describeSuggestions, addonConfigsDenyHook, restartReason } from '../../server/lib/permissions.js';
import { formatQuestionDenial } from '../../server/lib/dialogs.js';

describe('describeSuggestions', () => {
  test('renders a rule as the user will see it on the Always button', () => {
    assert.equal(
      describeSuggestions([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git status:*' }] }]),
      'Bash(git status:*)');
  });

  test('renders a whole-tool rule as just the tool name', () => {
    assert.equal(describeSuggestions([{ type: 'addRules', rules: [{ toolName: 'Read' }] }]), 'Read');
  });

  test('describes a mode change', () => {
    assert.equal(describeSuggestions([{ type: 'setMode', mode: 'acceptEdits' }]), 'mode: acceptEdits');
  });

  test('de-duplicates, so the label does not repeat itself', () => {
    assert.equal(describeSuggestions([
      { type: 'addRules', rules: [{ toolName: 'Read' }] },
      { type: 'replaceRules', rules: [{ toolName: 'Read' }] },
    ]), 'Read');
  });

  test('is empty when there is nothing to offer, which hides the button', () => {
    assert.equal(describeSuggestions([]), '');
    assert.equal(describeSuggestions(undefined), '');
    assert.equal(describeSuggestions([{ type: 'somethingNew' }]), '');
  });
});

describe('the /addon_configs guard', () => {
  const allows = (input) => addonConfigsDenyHook({ tool_input: input }).hookSpecificOutput === undefined;

  test('ignores a call that never names the mount', () => {
    assert.equal(allows({ file_path: '/config/configuration.yaml' }), true);
    assert.equal(allows({ command: 'ls /config' }), true);
  });

  test('catches the path wherever it appears in the input', () => {
    assert.equal(allows({ file_path: '/addon_configs/core_mosquitto/acl' }), false);
    assert.equal(allows({ path: '/addon_configs' }), false);
    assert.equal(allows({ command: 'cat /addon_configs/x/y' }), false);
    assert.equal(allows({ nested: { deep: ['/addon_configs/x'] } }), false);
  });

  test('explains how to turn access on rather than just refusing', () => {
    const out = addonConfigsDenyHook({ tool_input: { file_path: '/addon_configs/x' } });
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /Allow access to other app configs/);
  });

  test('always continues — the decision is the deny, not stopping the hook chain', () => {
    assert.equal(addonConfigsDenyHook({ tool_input: { file_path: '/addon_configs/x' } }).continue, true);
    assert.equal(addonConfigsDenyHook({ tool_input: {} }).continue, true);
  });

  test('tolerates a missing tool_input', () => {
    assert.equal(allows(undefined), true);
  });
});

describe('formatQuestionDenial', () => {
  const input = { questions: [{ header: 'Room' }, { header: 'Time' }] };

  test('is a deny, because that is the only shape that reaches the model', () => {
    assert.equal(formatQuestionDenial(input, { answers: { Room: 'Hall' } }).behavior, 'deny');
  });

  test('lists one line per question, in the order they were asked', () => {
    const { message } = formatQuestionDenial(input, { answers: { Room: 'Hall', Time: '7pm' } });
    assert.equal(message, 'The user answered your question(s):\n- Room: Hall\n- Time: 7pm');
  });

  test('joins a multi-select answer', () => {
    const { message } = formatQuestionDenial(
      { questions: [{ header: 'Rooms' }] }, { answers: { Rooms: ['Hall', 'Kitchen'] } });
    assert.match(message, /- Rooms: Hall, Kitchen/);
  });

  test('says so when a question was left blank, rather than printing undefined', () => {
    const { message } = formatQuestionDenial(input, { answers: { Room: 'Hall' } });
    assert.match(message, /- Time: \(no answer given\)/);
  });

  // BH-010: two questions under one header used to collapse into one answer.
  test('keeps answers to questions sharing a header apart, and says which is which', () => {
    const dup = { questions: [
      { header: 'Light', question: 'On at sunset?' },
      { header: 'Light', question: 'Off at midnight?' },
      { header: 'Room' },
    ] };
    const { message } = formatQuestionDenial(dup, { answers: { Light: 'Kitchen', Room: 'Hall' }, byIndex: ['Kitchen', 'Hall', 'Lounge'] });
    assert.equal(message, 'The user answered your question(s):\n' +
      '- Light (On at sunset?): Kitchen\n- Light (Off at midnight?): Hall\n- Room: Lounge');
  });

  test('names a question with no header by its number', () => {
    const { message } = formatQuestionDenial({ questions: [{ question: 'Why?' }] }, { byIndex: ['because'] });
    assert.match(message, /- Question 1 \(Why\?\): because/);
  });

  test('tells the model to carry on when the dialog was dismissed', () => {
    for (const result of [null, undefined, {}]) {
      const { message } = formatQuestionDenial(input, result);
      assert.match(message, /closed the question dialog without answering/);
      assert.match(message, /best judgement/);
    }
  });
});

describe('restartReason — what the restart guard asks about', () => {
  const asks = [
    ['ha-tools call homeassistant restart', 'calls homeassistant.restart'],
    ['ha-tools call homeassistant.stop', 'calls homeassistant.stop'],
    ['ha-tools --json call homeassistant restart \'{}\'', 'calls homeassistant.restart'],
    ['curl -X POST -H "Authorization: Bearer $SUPERVISOR_TOKEN" http://supervisor/core/api/services/homeassistant/restart', 'calls homeassistant.restart'],
    ['ha-tools ws call_service \'{"domain":"homeassistant","service":"restart"}\'', 'calls homeassistant.restart'],
    ['ha core restart', 'ha core restart'],
    ['ha host reboot', 'ha host reboot'],
    ['curl -X POST http://supervisor/core/restart', 'Supervisor core/restart'],
    ['ha-tools http set ip_ban_enabled=true --yes', 'changes the HTTP server settings, which restarts Home Assistant'],
    ['ha-tools ws http/config/configure \'{"config":{}}\'', 'changes the HTTP server settings, which restarts Home Assistant'],
  ];
  for (const [cmd, why] of asks) {
    test(`asks: ${cmd}`, () => assert.equal(restartReason(cmd), why));
  }

  const passes = [
    'ha-tools reload automation',
    'grep -n homeassistant.restart /config/automations.yaml',
    'ha-tools http show',
    'ha-tools call light turn_on \'{"entity_id":"light.hall"}\'',
    'ha-tools trace-timeline automation.restart_router',
    'ha-tools http show; echo set',
  ];
  for (const cmd of passes) {
    test(`does not ask: ${cmd}`, () => assert.equal(restartReason(cmd), null));
  }
  test('ignores a non-string', () => assert.equal(restartReason(undefined), null));
});
