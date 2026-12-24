import { ALTITUDE, DRIVE, clamp, flightAimPitch } from './drive.util';

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

export const CITY = {
  /** Close enough that a street reads as buildings, wide enough to see a block. */
  zoom: 16.2,
  /** A chase view, not a driver's eye: OSM footprints are one height each. */
  pitch: 60,
  maxPitch: 75,
  /** Metres per degree of latitude; the lon scale divides by cos(lat). */
  metresPerDegree: 111_320,
} as const;

/** A camera aimed by hand: a turn off the road and a tilt toward the ground. */
export interface CityLook {
  /** Degrees off the road, -180..180 (positive is clockwise, to the right). */
  yaw: number;
  /** Degrees of downward tilt, 0 (horizon) to `LOOK.maxPitch`. */
  pitch: number;
}

export interface CityPoint {
  lat: number;
  lon: number;
  /** Degrees clockwise from north, the way MapLibre's `bearing` reads. */
  bearing: number;
}

/**
 * A point `metres` away along `bearing`, by flat-earth arithmetic.
 *
 * Over the length of a street (a kilometre at most) the error against a great
 * circle is centimetres, and this stays exact enough at the poles because the
 * longitude scale is floored rather than allowed to divide by zero.
 */
export function offsetPoint(
  lat: number,
  lon: number,
  metres: number,
  bearingDeg: number,
): { lat: number; lon: number } {
  if (!metres) {
    return { lat, lon };
  }
  const bearing = toRadians(bearingDeg);
  const north = metres * Math.cos(bearing);
  const east = metres * Math.sin(bearing);
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  return {
    lat: lat + north / CITY.metresPerDegree,
    lon: lon + east / (CITY.metresPerDegree * cosLat),
  };
}

// ---------------------------------------------------------------------------
// The camera: over the roof, or down the bonnet
// ---------------------------------------------------------------------------

export type CityCameraKind = 'chase' | 'hood';

export interface CityCamera {
  zoom: number;
  pitch: number;
  /** Metres ahead of the car that the camera centres on. */
  lookAheadM: number;
}

/**
 * The hood view: the drive's only framing, at a windscreen's eye.
 *
 * It is the same map and the same car — only the tilt and the aim change. The
 * centre is pushed AHEAD of the car so the car sits near the bottom of the
 * frame and the street fills it; centring on the car at a low pitch would put
 * the road under the viewer and the buildings on the horizon.
 *
 * There is no `zoom` here on purpose. A map camera's height is zoom AND pitch,
 * so a fixed number cannot be an eye: 20.2 stood ~11 m up at this tilt (over a
 * two-storey roof) on the bench's 800 px stage and ~40 m at 72°, which is the
 * report — "I am still taller than the buildings". `eyeZoom` derives the zoom
 * from the STAGE instead, so the eye stands `LOOK.eyeHeightM` off the road on a
 * phone and on a TV alike.
 */
export const CITY_HOOD = {
  /**
   * The top of free look, and therefore the driving view itself: a stick pushed
   * fully up (or Free look switched on) aims exactly where the drive already
   * aims, so nothing moves when it is pressed.
   *
   * RISK, because this is the number that decides it: 78° was measured a mess
   * on a real road (bench 2026-11-30, Bahnhofquai) — flat extrusions leaning
   * across the picture, buildings clipping the near plane, blank terrain
   * patches. That bench was a drone ~40 m up looking down a street; at
   * `eyeZoom`'s ~21.7 the eye is 2 m off the tarmac and the footprints are what
   * fill the frame. It has NOT been viewed at this zoom: if the near plane
   * clips, lower the pitch first (80, then 76) and let the cockpit carry the
   * read.
   */
  pitch: 85,
  /**
   * Far enough ahead that the carriageway under the bonnet is in frame, close
   * enough that the car still sits near the bottom of it.
   */
  lookAheadM: 19,
} as const;

