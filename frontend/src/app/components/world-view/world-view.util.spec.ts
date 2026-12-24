import type { FeatureCollection, Point } from 'geojson';
import { describe, expect, it } from 'vitest';

import type { Aircraft } from '../../models/adsb.model';
import {
  BUILDING_BASE,
  BUILDING_HEIGHT,
  aircraftCollection,
  aircraftFilterNote,
  altitudeMetres,
  interpolateAircraft,
  lerpHeading,
  stepAircraft,
  aircraftLabel,
  aircraftLayers,
  aircraftMinAltitude,
  aircraftOptionLabel,
  aircraftPopupHtml,
  aircraftSummary,
  filterAircraft,
  followedAircraft,
  pushTrails,
  trailCollection,
  trailLayers,
  HILLSHADE_LAYER_ID,
  OVERLAY_LAYER_IDS,
  TERRAIN_SOURCE_ID,
  TERRAIN_TILE_URL,
  flyTarget,
  formatCoords,
  geoFailureMessage,
  hillshadeLayer,
  overlayKindFor,
  overlayLayers,
  overtureLayers,
  parseCoordinates,
  pmtilesUrl,
  sampleOverlay,
  satelliteInsertBefore,
  satelliteLayer,
  NIGHT_SEA_VEIL_ALPHA,
  NIGHT_VEIL_ALPHA,
  NIGHT_VEIL_COLOR,
  NIGHT_VEIL_LAYER_ID,
  nightVeilColor,
  nightVeilLayer,
  compassName,
  rimPoint,
  sunPosition,
  sunScene,
  satelliteSource,
  worldWaterInsertBefore,
  parseViewPrefs,
  serializeViewPrefs,
  viewPrefsKey,
  withLabels,
  withSatellite,
  withNightSea,
  VIEW_DEFAULTS,
  REFERENCE_LAYER_ID,
  REFERENCE_SOURCE_ID,
  SATELLITE_LAYER_ID,
  referenceLayer,
  referenceSource,
  SATELLITE_SOURCE_ID,
  SATELLITE_TILE_URL,
  terrainSource,
} from './world-view.util';

/** Paint is a union on `LayerSpecification`; the tests only read it back. */
function paintOf(layer: unknown): Record<string, unknown> {
  return ((layer as { paint?: Record<string, unknown> }).paint ?? {}) as Record<string, unknown>;
}

