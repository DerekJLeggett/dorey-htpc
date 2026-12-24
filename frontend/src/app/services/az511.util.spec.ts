import { describe, expect, it } from 'vitest';

import type {
  Az511Alert,
  Az511Camera,
  Az511TrafficEvent,
  Az511WeatherStation,
} from '../models/az511.model';
import {
  ALERT_HEADLINE_MAX,
  activeAlerts,
  alertHeadline,
  alertRegionsText,
  alertUntilText,
  CAMERA_CLUSTER_COUNT_LAYER_ID,
  CAMERA_CLUSTER_LAYER_ID,
  CAMERA_PHOTO_MAX,
  cameraClusterLayers,
  camerasInView,
  cameraCollection,
  cameraLayers,
  cameraLine,
  cameraPopupHtml,
  camerasWithin,
  distanceMiles,
  EVENT_LAYER_ID,
  EVENT_SOURCE_ID,
  eventCollection,
  eventLayers,
  eventLine,
  eventPopupHtml,
  matchRouteTrip,
  matchRouteTrips,
  milesText,
  nearestCameras,
  NEAR_LIMIT,
  escapeHtml,
  freshness,
  gripTone,
  parseRouteTrips,
  pathCameras,
  replaceRouteTrip,
  ROUTE_LAYER_ID,
  ROUTE_SOURCE_ID,
  ROUTE_TRIPS_MAX,
  routeCameras,
  routeCollection,
  routeLayer,
  safeImageUrl,
  upsertRouteTrip,
  sitePopupHtml,
  stationName,
  tempText,
  weatherCollection,
  weatherLine,
  weatherPopupHtml,
} from './az511.util';
import type { RouteTrip } from './az511.util';

const camera = (overrides: Partial<Az511Camera> = {}): Az511Camera => ({
  id: 2056,
  source: 'AZDOT',
  source_id: '2bf8fc21-3cb8-4dda-bb70-d1c8786a9dc3',
  name: 'SR-95 @SR68 Laughlin Rd',
  roadway: 'SR-95',
  direction: 'Unknown',
  lat: 35.172449,
  lon: -114.566108,
  image_url: 'https://az511.com/map/Cctv/960',
  view_count: 1,
  ...overrides,
});

const station = (overrides: Partial<Az511WeatherStation> = {}): Az511WeatherStation => ({
  id: 1858,
  source: 'AZDOT',
  source_id: '2bf8fc21-3cb8-4dda-bb70-d1c8786a9dc3',
  lat: 34.579783465,
  lon: -113.492670501,
  air_f: 96.6,
  surface_f: 114.8,
  wind_mph: 7.2,
  wind_dir: 'SW',
  humidity_pct: 24,
  grip: 'Good',
  max_wind_mph: 12.5,
  updated_ms: 1_752_253_380_000,
  ...overrides,
});

