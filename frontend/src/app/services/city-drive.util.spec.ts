import type { StreetImage } from '../models/mapillary.model';
import { FLIGHT_MAX_PITCH, FLIGHT_MIN_PITCH } from './drive.util';
import type { GreenArea, StreetFurniture } from './city-drive.util';
import {
  CITY,
  CITY_ALTITUDE,
  CITY_HOOD,
  clipSentence,
  FREE_ROAM,
  GAMEPAD,
  LOOK,
  MIRROR,
  OVERHEAD,
  POI_COLOR,
  POI_IMAGE_PREFIX,
  POI_LABEL,
  POI_LIMIT,
  PROP_HIT,
  ROOF_CAP_M,
  SIGN_RADIUS_M,
  imageryHint,
  imageryVisible,
  STREET_FURNITURE_KINDS,
  TREE_TRUNK_M,
  shopSignImage,
  ARENA,
  arenaSceneryCollection,
  ballPassesProp,
  ROAD_SURFACE,
  SIDEWALK,
  roadGrainImage,
  roadWearCollection,
  GROUND_TEXTURE,
  WATER_PATTERN_MS,
  DEFAULT_GROUND_LIGHT,
  DEFAULT_SUN,
  grassFieldImage,
  groundBaseColor,
  groundLight,
  tintGroundImage,
  grassTuftImage,
  sandFieldImage,
  scrubFieldImage,
  sunFromLook,
  waterPatternImage,
  WORLD_WATER,
  WORLD_WATER_TILE,
  worldWaterImage,
  SHORE,
  shoreBreakerOpacity,
  shoreBreakerStrength,
  shoreBreakerWidth,
  shoreFoamOpacity,
  shoreLineLayers,
  shoreWashOpacity,
  worldWaterLayer,
  roadKindOf,
  roadSurfaceColorExpression,
  sidewalkCollection,
  LANE_MARKING,
  carriagewayCollection,
  laneMarkingCollection,
  treeCanopyCollection,
  streetGreenCollection,
  SIGNAL_CYCLE_MS,
  signalLamp,
  signalOffsetMs,
  treeCanopyHeight,
  TIME_OF_DAY,
  bearingBetween,
  buildingColorExpression,
  buildingHeightExpression,
  buildingRoofColor,
  buildingRoofLayer,
  civicBuildingCollection,
  civicImageId,
  civicKindTally,
  civicLayerId,
  civicWallImage,
  CIVIC_DEFAULT_HEIGHT_M,
  CIVIC_KINDS,
  CIVIC_ROOF_LAYER,
  CIVIC_SOURCE,
  overtureBuildingColorExpression,
  cameraCenter,
  cameraGroundReach,
  cityCameraView,
  clampLookPitch,
  cornerText,
  deadline,
  eyeZoom,
  FLIGHT,
  flightCameraView,
  extendRoad,
  forgetSavedRoad,
  facadePatternImage,
  enteredFootprint,
  furnitureKind,
  headingText,
  hourOfDay,
  knockLine,
  knockedProp,
  lookCamera,
  lookLine,
  lookReturnStep,
  lookStep,
  mergePois,
  mirrorView,
  POLICE,
  patrolPosts,
  patrolStep,
  policeAlert,
  speedLimitMph,
  nearestSign,
  nearestSigns,
  SIGN_BOARDS_MAX,
  signDistanceText,
  signLines,
  OVERPASS_HOSTS,
  OVERPASS_POST_HOSTS,
  offsetPoint,
  carBodyPoints,
  overheadLegend,
  overheadSigns,
  overheadView,
  parseIntersections,
  parseExits,
  pathAt,
  roadsideAt,
  signageTally,
  streetNameKey,
  milesText,
  exitNumber,
  overpassBusy,
  overpassQuery,
  overpassAttempts,
  overpassRequest,
  overpassUrlAt,
  parseOverpassRoad,
  parsePois,
  parseStreetFurniture,
  parseWeather,
  poiCollection,
  poiEmblemImage,
  poiKind,
  poiLogoHost,
  poiLogoUrl,
  poiSummary,
  positionInGeometry,
  propSpriteImage,
  ranStopSign,
  roadClassAt,
  roadCondition,
  roadRows,
  roadStreetNames,
  stickAxis,
  stopSignLine,
  STOP_SIGN,
  GREEN_LIMIT,
  GREEN_RING_MAX,
  PARK_TREES_PER_PARK,
  SHELTER,
  busShelters,
  greenAreaCollection,
  greenKind,
  mergeGreen,
  parkTreeCollection,
  parkTrees,
  parseGreenAreas,
  positionInPolygon,
  ringAreaM2,
  shelterCollection,
  shelterSummary,
  DRIVE_CORNER_KEY,
  ROAM_SAVES_KEY,
  roamCacheFresh,
  roamCacheKey,
  roamNote,
  roamPlan,
  roamPlanNote,
  roamRetryWanted,
  parseDriveCorner,
  parseSavedRoads,
  saveRoadLine,
  savedRoadFor,
  savedRoadFresh,
  savedRoadNeedsRefresh,
  savedRoadNames,
  routeLine,
  routePoint,
  straightRows,
  KNOCKED_TILT_DEG,
  streetFurnitureCollection,
  streetAt,
  streetSignImage,
  timeOfDayForHour,
  timeOfDayLook,
  TRAFFIC_HIT,
  trafficCars,
  trafficCondition,
  trafficHitAt,
  trafficSignImage,
  turnBetween,
  trimToMetres,
  weatherLine,
  weatherLook,
  weatherOverlay,
  weatherSky,
  weatherUrl,
  wrapLookYaw,
} from './city-drive.util';

/**
 * The city view's geometry, pinned without WebGL.
 *
 * The map itself cannot be constructed in jsdom, which is exactly why the
 * camera arithmetic lives in `city-drive.util.ts`: where the car is, which way
 * the street runs there, and what line to draw are all decidable from the
 * shell's own rows.
 */

const row = (lat: number, lon: number, id = `${lat},${lon}`): StreetImage =>
  ({ id, lat, lon }) as unknown as StreetImage;

/** 111.32 m per degree of latitude, so 0.001° is ~111 m. */
const NORTH = row(33.0, -112.0, 'a');
const NORTH_111M = row(33.001, -112.0, 'b');

describe('bearingBetween', () => {
  it('reads the cardinal directions the way MapLibre does', () => {
    expect(bearingBetween(33, -112, 34, -112)).toBeCloseTo(0, 1);
    expect(bearingBetween(33, -112, 32, -112)).toBeCloseTo(180, 1);
    // East and west are `great-circle` bearings, so a degree of longitude at
    // latitude 33 is 89.73° / 270.27° rather than a flat 90 / 270.
    expect(bearingBetween(33, -112, 33, -111)).toBeCloseTo(90, 0);
    expect(bearingBetween(33, -112, 33, -113)).toBeCloseTo(270, 0);
  });

  it('answers 0 for a point measured against itself', () => {
    expect(bearingBetween(33, -112, 33, -112)).toBe(0);
  });
});

describe('offsetPoint', () => {
  it('samples both flanks and the middle of each bumper as the car rotates', () => {
    for (const bearing of [0, 45, 90, 180, 270]) {
      const points = carBodyPoints(0, 0, bearing);
      const angle = bearing * Math.PI / 180;
      const body = points.map(({ lat, lon }) => [
        Math.round((lat * Math.cos(angle) + lon * Math.sin(angle)) * 11132000),
        Math.round((lon * Math.cos(angle) - lat * Math.sin(angle)) * 11132000),
      ].join(','));
      for (const along of [-215, 0, 215]) {
        for (const side of [-85, 0, 85]) {
          expect(body).toContain([along, side].join(','));
        }
      }
    }
  });

  it('moves north by the metres asked for', () => {
    const moved = offsetPoint(33, -112, 111.32, 0);
    expect(moved.lat).toBeCloseTo(33.001, 5);
    expect(moved.lon).toBeCloseTo(-112, 5);
  });

  it('shrinks a degree of longitude with the latitude', () => {
    const atEquator = offsetPoint(0, 0, 111.32, 90);
    const atSixty = offsetPoint(60, 0, 111.32, 90);
    expect(atEquator.lon).toBeCloseTo(0.001, 5);
    // cos(60°) = 0.5, so the same metres is twice the longitude.
    expect(atSixty.lon).toBeCloseTo(0.002, 5);
  });

  it('is a no-op for no distance', () => {
    expect(offsetPoint(33, -112, 0, 90)).toEqual({ lat: 33, lon: -112 });
  });
});

describe('routePoint', () => {
  const rows = [NORTH, NORTH_111M];
  const cumulative = [0, 111.19];

  it('sits on the first picture at zero metres', () => {
    const point = routePoint(rows, cumulative, 0);
    expect(point).not.toBeNull();
    expect(point?.lat).toBeCloseTo(33.0, 6);
    expect(point?.lon).toBeCloseTo(-112.0, 6);
    expect(point?.bearing).toBeCloseTo(0, 1);
  });

  it('interpolates between the two pictures by metres', () => {
    const point = routePoint(rows, cumulative, 55.6);
    expect(point?.lat).toBeCloseTo(33.0005, 5);
    expect(point?.bearing).toBeCloseTo(0, 1);
  });

  it('leans into the next heading instead of snapping at a corner', () => {
    const corner = row(33.001, -112.0, 'corner');
    const east = row(33.001, -111.0, 'east');
    const throughTurn = [NORTH, corner, east];
    const before = routePoint(throughTurn, [0, 111.2, 222.4], 55.6);
    const turning = routePoint(throughTurn, [0, 111.2, 222.4], 100);
    expect(before?.bearing).toBeCloseTo(0, 1);
    expect(turning?.bearing ?? 0).toBeGreaterThan(0);
    expect(turning?.bearing ?? 90).toBeLessThan(90);
  });

  it('slides across the carriageway at right angles to the road', () => {
    // Northbound, so a positive offset (steering right) is EAST.
    const right = routePoint(rows, cumulative, 0, 2);
    const left = routePoint(rows, cumulative, 0, -2);
    expect(right?.lon ?? 0).toBeGreaterThan(-112);
    expect(left?.lon ?? 0).toBeLessThan(-112);
    expect(right?.lat).toBeCloseTo(33, 6);
  });

  it('answers the end of the street, clamped', () => {
    const point = routePoint(rows, cumulative, 10_000);
    expect(point?.lat).toBeCloseTo(33.001, 6);
  });

  it('has nothing to say about an empty sequence', () => {
    expect(routePoint([], [], 0)).toBeNull();
  });

  it('keeps its bearings when a panorama stacks pictures on one spot', () => {
    // A pano is several pictures at (nearly) the same point; the heading must
    // come from the street, not from a zero-length segment.
    const stacked = [NORTH, row(33.0, -112.0, 'same'), NORTH_111M];
    const point = routePoint(stacked, [0, 0, 111.19], 0);
    expect(point?.bearing).toBeCloseTo(0, 1);
  });
});

describe('routeLine', () => {
  it('draws the sequence in drive order', () => {
    const line = routeLine([NORTH, NORTH_111M]);
    expect(line?.geometry.coordinates).toEqual([
      [-112, 33.0],
      [-112, 33.001],
    ]);
  });

  describe('building collision geometry', () => {
    const square = [
      [
        [-112.002, 33.002],
        [-111.998, 33.002],
        [-111.998, 33.004],
        [-112.002, 33.004],
        [-112.002, 33.002],
      ],
    ];

    it('contains a point inside a rendered footprint but not beside it', () => {
      const geometry = { type: 'Polygon', coordinates: square };
      expect(positionInGeometry(-112, 33.003, geometry)).toBe(true);
      expect(positionInGeometry(-111.995, 33.003, geometry)).toBe(false);
    });

    it('keeps a polygon hole open for a courtyard', () => {
      const polygon = {
        type: 'Polygon',
        coordinates: [
          ...square,
          [
            [-112.001, 33.0025],
            [-111.999, 33.0025],
            [-111.999, 33.0035],
            [-112.001, 33.0035],
            [-112.001, 33.0025],
          ],
        ],
      };
      expect(positionInGeometry(-112, 33.003, polygon)).toBe(false);
      expect(positionInGeometry(-112.0018, 33.003, polygon)).toBe(true);
    });
  });

  it('refuses a line it cannot draw', () => {
    expect(routeLine([])).toBeNull();
    expect(routeLine([NORTH])).toBeNull();
    expect(routeLine([NORTH, row(33.0, -112.0, 'same')])).toBeNull();
  });

  it('drops a picture the previous one already occupies', () => {
    const line = routeLine([NORTH, row(33.0, -112.0, 'same'), NORTH_111M]);
    expect(line?.geometry.coordinates.length).toBe(2);
  });
});

describe('headingText', () => {
  it('says a direction rather than a number', () => {
    expect(headingText(0)).toBe('north');
    expect(headingText(359)).toBe('north');
    expect(headingText(45)).toBe('north-east');
    expect(headingText(180)).toBe('south');
    expect(headingText(312)).toBe('north-west');
    expect(headingText(-90)).toBe('west');
  });

  it('turns through the shortest angle at a corner', () => {
    expect(turnBetween(350, 10, 0.5)).toBe(0);
    expect(turnBetween(170, 190, 0.5)).toBe(180);
    expect(turnBetween(10, 10, 0.5)).toBe(10);
  });
});

describe('the city camera', () => {
  it('is a chase view by default, because OSM footprints are one height each', () => {
    // A 1.7 m eye over a flat extrusion shows a road and a box horizon; the
    // tilt is what makes the buildings legible at all.
    expect(CITY.pitch).toBeGreaterThanOrEqual(45);
    expect(CITY.maxPitch).toBeGreaterThan(CITY.pitch);
    expect(CITY.zoom).toBeGreaterThan(15);
    expect(cityCameraView('chase')).toEqual({ zoom: CITY.zoom, pitch: CITY.pitch, lookAheadM: 0 });

    // A climb is a ZOOM OUT and a tip towards a plan view, and it moves steadily
    // with the height rather than jumping between two framings.
    const half = cityCameraView('chase', 60);
    const top = cityCameraView('chase', 120);
    expect(half.zoom).toBeLessThan(CITY.zoom);
    expect(top.zoom).toBeLessThan(half.zoom);
    expect(top.zoom).toBeCloseTo(CITY.zoom - CITY_ALTITUDE.zoomOut, 6);
    expect(top.pitch).toBeLessThan(half.pitch);
    expect(top.pitch).toBeGreaterThanOrEqual(CITY_ALTITUDE.minPitch);
    // Only the camera moves: the aim distance and the aim itself are the road's.
    expect(top.lookAheadM).toBe(0);
    expect(cityCameraView('hood', 120).lookAheadM).toBe(CITY_HOOD.lookAheadM);
    // A nonsense height is street level, and a height past the ceiling is the
    // ceiling — neither invents a zoom.
    expect(cityCameraView('chase', Number.NaN)).toEqual(cityCameraView('chase', 0));
    expect(cityCameraView('chase', 10_000)).toEqual(top);
  });

  it('flies a plane from the roofs at seventy metres to a district at the ceiling', () => {
    // At the road a plane's camera IS the street camera, because it is one.
    const base = cityCameraView('hood', 0);
    expect(flightCameraView(0)).toEqual(base);
    const at70 = flightCameraView(70);
    expect(FLIGHT.maxM).toBe(300);
    expect(base.zoom - at70.zoom).toBeCloseTo(
      FLIGHT.zoomOut * Math.sqrt(70 / FLIGHT.maxM),
      6,
    );
    // The climb is a SQUARE ROOT of the room's ceiling, so the first seventy
    // metres buy more than the linear share: the opening shot is a district
    // rather than a rooftop, and the top adds only the last stretch.
    expect(base.zoom - at70.zoom).toBeGreaterThan(FLIGHT.zoomOut * (70 / FLIGHT.maxM));
    // The aim is the horizon at every height: a flier looks down the road, and
    // only the nose tips it.
    expect(at70.pitch).toBe(base.pitch);
    // The ceiling is the last of it, and the aim never leaves the road.
    const top = flightCameraView(FLIGHT.maxM);
    expect(top.zoom).toBeCloseTo(base.zoom - FLIGHT.zoomOut, 6);
    expect(top.pitch).toBe(FLIGHT_MAX_PITCH);
    expect(top.lookAheadM).toBe(CITY_HOOD.lookAheadM);
    // A nose-down attitude tips the aim down with it; nose-up is already at the
    // map's own limit.
    expect(flightCameraView(70, 0, -20).pitch).toBe(FLIGHT_MAX_PITCH - 20);
    expect(flightCameraView(70, 0, 20).pitch).toBe(FLIGHT_MAX_PITCH);
    expect(flightCameraView(70, 0, -90).pitch).toBe(FLIGHT_MIN_PITCH);
    // A nonsense height is the road, and one past the ceiling is the ceiling.
    expect(flightCameraView(Number.NaN)).toEqual(flightCameraView(0));
    expect(flightCameraView(9_999)).toEqual(flightCameraView(FLIGHT.maxM));
  });

  it('puts the street camera low, close, and looking toward the horizon', () => {
    const hood = cityCameraView('hood');
    expect(hood.pitch).toBeGreaterThan(CITY.pitch);
    expect(hood.pitch).toBe(CITY_HOOD.pitch);
    expect(hood.zoom).toBeGreaterThan(CITY.zoom);
    expect(hood.lookAheadM).toBeGreaterThan(0);
  });

  it('stands the street camera at a windscreen eye, whatever the stage is', () => {
    // A map camera's height is zoom AND pitch, so the driving view's zoom is
    // DERIVED from the stage rather than fixed: a constant 20.2 stood ~11 m up
    // at this tilt (over a two-storey roof) and ~40 m at 72°, which is the
    // report — "I am still taller than the buildings".
    const eyeM = (zoom: number, pitch: number, stagePx: number): number =>
      (stagePx / 2 / Math.tan((36.87 * Math.PI) / 360)) *
      ((78271.5 * Math.cos((33 * Math.PI) / 180)) / 2 ** zoom) *
      Math.cos((pitch * Math.PI) / 180);
    for (const stage of [420, LOOK.referenceStagePx, 1200]) {
      const view = cityCameraView('hood', 0, stage);
      expect(eyeM(view.zoom, view.pitch, stage)).toBeGreaterThan(1.5);
      expect(eyeM(view.zoom, view.pitch, stage)).toBeLessThan(2.6);
    }
    // The tilt IS the top of free look, so pushing the stick fully up (or
    // switching free look on) moves nothing: one driving framing.
    expect(CITY_HOOD.pitch).toBe(LOOK.maxPitch);
    const hood = cityCameraView('hood');
    expect(hood.zoom).toBeGreaterThan(21);
    expect(cameraGroundReach(33, hood.zoom, hood.pitch, LOOK.referenceStagePx) - hood.lookAheadM).toBeCloseTo(4, 0);
    // A taller stage needs a closer zoom for the same eye, and the cap is
    // MapLibre's own near plane rather than an accident of arithmetic.
    expect(cityCameraView('hood', 0, 1200).zoom).toBeGreaterThan(
      cityCameraView('hood', 0, 420).zoom,
    );
    expect(cityCameraView('hood', 0, 1200).zoom).toBeLessThanOrEqual(LOOK.maxZoom);
    // An unmeasurable stage falls back to the reference rather than a NaN.
    expect(cityCameraView('hood', 0, 0)).toEqual(hood);
    // And a climb still gives the tilt up rather than starting from it.
    expect(cityCameraView('hood', 120).pitch).toBeLessThan(hood.pitch);
  });

  it('aims the hood camera ahead of the car, and the chase camera at it', () => {
    const car = { lat: 33, lon: -112, bearing: 0 };
    expect(cameraCenter(car, cityCameraView('chase'))).toEqual({ lat: 33, lon: -112 });
    const hood = cameraCenter(car, cityCameraView('hood'));
    expect(hood.lat).toBeGreaterThan(33);
    expect(hood.lon).toBeCloseTo(-112, 6);
  });
});

describe('free look', () => {
  const car = { lat: 33, lon: -112, bearing: 90 };
  const hood = cityCameraView('hood');

  it('turns the compass on the car instead of moving it', () => {
    // Straight ahead is the road's own bearing, and a quarter turn right is the
    // road plus 90. The car's position is not part of the answer at all.
    expect(lookCamera(car, 0, hood.pitch)).toEqual({ bearing: 90, pitch: hood.pitch });
    expect(lookCamera(car, 90, 40).bearing).toBe(180);
    // Both signs mean the short way, so -270 is +90 and 400 is 40.
    expect(lookCamera(car, -270, 40).bearing).toBe(180);
    expect(lookCamera(car, 400, 40).bearing).toBe(130);
    // A turn past north wraps instead of leaving 0-360, which MapLibre wants.
    expect(lookCamera({ ...car, bearing: 350 }, 30, 40).bearing).toBe(20);
  });

  it('stops at the horizon and at the ground, and wraps a turn onto ±180', () => {
    // There is no above-horizon view to offer: `maxPitch` IS the horizon.
    expect(clampLookPitch(-20)).toBe(LOOK.minPitch);
    expect(clampLookPitch(500)).toBe(LOOK.maxPitch);
    expect(clampLookPitch(Number.NaN)).toBe(LOOK.maxPitch);
    expect(clampLookPitch(42.5)).toBe(42.5);
    expect(wrapLookYaw(190)).toBe(-170);
    expect(wrapLookYaw(-190)).toBe(170);
    expect(wrapLookYaw(720)).toBe(0);
    expect(wrapLookYaw(Number.NaN)).toBe(0);
  });

  it('derives the driving zoom from the stage, so the eye is a height not a level', () => {
    // MapLibre's field of view is 36.87°, so the eye stands
    // (stage/2 / tan(fov/2)) · metres-per-pixel · cos(pitch).
    const eyeM = (zoom: number, pitch: number, stagePx: number): number =>
      (stagePx / 2 / Math.tan((36.87 * Math.PI) / 360)) *
      ((78271.5 * Math.cos((33 * Math.PI) / 180)) / 2 ** zoom) *
      Math.cos((pitch * Math.PI) / 180);
    // An 800 px stage answers the documented level (~21.7), and a phone's stage
    // gets a LOWER zoom for the same height rather than the same zoom for a
    // higher eye.
    const desk = eyeZoom(LOOK.referenceStagePx, CITY_HOOD.pitch);
    expect(desk).toBeCloseTo(21.71, 1);
    expect(eyeZoom(420, CITY_HOOD.pitch)).toBeLessThan(desk);
    for (const stage of [420, 800, 1200]) {
      const eye = eyeM(eyeZoom(stage, CITY_HOOD.pitch), CITY_HOOD.pitch, stage);
      expect(eye).toBeGreaterThan(1.5);
      expect(eye).toBeLessThan(2.6);
    }
    // The cap is MapLibre's near plane — a tall stage cannot push past it, and
    // a tiny one cannot fall under the floor.
    expect(eyeZoom(4000, CITY_HOOD.pitch)).toBe(LOOK.maxZoom);
    expect(eyeZoom(10, CITY_HOOD.pitch)).toBeGreaterThanOrEqual(LOOK.minZoom);
    // A stage a box cannot measure is the reference, never a NaN — and so is a
    // SLIVER, which is a host measured mid-layout rather than a short view.
    expect(eyeZoom(0, CITY_HOOD.pitch)).toBe(desk);
    expect(eyeZoom(Number.NaN, CITY_HOOD.pitch)).toBe(desk);
    expect(eyeZoom(20, CITY_HOOD.pitch)).toBe(desk);
    expect(eyeZoom(LOOK.minStagePx - 1, CITY_HOOD.pitch)).toBe(desk);
    expect(cityCameraView('hood', 0, 20).zoom).toBe(cityCameraView('hood', 0, 0).zoom);
    // Tilting DOWN from the same level raises the eye: the camera aims at the
    // road ahead, and that is the geometry, not a ramp.
    expect(eyeZoom(LOOK.referenceStagePx, 45)).toBeGreaterThan(desk);
  });

  it('says which way the camera is aimed, so a HUD need not read a compass', () => {
    // MapLibre's tilt is from straight down, so the range's FLOOR is the ground
    // under the car and its ceiling is the horizon. This was inverted in the
    // first cut (the frame at the Eiffel Tower showed exactly that).
    expect(lookLine(0, LOOK.minPitch)).toBe('Looking straight down the road, straight down');
    expect(lookLine(40, 30)).toBe('Looking 40° right of the road, 60° down');
    expect(lookLine(-150, LOOK.maxPitch)).toBe(
      'Looking 150° left of the road, on the horizon',
    );
    // A tilt the camera cannot take is worded at the limit it really reaches.
    expect(lookLine(0, 400)).toBe('Looking straight down the road, on the horizon');
    // The wording runs the right way round: raising the tilt lowers the angle
    // below horizontal, all the way to the horizon.
    const angles = [20, 40, 60].map((tilt) => lookLine(0, tilt));
    expect(angles).toEqual([
      'Looking straight down the road, 70° down',
      'Looking straight down the road, 50° down',
      'Looking straight down the road, 30° down',
    ]);
  });
});

