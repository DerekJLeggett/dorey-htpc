import { Injectable, computed, inject, signal } from '@angular/core';

import { readMapRadiusMiles } from './map-radius';
import { NativeBridgeService, type DriveLeaderboard } from './native-bridge.service';

/** The room's port, matching `multiplayer::DEFAULT_PORT` in the shell. */
const ROOM_PORT = 8782;
/** How long a lobby's `/status` read may take before it is "could not read". */
const ROOM_PREVIEW_TIMEOUT_MS = 4_000;
/**
 * Hostnames that name THIS machine or the app's own virtual host rather than
 * somewhere on the network. WebView2 serves a packaged build from
 * `http://tauri.localhost`, which no resolver outside the app knows.
 */
const LOCAL_ROOM_HOSTS = new Set(['tauri.localhost', 'localhost', '127.0.0.1', '::1', '[::1]']);

export interface MultiplayerPoint {
  lat: number;
  lon: number;
}

/**
 * The map's boundary, as the room publishes it.
 *
 * The centre is the room's own bounding-box middle and `radiusM` the boundary
 * in force for this street, so a page draws the ring the room enforces instead
 * of guessing at one.
 */
export interface MultiplayerMap {
  lat: number;
  lon: number;
  radiusM: number;
}

/** How a player joined the room: on the road, in the air, or in a race. */
export type MultiplayerMode = 'drive' | 'fly' | 'race';

export interface MultiplayerPlayer {
  lateralMps?: number;
  impactMps?: number;
  id: string;
  name: string;
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
  /** `drive` or `fly`, from the room: a flier is drawn as a plane, not a car. */
  mode: MultiplayerMode;
  /** Metres above the street; always 0 for a car. */
  altitude: number;
  /**
   * Nose attitude in degrees, positive climbing; 0 for a car and for level
   * flight. The room trims it from Up/Down and sends it with the pose, so the
   * plane a page draws is angled the way the room says it is flying.
   */
  pitch?: number;
  /**
   * Bank in degrees, positive right, as the ROOM holds it.
   *
   * The room owns the turn, so it owns the roll: publishing it is what lets one
   * page draw another flier banked instead of every plane but your own turning
   * flat.
   */
  roll?: number;
  /**
   * The roof turret's bearing in degrees, sent only while it is OFF the nose.
   *
   * A barrel on the car's own heading says nothing (it repeats `bearing`) and a
   * full room's tick has a byte budget, so the room omits it there: a page draws
   * `turret ?? bearing`.
   */
  turret?: number;
  /** The id the turret's radar is holding, or absent when it holds nothing. */
  lock?: string | null;
  /**
   * A room-owned opponent, not a person.
   *
   * The room seats bots as ordinary player rows, so the flag is the only thing
   * that lets a scoreboard say "bot" instead of presenting an opponent as
   * somebody who signed in.
   */
  bot?: boolean;
  /**
   * For the street's foe: the last driver the room says hit it.
   *
   * A foe is a player row with no splat, so this is how the battle assistant
   * can credit the hit instead of congratulating whoever was near the health
   * bar when it moved.
   */
  lastHitBy?: string | null;
  health: number;
  score: number;
  lap: number;
  checkpoint: number;
  /**
   * Milliseconds left before the room returns a car that has gone outside the
   * map. Present only while it is outside: the countdown is the room's clock.
   */
  edgeMs?: number;
  connected: boolean;
}

/**
 * A room-owned police cruiser: a body with no player row and no score of its own.
 *
 * The page draws it and reads its lights, but the room owns where it is and
 * what its rounds cost. `speedMph` is published so a still cruiser and a
 * pursuit read differently on the road.
 */
export interface MultiplayerPolice {
  id: string;
  lat: number;
  lon: number;
  bearing: number;
  speedMph: number;
}

export interface MultiplayerInput {
  throttleAmount?: number;
  brakeAmount?: number;
  grip?: number;
  throttle: boolean;
  brake: boolean;
  steering: number;
  fire: boolean;
  /** Climb and descend: Up/Down while flying, unused by a car. */
  rise: boolean;
  lower: boolean;
  /** Predicted car centre at contact and the outward surface normal. */
  wallContact?: { lat: number; lon: number; nx: number; ny: number };
  wall: boolean;
  /**
   * The bearing the driver asks the roof turret for, in degrees.
   *
   * A turret is not a nose: the page asks for where the driver is LOOKING and
   * the room slews the barrel there, so a car beside them can be painted
   * without turning the wheel. Ignored while `auto` is on — the room's radar
   * owns the barrel then.
   */
  aim?: number | null;
  /** Whether the turret's own radar may pick a contact and fire at it. */
  auto?: boolean;
  /** The kicker: a press launches a rolling car, a hold does not re-launch it. */
  jump?: boolean;
  /**
   * Which contact the radar takes when more than one is on the scope.
   *
   * `foe` is the street's own monster; anything else — including nothing — reads
   * as `near`, which is the nearest contact of any kind.
   */
  prefer?: 'near' | 'foe' | null;
}