describe('AZ 511 overlay', () => {
  it('folds the station’s own words onto three grip tones', () => {
    expect(gripTone('Good')).toBe('good');
    expect(gripTone('DRY')).toBe('good');
    expect(gripTone('Fair')).toBe('fair');
    expect(gripTone('Wet')).toBe('fair');
    expect(gripTone('Poor')).toBe('poor');
    expect(gripTone('Icy patches')).toBe('poor');
    expect(gripTone('')).toBe('unknown');
    expect(gripTone('something else')).toBe('unknown');
    // "not good — ice" carries the word good and is not good.
    expect(gripTone('not good — ice')).toBe('poor');
  });

  it('draws one point per camera, with only an https still', () => {
    const collection = cameraCollection([
      camera(),
      camera({ id: 2, lat: Number.NaN }),
      camera({ id: 3, image_url: 'http://insecure.example/cam.jpg' }),
    ]);
    expect(collection.type).toBe('FeatureCollection');
    expect(collection.features.length).toBe(2);
    const [first, third] = collection.features;
    expect(first.geometry.coordinates).toEqual([-114.566108, 35.172449]);
    expect(first.properties?.['name']).toBe('SR-95 @SR68 Laughlin Rd');
    expect(first.properties?.['image']).toBe('https://az511.com/map/Cctv/960');
    // A plain-http still is not used as a picture.
    expect(third.properties?.['image']).toBeNull();
    expect(safeImageUrl('javascript:alert(1)')).toBeNull();
    expect(safeImageUrl(null)).toBeNull();
  });

  it('names a weather station by its own camera, which is the only address it has', () => {
    expect(stationName(station(), [camera()])).toBe('SR-95 @SR68 Laughlin Rd');
    expect(stationName(station({ source_id: '' }), [camera()])).toBe('Weather station 1858');
    const collection = weatherCollection([station()], [camera()]);
    expect(collection.features[0].properties?.['tone']).toBe('good');
    expect(collection.features[0].properties?.['name']).toBe('SR-95 @SR68 Laughlin Rd');
  });

  it('words a station in one line, and says when it has no reading', () => {
    const line = weatherLine(station(), [camera()]);
    expect(line).toContain('SR-95 @SR68 Laughlin Rd');
    expect(line).toContain('Good grip');
    expect(line).toContain('air 96.6 °F');
    expect(line).toContain('surface 114.8 °F');
    expect(line).toContain('wind 7.2 mph SW');
    expect(line).toContain('24% humidity');
    expect(weatherLine(station({ grip: '', air_f: null, surface_f: null, wind_mph: null, humidity_pct: null }))).toContain(
      'no reading',
    );
    expect(tempText(null)).toBeNull();
    expect(tempText(42.25)).toBe('42.3 °F');
  });

  it('reads a camera’s road and direction, never quoting "Unknown"', () => {
    expect(cameraLine(camera())).toBe('SR-95');
    expect(cameraLine(camera({ direction: 'Northbound' }))).toBe('SR-95 · Northbound');
    expect(cameraLine(camera({ roadway: '', direction: '' }))).toBe('Camera 2056');
  });

  it('dates a station relative to now', () => {
    const now = 1_752_253_380_000 + 5 * 60_000;
    expect(freshness(1_752_253_380_000, now)).toBe('5 min ago');
    expect(freshness(null)).toBe('time not recorded');
    expect(freshness(0)).toBe('time not recorded');
  });

  it('escapes third-party text before it becomes popup HTML', () => {
    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
    );
    const html = cameraPopupHtml(camera({ name: '<b>Bad</b>' }), 'https://a.example/x.jpg');
    expect(html).toContain('&lt;b&gt;Bad&lt;/b&gt;');
    expect(html).not.toContain('<b>Bad</b>');
    expect(html).toContain('src="https://a.example/x.jpg"');
    // A URL with a quote cannot break out of the attribute.
    const quoted = cameraPopupHtml(camera(), 'https://a.example/x.jpg" onerror="alert(1)');
    expect(quoted).not.toContain('onerror="alert(1)');
  });

  it('uses the still the shell cached locally, not only a remote https one', () => {
    // The shell resolves a camera still to a LOCAL file: asset:// in the
    // kiosk, the same protocol at asset.localhost on Windows, and the LAN
    // gateway's own route on a browser tab. Rejecting those drew "no picture"
    // over a file the app had just fetched.
    expect(safeImageUrl('asset://localhost/%2Fhome%2Fderek%2Fcam.jpg')).toBe(
      'asset://localhost/%2Fhome%2Fderek%2Fcam.jpg',
    );
    expect(safeImageUrl('http://asset.localhost/C%3A%5Ccam.jpg')).toBe(
      'http://asset.localhost/C%3A%5Ccam.jpg',
    );
    expect(safeImageUrl('/__lan/asset/%2Fhome%2Fderek%2Fcam.jpg')).toBe(
      '/__lan/asset/%2Fhome%2Fderek%2Fcam.jpg',
    );
    // A plain-http remote and a script URL stay refused.
    expect(safeImageUrl('http://example.com/cam.jpg')).toBeNull();
    expect(safeImageUrl('javascript:alert(1)')).toBeNull();
    const local = cameraPopupHtml(camera(), 'asset://localhost/%2Fhome%2Fcam.jpg');
    expect(local).toContain('src="asset://localhost/%2Fhome%2Fcam.jpg"');
    expect(local).not.toContain('No picture was returned');
  });

  it('answers a site with the still AND the readings, because they share a spot', () => {
    const site = sitePopupHtml({
      name: 'SR-95 @SR68 Laughlin Rd',
      camera: camera(),
      station: station(),
      imageUrl: '/__lan/asset/%2Fhome%2Fcam.jpg',
    });
    expect(site).toContain('SR-95 @SR68 Laughlin Rd');
    expect(site).toContain('src="/__lan/asset/%2Fhome%2Fcam.jpg"');
    expect(site).toContain('Good grip');
    expect(site).toContain('Air 96.6 °F');
    expect(site).toContain('Surface 114.8 °F');
    expect(site).toContain('Road weather');
    // A station with no camera of its own still answers with its readings.
    const lone = sitePopupHtml({ name: 'Weather station 1858', station: station() });
    expect(lone).toContain('Air 96.6 °F');
    expect(lone).not.toContain('<img');
  });

  it('says a camera has no picture rather than drawing an empty box', () => {
    expect(cameraPopupHtml(camera(), null)).toContain('No picture was returned');
    const weather = weatherPopupHtml(station(), [camera()]);
    expect(weather).toContain('Good grip');
    expect(weather).toContain('Air 96.6 °F');
    expect(weather).toContain('Surface 114.8 °F');
    expect(weather).toContain('Gusts 12.5 mph');
  });

  it('measures distance, and lists only the cameras inside the radius, nearest first', () => {
    const home = { lat: 33.4484, lon: -112.074 }; // Phoenix
    expect(distanceMiles(home.lat, home.lon, home.lat, home.lon)).toBe(0);
    // A degree of latitude is about 69 miles anywhere on Earth.
    expect(distanceMiles(33, -112, 34, -112)).toBeCloseTo(69.1, 0);
    const near = camera({ id: 1, lat: 33.5, lon: -112.07 }); // ~3.6 mi
    const far = camera({ id: 2, lat: 34.5, lon: -112.07 }); // ~73 mi
    const broken = camera({ id: 3, lat: Number.NaN });
    const found = nearestCameras([far, near, broken], home.lat, home.lon, { miles: 25 });
    expect(found.map((row) => row.camera.id)).toEqual([1]);
    const wide = nearestCameras([far, near], home.lat, home.lon, { miles: 100 });
    expect(wide.map((row) => row.camera.id)).toEqual([1, 2]);
    expect(wide[0].miles).toBeLessThan(wide[1].miles);
    // A press in a city centre does not print four hundred rows.
    expect(nearestCameras([far, near], home.lat, home.lon, { limit: 1 }).length).toBe(1);
    // Nothing inside the radius is an empty list, not an error.
    expect(nearestCameras([far], home.lat, home.lon, { miles: 5 })).toEqual([]);
    // The note quotes how many exist, so a capped list cannot claim to be all of them.
    expect(camerasWithin([far, near], home.lat, home.lon, 25)).toBe(1);
    const crowd = Array.from({ length: 60 }, (_, index) =>
      camera({ id: 100 + index, lat: 33.4484, lon: -112.074 }),
    );
    expect(nearestCameras(crowd, home.lat, home.lon).length).toBe(NEAR_LIMIT);
    expect(camerasWithin(crowd, home.lat, home.lon, 25)).toBe(60);
    // Two cameras 0.1 mi apart are two readable lines, not one repeated number.
    expect(milesText(0.86)).toBe('0.86 mi');
    expect(milesText(12.34)).toBe('12.3 mi');
  });

  it('draws groups before dots, so a state-wide view reads as counts', () => {
    const cluster = cameraClusterLayers();
    expect(cluster.map((layer) => layer.id)).toEqual([
      CAMERA_CLUSTER_LAYER_ID,
      CAMERA_CLUSTER_COUNT_LAYER_ID,
    ]);
    for (const layer of cluster) {
      expect(JSON.stringify((layer as { filter?: unknown }).filter)).toContain('point_count');
    }
    // The camera dots are what a cluster breaks INTO: never the group itself.
    const dots = cameraLayers()[0];
    expect(JSON.stringify((dots as { filter?: unknown }).filter)).toContain('point_count');
    expect(JSON.stringify((dots as { filter?: unknown }).filter)).toContain('!');
  });

  it('lists the cameras along a route in the order they are passed, never behind the start', () => {
    const from = { lat: 33, lon: -112 };
    const to = { lat: 34, lon: -112 }; // ~69 mi due north
    const onLine = camera({ id: 1, lat: 33.5, lon: -112 });
    const offToTheSide = camera({ id: 2, lat: 33.5, lon: -111.9 }); // ~5.8 mi east
    const behind = camera({ id: 3, lat: 32.5, lon: -112 });
    const past = camera({ id: 4, lat: 34.5, lon: -112 });
    const broken = camera({ id: 5, lat: Number.NaN });
    const tight = routeCameras([behind, past, offToTheSide, onLine, broken], from, to, {
      miles: 2,
    });
    expect(tight.map((row) => row.camera.id)).toEqual([1]);
    expect(tight[0].milesOff).toBeLessThan(0.01);
    expect(tight[0].milesAlong).toBeCloseTo(34.5, 0);
    // A wider corridor takes the camera that is off to one side — and still
    // never the ones behind the start or past the end.
    const wide = routeCameras([behind, past, offToTheSide, onLine], from, to, { miles: 10 });
    expect(wide.map((row) => row.camera.id)).toEqual([1, 2]);
    // Route ORDER, not the feed's order.
    const ordered = routeCameras(
      [camera({ id: 7, lat: 33.8, lon: -112 }), camera({ id: 6, lat: 33.2, lon: -112 })],
      from,
      to,
    );
    expect(ordered.map((row) => row.camera.id)).toEqual([6, 7]);
    // Two identical points are not a route.
    expect(routeCameras([onLine], from, from)).toEqual([]);
    const crowd = Array.from({ length: 60 }, (_, index) =>
      camera({ id: 200 + index, lat: 33.5, lon: -112 }),
    );
    expect(routeCameras(crowd, from, to).length).toBe(NEAR_LIMIT);
  });

  it('follows every bend of a driving route, not the chord across it', () => {
    // A road route is an L: north up the first leg, then east along the second.
    const from = { lat: 33, lon: -112 };
    const corner = { lat: 33, lon: -111 };
    const to = { lat: 34, lon: -111 };
    const firstLeg = camera({ id: 11, lat: 33, lon: -111.5 });
    const secondLeg = camera({ id: 12, lat: 33.9, lon: -111 });
    const inTheBend = camera({ id: 13, lat: 33.05, lon: -110.95 });
    const farAway = camera({ id: 14, lat: 33.05, lon: -110.5 });
    // The straight line between the ENDS runs diagonally, so the camera sitting
    // on the second leg is miles off it: that is what a chord check cannot see.
    expect(routeCameras([secondLeg], from, to, { miles: 2 })).toEqual([]);
    const tight = pathCameras(
      [secondLeg, inTheBend, farAway, firstLeg],
      [from, corner, to],
      { miles: 2 },
    );
    expect(tight.map((row) => row.camera.id)).toEqual([11, 12]);
    // Not asserted as zero: the offset comes from the law of cosines on a
    // sphere across a 58-mile leg, which lands a few hundred feet out (0.069 mi
    // here). A camera really on the road is a fraction of a mile off, never
    // miles, which is what the corridor is priced in.
    expect(tight[0].milesOff).toBeLessThan(0.25);
    // Each leg's camera keeps the whole path's position, so the list is still
    // the order a driver passes them — never the nearest leg's own number.
    expect(tight[0].milesAlong).toBeLessThan(tight[1].milesAlong);
    expect(tight[1].milesAlong).toBeGreaterThan(100);
    // A camera inside the bend is on this route and nowhere near the chord.
    expect(pathCameras([inTheBend], [from, corner, to], { miles: 10 })).toHaveLength(1);
    expect(routeCameras([inTheBend], from, to, { miles: 10 })).toEqual([]);
    // One point is not a path, and neither are two that sit on top of each other.
    expect(pathCameras([firstLeg], [from], { miles: 2 })).toEqual([]);
    expect(pathCameras([firstLeg], [from, { ...from }], { miles: 2 })).toEqual([]);
  });

  it('draws the corridor it measured, with each end in lon/lat order', () => {
    const line = routeCollection([
      { lat: 33, lon: -112 },
      { lat: 34, lon: -111.5 },
    ]);
    expect(line.type).toBe('FeatureCollection');
    expect(line.features).toHaveLength(1);
    const geometry = line.features[0].geometry;
    expect(geometry.type).toBe('LineString');
    // GeoJSON is lon first: a swapped pair draws the line in the Indian Ocean.
    expect(geometry.coordinates).toEqual([
      [-112, 33],
      [-111.5, 34],
    ]);
    const layer = routeLayer();
    expect(layer.id).toBe(ROUTE_LAYER_ID);
    expect(layer.type).toBe('line');
    expect((layer as { source?: string }).source).toBe(ROUTE_SOURCE_ID);
  });

  it('keeps named trips newest first, one row per name, and tolerates a broken store', () => {
    // A missing, half-written or foreign value is an empty list, never a throw:
    // a page must open on a box whose localStorage holds yesterday's shape.
    expect(parseRouteTrips(null)).toEqual([]);
    expect(parseRouteTrips('not json')).toEqual([]);
    expect(parseRouteTrips('{"name":"x"}')).toEqual([]);
    const parsed = parseRouteTrips(
      JSON.stringify([
        { name: '  Phoenix to Tucson ', toLat: 32.2226, toLon: -110.9747, miles: 5 },
        { name: '', toLat: 1, toLon: 1 },
        { name: 'Broken' },
        'nope',
        // A trip saved without a corridor is the default, not a zero-width one.
        { name: 'No width', toLat: 33, toLon: -112, miles: 0 },
        // A trip records whether its corridor followed roads, so a press later
        // replays the same check rather than a different one.
        { name: 'Roads', toLat: 33, toLon: -112, miles: 5, roads: true },
        { name: 'Not roads', toLat: 33, toLon: -112, miles: 5, roads: 'yes' },
        // A trip is a journey: the start and the last check's own answers ride
        // with it, so a press replays the drive and the chip can quote it.
        {
          name: 'Checked',
          toLat: 32.2226,
          toLon: -110.9747,
          miles: 10,
          fromLat: 33.4484,
          fromLon: -112.074,
          lastMiles: 106,
          lastCameras: 155,
          lastCheckedMs: 1_763_900_000_000,
        },
        // Half a start names no place, and a negative count is not a check.
        { name: 'Half start', toLat: 33, toLon: -112, fromLat: 33.5, lastCameras: -2 },
      ]),
    );
    expect(parsed.map((trip) => trip.name)).toEqual([
      'Phoenix to Tucson',
      'No width',
      'Roads',
      'Not roads',
      'Checked',
      'Half start',
    ]);
    expect(parsed[0].miles).toBe(5);
    expect(parsed[1].miles).toBe(2);
    expect(parsed[2].roads).toBe(true);
    // Only a real boolean is a mode; a truthy string is a broken store.
    expect(parsed[3].roads).toBeUndefined();
    expect(parsed[0].roads).toBeUndefined();
    expect(parsed[4].fromLat).toBe(33.4484);
    expect(parsed[4].fromLon).toBe(-112.074);
    expect(parsed[4].lastMiles).toBe(106);
    expect(parsed[4].lastCameras).toBe(155);
    expect(parsed[4].lastCheckedMs).toBe(1_763_900_000_000);
    expect(parsed[5].fromLat).toBeUndefined();
    expect(parsed[5].lastCameras).toBeUndefined();

    let trips: RouteTrip[] = [];
    trips = upsertRouteTrip(trips, { name: 'A', toLat: 1, toLon: 2, miles: 2 });
    trips = upsertRouteTrip(trips, { name: 'B', toLat: 1, toLon: 2, miles: 2 });
    expect(trips.map((trip) => trip.name)).toEqual(['B', 'A']);
    // One row per NAME, however it is spelled — and the newest end point wins.
    trips = upsertRouteTrip(trips, { name: 'a', toLat: 3, toLon: 4, miles: 5, roads: true });
    expect(trips.map((trip) => trip.name)).toEqual(['a', 'B']);
    expect(trips[0].toLat).toBe(3);
    expect(trips[0].roads).toBe(true);
    expect(trips.length).toBe(2);

    let full: RouteTrip[] = [];
    for (let index = 0; index < ROUTE_TRIPS_MAX + 3; index += 1) {
      full = upsertRouteTrip(full, { name: `t${index}`, toLat: 1, toLon: 2, miles: 2 });
    }
    expect(full.length).toBe(ROUTE_TRIPS_MAX);
    expect(full[0].name).toBe(`t${ROUTE_TRIPS_MAX + 2}`);
  });

  it('renames a trip in place, keeping the numbers only while the end is the same', () => {
    // Two things a plain upsert gets wrong on an edit. The list is keyed by
    // NAME, so a rename must remove the old row rather than leaving it beside
    // the new one; and a check's numbers are a fact about the drive that was
    // measured, so a re-pointed trip has not been checked at all.
    const checked: RouteTrip = {
      name: 'Phoenix to Tucson',
      toLat: 32.2226,
      toLon: -110.9747,
      miles: 10,
      fromLat: 33.4484,
      fromLon: -112.074,
      lastMiles: 106,
      lastCameras: 155,
      lastCheckedMs: 1_700_000_000_000,
    };
    const other: RouteTrip = { name: 'Flagstaff', toLat: 35.1983, toLon: -111.6513, miles: 5 };
    // The form hands over a FRESH row (no `last*` fields); the carry-over is
    // the util's job, so the fixture must not smuggle them in.
    const renamed = replaceRouteTrip([checked, other], 'Phoenix to Tucson', {
      name: 'Tucson run',
      toLat: checked.toLat,
      toLon: checked.toLon,
      miles: 10,
      fromLat: checked.fromLat,
      fromLon: checked.fromLon,
    });
    expect(renamed.map((trip) => trip.name)).toEqual(['Tucson run', 'Flagstaff']);
    expect(renamed).toHaveLength(2);
    // Same destination, so the last check still describes this drive.
    expect(renamed[0].lastMiles).toBe(106);
    expect(renamed[0].lastCameras).toBe(155);
    expect(renamed[0].lastCheckedMs).toBe(1_700_000_000_000);

    const moved = replaceRouteTrip([checked, other], 'Phoenix to Tucson', {
      name: 'Phoenix to Tucson',
      toLat: 31.0,
      toLon: -111.0,
      miles: 10,
    });
    expect(moved.map((trip) => trip.name)).toEqual(['Phoenix to Tucson', 'Flagstaff']);
    // A different destination has not been checked: no camera count may follow
    // it, or the chip would quote yesterday's drive for today's.
    expect(moved[0].toLat).toBe(31.0);
    expect(moved[0].lastMiles).toBeUndefined();
    expect(moved[0].lastCameras).toBeUndefined();
    expect(moved[0].lastCheckedMs).toBeUndefined();

    // An edit that started from nothing is still one row, under its new name.
    const fresh = replaceRouteTrip(
      [other],
      'never saved',
      { name: 'New drive', toLat: 33, toLon: -112, miles: 2 },
    );
    expect(fresh.map((trip) => trip.name)).toEqual(['New drive', 'Flagstaff']);
  });
});