/**
 * What a climb costs the camera.
 *
 * Rising over a street is a ZOOM OUT and a tip towards a plan view — it is not
 * a camera placed at an altitude, because MapLibre's altitude helper measures
 * the height it is given against the map's own baseline (0 here), and handing
 * it a real height put the camera 400 m in the air over a canton (see
 * `paintCity`). Zooming out IS the view rising: the same ground, seen from
 * higher, with more of the block in frame.
 */
export const CITY_ALTITUDE = {
  /** Zoom levels out at `ALTITUDE.maxM`: a street becomes a district. */
  zoomOut: 4,
  /** Degrees of tilt given up at the top of the climb... */
  pitchDrop: 47,
  /** ...but never past this, or the drive stops looking down the road. */
  minPitch: 25,
} as const;

/**
 * The camera for a view at a height: the street's own aim, lifted.
 *
 * `altitudeM` is the HUD's number, linear like the pedal that sets it — half
 * the climb is half the zoom change, so a press on Up moves the picture by a
 * steady amount instead of jumping between two framings.
 */
export function cityCameraView(
  kind: CityCameraKind,
  altitudeM = 0,
  /** The stage's height in CSS px; 0 (or absent) means the box cannot say. */
  stagePx = 0,
): CityCamera {
  const base = kind === 'hood' ? CITY_HOOD : CITY;
  const share = clamp(
    (Number.isFinite(altitudeM) ? altitudeM : 0) / ALTITUDE.maxM,
    0,
    1,
  );
  return {
    // The street's zoom IS its height, so it comes from the stage; the chase
    // view is a survey aim and keeps its own number.
    zoom:
      (kind === 'hood' ? eyeZoom(stagePx, CITY_HOOD.pitch) : CITY.zoom) -
      CITY_ALTITUDE.zoomOut * share,
    pitch: Math.max(CITY_ALTITUDE.minPitch, base.pitch - CITY_ALTITUDE.pitchDrop * share),
    lookAheadM: kind === 'hood' ? CITY_HOOD.lookAheadM : 0,
  };
}

/** The point a camera looks at: the car, or the road just ahead of it. */
/**
 * What FLYING costs the camera, which is not the same climb a car's Up/Down is.
 *
 * A car's view height tops out at `ALTITUDE.maxM` (120 m) because the street has
 * to stay readable. A plane starts at 70 m and may climb to 300, so the share is
 * a SQUARE ROOT of the room's ceiling: 70 m already reads as a district (half
 * the zoom-out, most of the tilt), and the top adds only the last stretch — a
 * linear 70/300 would leave the opening shot on the rooftops, and a linear
 * 300-meter denominator would under-zoom every height a person actually flies.
 */
export const FLIGHT = {
  /** The room's ceiling, `multiplayer::FLY_MAX_ALT_M`. */
  maxM: 300,
  /** Zoom levels given up at the ceiling. */
  zoomOut: 2.2,
} as const;

/**
 * The camera for an aircraft at `altitudeM`, aimed forward along its street.
 *
 * The default aim is STRAIGHT FORWARD: a flier looks down the road, not at the
 * ground under it, so the height changes the zoom and not the aim. `pitchDeg`
 * is the AEROPLANE's nose attitude: a nose-down attitude tips the aim down;
 * nose-up is already at the clamp, because a map camera cannot be aimed above
 * the horizon.
 */
export function flightCameraView(altitudeM: number, stagePx = 0, pitchDeg = 0): CityCamera {
  const safe = clamp(Number.isFinite(altitudeM) ? altitudeM : 0, 0, FLIGHT.maxM);
  const share = Math.sqrt(safe / FLIGHT.maxM);
  const nose = Number.isFinite(pitchDeg) ? pitchDeg : 0;
  return {
    zoom: eyeZoom(stagePx, CITY_HOOD.pitch) - FLIGHT.zoomOut * share,
    // Straight forward by default: height changes the zoom, not the aim.
    pitch: flightAimPitch(nose),
    lookAheadM: CITY_HOOD.lookAheadM,
  };
}