describe('roaming OpenStreetMap', () => {
  const way = (
    name: string,
    highway: string,
    nodes: [number, number][],
  ): unknown => ({
    type: 'way',
    tags: { name, highway },
    geometry: nodes.map(([lat, lon]) => ({ lat, lon })),
  });

  // 22 m from the 33.0 node and 89 m from the 33.001 one: an equidistant point
  // would make "the nearest node" a floating-point coin toss.
  const origin: [number, number] = [33.0002, -112];

  it('asks Overpass for the drivable ways around the point', () => {
    const query = overpassQuery(33.4484, -112.074);
    // The ring reaches further than the road has to be: Overpass returns a way
    // whole, so a ring the width of the road stops at the first junction.
    expect(query).toContain('way(around:400,33.448400,-112.074000)');
    expect(query).toContain('[highway]');
    expect(query).toContain('out tags geom');
    // Street furniture rides the same read: the lamps, the trees and the bus
    // stops are what make the road a street.
    expect(query).toContain('street_lamp');
    expect(query).toContain('bus_stop');
    expect(query).toContain('[natural=tree]');
    expect(query).toContain('bench|waste_basket|post_box');
  });

  it('takes the nearest drivable way, starting at its nearest node', () => {
    const far = way('Far Road', 'residential', [
      [33.05, -112],
      [33.051, -112],
    ]);
    const near = way('Rue de Test', 'residential', [
      [33.0, -112],
      [33.001, -112],
      [33.002, -112],
    ]);
    const road = parseOverpassRoad({ elements: [far, near] }, ...origin);
    expect(road?.name).toBe('Rue de Test');
    expect(road?.highway).toBe('residential');
    // From the nearest node outward: the arm north is 222 m and the arm back
    // is 22 m, so the drive starts on the nearer end.
    expect(road?.points[0].lat).toBeCloseTo(33.0, 6);
    expect(road?.points.length).toBe(3);
    expect(road?.distanceM).toBeGreaterThan(200);
  });

  it('never picks a footway, however close it is', () => {
    const path = way('River Walk', 'footway', [
      [33.0005, -112],
      [33.0006, -112],
    ]);
    const road = way('Only Road', 'residential', [
      [33.002, -112],
      [33.003, -112],
    ]);
    expect(parseOverpassRoad({ elements: [path, road] }, ...origin)?.name).toBe('Only Road');
    expect(parseOverpassRoad({ elements: [path] }, ...origin)).toBeNull();
  });

  it('answers nothing for a refusal or a body it cannot read', () => {
    expect(parseOverpassRoad({ remark: 'runtime error: Query timed out' }, ...origin)).toBeNull();
    expect(parseOverpassRoad(null, ...origin)).toBeNull();
    expect(parseOverpassRoad({ elements: [] }, ...origin)).toBeNull();
  });

  it('trims a long way to a drive worth taking', () => {
    const points = Array.from({ length: 40 }, (_, index) => ({ lat: 33 + index * 0.001, lon: -112 }));
    const trimmed = trimToMetres(points, 500);
    expect(trimmed.length).toBeLessThan(points.length);
    expect(trimmed.length).toBeGreaterThan(4);
  });

  it('turns a road into rows the drive can walk', () => {
    const road = parseOverpassRoad(
      {
        elements: [
          way('Main Street', 'secondary', [
            [33.0, -112],
            [33.001, -112],
            [33.002, -112],
          ]),
        ],
      },
      ...origin,
    );
    const rows = roadRows(road!);
    expect(rows.length).toBe(3);
    expect(rows[0].large_url).toBeNull();
    expect(rows[0].captured_at_ms).toBeNull();
    expect(routeLine(rows)?.geometry.coordinates.length).toBe(3);
    // An arm with one node is not a drive.
    expect(
      roadRows({
        name: null,
        highway: null,
        points: [{ lat: 33, lon: -112 }],
        distanceM: 0,
        segments: [],
        startDistanceM: 0,
      }),
    ).toEqual([]);
  });

  it('stands a straight line in when there is no road to follow', () => {
    const rows = straightRows(33, -112, 0, 120);
    expect(rows.length).toBe(120 / FREE_ROAM.stepM + 1);
    expect(rows[0].lat).toBeCloseTo(33, 6);
    expect(rows[rows.length - 1].lat).toBeGreaterThan(33.001);
    // A bearing of 90 is due east, so the line moves in longitude instead.
    const east = straightRows(33, -112, 90, 120);
    expect(east[east.length - 1].lon).toBeGreaterThan(-112);
    expect(east[east.length - 1].lat).toBeCloseTo(33, 6);
  });

  it('reads every street prop from the same Overpass answer as the road', () => {
    const payload = {
      elements: [
        { type: 'node', id: 11, lat: 33.4, lon: -112.1, tags: { highway: 'traffic_signals' } },
        { type: 'node', id: 12, lat: 33.41, lon: -112.11, tags: { highway: 'stop' } },
        { type: 'node', id: 13, lat: 33.42, lon: -112.12, tags: { highway: 'crossing' } },
        { type: 'node', id: 14, lat: 33.43, lon: -112.13, tags: { highway: 'street_lamp' } },
        { type: 'node', id: 15, lat: 33.44, lon: -112.14, tags: { natural: 'tree' } },
        { type: 'node', id: 16, lat: 33.45, lon: -112.15, tags: { amenity: 'bench' } },
        { type: 'node', id: 17, lat: 33.46, lon: -112.16, tags: { highway: 'bus_stop' } },
        // Not props: a speed camera is not a junction control, and a node
        // with no tags is nothing at all.
        { type: 'node', id: 18, lat: 33.47, lon: -112.17, tags: { highway: 'speed_camera' } },
        { type: 'node', id: 19, lat: 33.48, lon: -112.18, tags: {} },
      ],
    };
    expect(parseStreetFurniture(payload).map((item) => item.kind)).toEqual([
      'traffic_signals',
      'stop',
      'crossing',
      'street_lamp',
      'tree',
      'bench',
      'bus_stop',
    ]);
    const collection = streetFurnitureCollection(parseStreetFurniture(payload));
    expect(collection.features).toHaveLength(7);
    expect(collection.features[0].properties).toMatchObject({
      kind: 'traffic_signals',
      label: 'Traffic signal',
    });
    expect(collection.features[3].properties).toMatchObject({
      kind: 'street_lamp',
      label: 'Street lamp',
      knocked: false,
    });
    // One rule decides what a node is, wherever it is read.
    expect(furnitureKind({ natural: 'tree' })).toBe('tree');
    expect(furnitureKind({ highway: 'speed_camera' })).toBeNull();
    expect(furnitureKind(undefined)).toBeNull();
  });

  it('knocks a prop over once, marks it in the collection, and leaves the rest standing', () => {
    // A lamp 1.5 m north of the car, and a bench 40 m away.
    const lamp = { id: '14', lat: 33.0000135, lon: -112, kind: 'street_lamp' as const };
    const bench = { id: '16', lat: 33.00036, lon: -112, kind: 'bench' as const };
    expect(knockedProp([lamp, bench], 33, -112)).toBe(lamp);
    // Out of reach is a clear kerb, and a parked car is not a collision.
    expect(knockedProp([bench], 33, -112)).toBeNull();
    expect(knockedProp([lamp], 33.0001, -112)).toBeNull();

    // Once it is down it is furniture on the ground, not an obstacle.
    const knocked = new Set<string>([lamp.id]);
    expect(knockedProp([lamp, bench], 33, -112, knocked)).toBeNull();
    const collection = streetFurnitureCollection([lamp, bench], knocked);
    expect(collection.features[0].properties).toMatchObject({ knocked: true });
    expect(collection.features[1].properties).toMatchObject({ knocked: false });

    // The nearest standing prop is the one that goes over.
    const near = { id: 'a', lat: 33.00001, lon: -112, kind: 'tree' as const };
    const far = { id: 'b', lat: 33.000015, lon: -112, kind: 'bench' as const };
    expect(knockedProp([far, near], 33, -112)).toBe(near);
    expect(PROP_HIT.slowFactor).toBeGreaterThan(0);
    expect(PROP_HIT.slowFactor).toBeLessThan(1);
    expect(knockLine('street_lamp')).toBe('Street lamp knocked over');
    expect(knockLine('bench')).toBe('Bench knocked over');
  });

  it('draws a prop where its body landed, at the angle it landed at', () => {
    const lamp = { id: '14', lat: 33.0000135, lon: -112, kind: 'street_lamp' as const };
    const knocked = new Set<string>([lamp.id]);
    // No body to ask: a knocked prop lies down where it stood.
    const still = streetFurnitureCollection([lamp], knocked);
    expect(still.features[0].properties).toMatchObject({
      knocked: true,
      rotate: KNOCKED_TILT_DEG,
    });
    expect(still.features[0].geometry.coordinates).toEqual([-112, 33.0000135]);
    // A body the page threw: the sprite follows it and takes its real tilt.
    const moved = new Map([[lamp.id, { lat: 33.0001, lon: -111.9999, tiltDeg: 34 }]]);
    const thrown = streetFurnitureCollection([lamp], knocked, moved);
    expect(thrown.features[0].properties).toMatchObject({ knocked: true, rotate: 34 });
    expect(thrown.features[0].geometry.coordinates).toEqual([-111.9999, 33.0001]);
    // Every feature carries a rotation: the layer reads the property for all of
    // them, so a missing one is a sprite drawn at an undefined angle.
    const upright = streetFurnitureCollection([{ ...lamp, id: '15' }]);
    expect(upright.features[0].properties).toMatchObject({ knocked: false, rotate: 0 });
  });

  it('marks only the props the 3D layer draws, so no sprite doubles a body', () => {
    const hydrant = { id: 'h1', lat: 33.0001, lon: -112, kind: 'fire_hydrant' as const };
    const lamp = { id: 'l1', lat: 33.0002, lon: -112, kind: 'street_lamp' as const };
    const meshed = new Set([hydrant.id]);
    const collection = streetFurnitureCollection([hydrant, lamp], new Set(), new Map(), meshed);
    expect(collection.features[0].properties).toMatchObject({ meshed: true });
    expect(collection.features[1].properties).toMatchObject({ meshed: false });
    // Nothing meshed is the default, so every existing caller keeps its sprites.
    expect(streetFurnitureCollection([hydrant]).features[0].properties).toMatchObject({
      meshed: false,
    });
  });

  it('runs a stop sign at speed, once per sign, and never while stopping', () => {
    // 0.0000746° of longitude is 6 m at this latitude: the pavement between the
    // car and a sign standing on the far side of the approach.
    const sign = { id: 'stop-9', lat: 33.0003, lon: -111.99993, kind: 'stop' as const };
    const tree = { id: 'tree-9', lat: 33.0003, lon: -111.99993, kind: 'tree' as const };
    expect(ranStopSign([sign], 33.0003, -112, 30)).toBe(sign);
    // A tree is not a sign, however close it stands.
    expect(ranStopSign([tree], 33.0003, -112, 30)).toBeNull();
    // Stopping at it is not running it, and 40 m away it is somebody else's.
    expect(ranStopSign([sign], 33.0003, -112, 2)).toBeNull();
    expect(ranStopSign([sign], 33.0007, -112, 30)).toBeNull();
    // One junction, one offence: the sign already run is not run again.
    expect(ranStopSign([sign], 33.0003, -112, 30, new Set([sign.id]))).toBeNull();
    expect(stopSignLine()).toBe('Ran a stop sign');
    expect(STOP_SIGN.minMph).toBe(4);
  });

  it('stops a car entering a footprint, never one already inside it', () => {
    // A building north of latitude 33.0001.
    const wall = (point: { lat: number }) => point.lat > 33.0001;
    // Crossing in stops the step.
    expect(
      enteredFootprint([{ lat: 33.0002, lon: -112 }], [{ lat: 33.00005, lon: -112 }], wall),
    ).toBe(true);
    // A car already overlapping the wall can move along it or back out: the
    // footprint was not ENTERED, which is what stopped a swiped car dead with
    // the throttle held (bench 2026-11-30).
    expect(
      enteredFootprint([{ lat: 33.0002, lon: -112 }], [{ lat: 33.00015, lon: -112 }], wall),
    ).toBe(false);
    // The first frame has nothing to be already inside of.
    expect(enteredFootprint([{ lat: 33.0002, lon: -112 }], [], wall)).toBe(true);
    // Clear road either side of the step.
    expect(
      enteredFootprint([{ lat: 33.00005, lon: -112 }], [{ lat: 33.00002, lon: -112 }], wall),
    ).toBe(false);
  });

  it('builds deterministic facade and sign images with visible pixels', () => {
    const facade = facadePatternImage();
    const sign = streetSignImage();
    const light = trafficSignImage('traffic_signals');
    expect(facade.width).toBe(256);
    expect(facade.height).toBe(256);
    expect(facade.data.length).toBe(facade.width * facade.height * 4);
    expect(facade.data.some((value, index) => index % 4 === 3 && value === 255)).toBe(true);
    expect(sign.width).toBeGreaterThan(sign.height);
    expect(sign.data.some((value) => value > 0)).toBe(true);
    expect(light.data.some((value, index) => index % 4 === 1 && value > 100)).toBe(true);
  });

  it('lights more windows after dark', () => {
    const litPixels = (image: ReturnType<typeof facadePatternImage>) => {
      let count = 0;
      for (let at = 0; at < image.data.length; at += 4) {
        if (image.data[at] > 200 && image.data[at + 1] > 150 && image.data[at + 2] < 190) {
          count += 1;
        }
      }
      return count;
    };
    const day = litPixels(facadePatternImage());
    const night = litPixels(facadePatternImage(true));
    expect(day).toBeGreaterThan(0);
    expect(night).toBeGreaterThan(day * 2);
  });

  it('gives every street prop its own sprite, and the lamp a glow at night', () => {
    for (const kind of STREET_FURNITURE_KINDS) {
      const sprite = propSpriteImage(kind);
      expect(sprite.width).toBeGreaterThan(0);
      expect(sprite.data.some((value) => value > 0)).toBe(true);
    }
    const translucent = (image: ReturnType<typeof propSpriteImage>) => {
      let count = 0;
      for (let at = 3; at < image.data.length; at += 4) {
        const alpha = image.data[at];
        if (alpha > 0 && alpha < 255) count += 1;
      }
      return count;
    };
    // A lamp's pool of light is translucent; the daytime sprite has none.
    expect(translucent(propSpriteImage('street_lamp', true))).toBeGreaterThan(
      translucent(propSpriteImage('street_lamp')),
    );
  });

  it('moves the sun and lights the windows through the day', () => {
    expect(TIME_OF_DAY.map((time) => time.key)).toEqual(['day', 'dusk', 'night']);
    const day = timeOfDayLook('day');
    const dusk = timeOfDayLook('dusk');
    const night = timeOfDayLook('night');
    expect(day.light.position).toEqual([1.15, 210, 30]);
    expect(night.light.position).toEqual([1.15, 320, 58]);
    expect(day.sky['sky-color']).not.toBe(night.sky['sky-color']);
    expect(day.lampGlow).toBe(0);
    expect(night.lampGlow).toBeGreaterThan(dusk.lampGlow);
    expect(day.nightWindows).toBe(false);
    expect(night.nightWindows).toBe(true);
  });

  it('paints and heights buildings by their own tags, by day and by night', () => {
    const day = JSON.stringify(buildingColorExpression());
    const night = JSON.stringify(buildingColorExpression(true));
    expect(day).toContain('"colour"');
    expect(day).toContain('render_height');
    expect(night).not.toBe(day);
    // A washed hour cools the palette, and the night look still WINS: after dark
    // the lit-window facade replaces the colour, so rain cannot un-dark a tower.
    const damp = JSON.stringify(buildingColorExpression(false, true));
    expect(damp).not.toBe(day);
    expect(damp).not.toBe(night);
    expect(JSON.stringify(buildingColorExpression(true, true))).toBe(night);
    const height = JSON.stringify(buildingHeightExpression());
    expect(height).toContain('render_height');
    // A footprint with no height at all still stands a storey up…
    const expression = buildingHeightExpression() as unknown as unknown[];
    expect(expression[expression.length - 1]).toBe(9);
    // …and every other building is exactly as tall as its tags say: no skyline
    // inflation beside a 4.6 m car, and no floor lifting a shed to 3.5 m.
    expect(height).not.toContain('1.15');
    expect(height).not.toContain('3.5');
  });

  it('prices the lane line in metres, so its dashes keep their spacing', () => {
    const route = [
      { lat: 33.4484, lon: -112.074 },
      { lat: 33.4494, lon: -112.074 },
    ];
    const marks = laneMarkingCollection(route);
    // A ~111 m block at a 9 m cycle: about a dozen dashes, and never one
    // longer than the painted length.
    expect(marks.features.length).toBeGreaterThan(9);
    expect(marks.features.length).toBeLessThanOrEqual(14);
    for (const feature of marks.features) {
      const [from, to] = feature.geometry.coordinates;
      const span = Math.abs(to[1] - from[1]) * 111_320;
      expect(span).toBeGreaterThan(0);
      expect(span).toBeLessThanOrEqual(LANE_MARKING.dashM + 0.01);
      // On the centre line, not down one of the lanes.
      expect(from[0]).toBeCloseTo(-112.074, 6);
      expect(to[0]).toBeCloseTo(-112.074, 6);
    }
    // Nothing to drive means nothing to mark.
    expect(laneMarkingCollection([route[0]]).features).toEqual([]);
  });

  it('caps every building on the walls’ own height, as a surface not a volume', () => {
    const height = buildingHeightExpression();
    const roof = buildingRoofLayer({
      id: 'roofs',
      source: 'openmaptiles',
      sourceLayer: 'building',
      height,
    });
    expect(roof.id).toBe('roofs');
    expect(roof.type).toBe('fill-extrusion');
    // `base` IS the wall height: overlapping it would z-fight every parapet.
    expect(JSON.stringify(roof.paint?.['fill-extrusion-base'])).toBe(JSON.stringify(height));
    expect(JSON.stringify(roof.paint?.['fill-extrusion-height'])).toContain(String(ROOF_CAP_M));
    expect(roof.paint?.['fill-extrusion-vertical-gradient']).toBe(false);
    expect(roof.paint?.['fill-extrusion-opacity']).toBe(1);
  });

  it('keeps a cap on the footprints its walls kept', () => {
    const roof = buildingRoofLayer({
      id: 'overture-roofs',
      source: 'overture',
      sourceLayer: 'building',
      height: buildingHeightExpression(),
      minzoom: 13,
    });
    expect(roof['source-layer']).toBe('building');
    expect(roof.minzoom).toBe(13);
  });

  it('roofs slate by day and near-black at night, with rain cooling the day', () => {
    expect(buildingRoofColor(true)).not.toBe(buildingRoofColor(false));
    expect(buildingRoofColor(false, true)).not.toBe(buildingRoofColor(false));
    // Night wins: a wet hour cannot un-dark a roof.
    expect(buildingRoofColor(true, true)).toBe(buildingRoofColor(true));
  });

  it('colours Overture’s own heights by the hour, because it is the same city', () => {
    const day = JSON.stringify(overtureBuildingColorExpression());
    const night = JSON.stringify(overtureBuildingColorExpression(true));
    expect(day).toContain('num_floors');
    expect(night).not.toBe(day);
    const damp = JSON.stringify(overtureBuildingColorExpression(false, true));
    expect(damp).not.toBe(day);
    expect(JSON.stringify(overtureBuildingColorExpression(true, true))).toBe(night);
  });

  it('draws the aerial photograph in daylight only, and never against the switch', () => {
    expect(imageryVisible('day', true)).toBe(true);
    // The photograph is daylight; the hour's own sky and lamps are not.
    expect(imageryVisible('dusk', true)).toBe(false);
    expect(imageryVisible('night', true)).toBe(false);
    // Off is off at every hour.
    expect(imageryVisible('day', false)).toBe(false);
  });

  it('says why the imagery is hidden at an hour that is not daylight', () => {
    expect(imageryHint('night', true)).toContain('hidden at night');
    expect(imageryHint('day', true)).toContain('under the buildings');
    expect(imageryHint('day', false)).toContain('Draw Esri');
  });

  it('prefers a nearby road long enough to drive over a stub under the point', () => {
    // A dual carriageway is one way per block, so the nearest way is often a
    // 44 m stub — a roam that ends in ten seconds is not a roam.
    const stub = way('Stub Street', 'residential', [
      [33.0, -112],
      [33.0004, -112],
    ]);
    const stretch = way('Long Avenue', 'secondary', [
      [33.0002, -112.004],
      [33.0002, -112.001],
      [33.0002, -112.0],
    ]);
    const road = parseOverpassRoad({ elements: [stub, stretch] }, ...origin);
    expect(road?.name).toBe('Long Avenue');
    expect(road?.distanceM).toBeGreaterThan(FREE_ROAM.minArmM);
    // With nothing long nearby, the closest stub is still the answer.
    expect(parseOverpassRoad({ elements: [stub] }, ...origin)?.name).toBe('Stub Street');
  });

  it('starts on the road under the point rather than a longer one a block away', () => {
    // The wider fetch ring supplies the NEXT blocks to stitch; it must not let
    // a long road 145 m away win over the street the point is on, or "Roam
    // here" starts the car somewhere nobody asked for (bench 2026-11-24: the
    // 400 m ring picked 1st Street 134 m away over North Central Avenue).
    const near = way('Near Street', 'residential', [
      [33.0, -112],
      [33.0004, -112],
    ]);
    const farLong = way('Long Road', 'secondary', [
      [33.0015, -112],
      [33.0045, -112],
    ]);
    const road = parseOverpassRoad({ elements: [farLong, near] }, ...origin);
    expect(road?.name).toBe('Near Street');
    expect(road?.startDistanceM).toBeLessThan(FREE_ROAM.nearM);
    // With nothing near, the ring's own road IS the answer, said as that far.
    const only = parseOverpassRoad({ elements: [farLong] }, ...origin);
    expect(only?.name).toBe('Long Road');
    expect(only?.startDistanceM).toBeGreaterThan(FREE_ROAM.nearM);
  });

  it('follows one street across the blocks OSM splits it into', () => {
    // A real avenue is a way per block: one 111 m way is a four-second drive.
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    const next = way('Main Street', 'primary', [
      [33.001, -112],
      [33.002, -112],
    ]);
    const road = parseOverpassRoad({ elements: [next, first] }, ...origin);
    expect(road?.name).toBe('Main Street');
    expect(road?.points.length).toBe(3);
    expect(road?.distanceM).toBeGreaterThan(200);
    expect(road?.points[2].lat).toBeCloseTo(33.002, 6);
  });

  it('prefers the same road name over a straighter cross street', () => {
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    // The same road bends ~30° at the junction …
    const bend = way('Main Street', 'primary', [
      [33.001, -112],
      [33.0016, -111.9996],
    ]);
    // … while this one goes straight on under another name.
    const cross = way('Cross Road', 'residential', [
      [33.001, -112],
      [33.002, -112],
    ]);
    const road = parseOverpassRoad({ elements: [first, bend, cross] }, ...origin);
    expect(road?.name).toBe('Main Street');
    expect(road?.points[road.points.length - 1].lon).toBeGreaterThan(-112);
  });

  it('stops at the end of the road instead of inventing one', () => {
    const only = way('Dead End Lane', 'residential', [
      [33.0, -112],
      [33.0004, -112],
    ]);
    const road = parseOverpassRoad({ elements: [only] }, ...origin);
    expect(road?.points.length).toBe(2);
    expect(road?.distanceM).toBeLessThan(60);
  });

  it('says which of the three nothings a roam got', () => {
    // A road.
    expect(roamNote('road', { name: 'North Central Avenue', highway: 'primary' })).toContain(
      'North Central Avenue (primary) from OpenStreetMap',
    );
    expect(roamNote('road', { name: null, highway: null })).toContain('an unnamed road');
    // The service answered and holds no drivable way.
    expect(roamNote('no-road', null)).toContain('has no drivable road within 400 m');
    // The service did not answer: claiming no road here would be a fact nobody
    // established, and the remedy is to press again.
    const unanswered = roamNote('no-answer', null);
    expect(unanswered).toContain('did not answer');
    expect(unanswered).not.toContain('has no drivable road');
    expect(unanswered).toContain('Press Roam again');
  });

  it('keeps the street a corner drove, so the corner works when the map is down', () => {
    const road = {
      name: 'Bahnhofstrasse',
      highway: 'primary',
      points: [
        { lat: 47.3769, lon: 8.5417 },
        { lat: 47.3772, lon: 8.5417 },
      ],
      distanceM: 33,
      segments: [{ fromM: 0, name: 'Bahnhofstrasse', highway: 'primary' }],
      startDistanceM: 4,
    };
    // Nothing saved, junk saved, and a row that is not a road: no streets.
    expect(parseSavedRoads(null)).toEqual([]);
    expect(parseSavedRoads('')).toEqual([]);
    expect(parseSavedRoads('{oops')).toEqual([]);
    expect(parseSavedRoads('[{"key":"x"}]')).toEqual([]);
    expect(parseSavedRoads(JSON.stringify([{ key: 'x', atMs: 1, road: { points: [] } }]))).toEqual(
      [],
    );
    expect(ROAM_SAVES_KEY).toContain('thedorey');

    const one = saveRoadLine([], '47.377,8.542', road, 1_000);
    expect(savedRoadFor(one, '47.377,8.542')?.road.name).toBe('Bahnhofstrasse');
    // The same corner replaces its row rather than stacking a second copy of
    // one street, and the newest stamp is the one kept.
    const again = saveRoadLine(one, '47.377,8.542', road, 2_000);
    expect(again.length).toBe(1);
    expect(again[0].atMs).toBe(2_000);
    // The store is capped: a box is not a library of every street ever driven.
    let many = again;
    for (let i = 0; i < FREE_ROAM.savedMax + 3; i += 1) {
      many = saveRoadLine(many, `33.${i},-112`, road, 3_000 + i);
    }
    expect(many.length).toBe(FREE_ROAM.savedMax);
    expect(parseSavedRoads(JSON.stringify(many)).length).toBe(FREE_ROAM.savedMax);
    expect(savedRoadFor(many, '47.377,8.542')).toBeNull();
  });

  it('forgets one saved street by its corner, and names one for the list', () => {
    const road = {
      name: 'Bahnhofstrasse',
      highway: 'primary',
      points: [
        { lat: 47.3769, lon: 8.5417 },
        { lat: 47.3772, lon: 8.5417 },
      ],
      distanceM: 33,
      segments: [{ fromM: 0, name: 'Bahnhofstrasse', highway: 'primary' }],
      startDistanceM: 4,
    };
    const saved = saveRoadLine(
      saveRoadLine([], '47.377,8.542', road, 2_000),
      '47.377,8.550',
      road,
      1_000,
    );
    expect(saved.map((row) => row.key)).toEqual(['47.377,8.550', '47.377,8.542']);
    // One row goes, the others keep their place: a forget is not a clear.
    expect(forgetSavedRoad(saved, '47.377,8.542').map((row) => row.key)).toEqual([
      '47.377,8.550',
    ]);
    // Forgetting a corner the box does not hold changes nothing.
    expect(forgetSavedRoad(saved, '1,2').length).toBe(2);
    expect(forgetSavedRoad([], '47.377,8.542')).toEqual([]);
    // The row a person reads: the streets it drives, and its corner in degrees.
    expect(savedRoadNames({ road })).toBe('Bahnhofstrasse');
    expect(savedRoadNames({ road: { ...road, name: null, segments: [] } })).toBe(
      'Unnamed street',
    );
    expect(cornerText('47.377,8.542')).toBe('47.377° N, 8.542° E');
    expect(cornerText('-33.868,-151.209')).toBe('33.868° S, 151.209° W');
    // A key that is not a corner is shown as it is rather than as "NaN° N".
    expect(cornerText('nowhere')).toBe('nowhere');
  });

  it('asks every host at once, so a dead primary cannot hide a mirror', () => {
    const hosts = [...OVERPASS_HOSTS];
    for (const host of hosts) {
      expect(host.startsWith('https://')).toBe(true);
      expect(host.endsWith('/api/interpreter')).toBe(true);
    }
    // A duplicate would send one service the same query twice.
    expect(new Set(hosts).size).toBe(hosts.length);
    expect(hosts.length).toBeGreaterThan(1);
    // One URL builder serves them all, so a mirror cannot need its own query.
    expect(overpassUrlAt(hosts[1], 33.4482, -112.07345)).toContain('?data=');
  });

  it('dates a saved street instead of passing it off as what the map says now', () => {
    const note = roamNote(
      'saved',
      { name: 'Bahnhofstrasse', highway: 'primary' },
      { savedAtMs: Date.UTC(2026, 10, 30, 12) },
    );
    expect(note).toContain('Bahnhofstrasse (primary) — saved from OpenStreetMap on 2026-11-30');
    expect(note).toContain('because the service is not answering now');
    // A replayed street is not a claim that the map answered just now.
    expect(note).not.toContain('no Mapillary pictures here');
  });

  it('promises an automatic retry only when one is armed', () => {
    expect(roamNote('no-answer', null)).not.toContain('Asks again on its own');
    const armed = roamNote('no-answer', null, { retryInMs: FREE_ROAM.autoRetryMs });
    expect(armed).toContain('did not answer');
    expect(armed).toContain('Asks again on its own in 45 s');
    expect(FREE_ROAM.autoRetryAttempts).toBeGreaterThan(0);
  });

  it('follows a road that changes its name at a junction', () => {
    // A town line or an intersection renames a street without moving it: the
    // continuation is straight and differently named, and a roam that stopped
    // there would be one block long.
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    const renamed = way('Oak Avenue', 'primary', [
      [33.001, -112],
      [33.002, -112],
    ]);
    // The cross street is a right angle, so it must lose however it is named.
    const cross = way('Cross Road', 'residential', [
      [33.001, -112],
      [33.001, -111.999],
    ]);
    const road = parseOverpassRoad({ elements: [first, renamed, cross] }, ...origin);
    expect(road?.points.length).toBe(3);
    expect(road?.distanceM).toBeGreaterThan(200);
    expect(road?.segments.map((segment) => segment.name)).toEqual([
      'Main Street',
      'Oak Avenue',
    ]);
    expect(roamNote('road', road!)).toContain('Main Street, then Oak Avenue');
  });

  it('still follows the road it is on when that road bends', () => {
    // The other half of the rule: a same-named way carrying on at a junction
    // wins even when a differently-named one leaves straighter, or a drive
    // leaves the avenue at the first intersection.
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    const bend = way('Main Street', 'primary', [
      [33.001, -112],
      [33.0016, -111.9997],
    ]);
    const cross = way('Cross Road', 'residential', [
      [33.001, -112],
      [33.002, -112],
    ]);
    const road = parseOverpassRoad({ elements: [first, bend, cross] }, ...origin);
    expect(road?.segments.map((segment) => segment.name)).toEqual(['Main Street']);
    expect(road?.points.length).toBe(3);
    expect(road?.points[road.points.length - 1].lon).toBeGreaterThan(-112);
  });

  it('names the street the car is on, and the one it moved onto', () => {
    const segments = [
      { fromM: 0, name: 'Main Street', highway: 'primary' },
      { fromM: 111, name: 'Oak Avenue', highway: 'primary' },
    ];
    expect(streetAt(segments, 0)).toBe('Main Street');
    expect(streetAt(segments, 110.9)).toBe('Main Street');
    expect(streetAt(segments, 111)).toBe('Oak Avenue');
    expect(streetAt([], 0)).toBeNull();
    expect(streetAt([{ fromM: 0, name: null, highway: null }], 0)).toBeNull();
    // A road record from an older build carries no segments at all.
    expect(roadStreetNames({ name: 'Main Street' })).toEqual(['Main Street']);
    expect(roadStreetNames({ name: null })).toEqual([]);
  });

  it('says how far away the nearest road starts when it is not under the point', () => {
    // The fetch ring reaches further than the road has to be, so a road can be
    // a street away; a car that teleported there has to say so.
    const away = way('Far Road', 'residential', [
      [33.002, -112],
      [33.003, -112],
    ]);
    const road = parseOverpassRoad({ elements: [away] }, ...origin);
    expect(road?.startDistanceM).toBeGreaterThan(FREE_ROAM.nearM);
    const note = roamNote('road', road!);
    expect(note).toContain('Far Road (residential) from OpenStreetMap');
    expect(note).toContain('m from the point you typed');
  });

  it('continues from the end of a roam into a further ring', () => {
    // One ring reaches ~400 m; a downtown avenue does not end there.
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    const road = parseOverpassRoad({ elements: [first] }, ...origin)!;
    const second = way('Main Street', 'primary', [
      [33.001, -112],
      [33.002, -112],
    ]);
    const extended = extendRoad(road, { elements: [second] })!;
    expect(extended.points.length).toBe(3);
    expect(extended.distanceM).toBeGreaterThan(road.distanceM);
    expect(roadRows(extended).length).toBe(3);
    // A ring that carries nothing new is not a longer drive.
    expect(extendRoad(road, { elements: [] })).toBeNull();
  });

  it('refuses a further ring that only points back down the road', () => {
    // The ring around the end contains the way just driven; stitching its
    // backward arm would drive the same metres twice.
    const first = way('Main Street', 'primary', [
      [33.0, -112],
      [33.001, -112],
    ]);
    const road = parseOverpassRoad({ elements: [first] }, ...origin)!;
    const back = way('Main Street', 'primary', [
      [33.001, -112],
      [33.0, -112],
    ]);
    expect(extendRoad(road, { elements: [back] })).toBeNull();
  });

  it('reuses a roam for a minute, keyed to the block it was asked about', () => {
    expect(roamCacheKey(33.44844, -112.07384)).toBe('33.448,-112.074');
    expect(roamCacheKey(33.4484, -112.0738)).toBe('33.448,-112.074');
    expect(roamCacheFresh(1_000, 2_000)).toBe(true);
    expect(roamCacheFresh(1_000, 1_000 + FREE_ROAM.cacheMs)).toBe(false);
    // A clock that moved backwards is not evidence of a fresh answer.
    expect(roamCacheFresh(5_000, 4_000)).toBe(false);
  });

  it('reuses a street this box stored, until it ages out', () => {
    // A stored street is a shortcut, not a claim about now: it is used for a
    // week and then re-read, and a clock that moved backwards is not evidence
    // it is fresh.
    expect(savedRoadFresh(1_000, 2_000)).toBe(true);
    expect(savedRoadFresh(1_000, 1_000 + FREE_ROAM.savedTtlMs)).toBe(false);
    expect(savedRoadFresh(5_000, 4_000)).toBe(false);
    // A day old is still driven instantly, and checked in the background; a
    // clock that moved backwards is not a reason to spend a query.
    expect(savedRoadNeedsRefresh(1_000, 1_000 + FREE_ROAM.refreshAfterMs)).toBe(true);
    expect(savedRoadNeedsRefresh(1_000 + FREE_ROAM.refreshAfterMs, 2_000)).toBe(false);
    const note = roamNote(
      'stored',
      { name: 'Bahnhofstrasse', highway: 'primary' },
      { savedAtMs: Date.UTC(2026, 11, 1, 12) },
    );
    // Named like any other roam (the live specs match that shape), dated, and
    // honest that the map was not asked this time.
    expect(note).toContain('Bahnhofstrasse (primary) from OpenStreetMap on 2026-12-01');
    expect(note).toContain('reused');
    expect(note).toContain('Read this street again');
    expect(note).not.toContain('not answering now');
  });

  it('names the source a press is about to use, and whether it asks the map', () => {
    const now = Date.UTC(2026, 11, 7, 12);
    // A street read a moment ago is in memory; a stored one is this box's copy.
    expect(
      roamPlan({ cachedAtMs: now - 1_000, savedAtMs: null, force: false }, now),
    ).toBe('memory');
    expect(
      roamPlan(
        { cachedAtMs: now - FREE_ROAM.cacheMs, savedAtMs: now - 1_000, force: false },
        now,
      ),
    ).toBe('stored');
    // A copy past its week is still worth driving, but the map is asked again.
    expect(
      roamPlan({ cachedAtMs: null, savedAtMs: now - FREE_ROAM.savedTtlMs, force: false }, now),
    ).toBe('stale');
    expect(roamPlan({ cachedAtMs: null, savedAtMs: null, force: false }, now)).toBe('new');
    // The press that asks anyway wins over every shortcut.
    expect(roamPlan({ cachedAtMs: now, savedAtMs: now, force: true }, now)).toBe('forced');

    // Only the reused sources may promise that no request is made.
    expect(roamPlanNote('memory', null)).toContain('no map request');
    expect(roamPlanNote('stored', Date.UTC(2026, 11, 1, 12))).toContain('on 2026-12-01');
    expect(roamPlanNote('stored', Date.UTC(2026, 11, 1, 12))).toContain('no map request');
    expect(roamPlanNote('stale', Date.UTC(2026, 10, 1, 12))).toContain(
      'OpenStreetMap is being asked again',
    );
    expect(roamPlanNote('new', null)).toContain('has not been read here before');
    expect(roamPlanNote('forced', null)).toContain('Read this street again');
    expect(roamPlanNote('new', null)).not.toContain('no map request');
  });

  it('keeps the last corner a reload should resume, and ignores junk', () => {
    expect(DRIVE_CORNER_KEY).toBe('thedorey.drive.corner');
    expect(parseDriveCorner('{"lat":33.4484,"lon":-112.074}')).toEqual({
      lat: 33.4484,
      lon: -112.074,
    });
    expect(parseDriveCorner(null)).toBeNull();
    expect(parseDriveCorner('not json')).toBeNull();
    expect(parseDriveCorner('[]')).toBeNull();
    // A point the page cannot drive from is not a corner to open on.
    expect(parseDriveCorner('{"lat":90,"lon":0}')).toBeNull();
    expect(parseDriveCorner('{"lat":0,"lon":181}')).toBeNull();
    expect(parseDriveCorner('{"lat":"33","lon":0}')).toBeNull();
  });

  it('gives up on an Overpass ring that never answers, so the press ends in a sentence', async () => {
    // A public service can accept the connection and then say nothing; the
    // roams that stall the Roam button for minutes are exactly this.
    await expect(deadline(new Promise<string>(() => undefined), 20)).rejects.toThrow();
    // An answer that arrives in time is passed through untouched.
    await expect(deadline(Promise.resolve('road'), 200)).resolves.toBe('road');
  });

  it('crosses the Washington rename from inside the east block, and not from the corner', () => {
    // REAL geometry around Central Avenue & Washington Street, read from
    // OpenStreetMap on 2026-11-24: the ways there are blocks of 16-36 m, so the
    // start point decides which way the drive goes (`armFromNearest` takes the
    // LONGER arm of the block it lands on). A start AT the corner lands on a
    // west block and drives away from the split — the live bench answered
    // "West Washington Street" alone three times for exactly this reason.
    const way = (name: string, points: [number, number][]) => ({
      type: 'way',
      tags: { highway: 'secondary', name },
      geometry: points.map(([lat, lon]) => ({ lat, lon })),
    });
    const payload = {
      elements: [
        way('East Washington Street', [[33.44819, -112.07371], [33.4482, -112.0734]]),
        way('West Washington Street', [[33.44821, -112.07371], [33.4482, -112.07389]]),
        way('West Washington Street', [[33.44822, -112.07389], [33.44822, -112.07427]]),
        way('West Washington Street', [[33.44822, -112.07427], [33.44822, -112.07445]]),
        way('West Washington Street', [[33.44823, -112.07445], [33.44823, -112.07476]]),
        way('West Washington Street', [[33.44823, -112.07476], [33.44823, -112.0751]]),
      ],
    };

    // A few metres inside the east block: its west end is Central, so the arm
    // runs west and the stitch crosses into West Washington.
    const east = parseOverpassRoad(payload, 33.4482, -112.07345);
    expect(east).not.toBeNull();
    expect(roadStreetNames(east!)).toEqual([
      'East Washington Street',
      'West Washington Street',
    ]);

    // The corner the spec used to ask: a west block is nearest, so the drive
    // heads west and the rename stays behind the car.
    const corner = parseOverpassRoad(payload, 33.4484, -112.0745);
    expect(corner).not.toBeNull();
    expect(roadStreetNames(corner!)).toEqual(['West Washington Street']);
  });
});