/**
 * One paintball in flight, as the room simulated it.
 *
 * Drawn, never simulated: the room owns the cars and the score, so a ball a page
 * integrated itself would be a second answer to "did that hit?" (AGENTS.md has
 * the reasoning, and why no physics engine is in the bundle for this).
 */
export interface MultiplayerShot {
  id: number;
  shooter: string;
  lat: number;
  lon: number;
  /** Metres above the street: the arc is what makes a lob a lob. */
  altitude: number;
}

/** Where a ball broke on a car, for the room's 2.5 s it is worth remembering. */
export interface MultiplayerSplat {
  id: number;
  shooter: string;
  victim: string;
  lat: number;
  lon: number;
  /** Metres above the street where the ball broke; absent on an older room. */
  altitude?: number;
  ageMs: number;
}

export type MultiplayerStatus = 'off' | 'connecting' | 'online' | 'reconnecting' | 'error';

/**
 * One player as the room's plain HTTP `/status` answer names them.
 *
 * This is the LOBBY's read, not a snapshot: a person deciding whether to join
 * wants to see who is in the air before they pick a mode, and that is a fact
 * about the room rather than about their own connection. It carries only what
 * the line says — a name, the mode and a flier's height — because a preview
 * that repeated every field would be a second snapshot with no owner.
 */
export interface RoomPreviewPlayer {
  name: string;
  mode: MultiplayerMode;
  altitude: number;
}

/**
 * The room's map as the lobby can draw it: the boundary's radius and a
 * downsampled centreline. A round-capped stroke of the radius around the line
 * is the corridor, so the lobby needs no map frames to show its shape.
 */
export interface RoomPreviewMap {
  radiusM: number;
  path: MultiplayerPoint[];
}

export interface RoomPreview {
  players: RoomPreviewPlayer[];
  /** How many points the room's shared route has, or 0 before anyone joined. */
  route: number;
  /** The round in progress, the break after one, or the wait between maps. */
  match: MultiplayerMatch | null;
  /** How long a full round lasts here, so the lobby can quote the host's length. */
  roundMs?: number;
  /** The corridor to sketch, or null before a street exists. */
  map: RoomPreviewMap | null;
  /** The host's name — one name, not a directory: who owns the map's size. */
  hostName: string | null;
}

/**
 * Where a round is: running, holding its winner, or waiting for the next street.
 *
 * `awaiting-map` is the rotation: a host runs ONE street at a time, so the room
 * clears its route and takes the first one a page offers. A page offers a street
 * from its own shelf rather than the one it is driving (see `nextRoomStreet`),
 * which is what rotates the map without waiting for a newcomer; the street on
 * screen is the fallback when its shelf has nothing else.
 */
export type MultiplayerMatchState = 'live' | 'ended' | 'awaiting-map';

/**
 * A round of the room's five-minute match, in the room's own clock.
 *
 * `remainingMs` is the ROOM's number and not a countdown a tab keeps: two pages
 * in one round read the same value, and a tab that slept through a minute comes
 * back to the right clock rather than starting its own.
 */
export interface MultiplayerMatch {
  round: number;
  state: MultiplayerMatchState;
  /** True while the room is running a competitive lap race. */
  race?: boolean;
  countdownMs?: number;
  remainingMs: number;
  /** How long a full round is here, so the lobby can quote the host's length. */
  matchMs?: number;
  /** The room's best score, or null when nobody scored before the bell. */
  winner: { name: string; score: number } | null;
  /** The host who took this round's resize back, and the size it restored. */
  mapFix?: {
    id: string;
    name: string;
    radiusM?: number;
    resizedBy?: { id: string; name: string };
  } | null;
  /** The map size frozen when the round ended, not the room's later size. */
  mapRadiusM?: number;
}

interface Snapshot {
  kind: 'snapshot';
  tick: number;
  /**
   * Absent means "the route has not changed" — a room sends it in the `hello`
   * and again only if the shared street is ever replaced, because 400 points of
   * road in every 50 ms snapshot is most of the bandwidth. An older room that
   * repeats it every tick still reads the same here.
   */
  route?: MultiplayerPoint[];
  players: MultiplayerPlayer[];
  /** The room's cruisers; absent on a room built before them. */
  police?: MultiplayerPolice[];
  shots?: MultiplayerShot[];
  splats?: MultiplayerSplat[];
  sandbox?: unknown;
  /** Absent on a room built before matches existed; read as no round. */
  match?: MultiplayerMatch | null;
  /** The boundary in force; absent on a room built before it existed. */
  map?: MultiplayerMap | null;
  /** The player who owns the map's size; only they may resize it. */
  host?: string | null;
  /** The open undo window: the size before the resize and when it closes. */
  undo?: MultiplayerUndoWindow | null;
}

