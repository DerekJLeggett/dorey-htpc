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
import type { InstancingApi } from './drive-instancing';
import type { SandboxKind } from './sandbox-model';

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

import {
  RemapTarget,
  TURRET_RADAR_M,
  TURRET_REACH_M,
  AIM_CONE_DEG,
  CITY_ROUTE_SOURCE,
  CITY_ROUTE_LAYER,
  RACE_GATE_SOURCE,
  RACE_GATE_LAYER,
  RACE_GATE_LABEL_LAYER,
  MAP_BOUNDARY_SOURCE,
  MAP_BOUNDARY_LAYER,
  MAP_UNDO_SOURCE,
  MAP_UNDO_LAYER,
  CITY_SURFACE_LAYER,
  MULTIPLAYER_SOURCE,
  MULTIPLAYER_LAYER,
  MULTIPLAYER_LABEL_LAYER,
  MULTIPLAYER_AIR_LAYER,
  TRAFFIC_SOURCE,
  TRAFFIC_LAYER,
  STREET_SIGN_LAYER,
  STREET_PROP_LAYER,
  STREET_TREE_LAYER,
  ARENA_SOURCE,
  ARENA_LAYER,
  PAINT_DECAL_SOURCE,
  PAINT_DECAL_LAYER,
  PAINT_DECAL_MS,
  TRAFFIC_PAINT_ALT_M,
  TRAFFIC_SPLAT_MS,
  PAINT_DECAL_MAX,
  SHOT_PATH_POINTS,
  SHOT_PATH_MIN_METRES,
  GROUND_CACHE_MS,
  FLAT_TERRAIN_M,
  SIDEWALK_SOURCE,
  SIDEWALK_LAYER,
  CARRIAGEWAY_SOURCE,
  CARRIAGEWAY_LAYER,
  ROAD_WEAR,
  CAST_SHADOWS,
  ROOF_DETAILS,
  SHADOW_MASK_SIZE,
  WALL_SHADE,
  EXTRA_FACADES,
  LANE_SOURCE,
  LANE_LAYER,
  PAINT_FEED_ROWS,
  FIRE_CLICK_MS,
  SOLO_SHOT_RANGE_M,
  SOLO_SHOT_FLIGHT_MS,
  GATLING_INTERVAL_MS,
  ARIZONA_SHOOTER,
  VOLLEY_SOUND_GAP_MS,
  SELF_IMPACT_SOUND_GAP_MS,
  SHOP_SIGN_LAYER,
  LAMP_GLOW_LAYER,
  PROP_IMAGE_PREFIX,
  POI_HALO_LAYER,
  POI_BADGE_LAYER,
  TIME_STORAGE_KEY,
  FACADE_STORAGE_KEY,
  AUTO_STORAGE_KEY,
  SOUND_STORAGE_KEY,
  CITY_LOAD_NOTICE_MS,
  KNOCK_NOTICE_MS,
  MIRROR_TICK_MS,
  HYDRANT_PLUMES_MAX,
  WEATHER_REFRESH_MS,
  WEATHER_TIMEOUT_MS,
  TRAFFIC_TICK_MS,
  TRAFFIC_REFRESH_MS,
  CITY_PAINT_MIN_MS,
  TRAFFIC_LANE_OFFSET_M,
  TIME_OF_DAY_HOUR,
  LOGO_TIMEOUT_MS,
  TRIGGER_DEAD_ZONE,
  SLIDE_TURNS,
  CollisionWall,
  WallFootprint,
  WALL_CACHE_RADIUS_M,
  WALL_CACHE_REFRESH_M,
  WALL_CACHE_MIN_MS,
  BASEMAP_BUILDING_LAYER,
  SKYLINE_SOURCE,
  BASEMAP_ROOF_LAYER,
  OVERTURE_BUILDING_LAYER,
  OVERTURE_ROOF_LAYER,
  pmtilesRegistered,
  ensurePmtilesProtocol,
  readOvertureStreets,
  writeOvertureStreets,
  readLegacyOverture,
  clearLegacyOverture,
} from './drive-constants';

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
export const IMAGERY_KEY = 'thedorey.drive.imagery';

export function storedImageryOn(): boolean {
  try {
    return localStorage.getItem(IMAGERY_KEY) === '1';
  } catch {
    return false;
  }
}

/** One traffic car, placed on the road by the custom layer. */
/** One cruiser on this street: where it is, and what it is doing. */
export interface SoloPoliceShot {
  id: number;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  atMs: number;
}

/** One paintball fired by a solo flier, running straight down the nose. */
export interface SoloFlightShot {
  id: number;
  fromLat: number;
  fromLon: number;
  toLat: number;
  toLon: number;
  /** Metres above the street at the muzzle. */
  altitude: number;
  atMs: number;
}

export interface PoliceUnit {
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

export interface TrafficPlacement {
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
export interface MeshBuffers {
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
export interface BossModelBuffers {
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
export interface Vehicle3dState {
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
   * The sandbox props of a solo street: one mesh per kind (see `sandbox-model`),
   * drawn once per instance at the pose its body reports.
   */
  sandbox: Record<SandboxKind, MeshBuffers>;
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
  /** Instancing calls, or null on a context without either form. */
  instancing: InstancingApi | null;
  /** Per-instance attributes: three matrix columns, a tint and a building shade. */
  instMatrix: WebGLBuffer;
  instColor: WebGLBuffer;
  instShade: WebGLBuffer;
  aInstX: number;
  aInstY: number;
  aInstZ: number;
  aInstColor: number;
  aInstShade: number;
  /** Distance haze: the hour's horizon colour, density (1/m) and metre scale. */
  uFogColor: WebGLUniformLocation | null;
  uFogDensity: WebGLUniformLocation | null;
  uFogScale: WebGLUniformLocation | null;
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