/**
 * The places along a street, the plan view and the conditions.
 *
 * All three are pure: what a hospital is called, how its badge is drawn, how
 * the next two blocks look from above and what the sky does under a grey
 * afternoon are decisions the scene only draws.
 */

const poi = (
  kind: 'hospital' | 'school' | 'cafe',
  lat = 33,
  lon = -112,
  name: string | null = null,
  website: string | null = null,
) => ({ id: `${kind}:${lat}:${lon}`, lat, lon, kind, name, website });

describe('street furniture, the new props', () => {
  it('reads a hydrant, a bin and a post box from their own tags', () => {
    expect(furnitureKind({ emergency: 'fire_hydrant' })).toBe('fire_hydrant');
    expect(furnitureKind({ amenity: 'waste_basket' })).toBe('waste_basket');
    expect(furnitureKind({ amenity: 'post_box' })).toBe('post_box');
    // A bin is not a bench, and a hydrant is not a lamp.
    expect(furnitureKind({ amenity: 'bench' })).toBe('bench');
    expect(furnitureKind({ amenity: 'atm' })).toBeNull();
  });

  it('keeps every kind it draws in the list, and asks for each on the wire', () => {
    for (const kind of ['fire_hydrant', 'waste_basket', 'post_box'] as const) {
      expect(STREET_FURNITURE_KINDS).toContain(kind);
    }
    const query = overpassQuery(33.4484, -112.074);
    expect(query).toContain('emergency=fire_hydrant');
    expect(query).toContain('^(bench|waste_basket|post_box)$');
    // The places are their own set, so their `center` output cannot strip the
    // ways' geometry the road parser needs.
    expect(query).toContain('->.pois');
    expect(query).toContain('.pois out tags center;');
    // `out` is a statement of its own in Overpass QL, so a type-restricted
    // print needs its own `;`. `node.pois out …` is NOT the grammar: every
    // mirror answers it 400 (`';' expected - 'out' found`) and every roam
    // failed until this was spelled legally (bench 2026-12-06).
    expect(query).toContain('way.pois;out tags geom;');
    expect(query).not.toMatch(/[a-z]+\.pois out/);
  });
});