export interface MultiplayerUndoWindow {
  radiusM: number;
  untilMs: number;
}

interface Hello {
  kind: 'hello';
  playerId: string;
  resumeToken: string | null;
  world: Snapshot;
}

@Injectable({ providedIn: 'root' })
export class MultiplayerService {
  private readonly bridge = inject(NativeBridgeService);

  readonly status = signal<MultiplayerStatus>('off');
  readonly error = signal<string | null>(null);
  readonly playerId = signal<string | null>(null);
  readonly players = signal<MultiplayerPlayer[]>([]);
  readonly police = signal<MultiplayerPolice[]>([]);
  // The host repeats the whole course at 20 Hz. Preserve the signal value
  // across identical packets so the map doesn't move layers or retile gates.
  readonly route = signal<MultiplayerPoint[]>([], {equal: sameRoute});
  readonly shots = signal<MultiplayerShot[]>([]);
  readonly sandbox = signal<unknown>(undefined);
  readonly splats = signal<MultiplayerSplat[]>([]);
  /** The round this room is playing: its clock, its state and its last winner. */
  readonly match = signal<MultiplayerMatch | null>(null);
  /** The room's map boundary: its centre and the radius it enforces. */
  readonly map = signal<MultiplayerMap | null>(null, {
    equal: (a, b) => a?.lat === b?.lat && a?.lon === b?.lon && a?.radiusM === b?.radiusM,
  });
  /** The player whose map size is in force, as the room names them. */
  readonly hostId = signal<string | null>(null);
  /** The room's open undo window, for every page's ghost corridor. */
  readonly mapUndoWindow = signal<MultiplayerUndoWindow | null>(null);
  /**
   * Whether this page is the one player allowed to resize the map.
   *
   * A room from before hosts has no owner to name; it also has no lock, so the
   * page must not invent one. `null` is "nobody named", not "somebody else".
   */
  readonly isHost = computed(
    () => this.hostId() === null || this.hostId() === this.playerId(),
  );
  readonly snapshotTick = signal(0);
  readonly self = computed(
    () => this.players().find((player) => player.id === this.playerId()) ?? null,
  );
  /**
   * The mode THIS page is playing, as the room reports it.
   *
   * The room's answer is authoritative — it is where the physics live — and a
   * page that has not been told yet (a join in flight, or a shell built before
   * modes existed) reads as a car. A resumed connection keeps the mode it
   * joined with, so a reload does not drop a plane onto the road.
   */
  readonly selfMode = computed<MultiplayerMode>(() => this.self()?.mode ?? 'drive');
  readonly online = computed(() => this.status() === 'online');

  private socket: WebSocket | null = null;
  private endpoint: string | null = null;
  private name = 'Driver';
  private joinRoute: MultiplayerPoint[] = [];
  private mode: MultiplayerMode = 'drive';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sendTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * A room address the PAGE knows about, which the shell cannot.
   *
   * The desktop app resolves the room its own shell started; a public host
   * names one in its own page configuration. `null` (the shell case) leaves
   * the resolution below exactly as it was.
   */
  overrideEndpoint: string | null = null;
  /**
   * Whether a page with no shell answer may guess a room at its own origin.
   *
   * True is the app's own case: the shell starts the room, and a LAN tab on the
   * gateway reaches it at `<host>:8782`. A page on a static host has nothing
   * listening there, and the guess cost a refused connection on every visit, so
   * `DriveBackend.roomAtOrigin` switches it off.
   */
  roomAtOrigin = true;
  private input: MultiplayerInput = {
    throttle: false,
    brake: false,
    steering: 0,
    fire: false,
    rise: false,
    lower: false,
    wall: false,
    aim: null,
    auto: false,
    prefer: 'near',
    jump: false,
  };
  private sequence = 0;
  private reconnectDelayMs = 350;
  private requested = false;

  async join(
    name: string,
    route: MultiplayerPoint[],
    mode: MultiplayerMode = 'drive',
  ): Promise<void> {
    this.requested = true;
    this.name = cleanDisplayName(name);
    this.joinRoute = validRoute(route);
    this.mode = mode === 'fly' ? 'fly' : mode === 'race' ? 'race' : 'drive';
    this.endpoint = await this.resolveEndpoint();
    if (!this.endpoint) {
      this.status.set('error');
      this.error.set(
        this.roomAtOrigin
          ? 'This box did not start its LAN multiplayer room.'
          : 'This page has no multiplayer room — its host did not configure one.',
      );
      return;
    }
    this.open();
  }