describe('3D world view', () => {
  it('asks for terrarium-packed terrain at AWS, which is the only encoding it serves', () => {
    const source = terrainSource() as unknown as Record<string, unknown>;
    expect(source['type']).toBe('raster-dem');
    expect(source['encoding']).toBe('terrarium');
    expect(source['maxzoom']).toBe(15);
    expect((source['tiles'] as string[])[0]).toBe(TERRAIN_TILE_URL);
    expect(TERRAIN_TILE_URL).toContain('elevation-tiles-prod/terrarium');
    expect(String(source['attribution'])).toContain('AWS Terrain Tiles');
  });

  it('shades the terrain from the terrain source, under the labels', () => {
    const layer = hillshadeLayer() as unknown as Record<string, unknown>;
    expect(layer['id']).toBe(HILLSHADE_LAYER_ID);
    expect(layer['type']).toBe('hillshade');
    expect(layer['source']).toBe(TERRAIN_SOURCE_ID);
    expect(paintOf(layer)['hillshade-exaggeration']).toBe(0.35);
  });

  it('prices a building from height, then floors at 3.2 m, then a low default', () => {
    const height = JSON.stringify(BUILDING_HEIGHT);
    expect(height).toContain('coalesce');
    expect(height).toContain('"height"');
    expect(height).toContain('"num_floors"');
    expect(height).toContain('3.2');
    expect(height).toContain('8');
    // Base is min_height when the data carries one, else ground — never height.
    const base = JSON.stringify(BUILDING_BASE);
    expect(base).toContain('"min_height"');
    expect(base).toContain('0');
  });

  it('extrudes Overture tiles as a fill-extrusion over the default tippecanoe layer', () => {
    const [layer] = overtureLayers();
    const spec = layer as unknown as Record<string, unknown>;
    expect(spec['id']).toBe('overture-buildings');
    expect(spec['type']).toBe('fill-extrusion');
    expect(spec['source']).toBe('overture');
    expect(spec['source-layer']).toBe('building');
    expect(spec['minzoom']).toBe(13);
    expect(paintOf(layer)['fill-extrusion-height']).toBe(BUILDING_HEIGHT);
    expect(paintOf(layer)['fill-extrusion-base']).toBe(BUILDING_BASE);

    const [named] = overtureLayers('overture-phx');
    expect((named as unknown as { id: string }).id).toBe('overture-phx-buildings');
  });

  it('reads the overlay kind from the geometry, polygons first', () => {
    const polygon: FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };
    expect(overlayKindFor(polygon)).toBe('area');
    expect(
      overlayKindFor({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'MultiPolygon',
              coordinates: [
                [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 0],
                  ],
                ],
              ],
            },
          },
        ],
      }),
    ).toBe('area');
    expect(
      overlayKindFor({
        type: 'LineString',
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      }),
    ).toBe('line');
    // A mixed collection draws as the strongest kind it holds, so one layer set
    // is enough and a polygon never renders as three lonely dots.
    expect(
      overlayKindFor({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'Point', coordinates: [0, 0] },
          },
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: [
                [0, 0],
                [1, 1],
              ],
            },
          },
        ],
      }),
    ).toBe('line');
    expect(
      overlayKindFor({ type: 'Point', coordinates: [0, 0] }),
    ).toBe('points');
  });

  it('draws one layer per overlay kind, all clearable by id', () => {
    expect(overlayLayers('overlay', 'area').map((layer) => layer.id)).toEqual([
      'overlay-area',
      'overlay-area-line',
    ]);
    expect(overlayLayers('overlay', 'line').map((layer) => layer.id)).toEqual([
      'overlay-line',
    ]);
    expect(overlayLayers('overlay', 'points').map((layer) => layer.id)).toEqual([
      'overlay-points',
    ]);
    expect(OVERLAY_LAYER_IDS()).toEqual([
      'overlay-points',
      'overlay-line',
      'overlay-area',
      'overlay-area-line',
    ]);
  });

  it('says why a location fix did not happen, and code 2 is this box', () => {
    expect(geoFailureMessage(1)).toContain('refused the location permission');
    expect(geoFailureMessage(2).toLowerCase()).toContain('no location provider answered');
    expect(geoFailureMessage(2)).toContain('GeoClue');
    expect(geoFailureMessage(3)).toContain('timed out');
    expect(geoFailureMessage(undefined)).toContain('unavailable');
  });

  it('accepts an http(s) PMTiles address and refuses anything it cannot fetch', () => {
    expect(pmtilesUrl('https://example.com/buildings.pmtiles')).toBe(
      'pmtiles://https://example.com/buildings.pmtiles',
    );
    expect(pmtilesUrl('  http://example.com/a.pmtiles ')).toBe(
      'pmtiles://http://example.com/a.pmtiles',
    );
    expect(pmtilesUrl('pmtiles://https://example.com/a.pmtiles')).toBe(
      'pmtiles://https://example.com/a.pmtiles',
    );
    expect(pmtilesUrl('')).toBeNull();
    expect(pmtilesUrl('   ')).toBeNull();
    expect(pmtilesUrl('javascript:alert(1)')).toBeNull();
    expect(pmtilesUrl('/local/buildings.pmtiles')).toBeNull();
    // A scheme with nothing after it is a press that decided nothing.
    expect(pmtilesUrl('pmtiles://')).toBeNull();
  });

  it('clamps a flight to what the projection can show and wraps longitude', () => {
    expect(flyTarget(33.4484, -112.074)).toEqual({ lat: 33.4484, lon: -112.074 });
    expect(flyTarget(100, 0).lat).toBe(85);
    expect(flyTarget(-100, 0).lat).toBe(-85);
    expect(flyTarget(0, 190).lon).toBe(-170);
    expect(flyTarget(0, -190).lon).toBe(170);
    expect(flyTarget(Number.NaN, Number.NaN)).toEqual({ lat: 0, lon: 0 });
  });

  it('words coordinates with hemispheres, never a bare minus', () => {
    expect(formatCoords(33.4484, -112.074)).toBe('33.4484° N, 112.0740° W');
    expect(formatCoords(-33.8688, 151.2093)).toBe('33.8688° S, 151.2093° E');
  });

  it('parses typed coordinates and refuses what is not a place', () => {
    expect(parseCoordinates('33.4484', '-112.0740')).toEqual({
      lat: 33.4484,
      lon: -112.074,
    });
    expect(parseCoordinates(' -33.8688 ', '151.2093')).toEqual({
      lat: -33.8688,
      lon: 151.2093,
    });
    expect(parseCoordinates('91', '0')).toBeNull();
    expect(parseCoordinates('0', '181')).toBeNull();
    expect(parseCoordinates('', '')).toBeNull();
    expect(parseCoordinates('north', '0')).toBeNull();
  });

  it('draws each aircraft as a point with the label a controller would say', () => {
    const rows: Aircraft[] = [
      {
        hex: 'a1b2c3',
        flight: 'UAL123',
        lat: 33.5,
        lon: -112.1,
        altitudeFt: 35000,
        ground: false,
        speedKts: 421,
        track: 87,
        squawk: '1200',
        seenSecs: 0.3,
        rssi: -11,
      },
      {
        hex: 'a9c0de',
        flight: null,
        lat: 33.43,
        lon: -112.01,
        altitudeFt: null,
        ground: true,
        speedKts: 12,
        track: null,
        squawk: null,
        seenSecs: 1.4,
        rssi: null,
      },
    ];
    const collection = aircraftCollection(rows);
    expect(collection.features).toHaveLength(2);
    // GeoJSON is [lon, lat] — the one order a map gets wrong silently.
    expect(collection.features[0].geometry).toEqual({
      type: 'Point',
      coordinates: [-112.1, 33.5],
    });
    expect(collection.features[0].properties?.['label']).toBe('UAL123');
    // A row with no callsign is named by its ICAO address, uppercased.
    expect(aircraftLabel(rows[1])).toBe('A9C0DE');
    expect(collection.features[1].properties?.['ground']).toBe(true);
  });

  it('draws the aircraft dot and its label from one source', () => {
    const layers = aircraftLayers();
    expect(layers.map((layer) => layer.id)).toEqual([
      'adsb-aircraft-dot',
      'adsb-aircraft-label',
    ]);
    // Both layers read the ONE source, so a poll updates the dot and its
    // label together (LayerSpecification's union has no `source` on every
    // member, hence the narrowing cast).
    const sources = layers.map((layer) => (layer as { source?: string }).source);
    expect(sources).toEqual(['adsb-aircraft', 'adsb-aircraft']);
    expect(layers[0].type).toBe('circle');
    expect(layers[1].type).toBe('symbol');
    // The dot is coloured by altitude, and a ground row is grey rather than
    // "zero feet" blue.
    expect(JSON.stringify(paintOf(layers[0])['circle-color'])).toContain('ground');
    expect(JSON.stringify(paintOf(layers[0])['circle-color'])).toContain('#94a3b8');
  });

  it('summarises the sky without inventing a failure when it is empty', () => {
    expect(aircraftSummary([])).toContain('No aircraft');
    const rows: Aircraft[] = [
      {
        hex: 'a1',
        flight: 'UAL123',
        lat: 33,
        lon: -112,
        altitudeFt: 35000,
        ground: false,
        speedKts: null,
        track: null,
        squawk: null,
        seenSecs: 1,
        rssi: null,
      },
      {
        hex: 'a2',
        flight: null,
        lat: 33,
        lon: -112,
        altitudeFt: null,
        ground: true,
        speedKts: null,
        track: null,
        squawk: null,
        seenSecs: 1,
        rssi: null,
      },
    ];
    const text = aircraftSummary(rows);
    expect(text).toContain('2 aircraft in range');
    expect(text).toContain('35000 ft');
    expect(text).toContain('1 on the ground');
  });

  it('escapes what a transmitter sent into the popup', () => {
    const craft: Aircraft = {
      hex: 'a1b2c3',
      flight: '<img src=x onerror=alert(1)>',
      lat: 0,
      lon: 0,
      altitudeFt: 12000,
      ground: false,
      speedKts: 200,
      track: 90,
      squawk: '<b>',
      seenSecs: 0.2,
      rssi: null,
    };
    const html = aircraftPopupHtml(craft);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('12000 ft');
    expect(html).toContain('squawk &lt;b&gt;');
  });

  it('adds the airline, logo and route to the popup when the lookup landed', () => {
    const craft: Aircraft = {
      hex: 'a1b2c3',
      flight: 'UAL123',
      lat: 0,
      lon: 0,
      altitudeFt: 35000,
      ground: false,
      speedKts: 420,
      track: 90,
      squawk: null,
      seenSecs: 0.2,
      rssi: null,
    };
    const html = aircraftPopupHtml(craft, {
      callsign: 'UAL123',
      airline: {
        name: 'United <b>Airlines</b>',
        icao: 'UAL',
        iata: 'UA',
        country: 'United States',
        logoUrl: 'https://images.kiwi.com/airlines/64x64/UA.png',
      },
      origin: {
        iataCode: 'LHR',
        icaoCode: 'EGLL',
        name: 'London Heathrow Airport',
        municipality: 'London',
        country: 'United Kingdom',
      },
      destination: {
        iataCode: 'IAD',
        icaoCode: 'KIAD',
        name: 'Washington Dulles International Airport',
        municipality: 'Washington',
        country: 'United States',
      },
      aircraft: {
        registration: 'N12345',
        type: '777-200',
        manufacturer: 'Boeing',
        photoUrl: null,
      },
      fetchedMs: 1,
    });
    expect(html).toContain('images.kiwi.com/airlines/64x64/UA.png');
    // A directory string is escaped like the radio strings.
    expect(html).toContain('United &lt;b&gt;Airlines&lt;/b&gt;');
    expect(html).not.toContain('United <b>');
    expect(html).toContain('LHR → IAD');
    expect(html).toContain('London → Washington');
    expect(html).toContain('N12345 · Boeing 777-200');
    // No lookup answer leaves the popup as the radio facts alone.
    expect(aircraftPopupHtml(craft, null)).not.toContain('images.kiwi.com');
  });

  it('grows one bounded trail per aircraft, and drops the ones that left', () => {
    const at = (hex: string, lon: number, lat: number): Aircraft => ({
      hex,
      flight: null,
      lat,
      lon,
      altitudeFt: 10000,
      ground: false,
      speedKts: null,
      track: null,
      squawk: null,
      seenSecs: 1,
      rssi: null,
    });
    let trails = pushTrails({}, [at('a1', -112.0, 33.0)]);
    // One point is not a LINE: the dot already says where it is.
    expect(trailCollection(trails).features).toHaveLength(0);

    trails = pushTrails(trails, [at('a1', -112.01, 33.01)]);
    const lines = trailCollection(trails);
    expect(lines.features).toHaveLength(1);
    expect(lines.features[0].properties?.['hex']).toBe('a1');
    // GeoJSON is [lon, lat], oldest point first.
    expect(lines.features[0].geometry).toEqual({
      type: 'LineString',
      coordinates: [
        [-112.0, 33.0],
        [-112.01, 33.01],
      ],
    });

    // A parked aircraft's repeat is not another point.
    trails = pushTrails(trails, [at('a1', -112.01, 33.01)]);
    expect(trails['a1']).toHaveLength(2);

    // The history is CAPPED: the poll runs for as long as the page is open.
    for (let step = 0; step < 10; step += 1) {
      trails = pushTrails(trails, [at('a1', -112.02 - step * 0.001, 33.02)], 5);
    }
    expect(trails['a1']).toHaveLength(5);

    // A row the decoder stopped reporting takes its trail with it, and the
    // other aircraft's path is untouched.
    trails = pushTrails(trails, [at('b2', -111.0, 32.0)]);
    expect(Object.keys(trails)).toEqual(['b2']);

    const layer = trailLayers()[0];
    expect(layer.id).toBe('adsb-aircraft-trail-line');
    expect((layer as { source?: string }).source).toBe('adsb-aircraft-trail');
  });

  it('narrows the sky by callsign, by ICAO address or by a floor', () => {
    const rows: Aircraft[] = [
      {
        hex: 'a1b2c3',
        flight: 'UAL123',
        lat: 33,
        lon: -112,
        altitudeFt: 35000,
        ground: false,
        speedKts: 420,
        track: null,
        squawk: null,
        seenSecs: 1,
        rssi: null,
      },
      {
        hex: 'a9c0de',
        flight: null,
        lat: 33.4,
        lon: -112,
        altitudeFt: null,
        ground: true,
        speedKts: 12,
        track: null,
        squawk: null,
        seenSecs: 1,
        rssi: null,
      },
      {
        hex: 'abc999',
        flight: 'SWA9',
        lat: 33.2,
        lon: -112,
        altitudeFt: 8000,
        ground: false,
        speedKts: 260,
        track: null,
        squawk: null,
        seenSecs: 1,
        rssi: null,
      },
    ];
    // No choice means everything: a filter that is empty cannot hide a sky.
    expect(filterAircraft(rows)).toHaveLength(3);
    // The callsign, case-insensitively, and the ICAO address.
    expect(filterAircraft(rows, { query: 'ual' }).map((row) => row.hex)).toEqual(['a1b2c3']);
    expect(filterAircraft(rows, { query: 'ABC9' }).map((row) => row.hex)).toEqual(['abc999']);
    // A floor drops the ground row AND the aircraft with no fix: neither is
    // "above 10,000 ft".
    expect(filterAircraft(rows, { minAltitudeFt: 10000 }).map((row) => row.hex)).toEqual([
      'a1b2c3',
    ]);
    expect(filterAircraft(rows, { hideGround: true })).toHaveLength(2);
    expect(aircraftMinAltitude('25000')).toBe(25000);
    expect(aircraftMinAltitude('any')).toBeNull();
    expect(aircraftMinAltitude('flying')).toBeNull();

    // The count line is silent when nothing is hidden, and names the gap when
    // something is — a filter that says nothing reads as a broken list.
    expect(aircraftFilterNote(3, 3)).toBe('');
    expect(aircraftFilterNote(1, 3)).toContain('1 of 3 aircraft match the filter');
    expect(aircraftFilterNote(1, 3)).toContain('2 hidden');
  });

  it('names the aircraft being followed, and says nothing when it is gone', () => {
    const craft: Aircraft = {
      hex: 'a1b2c3',
      flight: 'UAL123',
      lat: 33.5,
      lon: -112.1,
      altitudeFt: 35000,
      ground: false,
      speedKts: 421,
      track: null,
      squawk: null,
      seenSecs: 0.5,
      rssi: null,
    };
    expect(followedAircraft([craft], 'a1b2c3')).toBe(craft);
    expect(followedAircraft([craft], 'nope')).toBeNull();
    expect(followedAircraft([craft], null)).toBeNull();
    expect(aircraftOptionLabel(craft)).toBe('UAL123 — 35000 ft');
    expect(
      aircraftOptionLabel({ ...craft, flight: null, altitudeFt: null, ground: true }),
    ).toBe('A1B2C3 — on the ground');
  });

  it('offers three sample points around wherever the map is', () => {
    const sample = sampleOverlay(33.4484, -112.074);
    expect(sample.type).toBe('FeatureCollection');
    expect(sample.features).toHaveLength(3);
    const first = sample.features[0];
    expect(first.geometry.type).toBe('Point');
    expect((first.geometry as Point).coordinates[0]).toBeCloseTo(-112.07);
    expect(first.properties?.['name']).toBe('Sample A');
  });

  it('glides an aircraft between two polls, turning the short way round', () => {
    const craft = (over: Partial<Aircraft>): Aircraft => ({
      hex: 'a1',
      flight: 'UAL123',
      lat: 33,
      lon: -112,
      altitudeFt: 10000,
      ground: false,
      speedKts: 400,
      track: 350,
      squawk: null,
      seenSecs: 1,
      rssi: null,
      ...over,
    });
    const before = craft({});
    const after = craft({ lat: 33.02, lon: -112.02, altitudeFt: 12000, track: 10 });
    const half = interpolateAircraft(before, after, 0.5);
    expect(half.lat).toBeCloseTo(33.01, 6);
    expect(half.lon).toBeCloseTo(-112.01, 6);
    expect(half.altitudeFt).toBeCloseTo(11000, 6);
    // 350° → 10° is +20 through north, not −340: a linear lerp would spin the
    // model the long way for two seconds.
    expect(half.track).toBeCloseTo(0, 6);
    expect(lerpHeading(350, 10, 0.25)).toBeCloseTo(355, 6);
    // A first sighting has nothing to glide from, and t = 1 IS the new row.
    expect(interpolateAircraft(undefined, after, 0.5)).toBe(after);
    expect(interpolateAircraft(before, after, 1)).toBe(after);
    // Feet to metres, a ground row at zero however it was heard, and no fix at
    // all is null — which is what keeps the model off the surface.
    expect(altitudeMetres(after)).toBeCloseTo(12000 * 0.3048, 6);
    expect(altitudeMetres(craft({ altitudeFt: null, ground: true }))).toBe(0);
    expect(altitudeMetres(craft({ altitudeFt: null, ground: false }))).toBeNull();
    // One poll's list against the previous one: same rows, placed between them.
    expect(stepAircraft([before], [after], 1).map((row) => row.lat)).toEqual([33.02]);
  });
});

