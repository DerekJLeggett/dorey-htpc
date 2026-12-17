/**
 * The public room: the same free-for-all the desktop app runs, hosted.
 *
 * The desktop room (`src-tauri/src/multiplayer.rs`) owns the physics and binds
 * the LAN. A page served by this host has no shell behind it, so the room has to
 * be here — and it must speak the SAME wire, because the page is the same page:
 *
 *   client → {kind:'join', name, resumeToken, route, mode}
 *            {kind:'input', throttle, brake, steering, fire, rise, lower,
 *                     aim, auto, prefer, seq, wall}
 *            {kind:'route', route}          (a street for a room between maps)
 *            {kind:'leave'}
 *   server → {kind:'hello', playerId, resumeToken, world:<snapshot + route>}
 *            {kind:'snapshot', tick, players, shots, splats, match}
 *   lobby  → GET /room/status → {room, players:[{name, mode, altitude}], route, tick}
 *
 * A room sometimes has a foe. WHICH foe is the STREET's own: a Phoenix street
 * raises the fire bird, a Tokyo street raises Godzilla and a New York street
 * raises King Kong (`bossOfRoute`). It is its own thing (see `stepPhoenix`), but
 * it travels as one extra PLAYER ROW whose `id` is the monster's — `phoenix`,
 * `godzilla` or `kong` — with mode `fly` and a health bar, because that is what
 * the page already knows how to draw, name in its hit feed and paint on its
 * scoreboard. It is not in `room.players`, never takes input and cannot be
 * joined: the row is the wire's shape, not an account.
 *
 * The route travels in `hello`, NOT in every tick. It is up to 400 points and
 * is fixed once the room has one, so putting it in the tick made it 75% of a
 * 24-player snapshot and 97% of a solo one — measured 2026-12-06, 21 KB per
 * player per tick, ~3.4 Mbit/s of egress per client for a street that never
 * moved. A tick carries it only on the tick where the room's route is new (the
 * first player to bring a street may arrive after someone is already seated),
 * and the page treats an absent `route` as "unchanged".
 *
 * The physics is a literal port of the Rust: the same speed integration
 * (20 / 42 / 7 mph per second, ceiling 120 driving and 180 flying), the same
 * arcade steering (wheel winds on at 3.2/s and self-centres at 6/s, yaw eases
 * with speed, a fast corner carries up to 20° of slip), the same checkpoint
 * laps, and the same paintballs (60 m/s at 3°, a 38 m reach, a swept 3.2 m hit
 * test in a 2.6 m height band, 34 damage, respawn after 3 s). Keep this file and
 * `multiplayer.rs` in step or a pedal will feel different in a room — the Rust
 * itself carries that warning above `MAX_SPEED_MPH`, and a page is the same
 * page whichever authority it drives under.
 *
 * What is deliberately DIFFERENT from the shell's room:
 *
 * - The socket IS the player's liveness. There is no LAN peer check, because a
 *   public room is the point; abuse control is a deployment's business (a
 *   reverse proxy, a rate limit), not a protocol baked into the tick.
 * - The ROOM is not persisted: a restart is an empty room, exactly as the
 *   shell's is. What survives a restart is a PLAYER's record (`stats.mjs`) —
 *   time in the room, points, laps, hits — reported as deltas, so a leave that
 *   arrives twice, a resume after a reload and an eviction long after a
 *   disconnect all add up instead of double-counting.
 * - A match is FIVE MINUTES, and the room is ONE STREET at a time. The clock
 *   starts with the street, stops on a tick, names the room's best score and
 *   holds it on the board for `MATCH_BREAK_MS`; then the street is cleared and
 *   the next route offered starts the next round. This is the whole of the
 *   "map rotation": a public host has no street catalogue, so the map is
 *   whatever STREET SOMEONE BRINGS — the first route handed to a room with no
 *   route wins, which is a newcomer's corner if they arrive first and a street
 *   from a sitting player's own saved list (a page offers a street it has read
 *   elsewhere, never the one on screen) if they do not. A cleared room is still
 *   joinable, and `match` in the snapshot is how a page knows the round it is
 *   in, how long is left and who won the last one.
 * - The room is the only authority, and that is the anti-cheat story. A page
 *   sends six booleans, a steering axis and a sequence number; it sends no
 *   position, no speed and no score, and `applyInput` reads exactly those and
 *   drops everything else. The sixth boolean is `wall`, the page's building
 *   veto: it can refuse a step (the room holds the car) but it cannot take one,
 *   so a lying page can stop itself and still cannot move itself. A forged
 *   `score` in a join is not even read. The flood guard in `attachRoom` bounds
 *   how many messages one socket may push, because the tick is the only thing
 *   this process has to protect: a client that can send faster than the room
 *   steps is a client that can starve it.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { acceptWebSocket } from './websocket.mjs';

/**
 * The room's shared state, as `createRoom` builds it. The named fields are the
 * ones helpers rely on; the index signature covers the per-street props a room
 * grows as the game does (foes, police, paint), so a new one needs no edit here.
 *
 * @typedef {Object<string, any> & {
 *   players: Map<string, any>,
 *   route: Array<{ lat: number, lon: number }>,
 *   match: any,
 *   ownerId: string | null,
 *   mapRadiusM: number,
 * }} Room
 */

/** One sample on a street, in the room's local frame. @typedef {{ lat: number, lon: number }} Point */

export const TICK_MS = 50;
export const GRACE_MS = 15_000;
/**
 * A match is five minutes: long enough for a lap or two and a couple of wrecks,
 * short enough that a room's street changes hands while people are watching.
 *
 * Counted in TICKS, not milliseconds, so the room, a page and a test all read
 * the same clock and none of them has to own a wall clock to agree.
 */
export const MATCH_MS = 300_000;
export const MATCH_TICKS = MATCH_MS / TICK_MS;
/** How long the winner stands on the board before the street is cleared. */
export const MATCH_BREAK_MS = 20_000;
export const MATCH_BREAK_TICKS = MATCH_BREAK_MS / TICK_MS;
export const MAX_PLAYERS = 24;
/**
 * The map's reach either side of the street: five statute miles, in metres.
 *
 * A route is a street, not a map. This is the ground around it: every car is
 * held within this distance of the route, so a driver can leave the road and
 * still be in the map, but cannot leave the map. A corridor rather than a
 * circle around one centre, because a street is a line and its far end must be
 * inside its own map. The page draws the same corridor (`map-boundary.ts`), so
 * the rule is visible before the car is held at it.
 */
export const MAP_RADIUS_M = 5 * 1609.344;
/** A room (or the street it is handed) may pick a tighter or wider map. */
export const MAP_MIN_RADIUS_M = 1609.344;
export const MAP_MAX_RADIUS_M = 20 * 1609.344;
/**
 * The shoulder past the ring: a fast car may carry a drift this far outside,
 * where the countdown starts. Past it the step is held, so being outside is a
 * recoverable mistake rather than a hole in the map.
 */
export const MAP_MARGIN_M = 40;
/** How long a car may sit outside the ring before the room brings it back. */
export const MAP_RETURN_MS = 5_000;

/** A radius in metres from a configured number of miles, clamped to the map. */
/**
 * @param {unknown} miles
 * @param {number} [fallbackM]
 */
export function mapRadiusFromMiles(miles, fallbackM = MAP_RADIUS_M) {
  const value = typeof miles === 'string' ? Number(miles.trim()) : miles;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallbackM;
  }
  return Math.min(MAP_MAX_RADIUS_M, Math.max(MAP_MIN_RADIUS_M, value * 1609.344));
}
export const MAX_SPEED_MPH = 120;
export const FLY_MAX_SPEED_MPH = 180;
export const FLY_START_ALT_M = 70;
export const FLY_MIN_ALT_M = 12;
export const FLY_MAX_ALT_M = 300;
/**
 * Gravity, m/s², for everything that falls: a banked plane's turn, a paintball's
 * arc and a car's hop. One number, because two gravities in one room is a page
 * that gets two answers to "how high did that go".
 */
export const GRAVITY_MPS2 = 9.81;
/**
 * How steep a flier's nose may be trimmed, in degrees either way.
 *
 * 18° is a real climb attitude and it prices the climb rate off the AIRSPEED —
 * at the room's 180 mph ceiling it lifts ~25 m/s, which is the old binary climb
 * rate (`CLIMB_MPS = 24`) reached honestly instead of granted outright.
 */
export const FLY_PITCH_DEG = 18;
/** Degrees of trim per second: a full nose-up takes about half a second. */
export const FLY_PITCH_RATE_DEG = 34;
/**
 * The airspeed a climb is priced at, in m/s, when the plane is slower than this.
 *
 * A plane that has to reach 30 mph before its nose does anything reads as a
 * broken control on the ground, so the wing's lift is given a floor. It is not
 * free altitude: the rate is still `sin(pitch) × airspeed`, roughly 3.7 m/s.
 */
export const FLY_AIRSPEED_FLOOR_MPS = 12;
/**
 * How steeply a flier banks at full lock, in degrees.
 *
 * The bank is the TURN made visible. The room already holds the wheel
 * (`steerToward`) and the yaw it produces, so the roll it publishes comes from
 * that same wheel: a page draws the attitude the FLIGHT has, not the attitude a
 * key is asking for, and every other page can draw it too.
 */
export const FLY_BANK_DEG = 26;

/**
 * The roll for a turn, in degrees: positive is a right bank.
 *
 * This is the coordinated-turn relation rather than a tuned curve: a level turn
 * at speed `v` and rate `ω` needs `tan(bank) = v·ω/g`, so the bank is read off
 * the rate this tick ACTUALLY turned at and the airspeed it turned at. A plane
 * taxiing barely leans; a full-lock turn at any real speed needs more than
 * `FLY_BANK_DEG`, and there the room stops at the ceiling — a 68° bank on a
 * two-pixel aeroplane reads as a roll, not as a turn.
 */
/**
 * @param {number} yawDegPerSec
 * @param {number} mps
 */
export function bankOf(yawDegPerSec, mps) {
  const speed = Math.abs(mps);
  const omega = (Math.abs(yawDegPerSec) * Math.PI) / 180;
  const bank = (Math.atan((speed * omega) / GRAVITY_MPS2) * 180) / Math.PI;
  return Math.round(Math.sign(yawDegPerSec) * Math.min(bank, FLY_BANK_DEG) * 10) / 10;
}

/**
 * The car's kicker: a hop priced by where it must get to and how long it should
 * take, rather than by a gravity and a launch picked by hand.
 *
 * `h = v₀²/2g` and `t = v₀/g`, solved the other way round: `2h/t` is the launch
 * that reaches the height exactly at the apex, and `2h/t²` the gravity that
 * brings the car back in the same time. That gravity is a shade under three g
 * on purpose — a car that hops on the moon floats, and one at 9.8 lands before a
 * driver can read it.
 */
export const JUMP_HEIGHT_M = 5;
export const JUMP_APEX_SEC = 0.6;
export const JUMP_LAUNCH_MPS = (2 * JUMP_HEIGHT_M) / JUMP_APEX_SEC;
export const JUMP_GRAVITY_MPS2 = (2 * JUMP_HEIGHT_M) / (JUMP_APEX_SEC * JUMP_APEX_SEC);
/** Below this a car is parked, and a parked car does not jump. */
export const JUMP_MIN_MPH = 18;

/**
 * One frame of a car in the air: up under the launch, then down under the hop's
 * own gravity, and never through the road.
 *
 * The state is (altitude, climb) — the climb being vertical speed — so a page
 * can draw the arc and the room can decide the landing without either of them
 * integrating it a second way.
 */
/**
 * @param {number} altitude
 * @param {number} climbMps
 * @param {number} dt
 */
export function stepHop(altitude, climbMps, dt) {
  const next = climbMps - JUMP_GRAVITY_MPS2 * dt;
  // Trapezoid, not the launch value alone: that step is exact for a parabola,
  // where the plain one overshoots the apex by `g·t·dt/2` (a 5 m hop peaked at
  // 5.4 m at the room's 50 ms tick).
  const up = Math.max(0, altitude) + ((climbMps + next) / 2) * dt;
  if (up <= 0) {
    return { altitude: 0, climbMps: 0 };
  }
  return { altitude: up, climbMps: next };
}

/**
 * Centre-to-centre distance at which two cars touch, in metres.
 *
 * A car is 4.6 m long and 1.9 m wide, so two of them meet nose to tail at 4.6 m
 * and side by side at 1.9 m; the room uses one number and takes the smaller
 * error. Only a step that ENTERS this disc is refused — every car is seated at
 * the route head, so refusing overlap outright would weld the grid down.
 */
export const CAR_CLEAR_M = 3.6;
export const STEER_RATE_PER_SEC = 3.2;
export const STEER_RETURN_PER_SEC = 6.0;
/**
 * Degrees per second a car held by a wall veto may turn on the spot.
 *
 * A room has no buildings — the PAGE tests those and sends `wall` in its input
 * frame. A held car has 0 mph, and the room's own yaw is priced by speed, so
 * without this a vetoed car could never turn away from the wall it refused to
 * enter. 24°/s is a slow shuffle: enough to escape in a second or two, too slow
 * to be a turret.
 */
export const WALL_TURN_DEG_PER_SEC = 24;
export const YAW_DEG_PER_SEC = 58;
export const YAW_FLOOR_MPS = 2.6;
export const YAW_HALF_MPS = 34;
export const SLIP_DEG = 20;
export const SLIP_FROM_MPS = 7.5;
export const SLIP_FULL_MPS = 24;
export const SHOT_RANGE_M = 38;
export const RESPAWN_MS = 3_000;
export const SHOT_SPEED_MPS = 60;
export const SHOT_PITCH_DEG = 3;
export const SHOT_GRAVITY_MPS2 = GRAVITY_MPS2;
export const MUZZLE_HEIGHT_M = 1.15;
export const SHOT_HIT_RADIUS_M = 3.2;
export const SHOT_HIT_HEIGHT_M = 2.6;
export const AIM_CONE_DEG = 9;
/**
 * How high up a target the arc is aimed, in metres above its own altitude.
 *
 * A car is a 1.5 m box and `SHOT_HIT_HEIGHT_M` is the room's whole tolerance,
 * so its flank is the thing to paint. Aiming at the middle of that band is
 * also what makes a shot REACH: the old fixed 3° lob crested at ~1.7 m and
 * landed 54 m out, which is a ball that visibly dives into the road.
 */
export const AIM_BODY_M = 1;
export const SHOT_LIFETIME_S = 1.5;
export const SHOT_COOLDOWN_TICKS = 9;
/**
 * A flier's Gatling cooldown, in ticks: 10 rounds a second.
 *
 * The roof turret is one paintball per press with a deliberate 450 ms beat; the
 * Gatling is the other gun. Two ticks is the fastest the room's own clock can
 * offer without two balls per tick, and it is what makes a held trigger read as
 * a burst rather than a single pop. Cars keep `SHOT_COOLDOWN_TICKS`.
 */
export const GATLING_COOLDOWN_TICKS = 2;
export const SHOT_LIFETIME_TICKS = 30;
export const SPLAT_LIFETIME_TICKS = 50;
export const HIT_DAMAGE = 34;
export const POINTS_PER_HIT = 1;
export const POINTS_PER_WRECK = 5;
export const LAP_POINTS = 3;
export const CHECKPOINT_RADIUS_M = 9;

/** The fire bird: a co-op foe that rises out of the road every few minutes. */
/**
 * The roof turret: an omnidirectional launcher with its own radar.
 *
 * The paintball gun used to BE the car's nose — every ball left along the
 * bearing the wheels were pointed, so a driver could only paint what they were
 * about to run into. The turret turns on its own mount: the page asks for a
 * bearing (`aim`) or hands the job to the room (`auto`), and the barrel swings
 * to it at `TURRET_RATE_DEG_PER_SEC` rather than teleporting, because a gun that
 * jumps between two cars is a gun nobody can read.
 */
export const TURRET_RATE_DEG_PER_SEC = 240;
/** How far the onboard radar looks, in metres. */
export const AUTO_RANGE_M = 140;
/**
 * How far a lock is KEPT, in metres: a little past the radar, so a contact on
 * the edge of the ring does not make the barrel flicker between two cars.
 */
export const AUTO_KEEP_M = 165;
/** How close to the lock the barrel must be before auto fire opens. */
export const AUTO_FIRE_CONE_DEG = 6;

/** The fire bird: a co-op foe that rises out of the road every few minutes. */
export const PHOENIX_ID = 'phoenix';
/** Paint it back to ashes; a full room gets there in a couple of volleys. */
export const PHOENIX_MAX_HEALTH = 900;
/**
 * Where the bird bursts out of the tarmac, in metres above the street.
 *
 * It does not STAY there: the rise is ash and a shape taking the air, and then
 * it climbs (see `PHOENIX_HUNT_ALT_M`). This is the height a car's barrel first
 * has to find, and it is deliberately inside a lob's reach so the bird is
 * shootable the moment it is a bird.
 */
export const PHOENIX_ALT_M = 7;
/**
 * How big the paintball target is: a radius, in metres, around its centre.
 *
 * Twelve metres is half the bird the page draws, so the silhouette and the hit
 * box agree. Since the hunt moves it up and down, the test is a sphere — a ball
 * has to reach its height as well as its shadow.
 */
export const PHOENIX_RADIUS_M = 12;
export const PHOENIX_SPEED_MPS = 18;
export const PHOENIX_WAYPOINT_RADIUS_M = 30;
/** 3 s between spits — for the foe that WALKS the road; a bird has a payload. */
export const PHOENIX_VOLLEY_TICKS = 60;
export const PHOENIX_BALLS_PER_VOLLEY = 5;
export const PHOENIX_SPREAD_DEG = 26;
/** Slower and steeper than a player's ball, so a volley rains onto the road. */
export const PHOENIX_SHOT_SPEED_MPS = 55;
export const PHOENIX_SHOT_PITCH_DEG = 12;

/**
 * The hunt: the height the bird climbs to, how fast, and how long it circles.
 *
 * A phoenix that holds one altitude and works the street like a bus is a
 * target, not a monster. It comes up out of the road, climbs until the street
 * is a map under it, circles to pick a victim out of the traffic, then drops on
 * that car — so the fight has a rhythm a driver can read: look up, watch it
 * turn, and be somewhere else when it comes down.
 *
 * The height is chosen against the room's own reach. A 60 m/s ball can still be
 * solved to 24 m at 30 m out (~40° of elevation); forty metres up it could not
 * be hit at all, and a foe nobody can shoot is a timer, not a fight.
 */
export const PHOENIX_HUNT_ALT_M = 24;
export const PHOENIX_HUNT_ALT_SPREAD_M = 7;
export const PHOENIX_CLIMB_MPS = 10;
/** How long it looks around before a run: 5 s, give or take a second. */
export const PHOENIX_HUNT_TICKS = 100;
export const PHOENIX_HUNT_TICKS_SPREAD = 40;
/** The ring it circles a victim on, in metres: inside the room's 38 m reach. */
export const PHOENIX_ORBIT_M = 30;
/** Degrees either side of its circle that its head turns while it scans. */
export const PHOENIX_SCAN_DEG = 22;
/** How fast it comes down, and how fast it covers the ground on the way. */
export const PHOENIX_DIVE_MPS = 14;
export const PHOENIX_DIVE_SPEED_MPS = 34;
/** The bottom of the swoop: over the roofs, right above the cars it hunts. */
export const PHOENIX_STRIKE_ALT_M = 6;
/** The low pass lasts a second, then it climbs away for the next run. */
export const PHOENIX_STRIKE_TICKS = 20;
/** How far to one side of its victim an attack run is aimed, in metres. */
export const PHOENIX_STRIKE_OFFSET_M = 22;
/** The payload: a fan wide enough to soak a road, emptied in one pass. */
export const PHOENIX_STRIKE_BALLS = 12;
export const PHOENIX_STRIKE_SPREAD_DEG = 52;
/** A hit from the bird hurts less than a hit from another car... */
export const PHOENIX_SHOT_DAMAGE = 20;
/** ...but it TAKES A POINT, which is the whole point of the foe. */
export const PHOENIX_POINT_PENALTY = 1;
/** 20 s of ashes between one bird and the next. */
export const PHOENIX_ASHES_TICKS = 400;
/** How far down the room's route it comes up: in view, never on the grid. */
export const PHOENIX_RISE_AHEAD_M = 90;

/**
 * The USS Arizona: the lake's own antagonist, and the one thing here that
 * cannot be sunk with paint.
 *
 * She is not a monster and not a player: she is a PLACE. The page draws her as a
 * landmark in the middle of Tempe Town Lake (the same berth, 33.4332,
 * -111.9355, heading 275°) and this room puts four turrets on that hull. Each
 * turret picks its own victim, swings at 30°/s and fires when it bears — so the
 * ship does not shoot "at the room", it shoots at whoever is in her water.
 *
 * Two rules make her a hazard rather than a boss:
 *
 * - Her guns cost a point a hit, exactly as the bird's do (`fromFoe` below).
 * - PAINT DOES NOTHING TO HER RECORD. A ball that reaches her hull is absorbed:
 *   no splat, no damage, no point for the shooter. She has no health bar and
 *   cannot be sunk, which is why nobody farms her for a score.
 *
 * She only exists on a street that comes near the lake — `arizonaForRoute` —
 * because a battleship firing across Phoenix at a road 20 km inland is a bug
 * with a nice model.
 */
/**
 * The street's police: an antagonist with no player row and no hit points.
 *
 * They are a ROOM body, not a page decoration: the score they take belongs to
 * the room, so the cruisers that take it have to live where the score does.
 * They post near the grid, wake when a car holds more than the city limit, and
 * fire from behind. A hit costs a point and a little paint. Paint on a cruiser
 * is ABSORBED: no splat and no point, which is the one rule that keeps a police
 * car from becoming a score farm.
 */