  setInput(input: MultiplayerInput): void {
    this.input = {
      throttleAmount: input.throttleAmount,
      brakeAmount: input.brakeAmount,
      grip: input.grip,
      throttle: Boolean(input.throttle),
      brake: Boolean(input.brake),
      steering: Number.isFinite(input.steering)
        ? Math.max(-1, Math.min(1, input.steering))
        : 0,
      fire: Boolean(input.fire),
      rise: Boolean(input.rise),
      lower: Boolean(input.lower),
      wall: Boolean(input.wall),
      wallContact: input.wall ? input.wallContact : undefined,
      aim: Number.isFinite(input.aim) ? Number(input.aim) : null,
      auto: Boolean(input.auto),
      prefer: input.prefer === 'foe' ? 'foe' : 'near',
      // A one-frame press can fall entirely between two socket sends.
      jump: this.input.jump || Boolean(input.jump),
    };
  }

  /** Keyup may go to a different window. Send the release before background throttling. */
  releaseControls(): void {
    this.input = {
      ...this.input, throttle: false, brake: false, steering: 0, fire: false,
      rise: false, lower: false, jump: false, auto: false,
    };
    this.sendInput();
  }

  leave(): void {
    this.requested = false;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ kind: 'leave' }));
    }
    this.disposeSocket();
    this.status.set('off');
    this.error.set(null);
    this.playerId.set(null);
    this.players.set([]);
    this.police.set([]);
    this.route.set([]);
    this.shots.set([]);
    this.splats.set([]);
    this.sandbox.set(undefined);
    this.match.set(null);
    this.hostId.set(null);
    this.mapUndoWindow.set(null);
    this.snapshotTick.set(0);
    this.sequence = 0;
  }

  /**
   * Hand the room a street for the round after this one.
   *
   * The room refuses while a street is live (one map at a time), so this is
   * cheap to call on a rotation and needs no answer: the snapshot that follows
   * is the room saying whether the offer won. False only means nothing was sent
   * — a closed socket or a road with fewer than two points.
   */
  offerRoute(route: MultiplayerPoint[]): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    const street = validRoute(route);
    if (street.length < 2) {
      return false;
    }
    const radiusMiles = readMapRadiusMiles();
    this.socket.send(
      JSON.stringify({
        kind: 'route',
        route: street,
        ...(radiusMiles ? { radiusMiles } : {}),
      }),
    );
    return true;
  }

  /**
   * Resize the room's live map.
   *
   * The room clamps the number and pulls in any car the new corridor no longer
   * holds, then publishes the size on the next tick. False only means nothing
   * was sent — the room is the one that decides whether a change is allowed.
   */
  setMapRadius(miles: number): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify({ kind: 'map', radiusMiles: miles }));
    return true;
  }

  /** Take back this round's resize while the room's ten-second window is open. */
  undoMapRadius(): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify({ kind: 'map', undo: true }));
    return true;
  }

  /**
   * Who is in the room now, without joining it.
   *
   * The room answers `GET /status` on the SAME port as the websocket, so the
   * address is the one `resolveEndpoint` already worked out (the shell's answer
   * first, this page's origin second) with the scheme swapped. Nothing is cached
   * and nothing is held: a lobby asks on a timer, and `null` is "could not
   * read" — a sentence the page simply does not draw, never an empty room it
   * invented.
   */
  async roomPreview(): Promise<RoomPreview | null> {
    const endpoint = this.endpoint ?? (await this.resolveEndpoint());
    if (!endpoint) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROOM_PREVIEW_TIMEOUT_MS);
    try {
      const base = endpoint.replace(/^ws/, 'http').replace(/\/+$/, '');
      const response = await fetch(`${base}/status`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return parseRoomPreview(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private open(): void {
    if (!this.requested || !this.endpoint) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.status.set(this.reconnectDelayMs > 350 ? 'reconnecting' : 'connecting');
    this.error.set(null);
    try {
      const socket = new WebSocket(this.endpoint);
      this.socket = socket;
      socket.addEventListener('open', () => {
        if (this.socket !== socket) {
          return;
        }
        const resumeToken = localStorage.getItem('thedorey.multiplayer.token');
        const radiusMiles = readMapRadiusMiles();
        socket.send(
          JSON.stringify({
            kind: 'join',
            name: this.name,
            resumeToken,
            route: this.joinRoute,
            mode: this.mode,
            ...(radiusMiles ? { radiusMiles } : {}),
          }),
        );
        this.reconnectDelayMs = 350;
        this.startInputLoop();
      });
      socket.addEventListener('message', (event) => this.readMessage(event.data));
      socket.addEventListener('close', () => this.onClose(socket));
      socket.addEventListener('error', () => {
        if (this.socket === socket) {
          this.status.set('error');
          this.error.set('The room did not answer. It keeps retrying.');
        }
      });
    } catch {
      this.onClose(null);
    }
  }

  private readMessage(data: unknown): void {
    if (typeof data !== 'string') {
      return;
    }
    let message: Hello | Snapshot;
    try {
      message = JSON.parse(data) as Hello | Snapshot;
    } catch {
      return;
    }
    if (message.kind === 'hello') {
      this.playerId.set(message.playerId);
      if (message.resumeToken) {
        localStorage.setItem('thedorey.multiplayer.token', message.resumeToken);
      }
      this.applySnapshot(message.world);
      this.status.set('online');
      this.error.set(null);
      return;
    }
    if (message.kind === 'snapshot') {
      this.applySnapshot(message);
    }
  }

  private applySnapshot(snapshot: Snapshot): void {
    this.players.set(
      snapshot.players.filter(validPlayer).map((player) => ({
        ...player,
        mode: playerMode(player.mode),
        altitude: Number.isFinite(player.altitude) ? player.altitude : 0,
      })),
    );
    this.police.set(validPolice(snapshot.police));
    if (Array.isArray(snapshot.route)) {
      this.route.set(validRoute(snapshot.route));
    }
    this.shots.set(validShots(snapshot.shots));
    this.splats.set(validSplats(snapshot.splats));
    this.sandbox.set(snapshot.sandbox);
    this.match.set(parseMatch(snapshot.match));
    this.map.set(parseMap(snapshot.map));
    // The host rides only when it changes, so an absent field means "same as
    // the last one" rather than "no host".
    if (snapshot.host !== undefined) {
      this.hostId.set(typeof snapshot.host === 'string' ? snapshot.host : null);
    }
    if (snapshot.undo !== undefined) {
      this.mapUndoWindow.set(snapshot.undo === null ? null : parseUndoWindow(snapshot.undo));
    }
    this.snapshotTick.set(snapshot.tick);
  }

  private startInputLoop(): void {
    if (this.sendTimer) {
      clearInterval(this.sendTimer);
    }
    this.sendTimer = setInterval(() => this.sendInput(), 33);
  }

  private sendInput(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ kind: 'input', ...this.input, seq: ++this.sequence }));
    this.input.jump = false;
  }

  private onClose(socket: WebSocket | null): void {
    if (socket && this.socket !== socket) {
      return;
    }
    this.disposeSocket();
    if (!this.requested) {
      return;
    }
    this.status.set('reconnecting');
    this.error.set('Connection lost — rejoining the room automatically.');
    this.reconnectDelayMs = Math.min(5_000, this.reconnectDelayMs * 1.6);
    this.reconnectTimer = setTimeout(() => this.open(), this.reconnectDelayMs);
  }

  private disposeSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sendTimer) {
      clearInterval(this.sendTimer);
      this.sendTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (
      socket &&
      socket.readyState !== WebSocket.CLOSING &&
      socket.readyState !== WebSocket.CLOSED
    ) {
      socket.close();
    }
  }

  /**
   * The room's address: the SHELL's answer first, the page's own origin second.
   *
   * The shell is what starts the room, so only it knows the address it binds.
   * Reading `location.hostname` first sent a packaged Windows build to
   * `ws://tauri.localhost:8782` — a virtual host only the app answers, which
   * resolves nowhere on the network — so Join sat on "The room did not answer"
   * and fire stayed disabled for ever (bench 2026-12-04, while the same press
   * worked in a browser tab on 127.0.0.1). A loopback or virtual host becomes
   * 127.0.0.1, the interface the room itself listens on.
   */
  /**
   * The street's own board, from the SHELL.
   *
   * The standalone host serves `/leaderboard.json`; the app's room is a Rust
   * task with no page of its own, so the same table is a command. Null on a
   * page with no shell (a dev server, a static copy), which is what lets the
   * lobby fall back to the host's routes.
   */
  async hostBoard(name: string | null): Promise<DriveLeaderboard | null> {
    const answer = await this.bridge.driveLeaderboard(name);
    return answer && Array.isArray(answer.players) ? answer : null;
  }

  private async resolveEndpoint(): Promise<string | null> {
    if (this.overrideEndpoint) {
      return this.overrideEndpoint;
    }
    const fromShell = await this.bridge.multiplayerEndpoint();
    if (fromShell) {
      return fromShell;
    }
    if (!this.roomAtOrigin) {
      return null;
    }
    if (typeof location === 'undefined' || !/^http:/.test(location.protocol)) {
      return null;
    }
    const host = location.hostname;
    const local = !host || LOCAL_ROOM_HOSTS.has(host);
    return `ws://${local ? '127.0.0.1' : host}:${ROOM_PORT}`;
  }
}

