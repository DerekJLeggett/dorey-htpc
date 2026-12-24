import type { Aircraft } from '../../models/adsb.model';
import { describe, expect, it } from 'vitest';

import {
  CLOUD_LAYER_ID,
  CLOUD_SOURCE_ID,
  CLOUD_TILE_URL,
  FREEWAY_LABEL_LAYER_ID,
  FREEWAY_LINE_LAYER_ID,
  aircraftDetail,
  aircraftPopupHtml,
  bearingPoint,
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
} from './world-view.util';

/** Paint is a union on `LayerSpecification`; the tests only read it back. */
function paintOf(layer: unknown): Record<string, unknown> {
  return ((layer as { paint?: Record<string, unknown> }).paint ?? {}) as Record<string, unknown>;
}

describe('compass ring and elevation ladder', () => {
  const centre = { lat: 33.4, lon: -112.0 };

  it('walks the globe by bearing: north raises latitude, east raises longitude', () => {
    const north = bearingPoint(centre.lat, centre.lon, 0, 111_195);
    expect(north.lat).toBeCloseTo(centre.lat + 1, 2);
    expect(north.lon).toBeCloseTo(centre.lon, 3);
    const east = bearingPoint(centre.lat, centre.lon, 90, 111_195);
    expect(east.lat).toBeCloseTo(centre.lat, 1);
    // A degree of longitude is shorter than a degree of latitude at 33° N.
    expect(east.lon).toBeGreaterThan(centre.lon + 1);
  });

  it('puts N at the top and E at the right of a north-up flat view', () => {
    const width = 1000;
    const height = 600;
    const scale = 200; // pixels per degree for the fake projection
    const project = (lat: number, lon: number) => ({
      x: width / 2 + (lon - centre.lon) * scale,
      y: height / 2 - (lat - centre.lat) * scale,
    });
    const marks = compassMarks(project, centre, 0.4, width, height);
    expect(marks).toHaveLength(24);
    const north = marks.find((mark) => mark.bearing === 0)!;
    expect(north.label).toBe('N');
    expect(north.major).toBe(true);
    // On the top edge, inside the inset, with its tick reaching down.
    expect(north.y1).toBeCloseTo(14, 3);
    expect(north.x1).toBeCloseTo(width / 2, 3);
    expect(north.y2).toBeGreaterThan(north.y1);
    const east = marks.find((mark) => mark.bearing === 90)!;
    expect(east.label).toBe('E');
    expect(east.x1).toBeCloseTo(width - 14, 3);
    expect(east.y1).toBeCloseTo(height / 2, 3);
    // Every tick stays inside the frame.
    for (const mark of marks) {
      expect(mark.x1).toBeGreaterThanOrEqual(13.9);
      expect(mark.x1).toBeLessThanOrEqual(width - 13.9);
      expect(mark.y1).toBeGreaterThanOrEqual(13.9);
      expect(mark.y1).toBeLessThanOrEqual(height - 13.9);
    }
    // Only 45-degree multiples are named, the rest of the 30s are numbered.
    expect(marks.find((mark) => mark.bearing === 45)!.label).toBe('NE');
    expect(marks.find((mark) => mark.bearing === 30)!.label).toBe('030°');
    expect(marks.find((mark) => mark.bearing === 15)!.label).toBe('');
  });

  it('moves the ring with a rotated view', () => {
    const width = 800;
    const height = 600;
    // Turn the fake projection 90° clockwise: north now points right.
    const project = (lat: number, lon: number) => ({
      x: width / 2 + (lat - centre.lat) * 200,
      y: height / 2 + (lon - centre.lon) * 200,
    });
    const north = compassMarks(project, centre, 0.4, width, height).find(
      (mark) => mark.bearing === 0,
    )!;
    expect(north.x1).toBeCloseTo(width - 14, 3);
    expect(north.y1).toBeCloseTo(height / 2, 3);
  });

  it('reads elevation off the pitch, from straight down to the horizon', () => {
    const flat = elevationScale(0);
    expect(flat.centreDeg).toBe(-90);
    expect(flat.centreFrac).toBe(1);
    expect(flat.ticks.some((tick) => tick.deg === -90)).toBe(true);
    // Every tick is inside the scale and sorted from high to low.
    for (let index = 1; index < flat.ticks.length; index += 1) {
      expect(flat.ticks[index - 1].deg).toBeGreaterThan(flat.ticks[index].deg);
    }
    const tilted = elevationScale(60);
    expect(tilted.centreDeg).toBe(-30);
    expect(tilted.centreFrac).toBeCloseTo(0.5, 5);
    expect(tilted.topDeg).toBeCloseTo(-11.565, 2);
    expect(tilted.bottomDeg).toBeCloseTo(-48.435, 2);
    // The boundary ticks name the top and bottom edges of the frame.
    expect(tilted.ticks.map((tick) => tick.label)).toEqual([
      '−12°',
      '−15°',
      '−30°',
      '−45°',
      '−48°',
    ]);
    // Near the horizon top of the frame: the scale stops at 0 and never goes positive.
    const nearLevel = elevationScale(85);
    expect(nearLevel.topDeg).toBe(0);
    expect(nearLevel.ticks[0].label).toBe('0°');
    expect(nearLevel.ticks[0].frac).toBe(0);
    // Out-of-range pitches clamp instead of drawing an impossible ladder.
    expect(elevationScale(200).centreDeg).toBe(0);
    expect(elevationScale(-50).centreDeg).toBe(-90);
  });
});