export const POLICE_SHOOTER = 'police';
/** Two on the grid, and a dispatch can bring the street up to four. */
export const POLICE_COUNT = 2;
export const POLICE_MAX = 4;
/** The city limit the room can enforce without a map: the page has the class. */
export const POLICE_LIMIT_MPH = 40;
export const POLICE_TOLERANCE_MPH = 5;
/** A full second over the limit before a cruiser cares. */
export const POLICE_SUSTAIN_TICKS = 20;
/** Beyond this a cruiser is not the one that responds. */
export const POLICE_ENGAGE_M = 420;
export const POLICE_DISPATCH_M = 260;
export const POLICE_POST_BEHIND_M = 26;
export const POLICE_POST_GAP_M = 18;
export const POLICE_SPAWN_BEHIND_M = 22;
export const POLICE_CHASE_MPH = 120;
export const POLICE_ACCEL_MPH_PER_SEC = 55;
export const POLICE_BRAKE_MPH_PER_SEC = 70;
export const POLICE_TURN_DEG_PER_SEC = 95;
export const POLICE_HOLD_M = 10;
export const POLICE_FIRE_M = 38;
export const POLICE_FIRE_TICKS = 80;
/** The first shot after a cruiser joins: long enough to see the lights. */
export const POLICE_WARN_TICKS = 20;
/** A police round has to catch a 120 mph car, so it is faster than paint. */
export const POLICE_SHOT_SPEED_MPS = 92;
export const POLICE_REACH_M = 90;
export const POLICE_SHOT_DAMAGE = 12;
export const POLICE_POINT_PENALTY = 1;
/**
 * How long a freshly seated car is safe from a BOT's paint.
 *
 * A person who joins and reads the scoreboard for a moment should not be
 * wrecked before touching a key (bench 2026-12-11: joined, read the board, and
 * the HUD said "Wrecked — respawning" without a press). Three seconds is the
 * whole shield on purpose: the bots still clear a car parked in their road by
 * shooting it, which is what keeps a stationary car from becoming a wall, and
 * the page tells the driver to go ("Hold W to go"). A person's own paint, the
 * street's foe and the police are not shielded: this is about a spawn, not
 * about being immune.
 */
export const SPAWN_SHIELD_TICKS = 60;

/**
 * The room's bots: the opponents a street has when nobody else is around.
 *
 * They are not a second kind of body. A bot is a normal `room.players` record
 * with `live.bot` set, which is what buys it every rule for free — the same
 * movement, the same collisions, the same checkpoints, the same paint, the same
 * scoreboard row and the same drawing on every page. The room owns them the way
 * it owns the police: nobody sent them an input, so nobody can steer them.
 *
 * The only things that must NOT treat them as people are the ones about people:
 * the grace window (`syncBots` owns a bot's lifetime), the stats store (a bot
 * has no evening to add to) and the match clock (a lobby with no humans in it
 * is idle, however many bots are circling).
 */
export const BOT_PREFIX = 'bot-';
/** The most opponents the room will ever seat, whatever the difficulty. */
export const BOT_MAX = 5;
/**
 * The cars a street holds: one human and three bots, two and two, four and one,
 * five and none. A room that shrank its field the moment a second person
 * arrived would be a room where nobody can join a race.
 */
export const BOT_ROOM_CARS = 4;
/** A slow bot is still a car that moves, so the floor is a real speed. */
export const BOT_MIN_MPH = 20;
export const BOT_NAMES = ['Ace', 'Rook', 'Pip', 'Mox', 'Juno'];
/** How close a route point has to be before a bot counts it as driven through. */
export const BOT_REACH_M = 18;
/** How long a bot may be pinned by another car before it tries the other way. */
export const BOT_STUCK_TICKS = 40;
/** Where a mid-round bot is seated, fresh street behind the grid, like police. */
export const BOT_POST_BEHIND_M = 14;
export const BOT_POST_GAP_M = 9;
export const BOT_DEFAULT_LEVEL = 'pro';
/**
 * The three difficulties, as the four numbers that make a bot a driver: how
 * much of the car it uses, how hard it brakes for a corner, how far ahead it
 * looks, and how far it will shoot.
 *
 * Pace is a fraction of `MAX_SPEED_MPH`; `corner` is how much of that a full
 * lock costs; `fireTicks` is the trigger cadence, which is deliberately far
 * apart — the room's own cooldown is 450 ms, and a bot that emptied it would be
 * a turret with a steering wheel.
 */
export const BOT_LEVELS = {
  rookie: { pace: 0.62, corner: 0.7, lookaheadM: 11, turnFullDeg: 48, rangeM: 16, fireTicks: 110 },
  pro: { pace: 0.8, corner: 0.62, lookaheadM: 14, turnFullDeg: 40, rangeM: 26, fireTicks: 70 },
  ace: { pace: 0.94, corner: 0.55, lookaheadM: 18, turnFullDeg: 34, rangeM: 36, fireTicks: 45 },
};

/** The room's difficulty, clamped to a level that exists. */
/** @param {unknown} raw */
/**
 * @param {unknown} raw
 * @returns {keyof typeof BOT_LEVELS}
 */
export function botLevelOf(raw) {
  return typeof raw === 'string' && Object.hasOwn(BOT_LEVELS, raw)
    ? /** @type {keyof typeof BOT_LEVELS} */ (raw)
    : BOT_DEFAULT_LEVEL;
}

/** How many opponents a street wants with `humans` drivers on it. */
/** @param {number} humans */
export function botTargetFor(humans) {
  return Math.min(BOT_MAX, Math.max(0, BOT_ROOM_CARS - humans));
}

/** The humans in the room: the count every people-rule is measured against. */
/** @param {Room} room */
export function humanCount(room) {
  let humans = 0;
  for (const live of room.players.values()) {
    if (!live.bot) {
      humans += 1;
    }
  }
  return humans;
}

/** The opponents in the room. */
/** @param {Room} room */
export function botCount(room) {
  let bots = 0;
  for (const live of room.players.values()) {
    if (live.bot) {
      bots += 1;
    }
  }
  return bots;
}

export const ARIZONA_ID = 'arizona';
export const ARIZONA_LAT = 33.4332;
export const ARIZONA_LON = -111.9355;
export const ARIZONA_HEADING_DEG = 275;
export const ARIZONA_LENGTH_M = 185.4;
export const ARIZONA_BEAM_M = 29.6;
/**
 * Her upper works, as a hit box: waterline to the top of the superfiring
 * turrets' barbettes.
 *
 * Taller than a battleship's deck on purpose: paint that reaches her guns has
 * reached HER, and a ball that sailed over a 12 m hull and landed on the road
 * behind her would read as a hole in the model.
 */
export const ARIZONA_HULL_HEIGHT_M = 16;
/**
 * Her four triple turrets, as stations along the hull — positive is toward the
 * bow — and their height above the water.
 *
 * The two superfiring turrets sit a deck higher, which is what lets the middle
 * pair shoot over the end pair; it is also why a turret has its own dead zone
 * rather than one number for the ship.
 */
export const ARIZONA_TURRETS = [
  { station: 0.33, heightM: 10 },
  { station: 0.245, heightM: 14 },
  { station: -0.225, heightM: 14 },
  { station: -0.31, heightM: 10 },
];
/** Her main battery's reach at street level: everything round the lake. */
export const ARIZONA_RANGE_M = 650;
/** Inside this the guns cannot depress far enough, and the water is not on offer. */
export const ARIZONA_DEAD_ZONE_M = 45;
/** How fast a battleship's turret swings: slow, and visible. */
export const ARIZONA_SLEW_DEG_PER_SEC = 30;
/** How close to the bearing a turret must be before it fires. */
export const ARIZONA_FIRE_CONE_DEG = 3;
/** 3 s between one turret's shells; four turrets, so a shell every 0.75 s. */
export const ARIZONA_RELOAD_TICKS = 60;
export const ARIZONA_SHOT_SPEED_MPS = 95;
/** A shell's own clock: 650 m at 95 m/s is 6.8 s, and a ball that expires at a
 * player's 1.5 s would die a fifth of the way to the far shore. */
export const ARIZONA_BALL_TICKS = 160;
export const ARIZONA_SHOT_DAMAGE = 28;
export const ARIZONA_POINT_PENALTY = 1;
/** A street is "hers" when it comes within this of the berth. */
export const ARIZONA_STREET_REACH_M = 1500;

/** The monster a Tokyo street raises. */
export const GODZILLA_ID = 'godzilla';
/** The monster a New York street raises. */
export const KONG_ID = 'kong';

/**
 * The foe each city raises, and how high it rides.
 *
 * `altitudeM` is metres above the STREET, and it is what makes the fight read
 * as the city's own: a bird is airborne over the road, while a kaiju and a
 * giant ape walk it. Everything else — 900 paint, 18 m/s, a five-ball volley
 * every 3 s, a point off whoever it paints — is the same fight, because three
 * separately balanced bosses would be three features instead of one foe with
 * three faces.
 */
export const BOSSES = {
  [PHOENIX_ID]: { id: PHOENIX_ID, name: 'Phoenix', altitudeM: PHOENIX_ALT_M },
  [GODZILLA_ID]: { id: GODZILLA_ID, name: 'Godzilla', altitudeM: 0 },
  [KONG_ID]: { id: KONG_ID, name: 'King Kong', altitudeM: 0 },
};
/** A street with no monster of its own keeps the room's fire bird. */
export const DEFAULT_BOSS = PHOENIX_ID;

/**
 * The streets that raise a monster of their own, by bounding box.
 *
 * A room is handed a ROUTE and nothing else — no city name, no geocode — so the
 * box is the whole of a city's identity here. The boxes are the downtowns the
 * page's own city list offers; anywhere else on earth keeps the fire bird
 * rather than going without a foe.
 */
/** @type {Array<{ minLat: number, maxLat: number, minLon: number, maxLon: number, boss: string }>} */
export const BOSS_STREETS = JSON.parse(
  readFileSync(new URL('./boss-streets.json', import.meta.url), 'utf8'),
);

/** The monster a street raises: the city's own, or the fire bird. */
/** @param {Point[]} route */
export function bossOfRoute(route) {
  const head = Array.isArray(route) ? route[0] : null;
  if (!head || !Number.isFinite(head.lat) || !Number.isFinite(head.lon)) {
    return DEFAULT_BOSS;
  }
  const street = BOSS_STREETS.find(
    (box) =>
      head.lat >= box.minLat &&
      head.lat <= box.maxLat &&
      head.lon >= box.minLon &&
      head.lon <= box.maxLon,
  );
  return street ? street.boss : DEFAULT_BOSS;
}

/** The height the room reports for its foe: air for a bird, road for a kaiju. */
/** @param {keyof typeof BOSSES} kind */
export function bossAltitudeM(kind) {
  return BOSSES[kind]?.altitudeM ?? PHOENIX_ALT_M;
}

/**
 * Whether this street's foe fights from the AIR.
 *
 * The bird hunts (climb, circle, swoop, strike); a kaiju and an ape walk the
 * road they were raised on and keep the patrol-and-volley fight. One switch,
 * because the difference is a fact about the monster and not a tuning knob.
 */
/** @param {keyof typeof BOSSES} kind */
export function fliesOf(kind) {
  return bossAltitudeM(kind) > 0;
}
/**
 * How many input messages one socket may send before it is closed.
 *
 * The page sends an input every 33 ms — 30 a second — so this is four times the
 * real pace. It is deliberately generous: a reconnect burst, a laggy tab and a
 * second page in one profile all fit, and a script that tries to talk 500 times
 * a second does not. Fixing the number at all is the point; the room steps 20
 * times a second and must not spend its budget parsing a flood.
 */
export const INPUTS_PER_WINDOW = 120;
export const INPUT_WINDOW_MS = 1_000;

/** @param {number} degrees */
const deg = (degrees) => (degrees * Math.PI) / 180;
/** @param {number} degrees */
const norm360 = (degrees) => ((degrees % 360) + 360) % 360;

/** `fly`/`flying` is a plane; anything else, including nothing, is a car. */
/** @param {unknown} raw */
export function modeOf(raw) {
  const word = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return word === 'fly' || word === 'flying' ? 'fly' : 'drive';
}

/** The page's own rule: 18 characters, whitespace collapsed, never empty. */
/** @param {unknown} input */
export function cleanName(input) {
  const name = String(input ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 18);
  return name || 'Driver';
}

/**
 * @param {number} speed
 * @param {boolean} throttle
 * @param {boolean} brake
 * @param {number} dt
 * @param {number} ceiling
 */
export function integrateTo(speed, throttle, brake, dt, ceiling) {
  const delta = brake ? -42.0 : throttle ? 20.0 : -7.0;
  return Math.min(Math.max(speed + delta * dt, 0), ceiling);
}

/**
 * The nose attitude a held Up/Down trims to, in degrees.
 *
 * HOLD, not spring: a plane trimmed nose-up stays nose-up, which is what makes
 * a climb something a person aims rather than something a key does to them.
 * Releasing the key leaves the attitude where it is; the other key trims it back.
 */
/**
 * @param {number} pitch
 * @param {boolean} rise
 * @param {boolean} lower
 * @param {number} dt
 */
export function trimPitch(pitch, rise, lower, dt) {
  const rate = rise ? FLY_PITCH_RATE_DEG : lower ? -FLY_PITCH_RATE_DEG : 0;
  return Math.min(Math.max(pitch + rate * dt, -FLY_PITCH_DEG), FLY_PITCH_DEG);
}

/**
 * Altitude after one step of flying at a nose attitude.
 *
 * The climb rate is `sin(pitch) × airspeed`, which is what makes the nose the
 * instrument and the throttle the power: pointing up at walking pace lifts
 * almost nothing. The old version climbed at a flat 24 m/s whether the plane
 * was at 5 mph or 180, so the nose had nothing to say and elevation was a lift
 * button rather than an attitude.
 */
/**
 * @param {number} altitude
 * @param {number} pitch
 * @param {number} mps
 * @param {number} dt
 */
export function climbFromPitch(altitude, pitch, mps, dt) {
  const airSpeed = Math.max(Math.abs(mps), FLY_AIRSPEED_FLOOR_MPS);
  const rate = Math.sin((pitch * Math.PI) / 180) * airSpeed;
  return Math.min(Math.max(altitude + rate * dt, FLY_MIN_ALT_M), FLY_MAX_ALT_M);
}

/** Flat-earth metres between two points, on the room's own local frame. */
/**
 * @param {number} aLat
 * @param {number} aLon
 * @param {number} bLat
 * @param {number} bLon
 */
export function metresBetween(aLat, aLon, bLat, bLon) {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/**
 * The middle of a street's bounding box, which is the centre of its map.
 *
 * The box, not the first point: a street longer than the radius from its grid
 * would otherwise end outside its own map. Null for a route with no ground.
 */
/** @param {Point[]} route */
export function mapCentre(route) {
  if (!Array.isArray(route) || !route.length) {
    return null;
  }
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const point of route) {
    if (!Number.isFinite(point?.lat) || !Number.isFinite(point?.lon)) {
      continue;
    }
    minLat = Math.min(minLat, point.lat);
    maxLat = Math.max(maxLat, point.lat);
    minLon = Math.min(minLon, point.lon);
    maxLon = Math.max(maxLon, point.lon);
  }
  if (!Number.isFinite(minLat) || !Number.isFinite(minLon)) {
    return null;
  }
  return { lat: (minLat + maxLat) / 2, lon: (minLon + maxLon) / 2 };
}

/** The boundary as the page reads it: the centre and the radius in force. */
/** @param {Room} room */
export function mapRow(room) {
  return room.mapCentre
    ? { lat: room.mapCentre.lat, lon: room.mapCentre.lon, radiusM: room.mapRadiusM }
    : null;
}

/**
 * The closest point on the street to a pose, the segment it was found on and
 * how far away it is.
 *
 * Segment projection, not vertex distance: the nearest road to a car between
 * two samples is the tarmac under it, and a corridor measured to the samples
 * would scallop along a long straight.
 */
/**
 * @param {Point[]} route
 * @param {number} lat
 * @param {number} lon
 */
export function nearestOnRoute(route, lat, lon) {
  if (!Array.isArray(route) || route.length === 0) {
    return null;
  }
  if (route.length === 1) {
    const point = route[0];
    return {
      lat: point.lat,
      lon: point.lon,
      away: metresBetween(point.lat, point.lon, lat, lon),
      index: 0,
    };
  }
  let best = null;
  for (let index = 1; index < route.length; index += 1) {
    const from = route[index - 1];
    const to = route[index];
    if (!Number.isFinite(from?.lat) || !Number.isFinite(to?.lat)) {
      continue;
    }
    const cos = Math.max(0.01, Math.abs(Math.cos((from.lat * Math.PI) / 180)));
    const bx = (to.lon - from.lon) * 111_320 * cos;
    const by = (to.lat - from.lat) * 111_320;
    const px = (lon - from.lon) * 111_320 * cos;
    const py = (lat - from.lat) * 111_320;
    const length2 = bx * bx + by * by;
    const t = length2 <= 1e-9 ? 0 : Math.min(Math.max((px * bx + py * by) / length2, 0), 1);
    const atLat = from.lat + (to.lat - from.lat) * t;
    const atLon = from.lon + (to.lon - from.lon) * t;
    const away = Math.hypot(px - bx * t, py - by * t);
    if (!best || away < best.away) {
      best = { lat: atLat, lon: atLon, away, index };
    }
  }
  return best;
}

/** How far a pose is from the street, in metres: the corridor's own distance. */
/**
 * @param {Point[]} route
 * @param {number} lat
 * @param {number} lon
 */
export function routeAwayM(route, lat, lon) {
  return nearestOnRoute(route, lat, lon)?.away ?? Infinity;
}

/**
 * The same pose, pulled back to the corridor's edge if it went past it.
 *
 * Radial projection from the nearest road point, so the tangential part of a
 * step survives: a car at the edge slides along it and keeps the nose it can
 * steer back in with. At the ends of the street the nearest point is an
 * endpoint, and the corridor closes as a half-disc.
 */
/**
 * @param {Point[]} route
 * @param {number} lat
 * @param {number} lon
 * @param {number} [radiusM]
 */
export function clampToRoute(route, lat, lon, radiusM = MAP_RADIUS_M) {
  const near = nearestOnRoute(route, lat, lon);
  if (!near || near.away <= radiusM) {
    return { lat, lon };
  }
  const cos = Math.max(0.01, Math.abs(Math.cos((near.lat * Math.PI) / 180)));
  const north = (lat - near.lat) * 111_320;
  const east = (lon - near.lon) * 111_320 * cos;
  const away = Math.hypot(north, east) || 1;
  const scale = radiusM / away;
  return {
    lat: near.lat + (north * scale) / 111_320,
    lon: near.lon + (east * scale) / (111_320 * cos),
  };
}

/**
 * Change a live room's map size.
 *
 * A radius is a rule, not a preference: the room clamps it, moves every car the
 * new corridor no longer contains into its shoulder (where the countdown takes
 * over), and clears a countdown the new size made unnecessary. The snapshot
 * carries the new size on its next tick, so a page's ring follows at once.
 */
/** How long a host may take back the resize they just made. */
export const MAP_UNDO_MS = 10_000;

/**
 * Put every car inside a radius: the shared half of resizing and undoing.
 *
 * A dead car is left to respawn; a car past the shoulder is pulled into it, and
 * its countdown is cleared when the new size made its excursion moot. `moved`
 * collects where each car came from, so an undo can put the pushed-in ones
 * back (see `undoMapRadius`).
 */
/**
 * @param {Room} room
 * @param {number} radiusM
 * @param {Array<{ id: string, lat: number, lon: number }> | null} [moved]
 */
function applyMapRadius(room, radiusM, moved = null) {
  room.mapRadiusM = radiusM;
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null) {
      continue;
    }
    if (room.route.length < 2) {
      live.outsideSinceMs = null;
      delete live.player.edgeMs;
      continue;
    }
    const beforeLat = live.player.lat;
    const beforeLon = live.player.lon;
    const edge = clampToRoute(room.route, beforeLat, beforeLon, radiusM + MAP_MARGIN_M);
    live.player.lat = edge.lat;
    live.player.lon = edge.lon;
    if (moved && (edge.lat !== beforeLat || edge.lon !== beforeLon)) {
      moved.push({ id: live.player.id, lat: beforeLat, lon: beforeLon });
    }
    if (routeAwayM(room.route, edge.lat, edge.lon) <= radiusM + 0.5) {
      live.outsideSinceMs = null;
      delete live.player.edgeMs;
    }
  }
}

/**
 * @param {Room} room
 * @param {number} radiusMiles
 * @param {string | null} [byId]
 * @param {number} [nowMs]
 */
export function setMapRadius(room, radiusMiles, byId = null, nowMs = Date.now()) {
  if (byId !== null) {
    if (!room.ownerId) {
      // A room restored without an owner adopts the first person who asks; a
      // seated room always has one (see `enter`).
      room.ownerId = byId;
    } else if (room.ownerId !== byId) {
      return false;
    }
  }
  const miles = Number(radiusMiles);
  if (!Number.isFinite(miles) || miles <= 0) {
    return false;
  }
  // One change per round: a corridor that moves under a car mid-corner is a
  // wreck nobody steered into. A new round opens the next change.
  const round = room.match?.round ?? 0;
  if (room.mapResizedRound === round) {
    return false;
  }
  const previousM = room.mapRadiusM ?? MAP_RADIUS_M;
  const radiusM = mapRadiusFromMiles(miles, previousM);
  /** @type {Array<{ id: string, lat: number, lon: number }>} */
  const moved = [];
  applyMapRadius(room, radiusM, moved);
  room.mapResizedRound = round;
  if (byId !== null) {
    room.mapUndo = { byId, atMs: nowMs, radiusM: previousM, round, moved, shrunkM: radiusM };
  }
  return true;
}

/**
 * Take back this round's resize, within `MAP_UNDO_MS`.
 *
 * The undo restores the old size, but the round stays spent: a host gets one
 * answer to "how big is this round", even if the answer is their first pick.
 */
/**
 * @param {Room} room
 * @param {string} byId
 * @param {number} [nowMs]
 */
export function undoMapRadius(room, byId, nowMs = Date.now()) {
  const undo = room.mapUndo;
  if (!undo || undo.byId !== byId) {
    return false;
  }
  if ((room.match?.round ?? 0) !== undo.round) {
    return false;
  }
  if (nowMs - undo.atMs > MAP_UNDO_MS) {
    return false;
  }
  applyMapRadius(room, undo.radiusM);
  // Put back only the cars the shrink pushed in and that are still sitting in
  // its shoulder: one that has driven back inside the smaller map has already
  // answered the question, and yanking it back would be a teleport.
  for (const pos of undo.moved ?? []) {
    const live = room.players.get(pos.id);
    if (!live || live.deadAtMs !== null) {
      continue;
    }
    const away = routeAwayM(room.route, live.player.lat, live.player.lon);
    if (away < undo.shrunkM - 10) {
      continue;
    }
    live.player.lat = pos.lat;
    live.player.lon = pos.lon;
    live.outsideSinceMs = null;
    delete live.player.edgeMs;
  }
  if (room.match) {
    room.match.mapFix = {
      id: byId,
      name: room.players.get(byId)?.player.name ?? 'Host',
      radiusM: undo.radiusM,
      // The undo is the same person as the resize today, but a credit that
      // names both is the honest record if a handover ever allowed otherwise.
      resizedBy: {
        id: undo.byId,
        name: room.players.get(undo.byId)?.player.name ?? 'Host',
      },
    };
  }
  room.mapUndo = null;
  return true;
}

