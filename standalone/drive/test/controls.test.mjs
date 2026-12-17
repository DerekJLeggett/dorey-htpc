// Keyboard and controller are separate maps, and neither may steal the other's
// press. The defaults are the scheme the page has always shipped; a rebind is a
// preference that has to survive a reload and stay unambiguous.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTROL_ACTIONS,
  PAD_ACTIONS,
  assignKey,
  assignPad,
  defaultKeyBindings,
  defaultPadBindings,
  keyActionFor,
  keyControlsLine,
  keyLabel,
  padButtonName,
  padControlsLine,
  sanitizeKeyBindings,
  sanitizePadBindings,
} from '../src/app/services/controls.util.ts';

test('the defaults are the keys the page has always named', () => {
  const keys = defaultKeyBindings();
  assert.equal(keyActionFor(keys, 'w'), 'throttle');
  assert.equal(keyActionFor(keys, 'S'), 'brake');
  assert.equal(keyActionFor(keys, 'a'), 'left');
  assert.equal(keyActionFor(keys, 'd'), 'right');
  assert.equal(keyActionFor(keys, ' '), 'fire');
  assert.equal(keyActionFor(keys, 'J'), 'jump');
  assert.equal(keyActionFor(keys, 't'), 'turret');
  assert.equal(keyActionFor(keys, 'ArrowUp'), 'viewUp');
  // Every action is reachable on a fresh install.
  for (const entry of CONTROL_ACTIONS) {
    assert.equal(keyActionFor(keys, keys[entry.action]), entry.action, entry.action);
  }
});

test('a pad binds buttons by index, and the defaults are the Xbox face buttons', () => {
  const pad = defaultPadBindings();
  assert.equal(pad.fire, 0);
  assert.equal(pad.jump, 1);
  assert.equal(pad.turret, 3);
  assert.equal(padButtonName(0), 'A');
  assert.equal(padButtonName(12), 'D-pad ↑');
  for (const entry of PAD_ACTIONS) {
    assert.equal(Number.isInteger(pad[entry.action]), true, entry.action);
  }
});

test('a rebind is persisted by value and does not leave two actions on one key', () => {
  const keys = assignKey(defaultKeyBindings(), 'fire', 'f');
  assert.equal(keyActionFor(keys, 'f'), 'fire');
  // F was Look down; it must not answer two questions at once, and Space is the
  // key the swap hands it, so every action stays reachable.
  assert.equal(keys.lookDown, ' ');
  assert.equal(keyActionFor(keys, ' '), 'lookDown');
  const keysInPlay = Object.values(keys).map((key) => key.toLowerCase());
  assert.equal(new Set(keysInPlay).size, keysInPlay.length, `duplicates: ${JSON.stringify(keys)}`);
});

test('a key map read back from storage keeps the good entries and defaults the rest', () => {
  const keys = sanitizeKeyBindings({ throttle: 'i', brake: 42, nope: 'x' });
  assert.equal(keys.throttle, 'i');
  assert.equal(keys.brake, defaultKeyBindings().brake);
  assert.equal(keys.fire, ' ');
  assert.deepEqual(sanitizeKeyBindings(null), defaultKeyBindings());
  assert.deepEqual(sanitizeKeyBindings('nope'), defaultKeyBindings());
});

test('a pad map read back from storage ignores impossible buttons', () => {
  const pad = sanitizePadBindings({ fire: 5, jump: 99, turret: 'Y' });
  assert.equal(pad.fire, 5);
  assert.equal(pad.jump, defaultPadBindings().jump);
  assert.equal(pad.turret, defaultPadBindings().turret);
  assert.equal(sanitizePadBindings(null).fire, 0);
});

test('the controls line follows the player’s own keys and buttons', () => {
  const keys = assignKey(defaultKeyBindings(), 'fire', 'g');
  const line = keyControlsLine(keys);
  assert.ok(line.includes('W/S pedals'), line);
  assert.ok(line.includes('G fire'), line);
  assert.ok(!line.includes('Space fire'), line);

  const pad = assignPad(defaultPadBindings(), 'fire', 2);
  const padLine = padControlsLine(pad);
  assert.ok(padLine.includes('X fire'), padLine);
  assert.ok(padLine.includes('B jump'), padLine);
  assert.ok(!padLine.includes('W/S'), padLine);
});

test('a key is named the way a keyboard prints it', () => {
  assert.equal(keyLabel(' '), 'Space');
  assert.equal(keyLabel('ArrowUp'), '↑');
  assert.equal(keyLabel('w'), 'W');
  assert.equal(keyLabel(''), '—');
});