describe('matching a spoken trip name', () => {
  const trips: RouteTrip[] = [
    { name: 'Phoenix to Tucson', toLat: 32.2226, toLon: -110.9747, miles: 10 },
    { name: 'Flagstaff', toLat: 35.1983, toLon: -111.6513, miles: 5 },
    { name: 'Tucson run', toLat: 32.2226, toLon: -110.9747, miles: 2 },
  ];

  it('finds a shortened name, and refuses one two trips could mean', () => {
    // Exact, then the words, then a unique start — and nothing else: a spoken
    // "tucson" here names two rows, which is the case that must ASK.
    expect(matchRouteTrip(trips, 'flagstaff')?.name).toBe('Flagstaff');
    expect(matchRouteTrip(trips, 'tucson')).toBeNull();
    expect(matchRouteTrip(trips, 'phoenix to tucson')?.name).toBe('Phoenix to Tucson');
    expect(matchRouteTrip(trips, 'tucson run')?.name).toBe('Tucson run');
    expect(matchRouteTrip(trips, 'yuma')).toBeNull();
  });

  it('reads a spoken pair however the planner separated it', () => {
    expect(matchRouteTrips(trips, 'Flagstaff, Phoenix to Tucson').map((trip) => trip.name)).toEqual(
      ['Flagstaff', 'Phoenix to Tucson'],
    );
    expect(
      matchRouteTrips(trips, 'Flagstaff and Phoenix to Tucson').map((trip) => trip.name),
    ).toEqual(['Flagstaff', 'Phoenix to Tucson']);
    // The same trip named twice is one compare target, and a word that names
    // nothing adds nothing rather than becoming a trip.
    expect(matchRouteTrips(trips, 'Flagstaff & Flagstaff')).toHaveLength(1);
    expect(matchRouteTrips(trips, 'Yuma and Flagstaff').map((trip) => trip.name)).toEqual([
      'Flagstaff',
    ]);
  });

  it('pins a still only to a camera in view that has one, nearest the centre first', () => {
    const camera = (
      id: number,
      lat: number,
      lon: number,
      image: string | null,
    ): Az511Camera => ({
      id,
      source: 'az511',
      source_id: `s${id}`,
      name: `Camera ${id}`,
      roadway: 'I-10',
      direction: 'EB',
      lat,
      lon,
      image_url: image,
      view_count: 1,
    });
    const rows = [
      camera(1, 33.45, -112.07, 'https://az511.com/map/Cctv/1'),
      camera(2, 33.46, -112.07, 'https://az511.com/map/Cctv/2'),
      // The camera list is a dot layer too: one with no still, or with a still
      // a page could not load, must never become a placeholder picture.
      camera(3, 33.451, -112.071, null),
      camera(4, 34.5, -112.07, 'https://az511.com/map/Cctv/4'),
      camera(5, 33.452, -112.072, 'http://az511.com/x.jpg'),
    ];
    const found = camerasInView(rows, {
      west: -112.1,
      south: 33.4,
      east: -112.0,
      north: 33.5,
    });
    // Two pictures, and the nearer to the middle of the screen leads.
    expect(found.map((row) => row.id)).toEqual([1, 2]);
    // The cap is what keeps a busy view from decoding 644 JPEGs.
    expect(camerasInView(rows, { west: -112.1, south: 33.4, east: -112.0, north: 33.5 }, 1)).toHaveLength(1);
    expect(CAMERA_PHOTO_MAX).toBeGreaterThan(0);
    // A view that crossed the antimeridian reports west > east; a plain
    // comparison would empty the map east of Fiji.
    const wrapping = camerasInView(
      [
        camera(9, 0, 179, 'https://az511.com/map/Cctv/9'),
        camera(10, 0, 0, 'https://az511.com/map/Cctv/10'),
      ],
      { west: 170, south: -10, east: -170, north: 10 },
    );
    expect(wrapping.map((row) => row.id)).toEqual([9]);
  });
});