/**
 * @param {number} steer
 * @param {number} target
 * @param {number} dt
 */
export function steerToward(steer, target, dt) {
  const start = Math.min(Math.max(steer, -1), 1);
  const want = Math.min(Math.max(target, -1), 1);
  const centring = want === 0 || (start !== 0 && Math.sign(start) !== Math.sign(want));
  const rate = centring ? STEER_RETURN_PER_SEC : STEER_RATE_PER_SEC;
  const delta = want - start;
  const step = rate * dt;
  if (Math.abs(delta) <= step) {
    return want;
  }
  return start + Math.sign(delta) * step;
}

/** @param {number} mps */
export function yawShare(mps) {
  const speed = Math.abs(mps);
  const rolling = Math.min(Math.max(speed / YAW_FLOOR_MPS, 0), 1);
  return rolling / (1 + speed / YAW_HALF_MPS);
}

/** @param {number} mps */
export function slipShare(mps) {
  const speed = Math.abs(mps);
  return Math.min(Math.max((speed - SLIP_FROM_MPS) / (SLIP_FULL_MPS - SLIP_FROM_MPS), 0), 1);
}

/**
 * @param {number} steer
 * @param {number} mps
 */
export function slipDeg(steer, mps) {
  const sign = mps < 0 ? -1 : 1;
  return Math.min(Math.max(steer, -1), 1) * SLIP_DEG * slipShare(mps) * sign;
}

/** Metres along a bearing, using the same flat-earth local frame as the shell. */
/**
 * @param {number} lat
 * @param {number} lon
 * @param {number} metres
 * @param {number} bearing
 */
export function offset(lat, lon, metres, bearing) {
  const angle = deg(bearing);
  const north = metres * Math.cos(angle);
  const east = metres * Math.sin(angle);
  const cos = Math.max(Math.abs(Math.cos(deg(lat))), 0.01);
  return [lat + north / 111_320, lon + east / (111_320 * cos)];
}

/**
 * @param {number} aLat
 * @param {number} aLon
 * @param {number} bLat
 * @param {number} bLon
 */
