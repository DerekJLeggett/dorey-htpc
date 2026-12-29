use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[path = "road_contacts.rs"]
mod road_contacts;
#[path = "race_driver.rs"]
mod race_driver;
#[path = "room_sandbox.rs"]
mod room_sandbox;

const DEFAULT_PORT: u16 = 8782;
const TICK_MS: u64 = 50;
const GRACE: Duration = Duration::from_secs(15);
const MAX_PLAYERS: usize = 24;
/// The room's speed ceiling, which is the drive PAGE's own `DRIVE.maxMph`.
///
/// It was 55 while a solo drive allowed 120, so a free-for-all stopped where the
/// single-player car did not (reported 2026-12-02: "free for all is still
/// limited to 55mph"). The acceleration, braking and coasting rates beside it
/// are already the page's numbers (20 / 42 / 7 in `drive.util.ts`), so the
/// ceiling was the one constant that lagged. Keep all four in step, or a pedal
/// will feel different in a room.
const MAX_SPEED_MPH: f64 = 120.0;
/// The room's FLYING ceiling, and the band a flier lives in.
///
/// Flying is a MODE on the same room rather than a second server: one
/// scoreboard, one route, one set of sockets, and a plane and a car see each
/// other without a second lobby. A flier never scores a checkpoint (it is not
/// on the road), but paint crosses modes: a plane that comes down inside the
/// ball's reach can paint a car, and a driver can paint a low plane. The ball
/// has to reach the target's height (see `step_shots` and `aim_point`), so a
/// plane at its cruising height is out of range of the road.
const FLY_MAX_SPEED_MPH: f64 = 180.0;
/// Where a flier starts and respawns: clear of the buildings, below the
/// ceiling, and high enough that the street reads as a map rather than a wall.
const FLY_START_ALT_M: f64 = 70.0;
/// The floor and ceiling a flier's climb is clamped to, in metres.
const FLY_MIN_ALT_M: f64 = 12.0;
const FLY_MAX_ALT_M: f64 = 300.0;
/// How fast `rise`/`lower` move a flier, in metres per second.
const CLIMB_MPS: f64 = 24.0;
/// Gravity, m/s², for everything that falls: a car's hop, a paintball's arc.
const GRAVITY_MPS2: f64 = 9.81;
/// The car's kicker, priced by the height it must reach and the time it takes.
///
/// `h = v₀²/2g` and `t = v₀/g`, solved the other way round: `2h/t` is the launch
/// that reaches the height exactly at the apex, `2h/t²` the gravity that brings
/// the car back in the same time. A shade under three g on purpose — a car that
/// hops on the moon floats, and one at 9.8 lands before a driver can read it.
const JUMP_HEIGHT_M: f64 = 5.0;
const JUMP_APEX_SEC: f64 = 0.6;
const JUMP_LAUNCH_MPS: f64 = (2.0 * JUMP_HEIGHT_M) / JUMP_APEX_SEC;
const JUMP_GRAVITY_MPS2: f64 = (2.0 * JUMP_HEIGHT_M) / (JUMP_APEX_SEC * JUMP_APEX_SEC);
/// Below this a car is parked, and a parked car does not jump.
const JUMP_MIN_MPH: f64 = 18.0;
/// The arcade steering model, mirroring `VEHICLE` in `drive.util.ts`.
///
/// The room used to turn the nose a flat 80°/s whatever the speed, so a car
/// standing still rotated on the spot like a turntable while a solo drive could
/// not turn at all below a crawl. One model now covers both: the wheel winds on
/// and self-centres, nothing turns without motion, the yaw rate eases as speed
/// rises (arcade understeer), and a fast corner CARRIES a few degrees of slip,
/// so the car travels wide of its nose. Keep this block and `VEHICLE` in step;
/// `the_room_turns_like_the_page_and_never_on_the_spot` pins the numbers.
const STEER_RATE_PER_SEC: f64 = 3.2;
const STEER_RETURN_PER_SEC: f64 = 6.0;
/// Degrees per second a car held by a wall veto may turn on the spot.
///
/// The room has no buildings — the page tests those and sends `wall` in its
/// input frame — and a held car is at 0 mph, which prices the room's own yaw at
/// nothing. Without this a car stopped nose-on could never steer out of the
/// corner it refused to enter. 24°/s is a slow shuffle, not a turret.
const WALL_TURN_DEG_PER_SEC: f64 = 24.0;
const YAW_DEG_PER_SEC: f64 = 58.0;
const YAW_FLOOR_MPS: f64 = 2.6;
const YAW_HALF_MPS: f64 = 34.0;
/// The slip angle at full lock once the car is really moving, in degrees.
const SLIP_DEG: f64 = 20.0;
/// No drift below ~17 mph, and the full angle at ~54 mph.
const SLIP_FROM_MPS: f64 = 7.5;
const SLIP_FULL_MPS: f64 = 24.0;
/// How far a marker can reach, in metres: the aim cone's own reach.
const SHOT_RANGE_M: f64 = 38.0;
const RESPAWN: Duration = Duration::from_secs(3);
/// The paintball itself, which is now a THING THAT FLIES rather than a cone
/// that is resolved in the tick it is fired.
///
/// A hit is decided by the room, not by each page: the room already owns the
/// cars' positions and the score, and a client-side physics engine would be a
/// second simulation that disagrees with the scoreboard (see AGENTS.md).
///
/// 60 m/s is a marker's chronograph reading and 3° is the elevation that puts a
/// ball at car height from 1.15 m out to the 38 m reach: the arc peaks at about
/// 1.6 m and comes back to 1.1 m at the limit. Sixty metres a second also makes
/// travel time matter — 0.3 s at 20 m, 0.6 s at the far end — which is what
/// makes hitting a fast car a skill rather than a button.
const SHOT_SPEED_MPS: f64 = 60.0;
const SHOT_PITCH_DEG: f64 = 3.0;
const SHOT_GRAVITY_MPS2: f64 = GRAVITY_MPS2;
/// Where a hood-mounted marker sits: the roof of a car.
const MUZZLE_HEIGHT_M: f64 = 1.15;
/// How close a ball has to pass to count, and the height band it counts in.
///
/// Three metres is wider than a car on purpose: a 50 ms tick moves a car doing
/// 120 mph by 2.7 m, so a tighter ball would miss a target the shooter aimed at
/// correctly. The sweep (not a point test) covers the rest of the tick. The
/// height band belongs to the ball's arc, whatever ride the target is in: a
/// low plane is painted from the road and a car is painted from the air when
/// the solved arc passes through the band.
const SHOT_HIT_RADIUS_M: f64 = 3.2;
const SHOT_HIT_HEIGHT_M: f64 = 2.6;

/// The street's police: an antagonist with no player row and no hit points.
///
/// The score they take belongs to the room, so the cruisers that take it live
/// where the score does — the same reason the phoenix and the ship do. A room
/// has no road class, so the limit is the city's own rather than the page's
/// signed one: a cruiser waiting for a 55 mph arterial would never wake on the
/// streets this room builds.
const POLICE_SHOOTER: &str = "police";
const POLICE_COUNT: usize = 2;
const POLICE_MAX: usize = 4;
const POLICE_LIMIT_MPH: f64 = 40.0;
const POLICE_TOLERANCE_MPH: f64 = 5.0;
/// A full second over the limit before a cruiser cares.
const POLICE_SUSTAIN_TICKS: u64 = 20;
/// Beyond this a cruiser is not the one that responds.
const POLICE_ENGAGE_M: f64 = 420.0;
const POLICE_DISPATCH_M: f64 = 260.0;
const POLICE_POST_BEHIND_M: f64 = 26.0;
const POLICE_POST_GAP_M: f64 = 18.0;
const POLICE_SPAWN_BEHIND_M: f64 = 22.0;
const POLICE_CHASE_MPH: f64 = 120.0;
const POLICE_ACCEL_MPH_PER_SEC: f64 = 55.0;
const POLICE_BRAKE_MPH_PER_SEC: f64 = 70.0;
const POLICE_TURN_DEG_PER_SEC: f64 = 95.0;
const POLICE_HOLD_M: f64 = 10.0;
const POLICE_FIRE_M: f64 = 38.0;
const POLICE_FIRE_TICKS: u64 = 80;
/// The first shot after a cruiser joins: long enough to see the lights.
const POLICE_WARN_TICKS: u64 = 20;
/// A police round has to catch a 120 mph car, so it is faster than paint.
const POLICE_SHOT_SPEED_MPS: f64 = 92.0;
const POLICE_REACH_M: f64 = 90.0;
const POLICE_SHOT_DAMAGE: u8 = 12;
const POLICE_POINT_PENALTY: u32 = 1;

// The USS Arizona, at anchor in Tempe Town Lake. A street that comes within
// `ARIZONA_STREET_REACH_M` of her berth is a street under her guns.
const ARIZONA_ID: &str = "arizona";
const ARIZONA_LAT: f64 = 33.4332;
const ARIZONA_LON: f64 = -111.9355;
const ARIZONA_HEADING_DEG: f64 = 275.0;
const ARIZONA_LENGTH_M: f64 = 185.4;
const ARIZONA_BEAM_M: f64 = 29.6;
const ARIZONA_HULL_HEIGHT_M: f64 = 16.0;
/// Her main battery's reach at street level: everything round the lake.
const ARIZONA_RANGE_M: f64 = 650.0;
/// Nobody is shot at point blank: a car alongside her hull cannot be hit.
const ARIZONA_DEAD_ZONE_M: f64 = 45.0;
const ARIZONA_SLEW_DEG_PER_SEC: f64 = 30.0;
const ARIZONA_FIRE_CONE_DEG: f64 = 3.0;
const ARIZONA_RELOAD_TICKS: u64 = 60;
const ARIZONA_SHOT_SPEED_MPS: f64 = 95.0;
const ARIZONA_BALL_TICKS: u64 = 160;
const ARIZONA_SHOT_DAMAGE: u8 = 28;
const ARIZONA_POINT_PENALTY: u32 = 1;
const ARIZONA_STREET_REACH_M: f64 = 1500.0;
/// Station along her centreline (× length, + toward the bow) and mount height.
const ARIZONA_TURRETS: [(f64, f64); 4] = [(0.33, 10.0), (0.245, 14.0), (-0.225, 14.0), (-0.31, 10.0)];

// The street's foe: the fire bird. It travels as one extra row in `players`
// (id `phoenix`, mode `fly`), which is how the page draws it and how its health
// bar exists at all.
const PHOENIX_ID: &str = "phoenix";
const PHOENIX_MAX_HEALTH: u16 = 900;
/// The height the room reports while the bird is ashes and walking nowhere.
const PHOENIX_ALT_M: f64 = 7.0;
/// Its body, for deciding whether paint reached it.
const PHOENIX_RADIUS_M: f64 = 12.0;
const PHOENIX_SPEED_MPS: f64 = 18.0;
const PHOENIX_HUNT_ALT_M: f64 = 24.0;
const PHOENIX_HUNT_ALT_SPREAD_M: f64 = 7.0;
const PHOENIX_CLIMB_MPS: f64 = 10.0;
const PHOENIX_HUNT_TICKS: u64 = 100;
const PHOENIX_HUNT_TICKS_SPREAD: u64 = 40;
const PHOENIX_ORBIT_M: f64 = 30.0;
const PHOENIX_SCAN_DEG: f64 = 22.0;
/// How fast it comes down; the dive is paced so it arrives low, not late.
const PHOENIX_DIVE_MPS: f64 = 14.0;
const PHOENIX_DIVE_SPEED_MPS: f64 = 34.0;
const PHOENIX_STRIKE_ALT_M: f64 = 6.0;
const PHOENIX_STRIKE_TICKS: u64 = 20;
const PHOENIX_STRIKE_OFFSET_M: f64 = 22.0;
const PHOENIX_STRIKE_BALLS: usize = 12;
const PHOENIX_STRIKE_SPREAD_DEG: f64 = 52.0;
/// A slower ball than a car's, on purpose: it is a falling payload.
const PHOENIX_SHOT_SPEED_MPS: f64 = 55.0;
const PHOENIX_SHOT_DAMAGE: u8 = 20;
const PHOENIX_POINT_PENALTY: u32 = 1;
/// How long the ashes stay cold before the next rising.
const PHOENIX_ASHES_TICKS: u64 = 400;
/// It rises ahead of the grid: on the start line its first pass would be
/// point-blank, which is a nasty surprise rather than a fight.
const PHOENIX_RISE_AHEAD_M: f64 = 90.0;
/// The walkers: a kaiju and an ape keep the patrol-and-volley fight instead.
const GODZILLA_ID: &str = "godzilla";
const KONG_ID: &str = "kong";
/// A walker's volley: a fan down the road, every three seconds.
const PHOENIX_VOLLEY_TICKS: u64 = 60;
const PHOENIX_BALLS_PER_VOLLEY: usize = 5;
const PHOENIX_SPREAD_DEG: f64 = 26.0;
const PHOENIX_SHOT_PITCH_DEG: f64 = 12.0;
const PHOENIX_WAYPOINT_RADIUS_M: f64 = 30.0;
/// The cone a shot LOOKS for a target in, which is aim assist rather than a hit
/// test: the ball is then aimed where that car will be, and misses if it moves.
const AIM_CONE_DEG: f64 = 9.0;
/// How high up a target the arc is aimed, in metres above its own altitude.
///
/// A car is a 1.5 m box and `SHOT_HIT_HEIGHT_M` is the whole tolerance, so its
/// flank is the thing to paint. Aiming at the middle of that band is also what
/// makes a shot REACH: the fixed 3° lob crested at ~1.6 m and came back down a
/// few metres short of the 38 m reach, which is a ball that dives into the road.
const AIM_BODY_M: f64 = 1.0;
/// The roof turret: an omnidirectional launcher with its own radar.
///
/// The paintball gun used to BE the car's nose — every ball left along the
/// bearing the wheels were pointed, so a driver could only paint what they were
/// about to run into. The turret turns on its own mount: the page asks for a
/// bearing (`aim`) or hands the job to the room (`auto`), and the barrel swings
/// to it at `TURRET_RATE_DEG_PER_SEC` rather than teleporting, because a gun that
/// jumps between two cars is a gun nobody can read.
const TURRET_RATE_DEG_PER_SEC: f64 = 240.0;
/// How far the onboard radar looks, in metres.
const AUTO_RANGE_M: f64 = 140.0;
/// How far a lock is KEPT, in metres: a little past the radar, so a contact on
/// the edge of the ring does not make the barrel flicker between two cars.
const AUTO_KEEP_M: f64 = 165.0;
/// How close to the lock the barrel must be before auto fire opens.
const AUTO_FIRE_CONE_DEG: f64 = 6.0;
/// The longest a shot may be AIMED for, in real seconds, before a lead is
/// abandoned and the ball simply flies down the nose.
const SHOT_LIFETIME: Duration = Duration::from_millis(1_500);
/// The same three spans in TICKS, which is the clock everything in flight uses.
///
/// The room is a fixed-tick simulation: `step_room` advances 50 ms of motion per
/// tick however long the ticker really took. A ball or a splat that expired on
/// `Instant` would then outlive its own flight in a test (a tick loop is
/// microseconds of wall clock) and survive a stalled ticker on a box, so the
/// cooldown, the flight and the splat all count ticks. Connection liveness and a
/// breathing car's 3 s respawn stay on real time, because those are facts about
/// sockets and people rather than about the simulation.
const SHOT_COOLDOWN_TICKS: u64 = 9; // 450 ms
const SHOT_LIFETIME_TICKS: u64 = 30; // 1 500 ms
const SPLAT_LIFETIME_TICKS: u64 = 50; // 2 500 ms
const HIT_DAMAGE: u8 = 34;
/// The score: one point for a paint hit, which is what this game is, and a
/// bonus for wrecking a car (three hits). Laps still pay three.
const POINTS_PER_HIT: u32 = 1;
const POINTS_PER_WRECK: u32 = 5;

/// A competitive race: three laps or the fallback clock, whichever ends first.
const RACE_LAPS: u32 = 3;
const RACE_MATCH_MS: u64 = 5 * 60_000;
const GRID_TICKS: u64 = 3_000 / TICK_MS;
const RACE_BOTS: usize = 4;
const RACE_BOT_NAMES: [&str; RACE_BOTS] = ["Ace", "Rook", "Pip", "Mox"];
const RACE_BOT_PACES: [f64; RACE_BOTS] = [0.96, 0.94, 0.92, 0.90];
const RACE_BOT_STUCK_TICKS: u64 = 40;

/// How a player moves: on the road, or in the air.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Drive,
    Fly,
}

impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::Drive => "drive",
            Mode::Fly => "fly",
        }
    }
}

/// The mode a join asked for. Anything but `fly`/`flying` is a car, including
/// nothing at all.
fn mode_of(raw: Option<&str>) -> Mode {
    match raw.map(|value| value.trim().to_ascii_lowercase()) {
        Some(word) if word == "fly" || word == "flying" => Mode::Fly,
        _ => Mode::Drive,
    }
}

/// A join that asks for the race room. The wire still says `drive` for the
/// player, so every page draws a race car as a car.
fn is_race_join(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("race")
    )
}

static ENDPOINT: OnceLock<String> = OnceLock::new();

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Point {
    lat: f64,
    lon: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Join {
    name: String,
    resume_token: Option<String>,
    route: Vec<Point>,
    /// `"drive"` or `"fly"`, chosen when the person presses Join. Absent or
    /// unknown is a CAR: every page built before the choice existed sends no
    /// mode, and a typo must not put somebody in the air.
    #[serde(default)]
    mode: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Default)]
// `default` on the container so a page built before a signal existed still
// parses: a missing field is its zero, never a rejected input frame.
#[serde(rename_all = "camelCase", default)]
struct Input {
    seq: u64,
    throttle: bool,
    brake: bool,
    throttle_amount: Option<f64>,
    brake_amount: Option<f64>,
    grip: Option<f64>,
    steering: f64,
    fire: bool,
    /// Climb and descend, which are the Up/Down signals while FLYING. A car
    /// ignores them; its Up/Down are the camera height, held by the page.
    rise: bool,
    lower: bool,
    /// A legacy veto stops the car. New clients also supply a contact plane.
    wall: bool,
    wall_contact: Option<road_contacts::WallContact>,
    /// The bearing the page asks its roof turret for, in degrees. `None` leaves
    /// the barrel alone; a page built before the turret sends nothing.
    aim: Option<f64>,
    /// Whether the turret's own radar may pick a contact and fire at it.
    auto: bool,
    /// The kicker: a PRESS launches a rolling car (see `step_hop`).
    jump: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Player {
    id: String,
    name: String,
    /// A room-owned opponent, omitted for people so the wire stays unchanged.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    bot: bool,
    lat: f64,
    lon: f64,
    bearing: f64,
    speed_mph: f64,
    lateral_mps: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    impact_mps: Option<f64>,
    /// `"drive"` or `"fly"`, so a page draws a plane as a plane.
    mode: &'static str,
    /// Metres above the street: a car's hop, or `FLY_START_ALT_M` and up for a
    /// flier.
    altitude: f64,
    health: u8,
    score: u32,
    lap: u32,
    checkpoint: usize,
    connected: bool,
    /// The roof turret's bearing, degrees. Omitted while the barrel is on the
    /// nose, because `bearing` already says that — and a full room's tick has a
    /// byte budget, which the host's `cost.test.mjs` enforces.
    #[serde(skip_serializing_if = "Option::is_none")]
    turret: Option<f64>,
    /// The id the radar is holding, if any. Omitted when it holds nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    lock: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    kind: &'static str,
    tick: u64,
    route: Vec<PointOut>,
    players: Vec<Player>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sandbox: Vec<room_sandbox::Pose>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    prop_hits: Vec<(String, usize)>,
    /// Balls in the air, so a page draws the shot the room is scoring.
    shots: Vec<ShotOut>,
    /// Paint that landed in the last couple of seconds.
    splats: Vec<SplatOut>,
    /// The street's cruisers, so the page can draw them where the room has them.
    police: Vec<PoliceOut>,
    /// The race's round clock, present only while a race is running or just ended.
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    match_out: Option<MatchOut>,
}

#[derive(Clone, Debug, Default)]
struct Race {
    round: u32,
    started_tick: u64,
    ended: bool,
    winner: Option<WinnerOut>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WinnerOut {
    name: String,
    score: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MatchOut {
    race: bool,
    countdown_ms: u64,
    round: u32,
    state: &'static str,
    remaining_ms: u64,
    match_ms: u64,
    winner: Option<WinnerOut>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PointOut {
    lat: f64,
    lon: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShotOut {
    id: u64,
    shooter: String,
    lat: f64,
    lon: f64,
    /// Metres above the street, which is what makes the arc readable.
    altitude: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SplatOut {
    id: u64,
    shooter: String,
    victim: String,
    lat: f64,
    lon: f64,
    /// Metres above the street where the ball broke.
    altitude: f64,
    age_ms: u64,
}

/// A cruiser on the wire: the page draws a car at this pose (`MultiplayerPolice`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PoliceOut {
    id: String,
    lat: f64,
    lon: f64,
    bearing: f64,
    speed_mph: f64,
}

#[derive(Clone, Debug)]
struct LivePlayer {
    player: Player,
    resume_token: String,
    input: Input,
    /// The steering wheel, -1..1, as the server has wound it on. The wire
    /// carries the REQUEST; a rack that snaps to it is what made a tap spin.
    steer: f64,
    last_seen: Instant,
    /// The tick the last ball left this car, so a held trigger is bounded by
    /// the simulation's own clock rather than by the ticker's jitter.
    last_shot: Option<u64>,
    dead_at: Option<Instant>,
    /// Whether the turret has ever been asked to point anywhere but the nose.
    aimed: bool,
    /// The barrel's own bearing, degrees.
    turret: f64,
    /// The id the radar is holding, or none (see `radar_contact`).
    lock: Option<String>,
    /// Whether the radar has a contact it can hit, this tick.
    auto_fire: bool,
    /// A car's vertical speed while it is over the road, m/s.
    hop_mps: f64,
    /// Whether `jump` was down last tick, so the kicker is a press.
    jump_held: bool,
    /// Consecutive ticks over the city limit, which is what wakes a cruiser.
    speeding_ticks: u64,
    /// A room-owned racer, and how long it has been trying to move.
    bot: bool,
    stuck_ticks: u64,
    pass_offset: f64,
}

/// One paintball in flight, in metres per second east/north/up.
#[derive(Clone, Debug)]
struct Paintball {
    id: u64,
    shooter: String,
    lat: f64,
    lon: f64,
    altitude: f64,
    east: f64,
    north: f64,
    up: f64,
    /// How far this ball may fly, metres. Paint reaches `SHOT_RANGE_M`; a police
    /// round reaches `POLICE_REACH_M`, because a cruiser fires from further out.
    range: f64,
    /// How long it may fly, ticks. A car's ball lives 1.5 s; a shell from the
    /// lake needs eight, or every one of her shots dies over the near shore.
    life_ticks: u64,
    born_tick: u64,
}

/// Where a ball broke on a car, kept for `SPLAT_LIFETIME` so the room can see it.
///
/// Every hit leaves one — a player, the foe, a cruiser or the ship: paint that
/// lands has to show where it landed. `altitude` is the ball's own height at
/// impact, so paint on a target off the road sits where it hit instead of on
/// the street below it.
#[derive(Clone, Debug)]
struct Splat {
    id: u64,
    shooter: String,
    victim: String,
    lat: f64,
    lon: f64,
    altitude: f64,
    at_tick: u64,
}

#[derive(Debug, Default)]
struct Room {
    sandbox: Option<room_sandbox::Sandbox>,
    tick: u64,
    route: Vec<Point>,
    next_id: u64,
    players: HashMap<String, LivePlayer>,
    next_shot: u64,
    shots: Vec<Paintball>,
    splats: Vec<Splat>,
    /// The room's cruisers: see `POLICE_SHOOTER`.
    police: Vec<Police>,
    next_police: u64,
    /// The lake's guns, when the route comes near them.
    arizona: Arizona,
    /// The street's foe: the fire bird, or the kaiju or ape that city raises.
    phoenix: Phoenix,
    /// Which face of the foe this street raises: `phoenix`, `godzilla` or
    /// `kong`. Empty until a route arrives, which `boss_of` reads as the bird.
    boss: &'static str,
    /// The competitive race currently on the street, if any.
    race: Option<Race>,
}

type SharedRoom = Arc<Mutex<Room>>;

pub fn endpoint() -> Option<String> {
    ENDPOINT.get().cloned()
}

/// Run the room on its own: no window, no app, no webview.
///
/// The desktop app starts the room from its setup hook, so a street could only
/// be served by a running shell — and anything that wanted to WATCH a street
/// (a harness, a probe, a box that serves only the street) had no way in that
/// did not involve a GUI. Same room, same ticker, same socket, own process:
///
///   THEDOREY_MULTIPLAYER_PORT=8799 cargo run --bin room
///
pub fn run_headless() {
    let port = std::env::var("THEDOREY_MULTIPLAYER_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    // A headless room binds the loopback unless told otherwise: it is a thing a
    // person points a browser at, not a lobby the LAN is invited into.
    let bind = std::env::var("THEDOREY_MULTIPLAYER_BIND").unwrap_or_else(|_| "127.0.0.1".into());
    if let Some(host) = primary_ipv4().map(|ip| ip.to_string()) {
        let _ = ENDPOINT.set(format!("ws://{host}:{port}"));
    } else {
        let _ = ENDPOINT.set(format!("ws://127.0.0.1:{port}"));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("a room needs a runtime");
    runtime.block_on(serve(&bind, port));
}

pub fn start() {
    let enabled = std::env::var("THEDOREY_MULTIPLAYER_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    if enabled == 0 {
        return;
    }
    let bind = std::env::var("THEDOREY_MULTIPLAYER_BIND")
        .unwrap_or_else(|_| std::env::var("THEDOREY_LAN_BIND").unwrap_or_else(|_| "0.0.0.0".into()));
    if let Some(host) = primary_ipv4().map(|ip| ip.to_string()) {
        let _ = ENDPOINT.set(format!("ws://{host}:{enabled}"));
    } else {
        let _ = ENDPOINT.set(format!("ws://127.0.0.1:{enabled}"));
    }
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build();
        let Ok(runtime) = runtime else {
            eprintln!("[multiplayer] could not create runtime");
            return;
        };
        runtime.block_on(serve(&bind, enabled));
    });
}

/**
 * The lobby's plain-readable answer: who is in the room, and how they came in.
 *
 * The websocket is the game, but a person deciding whether to join has no
 * socket: the room's mode split has to be readable BEFORE a join, and a page
 * that opened one just to look would sit in a room it did not want. This is the
 * same state the first `hello` carries, trimmed to what a lobby line says.
 *
 * Sorted by name so two reads of one room are one document, which is what makes
 * it assertable.
 */
fn status_body(room: &Room) -> String {
    let mut players: Vec<serde_json::Value> = room
        .players
        .values()
        .filter(|live| !live.bot)
        .map(|live| {
            serde_json::json!({
                "name": live.player.name,
                "mode": live.player.mode,
                "altitude": live.player.altitude,
            })
        })
        .collect();
    players.sort_by(|left, right| {
        left["name"]
            .as_str()
            .unwrap_or("")
            .cmp(right["name"].as_str().unwrap_or(""))
    });
    let room_label = if room.race.is_some() { "race" } else { "free-for-all" };
    serde_json::json!({
        "room": room_label,
        "players": players,
        "route": room.route.len(),
        "tick": room.tick,
    })
    .to_string()
}

/** Answer one `GET /status` and close: the lobby's read, never a socket. */
async fn answer_status(mut stream: TcpStream, room: SharedRoom) {
    let body = {
        let room = match room.lock() {
            Ok(room) => room,
            Err(poisoned) => poisoned.into_inner(),
        };
        status_body(&room)
    };
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

async fn serve(bind: &str, port: u16) {
    let listener = match TcpListener::bind(format!("{bind}:{port}")).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[multiplayer] cannot listen on {bind}:{port}: {error}");
            return;
        }
    };
    eprintln!("[multiplayer] LAN room on ws://{bind}:{port}/");
    let room: SharedRoom = Arc::new(Mutex::new(Room::default()));
    let (out_tx, _) = broadcast::channel::<String>(16);
    let tick_room = room.clone();
    let tick_tx = out_tx.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(TICK_MS));
        loop {
            interval.tick().await;
            let snapshot = {
                let mut room = match tick_room.lock() {
                    Ok(room) => room,
                    Err(poisoned) => poisoned.into_inner(),
                };
                step_room(&mut room);
                snapshot(&room)
            };
            let Ok(json) = serde_json::to_string(&snapshot) else {
                continue;
            };
            let _ = tick_tx.send(json);
        }
    });

