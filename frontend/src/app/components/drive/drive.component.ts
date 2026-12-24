import { NgTemplateOutlet } from '@angular/common';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import * as maplibregl from 'maplibre-gl';
import { streetTextures } from './drive-textures';
import { DriveMeshOptimizer } from './drive-meshopt';
import { type buildingLighting, buildingLightingSteps, shadowBuilder, SHADOW_RADIUS_M } from './building-shadows';
import type { FeatureCollection, LineString, MultiLineString, Point, Polygon } from 'geojson';

import type { StreetImage } from '../../models/mapillary.model';
import { BattleVoiceService } from '../../services/battle-voice.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import type { DriveCoachState } from '../../services/native-bridge.service';
import { ControlsService } from '../../services/controls.service';
import {
  CONTROL_ACTIONS,
  PAD_ACTIONS,
  type ControlAction,
  type PadAction,
  keyControlsLine,
  keyFlightControlsLine,
  keyLabel,
  keySoloControlsLine,
  padButtonName,
  padControlsLine,
  padFlightControlsLine,
  padSoloControlsLine,
} from '../../services/controls.util';
import { DRIVE_BACKEND, provideDriveBackend } from '../../services/drive-backend';
import type { DriveBackend } from '../../services/drive-backend';
import { DriveRecorder, MAX_RECORDING_MS, RECORD_FPS, recordingClock } from '../../services/drive-recording';
import { GamepadService } from '../../services/gamepad.service';
import {
  MultiplayerService,
  matchClockText,
  nextRoomStreetChoice,
  roomPreviewLine,
} from '../../services/multiplayer.service';
import type { MultiplayerMatch, RoomPreview } from '../../services/multiplayer.service';
import { matchStandings } from '../../services/match-standings.util';
import type { StandingRow } from '../../services/match-standings.util';
import { MUZZLE_HEIGHT_M, paintballReachText } from '../../services/battle-assistant.util';
import {
  RACE_LAPS,
  raceGateFeatures,
  raceLapText,
  raceOrder,
  racePlace,
  racePositionText,
} from './race-hud.util';
import { PoseTrack, drawnPose } from '../../services/multiplayer-motion.util';
import {
  OVERTURE_LEGACY_KEY,
  OVERTURE_STREETS_KEY,
  forgetOvertureStreet,
  legacyOvertureUrl,
  overtureUrlFor,
  parseOvertureStreets,
  rememberOvertureStreet,
  serializeOvertureStreets,
  streetKey,
} from '../../services/overture-map.util';
import type { OvertureStreet } from '../../services/overture-map.util';
import {
  ALTITUDE,
  DRIVE,
  FLIGHT_STRAFE_MPS,
  JUMP,
  VEHICLE,
  PRESETS,
  SLIP_HOLD_START,
  SLIP_STILL_MPH,
  altitudeLine,
  clamp,
  cumulativeMetres,
  engineTone,
  flightAltitudeLine,
  flightBankDeg,
  flightLeanDeg,
  haversineMetres,
  holdSlip,
  hopLine,
  integrateAltitude,
  mergeByKey,
  integrateSpeed,
  placeText,
  reasonText,
  slipDeg as slipAngle,
  slipLine,
  speedLine,
  stepHillAir,
  stepHop,
  stepVehicle,
  steerToward,
} from '../../services/drive.util';
import type { DrivePad, DrivePlace, HillAirState, SlipHold } from '../../services/drive.util';
import { EngineSound } from '../../services/engine-sound';
import {
  CITY,
  CITY_HOOD,
  FACADE_PATTERN_B_ID,
  FACADE_PATTERN_ID,
  FACADE_VARIETY_LAYER_ID,
  flightCameraView,
  FREE_ROAM,
  GREEN_SOURCE,
  LOOK,
  OVERPASS_HOSTS,
  PARK_TREE_SOURCE,
  POI_IMAGE_PREFIX,
  POI_KINDS,
  POI_LOGO_MAX,
  POI_LOGO_PREFIX,
  POI_SOURCE,
  PROP_HIT,
  SHELTER_SOURCE,
  STREET_FURNITURE_SOURCE,
  STREET_TREE_SOURCE,
  SHOP_SIGN_IMAGE_ID,
  shopSignImage,
  arenaSceneryCollection,
  ballPassesProp,
  ARENA,
  ROAD_SURFACE,
  CARRIAGEWAY,
  LANE_MARKING,
  SIDEWALK,
  carriagewayCollection,
  roadWearCollection,
  laneMarkingCollection,
  roadGrainImage,
  roadKindOf,
  roadSurfaceColorExpression,
  GROUND_TEXTURE,
  SHORE,
  WATER_PATTERN_MS,
  grassFieldImage,
  groundBaseColor,
  groundBlockColor,
  grassTuftImage,
  groundLight,
  sandFieldImage,
  scrubFieldImage,
  sunFromLook,
  tintGroundImage,
  waterPatternImage,
  shoreBreakerOpacity,
  shoreBreakerWidth,
  shoreFoamOpacity,
  shoreLineLayers,
  shoreWashOpacity,
  sidewalkCollection,
  treeCanopyCollection,
  STREET_SIGN_IMAGE_ID,
  busShelters,
  greenAreaCollection,
  parkTreeCollection,
  shelterCollection,
  shelterSummary,
  cameraCenter,
  cameraGroundReach,
  cityCameraView,
  clampLookPitch,
  cornerText,
  deadline,
  enteredFootprint,
  extendRoad,
  forgetSavedRoad,
  bearingBetween,
  headingText,
  hourOfDay,
  knockLine,
  knockedProp,
  lookCamera,
  lookLine,
  lookReturnStep,
  lookStep,
  stickAxis,
  CAR_BODY,
  carBodyPoints,
  offsetPoint,
  overpassAttempts,
  overpassBusy,
  mirrorView,
  POLICE,
  patrolPosts,
  patrolStep,
  policeAlert,
  SOLO_SCORE_STEP_M,
  speedLimitMph,
  overheadLegend,
  parseDriveCorner,
  parseSavedRoads,
  DRIVE_CORNER_KEY,
  ROAM_SAVES_KEY,
  saveRoadLine,
  savedRoadFor,
  savedRoadFresh,
  savedRoadNeedsRefresh,
  savedRoadNames,
  SavedRoad,
  overheadView,
  parseOverpassRoad,
  parseWeather,
  poiCollection,
  poiEmblemImage,
  poiLogoHost,
  poiLogoUrl,
  poiSummary,
  positionInGeometry,
  roadClassAt,
  roadRows,
  roamCacheKey,
  roamNote,
  roamPlan,
  roamPlanNote,
  pressTimeNote,
  roamRetryWanted,
  routeLine,
  routePoint,
  SIGN_BOARDS_MAX,
  SIGN_RADIUS_M,
  nearestSign,
  nearestSigns,
  overheadSigns,
  roadsideAt,
  signageTally,
  BLADE_ACROSS_M,
  SIGNAL_ACROSS_M,
  signDistanceText,
  signLines,
  straightRows,
  streetAt,
  STREET_FURNITURE_KINDS,
  TIME_OF_DAY,
  TRAFFIC_EVENT_RADIUS_M,
  TRAFFIC_KINDS,
  buildingColorExpression,
  buildingHeightExpression,
  buildingRoofColor,
  buildingRoofLayer,
  civicBuildingCollection,
  civicImageId,
  civicKindTally,
  civicLayerId,
  civicWallImage,
  CIVIC_KINDS,
  CIVIC_ROOF_LAYER,
  CIVIC_SOURCE,
  CIVIC_TOP_M,
  overtureBuildingColorExpression,
  imageryHint,
  imageryVisible,
  facadePatternImage,
  propSpriteImage,
  ranStopSign,
  streetFurnitureCollection,
  streetSignImage,
  stopSignLine,
  wrapLookYaw,
  timeOfDayForHour,
  timeOfDayLook,
  trafficCars,
  trafficCondition,
  trafficHitAt,
  TRAFFIC_HIT,
  roadCondition,
  weatherLine,
  weatherOverlay,
  weatherSky,
  weatherUrl,
} from '../../services/city-drive.util';
import {
  PUSH_OUT_MAX_M,
  PUSH_OUT_STEP_M,
  backOutOfFootprint,
  shuffleNose,
  sweepStops,
  tuckTowardWall,
  wallRefusesStep,
} from '../../services/collision-escape';
import {
  WALL,
  fromBodyFrame,
  nearestWallNormal,
  alignToWall,
  opposingNormal,
  resolveWallHit,
  toBodyFrame,
  wallNormalAt,
  type WallNormal,
} from '../../services/wall-response';
import type {
  BusShelter,
  DriveCorner,
  FreewayExit,
  GreenArea,
  OverheadSign,
  RoadIntersection,
  FacadeTone,
  MirrorCar,
  Poi,
  PropPose,
  RoamOutcome,
  RoamRoad,
  RoamSegment,
  StreetFurniture,
  TimeOfDay,
  TrafficTone,
  WeatherNow,
} from '../../services/city-drive.util';
import type { Az511Alert, Az511MessageSign } from '../../models/az511.model';
import {
  activeAlerts,
  alertHeadline,
  alertRegionsText,
  alertUntilText,
} from '../../services/az511.util';
import {
  BASEMAP_STYLE,
  BUILDING_HEIGHT,
  HILLSHADE_LAYER_ID,
  MAPLIBRE_WORKER_URL,
  OVERTURE_SOURCE_ID,
  SATELLITE_LAYER_ID,
  SATELLITE_SOURCE_ID,
  TERRAIN_SOURCE_ID,
  hillshadeLayer,
  overtureLayers,
  pmtilesUrl,
  satelliteInsertBefore,
  satelliteLayer,
  satelliteSource,
  terrainSource,
} from '../world-view/world-view.util';
import { Protocol } from 'pmtiles';
import {
  isSoftwareRenderer,
  mercatorUnitsPerMetre,
  mercatorX,
  mercatorY,
  rendererName,
} from '../world-view/aircraft-model';
import type {
  MultiplayerMode,
  MultiplayerPlayer,
  MultiplayerPolice,
  MultiplayerInput,
  MultiplayerShot,
  MultiplayerSplat,
} from '../../services/multiplayer.service';
import {
  SPLAT_HEIGHT_RATIO,
  PAINTBALL_HALO,
  PAINTBALL_PIXELS,
  paintColorFor,
  paintGlow,
  paintballMatrix,
  paintballMesh,
  paintballTurretMesh,
  sizedBallMetres,
  sizedSplatMetres,
  splatPattern,
} from './paintball-model';
import {
  type BossKind,
  bossBodyMatrix,
  bossFootfallMatrix,
  bossFootfallMesh,
  bossKindOf,
  bossLimbMatrix,
  bossLegMatrix,
  bossLegMesh,
  bossLimbMesh,
  bossMark,
  bossMesh,
  isBossId,
} from './boss-model';
import { bossFootfall } from './boss-stride';
import {
  hitSoloBot,
  soloBotRows,
  spawnSoloBots,
  stepSoloBots,
  type SoloBot,
} from './solo-bots';
import {
  MAP_MARGIN_M,
  MAP_RETURN_MS,
  clampToRoute,
  compassPoint,
  edgeGuidance,
  edgeReturnText,
  mapRadiusFromMiles,
  routeAwayM,
  routeBearing,
  routeBufferParts,
} from './map-boundary';
import {
  MAP_RADIUS_CHOICES,
  readMapRadiusMiles,
  rememberMapRadiusMiles,
} from '../../services/map-radius';
import { PropPhysics } from './prop-physics';
import {
  VEHICLE_FRAGMENT_SHADER,
  VEHICLE_LENGTH_M,
  VEHICLE_MODEL_LAYER_ID,
  VEHICLE_VERTEX_SHADER,
  PALETTE_WHITE,
  PLANE_SPAN_M,
  helicopterRotorMatrix,
  helicopterRotorMesh,
  planeMesh,
  planeModelMatrix,
  policeColor,
  policeLightColor,
  policeLightMesh,
  policeMesh,
  simpleVehicleMesh,
  monsterTruckMesh,
  MONSTER_TRUCK_LENGTH_M,
  trafficBodyAt,
  trafficColor,
  carTier,
  vehicleColor,
  vehicleLengthMetres,
  vehicleMesh,
  vehicleModelMatrix,
} from './vehicle-model';
import {
  hydrantHeading,
  hydrantMesh,
  hydrantModelMatrix,
  hydrantsFor,
} from './scenery-model';
import {
  USS_ARIZONA_BERTH,
  USS_ARIZONA_PLAQUE_KM,
  USS_ARIZONA_REACH_KM,
  shipInReach,
} from './battleship';
import { ussArizonaMesh, ussArizonaModelMatrix } from './battleship-model';
import {
  STUNT,
  STUNT_CHAIN_START,
  awardNearMiss,
  stepStuntChain,
  stuntLabel,
  stuntPower,
} from './stunt-chain';
import type { StuntChainState, StuntKind, StuntStep } from './stunt-chain';
import { checkpointAim } from './checkpoint-guide';
import {
  parseTimeAttackBest,
  stepTimeAttack as advanceTimeAttack,
  timeAttackClock,
  timeAttackStart,
} from './time-attack';

/**
 * Walking a rebind: which device and action the next press belongs to.
 *
 * A keyboard press and a pad button arrive on different clocks, so the pending
 * rebind is kept here rather than on the settings dialog: the page's own key
 * handler and gamepad poll are what see the press.
 */
interface RemapTarget {
  device: 'keys' | 'pad';
  action: ControlAction | PadAction;
}

/** The turret's radar reach, in metres: `multiplayer::AUTO_RANGE_M`. */
const TURRET_RADAR_M = 140;
/** How far a ball reaches, in metres: `multiplayer::SHOT_RANGE_M`. */
const TURRET_REACH_M = 38;
/** The forward cone aim assist leads a target in, in degrees: `multiplayer::AIM_CONE_DEG`. */
const AIM_CONE_DEG = 9;

/** Flat metres between two points, in the room's own local frame. */
function radarMetres(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** The bearing from one point to another, degrees clockwise from north. */
function radarBearing(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const north = (bLat - aLat) * 111_320;
  const east = (bLon - aLon) * 111_320 * Math.cos((aLat * Math.PI) / 180);
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

const CITY_ROUTE_SOURCE = 'city-route';
const CITY_ROUTE_LAYER = 'city-route-line';
/** The race's gates, drawn over the street while a race is live. */
const RACE_GATE_SOURCE = 'race-gates';
const RACE_GATE_LAYER = 'race-gates-dots';
const RACE_GATE_LABEL_LAYER = 'race-gates-labels';
/** The map's edge: a dashed ring, so the rule is visible before it bites. */
const MAP_BOUNDARY_SOURCE = 'map-boundary';
const MAP_BOUNDARY_LAYER = 'map-boundary-line';
/** The size an undo would go back to, shown while the window is open. */
const MAP_UNDO_SOURCE = 'map-undo';
const MAP_UNDO_LAYER = 'map-undo-line';
/** The wash under the route line: a wet or snowy road, drawn not described. */
const CITY_SURFACE_LAYER = 'city-road-surface';
const MULTIPLAYER_SOURCE = 'multiplayer-players';
const MULTIPLAYER_LAYER = 'multiplayer-player-dots';
const MULTIPLAYER_LABEL_LAYER = 'multiplayer-player-names';
/** The fliers' own dots: a plane is not a car and has no road to sit on. */
const MULTIPLAYER_AIR_LAYER = 'multiplayer-aircraft-dots';
/** The traffic's own dots, for a renderer that cannot draw the cars' models. */
const TRAFFIC_SOURCE = 'drive-traffic-dots';
const TRAFFIC_LAYER = 'drive-traffic-dots-layer';

const STREET_SIGN_LAYER = 'drive-street-signs';
const STREET_PROP_LAYER = 'drive-street-props';
/** The tagged street trees' canopies, standing up instead of sprited flat. */
const STREET_TREE_LAYER = 'drive-street-trees-3d';
/** The free-for-all arena's page-generated props (see `arenaSceneryCollection`). */
const ARENA_SOURCE = 'drive-arena-props';
const ARENA_LAYER = 'drive-arena-props-3d';
/** Paint a ball left on the road — the page's own scenery, not a room promise. */
const PAINT_DECAL_SOURCE = 'drive-paint-decals';
const PAINT_DECAL_LAYER = 'drive-paint-decals-layer';
/** How long a splash stays: long enough to read as a street people paint on. */
const PAINT_DECAL_MS = 90_000;
/**
 * Paint on the road's own traffic cars — the page's scenery, not a room row.
 *
 * A ball breaks on one below this height and the page marks the car itself,
 * for the room's own splat lifetime (the traffic would look painted for a
 * moment and then clean). Nothing is scored: the fleet is private scenery.
 */
const TRAFFIC_PAINT_ALT_M = 2.6;
const TRAFFIC_SPLAT_MS = 2_500;
/** A cap, because a long room would otherwise grow a carpet of dots. */
const PAINT_DECAL_MAX = 120;
/**
 * How many past positions one ball keeps, for the tail that follows it.
 *
 * Ten is a tail long enough to read as a tracer at twenty snapshots a second
 * (0.5 s of flight), which is what makes a 0.35 s shot followable by eye.
 */
const SHOT_PATH_POINTS = 10;
/**
 * Least ground a ball must cover before its trail takes another point.
 *
 * A slow ball used to put ten ghosts within a pixel of each other, and their
 * halos stacked into one big bright circle. Only a move that would actually
 * show up on screen is worth a ghost; the ball itself is always drawn.
 */
const SHOT_PATH_MIN_METRES = 0.5;
/**
 * How long one ground-height sample is reused, in milliseconds.
 *
 * `queryTerrainElevation` samples the terrain tiles on the CPU and this page
 * draws fifteen models a frame, so the height is asked once per ~10 m of street
 * and reused: the ground under a car does not move, and re-sampling per model
 * per frame would be work for a number that changes by centimetres.
 */
const GROUND_CACHE_MS = 2000;
/**
 * Metres of relief below which the terrain mesh shows nothing worth its cost.
 *
 * A 12 m rise over a street is a 2% grade: the mesh displaces it, but at the
 * hood camera it reads as flat ground, and it costs the same ~10 fps as a real
 * hill. Above this the route keeps its terrain.
 */
const FLAT_TERRAIN_M = 12;
/** Lowest DEM zoom whose relief is trusted to judge a street (see `settleTerrain`). */
const TERRAIN_TILE_MIN_Z = 10;

/** The lng/lat box of an arrived DEM tile, or null when its zoom is too coarse. */
function terrainTileBox(
  coord: { canonical?: { z: number; x: number; y: number } } | undefined,
): { west: number; south: number; east: number; north: number } | null {
  const tile = coord?.canonical;
  if (!tile || tile.z < TERRAIN_TILE_MIN_Z) {
    return null;
  }
  const n = 2 ** tile.z;
  const west = (tile.x / n) * 360 - 180;
  const east = ((tile.x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * tile.y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 1)) / n))) * 180) / Math.PI;
  return { west, south, east, north };
}
/** Page-generated pavements along the driven route (see `sidewalkCollection`). */
const SIDEWALK_SOURCE = 'drive-sidewalks';
const SIDEWALK_LAYER = 'drive-sidewalks-3d';
/** The carriageway under them (see `carriagewayCollection`). */
const CARRIAGEWAY_SOURCE = 'drive-carriageway';
const CARRIAGEWAY_LAYER = 'drive-carriageway-fill';
const ROAD_WEAR = 'drive-road-wear';
const CAST_SHADOWS = 'drive-building-shadows';
const ROOF_DETAILS = 'drive-roof-details';
const SHADOW_MASK_SIZE = 1024;
const WALL_SHADE = 'drive-roof-wall-shade';
const EXTRA_FACADES = ['glass', 'brick'] as const;
/** The painted lane line on that band (see `laneMarkingCollection`). */
const LANE_SOURCE = 'drive-lane-line';
const LANE_LAYER = 'drive-lane-line';
/** How many hits the scoreboard's feed names before it drops the oldest. */
const PAINT_FEED_ROWS = 4;
/** How long a click holds the trigger, so one press is one paintball. */
const FIRE_CLICK_MS = 140;

/**
 * A solo flier's round: the room's own reach, and the flight of a 60 m/s ball.
 *
 * There is no server in a solo flight, so the ball is drawn instead of
 * simulated, over the same 38 m and 0.6 s the room's gun uses. Hits and points
 * stay the room's business — a solo street has neither — but the trigger has a
 * round you can follow and a sound that says it left.
 */
const SOLO_SHOT_RANGE_M = 38;
const SOLO_SHOT_FLIGHT_MS = 600;

/**
 * The Gatling's cadence, in ms: the room's two ticks at its 50 ms clock.
 *
 * The page and the room have to agree on this or the tracers would leave at one
 * rate and the sound at another. A car's roof turret keeps its slower, one-pop
 * beat; this is only the nose gun's rate.
 */
const GATLING_INTERVAL_MS = 100;
/** The room's shooter id for the anchored battleship's main battery. */
const ARIZONA_SHOOTER = 'arizona';
/** One sound per volley: the room sends a volley as several shots at once. */
const VOLLEY_SOUND_GAP_MS = 450;
/** The shortest gap between two of this car's own paint-on-scenery hits. */
const SELF_IMPACT_SOUND_GAP_MS = 120;
/** A place's name on a plate: shopfront signage rather than a map caption. */
const SHOP_SIGN_LAYER = 'drive-shop-signs';
const LAMP_GLOW_LAYER = 'drive-lamp-glow';
const PROP_IMAGE_PREFIX = 'drive-prop-';
const POI_HALO_LAYER = 'drive-poi-halos';
const POI_BADGE_LAYER = 'drive-poi-badges';
const TIME_STORAGE_KEY = 'thedorey.drive.time';
/** The district's building material, kept for the next drive. */
const FACADE_STORAGE_KEY = 'thedorey.drive.facade';
const AUTO_STORAGE_KEY = 'thedorey.drive.auto';
/** Whether the engine and brake are heard. ON unless somebody said no. */
const SOUND_STORAGE_KEY = 'thedorey.drive.sound';
/** Wait this long for a style before saying the tiles never arrived. */
const CITY_LOAD_NOTICE_MS = 20_000;
/** How long the HUD keeps saying what the car just knocked over. */
const KNOCK_NOTICE_MS = 4_000;
/** How often the glass is redrawn: a car's depth moves at walking pace. */
const MIRROR_TICK_MS = 160;
/** Hydrants spouting at once: a street has a handful, not fifty. */
const HYDRANT_PLUMES_MAX = 5;
/** The weather is a slow fact: a turn of the hour is what changes it. */
const WEATHER_REFRESH_MS = 15 * 60_000;
const WEATHER_TIMEOUT_MS = 8_000;
/** How often the road's traffic is advanced, in milliseconds. */
const TRAFFIC_TICK_MS = 250;
/** How often AZ 511's incidents are re-read, in milliseconds. */
const TRAFFIC_REFRESH_MS = 5 * 60_000;
/**
 * The least time between two camera aims, in milliseconds.
 *
 * This is a SAME-FRAME guard, not a frame rate. `paintCity` runs once per
 * animation frame from `layoutWorld` and again from event handlers, and two
 * calls inside one frame must not both `jumpTo`. It used to be `1000 / 60`,
 * which IS the 60 Hz frame interval — so on a 60 Hz display the comparison was
 * a coin flip per frame and the camera re-aimed at roughly 30 Hz in an
 * irregular rhythm. The traffic is anchored to the ROUTE while the camera
 * follows the car, so a camera that steps every other frame makes every car on
 * the road judder: on a skipped frame the cars move against a still camera, and
 * on the next the camera catches up (bench 2026-12-15, "the traffic cars
 * movement is jerky"). 2 ms allows any display up to 500 Hz and still collapses
 * two calls in one frame, which are microseconds apart.
 */
const CITY_PAINT_MIN_MS = 2;
/**
 * How far each carriageway sits from the centre line, in metres.
 *
 * A lane is ~3.3 m wide, so a car centred 2.6 m off the line keeps its inside
 * wheels out of the oncoming lane without straddling the kerb.
 */
const TRAFFIC_LANE_OFFSET_M = 2.6;
/**
 * The hour each time-of-day chip stands for.
 *
 * A chip is not a clock reading, so a drive on a manual hour still needs a
 * number to price: noon, the evening rush, and late night are what the three
 * labels mean, and the HUD says the hour it used (`trafficCondition`'s note).
 */
const TIME_OF_DAY_HOUR: Record<TimeOfDay, number> = { day: 12, dusk: 18, night: 22 };
/** A brand's favicon is small; six seconds is generous for it. */
const LOGO_TIMEOUT_MS = 6_000;
/**
 * How far a trigger must travel before it counts.
 *
 * A resting analog trigger is never exactly 0 — 0.003-0.01 is ordinary — and
 * reading that as a press makes the car creep on its own with nothing touching
 * it. Two percent is well under a real pull and well over the noise.
 */
const TRIGGER_DEAD_ZONE = 0.02;

/**
 * The turns a blocked step is retried at, nearest first, in degrees.
 *
 * A wall is something to scrape along rather than hit dead — see `slideAround`,
 * which is what lets a press drive past the corner where a building footprint
 * reaches the kerb. The list is symmetric and ordered by how little the car has
 * to be turned, so a straight run down a street is never bent by a wall it
 * merely brushed.
 */
const SLIDE_TURNS = [18, -18, 36, -36, 54, -54] as const;


/**
 * One solid footprint, with its bounding box so a test can skip it cheaply.
 *
 * Walls are read from the tile SOURCES, not from what the map has drawn:
 * `queryRenderedFeatures` answers nothing for a `fill-extrusion` at the hood
 * camera's 85° pitch (it finds the buildings at 60°, and none at 85° while they
 * are plainly on screen), so a rendered query meant the car drove through every
 * building and the chip never appeared.
 */
interface CollisionWall {
  geometry: { type: string; coordinates?: unknown };
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

interface WallFootprint extends CollisionWall {
  properties: Record<string, unknown>;
}

// MapLibre projects every vertex on the first geometry read. Index native
// Mercator building tiles by their inexpensive vector bounds first. Only
// nearby collisions and shadow casters need the full polygon.
function skylineBounds(feature: unknown, tile: {x: number; y: number; z: number}) {
  const raw = (feature as {_vectorTileFeature?: {
    type: number; extent: number; bbox?: () => number[];
  }})._vectorTileFeature;
  if (raw?.type !== 3 || !raw.bbox || !raw.extent) return null;
  const [left, top, right, bottom] = raw.bbox();
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  const scale = 2 ** tile.z;
  const lon = (x: number) => (tile.x + x / raw.extent) / scale * 360 - 180;
  const lat = (y: number) => Math.atan(Math.sinh(Math.PI *
    (1 - 2 * (tile.y + y / raw.extent) / scale))) * 180 / Math.PI;
  return {minLon: lon(left), maxLon: lon(right), minLat: lat(bottom), maxLat: lat(top)};
}

/** How far around the car the wall cache reaches, in metres. */
const WALL_CACHE_RADIUS_M = 220;
/** How far the car may drift from the cache's centre before it is rebuilt. */
const WALL_CACHE_REFRESH_M = 70;
/** Least gap between two rebuilds when only the tiles have changed. */
const WALL_CACHE_MIN_MS = 500;

/** The extent of every vertex in a polygon or multipolygon, or null for anything else. */
function wallExtent(geometry: {
  type: string;
  coordinates?: unknown;
}): Pick<CollisionWall, 'minLon' | 'maxLon' | 'minLat' | 'maxLat'> | null {
  if (geometry.coordinates === undefined) {
    return null;
  }
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const visit = (node: unknown): void => {
    if (!Array.isArray(node)) {
      return;
    }
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      minLon = Math.min(minLon, node[0]);
      maxLon = Math.max(maxLon, node[0]);
      minLat = Math.min(minLat, node[1]);
      maxLat = Math.max(maxLat, node[1]);
      return;
    }
    for (const child of node) {
      visit(child);
    }
  };
  if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
    return null;
  }
  visit(geometry.coordinates);
  return Number.isFinite(minLon) ? { minLon, maxLon, minLat, maxLat } : null;
}

/**
 * Overture buildings, when this box was given a PMTiles file.
 *
 * The basemap's footprints are OpenStreetMap's, and they are missing or flat in
 * plenty of cities — which is why the world page can draw Overture instead. This
 * page has the same gap, one street at a time, so the same file can be handed to
 * it. The address is remembered per STREET (see `overture-map.util.ts`) rather
 * than per browser: a Phoenix extract says nothing about a drive in Zürich, and
 * turning Overture off for one street is not a statement about the next.
 */
/** The basemap's own extrusions, by the id OpenFreeMap's `liberty` style uses. */
const BASEMAP_BUILDING_LAYER = 'building-3d';
const SKYLINE_SOURCE = 'drive-skyline';
const BASEMAP_ROOF_LAYER = 'drive-basemap-roofs';
const OVERTURE_BUILDING_LAYER = `${OVERTURE_SOURCE_ID}-buildings`;
const OVERTURE_ROOF_LAYER = 'drive-overture-roofs';

let pmtilesRegistered = false;
/**
 * MapLibre needs a protocol handler before a `pmtiles://` source can be read.
 *
 * Registration is a plain assignment, so a second one only replaces the first
 * handler; the flag keeps it to one per module anyway, the same shape the
 * worker's own guard has.
 */
function ensurePmtilesProtocol(): void {
  if (pmtilesRegistered) {
    return;
  }
  maplibregl.addProtocol('pmtiles', new Protocol().tile);
  pmtilesRegistered = true;
}

/** The per-street addresses this browser remembers, newest first. */
function readOvertureStreets(): OvertureStreet[] {
  try {
    return parseOvertureStreets(localStorage.getItem(OVERTURE_STREETS_KEY));
  } catch {
    return [];
  }
}

function writeOvertureStreets(list: OvertureStreet[]): void {
  try {
    localStorage.setItem(OVERTURE_STREETS_KEY, serializeOvertureStreets(list));
  } catch {
    // A refused store costs the memory, never the drawing.
  }
}

/** The single address an older build stored for the whole browser. */
function readLegacyOverture(): string {
  try {
    return localStorage.getItem(OVERTURE_LEGACY_KEY) ?? '';
  } catch {
    return '';
  }
}

function clearLegacyOverture(): void {
  try {
    localStorage.removeItem(OVERTURE_LEGACY_KEY);
  } catch {
    // Nothing to clear is the same answer.
  }
}

/**
 * Whether the aerial photograph is wanted, at the hours it can be shown.
 *
 * OFF by default: this is a DRAWN city — OpenStreetMap footprints, AWS terrain
 * under them and the page's own carriageway — and a satellite photograph
 * underneath it is a second ground that disagrees with the geometry standing on
 * it. At this camera it is also a street photographed from orbit in 2019, so an
 * 8 m car is a pixel of somebody's roof and nothing about the scene can be
 * measured against it. The 3D world view keeps its own imagery switch and its
 * own default; here only a stored `'1'` turns the photograph on.
 */
const IMAGERY_KEY = 'thedorey.drive.imagery';

function storedImageryOn(): boolean {
  try {
    return localStorage.getItem(IMAGERY_KEY) === '1';
  } catch {
    return false;
  }
}

/** One traffic car, placed on the road by the custom layer. */
/** One cruiser on this street: where it is, and what it is doing. */
interface SoloPoliceShot {
  id: number;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  atMs: number;
}

/** One paintball fired by a solo flier, running straight down the nose. */
interface SoloFlightShot {
  id: number;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  /** Metres above the street at the muzzle. */
  altitude: number;
  atMs: number;
}

interface PoliceUnit {
  /** Metres from the street's start, wrapped inside it. */
  metres: number;
  mode: 'patrol' | 'chase' | 'pulled';
  /**
   * Which way it is travelling down the street: 1 forward, -1 back.
   *
   * A cruiser AHEAD of the car has to come at it, and the way it comes is the
   * oncoming lane, nose first — reversing down the road at seventy was what the
   * first version drew when the nearest cruiser happened to be in front.
   */
  dir: 1 | -1;
  /** When the mode last changed, on `performance.now`. */
  atMs: number;
}

interface TrafficPlacement {
  lat: number;
  lon: number;
  headingDeg: number;
  tone: TrafficTone;
  /** A cruiser wears its own livery and a roof bar instead of a paint. */
  police?: boolean;
  /** Stable name for a placement, so paint on it can follow that car. */
  id?: string;
}

/** One mesh in GL, uploaded once. */
interface MeshBuffers {
  positions: WebGLBuffer;
  normals: WebGLBuffer;
  /** Baked occlusion, when the mesh has it; null is drawn at full shade. */
  shade: WebGLBuffer | null;
  /**
   * The mesh's own palette, when it has one; null is drawn at `uColor` alone.
   *
   * A monster's hide, its plates and its eye are three colours on one body, and
   * a hydrant's silver bonnet is not red — neither can be said with a uniform.
   */
  colours: WebGLBuffer | null;
  indices: WebGLBuffer;
  count: number;
}

/** One monster's meshes: a body, and a limb and a leg for each side. */
interface BossModelBuffers {
  body: MeshBuffers;
  left: MeshBuffers;
  right: MeshBuffers;
  legLeft: MeshBuffers;
  legRight: MeshBuffers;
}

/**
 * The GL objects behind the 3D cars, built once per map.
 *
 * A custom layer owns its own program and buffers, so they are kept together
 * here rather than as six loose fields — `onRemove` takes the whole thing down
 * and nothing has to remember which pieces existed.
 */
interface Vehicle3dState {
  gl: WebGLRenderingContext | WebGL2RenderingContext;
  program: WebGLProgram;
  positions: WebGLBuffer;
  normals: WebGLBuffer;
  /** The baked saloon carries no AO; every generated mesh below does. */
  shade: WebGLBuffer | null;
  indices: WebGLBuffer;
  /** The car's own palette per vertex: paint, glass, tyres (see vehicleMesh). */
  colours: WebGLBuffer;
  count: number;
  /** The roof bar, uploaded once beside the body: police cars strobe. */
  lightPositions: WebGLBuffer;
  lightNormals: WebGLBuffer;
  lightShade: WebGLBuffer | null;
  lightIndices: WebGLBuffer;
  lightCount: number;
  /** The roof marker, in the car's own length units — players only. */
  turretPositions: WebGLBuffer;
  turretNormals: WebGLBuffer;
  turretShade: WebGLBuffer | null;
  turretIndices: WebGLBuffer;
  turretCount: number;
  /**
   * The far car: five boxes, for a car too small on screen to resolve its own
   * doors (see `carTier`). Same palette contract, own buffers.
   */
  simplePositions: WebGLBuffer;
  simpleNormals: WebGLBuffer;
  simpleShade: WebGLBuffer | null;
  simpleColours: WebGLBuffer;
  simpleIndices: WebGLBuffer;
  simpleCount: number;
  /**
   * The street's second body: a monster truck, drawn at every fourth place in
   * the traffic (see `trafficBodyAt`). Its own buffers because it is its own
   * mesh — a body is one draw call, and swapping bodies mid-road is a rebind.
   */
  truckPositions: WebGLBuffer;
  truckNormals: WebGLBuffer;
  truckShade: WebGLBuffer | null;
  truckColours: WebGLBuffer;
  truckIndices: WebGLBuffer;
  truckCount: number;
  /**
   * A cruiser: the saloon body in black-and-white, plus a push bar. Its own
   * buffers because the livery is baked per vertex, not a tint over the paint.
   * It has no AO buffer; the roof bar remains its own flashing mesh.
   */
  policePositions: WebGLBuffer;
  policeNormals: WebGLBuffer;
  policeColours: WebGLBuffer;
  policeIndices: WebGLBuffer;
  policeCount: number;
  /**
   * The ring of dust a planted foot throws up (see `bossFootfall`).
   *
   * One mesh drawn twice at most: the two feet land half a stride apart, so a
   * moment with two puffs on screen is the moment between one landing and the
   * next rather than a trail.
   */
  dustPositions: WebGLBuffer;
  dustNormals: WebGLBuffer;
  dustShade: WebGLBuffer | null;
  dustIndices: WebGLBuffer;
  dustCount: number;
  /** One sphere, drawn once per ball in flight and once per splat. */
  ballPositions: WebGLBuffer;
  ballNormals: WebGLBuffer;
  ballShade: WebGLBuffer | null;
  /**
   * The ball's baked shell: a crown, an underside and the mould seam between
   * them, as fractions of the shooter's paint (see `shellTone`). A splat drawn
   * from the same mesh turns the palette off and is one flat colour.
   */
  ballColours: WebGLBuffer | null;
  ballIndices: WebGLBuffer;
  ballCount: number;
  /** One standing hydrant, drawn once per instance on this road. */
  hydrantPositions: WebGLBuffer;
  hydrantNormals: WebGLBuffer;
  hydrantShade: WebGLBuffer | null;
  hydrantColours: WebGLBuffer | null;
  hydrantIndices: WebGLBuffer;
  hydrantCount: number;
  /**
   * The lake's landmark: the USS Arizona, moored mid-lake (see `battleship`).
   *
   * One body, drawn once when the camera is near her, and the only mesh on this
   * layer that moves for nobody.
   */
  shipPositions: WebGLBuffer;
  shipNormals: WebGLBuffer;
  shipShade: WebGLBuffer | null;
  shipColours: WebGLBuffer | null;
  shipIndices: WebGLBuffer;
  shipCount: number;
  aPos: number;
  aNormal: number;
  /** The car's palette attribute; -1 on a driver that optimised it away. */
  aColor: number;
  /** The baked-occlusion attribute; -1 on a driver that optimised it away. */
  aShade: number;
  uMatrix: WebGLUniformLocation | null;
  uModel: WebGLUniformLocation | null;
  uColor: WebGLUniformLocation | null;
  uLight: WebGLUniformLocation | null;
  uSky: WebGLUniformLocation | null;
  uSedan: WebGLUniformLocation | null;
  uBuildingShade: WebGLUniformLocation | null;
  uSunTint: WebGLUniformLocation | null;
  uAmbient: WebGLUniformLocation | null;
  /**
   * The view matrix's three rows (3 × 4), or null while the projection could
   * not be decomposed.
   *
   * Models are drawn in the camera's frame: this is the rotation that takes a
   * mercator direction into view space, plus the translation that turns an
   * absolute placement into one measured from the camera (see
   * `setVehicleModel`). It exists because a metre-scale vertex added to a
   * million-unit translation is below float32's resolution — at an inspection
   * zoom that tore a 4.6 m car into a few triangles.
   */
  view: Float64Array | null;
  /** 1 draws a body at its own colour on every face: paint is not a lit box. */
  uUnlit: WebGLUniformLocation | null;
  /**
   * How much of the sky a body's paint mirrors, 0…1.
   *
   * The fragment shader's one gloss term (see `VEHICLE_FRAGMENT_SHADER`) and
   * not a tint: it is the hour's, so a night street has dim paint and a dusk one
   * catches the last of the sun.
   */
  uGloss: WebGLUniformLocation | null;
  /** 1 draws uColor * aColor (a car), 0 draws uColor alone. */
  uVertexColor: WebGLUniformLocation | null;
  /** The room's players, as of the last paint — a custom layer reads no GeoJSON. */
  players: MultiplayerPlayer[];
  /** The fliers, drawn as planes beside the cars rather than on the road. */
  planes: MultiplayerPlayer[];
  /** The aeroplane: the world page's mesh, flown at its own span and height. */
  planePositions: WebGLBuffer;
  planeNormals: WebGLBuffer;
  planeShade: WebGLBuffer | null;
  /** Pale airframe, tinted glass: the Apache wears the player's paint and still
   * has a canopy and a rotor (see `APACHE_PARTS`). */
  planeColours: WebGLBuffer | null;
  planeIndices: WebGLBuffer;
  planeCount: number;
  /**
   * The flier's main rotor: its own mesh because it turns about the mast while
   * the body takes the room's heading, pitch and bank.
   */
  rotorPositions: WebGLBuffer;
  rotorNormals: WebGLBuffer;
  rotorShade: WebGLBuffer | null;
  rotorColours: WebGLBuffer | null;
  rotorIndices: WebGLBuffer;
  rotorCount: number;
  /**
   * The room's foe, when it is aloft — the city's own monster, not the flier
   * its `fly` row would otherwise draw (see `boss-model`). `null` while it is
   * ashes.
   */
  foe: MultiplayerPlayer | null;
  /**
   * One model per monster, built once: a round can rotate from a Phoenix street
   * to a Tokyo one, and rebuilding GL buffers between rounds is how a page drops
   * a frame exactly when the street changes.
   */
  bosses: Record<BossKind, BossModelBuffers>;
  selfId: string | null;
  /**
   * The road's own traffic, beside the room's players.
   *
   * A solo drive has no players and still shows a street full of cars, so the
   * layer is given both sets and draws whoever it was handed.
   */
  traffic: readonly TrafficPlacement[];
  /**
   * The room's paint, as of the last paint.
   *
   * A ball and a splat are the room's own simulation (see `paintball-model`):
   * this layer only draws them, so what a driver sees land is exactly the
   * impact the points were paid on.
   */
  shots: readonly MultiplayerShot[];
  splats: readonly MultiplayerSplat[];
}

/** How long a paint hit stays on screen, in ms. */
const PAINT_HIT_MS = 1_600;

/**
 * How often the lobby asks who is in the room.
 *
 * The read is one plain HTTP request on the room's own port, and a person
 * choosing a mode is usually staring at the row while they do it: six seconds is
 * fresh enough to notice somebody joining without polling a server that is also
 * simulating a race.
 */
const ROOM_PREVIEW_MS = 6_000;

/** How long a wrecked car takes to roll onto its side, in ms. */
const WRECK_ROLL_MS = 1_200;

/**
 * The switch that draws 3D models on a box that reported a CPU rasteriser.
 *
 * A browser can name SwiftShader and still have a perfectly good GPU behind a
 * blocklisted driver, a VM or a remote session, so the probe is a guess the
 * driver may overrule. `?models=1` says so once for a link; the stored key says
 * it for every load afterwards.
 */
const MODELS_OVERRIDE_KEY = 'thedorey.drive.models3d';
/**
 * The best stunt chain this browser has reached.
 *
 * Only the MULTIPLIER is stored: a chain is the one number this page asks a
 * driver to beat. The points are this drive's — a score that outlived its road
 * would make every street a continuation of the last one.
 */
const STUNT_BEST_KEY = 'thedorey.drive.stunt';
/**
 * The fastest measured mile this browser has driven in a solo time attack.
 *
 * The distance is the HUD's own odometer: 1609.344 m from the drop, timed from
 * the first metre to the mile. It is a browser record, not the host's — the
 * host's board counts room rounds, and a solo run has no room to report to.
 */
const TIME_ATTACK_BEST_KEY = 'thedorey.drive.timeAttack.mile';

/** One row of the host's own board, as `/leaderboard.json` names it. */
interface HostBoardRow {
  rank: number;
  name: string;
  bestScore: number;
  laps: number;
}

/** This browser's own record on the host, from `/stats`. */
interface HostBoardYou {
  /** Place on the host's board, or null when this browser is not on it. */
  rank: number | null;
  bestScore: number;
  laps: number;
  points: number;
}

/** Where the last good lobby board is kept, so the lobby can paint at once. */
const BOARD_CACHE_KEY = 'thedorey.drive.board';
/** A board older than this is not painted: a day-old table is a different table. */
const BOARD_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface BoardCache {
  at: number;
  board: HostBoardRow[];
  you: HostBoardYou | null;
}

/** Three rows, normalised: the host's answer and the cache both go through this. */
function boardRowsFrom(players: unknown): HostBoardRow[] {
  if (!Array.isArray(players)) {
    return [];
  }
  return players
    .filter((row: any) => row && typeof row.name === 'string')
    .slice(0, 3)
    .map((row: any, index: number) => ({
      rank: Number(row.rank) || index + 1,
      name: String(row.name).slice(0, 18),
      bestScore: Math.max(0, Math.round(Number(row.bestScore) || 0)),
      laps: Math.max(0, Math.round(Number(row.laps) || 0)),
    }));
}

/** This browser's own row from either route, or null for a stranger. */
function boardYouFrom(you: any): HostBoardYou | null {
  if (!you) {
    return null;
  }
  const rank = Number(you.rank);
  return {
    rank: Number.isFinite(rank) && rank > 0 ? Math.round(rank) : null,
    bestScore: Math.max(0, Math.round(Number(you.bestScore) || 0)),
    laps: Math.max(0, Math.round(Number(you.laps) || 0)),
    points: Math.max(0, Math.round(Number(you.points) || 0)),
  };
}

/** A recent cached board, or null — an older or malformed one is ignored. */
function readBoardCache(): BoardCache | null {
  try {
    const raw = localStorage.getItem(BOARD_CACHE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.at !== 'number' || !Array.isArray(parsed.board)) {
      return null;
    }
    if (Date.now() - parsed.at > BOARD_CACHE_MAX_AGE_MS) {
      return null;
    }
    const board = boardRowsFrom(parsed.board);
    return board.length ? { at: parsed.at, board, you: boardYouFrom(parsed.you) } : null;
  } catch {
    return null;
  }
}
/** The mode last chosen on the join row, so a revisit offers the same one. */
const JOIN_MODE_KEY = 'thedorey.multiplayer.mode';

function readJoinMode(): MultiplayerMode {
  try {
    const stored = localStorage.getItem(JOIN_MODE_KEY);
    return stored === 'fly' ? 'fly' : stored === 'race' ? 'race' : 'drive';
  } catch {
    return 'drive';
  }
}

/**
 * `?inspect=1`: orbit the nearest 3D model at close range.
 *
 * A debug view, never a mode a player lands in: the driving camera aims at the
 * road ahead, which never contains the player's own car and holds traffic at
 * ten to sixty pixels, so there was no way to look at a model at full size. The
 * camera is placed by hand (a free camera at a fixed radius, looking at the
 * subject) rather than by a zoom, because a pitched map's centre distance at
 * z21 puts the eye inside the car it is meant to show.
 */
function readInspectView(): boolean {
  try {
    return typeof location !== 'undefined' && /[?&]inspect=1(?:&|$)/.test(location.search);
  } catch {
    return false;
  }
}

function readModelsOverride(): boolean {
  try {
    if (typeof location !== 'undefined' && /[?&]models=1(?:&|$)/.test(location.search)) {
      return true;
    }
    return localStorage.getItem(MODELS_OVERRIDE_KEY) === '1';
  } catch {
    return false;
  }
}

/** The best chain on this browser, or ×1 on a browser that keeps nothing. */
function readStuntBest(): number {
  try {
    const stored = Number(localStorage.getItem(STUNT_BEST_KEY));
    return Number.isFinite(stored) && stored > 1 ? Math.round(stored) : 1;
  } catch {
    return 1;
  }
}

/** The fastest solo mile this browser has driven, or null. */
function readTimeAttackBestMs(): number | null {
  try {
    return parseTimeAttackBest(localStorage.getItem(TIME_ATTACK_BEST_KEY));
  } catch {
    return null;
  }
}

let cityWorkerConfigured = false;
/**
 * MapLibre 6 parses tiles in a separate worker FILE (see the util's own note);
 * one module-level flag keeps a second registration from replacing the first.
 */
function configureCityWorker(): void {
  if (cityWorkerConfigured) {
    return;
  }
  maplibregl.setWorkerUrl(MAPLIBRE_WORKER_URL);
  cityWorkerConfigured = true;
}

/** A paint colour (0…1 channels) as a CSS colour the circle layer can read. */
function rgbCss(rgb: readonly number[]): string {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round((Number(value) || 0) * 255)));
  return `rgb(${channel(rgb[0])}, ${channel(rgb[1])}, ${channel(rgb[2])})`;
}

/**
 * Where each arena prop sits, read back from the collection the layer draws.
 *
 * The centre is the footprint's centroid, which is the position the prop was
 * placed at (a rectangle's corners average to its middle), so a paintball is
 * priced against the same point the scenery was laid out from.
 */
function arenaPropsOf(
  data: FeatureCollection<Polygon>,
): { id: string; lat: number; lon: number; knockable: boolean }[] {
  const props: { id: string; lat: number; lon: number; knockable: boolean }[] = [];
  for (const feature of data.features) {
    const properties = feature.properties ?? {};
    const id = typeof properties['id'] === 'string' ? properties['id'] : '';
    const ring = feature.geometry.coordinates[0];
    if (!id || !ring?.length) {
      continue;
    }
    const lat = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
    const lon = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
    props.push({ id, lat, lon, knockable: Number(properties['knockable']) === 1 });
  }
  return props;
}

/** The chosen hour survives a reload; an unknown value is daylight. */
/**
 * The lights on a cruiser, as a DOM marker.
 *
 * Inline styles for the reason the sign boards and the hydrant plume are: a
 * node built here carries no Angular scoping attribute, so a component rule
 * would never match it. Two halves, red and blue, alternating — the one thing
 * that reads as a police car from across a street.
 */
function policeLightElement(): HTMLElement {
  const element = document.createElement('div');
  element.setAttribute('data-police-light', '1');
  element.style.cssText =
    'position:relative;width:26px;height:14px;pointer-events:none;display:flex;gap:2px;' +
    'align-items:center;justify-content:center;border-radius:4px;' +
    'background:rgba(15,23,42,.72);box-shadow:0 0 6px rgba(2,6,12,.8);';
  const half = (colour: string, delay: number): HTMLElement => {
    const span = document.createElement('span');
    span.style.cssText =
      `display:block;width:9px;height:8px;border-radius:2px;background:${colour};` +
      `box-shadow:0 0 6px ${colour};opacity:.28;`;
    span.animate([{ opacity: 0.24 }, { opacity: 1 }], {
      duration: 260,
      iterations: Infinity,
      delay,
      direction: 'alternate',
      easing: 'steps(1, end)',
    });
    return span;
  };
  element.appendChild(half('#f87171', 0));
  element.appendChild(half('#60a5fa', 130));
  return element;
}

function storedTimeOfDay(): TimeOfDay {
  const raw = localStorage.getItem(TIME_STORAGE_KEY);
  return raw === 'day' || raw === 'dusk' || raw === 'night' ? raw : 'day';
}

/** The wall material the page opens in: concrete unless somebody picked. */
function storedFacadeTone(): FacadeTone {
  const raw = localStorage.getItem(FACADE_STORAGE_KEY);
  return raw === 'mixed' ||
    raw === 'concrete' ||
    raw === 'sandstone' ||
    raw === 'brick' ||
    raw === 'glass'
    ? raw
    : 'mixed';
}

/**
 * Whether the drive follows the clock by itself. OFF by default: a person who
 * picked an hour should not find the page changing it under them, and the
 * chips are the visible promise that it will not.
 */
function storedAutoConditions(): boolean {
  return localStorage.getItem(AUTO_STORAGE_KEY) === '1';
}

/**
 * Whether a drive is heard.
 *
 * ON unless the page was told otherwise: a drive somebody pressed for is a
 * drive they expect to hear, and the chip is one press from silent. Only a
 * stored `'0'` is a no, so an upgrade keeps the sound rather than turning it on.
 */
function storedSoundOn(): boolean {
  return localStorage.getItem(SOUND_STORAGE_KEY) !== '0';
}

/**
 * Terrain drive: a road's coordinates over OSM buildings and AWS terrain.
 *
 * The page asks OpenStreetMap for road geometry and draws that geometry over
 * the basemap's building layer and AWS elevation terrain.
 */
const VICTORY_PIN_KEY = 'thedorey.drive.victoryPin';
const VICTORY_CORNER_KEY = 'thedorey.drive.victoryCorner';
const VICTORY_HINT_KEY = 'thedorey.drive.victoryHintSeen';
const VICTORY_HELP_KEY = 'thedorey.drive.victoryHelpOpen';

/**
 * How long a dragged result must hover the scoreboard before its ring shows.
 * A host may tune it through `window.__THEDOREY_DRIVE_VICTORY_HOVER_MS__`; the
 * config script runs before the bundle, so the value is there from the start.
 */
const VICTORY_HOVER_MS = (() => {
  const raw = Number(
    (window as unknown as { __THEDOREY_DRIVE_VICTORY_HOVER_MS__?: unknown })
      .__THEDOREY_DRIVE_VICTORY_HOVER_MS__,
  );
  return Number.isFinite(raw) && raw >= 0 ? Math.min(5_000, raw) : 150;
})();

/** Where a dragged result settled, remembered for the rest of the session. */
type VictoryCorner = 'tl' | 'tr' | 'bl' | 'br';

/**
 * The corner is kept per ROOM HOST: a page can be wired to more than one room
 * (a local host today, another tomorrow), and a place on the screen is about
 * the host the result came from, not the page's own origin.
 */
function victoryCornerKey(): string {
  try {
    const room = (window as unknown as { __THEDOREY_DRIVE_ROOM__?: unknown })
      .__THEDOREY_DRIVE_ROOM__;
    if (typeof room === 'string' && room.trim()) {
      const host = new URL(room.replace(/^ws/, 'http')).host;
      if (host) {
        return `${VICTORY_CORNER_KEY}:${host}`;
      }
    }
  } catch {
    // A config that will not parse is the default key's business.
  }
  return VICTORY_CORNER_KEY;
}

function readVictoryCorner(): VictoryCorner | null {
  try {
    // Across reloads, not just this tab's session: a corner is a place on the
    // screen a driver chose, and the page should not forget it on refresh.
    const value = localStorage.getItem(victoryCornerKey());
    return value === 'tl' || value === 'tr' || value === 'bl' || value === 'br' ? value : null;
  } catch {
    return null;
  }
}

/** The pin is a session preference: set once, every later result honours it. */
function readVictoryHintSeen(): boolean {
  try {
    return localStorage.getItem(VICTORY_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function readVictoryHelpOpen(): boolean {
  try {
    return localStorage.getItem(VICTORY_HELP_KEY) === '1';
  } catch {
    return false;
  }
}

function readVictoryPin(): boolean {
  try {
    return sessionStorage.getItem(VICTORY_PIN_KEY) === '1';
  } catch {
    return false;
  }
}

@Component({
  selector: 'app-drive',
  templateUrl: './drive.component.html',
  styleUrl: './drive.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // The Overture panel is drawn on when the street is loaded (`leaveDrive`
  // shows the stage, and the panel lives in the setup form), so it is the
  // component that has to be able to render its own template.
  imports: [NgTemplateOutlet],
  // The page asks a backend, not the shell: a public host answers the same
  // six questions from HTTP and this browser's own storage.
  providers: [provideDriveBackend()],
})
export class DriveComponent implements AfterViewInit, OnDestroy {
  private readonly backend: DriveBackend = inject(DRIVE_BACKEND);
  private readonly gamepadService = inject(GamepadService);
  /** The player's own keyboard and controller maps, remembered on this box. */
  private readonly controls = inject(ControlsService);
  readonly multiplayer = inject(MultiplayerService);
  /** The spoken battle assistant: questions, answers and hit callouts. */
  readonly battle = inject(BattleVoiceService);
  /** The shell's own model, asked one question at a time by the coach. */
  private readonly bridge = inject(NativeBridgeService);
  /** The local street recorder: a canvas capture saved to this machine. */
  private readonly recorder = new DriveRecorder();
  readonly recording = signal(false);
  readonly recordClock = signal('0:00');
  /** Whether this browser can record the canvas at all. */
  readonly canRecord = typeof MediaRecorder !== 'undefined';
  private recordTimer: ReturnType<typeof setInterval> | null = null;
  /** Keeps the map painting while a recording runs (see toggleRecording). */
  private recordPaintRaf = 0;
  /**
   * The round whose map this page has already offered the room.
   *
   * One offer per round: the room takes the FIRST street it is handed, so
   * re-sending only adds traffic to a race that is already decided.
   */
  private routeOfferedForRound = 0;

  @ViewChild('stage') private stage?: ElementRef<HTMLElement>;
  @ViewChild('rush') private rush?: ElementRef<HTMLCanvasElement>;
  @ViewChild('cityMap') private cityMapHost?: ElementRef<HTMLElement>;

  /**
   * Whether a road can be read here at all.
   *
   * This is the BACKEND's answer, not `isTauri`: a plain browser fetches
   * Overpass and Open-Meteo itself (both answer `Access-Control-Allow-Origin:
   * *`), so /drive works on the open web instead of telling a visitor it needs
   * the recording box.
   */
  readonly shell = this.backend.online;
  readonly presets = PRESETS;

  /**
   * The landing page's own choices: a city and a ride for SOLO, nothing shared.
   *
   * `soloFlying` is separate from `joinMode` because it is a local mode, not a
   * room's: it decides the physics and the camera without a server, and it is
   * cleared the moment a room is joined.
   */
  readonly soloCity = signal<DrivePlace>(PRESETS[0]);
  readonly soloFlying = signal(false);
  /** The controls sheet: keyboard and controller are two tabs, not one list. */
  readonly controlsOpen = signal(false);
  readonly controlsTab = signal<'keys' | 'pad'>('keys');
  readonly remap = signal<RemapTarget | null>(null);
  readonly controlActions = CONTROL_ACTIONS;
  readonly padActions = PAD_ACTIONS;
  /** The live maps, so a rebind redraws the rows without a reload. */
  readonly controlKeys = this.controls.keys;
  readonly controlPad = this.controls.pad;

  readonly latText = signal(PRESETS[0].lat.toFixed(4));
  readonly lonText = signal(PRESETS[0].lon.toFixed(4));
  private readonly lat = computed(() => this.coordinate(this.latText(), 85));
  private readonly lon = computed(() => this.coordinate(this.lonText(), 180));
  readonly place = computed(() => {
    const lat = this.lat();
    const lon = this.lon();
    return lat === null || lon === null ? 'Not a point on the map yet' : placeText(lat, lon);
  });

  readonly message = signal<string | null>(null);
  readonly sequence = signal<StreetImage[]>([]);
  readonly running = signal(false);
  readonly finished = signal(false);
  readonly speed = signal(0);
  /**
   * Whether the lake's landmark is near enough to name on the stage.
   *
   * Her plaque is a memorial, not a HUD: it appears when the camera is over the
   * water she lies in and is gone by the time the road has left the lake.
   */
  readonly shipNearby = signal(false);
  readonly travelled = signal(0);
  /** The steering REQUEST: a key, a pad, or a stick's own travel. */
  readonly steering = signal(0);
  /** The touch sticks: left drives, right looks, both spring back to centre. */
  readonly touchSteer = signal(0);
  readonly touchThrottle = signal(0);
  readonly touchBrake = signal(0);
  readonly touchLookX = signal(0);
  readonly touchLookY = signal(0);
  /** Knob offsets in px, for the on-screen sticks' own thumbs. */
  readonly leftStick = signal({ x: 0, y: 0 });
  readonly rightStick = signal({ x: 0, y: 0 });
  /**
   * The steering WHEEL, -1..1, as `stepVehicle` has wound it on.
   *
   * `steering` is the request and this is the wheel: a keyboard is a switch and
   * a stick is a spring, and neither is a rack, so a tap that snapped the nose
   * to full lock read as a spin. The car and the wheel graphic follow this, and
   * the room is told `steering` because its own server winds the wheel on.
   */
  readonly steerLock = signal(0);
  /** The drift angle the car is carrying, degrees (positive = nose right). */
  readonly slipDeg = signal(0);
  /**
   * The angle the HUD SHOWS: the slide, or the one that just ended.
   *
   * `slipDeg` is what the tyres are doing this frame, and it is the number the
   * stunt chain is paid from. This is what the driver is TOLD, and it holds a
   * slide for `SLIP_HOLD_MS` after the wheel comes back, so the chip survives
   * the frame the corner ends (see `holdSlip`).
   */
  readonly slipShown = signal(0);
  /** That angle in the HUD's words, while the car is really sliding. */
  readonly slipText = computed(() => slipLine(this.slipShown()));
  readonly slipMarker = computed(() =>
    50 + 46 * Math.max(-1, Math.min(1, this.slipShown() / VEHICLE.slipDeg)),
  );
  private slipHold: SlipHold = { ...SLIP_HOLD_START };
  /**
   * The stunt chain: points a drift, an air and a near miss chain together.
   *
   * `stuntPoints` is the drive's tally and `soloScore` counts it, so a corner
   * taken sideways is worth more than one taken slowly. The multiplier is what
   * a CLEAN run is worth: it lapses when the driving stops being interesting,
   * and a collision ends it where it stands — the points already earned are
   * never taken back, because a chain is a bonus and not a stake.
   */
  readonly stuntPoints = signal(0);
  readonly stuntChain = signal(1);
  readonly stuntPower = signal(0);
  readonly stuntKind = signal<StuntKind | null>(null);
  readonly stuntBest = signal(readStuntBest());
  /** Shown once a chain has something to say: ×1 on an empty bar is noise. */
  readonly stuntVisible = computed(() => this.stuntChain() > 1 || this.stuntPower() > 0);
  readonly stuntName = computed(() => stuntLabel(this.stuntKind()));
  readonly stuntBar = computed(() => Math.round(this.stuntPower() * 100));
  /**
   * How hard the drive LOOKS, 0…1: speed and slide together.
   *
   * The stage's own rush (a vignette and speed streaks, see `.drive-rush`) is
   * driven by this rather than by the speed alone, because a car sliding at
   * 50 looks faster than one cruising at 70, and the picture should agree with
   * the chain that is being paid for the same moment.
   */
  readonly rushLevel = computed(() => {
    const speed = Math.min(1, Math.max(0, (Math.abs(this.speed()) - 40) / 70));
    const slide = Math.min(1, Math.max(0, (Math.abs(this.slipDeg()) - 6) / 22));
    // Keep a faint edge tint even at rest. Zero opacity lets Chromium
    // discard the composited texture until the first acceleration.
    return Math.max(.015, Math.round((speed * .55 + slide * .45) * 100) / 100);
  });
  private stunt: StuntChainState = { ...STUNT_CHAIN_START, best: readStuntBest() };
  /** Traffic cells already counted as a pass, by cell key (see `nearMissAt`). */
  private readonly nearMissSeen = new Map<string, number>();
  readonly driveLat = signal<number | null>(null);
  readonly driveLon = signal<number | null>(null);
  readonly driveBearing = signal(0);
  readonly throttle = signal(false);
  readonly brake = signal(false);
  readonly left = signal(false);
  readonly right = signal(false);
  /** The view height's pads: up and down climb the camera over the street. */
  readonly up = signal(false);
  readonly down = signal(false);
  /** Metres the camera stands above the road; 0 is street level. */
  readonly altitude = signal(0);
  /** A solo car's hop: metres over the road, and the vertical speed behind it. */
  readonly hopAltitude = signal(0);
  private hopMps = 0;
  /**
   * The car's own vertical state over uneven ground: a crest at speed leaves
   * the road, and gravity brings it back. This is not the kicker's hop and not
   * the flier's climb — it is the road falling away under a fast car.
   */
  readonly hillAltitude = signal(0);
  private hillAir: HillAirState = {
    airborne: false,
    altitudeM: 0,
    climbMps: 0,
    groundM: null,
    riseMps: 0,
  };
  /** `Air 4 m` while the car is over the road, or null. */
  readonly hopText = computed(() =>
    hopLine(
      Math.max(this.hopAltitude(), this.hillAltitude(), this.multiplayer.self()?.altitude ?? 0),
    ),
  );
  /**
   * The camera's height: the view's Up/Down plus the car's own hop — the solo
   * one, or the room's, which is where the hits are decided.
   */
  readonly viewAltitude = computed(
    () =>
      this.altitude() +
      this.hopAltitude() +
      this.hillAltitude() +
      (this.roomFlying() ? 0 : this.flightAltitude()),
  );
  /** One press of the kicker, spent by the frame that sends it. */
  readonly jump = signal(false);
  readonly altitudeText = computed(() => altitudeLine(this.altitude()));
  readonly cityReady = signal(false);
  readonly cityError = signal<string | null>(null);
  readonly collision = signal<'building' | 'traffic' | null>(null);
  private lastTrafficContact = -Infinity;
  /** Impact speed of the last crash, shown on the collision chip. */
  readonly impactMph = signal(0);
  /** True for a moment after a crash, to flash the stage edge. */
  readonly impactFlash = signal(false);
  private impactTimer: ReturnType<typeof setTimeout> | null = null;
  /** Short-lived solo input feedback (paintball fired, hop, hop needs speed). */
  readonly actionNote = signal<string | null>(null);
  private actionNoteTimer: ReturnType<typeof setTimeout> | null = null;
  /** True when the player hid the secondary environmental HUD chips. */
  readonly hudCompact = signal(false);
  /** The last time the page itself called out a car ahead on the road. */
  private lastTrafficWarningAt = 0;
  /**
   * Every extrusion the car is stopped by, by id.
   *
   * On the HUD because it is a fact about the picture on screen: a building
   * that stops the car and cannot be seen (a wall layer with no roof cap, an
   * Overture set that never arrived) reads as an invisible wall, and the ids
   * are the only way to ask the page WHICH data set is standing there.
   */
  readonly extrusionIds = signal('');
  /**
   * The facade image the walls really carry, and whether the ground photo is on.
   *
   * Both are read back off the map rather than remembered from the press that
   * asked for them: "I pressed Day and the walls kept the night grid" is a
   * question a screenshot cannot settle, and these two fields answer it.
   */
  readonly patternId = signal('');
  readonly imageryState = signal('');
  /**
   * The ground surfaces whose pattern the map is really drawing.
   *
   * `addImage` succeeding is not the same as a layer wearing the tile: a basemap
   * that refuses a `fill-pattern` keeps its flat colour, and nothing on screen
   * says which of the five surfaces took it. Read back off the map like
   * `data-extrusions`, so a ground that silently fell back to the basemap's own
   * green reads as a missing name rather than as a field nobody questions.
   */
  readonly groundIds = signal('');
  /** What the map is really painting as civic walls, read back per layer. */
  readonly civicKinds = signal('');
  /** The painted footprints, and the document the source was last handed. */
  private civicData: ReturnType<typeof civicBuildingCollection> | null = null;
  private civicKey = '';
  /**
   * What the light switch did to the basemap's walls: `pattern` (night), `clear`
   * (day, nothing was painted), or `rebuild` (day, the layer had to be re-added
   * because the pattern would not come off). A screenshot cannot tell `clear`
   * from `rebuild`, and only the second one fixes the picture.
   */
  readonly facadeSwap = signal('');
  /**
   * The collision in words: a wall is scraped past, a car is hit.
   *
   * A building says which way OUT as well, because nose-first at a wall is the
   * one pose the car cannot steer out of: the wheel is priced by speed and every
   * degree of turn about its own centre digs a front corner further in, so the
   * way off the wall is reverse. A driver who only ever holds the throttle used
   * to sit at `0 mph` with a chip that named the wall and nothing else.
   */
  /**
   * What the player has to hold to back off a wall.
   *
   * A pad's left trigger IS the brake-and-reverse pedal here (`press(6)`), so a
   * driver on a controller is not sent looking for an S key they cannot press.
   * The key is only named when that is actually what is under their hands.
   */
  private readonly reverseControl = computed(() => (this.controllerName() ? 'LT' : 'S'));
  readonly collisionText = computed(() => {
    const impact = this.impactMph() > 0 ? ` · ${this.impactMph()} mph impact` : '';
    if (this.collision() === 'traffic') {
      return `Collision — traffic${impact}`;
    }
    if (this.collision() !== 'building') {
      return null;
    }
    // A room's car has no reverse — `integrateTo` in host/room.mjs clamps the
    // speed at zero — so the way off a wall there is the wheel the room keeps
    // answering (`WALL_TURN_DEG_PER_SEC`). Selling reverse to a driver who
    // cannot use it is the advice that made a stopped car look broken.
    if (this.multiplayer.status() !== 'off') {
      return `Collision — building${impact} · steer out`;
    }
    return `Collision — building${impact} · hold ${this.reverseControl()} to reverse`;
  });
  /**
   * The controls line, in whichever hands are on the controls.
   *
   * The same sentence names keys or a pad's buttons. It follows the pad the page
   * is already reading (`controllerName`), so a pad plugged in mid-drive swaps
   * the line with the input, and pulling it out swaps it back.
   */
  readonly controlsText = computed(() => {
    const pad = this.controllerName() !== null;
    // The line names the presses that DO something in this mode: a plane has no
    // roof turret or kicker, and a solo car has no room to fire into.
    if (this.pilotActive()) {
      return pad ? padFlightControlsLine(this.controlPad()) : keyFlightControlsLine(this.controlKeys());
    }
    if (this.multiplayer.status() === 'off') {
      return pad ? padSoloControlsLine(this.controlPad()) : keySoloControlsLine(this.controlKeys());
    }
    return pad ? padControlsLine(this.controlPad()) : keyControlsLine(this.controlKeys());
  });
  /**
   * Engine and brake sound, synthesized in the page (see `EngineSound`).
   *
   * Persisted, and separate from the other chips because it is the one thing on
   * this page that makes a NOISE: a kiosk left on a street must be one press
   * from silent, not a mute on the TV.
   */
  readonly soundOn = signal(storedSoundOn());
  private readonly engineSound = new EngineSound();
  /** The last prop the car knocked over, for the HUD to say out loud. */
  readonly knockedLine = signal<string | null>(null);
  /** The knock line is fading out before its timer removes it. */
  readonly knockFading = signal(false);
  /** The cars on the glass behind the car, nearest first (`mirrorView`). */
  readonly mirror = signal<MirrorCar[]>([]);
  /**
   * The police: cruisers posted on this street, and whether one is behind.
   *
   * Three surfaces read this and each says something different. `policeMode` is
   * the HUD chip and the strobe, `policeLimit` is the limit the car is judged
   * against (the road's own class, via `speedLimitMph`), and `patrol` is the
   * geometry the models, the mirror and the markers are drawn from — so a
   * cruiser cannot be in one place on the glass and another on the road.
   */
  readonly policeMode = signal<'none' | 'chase' | 'pulled'>('none');
  readonly policeLimit = signal(speedLimitMph(null));
  readonly policeText = computed(() => {
    const mode = this.policeMode();
    if (mode === 'none') {
      return null;
    }
    const limit = this.policeLimit();
    // "Pulled over" is a state the car is in, not a cruiser behind it: the chip
    // said "Pulled over" while the car was still rolling at 38 mph (bench
    // 2026-12-11). The lights are what the driver can see, so they are what the
    // chip names.
    return mode === 'pulled'
      ? `🚓 Police behind you — ${limit} mph limit`
      : `🚨 Police pursuit — ${limit} mph limit`;
  });
  private patrol: PoliceUnit[] = [];
  private policeMarkers = new Map<number, maplibregl.Marker>();
  /** Rounds the solo patrol has fired that have not landed yet. */
  private soloPoliceShots: SoloPoliceShot[] = [];
  /** Rounds this solo flier has fired that are still crossing the street. */
  private soloFlightShots: SoloFlightShot[] = [];
  private soloShotId = 0;
  private lastPoliceShotAt = 0;
  /** How long the car has been this far over the limit, and how long it has been calm. */
  private overLimitMs = 0;
  private calmMs = 0;
  /** The last thing the police would call an infraction, on `performance.now`. */
  private lastInfractionMs: number | null = null;
  /** Stop signs this drive has already run, so one junction is one offence. */
  private ranStops = new Set<string>();
  /** Which cruiser is on the car, or -1. */
  private chaser = -1;
  /** When the current pursuit began, so a car far off at the start is not "lost". */
  private chaseAtMs = 0;
  /** A mirror is drawn while a drive is: on a parked car it is just a frame. */
  readonly mirrorOn = computed(() => this.running() && this.cityPoint() !== null);
  readonly controllerName = signal<string | null>(null);
  /**
   * Free look: the camera turns on the car without the car moving.
   *
   * Off by default, because a page whose whole job is looking down the road
   * should start aimed down it. On, a drag (or Q/E and R/F) turns the compass
   * and tips it toward the ground, and the car's own position and heading are
   * untouched — the road is the reference the look is measured from.
   */
  readonly lookActive = signal(false);
  readonly lookYaw = signal(0);
  readonly lookPitch = signal<number>(CITY_HOOD.pitch);

  /**
   * What the roof turret is doing: manual (it follows the view), or its radar
   * armed for the nearest car / the street's own foe.
   *
   * MANUAL by default. The radar used to be armed on joining, and a bench join
   * that pressed nothing at all was credited 16 points and rank 1 four seconds
   * later (2026-12-11): a turret that aims and fires by itself is a spectator's
   * score, not a driver's. `T`, the chip in the HUD and Y on a pad all cycle
   * it, so the radar is one press away for anyone who wants it.
   */
  readonly turretMode = signal<'manual' | 'near' | 'foe'>('manual');
  /** The chip's own wording. */
  readonly turretLabel = computed(() =>
    this.pilotActive()
      ? '🎯 Gatling forward'
      : this.turretMode() === 'manual'
        ? '🎯 Turret manual'
        : this.turretMode() === 'foe'
          ? '🎯 Turret: phoenix'
          : '🎯 Turret: cars',
  );
  /** The windshield's word for the same mode, short enough for a cell. */
  readonly turretModeLabel = computed(() =>
    this.pilotActive()
      ? 'FORWARD'
      : this.turretMode() === 'manual'
        ? 'MANUAL'
        : this.turretMode() === 'foe'
          ? 'AUTO · PHOENIX'
          : 'AUTO · CARS',
  );
  /**
   * The turret's scope, in the car's own frame: x/y are percentages of the
   * half-width, the car at the centre and its nose up.
   *
   * A picture of the ROOM's contacts, not a second radar: `lock` is the id the
   * room's own scan is holding (see `stepTurret`), and `near` says whether a
   * 38 m ball can reach that far.
   */
  readonly radar = computed(() => {
    const self = this.multiplayer.self();
    if (!self || self.health <= 0) {
      return {
        contacts: [],
        lock: null as string | null,
        lockReach: false,
        lockReachText: '',
        pilotTarget: null as { id: string; name: string; reachText: string } | null,
      };
    }
    const rows = this.multiplayer
      .players()
      .filter((player) => player.id !== self.id && player.health > 0)
      .map((player) => {
        const metres = radarMetres(self.lat, self.lon, player.lat, player.lon);
        const bearing = radarBearing(self.lat, self.lon, player.lat, player.lon);
        const relative = ((bearing - self.bearing + 540) % 360) - 180;
        const radius = Math.min(metres / TURRET_RADAR_M, 1) * 46;
        // The same reach the room's gun has: 38 m and an arc at 45° or under.
        // The scope and the target line say WHY a contact cannot be painted.
        const reachText = paintballReachText(
          metres,
          (Number(player.altitude) || 0) - ((Number(self.altitude) || 0) + MUZZLE_HEIGHT_M),
        );
        return {
          id: player.id,
          name: player.name,
          metres: Math.round(metres),
          bearing,
          /** The street's own foe is not a driver, and the scope says so. */
          foe: isBossId(player.id),
          hot: player.id === self.lock,
          near: reachText === '',
          reachText,
          x: Math.sin((relative * Math.PI) / 180) * radius,
          y: -Math.cos((relative * Math.PI) / 180) * radius,
        };
      });
    const lock = self.lock ?? null;
    const locked = lock ? rows.find((contact) => contact.id === lock) : undefined;
    // A plane has no turret lock: the room's aim assist leads the nearest
    // contact inside a 9-degree cone off its nose, so that contact is what its
    // target line speaks about.
    const ahead = this.pilotActive()
      ? rows
          .filter(
            (contact) =>
              contact.metres <= TURRET_RADAR_M &&
              Math.abs(((contact.bearing - self.bearing + 540) % 360) - 180) <= AIM_CONE_DEG,
          )
          .sort((left, right) => left.metres - right.metres)[0]
      : undefined;
    return {
      contacts: rows
        .filter((contact) => contact.metres <= TURRET_RADAR_M)
        .sort((left, right) => left.metres - right.metres)
        .slice(0, 10),
      lock,
      lockReach: !!locked && locked.near,
      lockReachText: locked && !locked.near ? locked.reachText : '',
      pilotTarget: ahead ? { id: ahead.id, name: ahead.name, reachText: ahead.reachText } : null,
    };
  });

  /**
   * The room's top speed, and the page's own ceiling.
   *
   * It mirrors `DRIVE.maxMph` on purpose: a free-for-all used to stop at 55 mph
   * while a solo drive allowed 120, so the room is stated here rather than
   * discovered at a standstill. The server (`multiplayer.rs`) enforces the same
   * number, so this is a label, not a second limit.
   */
  readonly roomTopSpeedMph = 120;
  /** The room's flying ceiling, `multiplayer::FLY_MAX_SPEED_MPH`. */
  readonly flyTopSpeedMph = 180;
  readonly lookText = computed(() =>
    this.lookActive() ? lookLine(this.lookYaw(), this.lookPitch()) : null,
  );
  /**
   * The free look a right stick turned on, rather than the chip.
   *
   * Only a stick's look springs back: a look somebody ASKED for with the chip,
   * a drag or Q/E stays where it is put, because that is a decision. Keeping
   * the two apart is what lets a released stick aim the camera down the road
   * again without taking a mode away from a person who chose it.
   */
  private lookStickEngaged = false;
  /**
   * The windshield's own cluster, in the street camera only.
   *
   * The corner HUD is a status panel and stays; this is the same numbers where
   * a driver actually looks, which is what answers "which way am I facing?"
   * while a right stick has turned the camera off the road. It is decorative
   * (`aria-hidden`) on purpose: every fact on it is already in the HUD's own
   * text, and reading one speed out twice is worse than not at all.
   */
  readonly windshield = computed(() => {
    if (!this.running()) {
      return null;
    }
    const city = this.cityHud();
    if (!city) {
      return null;
    }
    const bearing = Number(city.bearing);
    const degrees = Number.isFinite(bearing) ? ((bearing % 360) + 360) % 360 : 0;
    const self = this.multiplayer.self();
    return {
      speed: city.speed,
      // A room's ceiling, beside the live speed: the join tooltip says it once,
      // but a driver mid-race looks here. A solo drive's ceiling is the pedal's
      // own, which the speedometer already reads by stopping at it.
      ceiling:
        this.multiplayer.status() === 'online'
          ? `top ${this.roomTopSpeedMph} mph`
          : this.soloFlying()
            ? `top ${this.flyTopSpeedMph} mph`
            : null,
      heading: city.heading,
      bearing: degrees,
      altitude: this.pilotActive() ? this.flightText() : this.altitudeText(),
      street: city.street,
      look: this.lookActive() ? lookLine(this.lookYaw(), this.lookPitch()) : null,
      // A compass TAPE, not a dial: the marks slide with the bearing (two
      // pixels a degree) while the degrees below them are the truth, so a turn
      // reads as motion without claiming a mark is an exact heading.
      tape: -degrees * 2,
      // The turret is a ROOM's: a solo drive has a gun on the nose and no radar
      // to draw, so the whole row is absent there. `turret` is what the room
      // last reported, or the nose while the barrel has not left it.
      turret: this.multiplayer.status() === 'online' ? Math.round(self?.turret ?? degrees) : null,
      mode: this.turretMode(),
      auto: this.turretMode() !== 'manual',
      turretMode: this.turretModeLabel(),
      lock: self?.lock ?? null,
      contacts: this.radar().contacts,
      lockReach: this.radar().lockReach,
      lockReachText: this.radar().lockReachText,
      /** The plane's forward aim-assist contact, when one is in its cone. */
      pilotTarget: this.radar().pilotTarget,
      /** The car's own hop, in the HUD's words, or null on the road. */
      air: this.hopText(),
    };
  });
  /** The chips, and the hour this drive is at. */
  readonly times = TIME_OF_DAY;
  readonly timeOfDay = signal<TimeOfDay>(storedTimeOfDay());
  private readonly vehicleSun = computed(() => {
    const sun = sunFromLook(timeOfDayLook(this.timeOfDay()));
    const azimuth = sun.azimuthDeg * Math.PI / 180;
    const elevation = sun.altitudeDeg * Math.PI / 180;
    const horizontal = Math.cos(elevation);
    return new Float32Array([
      horizontal * Math.sin(azimuth), -horizontal * Math.cos(azimuth), Math.sin(elevation),
    ]);
  });
  readonly facadeTone = signal<FacadeTone>(storedFacadeTone());
  /** Following the box's clock and its weather, rather than a chosen hour. */
  readonly autoConditions = signal(storedAutoConditions());
  /** The last weather reading at the drive's own coordinates, if any. */
  readonly weather = signal<WeatherNow | null>(null);
  /** The places tagged around this road: hospitals, schools, brands. */
  readonly pois = signal<Poi[]>([]);
  /** The crossings along this street, and whether a signal stands at each. */
  readonly intersections = signal<RoadIntersection[]>([]);
  /** The freeway's numbered junctions, in the order the drive meets them. */
  readonly exits = signal<FreewayExit[]>([]);
  /** What the map is really carrying as signage, read back for the HUD. */
  readonly signageKinds = signal('');
  /** The signs standing on the map, keyed by what they are and which place. */
  private readonly signageMarkers = new Map<string, maplibregl.Marker>();
  private signageKey = '';
  readonly roamBusy = signal(false);
  readonly roamLabel = signal<string | null>(null);
  /**
   * Whether the provenance sentence is open, rather than the one-line chip.
   *
   * The sentence is 200 characters of map-service bookkeeping and it used to
   * sit over the bonnet for the whole drive (measured 2026-12-11: 499x63 px).
   * It opens on arrival, closes itself after a few seconds, and the chip that
   * remains opens it again on a press.
   */
  readonly noteOpen = signal(false);
  private noteTimer: ReturnType<typeof setTimeout> | null = null;
  /** The chip: the street and the day, without the bookkeeping. */
  readonly roamChip = computed(() => {
    const label = this.roamLabel();
    if (!label) {
      return '';
    }
    const street = label.match(/^([^—(]+?)(?:\s*\([^)]*\))?\s+(?:from|—)/)?.[1]?.trim();
    const day = label.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    const when = day ? ` · ${day}` : '';
    return street ? `${street}${when} · OSM` : `Street data${when} · OSM`;
  });
  /** Why the press is spending a map request, while `roamBusy` is on. */
  readonly roamWhy = signal<string | null>(null);
  /**
   * The same reason, over the stage, while an immersive drive is rebuilding.
   *
   * A retry runs under an immersive drive, where the setup panel that carries
   * `roamWhy` is hidden — and "Building route…" on a button nobody can see is
   * not a reason. Null in Setup, so the same sentence is not printed twice.
   */
  readonly stageRoamWhy = computed(() => (this.roamBusy() ? this.roamWhy() : null));
  /**
   * The PMTiles address THIS street uses, and the one the map is drawing now.
   *
   * Per street, not per browser: an empty value here is what puts the basemap's
   * own OpenStreetMap extrusions back when the next street loads.
   */
  readonly overtureText = signal('');
  readonly overtureUrl = signal('');
  readonly overtureNote = signal<string | null>(null);
  /** The Overture panel, drawn over the street instead of in Setup. */
  readonly overtureOpen = signal(false);
  /** The addresses this browser remembers, and which street is loaded. */
  private overtureStreets: OvertureStreet[] = readOvertureStreets();
  private overtureKey: string | null = null;
  /** Whether the aerial photograph is wanted, at the hours it can be shown. */
  readonly imageryOn = signal(storedImageryOn());
  /** The streets an OpenStreetMap roam runs along, for the HUD to name. */
  readonly roamSegments = signal<RoamSegment[]>([]);
  /**
   * Whether this drive is the straight-line stand-in rather than a road.
   *
   * The note above the stage says it once, at the press; a person who looked
   * away then comes back to a car on a line that looks like a street. The HUD is
   * the one place that is still on screen while driving, so it says it there too.
   */
  readonly roamStraight = signal(false);
  readonly roamStraightText = computed(() =>
    this.roamStraight() ? 'straight line — not a mapped road' : null,
  );
  /**
   * How busy the road under the car is, and the cars that say so.
   *
   * The level is a MODEL moved by the hour, the road's class and the weather,
   * plus AZ 511's own incidents within three kilometres — and the HUD says which
   * of the two it is. A box with no key (or a refused one) keeps the estimate and
   * names the reason, because a drive must not lose its traffic level to a
   * credential; what it must never do is call an estimate live.
   */
  readonly clockHour = signal<number | null>(null);
  readonly clockDay = signal(new Date().getDay());
  private readonly trafficLive = signal(false);
  private readonly trafficNear = signal<{
    incidents: number;
    closures: number;
    nearest: string | null;
  }>({ incidents: 0, closures: 0, nearest: null });
  private readonly trafficError = signal<string | null>(null);
  /** The hour the estimate is priced at: the clock's, or the chip's own. */
  readonly trafficHour = computed(() => this.clockHour() ?? TIME_OF_DAY_HOUR[this.timeOfDay()]);
  readonly traffic = computed(() => {
    const near = this.trafficNear();
    return trafficCondition({
      hour: this.trafficHour(),
      weekday: this.clockDay(),
      roadClass: roadClassAt(this.roamSegments(), this.travelled()),
      weather: this.weather(),
      incidents: near.incidents,
      closures: near.closures,
      nearest: near.nearest,
      live: this.trafficLive(),
      error: this.trafficError(),
    });
  });
  readonly trafficText = computed(() => this.traffic().label);
  readonly trafficNote = computed(() => this.traffic().note);
  readonly trafficLevel = computed(() => this.traffic().level);
  readonly trafficVehicles = computed(() => this.traffic().vehicles);
  /**
   * The roadside board the car is about to pass, and what it says.
   *
   * AZ 511's signs are state-wide and cached by the shell, so the page keeps
   * every one it was sent and asks `nearestSign` for the board inside
   * `SIGN_RADIUS_M` of the car's own point on the route — a sign on the next
   * freeway is somebody else's message. Nothing is shown when nothing is near,
   * which is silence rather than a claim that the road has no signs.
   */
  readonly signs = signal<Az511MessageSign[]>([]);
  readonly nearSign = computed(() => {
    const point = this.cityPoint();
    if (!point) return null;
    return nearestSign(this.signs(), point.lat, point.lon, SIGN_RADIUS_M);
  });
  readonly signHeading = computed(() => {
    const near = this.nearSign();
    if (!near) return null;
    const where = near.sign.name || near.sign.roadway || 'message sign';
    return `${where} · ${signDistanceText(near.distanceM)}`;
  });
  readonly signBoard = computed(() => {
    const near = this.nearSign();
    return near ? signLines(near.sign) : [];
  });
  /**
   * AZ 511's regional notices, filtered to what is in force when they landed.
   *
   * An alert names counties rather than a point, so it is never an object on the
   * road: the HUD carries the most important current one as a warning line. The
   * filter runs on the read (which is already every five minutes), not in a
   * computed, because a clock inside a computed is a value nothing invalidates.
   */
  readonly alerts = signal<Az511Alert[]>([]);
  readonly alertLine = computed(() => {
    const first = this.alerts()[0];
    return first ? alertHeadline(first) : null;
  });
  readonly alertWhere = computed(() => {
    const first = this.alerts()[0];
    return first ? alertRegionsText(first) : null;
  });
  readonly alertMore = computed(() => Math.max(0, this.alerts().length - 1));
  /** One row per notice, with its window read off its own stamps. */
  readonly alertList = computed(() =>
    this.alerts().map((alert) => ({
      id: alert.id,
      headline: alertHeadline(alert),
      where: alertRegionsText(alert),
      until: alertUntilText(alert.end_ms),
      high: alert.high_importance,
    })),
  );
  /** The mode the NEXT join uses, remembered across visits. */
  readonly joinMode = signal<MultiplayerMode>(readJoinMode());
  /**
   * Who the room is holding, as the lobby's own read describes them.
   *
   * This exists for the person deciding WHICH MODE to join as: a room with three
   * fliers and no car is a different proposition from an empty one, and the mode
   * buttons alone cannot say it. `null` is a failed read and draws nothing.
   */
  readonly roomPreview = signal<RoomPreview | null>(null);
  /**
   * The host's own leaderboard, for the lobby.
   *
   * `/leaderboard.json` and `/stats` are the HOST's routes (the numbers are the
   * room's, written down by `stats.mjs`); on a static dev server they answer
   * with nothing and this stays null, so the card is absent rather than empty.
   * `/stats` is by cookie, so "your best" needs no identity the page could forge.
   */
  readonly hostBoard = signal<HostBoardRow[] | null>(null);
  readonly hostYou = signal<HostBoardYou | null>(null);
  /** True while the board on screen is the cached copy, before the host answers. */
  readonly hostBoardCached = signal(false);
  /**
   * True while the board came from the SHELL's own room.
   *
   * The app's room keeps the same table the standalone host serves, but it has
   * no `/leaderboard` page to link to, so the card says "this box" and drops
   * the link rather than offering a route that does not exist.
   */
  readonly hostBoardLocal = signal(false);
  /** The host's round length as `/leaderboard.json` states it, when it does. */
  readonly hostRoundMs = signal<number | null>(null);
  /** The round whose end last refreshed the board, so a snapshot is not a poll. */
  private boardRound = -1;
  readonly roomPreviewText = computed(() => roomPreviewLine(this.roomPreview()));
  /**
   * The host's round length, as the start card quotes it: "5:00".
   *
   * The room names a full round in its own match row (`matchMs`), so a host that
   * runs two-minute rounds says so before anyone joins instead of the card
   * promising five. Null on a page with no room, where the card keeps its old
   * sentence.
   */
  readonly roundLengthLabel = computed(() => {
    const preview = this.roomPreview();
    // The JSON board is the host's own statement; the room status is the
    // fallback for a host whose board is empty or older.
    const ms = this.hostRoundMs() ?? preview?.roundMs ?? preview?.match?.matchMs;
    return Number.isFinite(ms) && (ms ?? 0) > 0 ? matchClockText(ms ?? 0) : null;
  });
  /** The hover delay the page was configured with, quoted on the start card. */
  readonly victoryHoverMs = VICTORY_HOVER_MS;
  /** The previewed room's own size, when it already has a street to keep. */
  readonly roomOwnMapSize = computed(() => {
    const preview = this.roomPreview();
    if (!preview?.map || preview.route < 2) {
      return null;
    }
    return `${(preview.map.radiusM / 1609.344).toFixed(1)} mi`;
  });
  /**
   * The lobby's corridor sketch.
   *
   * A stroke of the boundary's full width around the street's centreline IS the
   * corridor (round caps and joins), scaled into a square viewBox. The radius
   * is part of the extent, so a five-mile corridor around a short street draws
   * as the wide blob it is rather than as a thin line that would lie about it.
   */
  readonly roomPreviewMap = computed(() => {
    const map = this.roomPreview()?.map;
    if (!map || map.path.length < 2) {
      return null;
    }
    const midLat = map.path.reduce((sum, point) => sum + point.lat, 0) / map.path.length;
    const cos = Math.max(0.01, Math.cos((midLat * Math.PI) / 180));
    const xs = map.path.map((point) => point.lon * 111_320 * cos);
    const ys = map.path.map((point) => point.lat * 111_320);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const size = Math.max(maxX - minX + 2 * map.radiusM, maxY - minY + 2 * map.radiusM, 1);
    const scale = 88 / size;
    const centreX = (minX + maxX) / 2;
    const centreY = (minY + maxY) / 2;
    const points = map.path
      .map((point, index) => {
        const x = 50 + (xs[index] - centreX) * scale;
        const y = 50 - (ys[index] - centreY) * scale;
        return `${x.toFixed(2)},${y.toFixed(2)}`;
      })
      .join(' ');
    return {
      points,
      stroke: Math.max(0.5, 2 * map.radiusM * scale),
      caption: `${(map.radiusM / 1609.344).toFixed(1)} mi`,
    };
  });
  /**
   * The round the room is playing, and its clock.
   *
   * The clock is the ROOM's (`remainingMs`, re-sent every tick), never a timer
   * kept here: two pages in one round must read the same second, and a tab that
   * slept through a minute comes back to the right one.
   */
  readonly match = computed(() => this.multiplayer.match());
  readonly matchClock = computed(() => matchClockText(this.match()?.remainingMs ?? 0));
  /**
   * The street this page offered for the round after this one.
   *
   * A saved row can name itself, so the board can say WHAT is coming instead of
   * "the next one in". Cleared the moment a round is live: "next up" is a
   * promise about a street nobody is driving yet.
   */
  private readonly nextMapName = signal('');
  readonly nextMapLine = computed(() => {
    const name = this.nextMapName();
    return name ? `next up: ${name}.` : 'the next map is the next one in.';
  });
  /**
   * Whether the room already has a street to hand a joiner.
   *
   * A room's route travels in `hello`, so a page with no street of its own can
   * join one that has: this is what makes the join row reachable from Setup.
   */
  readonly roomHasRoute = computed(() => (this.roomPreview()?.route ?? 0) >= 2);
  /**
   * How many fliers this page is drawing as 3D planes rather than dots.
   *
   * The HUD carries it (`data-plane-models`) so a live probe can tell the model
   * path from the software fallback without pretending a flat dot is a plane.
   */
  readonly planeModels = signal(0);
  /**
   * The attitude actually drawn on each plane, as `name:pitch:roll`.
   *
   * `data-flight` carries this page's own attitude only, and "the other flier
   * banks" is a claim a screenshot of two model planes cannot settle. This line
   * lets a probe see the room's roll reach the draw.
   */
  readonly planeAttitudes = signal('');
  /**
   * The room's foe, when it is aloft, as the room describes it.
   *
   * Read off `players` and not off the 3D layer, so the boss bar and its
   * announcement work on a box that draws the flat dots too.
   */
  readonly foe = computed(
    () => this.multiplayer.players().find((player) => isBossId(player.id)) ?? null,
  );
  /** Everyone in the room who is a person, the foe excluded. */
  readonly roomPlayers = computed(() =>
    this.multiplayer.players().filter((player) => !isBossId(player.id)),
  );
  /**
   * The room's next gate, its range and the arrow to steer by.
   *
   * A lap is five gates the ROOM counts (`updateCheckpoints`), and nothing on
   * screen used to say where they were: a bench drive held 120 mph for 24 s and
   * still read "lap 0", with no way to tell a clean run from a lost one
   * (2026-12-11). The numbers are the snapshot's own — `checkpoint`, `lap` —
   * read through `checkpointAim`, which is the room's maths and not a second
   * answer to "which gate is next?".
   */
  readonly checkpointGuide = computed(() => {
    if (this.match()?.race && this.match()?.state === 'ended') return null;
    if (!this.multiplayer.online() || this.pilotActive()) {
      return null;
    }
    const self = this.multiplayer.self();
    if (!self || self.health <= 0) {
      return null;
    }
    return checkpointAim({
      route: this.multiplayer.route(),
      lat: self.lat,
      lon: self.lon,
      bearing: self.bearing,
      checkpoint: self.checkpoint,
      lap: self.lap,
    });
  });
  /** Where the gate is off the nose, degrees clockwise: the arrow's own turn. */
  readonly checkpointOff = computed(() => this.checkpointGuide()?.off ?? 0);
  readonly checkpointText = computed(() => {
    const guide = this.checkpointGuide();
    if (!guide) {
      return null;
    }
    // A gate can be a mile away on a long street, so the range changes units
    // where the battle assistant's does rather than printing four digits.
    const range =
      guide.metres < 1_000
        ? `${Math.round(guide.metres)} m`
        : `${(guide.metres / 1_609.344).toFixed(1)} mi`;
    const gate = `⛳ Gate ${guide.gate}/${guide.gates} · ${range}`;
    if (this.raceLive()) {
      return guide.gate === guide.gates
        ? `${guide.lap + 1 >= RACE_LAPS ? '🏁 Finish' : 'Lap line'} · ${range}`
        : gate;
    }
    return `${gate} · lap ${guide.lap}`;
  });
  /**
   * True while the room is running a competitive lap race.
   *
   * The room's own flag, not a mode this page remembers: a race that ends
   * clears it, and a page that kept its own would keep a lap chip over a
   * free-for-all street.
   */
  readonly raceLive = computed(() => this.match()?.race === true);
  readonly gridSeconds = computed(() => Math.ceil((this.match()?.countdownMs ?? 0) / 1000));
  /**
   * What the map really paints for the race, read back off the style.
   *
   * The gold line and the gate markers are the only things on the street that
   * say a race is on, and a paint call another read overwrote leaves no trace
   * in a picture of a night street. These are the facts a live check measures.
   */
  readonly raceRoutePaint = signal('');
  readonly raceGateCount = signal(0);
  /** `Lap 2 of 3`, from the laps the room has counted for this car. */
  readonly raceLapText = computed(() =>
    this.raceLive() ? raceLapText(this.multiplayer.self()?.lap ?? 0) : null,
  );
  /**
   * This car's place in the field, by the room's own winner rule.
   *
   * Read off the same rows the scoreboard draws, so the chip and the table
   * cannot name two different leaders.
   */
  readonly racePlace = computed(() =>
    this.raceLive() ? racePlace(this.roomPlayers(), this.multiplayer.playerId()) : null,
  );
  readonly racePositionText = computed(() => racePositionText(this.racePlace()));
  /** The race's length, for the scoreboard's `lap 2/3`. */
  readonly raceLaps = RACE_LAPS;
  /**
   * The scoreboard's rows: race order while a race is live, seat order otherwise.
   *
   * The room seats players in join order, so numbering that list during a race
   * would call the first person in "1." whatever the laps said. The rows are the
   * same objects, so the health bar, the crown and the bot tag are unchanged.
   */
  readonly scoreboardRows = computed(() =>
    this.raceLive() ? raceOrder(this.roomPlayers()) : this.roomPlayers(),
  );
  /**
   * Whether THIS page is flying.
   *
   * Before a join the answer is the choice on screen; once the room answers it
   * is the room's own mode for this player, because that is where the altitude
   * and the hits live.
   */
  readonly flying = computed(
    () =>
      (this.multiplayer.status() === 'off'
        ? this.joinMode()
        : this.multiplayer.selfMode()) === 'fly',
  );
  /**
   * Whether this page is IN a room as a flier.
   *
   * `flying()` answers the lobby choice too, because the join button and the
   * room-state line are read before a join. Anything that changes how the car
   * DRAWS must ask this instead: a remembered "flying" would otherwise park a
   * solo drive's view height and point its camera at a plane that is not there.
   */
  readonly roomFlying = computed(
    () => this.multiplayer.status() !== 'off' && this.multiplayer.selfMode() === 'fly',
  );
  /**
   * Whether the camera is an aircraft's: a room's flier, or a solo flight.
   *
   * Everything that changes how the world is FRAMED asks this, because a solo
   * pilot has no room row to read and is still not a car on the road.
   */
  readonly pilotActive = computed(() => this.roomFlying() || this.soloFlying());
  /** The aircraft's height, smoothed from the room's own poses or the solo climb. */
  readonly flightAltitude = signal(0);
  /** A solo plane's nose, degrees: a climb raises it, a descent lowers it. */
  private readonly soloPitch = signal(0);
  /** Nose attitude, degrees, straight from the room's own row for this player. */
  readonly flightPitch = computed(() => {
    if (this.soloFlying()) {
      return this.soloPitch();
    }
    const pitch = this.multiplayer.self()?.pitch ?? 0;
    return Number.isFinite(pitch) ? pitch : 0;
  });
  /**
   * How far this page's own plane is banked, straight from the room's row.
   *
   * The bank used to be derived here from the steering REQUEST, because the
   * room's wheel never came back. It does now (`roll`), which is the same answer
   * for this plane and an answer at all for everyone else's.
   */
  readonly flightBank = computed(() => {
    if (this.soloFlying()) {
      // A slight lean into the strafe, not a turn: the plane is sliding.
      return flightBankDeg(this.steerLock());
    }
    const roll = this.multiplayer.self()?.roll ?? 0;
    return Number.isFinite(roll) ? roll : 0;
  });
  readonly flightText = computed(() => {
    const line = flightAltitudeLine(this.flightAltitude());
    const nose = Math.round(this.flightPitch());
    return nose === 0 ? line : `${line} · nose ${nose > 0 ? '+' : ''}${nose}°`;
  });
  /**
   * The flier's whole attitude on the HUD as `pitch/altitude/bank`.
   *
   * The three numbers on one attribute for the same reason `data-slip` and
   * `data-extrusions` exist: "the nose key does nothing" is a question a probe
   * can answer from the DOM, and a screenshot cannot.
   */
  readonly flightFrame = computed(() => {
    if (!this.pilotActive()) {
      return '';
    }
    return `${this.flightPitch().toFixed(1)}/${Math.round(this.flightAltitude())}/${this.flightBank().toFixed(0)}`;
  });
  readonly fire = signal(false);
  /** The last paint this player put on another car, for a second and a half. */
  readonly paintHit = signal<string | null>(null);
  /** Whether that paint landed on somebody else or on THIS car. */
  readonly paintTone = signal<'hit' | 'tagged' | 'hint'>('hit');
  /**
   * The page's own scale, read off the drawing rather than quoted from a doc.
   *
   * The car is `VEHICLE_LENGTH_M` metres and the street under it is two lanes
   * of `CARRIAGEWAY.halfWidthM`, so both numbers on the HUD are the metres the
   * buildings are extruded in — a person can hold the car against a kerb and a
   * doorway and see that they agree.
   */
  readonly carLengthMetres = VEHICLE_LENGTH_M;
  readonly streetWidthMetres = CARRIAGEWAY.halfWidthM * 2;
  /**
   * The round's final standings, best first: the victory screen's table.
   *
   * The same rule as the room's winner — points, then laps, then seat order —
   * so the top row cannot disagree with the name the room announced.
   */
  readonly standings = computed(() =>
    matchStandings(
      this.scoreboardRows(),
      this.multiplayer.playerId(),
      this.multiplayer.hostId(),
      this.match()?.mapFix?.id ?? null,
      this.raceLive() ? 'race' : 'points',
    ),
  );
  /**
   * The result to stand over the street between rounds, or null while one runs.
   *
   * A dropped connection keeps its last snapshot, so this is gated on the room
   * being online: a stale result must not hang over a street this page is no
   * longer in. The screen clears itself when the next round goes `live`.
   */
  private readonly victoryHeld = signal<{ round: MultiplayerMatch; rows: StandingRow[] } | null>(
    null,
  );
  /** The round whose result this driver has closed, so a repaint cannot reopen it. */
  private readonly victoryDismissed = signal(0);
  readonly victoryRound = computed(() => {
    if (this.multiplayer.status() !== 'online') {
      return null;
    }
    return this.victoryHeld()?.round ?? null;
  });
  /** The rows the card shows: the field exactly as it stood at the bell. */
  readonly victoryRows = computed(() => this.victoryHeld()?.rows ?? this.standings());
  /** True once the next round is running under a result still on screen. */
  readonly victoryLive = computed(
    () => this.victoryHeld() !== null && this.match()?.state === 'live',
  );
  /** The live result folded to one line, so the street is not covered for long. */
  readonly victoryCompact = signal(false);
  /** A result the driver asked to keep full while the next round runs. */
  readonly victoryPinned = signal(readVictoryPin());
  /** The corner a dragged result last settled in, kept for later results. */
  readonly victoryCorner = signal<VictoryCorner | null>(readVictoryCorner());
  /** True while a pinned result is being dragged across the scoreboard. */
  readonly victoryOverScoreboard = signal(false);
  /** True between pointerdown and release: the card follows the pointer exactly. */
  readonly victoryDragging = signal(false);
  /** A brief ring on the scoreboard when a released card settles beside it. */
  readonly victorySnapped = signal(false);
  /** The card's first-run hint; it retires once the result has been closed once. */
  readonly victoryHintSeen = signal(readVictoryHintSeen());
  /** True while a returning driver has asked for the hint again (per browser). */
  readonly victoryHintOpen = signal(readVictoryHelpOpen());
  /** A refused binding's explanation, shown inside the Controls sheet. */
  readonly controlsNotice = signal<string | null>(null);
  private victorySnapTimer: ReturnType<typeof setTimeout> | null = null;
  private victoryHoverTimer: ReturnType<typeof setTimeout> | null = null;
  private victoryCompactTimer: ReturnType<typeof setTimeout> | null = null;
  /** The pinned card's drag, in pixels from its corner. */
  readonly victoryOffset = signal({ x: 0, y: 0 });
  readonly victoryTransform = computed(() => {
    const offset = this.victoryOffset();
    // Always a transform, even at zero: a reset then eases back rather than
    // jumping, because `none` does not animate.
    return `translate(${offset.x}px, ${offset.y}px)`;
  });
  private victoryDrag: {
    id: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    rect: DOMRect;
  } | null = null;
  /** Keep the full result up; without it, the card folds five seconds in. */
  toggleVictoryPin(): void {
    const pinned = !this.victoryPinned();
    this.victoryPinned.set(pinned);
    if (!pinned) {
      this.victoryOffset.set({ x: 0, y: 0 });
    }
    // The pin is a session preference: a later result starts the same way.
    try {
      sessionStorage.setItem(VICTORY_PIN_KEY, pinned ? '1' : '0');
    } catch {
      // Storage refused: the pin still holds for this card.
    }
  }
  /** Put the result back where it started and forget the corner. */
  resetVictoryPosition(): void {
    this.victoryCorner.set(null);
    this.victoryOffset.set({ x: 0, y: 0 });
    // Reset means the default card: no pin, no remembered corner.
    this.victoryPinned.set(false);
    try {
      localStorage.removeItem(victoryCornerKey());
      sessionStorage.setItem(VICTORY_PIN_KEY, '0');
    } catch {
      // Nothing stored is already the reset state.
    }
  }
  /** Drag the full (pinned) result out of the way of the street. */
  startVictoryDrag(event: PointerEvent): void {
    if (!this.victoryPinned() || event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, kbd')) {
      return;
    }
    const card = event.currentTarget as HTMLElement;
    const rect = card.getBoundingClientRect();
    this.victoryDrag = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: this.victoryOffset().x,
      originY: this.victoryOffset().y,
      rect,
    };
    this.victoryDragging.set(true);
    try {
      card.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that vanished is no drag; the next press starts one.
    }
    event.preventDefault();
  }
  moveVictoryDrag(event: PointerEvent): void {
    const drag = this.victoryDrag;
    if (!drag || event.pointerId !== drag.id) {
      return;
    }
    const rawLeft = drag.rect.left + event.clientX - drag.startX;
    const rawTop = drag.rect.top + event.clientY - drag.startY;
    const over = this.overlapsScoreboard(rawLeft, rawTop, drag.rect.width, drag.rect.height);
    this.victoryOverScoreboard.set(over);
    // Being pushed off the board is worth the same ring as snapping beside it.
    if (over) {
      if (this.victorySnapTimer) {
        clearTimeout(this.victorySnapTimer);
        this.victorySnapTimer = null;
      }
      // A moment of hover, not the instant the edge crosses: a card dragged
      // past the board should not flicker its ring.
      if (!this.victorySnapped() && !this.victoryHoverTimer) {
        this.victoryHoverTimer = setTimeout(() => {
          this.victoryHoverTimer = null;
          this.victorySnapped.set(true);
        }, VICTORY_HOVER_MS);
      }
    } else {
      if (this.victoryHoverTimer) {
        clearTimeout(this.victoryHoverTimer);
        this.victoryHoverTimer = null;
      }
      if (!this.victorySnapTimer) {
        this.victorySnapped.set(false);
      }
    }
    const spot = this.avoidScoreboard(
      rawLeft,
      rawTop,
      drag.rect.width,
      drag.rect.height,
    );
    this.victoryOffset.set({
      x: drag.originX + spot.left - drag.rect.left,
      y: drag.originY + spot.top - drag.rect.top,
    });
    event.preventDefault();
  }
  endVictoryDrag(event?: PointerEvent): void {
    const drag = this.victoryDrag;
    if (!drag || (event && event.pointerId !== drag.id)) {
      return;
    }
    this.victoryDrag = null;
    this.victoryDragging.set(false);
    this.victoryOverScoreboard.set(false);
    if (this.victoryHoverTimer) {
      clearTimeout(this.victoryHoverTimer);
      this.victoryHoverTimer = null;
    }
    if (!event) {
      return;
    }
    const card = event.currentTarget as HTMLElement | null;
    if (!card) {
      return;
    }
    // On release the card takes the nearest corner, except where the
    // scoreboard lives: a result that covers the standings would be worse than
    // the one it is reporting.
    const rect = card.getBoundingClientRect();
    const margin = 12;
    const right = window.innerWidth - rect.width - margin;
    const bottom = window.innerHeight - rect.height - margin;
    // The corner nearest the POINTER, not the card's centre: dropping towards
    // the top-right sends it there, even though the card is wider than half
    // the screen and its centre sits left of the board.
    const pointerX = event.clientX;
    const pointerY = event.clientY;
    const corners = [
      { x: margin, y: margin },
      { x: right, y: margin },
      { x: margin, y: bottom },
      { x: right, y: bottom },
    ];
    const nearest = corners.reduce((best, corner) => {
      const distance = Math.hypot(corner.x + rect.width / 2 - pointerX, corner.y + rect.height / 2 - pointerY);
      const bestDistance = Math.hypot(
        best.x + rect.width / 2 - pointerX,
        best.y + rect.height / 2 - pointerY,
      );
      return distance < bestDistance ? corner : best;
    });
    const spot = this.avoidScoreboard(nearest.x, nearest.y, rect.width, rect.height);
    const offset = this.victoryOffset();
    this.victoryOffset.set({
      x: offset.x + spot.left - rect.left,
      y: offset.y + spot.top - rect.top,
    });
    const corner: VictoryCorner =
      nearest.x === margin
        ? nearest.y === margin
          ? 'tl'
          : 'bl'
        : nearest.y === margin
          ? 'tr'
          : 'br';
    this.victoryCorner.set(corner);
    try {
      localStorage.setItem(victoryCornerKey(), corner);
    } catch {
      // The position still holds for this card.
    }
    // Only a snap that actually lands beside the board rings it.
    if (this.nearScoreboard(spot.left, spot.top, rect.width, rect.height)) {
      this.victorySnapped.set(true);
      if (this.victorySnapTimer) {
        clearTimeout(this.victorySnapTimer);
      }
      this.victorySnapTimer = setTimeout(() => {
        this.victorySnapped.set(false);
        this.victorySnapTimer = null;
      }, 900);
    } else if (!this.victorySnapTimer) {
      this.victorySnapped.set(false);
    }
  }
  /** Whether a card at this place would cover the scoreboard. */
  private overlapsScoreboard(left: number, top: number, width: number, height: number): boolean {
    return this.nearScoreboard(left, top, width, height, 8);
  }
  /** Whether a card at this place is within `gap` of the scoreboard. */
  private nearScoreboard(
    left: number,
    top: number,
    width: number,
    height: number,
    gap = 24,
  ): boolean {
    const board = document.querySelector('.drive-scoreboard')?.getBoundingClientRect();
    if (!board) {
      return false;
    }
    return (
      left < board.right + gap &&
      left + width > board.left - gap &&
      top < board.bottom + gap &&
      top + height > board.top - gap
    );
  }
  /** Put a new result where the last dragged one settled, if it did. */
  private applyVictoryCorner(): void {
    const corner = this.victoryCorner();
    if (!corner || this.victoryDrag) {
      return;
    }
    requestAnimationFrame(() => {
      if (this.victoryDrag) {
        return;
      }
      const card = document.querySelector('.drive-victory__card') as HTMLElement | null;
      if (!card) {
        return;
      }
      const rect = card.getBoundingClientRect();
      const margin = 12;
      const targetX = corner === 'tl' || corner === 'bl' ? margin : window.innerWidth - rect.width - margin;
      const targetY = corner === 'tl' || corner === 'tr' ? margin : window.innerHeight - rect.height - margin;
      const spot = this.avoidScoreboard(targetX, targetY, rect.width, rect.height);
      const current = untracked(() => this.victoryOffset());
      const x = current.x + spot.left - rect.left;
      const y = current.y + spot.top - rect.top;
      if (Math.abs(x - current.x) > 0.5 || Math.abs(y - current.y) > 0.5) {
        this.victoryOffset.set({ x, y });
      }
    });
  }
  /**
   * Where a card of this size fits: inside the viewport, and off the
   * scoreboard. The nearest free side wins, so a drag does not jump.
   */
  private avoidScoreboard(
    left: number,
    top: number,
    width: number,
    height: number,
  ): { left: number; top: number } {
    const margin = 8;
    const gap = 8;
    const clampLeft = (value: number): number =>
      Math.min(Math.max(value, margin), Math.max(margin, window.innerWidth - width - margin));
    const clampTop = (value: number): number =>
      Math.min(Math.max(value, margin), Math.max(margin, window.innerHeight - height - margin));
    let x = clampLeft(left);
    let y = clampTop(top);
    const board = document.querySelector('.drive-scoreboard')?.getBoundingClientRect();
    if (!board) {
      return { left: x, top: y };
    }
    const overlaps = (atX: number, atY: number): boolean =>
      atX < board.right + gap &&
      atX + width > board.left - gap &&
      atY < board.bottom + gap &&
      atY + height > board.top - gap;
    if (!overlaps(x, y)) {
      return { left: x, top: y };
    }
    const options = [
      { x: clampLeft(board.right + gap), y },
      { x: clampLeft(board.left - width - gap), y },
      { x, y: clampTop(board.bottom + gap) },
      { x, y: clampTop(board.top - height - gap) },
    ]
      .filter((option) => !overlaps(option.x, option.y))
      .sort(
        (a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y),
      );
    if (options.length) {
      x = options[0].x;
      y = options[0].y;
    }
    return { left: x, top: y };
  }
  /** Hide the hint from its own ×: the panel if it was reopened, else the note. */
  closeVictoryHint(): void {
    if (this.victoryHintOpen()) {
      this.toggleVictoryHint();
      return;
    }
    this.victoryHintSeen.set(true);
    try {
      localStorage.setItem(VICTORY_HINT_KEY, '1');
    } catch {
      // The note stays hidden for this result at least.
    }
  }

  /** Bring the retired hint back, or put it away again. */
  toggleVictoryHint(): void {
    const open = !this.victoryHintOpen();
    this.victoryHintOpen.set(open);
    try {
      localStorage.setItem(VICTORY_HELP_KEY, open ? '1' : '0');
    } catch {
      // The card still answers for this result when nothing is stored.
    }
  }
  /** Reopen the full standings from the folded chip. */
  expandVictory(): void {
    if (!this.victoryHeld()) {
      return;
    }
    if (this.victoryCompactTimer) {
      clearTimeout(this.victoryCompactTimer);
      this.victoryCompactTimer = null;
    }
    this.victoryCompact.set(false);
  }
  /** Close the result; the next round opens its own at the next bell. */
  dismissVictory(): void {
    const held = this.victoryHeld();
    if (!held) {
      return;
    }
    this.victoryDismissed.set(held.round.round);
    this.victoryHeld.set(null);
    this.victoryOffset.set({ x: 0, y: 0 });
    // The card has been read once; later cards open without the hint.
    this.victoryHintSeen.set(true);
    try {
      localStorage.setItem(VICTORY_HINT_KEY, '1');
    } catch {
      // A browser that keeps nothing still gets the short card this session.
    }
  }
  /** The victory caption's size: the bell's size when the room sent one. */
  readonly victoryMapLabel = computed(() => {
    const round = this.victoryRound();
    const radiusM = round?.mapRadiusM ?? this.mapRadiusShown() * 1609.344;
    return `${(radiusM / 1609.344).toFixed(1)} mi`;
  });
  /** Who corrected the map, naming both people only when they differ. */
  readonly victoryFixLabel = computed(() => {
    const fix = this.victoryRound()?.mapFix;
    if (!fix) {
      return null;
    }
    const resized = fix.resizedBy;
    return resized && resized.name !== fix.name
      ? `fixed by ${fix.name} (resized by ${resized.name})`
      : `fixed by ${fix.name}`;
  });
  /**
   * The player's own line on the victory card.
   *
   * The table marks the row `you`, but a driver who finished sixth of nine
   * should not have to count rows to learn where they came: the place, the
   * field and the round's own score are said once, under the standings. The
   * host's record is named only when it is still better than this round — a
   * stored best this round has already beaten is not news.
   */
  readonly victorySelf = computed(() => {
    const rows = this.victoryRows();
    const mine = rows.find((row) => row.self);
    if (!mine) {
      return null;
    }
    const result = mine.flying ? `${mine.score} pts` : `${mine.score} pts · lap ${mine.lap}`;
    const record = this.hostYou();
    const place = record?.rank ? ` · #${record.rank} on this host` : '';
    // The board is refreshed when the round ends, so this is usually this very
    // round: a best equal to the score is a round that matched it.
    const best =
      record && record.bestScore >= mine.score ? ` · best ${record.bestScore} pts` : '';
    return `You finished #${mine.rank} of ${rows.length} — ${result}${place}${best}`;
  });
  /** Whoever has the most points, so the scoreboard can crown exactly one row. */
  readonly paintLeader = computed(() => {
    const players = this.roomPlayers();
    if (!players.length) {
      return null;
    }
    return players.reduce((best, player) => (player.score > best.score ? player : best)).id;
  });
  /**
   * The room's newest hits, as "who painted whom".
   *
   * The banner says the one hit that concerns this driver; the feed is what
   * makes a race feel crowded — another car's shot landing is news no score can
   * show. It is the ROOM's own splats (its 2.5 s memory), so nothing here
   * invents a hit and nothing has to be timed: when the room forgets one, it
   * leaves the list.
   */
  readonly paintFeed = computed(() => {
    const self = this.multiplayer.playerId();
    const names = new Map(this.multiplayer.players().map((player) => [player.id, player.name]));
    const nameOf = (id: string): string => (id === self ? 'You' : names.get(id) ?? 'a car');
    return [...this.multiplayer.splats()]
      .sort((left, right) => right.id - left.id)
      .slice(0, PAINT_FEED_ROWS)
      .map((splat) => ({
        id: splat.id,
        text: `${nameOf(splat.shooter)} → ${splat.victim === self ? 'you' : nameOf(splat.victim)}`,
        mine: splat.shooter === self,
        theirs: splat.victim === self,
      }));
  });
  /** What the browser says its WebGL rasteriser is, for the stage's own record. */
  readonly rendererLabel = signal<string | null>(null);
  /** True when the models were skipped and the flat dots are drawing instead. */
  readonly modelsSkipped = signal(false);
  /** 3D models forced on, for a box whose probe guessed wrong. */
  private readonly forceModels = signal(readModelsOverride());
  /** `?inspect=1`: orbit a model at close range instead of driving the view. */
  private readonly inspectView = readInspectView();

  private readonly cumulative = computed(() => cumulativeMetres(this.sequence()));
  readonly progress = computed(() =>
    `${(this.travelled() / DRIVE.metresPerMile).toFixed(2)} mi driven · free roaming`,
  );
  /**
   * Solo has no room score: every 100 m is a point, a stunt chain is worth its
   * own, and police hits take one. The chain feeds this tally rather than a
   * second number, so the corner of the HUD is one score and not two.
   */
  readonly soloPenalties = signal(0);
  /**
   * The solo time attack: the fastest measured mile from the drop.
   *
   * Solo has no room to time it, so this is the page's own clock — started on
   * the first metre the car moves and stopped when the odometer reads one mile.
   * The best is per browser (localStorage), the same way the best stunt chain
   * is; nothing here is sent anywhere.
   */
  readonly timeAttackStarted = signal(false);
  readonly timeAttackElapsedMs = signal(0);
  readonly timeAttackResultMs = signal<number | null>(null);
  readonly timeAttackBestMs = signal<number | null>(readTimeAttackBestMs());
  /** Whether the last run took the record — a tie is not a new best. */
  private readonly timeAttackTookRecord = signal(false);
  /** The start line's own clock, or null when no attempt is running. */
  private timeAttackStartMs: number | null = null;
  /** The chip in the HUD: null in a room, in the air, and before a street. */
  readonly timeAttackView = computed(() => {
    if (this.multiplayer.playerId() || this.pilotActive() || !this.sequence().length) {
      return null;
    }
    const result = this.timeAttackResultMs();
    const best = this.timeAttackBestMs();
    const bestText = best === null ? 'no best yet' : timeAttackClock(best);
    if (result !== null) {
      const tookRecord = this.timeAttackTookRecord();
      return {
        state: 'done' as const,
        clock: timeAttackClock(result),
        best: bestText,
        record: tookRecord,
        matched: !tookRecord && result === best,
      };
    }
    return {
      state: this.timeAttackStarted() ? ('running' as const) : ('ready' as const),
      clock: timeAttackClock(this.timeAttackElapsedMs()),
      best: bestText,
      record: false,
      matched: false,
    };
  });
  /** The lobby's line: the fastest mile on this browser, or nothing to boast about. */
  readonly timeAttackBestText = computed(() => {
    const best = this.timeAttackBestMs();
    return best === null ? null : timeAttackClock(best);
  });
  /**
   * The battle coach: this box's own model, asked about the street on screen.
   *
   * The arithmetic answers beside it (`battle-voice.service.ts`) stay the FACTS
   * — a score, a gap, who hit whom — and this is the other half: one press hands
   * the model what the page can see and asks for one short piece of advice. It
   * is press-driven only, so a model turn never queues in front of the player,
   * and the shell runs it on the interactive budget.
   */
  readonly coachQuestion = signal('');
  readonly coachAnswer = signal<string | null>(null);
  readonly coachBusy = signal(false);
  readonly coachError = signal<string | null>(null);
  /** The three questions a thumb can ask without a keyboard. */
  readonly coachPrompts = [
    'What should I do next?',
    'How do I score here?',
    'Am I in trouble?',
  ];

  /** What the coach is told: only what the page really has, never a zero. */
  private coachState(): DriveCoachState {
    const hud = this.cityHud();
    const me = this.multiplayer.self();
    const point = this.cityPoint();
    const attack = this.timeAttackView();
    const rivals = this.multiplayer
      .players()
      .filter((player) => player.id !== this.multiplayer.playerId())
      .slice(0, 6)
      .map((player) => {
        const distance =
          point && Number.isFinite(player.lat) && Number.isFinite(player.lon)
            ? haversineMetres(point.lat, point.lon, player.lat, player.lon)
            : null;
        let behind: boolean | null = null;
        if (distance !== null && point) {
          const toRival = bearingBetween(point.lat, point.lon, player.lat, player.lon);
          const off = Math.abs(((toRival - point.bearing + 540) % 360) - 180);
          behind = off > 90;
        }
        return {
          name: player.name,
          mode: player.mode,
          altitudeM: player.altitude,
          health: player.health,
          score: player.score,
          distanceM: distance ?? undefined,
          behind: behind ?? undefined,
        };
      });
    return {
      street: hud?.street ?? undefined,
      speedMph: this.speed(),
      heading: hud?.heading,
      whereText: hud?.where,
      mode: this.pilotActive() ? 'fly' : 'drive',
      altitudeM: this.altitude(),
      traffic: this.trafficText(),
      trafficVehicles: this.trafficVehicles(),
      weather: this.conditionsText() ?? undefined,
      grip: this.gripText() ?? undefined,
      police: this.policeText() ?? undefined,
      speedLimitMph: this.policeLimit(),
      timeAttack: attack
        ? `${attack.state === 'done' ? 'finished' : attack.state} ${attack.clock}, best ${attack.best}`
        : undefined,
      score: me?.score ?? this.soloScore(),
      health: me?.health,
      lap: me?.lap,
      players: rivals,
      shotsInFlight: this.multiplayer.shots().length,
      splats: this.multiplayer.splats().length,
      roadKind: roadClassAt(this.roamSegments(), this.travelled()) ?? undefined,
      straight: this.roamStraight(),
    };
  }

  /**
   * One press: ask the model about the street, and speak what it says.
   *
   * A page with no shell, or a box whose model is not answering, says so in the
   * panel instead of going quiet — the same rule the rest of this page follows.
   */
  async askCoach(question?: string): Promise<void> {
    if (this.coachBusy()) {
      return;
    }
    const asked = (question ?? this.coachQuestion()).trim();
    this.coachBusy.set(true);
    this.coachError.set(null);
    try {
      const answer = await this.bridge.driveAssistant(this.coachState(), asked || null);
      this.coachAnswer.set(answer);
      this.battle.speak(answer);
    } catch (error) {
      this.coachError.set(reasonText(error, 'The battle coach did not answer.'));
    } finally {
      this.coachBusy.set(false);
    }
  }
  readonly soloScore = computed(() =>
    Math.max(
      0,
      Math.floor(this.travelled() / SOLO_SCORE_STEP_M) +
        this.stuntPoints() -
        this.soloPenalties(),
    ),
  );
  readonly speedText = computed(() => speedLine(this.speed()));
  /** Whole mph above the posted limit (0 when at or under it). */
  readonly overLimitMph = computed(() => {
    if (this.pilotActive()) {
      return 0;
    }
    return Math.max(0, Math.round(this.speed() - this.policeLimit()));
  });
  /** True once the car is past the limit's tolerance, before any chase starts. */
  readonly overLimit = computed(() => this.overLimitMph() > POLICE.toleranceMph);
  readonly steeringDegrees = computed(() => this.steerLock() * 420);
  readonly canRoam = computed(
    () => this.lat() !== null && this.lon() !== null && !this.roamBusy(),
  );
  /**
   * The next press's cost, before it is pressed.
   *
   * Read from the SAME store the press reads, and re-drawn when that store
   * changes (a quiet read landing, a prebuilt street arriving), so the sentence
   * cannot promise a wait the press does not pay or hide one it does.
   */
  readonly roamReadyNote = computed(() => {
    if (this.roamBusy()) {
      return null;
    }
    const lat = this.lat();
    const lon = this.lon();
    if (lat === null || lon === null) {
      return null;
    }
    const saved = savedRoadFor(this.savedRoadList(), roamCacheKey(lat, lon));
    return pressTimeNote(saved?.atMs ?? null, Date.now());
  });
  /**
   * Where the chase camera is, and which way the street runs there — the SAME
   * distance walk, so the map, odometer and HUD cannot disagree.
   */
  readonly cityPoint = computed(() =>
    this.driveLat() !== null && this.driveLon() !== null
      ? { lat: this.driveLat()!, lon: this.driveLon()!, bearing: this.driveBearing() }
      : routePoint(this.sequence(), this.cumulative(), 0, 0),
  );
  readonly cityHud = computed(() => {
    const point = this.cityPoint();
    if (!point) {
      return null;
    }
    return {
      speed: this.speedText(),
      heading: headingText(point.bearing),
      where: placeText(point.lat, point.lon),
      street: streetAt(this.roamSegments(), this.travelled()),
      // The same point, at the precision a measurement needs: `where` is four
      // decimals (11 m) because a person reads it, which is far too coarse to
      // steer a car at a hydrant from a script. These ride the HUD as
      // `data-lat`/`data-lon`/`data-bearing` for the live checks.
      lat: point.lat.toFixed(6),
      lon: point.lon.toFixed(6),
      bearing: point.bearing.toFixed(1),
    };
  });
  /** The reading for the HUD, and the tally of what the badges found. */
  readonly conditionsText = computed(() => weatherLine(this.weather()));
  /**
   * What the weather has done to the ROAD: the wash, the tint and the grip.
   *
   * One computed so the paint, the physics and the HUD read the same record —
   * a road drawn wet while the car still has dry grip is the one disagreement
   * nobody could see.
   */
  readonly roadState = computed(() => roadCondition(this.weather()));
  /** That state in the HUD's words, and null on a dry road. */
  readonly gripText = computed(() => this.roadState().label);
  /** The film the sky is dropping on the stage, when it is dropping one. */
  readonly weatherFilm = computed(() => weatherOverlay(this.weather()));
  readonly poiText = computed(() => poiSummary(this.pois()));
  /**
   * The plan view of the next two blocks, turned so the car faces up. The same
   * route points the map is showing, so the inset cannot disagree with it.
   */
  readonly overhead = computed(() => {
    const point = this.cityPoint();
    if (!point || this.sequence().length < 2) {
      return null;
    }
    return overheadView(
      this.sequence().map((row) => ({ lat: row.lat, lon: row.lon })),
      point.lat,
      point.lon,
      point.bearing,
      this.pois(),
    );
  });
  /**
   * What the inset's dots are, for the legend under it. Read from the DOTS so
   * the legend cannot name a place the picture does not draw, and capped at
   * three rows so the panel stays smaller than the stage it sits on.
   */
  readonly overheadKinds = computed(() => {
    const view = this.overhead();
    return view ? overheadLegend(view, 3) : [];
  });

  /**
   * The streets this box has stored, read by `loadStoredRoads` before a press
   * can use them — `roamHere` awaits it, so a fresh browser context (a test, a
   * phone, a kiosk) drives a corner without rebuilding its route.
   */
  private roadsReady: Promise<void> = Promise.resolve();
  /** The drive on screen is a stored street, so the page can offer a re-read. */
  private readonly storedDrive = signal(false);
  /** Corners whose stored street is being re-read in the background. */
  private readonly refreshKeys = new Set<string>();
  /** The drive on screen came from a stored street, not a fresh read. */
  readonly storedHere = computed(() => this.storedDrive() && this.sequence().length > 0);
  /** The last road a press found, so a second press spends no query. */
  private roamCache: { key: string; road: RoamRoad; atMs: number } | null = null;
  /** The quiet read a typed corner gets, so the press that follows is instant. */
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The last roam's sentence WITHOUT its retry promise.
   *
   * The promise is only good while the drive is still at its start (see
   * `roamRetryWanted`), so the sentence is kept both ways and the tick swaps in
   * this one the moment the car moves.
   */
  private roamNoteSettled: string | null = null;
  /** The streets this box has saved, read once (see `ROAM_SAVES_KEY`). */
  private savedRoads: SavedRoad[] | null = null;
  /** The saved streets as the page draws them, refreshed on every change. */
  readonly savedRoadList = signal<SavedRoad[]>([]);
  /** The corner an automatic retry is waiting on, and how many it has spent. */
  private roamRetryKey: string | null = null;
  private roamRetries = 0;
  private roamRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The host that answered (or that the rings should keep asking). */
  private overpassHost: string = OVERPASS_HOSTS[0];
  private streetFurniture: StreetFurniture[] = [];
  /**
   * The hydrants on this road that are still standing, as bodies.
   *
   * Filled by `refreshStreetDetails` (the same read that feeds the sprite
   * layer) and read once a frame by the custom layer, which reads no GeoJSON.
   * Only while a model layer EXISTS: on a box whose renderer cannot draw them,
   * the standing hydrant keeps its sprite and this stays empty. See
   * `scenery-model` for why a hydrant is a mesh and a lamp is still a sprite.
   */
  private hydrantInstances: { lat: number; lon: number; headingDeg: number }[] = [];
  /** The parks and verges around this road, with the trees drawn in them. */
  private readonly green = signal<GreenArea[]>([]);
  /** A shelter at every tagged bus stop on this road. */
  private readonly shelters = signal<BusShelter[]>([]);
  /**
   * What the greens and shelters are, for the page's own tally.
   *
   * The places line says what the buildings are; this says what the GROUND is,
   * which is the half of a street OpenStreetMap knows and the badges never
   * mentioned.
   */
  readonly landscapeText = computed(() => {
    const parts: string[] = [];
    const greens = this.green().length;
    if (greens) {
      parts.push(`${greens} green${greens === 1 ? '' : 's'}`);
    }
    const shelterLine = shelterSummary(this.shelters());
    if (shelterLine) {
      parts.push(shelterLine);
    }
    return parts.length ? parts.join(' · ') : null;
  });
  /** The brand marks this drive has loaded, by place id. */
  private readonly poiLogos = new Map<string, string>();
  private weatherTimer: ReturnType<typeof setInterval> | null = null;
  /** The road's traffic, advanced on its own clock (see `tickTraffic`). */
  private trafficTimer: ReturnType<typeof setInterval> | null = null;
  private lastTrafficRead = 0;
  private trafficBusy = false;
  /**
   * The street the incidents were last read for.
   *
   * A roam, a stored street and a room's route all replace the sequence, and a
   * new road is a new question — comparing the route's own ends is what makes
   * the next tick ask at once instead of up to five minutes later.
   */
  private trafficRouteKey = '';
  /** Props this drive has already knocked down, by OSM node id. */
  private readonly knocked = new Set<string>();
  private knockTimer: ReturnType<typeof setTimeout> | null = null;
  private knockFadeTimer: ReturnType<typeof setTimeout> | null = null;
  private cityMap: maplibregl.Map | null = null;
  /** Whether the route's relief has been measured (see `settleTerrain`). */
  private terrainChecked = false;
  /** Whether the terrain mesh was dropped for a flat route. */
  private terrainDropped = false;
  /** The route the relief was last measured for. */
  private terrainRouteKey = '';
  /** DEM tiles that have arrived on this map, as lng/lat boxes (see `settleTerrain`). */
  private terrainTiles: Array<{ west: number; south: number; east: number; north: number }> = [];
  /** The poll that retries `settleTerrain` until the route's relief is known. */
  private terrainTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * The roadside boards drawn in the city view, by sign id.
   *
   * A street passes more than one, so this is a map rather than the single
   * board it used to hold: what is near the car is drawn (`SIGN_BOARDS_MAX`),
   * and a board the car has left is faded out and removed. `signBoardKey` is the
   * set currently drawn, so a tick that changes nothing touches no DOM.
   */
  private readonly signMarkers = new Map<string, maplibregl.Marker>();
  /** Hydrants that are spouting, so a tear-down can stop them. */
  private readonly plumes: maplibregl.Marker[] = [];
  private lastMirrorMs = 0;
  private signBoardKey = '';
  /** The elevation baseline the map's camera holds (see `paintCity`). */
  private cityLoadTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private raf = 0;
  private last = 0;
  private lastCollisionCheck = 0;
  /**
   * The part of the car's velocity to the right of its nose, m/s.
   *
   * The car is a velocity vector (see `stepVehicle`): this is the half the
   * pedals do not touch, bled off by the tyres every frame, and handed a value
   * by a wall's response when the car scrapes one.
   */
  private lateralMps = 0;
  /** The body samples that ENTERED a footprint in the last refused step. */
  private lastWallHit: { lat: number; lon: number }[] = [];
  /**
   * The room's poses, drawn between its snapshots.
   *
   * Writing each snapshot into the camera is what made a room feel broken: at
   * 60 mph a 50 ms snapshot moves the car 1.34 m in one frame and the map is
   * re-aimed with it, so the world stepped 20 times a second. This hands the
   * render loop a pose 120 ms behind the newest one, which is the standard way
   * a client hides a snapshot rate.
   */
  private readonly selfTrack = new PoseTrack(WALL_CACHE_REFRESH_M);
  /**
   * The room's other vehicles (players, planes, cruisers), drawn between their
   * snapshots like the local car.
   *
   * The room answers at 20 Hz, so writing a row straight into the model stepped
   * every other car 20 times a second while the screen painted at its own rate.
   * Keyed `p:<playerId>` and `pol:<cruiserId>`.
   */
  private readonly roomTracks = new Map<string, PoseTrack>();
  /** The newest splat already announced, so one hit is said once. */
  private lastSplatId = 0;
  /** Whether the foe was aloft last time, so a rising is a TRANSITION. */
  private foeWasAloft = false;
  /** The last monster seen, so its fall can name it after the row is gone. */
  private foeName = 'The monster';
  /** Whether the splat list has been read since joining (see the effect below). */
  private paintSeeded = false;
  /** The newest room shot already heard, so a volley makes one sound. */
  private lastShotSoundId = 0;
  /** Whether the shot list has been read since joining (see the effect below). */
  private shotSoundSeeded = false;
  private lastFoeShotSoundAt = 0;
  private lastShipShotSoundAt = 0;
  private lastSelfImpactSoundAt = 0;
  private paintHitTimer: ReturnType<typeof setTimeout> | null = null;
  /** The street's own rigid bodies: a prop the car has thrown (see prop-physics). */
  private readonly propPhysics = new PropPhysics();
  /** Where those bodies came to rest, by prop id — what the sprite layer draws. */
  private readonly propPoses = new Map<string, PropPose>();
  /** Each player's health as it was last tick, so a wreck is a TRANSITION. */
  private readonly lastHealth = new Map<string, number>();
  /** When each car was wrecked, which is what the roll is priced from. */
  private readonly wrecks = new Map<string, number>();
  private collisionLayers: string[] = [];
  private readonly collisionSources = new Set<string>();
  // Source events invalidate only the changed set. Moving the car through
  // the same native tile needs a bounds check, not another vector decode.
  private readonly wallFootprints = new Map<string, Map<string, WallFootprint[]>>();
  private readonly skylineFootprints = new Map<string, WallFootprint[]>();
  /** Footprints around the car, read from the tile sources (see `CollisionWall`). */
  private wallCache: { lat: number; lon: number; atMs: number; walls: CollisionWall[] } | null =
    null;
  /** Set whenever a source delivers tiles, so the cache knows it may be stale. */
  private wallsDirty = true;
  /** The trigger's last state, so a held fire is one pop and not sixty. */
  private lastFire = false;
  /** When the solo Gatling last put a round out, for its cadence. */
  private lastGatlingShotAt = 0;
  /** When the room flier's Gatling last played a pop, for its cadence. */
  private lastGatlingSoundAt = 0;
  /** What the arena layer was last built for, so a tick does not rebuild it. */
  private arenaKey = '';
  /** A click's own pull of the trigger, cleared by its own timer. */
  private clickFire = false;
  private clickFireTimer: ReturnType<typeof setTimeout> | null = null;
  /** What the pavements were last built for. */
  private sidewalkKey = '';
  /** Paint on the road, oldest first, aged out by `prunePaintDecals`. */
  private decals: { lat: number; lon: number; color: string; atMs: number }[] = [];
  /**
   * Each ball's last few positions, which is what its tail is drawn from.
   *
   * A shot crosses its whole reach in 0.6 s, so a single cube is a blink and a
   * person cannot tell a shot they aimed from one that never left. The room
   * reports where a ball IS each snapshot; the segment between two of those is
   * all the history there is, and shrinking ghosts of it read as a streak.
   */
  private readonly shotPath = new Map<
    number,
    { lat: number; lon: number; altitude: number }[]
  >();
  /** Every arena prop's own centre, so a ball's path can be priced against it. */
  private arenaProps: { id: string; lat: number; lon: number; knockable: boolean }[] = [];
  /** Where each ball in flight was last seen: two snapshots are one segment. */
  private readonly shotTrail = new Map<
    number,
    { lat: number; lon: number; color: string }
  >();
  /** The props a paintball has already knocked down (the id is the identity). */
  private readonly fallenProps = new Set<string>();
  /**
   * Paint that landed on a road traffic car: the fleet is the page's scenery
   * (the room has none), so the page owns both the hit and the mark.
   */
  private trafficSplats: {
    id: number;
    shooter: string;
    target: string;
    lat: number;
    lon: number;
    atMs: number;
  }[] = [];
  /** Balls the page has splatted on traffic, hidden while the room flies them on. */
  private readonly spentShots = new Set<number>();
  private nextTrafficSplat = 0;
  private alive = true;

  constructor() {
    // A public host names its room; a shell resolves its own (`null` here).
    this.multiplayer.overrideEndpoint = this.backend.room;
    // A static host has no room on its origin, and guessing one is a refused
    // connection in every visitor's console.
    this.multiplayer.roomAtOrigin = this.backend.roomAtOrigin;
    this.publishSavedRoads();
    this.roadsReady = this.loadStoredRoads();
    effect(() => {
      this.multiplayer.snapshotTick();
      const self = this.multiplayer.self();
      if (self) {
        // Buffered, not applied: the render loop below samples it at its own
        // rate (see `selfTrack`). The pose lands on screen from `tick`.
        this.selfTrack.push({
          atMs: performance.now(),
          lat: self.lat,
          lon: self.lon,
          bearing: self.bearing,
          speedMph: self.speedMph,
          lateralMps: self.lateralMps,
          altitude: self.altitude,
        });
        if (!this.running() && self.health > 0) {
          this.running.set(true);
          this.finished.set(false);
          this.kick();
        }
      }
      // Buffer the room's other vehicles too, so their models move between
      // snapshots instead of jumping at the room's 20 Hz.
      const at = performance.now();
      const selfId = this.multiplayer.playerId();
      const seen = new Set<string>();
      for (const player of this.multiplayer.players()) {
        if (player.id === selfId) continue;
        const key = `p:${player.id}`;
        seen.add(key);
        this.trackFor(key).push({
          atMs: at,
          lat: player.lat,
          lon: player.lon,
          bearing: player.bearing,
          speedMph: player.speedMph,
          lateralMps: player.lateralMps,
          altitude: player.altitude,
        });
      }
      for (const unit of this.multiplayer.police()) {
        const key = `pol:${unit.id}`;
        seen.add(key);
        this.trackFor(key).push({
          atMs: at,
          lat: unit.lat,
          lon: unit.lon,
          bearing: unit.bearing,
          speedMph: unit.speedMph,
        });
      }
      for (const key of [...this.roomTracks.keys()]) {
        if (!seen.has(key)) this.roomTracks.delete(key);
      }
      const route = this.multiplayer.route();
      if (route.length > 1 && this.routeChanged(route)) {
        this.sequence.set(
          route.map((point, index) => ({
            id: `multiplayer-${index}`,
            lat: point.lat,
            lon: point.lon,
            miles: null,
            compass_angle: null,
            captured_at_ms: null,
            sequence: 'multiplayer-room',
            thumb_url: null,
            large_url: null,
            is_pano: false,
          })),
        );
        this.clearPaintMarks();
        this.refreshCityRoute();
      }
      this.noteWrecks();
      this.refreshArenaScenery();
      this.trackPaintShots(this.multiplayer.shots(), this.multiplayer.splats());
      this.paintMultiplayer();
      // A room is painted by its render loop, from the sampled pose — a forced
      // camera jump here would fight the tick 20 times a second.
      if (!this.multiplayer.online()) {
        this.paintCity(true);
      }
      this.offerRoomMap();
    });
    // A race marks its route and its gates: the loop is the street the room
    // counts, and the five gates are where it credits them. Re-drawn on a round
    // change as well as a route change, because a race that starts on a street
    // already loaded has no route event to wait for.
    effect(() => {
      this.raceLive();
      this.multiplayer.route();
      this.refreshRaceGates();
    });
    // A round's points reach the host's record on the tick it ends (`room.mjs`
    // flushes every seat then, before the result is published), so this is the
    // one moment mid-session when the lobby's board and the victory card's
    // place can be current. Once per round, never per snapshot.
    effect(() => {
      const round = this.victoryRound();
      if (!round || round.round === this.boardRound) {
        return;
      }
      this.boardRound = round.round;
      void this.loadHostBoard();
    });
    // Freeze the result at the bell. The break empties seats — bots are only
    // seated for a live round — so a card that kept reading live standings
    // would shrink from "4 of 4" to "1 of 1" while someone was reading it.
    effect(() => {
      const round = this.match();
      if (this.multiplayer.status() !== 'online' || !round) {
        this.victoryHeld.set(null);
        return;
      }
      if (this.victoryDismissed() === round.round) {
        return;
      }
      // A round in progress does not replace the result: the card waits for the
      // driver to close it (it folds into the corner once racing resumes), so a
      // result is never lost to a timer. The next bell does replace it.
      if (round.state === 'live' || this.victoryHeld()?.round.round === round.round) {
        return;
      }
      this.victoryHeld.set({
        round: { ...round },
        rows: this.standings().map((row) => ({ ...row })),
      });
      this.victoryOffset.set({ x: 0, y: 0 });
    });
    // A result still open when the next round starts covers the street, so it
    // folds to one line after a few seconds; the close is still one press, and
    // nothing about the result is lost.
    effect(() => {
      const live = this.victoryLive();
      const pinned = this.victoryPinned();
      const round = this.victoryHeld()?.round.round ?? 0;
      if (this.victoryCompactTimer) {
        clearTimeout(this.victoryCompactTimer);
        this.victoryCompactTimer = null;
      }
      this.victoryCompact.set(false);
      if (!live || !round || pinned) {
        return;
      }
      this.victoryCompactTimer =       setTimeout(() => {
        this.victoryCompact.set(true);
        this.victoryCompactTimer = null;
      }, 5_000);
    });
    // A remembered corner applies to each new result, and again when the card
    // moves to its live corner (the base position changes under the offset).
    effect(() => {
      const held = this.victoryHeld()?.round.round ?? 0;
      this.victoryLive();
      this.victoryCompact();
      if (!held) {
        return;
      }
      // Untracked: a drag already placed the card, and re-applying the corner
      // mid-transition would measure an interpolated rect and overshoot.
      untracked(() => this.applyVictoryCorner());
    });
    // A hit is announced on the screen, and it is driven by the ROOM's splats
    // rather than by the fire press: the room decides whether a ball landed, so
    // a press that misses says nothing — which is the whole game.
    effect(() => {
      const self = this.multiplayer.playerId();
      const splats = this.multiplayer.splats();
      if (!self) {
        this.lastSplatId = 0;
        this.paintSeeded = false;
        this.paintHit.set(null);
        this.clearPaintMarks();
        return;
      }
      if (!this.paintSeeded) {
        // Joining a room that is already painting must not announce its PAST:
        // every id below this one landed before this car existed.
        this.paintSeeded = true;
        this.lastSplatId = splats.reduce((best, splat) => Math.max(best, splat.id), 0);
        return;
      }
      const fresh = splats.filter((splat) => splat.id > this.lastSplatId);
      if (!fresh.length) {
        return;
      }
      this.lastSplatId = fresh.reduce(
        (best, splat) => Math.max(best, splat.id),
        this.lastSplatId,
      );
      // A ball that broke on a car also left paint on the road under it, and
      // the mark outlives the car: the decal is page scenery, priced from the
      // shooter's own colour so a driver recognises their shots.
      for (const splat of fresh) {
        this.addPaintDecal(splat.lat, splat.lon, rgbCss(paintColorFor(splat.shooter)));
      }
      const players = this.multiplayer.players();
      // Both halves are the room's verdict, and a shot can be both (two cars
      // that hit each other on the same tick): a hit the driver paid for is the
      // one worth saying first.
      const hit = fresh.filter((splat) => splat.shooter === self).pop();
      const tagged = fresh.filter((splat) => splat.victim === self).pop();
      if (hit) {
        const victim = players.find((player) => player.id === hit.victim);
        this.sayPaint(`Paint on ${victim?.name ?? 'another car'} — 1 point`, 'hit');
        this.engineSound.splat('hit');
        return;
      }
      if (tagged) {
        const shooter = players.find((player) => player.id === tagged.shooter);
        this.sayPaint(`Tagged by ${shooter?.name ?? 'another driver'}`, 'tagged');
        this.engineSound.splat('tagged');
      }
    });
    // A shot by the foe or the anchored battleship has a sound of its own. The
    // room sends a volley as several shots at once, so one sound covers each
    // burst rather than piling five or twelve pops on the same moment.
    effect(() => {
      const self = this.multiplayer.playerId();
      const shots = this.multiplayer.shots();
      if (!self) {
        this.shotSoundSeeded = false;
        this.lastShotSoundId = 0;
        return;
      }
      if (!this.shotSoundSeeded) {
        this.shotSoundSeeded = true;
        this.lastShotSoundId = shots.reduce((best, shot) => Math.max(best, shot.id), 0);
        return;
      }
      const fresh = shots.filter((shot) => shot.id > this.lastShotSoundId);
      if (!fresh.length) {
        return;
      }
      this.lastShotSoundId = fresh.reduce(
        (best, shot) => Math.max(best, shot.id),
        this.lastShotSoundId,
      );
      if (!this.soundOn()) {
        return;
      }
      const now = performance.now();
      if (
        fresh.some((shot) => isBossId(shot.shooter)) &&
        now - this.lastFoeShotSoundAt >= VOLLEY_SOUND_GAP_MS
      ) {
        this.lastFoeShotSoundAt = now;
        this.engineSound.enable();
        this.engineSound.bossShot();
      }
      if (
        fresh.some((shot) => shot.shooter === ARIZONA_SHOOTER) &&
        now - this.lastShipShotSoundAt >= VOLLEY_SOUND_GAP_MS
      ) {
        this.lastShipShotSoundAt = now;
        this.engineSound.enable();
        this.engineSound.shipShot();
      }
    });
    // The foe is announced once per rising, not once per snapshot, and the
    // sentence carries the rule a driver has to know: its paint costs a point.
    effect(() => {
      const boss = this.foe();
      const aloft = boss !== null;
      const was = this.foeWasAloft;
      this.foeWasAloft = aloft;
      if (boss) {
        this.foeName = boss.name;
      }
      if (!this.multiplayer.playerId() || aloft === was) {
        return;
      }
      if (aloft && this.soundOn()) {
        this.engineSound.enable();
        this.engineSound.bossRise();
      }
      this.sayPaint(
        aloft
          ? `${this.foeName} is loose on the street — every hit it lands takes a point.`
          : `${this.foeName} is down. Ten points to whoever landed the last ball.`,
        aloft ? 'hint' : 'hit',
      );
    });
  }

  /** Bake both streak bands and their mask before the first acceleration.
   * Keep the bitmap bounded on high-DPI screens. Only opacity changes in play. */
  private prepareRush(): void {
    const canvas = this.rush?.nativeElement;
    if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const width = canvas.width = 960;
    const height = canvas.height = 600;
    for (const [spacing, slope, thickness, alpha] of [[22, -.105, 2, .16], [30, .105, 1, .1]]) {
      ctx.strokeStyle = `rgba(226,240,255,${alpha})`;
      ctx.lineWidth = thickness;
      ctx.beginPath();
      for (let x = -height; x < width + height; x += spacing) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x + slope * height, height);
      }
      ctx.stroke();
    }
    ctx.translate(width / 2, height / 2);
    ctx.scale(width / 2, height / 2);
    const vignette = ctx.createRadialGradient(0, 0, .45, 0, 0, 1);
    vignette.addColorStop(0, 'rgba(2,6,12,0)');
    vignette.addColorStop(1, 'rgba(2,6,12,.55)');
    ctx.fillStyle = vignette;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.globalCompositeOperation = 'destination-in';
    const mask = ctx.createRadialGradient(0, 0, .3, 0, 0, .85);
    mask.addColorStop(0, 'transparent');
    mask.addColorStop(1, 'black');
    ctx.fillStyle = mask;
    ctx.fillRect(-1, -1, 2, 2);
  }

  ngAfterViewInit(): void {
    setTimeout(() => {
      if (!this.alive) {
        return;
      }
      this.prepareRush();
      this.ensureCity();
      this.observeStage();
      this.resize();
    });
    // The shell's own D-pad handler listens on `document` in the BUBBLE phase
    // and skips a key already `defaultPrevented`; capturing here is what makes
    // the arrows drive while the page is in motion, and only then — every
    // other moment keeps the normal spatial navigation.
    document.addEventListener('keydown', this.onKeyDown, true);
    document.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.releaseDriveInput);
    // A kiosk has nobody to press "Night" at nine: when the page was left on
    // auto, the hour is applied before the first frame and re-read on a slow
    // timer so a drive that runs into the evening follows the sun.
    if (this.autoConditions()) {
      this.applyAutoConditions();
    }
    this.weatherTimer = setInterval(() => {
      if (this.alive && this.autoConditions()) {
        this.applyAutoConditions();
      }
    }, WEATHER_REFRESH_MS);
    // Traffic keeps moving while the car is parked — that is what makes the
    // level readable from the kerb — so the fleet is advanced on its own timer
    // rather than only when the drive ticks.
    this.lastTrafficRead = performance.now();
    this.trafficTimer = setInterval(() => this.tickTraffic(), TRAFFIC_TICK_MS);
    // A lobby is a list of WHO, and the room's own answer is the only source.
    // Polled on the setup screen too: a room that already has a street is one
    // this page can join without building a route, and the join row is drawn
    // from that answer.
    void this.refreshRoomPreview();
    this.roomPreviewTimer = setInterval(() => {
      if (this.alive && this.multiplayer.status() === 'off') {
        void this.refreshRoomPreview();
      }
    }, ROOM_PREVIEW_MS);
    // A cached board paints the lobby in the same frame it appears, and the
    // host's own read replaces it a moment later. The cache is never the
    // authority: a failed refresh leaves it standing, a good one overwrites it,
    // and one older than a day is ignored.
    const cached = readBoardCache();
    if (cached) {
      this.hostBoard.set(cached.board);
      this.hostYou.set(cached.you);
      this.hostBoardCached.set(true);
    }
    // Same reasoning for the host's board: the lobby is where it belongs, and a
    // read that never lands simply leaves the card off.
    void this.loadHostBoard();
    void this.loadTrafficEvents();
    // The last corner is remembered, not entered: the landing page is where a
    // person picks a ride, and this only says where the page was last driven.
    const last = this.readLastCorner();
    if (last) {
      this.latText.set(last.lat.toFixed(4));
      this.lonText.set(last.lon.toFixed(4));
      const closest =
        PRESETS.reduce((best, place) =>
          haversineMetres(last.lat, last.lon, place.lat, place.lon) <
          haversineMetres(last.lat, last.lon, best.lat, best.lon)
            ? place
            : best,
        PRESETS[0]);
      this.soloCity.set(closest);
    }
  }

  ngOnDestroy(): void {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (this.victoryCompactTimer) {
      clearTimeout(this.victoryCompactTimer);
      this.victoryCompactTimer = null;
    }
    if (this.victorySnapTimer) {
      clearTimeout(this.victorySnapTimer);
      this.victorySnapTimer = null;
    }
    if (this.victoryHoverTimer) {
      clearTimeout(this.victoryHoverTimer);
      this.victoryHoverTimer = null;
    }
    this.alive = false;
    document.removeEventListener('keydown', this.onKeyDown, true);
    document.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.releaseDriveInput);
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (this.knockTimer) {
      clearTimeout(this.knockTimer);
      this.knockTimer = null;
    }
    if (this.knockFadeTimer) {
      clearTimeout(this.knockFadeTimer);
      this.knockFadeTimer = null;
    }
    if (this.noteTimer) {
      clearTimeout(this.noteTimer);
      this.noteTimer = null;
    }
    if (this.weatherTimer) {
      clearInterval(this.weatherTimer);
      this.weatherTimer = null;
    }
    if (this.trafficTimer) {
      clearInterval(this.trafficTimer);
      this.trafficTimer = null;
    }
    if (this.roomPreviewTimer) {
      clearInterval(this.roomPreviewTimer);
      this.roomPreviewTimer = null;
    }
    this.stopRemapPad();
    if (this.paintHitTimer) {
      clearTimeout(this.paintHitTimer);
      this.paintHitTimer = null;
    }
    if (this.clickFireTimer) {
      clearTimeout(this.clickFireTimer);
      this.clickFireTimer = null;
    }
    this.clickFire = false;
    this.propPhysics.dispose();
    this.propPoses.clear();
    this.cancelRoamRetry();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.gamepadService.setNavigationSuppressed(false);
    this.disposeCity();
    this.engineSound.dispose();
    this.lastFire = false;
    this.lastGatlingShotAt = 0;
    this.lastGatlingSoundAt = 0;
    if (this.recorder.recording) {
      // Leaving the page mid-take still saves what was taken: the alternative is
      // throwing away a drive somebody was recording.
      void this.recorder.stop();
      this.stopRecordClock();
    }
    this.multiplayer.leave();
  }

  /** A city chip on the solo card: the next solo ride starts here. */
  chooseSoloCity(place: DrivePlace): void {
    this.soloCity.set(place);
  }

  /**
   * A solo ride in the chosen city: no room, no other players, no shared state.
   *
   * The mode is LOCAL (`soloFlying`), because a solo pilot has no room row to
   * read a height from; the camera and the physics are this page's own.
   */
  async startSolo(mode: MultiplayerMode): Promise<void> {
    if (!this.shell || this.roamBusy()) {
      return;
    }
    const place = this.soloCity();
    this.latText.set(place.lat.toFixed(4));
    this.lonText.set(place.lon.toFixed(4));
    this.soloFlying.set(mode === 'fly');
    this.flightAltitude.set(mode === 'fly' ? 80 : 0);
    this.soloPitch.set(0);
    if (this.multiplayer.status() !== 'off') {
      this.multiplayer.leave();
      this.clearTracks();
    }
    await this.roamHere();
  }

  /**
   * The melee: the room's CURRENT map, in the chosen ride.
   *
   * An empty room has no street to hand over, and the rotation only moves when
   * somebody brings one — so this brings the chosen city's street and joins it.
   * A room that already has a street ignores the city entirely: the map in
   * rotation is the map, and five minutes later the room rotates it.
   */
  async startMelee(mode: MultiplayerMode): Promise<void> {
    if (!this.shell || this.roamBusy()) {
      return;
    }
    this.soloFlying.set(false);
    this.flightAltitude.set(0);
    // Leave FIRST: `onJoinMode` refuses to change the mode while a room is
    // connected, so choosing before leaving would join the old ride again.
    if (this.multiplayer.status() !== 'off') {
      this.multiplayer.leave();
      this.clearTracks();
    }
    this.onJoinMode(mode);
    let preview = this.roomPreview();
    if (!preview) {
      preview = await this.multiplayer.roomPreview();
      if (preview && this.alive) {
        this.roomPreview.set(preview);
      }
    }
    if ((preview?.route ?? 0) < 2 && this.sequence().length < 2) {
      const place = this.soloCity();
      this.latText.set(place.lat.toFixed(4));
      this.lonText.set(place.lon.toFixed(4));
      await this.roamHere();
      if (this.sequence().length < 2) {
        return;
      }
    }
    await this.joinMultiplayer();
  }

  /**
   * A guest call sign: no name field, no account, no identity.
   *
   * The number is per TAB and never leaves this browser as a fact about the
   * person — it is the same anonymous label every player sees for everyone,
   * which is all a scoreboard needs to tell one car from another.
   */
  private anonymousCallsign(mode: MultiplayerMode): string {
    let seed = 0;
    try {
      const raw = sessionStorage.getItem('thedorey.guest');
      seed = raw === null ? Number.NaN : Number(raw);
      if (!Number.isFinite(seed)) {
        seed = Math.floor(Math.random() * 100);
        sessionStorage.setItem('thedorey.guest', String(seed));
      }
    } catch {
      seed = Math.floor(Math.random() * 100);
    }
    const number = String(Math.abs(Math.trunc(seed)) % 100).padStart(2, '0');
    return `${mode === 'fly' ? 'Pilot' : 'Driver'} ${number}`;
  }

  /** Choose the mode the next join uses. Only before joining: a room is one mode. */
  onJoinMode(mode: MultiplayerMode): void {
    if (this.multiplayer.status() !== 'off') {
      return;
    }
    this.joinMode.set(mode === 'fly' ? 'fly' : mode === 'race' ? 'race' : 'drive');
    try {
      localStorage.setItem(JOIN_MODE_KEY, this.joinMode());
    } catch {
      // Same: the press still applies to this join.
    }
  }

  async joinMultiplayer(): Promise<void> {
    // A room owns the ride once it answers: a solo plane must hand the tick
    // back to the room, or the local flight branch would keep returning early
    // and the joined car would never move.
    this.soloFlying.set(false);
    this.flightAltitude.set(0);
    const route = this.sequence().map((point) => ({ lat: point.lat, lon: point.lon }));
    if (route.length < 2) {
      // A room that already has a street HANDS IT OVER in `hello`, so this page
      // does not have to build one first — only an empty room needs the first
      // player's route. Read fresh rather than trusting the poll: a room can
      // empty between two of them, and then the join would seat everyone at 0,0.
      const preview = await this.multiplayer.roomPreview();
      if ((preview?.route ?? 0) < 2) {
        this.message.set('Build a route before joining the multiplayer room.');
        return;
      }
      this.roomPreview.set(preview);
    }
    const mode = this.joinMode();
    const name = this.anonymousCallsign(mode);
    try {
      localStorage.setItem(JOIN_MODE_KEY, mode);
    } catch {
      // A browser that refuses storage still joins as the chosen mode now.
    }
    this.clearTracks();
    // The preview is a fact about the room BEFORE this page joined; once the
    // socket answers, the scoreboard is the same fact with every field on it.
    this.roomPreview.set(null);
    await this.multiplayer.join(name, route, mode);
    this.kick();
  }

  /**
   * Record the street to a file on this machine.
   *
   * The capture is the map's own canvas, so it is exactly the picture on screen
   * — no second renderer, no permission prompt and nothing uploaded. The cap is
   * one match: a longer take is a bigger blob than a tab should hold.
   */
  toggleRecording(): void {
    if (this.recording()) {
      this.stopRecording();
      return;
    }
    const canvas = this.cityMap?.getCanvas();
    if (!canvas) {
      this.message.set('Start the street before recording it.');
      return;
    }
    if (!this.recorder.start(canvas)) {
      this.message.set('This browser cannot record the street.');
      return;
    }
    this.recording.set(true);
    this.recordClock.set('0:00');
    this.keepMapPaintingForRecording();
    this.recordTimer = setInterval(() => {
      const elapsed = this.recorder.elapsedMs();
      this.recordClock.set(recordingClock(elapsed));
      if (elapsed >= MAX_RECORDING_MS) {
        this.toggleRecording();
      }
    }, 500);
  }

  /**
   * Keep the map painting while a recording runs.
   *
   * canvas.captureStream() only emits frames when its canvas paints, and a
   * parked car leaves the street still — the clip then ended early (measured
   * 2026-12-18: a 6 s idle take saved as 4.6 s, a fully static canvas as
   * 0.03 s; an isolated static WebGL canvas saved 0 s without repaints and
   * 3.97 s for a 4 s take with them). Repainting at the recorder's own frame
   * rate keeps frames flowing for the whole take without rendering faster
   * than the video needs. The loop stops with the record clock.
   */
  private keepMapPaintingForRecording(): void {
    if (this.recordPaintRaf) {
      return;
    }
    const frameMs = 1000 / RECORD_FPS;
    let lastPaint = 0;
    const paint = (now: number) => {
      if (!this.recording()) {
        this.recordPaintRaf = 0;
        return;
      }
      if (now - lastPaint >= frameMs) {
        lastPaint = now;
        this.cityMap?.triggerRepaint();
      }
      this.recordPaintRaf = requestAnimationFrame(paint);
    };
    this.recordPaintRaf = requestAnimationFrame(paint);
  }

  /**
   * Stop the take and report what actually happened.
   *
   * The recorder answers on its own `stop` event, and the answer can be "no
   * frames": a browser that will not encode the canvas hands over a zero-byte
   * chunk and no file. Saying "saved as …" over an empty take is the one lie a
   * record button must not tell, so the sentence follows the promise.
   */
  private stopRecording(): void {
    const saving = this.recorder.stop();
    this.stopRecordClock();
    void saving.then((name) => {
      if (!this.alive) {
        return;
      }
      this.message.set(
        name
          ? `Recording saved as ${name}.`
          : 'Nothing was recorded — this browser handed the page no frames.',
      );
    });
  }

  private stopRecordClock(): void {
    if (this.recordTimer) {
      clearInterval(this.recordTimer);
      this.recordTimer = null;
    }
    if (this.recordPaintRaf) {
      cancelAnimationFrame(this.recordPaintRaf);
      this.recordPaintRaf = 0;
    }
    this.recording.set(false);
    this.recordClock.set('0:00');
  }

  /**
   * Hand the room a street when it is between maps.
   *
   * One map at a time is the host's rule, so rotation is the room clearing its
   * route and the first street offered becoming the next map. The street this
   * page offers is NOT the one on screen: `hello` handed every page in the room
   * the same street, so re-offering it would play that one road all evening.
   * A street from the saved shelf rotates the map, and the street on screen is
   * the fallback for a page that has nothing else.
   */
  private offerRoomMap(): void {
    const match = this.multiplayer.match();
    if (!match || match.state !== 'awaiting-map') {
      // A round is running, or there is no room: nothing is "next up".
      this.nextMapName.set('');
      return;
    }
    if (this.routeOfferedForRound === match.round) {
      return;
    }
    const shelf = this.savedRoadList();
    const choice = nextRoomStreetChoice(
      this.sequence(),
      shelf.map((row) => row.road.points),
    );
    if (!choice) {
      this.nextMapName.set('');
      return;
    }
    this.routeOfferedForRound = match.round;
    // A saved row names itself; the street on screen is named by the HUD, and a
    // page that knows neither leaves the generic sentence standing.
    const row = choice.shelfIndex >= 0 ? shelf[choice.shelfIndex] : null;
    this.nextMapName.set(row ? this.savedName(row) : (this.cityHud()?.street ?? ''));
    this.multiplayer.offerRoute(choice.route);
  }

  /** Read the room's public status for the lobby, if it is still a lobby. */
  /**
   * Read the street's own board for the lobby.
   *
   * The shell's room keeps the same table the standalone host serves, so a
   * packaged app reads it through the bridge first; a page with no shell (a dev
   * server, a static copy) falls through to the host's own routes. A slow or
   * refused read never blocks a drive: this is called once at load, and again
   * when a round ends.
   */
  private async loadHostBoard(): Promise<void> {
    const local = await this.multiplayer.hostBoard(this.anonymousCallsign(this.joinMode()));
    if (this.alive && local) {
      this.applyBoard(local, false, true);
      return;
    }
    if (typeof fetch !== 'function') {
      return;
    }
    try {
      const [board, mine] = await Promise.all([
        fetch('/leaderboard.json?by=best&limit=3', {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        }),
        fetch('/stats', {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        }),
      ]);
      const body = board.ok ? await board.json() : null;
      const stats = mine.ok ? await mine.json() : null;
      // Not the host's answer (a dev server, a page served without it): the
      // cached paint, if there is one, is the best thing to show.
      if (!this.alive || !body || !Array.isArray(body.players)) {
        return;
      }
      // `/leaderboard.json` carries the rank and `/stats` the full row; either
      // alone is enough to say something true, and neither invents a place.
      this.applyBoard(
        {
          players: body.players,
          you: body.you ?? (stats?.known ? stats.you : null),
          roundMs: body.roundMs,
        },
        false,
        false,
      );
    } catch {
      // A host that keeps no record answers with a page or a 404; not an error.
    }
  }

  /**
   * Paint a board from either source, and keep the last good one for the next
   * load. `local` is the shell's own room, which has no `/leaderboard` page.
   */
  private applyBoard(
    body: { players: unknown; you: unknown; roundMs?: unknown },
    cached: boolean,
    local: boolean,
  ): void {
    const hostRound = Number(body.roundMs);
    this.hostRoundMs.set(
      Number.isFinite(hostRound) && hostRound > 0 ? Math.round(hostRound) : null,
    );
    const rows = boardRowsFrom(body.players);
    const you = boardYouFrom(body.you);
    this.hostBoard.set(rows.length ? rows : null);
    this.hostYou.set(you);
    this.hostBoardCached.set(cached);
    this.hostBoardLocal.set(local);
    try {
      if (rows.length) {
        localStorage.setItem(
          BOARD_CACHE_KEY,
          JSON.stringify({ at: Date.now(), board: rows, you }),
        );
      } else {
        localStorage.removeItem(BOARD_CACHE_KEY);
      }
    } catch {
      // A browser that keeps nothing still gets the live board.
    }
  }

  private async refreshRoomPreview(): Promise<void> {
    if (this.multiplayer.status() !== 'off') {
      return;
    }
    const preview = await this.multiplayer.roomPreview();
    if (this.alive && this.multiplayer.status() === 'off') {
      this.roomPreview.set(preview);
    }
  }

  leaveMultiplayer(): void {
    this.lastFire = false;
    this.lastGatlingShotAt = 0;
    this.lastGatlingSoundAt = 0;
    this.multiplayer.leave();
    this.clearTracks();
    this.message.set('Left the room. The drive is local again.');
    void this.loadHostBoard();
  }

  onLatInput(event: Event): void {
    this.latText.set((event.target as HTMLInputElement).value);
    this.armPrefetch();
  }

  onLonInput(event: Event): void {
    this.lonText.set((event.target as HTMLInputElement).value);
    this.armPrefetch();
  }

  /**
   * Read a typed corner QUIETLY while the finger is off the button.
   *
   * Typing a point and then pressing it is the one roam the page can see
   * coming: the coordinates sit in the fields, nobody is waiting, and a street
   * read now turns the press into an instant drive. Debounced, because every
   * keystroke is a new point, and skipped where a fresh street already answers.
   */
  private armPrefetch(): void {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
    }
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      void this.prefetchCorner();
    }, 1_200);
  }

  private async prefetchCorner(): Promise<void> {
    const lat = this.lat();
    const lon = this.lon();
    if (!this.alive || !this.shell || this.roamBusy() || lat === null || lon === null) {
      return;
    }
    await this.roadsReady;
    const key = roamCacheKey(lat, lon);
    const nowLat = this.lat();
    const nowLon = this.lon();
    // Typed past while the store was being read: that corner is not this one.
    if (nowLat === null || nowLon === null || roamCacheKey(nowLat, nowLon) !== key) {
      return;
    }
    const saved = savedRoadFor(this.loadSavedRoads(), key);
    if (saved && savedRoadFresh(saved.atMs, Date.now())) {
      return;
    }
    void this.refreshStoredRoad(key, lat, lon, false);
  }

  applyPreset(place: DrivePlace): void {
    this.latText.set(place.lat.toFixed(4));
    this.lonText.set(place.lon.toFixed(4));
    void this.roamHere();
  }

  useMyLocation(): void {
    if (!('geolocation' in navigator)) {
      this.message.set('This browser has no location API — type a latitude and a longitude instead.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        this.latText.set(position.coords.latitude.toFixed(4));
        this.lonText.set(position.coords.longitude.toFixed(4));
        void this.roamHere();
      },
      (error) => {
        this.message.set(
          error.code === error.PERMISSION_DENIED
            ? 'This page is not allowed to read your location — type a latitude and a longitude instead.'
            : 'The location fix did not arrive — type a latitude and a longitude instead.',
        );
      },
      { enableHighAccuracy: true, timeout: 8_000, maximumAge: 60_000 },
    );
  }

  hold(pad: DrivePad, on: boolean): void {
    if (pad === 'throttle') {
      this.throttle.set(on);
    } else if (pad === 'brake') {
      this.brake.set(on);
    } else if (pad === 'left') {
      this.left.set(on);
    } else if (pad === 'up') {
      this.up.set(on);
    } else if (pad === 'down') {
      this.down.set(on);
    } else {
      this.right.set(on);
    }
    if (on) {
      // The throttle press is a user gesture, which is the one moment a browser
      // lets an audio context start; the tick keeps it fed afterwards.
      if (pad === 'throttle' && this.soundOn()) {
        this.engineSound.enable();
      }
      this.kick();
    }
  }

  /** The touch sticks' own pointers, so two thumbs can move at once. */
  private readonly sticks = new Map<
    'left' | 'right',
    { pointer: number; cx: number; cy: number }
  >();

  /**
   * One thumb on a virtual stick.
   *
   * The stick's CENTRE is the middle of its ring rather than the first touch:
   * a thumb that lands a little off-centre still steers symmetrically, and the
   * knob can be drawn where the finger really is.
   */
  onStickDown(side: 'left' | 'right', event: PointerEvent): void {
    event.preventDefault();
    const element = event.currentTarget as HTMLElement;
    const rect = element.getBoundingClientRect();
    element.setPointerCapture?.(event.pointerId);
    this.sticks.set(side, {
      pointer: event.pointerId,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
    });
    this.applyStick(side, event.clientX, event.clientY);
    this.kick();
  }

  onStickMove(side: 'left' | 'right', event: PointerEvent): void {
    if (this.sticks.get(side)?.pointer !== event.pointerId) {
      return;
    }
    event.preventDefault();
    this.applyStick(side, event.clientX, event.clientY);
  }

  onStickUp(side: 'left' | 'right', event: PointerEvent): void {
    if (this.sticks.get(side)?.pointer !== event.pointerId) {
      return;
    }
    this.sticks.delete(side);
    this.zeroStick(side);
    this.paintCity(true);
  }

  private applyStick(side: 'left' | 'right', clientX: number, clientY: number): void {
    const base = this.sticks.get(side);
    if (!base) {
      return;
    }
    // 48 px of travel is full deflection: a phone thumb rolls about that far
    // without leaving the ring, and a bigger radius reads as a dead zone.
    const dx = clamp((clientX - base.cx) / 48, -1, 1);
    const dy = clamp((clientY - base.cy) / 48, -1, 1);
    if (side === 'left') {
      this.touchSteer.set(dx);
      // Up is accelerator, down is brake-then-reverse, exactly the left stick
      // and W/S the pad and keyboard already use.
      this.touchThrottle.set(Math.max(0, -dy));
      this.touchBrake.set(Math.max(0, dy));
      this.leftStick.set({ x: Math.round(dx * 30), y: Math.round(dy * 30) });
    } else {
      this.touchLookX.set(dx);
      this.touchLookY.set(dy);
      this.rightStick.set({ x: Math.round(dx * 30), y: Math.round(dy * 30) });
    }
  }

  private zeroStick(side: 'left' | 'right'): void {
    if (side === 'left') {
      this.touchSteer.set(0);
      this.touchThrottle.set(0);
      this.touchBrake.set(0);
      this.leftStick.set({ x: 0, y: 0 });
    } else {
      this.touchLookX.set(0);
      this.touchLookY.set(0);
      this.rightStick.set({ x: 0, y: 0 });
    }
  }

  /**
   * One frame of a SOLO aircraft.
   *
   * There is no server here. A plane does not steer like a car: the stick
   * slides it SIDEWAYS while the nose keeps pointing where it was, and the roll
   * and the nose lean are a few degrees of attitude rather than a turn. Up/Down
   * still climb, and the plane ignores buildings and traffic on purpose — it is
   * above them.
   */
  private stepSoloFlight(
    dt: number,
    throttle: number,
    brake: number,
    rise: number,
    lower: number,
    steering: number,
  ): void {
    // The wheel winds on and springs back so the HUD and the lean have a value
    // to read, but it no longer yaws the plane.
    const steer = steerToward(this.steerLock(), steering, dt);
    this.steerLock.set(steer);
    this.steering.set(steering);
    this.slipDeg.set(0);
    this.slipShown.set(0);
    this.slipHold = { ...SLIP_HOLD_START };
    const speedMph = Math.max(
      0,
      integrateSpeed(Math.max(0, this.speed()), throttle, brake, dt, this.flyTopSpeedMph),
    );
    this.speed.set(speedMph);
    const currentLat = this.driveLat();
    const currentLon = this.driveLon();
    if (currentLat === null || currentLon === null) {
      this.resetVehiclePose();
      return;
    }
    const bearing = this.driveBearing();
    const stepM = speedMph * DRIVE.mphToMetresPerSec * dt;
    const forward = offsetPoint(currentLat, currentLon, stepM, bearing);
    // The stick needs airspeed to bite: a parked plane sliding sideways would
    // be a hovering car.
    const strafeMps = FLIGHT_STRAFE_MPS * clamp(speedMph / 40, 0.2, 1);
    const moved = this.boundedStep(
      offsetPoint(forward.lat, forward.lon, steer * strafeMps * dt, bearing + 90),
      performance.now(),
    );
    this.driveLat.set(moved.lat);
    this.driveLon.set(moved.lon);
    this.travelled.set(this.travelled() + stepM);
    const climb = clamp(rise - lower, -1, 1);
    this.flightAltitude.set(clamp(this.flightAltitude() + climb * 24 * dt, 25, 300));
    // The nose follows the stick rather than snapping: a climb is a pitch, and
    // a forward or backward press leans a few degrees the way it is going.
    const targetPitch = climb * 18 + flightLeanDeg(throttle, brake);
    this.soloPitch.set(
      this.soloPitch() + (targetPitch - this.soloPitch()) * Math.min(1, dt * 4),
    );
    this.collision.set(null);
  }

  /**
   * Whether the room car is on, or about to reach, a car the page drew on the
   * road (the traffic, or one of the room's cruisers).
   *
   * The fleet is the page's own scenery — the room has no traffic — so the
   * contact is found here, like the buildings in `roomWallAhead`, and travels
   * as the room's wall veto: a held car is at 0 mph, can steer out, and the
   * traffic moves on.
   */
  private roomTrafficAhead(now: number): boolean {
    if (this.roomFlying()) {
      return false;
    }
    const latest = this.selfTrack.latest();
    const cars = this.vehicle3d?.traffic;
    if (!latest || !cars?.length) {
      return false;
    }
    const forward = latest.speedMph * DRIVE.mphToMetresPerSec;
    const lateral = latest.lateralMps ?? 0;
    const heading =
      latest.bearing +
      (forward === 0 && lateral === 0 && this.brake()
        ? 180
        : (Math.atan2(lateral, forward) * 180) / Math.PI);
    const mps = Math.hypot(forward, lateral);
    const lead = Math.min(0.4, Math.max(0, now - latest.atMs) / 1000 + 0.15);
    const aheadM = Math.max(0.15, mps * lead);
    for (let step = 0; step <= 4; step += 1) {
      const at =
        step === 0
          ? latest
          : offsetPoint(latest.lat, latest.lon, (aheadM * step) / 4, heading);
      if (this.trafficBlockedAt(at, latest.bearing)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether the next step lands on a car the model layer is really drawing.
   *
   * A CPU rasteriser draws no cars (`tickTraffic` returns before placing them),
   * so it collides with none: a wall around something invisible is worse than
   * nothing to hit.
   */
  private trafficBlockedAt(point: { lat: number; lon: number }, bearing: number): boolean {
    const cars = this.vehicle3d?.traffic;
    if (!cars?.length) {
      return false;
    }
    // The bumper, as well as the middle. A radius around the centre alone is
    // priced for two cars side by side, not nose to tail: 2.4 m from centre to
    // centre is inside the other car's bonnet, so a head-on hit landed late
    // enough to be a pass-through on screen.
    const nose = offsetPoint(point.lat, point.lon, CAR_BODY.halfLengthM, bearing);
    return (
      trafficHitAt(cars, point.lat, point.lon) || trafficHitAt(cars, nose.lat, nose.lon)
    );
  }

  /** One frame of engine and brake, if the sound is on and a drive is running. */
  private updateEngineSound(speedMph: number, throttle: number, brake: number): void {
    if (!this.soundOn() || !this.running()) {
      this.engineSound.siren(false);
      this.engineSound.rotor(false);
      return;
    }
    this.engineSound.enable();
    // A helicopter has no tyres to squeal and no brakes on a road, and its bed
    // is a rotor rather than a car's wind and rubber. The engine's own hum
    // stays, because the turboshaft is the other half of the sound.
    const flying = this.pilotActive();
    this.engineSound.update(
      engineTone({
        speedMph,
        throttle,
        brake: flying ? 0 : brake,
        slipDeg: flying ? 0 : this.slipDeg(),
      }),
    );
    this.engineSound.rotor(flying, speedMph);
    // The wail belongs to the PURSUIT, not to the engine: it fades in with the
    // lights and goes when the stop does, and the `soundOn` gate above is the
    // one mute that silences both.
    this.engineSound.siren(!flying && this.policeMode() !== 'none');
  }

  /**
   * A solo wall or another car, played once per collision.
   *
   * Called from the transition guard rather than every frame the chip is up: a
   * car held against a building stays in collision for as long as the throttle
   * is down, and a thud per frame is a jackhammer, not a crash. The speed is
   * the one at the moment of the hit, so the noise and the hole in the run are
   * the same size.
   */
  private crashSound(kind: 'building' | 'traffic', speedMph: number): void {
    // The visual impact feedback does not depend on sound being on.
    this.impactMph.set(Math.max(0, Math.round(Math.abs(speedMph))));
    this.impactFlash.set(true);
    if (this.impactTimer) {
      clearTimeout(this.impactTimer);
    }
    this.impactTimer = setTimeout(() => this.impactFlash.set(false), 320);
    if (!this.soundOn()) {
      return;
    }
    this.engineSound.enable();
    this.engineSound.crash(kind, Math.abs(speedMph));
  }

  /** Show a short action word on the HUD, then clear it. */
  private showActionNote(line: string, ms = 900): void {
    this.actionNote.set(line);
    if (this.actionNoteTimer) {
      clearTimeout(this.actionNoteTimer);
    }
    this.actionNoteTimer = setTimeout(() => this.actionNote.set(null), ms);
  }

  /** Show or hide the secondary traffic, weather and alert chips. */
  toggleHudInfo(): void {
    this.hudCompact.update((compact) => !compact);
  }

  /** The chip: on starts the engine now, off silences it where it stands. */
  toggleSound(): void {
    const on = !this.soundOn();
    this.soundOn.set(on);
    localStorage.setItem(SOUND_STORAGE_KEY, on ? '1' : '0');
    if (on) {
      this.engineSound.enable();
      if (this.running()) {
        this.kick();
      }
    } else {
      this.engineSound.silence();
    }
  }

  stopDrive(): void {
    this.lastFire = false;
    this.lastGatlingShotAt = 0;
    this.lastGatlingSoundAt = 0;
    if (!this.running()) {
      return;
    }
    this.speed.set(0);
    this.running.set(false);
    this.engineSound.silence();
    this.collision.set(null);
    this.mirror.set([]);
    this.stopPolice();
    this.gamepadService.setNavigationSuppressed(false);
    this.finished.set(true);
    this.clearPads();
    this.message.set('Stopped — Drive again starts this street over.');
    // A stopped round may have just been written down; the lobby's board is
    // where a driver reads it.
    void this.loadHostBoard();
    this.paintCity(true);
  }

  leaveDrive(): void {
    this.speed.set(0);
    this.running.set(false);
    this.overtureOpen.set(false);
    this.gamepadService.setNavigationSuppressed(false);
    this.finished.set(false);
    this.sequence.set([]);
    this.steering.set(0);
    this.soloFlying.set(false);
    this.flightAltitude.set(0);
    this.soloPitch.set(0);
    this.driveLat.set(null);
    this.driveLon.set(null);
    this.travelled.set(0);
    this.clearPads();
    this.message.set(null);
    this.engineSound.silence();
    this.collision.set(null);
    this.knockedLine.set(null);
    this.knocked.clear();
    this.ranStops.clear();
    this.clearPlumes();
    this.mirror.set([]);
    this.stopPolice();
    this.resetPropPhysics();
    this.clearPaintMarks();
    this.streetFurniture = [];
    this.green.set([]);
    this.shelters.set([]);
    this.pois.set([]);
    this.intersections.set([]);
    this.exits.set([]);
    this.poiLogos.clear();
    this.refreshStreetDetails();
    this.lastFire = false;
    this.lastGatlingShotAt = 0;
    this.lastGatlingSoundAt = 0;
    this.multiplayer.leave();
    this.refreshCityRoute();
    this.resetTimeAttack();
    setTimeout(() => this.resize(), 0);
  }

  startAgain(): void {
    if (this.sequence().length < 2) {
      return;
    }
    this.travelled.set(0);
    this.soloPenalties.set(0);
    this.resetTimeAttack();
    this.resetStunt();
    this.soloPoliceShots = [];
    this.soloFlightShots = [];
    this.lastPoliceShotAt = 0;
    this.resetVehiclePose();
    this.steering.set(0);
    this.speed.set(0);
    if (this.soloFlying()) {
      // A solo plane starts over the street, with room under it to descend.
      this.flightAltitude.set(80);
      this.soloPitch.set(0);
    }
    this.finished.set(false);
    this.running.set(true);
    this.gamepadService.setNavigationSuppressed(true);
    this.collision.set(null);
    this.message.set(null);
    this.clearLook();
    this.layoutWorld();
    this.last = performance.now();
    this.kick();
  }

  private startDrive(rows: StreetImage[]): void {
    this.sequence.set(rows);
    this.adoptStreetOverture(rows);
    this.travelled.set(0);
    this.soloPenalties.set(0);
    this.resetTimeAttack();
    this.resetStunt();
    this.soloPoliceShots = [];
    this.soloFlightShots = [];
    this.lastPoliceShotAt = 0;
    this.resetVehiclePose();
    this.steering.set(0);
    this.speed.set(0);
    if (this.soloFlying()) {
      this.flightAltitude.set(80);
      this.soloPitch.set(0);
    }
    this.finished.set(false);
    this.running.set(true);
    // Starting a street is the press the audio context needs; the room's own
    // kick below is not a gesture, so this is where it is asked for.
    if (this.soundOn()) {
      this.engineSound.enable();
    }
    this.gamepadService.setNavigationSuppressed(true);
    this.collision.set(null);
    this.knockedLine.set(null);
    this.knocked.clear();
    this.ranStops.clear();
    this.clearPlumes();
    this.mirror.set([]);
    this.stopPolice();
    this.resetPropPhysics();
    this.clearPaintMarks();
    // A new street starts aimed down itself, not wherever the last look ended.
    this.clearLook();
    this.message.set(null);
    this.ensureCity();
    this.observeStage();
    this.refreshCityRoute();
    this.layoutWorld();
    // A drive that starts at nine in the evening follows the clock if it was
    // left on auto, so the first frame is at the right hour.
    if (this.autoConditions()) {
      this.applyAutoConditions();
    }
    this.last = performance.now();
    this.kick();
    // The join row is about to be drawn, so its preview should not wait out a
    // poll interval to say who is already in the room.
    void this.refreshRoomPreview();
    // The stylesheet lays the stage out AFTER this runs: an immersive drive
    // grows the host from a sliver to the whole screen, and a camera aimed at
    // the sliver stands the eye zoom levels out until something moves it. Two
    // frames is the first instant the new box is measurable, and the forced
    // paint is the same one the resize path uses.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (this.sequence().length > 1) {
          this.paintCity(true);
        }
      }),
    );
  }

  private coordinate(text: string, bound: number): number | null {
    const trimmed = text.trim();
    if (!trimmed) {
      return null;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value) || Math.abs(value) > bound) {
      return null;
    }
    return value;
  }

  private readonly releaseDriveInput = (): void => {
    this.clearPads();
    this.fire.set(false);
    this.clickFire = false;
    this.jump.set(false);
    this.touchThrottle.set(0);
    this.touchBrake.set(0);
    this.touchSteer.set(0);
    this.touchLookX.set(0);
    this.touchLookY.set(0);
    this.multiplayer.releaseControls();
  };

  private clearPads(): void {
    this.throttle.set(false);
    this.brake.set(false);
    this.left.set(false);
    this.right.set(false);
    this.up.set(false);
    this.down.set(false);
  }

  private resetVehiclePose(): void {
    this.hopAltitude.set(0);
    this.hopMps = 0;
    const first = routePoint(this.sequence(), this.cumulative(), 0);
    if (!first) {
      this.driveLat.set(null);
      this.driveLon.set(null);
      return;
    }
    this.driveLat.set(first.lat);
    this.driveLon.set(first.lon);
    this.driveBearing.set(first.bearing);
    this.steerLock.set(0);
    this.slipDeg.set(0);
    this.slipShown.set(0);
    this.slipHold = { ...SLIP_HOLD_START };
    this.lateralMps = 0;
    this.lastWallHit = [];
    this.hillAir = {
      airborne: false,
      altitudeM: 0,
      climbMps: 0,
      groundM: null,
      riseMps: 0,
      distanceM: 0,
      samples: [],
    };
    this.hillAltitude.set(0);
  }

  private steerDirection(): -1 | 0 | 1 {
    const direction = (this.right() ? 1 : 0) - (this.left() ? 1 : 0);
    return direction === 0 ? 0 : direction > 0 ? 1 : -1;
  }

  /** How long a round is here, for the scoreboard: the room's own length. */
  readonly matchLengthLabel = computed(() =>
    matchClockText(this.match()?.matchMs ?? 5 * 60_000),
  );

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    // A field on this page owns its own keys: typing a question to the coach
    // must not steer the car, and this listener sees every press on the page.
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    // A rebind is the next press, whatever it is: capture it before any other
    // meaning, or "bind Fire to J" would also jump the car.
    const rebind = this.remap();
    if (rebind?.device === 'keys') {
      event.preventDefault();
      event.stopPropagation();
      // A modifier on its own is not a binding, and it must not consume the
      // press that follows: "Shift+R" should reach the reservation check as R.
      if (
        event.key === 'Shift' ||
        event.key === 'Control' ||
        event.key === 'Alt' ||
        event.key === 'Meta'
      ) {
        return;
      }
      if (event.key === 'Escape') {
        this.cancelRemap();
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === 'r') {
        // Reserved for the result card: a driving action bound here would
        // never see the press, so the binding is refused rather than taken.
        this.controlsNotice.set('Shift+R resets the round result — choose another key.');
      } else {
        this.controls.bindKey(rebind.action as ControlAction, event.key);
      }
      this.cancelRemap();
      return;
    }
    // The settings sheet is modal: Escape closes it, and a key typed into it is
    // not a control press for the street behind.
    if (this.controlsOpen()) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeControls();
      }
      return;
    }
    // The Overture dialog is a field a person types an address into, so no key
    // is claimed while it is open — Escape is the one thing it answers.
    if (this.overtureOpen()) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeOverturePanel();
      }
      return;
    }
    // Shift+R puts a moved result back where it started, and unpins one that
    // was only kept open.
    const heldResult = this.victoryHeld() !== null;
    if (
      event.shiftKey &&
      event.key.toLowerCase() === 'r' &&
      (this.victoryCorner() || (heldResult && this.victoryPinned()))
    ) {
      event.preventDefault();
      event.stopPropagation();
      this.resetVictoryPosition();
      return;
    }
    // A result waiting to be closed is the page's topmost thing after the modal
    // sheets, so Escape closes it exactly as its button does.
    if (event.key === 'Escape' && this.victoryHeld()) {
      event.preventDefault();
      event.stopPropagation();
      this.dismissVictory();
      return;
    }
    if (!this.running()) {
      return;
    }
    // A browser's own shortcuts stay the browser's: Ctrl/Cmd/Alt + a bound
    // letter is a tab, a reload or an action, not a pedal.
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    // V asks the battle assistant, but only in a room: outside one there is no
    // fight to describe and the press would open a microphone for nothing.
    if (event.key.toLowerCase() === 'v' && this.multiplayer.playerId()) {
      event.preventDefault();
      event.stopPropagation();
      void this.battle.ask();
      return;
    }
    const action = this.controls.keyFor(event);
    if (!action) {
      return;
    }
    if (action === 'lookLeft' || action === 'lookRight' || action === 'lookUp' || action === 'lookDown') {
      // Looking is the free-look MODE's, as it has always been for Q/E R/F: a
      // glance mapped to a driving key must not turn the camera by accident.
      if (!this.lookActive()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.nudgeLook(
        action === 'lookLeft' ? -LOOK.keyYaw : action === 'lookRight' ? LOOK.keyYaw : 0,
        action === 'lookUp' ? LOOK.keyPitch : action === 'lookDown' ? -LOOK.keyPitch : 0,
      );
      return;
    }
    if (action === 'fire') {
      event.preventDefault();
      event.stopPropagation();
      this.fire.set(true);
      return;
    }
    if (action === 'jump') {
      event.preventDefault();
      event.stopPropagation();
      this.jump.set(true);
      return;
    }
    if (action === 'turret') {
      event.preventDefault();
      event.stopPropagation();
      this.cycleTurretMode();
      return;
    }
    // Claimed before the shell's own document handler, which is what stops the
    // D-pad walking the page while the car is moving.
    event.preventDefault();
    event.stopPropagation();
    this.hold(this.padFor(action), true);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    const action = this.controls.keyFor(event);
    if (!action) {
      return;
    }
    if (action === 'fire') {
      this.fire.set(false);
      if (this.running()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (action === 'jump' || action === 'turret') {
      return;
    }
    if (action === 'lookLeft' || action === 'lookRight' || action === 'lookUp' || action === 'lookDown') {
      return;
    }
    this.hold(this.padFor(action), false);
    if (this.running()) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  /** The hold signal a keyboard action drives; look/fire never reach this. */
  private padFor(action: ControlAction): DrivePad {
    switch (action) {
      case 'throttle':
        return 'throttle';
      case 'brake':
        return 'brake';
      case 'left':
        return 'left';
      case 'right':
        return 'right';
      case 'viewUp':
        return 'up';
      default:
        return 'down';
    }
  }

  /** Label for the button that leaves a drive and returns to the landing. */
  readonly menuLabel = '← Menu';

  openControls(tab: 'keys' | 'pad' = 'keys'): void {
    this.releaseDriveInput();
    this.controlsTab.set(tab);
    this.controlsOpen.set(true);
    this.cancelRemap();
  }

  closeControls(): void {
    this.cancelRemap();
    this.controlsNotice.set(null);
    this.controlsOpen.set(false);
  }

  /** Open or close the street's provenance sentence (the chip is the default). */
  toggleRoamNote(): void {
    this.noteOpen.set(!this.noteOpen());
    this.armNoteTimer();
  }

  /** Close the sentence again after a few seconds, however it was opened. */
  private armNoteTimer(): void {
    if (this.noteTimer) {
      clearTimeout(this.noteTimer);
    }
    this.noteTimer = setTimeout(() => this.noteOpen.set(false), 9_000);
  }

  setControlsTab(tab: 'keys' | 'pad'): void {
    // The binding notice belongs to the Keyboard tab; leaving it retires it.
    if (tab !== 'keys') {
      this.controlsNotice.set(null);
    }
    this.controlsTab.set(tab);
    this.cancelRemap();
  }

  /** The next key press (or pad button) becomes this action's binding. */
  beginRemap(device: 'keys' | 'pad', action: ControlAction | PadAction): void {
    // A new attempt has its own answer; the last one is stale.
    this.controlsNotice.set(null);
    // Only one listener may be live: a pad poll left running under a keyboard
    // row would bind the next controller press to an action nobody chose.
    this.stopRemapPad();
    this.remap.set({ device, action });
    if (device === 'pad') {
      this.pollRemapPad();
    }
  }

  cancelRemap(): void {
    this.remap.set(null);
    this.stopRemapPad();
  }

  resetControls(): void {
    if (this.controlsTab() === 'pad') {
      this.controls.resetPad();
    } else {
      this.controls.resetKeys();
    }
    this.cancelRemap();
  }

  /** `A`, `D-pad ↑` or `—` for a bound key or button, for the settings rows. */
  controlLabel(action: ControlAction): string {
    return keyLabel(this.controlKeys()[action]);
  }

  padLabel(action: PadAction): string {
    return padButtonName(this.controlPad()[action]);
  }

  /** Whether this row is the one waiting for a press. */
  isRemapping(device: 'keys' | 'pad', action: ControlAction | PadAction): boolean {
    const target = this.remap();
    return target?.device === device && target.action === action;
  }

  private remapPadTimer: ReturnType<typeof setInterval> | null = null;
  private remapPadArmedAt = 0;

  /**
   * Listen for the next pad button, outside the driving loop.
   *
   * The settings sheet can be open on the landing page, where no tick runs, so
   * this is its own small poll. The first quarter second is ignored: the button
   * that OPENED the row is usually still under the thumb.
   */
  private pollRemapPad(): void {
    this.stopRemapPad();
    this.remapPadArmedAt = performance.now() + 250;
    this.remapPadTimer = setInterval(() => {
      const target = this.remap();
      if (!target || target.device !== 'pad' || performance.now() < this.remapPadArmedAt) {
        return;
      }
      const pad = this.gamepadService.connectedGamepad();
      if (!pad) {
        return;
      }
      const index = pad.buttons.findIndex((button) => button.pressed);
      if (index < 0) {
        return;
      }
      this.controls.bindPad(target.action as PadAction, index);
      this.cancelRemap();
    }, 60);
  }

  private stopRemapPad(): void {
    if (this.remapPadTimer) {
      clearInterval(this.remapPadTimer);
      this.remapPadTimer = null;
    }
  }

  /**
   * Name the ship when the camera is over her water.
   *
   * The camera's centre, not the car's position: the view can be looking at the
   * lake from a street beside it, which is exactly when a plaque is useful. A
   * page with no map is not near her, and says nothing.
   */
  private updateShipPlaque(): void {
    const centre = this.cityMap?.getCenter() ?? null;
    this.shipNearby.set(
      shipInReach(
        centre ? { lat: centre.lat, lon: centre.lng } : null,
        USS_ARIZONA_BERTH,
        USS_ARIZONA_PLAQUE_KM,
      ),
    );
  }

  /**
   * The street's opponents when this page has no room behind it.
   *
   * A solo drive has no server to own a rival, so the page does: cars stepped
   * with the same `stepVehicle` as the driver's own, following the same street
   * sequence, and handed to the model layer as ordinary player rows. They are
   * racers, not gunners — see `solo-bots.ts` for why a solo ball has no fight.
   */
  private soloBots: SoloBot[] = [];
  /**
   * One frame of the time attack's clock.
   *
   * It starts on the first metre the car drives, not on the press that began
   * the street: a driver reading the street for ten seconds is not losing a
   * race they never entered. The mile is the odometer's own 1609.344 m, so the
   * HUD's "1.00 mi" and the finish line are the same number.
   */
  private stepTimeAttack(nowMs: number): void {
    if (
      this.multiplayer.playerId() ||
      this.pilotActive() ||
      !this.running() ||
      this.finished() ||
      this.sequence().length < 2
    ) {
      return;
    }
    const next = advanceTimeAttack(
      {
        startedAtMs: this.timeAttackStartMs,
        elapsedMs: this.timeAttackElapsedMs(),
        resultMs: this.timeAttackResultMs(),
      },
      this.travelled(),
      nowMs,
      this.timeAttackBestMs(),
    );
    this.timeAttackStartMs = next.state.startedAtMs;
    this.timeAttackElapsedMs.set(next.state.elapsedMs);
    this.timeAttackStarted.set(
      next.state.resultMs !== null || next.state.startedAtMs !== null,
    );
    if (next.state.resultMs !== null) {
      this.timeAttackResultMs.set(next.state.resultMs);
    }
    if (next.bestMs !== null) {
      this.timeAttackTookRecord.set(true);
      this.timeAttackBestMs.set(next.bestMs);
      try {
        localStorage.setItem(TIME_ATTACK_BEST_KEY, String(next.bestMs));
      } catch {
        // A browser that keeps nothing still gets the run it just drove.
      }
    }
  }

  /** A new attempt: the clock back to zero, the record kept. */
  private resetTimeAttack(): void {
    const fresh = timeAttackStart();
    this.timeAttackStartMs = fresh.startedAtMs;
    this.timeAttackStarted.set(false);
    this.timeAttackElapsedMs.set(fresh.elapsedMs);
    this.timeAttackResultMs.set(fresh.resultMs);
    this.timeAttackTookRecord.set(false);
  }
  /** The street the bots were seated on, so a new roam seats a new field. */
  private soloBotStreet = '';

  /** The size this browser plays at, in miles: the settings sheet owns it. */
  readonly mapRadiusMiles = signal(readMapRadiusMiles());
  readonly mapRadiusChoices = MAP_RADIUS_CHOICES;
  /** A guest may read the room's size but not reshape it. */
  readonly mapSizeLocked = computed(
    () => this.multiplayer.online() && !this.multiplayer.isHost(),
  );
  /** The round this page last resized in; the room takes one change per round. */
  private readonly resizedRound = signal(-1);
  /** A host's one change is already spent for this round. */
  readonly mapRoundUsed = computed(
    () =>
      this.multiplayer.online() &&
      this.multiplayer.isHost() &&
      this.resizedRound() === (this.multiplayer.match()?.round ?? 0),
  );
  /** The size the host just left, and the seconds left to take it back. */
  readonly mapUndo = signal<{ label: string; seconds: number; radiusM: number } | null>(null);
  private mapUndoTimer: ReturnType<typeof setInterval> | null = null;
  /** The HUD's map-size notice: guests see it tick, and the host gets the button. */
  readonly mapChangeText = computed(() => {
    const base = this.mapChangeBase();
    if (!base) {
      return null;
    }
    const seconds = this.mapNoticeSeconds();
    return this.mapNoticeMayReturn() && seconds > 0
      ? `${base} · may move back for ${seconds}s`
      : base;
  });
  private readonly mapChangeBase = signal<string | null>(null);
  private readonly mapNoticeSeconds = signal(0);
  private readonly mapNoticeMayReturn = signal(false);
  private mapChangeTicker: ReturnType<typeof setInterval> | null = null;
  /** Whether the last frame had an open undo window, to notice it closing. */
  private undoWindowWasOpen = false;
  /** The ghost corridor's size and seconds, shown beside the edge readout. */
  readonly mapUndoHint = computed(() => {
    const window = this.multiplayer.mapUndoWindow();
    const seconds = this.mapUndoLeft();
    if (!window || seconds <= 0) {
      return null;
    }
    return `↩ ${(window.radiusM / 1609.344).toFixed(1)} mi · ${seconds}s`;
  });
  private readonly mapUndoLeft = signal(0);
  /** What the sheet shows: a live room's size when there is one to show. */
  readonly mapRadiusShown = computed(() => {
    const roomMap = this.multiplayer.map();
    if (this.multiplayer.online() && roomMap) {
      return Math.round((roomMap.radiusM / 1609.344) * 10) / 10;
    }
    return this.mapRadiusMiles();
  });
  /** The boundary in force: the room's published radius, or this page's. */
  private readonly mapRadiusM = computed(() => {
    const roomMap = this.multiplayer.map();
    return this.multiplayer.online() && roomMap
      ? roomMap.radiusM
      : mapRadiusFromMiles(this.mapRadiusMiles());
  });
  /** The route and radius the corridor was last drawn for. */
  private boundaryRoute: readonly unknown[] | null = null;
  private boundaryRadius = 0;
  private boundaryUndoRadius = 0;
  private boundaryArcSegments = 0;
  /** The undo second the ghost line's opacity was last set for. */
  private undoFadeSeconds = -1;
  /** Whether the live edge is drawn faint to give the ghost corridor room. */
  private undoGhostVisible = false;
  /** The solo countdown, in whole seconds of milliseconds; null inside the map. */
  private readonly soloEdgeMs = signal<number | null>(null);
  private soloOutsideSinceMs: number | null = null;
  /** The room's radius the guest's resize notice was last baselined on. */
  private lastMapRadiusM = 0;
  /** Whether the last frame was outside, so the voice speaks the crossing once. */
  private edgeWasOutside = false;
  /** Whether the three-second warning has been spoken for this excursion. */
  private edgeFinalSpoken = false;

  /** Seconds left before the map returns the car; null while it is inside. */
  readonly mapEdgeMs = computed(() =>
    this.multiplayer.online() ? (this.multiplayer.self()?.edgeMs ?? null) : this.soloEdgeMs(),
  );

  /** The nearest road point, the distance to it and the way back to it. */
  private readonly mapEdge = computed(() => {
    const route = this.sequence();
    const lat = this.driveLat();
    const lon = this.driveLon();
    if (route.length < 2 || lat === null || lon === null) {
      return null;
    }
    const point = { lat, lon };
    const away = routeAwayM(route, point);
    if (!Number.isFinite(away)) {
      return null;
    }
    return { away, radius: this.mapRadiusM(), toRoad: routeBearing(route, point) };
  });

  /** The street relative to the nose: the edge chip's arrow and its words. */
  private readonly edgeGuide = computed(() => {
    const edge = this.mapEdge();
    if (!edge) {
      return null;
    }
    return edgeGuidance({
      awayM: edge.away,
      radiusM: edge.radius,
      toRoad: edge.toRoad,
      bearing: this.driveBearing(),
    });
  });

  /**
   * The edge arrow's rotation, in degrees clockwise on the screen.
   *
   * The map turns with the car, so screen-up is the nose and this is a RELATIVE
   * angle, not a bearing: an absolute one pointed at the right compass point and
   * the wrong part of the screen as soon as the car was not facing north. Far
   * from the edge it points the way out; near or past it, the way back to the
   * street, which is the only direction that matters once the countdown runs.
   */
  readonly mapEdgeTurn = computed(() => {
    const guide = this.edgeGuide();
    if (!guide) {
      return 0;
    }
    const turn = guide.level === 'far' ? guide.off + 180 : guide.off;
    return ((turn % 360) + 360) % 360;
  });

  /** `outside` is the red warning; `near` and `far` are guidance. */
  readonly mapEdgeLevel = computed(() => this.edgeGuide()?.level ?? 'far');

  /**
   * The compass arrow: at the edge while inside, back at the street while the
   * countdown runs. Pointing at the road from the middle of the map would name
   * the wrong direction for a chip that is about the edge.
   */
  readonly mapEdgeBearing = computed(() => {
    const edge = this.mapEdge();
    if (!edge) {
      return this.driveBearing();
    }
    const toRoad = edge.toRoad ?? this.driveBearing();
    const outside = this.mapEdgeMs() !== null || edge.radius - edge.away <= 0;
    return outside ? toRoad : (toRoad + 180) % 360;
  });

  /**
   * The HUD line: a countdown while outside, otherwise the distance to the
   * nearest edge. Silent more than two miles from it, where it is not news.
   *
   * At the edge the sentence changes subject: "Map edge 0.0 mi N" is a compass
   * point aimed at the line the car is already on, while what a driver needs is
   * the street and how far away it is. Those metres are the same ones the
   * countdown is measured from, so the chip and the rule cannot disagree.
   */
  readonly mapEdgeText = computed(() => {
    const left = this.mapEdgeMs();
    const guide = this.edgeGuide();
    if (guide && (left !== null || guide.level !== 'far')) {
      // The arrow is exact; the sentence is what a driver reads mid-corner, so
      // its words are a tested function rather than a template expression.
      return edgeReturnText({
        level: guide.level === 'outside' ? 'outside' : 'near',
        off: guide.off,
        streetM: guide.streetM,
        leftMs: left,
      });
    }
    if (left !== null) {
      return `Return to the map — ${Math.max(1, Math.ceil(left / 1000))}s`;
    }
    const edge = this.mapEdge();
    if (!edge) {
      return null;
    }
    const fromEdge = edge.radius - edge.away;
    if (fromEdge > 2 * 1609.344) {
      return null;
    }
    if (fromEdge <= 0) {
      return 'Past the map edge';
    }
    return `Map edge ${(fromEdge / 1609.344).toFixed(1)} mi ${compassPoint(this.mapEdgeBearing())}`;
  });

  /** The corridor's width, for the chip beside the edge marker. */
  readonly mapSizeText = computed(() => {
    if (this.sequence().length < 2) {
      return null;
    }
    const miles = this.mapRadiusM() / 1609.344;
    return `${Number.isInteger(miles) ? miles.toFixed(0) : miles.toFixed(1)} mi map`;
  });

  /** The map size a driver picks: solo at once, a live room through the wire. */
  setMapRadiusMiles(event: Event): void {
    if (this.mapSizeLocked() || this.mapRoundUsed()) {
      return;
    }
    const target = event.target as HTMLSelectElement | null;
    const miles = rememberMapRadiusMiles(target?.value);
    this.mapRadiusMiles.set(miles);
    if (this.multiplayer.online()) {
      const previousM = this.multiplayer.map()?.radiusM ?? 0;
      const sent = this.multiplayer.setMapRadius(miles);
      if (sent) {
        this.resizedRound.set(this.multiplayer.match()?.round ?? 0);
        if (previousM > 0) {
          this.startMapUndo(`${(previousM / 1609.344).toFixed(1)} mi`, previousM);
        }
      } else {
        this.showNotice('Join a room to resize its map');
      }
    }
  }

  /** Open the ten-second undo, ticking down on the button that offers it. */
  private startMapUndo(label: string, radiusM: number): void {
    if (this.mapUndoTimer) {
      clearInterval(this.mapUndoTimer);
    }
    this.mapUndo.set({ label, seconds: 10, radiusM });
    this.mapUndoTimer = setInterval(() => {
      const current = this.mapUndo();
      if (!current || current.seconds <= 1) {
        this.clearMapUndo();
        return;
      }
      this.mapUndo.set({ ...current, seconds: current.seconds - 1 });
    }, 1_000);
  }

  private clearMapUndo(): void {
    if (this.mapUndoTimer) {
      clearInterval(this.mapUndoTimer);
      this.mapUndoTimer = null;
    }
    this.mapUndo.set(null);
  }

  private clearMapChangeNotice(): void {
    if (this.mapChangeTicker) {
      clearInterval(this.mapChangeTicker);
      this.mapChangeTicker = null;
    }
    this.mapChangeBase.set(null);
    this.mapNoticeSeconds.set(0);
    this.mapNoticeMayReturn.set(false);
  }

  /** Take back the last resize while the room still allows it. */
  undoMapResize(): void {
    const undo = this.mapUndo();
    if (!undo || !this.multiplayer.undoMapRadius()) {
      return;
    }
    this.clearMapUndo();
    this.clearMapChangeNotice();
    this.showNotice(`Map size back to ${undo.label}`);
  }

  /** Whether a radius is one the sheet offers, or needs a row of its own. */
  mapRadiusIsChoice(miles: number): boolean {
    return (MAP_RADIUS_CHOICES as readonly number[]).includes(miles);
  }

  /**
   * Hold a step inside the corridor, and count a drift that crosses its edge.
   *
   * A step may land up to `MAP_MARGIN_M` outside — a drift at speed is a slide,
   * not a teleport — and from there the HUD counts down. When the clock runs out
   * the car is put back on the corridor's edge. Online the room owns both halves
   * (`stepMapEdges`), so this is the solo copy of the same rule.
   */
  private boundedStep(
    point: { lat: number; lon: number },
    now: number,
  ): { lat: number; lon: number } {
    const route = this.sequence();
    if (route.length < 2) {
      this.soloOutsideSinceMs = null;
      if (this.soloEdgeMs() !== null) {
        this.soloEdgeMs.set(null);
      }
      return point;
    }
    const radius = this.mapRadiusM();
    const away = routeAwayM(route, point);
    const bounded =
      away > radius + MAP_MARGIN_M
        ? clampToRoute(route, point, radius + MAP_MARGIN_M)
        : point;
    // Half a metre of slack: the clamp puts a car ON the corridor's edge, and
    // float noise must not read as "outside" and start a countdown at zero.
    if (routeAwayM(route, bounded) <= radius + 0.5) {
      this.soloOutsideSinceMs = null;
      if (this.soloEdgeMs() !== null) {
        this.soloEdgeMs.set(null);
      }
      return bounded;
    }
    this.soloOutsideSinceMs ??= now;
    const left = MAP_RETURN_MS - (now - this.soloOutsideSinceMs);
    if (left <= 0) {
      this.soloOutsideSinceMs = null;
      this.soloEdgeMs.set(null);
      return clampToRoute(route, bounded, radius);
    }
    // Whole seconds: the HUD should tick, not shimmer.
    this.soloEdgeMs.set(Math.ceil(left / 1000) * 1000);
    return bounded;
  }

  /** The room's undo window, while the clock still says it is open. */
  private liveUndoWindow(): { radiusM: number; untilMs: number } | null {
    const window = this.multiplayer.mapUndoWindow();
    return window && window.untilMs > Date.now() ? window : null;
  }

  /** Fade the undo corridor as its ten seconds run down. */
  private refreshUndoFade(
    map: maplibregl.Map,
    window: { radiusM: number; untilMs: number } | null,
  ): void {
    const seconds = window
      ? Math.min(10, Math.max(0, Math.ceil((window.untilMs - Date.now()) / 1000)))
      : 0;
    this.mapUndoLeft.set(window ? seconds : 0);
    if (seconds === this.undoFadeSeconds || !map.getLayer(MAP_UNDO_LAYER)) {
      return;
    }
    this.undoFadeSeconds = seconds;
    map.setPaintProperty(MAP_UNDO_LAYER, 'line-opacity', 0.35 * (seconds / 10));
  }

  /** Draw (or clear) the corridor around the current street. */
  private refreshMapBoundary(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    const undoWindow = this.liveUndoWindow();
    this.refreshUndoFade(map, undoWindow);
    // With a ghost on the map, the live edge steps back so the two read apart.
    const ghost = undoWindow !== null;
    if (ghost !== this.undoGhostVisible && map.getLayer(MAP_BOUNDARY_LAYER)) {
      this.undoGhostVisible = ghost;
      map.setPaintProperty(MAP_BOUNDARY_LAYER, 'line-opacity', ghost ? 0.25 : 0.5);
    }
    const route = this.sequence();
    const radius = this.mapRadiusM();
    const undoRadius = undoWindow?.radiusM ?? 0;
    const arcSegments = Math.min(24, Math.max(6, Math.round(map.getZoom())));
    const drawn = Boolean(map.getSource(MAP_BOUNDARY_SOURCE));
    const undoDrawn = Boolean(map.getSource(MAP_UNDO_SOURCE));
    // The route's own reference, not "already drawn": a style reload can take
    // the source with it, and a cached value must not leave the map edgeless.
    // An expired undo is also a reason to redraw, so its ghost line is cleared.
    if (
      route === this.boundaryRoute &&
      radius === this.boundaryRadius &&
      undoRadius === this.boundaryUndoRadius &&
      arcSegments === this.boundaryArcSegments &&
      (!route.length || drawn) &&
      (undoRadius <= 0 || undoDrawn) &&
      !(undoDrawn && undoRadius <= 0)
    ) {
      return;
    }
    this.boundaryRoute = route;
    this.boundaryRadius = radius;
    this.boundaryUndoRadius = undoRadius;
    this.boundaryArcSegments = arcSegments;
    const parts = routeBufferParts(route, radius, arcSegments);
    const undoParts = undoRadius > 0 ? routeBufferParts(route, undoRadius, arcSegments) : [];
    const collection = (
      coordinates: [number, number][][],
    ): FeatureCollection<MultiLineString> => ({
      type: 'FeatureCollection',
      features: coordinates.length
        ? [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'MultiLineString', coordinates },
            },
          ]
        : [],
    });
    const data = collection(parts);
    const undoData = collection(undoParts);

    let source = map.getSource(MAP_BOUNDARY_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (!source && parts.length) {
      map.addSource(MAP_BOUNDARY_SOURCE, { type: 'geojson', data });
      const firstLabel = map.getStyle().layers?.find((entry) => entry.type === 'symbol')?.id;
      map.addLayer(
        {
          id: MAP_BOUNDARY_LAYER,
          type: 'line',
          source: MAP_BOUNDARY_SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#f59e0b',
            'line-width': 2,
            'line-opacity': undoParts.length ? 0.25 : 0.5,
            'line-dasharray': [3, 4],
          },
        },
        firstLabel,
      );
      this.undoGhostVisible = undoParts.length > 0;
      source = map.getSource(MAP_BOUNDARY_SOURCE) as maplibregl.GeoJSONSource;
    }
    source?.setData(data);

    // The size the undo would restore, drawn under the live edge while the
    // host can still take the change back.
    let undoSource = map.getSource(MAP_UNDO_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (!undoSource && undoParts.length) {
      map.addSource(MAP_UNDO_SOURCE, { type: 'geojson', data: undoData });
      const firstLabel = map.getStyle().layers?.find((entry) => entry.type === 'symbol')?.id;
      const before = map.getLayer(MAP_BOUNDARY_LAYER) ? MAP_BOUNDARY_LAYER : firstLabel;
      map.addLayer(
        {
          id: MAP_UNDO_LAYER,
          type: 'line',
          source: MAP_UNDO_SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#38bdf8',
            'line-width': 1.5,
            'line-opacity': 0.35,
            'line-dasharray': [2, 6],
          },
        },
        before,
      );
      undoSource = map.getSource(MAP_UNDO_SOURCE) as maplibregl.GeoJSONSource;
    }
    undoSource?.setData(undoData);
  }

  /** Seat, step or clear the solo opponents: one call per solo car frame. */
  private updateSoloBots(dt: number): void {
    const route = this.sequence();
    if (this.multiplayer.online() || this.pilotActive() || route.length < 2) {
      if (this.soloBots.length || this.soloBotStreet) {
        this.soloBots = [];
        this.soloBotStreet = '';
      }
      return;
    }
    const lat = this.driveLat();
    const lon = this.driveLon();
    const near = lat !== null && lon !== null ? { lat, lon } : null;
    const key = `${route.length}:${route[0].lat.toFixed(5)},${route[0].lon.toFixed(5)}`;
    if (key !== this.soloBotStreet) {
      this.soloBotStreet = key;
      this.soloBots = spawnSoloBots(route, { count: 3, level: 'pro', near });
    }
    stepSoloBots(this.soloBots, route, dt, near, {
      step: stepVehicle,
      offset: offsetPoint,
      maxMph: DRIVE.maxMph,
    });
  }

  private kick(): void {
    if (!this.alive || this.raf || !this.running()) {
      return;
    }
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    if (!this.alive || !this.running()) {
      return;
    }
    // The settings sheet is modal: a pad in a lap is not driving the car behind
    // it while somebody is choosing which button fires.
    if (this.controlsOpen()) {
      this.last = now;
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    const dt = Math.min(Math.max((now - this.last) / 1000, 0), DRIVE.maxFrameSec);
    if (this.cityMap && this.cityReady()) {
      this.tuneWorldResolution(this.cityMap, now - this.last);
    }
    this.last = now;
    this.updateShipPlaque();
    const input = this.readGamepad(dt);
    // A face button is a PRESS: Y cycles the turret's mode on the rising edge,
    // so holding it down does not race through every mode in a frame.
    if (input.turret && !this.turretHeld) {
      this.cycleTurretMode();
    }
    this.turretHeld = input.turret;
    // The kicker is a PRESS too: a key, the chip or B on a pad fires once, and
    // the press is spent in the frame that sends it.
    if (input.jump && !this.padJumpHeld) {
      this.jump.set(true);
    }
    this.padJumpHeld = input.jump;
    const jumping = this.jump();
    this.jump.set(false);
    // The patrol is the page's own: a room's positions come from its server, so
    // a cruiser chasing a client-side car there would be a second opinion.
    if (!this.multiplayer.online() && !this.pilotActive()) {
      this.updatePolice(dt, now);
      this.updateSoloPoliceShots(now);
    }
    // The right stick looks whether or not the chip was pressed: a pad in the
    // hand is a second mouse, and "free look" that needs a button first is a
    // mode nobody finds. It paints with this frame's own position, below.
    if (input.lookYaw || input.lookPitch) {
      this.gamepadLook(input.lookYaw, input.lookPitch);
    } else if (this.lookStickEngaged) {
      // The stick is back at its centre, so the camera aims back down the road:
      // a released look is a glance that ended, and a camera left turned is how
      // a driver steers by the wrong compass.
      this.releaseStickLook(dt);
    }
    // A key or an on-screen pad is all-or-nothing; a trigger reports its travel.
    // The harder of the two wins, and the amount goes to `stepVehicle` (and so
    // to `integrateSpeed`), so a half-pulled trigger is half the pull.
    const throttle = Math.max(this.throttle() ? 1 : 0, input.throttle, this.touchThrottle());
    const brakePedal = Math.max(this.brake() ? 1 : 0, input.brake, this.touchBrake());
    // A touch stick is a look like a pad's: it engages the glance, and letting
    // go springs the camera back down the road.
    if (this.touchLookX() || this.touchLookY()) {
      this.gamepadLook(this.touchLookX() * 2.4, this.touchLookY() * 1.7);
    }
    const rise = Math.max(this.up() ? 1 : 0, input.rise);
    const lower = Math.max(this.down() ? 1 : 0, input.lower);
    // A touch stick has no D-pad beside it: pushing the left stick up also
    // climbs and pulling it down descends, which is the one gesture a phone has
    // for both speed and height. Kept apart from `rise`/`lower` so a car's
    // camera is still only lifted by Up/Down; both solo flight and a room's
    // plane read this pair.
    const touchClimb = this.touchThrottle() - this.touchBrake();
    const flightRise = Math.max(rise, Math.max(0, touchClimb));
    const flightLower = Math.max(lower, Math.max(0, -touchClimb));
    // A CAR's Up/Down is the camera's height; a FLIER's is its own altitude, and
    // that one belongs to the room (it is where the hits are decided). So while
    // flying the view height is parked and `rise`/`lower` go to the room.
    if (this.pilotActive()) {
      this.altitude.set(0);
    } else {
      this.altitude.set(integrateAltitude(this.altitude(), rise, lower, dt));
    }
    // A SOLO flight is this page's own physics: there is no room row to read a
    // position from, so the plane is flown here and the camera follows it.
    if (this.soloFlying()) {
      this.stepSoloFlight(
        dt,
        throttle,
        brakePedal,
        flightRise,
        flightLower,
        Math.max(-1, Math.min(1, input.steering || this.steerDirection() || this.touchSteer())),
      );
      // The gun is a Gatling on the nose, and a solo flight has no room to
      // spawn a ball: a HELD trigger puts a round out every 100 ms, each one
      // drawn along the bearing the helicopter is flying.
      const firing = this.fire() || this.clickFire || input.fire;
      if (firing && now - this.lastGatlingShotAt >= GATLING_INTERVAL_MS) {
        this.fireSoloFlightShot(now);
        this.lastGatlingShotAt = now;
      }
      this.lastFire = firing;
      this.updateSoloFlightShots(now);
      this.stepPropPhysics(dt);
      this.updateEngineSound(this.speed(), throttle, brakePedal);
      this.layoutWorld();
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    if (this.multiplayer.online()) {
      const firing = this.fire() || this.clickFire || input.fire;
      // A paintball leaving the barrel is a PRESS, not a hit: the room decides
      // where it lands (and whether it lands), so this is the one sound that is
      // about the trigger. A CAR's roof turret pops once per press; a FLIER's
      // Gatling pops on the room's 100 ms cadence while the trigger is held, so
      // the sound is the burst the tracers are leaving on.
      if (firing && this.soundOn()) {
        if (
          !this.lastFire ||
          (this.pilotActive() && now - this.lastGatlingSoundAt >= GATLING_INTERVAL_MS)
        ) {
          this.engineSound.enable();
          this.engineSound.shot();
          this.lastGatlingSoundAt = now;
        }
      }
      this.lastFire = firing;
      const wall = this.roomWallAhead(now);
      // The room has no road traffic (the page's fleet is scenery on its own
      // clock), so contact with it is found here and sent as the wall veto the
      // room already knows: the car stops against it and drives on when clear.
      const traffic = !wall && this.roomTrafficAhead(now);
      // The same request the room is told — its wheel winds on from it, so the
      // slip the page shows has to be built from the same input.
      const roomSteer = input.steering || this.steerDirection() || this.touchSteer();
      this.multiplayer.setInput({
        throttle: throttle > 0.05,
        brake: brakePedal > 0.05,
        throttleAmount: throttle,
        brakeAmount: brakePedal,
        grip: this.roadState().grip,
        steering: roomSteer,
        fire: firing,
        rise: flightRise > 0.05,
        lower: flightLower > 0.05,
        wall: !!wall || traffic,
        wallContact: typeof wall === 'object' ? wall : undefined,
        // A FLIER's gun is fixed forward: it is an attack helicopter, not a
        // car with a roof turret, so the barrel aims down the nose and the
        // room's radar is left out of it. The ball then leaves along the way
        // the aircraft is flying and inherits its speed (see `fireShots`).
        aim: this.pilotActive() ? this.driveBearing() : this.turretAim(),
        auto: this.pilotActive() ? false : this.turretMode() !== 'manual',
        prefer: this.turretMode() === 'foe' ? 'foe' : 'near',
        jump: jumping,
      });
      // The pose this frame belongs to: 120 ms behind the newest snapshot, so
      // the camera moves at the display's rate instead of the room's.
      const drawn = this.selfTrack.sample(now);
      if (drawn) {
        this.speed.set(drawn.speedMph);
        this.driveLat.set(drawn.lat);
        this.driveLon.set(drawn.lon);
        this.driveBearing.set(drawn.bearing);
        this.flightAltitude.set(drawn.altitude ?? 0);
        // Older rooms only expose forward speed, so estimate slip there.
        const lateral = drawn.lateralMps;
        const roomSlip = this.pilotActive()
          ? 0
          : lateral !== undefined && Number.isFinite(lateral)
            ? Math.atan2(-lateral, Math.abs(drawn.speedMph) * DRIVE.mphToMetresPerSec) * 180 / Math.PI
            : slipAngle(roomSteer, drawn.speedMph * DRIVE.mphToMetresPerSec);
        this.slipDeg.set(roomSlip);
        this.stepSlipNotice(roomSlip, now, Math.abs(drawn.speedMph) >= SLIP_STILL_MPH);
      }
      // The room's edge is its own countdown (`edgeMs` in the row); a solo one
      // left over from the last offline drive must not show through it.
      if (this.soloEdgeMs() !== null) {
        this.soloEdgeMs.set(null);
      }
      const impact = this.multiplayer.self()?.impactMps ?? 0;
      if (impact >= WALL.scrapeMps) {
        // A bumper rub can alternate contact and separation on successive
        // room ticks. Keep it one warning until the cars have cleared.
        this.lastTrafficContact = now;
        if (this.collision() !== 'traffic') {
          this.battle.reportCollision('traffic');
          this.crashSound('traffic', impact / DRIVE.mphToMetresPerSec);
        } else if (impact >= 4 && impact / DRIVE.mphToMetresPerSec > this.impactMph() + 5) {
          this.crashSound('traffic', impact / DRIVE.mphToMetresPerSec);
        }
        this.collision.set('traffic');
      } else if (traffic) {
        this.lastTrafficContact = now;
        if (this.collision() !== 'traffic') {
          this.battle.reportCollision('traffic');
          this.crashSound('traffic', this.speed());
        }
        this.collision.set('traffic');
      } else if (wall) {
        if (this.collision() !== 'building') {
          this.battle.reportCollision('building', this.reverseControl());
          this.impactMph.set(0);
        }
        this.collision.set('building');
      } else if (this.collision() === 'building' ||
        (this.collision() === 'traffic' && now - this.lastTrafficContact >= 250)) {
        this.collision.set(null);
      }
      this.stepPropPhysics(dt);
      this.updateEngineSound(this.speed(), throttle, brakePedal);
      this.updateMirror(now);
      this.layoutWorld();
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    const previousMetres = this.travelled();
    // Solo car: the roof turret has no room to fire into, so answer Space with
    // the trigger sound and a short note instead of a silent press.
    const soloFiring = this.fire() || this.clickFire || input.fire;
    if (soloFiring && !this.lastFire) {
      if (this.soundOn()) {
        this.engineSound.enable();
        this.engineSound.shot();
      }
      this.showActionNote('Paintball fired');
    }
    this.lastFire = soloFiring;
    const direction = input.steering || this.steerDirection() || this.touchSteer();
    this.steering.set(direction);
    // The car's own frame (see `stepVehicle`): the wheel winds on, the nose
    // comes round at a rate the speed allows, and the car CARRIES a few degrees
    // off its nose in a corner. The nose is what the camera, the model and the
    // compass follow; `moveBearing` is the way the wheels are actually taking
    // it, which is why a full-lock corner at speed runs wide instead of
    // pivoting on the spot.
    const airborne = this.hopAltitude() > 0 || this.hillAltitude() > 0;
    const frame = stepVehicle(
      {
        speedMph: this.speed(),
        bearing: this.driveBearing(),
        steer: this.steerLock(),
        lateralMps: this.lateralMps,
      },
      { throttle, brake: brakePedal, steering: direction, airborne },
      dt,
      DRIVE.maxMph,
      this.roadState().grip,
    );
    this.steerLock.set(frame.steer);
    this.slipDeg.set(frame.slipDeg);
    // The WHOLE velocity, not the part along the nose: a car stopped by traffic
    // can still carry a little sideways speed, and that is not a drift to
    // announce either.
    this.stepSlipNotice(frame.slipDeg, now, Math.abs(frame.moveMph) >= SLIP_STILL_MPH);
    this.lateralMps = frame.lateralMps;
    // The kicker: a press at speed, then the arc. A room's hop belongs to the
    // room (it is where the hits are decided), so this is the solo car's own.
    if (jumping && !airborne) {
      if (Math.abs(frame.speedMph) >= JUMP.minMph) {
        this.hopMps = JUMP.launchMps;
        this.showActionNote('Hop!');
      } else {
        this.showActionNote(`Hop needs ${JUMP.minMph} mph`);
      }
    }
    const hop = stepHop(this.hopAltitude(), this.hopMps, dt);
    this.hopAltitude.set(hop.altitudeM);
    this.hopMps = hop.climbMps;
    let mph = frame.speedMph;
    const nextBearing = frame.bearing;
    const currentLat = this.driveLat();
    const currentLon = this.driveLon();
    if (currentLat === null || currentLon === null) {
      this.resetVehiclePose();
      return;
    }
    // The room's players are the assistant service's job; the road's own NPC
    // traffic is this page's. Look a car's length and a reaction ahead, at a
    // human rate, so the warning is before the bumper rather than after it.
    if (Math.abs(mph) > 6 && now - this.lastTrafficWarningAt > 4_000) {
      const ahead = offsetPoint(currentLat, currentLon, 13, frame.moveBearing);
      if (this.trafficBlockedAt(ahead, frame.moveBearing)) {
        this.lastTrafficWarningAt = now;
        this.battle.reportCollision('traffic');
      }
    }
    // Signed on purpose: reverse is the same step with the sign flipped, so
    // `offsetPoint` walks back down the road the car came from. The start of
    // the street is as far back as the gearbox goes. The step is the car's WHOLE
    // velocity (`moveMph`): along its nose and across it, so a slide moves the
    // car sideways as well as forward.
    const wanted = previousMetres + frame.moveMph * DRIVE.mphToMetresPerSec * dt;
    const candidateMetres = Math.max(0, wanted);
    if (wanted < 0) {
      mph = 0;
      this.lateralMps = 0;
    }
    const stepM = candidateMetres - previousMetres;
    const candidate = this.boundedStep(
      offsetPoint(currentLat, currentLon, stepM, frame.moveBearing),
      now,
    );
    this.speed.set(mph);
    // Gated on the STEP, not the speed: a car crawling at 0.5 mph went through
    // walls because a speed gate is a hole you can drive through slowly. The
    // gate is a millimetre, not five: a blocked car is put back to 0 mph every
    // frame, so the throttle re-arms it at a fraction of an mph, and a 5 mm gate
    // let those frames through untested — the car crept INTO the wall it had
    // just been refused by, which is how one ends up sitting inside a footprint.
    this.lastWallHit = [];
    const blocked =
      Math.abs(stepM) > 0.001 &&
      this.buildingCollisionAt(
        candidate,
        nextBearing,
        now,
        true,
        { lat: currentLat, lon: currentLon },
        stepM,
        // The body the car HAD, not the one it is turning into: a corner that
        // the swing carries into a wall must read as an entry, not as ground
        // the car was already standing on.
        this.driveBearing(),
      );
    // The road's own cars are solid too, but they MOVE: a wall is answered by
    // its surface (`wallResponse`), a car is hit and the traffic moves on.
    // A step is up to 4.3 m of ground, and a car is hit by anything within 2.4 m
    // of its middle or its nose: at full speed the matching bumper can sit
    // BETWEEN those two probes, so the middle of the step is asked as well.
    const halfway = offsetPoint(currentLat, currentLon, stepM / 2, frame.moveBearing);
    const canHitCar = !blocked && Math.max(this.hopAltitude(), this.hillAltitude()) < 1.5;
    const botHit = canHitCar && this.soloBots.length
      ? hitSoloBot(this.soloBots, { ...frame, lat: currentLat, lon: currentLon }, halfway)
        ?? hitSoloBot(this.soloBots, { ...frame, lat: currentLat, lon: currentLon }, candidate)
      : null;
    const trafficHit = botHit || (canHitCar && Math.abs(mph) > 1 &&
      (this.trafficBlockedAt(candidate, frame.moveBearing) ||
        this.trafficBlockedAt(halfway, frame.moveBearing)));
    // A wall has a SURFACE: take the edge that was entered, keep the part of the
    // velocity along it and send the rest back. Only when that finds nothing to
    // work with (a corner it cannot resolve, a tile that has not landed) does the
    // old shuffle of fixed turns take over.
    const response = blocked
      ? this.wallResponse(currentLat, currentLon, frame.moveBearing, stepM, nextBearing, dt, now)
      : null;
    const slide =
      blocked && !response
        ? this.slideAround(currentLat, currentLon, stepM, nextBearing, now)
        : null;
    if (trafficHit) {
      this.speed.set(botHit?.speedMph ?? 0);
      this.lateralMps = botHit?.lateralMps ?? 0;
      if (this.collision() !== 'traffic') {
        this.battle.reportCollision('traffic');
        this.crashSound('traffic', botHit ? botHit.impactMps / DRIVE.mphToMetresPerSec : mph);
      }
      this.collision.set('traffic');
      // A car that starts on top of traffic is not an offence: only a collision
      // after the drive has moved counts. A stop sign run at ~1.6 m still must.
      if (this.travelled() > 5) {
        this.lastInfractionMs = performance.now();
      }
    } else if (response) {
      this.driveLat.set(response.lat);
      this.driveLon.set(response.lon);
      this.driveBearing.set(response.nose);
      this.travelled.set(Math.max(0, previousMetres + response.metres));
      this.speed.set(clamp(response.forwardMph, -DRIVE.reverseMph, DRIVE.maxMph));
      this.lateralMps = response.rightMps;
      // A scrape is not a crash: only a real impact makes a noise or the first
      // report, and the chip stays up while the car is still rubbing the wall.
      if (this.collision() !== 'building') {
        if (response.impactMps >= WALL.scrapeMps) {
          this.battle.reportCollision('building', this.reverseControl());
          this.crashSound('building', response.impactMps / DRIVE.mphToMetresPerSec);
        } else {
          this.impactMph.set(0);
        }
      }
      this.collision.set('building');
    } else if (blocked && !slide) {
      // A wall stops the STEP, not the drive. The throttle stays as the press
      // left it and the chip stays up while the car is against the building:
      // dropping both is how a held key ended the drive silently, because the
      // next frame is stationary, reads no collision, clears the chip, and no
      // new keydown arrives to re-arm the press (bench 2026-11-30: `0 mph` on
      // screen with nothing saying why, and the car only moved again after the
      // key was released and pressed again). Steering while the chip is up is
      // `slideAround`'s whole job.
      this.speed.set(0);
      this.lateralMps = 0;
      if (this.collision() !== 'building') {
        this.battle.reportCollision('building', this.reverseControl());
        this.crashSound('building', mph);
      }
      this.collision.set('building');
      // Close to the wall, then let the wheel answer (see `creepToWall` and
      // `shuffleAgainstWall`): a car left standing off a building it had bumped
      // was frozen, because the nose is priced by a speed the wall had just
      // zeroed. A car already INSIDE a footprint is worse than stopped — see
      // `pushOutOfBuilding`.
      const posed = { lat: currentLat, lon: currentLon };
      const embedded = this.buildingCollisionAt(posed, this.driveBearing(), now, true);
      const tucked = embedded
        ? this.pushOutOfBuilding(currentLat, currentLon, now)
        : this.creepToWall(currentLat, currentLon, stepM, frame.moveBearing, now);
      if (tucked) {
        this.driveLat.set(tucked.lat);
        this.driveLon.set(tucked.lon);
        this.travelled.set(previousMetres + tucked.step);
      }
      this.shuffleAgainstWall(
        tucked?.lat ?? currentLat,
        tucked?.lon ?? currentLon,
        direction,
        now,
        dt,
      );
    } else {
      const moved = slide ?? candidate;
      const heading = slide ? slide.bearing : nextBearing;
      if (slide) {
        // The fixed-turn shuffle re-aims the whole car, so there is no sideways
        // velocity left to carry.
        this.lateralMps = 0;
      }
      this.driveLat.set(moved.lat);
      this.driveLon.set(moved.lon);
      this.driveBearing.set(heading);
      this.travelled.set(candidateMetres);
      if (this.roamRetryTimer && !roamRetryWanted(this.travelled(), this.lookActive())) {
        // The car is moving, so that retry will not run. Take the promise off
        // the screen instead of leaving it there: it is a claim about the next
        // minute, and this minute the page has decided not to ask.
        this.cancelRoamRetry();
        if (this.roamNoteSettled) {
          this.roamLabel.set(this.roamNoteSettled);
        }
      }
      // A step that moved is what clears it: a stationary frame against the
      // wall is the same collision, not the end of one.
      if (Math.abs(stepM) > 0.01) {
        this.collision.set(null);
      }
      if (mph > 1) {
        this.knockAt(moved, mph);
      }
    }
    // The stop sign is checked on the pose EVERY branch leaves the car at, with
    // the speed it carried into the step. A wall hit (or a slide along it) can
    // be the step that carries the car inside the sign's radius and stop it in
    // the same frame; checking only the clear-step branch lost that offence.
    const posedLat = this.driveLat();
    const posedLon = this.driveLon();
    if (posedLat !== null && posedLon !== null) {
      this.checkStopSigns({ lat: posedLat, lon: posedLon }, mph);
    }
    this.updateSoloBots(dt);
    this.updateHillAir(dt);
    this.stepStunt(dt, now);
    this.stepTimeAttack(now);
    this.stepPropPhysics(dt);
    this.updateEngineSound(this.speed(), throttle, brakePedal);
    this.updateMirror(now);
    this.layoutWorld();
    this.raf = requestAnimationFrame(this.tick);
  };

  /**
   * Where the page asks its barrel to point.
   *
   * The driver's view is the request: a free look turns the turret (Q/E, a
   * stick or a drag), and with the look home it is the car's nose. While the
   * radar is armed the room ignores this and points the barrel itself.
   */
  private turretAim(): number {
    const bearing = this.driveBearing();
    const yaw = this.lookActive() ? this.lookYaw() : 0;
    return (((bearing + yaw) % 360) + 360) % 360;
  }

  /** Cycle the turret: nearest car → the phoenix → manual → nearest car. */
  cycleTurretMode(): void {
    // A helicopter's gun is on the nose: there is no roof mount to hand to the
    // room's radar while flying, so the mode key has nothing to cycle.
    if (this.pilotActive()) {
      this.showNotice('Gatling fixed forward while flying');
      return;
    }
    const order = ['near', 'foe', 'manual'] as const;
    const next = order[(order.indexOf(this.turretMode()) + 1) % order.length];
    this.turretMode.set(next);
    this.showNotice(
      next === 'manual'
        ? 'Turret follows the view'
        : next === 'foe'
          ? 'Turret radar: the phoenix'
          : 'Turret radar: nearest car',
    );
  }

  /** Turn the camera on the car: the horizon, the ground, the whole circle. */
  toggleFreeLook(): void {
    const on = !this.lookActive();
    // A press of the chip is a decision, so the look stays where it is put —
    // releasing a stick must not undo what somebody asked for.
    this.lookStickEngaged = false;
    if (on) {
      // Start where the driving camera already is, so switching on never jumps.
      this.lookYaw.set(0);
      this.lookPitch.set(cityCameraView('hood', this.viewAltitude()).pitch);
      this.standDownRoamRetry();
    }
    this.lookActive.set(on);
    this.paintCity(true);
  }

  /**
   * A released right stick eases the view home, then leaves free look.
   *
   * It never snaps in one frame: at speed a camera that jumps ninety degrees
   * reads as the car having turned. `lookReturnStep` does the arithmetic and
   * says when the aim is the driving view's, which is the one moment switching
   * the mode off cannot move the picture.
   */
  private releaseStickLook(dtSec: number): void {
    const home = cityCameraView('hood', this.viewAltitude()).pitch;
    const step = lookReturnStep(this.lookYaw(), this.lookPitch(), home, dtSec);
    this.lookYaw.set(step.yaw);
    this.lookPitch.set(step.pitch);
    if (step.done) {
      this.lookStickEngaged = false;
      this.lookActive.set(false);
      this.lookYaw.set(0);
      this.lookPitch.set(home);
    }
  }

  /**
   * A look is somebody using this page, so the roam retry that would restart
   * the drive under their hands stands down — the same rule a car that moved
   * already follows — and the note stops promising a minute it will not ask.
   */
  private standDownRoamRetry(): void {
    if (this.roamRetryTimer) {
      this.cancelRoamRetry();
      if (this.roamNoteSettled) {
        this.roamLabel.set(this.roamNoteSettled);
      }
    }
  }

  /**
   * A right stick turns the view, and engages free look the first time it moves.
   *
   * Engaged the same way the chip does — from where the camera already is — so
   * a nudge never jumps, and it STAYS engaged when the stick returns to centre:
   * the view holds where it was put until somebody aims it back down the road,
   * which is what a look means. It paints with the frame's own `layoutWorld`
   * rather than forcing a second one, so a held stick costs one paint a frame.
   */
  private gamepadLook(yaw: number, pitch: number): void {
    if (!this.lookActive()) {
      this.lookYaw.set(0);
      this.lookPitch.set(cityCameraView('hood', this.viewAltitude()).pitch);
      this.lookActive.set(true);
      this.lookStickEngaged = true;
      this.standDownRoamRetry();
    }
    this.lookYaw.set(wrapLookYaw(this.lookYaw() + yaw));
    this.lookPitch.set(clampLookPitch(this.lookPitch() + pitch));
  }

  /** Aim back down the road, and stay in free look. */
  resetLook(): void {
    this.lookStickEngaged = false;
    this.lookYaw.set(0);
    this.lookPitch.set(cityCameraView('hood', this.viewAltitude()).pitch);
    this.paintCity(true);
  }

  /** A turn and a tilt from a key press, so a remote can look as well as a mouse. */
  private nudgeLook(yaw: number, pitch: number): void {
    // A key press is a person aiming, not a stick still being held: the look
    // stays put when the stick goes home.
    this.lookStickEngaged = false;
    this.lookYaw.set(wrapLookYaw(this.lookYaw() + yaw));
    this.lookPitch.set(clampLookPitch(this.lookPitch() + pitch));
    this.paintCity(true);
  }

  private clearLook(): void {
    this.lookStickEngaged = false;
    this.lookActive.set(false);
    this.lookYaw.set(0);
    this.lookPitch.set(CITY_HOOD.pitch);
  }

  /** The drag in flight: which pointer owns the look, and where it started. */
  private lookPointer: number | null = null;
  private lookFrom = { x: 0, y: 0, yaw: 0, pitch: 0 };

  /**
   * One paintball from a click or a tap.
   *
   * A mouse press is not a held trigger: it arrives and it is over. Holding
   * `clickFire` for `FIRE_CLICK_MS` lets the next tick read it as a press (which
   * is where the sound's rising edge comes from), and the room's own cooldown
   * decides how often that can repeat. A press outside a room changes nothing.
   */
  /**
   * The fire pad: a press, whether or not there is a room to fire into.
   *
   * A disabled button was the whole answer an offline drive gave, and a dead
   * control with no reason reads as a broken app — the report was "unable to
   * fire paint balls" over a pad that never said paintballs are the ROOM's
   * (bench 2026-12-04). This is the same check `tick` makes, said out loud.
   */
  pressFire(): void {
    if (!this.multiplayer.online()) {
      this.sayPaint('Paintballs are the room’s — press 👥 Join free-for-all to shoot.', 'hint');
      return;
    }
    this.fire.set(true);
    // A TAP is not a held trigger, and the room samples its input on a 50 ms
    // tick: a click that lasts one frame is a trigger the tick can miss, which
    // is a press that fires nothing at all. `fireOnce` holds the trigger for
    // `FIRE_CLICK_MS` (the same window a stage click already gets), so a tap is
    // always seen and the room's own cooldown still paces repeat fire.
    this.fireOnce();
  }

  fireOnce(): void {
    if (!this.multiplayer.online()) {
      return;
    }
    this.clickFire = true;
    if (this.clickFireTimer) {
      clearTimeout(this.clickFireTimer);
    }
    this.clickFireTimer = setTimeout(() => {
      this.clickFire = false;
      this.clickFireTimer = null;
    }, FIRE_CLICK_MS);
  }

  /**
   * A press on the street itself: the left button fires, and a drag still turns
   * the camera when a look is active. Bound on the map's own box, so a press on
   * the pads beside it stays a pad.
   */
  onStageDown(event: PointerEvent): void {
    this.onLookDown(event);
    if (event.button === 0) {
      this.fireOnce();
    }
  }

  onLookDown(event: PointerEvent): void {
    if (!this.lookActive() || !this.cityMap) {
      return;
    }
    this.lookStickEngaged = false;
    this.lookPointer = event.pointerId;
    this.lookFrom = {
      x: event.clientX,
      y: event.clientY,
      yaw: this.lookYaw(),
      pitch: this.lookPitch(),
    };
    // The pointer is captured, so a drag that leaves the stage keeps turning.
    (event.target as Element | null)?.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  onLookMove(event: PointerEvent): void {
    if (this.lookPointer !== event.pointerId) {
      return;
    }
    this.lookYaw.set(
      wrapLookYaw(this.lookFrom.yaw + (event.clientX - this.lookFrom.x) * LOOK.yawPerPx),
    );
    // Dragging UP raises the view toward the horizon, which is a RISING tilt in
    // MapLibre's own scale (0 is straight down), so the delta is subtracted.
    this.lookPitch.set(
      clampLookPitch(this.lookFrom.pitch - (event.clientY - this.lookFrom.y) * LOOK.pitchPerPx),
    );
    this.paintCity(true);
    event.preventDefault();
  }

  onLookUp(event: PointerEvent): void {
    if (this.lookPointer !== event.pointerId) {
      return;
    }
    this.lookPointer = null;
    (event.target as Element | null)?.releasePointerCapture?.(event.pointerId);
  }

  /**
   * The hour the drive is at: the sun's place, the sky, the lit windows and
   * the lamp glow all follow it. Kept even before a map exists, so the next
   * drive opens at the hour it was left at.
   */
  setTimeOfDay(kind: TimeOfDay): void {
    const changed = kind !== this.timeOfDay();
    const wasAuto = this.autoConditions();
    if (wasAuto) {
      // Picking an hour IS the decision to stop following the clock, and it
      // also clears the weather haze the auto reading had put in the sky.
      this.autoConditions.set(false);
      localStorage.setItem(AUTO_STORAGE_KEY, '0');
      this.weather.set(null);
      // A chip stands for an hour; the clock's own reading stops pricing traffic
      // the moment somebody picks one.
      this.clockHour.set(null);
    }
    if (changed) {
      this.timeOfDay.set(kind);
      localStorage.setItem(TIME_STORAGE_KEY, kind);
    }
    const map = this.cityMap;
    if ((changed || wasAuto) && map && this.cityReady()) {
      this.applyTimeOfDay(map);
    }
  }

  /**
   * Hand the hour to the box's own clock and its weather, or take it back.
   *
   * The choice outlives a reload the same way a picked hour does — a kiosk left
   * on Auto comes back on Auto — and turning it off keeps whatever hour it had
   * reached, so the chips and the scene agree the moment it is switched off.
   */
  setAutoConditions(on: boolean): void {
    if (on === this.autoConditions()) {
      return;
    }
    this.autoConditions.set(on);
    localStorage.setItem(AUTO_STORAGE_KEY, on ? '1' : '0');
    if (on) {
      this.applyAutoConditions();
      return;
    }
    this.weather.set(null);
    this.clockHour.set(null);
    localStorage.setItem(TIME_STORAGE_KEY, this.timeOfDay());
    const map = this.cityMap;
    if (map && this.cityReady()) {
      this.applyTimeOfDay(map);
    }
  }

  /** The hour the clock says, plus the reading at this drive's coordinates. */
  private applyAutoConditions(): void {
    if (!this.autoConditions()) {
      return;
    }
    const now = new Date();
    this.timeOfDay.set(timeOfDayForHour(hourOfDay(Date.now())));
    this.clockHour.set(now.getHours());
    this.clockDay.set(now.getDay());
    const map = this.cityMap;
    if (map && this.cityReady()) {
      this.applyTimeOfDay(map);
    }
    const point = this.cityPoint();
    const lat = point?.lat ?? this.lat() ?? PRESETS[0].lat;
    const lon = point?.lon ?? this.lon() ?? PRESETS[0].lon;
    void this.refreshWeather(lat, lon);
    void this.loadTrafficEvents(lat, lon);
  }

  /**
   * The weather at the drive, for the HUD and for the sky.
   *
   * A keyless read through the shell's own HTTP bridge, so the page needs no
   * account and no second tab. It never fails the drive: a service that cannot
   * answer leaves the hour's own sky in place, which is exactly what a weather
   * chip that could not be read should look like.
   */
  private async refreshWeather(lat: number, lon: number): Promise<void> {
    if (!this.shell) {
      return;
    }
    try {
      const answer = await deadline(this.backend.fetch(weatherUrl(lat, lon)), WEATHER_TIMEOUT_MS);
      if (!answer.ok) {
        return;
      }
      const now = parseWeather(await deadline(answer.json(), WEATHER_TIMEOUT_MS));
      if (!now || !this.alive) {
        return;
      }
      this.weather.set(now);
      const map = this.cityMap;
      if (map && this.cityReady()) {
        this.applyTimeOfDay(map);
      }
    } catch {
      // The hour still sets the light; a forecast is a bonus.
    }
  }

  /**
   * Ask AZ 511 what is happening on the roads around the drive.
   *
   * One read, filtered to `TRAFFIC_EVENT_RADIUS_M` HERE rather than by the
   * shell: the shell serves one cached answer for the whole state (the world map
   * reads the same command), and three kilometres is a question about this
   * drive. A status that says no key is not an error — it is the estimate's own
   * sentence — while a refused or throttled key is, and either way the drive
   * keeps its level.
   */
  private async loadTrafficEvents(lat?: number, lon?: number): Promise<void> {
    if (!this.backend.traffic || this.trafficBusy) {
      return;
    }
    const point = this.cityPoint();
    const atLat = lat ?? point?.lat ?? this.lat();
    const atLon = lon ?? point?.lon ?? this.lon();
    if (atLat === null || atLon === null) {
      return;
    }
    this.trafficBusy = true;
    try {
      const status = await this.backend.az511Status();
      if (status && status.configured === false) {
        // No credential is a known state, not a failure: the note says the level
        // is an estimate and why, which is the honest sentence either way.
        this.trafficLive.set(false);
        this.trafficError.set(null);
        return;
      }
      await this.loadSigns();
      await this.loadAlerts();
      const events = await this.backend.az511Events();
      if (!this.alive) {
        return;
      }
      if (!events) {
        this.trafficLive.set(false);
        return;
      }
      let incidents = 0;
      let closures = 0;
      let nearest: string | null = null;
      let closest = Number.POSITIVE_INFINITY;
      for (const event of events) {
        const distance = haversineMetres(atLat, atLon, event.lat, event.lon);
        if (!(distance <= TRAFFIC_EVENT_RADIUS_M)) {
          continue;
        }
        incidents += 1;
        if (event.closure) {
          closures += 1;
        }
        if (distance < closest) {
          closest = distance;
          nearest = event.roadway || null;
        }
      }
      this.trafficNear.set({ incidents, closures, nearest });
      this.trafficLive.set(true);
      this.trafficError.set(null);
    } catch (error) {
      this.trafficLive.set(false);
      this.trafficNear.set({ incidents: 0, closures: 0, nearest: null });
      // The sentence is clipped where it is COMPOSED (`trafficCondition`'s
      // note), so a long refusal is cut at a word boundary with its
      // parentheses balanced rather than mid-word here.
      this.trafficError.set(reasonText(error, 'the shell did not say why'));
    } finally {
      this.trafficBusy = false;
    }
  }

  /**
   * Ask AZ 511 what its roadside boards are showing.
   *
   * Its own read and its own try: a board that cannot be read leaves the last
   * one standing and must never cost the drive its traffic level. The signs are
   * cached by the shell, so this is one cheap call beside the incident read.
   */
  private async loadSigns(): Promise<void> {
    try {
      const signs = await this.backend.az511Signs();
      if (!this.alive || !signs) {
        return;
      }
      this.signs.set(signs);
    } catch {
      // A board is news, not the road: a refused feed keeps the one on screen.
    }
  }

  /**
   * Ask AZ 511 what it is warning about, in its own try.
   *
   * What is kept is what is in force at the moment of the read: an alert's
   * window is the only thing that makes it current, and the next read (five
   * minutes away) drops one that has ended. A refused feed leaves the last
   * warning up rather than blanking a notice somebody may still be driving into.
   */
  private async loadAlerts(): Promise<void> {
    try {
      const alerts = await this.backend.az511Alerts();
      if (!this.alive || !alerts) {
        return;
      }
      this.alerts.set(activeAlerts(alerts, Date.now()));
    } catch {
      // A notice that cannot be read is not the road's condition.
    }
  }

  /** Where the road's traffic is this second, as the model layer draws it. */
  /** Everything on the road this frame: the cruisers first, then the traffic. */
  private roadPlacements(now = performance.now()): TrafficPlacement[] {
    const police = this.policePlacements(now);
    const traffic = this.trafficPlacements();
    return police.length ? police.concat(traffic) : traffic;
  }

  /** Where the patrol cars are, as the model layer draws them. */
  private policePlacements(now = performance.now()): TrafficPlacement[] {
    // In a room the CRUISERS are the room's: it owns their pursuit and the
    // points their rounds cost. A page-side patrol here would be a second police
    // force that could not touch the score.
    if (this.multiplayer.playerId()) {
      return this.sampledRoomPolice(now).map((unit) => ({
        id: `cruiser-${unit.id}`,
        lat: unit.lat,
        lon: unit.lon,
        headingDeg: unit.bearing,
        tone: 'white' as const,
        police: true,
      }));
    }
    const route = this.cumulative();
    const length = route.length ? route[route.length - 1] : 0;
    if (length < 10 || !this.patrol.length) {
      return [];
    }
    const out: TrafficPlacement[] = [];
    for (const unit of this.patrol) {
      const point = routePoint(
        this.sequence(),
        route,
        unit.metres,
        unit.dir < 0 ? -TRAFFIC_LANE_OFFSET_M : 0,
      );
      if (!point) {
        continue;
      }
      out.push({
        lat: point.lat,
        lon: point.lon,
        headingDeg: unit.dir < 0 ? point.bearing + 180 : point.bearing,
        // A police car's paint is its livery; the tone is only the dot fallback.
        tone: 'white',
        police: true,
      });
    }
    return out;
  }

  /**
   * One frame of the police: the limit under the car, whether anything has been
   * done about it, and where the cruisers are.
   *
   * The pursuit runs along the STREET, in metres, exactly like the car — a
   * cruiser is a placement on the same road, so it cannot cut a block or arrive
   * from nowhere. It closes at `POLICE.chaseFactor` times the limit (up to
   * `chaseMaxMph`), and has the car once it is inside `POLICE.caughtM`.
   */
  private updatePolice(dt: number, now: number): void {
    const route = this.cumulative();
    const length = route.length ? route[route.length - 1] : 0;
    if (length < 40) {
      if (this.patrol.length) {
        this.stopPolice();
      }
      return;
    }
    if (!this.patrol.length) {
      this.postPatrol();
    }
    const limit = speedLimitMph(roadClassAt(this.roamSegments(), this.travelled()));
    this.policeLimit.set(limit);
    const over = this.speed() - limit;
    this.overLimitMs =
      over > POLICE.toleranceMph ? this.overLimitMs + dt * 1000 : 0;
    const alert = policeAlert({
      overMs: this.overLimitMs,
      infractionAtMs: this.lastInfractionMs,
      nowMs: now,
    });
    const travelled = this.travelled();
    if (this.policeMode() === 'pulled') {
      const unit = this.patrol[this.chaser];
      if (unit && now - unit.atMs >= POLICE.pulledMs) {
        // Away behind the car: the cruiser that just stopped you must not be the
        // bumper you pull away into.
        unit.metres = patrolStep(travelled - POLICE.resumeBehindM, 0, length);
        unit.mode = 'patrol';
        unit.dir = 1;
        unit.atMs = now;
        this.chaser = -1;
        this.calmMs = 0;
        // A stop answers whatever put the car here: a stamp left over from the
        // pursuit (or from bumping the cruiser while it stopped you) must not
        // start the next one the moment this one ends.
        this.lastInfractionMs = null;
        this.policeMode.set('none');
      }
    } else if (alert !== 'none') {
      if (this.policeMode() === 'none') {
        this.chaser = this.nearestCruiser(travelled, length);
      }
      if (this.chaser >= 0) {
        if (this.policeMode() !== 'chase') {
          this.chaseAtMs = now;
          // The first round comes after a beat of lights, not on the frame the
          // chase starts: a cruiser that shoots from nowhere is not a warning.
          this.lastPoliceShotAt = now;
        }
        // The infraction is ANSWERED by this pursuit: without consuming it, a
        // stop that ends re-triggers on the same ten-second stamp and the car
        // is pulled over again seconds later for an offence it already served
        // (bench: pulled at 32 mph, released, re-chased and re-pulled inside
        // the same window). One offence, one stop.
        this.lastInfractionMs = null;
        this.policeMode.set('chase');
        this.calmMs = 0;
      }
    } else if (this.policeMode() === 'chase') {
      // Nothing illegal for a while and the pursuit ends rather than following
      // a careful driver around the block for ever — and a car that has simply
      // OUTRUNNED the cruiser loses it, which is the only way a faster car can
      // be free of one that never closes (bench: 102 mph against a 72 mph
      // cruiser left the lights on for good).
      const unit = this.patrol[this.chaser];
      const gap = unit ? this.signedGap(unit.metres, travelled, length) : 0;
      const lost =
        Math.abs(gap) > POLICE.escapeM && now - this.chaseAtMs >= POLICE.escapeGraceMs;
      this.calmMs = lost ? this.calmMs + dt * 1000 : 0;
      if (this.calmMs >= POLICE.giveUpMs) {
        const unit = this.patrol[this.chaser];
        if (unit) {
          unit.mode = 'patrol';
          unit.atMs = now;
        }
        this.chaser = -1;
        this.policeMode.set('none');
      }
    }
    const chaseMph = Math.min(POLICE.chaseMaxMph, limit * POLICE.chaseFactor);
    for (const [index, unit] of this.patrol.entries()) {
      if (unit.mode === 'pulled') {
        continue;
      }
      if (index !== this.chaser) {
        if (unit.mode === 'chase') {
          unit.mode = 'patrol';
        }
        unit.dir = 1;
        unit.metres = patrolStep(
          unit.metres,
          POLICE.patrolMph * DRIVE.mphToMetresPerSec * dt,
          length,
        );
        continue;
      }
      unit.mode = 'chase';
      const step = chaseMph * DRIVE.mphToMetresPerSec * dt;
      const delta = this.signedGap(unit.metres, travelled, length);
      if (
        Math.abs(delta) <= POLICE.fireM &&
        now - this.lastPoliceShotAt >= POLICE.fireMs
      ) {
        this.lastPoliceShotAt = now;
        this.fireSoloPoliceShot(unit, now);
      }
      if (Math.abs(delta) <= POLICE.caughtM) {
        unit.mode = 'pulled';
        unit.atMs = now;
        this.speed.set(0);
        this.lastInfractionMs = null;
        this.policeMode.set('pulled');
      } else {
        unit.dir = delta < 0 ? -1 : 1;
        unit.metres = patrolStep(
          unit.metres,
          unit.dir * Math.min(Math.abs(delta), step),
          length,
        );
      }
    }
    this.paintPoliceMarkers(route);
  }

  /**
   * One round from the chasing cruiser, with the gap it has to cross.
   *
   * Solo has no room simulation, so this is a hit-scan shot the page can DRAW:
   * the ball crosses the gap over `POLICE.shotFlightMs`, then takes a point. It
   * is deliberately not a second physics engine — the room still owns every
   * real paintball — but it is visible and it is charged, which is what the
   * solo police were missing.
   */
  private fireSoloPoliceShot(unit: PoliceUnit, now: number): void {
    const from = routePoint(
      this.sequence(),
      this.cumulative(),
      unit.metres,
      0,
    );
    const to = this.cityPoint();
    if (!from || !to) {
      return;
    }
    this.soloShotId += 1;
    this.soloPoliceShots.push({
      id: 9_000_000 + this.soloShotId,
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      atMs: now,
    });
    if (this.soloPoliceShots.length > 8) {
      this.soloPoliceShots.shift();
    }
    if (this.soundOn()) {
      this.engineSound.shot();
    }
  }

  /**
   * Fire a solo flier's paintball down the nose.
   *
   * It leaves from the gun nine metres ahead of the aircraft's centre (the nose,
   * not the camera), and runs the room's 38 m at the room's muzzle speed. The
   * caller fires it on a held trigger's cadence; in a room the same trigger is
   * the room's own `fireShots`, which uses the Gatling's two-tick cooldown for a
   * flier and aims at the nose because the gun is fixed forward.
   */
  private fireSoloFlightShot(now: number): void {
    const lat = this.driveLat();
    const lon = this.driveLon();
    if (lat === null || lon === null) {
      return;
    }
    const bearing = this.driveBearing();
    const from = offsetPoint(lat, lon, 9, bearing);
    const to = offsetPoint(from.lat, from.lon, SOLO_SHOT_RANGE_M, bearing);
    this.soloShotId += 1;
    this.soloFlightShots.push({
      id: 8_000_000 + this.soloShotId,
      fromLat: from.lat,
      fromLon: from.lon,
      toLat: to.lat,
      toLon: to.lon,
      altitude: this.flightAltitude(),
      atMs: now,
    });
    if (this.soloFlightShots.length > 10) {
      this.soloFlightShots.shift();
    }
    if (this.soundOn()) {
      this.engineSound.enable();
      this.engineSound.shot();
    }
  }

  /** Drop the flight rounds that have finished their run. */
  private updateSoloFlightShots(now: number): void {
    if (!this.soloFlightShots.length) {
      return;
    }
    this.soloFlightShots = this.soloFlightShots.filter(
      (shot) => now - shot.atMs < SOLO_SHOT_FLIGHT_MS,
    );
  }

  /** Land every police round whose flight has finished, and charge for it. */
  private updateSoloPoliceShots(now: number): void {
    if (!this.soloPoliceShots.length) {
      return;
    }
    const live: SoloPoliceShot[] = [];
    for (const shot of this.soloPoliceShots) {
      if (now - shot.atMs < POLICE.shotFlightMs) {
        live.push(shot);
        continue;
      }
      this.soloPenalties.update((count) => count + 1);
      this.sayPaint('Police fire — 1 point gone', 'tagged');
    }
    this.soloPoliceShots = live;
  }

  /** The rounds to draw: the room's in a room, the patrol's in solo. */
  private visibleShots(): readonly MultiplayerShot[] {
    if (this.multiplayer.online()) {
      const shots = this.multiplayer.shots();
      if (!this.spentShots.size) {
        return shots;
      }
      // A ball that broke on the page's own traffic is gone on screen even
      // though the room (which has no traffic) still flies it.
      return shots.filter((shot) => !this.spentShots.has(shot.id));
    }
    const now = performance.now();
    const shots: MultiplayerShot[] = this.soloPoliceShots.map((shot) => {
      const progress = clamp(
        (now - shot.atMs) / POLICE.shotFlightMs,
        0,
        1,
      );
      return {
        id: shot.id,
        shooter: 'police',
        lat: shot.fromLat + (shot.toLat - shot.fromLat) * progress,
        lon: shot.fromLon + (shot.toLon - shot.fromLon) * progress,
        altitude: 1.15 + Math.sin(progress * Math.PI) * 0.35,
      };
    });
    // The flier's own rounds, with gravity on them: the muzzle is 1.15 m above
    // the aircraft (as in the room) and the ball falls as it crosses the reach.
    for (const shot of this.soloFlightShots) {
      const progress = clamp((now - shot.atMs) / SOLO_SHOT_FLIGHT_MS, 0, 1);
      const seconds = (progress * SOLO_SHOT_FLIGHT_MS) / 1000;
      shots.push({
        id: shot.id,
        shooter: 'you',
        lat: shot.fromLat + (shot.toLat - shot.fromLat) * progress,
        lon: shot.fromLon + (shot.toLon - shot.fromLon) * progress,
        altitude: Math.max(
          0.2,
          shot.altitude + 1.15 - 0.5 * 9.81 * seconds * seconds,
        ),
      });
    }
    return shots;
  }

  /**
   * How far ahead of a cruiser the car is, the short way round the street.
   *
   * Positive means the car is ahead of the cruiser; a street joins end to end,
   * so the gap is never more than half its length either way.
   */
  private signedGap(cruiserMetres: number, travelled: number, length: number): number {
    let gap = travelled - cruiserMetres;
    if (gap > length / 2) {
      gap -= length;
    } else if (gap < -length / 2) {
      gap += length;
    }
    return gap;
  }

  /**
   * The cruiser nearest the car, preferring one behind it.
   *
   * A car ahead has to turn round first, so it is priced at twice the distance:
   * the police who respond are the ones already following.
   */
  private nearestCruiser(travelled: number, length: number): number {
    let best = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const [index, unit] of this.patrol.entries()) {
      const gap = this.signedGap(unit.metres, travelled, length);
      const cost = gap <= 0 ? Math.abs(gap) : gap * 2;
      if (cost < bestCost) {
        bestCost = cost;
        best = index;
      }
    }
    return best;
  }

  /** A new street posts its own cruisers and forgets the last pursuit. */
  private postPatrol(): void {
    const route = this.cumulative();
    const length = route.length ? route[route.length - 1] : 0;
    const now = performance.now();
    this.patrol = patrolPosts(length).map((metres) => ({
      metres,
      mode: 'patrol' as const,
      dir: 1 as const,
      atMs: now,
    }));
    this.soloPoliceShots = [];
    this.lastPoliceShotAt = now;
    this.chaser = -1;
    this.overLimitMs = 0;
    this.calmMs = 0;
    this.lastInfractionMs = null;
    this.policeMode.set('none');
  }

  /** A street, a stop or a teardown: no cruisers and no lights. */
  private stopPolice(): void {
    this.patrol = [];
    this.soloPoliceShots = [];
    this.lastPoliceShotAt = 0;
    this.chaser = -1;
    this.overLimitMs = 0;
    this.calmMs = 0;
    this.lastInfractionMs = null;
    this.policeMode.set('none');
    this.clearPoliceMarkers();
  }

  /**
   * The cruisers near enough to see, as strobing markers.
   *
   * A 3D model is invisible on a CPU rasteriser and behind the camera from the
   * driver's seat, so the lights are also a DOM marker at the car's own
   * coordinate — the one thing that says "police" from a distance either way.
   */
  private paintPoliceMarkers(route: number[]): void {
    const map = this.cityMap;
    const car = this.cityPoint();
    if (!map || !this.cityReady() || !car) {
      this.clearPoliceMarkers();
      return;
    }
    const keep = new Set<number>();
    for (const [index, unit] of this.patrol.entries()) {
      const point = routePoint(this.sequence(), route, unit.metres, 0);
      if (!point) {
        continue;
      }
      if (haversineMetres(car.lat, car.lon, point.lat, point.lon) > POLICE.strobeM) {
        continue;
      }
      keep.add(index);
      const marker = this.policeMarkers.get(index);
      if (marker) {
        marker.setLngLat([point.lon, point.lat]);
        continue;
      }
      this.policeMarkers.set(
        index,
        new maplibregl.Marker({ element: policeLightElement(), anchor: 'center' })
          .setLngLat([point.lon, point.lat])
          .addTo(map),
      );
    }
    for (const [index, marker] of [...this.policeMarkers]) {
      if (!keep.has(index)) {
        for (const animation of marker.getElement().getAnimations({ subtree: true })) {
          animation.cancel();
        }
        marker.remove();
        this.policeMarkers.delete(index);
      }
    }
  }

  private clearPoliceMarkers(): void {
    for (const marker of this.policeMarkers.values()) {
      for (const animation of marker.getElement().getAnimations({ subtree: true })) {
        animation.cancel();
      }
      marker.remove();
    }
    this.policeMarkers.clear();
  }

  private trafficPlacements(): TrafficPlacement[] {
    const route = this.cumulative();
    const length = route.length ? route[route.length - 1] : 0;
    const reading = this.traffic();
    if (length < 10 || reading.vehicles < 1) {
      return [];
    }
    const cars = trafficCars({
      routeMetres: length,
      share: reading.share,
      count: reading.vehicles,
      elapsedSec: performance.now() / 1000,
    });
    const placements: TrafficPlacement[] = [];
    for (const [index, car] of cars.entries()) {
      const point = routePoint(
        this.sequence(),
        route,
        car.metres,
        car.lane * TRAFFIC_LANE_OFFSET_M,
      );
      if (!point) {
        continue;
      }
      placements.push({
        id: `traffic-${index}`,
        lat: point.lat,
        lon: point.lon,
        // The oncoming lane faces the other way: a car driving at the camera
        // with its bonnet pointing away reads as a mistake at any speed.
        headingDeg: car.lane === 1 ? point.bearing : point.bearing + 180,
        tone: car.tone,
      });
    }
    return placements;
  }

  /**
   * One traffic frame: move the cars, and re-read the incidents now and then.
   *
   * The fleet is on its own clock (`elapsedSec` from `performance.now`), so the
   * cars keep moving while the page is parked. Only a renderer that DRAWS models
   * is asked to repaint — a CPU rasteriser keeps the HUD and skips the layer,
   * the same rule `addVehicleModels` follows.
   */
  private tickTraffic(): void {
    if (!this.alive) {
      return;
    }
    const rows = this.sequence();
    const first = rows[0];
    const last = rows[rows.length - 1];
    const key =
      rows.length > 1 && first && last
        ? `${rows.length}:${first.lat},${first.lon}:${last.lat},${last.lon}`
        : '';
    const now = performance.now();
    if (key && key !== this.trafficRouteKey) {
      // A street this page has not asked about yet: read its incidents now.
      this.trafficRouteKey = key;
      this.lastTrafficRead = now;
      void this.loadTrafficEvents();
    } else if (key && now - this.lastTrafficRead > TRAFFIC_REFRESH_MS) {
      this.lastTrafficRead = now;
      void this.loadTrafficEvents();
    }
    // A board is DOM, so it is drawn whatever the renderer: a CPU rasteriser
    // keeps the signs beside the road and skips only the 3D vehicles.
    this.placeSignBoard();
    if (!this.vehicle3d) {
      return;
    }
    const placements = this.roadPlacements();
    this.setVehicleTraffic(placements);
    if (placements.length) {
      this.cityMap?.triggerRepaint();
    }
  }

  /**
   * The boards the car is about to pass, standing beside the road.
   *
   * A sign is a PLACE, so in the city view it is drawn where it is: a small
   * board on a post at the sign's own coordinate, which the camera walks past.
   * Up to `SIGN_BOARDS_MAX` are drawn, nearest first — a street passes more
   * than one — and a board the car has left fades out rather than vanishing
   * between two frames. The HUD keeps the words only when there is no map to
   * put them on, so the same message is never printed twice.
   */
  private placeSignBoard(): void {
    const map = this.cityMap;
    const point = this.cityPoint();
    if (!map || !this.cityReady() || !point) {
      this.clearSignBoards();
      return;
    }
    const near = nearestSigns(
      this.signs(),
      point.lat,
      point.lon,
      SIGN_RADIUS_M,
      SIGN_BOARDS_MAX,
    );
    const key = near.map((row) => row.sign.id).join('|');
    if (key === this.signBoardKey) {
      // The same boards: a marker follows its own coordinate, so the map moves
      // it for free and nothing is rebuilt.
      return;
    }
    const keep = new Set(near.map((row) => row.sign.id));
    for (const [id, marker] of this.signMarkers) {
      if (!keep.has(id)) {
        this.signMarkers.delete(id);
        this.fadeSignBoard(marker);
      }
    }
    for (const row of near) {
      if (this.signMarkers.has(row.sign.id)) {
        continue;
      }
      const marker = this.buildSignBoard(row.sign, map);
      if (marker) {
        this.signMarkers.set(row.sign.id, marker);
      }
    }
    this.signBoardKey = key;
  }

  /**
   * One board on a post at its own coordinate, faded in.
   *
   * Built by hand and styled INLINE: a node created here is outside the
   * template, so it carries no Angular scoping attribute and a component rule
   * would never match it. The fade is what makes a board that appears as the
   * car comes within range read as roadside furniture rather than as a popup.
   */
  private buildSignBoard(sign: Az511MessageSign, map: maplibregl.Map): maplibregl.Marker | null {
    const element = document.createElement('div');
    element.style.cssText =
      'display:flex;flex-direction:column;align-items:center;pointer-events:none;' +
      'opacity:0;transition:opacity 260ms ease-out;';
    const board = document.createElement('div');
    board.style.cssText =
      'background:#0b3d2c;border:2px solid #e2e8f0;border-radius:4px;' +
      'padding:3px 7px;color:#fde68a;font:600 11px/1.35 system-ui,sans-serif;' +
      'text-align:center;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.45);';
    const lines = signLines(sign);
    for (const line of lines.length ? lines : ['—']) {
      const row = document.createElement('div');
      row.textContent = line;
      board.appendChild(row);
    }
    const post = document.createElement('div');
    post.style.cssText = 'width:4px;height:16px;background:#94a3b8;';
    element.append(board, post);
    const marker = new maplibregl.Marker({ element, anchor: 'bottom' })
      .setLngLat([sign.lon, sign.lat])
      .addTo(map);
    // One frame, so the transition has a start value to move from.
    requestAnimationFrame(() => {
      if (this.alive) {
        element.style.opacity = '1';
      }
    });
    return marker;
  }

  /** Fade a board out, then take its node off the map. */
  private fadeSignBoard(marker: maplibregl.Marker): void {
    const element = marker.getElement();
    element.style.transition = 'opacity 220ms ease-in';
    element.style.opacity = '0';
    setTimeout(() => {
      if (this.alive) {
        marker.remove();
      }
    }, 240);
  }

  /** Every board goes: a different road, or a map being torn down. */
  private clearSignBoards(): void {
    for (const marker of this.signMarkers.values()) {
      marker.remove();
    }
    this.signMarkers.clear();
    this.signBoardKey = '';
  }

  /**
   * Stand the street's own signage on the map: a blade at every named crossing,
   * a signal gantry where a junction is signalised, and a freeway's overhead
   * guide/exit signs where the drive has numbered junctions.
   *
   * All of it is built from the SAME Overpass answer the drive was stitched
   * from, so a sign can never name a street this road does not cross or an exit
   * the ramp does not serve. Nodes are DOM markers like the AZ 511 boards
   * (`buildSignBoard`) because arbitrary sign text cannot be a sprite, and the
   * map moves them for free; `signageKey` is what stops a rebuild on every
   * street re-read.
   */
  private refreshSignage(): void {
    const map = this.cityMap;
    const points = this.sequence();
    if (!map || !this.cityReady() || points.length < 2) {
      this.clearSignage();
      this.signageKinds.set('');
      return;
    }
    const intersections = this.intersections();
    const signs = overheadSigns(points, this.exits());
    const key =
      intersections
        .map((row) => `${row.id}:${row.signal ? 1 : 0}:${Math.round(row.alongM)}`)
        .join('|') +
      '#' +
      signs.map((row) => `${row.id}:${row.lines.join('/')}`).join('|');
    if (key !== this.signageKey) {
      this.signageKey = key;
      const wanted = new Map<string, { lat: number; lon: number; element: HTMLDivElement }>();
      for (const row of intersections) {
        const at = roadsideAt(points, row.alongM, BLADE_ACROSS_M);
        if (at) {
          wanted.set(`blade:${row.id}`, { ...at, element: streetBladeElement(row) });
        }
        if (row.signal) {
          const pole = roadsideAt(points, row.alongM, SIGNAL_ACROSS_M);
          if (pole) {
            wanted.set(`signal:${row.id}`, { ...pole, element: overheadSignalElement() });
          }
        }
      }
      for (const sign of signs) {
        wanted.set(`sign:${sign.id}`, {
          lat: sign.lat,
          lon: sign.lon,
          element: guideSignElement(sign),
        });
      }
      for (const [id, marker] of this.signageMarkers) {
        if (!wanted.has(id)) {
          this.signageMarkers.delete(id);
          marker.remove();
        }
      }
      for (const [id, row] of wanted) {
        if (this.signageMarkers.has(id)) {
          continue;
        }
        const marker = new maplibregl.Marker({ element: row.element, anchor: 'bottom' })
          .setLngLat([row.lon, row.lat])
          .addTo(map);
        this.signageMarkers.set(id, marker);
      }
    }
    this.signageKinds.set(signageTally(intersections, signs));
  }

  /** Every sign goes: a different road, or a map being torn down. */
  private clearSignage(): void {
    for (const marker of this.signageMarkers.values()) {
      marker.remove();
    }
    this.signageMarkers.clear();
    this.signageKey = '';
  }

  /**
   * Drive the nearest OpenStreetMap road asked of Overpass. A straight line
   * from the typed point stands in when Overpass cannot answer, and is stated
   * as that rather than passed off as a road.
   */
  async roamHere(retry = false, force = false): Promise<void> {
    if (!this.shell) {
      return;
    }
    // The box's stored streets arrive asynchronously; a press at the very first
    // moment has to wait for that read, or it rebuilds the route this exists to
    // reuse.
    await this.roadsReady;
    if (!retry) {
      // A press is the person's, so it replaces whatever the page had armed.
      this.cancelRoamRetry();
      this.roamRetryKey = null;
      this.roamRetries = 0;
    }
    const lat = this.lat();
    const lon = this.lon();
    if (lat === null || lon === null) {
      this.message.set(
        'Type a latitude between -85 and 85 and a longitude between -180 and 180.',
      );
      return;
    }
    const nowMs = Date.now();
    const key = roamCacheKey(lat, lon);
    const cached = this.roamCache;
    const saved = savedRoadFor(this.loadSavedRoads(), key);
    // The plan and the sentence under the button come from ONE decision, so the
    // line cannot promise “no map request” while the branch below spends one.
    const plan = roamPlan(
      {
        cachedAtMs: cached && cached.key === key ? cached.atMs : null,
        savedAtMs: saved?.atMs ?? null,
        force,
      },
      nowMs,
    );
    const why = roamPlanNote(plan, saved?.atMs ?? null);
    // An automatic retry is not a press: say which attempt this is, or the
    // same sentence over the stage reads like the press that just failed.
    this.roamWhy.set(
      retry
        ? `${why} Retrying on its own — retry ${this.roamRetries} of ${FREE_ROAM.autoRetryAttempts}.`
        : why,
    );
    this.roamBusy.set(true);
    this.message.set(null);
    try {
      let outcome: RoamOutcome = 'no-answer';
      let road: RoamRoad | null = null;
      let savedAtMs: number | null = null;
      if (plan === 'memory' && cached) {
        // The same press at the same corner a moment later: the road is the
        // road, and Overpass is a public service that counts requests.
        outcome = 'road';
        road = cached.road;
      } else if (plan === 'stored' && saved) {
        // This corner has been read before and is young enough to still be what
        // the map says, so use it instead of paying 60-140 s for an answer this
        // box already holds. `force` is the page's “Read this street again”.
        outcome = 'stored';
        road = saved.road;
        savedAtMs = saved.atMs;
      } else {
        // Every host at once. They are separate services, so a capacity answer
        // from one says nothing about the next — and asking them in turn made a
        // press wait out each dead mirror's own timeout (bench 2026-11-30:
        // 64 s to a sentence). The results are read in HOST ORDER, so a road the
        // primary found is the one used, and a host that ANSWERS with no road is
        // data rather than a reason to keep asking.
        const asks = await Promise.all(
          OVERPASS_HOSTS.map((host, index) =>
            this.askRoam(
              host,
              lat,
              lon,
              index === 0 ? FREE_ROAM.timeoutMs : FREE_ROAM.mirrorTimeoutMs,
            ).then((result) => ({ host, ...result })),
          ),
        );
        const found = asks.find((entry) => entry.road) ?? null;
        const answeredBy = asks.find((entry) => entry.answered) ?? null;
        const busy = asks.some((entry) => entry.busy);
        let answered = false;
        if (found) {
          road = found.road;
          this.overpassHost = found.host;
        } else if (answeredBy) {
          answered = true;
          this.overpassHost = answeredBy.host;
        }
        if (!road && !answered && busy) {
          // Every host refused to queue. The primary gets ONE more ask after the
          // backoff, because a queue drains in seconds — and the sentence a
          // driver gets says capacity plainly if it is still busy.
          await new Promise((resolve) => setTimeout(resolve, FREE_ROAM.busyRetryMs));
          const retry = await this.askRoam(
            OVERPASS_HOSTS[0],
            lat,
            lon,
            FREE_ROAM.timeoutMs,
          );
          if (retry.road) {
            road = retry.road;
            this.overpassHost = OVERPASS_HOSTS[0];
          } else if (retry.answered) {
            answered = true;
            this.overpassHost = OVERPASS_HOSTS[0];
          }
        }
        outcome = road ? 'road' : answered ? 'no-road' : busy ? 'busy' : 'no-answer';
        if (road) {
          road = await this.extendRoam(road);
          this.roamCache = { key, road, atMs: Date.now() };
          this.rememberRoad(key, road);
        } else {
          // The service is down, but this corner may have been read before: a
          // street it already gave is better than a straight line that knows
          // nothing about the place.
          if (saved) {
            road = saved.road;
            savedAtMs = saved.atMs;
            outcome = 'saved';
          }
        }
      }
      let rows = road ? roadRows(road) : [];
      let straight = !road;
      if (rows.length < 2) {
        if (outcome === 'road' || outcome === 'stored' || outcome === 'saved') {
          outcome = 'no-road';
          savedAtMs = null;
        }
        straight = true;
        rows = straightRows(lat, lon, this.cityPoint()?.bearing ?? 0);
      }
      if (!rows.length) {
        this.message.set('There is nowhere to roam from that point.');
        return;
      }
      if (outcome === 'road' || outcome === 'stored' || outcome === 'saved') {
        // A press that worked resets the count for this corner, so the next
        // outage gets its full budget of attempts.
        this.roamRetryKey = null;
        this.roamRetries = 0;
      }
      const retryInMs =
        outcome === 'no-answer' || outcome === 'busy' ? this.armRoamRetry(key) : null;
      this.roamSegments.set(road?.segments ?? []);
      this.storedDrive.set(outcome === 'stored');
      this.roamStraight.set(straight);
      this.roamNoteSettled = roamNote(outcome, road, { savedAtMs });
      this.roamLabel.set(
        retryInMs ? roamNote(outcome, road, { savedAtMs, retryInMs }) : this.roamNoteSettled,
      );
      // The full sentence is news on arrival; the chip is what stays.
      this.noteOpen.set(true);
      this.armNoteTimer();
      this.streetFurniture = road?.furniture ?? [];
      this.green.set(road?.green ?? []);
      this.shelters.set(busShelters(road?.furniture ?? [], road?.points ?? []));
      this.pois.set(road?.pois ?? []);
      this.intersections.set(road?.intersections ?? []);
      this.exits.set(road?.exits ?? []);
      this.poiLogos.clear();
      // The corner really drove, so it is the one a reload resumes.
      this.rememberCorner(lat, lon);
      this.startDrive(rows);
      if (outcome === 'stored' && saved && savedRoadNeedsRefresh(saved.atMs, Date.now())) {
        // The street is driven NOW, and the map is asked behind it: a corner
        // read days ago is worth driving immediately, and the next press gets
        // what the map says today without anybody waiting for it.
        void this.refreshStoredRoad(key, lat, lon);
      }
      this.refreshStreetDetails();
      void this.loadPoiLogos();
    } catch (error) {
      this.message.set(reasonText(error, 'That roam could not be built.'));
    } finally {
      this.roamBusy.set(false);
      this.roamWhy.set(null);
    }
  }

  /**
   * Ask for further rings from where the drive has reached, so one press is a
   * drive rather than a block. Each ring is another request to a public
   * service, so the aim is `FREE_ROAM.targetM` and the count is capped; a ring
   * that answers nothing new ends it.
   */
  private async extendRoam(start: RoamRoad, host = this.overpassHost): Promise<RoamRoad> {
    let road = start;
    for (
      let ring = 1;
      ring < FREE_ROAM.maxRings && road.distanceM < FREE_ROAM.targetM;
      ring += 1
    ) {
      const end = road.points[road.points.length - 1];
      if (!end) {
        break;
      }
      // Overpass asks that a client not send queries back to back.
      await new Promise((resolve) => setTimeout(resolve, 600));
      try {
        // Bounded like the first ring: this is where a hung press actually sat
        // (bench 2026-11-24: the first fetch had a deadline, the extension did
        // not, and the button never came back — 90 s with no sentence). Every
        // form the host listens to is tried, because a mirror's front end
        // forwards a URL on one day and only a form body on another.
        let answer: Response | null = null;
        for (const request of overpassAttempts(host, end.lat, end.lon)) {
          try {
            const candidate = await deadline(
              this.backend.fetch(request.url, request.init),
              FREE_ROAM.timeoutMs,
            );
            if (candidate.ok) {
              answer = candidate;
              break;
            }
          } catch {
            // The URL form refused; the form body is the other way in.
          }
        }
        if (!answer) {
          break;
        }
        const next = extendRoad(road, await deadline(answer.json(), FREE_ROAM.timeoutMs));
        if (!next) {
          break;
        }
        road = next;
      } catch {
        // The drive already built is the answer; another ring is a bonus.
        break;
      }
    }
    return road;
  }

  /**
   * Ask OpenStreetMap for a stored corner in the BACKGROUND.
   *
   * A stored street is what makes a press instant, but it is also stale map
   * data. Past `FREE_ROAM.refreshAfterMs` the page checks quietly, keeps the
   * drive the person is on (replacing it would put the camera back on the hood
   * and the car back at 0 — the trap `roamRetryWanted` exists for) and saves
   * what the map says now for the next press. One check per corner at a time,
   * and a failure is not reported: the street already on screen is still valid,
   * and a public service having a bad hour must not become a sentence over a
   * working drive.
   */
  private async refreshStoredRoad(
    key: string,
    lat: number,
    lon: number,
    announce = true,
  ): Promise<void> {
    if (this.refreshKeys.has(key)) {
      return;
    }
    this.refreshKeys.add(key);
    try {
      const asks = await Promise.all(
        OVERPASS_HOSTS.map((host, index) =>
          this.askRoam(
            host,
            lat,
            lon,
            index === 0 ? FREE_ROAM.timeoutMs : FREE_ROAM.mirrorTimeoutMs,
          ).then((result) => ({ host, ...result })),
        ),
      );
      const found = asks.find((entry) => entry.road) ?? null;
      if (!found?.road) {
        return;
      }
      // The rings keep asking the host that answered, without touching the one
      // a press may be using: this runs beside a drive.
      const road = await this.extendRoam(found.road, found.host);
      if (roadRows(road).length < 2) {
        return;
      }
      this.rememberRoad(key, road);
      this.roamCache = { key, road, atMs: Date.now() };
      if (
        announce &&
        !this.roamBusy() &&
        roamCacheKey(this.lat() ?? lat, this.lon() ?? lon) === key
      ) {
        this.message.set(
          'OpenStreetMap sent an updated version of this street — press Drive here again to drive it.',
        );
      }
    } finally {
      this.refreshKeys.delete(key);
    }
  }

  /**
   * Ask again BY ITSELF, because a service that is at capacity drains in
   * minutes and nobody is sitting on the button. Bounded by
   * `FREE_ROAM.autoRetryAttempts` and keyed on the corner, so a retry can never
   * drive a street the person has since typed past.
   */
  private armRoamRetry(key: string): number | null {
    if (this.roamRetryKey !== key) {
      this.roamRetryKey = key;
      this.roamRetries = 0;
    }
    if (this.roamRetries >= FREE_ROAM.autoRetryAttempts) {
      return null;
    }
    const delay = FREE_ROAM.autoRetryMs * (this.roamRetries + 1);
    this.cancelRoamRetry();
    this.roamRetryTimer = setTimeout(() => {
      this.roamRetryTimer = null;
      const lat = this.lat();
      const lon = this.lon();
      if (!this.alive || lat === null || lon === null || roamCacheKey(lat, lon) !== key) {
        return;
      }
      // A retry replaces a drive nobody has begun. Once the car has MOVED the
      // drive belongs to the person: restarting it puts the camera back on the
      // hood, the car back at 0, and re-runs the roam under their hands — which
      // is what reset the camera mid-press in `drive-city` (bench 2026-12-01).
      if (!roamRetryWanted(this.travelled(), this.lookActive())) {
        return;
      }
      this.roamRetries += 1;
      void this.roamHere(true);
    }, delay);
    return delay;
  }

  private cancelRoamRetry(): void {
    if (this.roamRetryTimer) {
      clearTimeout(this.roamRetryTimer);
      this.roamRetryTimer = null;
    }
  }

  /** The corner a reload opens on: the last press that really drove. */
  private readLastCorner(): DriveCorner | null {
    try {
      return parseDriveCorner(localStorage.getItem(DRIVE_CORNER_KEY));
    } catch {
      return null;
    }
  }

  /** Keep the corner, so the next load is a resume rather than a preset. */
  private rememberCorner(lat: number, lon: number): void {
    try {
      localStorage.setItem(DRIVE_CORNER_KEY, JSON.stringify({ lat, lon }));
    } catch {
      // A store that refuses is a page that opens on the preset, not a failed drive.
    }
  }

  /** The streets this browser kept; a store that cannot be read holds none. */
  private readLocalRoads(): SavedRoad[] {
    let text: string | null = null;
    try {
      text = localStorage.getItem(ROAM_SAVES_KEY);
    } catch {
      text = null;
    }
    return parseSavedRoads(text);
  }

  /** The streets this page drives from, read once and then kept in memory. */
  private loadSavedRoads(): SavedRoad[] {
    this.savedRoads ??= this.readLocalRoads();
    return this.savedRoads;
  }

  /**
   * Read the streets this BOX keeps, before the first press can need them.
   *
   * localStorage alone was enough for one browser profile, but every Playwright
   * context is fresh, so each run rebuilt the same route and waited out the
   * public service. The box's document is the durable copy; localStorage stays
   * the browser's own store AND the one-time migration source — a browser that
   * has streets where the box holds none adopts its list onto the box once.
   * A shell that cannot answer (`null`) leaves the browser's list alone.
   *
   * The corner the page opens on is asked for too: a host that ships prebuilt
   * streets answers in one small read, so the first press at a named city is a
   * drive rather than a minute on a public service. Everything merges into the
   * one list the page draws and the roam looks up.
   */
  private async loadStoredRoads(): Promise<void> {
    const local = this.readLocalRoads();
    if (!this.shell) {
      this.savedRoads = local;
      this.publishSavedRoads();
      return;
    }
    let stored: string | null = null;
    try {
      const corner = this.readLastCorner() ?? PRESETS[0];
      stored = await this.backend.roadsGet(corner);
    } catch {
      stored = null;
    }
    const rows = parseSavedRoads(stored);
    this.savedRoads = mergeByKey(rows, local, FREE_ROAM.savedMax);
    this.publishSavedRoads();
    if (!rows.length && local.length) {
      // The browser's streets are the only copy on a box that has never been
      // asked: keep them where the next context will find them.
      this.pushStoredRoads();
    }
  }

  /** Keep the streets this box knows on the SHELL, where a new context finds them. */
  private pushStoredRoads(): void {
    if (!this.shell) {
      return;
    }
    void this.backend
      .roadsSet(JSON.stringify(this.savedRoads ?? []))
      .catch(() => false);
  }

  /** Keep the street this press found, so the corner drives during an outage. */
  private rememberRoad(key: string, road: RoamRoad): void {
    this.savedRoads = saveRoadLine(this.loadSavedRoads(), key, road, Date.now());
    this.writeSavedRoads();
    this.publishSavedRoads();
  }

  /** One write for every change to the list, so both stores and the page agree. */
  private writeSavedRoads(): void {
    try {
      localStorage.setItem(ROAM_SAVES_KEY, JSON.stringify(this.savedRoads ?? []));
    } catch {
      // A full store is not a reason to fail the drive: the next outage falls
      // back to a straight line, which is what it did before there was a store.
    }
    this.pushStoredRoads();
  }

  /** Re-read the store's list into the signal the page draws. */
  private publishSavedRoads(): void {
    this.savedRoadList.set(this.loadSavedRoads().slice());
  }

  /**
   * Forget ONE saved street.
   *
   * A saved row is a fallback, not a library: the corner it answers for is the
   * identity a press asks with, so the row goes by KEY — and a street that has
   * since been rebuilt is worse than no street at all, which is why the person
   * gets to drop one without clearing the rest.
   */
  forgetRoad(key: string): void {
    this.savedRoads = forgetSavedRoad(this.loadSavedRoads(), key);
    this.writeSavedRoads();
    this.publishSavedRoads();
  }

  /** Forget every saved street; those corners fall back to a straight line. */
  forgetAllRoads(): void {
    this.savedRoads = [];
    this.writeSavedRoads();
    this.publishSavedRoads();
  }

  /**
   * Ask OpenStreetMap for this corner again, ignoring the street this box
   * stored.
   *
   * A stored street is stale map data by definition — a junction can be
   * rebuilt — and waiting for the TTL to lapse is not how a person answers
   * that. This is the press that goes back to the map.
   */
  readRoadAgain(): void {
    void this.roamHere(false, true);
  }

  /** The streets a saved row drives, as one label. */
  savedName(row: SavedRoad): string {
    return savedRoadNames(row);
  }

  /** The corner a saved row answers for, in degrees. */
  savedCorner(row: SavedRoad): string {
    return cornerText(row.key);
  }

  /** The day the street was read from OpenStreetMap. */
  savedWhen(row: SavedRoad): string {
    return new Date(row.atMs).toISOString().slice(0, 10);
  }

  /**
   * One host's answer: the road it found, whether it answered at all, and
   * whether it refused for CAPACITY (which the next host may not).
   */
  private async askRoam(
    host: string,
    lat: number,
    lon: number,
    timeoutMs: number,
  ): Promise<{ road: RoamRoad | null; answered: boolean; busy: boolean }> {
    let busy = false;
    // A ring that accepts the connection and never answers used to hold the
    // button down until it did (bench 2026-11-24: 120 s and no sentence).
    // Bounded, so the press always ends in one — per ATTEMPT, because the same
    // host may be asked twice (`overpassAttempts`: URL, then form body).
    for (const request of overpassAttempts(host, lat, lon)) {
      try {
        const response = await deadline(
          this.backend.fetch(request.url, request.init),
          timeoutMs,
        );
        if (!response.ok) {
          busy = busy || overpassBusy(response.status);
          continue;
        }
        const payload = await deadline(response.json(), timeoutMs);
        return { road: parseOverpassRoad(payload, lat, lon), answered: true, busy: false };
      } catch {
        // The URL form refused; the form body is the other way in.
      }
    }
    return { road: null, answered: false, busy };
  }

  /**
   * The city view is the BASEMAP's own OpenStreetMap buildings and terrain,
   * around the sequence's real geometry. It is created lazily on the first
   * switch, because a map that is never asked for should not fetch a style.
   *
   * `interactive: false` on purpose: the page owns the D-pad, and a map that
   * eats a drag on a TV or a phone is a trap.
   */
  private readonly meshOptimizer = new DriveMeshOptimizer();

  private ensureCity(): void {
    if (this.cityMap || this.cityError()) {
      return;
    }
    const host = this.cityMapHost?.nativeElement;
    if (!host) {
      return;
    }
    try {
      configureCityWorker();
      const point = this.cityPoint();
      // The street's zoom is its HEIGHT, so it is derived from this stage: the
      // same eye on a phone and on a TV (see `eyeZoom`).
      const camera = cityCameraView('hood', this.viewAltitude(), host.clientHeight);
      const lat = point?.lat ?? this.lat() ?? PRESETS[0].lat;
      const lon = point?.lon ?? this.lon() ?? PRESETS[0].lon;
      const map = new maplibregl.Map({
        container: host,
        style: BASEMAP_STYLE,
        // At street zoom the drive draws its own signs, places and vehicles.
        // Keep the map's general-purpose labels for the overview only.
        transformStyle: (_previous, style) => ({
          ...style,
          // The worker parses overscaled street tiles at a lower zoom than
          // the camera. Isolate overview labels so hidden glyph atlases and
          // line placements aren't built for every block at hood height.
          sources: style.sources['openmaptiles']
            ? { ...style.sources, 'drive-overview': { ...style.sources['openmaptiles'] } }
            : style.sources,
          layers: style.layers.filter(layer => {
            if (layer.type === 'symbol') return /^(place_|road_label|water_name)/.test(layer.id);
            return !/(_casing|_hatching|_outline)$|^boundary_/.test(layer.id);
          }).map(layer => layer.type === 'symbol'
            ? { ...layer, maxzoom: Math.min(layer.maxzoom ?? 24, 19),
                source: layer.source === 'openmaptiles' ? 'drive-overview' : layer.source }
            : layer),
        }),
        center: [lon, lat],
        zoom: camera.zoom,
        pitch: camera.pitch,
        bearing: point?.bearing ?? 0,
        cancelPendingTileRequestsWhileZooming: false,
        // At maxZoom 22 the default splits z14 vectors into z18 subtiles.
        // Stop at z16 to retain block-level culling with fewer tile swaps.
        zoomLevelsToOverscale: 6,
        // Bound off-screen tiles per source. Visible skyline coverage is
        // independent of the eviction budget for blocks behind the car.
        maxTileCacheZoomLevels: 6,
        // Large displays otherwise retain hundreds of off-screen tiles per source.
        maxTileCacheSize: 54,
        pixelRatio: Math.min(window.devicePixelRatio, 1.5),
        // A free look tips further than either driving view needs to.
        maxPitch: Math.max(CITY.maxPitch, CITY_HOOD.pitch, LOOK.maxPitch),
        interactive: false,
        attributionControl: { compact: true },
      });
      this.cityMap = map;
      let shadersPrepared = false;
      map.on('sourcedata', (event) => {
        if (!shadersPrepared && event.sourceId === 'openmaptiles' && event.tile &&
            Math.abs(this.speed()) < 1) {
          shadersPrepared = this.prepareStreetShaders(map, event.tile);
        }
        // Static building shells benefit from vertex reuse. The shadow overlays
        // consist of separate quads and are replaced several times per lap.
        if (event.tile && event.tile.tileID.canonical.z >= 14 &&
            (event.sourceId === SKYLINE_SOURCE || event.sourceId === CIVIC_SOURCE ||
             event.sourceId === OVERTURE_SOURCE_ID)) {
          this.meshOptimizer.buildings(event.tile);
        }
        if (event.sourceDataType === 'idle' || !this.collisionSources.has(event.sourceId)) return;
        if (event.sourceId === SKYLINE_SOURCE || event.sourceId === OVERTURE_SOURCE_ID) {
          this.newBuildingTiles = true;
        }
        if (event.sourceId === SKYLINE_SOURCE) {
          const tile = event.tile?.tileID.canonical;
          if (tile) this.skylineFootprints.delete(`${tile.z}/${tile.x}/${tile.y}`);
          else this.skylineFootprints.clear();
        }
        this.wallFootprints.delete(event.sourceId);
        this.wallsDirty = true;
      });
      // The corridor's corner arcs are drawn as segments: a closer camera gets
      // more of them, so the edge does not turn into a polygon when zoomed in.
      map.on('zoomend', () => {
        if (this.alive && this.cityMap === map) {
          this.refreshMapBoundary();
        }
      });
      // Install the final layers before the first tile layout. Waiting for
      // map load forces a second parse and can discard the first skyline.
      map.once('style.load', () => {
        if (!this.alive || this.cityMap !== map) {
          return;
        }
        this.prepareSkyline(map);
        this.addCityTerrain(map);
        this.addStreetDetails(map);
        if (this.overtureText()) {
          this.applyOverture(this.overtureText());
        }
        this.applyImagery(map);
        this.noteCollisionLayers(map);
        this.cityReady.set(true);
        this.cityError.set(null);
        this.refreshCityRoute();
        this.refreshStreetDetails();
        void this.loadPoiLogos();
        this.paintCity(true);
      });
      map.on('error', (event) => {
        // Only a style that never loaded is this page's problem; a missing tile
        // after that is a gap in the basemap, not a broken drive.
        if (!this.alive || this.cityReady()) {
          return;
        }
        const reason = (event.error as Error | undefined)?.message;
        this.cityError.set(
          reason
            ? `The city map could not load: ${reason}`
            : 'The terrain map could not load its style. The basemap needs this box to reach tiles.openfreemap.org.',
        );
      });
      // A map that never loads must say so instead of showing an empty sky.
      this.cityLoadTimer = setTimeout(() => {
        if (
          this.alive &&
          this.cityMap === map &&
          !this.cityReady() &&
          !this.cityError()
        ) {
          this.cityError.set(
            'The terrain map has not loaded its style yet. It needs this box to reach tiles.openfreemap.org and the AWS terrain tiles.',
          );
        }
      }, CITY_LOAD_NOTICE_MS);
    } catch (error) {
      this.cityError.set(reasonText(error, 'This engine cannot draw the city map here.'));
    }
  }

  // --- Overture buildings: the same city from a newer data set ---------------

  /**
   * The panel, over the street, while it is being driven.
   *
   * A drive is immersive: the setup panel is hidden, so the one control that
   * changes which data set draws the buildings had no way in without leaving
   * the drive. The panel is ONE template (see the markup), so opening it here
   * and reading it in Setup are the same fields and the same note.
   */
  toggleOverturePanel(): void {
    this.overtureOpen.update((open) => !open);
  }

  closeOverturePanel(): void {
    this.overtureOpen.set(false);
  }

  onOvertureInput(event: Event): void {
    this.overtureText.set((event.target as HTMLInputElement).value);
  }

  applyOvertureInput(): void {
    this.applyOverture(this.overtureText());
  }

  clearOverture(): void {
    const map = this.cityMap;
    if (map) {
      this.removeOverture(map);
    }
    this.overtureUrl.set('');
    if (this.overtureKey) {
      this.overtureStreets = forgetOvertureStreet(
        this.overtureStreets,
        this.overtureKey,
      );
      writeOvertureStreets(this.overtureStreets);
    }
    this.overtureNote.set(
      "Overture buildings are off for this street — the basemap's own extrusions are back.",
    );
  }

  /**
   * Point the panel and the map at the buildings THIS street was drawn from.
   *
   * Called every time a street loads, before the map is asked for. Three things
   * happen: the street gets its key, the panel is filled with what the browser
   * remembers for it, and the map is switched silently if it is already up (a
   * second street in the same session keeps its own extract, and a street with
   * none gets the basemap back). A map that is still loading applies
   * `overtureText` from its own load handler, which is the one place a fresh
   * source may be added.
   *
   * One migration rides this: the single address an older build remembered for
   * the whole browser is handed to the FIRST street opened after the upgrade and
   * the old key is dropped, so an installed box loses nothing.
   */
  private adoptStreetOverture(rows: StreetImage[]): void {
    const key = streetKey(rows);
    this.overtureKey = key;
    let url = key ? overtureUrlFor(this.overtureStreets, key) : '';
    if (!url) {
      const legacy = legacyOvertureUrl(readLegacyOverture());
      if (legacy) {
        url = legacy;
        if (key) {
          this.overtureStreets = rememberOvertureStreet(
            this.overtureStreets,
            key,
            legacy,
            Date.now(),
          );
          writeOvertureStreets(this.overtureStreets);
        }
        clearLegacyOverture();
      }
    }
    this.overtureText.set(url);
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    if (url) {
      if (this.overtureUrl() !== url) {
        this.applyOverture(url, { quiet: true });
      }
    } else if (this.overtureUrl()) {
      this.removeOverture(map);
      this.overtureUrl.set('');
      this.overtureNote.set(null);
    }
  }

  /**
   * Draw a PMTiles extract's buildings instead of the basemap's, for this street.
   *
   * Two things happen together, and both are load-bearing. The basemap's walls
   * are HIDDEN (opacity 0) rather than removed, because removing a layer the
   * style owns and putting it back would have to guess its position in a
   * 111-layer stack; and a roof cap is added for each data set, because
   * MapLibre paints an extrusion's top face the same colour as its walls.
   */
  private applyOverture(text: string, options: { quiet?: boolean } = {}): void {
    const map = this.cityMap;
    if (!map) {
      return;
    }
    const url = pmtilesUrl(text);
    if (!url) {
      this.overtureNote.set('That is not an http(s) address for a .pmtiles file.');
      return;
    }
    try {
      ensurePmtilesProtocol();
      if (!map.getSource(OVERTURE_SOURCE_ID)) {
        map.addSource(OVERTURE_SOURCE_ID, { type: 'vector', url });
      }
      for (const layer of overtureLayers(OVERTURE_SOURCE_ID)) {
        if (!map.getLayer(layer.id)) {
          map.addLayer(layer, this.afterLayer(map, BASEMAP_BUILDING_LAYER));
        }
      }
      this.addOvertureRoof(map);
      this.setBasemapBuildings(map, false);
      // The whole city switches data set, so the hour is painted onto the new
      // walls now rather than at the next weather read.
      this.applyTimeOfDay(map);
      this.overtureUrl.set(text);
      this.overtureText.set(text);
      this.overtureStreets = rememberOvertureStreet(
        this.overtureStreets,
        this.overtureKey,
        text,
        Date.now(),
      );
      writeOvertureStreets(this.overtureStreets);
      // The note is the answer to a PRESS. A street that loads with an address
      // already remembered draws it silently — nobody pressed anything.
      this.overtureNote.set(
        options.quiet
          ? null
          : `Overture buildings: ${url.replace('pmtiles://', '')} — the basemap's own extrusions are hidden, so no building is drawn twice.`,
      );
    } catch (error) {
      this.overtureNote.set(
        reasonText(error, 'This engine could not draw the Overture buildings.'),
      );
    }
  }

  // --- Imagery: a photograph of the ground, in daylight ----------------------

  toggleImagery(): void {
    const on = !this.imageryOn();
    this.imageryOn.set(on);
    try {
      localStorage.setItem(IMAGERY_KEY, on ? '1' : '0');
    } catch {
      // The choice is for this session; the picture still follows it.
    }
    const map = this.cityMap;
    if (map) {
      this.applyImagery(map);
    }
  }

  /** What the chip does, or why it is doing nothing at this hour. */
  imageryTitle(): string {
    return imageryHint(this.timeOfDay(), this.imageryOn());
  }

  /**
   * The roof's health as a bar's width. The room sends hp out of 100 (`HIT_DAMAGE`
   * 34, so three paints wreck a car), and a bar reads that pace at a glance
   * where a number asks for arithmetic in the middle of a chase.
   */
  /** A flier's height in whole metres, for the scoreboard row. */
  flightHeight(player: MultiplayerPlayer): string {
    return `${Math.round(player.altitude)} m up`;
  }

  healthPercent(player: MultiplayerPlayer): number {
    const health = Number.isFinite(player.health) ? player.health : 0;
    return Math.max(0, Math.min(100, health));
  }

  /** The boss bar's emblem, from the monster's wire id. */
  bossEmblem(id: string): string {
    const kind = bossKindOf(id);
    return kind ? bossMark(kind) : '💥';
  }

  /**
   * The aerial photograph under the city, when the hour and the switch agree.
   *
   * The source and layer are added ONCE and then only shown or hidden: a raster
   * source that is removed and re-added re-fetches every tile it had, and a
   * night drive would pay for the day's picture twice. `satelliteInsertBefore`
   * puts it over the basemap's ground fills and under the roads, buildings and
   * labels, which is the only order where it is visible at all.
   */
  private applyImagery(map: maplibregl.Map): void {
    try {
      if (!map.getSource(SATELLITE_SOURCE_ID)) {
        map.addSource(SATELLITE_SOURCE_ID, satelliteSource());
      }
      if (!map.getLayer(SATELLITE_LAYER_ID)) {
        map.addLayer(satelliteLayer(), satelliteInsertBefore(map.getStyle().layers));
      }
      map.setLayoutProperty(
        SATELLITE_LAYER_ID,
        'visibility',
        imageryVisible(this.timeOfDay(), this.imageryOn()) ? 'visible' : 'none',
      );
    } catch (error) {
      this.cityError.set(reasonText(error, 'This engine cannot draw the imagery layer.'));
    }
  }

  private removeOverture(map: maplibregl.Map): void {
    if (map.getLayer(OVERTURE_ROOF_LAYER)) {
      map.removeLayer(OVERTURE_ROOF_LAYER);
    }
    for (const layer of overtureLayers(OVERTURE_SOURCE_ID)) {
      if (map.getLayer(layer.id)) {
        map.removeLayer(layer.id);
      }
    }
    if (map.getSource(OVERTURE_SOURCE_ID)) {
      map.removeSource(OVERTURE_SOURCE_ID);
    }
    this.setBasemapBuildings(map, true);
    this.applyTimeOfDay(map);
  }

  /** Hide or show the basemap's own walls and their cap, without unmaking them. */
  private setBasemapBuildings(map: maplibregl.Map, on: boolean): void {
    for (const id of [BASEMAP_BUILDING_LAYER, FACADE_VARIETY_LAYER_ID, ...EXTRA_FACADES.map(t => 'drive-facade-' + t)]) {
      if (map.getLayer(id)) map.setPaintProperty(id, 'fill-extrusion-opacity', on ? 1 : 0);
    }
    if (map.getLayer(BASEMAP_ROOF_LAYER)) {
      map.setPaintProperty(BASEMAP_ROOF_LAYER, 'fill-extrusion-opacity', on ? 1 : 0);
    }
    this.noteCollisionLayers(map);
  }

  /** What the car is stopped by, and which of them the HUD should name. */
  private noteCollisionLayers(map: maplibregl.Map): void {
    this.collisionLayers = this.extrusionLayers(map);
    this.lightingAnchor = undefined;
    this.wallFootprints.clear();
    this.collisionSources.clear();
    for (const id of this.collisionLayers) {
      const layer = map.getLayer(id) as {source?: string} | undefined;
      if (layer?.source) this.collisionSources.add(layer.source);
    }
    this.wallCache = null;
    this.wallsDirty = true;
    // The HUD names every wall AND its roof cap; collision stops on the walls
    // only, because a cap repeats the wall's own footprint.
    const all = map.getStyle().layers?.filter((layer) => layer.type === 'fill-extrusion') ?? [];
    this.extrusionIds.set(all.map((layer) => layer.id).join(','));
    this.noteAppearance(map);
  }

  private noteAppearance(map: maplibregl.Map): void {
    try {
      const pattern = map.getPaintProperty(BASEMAP_BUILDING_LAYER, 'fill-extrusion-pattern');
      this.patternId.set(typeof pattern === 'string' ? pattern : '');
    } catch {
      this.patternId.set('');
    }
    try {
      const visibility = map.getLayer(SATELLITE_LAYER_ID)
        ? map.getLayoutProperty(SATELLITE_LAYER_ID, 'visibility')
        : null;
      this.imageryState.set(typeof visibility === 'string' ? visibility : '');
    } catch {
      this.imageryState.set('');
    }
    this.noteGroundLayers(map);
    this.noteCivicLayers(map);
  }

  /**
   * Which ground surfaces the map is really drawing a pattern on.
   *
   * A fill/line pattern is a data-CONSTANT property, so the read-back IS the
   * property: `getPaintProperty` answers the image id the layer holds, and a
   * label counts only when it is an image this page added. A style that never
   * had the layer (no `landcover_sand`) is absent rather than failed, which is
   * why this is a list and not a verdict.
   */
  private noteGroundLayers(map: maplibregl.Map): void {
    const painted = new Set<string>();
    const holds = (
      label: string,
      layer: string,
      property: 'fill-pattern' | 'line-pattern',
      image: string | readonly string[],
    ): void => {
      if (!map.getLayer(layer)) {
        return;
      }
      try {
        const value = map.getPaintProperty(layer, property);
        // Water cycles eight phases, so any of them is the water it painted.
        const wanted = typeof image === 'string' ? [image] : image;
        if (typeof value === 'string' && wanted.includes(value)) {
          painted.add(label);
        }
      } catch {
        // A layer this MapLibre will not answer reads as not painted.
      }
    };
    holds('grass', 'landcover_grass', 'fill-pattern', GROUND_TEXTURE.grass);
    holds('park', 'park', 'fill-pattern', GROUND_TEXTURE.grass);
    holds('sand', 'landcover_sand', 'fill-pattern', GROUND_TEXTURE.sand);
    holds('scrub', 'drive-scrub', 'fill-pattern', GROUND_TEXTURE.scrub);
    holds('blades', 'drive-green-grass', 'fill-pattern', GROUND_TEXTURE.tufts);
    holds('water', 'water', 'fill-pattern', GROUND_TEXTURE.water);
    holds('river', 'waterway_river', 'line-pattern', GROUND_TEXTURE.water);
    this.groundIds.set(Array.from(painted).join(','));
  }

  /**
   * Which civic walls the map is really painting, kind by kind.
   *
   * A pattern is a data-constant property, so the read-back IS the image the
   * layer holds; a layer that fell back to a flat colour is not counted. The
   * tally comes from the same collection the source was handed, so the HUD
   * cannot claim a hospital the map never drew.
   */
  private noteCivicLayers(map: maplibregl.Map): void {
    const drawn: (typeof CIVIC_KINDS)[number][] = [];
    for (const kind of CIVIC_KINDS) {
      const id = civicLayerId(kind);
      if (!map.getLayer(id)) {
        continue;
      }
      try {
        if (map.getPaintProperty(id, 'fill-extrusion-pattern') === civicImageId(kind)) {
          drawn.push(kind);
        }
      } catch {
        // A layer this MapLibre will not answer reads as not painted.
      }
    }
    const data = this.civicData ?? civicBuildingCollection(this.pois());
    this.civicKinds.set(civicKindTally(data, drawn));
  }

  /** MapLibre defers symbol programs until an icon passes collision placement.
   * Compile the flat-street variant during loading using the real tile layout.
   * Older renderers can still compile it normally on the first visible sign. */
  private prepareStreetShaders(map: maplibregl.Map, tile: maplibregl.Tile): boolean {
    const layer = map.getLayer(STREET_SIGN_LAYER);
    const projection = map.style.projection;
    const cache = map.painter?.programCache;
    if (!layer || !projection || !cache?.getProgram) return false;
    type Variant = Parameters<typeof cache.getProgram>[0];
    type Configs = {get(id: string): Variant['programConfiguration']};
    try {
      const bucket = tile.getBucket(layer) as unknown as {icon?: {programConfigurations?: Configs}} | undefined;
      const configs = bucket?.icon?.programConfigurations;
      const icon = configs?.get(STREET_SIGN_LAYER);
      if (!configs || !icon) return false;
      const options = {
        defines: [],
        projectionShaderVariant: {name: projection.shaderVariantName, define: projection.shaderDefine,
          prelude: projection.shaderPreludeCode},
        useTerrain: false, showOverdrawInspector: false,
      };
      cache.getProgram({...options, name: 'symbolIcon', programConfiguration: icon});
      // Halos and paint splashes share the same data-driven circle shader.
      // Use the renderer's own configuration builder, without drawing a
      // dummy feature or altering the source's collision geometry.
      const halo = map.getLayer(POI_HALO_LAYER);
      if (halo) {
        const ConfigSet = configs.constructor as new (layers: typeof halo[], zoom: number) => Configs;
        const circle = new ConfigSet([halo], Math.floor(map.getZoom())).get(POI_HALO_LAYER);
        if (circle) cache.getProgram({...options, name: 'circle', programConfiguration: circle});
      }
    } catch {
      // Program cache internals can change. Let normal drawing compile on demand.
    }
    return true;
  }

  /** The id of the layer right above `id`, or nothing when it is on top. */
  private afterLayer(map: maplibregl.Map, id: string): string | undefined {
    const layers = map.getStyle().layers ?? [];
    const index = layers.findIndex((layer) => layer.id === id);
    return index >= 0 ? layers[index + 1]?.id : undefined;
  }

  /**
   * Keep a native-resolution building tile through the whole camera climb.
   * A street tile otherwise gets reparsed at each overscaled zoom alongside
   * road labels and sprites. The building pass uses the same cached URLs,
   * with no label or glyph dependencies and a slower LOD drop at the horizon.
   */
  private prepareSkyline(map: maplibregl.Map): void {
    const style = map.getStyle();
    const wall = style.layers.find(layer => layer.id === BASEMAP_BUILDING_LAYER);
    if (wall?.type !== 'fill-extrusion' || !wall['source-layer']) return;
    const original = style.sources[wall.source];
    if (original?.type !== 'vector') return;
    const before = this.afterLayer(map, wall.id);
    map.addSource(SKYLINE_SOURCE, { ...original });
    const skyline = map.getSource<maplibregl.VectorTileSource>(SKYLINE_SOURCE);
    if (!skyline) return;
    skyline.reparseOverscaled = false;
    map.setSourceTileLodParams(5.5, 2.5, SKYLINE_SOURCE);
    // Reserve the more detailed horizon for buildings. Base street labels
    // and minor paths are unreadable at the far end of a pitched street.
    map.setSourceTileLodParams(9, 1.7, wall.source);
    const streets = map.getSource<maplibregl.VectorTileSource>(wall.source);
    if (streets) streets.reparseOverscaled = false;
    // A failed vector tile can stay in the errored state until it leaves
    // the viewport. Retry only that tile, even when parked at the spawn.
    const retries = new Map<string, number>();
    const tileKey = (tile?: maplibregl.Tile) => tile?.tileID.canonical.key ?? 'metadata';
    skyline.on('data', event => {
      if (event.tile || event.sourceDataType === 'metadata') retries.delete(tileKey(event.tile));
    });
    skyline.on('error', event => {
      const {tile} = event as {tile?: maplibregl.Tile};
      const key = tileKey(tile);
      const count = retries.get(key) ?? 0;
      if (count >= 2 || (!tile && !original.url)) return;
      retries.set(key, count + 1);
      setTimeout(() => {
        if (this.cityMap !== map || map.getSource(SKYLINE_SOURCE) !== skyline ||
            retries.get(key) !== count + 1) return;
        if (tile) map.refreshTiles(SKYLINE_SOURCE, [tile.tileID.canonical]);
        else if (original.url) skyline.setUrl(original.url);
      }, count ? 1800 : 450);
    });
    map.removeLayer(wall.id);
    map.addLayer({
      ...wall, source: SKYLINE_SOURCE,
      minzoom: Math.min(wall.minzoom ?? 13, 13),
    }, before);
  }

  /** Every solid extrusion on the map, including the basemap's walls. */
  private extrusionLayers(map: maplibregl.Map): string[] {
    return (
      map
        .getStyle()
        .layers?.filter((layer) => layer.type === 'fill-extrusion' && !layer.id.includes('roof'))
        .map((layer) => layer.id) ?? []
    );
  }

  /**
   * A roof cap for the basemap's walls.
   *
   * The source, `source-layer`, filter and minzoom are read from the walls' own
   * layer rather than assumed: a cap drawn over footprints the walls filtered
   * out would be a roof on an empty lot.
   */
  private addBasemapRoof(map: maplibregl.Map): void {
    if (map.getLayer(BASEMAP_ROOF_LAYER)) {
      return;
    }
    const wall = (map.getStyle().layers ?? []).find(
      (layer) => layer.id === BASEMAP_BUILDING_LAYER,
    ) as unknown as
      | {
          source?: string;
          'source-layer'?: string;
          minzoom?: number;
          filter?: Parameters<typeof buildingRoofLayer>[0]['filter'];
        }
      | undefined;
    if (!wall?.source) {
      return;
    }
    map.addLayer(
      buildingRoofLayer({
        id: BASEMAP_ROOF_LAYER,
        source: wall.source,
        sourceLayer: wall['source-layer'],
        height: buildingHeightExpression(),
        minzoom: wall.minzoom,
        filter: wall.filter,
        night: this.timeOfDay() === 'night',
        damp: this.roadState().damp,
      }),
      this.afterLayer(map, BASEMAP_BUILDING_LAYER),
    );
  }

  /**
   * Paint the buildings a driver can read from the road.
   *
   * One `fill-extrusion` layer per KIND, because a pattern cannot be
   * data-driven — MapLibre takes one image per layer — so the layer's filter is
   * what picks its footprints. Every layer shares one GeoJSON source, so a
   * re-read of the street costs one `setData`.
   */
  private addCivicLayers(map: maplibregl.Map): void {
    const data = this.civicData ?? civicBuildingCollection(this.pois());
    this.civicData = data;
    this.civicKey = JSON.stringify(data);
    if (!map.getSource(CIVIC_SOURCE)) {
      this.addRoadMesh(map, CIVIC_SOURCE, data);
    }
    // Above the walls and their roof caps, under the labels.
    const before =
      this.afterLayer(map, BASEMAP_ROOF_LAYER) ??
      map.getStyle().layers?.find((layer) => layer.type === 'symbol')?.id;
    for (const kind of CIVIC_KINDS) {
      const id = civicLayerId(kind);
      if (map.getLayer(id)) {
        continue;
      }
      map.addLayer(
        {
          id,
          type: 'fill-extrusion',
          source: CIVIC_SOURCE,
          minzoom: 14,
          filter: ['==', ['get', 'kind'], kind],
          paint: {
            'fill-extrusion-base': ['get', 'minHeight'],
            'fill-extrusion-height': ['+', ['get', 'height'], CIVIC_TOP_M],
            'fill-extrusion-pattern': civicImageId(kind),
            'fill-extrusion-opacity': 0.98,
            'fill-extrusion-vertical-gradient': false,
          },
        },
        before,
      );
    }
    // The patterned top needs a roof of its own, or every hospital wears its
    // own sign on the ceiling.
    if (!map.getLayer(CIVIC_ROOF_LAYER)) {
      map.addLayer(
        buildingRoofLayer({
          id: CIVIC_ROOF_LAYER,
          source: CIVIC_SOURCE,
          height: ['+', ['get', 'height'], CIVIC_TOP_M],
          night: this.timeOfDay() === 'night',
          damp: this.roadState().damp,
        }),
        before,
      );
    }
  }

  /** The same cap over Overture's walls, whose height field has its own name. */
  private addOvertureRoof(map: maplibregl.Map): void {
    if (map.getLayer(OVERTURE_ROOF_LAYER) || !map.getLayer(OVERTURE_BUILDING_LAYER)) {
      return;
    }
    map.addLayer(
      buildingRoofLayer({
        id: OVERTURE_ROOF_LAYER,
        source: OVERTURE_SOURCE_ID,
        sourceLayer: 'building',
        height: BUILDING_HEIGHT,
        minzoom: 13,
        night: this.timeOfDay() === 'night',
        damp: this.roadState().damp,
      }),
      this.afterLayer(map, OVERTURE_BUILDING_LAYER),
    );
  }

  /** Terrain and its shading, from the world page's own source and layer. */
  private addCityTerrain(map: maplibregl.Map): void {
    if (!map.getSource(TERRAIN_SOURCE_ID)) {
      map.addSource(TERRAIN_SOURCE_ID, terrainSource());
    }
    if (!map.getLayer(HILLSHADE_LAYER_ID)) {
      // Under the labels: shading over text is what makes a 3D map unreadable.
      const firstLabel = map.getStyle().layers?.find((layer) => layer.type === 'symbol')?.id;
      map.addLayer({...hillshadeLayer(), maxzoom: 19}, firstLabel);
    }
    this.terrainTiles = [];
    map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration: 1.2 });
    // The mesh is the page's most expensive pass, and on a flat street it
    // displaces nothing: measure the route once the DEM tiles are in and drop
    // it where there is no relief (see `settleTerrain`). The source's own
    // "loaded" flag waits for its last horizon tile — MEASURED (2026-12-19,
    // 0.2.1036): the park's elevations answered at 44 s while
    // `isSourceLoaded` stayed false until 120 s, and with the check waiting on
    // that flag the mesh stood the camera under a 6 m park for that minute. So
    // each DEM tile that arrives is remembered by its box, and the relief is
    // judged over the covered stretch as soon as enough of the street is in.
    map.on('data', (event) => {
      if (event.dataType !== 'source' || event.sourceId !== TERRAIN_SOURCE_ID || !event.tile) {
        return;
      }
      const box = terrainTileBox(event.coord);
      if (!box) {
        return;
      }
      this.terrainTiles.push(box);
      if (this.terrainTiles.length > 96) {
        this.terrainTiles.shift();
      }
    });
    map.on('sourcedata', (event) => {
      if (event.sourceId === TERRAIN_SOURCE_ID && event.isSourceLoaded) {
        this.settleTerrain(map);
      }
    });
    this.watchTerrain(map);
    // The sky and the light belong to the chosen hour (see applyTimeOfDay),
    // which runs from addStreetDetails once the style's own layers exist.
  }

  /**
   * Drop the terrain mesh on a route with no relief to show.
   *
   * Terrain is the drive's most expensive pass: MEASURED (2026-12-13, headed
   * Chromium on a Radeon 760M at 1280x800) the page held ~48 fps with 23% of
   * frames over 33 ms, and a solid 60 with the mesh off, while hillshade,
   * buildings and the ground patterns were each within noise. MapLibre 6 has no
   * quality knob for it — a coarser DEM zoom measured no better — so the honest
   * saving is to draw it only where it displaces something. A flat street pays
   * the same price as a San Francisco hill and shows centimetres for it.
   */
  private settleTerrain(map: maplibregl.Map): void {
    if (this.terrainChecked || this.cityMap !== map) {
      return;
    }
    const points = this.sequence();
    if (points.length < 2) {
      return;
    }
    // A DEM tile that has not arrived answers 0, not null: sampling before the
    // tiles are in would read a hill as a flat street and drop its mesh. So a
    // point only counts when the whole source reports loaded, or a tile whose
    // box holds the point has arrived (see the tile list in `addCityTerrain`).
    const wholeSource = map.isSourceLoaded(TERRAIN_SOURCE_ID);
    // `queryTerrainElevation` answers only where DEM tiles are loaded, and the
    // loaded ring is about the camera. Judge the part of the street the camera
    // can see: a 1.4 km downtown street is flat for its whole length even when
    // the tile it sits in reaches a mountain, and making every long route keep
    // the mesh costs exactly the frames this check exists to save.
    // Walk the street by distance rather than over its vertices: a road read
    // from imagery has a point every few metres, but a straight seeded roam can
    // be three vertices a kilometre apart — sampling vertices alone found one
    // point in view, gave up, and left a flat street wearing the terrain mesh.
    const visibleM = 800;
    const sampleEveryM = 40;
    const samples: Array<{ metres: number; at: number }> = [];
    let travelled = 0;
    for (let index = 1; index < points.length && travelled <= visibleM; index += 1) {
      const from = points[index - 1];
      const to = points[index];
      const span = haversineMetres(from.lat, from.lon, to.lat, to.lon);
      if (!(span > 0.5)) {
        continue;
      }
      for (let along = 0; along < span && travelled + along <= visibleM; along += sampleEveryM) {
        const at = along / span;
        const lon = from.lon + (to.lon - from.lon) * at;
        const lat = from.lat + (to.lat - from.lat) * at;
        if (!wholeSource && !this.terrainTileHolds(lon, lat)) {
          continue;
        }
        const value = map.queryTerrainElevation([lon, lat]);
        if (typeof value === 'number' && Number.isFinite(value)) {
          samples.push({ metres: value, at: travelled + along });
        }
      }
      travelled += span;
    }
    if (samples.length < 2) {
      return;
    }
    const first = Math.min(...samples.map((sample) => sample.at));
    const last = Math.max(...samples.map((sample) => sample.at));
    const covered = Math.min(visibleM, travelled);
    // A few metres of arrived ground say nothing about a hill ahead: judge at
    // least 400 m of the street, or most of a shorter route.
    if (last - first < Math.min(400, covered * 0.75)) {
      return;
    }
    this.terrainChecked = true;
    const relief =
      Math.max(...samples.map((sample) => sample.metres)) -
      Math.min(...samples.map((sample) => sample.metres));
    if (relief < FLAT_TERRAIN_M) {
      map.setTerrain(null);
      this.terrainDropped = true;
    }
  }

  /** Whether an arrived DEM tile covers the point (see `terrainTiles`). */
  private terrainTileHolds(lon: number, lat: number): boolean {
    return this.terrainTiles.some(
      (box) => lon >= box.west && lon <= box.east && lat >= box.south && lat <= box.north,
    );
  }

  /**
   * Poll `settleTerrain` until the route's relief is known.
   *
   * The poll does not wait on the DEM source's own `loaded` flag: that flag
   * waits for the last horizon tile (see `addCityTerrain`), so on a slow box it
   * can trail the street's tiles by more than a minute. It is cheap while no
   * tile has arrived (the route walk alone) and stops as soon as the route is
   * judged or the map goes away.
   */
  private watchTerrain(map: maplibregl.Map): void {
    if (this.terrainTimer !== null) {
      return;
    }
    this.terrainTimer = setInterval(() => {
      if (this.cityMap !== map || this.terrainChecked) {
        clearInterval(this.terrainTimer as ReturnType<typeof setInterval>);
        this.terrainTimer = null;
        return;
      }
      this.settleTerrain(map);
    }, 400);
  }

  /**
   * Re-measure the relief when the street changes.
   *
   * A roam can leave a flat grid for a hill, so a mesh dropped for the old
   * route is put back before the new one is measured. The route's own ends are
   * the key (the same one the traffic read uses), so a repaint of the same
   * street does not toggle the mesh.
   */
  private retuneTerrain(map: maplibregl.Map): void {
    const points = this.sequence();
    const key =
      points.length < 2
        ? ''
        : `${points.length}:${points[0].lat.toFixed(4)},${points[0].lon.toFixed(4)}:` +
          `${points[points.length - 1].lat.toFixed(4)},${points[points.length - 1].lon.toFixed(4)}`;
    if (key === this.terrainRouteKey) {
      return;
    }
    this.terrainRouteKey = key;
    this.terrainChecked = false;
    if (this.terrainDropped) {
      map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration: 1.2 });
      this.terrainDropped = false;
    }
    this.watchTerrain(map);
  }

  /**
   * Repaint the scene for the chosen hour: the sun, the sky, the facades, the
   * building palette and the lamps. Everything here is a property the style
   * already has, so switching is a repaint rather than a rebuild.
   */
  private applyTimeOfDay(map: maplibregl.Map): void {
    const hour = this.timeOfDay();
    const look = timeOfDayLook(hour);
    map.setLight(look.light);
    this.updateStreetTextures(map, hour);
    // The hour's palette, flattened when the auto reading says overcast or
    // wet. A clear reading answers the hour's own sky unchanged.
    map.setSky(weatherSky(hour, this.weather()));
    // The style's own cream is the colour of a blank page at this camera (see
    // `groundBaseColor`): the block under the car is ground, not paper.
    if (map.getLayer('background')) {
      try {
        map.setPaintProperty('background', 'background-color', groundBaseColor(hour));
      } catch {
        // A style that will not repaint its background keeps the basemap's own.
      }
    }
    // The blocks over it, or the base is invisible: `landuse_residential`'s
    // translucent cream is every pixel of ground the camera sees at this zoom.
    for (const id of ['landuse_residential', 'landuse_commercial', 'landuse_industrial']) {
      if (!map.getLayer(id)) {
        continue;
      }
      try {
        map.setPaintProperty(id, 'fill-color', groundBlockColor(hour));
        map.setPaintProperty(id, 'fill-opacity', 1);
      } catch {
        // A layer this build will not repaint keeps the style's own cream.
      }
    }
    if (map.getLayer(CAST_SHADOWS)) {
      map.setPaintProperty(CAST_SHADOWS, 'raster-opacity', this.shadowOpacity());
    }
    if (this.nightTextures !== look.nightWindows) {
      this.nightTextures = look.nightWindows;
      for (const tone of EXTRA_FACADES) {
        const id = 'drive-facade-' + tone;
        const material = this.facadeTone() === 'mixed' ? tone : this.facadeTone();
        if (map.hasImage(id)) map.updateImage(id, facadePatternImage(look.nightWindows, material));
      }
      if (map.hasImage(FACADE_PATTERN_ID)) {
        map.updateImage(
          FACADE_PATTERN_ID,
          facadePatternImage(look.nightWindows, this.facadeTone()),
        );
      }
      if (map.hasImage(FACADE_PATTERN_B_ID)) {
        map.updateImage(
          FACADE_PATTERN_B_ID,
          facadePatternImage(look.nightWindows, this.facadeTone(), 1),
        );
      }
      for (const kind of STREET_FURNITURE_KINDS) {
        const id = `${PROP_IMAGE_PREFIX}${kind}`;
        if (map.hasImage(id)) {
          map.updateImage(id, propSpriteImage(kind, hour === 'night'));
        }
      }
      // A civic wall is a texture of its own, so the hour repaints it the way it
      // repaints the facades: the stone darkens and the glyph stays a lit sign.
      for (const kind of CIVIC_KINDS) {
        const id = civicImageId(kind);
        if (map.hasImage(id)) {
          map.updateImage(id, civicWallImage(kind, hour === 'night'));
        }
      }
    }
    // And the bank: a night shore is dimmer, not a lit rim on dark water.
    if (map.getLayer(SHORE.washLayer)) {
      map.setPaintProperty(
        SHORE.washLayer,
        'line-color',
        hour === 'night' ? SHORE.washNight : SHORE.washDay,
      );
      map.setPaintProperty(
        SHORE.washLayer,
        'line-opacity',
        shoreWashOpacity(this.waterPhase, hour === 'night'),
      );
    }
    if (map.getLayer(SHORE.breakerLayer)) {
      map.setPaintProperty(
        SHORE.breakerLayer,
        'line-color',
        hour === 'night' ? SHORE.breakerNight : SHORE.breakerDay,
      );
      map.setPaintProperty(
        SHORE.breakerLayer,
        'line-opacity',
        shoreBreakerOpacity(this.waterPhase, hour === 'night'),
      );
    }
    if (map.getLayer(SHORE.foamLayer)) {
      map.setPaintProperty(
        SHORE.foamLayer,
        'line-color',
        hour === 'night' ? SHORE.foamNight : SHORE.foamDay,
      );
      map.setPaintProperty(
        SHORE.foamLayer,
        'line-opacity',
        shoreFoamOpacity(this.waterPhase, hour === 'night'),
      );
    }
    const building = 'building-3d';
    if (map.getLayer(building)) {
      // A pattern REPLACES the extrusion colour in MapLibre, so a textured
      // wall is stone and glass in both hours — the day image is concrete with
      // a quarter of its windows lit, the night one dark masonry with three
      // quarters. The tag palette still separates buildings across their caps
      // and the roof layer below.
      this.setFacadePattern(map, building);
      // The other stone goes on the clone layer, which owns the odd heights.
      if (map.getLayer(FACADE_VARIETY_LAYER_ID)) {
        this.setFacadePattern(map, FACADE_VARIETY_LAYER_ID, FACADE_PATTERN_B_ID);
      }
      // A wet hour cools the palette; the night facade still wins over it.
      map.setPaintProperty(
        building,
        'fill-extrusion-color',
        buildingColorExpression(hour === 'night', this.roadState().damp),
      );
      map.setPaintProperty(building, 'fill-extrusion-height', buildingHeightExpression());
    }
    // A cap is a surface, and the hour applies to both data sets: Overture's
    // walls carry `height`/`num_floors`, never the basemap's `render_height`.
    const night = hour === 'night';
    const damp = this.roadState().damp;
    for (const roof of [BASEMAP_ROOF_LAYER, OVERTURE_ROOF_LAYER, CIVIC_ROOF_LAYER]) {
      if (map.getLayer(roof)) {
        map.setPaintProperty(roof, 'fill-extrusion-color', buildingRoofColor(night, damp));
      }
    }
    if (map.getLayer(OVERTURE_BUILDING_LAYER)) {
      map.setPaintProperty(
        OVERTURE_BUILDING_LAYER,
        'fill-extrusion-color',
        overtureBuildingColorExpression(night, damp),
      );
      // The window facade is the look for BOTH sets and both hours.
      this.setFacadePattern(map, OVERTURE_BUILDING_LAYER);
      map.setPaintProperty(OVERTURE_BUILDING_LAYER, 'fill-extrusion-height', BUILDING_HEIGHT);
      map.setPaintProperty(OVERTURE_BUILDING_LAYER, 'fill-extrusion-vertical-gradient', true);
    }
    if (map.getLayer(LAMP_GLOW_LAYER)) {
      map.setPaintProperty(LAMP_GLOW_LAYER, 'circle-opacity', [
        'case',
        ['get', 'knocked'],
        0,
        look.lampGlow,
      ]);
    }
    // A photograph is daylight, so the hour decides this layer as well.
    this.applyImagery(map);
    this.paintRoad(map);
    // Read the wall pattern and the ground layer back off the map: the two
    // facts a switch that did not repaint leaves behind.
    this.noteAppearance(map);
  }

  /**
   * Put the window facade on a wall set.
   *
   * Both hours wear it: the day image is concrete with a quarter of its windows
   * lit, the night one dark masonry with three quarters, and the hour decides
   * which is uploaded (`applyTimeOfDay`). MapLibre REPLACES an extrusion's
   * colour with its pattern, so the per-tag palette is what the roof caps and
   * the separate roof layer show, not the walls.
   */
  private setFacadePattern(
    map: maplibregl.Map,
    layerId: string,
    imageId: string = FACADE_PATTERN_ID,
  ): void {
    try {
      map.setPaintProperty(layerId, 'fill-extrusion-pattern', imageId);
      // Only the basemap's walls are the ones a person watches: the Overture set
      // is drawn from its own spec and is hidden until somebody asks for it.
      if (layerId === BASEMAP_BUILDING_LAYER) {
        this.facadeSwap.set('pattern');
      }
    } catch (error) {
      this.cityError.set(reasonText(error, 'This engine cannot change the building facades.'));
    }
  }

  /** A constant pattern per layer keeps the extrusion atlas stable across tile loads. */
  private addFacadeVariety(map: maplibregl.Map): void {
    const base = BASEMAP_BUILDING_LAYER;
    const layer = map.getStyle().layers?.find(entry => entry.id === base);
    if (!layer || layer.type !== 'fill-extrusion' || map.getLayer(FACADE_VARIETY_LAYER_ID)) return;
    const existing = map.getFilter(base);
    const choice: maplibregl.ExpressionSpecification = [
      '%', ['abs', ['to-number', ['coalesce', ['id'], ['floor', buildingHeightExpression()]], 0]], 7,
    ];
    const variant: maplibregl.ExpressionSpecification = [
      'case',
      ['all', ['>=', buildingHeightExpression(), 28], ['<', choice, 5]], 2,
      ['all', ['<', buildingHeightExpression(), 28], ['<', choice, 3]], 3,
      ['%', ['floor', choice], 2],
    ];
    const filter = (index: number) => {
      const match = ['==', variant, index];
      return (existing ? ['all', existing, match] : match) as maplibregl.FilterSpecification;
    };
    const variants = [
      [FACADE_VARIETY_LAYER_ID, FACADE_PATTERN_B_ID],
      ...EXTRA_FACADES.map(t => ['drive-facade-' + t, 'drive-facade-' + t]),
    ];
    variants.forEach(([id, pattern], i) => {
      map.addLayer({
        ...layer, id, filter: filter(i + 1),
        paint: {
          ...layer.paint,
          'fill-extrusion-pattern': pattern,
          'fill-extrusion-height': buildingHeightExpression(),
          'fill-extrusion-opacity': 1,
          'fill-extrusion-vertical-gradient': true,
        },
      }, this.afterLayer(map, base));
    });
    map.setFilter(base, filter(0));
  }

  /**
   * The road's own paint: the wash under the line and the line's tint.
   *
   * Called from `applyTimeOfDay`, which every weather read re-runs, so a
   * reading that arrives while somebody is driving repaints the street without
   * touching the style. Both layers may legitimately be absent (the route is
   * drawn after the style loads), so each is guarded.
   */
  private paintRoad(map: maplibregl.Map): void {
    const road = this.roadState();
    if (map.getLayer(CITY_SURFACE_LAYER)) {
      map.setPaintProperty(CITY_SURFACE_LAYER, 'line-color', road.surface);
      map.setPaintProperty(CITY_SURFACE_LAYER, 'line-opacity', road.surfaceOpacity);
    }
    // A live race owns this line's colour: the gold is what marks the loop, and
    // a weather read that arrives mid-race repaints the street without knowing
    // one is on. `refreshRaceGates` is the only writer while a race is live.
    if (map.getLayer(CITY_ROUTE_LAYER) && !this.raceLive()) {
      map.setPaintProperty(CITY_ROUTE_LAYER, 'line-color', road.route);
    }
  }

  /**
   * The carriageway's own surface: black asphalt, pale concrete under a freeway.
   *
   * OpenStreetMap says what a way IS (`motorway`, `residential`), and the
   * basemap paints every one of them the same grey. This retints the basemap's
   * own line layers per feature (`roadSurfaceColorExpression`), which is what
   * makes one MIXED layer — `road_trunk_primary` carries both classes — come out
   * right, and then textures the layers whose class is unambiguous: a
   * `line-pattern` REPLACES a line's colour rather than tinting it, so the grain
   * tile is the surface's own colour (see `roadGrainImage`).
   *
   * A casing, a rail line and a layer carrying `line-dasharray` keep a colour and
   * take no pattern: an outline is not a second road, a transit line is not
   * asphalt, and a dashed marking is already a texture. Every layer is guarded,
   * because a basemap that refuses a paint property should leave that road as it
   * was rather than take the drive down with it.
   */
  private applyRoadSurface(map: maplibregl.Map): void {
    for (const kind of ['asphalt', 'concrete'] as const) {
      const id = ROAD_SURFACE[kind].image;
      if (!map.hasImage(id)) {
        map.addImage(id, roadGrainImage(kind, this.timeOfDay()), { pixelRatio: 1 });
      }
    }
    for (const layer of map.getStyle().layers ?? []) {
      if (layer.type !== 'line' || layer.source !== 'openmaptiles') {
        continue;
      }
      const id = layer.id.toLowerCase();
      if (id.startsWith('drive-') || id.startsWith('browser-')) {
        continue;
      }
      const paint = (layer as maplibregl.LineLayerSpecification).paint ?? {};
      if (paint['line-dasharray']) {
        continue;
      }
      const rail = id.includes('rail') || id.includes('transit') || id.includes('aerial');
      const casing = id.includes('casing') || id.includes('outline');
      try {
        if (rail) {
          map.setPaintProperty(layer.id, 'line-color', ROAD_SURFACE.rail.color);
          continue;
        }
        map.setPaintProperty(layer.id, 'line-color', roadSurfaceColorExpression(casing));
        if (casing) {
          continue;
        }
        // Which grain a LAYER takes is decided by its id, because `line-pattern`
        // is a data-CONSTANT property: one image per layer. A layer mixing trunk
        // and primary ways keeps its per-feature colour and no texture.
        const kind = id.includes('motorway')
          ? 'concrete'
          : id.includes('secondary') ||
              id.includes('tertiary') ||
              id.includes('minor') ||
              id.includes('service') ||
              id.includes('residential') ||
              id.includes('street') ||
              id.includes('track')
            ? 'asphalt'
            : null;
        if (kind) {
          map.setPaintProperty(layer.id, 'line-pattern', ROAD_SURFACE[kind].image);
        }
      } catch {
        // A layer this MapLibre will not repaint keeps the basemap's own paint.
      }
    }
  }

  /**
   * The ground itself: meadows as blades, and water that moves.
   *
   * The basemap paints a park as one flat green and a river as one flat blue,
   * which at street level reads as a diagram of a park. Two procedural tiles
   * fix that with no download and no request: an OPAQUE meadow replaces the
   * basemap's grass colour, and a TRANSPARENT blade tile is laid over the
   * greens this page paints itself, so a park, a garden and a verge keep their
   * own tints (`GREEN_COLOR`) instead of being flattened into one green.
   *
   * Water is eight phases of one ripple field and the page cycles them (see
   * `startWater`), because a still tile is a puddle. A fill pattern is a
   * data-CONSTANT property, so movement has to be a different IMAGE rather than
   * a translated one — translating would slide the water off its shoreline.
   *
   * Every layer is guarded, and none is required: a basemap that refuses a
   * pattern keeps its own paint rather than taking the drive down.
   */
  private applyGroundTextures(map: maplibregl.Map, beforeBuildings?: string): void {
    const hour = timeOfDayLook(this.timeOfDay());
    const night = this.timeOfDay() === 'night';
    // The same tint `applyTimeOfDay` uses, so a rebuild and a switch of hour
    // cannot disagree about what dusk looks like.
    const tint = groundLight(this.timeOfDay());
    const sun = sunFromLook(hour);
    try {
      if (!map.hasImage(GROUND_TEXTURE.grass)) {
        map.addImage(GROUND_TEXTURE.grass, tintGroundImage(grassFieldImage(night), tint), {
          pixelRatio: 1,
        });
      }
      if (!map.hasImage(GROUND_TEXTURE.tufts)) {
        map.addImage(GROUND_TEXTURE.tufts, tintGroundImage(grassTuftImage(night), tint), {
          pixelRatio: 1,
        });
      }
      if (!map.hasImage(GROUND_TEXTURE.sand)) {
        map.addImage(GROUND_TEXTURE.sand, tintGroundImage(sandFieldImage(night), tint), {
          pixelRatio: 1,
        });
      }
      if (!map.hasImage(GROUND_TEXTURE.scrub)) {
        map.addImage(GROUND_TEXTURE.scrub, tintGroundImage(scrubFieldImage(night), tint), {
          pixelRatio: 1,
        });
      }
      GROUND_TEXTURE.water.forEach((id, index) => {
        if (!map.hasImage(id)) {
          map.addImage(id, tintGroundImage(waterPatternImage(index, night, sun), tint), {
            pixelRatio: 1,
          });
        }
      });
    } catch (error) {
      this.cityError.set(reasonText(error, 'This engine cannot texture the ground.'));
      return;
    }
    // The basemap's own grass: an opaque meadow, so the colour IS the grass.
    for (const id of ['landcover_grass', 'park']) {
      if (!map.getLayer(id)) {
        continue;
      }
      try {
        map.setPaintProperty(id, 'fill-pattern', GROUND_TEXTURE.grass);
        map.setPaintProperty(id, 'fill-opacity', 0.94);
      } catch {
        // A layer this build will not repaint keeps the flat green.
      }
    }
    // A beach is `landcover` class sand (subclass `sand` or `beach`, measured
    // in the tiles), so one pattern covers a dune and a shoreline alike.
    if (map.getLayer('landcover_sand')) {
      try {
        map.setPaintProperty('landcover_sand', 'fill-pattern', GROUND_TEXTURE.sand);
        map.setPaintProperty('landcover_sand', 'fill-opacity', 0.95);
      } catch {
        // A basemap that refuses the tile keeps its own cream.
      }
    }
    // Scrub, heath and shrubbery are filed under class GRASS in the tiles, so
    // without a layer of their own a heath is the same green as a mown verge.
    if (!map.getLayer('drive-scrub')) {
      try {
        map.addLayer(
          {
            id: 'drive-scrub',
            type: 'fill',
            source: 'openmaptiles',
            'source-layer': 'landcover',
            minzoom: 13,
            filter: [
              'all',
              ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
              ['match', ['get', 'subclass'], ['scrub', 'heath', 'shrubbery'], true, false],
            ],
            paint: {
              'fill-pattern': GROUND_TEXTURE.scrub,
              'fill-opacity': 0.93,
            },
          },
          beforeBuildings,
        );
      } catch {
        // An engine that will not draw the scrub still drew the basemap's green.
      }
    }
    // And its water: `water` is every lake and bay, `waterway_*` the rivers
    // between them.
    if (map.getLayer('water')) {
      try {
        map.setPaintProperty('water', 'fill-pattern', GROUND_TEXTURE.water[0]);
      } catch {
        // A basemap that refuses the tile keeps its own blue.
      }
    }
    for (const id of ['waterway_river', 'waterway_other']) {
      if (!map.getLayer(id)) {
        continue;
      }
      try {
        map.setPaintProperty(id, 'line-pattern', GROUND_TEXTURE.water[0]);
      } catch {
        // A waterway keeps its own blue.
      }
    }
    this.addShoreline(map, beforeBuildings, night);
    // Under the buildings, like the fill it textures: a blade over a roof is
    // grass growing out of an office block.
    if (!map.getLayer('drive-green-grass')) {
      try {
        map.addLayer(
          {
            id: 'drive-green-grass',
            type: 'fill',
            source: GREEN_SOURCE,
            minzoom: 13,
            paint: {
              'fill-pattern': GROUND_TEXTURE.tufts,
              'fill-opacity': 0.9,
            },
          },
          beforeBuildings,
        );
      } catch {
        // An engine that will not draw the blades still drew the green below.
      }
    }
    this.startWater(map);
  }

  /**
   * The bank: a wash and a foam line on the outline the water fill is clipped
   * to.
   *
   * A line layer on a polygon source-layer draws that polygon's rings, so the
   * shore follows every lake and bay the basemap knows without a second set of
   * geometry. The wash is blurred and wide, the foam is narrow and bright, and
   * the breaker between them only rises at the top of the breath — see
   * `shoreLineLayers`. All three are inserted under the buildings like the
   * patterns they edge, and a basemap that will not draw them keeps its hard
   * coastline rather than failing.
   */
  private addShoreline(
    map: maplibregl.Map,
    beforeBuildings: string | undefined,
    night: boolean,
  ): void {
    if (!map.getLayer('water') || !map.getSource(SHORE.source)) {
      return;
    }
    try {
      for (const layer of shoreLineLayers(night, this.waterPhase)) {
        if (!map.getLayer(layer.id)) {
          map.addLayer(layer, beforeBuildings);
        }
      }
    } catch {
      // A basemap that draws no water polygons keeps its own coastline.
    }
  }

  /**
   * Cycle the water's ripple phases, and stop when the map goes.
   *
   * Eight pre-built phases cost one paint call each and no upload. A hidden tab
   * paints nothing, and a CPU rasteriser is left alone entirely: one repaint of
   * this scene is measured in seconds there (see `addVehicleModels`), so a
   * moving surface would be the whole page's budget.
   */
  private startWater(map: maplibregl.Map): void {
    this.stopWater();
    if (this.softwareWebgl === true || !map.getLayer('water')) {
      return;
    }
    let checkAt = 0;
    let visible = false;
    this.waterTimer = setInterval(() => {
      // The renderer is probed by the car layer, which may run after this one.
      if (this.softwareWebgl === true) {
        this.stopWater();
        return;
      }
      const target = this.cityMap;
      if (!target || (typeof document !== 'undefined' && document.hidden)) {
        return;
      }
      // Pattern changes rebuild vector tile atlases even on dry streets.
      // Check the actual view infrequently, including on parked clients.
      if (Math.abs(this.speed()) > 55 || !target.isStyleLoaded()) return;
      const now = performance.now();
      if (now >= checkAt) {
        checkAt = now + 1500;
        const layers = ['water', 'waterway_river', 'waterway_other'].filter(id => target.getLayer(id));
        visible = layers.length > 0 && target.queryRenderedFeatures({ layers }).length > 0;
      }
      if (!visible) return;
      this.waterPhase = (this.waterPhase + 1) % GROUND_TEXTURE.water.length;
      const id = GROUND_TEXTURE.water[this.waterPhase] ?? GROUND_TEXTURE.water[0];
      try {
        if (target.getLayer('water')) {
          target.setPaintProperty('water', 'fill-pattern', id);
        }
        for (const line of ['waterway_river', 'waterway_other']) {
          if (target.getLayer(line)) {
            target.setPaintProperty(line, 'line-pattern', id);
          }
        }
        // The foam breaks with the same ripple that carries it, and the wash
        // recedes behind it, so the bank is not a border drawn once and left.
        const night = this.timeOfDay() === 'night';
        if (target.getLayer(SHORE.foamLayer)) {
          target.setPaintProperty(
            SHORE.foamLayer,
            'line-opacity',
            shoreFoamOpacity(this.waterPhase, night),
          );
        }
        if (target.getLayer(SHORE.breakerLayer)) {
          target.setPaintProperty(
            SHORE.breakerLayer,
            'line-opacity',
            shoreBreakerOpacity(this.waterPhase, night),
          );
          // It spreads as it brightens, so the peak is a band, not a line.
          target.setPaintProperty(
            SHORE.breakerLayer,
            'line-width',
            shoreBreakerWidth(this.waterPhase),
          );
        }
        if (target.getLayer(SHORE.washLayer)) {
          target.setPaintProperty(
            SHORE.washLayer,
            'line-opacity',
            shoreWashOpacity(this.waterPhase, night),
          );
        }
      } catch {
        // A cycle that stops leaves the last phase, which is still water.
      }
    }, WATER_PATTERN_MS);
  }

  /** Stop the water cycle: the map it painted is about to go. */
  private stopWater(): void {
    if (this.waterTimer) {
      clearInterval(this.waterTimer);
      this.waterTimer = null;
    }
    this.waterPhase = 0;
  }

  /** Procedural facades, road paint and OSM street props. */
  private addStreetDetails(map: maplibregl.Map): void {
    // Initial textures are installed by the layer builders below.
    this.textureHour = this.timeOfDay();
    this.prepareStreetTextures(map);
    for (const tone of EXTRA_FACADES) {
      const id = 'drive-facade-' + tone;
      if (!map.hasImage(id)) {
        map.addImage(id, facadePatternImage(this.timeOfDay() === 'night', tone), { pixelRatio: 2 });
      }
    }
    if (!map.hasImage(FACADE_PATTERN_ID)) {
      map.addImage(
        FACADE_PATTERN_ID,
        facadePatternImage(this.timeOfDay() === 'night', this.facadeTone()),
        { pixelRatio: 2 },
      );
    }
    if (!map.hasImage(FACADE_PATTERN_B_ID)) {
      map.addImage(
        FACADE_PATTERN_B_ID,
        facadePatternImage(this.timeOfDay() === 'night', this.facadeTone(), 1),
        { pixelRatio: 2 },
      );
    }
    if (!map.hasImage(STREET_SIGN_IMAGE_ID)) {
      map.addImage(STREET_SIGN_IMAGE_ID, streetSignImage(), { pixelRatio: 1 });
    }
    if (!map.hasImage(SHOP_SIGN_IMAGE_ID)) {
      // `stretchX` keeps the plate's rounded ends and grows only its middle, so
      // one 128x40 board fits "Café" and "Central Avenue Hardware" alike.
      map.addImage(SHOP_SIGN_IMAGE_ID, shopSignImage(this.timeOfDay() === 'night'), {
        pixelRatio: 1,
        stretchX: [[10, 118]],
        stretchY: [[8, 32]],
      });
    }
    for (const kind of STREET_FURNITURE_KINDS) {
      const id = `${PROP_IMAGE_PREFIX}${kind}`;
      if (!map.hasImage(id)) {
        map.addImage(id, propSpriteImage(kind, this.timeOfDay() === 'night'), {
          pixelRatio: 1,
        });
      }
    }
    // One badge per place, so a hospital is a white plate with a red cross
    // before any brand logo is asked for.
    for (const kind of POI_KINDS) {
      const id = `${POI_IMAGE_PREFIX}${kind}`;
      if (!map.hasImage(id)) {
        map.addImage(id, poiEmblemImage(kind), { pixelRatio: 1 });
      }
    }
    // One wall tile per civic kind, sharing the emblem's own palette: a
    // hospital is white with a red cross, a school is pale with a cap.
    for (const kind of CIVIC_KINDS) {
      const id = civicImageId(kind);
      if (!map.hasImage(id)) {
        map.addImage(id, civicWallImage(kind, this.timeOfDay() === 'night'), {
          pixelRatio: 1,
        });
      }
    }

    const building = 'building-3d';
    if (map.getLayer(building)) {
      map.setPaintProperty(building, 'fill-extrusion-opacity', 1);
      // Walls shaded top to bottom rather than flat. This is MapLibre's own
      // paint property because there is no shader hook here: the extrusions are
      // the basemap's, drawn by MapLibre, not Three.js geometry (see AGENTS).
      map.setPaintProperty(building, 'fill-extrusion-vertical-gradient', true);
    }
    // The one face an extrusion cannot shade for itself. Added after the walls
    // so it sits on top of them in the stack.
    this.addBasemapRoof(map);
    // The walls that say WHAT the building is, over the basemap's own.
    this.addCivicLayers(map);
    // The other half of the basemap's buildings, in a second stone.
    this.addFacadeVariety(map);

    const beforeBuildings = map.getLayer(building) ? building : undefined;
    // The ground first: a park is green under its own trees, and under the
    // buildings beside it. Drawn before `building-3d` so a footprint on the
    // boundary still wins.
    if (!map.getSource(GREEN_SOURCE)) {
      this.addRoadMesh(map, GREEN_SOURCE, greenAreaCollection(this.green()));
    }
    if (!map.getLayer('drive-green-fill')) {
      map.addLayer(
        {
          id: 'drive-green-fill',
          type: 'fill',
          source: GREEN_SOURCE,
          minzoom: 13,
          paint: {
            'fill-color': ['get', 'color'],
            'fill-opacity': 0.82,
          },
        },
        beforeBuildings,
      );
    }
    // The ground cover: a meadow under the basemap's parks and the Overpass
    // greens, and water that moves. Added here because the blades ride ON the
    // green fill above, which has to exist first.
    this.applyGroundTextures(map, beforeBuildings);

    // A canopy per scattered tree, and a shelter at every tagged bus stop.
    // Both are extrusions ABOVE the buildings, which is why they are appended
    // here with no `before`: a roof at 10 m has to sit over a two-storey wall.
    if (!map.getSource(PARK_TREE_SOURCE)) {
      this.addRoadMesh(map, PARK_TREE_SOURCE, parkTreeCollection(this.green()));
    }
    if (!map.getLayer('drive-park-trees-3d')) {
      map.addLayer({
        id: 'drive-park-trees-3d',
        type: 'fill-extrusion',
        source: PARK_TREE_SOURCE,
        minzoom: 14,
        paint: {
          'fill-extrusion-color': [
            'match',
            ['get', 'kind'],
            'forest',
            '#1f4d2b',
            'grass',
            '#3f7f43',
            '#2f6b39',
          ],
          'fill-extrusion-height': ['get', 'height'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-opacity': 0.9,
          'fill-extrusion-vertical-gradient': true,
        },
      });
    }
    if (!map.getSource(SHELTER_SOURCE)) {
      this.addRoadMesh(map, SHELTER_SOURCE, shelterCollection(this.shelters()));
    }
    if (!map.getLayer('drive-bus-shelters-3d')) {
      map.addLayer({
        id: 'drive-bus-shelters-3d',
        type: 'fill-extrusion',
        source: SHELTER_SOURCE,
        minzoom: 15,
        paint: {
          'fill-extrusion-color': [
            'match',
            ['get', 'part'],
            'canopy',
            '#334155',
            'bench',
            '#7c5a3a',
            'post',
            '#1f2937',
            '#93c5fd',
          ],
          'fill-extrusion-height': ['get', 'height'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-opacity': 0.88,
        },
      });
    }
    // The tagged street trees, standing UP. A sprite is a picture of a tree and
    // has no height, so a row of them reads as stickers; these are the same
    // `natural=tree` nodes as octagonal canopies, no new query. The flat sprite
    // is filtered out from zoom 16 so the two never draw one tree twice.
    if (!map.getSource(STREET_TREE_SOURCE)) {
      this.addRoadMesh(map, STREET_TREE_SOURCE, treeCanopyCollection(this.streetFurniture));
    }
    if (!map.getLayer(STREET_TREE_LAYER)) {
      map.addLayer({
        id: STREET_TREE_LAYER,
        type: 'fill-extrusion',
        source: STREET_TREE_SOURCE,
        minzoom: 16,
        paint: {
          'fill-extrusion-color': ['get', 'color'],
          'fill-extrusion-height': ['get', 'height'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-opacity': 0.9,
          'fill-extrusion-vertical-gradient': true,
        },
      });
    }

    this.applyRoadSurface(map);

    if (!map.getSource(STREET_FURNITURE_SOURCE)) {
      this.addRoadMesh(map, STREET_FURNITURE_SOURCE,
        streetFurnitureCollection(this.streetFurniture, this.knocked, this.propPoses));
    }
    // Under the props, so a lamp's own sprite stands in its pool of light.
    // Opacity is the hour's (0 by day), so the layer is always there to set.
    if (!map.getLayer(LAMP_GLOW_LAYER)) {
      map.addLayer({
        id: LAMP_GLOW_LAYER,
        type: 'circle',
        source: STREET_FURNITURE_SOURCE,
        minzoom: 15,
        filter: ['==', ['get', 'kind'], 'street_lamp'],
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 15, 5, 20, 22],
          'circle-color': '#ffd98a',
          'circle-blur': 1,
          // A lamp that has been knocked over does not light anything.
          'circle-opacity': [
            'case',
            ['get', 'knocked'],
            0,
            timeOfDayLook(this.timeOfDay()).lampGlow,
          ],
        },
      });
    }
    if (!map.getLayer(STREET_PROP_LAYER)) {
      map.addLayer({
        id: STREET_PROP_LAYER,
        type: 'symbol',
        source: STREET_FURNITURE_SOURCE,
        minzoom: 15.5,
        // A tree sprite gives way to its own 3D canopy from zoom 16: the same
        // node drawn twice is a tree with a tree inside it.
        // A sprite gives way to the body that replaced it: a tree's canopy
        // from zoom 16, and a STANDING hydrant whenever the 3D layer draws it.
        // A knocked hydrant keeps its sprite — the physics threw that body
        // somewhere the mesh has no instance for — and so does every standing
        // one on a box whose renderer cannot draw the models.
        filter: [
          'any',
          ['all', ['==', ['get', 'kind'], 'tree'], ['<', ['zoom'], 16]],
          [
            'all',
            ['==', ['get', 'kind'], 'fire_hydrant'],
            ['any', ['get', 'knocked'], ['!', ['get', 'meshed']]],
          ],
          ['all', ['!=', ['get', 'kind'], 'tree'], ['!=', ['get', 'kind'], 'fire_hydrant']],
        ],
        layout: {
          'icon-image': ['concat', PROP_IMAGE_PREFIX, ['get', 'kind']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 15.5, 0.65, 20, 1.25],
          'icon-anchor': 'bottom',
          'icon-allow-overlap': true,
          // Every feature carries `rotate`: a knocked prop lies over on the
          // pavement, and one the page THREW is drawn where its body landed, at
          // the tilt that body came to rest at (city-drive.util.ts sets it).
          'icon-rotate': ['get', 'rotate'],
          // Only a junction control earns a label; a label over every tree is
          // noise at street level.
          'text-field': [
            'case',
            ['in', ['get', 'kind'], ['literal', TRAFFIC_KINDS]],
            ['get', 'label'],
            '',
          ],
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 16, 9, 20, 12],
          'text-offset': [0, 0.35],
          'text-anchor': 'top',
          'text-optional': true,
        },
        paint: {
          'icon-opacity': ['case', ['get', 'knocked'], 0.7, 1],
          'text-color': '#f8fafc',
          'text-halo-color': '#111827',
          'text-halo-width': 2,
        },
      });
    }

    if (!map.getLayer(STREET_SIGN_LAYER)) {
      map.addLayer({
        id: STREET_SIGN_LAYER,
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'transportation_name',
        minzoom: 14,
        filter: [
          'all',
          ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
          ['has', 'name'],
        ],
        layout: {
          // Keep a rigid, readable plaque instead of bending each glyph
          // along the road and testing a collision circle for each one.
          'symbol-placement': 'line-center',
          'icon-image': STREET_SIGN_IMAGE_ID,
          'icon-size': 0.85,
          'icon-rotation-alignment': 'viewport',
          'icon-allow-overlap': false,
          'text-field': ['coalesce', ['get', 'name_en'], ['get', 'name']],
          'text-font': ['Noto Sans Bold'],
          'text-size': 10,
          'text-max-width': 14,
          'text-rotation-alignment': 'viewport',
          'text-letter-spacing': 0.03,
          'text-allow-overlap': false,
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': '#14532d',
          'icon-opacity': ['interpolate', ['linear'], ['zoom'], 19, 0, 20, 1],
          'text-opacity': ['interpolate', ['linear'], ['zoom'], 19, 0, 20, 1],
          'text-halo-width': 0.3,
        },
      });
    }

    // The places: a coloured halo on the ground (white under a hospital) and
    // the badge above it, drawn after the buildings so a name is readable
    // from the pavement. `image` is the brand's own mark when one was kept,
    // and the kind's badge otherwise, so neither expression has to guess.
    if (!map.getSource(POI_SOURCE)) {
      this.addRoadMesh(map, POI_SOURCE, poiCollection(this.pois(), this.poiLogos));
    }
    if (!map.getLayer(POI_HALO_LAYER)) {
      map.addLayer(
        {
          id: POI_HALO_LAYER,
          type: 'circle',
          source: POI_SOURCE,
          minzoom: 15,
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 15, 3, 20, 14],
            'circle-color': ['get', 'color'],
            'circle-opacity': 0.26,
            'circle-stroke-width': 1.5,
            'circle-stroke-color': ['get', 'color'],
            'circle-stroke-opacity': 0.7,
          },
        },
        beforeBuildings,
      );
    }
    if (!map.getLayer(POI_BADGE_LAYER)) {
      map.addLayer({
        id: POI_BADGE_LAYER,
        type: 'symbol',
        source: POI_SOURCE,
        minzoom: 15,
        layout: {
          'icon-image': ['get', 'image'],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 15, 0.5, 18, 0.72, 20, 0.95],
          'icon-anchor': 'bottom',
          'icon-allow-overlap': true,
          // The NAME is not written here any more. The badge is the pin; the
          // plate below is the shopfront sign, and one place with two text
          // owners is double lettering at street level.
        },
      });
    }

    // The shopfront signage: a place's own OpenStreetMap name on a plate the
    // layer fits to the words. Collision stays ON, so a dense block shows the
    // signs that fit instead of a wall of overlapping boards.
    if (!map.getLayer(SHOP_SIGN_LAYER)) {
      map.addLayer({
        id: SHOP_SIGN_LAYER,
        type: 'symbol',
        source: POI_SOURCE,
        minzoom: 15.5,
        layout: {
          'icon-image': SHOP_SIGN_IMAGE_ID,
          'icon-text-fit': 'both',
          'icon-text-fit-padding': [3, 8, 3, 8],
          'icon-allow-overlap': false,
          'icon-padding': 4,
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 15.5, 9, 20, 13],
          'text-max-width': 9,
          'text-anchor': 'bottom',
          // Above the pin: the badge marks the door, the sign hangs over it.
          'text-offset': [0, -2.1],
          'text-optional': true,
        },
        paint: {
          'text-color': '#f8fafc',
          'text-halo-color': '#0b1220',
          'text-halo-width': 0.5,
          'icon-opacity': 0.94,
        },
      });
    }

    this.applyTimeOfDay(map);
  }

  /**
   * A brand's own mark, for the first few places that carry a website.
   *
   * One request each, bounded in count and in time, through the shell's HTTP
   * bridge. A logo is a nicety: a brand whose mark cannot be read keeps the
   * badge for its kind, and no drive waits on this.
   */
  private async loadPoiLogos(): Promise<void> {
    const map = this.cityMap;
    if (!map || typeof createImageBitmap !== 'function') {
      return;
    }
    const targets = this.pois()
      .filter((poi) => !this.poiLogos.has(poi.id) && poiLogoHost(poi))
      .slice(0, POI_LOGO_MAX);
    for (const poi of targets) {
      const host = poiLogoHost(poi);
      if (!host) {
        continue;
      }
      try {
        const answer = await deadline(
          this.backend.fetch(this.backend.logoUrl(poiLogoUrl(host))),
          LOGO_TIMEOUT_MS,
        );
        if (!answer.ok) {
          continue;
        }
        const bitmap = await createImageBitmap(await answer.blob());
        const id = `${POI_LOGO_PREFIX}${poi.id}`;
        if (!map.hasImage(id)) {
          map.addImage(id, bitmap, { pixelRatio: 1 });
        }
        this.poiLogos.set(poi.id, id);
      } catch {
        // No mark for this brand; its emblem is already on the map.
      }
    }
    this.refreshStreetDetails();
  }

  /**
   * A prop the car has just driven into goes over instead of stopping it: the
   * speed comes off, the HUD says which, and the sprite lies on the pavement
   * for the rest of the drive. A building is still a wall — that is
   * `buildingCollisionAt` — which is why this is a bump and not a stop.
   */
  private knockAt(point: { lat: number; lon: number }, mph: number): void {
    const hit = knockedProp(this.streetFurniture, point.lat, point.lon, this.knocked);
    if (!hit) {
      return;
    }
    this.knocked.add(hit.id);
    // The prop gets a body of its own, thrown by the car's own speed and
    // heading: what the page may simulate is exactly what nobody else sees, and
    // a prop is that (see prop-physics for why a paintball is not).
    this.propPhysics.knock({
      prop: hit,
      mph,
      bearingDeg: this.driveBearing(),
    });
    // Driving over the street's furniture is an infraction for ten seconds.
    this.lastInfractionMs = performance.now();
    this.speed.set(mph * PROP_HIT.slowFactor);
    if (hit.kind === 'fire_hydrant') {
      this.spoutWater(hit);
    }
    this.showNotice(knockLine(hit.kind));
    this.refreshStreetProps();
    this.paintCity(true);
  }

  /**
   * One frame of the props the car has thrown.
   *
   * A body that is still in the air reports where it is, and that is written
   * into the pose map so the sprite layer draws it there and at its own tilt. A
   * body that has come to rest is reported ONCE with the pose it settled in and
   * then dropped by `PropPhysics`, so the rest of the drive costs nothing —
   * the map keeps the final pose, which is what a street of fallen lamps is.
   */
  private stepPropPhysics(dtSec: number): void {
    if (!this.propPhysics.anyFlying()) {
      return;
    }
    const flights = this.propPhysics.step(dtSec);
    if (!flights.length) {
      return;
    }
    for (const flight of flights) {
      this.propPoses.set(flight.id, {
        lat: flight.lat,
        lon: flight.lon,
        tiltDeg: flight.tiltDeg,
      });
    }
    this.refreshStreetProps();
  }

  /** A new street (or a drive that ended): every thrown prop goes with it. */
  private resetPropPhysics(): void {
    this.propPhysics.reset();
    this.propPoses.clear();
    this.lastHealth.clear();
    this.wrecks.clear();
  }

  /**
   * Say what just landed, in the one slot the stage has.
   *
   * The tone is the difference between a point earned and a point conceded: a
   * hit and a tag are the same sentence slot and opposite news, and a driver
   * reading the wrong one is the one bug this note exists to avoid.
   */
  private sayPaint(text: string, tone: 'hit' | 'tagged' | 'hint'): void {
    this.paintHit.set(text);
    this.paintTone.set(tone);
    if (this.paintHitTimer) {
      clearTimeout(this.paintHitTimer);
    }
    this.paintHitTimer = setTimeout(() => {
      this.paintHitTimer = null;
      if (this.alive) {
        this.paintHit.set(null);
      }
    }, PAINT_HIT_MS);
  }

  /**
   * A car whose health has just reached 0 goes over.
   *
   * The room respawns it three seconds later, so the roll is the whole message
   * that a car was wrecked rather than a dot that vanished. It is driven by the
   * TRANSITION (health was above 0 and is not), because a dead car stays at 0
   * for several snapshots and re-rolling on each of them would be a car that
   * never comes to rest.
   */
  private noteWrecks(): void {
    const now = performance.now();
    const players = this.multiplayer.players();
    for (const player of players) {
      const seen = this.lastHealth.get(player.id);
      if (player.health <= 0 && (seen === undefined || seen > 0)) {
        this.wrecks.set(player.id, now);
        if (player.id === this.multiplayer.playerId()) {
          this.showNotice('Wrecked — respawning');
          this.engineSound.wreck();
        }
      }
      this.lastHealth.set(player.id, player.health);
    }
    for (const [id, at] of this.wrecks) {
      if (now - at > WRECK_ROLL_MS) {
        this.wrecks.delete(id);
      }
    }
    // A car that left the room takes its marks with it; an id that comes back
    // is a new car and rolls only if it is wrecked again.
    const live = new Set(players.map((player) => player.id));
    for (const id of [...this.lastHealth.keys()]) {
      if (!live.has(id)) {
        this.lastHealth.delete(id);
        this.wrecks.delete(id);
      }
    }
  }

  /** How far a wrecked car has rolled, in degrees: 0 unless it is going over. */
  private wreckRoll(playerId: string): number {
    const at = this.wrecks.get(playerId);
    if (at === undefined) {
      return 0;
    }
    const age = performance.now() - at;
    if (age <= 0) {
      return 0;
    }
    return Math.min(90, (age / WRECK_ROLL_MS) * 90);
  }

  /**
   * Put a sentence in the HUD's notice slot for a few seconds.
   *
   * One slot and one timer, because it is one line of text: a second notice
   * replaces the first rather than queueing behind it, and the timer is reset
   * so a newer sentence is not cut short by an older one's clock.
   */
  private showNotice(line: string): void {
    this.knockedLine.set(line);
    this.knockFading.set(false);
    if (this.knockTimer) {
      clearTimeout(this.knockTimer);
    }
    if (this.knockFadeTimer) {
      clearTimeout(this.knockFadeTimer);
    }
    // Start the CSS fade shortly before the line is removed, not after.
    this.knockFadeTimer = setTimeout(() => {
      this.knockFadeTimer = null;
      if (this.alive) {
        this.knockFading.set(true);
      }
    }, Math.max(0, KNOCK_NOTICE_MS - 350));
    this.knockTimer = setTimeout(() => {
      this.knockTimer = null;
      if (this.alive) {
        this.knockedLine.set(null);
        this.knockFading.set(false);
      }
    }, KNOCK_NOTICE_MS);
  }

  /**
   * A stop sign passed at speed is an infraction the police answer.
   *
   * It runs after the prop sweep, so a car that drives through a sign standing
   * ON the line (a seeded street, a test) reads `Ran a stop sign` rather than
   * `Stop knocked over`: the sign is the offence, the fallen sprite is scenery.
   * One sign, one stamp — `ranStops` is what keeps a car inside the radius for
   * several frames from committing the same offence on each of them.
   */
  private checkStopSigns(point: { lat: number; lon: number }, mph: number): void {
    const hit = ranStopSign(this.streetFurniture, point.lat, point.lon, mph, this.ranStops);
    if (!hit) {
      return;
    }
    this.ranStops.add(hit.id);
    this.lastInfractionMs = performance.now();
    this.showNotice(stopSignLine());
  }

  /**
   * The glass behind the car, from the cars the layer is drawing.
   *
   * It reads the PLACEMENTS rather than `vehicle3d.traffic`, so the mirror works
   * on a CPU rasteriser that draws no models — a rear-view mirror is a piece of
   * glass, not a vehicle. Throttled: sixty signal writes a second for a car
   * whose depth moved by centimetres is a redraw nobody can see.
   */
  private updateMirror(now: number): void {
    if (now - this.lastMirrorMs < MIRROR_TICK_MS) {
      return;
    }
    this.lastMirrorMs = now;
    const point = this.cityPoint();
    if (!point) {
      if (this.mirror().length) {
        this.mirror.set([]);
      }
      return;
    }
    this.mirror.set(
      mirrorView(this.roadPlacements(), point.lat, point.lon, point.bearing),
    );
  }

  /**
   * What comes out of a hydrant the car has just knocked over.
   *
   * A marker at the hydrant's own coordinate, animated with the Web Animations
   * API rather than a stylesheet: the node is built here, outside the template,
   * so it carries no Angular scoping attribute and a component rule would never
   * match it — the same reason the sign boards are styled inline. A jet with
   * droplets thrown off it, looping for the rest of the drive.
   */
  private spoutWater(prop: StreetFurniture): void {
    const map = this.cityMap;
    if (!map || !this.cityReady() || this.plumes.length >= HYDRANT_PLUMES_MAX) {
      return;
    }
    const element = document.createElement('div');
    element.style.cssText = 'position:relative;width:26px;height:72px;pointer-events:none;';
    const jet = document.createElement('div');
    jet.style.cssText =
      'position:absolute;left:50%;bottom:0;width:5px;height:58px;margin-left:-2.5px;' +
      'border-radius:3px 3px 0 0;transform-origin:bottom center;' +
      'background:linear-gradient(to top,rgba(125,211,252,.95),' +
      'rgba(224,242,254,.6) 55%,rgba(224,242,254,0));';
    element.appendChild(jet);
    jet.animate(
      [
        { transform: 'scaleY(0.86) scaleX(1)' },
        { transform: 'scaleY(1.04) scaleX(0.82)' },
        { transform: 'scaleY(0.86) scaleX(1)' },
      ],
      { duration: 820, iterations: Infinity, easing: 'ease-in-out' },
    );
    for (let index = 0; index < 5; index += 1) {
      const drop = document.createElement('span');
      const size = 3 + (index % 3);
      drop.style.cssText =
        `position:absolute;left:50%;bottom:34px;width:${size}px;height:${size}px;` +
        `margin-left:${-size / 2}px;border-radius:50%;background:#bae6fd;`;
      element.appendChild(drop);
      // Thrown outward as it rises, so the plume is a cone and not a column.
      const drift = (index % 2 === 0 ? 1 : -1) * (6 + index * 3);
      const rise = 26 + index * 7;
      drop.animate(
        [
          { transform: 'translate(0,0) scale(1)', opacity: 0.95 },
          { transform: `translate(${drift}px,${-rise}px) scale(0.4)`, opacity: 0 },
        ],
        {
          duration: 760 + index * 90,
          iterations: Infinity,
          delay: index * 130,
          easing: 'ease-out',
        },
      );
    }
    const puddle = document.createElement('div');
    puddle.style.cssText =
      'position:absolute;left:50%;bottom:0;width:22px;height:5px;margin-left:-11px;' +
      'border-radius:50%;background:rgba(56,189,248,.45);filter:blur(1px);';
    element.appendChild(puddle);
    const marker = new maplibregl.Marker({ element, anchor: 'bottom' })
      .setLngLat([prop.lon, prop.lat])
      .addTo(map);
    this.plumes.push(marker);
  }

  /** Every hydrant stops: a new street, a car left, or a map being torn down. */
  private clearPlumes(): void {
    for (const marker of this.plumes) {
      const element = marker.getElement();
      for (const animation of element.getAnimations({ subtree: true })) {
        animation.cancel();
      }
      marker.remove();
    }
    this.plumes.length = 0;
  }

  // A moving prop changes only the furniture source and hydrant instances.
  private refreshStreetProps(): number {
    const source = this.cityMap?.getSource(STREET_FURNITURE_SOURCE) as
      | maplibregl.GeoJSONSource
      | undefined;
    const standing = hydrantsFor(this.streetFurniture, this.knocked);
    // Only a box that DRAWS the bodies hides their sprites.
    const meshed = this.vehicle3d ? standing : [];
    this.hydrantInstances = meshed.map((item) => ({
      lat: item.lat,
      lon: item.lon,
      headingDeg: hydrantHeading(item.id),
    }));
    const furniture = streetFurnitureCollection(
      this.streetFurniture,
      this.knocked,
      this.propPoses,
      new Set(meshed.map((item) => item.id)),
    );
    source?.setData(furniture);
    // A hydrant that was knocked over changes what the 3D layer draws (its mesh
    // goes, its sprite comes back), and a custom layer repaints only when told.
    this.cityMap?.triggerRepaint();
    return furniture.features.length;
  }

  private refreshStreetDetails(): void {
    const furnitureCount = this.refreshStreetProps();
    const places = this.cityMap?.getSource(POI_SOURCE) as maplibregl.GeoJSONSource | undefined;
    const badges = poiCollection(this.pois(), this.poiLogos);
    places?.setData(badges);
    this.refreshSignage();
    this.refreshCivic();
    const streetTrees = this.cityMap?.getSource(STREET_TREE_SOURCE) as
      | maplibregl.GeoJSONSource
      | undefined;
    const canopy = treeCanopyCollection(this.streetFurniture);
    streetTrees?.setData(canopy);
    const green = this.cityMap?.getSource(GREEN_SOURCE) as maplibregl.GeoJSONSource | undefined;
    const parks = greenAreaCollection(this.green());
    green?.setData(parks);
    const trees = this.cityMap?.getSource(PARK_TREE_SOURCE) as maplibregl.GeoJSONSource | undefined;
    const parkTrees = parkTreeCollection(this.green());
    trees?.setData(parkTrees);
    const shelters = this.cityMap?.getSource(SHELTER_SOURCE) as maplibregl.GeoJSONSource | undefined;
    const stops = shelterCollection(this.shelters());
    shelters?.setData(stops);
    // MapLibre computes pitched tile coverage even for empty GeoJSON.
    // Re-enable a source's layers as soon as a street supplies features.
    const map = this.cityMap;
    if (map && this.cityReady()) {
      const counts = new Map<string, number>([
        [STREET_FURNITURE_SOURCE, furnitureCount],
        [POI_SOURCE, badges.features.length],
        [STREET_TREE_SOURCE, canopy.features.length],
        [GREEN_SOURCE, parks.features.length],
        [PARK_TREE_SOURCE, parkTrees.features.length],
        [SHELTER_SOURCE, stops.features.length],
        [CIVIC_SOURCE, this.civicData?.features.length ?? 0],
      ]);
      for (const id of map.getLayersOrder()) {
        const layer = map.getLayer(id);
        if (!layer?.source) continue;
        const count = counts.get(layer.source);
        if (count === undefined) continue;
        const hidden = map.getLayoutProperty(id, 'visibility') === 'none';
        if (hidden !== (count === 0)) map.setLayoutProperty(id, 'visibility', count ? 'visible' : 'none');
      }
    }
    this.refreshArenaScenery();
  }

  /**
   * Hand the map the painted footprints, and only when they changed.
   *
   * Called from every street re-read, so a new roam repaints the buildings it
   * found and a street with nothing civic in it CLEARS the layer rather than
   * leaving the previous corner's hospital standing.
   */
  private refreshCivic(): void {
    const data = civicBuildingCollection(this.pois());
    const key = JSON.stringify(data);
    const changed = key !== this.civicKey;
    this.civicData = data;
    this.civicKey = key;
    const source = this.cityMap?.getSource(CIVIC_SOURCE) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (source && changed) {
      source.setData(data);
    }
    if (this.cityMap) {
      this.noteCivicLayers(this.cityMap);
    }
  }

  /**
   * The free-for-all arena's props, rebuilt only when the room or route changes.
   *
   * Scenery is PAGE-GENERATED game furniture, not map data: `arenaSceneryCollection`
   * places bales, barrels, cones and pylons a fixed distance off the room's own
   * centre line, so nothing here claims a surveyed position. It is drawn only
   * while a room is online — a solo drive keeps the street exactly as surveyed —
   * and an empty collection clears it when the room is left, rather than leaving
   * bales standing on a road somebody then drives alone.
   */
  private refreshArenaScenery(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    const route = this.multiplayer.online() ? this.multiplayer.route() : [];
    const first = route[0];
    const last = route[route.length - 1];
    const key = first && last
      ? `${route.length}:${first.lat.toFixed(5)}:${first.lon.toFixed(5)}:${last.lat.toFixed(5)}:${last.lon.toFixed(5)}`
      : 'off';
    if (key === this.arenaKey && map.getSource(ARENA_SOURCE)) {
      return;
    }
    this.arenaKey = key;
    const data = arenaSceneryCollection(route, this.fallenProps);
    this.arenaProps = arenaPropsOf(data);
    const source = map.getSource(ARENA_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    this.addRoadMesh(map, ARENA_SOURCE, data);
    map.addLayer({
      id: ARENA_LAYER,
      type: 'fill-extrusion',
      source: ARENA_SOURCE,
      minzoom: 13,
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': 0.96,
        'fill-extrusion-vertical-gradient': true,
      },
    });
  }

  /**
   * Track every ball in flight, and turn what it did into scenery.
   *
   * The room reports where a ball IS, never where it went, so a path is two
   * snapshots and the segment between them is what a prop is priced against
   * (`ballPassesProp`). A ball the room stops reporting either hit a car — the
   * splat says so — or landed: a landing leaves a splash on the road, which is
   * COSMETIC and decides nothing about a hit the scoreboard never paid for.
   */
  private trackPaintShots(
    shots: readonly MultiplayerShot[],
    splats: readonly MultiplayerSplat[],
  ): void {
    const live = new Set<number>();
    for (const shot of shots) {
      if (!Number.isFinite(shot.lat) || !Number.isFinite(shot.lon)) {
        continue;
      }
      live.add(shot.id);
      const previous = this.shotTrail.get(shot.id);
      if (previous) {
        for (const prop of this.arenaProps) {
          if (!prop.knockable || this.fallenProps.has(prop.id)) {
            continue;
          }
          if (ballPassesProp(previous, shot, prop, ARENA.paintKnockM)) {
            this.selfImpactSound(shot.shooter);
            this.dropArenaProp(prop.id);
          }
        }
        // The road's traffic is the page's scenery, so a ball that reaches one
        // splats here instead of flying on through it: the ball is hidden and
        // the mark rides the car it hit (see `visibleSplats`).
        const traffic = this.vehicle3d?.traffic;
        if (
          traffic?.length &&
          !this.spentShots.has(shot.id) &&
          shot.altitude <= TRAFFIC_PAINT_ALT_M
        ) {
          const hit = traffic.find(
            (car) =>
              !car.police &&
              !!car.id &&
              ballPassesProp(previous, shot, car, TRAFFIC_HIT.radiusM),
          );
          if (hit?.id) {
            this.spentShots.add(shot.id);
            this.nextTrafficSplat += 1;
            this.trafficSplats.push({
              id: -this.nextTrafficSplat,
              shooter: shot.shooter,
              target: hit.id,
              lat: hit.lat,
              lon: hit.lon,
              atMs: Date.now(),
            });
            this.selfImpactSound(shot.shooter);
          }
        }
      }
      this.rememberShotPath(shot.id, shot.lat, shot.lon, shot.altitude);
      this.shotTrail.set(shot.id, {
        lat: shot.lat,
        lon: shot.lon,
        color: rgbCss(paintColorFor(shot.shooter)),
      });
    }
    for (const [id, at] of [...this.shotTrail]) {
      if (live.has(id)) {
        continue;
      }
      this.shotTrail.delete(id);
      this.shotPath.delete(id);
      this.spentShots.delete(id);
      // A splat within a car's width of the last fix is that ball's landing on
      // a car, which the room already draws; anything else fell on the street.
      // EITHER WAY the landing leaves paint on the road: the room clears a
      // splat after 50 ticks (2.5 s) and a hit that vanishes with it read as a
      // shot that missed (bench 2026-12-04). The decal is the mark that stays.
      if (splats.some((splat) => ballPassesProp(at, at, splat, 12))) {
        this.addPaintDecal(at.lat, at.lon, at.color);
        continue;
      }
      for (const prop of this.arenaProps) {
        if (
          prop.knockable &&
          !this.fallenProps.has(prop.id) &&
          ballPassesProp(at, at, prop, ARENA.paintDropM)
        ) {
          this.dropArenaProp(prop.id);
        }
      }
      this.addPaintDecal(at.lat, at.lon, at.color);
    }
  }

  /**
   * A paintball of THIS car breaking on the page's own scenery (a traffic car
   * or an arena prop). The room never sees those hits, so the pop is played
   * here; the room's own splats already sound through the splat effect.
   */
  private selfImpactSound(shooter: string): void {
    if (shooter !== this.multiplayer.playerId() || !this.soundOn()) {
      return;
    }
    const now = performance.now();
    if (now - this.lastSelfImpactSoundAt < SELF_IMPACT_SOUND_GAP_MS) {
      return;
    }
    this.lastSelfImpactSoundAt = now;
    this.engineSound.enable();
    this.engineSound.splat('hit');
  }

  /** Keep a ball's last few positions, which is what its tail is drawn from. */
  private rememberShotPath(id: number, lat: number, lon: number, altitude: number): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return;
    }
    const path = this.shotPath.get(id) ?? [];
    const height = Number.isFinite(altitude) ? altitude : 0;
    const last = path[path.length - 1];
    if (
      last &&
      Math.hypot(
        haversineMetres(last.lat, last.lon, lat, lon),
        height - last.altitude,
      ) < SHOT_PATH_MIN_METRES
    ) {
      return;
    }
    path.push({ lat, lon, altitude: height });
    if (path.length > SHOT_PATH_POINTS) {
      path.splice(0, path.length - SHOT_PATH_POINTS);
    }
    this.shotPath.set(id, path);
  }

  /** One splash on the road, capped and aged out. */
  private addPaintDecal(lat: number, lon: number, color: string): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return;
    }
    this.decals.push({ lat, lon, color, atMs: Date.now() });
    if (this.decals.length > PAINT_DECAL_MAX) {
      this.decals.splice(0, this.decals.length - PAINT_DECAL_MAX);
    }
    this.refreshPaintDecals();
  }

  /** Forget the splashes that have weathered away. */
  private prunePaintDecals(): void {
    const oldest = Date.now() - PAINT_DECAL_MS;
    this.decals = this.decals.filter((decal) => decal.atMs >= oldest);
  }

  /**
   * The road's paint, as a flat circle layer.
   *
   * A decal is a mark ON the asphalt, so it is a circle rather than anything
   * with height, and it is inserted below the route line so a splash sits under
   * the car instead of floating over it. `circle-blur` is what makes a dot read
   * as a spray rather than a badge.
   */
  private refreshPaintDecals(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    this.prunePaintDecals();
    const data: FeatureCollection<Point> = {
      type: 'FeatureCollection',
      features: this.decals.map((decal) => ({
        type: 'Feature',
        properties: { color: decal.color },
        geometry: { type: 'Point', coordinates: [decal.lon, decal.lat] },
      })),
    };
    const source = map.getSource(PAINT_DECAL_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    if (!this.decals.length) {
      return;
    }
    map.addSource(PAINT_DECAL_SOURCE, { type: 'geojson', data });
    const before = map.getLayer(CITY_ROUTE_LAYER)
      ? CITY_ROUTE_LAYER
      : map.getLayer('building-3d')
        ? 'building-3d'
        : undefined;
    map.addLayer(
      {
        id: PAINT_DECAL_LAYER,
        type: 'circle',
        source: PAINT_DECAL_SOURCE,
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 5, 16, 14, 18, 24, 20, 34],
          'circle-opacity': 0.82,
          'circle-blur': 0.25,
          // A wet rim: a plain dot reads as a badge on the road at the driving
          // zoom, while an edge of the same paint reads as a splash.
          'circle-stroke-width': 1.5,
          'circle-stroke-color': ['get', 'color'],
          'circle-stroke-opacity': 0.9,
        },
      },
      before,
    );
  }

  /**
   * Forget every mark a paintball made, for a street that is not this one.
   *
   * A mark belongs to the road it fell on, exactly like a knocked prop: carrying
   * either across a new route would paint somebody else's street.
   */
  private clearPaintMarks(): void {
    this.decals = [];
    this.shotTrail.clear();
    this.shotPath.clear();
    this.fallenProps.clear();
    this.arenaProps = [];
    if (this.arenaKey) {
      this.arenaKey = '';
      this.refreshArenaScenery();
    }
    this.refreshPaintDecals();
  }

  /** Knock one prop over: flattened and spread, because an extrusion cannot tilt. */
  private dropArenaProp(id: string): void {
    if (!id || this.fallenProps.has(id)) {
      return;
    }
    const prop = this.arenaProps.find((entry) => entry.id === id);
    if (!prop?.knockable) {
      return;
    }
    this.fallenProps.add(id);
    // The key is what stops a tick rebuilding the layer; a fallen prop is a
    // reason to rebuild it, so it is cleared here rather than compared.
    this.arenaKey = '';
    this.refreshArenaScenery();
  }

  /**
   * The road under the car and the pavements beside it.
   *
   * PAGE-GENERATED, like the arena props: the route is a sequence of pictures,
   * not a kerb line, so the carriageway is a flat band and the pavements are
   * strips laid `SIDEWALK.innerM` off its centre — an approximation the page
   * owns rather than a surveyed footway. The band exists because the basemap's
   * own road lines draw nothing at this camera (see `carriagewayCollection`).
   * Both are rebuilt only when the route changes, and an empty route clears
   * them; `sidewalkKey` is the route's own key, shared by the pair.
   */
  private refreshSidewalks(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    const route = this.sequence().map((point) => ({ lat: point.lat, lon: point.lon }));
    const first = route[0];
    const last = route[route.length - 1];
    const key =
      first && last
        ? `${route.length}:${first.lat.toFixed(5)}:${first.lon.toFixed(5)}:${last.lat.toFixed(5)}:${last.lon.toFixed(5)}`
        : 'off';
    if (key === this.sidewalkKey && map.getSource(SIDEWALK_SOURCE)) {
      return;
    }
    this.sidewalkKey = key;
    const data = sidewalkCollection(route);
    const beforeBuildings = map.getLayer('building-3d') ? 'building-3d' : undefined;
    // The road first, so the kerbs sit on top of it: a flat band under raised
    // strips is a street, and its surface is the way's own class rather than a
    // guess (`roadKindOf` on the first segment the roam or the save carried).
    const surface = roadKindOf(this.roamSegments()[0]?.highway);
    const band = carriagewayCollection(route, surface);
    const bandSource = map.getSource(CARRIAGEWAY_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (bandSource) {
      bandSource.setData(band);
    } else {
      this.addRoadMesh(map, CARRIAGEWAY_SOURCE, band);
      map.addLayer(
        {
          id: CARRIAGEWAY_LAYER,
          type: 'fill',
          source: CARRIAGEWAY_SOURCE,
          minzoom: 13,
          paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 1, 'fill-antialias': false },
        },
        beforeBuildings,
      );
    }
    const texture = ROAD_SURFACE[surface].image;
    if (texture && !map.hasImage(texture)) {
      map.addImage(texture, roadGrainImage(surface === 'concrete' ? 'concrete' : 'asphalt', this.timeOfDay()));
    }
    map.setPaintProperty(CARRIAGEWAY_LAYER, 'fill-pattern', texture ?? undefined);
    const wear = roadWearCollection(route);
    const wearSource = map.getSource(ROAD_WEAR) as maplibregl.GeoJSONSource | undefined;
    if (wearSource) {
      wearSource.setData(wear);
    } else {
      this.addRoadMesh(map, ROAD_WEAR, wear);
      map.addLayer({
        id: ROAD_WEAR, type: 'fill', source: ROAD_WEAR, minzoom: 16,
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': ['get', 'opacity'], 'fill-antialias': false },
      }, beforeBuildings);
    }
    // The lane line, priced in metres (see `laneMarkingCollection`): at the
    // speed this page is driven the dashes going past are most of what makes a
    // street read as fast, and a band of flat grey with no marking reads as a
    // plaza. It sits on the band and under the kerbs' extrusions.
    const marks = laneMarkingCollection(route);
    const markSource = map.getSource(LANE_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (markSource) {
      markSource.setData(marks);
    } else {
      this.addRoadMesh(map, LANE_SOURCE, marks);
      map.addLayer(
        {
          id: LANE_LAYER,
          type: 'line',
          source: LANE_SOURCE,
          minzoom: 15,
          layout: { 'line-cap': 'butt' },
          paint: {
            'line-color': LANE_MARKING.color,
            'line-opacity': 0.85,
            // The PAINT is 0.12 m, which is under a pixel from the chase
            // camera; the layer's width is a screen width for that reason.
            'line-width': ['interpolate', ['linear'], ['zoom'], 15, 1, 18, 2.2, 21.5, 4],
          },
        },
        beforeBuildings,
      );
    }
    const source = map.getSource(SIDEWALK_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    this.addRoadMesh(map, SIDEWALK_SOURCE, data);
    map.addLayer(
      {
        id: SIDEWALK_LAYER,
        type: 'fill-extrusion',
        source: SIDEWALK_SOURCE,
        minzoom: 14,
        paint: {
          'fill-extrusion-color': ['get', 'color'],
          'fill-extrusion-height': ['get', 'height'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-opacity': 1,
        },
      },
      beforeBuildings,
    );
  }

  /** The sequence as the line under the car, drawn once and then re-set. */
  private refreshCityRoute(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    this.retuneTerrain(map);
    this.refreshSidewalks();
    const route = routeLine(this.sequence());
    if (!route) {
      const existing = map.getSource(CITY_ROUTE_SOURCE);
      if (existing) {
        (existing as maplibregl.GeoJSONSource).setData({
          type: 'FeatureCollection',
          features: [],
        });
      }
      return;
    }
    const existing = map.getSource(CITY_ROUTE_SOURCE);
    if (existing) {
      (existing as maplibregl.GeoJSONSource).setData(route);
      // The line already exists, so the race marking is re-applied here too: a
      // race that starts on a street already loaded takes this path, and the
      // gates would otherwise wait for a round change to appear.
      this.refreshRaceGates();
      return;
    }
    this.addRoadMesh(map, CITY_ROUTE_SOURCE, route);
    const layer: maplibregl.LineLayerSpecification = {
      id: CITY_ROUTE_LAYER,
      type: 'line',
      source: CITY_ROUTE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#38bdf8', 'line-width': 4, 'line-opacity': 0.75 },
    };
    const firstLabel = map.getStyle().layers?.find((entry) => entry.type === 'symbol')?.id;
    if (!map.getLayer(CITY_SURFACE_LAYER)) {
      // A band UNDER the line, because the road the car is on is the thing the
      // weather changes: at 0 opacity it costs a dry hour nothing, and a wet one
      // gets a street that reads as wet rather than a blue line on grey.
      map.addLayer(
        {
          id: CITY_SURFACE_LAYER,
          type: 'line',
          source: CITY_ROUTE_SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#38bdf8',
            'line-width': ['interpolate', ['linear'], ['zoom'], 14, 10, 18, 26],
            'line-opacity': 0,
            'line-blur': 3,
          },
        },
        firstLabel,
      );
    }
    map.addLayer(layer, firstLabel);
    this.paintRoad(map);
    this.refreshRaceGates();
  }

  /**
   * The race's route and its gates, drawn on the street.
   *
   * A race is three laps of a loop the room counts in five gates, and nothing on
   * the map said where the loop or the gates were: a driver could hold the
   * throttle for half a minute and still read "lap 0" with no way to tell a
   * clean run from a lost one. The line is the street's own (`city-route-line`),
   * recoloured while a race is live, and the gates are the room's own indices
   * (`checkpointIndices`) so a marker sits where the room credits a gate.
   *
   * The source is added ONCE and then only re-set: a removed GeoJSON source
   * re-fetches nothing but re-adds two layers, and this runs on every route and
   * round change.
   */
  private refreshRaceGates(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    const live = this.raceLive();
    const data = {
      type: 'FeatureCollection' as const,
      features: live ? raceGateFeatures(this.multiplayer.route()) : [],
    };
    const source = map.getSource(RACE_GATE_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data as unknown as GeoJSON.GeoJSON);
    } else {
      this.addRoadMesh(map, RACE_GATE_SOURCE, data as unknown as GeoJSON.GeoJSON);
      map.addLayer({
        id: RACE_GATE_LAYER,
        type: 'circle',
        source: RACE_GATE_SOURCE,
        paint: {
          // A gate is a place on the road, so it grows with the camera: the
          // driving view is zoom ~21.7, where a stop at 18 would clamp to 9 px
          // (about 2 m) and read as a speck at the horizon.
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 5, 18, 9, 21, 15],
          'circle-color': ['case', ['get', 'start'], '#22c55e', '#fbbf24'],
          'circle-stroke-color': '#0b1220',
          'circle-stroke-width': 2,
        },
      });
      map.addLayer({
        id: RACE_GATE_LABEL_LAYER,
        type: 'symbol',
        source: RACE_GATE_SOURCE,
        layout: {
          'text-field': ['get', 'label'],
          'text-size': 12,
          'text-font': ['Noto Sans Regular'],
          'text-allow-overlap': true,
        },
        paint: {
          'text-color': '#0b1220',
          'text-halo-color': '#fde68a',
          'text-halo-width': 2,
        },
      });
    }
    if (map.getLayer(CITY_ROUTE_LAYER)) {
      map.setPaintProperty(CITY_ROUTE_LAYER, 'line-color', live ? '#fbbf24' : '#38bdf8');
      map.setPaintProperty(CITY_ROUTE_LAYER, 'line-width', live ? 7 : 4);
      map.setPaintProperty(CITY_ROUTE_LAYER, 'line-opacity', live ? 0.95 :
        ['interpolate', ['linear'], ['zoom'], 17, 0.75, 20, 0.12]);
      // The line has to sit ABOVE the page's own carriageway band, or nothing
      // draws it. `city-route-line` is added before the first SYMBOL layer
      // (index 61 in OpenFreeMap's `liberty`), while `drive-carriageway-fill`
      // and the lane dashes are inserted before `building-3d` (index 84) — so
      // the opaque band covered the line, and a live race's gold marking was
      // invisible on the street while the read-back said `#fbbf24`. MEASURED
      // on 0.2.1025: the solo control and the race frame carried the same gold
      // pixel count in the road band. Just under the buildings is above the
      // band, the lane and the kerbs and still under every wall.
      map.moveLayer(
        CITY_ROUTE_LAYER,
        map.getLayer(BASEMAP_BUILDING_LAYER) ? BASEMAP_BUILDING_LAYER : undefined,
      );
    }
    // Read the marking back off the style, the same discipline `data-ground`
    // and `data-civic` follow: a paint call that a later read overwrote is
    // invisible in a screenshot of a night street, and this is the fact a live
    // check can measure.
    const colour = map.getLayer(CITY_ROUTE_LAYER)
      ? map.getPaintProperty(CITY_ROUTE_LAYER, 'line-color')
      : null;
    this.raceRoutePaint.set(typeof colour === 'string' ? colour : '');
    this.raceGateCount.set(data.features.length);
  }

  /**
   * One frame of the camera: the car's own point, the street's own bearing, and
   * whichever of the two views is picked — a chase over the roof, or a hood
   * aimed at the road just ahead.
   */
  private lastCityPaint = 0;
  /**
   * The last aim the map was given, so a parked car stops re-aiming it.
   *
   * `jumpTo` used to run on EVERY frame for as long as a drive was open, which
   * told MapLibre the camera moved sixty times a second while the tiles for that
   * camera were still arriving. MEASURED on this bench (2026-12-05, a seeded
   * roam, the same corner twice on one page): the second drive drew the coarse
   * beach polygon over the whole street — BOTH bands 100 % sand at luminance 181
   * — for thirty seconds and never refined, while a fresh page at the same point
   * drew the 48.4 % shore in 1.2 s. A frame whose aim has not changed has
   * nothing to tell the map, so this is where that stops being said.
   */
  private lastAim = '';
  /**
   * The framing the last painted frame used: `zoom/pitch/stageHeight`.
   *
   * A camera that aimed at a box which is not the one on screen is invisible
   * from the picture alone (the map still draws, just from further out), and
   * the HUD is where a live check can read it: `data-camera`.
   */
  readonly cameraFrame = signal('');
  /** The 3D car layer, or null while it is not wanted or not buildable. */
  private vehicle3d: Vehicle3dState | null = null;
  /**
   * Cars drawn at full detail and at the box tier, this frame.
   *
   * The LOD is a decision that has to be visible from outside — a change that
   * silently drew every car as five boxes would look right in a screenshot and
   * be wrong in a race — so the counts are published, not just used.
   */
  private lodDetail = 0;
  private lodSimple = 0;
  /** What the model layer cost, for `/perf` and the live probe. */
  readonly modelPerf = signal<{
    ms: number;
    detail: number;
    simple: number;
    triangles: number;
  } | null>(null);
  private perfPublishMs = 0;
  /** The lobby's `/status` poll, while this page is deciding whether to join. */
  private roomPreviewTimer: ReturnType<typeof setInterval> | null = null;
  /** The map's terrain height at a rounded point, recent enough to reuse. */
  private readonly groundCache = new Map<string, { metres: number; at: number }>();
  /**
   * Whether this renderer draws with the CPU.
   *
   * `null` is "not asked yet" and is deliberately distinct from `false`: a
   * driver that will not name itself is not evidence of software, so the models
   * stay. Measured on this box (2026-12-02): the DEFAULT Chromium path answers
   * `SwiftShader`, while `--use-angle=vulkan --enable-gpu` answers
   * `ANGLE (Intel, Vulkan 1.4.305 (Intel(R) UHD Graphics 630 ...))` — the GPU is
   * really there, it is just not what an unconfigured browser picks.
   */
  private softwareWebgl: boolean | null = null;

  private slowDriveMs = 0;
  private cruiseRecoveryMs = 0;
  private reducedWorldResolution = false;

  /** Count sustained pressure during acceleration too. Use the animation
   * clock rather than callback arrival jitter to identify missed frames.
   * Cap each contribution so a lone upload cannot resize the canvas. */
  private tuneWorldResolution(map: maplibregl.Map, elapsed: number): void {
    if (elapsed <= 0 || elapsed > 250) return;
    const speed = Math.abs(this.speed());
    if (!this.reducedWorldResolution) {
      // A stationary multiplayer view still draws the entire moving room.
      this.slowDriveMs = speed >= 12 || this.multiplayer.online()
        ? Math.max(0, this.slowDriveMs + (elapsed > 21 ? Math.min(elapsed, 40) : -.5 * elapsed))
        : 0;
      if (this.slowDriveMs < 420) return;
    } else {
      this.cruiseRecoveryMs = elapsed < 21
        ? this.cruiseRecoveryMs + elapsed : 0;
      if (this.cruiseRecoveryMs < 8000) return;
    }
    this.reducedWorldResolution = !this.reducedWorldResolution;
    this.slowDriveMs = this.cruiseRecoveryMs = 0;
    const native = Math.min(window.devicePixelRatio, 1.5);
    map.setPixelRatio(this.reducedWorldResolution ? Math.min(1, native * .8) : native);
  }

  private paintCity(force = false): void {
    const map = this.cityMap;
    const point = this.cityPoint();
    if (!map || !point || !this.cityReady()) {
      return;
    }

    const now = performance.now();
    if (!force && now - this.lastCityPaint < CITY_PAINT_MIN_MS) {
      return;
    }
    this.lastCityPaint = now;
    // The road's traffic is on its own clock, and this is the frame that draws
    // it: refreshing here is what keeps a car from stepping while the page is
    // painting sixty frames a second (`tickTraffic` covers a parked one).
    // A SOLO street draws its traffic through the same layer a room does, and
    // that layer is created by `paintMultiplayer` — which a solo drive never
    // reaches (there is no snapshot and no room tick). Without this the HUD
    // counted "13 vehicles" over a street with none on it, because
    // `tickTraffic` returns before placing anything while `vehicle3d` is null
    // (bench 2026-12-04).
    if (!map.getSource(MULTIPLAYER_SOURCE)) {
      this.paintMultiplayer();
    }
    // layoutWorld also paints the traffic with the room's interpolated pose.
    if (force) this.setVehicleTraffic(this.roadPlacements());
    if (this.pilotActive() || this.inspectView) {
      this.wallsNear(map, point.lat, point.lon, now);
    }
    if (this.inspectView) {
      this.aimInspection(map, point, now);
      return;
    }
    // The climb is a ZOOM OUT and a tip towards a plan view, so a person can rise
    // over the street with Up and come back down onto it with Down.
    // Reading layout after a HUD update can force a synchronous reflow.
    // The map's resize observer already keeps its backing buffer in sync.
    const stage = Math.round(map.getCanvas().height / map.getPixelRatio());
    // A flier's camera rides ITS height; a car's rides the view height Up and
    // Down move. Both are a zoom-out and a tip toward a plan view, never a
    // camera placed at an altitude (see the note below).
    const view = this.pilotActive()
      ? flightCameraView(this.flightAltitude(), stage, this.flightPitch())
      : cityCameraView('hood', this.viewAltitude(), stage);
    // What this frame actually aimed at, on the HUD beside the pose: "the map
    // zoomed out on its own" is answered by a number instead of a probe (bench
    // 2026-12-05: a beach band read 1.0 sand and the framing had fallen to the
    // zoom floor, which no surface said). Written only on a CHANGE, so the
    // frame loop does not re-check the page sixty times a second.
    const framing = `${view.zoom.toFixed(2)}/${Math.round(view.pitch)}/${Math.round(stage)}`;
    if (this.cameraFrame() !== framing) {
      this.cameraFrame.set(framing);
    }
    // A free look turns the COMPASS, never the car: the centre and the aim are
    // still the road's, and the zoom is the driving view's own — derived from
    // the stage (see `eyeZoom`), so a look keeps the driving view's height
    // instead of borrowing a drone's. Tipping DOWN raises the eye, which is the
    // geometry of a camera aimed at the road ahead, not a second framing.
    const look = this.lookActive()
      ? lookCamera(point, this.lookYaw(), this.lookPitch())
      : null;
    // BOTH views AIM the map; neither places the camera by ALTITUDE.
    //
    // `calculateCameraOptionsFromCameraLngLatAltRotation` measures the height it
    // is given against the MAP's own baseline (`transform.elevation`, which is
    // 0 here), so handing it a terrain height above sea level put the camera
    // ~400 m over Zurich looking down at the canton: tiles topped out at z14
    // against a z19 view and no street was on screen (bench 2026-11-30, and a
    // standalone lab confirmed it — 409.8 m answered zoom 14.8, 1.8 m answered
    // 22.63, and the baseline really is 0). A hood view is not a second way of
    // placing a camera: it is the same aim at a closer zoom and a lower point
    // on the road, which is what this drive already trusts.
    const aimBearing = look?.bearing ?? point.bearing;
    const aimPitch = look?.pitch ?? view.pitch;
    const reach = cameraGroundReach(point.lat, view.zoom, aimPitch, stage, map.getVerticalFieldOfView());
    // Anchor the road camera to the car even when zoom is capped, the driver
    // looks sideways or the latitude changes the ground scale.
    const center = this.pilotActive()
      ? cameraCenter(point, view)
      : offsetPoint(point.lat, point.lon, Math.min(view.lookAheadM, reach - 4), aimBearing);
    // A camera 4 m off the road can stand INSIDE a building when the car turns
    // a corner: at this tilt the eye is a couple of metres behind the car, and
    // a facade there fills half the frame (bench 2026-12-11, a right turn at a
    // junction). The eye's ground point follows from the eye height and the
    // tilt, so the page tests it against the footprints it already caches and
    // walks the aim forward until the eye is on the street again.
    const aimCenter = this.clearCameraCenter(map, center, aimBearing, reach, now);
    // Seven decimals is ~1 cm. Six was ~11 cm, which at the hood camera's
    // ~0.04 m per pixel is a three-pixel step — so below about 7 mph the aim
    // only changed every few frames and the whole street advanced in little
    // jumps. The string is still the guard against a redundant `jumpTo`: a
    // parked car's pose does not change at all, so the aim is identical.
    const aim = [
      aimCenter.lat.toFixed(7),
      aimCenter.lon.toFixed(7),
      aimBearing.toFixed(2),
      aimPitch.toFixed(1),
      view.zoom.toFixed(3),
    ].join(',');
    // Nothing moved: the map already holds this aim, and telling it again is a
    // transform update per frame while its own tiles are still landing (see
    // `lastAim`).
    if (!force && aim === this.lastAim) {
      return;
    }
    this.lastAim = aim;
    map.jumpTo({
      center: [aimCenter.lon, aimCenter.lat],
      bearing: aimBearing,
      pitch: aimPitch,
      zoom: view.zoom,
    });
  }

  /**
   * The inspection camera: a slow orbit around the nearest model, close enough
   * to see it.
   *
   * The subject is the room's foe when one is up, else the first player, else
   * the nearest traffic car — so a solo street can be inspected too. A monster
   * is 30 m tall and a car is 4.6 m long, which is why the radius and the eye
   * height are priced per subject instead of fixed.
   */
  private aimInspection(
    map: maplibregl.Map,
    point: { lat: number; lon: number },
    now: number,
  ): void {
    const foe = this.vehicle3d?.foe ?? null;
    const player = this.vehicle3d?.players[0] ?? null;
    // A cruiser's livery is nearly black by design, so a model check wants an
    // ordinary car when the street has one.
    const traffic =
      this.vehicle3d?.traffic.find((car) => !car.police) ?? this.vehicle3d?.traffic[0] ?? null;
    const subject = foe ?? player ?? traffic ?? point;
    // A car is 4.6 m long and a monster 30 m tall, so the zoom and the pitch are
    // priced per subject. The car's zoom is CAPPED near z19, and that is a
    // measurement rather than taste: mercator positions are float32 inside the
    // custom layer, where one step is ~0.4 m, so at z21 a 4.6 m model splits
    // into a crumpled handful of triangles while the same mesh renders as a
    // saloon at this scale. A 30 m monster has thirty steps across it and reads
    // fine far closer in.
    const zoom = foe ? 19.2 : 22;
    const pitch = foe ? 18 : 32;
    const bearing = (now / 24) % 360;
    map.jumpTo({
      center: [subject.lon, subject.lat],
      bearing,
      pitch,
      zoom,
    });
    // The driving camera records where it last aimed; an inspection frame must
    // not leave that stale and snap the view back when the flag goes away.
    this.lastAim = '';
  }

  /**
   * Whether the room's car is about to enter a building.
   *
   * A room's authority is a route, a tick and an input frame — no map data — so
   * the buildings are tested HERE, against the same rendered extrusions the
   * solo drive stops at, and the answer travels in the input frame as `wall`.
   * The room resolves the impact using its own velocity and the surface normal.
   *
   * Sweep along the travel direction far enough to cover snapshot age and
   * network delay. Ignore existing overlaps so a trapped car can escape.
   */
  private roomWallAhead(now: number): boolean | MultiplayerInput['wallContact'] {
    const map = this.cityMap;
    const latest = this.selfTrack.latest();
    if (
      !map ||
      !latest ||
      !this.cityReady() ||
      !this.collisionLayers.length ||
      this.roomFlying()
    ) {
      return false;
    }
    const lateral = latest.lateralMps ?? 0;
    const forward = latest.speedMph * DRIVE.mphToMetresPerSec;
    const heading = latest.bearing + (forward === 0 && lateral === 0 && this.brake()
      ? 180
      : Math.atan2(lateral, forward) * 180 / Math.PI);
    const mps = Math.hypot(forward, lateral);
    const lead = Math.min(0.4, Math.max(0, now - latest.atMs) / 1000 + 0.15);
    const aheadM = Math.max(0.15, mps * lead);
    try {
      // Reject distant walls once per sweep instead of at each body sample.
      const radius = aheadM + CAR_BODY.halfLengthM + CAR_BODY.halfWidthM + 1;
      const dy = radius / 110000;
      const dx = dy / Math.cos(latest.lat * Math.PI / 180);
      const walls = this.wallsNear(map, latest.lat, latest.lon, now).filter(wall =>
        wall.maxLon >= latest.lon - dx && wall.minLon <= latest.lon + dx &&
        wall.maxLat >= latest.lat - dy && wall.minLat <= latest.lat + dy);
      if (!walls.length) return false;
      const inside = (point: { lat: number; lon: number }): boolean =>
        this.insideWalls(walls, point.lon, point.lat);
      const here = carBodyPoints(latest.lat, latest.lon, latest.bearing);
      const insideNow = here.filter(inside).length;
      const stops = sweepStops(aheadM);
      for (let i = 1; i <= stops; i++) {
        const next = offsetPoint(latest.lat, latest.lon, aheadM * i / stops, heading);
        const body = carBodyPoints(next.lat, next.lon, latest.bearing);
        const hits = body.filter(inside);
        if (!wallRefusesStep(insideNow, hits.length)) continue;
        const normal = opposingNormal(
          hits.map(hit => nearestWallNormal(walls, hit.lon, hit.lat,
            (lon, lat) => this.insideWalls(walls, lon, lat))),
          { x: Math.sin(heading * Math.PI / 180), y: Math.cos(heading * Math.PI / 180) },
        );
        if (!normal) return true;
        const { nx, ny, distanceM } = normal;
        const contact = offsetPoint(next.lat, next.lon, distanceM, Math.atan2(nx, ny) * 180 / Math.PI);
        return { ...contact, nx, ny };
      }
      return false;
    } catch {
      // A tile mid-refresh is not a wall; the next frame asks again.
      return false;
    }
  }

  /**
   * The footprints around the car, read from the tile sources and cached.
   *
   * `querySourceFeatures` is not tied to the camera, so it sees the same walls
   * from the 85° hood view as from a plan view. It is rebuilt when the car has
   * left the middle of the cache, or when tiles have arrived since (and not more
   * often than every half second), and is dropped whenever the layers change.
   */
  private wallsNear(map: maplibregl.Map, lat: number, lon: number, now: number): CollisionWall[] {
    const cache = this.wallCache;
    let relocating = false;
    if (cache) {
      const distance = haversineMetres(cache.lat, cache.lon, lat, lon);
      const drifted = distance > WALL_CACHE_REFRESH_M;
      // A lap reset moves the car before the camera. Recheck coverage once
      // MapLibre has selected the destination tiles, including cached ones.
      if (distance > WALL_CACHE_RADIUS_M) {
        relocating = true;
        // Keep collision checks live but discard lighting jobs anchored to
        // the old lap. Rebuild only after the destination is on screen.
        this.cancelLighting();
        map.once('render', () => {
          if (this.cityMap !== map) return;
          this.wallFootprints.clear();
          this.wallCache = null;
          this.lightingAnchor = undefined;
        });
      }
      // Returning to cached tiles can change coverage without a source event.
      if (drifted) this.wallFootprints.clear();
      const stale = this.wallsDirty && now - cache.atMs > WALL_CACHE_MIN_MS;
      const lightingDue = this.lightingAnchor && (this.lightingAnchor.hour !== this.timeOfDay() ||
        (this.newBuildingTiles && now - this.lightingAnchor.atMs > 1200));
      if (!drifted && !stale && !lightingDue) {
        return cache.walls;
      }
    }
    this.wallsDirty = false;
    const hour = this.timeOfDay();
    const margin = SHADOW_RADIUS_M / 111320;
    const width = margin / Math.cos(lat * Math.PI / 180);
    // Prepare about two seconds of extra detail ahead at highway speed.
    // Collision checks stay centred on the actual vehicle.
    const lead = clamp((Math.abs(this.speed()) - 25) * .95, 0, 90);
    const focus = lead ? offsetPoint(lat, lon, lead, this.driveBearing()) : {lat, lon};
    const anchor = this.lightingAnchor;
    const casters: WallFootprint[] | null = !relocating && (!anchor || anchor.hour !== hour ||
      haversineMetres(anchor.lat, anchor.lon, focus.lat, focus.lon) > 100 ||
      (this.newBuildingTiles && now - anchor.atMs > 1200))
      ? [] : null;
    const shadowBounds = {
      minLon: focus.lon-width, maxLon: focus.lon+width,
      minLat: focus.lat-margin, maxLat: focus.lat+margin,
    };
    const walls: CollisionWall[] = [];
    const seen = new Set<string>();
    const north = offsetPoint(lat, lon, WALL_CACHE_RADIUS_M, 0);
    const east = offsetPoint(lat, lon, WALL_CACHE_RADIUS_M, 90);
    const south = offsetPoint(lat, lon, WALL_CACHE_RADIUS_M, 180);
    const west = offsetPoint(lat, lon, WALL_CACHE_RADIUS_M, 270);
    const near = {
      minLon: west.lon,
      maxLon: east.lon,
      minLat: south.lat,
      maxLat: north.lat,
    };
    for (const id of this.collisionLayers) {
      const layer = map.getLayer(id) as unknown as
        | { source?: string; sourceLayer?: string }
        | undefined;
      if (!layer?.source) {
        continue;
      }
      // A roof cap repeats the wall under it, and a layer the page has hidden
      // (the basemap's own walls while Overture's stand in) is not solid.
      if (id.includes('roof') || map.getLayoutProperty(id, 'visibility') === 'none') {
        continue;
      }
      if (map.getPaintProperty(id, 'fill-extrusion-opacity') === 0) {
        continue;
      }
      // The four material layers partition the cap's original footprint
      // filter. Read the union once, before the split into materials.
      const basemap = id === BASEMAP_BUILDING_LAYER || id === FACADE_VARIETY_LAYER_ID ||
        id.startsWith('drive-facade-');
      const filter = map.getFilter(basemap && map.getLayer(BASEMAP_ROOF_LAYER) ? BASEMAP_ROOF_LAYER : id) ?? undefined;
      const key = `${layer.source}|${layer.sourceLayer ?? ''}|${JSON.stringify(filter ?? null)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      let byFilter = this.wallFootprints.get(layer.source);
      if (!byFilter) {
        byFilter = new Map();
        this.wallFootprints.set(layer.source, byFilter);
      }
      let footprints = byFilter.get(key);
      if (!footprints) {
        let features: ReturnType<maplibregl.Map['querySourceFeatures']>;
        try {
          features = map.querySourceFeatures(layer.source, { sourceLayer: layer.sourceLayer, filter });
        } catch {
          try {
            features = map.querySourceFeatures(layer.source, { sourceLayer: layer.sourceLayer });
          } catch {
            continue;
          }
        }
        footprints = [];
        // Geometry is a lazy vector-tile decode. Reuse the neighbouring
        // tiles' polygons when just one new tile enters the camera.
        const visited = new Set<string>();
        const fresh = new Map<string, WallFootprint[]>();
        for (const feature of features) {
          const tile = (feature as {tile?: {z:number; x:number; y:number}}).tile;
          let batch: WallFootprint[] | undefined;
          if (tile && layer.source === SKYLINE_SOURCE) {
            const tileId = `${tile.z}/${tile.x}/${tile.y}`;
            const cached = this.skylineFootprints.get(tileId);
            if (cached) {
              if (!visited.has(tileId)) {
                visited.add(tileId);
                for (const wall of cached) footprints.push(wall);
              }
              continue;
            }
            batch = fresh.get(tileId);
            if (!batch) {
              batch = [];
              fresh.set(tileId, batch);
            }
          }
          const bounds = batch && tile ? skylineBounds(feature, tile) : null;
          const extent = bounds ?? wallExtent(feature.geometry);
          if (extent) {
            const wall = {
              ...extent, properties: feature.properties ?? {},
              get geometry() { return feature.geometry; },
            };
            footprints.push(wall);
            batch?.push(wall);
          }
        }
        for (const [tileId, batch] of fresh) {
          this.skylineFootprints.set(tileId, batch);
          const limit = this.reducedWorldResolution ? 12 : 32;
          while (this.skylineFootprints.size > limit) {
            const oldest = this.skylineFootprints.keys().next();
            if (oldest.done) break;
            this.skylineFootprints.delete(oldest.value);
          }
        }
        byFilter.set(key, footprints);
      }
      const building = basemap || id === OVERTURE_BUILDING_LAYER;
      for (const extent of footprints) {
        if (casters && building && extent.maxLon >= shadowBounds.minLon && extent.minLon <= shadowBounds.maxLon &&
            extent.maxLat >= shadowBounds.minLat && extent.minLat <= shadowBounds.maxLat) {
          casters.push(extent);
        }
        if (
          extent.maxLon < near.minLon ||
          extent.minLon > near.maxLon ||
          extent.maxLat < near.minLat ||
          extent.minLat > near.maxLat
        ) {
          continue;
        }
        walls.push(extent);
      }
    }
    this.wallCache = { lat, lon, atMs: now, walls };
    if (casters && map.getLayer(BASEMAP_BUILDING_LAYER)) {
      this.lightingAnchor = {...focus, hour, atMs: now};
      this.newBuildingTiles = false;
      this.updateBuildingDetails(map, casters, focus.lon, focus.lat, shadowBounds);
    }
    return walls;
  }

  private shadowOpacity(): number {
    return this.timeOfDay() === 'night' ? 0.12 : this.timeOfDay() === 'dusk' ? 0.32 : 0.38;
  }

  private lightingAnchor?: { lat: number; lon: number; hour: TimeOfDay; atMs: number };
  private newBuildingTiles = false;
  private lightingFrame = 0;
  private pendingLighting?: () => void;
  private lightingUrl?: string;
  private vehicleShade?: ReturnType<typeof buildingLighting>['vehicleShade'];
  private shadedCars = 0;

  private cancelLighting(): void {
    cancelAnimationFrame(this.lightingFrame);
    this.lightingFrame = 0;
    this.pendingLighting = undefined;
  }

  private *prepareBuildingLighting(
    casters: WallFootprint[], lon: number, lat: number, hour: TimeOfDay,
    {minLon, maxLon, minLat, maxLat}: Omit<CollisionWall, 'geometry'>,
  ) {
    const shadows = shadowBuilder(lat, hour);
    for (const wall of casters) {
      shadows.add(wall.geometry, wall.properties);
      yield;
    }
    const lighting = yield* buildingLightingSteps(shadows.buildings, lon, lat, hour);
    // Build the silhouette incrementally, leaving the live texture intact.
    const mask = new Path2D();
    const scaleX = SHADOW_MASK_SIZE / (maxLon - minLon);
    const scaleY = SHADOW_MASK_SIZE / (maxLat - minLat);
    for (const points of shadows.quads) {
      for (let i = 0; i < points.length; i++) {
        const x = (points[i][0] - minLon) * scaleX;
        const y = (maxLat - points[i][1]) * scaleY;
        if (i === 0) mask.moveTo(x, y);
        else mask.lineTo(x, y);
      }
      mask.closePath();
      yield;
    }
    // MapLibre clones the entire object graph synchronously on setData.
    // Encode dense districts in the existing frame budget so its worker
    // can fetch and parse a single blob instead.
    const features = lighting.data.features;
    let blob: Blob | undefined;
    if (features.length >= 256) {
      const chunks = ['{"type":"FeatureCollection","features":['];
      for (let i = 0; i < features.length; i += 64) {
        if (i) chunks.push(',');
        chunks.push(JSON.stringify(features.slice(i, i + 64)).slice(1, -1));
        yield;
      }
      chunks.push(']}');
      blob = new Blob(chunks, { type: 'application/json' });
      // The blob owns the worker payload now. The shade sampler only needs
      // the shadow bins, so let the polygon arrays go before the upload.
      features.length = 0;
    }
    return {mask, lighting, blob};
  }

  private updateBuildingDetails(
    map: maplibregl.Map, casters: WallFootprint[], lon: number, lat: number,
    bounds: Omit<CollisionWall, 'geometry'>,
  ): void {
    const hour = this.timeOfDay();
    // Never block a collision step on roof tessellation. Keep the previous
    // lighting live while the next district is built in short frame slices.
    const steps = this.prepareBuildingLighting(casters, lon, lat, hour, bounds);
    const finish = () => {
      const next = this.pendingLighting;
      this.pendingLighting = undefined;
      this.lightingFrame = next ? requestAnimationFrame(next) : 0;
    };
    const advance = () => {
      this.lightingFrame = 0;
      if (this.cityMap !== map) return;
      const deadline = performance.now() + 1;
      let step = steps.next();
      while (!step.done && performance.now() < deadline) step = steps.next();
      if (!step.done) {
        this.lightingFrame = requestAnimationFrame(advance);
        return;
      }
      if (this.timeOfDay() !== hour) return finish();
      const {mask, lighting, blob} = step.value;
      // Keep the canvas upload and GeoJSON worker transfer on separate frames.
      this.lightingFrame = requestAnimationFrame(() => {
        if (this.cityMap !== map) return;
        if (this.timeOfDay() !== hour) return finish();
        this.drawBuildingShadows(map, mask, bounds);
        this.lightingFrame = requestAnimationFrame(() => {
          if (this.cityMap !== map) return;
          if (this.timeOfDay() === hour) this.installLighting(map, lighting, blob);
          finish();
        });
      });
    };
    if (this.lightingFrame) this.pendingLighting = advance;
    else this.lightingFrame = requestAnimationFrame(advance);
  }

  private installLighting(
    map: maplibregl.Map, lighting: ReturnType<typeof buildingLighting>, blob?: Blob,
  ): void {
    const source = map.getSource(ROOF_DETAILS) as maplibregl.GeoJSONSource | undefined;
    this.vehicleShade = lighting.vehicleShade;
    const previous = this.lightingUrl;
    this.lightingUrl = blob ? URL.createObjectURL(blob) : undefined;
    const data = this.lightingUrl ?? lighting.data;
    if (source) {
      const update = source.setData(data);
      if (previous) {
        const release = () => URL.revokeObjectURL(previous);
        void update.then(release, release);
      }
      const opacity = this.shadowOpacity();
      if (map.getPaintProperty(WALL_SHADE, 'fill-extrusion-opacity') !== opacity) {
        map.setPaintProperty(WALL_SHADE, 'fill-extrusion-opacity', opacity);
      }
      return;
    }
    if (previous) URL.revokeObjectURL(previous);
    // A zoom-17 tile spans several blocks at street level. Keep its mesh
    // resident across zoom changes instead of rebuilding every few car lengths.
    map.addSource(ROOF_DETAILS, { type: 'geojson', data, maxzoom: 17, tolerance: 0 });
    const details = map.getSource<maplibregl.GeoJSONSource>(ROOF_DETAILS);
    if (details) details.reparseOverscaled = false;
    for (const id of [ROOF_DETAILS, WALL_SHADE]) {
      map.addLayer({
        id, source: ROOF_DETAILS, type: 'fill-extrusion', minzoom: 15,
        filter: ['==', ['get', 'shade'], id === WALL_SHADE],
        paint: {
          'fill-extrusion-height': ['get', 'top'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-color': ['get', 'color'],
          'fill-extrusion-opacity': id === WALL_SHADE ? this.shadowOpacity() : 1,
          'fill-extrusion-vertical-gradient': id !== WALL_SHADE,
        },
      });
    }
  }

  /** Paint one opaque silhouette, then apply opacity once across the street.
   * The canvas stays anchored to its geographic bounds between wall refreshes. */
  private drawBuildingShadows(
    map: maplibregl.Map,
    mask: Path2D,
    { minLon, maxLon, minLat, maxLat }: Omit<CollisionWall, 'geometry'>,
  ): void {
    const source = map.getSource(CAST_SHADOWS) as maplibregl.CanvasSource | undefined;
    const canvas = source?.getCanvas() ?? document.createElement('canvas');
    // Halve each axis under sustained pressure, keeping the same world bounds.
    const size = this.reducedWorldResolution ? SHADOW_MASK_SIZE / 2 : SHADOW_MASK_SIZE;
    if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size;
    // A CPU mask avoids waiting for the busy WebGL queue when the canvas
    // source takes its snapshot. The upload happens only on district changes.
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    if (!ctx) return;
    const scale = size / SHADOW_MASK_SIZE;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, SHADOW_MASK_SIZE, SHADOW_MASK_SIZE);
    ctx.fillStyle = '#0a1426';
    ctx.fill(mask);
    const coordinates: Parameters<maplibregl.CanvasSource['setCoordinates']>[0] = [
      [minLon, maxLat], [maxLon, maxLat], [maxLon, minLat], [minLon, minLat],
    ];
    if (source) {
      source.setCoordinates(coordinates);
      source.play();
      source.pause();
    } else {
      map.addSource(CAST_SHADOWS, { type: 'canvas', canvas, coordinates, animate: false });
      map.addLayer({
        id: CAST_SHADOWS, source: CAST_SHADOWS, type: 'raster', minzoom: 16,
        paint: { 'raster-opacity': this.shadowOpacity(), 'raster-fade-duration': 0 },
      }, BASEMAP_BUILDING_LAYER);
    }
  }

  /**
   * The aim point that keeps the camera's eye out of a building.
   *
   * MapLibre's pitch is measured from straight down and `eyeZoom` stands the
   * eye `LOOK.eyeHeightM` off the road, so the eye's ground point is
   * `eyeHeight * tan(pitch)` behind the point the camera centres on. At the
   * driving tilt that is about two metres behind the car — exactly where a
   * building is once the car has turned a corner. Moving the CENTRE forward
   * along the same bearing moves the eye with it, without changing its height
   * or the tilt, which is the one adjustment that cannot put the camera through
   * a roof. A clear eye is returned untouched, so ordinary driving pays one
   * cached lookup and nothing else.
   */
  private clearCameraCenter(
    map: maplibregl.Map,
    center: { lat: number; lon: number },
    bearing: number,
    behindM: number,
    now: number,
  ): { lat: number; lon: number } {
    if (this.pilotActive() || !this.cityReady()) {
      return center;
    }
    let walls: CollisionWall[];
    try {
      walls = this.wallsNear(map, center.lat, center.lon, now);
    } catch {
      return center;
    }
    if (!walls.length) {
      return center;
    }
    for (let pushM = 0; pushM <= 12; pushM += 2) {
      const aim = pushM
        ? offsetPoint(center.lat, center.lon, pushM, bearing)
        : center;
      const eye = offsetPoint(aim.lat, aim.lon, behindM, bearing + 180);
      if (!this.insideWalls(walls, eye.lon, eye.lat)) {
        return aim;
      }
    }
    return center;
  }

  /** Whether a point stands inside any cached footprint. */
  private insideWalls(walls: readonly CollisionWall[], lon: number, lat: number): boolean {
    return walls.some(
      (wall) =>
        lon >= wall.minLon &&
        lon <= wall.maxLon &&
        lat >= wall.minLat &&
        lat <= wall.maxLat &&
        positionInGeometry(lon, lat, wall.geometry),
    );
  }

  private buildingCollisionAt(
    candidate: { lat: number; lon: number },
    bearing: number,
    now: number,
    force = false,
    from: { lat: number; lon: number } | null = null,
    /** How far the step travels, signed: negative is reverse. */
    travelM = 0,
    /**
     * The bearing `from` was held at, when the step is a TURN rather than a
     * move: a shuffle must not be refused by a corner that was already inside.
     */
    beforeBearing = bearing,
  ): boolean {
    const map = this.cityMap;
    if (
      !map ||
      !this.cityReady() ||
      !this.collisionLayers.length ||
      (!force && now - this.lastCollisionCheck < 120)
    ) {
      return false;
    }

    this.lastCollisionCheck = now;
    const body = (lat: number, lon: number) => carBodyPoints(lat, lon, bearing);
    try {
      const walls = this.wallsNear(map, candidate.lat, candidate.lon, now);
      const inside = (point: { lat: number; lon: number }) =>
        this.insideWalls(walls, point.lon, point.lat);
      // The SWEEP: a step is walked in pieces no longer than the body's own
      // half-width, and the car stops at the first piece that takes a corner
      // into something solid. Testing only the endpoint is how a 4.3 m frame at
      // 120 mph finished inside a garage: neither the car nor any corner had
      // "entered" it by the time the tyres were past the back wall, and from
      // inside, the next frame's `before` body says the car was always there.
      if (from) {
        const stops = sweepStops(travelM);
        let previous = from;
        for (let index = 1; index <= stops; index += 1) {
          const share = index / stops;
          // The last piece is the candidate itself, so the endpoint is tested
          // exactly where the car would come to rest.
          const walked =
            index === stops
              ? candidate
              : {
                  lat: from.lat + (candidate.lat - from.lat) * share,
                  lon: from.lon + (candidate.lon - from.lon) * share,
                };
          const walkedSamples = body(walked.lat, walked.lon);
          const beforeSamples = carBodyPoints(previous.lat, previous.lon, beforeBearing);
          if (enteredFootprint(walkedSamples, beforeSamples, inside)) {
            this.lastWallHit = walkedSamples.filter(
              (point, at) =>
                inside(point) && (!beforeSamples[at] || !inside(beforeSamples[at])),
            );
            return true;
          }
          previous = walked;
        }
      }
      const samples = body(candidate.lat, candidate.lon);
      // With no previous pose the question is not "did it enter" but "is any of
      // the body inside" — the clear test a push-out asks. A step always has
      // the sweep above, which already answered the entering question there:
      // entering stops the step, while a footprint the car is ALREADY
      // overlapping does not, or a swiped car could never drive out of one.
      if (!from && enteredFootprint(samples, [], inside)) {
        // Which corners went in, so the wall's own surface can answer them.
        this.lastWallHit = samples.filter((point) => inside(point));
        return true;
      }
      if (!inside(samples[0])) {
        return false;
      }
      if (travelM < 0) {
        // Backing out is always allowed. A car whose centre is already inside a
        // footprint was welded there for good: the probe below reads the
        // footprint AHEAD, which is the building the car is sitting in, so every
        // direction — reverse included — answered "wall" and nothing on the
        // controls moved it (a 120 mph frame is 2.7 m, and a tile that lands
        // late puts a footprint under a car that was clear). A reverse step only
        // goes back the way the car came in.
        return false;
      }
      // Inside a footprint and still advancing into it: a wall behind the car
      // must not hold it, a wall in front must. This is the escape hatch that
      // keeps a car from being welded into an overhang it spawned under.
      const deeper = offsetPoint(
        candidate.lat,
        candidate.lon,
        CAR_BODY.halfLengthM * 2 + 1,
        bearing,
      );
      return inside(deeper);
    } catch {
      // A tile mid-refresh or a style reload is not a collision.
      return false;
    }
  }

  /**
   * Answer a refused step with the wall's own surface.
   *
   * The corners that entered a footprint (`lastWallHit`) each find the nearest
   * edge of what they entered, and the one the car is driving most squarely into
   * gives the normal. The velocity the step asked for is split along and across
   * that surface (see `resolveWallHit`): what points into the wall is removed
   * and a little returned, what runs along it is kept and scrubbed. The car then
   * takes THAT step instead — so a glancing blow is a scrape that carries on, a
   * head-on one is a stop with a rebound, and the speed and sideways velocity it
   * leaves are real state the tyres and the pedals carry forward.
   *
   * Null when there is nothing to answer with — no entering corner, a footprint
   * whose edge is out of reach, or a corrected step that is itself blocked (a
   * concave corner) — and the caller falls back to the fixed-turn shuffle.
   */
  private wallResponse(
    lat: number,
    lon: number,
    moveBearing: number,
    stepM: number,
    nose: number,
    dt: number,
    now: number,
  ): {
    lat: number;
    lon: number;
    nose: number;
    metres: number;
    forwardMph: number;
    rightMps: number;
    impactMps: number;
  } | null {
    // Read the corners first: the clear-step test below asks the same question
    // again and would overwrite them.
    const hits = this.lastWallHit;
    const walls = this.wallCache?.walls;
    if (!hits.length || !walls?.length || dt <= 0) {
      return null;
    }
    const heading = (moveBearing * Math.PI) / 180;
    const mps = stepM / dt;
    const velocity = { x: mps * Math.sin(heading), y: mps * Math.cos(heading) };
    const inside = (pointLon: number, pointLat: number) =>
      this.insideWalls(walls, pointLon, pointLat);
    const normal: WallNormal | null = opposingNormal(
      hits.map((hit) => nearestWallNormal(walls, hit.lon, hit.lat, inside)),
      velocity,
    );
    if (!normal) {
      return null;
    }
    const resolved = resolveWallHit(velocity, normal);
    // A firm contact also swings a forward-moving car's nose along the wall.
    const swungNose =
      mps > 0 ? alignToWall(nose, normal, dt, resolved.impactMps) : nose;
    const dx = resolved.velocity.x * dt + normal.nx * WALL.clearM;
    const dy = resolved.velocity.y * dt + normal.ny * WALL.clearM;
    const distance = Math.hypot(dx, dy);
    const stepBearing = (((Math.atan2(dx, dy) * 180) / Math.PI) + 360) % 360;
    const next = offsetPoint(lat, lon, distance, stepBearing);
    const noseRad = (swungNose * Math.PI) / 180;
    const signed = distance * (dx * Math.sin(noseRad) + dy * Math.cos(noseRad) >= 0 ? 1 : -1);
    if (this.buildingCollisionAt(next, swungNose, now, true, { lat, lon }, signed, nose)) {
      return null;
    }
    const body = toBodyFrame(resolved.velocity, swungNose);
    return {
      lat: next.lat,
      lon: next.lon,
      nose: swungNose,
      metres: signed,
      forwardMph: body.forward / DRIVE.mphToMetresPerSec,
      rightMps: body.right,
      impactMps: resolved.impactMps,
    };
  }

  /**
   * The same step, retried at bearings either side of the one being steered.
   *
   * The drive used to stop DEAD the moment a footprint touched the car and drop
   * the throttle, so a street whose buildings reach the kerb ended the drive at
   * that corner and a prop on the pavement could never be reached (bench
   * 2026-11-30: `0.14 mi` of a `0.31 mi` drive, then the same wall on every
   * attempt). Holding a direction now rubs along the wall and gets past it,
   * which is also the only way a press can reach a hydrant standing 6.7 m off
   * the centre line. Nearest turn first, so a clear road is never bent.
   */
  private slideAround(
    lat: number,
    lon: number,
    stepM: number,
    bearing: number,
    now: number,
  ): { lat: number; lon: number; bearing: number } | null {
    for (const turn of SLIDE_TURNS) {
      const trial = (bearing + turn + 360) % 360;
      const step = offsetPoint(lat, lon, stepM, trial);
      if (
        !this.buildingCollisionAt(step, trial, now, true, { lat, lon }, stepM, this.driveBearing())
      ) {
        return { lat: step.lat, lon: step.lon, bearing: trial };
      }
    }
    return null;
  }

  /**
   * Close the last few centimetres to a wall instead of standing off it.
   *
   * A blocked step was dropped WHOLE, so the car ended the frame as deep into
   * the footprint as one frame of travel (0.86 m at 70 mph) — embedded, not
   * merely stopped. An embedded car cannot shuffle its nose, because every
   * degree of turn digs another corner in, so reversing was the only way off a
   * wall it had bumped — which is what "it gets stuck on buildings" was.
   * Halving the step until it fits leaves the car FLUSH: nose at the wall, body
   * clear, wheel still able to answer.
   */
  private creepToWall(
    lat: number,
    lon: number,
    stepM: number,
    moveBearing: number,
    now: number,
  ): { lat: number; lon: number; step: number } | null {
    // The nose the car already has: the tuck is a MOVE, not a turn.
    const bearing = this.driveBearing();
    const step = tuckTowardWall(stepM, (trial) => {
      const point = offsetPoint(lat, lon, trial, moveBearing);
      return !this.buildingCollisionAt(point, bearing, now, true, { lat, lon }, trial);
    });
    if (step === null) {
      return null;
    }
    const point = offsetPoint(lat, lon, step, moveBearing);
    return { lat: point.lat, lon: point.lon, step };
  }

  /**
   * Back a car that is INSIDE a footprint out the way it came in.
   *
   * The collision test can miss a crossing — a tile that lands under a car that
   * was clear, or a frame of travel (0.86 m at 70 mph) that slips between two of
   * its samples — and a body whose centre is inside a footprint answers "wall"
   * to every direction there is: forward, sideways, and the shuffle. That is the
   * weld the drive reported as "stuck after a collision": the only thing left
   * was reverse, and most drivers never found it. `backOutOfFootprint` answers
   * how far the nearest clear ground is, and this nudges the car a half metre
   * towards it each frame — a bump out of the building, not a weld and not a
   * car thrown twenty-five metres down the street in a single frame.
   */
  private pushOutOfBuilding(
    lat: number,
    lon: number,
    now: number,
  ): { lat: number; lon: number; step: number } | null {
    // The nose it came in on, not the way the wheels were taking it.
    const bearing = this.driveBearing();
    // No `from`: these ask whether ANY of the body is still inside.
    const clearAt = (offset: number, along: number) =>
      !this.buildingCollisionAt(offsetPoint(lat, lon, offset, along), along, now, true);
    /** The shortest signed step along `along` that puts every corner out. */
    const exitAlong = (along: number, direction: 1 | -1): number | null => {
      const found = backOutOfFootprint((depth) => clearAt(depth * direction, along));
      return found === null ? null : -found * direction;
    };
    // Back the way it came in, then out the far side, then ACROSS the walls the
    // car is really standing in: seated in the middle of a long block it is
    // nearer a side wall than either end, and its nose points down the block, so
    // the nose alone still leaves a weld.
    //
    // Each containing footprint's OWN outward normal is what is wanted. One
    // normal for the whole block (the nearest edge anywhere near the car) is
    // often a neighbouring wall's, and it points deeper into the building the
    // car is in — the escape then scans four directions that all leave it inside.
    const walls = this.wallCache?.walls;
    const ways: number[] = [bearing, (bearing + 180) % 360];
    if (walls?.length) {
      const insidePoint = (pointLon: number, pointLat: number) =>
        this.insideWalls(walls, pointLon, pointLat);
      let enclosed = 0;
      for (const wall of walls) {
        if (enclosed >= 4 || !this.insideWalls([wall], lon, lat)) {
          continue;
        }
        enclosed += 1;
        const normal = wallNormalAt(wall.geometry, lon, lat, insidePoint, PUSH_OUT_MAX_M);
        if (!normal) {
          continue;
        }
        const outwards = (((Math.atan2(normal.nx, normal.ny) * 180) / Math.PI) + 360) % 360;
        ways.push(outwards, (outwards + 180) % 360);
      }
    }
    for (const along of ways) {
      for (const direction of [-1, 1] as const) {
        const offset = exitAlong(along, direction);
        if (offset === null) {
          continue;
        }
        // The way out is up to a block long, but the car is nudged, not thrown:
        // half a metre a frame walks it out of a building over half a second and
        // keeps the camera and the odometer honest while it happens.
        const step = Math.sign(offset) * Math.min(Math.abs(offset), PUSH_OUT_STEP_M);
        const point = offsetPoint(lat, lon, step, along);
        return { lat: point.lat, lon: point.lon, step };
      }
    }
    return null;
  }

  /**
   * A car held by a wall still turns its wheels.
   *
   * The nose is priced by speed (`stepVehicle`) and a wall stops the speed, so a
   * car that came to rest against a building could never steer away from it: the
   * throttle kept it at 0 mph and the wheel did nothing, and the only way out
   * was to reverse off the wall and line up again. The room has the same rule
   * for the same reason (`WALL_TURN_DEG_PER_SEC`, 24°/s): a slow shuffle, never
   * a turntable. Every turn is TESTED before it is taken, so a wheel can never
   * rotate a corner into the wall it is standing against.
   */
  private shuffleAgainstWall(
    lat: number,
    lon: number,
    steering: number,
    now: number,
    dtSec: number,
  ): void {
    const bearing = this.driveBearing();
    // Tested against the body the car has NOW, so a corner already inside the
    // wall does not refuse every degree of the shuffle — only a NEW corner
    // entering does.
    const turned = shuffleNose(
      bearing,
      steering,
      dtSec,
      (trial) =>
        !this.buildingCollisionAt({ lat, lon }, trial, now, true, { lat, lon }, 0, bearing),
    );
    if (turned !== null) {
      this.driveBearing.set(turned);
    }
  }

  /** Whether the pad's Y was down last frame: a mode key, not a pedal. */
  private turretHeld = false;
  /** Whether the pad's B was down last frame, so the kicker is a press. */
  private padJumpHeld = false;

  private readGamepad(dtSec = 0): {
    steering: number;
    /** 0–1: an analog trigger's travel, or 1 for a digital button. */
    throttle: number;
    brake: number;
    rise: number;
    lower: number;
    fire: boolean;
    /** Degrees of turn this frame from the right stick (see `gamepadLook`). */
    lookYaw: number;
    lookPitch: number;
    /** Y: the turret mode, a press rather than a hold. */
    turret: boolean;
    /** B: the kicker, also a press. */
    jump: boolean;
  } {
    const gamepad = this.gamepadService.connectedGamepad();
    if (!gamepad || !gamepad.connected) {
      if (this.controllerName()) {
        this.controllerName.set(null);
      }
      return {
        steering: 0,
        throttle: 0,
        brake: 0,
        rise: 0,
        lower: 0,
        fire: false,
        lookYaw: 0,
        lookPitch: 0,
        turret: false,
        jump: false,
      };
    }
    const name = gamepad.id.replace(/\s+\(.*/, '').trim() || 'Game controller';
    if (this.controllerName() !== name) {
      this.controllerName.set(name);
    }
    // Left stick: left/right the wheel, up/down the pedals (up accelerates,
    // down brakes and then reverses) — the same pair W/S map to, analog.
    const axis = stickAxis(gamepad.axes[0]);
    const stickUpDown = stickAxis(gamepad.axes[1]);
    // One reader for every button: a trigger's own `value` is its travel, a
    // digital button pins that to 0 or 1, and a trigger resting with a hair of
    // noise at 0.01 is not a press (it crept the car forward on its own).
    const press = (index: number): number => {
      const button = gamepad.buttons[index];
      if (!button) {
        return 0;
      }
      const value = Number(button.value);
      const travel = Number.isFinite(value)
        ? Math.min(1, Math.max(0, value))
        : button.pressed
          ? 1
          : 0;
      return travel > TRIGGER_DEAD_ZONE ? travel : 0;
    };
    const look = lookStep(gamepad.axes[2], gamepad.axes[3], dtSec);
    return {
      steering: Math.max(-1, Math.min(1, axis)),
      // RT/LT are ANALOG (0-1), and A/B are the digital pair beside them: a pad
      // that reports no travel on a trigger still drives at full press. The
      // left stick's up/down is the third pedal, so a thumb drives without one.
      // A is FIRE now, not a second accelerator: a pad's trigger is the pedal,
      // and the face button is the paintball gun's trigger.
      throttle: Math.max(press(7), Math.max(0, -stickUpDown)),
      brake: Math.max(press(6), Math.max(0, stickUpDown)),
      // The buttons are the PLAYER's: the settings sheet can move every one of
      // these, so this reads the map rather than the W3C default.
      rise: press(this.controlPad().viewUp),
      lower: press(this.controlPad().viewDown),
      fire: press(this.controlPad().fire) > 0,
      turret: press(this.controlPad().turret) > 0,
      jump: press(this.controlPad().jump) > 0,
      lookYaw: look.yaw,
      lookPitch: look.pitch,
    };
  }

  private routeChanged(route: { lat: number; lon: number }[]): boolean {
    const current = this.sequence();
    if (!current.length || current.length !== route.length) {
      return true;
    }
    return route.some((point, index) => {
      const existing = current[index];
      return !existing || Math.abs(existing.lat - point.lat) > 1e-7 || Math.abs(existing.lon - point.lon) > 1e-7;
    });
  }

  /** Reuse road geometry at hood zoom. A native z18 tile spans roughly
   * 130 metres in Phoenix and still resolves the 12 cm lane paint. */
  private addRoadMesh(map: maplibregl.Map, id: string, data: GeoJSON.GeoJSON): void {
    // At z16 the mesh grid is still finer than a lane stripe. Larger
    // tiles reduce worker requests and tile crossings at highway speeds.
    map.addSource(id, { type: 'geojson', data, maxzoom: 16, tolerance: 0 });
    const mesh = map.getSource<maplibregl.GeoJSONSource>(id);
    if (mesh) mesh.reparseOverscaled = false;
  }

  private lastLabelUpload = -Infinity;
  private lastLabelData = '';
  private paintMultiplayer(): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    if (this.decals.length && !map.getSource(PAINT_DECAL_SOURCE)) {
      // A splash added before the style was ready is a decal with no layer.
      this.refreshPaintDecals();
    }
    const selfId = this.multiplayer.playerId();
    const now = performance.now();
    // Offline the street has no room behind it, so its opponents are this page's
    // own rows; online the room's rows are the whole field. The room's rows are
    // drawn between their snapshots (see `roomTracks`).
    const players =
      this.multiplayer.online() || this.pilotActive()
        ? this.sampledRoomPlayers(now)
        : [...this.sampledRoomPlayers(now), ...soloBotRows(this.soloBots)];
    const traffic = this.roadPlacements(now);
    const source = map.getSource(MULTIPLAYER_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      this.setVehiclePlayers(players, selfId);
      this.setVehicleTraffic(traffic);
      this.setVehiclePaint(this.visibleShots(), this.visibleSplats());
      map.triggerRepaint();
      // The model pass reads live poses. Only the name tags need GeoJSON.
      if (this.vehicle3d && now - this.lastLabelUpload < (this.reducedWorldResolution ? 125 : 80)) return;
    }
    this.lastLabelUpload = now;
    // Dots need all players. With models, keep only tags that can enter
    // the frame before the next upload, with room for a long name.
    const seat = this.vehicle3d && !this.inspectView && !this.pilotActive() && this.viewAltitude() < 3
      ? this.cityPoint() : null;
    const yaw = map.getBearing() * Math.PI / 180;
    const labels = this.vehicle3d ? players.filter(player => {
      if (seat) {
        // Perspective projection can mirror a point behind the eye onto
        // the windshield. Cull in the camera's actual compass direction.
        const east = (player.lon - seat.lon) * Math.cos(seat.lat * Math.PI / 180);
        const north = player.lat - seat.lat;
        if (player.id === selfId || east * Math.sin(yaw) + north * Math.cos(yaw) < -2 / 111320) {
          return false;
        }
      }
      const { x, y } = map.project([player.lon, player.lat]);
      const canvas = map.getCanvas();
      const ratio = map.getPixelRatio();
      return x >= -160 && y >= -100 && x <= canvas.width / ratio + 160 && y <= canvas.height / ratio + 100;
    }) : players;
    const key = this.vehicle3d ? JSON.stringify([selfId, labels.map(p =>
      [p.id, p.name, p.health, p.mode, p.altitude, p.lon, p.lat])]) : '';
    if (source && key && key === this.lastLabelData) return;
    this.lastLabelData = key;
    const data: FeatureCollection<Point> = {
      type: 'FeatureCollection',
      features: labels.map((player) => ({
        type: 'Feature',
        properties: {
          id: player.id,
          name: player.name,
          self: player.id === selfId,
          health: player.health,
          alive: player.health > 0,
          mode: player.mode,
          altitude: player.altitude,
        },
        geometry: { type: 'Point', coordinates: [player.lon, player.lat] },
      })),
    };
    if (source) {
      source.setData(data);
      this.addMultiplayerAirLayer(map, !this.vehicle3d);
      return;
    }
    this.addRoadMesh(map, MULTIPLAYER_SOURCE, data);
    // The model is the car. The dot is the fallback for a CPU rasteriser, and a
    // ground marker under a model would be two claims about one position.
    const withModels = this.addVehicleModels(map);
    if (!withModels) {
      this.modelsSkipped.set(true);
      // A software box draws no planes either; the HUD must not claim them.
      this.planeModels.set(0);
      this.addMultiplayerDots(map);
      this.paintTrafficDots(traffic);
    }
    // Labels go on last so a name is never hidden under a car or a dot.
    map.addLayer({
      id: MULTIPLAYER_LABEL_LAYER,
      type: 'symbol',
      source: MULTIPLAYER_SOURCE,
      layout: {
        // A flier is named with its HEIGHT: a name floating over the road says
        // nothing about which plane it is.
        'text-field': [
          'case',
          ['==', ['get', 'mode'], 'fly'],
          [
            'concat',
            'AIR ',
            ['get', 'name'],
            ' · ',
            ['to-string', ['round', ['get', 'altitude']]],
            ' m',
          ],
          ['concat', ['get', 'name'], ' · ', ['to-string', ['get', 'health']]],
        ],
        // Without a font stack MapLibre asks the glyph server for its own
        // default ("Open Sans Regular,Arial Unicode MS Regular"), which
        // OpenFreeMap does not serve: a 404 on the first label of every drive
        // (measured 2026-12-11). The page's other labels already use Noto.
        'text-font': ['Noto Sans Bold'],
        'text-size': 12,
        'text-offset': [0, 1.4],
        'text-anchor': 'top',
      },
      paint: {
        'text-color': '#ffffff',
        'text-halo-color': '#0f172a',
        'text-halo-width': 2,
      },
    });
    this.addMultiplayerAirLayer(map, !withModels);
    this.setVehiclePlayers(players, selfId);
    this.setVehicleTraffic(traffic);
    this.setVehiclePaint(this.visibleShots(), this.visibleSplats());
  }

  /**
   * The fliers, as their own dots.
   *
   * A plane is not a car: it has no road, and a car model at its ground position
   * would put it in traffic. The layer is FILTERED to `fly`, so a room of cars
   * draws nothing here, and it is separate from the fallback dots (which a
   * software box draws for the cars) so both can exist at once. A dot cannot be
   * lifted to the aircraft's altitude — MapLibre has no z for a circle — so the
   * label carries the height, which is the fact a driver needs to judge a shot.
   */
  private addMultiplayerAirLayer(map: maplibregl.Map, dots = true): void {
    // A plane MODEL is a flier already drawn; a dot beside it is a second claim
    // about one position. The dots stay for a software rasteriser (no models)
    // and are removed if a model layer has since taken the fliers over.
    if (!dots) {
      if (map.getLayer(MULTIPLAYER_AIR_LAYER)) {
        map.removeLayer(MULTIPLAYER_AIR_LAYER);
      }
      return;
    }
    if (map.getLayer(MULTIPLAYER_AIR_LAYER)) {
      return;
    }
    try {
      map.addLayer({
        id: MULTIPLAYER_AIR_LAYER,
        type: 'circle',
        source: MULTIPLAYER_SOURCE,
        filter: ['==', ['get', 'mode'], 'fly'] as maplibregl.FilterSpecification,
        paint: {
          'circle-radius': ['case', ['get', 'self'], 9, 7],
          'circle-color': ['case', ['get', 'alive'], '#a855f7', '#64748b'],
          'circle-opacity': 0.92,
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
    } catch {
      // A layer that cannot be added is not a broken room: the dots/names stay.
    }
  }

  /**
   * Add the 3D car layer, and answer whether it is drawing the players.
   *
   * The renderer is asked ONCE, with a throwaway context that is released again
   * (MapLibre already owns the real one, and a second live context is a driver
   * resource for no reason). A CPU rasteriser keeps the flat dots: measured on a
   * software WebGL box, one repaint of terrain and extrusions costs ~1 s, so a
   * shaded, depth-tested model per player is the difference between a chunky
   * race and a page nobody can use — the same rule the aircraft layer follows.
   */
  private addVehicleModels(map: maplibregl.Map): boolean {
    if (this.softwareWebgl === null) {
      const name = this.probeRendererName();
      this.rendererLabel.set(name);
      this.softwareWebgl = !this.forceModels() && isSoftwareRenderer(name);
    }
    if (this.softwareWebgl) {
      return false;
    }
    try {
      map.addLayer({
        id: VEHICLE_MODEL_LAYER_ID,
        type: 'custom',
        renderingMode: '3d',
        onAdd: (_map, gl) => {
          this.vehicle3d = this.buildVehicle3d(gl as WebGLRenderingContext);
        },
        // MapLibre 6 hands the projection matrix inside the render input, not
        // as a bare argument: `defaultProjectionData.mainMatrix` is the mercator
        // projection a custom layer that only supports mercator needs.
        render: (gl, input) => {
          this.renderVehicleModels(gl as WebGLRenderingContext, input);
        },
        onRemove: () => {
          this.disposeVehicle3d();
        },
      } as maplibregl.CustomLayerInterface);
      return this.vehicle3d !== null;
    } catch {
      // A layer that cannot be added is not a broken drive; the dots take over.
      this.vehicle3d = null;
      return false;
    }
  }

  /** The flat dots, which is what a box that cannot draw models gets. */
  private addMultiplayerDots(map: maplibregl.Map): void {
    if (map.getLayer(MULTIPLAYER_LAYER)) {
      return;
    }
    const before = map.getLayer(MULTIPLAYER_LABEL_LAYER) ? MULTIPLAYER_LABEL_LAYER : undefined;
    map.addLayer(
      {
        id: MULTIPLAYER_LAYER,
        type: 'circle',
        source: MULTIPLAYER_SOURCE,
        paint: {
          'circle-radius': ['case', ['get', 'self'], 8, 6],
          'circle-color': [
            'case',
            ['get', 'alive'],
            ['case', ['get', 'self'], '#38bdf8', '#f97316'],
            '#64748b',
          ],
          'circle-stroke-width': 3,
          'circle-stroke-color': '#ffffff',
        },
      },
      before,
    );
  }

  /**
   * Draw the 3D cars on a box whose WebGL called itself software.
   *
   * The probe reads a throwaway context's own `RENDERER` string, and a browser
   * can honestly report SwiftShader while a real GPU sits behind a blocklisted
   * driver, a VM or a remote session — the same false negative the world page's
   * aircraft models had to be talkable out of. The choice is remembered, so a
   * box that really can draw models is asked once; the dots are removed before
   * the layer goes on, because the two are alternatives and two claims about one
   * position is what the dots were removed for in the first place.
   */
  enableVehicleModels(): void {
    this.forceModels.set(true);
    try {
      localStorage.setItem(MODELS_OVERRIDE_KEY, '1');
    } catch {
      // A browser that refuses storage still gets models for this session.
    }
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    if (map.getLayer(MULTIPLAYER_LAYER)) {
      map.removeLayer(MULTIPLAYER_LAYER);
    }
    this.softwareWebgl = false;
    if (this.addVehicleModels(map)) {
      this.modelsSkipped.set(false);
      this.removeTrafficDots();
      this.setVehiclePlayers(this.sampledRoomPlayers(performance.now()), this.multiplayer.playerId());
      this.setVehicleTraffic(this.roadPlacements());
      this.setVehiclePaint(this.visibleShots(), this.visibleSplats());
      // The models exist now, so the standing hydrants become bodies and their
      // sprites stop drawing.
      this.refreshStreetDetails();
      map.triggerRepaint();
      return;
    }
    // It really cannot: put the dots back rather than leave a street with none.
    this.modelsSkipped.set(true);
    this.refreshStreetDetails();
    this.addMultiplayerDots(map);
    this.paintTrafficDots(this.roadPlacements());
  }

  /** What the browser's own WebGL calls itself, or null when it will not say. */
  private probeRendererName(): string | null {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
      if (!gl) {
        return null;
      }
      const name = rendererName(gl as WebGLRenderingContext);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return name;
    } catch {
      return null;
    }
  }

  /** The program, the mesh buffers and the attribute locations, once per map. */
  private buildVehicle3d(gl: WebGLRenderingContext): Vehicle3dState | null {
    try {
      const program = this.compileVehicleProgram(gl);
      if (!program) {
        return null;
      }
      const mesh = this.meshOptimizer.vehicle(vehicleMesh());
      const simple = this.meshOptimizer.vehicle(simpleVehicleMesh());
      const truck = this.meshOptimizer.vehicle(monsterTruckMesh());
      const police = this.meshOptimizer.vehicle(policeMesh());
      const dust = bossFootfallMesh();
      const light = policeLightMesh();
      const turret = paintballTurretMesh();
      const ball = paintballMesh();
      const hydrant = hydrantMesh();
      const ship = ussArizonaMesh();
      const plane = this.meshOptimizer.vehicle(planeMesh());
      const rotor = this.meshOptimizer.vehicle(helicopterRotorMesh());
      const upload = (
        target: number,
        data: Float32Array | Uint16Array | Uint8Array,
      ): WebGLBuffer => {
        const buffer = gl.createBuffer();
        if (!buffer) {
          throw new Error('no buffer');
        }
        gl.bindBuffer(target, buffer);
        gl.bufferData(target, data, gl.STATIC_DRAW);
        return buffer;
      };
      const buffersOf = (mesh: {
        positions: Float32Array;
        normals: Float32Array;
        shade?: Float32Array;
        colours?: Uint8Array;
        indices: Uint16Array;
      }): MeshBuffers => ({
        positions: upload(gl.ARRAY_BUFFER, mesh.positions),
        normals: upload(gl.ARRAY_BUFFER, mesh.normals),
        shade: mesh.shade ? upload(gl.ARRAY_BUFFER, mesh.shade) : null,
        colours: mesh.colours ? upload(gl.ARRAY_BUFFER, mesh.colours) : null,
        indices: upload(gl.ELEMENT_ARRAY_BUFFER, mesh.indices),
        count: mesh.indices.length,
      });
      const bossBuffersOf = (kind: BossKind): BossModelBuffers => ({
        body: buffersOf(bossMesh(kind)),
        left: buffersOf(bossLimbMesh(kind, -1)),
        right: buffersOf(bossLimbMesh(kind, 1)),
        legLeft: buffersOf(bossLegMesh(kind, -1)),
        legRight: buffersOf(bossLegMesh(kind, 1)),
      });
      return {
        gl,
        program,
        positions: upload(gl.ARRAY_BUFFER, mesh.positions),
        normals: upload(gl.ARRAY_BUFFER, mesh.normals),
        shade: mesh.shade ? upload(gl.ARRAY_BUFFER, mesh.shade) : null,
        colours: upload(gl.ARRAY_BUFFER, mesh.colours),
        indices: upload(gl.ELEMENT_ARRAY_BUFFER, mesh.indices),
        count: mesh.indices.length,
        simplePositions: upload(gl.ARRAY_BUFFER, simple.positions),
        simpleNormals: upload(gl.ARRAY_BUFFER, simple.normals),
        simpleShade: simple.shade ? upload(gl.ARRAY_BUFFER, simple.shade) : null,
        simpleColours: upload(gl.ARRAY_BUFFER, simple.colours),
        simpleIndices: upload(gl.ELEMENT_ARRAY_BUFFER, simple.indices),
        simpleCount: simple.indices.length,
        truckPositions: upload(gl.ARRAY_BUFFER, truck.positions),
        truckNormals: upload(gl.ARRAY_BUFFER, truck.normals),
        truckShade: truck.shade ? upload(gl.ARRAY_BUFFER, truck.shade) : null,
        truckColours: upload(gl.ARRAY_BUFFER, truck.colours),
        truckIndices: upload(gl.ELEMENT_ARRAY_BUFFER, truck.indices),
        truckCount: truck.indices.length,
        policePositions: upload(gl.ARRAY_BUFFER, police.positions),
        policeNormals: upload(gl.ARRAY_BUFFER, police.normals),
        policeColours: upload(gl.ARRAY_BUFFER, police.colours),
        policeIndices: upload(gl.ELEMENT_ARRAY_BUFFER, police.indices),
        policeCount: police.indices.length,
        dustPositions: upload(gl.ARRAY_BUFFER, dust.positions),
        dustNormals: upload(gl.ARRAY_BUFFER, dust.normals),
        dustShade: dust.shade ? upload(gl.ARRAY_BUFFER, dust.shade) : null,
        dustIndices: upload(gl.ELEMENT_ARRAY_BUFFER, dust.indices),
        dustCount: dust.indices.length,
        lightPositions: upload(gl.ARRAY_BUFFER, light.positions),
        lightNormals: upload(gl.ARRAY_BUFFER, light.normals),
        lightShade: light.shade ? upload(gl.ARRAY_BUFFER, light.shade) : null,
        lightIndices: upload(gl.ELEMENT_ARRAY_BUFFER, light.indices),
        lightCount: light.indices.length,
        turretPositions: upload(gl.ARRAY_BUFFER, turret.positions),
        turretNormals: upload(gl.ARRAY_BUFFER, turret.normals),
        turretShade: turret.shade ? upload(gl.ARRAY_BUFFER, turret.shade) : null,
        turretIndices: upload(gl.ELEMENT_ARRAY_BUFFER, turret.indices),
        turretCount: turret.indices.length,
        ballPositions: upload(gl.ARRAY_BUFFER, ball.positions),
        ballNormals: upload(gl.ARRAY_BUFFER, ball.normals),
        ballShade: ball.shade ? upload(gl.ARRAY_BUFFER, ball.shade) : null,
        ballColours: ball.colours ? upload(gl.ARRAY_BUFFER, ball.colours) : null,
        ballIndices: upload(gl.ELEMENT_ARRAY_BUFFER, ball.indices),
        ballCount: ball.indices.length,
        hydrantPositions: upload(gl.ARRAY_BUFFER, hydrant.positions),
        hydrantNormals: upload(gl.ARRAY_BUFFER, hydrant.normals),
        hydrantShade: hydrant.shade ? upload(gl.ARRAY_BUFFER, hydrant.shade) : null,
        hydrantColours: hydrant.colours ? upload(gl.ARRAY_BUFFER, hydrant.colours) : null,
        hydrantIndices: upload(gl.ELEMENT_ARRAY_BUFFER, hydrant.indices),
        hydrantCount: hydrant.indices.length,
        shipPositions: upload(gl.ARRAY_BUFFER, ship.positions),
        shipNormals: upload(gl.ARRAY_BUFFER, ship.normals),
        shipShade: ship.shade ? upload(gl.ARRAY_BUFFER, ship.shade) : null,
        shipColours: ship.colours ? upload(gl.ARRAY_BUFFER, ship.colours) : null,
        shipIndices: upload(gl.ELEMENT_ARRAY_BUFFER, ship.indices),
        shipCount: ship.indices.length,
        planePositions: upload(gl.ARRAY_BUFFER, plane.positions),
        planeNormals: upload(gl.ARRAY_BUFFER, plane.normals),
        planeShade: plane.shade ? upload(gl.ARRAY_BUFFER, plane.shade) : null,
        planeColours: plane.colours ? upload(gl.ARRAY_BUFFER, plane.colours) : null,
        planeIndices: upload(gl.ELEMENT_ARRAY_BUFFER, plane.indices),
        planeCount: plane.indices.length,
        rotorPositions: upload(gl.ARRAY_BUFFER, rotor.positions),
        rotorNormals: upload(gl.ARRAY_BUFFER, rotor.normals),
        rotorShade: rotor.shade ? upload(gl.ARRAY_BUFFER, rotor.shade) : null,
        rotorColours: rotor.colours ? upload(gl.ARRAY_BUFFER, rotor.colours) : null,
        rotorIndices: upload(gl.ELEMENT_ARRAY_BUFFER, rotor.indices),
        rotorCount: rotor.indices.length,
        bosses: {
          phoenix: bossBuffersOf('phoenix'),
          godzilla: bossBuffersOf('godzilla'),
          kong: bossBuffersOf('kong'),
        },
        aPos: gl.getAttribLocation(program, 'aPos'),
        aNormal: gl.getAttribLocation(program, 'aNormal'),
        aColor: gl.getAttribLocation(program, 'aColor'),
        aShade: gl.getAttribLocation(program, 'aShade'),
        uMatrix: gl.getUniformLocation(program, 'uMatrix'),
        uModel: gl.getUniformLocation(program, 'uModel'),
        uColor: gl.getUniformLocation(program, 'uColor'),
        uLight: gl.getUniformLocation(program, 'uLight'),
        uSky: gl.getUniformLocation(program, 'uSky'),
        uSedan: gl.getUniformLocation(program, 'uSedan'),
        uBuildingShade: gl.getUniformLocation(program, 'uBuildingShade'),
        uSunTint: gl.getUniformLocation(program, 'uSunTint'),
        uAmbient: gl.getUniformLocation(program, 'uAmbient'),
        view: null,
        uUnlit: gl.getUniformLocation(program, 'uUnlit'),
        uGloss: gl.getUniformLocation(program, 'uGloss'),
        uVertexColor: gl.getUniformLocation(program, 'uVertexColor'),
        players: [],
        planes: [],
        foe: null,
        selfId: null,
        traffic: [],
        shots: [],
        splats: [],
      };
    } catch {
      return null;
    }
  }

  private compileVehicleProgram(gl: WebGLRenderingContext): WebGLProgram | null {
    const build = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) {
        return null;
      }
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vertex = build(gl.VERTEX_SHADER, VEHICLE_VERTEX_SHADER);
    const fragment = build(gl.FRAGMENT_SHADER, VEHICLE_FRAGMENT_SHADER);
    if (!vertex || !fragment) {
      if (vertex) gl.deleteShader(vertex);
      if (fragment) gl.deleteShader(fragment);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }

  /** Hand the current room to the custom layer, which reads no GeoJSON. */
  /**
   * Publish what the CAR loop cost, at most four times a second.
   *
   * This is the LOD's own subject — the loop that chooses a mesh and uploads a
   * matrix per car — so the number is the one a tier change has to move. A
   * signal set sixty times a second would run change detection for a number
   * nobody reads that often; the same snapshot is on `globalThis` so a headless
   * probe can read it without touching the DOM.
   */
  private noteVehiclePerf(ms: number): void {
    const now = performance.now();
    if (now - this.perfPublishMs < 250) {
      return;
    }
    this.perfPublishMs = now;
    const snapshot = {
      ms: Math.round(ms * 100) / 100,
      detail: this.lodDetail,
      simple: this.lodSimple,
      shadedCars: this.shadedCars,
      // The detail mesh is the baked saloon plus the blob's two triangles; the
      // far tier is five boxes. Published because "the LOD is on" is only worth
      // anything beside what it saved.
      triangles: this.lodDetail * 2034 + this.lodSimple * 60,
    };
    this.modelPerf.set(snapshot);
    try {
      (globalThis as { __driveModelPerf?: typeof snapshot }).__driveModelPerf = snapshot;
    } catch {
      // A locked-down global is not a reason to stop drawing.
    }
  }

  private setVehiclePlayers(players: readonly MultiplayerPlayer[], selfId: string | null): void {
    if (!this.vehicle3d) {
      return;
    }
    // The foe is a row the page DRAWS, not a player it plays: it is taken out of
    // both lists here, so it never becomes a remote car, a flier model, or a
    // row in the scoreboard's count.
    const models = this.vehicle3d;
    models.foe = null;
    models.players.length = 0;
    models.planes.length = 0;
    // A plane is not a car: its model at the ground position would drive along
    // the road under it. Fliers are drawn by `MULTIPLAYER_AIR_LAYER` instead.
    // The dashboard represents the local car in the street view. Its roof
    // and turret otherwise fill the windscreen. Shared spawns can also put
    // another car in exactly the same seat until one of the drivers moves.
    // The camera stays in the seat while the wreck waits to respawn.
    const seat = !this.inspectView && !this.pilotActive() && this.viewAltitude() < 3
      ? players.find(player => player.id === selfId)
      : undefined;
    for (const player of players) {
      if (isBossId(player.id)) models.foe = player;
      else if (player.mode === 'fly') models.planes.push(player);
      else if (!seat || (player !== seat &&
        haversineMetres(seat.lat, seat.lon, player.lat, player.lon) > 1.8)) {
        models.players.push(player);
      }
    }
    this.vehicle3d.selfId = selfId;
    // The HUD carries what is really drawn, so a live probe can tell a plane
    // MODEL from a flier's flat dot (`data-plane-models`).
    this.planeModels.set(this.vehicle3d.planes.length);
    if (!models.planes.length) {
      this.planeAttitudes.set('');
      return;
    }
    this.planeAttitudes.set(
      this.vehicle3d.planes
        .map(
          (plane) =>
            `${plane.name.replace(/\s+/g, '_')}:${Math.round(plane.pitch ?? 0)}:${Math.round(
              plane.roll ?? 0,
            )}`,
        )
        .join(' '),
    );
  }

  /** The track that buffers one room vehicle's poses. */
  private trackFor(key: string): PoseTrack {
    let track = this.roomTracks.get(key);
    if (!track) {
      track = new PoseTrack(WALL_CACHE_REFRESH_M);
      this.roomTracks.set(key, track);
    }
    return track;
  }

  /** Drop every buffered pose: joining or leaving a room, or a reset. */
  private clearTracks(): void {
    this.selfTrack.clear();
    this.roomTracks.clear();
  }

  /** The room's cars and planes at `now`, drawn between their snapshots. */
  private sampledRoomPlayers(now: number): MultiplayerPlayer[] {
    const selfId = this.multiplayer.playerId();
    return this.multiplayer.players().map((player) =>
      player.id === selfId
        ? drawnPose(player, this.selfTrack, now)
        : drawnPose(player, this.roomTracks.get(`p:${player.id}`), now),
    );
  }

  /** The room's cruisers at `now`, drawn between their snapshots. */
  private sampledRoomPolice(now: number): MultiplayerPolice[] {
    return this.multiplayer
      .police()
      .map((unit) => drawnPose(unit, this.roomTracks.get(`pol:${unit.id}`), now));
  }

  /** Hand the road's traffic to the custom layer, beside the room's players. */
  private setVehicleTraffic(traffic: readonly TrafficPlacement[]): void {
    if (!this.vehicle3d) {
      // A renderer that cannot draw the models still owes the street a picture
      // of the traffic: the HUD counts those cars off the same rows, and an
      // empty road under "13 vehicles" reads as a broken page.
      this.paintTrafficDots(traffic);
      return;
    }
    this.removeTrafficDots();
    this.vehicle3d.traffic = traffic;
  }

  /** The last traffic dot set written, so a still road costs no upload. */
  private trafficDotKey = '';

  /**
   * The traffic as flat dots: what a box that cannot draw models gets.
   *
   * This is the traffic's own layer, not the players' fallback — a solo street
   * has no players at all, so without it the dots layer stays empty and a
   * software renderer shows a road the HUD calls busy that nobody can see. The
   * dot is amber, the oncoming lane included, and it rides the same rows the
   * models would have drawn.
   */
  private paintTrafficDots(traffic: readonly TrafficPlacement[]): void {
    const map = this.cityMap;
    if (!map || !this.cityReady()) {
      return;
    }
    // Six decimals is ~0.11 m, so a dot moves every frame at any road speed.
    // Five was ~1.1 m, which stepped a car along in visible jumps at 14 m/s
    // (one update every ~78 ms) — the same judder the camera's own throttle
    // caused, on the renderer that has no models to draw.
    const key = traffic
      .map((car) => `${car.lat.toFixed(6)},${car.lon.toFixed(6)},${Math.round(car.headingDeg)}`)
      .join('|');
    if (key === this.trafficDotKey) {
      return;
    }
    this.trafficDotKey = key;
    const data: FeatureCollection<Point> = {
      type: 'FeatureCollection',
      features: traffic.map((car) => ({
        type: 'Feature',
        properties: { heading: car.headingDeg },
        geometry: { type: 'Point', coordinates: [car.lon, car.lat] },
      })),
    };
    const source = map.getSource(TRAFFIC_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data);
      return;
    }
    map.addSource(TRAFFIC_SOURCE, { type: 'geojson', data });
    // Under a player's dot and under every label, over the road line.
    const before = map.getLayer(MULTIPLAYER_LAYER)
      ? MULTIPLAYER_LAYER
      : map.getLayer(MULTIPLAYER_LABEL_LAYER)
        ? MULTIPLAYER_LABEL_LAYER
        : undefined;
    map.addLayer(
      {
        id: TRAFFIC_LAYER,
        type: 'circle',
        source: TRAFFIC_SOURCE,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 4, 18, 7],
          'circle-color': '#fbbf24',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#111827',
        },
      },
      before,
    );
  }

  private removeTrafficDots(): void {
    const map = this.cityMap;
    if (!map) {
      return;
    }
    this.trafficDotKey = '';
    if (map.getLayer(TRAFFIC_LAYER)) {
      map.removeLayer(TRAFFIC_LAYER);
    }
    if (map.getSource(TRAFFIC_SOURCE)) {
      map.removeSource(TRAFFIC_SOURCE);
    }
  }

  /** Hand the room's paint to the custom layer, beside the cars it hit. */
  private setVehiclePaint(
    shots: readonly MultiplayerShot[],
    splats: readonly MultiplayerSplat[],
  ): void {
    if (!this.vehicle3d) {
      return;
    }
    this.vehicle3d.shots = shots;
    this.vehicle3d.splats = splats;
  }

  /** The room's splats, plus the marks the page's own traffic cars took. */
  private visibleSplats(): readonly MultiplayerSplat[] {
    const room = this.multiplayer.splats();
    if (!this.trafficSplats.length) {
      return room;
    }
    const now = Date.now();
    while (this.trafficSplats.length && now - this.trafficSplats[0].atMs > TRAFFIC_SPLAT_MS) {
      this.trafficSplats.shift();
    }
    const cars = this.vehicle3d?.traffic ?? [];
    const paintHeight = SPLAT_HEIGHT_RATIO * vehicleLengthMetres();
    const local: MultiplayerSplat[] = this.trafficSplats.map((splat) => {
      const car = cars.find((row) => row.id === splat.target);
      return {
        id: splat.id,
        shooter: splat.shooter,
        victim: splat.target,
        lat: car?.lat ?? splat.lat,
        lon: car?.lon ?? splat.lon,
        altitude: paintHeight,
        ageMs: now - splat.atMs,
      };
    });
    return local.length ? [...room, ...local] : room;
  }

  /**
   * Where a splat is drawn this frame: on the thing it hit, or where it broke.
   *
   * A mark fixed at the impact point slides off the back of the car the moment
   * the car drives on, so paint has to RIDE its target. The room names the
   * victim, so the page follows that row: the local car from its sampled pose,
   * another driver or the foe from its snapshot row, and a cruiser at the room
   * police unit nearest the impact. The ship and the road keep the fixed point
   * the room sent, at the ball's own height.
   */
  private splatAnchor(
    spot: MultiplayerSplat,
    state: Vehicle3dState,
    length: number,
  ): { lat: number; lon: number; altitudeMetres: number } {
    const paintHeight = SPLAT_HEIGHT_RATIO * length;
    const onCar = (lat: number, lon: number, altitude: number) => ({
      lat,
      lon,
      altitudeMetres: this.groundHeight(lat, lon) + Math.max(0, altitude) + paintHeight,
    });
    if (state.selfId && spot.victim === state.selfId) {
      const drawn = this.selfTrack.sample(performance.now());
      if (drawn) {
        return onCar(drawn.lat, drawn.lon, drawn.altitude ?? 0);
      }
    }
    const rider =
      (state.foe && spot.victim === state.foe.id ? state.foe : null) ??
      state.planes.find((player) => player.id === spot.victim) ??
      state.players.find((player) => player.id === spot.victim);
    if (rider) {
      return onCar(rider.lat, rider.lon, rider.altitude ?? 0);
    }
    if (spot.victim === 'police') {
      let nearest: { lat: number; lon: number } | null = null;
      let best = 12;
      for (const unit of this.multiplayer.police()) {
        const away = haversineMetres(spot.lat, spot.lon, unit.lat, unit.lon);
        if (away <= best) {
          best = away;
          nearest = unit;
        }
      }
      if (nearest) {
        return onCar(nearest.lat, nearest.lon, 0);
      }
    }
    return {
      lat: spot.lat,
      lon: spot.lon,
      altitudeMetres: this.groundHeight(spot.lat, spot.lon) + (spot.altitude ?? paintHeight),
    };
  }

  /**
   * How many metres one CSS pixel covers on the ground AT THIS POINT.
   *
   * The map's own camera answers it (`project` two points a ten-thousandth of a
   * degree apart), which is the only honest scale on a pitched view: the near
   * road and the horizon differ by an order of magnitude, and a size priced from
   * the map's centre zoom put a point-blank paintball at ~25 m — a purple cube
   * across the whole street, and the whole screen once the camera drove into it
   * (bench 2026-12-04). The zoom formula stays as the fallback for a map that
   * cannot project yet.
   */
  private metresPerPixelAt(lat: number, lon: number): number {
    const map = this.cityMap;
    const zoom = Math.max(2, Math.min(20, map?.getZoom() ?? CITY.zoom));
    const fallback = 156543.03392 / 2 ** zoom;
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      return fallback;
    }
    try {
      const here = map.project([lon, lat]);
      const near = map.project([lon + 0.00001, lat]);
      const pixels = Math.hypot(near.x - here.x, near.y - here.y);
      if (!Number.isFinite(pixels) || pixels < 0.001) {
        return fallback;
      }
      const metres = 0.00001 * 111_320 * Math.cos((lat * Math.PI) / 180);
      const scale = metres / pixels;
      return Number.isFinite(scale) && scale > 0 ? scale : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * The map's own ground height at a point, in metres above sea level.
   *
   * A custom layer's z=0 is SEA LEVEL, and what this page draws under the cars
   * is the AWS terrain surface — about 400 m up on a Phoenix street. MEASURED
   * (2026-12-04, `:8780` in Chromium on the box's own GPU): a car at z=0
   * projected **63 screen-heights below the frame** (ndc y -125.9) while the
   * same point at 397 m landed at ndc y 0.53, mid-frame. Every 3D model on this
   * page — car, traffic, turret, splat, paintball — was therefore drawn under a
   * surface the camera was standing on, which is exactly the shape of "I do not
   * see paintballs". The aircraft layer never needed this because an aircraft
   * reports its own altitude above the sea; a car sits on the ground.
   *
   * MapLibre hands a custom layer no terrain height, so it is asked here (and
   * cached: see `GROUND_CACHE_MS`). A map with no terrain, or one that cannot
   * answer, is 0 — the flat-street case, where z=0 IS the ground.
   */
  private groundHeight(lat: number, lon: number): number {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return 0;
    }
    const now = performance.now();
    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    const hit = this.groundCache.get(key);
    if (hit && now - hit.at < GROUND_CACHE_MS) {
      return hit.metres;
    }
    let metres = 0;
    try {
      const value = this.cityMap?.queryTerrainElevation([lon, lat]);
      if (typeof value === 'number' && Number.isFinite(value)) {
        metres = Math.max(0, value);
      }
    } catch {
      metres = 0;
    }
    if (this.groundCache.size > 256) {
      this.groundCache.clear();
    }
    this.groundCache.set(key, { metres, at: now });
    return metres;
  }

  /**
   * The RENDER matrix's own metres-per-pixel at a point, which is the only scale
   * that matches what is on screen.
   *
   * `metresPerPixelAt` asks `map.project`, and for a pitched chase camera that
   * answer disagrees with the matrix the custom layer is drawn with: MEASURED
   * (2026-12-04, `:8780` in Chromium on the box's GPU) it read 0.0036 m/px where
   * the same point drew at 0.0179 m/px, so `PAINTBALL_PIXELS` came out as a
   * 2.5-5 pixel fleck instead of 14 and a shot in flight was invisible. Here one
   * metre east is projected through the SAME `uMatrix` the shader gets, so a
   * ball priced from this is exactly as wide as it was asked to be, at any
   * pitch, altitude or zoom.
   *
   * A matrix that cannot answer (a degenerate projection, a zero w) falls back
   * to the map's own scale rather than drawing nothing.
   */
  private matrixMetresPerPixel(
    matrix: ArrayLike<number>,
    lat: number,
    lon: number,
    altitudeMetres: number,
    width: number,
    height: number,
  ): number {
    const fallback = this.metresPerPixelAt(lat, lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(width > 1) || !(height > 1)) {
      return fallback;
    }
    const units = mercatorUnitsPerMetre(lat);
    const x = mercatorX(lon);
    const y = mercatorY(lat);
    const z = Math.max(0, altitudeMetres) * units;
    const clip = (east: number, north: number): [number, number] => {
      const cx = matrix[0] * east + matrix[4] * north + matrix[8] * z + matrix[12];
      const cy = matrix[1] * east + matrix[5] * north + matrix[9] * z + matrix[13];
      const cw = matrix[3] * east + matrix[7] * north + matrix[11] * z + matrix[15];
      return [cx / cw, cy / cw];
    };
    const [ax, ay] = clip(x, y);
    const [eastX, eastY] = clip(x + units, y);
    const [northX, northY] = clip(x, y + units);
    // BOTH axes, and the wider one wins. Measuring EAST alone priced the ball
    // by the DEPTH direction, which a pitched camera foreshortens to nothing:
    // a ball 90 m up the road was measured at ~3 m a pixel and drawn as a 40 m
    // disc. Across the screen is the scale a person actually sees.
    const pixels = Math.max(
      Math.hypot((eastX - ax) * 0.5 * width, (eastY - ay) * 0.5 * height),
      Math.hypot((northX - ax) * 0.5 * width, (northY - ay) * 0.5 * height),
    );
    if (!Number.isFinite(pixels) || pixels < 1e-6) {
      return fallback;
    }
    const metres = 1 / pixels;
    return Number.isFinite(metres) && metres > 0 ? metres : fallback;
  }

  /**
   * One frame of cars: the same mercator math the aircraft use, a length priced
   * from the zoom, and a colour that means what the dot's colour meant.
   */
  /**
   * Turn the car's palette attribute on or off for the mesh about to draw.
   *
   * The sedan is the only mesh on this layer with per-vertex colour: its glass
   * and tyres must keep their own shade under the player's paint. Everything
   * else — the roof bar, the turret, a hydrant, a splat — has ONE colour, and
   * leaving the attribute bound to the car's buffer would tint it with the last
   * car's palette. The ball is the exception that proves the rule: its palette
   * is its own shaded shell, bound for the shot and released for the splat.
   */
  /**
   * Upload one mesh's placement for the next draw call.
   *
   * The placements this page builds are absolute mercator transforms, and the
   * GPU cannot add a 1e-8-scale vertex to a 1e6-scale translation in float32:
   * the low bits go, and an inspected car loses its panels (a bug found by
   * `?inspect=1`). With a view matrix in hand the placement is rewritten in the
   * camera's own frame — rotation applied, translation measured from the eye —
   * so what the GPU adds is a few metres to a few metres.
   */
  private setVehicleModel(
    gl: WebGLRenderingContext,
    state: Vehicle3dState,
    model: Float32Array,
  ): void {
    const view = state.view;
    if (!view) {
      gl.uniformMatrix4fv(state.uModel, false, model);
      return;
    }
    const out = new Float32Array(16);
    for (let column = 0; column < 3; column += 1) {
      const x = model[column * 4];
      const y = model[column * 4 + 1];
      const z = model[column * 4 + 2];
      out[column * 4] = view[0] * x + view[1] * y + view[2] * z;
      out[column * 4 + 1] = view[4] * x + view[5] * y + view[6] * z;
      out[column * 4 + 2] = view[8] * x + view[9] * y + view[10] * z;
    }
    const x = model[12];
    const y = model[13];
    const z = model[14];
    out[12] = view[0] * x + view[1] * y + view[2] * z + view[3];
    out[13] = view[4] * x + view[5] * y + view[6] * z + view[7];
    out[14] = view[8] * x + view[9] * y + view[10] * z + view[11];
    out[15] = 1;
    gl.uniformMatrix4fv(state.uModel, false, out);
  }

  /**
   * Split this frame's world-to-clip matrix into the projection and the view.
   *
   * MapLibre hands the custom layer a product (and, in v6, the projection it
   * used). A perspective projection has four non-zero cells, so the view falls
   * out of the product by division — no inversion, and no float32 cancellation:
   * the recovered translation is the camera's own position to double precision.
   * The projection is rebuilt from `fov`/`nearZ`/`farZ` and checked against the
   * one MapLibre handed over; a projection that does not match (a globe, a
   * future renderer) keeps the absolute product and the previous behaviour.
   */
  private vehicleProjection(
    gl: WebGLRenderingContext,
    input: maplibregl.CustomRenderMethodInput,
  ): { matrix: Float32Array; light: Float32Array; view: Float64Array | null } {
    const absolute = new Float32Array(
      input.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>,
    );
    const worldLight = this.vehicleSun();
    const fallback = { matrix: absolute, light: worldLight, view: null };
    const projection = input.projectionMatrix as unknown as ArrayLike<number>;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const near = input.nearZ;
    const far = input.farZ;
    if (!(width > 0) || !(height > 0) || !(input.fov > 0) || !(far > near)) {
      return fallback;
    }
    const aspect = width / height;
    const focal = 1 / Math.tan(input.fov / 2);
    const alpha = focal / aspect;
    const depth = (far + near) / (near - far);
    const offset = (2 * far * near) / (near - far);
    const expected = [
      alpha, 0, 0, 0,
      0, focal, 0, 0,
      0, 0, depth, -1,
      0, 0, offset, 0,
    ];
    for (let index = 0; index < 16; index += 1) {
      if (!(Math.abs(expected[index] - projection[index]) < 1e-3)) {
        return fallback;
      }
    }
    const main = input.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>;
    const row = (r: number): number[] => [main[r], main[4 + r], main[8 + r], main[12 + r]];
    const first = row(0).map((value) => value / alpha);
    const second = row(1).map((value) => value / focal);
    const third = row(3).map((value) => -value);
    const fourth = row(2).map((value, index) => (value - depth * third[index]) / offset);
    // A rigid view ends in (0, 0, 0, 1); anything else is not a view matrix.
    if (
      Math.abs(fourth[0]) > 1e-3 ||
      Math.abs(fourth[1]) > 1e-3 ||
      Math.abs(fourth[2]) > 1e-3 ||
      Math.abs(fourth[3] - 1) > 1e-3
    ) {
      return fallback;
    }
    const view = new Float64Array(12);
    for (let index = 0; index < 4; index += 1) {
      view[index] = first[index];
      view[4 + index] = second[index];
      view[8 + index] = third[index];
    }
    const [east, south, up] = worldLight;
    const light = new Float32Array([
      view[0] * east + view[1] * south + view[2] * up,
      view[4] * east + view[5] * south + view[6] * up,
      view[8] * east + view[9] * south + view[10] * up,
    ]);
    return { matrix: new Float32Array(expected), light, view };
  }

  /**
   * Bind a mesh's baked occlusion, or draw it at full shade.
   *
   * A disabled attribute takes a CONSTANT in WebGL1, which is what lets one
   * program draw the baked saloon (no AO) beside a generated boss (AO) without
   * a second buffer or a branch in the shader.
   */
  private setVehicleShade(
    gl: WebGLRenderingContext,
    state: Vehicle3dState,
    buffer: WebGLBuffer | null,
  ): void {
    if (state.aShade < 0) {
      return;
    }
    if (!buffer) {
      gl.disableVertexAttribArray(state.aShade);
      gl.vertexAttrib1f(state.aShade, 1);
      return;
    }
    gl.enableVertexAttribArray(state.aShade);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.vertexAttribPointer(state.aShade, 1, gl.FLOAT, false, 0, 0);
  }

  private setVehicleVertexColor(
    gl: WebGLRenderingContext,
    state: Vehicle3dState,
    on: boolean,
  ): void {
    if (state.aColor >= 0) {
      if (on) {
        gl.enableVertexAttribArray(state.aColor);
      } else {
        gl.disableVertexAttribArray(state.aColor);
      }
    }
    gl.uniform1f(state.uVertexColor, on ? 1 : 0);
  }

  /**
   * Point the palette attribute at a mesh's own colours, or turn it off.
   *
   * The car, the far car and the traffic already worked this way; the plane, the
   * monsters and the hydrant are the same statement one level down — a canopy, a
   * dorsal plate and a chrome bonnet are parts of ONE body and cannot be an
   * `uColor`. A mesh with no palette (a ball, a roof bar) is drawn at `uColor`
   * exactly as before, which is why this takes a buffer and not a mesh.
   */
  private bindVehiclePalette(
    gl: WebGLRenderingContext,
    state: Vehicle3dState,
    colours: WebGLBuffer | null,
  ): void {
    if (!colours || state.aColor < 0) {
      this.setVehicleVertexColor(gl, state, false);
      return;
    }
    gl.enableVertexAttribArray(state.aColor);
    gl.bindBuffer(gl.ARRAY_BUFFER, colours);
    gl.vertexAttribPointer(state.aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.uniform1f(state.uVertexColor, 1);
  }

  private renderVehicleModels(
    gl: WebGLRenderingContext,
    input: maplibregl.CustomRenderMethodInput,
  ): void {
    const state = this.vehicle3d;
    // The lake's landmark is drawn from where the CAMERA is, not from the car:
    // the view can be looking at the water from a street that is not on it, and
    // a berth twelve kilometres away is not worth a draw call.
    const centre = this.cityMap?.getCenter();
    const drawShip =
      !!state &&
      state.shipCount > 0 &&
      shipInReach(
        centre ? { lat: centre.lat, lon: centre.lng } : null,
        USS_ARIZONA_BERTH,
        USS_ARIZONA_REACH_KM,
      );
    if (
      !state ||
      (!drawShip &&
        !state.players.length &&
        !state.planes.length &&
        !state.foe &&
        !state.traffic.length &&
        !state.shots.length &&
        !state.splats.length &&
        !this.hydrantInstances.length)
    ) {
      return;
    }
    const length = vehicleLengthMetres();
    gl.useProgram(state.program);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);

    const frame = this.vehicleProjection(gl, input);
    // Paint is sized from the ABSOLUTE product, which is still the matrix a
    // point on the map projects through; the model matrices use the frame.
    const absolute = input.defaultProjectionData.mainMatrix as unknown as number[];
    gl.uniformMatrix4fv(state.uMatrix, false, frame.matrix);
    const [lx, ly, lz] = frame.light;
    const lightScale = Math.hypot(lx, ly, lz) || 1;
    gl.uniform3f(state.uLight, lx / lightScale, ly / lightScale, lz / lightScale);
    // The third column transforms world up into the same space as the normals.
    const view = frame.view;
    if (view) {
      const scale = Math.hypot(view[2], view[6], view[10]) || 1;
      gl.uniform3f(state.uSky, view[2] / scale, view[6] / scale, view[10] / scale);
    } else {
      gl.uniform3f(state.uSky, 0, 0, 1);
    }
    // The hour's sheen, set once for the layer: a noon car has sky to mirror, a
    // night one has the street's lamps and very little else.
    const hour = this.timeOfDay();
    gl.uniform1f(state.uGloss, hour === 'night' ? 0.1 : hour === 'dusk' ? 0.3 : 0.2);
    if (hour === 'night') {
      gl.uniform3f(state.uSunTint, 0.28, 0.36, 0.52);
      gl.uniform3f(state.uAmbient, 0.48, 0.56, 0.74);
    } else if (hour === 'dusk') {
      gl.uniform3f(state.uSunTint, 1.15, 0.74, 0.46);
      gl.uniform3f(state.uAmbient, 0.88, 0.82, 0.94);
    } else {
      gl.uniform3f(state.uSunTint, 1.04, 1.0, 0.93);
      gl.uniform3f(state.uAmbient, 1, 1, 1);
    }
    state.view = frame.view;
    // Cars, props and the roof marker are SHADED boxes; the paint block below
    // turns this off so a shot keeps its own colour on every face.
    gl.uniform1f(state.uUnlit, 0);
    // Nothing is drawn with a palette until a car is: a roof bar, a turret, a
    // hydrant and a ball all carry one colour.
    this.setVehicleVertexColor(gl, state, false);
    gl.bindBuffer(gl.ARRAY_BUFFER, state.positions);
    gl.enableVertexAttribArray(state.aPos);
    gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, state.normals);
    gl.enableVertexAttribArray(state.aNormal);
    gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
    this.setVehicleShade(gl, state, state.shade);
    if (state.aColor >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, state.colours);
      gl.vertexAttribPointer(state.aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0);
    }
    this.setVehicleVertexColor(gl, state, true);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.indices);
    // Measured AT THE CAR, not at the view's centre. A pitched camera's scale
    // changes by an order of magnitude between the near road and the horizon,
    // so a centre-priced tier drew the car under the camera and the one 200 m
    // up the road at the same detail (seen in a headless probe, 2026-12-07: one
    // car, ~10 px on screen, still reported "detail"). Two `project` calls per
    // car is the honest price of the right answer.
    let bound: 'detail' | 'simple' | null = null;
    this.lodDetail = 0;
    this.lodSimple = 0;
    this.shadedCars = 0;
    const shadeCar = (lat: number, lon: number, bearing: number, size: number, altitude = 0) => {
      const shade = this.vehicleShade?.(lat, lon, bearing, size, altitude);
      if (shade) gl.uniform4f(state.uBuildingShade, ...shade);
      return shade?.some(value => value > 0);
    };
    const startedMs = performance.now();
    for (const player of state.players) {
      if (shadeCar(player.lat, player.lon, player.bearing, length, player.altitude)) this.shadedCars++;
      const tier = carTier(length, this.metresPerPixelAt(player.lat, player.lon));
      if (tier !== bound) {
        bound = tier;
        gl.uniform1f(state.uSedan, tier === 'detail' ? 1 : 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, tier === 'detail' ? state.positions : state.simplePositions);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(
          gl.ARRAY_BUFFER,
          tier === 'detail' ? state.normals : state.simpleNormals,
        );
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(gl, state, tier === 'detail' ? state.shade : state.simpleShade);
        if (state.aColor >= 0) {
          gl.bindBuffer(gl.ARRAY_BUFFER, tier === 'detail' ? state.colours : state.simpleColours);
          gl.vertexAttribPointer(state.aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0);
        }
        gl.bindBuffer(
          gl.ELEMENT_ARRAY_BUFFER,
          tier === 'detail' ? state.indices : state.simpleIndices,
        );
      }
      if (tier === 'detail') {
        this.lodDetail += 1;
      } else {
        this.lodSimple += 1;
      }
      const colour = vehicleColor({
        self: player.id === state.selfId,
        alive: player.health > 0,
      });
      gl.uniform3f(state.uColor, colour[0], colour[1], colour[2]);
      this.setVehicleModel(gl, state, vehicleModelMatrix({
          lat: player.lat,
          lon: player.lon,
          headingDeg: player.bearing,
          lengthMetres: length,
          altitudeMetres: this.groundHeight(player.lat, player.lon) + (player.altitude ?? 0),
          // A wrecked car rolls onto its side instead of blinking out: the
          // room respawns it a few seconds later, and a vanishing car reads as
          // a rendering fault rather than as a loss.
          rollDeg: this.wreckRoll(player.id),
        }),
      );
      gl.drawElements(
        gl.TRIANGLES,
        tier === 'detail' ? state.count : state.simpleCount,
        gl.UNSIGNED_SHORT,
        0,
      );
    }
    gl.uniform1f(state.uSedan, 0);
    this.noteVehiclePerf(performance.now() - startedMs);
    // The roof turret, over each player's own car: a barrel aimed where the gun
    // is POINTED, which is not always where the car faces — the room turns it on
    // its own mount and reports the bearing (see `stepTurret`).
    if (state.turretCount && state.players.length) {
      // One colour: reading the car's palette would tint the barrel with the
      // last player's paint.
      this.setVehicleVertexColor(gl, state, false);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.turretPositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.turretNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.turretShade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.turretIndices);
      const mount = policeColor();
      gl.uniform3f(state.uColor, mount[0], mount[1], mount[2]);
      for (const player of state.players) {
        if (player.health <= 0) {
          // A wrecked car has no turret: it is a shell until it respawns.
          continue;
        }
        shadeCar(player.lat, player.lon, player.turret ?? player.bearing, length, player.altitude);
        this.setVehicleModel(gl, state, vehicleModelMatrix({
            lat: player.lat,
            lon: player.lon,
            // The room omits the turret while it sits on the nose, so the nose
            // is the fallback and a page built before the turret still draws.
            headingDeg: player.turret ?? player.bearing,
            lengthMetres: length,
            altitudeMetres: this.groundHeight(player.lat, player.lon) + (player.altitude ?? 0),
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.turretCount, gl.UNSIGNED_SHORT, 0);
      }
    }
    gl.uniform4f(state.uBuildingShade, 0, 0, 0, 0);
    // Fliers, as PLANES: the world page's aeroplane at an honest 11 m span and
    // the room's altitude stacked on the terrain under it. Drawn after the cars
    // and before the road's traffic, whose block re-binds the car buffers.
    if (state.planeCount && state.planes.length) {
      // The airframe is white, so the player's paint still tints the plane — and
      // the canopy, the tyres and the prop keep their own shades under it.
      this.bindVehiclePalette(gl, state, state.planeColours);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.planePositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.planeNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.planeShade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.planeIndices);
      for (const plane of state.planes) {
        const colour = vehicleColor({
          self: plane.id === state.selfId,
          alive: plane.health > 0,
        });
        gl.uniform3f(state.uColor, colour[0], colour[1], colour[2]);
        this.setVehicleModel(gl, state, planeModelMatrix({
            lat: plane.lat,
            lon: plane.lon,
            headingDeg: plane.bearing,
            spanMetres: PLANE_SPAN_M,
            // The room's altitude is above the STREET; a custom layer's z is
            // sea level, so the ground under the plane is added here.
            altitudeMetres:
              this.groundHeight(plane.lat, plane.lon) + Math.max(0, plane.altitude),
            // The room's trim and bank, drawn: a plane that climbs without
            // changing its attitude is a lift with wings, and one that turns
            // level is a car in the sky. Both come from the room's own wheel
            // and nose, so every flier on screen is angled the way it flies.
            pitchDeg: plane.pitch ?? 0,
            rollDeg: plane.roll ?? 0,
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.planeCount, gl.UNSIGNED_SHORT, 0);
      }
      // The main rotor, on its own pass: the blades turn about the mast while
      // the body takes the room's heading, trim and bank. A wrecked flier's
      // rotor is still, so the scene says "down" without a second mesh.
      if (state.rotorCount) {
        this.bindVehiclePalette(gl, state, state.rotorColours);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.rotorPositions);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.rotorNormals);
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(gl, state, state.rotorShade);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.rotorIndices);
        // The rotor's palette is its own (near-black carbon), so the player's
        // paint must not tint it: white leaves the baked colours alone.
        gl.uniform3f(state.uColor, 1, 1, 1);
        const spin = performance.now() * 0.012;
        for (const plane of state.planes) {
          this.setVehicleModel(gl, state, helicopterRotorMatrix({
              lat: plane.lat,
              lon: plane.lon,
              headingDeg: plane.bearing,
              spanMetres: PLANE_SPAN_M,
              altitudeMetres:
                this.groundHeight(plane.lat, plane.lon) + Math.max(0, plane.altitude),
              pitchDeg: plane.pitch ?? 0,
              rollDeg: plane.roll ?? 0,
            }, plane.health > 0 ? spin : 0),
          );
          gl.drawElements(gl.TRIANGLES, state.rotorCount, gl.UNSIGNED_SHORT, 0);
        }
      }
    }
    // The foe, as the city's own monster: a body and two limbs that swing
    // from the shoulder. Its own meshes per side, because a limb rotating about
    // its middle would saw through the body, and because the shape is what
    // tells a driver that the thing over the road is not another player's
    // plane.
    const foeKind = bossKindOf(state.foe?.id);
    const boss = foeKind ? state.bosses[foeKind] : null;
    if (state.foe && foeKind && boss) {
      this.bindVehiclePalette(gl, state, boss.body.colours);
      // One clock decides the beat and the stride; the matrices below read it,
      // so a limb cannot beat on a different tick from the body it hangs off.
      const clock = performance.now();
      const pose = {
        lat: state.foe.lat,
        lon: state.foe.lon,
        headingDeg: state.foe.bearing,
        // The room reports height above the STREET; a custom layer's z is sea
        // level, so the ground under the monster is added here. A walker's
        // reported height is 0 and its mesh starts at its feet, so a kaiju and
        // an ape stand on the road while the bird rides over it.
        altitudeMetres:
          this.groundHeight(state.foe.lat, state.foe.lon) +
          Math.max(0, state.foe.altitude),
      };
      // The monster's palette IS its colour (hide, belly, plates, eye), so the
      // uniform is white: multiplying by the profile's own green would tint the
      // pale belly and the amber eye green with it. The profile colour is still
      // the boss bar's emblem, which is where a driver reads which beast it is.
      gl.uniform3f(state.uColor, PALETTE_WHITE[0], PALETTE_WHITE[1], PALETTE_WHITE[2]);
      gl.bindBuffer(gl.ARRAY_BUFFER, boss.body.positions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, boss.body.normals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, boss.body.shade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, boss.body.indices);
      this.setVehicleModel(gl, state, bossBodyMatrix(foeKind, pose, clock));
      gl.drawElements(gl.TRIANGLES, boss.body.count, gl.UNSIGNED_SHORT, 0);

      // Legs next, each from its own hip: this is what makes a walker step
      // instead of rocking on the spot. Drawn before the arms so a hanging fist
      // paints over a thigh rather than behind it.
      for (const side of [1, -1] as const) {
        const mesh = side === 1 ? boss.legRight : boss.legLeft;
        // The phoenix has no legs; an empty element buffer is a draw nobody wants.
        if (!mesh.count) {
          continue;
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.positions);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.normals);
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(gl, state, mesh.shade);
        this.bindVehiclePalette(gl, state, mesh.colours);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
        this.setVehicleModel(gl, state, bossLegMatrix(foeKind, pose, side, clock));
        gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
      }

      for (const side of [1, -1] as const) {
        const mesh = side === 1 ? boss.right : boss.left;
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.positions);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.normals);
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(gl, state, mesh.shade);
        this.bindVehiclePalette(gl, state, mesh.colours);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
        this.setVehicleModel(gl, state, bossLimbMatrix(foeKind, pose, side, clock));
        gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
      }

      // The footfalls: a ring of dust where each planted foot meets the road.
      // Unlit on purpose — it is a mark on the ground, not a lit object, and a
      // flat disc shaded like a body turns into a bright plate under the sun.
      // Its fade is a COLOUR, because this layer has no blending: fresh dust,
      // then the colour of the asphalt it lies on, at which point it is gone.
      if (state.dustCount) {
        this.setVehicleVertexColor(gl, state, false);
        gl.uniform1f(state.uUnlit, 1);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.dustPositions);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.dustNormals);
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(gl, state, state.dustShade);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.dustIndices);
        for (const side of [1, -1] as const) {
          const fall = bossFootfall(foeKind, clock, side);
          if (fall.strength <= 0.002) {
            continue;
          }
          const dust = [205, 198, 184];
          const asphalt = [72, 74, 78];
          gl.uniform3f(
            state.uColor,
            (asphalt[0] + (dust[0] - asphalt[0]) * fall.strength) / 255,
            (asphalt[1] + (dust[1] - asphalt[1]) * fall.strength) / 255,
            (asphalt[2] + (dust[2] - asphalt[2]) * fall.strength) / 255,
          );
          this.setVehicleModel(gl, state, bossFootfallMatrix(foeKind, pose, side, clock));
          gl.drawElements(gl.TRIANGLES, state.dustCount, gl.UNSIGNED_SHORT, 0);
        }
        // Back to lit bodies: the traffic drawn next is shaded, not painted on.
        gl.uniform1f(state.uUnlit, 0);
      }
    }
    // The road's own cars, in ordinary paints: orange and sky blue already mean
    // SELF and ANOTHER PLAYER, and a traffic car is neither.
    // The traffic needs its OWN buffers bound again: the turret block above
    // rebound them, and a car drawn with the turret's (shorter) index buffer is
    // `GL_INVALID_OPERATION: glDrawElements: Insufficient buffer size` — the
    // whole road silently missing from a room where a turret was drawn first
    // (measured 2026-12-04, 931 draws and not one traffic car on screen).
    // Two bodies now, so the buffers are bound per body rather than once: a
    // block of saloons is one bind, then the truck, then back. The palette is
    // still per car (it is the paint, which every body wears).
    this.setVehicleVertexColor(gl, state, true);
    let boundBody: 'saloon' | 'truck' | 'police' | null = null;
    for (let index = 0; index < state.traffic.length; index += 1) {
      const car = state.traffic[index];
      // A cruiser is its own body: the saloon shape in black-and-white with a
      // push bar. It used to be a tinted saloon, which is why every police car
      // on the road was "a dark car with a light bar" rather than a cruiser.
      const body = car.police ? 'police' : trafficBodyAt(index);
      shadeCar(car.lat, car.lon, car.headingDeg, body === 'truck' ? MONSTER_TRUCK_LENGTH_M : length);
      if (body !== boundBody) {
        boundBody = body;
        gl.uniform1f(state.uSedan, body === 'truck' ? 0 : 1);
        const truck = body === 'truck';
        const police = body === 'police';
        gl.bindBuffer(
          gl.ARRAY_BUFFER,
          police ? state.policePositions : truck ? state.truckPositions : state.positions,
        );
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(
          gl.ARRAY_BUFFER,
          police ? state.policeNormals : truck ? state.truckNormals : state.normals,
        );
        gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
        this.setVehicleShade(
          gl,
          state,
          police ? null : truck ? state.truckShade : state.shade,
        );
        if (state.aColor >= 0) {
          gl.bindBuffer(
            gl.ARRAY_BUFFER,
            police ? state.policeColours : truck ? state.truckColours : state.colours,
          );
          gl.vertexAttribPointer(state.aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0);
        }
        gl.bindBuffer(
          gl.ELEMENT_ARRAY_BUFFER,
          police ? state.policeIndices : truck ? state.truckIndices : state.indices,
        );
      }
      // The livery is already in the palette; white leaves those bytes alone.
      const colour = body === 'police' ? [1, 1, 1] : trafficColor(car.tone);
      gl.uniform3f(state.uColor, colour[0], colour[1], colour[2]);
      this.setVehicleModel(gl, state, vehicleModelMatrix({
          lat: car.lat,
          lon: car.lon,
          headingDeg: car.headingDeg,
          // The truck's own length, not the saloon's: its proportions are the
          // mesh's, and drawing it at 4.6 m would make a squat tractor.
          lengthMetres: body === 'truck' ? MONSTER_TRUCK_LENGTH_M : length,
          altitudeMetres: this.groundHeight(car.lat, car.lon),
        }),
      );
      gl.drawElements(
        gl.TRIANGLES,
        body === 'truck'
          ? state.truckCount
          : body === 'police'
            ? state.policeCount
            : state.count,
        gl.UNSIGNED_SHORT,
        0,
      );
    }
    gl.uniform1f(state.uSedan, 0);
    gl.uniform4f(state.uBuildingShade, 0, 0, 0, 0);
    // The roof bars, last: a cruiser's livery is the body above, and the
    // flashing red-and-blue is what makes it a police car at fourteen pixels.
    if (state.lightCount && state.traffic.some((car) => car.police)) {
      gl.uniform1f(state.uSedan, 2);
      // A roof bar is one colour: the body's palette would make it wear the
      // last car's paint between flashes.
      this.setVehicleVertexColor(gl, state, false);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.lightPositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.lightNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.lightShade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.lightIndices);
      const flash = policeLightColor(performance.now());
      gl.uniform3f(state.uColor, flash[0], flash[1], flash[2]);
      for (const car of state.traffic) {
        if (!car.police) {
          continue;
        }
        this.setVehicleModel(gl, state, vehicleModelMatrix({
            lat: car.lat,
            lon: car.lon,
            headingDeg: car.headingDeg,
            lengthMetres: length,
            // The roof bars are part of the CAR, so they ride the same ground
            // the body does. Left out, they were the one piece of a cruiser
            // drawn at sea level under a 397 m street — a police car with no
            // lights (measured 2026-12-04, same root cause as the ball).
            altitudeMetres: this.groundHeight(car.lat, car.lon),
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.lightCount, gl.UNSIGNED_SHORT, 0);
      }
      gl.uniform1f(state.uSedan, 0);
    }
    // The street's own hydrants, standing UP. A sprite is anchored at its base
    // and has no height, so at the hood camera a hydrant was a picture lying on
    // the pavement. A knocked one keeps its sprite (the sprite filter leaves
    // those to the symbol layer), because the physics has already thrown its
    // body somewhere and an upright mesh under a "this is down" sprite is two
    // answers to one question.
    if (state.hydrantCount && this.hydrantInstances.length) {
      gl.bindBuffer(gl.ARRAY_BUFFER, state.hydrantPositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.hydrantNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.hydrantShade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.hydrantIndices);
      // Red body, silver bonnet, brass nut: the palette carries the whole of it,
      // so the uniform is white (see `HYDRANT_PARTS`).
      this.bindVehiclePalette(gl, state, state.hydrantColours);
      gl.uniform3f(state.uColor, PALETTE_WHITE[0], PALETTE_WHITE[1], PALETTE_WHITE[2]);
      for (const hydrant of this.hydrantInstances) {
        this.setVehicleModel(gl, state, hydrantModelMatrix({
            lat: hydrant.lat,
            lon: hydrant.lon,
            headingDeg: hydrant.headingDeg,
            altitudeMetres: this.groundHeight(hydrant.lat, hydrant.lon),
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.hydrantCount, gl.UNSIGNED_SHORT, 0);
      }
    }
    // The lake's own landmark. One body, one draw call, drawn before the paint
    // so a splat over her stern still lands on top of her: a 185 m ship is the
    // only thing here that sits on water, and her waterline is the mesh's z = 0.
    if (drawShip) {
      gl.bindBuffer(gl.ARRAY_BUFFER, state.shipPositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.shipNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.shipShade);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.shipIndices);
      // Grey hull, brown deck, black funnel caps: the palette is the whole of
      // it, so the uniform is white (see `USS_ARIZONA_PARTS`).
      this.bindVehiclePalette(gl, state, state.shipColours);
      gl.uniform3f(state.uColor, PALETTE_WHITE[0], PALETTE_WHITE[1], PALETTE_WHITE[2]);
      // Her altitude is the lake's surface: the map's own elevation under her,
      // because z = 0 in a custom layer is sea level and Tempe is 355 m above it.
      this.setVehicleModel(
        gl,
        state,
        ussArizonaModelMatrix(
          this.groundHeight(USS_ARIZONA_BERTH.lat, USS_ARIZONA_BERTH.lon),
          performance.now(),
        ),
      );
      gl.drawElements(gl.TRIANGLES, state.shipCount, gl.UNSIGNED_SHORT, 0);
    }
    // The paint, last and over everything: the room owns both positions, so a
    // ball in flight and a splat on a car are the same numbers the points were
    // paid on. A ball rides its own altitude, which is what makes a lob an arc.
    if (state.shots.length || state.splats.length) {
      // Paint is drawn UNLIT: MEASURED on the box (2026-12-04) a shooter whose
      // golden-angle hue landed at 35° drew a ball whose unlit faces were
      // (0.91, 0.64, 0.25) and whose shaded ones were a third of that — a khaki
      // block on a khaki road that read as roadside furniture, not as a shot.
      this.setVehicleVertexColor(gl, state, false);
      gl.uniform1f(state.uUnlit, 1);
      // And it is drawn WITHOUT the depth test, because the map's depth buffer
      // rejects every fragment of it. MEASURED on the box (2026-12-04, headed
      // Chromium on :8780, drive + roam + joined room + six shots): the paint
      // draws ran (1,300 of them a run, 36 indices each, uMatrix/uModel/uColor
      // all set), the ball rasterised at its own screen position, and a
      // full-framebuffer scan for the colour it was drawing found ZERO pixels —
      // while the SAME draw re-issued with depthFunc(ALWAYS) painted 1,258
      // pixels at (703..736, 268..304). So the geometry, matrix and colour are
      // right and the comparison is what hid it, at every altitude from ground
      // level to 398 m. Paint is the room's own marker and the one thing on
      // this page a person has to be able to follow, so it is an overlay.
      gl.disable(gl.DEPTH_TEST);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.ballPositions);
      gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.ballNormals);
      gl.vertexAttribPointer(state.aNormal, 3, gl.FLOAT, false, 0, 0);
      this.setVehicleShade(gl, state, state.ballShade);
      // The ball's palette is its baked shell, multiplied by the shooter's
      // paint: without it the sphere is a flat disc with no side to it.
      this.bindVehiclePalette(gl, state, state.ballColours);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.ballIndices);
      for (const shot of state.shots) {
        // Priced at the BALL's own position, not at the map's centre zoom: a
        // pitched chase camera has very different metres-per-pixel at the road
        // under it and at the horizon, and a centre-zoom price made a point-blank
        // shaft a 25 m cube that covered the street (bench 2026-12-04).
        const shotGround = this.groundHeight(shot.lat, shot.lon);
        const shotAltitude = shotGround + shot.altitude;
        const ball = sizedBallMetres(
          PAINTBALL_PIXELS,
          this.matrixMetresPerPixel(
            absolute,
            shot.lat,
            shot.lon,
            shotAltitude,
            gl.drawingBufferWidth,
            gl.drawingBufferHeight,
          ),
        );
        // Each shooter's paint is their own, so a mark says WHO fired it: the
        // splat on a car is the same colour as the ball that made it.
        // A rim of the same paint, washed toward white, drawn slightly larger
        // UNDER the ball: at four pixels a plain cube reads as dust, and a shot
        // nobody can follow is a shot that cannot be aimed. The paint itself is
        // set by the lines below, so the halo never borrows another player's.
        const paint = paintColorFor(shot.shooter);
        const halo = paintGlow(paint);
        // The tail: ghosts of where this ball WAS, shrunk with age and drawn
        // before it, so a shot reads as a comet instead of a single ball
        // blinking out. The newest stored point is this frame's own position,
        // so the tail starts one behind it rather than under the ball. The tail
        // is paint only: a halo on every ghost stacked into one big bright
        // circle whenever the camera was moving slowly.
        const trail = this.shotPath.get(shot.id);
        if (trail && trail.length > 1) {
          const ghosts = [0.8, 0.64, 0.48, 0.34, 0.22];
          for (let step = 0; step < ghosts.length; step += 1) {
            const behind = trail[trail.length - 2 - step];
            if (!behind) {
              break;
            }
            gl.uniform3f(state.uColor, paint[0], paint[1], paint[2]);
            this.setVehicleModel(gl, state, paintballMatrix({
                lat: behind.lat,
                lon: behind.lon,
                altitudeMetres: this.groundHeight(behind.lat, behind.lon) + behind.altitude,
                sizeMetres: ball * ghosts[step],
              }),
            );
            gl.drawElements(gl.TRIANGLES, state.ballCount, gl.UNSIGNED_SHORT, 0);
          }
        }
        gl.uniform3f(state.uColor, halo[0], halo[1], halo[2]);
        this.setVehicleModel(gl, state, paintballMatrix({
            lat: shot.lat,
            lon: shot.lon,
            altitudeMetres: shotAltitude,
            sizeMetres: ball * PAINTBALL_HALO,
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.ballCount, gl.UNSIGNED_SHORT, 0);
        gl.uniform3f(state.uColor, paint[0], paint[1], paint[2]);
        this.setVehicleModel(gl, state, paintballMatrix({
            lat: shot.lat,
            lon: shot.lon,
            altitudeMetres: shotAltitude,
            sizeMetres: ball,
          }),
        );
        gl.drawElements(gl.TRIANGLES, state.ballCount, gl.UNSIGNED_SHORT, 0);
      }
      // A splat is a PATTERN, not a ball: a ragged body and thrown droplets,
      // all the shooter's flat colour (the ball's baked seam would make a
      // car-sized mark look like a beach ball). `splatPattern` seeds the lobes
      // from the room's splat id, so a mark is irregular between hits and still
      // for the 2.5 s it lives.
      this.setVehicleVertexColor(gl, state, false);
      for (const spot of state.splats) {
        const paint = paintColorFor(spot.shooter);
        const anchor = this.splatAnchor(spot, state, length);
        const splat = sizedSplatMetres(
          length,
          this.matrixMetresPerPixel(
            absolute,
            anchor.lat,
            anchor.lon,
            anchor.altitudeMetres,
            gl.drawingBufferWidth,
            gl.drawingBufferHeight,
          ),
        );
        gl.uniform3f(state.uColor, paint[0], paint[1], paint[2]);
        for (const lobe of splatPattern(spot.id)) {
          const offset = Math.hypot(lobe.east, lobe.north) * splat;
          const bearing = (Math.atan2(lobe.east, lobe.north) * 180) / Math.PI;
          const at =
            offset > 0 ? offsetPoint(anchor.lat, anchor.lon, offset, bearing) : anchor;
          this.setVehicleModel(gl, state, paintballMatrix({
              lat: at.lat,
              lon: at.lon,
              altitudeMetres: anchor.altitudeMetres,
              sizeMetres: splat * lobe.size,
            }),
          );
          gl.drawElements(gl.TRIANGLES, state.ballCount, gl.UNSIGNED_SHORT, 0);
        }
      }
      // Back to shaded, for the cars the next frame draws first.
      gl.uniform1f(state.uUnlit, 0);
      gl.enable(gl.DEPTH_TEST);
    }
    gl.disableVertexAttribArray(state.aPos);
    gl.disableVertexAttribArray(state.aNormal);
    if (state.aColor >= 0) {
      gl.disableVertexAttribArray(state.aColor);
    }
    gl.disable(gl.DEPTH_TEST);
  }

  private disposeVehicle3d(): void {
    const state = this.vehicle3d;
    this.vehicle3d = null;
    if (!state) {
      return;
    }
    try {
      const { gl } = state;
      gl.deleteBuffer(state.positions);
      gl.deleteBuffer(state.normals);
      if (state.shade) gl.deleteBuffer(state.shade);
      gl.deleteBuffer(state.colours);
      gl.deleteBuffer(state.indices);
      gl.deleteBuffer(state.lightPositions);
      gl.deleteBuffer(state.lightNormals);
      gl.deleteBuffer(state.lightIndices);
      gl.deleteBuffer(state.turretPositions);
      gl.deleteBuffer(state.turretNormals);
      gl.deleteBuffer(state.turretIndices);
      gl.deleteBuffer(state.ballPositions);
      gl.deleteBuffer(state.ballNormals);
      if (state.ballColours) gl.deleteBuffer(state.ballColours);
      gl.deleteBuffer(state.ballIndices);
      gl.deleteBuffer(state.hydrantPositions);
      gl.deleteBuffer(state.hydrantNormals);
      gl.deleteBuffer(state.hydrantIndices);
      gl.deleteBuffer(state.planePositions);
      gl.deleteBuffer(state.planeNormals);
      gl.deleteBuffer(state.planeIndices);
      gl.deleteBuffer(state.rotorPositions);
      gl.deleteBuffer(state.rotorNormals);
      if (state.rotorShade) gl.deleteBuffer(state.rotorShade);
      if (state.rotorColours) gl.deleteBuffer(state.rotorColours);
      gl.deleteBuffer(state.rotorIndices);
      gl.deleteProgram(state.program);
    } catch {
      // The map may already have taken its context down with it.
    }
  }

  /** The ripple phase a water tile is showing, and its clock. */
  private waterPhase = 0;
  private waterTimer: ReturnType<typeof setInterval> | null = null;

  private nightTextures?: boolean;
  private textureHour?: TimeOfDay;
  private textureWorker?: Worker;
  private textureFrame = 0;
  private readonly palettes = new Map<TimeOfDay, ReturnType<typeof streetTextures>>();

  /** Prepare all three fixed palettes once, before the first clock change. */
  private prepareStreetTextures(map: maplibregl.Map): void {
    try {
      const worker = new Worker(new URL('./drive-textures.worker', import.meta.url), {type: 'module'});
      this.textureWorker = worker;
      const stop = () => {
        worker.terminate();
        if (this.textureWorker === worker) this.textureWorker = undefined;
      };
      worker.onmessage = ({data}: MessageEvent<{hour: TimeOfDay; images: ReturnType<typeof streetTextures>}>) => {
        if (this.textureWorker !== worker || this.cityMap !== map) return;
        this.palettes.set(data.hour, data.images);
        if (this.waitingForPalette === data.hour) this.updateStreetTextures(map, data.hour);
        if (this.palettes.size === 3) stop();
      };
      worker.onerror = () => {
        stop();
        if (this.cityMap === map && this.waitingForPalette) {
          this.updateStreetTextures(map, this.waitingForPalette);
        }
      };
      for (const hour of ['dusk', 'day', 'night']) worker.postMessage(hour);
    } catch {
      // An embedded browser may disable workers. Generate on demand there.
      this.textureWorker?.terminate();
      this.textureWorker = undefined;
    }
  }

  private waitingForPalette?: TimeOfDay;

  private updateStreetTextures(map: maplibregl.Map, hour: TimeOfDay): void {
    if (this.textureHour === hour && !this.waitingForPalette) return;
    cancelAnimationFrame(this.textureFrame);
    this.textureHour = hour;
    let images = this.palettes.get(hour);
    if (!images && this.textureWorker) {
      this.waitingForPalette = hour;
      return;
    }
    this.waitingForPalette = undefined;
    if (!images) {
      images = streetTextures(hour);
      this.palettes.set(hour, images);
    }
    const palette = images;
    let index = 0;
    const advance = () => {
      if (this.cityMap !== map || this.textureHour !== hour) return;
      const end = Math.min(index + 2, palette.length);
      while (index < end) {
        const [id, image] = palette[index++];
        if (map.hasImage(id)) map.updateImage(id, image);
      }
      if (index < palette.length) this.textureFrame = requestAnimationFrame(advance);
    };
    this.textureFrame = requestAnimationFrame(advance);
  }

  private disposeCity(): void {
    cancelAnimationFrame(this.textureFrame);
    this.textureWorker?.terminate();
    this.textureWorker = undefined;
    this.textureHour = undefined;
    this.waitingForPalette = undefined;
    this.nightTextures = undefined;
    this.palettes.clear();
    this.stopWater();
    if (this.cityLoadTimer) {
      clearTimeout(this.cityLoadTimer);
      this.cityLoadTimer = null;
    }
    const map = this.cityMap;
    this.cityMap = null;
    this.reducedWorldResolution = false;
    this.lastLabelData = '';
    this.lastLabelUpload = -Infinity;
    this.slowDriveMs = this.cruiseRecoveryMs = 0;
    this.cityReady.set(false);
    this.vehicle3d = null;
    this.hydrantInstances = [];
    this.groundCache.clear();
    this.lastCityPaint = 0;
    this.collisionLayers = [];
    this.skylineFootprints.clear();
    this.wallFootprints.clear();
    this.collisionSources.clear();
    this.vehicleShade = undefined;
    this.lightingAnchor = undefined;
    this.newBuildingTiles = false;
    this.cancelLighting();
    if (this.lightingUrl) URL.revokeObjectURL(this.lightingUrl);
    this.lightingUrl = undefined;
    this.wallCache = null;
    this.wallsDirty = true;
    this.extrusionIds.set('');
    this.patternId.set('');
    this.imageryState.set('');
    this.groundIds.set('');
    this.civicKinds.set('');
    this.civicData = null;
    this.civicKey = '';
    this.facadeSwap.set('');
    this.stopPolice();
    this.clearSignBoards();
    this.clearSignage();
    this.intersections.set([]);
    this.exits.set([]);
    this.signageKinds.set('');
    this.clearPlumes();
    this.lastCollisionCheck = 0;
    map?.remove();
  }

  private observeStage(): void {
    if (this.resizeObserver || !this.stage || typeof ResizeObserver === 'undefined') {
      return;
    }
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.stage.nativeElement);
  }

  /**
   * The HUD's slide chip, held for a moment past the slide itself.
   *
   * The raw angle stays on `slipDeg` because the chain prices the tyres, not
   * the chip; only what the driver reads is held. A car that has stopped gets
   * no hold at all: the chip's job is to outlive a corner, not a car.
   */
  private stepSlipNotice(deg: number, nowMs: number, moving: boolean): void {
    this.slipHold = holdSlip(this.slipHold, deg, nowMs, moving);
    this.slipShown.set(this.slipHold.deg);
  }

  /**
   * One frame of the solo chain, and the near miss that feeds it.
   *
   * Only a SOLO drive steps this: a room owns its own score, so a page-side
   * chain there would be a second scoreboard disagreeing with the first. The
   * traffic read is the model layer's own placements — the same rows the
   * collision test prices — so a pass this page calls close is a car the driver
   * can actually see, and none on a rasteriser that draws no models.
   */
  private stepStunt(dtSec: number, now: number): void {
    // The landing bonus resets the peak as it pays it, so the height a thud is
    // priced by is read BEFORE the step that is about to charge for it.
    const airPeakM = this.stunt.airPeakM;
    const airMetres = Math.max(this.hopAltitude(), this.hillAltitude());
    let step = stepStuntChain(
      this.stunt,
      {
        dtSec,
        speedMph: this.speed(),
        // A sideways jump carries momentum but the tyres aren't drifting.
        slipDeg: airMetres > 0 ? 0 : this.slipDeg(),
        airMetres,
        // A wall or a car ends the chain in the frame it stops the step, which
        // is the same fact the HUD's collision chip is showing.
        broken: this.collision() !== null,
      },
      now,
    );
    if (this.nearMissAt(this.driveLat(), this.driveLon(), now)) {
      step = awardNearMiss(step.state, now);
    }
    this.stunt = step.state;
    this.publishStunt(step);
    this.noteStuntSound(step, airPeakM);
  }

  /**
   * The chain, made audible: a pass, a landing, and the multiplier stepping up.
   *
   * The sounds follow the EVENTS rather than the HUD, so a driver whose eyes are
   * on the road still hears what they just earned — a whoosh for the car that
   * went past, a thud for the wheels coming down, and the ping that climbs with
   * the chain (see `EngineSound.chain`). Only the solo path reaches here, which
   * is the same rule the chain itself keeps: a room owns its own score, so it
   * owns its own celebrations too.
   */
  private noteStuntSound(step: StuntStep, airPeakM: number): void {
    if (!this.soundOn() || !this.running()) {
      return;
    }
    this.engineSound.enable();
    if (step.kind === 'nearmiss') {
      this.engineSound.whoosh();
    }
    if (step.kind === 'landing' && step.gained > 0) {
      this.engineSound.landing(airPeakM);
    }
    if (step.chainUp) {
      this.engineSound.chain(step.state.chain);
    }
  }

  /**
   * Whether this frame is a pass close enough to count, once per car.
   *
   * The band is the gap between "you hit it" (inside `nearMissMinM`) and "it was
   * a lane away": a car parked in the same lane is an obstacle and not a stunt.
   * The key is an eleven-metre cell, so one car keeps one key while it goes by,
   * and a cell is forgotten once its window has passed — a long drive must not
   * keep a row per block it has ever passed.
   */
  private nearMissAt(lat: number | null, lon: number | null, now: number): boolean {
    const cars = this.vehicle3d?.traffic;
    if (!cars?.length || lat === null || lon === null) {
      return false;
    }
    if (Math.abs(this.speed()) < STUNT.nearMissMinMph) {
      return false;
    }
    for (const car of cars) {
      const metres = radarMetres(lat, lon, car.lat, car.lon);
      if (metres < STUNT.nearMissMinM || metres > STUNT.nearMissMaxM) {
        continue;
      }
      const key = `${car.lat.toFixed(4)},${car.lon.toFixed(4)}`;
      const seenAt = this.nearMissSeen.get(key);
      if (seenAt !== undefined && now - seenAt < STUNT.nearMissWindowMs) {
        continue;
      }
      this.nearMissSeen.set(key, now);
      this.pruneNearMisses(now);
      return true;
    }
    return false;
  }

  /** Forget the pass cells whose window has passed. */
  private pruneNearMisses(now: number): void {
    for (const [key, seenAt] of this.nearMissSeen) {
      if (now - seenAt >= STUNT.nearMissWindowMs) {
        this.nearMissSeen.delete(key);
      }
    }
  }

  /** Publish a step to the HUD, and remember a new best chain. */
  private publishStunt(step: StuntStep): void {
    const state = step.state;
    this.stuntPoints.set(Math.floor(state.points));
    this.stuntChain.set(state.chain);
    this.stuntPower.set(stuntPower(state));
    this.stuntKind.set(step.ended ? null : step.kind ?? this.stuntKind());
    if (state.chain > this.stuntBest()) {
      this.stuntBest.set(state.chain);
      try {
        localStorage.setItem(STUNT_BEST_KEY, String(state.chain));
      } catch {
        // A browser that refuses storage still gets the chain this session.
      }
      if (state.chain >= 2) {
        this.showNotice(`Best chain ×${state.chain}`);
      }
    }
  }

  /** A new street is a new run: the chain and its tally start at nothing. */
  private resetStunt(): void {
    this.stunt = { ...STUNT_CHAIN_START, best: this.stuntBest() };
    this.nearMissSeen.clear();
    this.stuntPoints.set(0);
    this.stuntChain.set(1);
    this.stuntPower.set(0);
    this.stuntKind.set(null);
  }

  private resize(): void {
    this.cityMap?.resize();
    this.paintCity(true);
  }

  /** Follow the road's ground, or leave it when a crest throws the car. */
  private updateHillAir(dt: number): void {
    const lat = this.driveLat();
    const lon = this.driveLon();
    if (lat === null || lon === null) {
      return;
    }
    this.hillAir = stepHillAir(this.hillAir, this.groundHeight(lat, lon), this.speed(), dt);
    this.hillAltitude.set(this.hillAir.altitudeM);
  }

  /**
   * Tell a guest when the host resized the map.
   *
   * The room owns both numbers, so this is a comparison against the last
   * published radius, not a second source of truth. The first value after a
   * join is the baseline; only a later change is news.
   */
  private noticeMapResize(): void {
    const radius = this.multiplayer.map()?.radiusM ?? 0;
    if (!this.multiplayer.online() || radius <= 0) {
      this.lastMapRadiusM = radius;
      return;
    }
    // A closed window is news: the "may move back" promise has to go.
    const undoOpen = this.liveUndoWindow() !== null;
    // A resize that lands as the window shuts, and makes the map bigger, is
    // the host taking the change back — worth naming as such.
    const wasUndo = this.undoWindowWasOpen && !undoOpen && radius > this.lastMapRadiusM + 1;
    if (
      this.undoWindowWasOpen &&
      !undoOpen &&
      !this.multiplayer.isHost() &&
      this.mapChangeText()?.includes('may move back')
    ) {
      this.clearMapChangeNotice();
    }
    this.undoWindowWasOpen = undoOpen;
    if (this.lastMapRadiusM > 0 && Math.abs(radius - this.lastMapRadiusM) > 1) {
      const from = (this.lastMapRadiusM / 1609.344).toFixed(1);
      const to = (radius / 1609.344).toFixed(1);
      // A guest has no undo button, but the notice counts the window down —
      // and only while the room really has one open.
      this.mapChangeBase.set(
        wasUndo ? `Map size back to ${to} mi` : `Map size ${from} mi → ${to} mi`,
      );
      this.mapNoticeSeconds.set(10);
      this.mapNoticeMayReturn.set(!this.multiplayer.isHost() && undoOpen);
      if (wasUndo && !this.multiplayer.isHost()) {
        // The line above is easy to miss mid-corner; a guest gets the toast.
        this.showNotice(`Map size back to ${to} mi`);
      }
      if (this.mapChangeTicker) {
        clearInterval(this.mapChangeTicker);
      }
      this.mapChangeTicker = setInterval(() => {
        const seconds = this.mapNoticeSeconds();
        if (seconds <= 1) {
          this.clearMapChangeNotice();
          return;
        }
        this.mapNoticeSeconds.set(seconds - 1);
      }, 1_000);
    }
    this.lastMapRadiusM = radius;
  }

  /** Say the crossing once each way, and the last three seconds once. */
  private announceMapEdge(): void {
    const left = this.mapEdgeMs();
    const outside = left !== null;
    if (outside !== this.edgeWasOutside) {
      this.edgeWasOutside = outside;
      this.edgeFinalSpoken = false;
      this.battle.reportMapEdge(outside ? 'outside' : 'returned');
    }
    if (left !== null && !this.edgeFinalSpoken && left <= 3_000) {
      this.edgeFinalSpoken = true;
      this.battle.reportMapEdge('final');
    }
  }

  private layoutWorld(): void {
    // The voice assistant needs the same pose and place list the map draws from.
    this.battle.setPlaces(this.pois(), this.cityPoint());
    this.paintCity();
    this.refreshMapBoundary();
    this.paintMultiplayer();
    this.announceMapEdge();
    this.noticeMapResize();
  }
}

/**
 * One street-name blade on its own post.
 *
 * A blade names the CROSS street — `parseIntersections` drops the drive's own
 * names — and it is drawn SCREEN-aligned: a map marker does not rotate with the
 * camera, so the words read from whichever way the car is pointing.
 */
function streetBladeElement(row: RoadIntersection): HTMLDivElement {
  const element = document.createElement('div');
  element.className = 'drive-blade';
  element.style.cssText =
    'display:flex;flex-direction:column;align-items:center;pointer-events:none;';
  const blade = document.createElement('div');
  blade.style.cssText =
    'background:#166534;border:1px solid #dcfce7;border-radius:2px;padding:2px 6px;' +
    'color:#f0fdf4;font:600 10px/1.3 system-ui,sans-serif;white-space:nowrap;' +
    'box-shadow:0 1px 4px rgba(0,0,0,.45);';
  blade.textContent = row.crossName;
  const post = document.createElement('div');
  post.style.cssText = 'width:2px;height:12px;background:#94a3b8;';
  element.append(blade, post);
  return element;
}

/** An overhead signal: a pole at the kerb and a head hanging over the lane. */
function overheadSignalElement(): HTMLDivElement {
  const element = document.createElement('div');
  element.className = 'drive-overhead-signal';
  element.style.cssText = 'position:relative;width:46px;height:52px;pointer-events:none;';
  const pole = document.createElement('div');
  pole.style.cssText =
    'position:absolute;right:0;bottom:0;width:3px;height:52px;background:#94a3b8;';
  const arm = document.createElement('div');
  arm.style.cssText =
    'position:absolute;right:0;bottom:46px;width:46px;height:3px;background:#94a3b8;';
  const head = document.createElement('div');
  head.style.cssText =
    'position:absolute;left:0;bottom:28px;width:15px;height:32px;border-radius:3px;' +
    'background:#111827;border:1px solid #4b5563;display:flex;flex-direction:column;' +
    'align-items:center;justify-content:space-evenly;';
  const lamps: readonly (readonly [string, boolean])[] = [
    ['#ef4444', true],
    ['#f59e0b', false],
    ['#22c55e', false],
  ];
  for (const [color, lit] of lamps) {
    const lamp = document.createElement('div');
    lamp.style.cssText =
      'width:8px;height:8px;border-radius:50%;background:' + (lit ? color : '#374151') + ';';
    head.appendChild(lamp);
  }
  element.append(pole, arm, head);
  return element;
}

/** A freeway guide or exit sign: a board on a pole, over the carriageway. */
function guideSignElement(sign: OverheadSign): HTMLDivElement {
  const element = document.createElement('div');
  element.className = sign.kind === 'guide' ? 'drive-gantry' : 'drive-exit-sign';
  element.style.cssText =
    'display:flex;flex-direction:column;align-items:center;pointer-events:none;';
  const board = document.createElement('div');
  board.style.cssText =
    'background:#14532d;border:2px solid #e2e8f0;border-radius:3px;padding:3px 8px;' +
    'color:#f8fafc;font:600 10px/1.4 system-ui,sans-serif;text-align:left;' +
    'white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,.5);';
  for (const line of sign.lines) {
    const row = document.createElement('div');
    row.textContent = line;
    if (line.startsWith('EXIT')) {
      row.style.cssText = 'font-weight:700;color:#fde68a;';
    }
    board.appendChild(row);
  }
  const post = document.createElement('div');
  post.style.cssText = 'width:5px;height:36px;background:#94a3b8;';
  element.append(board, post);
  return element;
}
