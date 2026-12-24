import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
// A namespace import: the package has no default export under this tsconfig,
// and `maplibregl.Map` / `maplibregl.addProtocol` are the same objects either
// way.
import * as maplibregl from 'maplibre-gl';
import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  GeoJSONSource,
  LngLat,
  Map as MapLibreMap,
  MapMouseEvent,
} from 'maplibre-gl';
import { Protocol } from 'pmtiles';

import { NativeBridgeService } from '../../services/native-bridge.service';
import {
  ESRI_CONFIG_URL,
  ESRI_READY_TIMEOUT_MS,
  ESRI_SCENE_VIEW_URL,
  esriSceneLine,
  esriSceneSpec,
} from '../../services/esri-scene.util';
import { ProfileService } from '../../services/profile.service';
import {
  GROUND_TEXTURE,
  WATER_PATTERN_MS,
  WORLD_WATER,
  waterPatternImage,
  worldWaterImage,
  worldWaterLayer,
} from '../../services/city-drive.util';
import type {
  Az511Alert,
  Az511Camera,
  Az511TrafficEvent,
  Az511WeatherStation,
} from '../../models/az511.model';
import type { Aircraft, AdsbStatus, FlightInfo } from '../../models/adsb.model';
import { FlightInfoService } from '../../services/flight-info.service';
import {
  aircraftDetailsText,
  flightRouteCodes,
  flightRouteNames,
  isAirlineCallsign,
  normalizeCallsign,
} from '../../services/flight-info.util';
import {
  CAMERA_CLUSTER_COUNT_LAYER_ID,
  CAMERA_CLUSTER_LAYER_ID,
  CAMERA_LAYER_ID,
  CAMERA_SOURCE_ID,
  EVENT_LAYER_ID,
  EVENT_SOURCE_ID,
  ROUTE_LAYER_ID,
  ROUTE_SOURCE_ID,
  WEATHER_LAYER_ID,
  WEATHER_SOURCE_ID,
  CAMERA_PHOTO_MAX,
  CAMERA_PHOTO_MIN_ZOOM,
  activeAlerts,
  alertHeadline,
  alertRegionsText,
  alertUntilText,
  cameraClusterLayers,
  cameraCollection,
  cameraLayers,
  camerasInView,
  camerasWithin,
  distanceMiles,
  eventCollection,
  eventLayers,
  eventPopupHtml,
  milesText,
  NEAR_LIMIT,
  nearestCameras,
  parseRouteTrips,
  pathCameras,
  replaceRouteTrip,
  routeCameras,
  routeCollection,
  routeLayer,
  sitePopupHtml,
  stationName,
  upsertRouteTrip,
  weatherCollection,
  weatherLayers,
} from '../../services/az511.util';
import type {
  NearbyCamera,
  RouteCamera,
  RoutePoint,
  RouteTrip,
} from '../../services/az511.util';
import {
  AIRCRAFT_LABEL_LAYER_ID,
  AIRCRAFT_LAYER_ID,
  AIRCRAFT_REPAINT_BUDGET_MS,
  AIRCRAFT_REPAINT_MS,
  AIRCRAFT_SOURCE_ID,
  AIRCRAFT_TRAIL_LAYER_ID,
  AIRCRAFT_TRAIL_SOURCE_ID,
  BASEMAP_STYLE,
  REFERENCE_LAYER_ID,
  REFERENCE_SOURCE_ID,
  SATELLITE_LAYER_ID,
  referenceLayer,
  referenceSource,
  SATELLITE_SOURCE_ID,
  satelliteInsertBefore,
  satelliteLayer,
  satelliteSource,
  worldWaterInsertBefore,
  NIGHT_SEA_VEIL_ALPHA,
  NIGHT_VEIL_LAYER_ID,
  nightVeilColor,
  nightVeilLayer,
  compassName,
  rimPoint,
  sunPosition,
  sunScene,
  parseViewPrefs,
  serializeViewPrefs,
  viewPrefsKey,
  withLabels,
  withSatellite,
  VIEW_DEFAULTS,
  OVERTURE_SOURCE_ID,
  HILLSHADE_LAYER_ID,
  OVERLAY_LAYER_IDS,
  OVERLAY_SOURCE_ID,
  TERRAIN_SOURCE_ID,
  WORLD_CENTER,
  WORLD_ZOOM,
  aircraftCollection,
  aircraftDetail,
  aircraftFilterNote,
  aircraftLabel,
  aircraftLayers,
  aircraftMinAltitude,
  aircraftOptionLabel,
  aircraftPopupHtml,
  aircraftSummary,
  filterAircraft,
  followedAircraft,
  altitudeMetres,
  pushTrails,
  stepAircraft,
  trailCollection,
  trailLayers,
  flyTarget,
  formatCoords,
  geoFailureMessage,
  hillshadeLayer,
  // Compass/elevation HUD, weather, freeway markers and the farthest tally.
  CLOUD_LAYER_ID,
  CLOUD_SOURCE_ID,
  RAIN_LAYER_ID,
  RAIN_SOURCE_ID,
  RAINVIEWER_MAPS_URL,
  ROADS_SOURCE_ID,
  aircraftDistanceMiles,
  cloudLayer,
  cloudSource,
  compassMarks,
  distanceText,
  elevationScale,
  farthestKey,
  freewayLayers,
  freewaySource,
  latestRainFrame,
  parseFarthest,
  parseWind,
  rainLayer,
  rainSource,
  serializeFarthest,
  updateFarthest,
  windArrowRotation,
  windGrid,
  windUrl,
  overlayKindFor,
  overlayLayers,
  overlaySource,
  overtureLayers,
  parseCoordinates,
  pmtilesUrl,
  sampleOverlay,
  terrainSource,
  MAPLIBRE_WORKER_URL,
} from './world-view.util';
import type {
  AircraftTrails,
  CompassMark,
  ElevationScale,
  FarthestHeard,
  RimPoint,
  ViewPrefs,
  WindSample,
} from './world-view.util';
import {
  AIRCRAFT_FRAGMENT_SHADER,
  AIRCRAFT_KINDS,
  AIRCRAFT_MODEL_LAYER_ID,
  AIRCRAFT_VERTEX_SHADER,
  airlineLivery,
  aircraftColor,
  aircraftKind,
  aircraftKindScale,
  aircraftModel,
  aircraftModelMatrix,
  aircraftShadowMatrix,
  aircraftSpanMetres,
  AIRCRAFT_SHADOW_ALPHA,
  AIRCRAFT_SHADOW_RGB,
  defaultLivery,
  isSoftwareRenderer,
  liveryRoleTint,
  mat4Identity,
  rendererName,
  trailRibbonMesh,
} from './aircraft-model';
import type { AircraftKind, AircraftMesh, LiveryRole, MeshRange } from './aircraft-model';

/** One uploaded model family: its buffers and the role of every part. */
interface UploadedAircraftModel {
  positions: WebGLBuffer | null;
  normals: WebGLBuffer | null;
  indices: WebGLBuffer | null;
  count: number;
  ranges: readonly MeshRange[];
  roles: readonly LiveryRole[];
}

/**
 * The PMTiles protocol is registered ONCE per document: `addProtocol` keeps a
 * module-level table, and a second registration on every visit to the page would
 * either replace the handler or throw, depending on the version.
 */
/**
 * MapLibre 6 loads its tile parser from a separate worker FILE and resolves it
 * next to the bundle it was imported from. Angular never emits the copy that
 * lives in node_modules, so the map fetched its style and raster tiles and then
 * died with "Worker failed to load. Check that the worker URL is correct." — no
 * vector tiles, no terrain. angular.json copies the file to `maplibre/`, and
 * this names it (an absolute path, so it resolves the same on the gateway, the
 * dev server and the desktop shell).
 */

let workerConfigured = false;
function configureWorker(): void {
  if (workerConfigured) return;
  maplibregl.setWorkerUrl(MAPLIBRE_WORKER_URL);
  workerConfigured = true;
}

let pmtilesRegistered = false;
function registerPmtilesProtocol(): void {
  if (pmtilesRegistered) return;
  const protocol = new Protocol();
  maplibregl.addProtocol('pmtiles', protocol.tile);
  pmtilesRegistered = true;
}

/**
 * Saved trips live in the browser, because a route check is the reader's own
 * journey rather than the box's business. A store that throws (a browser with
 * storage refused) costs the saved list, never the check itself.
 */
const ROUTE_TRIPS_KEY = 'thedorey.az511.routes';

function readTrips(): RouteTrip[] {
  try {
    return parseRouteTrips(localStorage.getItem(ROUTE_TRIPS_KEY));
  } catch {
    return [];
  }
}

/** Following roads is a per-browser preference, not data: a phone may not want
 *  a third-party request behind every check. */
const ROADS_KEY = 'thedorey.az511.roads';

/**
 * A refused IPC call arrives as the Rust error STRING, not an `Error`, so
 * `(error as Error).message` is `undefined` — and an Esri failure that says
 * nothing is the one message nobody can act on.
 */
function reasonText(error: unknown): string {
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim()
    ? message.trim()
    : 'the SDK did not answer';
}

