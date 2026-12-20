import type { Feature, FeatureCollection, LineString, Point, Polygon } from 'geojson';
import type {
  ExpressionSpecification,
  FillExtrusionLayerSpecification,
  FilterSpecification,
  LayerSpecification,
  LightSpecification,
  SkySpecification,
} from 'maplibre-gl';

import type { StreetImage } from '../models/mapillary.model';
import { ALTITUDE, DRIVE, clamp, driveAt, flightAimPitch, haversineMetres } from './drive.util';

/**
 * The city view's geometry, kept pure so it can be pinned without WebGL.
 *
 * A Mapillary sequence IS a street: its pictures are a few metres apart along
 * one carriageway, so the points themselves are the route. Nothing here invents
 * a road — `routePoint` walks the same `driveAt` interpolation the pictures
 * use, and the basemap's own OpenStreetMap buildings are drawn around it. What
 * this file answers is where the camera is, which way it faces, and what line
 * to draw; the component owns the map.
 */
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

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Compass bearing from one point to another, 0–360 (0 = north). */
export function bearingBetween(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): number {
  const fromLatR = toRadians(fromLat);
  const toLatR = toRadians(toLat);
  const dLon = toRadians(toLon - fromLon);
  const east = Math.sin(dLon) * Math.cos(toLatR);
  const north =
    Math.cos(fromLatR) * Math.sin(toLatR) -
    Math.sin(fromLatR) * Math.cos(toLatR) * Math.cos(dLon);
  if (!Number.isFinite(east) || !Number.isFinite(north) || (!east && !north)) {
    return 0;
  }
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

function routeSegmentBearing(rows: StreetImage[], index: number): number | null {
  const from = rows[index];
  const to = rows[index + 1];
  if (!from || !to || (from.lat === to.lat && from.lon === to.lon)) {
    return null;
  }
  return bearingBetween(from.lat, from.lon, to.lat, to.lon);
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

/**
 * The car's own outline, as tested against building footprints and traffic.
 *
 * A 4.6 m car used to be sampled as a 1.9 m LINE across its centre — no length
 * at all — so the nose buried itself ~2.3 m into a wall before anything
 * "entered" a footprint, and a corner hit at an angle could slip between the
 * samples entirely (bench 2026-12-07: the chip appeared only when the car's
 * centre reached the wall, at 73 mph). The corners are pulled a little inside
 * the real bumpers, so brushing a kerb is still a brush rather than a crash.
 */
export const CAR_BODY = {
  halfLengthM: 2.15,
  halfWidthM: 0.85,
} as const;

/** Keep sample order stable so the sweep can pair each point with its previous position. */
export function carBodyPoints(
  lat: number,
  lon: number,
  bearing: number,
): { lat: number; lon: number }[] {
  const points: { lat: number; lon: number }[] = [{ lat, lon }];
  for (const along of [CAR_BODY.halfLengthM, -CAR_BODY.halfLengthM]) {
    const end = offsetPoint(lat, lon, along, bearing);
    for (const side of [-CAR_BODY.halfWidthM, 0, CAR_BODY.halfWidthM]) {
      points.push(offsetPoint(end.lat, end.lon, side, bearing + 90));
    }
  }
  for (const side of [-CAR_BODY.halfWidthM, CAR_BODY.halfWidthM]) {
    points.push(offsetPoint(lat, lon, side, bearing + 90));
  }
  return points;
}

/**
 * Where the car is on the sequence after `metres`, and which way the street
 * runs there. `offsetM` slides it across the carriageway (the page's steering)
 * at right angles to the road, the same way the picture view moves the road.
 */
export function routePoint(
  rows: StreetImage[],
  cumulative: number[],
  metres: number,
  offsetM = 0,
): CityPoint | null {
  if (!rows.length) {
    return null;
  }
  const at = driveAt(cumulative, metres);
  const current = rows[at.index];
  const next = rows[at.next] ?? current;
  const lat = current.lat + (next.lat - current.lat) * at.blend;
  const lon = current.lon + (next.lon - current.lon) * at.blend;

  // The heading comes from the segment being walked, so a corner turns the
  // camera instead of disappearing into an average of the whole street. A
  // panorama stacks several pictures on one spot, so a zero-length segment
  // falls back to the one behind it.
  let bearing =
    routeSegmentBearing(rows, at.index) ??
    routeSegmentBearing(rows, Math.max(0, at.index - 1)) ??
    0;
  const following = routeSegmentBearing(rows, at.index + 1);
  if (following !== null && at.blend > 0.65) {
    const progress = (at.blend - 0.65) / 0.35;
    bearing = turnBetween(bearing, following, progress);
  }

  const shifted = offsetM
    ? offsetPoint(lat, lon, Math.abs(offsetM), bearing + (offsetM > 0 ? 90 : -90))
    : { lat, lon };
  return { lat: shifted.lat, lon: shifted.lon, bearing };
}

/**
 * The sequence as one line, for the map to draw under the car. A drive needs
 * two distinct points, so a single-picture sequence (or one where every picture
 * sits on the same spot) answers null rather than a degenerate line.
 */
export function routeLine(rows: StreetImage[]): Feature<LineString> | null {
  const coordinates: [number, number][] = [];
  for (const row of rows) {
    if (!Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    const last = coordinates[coordinates.length - 1];
    if (last && last[0] === row.lon && last[1] === row.lat) {
      continue;
    }
    coordinates.push([row.lon, row.lat]);
  }
  if (coordinates.length < 2) {
    return null;
  }
  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates },
  };
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

/** The heading in words, because "312°" is not what a windscreen says. */
export function headingText(bearing: number): string {
  const safe = ((Number.isFinite(bearing) ? bearing : 0) % 360 + 360) % 360;
  return COMPASS[Math.round(safe / 45) % 8];
}

/** Interpolate a compass angle through its shortest turn. */
export function turnBetween(from: number, to: number, amount: number): number {
  const start = ((from % 360) + 360) % 360;
  const delta = (((to - start + 540) % 360) - 180);
  const progress = Math.min(1, Math.max(0, amount));
  return (start + delta * progress + 360) % 360;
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

/** Whether a longitude/latitude point is inside a polygon ring. */
function positionInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const current = ring[index];
    const before = ring[previous];
    if (!current || !before) {
      continue;
    }
    const [x, y] = current;
    const [lastX, lastY] = before;
    const crosses =
      (y > lat) !== (lastY > lat) &&
      lon < ((lastX - x) * (lat - y)) / (lastY - y) + x;
    if (crosses) {
      inside = !inside;
    }
  }
  return inside;
}

/** Polygon collision for rendered building features, including holes. */
export function positionInPolygon(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings.length || !positionInRing(lon, lat, rings[0])) {
    return false;
  }
  return !rings.slice(1).some((ring) => positionInRing(lon, lat, ring));
}

/**
 * Whether a step has taken the car INTO a footprint it was not already in.
 *
 * A car beside a wall necessarily overlaps it — the body samples either side of
 * the centre line sit inside the footprint — and asking "is any sample inside?"
 * then refuses EVERY step at EVERY angle, so a swiped car can never move again:
 * the throttle is held, the speed stays 0 and the only way out is a brake press
 * (bench 2026-11-30: 0 mph against a building for seven seconds of held
 * throttle and steering). What stops a drive is ENTERING something solid, so
 * the test is per sample and per step: inside now, outside where the car
 * already was. `before` empty means there is nothing to be already inside of.
 */
export function enteredFootprint(
  points: readonly { lat: number; lon: number }[],
  before: readonly { lat: number; lon: number }[],
  inside: (point: { lat: number; lon: number }) => boolean,
): boolean {
  return points.some((point, index) => {
    if (!inside(point)) {
      return false;
    }
    const was = before[index];
    return !was || !inside(was);
  });
}