export function cameraCenter(
  point: CityPoint,
  view: CityCamera,
): { lat: number; lon: number } {
  if (!view.lookAheadM) {
    return { lat: point.lat, lon: point.lon };
  }
  return offsetPoint(point.lat, point.lon, view.lookAheadM, point.bearing);
}

// ---------------------------------------------------------------------------
// Free look: the same car, a camera that turns on it
// ---------------------------------------------------------------------------

/**
 * How far a free look may turn, from the road.
 *
 * `pitch` is MapLibre's OWN tilt, and it is measured from straight down: 0 is
 * the camera looking at the ground under the car and 85 is as close to the
 * horizon as a perspective map camera gets. There is no above-horizon view to
 * offer — MapLibre clamps at 85 and a sky needs a camera that is not on the
 * ground — so the horizon is the top of the range and "straight up" is the one
 * direction this page cannot show.
 *
 * Reading those two the other way round is what the first cut of this did:
 * `lookLine` called pitch 0 "the horizon" and the range's top "almost straight
 * down", and the frame that caught it was the Eiffel Tower at night from
 * overhead (bench 2026-12-02). The chase and hood views next door always had it
 * right — 60-64 is a camera down a street, 0 would be a plan.
 */
export const LOOK = {
  minPitch: 0,
  maxPitch: 85,
  /** Degrees of turn per pixel dragged: a screen's width is about a full turn. */
  yawPerPx: 0.28,
  pitchPerPx: 0.18,
  /** A key press (Q/E/R/F), for a box driven by a remote and no mouse. */
  keyYaw: 12,
  keyPitch: 8,
  /**
   * The eye the driving view stands off the road, in metres.
   *
   * The street view starts just above the roof of the sedan.
   */
  eyeHeightM: 2,
  /** The stage these numbers are measured on, for a box that cannot say. */
  referenceStagePx: 800,
  /**
   * The shortest stage this page is ever really laid out at: `.drive-stage`'s
   * own `clamp(15rem, 52vh, 32rem)` floor, 240 px.
   *
   * A host can report a few pixels for a moment before the immersive
   * stylesheet lands, and a zoom solved for a sliver stands the eye about five
   * levels out — which is not a short view, it is the whole plain (bench: a
   * beach read as a 1.0-sand frame, road a thin strip at the horizon). A stage
   * shorter than this is MID-LAYOUT, so it answers the reference zoom the same
   * way an unmeasurable one does.
   */
  minStagePx: 240,
  /**
   * The range `eyeZoom` may answer in. The floor keeps a short stage from
   * pushing the eye so far down that the block ahead falls out of the frame;
   * the ceiling stops just short of MapLibre's own 22, where the near plane is
   * close and the footprints are large.
   */
  minZoom: 18,
  maxZoom: 22,
} as const;

/** A tilt MapLibre can draw, clamped to its own range. */
export function clampLookPitch(degrees: number): number {
  if (!Number.isFinite(degrees)) {
    return LOOK.maxPitch;
  }
  return Math.min(LOOK.maxPitch, Math.max(LOOK.minPitch, degrees));
}

/** MapLibre's vertical field of view, in degrees. */
const MAP_FIELD_OF_VIEW_DEG = 36.87;
/** Web Mercator's scale at zoom 0: metres per pixel at the equator. */
const MERCATOR_MPP_Z0 = 40_075_016.686 / 512;

/** Horizontal eye-to-target distance for MapLibre's 512 px world at zoom zero. */
export function cameraGroundReach(
  lat: number, zoom: number, pitch: number, stagePx: number, fov = MAP_FIELD_OF_VIEW_DEG,
): number {
  const pixels = stagePx / (2 * Math.tan(fov * Math.PI / 360));
  const metresPerPixel = MERCATOR_MPP_Z0 * Math.cos(lat * Math.PI / 180) / 2 ** zoom;
  return pixels * metresPerPixel * Math.sin(pitch * Math.PI / 180);
}
/** The latitude `LOOK.eyeHeightM` is measured at — the bench's street. */
const EYE_REFERENCE_LAT = 33;

