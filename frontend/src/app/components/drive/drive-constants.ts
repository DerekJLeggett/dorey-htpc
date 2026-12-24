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
  radarBearing,
  radarMetres,
  skylineBounds,
  terrainTileBox,
  wallExtent,
} from './drive-geometry.util';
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
export interface RemapTarget {
  device: 'keys' | 'pad';
  action: ControlAction | PadAction;
}

/** The turret's radar reach, in metres: `multiplayer::AUTO_RANGE_M`. */
export const TURRET_RADAR_M = 140;
/** How far a ball reaches, in metres: `multiplayer::SHOT_RANGE_M`. */
export const TURRET_REACH_M = 38;
/** The forward cone aim assist leads a target in, in degrees: `multiplayer::AIM_CONE_DEG`. */
export const AIM_CONE_DEG = 9;

export const CITY_ROUTE_SOURCE = 'city-route';
export const CITY_ROUTE_LAYER = 'city-route-line';
/** The race's gates, drawn over the street while a race is live. */
export const RACE_GATE_SOURCE = 'race-gates';
export const RACE_GATE_LAYER = 'race-gates-dots';
export const RACE_GATE_LABEL_LAYER = 'race-gates-labels';
/** The map's edge: a dashed ring, so the rule is visible before it bites. */
export const MAP_BOUNDARY_SOURCE = 'map-boundary';
export const MAP_BOUNDARY_LAYER = 'map-boundary-line';
/** The size an undo would go back to, shown while the window is open. */
export const MAP_UNDO_SOURCE = 'map-undo';
export const MAP_UNDO_LAYER = 'map-undo-line';
/** The wash under the route line: a wet or snowy road, drawn not described. */
export const CITY_SURFACE_LAYER = 'city-road-surface';
export const MULTIPLAYER_SOURCE = 'multiplayer-players';
export const MULTIPLAYER_LAYER = 'multiplayer-player-dots';
export const MULTIPLAYER_LABEL_LAYER = 'multiplayer-player-names';
/** The fliers' own dots: a plane is not a car and has no road to sit on. */
export const MULTIPLAYER_AIR_LAYER = 'multiplayer-aircraft-dots';
/** The traffic's own dots, for a renderer that cannot draw the cars' models. */
export const TRAFFIC_SOURCE = 'drive-traffic-dots';
export const TRAFFIC_LAYER = 'drive-traffic-dots-layer';

export const STREET_SIGN_LAYER = 'drive-street-signs';
export const STREET_PROP_LAYER = 'drive-street-props';
/** The tagged street trees' canopies, standing up instead of sprited flat. */
export const STREET_TREE_LAYER = 'drive-street-trees-3d';
/** The free-for-all arena's page-generated props (see `arenaSceneryCollection`). */
export const ARENA_SOURCE = 'drive-arena-props';
export const ARENA_LAYER = 'drive-arena-props-3d';
/** Paint a ball left on the road — the page's own scenery, not a room promise. */
export const PAINT_DECAL_SOURCE = 'drive-paint-decals';
export const PAINT_DECAL_LAYER = 'drive-paint-decals-layer';
/** How long a splash stays: long enough to read as a street people paint on. */
export const PAINT_DECAL_MS = 90_000;
/**
 * Paint on the road's own traffic cars — the page's scenery, not a room row.
 *
 * A ball breaks on one below this height and the page marks the car itself,
 * for the room's own splat lifetime (the traffic would look painted for a
 * moment and then clean). Nothing is scored: the fleet is private scenery.
 */
export const TRAFFIC_PAINT_ALT_M = 2.6;
export const TRAFFIC_SPLAT_MS = 2_500;
/** A cap, because a long room would otherwise grow a carpet of dots. */
export const PAINT_DECAL_MAX = 120;
/**
 * How many past positions one ball keeps, for the tail that follows it.
 *
 * Ten is a tail long enough to read as a tracer at twenty snapshots a second
 * (0.5 s of flight), which is what makes a 0.35 s shot followable by eye.
 */
export const SHOT_PATH_POINTS = 10;
/**
 * Least ground a ball must cover before its trail takes another point.
 *
 * A slow ball used to put ten ghosts within a pixel of each other, and their
 * halos stacked into one big bright circle. Only a move that would actually
 * show up on screen is worth a ghost; the ball itself is always drawn.
 */
export const SHOT_PATH_MIN_METRES = 0.5;
/**
 * How long one ground-height sample is reused, in milliseconds.
 *
 * `queryTerrainElevation` samples the terrain tiles on the CPU and this page
 * draws fifteen models a frame, so the height is asked once per ~10 m of street
 * and reused: the ground under a car does not move, and re-sampling per model
 * per frame would be work for a number that changes by centimetres.
 */
