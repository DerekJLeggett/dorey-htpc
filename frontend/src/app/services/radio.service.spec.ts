import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RadioService } from './radio.service';
import { RadioStationResponse, RadioTagsResponse } from '../models/radio-station.model';

/**
 * Internet radio is self-contained: browsing queries the public Radio-Browser
 * directory directly (never the app's central API), and rows are normalized
 * into the app's RadioStation shape.
 */
describe('RadioService (Radio-Browser directory)', () => {
  const BASE = 'https://de1.api.radio-browser.info/json';
  let service: RadioService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withXhr()), provideHttpClientTesting()],
    });
    service = TestBed.inject(RadioService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lists top stations from the directory and maps the raw rows', () => {
    let result: RadioStationResponse | undefined;
    service.getTopStations(2, 0).subscribe((r) => (result = r));

    const req = http.expectOne((r) => r.url === `${BASE}/stations/search`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('order')).toBe('votes');
    expect(req.request.params.get('reverse')).toBe('true');
    expect(req.request.params.get('hidebroken')).toBe('true');
    expect(req.request.params.get('limit')).toBe('2');
    expect(req.request.params.get('offset')).toBe('0');

    req.flush([
      {
        stationuuid: 'uuid-1',
        name: '  KEXP  ',
        url: 'http://raw.example/live',
        url_resolved: 'https://resolved.example/live',
        homepage: 'https://kexp.example',
        favicon: 'https://kexp.example/logo.png',
        country: 'United States',
        countrycode: 'US',
        language: 'English,German',
        tags: 'Indie, Alternative,indie',
        codec: 'MP3',
        bitrate: 128,
        votes: 42,
        lastcheckok: 1,
      },
      // No uuid → dropped, never rendered as a nameless row.
      { name: 'broken', url: 'http://broken.example' },
    ]);

    expect(result?.count).toBe(1);
    expect(result?.stations[0]).toMatchObject({
      stationUuid: 'uuid-1',
      name: 'KEXP',
      url: 'https://resolved.example/live',
      homepage: 'https://kexp.example',
      countryCode: 'US',
      codec: 'MP3',
      bitrate: 128,
      votes: 42,
      active: true,
      tags: 'alternative,indie',
      language: 'english,german',
    });
  });

  it('resolves one subscription by its directory uuid', () => {
    let result: RadioStationResponse | undefined;
    service.searchStationsByUuid('uuid-9').subscribe((r) => (result = r));

    const req = http.expectOne(`${BASE}/stations/byuuid/uuid-9`);
    req.flush([{ stationuuid: 'uuid-9', name: 'BBC Radio 6', url: 'http://6.example' }]);

    expect(result?.stations[0]).toMatchObject({
      stationUuid: 'uuid-9',
      name: 'BBC Radio 6',
      url: 'http://6.example',
    });
  });

  it('loads tag facets from the directory', () => {
    let result: RadioTagsResponse | undefined;
    service.getAllTags().subscribe((r) => (result = r));

    const req = http.expectOne((r) => r.url === `${BASE}/tags`);
    expect(req.request.params.get('order')).toBe('stationcount');
    expect(req.request.params.get('limit')).toBe('1000');
    req.flush([
      { name: 'jazz', stationcount: 120 },
      { name: '  ', stationcount: 3 },
    ]);

    expect(result).toEqual({ count: 1, tags: [{ name: 'jazz', stationcount: 120 }] });
  });
});