export function positionInGeometry(
  lon: number,
  lat: number,
  geometry: { type: string; coordinates?: unknown },
): boolean {
  if (geometry.coordinates === undefined) {
    return false;
  }
  if (geometry.type === 'Polygon') {
    return positionInPolygon(lon, lat, geometry.coordinates as number[][][]);
  }
  if (geometry.type === 'MultiPolygon') {
    return (geometry.coordinates as number[][][][]).some((polygon) =>
      positionInPolygon(lon, lat, polygon),
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// Roaming where Mapillary has not been: OpenStreetMap's own roads
// ---------------------------------------------------------------------------

/**
 * A roam is the nearest OSM road from Overpass, or — when that public service
 * does not answer — a straight line from the point typed. Both are stated as
 * what they are on the page; neither pretends to be Mapillary imagery.
 */
export const FREE_ROAM = {
  /**
   * Ways are fetched from a wider ring than the road has to be, because
   * Overpass returns a way WHOLE: a ring just wider than the road itself stops
   * at the first junction, so a downtown roam was one block long however well
   * the ways could be stitched (bench 2026-11-24: 177 m at a Phoenix corner).
   */
  radiusM: 400,
  /** A road further than this from the point is NAMED as being that far. */
  nearM: 120,
  /**
   * A none-off ring reaches ~400 m; a press asks for another ring from where
   * the drive has got to until it has this much road, so an avenue is a drive
   * rather than a block. Each further ring is another request to a public
   * service, which is why the aim is modest and the count capped.
   */
  targetM: 1200,
  /** Rings one press may fetch. Overpass asks that a client not hammer it. */
  maxRings: 3,
  /** A press within this long reuses the road it found (see `roamCacheKey`). */
  cacheMs: 60_000,
  /**
   * How long one Overpass ring may take before the press gives up on it.
   *
   * The public service sometimes accepts a connection and then never answers:
   * with no deadline the Roam button stayed disabled for as long as the request
   * hung (bench 2026-11-24 — 120 s at a corner, and no sentence, so the press
   * read as dead). Overpass's own query asks for a 10 s answer.
   *
   * TWENTY seconds, raised from fifteen on 2026-11-30: the mirror that answers
   * at all takes 12.3-14.6 s for this page's full query (ways, street props and
   * places in four reads), so a shorter deadline cut it off before its answer —
   * every press then read `did not answer` while the service was serving it.
   */
  timeoutMs: 20_000,
  /**
   * How long to wait before asking a service that answered "at capacity" once
   * more. Overpass publishes that answer as a 502 with its own body and asks
   * clients to back off; a second attempt a moment later is the same request, so
   * the retry waits long enough to be a different moment and not long enough to
   * make a press feel broken.
   */
  busyRetryMs: 6_000,
  /**
   * How long a MIRROR may take: the same twenty seconds the primary gets.
   *
   * It was 9 s while the hosts were asked IN TURN, where a short mirror
   * deadline kept a dead endpoint from adding to the press. They are asked in
   * PARALLEL now, so the press costs the longest deadline rather than the sum —
   * and a mirror that needs 12-15 s (maps.mail.ru, measured 2026-11-30) was
   * being killed at 9 s, which is why a press read "did not answer" beside a
   * host that was answering.
   */
  mirrorTimeoutMs: 20_000,
  /**
   * How many streets one box keeps, so a corner still drives when the map
   * service is down. One per block, newest first.
   */
  savedMax: 6,
  /**
   * How long a stored street is REUSED instead of re-read.
   *
   * A roam is a query to a public service, and a real one costs 60-140 s
   * (bench 2026-11-24), so a press at a corner this box has already read drove
   * it again from scratch every time — and a Playwright context, which starts
   * with empty localStorage, paid that on every test. What OpenStreetMap said
   * about a block does not change between two visits, so a stored street is
   * used as the route until it ages out; "Read this street again" is the press
   * that asks anyway. A week is long enough to make a corner a shortcut and
   * short enough that a rebuilt junction is not wrong for a season.
   */
  savedTtlMs: 7 * 24 * 60 * 60 * 1000,
  /**
   * A stored street older than this is re-read in the BACKGROUND while it
   * drives, so a press stays instant and the map is still asked once a day —
   * a rebuilt junction should not wait a week to be noticed, and a person on a
   * sofa should not wait 60-140 s for it either.
   */
  refreshAfterMs: 24 * 60 * 60 * 1000,
  /**
   * A press that found nothing asks again BY ITSELF after this long, because a
   * service that is at capacity drains in minutes and nobody is watching the
   * button. Each further attempt waits a multiple of it, and the count is
   * capped so a dead service is not hammered.
   */
  autoRetryMs: 45_000,
  /** Attempts one press may come back on its own. */
  autoRetryAttempts: 2,
  /** A continuation turning more than this is not the road carrying on. */
  maxTurnDeg: 100,
  maxMetres: 3000,
  /**
   * A stretch worth driving. A dual carriageway is split into a way per block,
   * so the nearest way at an intersection is often a 40 m stub — the nearest
   * road that is at least this long wins instead, and a short stub is used only
   * when nothing nearby is longer.
   */
  minArmM: 250,
  /** Two ways are one road when their nodes are this close together. */
  joinM: 8,
  /** Ways one roam may stitch; a block a way on a long avenue is still a walk. */
  maxWays: 12,
  /** What a continuation costs when it belongs to a DIFFERENT road. */
  otherNamePenalty: 45,
  /** The straight-line stand-in: far enough to see a neighbourhood. */
  straightMetres: 1500,
  stepM: 12,
} as const;

export const FACADE_PATTERN_ID = 'drive-building-facade';
/**
 * A second wall pattern, on the other half of the basemap's buildings.
 *
 * MapLibre's extrusion pattern is a LAYER paint property, not a feature one,
 * so one street wearing one image reads as one building repeated. Half the
 * footprints (by height parity) go to a clone layer with this warmer stone.
 */
export const FACADE_PATTERN_B_ID = 'drive-building-facade-b';
/** The clone layer that carries `FACADE_PATTERN_B_ID`. */
export const FACADE_VARIETY_LAYER_ID = 'drive-building-facade-b';

/**
 * The wall materials the page can dress the basemap's buildings in.
 *
 * A tone is a whole district's masonry, not one building's: the two facade
 * layers take the SAME tone in two shades, so a street stays varied after the
 * player has picked a material.
 */
export type FacadeTone = 'mixed' | 'concrete' | 'sandstone' | 'brick' | 'glass';

export const FACADE_TONES: readonly { key: FacadeTone; label: string }[] = [
  { key: 'mixed', label: '🏙 Mixed' },
  { key: 'concrete', label: '🪨 Concrete' },
  { key: 'sandstone', label: '🏜 Sandstone' },
  { key: 'brick', label: '🧱 Brick' },
  { key: 'glass', label: '🪟 Glass' },
];
export const STREET_SIGN_IMAGE_ID = 'drive-street-sign';
export const STREET_FURNITURE_SOURCE = 'drive-street-furniture';
/** The street trees' own canopy source: a sprite cannot show height. */
export const STREET_TREE_SOURCE = 'drive-street-trees';
/** The plate a place's name is written on, fitted to the words. */
export const SHOP_SIGN_IMAGE_ID = 'drive-shop-sign';

/**
 * What the OpenStreetMap read can put beside the road.
 *
 * Junction controls are what a driver reads; lamps, trees, benches and bus
 * stops are what makes a street a street rather than a set of footprints.
 */
export type StreetFurnitureKind =
  | 'traffic_signals'
  | 'stop'
  | 'give_way'
  | 'crossing'
  | 'street_lamp'
  | 'tree'
  | 'bench'
  | 'bus_stop'
  | 'fire_hydrant'
  | 'waste_basket'
  | 'post_box';

/** The controls a driver reads, and the only ones worth a text label. */
export const TRAFFIC_KINDS: StreetFurnitureKind[] = [
  'traffic_signals',
  'stop',
  'give_way',
  'crossing',
];

/** Every prop the page draws a sprite for. */
export const STREET_FURNITURE_KINDS: StreetFurnitureKind[] = [
  ...TRAFFIC_KINDS,
  'street_lamp',
  'tree',
  'bench',
  'bus_stop',
  'fire_hydrant',
  'waste_basket',
  'post_box',
];

/** What each prop is called on the map and in a label. */
export const FURNITURE_LABEL: Record<StreetFurnitureKind, string> = {
  traffic_signals: 'Traffic signal',
  stop: 'Stop',
  give_way: 'Yield',
  crossing: 'Crossing',
  street_lamp: 'Street lamp',
  tree: 'Tree',
  bench: 'Bench',
  bus_stop: 'Bus stop',
  fire_hydrant: 'Fire hydrant',
  waste_basket: 'Waste basket',
  post_box: 'Post box',
};

export interface StreetFurniture {
  id: string;
  lat: number;
  lon: number;
  kind: StreetFurnitureKind;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Ways a car can drive; a footway within 120 m must not win the pick. */
const DRIVABLE = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'service',
  'road',
]);

export interface RoamPoint {
  lat: number;
  lon: number;
}

/** One street of a roam, and where along the drive it starts. */
export interface RoamSegment {
  fromM: number;
  name: string | null;
  highway: string | null;
}

export interface RoamRoad {
  name: string | null;
  highway: string | null;
  /** In drive order, starting at the node nearest the point asked about. */
  points: RoamPoint[];
  distanceM: number;
  /** One entry per street the drive runs along, in drive order. */
  segments: RoamSegment[];
  /** How far the road's first point is from the point that was asked about. */
  startDistanceM: number;
  /** Junction controls around the road, read from the same Overpass answers. */
  furniture?: StreetFurniture[];
  /** The places tagged along the road, for their badges and their logos. */
  pois?: Poi[];
  /** The parks, gardens and verges around the road, with their trees. */
  green?: GreenArea[];
  /** The surface-street junctions along the drive, with the street that crosses. */
  intersections?: RoadIntersection[];
  /** The freeway exits the drive passes, in drive order. */
  exits?: FreewayExit[];
}

/**
 * The places a drive can recognise, as one alternation for the Overpass read.
 *
 * One list, so the query, `poiKind` and the emblems cannot disagree about what
 * a hospital is. It is deliberately closed: an amenity the page has no glyph
 * for is not a place worth a badge.
 */
const POI_AMENITIES =
  'hospital|clinic|doctors|pharmacy|school|kindergarten|university|college|' +
  'place_of_worship|fire_station|police|library|hotel|hostel|motel|fuel|' +
  'charging_station|restaurant|cafe|fast_food|bank|supermarket|convenience|' +
  'marketplace|parking|post_office|cinema|theatre';

/** The Overpass query for the roads around a point, as a URL's `data` value. */
/**
 * The public Overpass endpoints a roam may ask, primary first.
 *
 * One instance serves the whole world and answers `All query workers are busy`
 * with a 502 for minutes at a time, so a press that gave up on the first host
 * read a capacity refusal as "OpenStreetMap has no road here" (bench
 * 2026-11-24, and again on 2026-11-30 when every roam that day was 502). The
 * mirrors are separate services: one refusing to queue says nothing about the
 * next, so the press asks them in order and stops at the first that ANSWERS.
 */
export const OVERPASS_HOSTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  // The mirror that was really answering when the two above were not: bench
  // 2026-11-30, primary `502 at capacity` in 0.5 s, kumi and private.coffee
  // timing out after 25 s each, and this one answering the SAME query with 456
  // ways at a downtown Phoenix corner in 1.7 s. It is a full-planet Overpass,
  // which is the only kind worth asking (overpass.osm.ch answers 200 with an
  // EMPTY set outside Switzerland).
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
] as const;

/**
 * The hosts that read the query from a FORM BODY and answer nothing to a GET.
 *
 * maps.mail.ru is a full-planet Overpass behind a front end that only forwards
 * a POST: the same query in the URL's `data` parameter answers `504` in about a
 * second, while `data=<query>` posted as a form body answers the whole set
 * (bench 2026-11-30 — 236 KB, 456 ways at a downtown Phoenix corner). A host
 * is asked the way it listens, and `overpassRequest` is the one place that
 * knows which is which.
 */
export const OVERPASS_POST_HOSTS: readonly string[] = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

/** One host's URL for this query, unchanged query and all. */
export function overpassUrlAt(host: string, lat: number, lon: number): string {
  return `${host}?data=${encodeURIComponent(overpassQuery(lat, lon))}`;
}

/**
 * Every way one host is asked, in order — a URL first, a form body second.
 *
 * The query itself is identical either way (it is the same `data` value), so a
 * mirror cannot answer about a different ring than the primary. The URL form is
 * tried FIRST because it is what an Overpass endpoint documents, and a form
 * body is the fallback for a mirror whose front end has only forwarded POST
 * (bench 2026-11-30); the reverse was true on 2026-12-06, when mail.ru answered
 * the fixed query by GET three times out of three and 504'd one POST in three,
 * so the order is a coin flip and both forms are worth one try.
 */
export function overpassAttempts(
  host: string,
  lat: number,
  lon: number,
): Array<{ url: string; init?: RequestInit }> {
  const get = { url: overpassUrlAt(host, lat, lon) };
  if (!OVERPASS_POST_HOSTS.includes(host)) {
    return [get];
  }
  return [
    get,
    {
      url: host,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(overpassQuery(lat, lon))}`,
      },
    },
  ];
}

/** The first way to ask a host, for a caller that asks once. */
export function overpassRequest(
  host: string,
  lat: number,
  lon: number,
): { url: string; init?: RequestInit } {
  return overpassAttempts(host, lat, lon)[0];
}

export function overpassQuery(lat: number, lon: number): string {
  return (
    `[out:json][timeout:10];` +
    `way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[highway];` +
    `out tags geom;` +
    // The greens, as their OWN set so a second `out` cannot strip the ways'
    // geometry above. `leisure` and `landuse` are two vocabularies for the same
    // ground, and a park in one is a meadow in the other.
    `(way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[leisure~"^(park|garden|playground|village_green|nature_reserve)$"];` +
    `way(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[landuse~"^(grass|meadow|village_green|recreation_ground|forest)$"];` +
    `)->.green;` +
    `.green out tags geom;` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[highway~"^(traffic_signals|stop|give_way|crossing|street_lamp|bus_stop)$"];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[natural=tree];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[amenity~"^(bench|waste_basket|post_box)$"];` +
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})[emergency=fire_hydrant];` +
    // The freeway's own signage: an exit is a junction node with a number, and
    // it is what an overhead guide sign can honestly be built from.
    `node(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[highway=motorway_junction];` +
    `out body;` +
    // A named read of the PLACES around the road, kept in its own set so its
    // `center` output cannot strip the ways' geometry above.
    `nwr(around:${FREE_ROAM.radiusM},${lat.toFixed(6)},${lon.toFixed(6)})` +
    `[amenity~"^(${POI_AMENITIES})$"]->.pois;` +
    // Centre for the points and relations, OUTLINE for the ways: a hospital's
    // footprint is what a wall can be painted on. `out` is a STATEMENT of its
    // own, so a type-filtered print needs its own `;` — `way.pois;out …`. The
    // `node.pois out …` form is not Overpass QL at all and answers a 400
    // (`parse error: ';' expected - 'out' found`), which rejected EVERY roam
    // on 2026-12-06 while the shell's own reads worked from the cached path.
    `.pois out tags center;` +
    `way.pois;out tags geom;`
  );
}

/**
 * Which prop a node is, or null for a node that is none of them.
 *
 * One rule for every read, so the parser and the glyphs cannot disagree about
 * what a lamp is.
 */
export function furnitureKind(
  tags: Record<string, string> | undefined,
): StreetFurnitureKind | null {
  if (!tags) {
    return null;
  }
  const highway = (tags['highway'] ?? '').trim().toLowerCase();
  if (
    highway === 'traffic_signals' ||
    highway === 'stop' ||
    highway === 'give_way' ||
    highway === 'crossing' ||
    highway === 'street_lamp' ||
    highway === 'bus_stop'
  ) {
    return highway;
  }
  if ((tags['natural'] ?? '').trim().toLowerCase() === 'tree') {
    return 'tree';
  }
  const amenity = (tags['amenity'] ?? '').trim().toLowerCase();
  if (amenity === 'bench' || amenity === 'waste_basket' || amenity === 'post_box') {
    return amenity;
  }
  if ((tags['emergency'] ?? '').trim().toLowerCase() === 'fire_hydrant') {
    return 'fire_hydrant';
  }
  return null;
}

/**
 * A street tree's canopy height, in metres.
 *
 * OSM's `height` tag is on the node but `furnitureKind` only keeps the KIND, so
 * the number a canopy is drawn at comes from the tree's own id: deterministic
 * (the same tree is the same size on every reload) and between 5.5 and 8.5 m,
 * which is the range a street tree actually stands at. Nothing is invented
 * about the PLACE — the point is OpenStreetMap's own node.
 */
export function treeCanopyHeight(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const unit = (hash >>> 0) / 4294967295;
  return 5.5 + unit * 3;
}

/** A canopy's radius: a street tree's crown, not a park tree's. */
export const TREE_CANOPY_RADIUS_M = 1.9;
/** Where a canopy starts above the pavement — the trunk's clear height. */
export const TREE_TRUNK_M = 2.2;

/**
 * The tagged street trees as canopies a 3D view can stand up.
 *
 * `natural=tree` is already in the prop set (a sprite at street level), but a
 * sprite is a picture of a tree: it has no height, so a row of them reads as
 * stickers on the pavement. This is the same nodes as octagonal extrusions — no
 * new query, no invented position, one polygon per tree.
 */
export function treeCanopyCollection(
  furniture: readonly StreetFurniture[],
): FeatureCollection<Polygon> {
  const metresPerDegree = 111_320;
  const features = furniture
    .filter((item) => item.kind === 'tree')
    .map((item): Feature<Polygon> => {
      // Longitude shrinks with latitude; a canopy must not be an ellipse.
      const scale = Math.max(0.2, Math.cos((item.lat * Math.PI) / 180));
      const dLat = (TREE_CANOPY_RADIUS_M / metresPerDegree) * 1;
      const dLon = TREE_CANOPY_RADIUS_M / metresPerDegree / scale;
      const ring: [number, number][] = [];
      for (let step = 0; step < 8; step += 1) {
        const angle = (step / 8) * Math.PI * 2;
        ring.push([
          item.lon + Math.cos(angle) * dLon,
          item.lat + Math.sin(angle) * dLat,
        ]);
      }
      // GeoJSON rings close on their first point.
      ring.push(ring[0]);
      const height = treeCanopyHeight(item.id);
      return {
        type: 'Feature',
        properties: {
          id: item.id,
          kind: 'tree',
          height,
          base: TREE_TRUNK_M,
          // Two greens, chosen by the same hash: a row of identical crowns is
          // the tell of a generated forest.
          color: height > 7 ? '#2f6b39' : '#3a7a3f',
        },
        geometry: { type: 'Polygon', coordinates: [ring] },
      };
    });
  return { type: 'FeatureCollection', features };
}

/**
 * The free-for-all arena's own scenery: hay bales, barrels, cones and the odd
 * floodlight pylon down both kerbs of the room's route.
 *
 * This is PAGE-GENERATED game furniture, not OpenStreetMap data, and the page
 * says so: nothing here claims a surveyed position. What it does promise is
 * that it is not in the road — every prop's centre sits `ARENA.offsetM` off the
 * centre line, so even a 2.4 m bale's inner edge clears a carriageway — and
 * that it is deterministic, because the kind and colour come from the station's
 * own index, so the same route draws the same props on every reload.
 *
 * Kept pure so the placement can be pinned without WebGL, like every other
 * collection in this file.
 */
export const ARENA = {
  /** One station of props every 32 m, down both kerbs. */
  spacingM: 32,
  /** How far off the centre line a prop's own centre sits. */
  offsetM: 7.5,
  /** A route that circles the county must not become a forest of props. */
  maxProps: 140,
  /** How close a paintball's FLIGHT must pass a prop to knock it over. */
  paintKnockM: 1.8,
  /** How close a landing puddle has to be to a prop to knock it over. */
  paintDropM: 2.4,
  /** A knocked prop is drawn this much shorter — an extrusion cannot tilt. */
  fallenHeight: 0.3,
  /** …and this much wider, the way a toppled bale spreads across the kerb. */
  fallenSpread: 1.35,
} as const;

interface ArenaKind {
  kind: string;
  /** Along the road, across it, then how tall, in metres. */
  lengthM: number;
  widthM: number;
  heightM: number;
  colors: readonly string[];
  /** A pylon is bolted down; a bale, a barrel and a cone can be knocked over. */
  knockable: boolean;
}

/**
 * Five shapes, cycling so a drive passes a mix rather than a wall of bales.
 *
 * A pylon is one station in five and stands nine metres, which is what makes a
 * street read as a course rather than a farm: bales and barrels line it, and
 * every so often a floodlight marks a section.
 */
const ARENA_KINDS: readonly ArenaKind[] = [
  { kind: 'bale', lengthM: 2.4, widthM: 1.2, heightM: 1.25, colors: ['#c99b4a', '#b98a3c'], knockable: true },
  { kind: 'barrel', lengthM: 0.95, widthM: 0.95, heightM: 1.1, colors: ['#c2410c', '#1d4ed8'], knockable: true },
  { kind: 'cone', lengthM: 0.5, widthM: 0.5, heightM: 0.72, colors: ['#ea580c', '#f97316'], knockable: true },
  { kind: 'bale', lengthM: 2.4, widthM: 1.2, heightM: 1.25, colors: ['#b98a3c', '#c99b4a'], knockable: true },
  { kind: 'pylon', lengthM: 0.8, widthM: 0.8, heightM: 9, colors: ['#334155', '#3f4c5f'], knockable: false },
];

/**
 * A prop's footprint, lying ALONG the road rather than axis-aligned.
 *
 * A bale dropped in map coordinates would sit corner-on to a street running
 * north-east; this walks out half its length along the bearing and half its
 * width across it, so the shape follows the kerb it is on.
 */
function arenaFootprint(
  lat: number,
  lon: number,
  headingDeg: number,
  lengthM: number,
  widthM: number,
): Polygon {
  const across = headingDeg + 90;
  const ring: [number, number][] = [];
  for (const [along, side] of [
    [lengthM / 2, widthM / 2],
    [lengthM / 2, -widthM / 2],
    [-lengthM / 2, -widthM / 2],
    [-lengthM / 2, widthM / 2],
  ] as const) {
    const middle = offsetPoint(lat, lon, along, headingDeg);
    const corner = offsetPoint(middle.lat, middle.lon, side, across);
    ring.push([corner.lon, corner.lat]);
  }
  ring.push(ring[0]);
  return { type: 'Polygon', coordinates: [ring] };
}

/**
 * The arena props for one room route, both kerbs, capped.
 *
 * A route shorter than two points has no kerb to line, and an unplaceable point
 * is skipped rather than guessed at. The props are placed by distance along the
 * polyline, not by picture, so a route whose points are unevenly spaced still
 * gets an even line.
 */
export function arenaSceneryCollection(
  route: readonly { lat: number; lon: number }[],
  fallenIds: ReadonlySet<string> = new Set<string>(),
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  if (route.length < 2) {
    return { type: 'FeatureCollection', features };
  }
  let walked = 0;
  let nextAt = ARENA.spacingM;
  let station = 0;
  for (let index = 0; index < route.length - 1 && features.length < ARENA.maxProps; index += 1) {
    const from = route[index];
    const to = route[index + 1];
    if (!from || !to) {
      continue;
    }
    if (![from.lat, from.lon, to.lat, to.lon].every((value) => Number.isFinite(value))) {
      continue;
    }
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 1)) {
      continue;
    }
    const bearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    while (nextAt <= walked + span && features.length < ARENA.maxProps) {
      const centre = offsetPoint(from.lat, from.lon, nextAt - walked, bearing);
      station += 1;
      for (const side of [-1, 1] as const) {
        if (features.length >= ARENA.maxProps) {
          break;
        }
        const shape = ARENA_KINDS[(station + (side > 0 ? 2 : 0)) % ARENA_KINDS.length];
        const spot = offsetPoint(centre.lat, centre.lon, side * ARENA.offsetM, bearing + 90);
        const id = `arena-${station}-${side > 0 ? 'e' : 'w'}`;
        // A fill-extrusion cannot TILT, so a knocked prop is drawn as what a
        // fallen one looks like from above: flattened and spread, still on its
        // own piece of kerb. The id is the identity, so the same id coming back
        // in `fallenIds` is the same prop still lying there.
        const fallen = shape.knockable && fallenIds.has(id);
        features.push({
          type: 'Feature',
          properties: {
            id,
            kind: shape.kind,
            height: fallen ? shape.heightM * ARENA.fallenHeight : shape.heightM,
            base: 0,
            knockable: shape.knockable ? 1 : 0,
            fallen: fallen ? 1 : 0,
            color: shape.colors[station % shape.colors.length],
          },
          geometry: arenaFootprint(
            spot.lat,
            spot.lon,
            bearing,
            shape.lengthM,
            fallen ? shape.widthM * ARENA.fallenSpread : shape.widthM,
          ),
        });
      }
      nextAt += ARENA.spacingM;
    }
    walked += span;
  }
  return { type: 'FeatureCollection', features };
}

/**
 * The road's surface, as paint: black asphalt, pale concrete for a freeway.
 *
 * A drive is a street seen from a car, so the two things a person reads first
 * are what the carriageway is made of and where the pavement starts. Neither is
 * a map query: OpenStreetMap says a way IS a `motorway` or a `residential`
 * street, and the surface is the convention that class carries (the basemap
 * paints every one of them the same grey, which reads as neither). `roadKindOf`
 * is the whole rule, and `roadSurfaceColorExpression` is the SAME rule as a
 * MapLibre expression, so one mixed layer (`road_trunk_primary` carries trunk
 * and primary ways together) is still painted per feature.
 *
 * `image` is the grain tile that kind is textured with: an opaque 32x32 noise
 * of the kind's own colour, because `line-pattern` REPLACES a line's colour
 * rather than tinting it. A casing keeps a colour and takes no pattern.
 */
export type RoadKind = 'asphalt' | 'concrete' | 'rail';

export const ROAD_SURFACE = {
  asphalt: { color: '#26282b', casing: '#141517', image: 'drive-road-grain-asphalt' },
  concrete: { color: '#d8d5cd', casing: '#b3b0a7', image: 'drive-road-grain-concrete' },
  rail: { color: '#8b8d90', casing: '#6f7174', image: null },
} as const;

/** Motorways and trunk roads are poured concrete; every other way is asphalt. */
const CONCRETE_CLASSES = ['motorway', 'motorway_link', 'trunk', 'trunk_link'] as const;
const RAIL_CLASSES = ['rail', 'transit', 'tram', 'light_rail', 'subway'] as const;

export function roadKindOf(roadClass: unknown): RoadKind {
  const value = typeof roadClass === 'string' ? roadClass : '';
  if ((CONCRETE_CLASSES as readonly string[]).includes(value)) {
    return 'concrete';
  }
  if ((RAIL_CLASSES as readonly string[]).includes(value)) {
    return 'rail';
  }
  return 'asphalt';
}

/** The same rule as a data-driven colour, for a layer carrying several classes. */
export function roadSurfaceColorExpression(casing = false): ExpressionSpecification {
  return [
    'match',
    ['get', 'class'],
    [...CONCRETE_CLASSES],
    casing ? ROAD_SURFACE.concrete.casing : ROAD_SURFACE.concrete.color,
    [...RAIL_CLASSES],
    casing ? ROAD_SURFACE.rail.casing : ROAD_SURFACE.rail.color,
    casing ? ROAD_SURFACE.asphalt.casing : ROAD_SURFACE.asphalt.color,
  ] as unknown as ExpressionSpecification;
}

/**
 * A tile of the surface itself: aggregate in a carriageway, not a pattern on it.
 *
 * Deterministic on purpose (a linear-congruential hash, never `Math.random`) so
 * the same street has the same grain on every reload, and opaque so a line
 * painted with it is a road rather than a translucent wash.
 */
export function roadGrainImage(kind: 'asphalt' | 'concrete', hour: TimeOfDay = 'day'): RgbaImage {
  const concrete = kind === 'concrete';
  const size = 128;
  const data = new Uint8ClampedArray(size * size * 4);
  const tint = hour === 'night' ? [0.42, 0.5, 0.66] : hour === 'dusk' ? [1, 0.84, 0.73] : [1, 1, 1];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const grit = groundHash(352, x, y);
      const patch = groundNoise(x, y, 5, 23, size);
      const aggregate = groundNoise(x, y, 29, 91, size);
      const chips = grit > 0.96 ? 22 : grit < 0.04 ? -14 : 0;
      const wear = (patch - 0.5) * 13 + (aggregate - 0.5) * 11 + (grit - 0.5) * 19 + chips;
      const value = concrete ? 176 + wear * 0.7 : 61 + wear;
      const at = (y * size + x) * 4;
      data[at] = value * tint[0];
      data[at + 1] = (value + (concrete ? -3 : 2)) * tint[1];
      data[at + 2] = (value + (concrete ? -8 : 5)) * tint[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

// ---------------------------------------------------------------------------
// Ground cover: a meadow's blades, and water that moves like water
// ---------------------------------------------------------------------------

/**
 * A tile of the ground itself, for the two surfaces a drive passes most.
 *
 * Both are PROCEDURAL for the same reason the road's grain is: the basemap
 * paints a park as one flat green and a river as one flat blue, which at street
 * level reads as a DIAGRAM of a park. A texture is the whole difference, and a
 * texture generated here needs no download and cannot 404.
 *
 * `grass` is OPAQUE — it is the meadow, so it replaces a park's own colour.
 * `tufts` is TRANSPARENT — it is blades laid over a green the page still tints
 * per kind (see `GREEN_COLOR`), because `fill-pattern` REPLACES a fill's colour
 * and a park, a garden and a verge are not the same green.
 *
 * Water is eight PHASES of one ripple field, because a still image is a puddle:
 * the page cycles the ids (see `WATER_PATTERN_MS`). Every wave number is an
 * integer, so each phase tiles across its own edge with no seam.
 */
export const GROUND_TEXTURE = {
  grass: 'drive-grass-field',
  tufts: 'drive-grass-tufts',
  sand: 'drive-sand-field',
  scrub: 'drive-scrub-field',
  water: [
    'drive-water-0',
    'drive-water-1',
    'drive-water-2',
    'drive-water-3',
    'drive-water-4',
    'drive-water-5',
    'drive-water-6',
    'drive-water-7',
  ] as const,
} as const;

/**
 * How long one ripple phase is held: water, not a stroboscope.
 *
 * Eight frames and a shorter hold, because four frames at a quarter of a wave
 * each was a jump cut: a ripple has to move by a fraction of its own length
 * between frames for the eye to read it as travelling, and the heaviest train
 * here moves one eighth of a wave per frame. The whole field cycles in about
 * three seconds.
 */
export const WATER_PATTERN_MS = 380;

/**
 * The shoreline: where the water meets the bank.
 *
 * A fill pattern stops dead at the polygon edge, which is what a lake looks
 * like in a diagram and never in a photograph — a bank is the one place water
 * is always brightest, because the ripple breaks against it and the shallow
 * ground shows through. Three `line` layers on the water source-layer draw the
 * SAME outline the fill is clipped to: a wide, soft wash, a breaker band that
 * only shows at the top of the breath, and the narrow foam line. They are
 * named here because the page and `applyTimeOfDay` both have to find them, and
 * the palette is per hour like every other ground tile.
 *
 * The widths are a SCREEN distance, like every fill pattern in this style, so
 * they are interposed by zoom rather than by metre: a bank seen across a lake
 * has to be a few pixels wide or it is not there at all. `shoreLineLayers`
 * builds the pair, which is also what lets the paint be pinned without WebGL.
 */
export const SHORE = {
  washLayer: 'drive-shore-wash',
  breakerLayer: 'drive-shore-breaker',
  foamLayer: 'drive-shore-foam',
  source: 'openmaptiles',
  sourceLayer: 'water',
  washDay: '#c7e4ec',
  washNight: '#203d4b',
  breakerDay: '#d8ecf2',
  breakerNight: '#557a8c',
  foamDay: '#eef7f8',
  foamNight: '#6d93a4',
} as const;

/**
 * Where the ripple is in its cycle, 0..1, wrapping at any phase.
 *
 * One breath per eight-phase cycle: the shoreline is the water's own edge, so
 * it has to move with the swell instead of being a border drawn once.
 */
function shoreBeat(phase: number): number {
  const count = GROUND_TEXTURE.water.length;
  const wrapped = ((phase % count) + count) % count;
  return 0.5 + 0.5 * Math.sin((wrapped / count) * Math.PI * 2);
}

/**
 * How hard the foam is breaking on a given phase, 0..1.
 *
 * The peak is deliberately high enough to read across a lake: a 2 px line at
 * 40 % over dark water disappears at a hundred metres, which is exactly where
 * a shoreline is most often seen. Night is quieter as well as darker — foam on
 * a night canal is grey, and a bright rim would read as a lit kerb.
 */
export function shoreFoamOpacity(phase: number, night = false): number {
  const beat = shoreBeat(phase);
  return night ? 0.24 + beat * 0.16 : 0.34 + beat * 0.22;
}

/**
 * How much of the wash is showing on a given phase, 0..1.
 *
 * The counter-beat to the foam: as a crest breaks, the pale band behind it
 * recedes, so the shoreline is one moving edge rather than two fixed lines.
 * That is also what keeps the widened bank from reading as a painted outline.
 */
export function shoreWashOpacity(phase: number, night = false): number {
  const beat = shoreBeat(phase);
  return night ? 0.19 - beat * 0.07 : 0.27 - beat * 0.09;
}

/**
 * How much of a SECOND breaker is showing, 0..1.
 *
 * A breaking wave is an EVENT, not a steady rim: this is zero for most of the
 * cycle and only rises over the top quarter of the breath, so the bank gets a
 * second, softer band on the phases where the foam is at its peak. One more
 * line at a different width is enough — the shape a wave leaves on a bank is a
 * band behind the band, not a second kind of foam.
 */
export function shoreBreakerStrength(phase: number): number {
  return Math.max(0, shoreBeat(phase) - 0.75) / 0.25;
}

/** How much of the breaker is showing: strength by day, quieter at night. */
export function shoreBreakerOpacity(phase: number, night = false): number {
  return shoreBreakerStrength(phase) * (night ? 0.12 : 0.18);
}

/**
 * The breaker's line width for a phase, as the zoom expression the map wants.
 *
 * A breaking wave SPREADS as it brightens, so this is the same three zoom
 * stops stretched by up to 30 % at the peak. It stays an expression rather
 * than a number, so the bank still widens with zoom; `startWater` swaps it
 * with the phase the same way it swaps the opacity.
 */
export function shoreBreakerWidth(phase: number): ExpressionSpecification {
  const stretch = 1 + 0.3 * shoreBreakerStrength(phase);
  const stop = (width: number): number => Math.round(width * stretch * 10) / 10;
  return ['interpolate', ['linear'], ['zoom'], 13, stop(4.5), 16, stop(3.5), 19, stop(6)];
}

/**
 * The three layers that draw a bank, for one hour and one ripple phase.
 *
 * Pure, so the paint can be pinned without a map: the foam is the narrow line,
 * the wash the wide blurred one under it, and both are on the `water`
 * source-layer so they follow the same rings the fill is clipped to. A line
 * layer on polygon geometry strokes EVERY ring — MapLibre's line bucket loops
 * over the feature's rings — so a lake's islands get the same foam as the bank
 * around them: an island is an interior ring (a hole) when the tile keeps it
 * that way, and otherwise the outer ring of the water wrapped around it. That
 * is why this needs no second set of geometry, and why none of the three may
 * carry a `filter`.
 */
export function shoreLineLayers(night: boolean, phase: number): LayerSpecification[] {
  return [
    {
      id: SHORE.washLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.washNight : SHORE.washDay,
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 7, 16, 5, 19, 11],
        'line-opacity': shoreWashOpacity(phase, night),
        'line-blur': 3,
      },
    },
    {
      id: SHORE.breakerLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.breakerNight : SHORE.breakerDay,
        'line-width': shoreBreakerWidth(phase),
        'line-opacity': shoreBreakerOpacity(phase, night),
        'line-blur': 1.2,
      },
    },
    {
      id: SHORE.foamLayer,
      type: 'line',
      source: SHORE.source,
      'source-layer': SHORE.sourceLayer,
      minzoom: 13,
      paint: {
        'line-color': night ? SHORE.foamNight : SHORE.foamDay,
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 2.4, 16, 2, 19, 3.2],
        'line-opacity': shoreFoamOpacity(phase, night),
        'line-blur': 0.5,
      },
    },
  ];
}

type GroundRgb = readonly [number, number, number];

/** A deterministic hash in 0..1 — never `Math.random`, so a street never changes. */
function groundHash(seed: number, x: number, y: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function groundClamp(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Two colours, `t` of the way from the first to the second. */
function groundBlend(from: GroundRgb, to: GroundRgb, t: number): GroundRgb {
  const mix = groundClamp(t);
  return [
    from[0] + (to[0] - from[0]) * mix,
    from[1] + (to[1] - from[1]) * mix,
    from[2] + (to[2] - from[2]) * mix,
  ];
}

/**
 * Smoothly interpolated value noise on a lattice that WRAPS.
 *
 * The wrap is the point: a lattice of `cells` nodes over a tile that wrapped
 * at the tile edge instead of at `cells` would leave a visible line down every
 * tile edge, and a park is hundreds of tiles wide. Every caller passes a
 * divisor of the tile, so the pattern is seamless in both directions. `span`
 * is the tile's width: 64 everywhere but the world sea, whose tile is larger.
 */
function groundNoise(x: number, y: number, cells: number, seed: number, span = 64): number {
  const scale = cells / span;
  const sx = x * scale;
  const sy = y * scale;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const tx = sx - x0;
  const ty = sy - y0;
  const ease = (t: number): number => t * t * (3 - 2 * t);
  const wrap = (n: number): number => ((n % cells) + cells) % cells;
  const at = (i: number, j: number): number => groundHash(seed, wrap(i), wrap(j));
  const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * ease(tx);
  const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * ease(tx);
  return top + (bottom - top) * ease(ty);
}

/**
 * A meadow: shaded roots, sun-bleached tips, and blades that stand up.
 *
 * Three noise scales do the work a photograph's detail would — coarse patches
 * of wear, a medium mottling, a fine tooth — and the short vertical dashes are
 * what stop the result reading as coloured static. Opaque, because this IS the
 * ground under a park rather than a wash over one.
 */
export function grassFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const shade: GroundRgb = night ? [18, 32, 21] : [36, 64, 29];
  const base: GroundRgb = night ? [28, 46, 29] : [57, 93, 41];
  const sun: GroundRgb = night ? [42, 62, 39] : [99, 133, 58];
  const tip: GroundRgb = night ? [60, 84, 51] : [148, 170, 86];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const patch =
        0.58 * groundNoise(x, y, 4, 11) +
        0.3 * groundNoise(x, y, 8, 23) +
        0.12 * groundNoise(x, y, 16, 37);
      let colour = groundBlend(shade, base, (patch - 0.3) / 0.35);
      if (patch > 0.62) {
        colour = groundBlend(colour, sun, ((patch - 0.62) / 0.3) * 0.85);
      }
      // A blade is a three-pixel streak, not a dot: a meadow has a grain.
      const blade = groundHash(53, x, Math.floor(y / 3));
      if (blade > 0.9) {
        colour = groundBlend(colour, tip, ((blade - 0.9) / 0.1) * 0.7);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * Blades on a transparent tile, for a green the page paints itself.
 *
 * `fill-pattern` REPLACES a fill's colour, so an opaque tile over an Overpass
 * park would throw away the kind's tint (`GREEN_COLOR`). Transparent pixels are
 * exactly what a pattern needs to behave like a texture OVER a colour.
 */
export function grassTuftImage(night = false): RgbaImage {
  const width = 32;
  const height = 32;
  const data = new Uint8ClampedArray(width * height * 4);
  const tones: GroundRgb[] = night
    ? [
        [32, 54, 34],
        [44, 68, 42],
        [56, 82, 48],
      ]
    : [
        [72, 110, 47],
        [95, 135, 57],
        [126, 158, 71],
      ];
  for (let blade = 0; blade < 16; blade += 1) {
    const baseX = 1 + Math.floor(groundHash(71 + blade, blade, 3) * 30);
    const tall = 9 + Math.floor(groundHash(89 + blade, blade, 7) * 15);
    const lean = (groundHash(97 + blade, blade, 11) - 0.5) * 7;
    const tone = tones[blade % tones.length] as GroundRgb;
    const bottom = 6 + Math.floor(groundHash(101 + blade, blade, 13) * 22);
    for (let step = 0; step < tall; step += 1) {
      const along = tall > 1 ? step / (tall - 1) : 1;
      // The tip leans further than the root, which is what a blade does.
      const x = Math.round(baseX + lean * along * along);
      const y = Math.round(bottom - step);
      if (x < 0 || x >= width || y < 0 || y >= height) {
        continue;
      }
      // A blade thins and fades towards its tip.
      const alpha = Math.round(255 * (1 - 0.55 * along));
      const at = (y * width + x) * 4;
      data[at] = tone[0];
      data[at + 1] = tone[1];
      data[at + 2] = tone[2];
      data[at + 3] = Math.max(data[at + 3] ?? 0, alpha);
      if (along < 0.34 && x + 1 < width) {
        const wide = at + 4;
        data[wide] = tone[0];
        data[wide + 1] = tone[1];
        data[wide + 2] = tone[2];
        data[wide + 3] = Math.max(data[wide + 3] ?? 0, Math.round(alpha * 0.75));
      }
    }
  }
  return { width, height, data };
}

/**
 * A beach: pale, dry, and rippled by the wind rather than mown.
 *
 * Opaque like the meadow, because a beach replaces the basemap's flat cream.
 * The grain is two scales of noise and the specks are shell and gravel — what
 * separates sand from a cream-coloured floor is that it never sits still.
 */
export function sandFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const shade: GroundRgb = night ? [46, 42, 34] : [168, 152, 116];
  const base: GroundRgb = night ? [66, 61, 49] : [206, 190, 150];
  const sun: GroundRgb = night ? [88, 82, 66] : [238, 228, 194];
  const grit: GroundRgb = night ? [34, 31, 26] : [138, 124, 96];
  const TAU = Math.PI * 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const patch = 0.62 * groundNoise(x, y, 8, 61) + 0.38 * groundNoise(x, y, 32, 67);
      let colour = groundBlend(shade, base, (patch - 0.25) / 0.5);
      // Wind ripples: integer wave numbers, so the tile still meets itself.
      const ripple = Math.sin(((2 * x + y) / width) * TAU) * 0.5 + 0.5;
      colour = groundBlend(colour, sun, ripple * 0.22);
      const speck = groundHash(41, x, y);
      if (speck > 0.96) {
        colour = groundBlend(colour, grit, ((speck - 0.96) / 0.04) * 0.55);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * Scrubland: dry ground with shrubs standing on it, not a lawn.
 *
 * The basemap files scrub, heath and shrubbery under `landcover` class grass
 * (measured in the tiles: `grass/scrub`, `grass/heath`, `grass/shrubbery`), so
 * without a texture of its own a heath and a mown verge are the same green.
 * Bush clumps at one noise scale, bleached dry patches at another, and a few
 * darker stems are the whole difference.
 */
export function scrubFieldImage(night = false): RgbaImage {
  const width = 64;
  const height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  const soil: GroundRgb = night ? [32, 32, 22] : [104, 98, 60];
  const dry: GroundRgb = night ? [46, 46, 30] : [148, 138, 86];
  const bush: GroundRgb = night ? [24, 38, 24] : [66, 84, 46];
  const stem: GroundRgb = night ? [16, 22, 14] : [58, 54, 30];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const ground = 0.65 * groundNoise(x, y, 4, 131) + 0.35 * groundNoise(x, y, 16, 137);
      let colour = groundBlend(soil, dry, (ground - 0.3) / 0.45);
      // A bush is a rounded clump of the coarser noise, dark under its leaves.
      const clump = groundNoise(x, y, 8, 149);
      if (clump > 0.58) {
        colour = groundBlend(colour, bush, ((clump - 0.58) / 0.42) * 0.85);
      }
      const twig = groundHash(157, x, Math.floor(y / 2));
      if (twig > 0.965) {
        colour = groundBlend(colour, stem, ((twig - 0.965) / 0.035) * 0.6);
      }
      const at = (y * width + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * How much of the daylight palette a given hour leaves on the ground.
 *
 * A multiplier rather than a second set of tiles: the builders already carry a
 * NIGHT palette (`grassFieldImage(true)`), and dusk had none — which is exactly
 * the hour that went wrong. MEASURED on the bench: a Tiergarten meadow at dusk
 * was pixel-identical to the same frame at midday (163,699 grass px and a
 * luminance sd of 14.11 on both), because both drew the day tiles while the sun,
 * the sky and the water had all moved to dusk.
 */
export interface GroundLight {
  /** Channel multipliers; 1 is unchanged, and the result is clamped to 0-255. */
  red: number;
  green: number;
  blue: number;
}

/** Daylight — and the night, whose palette the tiles already carry. */
export const DEFAULT_GROUND_LIGHT: GroundLight = { red: 1, green: 1, blue: 1 };

/**
 * The ground's tint for an hour.
 *
 * Dusk is a low sun of `#ffb27a` at 0.62 of the day's intensity, so the ground
 * is dimmer and the BLUE channel is what the hour takes away first — a meadow
 * keeps most of its red and loses half its blue, which is what makes a lawn at
 * sunset read warm rather than merely dark.
 *
 * Night answers the identity ON PURPOSE: `grassFieldImage(true)` is already a
 * night palette, and toning it again would double-darken a scene that is
 * measured. Day is the identity for the opposite reason: there is nothing to
 * change.
 */
export function groundLight(kind: TimeOfDay): GroundLight {
  if (kind === 'dusk') {
    return { red: 0.92, green: 0.72, blue: 0.56 };
  }
  return DEFAULT_GROUND_LIGHT;
}

/**
 * The colour of the ground under a city block — the basemap's cream, toned.
 *
 * OpenFreeMap's `liberty` paints the style's `background` as `#f8f4f0`, which is
 * the colour of a blank page: at the chase camera's height every metre the page
 * does not pave itself is a white void, and a sunny noon washes what is left out
 * completely (measured in a headed 1600x1000 session on 2026-12-13, where the
 * whole block either side of North Central Avenue read as paper). A block's
 * ground is concrete, asphalt and the shadow between them, so the base is a warm
 * grey that the meadows and the water are painted over — and it follows the hour,
 * or a night drive runs on a cream floor.
 */
export function groundBaseColor(kind: TimeOfDay): string {
  return kind === 'night' ? '#1b1f24' : kind === 'dusk' ? '#8b7f72' : '#b9b2a7';
}

/**
 * The block drawn OVER that base: a shade darker, so a city block reads as one.
 *
 * `liberty`'s `landuse_residential` is a translucent cream (`hsla(35,57%,88%,
 * 0.49)` from z12), and at the drive's zoom it covers every block: the base
 * colour underneath is invisible and the street is a wash of pale beige. Keeping
 * the layer — so the style's own block boundaries stay — and giving it a concrete
 * tone is what makes the difference between a plaza and a neighbourhood.
 */
export function groundBlockColor(kind: TimeOfDay): string {
  return kind === 'night' ? '#171b20' : kind === 'dusk' ? '#7f7468' : '#aca49a';
}

/**
 * A ground tile toned for the hour.
 *
 * Alpha is copied BYTE FOR BYTE, which is load-bearing for `grassTuftImage`: it
 * is the transparent blade tile laid over greens the page paints itself, so a
 * tint that filled its clear pixels would turn every garden into a meadow. An
 * identity light returns the image it was handed rather than a copy, so daylight
 * and night pay nothing — and `addImage`/`updateImage` still receive what the
 * builder produced, which is what the night measurement is pinned against.
 */
export function tintGroundImage(image: RgbaImage, light: GroundLight): RgbaImage {
  if (light.red === 1 && light.green === 1 && light.blue === 1) {
    return image;
  }
  const data = new Uint8ClampedArray(image.data.length);
  for (let at = 0; at < image.data.length; at += 4) {
    data[at] = (image.data[at] ?? 0) * light.red;
    data[at + 1] = (image.data[at + 1] ?? 0) * light.green;
    data[at + 2] = (image.data[at + 2] ?? 0) * light.blue;
    data[at + 3] = image.data[at + 3] ?? 255;
  }
  return { width: image.width, height: image.height, data };
}

/** Where the sun (or the moon) is, in the numbers a surface needs. */
export interface WaterSun {
  /** Compass degrees: 0 is north, 90 east. */
  azimuthDeg: number;
  /** Degrees above the horizon. */
  altitudeDeg: number;
  /** The light's own colour, so a sunset's glitter is gold and not white. */
  color?: string;
}

/** Daylight, and the answer for a caller that has no hour to hand. */
export const DEFAULT_SUN: WaterSun = {
  azimuthDeg: 210,
  altitudeDeg: 60,
  color: '#ffffff',
};

/** `#rrggbb` to three channels; anything else is `fallback`, never a throw. */
function groundColor(hex: string | undefined, fallback: GroundRgb): GroundRgb {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) {
    return fallback;
  }
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/**
 * The sun's angle from the hour's own light, so water and shadows agree.
 *
 * MapLibre's light `position` is `[radial, azimuth, polar]`, and the polar angle
 * is measured from straight up — so the altitude is `90 - polar`. A caller that
 * has no light keeps the day's sun rather than a zeroed one, which would point
 * the glitter at the equator.
 */
export function sunFromLook(look: TimeOfDayLook): WaterSun {
  const position = look.light.position;
  if (!Array.isArray(position) || position.length < 3) {
    return DEFAULT_SUN;
  }
  const azimuth = Number(position[1]);
  const polar = Number(position[2]);
  if (!Number.isFinite(azimuth) || !Number.isFinite(polar)) {
    return DEFAULT_SUN;
  }
  return {
    azimuthDeg: azimuth,
    altitudeDeg: Math.max(3, 90 - polar),
    color: typeof look.light.color === 'string' ? look.light.color : '#ffffff',
  };
}

/**
 * One phase of a rippled water surface, as a tile that wraps.
 *
 * Five interfering wave trains at different angles give the interference a
 * surface has, and every wave number is an INTEGER so `sin(2π·k·x/64)` at
 * x = 64 equals its value at 0 — the tile meets itself exactly, and so does the
 * slope the glitter is computed from. The two lightest trains are CHOP: a
 * street-level view is a few metres of water, and swells alone leave nothing in
 * it finer than a fifth of the tile, which is what makes a flat blue read as a
 * blue floor.
 *
 * The glitter is a SPECULAR of the sun on those slopes, not noise: a facet
 * catches the light only where it faces the sun, so the angle decides WHERE the
 * sparkle sits (turn the sun and it crosses the water) and the altitude decides
 * how it reads — a high sun puts a few hard points on the ripples, a low one
 * spreads a wide glare and dims each point, which is what a sunset on a canal
 * looks like. A hash-placed speckle is the one thing this cannot be: it never
 * moved with anything.
 */
export function waterPatternImage(phase = 0, night = false, sun: WaterSun = DEFAULT_SUN): RgbaImage {
  const size = 64;
  const data = new Uint8ClampedArray(size * size * 4);
  const angle = ((phase % GROUND_TEXTURE.water.length) / GROUND_TEXTURE.water.length) * Math.PI * 2;
  const deep: GroundRgb = night ? [9, 22, 32] : [22, 56, 72];
  const mid: GroundRgb = night ? [14, 35, 48] : [34, 80, 98];
  const crest: GroundRgb = night ? [48, 78, 94] : [118, 166, 182];
  // The glare takes the LIGHT's colour: a white sun on blue water is white, and
  // a sunset's is gold, which is most of what makes a canal at dusk read.
  const foam = groundBlend(
    night ? [116, 146, 162] : [216, 234, 238],
    groundColor(sun.color, [255, 255, 255]),
    0.72,
  );
  // The sky the water is under, on the ripples turned AWAY from the sun: at
  // dusk a canal is gold on its shaded facets and not blue, because a shaded
  // facet is a mirror of the sky and not a darker piece of water.
  const sky = groundBlend(mid, foam, night ? 0.14 : 0.3);
  const TAU = Math.PI * 2;
  // [x wave number, y wave number, drift, weight], heaviest first.
  const trains: readonly (readonly [number, number, number, number])[] = [
    [2, 1, 1, 0.34],
    [1, -3, 1.4, 0.24],
    [5, -2, 1.8, 0.18],
    [-3, 4, 2.1, 0.14],
    [4, 9, 2.6, 0.1],
  ];
  const phaseAt = (x0: number, y0: number, train: readonly [number, number, number, number]): number =>
    ((train[0] * x0 + train[1] * y0) / size) * TAU + angle * train[2];
  const perPixel = TAU / size;
  // The steepest slope any facet reaches, so `facing` can be read as -1..1.
  const maxSlope = trains.reduce((total, train) => {
    return total + train[3] * Math.hypot(train[0], train[1]) * perPixel;
  }, 0);
  // The sharpest crest the field reaches, in the same units: a crest is where
  // the surface is bent tightest, so each train adds `weight·k²`.
  const maxCrest = trains.reduce((total, train) => {
    return total + train[3] * (train[0] * train[0] + train[1] * train[1]) * perPixel * perPixel;
  }, 0);
  const alt = groundClamp(sun.altitudeDeg / 90);
  // How steeply a facet must face the sun to catch it: the steepest 40 % of
  // the facets, whatever the hour. The ALTITUDE decides how bright the glare
  // is and the light's own colour what it is made of, which is what separates
  // a midday sparkle from a sunset on the same water.
  const share = 0.6;
  // FRESNEL, not a dimmer: water reflects almost everything at a grazing
  // angle, so the setting sun makes the BRIGHTEST glare of the day and a high
  // one puts a few hard points on the ripples.
  const brightness = Math.min(0.9, (night ? 0.55 : 1) * (0.55 + (1 - alt) * 0.55));
  const azimuth = (sun.azimuthDeg * Math.PI) / 180;
  // `y` grows SOUTH in a tile, so north is -y: the sun's horizontal direction.
  const sunX = Math.sin(azimuth);
  const sunY = -Math.cos(azimuth);
  // One pass for the surface, because the glitter's own scale is whatever the
  // facets of THIS wave field reach: a fixed divisor would leave a calm phase
  // with no sparkle and a steep one washed white.
  const levels = new Float32Array(size * size);
  const facings = new Float32Array(size * size);
  const crests = new Float32Array(size * size);
  let steepest = 0;
  for (let y0 = 0; y0 < size; y0 += 1) {
    for (let x0 = 0; x0 < size; x0 += 1) {
      let ripple = 0;
      let slopeX = 0;
      let slopeY = 0;
      let bend = 0;
      for (const train of trains) {
        const here = phaseAt(x0, y0, train);
        const wave = Math.sin(here);
        ripple += train[3] * wave;
        bend += train[3] * wave * (train[0] * train[0] + train[1] * train[1]) * perPixel * perPixel;
        const slope = train[3] * Math.cos(here) * perPixel;
        slopeX += slope * train[0];
        slopeY += slope * train[1];
      }
      const at = y0 * size + x0;
      levels[at] = groundClamp((ripple + 1) / 2);
      const facing = (slopeX * sunX + slopeY * sunY) / maxSlope;
      facings[at] = facing;
      // How tight a crest this pixel is on, 0 (a trough or a flat) to 1 (the
      // sharpest ridge the field can make): the negative Laplacian of the
      // surface, which is the same quantity a Jacobian foam test reads. It is
      // NOT the height — a swell one pixel tall and a hundred metres wide is
      // steep and never breaks.
      crests[at] = maxCrest > 0 ? groundClamp(bend / maxCrest) : 0;
      if (facing > steepest) {
        steepest = facing;
      }
    }
  }
  const threshold = steepest * share;
  const span = Math.max(0.0001, steepest - threshold);
  for (let y0 = 0; y0 < size; y0 += 1) {
    for (let x0 = 0; x0 < size; x0 += 1) {
      const at0 = y0 * size + x0;
      const level = levels[at0] ?? 0;
      const facing = facings[at0] ?? 0;
      const bent = crests[at0] ?? 0;
      let colour = groundBlend(deep, mid, level);
      if (level > 0.56) {
        colour = groundBlend(colour, crest, ((level - 0.56) / 0.44) * 0.9);
      }
      // The sunlit side of every ripple, before the hard points on it — and the
      // sky on the side turned away, which is a reflection, not a shadow. A
      // RIDGE is lit along its whole length (`bent`), which is what a wave
      // looks like from above: not a dot at its peak but a pale line.
      colour = groundBlend(colour, crest, groundClamp(bent) * 0.22);
      colour = groundBlend(colour, crest, groundClamp(facing) * 0.16);
      colour = groundBlend(colour, sky, groundClamp(-facing) * 0.18);
      // A WHITECAP: a crest high enough and bent tight enough to break. The
      // wrapping noise is what makes it a patch rather than a line along the
      // whole ridge, which is the one thing foam in real water never is.
      if (bent > 0.52 && level > 0.5) {
        const breaking = groundClamp((bent - 0.52) / 0.48);
        const patch = 0.35 + 0.65 * groundNoise(x0, y0, 16, 73);
        colour = groundBlend(colour, foam, breaking * patch * (night ? 0.35 : 0.5));
      }
      if (facing > threshold) {
        // A facet that catches the sun: full glare on the steepest one, and a
        // falloff over the band below it.
        const caught = Math.min(1, (facing - threshold) / span);
        const specular = Math.pow(caught, 1.6) * brightness;
        colour = groundBlend(colour, foam, Math.min(0.85, specular));
      }
      const at = at0 * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

/**
 * The whole world's sea: the same water at `WORLD_ZOOM`, where a street ripple
 * would be a shimmer of noise.
 *
 * The street tile earns its detail from five trains including one at nine wave
 * numbers, because at z16 a tile is a few metres of canal. At z1.4 the same
 * tile is thousands of kilometres across and repeats every 64 screen pixels,
 * so that detail weaves into cloth. This is the other end of the spectrum: a
 * tile four times as wide, so its repeat is four times as far apart and has
 * room for a whole swell between the repeats, with a low contrast palette and
 * no whitecaps or specular points at all — at this
 * scale a crest is a band of lighter water, not a glint. It carries the sea
 * through the far AND middle zooms, where open water is still a whole bay on
 * screen, then FADES OUT rather than vanishing on a threshold: an abrupt swap
 * would pop a whole ocean from one texture to another under the camera while
 * the page is flying in. Below `fadeFrom` the calm sea is what you see; above
 * `fadeTo` the street tile is the only water left, and `maxzoom` is the hard
 * ceiling above that. The ramp starts LATE — the calm sea is fully opaque
 * through z10, where open water is still a whole bay on screen, because a
 * 75 % calm sea over a 25 % street tile still showed the street's 64 px
 * diamonds through it. It ends before the city view begins (z13), so the calm
 * tile can never cover a street's own water.
 */
export const WORLD_WATER = {
  layer: 'drive-world-water',
  image: 'drive-water-world',
  source: 'openmaptiles',
  sourceLayer: 'water',
  fadeFrom: 10.8,
  fadeTo: 11.9,
  maxzoom: 12,
} as const;

/**
 * The calm sea's tile size, in pixels: four street tiles across.
 *
 * The street tile is 64 px and repeats every 64 screen pixels, which is what
 * wove into cloth across a bay. A 256 px tile repeats four times as far apart,
 * so the same low-contrast sea has room for wavelengths from a whole swell
 * down to a few pixels of texture without meeting itself on screen. One 256 KB
 * upload is the whole cost.
 */
export const WORLD_WATER_TILE = 256;

/**
 * One phase-less tile of the world's sea: broad, calm, and seamless.
 *
 * The mistake a bigger tile alone makes is that a field of sine bands is a
 * LATTICE: four times the period just makes four bigger diamonds, which the eye
 * finds at mid zoom more easily than the old fine weave. So the level here is
 * mostly wrapping value noise at four scales — irregular patches of light and
 * dark, with no straight bands to line up — and the swell trains that remain
 * are domain-warped by the sea's own slow currents. Nothing is left that lines
 * up with the copy next door, and every input wraps at the tile's edge.
 */
export function worldWaterImage(night = false): RgbaImage {
  const size = WORLD_WATER_TILE;
  const data = new Uint8ClampedArray(size * size * 4);
  const deep: GroundRgb = night ? [10, 26, 36] : [28, 62, 78];
  const mid: GroundRgb = night ? [16, 38, 50] : [46, 90, 108];
  const pale: GroundRgb = night ? [30, 54, 66] : [104, 146, 160];
  const TAU = Math.PI * 2;
  // [x wave number, y wave number, weight]. Lower weights than the street's,
  // because these are the texture ON the noise rather than the shape of the
  // sea; the wavelengths run from 71 px down to 16 px.
  const trains: readonly (readonly [number, number, number])[] = [
    [3, 2, 0.22],
    [4, -1, 0.2],
    [2, -5, 0.18],
    [6, 5, 0.14],
    [9, -7, 0.12],
    [13, 10, 0.08],
  ];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // A slow current bends the swell by up to 22 px. The noise wraps, so the
      // warp is continuous across the tile edge and the sea still meets itself.
      const warpX = (groundNoise(x, y, 3, 907, size) - 0.5) * 44;
      const warpY = (groundNoise(x, y, 5, 613, size) - 0.5) * 44;
      const wx = x + warpX;
      const wy = y + warpY;
      let swell = 0;
      for (const train of trains) {
        swell += train[2] * Math.sin(((train[0] * wx + train[1] * wy) / size) * TAU);
      }
      // The sea's LEVEL is the noise: coarse patches of wind and cloud, a
      // medium mottle, and a fine grain, so there is no band to repeat. The
      // lattice sizes are NOT divisors of 64: 4, 8, 16 and 32 would each meet
      // themselves every 64 px, which made the whole 256 px tile 64-periodic
      // again — the street tile's old period, hidden in organic paint.
      const patch =
        0.34 * groundNoise(x, y, 3, 211, size) +
        0.24 * groundNoise(x, y, 5, 733, size) +
        0.16 * groundNoise(x, y, 9, 389, size) +
        0.1 * groundNoise(x, y, 17, 541, size);
      const level = groundClamp(0.42 * ((swell + 1) / 2) + 0.58 * patch);
      let colour = groundBlend(deep, mid, level);
      if (level > 0.62) {
        colour = groundBlend(colour, pale, ((level - 0.62) / 0.38) * 0.4);
      }
      const at = (y * size + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

/**
 * The globe sea as a layer: the calm tile, crossfaded out by zoom.
 *
 * `fill-opacity` is a zoom expression because the handover is a RAMP, not a
 * switch — the street tile is already painted underneath, so the ocean is one
 * image at 1 and the other at 0 with the two mixed in between. The layer stops
 * at `maxzoom`, which is above the ramp's end, so it is invisible before it is
 * gone and the street pattern is what a near wave is painted with.
 */
export function worldWaterLayer(): LayerSpecification {
  return {
    id: WORLD_WATER.layer,
    type: 'fill',
    source: WORLD_WATER.source,
    'source-layer': WORLD_WATER.sourceLayer,
    maxzoom: WORLD_WATER.maxzoom,
    paint: {
      'fill-pattern': WORLD_WATER.image,
      'fill-opacity': [
        'interpolate',
        ['linear'],
        ['zoom'],
        WORLD_WATER.fadeFrom,
        1,
        WORLD_WATER.fadeTo,
        0,
      ],
    },
  };
}

/**
 * How close a paintball's own flight came to a prop, in metres at the kerb.
 *
 * The room never hears about a bale, so whether a ball knocked one over is the
 * PAGE's own scenery rule — kept pure here so it is pinned without a WebGL
 * scene. A hop is a straight segment between two snapshots and a landing is a
 * segment of zero length, so one test answers both: the distance from the prop
 * to the nearest point of the ball's path.
 */
export function ballPassesProp(
  prev: { lat: number; lon: number },
  next: { lat: number; lon: number },
  prop: { lat: number; lon: number },
  radius: number = ARENA.paintKnockM,
): boolean {
  if (!Number.isFinite(radius) || radius < 0) {
    return false;
  }
  if (![prev.lat, prev.lon, next.lat, next.lon, prop.lat, prop.lon].every(Number.isFinite)) {
    return false;
  }
  const scale = 111_320 * Math.cos((prop.lat * Math.PI) / 180);
  const toMetres = (point: { lat: number; lon: number }): [number, number] => [
    (point.lon - prop.lon) * scale,
    (point.lat - prop.lat) * 111_320,
  ];
  const [ax, ay] = toMetres(prev);
  const [bx, by] = toMetres(next);
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  // The nearest point on the segment to the prop at the origin.
  const along = lengthSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq)) : 0;
  const nearX = ax + dx * along;
  const nearY = ay + dy * along;
  return Math.hypot(nearX, nearY) <= radius;
}

/**
 * The pavement beside the driven road, raised off it.
 *
 * PAGE-GENERATED, like the arena props: a Mapillary sequence is a series of
 * pictures, not a kerb line, so these strips are a pavement laid `innerM` off
 * the centre of the carriageway — an approximation this page owns rather than a
 * surveyed footway. It is raised `heightM` because a kerb you can see is the
 * whole reason a street reads at street level, and it is MITRED at a junction
 * (`mitredBand`) so two strips meet on the corner's bisector — an overlap, which
 * is what this had, is a pavement laid across the building on the inside.
 */
export const SIDEWALK = {
  /** The pavement's inner edge, off the centre line — clear of a lane. */
  innerM: 4.6,
  widthM: 1.7,
  /** Above the carriageway: a kerb, not a wall. */
  heightM: 0.18,
  color: '#a9a6a0',
  maxStrips: 1200,
} as const;

/**
 * How far a corner's miter may reach, in multiples of the band's own offset.
 *
 * A hairpin in the data — a sequence that doubles back, which a u-turn at a
 * junction produces — has a bisector that runs to infinity, and without a cap
 * one such corner would throw a spike of road a hundred metres down the street.
 */
const MITER_LIMIT = 2.5;

/**
 * A band along the route, offset `from` and `to` metres either side, mitred at
 * every vertex.
 *
 * A route is a series of pictures, so a corner in it is a corner in the street.
 * A band built as one rectangle PER SEGMENT ends square at both ends, and two
 * square ends meeting at an angle leave a fan of surface spread across the
 * inside of the corner: measured on the bench 2026-12-08, that fan laid the
 * carriageway (and the pavement beside it) straight over the building on the
 * inside of a junction, which is what "buildings in the middle of the road"
 * looked like. Offsetting per VERTEX instead makes every edge the true parallel
 * line, so the quads either side of a corner meet on the bisector and nothing is
 * laid beyond the street.
 */
function mitredBand(
  route: readonly { lat: number; lon: number }[],
  from: number,
  to: number,
  limit: number,
  properties: (index: number) => Record<string, string | number>,
): Feature<Polygon>[] {
  const features: Feature<Polygon>[] = [];
  // A sequence can repeat a point, or step a few centimetres, and the direction
  // between two of those is noise: its normal points anywhere, and a miter built
  // on two such normals is thrown out to the limit — measured on the bench
  // 2026-12-08, a 9.2 m street drew 13.8 m wide at one of them. Points closer
  // than half a metre are one point.
  const points: { lat: number; lon: number }[] = [];
  for (const point of route) {
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      continue;
    }
    const last = points[points.length - 1];
    if (last && haversineMetres(last.lat, last.lon, point.lat, point.lon) < 0.5) {
      continue;
    }
    points.push(point);
  }
  if (points.length < 2) {
    return features;
  }
  const cosLat = Math.max(0.01, Math.cos(toRadians(points[0].lat)));
  const east = (lon: number) => lon * CITY.metresPerDegree * cosLat;
  const north = (lat: number) => lat * CITY.metresPerDegree;
  const count = points.length;
  // One unit normal per SEGMENT, pointing to the left of the way it runs.
  const normals: Array<{ x: number; y: number } | null> = [];
  for (let index = 0; index < count - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    const dx = east(b.lon) - east(a.lon);
    const dy = north(b.lat) - north(a.lat);
    const length = Math.hypot(dx, dy);
    normals.push(length > 0.01 ? { x: -dy / length, y: dx / length } : null);
  }
  const offsetAt = (offset: number) =>
    points.map((point, index) => {
      const before = index > 0 ? normals[index - 1] : null;
      const after = index < count - 1 ? normals[index] : null;
      let nx = 0;
      let ny = 0;
      if (before && after) {
        // (n1 + n2) / (1 + n1·n2) is the standard miter: unit length 1/cos(θ/2).
        const denominator = 1 + (before.x * after.x + before.y * after.y);
        if (denominator > 0.15) {
          nx = (before.x + after.x) / denominator;
          ny = (before.y + after.y) / denominator;
        } else {
          nx = after.x;
          ny = after.y;
        }
      } else {
        const end = after ?? before;
        nx = end?.x ?? 0;
        ny = end?.y ?? 0;
      }
      const length = Math.hypot(nx, ny);
      if (length > limit) {
        nx *= limit / length;
        ny *= limit / length;
      }
      return {
        lat: point.lat + (ny * offset) / CITY.metresPerDegree,
        lon: point.lon + (nx * offset) / (CITY.metresPerDegree * cosLat),
      };
    });
  const fromPoints = offsetAt(from);
  const toPoints = offsetAt(to);
  for (let index = 0; index < count - 1; index += 1) {
    if (!normals[index]) {
      continue;
    }
    const corners = [fromPoints[index], fromPoints[index + 1], toPoints[index + 1], toPoints[index]];
    if (!corners.every((corner) => Number.isFinite(corner.lat) && Number.isFinite(corner.lon))) {
      continue;
    }
    const ring: [number, number][] = corners.map((corner) => [corner.lon, corner.lat]);
    ring.push(ring[0]);
    features.push({
      type: 'Feature',
      properties: properties(index),
      geometry: { type: 'Polygon', coordinates: [ring] },
    });
  }
  return features;
}

export function sidewalkCollection(
  route: readonly { lat: number; lon: number }[],
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const side of [-1, 1] as const) {
    // Mitred like the carriageway, for the same reason: a square-ended strip at
    // a junction is a pavement laid across the building on the corner.
    const inner = side * SIDEWALK.innerM;
    const outer = side * (SIDEWALK.innerM + SIDEWALK.widthM);
    const strip = mitredBand(route, inner, outer, MITER_LIMIT, (index) => ({
      id: `walk-${index}-${side > 0 ? 'right' : 'left'}`,
      side: side > 0 ? 'right' : 'left',
      height: SIDEWALK.heightM,
      base: 0,
      color: SIDEWALK.color,
    }));
    for (const feature of strip) {
      if (features.length >= SIDEWALK.maxStrips) {
        break;
      }
      features.push(feature);
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * The carriageway itself, as a flat band under the pavements.
 *
 * A drive is ON one of OpenStreetMap's ways, so the road under the car is that
 * way `SIDEWALK.innerM` either side of its centre — exactly the width the
 * pavement strips leave between them — and its surface comes from the way's own
 * class (`roadKindOf`), never from a guess. Flat, because a road is the ground.
 *
 * PAGE-DRAWN for the same reason the pavement is (a picture sequence is not a
 * kerb line), and it exists because the basemap's own road lines are not drawn
 * at every camera this page uses: measured on the bench 2026-12-04, NOT ONE of
 * the 68 line layers from the basemap's vector source answered a viewport query
 * at the page's street zoom (21.6), so the driven way had no surface at all and
 * read as a pedestrian plaza with kerbs floating beside it.
 */
export const CARRIAGEWAY = {
  /** The width the pavement strips leave: `SIDEWALK.innerM` either side. */
  halfWidthM: SIDEWALK.innerM,
  maxSegments: 1200,
} as const;

/** Bands follow the street through corners so worn wheel paths stay inside the lane. */
export function roadWearCollection(route: readonly { lat: number; lon: number }[]): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  const points = route.slice(0, CARRIAGEWAY.maxSegments + 1);
  const half = CARRIAGEWAY.halfWidthM;
  for (const sign of [-1, 1]) {
    const strip = (mid: number, width: number, color: string, opacity: number) => {
      const center = sign * mid;
      features.push(...mitredBand(points, center - width / 2, center + width / 2,
        MITER_LIMIT, () => ({ color, opacity })));
    };
    strip(half - 0.14, 0.28, '#10151a', 0.46);
    strip(half - 0.48, 0.12, '#efe9d9', 0.76);
    for (const tire of [-0.78, 0.78]) {
      strip(half / 2 + tire, 0.48, '#10171c', 0.14);
    }
  }
  return { type: 'FeatureCollection', features };
}

export function carriagewayCollection(
  route: readonly { lat: number; lon: number }[],
  kind: RoadKind = 'asphalt',
): FeatureCollection<Polygon> {
  const color = ROAD_SURFACE[kind].color;
  const features = mitredBand(
    route,
    -CARRIAGEWAY.halfWidthM,
    CARRIAGEWAY.halfWidthM,
    MITER_LIMIT,
    (index) => ({ id: `road-${index}`, kind, color }),
  );
  return { type: 'FeatureCollection', features: features.slice(0, CARRIAGEWAY.maxSegments) };
}

/**
 * The painted lane line down the middle of the carriageway.
 *
 * PAGE-DRAWN, like the band under it: the route is a sequence of pictures, and
 * a street's own markings are not in that data. It exists because 9.2 m of grey
 * is a strip rather than a street — and at the speed this page is driven, the
 * dashes going past are most of what makes it feel fast.
 *
 * Priced in METRES (3 m painted, 6 m gap: a US broken white line), never in
 * screen pixels, because a dash that kept its pixel length would double with
 * every zoom level and read as a motorway from the hood camera. The cycle is
 * carried across segment boundaries (`phase`), so a corner does not restart the
 * rhythm of the line.
 */
export const LANE_MARKING = {
  dashM: 3,
  gapM: 6,
  color: '#efe9d9',
  /** A route that circles the county must not become ten thousand dashes. */
  maxDashes: 900,
} as const;

export function laneMarkingCollection(
  route: readonly { lat: number; lon: number }[],
): FeatureCollection<LineString> {
  const features: Feature<LineString>[] = [];
  if (route.length < 2) {
    return { type: 'FeatureCollection', features };
  }
  const cycle = LANE_MARKING.dashM + LANE_MARKING.gapM;
  let phase = 0;
  for (let index = 0; index < route.length - 1; index += 1) {
    if (features.length >= LANE_MARKING.maxDashes) {
      break;
    }
    const from = route[index];
    const to = route[index + 1];
    if (!from || !to) {
      continue;
    }
    if (![from.lat, from.lon, to.lat, to.lon].every((value) => Number.isFinite(value))) {
      continue;
    }
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.5)) {
      continue;
    }
    const bearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    let along = 0;
    while (along < span && features.length < LANE_MARKING.maxDashes) {
      const position = (phase + along) % cycle;
      if (position >= LANE_MARKING.dashM) {
        // In the gap: step to the start of the next dash.
        along += cycle - position;
        continue;
      }
      const length = Math.min(LANE_MARKING.dashM - position, span - along);
      if (!(length > 0.05)) {
        break;
      }
      const start = offsetPoint(from.lat, from.lon, along, bearing);
      const end = offsetPoint(from.lat, from.lon, along + length, bearing);
      features.push({
        type: 'Feature',
        properties: { id: `line-${index}-${along.toFixed(1)}` },
        geometry: {
          type: 'LineString',
          coordinates: [
            [start.lon, start.lat],
            [end.lon, end.lat],
          ],
        },
      });
      along += length;
    }
    phase = (phase + span) % cycle;
  }
  return { type: 'FeatureCollection', features };
}

/** OSM street props in one of the room's Overpass answers. */
export function parseStreetFurniture(payload: unknown): StreetFurniture[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: StreetFurniture[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      tags?: Record<string, string>;
    };
    if (row.type !== 'node' || !Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    const kind = furnitureKind(row.tags);
    if (!kind) {
      continue;
    }
    const id = String(row.id ?? `${row.lat}:${row.lon}:${kind}`);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({ id, lat: row.lat as number, lon: row.lon as number, kind });
  }
  return out;
}

const NO_KNOCKS: ReadonlySet<string> = new Set<string>();

/**
 * How far over a knocked prop lies when nothing knows where its body went.
 *
 * A sprite is anchored at the prop's base, so a prop reported as knocked has to
 * be turned to lie down: 78° is on its side and still standing on the kerb it
 * was on. A prop the page's OWN physics threw carries its real tilt instead —
 * see `PropPose`.
 */
export const KNOCKED_TILT_DEG = 78;

/** Where a prop really is, after the page's physics threw it. */
export interface PropPose {
  lat: number;
  lon: number;
  /** 0 standing upright, 90 lying on its side — the sprite layer's rotation. */
  tiltDeg: number;
}

const NO_POSES: ReadonlyMap<string, PropPose> = new Map();

/** Props whose body the 3D layer draws, so no sprite may double them. */
const NO_MESHES: ReadonlySet<string> = new Set<string>();

/**
 * The street's props as one GeoJSON source.
 *
 * `knocked` says a prop has been hit (which fades its sprite and puts a lamp
 * out); `moved` says where the body that hit it came to rest. The two are
 * separate on purpose: a prop knocked over by a build with no physics still lies
 * down at its own kerb, while a thrown one is drawn where it landed at the angle
 * it landed at.
 */
export function streetFurnitureCollection(
  furniture: StreetFurniture[],
  knocked: ReadonlySet<string> = NO_KNOCKS,
  moved: ReadonlyMap<string, PropPose> = NO_POSES,
  meshed: ReadonlySet<string> = NO_MESHES,
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: furniture.map((item): Feature<Point> => {
      const pose = moved.get(item.id);
      const fell = knocked.has(item.id);
      return {
        type: 'Feature',
        properties: {
          id: item.id,
          kind: item.kind,
          label: FURNITURE_LABEL[item.kind],
          // A prop that has been driven into lies on the pavement from then on.
          knocked: fell,
          // A hydrant carries a body of its own in the 3D layer (see
          // scenery-model): the sprite gives way to it, exactly as a tree's
          // sprite gives way to its canopy, and a knocked one keeps its sprite.
          meshed: meshed.has(item.id),
          // The sprite's own rotation, which is the whole of "where it lies":
          // a body the page simulated reports its real tilt, and one it never
          // saw keeps the standing lie-down angle.
          rotate: pose ? pose.tiltDeg : fell ? KNOCKED_TILT_DEG : 0,
        },
        geometry: {
          type: 'Point',
          coordinates: pose ? [pose.lon, pose.lat] : [item.lon, item.lat],
        },
      };
    }),
  };
}

/**
 * What a prop costs when the car runs into it.
 *
 * A prop is not a building: a lamp goes over and the car carries on with the
 * speed knocked off it, because a bench that stops a car dead reads as a wall
 * in the wrong place. The radius is a car's own width plus the half metre a
 * sprite stands above its base, so a prop on the pavement is only hit by a car
 * that actually steered at it.
 */
export const PROP_HIT = {
  radiusM: 2.6,
  /** What is left of the speed after the knock — a bump, not a wall. */
  slowFactor: 0.55,
} as const;

/**
 * The prop the car has just run into, or null for a clear kerb.
 *
 * Only a prop still STANDING counts: a knocked one is something lying on the
 * pavement, and driving back over it is not a second crash. The nearest wins,
 * so a lamp in front of a tree is the lamp that goes over.
 */
export function knockedProp(
  furniture: readonly StreetFurniture[],
  lat: number,
  lon: number,
  knocked: ReadonlySet<string> = NO_KNOCKS,
  radiusM: number = PROP_HIT.radiusM,
): StreetFurniture | null {
  let best: StreetFurniture | null = null;
  let nearest = radiusM;
  for (const item of furniture) {
    if (knocked.has(item.id)) {
      continue;
    }
    const away = haversineMetres(lat, lon, item.lat, item.lon);
    if (away <= nearest) {
      nearest = away;
      best = item;
    }
  }
  return best;
}

/** What the HUD says when a prop goes over. */
export function knockLine(kind: StreetFurnitureKind): string {
  return `${FURNITURE_LABEL[kind]} knocked over`;
}

/**
 * Running a stop sign: the second thing on this street the police answer.
 *
 * A sign stands beside the carriageway, so the radius is the pavement between
 * the centre line and the sign rather than a collision distance — and the car
 * has to be moving, because a crawl past a sign with the brake down is a stop
 * however briefly it took. There is no "stopped for long enough" test to make:
 * this street has no traffic signal to obey, and a driver who slowed under 4 mph
 * past the sign is given the benefit of the doubt.
 */
export const STOP_SIGN = {
  /** From the centre line to a sign on the far side of a junction approach. */
  radiusM: 12,
  /** At or under this the car is stopping, not running it. */
  minMph: 4,
} as const;

/**
 * The stop sign the car has just run, or null for a clear approach.
 *
 * Only a sign still unseen counts, so one junction is one infraction however
 * many frames the car spends inside the radius — and the nearest wins, so a
 * pair of signs at a divided junction reports the one the car reached.
 */
export function ranStopSign(
  furniture: readonly StreetFurniture[],
  lat: number,
  lon: number,
  mph: number,
  seen: ReadonlySet<string> = NO_KNOCKS,
  radiusM: number = STOP_SIGN.radiusM,
): StreetFurniture | null {
  if (!(mph >= STOP_SIGN.minMph)) {
    return null;
  }
  let best: StreetFurniture | null = null;
  let nearest = radiusM;
  for (const item of furniture) {
    if (item.kind !== 'stop' || seen.has(item.id)) {
      continue;
    }
    const away = haversineMetres(lat, lon, item.lat, item.lon);
    if (away <= nearest) {
      nearest = away;
      best = item;
    }
  }
  return best;
}

/** What the HUD says when a sign is run. */
export function stopSignLine(): string {
  return 'Ran a stop sign';
}

// ---------------------------------------------------------------------------
// What the buildings ARE: the places tagged on them, and a badge for each
// ---------------------------------------------------------------------------

/**
 * A drive is not only a road: the buildings along it are a hospital, a school,
 * a shop with a brand on it. OpenStreetMap already knows which, so the page
 * reads the places in the same ring as the road and draws each one a badge —
 * and a ladder of colours a driver can read from the far side of the street
 * without a photo of the building. `hospital` is the one the brief named: a
 * white badge with a red cross.
 *
 * Everything here is procedural on purpose. A hospital's cross, a police
 * badge and a supermarket's cart are drawn pixel by pixel, so the scene still
 * ships no image asset; a brand's own mark is the only fetched picture, and a
 * brand without one keeps its badge.
 */
export const POI_SOURCE = 'drive-pois';
export const POI_IMAGE_PREFIX = 'drive-poi-';
export const POI_LOGO_PREFIX = 'drive-poi-logo-';
/**
 * Logos one roam may fetch: a request each, to a third party, and only the
 * first few places are worth one. A failure is silent and the badge stands.
 */
export const POI_LOGO_MAX = 6;
/** Places one roam keeps; a downtown ring holds hundreds and a street needs tens. */
export const POI_LIMIT = 60;

export type PoiKind =
  | 'hospital'
  | 'clinic'
  | 'pharmacy'
  | 'school'
  | 'university'
  | 'church'
  | 'fire_station'
  | 'police'
  | 'library'
  | 'hotel'
  | 'fuel'
  | 'restaurant'
  | 'cafe'
  | 'bank'
  | 'supermarket'
  | 'parking'
  | 'post_office'
  | 'cinema';

export const POI_KINDS: PoiKind[] = [
  'hospital',
  'clinic',
  'pharmacy',
  'school',
  'university',
  'church',
  'fire_station',
  'police',
  'library',
  'hotel',
  'fuel',
  'restaurant',
  'cafe',
  'bank',
  'supermarket',
  'parking',
  'post_office',
  'cinema',
];

/** What each place is called on the map, and in the page's tally. */
export const POI_LABEL: Record<PoiKind, string> = {
  hospital: 'Hospital',
  clinic: 'Clinic',
  pharmacy: 'Pharmacy',
  school: 'School',
  university: 'University',
  church: 'Church',
  fire_station: 'Fire station',
  police: 'Police',
  library: 'Library',
  hotel: 'Hotel',
  fuel: 'Fuel',
  restaurant: 'Restaurant',
  cafe: 'Cafe',
  bank: 'Bank',
  supermarket: 'Supermarket',
  parking: 'Parking',
  post_office: 'Post office',
  cinema: 'Cinema',
};

/** The halo colour under a place, so a hospital reads white from a distance. */
export const POI_COLOR: Record<PoiKind, string> = {
  hospital: '#f8fafc',
  clinic: '#fee2e2',
  pharmacy: '#22c55e',
  school: '#facc15',
  university: '#f59e0b',
  church: '#e7e5e4',
  fire_station: '#dc2626',
  police: '#1e40af',
  library: '#b45309',
  hotel: '#1d4ed8',
  fuel: '#ea580c',
  restaurant: '#475569',
  cafe: '#92400e',
  bank: '#15803d',
  supermarket: '#0d9488',
  parking: '#2563eb',
  post_office: '#b91c1c',
  cinema: '#6b21a8',
};

type PoiGlyph =
  | 'cross'
  | 'flame'
  | 'star'
  | 'cap'
  | 'book'
  | 'bed'
  | 'pump'
  | 'fork'
  | 'columns'
  | 'cart'
  | 'p'
  | 'envelope'
  | 'film';

interface EmblemSpec {
  bg: [number, number, number];
  fg: [number, number, number];
  glyph: PoiGlyph;
}

const POI_EMBLEM: Record<PoiKind, EmblemSpec> = {
  // The brief's own example: a white badge with a red cross.
  hospital: { bg: [250, 250, 250], fg: [214, 38, 38], glyph: 'cross' },
  clinic: { bg: [248, 250, 252], fg: [220, 70, 70], glyph: 'cross' },
  pharmacy: { bg: [248, 250, 252], fg: [22, 163, 74], glyph: 'cross' },
  school: { bg: [250, 204, 21], fg: [66, 42, 8], glyph: 'cap' },
  university: { bg: [245, 158, 11], fg: [66, 32, 6], glyph: 'cap' },
  church: { bg: [231, 229, 228], fg: [120, 72, 40], glyph: 'cross' },
  fire_station: { bg: [220, 38, 38], fg: [254, 242, 242], glyph: 'flame' },
  police: { bg: [30, 64, 175], fg: [226, 232, 240], glyph: 'star' },
  library: { bg: [180, 83, 9], fg: [255, 247, 237], glyph: 'book' },
  hotel: { bg: [29, 78, 216], fg: [239, 246, 255], glyph: 'bed' },
  fuel: { bg: [234, 88, 12], fg: [255, 247, 237], glyph: 'pump' },
  restaurant: { bg: [71, 85, 105], fg: [248, 250, 252], glyph: 'fork' },
  cafe: { bg: [146, 64, 14], fg: [255, 247, 237], glyph: 'fork' },
  bank: { bg: [21, 128, 61], fg: [240, 253, 244], glyph: 'columns' },
  supermarket: { bg: [13, 148, 136], fg: [240, 253, 250], glyph: 'cart' },
  parking: { bg: [37, 99, 235], fg: [239, 246, 255], glyph: 'p' },
  post_office: { bg: [185, 28, 28], fg: [254, 242, 242], glyph: 'envelope' },
  cinema: { bg: [107, 33, 168], fg: [250, 245, 255], glyph: 'film' },
};

export interface Poi {
  id: string;
  lat: number;
  lon: number;
  kind: PoiKind;
  name: string | null;
  /** The brand's own site, when the tag carries one — the only logo source. */
  website: string | null;
  /**
   * The building's own outline, when the place is tagged ON the way that IS
   * the building rather than on a point inside it.
   *
   * Only a footprint can be painted: a cafe's node in an office block names a
   * suite, and painting the block would claim the whole building is a cafe.
   */
  footprint?: RoamPoint[];
  /**
   * Whether OpenStreetMap tags the outline as a BUILDING (`building=*`).
   *
   * An amenity on a way is often tagged on the GROUNDS rather than on the
   * building: `amenity=hospital` over a campus, `amenity=school` over its
   * playing fields. An outline like that is a plot, not a wall, and extruding it
   * stands a block in the street that crosses it.
   */
  building?: boolean;
  /** The footprint's own height, from `height` or `building:levels`. */
  height?: number;
  /** Where the footprint starts, from `min_height` / `building:min_level`. */
  minHeight?: number;
}

/** A tag in metres, accepting the shapes OpenStreetMap really carries. */
function tagMetres(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const found = /-?\d+(?:\.\d+)?/.exec(value);
  if (!found) {
    return null;
  }
  const metres = Number(found[0]);
  return Number.isFinite(metres) && metres >= 0 ? metres : null;
}

/**
 * How tall a footprint's own tags say it is, and where it starts.
 *
 * `height` is what a surveyed building carries; `building:levels` is the
 * storey count a mapper gave instead, priced at the same 3.2 m a level is
 * everywhere else on this page. A building that says nothing is NOT priced
 * here — `civicBuildingCollection` gives it a civic storey count, because a
 * hospital with no height tag is not a shed.
 */
export function footprintMetrics(tags: Record<string, string> | undefined): {
  height: number | null;
  minHeight: number;
} {
  if (!tags) {
    return { height: null, minHeight: 0 };
  }
  const levels = Number(tags['building:levels']);
  const height =
    tagMetres(tags['height']) ??
    (Number.isFinite(levels) && levels > 0 ? levels * 3.2 : null);
  const minLevels = Number(tags['building:min_level']);
  const minHeight =
    tagMetres(tags['min_height']) ??
    (Number.isFinite(minLevels) && minLevels > 0 ? minLevels * 3.2 : 0);
  return {
    height,
    minHeight: height !== null && minHeight >= height ? 0 : minHeight,
  };
}

/** A way's ring as drive coordinates, closed, or null when it is not a shape. */
function footprintOf(geometry: unknown): RoamPoint[] | null {
  if (!Array.isArray(geometry) || geometry.length < 3) {
    return null;
  }
  const points: RoamPoint[] = [];
  for (const raw of geometry) {
    const lat = Number((raw as { lat?: unknown })?.lat);
    const lon = Number((raw as { lon?: unknown })?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    points.push({ lat, lon });
  }
  if (points.length < 3) {
    return null;
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first.lat !== last.lat || first.lon !== last.lon) {
    points.push({ ...first });
  }
  return points;
}

/** The middle of a ring, which is where its badge goes. */
function ringCentre(points: readonly RoamPoint[]): RoamPoint {
  const count = Math.max(1, points.length - 1);
  let lat = 0;
  let lon = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    lat += points[index].lat;
    lon += points[index].lon;
  }
  return { lat: lat / count, lon: lon / count };
}

/** Whether a point is inside a ring: the test the car's own footprints use. */
function insideRing(point: RoamPoint, ring: readonly RoamPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (
      a.lat > point.lat !== b.lat > point.lat &&
      point.lon < ((b.lon - a.lon) * (point.lat - a.lat)) / (b.lat - a.lat) + a.lon
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Which place an OpenStreetMap thing is, or null when it is none of them.
 *
 * One rule for every read, so the query, the parser and the badges cannot
 * disagree about what a hospital is.
 */
export function poiKind(
  tags: Record<string, string> | undefined,
): PoiKind | null {
  if (!tags) {
    return null;
  }
  const amenity = (tags['amenity'] ?? '').trim().toLowerCase();
  switch (amenity) {
    case 'hospital':
      return 'hospital';
    case 'clinic':
    case 'doctors':
      return 'clinic';
    case 'pharmacy':
      return 'pharmacy';
    case 'school':
    case 'kindergarten':
      return 'school';
    case 'university':
    case 'college':
      return 'university';
    case 'place_of_worship':
      return 'church';
    case 'fire_station':
      return 'fire_station';
    case 'police':
      return 'police';
    case 'library':
      return 'library';
    case 'hotel':
    case 'hostel':
    case 'motel':
      return 'hotel';
    case 'fuel':
    case 'charging_station':
      return 'fuel';
    case 'restaurant':
      return 'restaurant';
    case 'cafe':
    case 'fast_food':
      return 'cafe';
    case 'bank':
      return 'bank';
    case 'supermarket':
    case 'convenience':
    case 'marketplace':
      return 'supermarket';
    case 'parking':
      return 'parking';
    case 'post_office':
      return 'post_office';
    case 'cinema':
    case 'theatre':
      return 'cinema';
    default:
      return null;
  }
}

/** The kinds a driver most needs to find, when a ring holds more than it keeps. */
const POI_PRIORITY: PoiKind[] = [
  'hospital',
  'fire_station',
  'police',
  'school',
  'university',
  'library',
  'pharmacy',
  'clinic',
  'church',
  'bank',
  'post_office',
  'fuel',
  'supermarket',
  'hotel',
  'parking',
  'restaurant',
  'cafe',
  'cinema',
];

/**
 * The places in an Overpass answer, nearest-to-notability first and capped.
 *
 * A way tagged as the place carries its own OUTLINE (`out tags geom`), which is
 * both the badge's position and the only thing a building can be painted from;
 * a node carries a point. Anything without a point, or with an amenity this
 * page has no glyph for, is not a place here.
 */
export function parsePois(payload: unknown): Poi[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const found: Poi[] = [];
  /** One entry per OSM feature, because a way answers twice: centre, outline. */
  const byFeature = new Map<string, Poi>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      center?: { lat?: unknown; lon?: unknown };
      geometry?: Array<{ lat?: unknown; lon?: unknown }>;
      tags?: Record<string, string>;
    };
    const kind = poiKind(row.tags);
    if (!kind) {
      continue;
    }
    const tags = row.tags ?? {};
    const footprint = footprintOf(row.geometry);
    const centre = footprint ? ringCentre(footprint) : null;
    const lat = centre
      ? centre.lat
      : Number.isFinite(row.lat)
        ? (row.lat as number)
        : Number.isFinite(row.center?.lat)
          ? (row.center?.lat as number)
          : null;
    const lon = centre
      ? centre.lon
      : Number.isFinite(row.lon)
        ? (row.lon as number)
        : Number.isFinite(row.center?.lon)
          ? (row.center?.lon as number)
          : null;
    if (lat === null || lon === null) {
      continue;
    }
    // A way answers TWICE (its centre and its geometry), so a feature is ONE
    // entry however many rows it produced — and the outline is the richer one,
    // because it is the only answer a building can be painted from.
    const id = String(row.id ?? `${kind}:${lat.toFixed(5)}:${lon.toFixed(5)}`);
    const featureKey = `${kind}:${id}`;
    const prior = byFeature.get(featureKey);
    if (prior) {
      prior.building = prior.building || Boolean(tags['building']);
      if (footprint && !prior.footprint) {
        prior.footprint = footprint;
        prior.lat = lat;
        prior.lon = lon;
        const measured = footprintMetrics(tags);
        if (measured.height !== null) {
          prior.height = measured.height;
        }
        prior.minHeight = measured.minHeight;
      }
      continue;
    }
    const poi: Poi = {
      id,
      lat,
      lon,
      kind,
      name: (tags['name'] ?? tags['brand'] ?? '').trim() || null,
      building: Boolean(tags['building']),
      website:
        (tags['website'] ?? tags['contact:website'] ?? tags['brand:website'] ?? '').trim() ||
        null,
    };
    if (footprint) {
      poi.footprint = footprint;
      const measured = footprintMetrics(tags);
      if (measured.height !== null) {
        poi.height = measured.height;
      }
      poi.minHeight = measured.minHeight;
    }
    byFeature.set(featureKey, poi);
  }
  // One place, however it was tagged: a hospital's node inside its own outline
  // is the hospital, and the OUTLINE is kept because only a footprint can be
  // painted. Footprints are considered first, so the richer entry survives.
  const candidates = [...byFeature.values()].sort(
    (a, b) => (b.footprint ? 1 : 0) - (a.footprint ? 1 : 0),
  );
  for (const poi of candidates) {
    const nearby = found.some(
      (kept) =>
        kept.kind === poi.kind &&
        ((kept.lat.toFixed(5) === poi.lat.toFixed(5) &&
          kept.lon.toFixed(5) === poi.lon.toFixed(5)) ||
          (kept.footprint ? insideRing(poi, kept.footprint) : false) ||
          (poi.footprint ? insideRing(kept, poi.footprint) : false)),
    );
    if (!nearby) {
      found.push(poi);
    }
  }
  found.sort(
    (a, b) =>
      POI_PRIORITY.indexOf(a.kind) - POI_PRIORITY.indexOf(b.kind) ||
      (a.name ?? '').localeCompare(b.name ?? ''),
  );
  return found.slice(0, POI_LIMIT);
}

/** The places of two rings, one entry per place. */
export function mergePois(existing: Poi[], incoming: Poi[]): Poi[] {
  const merged = new Map<string, Poi>(existing.map((poi) => [poi.id, poi]));
  for (const poi of incoming) {
    merged.set(poi.id, poi);
  }
  return [...merged.values()].slice(0, POI_LIMIT);
}

/**
 * The places as map data, each carrying the image its layer draws: a brand's
 * own mark when one was fetched, else the badge for its kind.
 */
export function poiCollection(
  pois: readonly Poi[],
  logos: ReadonlyMap<string, string> = new Map<string, string>(),
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: pois.map(
      (poi): Feature<Point> => ({
        type: 'Feature',
        properties: {
          id: poi.id,
          kind: poi.kind,
          label: POI_LABEL[poi.kind],
          name: poi.name ?? POI_LABEL[poi.kind],
          color: POI_COLOR[poi.kind],
          image: logos.get(poi.id) ?? `${POI_IMAGE_PREFIX}${poi.kind}`,
        },
        geometry: { type: 'Point', coordinates: [poi.lon, poi.lat] },
      }),
    ),
  };
}

/**
 * What is around the drive, in one line: `2 hospitals · 1 school`.
 *
 * The badges say it one building at a time; a tally is what tells a driver the
 * read found anything at all, and null keeps an empty street silent.
 */
export function poiSummary(pois: readonly Poi[]): string | null {
  if (!pois.length) {
    return null;
  }
  const counts = new Map<string, number>();
  for (const poi of pois) {
    const label = POI_LABEL[poi.kind];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([label, count]) => `${count} ${label.toLowerCase()}${count === 1 ? '' : 's'}`);
  return `${pois.length} place${pois.length === 1 ? '' : 's'} · ${parts.join(' · ')}`;
}

/** The brand's own host, from the website tag — nothing else is ever fetched. */
export function poiLogoHost(poi: Poi): string | null {
  const raw = poi.website?.trim();
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    return /\.[a-z]{2,}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** A brand's mark, served small: a favicon is the one logo a keyless read has. */
export function poiLogoUrl(host: string, size = 64): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=${size}`;
}

/**
 * One badge per place, drawn pixel by pixel so the scene ships no asset.
 *
 * A rounded plate with the brand colour, and a shape that reads at a glance:
 * a red cross on white for a hospital, a flame for a fire station, a cap for a
 * school. 44x44 so two of them fit on a phone's map without swallowing it.
 */
export function poiEmblemImage(kind: PoiKind): RgbaImage {
  const size = 44;
  const data = new Uint8ClampedArray(size * size * 4);
  const set = (
    x: number,
    y: number,
    rgba: [number, number, number, number],
  ) => {
    if (x < 0 || x >= size || y < 0 || y >= size) {
      return;
    }
    const at = (y * size + x) * 4;
    data[at] = rgba[0];
    data[at + 1] = rgba[1];
    data[at + 2] = rgba[2];
    data[at + 3] = rgba[3];
  };
  const box = (
    left: number,
    top: number,
    right: number,
    bottom: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        set(x, y, rgba);
      }
    }
  };
  const circle = (
    cx: number,
    cy: number,
    radius: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = cy - radius; y <= cy + radius; y += 1) {
      for (let x = cx - radius; x <= cx + radius; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) {
          set(x, y, rgba);
        }
      }
    }
  };
  const spec = POI_EMBLEM[kind];
  const plate: [number, number, number, number] = [spec.bg[0], spec.bg[1], spec.bg[2], 245];
  const ink: [number, number, number, number] = [spec.fg[0], spec.fg[1], spec.fg[2], 255];
  const edge: [number, number, number, number] = [248, 250, 252, 235];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      // A rounded corner: the square of the radius runs out past the plate.
      if (dx < 6 && dy < 6 && (6 - dx) ** 2 + (6 - dy) ** 2 > 36) {
        continue;
      }
      set(x, y, dx < 2 || dy < 2 ? edge : plate);
    }
  }
  if (spec.glyph === 'cross') {
    box(19, 10, 25, 34, ink);
    box(10, 19, 34, 25, ink);
  } else if (spec.glyph === 'flame') {
    circle(22, 27, 9, ink);
    box(19, 10, 25, 24, ink);
    box(15, 20, 19, 28, ink);
  } else if (spec.glyph === 'star') {
    circle(22, 22, 8, ink);
    box(20, 8, 24, 36, ink);
    box(8, 20, 36, 24, ink);
  } else if (spec.glyph === 'cap') {
    box(9, 20, 35, 26, ink);
    box(14, 11, 30, 20, ink);
    box(30, 26, 33, 36, ink);
  } else if (spec.glyph === 'book') {
    box(10, 12, 19, 32, ink);
    box(20, 12, 29, 32, ink);
    box(30, 12, 34, 32, ink);
  } else if (spec.glyph === 'bed') {
    box(8, 18, 13, 32, ink);
    box(8, 26, 36, 32, ink);
    box(14, 20, 24, 26, ink);
  } else if (spec.glyph === 'pump') {
    box(12, 10, 26, 34, ink);
    box(26, 14, 31, 19, ink);
    box(26, 19, 35, 23, ink);
    box(16, 14, 22, 21, plate);
  } else if (spec.glyph === 'fork') {
    box(16, 8, 19, 20, ink);
    box(21, 8, 24, 20, ink);
    box(26, 8, 29, 20, ink);
    box(20, 20, 25, 36, ink);
  } else if (spec.glyph === 'columns') {
    box(8, 16, 36, 21, ink);
    box(11, 23, 15, 34, ink);
    box(20, 23, 24, 34, ink);
    box(29, 23, 33, 34, ink);
    box(8, 34, 36, 38, ink);
  } else if (spec.glyph === 'cart') {
    box(8, 12, 14, 16, ink);
    box(12, 16, 34, 28, ink);
    circle(16, 33, 3, ink);
    circle(29, 33, 3, ink);
  } else if (spec.glyph === 'p') {
    box(16, 10, 20, 36, ink);
    box(20, 10, 28, 14, ink);
    box(24, 14, 28, 22, ink);
    box(20, 22, 28, 26, ink);
  } else if (spec.glyph === 'envelope') {
    box(9, 15, 35, 18, ink);
    box(9, 28, 35, 31, ink);
    box(9, 15, 12, 31, ink);
    box(32, 15, 35, 31, ink);
    box(19, 20, 25, 26, ink);
  } else {
    // A cinema: a screen inside a film strip.
    box(9, 12, 35, 32, ink);
    box(12, 15, 32, 29, plate);
    box(14, 18, 30, 26, ink);
  }
  return { width: size, height: size, data };
}

// ---------------------------------------------------------------------------
// What the buildings ARE, painted: a wall a driver can read from the road
// ---------------------------------------------------------------------------

/**
 * The kinds whose BUILDING is what a driver is looking for, walled rather than
 * badged.
 *
 * A hospital's outline painted white with red crosses says what the building
 * is from half a block away, where a 44 px badge on its roof says it only once
 * the driver is under it. The list is deliberately the places a person would
 * cross a street FOR; a cafe is a shopfront, not a civic wall.
 */
export const CIVIC_KINDS: PoiKind[] = [
  'hospital',
  'clinic',
  'pharmacy',
  'school',
  'university',
  'church',
  'fire_station',
  'police',
  'library',
  'hotel',
  'bank',
  'supermarket',
  'post_office',
  'cinema',
];

/** The GeoJSON source the painted footprints live in. */
export const CIVIC_SOURCE = 'drive-civic-buildings';
export const CIVIC_IMAGE_PREFIX = 'drive-civic-';
export const CIVIC_LAYER_PREFIX = 'drive-civic-walls-';
export const CIVIC_ROOF_LAYER = 'drive-civic-roofs';
/**
 * How far above the basemap's own wall the paint stands.
 *
 * The two extrusions share a footprint, so the paint has to clear the wall it
 * covers or the basemap's colour wins the depth test at every pixel. 0.3 m is
 * under a storey: nothing gains a floor and the roof cap still sits above it.
 */
export const CIVIC_TOP_M = 0.3;
/**
 * The largest outline a civic wall may be painted from, in square metres —
 * unless OpenStreetMap says the outline itself is a building.
 *
 * An `amenity=hospital` way is usually the CAMPUS (see `Poi.building`), and a
 * wall extruded over one covers whatever street crosses it: measured on the
 * bench 2026-12-08, Landakotsspítali's 7,245 m² grounds were drawn across the
 * driven street in Reykjavík — a block in the middle of the road, and a wall in
 * the collision layers the car stopped dead at. A single civic building is well
 * under this; a plot, a car park or playing fields are well over.
 */
export const CIVIC_FOOTPRINT_MAX_M2 = 3000;
/** A civic building tagged with no height is a hall, not a shed. */
export const CIVIC_DEFAULT_HEIGHT_M = 11;

export function civicImageId(kind: PoiKind): string {
  return `${CIVIC_IMAGE_PREFIX}${kind}`;
}

export function civicLayerId(kind: PoiKind): string {
  return `${CIVIC_LAYER_PREFIX}${kind}`;
}

export function isCivicKind(kind: PoiKind): boolean {
  return CIVIC_KINDS.includes(kind);
}

/**
 * A wall is not a badge: stone washed with the kind's own badge colour.
 *
 * MEASURED, and the first cut was wrong: blending 62 % of the badge colour into
 * white left a hospital's stone at 251 and the grain below (a +/-7 % blend) with
 * under a third of a channel to move in, so a 128 px tile came out with TEN
 * distinct tones in 16 384 pixels — a white sheet with windows on it, which at
 * 32 m a repeat reads as a flat wall. The stone stops short of white on purpose
 * (238 here) so courses, shadow and grain all have somewhere to go, and it is
 * still pale enough that `pale` (r,g,b all over 200/200/190) is most of the
 * tile, which is what makes a hospital read from across the street.
 */
function civicWallColour(spec: EmblemSpec, night: boolean): GroundRgb {
  const stone = groundBlend(spec.bg, [222, 216, 206], 0.55);
  return night ? groundBlend(stone, [8, 10, 14], 0.66) : stone;
}

/** After dark the emblem stays a lit sign rather than a painted one. */
function civicInk(spec: EmblemSpec, night: boolean): GroundRgb {
  return night ? groundBlend(spec.fg, [255, 255, 255], 0.3) : spec.fg;
}

/** Whether a sampled plate pixel is the emblem's GLYPH rather than its field. */
function isEmblemInk(sampled: GroundRgb, fg: readonly number[]): boolean {
  return (
    Math.abs(sampled[0] - fg[0]) +
      Math.abs(sampled[1] - fg[1]) +
      Math.abs(sampled[2] - fg[2]) <
    90
  );
}

/**
 * One wall tile for a kind: stone courses, a window row, and the kind's own
 * emblem repeated across the facade.
 *
 * Sized by MapLibre's own pattern arithmetic, not by eye: a 128 px image covers
 * `128 * pixelsToTileUnits * ...` — MEASURED from `fill_extrusion_pattern.
 * vertex.glsl` (`pos.y = elevation * u_height_factor`, `u_height_factor =
 * -2^z/512/8`) and `get_pattern_pos`, which divides by the image's pixel size:
 * at z18 the tile repeats every **32 m** in both directions (4 px per metre).
 * So a 64 px cell is a 16 m square of wall, its three windows are 3 m each, and
 * the 20 px emblem plate is a 5 m sign — a cross a driver reads from across the
 * street.
 *
 * The tile is OPAQUE (a wall is not a decal) and every mark is deterministic,
 * so a street looks the same on every load. At night the stone darkens, the
 * glyph stays lit, and a fixed subset of windows warm up.
 */
export function civicWallImage(kind: PoiKind, night = false): RgbaImage {
  const size = 128;
  const cell = 64;
  const data = new Uint8ClampedArray(size * size * 4);
  const spec = POI_EMBLEM[kind];
  const emblem = poiEmblemImage(kind);
  const wall = civicWallColour(spec, night);
  const nightInk = civicInk(spec, night);
  const mortar: GroundRgb = night ? [10, 12, 16] : [96, 96, 100];
  const glass: GroundRgb = night ? [22, 28, 40] : [44, 58, 74];
  const litGlass: GroundRgb = [255, 216, 152];
  for (let y = 0; y < size; y += 1) {
    const cy = y % cell;
    for (let x = 0; x < size; x += 1) {
      const cx = x % cell;
      const grain = groundNoise(x, y, 8, 53) * 0.6 + groundHash(71, x, y) * 0.4;
      // Two-sided on purpose: above the middle the stone catches light, below it
      // falls into its own shadow. A one-sided blend toward white can only move
      // a pale wall by a couple of levels, which is the flat tile the unit test
      // caught. Kept small so the wall stays a wall rather than a wash.
      const shift = grain - 0.5;
      let colour = groundBlend(
        wall,
        shift >= 0 ? [255, 255, 255] : night ? [4, 6, 10] : [64, 62, 58],
        Math.abs(shift) * (shift >= 0 ? 0.22 : 0.3),
      );
      // Stone courses every 2 m: a mortar shadow and the lip under it.
      if (cy % 8 === 0) {
        colour = groundBlend(colour, mortar, 0.22);
      } else if (cy % 8 === 1) {
        colour = groundBlend(colour, night ? wall : [255, 255, 255], night ? 0.12 : 0.18);
      }
      // One row of three 3 m windows per 16 m cell, warm after dark.
      if (cy >= 6 && cy < 17) {
        for (let slot = 0; slot < 3; slot += 1) {
          const left = 5 + slot * 19;
          if (cx >= left && cx < left + 13) {
            const frame =
              cx === left || cx === left + 12 || cy === 6 || cy === 16;
            const warm =
              night &&
              groundHash(97, ((x / cell) | 0) * 8 + slot, (y / cell) | 0) < 0.55;
            colour = frame
              ? groundBlend(wall, mortar, 0.5)
              : warm
                ? litGlass
                : glass;
          }
        }
      }
      const at = (y * size + x) * 4;
      data[at] = colour[0];
      data[at + 1] = colour[1];
      data[at + 2] = colour[2];
      data[at + 3] = 255;
    }
  }
  // The emblem, one 5 m plate centred in each cell. Nearest-neighbour on
  // purpose: the badge's own palette and glyph are the one source of truth, so
  // a hospital's cross is the SAME red the badge on its roof uses.
  const plate = 20;
  const cells = size / cell;
  for (let row = 0; row < cells; row += 1) {
    for (let col = 0; col < cells; col += 1) {
      const left = col * cell + (cell - plate) / 2;
      const top = row * cell + 30;
      for (let py = 0; py < plate; py += 1) {
        const sy = Math.min(emblem.height - 1, Math.floor((py * emblem.height) / plate));
        for (let px = 0; px < plate; px += 1) {
          const sx = Math.min(emblem.width - 1, Math.floor((px * emblem.width) / plate));
          const source = (sy * emblem.width + sx) * 4;
          const alpha = (emblem.data[source + 3] ?? 0) / 255;
          if (alpha < 0.05) {
            continue;
          }
          const sampled: GroundRgb = [
            emblem.data[source],
            emblem.data[source + 1],
            emblem.data[source + 2],
          ];
          // A night plate is dimmed EXCEPT its glyph, so the sign still reads.
          const paint: GroundRgb = night
            ? isEmblemInk(sampled, spec.fg)
              ? nightInk
              : groundBlend(sampled, [6, 8, 12], 0.6)
            : sampled;
          const at = ((top + py) * size + left + px) * 4;
          data[at] = (data[at] ?? 0) * (1 - alpha) + paint[0] * alpha;
          data[at + 1] = (data[at + 1] ?? 0) * (1 - alpha) + paint[1] * alpha;
          data[at + 2] = (data[at + 2] ?? 0) * (1 - alpha) + paint[2] * alpha;
          data[at + 3] = 255;
        }
      }
    }
  }
  return { width: size, height: size, data };
}

/**
 * The painted footprints as map data: one polygon per civic building that HAS
 * one.
 *
 * A place tagged on a node is not here, and that is the honest answer — a
 * badge marks a suite, and only an outline says the building is the place. A
 * footprint with no height tag is given `CIVIC_DEFAULT_HEIGHT_M` so the wall
 * is a building rather than a kerb.
 */
export function civicBuildingCollection(pois: readonly Poi[]): FeatureCollection<Polygon> {
  const features: Array<Feature<Polygon>> = [];
  for (const poi of pois) {
    if (!poi.footprint || !isCivicKind(poi.kind) || poi.footprint.length < 3) {
      continue;
    }
    // Grounds, not a building: see `CIVIC_FOOTPRINT_MAX_M2`. A tagged building
    // keeps its wall however big it is; an untagged plot only if it could BE a
    // building.
    if (!poi.building && ringAreaM2(poi.footprint) > CIVIC_FOOTPRINT_MAX_M2) {
      continue;
    }
    const ring: Array<[number, number]> = poi.footprint.map((point) => [point.lon, point.lat]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      ring.push([first[0], first[1]]);
    }
    if (ring.length < 4) {
      continue;
    }
    features.push({
      type: 'Feature',
      properties: {
        id: poi.id,
        kind: poi.kind,
        label: POI_LABEL[poi.kind],
        name: poi.name ?? POI_LABEL[poi.kind],
        height: poi.height ?? CIVIC_DEFAULT_HEIGHT_M,
        minHeight: poi.minHeight ?? 0,
      },
      geometry: { type: 'Polygon', coordinates: [ring] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * What the map is really painting, as `hospital:1,school:2`.
 *
 * The component answers with the kinds whose LAYER read back as this page's
 * own pattern — a tally of the collection would claim a hospital the map never
 * drew. Kinds are ordered by `CIVIC_KINDS`, so the string is stable.
 */
export function civicKindTally(
  collection: FeatureCollection<Polygon>,
  only?: readonly PoiKind[],
): string {
  const counts = new Map<string, number>();
  for (const feature of collection.features) {
    const kind = feature.properties?.['kind'] as string | undefined;
    if (!kind || (only && !only.includes(kind as PoiKind))) {
      continue;
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return CIVIC_KINDS.filter((kind) => counts.has(kind))
    .map((kind) => `${kind}:${counts.get(kind)}`)
    .join(',');
}

// ---------------------------------------------------------------------------
// The overhead inset: the same road, drawn small, under the corner of the map
// ---------------------------------------------------------------------------

export const OVERHEAD = {
  /** The SVG is square, in its own viewBox units. */
  size: 150,
  /** How much ground the inset shows around the car. */
  radiusM: 220,
  /** A short street is not zoomed into a blur: this much ground at least. */
  minRadiusM: 70,
  /** Room for the car marker at the edge. */
  pad: 14,
  maxDots: 40,
} as const;

export interface OverheadDot {
  x: number;
  y: number;
  color: string;
  /** What the dot is, so the legend under the inset can name it. */
  kind: PoiKind;
}

export interface OverheadView {
  /** The viewBox is `0 0 size size`. */
  size: number;
  /** The road as an SVG path, `M … L …`; empty when no point is in range. */
  path: string;
  car: { x: number; y: number };
  dots: OverheadDot[];
}

/**
 * The road around the car, seen from above and turned so the car faces UP.
 *
 * The camera map is a chase view through a windscreen; a driver still needs to
 * know what the next two blocks do, which is a question only a plan view can
 * answer. This is that inset: the same route points, in metres from the car,
 * rotated by the heading and scaled into a square, with the places it read as
 * dots. It is pure so the projection is pinned without a map.
 */
export function overheadView(
  route: readonly { lat: number; lon: number }[],
  lat: number,
  lon: number,
  bearing: number,
  pois: readonly { lat: number; lon: number; kind: PoiKind }[] = [],
  size: number = OVERHEAD.size,
): OverheadView | null {
  if (!route.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const angle = toRadians(Number.isFinite(bearing) ? bearing : 0);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  // Metres from the car, then turned so the heading points up the inset.
  const toScreen = (atLat: number, atLon: number): { x: number; y: number } => {
    const north = (atLat - lat) * CITY.metresPerDegree;
    const east = (atLon - lon) * CITY.metresPerDegree * cosLat;
    return { x: east * cos - north * sin, y: -(north * cos + east * sin) };
  };
  const window: { x: number; y: number }[] = [];
  let far = 0;
  for (const point of route) {
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      continue;
    }
    const screen = toScreen(point.lat, point.lon);
    const away = Math.hypot(screen.x, screen.y);
    if (away > OVERHEAD.radiusM) {
      continue;
    }
    window.push(screen);
    far = Math.max(far, away);
  }
  const dots: OverheadDot[] = [];
  for (const poi of pois) {
    const screen = toScreen(poi.lat, poi.lon);
    if (Math.hypot(screen.x, screen.y) > OVERHEAD.radiusM) {
      continue;
    }
    dots.push({ x: screen.x, y: screen.y, color: POI_COLOR[poi.kind], kind: poi.kind });
    if (dots.length >= OVERHEAD.maxDots) {
      break;
    }
  }
  const car = { x: size / 2, y: size / 2 };
  if (!window.length) {
    return { size, path: '', car, dots: [] };
  }
  const scale = (size / 2 - OVERHEAD.pad) / Math.max(OVERHEAD.minRadiusM, far);
  const place = (screen: { x: number; y: number }) => ({
    x: car.x + screen.x * scale,
    y: car.y + screen.y * scale,
  });
  const path = window
    .map(place)
    .map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ');
  return {
    size,
    path,
    car,
    dots: dots.map((dot) => ({ ...place(dot), color: dot.color, kind: dot.kind })),
  };
}

/**
 * The kinds the plan view is actually drawing, for the legend under it.
 *
 * Read from the DOTS rather than from the whole POI list on purpose: the inset
 * only draws places inside its own window, and a legend naming a hospital two
 * kilometres away would promise something the picture does not show. Most
 * common first, so a downtown corner reads `Hospital · Cafe · Bank` rather than
 * in whatever order the query happened to answer.
 */
export function overheadLegend(
  view: OverheadView,
  max = 4,
): { kind: PoiKind; label: string; color: string; count: number }[] {
  const counts = new Map<PoiKind, number>();
  for (const dot of view.dots) {
    counts.set(dot.kind, (counts.get(dot.kind) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(
      (a, b) =>
        b[1] - a[1] ||
        POI_PRIORITY.indexOf(a[0]) - POI_PRIORITY.indexOf(b[0]) ||
        POI_LABEL[a[0]].localeCompare(POI_LABEL[b[0]]),
    )
    .slice(0, Math.max(0, max))
    .map(([kind, count]) => ({
      kind,
      label: POI_LABEL[kind],
      color: POI_COLOR[kind],
      count,
    }));
}

interface OverpassWay {
  tags?: Record<string, string>;
  geometry?: { lat?: number; lon?: number }[];
}

const armLength = (points: RoamPoint[]): number => {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    total += haversineMetres(previous.lat, previous.lon, current.lat, current.lon);
  }
  return total;
};

/** The first `maxMetres` of a road, so a long way cannot become a day's drive. */
export function trimToMetres(points: RoamPoint[], maxMetres: number): RoamPoint[] {
  const out: RoamPoint[] = [];
  let total = 0;
  for (const point of points) {
    const last = out[out.length - 1];
    if (last) {
      total += haversineMetres(last.lat, last.lon, point.lat, point.lon);
      if (total > maxMetres) {
        break;
      }
    }
    out.push(point);
  }
  return out;
}

/**
 * The nearest drivable way's LONGER arm from its nearest node.
 *
 * A way is a line, and the point asked about can sit anywhere along it: driving
 * from the nearest node to the further end is a real drive that starts where the
 * person is, where taking the whole way would start the car at a corner they
 * never asked for.
 */
function armFromNearest(
  points: RoamPoint[],
  nearest: number,
): { points: RoamPoint[] } {
  const forward = points.slice(nearest);
  const backward = points.slice(0, nearest + 1).reverse();
  const arm = armLength(forward) >= armLength(backward) ? forward : backward;
  return { points: trimToMetres(arm, FREE_ROAM.maxMetres) };
}

/** Every drivable way in an Overpass answer, as geometry the stitch can walk. */
function drivableWays(payload: unknown): Joinable[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements)) {
    return [];
  }
  const ways: Joinable[] = [];
  for (const raw of elements) {
    const way = raw as OverpassWay;
    const highway = (way.tags?.['highway'] ?? '').toLowerCase();
    if (!DRIVABLE.has(highway) || !Array.isArray(way.geometry)) {
      continue;
    }
    const points: RoamPoint[] = [];
    for (const entry of way.geometry) {
      if (typeof entry?.lat === 'number' && typeof entry?.lon === 'number') {
        points.push({ lat: entry.lat, lon: entry.lon });
      }
    }
    if (points.length >= 2) {
      ways.push({ points, way });
    }
  }
  return ways;
}

/**
 * The road to roam from an Overpass answer, or null when it holds none.
 *
 * Pure so the wire can be pinned with a fixture instead of a network call: an
 * Overpass failure is a `remark` and no elements, a way that is a footway is
 * not a road, and an unreadable body is nothing rather than a guess.
 */
export function parseOverpassRoad(
  payload: unknown,
  lat: number,
  lon: number,
): RoamRoad | null {
  const ways = drivableWays(payload);
  if (!ways.length) {
    return null;
  }
  interface Candidate extends Joinable {
    nearest: number;
    distance: number;
    armM: number;
  }
  const candidates: Candidate[] = ways.map((way) => {
    let nearest = 0;
    let distance = Infinity;
    way.points.forEach((point, index) => {
      const away = haversineMetres(lat, lon, point.lat, point.lon);
      if (away < distance) {
        distance = away;
        nearest = index;
      }
    });
    const forward = way.points.slice(nearest);
    const backward = way.points.slice(0, nearest + 1).reverse();
    const armM = Math.max(armLength(forward), armLength(backward));
    return { ...way, nearest, distance, armM };
  });
  // Start on a road you are actually near: the wider ring is what makes the
  // drive LONG (it supplies the next blocks to stitch), not a reason to begin
  // a block away from the point typed. So the near ways are considered first,
  // and within them the drivable-length ones; only when nothing is near does
  // the ring's nearest road win, and `roamNote` then says how far away it is.
  const near = candidates.filter((entry) => entry.distance <= FREE_ROAM.nearM);
  const base = near.length ? near : candidates;
  const usable = base.filter((entry) => entry.armM >= FREE_ROAM.minArmM);
  const pool = usable.length ? usable : base;
  pool.sort((a, b) => a.distance - b.distance || b.armM - a.armM);
  const best = pool[0];
  const name = (best.way.tags?.['name'] ?? '').trim() || null;
  const highway = (best.way.tags?.['highway'] ?? '').trim().toLowerCase() || null;
  const start = armFromNearest(best.points, best.nearest);
  const stitched = stitchRoad(
    start.points,
    candidates,
    [{ fromM: 0, name, highway }],
    new Set<Joinable>([best]),
  );
  const trimmed = trimToMetres(stitched.points, FREE_ROAM.maxMetres);
  const distanceM = armLength(trimmed);
  // The furniture and the crossing ways are read once, and the drive's OWN
  // names are excluded from the junctions: a blade naming the street it stands
  // on says nothing a driver cannot see.
  const furniture = parseStreetFurniture(payload);
  const ownNames = new Set(stitched.segments.map((segment) => streetNameKey(segment.name)));
  return {
    name,
    highway,
    points: trimmed,
    distanceM,
    // A street the trim cut off before it began never runs along this drive,
    // so it is not named on the page.
    segments: stitched.segments.filter((segment) => segment.fromM < distanceM),
    startDistanceM: best.distance,
    furniture,
    pois: parsePois(payload),
    green: parseGreenAreas(payload),
    // The junctions name the streets that cross this one, and the exits are the
    // freeway's own numbered junctions — both read from the same answer, so a
    // sign can never name a place the drive does not pass.
    intersections: parseIntersections(payload, trimmed, furniture, ownNames),
    exits: parseExits(payload, trimmed),
  };
}

/** Anything a road can continue into: a way's own geometry, with its tags. */
interface Joinable {
  points: RoamPoint[];
  way: { tags?: Record<string, string> };
}

const angleDelta = (a: number, b: number): number => {
  const diff = Math.abs((((a - b) % 360) + 360) % 360);
  return diff > 180 ? 360 - diff : diff;
};

/**
 * The next way along from the end of what has been driven, if one joins it.
 *
 * OSM splits a street into a way per block, so a downtown roam is a chain of
 * them; and a street is not the only thing at a junction. Two rules, in order:
 * while a way with the SAME name carries on, only same-named ways are
 * considered — a junction is where the road you are on bends, and leaving the
 * avenue because a cross street happens to be straighter is how a roam stops
 * being a drive. When nothing named carries on, the straightest continuation
 * wins, whatever it is called: a road changes name at a town line or an
 * intersection and is still the road.
 */
function nextArm(
  points: RoamPoint[],
  candidates: Joinable[],
  used: Set<Joinable>,
  name: string | null,
): { candidate: Joinable; arm: RoamPoint[] } | null {
  const end = points[points.length - 1];
  if (!end) {
    return null;
  }
  const heading =
    points.length >= 2
      ? bearingBetween(
          points[points.length - 2].lat,
          points[points.length - 2].lon,
          end.lat,
          end.lon,
        )
      : 0;
  interface Option {
    candidate: Joinable;
    arm: RoamPoint[];
    score: number;
    sameName: boolean;
  }
  const options: Option[] = [];
  for (const candidate of candidates) {
    if (used.has(candidate)) {
      continue;
    }
    let join = -1;
    let joinDistance = Infinity;
    candidate.points.forEach((point, at) => {
      const away = haversineMetres(end.lat, end.lon, point.lat, point.lon);
      if (away < joinDistance) {
        joinDistance = away;
        join = at;
      }
    });
    if (join < 0 || joinDistance > FREE_ROAM.joinM) {
      continue;
    }
    const forward = candidate.points.slice(join);
    const backward = candidate.points.slice(0, join + 1).reverse();
    const sameName =
      !!name && (candidate.way.tags?.['name'] ?? '').trim() === name;
    for (const arm of [forward, backward]) {
      if (arm.length < 2) {
        continue;
      }
      const turn = angleDelta(
        heading,
        bearingBetween(arm[0].lat, arm[0].lon, arm[1].lat, arm[1].lon),
      );
      // A further ring contains the way just driven, so its arms include the
      // one pointing back: a U-turn is not the road carrying on, and stitching
      // it would drive the same metres twice.
      if (turn > FREE_ROAM.maxTurnDeg) {
        continue;
      }
      options.push({
        candidate,
        arm,
        sameName,
        score: turn + (sameName ? 0 : FREE_ROAM.otherNamePenalty),
      });
    }
  }
  if (!options.length) {
    return null;
  }
  const named = options.filter((option) => option.sameName);
  const pool = named.length ? named : options;
  pool.sort((a, b) => a.score - b.score);
  return { candidate: pool[0].candidate, arm: pool[0].arm };
}

function stitchRoad(
  start: RoamPoint[],
  candidates: Joinable[],
  segments: RoamSegment[],
  used: Set<Joinable>,
): { points: RoamPoint[]; segments: RoamSegment[] } {
  const points = start.slice();
  for (
    let step = 0;
    step < FREE_ROAM.maxWays && armLength(points) < FREE_ROAM.maxMetres;
    step += 1
  ) {
    // The street being driven NOW, so a road that has already been renamed is
    // followed by its new name rather than the one the drive started on.
    const current = segments[segments.length - 1];
    const joined = nextArm(points, candidates, used, current.name);
    if (!joined) {
      break;
    }
    used.add(joined.candidate);
    const joinedName =
      (joined.candidate.way.tags?.['name'] ?? '').trim() || null;
    if (joinedName !== current.name) {
      segments.push({
        fromM: armLength(points),
        name: joinedName,
        highway:
          (joined.candidate.way.tags?.['highway'] ?? '').trim().toLowerCase() || null,
      });
    }
    points.push(...joined.arm.slice(1));
  }
  return { points, segments };
}

/**
 * Continue a roam from its own end into a further Overpass answer.
 *
 * The first ring reaches ~400 m; a downtown avenue runs for kilometres, so the
 * page asks again around the point the drive has reached. The ways just driven
 * come back in that answer as NEW objects (identity cannot exclude them), so
 * the stitch refuses anything that turns further than `maxTurnDeg`.
 */
export function extendRoad(road: RoamRoad, payload: unknown): RoamRoad | null {
  if (road.points.length < 2) {
    return null;
  }
  const ways = drivableWays(payload);
  if (!ways.length) {
    return null;
  }
  const segments: RoamSegment[] = road.segments.length
    ? road.segments.slice()
    : [{ fromM: 0, name: road.name, highway: road.highway }];
  const stitched = stitchRoad(road.points.slice(), ways, segments, new Set<Joinable>());
  if (stitched.points.length <= road.points.length) {
    return null;
  }
  const trimmed = trimToMetres(stitched.points, FREE_ROAM.maxMetres);
  const distanceM = armLength(trimmed);
  const furniture = mergeFurniture(road.furniture ?? [], parseStreetFurniture(payload));
  const ownNames = new Set(stitched.segments.map((segment) => streetNameKey(segment.name)));
  return {
    name: road.name,
    highway: road.highway,
    points: trimmed,
    distanceM,
    segments: stitched.segments.filter((segment) => segment.fromM < distanceM),
    startDistanceM: road.startDistanceM,
    furniture,
    pois: mergePois(road.pois ?? [], parsePois(payload)),
    green: mergeGreen(road.green ?? [], parseGreenAreas(payload)),
    // A ring's answer carries the crossings and exits AROUND its own centre, so
    // the earlier rings' rows are kept: a sign built from the first block is
    // still a place this drive passes.
    intersections: mergeIntersections(
      road.intersections ?? [],
      parseIntersections(payload, trimmed, furniture, ownNames),
    ),
    exits: mergeExits(road.exits ?? [], parseExits(payload, trimmed)),
  };
}

function mergeFurniture(
  existing: StreetFurniture[],
  incoming: StreetFurniture[],
): StreetFurniture[] {
  const merged = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------------------
// The green around the road: parks and verges with grass, and the trees in them
// ---------------------------------------------------------------------------

/**
 * A street is not only buildings and props: OpenStreetMap knows which ground is
 * PARK, and a park is the one place a chase camera reads as landscape rather
 * than as geometry. `leisure` and `landuse` are two vocabularies for the same
 * thing — a park in one is a meadow in the other — so both are read and folded
 * onto one closed set.
 */
export const GREEN_SOURCE = 'drive-green';
export const PARK_TREE_SOURCE = 'drive-park-trees';
export const SHELTER_SOURCE = 'drive-bus-shelters';

export type GreenKind = 'park' | 'garden' | 'playground' | 'grass' | 'forest';

export const GREEN_KINDS: GreenKind[] = ['park', 'garden', 'playground', 'grass', 'forest'];

export const GREEN_LABEL: Record<GreenKind, string> = {
  park: 'Park',
  garden: 'Garden',
  playground: 'Playground',
  grass: 'Grass',
  forest: 'Trees',
};

/** Grass tints, so a park is not the same green as a roadside verge. */
export const GREEN_COLOR: Record<GreenKind, string> = {
  park: '#3f7f43',
  garden: '#4f8f52',
  playground: '#5c8f4a',
  grass: '#6b8f4e',
  forest: '#2f6b39',
};

/** A ring one green may carry: a park boundary is 40-400 nodes and 64 is plenty. */
export const GREEN_RING_MAX = 64;
/** Greens one roam keeps, largest first — a ring holds hundreds of verges. */
export const GREEN_LIMIT = 24;
/** Anything under this is a strip of paint, not a green worth drawing. */
export const GREEN_MIN_M2 = 25;

/** Trees one park may carry, and the whole street, and their grid spacing. */
export const PARK_TREES_PER_PARK = 28;
export const PARK_TREE_LIMIT = 96;
export const PARK_TREE_SPACING_M = 18;

export interface GreenArea {
  id: string;
  kind: GreenKind;
  name: string | null;
  /** The boundary, closed (last point equals the first), lat/lon. */
  ring: RoamPoint[];
}

/** A tree the page scatters into a green, with its own size. */
export interface ParkTree {
  lat: number;
  lon: number;
  kind: GreenKind;
  heightM: number;
  /** The crown's radius, in metres. */
  crownM: number;
}

/**
 * Which green an OpenStreetMap way is, or null when it is none of them.
 *
 * One rule for every read, so the query, the parser and the paint cannot
 * disagree about what a park is. A `nature_reserve` and a `forest` are both
 * held as `forest` because the page reads them the same way: a dark canopy.
 */
export function greenKind(tags: Record<string, string> | undefined): GreenKind | null {
  if (!tags) {
    return null;
  }
  const leisure = (tags['leisure'] ?? '').trim().toLowerCase();
  if (leisure === 'park') {
    return 'park';
  }
  if (leisure === 'garden') {
    return 'garden';
  }
  if (leisure === 'playground') {
    return 'playground';
  }
  if (leisure === 'village_green') {
    return 'grass';
  }
  if (leisure === 'nature_reserve') {
    return 'forest';
  }
  const landuse = (tags['landuse'] ?? '').trim().toLowerCase();
  if (
    landuse === 'grass' ||
    landuse === 'meadow' ||
    landuse === 'village_green' ||
    landuse === 'recreation_ground'
  ) {
    return 'grass';
  }
  if (landuse === 'forest') {
    return 'forest';
  }
  return null;
}

/** A ring's area in square metres, by the shoelace on a local flat-earth grid. */
export function ringAreaM2(ring: readonly RoamPoint[]): number {
  if (ring.length < 3) {
    return 0;
  }
  const origin = ring[0];
  const cosLat = Math.max(0.01, Math.cos(toRadians(origin.lat)));
  const x = (lon: number) => (lon - origin.lon) * CITY.metresPerDegree * cosLat;
  const y = (lat: number) => (lat - origin.lat) * CITY.metresPerDegree;
  let sum = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const current = ring[index];
    const next = ring[(index + 1) % ring.length];
    sum += x(current.lon) * y(next.lat) - x(next.lon) * y(current.lat);
  }
  return Math.abs(sum) / 2;
}

/**
 * The greens in an Overpass answer, largest first and capped.
 *
 * `out tags geom` gives a way its nodes, so the boundary is the polygon itself
 * and nothing is invented: a ring under `GREEN_MIN_M2` is a painted verge, a
 * way with no usable geometry is not a green, and a long boundary is sampled
 * down to `GREEN_RING_MAX` points because the fill does not need more.
 */
export function parseGreenAreas(payload: unknown): GreenArea[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const raw = (payload as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: GreenArea[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const row = value as {
      type?: unknown;
      id?: unknown;
      tags?: Record<string, string>;
      geometry?: { lat?: unknown; lon?: unknown }[];
    };
    if (row.type !== 'way' || !Array.isArray(row.geometry)) {
      continue;
    }
    const kind = greenKind(row.tags);
    if (!kind) {
      continue;
    }
    const points: RoamPoint[] = [];
    for (const entry of row.geometry) {
      if (typeof entry?.lat === 'number' && typeof entry?.lon === 'number') {
        points.push({ lat: entry.lat, lon: entry.lon });
      }
    }
    if (points.length < 3) {
      continue;
    }
    const first = points[0];
    const last = points[points.length - 1];
    if (first.lat !== last.lat || first.lon !== last.lon) {
      points.push({ lat: first.lat, lon: first.lon });
    }
    const step = Math.ceil(points.length / GREEN_RING_MAX);
    let ring = points;
    if (step > 1) {
      ring = points.filter((_, index) => index % step === 0);
      const head = ring[ring.length - 1];
      if (!head || head.lat !== first.lat || head.lon !== first.lon) {
        ring.push({ lat: first.lat, lon: first.lon });
      }
    }
    if (ring.length < 4 || ringAreaM2(ring) < GREEN_MIN_M2) {
      continue;
    }
    const id = String(row.id ?? `${kind}:${first.lat.toFixed(5)}:${first.lon.toFixed(5)}`);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const tags = row.tags ?? {};
    out.push({
      id,
      kind,
      name: (tags['name'] ?? '').trim() || null,
      ring,
    });
  }
  out.sort((a, b) => ringAreaM2(b.ring) - ringAreaM2(a.ring) || a.id.localeCompare(b.id));
  return out.slice(0, GREEN_LIMIT);
}

/** The greens of two rings, one entry per green. */
export function mergeGreen(existing: GreenArea[], incoming: GreenArea[]): GreenArea[] {
  const merged = new Map<string, GreenArea>(existing.map((area) => [area.id, area]));
  for (const area of incoming) {
    merged.set(area.id, area);
  }
  return [...merged.values()]
    .sort((a, b) => ringAreaM2(b.ring) - ringAreaM2(a.ring))
    .slice(0, GREEN_LIMIT);
}

/** The greens as ground paint, so a park is green before any tree stands on it. */
export function greenAreaCollection(areas: readonly GreenArea[]): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: areas.map(
      (area): Feature<Polygon> => ({
        type: 'Feature',
        properties: {
          id: area.id,
          kind: area.kind,
          label: GREEN_LABEL[area.kind],
          name: area.name ?? GREEN_LABEL[area.kind],
          color: GREEN_COLOR[area.kind],
        },
        geometry: {
          type: 'Polygon',
          coordinates: [area.ring.map((point) => [point.lon, point.lat])],
        },
      }),
    ),
  };
}

/** A stable 0..1 from one integer: the scatter's own jitter, so a reload moves nothing. */
function noise(seed: number): number {
  let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b);
  x = (x ^ (x >>> 13)) >>> 0;
  return x / 4_294_967_295;
}

/**
 * Trees scattered inside the greens, on a grid with a deterministic wobble.
 *
 * A park's own trees are a separate OpenStreetMap read (and a downtown park has
 * dozens of them), so this is not a claim about which tree stands where: it is
 * the canopy a `leisure=park` boundary implies, placed on a grid and checked
 * against the polygon. The wobble is a hash of the grid cell, so the same street
 * grows the same trees on every load, and a tree that would land outside the
 * boundary is dropped rather than drawn on the pavement.
 */
export function parkTrees(
  areas: readonly GreenArea[],
  limit = PARK_TREE_LIMIT,
  spacingM = PARK_TREE_SPACING_M,
): ParkTree[] {
  const out: ParkTree[] = [];
  if (!(spacingM > 0)) {
    return out;
  }
  let cell = 0;
  areas.forEach((area, areaIndex) => {
    if (out.length >= limit || area.ring.length < 4) {
      return;
    }
    const origin = area.ring[0];
    const cosLat = Math.max(0.01, Math.cos(toRadians(origin.lat)));
    const x = (lon: number) => (lon - origin.lon) * CITY.metresPerDegree * cosLat;
    const y = (lat: number) => (lat - origin.lat) * CITY.metresPerDegree;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const point of area.ring) {
      minX = Math.min(minX, x(point.lon));
      maxX = Math.max(maxX, x(point.lon));
      minY = Math.min(minY, y(point.lat));
      maxY = Math.max(maxY, y(point.lat));
    }
    // Four trees around the middle of a tiny garden, a canopy over a park.
    const step = Math.max(6, spacingM);
    let inThisPark = 0;
    for (let north = minY + step / 2; north <= maxY - step / 2; north += step) {
      for (let east = minX + step / 2; east <= maxX - step / 2; east += step) {
        if (out.length >= limit || inThisPark >= PARK_TREES_PER_PARK) {
          break;
        }
        cell += 1;
        // Two hashes per cell, one per axis, kept well inside the cell so two
        // trees cannot land on top of each other.
        const wobbleN = (noise(cell * 2 + areaIndex * 7919) - 0.5) * step * 0.66;
        const wobbleE = (noise(cell * 2 + 1 + areaIndex * 7919) - 0.5) * step * 0.66;
        const atN = north + wobbleN;
        const atE = east + wobbleE;
        const lat = origin.lat + atN / CITY.metresPerDegree;
        const lon = origin.lon + atE / (CITY.metresPerDegree * cosLat);
        const ring = area.ring.map((point) => [point.lon, point.lat]);
        if (!positionInRing(lon, lat, ring)) {
          continue;
        }
        const size = noise(cell * 3 + areaIndex);
        out.push({
          lat,
          lon,
          kind: area.kind,
          heightM: Math.round((5.5 + size * 4.5) * 10) / 10,
          crownM: Math.round((1.7 + size * 0.9) * 10) / 10,
        });
        inThisPark += 1;
      }
    }
  });
  return out;
}

/** An octagon around a tree, in metres — a crown, not a box. */
const CROWN_SIDES = 8;

/**
 * The trees as extrusions: a low-poly crown per tree, one feature each.
 *
 * A crown is an octagon rather than a circle so it has flat faces for the
 * extrusion to shade, and `height` is the tree's own top. The trunk is not
 * drawn: at a chase camera's distance a 0.3 m trunk is one pixel, and a feature
 * per tree is the cost that matters here.
 */
export function parkTreeCollection(
  areas: readonly GreenArea[],
  limit = PARK_TREE_LIMIT,
): FeatureCollection<Polygon> {
  return {
    type: 'FeatureCollection',
    features: parkTrees(areas, limit).map(
      (tree, index): Feature<Polygon> => {
        const ring: number[][] = [];
        for (let side = 0; side <= CROWN_SIDES; side += 1) {
          const angle = (side / CROWN_SIDES) * 360;
          const point = offsetPoint(tree.lat, tree.lon, tree.crownM, angle);
          ring.push([point.lon, point.lat]);
        }
        return {
          type: 'Feature',
          properties: {
            id: `${index}`,
            kind: tree.kind,
            height: tree.heightM,
            base: 0,
          },
          geometry: { type: 'Polygon', coordinates: [ring] },
        };
      },
    ),
  };
}

// ---------------------------------------------------------------------------
// A bus stop gets a bench under a canopy
// ---------------------------------------------------------------------------

/**
 * A bus stop in OpenStreetMap is one NODE on the kerb — no length, no depth, no
 * shelter — so the page builds the shelter the tag implies: a canopy, a glass
 * back and a bench, turned to face the road the stop is on. The stop is the
 * anchor; nothing here invents a stop nobody tagged.
 */
export const SHELTER = {
  /** Along the kerb, where the canopy runs. */
  lengthM: 3.6,
  /** How far the canopy reaches back from the kerb. */
  depthM: 1.6,
  /** Clear height under the canopy's underside. */
  canopyBaseM: 2.36,
  canopyThicknessM: 0.14,
  benchHeightM: 0.46,
  benchDepthM: 0.42,
  backThicknessM: 0.1,
  postM: 0.14,
} as const;

export interface BusShelter {
  id: string;
  lat: number;
  lon: number;
  /** The road's bearing at the stop, so the canopy runs along the kerb. */
  bearing: number;
  /** A unit vector pointing AWAY from the road, in north/east metres. */
  away: { north: number; east: number };
}

/**
 * The nearest road segment's bearing and the direction away from it.
 *
 * The direction is measured from the road's nearest point TO the stop rather
 * than from a sign convention: a bus stop is on the pavement, so "away from the
 * road" is the vector from the carriageway to the stop however the way happens
 * to be drawn. A stop sitting on the centre line has no side, and gets one.
 */
function roadFrame(
  road: readonly RoamPoint[],
  lat: number,
  lon: number,
): { bearing: number; away: { north: number; east: number } } {
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const project = (point: RoamPoint) => ({
    north: (point.lat - lat) * CITY.metresPerDegree,
    east: (point.lon - lon) * CITY.metresPerDegree * cosLat,
  });
  let bestBearing = 0;
  let bestAway = { north: 0, east: 1 };
  let bestDistance = Infinity;
  for (let index = 1; index < road.length; index += 1) {
    const from = road[index - 1];
    const to = road[index];
    const a = project(from);
    const b = project(to);
    const dx = b.east - a.east;
    const dy = b.north - a.north;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq < 0.01) {
      continue;
    }
    // The stop is the origin, so the segment is `a` away from it.
    const t = Math.max(0, Math.min(1, -(a.east * dx + a.north * dy) / lengthSq));
    const near = { east: a.east + dx * t, north: a.north + dy * t };
    const distance = Math.hypot(near.east, near.north);
    if (distance >= bestDistance) {
      continue;
    }
    bestDistance = distance;
    bestBearing = bearingBetween(from.lat, from.lon, to.lat, to.lon);
    if (distance > 0.4) {
      bestAway = { north: -near.north / distance, east: -near.east / distance };
    } else {
      const angle = toRadians(bestBearing + 90);
      bestAway = { north: Math.cos(angle), east: Math.sin(angle) };
    }
  }
  return { bearing: bestBearing, away: bestAway };
}

/** Every tagged bus stop, with the road's frame at that point. */
export function busShelters(
  furniture: readonly StreetFurniture[],
  road: readonly RoamPoint[],
): BusShelter[] {
  const shelters: BusShelter[] = [];
  for (const item of furniture) {
    if (item.kind !== 'bus_stop') {
      continue;
    }
    const frame = road.length >= 2 ? roadFrame(road, item.lat, item.lon) : null;
    shelters.push({
      id: item.id,
      lat: item.lat,
      lon: item.lon,
      bearing: frame?.bearing ?? 0,
      away: frame?.away ?? { north: 0, east: 1 },
    });
  }
  return shelters;
}

/**
 * One shelter as extrusions: a canopy over the stop, a glass back behind it and
 * a bench under it, plus the two posts holding the roof.
 *
 * The frame is `bearing` along the kerb and `away` off it, so the canopy hangs
 * out over the pavement and the bench sits behind it — the way a person waits
 * under one. `base` is what makes the canopy a roof rather than a plinth.
 */
export function shelterCollection(
  shelters: readonly BusShelter[],
): FeatureCollection<Polygon> {
  const features: Feature<Polygon>[] = [];
  for (const shelter of shelters) {
    const cosLat = Math.max(0.01, Math.cos(toRadians(shelter.lat)));
    const angle = toRadians(shelter.bearing);
    const forward = { north: Math.cos(angle), east: Math.sin(angle) };
    const corner = (alongM: number, acrossM: number) => {
      const north = forward.north * alongM + shelter.away.north * acrossM;
      const east = forward.east * alongM + shelter.away.east * acrossM;
      return [
        shelter.lon + east / (CITY.metresPerDegree * cosLat),
        shelter.lat + north / CITY.metresPerDegree,
      ];
    };
    const part = (
      name: 'canopy' | 'back' | 'bench' | 'post',
      alongMin: number,
      alongMax: number,
      acrossMin: number,
      acrossMax: number,
      base: number,
      height: number,
    ) => {
      features.push({
        type: 'Feature',
        properties: { id: `${shelter.id}:${name}`, part: name, base, height },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              corner(alongMin, acrossMin),
              corner(alongMin, acrossMax),
              corner(alongMax, acrossMax),
              corner(alongMax, acrossMin),
              corner(alongMin, acrossMin),
            ],
          ],
        },
      });
    };
    const half = SHELTER.lengthM / 2;
    // Over the stop, hanging back toward the kerb: a canopy at the very edge of
    // the pavement would leave the person standing in the rain beside it.
    part('canopy', -half, half, -0.5, SHELTER.depthM - 0.5, SHELTER.canopyBaseM, SHELTER.canopyBaseM + SHELTER.canopyThicknessM);
    // The glass back, behind the bench.
    part('back', -half, half, SHELTER.depthM - SHELTER.backThicknessM, SHELTER.depthM, 0.08, SHELTER.canopyBaseM);
    // The bench, at sitting height and set back from the kerb.
    part('bench', -1.1, 1.1, SHELTER.depthM - 0.25 - SHELTER.benchDepthM, SHELTER.depthM - 0.25, 0.06, SHELTER.benchHeightM);
    // Two posts, so the roof has something under it.
    for (const side of [-1, 1]) {
      part(
        'post',
        side * (half - SHELTER.postM) - SHELTER.postM / 2,
        side * (half - SHELTER.postM) + SHELTER.postM / 2,
        SHELTER.depthM - SHELTER.postM - 0.12,
        SHELTER.depthM - 0.12,
        0,
        SHELTER.canopyBaseM,
      );
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * What a shelter count reads as, for the page's own tally.
 *
 * A tagged stop is a stop; the shelter is what this page draws at it, so the
 * sentence says both rather than claiming OpenStreetMap mapped a canopy.
 */
export function shelterSummary(shelters: readonly BusShelter[]): string | null {
  if (!shelters.length) {
    return null;
  }
  return `${shelters.length} bus shelter${shelters.length === 1 ? '' : 's'}`;
}

/**
 * A small repeating facade: concrete, window glass, lit windows and floor lines.
 *
 * `night` swaps the concrete for dark masonry and lights most of the windows,
 * which is what makes an evening street read as evening rather than as a grey
 * afternoon with the sun switched off.
 *
 * `tone` is the material and `shade` its lighter or darker cut: the two
 * facade layers take the same tone in two shades, so buildings beside each
 * other are still not a single repeated wall. `glass` widens the panes and
 * thins the mullions, which is the whole difference between a brick block and
 * a curtain wall at this scale.
 */
export function facadePatternImage(
  night = false,
  tone: FacadeTone = 'mixed',
  shade: 0 | 1 = 0,
): RgbaImage {
  // Mixed is the two materials on the two layers — the street this page draws
  // before anybody has chosen. Every other tone is the same material in two
  // shades, so the layer split still separates neighbours. A record rather than
  // a conditional: adding a tone is a compile error here until it has a stone.
  const MATERIAL_OF: Record<FacadeTone, 'concrete' | 'sandstone' | 'brick' | 'glass'> = {
    mixed: shade === 1 ? 'sandstone' : 'concrete',
    concrete: 'concrete',
    sandstone: 'sandstone',
    brick: 'brick',
    glass: 'glass',
  };
  const material = MATERIAL_OF[tone];
  const glass = material === 'glass';
  const width = 256;
  const height = 256;
  const data = new Uint8ClampedArray(width * height * 4);
  const pixel = (x: number, y: number, color: [number, number, number, number]) => {
    const at = (y * width + x) * 4;
    data[at] = color[0];
    data[at + 1] = color[1];
    data[at + 2] = color[2];
    data[at + 3] = color[3];
  };
  // One table, four materials: a tone is a district's whole masonry, so the
  // palette is a lookup rather than a filter over one stone. Brick is the older
  // stock — darker and redder than sandstone, and warm enough that the street
  // reads as clay rather than as concrete wearing a coat.
  const STONE: Record<
    'concrete' | 'sandstone' | 'brick' | 'glass',
    {
      light: [number, number, number];
      dark: [number, number, number];
      nightLight: [number, number, number];
      nightDark: [number, number, number];
    }
  > = {
    concrete: {
      light: [194, 186, 173],
      dark: [174, 166, 153],
      nightLight: [98, 100, 106],
      nightDark: [84, 86, 92],
    },
    sandstone: {
      light: [188, 170, 152],
      dark: [170, 150, 132],
      nightLight: [112, 100, 88],
      nightDark: [96, 86, 76],
    },
    brick: {
      light: [156, 96, 82],
      dark: [138, 82, 70],
      nightLight: [86, 54, 48],
      nightDark: [72, 45, 40],
    },
    glass: {
      light: [176, 198, 212],
      dark: [158, 180, 196],
      nightLight: [70, 90, 106],
      nightDark: [58, 78, 94],
    },
  };
  const palette = STONE[material];
  // The second layer takes the same stone one shade down, so picking a material
  // does not put the whole street back on one repeated wall.
  const dim = shade === 1 ? 18 : 0;
  const wall = (source: readonly number[]): [number, number, number, number] => [
    source[0] - dim,
    source[1] - dim,
    source[2] - dim,
    255,
  ];
  const wallStoneLight = wall(night ? palette.nightLight : palette.light);
  const wallStoneDark = wall(night ? palette.nightDark : palette.dark);
  // Eight floors per repeating tile. Recesses and blinds stay fixed as the
  // light changes so a window keeps its identity across a day/night switch.
  const bay = glass ? 64 : 32;
  const insetX = glass ? 1 : material === 'brick' ? 9 : material === 'sandstone' ? 8 : 5;
  const insetY = glass ? 3 : material === 'brick' ? 8 : 5;
  for (let y = 0; y < height; y++) {
    const floor = y >> 5;
    const row = y % 32;
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / bay);
      const u = x % bay;
      const room = groundHash(27 + shade, col, floor);
      const side = Math.min(u, bay - 1 - u) - insetX;
      const top = row - insetY;
      const bottom = 31 - row - insetY;
      const edge = Math.min(side, top, bottom);
      if (edge >= 0) {
        const bar = glass ? u % 16 === 0 : u === 15 && material !== 'brick';
        const lit = room < (night ? (glass ? 0.5 : 0.75) : 0.1);
        const blinds = groundHash(7, col, floor);
        const blind = blinds > 0.68 && top < (blinds - 0.68) * 44;
        const sky = bottom / (32 - insetY * 2);
        const reflection = 22 * groundNoise(x + y * 0.25, y, 6, 74, width);
        const light = lit ? 1 : night ? 0.24 : 1;
        const rgb = lit
          ? [253, 186 + blinds * 43, 101 + blinds * 64]
          : [34 + sky * 51 + reflection, 55 + sky * 59 + reflection, 72 + sky * 63 + reflection];
        const shadow = top < 3 || u === insetX + 1 ? 0.63 : bottom === 1 ? 0.8 : 1;
        if (edge === 0 || bar || (material === 'brick' && row === 15)) {
          pixel(x, y, night ? [33, 38, 46, 255] : [55, 63, 73, 255]);
        } else {
          const slat = blind ? (row % 3 === 0 ? 0.42 : 0.74) : 1;
          const gain = light * shadow * slat;
          pixel(x, y, [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain, 255]);
        }
      } else {
        const stone = groundHash(41, col, floor) < 0.28 ? wallStoneDark : wallStoneLight;
        const mortar = material === 'brick' && (row % 4 === 0 || (x + (row & 4)) % 9 === 0);
        const sill = side >= -2 && bottom === -1;
        const ledge = row === 0 || (floor % 4 === 0 && row === 1);
        const relief = sill ? 32 : ledge ? -42 : row === 2 || (bottom === -2 && side >= -2)
          ? -23 : u === 0 ? -14 : mortar ? 18 : (groundHash(51, x, y) - 0.5) * 11;
        pixel(x, y, [stone[0] + relief, stone[1] + relief, stone[2] + relief, 255]);
      }
    }
  }
  return { width, height, data };
}

/** A green street blade, drawn procedurally so the scene ships no image asset. */
export function streetSignImage(): RgbaImage {
  const width = 160;
  const height = 36;
  const data = new Uint8ClampedArray(width * height * 4);
  const pixel = (x: number, y: number, color: [number, number, number, number]) => {
    const at = (y * width + x) * 4;
    data[at] = color[0];
    data[at + 1] = color[1];
    data[at + 2] = color[2];
    data[at + 3] = color[3];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const rounded = (x < 5 || x >= width - 5) && (y < 3 || y >= height - 3);
      pixel(x, y, rounded ? [0, 0, 0, 0] : [20, 103, 72, y < 2 || y >= height - 2 ? 255 : 238]);
    }
  }
  return { width, height, data };
}

/** A simple traffic control sprite, with a pole and a lit lens. */
export function trafficSignImage(kind: StreetFurnitureKind, night = false): RgbaImage {
  const width = 42;
  const height = 58;
  const data = new Uint8ClampedArray(width * height * 4);
  const set = (x: number, y: number, rgba: [number, number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const at = (y * width + x) * 4;
    data[at] = rgba[0];
    data[at + 1] = rgba[1];
    data[at + 2] = rgba[2];
    data[at + 3] = rgba[3];
  };
  const box = (left: number, top: number, right: number, bottom: number, rgba: [number, number, number, number]) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) set(x, y, rgba);
    }
  };
  const circle = (cx: number, cy: number, radius: number, rgba: [number, number, number, number]) => {
    for (let y = cy - radius; y <= cy + radius; y += 1) {
      for (let x = cx - radius; x <= cx + radius; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) set(x, y, rgba);
      }
    }
  };
  box(20, 28, 24, height, [42, 47, 51, 255]);
  if (kind === 'traffic_signals') {
    box(10, 2, 34, 34, [23, 29, 34, 255]);
    // A lit lens reads brighter after dark, the way a signal does from a car.
    circle(22, 10, 4, night ? [236, 70, 70, 255] : [188, 42, 42, 255]);
    circle(22, 20, 4, night ? [120, 104, 46, 255] : [83, 73, 38, 255]);
    circle(22, 30, 4, night ? [64, 220, 130, 255] : [38, 150, 84, 255]);
  } else if (kind === 'crossing') {
    box(8, 4, 36, 36, [35, 89, 143, 255]);
    for (let stripe = 0; stripe < 4; stripe += 1) {
      box(11 + stripe * 6, 8, 15 + stripe * 6, 31, [245, 248, 250, 255]);
    }
  } else {
    const red = kind === 'stop';
    circle(22, 20, 18, red ? [181, 42, 45, 255] : [238, 238, 238, 255]);
    if (!red) {
      for (let y = 8; y <= 27; y += 1) {
        set(18, y, [194, 38, 42, 255]);
        set(26, y, [194, 38, 42, 255]);
      }
    }
  }
  return { width, height, data };
}

/**
 * One sprite per street prop, drawn procedurally so the scene ships no assets.
 *
 * A tree, a lamp, a bench and a bus stop are each a few rectangles and circles
 * on the same 42x58 pole-shaped canvas the traffic controls use, so the map's
 * `icon-anchor: bottom` puts every one of them on the ground. `night` is only
 * read by the lamp (its pool of light) and the signal lenses.
 */
/**
 * The plate a place's name is painted on.
 *
 * A sign, not a caption: a dark board with a lit edge, fitted to the words by
 * the layer (`icon-text-fit`) and stretched only in its middle (`stretchX`), so
 * the rounded ends survive whatever the name is. The NAME comes from
 * OpenStreetMap — this is only the board it goes on, which is why a shopfront
 * reads as a shopfront without a single invented word.
 */
export function shopSignImage(night = false): RgbaImage {
  const width = 128;
  const height = 40;
  const data = new Uint8ClampedArray(width * height * 4);
  const body: [number, number, number] = night ? [30, 41, 59] : [15, 23, 42];
  const edge: [number, number, number] = night ? [253, 230, 138] : [148, 163, 184];
  const radius = 6;
  const border = 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // A pixel outside the plate's own rounded corner stays clear, so the sign
      // has no square shoulders when the text is short.
      const dx = x < radius ? radius - x : x >= width - radius ? x - (width - radius - 1) : 0;
      const dy = y < radius ? radius - y : y >= height - radius ? y - (height - radius - 1) : 0;
      if (dx && dy && dx * dx + dy * dy > radius * radius) {
        continue;
      }
      const onEdge =
        x < border || x >= width - border || y < border || y >= height - border;
      const colour = onEdge ? edge : body;
      const offset = (y * width + x) * 4;
      data[offset] = colour[0];
      data[offset + 1] = colour[1];
      data[offset + 2] = colour[2];
      data[offset + 3] = onEdge ? 235 : 216;
    }
  }
  return { width, height, data };
}

export function propSpriteImage(kind: StreetFurnitureKind, night = false): RgbaImage {
  if (
    kind === 'traffic_signals' ||
    kind === 'stop' ||
    kind === 'give_way' ||
    kind === 'crossing'
  ) {
    return trafficSignImage(kind, night);
  }
  const width = kind === 'tree' ? 48 : 42;
  const height = kind === 'tree' ? 64 : 58;
  const data = new Uint8ClampedArray(width * height * 4);
  const set = (x: number, y: number, rgba: [number, number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const at = (y * width + x) * 4;
    data[at] = rgba[0];
    data[at + 1] = rgba[1];
    data[at + 2] = rgba[2];
    data[at + 3] = rgba[3];
  };
  const box = (
    left: number,
    top: number,
    right: number,
    bottom: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) set(x, y, rgba);
    }
  };
  const circle = (
    cx: number,
    cy: number,
    radius: number,
    rgba: [number, number, number, number],
  ) => {
    for (let y = cy - radius; y <= cy + radius; y += 1) {
      for (let x = cx - radius; x <= cx + radius; x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) set(x, y, rgba);
      }
    }
  };
  if (kind === 'street_lamp') {
    if (night) {
      // Two translucent discs: a soft pool of light on the ground and the
      // brighter cone under the head. A daytime sprite has neither, which is
      // what the spec pins.
      circle(21, 20, 12, [255, 226, 150, 34]);
      circle(21, 14, 8, [255, 232, 168, 58]);
    }
    box(20, 12, 23, height, [58, 62, 66, 255]);
    box(13, 6, 30, 12, [38, 42, 46, 255]);
    circle(21, 10, 4, night ? [255, 238, 186, 255] : [150, 158, 164, 255]);
  } else if (kind === 'tree') {
    box(22, 40, 26, height, [82, 62, 42, 255]);
    circle(24, 26, 17, night ? [26, 58, 40, 255] : [58, 110, 64, 255]);
    circle(16, 30, 12, night ? [22, 52, 36, 255] : [46, 96, 56, 255]);
    circle(32, 31, 11, night ? [30, 64, 44, 255] : [66, 120, 70, 255]);
  } else if (kind === 'bench') {
    box(8, 30, 34, 34, [126, 96, 64, 255]);
    box(8, 34, 34, 38, [104, 78, 52, 255]);
    box(10, 38, 13, height, [58, 62, 66, 255]);
    box(29, 38, 32, height, [58, 62, 66, 255]);
  } else if (kind === 'bus_stop') {
    // A bus stop: a post under a blue flag with a white route band.
    box(20, 14, 23, height, [58, 62, 66, 255]);
    box(9, 4, 33, 22, night ? [38, 76, 150, 255] : [30, 96, 168, 255]);
    box(12, 8, 30, 12, [240, 244, 248, 255]);
    box(12, 14, 26, 18, [226, 232, 238, 255]);
  } else if (kind === 'fire_hydrant') {
    // Short and red: a hydrant is the one prop a driver sees from the road.
    box(17, 44, 27, 52, [96, 26, 24, 255]);
    box(14, 32, 30, 45, night ? [128, 30, 28, 255] : [190, 38, 36, 255]);
    box(8, 34, 14, 40, [154, 32, 30, 255]);
    box(30, 34, 36, 40, [154, 32, 30, 255]);
    circle(22, 28, 7, night ? [150, 36, 34, 255] : [214, 48, 46, 255]);
  } else if (kind === 'waste_basket') {
    box(12, 28, 32, 52, night ? [34, 48, 36, 255] : [56, 74, 58, 255]);
    box(10, 24, 34, 29, [40, 56, 44, 255]);
    box(16, 33, 19, 50, [88, 108, 90, 255]);
  } else {
    // A post box: a pillar of red with the collection slot under its cap.
    box(13, 24, 31, 52, night ? [128, 26, 26, 255] : [176, 34, 34, 255]);
    box(11, 20, 33, 26, [198, 44, 44, 255]);
    box(16, 30, 28, 34, [40, 30, 30, 255]);
  }
  return { width, height, data };
}

// ---------------------------------------------------------------------------
// Time of day: the sun, the sky, and what the street does after dark
// ---------------------------------------------------------------------------

export type TimeOfDay = 'day' | 'dusk' | 'night';

/** The chips the page draws, in the order a day runs. */
export const TIME_OF_DAY: readonly { key: TimeOfDay; label: string }[] = [
  { key: 'day', label: '☀️ Day' },
  { key: 'dusk', label: '🌇 Dusk' },
  { key: 'night', label: '🌙 Night' },
];

export interface TimeOfDayLook {
  /** Where the sun is: `[radial, azimuth, polar]`, the numbers MapLibre's
   * light takes, so the shadows on an extruded facade follow the clock. */
  light: LightSpecification;
  sky: SkySpecification;
  /** The lamp glow's opacity: none in daylight, full after dark. */
  lampGlow: number;
  /** Whether the facades light most of their windows. */
  nightWindows: boolean;
}

/**
 * The three hours this page offers, as one record the component renders.
 *
 * The sky and the light are MapLibre's own, so a shape's shaded sides follow
 * the sun rather than a texture, and the sky's fog colours are what tie the
 * scene to the distance it is drawn over. Dusk is deliberately warmer than
 * either neighbour: it is the hour that reads as neither.
 */
export function timeOfDayLook(kind: TimeOfDay): TimeOfDayLook {
  if (kind === 'dusk') {
    return {
      light: {
        anchor: 'map',
        position: [1.15, 268, 78],
        color: '#ffb27a',
        intensity: 0.62,
      },
      sky: {
        'sky-color': '#43507d',
        'horizon-color': '#f5a86a',
        'fog-color': '#c88a63',
        'fog-ground-blend': 0.35,
        'horizon-fog-blend': 0.16,
        'sky-horizon-blend': 0.5,
        'atmosphere-blend': 0.32,
      },
      lampGlow: 0.5,
      nightWindows: false,
    };
  }
  if (kind === 'night') {
    return {
      light: {
        anchor: 'map',
        position: [1.15, 320, 58],
        // A moonlit city is dark, not unlit: at 0.3 the walls were black and
        // the windows were the only thing left of the buildings.
        color: '#c3d3ee',
        intensity: 0.62,
      },
      sky: {
        'sky-color': '#080e1c',
        'horizon-color': '#25304d',
        // Fog this dark swallowed the far buildings whole: a night street has
        // distance in it, not a wall of black past the next block.
        'fog-color': '#1d2a44',
        'fog-ground-blend': 0.45,
        'horizon-fog-blend': 0.2,
        'sky-horizon-blend': 0.55,
        'atmosphere-blend': 0.4,
      },
      lampGlow: 1,
      nightWindows: true,
    };
  }
  return {
    light: {
      anchor: 'map',
      position: [1.15, 210, 30],
      color: '#ffffff',
      intensity: 0.42,
    },
    sky: {
      'sky-color': '#75a9d8',
      'horizon-color': '#dbeafe',
      'fog-color': '#cfdae3',
      'fog-ground-blend': 0.3,
      'horizon-fog-blend': 0.1,
      'sky-horizon-blend': 0.45,
      'atmosphere-blend': 0.25,
    },
    lampGlow: 0,
    nightWindows: false,
  };
}

/**
 * Building colour by WHAT the building is, read from the tiles themselves.
 *
 * A renderer carries one flat wall colour, so every footprint on the street
 * looked like the same concrete block. The tile's own `colour` tag wins when
 * it has one; otherwise the height the same tile already publishes decides,
 * which separates a tower's cool glass from a low block's warm masonry without
 * inventing a class the tileset does not carry. `night` darkens every band, so
 * the palette belongs to the hour rather than sitting lit under a dark sky.
 */
export function buildingColorExpression(night = false, damp = false): ExpressionSpecification {
  // Night wins over damp on purpose: after dark the lit-window facade REPLACES
  // this colour, so rain cannot un-dark a tower and there is nothing a wet
  // palette could say under a pattern.
  const tone = (day: string, dark: string, rainy: string): string =>
    night ? dark : damp ? rainy : day;
  const height: ExpressionSpecification = ['coalesce', ['get', 'render_height'], 8];
  return [
    'case',
    ['has', 'colour'],
    ['to-color', ['get', 'colour']],
    ['>=', height, 60],
    tone('#b4c0ca', '#2f3a48', '#8e9caa'),
    ['>=', height, 24],
    tone('#c9c1b0', '#3a3730', '#a29a8c'),
    ['>=', height, 10],
    tone('#d6ccbc', '#3c362e', '#ada395'),
    tone('#e0d8c9', '#38342d', '#b6ad9f'),
  ];
}

/**
 * Height by the tile's own tags, exactly as mapped.
 *
 * `render_height` is the basemap's pre-computed value; `height` and
 * `building:levels` are what a surveyed footprint carries when it has no render
 * height. A building stands as tall as OpenStreetMap says it does.
 *
 * This used to inflate anything over 45 m by 15 % and lift anything under 4 m to
 * 3.5, which made a skyline read as one and made every comparison against the
 * car wrong: a 60 m tower drew at 69 m beside a 4.6 m saloon. The free-for-all is
 * a place at a scale now, so the tags are passed through and only a footprint
 * with nothing at all falls back to a storey rather than vanishing.
 */
export function buildingHeightExpression(): ExpressionSpecification {
  return [
    'case',
    ['>', ['to-number', ['coalesce', ['get', 'render_height'], 0]], 0],
    ['to-number', ['get', 'render_height']],
    ['>', ['to-number', ['coalesce', ['get', 'height'], 0]], 0],
    ['to-number', ['get', 'height']],
    ['>', ['to-number', ['coalesce', ['get', 'building:levels'], 0]], 0],
    ['*', ['to-number', ['get', 'building:levels']], 3.2],
    // No height at all: one storey, not a skyscraper and not nothing.
    9,
  ];
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Roofs: the one face an extrusion cannot shade for itself
// ---------------------------------------------------------------------------

/**
 * A roof cap's thickness, in metres.
 *
 * MapLibre paints an extrusion's top face the same colour as its walls, so a
 * city of boxes reads as a city of blocks with no skyline edge. A second, thin
 * extrusion at each building's own height gives that face its own colour: 0.45
 * m is under a storey, so nothing gains a floor, and it is enough to read at
 * chase distance.
 */
export const ROOF_CAP_M = 0.45;

/** The roof's own colour: slate by day, near-black under a night sky. */
export function buildingRoofColor(night = false, damp = false): string {
  if (night) return '#1f252c';
  return damp ? '#7c766b' : '#8f887b';
}

/** What `buildingRoofLayer` needs to know about the walls it caps. */
export interface RoofLayerSpec {
  id: string;
  source: string;
  sourceLayer?: string;
  /** The SAME height expression the walls use, so the cap sits on the roof. */
  height: ExpressionSpecification;
  minzoom?: number;
  filter?: FilterSpecification;
  night?: boolean;
  damp?: boolean;
}

/**
 * The thin slab that gives every building a roof.
 *
 * `base` IS the wall height, so the slab starts exactly where the walls stop:
 * an overlap would z-fight along every parapet. The layer carries the same
 * source, `source-layer`, filter and minzoom as the walls it caps, because a
 * cap drawn over footprints its walls filtered out is a roof on an empty lot.
 */
export function buildingRoofLayer(spec: RoofLayerSpec): FillExtrusionLayerSpecification {
  const layer: FillExtrusionLayerSpecification = {
    id: spec.id,
    type: 'fill-extrusion',
    source: spec.source,
    paint: {
      'fill-extrusion-base': spec.height,
      'fill-extrusion-height': ['+', spec.height, ROOF_CAP_M],
      'fill-extrusion-color': buildingRoofColor(spec.night, spec.damp),
      // A cap is a surface, not a volume: it takes its own flat colour.
      'fill-extrusion-vertical-gradient': false,
      'fill-extrusion-opacity': 1,
    },
  };
  if (spec.sourceLayer) layer['source-layer'] = spec.sourceLayer;
  if (spec.minzoom !== undefined) layer.minzoom = spec.minzoom;
  if (spec.filter) layer.filter = spec.filter;
  return layer;
}

/**
 * Overture's buildings, coloured by the hour like the basemap's own.
 *
 * `overtureLayers()` on the world page paints them once, by height, because
 * that page has no hour. This one does, so a footprint set that ignored it
 * would stay beige beside OSM walls that went dark: the two are the SAME city,
 * drawn from two data sets. Overture names its own field `height` (with
 * `num_floors` as the fallback) and never the basemap's `render_height`.
 */
export function overtureBuildingColorExpression(
  night = false,
  damp = false,
): ExpressionSpecification {
  const tone = (day: string, dark: string, rainy: string): string =>
    night ? dark : damp ? rainy : day;
  const height: ExpressionSpecification = [
    'case',
    ['has', 'height'],
    ['to-number', ['get', 'height']],
    ['*', ['to-number', ['get', 'num_floors'], 2], 3.2],
  ];
  return [
    'case',
    ['>=', height, 60],
    tone('#aab7c2', '#2c3743', '#8794a1'),
    ['>=', height, 24],
    tone('#c2baa9', '#37342d', '#9d9488'),
    ['>=', height, 10],
    tone('#d1c7b7', '#3a342c', '#a89e90'),
    tone('#ddd4c5', '#36322b', '#b2a99b'),
  ];
}

// ---------------------------------------------------------------------------
// Imagery: a photograph of the ground, which is a DAYLIGHT fact
// ---------------------------------------------------------------------------

/**
 * Whether the aerial imagery should be drawn under this hour's city.
 *
 * A photograph of the street was taken in daylight and never changes, while this
 * drive paints a sky, a sun, lit windows and lamps for the hour it is at. So the
 * layer belongs to the day chip: under dusk or night it would be a sunlit street
 * with the streetlights on. The person's own switch is a veto at every hour —
 * "off" is not overruled by noon.
 */
export function imageryVisible(hour: TimeOfDay, on: boolean): boolean {
  return on && hour === 'day';
}

/** What the imagery chip does, or why it is doing nothing at this hour. */
export function imageryHint(hour: TimeOfDay, on: boolean): string {
  if (hour !== 'day') {
    return `The imagery is a photograph of this street in daylight, so it is hidden at ${hour} — switch to Day to see it.`;
  }
  return on
    ? "Esri's aerial photograph of the ground is drawn under the buildings. Press to go back to the plainly drawn street."
    : "Draw Esri's aerial photograph of the ground under the buildings — the real street, not a drawn one.";
}

// Conditions: the hour the box is at, and the sky the weather is under
// ---------------------------------------------------------------------------

/**
 * The hour the drive would be at right now, from the box's own clock.
 *
 * A wall kiosk has nobody to press "Night" at nine in the evening, so the page
 * can follow the hour instead. Local time on purpose: the drive is somewhere a
 * person is standing, not the UTC day the retention sweep runs on. A clock that
 * cannot be read answers noon, which is a daylight drive rather than midnight.
 */
export function hourOfDay(nowMs: number): number {
  const at = new Date(nowMs).getHours();
  return Number.isFinite(at) ? at : 12;
}

/**
 * Which of the three hours a clock reading belongs to.
 *
 * Daylight ends around 17:00 and the lamps come on then, because that is the
 * hour a street goes gold; night proper starts at 20:00. The morning is dusk
 * in reverse, which is why 06:00-08:00 is dusk too: the sky at seven is the
 * same colour as the sky at seven in the evening.
 */
export function timeOfDayForHour(hour: number): TimeOfDay {
  const at = ((Math.round(Number.isFinite(hour) ? hour : 12) % 24) + 24) % 24;
  if (at < 6 || at >= 20) {
    return 'night';
  }
  if (at < 8 || at >= 17) {
    return 'dusk';
  }
  return 'day';
}

/** One current reading, as the page draws it. */
export interface WeatherNow {
  /** The WMO code the service answered, kept for the record. */
  code: number;
  /** Fahrenheit, or null when the answer carried no temperature. */
  tempF: number | null;
  label: string;
  icon: string;
  /** A sky with no sun in it: fewer windows lit, a flat grey overhead. */
  overcast: boolean;
  wet: boolean;
  snow: boolean;
  fog: boolean;
}

/** The weather read: keyless, and no account, which is why it is this one. */
export function weatherUrl(lat: number, lon: number): string {
  return (
    'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    '&current=temperature_2m,weather_code' +
    '&temperature_unit=fahrenheit&timezone=auto'
  );
}

/**
 * A WMO weather code as a sentence and a flag.
 *
 * The flags are what the SCENE reads — an overcast sky is flat, rain hazes it,
 * snow whitens it — and the words are what the HUD says. The closed set is
 * Open-Meteo's own; a code this page has never seen is `unknown` rather than a
 * guessed forecast, and never a wet one.
 */
export function weatherLook(code: number): Omit<WeatherNow, 'code' | 'tempF'> {
  if (code === 0) {
    return { label: 'clear', icon: '☀️', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 1) {
    return { label: 'mostly clear', icon: '🌤️', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 2) {
    return { label: 'partly cloudy', icon: '⛅', overcast: false, wet: false, snow: false, fog: false };
  }
  if (code === 3) {
    return { label: 'overcast', icon: '☁️', overcast: true, wet: false, snow: false, fog: false };
  }
  if (code === 45 || code === 48) {
    return { label: 'fog', icon: '🌫️', overcast: true, wet: false, snow: false, fog: true };
  }
  if (code >= 51 && code <= 57) {
    return { label: 'drizzle', icon: '🌦️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code >= 61 && code <= 67) {
    return { label: 'rain', icon: '🌧️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code >= 71 && code <= 77) {
    return { label: 'snow', icon: '🌨️', overcast: true, wet: false, snow: true, fog: false };
  }
  if (code >= 80 && code <= 82) {
    return { label: 'showers', icon: '🌧️', overcast: true, wet: true, snow: false, fog: false };
  }
  if (code === 85 || code === 86) {
    return { label: 'snow showers', icon: '🌨️', overcast: true, wet: false, snow: true, fog: false };
  }
  if (code >= 95) {
    return { label: 'thunderstorms', icon: '⛈️', overcast: true, wet: true, snow: false, fog: false };
  }
  return { label: 'weather this page has no reading for', icon: '🌡️', overcast: false, wet: false, snow: false, fog: false };
}

/**
 * The reading in an Open-Meteo answer, or null when it is not one.
 *
 * Only `current` is read: the forecast's hourly arrays are megabytes the drive
 * has no use for, and a `weather_code` this page cannot number is not a
 * condition it will draw.
 */
export function parseWeather(payload: unknown): WeatherNow | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const current = (payload as { current?: unknown }).current;
  if (!current || typeof current !== 'object') {
    return null;
  }
  const row = current as { temperature_2m?: unknown; weather_code?: unknown };
  const code = Number(row.weather_code);
  if (!Number.isFinite(code)) {
    return null;
  }
  const temp = Number(row.temperature_2m);
  return {
    code,
    tempF: Number.isFinite(temp) ? temp : null,
    ...weatherLook(code),
  };
}

/** `🌧️ rain · 64°F`, or null when nothing was read. */
export function weatherLine(weather: WeatherNow | null): string | null {
  if (!weather) {
    return null;
  }
  const temp = weather.tempF === null ? '' : ` · ${Math.round(weather.tempF)}°F`;
  return `${weather.icon} ${weather.label}${temp}`;
}

/**
 * The sky an overcast or wet hour has, on top of the hour's own palette.
 *
 * The sun is not switched off — the street still has light — but the horizon
 * flattens, the fog comes in and the sky loses its blue, which is the one
 * change that makes a grey afternoon read as weather rather than as dusk. A
 * clear reading changes nothing at all, so the three Light chips still look
 * exactly as they did.
 */
export function weatherSky(kind: TimeOfDay, weather: WeatherNow | null): SkySpecification {
  const sky = timeOfDayLook(kind).sky;
  if (!weather || (!weather.overcast && !weather.wet && !weather.fog)) {
    return sky;
  }
  const haze = weather.wet ? 0.55 : weather.fog ? 0.65 : 0.42;
  if (kind === 'night') {
    return {
      'sky-color': '#05090f',
      'horizon-color': '#1b2434',
      'fog-color': '#0b1119',
      'fog-ground-blend': 0.8,
      'horizon-fog-blend': 0.3,
      'sky-horizon-blend': 0.6,
      'atmosphere-blend': haze,
    };
  }
  if (kind === 'dusk') {
    return {
      'sky-color': '#3b4256',
      'horizon-color': '#b78a74',
      'fog-color': '#9b8b82',
      'fog-ground-blend': 0.45,
      'horizon-fog-blend': 0.24,
      'sky-horizon-blend': 0.52,
      'atmosphere-blend': haze,
    };
  }
  return {
    'sky-color': '#7b8794',
    'horizon-color': '#c3ccd5',
    'fog-color': '#c8d1d9',
    'fog-ground-blend': 0.7,
    'horizon-fog-blend': 0.24,
    'sky-horizon-blend': 0.5,
    'atmosphere-blend': haze,
  };
}

// ---------------------------------------------------------------------------
// Road conditions: what the weather does to the surface under the wheels
// ---------------------------------------------------------------------------

/** How the weather has changed the road, and what the HUD says about it. */
export interface RoadCondition {
  /** How much bite the tyres have: 1 on dry tarmac, less when it is slick. */
  grip: number;
  /** `true` when the surfaces are washed: the building palette cools with it. */
  damp: boolean;
  /** The wash drawn UNDER the route line. */
  surface: string;
  /** That wash's opacity: 0 is a dry road, which draws nothing at all. */
  surfaceOpacity: number;
  /** The route's own line, tinted to the conditions. */
  route: string;
  /** What the HUD says, or null when the road is dry and needs no line. */
  label: string | null;
}

/**
 * What the weather has done to the road.
 *
 * The sky already carries the reading, but the road is the thing the car is ON,
 * so it is where a wet hour has to be FELT: rain tints the line and lays a wash
 * under it, snow whitens both, and the two take bite off the tyres (see
 * `stepVehicle`'s `grip`), which is the difference between a corner and a
 * slide. Fog changes nothing underfoot — it is a visibility fact, so the road
 * keeps its grip and only the sentence is said.
 *
 * Dry is the empty answer on purpose: no wash, no tint, no sentence. A line
 * reading "dry" on every clear afternoon is wallpaper, and the HUD already
 * carries the reading itself. An hour nothing could be read is dry too — no
 * reading is not evidence of rain.
 */
export function roadCondition(weather: WeatherNow | null): RoadCondition {
  if (weather?.snow) {
    return {
      grip: 0.55,
      damp: true,
      surface: '#e2e8f0',
      surfaceOpacity: 0.5,
      route: '#f1f5f9',
      label: '❄️ snow under the wheels — allow for the slide',
    };
  }
  if (weather?.wet) {
    return {
      grip: 0.8,
      damp: true,
      surface: '#38bdf8',
      surfaceOpacity: 0.3,
      route: '#7dd3fc',
      label: '🌧️ wet road — less grip in the corners',
    };
  }
  if (weather?.fog) {
    return {
      grip: 1,
      damp: false,
      surface: '#cbd5e1',
      surfaceOpacity: 0.18,
      route: '#cbd5e1',
      label: '🌫️ fog — the road is dry, the view is not',
    };
  }
  return {
    grip: 1,
    damp: false,
    surface: '#38bdf8',
    surfaceOpacity: 0,
    route: '#38bdf8',
    label: null,
  };
}

/** The film the sky is dropping on the windscreen, or null for a dry hour. */
export function weatherOverlay(weather: WeatherNow | null): 'rain' | 'snow' | null {
  if (weather?.snow) {
    return 'snow';
  }
  return weather?.wet ? 'rain' : null;
}

// ---------------------------------------------------------------------------
// Traffic: how busy the road is, and the cars that say so
// ---------------------------------------------------------------------------

/** How much of the road's capacity is in use, in words. */
export type TrafficLevel = 'clear' | 'light' | 'steady' | 'busy' | 'jammed';

/** The most 3D cars one drive ever draws, at a standstill-jam level. */
export const TRAFFIC_VEHICLES_MAX = 18;

/**
 * How far from the drive an AZ 511 incident still says something about it.
 *
 * Three kilometres is about two minutes of driving and the distance at which an
 * incident on the next freeway is a different road: a crash across the valley
 * must not price the street under the wheels.
 */
export const TRAFFIC_EVENT_RADIUS_M = 3000;

/**
 * The traffic each hour carries on a weekday, as a share of a jammed road.
 *
 * The commute is the whole shape — 07:00-09:00 and 16:00-18:00 — with a smaller
 * lunch bump and a quiet night. These are a MODEL, not a measurement: the HUD
 * says where the number came from, and only AZ 511's own event feed makes it a
 * reading.
 */
const WEEKDAY_HOURS: readonly number[] = [
  0.1, 0.08, 0.07, 0.07, 0.1, 0.18, 0.32, 0.55, 0.62, 0.45, 0.34, 0.3, 0.32, 0.3, 0.32,
  0.4, 0.52, 0.62, 0.5, 0.34, 0.26, 0.2, 0.15, 0.12,
];

/** A Saturday's traffic is shoppers rather than commuters: weight at midday. */
const WEEKEND_HOURS: readonly number[] = [
  0.12, 0.1, 0.07, 0.06, 0.06, 0.08, 0.12, 0.18, 0.24, 0.32, 0.4, 0.46, 0.5, 0.48, 0.44, 0.4,
  0.38, 0.36, 0.34, 0.32, 0.28, 0.24, 0.2, 0.16,
];

/** How much busier each class of road is than the hour alone says. */
const CLASS_SHARE: Record<string, number> = {
  motorway: 0.12,
  motorway_link: 0.1,
  trunk: 0.1,
  trunk_link: 0.08,
  primary: 0.08,
  primary_link: 0.06,
  secondary: 0.05,
  secondary_link: 0.04,
  tertiary: 0.02,
  residential: -0.03,
  living_street: -0.06,
  service: -0.06,
  unclassified: -0.02,
};

const TRAFFIC_ICON: Record<TrafficLevel, string> = {
  clear: '🟢',
  light: '🚗',
  steady: '🚦',
  busy: '🟠',
  jammed: '🔴',
};

export interface TrafficInput {
  /** The local hour the drive is at, 0-23. */
  hour: number;
  /** JS day-of-week: 0 Sunday … 6 Saturday. */
  weekday: number;
  /** The road's own OSM class (a `RoamSegment` highway), or null. */
  roadClass: string | null;
  weather: WeatherNow | null;
  /** Incidents AZ 511 reports inside `TRAFFIC_EVENT_RADIUS_M`. */
  incidents?: number;
  /** How many of those shut the road. */
  closures?: number;
  /** The nearest incident's roadway, for the sentence. */
  nearest?: string | null;
  /** Whether the AZ 511 event feed answered at all. */
  live?: boolean;
  /** Why the live feed could not be read, when it could not. */
  error?: string | null;
}

export interface TrafficReading {
  level: TrafficLevel;
  /** 0-1: how much of the road's capacity is in use. */
  share: number;
  /** How many 3D vehicles to place on the drive. */
  vehicles: number;
  /** 0-1: how fast traffic is moving, against a free-flowing road. */
  speedShare: number;
  /** What the HUD says: `🚦 steady traffic · 8 vehicles`. */
  label: string;
  /** Where the reading came from, in one sentence. */
  note: string;
  source: 'live' | 'estimated';
}

/**
 * How busy the road under the car is.
 *
 * Two halves, and which one is in force is said out loud. The BASE is the
 * hour's own curve moved by the road's class and the weather — a commute on a
 * motorway in the rain is the busiest this page can describe. The LIVE half is
 * AZ 511's own events within the drive's radius: each incident adds, a closure
 * adds more, and the note names the nearest one. A feed that could not be read
 * (no key, a refused key, a throttled box) leaves the estimate standing, because
 * a drive must not lose its traffic level to a credential — what it must never
 * do is call an estimate live.
 */
export function trafficCondition(input: TrafficInput): TrafficReading {
  const hour = ((Math.round(Number.isFinite(input.hour) ? input.hour : 12) % 24) + 24) % 24;
  const weekend = input.weekday === 0 || input.weekday === 6;
  const curve = weekend ? WEEKEND_HOURS : WEEKDAY_HOURS;
  let share = curve[hour] ?? 0.2;
  share += CLASS_SHARE[(input.roadClass ?? '').toLowerCase()] ?? 0;
  if (input.weather?.snow) {
    share += 0.14;
  } else if (input.weather?.wet) {
    share += 0.08;
  } else if (input.weather?.fog) {
    share += 0.06;
  } else if (input.weather?.overcast) {
    share += 0.02;
  }
  const incidents = Math.max(0, Math.floor(input.incidents ?? 0));
  const closures = Math.max(0, Math.min(incidents, Math.floor(input.closures ?? 0)));
  // Three incidents already describe a bad road, and a closure outweighs any
  // number of lane restrictions: the road is gone rather than slower.
  share = clamp(share + Math.min(3, incidents) * 0.1 + Math.min(2, closures) * 0.12, 0, 1);
  const level: TrafficLevel =
    share < 0.22
      ? 'clear'
      : share < 0.38
        ? 'light'
        : share < 0.58
          ? 'steady'
          : share < 0.78
            ? 'busy'
            : 'jammed';
  const vehicles = Math.min(
    TRAFFIC_VEHICLES_MAX,
    Math.max(0, Math.round(TRAFFIC_VEHICLES_MAX * share)),
  );
  // A jam does not stop: it creeps at about a fifth of a free-flowing road, so
  // the models keep moving and an oncoming car still passes.
  const speedShare = clamp(1 - 0.8 * share ** 1.2, 0.15, 1);
  const wording = level === 'clear' ? 'no traffic' : `${level} traffic`;
  return {
    level,
    share,
    vehicles,
    speedShare,
    // "7 vehicles" read as seven cars in the road ahead, and the road ahead was
    // empty on every frame (bench 2026-12-11): the number is the whole street's
    // traffic, so it says where it is.
    label: `${TRAFFIC_ICON[level]} ${wording} · ${vehicles} ${vehicles === 1 ? 'vehicle' : 'vehicles'} nearby`,
    note: trafficSourceLine(input, incidents, closures),
    source: input.live ? 'live' : 'estimated',
  };
}

/** The sentence under the level: whose number this is, and why it is one. */
function trafficSourceLine(input: TrafficInput, incidents: number, closures: number): string {
  const clock = `${clockHourText(input.hour)} on a ${dayName(input.weekday)}`;
  if (input.live) {
    if (incidents === 0) {
      return `AZ 511 · no incidents within ${Math.round(TRAFFIC_EVENT_RADIUS_M / 1000)} km of this drive · ${clock}`;
    }
    const closing = closures > 0 ? `, ${closures} closing the road` : '';
    const where = input.nearest ? ` · nearest on ${input.nearest}` : '';
    return `AZ 511 · ${incidents} incident${incidents === 1 ? '' : 's'} within ${
      Math.round(TRAFFIC_EVENT_RADIUS_M / 1000)
    } km${closing}${where} · ${clock}`;
  }
  // No key and a dead feed are different fixes, so they are different sentences.
  // A driver does not have an AZ 511 key and cannot get one: the sentence says
  // what the road is, not which environment variable the host is missing.
  const why = input.error
    ? `the live feed could not be read (${clipSentence(input.error, 80)})`
    : 'no live traffic feed is configured';
  return `estimated from ${clock} · ${why}`;
}

/**
 * A shell sentence trimmed to fit a HUD line, cut at a WORD boundary.
 *
 * A refusal is routinely longer than the chip holding it (`AZ 511 refused the
 * key (Invalid Key). Set a current developer key in AZ511_API_KEY and restart
 * the host.`), and the plain `.slice(0, 80)` this replaced cut mid-word and
 * left the opening parenthesis unclosed — which reads as a bug in the page
 * rather than as a long answer from the shell. The FIRST sentence is kept
 * whole whenever it fits, because that is the one that says what happened;
 * the advice after it is the part worth losing.
 */
export function clipSentence(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!Number.isFinite(max) || max <= 1) return '';
  if (clean.length <= max) return clean;
  const end = clean.search(/[.!?](\s|$)/);
  if (end >= 0 && end + 1 <= max) return clean.slice(0, end + 1);
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  // A cut that landed INSIDE a word backs up to the space; a single word too
  // long for the chip has no boundary to find and keeps the cut.
  const body = (space > 0 && cut.length > space + 1 ? cut.slice(0, space) : cut).replace(
    /[\s(:,;.\-[{]+$/,
    '',
  );
  return `${body}…`;
}

/** `5 PM`, from a 24-hour clock. */
function clockHourText(hour: number): string {
  const at = ((Math.round(Number.isFinite(hour) ? hour : 12) % 24) + 24) % 24;
  const twelve = at % 12 === 0 ? 12 : at % 12;
  return `${twelve} ${at < 12 ? 'AM' : 'PM'}`;
}

function dayName(weekday: number): string {
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const at = ((Math.round(Number.isFinite(weekday) ? weekday : 1) % 7) + 7) % 7;
  return names[at] ?? 'day';
}

/** The paints a traffic car wears, cycled deterministically. */
export type TrafficTone = 'white' | 'silver' | 'slate' | 'red' | 'blue';

export const TRAFFIC_TONES: readonly TrafficTone[] = ['white', 'silver', 'slate', 'red', 'blue'];

export interface TrafficCar {
  /** Metres along the drive's own route. */
  metres: number;
  /** +1 the driver's carriageway, -1 the oncoming one. */
  lane: 1 | -1;
  tone: TrafficTone;
}

export interface TrafficFleet {
  /** The route's length in metres. */
  routeMetres: number;
  /** 0-1 from `trafficCondition`: the spacing follows it. */
  share: number;
  /** How many cars to place. */
  count: number;
  /** Seconds since the drive started; the cars keep their own clock. */
  elapsedSec: number;
}

/**
 * Where the traffic is at this second.
 *
 * The cars are anchored to the ROUTE, not to the player: a car at 140 m is at
 * 140 m whether or not anybody is driving, which is what makes passing one
 * meaningful. Both carriageways are used and the oncoming lane travels the
 * other way, so a two-way street reads as one. `share` sets the SPACING (10 m
 * nose to tail in a jam, 55 m on a quiet road), so the level is visible as
 * density and not only as a count — six cars spread over a mile is a clear
 road
 * and six cars nose to tail is a jam.
 */
export function trafficCars(fleet: TrafficFleet): TrafficCar[] {
  const route = Number.isFinite(fleet.routeMetres) ? fleet.routeMetres : 0;
  const count = Math.max(0, Math.min(TRAFFIC_VEHICLES_MAX, Math.floor(fleet.count)));
  if (route < 10 || count === 0) {
    return [];
  }
  const share = clamp(Number.isFinite(fleet.share) ? fleet.share : 0.3, 0, 1);
  const spacing = 10 + 45 * (1 - share);
  const speed = Math.max(1.5, (1 - 0.8 * share ** 1.2) * 14);
  const elapsed = Math.max(0, Number.isFinite(fleet.elapsedSec) ? fleet.elapsedSec : 0);
  const wrap = (value: number) => ((value % route) + route) % route;
  const cars: TrafficCar[] = [];
  for (let index = 0; index < count; index += 1) {
    const lane: 1 | -1 = index % 2 === 0 ? 1 : -1;
    // A little unevenness, so a queue is not a row of beads.
    const jitter = ((index * 37) % 11) - 5;
    const base = spacing * (index + 1) + jitter;
    const metres = lane === 1 ? wrap(base + speed * elapsed) : wrap(route - base - speed * elapsed);
    cars.push({ metres, lane, tone: TRAFFIC_TONES[(index * 3 + 1) % TRAFFIC_TONES.length] });
  }
  return cars;
}

/**
 * How close a traffic car has to be for the drive to call it a hit, in metres.
 *
 * Centre to centre: two cars touch at about 1.9 m (the player's body samples
 * reach 0.95 m either side of its centre line), and the traffic sits 2.6 m off
 * the centre line in each lane — so the radius has to stay UNDER a lane offset
 * or merely passing a car in the next lane would count as a crash.
 */
export const TRAFFIC_HIT = {
  radiusM: 2.4,
} as const;

/**
 * Whether the car has reached one of the cars the layer is drawing.
 *
 * The road's traffic is a model on its own clock (`trafficCars`), so a hit is
 * the car's position against wherever those cars are THIS frame — not a stored
 * crash. The caller stops the step and the traffic moves on, which is what
 * makes a collision a moment rather than a wall.
 */
export function trafficHitAt(
  cars: readonly { lat: number; lon: number }[],
  lat: number,
  lon: number,
): boolean {
  if (!cars.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return false;
  }
  return cars.some((car) => haversineMetres(lat, lon, car.lat, car.lon) <= TRAFFIC_HIT.radiusM);
}

/**
 * The rear-view mirror: what sits behind the car, and where on the glass.
 *
 * A windscreen covers the half of the road the driver is not watching, which is
 * exactly the half the traffic comes from, so the page keeps a small mirror.
 */
export const MIRROR = {
  /** Metres behind the car the glass reaches. */
  windowM: 40,
  /**
   * Half the ground the glass shows, either side of the car, in metres.
   *
   * Wider than a lane on purpose: the player drives the centre line while the
   * traffic model puts each carriageway 2.6 m off it, so a projection as narrow
   * as one lane would pin every car to an edge.
   */
  halfWidthM: 6.5,
  /** Cars drawn at once: past this the glass is a queue, not a mirror. */
  maxCars: 6,
} as const;

export interface MirrorCar {
  /** -1 the left edge of the glass, +1 the right, 0 straight behind. */
  x: number;
  /** 0 at the bumper, 1 at the far edge of the glass. */
  depth: number;
  /** The paint the model wears, so the mirror and the road agree. */
  tone: TrafficTone;
  /** A police car behind you reads differently on the glass. */
  police: boolean;
}

/**
 * The cars behind the car, on the glass's own coordinates.
 *
 * It projects the placements the layer is DRAWING rather than the fleet's own
 * metres, so the mirror shows the cars a driver can see ahead of them at the
 * positions they are really at — and it keeps working on a box that draws no
 * models, because the mirror is DOM and the cars are not. `forward` is the
 * offset along the car's heading, so only what is BEHIND is kept: a car a metre
 * ahead is in the windscreen, not the mirror. Left and right are the driver's
 * own, so a car in the oncoming lane (5.2 m to the left) sits at the left of the
 * glass, which is where a rear-view mirror puts it.
 */
export function mirrorView(
  cars: readonly { lat: number; lon: number; tone?: TrafficTone; police?: boolean }[],
  lat: number,
  lon: number,
  bearing: number,
  windowM: number = MIRROR.windowM,
  halfWidthM: number = MIRROR.halfWidthM,
): MirrorCar[] {
  if (!cars.length || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return [];
  }
  const reach = Number.isFinite(windowM) && windowM > 1 ? windowM : MIRROR.windowM;
  const half =
    Number.isFinite(halfWidthM) && halfWidthM > 0.5 ? halfWidthM : MIRROR.halfWidthM;
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const angle = toRadians(Number.isFinite(bearing) ? bearing : 0);
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const behind: MirrorCar[] = [];
  for (const car of cars) {
    if (!Number.isFinite(car.lat) || !Number.isFinite(car.lon)) {
      continue;
    }
    const north = (car.lat - lat) * CITY.metresPerDegree;
    const east = (car.lon - lon) * CITY.metresPerDegree * cosLat;
    const forward = north * cos + east * sin;
    const side = east * cos - north * sin;
    if (forward >= 0 || forward < -reach || Math.abs(side) > half) {
      continue;
    }
    behind.push({
      x: clamp(side / half, -1, 1),
      depth: -forward / reach,
      tone: car.tone ?? 'slate',
      police: car.police === true,
    });
  }
  return behind.sort((a, b) => a.depth - b.depth).slice(0, MIRROR.maxCars);
}

// ---------------------------------------------------------------------------
// The police: where they are posted, what the limit is, and when they react
// ---------------------------------------------------------------------------

/**
 * The police, and what they care about.
 *
 * The numbers are a street's, not a simulator's: a patrol car creeps so a
 * parked cruiser is not a parked car, a few miles over is not a crime until it
 * holds, and a pursuit closes at the limit times a generous factor because the
 * point is to be caught eventually rather than to lose the car on a straight.
 */
export const POLICE = {
  /** Patrol cars posted on one street, at most. */
  count: 3,
  /** A patrol car's own pace along the road, mph. */
  patrolMph: 18,
  /** Over the posted limit by this much starts a pursuit... */
  toleranceMph: 6,
  /** ...for this long, so a burst of speed past a driveway is not a crime. */
  speedingMs: 2_200,
  /** An infraction older than this cannot start a pursuit on its own. */
  infractionMs: 10_000,
  /** A pursuit closes at the limit times this... */
  chaseFactor: 1.6,
  /** ...up to this, so a residential street's cruiser is not a dragster. */
  chaseMaxMph: 85,
  /** Inside this a chasing car has you. */
  caughtM: 9,
  /** Inside this a cruiser fires; outside it the pursuit is still closing. */
  fireM: 34,
  /** One police round each this often while the car is in range. */
  fireMs: 1_400,
  /** How long a police round takes to cross the gap it was fired across. */
  shotFlightMs: 450,
  /** How long the lights say `pulled over` before the car goes back on patrol. */
  pulledMs: 6_000,
  /** A pursuit with nothing illegal for this long stands down. */
  giveUpMs: 6_000,
  /** A chasing car this far behind has lost the car... */
  escapeM: 240,
  /** ...once the pursuit has had this long to close the gap. */
  escapeGraceMs: 3_000,
  /** A police car is drawn (strobing) inside this distance. */
  strobeM: 150,
  /** Metres behind the car a cruiser resumes patrol after pulling somebody over. */
  resumeBehindM: 30,
} as const;

/**
 * The posted limit for a road class, in mph.
 *
 * The class comes from OpenStreetMap's own `highway` tag (`roadClassAt`), so a
 * residential street is a 25 and a trunk road is a 55 without anybody typing a
 * number: the limit a player is judged against is the road they are on. An
 * unknown stretch gets a street's 30 rather than a freeway's, because a limit
 * nobody can see is the one a drive must not be punished for.
 */
export function speedLimitMph(roadClass: string | null | undefined): number {
  switch ((roadClass ?? '').toLowerCase()) {
    case 'motorway':
    case 'motorway_link':
      return 65;
    case 'trunk':
    case 'trunk_link':
      return 55;
    case 'primary':
    case 'primary_link':
      return 45;
    case 'secondary':
    case 'secondary_link':
      return 35;
    case 'tertiary':
    case 'tertiary_link':
      return 30;
    case 'residential':
    case 'living_street':
    case 'service':
      return 25;
    default:
      return 30;
  }
}

export type PoliceAlert = 'none' | 'speeding' | 'infraction';

/**
 * Whether the police have a reason to put their lights on.
 *
 * A hydrant or a car hit is an infraction for ten seconds however fast the
 * driver then goes; otherwise it is sustained speeding — over the limit by the
 * tolerance, held for the window — so a hill that takes a heavy foot does not
 * start a pursuit. Both are facts about THIS moment, so the caller resets what
 * it has to and nothing is remembered across a stop.
 */
export function policeAlert(input: {
  overMs: number;
  infractionAtMs?: number | null;
  nowMs: number;
}): PoliceAlert {
  const now = Number.isFinite(input.nowMs) ? input.nowMs : 0;
  const at = input.infractionAtMs;
  if (
    typeof at === 'number' &&
    Number.isFinite(at) &&
    now >= at &&
    now - at <= POLICE.infractionMs
  ) {
    return 'infraction';
  }
  const over = Number.isFinite(input.overMs) ? input.overMs : 0;
  return over >= POLICE.speedingMs ? 'speeding' : 'none';
}

/**
 * Where the patrol cars are posted along this street, in metres from its start.
 *
 * Random-looking and REPEATABLE: the offset comes from a hash of the slot, so a
 * reload puts the same cruisers on the same road instead of teleporting them,
 * and a street 350 m long carries one while a mile carries three. Each post sits
 * inside its own slot with a jitter, so they are spread out rather than bunched
 * at the ends.
 */
export function patrolPosts(routeMetres: number, count: number = POLICE.count): number[] {
  const route = Number.isFinite(routeMetres) ? routeMetres : 0;
  if (route < 40 || count < 1) {
    return [];
  }
  const posts = Math.max(1, Math.min(POLICE.count, Math.floor(route / 350) || 1));
  const total = Math.min(Math.floor(count), posts);
  const slot = route / (total + 1);
  const out: number[] = [];
  for (let index = 0; index < total; index += 1) {
    const noise = Math.sin((index + 1) * 127.1 + 311.7) * 43758.5453;
    const jitter = (noise - Math.floor(noise) - 0.5) * slot * 0.7;
    out.push(Math.max(5, Math.min(route - 5, slot * (index + 1) + jitter)));
  }
  return out;
}

/** Every this many metres of solo driving is worth one point. */
export const SOLO_SCORE_STEP_M = 100;

/** A patrol car's next position, wrapped inside its own road. */
export function patrolStep(metres: number, metresStep: number, routeMetres: number): number {
  const route = Number.isFinite(routeMetres) ? routeMetres : 0;
  if (route < 1 || !Number.isFinite(metres) || !Number.isFinite(metresStep)) {
    return 0;
  }
  return (((metres + metresStep) % route) + route) % route;
}

// ---------------------------------------------------------------------------
// Signage: what a junction says, and what a freeway signs before an exit
// ---------------------------------------------------------------------------

/**
 * How close a named crossing way must come to the drive to be a junction.
 *
 * A way is a line, and the drive runs along the middle of its own: a street
 * whose nearest vertex is 20 m off is the street at the corner, while one 60 m
 * away is the next block and signs nothing here.
 */
export const INTERSECTION_M = 26;
/** A `traffic_signals` node this close to the crossing is that junction's own. */
export const INTERSECTION_SIGNAL_M = 32;
/** The most junctions one drive names, so a long avenue cannot flood the page. */
export const INTERSECTION_MAX = 24;
/** Two crossings closer together than this are one junction, not two. */
const INTERSECTION_MERGE_M = 30;
/** How far off the line an exit node may sit and still be this freeway's. */
export const EXIT_OFF_M = 70;
/**
 * How far before an exit the advance guide sign stands.
 *
 * A mile is what a US freeway uses for the first advance sign, and it is also
 * the distance at which three exits' names still read from a moving car.
 */
export const ADVANCE_SIGN_M = 1609;
/** How far before the ramp the exit-direction sign stands. */
export const EXIT_SIGN_M = 120;
/** How many upcoming exits one guide sign lists. */
export const GUIDE_SIGN_EXITS = 3;
/** The most overhead signs one drive puts up, so a long freeway stays a drive. */
export const GUIDE_SIGNS_MAX = 12;
/** How far to the right of the centre line a street-name blade stands. */
export const BLADE_ACROSS_M = 8.5;

/**
 * How far off the line a signal's POLE stands. The arm reaches back over the
 * carriageway from it, so the head hangs above the lane rather than beside it.
 */
export const SIGNAL_ACROSS_M = 7;

/** A surface-street junction the drive passes, and the street that crosses it. */
export interface RoadIntersection {
  id: string;
  lat: number;
  lon: number;
  /** Distance along the drive, in metres from its first point. */
  alongM: number;
  /** The crossing street's own OpenStreetMap name, as it is spelled there. */
  crossName: string;
  /** Whether a `traffic_signals` node stands at this junction. */
  signal: boolean;
}

/** A freeway exit the drive passes, read from its `motorway_junction` node. */
export interface FreewayExit {
  id: string;
  lat: number;
  lon: number;
  alongM: number;
  /** The exit number the signposts carry (`12`, `12B`), or null for none. */
  ref: string | null;
  /** What the exit leads to, from `name` or `destination`. */
  name: string | null;
}

/** A name folded for comparison: case, runs of space and a full stop are noise. */
export function streetNameKey(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/\./g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface LocalOffset {
  north: number;
  east: number;
}

/** A point's offset in metres from another, on the flat ground of a street. */
function localOffset(fromLat: number, fromLon: number, lat: number, lon: number): LocalOffset {
  const cosLat = Math.max(0.01, Math.cos(toRadians((fromLat + lat) / 2)));
  return {
    north: (lat - fromLat) * CITY.metresPerDegree,
    east: (lon - fromLon) * CITY.metresPerDegree * cosLat,
  };
}

/**
 * Where a point falls along the drive's own line, and how far off it.
 *
 * The projection is onto each SEGMENT, not onto its vertices: a cross street's
 * nearest vertex can be 40 m from a road it meets at right angles, and an exit
 * node sits a few metres off the carriageway by design.
 */
export function alongPath(
  points: readonly RoamPoint[],
  lat: number,
  lon: number,
): { alongM: number; offM: number } {
  let best = { alongM: 0, offM: Infinity };
  let travelled = 0;
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.01)) {
      continue;
    }
    const point = localOffset(from.lat, from.lon, lat, lon);
    const segment = localOffset(from.lat, from.lon, to.lat, to.lon);
    const length2 = segment.east * segment.east + segment.north * segment.north;
    const along =
      length2 > 0
        ? Math.max(
            0,
            Math.min(1, (point.east * segment.east + point.north * segment.north) / length2),
          )
        : 0;
    const offEast = point.east - segment.east * along;
    const offNorth = point.north - segment.north * along;
    const offM = Math.hypot(offEast, offNorth);
    if (offM < best.offM) {
      best = { alongM: travelled + span * along, offM };
    }
    travelled += span;
  }
  return best;
}

/** The point on the drive `alongM` from its start, and the way it runs there. */
export function pathAt(
  points: readonly RoamPoint[],
  alongM: number,
): { lat: number; lon: number; bearing: number } | null {
  if (!points.length) {
    return null;
  }
  if (points.length === 1) {
    return { lat: points[0].lat, lon: points[0].lon, bearing: 0 };
  }
  let travelled = 0;
  const target = Math.max(0, alongM);
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
    if (!(span > 0.01)) {
      continue;
    }
    if (travelled + span >= target || index === points.length - 1) {
      const blend = Math.max(0, Math.min(1, (target - travelled) / span));
      return {
        lat: from.lat + (to.lat - from.lat) * blend,
        lon: from.lon + (to.lon - from.lon) * blend,
        bearing: bearingBetween(from.lat, from.lon, to.lat, to.lon),
      };
    }
    travelled += span;
  }
  const last = points[points.length - 1];
  return { lat: last.lat, lon: last.lon, bearing: 0 };
}

/** A point `acrossM` to the right of the drive at `alongM`. */
export function roadsideAt(
  points: readonly RoamPoint[],
  alongM: number,
  acrossM: number,
): { lat: number; lon: number } | null {
  const at = pathAt(points, alongM);
  if (!at) {
    return null;
  }
  return offsetPoint(at.lat, at.lon, Math.abs(acrossM), at.bearing + (acrossM > 0 ? 90 : -90));
}

/** How many lanes a way is worth: a wider road is the one that names a junction. */
function wayRank(highway: string): number {
  switch (highway) {
    case 'motorway':
    case 'trunk':
      return 0;
    case 'primary':
      return 1;
    case 'secondary':
      return 2;
    case 'tertiary':
      return 3;
    default:
      return 4;
  }
}

/**
 * The crossings along the drive, and whether a signal stands at each.
 *
 * A junction is a NAMED way that comes within `INTERSECTION_M` of the line, so
 * the name on a blade is the street's own and never the road it is being read
 * from. Two readings of one corner (the two halves of a divided avenue, a way
 * split at the junction) merge into one, preferring the signalised, wider one.
 */
export function parseIntersections(
  payload: unknown,
  points: readonly RoamPoint[],
  furniture: readonly StreetFurniture[] = [],
  ownNames: ReadonlySet<string> = new Set<string>(),
): RoadIntersection[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements) || points.length < 2) {
    return [];
  }
  interface Candidate extends RoadIntersection {
    /** A wider street is the one that names a corner read twice. */
    rank: number;
  }
  const signals = furniture.filter((item) => item.kind === 'traffic_signals');
  const candidates: Candidate[] = [];
  for (const raw of elements) {
    const way = raw as {
      type?: unknown;
      id?: unknown;
      tags?: Record<string, string>;
      geometry?: { lat?: number; lon?: number }[];
    };
    if (way.type !== 'way' || !Array.isArray(way.geometry) || way.geometry.length < 2) {
      continue;
    }
    const highway = (way.tags?.['highway'] ?? '').trim().toLowerCase();
    if (!DRIVABLE.has(highway)) {
      continue;
    }
    const name = (way.tags?.['name'] ?? '').trim();
    const key = streetNameKey(name);
    if (!key || ownNames.has(key)) {
      continue;
    }
    let nearest: { lat: number; lon: number; alongM: number; offM: number } | null = null;
    for (const vertex of way.geometry) {
      if (typeof vertex?.lat !== 'number' || typeof vertex?.lon !== 'number') {
        continue;
      }
      const at = alongPath(points, vertex.lat, vertex.lon);
      if (!nearest || at.offM < nearest.offM) {
        nearest = { lat: vertex.lat, lon: vertex.lon, alongM: at.alongM, offM: at.offM };
      }
    }
    if (!nearest || nearest.offM > INTERSECTION_M) {
      continue;
    }
    const signal = signals.some(
      (item) =>
        haversineMetres(item.lat, item.lon, nearest.lat, nearest.lon) <=
        INTERSECTION_SIGNAL_M,
    );
    candidates.push({
      id: String(way.id ?? `${nearest.lat}:${nearest.lon}`),
      lat: nearest.lat,
      lon: nearest.lon,
      alongM: nearest.alongM,
      crossName: name,
      signal,
      rank: wayRank(highway),
    });
  }
  candidates.sort((a, b) => a.alongM - b.alongM);
  const out: RoadIntersection[] = [];
  for (const candidate of candidates) {
    const prior = out[out.length - 1];
    if (prior && candidate.alongM - prior.alongM <= INTERSECTION_MERGE_M) {
      // One corner read twice: keep the signalised reading, then the wider
      // street, and otherwise the first the map listed.
      const better =
        candidate.signal !== prior.signal
          ? candidate.signal
          : (candidate as Candidate).rank < (prior as Candidate).rank;
      if (better) {
        out[out.length - 1] = candidate;
      }
      continue;
    }
    out.push(candidate);
  }
  return out.slice(0, INTERSECTION_MAX);
}

/** The exits the drive passes, in drive order, deduped. */
export function parseExits(payload: unknown, points: readonly RoamPoint[]): FreewayExit[] {
  const elements = (payload as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(elements) || points.length < 2) {
    return [];
  }
  const out: FreewayExit[] = [];
  for (const raw of elements) {
    const row = raw as {
      type?: unknown;
      id?: unknown;
      lat?: unknown;
      lon?: unknown;
      tags?: Record<string, string>;
    };
    if (row.type !== 'node' || !Number.isFinite(row.lat) || !Number.isFinite(row.lon)) {
      continue;
    }
    if ((row.tags?.['highway'] ?? '').trim().toLowerCase() !== 'motorway_junction') {
      continue;
    }
    const lat = row.lat as number;
    const lon = row.lon as number;
    const at = alongPath(points, lat, lon);
    if (at.offM > EXIT_OFF_M) {
      continue;
    }
    const ref = (row.tags?.['ref'] ?? '').trim() || null;
    const named = (row.tags?.['name'] ?? row.tags?.['destination'] ?? '').trim();
    out.push({
      id: String(row.id ?? `${lat}:${lon}`),
      lat,
      lon,
      alongM: at.alongM,
      ref,
      name: named ? named.split(';')[0].trim() || null : null,
    });
  }
  out.sort((a, b) => a.alongM - b.alongM || (a.ref ?? '').localeCompare(b.ref ?? ''));
  const deduped: FreewayExit[] = [];
  for (const exit of out) {
    const prior = deduped[deduped.length - 1];
    if (prior && Math.abs(exit.alongM - prior.alongM) < 40 && exit.ref === prior.ref) {
      continue;
    }
    deduped.push(exit);
  }
  return deduped;
}

/** Two rings of one drive name the same corner once, on the same path. */
export function mergeIntersections(
  existing: readonly RoadIntersection[],
  incoming: readonly RoadIntersection[],
): RoadIntersection[] {
  const merged = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) {
    merged.set(row.id, row);
  }
  return [...merged.values()]
    .sort((a, b) => a.alongM - b.alongM)
    .slice(0, INTERSECTION_MAX);
}

/** Two rings of one drive name the same exit once. */
export function mergeExits(
  existing: readonly FreewayExit[],
  incoming: readonly FreewayExit[],
): FreewayExit[] {
  const merged = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) {
    merged.set(row.id, row);
  }
  return [...merged.values()]
    .sort((a, b) => a.alongM - b.alongM)
    .slice(0, INTERSECTION_MAX);
}

/** What the HUD says the map is really carrying, for the signage read-back. */
export function signageTally(
  intersections: readonly RoadIntersection[],
  signs: readonly OverheadSign[],
): string {
  const signals = intersections.filter((row) => row.signal).length;
  const guide = signs.filter((row) => row.kind === 'guide').length;
  const exits = signs.length - guide;
  const parts: string[] = [];
  if (intersections.length) {
    parts.push(`${intersections.length} crossings`);
    if (signals) {
      parts.push(`${signals} signalled`);
    }
  }
  if (guide) {
    parts.push(`${guide} guide sign${guide === 1 ? '' : 's'}`);
  }
  if (exits) {
    parts.push(`${exits} exit sign${exits === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/** Distance as a sign writes it: one decimal to ten miles, whole miles after. */
export function milesText(metres: number): string {
  const miles = Math.max(0, Number.isFinite(metres) ? metres : 0) / 1609.344;
  if (miles < 0.05) {
    return 'now';
  }
  if (miles < 9.95) {
    return `${miles.toFixed(1)} mi`;
  }
  return `${Math.round(miles)} mi`;
}

/** What a guide sign calls an exit, whether or not the map numbered it. */
export function exitNumber(ref: string | null | undefined): string {
  const clean = (ref ?? '').trim().toUpperCase();
  return clean ? `EXIT ${clean}` : 'EXIT';
}

/** One overhead sign, and the exact words it carries. */
export interface OverheadSign {
  id: string;
  lat: number;
  lon: number;
  /** A guide sign lists the exits ahead; an exit sign names the ramp. */
  kind: 'guide' | 'exit';
  /** The sign's words, top to bottom. */
  lines: string[];
  exitRef: string | null;
}

/**
 * The overhead signs a freeway carries for its exits.
 *
 * Two per exit, and each answers a different question. The ADVANCE sign stands a
 * mile out for the exits in the order a driver meets them — what the next three
 * are and how far each is — which is the sign that actually lets somebody pick
 * a lane. The EXIT sign stands at the ramp itself: the number, and the road it
 * leads to. A drive that starts too late for an advance sign (the exit is
 * already nearer than a mile) simply has none; nothing is placed at a negative
 * distance to pretend otherwise.
 */
export function overheadSigns(
  points: readonly RoamPoint[],
  exits: readonly FreewayExit[],
): OverheadSign[] {
  const ordered = exits
    .filter((exit) => Number.isFinite(exit.alongM) && exit.alongM > 0)
    .slice()
    .sort((a, b) => a.alongM - b.alongM);
  const signs: OverheadSign[] = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const exit = ordered[index];
    if (signs.length >= GUIDE_SIGNS_MAX) {
      break;
    }
    const advanceM = exit.alongM - ADVANCE_SIGN_M;
    if (advanceM >= 40) {
      const place = pathAt(points, advanceM);
      if (place) {
        const ahead = ordered.slice(index, index + GUIDE_SIGN_EXITS);
        signs.push({
          id: `guide:${exit.id}`,
          lat: place.lat,
          lon: place.lon,
          kind: 'guide',
          exitRef: exit.ref,
          lines: ahead.map((row) => {
            const name = row.name ? ` ${row.name}` : '';
            return `${exitNumber(row.ref)}${name} · ${milesText(row.alongM - advanceM)}`;
          }),
        });
      }
    }
    const rampM = exit.alongM - EXIT_SIGN_M;
    if (rampM >= 20) {
      const place = pathAt(points, rampM);
      if (place) {
        signs.push({
          id: `exit:${exit.id}`,
          lat: place.lat,
          lon: place.lon,
          kind: 'exit',
          exitRef: exit.ref,
          lines: [exitNumber(exit.ref), ...(exit.name ? [exit.name] : [])],
        });
      }
    }
  }
  return signs.slice(0, GUIDE_SIGNS_MAX);
}

// ---------------------------------------------------------------------------
// Message signs: the roadside boards, and the one nearest the car
// ---------------------------------------------------------------------------

/**
 * How near a sign has to be for the drive to show its board.
 *
 * 1.2 km is about a minute at street speed and the distance at which a board
 * beside THIS street is the one a driver is about to pass; a sign on the next
 * freeway is somebody else's message.
 */
export const SIGN_RADIUS_M = 1200;

/** The least a sign needs to be readable as a board. */
export interface SignBoard {
  lat: number;
  lon: number;
  name: string;
  roadway: string;
  /** One entry per board PAGE; each can hold several lines. */
  messages: readonly string[];
}

/**
 * A sign's displayable lines.
 *
 * The API sends one string per rotating PAGE with `\r\n` between lines and runs
 * of spaces between columns, so a raw value would draw as one padded row. Each
 * page is split on its line breaks, the columns are collapsed to single spaces
 * and blank lines are dropped — spacing on a real board is not content — while
 * every page's lines keep the order the sign shows them in.
 */
export function signLines(sign: { messages: readonly string[] }): string[] {
  const lines: string[] = [];
  for (const page of sign.messages ?? []) {
    for (const line of String(page).split(/\r\n|\r|\n/)) {
      const clean = line.replace(/\s+/g, ' ').trim();
      if (clean) {
        lines.push(clean);
      }
    }
  }
  return lines;
}

/**
 * How many boards the drive stands beside the road at once.
 *
 * A street passes two or three within a kilometre — an on-ramp board, a
 * regulation board, the next one along — and every board is a DOM node painted
 * over a moving map. The whole state's signs are still read; only what is near
 * the car is drawn, nearest first.
 */
export const SIGN_BOARDS_MAX = 3;

/** The signs inside `radiusM`, nearest first, at most `limit` of them. */
export function nearestSigns<T extends SignBoard>(
  signs: readonly T[],
  lat: number,
  lon: number,
  radiusM: number,
  limit: number,
): { sign: T; distanceM: number }[] {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(limit > 0)) {
    return [];
  }
  const found: { sign: T; distanceM: number }[] = [];
  for (const sign of signs ?? []) {
    if (!Number.isFinite(sign.lat) || !Number.isFinite(sign.lon)) {
      continue;
    }
    const distanceM = haversineMetres(lat, lon, sign.lat, sign.lon);
    if (!(distanceM <= radiusM)) {
      continue;
    }
    found.push({ sign, distanceM });
  }
  // Ties keep the order the shell sent, so a board cannot swap places between
  // two ticks and be rebuilt for nothing.
  found.sort((left, right) => left.distanceM - right.distanceM);
  return found.slice(0, Math.floor(limit));
}

/** The nearest sign inside `radiusM`, and how far away it is. */
export function nearestSign<T extends SignBoard>(
  signs: readonly T[],
  lat: number,
  lon: number,
  radiusM: number,
): { sign: T; distanceM: number } | null {
  return nearestSigns(signs, lat, lon, radiusM, 1)[0] ?? null;
}

/** `140 m away` under a kilometre, then `1.4 mi away`. */
export function signDistanceText(metres: number): string {
  const away = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  if (away < 1000) {
    return `${Math.round(away)} m away`;
  }
  return `${(away / 1609.344).toFixed(1)} mi away`;
}

/**
 * Whether an answer is the service REFUSING TO QUEUE rather than a bad query.
 *
 * Overpass answers its own capacity with 502 and a body saying every query
 * worker is busy; 503/504 are the same shape behind a mirror, and 429 is the
 * per-client limit. Those are worth one more ask, and worth their own sentence
 * — where a 400 means this app's query is wrong and no retry helps.
 */
export function overpassBusy(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Reject if `promise` has not settled inside `ms`.
 *
 * The request itself is not cancelled — the page only stops waiting on it, so
 * every roam ends in a sentence (`RoamOutcome 'no-answer'`) instead of a button
 * that never comes back.
 */
export function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A roam's cache key: 3 decimals is ~110 m, the width of a city block. */
export function roamCacheKey(lat: number, lon: number): string {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

/** A cached roam is reused for `FREE_ROAM.cacheMs`; a clock that moved back is not. */
export function roamCacheFresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= 0 && age < FREE_ROAM.cacheMs;
}

/**
 * A street this box stored is reused for `FREE_ROAM.savedTtlMs` without asking
 * the map service again; a clock that moved back is not evidence it is fresh.
 */
export function savedRoadFresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= 0 && age < FREE_ROAM.savedTtlMs;
}

/**
 * A stored street is old enough to check quietly: it still drives, and the map
 * is asked in the background rather than in front of the press.
 */
export function savedRoadNeedsRefresh(atMs: number, nowMs: number): boolean {
  const age = nowMs - atMs;
  return age >= FREE_ROAM.refreshAfterMs;
}

/**
 * What the next press will spend its time on, decided before it starts.
 *
 * The button says "Building route…" for every press, which is true and tells a
 * driver nothing: a street read a moment ago answers in a frame, while a corner
 * this browser has never read is a query to a public service that can take a
 * minute. Naming the basis is what makes the wait (or its absence) legible —
 * and it is worked out in ONE place, so the sentence and the branch that
 * actually runs cannot disagree.
 */
export type RoamPlan = 'memory' | 'stored' | 'stale' | 'new' | 'forced';

/** Which of the sources a roam is about to use. */
export function roamPlan(
  input: {
    /** The cache stamp, only when it belongs to THIS corner. */
    cachedAtMs: number | null;
    /** The stored street's stamp for this corner, if one is saved. */
    savedAtMs: number | null;
    /** "Read this street again": the map is asked whatever is stored. */
    force: boolean;
  },
  nowMs: number,
): RoamPlan {
  if (input.force) {
    return 'forced';
  }
  if (input.cachedAtMs !== null && roamCacheFresh(input.cachedAtMs, nowMs)) {
    return 'memory';
  }
  if (input.savedAtMs === null) {
    return 'new';
  }
  return savedRoadFresh(input.savedAtMs, nowMs) ? 'stored' : 'stale';
}

/** What a press is doing, in the page's own words, while the button is busy. */
export function roamPlanNote(plan: RoamPlan, savedAtMs: number | null): string {
  const when = savedAtMs ? ` on ${new Date(savedAtMs).toISOString().slice(0, 10)}` : '';
  switch (plan) {
    case 'memory':
      return 'Reusing the street read a moment ago — no map request this time.';
    case 'stored':
      return `Reusing the street saved${when} — no map request now; a copy over a day old is re-checked in the background. Press “Read this street again” to ask the map anyway.`;
    case 'stale':
      return `The saved street${when} is not fresh enough to reuse, so OpenStreetMap is being asked again — this can take a minute or two.`;
    case 'forced':
      return 'Asking OpenStreetMap again because you pressed “Read this street again” — this can take a minute or two.';
    default:
      return 'This corner has not been read here before, so OpenStreetMap is being asked for the road — this can take a minute or two.';
  }
}

/**
 * What the next press will cost, written BEFORE it starts.
 *
 * The button says "Drive here" whether the street is on this box or a minute
 * away on a public service, so a driver choosing a corner could not tell which
 * press was a drive and which was a wait. The sentence is the plan the press
 * will actually take, in one line — and it changes by itself once a quiet read
 * (or a prebuilt street) lands in the store.
 */
export function pressTimeNote(savedAtMs: number | null, nowMs: number): string {
  if (savedAtMs !== null && savedRoadFresh(savedAtMs, nowMs)) {
    return 'A saved street answers this corner — the press starts at once.';
  }
  return savedAtMs === null
    ? 'No saved street at this corner yet — OpenStreetMap can take a minute or two.'
    : 'The saved street here is old, so the press re-reads it — this can take a minute or two.';
}

/**
 * Where the streets a roam found are kept, so the same corner still drives
 * when the map service is down.
 *
 * Overpass is a public service that refuses to queue for hours at a time
 * (bench 2026-11-30: every press that day was a refusal, and even a
 * single-hydrant query hung), and what it said about a street does not change
 * between that refusal and the press. So the answer is worth keeping — it is
 * stale OSM data rather than a claim about now, which is why the note dates it.
 */
export const ROAM_SAVES_KEY = 'thedorey.drive.roam';

/**
 * The corner a reload opens on.
 *
 * A reload used to land on the default preset, so every visit began by choosing
 * the same corner and waiting for a route the page had already driven once. The
 * last corner that really drove is a small fact worth keeping: with the saved
 * street behind it, reopening the page is a resume rather than a query.
 */
export const DRIVE_CORNER_KEY = 'thedorey.drive.corner';

/** A point the page can drive from. */
export interface DriveCorner {
  lat: number;
  lon: number;
}

/** The remembered corner, or null for a store that is missing or holds junk. */
export function parseDriveCorner(text: string | null | undefined): DriveCorner | null {
  if (!text) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const row = parsed as { lat?: unknown; lon?: unknown } | null;
  if (!row || typeof row !== 'object') {
    return null;
  }
  if (typeof row.lat !== 'number' || !Number.isFinite(row.lat) || Math.abs(row.lat) > 85) {
    return null;
  }
  if (typeof row.lon !== 'number' || !Number.isFinite(row.lon) || Math.abs(row.lon) > 180) {
    return null;
  }
  return { lat: row.lat, lon: row.lon };
}

/** One street a press found, with the corner it answers for. */
export interface SavedRoad {
  /** `roamCacheKey`: 3 decimals, the width of a city block. */
  key: string;
  atMs: number;
  road: RoamRoad;
}

function isSavedRoad(value: unknown): value is SavedRoad {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const row = value as { key?: unknown; atMs?: unknown; road?: unknown };
  if (typeof row.key !== 'string' || !row.key.trim()) {
    return false;
  }
  if (typeof row.atMs !== 'number' || !Number.isFinite(row.atMs)) {
    return false;
  }
  const road = row.road as { points?: unknown } | null | undefined;
  return (
    !!road &&
    typeof road === 'object' &&
    Array.isArray(road.points) &&
    road.points.length >= 2
  );
}

/** The saved streets a box holds, newest first; junk reads as none of them. */
export function parseSavedRoads(text: string | null | undefined): SavedRoad[] {
  if (!text) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter(isSavedRoad).slice(0, FREE_ROAM.savedMax);
}

/** One street per corner, newest first and capped: a store is not a library. */
export function saveRoadLine(
  saved: readonly SavedRoad[],
  key: string,
  road: RoamRoad,
  atMs: number,
): SavedRoad[] {
  const kept = saved.filter((row) => row.key !== key);
  return [{ key, atMs, road }, ...kept].slice(0, FREE_ROAM.savedMax);
}

/** The street this corner drives, from a box that has one saved. */
export function savedRoadFor(saved: readonly SavedRoad[], key: string): SavedRoad | null {
  return saved.find((row) => row.key === key) ?? null;
}

/**
 * The streets a saved row drives, for the list on the page.
 *
 * `Unnamed street` rather than an empty cell: the row is still a drive, and a
 * blank line reads as a broken entry.
 */
export function savedRoadNames(saved: { road: RoamRoad }): string {
  const names = roadStreetNames(saved.road);
  return names.length ? names.join(', ') : 'Unnamed street';
}

/**
 * A saved street forgotten, by the corner it answers for.
 *
 * The list is keyed by CORNER and not by row position because the corner is the
 * identity a press asks with: forgetting the row that is no longer there is a
 * no-op, and forgetting one row must never renumber the others.
 */
export function forgetSavedRoad(
  saved: readonly SavedRoad[],
  key: string,
): SavedRoad[] {
  return saved.filter((row) => row.key !== key);
}

/**
 * A saved row's corner in the words the page's other coordinates use.
 *
 * The key is `lat,lon` at three decimals — the width of a city block, and the
 * spelling the store asks with — so it is read back into a degree sentence here
 * rather than shown as a bare pair.
 */
export function cornerText(key: string): string {
  const [latText, lonText] = key.split(',');
  const lat = Number(latText);
  const lon = Number(lonText);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return key;
  }
  return `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(3)}° ${lon < 0 ? 'W' : 'E'}`;
}

/** A row the drive machinery can walk, with no picture behind it. */
function roamRow(id: string, lat: number, lon: number): StreetImage {
  return {
    id,
    lat,
    lon,
    miles: null,
    compass_angle: null,
    captured_at_ms: null,
    sequence: null,
    thumb_url: null,
    large_url: null,
    is_pano: false,
  };
}

/** A road as drive rows, in drive order. */
export function roadRows(road: RoamRoad): StreetImage[] {
  const rows = road.points.map((point, index) => roamRow(`road-${index}`, point.lat, point.lon));
  return rows.length >= 2 ? rows : [];
}

/**
 * The stand-in route: a straight line from the point typed, stepped so the
 * drive's metres and the city view have something to interpolate.
 */
export function straightRows(
  lat: number,
  lon: number,
  bearingDeg = 0,
  metres: number = FREE_ROAM.straightMetres,
): StreetImage[] {
  const out: StreetImage[] = [];
  for (let travelled = 0; travelled <= metres; travelled += FREE_ROAM.stepM) {
    const point = offsetPoint(lat, lon, travelled, bearingDeg);
    out.push(roamRow(`roam-${travelled}`, point.lat, point.lon));
  }
  return out;
}

/**
 * What a press got: a road, the street this box stored from an earlier read, the
 * street saved from when the service DID answer (an outage replay), a service
 * that answered with nothing, one at capacity, or silence.
 */
export type RoamOutcome = 'road' | 'stored' | 'saved' | 'no-road' | 'no-answer' | 'busy';

/**
 * The streets a roam runs along, in drive order, unnamed ones skipped.
 *
 * A road that changes its name at a junction is still the road, so the page
 * names both rather than pretending the drive never left the first one.
 */
export function roadStreetNames(road: {
  name: string | null;
  segments?: RoamSegment[];
}): string[] {
  const segments: RoamSegment[] = road.segments?.length
    ? road.segments
    : [{ fromM: 0, name: road.name, highway: null }];
  const names: string[] = [];
  for (const segment of segments) {
    const name = segment.name?.trim();
    if (name && names[names.length - 1] !== name) {
      names.push(name);
    }
  }
  return names;
}

/** Which street the car is on, `metres` into a roam. */
export function streetAt(
  segments: RoamSegment[],
  metres: number,
): string | null {
  let name: string | null = null;
  for (const segment of segments) {
    if (segment.fromM > metres) {
      break;
    }
    name = segment.name;
  }
  return name;
}

/**
 * The CLASS of the street a drive is on at `metres`, for the traffic model.
 *
 * The same walk `streetAt` does, one field over: a motorway carries more traffic
 * than a residential street at the same hour. A segment that names no class does
 * not ERASE the road it belongs to — an unknown stretch of a primary is still on
 * a primary — which is the one difference from the name lookup above.
 */
export function roadClassAt(segments: RoamSegment[], metres: number): string | null {
  let highway: string | null = segments[0]?.highway ?? null;
  for (const segment of segments) {
    if (segment.fromM > metres) {
      break;
    }
    if (segment.highway) {
      highway = segment.highway;
    }
  }
  return highway;
}

/**
 * What a roam actually produced, in one sentence.
 *
 * Five outcomes and five sentences: a road, the street this box stored from an
 * earlier read (dated, because the map was not asked), a service that ANSWERED and holds
 * no drivable way, a service that did not answer at all, and a service that
 * answered to say it is at capacity. Calling the last two "no road here" sends a
 * person looking for coverage that was never asked about (bench 2026-11-24: the
 * second press in a minute was refused and the page claimed OpenStreetMap had
 * nothing within 120 m of a downtown Phoenix corner), and "did not answer" for a
 * 502 reads as a broken box rather than a public service having a bad hour.
 */
export function roamNote(
  outcome: RoamOutcome,
  road: {
    name: string | null;
    highway: string | null;
    segments?: RoamSegment[];
    startDistanceM?: number;
  } | null,
  options: {
    /** When the street being replayed was read from OpenStreetMap. */
    savedAtMs?: number | null;
    /** How long until this page asks again by itself, if it will. */
    retryInMs?: number | null;
  } = {},
): string {
  if ((outcome === 'road' || outcome === 'stored' || outcome === 'saved') && road) {
    const streets = roadStreetNames(road);
    const label = !streets.length
      ? 'an unnamed road'
      : streets.length <= 2
        ? streets.join(', then ')
        : `${streets[0]}, then ${streets.length - 1} more streets`;
    const kind = road.highway ? ` (${road.highway.replace(/_/g, ' ')})` : '';
    if (outcome === 'stored') {
      // The map was not asked this time: the street is what this box read
      // before, so it is dated and says so rather than reading like a fresh
      // answer — and the press that asks anyway is named, because a rebuilt
      // junction is exactly what a person would be looking at it for.
      const when = options.savedAtMs
        ? ` on ${new Date(options.savedAtMs).toISOString().slice(0, 10)}`
        : '';
      return `${label}${kind} from OpenStreetMap${when} — read here before and reused, so the map service was not asked again. Read this street again to re-query it; no Mapillary pictures here, so the city view only.`;
    }
    if (outcome === 'saved') {
      // A replayed street is a fact about the LAST time this corner got an
      // answer, so it is dated rather than presented as what the map says now.
      const day = options.savedAtMs
        ? ` on ${new Date(options.savedAtMs).toISOString().slice(0, 10)}`
        : '';
      return `${label}${kind} — saved from OpenStreetMap${day}, because the service is not answering now. The buildings are real and this is the street this corner had then.`;
    }
    // The fetch ring reaches further than the road has to be, so a road can be
    // found a street away. Saying how far it starts is the difference between
    // a drive and a car that teleported.
    const away =
      road.startDistanceM && road.startDistanceM > FREE_ROAM.nearM
        ? ` — the nearest one is ${Math.round(road.startDistanceM)} m from the point you typed`
        : '';
    return `${label}${kind} from OpenStreetMap${away} — no Mapillary pictures here, so the city view only.`;
  }
  if (outcome === 'no-road') {
    return `a straight line from the point you typed — OpenStreetMap has no drivable road within ${FREE_ROAM.radiusM} m, so the buildings are real and the route is not.`;
  }
  // A service that is at capacity or silent is not a fact about the road, and
  // the retry sentence is only printed when one is really armed.
  const retry = options.retryInMs
    ? ` Asks again on its own in ${Math.round(options.retryInMs / 1000)} s, so no press is needed.`
    : '';
  if (outcome === 'busy') {
    return `a straight line from the point you typed — OpenStreetMap's query service is at capacity right now, so this is not a road. Press Roam again in a minute.${retry}`;
  }
  return `a straight line from the point you typed — OpenStreetMap's query service did not answer, so this is not a road. Press Roam again in a minute.${retry}`;
}

/**
 * Whether a roam's automatic retry is still worth making.
 *
 * A retry exists to replace a drive nobody has BEGUN: the page opened (or a
 * preset was pressed) while the public service was down, so a straight line is
 * standing in for a road. A drive the person has moved is theirs — restarting
 * it puts the car back at 0, resets the camera to the hood and re-runs the whole
 * roam under their hands. MEASURED (bench 2026-12-01, media-box, 0.2.874): a
 * `drive-city` run's own video shows the note promising "Asks again on its own
 * in 45 s" and then "in 90 s" while the camera chip went chase -> hood with no
 * press, because the armed retry had arrived mid-drive; the same seconds threw
 * away the distance the car had covered. The press that failed (`aria-pressed`
 * still false after the second one) landed on the drive the retry had reset.
 */
export function roamRetryWanted(travelledMetres: number, looking = false): boolean {
  // A LOOK counts as use too, and that half was missing: the camera can be
  // turned to the horizon, to the ground and all the way round without the car
  // moving, so the travelled check alone let the armed retry restart the drive
  // under a viewer's hands and snap the look back down the road (bench
  // 2026-12-02, the night probe: free look went off by itself mid-turn at the
  // Eiffel Tower, `lookActive` cleared by `startDrive`). A look in progress is
  // somebody using this page even at zero metres.
  return !looking && !(travelledMetres > 0);
}