export const GROUND_CACHE_MS = 2000;
/**
 * Metres of relief below which the terrain mesh shows nothing worth its cost.
 *
 * A 12 m rise over a street is a 2% grade: the mesh displaces it, but at the
 * hood camera it reads as flat ground, and it costs the same ~10 fps as a real
 * hill. Above this the route keeps its terrain.
 */
export const FLAT_TERRAIN_M = 12;
/** Lowest DEM zoom whose relief is trusted to judge a street (see `settleTerrain`). */
/** Page-generated pavements along the driven route (see `sidewalkCollection`). */
export const SIDEWALK_SOURCE = 'drive-sidewalks';
export const SIDEWALK_LAYER = 'drive-sidewalks-3d';
/** The carriageway under them (see `carriagewayCollection`). */
export const CARRIAGEWAY_SOURCE = 'drive-carriageway';
export const CARRIAGEWAY_LAYER = 'drive-carriageway-fill';
export const ROAD_WEAR = 'drive-road-wear';
export const CAST_SHADOWS = 'drive-building-shadows';
export const ROOF_DETAILS = 'drive-roof-details';
export const SHADOW_MASK_SIZE = 1024;
export const WALL_SHADE = 'drive-roof-wall-shade';
export const EXTRA_FACADES = ['glass', 'brick'] as const;
/** The painted lane line on that band (see `laneMarkingCollection`). */
export const LANE_SOURCE = 'drive-lane-line';
export const LANE_LAYER = 'drive-lane-line';
/** How many hits the scoreboard's feed names before it drops the oldest. */
export const PAINT_FEED_ROWS = 4;
/** How long a click holds the trigger, so one press is one paintball. */
export const FIRE_CLICK_MS = 140;

/**
 * A solo flier's round: the room's own reach, and the flight of a 60 m/s ball.
 *
 * There is no server in a solo flight, so the ball is drawn instead of
 * simulated, over the same 38 m and 0.6 s the room's gun uses. Hits and points
 * stay the room's business — a solo street has neither — but the trigger has a
 * round you can follow and a sound that says it left.
 */
export const SOLO_SHOT_RANGE_M = 38;
export const SOLO_SHOT_FLIGHT_MS = 600;

/**
 * The Gatling's cadence, in ms: the room's two ticks at its 50 ms clock.
 *
 * The page and the room have to agree on this or the tracers would leave at one
 * rate and the sound at another. A car's roof turret keeps its slower, one-pop
 * beat; this is only the nose gun's rate.
 */
export const GATLING_INTERVAL_MS = 100;
/** The room's shooter id for the anchored battleship's main battery. */
export const ARIZONA_SHOOTER = 'arizona';
/** One sound per volley: the room sends a volley as several shots at once. */
export const VOLLEY_SOUND_GAP_MS = 450;
/** The shortest gap between two of this car's own paint-on-scenery hits. */
export const SELF_IMPACT_SOUND_GAP_MS = 120;
/** A place's name on a plate: shopfront signage rather than a map caption. */
export const SHOP_SIGN_LAYER = 'drive-shop-signs';
export const LAMP_GLOW_LAYER = 'drive-lamp-glow';
export const PROP_IMAGE_PREFIX = 'drive-prop-';
export const POI_HALO_LAYER = 'drive-poi-halos';
export const POI_BADGE_LAYER = 'drive-poi-badges';
export const TIME_STORAGE_KEY = 'thedorey.drive.time';
/** The district's building material, kept for the next drive. */
export const FACADE_STORAGE_KEY = 'thedorey.drive.facade';
export const AUTO_STORAGE_KEY = 'thedorey.drive.auto';
/** Whether the engine and brake are heard. ON unless somebody said no. */
export const SOUND_STORAGE_KEY = 'thedorey.drive.sound';
/** Wait this long for a style before saying the tiles never arrived. */
export const CITY_LOAD_NOTICE_MS = 20_000;
/** How long the HUD keeps saying what the car just knocked over. */
export const KNOCK_NOTICE_MS = 4_000;
/** How often the glass is redrawn: a car's depth moves at walking pace. */
export const MIRROR_TICK_MS = 160;
/** Hydrants spouting at once: a street has a handful, not fifty. */
export const HYDRANT_PLUMES_MAX = 5;
/** The weather is a slow fact: a turn of the hour is what changes it. */
export const WEATHER_REFRESH_MS = 15 * 60_000;
export const WEATHER_TIMEOUT_MS = 8_000;
/** How often the road's traffic is advanced, in milliseconds. */
export const TRAFFIC_TICK_MS = 250;
/** How often AZ 511's incidents are re-read, in milliseconds. */
export const TRAFFIC_REFRESH_MS = 5 * 60_000;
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
export const CITY_PAINT_MIN_MS = 2;
/**
 * How far each carriageway sits from the centre line, in metres.
 *
 * A lane is ~3.3 m wide, so a car centred 2.6 m off the line keeps its inside
 * wheels out of the oncoming lane without straddling the kerb.
 */