describe('places along the road', () => {
  it('names the places a driver looks for, and nothing else', () => {
    expect(poiKind({ amenity: 'hospital' })).toBe('hospital');
    expect(poiKind({ amenity: 'doctors' })).toBe('clinic');
    expect(poiKind({ amenity: 'fast_food' })).toBe('cafe');
    expect(poiKind({ amenity: 'convenience' })).toBe('supermarket');
    expect(poiKind({ amenity: 'theatre' })).toBe('cinema');
    expect(poiKind({ amenity: 'bench' })).toBeNull();
    expect(poiKind(undefined)).toBeNull();
  });

  it('reads a node and a way with a centre, and drops anything with no point', () => {
    const pois = parsePois({
      elements: [
        {
          type: 'node',
          id: 1,
          lat: 33.1,
          lon: -112.1,
          tags: { amenity: 'hospital', name: 'Banner' },
        },
        {
          type: 'way',
          id: 2,
          center: { lat: 33.2, lon: -112.2 },
          tags: { amenity: 'school', 'contact:website': 'school.example' },
        },
        { type: 'node', id: 3, tags: { amenity: 'pharmacy' } },
        { type: 'node', id: 4, lat: 33.3, lon: -112.3, tags: { amenity: 'atm' } },
      ],
    });
    expect(pois).toHaveLength(2);
    expect(pois[0]).toEqual({
      id: '1',
      lat: 33.1,
      lon: -112.1,
      kind: 'hospital',
      name: 'Banner',
      // A node names a suite, so it carries no `building=*` of its own.
      building: false,
      website: null,
    });
    // The website tag is read from whichever spelling carried it, and a way
    // keeps the centre it answered with.
    expect(pois[1].lat).toBeCloseTo(33.2, 6);
    expect(pois[1].name).toBeNull();
    expect(pois[1].website).toBe('school.example');
  });

  it('keeps one entry for a hospital tagged on both its node and its outline', () => {
    const pois = parsePois({
      elements: [
        { type: 'node', id: 1, lat: 33.5, lon: -112.5, tags: { amenity: 'hospital' } },
        { type: 'way', id: 2, lat: 33.5, lon: -112.5, tags: { amenity: 'hospital' } },
      ],
    });
    expect(pois).toHaveLength(1);
  });

  it('puts what a driver needs first, and caps what one ring keeps', () => {
    const rows: {
      type: string;
      id: number;
      lat: number;
      lon: number;
      tags: Record<string, string>;
    }[] = [
      { type: 'node', id: 9, lat: 33.9, lon: -112.9, tags: { amenity: 'restaurant' } },
      { type: 'node', id: 8, lat: 33.8, lon: -112.8, tags: { amenity: 'hospital' } },
    ];
    for (let index = 0; index < POI_LIMIT + 20; index += 1) {
      rows.push({
        type: 'node',
        id: 100 + index,
        lat: 34 + index * 0.0001,
        lon: -113,
        tags: { amenity: 'restaurant' },
      });
    }
    const pois = parsePois({ elements: rows });
    expect(pois).toHaveLength(POI_LIMIT);
    expect(pois[0].kind).toBe('hospital');
  });

  it('draws a brand logo when one was fetched and its own badge otherwise', () => {
    const places = [poi('hospital', 33, -112, 'Banner'), poi('cafe', 33.1, -112, 'Cafe')];
    const plain = poiCollection(places);
    expect(plain.features[0].properties?.['image']).toBe(`${POI_IMAGE_PREFIX}hospital`);
    expect(plain.features[0].properties?.['color']).toBe(POI_COLOR.hospital);
    // GeoJSON is lon, lat — the order MapLibre reads.
    expect(plain.features[0].geometry.coordinates).toEqual([-112, 33]);

    const branded = poiCollection(places, new Map([[places[1].id, 'drive-poi-logo-cafe']]));
    expect(branded.features[1].properties?.['image']).toBe('drive-poi-logo-cafe');
    expect(branded.features[0].properties?.['image']).toBe(`${POI_IMAGE_PREFIX}hospital`);
  });

  it('tallies what the read found, and stays silent on an empty street', () => {
    expect(poiSummary([])).toBeNull();
    expect(poiSummary([poi('school')])).toBe('1 place · 1 school');
    expect(poiSummary([poi('hospital', 33, -112), poi('hospital', 33.1, -112)])).toBe(
      '2 places · 2 hospitals',
    );
  });

  it('fetches a logo from the brand host and nothing else', () => {
    expect(poiLogoHost(poi('cafe', 33, -112, 'S', 'https://www.Starbucks.com/menu'))).toBe(
      'starbucks.com',
    );
    // A site tag with no scheme still names a host; a value with no TLD does
    // not, and neither does junk.
    expect(poiLogoHost(poi('cafe', 33, -112, 'N', 'nike.com'))).toBe('nike.com');
    expect(poiLogoHost(poi('cafe', 33, -112, 'X', 'nike'))).toBeNull();
    expect(poiLogoHost(poi('cafe', 33, -112, 'X', 'http://'))).toBeNull();
    expect(poiLogoHost(poi('cafe'))).toBeNull();
    expect(poiLogoUrl('starbucks.com')).toContain('domain=starbucks.com');
    expect(poiLogoUrl('starbucks.com')).toContain('sz=64');
  });

  it('draws a hospital as a red cross on a white plate', () => {
    const badge = poiEmblemImage('hospital');
    expect(badge.width).toBe(44);
    expect(badge.height).toBe(44);
    let white = 0;
    let red = 0;
    for (let at = 0; at < badge.data.length; at += 4) {
      const r = badge.data[at];
      const g = badge.data[at + 1];
      const b = badge.data[at + 2];
      const a = badge.data[at + 3];
      if (a < 200) continue;
      if (r > 230 && g > 230 && b > 230) white += 1;
      if (r > 180 && g < 90 && b < 90) red += 1;
    }
    expect(white).toBeGreaterThan(100);
    expect(red).toBeGreaterThan(20);
    // Every kind has a badge with something drawn in it.
    for (const kind of Object.keys(POI_LABEL) as (keyof typeof POI_LABEL)[]) {
      const image = poiEmblemImage(kind);
      let opaque = 0;
      for (let at = 3; at < image.data.length; at += 4) {
        if (image.data[at] > 0) opaque += 1;
      }
      expect(image.width).toBe(44);
      expect(opaque).toBeGreaterThan(50);
    }
  });

  it('merges two rings into one list, one entry per place', () => {
    const first = [poi('hospital', 33, -112)];
    const second = [poi('hospital', 33, -112), poi('school', 33.1, -112)];
    expect(mergePois(first, second)).toHaveLength(2);
  });
});

describe('the buildings a driver can read', () => {
  // A real outline: four corners, closed by the parser, in drive coordinates.
  const ring = [
    { lat: 33.5, lon: -112.5 },
    { lat: 33.5, lon: -112.499 },
    { lat: 33.5006, lon: -112.499 },
    { lat: 33.5006, lon: -112.5 },
  ];
  const way = {
    type: 'way',
    id: 7,
    tags: { amenity: 'hospital', name: 'Banner', height: '18' },
    geometry: ring,
  };

  it("reads a way's own outline, closes the ring and keeps its height", () => {
    const pois = parsePois({ elements: [way] });
    expect(pois).toHaveLength(1);
    expect(pois[0].footprint).toHaveLength(5);
    expect(pois[0].footprint?.[4]).toEqual(pois[0].footprint?.[0]);
    expect(pois[0].height).toBe(18);
    expect(pois[0].minHeight).toBe(0);
    // The badge sits at the middle of the building, not on its first corner.
    expect(pois[0].lat).toBeCloseTo(33.5003, 4);
    expect(pois[0].lon).toBeCloseTo(-112.4995, 4);
  });

  it('takes a storey count when the way has no height, and a base when it has one', () => {
    const levels = parsePois({
      elements: [
        {
          type: 'way',
          id: 8,
          tags: { amenity: 'school', 'building:levels': '3', 'building:min_level': '1' },
          geometry: ring,
        },
      ],
    });
    expect(levels[0].height).toBeCloseTo(9.6, 6);
    expect(levels[0].minHeight).toBeCloseTo(3.2, 6);
  });

  it('keeps ONE place when a way answers as a centre and then as its outline', () => {
    const pois = parsePois({
      elements: [
        { type: 'way', id: 9, center: { lat: 33.5, lon: -112.5 }, tags: { amenity: 'school' } },
        { type: 'way', id: 9, tags: { amenity: 'school' }, geometry: ring },
      ],
    });
    expect(pois).toHaveLength(1);
    expect(pois[0].footprint).toHaveLength(5);
  });

  it("drops a node inside a hospital's own outline, keeping the outline", () => {
    const pois = parsePois({
      elements: [
        way,
        { type: 'node', id: 11, lat: 33.5002, lon: -112.4995, tags: { amenity: 'hospital' } },
      ],
    });
    expect(pois).toHaveLength(1);
    expect(pois[0].footprint).toBeDefined();
    expect(pois[0].name).toBe('Banner');
  });

  it('paints a footprint only: a node names a suite, not a building', () => {
    const places = [
      { id: 'node', lat: 33.5, lon: -112.5, kind: 'hospital' as const, name: null, website: null },
      {
        id: 'way',
        lat: 33.5,
        lon: -112.5,
        kind: 'hospital' as const,
        name: 'Banner',
        website: null,
        // Tagged as a BUILDING, so its outline is a wall at any size.
        building: true,
        footprint: ring,
        height: 18,
      },
      {
        id: 'cafe',
        lat: 33,
        lon: -112.4,
        kind: 'restaurant' as const,
        name: null,
        website: null,
        footprint: ring,
      },
      {
        id: 'school',
        lat: 33,
        lon: -112.4,
        kind: 'school' as const,
        name: null,
        website: null,
        building: true,
        footprint: ring,
      },
    ];
    const painted = civicBuildingCollection(places);
    expect(painted.features).toHaveLength(2);
    expect(painted.features.map((f) => f.properties?.['kind'])).toEqual(['hospital', 'school']);
    expect(painted.features[0].properties?.['height']).toBe(18);
    // A civic building with no height tag is a hall, not a shed.
    expect(painted.features[1].properties?.['height']).toBe(CIVIC_DEFAULT_HEIGHT_M);
    const coordinates = painted.features[0].geometry.coordinates[0];
    expect(coordinates).toHaveLength(5);
    // GeoJSON is lon, lat — the order MapLibre reads.
    expect(coordinates[0]).toEqual([-112.5, 33.5]);
    // THE GROUNDS RULE: `amenity=hospital` over a campus (and `amenity=school`
    // over its playing fields) is a plot, not a wall — extruding it stands a
    // block across the street it sits beside. Only a `building=*` outline is
    // painted at any size (the ring above is ~6 100 m²).
    const grounds = civicBuildingCollection([
      {
        id: 'campus',
        lat: 33,
        lon: -112,
        kind: 'hospital' as const,
        name: null,
        website: null,
        footprint: ring,
      },
    ]);
    expect(grounds.features).toHaveLength(0);
  });

  it('tallies what the map is painting, and only the kinds it was told', () => {
    const painted = civicBuildingCollection([
      { id: 'a', lat: 33, lon: -112, kind: 'hospital', name: null, website: null, building: true, footprint: ring },
      { id: 'b', lat: 33, lon: -112, kind: 'school', name: null, website: null, building: true, footprint: ring },
    ]);
    expect(civicKindTally(painted)).toBe('hospital:1,school:1');
    // A layer that fell back to a flat colour is not a wall the page painted.
    expect(civicKindTally(painted, ['school'])).toBe('school:1');
    expect(civicKindTally({ type: 'FeatureCollection', features: [] })).toBe('');
  });

  it('draws a hospital as a white wall with red crosses, and a distinct wall per kind', () => {
    const tile = civicWallImage('hospital');
    expect(tile.width).toBe(128);
    expect(tile.height).toBe(128);
    const mean = (image: typeof tile): [number, number, number, number] => {
      let r = 0;
      let g = 0;
      let b = 0;
      let luma = 0;
      for (let at = 0; at < image.data.length; at += 4) {
        r += image.data[at];
        g += image.data[at + 1];
        b += image.data[at + 2];
        luma += 0.2126 * image.data[at] + 0.7152 * image.data[at + 1] + 0.0722 * image.data[at + 2];
      }
      const count = image.data.length / 4;
      return [r / count, g / count, b / count, luma / count];
    };
    let opaque = 0;
    let pale = 0;
    let red = 0;
    const tones = new Set<number>();
    for (let at = 0; at < tile.data.length; at += 4) {
      const r = tile.data[at];
      const g = tile.data[at + 1];
      const b = tile.data[at + 2];
      if (tile.data[at + 3] === 255) opaque += 1;
      if (r > 200 && g > 200 && b > 190) pale += 1;
      if (r > 180 && g < 90 && b < 90) red += 1;
      tones.add((r << 16) | (g << 8) | b);
    }
    // A wall is opaque: a decal would let the basemap's colour through.
    expect(opaque).toBe(128 * 128);
    // MEASURED shapes of this tile: most of it is pale stone, the crosses are
    // a few hundred pixels, and the stone has hundreds of tones in it.
    expect(pale).toBeGreaterThan(8000);
    expect(red).toBeGreaterThan(100);
    expect(tones.size).toBeGreaterThan(60);

    // Every civic kind has its own wall, all opaque.
    for (const kind of CIVIC_KINDS) {
      const image = civicWallImage(kind);
      let filled = 0;
      for (let at = 3; at < image.data.length; at += 4) {
        if (image.data[at] === 255) filled += 1;
      }
      expect(filled).toBe(128 * 128);
    }
    // A school's wall is not a hospital's, and after dark every wall is dimmer.
    const school = mean(civicWallImage('school'));
    const hospital = mean(tile);
    expect(Math.abs(school[0] - hospital[0]) + Math.abs(school[2] - hospital[2])).toBeGreaterThan(10);
    expect(mean(civicWallImage('hospital', true))[3]).toBeLessThan(hospital[3] * 0.75);
  });

  it('names every layer and image the component adds, so they cannot drift', () => {
    expect(civicImageId('hospital')).not.toBe(civicImageId('school'));
    expect(civicLayerId('hospital')).not.toBe(civicLayerId('school'));
    expect(CIVIC_SOURCE).toContain('civic');
    expect(CIVIC_ROOF_LAYER).toContain('civic');
    // Every civic kind is one this page has a badge (and therefore a palette)
    // for: the wall samples the same emblem.
    for (const kind of CIVIC_KINDS) {
      expect(POI_LABEL[kind]).toBeTruthy();
    }
  });
});

describe('the plan view', () => {
  const north = { lat: 33, lon: -112 };
  const ahead = { lat: 33.001, lon: -112 };
  const half = OVERHEAD.size / 2;
  const numbers = (path: string) => (path.match(/-?\d+\.\d+/g) ?? []).map(Number);
  const xs = (path: string) => numbers(path).filter((_, index) => index % 2 === 0);
  const ys = (path: string) => numbers(path).filter((_, index) => index % 2 === 1);

  it('draws the car at the centre with the road ahead above it', () => {
    const view = overheadView([north, ahead], 33, -112, 0);
    expect(view).not.toBeNull();
    expect(view?.car).toEqual({ x: half, y: half });
    expect(view?.path.startsWith(`M${half.toFixed(1)} ${half.toFixed(1)}`)).toBe(true);
    expect(ys(view?.path ?? '')[0]).toBeCloseTo(half, 1);
    // North is up at bearing 0, so the point ahead has the smaller y.
    expect(ys(view?.path ?? '')[1]).toBeLessThan(half);
  });

  it('turns the plan so the heading points up', () => {
    const east = { lat: 33, lon: -111.999 };
    const straight = overheadView([north, east], 33, -112, 0);
    const turned = overheadView([north, east], 33, -112, 90);
    // Driving north, east is to the right.
    expect(xs(straight?.path ?? '')[1]).toBeGreaterThan(half);
    expect(ys(straight?.path ?? '')[1]).toBeCloseTo(half, 0);
    // Heading east, the same street runs up the inset.
    expect(ys(turned?.path ?? '')[1]).toBeLessThan(half);
    expect(xs(turned?.path ?? '')[1]).toBeCloseTo(half, 0);
  });

  it('drops the road and the places outside the window, and caps the dots', () => {
    const far = overheadView([{ lat: 33.1, lon: -112 }], 33, -112, 0);
    expect(far?.path).toBe('');
    expect(far?.dots).toEqual([]);

    const places = Array.from({ length: OVERHEAD.maxDots + 8 }, (_, index) =>
      poi('school', 33 + index * 0.00002, -112),
    );
    const many = overheadView([north, ahead], 33, -112, 0, places);
    expect(many?.dots).toHaveLength(OVERHEAD.maxDots);

    // A place with no road in range still gets drawn as a dot.
    const onlyDot = overheadView([north], 33, -112, 0, [poi('hospital', 32.999, -112)]);
    expect(onlyDot?.dots).toHaveLength(1);
    expect(onlyDot?.dots[0].color).toBe(POI_COLOR.hospital);
    expect(onlyDot?.dots[0].y).toBeGreaterThan(half);
  });

  it('answers nothing for no route', () => {
    expect(overheadView([], 33, -112, 0)).toBeNull();
  });

  it('names only the kinds it draws, most common first', () => {
    const places = [
      poi('hospital', 33.0005, -112),
      poi('school', 33.0004, -112),
      poi('school', 33.0003, -112),
      poi('cafe', 33.0002, -112),
      // Two kilometres away: drawn nowhere, so named nowhere.
      poi('hospital', 34.5, -112),
    ];
    const view = overheadView([north, ahead], 33, -112, 0, places);
    expect(view?.dots[0].kind).toBe('hospital');

    const legend = overheadLegend(view!);
    expect(legend).toHaveLength(3);
    expect(legend[0]).toEqual({
      kind: 'school',
      label: POI_LABEL.school,
      color: POI_COLOR.school,
      count: 2,
    });
    // The hospital outside the window does not inflate its count.
    const hospital = legend.find((entry) => entry.kind === 'hospital');
    expect(hospital?.count).toBe(1);

    // A cap keeps the panel a panel.
    expect(overheadLegend(view!, 1)).toHaveLength(1);
    expect(overheadLegend(view!, 1)[0].kind).toBe('school');
  });

  it('draws no legend for a view with no dots', () => {
    const view = overheadView([north, ahead], 33, -112, 0, []);
    expect(overheadLegend(view!)).toEqual([]);
    expect(overheadLegend(view!, 0)).toEqual([]);
  });
});