export function cleanDisplayName(value: string): string {
  const clean = value.trim().replace(/\s+/g, ' ').slice(0, 18);
  return clean || 'Driver';
}

export function sameRoute(a: readonly MultiplayerPoint[], b: readonly MultiplayerPoint[]): boolean {
  return a.length === b.length && a.every((p,i) => p.lat === b[i].lat && p.lon === b[i].lon);
}

export function validRoute(route: MultiplayerPoint[]): MultiplayerPoint[] {
  return route
    .filter(
      (point) =>
        Number.isFinite(point?.lat) &&
        Number.isFinite(point?.lon) &&
        Math.abs(point.lat) <= 85 &&
        Math.abs(point.lon) <= 180,
    )
    .slice(0, 400);
}

/**
 * How a street is recognised across rounds: where it starts and how long it is.
 *
 * Four decimals is about eleven metres — the grid a car is seated on — so the
 * same street read twice is the same street while a road a block away is not.
 * The length is part of it because one corner can be driven as two different
 * stretches of road, and re-offering one of those is still the same map. An
 * empty signature is "no street", which matches nothing.
 */
export function routeSignature(route: readonly MultiplayerPoint[]): string {
  const first = route?.[0];
  if (!first || !Number.isFinite(first.lat) || !Number.isFinite(first.lon)) {
    return '';
  }
  return `${first.lat.toFixed(4)},${first.lon.toFixed(4)}:${route.length}`;
}