export function distanceM(aLat, aLon, bLat, bLon) {
  const dLat = deg(bLat - aLat);
  const dLon = deg(bLon - aLon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(deg(aLat)) * Math.cos(deg(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.min(Math.sqrt(a), 1));
}

/**
 * @param {number} lat
 * @param {number} lon
 * @param {number} targetLat
 * @param {number} targetLon
 */
export function bearingTo(lat, lon, targetLat, targetLon) {
  const fromLat = deg(lat);
  const toLat = deg(targetLat);
  const dLon = deg(targetLon - lon);
  const east = Math.sin(dLon) * Math.cos(toLat);
  const north = Math.cos(fromLat) * Math.sin(toLat) - Math.sin(fromLat) * Math.cos(toLat) * Math.cos(dLon);
  return norm360((Math.atan2(east, north) * 180) / Math.PI);
}

/**
 * @param {Point | null | undefined} first
 * @param {Point | null | undefined} next
 */
export function routeBearing(first, next) {
  return first && next ? bearingTo(first.lat, first.lon, next.lat, next.lon) : 0;
}

/**
 * @param {number} a
 * @param {number} b
 */
export function angleDelta(a, b) {
  return Math.abs(((b - a + 540) % 360) - 180);
}

/** The page's own route filter: finite, on the earth, at most 400 points. */
/**
 * @param {unknown} route
 * @returns {Point[]}
 */
export function validRoute(route) {
  if (!Array.isArray(route)) {
    return [];
  }
  return route
    .filter(
      (point) =>
        point &&
        Number.isFinite(point.lat) &&
        Number.isFinite(point.lon) &&
        Math.abs(point.lat) <= 85 &&
        Math.abs(point.lon) <= 180,
    )
    .slice(0, 400)
    .map((point) => ({ lat: point.lat, lon: point.lon }));
}

/** Five checkpoints along the route, the last being its end. */
/** @param {Point[]} route */
export function checkpointIndices(route) {
  const last = Math.max(route.length - 1, 0);
  const step = Math.ceil(route.length / 5);
  /** @type {number[]} */
  const out = [];
  for (let part = 1; part <= 4; part += 1) {
    const index = Math.min(part * step, last);
    if (index > 0) {
      out.push(index);
    }
  }
  out.push(last);
  return out.filter((index, at) => at === 0 || index !== out[at - 1]);
}

/** A round's length, in ticks, clamped to a minute and an hour; junk is five. */
/** @param {unknown} value */
function matchTicksOf(value) {
  const ticks = Math.round(Number(value));
  if (!Number.isFinite(ticks) || ticks <= 0) {
    return MATCH_TICKS;
  }
  return Math.min(Math.round((60 * 60_000) / TICK_MS), Math.max(Math.round(60_000 / TICK_MS), ticks));
}

/**
 * @param {{
 *   botLevel?: unknown,
 *   bots?: boolean,
 *   radiusMiles?: number,
 *   matchTicks?: number,
 * }} [options]
 */
export function createRoom({
  botLevel = BOT_DEFAULT_LEVEL,
  bots = false,
  radiusMiles = 5,
  matchTicks = MATCH_TICKS,
} = {}) {
  return {
    tick: 0,
    /** How long a round lasts here: five minutes unless the host asked for less. */
    matchTicks: matchTicksOf(matchTicks),
    route: [],
    /** The middle of the map, or null before a street has one. */
    mapCentre: null,
    /** The boundary in force for this street, in metres. */
    mapRadiusM: mapRadiusFromMiles(radiusMiles),
    /** The first human seated: the only player who may resize the map. */
    ownerId: null,
    /** The owner the last broadcast already named, so a tick need not repeat it. */
    hostSent: null,
    /** The round in which the map last changed; a host gets one per round. */
    mapResizedRound: -1,
    /** The change a host may take back: who, when, and the size before it. */
    mapUndo: null,
    /** The undo window the last broadcast already named. */
    undoSent: null,
    nextId: 0,
    nextShot: 0,
    nextPolice: 0,
    players: new Map(),
    /** Whether this room seats opponents at all (a bare room is a test's room). */
    botsEnabled: Boolean(bots),
    /** The opponents' difficulty, read when one is seated (see `setBotLevel`). */
    botLevel: botLevelOf(botLevel),
    shots: [],
    splats: [],
    /** The room's cruisers: see `POLICE_SHOOTER`. */
    police: [],
    /**
     * The match clock. `idle` is a room with no street, `ended` is the break
     * where the winner is on the board, and `awaiting-map` is a room whose
     * street has been cleared and is waiting for the next one.
     */
    match: {
      round: 0,
      state: 'idle',
      startedAtTick: 0,
      endsAtTick: 0,
      endedAtTick: 0,
      winner: null,
      /** The host who took a resize back this round, for the standings. */
      mapFix: null,
      /** The same credit frozen at the bell, so the break cannot rewrite it. */
      finalMapFix: null,
    },
    /** Which monster this street raises (see `bossOfRoute`). */
    boss: DEFAULT_BOSS,
    /** The lake's own antagonist, inactive until a street comes near her. */
    arizona: arizonaState(),
    /** The foe's own state. `ashes` is the resting state, not a death. */
    phoenix: {
      state: 'ashes',
      atTick: 0,
      health: PHOENIX_MAX_HEALTH,
      lat: 0,
      lon: 0,
      bearing: 0,
      waypoint: 0,
      lastVolleyTick: 0,
      /** Metres above the street: a walker is 0, the bird climbs and dives. */
      altitude: 0,
      /** 'climb' | 'hunt' | 'dive' | 'strike'; a walker is always 'walk'. */
      phase: 'walk',
      phaseTick: 0,
      phaseUntil: 0,
      targetId: null,
      huntAlt: PHOENIX_HUNT_ALT_M,
      strikeAlt: PHOENIX_STRIKE_ALT_M,
      /** Which shoulder it circles a victim over: 1 or -1. */
      orbit: 1,
      diveOffsetM: 0,
      /** Where its wings are actually taking it, as against where it looks. */
      travel: 0,
      /** Metres a second it is climbing: the vertical half of its velocity. */
      climbMps: 0,
      /** The pass's own random stream: see `nextRandom`. */
      seed: 0,
      /** The driver whose ball last reached it, for the assistant's credit. */
      lastHitBy: null,
    },
  };
}

/**
 * @param {string} id
 * @param {string} name
 * @param {number} lat
 * @param {number} lon
 * @param {number} bearing
 * @param {string} mode
 */
function playerRecord(id, name, lat, lon, bearing, mode) {
  return {
    id,
    name,
    lat,
    lon,
    bearing,
    speedMph: 0,
    mode,
    altitude: mode === 'fly' ? FLY_START_ALT_M : 0,
    /** Nose attitude, degrees: a car has none, a flier trims it. */
    pitch: 0,
    /** Bank, degrees, positive right: published so every page draws the turn. */
    roll: 0,
    health: 100,
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
  };
}

function defaultInput() {
  return {
    throttle: false,
    brake: false,
    steering: 0,
    fire: false,
    rise: false,
    lower: false,
    seq: 0,
    /** The page's building veto: see `stepRoom`. */
    wall: false,
    /** The bearing the page asks its turret for, or null to leave it alone. */
    aim: null,
    /** Whether the turret's own radar may pick and fire at contacts. */
    auto: false,
    /**
     * The kicker: a PRESS launches the car while it is rolling. Held, it must
     * not relaunch the instant the car lands (see `stepHop`).
     */
    jump: false,
    /**
     * Which contact the radar takes first: the nearest one, or the street's foe.
     *
     * A driver fighting the phoenix does not want the barrel swinging at a car
     * that drifted past; a driver racing does not want it pointed at the sky.
     */
    prefer: 'near',
  };
}

/**
 * The room's best score, or null when nobody put a point on the board.
 *
 * Ties go to the most laps and then to whoever the room seated first: a winner
 * that changed between two reads of the same tick would be a winner nobody can
 * quote. A disconnected car in its grace window still holds its score — it
 * earned it before the socket dropped.
 */
/** @param {Room} room */
export function winnerOf(room) {
  let best = null;
  for (const live of room.players.values()) {
    if (
      !best ||
      live.player.score > best.score ||
      (live.player.score === best.score && live.player.lap > best.lap)
    ) {
      best = { name: live.player.name, score: live.player.score, lap: live.player.lap };
    }
  }
  return best && best.score > 0 ? best : null;
}

/** The bird goes back to the ashes, whether or not it was aloft. */
/** @param {Room} room */
function restPhoenix(room) {
  const phoenix = room.phoenix;
  if (!phoenix) {
    return;
  }
  phoenix.state = 'ashes';
  phoenix.atTick = room.tick;
  phoenix.health = PHOENIX_MAX_HEALTH;
  phoenix.lastVolleyTick = room.tick;
  phoenix.waypoint = 0;
  phoenix.altitude = 0;
  phoenix.phase = 'walk';
  phoenix.phaseTick = room.tick;
  phoenix.phaseUntil = room.tick;
  phoenix.targetId = null;
  phoenix.diveOffsetM = 0;
  phoenix.travel = 0;
  phoenix.climbMps = 0;
}

/**
 * A new round on the room's street: scores back to zero, every car on the grid.
 *
 * The route has to exist already — `provideRoute` and `enter` are what hand one
 * over — and the score reset is why the HUB writes a session report when a
 * round ends (see `RoomHub.tick`): points earned in a round are not allowed to
 * vanish from the leaderboard just because the board cleared for the next one.
 */
/** @param {Room} room */
export function startMatch(room) {
  const match = room.match;
  const [start, next] = room.route;
  if (!match || !start || !next) {
    return null;
  }
  match.round += 1;
  match.state = 'live';
  match.startedAtTick = room.tick;
  match.endsAtTick = room.tick + (room.matchTicks || MATCH_TICKS);
  match.endedAtTick = 0;
  match.winner = null;
  match.mapFix = null;
  match.finalMapFix = null;
  match.finalMapRadiusM = 0;
  room.shots = [];
  room.splats = [];
  restPhoenix(room);
  for (const live of room.players.values()) {
    live.player.score = 0;
    live.player.lap = 0;
    live.player.checkpoint = 0;
    live.player.health = 100;
    live.player.speedMph = 0;
    live.player.pitch = 0;
    live.player.roll = 0;
    live.player.altitude = modeOf(live.player.mode) === 'fly' ? FLY_START_ALT_M : 0;
    live.player.lat = start.lat;
    live.player.lon = start.lon;
    live.player.bearing = routeBearing(start, next);
    live.turret = live.player.bearing;
    live.lock = null;
    live.steer = 0;
    // A bot asked for its turret when it was seated; a person has not asked yet.
    live.aimed = Boolean(live.bot);
    live.autoFire = false;
    live.deadAtMs = null;
    live.seatedTick = room.tick;
  }
  // Bots start BEHIND the grid rather than on it: a field stacked on the
  // human's bonnet is three cars nobody can tell apart for the first second.
  let botSeat = 0;
  for (const live of room.players.values()) {
    if (!live.bot) {
      continue;
    }
    const [botLat, botLon] = offset(
      start.lat,
      start.lon,
      BOT_POST_BEHIND_M + botSeat * BOT_POST_GAP_M,
      routeBearing(start, next) + 180,
    );
    live.player.lat = botLat;
    live.player.lon = botLon;
    live.bot.waypoint = 0;
    live.bot.nextFireTick = 0;
    live.bot.stuckTicks = 0;
    botSeat += 1;
  }
  return match;
}

/**
 * Hand the room a street, when it has none: this is the map rotation.
 *
 * A room with a street refuses (the room already played that round), so the
 * first route offered after a rotation is the map. A page offers a street from
 * its own saved list (`nextRoomStreet` in the page's multiplayer service), so
 * consecutive rounds are not the same road; a page with nothing else offers the
 * street on screen, which keeps a room playing when nobody new arrives. A
 * newcomer's corner wins only if they get there first.
 */
/**
 * @param {Room} room
 * @param {unknown} route
 * @param {{ radiusMiles?: unknown }} [options]
 */
export function provideRoute(room, route, { radiusMiles = null } = {}) {
  if (room.route.length >= 2) {
    return false;
  }
  const clean = validRoute(route);
  if (clean.length < 2) {
    return false;
  }
  room.route = clean;
  room.mapCentre = mapCentre(clean);
  // A street may bring its own map size; the room clamps whatever it is told.
  if (Number.isFinite(Number(radiusMiles))) {
    room.mapRadiusM = mapRadiusFromMiles(radiusMiles);
  }
  room.boss = bossOfRoute(clean);
  room.arizona = arizonaForRoute(clean);
  postPolice(room);
  startMatch(room);
  return true;
}

/**
 * The round as the page reads it: which round, how long is left, who won.
 *
 * `remainingMs` is derived from the tick, so it is the room's answer and not a
 * page's countdown: two tabs in the same round read the same number, and a tab
 * that was asleep for a minute comes back to the right clock.
 */
/** @param {Room} room */
export function matchRow(room) {
  const match = room.match;
  if (!match || !match.round) {
    return null;
  }
  /**
   * @type {{
   *   round: number,
   *   state: string,
   *   remainingMs: number,
   *   matchMs?: number,
   *   winner: any,
   *   mapFix?: any,
   *   mapRadiusM?: number,
   * }}
   */
  const row = {
    round: match.round,
    state: match.state,
    remainingMs:
      match.state === 'live' ? Math.max(0, (match.endsAtTick - room.tick) * TICK_MS) : 0,
    winner: match.winner ? { ...match.winner } : null,
  };
  // Who corrected the map this round, if anyone did. Omitted when null: the
  // tick budget is measured to the byte, and most rounds have no correction.
  // Live rounds name the current fix; ended ones name the bell's, so a break
  // undo cannot rewrite a result already on the board.
  const fix = match.state === 'live' ? match.mapFix : match.finalMapFix;
  if (fix) {
    row.mapFix = { ...fix };
  }
  if (match.state !== 'live') {
    row.mapRadiusM = match.finalMapRadiusM || room.mapRadiusM;
  }
  // A shortened round says so; the default five minutes is omitted, because a
  // number every room shares must not ride on every 50 ms tick.
  if ((room.matchTicks || MATCH_TICKS) !== MATCH_TICKS) {
    row.matchMs = (room.matchTicks || MATCH_TICKS) * TICK_MS;
  }
  return row;
}

/**
 * The round's own clock: end it, name the winner, then clear the street.
 *
 * One street at a time is the host's rule, and this is where it is enforced: a
 * round's map is dropped once the winner has been on the board for the break,
 * and the room then waits for a route (`provideRoute`). Cars are left where they
 * stand during the wait — a page still draws the street it has, and yanking
 * every car to 0,0 to make a point would fly the whole room to the Gulf of
 * Guinea for a few seconds.
 */
/** @param {Room} room */
export function stepMatch(room) {
  const match = room.match;
  if (!match) {
    return;
  }
  if (match.state === 'live' && humanCount(room) === 0) {
    // An empty room's clock is not a match: no one is being timed, and the
    // street it keeps is handed to the next joiner.
    match.state = 'idle';
    return;
  }
  if (match.state === 'live' && room.tick >= match.endsAtTick) {
    match.state = 'ended';
    match.endedAtTick = room.tick;
    match.winner = winnerOf(room);
    // The size and the fixer at the bell, not whatever the break does after it.
    match.finalMapRadiusM = room.mapRadiusM;
    match.finalMapFix = match.mapFix ? { ...match.mapFix } : null;
    return;
  }
  if (match.state === 'ended' && room.tick - match.endedAtTick >= MATCH_BREAK_TICKS) {
    match.state = 'awaiting-map';
    room.route = [];
    room.mapCentre = null;
    room.shots = [];
    room.splats = [];
    restPhoenix(room);
    // Her guns belong to the street: with the street gone, the lake is quiet.
    room.arizona = arizonaState();
  }
}

/** The longest-seated human, or null when no person is in the room. */
/** @param {Room} room */
function humanOwner(room) {
  for (const [id, live] of room.players) {
    if (!live.bot) {
      return id;
    }
  }
  return null;
}

/**
 * Add a player (or resume one by token). Null when the room is full.
 *
 * A resumed token keeps the id, the score and the position, which is what makes
 * a reload a reconnect rather than a new car.
 *
 * `key` is the host-issued identity from `identity.mjs`, if the request had one.
 * It rides on the LIVE record and never on the player: the player is broadcast
 * every 50 ms and a bearer identity has no business in a snapshot.
 */
/**
 * @param {Room} room
 * @param {any} join
 * @param {number} nowMs
 * @param {string | null} [key]
 */
export function enter(room, join, nowMs, key = null) {
  const token = typeof join?.resumeToken === 'string' ? join.resumeToken : null;
  if (token) {
    for (const [id, live] of room.players) {
      if (live.resumeToken === token) {
        live.player.connected = true;
        // A resume opens a new segment of the SAME session: the time since the
        // socket dropped was already closed off in `leave`, and a reload is not
        // a second visit.
        live.connectedSinceMs = nowMs;
        if (key) {
          live.key = live.key ?? key;
        }
        live.lastSeenMs = nowMs;
        if (!room.ownerId) {
          room.ownerId = id;
        }
        return { id, resumeToken: token };
      }
    }
  }
  // Bots are room furniture, not people: a street of 24 drivers must not lose
  // a seat because three of them are occupied by the room's own opponents.
  if (humanCount(room) >= MAX_PLAYERS) {
    return null;
  }
  room.nextId += 1;
  const id = `p${room.nextId}`;
  const name = cleanName(join?.name);
  const mode = modeOf(join?.mode);
  const incoming = validRoute(join?.route);
  const start = room.route[0] ?? incoming[0];
  if (!room.route.length && incoming.length >= 2) {
    room.route = incoming;
    room.mapCentre = mapCentre(incoming);
    if (Number.isFinite(Number(join?.radiusMiles))) {
      room.mapRadiusM = mapRadiusFromMiles(join.radiusMiles);
    }
    room.boss = bossOfRoute(incoming);
    room.arizona = arizonaForRoute(incoming);
    postPolice(room);
  } else if (room.route.length >= 2 && !(room.police ?? []).length) {
    // A room restored with a street but no cruisers (an older state, or one
    // just handed a route) posts them before the joiner's first snapshot.
    postPolice(room);
  }
  const resumeToken = `${room.nextId.toString(16)}-${randomBytes(8).toString('hex')}`;
  const player = playerRecord(
    id,
    name,
    start ? start.lat : 0,
    start ? start.lon : 0,
    routeBearing(room.route[0], room.route[1]),
    mode,
  );
  room.players.set(id, {
    player,
    resumeToken,
    key: key ?? null,
    input: defaultInput(),
    steer: 0,
    lastSeenMs: nowMs,
    lastShot: null,
    deadAtMs: null,
    /** The tick this car was seated, for the spawn shield (see `SPAWN_SHIELD_TICKS`). */
    seatedTick: room.tick,
    /** Whether the turret has ever been asked to point anywhere but the nose. */
    aimed: false,
    /** The barrel's own bearing, degrees: it turns on its own (`stepTurret`). */
    turret: player.bearing,
    /** The id the radar is holding, or null. */
    lock: null,
    /** The preference the lock was taken under (see `stepTurret`). */
    lockPrefer: 'near',
    /** Whether the radar has a contact it can hit, this tick. */
    autoFire: false,
    /** The car's vertical speed while it is over the road, m/s. */
    hopMps: 0,
    /** Whether `jump` was down last tick, so the kicker is a press. */
    jumpHeld: false,
    // The session, in the room's own numbers: when this segment of play opened,
    // how long it has run, what it fired and what it hit. `reported` is the
    // checkpoint a delta is measured from (see `pendingSession`).
    connectedSinceMs: nowMs,
    playedMs: 0,
    hits: 0,
    wrecks: 0,
    /** Kills on the room's foe, kept apart from car wrecks: it is co-op work. */
    foeWrecks: 0,
    shots: 0,
    reported: null,
  });
  // The first human through the door owns the map's size; later joiners drive
  // it but cannot reshape it. A bot is never the owner.
  if (!room.ownerId) {
    room.ownerId = id;
  }
  // A car on a street with no round running starts one. The clock belongs to
  // the ROOM, not to whoever arrived: the second player of an evening lands in
  // a round already under way and its remaining minutes.
  // A room restored with a street but no boundary (an older state) gets one
  // before the joiner's first snapshot.
  if (room.route.length >= 2 && !room.mapCentre) {
    room.mapCentre = mapCentre(room.route);
  }
  // The field follows the people: a second driver takes a bot's seat at once,
  // rather than waiting for a tick to notice. `syncBots` is idempotent.
  syncBots(room, nowMs);
  if (room.match?.state !== 'live' && room.match?.state !== 'ended') {
    startMatch(room);
  }
  return { id, resumeToken };
}

/**
 * Move a player's accumulated time up to `nowMs`.
 *
 * Called every tick and again when a socket says goodbye, so the number a report
 * carries is right whether the player left cleanly, was evicted fifteen seconds
 * later, or was still driving when the process stopped. A player who is not
 * connected has already been closed off, and adds nothing.
 */
/**
 * @param {any} live
 * @param {number} nowMs
 */
export function accruePlay(live, nowMs) {
  if (!live || live.connectedSinceMs === null || live.connectedSinceMs === undefined) {
    return;
  }
  live.playedMs = (live.playedMs ?? 0) + Math.max(0, nowMs - live.connectedSinceMs);
  live.connectedSinceMs = nowMs;
}

/**
 * A player's session as it stands, in the shape `stats.mjs` stores.
 *
 * Cumulative, not a delta: the score and the lap count are the room's own, and
 * time is everything accrued since the car was seated.
 */
/**
 * @param {any} live
 * @param {Room | null} [room]
 */
export function sessionOf(live, room = null) {
  const match = room?.match;
  const fix = match ? (match.state === 'live' ? match.mapFix : match.finalMapFix) : null;
  return {
    key: live?.key ?? null,
    name: live?.player?.name ?? 'Driver',
    playedMs: Math.round(live?.playedMs ?? 0),
    points: live?.player?.score ?? 0,
    laps: live?.player?.lap ?? 0,
    hits: live?.hits ?? 0,
    wrecks: live?.wrecks ?? 0,
    foeWrecks: live?.foeWrecks ?? 0,
    shots: live?.shots ?? 0,
    // The room context a session was driven in, for the report's own record.
    mapRadiusM: match?.finalMapRadiusM || room?.mapRadiusM || 0,
    mapFix: fix ? { ...fix } : null,
  };
}

/**
 * What has happened since the last report, which is what gets ADDED to a row.
 *
 * Every field here is monotonic in a session (a score never falls, four laps do
 * not become three), so the difference is safe to add and safe to send twice
 * with a zero in it. `sessions` is paid once, on the first report.
 */
/**
 * @param {any} live
 * @param {any} [now]
 */
export function pendingSession(live, now = sessionOf(live)) {
  const was = live?.reported ?? null;
  /**
   * @param {'playedMs' | 'points' | 'laps' | 'hits' | 'wrecks' | 'foeWrecks' | 'shots'} field
   */
  const since = (field) => Math.max(0, now[field] - (was ? was[field] : 0));
  return {
    key: now.key,
    name: now.name,
    playedMs: since('playedMs'),
    points: since('points'),
    laps: since('laps'),
    hits: since('hits'),
    wrecks: since('wrecks'),
    foeWrecks: since('foeWrecks'),
    shots: since('shots'),
    sessions: was ? 0 : 1,
    // Cumulative, so a row's best room is the room's own high score and not a
    // sum of the points earned across the evening.
    score: now.points,
    // Last-write-wins context, not a delta: the row keeps the most recent round.
    mapRadiusM: now.mapRadiusM ?? 0,
    mapFix: now.mapFix ?? null,
  };
}

/**
 * A store, or a lazy provider for one.
 *
 * A provider may expose `closeIfOpen()` so a consumer can close a store that
 * was really opened without opening an untouched one just to close it.
 *
 * @typedef {object} StatsStoreLike
 * @property {(session: object) => unknown} record
 * @property {() => unknown} [close]
 */
/** @typedef {(() => (StatsStoreLike | null)) & { closeIfOpen?: () => void }} StatsProvider */
/** @typedef {StatsStoreLike | StatsProvider} StatsSource */

/** Resolve the source, opening a lazy one; null when there is nowhere to write. */
/**
 * @param {StatsSource | null | undefined} source
 * @returns {StatsStoreLike | null}
 */
function resolveStats(source) {
  return typeof source === 'function' ? (source() ?? null) : (source ?? null);
}

/** Close an opened store; a lazy provider is asked to close only if it is open. */
/** @param {StatsSource | null | undefined} source */
function closeStatsSource(source) {
  if (!source) {
    return;
  }
  if (typeof source === 'function') {
    source.closeIfOpen?.();
    return;
  }
  source.close?.();
}

/** An input packet wins only when its sequence is not older than the stored one. */
/**
 * @param {Room} room
 * @param {string} id
 * @param {any} message
 * @param {number} nowMs
 */
export function applyInput(room, id, message, nowMs) {
  const live = room.players.get(id);
  if (!live || !message || message.kind !== 'input') {
    return;
  }
  const seq = Number(message.seq);
  if (!Number.isFinite(seq) || seq < live.input.seq) {
    return;
  }
  const aim =
    typeof message.aim === 'number' && Number.isFinite(message.aim)
      ? norm360(message.aim)
      : null;
  const auto = Boolean(message.auto);
  const prefer = message.prefer === 'foe' ? 'foe' : 'near';
  live.input = {
    throttle: Boolean(message.throttle),
    brake: Boolean(message.brake),
    steering: Number.isFinite(Number(message.steering))
      ? Math.min(Math.max(Number(message.steering), -1), 1)
      : 0,
    fire: Boolean(message.fire),
    rise: Boolean(message.rise),
    lower: Boolean(message.lower),
    seq,
    // The page is the only half that can see a building. This is its veto, and
    // all it can do is REFUSE a step: a page still cannot move a car.
    wall: Boolean(message.wall),
    aim,
    auto,
    prefer,
    jump: Boolean(message.jump),
  };
  // The first aim (or the first auto) is what frees the barrel from the nose.
  // A car that never asks keeps the old forward gun, which is what every page
  // built before the turret sends.
  live.aimed = live.aimed || auto || aim !== null;
  live.lastSeenMs = nowMs;
}

/** A disconnect is not a removal: the player is kept for the grace window so a
 *  reload can resume the same car. The clock stops here — sitting in the grace
 *  window is not playing. */
/**
 * @param {Room} room
 * @param {string} id
 * @param {number} nowMs
 */
export function leave(room, id, nowMs) {
  const live = room.players.get(id);
  if (!live) {
    return;
  }
  accruePlay(live, nowMs);
  live.connectedSinceMs = null;
  live.player.connected = false;
  live.lastSeenMs = nowMs;
}

/**
 * @param {number} fromLat
 * @param {number} fromLon
 * @param {number} toLat
 * @param {number} toLon
 * @param {number} lat
 * @param {number} lon
 */
function segmentDistanceM(fromLat, fromLon, toLat, toLon, lat, lon) {
  const cos = Math.max(Math.abs(Math.cos(deg(fromLat))), 0.01);
  const bx = (toLon - fromLon) * 111_320 * cos;
  const by = (toLat - fromLat) * 111_320;
  const px = (lon - fromLon) * 111_320 * cos;
  const py = (lat - fromLat) * 111_320;
  const length2 = bx * bx + by * by;
  const t = length2 <= 1e-9 ? 0 : Math.min(Math.max((px * bx + py * by) / length2, 0), 1);
  return Math.hypot(px - bx * t, py - by * t);
}

/** When a ball meets a constant-velocity target, or null. */
/**
 * @param {number} dx
 * @param {number} dy
 * @param {number} vx
 * @param {number} vy
 * @param {number} speed
 */
export function interceptSeconds(dx, dy, vx, vy, speed) {
  const a = vx * vx + vy * vy - speed * speed;
  const b = 2 * (dx * vx + dy * vy);
  const c = dx * dx + dy * dy;
  /** @param {number} t */
  const usable = (t) => (Number.isFinite(t) && t > 0 && t <= SHOT_LIFETIME_S ? t : null);
  if (Math.abs(a) < 1e-6) {
    return Math.abs(b) < 1e-9 ? null : usable(-c / b);
  }
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) {
    return null;
  }
  const root = Math.sqrt(discriminant);
  const candidates = [(-b - root) / (2 * a), (-b + root) / (2 * a)]
    .map(usable)
    .filter((value) => value !== null);
  return candidates.length ? Math.min(...candidates) : null;
}

/**
 * The launch elevation that carries a ball through a point `metres` away and
 * `riseM` above the muzzle, or null when no arc can reach it.
 *
 * The room fired every ball on a fixed `SHOT_PITCH_DEG` — a 3° lob from 1.15 m
 * that never climbs above ~1.7 m. That is fine down an empty street and wrong
 * for anything above a car's roof: the Phoenix seven metres up could only ever
 * be hit because the boss test is horizontal, so the scoreboard paid for paint
 * that visibly flew UNDER the bird. Aiming the arc at the target is what makes
 * the picture and the points agree.
 *
 * The flatter of the two solutions is the direct shot — the steeper one is a
 * mortar, which reads as a lob the page cannot draw honestly — and anything the
 * ball cannot reach at this speed answers null so the caller keeps its lob.
 */
/**
 * @param {number} metres
 * @param {number} riseM
 * @param {number} [speed]
 */
export function launchPitchDeg(metres, riseM, speed = SHOT_SPEED_MPS) {
  if (!(metres > 0.5) || !(speed > 0) || !Number.isFinite(riseM)) {
    return null;
  }
  const gravity = SHOT_GRAVITY_MPS2;
  const v2 = speed * speed;
  const root = v2 * v2 - gravity * (gravity * metres * metres + 2 * riseM * v2);
  if (!(root >= 0)) {
    return null;
  }
  const pitch = (Math.atan2(v2 - Math.sqrt(root), gravity * metres) * 180) / Math.PI;
  if (!Number.isFinite(pitch) || Math.abs(pitch) > 45) {
    return null;
  }
  return pitch;
}

/** A real vector shape, not the literal zeros of this particular default. */
/** @type {Readonly<{ east: number, north: number, up: number }>} */
const ZERO_VELOCITY = Object.freeze({ east: 0, north: 0, up: 0 });

/**
 * Solve a ballistic shot from a MOVING muzzle at a MOVING target.
 *
 * The ball leaves the barrel at `speed` RELATIVE to the shooter, so its ground
 * velocity is the aim vector plus the shooter's own. Both velocities therefore
 * pull the aim the same distance in opposite directions: a target running away
 * has to be led, and a shooter running after it does not — and a car firing
 * across its own bow at 90 mph has to aim behind the mount or the ball will
 * arrive down the road of where it was pointed.
 *
 * There is no closed form worth maintaining once gravity, a moving muzzle and
 * a moving target are in one equation. The flight time is found by scanning
 * for the first sign change of the miss function and bisecting it: 400 samples
 * and 48 halvings put a 650 m battleship shell inside a millimetre, and four
 * turrets doing that at 20 Hz is nothing.
 *
 * `dx/dy/dz` are the target's displacement from the muzzle, in local metres:
 * east, north and up. Velocities are in the same frame. Returns the ground
 * velocity to give the ball (`east`, `north`, `up`) plus the barrel's heading
 * and elevation, or null when no arc can reach.
 */
/**
 * @param {{
 *   dx: number,
 *   dy: number,
 *   dz?: number,
 *   targetEast?: number,
 *   targetNorth?: number,
 *   targetUp?: number,
 *   shooterEast?: number,
 *   shooterNorth?: number,
 *   shooterUp?: number,
 *   speed?: number,
 *   gravity?: number,
 *   maxSeconds?: number,
 * }} options
 */
export function firingSolution({
  dx,
  dy,
  dz = 0,
  targetEast = 0,
  targetNorth = 0,
  targetUp = 0,
  shooterEast = 0,
  shooterNorth = 0,
  shooterUp = 0,
  speed = SHOT_SPEED_MPS,
  gravity = SHOT_GRAVITY_MPS2,
  maxSeconds = SHOT_LIFETIME_S,
}) {
  if (
    !(speed > 0) ||
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Number.isFinite(dz) ||
    !Number.isFinite(targetEast) ||
    !Number.isFinite(targetNorth) ||
    !Number.isFinite(targetUp) ||
    !Number.isFinite(shooterEast) ||
    !Number.isFinite(shooterNorth) ||
    !Number.isFinite(shooterUp)
  ) {
    return null;
  }
  // Velocity of the target as seen from the muzzle: the shooter's own motion
  // cancels against the target's, which is the whole point of the term.
  const wx = targetEast - shooterEast;
  const wy = targetNorth - shooterNorth;
  const wz = targetUp - shooterUp;
  const speed2 = speed * speed;
  /** @param {number} seconds */
  const miss = (seconds) => {
    if (!(seconds > 0) || !Number.isFinite(seconds)) {
      return Number.POSITIVE_INFINITY;
    }
    const ux = dx / seconds + wx;
    const uy = dy / seconds + wy;
    const uz = dz / seconds + wz + 0.5 * gravity * seconds;
    return ux * ux + uy * uy + uz * uz - speed2;
  };
  const horizon = Math.max(0.05, maxSeconds);
  const first = 0.001;
  const samples = 400;
  let previousAt = first;
  let previous = miss(first);
  let root = null;
  for (let index = 1; index <= samples; index += 1) {
    const at = first + ((horizon - first) * index) / samples;
    const value = miss(at);
    if (previous > 0 && value <= 0) {
      let low = previousAt;
      let high = at;
      for (let halving = 0; halving < 48; halving += 1) {
        const middle = (low + high) / 2;
        if (miss(middle) > 0) {
          low = middle;
        } else {
          high = middle;
        }
      }
      root = (low + high) / 2;
      break;
    }
    previousAt = at;
    previous = value;
  }
  if (root === null) {
    return null;
  }
  const seconds = root;
  const ux = dx / seconds + wx;
  const uy = dy / seconds + wy;
  const uz = dz / seconds + wz + 0.5 * gravity * seconds;
  const horizontal = Math.hypot(ux, uy);
  if (!(horizontal > 1e-6)) {
    // A straight-up shot has no barrel bearing; no turret can be asked for one.
    return null;
  }
  const east = ux + shooterEast;
  const north = uy + shooterNorth;
  const up = uz + shooterUp;
  return {
    seconds,
    headingDeg: norm360((Math.atan2(ux, uy) * 180) / Math.PI),
    pitchDeg: (Math.atan2(uz, horizontal) * 180) / Math.PI,
    east,
    north,
    up,
    groundSpeed: Math.hypot(east, north),
  };
}

/**
 * A player's ground velocity, from the room's own pose and steering.
 *
 * It uses the same `travel` the room actually moves the car on — bearing minus
 * the slip the wheel is carrying — so a shot led off this vector matches the
 * step the target will really take. A flier's nose is a vertical velocity too;
 * a car's is its hop, which is zero on the road.
 */
/** @param {any} live */
export function playerVelocity(live) {
  const player = live?.player;
  if (!player) {
    return ZERO_VELOCITY;
  }
  const mps = (Number(player.speedMph) || 0) * 0.44704;
  const flying = modeOf(player.mode) === 'fly';
  const pitch = flying && Number.isFinite(player.pitch) ? player.pitch : 0;
  const horizontal = mps * Math.cos(deg(pitch));
  const travel = norm360(player.bearing - slipDeg(live.steer ?? 0, mps));
  return {
    east: horizontal * Math.sin(deg(travel)),
    north: horizontal * Math.cos(deg(travel)),
    up: flying ? mps * Math.sin(deg(pitch)) : (live.hopMps ?? 0),
  };
}

/**
 * The foe's velocity: the speed it is really making, along the course it is
 * really steering, including the bird's climb and dive.
 *
 * `bearing` is where its HEAD points, and the hunt turns that while circling;
 * `travel` is where its wings actually take it. Reading the head would put a
 * lead several metres wide of a bird that is flying sideways to its gaze.
 */
/** @param {Room} room */
export function bossVelocity(room) {
  const phoenix = room.phoenix;
  if (!phoenix || phoenix.state !== 'aloft') {
    return ZERO_VELOCITY;
  }
  const speed = phoenixSpeedMps(room);
  const travel = phoenix.travel ?? phoenix.bearing;
  return {
    east: speed * Math.sin(deg(travel)),
    north: speed * Math.cos(deg(travel)),
    up: Number.isFinite(phoenix.climbMps) ? phoenix.climbMps : 0,
  };
}

/**
 * The first target in the aim assist's cone, as a contact with a velocity.
 *
 * This is the SELECTION half of `aimPoint`: a shooter asking for the nearest
 * car it is pointed at gets a body to solve a shot against, and the same body
 * is what a radar lock hands the trigger a tick later.
 */
/**
 * @param {Room} room
 * @param {string} shooterId
 * @param {number} altitude
 * @param {number} lat
 * @param {number} lon
 * @param {number} bearing
 */
function assistContact(room, shooterId, altitude, lat, lon, bearing) {
  let best = null;
  for (const [id, live] of room.players) {
    if (id === shooterId || live.deadAtMs !== null) {
      continue;
    }
    if (Math.abs(altitude - live.player.altitude) > SHOT_HIT_HEIGHT_M) {
      continue;
    }
    const distance = distanceM(lat, lon, live.player.lat, live.player.lon);
    if (distance > SHOT_RANGE_M) {
      continue;
    }
    const angle = bearingTo(lat, lon, live.player.lat, live.player.lon);
    if (angleDelta(bearing, angle) > AIM_CONE_DEG) {
      continue;
    }
    if (!best || distance < best.distance) {
      best = {
        distance,
        id,
        lat: live.player.lat,
        lon: live.player.lon,
        altitude: live.player.altitude,
        velocity: playerVelocity(live),
      };
    }
  }
  // The foe is a target too, and a generous one: it is 24 m across, so a car
  // pointed down the road should not have to thread a 9° cone at its nose.
  const phoenix = room.phoenix;
  if (phoenix?.state === 'aloft') {
    const away = distanceM(lat, lon, phoenix.lat, phoenix.lon);
    const angle = bearingTo(lat, lon, phoenix.lat, phoenix.lon);
    if (away <= SHOT_RANGE_M && angleDelta(bearing, angle) <= AIM_CONE_DEG) {
      if (!best || away < best.distance) {
        best = {
          distance: away,
          id: room.boss,
          lat: phoenix.lat,
          lon: phoenix.lon,
          altitude:
            phoenix.altitude ?? BOSSES[/** @type {keyof typeof BOSSES} */ (room.boss)]?.altitudeM ?? 0,
          velocity: bossVelocity(room),
        };
      }
    }
  }
  return best;
}

/** A contact by id: the locked car, or the foe when its row is the lock. */
/**
 * @param {Room} room
 * @param {string} id
 */
function contactById(room, id) {
  if (id === room.boss) {
    const phoenix = room.phoenix;
    if (!phoenix || phoenix.state !== 'aloft') {
      return null;
    }
    return {
      id,
      lat: phoenix.lat,
      lon: phoenix.lon,
      altitude:
        phoenix.altitude ?? BOSSES[/** @type {keyof typeof BOSSES} */ (room.boss)]?.altitudeM ?? 0,
      velocity: bossVelocity(room),
    };
  }
  const live = room.players.get(id);
  if (!live || live.deadAtMs !== null) {
    return null;
  }
  return {
    id,
    lat: live.player.lat,
    lon: live.player.lon,
    altitude: live.player.altitude,
    velocity: playerVelocity(live),
  };
}

/**
 * A firing solution from one point at one contact, in the room's metres.
 *
 * The muzzle is `from` (lat/lon/altitude); `shooter` is that muzzle's own
 * velocity, which for a turret is the whole car's.
 */
/**
 * @param {{ lat: number, lon: number, altitude: number }} from
 * @param {{ lat: number, lon: number, altitude: number, velocity?: { east: number, north: number, up: number } }} contact
 * @param {{ east: number, north: number, up: number }} shooter
 * @param {number} speed
 * @param {number} [maxSeconds]
 */
function solveAt(from, contact, shooter, speed, maxSeconds = SHOT_LIFETIME_S) {
  const cos = Math.max(Math.abs(Math.cos(deg(from.lat))), 0.01);
  return firingSolution({
    dx: (contact.lon - from.lon) * 111_320 * cos,
    dy: (contact.lat - from.lat) * 111_320,
    dz: contact.altitude - from.altitude,
    targetEast: contact.velocity?.east ?? 0,
    targetNorth: contact.velocity?.north ?? 0,
    targetUp: contact.velocity?.up ?? 0,
    shooterEast: shooter?.east ?? 0,
    shooterNorth: shooter?.north ?? 0,
    shooterUp: shooter?.up ?? 0,
    speed,
    maxSeconds,
  });
}

/**
 * One ball on a solved intercept, with a reach and a clock that suit it.
 *
 * A ball that inherits a 90 mph car's velocity crosses more ground than the
 * car's 38 m reach allows for; without its own budget it would expire halfway
 * to the aim point. The extra metres are the flight the solver asked for, not
 * a longer gun.
 */
/**
 * @param {Room} room
 * @param {{
 *   shooter: string,
 *   from: { lat: number, lon: number, altitude: number },
 *   solution: { seconds: number, east: number, north: number, up: number },
 *   shooterVelocity?: { east: number, north: number, up: number },
 *   rangeM: number,
 *   lifeTicks: number,
 *   headingOffsetDeg?: number,
 * }} ball
 */
function pushBall(
  room,
  { shooter, from, solution, shooterVelocity = ZERO_VELOCITY, rangeM, lifeTicks, headingOffsetDeg = 0 },
) {
  room.nextShot += 1;
  const flightTicks = Math.max(1, Math.ceil(solution.seconds / (TICK_MS / 1000)));
  // The fan is a rotation of the muzzle-relative shot, not of its ground
  // velocity: the shooter's own motion must survive every barrel in the volley.
  const angle = deg(headingOffsetDeg);
  const south = solution.east - shooterVelocity.east;
  const north = solution.north - shooterVelocity.north;
  const east = south * Math.cos(angle) + north * Math.sin(angle) + shooterVelocity.east;
  const sideways = north * Math.cos(angle) - south * Math.sin(angle) + shooterVelocity.north;
  room.shots.push({
    id: room.nextShot,
    shooter,
    lat: from.lat,
    lon: from.lon,
    altitude: from.altitude,
    east,
    north: sideways,
    up: solution.up,
    bornTick: room.tick,
    rangeM: Math.max(rangeM, Math.hypot(east, sideways) * solution.seconds + 8),
    lifeTicks: Math.max(lifeTicks, flightTicks + 4),
  });
}

/**
 * The aim point for assist: the target in the cone, where it will be, and how
 * high up it is.
 *
 * The third number is the target's own altitude at the intercept. The point
 * accounts for the target's velocity AND the shooter's, so a car overtaking a
 * slower one does not put its paint in front of it. `null` means nothing was
 * in the cone and the caller keeps the straight lob. It stays an array so
 * `const [lat, lon] = aimPoint(...)` — the lobby and the tests read it that way
 * — is unchanged.
 */
/**
 * @param {Room} room
 * @param {string} shooterId
 * @param {number} altitude
 * @param {number} lat
 * @param {number} lon
 * @param {number} bearing
 */
export function aimPoint(room, shooterId, altitude, lat, lon, bearing) {
  const best = assistContact(room, shooterId, altitude, lat, lon, bearing);
  if (!best) {
    const [endLat, endLon] = offset(lat, lon, SHOT_RANGE_M, bearing);
    return [endLat, endLon, null];
  }
  const shooter = room.players.get(shooterId);
  const from = { lat, lon, altitude: altitude + MUZZLE_HEIGHT_M };
  const solution = solveAt(from, best, playerVelocity(shooter), SHOT_SPEED_MPS);
  const seconds = solution
    ? solution.seconds
    : Math.min(best.distance / SHOT_SPEED_MPS, SHOT_LIFETIME_S);
  const cos = Math.max(Math.abs(Math.cos(deg(best.lat))), 0.01);
  const velocity = best.velocity ?? ZERO_VELOCITY;
  return [
    best.lat + (velocity.north * seconds) / 111_320,
    best.lon + (velocity.east * seconds) / (111_320 * cos),
    best.altitude + velocity.up * seconds,
  ];
}

/**
 * The shortest way round to a bearing, at most `step` degrees in one tick.
 *
 * Degrees are a circle, not a line: easing 359° toward 1° the long way would
 * turn the turret the whole way round the car, which is the one thing a
 * tracking barrel must never do.
 */
/**
 * @param {number} from
 * @param {number} to
 * @param {number} step
 */
export function turnToward(from, to, step) {
  const delta = ((to - from + 540) % 360) - 180;
  if (Math.abs(delta) <= step) {
    return norm360(to);
  }
  return norm360(from + Math.sign(delta) * step);
}

/**
 * The contact the radar is holding, or null.
 *
 * A lock is something the room KEEPS, not a fresh decision every tick: a barrel
 * that re-picked the nearest car each tick would flicker between two contacts
 * that trade places, and would never actually track either. A held contact is
 * dropped when it wrecks, leaves or passes `AUTO_KEEP_M`; the next one is the
 * nearest thing inside `AUTO_RANGE_M`, the street's foe included.
 */
/**
 * @param {Room} room
 * @param {any} live
 */
function radarContact(room, live) {
  const player = live.player;
  /**
   * @param {number} lat
   * @param {number} lon
   * @param {number} radius
   */
  const inRing = (lat, lon, radius) =>
    distanceM(player.lat, player.lon, lat, lon) <= radius;
  const foe = room.phoenix;
  const foeAloft = foe?.state === 'aloft';
  const foeAway = foeAloft ? distanceM(player.lat, player.lon, foe.lat, foe.lon) : Infinity;
  const foeOnScope = foeAloft && foeAway <= AUTO_RANGE_M;
  // The driver's preference is part of the lock: a car held under "nearest car"
  // must not survive the switch to the phoenix while the bird is already on the
  // scope. (`stepTurret` drops the lock the other way when the mode changes.)
  const preferFoe = live.input.prefer === 'foe';
  const held = live.lock;
  if (held && !(preferFoe && foeOnScope && held !== room.boss)) {
    if (held === room.boss) {
      const foe = room.phoenix;
      if (foe?.state === 'aloft' && inRing(foe.lat, foe.lon, AUTO_KEEP_M)) {
        return {
          id: held,
          lat: foe.lat,
          lon: foe.lon,
          altitude: foe.altitude ?? 0,
          velocity: bossVelocity(room),
        };
      }
    } else {
      const target = room.players.get(held);
      if (
        target &&
        target.deadAtMs === null &&
        // A contact at another HEIGHT is not a threat this gun can paint: aim
        // assist only solves the ball inside `SHOT_HIT_HEIGHT_M`, so holding a
        // plane overhead would spend the barrel on a shot that flies flat.
        Math.abs(target.player.altitude - player.altitude) <= SHOT_HIT_HEIGHT_M &&
        inRing(target.player.lat, target.player.lon, AUTO_KEEP_M)
      ) {
        return {
          id: held,
          lat: target.player.lat,
          lon: target.player.lon,
          altitude: target.player.altitude,
          velocity: playerVelocity(target),
        };
      }
    }
  }
  // A driver who asked for the foe takes it whenever it is on the scope, and
  // falls back to the traffic when the sky is empty.
  if (preferFoe && foeOnScope) {
    return {
      id: room.boss,
      lat: foe.lat,
      lon: foe.lon,
      altitude: foe.altitude ?? 0,
      velocity: bossVelocity(room),
    };
  }
  let best = null;
  for (const [id, other] of room.players) {
    if (id === player.id || other.deadAtMs !== null) {
      continue;
    }
    if (Math.abs(other.player.altitude - player.altitude) > SHOT_HIT_HEIGHT_M) {
      continue;
    }
    const away = distanceM(player.lat, player.lon, other.player.lat, other.player.lon);
    if (away <= AUTO_RANGE_M && (!best || away < best.away)) {
      best = {
        away,
        id,
        lat: other.player.lat,
        lon: other.player.lon,
        altitude: other.player.altitude,
        velocity: playerVelocity(other),
      };
    }
  }
  if (foeOnScope && (!best || foeAway < best.away)) {
    best = {
      away: foeAway,
      id: room.boss,
      lat: foe.lat,
      lon: foe.lon,
      altitude: foe.altitude ?? 0,
      velocity: bossVelocity(room),
    };
  }
  return best;
}

/**
 * One tick of a car's turret: point it, hold what the radar sees, arm the gun.
 *
 * This is the auto-targeting system, and it lives in the ROOM because "did that
 * ball fire" is the room's question — a page that decided its own hits would be
 * a second authority. The page asks for a bearing (`aim`) or switches `auto` on,
 * and the room does the scanning, the tracking and — when the contact is inside
 * the ball's 38 m reach and an arc can be solved to its height — the firing.
 *
 * `auto` is not a licence to hit anything: a contact outside the range, or above
 * the barrel's reach, keeps the lock and the barrel pointing at it and never gets
 * a ball. That is "in range/view", and it is why the gun does not empty its
 * barrel into the sky at a plane overhead.
 */
/**
 * @param {Room} room
 * @param {any} live
 * @param {number} dt
 */
export function stepTurret(room, live, dt) {
  const player = live.player;
  if (!live.aimed) {
    // A car that has never asked for a turret keeps its barrel on its nose:
    // every page built before the turret existed still shoots where it drives.
    live.turret = player.bearing;
    live.lock = null;
    live.autoFire = false;
    return;
  }
  // A lock belongs to the mode it was taken under: switching from the phoenix
  // to the nearest car must drop the bird there and then, not wait for it to
  // leave the scope.
  if (live.lock && live.lockPrefer !== live.input.prefer) {
    live.lock = null;
  }
  live.lockPrefer = live.input.prefer;
  const contact = live.input.auto ? radarContact(room, live) : null;
  live.lock = contact ? contact.id : null;
  // The barrel points where the BALL has to go, not where the target is: a
  // crossing car at 25 m is most of a car length ahead by the time the paint
  // arrives, and a gun aimed at the target would trail it every time.
  const from = {
    lat: player.lat,
    lon: player.lon,
    altitude: player.altitude + MUZZLE_HEIGHT_M,
  };
  // A tracking barrel may be pointing at a contact it cannot shoot yet: the
  // radar holds a car to 140 m while the ball reaches 38 m, so the AIMS
  // solution gets a longer horizon than the fired one. Firing is still gated
  // by `SHOT_RANGE_M`, and at that range the flight is under a second.
  const solution = contact
    ? solveAt(from, contact, playerVelocity(live), SHOT_SPEED_MPS, 3)
    : null;
  const want = solution
    ? solution.headingDeg
    : live.input.auto
      ? player.bearing
      : (live.input.aim ?? player.bearing);
  live.turret = turnToward(live.turret, want, TURRET_RATE_DEG_PER_SEC * dt);
  if (!contact || !solution) {
    live.autoFire = false;
    return;
  }
  const away = distanceM(player.lat, player.lon, contact.lat, contact.lon);
  live.autoFire =
    away <= SHOT_RANGE_M && angleDelta(live.turret, want) <= AUTO_FIRE_CONE_DEG;
}

/**
 * Every trigger spawns one ball, on the 450 ms cooldown — the page's trigger, or
 * the turret's own when auto fire is armed.
 *
 * The ball leaves along the TURRET's bearing, not the car's: the gun is on a
 * mount that turns all the way round, so a driver looking over their shoulder
 * can paint the car behind them and a radar lock can paint one beside them.
 */
/** @param {Room} room */
export function fireShots(room) {
  const ready = [];
  for (const [id, live] of room.players) {
    if (!live.input.fire && !live.autoFire) {
      continue;
    }
    if (live.deadAtMs !== null) {
      continue;
    }
    // A helicopter's nose gun is a Gatling and a car's roof turret is not: the
    // trigger is the same message, the cadence is the mode's.
    const cooldown =
      modeOf(live.player.mode) === 'fly' ? GATLING_COOLDOWN_TICKS : SHOT_COOLDOWN_TICKS;
    if (live.lastShot !== null && room.tick - live.lastShot < cooldown) {
      continue;
    }
    ready.push([id, live.player.lat, live.player.lon, live.turret, live.player.altitude]);
  }
  for (const [id, lat, lon, turret, altitude] of ready) {
    const shooter = room.players.get(id);
    if (shooter) {
      shooter.lastShot = room.tick;
      shooter.shots = (shooter.shots ?? 0) + 1;
    }
    const from = { lat, lon, altitude: altitude + MUZZLE_HEIGHT_M };
    const own = playerVelocity(shooter);
    // A lock is a contact the room already chose; a manual trigger borrows the
    // aim assist's nearest body in the turret's cone.
    const contact =
      (shooter?.autoFire && shooter.lock ? contactById(room, shooter.lock) : null) ??
      assistContact(room, id, altitude, lat, lon, turret);
    const solution = contact ? solveAt(from, contact, own, SHOT_SPEED_MPS) : null;
    if (solution) {
      pushBall(room, {
        shooter: id,
        from,
        solution,
        shooterVelocity: own,
        rangeM: SHOT_RANGE_M,
        lifeTicks: SHOT_LIFETIME_TICKS,
      });
      continue;
    }
    // No reachable solution (or nothing in the cone): the trigger still fires,
    // straight along the barrel, and the ball still carries the car's motion.
    const aimLat = contact?.lat ?? lat;
    const aimLon = contact?.lon ?? lon;
    const heading = contact ? bearingTo(lat, lon, aimLat, aimLon) : turret;
    const rise = contact
      ? contact.altitude - from.altitude
      : null;
    const pitch =
      rise === null
        ? SHOT_PITCH_DEG
        : (launchPitchDeg(distanceM(lat, lon, aimLat, aimLon), rise) ?? SHOT_PITCH_DEG);
    const horizontal = SHOT_SPEED_MPS * Math.cos(deg(pitch));
    room.nextShot += 1;
    room.shots.push({
      id: room.nextShot,
      shooter: id,
      lat,
      lon,
      altitude: from.altitude,
      east: horizontal * Math.sin(deg(heading)) + own.east,
      north: horizontal * Math.cos(deg(heading)) + own.north,
      up: SHOT_SPEED_MPS * Math.sin(deg(pitch)) + own.up,
      bornTick: room.tick,
    });
  }
  if (room.shots.length > 96) {
    room.shots.splice(0, room.shots.length - 96);
  }
}

/**
 * The first point at least `metres` along the room's route, and its index.
 *
 * By DISTANCE, not by index: a street's points are whatever Overpass returned,
 * so index 12 is somewhere between 60 m and 2 km down the road.
 */
/**
 * @param {Point[]} route
 * @param {number} metres
 */
function pointAlongRoute(route, metres) {
  let travelled = 0;
  for (let index = 1; index < route.length; index += 1) {
    travelled += distanceM(
      route[index - 1].lat,
      route[index - 1].lon,
      route[index].lat,
      route[index].lon,
    );
    if (travelled >= metres) {
      return index;
    }
  }
  return Math.max(0, route.length - 1);
}

/**
 * The bird rises: full health, DOWN THE ROAD from the grid, facing away.
 *
 * It does not swoop from the sky; it comes up out of the tarmac where the ashes
 * were, which is the story the room can actually tell with a lat, a lon and a
 * tick.
 *
 * Not at route[0]: that is where every car is seated, and a 24 m bird rising on
 * top of the grid fills the screen with a box and lands its first volley at
 * point-blank (seen in a headless probe, 2026-12-07). It rises ~90 m ahead, in
 * view and out of reach, and climbs where it rose.
 */
/** @param {Room} room */
function risePhoenix(room) {
  const phoenix = room.phoenix;
  const index = pointAlongRoute(room.route, PHOENIX_RISE_AHEAD_M);
  const start = room.route[index] ?? room.route[0] ?? { lat: 0, lon: 0 };
  const next = room.route[index + 1] ?? room.route[index - 1] ?? start;
  phoenix.state = 'aloft';
  phoenix.health = PHOENIX_MAX_HEALTH;
  phoenix.lat = start.lat;
  phoenix.lon = start.lon;
  phoenix.bearing = routeBearing(start, next);
  phoenix.travel = phoenix.bearing;
  phoenix.climbMps = 0;
  phoenix.lastHitBy = null;
  phoenix.altitude = bossAltitudeM(room.boss);
  phoenix.waypoint = Math.min(index + 1, room.route.length - 1);
  phoenix.lastVolleyTick = room.tick;
  phoenix.targetId = null;
  phoenix.phaseTick = room.tick;
  phoenix.phaseUntil = room.tick;
  // A rising is a new bird: the seed is the room's own clock and street, so the
  // same room at the same tick always hunts the same way, and every later
  // rising hunts differently — a hunt a driver cannot learn like a timetable.
  phoenix.seed =
    (Math.imul(room.tick, 2654435761) ^
      Math.imul(room.route.length, 40503) ^
      Math.imul(index + 1, 2246822519)) >>>
    0;
  if (fliesOf(room.boss)) {
    beginClimb(room);
  } else {
    phoenix.phase = 'walk';
    phoenix.huntAlt = 0;
  }
}

/** Where the nearest live car is, for the hunt and the volley's centre line. */
/** @param {Room} room */
function nearestCar(room) {
  let best = null;
  for (const live of room.players.values()) {
    // A wreck is not a victim: it is already painted, and a bird that dives on
    // one is a bird nobody has to dodge.
    if (live.deadAtMs !== null) {
      continue;
    }
    const away = distanceM(room.phoenix.lat, room.phoenix.lon, live.player.lat, live.player.lon);
    if (!best || away < best.away) {
      best = { away, live };
    }
  }
  return best;
}

/**
 * The car the bird is hunting: the one it picked, unless that car is gone.
 *
 * A target that wrecked (or left) is replaced by the nearest live car rather
 * than dived on forever, so a pass always ends over somebody.
 */
/**
 * @param {Room} room
 * @param {string | null} id
 */
function huntTarget(room, id) {
  const live = id ? room.players.get(id) : null;
  if (live && live.deadAtMs === null) {
    return live;
  }
  return nearestCar(room)?.live ?? null;
}

/**
 * The next number in the foe's own stream, in [0, 1).
 *
 * A room is a simulation and a test has to be able to read it twice, so the
 * variety is a seeded LCG and not `Math.random`: the same rising at the same
 * tick is the same hunt, and two risings are two different ones.
 */
/** @param {any} phoenix */
function nextRandom(phoenix) {
  phoenix.seed = (Math.imul(phoenix.seed || 1, 1664525) + 1013904223) >>> 0;
  return phoenix.seed / 4294967296;
}

/**
 * @param {any} phoenix
 * @param {number} low
 * @param {number} high
 */
function randomBetween(phoenix, low, high) {
  return low + (high - low) * nextRandom(phoenix);
}

/** Climb to a fresh hunting height: the start of every pass. */
/** @param {Room} room */
function beginClimb(room) {
  const phoenix = room.phoenix;
  phoenix.phase = 'climb';
  phoenix.phaseTick = room.tick;
  phoenix.huntAlt = randomBetween(
    phoenix,
    PHOENIX_HUNT_ALT_M - PHOENIX_HUNT_ALT_SPREAD_M,
    PHOENIX_HUNT_ALT_M + PHOENIX_HUNT_ALT_SPREAD_M,
  );
}

/**
 * A walker's volley: a fan of balls down the road, centred on the nearest car.
 *
 * "At all in their path" is why it is a FAN and not a homing shot: the monster
 * spits where the road goes, and whoever is standing there is painted. The balls
 * are ordinary room balls with `shooter: room.boss`, so they are drawn, stepped
 * and broken by the same code as any other. The BIRD does not use this — it has
 * a hunt and a payload (`strikePhoenix`).
 */
/** @param {Room} room */
function spitPhoenix(room) {
  const phoenix = room.phoenix;
  if (room.tick - phoenix.lastVolleyTick < PHOENIX_VOLLEY_TICKS) {
    return;
  }
  phoenix.lastVolleyTick = room.tick;
  const target = nearestCar(room);
  const from = { lat: phoenix.lat, lon: phoenix.lon, altitude: phoenix.altitude };
  const own = bossVelocity(room);
  const contact = target
    ? {
        lat: target.live.player.lat,
        lon: target.live.player.lon,
        altitude: target.live.player.altitude + AIM_BODY_M,
        velocity: playerVelocity(target.live),
      }
    : null;
  const solution = contact
    ? solveAt(from, contact, own, PHOENIX_SHOT_SPEED_MPS, 3)
    : null;
  if (solution) {
    const step =
      PHOENIX_BALLS_PER_VOLLEY > 1 ? PHOENIX_SPREAD_DEG / (PHOENIX_BALLS_PER_VOLLEY - 1) : 0;
    for (let index = 0; index < PHOENIX_BALLS_PER_VOLLEY; index += 1) {
      pushBall(room, {
        shooter: room.boss,
        from,
        solution,
        shooterVelocity: own,
        headingOffsetDeg: (index - (PHOENIX_BALLS_PER_VOLLEY - 1) / 2) * step,
        rangeM: SHOT_RANGE_M,
        lifeTicks: SHOT_LIFETIME_TICKS,
      });
    }
    return;
  }
  // No arc can reach the car: keep the old flat spit, but the walker's own
  // 18 m/s still travels with the volley.
  const centre = contact
    ? bearingTo(phoenix.lat, phoenix.lon, contact.lat, contact.lon)
    : phoenix.bearing;
  const step = PHOENIX_BALLS_PER_VOLLEY > 1 ? PHOENIX_SPREAD_DEG / (PHOENIX_BALLS_PER_VOLLEY - 1) : 0;
  for (let index = 0; index < PHOENIX_BALLS_PER_VOLLEY; index += 1) {
    const offsetDeg = (index - (PHOENIX_BALLS_PER_VOLLEY - 1) / 2) * step;
    const heading = norm360(centre + offsetDeg);
    const horizontal = PHOENIX_SHOT_SPEED_MPS * Math.cos(deg(PHOENIX_SHOT_PITCH_DEG));
    room.nextShot += 1;
    room.shots.push({
      id: room.nextShot,
      shooter: room.boss,
      lat: phoenix.lat,
      lon: phoenix.lon,
      altitude: phoenix.altitude,
      east: horizontal * Math.sin(deg(heading)) + own.east,
      north: horizontal * Math.cos(deg(heading)) + own.north,
      up: -PHOENIX_SHOT_SPEED_MPS * Math.sin(deg(PHOENIX_SHOT_PITCH_DEG)) + own.up,
      bornTick: room.tick,
    });
  }
}

/**
 * One tick of the foe: wait in the ashes, walk the road, or hunt from the air.
 *
 * A kaiju and an ape patrol the ROOM's route at 18 m/s and spit down it — they
 * own the street they walk. The bird does not patrol: it climbs out of the road
 * and works a cycle of its own (see `stepHunt`), because a foe that is on fire
 * and can fly should not move like a tram.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
export function stepPhoenix(room, dt) {
  const phoenix = room.phoenix;
  if (!phoenix) {
    return;
  }
  // No street, or nobody to threaten: the ashes stay cold. A room with an empty
  // road has nowhere to put a giant bird and no one to spit at.
  if (room.route.length < 3 || room.players.size === 0) {
    return;
  }
  if (phoenix.state !== 'aloft') {
    if (room.tick - phoenix.atTick >= PHOENIX_ASHES_TICKS) {
      risePhoenix(room);
    }
    return;
  }
  if (!fliesOf(room.boss)) {
    patrolPhoenix(room, dt);
    spitPhoenix(room);
    return;
  }
  stepHunt(room, dt);
}

/** The walker's patrol: follow the room's route, re-pointing at each waypoint. */
/**
 * @param {Room} room
 * @param {number} dt
 */
function patrolPhoenix(room, dt) {
  const phoenix = room.phoenix;
  const point = room.route[phoenix.waypoint] ?? room.route[room.route.length - 1];
  if (!point) {
    return;
  }
  const away = distanceM(phoenix.lat, phoenix.lon, point.lat, point.lon);
  if (away <= PHOENIX_WAYPOINT_RADIUS_M) {
    phoenix.waypoint = (phoenix.waypoint + 1) % room.route.length;
    return;
  }
  phoenix.bearing = bearingTo(phoenix.lat, phoenix.lon, point.lat, point.lon);
  phoenix.travel = phoenix.bearing;
  const [lat, lon] = offset(
    phoenix.lat,
    phoenix.lon,
    Math.min(PHOENIX_SPEED_MPS * dt, away),
    phoenix.bearing,
  );
  phoenix.lat = lat;
  phoenix.lon = lon;
}

/** One tick of the bird's hunt: climb, circle, swoop, strike, climb again. */
/**
 * @param {Room} room
 * @param {number} dt
 */
function stepHunt(room, dt) {
  const phoenix = room.phoenix;
  if (phoenix.phase === 'climb') {
    stepClimb(room, dt);
  } else if (phoenix.phase === 'hunt') {
    stepHuntCircle(room, dt);
  } else if (phoenix.phase === 'dive') {
    stepDive(room, dt);
  } else if (phoenix.phase === 'strike') {
    stepStrike(room, dt);
  } else {
    beginClimb(room);
  }
}

/**
 * The ascent: straight up, where it rose.
 *
 * The ash is still falling and the street tilts under it, which is the one
 * moment a driver gets to look up and pick a line. A climb that also travelled
 * would be a dive with the nose up.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
function stepClimb(room, dt) {
  const phoenix = room.phoenix;
  const next = Math.min(phoenix.huntAlt, phoenix.altitude + PHOENIX_CLIMB_MPS * dt);
  phoenix.climbMps = next > phoenix.altitude ? PHOENIX_CLIMB_MPS : 0;
  phoenix.altitude = next;
  if (phoenix.altitude < phoenix.huntAlt) {
    return;
  }
  phoenix.phase = 'hunt';
  phoenix.phaseTick = room.tick;
  phoenix.phaseUntil =
    room.tick +
    Math.round(
      randomBetween(
        phoenix,
        PHOENIX_HUNT_TICKS - PHOENIX_HUNT_TICKS_SPREAD / 2,
        PHOENIX_HUNT_TICKS + PHOENIX_HUNT_TICKS_SPREAD / 2,
      ),
    );
  // Which shoulder it circles over is this pass's own: two hunts do not turn
  // the same way.
  phoenix.orbit = nextRandom(phoenix) < 0.5 ? -1 : 1;
}

/**
 * The search: a ring around the nearest car, head turning across the street.
 *
 * Circling a moving car is what makes the flight read as a hunt rather than a
 * patrol — the bird is always somewhere new relative to the road, the ring
 * keeps it inside paintball reach, and the sweep of its heading is the "looking
 * around" a driver can see from underneath.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
function stepHuntCircle(room, dt) {
  const phoenix = room.phoenix;
  const nearest = nearestCar(room);
  if (nearest) {
    const car = nearest.live.player;
    const inward = bearingTo(phoenix.lat, phoenix.lon, car.lat, car.lon);
    // The tangent, bent toward the middle when the car has run out from under
    // the ring and away from it when the ring has closed in.
    const bend = (Math.atan2(nearest.away - PHOENIX_ORBIT_M, PHOENIX_ORBIT_M) * 180) / Math.PI;
    const travel = norm360(inward + phoenix.orbit * (90 - Math.min(bend, 85)));
    const [lat, lon] = offset(phoenix.lat, phoenix.lon, PHOENIX_SPEED_MPS * dt, travel);
    phoenix.lat = lat;
    phoenix.lon = lon;
    // Its wings go along `travel`; its HEAD scans either side of it. Keeping
    // the two apart is what lets a gun lead the body rather than the gaze.
    phoenix.travel = travel;
    phoenix.bearing = norm360(travel + Math.sin(room.tick * 0.07) * PHOENIX_SCAN_DEG);
    phoenix.altitude = phoenix.huntAlt + Math.sin(room.tick * 0.05) * 1.5;
    // d/dt of that sine, in m/s: the vertical velocity a lead has to know.
    phoenix.climbMps = 1.5 * Math.cos(room.tick * 0.05);
    phoenix.targetId = car.id;
  } else {
    // Nothing to circle: keep turning and wait for the next car to arrive.
    phoenix.bearing = norm360(phoenix.bearing + 12 * dt);
    phoenix.climbMps = 0;
  }
  if (room.tick >= phoenix.phaseUntil) {
    beginDive(room);
  }
}

/** Pick a victim and come down on it: a strafing line, not a plumb drop. */
/** @param {Room} room */
function beginDive(room) {
  const phoenix = room.phoenix;
  const target = huntTarget(room, phoenix.targetId);
  phoenix.phase = 'dive';
  phoenix.phaseTick = room.tick;
  phoenix.targetId = target ? target.player.id : null;
  // Every run is its own: how low it comes, and which shoulder it comes in
  // over. The payload lands on the same car either way, out of a different sky.
  phoenix.strikeAlt = PHOENIX_STRIKE_ALT_M + randomBetween(phoenix, -1.5, 3);
  const side = nextRandom(phoenix) < 0.5 ? -1 : 1;
  phoenix.diveOffsetM =
    randomBetween(phoenix, PHOENIX_STRIKE_OFFSET_M * 0.35, PHOENIX_STRIKE_OFFSET_M) * side;
}

/**
 * The swoop: a fast, descending run onto a point BESIDE the victim.
 *
 * Aiming the run beside the car is what makes it an attack run instead of a
 * hover: the bird crosses the road at speed, so its payload is laid along the
 * street it crosses and a driver who brakes out of the line is still inside it.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
function stepDive(room, dt) {
  const phoenix = room.phoenix;
  const target = huntTarget(room, phoenix.targetId);
  if (!target) {
    beginClimb(room);
    return;
  }
  const car = target.player;
  const [aimLat, aimLon] = offset(car.lat, car.lon, phoenix.diveOffsetM, car.bearing + 90);
  const away = distanceM(phoenix.lat, phoenix.lon, aimLat, aimLon);
  phoenix.bearing = bearingTo(phoenix.lat, phoenix.lon, aimLat, aimLon);
  phoenix.travel = phoenix.bearing;
  const [lat, lon] = offset(
    phoenix.lat,
    phoenix.lon,
    Math.min(PHOENIX_DIVE_SPEED_MPS * dt, away),
    phoenix.bearing,
  );
  phoenix.lat = lat;
  phoenix.lon = lon;
  // The descent is priced by the distance LEFT, not by a flat rate: a bird that
  // runs out of road still ten metres up would strafe from above the roofs, and
  // the payload would not be the low pass the story promises. It arrives over
  // its victim at strike height, however far out the ring was.
  const closing = Math.max(away / PHOENIX_DIVE_SPEED_MPS, dt);
  const needed = (phoenix.altitude - phoenix.strikeAlt) / closing;
  const descent = Math.max(PHOENIX_DIVE_MPS, needed);
  const next = Math.max(phoenix.strikeAlt, phoenix.altitude - descent * dt);
  phoenix.climbMps = next < phoenix.altitude ? -descent : 0;
  phoenix.altitude = next;
  if (phoenix.altitude <= phoenix.strikeAlt + 1e-9 || away <= 4) {
    beginStrike(room);
  }
}

/** The low pass: fire the crop the moment the bird is over its victim. */
/** @param {Room} room */
function beginStrike(room) {
  const phoenix = room.phoenix;
  phoenix.phase = 'strike';
  phoenix.phaseTick = room.tick;
  strikePhoenix(room);
}

/** The pass itself: hold the height and keep the ground coming. */
/**
 * @param {Room} room
 * @param {number} dt
 */
function stepStrike(room, dt) {
  const phoenix = room.phoenix;
  phoenix.travel = phoenix.bearing;
  const [lat, lon] = offset(
    phoenix.lat,
    phoenix.lon,
    PHOENIX_DIVE_SPEED_MPS * dt,
    phoenix.bearing,
  );
  phoenix.lat = lat;
  phoenix.lon = lon;
  phoenix.altitude =
    phoenix.strikeAlt + Math.sin((room.tick - phoenix.phaseTick) * 0.18) * 0.8;
  // 0.8 m of bob at 0.18 rad per 50 ms tick: about ±2.9 m/s of vertical speed.
  phoenix.climbMps = 2.88 * Math.cos((room.tick - phoenix.phaseTick) * 0.18);
  if (room.tick - phoenix.phaseTick >= PHOENIX_STRIKE_TICKS) {
    phoenix.targetId = null;
    beginClimb(room);
  }
}

/**
 * The payload: the whole crop, in one fan, aimed at the road under the bird.
 *
 * The old volley was five balls thrown at the horizon from seven metres up.
 * This is the attack: a dozen balls with the middle of the fan solved to the
 * victim's own body, so the paint arrives where the car is instead of raining
 * somewhere down the street. `PHOENIX_SHOT_SPEED_MPS` is slower than a car's
 * ball on purpose — it is a falling payload, and a driver can see it coming.
 */
/** @param {Room} room */
function strikePhoenix(room) {
  const phoenix = room.phoenix;
  phoenix.lastVolleyTick = room.tick;
  const target = huntTarget(room, phoenix.targetId);
  const from = { lat: phoenix.lat, lon: phoenix.lon, altitude: phoenix.altitude };
  const own = bossVelocity(room);
  const contact = target
    ? {
        lat: target.player.lat,
        lon: target.player.lon,
        altitude: target.player.altitude + AIM_BODY_M,
        velocity: playerVelocity(target),
      }
    : null;
  // The middle of the fan is a real intercept at a real car — its speed and
  // the bird’s own dive included — and the spread is the rest of the crop
  // landing around it. A shot no arc can make keeps the steep spit.
  const solution = contact
    ? solveAt(from, contact, own, PHOENIX_SHOT_SPEED_MPS, 3)
    : null;
  if (solution) {
    const step =
      PHOENIX_STRIKE_BALLS > 1 ? PHOENIX_STRIKE_SPREAD_DEG / (PHOENIX_STRIKE_BALLS - 1) : 0;
    for (let index = 0; index < PHOENIX_STRIKE_BALLS; index += 1) {
      pushBall(room, {
        shooter: room.boss,
        from,
        solution,
        shooterVelocity: own,
        headingOffsetDeg: (index - (PHOENIX_STRIKE_BALLS - 1) / 2) * step,
        rangeM: SHOT_RANGE_M,
        lifeTicks: SHOT_LIFETIME_TICKS,
      });
    }
    return;
  }
  const centre = contact
    ? bearingTo(phoenix.lat, phoenix.lon, contact.lat, contact.lon)
    : phoenix.bearing;
  const drop = contact
    ? phoenix.altitude - contact.altitude
    : phoenix.altitude;
  const away = contact
    ? distanceM(phoenix.lat, phoenix.lon, contact.lat, contact.lon)
    : PHOENIX_STRIKE_OFFSET_M;
  const solved = launchPitchDeg(Math.max(away, 1), -drop, PHOENIX_SHOT_SPEED_MPS);
  const pitch = solved === null ? -PHOENIX_SHOT_PITCH_DEG : solved;
  const horizontal = PHOENIX_SHOT_SPEED_MPS * Math.cos(deg(pitch));
  const step =
    PHOENIX_STRIKE_BALLS > 1 ? PHOENIX_STRIKE_SPREAD_DEG / (PHOENIX_STRIKE_BALLS - 1) : 0;
  for (let index = 0; index < PHOENIX_STRIKE_BALLS; index += 1) {
    const offsetDeg = (index - (PHOENIX_STRIKE_BALLS - 1) / 2) * step;
    const heading = norm360(centre + offsetDeg);
    room.nextShot += 1;
    room.shots.push({
      id: room.nextShot,
      shooter: room.boss,
      lat: phoenix.lat,
      lon: phoenix.lon,
      altitude: phoenix.altitude,
      east: horizontal * Math.sin(deg(heading)) + own.east,
      north: horizontal * Math.cos(deg(heading)) + own.north,
      up: PHOENIX_SHOT_SPEED_MPS * Math.sin(deg(pitch)) + own.up,
      bornTick: room.tick,
    });
  }
}

/**
 * The speed the foe is making, for the row the page reads.
 *
 * A walker always walks. The bird is still while it climbs, cruising on its
 * ring, and flat out in a dive — which is the only thing the number is for.
 */
/** @param {Room} room */
function phoenixSpeedMps(room) {
  const phoenix = room.phoenix;
  if (!fliesOf(room.boss)) {
    return PHOENIX_SPEED_MPS;
  }
  if (phoenix.phase === 'dive' || phoenix.phase === 'strike') {
    return PHOENIX_DIVE_SPEED_MPS;
  }
  return phoenix.phase === 'hunt' ? PHOENIX_SPEED_MPS : 0;
}

/**
 * The foe as the page sees it: one more row in `players`.
 *
 * `health` is a percentage because that is what the scoreboard's bar means, and
 * the row is absent while the bird is ashes — a health bar at zero would read as
 * a dead player, not a boss that is coming back.
 */
/** @param {Room} room */
export function phoenixRow(room) {
  const phoenix = room.phoenix;
  if (!phoenix || phoenix.state !== 'aloft') {
    return null;
  }
  return {
    id: room.boss,
    name: BOSSES[/** @type {keyof typeof BOSSES} */ (room.boss)]?.name ?? 'Phoenix',
    lat: phoenix.lat,
    lon: phoenix.lon,
    bearing: phoenix.bearing,
    speedMph: phoenixSpeedMps(room) / 0.44704,
    mode: 'fly',
    altitude: phoenix.altitude ?? bossAltitudeM(room.boss),
    health: Math.max(1, Math.round((phoenix.health / PHOENIX_MAX_HEALTH) * 100)),
    /** Who last hit it, so the page's assistant can credit the shot. */
    lastHitBy: phoenix.lastHitBy ?? null,
    score: 0,
    lap: 0,
    checkpoint: 0,
    connected: true,
  };
}

/**
 * The ship at rest: four turrets pointing down her own centreline, guns cold.
 *
 * `active` is the street's answer, not the ship's: she is always in the lake,
 * and only a road that comes near it has her guns in play.
 */
export function arizonaState() {
  return {
    active: false,
    turrets: ARIZONA_TURRETS.map((turret) => ({
      ...turret,
      lat: ARIZONA_LAT,
      lon: ARIZONA_LON,
      bearing: norm360(ARIZONA_HEADING_DEG),
      targetId: null,
      reloadAtTick: 0,
    })),
  };
}

/**
 * Whether this street is the lake's, and where her turrets stand if it is.
 *
 * A route is a list of points and nothing else, so proximity is the whole test:
 * one point within `ARIZONA_STREET_REACH_M` of the berth and the four turrets
 * are placed along her hull — the forward pair toward the bow, the aft pair
 * toward the stern, from the same station list her mesh is built with.
 */
/** @param {Point[]} route */
export function arizonaForRoute(route) {
  const state = arizonaState();
  if (!Array.isArray(route) || route.length === 0) {
    return state;
  }
  const near = route.some(
    (point) =>
      point &&
      Number.isFinite(point.lat) &&
      Number.isFinite(point.lon) &&
      distanceM(point.lat, point.lon, ARIZONA_LAT, ARIZONA_LON) <= ARIZONA_STREET_REACH_M,
  );
  if (!near) {
    return state;
  }
  state.active = true;
  for (const turret of state.turrets) {
    const [lat, lon] = offset(
      ARIZONA_LAT,
      ARIZONA_LON,
      turret.station * ARIZONA_LENGTH_M,
      ARIZONA_HEADING_DEG,
    );
    turret.lat = lat;
    turret.lon = lon;
  }
  return state;
}

/**
 * Whether a point is inside her hull, waterline to the top of the barbettes.
 *
 * The test is in the SHIP's frame: a point 60 m along her and 8 m abeam is on
 * the deck, 60 m along and 20 m abeam is in the lake. Her heading is the mesh's
 * heading, so what the page draws is what the room absorbs.
 */
/**
 * @param {number} lat
 * @param {number} lon
 * @param {number} altitude
 */
export function arizonaHullHit(lat, lon, altitude) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(altitude)) {
    return false;
  }
  if (altitude < -0.5 || altitude > ARIZONA_HULL_HEIGHT_M) {
    return false;
  }
  const north = (lat - ARIZONA_LAT) * 111_320;
  const east =
    (lon - ARIZONA_LON) * 111_320 * Math.max(Math.abs(Math.cos(deg(ARIZONA_LAT))), 0.01);
  const heading = deg(ARIZONA_HEADING_DEG);
  const along = east * Math.sin(heading) + north * Math.cos(heading);
  const across = east * Math.cos(heading) - north * Math.sin(heading);
  return Math.abs(along) <= ARIZONA_LENGTH_M / 2 && Math.abs(across) <= ARIZONA_BEAM_M / 2;
}

