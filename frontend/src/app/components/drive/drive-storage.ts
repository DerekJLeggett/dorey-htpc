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
export const PAINT_HIT_MS = 1_600;

/**
 * How often the lobby asks who is in the room.
 *
 * The read is one plain HTTP request on the room's own port, and a person
 * choosing a mode is usually staring at the row while they do it: six seconds is
 * fresh enough to notice somebody joining without polling a server that is also
 * simulating a race.
 */
export const ROOM_PREVIEW_MS = 6_000;

/** How long a wrecked car takes to roll onto its side, in ms. */
export const WRECK_ROLL_MS = 1_200;

/**
 * The switch that draws 3D models on a box that reported a CPU rasteriser.
 *
 * A browser can name SwiftShader and still have a perfectly good GPU behind a
 * blocklisted driver, a VM or a remote session, so the probe is a guess the
 * driver may overrule. `?models=1` says so once for a link; the stored key says
 * it for every load afterwards.
 */
export const MODELS_OVERRIDE_KEY = 'thedorey.drive.models3d';
/**
 * The best stunt chain this browser has reached.
 *
 * Only the MULTIPLIER is stored: a chain is the one number this page asks a
 * driver to beat. The points are this drive's — a score that outlived its road
 * would make every street a continuation of the last one.
 */
export const STUNT_BEST_KEY = 'thedorey.drive.stunt';
/**
 * The fastest measured mile this browser has driven in a solo time attack.
 *
 * The distance is the HUD's own odometer: 1609.344 m from the drop, timed from
 * the first metre to the mile. It is a browser record, not the host's — the
 * host's board counts room rounds, and a solo run has no room to report to.
 */
export const TIME_ATTACK_BEST_KEY = 'thedorey.drive.timeAttack.mile';

/** One row of the host's own board, as `/leaderboard.json` names it. */
export interface HostBoardRow {
  rank: number;
  name: string;
  bestScore: number;
  laps: number;
}

/** This browser's own record on the host, from `/stats`. */
export interface HostBoardYou {
  /** Place on the host's board, or null when this browser is not on it. */
  rank: number | null;
  bestScore: number;
  laps: number;
  points: number;
}

/** Where the last good lobby board is kept, so the lobby can paint at once. */
export const BOARD_CACHE_KEY = 'thedorey.drive.board';
/** A board older than this is not painted: a day-old table is a different table. */
export const BOARD_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface BoardCache {
  at: number;
  board: HostBoardRow[];
  you: HostBoardYou | null;
}

/** Three rows, normalised: the host's answer and the cache both go through this. */
export function boardRowsFrom(players: unknown): HostBoardRow[] {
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
export function boardYouFrom(you: any): HostBoardYou | null {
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
export function readBoardCache(): BoardCache | null {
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
export const JOIN_MODE_KEY = 'thedorey.multiplayer.mode';

export function readJoinMode(): MultiplayerMode {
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
export function readInspectView(): boolean {
  try {
    return typeof location !== 'undefined' && /[?&]inspect=1(?:&|$)/.test(location.search);
  } catch {
    return false;
  }
}

export function readModelsOverride(): boolean {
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
export function readStuntBest(): number {
  try {
    const stored = Number(localStorage.getItem(STUNT_BEST_KEY));
    return Number.isFinite(stored) && stored > 1 ? Math.round(stored) : 1;
  } catch {
    return 1;
  }
}

/** The fastest solo mile this browser has driven, or null. */
export function readTimeAttackBestMs(): number | null {
  try {
    return parseTimeAttackBest(localStorage.getItem(TIME_ATTACK_BEST_KEY));
  } catch {
    return null;
  }
}

export let cityWorkerConfigured = false;
/**
 * MapLibre 6 parses tiles in a separate worker FILE (see the util's own note);
 * one module-level flag keeps a second registration from replacing the first.
 */
export function configureCityWorker(): void {
  if (cityWorkerConfigured) {
    return;
  }
  maplibregl.setWorkerUrl(MAPLIBRE_WORKER_URL);
  cityWorkerConfigured = true;
}

/** A paint colour (0…1 channels) as a CSS colour the circle layer can read. */
export function rgbCss(rgb: readonly number[]): string {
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
export function arenaPropsOf(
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
export function policeLightElement(): HTMLElement {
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

export function storedTimeOfDay(): TimeOfDay {
  const raw = localStorage.getItem(TIME_STORAGE_KEY);
  return raw === 'day' || raw === 'dusk' || raw === 'night' ? raw : 'day';
}

/** The wall material the page opens in: concrete unless somebody picked. */
export function storedFacadeTone(): FacadeTone {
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
export function storedAutoConditions(): boolean {
  return localStorage.getItem(AUTO_STORAGE_KEY) === '1';
}

/**
 * Whether a drive is heard.
 *
 * ON unless the page was told otherwise: a drive somebody pressed for is a
 * drive they expect to hear, and the chip is one press from silent. Only a
 * stored `'0'` is a no, so an upgrade keeps the sound rather than turning it on.
 */
export function storedSoundOn(): boolean {
  return localStorage.getItem(SOUND_STORAGE_KEY) !== '0';
}

/**
 * Terrain drive: a road's coordinates over OSM buildings and AWS terrain.
 *
 * The page asks OpenStreetMap for road geometry and draws that geometry over
 * the basemap's building layer and AWS elevation terrain.
 */
export const VICTORY_PIN_KEY = 'thedorey.drive.victoryPin';
export const VICTORY_CORNER_KEY = 'thedorey.drive.victoryCorner';
export const VICTORY_HINT_KEY = 'thedorey.drive.victoryHintSeen';
export const VICTORY_HELP_KEY = 'thedorey.drive.victoryHelpOpen';

/**
 * How long a dragged result must hover the scoreboard before its ring shows.
 * A host may tune it through `window.__THEDOREY_DRIVE_VICTORY_HOVER_MS__`; the
 * config script runs before the bundle, so the value is there from the start.
 */
export const VICTORY_HOVER_MS = (() => {
  const raw = Number(
    (window as unknown as { __THEDOREY_DRIVE_VICTORY_HOVER_MS__?: unknown })
      .__THEDOREY_DRIVE_VICTORY_HOVER_MS__,
  );
  return Number.isFinite(raw) && raw >= 0 ? Math.min(5_000, raw) : 150;
})();

/** Where a dragged result settled, remembered for the rest of the session. */
export type VictoryCorner = 'tl' | 'tr' | 'bl' | 'br';

/**
 * The corner is kept per ROOM HOST: a page can be wired to more than one room
 * (a local host today, another tomorrow), and a place on the screen is about
 * the host the result came from, not the page's own origin.
 */
export function victoryCornerKey(): string {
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

export function readVictoryCorner(): VictoryCorner | null {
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
export function readVictoryHintSeen(): boolean {
  try {
    return localStorage.getItem(VICTORY_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function readVictoryHelpOpen(): boolean {
  try {
    return localStorage.getItem(VICTORY_HELP_KEY) === '1';
  } catch {
    return false;
  }
}

export function readVictoryPin(): boolean {
  try {
    return sessionStorage.getItem(VICTORY_PIN_KEY) === '1';
  } catch {
    return false;
  }
}