/**
 * The zoom that stands `LOOK.eyeHeightM` off the road at `pitch`, on a stage
 * `stagePx` tall.
 *
 * A map camera aims by zoom, so its height is a function of the STAGE, the zoom
 * and the tilt: `cameraToCenterDistance` is `(stage / 2) / tan(fov / 2)` pixels,
 * the ground scale is `78271.5 · cos(lat) / 2^zoom` metres per pixel, and the eye
 * stands `distance · scale · cos(pitch)` above the aim. Solving that for the
 * zoom is this function — which is why the page passes its stage in and never a
 * height, and why a phone and a TV stand the same eye off the road.
 *
 * The latitude is the reference one: a street nearer the equator sits a little
 * higher (2.4 m at 0°, 2.0 at 33°, 1.55 in Paris, 1.0 in Oslo), never the 11 m
 * the fixed 20.2 gave. An unmeasurable stage falls back to the reference, and a
 * zoom this view cannot stand on is clamped rather than drawn at a level
 * MapLibre has no tiles for.
 */
export function eyeZoom(
  stagePx: number,
  pitch: number,
  eyeHeightM = LOOK.eyeHeightM,
): number {
  const stage =
    Number.isFinite(stagePx) && stagePx >= LOOK.minStagePx
      ? stagePx
      : LOOK.referenceStagePx;
  const height =
    Number.isFinite(eyeHeightM) && eyeHeightM > 0 ? eyeHeightM : LOOK.eyeHeightM;
  const distancePx =
    stage / 2 / Math.tan(((MAP_FIELD_OF_VIEW_DEG / 2) * Math.PI) / 180);
  const tilt = Math.max(0.01, Math.cos((clampLookPitch(pitch) * Math.PI) / 180));
  const scale0 = MERCATOR_MPP_Z0 * Math.cos((EYE_REFERENCE_LAT * Math.PI) / 180);
  return clamp(
    Math.log2((distancePx * scale0 * tilt) / height),
    LOOK.minZoom,
    LOOK.maxZoom,
  );
}

/** An offset from the road, wrapped onto -180..180 so both signs mean the short way. */
export function wrapLookYaw(degrees: number): number {
  if (!Number.isFinite(degrees)) {
    return 0;
  }
  return ((((degrees + 180) % 360) + 360) % 360) - 180;
}

/**
 * A gamepad's sticks, and how fast one looks.
 *
 * The left stick is the DRIVE (up and down are the pedals, left and right the
 * wheel) and the right stick is the free look, so the two are read by different
 * rules: a stick that has not left its centre is zero, not a direction, and a
 * stick held at the rim turns the view at a fixed rate rather than jumping it.
 */
export const GAMEPAD = {
  /** Deflection below this is a resting stick, not a press. */
  deadZone: 0.16,
  /** Degrees a second of turn at full right-stick deflection. */
  lookYawPerSec: 110,
  /** Degrees a second of tilt at full deflection, which is slower on purpose. */
  lookPitchPerSec: 70,
} as const;

/**
 * One axis of a stick, dead-zoned and rescaled to 0..1.
 *
 * The travel beyond the dead zone is stretched back over the whole range, so a
 * stick pushed a fifth of the way gives a fifth of a request rather than
 * nothing until a threshold and then everything. Anything unreadable is 0 — a
 * stick a browser does not report is not a press.
 */
export function stickAxis(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  const magnitude = Math.abs(value);
  if (magnitude <= GAMEPAD.deadZone) {
    return 0;
  }
  const travel = Math.min(1, (magnitude - GAMEPAD.deadZone) / (1 - GAMEPAD.deadZone));
  return Math.sign(value) * travel;
}