/** Turn a bearing toward another by at most `maxDeg`, the short way round. */
/**
 * @param {number} from
 * @param {number} to
 * @param {number} maxDeg
 */
function slewBearing(from, to, maxDeg) {
  const delta = ((to - from + 540) % 360) - 180;
  const step = Math.max(-maxDeg, Math.min(maxDeg, delta));
  return norm360(from + step);
}

/**
 * One tick of the lake's guns.
 *
 * Each turret takes a victim of its own — the nearest car in reach that no other
 * turret has claimed, so four turrets on four cars rather than four barrels on
 * the same bumper — swings at 30°/s, and fires when it bears. A car behind a
 * building is not modelled here: the room has no buildings at all (the PAGE owns
 * that veto), so "in sight" is her guns' own arc and their dead zone. Every
 * street around Tempe Town Lake looks straight across the water, which is the
 * case this is written for.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
export function stepArizona(room, dt) {
  const ship = room.arizona;
  if (!ship?.active) {
    return;
  }
  const targets = [];
  for (const [id, live] of room.players) {
    if (live.deadAtMs !== null) {
      continue;
    }
    // The shell can be six seconds in the air, so the car's velocity now is
    // most of where it will be: a battleship that fired at the current position
    // would put every long shot in the water behind the boat.
    targets.push({ id, live, player: live.player, velocity: playerVelocity(live) });
  }
  if (!targets.length) {
    return;
  }
  const shellSeconds = (ARIZONA_BALL_TICKS * TICK_MS) / 1000;
  const claimed = new Set();
  for (const turret of ship.turrets) {
    const from = { lat: turret.lat, lon: turret.lon, altitude: turret.heightM };
    let best = null;
    for (const candidate of targets) {
      const away = distanceM(turret.lat, turret.lon, candidate.player.lat, candidate.player.lon);
      if (away > ARIZONA_RANGE_M || away < ARIZONA_DEAD_ZONE_M) {
        continue;
      }
      const contact = {
        lat: candidate.player.lat,
        lon: candidate.player.lon,
        altitude: candidate.player.altitude + AIM_BODY_M,
        velocity: candidate.velocity,
      };
      const solution = solveAt(from, contact, ZERO_VELOCITY, ARIZONA_SHOT_SPEED_MPS, shellSeconds);
      if (!solution) {
        continue;
      }
      // The mount's own elevation limits are the arc's, not the current line of
      // sight's: a lead that needs 40° of climb is not a shot she can take.
      if (solution.pitchDeg < -25 || solution.pitchDeg > 30) {
        continue;
      }
      // An unclaimed car first: a second turret only doubles up when there is
      // nobody else in the water.
      const cost = away + (claimed.has(candidate.id) ? ARIZONA_RANGE_M : 0);
      if (!best || cost < best.cost) {
        best = { ...candidate, away, cost, solution };
      }
    }
    if (!best) {
      turret.targetId = null;
      continue;
    }
    turret.targetId = best.id;
    const want = best.solution.headingDeg;
    turret.bearing = slewBearing(turret.bearing, want, ARIZONA_SLEW_DEG_PER_SEC * dt);
    if (angleDelta(turret.bearing, want) > ARIZONA_FIRE_CONE_DEG) {
      continue;
    }
    if (room.tick < turret.reloadAtTick) {
      continue;
    }
    pushBall(room, {
      shooter: ARIZONA_ID,
      from,
      solution: best.solution,
      rangeM: ARIZONA_RANGE_M,
      lifeTicks: ARIZONA_BALL_TICKS,
    });
    turret.reloadAtTick = room.tick + ARIZONA_RELOAD_TICKS;
    claimed.add(best.id);
  }
}

/** A player's ball found the bird: pay the hit, and ashes when it is spent. */
/**
 * @param {Room} room
 * @param {string} shooterId
 */