export const TRAFFIC_LANE_OFFSET_M = 2.6;
/**
 * The hour each time-of-day chip stands for.
 *
 * A chip is not a clock reading, so a drive on a manual hour still needs a
 * number to price: noon, the evening rush, and late night are what the three
 * labels mean, and the HUD says the hour it used (`trafficCondition`'s note).
 */
export const TIME_OF_DAY_HOUR: Record<TimeOfDay, number> = { day: 12, dusk: 18, night: 22 };
/** A brand's favicon is small; six seconds is generous for it. */
export const LOGO_TIMEOUT_MS = 6_000;
/**
 * How far a trigger must travel before it counts.
 *
 * A resting analog trigger is never exactly 0 — 0.003-0.01 is ordinary — and
 * reading that as a press makes the car creep on its own with nothing touching
 * it. Two percent is well under a real pull and well over the noise.
 */
export const TRIGGER_DEAD_ZONE = 0.02;

/**
 * The turns a blocked step is retried at, nearest first, in degrees.
 *
 * A wall is something to scrape along rather than hit dead — see `slideAround`,
 * which is what lets a press drive past the corner where a building footprint
 * reaches the kerb. The list is symmetric and ordered by how little the car has
 * to be turned, so a straight run down a street is never bent by a wall it
 * merely brushed.
 */
export const SLIDE_TURNS = [18, -18, 36, -36, 54, -54] as const;


/**
 * One solid footprint, with its bounding box so a test can skip it cheaply.
 *
 * Walls are read from the tile SOURCES, not from what the map has drawn:
 * `queryRenderedFeatures` answers nothing for a `fill-extrusion` at the hood
 * camera's 85° pitch (it finds the buildings at 60°, and none at 85° while they
 * are plainly on screen), so a rendered query meant the car drove through every
 * building and the chip never appeared.
 */
export interface CollisionWall {
  geometry: { type: string; coordinates?: unknown };
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

export interface WallFootprint extends CollisionWall {
  properties: Record<string, unknown>;
}

/** How far around the car the wall cache reaches, in metres. */
export const WALL_CACHE_RADIUS_M = 220;
/** How far the car may drift from the cache's centre before it is rebuilt. */
export const WALL_CACHE_REFRESH_M = 70;
/** Least gap between two rebuilds when only the tiles have changed. */
export const WALL_CACHE_MIN_MS = 500;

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
export const BASEMAP_BUILDING_LAYER = 'building-3d';
export const SKYLINE_SOURCE = 'drive-skyline';
export const BASEMAP_ROOF_LAYER = 'drive-basemap-roofs';
export const OVERTURE_BUILDING_LAYER = `${OVERTURE_SOURCE_ID}-buildings`;
export const OVERTURE_ROOF_LAYER = 'drive-overture-roofs';

export let pmtilesRegistered = false;
/**
 * MapLibre needs a protocol handler before a `pmtiles://` source can be read.
 *
 * Registration is a plain assignment, so a second one only replaces the first
 * handler; the flag keeps it to one per module anyway, the same shape the
 * worker's own guard has.
 */
export function ensurePmtilesProtocol(): void {
  if (pmtilesRegistered) {
    return;
  }
  maplibregl.addProtocol('pmtiles', new Protocol().tile);
  pmtilesRegistered = true;
}

/** The per-street addresses this browser remembers, newest first. */
export function readOvertureStreets(): OvertureStreet[] {
  try {
    return parseOvertureStreets(localStorage.getItem(OVERTURE_STREETS_KEY));
  } catch {
    return [];
  }
}

export function writeOvertureStreets(list: OvertureStreet[]): void {
  try {
    localStorage.setItem(OVERTURE_STREETS_KEY, serializeOvertureStreets(list));
  } catch {
    // A refused store costs the memory, never the drawing.
  }
}

/** The single address an older build stored for the whole browser. */
export function readLegacyOverture(): string {
  try {
    return localStorage.getItem(OVERTURE_LEGACY_KEY) ?? '';
  } catch {
    return '';
  }
}

export function clearLegacyOverture(): void {
  try {
    localStorage.removeItem(OVERTURE_LEGACY_KEY);
  } catch {
    // Nothing to clear is the same answer.
  }
}