describe('a service that refuses to queue', () => {
  it('has a second host to ask, with the same query', () => {
    // A capacity answer from one instance says nothing about the next service,
    // so the press moves on rather than reporting no road at all.
    expect(OVERPASS_HOSTS[0]).toContain('overpass-api.de');
    expect(OVERPASS_HOSTS.length).toBeGreaterThan(1);
    for (const host of OVERPASS_HOSTS) {
      expect(host.startsWith('https://')).toBe(true);
      expect(host.endsWith('/api/interpreter')).toBe(true);
    }
    const url = overpassUrlAt(OVERPASS_HOSTS[1], 33.4484, -112.074);
    expect(url.startsWith(`${OVERPASS_HOSTS[1]}?data=`)).toBe(true);
    expect(decodeURIComponent(url.split('?data=')[1])).toContain(
      'around:400,33.448400,-112.074000',
    );
    // The asks run in PARALLEL, so a press costs the longest deadline rather
    // than the sum — and a mirror that needs 12-15 s for this query must not be
    // cut off before it answers (bench 2026-11-30: maps.mail.ru, 12.3-14.6 s).
    expect(FREE_ROAM.mirrorTimeoutMs).toBeGreaterThanOrEqual(15_000);
    expect(FREE_ROAM.timeoutMs).toBeGreaterThanOrEqual(FREE_ROAM.mirrorTimeoutMs);
  });

  it('asks a host the way it listens, and tries the other form when the first refuses', () => {
    // Every host is asked with the query in the URL first: that is what an
    // Overpass endpoint documents, and it is what answered 910 elements at a
    // downtown Phoenix corner on 2026-12-06 in three tries out of three.
    const get = overpassAttempts(OVERPASS_HOSTS[0], 33.4484, -112.074)[0];
    expect(get.url).toBe(overpassUrlAt(OVERPASS_HOSTS[0], 33.4484, -112.074));
    expect(get.init).toBeUndefined();

    // The mirror whose front end has only forwarded a form body is asked the SAME
    // query both ways, so a day when the URL 504s is not a day without a road.
    const host = OVERPASS_POST_HOSTS[0];
    expect(OVERPASS_HOSTS).toContain(host);
    const attempts = overpassAttempts(host, 33.4484, -112.074);
    expect(attempts.length).toBe(2);
    expect(attempts[0].url).toBe(overpassUrlAt(host, 33.4484, -112.074));
    const post = attempts[1];
    expect(post.url).toBe(host);
    expect(post.init?.method).toBe('POST');
    expect(post.init?.headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    expect(decodeURIComponent(String(post.init?.body ?? '').replace(/^data=/, ''))).toBe(
      overpassQuery(33.4484, -112.074),
    );
    // A single-form caller gets the first attempt, so the two paths cannot ask
    // different queries.
    expect(overpassRequest(host, 33.4484, -112.074)).toEqual(attempts[0]);
  });

  it('knows which refusals are capacity and which are our query', () => {
    for (const status of [429, 502, 503, 504]) {
      expect(overpassBusy(status)).toBe(true);
    }
    for (const status of [200, 400, 401, 404, 500]) {
      expect(overpassBusy(status)).toBe(false);
    }
  });

  it('says capacity is the reason, not that no road exists', () => {
    const note = roamNote('busy', null);
    expect(note).toContain('at capacity');
    expect(note).not.toContain('has no drivable road');
    expect(note).not.toContain('did not answer');
    expect(note).toContain('Press Roam again');
    // The retry after a capacity answer waits seconds, not a moment: the same
    // request sent back inside a second is what the service asks clients not to
    // do.
    expect(FREE_ROAM.busyRetryMs).toBeGreaterThanOrEqual(5_000);
  });
});

describe('the hour and the weather', () => {
  it('turns the clock into one of the three lights', () => {
    expect(hourOfDay(new Date(2026, 0, 1, 7, 30).getTime())).toBe(7);
    expect(timeOfDayForHour(5)).toBe('night');
    expect(timeOfDayForHour(6)).toBe('dusk');
    expect(timeOfDayForHour(8)).toBe('day');
    expect(timeOfDayForHour(16)).toBe('day');
    expect(timeOfDayForHour(17)).toBe('dusk');
    expect(timeOfDayForHour(19)).toBe('dusk');
    expect(timeOfDayForHour(20)).toBe('night');
    expect(timeOfDayForHour(24)).toBe('night');
  });

  it('asks a keyless service, in Fahrenheit, for the hour at the place', () => {
    const url = weatherUrl(33.4484, -112.074);
    expect(url).toContain('api.open-meteo.com');
    expect(url).toContain('latitude=33.4484');
    expect(url).toContain('longitude=-112.0740');
    expect(url).toContain('temperature_unit=fahrenheit');
    expect(url).toContain('timezone=auto');
  });

  it('reads the current hour, and calls an unseen code no reading', () => {
    const rain = parseWeather({ current: { temperature_2m: 64.4, weather_code: 61 } });
    expect(rain?.label).toBe('rain');
    expect(rain?.wet).toBe(true);
    expect(rain?.overcast).toBe(true);
    expect(weatherLine(rain)).toBe('🌧️ rain · 64°F');
    expect(weatherLine(null)).toBeNull();

    const clear = parseWeather({ current: { weather_code: 0 } });
    expect(clear?.overcast).toBe(false);
    expect(clear?.tempF).toBeNull();
    expect(weatherLine(clear)).toBe('☀️ clear');

    expect(parseWeather({ current: {} })).toBeNull();
    expect(parseWeather({})).toBeNull();

    expect(weatherLook(71).snow).toBe(true);
    expect(weatherLook(95).wet).toBe(true);
    expect(weatherLook(3).overcast).toBe(true);
    const unknown = weatherLook(42);
    expect(unknown.overcast).toBe(false);
    expect(unknown.wet).toBe(false);
    expect(unknown.label).toContain('no reading');
  });

  it('flattens the sky only when there is weather in it', () => {
    const overcast = parseWeather({ current: { weather_code: 3 } });
    expect(weatherSky('day', null)).toEqual(timeOfDayLook('day').sky);
    // A clear reading leaves the three Light chips exactly as they were.
    expect(weatherSky('day', parseWeather({ current: { weather_code: 0 } }))).toEqual(
      timeOfDayLook('day').sky,
    );
    expect(weatherSky('day', overcast)['sky-color']).not.toBe(
      timeOfDayLook('day').sky['sky-color'],
    );
    expect(weatherSky('night', overcast)['sky-color']).not.toBe(
      timeOfDayLook('night').sky['sky-color'],
    );
  });

  it('changes the road with the weather, and says nothing on a dry one', () => {
    const dry = roadCondition(parseWeather({ current: { weather_code: 0 } }));
    expect(dry.grip).toBe(1);
    expect(dry.damp).toBe(false);
    // Dry is the EMPTY answer: no wash, no tint, no sentence. A line reading
    // "dry" on every clear afternoon is wallpaper.
    expect(dry.surfaceOpacity).toBe(0);
    expect(dry.label).toBeNull();
    // An hour nothing could be read is dry too: no reading is not rain.
    expect(roadCondition(null).grip).toBe(1);
    expect(roadCondition(null).label).toBeNull();

    const wet = roadCondition(parseWeather({ current: { weather_code: 61 } }));
    expect(wet.grip).toBeLessThan(1);
    expect(wet.grip).toBeGreaterThan(0.6);
    expect(wet.damp).toBe(true);
    expect(wet.surfaceOpacity).toBeGreaterThan(0);
    expect(wet.route).not.toBe(dry.route);
    expect(wet.label).toContain('wet road');

    const snow = roadCondition(parseWeather({ current: { weather_code: 71 } }));
    // Ice is the slickest surface this page can be handed.
    expect(snow.grip).toBeLessThan(wet.grip);
    expect(snow.label).toContain('snow');

    const fog = roadCondition(parseWeather({ current: { weather_code: 45 } }));
    // Fog is a VISIBILITY fact, not a surface one: the tyres keep their bite.
    expect(fog.grip).toBe(1);
    expect(fog.damp).toBe(false);
    expect(fog.label).toContain('fog');
  });

  it('draws only the film the sky is actually dropping', () => {
    expect(weatherOverlay(parseWeather({ current: { weather_code: 61 } }))).toBe('rain');
    expect(weatherOverlay(parseWeather({ current: { weather_code: 80 } }))).toBe('rain');
    expect(weatherOverlay(parseWeather({ current: { weather_code: 71 } }))).toBe('snow');
    expect(weatherOverlay(parseWeather({ current: { weather_code: 86 } }))).toBe('snow');
    // Overcast and fog drop nothing, and neither does a missing reading.
    expect(weatherOverlay(parseWeather({ current: { weather_code: 3 } }))).toBeNull();
    expect(weatherOverlay(parseWeather({ current: { weather_code: 45 } }))).toBeNull();
    expect(weatherOverlay(null)).toBeNull();
  });

  it('never sends a retry to replace a drive the person has already moved', () => {
    // A drive still at its start is exactly what a retry exists for: the page
    // opened while the service was down and a straight line is standing in.
    expect(roamRetryWanted(0)).toBe(true);
    expect(roamRetryWanted(-0)).toBe(true);
    // A metre of travel makes the drive theirs — restarting it would reset the
    // camera and the distance (bench 2026-12-01: `drive-city`'s press landed on
    // a drive the armed retry had restarted).
    expect(roamRetryWanted(0.4)).toBe(false);
    expect(roamRetryWanted(120)).toBe(false);
    // A distance nobody can read is not evidence that the car moved.
    expect(roamRetryWanted(Number.NaN)).toBe(true);
    // A LOOK is use as well: the camera can be turned without the car moving,
    // and a retry would restart the drive and snap the view back down the road
    // (bench 2026-12-02: the night probe's free look went off by itself).
    expect(roamRetryWanted(0, true)).toBe(false);
    expect(roamRetryWanted(Number.NaN, true)).toBe(false);
    expect(roamRetryWanted(120, true)).toBe(false);
    // No look and no travel is the one shape a retry exists for.
    expect(roamRetryWanted(0, false)).toBe(true);
  });

  it('reads a stick past its dead zone, and a resting one as nothing', () => {
    // A stick that has not left its centre is a hand resting on it: a real pad
    // reports 0.003-0.01 of noise, and that must not steer or accelerate.
    expect(stickAxis(0)).toBe(0);
    expect(stickAxis(0.01)).toBe(0);
    expect(stickAxis(-GAMEPAD.deadZone)).toBe(0);
    // A stick a browser does not report is not a press.
    expect(stickAxis(undefined)).toBe(0);
    expect(stickAxis(Number.NaN)).toBe(0);
    // Beyond the zone the travel is rescaled over the whole range, so a rim
    // push is a full request and a half push is a half one rather than a step
    // at the threshold.
    expect(stickAxis(1)).toBeCloseTo(1, 6);
    expect(stickAxis(-1)).toBeCloseTo(-1, 6);
    expect(stickAxis(0.58)).toBeCloseTo(0.5, 6);
    expect(stickAxis(-0.58)).toBeCloseTo(-0.5, 6);
    // Monotone in between, and never outside -1..1.
    expect(stickAxis(0.3)).toBeGreaterThan(0);
    expect(stickAxis(0.3)).toBeLessThan(stickAxis(0.9));
    expect(Math.abs(stickAxis(4))).toBeLessThanOrEqual(1);
  });

  it('turns the view with the right stick, and up raises it to the horizon', () => {
    // Right on the stick turns right (positive yaw, clockwise).
    expect(lookStep(1, 0, 0.08).yaw).toBeCloseTo(GAMEPAD.lookYawPerSec * 0.08, 6);
    expect(lookStep(-1, 0, 0.08).yaw).toBeCloseTo(-GAMEPAD.lookYawPerSec * 0.08, 6);
    // Pushing UP raises the view toward the horizon, which is a RISING tilt in
    // MapLibre's scale (0 is straight down) — the same sign a drag follows.
    expect(lookStep(0, -1, 0.08).pitch).toBeCloseTo(GAMEPAD.lookPitchPerSec * 0.08, 6);
    expect(lookStep(0, 1, 0.08).pitch).toBeCloseTo(-GAMEPAD.lookPitchPerSec * 0.08, 6);
    // A centred stick looks nowhere, and a hidden tab's huge delta is clamped
    // to one frame rather than spinning the camera a whole turn.
    const centred = lookStep(0, 0, 0.08);
    expect(centred.yaw).toBe(0);
    // `-0` is the same nothing, and `toEqual` is strict about it.
    expect(Math.abs(centred.pitch)).toBe(0);
    expect(lookStep(1, 1, 30)).toEqual(lookStep(1, 1, 0.08));
  });

  it('aims a released look back down the road, and never overshoots', () => {
    const home = CITY_HOOD.pitch;
    // A glance to the right and up eases back toward the road's own aim.
    const first = lookReturnStep(90, 30, home, 0.08);
    expect(first.yaw).toBeGreaterThan(0);
    expect(first.yaw).toBeLessThan(90);
    expect(first.pitch).toBeGreaterThan(30);
    expect(first.pitch).toBeLessThan(home);
    expect(first.done).toBe(false);
    // Half a degree of each is close enough to call it aimed, and then the
    // caller may turn free look off without moving the picture.
    expect(lookReturnStep(0.2, home + 0.2, home, 0.08).done).toBe(true);
    // A settled look is untouched rather than pushed past home.
    expect(lookReturnStep(0, home, home, 0.08)).toEqual({ yaw: 0, pitch: home, done: true });
    // Easing is bounded by the frame, so a hidden tab's huge delta cannot spin
    // the camera.
    const big = lookReturnStep(170, 10, home, 30);
    expect(big).toEqual(lookReturnStep(170, 10, home, 0.08));
    // A look just short of a full turn comes straight back to the road rather
    // than the long way round through the wrapped edge.
    expect(lookReturnStep(179, home, home, 0.08).yaw).toBeCloseTo(158.2, 5);
    expect(lookReturnStep(-179, home, home, 0.08).yaw).toBeCloseTo(-158.2, 5);
  });
});

describe('trafficCondition', () => {
  const clearWeather = null;
  const snow = {
    code: 73,
    tempF: 28,
    label: 'snow',
    icon: '❄️',
    overcast: true,
    wet: true,
    snow: true,
    fog: false,
  };

  it('prices the hour, the road class and the weather into one level', () => {
    const night = trafficCondition({ hour: 3, weekday: 3, roadClass: 'residential', weather: clearWeather });
    const rush = trafficCondition({ hour: 17, weekday: 3, roadClass: 'motorway', weather: clearWeather });
    const sameHourSideStreet = trafficCondition({
      hour: 17,
      weekday: 3,
      roadClass: 'residential',
      weather: clearWeather,
    });
    const saturday = trafficCondition({ hour: 17, weekday: 6, roadClass: 'motorway', weather: clearWeather });
    expect(night.level).toBe('clear');
    expect(rush.level).toBe('busy');
    // A motorway at the same hour carries more than the street beside it.
    expect(rush.share).toBeGreaterThan(sameHourSideStreet.share);
    // Saturday evening is shoppers, not commuters.
    expect(saturday.share).toBeLessThan(rush.share);
    // Weather moves the same road the same hour.
    const dry = trafficCondition({ hour: 12, weekday: 3, roadClass: 'primary', weather: clearWeather });
    const snowy = trafficCondition({ hour: 12, weekday: 3, roadClass: 'primary', weather: snow });
    expect(snowy.share).toBeGreaterThan(dry.share);
    expect(snowy.label).toContain('vehicles');
    // A jam creeps rather than stopping: the models keep moving.
    expect(rush.speedShare).toBeLessThan(1);
    expect(rush.speedShare).toBeGreaterThan(0);
    expect(night.speedShare).toBeGreaterThan(rush.speedShare);
  });

  it('adds AZ 511 incidents, and a closure weighs more than any number of them', () => {
    const base = { hour: 12, weekday: 3, roadClass: 'residential', weather: clearWeather };
    const quiet = trafficCondition(base);
    const busy = trafficCondition({ ...base, incidents: 2, live: true });
    const shut = trafficCondition({ ...base, incidents: 2, closures: 1, live: true });
    expect(busy.share).toBeGreaterThan(quiet.share);
    expect(shut.share).toBeGreaterThan(busy.share);
    // A jammed road cannot be priced past 1, however many incidents it holds:
    // the three most recent already describe a bad road, and the rest are the
    // same bad road counted again.
    const pileUp = trafficCondition({
      hour: 17,
      weekday: 3,
      roadClass: 'motorway',
      weather: clearWeather,
      incidents: 40,
      closures: 9,
      live: true,
    });
    expect(pileUp.share).toBe(1);
    expect(pileUp.level).toBe('jammed');
    expect(pileUp.vehicles).toBe(18);
  });

  it('says whether the number is live, and names the reason when it is not', () => {
    const live = trafficCondition({
      hour: 8,
      weekday: 1,
      roadClass: 'primary',
      weather: clearWeather,
      incidents: 1,
      closures: 0,
      nearest: 'I-10',
      live: true,
    });
    expect(live.source).toBe('live');
    expect(live.note).toContain('I-10');
    expect(live.note).toContain('AZ 511');
    expect(live.note).toContain('8 AM');
    // A live feed with nothing nearby is an answer, not a missing one.
    const none = trafficCondition({ hour: 8, weekday: 1, roadClass: null, weather: clearWeather, live: true });
    expect(none.note).toContain('no incidents');
    // No credential and a dead feed are two different fixes, so two sentences.
    const keyless = trafficCondition({ hour: 8, weekday: 1, roadClass: null, weather: clearWeather });
    expect(keyless.source).toBe('estimated');
    expect(keyless.note).toContain('no live traffic feed is configured');
    // A shell's refusal is longer than the chip that holds it, so the NOTE
    // keeps its first sentence whole and cuts the rest at a word boundary —
    // the plain slice this replaced cut mid-word and left `(` unclosed.
    const refused = trafficCondition({
      hour: 8,
      weekday: 1,
      roadClass: null,
      weather: clearWeather,
      live: false,
      error:
        'AZ 511 refused the key (Invalid Key). Set a current developer key in AZ511_API_KEY and restart the host.',
    });
    expect(refused.note).toContain('AZ 511 refused the key');
    expect(refused.note).toContain('(Invalid Key).');
    expect(refused.note).not.toContain('AZ511_API_KEY');
    expect(refused.note.endsWith(')')).toBe(true);
    expect(clipSentence('one two three', 40)).toBe('one two three');
    expect(clipSentence('aaaaaaaa bbbbbbbb cccccccc', 17)).toBe('aaaaaaaa…');
    expect(clipSentence('  spaced   out  ', 20)).toBe('spaced out');
    const dead = trafficCondition({
      hour: 8,
      weekday: 1,
      roadClass: null,
      weather: clearWeather,
      error: 'rate limited',
    });
    expect(dead.note).toContain('rate limited');
    expect(dead.note).not.toContain('no AZ 511 key');
  });
});

describe('trafficCars', () => {
  it('places cars on both carriageways, denser on a busier road', () => {
    const busy = trafficCars({ routeMetres: 1000, share: 0.9, count: 6, elapsedSec: 0 });
    const quiet = trafficCars({ routeMetres: 1000, share: 0.1, count: 6, elapsedSec: 0 });
    expect(busy.length).toBe(6);
    // Both directions, alternating, so a two-way street reads as one.
    expect(busy.filter((car) => car.lane === 1).length).toBe(3);
    expect(busy.filter((car) => car.lane === -1).length).toBe(3);
    // A jam is nose to tail, a quiet road is spread out.
    expect(busy[0].metres).toBeLessThan(quiet[0].metres);
    for (const car of busy) {
      expect(car.metres).toBeGreaterThanOrEqual(0);
      expect(car.metres).toBeLessThan(1000);
    }
  });

  it('moves the cars on their own clock, and wraps them inside the route', () => {
    const still = trafficCars({ routeMetres: 900, share: 0.4, count: 4, elapsedSec: 0 });
    const later = trafficCars({ routeMetres: 900, share: 0.4, count: 4, elapsedSec: 12 });
    expect(later[0].metres).not.toBeCloseTo(still[0].metres, 3);
    // The oncoming lane travels the other way, so it does NOT move with it.
    expect(later[1].metres).toBeLessThan(still[1].metres);
    // A very long drive still puts every car on the road it was given.
    const driven = trafficCars({ routeMetres: 500, share: 0.5, count: 8, elapsedSec: 100_000 });
    for (const car of driven) {
      expect(car.metres).toBeGreaterThanOrEqual(0);
      expect(car.metres).toBeLessThan(500);
    }
  });

  it('draws nothing for a drive with no road, and nothing for an empty road', () => {
    expect(trafficCars({ routeMetres: 0, share: 0.5, count: 8, elapsedSec: 1 })).toEqual([]);
    expect(trafficCars({ routeMetres: 5, share: 0.5, count: 8, elapsedSec: 1 })).toEqual([]);
    expect(trafficCars({ routeMetres: 800, share: 0.5, count: 0, elapsedSec: 1 })).toEqual([]);
    // More than the page can draw is capped, not trusted.
    expect(trafficCars({ routeMetres: 800, share: 1, count: 99, elapsedSec: 0 }).length).toBe(18);
  });
});

describe('trafficHitAt', () => {
  const car = (dLat: number, dLon = 0) => ({ lat: 33.4484 + dLat, lon: -112.074 + dLon });

  it('calls a car within the radius a hit, and one past it a miss', () => {
    expect(trafficHitAt([car(0)], 33.4484, -112.074)).toBe(true);
    // ~2.2 m north: two cars touching.
    expect(trafficHitAt([car(0.00002)], 33.4484, -112.074)).toBe(true);
    // ~22 m north: long gone.
    expect(trafficHitAt([car(0.0002)], 33.4484, -112.074)).toBe(false);
    expect(TRAFFIC_HIT.radiusM).toBeLessThan(2.5);
  });

  it('passes a car in the next lane rather than colliding with it', () => {
    // 2.6 m of longitude at 33.4° is ~0.000028°: the traffic lane's own offset,
    // which is a car driving past and not a car being hit.
    expect(trafficHitAt([car(0, 0.000028)], 33.4484, -112.074)).toBe(false);
    // 1.8 m: the player has changed lane INTO it.
    expect(trafficHitAt([car(0, 0.000019)], 33.4484, -112.074)).toBe(true);
  });

  it('finds one car among several, and refuses a point it cannot place', () => {
    const fleet = [car(0.001), car(-0.001), car(0.00001)];
    expect(trafficHitAt(fleet, 33.4484, -112.074)).toBe(true);
    expect(trafficHitAt(fleet, Number.NaN, -112.074)).toBe(false);
    expect(trafficHitAt(fleet, 33.4484, Number.POSITIVE_INFINITY)).toBe(false);
    expect(trafficHitAt([], 33.4484, -112.074)).toBe(false);
  });
});

describe('mirrorView', () => {
  const lat = 33.4484;
  const lon = -112.074;
  // A point `north` metres up the meridian and `east` metres across it at this
  // latitude, so a case reads as the distance the glass is asking about.
  const at = (north: number, east: number) => ({
    lat: lat + north / CITY.metresPerDegree,
    lon: lon + east / (CITY.metresPerDegree * Math.cos((lat * Math.PI) / 180)),
    tone: 'red' as const,
  });

  it('puts a car straight behind the car in the middle of the glass', () => {
    const [car] = mirrorView([at(-10, 0)], lat, lon, 0);
    expect(car.x).toBeCloseTo(0, 2);
    // 10 m of a 40 m glass: a quarter of the way up it.
    expect(car.depth).toBeCloseTo(0.25, 2);
    expect(car.tone).toBe('red');
  });

  it('shows what is behind, and drops what is ahead or past the glass', () => {
    expect(mirrorView([at(6, 0)], lat, lon, 0)).toEqual([]);
    expect(mirrorView([at(-60, 0)], lat, lon, 0)).toEqual([]);
    // 20 m behind is on the glass; the same car 20 m AHEAD is in the windscreen.
    expect(mirrorView([at(-20, 0)], lat, lon, 0).length).toBe(1);
    expect(mirrorView([at(20, 0)], lat, lon, 0).length).toBe(0);
  });

  it('reads left and right as the driver does, including the oncoming lane', () => {
    const left = mirrorView([at(-12, -5.2)], lat, lon, 0)[0];
    const right = mirrorView([at(-12, 4)], lat, lon, 0)[0];
    expect(left.x).toBeLessThan(0);
    expect(right.x).toBeGreaterThan(0);
    // The glass is finite: 12 m off to the side is not behind this car at all.
    expect(mirrorView([at(-12, 12)], lat, lon, 0)).toEqual([]);
  });

  it('turns with the car, so what was behind stays behind on a bend', () => {
    // Facing east: what is 20 m WEST is behind, and what is 20 m north is not.
    expect(mirrorView([at(0, -20)], lat, lon, 90).length).toBe(1);
    expect(mirrorView([at(20, 0)], lat, lon, 90).length).toBe(0);
  });

  it('marks a cruiser on the glass, and only when it is really behind', () => {
    const [traffic] = mirrorView([at(-10, 0)], lat, lon, 0);
    expect(traffic.police).toBe(false);
    // A cruiser behind the car is flagged, so the glass can read as police.
    expect(mirrorView([{ ...at(-14, 0), police: true }], lat, lon, 0)[0].police).toBe(true);
    // The one that pulled you over from the front is in the windscreen, not here.
    expect(mirrorView([{ ...at(8, 0), police: true }], lat, lon, 0)).toEqual([]);
  });

  it('lists the nearest first, caps the glass, and refuses what it cannot place', () => {
    const order = mirrorView([at(-30, 0), at(-4, 0), at(-16, 0)], lat, lon, 0);
    expect(order.map((car) => Math.round(car.depth * 100))).toEqual([10, 40, 75]);
    const many = Array.from({ length: 12 }, (_, index) => at(-2 - index * 2, 0));
    expect(mirrorView(many, lat, lon, 0).length).toBe(MIRROR.maxCars);
    expect(mirrorView([{ lat: Number.NaN, lon }], lat, lon, 0)).toEqual([]);
    expect(mirrorView([at(-10, 0)], Number.NaN, lon, 0)).toEqual([]);
    expect(mirrorView([], lat, lon, 0)).toEqual([]);
  });
});

describe('the police', () => {
  it('prices a limit from the road’s own class, and never punishes an unknown one', () => {
    expect(speedLimitMph('residential')).toBe(25);
    expect(speedLimitMph('living_street')).toBe(25);
    expect(speedLimitMph('tertiary')).toBe(30);
    expect(speedLimitMph('secondary')).toBe(35);
    expect(speedLimitMph('primary')).toBe(45);
    expect(speedLimitMph('trunk')).toBe(55);
    expect(speedLimitMph('motorway')).toBe(65);
    // Case is OSM’s business, not the driver’s.
    expect(speedLimitMph('Primary')).toBe(45);
    // A stretch nothing classifies gets a street’s limit, not a freeway’s.
    expect(speedLimitMph(null)).toBe(30);
    expect(speedLimitMph('')).toBe(30);
  });

  it('reacts to sustained speeding, and to an infraction for ten seconds', () => {
    expect(policeAlert({ overMs: 0, nowMs: 1_000 })).toBe('none');
    expect(policeAlert({ overMs: POLICE.speedingMs - 1, nowMs: 1_000 })).toBe('none');
    expect(policeAlert({ overMs: POLICE.speedingMs, nowMs: 1_000 })).toBe('speeding');
    // A hydrant or a car hit is a reason on its own, without a lead foot.
    expect(
      policeAlert({ overMs: 0, infractionAtMs: 900, nowMs: 1_000 }),
    ).toBe('infraction');
    // ...for as long as it is news, and not a frame later.
    expect(
      policeAlert({
        overMs: 0,
        infractionAtMs: 1_000,
        nowMs: 1_000 + POLICE.infractionMs,
      }),
    ).toBe('infraction');
    expect(
      policeAlert({
        overMs: 0,
        infractionAtMs: 1_000,
        nowMs: 1_000 + POLICE.infractionMs + 1,
      }),
    ).toBe('none');
    // An infraction stamped in the future is not evidence of one now.
    expect(
      policeAlert({ overMs: 0, infractionAtMs: 5_000, nowMs: 1_000 }),
    ).toBe('none');
  });

  it('posts cruisers along a street, the same ones every time', () => {
    // Too short to post anything on.
    expect(patrolPosts(20)).toEqual([]);
    const short = patrolPosts(1_000);
    expect(short.length).toBe(2);
    for (const metres of short) {
      expect(metres).toBeGreaterThanOrEqual(5);
      expect(metres).toBeLessThanOrEqual(995);
    }
    // Spread out, and in the order a driver passes them.
    expect(short).toEqual([...short].sort((a, b) => a - b));
    const long = patrolPosts(4_000);
    expect(long.length).toBe(POLICE.count);
    // Repeatable: a reload puts the same cruisers on the same road.
    expect(patrolPosts(4_000)).toEqual(long);
    expect(patrolPosts(4_000, 1).length).toBe(1);
  });

  it('wraps a cruiser inside its own street, either way', () => {
    expect(patrolStep(0, 10, 100)).toBe(10);
    expect(patrolStep(95, 10, 100)).toBe(5);
    expect(patrolStep(5, -10, 100)).toBe(95);
    expect(patrolStep(0, 0, 100)).toBe(0);
    // A street with no length has nowhere to post one.
    expect(patrolStep(5, 10, 0)).toBe(0);
  });
});

describe('roadClassAt', () => {
  const segments = [
    { fromM: 0, name: 'Main Street', highway: 'primary' },
    { fromM: 120, name: 'Main Street', highway: null },
    { fromM: 240, name: 'Oak Avenue', highway: 'residential' },
  ];

  it('walks the road the street does, and a stretch that names no class keeps the last one', () => {
    expect(roadClassAt(segments, 0)).toBe('primary');
    expect(roadClassAt(segments, 60)).toBe('primary');
    // The second segment names no class, and an unknown stretch of a primary is
    // still on a primary.
    expect(roadClassAt(segments, 200)).toBe('primary');
    expect(roadClassAt(segments, 260)).toBe('residential');
    expect(roadClassAt([], 0)).toBe(null);
  });
});

describe('message signs', () => {
  const board = (
    over: Partial<{
      lat: number;
      lon: number;
      name: string;
      roadway: string;
      messages: string[];
    }> = {},
  ) => ({
    lat: 33.4484,
    lon: -112.074,
    name: 'I-10 EB @ 7th St',
    roadway: 'I-10',
    messages: ['ROAD WORK AHEAD'],
    ...over,
  });

  it('splits a board page into lines and collapses its columns', () => {
    expect(
      signLines({ messages: ['MINUTES TO\r\nL-101            6\r\n\r\nL-101/US-60      9'] }),
    ).toEqual(['MINUTES TO', 'L-101 6', 'L-101/US-60 9']);
    expect(signLines({ messages: [] })).toEqual([]);
    expect(signLines({ messages: ['   '] })).toEqual([]);
  });

  it('keeps every page a rotating board sends, in its own order', () => {
    expect(signLines({ messages: ['SLOW DOWN\nWORK ZONE', 'EXPECT DELAYS'] })).toEqual([
      'SLOW DOWN',
      'WORK ZONE',
      'EXPECT DELAYS',
    ]);
  });

  it('picks the nearest sign inside the radius, and none beyond it', () => {
    const near = board({ lat: 33.449, lon: -112.074 });
    const far = board({ lat: 33.47, lon: -112.074, name: 'far' });
    const picked = nearestSign([far, near], 33.4484, -112.074, SIGN_RADIUS_M);
    expect(picked?.sign.name).toBe('I-10 EB @ 7th St');
    expect(picked!.distanceM).toBeLessThan(120);
    expect(nearestSign([far], 33.4484, -112.074, SIGN_RADIUS_M)).toBe(null);
    expect(nearestSign([near], Number.NaN, -112.074, SIGN_RADIUS_M)).toBe(null);
    expect(nearestSign([], 33.4484, -112.074, SIGN_RADIUS_M)).toBe(null);
  });

  it('stands several boards beside the road, nearest first and capped', () => {
    const first = board({ lat: 33.4486, lon: -112.074, name: 'first' });
    const second = board({ lat: 33.453, lon: -112.074, name: 'second' });
    const third = board({ lat: 33.456, lon: -112.074, name: 'third' });
    // ~5.7 km away: outside the radius, so no cap can bring it in.
    const far = board({ lat: 33.5, lon: -112.074, name: 'far' });
    const picked = nearestSigns(
      [third, far, first, second],
      33.4484,
      -112.074,
      SIGN_RADIUS_M,
      SIGN_BOARDS_MAX,
    );
    expect(picked.map((row) => row.sign.name)).toEqual(['first', 'second', 'third']);
    // The cap is the PAGE's, not the radius's: asking for one filters nothing.
    expect(
      nearestSigns([third, first], 33.4484, -112.074, SIGN_RADIUS_M, 1).map(
        (row) => row.sign.name,
      ),
    ).toEqual(['first']);
    expect(nearestSigns([first], 33.4484, -112.074, SIGN_RADIUS_M, 0)).toEqual([]);
    expect(nearestSigns([first], Number.NaN, -112.074, SIGN_RADIUS_M, 3)).toEqual([]);
  });

  it('words a distance in metres up close and in miles further out', () => {
    expect(signDistanceText(140)).toBe('140 m away');
    expect(signDistanceText(0)).toBe('0 m away');
    expect(signDistanceText(1609.344)).toBe('1.0 mi away');
    expect(signDistanceText(Number.NaN)).toBe('0 m away');
  });
});

/**
 * The ground a street stands on: the parks OpenStreetMap knows, the canopy that
 * implies, and the shelter a bus stop tag earns.
 */
describe('the greens around a road', () => {
  /** ~100 m by ~100 m at this latitude: a downtown park. */
  const parkRing: [number, number][] = [
    [33.0, -112],
    [33.0009, -112],
    [33.0009, -112.00108],
    [33.0, -112.00108],
    [33.0, -112],
  ];
  const ringOf = (nodes: [number, number][]): { lat: number; lon: number }[] =>
    nodes.map(([lat, lon]) => ({ lat, lon }));
  const greenWay = (id: number, tags: Record<string, string>, nodes: [number, number][]) => ({
    type: 'way',
    id,
    tags,
    geometry: nodes.map(([lat, lon]) => ({ lat, lon })),
  });

  it('asks for the greens as their own set, so a second out cannot strip the ways', () => {
    const query = overpassQuery(33.4484, -112.074);
    expect(query).toContain('[leisure~"^(park|garden|playground|village_green|nature_reserve)$"]');
    expect(query).toContain('[landuse~"^(grass|meadow|village_green|recreation_ground|forest)$"]');
    expect(query).toContain(')->.green;');
    expect(query).toContain('.green out tags geom;');
  });

  it('reads a boundary as one closed ring, largest green first', () => {
    const park = greenWay(1, { leisure: 'park', name: 'Civic Park' }, parkRing);
    const verge = greenWay(2, { landuse: 'grass' }, [
      [33.002, -112],
      [33.0025, -112],
      [33.0025, -112.0005],
      [33.002, -112.0005],
      [33.002, -112],
    ]);
    const areas = parseGreenAreas({ elements: [verge, park] });
    expect(areas.map((area) => area.kind)).toEqual(['park', 'grass']);
    expect(areas[0].name).toBe('Civic Park');
    const ring = areas[0].ring;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ringAreaM2(ring)).toBeGreaterThan(9_000);
    expect(ringAreaM2(ring)).toBeLessThan(11_000);
  });

  it('drops a painted verge, a road, and a boundary with no area', () => {
    const sliver = greenWay(3, { landuse: 'grass' }, [
      [33.0, -112],
      [33.00002, -112],
      [33.00002, -112.00002],
      [33.0, -112.00002],
      [33.0, -112],
    ]);
    const road = greenWay(4, { highway: 'residential' }, parkRing);
    const line = greenWay(5, { leisure: 'park' }, [
      [33.0, -112],
      [33.001, -112],
    ]);
    expect(parseGreenAreas({ elements: [sliver, road, line] })).toEqual([]);
    expect(greenKind(undefined)).toBe(null);
    expect(greenKind({ leisure: 'park' })).toBe('park');
    expect(greenKind({ landuse: 'forest' })).toBe('forest');
  });

  it('samples a long boundary down to the points a fill needs, and keeps it closed', () => {
    const circle: [number, number][] = [];
    for (let index = 0; index < 40; index += 1) {
      const angle = (index / 40) * Math.PI * 2;
      circle.push([33.0 + Math.sin(angle) * 0.0009, -112 + Math.cos(angle) * 0.00108]);
    }
    const long: [number, number][] = [];
    for (let index = 0; index < 200; index += 1) {
      long.push(circle[index % circle.length]);
    }
    long.push(circle[0]);
    const areas = parseGreenAreas({ elements: [greenWay(6, { leisure: 'park' }, long)] });
    expect(areas).toHaveLength(1);
    expect(areas[0].ring.length).toBeLessThanOrEqual(GREEN_RING_MAX + 1);
    expect(areas[0].ring[0]).toEqual(areas[0].ring[areas[0].ring.length - 1]);
  });

  it('scatters trees inside the park and never outside it, the same ones every load', () => {
    const areas = parseGreenAreas({ elements: [greenWay(7, { leisure: 'park' }, parkRing)] });
    const trees = parkTrees(areas);
    expect(trees.length).toBeGreaterThan(4);
    expect(trees.length).toBeLessThanOrEqual(PARK_TREES_PER_PARK);
    const rings = [parkRing.map(([lat, lon]) => [lon, lat])];
    for (const tree of trees) {
      expect(positionInPolygon(tree.lon, tree.lat, rings)).toBe(true);
      expect(tree.heightM).toBeGreaterThanOrEqual(5);
      expect(tree.heightM).toBeLessThanOrEqual(10);
    }
    // A reload grows the same trees: the wobble is a hash, not Math.random.
    expect(parkTrees(areas)).toEqual(trees);
  });

  it('draws one canopy per tree, standing on the ground', () => {
    const areas = parseGreenAreas({ elements: [greenWay(8, { leisure: 'park' }, parkRing)] });
    const collection = parkTreeCollection(areas);
    expect(collection.features.length).toBe(parkTrees(areas).length);
    const first = collection.features[0];
    expect(first.properties?.['base']).toBe(0);
    expect(first.geometry.type).toBe('Polygon');
    expect((first.geometry.coordinates[0] as number[][]).length).toBe(9);
  });

  it('paints each green its own colour, so a park is not a verge', () => {
    const areas = parseGreenAreas({
      elements: [
        greenWay(9, { leisure: 'park' }, parkRing),
        greenWay(10, { landuse: 'meadow' }, [
          [33.01, -112],
          [33.0109, -112],
          [33.0109, -112.00108],
          [33.01, -112.00108],
          [33.01, -112],
        ]),
      ],
    });
    const painted = greenAreaCollection(areas);
    expect(painted.features.map((feature) => feature.properties?.['color'])).toEqual([
      '#3f7f43',
      '#6b8f4e',
    ]);
    expect(painted.features.every((feature) => feature.geometry.type === 'Polygon')).toBe(true);
  });

  it('merges a further ring by green, largest first and capped', () => {
    const small: GreenArea = {
      id: 'a',
      kind: 'grass',
      name: null,
      ring: ringOf([
        [33.0, -112],
        [33.0002, -112],
        [33.0002, -112.0002],
        [33.0, -112.0002],
        [33.0, -112],
      ]),
    };
    const big: GreenArea = { id: 'b', kind: 'park', name: 'Big', ring: ringOf(parkRing) };
    expect(mergeGreen([small], [big, small]).map((area) => area.id)).toEqual(['b', 'a']);
    expect(mergeGreen([], [big]).length).toBeLessThanOrEqual(GREEN_LIMIT);
  });
});