function damagePhoenix(room, shooterId) {
  const phoenix = room.phoenix;
  if (!phoenix || phoenix.state !== 'aloft') {
    return;
  }
  phoenix.lastHitBy = shooterId;
  phoenix.health = Math.max(0, phoenix.health - HIT_DAMAGE);
  const shooter = room.players.get(shooterId);
  if (phoenix.health === 0) {
    phoenix.state = 'ashes';
    phoenix.atTick = room.tick;
    // Out of the sky, back to the road it came from: the row disappears, so
    // the height it died at must not survive into the next rising.
    phoenix.altitude = 0;
    phoenix.phase = 'walk';
    phoenix.targetId = null;
    if (shooter) {
      shooter.hits = (shooter.hits ?? 0) + 1;
      // Its own counter: wrecking the room's foe is not wrecking a driver, and a
      // leaderboard that added them would flatter whoever farmed the bird.
      shooter.foeWrecks = (shooter.foeWrecks ?? 0) + 1;
    }
    // NO SCORE for a kill. An antagonist is something to survive, not a bag of
    // points: paint on the bird or the ship is counted in `hits`/`foeWrecks` and
    // nowhere else, so the board is the drivers' own racing and combat.
    return;
  }
  if (shooter) {
    shooter.hits = (shooter.hits ?? 0) + 1;
  }
}

/** Advance every ball, break the ones that hit, drop the ones that land. */
/**
 * @param {Room} room
 * @param {number} dt
 * @param {number} nowMs
 */