describe('satellite imagery', () => {
  it('asks Esri for World Imagery tiles in the z/y/x order that service uses', () => {
    const source = satelliteSource() as unknown as Record<string, unknown>;
    expect(source['type']).toBe('raster');
    expect(source['maxzoom']).toBe(19);
    expect((source['tiles'] as string[])[0]).toBe(SATELLITE_TILE_URL);
    // The row/column order is the one thing here that fails SILENTLY: the
    // wrong order still answers 200 and draws somewhere else.
    expect(SATELLITE_TILE_URL).toContain('/tile/{z}/{y}/{x}');
    expect(String(source['attribution'])).toContain('Esri');
  });

  it('draws the imagery as one raster layer over the same source', () => {
    const layer = satelliteLayer() as unknown as Record<string, unknown>;
    expect(layer['id']).toBe(SATELLITE_LAYER_ID);
    expect(layer['type']).toBe('raster');
    expect(layer['source']).toBe(SATELLITE_SOURCE_ID);
    expect(paintOf(layer)['raster-opacity']).toBeCloseTo(0.95, 5);
    expect(layer['layout']).toBeUndefined();
  });

  it('sits above the ground fills and under the roads, labels and buildings', () => {
    const style = [
      { id: 'background', type: 'background' },
      { id: 'landcover', type: 'fill' },
      { id: 'water', type: 'fill' },
      { id: 'road', type: 'line' },
      { id: 'place-label', type: 'symbol' },
      { id: 'building-3d', type: 'fill-extrusion' },
    ];
    // Under every ground fill (a raster beneath an opaque fill is invisible)
    // and under the roads and labels (a raster over them is a photograph
    // nobody can navigate by).
    expect(satelliteInsertBefore(style)).toBe('road');
    expect(satelliteInsertBefore([{ id: 'bg', type: 'background' }, { id: 'lbl', type: 'symbol' }])).toBe('lbl');
    expect(satelliteInsertBefore([{ id: '3d', type: 'fill-extrusion' }])).toBe('3d');
    // A style with nothing to sit under (or no style at all) puts it on top,
    // which is still under this page's own overlays — they are added later.
    expect(satelliteInsertBefore([{ id: 'bg', type: 'background' }])).toBeUndefined();
    expect(satelliteInsertBefore(undefined)).toBeUndefined();
  });

  it('ignores a decorative line that comes before the ground fills', () => {
    // The LIVE `liberty` ordering, read from the style on 2026-12-03: the first
    // `line` is a park outline at index 3, and land use / land cover / water
    // are fills after it. "Before the first line" put the photograph under
    // flat colour, where nothing could see it.
    const liberty = [
      { id: 'background', type: 'background' },
      { id: 'natural_earth', type: 'raster' },
      { id: 'park', type: 'fill' },
      { id: 'park_outline', type: 'line' },
      { id: 'landuse_residential', type: 'fill' },
      { id: 'landcover_wood', type: 'fill' },
      { id: 'water', type: 'fill' },
      { id: 'aeroway_runway', type: 'line' },
      { id: 'tunnel_motorway_casing', type: 'line' },
      { id: 'building-3d', type: 'fill-extrusion' },
      { id: 'place-label', type: 'symbol' },
    ];
    expect(satelliteInsertBefore(liberty)).toBe('aeroway_runway');
  });
});

