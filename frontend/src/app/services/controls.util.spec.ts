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
  keyFlightControlsLine,
  keyLabel,
  keySoloControlsLine,
  padButtonName,
  padControlsLine,
  padFlightControlsLine,
  padSoloControlsLine,
  sanitizeKeyBindings,
  sanitizePadBindings,
} from './controls.util';

describe('controls.util', () => {
  it('starts with the documented defaults for every rebindable action', () => {
    const keys = defaultKeyBindings();
    expect(Object.keys(keys).sort()).toEqual(CONTROL_ACTIONS.map((a) => a.action).sort());
    expect(keys).toMatchObject({
      throttle: 'w',
      brake: 's',
      left: 'a',
      right: 'd',
      fire: ' ',
      jump: 'j',
      turret: 't',
      viewUp: 'ArrowUp',
      viewDown: 'ArrowDown',
    });
    expect(defaultPadBindings()).toEqual({ fire: 0, jump: 1, turret: 3, viewUp: 12, viewDown: 13 });
  });

  it('keeps sane stored key entries and fills missing or broken ones with defaults', () => {
    const keys = sanitizeKeyBindings({
      throttle: 'i',
      fire: '',
      jump: 'x'.repeat(21),
      notAnAction: 'k',
      brake: 42,
    });
    expect(keys.throttle).toBe('i');
    expect(keys.fire).toBe(' ');
    expect(keys.jump).toBe('j');
    expect(keys.brake).toBe('s');
    expect('notAnAction' in keys).toBe(false);
    expect(sanitizeKeyBindings(null)).toEqual(defaultKeyBindings());
  });

  it('sanitizes pad bindings and ignores values outside the standard pad', () => {
    const pad = sanitizePadBindings({ fire: 2, jump: -1, turret: 16, viewUp: 1.5, viewDown: 15 });
    expect(pad).toEqual({ fire: 2, jump: 1, turret: 3, viewUp: 12, viewDown: 15 });
    expect(sanitizePadBindings('bad')).toEqual(defaultPadBindings());
  });

  it('finds the action for a key, matching letters without case and named keys exactly', () => {
    const keys = defaultKeyBindings();
    expect(keyActionFor(keys, 'W')).toBe('throttle');
    expect(keyActionFor(keys, 'w')).toBe('throttle');
    expect(keyActionFor(keys, ' ')).toBe('fire');
    expect(keyActionFor(keys, 'ArrowUp')).toBe('viewUp');
    expect(keyActionFor(keys, 'arrowup')).toBeNull();
    expect(keyActionFor(keys, '')).toBeNull();
    expect(keyActionFor(keys, 'z')).toBeNull();
  });

  it('formats key labels and pad button names for people', () => {
    expect(keyLabel('')).toBe('—');
    expect(keyLabel(' ')).toBe('Space');
    expect(keyLabel('ArrowUp')).toBe('↑');
    expect(keyLabel('ArrowDown')).toBe('↓');
    expect(keyLabel('ArrowLeft')).toBe('←');
    expect(keyLabel('ArrowRight')).toBe('→');
    expect(keyLabel('Escape')).toBe('Esc');
    expect(keyLabel('Enter')).toBe('Enter');
    expect(keyLabel('Shift')).toBe('Shift');
    expect(keyLabel('Control')).toBe('Ctrl');
    expect(keyLabel('Alt')).toBe('Alt');
    expect(keyLabel('Tab')).toBe('Tab');
    expect(keyLabel('w')).toBe('W');
    expect(keyLabel('F13')).toBe('F13');
    expect(padButtonName(0)).toBe('A');
    expect(padButtonName(12)).toBe('D-pad ↑');
    expect(padButtonName(99)).toBe('Button 99');
  });

  it('swaps keys when a key is given to another action, so no action is lost', () => {
    const keys = assignKey(defaultKeyBindings(), 'fire', 'w');
    expect(keys.fire).toBe('w');
    expect(keys.throttle).toBe(' ');
    expect(keyActionFor(keys, 'w')).toBe('fire');
    expect(keyActionFor(keys, ' ')).toBe('throttle');
    expect(new Set(Object.values(keys)).size).toBe(Object.keys(keys).length);
  });

  it('swaps pad buttons without leaving two actions on one button', () => {
    const pad = assignPad(defaultPadBindings(), 'fire', 1);
    expect(pad.fire).toBe(1);
    expect(pad.jump).toBe(0);
    expect(new Set(Object.values(pad)).size).toBe(PAD_ACTIONS.length);
  });

  it('writes the controls lines from the bound keys and buttons', () => {
    expect(keyControlsLine(defaultKeyBindings())).toBe(
      'W/S pedals · A/D steer · Space fire · T turret · J jump · Q/E look · ↑/↓ view',
    );
    expect(keySoloControlsLine(defaultKeyBindings())).toBe(
      'W/S pedals · A/D steer · J jump · Q/E look · ↑/↓ view · join a room to fire',
    );
    expect(keyFlightControlsLine(defaultKeyBindings())).toBe(
      'W/S speed · A/D steer · ↑/↓ climb · Space fire · Q/E look',
    );
    expect(padControlsLine(defaultPadBindings())).toBe(
      'Left stick steer · LT/RT pedals · A fire · Y turret · B jump · Right stick look · D-pad ↑/D-pad ↓ view',
    );
    expect(padSoloControlsLine(defaultPadBindings())).toBe(
      'Left stick steer · LT/RT pedals · B jump · Right stick look · D-pad ↑/D-pad ↓ view · join a room to fire',
    );
    expect(padFlightControlsLine(defaultPadBindings())).toBe(
      'Left stick steer · LT/RT speed · D-pad ↑/D-pad ↓ climb · A fire · Right stick look',
    );
  });
});
