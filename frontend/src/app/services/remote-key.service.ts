/**
 * The phone remote: keys pressed on ANOTHER device arrive here, and leave as
 * the same keydown a TV would have sent.
 *
 * Why it exists (bench: media-box 2026-10-29): that box's tuner registers an IR
 * receiver (`rc0`, keymap bound) and then the `em28xx` driver says
 * "Remote control support is not available for this card", so no button ever
 * reaches the app — the remote is not usable on that hardware at all. A phone
 * on the same network is, and it needs nothing on the box but the LAN gateway
 * the app already serves.
 *
 * The phone's button press goes shell-ward as a `remote_key` command (Rust
 * validates the action against the same vocabulary), comes back as a
 * `remote://key` event, and is turned into a synthetic `keydown`. That is
 * deliberate: the app's existing key pipeline then owns everything — a player
 * that has claimed a key keeps it (`defaultPrevented`), Back walks out of a
 * layer, spatial nav moves focus — and no second navigation implementation
 * drifts from the first.
 */

/** Exactly the actions `app.ts` derives from a key event (its `RemoteKey`). */
export type RemoteAction =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'back'
  | 'home'
  | 'play_pause'
  | 'stop'
  | 'captions'
  | 'guide'
  | 'mute'
  | 'volume_up'
  | 'volume_down';

/** The event the Rust command emits (commands::REMOTE_KEY_EVENT). */
export const REMOTE_KEY_EVENT = 'remote://key';

/**
 * The DOM key each action sends. These are the names `app.ts` normalizes BACK
 * into the same action (`normalizeRemoteKey`), so the pair only has to agree
 * with itself — and the values are the ones a real TV/tuner remote sends for
 * the buttons that have no keysym of their own (F2/F3 after the kernel remap).
 */
const DOM_KEY: Record<RemoteAction, string> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  enter: 'Enter',
  back: 'Escape',
  home: 'Home',
  play_pause: 'MediaPlayPause',
  stop: 'MediaStop',
  captions: 'F2',
  guide: 'F3',
  mute: 'AudioVolumeMute',
  volume_up: 'AudioVolumeUp',
  volume_down: 'AudioVolumeDown',
};

/** Every pressable action, in the order a remote lays them out. */
export const REMOTE_ACTIONS = Object.keys(DOM_KEY) as RemoteAction[];

export function isRemoteAction(value: string): value is RemoteAction {
  return Object.prototype.hasOwnProperty.call(DOM_KEY, value);
}

/** The keydown name an action becomes (exported for the spec and the page). */
export function remoteKeyName(action: RemoteAction): string {
  return DOM_KEY[action];
}

/**
 * Is this page the remote itself? The phone's own tab must not press its own
 * buttons: the keys are meant for the screen that is showing the app.
 */
export function isRemoteControlPage(pathname?: string): boolean {
  const path =
    pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  return /\/remote\/?$/.test(path);
}

/**
 * Press one key on this screen, through the normal key pipeline.
 *
 * Returns whether something CLAIMED the key (a player, the shell), which is
 * the same `defaultPrevented` handshake every handler in the app uses — a
 * press that nothing claimed did nothing, and the phone can say so.
 */
export function dispatchRemoteAction(
  action: RemoteAction,
  target?: HTMLElement | null,
): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const host = target ?? document.body ?? document.documentElement;
  if (!host) {
    return false;
  }
  const key = DOM_KEY[action];
  const event = new KeyboardEvent('keydown', {
    key,
    code: key,
    bubbles: true,
    cancelable: true,
  });
  host.dispatchEvent(event);
  return event.defaultPrevented;
}

/** The shell event that asks this screen to open one capture (commands::PLAY_RECORDING_EVENT). */
export const PLAY_RECORDING_EVENT = 'player://recording';

/** The shell event that asks this screen to open a page (commands::APP_NAVIGATE_EVENT). */
export const APP_NAVIGATE_EVENT = 'app://navigate';

/** The shell event that carries a transport action (commands::PLAYER_CONTROL_EVENT). */
export const PLAYER_CONTROL_EVENT = 'player://control';

/** The shell event that asks this screen to play one library song (commands::PLAY_MUSIC_EVENT). */
export const PLAY_MUSIC_EVENT = 'player://music';

/**
 * Listen for "open this page" from the shell.
 *
 * An MCP tool runs in a separate process with no webview, so it reaches the
 * running app over its loopback gateway; the command validates the route and
 * emits this. The shell decides how to navigate (it owns the router), and a
 * plain browser resolves to a no-op like the other bridges here.
 */
export async function installAppNavigateBridge(
  onNavigate: (route: string) => void,
): Promise<() => void> {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<string>(APP_NAVIGATE_EVENT, (event) => {
      const route = String(event.payload ?? '').trim();
      if (route) {
        onNavigate(route);
      }
    });
  } catch {
    return () => undefined;
  }
}

/**
 * Listen for transport control from the shell.
 *
 * The command has already validated the action against the same vocabulary the
 * voice planner uses, and the app shell turns it into the document-level
 * `voice-playback-command` event, so every live media element obeys it without
 * a second player implementation.
 */
export async function installPlayerControlBridge(): Promise<() => void> {
  if (typeof window === 'undefined') {
    return () => undefined;
  }
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<string>(PLAYER_CONTROL_EVENT, (event) => {
      const action = String(event.payload ?? '').trim();
      if (!action) {
        return;
      }
      window.dispatchEvent(
        new CustomEvent('voice-playback-command', { detail: { action } }),
      );
    });
  } catch {
    return () => undefined;
  }
}

/**
 * Listen for "play this song" from the shell. The payload is a library track
 * id; the shell navigates to `/music?play=<id>` so the request survives the
 * page's lazy load.
 */
export async function installPlayMusicBridge(
  onPlay: (trackId: string) => void,
): Promise<() => void> {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<string>(PLAY_MUSIC_EVENT, (event) => {
      const trackId = String(event.payload ?? '').trim();
      if (trackId) {
        onPlay(trackId);
      }
    });
  } catch {
    return () => undefined;
  }
}

/**
 * Listen for "play this capture on this screen" from the shell.
 *
 * The kiosk has no pointer and its library is a grid behind a remote, so a
 * script (or a support session) could not start a specific file at all. The
 * payload is the capture's absolute path; the caller decides what to do with
 * it. Resolves to a no-op outside a shell, like the key bridge below.
 */
export async function installPlayRecordingBridge(
  onPlay: (filePath: string) => void,
): Promise<() => void> {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<string>(PLAY_RECORDING_EVENT, (event) => {
      const filePath = String(event.payload ?? '').trim();
      if (filePath) {
        onPlay(filePath);
      }
    });
  } catch {
    return () => undefined;
  }
}

/**
 * Listen for keys pressed by another device. Resolves to an unlisten function;
 * outside a shell (a plain browser on :4200) it resolves to a no-op instead of
 * throwing, because the page must still render.
 */
export async function installRemoteKeyBridge(): Promise<() => void> {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<string>(REMOTE_KEY_EVENT, (event) => {
      const action = event.payload;
      if (!isRemoteAction(action)) {
        return;
      }
      // The phone presses; it does not act. Without this, a LAN tab sitting on
      // /remote would move its own focus every time someone pressed Down.
      if (isRemoteControlPage()) {
        return;
      }
      dispatchRemoteAction(action);
    });
  } catch {
    return () => undefined;
  }
}
