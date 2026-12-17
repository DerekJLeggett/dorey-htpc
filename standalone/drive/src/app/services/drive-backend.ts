import { InjectionToken, Provider, inject } from '@angular/core';

import type {
  Az511Alert,
  Az511MessageSign,
  Az511Status,
  Az511TrafficEvent,
} from '../models/az511.model';
import { NativeBridgeService } from './native-bridge.service';

/**
 * Everything `/drive` needs from outside the page.
 *
 * The page itself is map geometry, physics and drawing; what it cannot compute
 * is where a road is (Overpass), what the weather is (Open-Meteo), what the
 * state's traffic feed says (AZ 511, which needs a key) and where the room
 * lives. In the desktop app those go through the shell; on a public host three
 * of them are plain CORS-open endpoints and one needs a key-holding proxy —
 * so the page asks an implementation, not a shell.
 *
 * `online` is deliberately not `isTauri`: a browser can fetch Overpass and
 * Open-Meteo itself (both answer `Access-Control-Allow-Origin: *`), and a page
 * that refused to roam without a shell was the reason `/drive` was unusable on
 * the open web.
 */
export interface DriveBackend {
  /** Weather, Overpass roams and saved streets answer here. */
  readonly online: boolean;
  /** AZ 511 traffic, signs and alerts answer here (needs a key on the server). */
  readonly traffic: boolean;
  /** The room's websocket URL, or null when this page has no room. */
  readonly room: string | null;
  /**
   * Whether this page may look for a room at its own origin's port.
   *
   * The shell starts its own room, and a LAN tab on the app's gateway reaches
   * that same room at `<host>:8782` — but a page served by a static host has
   * nothing listening there, and guessing produced a refused connection on
   * every visit (measured 2026-12-06 on the standalone host: the lobby's own
   * `/status` poll logged `ERR_CONNECTION_REFUSED http://127.0.0.1:8782/status`).
   */
  readonly roomAtOrigin: boolean;

  fetch(url: string, init?: RequestInit): Promise<Response>;

  /**
   * The URL a brand logo is READ from, which is not always the URL it lives at.
   *
   * The shell can fetch Google's favicon service itself (its HTTP plugin sends
   * no browser CORS preflight), while a plain page is refused — measured
   * 2026-12-06, the first roam from a browser logged
   * `…google.com/s2/favicons… blocked by CORS policy`. A host that can spend a
   * request on it answers `${apiBase}/logo?url=…`; everywhere else this is the
   * URL unchanged, so a logo that cannot load is a missing picture, not a
   * failed drive.
   */
  logoUrl(url: string): string;

  az511Status(): Promise<Az511Status | null>;
  az511Events(): Promise<Az511TrafficEvent[] | null>;
  az511Signs(): Promise<Az511MessageSign[] | null>;
  az511Alerts(): Promise<Az511Alert[] | null>;

  /**
   * The streets this drive has roamed, as the last writer left them.
   *
   * A host may also keep PREBUILT streets for named corners (see
   * `host/prebuilt-roads.json`): asking for the corner the page opens on costs
   * one small read and saves the first press a minute with a public service.
   * The shell ignores the corner — its own store is the answer.
   */
  roadsGet(corner?: { lat: number; lon: number }): Promise<string | null>;
  roadsSet(roads: string): Promise<boolean>;
}

export const DRIVE_BACKEND = new InjectionToken<DriveBackend>('DRIVE_BACKEND');

/**
 * The desktop shell: every read is the shell's own command.
 *
 * `room` is null because `MultiplayerService` already asks the shell for its
 * endpoint; handing it a second copy here would be two answers to one question.
 */
export class ShellDriveBackend implements DriveBackend {
  readonly online = true;
  readonly traffic = true;
  readonly room = null;
  readonly roomAtOrigin = true;

  constructor(private readonly bridge: NativeBridgeService) {}

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.bridge.fetch(url, init);
  }

  logoUrl(url: string): string {
    return url;
  }

  az511Status(): Promise<Az511Status | null> {
    return this.bridge.az511Status();
  }

  az511Events(): Promise<Az511TrafficEvent[] | null> {
    return this.bridge.az511Events();
  }

  az511Signs(): Promise<Az511MessageSign[] | null> {
    return this.bridge.az511Signs();
  }

  az511Alerts(): Promise<Az511Alert[] | null> {
    return this.bridge.az511Alerts();
  }

  roadsGet(): Promise<string | null> {
    return this.bridge.driveRoadsGet();
  }

  roadsSet(roads: string): Promise<boolean> {
    return this.bridge.driveRoadsSet(roads);
  }
}

/** What a public host tells the page about itself. */
export interface BrowserDriveConfig {
  /**
   * The origin serving `/api/az511/*` (a small proxy that holds the key), or
   * null when this page has no traffic feed. A base is stored WITHOUT a
   * trailing slash so the paths below are one shape.
   */
  apiBase: string | null;
  /** The room's websocket URL, or null. */
  room: string | null;
  /** True when `/config.js` answered: this is a static host, not the app. */
  hosted: boolean;
}

/**
 * Where a plain page finds its configuration.
 *
 * Two globals, set by the host's own HTML before the bundle loads, plus a
 * query override for a bench (`?api=http://127.0.0.1:8090`). Nothing here is
 * required: with no API base the drive is a map, a road and a car, and the
 * traffic line says the feed is not configured rather than failing.
 */