export function stepShots(room, dt, nowMs) {
  const tick = room.tick;
  room.splats = room.splats.filter(
    (/** @type {any} */ splat) => tick - splat.atTick <= SPLAT_LIFETIME_TICKS,
  );
  const landed = [];
  for (const ball of room.shots) {
    const previousLat = ball.lat;
    const previousLon = ball.lon;
    const speed = Math.hypot(ball.east, ball.north);
    if (speed > 1e-9) {
      const heading = norm360((Math.atan2(ball.east, ball.north) * 180) / Math.PI);
      const [lat, lon] = offset(ball.lat, ball.lon, speed * dt, heading);
      ball.lat = lat;
      ball.lon = lon;
    }
    // The exact constant-acceleration step the solver assumed: the position is
    // advanced by up·dt − ½g·dt² BEFORE gravity changes the speed. Integrating
    // up·dt first leaves a shot a few decimetres high over a second, which is
    // enough to miss a 3.2 m car when the lead was computed to a centimetre.
    ball.altitude += ball.up * dt - 0.5 * SHOT_GRAVITY_MPS2 * dt * dt;
    ball.up -= SHOT_GRAVITY_MPS2 * dt;
    let hit = null;
    // The bird's own balls start inside its body; a ball cannot hit the thing
    // that spat it. The foe is a body in the AIR, not a circle painted on the
    // road, so a ball has to reach its height as well as its shadow: aim assist
    // solves the arc to exactly this point (`aimPoint`), so the paint that
    // scores is the paint that visibly climbed.
    const foe = room.phoenix;
    if (ball.altitude >= -0.3 && ball.shooter !== room.boss && foe?.state === 'aloft') {
      const away = distanceM(ball.lat, ball.lon, foe.lat, foe.lon);
      const rise = ball.altitude - (foe.altitude ?? bossAltitudeM(room.boss));
      if (Math.hypot(away, rise) <= PHOENIX_RADIUS_M) {
        hit = room.boss;
      }
    }
    // And the ship: paint does not sink a battleship. A ball that reaches her
    // hull is ABSORBED — no splat (there is nothing in the room's vocabulary for
    // paint on 30 m of steel), no damage, and no point for the shooter. She is
    // the one target on the water that shooting does nothing to, which is the
    // whole reason a driver can ignore her guns and run for it.
    if (
      ball.altitude >= -0.3 &&
      !hit &&
      ball.shooter !== ARIZONA_ID &&
      arizonaHullHit(ball.lat, ball.lon, ball.altitude)
    ) {
      hit = ARIZONA_ID;
    }
    // A cruiser is a body on the road: paint that reaches one is absorbed. It
    // is checked before the players so a ball cannot pass through the police
    // car to reach the speeder behind it.
    if (ball.altitude >= -0.3 && !hit && ball.shooter !== POLICE_SHOOTER) {
      for (const unit of room.police ?? []) {
        if (Math.abs(ball.altitude - 1.2) > 1.7) {
          continue;
        }
        const away = segmentDistanceM(
          previousLat,
          previousLon,
          ball.lat,
          ball.lon,
          unit.lat,
          unit.lon,
        );
        if (away <= SHOT_HIT_RADIUS_M) {
          hit = POLICE_SHOOTER;
          break;
        }
      }
    }
    if (ball.altitude >= -0.3 && !hit) {
      let nearest = SHOT_HIT_RADIUS_M;
      for (const [id, live] of room.players) {
        if (id === ball.shooter || live.deadAtMs !== null) {
          continue;
        }
        if (Math.abs(ball.altitude - live.player.altitude) > SHOT_HIT_HEIGHT_M) {
          continue;
        }
        const away = segmentDistanceM(
          previousLat,
          previousLon,
          ball.lat,
          ball.lon,
          live.player.lat,
          live.player.lon,
        );
        if (away <= nearest) {
          nearest = away;
          hit = id;
        }
      }
    }
    // A ball's REACH, not just its clock. A shot with nothing to hit used to
    // fly for its whole 1.5 s — about 90 m down a street — and land near the
    // horizon, where its splash is a dot. `SHOT_RANGE_M` is the distance the
    // aim works at and the one a person can see paint land on.
    const flown = speed * ((tick - ball.bornTick) * (TICK_MS / 1000));
    // A shell from the lake crosses 650 m: it cannot share a car's 38 m reach or
    // its 1.5 s clock, or every one of her shots would die over the near shore.
    const fromShip = ball.shooter === ARIZONA_ID;
    // A solved ball carries its own reach: a shot that inherits a fast car's
    // velocity crosses more ground than a 38 m car reach budgets for, and a
    // battleship shell aimed at a lead may need longer than its nominal clock.
    const range =
      Number.isFinite(ball.rangeM) && ball.rangeM > 0
        ? ball.rangeM
        : fromShip
          ? ARIZONA_RANGE_M
          : SHOT_RANGE_M;
    const lifetime =
      Number.isFinite(ball.lifeTicks) && ball.lifeTicks > 0
        ? ball.lifeTicks
        : fromShip
          ? ARIZONA_BALL_TICKS
          : SHOT_LIFETIME_TICKS;
    const expired =
      ball.altitude <= 0 || flown >= range || tick - ball.bornTick >= lifetime;
    if (hit || expired) {
      landed.push([ball.id, ball.shooter, hit, ball.lat, ball.lon]);
    }
  }
  for (const [shotId, shooterId, victimId, lat, lon] of landed) {
    room.shots = room.shots.filter((/** @type {any} */ ball) => ball.id !== shotId);
    if (!victimId) {
      continue;
    }
    if (victimId === room.boss) {
      // No splat: paint in mid-air is not a thing the page can draw, and the
      // scoreboard's health bar is the feedback that matters.
      damagePhoenix(room, shooterId);
      continue;
    }
    if (victimId === ARIZONA_ID) {
      // Absorbed by her hull: nothing to draw, nothing to pay, nothing to break.
      continue;
    }
    if (victimId === POLICE_SHOOTER) {
      // A cruiser is solid but not a score target: the ball is gone, and the
      // shooter gets neither a splat nor a point.
      continue;
    }
    const victim = room.players.get(victimId);
    if (!victim) {
      continue;
    }
    // A bot's paint does not land on a car that has just been seated: the
    // shield is the room's, so every page agrees about it, and it is only
    // against bots — a person's shot, the bird and the ship still land.
    const shooterLive = room.players.get(shooterId);
    if (
      shooterLive?.bot &&
      !victim.bot &&
      room.tick - (victim.seatedTick ?? 0) < SPAWN_SHIELD_TICKS
    ) {
      continue;
    }
    // Every antagonist hurts a driver's score: the bird by strafing, the ship by
    // gunnery, the police by shooting a speeder. A shell off a battleship hits
    // harder than a spit, and a police round hurts less than either.
    const fromPolice = shooterId === POLICE_SHOOTER;
    const fromFoe = shooterId === room.boss || shooterId === ARIZONA_ID || fromPolice;
    const foeDamage = fromPolice
      ? POLICE_SHOT_DAMAGE
      : shooterId === ARIZONA_ID
        ? ARIZONA_SHOT_DAMAGE
        : PHOENIX_SHOT_DAMAGE;
    victim.player.health = Math.max(0, victim.player.health - (fromFoe ? foeDamage : HIT_DAMAGE));
    const wrecked = victim.player.health === 0;
    if (wrecked) {
      victim.deadAtMs = nowMs;
    }
    if (fromFoe) {
      // The whole point of a foe: being hit by it COSTS a point. It cannot go
      // below zero, because a beginner should not be punished into the floor.
      const penalty = fromPolice
        ? POLICE_POINT_PENALTY
        : shooterId === ARIZONA_ID
          ? ARIZONA_POINT_PENALTY
          : PHOENIX_POINT_PENALTY;
      victim.player.score = Math.max(0, victim.player.score - penalty);
    } else {
      const shooter = room.players.get(shooterId);
      if (shooter) {
        shooter.player.score += POINTS_PER_HIT + (wrecked ? POINTS_PER_WRECK : 0);
        shooter.hits = (shooter.hits ?? 0) + 1;
        if (wrecked) {
          shooter.wrecks = (shooter.wrecks ?? 0) + 1;
        }
      }
    }
    room.splats.push({ id: shotId, shooter: shooterId, victim: victimId, lat, lon, atTick: tick });
  }
}

/** A cruiser on the grid, facing the way the street runs. */
/**
 * @param {Room} room
 * @param {number} lat
 * @param {number} lon
 * @param {number} bearing
 */
function policeRecord(room, lat, lon, bearing) {
  room.nextPolice = (room.nextPolice ?? 0) + 1;
  return {
    id: `police-${room.nextPolice}`,
    lat,
    lon,
    bearing,
    speedMph: 0,
    targetId: null,
    /** The shot clock is seeded so the lights are visible before the first round. */
    lastShotTick: room.tick - POLICE_FIRE_TICKS + POLICE_WARN_TICKS,
  };
}

/** Two cruisers behind the grid, facing the way the round will be driven. */
/** @param {Room} room */
export function postPolice(room) {
  room.police = [];
  if (room.route.length < 2) {
    return;
  }
  const start = room.route[0];
  const next = room.route[1];
  const bearing = routeBearing(start, next);
  for (let index = 0; index < POLICE_COUNT; index += 1) {
    const [lat, lon] = offset(
      start.lat,
      start.lon,
      POLICE_POST_BEHIND_M + index * POLICE_POST_GAP_M,
      bearing + 180,
    );
    room.police.push(policeRecord(room, lat, lon, bearing));
  }
}

/** A cruiser joining a pursuit behind the speeder it was sent for. */
/**
 * @param {Room} room
 * @param {any} live
 */
function dispatchPolice(room, live) {
  if (room.police.length >= POLICE_MAX || room.route.length < 2) {
    return;
  }
  const bearing = live.player.bearing;
  const [lat, lon] = offset(
    live.player.lat,
    live.player.lon,
    POLICE_SPAWN_BEHIND_M,
    bearing + 180,
  );
  room.police.push(policeRecord(room, lat, lon, bearing));
}

/**
 * The police's tick: wake for a sustained speeder, chase, and fire from behind.
 *
 * The room has no road class, so the limit is the city's own rather than the
 * page's signed one. That is a deliberate simplification: a cruiser that waits
 * for a 55 mph arterial would never wake on the streets this room builds.
 */
/**
 * @param {Room} room
 * @param {number} dt
 */
export function stepPolice(room, dt) {
  room.police = room.police ?? [];
  if (room.route.length < 2) {
    room.police = [];
    return;
  }
  if (!room.police.length) {
    postPolice(room);
  }
  for (const live of room.players.values()) {
    const speeding =
      live.deadAtMs === null &&
      modeOf(live.player.mode) === 'drive' &&
      live.player.speedMph > POLICE_LIMIT_MPH + POLICE_TOLERANCE_MPH;
    live.speedingTicks = speeding ? (live.speedingTicks ?? 0) + 1 : 0;
  }
  for (const live of room.players.values()) {
    if ((live.speedingTicks ?? 0) < POLICE_SUSTAIN_TICKS) {
      continue;
    }
    const covered = room.police.some(
      (/** @type {any} */ unit) =>
        distanceM(unit.lat, unit.lon, live.player.lat, live.player.lon) <=
        POLICE_DISPATCH_M,
    );
    if (!covered) {
      dispatchPolice(room, live);
    }
  }
  for (const unit of room.police) {
    const target = unit.targetId ? room.players.get(unit.targetId) : null;
    if (
      !target ||
      target.deadAtMs !== null ||
      (target.speedingTicks ?? 0) < POLICE_SUSTAIN_TICKS
    ) {
      unit.targetId = null;
    }
    if (!unit.targetId) {
      let best = null;
      for (const live of room.players.values()) {
        if (
          (live.speedingTicks ?? 0) < POLICE_SUSTAIN_TICKS ||
          modeOf(live.player.mode) !== 'drive'
        ) {
          continue;
        }
        const away = distanceM(
          unit.lat,
          unit.lon,
          live.player.lat,
          live.player.lon,
        );
        if (away > POLICE_ENGAGE_M) {
          continue;
        }
        if (!best || away < best.away) {
          best = { id: live.player.id, away };
        }
      }
      unit.targetId = best?.id ?? null;
    }
  }
  for (const unit of room.police) {
    const target = unit.targetId ? room.players.get(unit.targetId) : null;
    if (!target) {
      unit.speedMph = Math.max(0, unit.speedMph - POLICE_BRAKE_MPH_PER_SEC * dt);
      continue;
    }
    const away = distanceM(unit.lat, unit.lon, target.player.lat, target.player.lon);
    const desired = bearingTo(unit.lat, unit.lon, target.player.lat, target.player.lon);
    const turn = Math.max(
      -POLICE_TURN_DEG_PER_SEC * dt,
      Math.min(
        POLICE_TURN_DEG_PER_SEC * dt,
        ((desired - unit.bearing + 540) % 360) - 180,
      ),
    );
    unit.bearing = norm360(unit.bearing + turn);
    const want = away > POLICE_HOLD_M ? POLICE_CHASE_MPH : 0;
    const rate =
      want > unit.speedMph ? POLICE_ACCEL_MPH_PER_SEC : POLICE_BRAKE_MPH_PER_SEC;
    unit.speedMph += Math.max(
      -rate * dt,
      Math.min(rate * dt, want - unit.speedMph),
    );
    if (unit.speedMph > 0.2 && away > POLICE_HOLD_M) {
      const travel = Math.min(
        away - POLICE_HOLD_M,
        unit.speedMph * 0.44704 * dt,
      );
      const [lat, lon] = offset(unit.lat, unit.lon, travel, unit.bearing);
      unit.lat = lat;
      unit.lon = lon;
    }
    if (
      away <= POLICE_FIRE_M &&
      angleDelta(unit.bearing, desired) < 25 &&
      room.tick - unit.lastShotTick >= POLICE_FIRE_TICKS
    ) {
      const from = { lat: unit.lat, lon: unit.lon, altitude: MUZZLE_HEIGHT_M };
      const contact = {
        lat: target.player.lat,
        lon: target.player.lon,
        altitude: target.player.altitude,
        velocity: playerVelocity(target),
      };
      const own = {
        east: unit.speedMph * 0.44704 * Math.sin(deg(unit.bearing)),
        north: unit.speedMph * 0.44704 * Math.cos(deg(unit.bearing)),
        up: 0,
      };
      const solution = solveAt(
        from,
        contact,
        own,
        POLICE_SHOT_SPEED_MPS,
        POLICE_REACH_M / POLICE_SHOT_SPEED_MPS + 0.2,
      );
      if (solution) {
        unit.lastShotTick = room.tick;
        pushBall(room, {
          shooter: POLICE_SHOOTER,
          from,
          solution,
          shooterVelocity: own,
          rangeM: POLICE_REACH_M,
          lifeTicks:
            Math.ceil(
              POLICE_REACH_M / POLICE_SHOT_SPEED_MPS / (TICK_MS / 1000),
            ) + 8,
        });
      }
    }
  }
  if (room.shots.length > 96) {
    room.shots.splice(0, room.shots.length - 96);
  }
}

/** A bot's seat: the record `enter` builds, plus the brain's own state. */
/**
 * @param {Room} room
 * @param {number} index
 * @param {number} nowMs
 */
function seatBot(room, index, nowMs) {
  const [start, next] = room.route;
  const id = `${BOT_PREFIX}${index + 1}`;
  if (room.players.has(id) || !start || !next) {
    return room.players.get(id) ?? null;
  }
  const bearing = routeBearing(start, next);
  const [lat, lon] = offset(
    start.lat,
    start.lon,
    BOT_POST_BEHIND_M + index * BOT_POST_GAP_M,
    bearing + 180,
  );
  const player = playerRecord(
    id,
    BOT_NAMES[index % BOT_NAMES.length],
    lat,
    lon,
    bearing,
    'drive',
  );
  room.players.set(id, {
    player,
    // No token and no identity: a bot cannot be resumed and is never reported.
    resumeToken: null,
    key: null,
    input: defaultInput(),
    steer: 0,
    lastSeenMs: nowMs,
    lastShot: null,
    deadAtMs: null,
    seatedTick: room.tick,
    // The barrel is freed from the nose: a bot aims, it does not just point.
    aimed: true,
    turret: bearing,
    lock: null,
    lockPrefer: 'near',
    autoFire: false,
    hopMps: 0,
    jumpHeld: false,
    // `accruePlay` is a no-op on a null start: a bot is not a session.
    connectedSinceMs: null,
    playedMs: 0,
    hits: 0,
    wrecks: 0,
    foeWrecks: 0,
    shots: 0,
    reported: null,
    // A seat is also a pace: identical bots on an identical line would be one
    // car drawn three times, so each seat drives its level a little harder.
    bot: { waypoint: 0, stuckTicks: 0, nextFireTick: 0, bias: 1 - index * 0.05 },
  });
  return room.players.get(id);
}

/**
 * Seat, drop and re-level the room's opponents, once per join and per tick.
 *
 * The wanted count is `BOT_ROOM_CARS` minus the humans, so the field shrinks as
 * people arrive and grows again when they leave. Ids are stable (`bot-1`…), so a
 * room at its ordinary size seats and drops nobody: this is a comparison per
 * tick, not a spawn.
 *
 * `room.botLevel` is read here as well as at seat time, which is what makes a
 * difficulty change apply to the cars already on the street.
 */
/**
 * @param {Room} room
 * @param {number} [nowMs]
 */
export function syncBots(room, nowMs = Date.now()) {
  if (!room.botsEnabled) {
    return 0;
  }
  // No street, no opponents; an empty room does not race itself.
  if (room.route.length < 2 || humanCount(room) === 0) {
    for (let index = 0; index < BOT_MAX; index += 1) {
      room.players.delete(`${BOT_PREFIX}${index + 1}`);
    }
    return 0;
  }
  const wanted = botTargetFor(humanCount(room));
  for (let index = wanted; index < BOT_MAX; index += 1) {
    room.players.delete(`${BOT_PREFIX}${index + 1}`);
  }
  for (let index = 0; index < wanted; index += 1) {
    seatBot(room, index, nowMs);
  }
  return wanted;
}

/** Change the street's difficulty; the next seat and the next tick both read it. */
/**
 * @param {Room} room
 * @param {unknown} level
 */
export function setBotLevel(room, level) {
  room.botLevel = botLevelOf(level);
  return room.botLevel;
}

/**
 * One bot's input for this tick.
 *
 * The rules are the ones a person drives by, written down: look at the street a
 * car's length or two ahead, put the wheel where the street goes, price the
 * speed off the corner, and shoot the nearest car the room's own shell can
 * actually reach (the same `solveAt` the police use). Difficulty is four
 * numbers — pace, corner caution, look-ahead and trigger cadence — so a rookie
 * and an ace are the same driver at different volumes rather than two AIs.
 *
 * A bot has no `wall` veto because only a page can see a building. It follows
 * the route, which is the street the page built, so it stays on the tarmac in
 * practice; the same compromise the police cruisers already live by.
 */
/**
 * @param {Room} room
 * @param {any} live
 * @param {number} dt
 */
function stepBot(room, live, dt) {
  const input = live.input;
  const bot = live.bot;
  const profile = BOT_LEVELS[botLevelOf(room.botLevel)];
  input.seq += 1;
  input.throttle = false;
  input.brake = false;
  input.steering = 0;
  input.fire = false;
  input.aim = null;
  input.auto = false;
  input.prefer = 'near';
  if (live.deadAtMs !== null || room.route.length < 2) {
    return;
  }
  const player = live.player;
  const route = room.route;

  // 1. Everything the car has already driven through is behind it.
  for (let guard = 0; guard < 8; guard += 1) {
    const at = route[bot.waypoint % route.length];
    if (distanceM(player.lat, player.lon, at.lat, at.lon) > BOT_REACH_M) {
      break;
    }
    bot.waypoint += 1;
  }

  // 2. Steer for the first point far enough ahead that the corner is readable.
  let target = null;
  for (let ahead = 1; ahead <= 6; ahead += 1) {
    const at = route[(bot.waypoint + ahead) % route.length];
    if (distanceM(player.lat, player.lon, at.lat, at.lon) >= profile.lookaheadM) {
      target = at;
      break;
    }
  }
  target ??= route[bot.waypoint % route.length];
  const error =
    ((bearingTo(player.lat, player.lon, target.lat, target.lon) - player.bearing + 540) % 360) -
    180;
  input.steering = Math.min(Math.max(error / profile.turnFullDeg, -1), 1);

  // 3. The room's yaw eases with speed, so the fast part of the street is the
  //    straight part: a full lock is what costs the pace, not the throttle.
  const wantMph = Math.max(
    BOT_MIN_MPH,
    MAX_SPEED_MPH * profile.pace * bot.bias * (1 - profile.corner * Math.abs(input.steering)),
  );
  input.brake = player.speedMph > wantMph + 14 || (Math.abs(error) > 75 && player.speedMph > 35);
  input.throttle = !input.brake && player.speedMph < wantMph - 3;

  // 4. A bot pinned by a stopped car holds the throttle; past a second it
  //    tries the other way. The room turns only while rolling, so this is a
  //    nudge rather than a reverse gear.
  bot.stuckTicks = player.speedMph < 2 && input.throttle ? bot.stuckTicks + 1 : 0;
  if (bot.stuckTicks > BOT_STUCK_TICKS) {
    input.steering *= -1;
    bot.stuckTicks = 0;
  }

  // 5. Combat rides the room's own solver: lead the target, then pull the
  //    trigger on the level's cadence. `fireShots` still owns the cooldown.
  let best = null;
  for (const other of room.players.values()) {
    if (other === live || other.deadAtMs !== null) {
      continue;
    }
    if (Math.abs(other.player.altitude - player.altitude) > SHOT_HIT_HEIGHT_M) {
      continue;
    }
    const away = distanceM(player.lat, player.lon, other.player.lat, other.player.lon);
    if (away > profile.rangeM + 12) {
      continue;
    }
    if (!best || away < best.away) {
      best = { live: other, away };
    }
  }
  if (!best) {
    return;
  }
  const solution = solveAt(
    {
      lat: player.lat,
      lon: player.lon,
      altitude: player.altitude + MUZZLE_HEIGHT_M,
    },
    {
      lat: best.live.player.lat,
      lon: best.live.player.lon,
      altitude: best.live.player.altitude,
      velocity: playerVelocity(best.live),
    },
    playerVelocity(live),
    SHOT_SPEED_MPS,
    3,
  );
  if (!solution) {
    return;
  }
  input.aim = solution.headingDeg;
  if (best.away <= profile.rangeM && room.tick >= bot.nextFireTick) {
    input.fire = true;
    bot.nextFireTick = room.tick + profile.fireTicks;
  }
}

/**
 * The countdown past the corridor's edge, and the hand that brings a car back.
 *
 * Being outside is allowed for `MAP_MARGIN_M` of drift, because a fast step or
 * a slide can carry a car over a line it then steers away from. Every tick a
 * car is outside, its row carries `edgeMs`: the HUD's countdown, and the room's
 * own clock. When it reaches zero the car is placed on the edge and stopped —
 * the map returns the car, rather than the car having to find the map.
 */
/**
 * @param {Room} room
 * @param {number} nowMs
 */
export function stepMapEdges(room, nowMs) {
  const onStreet = room.route.length >= 2;
  const radius = room.mapRadiusM ?? MAP_RADIUS_M;
  for (const live of room.players.values()) {
    if (!onStreet || live.deadAtMs !== null) {
      live.outsideSinceMs = null;
      delete live.player.edgeMs;
      continue;
    }
    const away = routeAwayM(room.route, live.player.lat, live.player.lon);
    // The corridor's own projection can land a hair outside the number it came
    // from; half a metre of tolerance keeps a car placed ON the edge inside it.
    if (away <= radius + 0.5) {
      live.outsideSinceMs = null;
      delete live.player.edgeMs;
      continue;
    }
    live.outsideSinceMs ??= nowMs;
    const left = MAP_RETURN_MS - (nowMs - live.outsideSinceMs);
    if (left <= 0) {
      const back = clampToRoute(room.route, live.player.lat, live.player.lon, radius);
      live.player.lat = back.lat;
      live.player.lon = back.lon;
      live.player.speedMph = 0;
      live.outsideSinceMs = null;
      delete live.player.edgeMs;
      continue;
    }
    // Whole milliseconds: the page re-renders on the 20 Hz tick, not per odd
    // fraction, and a countdown is read in seconds anyway.
    live.player.edgeMs = Math.max(0, Math.round(left));
  }
}