/**
 * One frame of a right-stick look, in degrees of yaw and pitch.
 *
 * Right on the stick turns right, and UP raises the view toward the horizon —
 * which is a RISING tilt in MapLibre's own scale, so the pitch delta is
 * negated, the same rule a mouse drag follows.
 */
export function lookStep(
  stickX: number | undefined,
  stickY: number | undefined,
  dtSec: number,
): { yaw: number; pitch: number } {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  return {
    yaw: stickAxis(stickX) * GAMEPAD.lookYawPerSec * dt,
    pitch: -stickAxis(stickY) * GAMEPAD.lookPitchPerSec * dt,
  };
}

/**
 * How fast a released right stick puts the view back down the road.
 *
 * A look is a glance, not a mode: the car's heading is the reference the whole
 * page is built on, so a camera left turned at a junction is how a driver ends
 * up steering by the wrong compass. Faster than the stick turns, because a
 * return is a correction rather than a movement.
 */
export const LOOK_RETURN = {
  yawPerSec: 260,
  pitchPerSec: 190,
  /** Close enough to the road to call it aimed (degrees). */
  settleDeg: 0.5,
} as const;

/**
 * One frame of a released look easing back to the road's own aim.
 *
 * Both axes move toward home at their own rate and never overshoot, and `done`
 * is the frame the caller may drop free look altogether: the camera is already
 * where the driving view would put it, so turning the mode off cannot jump.
 */
export function lookReturnStep(
  yaw: number,
  pitch: number,
  homePitch: number,
  dtSec: number,
): { yaw: number; pitch: number; done: boolean } {
  const dt = clamp(dtSec, 0, DRIVE.maxFrameSec);
  const home = clampLookPitch(homePitch);
  const toward = (value: number, target: number, rate: number): number => {
    const delta = target - value;
    const step = rate * dt;
    return Math.abs(delta) <= step ? target : value + Math.sign(delta) * step;
  };
  const nextYaw = wrapLookYaw(toward(wrapLookYaw(yaw), 0, LOOK_RETURN.yawPerSec));
  const nextPitch = toward(pitch, home, LOOK_RETURN.pitchPerSec);
  const done =
    Math.abs(nextYaw) <= LOOK_RETURN.settleDeg &&
    Math.abs(nextPitch - home) <= LOOK_RETURN.settleDeg;
  return { yaw: nextYaw, pitch: nextPitch, done };
}

/**
 * The map's bearing and tilt while the camera is being turned by hand.
 *
 * The CAR does not move — only the compass the camera faces — so a look over
 * the shoulder is the road's own bearing turned by the offset, and the tilt is
 * whatever the drag left it at.
 */
export function lookCamera(
  point: CityPoint,
  yaw: number,
  pitch: number,
): { bearing: number; pitch: number } {
  return {
    bearing: ((((point.bearing + wrapLookYaw(yaw)) % 360) + 360) % 360),
    pitch: clampLookPitch(pitch),
  };
}

/** One sentence for where the camera is aimed, for a HUD that has no compass. */
export function lookLine(yaw: number, pitch: number): string {
  const turn = Math.round(wrapLookYaw(yaw));
  const tilt = Math.round(clampLookPitch(pitch));
  const across =
    Math.abs(turn) < 5
      ? 'straight down the road'
      : `${Math.abs(turn)}° ${turn > 0 ? 'right' : 'left'} of the road`;
  // MapLibre's tilt is measured from straight down, so what a person reads is
  // 90 minus it: 0 is the ground under the car and 85 is the horizon.
  const down =
    tilt >= LOOK.maxPitch - 1
      ? 'on the horizon'
      : tilt <= 2
        ? 'straight down'
        : `${Math.round(90 - tilt)}° down`;
  return `Looking ${across}, ${down}`;
}