describe('the globe sea layer', () => {
  const style = [
    { id: 'background', type: 'background' },
    { id: 'landcover', type: 'fill' },
    { id: 'water', type: 'fill' },
    { id: 'road', type: 'line' },
    { id: SATELLITE_LAYER_ID, type: 'raster' },
    { id: 'place-label', type: 'symbol' },
  ];
  const indexIn = (list: typeof style, id: string): number =>
    list.findIndex((layer) => layer.id === id);

  it('goes under the photograph and above the basemap water', () => {
    const before = worldWaterInsertBefore(style);
    // A photograph is opaque: an ocean painted over it is a texture on a
    // picture, so the sea has to be the layer BELOW the raster.
    expect(before).toBe(SATELLITE_LAYER_ID);
    expect(indexIn(style, before as string)).toBeGreaterThan(indexIn(style, 'water'));
    expect(indexIn(style, before as string)).toBeLessThan(indexIn(style, 'place-label'));
  });

  it('falls back to the ground/label boundary when the photograph is off', () => {
    const noRaster = style.filter((layer) => layer.id !== SATELLITE_LAYER_ID);
    const before = worldWaterInsertBefore(noRaster);
    // After every ground fill and under the roads and labels.
    expect(before).toBe('road');
    expect(indexIn(noRaster, before as string)).toBeGreaterThan(indexIn(noRaster, 'water'));
  });

  it('never answers the water layer itself', () => {
    // A style with nothing above the water has no safe insert point; putting
    // the sea on top would cover the labels, so the answer is "nothing".
    expect(worldWaterInsertBefore([{ id: 'water', type: 'fill' }])).toBeUndefined();
    expect(
      worldWaterInsertBefore([
        { id: 'water', type: 'fill' },
        { id: 'place-label', type: 'symbol' },
      ]),
    ).toBe('place-label');
  });
});