    loop {
        let Ok((stream, address)) = listener.accept().await else {
            continue;
        };
        if !peer_allowed(address.ip()) {
            continue;
        }
        // The peek has to run INSIDE the per-connection task: awaiting it in the
        // accept loop let one silent TCP client stop every later joiner.
        let room = room.clone();
        let updates = out_tx.subscribe();
        tokio::spawn(async move {
            // A lobby's `/status` is a plain GET on this same port; a websocket
            // handshake starts with `GET /` and is NOT one. Peek is
            // non-consuming, so the handshake path still sees every byte.
            let mut head = [0u8; 16];
            let peeked = match stream.peek(&mut head).await {
                Ok(count) => count,
                Err(_) => return,
            };
            if peeked >= 11 && head[..11].eq_ignore_ascii_case(b"get /status") {
                answer_status(stream, room).await;
                return;
            }
            handle(stream, room, updates).await;
        });
    }
}

async fn handle(stream: TcpStream, room: SharedRoom, mut updates: broadcast::Receiver<String>) {
    let Ok(socket) = accept_async(stream).await else {
        return;
    };
    let (mut writer, mut reader) = socket.split();
    let Some(join) = first_message(&mut reader).await else {
        return;
    };
    let Some(player_id) = ({
        let mut room = match room.lock() {
            Ok(room) => room,
            Err(poisoned) => poisoned.into_inner(),
        };
        enter(&mut room, join)
    }) else {
        let _ = writer.send(Message::Close(None)).await;
        return;
    };
    let initial = {
        let room = match room.lock() {
            Ok(room) => room,
            Err(poisoned) => poisoned.into_inner(),
        };
        snapshot(&room)
    };
    let Ok(hello) = serde_json::to_string(&serde_json::json!({
        "kind": "hello",
        "playerId": player_id,
        "resumeToken": room
            .lock()
            .ok()
            .and_then(|room| room.players.get(&player_id).map(|live| live.resume_token.clone())),
        "world": initial
    })) else {
        return;
    };
    if writer.send(Message::Text(hello.into())).await.is_err() {
        leave(&room, &player_id);
        return;
    }

    loop {
        tokio::select! {
            update = updates.recv() => {
                let Ok(update) = update else { continue; };
                if writer.send(Message::Text(update.into())).await.is_err() {
                    break;
                }
            }
            message = reader.next() => {
                let Some(Ok(message)) = message else { break; };
                match message {
                    Message::Text(text) => apply_message(&room, &player_id, &text),
                    Message::Close(_) => break,
                    Message::Ping(payload) => {
                        if writer.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    leave(&room, &player_id);
}

async fn first_message(
    reader: &mut (impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
) -> Option<Join> {
    while let Some(message) = reader.next().await {
        let Ok(Message::Text(text)) = message else {
            continue;
        };
        #[derive(Deserialize)]
        #[serde(tag = "kind", rename_all = "camelCase")]
        enum ClientHello {
            Join {
                #[serde(flatten)]
                join: Join,
            },
        }
        if let Ok(ClientHello::Join { join }) = serde_json::from_str(&text) {
            return Some(join);
        }
    }
    None
}

fn apply_message(room: &SharedRoom, player_id: &str, text: &str) {
    #[derive(Deserialize)]
    #[serde(tag = "kind", rename_all = "camelCase")]
    enum ClientMessage {
            Input {
                #[serde(flatten)]
                input: Input,
            },
        Leave,
    }
    let Ok(message) = serde_json::from_str::<ClientMessage>(text) else {
        return;
    };
    let Ok(mut room) = room.lock() else {
        return;
    };
    match message {
        ClientMessage::Input { mut input } => {
            if let Some(live) = room.players.get_mut(player_id) {
                if input.seq >= live.input.seq {
                    // The first aim (or the first auto) is what frees the barrel
                    // from the nose; a page that never asks keeps the old gun.
                    let aimed = input.auto || input.aim.is_some();
                    live.aimed = live.aimed || aimed;
                    // Two 33 ms input packets may arrive before a 50 ms tick.
                    input.jump |= live.input.jump && !live.jump_held;
                    live.input = input;
                    live.last_seen = Instant::now();
                }
            }
        }
        ClientMessage::Leave => leave_locked(&mut room, player_id),
    }
}

fn enter(room: &mut Room, join: Join) -> Option<String> {
    let now = Instant::now();
    if let Some(token) = join.resume_token.as_deref() {
        if let Some((id, live)) = room
            .players
            .iter_mut()
            .find(|(_, live)| live.resume_token == token)
        {
            live.player.connected = true;
            live.last_seen = now;
            let id = id.clone();
            // The last disconnect tears down a race, but its seat can still resume.
            if room.race.is_none() && room.sandbox.is_none() && room.route.len() >= 2 {
                if is_race_join(join.mode.as_deref()) {
                    start_race(room, 1, now);
                } else {
                    room.sandbox = Some(room_sandbox::Sandbox::new(&room.route));
                }
            }
            return Some(id);
        }
    }
    if room.players.len() >= MAX_PLAYERS {
        return None;
    }
    let race_join = is_race_join(join.mode.as_deref());
    room.next_id += 1;
    let id = format!("p{}", room.next_id);
    let name = clean_name(&join.name);
    let mode = if race_join { Mode::Drive } else { mode_of(join.mode.as_deref()) };
    let token = format!("{:x}-{:x}", room.next_id, now.elapsed().as_nanos() ^ pseudo_clock());
    let incoming_route: Vec<Point> = join
        .route
        .into_iter()
        .filter(|point| {
            point.lat.is_finite()
                && point.lon.is_finite()
                && point.lat.abs() <= 85.0
                && point.lon.abs() <= 180.0
        })
        .take(400)
        .collect();
    let start = room.route.first().or_else(|| incoming_route.first());
    let (lat, lon) = start.map(|point| (point.lat, point.lon)).unwrap_or((0.0, 0.0));
    if room.route.is_empty() && incoming_route.len() >= 2 {
        room.route = incoming_route;
        // The first route is what decides whether the lake's guns are in play.
        room.arizona = arizona_for_route(&room.route);
        // And what the foe has to hunt over, and which foe it is.
        room.boss = boss_of_route(&room.route);
        if room.route.len() >= 3 {
            rise_phoenix(room);
        }
    }
    if race_join {
        let previous_round = room.race.as_ref().map(|race| race.round).unwrap_or(0);
        let needs_start = room.race.as_ref().map(|race| race.ended).unwrap_or(true);
        if needs_start {
            start_race(room, previous_round + 1, now);
        }
    }
    if !race_join && room.race.is_none() && room.sandbox.is_none() && room.route.len() >= 2 {
        room.sandbox = Some(room_sandbox::Sandbox::new(&room.route));
    }
    let first_bearing = route_bearing(room.route.first(), room.route.get(1));
    let (lat, lon, bearing) = if room.race.is_some() && mode == Mode::Drive {
        // Take the first vacant slot. A late join must not displace a moving car.
        let (slot_lat, slot_lon) = open_grid_position(room, lat, lon, first_bearing);
        (slot_lat, slot_lon, first_bearing)
    } else {
        spawn_on_route(room, &id, lat, lon, first_bearing, &[])
    };
    room.players.insert(
        id.clone(),
        LivePlayer {
            player: Player {
                id: id.clone(),
                name,
                bot: false,
                lat,
                lon,
                bearing,
                speed_mph: 0.0,
                lateral_mps: 0.0,
                impact_mps: None,
                mode: mode.as_str(),
                altitude: match mode {
                    Mode::Fly => FLY_START_ALT_M,
                    Mode::Drive => 0.0,
                },
                health: 100,
                score: 0,
                lap: 0,
                checkpoint: 0,
                connected: true,
                turret: None,
                lock: None,
            },
            resume_token: token,
            input: Input::default(),
            steer: 0.0,
            last_seen: now,
            last_shot: None,
            dead_at: None,
            aimed: false,
            hop_mps: 0.0,
            jump_held: false,
            speeding_ticks: 0,
            turret: first_bearing,
            lock: None,
            auto_fire: false,
            bot: false,
            stuck_ticks: 0,
            pass_offset: 0.0,
        },
    );
    Some(id)
}

fn grid_position(lat: f64, lon: f64, bearing: f64, slot: usize) -> (f64, f64) {
    // Leave a car length of free space for a stalled launch.
    offset(lat, lon, -9.0 * slot as f64, bearing)
}

/// The room's spawn spacing along the street, in metres: about six car lengths
/// between neighbours, so a melee field starts spread down the road.
const SPAWN_SPACING_M: f64 = 28.0;
/// How far a spawn must stay from every live car already on the street.
const SPAWN_CLEAR_M: f64 = 8.0;

/// Distance along the whole route, in metres.
fn route_metres(route: &[Point]) -> f64 {
    route
        .windows(2)
        .map(|pair| distance_m(pair[0].lat, pair[0].lon, pair[1].lat, pair[1].lon))
        .sum()
}

/// A point `metres` along the route's centreline, with the route's bearing
/// there. Past the far end, the last point keeps the last leg's direction.
fn route_point_at(route: &[Point], metres: f64) -> (f64, f64, f64) {
    if route.len() < 2 {
        return route
            .first()
            .map(|point| (point.lat, point.lon, 0.0))
            .unwrap_or((0.0, 0.0, 0.0));
    }
    let mut left = metres.max(0.0);
    for pair in route.windows(2) {
        let along = distance_m(pair[0].lat, pair[0].lon, pair[1].lat, pair[1].lon);
        if along <= 1e-6 {
            continue;
        }
        let bearing = route_bearing(Some(&pair[0]), Some(&pair[1]));
        if left <= along {
            let (lat, lon) = offset(pair[0].lat, pair[0].lon, left, bearing);
            return (lat, lon, bearing);
        }
        left -= along;
    }
    let last = route.len() - 1;
    let bearing = route_bearing(Some(&route[last - 1]), Some(&route[last]));
    (route[last].lat, route[last].lon, bearing)
}

/// Where a player joins the street, or returns after a wreck: its own point
/// along the route, clear of every live car.
///
/// Every car used to land on `route[0]`, so a full room started as a pile on
/// the first point and every respawn was another pile on it. Player `pN`
/// prefers the N-th `SPAWN_SPACING_M` stretch of the street; if that stretch is
/// taken it walks on down the route, then falls back to the grid behind the
/// start line. `taken` holds positions already promised in the same pass, so
/// two cars respawning together do not land on each other.
fn spawn_on_route(
    room: &Room,
    id: &str,
    lat: f64,
    lon: f64,
    bearing: f64,
    taken: &[(f64, f64)],
) -> (f64, f64, f64) {
    if room.route.len() < 2 {
        return (lat, lon, bearing);
    }
    let seat: usize = id
        .trim_start_matches('p')
        .parse::<usize>()
        .unwrap_or(1)
        .saturating_sub(1);
    let length = route_metres(&room.route);
    let count = ((length / SPAWN_SPACING_M).floor() as usize).max(1) + 1;
    for step in 0..count {
        let slot = (seat + step) % count;
        let (plat, plon, pbearing) = route_point_at(&room.route, slot as f64 * SPAWN_SPACING_M);
        let clear = taken
            .iter()
            .all(|&(tlat, tlon)| distance_m(plat, plon, tlat, tlon) >= SPAWN_CLEAR_M)
            && room.players.iter().all(|(other, live)| {
                other == id
                    || !live.player.connected
                    || live.dead_at.is_some()
                    || distance_m(plat, plon, live.player.lat, live.player.lon) >= SPAWN_CLEAR_M
            });
        if clear {
            return (plat, plon, pbearing);
        }
    }
    let start = &room.route[0];
    let (glat, glon) = open_grid_position(room, start.lat, start.lon, bearing);
    (glat, glon, bearing)
}

fn open_grid_position(room: &Room, lat: f64, lon: f64, bearing: f64) -> (f64, f64) {
    (0..=MAX_PLAYERS * 2)
        .map(|slot| grid_position(lat, lon, bearing, slot))
        .find(|&(x, y)| room.players.values().all(|live| {
            !live.player.connected || distance_m(x, y, live.player.lat, live.player.lon) >= 8.0
        }))
        .unwrap_or((lat, lon))
}

/// Start a fresh race: reset the people on the grid, clear hazards, seat bots.
fn start_race(room: &mut Room, round: u32, now: Instant) {
    room.sandbox = room_sandbox::Sandbox::race(&room.route);
    room.players.retain(|_, live| !live.bot);
    let start = room.route.first().cloned();
    let first_bearing = route_bearing(room.route.first(), room.route.get(1));
    let humans = room.players.len();
    let mut grid: Vec<_> = room.players.values_mut().collect();
    grid.sort_by_key(|live| live.player.id.trim_start_matches('p').parse::<u64>().unwrap_or_default());
    for (slot, live) in grid.into_iter().enumerate() {
        live.player.mode = "drive";
        live.player.altitude = 0.0;
        live.player.speed_mph = 0.0;
        live.player.lateral_mps = 0.0;
        live.player.score = 0;
        live.player.lap = 0;
        live.player.checkpoint = 0;
        live.player.health = 100;
        live.dead_at = None;
        live.hop_mps = 0.0;
        live.steer = 0.0;
        live.stuck_ticks = 0;
        live.pass_offset = 0.0;
        live.player.bearing = first_bearing;
        if let Some(point) = start.as_ref() {
            (live.player.lat, live.player.lon) =
                grid_position(point.lat, point.lon, first_bearing, slot);
        }
    }
    room.shots.clear();
    room.splats.clear();
    room.police.clear();
    room.arizona = Arizona::default();
    room.phoenix = Phoenix::default();
    if let Some(point) = start {
        for index in 0..RACE_BOTS {
            let id = format!("bot-{}", index + 1);
            // Reserve one open grid slot for the human starting this round.
            let (lat, lon) = grid_position(point.lat, point.lon, first_bearing, humans + 1 + index);
            room.players.insert(
                id.clone(),
                LivePlayer {
                    player: Player {
                        id,
                        name: RACE_BOT_NAMES[index].into(),
                        bot: true,
                        lat,
                        lon,
                        bearing: first_bearing,
                        speed_mph: 0.0,
                        lateral_mps: 0.0,
                        impact_mps: None,
                        mode: "drive",
                        altitude: 0.0,
                        health: 100,
                        score: 0,
                        lap: 0,
                        checkpoint: 0,
                        connected: true,
                        turret: None,
                        lock: None,
                    },
                    resume_token: String::new(),
                    input: Input::default(),
                    steer: 0.0,
                    last_seen: now,
                    last_shot: None,
                    dead_at: None,
                    aimed: false,
                    hop_mps: 0.0,
                    jump_held: false,
                    speeding_ticks: 0,
                    turret: first_bearing,
                    lock: None,
                    auto_fire: false,
                    bot: true,
                    stuck_ticks: 0,
                    pass_offset: 0.0,
                },
            );
        }
    }
    room.race = Some(Race {
        round,
        started_tick: room.tick + GRID_TICKS,
        ended: false,
        winner: None,
    });
}

fn clear_race_if_no_humans(room: &mut Room) {
    if room.race.is_none() {
        return;
    }
    let has_human = room
        .players
        .values()
        .any(|live| !live.bot && live.player.connected);
    if has_human {
        return;
    }
    room.players.retain(|_, live| !live.bot);
    room.race = None;
    room.sandbox = None;
    room.shots.clear();
    room.splats.clear();
    room.police.clear();
    room.arizona = Arizona::default();
    room.phoenix = Phoenix::default();
}

/// The same order decides the live table and the winner at the flag.
/// Distance separates cars between gates without rewarding skipped gates.
fn race_order(a: &Player, b: &Player, route: &[Point], gates: &[usize]) -> std::cmp::Ordering {
    let remaining = |p: &Player| {
        gates.get(p.checkpoint).and_then(|i| route.get(*i))
            .map_or(0.0, |g| distance_m(p.lat, p.lon, g.lat, g.lon))
    };
    b.lap.cmp(&a.lap)
        .then_with(|| b.checkpoint.cmp(&a.checkpoint))
        .then_with(|| b.score.cmp(&a.score))
        .then_with(|| remaining(a).total_cmp(&remaining(b)))
        .then_with(|| a.id.cmp(&b.id))
}

fn finish_race(room: &mut Room) {
    let Some(race) = room.race.as_ref() else {
        return;
    };
    if race.ended {
        return;
    }
    let elapsed = room
        .tick
        .saturating_sub(race.started_tick)
        .saturating_mul(TICK_MS);
    let laps_done = room
        .players
        .values()
        .any(|live| live.player.lap >= RACE_LAPS);
    if !laps_done && elapsed < RACE_MATCH_MS {
        return;
    }
    let gates = checkpoint_indices(&room.route);
    let winner = room
        .players
        .values()
        .min_by(|a, b| race_order(&a.player, &b.player, &room.route, &gates))
        .map(|live| WinnerOut {
            name: live.player.name.clone(),
            score: live.player.score,
        });
    if let Some(race) = room.race.as_mut() {
        race.ended = true;
        race.winner = winner;
        for live in room.players.values_mut() {
            live.player.speed_mph = 0.0;
            live.player.lateral_mps = 0.0;
            live.player.impact_mps = None;
        }
    }
}

fn bot_pace(id: &str) -> f64 {
    let number: usize = id
        .strip_prefix("bot-")
        .and_then(|rest| rest.parse().ok())
        .unwrap_or(1);
    RACE_BOT_PACES[(number.saturating_sub(1)) % RACE_BOTS]
}

fn drive_bot(live: &mut LivePlayer, route: &[Point], traffic: &race_driver::Traffic) {
    if route.len() < 2 {
        live.input = Input {
            brake: true,
            ..Input::default()
        };
        return;
    }
    let checkpoints = checkpoint_indices(route);
    let index = live
        .player
        .checkpoint
        .min(checkpoints.len().saturating_sub(1));
    let start = if index == 0 { 0 } else { checkpoints[index - 1] };
    let (desired, want) = race_driver::plan(live, route, start, checkpoints[index], traffic);
    let diff = ((desired - live.player.bearing + 540.0) % 360.0) - 180.0;
    let steering = (diff / 16.0).clamp(-1.0, 1.0);
    let brake = live.player.speed_mph > want + 3.0
        || (diff.abs() > 70.0 && live.player.speed_mph > 22.0);
    let stuck = live.player.speed_mph < 3.0 && !brake;
    live.stuck_ticks = if stuck { live.stuck_ticks + 1 } else { 0 };
    if live.stuck_ticks > RACE_BOT_STUCK_TICKS {
        live.player.bearing = desired;
        live.stuck_ticks = 0;
    }
    live.input = Input {
        throttle: !brake && live.player.speed_mph < want,
        brake,
        steering,
        ..Input::default()
    };
}

fn step_room(room: &mut Room) {
    room.tick += 1;
    let now = Instant::now();
    let dt = TICK_MS as f64 / 1000.0;
    let stale: Vec<String> = room
        .players
        .iter()
        .filter(|(_, live)| !live.bot && now.duration_since(live.last_seen) > GRACE)
        .map(|(id, _)| id.clone())
        .collect();
    for id in stale {
        room.players.remove(&id);
    }
    clear_race_if_no_humans(room);
    // Hold the classification until a new round starts. Still expire stale seats.
    if room.race.as_ref().is_some_and(|race| race.ended || room.tick < race.started_tick) {
        return;
    }
    let racing = room.race.as_ref().map(|race| !race.ended).unwrap_or(false);
    // Plan against one snapshot so HashMap iteration cannot give a bot
    // information about another car's movement from the following tick.
    let traffic = if racing {
        race_driver::traffic(room)
    } else {
        race_driver::Traffic::default()
    };
    // Wrecked cars come back at their own point on the route, clear of the
    // drivers already there. Computed before the loop's mutable borrow; `taken`
    // keeps two cars respawning in the same tick off the same stretch.
    let mut respawns: HashMap<String, (f64, f64, f64)> = HashMap::new();
    let mut taken: Vec<(f64, f64)> = Vec::new();
    for (id, live) in &room.players {
        if live
            .dead_at
            .is_some_and(|dead_at| now.duration_since(dead_at) >= RESPAWN)
        {
            let bearing = route_bearing(room.route.first(), room.route.get(1));
            let pos = spawn_on_route(room, id, live.player.lat, live.player.lon, bearing, &taken);
            taken.push((pos.0, pos.1));
            respawns.insert(id.clone(), pos);
        }
    }
    let ids: Vec<String> = room.players.keys().cloned().collect();
    for id in &ids {
        let Some(live) = room.players.get_mut(id) else {
            continue;
        };
        if live.bot {
            live.last_seen = now;
            if racing {
                drive_bot(live, &room.route, &traffic);
            } else {
                live.input = Input {
                    brake: true,
                    ..Input::default()
                };
            }
        }
        if live.dead_at.is_some() {
            if let Some(&(lat, lon, bearing)) = respawns.get(id) {
                live.player.health = 100;
                live.player.altitude = match mode_of(Some(live.player.mode)) {
                    Mode::Fly => FLY_START_ALT_M,
                    Mode::Drive => 0.0,
                };
                live.hop_mps = 0.0;
                live.player.lateral_mps = 0.0;
                live.player.lat = lat;
                live.player.lon = lon;
                live.player.bearing = bearing;
                live.dead_at = None;
            } else {
                continue;
            }
        }
        let mode = mode_of(Some(live.player.mode));
        let ceiling = match mode {
            Mode::Fly => FLY_MAX_SPEED_MPH,
            Mode::Drive => MAX_SPEED_MPH,
        };
        live.player.impact_mps = None;
        let walled = mode == Mode::Drive && live.input.wall
            && road_contacts::plane(live).is_none();
        let airborne = mode == Mode::Drive && live.player.altitude > 0.0
            && live.player.altitude <= JUMP_HEIGHT_M;
        let grip = live.input.grip.unwrap_or(1.0).clamp(0.2, 1.0);
        let speed = if mode == Mode::Fly {
            integrate_to(live.player.speed_mph, live.input.throttle, live.input.brake, dt, ceiling)
        } else if walled {
            0.0
        } else if airborne {
            live.player.speed_mph
        } else {
            road_speed(live.player.speed_mph, &live.input, grip, dt)
        };
        if mode == Mode::Fly {
            live.player.altitude = climb_toward(
                live.player.altitude,
                live.input.rise,
                live.input.lower,
                dt,
            );
        } else {
            // A car's altitude is its hop, and nothing higher: a car that
            // arrives from the air starts on the road.
            if live.player.altitude > JUMP_HEIGHT_M {
                live.player.altitude = 0.0;
                live.hop_mps = 0.0;
            }
            // The kicker is a PRESS, not a hold: a held button must not
            // relaunch the car the instant it lands.
            let pressed = live.input.jump && !live.jump_held;
            live.jump_held = live.input.jump;
            if pressed && live.player.altitude <= 0.0 && speed.abs() >= JUMP_MIN_MPH {
                live.hop_mps = JUMP_LAUNCH_MPS;
            }
            let (altitude, climb) = step_hop(live.player.altitude, live.hop_mps, dt);
            live.player.altitude = altitude;
            live.hop_mps = climb;
        }
        live.steer = steer_toward(live.steer, live.input.steering, dt);
        if walled {
            // Gravity keeps running even when a wall blocks horizontal motion.
            live.player.speed_mph = 0.0;
            live.player.lateral_mps = 0.0;
            if !airborne {
                live.player.bearing =
                    (live.player.bearing + live.steer * WALL_TURN_DEG_PER_SEC * dt).rem_euclid(360.0);
            }
            continue;
        }
        if mode == Mode::Drive {
            step_road_car(&mut live.player, speed, live.steer, grip, airborne, dt);
            continue;
        }
        let mps = speed * 0.44704;
        let yaw = live.steer
            * YAW_DEG_PER_SEC
            * yaw_share(mps)
            * if mps > 0.0 { 1.0 } else { 0.0 };
        live.player.bearing = (live.player.bearing + yaw * dt).rem_euclid(360.0);
        // The car CARRIES a few degrees off its nose in a hard corner, and the
        // position goes along the travel: that is the drift. `offset` on the
        // bearing alone is a car pivoting on its own centre line.
        let travel = (live.player.bearing - slip_deg(live.steer, mps)).rem_euclid(360.0);
        let moved = speed * 0.44704 * dt;
        let (lat, lon) = offset(live.player.lat, live.player.lon, moved, travel);
        live.player.lat = lat;
        live.player.lon = lon;
        live.player.speed_mph = speed;
    }
    road_contacts::advance(room, dt);
    room_sandbox::step(room);
    update_checkpoints(room);
    finish_race(room);
    if room.race.is_none() {
        // The police aim after the cars move, like the ship and the turret: a
        // cruiser's shot leads the speeder it is behind TODAY, not last tick's pose.
        step_phoenix(room, dt);
        step_police(room, dt);
        step_arizona(room, dt);
        // The turret is stepped per car, before the trigger: a radar lock aims at
        // where everything is THIS tick, and `fire_shots` reads the finished barrel.
        let ids: Vec<String> = room.players.keys().cloned().collect();
        for id in &ids {
            step_turret(room, id, dt);
        }
        fire_shots(room);
        step_shots(room, dt);
    }
    // The street's own board: every car's best score, kept across restarts.
    // One compare per player per tick, and a write only when a number improves
    // (see `drive_leaderboard`), so a room's tick pays nothing for a table
    // nobody is reading.
    for live in room.players.values() {
        if live.bot {
            continue;
        }
        crate::drive_leaderboard::note(&live.player.name, live.player.score, live.player.lap);
    }
}

/// A cruiser on the grid: a body with a post, a pursuit and a gun.
#[derive(Clone, Debug)]
struct Police {
    id: String,
    lat: f64,
    lon: f64,
    bearing: f64,
    speed_mph: f64,
    /// The car this cruiser is after, kept across ticks like a turret's lock: a
    /// cruiser that re-picked the nearest speeder each tick would swing between
    /// two of them and chase neither.
    target: Option<String>,
    last_shot_tick: u64,
}

/// Which pass the bird is on: up, round, down, across.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Phase {
    #[default]
    Climb,
    Hunt,
    Dive,
    Strike,
    /// A walker: it owns the road and never leaves it.
    Walk,
}

/// The street's fire bird.
#[derive(Clone, Debug, Default)]
struct Phoenix {
    aloft: bool,
    lat: f64,
    lon: f64,
    altitude: f64,
    /// Where its HEAD points, which is what the page draws.
    bearing: f64,
    /// Where its wings take it: on a hunt the two differ, so a gun that leads
    /// the head puts paint several metres wide of the body.
    travel: f64,
    climb_mps: f64,
    phase: Phase,
    phase_tick: u64,
    phase_until: u64,
    hunt_alt: f64,
    orbit: f64,
    waypoint: usize,
    target: Option<String>,
    strike_alt: f64,
    dive_offset_m: f64,
    /// The tick a walker's last fan left it, so its volley is a clock.
    last_volley: u64,
    health: u16,
    last_hit_by: Option<String>,
    ashes_at: u64,
    /// Its own stream of numbers, so a hunt is reproducible and two risings
    /// are not the same hunt.
    seed: u32,
}

/// One of the lake's main-battery mounts.
#[derive(Clone, Debug)]
struct Turret {
    /// Where she stands along her centreline, as a fraction of her length.
    station: f64,
    /// How high the mount is: a forecastle gun sits lower than a midships one.
    height_m: f64,
    lat: f64,
    lon: f64,
    bearing: f64,
    target: Option<String>,
    reload_at: u64,
}

/// The ship at her berth. `active` is the STREET's answer, not hers: she is
/// always in the lake, and only a road that comes near it has her guns in play.
#[derive(Clone, Debug, Default)]
struct Arizona {
    active: bool,
    turrets: Vec<Turret>,
}

/// The ship at rest: four mounts down her own centreline, guns cold.
fn arizona_state() -> Arizona {
    Arizona {
        active: false,
        turrets: ARIZONA_TURRETS
            .iter()
            .map(|(station, height_m)| Turret {
                station: *station,
                height_m: *height_m,
                lat: ARIZONA_LAT,
                lon: ARIZONA_LON,
                bearing: ARIZONA_HEADING_DEG.rem_euclid(360.0),
                target: None,
                reload_at: 0,
            })
            .collect(),
    }
}

/// Whether this street is the lake's, and where her mounts stand if it is.
///
/// A route is a list of points and nothing else, so proximity is the whole test:
/// one point within `ARIZONA_STREET_REACH_M` of the berth and the four mounts are
/// placed along her hull, from the same station list her mesh is built with.
fn arizona_for_route(route: &[Point]) -> Arizona {
    let mut state = arizona_state();
    let near = route.iter().any(|point| {
        distance_m(point.lat, point.lon, ARIZONA_LAT, ARIZONA_LON) <= ARIZONA_STREET_REACH_M
    });
    if !near {
        return state;
    }
    state.active = true;
    for turret in state.turrets.iter_mut() {
        let (lat, lon) = offset(
            ARIZONA_LAT,
            ARIZONA_LON,
            turret.station * ARIZONA_LENGTH_M,
            ARIZONA_HEADING_DEG,
        );
        turret.lat = lat;
        turret.lon = lon;
    }
    state
}

/// Whether a point is inside her hull, waterline to the top of the barbettes.
///
/// The test is in the SHIP's frame: 60 m along her and 8 m abeam is on the deck,
/// 60 m along and 20 m abeam is in the lake. Paint does not sink a battleship.
fn arizona_hull_hit(lat: f64, lon: f64, altitude: f64) -> bool {
    if !lat.is_finite() || !lon.is_finite() || !altitude.is_finite() {
        return false;
    }
    if altitude < -0.5 || altitude > ARIZONA_HULL_HEIGHT_M {
        return false;
    }
    let north = (lat - ARIZONA_LAT) * 111_320.0;
    let east = (lon - ARIZONA_LON)
        * 111_320.0
        * ARIZONA_LAT.to_radians().cos().abs().max(0.01);
    let heading = ARIZONA_HEADING_DEG.to_radians();
    let along = east * heading.sin() + north * heading.cos();
    let across = east * heading.cos() - north * heading.sin();
    along.abs() <= ARIZONA_LENGTH_M / 2.0 && across.abs() <= ARIZONA_BEAM_M / 2.0
}

/// A cruiser on the grid, facing the way the street runs.
fn police_record(room: &mut Room, lat: f64, lon: f64, bearing: f64) -> Police {
    room.next_police += 1;
    Police {
        id: format!("{POLICE_SHOOTER}-{}", room.next_police),
        lat,
        lon,
        bearing,
        speed_mph: 0.0,
        target: None,
        // The shot clock is seeded so the lights are visible before the first
        // round.
        last_shot_tick: room.tick.saturating_sub(POLICE_FIRE_TICKS) + POLICE_WARN_TICKS,
    }
}

/// Two cruisers behind the grid, facing the way the round will be driven.
fn post_police(room: &mut Room) {
    room.police.clear();
    if room.route.len() < 2 {
        return;
    }
    let Some((start_lat, start_lon)) = room.route.first().map(|point| (point.lat, point.lon)) else {
        return;
    };
    let bearing = route_bearing(room.route.first(), room.route.get(1));
    for index in 0..POLICE_COUNT {
        let (lat, lon) = offset(
            start_lat,
            start_lon,
            POLICE_POST_BEHIND_M + index as f64 * POLICE_POST_GAP_M,
            bearing + 180.0,
        );
        let unit = police_record(room, lat, lon, bearing);
        room.police.push(unit);
    }
}

/// A cruiser joining a pursuit behind the speeder it was sent for.
fn dispatch_police(room: &mut Room, player_id: &str) {
    if room.police.len() >= POLICE_MAX || room.route.len() < 2 {
        return;
    }
    let Some(live) = room.players.get(player_id) else {
        return;
    };
    let (bearing, lat, lon) = (live.player.bearing, live.player.lat, live.player.lon);
    let (lat, lon) = offset(lat, lon, POLICE_SPAWN_BEHIND_M, bearing + 180.0);
    let unit = police_record(room, lat, lon, bearing);
    room.police.push(unit);
}

/// The police's tick: wake for a sustained speeder, chase, and fire from behind.
fn step_police(room: &mut Room, dt: f64) {
    if room.route.len() < 2 {
        room.police.clear();
        return;
    }
    if room.police.is_empty() {
        post_police(room);
    }
    for live in room.players.values_mut() {
        let speeding = live.dead_at.is_none()
            && mode_of(Some(live.player.mode)) == Mode::Drive
            && live.player.speed_mph > POLICE_LIMIT_MPH + POLICE_TOLERANCE_MPH;
        live.speeding_ticks = if speeding { live.speeding_ticks + 1 } else { 0 };
    }
    // A sustained speeder nothing is already near gets a cruiser of its own.
    let speeders: Vec<String> = room
        .players
        .values()
        .filter(|live| live.speeding_ticks >= POLICE_SUSTAIN_TICKS)
        .map(|live| live.player.id.clone())
        .collect();
    for id in speeders {
        let Some(live) = room.players.get(&id) else {
            continue;
        };
        let (lat, lon) = (live.player.lat, live.player.lon);
        let covered = room
            .police
            .iter()
            .any(|unit| distance_m(unit.lat, unit.lon, lat, lon) <= POLICE_DISPATCH_M);
        if !covered {
            dispatch_police(room, &id);
        }
    }
    // Hold a live target, else take the nearest speeder in reach.
    for index in 0..room.police.len() {
        let held = room.police[index].target.clone();
        let keep = held
            .as_ref()
            .and_then(|id| room.players.get(id))
            .is_some_and(|live| {
                live.dead_at.is_none() && live.speeding_ticks >= POLICE_SUSTAIN_TICKS
            });
        if !keep {
            room.police[index].target = None;
        }
        if room.police[index].target.is_none() {
            let (unit_lat, unit_lon) = (room.police[index].lat, room.police[index].lon);
            let mut best: Option<(String, f64)> = None;
            for live in room.players.values() {
                if live.speeding_ticks < POLICE_SUSTAIN_TICKS
                    || mode_of(Some(live.player.mode)) != Mode::Drive
                {
                    continue;
                }
                let away = distance_m(unit_lat, unit_lon, live.player.lat, live.player.lon);
                if away > POLICE_ENGAGE_M {
                    continue;
                }
                if best
                    .as_ref()
                    .is_none_or(|(_, closest)| away < *closest)
                {
                    best = Some((live.player.id.clone(), away));
                }
            }
            room.police[index].target = best.map(|(id, _)| id);
        }
    }
    let tick = room.tick;
    let mut fired: Vec<(f64, f64, f64, f64, f64, f64, f64)> = Vec::new();
    for index in 0..room.police.len() {
        let target = room.police[index]
            .target
            .as_ref()
            .and_then(|id| room.players.get(id))
            .map(|live| {
                (
                    live.player.lat,
                    live.player.lon,
                    live.player.altitude,
                    live.player.bearing,
                    live.player.speed_mph,
                )
            });
        let unit = &mut room.police[index];
        let Some((target_lat, target_lon, target_alt, target_bearing, target_mph)) = target else {
            unit.speed_mph = (unit.speed_mph - POLICE_BRAKE_MPH_PER_SEC * dt).max(0.0);
            continue;
        };
        let away = distance_m(unit.lat, unit.lon, target_lat, target_lon);
        let desired = bearing_to(unit.lat, unit.lon, target_lat, target_lon);
        let turn = (((desired - unit.bearing + 540.0) % 360.0) - 180.0)
            .clamp(-POLICE_TURN_DEG_PER_SEC * dt, POLICE_TURN_DEG_PER_SEC * dt);
        unit.bearing = (unit.bearing + turn).rem_euclid(360.0);
        let want = if away > POLICE_HOLD_M {
            POLICE_CHASE_MPH
        } else {
            0.0
        };
        let rate = if want > unit.speed_mph {
            POLICE_ACCEL_MPH_PER_SEC
        } else {
            POLICE_BRAKE_MPH_PER_SEC
        };
        unit.speed_mph += (want - unit.speed_mph).clamp(-rate * dt, rate * dt);
        if unit.speed_mph > 0.2 && away > POLICE_HOLD_M {
            let travel = (away - POLICE_HOLD_M).min(unit.speed_mph * 0.44704 * dt);
            let (lat, lon) = offset(unit.lat, unit.lon, travel, unit.bearing);
            unit.lat = lat;
            unit.lon = lon;
        }
        if away <= POLICE_FIRE_M
            && angle_delta(unit.bearing, desired).abs() < 25.0
            && tick.saturating_sub(unit.last_shot_tick) >= POLICE_FIRE_TICKS
        {
            unit.last_shot_tick = tick;
            fired.push((
                unit.lat,
                unit.lon,
                target_lat,
                target_lon,
                target_alt,
                target_bearing,
                target_mph,
            ));
        }
    }
    for (from_lat, from_lon, target_lat, target_lon, target_alt, bearing, mph) in fired {
        // Lead the speeder: a 92 m/s round takes 0.4 s over 38 m, and a car at
        // 120 mph has moved 21 m in that time. The room solves the intercept and
        // the ball then has to fly there, exactly like a player's shot.
        let distance = distance_m(from_lat, from_lon, target_lat, target_lon);
        let straight = bearing_to(from_lat, from_lon, target_lat, target_lon);
        let (east, north) = (
            mph * 0.44704 * bearing.to_radians().sin(),
            mph * 0.44704 * bearing.to_radians().cos(),
        );
        let (dx, dy) = (
            distance * straight.to_radians().sin(),
            distance * straight.to_radians().cos(),
        );
        let seconds = intercept_seconds(dx, dy, east, north, POLICE_SHOT_SPEED_MPS)
            .unwrap_or(distance / POLICE_SHOT_SPEED_MPS);
        let (aim_lat, aim_lon) = offset(target_lat, target_lon, mph * 0.44704 * seconds, bearing);
        let aimed = distance_m(from_lat, from_lon, aim_lat, aim_lon);
        let heading = bearing_to(from_lat, from_lon, aim_lat, aim_lon);
        let Some(pitch) = launch_pitch_deg(aimed, target_alt - MUZZLE_HEIGHT_M) else {
            continue;
        };
        let horizontal = POLICE_SHOT_SPEED_MPS * pitch.to_radians().cos();
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: POLICE_SHOOTER.to_string(),
            lat: from_lat,
            lon: from_lon,
            altitude: MUZZLE_HEIGHT_M,
            east: horizontal * heading.to_radians().sin(),
            north: horizontal * heading.to_radians().cos(),
            up: POLICE_SHOT_SPEED_MPS * pitch.to_radians().sin(),
            range: POLICE_REACH_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: tick,
        });
    }
    if room.shots.len() > 96 {
        let drop = room.shots.len() - 96;
        room.shots.drain(0..drop);
    }
}

/// One city's box, as `frontend/src-tauri/boss-streets.json` spells it.
#[derive(Clone, Debug, serde::Deserialize)]
struct BossStreet {
    boss: String,
    #[serde(rename = "minLat")]
    min_lat: f64,
    #[serde(rename = "maxLat")]
    max_lat: f64,
    #[serde(rename = "minLon")]
    min_lon: f64,
    #[serde(rename = "maxLon")]
    max_lon: f64,
}

/// The boxes, compiled in from the one list the check validates.
///
/// There is no second copy of the extents to go stale.
fn boss_streets() -> &'static [BossStreet] {
    static STREETS: std::sync::OnceLock<Vec<BossStreet>> = std::sync::OnceLock::new();
    STREETS.get_or_init(|| {
        serde_json::from_str(include_str!("../boss-streets.json"))
            .expect("boss-streets.json is the room's own list")
    })
}

/// The monster a street raises: the city's own, or the fire bird.
///
/// A room is handed a ROUTE and nothing else — no city name, no geocode — so a
/// bounding box is the whole of a city's identity here. Anywhere else on earth
/// keeps the fire bird rather than going without a foe.
fn boss_of_route(route: &[Point]) -> &'static str {
    let Some(head) = route.first() else {
        return PHOENIX_ID;
    };
    boss_streets()
        .iter()
        .find(|street| {
            head.lat >= street.min_lat
                && head.lat <= street.max_lat
                && head.lon >= street.min_lon
                && head.lon <= street.max_lon
        })
        .map(|street| match street.boss.as_str() {
            GODZILLA_ID => GODZILLA_ID,
            KONG_ID => KONG_ID,
            _ => PHOENIX_ID,
        })
        .unwrap_or(PHOENIX_ID)
}

/// Which foe this room is running.
fn boss_of(room: &Room) -> &'static str {
    if room.boss.is_empty() {
        PHOENIX_ID
    } else {
        room.boss
    }
}

fn boss_name(boss: &str) -> &'static str {
    match boss {
        GODZILLA_ID => "Godzilla",
        KONG_ID => "King Kong",
        _ => "Phoenix",
    }
}