describe('the shelter at a bus stop', () => {
  const road = [
    { lat: 33.0, lon: -112 },
    { lat: 33.001, lon: -112 },
  ];
  // East of the road: a longitude LESS negative than -112.
  const stop: StreetFurniture = {
    id: 'n42',
    lat: 33.0005,
    lon: -111.9997,
    kind: 'bus_stop',
  };

  it('stands a canopy over the kerb and a bench behind it, turned to the road', () => {
    const shelters = busShelters([stop], road);
    expect(shelters).toHaveLength(1);
    expect(shelters[0].bearing).toBeCloseTo(0, 1);
    // The stop is EAST of a road running north, so away from the road is east.
    expect(shelters[0].away.north).toBeCloseTo(0, 2);
    expect(shelters[0].away.east).toBeCloseTo(1, 2);

    const parts = shelterCollection(shelters).features;
    const of = (name: string) =>
      parts.filter((feature) => feature.properties?.['part'] === name);
    expect(of('canopy')).toHaveLength(1);
    expect(of('bench')).toHaveLength(1);
    expect(of('back')).toHaveLength(1);
    expect(of('post')).toHaveLength(2);
    // The roof is a ROOF: it starts at head height, where a plinth would not.
    expect(of('canopy')[0].properties?.['base']).toBe(SHELTER.canopyBaseM);
    expect(of('canopy')[0].properties?.['height']).toBeCloseTo(
      SHELTER.canopyBaseM + SHELTER.canopyThicknessM,
      6,
    );
    expect(of('bench')[0].properties?.['height']).toBe(SHELTER.benchHeightM);

    const centreLon = (feature: { geometry: { coordinates: number[][][] } }) => {
      const ring = feature.geometry.coordinates[0];
      return ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
    };
    // The bench sits further from the carriageway than the canopy's centre, and
    // the canopy overhangs the pavement rather than the kerb.
    expect(centreLon(of('bench')[0])).toBeGreaterThan(centreLon(of('canopy')[0]));
    expect(centreLon(of('canopy')[0])).toBeGreaterThan(stop.lon);
  });

  it('draws a shelter at every tagged stop and none for anything else', () => {
    const bench: StreetFurniture = {
      id: 'b1',
      lat: 33.0006,
      lon: -112.0002,
      kind: 'bench',
    };
    const second: StreetFurniture = {
      id: 'n43',
      lat: 33.0002,
      lon: -112.0001,
      kind: 'bus_stop',
    };
    expect(busShelters([stop, bench, second], road)).toHaveLength(2);
    expect(busShelters([bench], road)).toEqual([]);
    expect(shelterSummary(busShelters([stop], road))).toBe('1 bus shelter');
    expect(shelterSummary([])).toBe(null);
  });

  it('still stands a shelter where the road is unknown', () => {
    const shelters = busShelters([stop], []);
    expect(shelters).toHaveLength(1);
    expect(shelters[0].bearing).toBe(0);
    expect(shelterCollection(shelters).features).toHaveLength(5);
  });
});

describe('the free-for-all arena props', () => {
  const route = [
    { lat: 33.4484, lon: -112.074 },
    { lat: 33.4524, lon: -112.074 },
  ];

  it('lines both kerbs of the room route and never a lane', () => {
    const props = arenaSceneryCollection(route).features;
    expect(props.length).toBeGreaterThan(2);
    expect(props.length % 2).toBe(0);
    expect(props.length).toBeLessThanOrEqual(ARENA.maxProps);
    const sides = new Set<number>();
    for (const feature of props) {
      const ring = feature.geometry.coordinates[0];
      const lon = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
      const lat = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
      const off = Math.abs(lon - route[0].lon) * 111_320 * Math.cos((lat * Math.PI) / 180);
      // A prop's centre sits on its own kerb, clear of a carriageway.
      expect(off).toBeCloseTo(ARENA.offsetM, 0);
      expect(off).toBeGreaterThan(ARENA.offsetM - 1);
      sides.add(Math.sign(lon - route[0].lon));
      // Every kind stands up: a prop flat on the road is a hole in the scenery.
      expect(Number(feature.properties?.['height'])).toBeGreaterThan(0);
      expect(feature.properties?.['color']).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(sides).toEqual(new Set([-1, 1]));
  });

  it('draws the same props for the same route, and none without one', () => {
    const ids = () => arenaSceneryCollection(route).features.map((f) => f.properties?.['id']);
    expect(ids()).toEqual(ids());
    expect(arenaSceneryCollection([]).features).toEqual([]);
    expect(arenaSceneryCollection([route[0]]).features).toEqual([]);
    // A prop is a closed polygon, because it is an extrusion footprint.
    const ring = arenaSceneryCollection(route).features[0].geometry.coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring).toHaveLength(5);
  });

  it('caps a route that would otherwise plant a prop every few metres forever', () => {
    const long = [
      { lat: 33, lon: -112 },
      { lat: 34, lon: -112 },
    ];
    expect(arenaSceneryCollection(long).features).toHaveLength(ARENA.maxProps);
  });

  it('lays a knocked prop down, and never lays a floodlight down', () => {
    const standing = arenaSceneryCollection(route).features;
    const bale = standing.find((feature) => feature.properties?.['kind'] === 'bale');
    const pylon = standing.find((feature) => feature.properties?.['kind'] === 'pylon');
    expect(bale).toBeTruthy();
    expect(pylon).toBeTruthy();
    const baleId = String(bale?.properties?.['id']);
    const pylonId = String(pylon?.properties?.['id']);
    const fallen = arenaSceneryCollection(route, new Set([baleId, pylonId])).features;
    const dropped = fallen.find((feature) => feature.properties?.['id'] === baleId);
    const pinned = fallen.find((feature) => feature.properties?.['id'] === pylonId);
    // Flattened and spread: an extrusion cannot tilt, so a fallen bale is what
    // one looks like from above, still on its own piece of kerb.
    expect(dropped?.properties?.['fallen']).toBe(1);
    expect(Number(dropped?.properties?.['height'])).toBeCloseTo(
      1.25 * ARENA.fallenHeight,
      5,
    );
    expect(pinned?.properties?.['fallen']).toBe(0);
    expect(Number(pinned?.properties?.['height'])).toBe(9);
    const spread = (feature: typeof bale): number => {
      const ring = feature!.geometry.coordinates[0];
      const lon = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
      const lat = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
      const scale = 111_320 * Math.cos((lat * Math.PI) / 180);
      return Math.max(
        ...ring.map((point) =>
          Math.hypot((point[0] - lon) * scale, (point[1] - lat) * 111_320),
        ),
      );
    };
    expect(spread(dropped)).toBeGreaterThan(spread(bale));
  });
});

describe('whether a paintball knocked a prop over', () => {
  const prop = { lat: 33.45, lon: -112.074 };
  const latM = 1 / 111_320;
  const lonM = 1 / (111_320 * Math.cos((prop.lat * Math.PI) / 180));

  it('counts a path that passes within reach, and one that stops on it', () => {
    // A ball crossing a metre beside the prop, five metres either side.
    expect(
      ballPassesProp(
        { lat: prop.lat + latM, lon: prop.lon - 5 * lonM },
        { lat: prop.lat + latM, lon: prop.lon + 5 * lonM },
        prop,
      ),
    ).toBe(true);
    // The same shot four metres away misses.
    expect(
      ballPassesProp(
        { lat: prop.lat + 4 * latM, lon: prop.lon - 5 * lonM },
        { lat: prop.lat + 4 * latM, lon: prop.lon + 5 * lonM },
        prop,
      ),
    ).toBe(false);
    // A ball that STOPS on the prop (a landing is a segment of zero length).
    expect(ballPassesProp(prop, prop, prop)).toBe(true);
    // …and one that stops two metres short of it, inside the landing radius.
    const short = { lat: prop.lat + 2 * latM, lon: prop.lon };
    expect(ballPassesProp(short, short, prop, ARENA.paintDropM)).toBe(true);
    expect(ballPassesProp(short, short, prop, ARENA.paintKnockM)).toBe(false);
  });

  it('never calls a ball that went the other way a hit', () => {
    // Ten metres past the prop, moving further away: the nearest point of that
    // segment is its own start, which is nowhere near the prop.
    const near = { lat: prop.lat + 10 * latM, lon: prop.lon };
    const far = { lat: prop.lat + 20 * latM, lon: prop.lon };
    expect(ballPassesProp(near, far, prop)).toBe(false);
    expect(ballPassesProp(far, near, prop)).toBe(false);
  });

  it('refuses a radius it cannot price, and a point it cannot place', () => {
    expect(ballPassesProp(prop, prop, prop, -1)).toBe(false);
    expect(ballPassesProp(prop, prop, prop, Number.NaN)).toBe(false);
    expect(
      ballPassesProp({ lat: Number.NaN, lon: prop.lon }, prop, prop),
    ).toBe(false);
  });
});

describe('a street tree stands up, and a shopfront says its name', () => {
  const tree: StreetFurniture = { id: 'tree-42', lat: 33.4484, lon: -112.074, kind: 'tree' };
  const lamp: StreetFurniture = { id: 'lamp-1', lat: 33.4485, lon: -112.0741, kind: 'street_lamp' };

  it('makes one closed canopy per tagged tree and nothing for a lamp', () => {
    const collection = treeCanopyCollection([tree, lamp]);
    expect(collection.features).toHaveLength(1);
    const feature = collection.features[0];
    expect(feature.geometry.type).toBe('Polygon');
    const ring = feature.geometry.coordinates[0];
    // Eight corners plus the closing point, and the ring really closes.
    expect(ring).toHaveLength(9);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    // The canopy starts above the pavement and stands between 5.5 and 8.5 m.
    const height = Number(feature.properties?.['height']);
    expect(height).toBeGreaterThanOrEqual(5.5);
    expect(height).toBeLessThanOrEqual(8.5);
    expect(Number(feature.properties?.['base'])).toBe(TREE_TRUNK_M);
  });

  it('sizes a tree by its own id, so it is the same tree on every reload', () => {
    expect(treeCanopyHeight('tree-42')).toBe(treeCanopyHeight('tree-42'));
    expect(treeCanopyHeight('tree-42')).not.toBe(treeCanopyHeight('tree-43'));
    const small = treeCanopyHeight('a');
    const big = treeCanopyHeight('b');
    expect(Math.min(small, big)).toBeGreaterThanOrEqual(5.5);
    expect(Math.max(small, big)).toBeLessThanOrEqual(8.5);
  });

  it('keeps a canopy round at any latitude, and around its own node', () => {
    const ring = treeCanopyCollection([tree]).features[0].geometry.coordinates[0];
    const lats = ring.map(([lon, lat]) => lat).filter((lat) => lat !== tree.lat);
    const lons = ring.map(([lon, lat]) => lon).filter((lon) => lon !== tree.lon);
    const spanLat = Math.max(...lats) - Math.min(...lats);
    const spanLon = Math.max(...lons) - Math.min(...lons);
    // Degrees of longitude are shorter at 33°N, so the raw span is wider than
    // the latitude span by about 1/cos(lat) — and in METRES they are equal.
    expect(spanLat * 111_320).toBeCloseTo(spanLon * 111_320 * Math.cos((tree.lat * Math.PI) / 180), 3);
    expect(ring.reduce((sum, [, lat]) => sum + lat, 0) / ring.length).toBeCloseTo(tree.lat, 6);
  });

  it('cycles a signal head green, amber then red, and staggers it by junction', () => {
    expect(SIGNAL_CYCLE_MS).toBe(16000);
    expect(signalLamp(0)).toBe('green');
    expect(signalLamp(6999)).toBe('green');
    expect(signalLamp(7000)).toBe('amber');
    expect(signalLamp(8999)).toBe('amber');
    expect(signalLamp(9000)).toBe('red');
    expect(signalLamp(15999)).toBe('red');
    expect(signalLamp(16000)).toBe('green');
    expect(signalLamp(-1000)).toBe('red');
    const offset = signalOffsetMs('junction-1');
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(SIGNAL_CYCLE_MS);
    expect(signalOffsetMs('junction-1')).toBe(offset);
  });

  it('stands up a trunk under each tree and a box and shrubs for each planter', () => {
    const planter: StreetFurniture = { id: 'planter-7', lat: 33.4486, lon: -112.0742, kind: 'planter' };
    const collection = streetGreenCollection([tree, lamp, planter]);
    expect(collection.features).toHaveLength(4);
    expect(collection.features.map((feature) => feature.properties?.['kind'])).toEqual([
      'tree',
      'trunk',
      'planter',
      'planter',
    ]);
    const trunk = collection.features[1];
    expect(Number(trunk.properties?.['base'])).toBe(0);
    expect(Number(trunk.properties?.['height'])).toBeCloseTo(2.2, 6);
    const shrub = collection.features[3];
    expect(Number(shrub.properties?.['height'])).toBeGreaterThan(
      Number(collection.features[2].properties?.['height']),
    );
  });

  it('draws a sign plate with a body, an edge and transparent corners', () => {
    const plate = shopSignImage();
    expect(plate.width).toBe(128);
    expect(plate.height).toBe(40);
    const pixel = (x: number, y: number) => {
      const offset = (y * plate.width + x) * 4;
      return [...plate.data.slice(offset, offset + 4)];
    };
    // A corner is clear, the border is lit and the middle is the board.
    expect(pixel(0, 0)[3]).toBe(0);
    expect(pixel(64, 0)[3]).toBe(235);
    const middle = pixel(64, 20);
    expect(middle[3]).toBe(216);
    // Night is a different board, not the same one relabelled.
    expect(shopSignImage(true).data).not.toEqual(plate.data);
  });
});

