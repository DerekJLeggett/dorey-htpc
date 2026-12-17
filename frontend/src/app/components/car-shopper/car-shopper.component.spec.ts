import { TestBed } from '@angular/core/testing';
import { ProfileService } from '../../services/profile.service';

import { NativeBridgeService } from '../../services/native-bridge.service';
import { FacebookStatus, VpicList } from '../../models/car-shopper.model';
import { CarShopperComponent } from './car-shopper.component';

/**
 * The search form's criteria, against a stubbed shell.
 *
 * Two facts are worth pins and neither is visible from the Rust side: a closed
 * list becomes a DROPDOWN (so a typo cannot spend an Auto.dev lookup, and a
 * remote on the TV can pick a make at all), and a list vPIC could not answer
 * leaves the field as free text — a select with one option is not a form.
 */

function vpic(kind: string, names: string[], make: string | null = null): VpicList {
  return { kind, make, year: null, names, cached: true, note: null };
}

function makeComponent(
  opts: {
    makes?: string[];
    models?: string[];
    key?: boolean;
    watches?: unknown[];
    run?: unknown[];
    stored?: unknown[];
    /** The shortlist the shell answers across every watch. */
    starred?: unknown[];
  } = {},
) {
  const carKeyGet = vi.fn().mockResolvedValue(opts.key ?? true);
  const carSavedList = vi.fn().mockResolvedValue([]);
  const carVpicMakes = vi.fn().mockResolvedValue(vpic('makes', opts.makes ?? []));
  const carVpicModels = vi.fn().mockResolvedValue(vpic('models', opts.models ?? [], 'Honda'));
  const carSearch = vi.fn().mockResolvedValue({
    listings: [],
    total: null,
    query: 'any car',
    callsToday: 1,
    dailyCap: 25,
    note: null,
  });
  // The watch surface: a saved search that keeps looking. Defaults are the
  // empty answers, so a form test never has to know about it.
  const carWatchList = vi.fn().mockResolvedValue(opts.watches ?? []);
  const carWatchSave = vi.fn().mockResolvedValue({
    id: 7,
    label: 'Honda SUV within 50 mi of 85032',
    query: {},
    queryText: 'Honda suv within 50 mi of 85032',
    enabled: true,
    createdMs: 1,
    lastRunMs: 0,
    lastError: null,
    newCount: 0,
    listingCount: 0,
  });
  const carWatchRun = vi.fn().mockResolvedValue(opts.run ?? []);
  const carWatchListings = vi.fn().mockResolvedValue(opts.stored ?? []);
  const carWatchAck = vi.fn().mockResolvedValue(0);
  const carWatchDelete = vi.fn().mockResolvedValue(true);
  const carWatchReapply = vi.fn().mockResolvedValue({ kept: 3, dropped: 1 });
  // The star the shell keeps. It answers what it stored, which is what the page
  // trusts over its own optimistic press.
  const carFavoriteSet = vi
    .fn()
    .mockImplementation((_profile: number, _vin: string, on: boolean) => Promise.resolve(on));
  // The shortlist across watches: a star is the CAR's, so it is not read from
  // whichever watch happens to be open.
  const carFavoritesList = vi.fn().mockResolvedValue(opts.starred ?? []);
  // The spec sheet is a PAID endpoint, so the page must never call it on its
  // own: only a press reaches this stub.
  const carSpecs = vi.fn().mockResolvedValue({
    vin: 'V1',
    style: 'Lariat SuperCrew',
    baseMsrp: 45_000,
    seating: 5,
    equipment: ['drive: 4WD/4-Wheel Drive/4x4'],
    matched: ['Lariat'],
    source: 'NHTSA vPIC',
    note: 'adaptive cruise, CarPlay and seat material are factory OPTIONS',
  });
  // One car's Carfax report: carfax.com refuses a program, and that refusal is
  // what a row draws — so the stub is the refusal, not a report.
  const carCarfaxFetch = vi.fn().mockResolvedValue({
    vin: 'V1',
    url: 'https://www.carfax.com/VehicleHistory/p/Report.cfx?vin=V1',
    fetchedMs: 1,
    ok: false,
    status: 403,
    bytes: 770,
    file: null,
    note: 'carfax.com answered 403 — its report page needs JavaScript, so there is no copy to download; the link opens in a browser',
  });
  // The local model's read of one car. Stubbed with a real answer, because what
  // the page draws is the CLOSED scale the shell folded it onto, not prose.
  const carAnalysisRun = vi.fn().mockResolvedValue({    vin: 'V1',
    atMs: Date.now(),
    model: 'llama3.2:3b',
    price: 24_995,
    miles: 128_400,
    description: 'A heavy-duty pickup with the 6.2 V8 and the miles of a work truck.',
    value: { rating: 'fair', note: 'About the market for these miles.' },
    reliability: { rating: 'below', note: 'The mileage band is hard on wear items.' },
    runningCosts: 'Fuel will be the biggest cost.',
    checkBeforeBuying: ['Frame rust', 'Transmission service records'],
    questions: ['Any accidents?'],
    note: null,
  });
  // The PAID vehicle-history record (`about a dollar a report`) and the local
  // sticker copy: a press reaches these, and nothing else may.
  const carHistoryFetch = vi.fn().mockResolvedValue({
    vin: 'V1',
    provider: 'vinaudit',
    providerLabel: 'VinAudit (NMVTIS)',
    fetchedMs: 1,
    ok: true,
    status: 200,
    bytes: 4_096,
    file: '/data/car-history/V1.json',
    summary: ['1 title record', 'the answer carried no title brand record'],
    note: 'a VinAudit (NMVTIS) record is on this machine',
  });
  // The seller's own picture and the vision model's read of it. A press reaches
  // these; a pass stores the picture for free, so the page never has to.
  const carPhotoFetch = vi.fn().mockResolvedValue({
    vin: 'V1',
    url: 'https://cdn.example/a.jpg',
    fetchedMs: 1,
    bytes: 204_800,
    mime: 'image/jpeg',
    file: '/data/car-photos/V1.jpg',
    note: 'the seller’s picture is on this machine (200 KB)',
  });
  // The bytes: the FALLBACK for a shell that cannot build an asset URL (the
  // gateway serves the photo dir now, so a URL is the normal answer).
  const carPhotoData = vi.fn().mockResolvedValue('data:image/jpeg;base64,AAAA');
  // The documents a person BROUGHT — the CARFAX report they downloaded, the
  // window sticker, a brochure — and what the model derived from them. A press
  // or an opened panel reaches these; nothing else may.
  const carDocsGet = vi.fn().mockResolvedValue({
    vin: 'V1',
    docs: [
      {
        id: 'carfax-vehicle-history-report',
        name: 'CARFAX Vehicle History Report.pdf',
        kind: 'pdf',
        bytes: 1_400,
        file: '/data/car-docs/V1/a.pdf',
        addedMs: 1,
        source: 'folder',
        text: 'Crew Pickup | 5.7L V8 | VIN: 1C6SRFFT3PN554625',
        vinInText: true,
        note: null,
      },
    ],
    text: 'CARFAX Vehicle History Report.pdf\nCrew Pickup | 5.7L V8',
    readable: 1,
    note: null,
  });
  const carDocsAttach = vi.fn().mockResolvedValue({
    id: 'window-sticker',
    name: 'window-sticker.pdf',
    kind: 'pdf',
    bytes: 10,
    file: '/data/car-docs/V1/sticker.pdf',
    addedMs: 2,
    source: 'upload',
    text: 'Granite Crystal Metallic',
    vinInText: false,
    note: null,
  });
  // A DROPPED folder: every file is filed under the VIN its own text names, so
  // the answer can name a car that is not the row it was dropped on.
  const carDocsAttachMany = vi.fn().mockResolvedValue({
    dir: 'dropped files',
    scanned: 2,
    imported: [
      {
        id: 'carfax-other',
        name: 'CARFAX-other.pdf',
        kind: 'pdf',
        bytes: 900,
        file: '/data/car-docs/V2/carfax.pdf',
        vin: 'V2',
        addedMs: 3,
        source: 'upload',
        text: 'VIN: V2 Crew Cab',
        vinInText: true,
        note: null,
      },
    ],
    skipped: [
      {
        name: 'LonestarBrochure.pdf',
        reason: 'neither its text nor its name carries a 17-character VIN',
      },
    ],
    note: 'filed 1 file(s); 1 could not be placed',
  });
  // The whole table's derived facts in ONE read, so the columns are there
  // before anybody opens a panel.
  const carEnrichGetMany = vi.fn().mockResolvedValue([
    {
      vin: 'V1',
      atMs: 1,
      model: 'bonsai-2:latest',
      photos: 4,
      docs: 1,
      attributes: [
        {
          name: 'body_style',
          value: 'Crew Pickup',
          source: 'CARFAX report',
          confidence: 'stated',
          confirm: '',
        },
        {
          name: 'size_class',
          value: 'Full-size truck',
          source: 'VIN decode',
          confidence: 'inferred',
          confirm: 'the window sticker',
        },
        {
          name: 'feature',
          value: 'Adaptive cruise control',
          source: 'window sticker',
          confidence: 'stated',
          confirm: '',
        },
      ],
      checks: [
        {
          feature: 'adaptive cruise control',
          verdict: 'confirmed',
          evidence: 'picture 3, left spoke of the wheel',
          note: 'cruise buttons on the wheel',
        },
        {
          feature: 'leather seats',
          verdict: 'contradicted',
          evidence: 'picture 4, the rear bench',
          note: 'cloth with a visible weave',
        },
        { feature: 'sunroof', verdict: 'unclear', evidence: 'no picture of the roof', note: '' },
      ],
      summary: 'A crew-cab pickup.',
      caveat: 'The equipment is the sticker’s.',
      signature: 'x',
      note: null,
    },
  ]);
  const carDocsImport = vi.fn().mockResolvedValue({
    dir: 'C:/Users/me/Downloads',
    scanned: 24,
    imported: [],
    skipped: [
      {
        name: 'LonestarBrochure.pdf',
        reason: 'neither its text nor its name carries a 17-character VIN',
      },
    ],
    note: 'filed 19 document(s) under 14 car(s)',
  });
  const carDocsDelete = vi.fn().mockResolvedValue(true);
  const carEnrichGet = vi.fn().mockResolvedValue({
    vin: 'V1',
    atMs: 1,
    model: 'bonsai-2:latest',
    photos: 1,
    docs: 1,
    attributes: [],
    summary: '',
    caveat: '',
    signature: 'x',
    note: null,
  });
  const carEnrichRun = vi.fn().mockResolvedValue({
    vin: 'V1',
    atMs: Date.now(),
    model: 'bonsai-2:latest',
    photos: 1,
    docs: 1,
    attributes: [
      { name: 'cab', value: 'crew cab', source: 'window sticker', confidence: 'stated' },
      {
        name: 'feature',
        value: 'adaptive cruise control',
        source: 'window sticker',
        confidence: 'stated',
      },
      { name: 'transmission', value: 'automatic', source: 'CARFAX report', confidence: 'inferred' },
    ],
    summary: 'A crew-cab pickup.',
    caveat: 'The equipment is the sticker’s, not the listing’s.',
    signature: 'x',
    note: null,
  });
  const carPhotoFetchAll = vi.fn().mockResolvedValue([
    {
      vin: 'V1',
      url: 'https://cdn.example/V1.jpg',
      fetchedMs: 1,
      file: '/data/car-photos/V1.jpg',
      bytes: 3,
      note: null,
    },
    {
      vin: 'V1',
      url: 'https://cdn.example/V1-2.jpg',
      fetchedMs: 2,
      file: '/data/car-photos/V1-2.jpg',
      bytes: 3,
      note: null,
    },
  ]);
  const carVisionRun = vi.fn().mockResolvedValue({
    vin: 'V1',
    atMs: Date.now(),
    model: 'gemma3:4b',
    photo: '/data/car-photos/V1.jpg',
    bytes: 204_800,
    condition: { rating: 'fair', note: 'Even paint, some kerbed wheels.' },
    damage: { rating: 'minor', note: 'A scuff on the rear bumper.' },
    observations: ['White paint', 'Alloy wheels'],
    equipmentSeen: ['drive: 4WD/4-Wheel Drive/4x4'],
    caveat: 'One photo cannot show the other side or the interior.',
    note: null,
  });
  // The whole-list read: one press starts a drain in the shell, and the page
  // polls while it runs. The stub is "3 left, starting now".
  const carVisionBackfill = vi.fn().mockResolvedValue({
    running: true,
    done: 0,
    total: 3,
    atMs: 1,
    title: null,
  });
  const carVisionProgress = vi.fn().mockResolvedValue({
    running: false,
    done: 3,
    total: 3,
    atMs: 2,
    title: null,
  });
  const carCompare = vi.fn().mockResolvedValue({
    atMs: Date.now(),
    model: 'llama3.2:3b',
    vins: ['V1', 'V2'],
    pick: 'V2',
    why: 'The Frontier costs less to run and the truck’s miles are the risk.',
    tradeoffs: ['No service records either way'],
    note: null,
    cars: [
      {
        vin: 'V1',
        title: '2014 Ford F-250',
        price: 24_995,
        miles: 128_400,
        sheet: 'body: Pickup',
        value: { rating: 'fair', note: '' },
        reliability: { rating: 'average', note: '' },
        history: null,
        photo: null,
      },
      {
        vin: 'V2',
        title: '2006 Nissan Frontier',
        price: 11_995,
        miles: 151_000,
        sheet: null,
        value: null,
        reliability: null,
        history: null,
        photo: null,
      },
    ],
  });
  const mediaFileUrl = vi
    .fn()
    .mockResolvedValue('http://127.0.0.1:8780/__lan/asset/%2Fdata%2Fcar-sticker%2FV1.pdf');
  const openInAppBrowser = vi.fn().mockResolvedValue(true);
  const openExternal = vi.fn().mockResolvedValue(true);
  TestBed.configureTestingModule({
    imports: [CarShopperComponent],
    providers: [
      // The fact sort is stored per profile, so the page reads the active one.
      { provide: ProfileService, useValue: { activeProfileId: () => 'profile-1' } },
      {
        provide: NativeBridgeService,
        useValue: {
          isNative: true,
          carKeyGet,
          // The PAID history key: its own setting, its own row.
          carHistoryKeyGet: vi.fn().mockResolvedValue({ configured: false, provider: 'vinaudit', providers: [] }),
          carHistoryKeySet: vi.fn().mockResolvedValue(true),
          carSavedList,
          carVpicMakes,
          carVpicModels,
          carSearch,
          carWatchList,
          carWatchSave,
          carWatchRun,
          carWatchListings,
          carWatchAck,
          carWatchDelete,
          carWatchReapply,
          carFavoriteSet,
          carFavoritesList,
          carSpecs,
          carCarfaxFetch,
          carAnalysisRun,
          carHistoryFetch,
          carPhotoFetch,
          carPhotoData,
          carVisionRun,
          carVisionBackfill,
          carVisionProgress,
          carPhotoFetchAll,
          carDocsGet,
          carDocsAttach,
          carDocsAttachMany,
          carDocsImport,
          carDocsDelete,
          carEnrichGet,
          carEnrichGetMany,
          carEnrichRun,
          carEnrichRunning: vi.fn().mockResolvedValue(false),
          carCompare,
          mediaFileUrl,
          openInAppBrowser,
          openExternal,
          lastCarWatchError: null,
          lastCarSpecsError: null,
          lastCarAnalysisError: null,
          lastCarHistoryError: null,
          lastCarPhotoError: null,
          lastCarVisionError: null,
          lastCarDocsError: null,
          lastCarCompareError: null,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(CarShopperComponent);
  return {
    fixture,
    component: fixture.componentInstance,
    carVpicModels,
    carSearch,
    carWatchSave,
    carWatchRun,
    carWatchListings,
    carWatchAck,
    carWatchReapply,
    carFavoriteSet,
    carFavoritesList,
    carSpecs,
    carCarfaxFetch,
    carAnalysisRun,
    carHistoryFetch,
    carPhotoFetch,
    carPhotoData,
    carVisionRun,
    carVisionBackfill,
    carVisionProgress,
    carPhotoFetchAll,
    carDocsGet,
    carDocsAttach,
    carDocsAttachMany,
    carDocsImport,
    carDocsDelete,
    carEnrichGet,
    carEnrichGetMany,
    carEnrichRun,
    carCompare,
    mediaFileUrl,
    openInAppBrowser,
    openExternal,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The whole list, from one press.
 *
 * The drain is minutes of vision turns in the shell, so the page states the
 * size of the job at once and polls while it runs. A second press while one is
 * running must not start another — the shell guards it too, and the page says
 * what is happening instead of stacking work on a busy model.
 */
describe('CarShopperComponent picture drain', () => {
  it('starts one whole-list read and says how far it has got', async () => {
    const { component, carVisionBackfill } = makeComponent();

    await component.readEveryPhoto();

    expect(carVisionBackfill).toHaveBeenCalledTimes(1);
    expect(component.visionDrain).toEqual(expect.objectContaining({ running: true, total: 3 }));
    expect(
      component.visionDrainWords({
        running: true,
        done: 1,
        total: 3,
        atMs: 1,
        title: '2014 Ford F-250',
      }),
    ).toContain('reading picture 2 of 3');
    expect(
      component.visionDrainWords({ running: false, done: 3, total: 3, atMs: 1, title: null }),
    ).toBe('read 3 of 3 pictures');
    // Nothing left is the honest answer, not an error.
    expect(
      component.visionDrainWords({ running: false, done: 0, total: 0, atMs: 1, title: null }),
    ).toContain('nothing left to read');

    await component.readEveryPhoto();
    expect(carVisionBackfill).toHaveBeenCalledTimes(1);
    component.ngOnDestroy();
  });

  it('saves the paid history key from the car page and says what is missing', async () => {
    const { component } = makeComponent();
    component.historyDraft = '  vinaudit-123  ';

    await component.saveHistoryKey();

    expect(component.historyKeySet).toBe(true);
    expect(component.historyDraft).toBe('');

    // An empty box is a sentence, not a silent no-op.
    await component.saveHistoryKey();
    expect(component.historyNote).toContain('Paste the VinAudit key');
  });

  it('draws every kept picture from one URL each, not from per-row bytes', async () => {
    const { component, mediaFileUrl, carPhotoData } = makeComponent();

    await (
      component as unknown as {
        resolvePhoto: (vin: string, file: string) => Promise<void>;
      }
    ).resolvePhoto('V1', '/data/car-photos/V1.jpg');

    // The gateway serves the photo dir, so a URL streams the whole image in ONE
    // response. The bytes cost ~270 KB of chunked invokes per car, which is how
    // the URL is what the live page asks for first (see the eager-paint test).
    expect(mediaFileUrl).toHaveBeenCalledWith('/data/car-photos/V1.jpg');
    expect(component.photoUrls['V1']).toContain('/__lan/asset/');
    expect(carPhotoData).not.toHaveBeenCalled();
  });

  it('falls back to the bytes when a shell cannot build an asset URL', async () => {
    const { component, mediaFileUrl, carPhotoData } = makeComponent();
    (mediaFileUrl as unknown as { mockResolvedValueOnce(v: string | null): void })
      .mockResolvedValueOnce(null);

    await (
      component as unknown as {
        resolvePhoto: (vin: string, file: string) => Promise<void>;
      }
    ).resolvePhoto('V1', '/data/car-photos/V1.jpg');

    expect(carPhotoData).toHaveBeenCalledWith('V1');
    expect(component.photoUrls['V1']).toBe('data:image/jpeg;base64,AAAA');
  });

  it('draws nothing when neither answer names a picture', async () => {
    const { component, mediaFileUrl, carPhotoData } = makeComponent();
    (mediaFileUrl as unknown as { mockResolvedValueOnce(v: string | null): void })
      .mockResolvedValueOnce(null);
    (carPhotoData as unknown as { mockResolvedValueOnce(v: string | null): void })
      .mockResolvedValueOnce(null);

    await (
      component as unknown as {
        resolvePhoto: (vin: string, file: string) => Promise<void>;
      }
    ).resolvePhoto('V1', '/data/car-photos/V1.jpg');

    expect(component.photoUrls['V1']).toBeUndefined();
  });
});

describe('CarShopperComponent form', () => {
  it('offers vPIC’s makes and the models of the picked one as dropdowns', async () => {
    const { fixture, component, carVpicModels } = makeComponent({
      makes: ['Honda', 'Toyota'],
      models: ['Accord', 'Civic'],
    });
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const make = element.querySelector('select[name="make"]') as HTMLSelectElement | null;
    expect(make, 'a make list becomes a dropdown').toBeTruthy();
    // The empty option is the way to widen the search again.
    expect(make!.options).toHaveLength(3);
    expect(make!.options[1].textContent?.trim()).toBe('Honda');

    component.make = 'Honda';
    await component.onMakeChange();
    fixture.detectChanges();

    expect(carVpicModels).toHaveBeenCalledWith('Honda', null);
    const model = element.querySelector('select[name="model"]') as HTMLSelectElement | null;
    expect(model, 'a model list becomes a dropdown').toBeTruthy();
    const models = Array.from(model!.options).map((option) => option.textContent?.trim());
    expect(models).toEqual(['Any model', 'Accord', 'Civic']);
  });

  it('keeps Make and Model as typed fields when vPIC has no list', async () => {
    const { fixture, component, carSearch } = makeComponent({ makes: [], models: [] });
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('select[name="make"]')).toBeNull();
    const make = element.querySelector('input[name="make"]') as HTMLInputElement;
    expect(make, 'with no list the field is still usable').toBeTruthy();
    make.value = 'Chevy';
    make.dispatchEvent(new Event('input'));
    await flush();

    await component.search();
    expect(carSearch).toHaveBeenCalledWith(
      expect.objectContaining({ make: 'Chevy', model: null }),
    );
  });

  it('drops a model the newly picked make does not offer', async () => {
    const { component } = makeComponent({ makes: ['Honda', 'Toyota'], models: ['Camry'] });
    component.model = 'Civic';
    component.make = 'Toyota';
    component.yearMax = 2020;
    component.yearMin = 2018;

    await component.onMakeChange();

    expect(component.model, 'a select cannot hold a value it stopped offering').toBe('');
    // The newer year decides the list: a 2018 Camry and a 2020 Camry differ.
    expect(component.years).toContain(2020);
    expect(component.states).toContain('AZ');
  });

  it('asks vPIC for the models of the newer year the person picked', async () => {
    const { component, carVpicModels } = makeComponent({ makes: ['Honda'], models: ['Accord'] });
    component.make = 'Honda';
    component.yearMin = 2016;
    component.yearMax = 2021;

    await component.onMakeChange();

    expect(carVpicModels).toHaveBeenCalledWith('Honda', 2021);
  });
});

/**
 * The criteria TrueCar offers and this page has to be honest about.
 *
 * Equipment (adaptive cruise, CarPlay, premium seats) rides the TRIM, because
 * the listings data carries no equipment list, so the trim filter is what can
 * answer it. Accidents are a fact on each listing's own history, applied to the
 * answer rather than the request — and an unreported car is never "clean".
 */
describe('CarShopperComponent criteria', () => {
  it('asks for a trim and an accident-free history in the query Search sends', async () => {
    const { component, carSearch } = makeComponent();
    component.trim = 'Lariat, Limited';
    component.noAccidents = true;

    await component.search();

    expect(carSearch).toHaveBeenCalledWith(
      expect.objectContaining({ trim: 'Lariat, Limited', noAccidents: true }),
    );
  });

  it('never calls a listing with no report clean', () => {
    const { component } = makeComponent();
    const blank = { accidents: null, accidentCount: null, ownerCount: null, oneOwner: null };
    expect(component.history(blank as never)).toContain('not reported');
    expect(component.history({ accidents: false, ownerCount: 2 } as never)).toBe(
      'no accidents reported · 2 owners',
    );
    expect(component.history({ accidents: true, accidentCount: 1 } as never)).toBe(
      '1 accident reported',
    );
  });
});

/**
 * A watch is the form plus a clock: the criteria a person set become a query
 * the shell keeps asking, so the two must be the SAME query the Search button
 * would send — a radius that reaches one and not the other is a watch that
 * quietly looks at the wrong cars.
 */
describe('CarShopperComponent watches', () => {
  it('brings back the fact this profile was sorting by, and only that profile', () => {
    localStorage.removeItem('thedorey.car.factSort');
    const { component } = makeComponent();
    component.pickFactSort('crew cab');
    expect(component.factSort).toBe('crew cab');

    // A reload is a NEW instance off the same module: init brings the question
    // back. (A second makeComponent would re-configure an instantiated module.)
    const reloaded = TestBed.createComponent(CarShopperComponent).componentInstance;
    reloaded.ngOnInit();
    expect(reloaded.factSort, 'the press outlives the page').toBe('crew cab');

    // Two drivers, two questions: the other profile starts clean rather than
    // inheriting a filter somebody else chose.
    const asOther = reloaded as unknown as { profiles: { activeProfileId(): string } };
    asOther.profiles = { activeProfileId: () => 'profile-2' };
    reloaded.factSort = '';
    reloaded.ngOnInit();
    expect(reloaded.factSort).toBe('');

    // Clearing forgets it for this profile, and nothing else is disturbed.
    asOther.profiles = { activeProfileId: () => 'profile-1' };
    reloaded.pickFactSort('');
    reloaded.ngOnInit();
    expect(reloaded.factSort).toBe('');
  });

  it('watches the form exactly as the search would ask it', async () => {
    const { component, carWatchSave } = makeComponent({ makes: ['Honda'], models: ['CR-V'] });
    component.make = 'Honda';
    component.model = 'CR-V';
    component.zip = '85032';
    component.distance = 50;
    component.bodyStyle = 'SUV';
    component.drivetrain = 'AWD';
    component.fuel = 'Hybrid';
    component.priceMax = 30_000;

    await component.watchThisSearch();

    expect(carWatchSave).toHaveBeenCalledWith(
      expect.objectContaining({
        make: 'Honda',
        model: 'CR-V',
        zip: '85032',
        distance: 50,
        bodyStyle: 'SUV',
        drivetrain: 'AWD',
        fuel: 'Hybrid',
        priceMax: 30_000,
      }),
      null,
    );
    expect(component.watches.map((row) => row.id)).toEqual([7]);
    expect(component.watchNotice).toContain('Watching');
  });

  it('says what a check found and what is still unannounced when marked seen', async () => {
    const { component, carWatchRun, carWatchAck } = makeComponent({
      run: [
        {
          watchId: 7,
          label: 'Honda SUV',
          newListings: [{ vin: 'V1', title: '2021 Honda CR-V' }],
          seen: 4,
          gone: 1,
          total: 40,
          callsToday: 3,
          dailyCap: 25,
          note: null,
        },
      ],
    });
    const watch = {
      id: 7,
      label: 'Honda SUV',
      query: {},
      queryText: 'Honda suv',
      enabled: true,
      createdMs: 1,
      lastRunMs: 0,
      lastError: null,
      newCount: 1,
      listingCount: 4,
    };
    component.watches = [watch];

    await component.runWatch(watch);
    // No depth asked for: the shell walks to the watch's own ceiling.
    expect(carWatchRun).toHaveBeenCalledWith(7);
    expect(component.watchNotice).toBe('looked at 4 car(s) · 1 new · 1 gone');

    await component.markWatchSeen(watch);
    expect(carWatchAck).toHaveBeenCalledWith(7);
    expect(component.watchNotice).toContain('nothing unannounced');
  });

  it('says a watch could not be listed on a shell without the command', async () => {
    const { component } = makeComponent();
    (component as unknown as { bridge: { carWatchList: () => Promise<null> } }).bridge = {
      carWatchList: async () => null,
    } as never;

    await component.loadWatches();

    expect(component.watchesKnown, 'an empty list would be a claim nobody read').toBe(false);
  });

  it('re-checks the cars already stored, so a criterion added today applies to them', async () => {
    const { component, carWatchReapply } = makeComponent();
    component.watches = [
      {
        id: 7,
        label: 'Truck',
        query: {},
        queryText: 'truck',
        enabled: true,
        createdMs: 1,
        lastRunMs: 0,
        lastError: null,
        newCount: 0,
        listingCount: 4,
      },
    ];

    await component.reapplyWatch(component.watches[0]);

    expect(carWatchReapply).toHaveBeenCalledWith(7);
    expect(component.watchNotice).toContain('1 kept car(s) dropped');
    expect(component.watchNotice).toContain('3 left');
  });

  it('only looks a car’s equipment up when it is asked to', async () => {
    const { component, carSpecs } = makeComponent();
    component.trim = 'Lariat';
    expect(carSpecs, 'a list must not spend a paid lookup').not.toHaveBeenCalled();

    await component.checkSpecs({ vin: 'V1' } as never);

    // The FIRST press is the free VIN decode; only the second spends a call.
    expect(carSpecs).toHaveBeenCalledWith('V1', ['Lariat'], false);
    expect(component.specs['V1'].matched).toEqual(['Lariat']);

    await component.checkSpecs({ vin: 'V1' } as never, true);
    expect(carSpecs).toHaveBeenLastCalledWith('V1', ['Lariat'], true);
  });

  it("draws a car's specs from the decode the pass already fetched", () => {
    const { component } = makeComponent();
    const row = {
      listing: { vin: 'V1' },
      specs: {
        vin: 'V1',
        title: '2014 Ford F-250 Lariat',
        seats: 5,
        facts: [
          'body: Pickup',
          'drive: 4WD/4-Wheel Drive/4x4',
          'cylinders: 8',
          'engine litres: 6.2',
          'horsepower: 383',
        ],
        note: null,
      },
    };
    // Free, stored facts: no press and no request is behind this line.
    expect(component.specLine(row as never)).toBe('6.2L 8-cyl · 383 hp · 4WD · Pickup');
    expect(component.specLine({ listing: { vin: 'V2' } } as never)).toBe('');
  });

  it('records what carfax.com answered, so the row can say saved or refused', async () => {
    const { component, carCarfaxFetch } = makeComponent();
    const item: { listing: { vin: string; title: string; carfaxUrl: string }; carfax: { ok: boolean } | null } = {
      listing: { vin: 'V1', title: '2014 Ford F-250', carfaxUrl: 'https://www.carfax.com/x' },
      carfax: null,
    };
    await component.fetchCarfax(item as never);
    expect(carCarfaxFetch).toHaveBeenCalledWith('V1', 'https://www.carfax.com/x');
    expect(item.carfax?.ok).toBe(false);
    expect(component.watchNotice).toContain('403');
  });

  const truckWatch = {
    id: 1,
    label: 'Truck under $30k',
    query: {},
    queryText: 'truck under $30,000',
    enabled: true,
    createdMs: 1,
    lastRunMs: 2,
    lastError: null,
    newCount: 0,
    listingCount: 1,
  };

  function storedTruck() {
    return {
      listing: { vin: 'V1', title: '2014 Ford F-250 Lariat', price: 24_995, miles: 128_400 },
      firstSeenMs: 1,
      lastSeenMs: 2,
      priceChangedMs: null,
      notified: true,
      goneMs: null,
      specs: {
        vin: 'V1',
        title: '2014 FORD F-250 Lariat',
        seats: 5,
        facts: [
          'body: Pickup',
          'drive: 4WD/4-Wheel Drive/4x4',
          'engine litres: 6.2',
          'horsepower: 383',
        ],
        note: null,
      },
      carfax: null,
      analysis: null,
    };
  }

  /** The build sheet is already on the row, so opening it costs no request — and
   *  one car at a time keeps the table a table. */
  it('opens every fact the decode gave under one row, and closes it again', () => {
    const item = storedTruck();
    const { fixture, component } = makeComponent({ watches: [truckWatch], stored: [item] });
    // Everything the template needs is in place BEFORE the first pass, so the
    // row is what is under test rather than the order the page's reads land in.
    component.watchesKnown = true;
    component.watches = [truckWatch as never];
    component.openWatchId = truckWatch.id;
    component.watchListings = [item as never];

    // The toggle is a field; the panel is what the template has to prove.
    component.toggleDetail(item as never);
    expect(component.openDetailVin).toBe('V1');
    component.toggleDetail(item as never);
    expect(component.openDetailVin).toBeNull();
    component.toggleDetail(item as never);

    fixture.detectChanges();
    const detail = fixture.nativeElement.querySelector('.watch-table__detail') as HTMLElement | null;
    expect(detail?.textContent).toContain('engine litres: 6.2');
    expect(detail?.textContent).toContain('horsepower: 383');
    expect(detail?.textContent).toContain('drive: 4WD/4-Wheel Drive/4x4');
    expect(detail?.textContent).toContain('2014 FORD F-250 Lariat');
  });

  /** Every row asks for its picture on the FIRST paint: a lazy image below the
   *  fold is a blank cell until the browser gets round to it, and a blank cell
   *  reads as a missing photo (bench: 9 of 23 drawn at the top of the page, 23
   *  of 23 once the wheel moved). */
  it('asks for every picture on the first paint, not when a row is scrolled to', () => {
    const item = storedTruck();
    const { fixture, component } = makeComponent({ watches: [truckWatch], stored: [item] });
    component.watchesKnown = true;
    component.watches = [truckWatch as never];
    component.openWatchId = truckWatch.id;
    component.watchListings = [item as never];
    component.photoUrls = { V1: 'http://127.0.0.1:8780/__lan/asset/%2Fdata%2Fcar-photos%2FV1.jpg' };

    fixture.detectChanges();
    const imgs = [...(fixture.nativeElement as HTMLElement).querySelectorAll('img.watch-table__thumb')];
    expect(imgs.length, 'the kept picture is a real <img>, not a placeholder').toBe(1);
    expect(imgs[0].getAttribute('loading'), 'a lazy picture is a blank cell until scrolled').toBeNull();
  });

  /** A press asks the model about the facts already held (no Auto.dev lookup),
   *  and what appears is the CLOSED scale, not the model's paragraph. */
  it('asks the local model and draws its two judgements', async () => {
    const item = storedTruck();
    const { fixture, component, carAnalysisRun } = makeComponent({
      watches: [truckWatch],
      stored: [item],
    });
    component.watchesKnown = true;
    component.watches = [truckWatch as never];
    component.openWatchId = truckWatch.id;
    component.watchListings = [item as never];
    component.openDetailVin = 'V1';
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Ask the local model');

    await component.analyse(item as never);
    fixture.detectChanges();

    expect(carAnalysisRun).toHaveBeenCalledWith('V1');
    expect(component.watchNotice).toContain('fairly priced');
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('fairly priced');
    expect(text).toContain('likely below average');
    expect(text).toContain('Frame rust');
    expect(text).toContain('Ask the seller');

    // The tone comes from the scale, so a word the model chose cannot grey out
    // a good verdict or brighten a bad one.
    expect(component.verdictTone('fair')).toBe('warn');
    expect(component.verdictTone('below')).toBe('bad');
    expect(component.verdictTone('great')).toBe('good');
    expect(component.valueWord('nonsense')).toBe('price unclear');
  });
});

/**
 * The three things a row must not lie about: a price that is really a payment,
 * a paid report nobody bought yet, and a factory label that is already ON this
 * machine. Each one is a claim a listing makes that the app has to correct.
 */
describe('CarShopperComponent Facebook', () => {
  /** A status as the shell answers it, with the fields the page reads. */
  function fb(partial: Partial<FacebookStatus> = {}): FacebookStatus {
    return {
      configured: true,
      signedIn: false,
      account: null,
      expiresAtMs: null,
      expired: false,
      scopes: [],
      redirectUri: 'https://localhost:8743/facebook/callback',
      marketplaceNote: 'Facebook does not let an app read Marketplace listings.',
      note: null,
      ...partial,
    };
  }

  const ACCOUNT = { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null };

  /** A bridge with only the Facebook half, plus whatever the test needs: the
   *  component reaches the shell through this one object. */
  function withBridge(component: CarShopperComponent, bridge: Record<string, unknown>): void {
    (component as unknown as { bridge: unknown }).bridge = {
      lastFacebookError: null,
      ...bridge,
    } as never;
  }

  it('takes the name, picture and expiry from Meta when it still answers', async () => {
    const { component } = makeComponent();
    const verify = vi.fn().mockResolvedValue(
      fb({
        signedIn: true,
        account: { ...ACCOUNT, pictureUrl: 'https://platform-lookaside.fbsbx.com/x?ext=1' },
        expiresAtMs: Date.now() + 40 * 86_400_000,
        scopes: ['public_profile'],
      }),
    );
    withBridge(component, { facebookVerify: verify });

    await component.verifyFacebook();

    expect(verify).toHaveBeenCalledTimes(1);
    // The button must not stay disabled after one press, however it answered.
    expect(component.facebookVerifying).toBe(false);
    expect(component.facebook?.signedIn).toBe(true);
    // The look-aside picture is RE-SIGNED on every check, so the page takes the
    // URL from Meta's answer rather than keeping the one it had.
    expect(component.facebook?.account?.pictureUrl).toContain('ext=1');
    expect(component.facebook?.expiresAtMs).toBeGreaterThan(Date.now());
    expect(component.facebookNote).toContain('still answers for TheDorey contributors');
  });

  it('says the token was DROPPED when Meta refuses it, and keeps the name', async () => {
    const { component } = makeComponent();
    withBridge(component, {
      facebookVerify: vi.fn().mockResolvedValue(fb({ expired: true, account: ACCOUNT })),
    });

    await component.verifyFacebook();

    // The shell pruned the token the moment Meta refused it, so "signed in,
    // still checking" is the one thing the page must not say.
    expect(component.facebook?.signedIn).toBe(false);
    expect(component.facebook?.expired).toBe(true);
    expect(component.facebookNote).toContain('dropped');
    expect(component.facebookNote).toContain('TheDorey contributors');
  });

  it('keeps "this build cannot check" apart from "nobody is signed in"', async () => {
    const { component } = makeComponent();
    withBridge(component, {
      facebookVerify: vi.fn().mockResolvedValue(null),
      facebookStatus: vi.fn().mockResolvedValue(fb()),
      lastFacebookError: 'the host refused it',
    });

    await component.verifyFacebook();

    // The shell's own reason, not a page-local guess, and no invented state: a
    // check that could not run says nothing about whether the token works.
    expect(component.facebookNote).toBe('the host refused it');
    expect(component.facebookKnown).toBe(true);
    expect(component.facebook?.signedIn).toBe(false);
    expect(component.facebookVerifying).toBe(false);
  });

  it('reports a shell without the command instead of "nobody signed in"', async () => {
    const { component } = makeComponent();
    withBridge(component, { facebookStatus: vi.fn().mockResolvedValue(null) });

    await component.refreshFacebook();

    // The template draws "this build cannot report a sign-in" off this flag;
    // an empty status here would render as a claim nobody could have made.
    expect(component.facebookKnown).toBe(false);
    expect(component.facebook).toBeNull();
  });
});

describe('CarShopperComponent honesty', () => {
  it('flags a listing whose price cannot be a purchase price', () => {
    const { component } = makeComponent();
    // The bench's own listing: $399 beside 17,622 miles (a lease payment).
    expect(component.priceSuspect({ price: 399 })).toBe(true);
    expect(component.priceNote({ price: 399 })).toContain('$399');
    expect(component.priceNote({ price: 399 })).toContain('monthly payment');
    // A real price, and "not listed", are neither of them a payment.
    expect(component.priceSuspect({ price: 24_995 })).toBe(false);
    expect(component.priceNote({ price: 24_995 })).toBeNull();
    expect(component.priceSuspect({ price: null })).toBe(false);
    expect(component.priceNote({ price: null })).toBeNull();
  });

  it('buys one history record and draws the facts it holds', async () => {
    const { component, carHistoryFetch } = makeComponent();
    const item = {
      listing: { vin: 'V1', title: '2014 Ford F-250' },
      firstSeenMs: 1,
      lastSeenMs: 2,
      priceChangedMs: null,
      notified: false,
      goneMs: null,
      history: null as unknown,
    };

    await component.fetchHistory(item as never);

    expect(carHistoryFetch).toHaveBeenCalledWith('V1');
    expect((item.history as { ok: boolean }).ok).toBe(true);
    expect(component.watchNotice).toContain('VinAudit (NMVTIS)');
    expect(component.watchNotice).toContain('1 title record');
  });

  it('opens the label saved on this machine, not the remote link', async () => {
    const { component, mediaFileUrl, openInAppBrowser, openExternal } = makeComponent();
    const item = {
      listing: { vin: 'V1', title: '2014 Ford F-250' },
      sticker: {
        vin: 'V1',
        fetchedMs: 1,
        saved: true,
        supported: true,
        bytes: 232_560,
        file: '/data/car-sticker/V1.pdf',
        url: 'https://windowsticker.org/api/sticker/V1',
        paint: 'SAGE GRAY',
        note: 'the original factory label is on this machine',
      },
    };

    await component.openSticker(item as never);

    expect(mediaFileUrl).toHaveBeenCalledWith('/data/car-sticker/V1.pdf');
    expect(openInAppBrowser).toHaveBeenCalledWith(
      'http://127.0.0.1:8780/__lan/asset/%2Fdata%2Fcar-sticker%2FV1.pdf',
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to the tab’s own browser, and to the remote label, when it must', async () => {
    const { component, mediaFileUrl, openInAppBrowser, openExternal } = makeComponent();
    // A LAN tab (or an older shell): no in-app window, so the tab opens it —
    // still the LOCAL copy, which is the point of keeping one.
    openInAppBrowser.mockResolvedValue(false);
    const saved = {
      listing: { vin: 'V1' },
      sticker: { vin: 'V1', file: '/data/car-sticker/V1.pdf', url: 'https://windowsticker.org/x' },
    };
    await component.openSticker(saved as never);
    expect(openExternal).toHaveBeenCalledWith(
      'http://127.0.0.1:8780/__lan/asset/%2Fdata%2Fcar-sticker%2FV1.pdf',
    );

    // A car whose copy never landed: the remote URL is all there is.
    mediaFileUrl.mockResolvedValue(null);
    const remote = {
      listing: { vin: 'V2' },
      sticker: { vin: 'V2', file: null, url: 'https://windowsticker.org/api/sticker/V2' },
    };
    await component.openSticker(remote as never);
    expect(openExternal).toHaveBeenLastCalledWith('https://windowsticker.org/api/sticker/V2');
  });
});

describe('CarShopperComponent photos and comparisons', () => {
  /** A stored car, as the page draws it. */
  function watched(vin: string, title: string) {
    return {
      listing: {
        vin,
        title,
        price: null,
        miles: null,
        photoUrl: 'https://cdn.example/' + vin + '.jpg',
      },
      firstSeenMs: 1,
      lastSeenMs: 2,
      priceChangedMs: null,
      notified: false,
      goneMs: null,
      photo: null as unknown,
      vision: null as unknown,
    };
  }

  it('keeps the seller’s picture and draws the vision read of it', async () => {
    const { component, carPhotoFetch, mediaFileUrl, carVisionRun } = makeComponent();
    const item = watched('V1', '2014 Ford F-250');

    await component.fetchPhoto(item as never);
    await flush();

    // Free, and the URL is the LISTING's — nothing gets invented here.
    expect(carPhotoFetch).toHaveBeenCalledWith('V1', 'https://cdn.example/V1.jpg');
    expect((item.photo as { file: string }).file).toBe('/data/car-photos/V1.jpg');
    // Drawn from a URL the gateway serves: one streamed response per picture.
    expect(mediaFileUrl).toHaveBeenCalledWith('/data/car-photos/V1.jpg');
    expect(component.photoUrls['V1']).toContain('/__lan/asset/');

    await component.readPhoto(item as never);
    expect(carVisionRun).toHaveBeenCalledWith('V1');
    const read = item.vision as { condition: { rating: string }; damage: { rating: string } };
    expect(read.condition.rating).toBe('fair');
    // The page words the SEALED scales, so the chip never depends on prose.
    expect(component.conditionWord('fair')).toBe('fairly used');
    expect(component.damageWord('minor')).toBe('minor wear visible');
    expect(component.damageWord('none')).toBe('no visible damage');
    expect(component.visionTone('visible')).toBe('bad');
    expect(component.visionTone('none')).toBe('good');
    expect(component.watchNotice).toContain('fairly used');
  });

  it('compares exactly the cars picked, and never more than three', async () => {
    const { component, carCompare } = makeComponent();
    component.toggleCompare('V1');
    component.toggleCompare('V2');
    expect(component.isCompared('V1')).toBe(true);

    await component.runCompare();
    expect(carCompare).toHaveBeenCalledWith(['V1', 'V2']);
    const verdict = component.comparison!;
    // The pick is a VIN, and the page names the CAR — a shell that could not
    // fold the pick onto the set answers null and reads "no clear pick".
    expect(component.comparedTitle(verdict)).toBe('2006 Nissan Frontier');
    expect(component.comparedTitle({ ...verdict, pick: null })).toBe('no clear pick');

    // A third car fits; a fourth is refused with a sentence, not dropped.
    component.toggleCompare('V3');
    component.toggleCompare('V4');
    expect(component.compareVins).toEqual(['V1', 'V2', 'V3']);
    expect(component.watchNotice).toContain('Three cars');

    // Unpicking a car the answer was about drops the comparison: it no longer
    // describes the set on screen.
    component.toggleCompare('V2');
    expect(component.comparison).toBeNull();
    component.clearCompare();
    expect(component.compareVins).toEqual([]);
  });

  it('says a build sheet has not been fetched instead of reading like a failure', async () => {
    const watch = {
      id: 3,
      label: 'Trucks',
      query: {},
      queryText: 'Trucks',
      enabled: true,
      createdMs: 1,
      lastRunMs: 1,
      lastError: null,
      newCount: 0,
      listingCount: 1,
    };
    const { component, fixture } = makeComponent({ watches: [watch], stored: [watched('V1', '2014 Ford F-250')] });
    fixture.detectChanges();
    await flush();
    await component.openWatched(watch as never);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('build sheet: not fetched yet');
    expect(component.specsError['V1']).toBeUndefined();
  });
});

/**
 * The evidence a person BRINGS: the CARFAX report they downloaded, the window
 * sticker, a brochure — and the folder they all sit in.
 *
 * Three facts are load-bearing and none is visible from the Rust side. A car's
 * panel READS when it is opened and never on a render (the table holds dozens of
 * cars). A skipped file is NAMED with its reason, because a real Downloads
 * folder holds brochures that name no VIN. And a derived fact is drawn with its
 * source and its `stated`/`inferred` split, so a sticker's option and a model's
 * guess never look alike.
 */
describe('CarShopperComponent documents and evidence', () => {
  function car(vin: string, title: string) {
    return {
      listing: {
        vin,
        title,
        price: null,
        miles: null,
        photoUrl: 'https://cdn.example/' + vin + '.jpg',
        images: ['https://cdn.example/' + vin + '.jpg', 'https://cdn.example/' + vin + '-2.jpg'],
      },
      firstSeenMs: 1,
      lastSeenMs: 2,
      priceChangedMs: null,
      notified: false,
      goneMs: null,
      photo: null as unknown,
      vision: null as unknown,
      docs: null as unknown,
      enrich: null as unknown,
    };
  }

  /** A stored car with the listing fields a column sorts on. `car()` leaves
   *  them null, which is the state a listing that never said them is in. */
  function priced(
    vin: string,
    fields: { price?: number | null; miles?: number | null },
  ) {
    const item = car(vin, `Truck ${vin}`);
    Object.assign(item.listing, fields);
    return item;
  }

  const open = { target: { open: true } } as unknown as Event;
  const shut = { target: { open: false } } as unknown as Event;

  it('reads a car’s documents when its panel opens, and not before', async () => {
    const { component, carDocsGet, carEnrichGet } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');

    expect(carDocsGet).not.toHaveBeenCalled();
    // A closing toggle on a panel nobody opened must not read anything.
    component.onDocsToggle(item as never, shut);
    await flush();
    expect(carDocsGet).not.toHaveBeenCalled();

    component.onDocsToggle(item as never, open);
    await flush();
    await flush();

    expect(carDocsGet).toHaveBeenCalledWith('V1');
    expect(carEnrichGet).toHaveBeenCalledWith('V1');
    const set = component.docsByVin['V1'];
    expect(set.docs.length).toBe(1);
    // The text is what the page shows, because no webview renders a PDF.
    expect(set.docs[0].text).toContain('Crew Pickup');
    expect(set.docs[0].vinInText).toBe(true);
    expect(set.readable).toBe(1);
    expect((item.docs as { docs: unknown[] }).docs.length).toBe(1);

    // A second open is the same read, not another IPC.
    component.onDocsToggle(item as never, open);
    await flush();
    expect(carDocsGet).toHaveBeenCalledTimes(1);
    component.ngOnDestroy();
  });

  it('names the file a folder scan could not place instead of dropping it', async () => {
    const { component, carDocsImport } = makeComponent();

    await component.importDocs('  C:/Users/me/Downloads  ');

    expect(carDocsImport).toHaveBeenCalledWith('C:/Users/me/Downloads');
    expect(component.importDir).toBe('C:/Users/me/Downloads');
    expect(component.importSkipped).toEqual([
      {
        name: 'LonestarBrochure.pdf',
        reason: 'neither its text nor its name carries a 17-character VIN',
      },
    ]);
    expect(component.watchNotice).toContain('filed 19 document(s)');
    expect(component.watchNotice).toContain('1 skipped');

    // An empty box is nothing at all, never a scan of the working directory.
    carDocsImport.mockClear();
    await component.importDocs('   ');
    expect(carDocsImport).not.toHaveBeenCalled();
  });

  it('files the bytes the PAGE read, so a LAN tab may attach a report too', async () => {
    const { component, carDocsAttach, carDocsGet } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');
    const file = new File(['%PDF-1.4 sticker'], 'window-sticker.pdf', { type: 'application/pdf' });
    const input = { files: [file], value: 'C:\fakepath\window-sticker.pdf' };

    await component.onDocsPicked(item as never, { target: input } as unknown as Event);

    expect(carDocsAttach).toHaveBeenCalledWith(
      'V1',
      'window-sticker.pdf',
      expect.stringContaining('base64,'),
    );
    // The panel re-reads, so what is drawn is the shell's list rather than what
    // the page hoped it filed.
    expect(carDocsGet).toHaveBeenCalledWith('V1');
    expect(input.value).toBe('');
    expect(component.watchNotice).toContain('Filed 1 document');
  });

  it('files a dropped folder by each file’s own VIN and names what it could not place', async () => {
    const { component, carDocsAttachMany, carDocsGet } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');
    const dropped = [
      new File(['%PDF-1.4 report'], 'CARFAX-report.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4 other'], 'CARFAX-other.pdf', { type: 'application/pdf' }),
      new File(['not a document'], 'notes.txt', { type: 'text/plain' }),
    ];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      dataTransfer: {
        items: dropped.map((file) => ({
          webkitGetAsEntry: () => null,
          getAsFile: () => file,
        })),
      },
    };

    await component.onDocsDropped(item as never, event as unknown as DragEvent);

    expect(event.preventDefault).toHaveBeenCalled();
    // A stray text file never reaches the shell: a drop is documents, and a
    // “skip” that is a .txt is noise rather than an answer.
    expect(carDocsAttachMany).toHaveBeenCalledTimes(1);
    const [vin, payload] = carDocsAttachMany.mock.calls[0] as [
      string,
      Array<{ name: string; data: string }>,
    ];
    expect(vin).toBe('V1');
    expect(payload.map((row) => row.name)).toEqual(['CARFAX-report.pdf', 'CARFAX-other.pdf']);
    expect(payload[0].data).toContain('base64,');

    // The answer is per FILE: which car each one landed on, and which could not
    // be placed at all — a folder of downloads is not one car.
    expect(component.dropResults['V1'].imported[0].vin).toBe('V2');
    expect(component.dropResults['V1'].skipped[0].name).toBe('LonestarBrochure.pdf');
    expect(component.watchNotice).toContain('1 could not be placed');
    // The row re-reads, so what is drawn is the shell's list and not a hope.
    expect(carDocsGet).toHaveBeenCalledWith('V1');
    component.ngOnDestroy();
  });

  it('removes a car that left the market instead of drawing it greyed out', () => {
    const { component } = makeComponent();
    const live = car('V1', '2023 Ram 1500 Big Horn');
    const gone = { ...car('V2', '2021 Ram 1500 Tradesman'), goneMs: 4_000 };
    component.watchListings = [live as never, gone as never];
    // REMOVED, not dimmed: the table is the cars a person can still buy.
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1']);
    component.ngOnDestroy();
  });

  it('finds a car by an attribute the watch was never set up for', () => {
    const { component } = makeComponent();
    const crew = car('V1', '2023 Ram 1500 Big Horn');
    const plain = car('V2', '2021 Ram 1500 Tradesman');
    component.watchListings = [crew as never, plain as never];
    component.derived = {
      V1: {
        vin: 'V1',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 1,
        docs: 2,
        attributes: [
          { name: 'cab', value: 'Crew Cab', source: 'CARFAX report', confidence: 'stated', confirm: '' },
          {
            name: 'feature',
            value: 'Tow package',
            source: 'window sticker',
            confidence: 'inferred',
            confirm: 'the window sticker',
          },
        ],
        checks: [],
        summary: '',
        caveat: '',
      },
    } as never;

    // The watch's own criteria cannot ask this; the box searches the whole
    // record, so a fact a document established is findable — an INFERRED one
    // too, because it is the only answer a car without documents has.
    component.onAttributeQuery('crew cab');
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1']);
    expect(component.attributeMatchCount()).toBe(1);

    // Every word is required: one of them is not the answer.
    component.onAttributeQuery('crew tow');
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1']);
    component.onAttributeQuery('crew leather');
    expect(component.watchRows()).toEqual([]);

    // The vocabulary these cars carry is offered, so nobody has to guess that
    // the model wrote “Tow package”.
    expect(component.attributeSuggestions()).toContain('Tow package');
    expect(component.attributeSuggestions()).toContain('Crew Cab');

    // The question outlives a page load, per profile.
    expect(localStorage.getItem('thedorey.car.watchFilters')).toBeTruthy();
    component.attributeQuery = '';
    component.applySavedFilters();
    expect(component.attributeQuery).toBe('crew leather');

    // Clearing shows the whole list again.
    component.clearFilters();
    expect(component.watchRows().length).toBe(2);
    component.ngOnDestroy();
  });

  it('shows the parts of a car’s own record that answered each word asked', () => {
    const { component } = makeComponent();
    const crew = car('V1', '2023 Ram 1500 Big Horn');
    component.watchListings = [crew as never];
    component.derived = {
      V1: {
        vin: 'V1',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 1,
        docs: 2,
        attributes: [
          { name: 'cab', value: 'Crew Cab', source: 'CARFAX report', confidence: 'stated', confirm: '' },
          {
            name: 'feature',
            value: 'Tow package',
            source: 'window sticker',
            confidence: 'inferred',
            confirm: 'the window sticker',
          },
        ],
        checks: [],
        summary: '',
        caveat: '',
      },
    } as never;

    component.onAttributeQuery('crew tow');
    const hits = component.attributeHits(crew as never);
    // One entry per WORD, in the order the person typed them: the search is an
    // AND, so a surviving row has to be explainable word by word.
    expect(hits.map((hit) => hit.word)).toEqual(['crew', 'tow']);
    // Each word names the line that carries it AND what said it, so a fact a
    // sticker implied is never read as one a report stated.
    expect(hits[0].lines[0].text).toContain('Crew Cab');
    expect(hits[0].lines[0].label).toContain('CARFAX report');
    expect(hits[1].lines[0].text).toContain('Tow package');
    expect(hits[1].lines[0].label).toContain('window sticker');

    // The listing’s own words are explained by the listing, not by the model.
    component.onAttributeQuery('ram');
    expect(component.attributeHits(crew as never)[0].lines[0].label).toBe('the listing');

    // No question in the box, nothing to explain.
    component.onAttributeQuery('');
    expect(component.attributeHits(crew as never)).toEqual([]);
    component.ngOnDestroy();
  });
  it('draws the derived facts as columns and a photo’s disagreement as a verdict', async () => {
    const { component, carEnrichGetMany } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');
    component.watchListings = [item as never];

    await component.loadFacts();

    // One read for the whole table, not one per row.
    expect(carEnrichGetMany).toHaveBeenCalledWith(['V1']);
    expect(component.shapeOf(item as never)).toBe('Crew Pickup');
    expect(component.cabOf(item as never)).toBe('');
    expect(component.featuresOf(item as never)).toBe('Adaptive cruise control');
    const checks = component.checksOf(item as never);
    expect(checks.confirmed).toBe(1);
    expect(checks.contradicted).toBe(1);
    expect(checks.unclear).toBe(1);
    // A photograph that DISAGREES is drawn as one, and an unsettled check is
    // never presented as a pass.
    expect(component.verdictWord('contradicted')).toBe('contradicted');
    expect(component.checkTone('contradicted')).toBe('car-verdict--bad');
    expect(component.checkTone('confirmed')).toBe('car-verdict--good');
    expect(component.verdictWord('unclear')).toBe('not settled');
    expect(component.checkTone('unclear')).toBe('');
    // The inferred fact names what would settle it; a stated one needs nothing.
    const inferred = component.derived['V1'].attributes.find((row) => row.confidence === 'inferred');
    expect(inferred?.confirm).toBe('the window sticker');
    component.ngOnDestroy();
  });

  it('puts the cars that state a chosen fact first, without hiding the others', () => {
    const { fixture, component } = makeComponent();
    const crew = car('V1', '2023 Ram 1500 Big Horn');
    const plain = car('V2', '2021 Ram 1500 Tradesman');
    component.watchesKnown = true;
    // The table is drawn under the OPEN watch, so give it one of its own (the
    // fixture in this block has no shared sample watch).
    component.watches = [{ id: 7, label: 'Truck under $30k' } as never];
    component.openWatchId = 7;
    // The car that has the fact is SECOND, so a sort has to move it.
    component.watchListings = [plain as never, crew as never];
    component.derived = {
      V1: {
        vin: 'V1',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 1,
        docs: 1,
        attributes: [
          { name: 'cab', value: 'Crew Cab', source: 'CARFAX report', confidence: 'stated', confirm: '' },
          {
            name: 'feature',
            value: 'Adaptive cruise control',
            source: 'window sticker',
            confidence: 'stated',
            confirm: '',
          },
        ],
        checks: [],
        summary: 'A truck.',
        caveat: '',
      },
    } as never;

    // Nothing chosen: the watch's own order, untouched.
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V2', 'V1']);
    // The options are the facts the cars actually carry, so the list cannot
    // offer a sort the table has nothing to sort by.
    expect(component.factChoices()).toContain('Crew Cab');
    expect(component.factChoices()).toContain('Adaptive cruise control');

    // The model writes either case; the comparison does not care.
    component.factSort = 'crew cab';
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1', 'V2']);
    expect(component.factMatches()).toBe(1);
    expect(component.hasFact(crew as never)).toBe(true);
    // The other car is STILL in the table: the comparison is the point.
    expect(component.watchRows().length).toBe(2);

    fixture.detectChanges();
    const rows = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('.watch-table tbody tr'),
    ];
    expect(rows.length).toBe(2);
    expect(rows[0].classList.contains('watch-table__row--fact')).toBe(true);
    expect(rows[1].classList.contains('watch-table__row--fact')).toBe(false);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.watch-facts__count')?.textContent).toContain('1 of 2 say so');
    component.ngOnDestroy();
  });

  /** The options panel is a FILTER, not the fact sorter: a car survives only
   *  when it carries EVERY option chosen, the panel counts what each choice
   *  would leave, and a table with nothing left says what hid it. */
  it('shows only the cars that carry every chosen option', () => {
    const { fixture, component } = makeComponent();
    const facts = (vin: string, rows: Array<[string, string]>) => ({
      vin,
      atMs: 1,
      model: 'gemma3:4b',
      photos: 1,
      docs: 1,
      attributes: rows.map(([name, value]) => ({
        name,
        value,
        source: 'window sticker',
        confidence: 'stated',
        confirm: '',
      })),
      checks: [],
      summary: '',
      caveat: '',
      signature: 'x',
      note: null,
    });
    component.watchesKnown = true;
    component.watches = [{ id: 7, label: 'Trucks' } as never];
    component.openWatchId = 7;
    component.watchListings = [
      priced('V1', { price: 21_000 }) as never,
      priced('V2', { price: 25_000 }) as never,
      priced('V3', { price: 19_000 }) as never,
    ];
    component.derived = {
      V1: facts('V1', [
        ['cab', 'Crew Cab'],
        ['feature', 'Tow package'],
      ]),
      V2: facts('V2', [
        ['cab', 'Crew Cab'],
        ['feature', 'Tow package'],
        ['feature', 'Sunroof'],
      ]),
      V3: facts('V3', [['cab', 'Regular Cab']]),
    } as never;

    // Every option the LOADED cars carry, each with how many of them do — so a
    // value no car has is never offered, and a choice that empties the table is
    // visible before it is pressed.
    const choices = component.optionChoices();
    expect(choices.find((row) => row.value === 'Crew Cab')?.count).toBe(2);
    expect(choices.find((row) => row.value === 'Sunroof')?.count).toBe(1);
    expect(choices.some((row) => row.value === 'Trailer brake controller')).toBe(false);

    const vins = () => component.watchRows().map((row) => row.listing.vin);
    expect(vins()).toEqual(['V1', 'V2', 'V3']);

    // One option narrows, a second is an AND (not an OR), and each survives
    // only the cars that carry all of them.
    component.toggleOption('Crew Cab');
    expect(vins()).toEqual(['V1', 'V2']);
    component.toggleOption('Tow package');
    expect(vins()).toEqual(['V1', 'V2']);
    component.toggleOption('Sunroof');
    expect(vins()).toEqual(['V2']);
    expect(component.isOptionChosen('sunroof')).toBe(true);

    // A press on the same row takes it off again; clearing is one press and the
    // whole list comes back.
    component.toggleOption('Sunroof');
    expect(vins()).toEqual(['V1', 'V2']);
    component.clearOptions();
    expect(vins()).toEqual(['V1', 'V2', 'V3']);

    // A combination nothing carries says so, names the options, and offers the
    // way back instead of leaving an empty table with no explanation.
    component.selectedOptions = ['Regular Cab', 'Tow package'];
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.watch-table tbody tr').length).toBe(0);
    expect(el.querySelector('.watch-options__empty')?.textContent).toContain(
      'No car in this list has Regular Cab and Tow package.',
    );
    const back = [...el.querySelectorAll('.watch-options__empty button')].find((node) =>
      (node.textContent ?? '').includes('Show the whole list'),
    ) as HTMLButtonElement;
    back.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.watch-table tbody tr').length).toBe(3);
    expect(component.selectedOptions).toEqual([]);
    component.ngOnDestroy();
  });

  /** A star is the SHELL's, keyed by VIN, so the pass that rewrites the listing
   *  cannot lose it — and the chip narrows the table to the starred cars. */
  it('keeps a starred car and narrows the table to the stars', async () => {
    // The watch comes from the SHELL's own read: the table is drawn under the
    // open watch, so a stubbed listing with no watch behind it leaves nothing
    // to press once init's reads land.
    const { fixture, component, carFavoriteSet } = makeComponent({
      watches: [{ id: 7, label: 'Trucks' }],
    });
    component.watchesKnown = true;
    component.watches = [{ id: 7, label: 'Trucks', listingCount: 2 } as never];
    component.openWatchId = 7;
    component.watchListings = [
      priced('V1', { price: 21_000 }) as never,
      priced('V2', { price: 25_000 }) as never,
    ];
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(component.favoriteCount()).toBe(0);
    const chip = el.querySelector('.watch-favourites') as HTMLButtonElement;
    expect(chip.disabled).toBe(true);

    // The press is the handler the button calls; the star is written to the
    // shell and the row it came from has to answer with it.
    expect(
      (el.querySelector('.watch-table__star') as HTMLButtonElement).getAttribute('aria-pressed'),
    ).toBe('false');
    await component.toggleFavorite(component.watchListings[0]);
    // The page's own pending reads land before the assertion pass, so a write
    // that arrives between two checks cannot read as a template error.
    await fixture.whenStable();
    fixture.detectChanges();

    // The star was written for THIS car, for this profile, and the row says so.
    expect(carFavoriteSet).toHaveBeenCalledTimes(1);
    expect(carFavoriteSet.mock.calls[0][1]).toBe('V1');
    expect(carFavoriteSet.mock.calls[0][2]).toBe(true);
    expect(component.favoriteCount()).toBe(1);
    const starred = el.querySelector('.watch-table__star') as HTMLButtonElement;
    expect(starred.getAttribute('aria-pressed')).toBe('true');
    expect(starred.classList.contains('watch-table__star--on')).toBe(true);
    expect((el.querySelector('.watch-favourites') as HTMLButtonElement).disabled).toBe(false);

    // The chip shows only that car; un-starring it puts the filter away so the
    // rest of the list cannot be stranded behind an empty favourites view.
    component.toggleFavoritesOnly();
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1']);
    await component.toggleFavorite(component.watchListings[0]);
    expect(component.favoriteCount()).toBe(0);
    expect(component.favoritesOnly).toBe(false);
    expect(component.watchRows().length).toBe(2);
    component.ngOnDestroy();
  });

  /** The filter and the star are asked again on the next page load, because a
   *  shopper reads the same table across days — and a choice this watch cannot
   *  honour is dropped rather than kept as a mystery. */
  it('brings the filter back into the next page, and drops a choice this watch cannot honour', () => {
    localStorage.removeItem('thedorey.car.watchFilters');
    const { component } = makeComponent();
    component.watchListings = [
      {
        listing: { vin: 'V1', title: 'Crew cab', trim: 'Lariat' },
        specs: { facts: ['cab: Crew Cab'] },
      },
      {
        listing: { vin: 'V2', title: 'Regular cab', trim: 'XL' },
        specs: { facts: ['cab: Regular Cab'] },
      },
    ] as never;
    component.toggleOption('Crew Cab');
    component.toggleOption('Regular Cab');
    // The chip needs a starred car and this list holds none, so it is the other
    // choice the next list cannot honour.
    component.favoritesOnly = true;
    component.persistFilters();

    // A DIFFERENT list lands (another watch, another day) and the saved filter
    // is applied to it: the choice it can honour comes back, the rest does not.
    component.selectedOptions = [];
    component.favoritesOnly = false;
    component.watchListings = [
      {
        listing: { vin: 'V3', title: 'Crew cab', trim: 'Lariat' },
        specs: { facts: ['cab: Crew Cab'] },
      },
      {
        listing: { vin: 'V4', title: 'Super cab', trim: 'XLT' },
        specs: { facts: ['cab: Super Cab'] },
      },
    ] as never;
    component.applySavedFilters();
    expect(component.selectedOptions, 'Crew Cab is a choice this list can honour').toEqual([
      'Crew Cab',
    ]);
    expect(component.favoritesOnly, 'the chip needs a star in THIS list').toBe(false);
    expect(component.watchRows().length).toBe(1);

    localStorage.removeItem('thedorey.car.watchFilters');
    component.ngOnDestroy();
  });

  it('lists the cars starred in every watch, and un-stars the one pressed', async () => {
    const starred = [
      {
        savedMs: 2,
        watchId: 9,
        watchLabel: 'Cheap trucks',
        car: {
          listing: { vin: 'V9', title: 'Ram 1500', price: 24_000, miles: 30_000 },
          favorite: true,
        },
      },
    ];
    const { component, carFavoriteSet, carFavoritesList } = makeComponent({ starred });
    await component.loadStarred();
    expect(component.starredCars.length).toBe(1);
    expect(component.starredCars[0].watchLabel).toBe('Cheap trucks');

    // Un-starring it is the same press as the table's: the shell is told, and
    // the shortlist follows the answer rather than the press. (What the panel
    // DRAWS is the live suite's job — `filters by the options a car carries`
    // reads the row and its watch label off the running app.)
    carFavoritesList.mockResolvedValue([]);
    await component.unstarStarred(component.starredCars[0]);
    expect(carFavoriteSet).toHaveBeenCalledWith('profile-1', 'V9', false);
    expect(component.starredCars).toEqual([]);

    // A shell that cannot answer says nothing rather than "nothing is starred".
    carFavoritesList.mockResolvedValue(null);
    await component.loadStarred();
    expect(component.starredKnown).toBe(false);
    component.ngOnDestroy();
  });

  it('sorts the starred cars first, and puts them last on the next press', () => {
    const { component } = makeComponent();
    component.watchListings = [
      { listing: { vin: 'V1', title: 'Plain', price: 20_000 }, favorite: false },
      { listing: { vin: 'V2', title: 'Starred', price: 25_000 }, favorite: true },
    ] as never;
    component.toggleSort('favorite');
    expect(component.sortState('favorite')).toBe('descending');
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V2', 'V1']);
    component.toggleSort('favorite');
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1', 'V2']);
    component.ngOnDestroy();
  });

  /** A header is a control: "which of these is cheapest" is asked with the
   *  column by hand, and with a hundred cars kept it has to be one press. */
  it('sorts the table from a header, flips it on a second press, and marks it', () => {
    const { fixture, component } = makeComponent();
    const cheap = priced('V1', { price: 21_000, miles: 60_000 });
    const dear = priced('V2', { price: 29_500, miles: 12_000 });
    component.watchesKnown = true;
    component.watches = [{ id: 7, label: 'Truck under $30k' } as never];
    component.openWatchId = 7;
    component.watchListings = [dear as never, cheap as never];
    const vins = () => component.watchRows().map((row) => row.listing.vin);

    // Nothing pressed: the watch's own order, which is how the walk found them.
    expect(vins()).toEqual(['V2', 'V1']);
    expect(component.sortState('price')).toBe('none');

    component.toggleSort('price');
    expect(component.sortState('price')).toBe('ascending');
    expect(vins()).toEqual(['V1', 'V2']);

    component.toggleSort('price');
    expect(component.sortState('price')).toBe('descending');
    expect(vins()).toEqual(['V2', 'V1']);

    // A different header TAKES OVER rather than stacking a second order: two
    // pressed columns with one arrow between them is a table nobody can read.
    component.toggleSort('miles');
    expect(component.sortState('price')).toBe('none');
    expect(component.sortState('miles')).toBe('ascending');
    expect(vins()).toEqual(['V2', 'V1']);

    fixture.detectChanges();
    const headers = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('.watch-table thead th'),
    ];
    // The STAR column leads, so the car is index 1 and Miles is index 3. Car is
    // not a column to order, so it carries no aria-sort at all.
    expect(headers[1].getAttribute('aria-sort'), 'Car is not a column to order').toBeNull();
    expect(headers[3].getAttribute('aria-sort')).toBe('ascending');
    expect(headers[3].textContent).toContain('▲');
    expect(headers[3].textContent).toContain('Miles');

    // The HEADER is the press, not just the word inside it.
    (headers[3].querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.sortState('miles')).toBe('descending');
    expect(vins()).toEqual(['V1', 'V2']);
    component.ngOnDestroy();
  });

  /** A $399 lease payment beside 17,622 miles is not the cheapest car on the
   *  page, and neither is one whose price the listing never gave. */
  it('keeps a price that is really a payment, and a missing one, at the bottom', () => {
    const { component } = makeComponent();
    const none = priced('V1', {});
    const payment = priced('V2', { price: 399 });
    const cheap = priced('V3', { price: 21_000, miles: 17_622 });
    const dear = priced('V4', { price: 29_500 });
    component.watchListings = [none as never, payment as never, cheap as never, dear as never];
    const vins = () => component.watchRows().map((row) => row.listing.vin);

    expect(component.priceSuspect({ price: 399 })).toBe(true);
    component.toggleSort('price');
    expect(vins()).toEqual(['V3', 'V4', 'V1', 'V2']);

    // Reversing the column does not reverse the two that said nothing: an
    // unknown price is unknown from both ends.
    component.toggleSort('price');
    expect(vins()).toEqual(['V4', 'V3', 'V1', 'V2']);
    component.ngOnDestroy();
  });

  /** The evidence columns order by what the cell MEANS: a rank for history, a
   *  count for equipment (its cell is a list), and words for shape and cab. */
  it('orders the evidence columns by what they mean, not by their text', () => {
    const { component } = makeComponent();
    const bare = car('V1', '2021 Ram 1500 Tradesman');
    const stocked = car('V2', '2023 Ram 1500 Big Horn');
    const middling = car('V3', '2022 Ram 1500 Laramie');
    Object.assign(bare.listing, { accidents: true, dealer: 'Zeta Auto' });
    Object.assign(stocked.listing, { accidents: false, dealer: 'Alpha Motors' });
    Object.assign(middling.listing, { accidents: null, dealer: null });
    component.watchListings = [bare as never, middling as never, stocked as never];
    component.derived = {
      V2: {
        vin: 'V2',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 1,
        docs: 1,
        attributes: [
          { name: 'body_style', value: 'Crew Pickup', source: 'window sticker', confidence: 'stated', confirm: '' },
          { name: 'cab', value: 'Crew Cab', source: 'window sticker', confidence: 'stated', confirm: '' },
          { name: 'feature', value: 'Adaptive cruise control', source: 'window sticker', confidence: 'stated', confirm: '' },
          { name: 'feature', value: 'Leather seats', source: 'window sticker', confidence: 'stated', confirm: '' },
          { name: 'feature', value: 'CarPlay', source: 'window sticker', confidence: 'stated', confirm: '' },
        ],
        checks: [],
        summary: 'A truck.',
        caveat: '',
      },
      V3: {
        vin: 'V3',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 1,
        docs: 1,
        attributes: [
          { name: 'body_style', value: 'Crew Pickup', source: 'window sticker', confidence: 'stated', confirm: '' },
          { name: 'feature', value: 'Heated seats', source: 'window sticker', confidence: 'stated', confirm: '' },
        ],
        checks: [],
        summary: 'A truck.',
        caveat: '',
      },
    } as never;
    const vins = () => component.watchRows().map((row) => row.listing.vin);

    // Equipment leads with the most-named car, and the one that named nothing
    // is last (it is not "least equipped" — nothing has read it yet).
    component.toggleSort('equipment');
    expect(component.sortState('equipment')).toBe('descending');
    expect(vins()).toEqual(['V2', 'V3', 'V1']);
    component.toggleSort('equipment');
    expect(vins()).toEqual(['V3', 'V2', 'V1']);

    // History is a rank: no accidents, then not reported, then accidents.
    component.toggleSort('history');
    expect(vins()).toEqual(['V2', 'V3', 'V1']);
    component.toggleSort('history');
    expect(vins()).toEqual(['V1', 'V3', 'V2']);

    // Seller is its own words, A–Z, and a listing that names none goes last.
    component.toggleSort('seller');
    expect(vins()).toEqual(['V2', 'V1', 'V3']);

    // Shape and cab read the derived facts the columns draw. V2 and V3 are
    // both "Crew Pickup", so they keep the watch's own order between them
    // (a stable sort) and only the car nothing has read moves.
    component.toggleSort('shape');
    expect(vins()).toEqual(['V3', 'V2', 'V1']);
    component.toggleSort('cab');
    expect(vins()).toEqual(['V2', 'V1', 'V3']);
    component.ngOnDestroy();
  });

  /** The dropdown narrows the question; the header answers it in order. The fact
   *  control's own label says "first in the table", and this is that promise. */
  it('keeps the fact the reader picked in front of the column sort', () => {
    const { component } = makeComponent();
    const crew = priced('V1', { price: 29_500 });
    const plain = priced('V2', { price: 21_000 });
    component.watchListings = [plain as never, crew as never];
    component.derived = {
      V1: {
        vin: 'V1',
        atMs: 1,
        model: 'gemma3:4b',
        photos: 0,
        docs: 1,
        attributes: [
          { name: 'cab', value: 'Crew Cab', source: 'CARFAX report', confidence: 'stated', confirm: '' },
        ],
        checks: [],
        summary: 'A truck.',
        caveat: '',
      },
    } as never;
    component.factSort = 'Crew Cab';
    component.toggleSort('price');

    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1', 'V2']);
    expect(component.factMatches()).toBe(1);
    component.ngOnDestroy();
  });

  /** A question can arrive from OUTSIDE the page: a link, or the TV's dictation
   *  box — the only way a remote can "type", because a kiosk has no keyboard.
   *  It opens the watch that ANSWERS the words and narrows that table, and every
   *  word is matched against records already on this machine (no lookup). */
  it('opens the watch that answers the words a link or the remote asked for', async () => {
    const { component } = makeComponent({
      watches: [
        {
          id: 7,
          label: 'Trucks',
          query: {},
          queryText: 'trucks',
          enabled: true,
          createdMs: 1,
          lastRunMs: 0,
          lastError: null,
          newCount: 0,
          listingCount: 2,
        },
      ],
      stored: [
        { listing: { vin: 'V1', title: '2019 Ford F-250', price: 30_000 }, favorite: false },
        { listing: { vin: 'V2', title: '2020 Honda Civic', price: 20_000 }, favorite: false },
      ],
    });

    // The words arrive when the page loads, so the watches are read first — the
    // table it opens is chosen from them.
    await component.loadWatches();
    await component.openAttributeQuery('ford');
    expect(component.openWatchId).toBe(7);
    expect(component.attributeQuery).toBe('ford');
    expect(component.watchRows().map((row) => row.listing.vin)).toEqual(['V1']);

    // Nothing is a real answer: the table says so rather than staying blank.
    await component.openAttributeQuery('boat');
    expect(component.attributeQuery).toBe('boat');
    expect(component.watchRows().length).toBe(0);
    component.ngOnDestroy();
  });

  /** A picture costs no lookup and no model turn, so the column can fill in one
   *  sweep — which is what a reader who just opened a 98-car watch needs. */
  it('keeps every stored picture without a model turn, and reloads when it ends', async () => {
    const { component } = makeComponent();
    const bridge = (component as unknown as { bridge: unknown }).bridge as {
      carPhotosBackfill: ReturnType<typeof vi.fn>;
      carPhotosProgress: ReturnType<typeof vi.fn>;
      carWatchListings: ReturnType<typeof vi.fn>;
    };
    bridge.carPhotosBackfill = vi.fn().mockResolvedValue({
      running: true,
      done: 0,
      total: 63,
      kept: 0,
      atMs: 1,
      title: null,
    });
    bridge.carPhotosProgress = vi.fn().mockResolvedValue({
      running: false,
      done: 63,
      total: 63,
      kept: 61,
      atMs: 2,
      title: null,
    });

    await component.keepEveryPicture();
    expect(bridge.carPhotosBackfill).toHaveBeenCalledTimes(1);
    expect(component.photosDrain?.total).toBe(63);
    expect(
      component.photosDrainWords({
        running: true,
        done: 4,
        total: 63,
        kept: 4,
        title: '2014 Ford F-250',
      }),
    ).toContain('keeping picture 5 of 63');
    // Nothing to keep is an answer, not a failure.
    expect(
      component.photosDrainWords({ running: false, done: 0, total: 0, kept: 0, title: null }),
    ).toContain('nothing to keep');

    // The finish is where the new thumbnails come from: the rows are re-read.
    component.openWatchId = 7;
    const before = bridge.carWatchListings.mock.calls.length;
    await component.pollPhotosDrain();
    expect(component.photosDrain?.running).toBe(false);
    expect(component.watchNotice).toBe('kept 61 of 63 pictures');
    expect(bridge.carWatchListings.mock.calls.length).toBeGreaterThan(before);
    component.ngOnDestroy();
  });

  /** "Have I got the CARFAX" is asked of the whole table, so the row answers it
   *  from the shell's own count — and says plainly when there is none. */
  it('says which cars hold a report, and which hold none', () => {
    const { component } = makeComponent();
    expect(component.reportLine({ heldDocs: { docs: 2, reports: 1, readable: 2 } })).toBe(
      '1 report kept',
    );
    expect(component.reportLine({ heldDocs: { docs: 3, reports: 2, readable: 3 } })).toBe(
      '2 reports kept',
    );
    // The shell's own carfax attempt was refused, so the link is all there is.
    expect(
      component.reportLine({
        heldDocs: { docs: 0, reports: 0, readable: 0 },
        carfax: { ok: false },
      }),
    ).toBe('no report — carfax link only');
    expect(component.reportLine({ heldDocs: { docs: 2, reports: 0, readable: 2 } })).toBe(
      '2 file(s), no report',
    );
    expect(component.reportLine({})).toBe('no report filed');
    expect(
      component.reportTitle({
        heldDocs: { docs: 0, reports: 0, readable: 0 },
        carfax: { ok: false },
      }),
    ).toContain('403');
    component.ngOnDestroy();
  });

  it('draws the restored fact as the chosen option, not "any fact"', () => {
    localStorage.removeItem('thedorey.car.factSort');
    const { component } = makeComponent();
    component.pickFactSort('Crew Cab');

    // A reload: a fresh instance off the same module, whose watch table is
    // filled by the shell AFTER init restored the choice — the order that used
    // to leave the box reading "any fact" over an already-sorted table.
    const fixture = TestBed.createComponent(CarShopperComponent);
    const reloaded = fixture.componentInstance;
    reloaded.watchesKnown = true;
    reloaded.watches = [{ id: 7, label: 'Truck under $30k' } as never];
    reloaded.openWatchId = 7;
    reloaded.watchListings = [
      car('V2', '2021 Ram 1500 Tradesman') as never,
      car('V1', '2023 Ram 1500 Big Horn') as never,
    ];
    reloaded.derived = {
      V1: {
        vin: 'V1',
        atMs: 1,
        model: null,
        photos: 0,
        docs: 1,
        attributes: [
          { name: 'cab', value: 'Crew Cab', source: 'CARFAX report', confidence: 'stated', confirm: '' },
        ],
        checks: [],
        summary: 'A truck.',
        caveat: '',
        signature: 'seed',
        note: null,
      },
    } as never;
    reloaded.ngOnInit();
    expect(reloaded.factSort).toBe('Crew Cab');

    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const select = host.querySelector('.watch-facts select') as HTMLSelectElement;
    // The option carries the mark, because `[value]` on the select lands before
    // @for has built the list and the browser then keeps its first option.
    expect(select.value, 'the box shows the question the table answers').toBe('Crew Cab');
    expect(host.querySelector('.watch-facts__count')?.textContent).toContain('1 of 2 say so');

    localStorage.removeItem('thedorey.car.factSort');
    reloaded.ngOnDestroy();
  });

  it('reads every document and picture into facts a listing does not carry', async () => {
    const { component, carEnrichRun } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');

    await component.readEvidence(item as never);

    expect(carEnrichRun).toHaveBeenCalledWith('V1');
    const facts = component.derived['V1'];
    expect(facts.attributes.length).toBe(3);
    expect(component.attributeLabel('cab')).toBe('Cab');
    expect(component.attributeLabel('size_class')).toBe('Size class');
    expect(component.attributeLabel('feature')).toBe('Feature');
    // A name nobody has a word for is still shown, under a plain label.
    expect(component.attributeLabel('something-new')).toBe('Also');
    // The documented statement and the model's guess are different claims.
    expect(facts.attributes.filter((row) => row.confidence === 'inferred').length).toBe(1);
    expect(component.watchNotice).toContain('3 fact(s) from 1 document(s) and 1 picture(s)');
    expect((item.enrich as { model: string }).model).toBe('bonsai-2:latest');

    // A shell that cannot ask says so rather than showing nothing.
    carEnrichRun.mockResolvedValueOnce(null);
    await component.readEvidence(item as never);
    expect(Object.keys(component.evidenceError)).toContain('V1');
  });

  it('keeps EVERY picture the listing names, not just the one the grid chose', async () => {
    const { component, carPhotoFetchAll, mediaFileUrl } = makeComponent();
    const item = car('V1', '2023 Ram 1500 Big Horn');

    expect(component.galleryCount(item as never)).toBe(2);
    await component.keepAllPhotos(item as never);
    await flush();

    expect(carPhotoFetchAll).toHaveBeenCalledWith('V1', [
      'https://cdn.example/V1.jpg',
      'https://cdn.example/V1-2.jpg',
    ]);
    expect(component.photoCount['V1']).toBe(2);
    expect(mediaFileUrl).toHaveBeenCalledWith('/data/car-photos/V1.jpg');
    expect(component.watchNotice).toContain('Kept 2 pictures');

    // A listing with no gallery still keeps the one picture it has.
    const bare = car('V2', '2014 Ford F-250');
    bare.listing.images = [];
    expect(component.galleryCount(bare as never)).toBe(1);
  });
});