describe('AZ 511 traffic incidents', () => {
  const event = (overrides: Partial<Az511TrafficEvent> = {}): Az511TrafficEvent => ({
    id: 42,
    roadway: 'I-10',
    direction: 'Eastbound',
    description: 'Crash blocking the right lane',
    lat: 33.4484,
    lon: -112.074,
    lanes: 'Right lane',
    reported_ms: 1_752_253_380_000,
    updated_ms: 1_752_253_380_000,
    ends_ms: null,
    closure: false,
    ...overrides,
  });

  it('draws one point per incident that has a real coordinate', () => {
    const collection = eventCollection([
      event(),
      event({ id: 43, closure: true }),
      event({ id: 44, lat: Number.NaN }),
    ]);
    expect(collection.type).toBe('FeatureCollection');
    expect(collection.features.length).toBe(2);
    const [first, second] = collection.features;
    expect(first.geometry.coordinates).toEqual([-112.074, 33.4484]);
    expect(first.properties?.['id']).toBe(42);
    expect(first.properties?.['closure']).toBe(0);
    expect(second.properties?.['closure']).toBe(1);
  });

  it('paints closures red and other incidents amber', () => {
    const layer = eventLayers()[0];
    expect(layer.id).toBe(EVENT_LAYER_ID);
    expect((layer as { source?: string }).source).toBe(EVENT_SOURCE_ID);
    const paint = JSON.stringify((layer as { paint?: unknown }).paint);
    expect(paint).toContain('#dc2626');
    expect(paint).toContain('#f59e0b');
    expect(paint).toContain('closure');
  });

  it('words the road, or names the event when the feed has no road', () => {
    expect(eventLine(event())).toBe('I-10 · Eastbound');
    expect(eventLine(event({ direction: 'Unknown' }))).toBe('I-10');
    expect(eventLine(event({ roadway: '', direction: '' }))).toBe('Traffic event 42');
  });

  it('builds an escaped popup with the description, lanes and closure label', () => {
    const html = eventPopupHtml(
      event({ description: '<b>Crash</b>', lanes: 'All lanes', closure: true }),
    );
    expect(html).toContain('I-10 · Eastbound');
    expect(html).toContain('Road closed');
    expect(html).toContain('&lt;b&gt;Crash&lt;/b&gt;');
    expect(html).not.toContain('<b>Crash</b>');
    expect(html).toContain('All lanes');
    expect(html).toContain('AZ 511 traffic event');
    expect(eventPopupHtml(event())).toContain('Traffic incident');
  });
});

