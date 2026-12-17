import { Injectable, NgZone, inject } from '@angular/core';
import { Observable, Subject } from 'rxjs';

export type GamepadButton =
  | 'up' | 'down' | 'left' | 'right'
  | 'a' | 'b' | 'x' | 'y'
  | 'start' | 'select'
  | 'lb' | 'rb';

export interface GamepadButtonEvent {
  button: GamepadButton;
}

/** Standard-gamepad button indices (W3C Gamepad API standard mapping). */
const BUTTON_MAP: Record<GamepadButton, number> = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  lb: 4,
  rb: 5,
  select: 8,
  start: 9,
  up: 12,
  down: 13,
  left: 14,
  right: 15,
};

/** Buttons that auto-repeat while held (D-pad directions + page keys). */
const REPEATABLE = new Set<GamepadButton>(['up', 'down', 'left', 'right', 'lb', 'rb']);
const INITIAL_REPEAT_DELAY_MS = 450;
const REPEAT_INTERVAL_MS = 170;

/** Analog-stick deflection beyond this counts as a direction press. */
const STICK_THRESHOLD = 0.6;

interface SourceState {
  pressed: boolean;
  pressedAt: number;
  lastEmitted: number;
}

@Injectable({ providedIn: 'root' })
export class GamepadService {
  private zone = inject(NgZone);

  private gamepadIndex: number | null = null;
  private gamepadPolling = false;
  private sourceStates = new Map<GamepadButton, SourceState>();
  private navigationSuppressed = false;
  private buttonSubject = new Subject<GamepadButtonEvent>();
  public button$: Observable<GamepadButtonEvent> = this.buttonSubject.asObservable();

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('gamepadconnected', this.onGamepadConnected);
      window.addEventListener('gamepaddisconnected', this.onGamepadDisconnected);
      // Check if already connected
      const gps = navigator.getGamepads ? navigator.getGamepads() : [];
      for (let i = 0; i < gps.length; i++) {
        if (gps[i]) {
          this.gamepadIndex = i;
          this.startGamepadPolling();
          break;
        }
      }
    }
  }

  private onGamepadConnected = (e: GamepadEvent) => {
    this.gamepadIndex = (e as any).gamepad.index;
    this.startGamepadPolling();
  };

  private onGamepadDisconnected = (_e: GamepadEvent) => {
    this.stopGamepadPolling();
    this.gamepadIndex = null;
    this.sourceStates.clear();
  };

  private startGamepadPolling(): void {
    // Poll outside the Angular zone: a 60fps rAF loop that never changes app
    // state would otherwise trigger change detection continuously (very
    // visible on low-power TV hardware). Emits hop back into the zone.
    this.zone.runOutsideAngular(() => {
      if (this.gamepadPolling) return;
      this.gamepadPolling = true;
      requestAnimationFrame(this.pollGamepad);
    });
  }

  private stopGamepadPolling(): void {
    this.gamepadPolling = false;
  }

  private pollGamepad = () => {
    if (!this.gamepadPolling || this.gamepadIndex === null) return;
    const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
    const gp = gamepads[this.gamepadIndex];
    if (gp) {
      const now = performance.now();

      // Merge D-pad buttons with the left analog stick: both feed the same
      // logical direction so the remote's D-pad and a controller's stick
      // behave identically, including hold-to-repeat.
      const axisX = gp.axes[0] ?? 0;
      const axisY = gp.axes[1] ?? 0;
      const pressed = (button: GamepadButton): boolean => {
        const pad = !!gp.buttons[BUTTON_MAP[button]]?.pressed;
        switch (button) {
          case 'up': return pad || axisY <= -STICK_THRESHOLD;
          case 'down': return pad || axisY >= STICK_THRESHOLD;
          case 'left': return pad || axisX <= -STICK_THRESHOLD;
          case 'right': return pad || axisX >= STICK_THRESHOLD;
          default: return pad;
        }
      };

      for (const button of Object.keys(BUTTON_MAP) as GamepadButton[]) {
        this.processSource(button, pressed(button), now);
      }
    }
    if (this.gamepadPolling) {
      requestAnimationFrame(this.pollGamepad);
    }
  };

  /**
   * Edge-detect one logical input: emits on press, and — for repeatable
   * directions — keeps emitting at REPEAT_INTERVAL_MS after the initial
   * delay while held (so long lists can be traversed without mashing).
   */
  private processSource(button: GamepadButton, isPressed: boolean, now: number): void {
    if (this.navigationSuppressed) {
      this.sourceStates.set(button, { pressed: isPressed, pressedAt: now, lastEmitted: now });
      return;
    }
    const state = this.sourceStates.get(button) ?? { pressed: false, pressedAt: 0, lastEmitted: 0 };

    if (isPressed && !state.pressed) {
      this.emit(button);
      state.pressed = true;
      state.pressedAt = now;
      state.lastEmitted = now;
    } else if (isPressed && state.pressed && REPEATABLE.has(button)) {
      if (now - state.pressedAt >= INITIAL_REPEAT_DELAY_MS && now - state.lastEmitted >= REPEAT_INTERVAL_MS) {
        this.emit(button);
        state.lastEmitted = now;
      }

    } else if (!isPressed && state.pressed) {
      state.pressed = false;
    }

    this.sourceStates.set(button, state);
  }

  /** A full-screen game owns the controller while it is running. */
  setNavigationSuppressed(suppressed: boolean): void {
    this.navigationSuppressed = suppressed;
    if (suppressed) {
      this.sourceStates.clear();
    }
  }

  connectedGamepad(): Gamepad | null {
    if (this.gamepadIndex === null || !navigator.getGamepads) {
      return null;
    }
    return navigator.getGamepads()[this.gamepadIndex] ?? null;
  }

  private emit(button: GamepadButton): void {
    // Re-enter the zone only when something actually happened.
    this.zone.run(() => {
      this.buttonSubject.next({ button });
    });
  }
}
