import { Injectable, signal } from '@angular/core';

import {
  type ControlAction,
  type KeyBindings,
  type PadAction,
  type PadBindings,
  assignKey,
  assignPad,
  defaultKeyBindings,
  defaultPadBindings,
  keyActionFor,
  sanitizeKeyBindings,
  sanitizePadBindings,
} from './controls.util';

const KEYS_STORAGE = 'thedorey.controls.keys';
const PAD_STORAGE = 'thedorey.controls.pad';

function readStorage(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    // Private mode, a blocked cookie jar, or a half-written value: the defaults
    // are a working control scheme, which is what a broken read deserves.
    return null;
  }
}

/**
 * The player's own key and button map, kept on this device.
 *
 * A separate store for keyboard and controller is the point: rebinding a pad's
 * B to Jump must not move a laptop's Space, and a person who switches between
 * the two should find each exactly as they left it.
 */
@Injectable({ providedIn: 'root' })
export class ControlsService {
  private readonly keyState = signal<KeyBindings>(
    sanitizeKeyBindings(readStorage(KEYS_STORAGE)),
  );
  private readonly padState = signal<PadBindings>(
    sanitizePadBindings(readStorage(PAD_STORAGE)),
  );

  readonly keys = this.keyState.asReadonly();
  readonly pad = this.padState.asReadonly();

  /** The action a keyboard event holds, in the player's own map. */
  keyFor(event: KeyboardEvent): ControlAction | null {
    return keyActionFor(this.keyState(), event.key);
  }

  bindKey(action: ControlAction, key: string): void {
    this.keyState.set(assignKey(this.keyState(), action, key));
    this.save(KEYS_STORAGE, this.keyState());
  }

  bindPad(action: PadAction, button: number): void {
    this.padState.set(assignPad(this.padState(), action, button));
    this.save(PAD_STORAGE, this.padState());
  }

  resetKeys(): void {
    this.keyState.set(defaultKeyBindings());
    this.save(KEYS_STORAGE, this.keyState());
  }

  resetPad(): void {
    this.padState.set(defaultPadBindings());
    this.save(PAD_STORAGE, this.padState());
  }

  private save(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // The binding still applies to this visit; remembering it is the bonus.
    }
  }
}
