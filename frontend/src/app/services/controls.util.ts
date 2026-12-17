/**
 * The controls a player can rebind, and the defaults each device starts with.
 *
 * Keyboard and controller are configured SEPARATELY on purpose: a person with a
 * pad wants its face buttons, and a person on a laptop wants keys, and neither
 * list should rename the other. The pads' sticks and analog triggers are fixed
 * (they are axes, not buttons); what is configurable is every digital action.
 *
 * Nothing here touches the DOM, so the reader can be pinned by `node --test`.
 */

export type ControlAction =
  | 'throttle'
  | 'brake'
  | 'left'
  | 'right'
  | 'fire'
  | 'jump'
  | 'turret'
  | 'lookLeft'
  | 'lookRight'
  | 'lookUp'
  | 'lookDown'
  | 'viewUp'
  | 'viewDown';

export interface ControlActionInfo {
  action: ControlAction;
  label: string;
  /** What the action does, in one short sentence, for the settings list. */
  hint: string;
}

/** Every keyboard action, in the order the settings list draws them. */
export const CONTROL_ACTIONS: readonly ControlActionInfo[] = [
  { action: 'throttle', label: 'Accelerate', hint: 'Pedal down — also climbs while flying' },
  { action: 'brake', label: 'Brake / reverse', hint: 'Brake, then reverse once stopped — descends while flying' },
  { action: 'left', label: 'Steer left', hint: 'Turn the wheel left' },
  { action: 'right', label: 'Steer right', hint: 'Turn the wheel right' },
  { action: 'fire', label: 'Fire', hint: 'Paintballs — the roof turret, or the Gatling in flight' },
  { action: 'jump', label: 'Jump', hint: 'Hop the car off the road' },
  { action: 'turret', label: 'Turret mode', hint: 'Manual, nearest car, or the street’s foe' },
  { action: 'lookLeft', label: 'Look left', hint: 'Turn the camera left in free look' },
  { action: 'lookRight', label: 'Look right', hint: 'Turn the camera right in free look' },
  { action: 'lookUp', label: 'Look up', hint: 'Tip the camera toward the horizon' },
  { action: 'lookDown', label: 'Look down', hint: 'Tip the camera back to the road' },
  { action: 'viewUp', label: 'Climb / raise view', hint: 'Climb while flying, or lift the camera over the street' },
  { action: 'viewDown', label: 'Descend / lower view', hint: 'Descend while flying, or bring the camera back down' },
];

export type KeyBindings = Record<ControlAction, string>;

/** The pad's own digital actions: sticks and triggers stay where they are. */
export type PadAction = 'fire' | 'jump' | 'turret' | 'viewUp' | 'viewDown';

export type PadBindings = Record<PadAction, number>;

export const PAD_ACTIONS: readonly { action: PadAction; label: string; hint: string }[] = [
  { action: 'fire', label: 'Fire', hint: 'Paintballs — the roof turret, or the Gatling in flight' },
  { action: 'jump', label: 'Jump', hint: 'Hop the car off the road' },
  { action: 'turret', label: 'Turret mode', hint: 'Manual, nearest car, or the street’s foe' },
  { action: 'viewUp', label: 'Climb / raise view', hint: 'Climb while flying, or lift the camera over the street' },
  { action: 'viewDown', label: 'Descend / lower view', hint: 'Descend while flying, or bring the camera back down' },
];

/** Standard W3C gamepad buttons, named the way an Xbox pad reads. */
export const PAD_BUTTONS: readonly { index: number; name: string }[] = [
  { index: 0, name: 'A' },
  { index: 1, name: 'B' },
  { index: 2, name: 'X' },
  { index: 3, name: 'Y' },
  { index: 4, name: 'LB' },
  { index: 5, name: 'RB' },
  { index: 6, name: 'LT' },
  { index: 7, name: 'RT' },
  { index: 8, name: 'View' },
  { index: 9, name: 'Menu' },
  { index: 10, name: 'LS' },
  { index: 11, name: 'RS' },
  { index: 12, name: 'D-pad ↑' },
  { index: 13, name: 'D-pad ↓' },
  { index: 14, name: 'D-pad ←' },
  { index: 15, name: 'D-pad →' },
];