/// The height the room reports for its foe: air for a bird, road for a kaiju.
fn boss_altitude_m(boss: &str) -> f64 {
    if boss == PHOENIX_ID {
        PHOENIX_ALT_M
    } else {
        0.0
    }
}

/// Whether this street's foe fights from the AIR. One switch, because the
/// difference is a fact about the monster and not a tuning knob.
fn flies_of(boss: &str) -> bool {
    boss_altitude_m(boss) > 0.0
}

/// The bird's tick: rise, climb, circle a car, dive, cross it, and climb again.
fn step_phoenix(room: &mut Room, dt: f64) {
    // No street, or nobody to threaten: the ashes stay cold. A room with an
    // empty road has nowhere to put a giant bird and no one to spit at.
    if room.route.len() < 3 || room.players.is_empty() {
        return;
    }
    if !room.phoenix.aloft {
        if room.tick.saturating_sub(room.phoenix.ashes_at) >= PHOENIX_ASHES_TICKS {
            rise_phoenix(room);
        }
        return;
    }
    if !flies_of(boss_of(room)) {
        patrol_phoenix(room, dt);
        spit_phoenix(room);
        return;
    }
    match room.phoenix.phase {
        Phase::Climb => step_climb(room, dt),
        Phase::Hunt => step_hunt_circle(room, dt),
        Phase::Dive => step_dive(room, dt),
        Phase::Strike => step_strike(room, dt),
        // A walker never climbs: `step_phoenix` sends it down the patrol above.
        Phase::Walk => patrol_phoenix(room, dt),
    }
}

/// The walker's patrol: follow the room's route, re-pointing at each waypoint.
fn patrol_phoenix(room: &mut Room, dt: f64) {
    let waypoint = room.phoenix.waypoint;
    let Some((point_lat, point_lon)) = room
        .route
        .get(waypoint)
        .or_else(|| room.route.last())
        .map(|point| (point.lat, point.lon))
    else {
        return;
    };
    let (lat, lon) = (room.phoenix.lat, room.phoenix.lon);
    let away = distance_m(lat, lon, point_lat, point_lon);
    if away <= PHOENIX_WAYPOINT_RADIUS_M {
        room.phoenix.waypoint = (waypoint + 1) % room.route.len().max(1);
        return;
    }
    let bearing = bearing_to(lat, lon, point_lat, point_lon);
    let (next_lat, next_lon) = offset(lat, lon, (PHOENIX_SPEED_MPS * dt).min(away), bearing);
    let phoenix = &mut room.phoenix;
    phoenix.bearing = bearing;
    phoenix.travel = bearing;
    phoenix.lat = next_lat;
    phoenix.lon = next_lon;
    phoenix.climb_mps = 0.0;
}

/// A walker's volley: a fan of balls down the road, centred on the nearest car.
///
/// "At all in their path" is why it is a FAN and not a homing shot: the monster
/// spits where the road goes, and whoever is standing there is painted.
fn spit_phoenix(room: &mut Room) {
    let tick = room.tick;
    if tick.saturating_sub(room.phoenix.last_volley) < PHOENIX_VOLLEY_TICKS {
        return;
    }
    room.phoenix.last_volley = tick;
    let boss = boss_of(room);
    let target = nearest_car(room);
    let (from_lat, from_lon, from_alt) =
        (room.phoenix.lat, room.phoenix.lon, room.phoenix.altitude);
    let bearing = room.phoenix.bearing;
    let speed = PHOENIX_SPEED_MPS;
    let own_east = speed * room.phoenix.travel.to_radians().sin();
    let own_north = speed * room.phoenix.travel.to_radians().cos();
    let contact_altitude = target
        .as_ref()
        .and_then(|(id, _, _, _)| room.players.get(id))
        .map(|live| live.player.altitude);
    let solution = match (&target, contact_altitude) {
        (Some((_, lat, lon, _)), Some(altitude)) => solve_shot(
            from_lat,
            from_lon,
            from_alt,
            *lat,
            *lon,
            altitude + AIM_BODY_M,
            0.0,
            0.0,
            own_east,
            own_north,
            PHOENIX_SHOT_SPEED_MPS,
            3.0,
        ),
        _ => None,
    };
    let step = if PHOENIX_BALLS_PER_VOLLEY > 1 {
        PHOENIX_SPREAD_DEG / (PHOENIX_BALLS_PER_VOLLEY - 1) as f64
    } else {
        0.0
    };
    let centre = match solution {
        Some((heading, pitch, _)) => Some((heading, pitch)),
        None => target.as_ref().map(|(_, lat, lon, _)| {
            (
                bearing_to(from_lat, from_lon, *lat, *lon),
                -PHOENIX_SHOT_PITCH_DEG,
            )
        }),
    }
    .unwrap_or((bearing, -PHOENIX_SHOT_PITCH_DEG));
    let (heading, pitch) = centre;
    let horizontal = PHOENIX_SHOT_SPEED_MPS * pitch.to_radians().cos();
    let to_east = horizontal * heading.to_radians().sin();
    let to_north = horizontal * heading.to_radians().cos();
    for index in 0..PHOENIX_BALLS_PER_VOLLEY {
        let angle = ((index as f64 - (PHOENIX_BALLS_PER_VOLLEY - 1) as f64 / 2.0) * step)
            .to_radians();
        let east = to_east * angle.cos() + to_north * angle.sin() + own_east;
        let north = to_north * angle.cos() - to_east * angle.sin() + own_north;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: boss.to_string(),
            lat: from_lat,
            lon: from_lon,
            altitude: from_alt,
            east,
            north,
            up: PHOENIX_SHOT_SPEED_MPS * pitch.to_radians().sin(),
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: tick,
        });
    }
}

/// A rising: a whole bird, at the height the street gives it.
///
/// Not at route[0]: that is where every car is seated, and a 24 m bird rising on
/// top of the grid fills the screen and lands its first pass at point-blank. It
/// rises ahead, in view and out of reach, and climbs where it rose.
fn rise_phoenix(room: &mut Room) {
    let boss = boss_of(room);
    let index = point_along_route(&room.route, PHOENIX_RISE_AHEAD_M);
    let last = room.route.len().saturating_sub(1);
    let start = room
        .route
        .get(index)
        .map(|point| (point.lat, point.lon))
        .unwrap_or((0.0, 0.0));
    let next = room
        .route
        .get(index + 1)
        .or_else(|| index.checked_sub(1).and_then(|back| room.route.get(back)))
        .map(|point| (point.lat, point.lon))
        .unwrap_or(start);
    let tick = room.tick;
    // The seed is the room's own clock and street, so the same room at the same
    // tick always hunts the same way, and every later rising hunts differently.
    let seed = (tick as u32)
        .wrapping_mul(2_654_435_761)
        ^ (room.route.len() as u32).wrapping_mul(40_503)
        ^ ((index + 1) as u32).wrapping_mul(2_246_822_519);
    let phoenix = &mut room.phoenix;
    phoenix.aloft = true;
    phoenix.health = PHOENIX_MAX_HEALTH;
    phoenix.lat = start.0;
    phoenix.lon = start.1;
    phoenix.bearing = bearing_to(start.0, start.1, next.0, next.1);
    phoenix.travel = phoenix.bearing;
    phoenix.climb_mps = 0.0;
    phoenix.last_hit_by = None;
    phoenix.altitude = boss_altitude_m(boss);
    phoenix.waypoint = (index + 1).min(last);
    phoenix.target = None;
    phoenix.phase_tick = tick;
    phoenix.phase_until = tick;
    phoenix.seed = seed | 1;
    phoenix.last_volley = tick;
    if flies_of(boss) {
        begin_climb(room);
    } else {
        phoenix.phase = Phase::Walk;
        phoenix.hunt_alt = 0.0;
    }
}

/// The first waypoint at least `metres` along the route, by walking it.
fn point_along_route(route: &[Point], metres: f64) -> usize {
    let mut travelled = 0.0;
    for index in 0..route.len().saturating_sub(1) {
        let (head, tail) = (&route[index], &route[index + 1]);
        travelled += distance_m(head.lat, head.lon, tail.lat, tail.lon);
        if travelled >= metres {
            return index + 1;
        }
    }
    route.len().saturating_sub(1)
}

/// Where the nearest live car is, for the hunt and the pass that follows it.
fn nearest_car(room: &Room) -> Option<(String, f64, f64, f64)> {
    let mut best: Option<(String, f64, f64, f64)> = None;
    for live in room.players.values() {
        // A wreck is not a victim: it is already painted, and a bird that dives
        // on one is a bird nobody has to dodge.
        if live.dead_at.is_some() {
            continue;
        }
        let away = distance_m(
            room.phoenix.lat,
            room.phoenix.lon,
            live.player.lat,
            live.player.lon,
        );
        if best.as_ref().is_none_or(|(_, _, _, closest)| away < *closest) {
            best = Some((
                live.player.id.clone(),
                live.player.lat,
                live.player.lon,
                away,
            ));
        }
    }
    best
}

/// The car the bird is hunting: the one it picked, unless that car is gone.
fn hunt_target(room: &Room, id: &Option<String>) -> Option<(String, f64, f64, f64, f64)> {
    if let Some(id) = id {
        if let Some(live) = room.players.get(id) {
            if live.dead_at.is_none() {
                return Some((
                    id.clone(),
                    live.player.lat,
                    live.player.lon,
                    live.player.bearing,
                    live.player.altitude,
                ));
            }
        }
    }
    let (id, lat, lon, _) = nearest_car(room)?;
    let live = room.players.get(&id)?;
    Some((
        id.clone(),
        lat,
        lon,
        live.player.bearing,
        live.player.altitude,
    ))
}

