import { describe, expect, it } from 'vitest';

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
} from '../../services/controls.util';
import { controlsLine } from '../../services/drive.util';

describe('controls', () => {
  it('defaults to the keys the page has always named', () => {
    const keys = defaultKeyBindings();
    expect(keyActionFor(keys, 'w')).toBe('throttle');
    expect(keyActionFor(keys, 'S')).toBe('brake');
    expect(keyActionFor(keys, 'a')).toBe('left');
    expect(keyActionFor(keys, 'd')).toBe('right');
    expect(keyActionFor(keys, ' ')).toBe('fire');
    expect(keyActionFor(keys, 'J')).toBe('jump');
    expect(keyActionFor(keys, 't')).toBe('turret');
    expect(keyActionFor(keys, 'ArrowUp')).toBe('viewUp');
    // Every action is reachable on a fresh install.
    for (const entry of CONTROL_ACTIONS) {
      expect(keyActionFor(keys, keys[entry.action])).toBe(entry.action);
    }
  });

  it('binds pad buttons by index, with the Xbox face buttons as defaults', () => {
    const pad = defaultPadBindings();
    expect(pad.fire).toBe(0);
    expect(pad.jump).toBe(1);
    expect(pad.turret).toBe(3);
    expect(padButtonName(0)).toBe('A');
    expect(padButtonName(12)).toBe('D-pad ↑');
    for (const entry of PAD_ACTIONS) {
      expect(Number.isInteger(pad[entry.action])).toBe(true);
    }
  });

  it('persists a rebind by value without leaving two actions on one key', () => {
    const keys = assignKey(defaultKeyBindings(), 'fire', 'f');
    expect(keyActionFor(keys, 'f')).toBe('fire');
    // F was Look down; it must not answer two questions at once, and Space is
    // the key the swap hands it, so every action stays reachable.
    expect(keys.lookDown).toBe(' ');
    expect(keyActionFor(keys, ' ')).toBe('lookDown');
    const keysInPlay = Object.values(keys).map((key) => key.toLowerCase());
    expect(new Set(keysInPlay).size).toBe(keysInPlay.length);
  });

  it('keeps good entries read back from storage and defaults the rest', () => {
    const keys = sanitizeKeyBindings({ throttle: 'i', brake: 42, nope: 'x' });
    expect(keys.throttle).toBe('i');
    expect(keys.brake).toBe(defaultKeyBindings().brake);
    expect(keys.fire).toBe(' ');
    expect(sanitizeKeyBindings(null)).toEqual(defaultKeyBindings());
    expect(sanitizeKeyBindings('nope')).toEqual(defaultKeyBindings());
  });

  it('ignores impossible pad buttons read back from storage', () => {
    const pad = sanitizePadBindings({ fire: 5, jump: 99, turret: 'Y' });
    expect(pad.fire).toBe(5);
    expect(pad.jump).toBe(defaultPadBindings().jump);
    expect(pad.turret).toBe(defaultPadBindings().turret);
    expect(sanitizePadBindings(null).fire).toBe(0);
  });

  it("follows the player's own keys and buttons in the controls line", () => {
    const keys = assignKey(defaultKeyBindings(), 'fire', 'g');
    const line = keyControlsLine(keys);
    expect(line).toContain('W/S pedals');
    expect(line).toContain('G fire');
    expect(line).not.toContain('Space fire');

    const pad = assignPad(defaultPadBindings(), 'fire', 2);
    const padLine = padControlsLine(pad);
    expect(padLine).toContain('X fire');
    expect(padLine).toContain('B jump');
    expect(padLine).not.toContain('W/S');
  });

  it('names a key the way a keyboard prints it', () => {
    expect(keyLabel(' ')).toBe('Space');
    expect(keyLabel('ArrowUp')).toBe('↑');
    expect(keyLabel('w')).toBe('W');
    expect(keyLabel('')).toBe('—');
  });

  it('names both jobs of the view keys: climbing a plane, or lifting a camera', () => {
    for (const list of [CONTROL_ACTIONS, PAD_ACTIONS]) {
      const up = list.find((entry) => entry.action === 'viewUp');
      const down = list.find((entry) => entry.action === 'viewDown');
      expect(up?.label).toContain('Climb');
      expect(up?.hint).toContain('Climb while flying');
      expect(down?.label).toContain('Descend');
      expect(down?.hint).toContain('Descend while flying');
    }
  });
});

describe('the controls line', () => {
  it('names a keyboard by its keys', () => {
    const line = controlsLine(false);
    for (const key of ['W/S', 'A/D', 'Space', 'T turret', 'J jump', 'Q/E', '↑/↓']) {
      expect(line).toContain(key);
    }
    // A pad's face button is not a keyboard instruction.
    expect(line).not.toContain('Right stick');
  });

  it('names a pad by its buttons, not by keys it cannot press', () => {
    const line = controlsLine(true);
    for (const button of [
      'Left stick',
      'LT/RT',
      'A fire',
      'Y turret',
      'B jump',
      'Right stick',
      'D-pad',
    ]) {
      expect(line).toContain(button);
    }
    for (const key of ['Space', 'W/S', 'Q/E', '↑/↓']) {
      expect(line).not.toContain(key);
    }
  });
});