export function defaultKeyBindings(): KeyBindings {
  return {
    throttle: 'w',
    brake: 's',
    left: 'a',
    right: 'd',
    fire: ' ',
    jump: 'j',
    turret: 't',
    lookLeft: 'q',
    lookRight: 'e',
    lookUp: 'r',
    lookDown: 'f',
    viewUp: 'ArrowUp',
    viewDown: 'ArrowDown',
  };
}

export function defaultPadBindings(): PadBindings {
  return { fire: 0, jump: 1, turret: 3, viewUp: 12, viewDown: 13 };
}

function isAction(value: string): value is ControlAction {
  return CONTROL_ACTIONS.some((entry) => entry.action === value);
}

/**
 * Read a stored key map, keeping only sane entries.
 *
 * A missing or broken action falls back to its default rather than becoming
 * unbound: a person who cleared localStorage mid-drive should still be able to
 * press W.
 */
export function sanitizeKeyBindings(raw: unknown): KeyBindings {
  const out = defaultKeyBindings();
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!isAction(key)) {
      continue;
    }
    const value = source[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 20) {
      out[key] = value;
    }
  }
  return out;
}

/** Read a stored pad map; an index outside the standard pad is ignored. */
export function sanitizePadBindings(raw: unknown): PadBindings {
  const out = defaultPadBindings();
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  const source = raw as Record<string, unknown>;
  for (const entry of PAD_ACTIONS) {
    const value = source[entry.action];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 15) {
      out[entry.action] = value;
    }
  }
  return out;
}

/**
 * The action a key event holds, or null.
 *
 * Letters compare case-insensitively (Caps Lock is not a control), and named
 * keys compare exactly, so a pad's own synthetic `ArrowUp` still works.
 */
export function keyActionFor(bindings: KeyBindings, key: string): ControlAction | null {
  if (!key) {
    return null;
  }
  const lower = key.length === 1 ? key.toLowerCase() : key;
  for (const entry of CONTROL_ACTIONS) {
    const bound = bindings[entry.action];
    const compare = bound.length === 1 ? bound.toLowerCase() : bound;
    if (compare === lower) {
      return entry.action;
    }
  }
  return null;
}

/** A key as a person reads it: `Space`, `↑`, `W`. */
export function keyLabel(key: string): string {
  if (!key) {
    return '—';
  }
  if (key === ' ') {
    return 'Space';
  }
  const named: Record<string, string> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    Escape: 'Esc',
    Enter: 'Enter',
    Shift: 'Shift',
    Control: 'Ctrl',
    Alt: 'Alt',
    Tab: 'Tab',
  };
  if (named[key]) {
    return named[key];
  }
  return key.length === 1 ? key.toUpperCase() : key;
}

export function padButtonName(index: number): string {
  return PAD_BUTTONS.find((button) => button.index === index)?.name ?? `Button ${index}`;
}

/**
 * Give one action a key, SWAPPING with whichever action already had it.
 *
 * Two actions on one key is not a preference, it is a lost press: the first
 * match in `keyActionFor` would win and the second would silently never fire.
 * A swap is the one answer that leaves every action bound: the displaced action
 * takes the key the new binding just gave up, instead of falling back to a
 * default that may be the very key being claimed.
 */
export function assignKey(bindings: KeyBindings, action: ControlAction, key: string): KeyBindings {
  const next = { ...bindings };
  const previous = next[action];
  const compare = key.length === 1 ? key.toLowerCase() : key;
  for (const entry of CONTROL_ACTIONS) {
    if (entry.action === action) {
      continue;
    }
    const bound = next[entry.action];
    const same = bound.length === 1 ? bound.toLowerCase() === compare : bound === key;
    if (same) {
      next[entry.action] = previous;
    }
  }
  next[action] = key;
  return next;
}