describe('satellite hybrid labels', () => {
  it('draws Esri boundaries and places as a transparent raster over the imagery', () => {
    const source = referenceSource() as unknown as Record<string, unknown>;
    expect(source['type']).toBe('raster');
    expect((source['tiles'] as string[])[0]).toContain('World_Boundaries_and_Places');
    // Esri keeps the reference overlays under `Reference/` and the imagery at
    // the root: without that folder every tile is a 404 while the photograph
    // under it loads, which is a hybrid of imagery and nothing.
    expect((source['tiles'] as string[])[0]).toContain('/services/Reference/');
    // Same z/y/x order as the imagery, and the same silent failure if swapped.
    expect((source['tiles'] as string[])[0]).toContain('/tile/{z}/{y}/{x}');

    const layer = referenceLayer() as unknown as Record<string, unknown>;
    expect(layer['id']).toBe(REFERENCE_LAYER_ID);
    expect(layer['type']).toBe('raster');
    expect(layer['source']).toBe(REFERENCE_SOURCE_ID);
    expect(paintOf(layer)['raster-opacity']).toBeCloseTo(0.9, 5);
  });

  it('stacks above the imagery, because both use the same insert target', () => {
    // `addLayer(x, before)` puts x directly under `before`, so a second layer
    // added with the SAME target lands on top of the first — that is the whole
    // mechanism of the hybrid, and it is arithmetic on one id.
    const style = [
      { id: 'background', type: 'background' },
      { id: 'water', type: 'fill' },
      { id: 'road', type: 'line' },
    ];
    const before = satelliteInsertBefore(style);
    expect(before).toBe('road');
    expect(satelliteInsertBefore(style)).toBe(before);
  });
});