/**
 * The next map this page can bring: a street from its own shelf, not the one it
 * is driving.
 *
 * A public host keeps no catalogue of maps, so the rotation is whatever street a
 * player hands over. But every page IN the room was handed the room's street by
 * `hello` — so a page offering "its" street is offering the same map again, and
 * a room of regulars would play one street all evening.
 *
 * What a page has that the room does not is the streets it read on other corners
 * (the saved-street list). Those are the variety: the first one that is not the
 * street on screen becomes the next round's map. The street on screen is the
 * fallback and never the first answer, so a page with one saved street still
 * rotates rather than stalling on an empty map. `null` is nothing to offer at
 * all — the page says so instead of sending a road the room will refuse.
 */
export function nextRoomStreet(
  played: readonly MultiplayerPoint[],
  shelf: readonly (readonly MultiplayerPoint[])[],
): MultiplayerPoint[] | null {
  return nextRoomStreetChoice(played, shelf)?.route ?? null;
}

/**
 * The next street AND which saved row it came from.
 *
 * `shelfIndex` is what lets the scoreboard NAME the map that is coming without
 * walking the shelf a second time and risking a different answer: -1 means the
 * street on screen (the fallback), and any other number indexes the shelf it
 * was chosen from.
 */
export interface RoomStreetChoice {
  route: MultiplayerPoint[];
  shelfIndex: number;
}

/** `nextRoomStreet`, with the shelf row it picked. Null is nothing to offer. */
export function nextRoomStreetChoice(
  played: readonly MultiplayerPoint[],
  shelf: readonly (readonly MultiplayerPoint[])[],
): RoomStreetChoice | null {
  const current = validRoute([...played]);
  const currentKey = routeSignature(current);
  for (let index = 0; index < shelf.length; index += 1) {
    const clean = validRoute([...shelf[index]]);
    if (clean.length >= 2 && routeSignature(clean) !== currentKey) {
      return { route: clean, shelfIndex: index };
    }
  }
  return current.length >= 2 ? { route: current, shelfIndex: -1 } : null;
}

export function validPolice(police: MultiplayerPolice[] | undefined): MultiplayerPolice[] {
  return (police ?? [])
    .filter(
      (unit) =>
        !!unit &&
        typeof unit.id === 'string' &&
        Number.isFinite(unit.lat) &&
        Number.isFinite(unit.lon) &&
        Number.isFinite(unit.bearing) &&
        Number.isFinite(unit.speedMph) &&
        Math.abs(unit.lat) <= 85 &&
        Math.abs(unit.lon) <= 180,
    )
    .slice(0, 8);
}

export function validShots(shots: MultiplayerShot[] | undefined): MultiplayerShot[] {
  return (shots ?? [])
    .filter(
      (shot) =>
        !!shot &&
        typeof shot.shooter === 'string' &&
        Number.isFinite(shot.id) &&
        Number.isFinite(shot.lat) &&
        Number.isFinite(shot.lon) &&
        Number.isFinite(shot.altitude) &&
        Math.abs(shot.lat) <= 85 &&
        Math.abs(shot.lon) <= 180,
    )
    .slice(0, 64);
}