describe('weather and freeway overlays', () => {
  it('asks NASA GIBS for the GOES-East clean infrared cloud layer', () => {
    const source = cloudSource() as unknown as Record<string, unknown>;
    expect(source['type']).toBe('raster');
    expect(source['maxzoom']).toBe(6);
    expect((source['tiles'] as string[])[0]).toBe(CLOUD_TILE_URL);
    expect(CLOUD_TILE_URL).toContain('GOES-East_ABI_Band13_Clean_Infrared');
    expect(CLOUD_TILE_URL).toContain('GoogleMapsCompatible_Level6');
    // Row before column, the same order the Esri imagery needs.
    expect(CLOUD_TILE_URL).toContain('/{z}/{y}/{x}.png');
    const layer = cloudLayer() as unknown as Record<string, unknown>;
    expect(layer['id']).toBe(CLOUD_LAYER_ID);
    expect(layer['source']).toBe(CLOUD_SOURCE_ID);
    expect(paintOf(layer)['raster-opacity']).toBeGreaterThan(0);
    expect(paintOf(layer)['raster-opacity']).toBeLessThan(1);
  });

  it('takes the newest RainViewer radar frame and builds its tile address', () => {
    const frame = latestRainFrame({
      version: '2.0',
      host: 'https://tilecache.rainviewer.com',
      radar: {
        past: [
          { time: 100, path: '/v2/radar/old' },
          { time: 200, path: '/v2/radar/new' },
        ],
      },
    });
    expect(frame).toEqual({
      tileUrl: 'https://tilecache.rainviewer.com/v2/radar/new/256/{z}/{x}/{y}/2/1_1.png',
      timeMs: 200_000,
    });
    expect(latestRainFrame(null)).toBeNull();
    expect(latestRainFrame({ host: 'https://x', radar: { past: [] } })).toBeNull();
    expect(latestRainFrame({ host: 'https://x', radar: { past: [{ time: 1 }] } })).toBeNull();
    // The trailing slash on a host must not double up in the tile URL.
    expect(
      latestRainFrame({ host: 'https://x/', radar: { past: [{ time: 1, path: '/r' }] } })?.tileUrl,
    ).toBe('https://x/r/256/{z}/{x}/{y}/2/1_1.png');
    const source = rainSource('https://x/r/256/{z}/{x}/{y}/2/1_1.png') as unknown as Record<
      string,
      unknown
    >;
    expect(source['type']).toBe('raster');
    expect((source['tiles'] as string[])[0]).toContain('/256/{z}/{x}/{y}/');
    expect((rainLayer() as unknown as { id: string }).id).toBe('world-rain-layer');
  });

  it('spreads wind samples across the view, bounded on a zoomed-out map', () => {
    const centre = { lat: 33.4484, lon: -112.074 };
    const points = windGrid({ west: -113.5, south: 32.5, east: -110.5, north: 34.4 }, centre);
    expect(points).toHaveLength(12);
    for (const point of points) {
      expect(point.lat).toBeGreaterThanOrEqual(32.5);
      expect(point.lat).toBeLessThanOrEqual(34.4);
      expect(point.lon).toBeGreaterThanOrEqual(-113.5);
      expect(point.lon).toBeLessThanOrEqual(-110.5);
    }
    // A world view is clipped to a workable span around the centre.
    const world = windGrid({ west: -180, south: -85, east: 180, north: 85 }, centre);
    for (const point of world) {
      expect(Math.abs(point.lat - centre.lat)).toBeLessThanOrEqual(8);
      expect(Math.abs(point.lon - centre.lon)).toBeLessThanOrEqual(10);
    }
    const url = windUrl([
      { lat: 33.4484, lon: -112.074 },
      { lat: 33.5, lon: -112.1 },
    ]);
    expect(url).toContain('latitude=33.448,33.500');
    expect(url).toContain('longitude=-112.074,-112.100');
    expect(url).toContain('wind_speed_unit=kn');
    expect(url).toContain('wind_speed_10m,wind_direction_10m');
  });

  it('reads the wind list Open-Meteo answers, one row per point', () => {
    const points = [
      { lat: 33.4, lon: -112.0 },
      { lat: 33.5, lon: -112.1 },
    ];
    const samples = parseWind(
      [
        { current: { wind_speed_10m: 12, wind_direction_10m: 90 } },
        { current: { wind_speed_10m: 4.5, wind_direction_10m: 360 } },
      ],
      points,
    );
    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({ lat: 33.4, lon: -112.0, speedKts: 12, directionDeg: 90 });
    expect(samples[1].directionDeg).toBe(0);
    // A row without a reading is skipped, not drawn as a calm wind.
    expect(
      parseWind(
        [{ current: {} }, { current: { wind_speed_10m: 3, wind_direction_10m: 10 } }],
        points,
      ),
    ).toHaveLength(1);
    expect(
      parseWind({ current: { wind_speed_10m: 1, wind_direction_10m: 1 } }, points),
    ).toEqual([]);
    // The arrow points where the wind blows: from the north (0°) blows down.
    expect(windArrowRotation(0)).toBe(90);
    expect(windArrowRotation(270)).toBe(0);
    expect(windArrowRotation(90)).toBe(180);
  });

  it('highlights motorways and names their route numbers until zoom 7', () => {
    const source = freewaySource() as unknown as Record<string, unknown>;
    expect(source['type']).toBe('vector');
    expect(source['url']).toBe('https://tiles.openfreemap.org/planet');
    const layers = freewayLayers();
    expect(layers.map((layer) => layer.id)).toEqual([
      FREEWAY_LINE_LAYER_ID,
      FREEWAY_LABEL_LAYER_ID,
    ]);
    const line = layers[0] as unknown as Record<string, unknown>;
    expect(line['type']).toBe('line');
    expect(line['source-layer']).toBe('transportation');
    expect(JSON.stringify(line['filter'])).toContain('motorway');
    const label = layers[1] as unknown as Record<string, unknown>;
    expect(label['source-layer']).toBe('transportation_name');
    expect(label['maxzoom']).toBe(7);
    expect(JSON.stringify(label['layout'])).toContain('us-interstate');
    expect(JSON.stringify(label['layout'])).toContain('I ');
    // A caller can point the layers at the basemap's own vector source.
    expect((freewayLayers('openmaptiles')[0] as unknown as { source: string }).source).toBe(
      'openmaptiles',
    );
  });
});