describe('the carriageway, and the pavement beside it', () => {
  const route = [
    { lat: 33.4484, lon: -112.074 },
    { lat: 33.4524, lon: -112.074 },
  ];

  it('paints a freeway concrete and a city street asphalt', () => {
    expect(roadKindOf('motorway')).toBe('concrete');
    expect(roadKindOf('trunk_link')).toBe('concrete');
    expect(roadKindOf('primary')).toBe('asphalt');
    expect(roadKindOf('residential')).toBe('asphalt');
    expect(roadKindOf('rail')).toBe('rail');
    // A way the rule does not name is a street, because that is what most are.
    expect(roadKindOf(undefined)).toBe('asphalt');
    expect(roadKindOf(7)).toBe('asphalt');
    const expression = roadSurfaceColorExpression() as unknown as unknown[];
    // The fallback is the last entry, so one mixed layer still gets it right.
    expect(expression[expression.length - 1]).toBe(ROAD_SURFACE.asphalt.color);
    expect(expression).toContain(ROAD_SURFACE.concrete.color);
    expect(expression).toContain(ROAD_SURFACE.rail.color);
    // A casing is the same road's edge: darker, never a second colour family.
    const casing = roadSurfaceColorExpression(true) as unknown as unknown[];
    expect(casing[casing.length - 1]).toBe(ROAD_SURFACE.asphalt.casing);
    expect(casing).toContain(ROAD_SURFACE.concrete.casing);
    expect(casing).not.toContain(ROAD_SURFACE.concrete.color);
  });

  it('gives each surface an opaque grain of its own colour, the same tile every load', () => {
    for (const kind of ['asphalt', 'concrete'] as const) {
      const tile = roadGrainImage(kind);
      expect(tile.width).toBe(128);
      expect(tile.height).toBe(128);
      expect(tile.data).toHaveLength(128 * 128 * 4);
      expect(tile.data.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
      // A range of tones, not a flat plate wearing the word "texture".
      expect(new Set(tile.data.filter((_, index) => index % 4 === 0)).size).toBeGreaterThan(1);
      expect(roadGrainImage(kind).data).toEqual(tile.data);
    }
    expect(roadGrainImage('asphalt').data).not.toEqual(roadGrainImage('concrete').data);
  });

  it('keeps road grain registered through lighting changes and marks both lanes', () => {
    const day = roadGrainImage('asphalt');
    const night = roadGrainImage('asphalt', 'night');
    expect(night.data[0]).toBeCloseTo(day.data[0] * 0.42, -1);
    expect(night.data[2]).toBeGreaterThan(night.data[0]);
    const wear = roadWearCollection([{ lat: 0, lon: 0 }, { lat: 0.001, lon: 0 }]);
    expect(wear.features.length).toBe(8);
    for (const feature of wear.features) {
      const ring = feature.geometry.coordinates[0];
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      expect(ring.every(([lon]) => Math.abs(lon * 111320) <= 4.61)).toBe(true);
    }
  });

  it('lays a raised strip down both sides of the road and never in it', () => {
    const strips = sidewalkCollection(route).features;
    expect(strips).toHaveLength(2);
    for (const feature of strips) {
      const ring = feature.geometry.coordinates[0];
      expect(ring).toHaveLength(5);
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      // A kerb is raised a little, not a wall: 0.1-0.3 m reads as a pavement.
      const height = Number(feature.properties?.['height']);
      expect(height).toBeGreaterThanOrEqual(0.1);
      expect(height).toBeLessThanOrEqual(0.3);
      expect(feature.properties?.['base']).toBe(0);
    }
    // One strip each side, and every strip clear of the carriageway.
    expect(new Set(strips.map((feature) => feature.properties?.['side']))).toEqual(
      new Set(['left', 'right']),
    );
    for (const feature of strips) {
      const lons = feature.geometry.coordinates[0].map(([lon]) => lon);
      const off =
        ((Math.max(...lons) + Math.min(...lons)) / 2 - route[0].lon) *
        111_320 *
        Math.cos((route[0].lat * Math.PI) / 180);
      expect(Math.abs(off)).toBeCloseTo(SIDEWALK.innerM + SIDEWALK.widthM / 2, 1);
    }
  });

  it('draws no pavement without a road to lay it beside', () => {
    expect(sidewalkCollection([]).features).toEqual([]);
    expect(sidewalkCollection([route[0]]).features).toEqual([]);
    // Two pictures of the same place are not a kerb either.
    expect(sidewalkCollection([route[0], route[0]]).features).toEqual([]);
  });

  it('lays a flat band the width the pavements leave, on the road’s own surface', () => {
    const bands = carriagewayCollection(route).features;
    expect(bands).toHaveLength(1);
    for (const band of bands) {
      const ring = band.geometry.coordinates[0];
      expect(ring).toHaveLength(5);
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      const lons = ring.map(([lon]) => lon);
      const metres =
        (Math.max(...lons) - Math.min(...lons)) *
        111_320 *
        Math.cos((route[0].lat * Math.PI) / 180);
      // Twice the kerb line: the band is exactly what the strips leave between them.
      expect(metres).toBeCloseTo(SIDEWALK.innerM * 2, 1);
      expect(band.properties?.['color']).toBe(ROAD_SURFACE.asphalt.color);
    }
  });

  it('takes that surface from the way, so a freeway is concrete', () => {
    const [band] = carriagewayCollection(route, roadKindOf('motorway')).features;
    expect(band.properties?.['color']).toBe(ROAD_SURFACE.concrete.color);
    expect(band.properties?.['kind']).toBe('concrete');
  });

  it('draws no carriageway without a road to lay', () => {
    expect(carriagewayCollection([]).features).toEqual([]);
    expect(carriagewayCollection([route[0]]).features).toEqual([]);
    expect(carriagewayCollection([route[0], route[0]]).features).toEqual([]);
  });
});

describe('ground textures', () => {
  /** The mean absolute difference between two columns, over RGB. */
  const columnGap = (image: { width: number; height: number; data: Uint8ClampedArray }, a: number, b: number): number => {
    let total = 0;
    for (let y = 0; y < image.height; y += 1) {
      const at = (y * image.width + a) * 4;
      const to = (y * image.width + b) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        total += Math.abs((image.data[at + channel] ?? 0) - (image.data[to + channel] ?? 0));
      }
    }
    return total / (image.height * 3);
  };
  const seamGap = (image: { width: number; height: number; data: Uint8ClampedArray }): number =>
    columnGap(image, image.width - 1, 0);
  const worstInteriorGap = (image: { width: number; height: number; data: Uint8ClampedArray }): number => {
    let worst = 0;
    for (let x = 0; x < image.width - 1; x += 1) {
      worst = Math.max(worst, columnGap(image, x, x + 1));
    }
    return worst;
  };
  const averageTone = (image: { data: Uint8ClampedArray }): number => {
    let total = 0;
    for (let at = 0; at < image.data.length; at += 4) {
      total += (image.data[at] ?? 0) + (image.data[at + 1] ?? 0) + (image.data[at + 2] ?? 0);
    }
    return total / (image.data.length / 4);
  };

  it('textures a meadow with blades rather than one flat green', () => {
    const meadow = grassFieldImage();
    expect(meadow.width).toBe(64);
    expect(meadow.height).toBe(64);
    expect(meadow.data.length).toBe(64 * 64 * 4);
    let opaque = 0;
    let red = 0;
    let green = 0;
    let blue = 0;
    const tones = new Set<number>();
    for (let at = 0; at < meadow.data.length; at += 4) {
      if (meadow.data[at + 3] === 255) {
        opaque += 1;
      }
      const r = meadow.data[at] ?? 0;
      const g = meadow.data[at + 1] ?? 0;
      const b = meadow.data[at + 2] ?? 0;
      red += r;
      green += g;
      blue += b;
      tones.add((r << 16) | (g << 8) | b);
    }
    // Opaque, because this tile REPLACES a park's colour rather than washing it.
    expect(opaque).toBe(64 * 64);
    // Green dominates, and there is real tonal range: a meadow is not a fill.
    expect(green).toBeGreaterThan(red);
    expect(green).toBeGreaterThan(blue);
    expect(tones.size).toBeGreaterThan(40);
    // The same street has the same meadow on every reload.
    expect(grassFieldImage().data).toEqual(meadow.data);
    expect(grassFieldImage(true).data).not.toEqual(meadow.data);
  });

  it('draws grass blades that let the green under them show through', () => {
    const tufts = grassTuftImage();
    expect(tufts.width).toBe(32);
    expect(tufts.height).toBe(32);
    let clear = 0;
    let inked = 0;
    for (let at = 0; at < tufts.data.length; at += 4) {
      const alpha = tufts.data[at + 3] ?? 0;
      if (alpha === 0) {
        clear += 1;
      } else if (alpha > 100) {
        inked += 1;
      }
    }
    // A pattern REPLACES a fill's colour, so most of the tile must be clear or
    // an Overpass park would lose the tint that says what kind of green it is.
    expect(clear).toBeGreaterThan(tufts.width * tufts.height * 0.5);
    expect(inked).toBeGreaterThan(60);
    expect(grassTuftImage().data).toEqual(tufts.data);
  });

  it('rips water in eight phases, each of them water', () => {
    expect(GROUND_TEXTURE.water.length).toBe(8);
    // A fraction of a wavelength per frame: slow enough to read as a ripple,
    // fast enough that the whole field still cycles in about three seconds.
    expect(WATER_PATTERN_MS).toBeGreaterThanOrEqual(300);
    expect(WATER_PATTERN_MS).toBeLessThanOrEqual(500);
    const phases = GROUND_TEXTURE.water.map((_, index) => waterPatternImage(index));
    const tiles = new Set<string>();
    for (const phase of phases) {
      expect(phase.width).toBe(64);
      expect(phase.height).toBe(64);
      let red = 0;
      let green = 0;
      let blue = 0;
      let opaque = 0;
      for (let at = 0; at < phase.data.length; at += 4) {
        red += phase.data[at] ?? 0;
        green += phase.data[at + 1] ?? 0;
        blue += phase.data[at + 2] ?? 0;
        if (phase.data[at + 3] === 255) {
          opaque += 1;
        }
      }
      // Water is blue, and it covers the water it is painted on.
      expect(blue).toBeGreaterThan(green);
      expect(blue).toBeGreaterThan(red);
      expect(opaque).toBe(64 * 64);
      tiles.add(Array.from(phase.data).join(','));
    }
    // A cycle of one image would not move.
    expect(tiles.size).toBe(8);
    // Night water is darker than daylight water, so the hour still reads.
    expect(averageTone(waterPatternImage(0, true))).toBeLessThan(
      averageTone(waterPatternImage(0)),
    );
  });

  it('paints a beach in sand, and scrubland as dry ground rather than a lawn', () => {
    const sand = sandFieldImage();
    const scrub = scrubFieldImage();
    expect(sand.width).toBe(64);
    expect(scrub.width).toBe(64);
    // Both are opaque: each REPLACES the basemap's flat cream or green.
    for (const image of [sand, scrub]) {
      for (let at = 3; at < image.data.length; at += 4) {
        expect(image.data[at]).toBe(255);
      }
    }
    const tones = (image: { data: Uint8ClampedArray }): number => {
      const seen = new Set<number>();
      for (let at = 0; at < image.data.length; at += 4) {
        seen.add(((image.data[at] ?? 0) << 16) | ((image.data[at + 1] ?? 0) << 8) | (image.data[at + 2] ?? 0));
      }
      return seen.size;
    };
    const channel = (image: { data: Uint8ClampedArray }, offset: number): number => {
      let total = 0;
      for (let at = offset; at < image.data.length; at += 4) {
        total += image.data[at] ?? 0;
      }
      return total;
    };
    // Sand is warm — red at least green, green well above blue — and beach-bright.
    expect(channel(sand, 0)).toBeGreaterThan(channel(sand, 1));
    expect(channel(sand, 1)).toBeGreaterThan(channel(sand, 2) * 1.15);
    expect(averageTone(sand)).toBeGreaterThan(500);
    // Scrub is ground, not a lawn: drier, darker, and still varied.
    expect(channel(scrub, 1)).toBeGreaterThan(channel(scrub, 2) * 1.2);
    expect(averageTone(scrub)).toBeLessThan(averageTone(sand) * 0.75);
    expect(tones(sand)).toBeGreaterThan(40);
    expect(tones(scrub)).toBeGreaterThan(40);
    // Deterministic on every reload, and the hour still applies.
    expect(sandFieldImage().data).toEqual(sand.data);
    expect(scrubFieldImage().data).toEqual(scrub.data);
    expect(averageTone(sandFieldImage(true))).toBeLessThan(averageTone(sand));
    expect(averageTone(scrubFieldImage(true))).toBeLessThan(averageTone(scrub));
  });

  it("moves the water's glitter with the sun, and a low sun glares brighter", () => {
    const glare = (image: { data: Uint8ClampedArray }): { peak: number; lit: number } => {
      let peak = 0;
      let lit = 0;
      for (let at = 0; at < image.data.length; at += 4) {
        const tone =
          (image.data[at] ?? 0) + (image.data[at + 1] ?? 0) + (image.data[at + 2] ?? 0);
        peak = Math.max(peak, tone);
        if (tone > 480) {
          lit += 1;
        }
      }
      return { peak, lit };
    };
    const white = '#ffffff';
    const high = waterPatternImage(0, false, { azimuthDeg: 210, altitudeDeg: 60, color: white });
    const highOtherWay = waterPatternImage(0, false, {
      azimuthDeg: 30,
      altitudeDeg: 60,
      color: white,
    });
    const low = waterPatternImage(0, false, { azimuthDeg: 210, altitudeDeg: 12, color: white });
    // Turning the sun moves the sparkle: it is a specular of the angle, not noise.
    expect(highOtherWay.data).not.toEqual(high.data);
    // FRESNEL: water reflects more the lower the light is, so a setting sun
    // glares across more of the surface than a high one (measured 119 vs 68
    // pixels, peak 667 against 599).
    expect(glare(low).lit).toBeGreaterThan(glare(high).lit);
    expect(glare(low).peak).toBeGreaterThan(glare(high).peak);
    // Night water is dark water: the same sun on the night palette peaks lower.
    expect(glare(waterPatternImage(0, true, { azimuthDeg: 210, altitudeDeg: 60, color: white })).peak).toBeLessThan(
      glare(high).peak * 0.7,
    );
    // Daylight is the default, so a caller with no hour still gets lit water.
    expect(waterPatternImage(0, false).data).toEqual(
      waterPatternImage(0, false, DEFAULT_SUN).data,
    );
  });

  it("takes the glare's colour from the light, so a sunset glitters gold", () => {
    const warmest = (image: { data: Uint8ClampedArray }): number => {
      let warmth = -255;
      let peak = 0;
      for (let at = 0; at < image.data.length; at += 4) {
        const tone = (image.data[at] ?? 0) + (image.data[at + 1] ?? 0) + (image.data[at + 2] ?? 0);
        if (tone > peak) {
          peak = tone;
          warmth = (image.data[at] ?? 0) - (image.data[at + 2] ?? 0);
        }
      }
      return warmth;
    };
    const white = waterPatternImage(0, false, { azimuthDeg: 210, altitudeDeg: 60, color: '#ffffff' });
    const gold = waterPatternImage(0, false, { azimuthDeg: 210, altitudeDeg: 60, color: '#ffb27a' });
    // The brightest point of a white glare is cool; a sunset's is warm.
    expect(warmest(white)).toBeLessThan(0);
    expect(warmest(gold)).toBeGreaterThan(30);
    // And the hour really does hand the water its own light colour.
    expect(sunFromLook(timeOfDayLook('dusk')).color).toBe('#ffb27a');
  });

  it("takes the water's sun from the hour's own light", () => {
    // The light is MapLibre's `[radial, azimuth, polar]`, so altitude = 90 - polar.
    expect(sunFromLook(timeOfDayLook('day'))).toEqual({
      azimuthDeg: 210,
      altitudeDeg: 60,
      color: '#ffffff',
    });
    expect(sunFromLook(timeOfDayLook('dusk'))).toEqual({
      azimuthDeg: 268,
      altitudeDeg: 12,
      color: '#ffb27a',
    });
    // The moon is brighter than it was: at 0.3 intensity the walls were black
    // and only the lit windows survived, so the water's glitter is the new
    // light's colour too.
    expect(sunFromLook(timeOfDayLook('night'))).toEqual({
      azimuthDeg: 320,
      altitudeDeg: 32,
      color: '#c3d3ee',
    });
    // A look with no position keeps the day's sun rather than a zeroed angle.
    expect(sunFromLook({ ...timeOfDayLook('day'), light: { anchor: 'viewport' } })).toEqual(
      DEFAULT_SUN,
    );
    // And the ground tiles the hour's sun is drawn with are not the day's.
    expect(waterPatternImage(0, false, sunFromLook(timeOfDayLook('dusk'))).data).not.toEqual(
      waterPatternImage(0, false, sunFromLook(timeOfDayLook('day'))).data,
    );
  });

  it('paints the block under the car as ground rather than the style’s cream', () => {
    // `liberty`'s `background` is #f8f4f0 — a blank page at the chase camera.
    for (const hour of ['day', 'dusk', 'night'] as const) {
      expect(groundBaseColor(hour)).toMatch(/^#[0-9a-f]{6}$/i);
    }
    const luma = (hex: string): number => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      return ((rgb >> 16) & 255) + ((rgb >> 8) & 255) + (rgb & 255);
    };
    // Night is darker than dusk, and dusk darker than noon.
    expect(luma(groundBaseColor('night'))).toBeLessThan(luma(groundBaseColor('dusk')));
    expect(luma(groundBaseColor('dusk'))).toBeLessThan(luma(groundBaseColor('day')));
  });

  it('tones the ground for dusk rather than drawing the noon meadow after dark', () => {
    // Only DUSK is tinted. Night's palette is already in the builders, and a
    // second darkening would be a scene nobody measured; daylight has nothing
    // to change. Identity also returns the tile it was handed, so `addImage`
    // still receives exactly what the builder produced on those two hours.
    expect(groundLight('day')).toEqual(DEFAULT_GROUND_LIGHT);
    expect(groundLight('night')).toEqual(DEFAULT_GROUND_LIGHT);
    const dusk = groundLight('dusk');
    expect(dusk.red).toBeGreaterThan(dusk.green);
    expect(dusk.green).toBeGreaterThan(dusk.blue);
    expect(dusk.red).toBeLessThanOrEqual(1);
    const meadow = grassFieldImage();
    expect(tintGroundImage(meadow, DEFAULT_GROUND_LIGHT)).toBe(meadow);

    const channelMean = (image: { data: Uint8ClampedArray }, offset: number): number => {
      let total = 0;
      for (let at = offset; at < image.data.length; at += 4) {
        total += image.data[at] ?? 0;
      }
      return total / (image.data.length / 4);
    };
    const warmth = (image: { data: Uint8ClampedArray }): number =>
      channelMean(image, 0) - channelMean(image, 2);
    const brighter = (from: { data: Uint8ClampedArray }, to: { data: Uint8ClampedArray }): number => {
      let count = 0;
      for (let at = 0; at < from.data.length; at += 4) {
        for (let channel = 0; channel < 3; channel += 1) {
          if ((to.data[at + channel] ?? 0) > (from.data[at + channel] ?? 0)) {
            count += 1;
          }
        }
      }
      return count;
    };

    // Every ground the page paints, including the blades and all eight water
    // phases — a dusk scene where the meadow moved and the water did not would
    // read as daylight with a gold glare on it.
    const surfaces: Array<{ name: string; image: { data: Uint8ClampedArray; width: number; height: number } }> = [
      { name: 'meadow', image: meadow },
      { name: 'blades', image: grassTuftImage() },
      { name: 'sand', image: sandFieldImage() },
      { name: 'scrub', image: scrubFieldImage() },
      ...GROUND_TEXTURE.water.map((id, index) => ({ name: id, image: waterPatternImage(index) })),
    ];
    for (const surface of surfaces) {
      const toned = tintGroundImage(surface.image, dusk);
      expect(toned.width, surface.name).toBe(surface.image.width);
      expect(toned.height, surface.name).toBe(surface.image.height);
      expect(averageTone(toned), surface.name).toBeLessThan(averageTone(surface.image) * 0.9);
      // Warm: the red survives the hour and the blue does not.
      expect(warmth(toned), surface.name).toBeGreaterThan(warmth(surface.image));
      // A tone only ever takes light away — a channel that gained would be a
      // tint brighter than the daylight tile it claims to tone down.
      expect(brighter(surface.image, toned), surface.name).toBe(0);
    }

    // The blades are TRANSPARENT and stay so: they are laid over the greens the
    // page paints itself, and a tint that filled the clear pixels would turn
    // every garden into a meadow.
    const tufts = grassTuftImage();
    const tonedTufts = tintGroundImage(tufts, dusk);
    let clear = 0;
    for (let at = 3; at < tufts.data.length; at += 4) {
      expect(tonedTufts.data[at]).toBe(tufts.data[at]);
      if ((tufts.data[at] ?? 0) === 0) {
        clear += 1;
      }
    }
    expect(clear).toBeGreaterThan(tufts.width * tufts.height * 0.5);
    // Every water phase really moved, so a cycle at dusk is still a cycle.
    for (let index = 0; index < GROUND_TEXTURE.water.length; index += 1) {
      const water = waterPatternImage(index);
      expect(tintGroundImage(water, dusk).data).not.toEqual(water.data);
    }
  });

  it('tiles the meadow, the beach, the scrub and every water phase without a seam', () => {
    for (const image of [grassFieldImage(), sandFieldImage(), scrubFieldImage()]) {
      expect(seamGap(image)).toBeLessThanOrEqual(worstInteriorGap(image) + 0.5);
    }
    for (let index = 0; index < GROUND_TEXTURE.water.length; index += 1) {
      const water = waterPatternImage(index);
      expect(seamGap(water)).toBeLessThanOrEqual(worstInteriorGap(water) + 0.5);
    }
  });

  it('breathes the shoreline foam and fades the wash against it', () => {
    for (let phase = 0; phase < GROUND_TEXTURE.water.length; phase += 1) {
      const foam = shoreFoamOpacity(phase);
      const wash = shoreWashOpacity(phase);
      expect(foam).toBeGreaterThan(0);
      expect(foam).toBeLessThanOrEqual(1);
      expect(wash).toBeGreaterThan(0);
      expect(wash).toBeLessThanOrEqual(1);
      // Night is quieter as well as darker, so a bright rim cannot read as a
      // lit kerb on a night canal.
      expect(shoreFoamOpacity(phase, true)).toBeLessThan(foam);
      expect(shoreWashOpacity(phase, true)).toBeLessThan(wash);
    }
    // One breath per eight-phase cycle, and the wash is the counter-beat: the
    // foam peaks a quarter of a turn in, where the wash is thinnest.
    const peak = 2;
    const trough = 6;
    expect(shoreFoamOpacity(peak)).toBeGreaterThan(shoreFoamOpacity(trough));
    expect(shoreWashOpacity(peak)).toBeLessThan(shoreWashOpacity(trough));
    // The widened bank still fades: the peak is the brighter end of the cycle.
    expect(shoreFoamOpacity(peak) - shoreFoamOpacity(trough)).toBeGreaterThan(0.15);
    // A phase outside the cycle wraps rather than dying.
    expect(shoreFoamOpacity(8)).toBeCloseTo(shoreFoamOpacity(0), 12);
    expect(shoreFoamOpacity(-1)).toBeCloseTo(shoreFoamOpacity(7), 12);
    expect(shoreWashOpacity(9)).toBeCloseTo(shoreWashOpacity(1), 12);
  });

  it('builds the shoreline as a wash and a foam line on the water rings', () => {
    const day = shoreLineLayers(false, 2);
    const night = shoreLineLayers(true, 2);
    // A `LayerSpecification` is a union that includes a background layer, so a
    // test that reads the line-only fields narrows once instead of per field.
    const fields = (layer: (typeof day)[number]): Record<string, unknown> =>
      layer as unknown as Record<string, unknown>;
    const paintOf = (layer: (typeof day)[number]): Record<string, unknown> =>
      (fields(layer)['paint'] as Record<string, unknown> | undefined) ?? {};
    expect(day).toHaveLength(3);
    expect(day.map((layer) => layer.id)).toEqual([
      SHORE.washLayer,
      SHORE.breakerLayer,
      SHORE.foamLayer,
    ]);
    for (const layer of day) {
      expect(fields(layer)['type']).toBe('line');
      expect(fields(layer)['source']).toBe(SHORE.source);
      expect(fields(layer)['source-layer']).toBe(SHORE.sourceLayer);
      expect(fields(layer)['minzoom']).toBe(13);
    }
    const [wash, breaker, foam] = day;
    // Three widths and three blurs, ordered bank-to-edge: the wash is the
    // widest and softest, the foam the narrowest and hardest, and the breaker
    // sits between them. Distinct strings, so a widening of one cannot be
    // mistaken for another.
    expect(paintOf(foam)['line-width']).not.toEqual(paintOf(wash)['line-width']);
    expect(paintOf(breaker)['line-width']).not.toEqual(paintOf(wash)['line-width']);
    expect(paintOf(breaker)['line-width']).not.toEqual(paintOf(foam)['line-width']);
    expect(Number(paintOf(foam)['line-blur'])).toBeLessThan(
      Number(paintOf(breaker)['line-blur']),
    );
    expect(Number(paintOf(breaker)['line-blur'])).toBeLessThan(
      Number(paintOf(wash)['line-blur']),
    );
    // The phase is the paint, so the bank shown is the ripple being shown.
    expect(Number(paintOf(foam)['line-opacity'])).toBeCloseTo(shoreFoamOpacity(2), 12);
    expect(Number(paintOf(breaker)['line-opacity'])).toBeCloseTo(
      shoreBreakerOpacity(2),
      12,
    );
    expect(Number(paintOf(wash)['line-opacity'])).toBeCloseTo(shoreWashOpacity(2), 12);
    // The hour is the palette.
    expect(paintOf(day[0])['line-color']).toBe(SHORE.washDay);
    expect(paintOf(day[1])['line-color']).toBe(SHORE.breakerDay);
    expect(paintOf(day[2])['line-color']).toBe(SHORE.foamDay);
    expect(paintOf(night[0])['line-color']).toBe(SHORE.washNight);
    expect(paintOf(night[1])['line-color']).toBe(SHORE.breakerNight);
    expect(paintOf(night[2])['line-color']).toBe(SHORE.foamNight);
    // The foam is widened to read across a lake, not a hairline at 100 m.
    const foamWidth = paintOf(foam)['line-width'] as unknown[];
    expect(foamWidth).toContain(2);
    // The breaker's own width is the phase's, not a fixed stop.
    expect(paintOf(breaker)['line-width']).toEqual(shoreBreakerWidth(2));
    expect(paintOf(breaker)['line-width']).not.toEqual(shoreBreakerWidth(0));
    expect(shoreLineLayers(false, 2)).toEqual(day);
  });

  it('raises the breaker band only at the top of the breath', () => {
    // Flat for most of the cycle: a breaking wave is an event, not a rim.
    for (const phase of [0, 4, 5, 6]) {
      expect(shoreBreakerOpacity(phase)).toBe(0);
    }
    const peak = shoreBreakerOpacity(2);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(0.18);
    // The shoulders are shoulders, not second peaks.
    expect(shoreBreakerOpacity(1)).toBeGreaterThan(0);
    expect(shoreBreakerOpacity(1)).toBeLessThan(peak);
    expect(shoreBreakerOpacity(3)).toBeGreaterThan(0);
    expect(shoreBreakerOpacity(3)).toBeLessThan(peak);
    // Night is dimmer, and a phase outside the cycle wraps.
    expect(shoreBreakerOpacity(2, true)).toBeLessThan(peak);
    expect(shoreBreakerOpacity(10)).toBeCloseTo(peak, 12);
    // It SPREADS as it brightens: the same three zoom stops, stretched 30 %.
    expect(shoreBreakerStrength(2)).toBe(1);
    expect(shoreBreakerStrength(0)).toBe(0);
    expect(shoreBreakerWidth(0)).toEqual([
      'interpolate',
      ['linear'],
      ['zoom'],
      13,
      4.5,
      16,
      3.5,
      19,
      6,
    ]);
    expect(shoreBreakerWidth(2)).toEqual([
      'interpolate',
      ['linear'],
      ['zoom'],
      13,
      5.9,
      16,
      4.6,
      19,
      7.8,
    ]);
  });

  it('foams every ring of a water polygon, so a lake keeps its islands', () => {
    // MapLibre's line bucket strokes each ring in the feature (`for (const
    // line of geometry)`). An island reaches a water source as an interior
    // ring (a hole in the lake's polygon) or as the outer ring of water
    // wrapped around it — the Great Salt Lake tiles use the second form — and
    // both are rings. The three layers therefore need no island geometry, but
    // they DO need to stay on the water source-layer and unfiltered: a filter
    // for one water class, or a future exterior-only flag, would leave every
    // island in a lake with a bare shore and no surf on it.
    for (const layer of shoreLineLayers(false, 2)) {
      const layerFields = layer as unknown as Record<string, unknown>;
      expect(layerFields['type']).toBe('line');
      expect(layerFields['source']).toBe(SHORE.source);
      expect(layerFields['source-layer']).toBe(SHORE.sourceLayer);
      expect(layerFields['filter']).toBeUndefined();
    }
  });

  it('paints a calm sea for the whole-world view, with no street chop in it', () => {
    const world = worldWaterImage();
    expect(world.width).toBe(WORLD_WATER_TILE);
    expect(world.height).toBe(WORLD_WATER_TILE);
    let red = 0;
    let blue = 0;
    for (let at = 0; at < world.data.length; at += 4) {
      red += world.data[at] ?? 0;
      blue += world.data[at + 2] ?? 0;
      expect(world.data[at + 3]).toBe(255);
    }
    expect(blue).toBeGreaterThan(red);
    // It meets itself at every edge, like the street tile.
    expect(seamGap(world)).toBeLessThanOrEqual(worstInteriorGap(world) + 0.5);
    // And it is NOT the street tile four times over: shifting by 64 px lands on
    // a different piece of sea, so the old weave cannot reappear inside the
    // larger repeat.
    let shift = 0;
    let samples = 0;
    let step = 0;
    let steps = 0;
    for (let y = 0; y < world.height; y += 4) {
      for (let x = 0; x < world.width - 1; x += 4) {
        const at = (y * world.width + x) * 4;
        step += Math.abs((world.data[at] ?? 0) - (world.data[at + 4] ?? 0));
        if (x < world.width - 64) {
          shift += Math.abs((world.data[at] ?? 0) - (world.data[at + 64 * 4] ?? 0));
          samples += 1;
        }
        steps += 1;
      }
    }
    // The 64 px shift is a DIFFERENT piece of sea by many times the local step
    // between neighbours, so the old 64 px period cannot have survived inside
    // the larger tile. The absolute difference is small because the sea is low
    // contrast by design; the ratio is what says it is not a repeat.
    expect(shift / samples).toBeGreaterThan((step / steps) * 5);
    // CALMER, measured: the mean step between neighbours is the chop, and the
    // whole reason for a second tile is that this one has much less of it.
    const chatter = (image: { width: number; height: number; data: Uint8ClampedArray }): number => {
      let total = 0;
      let count = 0;
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width - 1; x += 1) {
          const at = (y * image.width + x) * 4;
          for (let channel = 0; channel < 3; channel += 1) {
            total += Math.abs((image.data[at + channel] ?? 0) - (image.data[at + 4 + channel] ?? 0));
            count += 1;
          }
        }
      }
      return total / count;
    };
    expect(chatter(world)).toBeLessThan(chatter(waterPatternImage(0)) * 0.8);
    // Deterministic, and the night palette is darker.
    expect(worldWaterImage().data).toEqual(world.data);
    expect(averageTone(worldWaterImage(true))).toBeLessThan(averageTone(world));
    // The calm sea carries the far and middle zooms and ends before the city
    // view, so it can never paint over a street's own water.
    expect(WORLD_WATER.layer).not.toBe(SHORE.foamLayer);
    expect(WORLD_WATER.maxzoom).toBeLessThan(13);
    expect(WORLD_WATER.sourceLayer).toBe('water');
  });

  it('crossfades the globe sea into the street water before a wave is visible', () => {
    const layer = worldWaterLayer();
    const fields = layer as unknown as Record<string, unknown>;
    expect(fields['type']).toBe('fill');
    expect(fields['source']).toBe(WORLD_WATER.source);
    expect(fields['source-layer']).toBe(WORLD_WATER.sourceLayer);
    expect(fields['maxzoom']).toBe(WORLD_WATER.maxzoom);
    expect(fields['paint']).toEqual({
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
    });
    // The ramp ends BELOW the layer's own ceiling, so the sea is invisible
    // before it is gone: a crossfade, not a pop.
    expect(WORLD_WATER.fadeFrom).toBeGreaterThan(0);
    expect(WORLD_WATER.fadeFrom).toBeLessThan(WORLD_WATER.fadeTo);
    expect(WORLD_WATER.fadeTo).toBeLessThan(WORLD_WATER.maxzoom);
    // And it can never cover near water: the city view starts at z13 and the
    // drive camera is far above it.
    expect(WORLD_WATER.maxzoom).toBeLessThan(13);
    expect(WORLD_WATER.maxzoom).toBeLessThan(CITY.zoom);
    // The calm tile is not in the cycle, so the basemap's water layer can never
    // be repainted with it by `startWater`.
    expect(WORLD_WATER.image).not.toBe(GROUND_TEXTURE.water[0]);
    expect(GROUND_TEXTURE.water).not.toContain(WORLD_WATER.image);
  });
});

