/**
 * The optional Esri 3D scene on `/world`, kept pure so it can be pinned without
 * ArcGIS's SDK or a network.
 *
 * The world page's map is MapLibre over OpenStreetMap vector tiles and AWS
 * terrain, and that stays the default. Esri's SceneView is a SECOND engine: its
 * own basemaps, its own elevation service, its own credential. The two cannot be
 * mixed into one scene (an ArcGIS scene is not a MapLibre layer), so this is a
 * MODE the page switches to, never a layer added to the map.
 *
 * Two facts decide the shape here:
 *
 *  * The SDK runs in the PAGE, so its key crosses the IPC boundary — the one
 *    credential in this app that does. `esriSceneSpec` is where the key goes.
 *  * Esri's terms ask for an ArcGIS Location Platform account (pay-as-you-go)
 *    or an ArcGIS Online/Enterprise organisation for an app that ships a scene,
 *    even though the public basemaps answer without a key today. That is why
 *    this view is opt-in, keyed, and never the default.
 */
/**
 * The SDK's CDN base. NOTE the trailing slash: the module paths below are
 * appended to it.
 *
 * This base on its own is NOT the SDK. `https://js.arcgis.com/5.1/` is ArcGIS's
 * AMD loader: a dynamic `import()` of it resolves an EMPTY module (no
 * `SceneView`, no default), which reads as "the SDK did not expose SceneView"
 * on every press (bench 2026-12-04, the first live run of this page). The ESM
 * entry points are the `@arcgis/core/...` paths under the same base, and their
 * class is the module's `default` export.
 */
export const ESRI_SDK_BASE = 'https://js.arcgis.com/5.1/';
/** The scene itself: `default` is the `SceneView` class. */
export const ESRI_SCENE_VIEW_URL = `${ESRI_SDK_BASE}@arcgis/core/views/SceneView.js`;
/** Where the page's key goes: `default` is `esriConfig`. */
export const ESRI_CONFIG_URL = `${ESRI_SDK_BASE}@arcgis/core/config.js`;

/** ArcGIS's own 3D basemap: OpenStreetMap with extrusions and ground. */
export const ESRI_BASEMAP = 'osm-3d';
/** ArcGIS's world elevation service, so relief is the real thing. */
export const ESRI_GROUND = 'world-elevation';
/** A street-level opening zoom, one step wider than the city drive's chase. */
export const ESRI_SCENE_ZOOM = 15;

/**
 * How long the page waits for `view.when()` before saying the renderer never
 * started.
 *
 * Not a nicety: a scene that hangs keeps `esriBusy` true, which leaves the
 * panel's toggle disabled and the note claiming the scene is open, for ever
 * (measured twice — 78 s and 90 s, zero canvases, no `failed`, no console
 * error). Past this the page closes the scene and words it, so a box whose
 * WebGL cannot host ArcGIS is told rather than frozen.
 *
 * FIFTEEN seconds, not a minute: the stall is fully formed by about 2 s and a
 * lab page measured it unchanged from 2 s to 12 s (`.esri-view-root` and the
 * WebGL surface present, eight blob workers spawned, `webgl2 ok`, **zero
 * canvases**, no error), so waiting longer is only waiting. The failure this
 * box actually produces takes ~16 s end to end (`load` → `view.when()` never
 * settles → this rejection), which is the shortest bound that does not cut a
 * scene off mid-bootstrap on a slower box.
 */
export const ESRI_READY_TIMEOUT_MS = 15_000;

/** What `new SceneView(...)` is given, minus the container the component owns. */
export interface EsriSceneSpec {
  basemap: string;
  ground: string;
  /** LONGITUDE first: the SDK, like GeoJSON, takes [x, y]. */
  center: [number, number];
  zoom: number;
  ui: { components: string[] };
  popupEnabled: boolean;
}

/**
 * The scene's options.
 *
 * The centre is `[lon, lat]` on purpose — the order MapLibre, GeoJSON and this
 * SDK all use — and a fix that is not a number falls back to 0,0 rather than
 * handing the SDK a NaN it will refuse with an unrelated message. Latitude is
 * clamped because ArcGIS's ground is defined to ±85°.
 *
 * The KEY is not here: it belongs on `esriConfig.apiKey` (the module
 * `ESRI_CONFIG_URL` loads), which is where the SDK reads it from. Passing it to
 * the constructor as a view option is not a documented property and only gives
 * the Accessor something to complain about.
 */
export function esriSceneSpec(
  lat: number,
  lon: number,
  zoom = ESRI_SCENE_ZOOM,
): EsriSceneSpec {
  const safeLat = Number.isFinite(lat) ? Math.max(-85, Math.min(85, lat)) : 0;
  const safeLon = Number.isFinite(lon) ? Math.max(-180, Math.min(180, lon)) : 0;
  return {
    basemap: ESRI_BASEMAP,
    ground: ESRI_GROUND,
    center: [safeLon, safeLat],
    zoom: Number.isFinite(zoom) ? zoom : ESRI_SCENE_ZOOM,
    // No widgets: this page has its own panel, and ArcGIS's zoom/search chrome
    // would sit under it. The scene is the picture, the panel is the controls.
    ui: { components: [] },
    popupEnabled: false,
  };
}

/**
 * One sentence for the panel: what the scene is doing, or what is stopping it.
 *
 * A note from the component always wins — it is about THIS press (a refused key,
 * a scene that would not start) — and otherwise the answer is the state: open,
 * keyed and ready, no key, or a shell that cannot say. `null` keeps the panel
 * from claiming "no key" about a build that predates the command.
 */
export function esriSceneLine(
  keyed: boolean | null,
  open: boolean,
  note: string | null,
): string {
  if (note) {
    return note;
  }
  if (open) {
    return 'Esri 3D scene open: ArcGIS basemaps and world elevation. MapLibre and its OpenStreetMap data are still underneath, so closing this is instant.';
  }
  if (keyed === null) {
    return 'This build cannot say whether an ArcGIS API key is stored — update the shell, or add one in About → Connection & Storage.';
  }
  if (!keyed) {
    return 'No ArcGIS API key yet. Keys come from developers.arcgis.com, and About → Connection & Storage keeps it. MapLibre needs no key and is what the page uses now.';
  }
  return 'An ArcGIS key is saved, so the Esri scene can open. It is a second engine — ArcGIS basemaps and elevation instead of OpenStreetMap and AWS terrain.';
}