function readRoads(): boolean {
  try {
    return localStorage.getItem(ROADS_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * An interactive 3D view of the world, centred on wherever the browser says the
 * person is.
 *
 * The free stack (verified 2026-11-23): OpenFreeMap's keyless `liberty` vector
 * style for the basemap and its own extruded buildings, AWS Open Data terrain
 * tiles for relief, and — optionally — a PMTiles file built from Overture where
 * a place needs better building height than OSM carries. Overture itself is
 * Parquet, not tiles, which is why that half is a URL the page is GIVEN rather
 * than a dataset it downloads (docs/WORLD-VIEW.md has the build command).
 *
 * The page is one more consumer of the app's conventions: lazy route, signals,
 * OnPush, and a status line instead of a silent failing map.
 */
@Component({
  selector: 'app-world-view',
  templateUrl: './world-view.component.html',
  styleUrl: './world-view.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorldViewComponent {
  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('map');
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly bridge = inject(NativeBridgeService);
  private readonly profiles = inject(ProfileService);
  private readonly flightInfoService = inject(FlightInfoService);

  private map: MapLibreMap | null = null;
  // The water cycle on the basemap's own water fill: the phase a tile shows,
  // and its clock (see `addWater`).
  private waterPhase = 0;
  private waterTimer: ReturnType<typeof setInterval> | null = null;

  readonly ready = signal(false);
  readonly status = signal('Starting the map…');
  readonly coords = signal<{ lat: number; lon: number } | null>(null);
  readonly latText = signal('33.4484');
  readonly lonText = signal('-112.0740');
  // Compass ring and elevation ladder around the map's own view.
  readonly hudOn = signal(true);
  readonly hudSize = signal({ w: 0, h: 0 });
  readonly compassMarks = signal<CompassMark[]>([]);
  readonly elevation = signal<ElevationScale | null>(null);

  // Weather and freeway overlays: keyless public sources, fetched by the page.
  readonly cloudsOn = signal(false);
  readonly rainOn = signal(false);
  readonly windOn = signal(false);
  readonly freewaysOn = signal(false);
  readonly weatherBusy = signal(false);
  readonly weatherNote = signal(
    'Clouds, rain radar, wind and freeway markers — all keyless (NASA GIBS, RainViewer, Open-Meteo, OpenStreetMap).',
  );

  readonly overlayUrl = signal('');
  readonly pmtilesText = signal('');
  readonly overlayNote = signal('No overlay loaded.');
  readonly terrain = signal(true);
  readonly tilted = signal(false);
  // The two imagery switches are remembered per profile (`readView` /
  // `saveView`), so a person who wants the vector basemap gets it back on the
  // next visit — and the other profile on this box still opens on the
  // photograph. Read BEFORE the signals because they open at those values.
  private readonly storedView = this.readView(this.profiles.activeProfileId());
  // On by default: a photograph of the ground is what the extrude-on-top
  // view was always missing, and the toggle is there for a box that would
  // rather spend its bandwidth on the vector basemap.
  readonly satellite = signal(this.storedView.satellite);
  // The labelled hybrid: Esri's transparent boundaries/labels raster over
  // the imagery. Off by default because the vector basemap already draws
  // roads and place names above the photograph, and two label sets doubled
  // up is worse than either.
  readonly imageryLabels = signal(this.storedView.labels);
  // The sea's own hour, independent of the imagery switch and remembered with
  // the other view switches (`readView` / `saveView`): the wave tiles are
  // painted images, so a night pass dims them without waiting for the sun (see
  // `toggleSeaNight`), and the profile that chose it gets it back.
  readonly nightSea = signal(this.storedView.nightSea);

  // Time of day: the sun's own place at the map's centre, for the clock's hour
  // or a chosen one. `timeOfDay` is minutes from midnight in the box's local
  // time, or null to follow the clock ("Now"). The sun moves the map's light,
  // the sky, the terrain's hillshade, the aircraft's own shading and the
  // shadow each aircraft lays on the ground. Nothing is stored: a reload is
  // the real hour again.
  readonly timeOfDay = signal<number | null>(null);
  readonly liveNow = signal(Date.now());
  readonly timeScene = computed(() => {
    const now = this.liveNow();
    const minutes = this.timeOfDay();
    let atMs = now;
    if (minutes !== null) {
      const base = new Date(now);
      const at = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate(),
        Math.floor(minutes / 60),
        minutes % 60,
        0,
        0,
      );
      atMs = at.getTime();
    }
    const where = this.coords() ?? { lat: 33.4484, lon: -112.074 };
    const sun = sunPosition(atMs, where.lat, where.lon);
    return { atMs, sun, scene: sunScene(sun), where };
  });
  readonly timeLabel = computed(() => {
    const { atMs, sun, scene } = this.timeScene();
    const at = new Date(atMs);
    const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    const when = this.timeOfDay() === null ? `Now ${clock}` : clock;
    const side = sun.elevationDeg >= 0 ? 'above' : 'below';
    return `${when} · ${scene.label} · sun ${Math.round(Math.abs(sun.elevationDeg))}° ${side} horizon, ${compassName(sun.azimuthDeg)}`;
  });
  readonly timeSlider = computed(() => {
    const minutes = this.timeOfDay();
    if (minutes !== null) return minutes;
    const now = new Date(this.liveNow());
    return now.getHours() * 60 + now.getMinutes();
  });
  /** The sun's marker on the compass ring, at its bearing — null while it is down. */
  readonly sunMark = signal<RimPoint | null>(null);
  /** The clock's tick while the hour follows "Now": 30 s is under a minute. */
  private clockTimer: ReturnType<typeof setInterval> | null = null;

  // Aircraft: the RTL-SDR's 1090 MHz receiver, decoded by an external tool the
  // shell starts. The page only polls; the dongle and the process are the
  // shell's, and a refusal is rendered as its own sentence.
  readonly aircraft = signal<Aircraft[]>([]);
  readonly adsbNote = signal('Reading the aircraft tracker…');
  readonly adsbStatus = signal<AdsbStatus | null>(null);
  readonly aircraftOn = signal(false);
  readonly adsbBusy = signal(false);
  // The sky is read by a person, not a controller: a callsign or a floor turns
  // a hundred dots into the one they asked about. The controls stay on screen
  // while the tracker is off (disabled), so the panel says what it filters
  // instead of growing a second row on Start.
  readonly aircraftQuery = signal('');
  readonly aircraftAltFilter = signal('any');
  readonly visibleAircraft = computed(() =>
    filterAircraft(this.aircraft(), {
      query: this.aircraftQuery(),
      minAltitudeFt: aircraftMinAltitude(this.aircraftAltFilter()),
      hideGround: this.aircraftAltFilter() === 'flying',
    }),
  );
  readonly adsbSummary = computed(() => {
    const visible = this.visibleAircraft();
    // "No aircraft are being heard" over a filter that hid six of them is the
    // wrong sentence, and it reads as a dead tracker.
    if (!visible.length && this.aircraft().length) {
      return `${this.aircraft().length} aircraft in range — none match the filter.`;
    }
    return aircraftSummary(visible);
  });
  readonly adsbFilterNote = computed(() =>
    aircraftFilterNote(this.visibleAircraft().length, this.aircraft().length),
  );
  /**
   * The USB half of the tracker's status, in the panel a person opens to ask
   * why the sky is empty. Only the OFF-THE-BUS case is drawn: a stick that is
   * present needs no sentence, and About already carries the drop counts — the
   * map's job is to name what to fix, not to repeat a warning beside a working
   * tracker. The sentence is the SHELL's, so the two surfaces cannot disagree
   * about whether the stick is on the bus.
   */
  readonly adsbUsbNote = computed(() => {
    const usb = this.adsbStatus()?.usb;
    if (!usb || !usb.probed || usb.enumerated) {
      return '';
    }
    return usb.note;
  });
  /** A follow target: every poll re-centres on it until the map is let go. */
  readonly followHex = signal<string | null>(null);
  readonly aircraftOptionLabel = aircraftOptionLabel;
  /** Greatest distance an aircraft was heard from, per profile. */
  readonly farthest = signal<FarthestHeard | null>(null);

  // Flight details: ADS-B carries the callsign, not the airline or the route.
  // The directory answer is kept by callsign, with null meaning "asked and
  // not found"; `selectedHex` is the aircraft whose details are on the panel.
  readonly selectedHex = signal<string | null>(null);
  readonly flightInfo = signal<Record<string, FlightInfo | null>>({});
  readonly selectedAircraft = computed(() => {
    const hex = this.selectedHex();
    if (!hex) return null;
    return this.aircraft().find((craft) => craft.hex === hex) ?? null;
  });
  readonly selectedFlightCard = computed(() => {
    const craft = this.selectedAircraft();
    if (!craft) return null;
    const key = this.flightInfoKey(craft);
    const map = this.flightInfo();
    const info = map[key] ?? null;
    const checked = Object.prototype.hasOwnProperty.call(map, key);
    let note = '';
    if (!info) {
      if (!craft.flight) {
        note = 'No callsign heard, so there is no airline or route to look up.';
      } else if (!isAirlineCallsign(craft.flight)) {
        note = 'This callsign is not an airline flight, so there is no scheduled route.';
      } else if (checked) {
        note = 'This callsign is not in the flight directory.';
      } else {
        note = 'Looking up the airline and route…';
      }
    }
    return {
      label: aircraftLabel(craft),
      hex: craft.hex,
      airline: info?.airline?.name ?? null,
      logoUrl: info?.airline?.logoUrl ?? null,
      codes: flightRouteCodes(info),
      names: flightRouteNames(info),
      airframe: aircraftDetailsText(info?.aircraft ?? null),
      detail: aircraftDetail(craft, this.coords()),
      photoUrl: info?.aircraft?.photoUrl ?? null,
      note,
    };
  });
  /** Callsigns already asked for, so a poll never repeats a lookup. */
  private readonly requestedFlights = new Set<string>();
  private aircraftPopup: maplibregl.Popup | null = null;
  private aircraftPopupHex: string | null = null;
  /** One trail per heard aircraft, bounded by `TRAIL_MAX_POINTS`. */
  private trails: AircraftTrails = {};
  /** The poll while the tracker is on; null when it is off. */
  private aircraftTimer: ReturnType<typeof setInterval> | null = null;

  // The models are one MapLibre CUSTOM LAYER: the map already owns a WebGL
  // context, so a plane is a few hundred vertices in one program rather than a
  // DOM node per aircraft. The flat dot is kept transparent as the press target
  // when the models are drawn — a custom layer is not queryable — while the
  // label layer stays above the models.
  private aircraftProgram: WebGLProgram | null = null;
  private aircraftGl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  /** One detailed model per aircraft family, uploaded once. */
  private readonly aircraftModels = new Map<AircraftKind, UploadedAircraftModel>();
  /** One reusable dynamic buffer set for the 3D altitude trails. */
  private readonly trailBuffers: {
    positions: WebGLBuffer | null;
    normals: WebGLBuffer | null;
    indices: WebGLBuffer | null;
  } = { positions: null, normals: null, indices: null };
  private readonly aircraftUniforms: {
    matrix: WebGLUniformLocation | null;
    model: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    light: WebGLUniformLocation | null;
    ambient: WebGLUniformLocation | null;
    alpha: WebGLUniformLocation | null;
  } = { matrix: null, model: null, color: null, light: null, ambient: null, alpha: null };
  private aircraftAttributes = { position: -1, normal: -1 };
  /** Where each aircraft was at the previous poll, and when this poll landed. */
  private aircraftAnim: {
    from: Map<string, Aircraft>;
    startMs: number;
    durationMs: number;
  } = { from: new Map(), startMs: 0, durationMs: 0 };
  private aircraftFrame: ReturnType<typeof setTimeout> | null = null;
  /** When the repaint now on the GPU was requested, 0 when none is pending. */
  private aircraftRepaintAt = 0;
  /** This poll's scene costs more than a repaint is worth animating. */
  private aircraftSlow = false;

  // AZ 511 (Arizona DOT): cameras and road-weather stations on the map. The key
  // is shell-side; this page only learns whether one is configured.
  readonly cameras = signal<Az511Camera[]>([]);
  readonly weather = signal<Az511WeatherStation[]>([]);
  /** Live incidents — crashes, closures, roadwork — placed where they are. */
  readonly events = signal<Az511TrafficEvent[]>([]);
  readonly eventsError = signal<string | null>(null);
  readonly camsOn = signal(false);
  readonly weatherOn = signal(false);
  readonly eventsOn = signal(false);
  readonly eventsNote = computed(() => {
    const error = this.eventsError();
    if (error) return error;
    const count = this.events().length;
    return count
      ? `${count} traffic incident${count === 1 ? '' : 's'} on the map — press one for the road, lanes and time reported.`
      : 'AZ 511 reports no traffic incidents right now.';
  });
  readonly trafficBusy = signal(false);
  readonly keyConfigured = signal(false);
  readonly trafficKey = signal('');
  readonly trafficNote = signal('Reading the AZ 511 key…');
  /** How many stills are on the map, or why none are. */
  readonly photoNote = signal('');
  /**
   * The agency's own notices.
   *
   * An alert names COUNTIES, never a point, so it cannot be a marker on the
   * map: it is a sentence in this panel, filtered to what is in force when the
   * read landed. The stills and the route check are about places; a closure
   * notice is about a stretch of road.
   */
  readonly alerts = signal<Az511Alert[]>([]);
  /** One row per notice, with its window read off its own stamps. */
  readonly alertRows = computed(() =>
    this.alerts().map((alert) => ({
      id: alert.id,
      headline: alertHeadline(alert),
      where: alertRegionsText(alert),
      until: alertUntilText(alert.end_ms),
      high: alert.high_importance,
    })),
  );
  // A route check: what is near the map's own centre, so a person can pan or
  // type a coordinate and read the cameras they would pass — no hunting dots at
  // a zoom where they group.
  /** The template reads the same formatter the list does, so a row's number
   *  is one implementation. */
  readonly milesText = milesText;
  readonly nearRadius = signal('25');
  readonly nearList = signal<NearbyCamera[]>([]);
  readonly nearNote = signal('');
  // The same question along a LINE: the start is the map's own centre, the end
  // and the corridor width are typed. A route is what "what will I pass?"
  // means when the trip is not one place.
  readonly routeToLat = signal('');
  readonly routeToLon = signal('');
  readonly routeWidth = signal('2');
  readonly routeList = signal<RouteCamera[]>([]);
  readonly routeNote = signal('');
  // A checked route is worth keeping: a trip is a NAME for the end point (the
  // start is always where the map is), so the next check is one press.
  readonly trips = signal<RouteTrip[]>(readTrips());
  readonly tripName = signal('');
  /**
   * The name a trip is being EDITED under, or null when the form saves a new
   * one. A rename has to find the row it started from, or the edit would leave
   * the old trip beside the new one.
   */
  readonly editingTrip = signal<string | null>(null);
  /**
   * Has the BOX's trip list been read yet?
   *
   * A save REPLACES the stored document with what this page holds, so a press
   * in the first moments after a load would write one trip over every trip the
   * box already had. The form stays disabled until the read has landed (bench
   * 2026-11-23: a live spec's save dropped two saved trips).
   */
  readonly tripsLoaded = signal(false);
  /** A check that finished before the map style did, drawn once it can be. */
  private pendingRoute: RoutePoint[] | null = null;
  /** The `?trip=` check runs once per page. */
  private queriedTripDone = false;
  /** `?az511=1` opens this panel on arrival: /remote links here with it, so a
   *  phone lands on the traffic controls instead of a closed summary. */
  readonly trafficOpen = signal(
    this.route.snapshot.queryParamMap.get('az511') === '1',
  );

  // --- The optional Esri scene ---------------------------------------------
  //
  // `?scene=esri` asks for it on arrival, and a press asks for it after that.
  // It is a second ENGINE, not a layer: ArcGIS's SDK, basemaps and elevation
  // service replace the picture while MapLibre keeps running underneath, so
  // closing it is instant and nothing about the page depends on it.
  readonly esriOpen = signal(this.route.snapshot.queryParamMap.get('scene') === 'esri');
  readonly esriKeyed = signal<boolean | null>(null);
  readonly esriBusy = signal(false);
  readonly esriNote = signal<string | null>(null);
  readonly esriHost = viewChild<ElementRef<HTMLDivElement>>('esriHost');
  readonly esriLine = computed(() =>
    esriSceneLine(this.esriKeyed(), this.esriOpen(), this.esriNote()),
  );
  private esriView: { destroy?: () => void } | null = null;
  // A corridor is a straight line unless the reader asks for the driving route:
  // that is a second service (OSRM's public demo server) behind one press.
  readonly followRoads = signal(readRoads());
  readonly routeBusy = signal(false);
  readonly trafficCount = computed(() => {
    const cameras = this.cameras().length;
    const stations = this.weather().length;
    const incidents = this.events().length;
    if (!cameras && !stations && !incidents) return '';
    return `${cameras} camera${cameras === 1 ? '' : 's'} · ${stations} weather station${
      stations === 1 ? '' : 's'
    } · ${incidents} incident${incidents === 1 ? '' : 's'} loaded from az511.com.`;
  });
  readonly coordsLabel = computed(() => {
    const here = this.coords();
    return here ? formatCoords(here.lat, here.lon) : 'Location not known yet';
  });

  constructor() {
    // A profile switch re-reads the switches: they are that profile's, and the
    // map must not keep the previous person's photograph. `untracked` keeps
    // the signal writes below out of this effect's dependencies.
    effect(() => {
      const profileId = this.profiles.activeProfileId();
      untracked(() => {
        this.applyStoredView(profileId);
        this.farthest.set(this.readFarthest(profileId));
      });
    });
    afterNextRender(() => {
      this.start();
      // The key and the trip list are read BEFORE a `?trip=` check: that check
      // needs both, and a boot that checked first would answer "save a key"
      // over a page whose key is already saved.
      void (async () => {
        await this.loadTrafficStatus();
        await this.loadTrips();
        await this.checkQueriedTrip();
        await this.loadAdsbStatus();
        // `?scene=esri` asked for the second engine on arrival. The key state is
        // read either way, so the panel can say what a press would do.
        if (this.esriOpen()) {
          await this.openEsriScene();
        } else {
          this.esriKeyed.set(await this.bridge.arcgisKeyGet().catch(() => null));
        }
      })();
    });
    this.destroyRef.onDestroy(() => {
      // The decoder holds the SDR, so leaving the page has to let it go: a
      // closed tab must not make the tuner unusable until the app restarts.
      this.stopAircraft();
      this.stopWater();
      this.closeEsriScene();
      if (this.hudFrame !== null) {
        cancelAnimationFrame(this.hudFrame);
        this.hudFrame = null;
      }
      if (this.windTimer !== null) {
        clearTimeout(this.windTimer);
        this.windTimer = null;
      }
      if (this.clockTimer !== null) {
        clearInterval(this.clockTimer);
        this.clockTimer = null;
      }
      this.clearWind();
      this.map?.remove();
      this.map = null;
    });
  }

  private start(): void {
    configureWorker();
    // A world view first, then a flight to the person: a map that opens at the
    // user's rooftop has no context, and one that never moves is not "based on
    // the user's location".
    const map = new maplibregl.Map({
      container: this.host().nativeElement,
      style: BASEMAP_STYLE,
      center: WORLD_CENTER,
      zoom: WORLD_ZOOM,
      attributionControl: { compact: true },
      maxPitch: 85,
    });
    this.map = map;
    // The live clock's tick: only an hour that follows "Now" moves, and a
    // chosen hour is left exactly where the slider put it.
    this.clockTimer = setInterval(() => {
      if (this.timeOfDay() !== null) return;
      this.liveNow.set(Date.now());
      this.applySun();
    }, 30_000);
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-left');
    map.on('error', (event) => {
      const message = event.error?.message;
      if (message) this.status.set(`Map error: ${message}`);
    });
    map.on('load', () => {
      this.addSatellite(map);
      this.addTerrain(map);
      this.addWater(map);
      this.ready.set(true);
      this.applySun();
      this.status.set('Ready.');
      this.applyQueryOptions(map);
      this.bindCameraPhotos();
      this.bindHud(map);
      this.updateHud();
      this.centreOnMe();
      // A `?trip=` check can land before the style is ready; its corridor is
      // drawn now rather than lost to a map that was still starting.
      const pending = this.pendingRoute;
      if (pending) this.drawRoute(pending);
    });
  }

  private addTerrain(map: MapLibreMap): void {
    if (!map.getSource(TERRAIN_SOURCE_ID)) {
      map.addSource(TERRAIN_SOURCE_ID, terrainSource());
    }
    if (!map.getLayer(HILLSHADE_LAYER_ID)) {
      // Under the labels: shading over text is what makes a 3D map unreadable.
      const firstLabel = map.getStyle().layers?.find((layer) => layer.type === 'symbol')?.id;
      map.addLayer(hillshadeLayer(), firstLabel);
    }
    if (this.terrain()) {
      map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration: 1.2 });
    }
  }

  /**
   * The basemap's own water, given the drive page's ripples.
   *
   * Liberty paints an ocean as one flat blue, which at street level is the same
   * diagram a park is — and this page can fly right down to a street. The tile
   * is the drive page's own, so two views of one bay agree; it is painted on the
   * basemap's `water` layer rather than a fill of its own, which keeps the
   * style's own ordering without guessing an insert index. The photograph is
   * opaque, so the cycle is idle while it is on: a kiosk must not repaint an
   * ocean nobody can see.
   *
   * The GLOBE is a second tile: the street ripple is a few metres of canal and
   * repeats into cloth at `WORLD_ZOOM` and across the middle zooms, where open
   * water is still a whole bay on screen. A broad, low-contrast sea carries the
   * water until the city view, then fades out (see `WORLD_WATER`). That layer
   * goes under the satellite photograph and above the basemap's fills — before
   * the raster when it exists, else at the ground/label boundary — and it is
   * static on purpose: an ocean repainting under a globe is the one thing a
   * kiosk should not pay for.
   */
  private addWater(map: MapLibreMap): void {
    if (!map.getLayer('water')) {
      return;
    }
    try {
      GROUND_TEXTURE.water.forEach((id, index) => {
        if (!map.hasImage(id)) {
          map.addImage(id, waterPatternImage(index, this.nightSea()), { pixelRatio: 1 });
        }
      });
      map.setPaintProperty('water', 'fill-pattern', GROUND_TEXTURE.water[0]);
      if (!map.hasImage(WORLD_WATER.image)) {
        map.addImage(WORLD_WATER.image, worldWaterImage(this.nightSea()), { pixelRatio: 1 });
      }
      if (!map.getLayer(WORLD_WATER.layer)) {
        map.addLayer(
          worldWaterLayer(),
          worldWaterInsertBefore(map.getStyle().layers),
        );
      }
    } catch {
      // A basemap that refuses a pattern keeps its own blue.
      return;
    }
    this.stopWater();
    this.waterTimer = setInterval(() => {
      if (this.satellite()) {
        return;
      }
      const target = this.map;
      if (!target || (typeof document !== 'undefined' && document.hidden)) {
        return;
      }
      this.waterPhase = (this.waterPhase + 1) % GROUND_TEXTURE.water.length;
      const id = GROUND_TEXTURE.water[this.waterPhase] ?? GROUND_TEXTURE.water[0];
      try {
        if (target.getLayer('water')) {
          target.setPaintProperty('water', 'fill-pattern', id);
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

  /** Centre on the browser's fix, and say exactly what happened when it cannot. */
  centreOnMe(): void {
    if (!('geolocation' in navigator)) {
      this.status.set(geoFailureMessage(undefined));
      return;
    }
    this.status.set('Asking this browser for your location…');
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        this.coords.set({ lat, lon });
        this.latText.set(lat.toFixed(4));
        this.lonText.set(lon.toFixed(4));
        const accuracy = Math.round(position.coords.accuracy);
        this.status.set(`Centred on ${formatCoords(lat, lon)} (±${accuracy} m).`);
        this.applySun();
        this.flyTo(lat, lon, 15.2);
      },
      (error) => this.status.set(geoFailureMessage(error.code)),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60_000 },
    );
  }

  /** Manual coordinates: the answer when a headless box has no GeoClue provider. */
  goToInput(): void {
    const target = parseCoordinates(this.latText(), this.lonText());
    if (!target) {
      this.status.set('Those are not coordinates — latitude −90…90, longitude −180…180.');
      return;
    }
    this.coords.set(target);
    this.status.set(`Centred on ${formatCoords(target.lat, target.lon)} (typed).`);
    this.applySun();
    this.flyTo(target.lat, target.lon, 15.2);
  }

  private flyTo(lat: number, lon: number, zoom: number): void {
    const target = flyTarget(lat, lon);
    this.map?.flyTo({
      center: [target.lon, target.lat],
      zoom,
      pitch: this.tilted() ? 60 : 0,
      bearing: 0,
      duration: 1800,
    });
  }

  togglePitch(): void {
    const next = !this.tilted();
    this.tilted.set(next);
    this.map?.easeTo({ pitch: next ? 60 : 0, duration: 700 });
  }

  /**
   * The imagery layer, added UNDER the basemap's roads, labels and buildings.
   *
   * Called from the style's own `load` (a layer needs the style) and from the
   * toggle. `satelliteInsertBefore` decides the index; see its own comment for
   * why this is an insert and not a `setStyle`.
   */
  /**
   * One profile's stored switches, or the page's defaults.
   *
   * Read from localStorage like the AZ 511 roads toggle beside it: this is a
   * way of LOOKING at the map, so it belongs to the browser and to the person
   * whose profile is active rather than to the box's store. A store that
   * throws (storage refused) costs the memory, never the map.
   */
  private readView(profileId: number): ViewPrefs {
    try {
      return parseViewPrefs(localStorage.getItem(viewPrefsKey(profileId)));
    } catch {
      return { ...VIEW_DEFAULTS };
    }
  }

  /** Put one profile's switches on the map — after a profile change, or on the
   *  effect's first run (when there is no map yet, the signals alone are it). */
  private applyStoredView(profileId: number): void {
    const prefs = this.readView(profileId);
    this.satellite.set(prefs.satellite);
    this.imageryLabels.set(prefs.labels);
    this.nightSea.set(prefs.nightSea);
    const map = this.map;
    if (!map || !this.ready()) return;
    // The sea's hour and its veil are this profile's as well as the imagery.
    this.paintSea();
    this.applyNightVeil();
    if (prefs.satellite) {
      this.addSatellite(map);
      // The other profile may have left the label overlay up; imagery without
      // it is a state this profile chose.
      if (!prefs.labels && map.getLayer(REFERENCE_LAYER_ID)) map.removeLayer(REFERENCE_LAYER_ID);
      return;
    }
    if (map.getLayer(REFERENCE_LAYER_ID)) map.removeLayer(REFERENCE_LAYER_ID);
    if (map.getLayer(SATELLITE_LAYER_ID)) map.removeLayer(SATELLITE_LAYER_ID);
  }

  /** Remember the switches for the profile that is looking. */
  private saveView(): void {
    try {
      localStorage.setItem(
        viewPrefsKey(this.profiles.activeProfileId()),
        serializeViewPrefs({
          satellite: this.satellite(),
          labels: this.imageryLabels(),
          nightSea: this.nightSea(),
        }),
      );
    } catch {
      // A preference, not data: the switch still works for this session.
    }
  }

  private addSatellite(map: MapLibreMap): void {
    if (!this.satellite()) return;
    if (!map.getSource(SATELLITE_SOURCE_ID)) {
      map.addSource(SATELLITE_SOURCE_ID, satelliteSource());
    }
    if (!map.getLayer(SATELLITE_LAYER_ID)) {
      const before = satelliteInsertBefore(map.getStyle().layers);
      map.addLayer(satelliteLayer(), before);
    }
    if (this.imageryLabels()) this.addReference(map);
  }

  /**
   * Esri's boundaries/labels raster, ON TOP of the imagery.
   *
   * Same insert target as the imagery, which is what stacks it directly above:
   * `addLayer(x, before)` puts x underneath `before`, so the second call lands
   * over the first and both stay under the roads, the buildings and this
   * page's own overlays.
   */
  private addReference(map: MapLibreMap): void {
    if (!map.getSource(REFERENCE_SOURCE_ID)) {
      map.addSource(REFERENCE_SOURCE_ID, referenceSource());
    }
    if (!map.getLayer(REFERENCE_LAYER_ID)) {
      const before = satelliteInsertBefore(map.getStyle().layers);
      map.addLayer(referenceLayer(), before);
    }
  }

  toggleImageryLabels(): void {
    const next = withLabels(
      { satellite: this.satellite(), labels: this.imageryLabels(), nightSea: this.nightSea() },
      !this.imageryLabels(),
    );
    this.imageryLabels.set(next.labels);
    this.satellite.set(next.satellite);
    const map = this.map;
    if (!next.labels) {
      if (map?.getLayer(REFERENCE_LAYER_ID)) map.removeLayer(REFERENCE_LAYER_ID);
      this.status.set('Imagery labels off.');
      this.saveView();
      return;
    }
    // Labels alone are a raster with nothing under it, so the press implies
    // the imagery it annotates — `withLabels` has already said so, and
    // `addSatellite` adds both because `imageryLabels()` is now true.
    if (map && this.ready()) this.addSatellite(map);
    this.status.set('Imagery labels on — Esri boundaries and places over the photograph.');
    this.saveView();
  }

  toggleSatellite(): void {
    // The labels ride the photograph. With it gone the switch must not keep
    // reading `Labels on` over a basemap that already draws its own, and the
    // next `Satellite on` should not silently resurrect a raster somebody
    // turned off with the imagery — so `withSatellite` clears them whatever
    // the map is doing, not only when a layer was there to remove.
    const next = withSatellite(
      { satellite: this.satellite(), labels: this.imageryLabels(), nightSea: this.nightSea() },
      !this.satellite(),
    );
    this.satellite.set(next.satellite);
    this.imageryLabels.set(next.labels);
    const map = this.map;
    if (map && this.ready()) {
      if (next.satellite) {
        this.addSatellite(map);
      } else {
        // The labels are a raster over a photograph: without the photograph
        // they are boundaries on a basemap that already draws them.
        if (map.getLayer(REFERENCE_LAYER_ID)) map.removeLayer(REFERENCE_LAYER_ID);
        if (map.getLayer(SATELLITE_LAYER_ID)) map.removeLayer(SATELLITE_LAYER_ID);
      }
    }
    this.saveView();
    this.status.set(
      next.satellite
        ? 'Satellite imagery on (Esri World Imagery) — the buildings stay extrusions above it.'
        : 'Satellite imagery off (vector basemap).',
    );
  }
  toggleTerrain(): void {
    const next = !this.terrain();
    this.terrain.set(next);
    if (this.map && this.ready()) {
      this.map.setTerrain(
        next ? { source: TERRAIN_SOURCE_ID, exaggeration: 1.2 } : null,
      );
    }
    this.status.set(next ? 'Terrain relief on.' : 'Terrain relief off (flat).');
  }

  /**
   * Switch the procedural sea between daylight and night.
   *
   * Both tiles are painted IMAGES, so this is an `updateImage` rather than a
   * layer rebuild — and it changes both, because the calm ocean hands over to
   * the street ripple at z12; a night sea must not meet a sunlit canal. The
   * basemap's land, buildings and labels are left alone: this is the sea's
   * hour, not the clock's.
   */
  toggleSeaNight(): void {
    this.nightSea.update((night) => !night);
    this.paintSea();
    this.applyNightVeil();
    this.saveView();
    this.status.set(this.nightSea() ? 'Night pass — the sea, the land and the labels.' : 'Sea in daylight.');
  }

  /** Repaint the procedural sea for the chosen hour: calm ocean and street. */
  private paintSea(): void {
    const map = this.map;
    if (!map) return;
    const night = this.nightSea();
    try {
      if (map.hasImage(WORLD_WATER.image)) {
        map.updateImage(WORLD_WATER.image, worldWaterImage(night));
      }
      GROUND_TEXTURE.water.forEach((id, index) => {
        if (map.hasImage(id)) {
          map.updateImage(id, waterPatternImage(index, night));
        }
      });
    } catch {
      // A renderer that will not take the palette keeps the one it has.
    }
  }

  /**
   * Put the night veil over the map, or take it off.
   *
   * Two hours share this one layer: the sea-night switch (its own strength)
   * and the sun's own darkness (twilight to night). The stronger one wins, and
   * removing the layer puts back exactly what was underneath.
   */
  private applyNightVeil(): void {
    const map = this.map;
    if (!map) return;
    const seaAlpha = this.nightSea() ? NIGHT_SEA_VEIL_ALPHA : 0;
    const darkness = Math.max(seaAlpha, this.timeScene().scene.veilOpacity);
    try {
      if (darkness > 0.01) {
        const colour = nightVeilColor(darkness);
        if (!map.getLayer(NIGHT_VEIL_LAYER_ID)) {
          map.addLayer(nightVeilLayer(colour));
        } else {
          map.setPaintProperty(NIGHT_VEIL_LAYER_ID, 'background-color', colour);
        }
      } else if (map.getLayer(NIGHT_VEIL_LAYER_ID)) {
        map.removeLayer(NIGHT_VEIL_LAYER_ID);
      }
    } catch {
      // A style that will not take the veil keeps the hour it has.
    }
  }

  /**
   * Put the sun's hour on the map: the light (the shaded sides of buildings),
   * the sky and fog, the terrain hillshade's own direction, the veil, and one
   * repaint so the aircraft's shading and shadows follow.
   */
  private applySun(announce = false): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    const { sun, scene, where, atMs } = this.timeScene();
    try {
      map.setLight(scene.light);
      map.setSky(scene.sky);
      if (map.getLayer(HILLSHADE_LAYER_ID)) {
        map.setPaintProperty(HILLSHADE_LAYER_ID, 'hillshade-illumination-direction', sun.azimuthDeg);
        map.setPaintProperty(HILLSHADE_LAYER_ID, 'hillshade-illumination-anchor', 'map');
      }
    } catch {
      // An engine that refuses a light or a sky keeps the hour it has.
    }
    this.applyNightVeil();
    if (announce) {
      const at = new Date(atMs);
      const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
      const side = sun.elevationDeg >= 0 ? 'above' : 'below';
      this.status.set(
        `${clock} at ${formatCoords(where.lat, where.lon)}: ${scene.label.toLowerCase()} — ` +
          `sun ${compassName(sun.azimuthDeg)} ${Math.round(Math.abs(sun.elevationDeg))}° ${side} the horizon` +
          `${scene.shadows ? ', aircraft shadows on' : ', no shadows after dark'}.`,
      );
    }
    this.updateHud();
    map.triggerRepaint();
  }

  /** Choose the hour the sun is at: minutes from local midnight. */
  setTimeOfDay(raw: string | number): void {
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    const minutes = ((Math.round(value) % 1440) + 1440) % 1440;
    this.timeOfDay.set(minutes);
    this.applySun(true);
  }

  /** Hand the hour back to the clock. */
  setTimeNow(): void {
    this.timeOfDay.set(null);
    this.liveNow.set(Date.now());
    this.applySun(true);
  }

  async toggleEsriScene(): Promise<void> {
    if (this.esriOpen()) {
      this.closeEsriScene();
      return;
    }
    await this.openEsriScene();
  }

  /**
   * Open the scene, or say exactly what is stopping it.
   *
   * The key check is here rather than in the template because this is the one
   * credential of the app that has to reach the PAGE (Esri's SDK runs here), and
   * a scene started without one would draw ArcGIS's own error over the map.
   */
  private async openEsriScene(): Promise<void> {
    if (this.esriBusy()) {
      return;
    }
    this.esriBusy.set(true);
    this.esriNote.set(null);
    try {
      const keyed = await this.bridge.arcgisKeyGet().catch(() => null);
      this.esriKeyed.set(keyed);
      if (keyed !== true) {
        this.esriNote.set(
          keyed === null
            ? 'This build cannot say whether an ArcGIS key is stored — update the shell, or paste one in About → Connection & Storage.'
            : 'No ArcGIS API key yet. Paste one in About → Connection & Storage (developers.arcgis.com issues them). MapLibre needs no key and is what the page uses now.',
        );
        this.esriOpen.set(false);
        return;
      }
      const key = await this.bridge.arcgisKeyForScene().catch(() => null);
      if (!key) {
        this.esriNote.set(
          'The shell has an ArcGIS key but did not hand one over — try again, or re-save it in About.',
        );
        this.esriOpen.set(false);
        return;
      }
      this.esriOpen.set(true);
      // The container has to exist AND be laid out before the SDK measures it.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await this.buildEsriScene(key);
    } catch (error) {
      this.closeEsriScene();
      this.esriNote.set(`The Esri scene did not start: ${reasonText(error)}`);
    } finally {
      this.esriBusy.set(false);
    }
  }

  private async buildEsriScene(apiKey: string): Promise<void> {
    const host = this.esriHost()?.nativeElement;
    if (!host) {
      throw new Error('the scene container was not on the page');
    }
    this.closeEsriScene(false);
    // The SDK is loaded from Esri's CDN, so the specifier is a URL: a static
    // `import` cannot take one and the build would try to resolve it as a
    // package. A runtime import is the only shape that works here.
    //
    // These are the ESM CLASS paths, not the CDN root: `js.arcgis.com/5.1/` is
    // the AMD loader and importing it resolves an empty module (bench
    // 2026-12-04 — the first live press of this page failed on exactly that).
    const load = new Function('u', 'return import(u)') as (url: string) => Promise<unknown>;
    const [sceneModule, configModule] = (await Promise.all([
      load(ESRI_SCENE_VIEW_URL),
      load(ESRI_CONFIG_URL).catch(() => null),
    ])) as [
      { default?: unknown; SceneView?: unknown } | null,
      { default?: { apiKey?: string } } | null,
    ];
    const SceneView = (sceneModule?.default ?? sceneModule?.SceneView) as
      | (new (options: Record<string, unknown>) => {
          when?: () => Promise<unknown>;
          destroy?: () => void;
        })
      | undefined;
    if (typeof SceneView !== 'function') {
      throw new Error("ArcGIS's SDK did not expose SceneView");
    }
    // The key is the config module's, which is where the SDK reads it from.
    const config = configModule?.default;
    if (config) {
      config.apiKey = apiKey;
    }
    const here = this.coords();
    const view = new SceneView({
      container: host,
      ...esriSceneSpec(here?.lat ?? 0, here?.lon ?? 0),
    });
    this.esriView = view;
    if (view.when) {
      // BOUNDED: a scene that never becomes ready used to spin here for ever,
      // leaving the toggle disabled and the panel claiming the scene was open
      // (measured twice: 78 s and 90 s, no canvas, no error, no `failed`).
      // "Not being able to measure" must read as its own sentence.
      await Promise.race([
        view.when(),
        new Promise((_, reject) =>
          setTimeout(() => {
            // Name WHICH half stalled: the SDK's view attaches its root and its
            // WebGL surface as it starts, so a host holding both and no
            // <canvas> is the CDN build never drawing (the state every lab run
            // on this box reached), while no root at all is a view that never
            // got started. A single "renderer never started" sentence sent the
            // first reader after WebGL when WebGL2 was fine.
            const started = host.querySelector('.esri-view-root') !== null;
            reject(
              new Error(
                started
                  ? `the Esri view started but attached no canvas in ${ESRI_READY_TIMEOUT_MS / 1000} s — the CDN ES module build does not render on this box`
                  : `the Esri SDK loaded but its view never started within ${ESRI_READY_TIMEOUT_MS / 1000} s`,
              ),
            );
          }, ESRI_READY_TIMEOUT_MS),
        ),
      ]);
    }
  }

  private closeEsriScene(close = true): void {
    try {
      this.esriView?.destroy?.();
    } catch {
      // A scene already torn down is a closed scene.
    }
    this.esriView = null;
    if (close) {
      this.esriOpen.set(false);
    }
  }

  /** `?data=<geojson url>` and `?pmtiles=<tiles url>` open straight into a view. */
  private applyQueryOptions(map: MapLibreMap): void {
    const params = this.route.snapshot.queryParamMap;
    const data = params.get('data');
    if (data) void this.loadOverlayFrom(data);
    const tiles = params.get('pmtiles');
    if (tiles) this.addOverture(tiles);
  }

  async loadOverlayFrom(url: string): Promise<void> {
    if (!this.map || !this.ready()) {
      this.overlayNote.set('The map is not ready yet — try the overlay again in a moment.');
      return;
    }
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/geo+json, application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as GeoJSON.GeoJSON;
      this.applyOverlay(data, url);
      this.overlayUrl.set(url);
    } catch (error) {
      this.overlayNote.set(`Could not load ${url}: ${(error as Error).message}`);
    }
  }

  loadOverlayInput(): void {
    void this.loadOverlayFrom(this.overlayUrl());
  }

  loadSample(): void {
    const here = this.coords() ?? { lat: 33.4484, lon: -112.074 };
    this.applyOverlay(sampleOverlay(here.lat, here.lon), 'three sample points');
  }

  private applyOverlay(data: GeoJSON.GeoJSON, label: string): void {
    const map = this.map;
    if (!map) return;
    // A second overlay may be a different geometry, so every kind is cleared:
    // a circle layer left over a polygon reads as a half-drawn overlay.
    for (const id of OVERLAY_LAYER_IDS(OVERLAY_SOURCE_ID)) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    const existing = map.getSource(OVERLAY_SOURCE_ID) as GeoJSONSource | undefined;
    if (existing) {
      existing.setData(data);
    } else {
      map.addSource(OVERLAY_SOURCE_ID, overlaySource(OVERLAY_SOURCE_ID, data));
    }
    const kind = overlayKindFor(data);
    for (const layer of overlayLayers(OVERLAY_SOURCE_ID, kind)) map.addLayer(layer);
    this.overlayNote.set(`Overlay: ${label} (${kind}).`);
  }

  addOvertureInput(): void {
    this.addOverture(this.pmtilesText());
  }

  /** Overture buildings from a PMTiles file, drawn as extrusions. */
  addOverture(urlText: string): void {
    const map = this.map;
    const url = pmtilesUrl(urlText);
    if (!map || !url) {
      this.overlayNote.set('That is not an http(s) address for a .pmtiles file.');
      return;
    }
    registerPmtilesProtocol();
    if (!map.getSource(OVERTURE_SOURCE_ID)) {
      map.addSource(OVERTURE_SOURCE_ID, { type: 'vector', url });
    }
    for (const layer of overtureLayers(OVERTURE_SOURCE_ID)) {
      if (!map.getLayer(layer.id)) map.addLayer(layer);
    }
    this.overlayUrl.set(urlText);
    this.overlayNote.set(`Overture buildings: ${url.replace('pmtiles://', '')}.`);
  }

  // --- AZ 511 traffic cameras and road weather -----------------------------

  private async loadTrafficStatus(): Promise<void> {
    if (!this.bridge.isNative) {
      this.trafficNote.set(
        'AZ 511 data is read by the recording box — open this page on that box ' +
          '(or its LAN gateway). A plain browser cannot call the API.',
      );
      return;
    }
    const status = await this.bridge.az511Status();
    if (!status) {
      this.trafficNote.set('This build cannot read an AZ 511 key — update the shell.');
      return;
    }
    this.keyConfigured.set(status.configured);
    this.trafficNote.set(status.note);
  }

  async saveTrafficKey(): Promise<void> {
    if (!this.bridge.isNative) return;
    this.trafficBusy.set(true);
    try {
      const configured = await this.bridge.az511KeySet(this.trafficKey());
      this.keyConfigured.set(configured);
      this.trafficKey.set('');
      // A replaced key must not be answered from the previous one's cache.
      this.cameras.set([]);
      this.weather.set([]);
      this.events.set([]);
      this.eventsError.set(null);
      this.alerts.set([]);
      this.trafficNote.set(
        configured
          ? 'Key saved. Press Cameras, Road weather or Incidents to put them on the map.'
          : 'Key cleared.',
      );
    } catch (error) {
      this.trafficNote.set(`Could not save the key: ${(error as Error).message}`);
    } finally {
      this.trafficBusy.set(false);
    }
  }

  /** One API call each; whichever half answered is kept and the other says why. */
  async refreshTraffic(): Promise<boolean> {
    if (!this.bridge.isNative) return false;
    if (!this.keyConfigured()) {
      this.trafficNote.set('Save an AZ 511 key first.');
      return false;
    }
    this.trafficBusy.set(true);
    const notes: string[] = [];
    const [cameras, weather, events, alerts] = await Promise.allSettled([
      this.bridge.az511Cameras(),
      this.bridge.az511Weather(),
      this.bridge.az511Events(),
      this.bridge.az511Alerts(),
    ]);
    if (cameras.status === 'fulfilled' && cameras.value) {
      this.cameras.set(cameras.value);
    } else if (cameras.status === 'rejected') {
      notes.push(String(cameras.reason));
    }
    if (weather.status === 'fulfilled' && weather.value) {
      this.weather.set(weather.value);
    } else if (weather.status === 'rejected') {
      notes.push(String(weather.reason));
    }
    if (events.status === 'fulfilled' && events.value) {
      this.events.set(events.value);
      this.eventsError.set(null);
    } else if (events.status === 'rejected') {
      this.eventsError.set(String(events.reason));
    }
    // A notice that cannot be read is NOT the road's condition, so a refused
    // alerts feed adds no sentence to a note about what loaded.
    if (alerts.status === 'fulfilled' && alerts.value) {
      this.alerts.set(activeAlerts(alerts.value, Date.now()));
    }
    this.trafficBusy.set(false);
    const usable = this.cameras().length > 0 || this.weather().length > 0;
    this.trafficNote.set(
      notes.length
        ? notes.join(' ')
        : usable
          ? 'Loaded from az511.com — cached for five minutes.'
          : 'AZ 511 answered with no cameras and no weather stations.',
    );
    // A refresh has to reach a layer that is already on the map, and the
    // stills a view that is already open.
    if (this.camsOn()) {
      this.drawCameras();
      void this.refreshCameraPhotos();
    }
    if (this.weatherOn()) this.drawWeather();
    if (this.eventsOn()) this.drawEvents();
    return usable;
  }

  async toggleCameras(): Promise<void> {
    if (this.camsOn()) {
      this.removeTrafficLayers(CAMERA_SOURCE_ID, [
        CAMERA_CLUSTER_LAYER_ID,
        CAMERA_CLUSTER_COUNT_LAYER_ID,
        CAMERA_LAYER_ID,
      ]);
      this.camsOn.set(false);
      this.clearCameraPhotos();
      return;
    }
    if (!this.cameras().length && !(await this.refreshTraffic())) return;
    this.drawCameras();
    this.camsOn.set(true);
    this.bindCameraPhotos();
    await this.refreshCameraPhotos();
  }

  async toggleWeather(): Promise<void> {
    if (this.weatherOn()) {
      this.removeTrafficLayers(WEATHER_SOURCE_ID, [WEATHER_LAYER_ID]);
      this.weatherOn.set(false);
      return;
    }
    if (!this.weather().length && !(await this.refreshTraffic())) return;
    this.drawWeather();
    this.weatherOn.set(true);
  }

  private drawCameras(): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    // Clustered: 644 points at state zoom cover each other and none can be
    // pressed, so the source groups them and the layers draw the count.
    this.putTrafficSource(CAMERA_SOURCE_ID, cameraCollection(this.cameras()), {
      cluster: true,
      clusterMaxZoom: 9,
      clusterRadius: 44,
    });
    for (const layer of [...cameraClusterLayers(), ...cameraLayers()]) {
      if (!map.getLayer(layer.id)) map.addLayer(layer);
    }
    this.bindTrafficClick();
  }

  // --- Camera stills pinned to their cameras -------------------------------

  /**
   * A still is the one AZ 511 fact a dot cannot show, so it is drawn ON the map
   * at the camera's own position once the view is close enough for a picture to
   * be a place rather than a mosaic.
   *
   * These are DOM markers rather than a symbol layer's icons on purpose. The
   * shell hands the desktop `asset://localhost/…` and a LAN tab a gateway URL,
   * and a WebGL texture upload from a cross-origin image without CORS headers
   * either taints the canvas or throws — while an `<img>` is exactly what every
   * other picture in this app already uses (the popup beside it included).
   * Markers are also what MapLibre repositions on every frame, so a pan costs a
   * transform rather than a layer rebuild.
   *
   * The styles are INLINE because a marker's node is created outside Angular's
   * template, so an emulated-encapsulation rule would never match it.
   */
  private readonly photoMarkers = new Map<number, maplibregl.Marker>();
  private readonly photoUrls = new Map<number, string | null>();
  private photoMoveBound = false;
  private photoTimer: ReturnType<typeof setTimeout> | null = null;

  private bindCameraPhotos(): void {
    const map = this.map;
    if (!map || this.photoMoveBound) return;
    // `moveend` fires after a pan AND after a zoom, which is the one event both
    // halves need. Debounced, because a wheel zoom fires it repeatedly.
    map.on('moveend', () => this.scheduleCameraPhotos());
    this.photoMoveBound = true;
  }

  private scheduleCameraPhotos(): void {
    if (this.photoTimer !== null) clearTimeout(this.photoTimer);
    this.photoTimer = setTimeout(() => {
      this.photoTimer = null;
      void this.refreshCameraPhotos();
    }, 260);
  }

  private clearCameraPhotos(): void {
    for (const marker of this.photoMarkers.values()) marker.remove();
    this.photoMarkers.clear();
    this.photoNote.set('');
  }

  /** Draw the stills of the cameras in view, and drop the ones that left it. */
  private async refreshCameraPhotos(): Promise<void> {
    const map = this.map;
    if (!map || !this.camsOn() || !this.ready()) {
      this.clearCameraPhotos();
      return;
    }
    if (map.getZoom() < CAMERA_PHOTO_MIN_ZOOM) {
      this.clearCameraPhotos();
      this.photoNote.set(
        `Camera stills appear on the map from zoom ${CAMERA_PHOTO_MIN_ZOOM} — zoom in on a road.`,
      );
      return;
    }
    const bounds = map.getBounds();
    const wanted = camerasInView(this.cameras(), {
      west: bounds.getWest(),
      south: bounds.getSouth(),
      east: bounds.getEast(),
      north: bounds.getNorth(),
    });
    const keep = new Set(wanted.map((camera) => camera.id));
    for (const [id, marker] of this.photoMarkers) {
      if (keep.has(id)) continue;
      marker.remove();
      this.photoMarkers.delete(id);
    }
    for (const camera of wanted) {
      if (!this.photoMarkers.has(camera.id)) void this.addCameraPhoto(camera);
    }
    this.photoNote.set(
      wanted.length
        ? `${wanted.length} camera still${wanted.length === 1 ? '' : 's'} on the map — the ` +
            `nearest ${CAMERA_PHOTO_MAX} to the middle of the screen. Press one for its readings.`
        : 'No camera stills in this view — pan to a road, or zoom out for the dots.',
    );
  }

  /** One marker: the shell's cached still, pinned at its camera. */
  private async addCameraPhoto(camera: Az511Camera): Promise<void> {
    const url = await this.localPhoto(camera);
    const map = this.map;
    if (!url || !map || !this.camsOn() || this.photoMarkers.has(camera.id)) return;
    const element = document.createElement('div');
    element.style.cssText =
      'width:92px;height:52px;border-radius:6px;overflow:hidden;cursor:pointer;' +
      'border:2px solid rgba(255,255,255,0.92);background:#0f172a;' +
      'box-shadow:0 2px 8px rgba(15,23,42,0.55);';
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', `Camera still: ${camera.name}`);
    element.title = `${camera.name} — ${camera.roadway || 'AZ 511'}`;
    const image = document.createElement('img');
    image.src = url;
    image.alt = '';
    image.decoding = 'async';
    image.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
    element.appendChild(image);
    element.addEventListener('click', (event) => {
      // The map's own click handler is bound too, so a marker press must not
      // also be read as a press on the ground under it.
      event.stopPropagation();
      const station =
        this.weather().find((row) => row.source_id === camera.source_id) ?? null;
      void this.openSitePopup(camera, station, new maplibregl.LngLat(camera.lon, camera.lat));
    });
    const marker = new maplibregl.Marker({ element, anchor: 'center' })
      .setLngLat([camera.lon, camera.lat])
      .addTo(map);
    this.photoMarkers.set(camera.id, marker);
  }

  /** The still's local URL, asked for once per camera (the shell caches the bytes). */
  private async localPhoto(camera: Az511Camera): Promise<string | null> {
    if (this.photoUrls.has(camera.id)) return this.photoUrls.get(camera.id) ?? null;
    if (!camera.image_url) return null;
    const url = await this.bridge.artworkCacheGet(camera.image_url);
    this.photoUrls.set(camera.id, url);
    return url;
  }

  async toggleEvents(): Promise<void> {
    if (this.eventsOn()) {
      this.removeTrafficLayers(
        EVENT_SOURCE_ID,
        eventLayers().map((layer) => layer.id),
      );
      this.eventsOn.set(false);
      return;
    }
    if (!this.events().length && !(await this.refreshTraffic())) return;
    this.drawEvents();
    this.eventsOn.set(true);
  }

  private drawEvents(): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    this.putTrafficSource(EVENT_SOURCE_ID, eventCollection(this.events()));
    for (const layer of eventLayers()) if (!map.getLayer(layer.id)) map.addLayer(layer);
    this.bindTrafficClick();
  }

  private drawWeather(): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    this.putTrafficSource(
      WEATHER_SOURCE_ID,
      weatherCollection(this.weather(), this.cameras()),
    );
    for (const layer of weatherLayers()) if (!map.getLayer(layer.id)) map.addLayer(layer);
    this.bindTrafficClick();
  }

  private putTrafficSource(
    id: string,
    data: GeoJSON.GeoJSON,
    options: { cluster?: boolean; clusterMaxZoom?: number; clusterRadius?: number } = {},
  ): void {
    const map = this.map;
    if (!map) return;
    const existing = map.getSource(id) as GeoJSONSource | undefined;
    if (existing) existing.setData(data);
    else map.addSource(id, { type: 'geojson', data, ...options });
  }

  private removeTrafficLayers(sourceId: string, layerIds: string[]): void {
    const map = this.map;
    if (!map) return;
    for (const id of layerIds) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(sourceId)) map.removeSource(sourceId);
  }

  /**
   * ONE click handler for both traffic layers.
   *
   * A road-weather station sits on its camera's own site — the API ties them by
   * `SourceId` — so a handler bound per LAYER meant the camera circle won the
   * press and the station's readings could never be opened at all (bench
   * 2026-11-23, both layers on). One `queryRenderedFeatures` over both layers
   * answers the spot: the still and the readings in one popup.
   */
  private trafficClickBound = false;

  private bindTrafficClick(): void {
    const map = this.map;
    if (!map || this.trafficClickBound) return;
    map.on('click', this.onTrafficClick);
    this.trafficClickBound = true;
  }

  private readonly onTrafficClick = (event: MapMouseEvent): void => {
    const map = this.map;
    if (!map) return;
    const layers = [
      EVENT_LAYER_ID,
      CAMERA_LAYER_ID,
      CAMERA_CLUSTER_LAYER_ID,
      CAMERA_CLUSTER_COUNT_LAYER_ID,
      WEATHER_LAYER_ID,
    ].filter((id) => !!map.getLayer(id));
    if (!layers.length) return;
    const hits = map.queryRenderedFeatures(event.point, { layers });
    if (!hits.length) return;
    // A group is a question, not a place: pressing it zooms to where its
    // cameras separate, instead of opening one arbitrary still.
    const clusterHit = hits.find(
      (hit) =>
        hit.layer?.id === CAMERA_CLUSTER_LAYER_ID ||
        hit.layer?.id === CAMERA_CLUSTER_COUNT_LAYER_ID,
    );
    if (clusterHit) {
      const clusterId = Number(clusterHit.properties?.['cluster_id']);
      const source = map.getSource(CAMERA_SOURCE_ID) as GeoJSONSource | undefined;
      if (source && Number.isFinite(clusterId)) {
        void source
          .getClusterExpansionZoom(clusterId)
          .then((zoom) => map.easeTo({ center: event.lngLat, zoom }))
          .catch(() => undefined);
      }
      return;
    }
    const eventHit = hits.find((hit) => hit.layer?.id === EVENT_LAYER_ID);
    if (eventHit) {
      const incident = this.events().find(
        (row) => row.id === Number(eventHit.properties?.['id']),
      );
      if (incident) {
        new maplibregl.Popup({ maxWidth: '360px' })
          .setLngLat(event.lngLat)
          .setHTML(eventPopupHtml(incident))
          .addTo(map);
        return;
      }
    }
    const cameraHit = hits.find((hit) => hit.layer?.id === CAMERA_LAYER_ID);
    const weatherHit = hits.find((hit) => hit.layer?.id === WEATHER_LAYER_ID);
    const camera = cameraHit
      ? this.cameras().find((row) => row.id === Number(cameraHit.properties?.['id']))
      : undefined;
    const station = weatherHit
      ? this.weather().find((row) => row.id === Number(weatherHit.properties?.['id']))
      : undefined;
    if (!camera && !station) return;
    void this.openSitePopup(camera ?? null, station ?? null, event.lngLat);
  };

  /**
   * The still is a LOCAL file from the shell's artwork cache, never a hotlink.
   * The camera and the station are paired by `source_id`, so a press that finds
   * either one can name and complete the other.
   */
  private async openSitePopup(
    camera: Az511Camera | null,
    station: Az511WeatherStation | null,
    at: LngLat,
  ): Promise<void> {
    if (!this.map) return;
    const site =
      camera ?? this.cameras().find((row) => row.source_id === station?.source_id) ?? null;
    const reading =
      station ?? this.weather().find((row) => row.source_id === site?.source_id) ?? null;
    const name = site?.name ?? (reading ? stationName(reading, this.cameras()) : 'AZ 511');
    const local = site?.image_url ? await this.bridge.artworkCacheGet(site.image_url) : null;
    const map = this.map;
    if (!map) return;
    new maplibregl.Popup({ maxWidth: '360px' })
      .setLngLat(at)
      .setHTML(sitePopupHtml({ name, camera: site, station: reading, imageUrl: local }))
      .addTo(map);
  }

  /** What is near the map's own centre — the route check a map cannot answer
   *  at a zoom where 644 cameras group into a dozen counts. */
  async findNearbyCameras(): Promise<void> {
    if (!this.keyConfigured()) {
      this.nearNote.set('Save an AZ 511 key first.');
      return;
    }
    const here = this.coords();
    if (!here) {
      this.nearNote.set(
        'The map is not centred yet — press 📍 Centre on me, or type a latitude and longitude.',
      );
      return;
    }
    if (!this.cameras().length) await this.refreshTraffic();
    if (!this.cameras().length) {
      this.nearNote.set(this.trafficNote() || 'No cameras were loaded.');
      return;
    }
    const miles = Number(this.nearRadius());
    const total = camerasWithin(this.cameras(), here.lat, here.lon, miles);
    const found = nearestCameras(this.cameras(), here.lat, here.lon, { miles });
    this.nearList.set(found);
    const where = formatCoords(here.lat, here.lon);
    this.nearNote.set(
      found.length === 0
        ? `No camera within ${miles} mi of ${where} — try a wider radius.`
        : found.length < total
          ? `The nearest ${found.length} of ${total} cameras within ${miles} mi of ${where} — nearest first.`
          : `${total} camera${total === 1 ? '' : 's'} within ${miles} mi of ${where}.`,
    );
  }

  /** Centre on one of them and open its site: the still, and any readings. */
  openNearby(row: NearbyCamera): void {
    this.centerOnCamera(row.camera);
  }

  /**
   * What you pass on the straight line between the map's centre and a typed
   * point — the same route check, along a trip rather than around one place.
   */
  async findRouteCameras(): Promise<void> {
    const to = parseCoordinates(this.routeToLat(), this.routeToLon());
    if (!to) {
      this.routeNote.set('Those are not coordinates — latitude −90…90, longitude −180…180.');
      return;
    }
    await this.checkRouteTo(to, Number(this.routeWidth()) || 2);
  }

  /**
   * The route check itself, shared by the form and a saved trip. `from` is the
   * last place the page knows you are (typed, or from the browser), which is
   * why a trip stores only its END point.
   */
  private async checkRouteTo(
    to: { lat: number; lon: number },
    width: number,
    options: { from?: RoutePoint; trip?: RouteTrip } = {},
  ): Promise<void> {
    if (!this.keyConfigured()) {
      this.routeNote.set('Save an AZ 511 key first.');
      return;
    }
    // A saved trip brings its OWN start: without it a press from the sofa
    // checks a corridor from wherever the map happens to be, which is a
    // different drive from the one somebody saved.
    const from = options.from ?? this.coords();
    if (!from) {
      this.routeNote.set(
        'The route starts at the map\u2019s centre — type a latitude and longitude and press Go, or press 📍 Centre on me.',
      );
      return;
    }
    const span = distanceMiles(from.lat, from.lon, to.lat, to.lon);
    if (span < 0.1) {
      this.routeNote.set('The two points are the same place — type a different end point.');
      return;
    }
    if (!this.cameras().length) await this.refreshTraffic();
    if (!this.cameras().length) {
      this.routeNote.set(this.trafficNote() || 'No cameras were loaded.');
      return;
    }
    // A road route is a SECOND request and it can fail while the camera feed is
    // fine, so a failure falls back to the straight line with the reason on the
    // note rather than losing the check.
    let points: RoutePoint[] = [from, to];
    let miles = span;
    let fallback = '';
    if (this.followRoads()) {
      this.routeBusy.set(true);
      try {
        const road = await this.bridge.az511Route(from.lat, from.lon, to.lat, to.lon);
        if (road && Array.isArray(road.points) && road.points.length >= 2) {
          points = road.points.map(([lat, lon]) => ({ lat, lon }));
          if (road.miles > 0.1) miles = road.miles;
        } else {
          fallback = 'the shell answered no road route';
        }
      } catch (error) {
        fallback = String(error);
      } finally {
        this.routeBusy.set(false);
      }
    }

    // Ask for the WHOLE corridor, then cap the list: a note quoting the list's
    // own length claimed forty cameras over a corridor that holds 155 (measured
    // on the bench, Phoenix–Tucson at 10 mi, 2026-11-23).
    const matches = pathCameras(this.cameras(), points, {
      miles: width,
      limit: Number.MAX_SAFE_INTEGER,
    });
    const found = matches.slice(0, NEAR_LIMIT);
    this.routeList.set(found);
    this.drawRoute(points);
    const where = formatCoords(to.lat, to.lon);
    const shape = this.followRoads() && !fallback ? 'road route' : 'straight line';
    const corridor = `${width} mi of the ${Math.round(miles)} mi ${shape} to ${where}`;
    const body = !found.length
      ? `No camera within ${corridor} — try a wider corridor.`
      : found.length < matches.length
        ? `The first ${found.length} of ${matches.length} cameras within ${corridor} — in the order you pass them.`
        : `${matches.length} camera${matches.length === 1 ? '' : 's'} within ${corridor} — in the order you pass them.`;
    this.routeNote.set(
      fallback
        ? `No road route (${fallback}), so this is the straight line. ${body}`
        : body,
    );
    if (options.trip) {
      await this.noteTripResult(options.trip, Math.round(miles), matches.length);
    }
  }

  /**
   * The check's own answer, kept on the trip it was run for.
   *
   * The dashboard chip and the trip row quote these rather than deriving a
   * distance from the corridor width: "106 mi · 155 cameras" is what the shell
   * actually answered, and a trip nobody has checked since saving has none.
   */
  private async noteTripResult(
    trip: RouteTrip,
    miles: number,
    cameras: number,
  ): Promise<void> {
    this.trips.set(
      this.trips().map((row) =>
        row.name === trip.name
          ? { ...row, lastMiles: miles, lastCameras: cameras, lastCheckedMs: Date.now() }
          : row,
      ),
    );
    await this.writeTrips();
  }

  /**
   * The line `routeCameras` measured, drawn and framed. A list of cameras
   * "within 2 mi of the route" names a route nobody can see, and at a
   * road-level zoom the far end of a trip is off-screen entirely — so the same
   * press that lists the cameras also shows the ground it measured.
   */
  private drawRoute(points: RoutePoint[]): void {
    const map = this.map;
    if (!map || points.length < 2) return;
    if (!this.ready()) {
      // Hold it: the check already answered, so the list is on screen before
      // the ground it measured — and the line lands the moment the style does.
      this.pendingRoute = points;
      return;
    }
    this.pendingRoute = null;
    this.putTrafficSource(ROUTE_SOURCE_ID, routeCollection(points));
    const layer = routeLayer();
    if (!map.getLayer(ROUTE_LAYER_ID)) map.addLayer(layer);
    let minLat = points[0].lat;
    let maxLat = points[0].lat;
    let minLon = points[0].lon;
    let maxLon = points[0].lon;
    for (const point of points) {
      minLat = Math.min(minLat, point.lat);
      maxLat = Math.max(maxLat, point.lat);
      minLon = Math.min(minLon, point.lon);
      maxLon = Math.max(maxLon, point.lon);
    }
    map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      { padding: 64, duration: 900 },
    );
  }

  /**
   * Keep the end point under a name. The start is not stored: a trip starts
   * where the map is, which is what makes it one press from anywhere.
   */
  async saveRouteTrip(): Promise<void> {
    const to = parseCoordinates(this.routeToLat(), this.routeToLon());
    if (!to) {
      this.routeNote.set(
        'Type the trip\u2019s end point above first — the start is the map\u2019s centre.',
      );
      return;
    }
    const name = this.tripName().trim();
    if (!name) {
      this.routeNote.set('Give the trip a name, so it is one press next time.');
      return;
    }
    if (!this.tripsLoaded()) {
      // Writing now would replace the box's document with the one trip in this
      // form, so the press is refused while the list is still being read.
      this.routeNote.set('Still reading the saved trips from this box — try again in a moment.');
      return;
    }
    const miles = Number(this.routeWidth()) || 2;
    // Where the map is NOW is the trip's start, so the journey can be replayed
    // from anywhere later. A map with no centre yet saves the destination
    // alone, and a press then asks for a centre as it always did.
    const from = this.coords();
    const editing = this.editingTrip();
    const row: RouteTrip = {
      name,
      toLat: to.lat,
      toLon: to.lon,
      miles,
      roads: this.followRoads(),
      ...(from ? { fromLat: from.lat, fromLon: from.lon } : {}),
    };
    // An edited trip REPLACES its row — including a rename — and keeps the last
    // check only while the end it measured is still the same place.
    this.trips.set(
      editing
        ? replaceRouteTrip(this.trips(), editing, row)
        : upsertRouteTrip(this.trips(), row),
    );
    const failed = await this.writeTrips();
    this.editingTrip.set(null);
    this.tripName.set('');
    this.routeNote.set(
      failed
        ? `“${name}” is only in this browser — ${failed}`
        : editing
          ? `Updated “${name}” on this box — press it under Saved trips to check the new route.`
          : `Saved “${name}” on this box — press it under Saved trips to check the same route again.`,
    );
  }

  /**
   * Load a saved trip into the form to change it: rename it, re-point its end or
   * widen the corridor, without retyping coordinates or starting over.
   *
   * The map centres on the trip's saved START, because that is where the drive
   * begins; the END is what the form already holds and what a re-point replaces.
   */
  editTrip(trip: RouteTrip): void {
    this.editingTrip.set(trip.name);
    this.tripName.set(trip.name);
    this.routeToLat.set(trip.toLat.toFixed(4));
    this.routeToLon.set(trip.toLon.toFixed(4));
    this.routeWidth.set(String(trip.miles));
    this.followRoads.set(trip.roads === true);
    const from = this.tripStart(trip);
    if (from) {
      this.coords.set(from);
      this.latText.set(from.lat.toFixed(4));
      this.lonText.set(from.lon.toFixed(4));
      this.flyTo(from.lat, from.lon, 12);
    }
    this.routeNote.set(
      `Editing “${trip.name}” — change the name or the end point, or move the map and press 📍 End at the map's centre.`,
    );
  }

  /** The map's own centre becomes the end point: re-pointing needs no typing. */
  useMapCentreAsEnd(): void {
    const map = this.map;
    if (!map) {
      this.routeNote.set('The map is not ready yet — try again in a moment.');
      return;
    }
    const centre = map.getCenter();
    const lat = Number(centre.lat.toFixed(4));
    const lon = Number(centre.lng.toFixed(4));
    this.routeToLat.set(String(lat));
    this.routeToLon.set(String(lon));
    this.routeNote.set(
      `End point is now ${formatCoords(lat, lon)} — the map's centre. Press Update trip to keep it.`,
    );
  }

  /** Leave the edit without touching the saved row. */
  cancelTripEdit(): void {
    this.editingTrip.set(null);
    this.tripName.set('');
    this.routeNote.set('Editing cancelled — the saved trip is unchanged.');
  }

  /** One press on a saved trip: the same corridor and mode it was saved with. */
  async checkTrip(trip: RouteTrip): Promise<void> {
    this.followRoads.set(trip.roads === true);
    this.routeToLat.set(trip.toLat.toFixed(4));
    this.routeToLon.set(trip.toLon.toFixed(4));
    this.routeWidth.set(String(trip.miles));
    await this.checkRouteTo({ lat: trip.toLat, lon: trip.toLon }, trip.miles, {
      from: this.tripStart(trip),
      trip,
    });
  }

  /**
   * `?trip=<name>` opens the panel and CHECKS that trip.
   *
   * That is what makes the dashboard's per-trip chip one press: a navigation
   * that both opens the traffic panel and measures the drive it named. A name
   * this box no longer holds says so rather than checking whatever the map
   * happens to be centred on.
   */
  private async checkQueriedTrip(): Promise<void> {
    if (this.queriedTripDone) return;
    const wanted = (this.route.snapshot.queryParamMap.get('trip') ?? '').trim();
    if (!wanted) return;
    this.queriedTripDone = true;
    const trip =
      this.trips().find(
        (row) => row.name.trim().toLowerCase() === wanted.toLowerCase(),
      ) ?? null;
    if (!trip) {
      this.routeNote.set(
        `No saved trip is called “${wanted}” on this box — save it again from the form.`,
      );
      return;
    }
    await this.checkTrip(trip);
  }

  /** The start a trip was saved with, or none for one saved before it existed. */
  private tripStart(trip: RouteTrip): RoutePoint | undefined {
    return trip.fromLat !== undefined && trip.fromLon !== undefined
      ? { lat: trip.fromLat, lon: trip.fromLon }
      : undefined;
  }

  /** What a trip's row says about where it starts. */
  tripStartText(trip: RouteTrip): string {
    const from = this.tripStart(trip);
    return from ? `from ${formatCoords(from.lat, from.lon)}` : "from the map's centre";
  }

  async forgetTrip(trip: RouteTrip): Promise<void> {
    this.trips.set(this.trips().filter((row) => row.name !== trip.name));
    if (this.editingTrip() === trip.name) {
      // The row the form was editing is gone: leaving the mode on would let the
      // next save recreate it under the same name.
      this.editingTrip.set(null);
      this.tripName.set('');
    }
    await this.writeTrips();
    this.routeNote.set(`Forgot “${trip.name}” — the route it checked is still on the map.`);
  }

  /**
   * The trip list is kept on the BOX, so the kiosk and a phone share it. The
   * browser copy is a fallback for a shell that cannot answer (and the migration
   * source for the trips a browser saved before the list lived here).
   */
  private async writeTrips(): Promise<string | null> {
    const json = JSON.stringify(this.trips());
    try {
      localStorage.setItem(ROUTE_TRIPS_KEY, json);
    } catch {
      // Still worth trying the box: it may keep what this browser cannot.
    }
    if (!this.bridge.isNative) return null;
    try {
      await this.bridge.az511TripsSet(json);
      return null;
    } catch (error) {
      return String(error);
    }
  }

  /** Adopt this browser's trips once when the box has none yet, then read the box. */
  private async loadTrips(): Promise<void> {
    if (!this.bridge.isNative) {
      this.tripsLoaded.set(true);
      return;
    }
    const stored = await this.bridge.az511TripsGet().catch(() => null);
    if (typeof stored !== 'string') {
      // A shell that cannot answer leaves this browser's list as the truth; a
      // save reports its own failure if the write cannot land either.
      this.tripsLoaded.set(true);
      return;
    }
    const local = this.trips();
    if (!stored.trim() && local.length) {
      this.trips.set(local);
      void this.writeTrips();
      this.tripsLoaded.set(true);
      return;
    }
    this.trips.set(parseRouteTrips(stored));
    this.tripsLoaded.set(true);
  }

  toggleRoads(): void {
    const next = !this.followRoads();
    this.followRoads.set(next);
    try {
      localStorage.setItem(ROADS_KEY, next ? '1' : '0');
    } catch {
      // A preference, not data: the toggle still works for this session.
    }
    this.routeNote.set(
      next
        ? 'The next route check follows roads (OSRM, a public routing service, cached ten minutes).'
        : 'The next route check draws a straight line.',
    );
  }

  openRoute(row: RouteCamera): void {
    this.centerOnCamera(row.camera);
  }

  /** The shell's own answer about the tracker, read when the panel opens. */
  private async loadAdsbStatus(): Promise<void> {
    const status = await this.bridge.adsbStatus();
    if (!status) {
      this.adsbNote.set(
        'This page has no shell answer for the SDR — open the map on the box (or its LAN page) to hear aircraft.',
      );
      return;
    }
    this.adsbStatus.set(status);
    this.adsbNote.set(status.note);
  }

  /**
   * Start or stop the tracker. Starting is the shell's: it claims the dongle,
   * starts a decoder and refuses in words when either is missing. Stopping is
   * local AND shell-side, because the decoder process outlives this page.
   */
  async toggleAircraft(): Promise<void> {
    if (this.aircraftOn()) {
      this.stopAircraft();
      return;
    }
    this.adsbBusy.set(true);
    this.adsbNote.set('Claiming the SDR and starting a decoder…');
    try {
      const status = await this.bridge.adsbStart();
      this.adsbStatus.set(status);
      this.adsbNote.set(status.note);
      if (!status.running) return;
      this.aircraftOn.set(true);
      await this.pollAircraft();
      this.aircraftTimer = setInterval(() => void this.pollAircraft(), 2000);
    } catch (error) {
      // The shell's refusal is the sentence to show: it names which half of
      // "SDR + decoder" is missing, which a generic failure message cannot.
      this.adsbNote.set(error instanceof Error ? error.message : String(error));
      this.aircraftOn.set(false);
    } finally {
      this.adsbBusy.set(false);
    }
  }

  private async pollAircraft(): Promise<void> {
    const report = await this.bridge.adsbAircraft();
    if (!report) return;
    // Where each aircraft was when the last poll landed, so this one can glide
    // into its new position instead of jumping there.
    this.aircraftAnim = {
      from: new Map(this.aircraft().map((craft) => [craft.hex, craft])),
      startMs: performance.now(),
      durationMs: 2000,
    };
    this.aircraft.set(report.aircraft);
    this.adsbNote.set(this.flatSkyNote(report.note));
    this.recordFarthest(report.aircraft);
    const visible = this.visibleAircraft();
    this.drawAircraft(visible);
    this.trackFollowed();
    this.enrichFlights();
  }

  /** The key one aircraft's flight details live under: callsign, else hex. */
  private flightInfoKey(craft: Aircraft): string {
    return normalizeCallsign(craft.flight) || `#${craft.hex}`;
  }

  /** Ask the directory once per aircraft in view, off the poll's path. */
  private enrichFlights(): void {
    for (const craft of this.visibleAircraft()) {
      const callsign = normalizeCallsign(craft.flight);
      // The airframe (and so the model family) is keyed by hex for every
      // aircraft; a scheduled route is asked for only when the callsign is an
      // airline flight.
      if (!craft.hex && !isAirlineCallsign(callsign)) continue;
      const key = this.flightInfoKey(craft);
      if (this.requestedFlights.has(key)) continue;
      if (Object.prototype.hasOwnProperty.call(this.flightInfo(), key)) continue;
      if (this.requestedFlights.size >= 200) return;
      this.requestedFlights.add(key);
      void this.flightInfoService.lookup(craft.hex, callsign || null).then((info) => {
        this.flightInfo.update((map) => ({ ...map, [key]: info }));
        this.refreshAircraftPopup();
        // A directory answer can name an airline or an airframe the table does
        // not carry: repaint so those colours and that model shape land.
        if (info && this.aircraftOn()) this.map?.triggerRepaint();
      });
    }
  }

  private drawAircraft(list: Aircraft[]): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    // The trail goes in FIRST, so its line sits under the dots and their
    // labels: a path drawn over the aircraft would hide the thing it belongs
    // to. The source exists from the first poll (with no lines yet) and is
    // only ever updated, never re-added.
    this.trails = pushTrails(this.trails, list);
    this.putTrafficSource(AIRCRAFT_TRAIL_SOURCE_ID, trailCollection(this.trails));
    for (const layer of trailLayers()) if (!map.getLayer(layer.id)) map.addLayer(layer);
    this.putTrafficSource(AIRCRAFT_SOURCE_ID, aircraftCollection(list, this.coords()));
    for (const layer of aircraftLayers()) {
      if (!map.getLayer(layer.id)) map.addLayer(layer);
    }
    const modeled = this.ensureAircraftLayer();
    this.setAircraftDotsVisible(!modeled);
    this.setAircraftTrailsVisible(!modeled);
    // A symbol layer sits on the ground, not at the model's altitude. When the
    // 3D models are on the map, their labels follow the model in the overlay
    // above the canvas; the flat label stays the fallback for the dots.
    this.setAircraftLabelsVisible(!modeled);
    this.animateAircraft();
    this.bindAircraftClick();
  }

  /**
   * Whether this page draws its aircraft as 3D models.
   *
   * A CPU rasteriser paints eleven shaded, depth-tested planes for about a
   * second a frame (bench 2026-12-01, SwiftShader), which is the whole page;
   * the dots and labels cost a fraction of that on the same renderer. So the
   * models are for boxes with a GPU, and the flat sky is the honest answer
   * everywhere else — asked ONCE, of a throwaway context, and kept.
   */
  private softwareSky: boolean | null = null;

  private modelsWorthDrawing(): boolean {
    if (this.softwareSky === null) {
      let name: string | null = null;
      try {
        const probe = document.createElement('canvas').getContext('webgl');
        name = rendererName(probe);
        probe?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // A page that cannot even make a context gives MapLibre the same
        // trouble, and the models' absence is the least of it.
        name = null;
      }
      this.softwareSky = isSoftwareRenderer(name);
    }
    return !this.softwareSky;
  }

  /** The tracker's note, plus why a box with no GPU shows no models. */
  private flatSkyNote(note: string): string {
    if (this.modelsWorthDrawing()) return note;
    const why = 'This box draws with its CPU, so the aircraft are flat dots rather than 3D models.';
    return note ? `${note} ${why}` : why;
  }

  /** True when the 3D model layer is on the map (now or already). */
  private ensureAircraftLayer(): boolean {
    const map = this.map;
    if (!map || !this.ready()) return false;
    if (map.getLayer(AIRCRAFT_MODEL_LAYER_ID)) return true;
    if (!this.modelsWorthDrawing()) return false;
    try {
      // Under the labels and above the ground: a model is in front of the
      // ground it is over, and its callsign stays readable on top of it.
      const before = map.getLayer(AIRCRAFT_LABEL_LAYER_ID)
        ? AIRCRAFT_LABEL_LAYER_ID
        : undefined;
      map.addLayer(this.aircraftLayer, before);
      return true;
    } catch (error) {
      this.adsbNote.set(`3D aircraft unavailable: ${(error as Error).message}`);
      return false;
    }
  }

  /**
   * The dot is the flat fallback: on a box that draws models it is invisible,
   * and stays only as the press target a custom layer cannot provide.
   */
  private setAircraftDotsVisible(visible: boolean): void {
    const map = this.map;
    if (!map || !map.getLayer(AIRCRAFT_LAYER_ID)) return;
    try {
      map.setPaintProperty(AIRCRAFT_LAYER_ID, 'circle-opacity', visible ? 1 : 0);
      map.setPaintProperty(AIRCRAFT_LAYER_ID, 'circle-stroke-opacity', visible ? 1 : 0);
    } catch {
      // The next poll sets the paint again.
    }
  }

  /** Show the flat symbol labels, or hide them while the model labels follow the planes. */
  private setAircraftLabelsVisible(visible: boolean): void {
    const map = this.map;
    if (!map || !map.getLayer(AIRCRAFT_LABEL_LAYER_ID)) return;
    try {
      map.setPaintProperty(AIRCRAFT_LABEL_LAYER_ID, 'text-opacity', visible ? 1 : 0);
    } catch {
      // The next poll sets the paint again.
    }
    if (visible) this.clearAircraftLabels();
  }

  /** One HTML label host above the map canvas, holding one node per aircraft. */
  private aircraftLabelHost: HTMLDivElement | null = null;
  private readonly aircraftLabels = new Map<string, HTMLDivElement>();

  private ensureAircraftLabelHost(): HTMLDivElement | null {
    if (this.aircraftLabelHost) return this.aircraftLabelHost;
    const container = this.map?.getContainer();
    if (!container) return null;
    const host = document.createElement('div');
    host.style.cssText =
      'position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:1;';
    container.appendChild(host);
    this.aircraftLabelHost = host;
    return host;
  }

  private clearAircraftLabels(): void {
    for (const element of this.aircraftLabels.values()) element.remove();
    this.aircraftLabels.clear();
    this.aircraftLabelHost?.remove();
    this.aircraftLabelHost = null;
  }

  /** Place each aircraft's label directly under its model's projected screen point. */
  private positionAircraftLabels(
    planes: Aircraft[],
    points: Map<string, { x: number; y: number } | null>,
  ): void {
    const host = this.ensureAircraftLabelHost();
    if (!host) return;
    const keep = new Set<string>();
    for (const plane of planes) {
      keep.add(plane.hex);
      const point = points.get(plane.hex);
      let element = this.aircraftLabels.get(plane.hex);
      if (!point) {
        element?.remove();
        this.aircraftLabels.delete(plane.hex);
        continue;
      }
      if (!element) {
        element = document.createElement('div');
        element.style.cssText =
          'position:absolute;transform:translate(-50%,0);text-align:center;' +
          'white-space:nowrap;pointer-events:none;font:11px/1.2 system-ui,sans-serif;' +
          'color:#e2e8f0;text-shadow:0 0 2px #0f172a,0 0 4px #0f172a,0 0 2px #0f172a;';
        host.appendChild(element);
        this.aircraftLabels.set(plane.hex, element);
      }
      const title = aircraftLabel(plane);
      const detail = aircraftDetail(plane, this.coords());
      const signature = `${title}\n${detail}`;
      if (element.dataset['signature'] !== signature) {
        element.dataset['signature'] = signature;
        element.textContent = '';
        const first = document.createElement('div');
        first.textContent = title;
        element.appendChild(first);
        if (detail) {
          const second = document.createElement('div');
          second.textContent = detail;
          second.style.cssText = 'font-size:0.85em;opacity:0.9;';
          element.appendChild(second);
        }
      }
      element.style.left = `${point.x}px`;
      // Directly below the model: the model is roughly centred on its point.
      element.style.top = `${point.y + 16}px`;
    }
    for (const [hex, element] of this.aircraftLabels) {
      if (keep.has(hex)) continue;
      element.remove();
      this.aircraftLabels.delete(hex);
    }
  }

  /**
   * The flat trail is the fallback for a box with no GPU. When the 3D models
   * are drawn the trail is a 3D ribbon in the custom layer instead, so the
   * ground line is hidden rather than drawn twice.
   */
  private setAircraftTrailsVisible(visible: boolean): void {
    const map = this.map;
    if (!map || !map.getLayer(AIRCRAFT_TRAIL_LAYER_ID)) return;
    try {
      map.setPaintProperty(AIRCRAFT_TRAIL_LAYER_ID, 'line-opacity', visible ? 0.55 : 0);
    } catch {
      // The next poll sets the paint again.
    }
  }

  /**
   * Repaint while a poll's two seconds of motion last, then stop. A map that
   * repaints for ever for a sky nobody is moving is the one thing a kiosk
   * cannot afford; a poll that lands starts the clock again.
   *
   * The rate is `AIRCRAFT_REPAINT_MS`, not every animation frame, because a
   * repaint is the WHOLE scene: a 60 Hz chain held this page at **1 fps** on
   * the bench (2026-12-01, software WebGL) while the decoder only reports at
   * 2 s. A hidden tab paints nothing at all, and the timer stops with the
   * window's own clock, so a kiosk left on another route costs zero.
   */
  private animateAircraft(): void {
    // A CPU rasteriser paints the WHOLE scene for every repaint (measured at
    // ~35-70 ms on the bench), so a 14 Hz chain is the page's whole budget for
    // motion no model is drawing. The flat sky moves once per poll instead —
    // a dot that steps every two seconds is all the decoder said anyway.
    if (!this.modelsWorthDrawing()) {
      this.stopAircraftAnimation();
      if (!document.hidden) this.map?.triggerRepaint();
      return;
    }
    if (this.aircraftFrame !== null) return;
    // Each poll measures the scene again: a costly repaint while terrain is
    // still loading must not condemn the sky for the rest of the session.
    this.aircraftSlow = false;
    this.aircraftRepaintAt = 0;
    const step = (): void => {
      this.aircraftFrame = null;
      const map = this.map;
      if (!map || !this.aircraftOn() || this.aircraftSlow) return;
      const until = this.aircraftAnim.startMs + this.aircraftAnim.durationMs + 120;
      if (performance.now() >= until) return;
      if (!document.hidden && this.aircraftRepaintAt === 0) {
        const started = performance.now();
        this.aircraftRepaintAt = started;
        // The scene's own frame is the cost of one repaint, and the only clock
        // that means anything here: a request whose render takes longer than
        // the budget is the whole page's frame, so this poll stops animating
        // and keeps the single repaint per poll the models still land in.
        map.once('render', () => {
          this.aircraftRepaintAt = 0;
          if (performance.now() - started > AIRCRAFT_REPAINT_BUDGET_MS) this.aircraftSlow = true;
        });
        map.triggerRepaint();
      }
      if (this.aircraftSlow) return;
      this.aircraftFrame = setTimeout(step, AIRCRAFT_REPAINT_MS);
    };
    this.aircraftFrame = setTimeout(step, AIRCRAFT_REPAINT_MS);
  }

  private stopAircraftAnimation(): void {
    if (this.aircraftFrame !== null) {
      clearTimeout(this.aircraftFrame);
      this.aircraftFrame = null;
    }
    this.aircraftRepaintAt = 0;
    this.aircraftSlow = false;
  }

  /** The rows to draw, each between its previous and current position. */
  private animatedAircraft(): Aircraft[] {
    const target = this.visibleAircraft();
    const anim = this.aircraftAnim;
    if (!anim.from.size || anim.durationMs <= 0) return target;
    const t = Math.min(
      1,
      Math.max(0, (performance.now() - anim.startMs) / anim.durationMs),
    );
    return stepAircraft([...anim.from.values()], target, t);
  }

  /**
   * The custom layer itself. A Lambert-shaded low-poly aeroplane in ONE draw
   * call per aircraft: on a box with no desktop GPU that is the difference
   * between a sky that moves and a row of markers that stutters.
   */
  private readonly aircraftLayer: CustomLayerInterface = {
    id: AIRCRAFT_MODEL_LAYER_ID,
    type: 'custom',
    renderingMode: '3d',
    onAdd: (_map, gl) => this.buildAircraftProgram(gl),
    render: (gl, args) => this.renderAircraftLayer(gl, args),
    onRemove: () => this.disposeAircraftLayer(),
  };

  /** Upload one mesh into a fresh set of buffers. */
  private uploadAircraftMesh(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    mesh: AircraftMesh,
  ): {
    positions: WebGLBuffer | null;
    normals: WebGLBuffer | null;
    indices: WebGLBuffer | null;
    count: number;
  } {
    const positions = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positions);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    const normals = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normals);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    return { positions, normals, indices, count: mesh.indices.length };
  }

  private buildAircraftProgram(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
  ): void {
    this.aircraftGl = gl;
    const program = gl.createProgram();
    if (!program) return;
    const compile = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        // The dots still show the sky, so an uncompilable shader is a sentence
        // rather than a blank map.
        this.adsbNote.set(
          `3D aircraft unavailable: ${gl.getShaderInfoLog(shader) ?? 'shader error'}`,
        );
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, AIRCRAFT_VERTEX_SHADER);
    const fragment = compile(gl.FRAGMENT_SHADER, AIRCRAFT_FRAGMENT_SHADER);
    if (!vertex || !fragment) return;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.adsbNote.set('3D aircraft unavailable: the shader program did not link.');
      gl.deleteProgram(program);
      return;
    }
    this.aircraftProgram = program;
    this.aircraftModels.clear();
    for (const kind of AIRCRAFT_KINDS) {
      const model = aircraftModel(kind);
      const plane = this.uploadAircraftMesh(gl, model.mesh);
      this.aircraftModels.set(kind, {
        ...plane,
        ranges: model.mesh.ranges ?? [],
        roles: model.roles,
      });
    }
    this.trailBuffers.positions = gl.createBuffer();
    this.trailBuffers.normals = gl.createBuffer();
    this.trailBuffers.indices = gl.createBuffer();
    this.aircraftAttributes = {
      position: gl.getAttribLocation(program, 'aPos'),
      normal: gl.getAttribLocation(program, 'aNormal'),
    };
    this.aircraftUniforms.matrix = gl.getUniformLocation(program, 'uMatrix');
    this.aircraftUniforms.model = gl.getUniformLocation(program, 'uModel');
    this.aircraftUniforms.color = gl.getUniformLocation(program, 'uColor');
    this.aircraftUniforms.light = gl.getUniformLocation(program, 'uLight');
    this.aircraftUniforms.ambient = gl.getUniformLocation(program, 'uAmbient');
    this.aircraftUniforms.alpha = gl.getUniformLocation(program, 'uAlpha');
  }

  /** Point the two aircraft attributes and the index buffer at one mesh. */
  private bindAircraftMesh(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    buffers: {
      positions: WebGLBuffer | null;
      normals: WebGLBuffer | null;
      indices: WebGLBuffer | null;
    },
  ): void {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.positions);
    gl.enableVertexAttribArray(this.aircraftAttributes.position);
    gl.vertexAttribPointer(this.aircraftAttributes.position, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normals);
    gl.enableVertexAttribArray(this.aircraftAttributes.normal);
    gl.vertexAttribPointer(this.aircraftAttributes.normal, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.indices);
  }

  private renderAircraftLayer(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    args: CustomRenderMethodInput,
  ): void {
    const program = this.aircraftProgram;
    if (!program) return;
    const planes = this.animatedAircraft();
    if (!planes.length) {
      this.clearAircraftLabels();
      return;
    }
    const span = aircraftSpanMetres(this.map?.getZoom() ?? 10);
    gl.useProgram(program);
    // MapLibre 6 hands a custom layer its projection in
    // `defaultProjectionData.mainMatrix`: mercator [0..1] x/y and conformal z,
    // as 64-bit floats. Two traps here: `modelViewProjectionMatrix` is in world
    // pixels and metres (wrong space for these models), and WebGL refuses a
    // Float64Array, which used to leave the layer drawing nothing and only the
    // flat dots visible. Copy the main matrix into a Float32Array.
    const main = new Float32Array(
      args.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>,
    );
    gl.uniformMatrix4fv(this.aircraftUniforms.matrix, false, main);
    // The hour's own light: the sun's direction while it is up, the moon-and-sky
    // glow after dark. It reaches the shader as mercator axes (x east, y south,
    // z up), the same space the model's normals are turned in.
    const scene = this.timeScene().scene;
    const setLight = (): void => {
      gl.uniform3f(
        this.aircraftUniforms.light,
        scene.lightVector[0],
        scene.lightVector[1],
        scene.lightVector[2],
      );
    };
    setLight();
    gl.uniform1f(this.aircraftUniforms.ambient, scene.ambient);
    gl.uniform1f(this.aircraftUniforms.alpha, 1);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);

    // 3D trails first: a thin ribbon at each past point's altitude, so the
    // trail floats where the aircraft flew instead of lying on the ground.
    if (
      this.trailBuffers.positions &&
      this.trailBuffers.normals &&
      this.trailBuffers.indices
    ) {
      this.bindAircraftMesh(gl, this.trailBuffers);
      gl.uniformMatrix4fv(this.aircraftUniforms.model, false, mat4Identity());
      const trailWidth = Math.max(span * 0.045, 0.5);
      for (const plane of planes) {
        const trail = this.trails[plane.hex];
        if (!trail || trail.length < 2) continue;
        const ribbon = trailRibbonMesh(trail, trailWidth);
        if (!ribbon.indices.length) continue;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.trailBuffers.positions);
        gl.bufferData(gl.ARRAY_BUFFER, ribbon.positions, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.trailBuffers.normals);
        gl.bufferData(gl.ARRAY_BUFFER, ribbon.normals, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.trailBuffers.indices);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ribbon.indices, gl.DYNAMIC_DRAW);
        const [red, green, blue] = aircraftColor(plane);
        gl.uniform3f(this.aircraftUniforms.color, red, green, blue);
        gl.drawElements(gl.TRIANGLES, ribbon.indices.length, gl.UNSIGNED_SHORT, 0);
      }
    }

    // One row per aircraft: where its model goes, and the ground under it.
    const canvas = gl.canvas as HTMLCanvasElement;
    const screenWidth = canvas.clientWidth || gl.drawingBufferWidth;
    const screenHeight = canvas.clientHeight || gl.drawingBufferHeight;
    const labelPoints = new Map<string, { x: number; y: number } | null>();
    const rows = planes.map((plane) => {
      const altitude = altitudeMetres(plane);
      // A ground aircraft, or one the decoder gave no altitude, sits on the
      // terrain under it rather than at z = 0 (which is below the ground in
      // most of the world) — and it is drawn, not dropped.
      const terrain = this.map?.queryTerrainElevation([plane.lon, plane.lat]) ?? 0;
      const ground = Math.max(0, Number.isFinite(terrain) ? terrain : 0);
      const metres = Math.max(ground, altitude ?? 0);
      const info = this.flightInfo()[this.flightInfoKey(plane)];
      const kind = aircraftKind(
        info?.aircraft?.manufacturer ?? null,
        info?.aircraft?.type ?? null,
      );
      const model =
        this.aircraftModels.get(kind) ?? this.aircraftModels.get('narrowbody') ?? null;
      return { plane, altitude, ground, metres, info, kind, model };
    });

    // The shadows first: each airborne aircraft's own model, projected down
    // the sun's ray onto the ground under it. Drawn before the models, so a
    // plane stands over its own shade, and translucent so the ground reads
    // through it.
    if (scene.shadows) {
      const blendWas = gl.isEnabled(gl.BLEND);
      const depthMaskWas = Boolean(gl.getParameter(gl.DEPTH_WRITEMASK));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.uniform1f(this.aircraftUniforms.ambient, 1);
      gl.uniform1f(this.aircraftUniforms.alpha, AIRCRAFT_SHADOW_ALPHA);
      gl.uniform3f(
        this.aircraftUniforms.color,
        AIRCRAFT_SHADOW_RGB[0],
        AIRCRAFT_SHADOW_RGB[1],
        AIRCRAFT_SHADOW_RGB[2],
      );
      for (const row of rows) {
        if (!row.model || row.metres - row.ground < 5) continue;
        const shadow = aircraftShadowMatrix({
          lat: row.plane.lat,
          lon: row.plane.lon,
          groundMetres: row.ground,
          altitudeMetres: row.metres,
          headingDeg: row.plane.track ?? 0,
          spanMetres: span * aircraftKindScale(row.kind),
          sunAzimuthDeg: scene.sun.azimuthDeg,
          sunElevationDeg: scene.sun.elevationDeg,
        });
        if (!shadow) continue;
        this.bindAircraftMesh(gl, row.model);
        gl.uniformMatrix4fv(this.aircraftUniforms.model, false, shadow);
        gl.drawElements(gl.TRIANGLES, row.model.count, gl.UNSIGNED_SHORT, 0);
      }
      gl.depthMask(depthMaskWas);
      if (!blendWas) gl.disable(gl.BLEND);
      gl.uniform1f(this.aircraftUniforms.ambient, scene.ambient);
      gl.uniform1f(this.aircraftUniforms.alpha, 1);
    }

    // The aeroplanes themselves: a detailed model for the family the directory
    // names, with the airline's own livery colours.
    for (const row of rows) {
      const { plane, altitude, metres, info, kind, model } = row;
      if (!model) continue;
      this.bindAircraftMesh(gl, model);
      const modelMatrix = aircraftModelMatrix({
        lat: plane.lat,
        lon: plane.lon,
        altitudeMetres: metres,
        headingDeg: plane.track ?? 0,
        spanMetres: span * aircraftKindScale(kind),
      });
      gl.uniformMatrix4fv(this.aircraftUniforms.model, false, modelMatrix);
      // The model's origin in clip space, from the same two matrices the shader
      // uses, so the HTML label can sit directly under the drawn model.
      const tx = modelMatrix[12];
      const ty = modelMatrix[13];
      const tz = modelMatrix[14];
      const tw = modelMatrix[15];
      const clipX = main[0] * tx + main[4] * ty + main[8] * tz + main[12] * tw;
      const clipY = main[1] * tx + main[5] * ty + main[9] * tz + main[13] * tw;
      const clipW = main[3] * tx + main[7] * ty + main[11] * tz + main[15] * tw;
      if (clipW > 0.000001) {
        const ndcX = clipX / clipW;
        const ndcY = clipY / clipW;
        labelPoints.set(plane.hex, {
          x: (ndcX * 0.5 + 0.5) * screenWidth,
          y: (1 - (ndcY * 0.5 + 0.5)) * screenHeight,
        });
      } else {
        labelPoints.set(plane.hex, null);
      }
      // An airline's livery, when the callsign names one we know: the fuselage
      // and engines in its main colour, the vertical fin in its second colour,
      // wings grey and glass dark. Without a livery the model keeps the
      // altitude colour it always had, in one draw.
      const livery =
        airlineLivery(plane.flight, info?.airline?.iata ?? null) ??
        defaultLivery(info?.airline?.icao ?? plane.flight ?? plane.hex);
      if (model.ranges.length === model.roles.length) {
        model.ranges.forEach((range, part) => {
          const [red, green, blue] = liveryRoleTint(model.roles[part], livery);
          gl.uniform3f(this.aircraftUniforms.color, red, green, blue);
          gl.drawElements(gl.TRIANGLES, range.count, gl.UNSIGNED_SHORT, range.start * 2);
        });
      } else {
        const [red, green, blue] = aircraftColor({
          altitudeFt: plane.altitudeFt,
          ground: plane.ground || altitude === null,
        });
        gl.uniform3f(this.aircraftUniforms.color, red, green, blue);
        gl.drawElements(gl.TRIANGLES, model.count, gl.UNSIGNED_SHORT, 0);
      }
    }
    this.positionAircraftLabels(planes, labelPoints);
  }

  private disposeAircraftLayer(): void {
    this.stopAircraftAnimation();
    this.clearAircraftLabels();
    const gl = this.aircraftGl;
    if (gl) {
      const sets: {
        positions: WebGLBuffer | null;
        normals: WebGLBuffer | null;
        indices: WebGLBuffer | null;
      }[] = [...this.aircraftModels.values(), this.trailBuffers];
      for (const set of sets) {
        if (set.positions) gl.deleteBuffer(set.positions);
        if (set.normals) gl.deleteBuffer(set.normals);
        if (set.indices) gl.deleteBuffer(set.indices);
        set.positions = null;
        set.normals = null;
        set.indices = null;
      }
      if (this.aircraftProgram) gl.deleteProgram(this.aircraftProgram);
    }
    this.aircraftProgram = null;
    this.aircraftGl = null;
    this.aircraftModels.clear();
  }

  /** Kill the poll, clear the layers and let the dongle go. Idempotent. */
  private stopAircraft(): void {
    if (this.aircraftTimer !== null) {
      clearInterval(this.aircraftTimer);
      this.aircraftTimer = null;
    }
    const wasOn = this.aircraftOn();
    this.aircraftOn.set(false);
    this.aircraft.set([]);
    this.trails = {};
    this.followHex.set(null);
    this.selectedHex.set(null);
    this.flightInfo.set({});
    this.requestedFlights.clear();
    this.aircraftPopup?.remove();
    this.aircraftPopup = null;
    this.aircraftPopupHex = null;
    this.removeTrafficLayers(
      AIRCRAFT_TRAIL_SOURCE_ID,
      trailLayers().map((layer) => layer.id),
    );
    this.removeTrafficLayers(
      AIRCRAFT_SOURCE_ID,
      aircraftLayers().map((layer) => layer.id),
    );
    this.stopAircraftAnimation();
    this.clearAircraftLabels();
    this.aircraftAnim = { from: new Map(), startMs: 0, durationMs: 0 };
    if (this.map?.getLayer(AIRCRAFT_MODEL_LAYER_ID)) {
      this.map.removeLayer(AIRCRAFT_MODEL_LAYER_ID);
    }
    if (!wasOn) return;
    // A remote LAN browser gets that refusal and only closes its own view; the
    // box's page (or its kiosk on loopback) still stops the shared decoder.
    void this.bridge.adsbStop().then((stopped) => {
      this.adsbNote.set(
        stopped
          ? 'Tracker stopped — the SDR is free for the tuner again.'
          : 'Stopped showing aircraft on this page. The box keeps tracking.',
      );
    });
  }

  /** Press an aircraft: who it is, and the facts the dot cannot show. */
  private aircraftClickBound = false;

  private bindAircraftClick(): void {
    const map = this.map;
    if (!map || this.aircraftClickBound) return;
    map.on('click', this.onAircraftClick);
    this.aircraftClickBound = true;
  }

  private readonly onAircraftClick = (event: MapMouseEvent): void => {
    const map = this.map;
    if (!map || !map.getLayer(AIRCRAFT_LAYER_ID)) return;
    const hits = map.queryRenderedFeatures(event.point, { layers: [AIRCRAFT_LAYER_ID] });
    const hex = hits[0]?.properties?.['hex'];
    if (typeof hex !== 'string') return;
    const craft = this.aircraft().find((row) => row.hex === hex);
    const map2 = this.map;
    if (!craft || !map2) return;
    this.selectedHex.set(hex);
    this.aircraftPopup?.remove();
    const info = this.flightInfo()[this.flightInfoKey(craft)] ?? null;
    const popup = new maplibregl.Popup({ maxWidth: '300px' })
      .setLngLat(event.lngLat)
      .setHTML(aircraftPopupHtml(craft, info, this.coords()))
      .addTo(map2);
    this.aircraftPopup = popup;
    this.aircraftPopupHex = hex;
    popup.on('close', () => {
      if (this.aircraftPopup === popup) {
        this.aircraftPopup = null;
        this.aircraftPopupHex = null;
      }
    });
  };

  /** Redraw the open popup when the selected flight's lookup lands. */
  private refreshAircraftPopup(): void {
    const hex = this.aircraftPopupHex;
    const popup = this.aircraftPopup;
    if (!hex || !popup) return;
    const craft = this.aircraft().find((row) => row.hex === hex);
    if (!craft) return;
    popup.setHTML(
      aircraftPopupHtml(craft, this.flightInfo()[this.flightInfoKey(craft)] ?? null, this.coords()),
    );
  }

  /** A broken external logo or photo hides itself instead of a broken icon. */
  onLogoError(event: Event): void {
    const image = event.target as HTMLImageElement | null;
    if (image) image.hidden = true;
  }

  /** Frame the highest aircraft: the one a person is most likely to spot. */
  centreOnAircraft(): void {
    const list = this.visibleAircraft();
    if (!list.length) {
      this.adsbNote.set(
        this.aircraft().length
          ? 'The filter is hiding every aircraft in range — widen it to see one.'
          : 'No aircraft are being heard right now, so there is nothing to centre on.',
      );
      return;
    }
    const target = list.reduce((best, craft) =>
      (craft.altitudeFt ?? -1) > (best.altitudeFt ?? -1) ? craft : best,
    );
    this.flyTo(target.lat, target.lon, 9);
    this.adsbNote.set(
      `Centred on ${aircraftLabel(target)}${target.altitudeFt !== null ? ` at ${target.altitudeFt} ft` : ''}.`,
    );
  }

  /**
   * Follow one aircraft: every poll re-centres the map on it, which is the
   * only way to watch a flight rather than a snapshot. An empty value is the
   * picker's "Not following" row, so it stops rather than clearing silently.
   */
  setFollow(hex: string): void {
    const wanted = (hex || '').trim().toLowerCase();
    if (!wanted) {
      this.stopFollowing();
      return;
    }
    const craft = this.aircraft().find((row) => row.hex === wanted);
    if (!craft) {
      this.followHex.set(null);
      this.adsbNote.set('That aircraft is not in range any more — pick one from the list.');
      return;
    }
    this.followHex.set(wanted);
    this.selectedHex.set(wanted);
    this.centreOnCraft(craft);
    this.adsbNote.set(
      `Following ${aircraftLabel(craft)} — the map keeps it centred until you stop.`,
    );
  }

  stopFollowing(): void {
    if (this.followHex() === null) return;
    this.followHex.set(null);
    this.adsbNote.set('Stopped following — the map stays where it is and you can pan freely.');
  }

  private centreOnCraft(craft: Aircraft): void {
    // `easeTo`, not `flyTo`: a poll arrives every two seconds, and a flight
    // animation per poll never finishes.
    this.map?.easeTo({ center: [craft.lon, craft.lat], duration: 700 });
  }

  /**
   * Keep a followed aircraft centred as the polls land. A target that left the
   * decoder's range (or was filtered out) ENDS the follow: a map stuck on an
   * empty patch of sky reads as a broken tracker.
   */
  private trackFollowed(): void {
    const hex = this.followHex();
    if (!hex) return;
    const craft = followedAircraft(this.visibleAircraft(), hex);
    if (!craft) {
      this.followHex.set(null);
      this.adsbNote.set(
        'The aircraft you were following is no longer on the map — it left the range, or the filter hid it.' +
          ' Following stopped.',
      );
      return;
    }
    this.centreOnCraft(craft);
  }

  // --- Compass ring and elevation ladder ------------------------------------

  private hudFrame: number | null = null;

  private bindHud(map: MapLibreMap): void {
    map.on('move', () => this.scheduleHud());
    map.on('resize', () => this.scheduleHud());
    map.on('moveend', () => this.scheduleWindRefresh());
  }

  private scheduleHud(): void {
    if (this.hudFrame !== null) return;
    this.hudFrame = requestAnimationFrame(() => {
      this.hudFrame = null;
      this.updateHud();
    });
  }

  /** Recompute the ring and ladder for the view's current size, bearing and pitch. */
  private updateHud(): void {
    const map = this.map;
    if (!map) return;
    const container = map.getContainer();
    const width = container.clientWidth;
    const height = container.clientHeight;
    if (!width || !height) return;
    this.hudSize.set({ w: width, h: height });
    if (!this.hudOn()) {
      this.compassMarks.set([]);
      this.elevation.set(null);
      this.sunMark.set(null);
      return;
    }
    this.elevation.set(elevationScale(map.getPitch()));
    const centre = map.getCenter();
    const bounds = map.getBounds();
    const metresBetween = (lat1: number, lon1: number, lat2: number, lon2: number): number =>
      distanceMiles(lat1, lon1, lat2, lon2) * 1609.344;
    const edges = [
      metresBetween(centre.lat, centre.lng, centre.lat, bounds.getEast()),
      metresBetween(centre.lat, centre.lng, centre.lat, bounds.getWest()),
      metresBetween(centre.lat, centre.lng, bounds.getNorth(), centre.lng),
      metresBetween(centre.lat, centre.lng, bounds.getSouth(), centre.lng),
    ].filter((metres) => Number.isFinite(metres) && metres > 0);
    const radius = (edges.length ? Math.min(...edges) : 1000) * 0.45;
    this.compassMarks.set(
      compassMarks(
        (lat, lon) => map.project([lon, lat]),
        { lat: centre.lat, lon: centre.lng },
        radius,
        width,
        height,
      ),
    );
    // The sun's own bearing on the same ring: where it is in the sky the view
    // is looking at, not on a separate dial. Below the horizon there is none.
    const sun = this.timeScene().sun;
    this.sunMark.set(
      sun.elevationDeg >= 0
        ? rimPoint(
            (lat, lon) => map.project([lon, lat]),
            { lat: centre.lat, lon: centre.lng },
            radius,
            width,
            height,
            sun.azimuthDeg,
          )
        : null,
    );
  }

  toggleHud(): void {
    this.hudOn.update((on) => !on);
    this.updateHud();
    this.status.set(
      this.hudOn()
        ? 'Compass ring and elevation ladder on — bearings around the view follow its direction and tilt.'
        : 'Compass overlay off.',
    );
  }

  // --- Weather and freeway overlays -----------------------------------------

  /** First basemap label layer: weather and freeway layers go just under it. */
  private labelInsertBefore(map: MapLibreMap): string | undefined {
    return map.getStyle().layers?.find((layer) => layer.type === 'symbol')?.id;
  }

  private removeWeatherLayer(sourceId: string, layerId: string): void {
    const map = this.map;
    if (!map) return;
    if (map.getLayer(layerId)) map.removeLayer(layerId);
    if (map.getSource(sourceId)) map.removeSource(sourceId);
  }

  toggleClouds(): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    if (this.cloudsOn()) {
      this.removeWeatherLayer(CLOUD_SOURCE_ID, CLOUD_LAYER_ID);
      this.cloudsOn.set(false);
      this.weatherNote.set('Clouds off.');
      return;
    }
    try {
      if (!map.getSource(CLOUD_SOURCE_ID)) map.addSource(CLOUD_SOURCE_ID, cloudSource());
      if (!map.getLayer(CLOUD_LAYER_ID)) map.addLayer(cloudLayer(), this.labelInsertBefore(map));
      this.cloudsOn.set(true);
      this.weatherNote.set(
        'Clouds on — GOES-East clean infrared (NASA GIBS), latest pass. Cold cloud tops show bright; clear ground is transparent.',
      );
    } catch (error) {
      this.removeWeatherLayer(CLOUD_SOURCE_ID, CLOUD_LAYER_ID);
      this.cloudsOn.set(false);
      this.weatherNote.set(`Clouds did not load: ${(error as Error).message}`);
    }
  }

  async toggleRain(): Promise<void> {
    const map = this.map;
    if (!map || !this.ready() || this.weatherBusy()) return;
    if (this.rainOn()) {
      this.removeWeatherLayer(RAIN_SOURCE_ID, RAIN_LAYER_ID);
      this.rainOn.set(false);
      this.weatherNote.set('Rain radar off.');
      return;
    }
    this.weatherBusy.set(true);
    try {
      const response = await fetch(RAINVIEWER_MAPS_URL, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const frame = latestRainFrame(await response.json());
      if (!frame) throw new Error('the index carried no radar frame');
      if (!map.getSource(RAIN_SOURCE_ID)) map.addSource(RAIN_SOURCE_ID, rainSource(frame.tileUrl));
      if (!map.getLayer(RAIN_LAYER_ID)) map.addLayer(rainLayer(), this.labelInsertBefore(map));
      this.rainOn.set(true);
      const ageMin = frame.timeMs ? Math.max(0, Math.round((Date.now() - frame.timeMs) / 60000)) : 0;
      this.weatherNote.set(
        `Rain radar on — RainViewer frame from ${ageMin} min ago (precipitation echoes, not clouds).`,
      );
    } catch (error) {
      this.removeWeatherLayer(RAIN_SOURCE_ID, RAIN_LAYER_ID);
      this.rainOn.set(false);
      this.weatherNote.set(`Rain radar did not load: ${(error as Error).message}`);
    } finally {
      this.weatherBusy.set(false);
    }
  }

  async toggleWind(): Promise<void> {
    if (this.windOn()) {
      this.windOn.set(false);
      if (this.windTimer !== null) {
        clearTimeout(this.windTimer);
        this.windTimer = null;
      }
      this.clearWind();
      this.weatherNote.set('Wind markers off.');
      return;
    }
    const map = this.map;
    if (!map || !this.ready()) return;
    this.windOn.set(true);
    await this.refreshWind();
  }

  private scheduleWindRefresh(): void {
    if (!this.windOn()) return;
    if (this.windTimer !== null) clearTimeout(this.windTimer);
    this.windTimer = setTimeout(() => {
      this.windTimer = null;
      void this.refreshWind();
    }, 500);
  }

  private windMarkers: maplibregl.Marker[] = [];
  private windTimer: ReturnType<typeof setTimeout> | null = null;
  private windSeq = 0;

  private clearWind(): void {
    for (const marker of this.windMarkers) marker.remove();
    this.windMarkers = [];
  }

  /** Sample the wind across the view in one request and draw one arrow per point. */
  private async refreshWind(): Promise<void> {
    const map = this.map;
    if (!map || !this.windOn() || !this.ready()) return;
    const bounds = map.getBounds();
    const centre = map.getCenter();
    const points = windGrid(
      {
        west: bounds.getWest(),
        south: bounds.getSouth(),
        east: bounds.getEast(),
        north: bounds.getNorth(),
      },
      { lat: centre.lat, lon: centre.lng },
    );
    const seq = ++this.windSeq;
    this.weatherBusy.set(true);
    try {
      const response = await fetch(windUrl(points), { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const samples = parseWind(await response.json(), points);
      if (seq !== this.windSeq || !this.windOn()) return;
      if (!samples.length) throw new Error('the answer carried no wind readings');
      this.renderWind(samples);
      const speeds = samples.map((sample) => sample.speedKts);
      const low = Math.round(Math.min(...speeds));
      const high = Math.round(Math.max(...speeds));
      this.weatherNote.set(
        `Wind at 10 m: ${samples.length} samples, ${low === high ? low : `${low}–${high}`} kt ` +
          '(arrows point where the wind blows; Open-Meteo).',
      );
    } catch (error) {
      if (seq === this.windSeq && this.windOn()) {
        this.clearWind();
        this.weatherNote.set(`Wind did not load: ${(error as Error).message}`);
      }
    } finally {
      if (seq === this.windSeq) this.weatherBusy.set(false);
    }
  }

  private renderWind(samples: WindSample[]): void {
    const map = this.map;
    if (!map) return;
    this.clearWind();
    for (const sample of samples) {
      const element = document.createElement('div');
      element.style.cssText =
        'display:flex;flex-direction:column;align-items:center;gap:1px;pointer-events:none;' +
        'font:11px/1.1 system-ui,sans-serif;color:#e0f2fe;' +
        'text-shadow:0 0 2px #0f172a,0 0 4px #0f172a,0 0 2px #0f172a;';
      const arrow = document.createElement('div');
      arrow.textContent = '➤';
      arrow.style.cssText =
        'font-size:19px;line-height:1;color:#7dd3fc;' +
        `transform:rotate(${windArrowRotation(sample.directionDeg)}deg);` +
        'text-shadow:0 0 3px #0f172a,0 0 6px #0f172a;';
      const label = document.createElement('span');
      label.textContent = `${Math.round(sample.speedKts)} kt`;
      element.appendChild(arrow);
      element.appendChild(label);
      const marker = new maplibregl.Marker({ element, anchor: 'center' })
        .setLngLat([sample.lon, sample.lat])
        .addTo(map);
      this.windMarkers.push(marker);
    }
  }

  toggleFreeways(): void {
    const map = this.map;
    if (!map || !this.ready()) return;
    if (this.freewaysOn()) {
      for (const layer of freewayLayers()) if (map.getLayer(layer.id)) map.removeLayer(layer.id);
      if (map.getSource(ROADS_SOURCE_ID)) map.removeSource(ROADS_SOURCE_ID);
      this.freewaysOn.set(false);
      this.weatherNote.set('Freeway markers off.');
      return;
    }
    try {
      // Reuse the basemap's own OSM vector source when it has one, so this is
      // two layers over tiles already in the cache rather than a second copy.
      const sourceId = map.getSource('openmaptiles') ? 'openmaptiles' : ROADS_SOURCE_ID;
      if (sourceId === ROADS_SOURCE_ID && !map.getSource(ROADS_SOURCE_ID)) {
        map.addSource(ROADS_SOURCE_ID, freewaySource());
      }
      const before = this.labelInsertBefore(map);
      for (const layer of freewayLayers(sourceId)) {
        if (!map.getLayer(layer.id)) map.addLayer(layer, before);
      }
      this.freewaysOn.set(true);
      this.weatherNote.set(
        'Freeway markers on — motorways highlighted and a route label (I 10, 101, ...) beside each. Zoom past 7 for the basemap\u2019s own shields.',
      );
    } catch (error) {
      this.weatherNote.set(`Freeway markers did not load: ${(error as Error).message}`);
    }
  }

  // --- Farthest-heard tally ---------------------------------------------------

  private readFarthest(profileId: number): FarthestHeard | null {
    try {
      return parseFarthest(localStorage.getItem(farthestKey(profileId)));
    } catch {
      return null;
    }
  }

  /** Keep the greatest distance heard so far, per profile, from the reader's own fix. */
  private recordFarthest(list: Aircraft[]): void {
    const here = this.coords();
    if (!here) return;
    const current = this.farthest();
    const next = updateFarthest(current, list, here, Date.now());
    if (!next || next === current) return;
    this.farthest.set(next);
    try {
      localStorage.setItem(farthestKey(this.profiles.activeProfileId()), serializeFarthest(next));
    } catch {
      // A browser that refuses storage still keeps the record for this session.
    }
  }

  /** One line for the panel: distance, who held it, and when. */
  farthestLine(record: FarthestHeard): string {
    const when = record.atMs
      ? new Date(record.atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    return `${distanceText(record.miles)} — ${record.label} (${record.hex})${when ? `, ${when}` : ''}`;
  }

  resetFarthest(): void {
    this.farthest.set(null);
    try {
      localStorage.removeItem(farthestKey(this.profiles.activeProfileId()));
    } catch {
      // Nothing stored is already reset.
    }
    this.adsbNote.set('Farthest-heard record cleared for this profile.');
  }

  /** Distance from the reader's location to one aircraft, worded when known. */
  distanceFromYou(craft: Aircraft): string {
    const here = this.coords();
    if (!here) return '';
    const miles = aircraftDistanceMiles(craft, here);
    return Number.isFinite(miles) ? distanceText(miles) : '';
  }

  /** One press behaviour for every camera row and every dot. */
  private centerOnCamera(camera: Az511Camera): void {
    const map = this.map;
    if (!map) return;
    const station = this.weather().find((run) => run.source_id === camera.source_id) ?? null;
    const at = new maplibregl.LngLat(camera.lon, camera.lat);
    map.flyTo({ center: at, zoom: 13 });
    void this.openSitePopup(camera, station, at);
  }
}