describe('street and freeway signage', () => {
  /** A point `metres` due north of a latitude. */
  const north = (lat: number, metres: number): number => lat + metres / 111320;
  const ORIGIN = { lat: 33, lon: -112 };
  /** A straight 3 km line due north: the drive every fixture here is read against. */
  const LINE = [ORIGIN, { lat: north(ORIGIN.lat, 3000), lon: ORIGIN.lon }];

  /** An east-west way that really meets the line at `metres` along it. */
  const crossing = (
    id: number,
    metres: number,
    name: string,
    highway = 'residential',
  ) => ({
    type: 'way',
    id,
    tags: { highway, name },
    geometry: [
      { lat: north(ORIGIN.lat, metres), lon: ORIGIN.lon - 0.002 },
      { lat: north(ORIGIN.lat, metres), lon: ORIGIN.lon },
      { lat: north(ORIGIN.lat, metres), lon: ORIGIN.lon + 0.002 },
    ],
  });

  const exitNode = (id: number, metres: number, ref: string | null, name?: string) => ({
    type: 'node',
    id,
    lat: north(ORIGIN.lat, metres),
    lon: ORIGIN.lon,
    tags: {
      highway: 'motorway_junction',
      ...(ref === null ? {} : { ref }),
      ...(name ? { name } : {}),
    },
  });

  it('reads the crossings the drive really passes, never the next block', () => {
    const payload = {
      elements: [
        crossing(501, 150, 'First Street'),
        // The drive's OWN name is not a street that crosses it.
        crossing(502, 600, 'Signage Avenue', 'primary'),
        // A footway is not a road, so it signs nothing.
        crossing(503, 900, 'Alley Walk', 'footway'),
        // A way that never comes near the line is the next block.
        {
          type: 'way',
          id: 504,
          tags: { highway: 'residential', name: 'Far Street' },
          geometry: [
            { lat: north(ORIGIN.lat, 1200), lon: ORIGIN.lon + 0.003 },
            { lat: north(ORIGIN.lat, 1200), lon: ORIGIN.lon + 0.005 },
          ],
        },
        { type: 'node', id: 601, lat: north(ORIGIN.lat, 150), lon: ORIGIN.lon, tags: { highway: 'traffic_signals' } },
      ],
    };
    const furniture = parseStreetFurniture(payload);
    const rows = parseIntersections(
      payload,
      LINE,
      furniture,
      new Set([streetNameKey('Signage Avenue')]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].crossName).toBe('First Street');
    expect(rows[0].signal).toBe(true);
    expect(rows[0].alongM).toBeCloseTo(150, 0);
  });

  it('names one corner once, preferring the signalised and then the wider street', () => {
    const payload = {
      elements: [
        crossing(511, 800, 'Narrow Lane', 'residential'),
        crossing(512, 805, 'Wide Boulevard', 'primary'),
        { type: 'node', id: 602, lat: north(ORIGIN.lat, 805), lon: ORIGIN.lon, tags: { highway: 'traffic_signals' } },
      ],
    };
    const furniture = parseStreetFurniture(payload);
    const rows = parseIntersections(payload, LINE, furniture);
    // One junction read twice (the two halves of a divided avenue): the wider,
    // signalised reading is the corner.
    expect(rows).toHaveLength(1);
    expect(rows[0].crossName).toBe('Wide Boulevard');
    expect(rows[0].signal).toBe(true);
    // With no signal anywhere, the wider street is still the one that names it.
    const unsignalled = parseIntersections(
      { elements: [crossing(513, 800, 'Narrow Lane', 'residential'), crossing(514, 806, 'Wide Boulevard', 'primary')] },
      LINE,
    );
    expect(unsignalled).toHaveLength(1);
    expect(unsignalled[0].crossName).toBe('Wide Boulevard');
    expect(unsignalled[0].signal).toBe(false);
  });

  it('reads only the exits on this freeway, in the order the drive meets them', () => {
    const payload = {
      elements: [
        exitNode(701, 1200, '13', 'University Drive'),
        exitNode(702, 500, '12', 'Broadway Road'),
        // A junction node 200 m off the line is another road's exit.
        { type: 'node', id: 703, lat: north(ORIGIN.lat, 800), lon: ORIGIN.lon + 0.002, tags: { highway: 'motorway_junction', ref: '99' } },
        // A WAY tagged as a junction is not an exit point.
        { type: 'way', id: 704, tags: { highway: 'motorway_junction', ref: '98' }, geometry: LINE },
        // No ref, and its destination is what the sign would call it.
        { type: 'node', id: 705, lat: north(ORIGIN.lat, 2000), lon: ORIGIN.lon, tags: { highway: 'motorway_junction', destination: 'Rural Road' } },
      ],
    };
    const exits = parseExits(payload, LINE);
    expect(exits.map((row) => row.ref)).toEqual(['12', '13', null]);
    expect(exits.map((row) => row.name)).toEqual(['Broadway Road', 'University Drive', 'Rural Road']);
    // The fixture places it at 500 m of latitude; haversine measures the same
    // point a few decimetres further, so the claim is metre-scale.
    expect(Math.abs(exits[0].alongM - 500)).toBeLessThan(5);
  });

  it('stands a guide sign a mile out and an exit sign at the ramp', () => {
    const exits = [900, 1500, 2200, 2900].map((alongM, index) => ({
      id: `x${index}`,
      lat: north(ORIGIN.lat, alongM),
      lon: ORIGIN.lon,
      alongM,
      ref: String(12 + index),
      name: ['Broadway Road', 'University Drive', 'Rural Road', null][index],
    }));
    const signs = overheadSigns(LINE, exits);
    const guide = signs.filter((sign) => sign.kind === 'guide');
    expect(guide).toHaveLength(2);
    expect(signs.filter((sign) => sign.kind === 'exit')).toHaveLength(4);
    // The first advance sign is a mile before exit 14 and lists the exits AHEAD
    // of it, nearest first, each with its own distance.
    expect(guide[0].exitRef).toBe('14');
    expect(guide[0].lines).toEqual([
      'EXIT 14 Rural Road · 1.0 mi',
      'EXIT 15 · 1.4 mi',
    ]);
    // The ramp sign names the number and the road it leads to, nothing else.
    const ramp = signs.find((sign) => sign.kind === 'exit' && sign.exitRef === '12');
    expect(ramp?.lines).toEqual(['EXIT 12', 'Broadway Road']);
    // A sign lists at most three exits, so a long freeway cannot grow a board
    // taller than a gantry.
    expect(guide.every((sign) => sign.lines.length <= 3)).toBe(true);
  });

  it('places nothing for an exit that is already nearer than a mile', () => {
    const exits = [
      { id: 'close', lat: north(ORIGIN.lat, 60), lon: ORIGIN.lon, alongM: 60, ref: '3', name: 'Main Street' },
    ];
    // 60 m along the drive is behind both a mile-out advance sign and the 120 m
    // ramp sign: nothing is put at a negative distance to pretend otherwise.
    expect(overheadSigns(LINE, exits)).toEqual([]);
  });

  it('walks the drive by its own metres and puts a roadside sign on the right', () => {
    const at = pathAt(LINE, 500);
    // Within a metre: the fixture's degree is 111320 m and the path's is the
    // haversine's 111195, so the same point reads a few decimetres apart.
    expect(Math.abs((at?.lat ?? 0) - north(ORIGIN.lat, 500))).toBeLessThan(0.00001);
    expect(at?.lon).toBeCloseTo(ORIGIN.lon, 6);
    // Due north: the right-hand side of the drive is east.
    expect(at?.bearing ?? 0).toBeLessThan(1);
    const roadside = roadsideAt(LINE, 500, 8.5);
    expect(roadside?.lon ?? 0).toBeGreaterThan(ORIGIN.lon + 0.00005);
    expect(roadsideAt(LINE, 500, -8.5)?.lon ?? 0).toBeLessThan(ORIGIN.lon);
    // Off the end of the line is still a point on it, never null.
    expect(Math.abs((pathAt(LINE, 9999)?.lat ?? 0) - north(ORIGIN.lat, 3000))).toBeLessThan(0.00001);
    expect(pathAt([], 10)).toBeNull();
  });

  it('writes distances and exit numbers the way a sign does, and tallies what it stood up', () => {
    expect(milesText(0)).toBe('now');
    expect(milesText(1609.344)).toBe('1.0 mi');
    expect(milesText(1609.344 * 9.96)).toBe('10 mi');
    expect(milesText(1609.344 * 120)).toBe('120 mi');
    expect(milesText(Number.NaN)).toBe('now');
    expect(exitNumber('12B')).toBe('EXIT 12B');
    expect(exitNumber(null)).toBe('EXIT');

    const intersections = [
      { id: 'a', lat: 0, lon: 0, alongM: 10, crossName: 'A', signal: true },
      { id: 'b', lat: 0, lon: 0, alongM: 20, crossName: 'B', signal: false },
      { id: 'c', lat: 0, lon: 0, alongM: 30, crossName: 'C', signal: false },
    ];
    const signs = [
      { id: 'g', lat: 0, lon: 0, kind: 'guide' as const, lines: [], exitRef: '1' },
      { id: 'e', lat: 0, lon: 0, kind: 'exit' as const, lines: [], exitRef: '1' },
    ];
    expect(signageTally(intersections, signs)).toBe(
      '3 crossings · 1 signalled · 1 guide sign · 1 exit sign',
    );
    expect(signageTally([], [])).toBe('');
  });

  it('gives every kind of place a badge of its own, the civic kinds included', () => {
    const kinds = Object.keys(POI_LABEL);
    expect(kinds.length).toBeGreaterThan(10);
    // The brief's own three: a fire station, a police station, a library.
    for (const kind of ['fire_station', 'police', 'library']) {
      expect(kinds, kind).toContain(kind);
    }
    const seen = new Map<string, string>();
    for (const kind of kinds) {
      const image = poiEmblemImage(kind as never);
      let hash = 2166136261;
      for (let at = 0; at < image.data.length; at += 1) {
        hash ^= image.data[at] ?? 0;
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      const key = hash.toString(16);
      expect(seen.has(key), `${kind} shares a badge with ${seen.get(key)}`).toBe(false);
      seen.set(key, kind);
    }
  });
});