export function validSplats(splats: MultiplayerSplat[] | undefined): MultiplayerSplat[] {
  return (splats ?? [])
    .filter(
      (splat) =>
        !!splat &&
        typeof splat.shooter === 'string' &&
        typeof splat.victim === 'string' &&
        Number.isFinite(splat.id) &&
        Number.isFinite(splat.lat) &&
        Number.isFinite(splat.lon) &&
        Math.abs(splat.lat) <= 85 &&
        Math.abs(splat.lon) <= 180,
    )
    .slice(0, 32);
}

/**
 * The mode a room row reports.
 *
 * A shell built before the choice existed sends no `mode` at all, and a value
 * nobody wrote is a car: the default must put a page on the road rather than in
 * the air.
 */
export function playerMode(raw: unknown): MultiplayerMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'fly' ? 'fly' : 'drive';
}

/**
 * A room's `/status` body, read defensively.
 *
 * A room that is not running, an older build with no route, a proxy error page:
 * all of them are `null` rather than a lobby that claims an empty room. A
 * player with no name is dropped — there is nothing to show — while an unreadable
 * altitude is the ground, which is what a car reports anyway.
 */
export function parseRoomPreview(raw: unknown): RoomPreview | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as { players?: unknown; route?: unknown };
  if (!Array.isArray(row.players)) {
    return null;
  }
  const players: RoomPreviewPlayer[] = [];
  for (const entry of row.players) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const player = entry as { name?: unknown; mode?: unknown; altitude?: unknown };
    if (typeof player.name !== 'string' || !player.name.trim()) {
      continue;
    }
    players.push({
      name: cleanDisplayName(player.name),
      mode: playerMode(player.mode),
      altitude:
        typeof player.altitude === 'number' && Number.isFinite(player.altitude)
          ? Math.max(0, player.altitude)
          : 0,
    });
  }
  const roundMs = Number((row as { roundMs?: unknown }).roundMs);
  return {
    players,
    route: typeof row.route === 'number' && Number.isFinite(row.route) ? row.route : 0,
    ...(Number.isFinite(roundMs) && roundMs > 0 ? { roundMs: Math.round(roundMs) } : {}),
    match: parseMatch((row as { match?: unknown }).match),
    map: parsePreviewMap((row as { map?: unknown }).map),
    hostName:
      typeof (row as { hostName?: unknown }).hostName === 'string' &&
      (row as { hostName: string }).hostName.trim()
        ? cleanDisplayName((row as { hostName: string }).hostName)
        : null,
  };
}

/** A delta field: absent means "same as the last window". */
function parseUndoWindow(raw: unknown): MultiplayerUndoWindow | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as { radiusM?: unknown; untilMs?: unknown };
  const radiusM = Number(row.radiusM);
  const untilMs = Number(row.untilMs);
  if (!Number.isFinite(radiusM) || radiusM <= 0 || !Number.isFinite(untilMs)) {
    return null;
  }
  return { radiusM, untilMs };
}

/**
 * The lobby's corridor read: a radius and up to 64 street points.
 *
 * Defensive like the rest of the preview: a missing radius, a path of one, or
 * a coordinate off the earth is "nothing to sketch" rather than a bad shape.
 */
function parsePreviewMap(raw: unknown): RoomPreviewMap | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as { radiusM?: unknown; path?: unknown };
  const radiusM = Number(row.radiusM);
  if (!Number.isFinite(radiusM) || radiusM <= 0) {
    return null;
  }
  const path: MultiplayerPoint[] = [];
  if (Array.isArray(row.path)) {
    for (const entry of row.path) {
      if (!Array.isArray(entry) || entry.length < 2) {
        continue;
      }
      const lat = Number(entry[0]);
      const lon = Number(entry[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
        continue;
      }
      path.push({ lat, lon });
      if (path.length >= 64) {
        break;
      }
    }
  }
  return path.length >= 2 ? { radiusM, path } : null;
}

/**
 * A round read defensively: a room from before matches, a proxy error page or a
 * half-written row is `null` rather than a clock nobody can trust.
 */