/// The next number in the foe's own stream, in [0, 1).
fn next_random(phoenix: &mut Phoenix) -> f64 {
    phoenix.seed = phoenix
        .seed
        .wrapping_mul(1_664_525)
        .wrapping_add(1_013_904_223);
    phoenix.seed as f64 / 4_294_967_296.0
}

fn random_between(phoenix: &mut Phoenix, low: f64, high: f64) -> f64 {
    low + (high - low) * next_random(phoenix)
}

/// Climb to a fresh hunting height: the start of every pass.
fn begin_climb(room: &mut Room) {
    let tick = room.tick;
    let phoenix = &mut room.phoenix;
    phoenix.phase = Phase::Climb;
    phoenix.phase_tick = tick;
    phoenix.hunt_alt = random_between(
        phoenix,
        PHOENIX_HUNT_ALT_M - PHOENIX_HUNT_ALT_SPREAD_M,
        PHOENIX_HUNT_ALT_M + PHOENIX_HUNT_ALT_SPREAD_M,
    );
}

/// The ascent: straight up, where it rose.
fn step_climb(room: &mut Room, dt: f64) {
    let tick = room.tick;
    let phoenix = &mut room.phoenix;
    let next = phoenix.hunt_alt.min(phoenix.altitude + PHOENIX_CLIMB_MPS * dt);
    phoenix.climb_mps = if next > phoenix.altitude {
        PHOENIX_CLIMB_MPS
    } else {
        0.0
    };
    phoenix.altitude = next;
    if phoenix.altitude < phoenix.hunt_alt {
        return;
    }
    phoenix.phase = Phase::Hunt;
    phoenix.phase_tick = tick;
    let low = (PHOENIX_HUNT_TICKS - PHOENIX_HUNT_TICKS_SPREAD / 2) as f64;
    let high = (PHOENIX_HUNT_TICKS + PHOENIX_HUNT_TICKS_SPREAD / 2) as f64;
    let hold = random_between(phoenix, low, high).round() as u64;
    phoenix.phase_until = tick + hold;
    // Which shoulder it circles over is this pass's own: two hunts do not turn
    // the same way.
    phoenix.orbit = if next_random(phoenix) < 0.5 { -1.0 } else { 1.0 };
}

/// The search: a ring around the nearest car, head turning across the street.
fn step_hunt_circle(room: &mut Room, dt: f64) {
    let tick = room.tick;
    let nearest = nearest_car(room);
    let mut dive = false;
    {
        let phoenix = &mut room.phoenix;
        if let Some((id, car_lat, car_lon, away)) = nearest {
            let inward = bearing_to(phoenix.lat, phoenix.lon, car_lat, car_lon);
            // The tangent, bent toward the middle when the car has run out from
            // under the ring and away from it when the ring has closed in.
            let bend = ((away - PHOENIX_ORBIT_M) / PHOENIX_ORBIT_M)
                .atan()
                .to_degrees();
            let travel = (inward + phoenix.orbit * (90.0 - bend.min(85.0))).rem_euclid(360.0);
            let (lat, lon) = offset(phoenix.lat, phoenix.lon, PHOENIX_SPEED_MPS * dt, travel);
            phoenix.lat = lat;
            phoenix.lon = lon;
            // Its wings go along `travel`; its HEAD scans either side of it, so
            // a gun can lead the body rather than the gaze.
            phoenix.travel = travel;
            phoenix.bearing =
                (travel + (tick as f64 * 0.07).sin() * PHOENIX_SCAN_DEG).rem_euclid(360.0);
            phoenix.altitude = phoenix.hunt_alt + (tick as f64 * 0.05).sin() * 1.5;
            phoenix.climb_mps = 1.5 * (tick as f64 * 0.05).cos();
            phoenix.target = Some(id);
        } else {
            // Nothing to circle: keep turning and wait for the next car.
            phoenix.bearing = (phoenix.bearing + 12.0 * dt).rem_euclid(360.0);
            phoenix.climb_mps = 0.0;
        }
        dive = tick >= phoenix.phase_until;
    }
    if dive {
        begin_dive(room);
    }
}

/// Pick a victim and come down on it: a strafing line, not a plumb drop.
fn begin_dive(room: &mut Room) {
    let tick = room.tick;
    let target = hunt_target(room, &room.phoenix.target);
    let phoenix = &mut room.phoenix;
    phoenix.phase = Phase::Dive;
    phoenix.phase_tick = tick;
    phoenix.target = target.map(|(id, _, _, _, _)| id);
    // Every run is its own: how low it comes, and which shoulder it comes in
    // over. The payload lands on the same car either way, out of a different sky.
    phoenix.strike_alt = PHOENIX_STRIKE_ALT_M + random_between(phoenix, -1.5, 3.0);
    let side = if next_random(phoenix) < 0.5 { -1.0 } else { 1.0 };
    phoenix.dive_offset_m =
        random_between(phoenix, PHOENIX_STRIKE_OFFSET_M * 0.35, PHOENIX_STRIKE_OFFSET_M) * side;
}

/// The swoop: a fast, descending run onto a point BESIDE the victim.
fn step_dive(room: &mut Room, dt: f64) {
    let Some((_, car_lat, car_lon, car_bearing, _)) = hunt_target(room, &room.phoenix.target) else {
        begin_climb(room);
        return;
    };
    let mut arrived = false;
    {
        let phoenix = &mut room.phoenix;
        let (aim_lat, aim_lon) =
            offset(car_lat, car_lon, phoenix.dive_offset_m, car_bearing + 90.0);
        let away = distance_m(phoenix.lat, phoenix.lon, aim_lat, aim_lon);
        phoenix.bearing = bearing_to(phoenix.lat, phoenix.lon, aim_lat, aim_lon);
        phoenix.travel = phoenix.bearing;
        let (lat, lon) = offset(
            phoenix.lat,
            phoenix.lon,
            (PHOENIX_DIVE_SPEED_MPS * dt).min(away),
            phoenix.bearing,
        );
        phoenix.lat = lat;
        phoenix.lon = lon;
        // The descent is priced by the distance LEFT, not by a flat rate: a bird
        // that runs out of road still ten metres up would strafe from above the
        // roofs, and the payload would not be the low pass the street promises.
        let closing = (away / PHOENIX_DIVE_SPEED_MPS).max(dt);
        let needed = (phoenix.altitude - phoenix.strike_alt) / closing;
        let descent = PHOENIX_DIVE_MPS.max(needed);
        let next = phoenix.strike_alt.max(phoenix.altitude - descent * dt);
        phoenix.climb_mps = if next < phoenix.altitude { -descent } else { 0.0 };
        phoenix.altitude = next;
        arrived = phoenix.altitude <= phoenix.strike_alt + 1e-9 || away <= 4.0;
    }
    if arrived {
        begin_strike(room);
    }
}

/// The low pass: fire the crop the moment the bird is over its victim.
fn begin_strike(room: &mut Room) {
    let tick = room.tick;
    room.phoenix.phase = Phase::Strike;
    room.phoenix.phase_tick = tick;
    strike_phoenix(room);
}

/// The pass itself: hold the height and keep the ground coming.
fn step_strike(room: &mut Room, dt: f64) {
    let tick = room.tick;
    let mut done = false;
    {
        let phoenix = &mut room.phoenix;
        phoenix.travel = phoenix.bearing;
        let (lat, lon) = offset(
            phoenix.lat,
            phoenix.lon,
            PHOENIX_DIVE_SPEED_MPS * dt,
            phoenix.bearing,
        );
        phoenix.lat = lat;
        phoenix.lon = lon;
        let elapsed = tick.saturating_sub(phoenix.phase_tick) as f64;
        phoenix.altitude = phoenix.strike_alt + (elapsed * 0.18).sin() * 0.8;
        // 0.8 m of bob at 0.18 rad per tick: about ±2.9 m/s of vertical speed.
        phoenix.climb_mps = 2.88 * (elapsed * 0.18).cos();
        done = tick.saturating_sub(phoenix.phase_tick) >= PHOENIX_STRIKE_TICKS;
    }
    if done {
        room.phoenix.target = None;
        begin_climb(room);
    }
}

/// The payload: the whole crop, in one fan, aimed at the road under the bird.
///
/// A dozen balls with the middle of the fan solved to the victim's own body, so
/// the paint arrives where the car is instead of raining somewhere down the
/// street. The bird's own speed and descent are added to every barrel, which is
/// why a fan thrown from a 34 m/s dive still lands where it was aimed.
fn strike_phoenix(room: &mut Room) {
    let tick = room.tick;
    let target = hunt_target(room, &room.phoenix.target);
    let speed = phoenix_speed_mps(room);
    let (from_lat, from_lon, from_alt) =
        (room.phoenix.lat, room.phoenix.lon, room.phoenix.altitude);
    let travel = room.phoenix.travel;
    let climb = room.phoenix.climb_mps;
    let own_east = speed * travel.to_radians().sin();
    let own_north = speed * travel.to_radians().cos();
    // The car is moving too: a payload solved to where it IS lands behind it.
    let target_velocity = target
        .as_ref()
        .and_then(|(id, _, _, _, _)| room.players.get(id))
        .map(|live| {
            let mps = live.player.speed_mph * 0.44704;
            let bearing = live.player.bearing.to_radians();
            (mps * bearing.sin(), mps * bearing.cos())
        })
        .unwrap_or((0.0, 0.0));
    let solution = target.as_ref().and_then(|(_, lat, lon, _, altitude)| {
        solve_shot(
            from_lat,
            from_lon,
            from_alt,
            *lat,
            *lon,
            altitude + AIM_BODY_M,
            target_velocity.0,
            target_velocity.1,
            own_east,
            own_north,
            PHOENIX_SHOT_SPEED_MPS,
            3.0,
        )
    });
    let (heading, pitch, _) = solution.unwrap_or_else(|| {
        // No arc to the car: keep the steep spit at the road under the bird.
        let away = target
            .as_ref()
            .map(|(_, lat, lon, _, _)| distance_m(from_lat, from_lon, *lat, *lon))
            .unwrap_or(PHOENIX_STRIKE_OFFSET_M);
        let drop = target
            .as_ref()
            .map(|(_, _, _, _, altitude)| from_alt - altitude)
            .unwrap_or(from_alt);
        let pitch = launch_pitch_deg_with(away.max(1.0), -drop, PHOENIX_SHOT_SPEED_MPS)
            .unwrap_or(-12.0);
        (room.phoenix.bearing, pitch, 0.0)
    });
    let horizontal = PHOENIX_SHOT_SPEED_MPS * pitch.to_radians().cos();
    let to_east = horizontal * heading.to_radians().sin();
    let to_north = horizontal * heading.to_radians().cos();
    let step = if PHOENIX_STRIKE_BALLS > 1 {
        PHOENIX_STRIKE_SPREAD_DEG / (PHOENIX_STRIKE_BALLS - 1) as f64
    } else {
        0.0
    };
    for index in 0..PHOENIX_STRIKE_BALLS {
        // The fan is a rotation of the muzzle-relative shot, not of its ground
        // velocity: the bird's own motion must survive every barrel.
        let angle = ((index as f64 - (PHOENIX_STRIKE_BALLS - 1) as f64 / 2.0) * step)
            .to_radians();
        let east = to_east * angle.cos() + to_north * angle.sin() + own_east;
        let north = to_north * angle.cos() - to_east * angle.sin() + own_north;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: PHOENIX_ID.to_string(),
            lat: from_lat,
            lon: from_lon,
            altitude: from_alt,
            east,
            north,
            up: PHOENIX_SHOT_SPEED_MPS * pitch.to_radians().sin() + climb,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: tick,
        });
    }
}

/// The speed the foe is making, for the row the page reads.
fn phoenix_speed_mps(room: &Room) -> f64 {
    match room.phoenix.phase {
        Phase::Dive | Phase::Strike => PHOENIX_DIVE_SPEED_MPS,
        Phase::Hunt | Phase::Walk => PHOENIX_SPEED_MPS,
        Phase::Climb => 0.0,
    }
}

/// The foe as the page sees it: one more row in `players`.
///
/// `health` is a percentage because that is what the scoreboard's bar means, and
/// the row is absent while the bird is ashes — a health bar at zero would read as
/// a dead player, not a boss that is coming back.
fn phoenix_row(room: &Room) -> Option<Player> {
    let phoenix = &room.phoenix;
    if !phoenix.aloft {
        return None;
    }
    Some(Player {
        id: boss_of(room).to_string(),
        name: boss_name(boss_of(room)).to_string(),
        lat: phoenix.lat,
        lon: phoenix.lon,
        bearing: phoenix.bearing,
        speed_mph: phoenix_speed_mps(room) / 0.44704,
        lateral_mps: 0.0,
        impact_mps: None,
        mode: "fly",
        altitude: phoenix.altitude,
        health: (phoenix.health as f64 / PHOENIX_MAX_HEALTH as f64 * 100.0)
            .round()
            .clamp(1.0, 100.0) as u8,
        score: 0,
        lap: 0,
        checkpoint: 0,
        connected: true,
        turret: None,
        lock: None,
        bot: false,
    })
}

/// A firing solution from one muzzle at one moving contact, in room metres.
///
/// The lead is solved first and the arc second, which is the order the page's
/// own solver uses: the shell is aimed where the car WILL be, and the elevation
/// is what carries it there. Returns heading (degrees), pitch (degrees) and the
/// flight time the answer assumed.
#[allow(clippy::too_many_arguments)]
fn solve_shot(
    from_lat: f64,
    from_lon: f64,
    from_altitude: f64,
    target_lat: f64,
    target_lon: f64,
    target_altitude: f64,
    target_east: f64,
    target_north: f64,
    // The muzzle's own motion. A bird striking at 34 m/s does not fire from a
    // standing start: without this, a payload solved to a car lands long.
    shooter_east: f64,
    shooter_north: f64,
    speed: f64,
    max_seconds: f64,
) -> Option<(f64, f64, f64)> {
    let cos = from_lat.to_radians().cos().abs().max(0.01);
    let dx = (target_lon - from_lon) * 111_320.0 * cos;
    let dy = (target_lat - from_lat) * 111_320.0;
    // The intercept is solved in the MUZZLE's frame: the ball leaves at `speed`
    // relative to a shooter that is already moving.
    let relative_east = target_east - shooter_east;
    let relative_north = target_north - shooter_north;
    let seconds =
        intercept_seconds_with(dx, dy, relative_east, relative_north, speed, max_seconds)
            .unwrap_or_else(|| (dx.hypot(dy) / speed).min(max_seconds));
    let aim_dx = dx + relative_east * seconds;
    let aim_dy = dy + relative_north * seconds;
    let heading = aim_dx.atan2(aim_dy).to_degrees().rem_euclid(360.0);
    let pitch = launch_pitch_deg_with(
        aim_dx.hypot(aim_dy),
        target_altitude - from_altitude,
        speed,
    )?;
    Some((heading, pitch, seconds))
}

/// Turn a bearing toward another by at most `max_deg`, the short way round.
fn slew_bearing(from: f64, to: f64, max_deg: f64) -> f64 {
    let delta = ((to - from + 540.0) % 360.0) - 180.0;
    (from + delta.clamp(-max_deg, max_deg)).rem_euclid(360.0)
}

/// One tick of the lake's guns.
///
/// Each mount takes a victim of its own — the nearest car in reach that no other
/// mount has claimed, so four mounts on four cars rather than four barrels on the
/// same bumper — swings at 30°/s, and fires when it bears. A car behind a
/// building is not modelled here: the room has no buildings at all (the PAGE owns
/// that veto), so "in sight" is the guns' own arc and their dead zone.
fn step_arizona(room: &mut Room, dt: f64) {
    if !room.arizona.active {
        return;
    }
    let tick = room.tick;
    // id, lat, lon, altitude, east, north
    let targets: Vec<(String, f64, f64, f64, f64, f64)> = room
        .players
        .values()
        .filter(|live| live.dead_at.is_none())
        .map(|live| {
            let mps = live.player.speed_mph * 0.44704;
            let bearing = live.player.bearing.to_radians();
            (
                live.player.id.clone(),
                live.player.lat,
                live.player.lon,
                live.player.altitude,
                mps * bearing.sin(),
                mps * bearing.cos(),
            )
        })
        .collect();
    if targets.is_empty() {
        for turret in room.arizona.turrets.iter_mut() {
            turret.target = None;
        }
        return;
    }
    let shell_seconds = (ARIZONA_BALL_TICKS * TICK_MS) as f64 / 1000.0;
    let mut claimed: Vec<String> = Vec::new();
    // (lat, lon, altitude, heading, pitch): collected because the mounts are
    // borrowed from the room a ball is pushed into.
    let mut shots: Vec<(f64, f64, f64, f64, f64)> = Vec::new();
    for turret in room.arizona.turrets.iter_mut() {
        let mut best: Option<(usize, f64, f64, f64)> = None;
        for (index, target) in targets.iter().enumerate() {
            let away = distance_m(turret.lat, turret.lon, target.1, target.2);
            if away > ARIZONA_RANGE_M || away < ARIZONA_DEAD_ZONE_M {
                continue;
            }
            let Some((heading, pitch, _seconds)) = solve_shot(
                turret.lat,
                turret.lon,
                turret.height_m,
                target.1,
                target.2,
                target.3 + AIM_BODY_M,
                target.4,
                target.5,
                0.0,
                0.0,
                ARIZONA_SHOT_SPEED_MPS,
                shell_seconds,
            ) else {
                continue;
            };
            // The mount's own elevation limits are the arc's, not the sight's: a
            // lead that needs 40° of climb is not a shot she can take.
            if !(-25.0..=30.0).contains(&pitch) {
                continue;
            }
            // An unclaimed car first: a second mount only doubles up when there
            // is nobody else in the water.
            let cost = away + if claimed.contains(&target.0) { ARIZONA_RANGE_M } else { 0.0 };
            if best
                .as_ref()
                .is_none_or(|(_, best_cost, _, _)| cost < *best_cost)
            {
                best = Some((index, cost, heading, pitch));
            }
        }
        let Some((index, _cost, heading, pitch)) = best else {
            turret.target = None;
            continue;
        };
        turret.target = Some(targets[index].0.clone());
        turret.bearing = slew_bearing(turret.bearing, heading, ARIZONA_SLEW_DEG_PER_SEC * dt);
        if angle_delta(turret.bearing, heading).abs() > ARIZONA_FIRE_CONE_DEG {
            continue;
        }
        if tick < turret.reload_at {
            continue;
        }
        turret.reload_at = tick + ARIZONA_RELOAD_TICKS;
        claimed.push(targets[index].0.clone());
        shots.push((turret.lat, turret.lon, turret.height_m, heading, pitch));
    }
    for (lat, lon, altitude, heading, pitch) in shots {
        let horizontal = ARIZONA_SHOT_SPEED_MPS * pitch.to_radians().cos();
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: ARIZONA_ID.to_string(),
            lat,
            lon,
            altitude,
            east: horizontal * heading.to_radians().sin(),
            north: horizontal * heading.to_radians().cos(),
            up: ARIZONA_SHOT_SPEED_MPS * pitch.to_radians().sin(),
            range: ARIZONA_RANGE_M,
            life_ticks: ARIZONA_BALL_TICKS,
            born_tick: tick,
        });
    }
}

/// The shortest way round to a bearing, at most `step` degrees in one tick.
///
/// Degrees are a circle, not a line: easing 359° toward 1° the long way would
/// turn the turret the whole way round the car, which is the one thing a
/// tracking barrel must never do.
fn turn_toward(from: f64, to: f64, step: f64) -> f64 {
    let delta = (to - from + 540.0).rem_euclid(360.0) - 180.0;
    if delta.abs() <= step {
        to.rem_euclid(360.0)
    } else {
        (from + delta.signum() * step).rem_euclid(360.0)
    }
}

/// A contact the radar can hold: where it is, and how high it rides.
struct Contact {
    id: String,
    lat: f64,
    lon: f64,
    altitude: f64,
}

/// The contact a car's radar is holding, or none.
///
/// A lock is something the room KEEPS, not a fresh decision every tick: a barrel
/// that re-picked the nearest car each tick would flicker between two contacts
/// that trade places, and would never actually track either. A held contact is
/// dropped when it wrecks, leaves, or passes `AUTO_KEEP_M`; the next one is the
/// nearest thing inside `AUTO_RANGE_M`.
fn radar_contact(
    room: &Room,
    shooter: &str,
    lat: f64,
    lon: f64,
    held: Option<&str>,
) -> Option<Contact> {
    if let Some(id) = held {
        if let Some(target) = room.players.get(id) {
            if target.dead_at.is_none()
                // Paint crosses modes: a car may hold a low plane and a plane
                // may hold a car. `step_turret` keeps the trigger shut until an
                // arc to the contact's height can be solved.
                && distance_m(lat, lon, target.player.lat, target.player.lon) <= AUTO_KEEP_M
            {
                return Some(Contact {
                    id: id.to_string(),
                    lat: target.player.lat,
                    lon: target.player.lon,
                    altitude: target.player.altitude,
                });
            }
        }
    }
    let mut best: Option<(f64, Contact)> = None;
    for (id, target) in room.players.iter() {
        if id == shooter || target.dead_at.is_some() {
            continue;
        }
        let away = distance_m(lat, lon, target.player.lat, target.player.lon);
        if away > AUTO_RANGE_M {
            continue;
        }
        if best.as_ref().is_none_or(|(seen, _)| away < *seen) {
            best = Some((
                away,
                Contact {
                    id: id.clone(),
                    lat: target.player.lat,
                    lon: target.player.lon,
                    altitude: target.player.altitude,
                },
            ));
        }
    }
    best.map(|(_, contact)| contact)
}

/// One tick of a car's turret: point it, hold what the radar sees, arm the gun.
///
/// This is the auto-targeting system, and it lives in the ROOM because "did that
/// ball fire" is the room's question — a page that decided its own hits would be
/// a second authority. The page asks for a bearing (`aim`) or switches `auto` on,
/// and the room does the scanning, the tracking and — when the contact is inside
/// the ball's 38 m reach and an arc can be solved to its height — the firing.
fn step_turret(room: &mut Room, id: &str, dt: f64) {
    let Some(live) = room.players.get(id) else {
        return;
    };
    let bearing = live.player.bearing;
    if !live.aimed {
        // A car that has never asked for a turret keeps its barrel on its nose:
        // every page built before the turret existed still shoots where it drives.
        let live = room.players.get_mut(id).unwrap();
        live.turret = bearing;
        live.player.turret = None;
        live.player.lock = None;
        live.auto_fire = false;
        return;
    }
    let auto = live.input.auto;
    let aim = live.input.aim;
    let lat = live.player.lat;
    let lon = live.player.lon;
    let altitude = live.player.altitude;
    let turret = live.turret;
    let held = live.lock.clone();
    let contact = if auto {
        radar_contact(room, id, lat, lon, held.as_deref())
    } else {
        None
    };
    let want = match &contact {
        Some(contact) => bearing_to(lat, lon, contact.lat, contact.lon),
        None if auto => bearing,
        None => aim.unwrap_or(bearing),
    };
    let next = turn_toward(turret, want, TURRET_RATE_DEG_PER_SEC * dt);
    let auto_fire = contact.as_ref().is_some_and(|contact| {
        let away = distance_m(lat, lon, contact.lat, contact.lon);
        away <= SHOT_RANGE_M
            && angle_delta(next, want) <= AUTO_FIRE_CONE_DEG
            && launch_pitch_deg(away, contact.altitude - (altitude + MUZZLE_HEIGHT_M)).is_some()
    });
    let live = room.players.get_mut(id).unwrap();
    live.turret = next;
    live.lock = contact.as_ref().map(|contact| contact.id.clone());
    live.auto_fire = auto_fire;
    // The wire carries the barrel only when it is off the nose (see `Player`).
    live.player.turret = Some((next * 10.0).round() / 10.0)
        .filter(|turret| angle_delta(*turret, bearing) >= 0.06);
    live.player.lock = contact.map(|contact| contact.id);
}

/// Every trigger spawns one paintball, on the cooldown — the page's, or the
/// turret's own when auto fire is armed.
///
/// The ball leaves along the TURRET's bearing, not the car's: the gun is on a
/// mount that turns all the way round, so a driver looking over their shoulder
/// can paint the car behind them and a radar lock can paint one beside them.
fn fire_shots(room: &mut Room) {
    let mut ready: Vec<(String, f64, f64, f64, f64)> = Vec::new();
    for (id, live) in room.players.iter() {
        if !live.input.fire && !live.auto_fire {
            continue;
        }
        if live.dead_at.is_some() {
            continue;
        }
        if live
            .last_shot
            .is_some_and(|tick| room.tick.saturating_sub(tick) < SHOT_COOLDOWN_TICKS)
        {
            continue;
        }
        ready.push((
            id.clone(),
            live.player.lat,
            live.player.lon,
            live.turret,
            live.player.altitude,
        ));
    }
    for (shooter_id, lat, lon, turret, shooter_alt) in ready {
        if let Some(shooter) = room.players.get_mut(&shooter_id) {
            shooter.last_shot = Some(room.tick);
        }
        let aim = aim_point(room, &shooter_id, shooter_alt, lat, lon, turret);
        let heading = bearing_to(lat, lon, aim.0, aim.1);
        // The arc is solved to the target (see `launch_pitch_deg`): a car ahead
        // gets a flat shot that arrives, instead of the old lob that crested at
        // 1.6 m and dived into the road short of it.
        let pitch = aim
            .2
            .and_then(|height| {
                launch_pitch_deg(
                    distance_m(lat, lon, aim.0, aim.1),
                    height - (shooter_alt + MUZZLE_HEIGHT_M),
                )
            })
            .unwrap_or(SHOT_PITCH_DEG);
        let horizontal = SHOT_SPEED_MPS * pitch.to_radians().cos();
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: shooter_id,
            lat,
            lon,
            // A hood-mounted marker sits on the roof; a plane's sits on the
            // wing, at the height it is flying.
            altitude: shooter_alt + MUZZLE_HEIGHT_M,
            east: horizontal * heading.to_radians().sin(),
            north: horizontal * heading.to_radians().cos(),
            up: SHOT_SPEED_MPS * pitch.to_radians().sin(),
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
    }
    // A held trigger on a big room is bounded by the cooldown and the flight
    // time; this is only a backstop so a wedged tick cannot grow without end.
    if room.shots.len() > 96 {
        let drop = room.shots.len() - 96;
        room.shots.drain(0..drop);
    }
}