export function assignPad(bindings: PadBindings, action: PadAction, button: number): PadBindings {
  const next = { ...bindings };
  const previous = next[action];
  for (const entry of PAD_ACTIONS) {
    if (entry.action !== action && next[entry.action] === button) {
      next[entry.action] = previous;
    }
  }
  next[action] = button;
  return next;
}

/** The controls line under the windshield, in the keys actually bound. */
export function keyControlsLine(bindings: KeyBindings): string {
  const key = (action: ControlAction) => keyLabel(bindings[action]);
  return [
    `${key('throttle')}/${key('brake')} pedals`,
    `${key('left')}/${key('right')} steer`,
    `${key('fire')} fire`,
    `${key('turret')} turret`,
    `${key('jump')} jump`,
    `${key('lookLeft')}/${key('lookRight')} look`,
    `${key('viewUp')}/${key('viewDown')} view`,
  ].join(' · ');
}

/**
 * The line for a solo car: the trigger has nothing to hit outside a room.
 *
 * The room owns the hits, so a solo street has no ball to fire and no turret to
 * hand to a radar. Naming those keys anyway is how a new player spends a press
 * on nothing (measured 2026-12-11: Space and T in a solo drive did nothing and
 * said nothing). The last clause is the way to make them work.
 */
export function keySoloControlsLine(bindings: KeyBindings): string {
  const key = (action: ControlAction) => keyLabel(bindings[action]);
  return [
    `${key('throttle')}/${key('brake')} pedals`,
    `${key('left')}/${key('right')} steer`,
    `${key('jump')} jump`,
    `${key('lookLeft')}/${key('lookRight')} look`,
    `${key('viewUp')}/${key('viewDown')} view`,
    'join a room to fire',
  ].join(' · ');
}

export function padSoloControlsLine(bindings: PadBindings): string {
  return [
    'Left stick steer',
    'LT/RT pedals',
    `${padButtonName(bindings.jump)} jump`,
    'Right stick look',
    `${padButtonName(bindings.viewUp)}/${padButtonName(bindings.viewDown)} view`,
    'join a room to fire',
  ].join(' · ');
}

/**
 * The line for a flier: the gun is on the nose and Up/Down is the climb.
 *
 * A plane has no roof turret and no kicker, so the car's line named two presses
 * that do nothing while the one that matters — the climb — went unmentioned
 * (measured 2026-12-11: 136 m up, still reading "J jump · T turret").
 */
export function keyFlightControlsLine(bindings: KeyBindings): string {
  const key = (action: ControlAction) => keyLabel(bindings[action]);
  return [
    `${key('throttle')}/${key('brake')} speed`,
    `${key('left')}/${key('right')} steer`,
    `${key('viewUp')}/${key('viewDown')} climb`,
    `${key('fire')} fire`,
    `${key('lookLeft')}/${key('lookRight')} look`,
  ].join(' · ');
}

export function padFlightControlsLine(bindings: PadBindings): string {
  return [
    'Left stick steer',
    'LT/RT speed',
    `${padButtonName(bindings.viewUp)}/${padButtonName(bindings.viewDown)} climb`,
    `${padButtonName(bindings.fire)} fire`,
    'Right stick look',
  ].join(' · ');
}

/** The same line for a pad, naming the buttons the player bound. */
export function padControlsLine(bindings: PadBindings): string {
  return [
    'Left stick steer',
    'LT/RT pedals',
    `${padButtonName(bindings.fire)} fire`,
    `${padButtonName(bindings.turret)} turret`,
    `${padButtonName(bindings.jump)} jump`,
    'Right stick look',
    `${padButtonName(bindings.viewUp)}/${padButtonName(bindings.viewDown)} view`,
  ].join(' · ');
}