/** @param {Room} room */
export function updateCheckpoints(room) {
  if (room.route.length < 3) {
    return;
  }
  const checkpoints = checkpointIndices(room.route);
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null || modeOf(live.player.mode) !== 'drive') {
      continue;
    }
    const index = checkpoints[Math.min(live.player.checkpoint, checkpoints.length - 1)];
    const point = room.route[index];
    if (!point) {
      continue;
    }
    if (distanceM(live.player.lat, live.player.lon, point.lat, point.lon) <= CHECKPOINT_RADIUS_M) {
      live.player.checkpoint += 1;
      if (live.player.checkpoint >= checkpoints.length) {
        live.player.lap += 1;
        live.player.score += LAP_POINTS;
        live.player.checkpoint = 0;
        const [start, next] = room.route;
        if (start && next) {
          live.player.lat = start.lat;
          live.player.lon = start.lon;
          live.player.bearing = routeBearing(start, next);
          live.player.speedMph = 0;
        }
      }
    }
  }
}

/**
 * One fixed 50 ms step of the whole room.
 *
 * `onRemoved` is how a host hears about an eviction: the player record leaves
 * the room here, and the last of its session has to be reported before the
 * record is gone. A test calls this with two arguments and pays nothing.
 */
/**
 * @param {Room} room
 * @param {number} nowMs
 * @param {((id: string, live: any) => void) | null} [onRemoved]
 */
export function stepRoom(room, nowMs, onRemoved = null) {
  room.tick += 1;
  const dt = TICK_MS / 1000;
  // The opponents' field follows the human count, and their brains run before
  // the room moves anyone: an input is what `stepRoom` reads, whoever wrote it.
  syncBots(room, nowMs);
  for (const live of room.players.values()) {
    if (live.bot) {
      stepBot(room, live, dt);
    }
  }
  for (const [id, live] of room.players) {
    // Play is credited up to the last CONTACT, not to now: a laptop that fell
    // asleep or a socket that died still occupies its car for the 15 s grace
    // window, and that is not time anybody spent driving. The page sends an
    // input every 33 ms, so an active car loses at most one interval.
    accruePlay(live, Math.min(nowMs, live.lastSeenMs));
    // A bot has no socket to lose: `syncBots` is its lifetime, not this clock.
    if (!live.bot && nowMs - live.lastSeenMs > GRACE_MS) {
      room.players.delete(id);
      if (room.ownerId === id) {
        room.ownerId = humanOwner(room);
      }
      onRemoved?.(id, live);
    }
  }
  for (const live of room.players.values()) {
    if (live.deadAtMs !== null) {
      if (nowMs - live.deadAtMs >= RESPAWN_MS) {
        live.player.health = 100;
        live.player.altitude = modeOf(live.player.mode) === 'fly' ? FLY_START_ALT_M : 0;
        live.hopMps = 0;
        live.player.pitch = 0;
        live.player.roll = 0;
        const [start, next] = room.route;
        if (start) {
          live.player.lat = start.lat;
          live.player.lon = start.lon;
          live.player.bearing = routeBearing(start, next);
        }
        live.seatedTick = room.tick;
        live.deadAtMs = null;
      } else {
        continue;
      }
    }
    const mode = modeOf(live.player.mode);
    const ceiling = mode === 'fly' ? FLY_MAX_SPEED_MPH : MAX_SPEED_MPH;
    // The page saw a building in the way (see `WALL_TURN_DEG_PER_SEC`): hold
    // the car where it is, keep its speed at zero, and let the wheel answer so
    // the driver can steer out of the corner it refused to enter. A flier is
    // never vetoed — it is over the roofs.
    if (mode === 'drive' && live.input.wall) {
      live.player.speedMph = 0;
      live.steer = steerToward(live.steer, live.input.steering, dt);
      live.player.bearing = norm360(
        live.player.bearing + live.steer * WALL_TURN_DEG_PER_SEC * dt,
      );
      continue;
    }
    const speed = integrateTo(
      live.player.speedMph,
      live.input.throttle,
      live.input.brake,
      dt,
      ceiling,
    );
    const mps = speed * 0.44704;
    // A flier's Up/Down trims the NOSE, and the nose is what climbs: elevation
    // is a consequence of attitude and airspeed, not a second axis.
    live.player.pitch =
      mode === 'fly' ? trimPitch(live.player.pitch, live.input.rise, live.input.lower, dt) : 0;
    if (mode === 'fly') {
      live.player.altitude = climbFromPitch(live.player.altitude, live.player.pitch, mps, dt);
    } else {
      // A car's altitude is its hop, and nothing higher: a car that arrives from
      // the air (a mode switch, a respawn) starts on the road rather than
      // falling from where the plane was.
      if (live.player.altitude > JUMP_HEIGHT_M) {
        live.player.altitude = 0;
        live.hopMps = 0;
      }
      // The kicker is a PRESS, not a hold: a held button must not relaunch the
      // car the instant it lands.
      const pressed = Boolean(live.input.jump) && !live.jumpHeld;
      live.jumpHeld = Boolean(live.input.jump);
      if (pressed && live.player.altitude <= 0 && Math.abs(speed) >= JUMP_MIN_MPH) {
        live.hopMps = JUMP_LAUNCH_MPS;
      }
      const hop = stepHop(live.player.altitude, live.hopMps, dt);
      live.player.altitude = hop.altitude;
      live.hopMps = hop.climbMps;
    }
    live.steer = steerToward(live.steer, live.input.steering, dt);
    const yaw = live.steer * YAW_DEG_PER_SEC * yawShare(mps) * (mps > 0 ? 1 : 0);
    // The bank follows the turn the room ACTUALLY makes, not the wheel: a plane
    // at speed leans into its turn, and one crawling stays level.
    live.player.roll = mode === 'fly' ? bankOf(yaw, mps) : 0;
    live.player.bearing = norm360(live.player.bearing + yaw * dt);
    const travel = norm360(live.player.bearing - slipDeg(live.steer, mps));
    const [lat, lon] = offset(live.player.lat, live.player.lon, mps * dt, travel);
    // The room's cars are solid to each other. Only a step that ENTERS another
    // car is refused (see `CAR_CLEAR_M`): every car is seated at the route head,
    // so a rule against overlap would pin the whole grid where it spawned.
    let free = true;
    if (mode === 'drive') {
      for (const [otherId, other] of room.players) {
        if (
          otherId === live.player.id ||
          modeOf(other.player.mode) !== 'drive' ||
          other.player.health <= 0
        ) {
          continue;
        }
        const wasClear =
          metresBetween(live.player.lat, live.player.lon, other.player.lat, other.player.lon) >
          CAR_CLEAR_M;
        const nowClose = metresBetween(lat, lon, other.player.lat, other.player.lon) <= CAR_CLEAR_M;
        if (wasClear && nowClose) {
          free = false;
          break;
        }
      }
    }
    if (free) {
      // The map ends at its corridor edge. A step past the shoulder keeps its
      // tangential part (the car slides along the edge) and loses the rest;
      // inside the shoulder an overshoot is allowed, so the countdown has
      // something to count.
      const radius = room.mapRadiusM ?? MAP_RADIUS_M;
      const edge =
        room.route.length >= 2
          ? clampToRoute(room.route, lat, lon, radius + MAP_MARGIN_M)
          : { lat, lon };
      live.player.lat = edge.lat;
      live.player.lon = edge.lon;
      live.player.speedMph = speed;
    } else {
      // Stopped against a car, not deleted: the pose holds, the throttle stays
      // with the press, and the next step is free the moment that car moves.
      live.player.speedMph = 0;
    }
  }
  stepMapEdges(room, nowMs);
  updateCheckpoints(room);
  stepPhoenix(room, dt);
  // The ship aims after the cars have moved this tick, so a turret leads where a
  // player IS rather than where they were a frame ago.
  stepArizona(room, dt);
  // The police aim after the cars move, like the ship: a cruiser's shot leads
  // the speeder it is behind this tick, not last tick's pose.
  stepPolice(room, dt);
  // The turret is stepped AFTER the foe moves, so an auto lock aims at the bird
  // where it is this tick rather than where it was.
  for (const live of room.players.values()) {
    stepTurret(room, live, dt);
  }
  fireShots(room);
  stepShots(room, dt, nowMs);
  stepMatch(room);
}

/**
 * The wire snapshot the page draws, sorted the way the scoreboard is.
 *
 * No `route`: see the file's header for what that cost, and `world()` for the
 * one message that still carries it.
 */
/**
 * @param {Room} room
 * @param {{ withHost?: boolean }} [options]
 */
export function snapshot(room, { withHost = false } = {}) {
  const players = [...room.players.values()]
    .map((live) => {
      const row = { ...live.player };
      // A bot is a player row with a flag, so a scoreboard can say so instead of
      // presenting an opponent as a person. It rides only on the rows that are
      // bots: a human row is unchanged, and the tick's byte budget pays nothing
      // for the common case.
      if (live.bot) {
        row.bot = true;
      }
      // The turret and the lock ride only when they say something a page cannot
      // infer — a barrel on the nose IS the bearing, and most cars never aim
      // their gun. A full room's tick has an 8 KB budget (`cost.test.mjs`), so
      // the two fields that would repeat the bearing on every car, every tick,
      // are spent only where they mean something.
      if (live.lock) {
        row.lock = live.lock;
      }
      const turret = Math.round(live.turret * 10) / 10;
      if (angleDelta(turret, live.player.bearing) >= 0.06) {
        row.turret = turret;
      }
      return row;
    })
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.lap - left.lap ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  const foe = phoenixRow(room);
  if (foe) {
    players.push(foe);
  }
  /** @type {Record<string, any>} */
  const body = {
    kind: 'snapshot',
    /** The boundary in force, so the page draws the ring the room enforces. */
    map: mapRow(room),
    tick: room.tick,
    players,
    match: matchRow(room),
    shots: room.shots.map((/** @type {any} */ ball) => ({
      id: ball.id,
      shooter: ball.shooter,
      lat: ball.lat,
      lon: ball.lon,
      altitude: ball.altitude,
    })),
    splats: room.splats.map((/** @type {any} */ splat) => ({
      id: splat.id,
      shooter: splat.shooter,
      victim: splat.victim,
      lat: splat.lat,
      lon: splat.lon,
      ageMs: (room.tick - splat.atTick) * TICK_MS,
    })),
    police: (room.police ?? []).map((/** @type {any} */ unit) => ({
      id: unit.id,
      lat: unit.lat,
      lon: unit.lon,
      bearing: unit.bearing,
      speedMph: unit.speedMph,
    })),
  };
  // The owner is a rare change, not a per-tick fact: a full room's 8 KB tick
  // cannot spend twenty bytes on an id that only moves when its player leaves.
  // A joiner's world always carries it; a tick carries it when it moves.
  if (withHost || room.ownerId !== room.hostSent) {
    body.host = room.ownerId ?? null;
    if (!withHost) {
      room.hostSent = room.ownerId ?? null;
    }
  }
  // The undo window is drawn by every page (the ghost edge), not just the host:
  // its old size and its deadline ride once, then only when they change.
  const undo = room.mapUndo
    ? { radiusM: room.mapUndo.radiusM, untilMs: room.mapUndo.atMs + MAP_UNDO_MS }
    : null;
  const undoKey = undo ? `${Math.round(undo.radiusM)}:${undo.untilMs}` : null;
  if (withHost || undoKey !== room.undoSent) {
    body.undo = undo;
    if (!withHost) {
      room.undoSent = undoKey;
    }
  }
  return body;
}

/** The joiner's world: a snapshot plus the route the ticks will not repeat. */
/** @param {Room} room */
export function world(room) {
  return {
    ...snapshot(room, { withHost: true }),
    route: room.route.map((point) => ({ lat: point.lat, lon: point.lon })),
  };
}

/**
 * The lobby's read: who is here and how they came in.
 *
 * Sorted by name so two reads of one room are one document (the shell's rule),
 * and it carries no resume token — this is a public read.
 */
/**
 * A downsampled street for the lobby's corridor sketch.
 *
 * The lobby draws the corridor as a round-capped stroke of the radius, so it
 * needs the line rather than every sample: 24 points keep a winding street's
 * shape and keep the public read small. `null` before a street exists.
 */
/** @param {Point[]} route */
function previewPath(route) {
  if (!Array.isArray(route) || route.length < 2) {
    return null;
  }
  const step = Math.max(1, Math.ceil(route.length / 24));
  /** @type {number[][]} */
  const out = [];
  for (let index = 0; index < route.length; index += step) {
    const point = route[index];
    out.push([Number(point.lat.toFixed(5)), Number(point.lon.toFixed(5))]);
  }
  const last = route[route.length - 1];
  const end = out[out.length - 1];
  if (end[0] !== Number(last.lat.toFixed(5)) || end[1] !== Number(last.lon.toFixed(5))) {
    out.push([Number(last.lat.toFixed(5)), Number(last.lon.toFixed(5))]);
  }
  return out;
}

/** @param {Room} room */
export function statusBody(room) {
  const players = [...room.players.values()]
    .map((live) => ({
      name: live.player.name,
      mode: live.player.mode,
      altitude: live.player.altitude,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const map = mapRow(room);
  return {
    room: 'free-for-all',
    /** Which difficulty the street's opponents are driving at, and how many. */
    bots: { level: botLevelOf(room.botLevel), count: botCount(room) },
    /**
     * The boundary the snapshot carries, plus the line the lobby strokes it
     * around. The path rides only on this read: the tick stays lean.
     */
    map: map ? { ...map, path: previewPath(room.route) } : null,
    /** The one player who may resize the map, and the name to ask for. */
    host: room.ownerId ?? null,
    hostName: room.ownerId ? (room.players.get(room.ownerId)?.player.name ?? null) : null,
    players,
    route: room.route.length,
    tick: room.tick,
    match: matchRow(room),
    /** The host's full round length, quoted by the lobby before any round. */
    roundMs: (room.matchTicks || MATCH_TICKS) * TICK_MS,
  };
}

/**
 * The room's clock and its subscribers.
 *
 * The tick advances the simulation whether or not anyone is listening (a lap
 * timer must not stop because a tab was hidden), and `subscribe` hands every
 * tick's JSON to each connection — one serialisation per tick, not one per
 * player.
 */
export class RoomHub {
  /**
   * @param {{
   *   tickMs?: number,
   *   now?: () => number,
   *   botLevel?: string,
   *   bots?: boolean,
   *   radiusMiles?: number,
   *   matchTicks?: number,
   *   room?: Room,
   *   stats?: StatsSource | null,
   * }} [options]
   */
  constructor({
    tickMs = TICK_MS,
    now = Date.now,
    botLevel = BOT_DEFAULT_LEVEL,
    bots = false,
    radiusMiles = 5,
    matchTicks = MATCH_TICKS,
    room = createRoom({ botLevel, bots, radiusMiles, matchTicks }),
    stats = null,
  } = {}) {
    this.tickMs = tickMs;
    this.now = now;
    this.room = room;
    /** A `StatsStore`, or null for a room whose host keeps no record. */
    this.stats = stats;
    this.listeners = new Set();
    this.timer = null;
    /** The route array the last message carried: never send one twice. */
    this.routeSent = null;
  }

  start() {
    if (this.timer) {
      return this;
    }
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Whatever the room knows right now is the last chance to write it down:
    // a SIGTERM must not throw away a session that is still being driven.
    const nowMs = this.now();
    for (const live of this.room.players.values()) {
      accruePlay(live, nowMs);
      this.flushPlayer(live);
    }
    // A provider may be a lazy store: close only one that has been opened,
    // rather than opening one just to close it.
    closeStatsSource(this.stats);
  }

  tick() {
    const was = this.room.match?.state;
    stepRoom(this.room, this.now(), (_id, live) => this.flushPlayer(live));
    if (was === 'live' && this.room.match?.state === 'ended') {
      // The round's points are about to be wiped for the next one, so this is
      // the last moment they can reach a player's record. A match is five
      // minutes of somebody's evening; the leaderboard has to see it.
      const nowMs = this.now();
      for (const live of this.room.players.values()) {
        accruePlay(live, nowMs);
        this.flushPlayer(live);
      }
    }
    const body = this.snapshotJson();
    for (const listener of this.listeners) {
      try {
        listener(body);
      } catch {
        /* one dead socket must not stop the room */
      }
    }
  }

  /** @param {(body: string) => void} listener */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * @param {any} join
   * @param {string | null} [key]
   */
  enter(join, key = null) {
    return enter(this.room, join, this.now(), key);
  }

  /** A route offered for the round after this one; false while one is live. */
  /**
   * @param {any} route
   * @param {{ radiusMiles?: unknown }} [options]
   */
  offerRoute(route, options = {}) {
    return provideRoute(this.room, route, options);
  }

  /** Resize the live map; every car is pulled into the new corridor at once. */
  /**
   * @param {string} id
   * @param {number} radiusMiles
   */
  setMapRadius(id, radiusMiles) {
    return setMapRadius(this.room, radiusMiles, id, this.now());
  }

  /** Take back the host's last resize while its ten-second window is open. */
  /** @param {string} id */
  undoMapRadius(id) {
    return undoMapRadius(this.room, id, this.now());
  }

  /**
   * @param {string} id
   * @param {any} message
   */
  input(id, message) {
    applyInput(this.room, id, message, this.now());
  }

  /** @param {string} id */
  leave(id) {
    leave(this.room, id, this.now());
    this.flushPlayer(this.room.players.get(id));
  }

  /**
   * Report the part of a session that has not been reported yet.
   *
   * Called on leave, on eviction, on shutdown — all of which can happen twice
   * for one car, which is why the report is a delta and `reported` is advanced
   * whether or not the store accepted it: a broken disk must not turn one
   * evening into two on the next successful write.
   */
  /** @param {any} live */
  flushPlayer(live) {
    // A provider is opened only when there is a session worth reporting, which
    // keeps the server's stats file untouched until the room really has one.
    const store = resolveStats(this.stats);
    // A bot's evening is the room's, not a leaderboard's.
    if (!live || live.bot || !store) {
      return;
    }
    const now = sessionOf(live, this.room);
    const pending = pendingSession(live, now);
    live.reported = now;
    store.record(pending);
  }

  /**
   * A tick's body, carrying the route only on the tick where it is new.
   *
   * A room with a replaced route (the first player to bring a street arrived
   * after someone was already seated) heals itself here: the change is detected
   * by the array's identity, so it costs one comparison per tick and nothing
   * per listener — the body is still serialised exactly once.
   */
  snapshotJson() {
    const fresh = this.room.route !== this.routeSent;
    this.routeSent = this.room.route;
    return JSON.stringify(fresh ? world(this.room) : snapshot(this.room));
  }

  /** The joiner's first message body, which always carries the route. */
  worldJson() {
    this.routeSent = this.room.route;
    return JSON.stringify(world(this.room));
  }

  statusJson() {
    return JSON.stringify(statusBody(this.room));
  }
}

/**
 * Wire a room onto an http server: `GET /room/status` plus a websocket upgrade
 * on `path`.
 *
 * The first text frame must be the join (the page sends it from the socket's
 * `open`), and everything after it is input or leave. The hello carries the
 * room's current world — cars AND route, so a joiner draws the street and the
 * other cars before the next tick — and no later message repeats the route.
 *
 * `keyOf(request)` is the host's identity read (a cookie, in `server.mjs`), and
 * it is deliberately not part of the wire: the page sends a name, and who it is
 * is the host's answer, not the page's claim.
 */
/**
 * @param {import('node:http').Server} server
 * @param {RoomHub} hub
 * @param {{ path?: string, keyOf?: ((request: any) => string | null) | null }} [options]
 */
export function attachRoom(server, hub, { path = '/room', keyOf = null } = {}) {
  // Attaching a room RUNS it. A host that mounts a room and forgets this one
  // line seats every joiner and then never sends a snapshot — a lobby that
  // looks connected and cannot move a car. `start()` is idempotent.
  hub.start();
  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url ?? '/', 'http://room').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== path) {
      socket.destroy();
      return;
    }
    /** @type {{ id: string | null, unsubscribe: (() => void) | null, welcomed: boolean, windowStartMs: number, inputs: number }} */
    const state = { id: null, unsubscribe: null, welcomed: false, windowStartMs: 0, inputs: 0 };
    // The handlers below are closures created before the null guard, so they
    // cannot see its narrowing; they only run once the upgrade succeeded.
    /** @type {any} */
    const connection = acceptWebSocket(request, socket, {
      onText: (text) => {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (!state.welcomed) {
          if (message?.kind !== 'join') {
            connection.close(1008, 'join first');
            return;
          }
          const entered = hub.enter(message, keyOf ? keyOf(request) : null);
          if (!entered) {
            connection.close(1013, 'the room is full');
            return;
          }
          state.id = entered.id;
          state.welcomed = true;
          connection.send(
            JSON.stringify({
              kind: 'hello',
              playerId: entered.id,
              resumeToken: entered.resumeToken,
              world: JSON.parse(hub.worldJson()),
            }),
          );
          state.unsubscribe = hub.subscribe((body) => connection.send(body));
          return;
        }
        if (message?.kind === 'input') {
          // A socket that talks faster than four times the page's own pace is
          // not a page. Closing it is the least disruptive answer: dropping the
          // messages instead would leave a client that looks connected and
          // never moves, which is harder to understand than a disconnect.
          const nowMs = hub.now();
          if (nowMs - state.windowStartMs >= INPUT_WINDOW_MS) {
            state.windowStartMs = nowMs;
            state.inputs = 0;
          }
          state.inputs += 1;
          if (state.inputs > INPUTS_PER_WINDOW) {
            connection.close(1008, 'too many inputs');
            return;
          }
          if (state.id) {
            hub.input(state.id, message);
          }
        } else if (message?.kind === 'route') {
          // The rotation's other half: a room between maps takes the first
          // street offered. While a street is live this is a no-op, so a page
          // that re-sends its own route every tick costs a comparison.
          hub.offerRoute(message.route, { radiusMiles: message.radiusMiles });
        } else if (message?.kind === 'map') {
          // A live resize is as expensive as an input (it walks the route for
          // every car), so it shares the input window rather than getting a
          // second, looser budget of its own.
          const nowMs = hub.now();
          if (nowMs - state.windowStartMs >= INPUT_WINDOW_MS) {
            state.windowStartMs = nowMs;
            state.inputs = 0;
          }
          state.inputs += 1;
          if (state.inputs > INPUTS_PER_WINDOW) {
            connection.close(1008, 'too many inputs');
            return;
          }
          const id = state.id;
          if (id) {
            if (message.undo === true) {
              hub.undoMapRadius(id);
            } else {
              hub.setMapRadius(id, message.radiusMiles);
            }
          }
        } else if (message?.kind === 'leave' && state.id) {
          hub.leave(state.id);
        }
      },
      onClose: () => {
        state.unsubscribe?.();
        state.unsubscribe = null;
        if (state.id) {
          hub.leave(state.id);
        }
      },
    });
    if (!connection) {
      return;
    }
    // Bytes that arrived with the handshake are the first frames, not garbage.
    if (head?.length) {
      connection.consume(head);
    }
  });
}