/// Where to point a fresh ball: at the car in the cone, where it will BE.
///
/// The cone is aim assist, not the hit test. A ball fired straight down the
/// nose would need a 26 m lead on a car doing 60 mph the other way, which no
/// keyboard can give; so the room aims at the intercept and the ball then has to
/// fly there and break on whatever it meets. A car that turns away is a miss.
fn aim_point(
    room: &Room,
    shooter: &str,
    altitude: f64,
    lat: f64,
    lon: f64,
    bearing: f64,
) -> (f64, f64, Option<f64>) {
    let mut best: Option<(f64, String)> = None;
    for (id, live) in room.players.iter() {
        if id == shooter || live.dead_at.is_some() {
            continue;
        }
        // Paint crosses modes, but only where the arc can reach: a low plane
        // can be led from the road and a car can be led from the air. A plane
        // at its cruising height is left alone rather than led into a miss.
        let distance = distance_m(lat, lon, live.player.lat, live.player.lon);
        if distance > SHOT_RANGE_M {
            continue;
        }
        let rise_m = live.player.altitude + AIM_BODY_M - (altitude + MUZZLE_HEIGHT_M);
        if launch_pitch_deg(distance, rise_m).is_none() {
            continue;
        }
        let angle = bearing_to(lat, lon, live.player.lat, live.player.lon);
        if angle_delta(bearing, angle) > AIM_CONE_DEG {
            continue;
        }
        if best.as_ref().is_none_or(|(seen, _)| distance < *seen) {
            best = Some((distance, id.clone()));
        }
    }
    let Some((distance, target_id)) = best else {
        return {
            let (end_lat, end_lon) = offset(lat, lon, SHOT_RANGE_M, bearing);
            (end_lat, end_lon, None)
        };
    };
    let Some(target) = room.players.get(&target_id) else {
        return {
            let (end_lat, end_lon) = offset(lat, lon, SHOT_RANGE_M, bearing);
            (end_lat, end_lon, None)
        };
    };
    let speed = target.player.speed_mph * 0.44704;
    let east = speed * target.player.bearing.to_radians().sin();
    let north = speed * target.player.bearing.to_radians().cos();
    // Local metres from the muzzle, east/north.
    let cos = lat.to_radians().cos().abs().max(0.01);
    let dx = (target.player.lon - lon) * 111_320.0 * cos;
    let dy = (target.player.lat - lat) * 111_320.0;
    let flight = intercept_seconds(dx, dy, east, north, SHOT_SPEED_MPS)
        .unwrap_or(distance / SHOT_SPEED_MPS)
        .min(SHOT_LIFETIME.as_secs_f64());
    let (aim_lat, aim_lon) = offset(
        target.player.lat,
        target.player.lon,
        speed * flight,
        target.player.bearing,
    );
    // The third number is what the shot's elevation is solved from; the aim
    // itself is unchanged, so a lead is still where the car will be.
    (aim_lat, aim_lon, Some(target.player.altitude + AIM_BODY_M))
}

/// When a ball at `speed` meets a target with a constant velocity, or never.
///
/// `|d + v t| = s t`, squared: `(v·v − s²)t² + 2(d·v)t + d·d = 0`. The smaller
/// positive root is the first meeting; a target pulling away faster than the
/// ball has no positive root at all.
fn intercept_seconds(dx: f64, dy: f64, vx: f64, vy: f64, speed: f64) -> Option<f64> {
    intercept_seconds_with(dx, dy, vx, vy, speed, SHOT_LIFETIME.as_secs_f64())
}

/// The same meeting, over a flight the caller budgets for: a shell aimed 550 m
/// across the lake is in the air for six seconds, not the 1.5 a car's ball gets.
fn intercept_seconds_with(
    dx: f64,
    dy: f64,
    vx: f64,
    vy: f64,
    speed: f64,
    max_seconds: f64,
) -> Option<f64> {
    let a = vx * vx + vy * vy - speed * speed;
    let b = 2.0 * (dx * vx + dy * vy);
    let c = dx * dx + dy * dy;
    let usable = |t: f64| (t.is_finite() && t > 0.0 && t <= max_seconds).then_some(t);
    if a.abs() < 1e-6 {
        return if b.abs() < 1e-9 { None } else { usable(-c / b) };
    }
    let discriminant = b * b - 4.0 * a * c;
    if discriminant < 0.0 {
        return None;
    }
    let root = discriminant.sqrt();
    [(-b - root) / (2.0 * a), (-b + root) / (2.0 * a)]
        .into_iter()
        .filter_map(usable)
        .min_by(|left, right| left.total_cmp(right))
}

/// The launch elevation that carries a ball through a point `metres` away and
/// `rise_m` above the muzzle, or none when no arc can reach it.
///
/// The room fired every ball on the fixed `SHOT_PITCH_DEG`, so a target above a
/// car's roof was unreachable by the picture even when the scoreboard paid for
/// it. Solving the FLATTER of the two ballistic roots is the direct shot; the
/// steeper one is a mortar, which reads as a lob the page cannot draw.
fn launch_pitch_deg(metres: f64, rise_m: f64) -> Option<f64> {
    launch_pitch_deg_with(metres, rise_m, SHOT_SPEED_MPS)
}

/// The same arc at any muzzle speed: her guns throw a shell at 95 m/s, which a
/// 60 m/s car's ball would fall 60 m short of over the water.
fn launch_pitch_deg_with(metres: f64, rise_m: f64, speed: f64) -> Option<f64> {
    if !(metres > 0.5) || !rise_m.is_finite() {
        return None;
    }
    let gravity = SHOT_GRAVITY_MPS2;
    let v2 = speed * speed;
    let root = v2 * v2 - gravity * (gravity * metres * metres + 2.0 * rise_m * v2);
    if root < 0.0 {
        return None;
    }
    let pitch = (v2 - root.sqrt()).atan2(gravity * metres).to_degrees();
    (pitch.is_finite() && pitch.abs() <= 45.0).then_some(pitch)
}

/// Advance every ball, break the ones that hit, and drop the ones that land.
fn step_shots(room: &mut Room, dt: f64) {
    let tick = room.tick;
    let boss = boss_of(room);
    let Room {
        players,
        shots,
        splats,
        police,
        phoenix,
        ..
    } = room;
    splats.retain(|splat| tick.saturating_sub(splat.at_tick) <= SPLAT_LIFETIME_TICKS);
    let mut landed: Vec<(u64, String, Option<String>, f64, f64, f64)> = Vec::new();
    for ball in shots.iter_mut() {
        let previous = (ball.lat, ball.lon);
        let speed = ball.east.hypot(ball.north);
        if speed > 1e-9 {
            let heading = ball.east.atan2(ball.north).to_degrees().rem_euclid(360.0);
            let (lat, lon) = offset(ball.lat, ball.lon, speed * dt, heading);
            ball.lat = lat;
            ball.lon = lon;
        }
        ball.altitude += ball.up * dt;
        ball.up -= SHOT_GRAVITY_MPS2 * dt;
        let mut hit: Option<String> = None;
        // The foe is a body in the AIR, not a circle painted on the road, so a
        // ball has to reach its height as well as its shadow.
        if ball.altitude >= -0.3 && ball.shooter != boss && phoenix.aloft {
            let away = distance_m(ball.lat, ball.lon, phoenix.lat, phoenix.lon);
            let rise = ball.altitude - phoenix.altitude;
            if away.hypot(rise) <= PHOENIX_RADIUS_M {
                hit = Some(boss.to_string());
            }
        }
        if ball.altitude >= -0.3 {
            // A cruiser is a body on the road: paint that reaches one is
            // ABSORBED. It is tested before the players so a ball cannot pass
            // through the police to reach the car behind them. The ball has to
            // be at the cruiser's own height: a ball flying between a plane
            // and a car passes OVER a cruiser in the lane, not through it.
            if ball.altitude <= SHOT_HIT_HEIGHT_M
                && police.iter().any(|unit| {
                    segment_distance_m(
                        previous.0,
                        previous.1,
                        ball.lat,
                        ball.lon,
                        unit.lat,
                        unit.lon,
                    ) <= SHOT_HIT_RADIUS_M
                })
            {
                hit = Some(POLICE_SHOOTER.to_string());
            }
            // And the ship: paint does not sink a battleship. A ball that
            // reaches her hull is ABSORBED — there is nothing in the room's
            // vocabulary for paint on 30 m of steel, and she is the one target
            // on the water that shooting does nothing to.
            if hit.is_none() && ball.shooter != ARIZONA_ID && arizona_hull_hit(ball.lat, ball.lon, ball.altitude) {
                hit = Some(ARIZONA_ID.to_string());
            }
            let mut nearest = SHOT_HIT_RADIUS_M;
            for (id, live) in players.iter() {
                if id == &ball.shooter || live.dead_at.is_some() {
                    continue;
                }
                // A ball breaks on a target at ITS OWN height. The band is the
                // ball's height tolerance, not a ban on other modes: a plane
                // that comes down inside the ball's reach can be painted from
                // the road, and its ball can paint a car below it. A plane at
                // cruising height is outside both the band and the arc.
                if (ball.altitude - live.player.altitude).abs() > SHOT_HIT_HEIGHT_M {
                    continue;
                }
                let away = segment_distance_m(
                    previous.0,
                    previous.1,
                    ball.lat,
                    ball.lon,
                    live.player.lat,
                    live.player.lon,
                );
                if hit.is_none() && away <= nearest {
                    nearest = away;
                    hit = Some(id.clone());
                }
            }
        }
        // A ball's REACH, not just its clock. A shot with nothing to hit used
        // to fly its whole 1.5 s — about 90 m down a street — and land near the
        // horizon, where its splash is a dot. `SHOT_RANGE_M` is the distance
        // the aim works at and the one a person can see paint land on.
        let flown =
            speed * tick.saturating_sub(ball.born_tick) as f64 * (TICK_MS as f64 / 1000.0);
        let expired = ball.altitude <= 0.0
            || flown >= ball.range
            || tick.saturating_sub(ball.born_tick) >= ball.life_ticks;
        if hit.is_some() || expired {
            landed.push((
                ball.id,
                ball.shooter.clone(),
                hit,
                ball.lat,
                ball.lon,
                ball.altitude,
            ));
        }
    }
    for (shot_id, shooter_id, victim_id, lat, lon, altitude) in landed {
        shots.retain(|ball| ball.id != shot_id);
        let Some(victim_id) = victim_id else {
            continue;
        };
        // Paint on whatever the ball broke against: the page draws this splat
        // on the victim (the foe and a driver are followed by id; a cruiser is
        // found at the impact point). Points are a separate question below.
        splats.push(Splat {
            id: shot_id,
            shooter: shooter_id.clone(),
            victim: victim_id.clone(),
            lat,
            lon,
            altitude,
            at_tick: tick,
        });
        // A kill pays NOTHING — an antagonist is something to survive, not a
        // bag of points.
        if victim_id == boss {
            if phoenix.aloft {
                phoenix.last_hit_by = Some(shooter_id.clone());
                phoenix.health = phoenix.health.saturating_sub(HIT_DAMAGE as u16);
                if phoenix.health == 0 {
                    phoenix.aloft = false;
                    phoenix.ashes_at = tick;
                    // Out of the sky, back to the road it came from: the row
                    // disappears, so the height it died at must not survive into
                    // the next rising.
                    phoenix.altitude = 0.0;
                    phoenix.phase = Phase::Climb;
                    phoenix.target = None;
                }
            }
            continue;
        }
        // A cruiser is solid but not a score target: the paint shows on it,
        // the ball is gone, and the shooter gets no point.
        if victim_id == POLICE_SHOOTER {
            continue;
        }
        // Her hull absorbs what reaches it: the paint shows on the steel,
        // nothing is paid, and nothing breaks.
        if victim_id == ARIZONA_ID {
            continue;
        }
        let from_police = shooter_id == POLICE_SHOOTER;
        let from_arizona = shooter_id == ARIZONA_ID;
        let from_foe = shooter_id == boss;
        let Some(victim) = players.get_mut(&victim_id) else {
            continue;
        };
        // Every antagonist hurts a driver's score: the ship by gunnery, the
        // police by shooting a speeder. A shell off a battleship hits harder
        // than either.
        let damage = if from_police {
            POLICE_SHOT_DAMAGE
        } else if from_arizona {
            ARIZONA_SHOT_DAMAGE
        } else if from_foe {
            PHOENIX_SHOT_DAMAGE
        } else {
            HIT_DAMAGE
        };
        victim.player.health = victim.player.health.saturating_sub(damage);
        let wrecked = victim.player.health == 0;
        if wrecked {
            victim.dead_at = Some(Instant::now());
        }
        if from_police {
            // A police round is the street's own antagonist: being hit COSTS a
            // point, and a beginner is never punished below zero.
            victim.player.score = victim.player.score.saturating_sub(POLICE_POINT_PENALTY);
        } else if from_arizona {
            victim.player.score = victim.player.score.saturating_sub(ARIZONA_POINT_PENALTY);
        } else if from_foe {
            victim.player.score = victim.player.score.saturating_sub(PHOENIX_POINT_PENALTY);
        }
        if !from_police && !from_arizona && !from_foe {
            if let Some(shooter) = players.get_mut(&shooter_id) {
                shooter.player.score += POINTS_PER_HIT;
                if wrecked {
                    shooter.player.score += POINTS_PER_WRECK;
                }
            }
        }
    }
}

/// How far a point is from a segment, both in local metres.
///
/// A 50 ms tick carries a ball 3 m, so testing only its end position would let
/// a hit pass THROUGH a car between two ticks; this is the swept test.
fn segment_distance_m(
    from_lat: f64,
    from_lon: f64,
    to_lat: f64,
    to_lon: f64,
    lat: f64,
    lon: f64,
) -> f64 {
    let cos = from_lat.to_radians().cos().abs().max(0.01);
    let local = |point_lat: f64, point_lon: f64| {
        (
            (point_lon - from_lon) * 111_320.0 * cos,
            (point_lat - from_lat) * 111_320.0,
        )
    };
    let (bx, by) = local(to_lat, to_lon);
    let (px, py) = local(lat, lon);
    let length2 = bx * bx + by * by;
    let t = if length2 <= 1e-9 {
        0.0
    } else {
        ((px * bx + py * by) / length2).clamp(0.0, 1.0)
    };
    (px - bx * t).hypot(py - by * t)
}

fn update_checkpoints(room: &mut Room) {
    if room.route.len() < 3 {
        return;
    }
    let checkpoints = checkpoint_indices(&room.route);
    let mut returning = Vec::new();
    // A flier is not on the road, so it cannot cross a checkpoint. Without this
    // an air fight over the start line scored laps for flying through the air.
    for live in room
        .players
        .values_mut()
        .filter(|live| live.dead_at.is_none() && mode_of(Some(live.player.mode)) == Mode::Drive)
    {
        let target = checkpoints
            .get(live.player.checkpoint.min(checkpoints.len() - 1))
            .copied()
            .unwrap_or(0);
        let point = &room.route[target];
        if distance_m(live.player.lat, live.player.lon, point.lat, point.lon) <= 9.0 {
            live.player.checkpoint += 1;
            if live.player.checkpoint >= checkpoints.len() {
                live.player.lap += 1;
                live.player.score += 3;
                live.player.checkpoint = 0;
                if room.race.is_some() && live.player.lap >= RACE_LAPS {
                    continue;
                }
                if let (Some(start), Some(next)) = (room.route.first(), room.route.get(1)) {
                    if room.race.is_some() {
                        returning.push(live.player.id.clone());
                    } else {
                        live.player.lat = start.lat;
                        live.player.lon = start.lon;
                    }
                    live.player.bearing = route_bearing(Some(start), Some(next));
                    live.player.speed_mph = 0.0;
                    live.player.lateral_mps = 0.0;
                    live.player.altitude = 0.0;
                    live.hop_mps = 0.0;
                    live.steer = 0.0;
                    live.pass_offset = 0.0;
                }
            }
        }
    }
    // Reserve slots one at a time, including simultaneous lap completions.
    returning.sort();
    for id in returning {
        let start = &room.route[0];
        let pos = open_grid_position(room, start.lat, start.lon, room.players[&id].player.bearing);
        if let Some(live) = room.players.get_mut(&id) {
            (live.player.lat, live.player.lon) = pos;
        }
    }
}

fn checkpoint_indices(route: &[Point]) -> Vec<usize> {
    let last = route.len().saturating_sub(1);
    let step = ((route.len() as f64) / 5.0).ceil() as usize;
    let mut out: Vec<usize> = (1..=4)
        .map(|part| (part * step).min(last))
        .filter(|index| *index > 0)
        .collect();
    out.push(last);
    out.dedup();
    out
}

fn snapshot(room: &Room) -> Snapshot {
    let mut players: Vec<Player> = room
        .players
        .values()
        .map(|live| live.player.clone())
        .collect();
    // The street's foe is one more row, so a page draws it as a player with a
    // health bar rather than as a second kind of thing.
    if room.race.is_none() {
        if let Some(row) = phoenix_row(room) {
            players.push(row);
        }
    }
    if room.race.is_some() {
        let gates = checkpoint_indices(&room.route);
        players.sort_by(|a, b| race_order(a, b, &room.route, &gates));
    } else {
        players.sort_by(|a, b| b.score.cmp(&a.score)
            .then(b.lap.cmp(&a.lap))
            .then(a.id.cmp(&b.id)));
    }
    Snapshot {
        kind: "snapshot",
        tick: room.tick,
        route: room.route.iter().map(|point| PointOut { lat: point.lat, lon: point.lon }).collect(),
        players,
        prop_hits: room.sandbox.as_ref().map(|world|world.hits.clone()).unwrap_or_default(),
        sandbox: room.sandbox.as_ref().map(|world| world.poses()).unwrap_or_default(),
        shots: room
            .shots
            .iter()
            .map(|ball| ShotOut {
                id: ball.id,
                shooter: ball.shooter.clone(),
                lat: ball.lat,
                lon: ball.lon,
                altitude: ball.altitude,
            })
            .collect(),
        splats: room
            .splats
            .iter()
            .map(|splat| SplatOut {
                id: splat.id,
                shooter: splat.shooter.clone(),
                victim: splat.victim.clone(),
                lat: splat.lat,
                lon: splat.lon,
                altitude: splat.altitude,
                age_ms: room.tick.saturating_sub(splat.at_tick) * TICK_MS,
            })
            .collect(),
        police: room
            .police
            .iter()
            .map(|unit| PoliceOut {
                id: unit.id.clone(),
                lat: unit.lat,
                lon: unit.lon,
                bearing: unit.bearing,
                speed_mph: unit.speed_mph,
            })
            .collect(),
        match_out: room.race.as_ref().map(|race| {
            let elapsed = room
                .tick
                .saturating_sub(race.started_tick)
                .saturating_mul(TICK_MS);
            MatchOut {
                race: true,
                countdown_ms: race.started_tick.saturating_sub(room.tick) * TICK_MS,
                round: race.round,
                state: if race.ended { "ended" } else { "live" },
                remaining_ms: if race.ended { 0 } else { RACE_MATCH_MS.saturating_sub(elapsed) },
                match_ms: RACE_MATCH_MS,
                winner: race.winner.clone(),
            }
        }),
    }
}

fn leave(room: &SharedRoom, player_id: &str) {
    let Ok(mut room) = room.lock() else {
        return;
    };
    leave_locked(&mut room, player_id);
}

fn leave_locked(room: &mut Room, player_id: &str) {
    if let Some(live) = room.players.get_mut(player_id) {
        live.player.connected = false;
        live.last_seen = Instant::now();
    }
    clear_race_if_no_humans(room);
}

fn clean_name(input: &str) -> String {
    let name = input.trim().chars().take(18).collect::<String>();
    if name.is_empty() { "Driver".into() } else { name }
}

fn road_speed(speed: f64, input: &Input, grip: f64, dt: f64) -> f64 {
    // Older clients and bots send switches. Pressure can only reduce their force.
    if input.throttle {
        let gas = input.throttle_amount.unwrap_or(1.0).clamp(0.0, 1.0);
        (speed + 20.0 * gas * grip * dt).min(MAX_SPEED_MPH)
    } else if input.brake && speed <= 0.0 && input.brake_amount.is_some() {
        // The page sends pedal pressure. Legacy brake switches and bots only stop.
        let pressure = input.brake_amount.unwrap_or_default().clamp(0.0, 1.0);
        (speed - 9.0 * pressure * grip * dt).max(-12.0)
    } else if speed < 0.0 {
        // Rebound is signed. Let it coast back to rest without a second impulse.
        (speed + 7.0 * dt).min(0.0)
    } else if input.brake {
        let brake = input.brake_amount.unwrap_or(1.0).clamp(0.0, 1.0);
        (speed - 42.0 * brake * grip * dt).max(0.0)
    } else {
        (speed - 7.0 * dt).max(0.0)
    }
}

// Same rotating velocity frame and tyre curve as stepVehicle in drive.util.ts.
fn step_road_car(car: &mut Player, speed: f64, steer: f64, grip: f64, airborne: bool, dt: f64) {
    let mps = speed * 0.44704;
    if !airborne {
        let yaw = steer * YAW_DEG_PER_SEC * yaw_share(mps) * grip * dt * mps.signum();
        car.bearing = (car.bearing + yaw).rem_euclid(360.0);
        let (sin, cos) = yaw.to_radians().sin_cos();
        let forward = mps * cos + car.lateral_mps * sin;
        let swung = car.lateral_mps * cos - mps * sin;
        let bite = 10.0 - 8.8 * slip_share(forward);
        car.lateral_mps = if swung.abs() < 1e-4 { 0.0 } else { swung * (-bite * grip * dt).exp() };
        let angle = car.lateral_mps.abs().atan2(forward.abs()).to_degrees();
        let slide = (angle / SLIP_DEG).min(1.6);
        let force = if slide <= 1.0 { slide } else { 1.0 - 0.28 * (slide - 1.0) / 0.6 };
        let scrub = 6.0 * slide * slide * force * dt / grip;
        car.speed_mph = forward.signum() * (forward.abs() / 0.44704 - scrub).clamp(0.0, MAX_SPEED_MPH);
    }
}

fn integrate_to(speed: f64, throttle: bool, brake: bool, dt: f64, ceiling: f64) -> f64 {
    let delta = if brake { -42.0 } else if throttle { 20.0 } else { -7.0 };
    (speed + delta * dt).clamp(0.0, ceiling)
}

/// One frame of a flier's height: the pedals do not change it, `rise`/`lower`
/// do, and neither means HOLD — a plane at altitude stays there.
fn climb_toward(altitude: f64, rise: bool, lower: bool, dt: f64) -> f64 {
    let rate = if rise {
        CLIMB_MPS
    } else if lower {
        -CLIMB_MPS
    } else {
        0.0
    };
    (altitude + rate * dt).clamp(FLY_MIN_ALT_M, FLY_MAX_ALT_M)
}

/// One frame of a car in the air: up under the launch, then down under the hop's
/// own gravity, and never through the road.
fn step_hop(altitude: f64, climb_mps: f64, dt: f64) -> (f64, f64) {
    let next = climb_mps - JUMP_GRAVITY_MPS2 * dt;
    // Trapezoid, not the launch value alone: exact for a parabola, where the
    // plain step overshoots the apex by `g·t·dt/2`.
    let up = altitude.max(0.0) + ((climb_mps + next) / 2.0) * dt;
    if up <= 0.0 {
        return (0.0, 0.0);
    }
    (up, next)
}

/// One frame of the wheel: it eases toward the request, and straightening is
/// quicker than winding on, the way a rack self-centres.
fn steer_toward(steer: f64, target: f64, dt: f64) -> f64 {
    let start = steer.clamp(-1.0, 1.0);
    let want = target.clamp(-1.0, 1.0);
    let centring = want == 0.0 || (start != 0.0 && start.signum() != want.signum());
    let rate = if centring { STEER_RETURN_PER_SEC } else { STEER_RATE_PER_SEC };
    let delta = want - start;
    let step = rate * dt;
    if delta.abs() <= step {
        want
    } else {
        start + delta.signum() * step
    }
}

/// How much of full lock becomes yaw at this speed: none standing still, most
/// just off idle, ebbing as speed rises.
fn yaw_share(mps: f64) -> f64 {
    let speed = mps.abs();
    let rolling = (speed / YAW_FLOOR_MPS).clamp(0.0, 1.0);
    rolling / (1.0 + speed / YAW_HALF_MPS)
}

/// The share of the full slip angle this speed can hold, 0..1.
fn slip_share(mps: f64) -> f64 {
    let speed = mps.abs();
    // A CURVE, not a line: the straight ramp kinked at both ends, so a car
    // crossing ~17 mph gained slip in one tick. The host's `slipShare` is the
    // same smoothstep; keep them together.
    let at = ((speed - SLIP_FROM_MPS) / (SLIP_FULL_MPS - SLIP_FROM_MPS)).clamp(0.0, 1.0);
    at * at * (3.0 - 2.0 * at)
}

/// How far the nose points off the travel, in degrees; positive is nose right.
fn slip_deg(steer: f64, mps: f64) -> f64 {
    let sign = if mps < 0.0 { -1.0 } else { 1.0 };
    steer.clamp(-1.0, 1.0) * SLIP_DEG * slip_share(mps) * sign
}

fn offset(lat: f64, lon: f64, metres: f64, bearing: f64) -> (f64, f64) {
    let angle = bearing.to_radians();
    let north = metres * angle.cos();
    let east = metres * angle.sin();
    let cos = lat.to_radians().cos().abs().max(0.01);
    (lat + north / 111_320.0, lon + east / (111_320.0 * cos))
}

fn distance_m(a_lat: f64, a_lon: f64, b_lat: f64, b_lon: f64) -> f64 {
    let to_radians = std::f64::consts::PI / 180.0;
    let d_lat = (b_lat - a_lat) * to_radians;
    let d_lon = (b_lon - a_lon) * to_radians;
    let a = (d_lat / 2.0).sin().powi(2)
        + (a_lat * to_radians).cos() * (b_lat * to_radians).cos() * (d_lon / 2.0).sin().powi(2);
    6_371_000.0 * 2.0 * a.sqrt().min(1.0).asin()
}