describe('the view switches a profile remembers', () => {
  it('opens a first visit with the photograph on, no labels, and a daylight sea', () => {
    const defaults = { satellite: true, labels: false, nightSea: false };
    expect(VIEW_DEFAULTS).toEqual(defaults);
    expect(parseViewPrefs(null)).toEqual(defaults);
    expect(parseViewPrefs('')).toEqual(defaults);
    expect(parseViewPrefs('not json')).toEqual(defaults);
    // An array is an object to `typeof`; it is not this page's document.
    expect(parseViewPrefs('[]')).toEqual(defaults);
  });

  it('keeps a switch this profile turned off, and refuses labels over nothing', () => {
    expect(
      parseViewPrefs(serializeViewPrefs({ satellite: false, labels: false, nightSea: false })),
    ).toEqual({
      satellite: false,
      labels: false,
      nightSea: false,
    });
    expect(parseViewPrefs('{"satellite":true,"labels":true}')).toEqual({
      satellite: true,
      labels: true,
      nightSea: false,
    });
    // A hand-edited or older value cannot open the page in a state its own UI
    // could not produce: labels with no imagery under them.
    expect(parseViewPrefs('{"satellite":false,"labels":true}')).toEqual({
      satellite: false,
      labels: false,
      nightSea: false,
    });
    // A missing field takes that field's default; a wrong TYPE does too, rather
    // than becoming truthy ("off" is not on).
    expect(parseViewPrefs('{"labels":true}')).toEqual({
      satellite: true,
      labels: true,
      nightSea: false,
    });
    expect(parseViewPrefs('{"satellite":"off","labels":1,"nightSea":"yes"}')).toEqual({
      satellite: true,
      labels: false,
      nightSea: false,
    });
    // A stored night sea is the reader's and comes back as it was written.
    expect(parseViewPrefs('{"satellite":true,"labels":false,"nightSea":true}')).toEqual({
      satellite: true,
      labels: false,
      nightSea: true,
    });
  });

  it('gives each profile its own key', () => {
    expect(viewPrefsKey(1)).toBe('thedorey.world.view.1');
    expect(viewPrefsKey(2)).not.toBe(viewPrefsKey(1));
  });

  it('drops the label overlay with the imagery, and implies the imagery with the labels', () => {
    expect(withSatellite({ satellite: true, labels: true, nightSea: true }, false)).toEqual({
      satellite: false,
      labels: false,
      nightSea: true,
    });
    // Turning the photograph back on does not resurrect an overlay somebody
    // turned off with it: the way back is the labels press itself.
    expect(withSatellite({ satellite: false, labels: false, nightSea: false }, true)).toEqual({
      satellite: true,
      labels: false,
      nightSea: false,
    });
    expect(withLabels({ satellite: false, labels: false, nightSea: true }, true)).toEqual({
      satellite: true,
      labels: true,
      nightSea: true,
    });
    expect(withLabels({ satellite: true, labels: true, nightSea: true }, false)).toEqual({
      satellite: true,
      labels: false,
      nightSea: true,
    });
    // The sea's hour belongs to the sea: no imagery switch may drop it.
    expect(withNightSea({ satellite: true, labels: true, nightSea: false }, true)).toEqual({
      satellite: true,
      labels: true,
      nightSea: true,
    });
    expect(withNightSea({ satellite: false, labels: false, nightSea: true }, false)).toEqual({
      satellite: false,
      labels: false,
      nightSea: false,
    });
  });

  it('writes a document it reads back unchanged', () => {
    for (const prefs of [
      { satellite: true, labels: false, nightSea: false },
      { satellite: false, labels: false, nightSea: false },
      { satellite: true, labels: true, nightSea: true },
    ]) {
      expect(parseViewPrefs(serializeViewPrefs(prefs))).toEqual(prefs);
    }
  });
});