export function parseMatch(raw: unknown): MultiplayerMatch | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const row = raw as {
    round?: unknown;
    state?: unknown;
    race?: unknown;
    countdownMs?: unknown;
    remainingMs?: unknown;
    matchMs?: unknown;
    winner?: unknown;
  };
  const round = Number(row.round);
  if (!Number.isFinite(round) || round < 1) {
    return null;
  }
  // `idle` is a room that emptied: its round number is history, not a clock a
  // lobby should quote as if people were racing.
  if (row.state === 'idle') {
    return null;
  }
  const winnerRow = row.winner as { name?: unknown; score?: unknown } | null;
  const winner =
    winnerRow && typeof winnerRow.name === 'string' && winnerRow.name.trim()
      ? {
          name: cleanDisplayName(winnerRow.name),
          score: Number.isFinite(Number(winnerRow.score))
            ? Math.max(0, Math.round(Number(winnerRow.score)))
            : 0,
        }
      : null;
  return {
    round: Math.round(round),
    state: row.state === 'ended' || row.state === 'awaiting-map' ? row.state : 'live',
    ...(row.race === true ? { race: true } : {}),
    ...(row.race === true && row.state === 'live' && typeof row.countdownMs === 'number' &&
      Number.isFinite(row.countdownMs) && row.countdownMs > 0
      ? { countdownMs: row.countdownMs } : {}),
    remainingMs: Number.isFinite(Number(row.remainingMs))
      ? Math.max(0, Math.round(Number(row.remainingMs)))
      : 0,
    ...(Number.isFinite(Number(row.matchMs)) && Number(row.matchMs) > 0
      ? { matchMs: Math.round(Number(row.matchMs)) }
      : {}),
    winner,
  };
}

/** A clock a person reads: 4:59, 0:07, 0:00. */
export function matchClockText(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * The round, in one sentence, for the lobby's line.
 *
 * An empty string is "nothing to say" — a room with no round, or one built
 * before matches existed — which is deliberately not the same as a round that
 * ended without a score.
 */
export function matchPreviewLine(match: MultiplayerMatch | null): string {
  if (!match) {
    return '';
  }
  const label = match.race ? `Race ${match.round}` : `Round ${match.round}`;
  if (match.state === 'live') {
    return `${label} · ${matchClockText(match.remainingMs)} left.`;
  }
  if (match.state === 'awaiting-map') {
    return match.winner
      ? `${label} went to ${match.winner.name} (${match.winner.score} pts); the street is changing.`
      : `${label} is over; the street is changing.`;
  }
  return match.winner
    ? `${label} went to ${match.winner.name} (${match.winner.score} pts).`
    : `${label} ended with no score.`;
}

/**
 * The lobby's one line: who is in the room, and which of them are flying.
 *
 * A flier's height is named because it is the fact that decides a join as a
 * car: a plane at 70 m can be seen and a plane at 290 m is out of a marker's
 * reach, and the room's own label says the same thing once a person is in. An
 * empty string means "nothing to say" (the read failed), which is deliberately
 * different from an empty room.
 */
export function roomPreviewLine(preview: RoomPreview | null): string {
  if (!preview) {
    return '';
  }
  const match = matchPreviewLine(preview.match);
  const withMatch = (line: string) => (match ? `${line} ${match}` : line);
  if (!preview.players.length) {
    // A room keeps its street after the last player leaves; that room is still
    // joinable, and saying "you would be the first in" over a working Join
    // button would be a lie about the street.
    // The room fills its grid with bots, so "you would be the first in" was
    // true about people and false about the street: a joiner lands beside three
    // opponents (bench 2026-12-11). Say both.
    return withMatch(
      preview.route >= 2
        ? 'The room is empty, but its street is already built — joining drives it. Bots fill the grid.'
        : 'The room is empty — you would be the first in. Bots fill the grid.',
    );
  }
  // COUNTS, not names. The lobby is not a directory: a child deciding whether
  // to join needs to know how busy the room is, and who is in it is exactly the
  // identity this game does not collect or share.
  const racing = preview.match?.race === true;
  const drivers = preview.players.filter((player) => player.mode === 'drive').length;
  const fliers = preview.players.filter((player) => player.mode === 'fly');
  const parts: string[] = [];
  if (drivers) {
    parts.push(`🚗 ${drivers} ${racing ? 'racing' : 'driving'}`);
  }
  if (fliers.length) {
    const highest = Math.round(Math.max(...fliers.map((player) => player.altitude || 0)));
    parts.push(`✈ ${fliers.length} flying${highest > 0 ? ` at ${highest} m` : ''}`);
  }
  // One name, not a list: the lobby deliberately counts people rather than
  // naming them, but the host is the one a guest may need to ask about the map.
  const host = preview.hostName ? ` · map owned by ${preview.hostName}` : '';
  return withMatch(`In the room now: ${parts.join(' · ')}${host}`);
}

/** The boundary row, or null for a room that has no street (or predates one). */
function parseMap(raw: MultiplayerMap | null | undefined): MultiplayerMap | null {
  if (!raw) {
    return null;
  }
  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  const radiusM = Number(raw.radiusM);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radiusM) || radiusM <= 0) {
    return null;
  }
  return { lat, lon, radiusM };
}

function validPlayer(player: MultiplayerPlayer): boolean {
  return (
    !!player &&
    typeof player.id === 'string' &&
    Number.isFinite(player.lat) &&
    Number.isFinite(player.lon) &&
    Number.isFinite(player.speedMph)
  );
}