describe('farthest-heard tally', () => {
  const here = { lat: 33.4484, lon: -112.074 };
  const craft = (over: Partial<Aircraft>): Aircraft => ({
    hex: 'a1',
    flight: 'UAL123',
    lat: 33.4484,
    lon: -112.074,
    altitudeFt: 30000,
    ground: false,
    speedKts: 400,
    track: 90,
    squawk: null,
    seenSecs: 1,
    rssi: null,
    ...over,
  });

  it('words a distance and adds it to labels and popups only when a place is known', () => {
    expect(distanceText(4.24)).toBe('4.2 mi');
    expect(distanceText(142.6)).toBe('143 mi');
    const plane = craft({ lat: 34.45, lon: -112.074 }); // about 69 mi north
    expect(aircraftDetail(plane)).not.toContain('away');
    expect(aircraftDetail(plane, here)).toContain(' mi away');
    expect(aircraftPopupHtml(plane, null, here)).toContain('from you');
    expect(aircraftPopupHtml(plane, null)).not.toContain('from you');
  });

  it('keeps a record only when an aircraft beats it, and reads it back safely', () => {
    const near = craft({ hex: 'n1', lat: 33.55 });
    const far = craft({ hex: 'f2', flight: 'SWA9', lat: 35.0 });
    const first = updateFarthest(null, [near], here, 1000);
    expect(first).not.toBeNull();
    expect(first!.hex).toBe('n1');
    expect(first!.miles).toBeGreaterThan(5);
    expect(first!.label).toBe('UAL123');
    const same = updateFarthest(first, [near], here, 2000);
    expect(same).toBe(first);
    const record = updateFarthest(first, [near, far], here, 3000);
    expect(record).not.toBe(first);
    expect(record!.hex).toBe('f2');
    expect(record!.label).toBe('SWA9');
    expect(record!.atMs).toBe(3000);
    expect(record!.miles).toBeGreaterThan(100);
    // Once the far one is gone, a nearer sky does not lower the record.
    expect(updateFarthest(record, [near], here, 4000)).toBe(record);
    // Round-trip and bad stored documents.
    expect(parseFarthest(serializeFarthest(record!))).toEqual(record);
    expect(parseFarthest(null)).toBeNull();
    expect(parseFarthest('not json')).toBeNull();
    expect(parseFarthest('[]')).toBeNull();
    expect(parseFarthest('{"miles":0,"hex":"a"}')).toBeNull();
    expect(parseFarthest('{"miles":12}')).toBeNull();
    expect(parseFarthest('{"miles":12,"hex":"a1"}')).toEqual({
      miles: 12,
      hex: 'a1',
      label: 'A1',
      atMs: 0,
    });
    expect(farthestKey(1)).toBe('thedorey.world.farthest.1');
    expect(farthestKey(2)).not.toBe(farthestKey(1));
  });
});