describe('AZ 511 alerts', () => {
  const notice = (overrides: Partial<Az511Alert> = {}): Az511Alert => ({
    id: 1,
    message: 'I-10 westbound closed at 7th Avenue',
    regions: ['Maricopa'],
    start_ms: 1_000,
    end_ms: 9_000,
    updated_ms: 1_000,
    high_importance: false,
    send_notification: false,
    ...overrides,
  });

  it('keeps only what is in force, and puts the important notices first', () => {
    const rows = activeAlerts(
      [
        notice({ id: 1, message: 'Routine reminder', start_ms: 1_000 }),
        notice({ id: 2, message: 'Closure', high_importance: true, start_ms: 2_000 }),
        // A notice that has not started is not news yet.
        notice({ id: 3, message: 'Later', start_ms: 5_000 }),
        // One whose window has closed is over.
        notice({ id: 4, message: 'Over', start_ms: 1_000, end_ms: 2_000 }),
        // An open-ended notice has not ended.
        notice({ id: 5, message: 'Open', start_ms: 500, end_ms: null }),
        // Nothing to read is not an alert.
        notice({ id: 6, message: '   ' }),
      ],
      3_000,
    );
    // High importance leads, then the newest start: #1 started at 1 s, #5 at
    // half a second, so #1 is the fresher of the two routine notices.
    expect(rows.map((row) => row.id)).toEqual([2, 1, 5]);
    // Nothing in force is an empty list, never an error.
    expect(activeAlerts([notice({ start_ms: 9_000 })], 3_000)).toEqual([]);
  });

  it('cuts a long headline at a whole word, never mid-word', () => {
    expect(alertHeadline({ message: '  I-10   closed  ' })).toBe('I-10 closed');
    const words = Array.from({ length: 80 }, () => 'road');
    const cut = alertHeadline({ message: words.join(' ') });
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(ALERT_HEADLINE_MAX + 1);
    // The cut lands after a word, so the last thing read is not half of one.
    expect(cut.slice(0, -1).trimEnd().endsWith('road')).toBe(true);
    // Something with no space to cut at still fits the budget.
    const unbroken = alertHeadline({ message: 'x'.repeat(ALERT_HEADLINE_MAX + 40) });
    expect(unbroken.length).toBe(ALERT_HEADLINE_MAX + 1);
  });

  it('names three counties and counts the rest', () => {
    expect(alertRegionsText({ regions: ['Maricopa'] })).toBe('Maricopa');
    expect(alertRegionsText({ regions: [' Maricopa ', '', 'Pinal'] })).toBe('Maricopa, Pinal');
    expect(alertRegionsText({ regions: ['A', 'B', 'C', 'D', 'E'] })).toBe('A, B, C +2 more');
    // No county named is silence, not an empty phrase.
    expect(alertRegionsText({ regions: [] })).toBeNull();
  });

  it('words a notice’s deadline, and says nothing when it has none', () => {
    const text = alertUntilText(1_798_823_460_000);
    expect(text).toMatch(/^until [A-Za-z]+ \d{1,2}, .*\d{1,2}:\d{2}/);
    // A stamp that is missing, zero or not a number names no time at all: an
    // invented deadline would read as the agency's own.
    expect(alertUntilText(null)).toBeNull();
    expect(alertUntilText(0)).toBeNull();
    expect(alertUntilText(Number.NaN)).toBeNull();
  });
});