describe('the night veil', () => {
  it('is one translucent layer that can be taken off again', () => {
    const veil = nightVeilLayer();
    const fields = veil as unknown as Record<string, unknown>;
    expect(fields['id']).toBe(NIGHT_VEIL_LAYER_ID);
    expect(fields['type']).toBe('background');
    // No source: it covers the whole map, labels included, and removing it puts
    // back exactly the paint that was underneath.
    expect(fields['source']).toBeUndefined();
    expect((fields['paint'] as Record<string, unknown>)['background-color']).toBe(NIGHT_VEIL_COLOR);
    // A veil, not a blackout: the alpha in the colour must be between 0 and 1.
    const alpha = Number(/,\s*([\d.]+)\s*\)$/.exec(NIGHT_VEIL_COLOR)?.[1] ?? 1);
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(1);
    expect(nightVeilLayer()).toEqual(veil);
  });
});

describe('time of day: the sun, its light and its shadows', () => {
  const PHOENIX = { lat: 33.4484, lon: -112.074 };

  it('puts the summer sun high and south at Phoenix solar noon', () => {
    // 2026-06-21 19:30 UTC = 12:30 MST, within a few minutes of solar noon.
    const sun = sunPosition(Date.UTC(2026, 5, 21, 19, 30), PHOENIX.lat, PHOENIX.lon);
    expect(sun.elevationDeg).toBeGreaterThan(77);
    expect(sun.elevationDeg).toBeLessThan(83);
    expect(sun.azimuthDeg).toBeGreaterThan(160);
    expect(sun.azimuthDeg).toBeLessThan(200);
  });

  it('puts the winter sun lower at noon and the sun well under the horizon at midnight', () => {
    const winter = sunPosition(Date.UTC(2026, 11, 21, 19, 30), PHOENIX.lat, PHOENIX.lon);
    const summer = sunPosition(Date.UTC(2026, 5, 21, 19, 30), PHOENIX.lat, PHOENIX.lon);
    expect(winter.elevationDeg).toBeGreaterThan(29);
    expect(winter.elevationDeg).toBeLessThan(38);
    expect(winter.elevationDeg).toBeLessThan(summer.elevationDeg - 35);
    const midnight = sunPosition(Date.UTC(2026, 5, 21, 7, 30), PHOENIX.lat, PHOENIX.lon);
    expect(midnight.elevationDeg).toBeLessThan(-20);
  });

  it('rises in the east in the morning and is north at noon south of the equator', () => {
    // 2026-03-20 13:30 UTC: just around sunrise in Phoenix.
    const dawn = sunPosition(Date.UTC(2026, 2, 20, 13, 30), PHOENIX.lat, PHOENIX.lon);
    expect(dawn.azimuthDeg).toBeGreaterThan(80);
    expect(dawn.azimuthDeg).toBeLessThan(100);
    expect(dawn.elevationDeg).toBeLessThan(8);
    expect(dawn.elevationDeg).toBeGreaterThan(-5);
    // Sydney, 2026-12-21 02:00 UTC = 13:00 AEDT: the southern summer noon.
    const sydney = sunPosition(Date.UTC(2026, 11, 21, 2, 0), -33.8688, 151.2093);
    expect(sydney.elevationDeg).toBeGreaterThan(74);
    expect(sydney.elevationDeg).toBeLessThan(84);
    const north = Math.min(sydney.azimuthDeg, 360 - sydney.azimuthDeg);
    expect(north).toBeLessThan(30);
  });

  it('turns a sun\'s place into the light, sky, veil and shadow switch of each hour', () => {
    const day = sunScene({ azimuthDeg: 180, elevationDeg: 45 });
    expect(day.phase).toBe('day');
    expect(day.shadows).toBe(true);
    expect(day.veilOpacity).toBe(0);
    const dayPos = (day.light.position ?? []) as number[];
    expect(dayPos[1]).toBeCloseTo(180, 6);
    expect(dayPos[2]).toBeCloseTo(45, 6); // polar = 90 - altitude
    // A sun due south lights from the south, which is +y in mercator axes.
    expect(day.lightVector[0]).toBeCloseTo(0, 6);
    expect(day.lightVector[1]).toBeGreaterThan(0.5);
    expect(day.lightVector[2]).toBeGreaterThan(0.5);
    expect(Math.hypot(...day.lightVector)).toBeCloseTo(1, 6);

    const golden = sunScene({ azimuthDeg: 270, elevationDeg: 5 });
    expect(golden.phase).toBe('golden');
    expect(golden.shadows).toBe(true);
    expect(golden.light.color).toBe('#ffb27a');
    expect(golden.veilOpacity).toBeGreaterThan(0);
    expect(golden.veilOpacity).toBeLessThan(0.25);
    expect(golden.ambient).toBeLessThan(day.ambient);

    const twilight = sunScene({ azimuthDeg: 270, elevationDeg: -3 });
    expect(twilight.phase).toBe('twilight');
    expect(twilight.shadows).toBe(false);
    expect(twilight.veilOpacity).toBeGreaterThan(golden.veilOpacity);
    expect(twilight.veilOpacity).toBeLessThan(NIGHT_VEIL_ALPHA);

    const night = sunScene({ azimuthDeg: 270, elevationDeg: -30 });
    expect(night.phase).toBe('night');
    expect(night.shadows).toBe(false);
    expect(night.veilOpacity).toBe(NIGHT_VEIL_ALPHA);
    // After dark the light is opposite the sun, like a moon high in the sky.
    const nightPos = (night.light.position ?? []) as number[];
    expect(nightPos[1]).toBeCloseTo(90, 6);
    expect(night.ambient).toBeLessThan(twilight.ambient);
    expect(night.sky['sky-color']).not.toBe(day.sky['sky-color']);

    // A value that is not a number must not poison the light or the sky.
    const broken = sunScene({ azimuthDeg: Number.NaN, elevationDeg: Number.NaN });
    expect(Number.isFinite(broken.lightVector[2])).toBe(true);
    expect(broken.sun.elevationDeg).toBeGreaterThan(0);
  });

  it('names a compass bearing in words and places the sun on the rim', () => {
    expect(compassName(0)).toBe('N');
    expect(compassName(90)).toBe('E');
    expect(compassName(180)).toBe('S');
    expect(compassName(248)).toBe('WSW');
    expect(compassName(270)).toBe('W');
    expect(compassName(-90)).toBe('W');
    expect(compassName(360)).toBe('N');
    expect(compassName(Number.NaN)).toBe('');

    // A north-up flat projection: north is up, east is right.
    const centre = { lat: 33.4484, lon: -112.074 };
    const width = 1000;
    const height = 600;
    const project = (lat: number, lon: number) => ({
      x: width / 2 + (lon - centre.lon) * 1_000_000,
      y: height / 2 - (lat - centre.lat) * 1_000_000,
    });
    const north = rimPoint(project, centre, 500, width, height, 0);
    expect(north.x).toBeCloseTo(width / 2, 3);
    expect(north.y).toBeLessThan(height / 2 - 100);
    const east = rimPoint(project, centre, 500, width, height, 90);
    expect(east.x).toBeGreaterThan(width / 2 + 100);
    expect(Math.abs(east.y - height / 2)).toBeLessThan(1);
    // A projection that cannot tell the direction still answers inside the frame.
    const blind = rimPoint(() => ({ x: width / 2, y: height / 2 }), centre, 500, width, height, 180);
    expect(blind.y).toBeGreaterThan(height / 2 + 100);
    expect(blind.x).toBeCloseTo(width / 2, 3);
  });

  it('builds the hour-driven veil colour at the strength asked, clamped', () => {
    expect(nightVeilColor(0.5)).toBe('rgba(6, 12, 20, 0.50)');
    expect(nightVeilColor(2)).toBe('rgba(6, 12, 20, 1.00)');
    expect(nightVeilColor(-1)).toBe('rgba(6, 12, 20, 0.00)');
    expect(nightVeilColor(Number.NaN)).toBe('rgba(6, 12, 20, 0.50)');
    // The sea switch keeps its own strength, and the old literal still matches.
    expect(NIGHT_SEA_VEIL_ALPHA).toBe(0.34);
    expect(NIGHT_VEIL_COLOR).toBe('rgba(6, 12, 20, 0.34)');
  });
});