fn bearing_to(lat: f64, lon: f64, target_lat: f64, target_lon: f64) -> f64 {
    let from_lat = lat.to_radians();
    let to_lat = target_lat.to_radians();
    let d_lon = (target_lon - lon).to_radians();
    let east = d_lon.sin() * to_lat.cos();
    let north = from_lat.cos() * to_lat.sin() - from_lat.sin() * to_lat.cos() * d_lon.cos();
    ((east.atan2(north).to_degrees()) + 360.0) % 360.0
}

fn route_bearing(first: Option<&Point>, next: Option<&Point>) -> f64 {
    first.zip(next)
        .map(|(from, to)| bearing_to(from.lat, from.lon, to.lat, to.lon))
        .unwrap_or(0.0)
}

fn angle_delta(a: f64, b: f64) -> f64 {
    ((b - a + 540.0) % 360.0 - 180.0).abs()
}

fn peer_allowed(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(|v4| peer_allowed(IpAddr::V4(v4)))
            .unwrap_or_else(|| v6.is_loopback() || v6.is_unique_local()),
    }
}

fn primary_ipv4() -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(8, 8, 8, 8), 80)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() => Some(ip),
        _ => None,
    }
}

fn pseudo_clock() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;

    /// Two cars on the room's own route, A behind B, both facing east.
    fn firing_squad() -> (Room, String, String) {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![Point { lat: 0.0, lon: 0.0 }, Point { lat: 0.0, lon: 0.01 }],
                mode: None,
            },
        )
        .unwrap();
        let b = enter(
            &mut room,
            Join { name: "B".into(), resume_token: None, route: vec![], mode: None },
        )
        .unwrap();
        room.players.get_mut(&b).unwrap().player.lat = 0.0;
        room.players.get_mut(&b).unwrap().player.lon = 12.0 / 111_320.0;
        room.players.get_mut(&b).unwrap().player.bearing = 90.0;
        (room, a, b)
    }

    /// A room with one car on an eastbound street, and its cruisers posted.
    fn patrolled_street() -> (Room, String) {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![Point { lat: 33.0, lon: -112.0 }, Point { lat: 33.0, lon: -111.99 }],
                mode: None,
            },
        )
        .unwrap();
        step_police(&mut room, TICK_MS as f64 / 1000.0);
        (room, a)
    }

    #[test]
    fn the_police_post_behind_the_grid_and_come_out_on_the_wire() {
        let (room, _) = patrolled_street();
        assert_eq!(room.police.len(), POLICE_COUNT);
        // Posted BEHIND the grid, facing the way the round is driven: the
        // street runs east, so a cruiser sits west of it and looks east.
        let first = &room.police[0];
        assert!(first.lon < -112.0, "a cruiser posts behind the start line");
        assert!((first.bearing - 90.0).abs() < 1.0, "facing down the street");
        let wire = snapshot(&room);
        assert_eq!(wire.police.len(), POLICE_COUNT);
        assert_eq!(wire.police[0].id, format!("{POLICE_SHOOTER}-1"));
    }

    #[test]
    fn a_police_round_costs_a_point_and_less_paint_than_paint_does() {
        let (mut room, a) = patrolled_street();
        let (lat, lon) = {
            let player = &room.players.get(&a).unwrap().player;
            (player.lat, player.lon)
        };
        room.players.get_mut(&a).unwrap().player.score = 3;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: POLICE_SHOOTER.to_string(),
            lat,
            lon,
            altitude: MUZZLE_HEIGHT_M,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: POLICE_REACH_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        let live = room.players.get(&a).unwrap();
        assert_eq!(live.player.score, 2, "a police round takes a point");
        assert_eq!(live.player.health, 100 - POLICE_SHOT_DAMAGE);
        assert!(room.splats.iter().any(|splat| splat.shooter == POLICE_SHOOTER));
    }

    #[test]
    fn paint_that_reaches_a_cruiser_is_absorbed_and_pays_nothing() {
        let (mut room, a) = patrolled_street();
        let (lat, lon) = (room.police[0].lat, room.police[0].lon);
        room.players.get_mut(&a).unwrap().player.score = 4;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: a.clone(),
            lat,
            lon,
            altitude: MUZZLE_HEIGHT_M,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        assert!(room.shots.is_empty(), "the ball broke on the cruiser");
        let splat = room.splats.first().expect("paint shows on the cruiser");
        assert_eq!(splat.victim, POLICE_SHOOTER);
        assert_eq!(splat.shooter, a);
        assert_eq!(room.players.get(&a).unwrap().player.score, 4);
    }

    #[test]
    fn paint_over_a_cruiser_flies_on_to_its_target() {
        let (mut room, car, plane) = mixed_squad(FLY_MIN_ALT_M);
        // Put the plane over the start line and the car 20 m east of it, with a
        // cruiser on the road midway between them.
        room.players.get_mut(&car).unwrap().player.lon = 20.0 / 111_320.0;
        room.players.get_mut(&plane).unwrap().player.lon = 0.0;
        room.police.push(Police {
            id: format!("{POLICE_SHOOTER}-1"),
            lat: 0.0,
            lon: 10.0 / 111_320.0,
            bearing: 90.0,
            speed_mph: 0.0,
            target: None,
            last_shot_tick: 0,
        });
        room.players.get_mut(&plane).unwrap().input.fire = true;
        for _ in 0..20 {
            step_room(&mut room);
            if !room.splats.is_empty() {
                break;
            }
        }
        assert_eq!(
            room.players[&car].player.health,
            100 - HIT_DAMAGE,
            "the plane's ball passes over the cruiser and paints the car"
        );
        assert_eq!(room.players[&plane].player.score, POINTS_PER_HIT);
        room.players.get_mut(&plane).unwrap().input.fire = false;
        // The same ball at road height is still absorbed by the cruiser.
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: plane.clone(),
            lat: 0.0,
            lon: 20.0 / 111_320.0,
            altitude: MUZZLE_HEIGHT_M,
            east: -SHOT_SPEED_MPS,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        for _ in 0..10 {
            step_shots(&mut room, TICK_MS as f64 / 1000.0);
        }
        assert!(
            room.shots.is_empty(),
            "a ball at road height breaks on the cruiser"
        );
    }

    #[test]
    fn each_city_raises_its_own_monster() {
        let route = |lat: f64, lon: f64| {
            vec![
                Point { lat, lon },
                Point { lat: lat + 0.01, lon },
                Point { lat: lat + 0.02, lon },
            ]
        };
        assert_eq!(boss_of_route(&route(33.44, -112.07)), PHOENIX_ID);
        assert_eq!(boss_of_route(&route(35.68, 139.76)), GODZILLA_ID);
        assert_eq!(boss_of_route(&route(40.75, -73.99)), KONG_ID);
        // Anywhere else keeps the fire bird rather than going without a foe.
        assert_eq!(boss_of_route(&route(51.5, -0.12)), PHOENIX_ID);
        assert_eq!(boss_of_route(&[]), PHOENIX_ID);
    }

    #[test]
    fn a_tokyo_street_raises_a_kaiju_that_walks_the_road() {
        let mut room = Room::default();
        let _ = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 35.68, lon: 139.76 },
                    Point { lat: 35.69, lon: 139.76 },
                    Point { lat: 35.70, lon: 139.76 },
                ],
                mode: None,
            },
        )
        .unwrap();
        assert_eq!(room.boss, GODZILLA_ID);
        assert!(room.phoenix.aloft);
        // A walker owns the road: it is ON it, at 0 m, and it walks rather than
        // climbing off into the air.
        assert_eq!(room.phoenix.altitude, 0.0);
        assert_eq!(room.phoenix.phase, Phase::Walk);
        let (lat0, lon0) = (room.phoenix.lat, room.phoenix.lon);
        for _ in 0..40 {
            room.tick += 1;
            step_phoenix(&mut room, TICK_MS as f64 / 1000.0);
        }
        assert!(
            distance_m(lat0, lon0, room.phoenix.lat, room.phoenix.lon) > 20.0,
            "the kaiju walked the route"
        );
        assert_eq!(room.phoenix.altitude, 0.0, "and never left the road");
        // Its fight is the patrol-and-volley one: a fan every three seconds,
        // five barrels at a time and not a trickle.
        let mut fired = 0;
        for _ in 0..80 {
            let before = room
                .shots
                .iter()
                .filter(|ball| ball.shooter == GODZILLA_ID)
                .count();
            room.tick += 1;
            step_phoenix(&mut room, TICK_MS as f64 / 1000.0);
            let after = room
                .shots
                .iter()
                .filter(|ball| ball.shooter == GODZILLA_ID)
                .count();
            if after > before {
                assert_eq!(
                    after - before,
                    PHOENIX_BALLS_PER_VOLLEY,
                    "a volley is the whole fan"
                );
                fired = after;
                break;
            }
        }
        assert_eq!(fired, PHOENIX_BALLS_PER_VOLLEY, "a walker spits down its road");
        let row = snapshot(&room)
            .players
            .into_iter()
            .find(|player| player.id == GODZILLA_ID)
            .expect("the kaiju travels as a player row");
        assert_eq!(row.name, "Godzilla");
        assert_eq!(row.altitude, 0.0);
    }

    #[test]
    fn a_new_york_street_raises_the_ape_and_it_walks_the_road() {
        let mut room = Room::default();
        let _ = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 40.75, lon: -73.99 },
                    Point { lat: 40.76, lon: -73.99 },
                    Point { lat: 40.77, lon: -73.99 },
                ],
                mode: None,
            },
        )
        .unwrap();
        assert_eq!(room.boss, KONG_ID);
        assert_eq!(room.phoenix.altitude, 0.0);
        let (lat0, lon0) = (room.phoenix.lat, room.phoenix.lon);
        for _ in 0..40 {
            room.tick += 1;
            step_phoenix(&mut room, TICK_MS as f64 / 1000.0);
        }
        assert!(
            distance_m(lat0, lon0, room.phoenix.lat, room.phoenix.lon) > 20.0,
            "the ape walked the street it owns"
        );
        let row = snapshot(&room)
            .players
            .into_iter()
            .find(|player| player.id == KONG_ID)
            .expect("the ape travels as a player row");
        assert_eq!(row.name, "King Kong");
        assert_eq!(row.mode, "fly", "the wire keeps one shape for the foe");
        assert_eq!(row.altitude, 0.0);
    }

    #[test]
    fn a_lake_street_puts_shells_and_a_bird_on_the_wire_the_page_reads() {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.4332, lon: -111.9445 },
                    Point { lat: 33.4332, lon: -111.9265 },
                    Point { lat: 33.44, lon: -111.9265 },
                    Point { lat: 33.44, lon: -111.9445 },
                ],
                mode: None,
            },
        )
        .unwrap();
        {
            let live = room.players.get_mut(&a).unwrap();
            live.player.lat = ARIZONA_LAT;
            live.player.lon = ARIZONA_LON + 300.0 / (111_320.0 * ARIZONA_LAT.to_radians().cos());
            live.player.bearing = 0.0;
            live.player.speed_mph = 60.0;
        }
        for _ in 0..600 {
            step_room(&mut room);
            if room.shots.iter().any(|ball| ball.shooter == ARIZONA_ID) {
                break;
            }
        }
        // The page reads JSON, not Rust: assert on the document it would parse.
        let wire = serde_json::to_value(snapshot(&room)).unwrap();
        let shots = wire["shots"].as_array().unwrap();
        assert!(
            shots.iter().any(|ball| ball["shooter"] == ARIZONA_ID),
            "her shells travel as ordinary room balls"
        );
        let rows = wire["players"].as_array().unwrap();
        let foe = rows
            .iter()
            .find(|row| row["id"] == PHOENIX_ID)
            .expect("the bird is a row the page can draw");
        assert_eq!(foe["mode"], "fly");
        assert!(foe["altitude"].as_f64().unwrap() > 0.0);
        assert!(foe["health"].as_u64().unwrap() > 0);
    }

    #[test]
    fn a_strike_leads_a_moving_car_and_a_moving_bird_needs_less_lead() {
        let target_lat = 100.0 / 111_320.0;
        let (still_heading, _, still_seconds) = solve_shot(
            0.0,
            0.0,
            0.0,
            target_lat,
            0.0,
            0.0,
            20.0,
            0.0,
            0.0,
            0.0,
            PHOENIX_SHOT_SPEED_MPS,
            3.0,
        )
        .expect("a car 100 m away is in reach");
        assert!(
            still_heading > 5.0,
            "a car running east is fired at east of north: {still_heading}"
        );
        // The bird is diving east at the same speed: the ball leaves at 55 m/s
        // relative to a muzzle that is already moving, so the target is closing
        // more slowly but there is no sideways lead left to solve.
        let (moving_heading, _, moving_seconds) = solve_shot(
            0.0,
            0.0,
            0.0,
            target_lat,
            0.0,
            0.0,
            20.0,
            0.0,
            20.0,
            0.0,
            PHOENIX_SHOT_SPEED_MPS,
            3.0,
        )
        .expect("the same shot is still possible");
        assert!(
            moving_heading.abs() < 0.5,
            "no lead is left when the shooter runs with the car: {moving_heading}"
        );
        assert!(
            moving_seconds < still_seconds,
            "{moving_seconds:.2} s against {still_seconds:.2} s"
        );
    }

    /// A street long enough for the bird to have somewhere to hunt.
    fn phoenix_street() -> (Room, String) {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.44, lon: -112.08 },
                    Point { lat: 33.44, lon: -112.06 },
                    Point { lat: 33.45, lon: -112.06 },
                    Point { lat: 33.45, lon: -112.08 },
                ],
                mode: None,
            },
        )
        .unwrap();
        (room, a)
    }

    #[test]
    fn the_bird_rises_ahead_of_the_grid_and_flies_a_hunt() {
        let (mut room, _) = phoenix_street();
        assert!(room.phoenix.aloft, "a street with a route raises its foe");
        assert_eq!(room.phoenix.health, PHOENIX_MAX_HEALTH);
        // Ahead of the start line, not on top of it: a bird rising over the grid
        // would land its first pass at point-blank.
        let ahead = distance_m(
            room.route[0].lat,
            room.route[0].lon,
            room.phoenix.lat,
            room.phoenix.lon,
        );
        assert!(ahead > 60.0, "it rose only {ahead:.0} m from the grid");
        let wire = snapshot(&room);
        let row = wire
            .players
            .iter()
            .find(|player| player.id == PHOENIX_ID)
            .expect("the foe travels as a player row");
        assert_eq!(row.mode, "fly");
        assert_eq!(row.health, 100);
        // Fly a pass: it climbs, circles the car, dives and puts a payload up.
        let mut fired = false;
        for _ in 0..1200 {
            room.tick += 1;
            step_phoenix(&mut room, TICK_MS as f64 / 1000.0);
            if room.shots.iter().any(|ball| ball.shooter == PHOENIX_ID) {
                fired = true;
                break;
            }
        }
        assert!(fired, "a bird over a car strafes it");
    }

    #[test]
    fn paint_takes_the_birds_health_and_a_kill_leaves_ashes() {
        let (mut room, a) = phoenix_street();
        let (lat, lon, altitude) = (
            room.phoenix.lat,
            room.phoenix.lon,
            room.phoenix.altitude,
        );
        room.players.get_mut(&a).unwrap().player.score = 3;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: a.clone(),
            lat,
            lon,
            altitude,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        assert_eq!(room.phoenix.health, PHOENIX_MAX_HEALTH - HIT_DAMAGE as u16);
        assert_eq!(room.phoenix.last_hit_by.as_deref(), Some(a.as_str()));
        let splat = room.splats.first().expect("paint shows on the bird");
        assert_eq!(splat.victim, PHOENIX_ID);
        assert_eq!(splat.shooter, a);
        assert!(
            (splat.altitude - altitude).abs() < 1.0,
            "the splat rides the height the ball broke at, not the road"
        );
        assert_eq!(
            room.players.get(&a).unwrap().player.score,
            3,
            "hurting the foe pays no points"
        );

        // The last hit wrecks it: out of the sky, and out of the wire until the
        // next rising.
        room.phoenix.health = HIT_DAMAGE as u16;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: a.clone(),
            lat: room.phoenix.lat,
            lon: room.phoenix.lon,
            altitude: room.phoenix.altitude,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        assert!(!room.phoenix.aloft, "900 paint and the bird is ashes");
        assert!(
            snapshot(&room).players.iter().all(|row| row.id != PHOENIX_ID),
            "ashes are not a row with an empty health bar"
        );
    }

    #[test]
    fn a_birds_payload_costs_a_driver_a_point_and_twenty_paint() {
        let (mut room, a) = phoenix_street();
        let (lat, lon) = {
            let player = &room.players.get(&a).unwrap().player;
            (player.lat, player.lon)
        };
        room.players.get_mut(&a).unwrap().player.score = 5;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: PHOENIX_ID.to_string(),
            lat,
            lon,
            altitude: MUZZLE_HEIGHT_M,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        let live = room.players.get(&a).unwrap();
        assert_eq!(live.player.score, 4, "being strafed costs a point");
        assert_eq!(live.player.health, 100 - PHOENIX_SHOT_DAMAGE);
    }

    #[test]
    fn the_ship_is_in_play_only_on_a_street_near_her_berth() {
        let mut far = Room::default();
        enter(
            &mut far,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![Point { lat: 0.0, lon: 0.0 }, Point { lat: 0.0, lon: 0.01 }],
                mode: None,
            },
        )
        .unwrap();
        assert!(!far.arizona.active, "a street in the Atlantic is not under her guns");

        let mut lake = Room::default();
        enter(
            &mut lake,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.4332, lon: -111.9445 },
                    Point { lat: 33.4332, lon: -111.9265 },
                ],
                mode: None,
            },
        )
        .unwrap();
        assert!(lake.arizona.active, "a street on the lake is");
        assert_eq!(lake.arizona.turrets.len(), ARIZONA_TURRETS.len());
        // The mounts stand along her hull, fore and aft of the berth, not all on
        // top of each other at its centre.
        let fore = lake
            .arizona
            .turrets
            .iter()
            .map(|turret| distance_m(ARIZONA_LAT, ARIZONA_LON, turret.lat, turret.lon))
            .fold(0.0_f64, f64::max);
        assert!(
            (fore - 0.33 * ARIZONA_LENGTH_M).abs() < 1.0,
            "the bow mount stands {fore:.1} m from the berth"
        );
    }

    #[test]
    fn her_guns_lead_a_car_in_reach_and_shells_are_long_range() {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.4332, lon: -111.9445 },
                    Point { lat: 33.4332, lon: -111.9265 },
                ],
                mode: None,
            },
        )
        .unwrap();
        // A car 300 m east of her: inside the battery's reach, outside the dead
        // zone, and moving, so the answer has to be a lead and not a point.
        {
            let live = room.players.get_mut(&a).unwrap();
            live.player.lat = ARIZONA_LAT;
            live.player.lon = ARIZONA_LON + 300.0 / (111_320.0 * ARIZONA_LAT.to_radians().cos());
            live.player.bearing = 0.0;
            live.player.speed_mph = 60.0;
        }
        for _ in 0..400 {
            step_arizona(&mut room, TICK_MS as f64 / 1000.0);
        }
        let shell = room
            .shots
            .iter()
            .find(|ball| ball.shooter == ARIZONA_ID)
            .expect("a mount in reach and on target fires");
        // Her reach and her clock are not a car's: 650 m and eight seconds, or
        // every shell would die over the near shore.
        assert_eq!(shell.range, ARIZONA_RANGE_M);
        assert_eq!(shell.life_ticks, ARIZONA_BALL_TICKS);
        assert!(
            shell.east > 0.0 && shell.east.abs() > shell.north.abs(),
            "a car due east is fired at east"
        );
    }

    #[test]
    fn a_shell_costs_a_point_and_paint_never_reaches_her_hull() {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.4332, lon: -111.9445 },
                    Point { lat: 33.4332, lon: -111.9265 },
                ],
                mode: None,
            },
        )
        .unwrap();
        let (lat, lon) = {
            let player = &room.players.get(&a).unwrap().player;
            (player.lat, player.lon)
        };
        room.players.get_mut(&a).unwrap().player.score = 5;
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: ARIZONA_ID.to_string(),
            lat,
            lon,
            altitude: MUZZLE_HEIGHT_M,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: ARIZONA_RANGE_M,
            life_ticks: ARIZONA_BALL_TICKS,
            born_tick: room.tick,
        });
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        let live = room.players.get(&a).unwrap();
        assert_eq!(live.player.score, 4, "a shell takes a point");
        assert_eq!(live.player.health, 100 - ARIZONA_SHOT_DAMAGE);

        // A driver's ball reaches her hull and stops: the paint shows on the
        // steel, pays nothing, and breaks nothing.
        room.next_shot += 1;
        room.shots.push(Paintball {
            id: room.next_shot,
            shooter: a.clone(),
            lat: ARIZONA_LAT,
            lon: ARIZONA_LON,
            altitude: 5.0,
            east: 0.0,
            north: 0.0,
            up: 0.0,
            range: SHOT_RANGE_M,
            life_ticks: SHOT_LIFETIME_TICKS,
            born_tick: room.tick,
        });
        let before = room.players.get(&a).unwrap().player.score;
        step_shots(&mut room, TICK_MS as f64 / 1000.0);
        assert!(room.shots.is_empty(), "the ball broke on the hull");
        assert_eq!(room.splats.len(), 2, "the shell's splat and the paint on her hull");
        assert!(
            room.splats.iter().any(|splat| splat.victim == ARIZONA_ID),
            "the driver's paint shows on the hull"
        );
        assert_eq!(
            room.players.get(&a).unwrap().player.score,
            before,
            "shooting the ship pays nothing"
        );
    }

    #[test]
    fn a_paintball_flies_and_scores_the_hit() {
        // The trigger used to resolve a cone in the tick it was pressed. A ball
        // now leaves the roof, takes its time getting there, and is what the
        // scoreboard is counting.
        let (mut room, a, b) = firing_squad();
        room.players.get_mut(&a).unwrap().input.fire = true;
        for _ in 0..8 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&b].player.health, 66);
        assert_eq!(room.players[&a].player.score, 1, "a paint hit is a point");
        assert!(room.shots.is_empty(), "the ball broke on the car");
        assert_eq!(room.splats.len(), 1);
        assert_eq!(room.splats[0].shooter, a);
        assert_eq!(room.splats[0].victim, b);
        // And the splat is at the car it broke on, not at the muzzle.
        assert!(distance_m(
            room.splats[0].lat,
            room.splats[0].lon,
            room.players[&b].player.lat,
            room.players[&b].player.lon,
        ) < SHOT_HIT_RADIUS_M);
    }

    /// A car facing north with a target due east, so "the turret turned" is a
    /// 90° fact and not a rounding difference.
    fn turret_squad(metres: f64) -> (Room, String, String) {
        let (mut room, a, b) = firing_squad();
        {
            let live = room.players.get_mut(&a).unwrap();
            live.player.bearing = 0.0;
            live.turret = 0.0;
        }
        let live = room.players.get_mut(&b).unwrap();
        live.player.lat = 0.0;
        live.player.lon = metres / 111_320.0;
        live.player.bearing = 270.0;
        (room, a, b)
    }

    #[test]
    fn the_turret_swings_the_short_way_round() {
        assert!((turn_toward(0.0, 90.0, 10.0) - 10.0).abs() < 1e-9);
        // 359 -> 1 is two degrees, not 358.
        assert!((turn_toward(359.0, 1.0, 10.0) - 1.0).abs() < 1e-9);
        assert!((turn_toward(1.0, 359.0, 10.0) - 359.0).abs() < 1e-9);
        assert!((turn_toward(0.0, 181.0, 45.0) - 315.0).abs() < 1e-9);
    }

    #[test]
    fn the_turret_turns_off_the_nose_and_the_ball_follows_it() {
        let (mut room, a, b) = turret_squad(25.0);
        {
            let live = room.players.get_mut(&a).unwrap();
            live.input.aim = Some(90.0);
            live.aimed = true;
        }
        for _ in 0..20 {
            step_room(&mut room);
        }
        assert!((room.players[&a].turret - 90.0).abs() < 1.0, "the barrel came round");
        assert!(
            room.players[&a].player.bearing.abs() < 1e-9,
            "the car has not turned"
        );

        room.players.get_mut(&a).unwrap().input.fire = true;
        step_room(&mut room);
        let ball = room.shots.first().expect("a ball left the barrel");
        assert!(ball.east > 50.0, "east, where the turret points");
        assert!(ball.north.abs() < 5.0, "not north, where the car points");
        for _ in 0..12 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&b].player.health, 100 - HIT_DAMAGE);
    }

    #[test]
    fn auto_fire_locks_on_a_contact_in_reach() {
        let (mut room, a, b) = turret_squad(25.0);
        {
            let live = room.players.get_mut(&a).unwrap();
            live.input.auto = true;
            live.aimed = true;
        }
        let mut fired = false;
        for _ in 0..60 {
            step_room(&mut room);
            if room.shots.iter().any(|ball| ball.shooter == a) {
                fired = true;
                break;
            }
        }
        assert!(fired, "the turret fired by itself");
        assert_eq!(
            room.players[&a].player.lock.as_deref(),
            Some(b.as_str()),
            "the wire carries the lock"
        );
        assert!(
            room.players[&a].player.turret.is_some(),
            "and the barrel, because it is off the nose"
        );
    }

    #[test]
    fn auto_fire_holds_a_contact_it_cannot_reach() {
        let (mut room, a, b) = turret_squad(90.0);
        {
            let live = room.players.get_mut(&a).unwrap();
            live.input.auto = true;
            live.aimed = true;
        }
        for _ in 0..40 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&a].player.lock.as_deref(), Some(b.as_str()));
        assert!(room.shots.is_empty(), "90 m is past the ball's 38 m reach");
        assert!(!room.players[&a].auto_fire, "so the trigger stays shut");
    }

    #[test]
    fn a_car_that_never_aims_keeps_the_forward_gun() {
        let (mut room, a, b) = turret_squad(20.0);
        room.players.get_mut(&a).unwrap().input.fire = true;
        step_room(&mut room);
        let ball = room.shots.first().expect("a ball left the barrel");
        assert_eq!(room.players[&a].turret, 0.0, "the barrel is on the nose");
        assert!(ball.north > 50.0, "a north-facing car shoots north, as it always did");
        assert!(
            room.players[&a].player.turret.is_none(),
            "nothing to say on the wire"
        );
        assert_eq!(room.players[&b].player.health, 100);
    }

    #[test]
    fn a_paintball_that_misses_costs_nothing() {
        let (mut room, a, b) = firing_squad();
        // B is behind A: outside the aim cone, so the ball goes down the nose.
        room.players.get_mut(&b).unwrap().player.lon = -12.0 / 111_320.0;
        room.players.get_mut(&a).unwrap().input.fire = true;
        step_room(&mut room);
        room.players.get_mut(&a).unwrap().input.fire = false;
        for _ in 0..40 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&b].player.health, 100);
        assert_eq!(room.players[&a].player.score, 0);
        assert!(room.splats.is_empty());
        assert!(room.shots.is_empty(), "a ball on the ground is not in flight");
    }

    #[test]
    fn three_hits_wreck_a_car_and_pay_the_shooter() {
        let (mut room, a, b) = firing_squad();
        room.players.get_mut(&a).unwrap().input.fire = true;
        for _ in 0..30 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&b].player.health, 0);
        assert!(room.players[&b].dead_at.is_some());
        // Three hits (1 each) plus the wreck bonus.
        assert_eq!(room.players[&a].player.score, 3 * POINTS_PER_HIT + POINTS_PER_WRECK);
    }

    #[test]
    fn a_ball_is_aimed_where_a_moving_car_will_be() {
        // 20 m ahead, pulling away at 10 m/s: 20 + 10t = 60t, so 0.4 s.
        let time = intercept_seconds(0.0, 20.0, 0.0, 10.0, SHOT_SPEED_MPS).unwrap();
        assert!((time - 0.4).abs() < 1e-9);
        assert!((20.0 + 10.0 * time - SHOT_SPEED_MPS * time).abs() < 1e-6);
        // A target pulling away faster than the ball can never be met.
        assert!(intercept_seconds(0.0, 10.0, 0.0, 70.0, SHOT_SPEED_MPS).is_none());
        // A stationary car is met after its distance at muzzle speed.
        assert!((intercept_seconds(0.0, 30.0, 0.0, 0.0, SHOT_SPEED_MPS).unwrap() - 0.5).abs() < 1e-9);
    }

    #[test]
    fn a_shots_elevation_is_solved_for_the_point_it_is_aimed_at() {
        // A target 25 m away and 5.85 m above the muzzle has to be passed
        // THROUGH, which is what the fixed 3° lob never did.
        let rise = 5.85;
        let pitch = launch_pitch_deg(25.0, rise).expect("an arc exists");
        assert!(pitch > 0.0, "a target above the muzzle is a climb");
        let flight = 25.0 / (SHOT_SPEED_MPS * pitch.to_radians().cos());
        let height = MUZZLE_HEIGHT_M + SHOT_SPEED_MPS * pitch.to_radians().sin() * flight
            - 0.5 * SHOT_GRAVITY_MPS2 * flight * flight;
        assert!(
            (height - (MUZZLE_HEIGHT_M + rise)).abs() < 0.05,
            "the ball flies through the aim point ({height} m)"
        );
        // A car's flank is a flat shot, and nowhere is no arc at all.
        assert!(launch_pitch_deg(20.0, -0.15).is_some_and(|deg| deg.abs() < 3.0));
        assert!(launch_pitch_deg(0.0, 1.0).is_none());
    }

    #[test]
    fn a_splat_reaches_the_snapshot_and_then_fades() {
        let (mut room, a, b) = firing_squad();
        room.players.get_mut(&a).unwrap().input.fire = true;
        for _ in 0..8 {
            step_room(&mut room);
        }
        room.players.get_mut(&a).unwrap().input.fire = false;
        let json = serde_json::to_value(snapshot(&room)).unwrap();
        assert_eq!(json["splats"][0]["victim"], b);
        assert_eq!(json["splats"][0]["shooter"], a);
        assert!(json["splats"][0]["altitude"].is_number(), "paint carries its height");
        assert_eq!(json["shots"].as_array().unwrap().len(), 0);
        for _ in 0..(SPLAT_LIFETIME_TICKS + 2) {
            step_room(&mut room);
        }
        assert!(room.splats.is_empty(), "a splat is a moment, not a stain");
    }

    #[test]
    fn brake_stops_before_reverse_and_parked_bots_stay_still() {
        let pedal = Input { brake: true, brake_amount: Some(1.0), ..Input::default() };
        assert_eq!(road_speed(1.0, &pedal, 1.0, 0.05), 0.0);
        assert_eq!(road_speed(0.0, &pedal, 1.0, 1.0), -9.0);
        assert_eq!(road_speed(-10.0, &pedal, 1.0, 1.0), -12.0);
        let parked = Input { brake: true, ..Input::default() };
        assert_eq!(road_speed(0.0, &parked, 1.0, 1.0), 0.0);
    }

    #[test]
    fn road_controls_preserve_pressure_grip_and_airborne_momentum() {
        let input: Input = serde_json::from_str(
            r#"{"throttle":true,"throttleAmount":0.5,"grip":0.6}"#,
        ).unwrap();
        assert_eq!(road_speed(40.0, &input, input.grip.unwrap(), 1.0), 46.0);
        let brake = Input { brake: true, brake_amount: Some(0.5), ..Input::default() };
        assert_eq!(road_speed(40.0, &brake, 0.5, 1.0), 29.5);
        let mut room = Room::default();
        let id = enter(&mut room, Join {
            name: "Pilot".into(), resume_token: None, route: vec![], mode: None,
        }).unwrap();
        let live = room.players.get_mut(&id).unwrap();
        live.player.speed_mph = 60.0;
        live.input.steering = 1.0;
        live.input.jump = true;
        step_room(&mut room);
        let car = &room.players[&id].player;
        let launch = (car.speed_mph, car.lateral_mps, car.bearing);
        assert!(launch.1 < 0.0);
        room.players.get_mut(&id).unwrap().input.brake = true;
        for _ in 0..10 {
            step_room(&mut room);
        }
        let car = &room.players[&id].player;
        assert_eq!((car.speed_mph, car.lateral_mps, car.bearing), launch);
        room.players.get_mut(&id).unwrap().input.wall = true;
        for _ in 0..30 {
            step_room(&mut room);
        }
        let car = &room.players[&id].player;
        assert_eq!((car.speed_mph, car.lateral_mps, car.altitude), (0.0, 0.0, 0.0));
    }

    #[test]
    fn the_room_reaches_the_same_top_speed_as_a_solo_drive() {
        // A free-for-all used to stop at 55 mph while a solo drive allowed 120:
        // the same pedal, a different car.
        assert_eq!(integrate_to(0.0, true, false, 1.0, MAX_SPEED_MPH), 20.0);
        assert_eq!(integrate_to(110.0, true, false, 1.0, MAX_SPEED_MPH), MAX_SPEED_MPH);
        assert_eq!(MAX_SPEED_MPH, 120.0);
        // And it holds there however long the pedal stays down.
        assert_eq!(
            integrate_to(MAX_SPEED_MPH, true, false, 60.0, MAX_SPEED_MPH),
            MAX_SPEED_MPH
        );
        // Coasting is the page's own 7 mph a second.
        assert_eq!(integrate_to(MAX_SPEED_MPH, false, false, 1.0, MAX_SPEED_MPH), 113.0);
    }

    #[test]
    fn the_room_turns_like_the_page_and_never_on_the_spot() {
        // A standing car used to rotate at 80°/s: the wheels have to be rolling
        // before the nose comes round, at every speed.
        assert_eq!(yaw_share(0.0), 0.0);
        assert!(yaw_share(1.0) < yaw_share(4.5));
        assert!(yaw_share(30.0) < yaw_share(10.0));
        // The wheel winds on in about a third of a second and centres faster.
        assert!((steer_toward(0.0, 1.0, 0.05) - 0.16).abs() < 1e-9);
        assert_eq!(steer_toward(0.0, 1.0, 0.5), 1.0);
        assert!((steer_toward(1.0, 0.0, 0.05) - 0.7).abs() < 1e-9);
        // Slip is the drift: none parked, the full angle at speed, mirrored in
        // reverse so a car backing round a corner reads the same way.
        assert_eq!(slip_deg(1.0, 0.0), 0.0);
        assert!((slip_deg(1.0, SLIP_FULL_MPS) - SLIP_DEG).abs() < 1e-9);
        assert!(slip_deg(1.0, 19.0) > 0.0 && slip_deg(1.0, 19.0) < SLIP_DEG);
        assert!(slip_deg(-1.0, SLIP_FULL_MPS) < 0.0);
    }

    #[test]
    fn a_stopped_room_car_does_not_turn_where_a_driven_one_does() {
        let mut room = Room::default();
        let id = enter(
            &mut room,
            Join { name: "Pilot".into(), resume_token: None, route: vec![], mode: None },
        )
        .unwrap();
        let before = room.players[&id].player.bearing;
        room.players.get_mut(&id).unwrap().input.steering = 1.0;
        step_room(&mut room);
        assert!((room.players[&id].player.bearing - before).abs() < 1e-9);
        // Put the pedal down and the same wheel turns it.
        room.players.get_mut(&id).unwrap().input.throttle = true;
        for _ in 0..60 {
            step_room(&mut room);
        }
        assert!(room.players[&id].player.bearing > before + 1.0);
    }

    #[test]
    fn a_resume_token_reconnects_the_same_player() {
        let mut room = Room::default();
        let join = Join { name: "Pilot".into(), resume_token: None, route: vec![], mode: None };
        let id = enter(&mut room, join).unwrap();
        let token = room.players[&id].resume_token.clone();
        room.players.get_mut(&id).unwrap().player.score = 4;
        let again = enter(
            &mut room,
            Join {
                name: "Other".into(),
                resume_token: Some(token),
                route: vec![],
                mode: None,
            },
        )
        .unwrap();
        assert_eq!(again, id);
        assert_eq!(room.players.len(), 1);
        assert_eq!(room.players[&id].player.score, 4);
    }

    #[test]
    fn the_browser_input_envelope_is_accepted() {
        #[derive(Deserialize)]
        #[serde(tag = "kind", rename_all = "camelCase")]
        enum Envelope {
            Input {
                #[serde(flatten)]
                input: Input,
            },
            Leave,
        }
        let parsed: Envelope = serde_json::from_str(
            r#"{"kind":"input","seq":7,"throttle":true,"brake":false,"steering":-0.5,"fire":true}"#,
        )
        .unwrap();
        let Envelope::Input { input } = parsed else {
            panic!("input envelope")
        };
        assert_eq!(input.seq, 7);
        assert!(input.throttle);
        assert!(input.fire);
        assert_eq!(input.steering, -0.5);
        // A frame from before the climb signals existed still parses, and the
        // missing fields are "neither", never a rejected input. The building
        // veto is the same bargain: absent is "no wall", never a refusal.
        assert!(!input.rise && !input.lower);
        assert!(!input.wall, "a page that says nothing is not vetoing");
        let vetoed: Envelope =
            serde_json::from_str(r#"{"kind":"input","seq":9,"wall":true}"#).unwrap();
        let Envelope::Input { input } = vetoed else {
            panic!("input envelope")
        };
        assert!(input.wall);
        assert!(!input.throttle, "a signal never sent is still its zero");
        let flown: Envelope =
            serde_json::from_str(r#"{"kind":"input","seq":8,"rise":true,"lower":false}"#)
                .unwrap();
        let Envelope::Input { input } = flown else {
            panic!("input envelope")
        };
        assert!(input.rise && !input.lower);
        assert!(!input.throttle, "a signal never sent is still its zero");
    }

    #[test]
    fn a_flier_climbs_between_the_floor_and_the_ceiling() {
        let mut room = Room::default();
        let id = enter(
            &mut room,
            Join {
                name: "Pilot".into(),
                resume_token: None,
                route: vec![],
                mode: Some("fly".into()),
            },
        )
        .unwrap();
        assert_eq!(room.players[&id].player.mode, "fly");
        assert_eq!(room.players[&id].player.altitude, FLY_START_ALT_M);
        // Neither pedal changes height: a plane at altitude holds it.
        step_room(&mut room);
        assert_eq!(room.players[&id].player.altitude, FLY_START_ALT_M);
        room.players.get_mut(&id).unwrap().input.rise = true;
        for _ in 0..40 {
            step_room(&mut room);
        }
        let climbed = room.players[&id].player.altitude;
        assert!(climbed > FLY_START_ALT_M + 30.0, "2 s of climb is 48 m: {climbed}");
        // Held all the way up it stops at the ceiling, and all the way down at
        // the floor — a plane cannot be flown into the road.
        assert_eq!(climb_toward(FLY_MAX_ALT_M, true, false, 10.0), FLY_MAX_ALT_M);
        assert_eq!(climb_toward(FLY_MIN_ALT_M, false, true, 10.0), FLY_MIN_ALT_M);
        room.players.get_mut(&id).unwrap().input.rise = false;
        room.players.get_mut(&id).unwrap().input.lower = true;
        for _ in 0..200 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&id].player.altitude, FLY_MIN_ALT_M);
    }

    #[test]
    fn a_car_hops_off_its_kicker_and_lands_again() {
        let mut room = Room::default();
        room.route = vec![
            Point {
                lat: 33.45,
                lon: -112.07,
            },
            Point {
                lat: 33.451,
                lon: -112.07,
            },
        ];
        let id = enter(
            &mut room,
            Join {
                name: "Ace".into(),
                resume_token: None,
                route: Vec::new(),
                mode: None,
            },
        )
        .expect("a seat");
        room.players.get_mut(&id).unwrap().input.throttle = true;
        for _ in 0..60 {
            step_room(&mut room);
        }
        assert!(
            room.players[&id].player.speed_mph >= JUMP_MIN_MPH,
            "the car is rolling before it is asked to hop"
        );
        room.players.get_mut(&id).unwrap().input.jump = true;
        step_room(&mut room);
        assert!(room.players[&id].player.altitude > 0.5, "the kicker leaves the road");
        // It comes back down to the height/apex-time arc, and the button still
        // held does not relaunch it on landing.
        let mut peak: f64 = 0.0;
        for _ in 0..80 {
            step_room(&mut room);
            peak = peak.max(room.players[&id].player.altitude);
        }
        assert!(
            (JUMP_HEIGHT_M - 0.6..=JUMP_HEIGHT_M + 0.2).contains(&peak),
            "the hop peaked at {peak:.2} m"
        );
        assert_eq!(room.players[&id].player.altitude, 0.0);
    }

    #[test]
    fn a_pages_wall_veto_holds_a_car_and_the_wheel_still_answers() {
        // The web room has read this flag from the day it was added; the
        // desktop room parsed the frame and dropped the veto, so a car drove
        // straight through the building its own page had stopped for.
        let mut room = Room::default();
        let id = enter(
            &mut room,
            Join { name: "A".into(), resume_token: None, route: vec![], mode: None },
        )
        .unwrap();
        let start = (room.players[&id].player.lat, room.players[&id].player.lon);
        let start_bearing = room.players[&id].player.bearing;
        {
            let live = room.players.get_mut(&id).unwrap();
            live.input.throttle = true;
            live.input.steering = 1.0;
            live.input.wall = true;
        }
        for _ in 0..40 {
            step_room(&mut room);
        }
        let held = &room.players[&id].player;
        assert_eq!(held.speed_mph, 0.0, "a vetoed car does not move");
        assert_eq!((held.lat, held.lon), start, "the veto holds the car where it is");
        // ...but the wheel answers, or a car stopped nose-on could never steer
        // out. Wrap-safe: the bearing is a compass, not a growing number.
        let turned = (held.bearing - start_bearing).rem_euclid(360.0);
        assert!(turned > 1.0 && turned < 180.0, "the wheel turns a held car: {turned}°");
        // Once the way is clear, the same throttle drives again.
        room.players.get_mut(&id).unwrap().input.wall = false;
        step_room(&mut room);
        let moving = &room.players[&id].player;
        assert!(moving.speed_mph > 0.0, "the car drives once the veto is gone");
        assert_ne!((moving.lat, moving.lon), start);
    }

    #[test]
    fn a_car_never_climbs_and_keeps_the_roads_ceiling() {
        let mut room = Room::default();
        let id = enter(
            &mut room,
            Join { name: "Car".into(), resume_token: None, route: vec![], mode: None },
        )
        .unwrap();
        assert_eq!(room.players[&id].player.mode, "drive");
        room.players.get_mut(&id).unwrap().input.rise = true;
        room.players.get_mut(&id).unwrap().input.throttle = true;
        for _ in 0..200 {
            step_room(&mut room);
        }
        assert_eq!(room.players[&id].player.altitude, 0.0, "a car is on the road");
        assert_eq!(room.players[&id].player.speed_mph, MAX_SPEED_MPH);
        // A mode word nobody wrote is a car, and so is no word at all.
        assert_eq!(mode_of(None), Mode::Drive);
        assert_eq!(mode_of(Some("FLY")), Mode::Fly);
        assert_eq!(mode_of(Some("flying")), Mode::Fly);
        assert_eq!(mode_of(Some("boat")), Mode::Drive);
    }

    #[test]
    fn a_flier_is_never_scored_for_a_checkpoint() {
        // An air fight over the start line used to pay laps for flying through
        // the air: a plane is not on the road.
        let mut room = Room::default();
        let route: Vec<Point> = (0..7)
            .map(|index| Point { lat: 0.0, lon: index as f64 / 100.0 })
            .collect();
        let id = enter(
            &mut room,
            Join {
                name: "Pilot".into(),
                resume_token: None,
                route,
                mode: Some("fly".into()),
            },
        )
        .unwrap();
        for target in checkpoint_indices(&room.route) {
            let point = room.route[target].clone();
            let live = room.players.get_mut(&id).unwrap();
            live.player.lat = point.lat;
            live.player.lon = point.lon;
            update_checkpoints(&mut room);
        }
        assert_eq!(room.players[&id].player.lap, 0);
        assert_eq!(room.players[&id].player.score, 0);
        assert_eq!(room.players[&id].player.checkpoint, 0);
    }

    /// A car on the road and a plane 20 m east of it, both facing east.
    fn mixed_squad(plane_altitude: f64) -> (Room, String, String) {
        let mut room = Room::default();
        let car = enter(
            &mut room,
            Join {
                name: "Driver 10".into(),
                resume_token: None,
                route: vec![Point { lat: 0.0, lon: 0.0 }, Point { lat: 0.0, lon: 0.01 }],
                mode: None,
            },
        )
        .unwrap();
        let plane = enter(
            &mut room,
            Join {
                name: "Pilot 42".into(),
                resume_token: None,
                route: vec![],
                mode: Some("fly".into()),
            },
        )
        .unwrap();
        for id in [&car, &plane] {
            let live = room.players.get_mut(id).unwrap();
            live.player.lat = 0.0;
            live.player.lon = 0.0;
            live.player.bearing = 90.0;
        }
        let live = room.players.get_mut(&plane).unwrap();
        live.player.lon = 20.0 / 111_320.0;
        live.player.altitude = plane_altitude;
        (room, car, plane)
    }

    #[test]
    fn a_car_paints_a_low_flying_plane_for_a_point() {
        let (mut room, car, plane) = mixed_squad(FLY_MIN_ALT_M);
        room.players.get_mut(&car).unwrap().input.fire = true;
        for _ in 0..20 {
            step_room(&mut room);
            if !room.splats.is_empty() {
                break;
            }
        }
        assert_eq!(
            room.players[&plane].player.health,
            100 - HIT_DAMAGE,
            "a car's ball arcs up to a plane at 12 m"
        );
        assert_eq!(room.players[&car].player.score, POINTS_PER_HIT);
        assert!(room
            .splats
            .iter()
            .any(|splat| splat.shooter == car && splat.victim == plane));
    }

    #[test]
    fn a_plane_paints_a_car_from_low_altitude_for_a_point() {
        let (mut room, car, plane) = mixed_squad(FLY_MIN_ALT_M);
        // Put the plane over the start line and the car 20 m east of it.
        room.players.get_mut(&car).unwrap().player.lon = 20.0 / 111_320.0;
        room.players.get_mut(&plane).unwrap().player.lon = 0.0;
        room.players.get_mut(&plane).unwrap().input.fire = true;
        for _ in 0..20 {
            step_room(&mut room);
            if !room.splats.is_empty() {
                break;
            }
        }
        assert_eq!(
            room.players[&car].player.health,
            100 - HIT_DAMAGE,
            "a plane's ball dives to a car on the road"
        );
        assert_eq!(room.players[&plane].player.score, POINTS_PER_HIT);
        assert!(room
            .splats
            .iter()
            .any(|splat| splat.shooter == plane && splat.victim == car));
    }

    #[test]
    fn a_car_auto_turret_paints_a_low_plane() {
        let (mut room, car, plane) = mixed_squad(FLY_MIN_ALT_M);
        {
            let live = room.players.get_mut(&car).unwrap();
            live.input.auto = true;
            live.aimed = true;
        }
        for _ in 0..80 {
            step_room(&mut room);
            if !room.splats.is_empty() {
                break;
            }
        }
        assert_eq!(
            room.players[&plane].player.health,
            100 - HIT_DAMAGE,
            "the radar picks the low plane and the turret fires on it"
        );
        assert_eq!(room.players[&car].player.score, POINTS_PER_HIT);
    }

    #[test]
    fn a_plane_at_cruising_height_is_out_of_reach_of_the_road() {
        let (mut room, car, plane) = mixed_squad(FLY_START_ALT_M);
        {
            let live = room.players.get_mut(&car).unwrap();
            live.input.auto = true;
            live.aimed = true;
        }
        for _ in 0..60 {
            step_room(&mut room);
        }
        assert_eq!(
            room.players[&plane].player.health, 100,
            "70 m is above the ball's arc"
        );
        assert!(room.splats.is_empty(), "no hit and no splat");
        assert_eq!(room.players[&car].player.lock.as_deref(), Some(plane.as_str()));
        assert!(room.shots.is_empty(), "no ball leaves a gun that cannot reach");
        assert!(!room.players[&car].auto_fire, "so the trigger stays shut");
    }

    #[test]
    fn the_wire_carries_the_mode_and_the_altitude() {
        let mut room = Room::default();
        let id = enter(
            &mut room,
            Join {
                name: "Pilot".into(),
                resume_token: None,
                route: vec![],
                mode: Some("fly".into()),
            },
        )
        .unwrap();
        let json = serde_json::to_value(snapshot(&room)).unwrap();
        let row = json["players"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id.as_str())
            .unwrap();
        assert_eq!(row["mode"], "fly");
        assert_eq!(row["altitude"], FLY_START_ALT_M);
        // And a resumed connection keeps the mode it joined with: the token is
        // the identity, so a reload must not drop the plane onto the road.
        let token = room.players[&id].resume_token.clone();
        let again = enter(
            &mut room,
            Join {
                name: "Pilot".into(),
                resume_token: Some(token),
                route: vec![],
                mode: None,
            },
        )
        .unwrap();
        assert_eq!(again, id);
        assert_eq!(room.players[&id].player.mode, "fly");
    }

    #[test]
    fn snapshots_do_not_expose_reconnect_tokens_and_full_rooms_refuse_a_join() {
        let mut room = Room::default();
        for index in 0..MAX_PLAYERS {
            enter(
                &mut room,
                Join {
                    name: format!("P{index}"),
                    resume_token: None,
                    route: vec![],
                    mode: None,
                },
            )
            .unwrap();
        }
        assert!(enter(
            &mut room,
            Join {
                name: "Too many".into(),
                resume_token: None,
                route: vec![],
                mode: None,
            },
        )
        .is_none());
        let json = serde_json::to_string(&snapshot(&room)).unwrap();
        assert!(!json.contains("resumeToken"));
        assert!(!json.contains("resume_token"));
    }

    #[test]
    fn crossing_every_checkpoint_awards_a_lap_and_resets_to_the_start() {
        let mut room = Room::default();
        let route: Vec<Point> = (0..7)
            .map(|index| Point { lat: 0.0, lon: index as f64 / 100.0 })
            .collect();
        let id = enter(
            &mut room,
            Join {
                name: "Lap".into(),
                resume_token: None,
                route,
                mode: None,
            },
        )
        .unwrap();
        let targets = checkpoint_indices(&room.route);
        for target in targets {
            let point = room.route[target].clone();
            let live = room.players.get_mut(&id).unwrap();
            live.player.lat = point.lat;
            live.player.lon = point.lon;
            update_checkpoints(&mut room);
        }
        assert_eq!(room.players[&id].player.lap, 1);
        assert_eq!(room.players[&id].player.score, 3);
        assert_eq!(room.players[&id].player.checkpoint, 0);
        assert_eq!(room.players[&id].player.lat, room.route[0].lat);
        assert_eq!(room.players[&id].player.lon, room.route[0].lon);
    }

    /**
     * The lobby reads the room BEFORE it joins, so the answer has to name the
     * mode each player came in as — that split is the whole reason a spectator
     * can choose. A flier's height rides with it for the same decision.
     */
    #[test]
    fn the_status_answer_names_each_player_and_its_mode() {
        let mut room = Room::default();
        let route = vec![
            Point { lat: 33.4, lon: -112.0 },
            Point { lat: 33.4, lon: -112.001 },
        ];
        enter(
            &mut room,
            Join {
                name: "Dana".into(),
                resume_token: None,
                route: route.clone(),
                mode: Some("drive".into()),
            },
        )
        .unwrap();
        enter(
            &mut room,
            Join {
                name: "Sam".into(),
                resume_token: None,
                route,
                mode: Some("fly".into()),
            },
        )
        .unwrap();
        let body = status_body(&room);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["room"], "free-for-all");
        assert_eq!(parsed["route"].as_u64(), Some(2));
        let players = parsed["players"].as_array().unwrap();
        assert_eq!(players.len(), 2);
        // Sorted by name, so two reads are one document.
        assert_eq!(players[0]["name"], "Dana");
        assert_eq!(players[0]["mode"], "drive");
        assert_eq!(players[0]["altitude"], 0.0);
        assert_eq!(players[1]["name"], "Sam");
        assert_eq!(players[1]["mode"], "fly");
        assert_eq!(players[1]["altitude"], FLY_START_ALT_M);
        // The public answer carries no credential, the same rule as a snapshot.
        assert!(!body.contains("resumeToken"));
        assert!(!body.contains("resume_token"));
    }

    #[tokio::test]
    async fn a_browser_can_join_over_the_real_websocket_handshake() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let room: SharedRoom = Arc::new(Mutex::new(Room::default()));
        let (updates, _) = broadcast::channel(4);
        let receiver = updates.subscribe();
        let server_room = room.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle(stream, server_room, receiver).await;
        });
        let (mut client, _) = connect_async(format!("ws://{address}")).await.unwrap();
        client
            .send(Message::Text(
                r#"{"kind":"join","name":"Browser","mode":"fly","route":[{"lat":1,"lon":2},{"lat":1,"lon":2.001}]}"#
                    .into(),
            ))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), client.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Message::Text(text) = reply else {
            panic!("hello frame")
        };
        let hello: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(hello["kind"], "hello");
        assert_eq!(hello["world"]["players"][0]["name"], "Browser");
        assert_eq!(hello["world"]["players"][0]["mode"], "fly");
        assert_eq!(hello["world"]["players"][0]["altitude"], FLY_START_ALT_M);
        assert!(hello["resumeToken"].as_str().is_some());
        assert!(hello["world"]["players"][0].get("resumeToken").is_none());
        client.close(None).await.unwrap();
        server.abort();
    }

    /// A race grid: one person on a street long enough to have checkpoints.
    fn race_grid() -> (Room, String) {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "Dana".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.44, lon: -112.08 },
                    Point { lat: 33.44, lon: -112.06 },
                    Point { lat: 33.45, lon: -112.06 },
                    Point { lat: 33.45, lon: -112.08 },
                ],
                mode: Some("race".into()),
            },
        )
        .unwrap();
        (room, a)
    }

    #[test]
    fn race_bots_follow_bends_between_gates_and_finish() {
        let (mut room, id) = race_grid();
        let start = &room.route[0];
        let (lat, lon) = (start.lat, start.lon);
        let corners = [(0.,0.),(0.,160.),(90.,250.),(90.,340.),(-30.,340.),(-30.,510.),(60.,600.),(60.,740.)];
        room.route = corners.windows(2).flat_map(|pair| {
            (0..12).map(move |i| {
                let mix = |a: f64,b: f64| a+(b-a)*i as f64/12.;
                let (x,y) = (mix(pair[0].0,pair[1].0),mix(pair[0].1,pair[1].1));
                Point {lat:lat+y/111320.,lon:lon+x/(111320.*lat.to_radians().cos())}
            })
        }).collect();
        room.route.push(Point {lat:lat+740./111320.,lon:lon+60./(111320.*lat.to_radians().cos())});
        start_race(&mut room, 1, Instant::now());
        let mut passed = false;
        for _ in 0..4800 {
            step_room(&mut room);
            passed |= room.players.values().any(|p| p.bot && p.player.lat > lat+5./111320.);
            if room.race.as_ref().unwrap().ended { break; }
        }
        assert!(passed);
        assert_eq!(room.players[&id].player.lap,0);
        assert!(room.players.values().any(|p| p.bot && p.player.lap == RACE_LAPS));
    }

    #[test]
    fn race_bot_checks_both_lanes_before_passing() {
        let (mut room, _) = race_grid();
        let (lat, lon) = (room.route[0].lat, room.route[0].lon);
        // Travelling east: north is left. A faster car is closing from behind.
        for (id, side) in [("bot-2", 2.8), ("bot-3", -2.8)] {
            let car = &mut room.players.get_mut(id).unwrap().player;
            (car.lat, car.lon) = offset(lat, lon, -20.0, 90.0);
            car.lat += side / 111_320.0;
            car.speed_mph = 85.0;
        }
        room.players.get_mut("bot-1").unwrap().player.speed_mph = 45.0;
        let field = race_driver::traffic(&room);
        let ace = room.players.get_mut("bot-1").unwrap();
        drive_bot(ace, &room.route, &field);
        assert!(ace.input.brake);
        assert_eq!(ace.pass_offset, 0.0);
        room.players.remove("bot-3");
        let field = race_driver::traffic(&room);
        let ace = room.players.get_mut("bot-1").unwrap();
        drive_bot(ace, &room.route, &field);
        assert!(ace.pass_offset > 0.0);
        assert!(ace.input.steering > 0.0);
    }

    #[test]
    fn race_bot_yields_to_an_overtaker_running_wide() {
        let (mut room, _) = race_grid();
        let start = &room.route[0];
        // Reproduce Pip and Mox 11 m apart on the first straight.
        for (id, along, left, speed) in [("bot-3", 100.0, 0.1, 76.0), ("bot-4", 89.0, 4.0, 100.0)] {
            let live = room.players.get_mut(id).unwrap();
            (live.player.lat,live.player.lon) = offset(start.lat,start.lon,along,90.0);
            live.player.lat += left / 111_320.0;
            live.player.bearing = 90.0;
            live.player.speed_mph = speed;
            live.pass_offset = -2.8;
        }
        let field = race_driver::traffic(&room);
        let pip = room.players.get_mut("bot-3").unwrap();
        drive_bot(pip,&room.route,&field);
        assert_eq!(pip.pass_offset,0.0);
        assert!(pip.input.steering >= 0.0);
    }

    #[test]
    fn matched_bots_can_attack_and_cover_before_braking() {
        for (run, attack, cover) in [(320.0, true, false), (80.0, false, true)] {
            let (mut room, _) = race_grid();
            let corner = &room.route[1];
            for (id, back) in [("bot-1", run), ("bot-2", run + 14.0)] {
                let p = &mut room.players.get_mut(id).unwrap().player;
                (p.lat,p.lon) = offset(corner.lat,corner.lon,-back,90.0);
                p.bearing = 90.0;
                p.speed_mph = 40.0;
            }
            let field = race_driver::traffic(&room);
            for id in ["bot-1", "bot-2"] {
                drive_bot(room.players.get_mut(id).unwrap(), &room.route, &field);
            }
            assert_eq!(room.players["bot-1"].pass_offset < 0.0, cover);
            assert_eq!(room.players["bot-2"].pass_offset != 0.0, attack);
        }
    }

    #[test]
    fn race_defense_covers_inside_early_but_leaves_room_for_a_late_challenge() {
        for (gap, side, defend) in [(22.0, 0.0, true), (22.0, 1.6, false), (11.0, 0.0, false), (4.0, 0.0, false)] {
            let (mut room, id) = race_grid();
            let corner = &room.route[1];
            for (name, back, speed) in [("bot-1", 65.0, 40.0), (&id[..], 65.0 + gap, 53.0)] {
                let p = &mut room.players.get_mut(name).unwrap().player;
                (p.lat, p.lon) = offset(corner.lat, corner.lon, -back, 90.0);
                p.speed_mph = speed;
                p.bearing = 90.0;
            }
            room.players.get_mut(&id).unwrap().player.lat += side / 111_320.0;
            let field = race_driver::traffic(&room);
            let bot = room.players.get_mut("bot-1").unwrap();
            drive_bot(bot, &room.route, &field);
            // East to north is a left turn.
            assert_eq!(bot.pass_offset < 0.0, defend, "gap {gap}");
            if defend {
                drive_bot(bot, &room.route, &Default::default());
                assert!(bot.pass_offset < 0.0, "hold the chosen line");
            } else {
                assert_eq!(bot.pass_offset, 0.0);
                if side > 0.0 {
                    bot.pass_offset = -1.25;
                    drive_bot(bot, &room.route, &field);
                    assert_eq!(bot.pass_offset, 0.0, "release cover for an inside challenger");
                }
            }
        }
    }

    #[test]
    fn race_bot_brakes_for_a_sliding_car_before_it_crosses_the_line() {
        let (mut room, id) = race_grid();
        let p = &mut room.players.get_mut(&id).unwrap().player;
        p.lat += 4.0 / 111_320.0;
        p.lateral_mps = 8.0;
        p.bearing = 90.0;
        let field = race_driver::traffic(&room);
        let bot = room.players.get_mut("bot-1").unwrap();
        bot.player.speed_mph = 40.0;
        drive_bot(bot, &room.route, &field);
        assert!(bot.input.brake);
        assert!(bot.pass_offset >= 0.0);
    }

    #[test]
    fn race_bots_do_not_both_merge_into_an_empty_centre_lane() {
        let (mut room, _) = race_grid();
        let start = &room.route[0];
        for (name, side, distance, speed) in [("bot-1", -2.8, 108.0, 52.0), ("bot-2", 2.8, 102.0, 67.0)] {
            let bot = room.players.get_mut(name).unwrap();
            bot.pass_offset = side;
            let p = &mut bot.player;
            (p.lat,p.lon) = offset(start.lat,start.lon,distance,90.0);
            p.lat -= side / 111_320.0;
            p.speed_mph = speed;
            p.bearing = 90.0;
        }
        let field = race_driver::traffic(&room);
        for name in ["bot-1", "bot-2"] {
            let bot = room.players.get_mut(name).unwrap();
            let lane = bot.pass_offset;
            drive_bot(bot, &room.route, &field);
            assert_eq!(bot.pass_offset, lane);
            assert!(bot.input.steering.abs() < 0.01);
        }
    }

    #[test]
    fn race_bot_leaves_stopping_room_for_a_sudden_wall_stop() {
        let (mut room, id) = race_grid();
        let corner = &room.route[1];
        for (name, back, speed) in [("bot-1", 110.0, 75.0), (&id[..], 84.0, 50.0)] {
            let p = &mut room.players.get_mut(name).unwrap().player;
            (p.lat, p.lon) = offset(corner.lat, corner.lon, -back, 90.0);
            p.speed_mph = speed;
            p.bearing = 90.0;
        }
        let field = race_driver::traffic(&room);
        let bot = room.players.get_mut("bot-1").unwrap();
        let (_, mph) = race_driver::plan(bot, &room.route, 0, 1, &field);
        assert!((mph * 0.44704).powi(2) / 37.5 < 26.0 - 5.0);
    }

    #[test]
    fn race_bot_brakes_if_its_passing_line_will_narrow() {
        let (mut room, id) = race_grid();
        let corner = &room.route[1];
        for (name, back, side, speed) in [("bot-1", 210.0, 4.8, 87.0), (&id[..], 184.0, -0.4, 61.0)] {
            let p = &mut room.players.get_mut(name).unwrap().player;
            let (lat, lon) = offset(corner.lat, corner.lon, -back, 90.0);
            (p.lat, p.lon) = offset(lat, lon, side, 180.0);
            p.speed_mph = speed;
            p.bearing = 90.0;
        }
        room.players.get_mut("bot-1").unwrap().pass_offset = 2.8;
        let field = race_driver::traffic(&room);
        let bot = room.players.get_mut("bot-1").unwrap();
        let (_, mph) = race_driver::plan(bot, &room.route, 0, 1, &field);
        assert!(mph < 55.0);
    }

    #[test]
    fn race_bot_unwinds_an_established_cover_before_the_apex() {
        let (mut room, _) = race_grid();
        let corner = &room.route[1];
        let bot = room.players.get_mut("bot-1").unwrap();
        bot.pass_offset = -1.25;
        bot.player.speed_mph = 20.0;
        bot.player.bearing = 90.0;
        let mut previous = -2.0;
        for run in [25.0, 16.0, 9.0] {
            (bot.player.lat,bot.player.lon) = offset(corner.lat, corner.lon, -run, 90.0);
            drive_bot(bot, &room.route, &Default::default());
            assert!(bot.input.steering > previous && bot.input.steering < 0.0);
            previous = bot.input.steering;
        }
        (bot.player.lat,bot.player.lon) = offset(corner.lat, corner.lon, -6.0, 90.0);
        drive_bot(bot, &room.route, &Default::default());
        assert_eq!(bot.pass_offset, 0.0);
    }

    #[test]
    fn race_bots_queue_before_converging_and_through_the_apex() {
        for (run, gap, side, heading, speed) in [
            (94.0, 6.0, 2.9, 90.0, 100.0),
            (3.0, 2.0, 4.0, 35.0, 17.0),
        ] {
            let (mut room, _) = race_grid();
            let corner = &room.route[1];
            for (id, back) in [("bot-1", run), ("bot-2", run - gap)] {
                let p = &mut room.players.get_mut(id).unwrap().player;
                (p.lat,p.lon) = offset(corner.lat, corner.lon, -back, 90.0);
                p.speed_mph = speed;
                p.bearing = heading;
            }
            room.players.get_mut("bot-2").unwrap().player.lat += side / 111_320.0;
            let field = race_driver::traffic(&room);
            let bot = room.players.get_mut("bot-1").unwrap();
            drive_bot(bot, &room.route, &field);
            assert!(bot.input.brake, "run {run}");
        }
    }

    #[test]
    fn race_bot_only_starts_a_pass_with_enough_straight_left() {
        for (run, pass) in [(55.0, false), (145.0, true)] {
            let (mut room, id) = race_grid();
            let corner = &room.route[1];
            for (name, back, speed) in [("bot-1", run, 45.0), (&id[..], run - 14.0, 38.0)] {
                let p = &mut room.players.get_mut(name).unwrap().player;
                (p.lat, p.lon) = offset(corner.lat, corner.lon, -back, 90.0);
                p.speed_mph = speed;
                p.bearing = 90.0;
            }
            let field = race_driver::traffic(&room);
            let bot = room.players.get_mut("bot-1").unwrap();
            drive_bot(bot, &room.route, &field);
            assert_eq!(bot.pass_offset != 0.0, pass);
        }
    }

    #[test]
    fn race_bots_brake_for_upcoming_turns_before_steering() {
        let (mut room, _) = race_grid();
        let bot = room.players.get_mut("bot-1").unwrap();
        bot.player.speed_mph = 95.0;
        drive_bot(bot, &room.route, &Default::default());
        assert!(bot.input.throttle);
        bot.player.lon = room.route[1].lon - 0.0003;
        drive_bot(bot, &room.route, &Default::default());
        assert!(bot.input.brake && !bot.input.throttle);
    }

    #[test]
    fn race_grid_keeps_new_entries_clear_of_existing_cars() {
        let (mut room, _) = race_grid();
        enter(&mut room, Join {
            name: "Lin".into(), resume_token: None, route: vec![], mode: Some("race".into()),
        }).unwrap();
        for a in room.players.values() {
            for b in room.players.values() {
                if a.player.id != b.player.id {
                    assert!(distance_m(a.player.lat, a.player.lon, b.player.lat, b.player.lon) >= 5.0);
                }
            }
        }
    }

    #[test]
    fn players_join_at_different_points_on_the_route() {
        let mut room = Room::default();
        let route = vec![
            Point { lat: 33.43, lon: -111.94 },
            Point { lat: 33.43, lon: -111.92 },
        ];
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route,
                mode: None,
            },
        )
        .unwrap();
        let b = enter(
            &mut room,
            Join {
                name: "B".into(),
                resume_token: None,
                route: vec![],
                mode: None,
            },
        )
        .unwrap();
        let pa = &room.players[&a].player;
        let pb = &room.players[&b].player;
        assert_eq!(pa.lat, room.route[0].lat);
        assert_eq!(pa.lon, room.route[0].lon);
        let apart = distance_m(pa.lat, pa.lon, pb.lat, pb.lon);
        assert!(apart >= 20.0, "the second car joined {apart:.1} m from the first");
        assert!((pb.bearing - 90.0).abs() < 1.0);
    }

    #[test]
    fn wrecked_cars_respawn_on_separate_stretches_of_the_route() {
        let mut room = Room::default();
        let route = vec![
            Point { lat: 33.43, lon: -111.94 },
            Point { lat: 33.43, lon: -111.92 },
        ];
        let a = enter(
            &mut room,
            Join {
                name: "A".into(),
                resume_token: None,
                route,
                mode: None,
            },
        )
        .unwrap();
        let b = enter(
            &mut room,
            Join {
                name: "B".into(),
                resume_token: None,
                route: vec![],
                mode: None,
            },
        )
        .unwrap();
        let long_ago = Instant::now() - RESPAWN - Duration::from_secs(1);
        let start = room.route[0].clone();
        for id in [&a, &b] {
            let live = room.players.get_mut(id).unwrap();
            live.player.health = 0;
            live.dead_at = Some(long_ago);
            // Both cars wrecked at the first point: the respawns must still
            // spread out instead of landing on each other.
            live.player.lat = start.lat;
            live.player.lon = start.lon;
        }
        step_room(&mut room);
        let pa = &room.players[&a].player;
        let pb = &room.players[&b].player;
        assert_eq!(pa.health, 100);
        assert_eq!(pb.health, 100);
        let apart = distance_m(pa.lat, pa.lon, pb.lat, pb.lon);
        assert!(apart >= 8.0, "the respawned cars are only {apart:.1} m apart");
    }

    #[test]
    fn race_clock_and_live_order_agree_between_gates() {
        let (mut room, id) = race_grid();
        room.players.get_mut("bot-1").unwrap().player.score = 99;
        room.players.get_mut("bot-2").unwrap().player.checkpoint = 1;
        let human = &mut room.players.get_mut(&id).unwrap().player;
        human.checkpoint = 1;
        human.lon = room.route[1].lon;
        assert_eq!(snapshot(&room).players[0].id, id);
        room.tick = GRID_TICKS + RACE_MATCH_MS / TICK_MS;
        finish_race(&mut room);
        assert_eq!(snapshot(&room).match_out.unwrap().winner.unwrap().name, "Dana");
    }

    #[test]
    fn race_resets_slip_between_laps_but_holds_the_finish_line() {
        let (mut room, id) = race_grid();
        let finish = room.route.last().unwrap().clone();
        let last = checkpoint_indices(&room.route).len() - 1;
        for lap in 1..=RACE_LAPS {
            let live = room.players.get_mut(&id).unwrap();
            live.player.lat = finish.lat;
            live.player.lon = finish.lon;
            live.player.checkpoint = last;
            live.player.lateral_mps = 3.0;
            live.input.throttle = true;
            update_checkpoints(&mut room);
            finish_race(&mut room);
            assert_eq!(room.players[&id].player.lap, lap);
            assert_eq!(room.players[&id].player.lateral_mps, 0.0);
        }
        step_room(&mut room);
        let car = &room.players[&id].player;
        assert_eq!((car.lat, car.lon), (finish.lat, finish.lon));
        assert_eq!(snapshot(&room).match_out.unwrap().remaining_ms, 0);
    }

    #[test]
    fn a_race_join_seats_a_field_of_bots_on_the_street() {
        let (room, a) = race_grid();
        let race = room.race.as_ref().expect("a race join starts a race");
        assert_eq!(race.round, 1);
        assert!(!race.ended);
        let bots: Vec<&LivePlayer> = room.players.values().filter(|live| live.bot).collect();
        assert_eq!(bots.len(), RACE_BOTS);
        let names: Vec<&str> = bots.iter().map(|live| live.player.name.as_str()).collect();
        for name in RACE_BOT_NAMES {
            assert!(names.contains(&name), "the field seats {name}");
        }
        // A race car is a CAR on the wire, so every page draws it as one.
        let human = &room.players.get(&a).unwrap().player;
        assert_eq!(human.mode, "drive");
        assert_eq!(human.altitude, 0.0);
        assert!(!human.bot);
        // And the wire says the room is racing, with the clock the page counts down.
        let wire = serde_json::to_value(snapshot(&room)).unwrap();
        assert_eq!(wire["match"]["race"], true);
        assert_eq!(wire["match"]["round"], 1);
        assert_eq!(wire["match"]["state"], "live");
        assert_eq!(wire["match"]["matchMs"], RACE_MATCH_MS);
        let rows = wire["players"].as_array().unwrap();
        assert_eq!(rows.len(), RACE_BOTS + 1);
        assert_eq!(rows.iter().filter(|row| row["bot"] == true).count(), RACE_BOTS);
        let human_row = rows.iter().find(|row| row["id"] == a.as_str()).unwrap();
        assert!(human_row.get("bot").is_none(), "a person carries no bot flag");
    }

    #[test]
    fn a_race_join_is_a_car_however_it_is_spelled() {
        let mut room = Room::default();
        let a = enter(
            &mut room,
            Join {
                name: "Dana".into(),
                resume_token: None,
                route: vec![
                    Point { lat: 33.44, lon: -112.08 },
                    Point { lat: 33.44, lon: -112.06 },
                ],
                mode: Some("  RACE ".into()),
            },
        )
        .unwrap();
        let human = &room.players.get(&a).unwrap().player;
        assert_eq!(human.mode, "drive");
        assert_eq!(human.altitude, 0.0);
        assert!(room.race.is_some());
    }

    #[test]
    fn the_bots_drive_the_street_while_the_race_runs() {
        let (mut room, _) = race_grid();
        let before: Vec<(String, f64, f64)> = room
            .players
            .values()
            .filter(|live| live.bot)
            .map(|live| (live.player.id.clone(), live.player.lat, live.player.lon))
            .collect();
        for _ in 0..120 {
            step_room(&mut room);
        }
        let mut moved = 0;
        for (id, lat, lon) in before {
            let live = room.players.get(&id).expect("a bot stays in the race");
            let away = distance_m(lat, lon, live.player.lat, live.player.lon);
            if away > 3.0 || live.player.speed_mph > 5.0 {
                moved += 1;
            }
        }
        assert!(
            moved >= 3,
            "the field drives the street ({moved} of {RACE_BOTS} moved)"
        );
    }

    #[test]
    fn the_last_human_leaving_clears_the_race_and_its_bots() {
        let (mut room, a) = race_grid();
        leave_locked(&mut room, &a);
        assert!(room.race.is_none(), "a race with nobody in it is over");
        assert!(
            room.players.values().all(|live| !live.bot),
            "the bots leave with it"
        );
        assert!(snapshot(&room).match_out.is_none());
    }

    #[test]
    fn race_grid_holds_throttle_until_the_common_start() {
        let (mut room, id) = race_grid();
        room.players.get_mut(&id).unwrap().input.throttle = true;
        assert_eq!(snapshot(&room).match_out.unwrap().countdown_ms, 3000);
        for _ in 1..GRID_TICKS {
            step_room(&mut room);
        }
        assert!(room.players.values().all(|p| p.player.speed_mph == 0.0));
        step_room(&mut room);
        let status = snapshot(&room).match_out.unwrap();
        assert_eq!(status.countdown_ms, 0);
        assert_eq!(status.remaining_ms, RACE_MATCH_MS);
        assert!(room.players.values().all(|p| p.player.speed_mph > 0.0));
    }

    #[test]
    fn a_race_ends_on_the_third_lap_and_names_the_leader() {
        let (mut room, a) = race_grid();
        room.tick = GRID_TICKS;
        {
            let human = &mut room.players.get_mut(&a).unwrap().player;
            human.lap = RACE_LAPS;
            human.score = 9;
        }
        step_room(&mut room);
        let race = room.race.as_ref().unwrap();
        assert!(race.ended, "three laps ends the race");
        let winner = race.winner.as_ref().expect("a finished race names a winner");
        assert_eq!(winner.name, "Dana");
        assert_eq!(winner.score, 9);
        let wire = serde_json::to_value(snapshot(&room)).unwrap();
        assert_eq!(wire["match"]["state"], "ended");
        assert_eq!(wire["match"]["winner"]["name"], "Dana");
    }

    #[test]
    fn a_race_ends_when_the_clock_runs_out() {
        let (mut room, _) = race_grid();
        // The room's clock is a tick count, so the race has to have been running
        // for longer than its fallback window before the next step can end it.
        room.tick = GRID_TICKS + RACE_MATCH_MS / TICK_MS + 1;
        step_room(&mut room);
        assert!(
            room.race.as_ref().unwrap().ended,
            "the fallback clock ends a race nobody finished"
        );
        let wire = serde_json::to_value(snapshot(&room)).unwrap();
        assert_eq!(wire["match"]["remainingMs"], 0);
    }

    #[test]
    fn the_lobby_says_race_and_never_lists_a_bot() {
        let (room, _) = race_grid();
        let parsed: serde_json::Value = serde_json::from_str(&status_body(&room)).unwrap();
        assert_eq!(parsed["room"], "race");
        let players = parsed["players"].as_array().unwrap();
        assert_eq!(players.len(), 1, "the lobby counts people, not the field");
        assert_eq!(players[0]["name"], "Dana");
    }

    #[test]
    fn a_race_has_no_hazards_and_no_paint() {
        let (mut room, _) = race_grid();
        // The street raises its bird on the way in, and the race clears it.
        assert!(!room.phoenix.aloft, "a race street has no bird");
        assert!(room.police.is_empty(), "a race street has no cruisers");
        for _ in 0..60 {
            step_room(&mut room);
        }
        assert!(room.police.is_empty(), "no cruiser posts during a race");
        assert!(room.shots.is_empty(), "nothing fires during a race");
        let wire = serde_json::to_value(snapshot(&room)).unwrap();
        assert!(wire["police"].as_array().unwrap().is_empty());
        assert!(wire["shots"].as_array().unwrap().is_empty());
        let boss = boss_of(&room);
        assert!(
            wire["players"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["id"] != boss),
            "the bird is not a row in a race"
        );
    }

    #[test]
    fn a_second_race_after_one_ends_is_the_next_round() {
        let (mut room, a) = race_grid();
        // A race already running is joined, not restarted.
        enter(
            &mut room,
            Join {
                name: "Sam".into(),
                resume_token: None,
                route: vec![],
                mode: Some("race".into()),
            },
        )
        .unwrap();
        assert_eq!(room.race.as_ref().unwrap().round, 1);
        assert_eq!(room.players.values().filter(|live| live.bot).count(), RACE_BOTS);
        // End it, and the next race join is round two with a fresh grid.
        room.tick = GRID_TICKS;
        room.players.get_mut(&a).unwrap().player.lap = RACE_LAPS;
        step_room(&mut room);
        assert!(room.race.as_ref().unwrap().ended);
        enter(
            &mut room,
            Join {
                name: "Alex".into(),
                resume_token: None,
                route: vec![],
                mode: Some("race".into()),
            },
        )
        .unwrap();
        let race = room.race.as_ref().unwrap();
        assert_eq!(race.round, 2);
        assert!(!race.ended);
        assert_eq!(room.players.values().filter(|live| live.bot).count(), RACE_BOTS);
        // The people on the grid were reset for it, not left mid-lap.
        assert!(room
            .players
            .values()
            .filter(|live| !live.bot)
            .all(|live| live.player.lap == 0));
    }
}
