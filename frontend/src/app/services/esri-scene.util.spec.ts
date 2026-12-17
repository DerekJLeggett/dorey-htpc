import {
  ESRI_BASEMAP,
  ESRI_CONFIG_URL,
  ESRI_GROUND,
  ESRI_READY_TIMEOUT_MS,
  ESRI_SCENE_VIEW_URL,
  ESRI_SCENE_ZOOM,
  ESRI_SDK_BASE,
  esriSceneLine,
  esriSceneSpec,
} from './esri-scene.util';

describe('the optional Esri scene', () => {
  it('hands the SDK a longitude-first centre, because that is what it takes', () => {
    const spec = esriSceneSpec(33.4484, -112.074);
    expect(spec.center).toEqual([-112.074, 33.4484]);
    expect(spec.basemap).toBe(ESRI_BASEMAP);
    expect(spec.ground).toBe(ESRI_GROUND);
    expect(spec.zoom).toBe(ESRI_SCENE_ZOOM);
    // No ArcGIS chrome: the page's own panel is the controls.
    expect(spec.ui.components).toEqual([]);
    expect(spec.popupEnabled).toBe(false);
    // The key is esriConfig's, never a view option.
    expect('apiKey' in spec).toBe(false);
  });

  it('loads the ESM class paths, not the CDN root that exports nothing', () => {
    // `https://js.arcgis.com/5.1/` is ArcGIS's AMD loader: importing it resolves
    // an EMPTY module, which the first live press reported as "did not expose
    // SceneView". These two are the entry points that carry the classes.
    expect(ESRI_SDK_BASE.endsWith('/')).toBe(true);
    expect(ESRI_SCENE_VIEW_URL).toBe(
      'https://js.arcgis.com/5.1/@arcgis/core/views/SceneView.js',
    );
    expect(ESRI_CONFIG_URL).toBe('https://js.arcgis.com/5.1/@arcgis/core/config.js');
    expect(ESRI_SCENE_VIEW_URL.startsWith(ESRI_SDK_BASE)).toBe(true);
    expect(ESRI_CONFIG_URL.startsWith(ESRI_SDK_BASE)).toBe(true);
  });

  it('gives a scene that never starts a deadline instead of spinning for ever', () => {
    // The first live press waited 78 s with the toggle disabled and no canvas;
    // past this the page closes the scene and says which half stalled. Fifteen
    // seconds, because the stall is fully formed by 2 s and unchanged at 12 s
    // (lab: root and WebGL surface present, zero canvases, no error) — waiting
    // longer is only waiting.
    expect(ESRI_READY_TIMEOUT_MS).toBeGreaterThanOrEqual(12_000);
    expect(ESRI_READY_TIMEOUT_MS).toBeLessThan(20_000);
  });

  it('falls back to a place rather than handing the SDK a NaN', () => {
    const spec = esriSceneSpec(Number.NaN, Number.NaN);
    expect(spec.center).toEqual([0, 0]);
    // ArcGIS's ground stops at ±85°, so a fix past it is clamped, not refused.
    expect(esriSceneSpec(89.9, 190).center).toEqual([180, 85]);
    expect(esriSceneSpec(-120, -400).center).toEqual([-180, -85]);
    expect(esriSceneSpec(10, 10, Number.NaN).zoom).toBe(ESRI_SCENE_ZOOM);
  });

  it('words every state as its own sentence, and a note always wins', () => {
    expect(esriSceneLine(true, true, null)).toContain('Esri 3D scene open');
    expect(esriSceneLine(true, false, null)).toContain('can open');
    expect(esriSceneLine(false, false, null)).toContain('No ArcGIS API key yet');
    expect(esriSceneLine(null, false, null)).toContain('cannot say');
    // A press that failed says why; the state does not talk over it.
    expect(esriSceneLine(true, false, 'The scene did not start.')).toBe(
      'The scene did not start.',
    );
    // An open scene with a note still reports the note, not a happy claim.
    expect(esriSceneLine(true, true, 'ArcGIS refused the key.')).toBe(
      'ArcGIS refused the key.',
    );
  });
});