export function pageDriveConfig(search?: string): BrowserDriveConfig {
  const globals =
    typeof window === 'undefined' ? ({} as Record<string, unknown>) : (window as unknown as Record<string, unknown>);
  const query = new URLSearchParams(search ?? (typeof location === 'undefined' ? '' : location.search));
  const pick = (name: string): string | null => {
    const raw = query.get(name) ?? globals[name];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };
  const base = pick('__THEDOREY_DRIVE_API__') ?? pick('api');
  // The host's own `/config.js` is the marker: a page carrying those globals is
  // served by a static host, and nothing on that box listens on the room's port.
  const hosted =
    '__THEDOREY_DRIVE_ASSETS__' in globals ||
    '__THEDOREY_DRIVE_API__' in globals ||
    '__THEDOREY_DRIVE_ROOM__' in globals;
  return {
    apiBase: base ? base.replace(/\/+$/, '') : null,
    room: pick('__THEDOREY_DRIVE_ROOM__') ?? pick('room'),
    hosted,
  };
}

/** Streets roamed on this browser, so a reload keeps the corner it found. */
export const DRIVE_ROADS_KEY = 'thedorey.drive.roads';

/**
 * The open web: the page fetches what it is allowed to fetch itself.
 *
 * Overpass (kumi / private.coffee / maps.mail.ru measured `ACAO: *` on
 * 2026-12-06) and Open-Meteo answer a browser directly; AZ 511 does not, and
 * must not — its key would be in the page — so traffic goes through
 * `apiBase` when a host provides one.
 */
export class BrowserDriveBackend implements DriveBackend {
  readonly online = true;

  constructor(private readonly config: BrowserDriveConfig = pageDriveConfig()) {}

  get traffic(): boolean {
    return this.config.apiBase !== null;
  }

  get room(): string | null {
    return this.config.room;
  }

  get roomAtOrigin(): boolean {
    return !this.config.hosted;
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return fetch(url, init);
  }

  logoUrl(url: string): string {
    return this.config.apiBase
      ? `${this.config.apiBase}/logo?url=${encodeURIComponent(url)}`
      : url;
  }

  async az511Status(): Promise<Az511Status | null> {
    if (!this.config.apiBase) {
      return null;
    }
    try {
      return await this.getJson<Az511Status>('/az511/status');
    } catch {
      // "Cannot say" is the same answer the shell gives when it has no key.
      return null;
    }
  }

  az511Events(): Promise<Az511TrafficEvent[] | null> {
    return this.config.apiBase ? this.getJson<Az511TrafficEvent[]>('/az511/events') : Promise.resolve(null);
  }

  az511Signs(): Promise<Az511MessageSign[] | null> {
    return this.config.apiBase ? this.getJson<Az511MessageSign[]>('/az511/signs') : Promise.resolve(null);
  }

  az511Alerts(): Promise<Az511Alert[] | null> {
    return this.config.apiBase ? this.getJson<Az511Alert[]>('/az511/alerts') : Promise.resolve(null);
  }

  /**
   * This browser's streets, plus the host's prebuilt ones for `corner`.
   *
   * The prebuilt read is best-effort and short: a host that is restarting, a
   * page opened offline, or a corner with no prebuilt street all fall back to
   * the browser's own store, which is what the page drove before there was a
   * host. The two lists are merged by the page, not here, because the cap and
   * the freshness rule are the page's.
   */
  async roadsGet(corner?: { lat: number; lon: number }): Promise<string | null> {
    let local: string | null = null;
    try {
      local = localStorage.getItem(DRIVE_ROADS_KEY);
    } catch {
      local = null;
    }
    if (!this.config.apiBase || !corner) {
      return local;
    }
    try {
      const query = `lat=${corner.lat}&lon=${corner.lon}`;
      const response = await fetch(`${this.config.apiBase}/roads?${query}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) {
        return local;
      }
      const body = (await response.json()) as { roads?: unknown };
      const rows = Array.isArray(body.roads) ? body.roads : [];
      // The HOST stamped these with its own clock, and freshness is decided by
      // THIS browser's (`savedRoadFresh` refuses an age below zero). A server a
      // few minutes ahead of the machine reading it turned a current street into
      // "old" and sent the press back to Overpass — measured 2026-12-09 on the
      // live page. A street the host vouches for is current as of this read.
      const now = Date.now();
      return JSON.stringify(
        rows.map((row) =>
          row && typeof row === 'object' ? { ...(row as object), atMs: now } : row,
        ),
      );
    } catch {
      // A prebuilt street is an optimisation, never a reason a page cannot open.
      return local;
    }
  }

  async roadsSet(roads: string): Promise<boolean> {
    try {
      localStorage.setItem(DRIVE_ROADS_KEY, roads);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One GET of the key-holding proxy.
   *
   * A refusal carries the server's own sentence in `error` (the proxy quotes
   * AZ 511's body), and that sentence is what the drive page shows under the
   * traffic chip — never "failed", which says nothing a person can act on.
   */
  private async getJson<T>(path: string): Promise<T> {
    const response = await fetch(`${this.config.apiBase}${path}`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      let sentence = `the traffic feed answered ${response.status}`;
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error.trim()) {
          sentence = body.error.trim();
        }
      } catch {
        /* a body that is not JSON leaves the status sentence */
      }
      throw new Error(sentence);
    }
    return (await response.json()) as T;
  }
}

/**
 * Pick the implementation once, for this page.
 *
 * A shell answers; anything else is the open web. The factory is used from the
 * component so the choice is made where the page is created, not at module load
 * (a test can provide its own implementation).
 */
export function provideDriveBackend(): Provider {
  return {
    provide: DRIVE_BACKEND,
    useFactory: (bridge: NativeBridgeService) =>
      bridge.isNative ? new ShellDriveBackend(bridge) : new BrowserDriveBackend(),
    deps: [NativeBridgeService],
  };
}

/** The backend this injector resolves to, for a caller that needs it directly. */
export function injectDriveBackend(): DriveBackend {
  return inject(DRIVE_BACKEND);
}
