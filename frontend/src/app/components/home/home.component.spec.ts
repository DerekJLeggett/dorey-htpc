import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';

import type { WeatherForecast } from '../../services/native-media.service';
import type { HardwareOutputStatus } from '../../services/native-bridge.service';
import { VicinityAlert, VicinityAlertsService } from '../../services/vicinity-alerts.service';

// The overlay's alert list, handed to the dashboard the same way `forecast` is.
const vicinityAlerts = signal<VicinityAlert[]>([]);

// The bridge dynamically imports @tauri-apps/api/core for every IPC call.
const { invoke, convertFileSrc } = vi.hoisted(() => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path: string) => `asset://localhost/${encodeURIComponent(path)}`),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  convertFileSrc: (path: string) => convertFileSrc(path),
}));

const { eventHandlers } = vi.hoisted(() => ({
  eventHandlers: new Map<string, (payload: unknown) => void>(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (payload: unknown) => void) => {
    eventHandlers.set(name, handler);
    return () => {
      eventHandlers.delete(name);
    };
  },
}));

import { HomeComponent } from './home.component';
import { ProfileService } from '../../services/profile.service';
import { USB_SEEN_KEY } from '../../models/usb-health.model';
import {
  activityWindowDays,
  causeBuckets,
  categoryBuckets,
  dailyActivity,
  dvrSlices,
  failureActivity,
  formatBytes,
  formatHours,
  libraryTotals,
  podcastSlices,
  relativeAge,
  sharePercent,
  shortLabel,
  startOfDay,
  topArtists,
  topBy,
  type CaptureRow,
} from '../../services/home-insights.util';

// The chip is the only sound state a kiosk shows before anyone opens About, and
// a box with no audio server has no sink to name: "sound unknown" sends a reader
// after a driver when the service is simply not running (bench 2026-11-22).
describe('HomeComponent sound chip', () => {
  const chip = Object.create(HomeComponent.prototype) as HomeComponent;
  const routed = (overrides: Record<string, unknown>): HardwareOutputStatus =>
    ({
      sink: 'alsa_output.pci-0000_64_00.6.analog-stereo',
      profile: 'output:analog-stereo',
      sound: 'analog',
      server: 'pulseaudio',
      sinkMuted: false,
      sourceMuted: false,
      displays: ['eDP-2 1920x1200'],
      note: null,
      ...overrides,
    }) as unknown as HardwareOutputStatus;

  it('names a box with no sound server instead of a sound it cannot route', () => {
    const out = routed({ sink: null, profile: null, sound: 'unknown', server: null });
    expect(chip.outputLabel(out)).toBe('no sound server · eDP-2 1920x1200');
    // The chip links to About, so its tooltip says where the fix is.
    expect(chip.outputHint(out)).toContain('Open About');
  });

  it('keeps the routing line, and invents no extra hint, when a server answers', () => {
    const out = routed({});
    expect(chip.outputLabel(out)).toBe('Analog sound · eDP-2 1920x1200');
    expect(chip.outputHint(out)).toBe('');
  });
});

const PROFILE = { id: 1, name: 'Default', icon: 'person', created_at_ms: 0 };
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

function capture(overrides: Partial<CaptureRow> = {}): CaptureRow {
  return {
    file_path: '/recordings/a.mp4',
    kind: 'iptv',
    title: 'Bull',
    channel: 'ION Plus',
    genre: 'Drama',
    started_at: new Date(NOW - HOUR).toISOString(),
    duration_seconds: 3600,
    size_bytes: 700 * 1024 * 1024,
    container: 'mp4',
    status: 'completed',
    error: null,
    ...overrides,
  };
}

const CAPTURES: CaptureRow[] = [
  capture(),
  capture({
    file_path: '/recordings/b.mp4',
    started_at: new Date(NOW - 90 * HOUR).toISOString(),
    duration_seconds: 1800,
    size_bytes: 300 * 1024 * 1024,
  }),
  capture({
    file_path: '/recordings/c.mp4',
    title: 'Blue Bloods',
    channel: 'ion plus',
    genre: null,
    started_at: new Date(NOW - 4 * DAY).toISOString(),
    duration_seconds: 1800,
    size_bytes: 0,
    status: 'failed',
    error: 'feed ended',
  }),
];

const TRACKS = [
  { id: '1', artist: 'The Cure', title: 'Lullaby', durationSeconds: 260, heardCount: 2 },
  { id: '2', artist: 'The Cure', title: 'Plainsong', durationSeconds: 300, heardCount: 1 },
  { id: '3', artist: 'Sinead O’Connor', title: 'Troy', durationSeconds: 380, heardCount: 1 },
] as never;

const EPISODES = [
  { transcriptState: 'done' },
  { transcriptState: 'done' },
  { transcriptState: 'pending' },
  { transcriptState: 'failed' },
] as never;

const DVR = [{ status: 'scheduled' }, { status: 'completed' }, { status: 'recording' }] as never;

const SUMMARIES = [
  {
    key: 'honda',
    name: 'Honda Passport',
    kind: 'thing',
    category: 'Automobile',
    mentions: 4,
    sources: 2,
    last_ms: NOW,
  },
  {
    key: 'civic',
    name: 'Honda Civic',
    kind: 'thing',
    category: 'Automobile',
    mentions: 2,
    sources: 1,
    last_ms: NOW,
  },
  {
    key: 'acme',
    name: 'Acme Corp',
    kind: 'organisation',
    category: null,
    mentions: 1,
    sources: 1,
    last_ms: NOW,
  },
] as never;

const BRIEFING = {
  windowDays: 7,
  generatedMs: NOW,
  entities: [
    {
      key: 'honda',
      name: 'Honda Passport',
      kind: 'thing',
      category: 'Automobile',
      mentions: 4,
      sources: 2,
      lastMs: NOW,
      points: [
        {
          relation: 'about',
          byWhom: 'Car and Driver',
          quote: 'The Passport is the roomiest Honda yet.',
          stance: 'positive',
          sourceKind: 'article',
          sourceId: 'a1',
          sourceTitle: 'First drive',
          outlet: 'Car and Driver',
          publishedMs: NOW,
          synopsis: '',
        },
      ],
    },
  ],
};

const MOVERS = [
  {
    key: 'honda',
    name: 'Honda Passport',
    kind: 'thing',
    category: 'Automobile',
    recent: 6,
    previous: 2,
    lastMs: NOW,
  },
  {
    key: 'acme',
    name: 'Acme Corp',
    kind: 'organisation',
    category: null,
    recent: 2,
    previous: 0,
    lastMs: NOW,
  },
];

const CLAIM_SUMMARY = {
  corroborated: 7,
  contradicted: 1,
  unverified: 4,
  checkedSources: 3,
  pendingSources: 3,
  // Seven days, zero-filled: an empty day is a real answer.
  trend: Array.from({ length: 7 }, (_, i) => ({
    dayMs: NOW - (6 - i) * DAY,
    corroborated: i === 6 ? 7 : 0,
    contradicted: i === 6 ? 1 : 0,
    unverified: i === 6 ? 4 : 0,
  })),
  outlets: [
    { outlet: 'Car and Driver', corroborated: 7, contradicted: 1, unverified: 4 },
    { outlet: 'Motor Trend', corroborated: 1, contradicted: 0, unverified: 0 },
  ],
};

const INDEX = {
  kinds: { article: true, episode: true },
  disabledByEnv: false,
  quotes: null,
  analysis: {
    failed: 0,
    lastMs: 0,
    lastError: '',
    model: 'llama3.2:3b',
    analysed: 0,
    lastDoneMs: NOW - HOUR,
  },
  retryMs: 6 * HOUR,
  throughput: { analysed: 12, hours: 24, perHour: 0.5 },
  history: [
    { dayStartMs: NOW - DAY, analysed: 3 },
    { dayStartMs: NOW - 2 * DAY, analysed: 0 },
  ],
  backlog: 0,
  lan: null,
};

function useShell(kind: 'desktop' | 'lan' | 'browser'): void {
  const w = window as unknown as Record<string, unknown>;
  delete w['__TAURI_INTERNALS__'];
  delete w['__TAURI_PLATFORM__'];
  delete w['__LAN_GATEWAY__'];
  if (kind === 'desktop' || kind === 'lan') {
    w['__TAURI_INTERNALS__'] = {
      invoke: (cmd: string, args?: unknown) => invoke(cmd, args),
    };
    if (kind === 'desktop') {
      w['__TAURI_PLATFORM__'] = { type: 'linux' };
    } else {
      w['__LAN_GATEWAY__'] = true;
    }
  }
}

/** Route the shell commands the dashboard calls. */
function mockShell(overrides: Partial<Record<string, unknown>> = {}): void {
  const answers: Record<string, unknown> = {
    profiles_list: [PROFILE],
    recordings_list: CAPTURES,
    music_tracks_list: TRACKS,
    podcast_ai_episodes: EPISODES,
    dvr_schedules_list: DVR,
    entity_extraction_get: INDEX,
    entities_list: SUMMARIES,
    entity_briefing: BRIEFING,
    entity_movers: MOVERS,
    claim_check_summary: CLAIM_SUMMARY,
    recovery_repair_log: [],
    youtube_history: { searches: [], watched: [], saved: [] },
    az511_trips_get: '',
    youtube_subscriptions: [],
    claim_checks_list: [
      {
        claim: 'The Passport is roomy.',
        verdict: 'corroborated',
        rationale: 'Another outlet describes the same cabin space.',
        citations: [
          {
            sourceKind: 'article',
            sourceId: 'a2',
            title: 'Second drive',
            outlet: 'Motor Trend',
            snippet: 'roomy cabin',
            url: 'https://example.test/second',
          },
        ],
        sourceKind: 'article',
        sourceId: 'a1',
        sourceTitle: 'First drive',
        outlet: 'Car and Driver',
        sourceUrl: 'https://example.test/first',
        generatedMs: NOW,
      },
    ],
    av_status: null,
    ...overrides,
  };
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'recording_failure_diagnosis') {
      // The shell's rules answer first; a stored post-mortem only stands in
      // where the rules have nothing.
      return (
        overrides['recording_failure_diagnosis'] ?? {
          diagnosis: null,
          cause: 'The recorder forced an AAC-only filter onto an AC-3 track.',
          stoppedOutside: false,
        }
      );
    }
    return answers[cmd] ?? null;
  });
}

describe('home-insights util', () => {
  it('buckets captures per local day, with empty days as zero columns', () => {
    // Fixed local midday: using the live clock can put NOW - 1h in yesterday
    // just after midnight and break the today-bucket assertion.
    const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
    const rows = [
      capture({ started_at: new Date(now - HOUR).toISOString() }),
      capture({ started_at: new Date(now - 90 * HOUR).toISOString() }),
      capture({ started_at: new Date(now - 4 * DAY).toISOString() }),
    ];
    const points = dailyActivity(rows, 14, now);

    expect(points.length).toBe(14);
    expect(points[0].dayStartMs).toBeLessThan(points[13].dayStartMs);
    expect(points[13].dayStartMs).toBe(startOfDay(now));
    // Every capture landed in a bucket, and the quiet days are still columns.
    expect(points.reduce((total, point) => total + point.count, 0)).toBe(rows.length);
    expect(points[13].count).toBe(1);
    expect(points[13].hours).toBeCloseTo(1, 5);
    expect(points.some((point) => point.count === 0)).toBe(true);
    // Nothing outside the window is invented.
    expect(dailyActivity([], 3, now).every((point) => point.count === 0)).toBe(true);
  });

  it('ranks one field per group, case-insensitively, and drops blanks', () => {
    const shows = topBy(CAPTURES, 'title');
    expect(shows[0]).toMatchObject({ name: 'Bull', count: 2 });
    expect(shows.map((row) => row.name)).toEqual(['Bull', 'Blue Bloods']);

    // "ION Plus" and "ion plus" are one channel, under the first spelling kept.
    const channels = topBy(CAPTURES, 'channel');
    expect(channels.length).toBe(1);
    expect(channels[0]).toMatchObject({ name: 'ION Plus', count: 3 });

    expect(topBy(CAPTURES, 'genre').map((row) => row.name)).toEqual(['Drama']);
    expect(topBy([capture({ title: null })], 'title')).toEqual([]);
    expect(topBy(CAPTURES, 'title', 1).length).toBe(1);
  });

  it('ranks artists by songs held', () => {
    const artists = topArtists(TRACKS);
    expect(artists[0]).toMatchObject({ name: 'The Cure', count: 2 });
    expect(artists[1].name).toBe('Sinead O’Connor');
    expect(topArtists([])).toEqual([]);
  });

  it('totals the library from the rows the pipeline wrote', () => {
    const totals = libraryTotals(CAPTURES);
    expect(totals.captures).toBe(3);
    expect(totals.hours).toBeCloseTo(2, 5);
    expect(totals.bytes).toBe(1000 * 1024 * 1024);
    expect(totals.failed).toBe(1);
    expect(totals.channels).toBe(1);
  });

  it('turns the podcast and DVR tables into pipeline slices', () => {
    expect(podcastSlices(EPISODES)).toEqual([
      { label: 'Transcribed', tone: 'ok', count: 2 },
      { label: 'Waiting', tone: 'idle', count: 1 },
      { label: 'Failed', tone: 'bad', count: 1 },
    ]);
    expect(podcastSlices([{ transcriptState: 'running' }])).toEqual([
      { label: 'Transcribing', tone: 'busy', count: 1 },
    ]);

    expect(dvrSlices(DVR)).toEqual([
      { label: 'Scheduled', tone: 'idle', count: 1 },
      { label: 'Recording', tone: 'busy', count: 1 },
      { label: 'Recorded', tone: 'ok', count: 1 },
    ]);
    expect(dvrSlices([{ status: 'nonsense' }])).toEqual([]);
  });

  it('formats numbers the way the page reads them', () => {
    expect(formatHours(0)).toBe('0 h');
    expect(formatHours(0.5)).toBe('30 min');
    expect(formatHours(2.25)).toBe('2.3 h');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 ** 3 * 1.25)).toBe('1.3 GB');

    expect(sharePercent(0, 10)).toBe(0);
    expect(sharePercent(5, 10)).toBe(50);
    // A non-zero value keeps a visible mark beside a much larger one.
    expect(sharePercent(1, 1000)).toBe(2);
    expect(sharePercent(10, 0)).toBe(100);

    expect(relativeAge(NOW - 20_000, NOW)).toBe('just now');
    expect(relativeAge(NOW - 9 * 60_000, NOW)).toBe('9 min ago');
    expect(relativeAge(NOW - 5 * HOUR, NOW)).toBe('5 h ago');
    expect(relativeAge(NOW - 3 * DAY, NOW)).toBe('3 d ago');
    expect(relativeAge(0, NOW)).toBe('');
  });

  it('grows the activity window so an older library is not drawn empty', () => {
    // Empty, or entirely recent: the base fortnight is enough.
    expect(activityWindowDays([], NOW)).toBe(14);
    expect(activityWindowDays(CAPTURES, NOW)).toBe(14);
    // A capture 20 days old needs 21 columns, or the chart below the tiles is
    // blank while they count it.
    const older = [capture({ started_at: new Date(NOW - 20 * DAY).toISOString() })];
    expect(activityWindowDays(older, NOW)).toBeGreaterThanOrEqual(21);
    // The cap keeps a year-old library from being drawn as a year.
    const ancient = [capture({ started_at: new Date(NOW - 400 * DAY).toISOString() })];
    expect(activityWindowDays(ancient, NOW)).toBe(90);
  });

  it('counts only the captures that did not finish', () => {
    const days = failureActivity(CAPTURES, 14, NOW);
    expect(days.reduce((total, day) => total + day.count, 0)).toBe(1);
    expect(failureActivity([], 14, NOW).every((day) => day.count === 0)).toBe(true);
  });

  it('groups failures by the cause the shell answered', () => {
    expect(
      causeBuckets([
        { cause: 'AC-3 refusal', stoppedOutside: false },
        { cause: 'AC-3 refusal', stoppedOutside: false },
        { cause: null, stoppedOutside: true },
        { cause: null, stoppedOutside: false },
      ]),
    ).toEqual([
      { name: 'AC-3 refusal', count: 2, hours: 0 },
      { name: 'No known cause yet', count: 1, hours: 0 },
      { name: 'Stopped from outside the app', count: 1, hours: 0 },
    ]);
  });

  it('shortens a cause for a label without changing its meaning', () => {
    const full = 'The recorder forced an AAC-only filter onto an AC-3 track.';
    const short = shortLabel(full, 48);
    expect(short.endsWith('…')).toBe(true);
    expect(short.length).toBeLessThanOrEqual(49);
    // The full sentence is the tooltip, so the short form only has to be a
    // prefix of it.
    expect(full.startsWith(short.slice(0, -1))).toBe(true);
    expect(shortLabel('short enough', 48)).toBe('short enough');
  });

  it('files entities under their category, falling back to the kind', () => {
    const buckets = categoryBuckets(SUMMARIES);
    expect(buckets.map((row) => [row.name, row.count])).toEqual([
      ['Automobile', 2],
      ['Organisation', 1],
    ]);
    expect(categoryBuckets([], 8)).toEqual([]);
  });
});

describe('HomeComponent dashboard', () => {
  let fixture: ComponentFixture<HomeComponent>;

  /** The overlay's forecast signal: the chip reads it and never polls itself. */
  const forecast = signal<WeatherForecast | null>(null);

  function create(): void {
    TestBed.configureTestingModule({
      imports: [HomeComponent],
      providers: [
        provideRouter([]),
        // The overlay owns the poll, so the dashboard is handed the signal
        // rather than starting a second timer of its own.
        { provide: VicinityAlertsService, useValue: { forecast, alerts: vicinityAlerts } },
      ],
    });
    fixture = TestBed.createComponent(HomeComponent);
    fixture.detectChanges();
  }

  beforeEach(() => {
    useShell('desktop');
    invoke.mockReset();
    eventHandlers.clear();
    forecast.set(null);
    vicinityAlerts.set([]);
  });

  afterEach(() => {
    useShell('browser');
    vi.restoreAllMocks();
  });

  it('opens a streaming tile in its own window on the browser kiosk', () => {
    create();
    const bridge = (fixture.componentInstance as unknown as {
      bridge: {
        onKioskScreen: () => boolean;
        openStreamingWindow: (url: string) => Promise<string | null>;
      };
    }).bridge;
    vi.spyOn(bridge, 'onKioskScreen').mockReturnValue(true);
    const open = vi.spyOn(bridge, 'openStreamingWindow').mockResolvedValue('chromium');
    const component = fixture.componentInstance;
    const event = { preventDefault: vi.fn() } as unknown as Event;

    component.openStreaming(event, component.streamingServices[0]);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith('https://www.netflix.com');
  });

  it('leaves a streaming tile as a plain link anywhere but the kiosk', () => {
    create();
    const bridge = (fixture.componentInstance as unknown as {
      bridge: {
        onKioskScreen: () => boolean;
        openStreamingWindow: (url: string) => Promise<string | null>;
      };
    }).bridge;
    vi.spyOn(bridge, 'onKioskScreen').mockReturnValue(false);
    const open = vi.spyOn(bridge, 'openStreamingWindow');
    const component = fixture.componentInstance;
    const event = { preventDefault: vi.fn() } as unknown as Event;

    component.openStreaming(event, component.streamingServices[0]);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  async function until(check: () => boolean): Promise<void> {
    // A wall-clock deadline, not 200 iterations. The dashboard makes ten shell
    // reads, and 1 s of 5 ms polls is an assumption about LOAD: the pre-push
    // hook runs this suite beside `cargo test --lib`, and on 2026-11-16 that
    // run failed this spec (environment 646 s, the same test passing in 1.2 s
    // alone) — the wait expired under load, not the assertion. The check itself
    // is unchanged; it just gets the time the reads actually take.
    const deadline = Date.now() + 15_000;
    while (!check() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      fixture.detectChanges();
    }
    fixture.detectChanges();
  }

  const settled = () => until(() => fixture.componentInstance.lastReadMs() > 0);
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('names the area and its weather in a chip, and says when it is old', async () => {
    create();
    await settled();
    // Nothing read yet is nothing drawn: a chip claiming weather nobody read is
    // worse than no chip.
    expect(fixture.nativeElement.querySelector('.dash-forecast')).toBeNull();

    forecast.set({
      place: 'Peoria, AZ',
      now: { temperature: 73, unit: 'F', summary: 'Partly Cloudy', wind: null, precip: null },
      days: [],
      hours: [],
      source: 'National Weather Service',
      ageMinutes: null,
    });
    fixture.detectChanges();
    const chip = fixture.nativeElement.querySelector('.dash-forecast') as HTMLElement;
    expect(chip.textContent).toContain('Partly Cloudy 73°');
    expect(chip.textContent).toContain('Peoria, AZ');
    expect(chip.textContent).not.toContain('as of');

    // A replayed answer is never silently a day old.
    forecast.set({ ...forecast()!, ageMinutes: 125 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.dash-forecast')?.textContent).toContain(
      'as of 2 h ago'
    );
  });

  it('tones the chip for an active warning, and names it on the tooltip', async () => {
    create();
    await settled();
    forecast.set({
      place: 'Peoria, AZ',
      now: { temperature: 73, unit: 'F', summary: 'Partly Cloudy', wind: null, precip: null },
      days: [],
      hours: [],
      source: 'National Weather Service',
      ageMinutes: null,
    });
    fixture.detectChanges();
    const chip = () => fixture.nativeElement.querySelector('.dash-forecast') as HTMLElement;
    expect(chip().className).not.toContain('dash-forecast--severe');

    // A poster is not weather.
    vicinityAlerts.set([
      {
        kind: 'missing-kid',
        title: ': Jane Doe (AZ)',
        detail: 'AZ',
        distanceKm: 2,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(chip().className).not.toContain('dash-forecast--severe');

    vicinityAlerts.set([
      {
        kind: 'weather',
        title: 'Severe Thunderstorm Warning',
        detail: 'Severe - Maricopa',
        severity: 'Severe',
        distanceKm: 4,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(chip().className).toContain('dash-forecast--severe');
    expect(chip().textContent).toContain('Severe');
    expect(chip().getAttribute('title')).toContain('Severe Thunderstorm Warning');

    // A worse alert takes the tone, and the chip says which.
    vicinityAlerts.set([
      {
        kind: 'weather',
        title: 'Flash Flood Emergency',
        detail: 'Extreme - Maricopa',
        severity: 'Extreme',
        distanceKm: 6,
        link: null,
        imageUrl: null,
      },
    ]);
    fixture.detectChanges();
    expect(chip().className).toContain('dash-forecast--extreme');
    expect(chip().className).not.toContain('dash-forecast--severe');
    expect(chip().textContent).toContain('Extreme');
  });

  it('resumes the exact episode and excludes completed or failed playback', async () => {
    mockShell();
    localStorage.setItem('recording-resume:/recordings/a.mp4', '120');
    localStorage.setItem('recording-resume:/recordings/b.mp4', '1799');
    try {
      create();
      await settled();
      const links = fixture.nativeElement.querySelectorAll('[aria-label="Continue watching"] a');
      expect(links.length).toBe(1);
      expect(links[0].getAttribute('href')).toContain('at=' + Date.parse(CAPTURES[0].started_at));
      expect(links[0].querySelector('progress').value).toBeCloseTo(100 / 30);
      expect(links[0].textContent).toContain('58 min left');
    } finally {
      localStorage.removeItem('recording-resume:/recordings/a.mp4');
      localStorage.removeItem('recording-resume:/recordings/b.mp4');
    }
  });

  it('finds a song and a subscribed podcast together, then clears the results', async () => {
    mockShell({ podcast_ai_episodes: [
      { episodeId: 'abc', podcastTitle: 'Studio', title: 'The Cure in concert', transcriptState: 'done' },
    ] });
    create();
    await settled();
    const root = fixture.nativeElement as HTMLElement;
    const field = root.querySelector<HTMLInputElement>('#media-search')!;
    field.value = 'the cure';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const links = Array.from(root.querySelectorAll('app-media-hub a'), a => a.getAttribute('href'));
    expect(links).toContain('/music?play=1');
    expect(links).toContain('/podcasts/subscribed?q=Studio');
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(root.querySelector('.recent-shows')).toBeTruthy();
  });

  it('keeps hidden sections profile-specific and searchable, even with an old row order', async () => {
    const key = 'thedorey.home.v1.1';
    localStorage.setItem(key, JSON.stringify({
      order: ['recent', 'obsolete', 'recent'], hidden: ['feature', 'recent', 'streaming', 'overview'],
    }));
    try {
      mockShell({
        profiles_list: [PROFILE, { ...PROFILE, id: 2, name: 'Second' }],
        recordings_list: [capture({ title: 'Movie Night' })],
      });
      create();
      await settled();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.cinema, .stream-grid, .recent-shows, .dash-head')).toBeNull();
      const field = root.querySelector<HTMLInputElement>('#media-search')!;
      field.value = 'Movie Night';
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      expect(root.querySelector('app-media-hub .tiles')?.textContent).toContain('Movie Night');
      field.value = '';
      field.dispatchEvent(new Event('input'));
      TestBed.inject(ProfileService).setActiveProfile(2);
      await until(() => !!root.querySelector('.cinema'));
      expect(root.querySelector('.stream-grid')).toBeTruthy();
      expect(root.querySelector('.dash-head')).toBeTruthy();
      expect(root.querySelectorAll('.recent-shows')).toHaveLength(1);
    } finally {
      localStorage.removeItem(key);
      TestBed.inject(ProfileService).setActiveProfile(1);
    }
  });

  it('cycles featured recordings and skips in-progress files', async () => {
    mockShell({
      recordings_list: [
        capture({ title: 'Still writing', file_path: '/writing', status: null, duration_seconds: 0 }),
        capture({ title: 'First', file_path: '/first' }),
        capture({ title: 'Second', file_path: '/second' }),
      ],
      recording_sd_meta_load_many: [
        { images: ['data:image/jpeg;base64,AA=='], description: 'First feature' },
        { images: ['data:image/jpeg;base64,AQ=='], description: 'Second feature' },
      ],
    });
    create();
    await settled();
    const root = fixture.nativeElement as HTMLElement;
    await until(() => !!root.querySelector('.switcher'));
    expect(root.querySelector('.cinema h2')?.textContent).toBe('First');
    expect(root.querySelector('.recent-shows')?.textContent).not.toContain('Still writing');
    root.querySelector<HTMLButtonElement>('[aria-label="Next feature"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.cinema h2')?.textContent).toBe('Second');
    expect(root.querySelector('.feature-links a')?.getAttribute('href')).toContain('show=Second&at=');
    root.querySelector<HTMLButtonElement>('[aria-label="Previous feature"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.cinema h2')?.textContent).toBe('First');
  });

  it('uses saved artwork before requesting a decoder frame', async () => {
    mockShell({ recording_sd_meta_load_many: [{ images: ['data:image/jpeg;base64,AA=='] }] });
    create();
    await settled();
    await until(() => !!fixture.nativeElement.querySelector('.recent-shows img'));
    expect(fixture.nativeElement.querySelector('.recent-shows img')).toBeTruthy();
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'recording_poster_frame')).toBe(false);
  });

  it('reads the library once and renders the tiles it computes', async () => {
    mockShell({ recordings_list: [
      { ...CAPTURES[0], title: 'Walker__Texas Ranger', channel: 'KFPH-CD3' },
      { ...CAPTURES[1], title: 'Walker, Texas Ranger__KFPH-CD3', channel: 'KFPH-CD3' },
      CAPTURES[2],
    ] });
    create();
    await settled();

    expect(invoke).toHaveBeenCalledWith('recordings_list', { limit: 2000 });

    const recent = (fixture.nativeElement as HTMLElement).querySelectorAll('.recent-shows a');
    expect(recent.length).toBe(1);
    expect(recent[0].textContent).toContain('Walker Texas Ranger');
    expect(recent[0].getAttribute('href')).toContain('/iptv/recordings?show=Walker%20Texas%20Ranger');

    const tiles = (fixture.nativeElement as HTMLElement).querySelectorAll('.kpi');
    expect(tiles.length).toBe(6);
    expect(tiles[0].textContent).toContain('Captures');
    expect(tiles[0].textContent).toContain('3');
    expect(text()).toContain('Library size');
    expect(text()).toContain('Songs');
    expect(text()).toContain('Sources analysed');
  });

  /**
   * Two cards here are read for the active profile, and the profiles on one box
   * differ by a factor, so the heading names whose numbers are on screen — and
   * the reads follow the picker rather than staying on profile 1.
   */
  it('says whose podcasts and index these numbers are, and follows the picker', async () => {
    mockShell({
      profiles_list: [PROFILE, { ...PROFILE, id: 2, name: 'Derek', icon: 'tiger' }],
    });
    create();
    await settled();

    expect(fixture.componentInstance.profileName()).toBe('🧑 Default');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.dash-profile')?.textContent,
    ).toContain('Default');
    expect(invoke).toHaveBeenCalledWith('podcast_ai_episodes', { profileId: 1 });

    TestBed.inject(ProfileService).setActiveProfile(2);
    await until(() => fixture.componentInstance.profileName().includes('Derek'));
    expect(fixture.componentInstance.profileName()).toBe('🐯 Derek');

    // The chip follows the picker at once; the cards re-read a tick later, so
    // the assertion waits for the READ — the heading alone would pass while
    // the numbers were still profile 1's (the bug this change fixes).
    const asked = (cmd: string, profileId: number): boolean =>
      invoke.mock.calls.some(
        ([name, args]) =>
          name === cmd && (args as { profileId?: number } | undefined)?.profileId === profileId,
      );
    await until(() => asked('podcast_ai_episodes', 2));
    await until(() => asked('entity_extraction_get', 2));
    await until(() => asked('entity_briefing', 2));
    await until(() => asked('entity_movers', 2));
    await until(() => asked('claim_check_summary', 2));
    expect(asked('podcast_ai_episodes', 2)).toBe(true);
    expect(asked('entity_extraction_get', 2)).toBe(true);
    expect(asked('entity_briefing', 2)).toBe(true);
    expect(asked('entity_movers', 2)).toBe(true);
    expect(asked('claim_check_summary', 2)).toBe(true);
  });

  // A series cut every night is three rows in About and one sentence here. The
  // dashboard says the SHAPE and links to the record, and a week with nothing is
  // silence rather than a zero nobody can act on.
  it('says when the recovery pass repaired a run of nights, and links to the record', async () => {
    // Local noon on each day, so a test running near midnight still lands the
    // entries on the calendar days it names.
    const noon = (offsetDays: number): number => {
      const date = new Date();
      date.setDate(date.getDate() + offsetDays);
      date.setHours(12, 0, 0, 0);
      return date.getTime();
    };
    const entry = (title: string, file: string, atMs: number) => ({
      atMs,
      title,
      file,
      note: 'capture ended early — 21 min of video for a 60 min window',
      cause: null,
    });
    mockShell({
      recovery_repair_log: [
        entry('Bull', '/rec/a.mp4', noon(0)),
        entry('Bull', '/rec/b.mp4', noon(-1)),
        entry('NCIS', '/rec/c.mp4', noon(-2)),
        entry('NCIS', '/rec/d.mp4', noon(-20)),
      ],
    });
    create();
    await settled();

    const host = fixture.nativeElement as HTMLElement;
    const card = host.querySelector('section[aria-labelledby="repairs-heading"]');
    expect(card, 'a week with repairs gets a card').toBeTruthy();
    // The twenty-day-old repair is outside the week, so the sentence counts the
    // three that are in it — and says they were consecutive nights.
    expect(card!.textContent).toContain('3 repairs in the last 7 days');
    expect(card!.textContent).toContain('3 days in a row');
    expect(card!.querySelector('a')?.getAttribute('href')).toContain('/about');
    // A week of columns: seven, with the quiet ones still drawn, because a gap
    // in a week is the interesting fact.
    const columns = card!.querySelectorAll('.column');
    expect(columns.length).toBe(7);
    expect(card!.querySelectorAll('.column-fill').length).toBe(7);
  });

  it('draws no repair card for a week with nothing repaired', async () => {
    mockShell({
      recovery_repair_log: [
        {
          atMs: Date.now() - 20 * 86_400_000,
          title: 'Bull',
          file: '/rec/old.mp4',
          note: 'capture ended early — 5 min of video for a 60 min window',
          cause: null,
        },
      ],
    });
    create();
    await settled();

    expect(
      (fixture.nativeElement as HTMLElement).querySelector(
        'section[aria-labelledby="repairs-heading"]',
      ),
      'nothing this week, nothing on the dashboard',
    ).toBeNull();
  });

  it('draws a column per day and a bar per ranked row', async () => {
    mockShell();
    create();
    await settled();

    // The activity card draws one column per day; the index card draws its own.
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('section[aria-labelledby="activity-heading"] .column').length).toBe(14);
    const bars = Array.from(
      host.querySelectorAll(
        'section[aria-labelledby="library-heading"] .bar-row',
      ) as NodeListOf<HTMLElement>,
    ).map((row) => row.textContent?.replace(/\s+/g, ' ').trim());
    // Shows (2) + channels (1) + genres (1); the artists are the Music card.
    expect(bars.length).toBe(4);
    expect(bars[0]).toContain('Bull');
    expect(bars[3]).toContain('Drama');
    expect(text()).toContain('The Cure');
    // Empty genre data is an honest line, not a blank panel.
    expect(text()).toContain('Bull');
  });

  it('shows the podcast and DVR pipelines with their counts', async () => {
    mockShell();
    create();
    await settled();

    expect(text()).toContain('Transcribed');
    expect(text()).toContain('Failed');
    expect(fixture.componentInstance.podcastTotal()).toBe(4);
    expect(fixture.componentInstance.dvrTotal()).toBe(3);
  });

  it('re-reads when the analysis worker files a source', async () => {
    mockShell();
    create();
    await settled();
    expect(fixture.componentInstance.analysedWeek()).toBe(3);

    mockShell({
      entity_extraction_get: {
        ...INDEX,
        history: [
          { dayStartMs: NOW - DAY, analysed: 9 },
          { dayStartMs: NOW - 2 * DAY, analysed: 1 },
        ],
      },
    });
    await until(() => eventHandlers.has('entities://updated'));
    eventHandlers.get('entities://updated')?.({});
    await until(() => fixture.componentInstance.analysedWeek() === 10);

    expect(text()).toContain('10 source(s) in 7 days');
  });

  it('re-reads the claims card when the fact-check worker files a verdict', async () => {
    mockShell();
    create();
    await settled();
    expect(fixture.componentInstance.claimTotal()).toBe(12);

    // The worker emits once per source, so only the claims ride the event.
    const before = invoke.mock.calls.length;
    mockShell({
      claim_check_summary: {
        ...CLAIM_SUMMARY,
        corroborated: 9,
        contradicted: 2,
        unverified: 6,
        checkedSources: 5,
      },
    });
    await until(() => eventHandlers.has('factcheck://updated'));
    expect(eventHandlers.has('factcheck://updated')).toBe(true);
    eventHandlers.get('factcheck://updated')?.({});
    // Poll the signal itself: the card is a computed, so it needs no change
    // detection to answer, and a real failure below names the number instead
    // of spinning the whole template for a second.
    for (let i = 0; i < 50 && fixture.componentInstance.claimTotal() !== 17; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    fixture.detectChanges();

    expect(
      eventHandlers.has('factcheck://updated'),
      `handlers: ${[...eventHandlers.keys()].join(', ')}`,
    ).toBe(true);
    const calls = invoke.mock.calls.slice(before).map(([cmd]) => cmd);
    expect(calls).toContain('claim_check_summary');
    expect(fixture.componentInstance.claimTotal()).toBe(17);
    expect(text()).toContain('9 corroborated');
    expect(text()).toContain('2 contradicted');

    // A fact-check event is not a library change: the dashboard's ten reads
    // are not re-run for it, only the card the event is about.
    const after = invoke.mock.calls.slice(before).map(([cmd]) => cmd);
    expect(after).toContain('claim_check_summary');
    expect(after).not.toContain('recordings_list');
  });

  it('names what stopped the failed captures, from the shell\'s own rules', async () => {
    mockShell();
    create();
    await until(() => fixture.componentInstance.causesLoaded());

    expect(fixture.componentInstance.failureTotal()).toBe(1);
    expect(fixture.componentInstance.dvrTrouble()).toBe(0);
    expect(invoke).toHaveBeenCalledWith(
      'recording_failure_diagnosis',
      expect.objectContaining({ filePath: '/recordings/c.mp4' }),
    );
    expect(text()).toContain('What stopped them');
    expect(text()).toContain('AAC-only');
  });

  it('breaks the entity index down by category, kind included', async () => {
    mockShell();
    create();
    await settled();

    expect(fixture.componentInstance.categories()[0]).toMatchObject({
      name: 'Automobile',
      count: 2,
    });
    expect(fixture.componentInstance.unfiledEntities()).toBe(1);
    expect(text()).toContain('Automobile');
    expect(text()).toContain('Organisation');
  });

  it('lists what the library is talking about, with the sentence and its source', async () => {
    mockShell();
    create();
    await settled();

    expect(invoke).toHaveBeenCalledWith('entity_briefing', {
      windowDays: 7,
      limit: 5,
      points: 1,
      profileId: 1,
    });
    expect(text()).toContain('In the news');
    expect(text()).toContain('Honda Passport');
    expect(text()).toContain('The Passport is the roomiest Honda yet.');
    expect(text()).toContain('Car and Driver');
  });

  it('shows which names are rising', async () => {
    mockShell({
      entity_extraction_get: {
        ...INDEX,
        analysis: { ...INDEX.analysis, failed: 2, lastError: 'ollama timed out', lastMs: NOW },
        quotes: { missing: 12, sources: 4, asked: 1, lastMs: NOW - HOUR },
      },
    });
    create();
    await settled();

    expect(invoke).toHaveBeenCalledWith('entity_movers', {
      windowDays: 7,
      limit: 6,
      profileId: 1,
    });
    expect(text()).toContain('Rising names');
    expect(text()).toContain('+4');
    expect(text()).toContain('6 source(s) now · 2 before');
    // The worker's own health (a parked analysis, a quote backlog) belongs in
    // About: the landing page is not where maintenance gets fixed.
    expect(text()).not.toContain('could not be analysed');
    expect(text()).not.toContain('still have no quote');
  });

  it('counts claim verdicts and says how a rising name is being talked about', async () => {
    mockShell({
      entity_movers: [{ ...MOVERS[0], positive: 1, negative: 0, neutral: 2, disputed: 0 }],
    });
    create();
    await settled();

    expect(invoke).toHaveBeenCalledWith('claim_check_summary', { profileId: 1 });
    expect(text()).toContain('Claims checked');
    expect(text()).toContain('7 corroborated');
    expect(text()).toContain('1 contradicted');
    expect(text()).toContain('4 unverified');
    expect(text()).not.toContain('hold claims nothing has checked yet');
    expect(text()).toContain('1 positive · 2 neutral');
  });

  it('opens one verdict into the claims and citations behind it', async () => {
    mockShell();
    create();
    await settled();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('button.claim--ok')).toBeTruthy();
    await fixture.componentInstance.toggleClaimVerdict('corroborated');
    fixture.detectChanges();

    expect(invoke).toHaveBeenCalledWith('claim_checks_list', {
      verdict: 'corroborated',
      limit: 12,
      profileId: 1,
    });
    expect(host.querySelector('.claim-detail')).toBeTruthy();
    expect(text()).toContain('The Passport is roomy.');
    expect(text()).toContain('Another outlet describes the same cabin space.');
    expect(text()).toContain('roomy cabin');
    expect(text()).toContain('Motor Trend');
    // Both sides of the drill-down open the story they came from.
    expect(host.querySelector('.claim-origin a')?.getAttribute('href')).toBe(
      'https://example.test/first',
    );
    expect(host.querySelector('.claim-cite a')?.getAttribute('href')).toBe(
      'https://example.test/second',
    );
    // Each outlet's rate is on screen with its own denominator.
    expect(host.querySelectorAll('.claim-outlets .bar-row').length).toBe(2);
    expect(text()).toContain('58%');
    expect(text()).toContain('7/12 held up');

    // A second press closes it — the same control both opens and closes.
    await fixture.componentInstance.toggleClaimVerdict('corroborated');
    fixture.detectChanges();
    expect(host.querySelector('.claim-detail')).toBeNull();
  });

  it('rates each outlet on its own checks', async () => {
    mockShell();
    create();
    await settled();
    // The outlet summary rides the same read as the pills, so it costs no IPC.
    expect(invoke).toHaveBeenCalledWith('claim_check_summary', { profileId: 1 });
    expect(invoke).not.toHaveBeenCalledWith('claim_outlet_summary', expect.anything());
    expect(text()).toContain('100%');
    expect(text()).toContain('1/1 held up');
  });

  it('draws seven days of verdicts, including the empty ones', async () => {
    mockShell();
    create();
    await settled();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('.claim-trend-day').length).toBe(7);
    expect(host.querySelectorAll('.claim-seg--ok').length).toBe(7);
    // Only the newest day has checks, so only its bar carries height and the
    // last label is the only one on the right edge.
    expect(host.querySelectorAll('.claim-trend-label')[6].textContent?.trim()).not.toBe('');
    expect(host.querySelectorAll('.claim-trend-label')[1].textContent?.trim()).toBe('');
  });

  it('invites the user to record something when the index is empty', async () => {
    mockShell({ recordings_list: [], music_tracks_list: [], podcast_ai_episodes: [] });
    create();
    await settled();

    expect(text()).toContain('Nothing recorded yet');
    expect(text()).toContain('TV guide');
  });

  it('names the Facebook account the Car shopper will hand a search to', async () => {
    mockShell({
      facebook_status: {
        configured: true,
        signedIn: true,
        account: { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null },
        expiresAtMs: NOW + 30 * DAY,
        expired: false,
        scopes: ['public_profile'],
        redirectUri: 'http://127.0.0.1:8781/facebook/callback',
        marketplaceNote: 'Facebook does not let an app read Marketplace listings.',
        note: null,
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector('.dash-facebook');
    // No picture on this account, so the chip wears the car mark instead — and
    // the LABEL itself carries no glyph, so the two are never drawn together.
    expect(chip?.querySelector('.dash-facebook__avatar')).toBeNull();
    expect(chip?.textContent).toContain('🚗');
    expect(chip?.textContent?.trim()).toBe('🚗 Signed in as TheDorey contributors');
    // The chip is short and the sentence behind it is the whole truth, so the
    // dashboard cannot drift from About.
    expect(chip?.getAttribute('title')).toContain('The token is stored on this machine');
    expect(chip?.getAttribute('href')).toBe('/cars');
  });

  it('wears the account’s own picture when the shell carries one', async () => {
    mockShell({
      facebook_status: {
        configured: true,
        signedIn: true,
        account: {
          id: '42',
          name: 'TheDorey contributors',
          email: null,
          pictureUrl: 'https://platform-lookaside.fbsbx.com/x.jpg',
        },
        expiresAtMs: NOW + 30 * DAY,
        expired: false,
        scopes: ['public_profile'],
        redirectUri: 'https://localhost:8743/facebook/callback',
        marketplaceNote: 'Facebook does not let an app read Marketplace listings.',
        note: null,
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector('.dash-facebook');
    // A chip that names a PERSON says whose at a glance; the emoji steps aside
    // rather than being drawn beside a face.
    expect(chip?.querySelector('.dash-facebook__avatar')).not.toBeNull();
    expect(chip?.textContent?.trim()).toBe('Signed in as TheDorey contributors');
  });

  it('draws no Facebook chip on a shell that cannot answer', async () => {
    mockShell();
    create();
    await settled();
    expect((fixture.nativeElement as HTMLElement).querySelector('.dash-facebook')).toBeNull();
  });

  it('draws no Facebook chip before an app exists, because that is /cars\u2019 business', async () => {
    mockShell({ facebook_status: { configured: false } });
    create();
    await settled();
    expect((fixture.nativeElement as HTMLElement).querySelector('.dash-facebook')).toBeNull();
  });

  it('names the USB link beside the box\u2019s sound and display, with the ports to re-seat', async () => {
    localStorage.removeItem(USB_SEEN_KEY);
    mockShell({
      usb_health: {
        probed: true,
        sdr: { present: true, port: '1-8', product: 'RTL2838 DVB-T' },
        tuner: { present: true, port: '1-5', product: 'Hauppauge WinTV tuner' },
        missing: [],
        note: '',
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>('.dash-usb');
    expect(chip?.textContent).toContain('tuner + SDR');
    // The link goes to the card that explains it, and its tooltip names the
    // sockets — "on the bus" says nothing about what to re-seat.
    expect(chip?.getAttribute('href')).toBe('/about');
    expect(chip?.getAttribute('title')).toContain('tuner on 1-5');
    expect(chip?.getAttribute('title')).toContain('SDR on 1-8');
    expect(chip?.className).not.toContain('dash-usb--warn');
    // One read recorded both, so the next absence is news.
    expect(JSON.parse(localStorage.getItem(USB_SEEN_KEY) || '[]')).toEqual(
      expect.arrayContaining(['sdr', 'tuner']),
    );
  });

  it('never accuses a box of missing an SDR it has never had', async () => {
    localStorage.setItem(USB_SEEN_KEY, JSON.stringify(['tuner']));
    mockShell({
      usb_health: {
        probed: true,
        sdr: { present: false, port: null, product: null },
        tuner: { present: true, port: '1-5', product: 'Hauppauge WinTV tuner' },
        missing: ['sdr'],
        note: 'The SDR is not on the USB bus, so radio cannot work.',
      },
    });
    create();
    await settled();

    // The chip names the tuner and says nothing about a fault: a desktop with
    // no SDR is not broken, and the banner follows the same rule.
    const chip = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>('.dash-usb');
    expect(chip?.textContent).toContain('tuner');
    expect(chip?.textContent).not.toContain('missing');
    expect(chip?.className).not.toContain('dash-usb--warn');
  });

  it('turns the USB chip red for a device this machine has had, in the shell\u2019s words', async () => {
    localStorage.setItem(USB_SEEN_KEY, JSON.stringify(['sdr', 'tuner']));
    mockShell({
      usb_health: {
        probed: true,
        sdr: { present: false, port: null, product: null },
        tuner: { present: true, port: '1-5', product: 'Hauppauge WinTV tuner' },
        missing: ['sdr'],
        note: 'The SDR is not on the USB bus, so radio cannot work.',
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>('.dash-usb');
    expect(chip?.textContent).toContain('SDR missing');
    expect(chip?.className).toContain('dash-usb--warn');
    expect(chip?.getAttribute('title')).toContain('The SDR is not on the USB bus');
  });

  it('puts one chip on the dashboard per saved trip, each opening its own check', async () => {
    mockShell({
      az511_trips_get: JSON.stringify([
        { name: 'Phoenix to Tucson', toLat: 32.2226, toLon: -110.9747, miles: 10, roads: true },
        { name: 'Flagstaff', toLat: 35.1983, toLon: -111.6513, miles: 5 },
      ]),
    });
    create();
    await settled();

    const chips = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLAnchorElement>('.dash-route'),
    );
    // ONE per trip: a kiosk checks the drive it cares about, not whichever row
    // a single chip happened to name.
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent).toContain('Phoenix to Tucson · not checked yet');
    expect(chips[1].textContent).toContain('Flagstaff · not checked yet');
    // The panel opens ON ARRIVAL, and the press names the trip to check — that
    // is what makes a chip one press rather than a page plus a row to find.
    expect(chips[0].getAttribute('href')).toContain('/world?az511=1');
    expect(chips[0].getAttribute('href')).toContain('trip=Phoenix%20to%20Tucson');
    expect(chips[0].getAttribute('title')).toContain('not checked yet');
  });

  it('quotes what the last check found, because a distance is not arithmetic', async () => {
    mockShell({
      az511_trips_get: JSON.stringify([
        // Two trips, one checked: the chip names the check that happened, not
        // whichever row sorts first.
        {
          name: 'Phoenix to Tucson',
          toLat: 32.2226,
          toLon: -110.9747,
          miles: 10,
          fromLat: 33.4484,
          fromLon: -112.074,
          lastMiles: 106,
          lastCameras: 155,
          lastCheckedMs: 1_700_000_000_000,
        },
        { name: 'Flagstaff', toLat: 35.1983, toLon: -111.6513, miles: 5 },
      ]),
    });
    create();
    await settled();

    const chips = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLAnchorElement>('.dash-route'),
    );
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent).toContain('Phoenix to Tucson · 106 mi · 155 cameras');
    // The check that never ran says so, instead of borrowing the other's miles.
    expect(chips[1].textContent).toContain('Flagstaff · not checked yet');
    expect(chips[1].getAttribute('title')).toContain('not checked yet');
    expect(chips[0].getAttribute('title')).toContain('106 mi, 155 cameras');
  });

  it('draws no route chip on a box with no saved trip', async () => {
    mockShell();
    create();
    await settled();
    expect(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.dash-route'),
    ).toHaveLength(0);
  });

  it('caps the trip chips and says how many it left for the map', async () => {
    mockShell({
      az511_trips_get: JSON.stringify(
        Array.from({ length: 5 }, (_, index) => ({
          name: `Trip ${index + 1}`,
          toLat: 33 + index / 100,
          toLon: -112,
          miles: 2,
        })),
      ),
    });
    create();
    await settled();

    // Three named chips plus one "more" pill: the header row is not a list, and
    // the pill says how many the cap left rather than hiding them silently.
    const chips = (fixture.nativeElement as HTMLElement).querySelectorAll('.dash-route');
    expect(chips).toHaveLength(4);
    const more = (fixture.nativeElement as HTMLElement).querySelector('.dash-route--more');
    expect(more?.textContent).toContain('+2 more');
    expect(more?.getAttribute('href')).toContain('/world?az511=1');
  });

  it('says how many YouTube searches the day has left, before anyone opens the page', async () => {
    mockShell({
      youtube_status: {
        configured: true,
        keyed: false,
        searchable: true,
        signedIn: true,
        channel: { id: 'UC1', title: 'Derek', thumbnailUrl: null },
        expiresAtMs: NOW + 30 * DAY,
        expired: false,
        scopes: ['https://www.googleapis.com/auth/youtube'],
        redirectUri: 'http://127.0.0.1:8784/youtube/callback',
        scopeNote: '',
        quotaNote: '',
        quota: {
          unitsSpent: 9_800,
          unitsLimit: 10_000,
          unitsLeft: 200,
          searchesToday: 98,
          searchesLeft: 2,
          warn: true,
          note: 'Only 2 searches left today — Google resets at midnight Pacific.',
        },
        note: null,
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector('.dash-youtube');
    expect(chip?.textContent).toContain('2 YouTube searches left');
    // The short label is the count; the shell's own sentence is behind it.
    expect(chip?.getAttribute('title')).toContain('midnight Pacific');
    expect(chip?.classList.contains('dash-youtube--warn')).toBe(true);
    expect(chip?.getAttribute('href')).toBe('/youtube');
  });

  it('names what this box remembers when nothing is starred and no key is set', async () => {
    mockShell({
      // No account and no key: nothing can search, so there is no allowance to
      // report — and the local record is the only YouTube fact left.
      youtube_status: {
        configured: false,
        keyed: false,
        searchable: false,
        signedIn: false,
        quota: {
          unitsSpent: 0,
          unitsLimit: 10_000,
          unitsLeft: 10_000,
          searchesToday: 0,
          searchesLeft: 100,
          warn: false,
          note: '',
        },
      },
      youtube_history: {
        searches: [{ query: 'cats', atMs: NOW - 5 * 60_000 }],
        watched: [],
        saved: [],
      },
    });
    create();
    await settled();

    const element = fixture.nativeElement as HTMLElement;
    // Its own class, never `.dash-youtube`: a spec owns that locator, and the
    // quota chip is absent here anyway.
    expect(element.querySelector('.dash-youtube')).toBeNull();
    const kept = element.querySelector('.dash-youtube-kept');
    expect(kept?.textContent).toContain('cats');
    expect(kept?.getAttribute('href')).toBe('/youtube');
    expect(kept?.getAttribute('title')).toContain('kept on this box');
  });

  it('names the video kept on this box ahead of a recent question, capped', async () => {
    mockShell({
      youtube_history: {
        searches: [{ query: 'cats', atMs: NOW - 60_000 }],
        watched: [],
        saved: [
          {
            video: {
              videoId: 'abc123',
              title: 'A very long documentary about something or other entirely',
              channel: 'C',
              description: '',
              publishedAt: null,
              thumbnailUrl: null,
            },
            atMs: NOW - HOUR,
          },
          {
            video: {
              videoId: 'def456',
              title: 'Second',
              channel: 'C',
              description: '',
              publishedAt: null,
              thumbnailUrl: null,
            },
            atMs: NOW - 2 * HOUR,
          },
        ],
      },
    });
    create();
    await settled();

    const kept = (fixture.nativeElement as HTMLElement).querySelector('.dash-youtube-kept');
    // A star was a choice, so it leads; the count of the rest is beside it.
    expect(kept?.textContent).toContain('★');
    expect(kept?.textContent).toContain('+1');
    expect(kept?.textContent).toContain('A very long documentary');
    // Capped, or one long video name pushes the whole row apart.
    expect((kept?.textContent ?? '').trim().length).toBeLessThanOrEqual(50);
    expect(kept?.getAttribute('title')).toContain('no Google account');
  });

  it('draws no YouTube chip until somebody is signed in', async () => {
    mockShell({
      youtube_status: {
        configured: true,
        keyed: false,
        searchable: false,
        signedIn: false,
        quota: {
          unitsSpent: 0,
          unitsLimit: 10_000,
          unitsLeft: 10_000,
          searchesToday: 0,
          searchesLeft: 100,
          warn: false,
          note: '',
        },
      },
    });
    create();
    await settled();
    expect((fixture.nativeElement as HTMLElement).querySelector('.dash-youtube')).toBeNull();
  });

  it('says a followed channel posted, even on a box with no YouTube account', async () => {
    mockShell({
      // No account and no key: a follow is a LOCAL row and needs neither, which
      // is the whole point of the feature this chip reports.
      youtube_status: {
        configured: false,
        keyed: false,
        searchable: false,
        signedIn: false,
        quota: {
          unitsSpent: 0,
          unitsLimit: 10_000,
          unitsLeft: 10_000,
          searchesToday: 0,
          searchesLeft: 100,
          warn: false,
          note: '',
        },
      },
      youtube_subscriptions: [
        {
          channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
          title: 'Duck Dynamics',
          thumbnailUrl: null,
          addedMs: NOW - 3 * DAY,
          lastPollMs: NOW - 10 * 60_000,
          lastError: null,
          newCount: 2,
          videoCount: 15,
          latest: null,
        },
      ],
    });
    create();
    await settled();

    const element = fixture.nativeElement as HTMLElement;
    const chip = element.querySelector('.dash-youtube-follows');
    expect(chip?.textContent).toContain('1 channel followed · 2 new videos');
    expect(chip?.getAttribute('href')).toBe('/youtube');
    // The tooltip carries the thing a person needs to believe the number:
    // this costs no account and no quota, and it names who posted.
    expect(chip?.getAttribute('title')).toContain('no Google account');
    expect(chip?.getAttribute('title')).toContain('Duck Dynamics');
    // Nothing here can spend a search, so the allowance chip stays absent.
    expect(element.querySelector('.dash-youtube')).toBeNull();
  });

  it('draws no follow chip until a channel is followed', async () => {
    mockShell();
    create();
    await settled();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.dash-youtube-follows'),
    ).toBeNull();
  });

  it('names a Twitch app that still needs its one code', async () => {
    mockShell({
      twitch_status: {
        configured: true,
        canMint: false,
        needsAuthorization: true,
        connected: false,
        expiresAtMs: null,
        searchNote: '',
        note: null,
      },
    });
    create();
    await settled();

    const host = fixture.nativeElement as HTMLElement;
    const chip = host.querySelector('.dash-twitch-app');
    expect(chip?.textContent).toContain('Twitch needs authorizing');
    // The one state that needs a person is the one that is coloured.
    expect(chip?.classList.contains('dash-twitch-app--warn')).toBe(true);
    expect(chip?.getAttribute('href')).toBe('/twitch');
    expect(chip?.getAttribute('title')).toContain('twitch.tv/activate');
    // A follow is a different fact: nothing is followed here, so no follows
    // chip — and the app chip must not have been drawn as one.
    expect(host.querySelector('.dash-twitch')).toBeNull();
  });

  it('says Twitch is connected once the shell holds its token', async () => {
    mockShell({
      twitch_status: {
        configured: true,
        canMint: false,
        needsAuthorization: false,
        connected: true,
        expiresAtMs: NOW + HOUR,
        searchNote: '',
        note: null,
      },
    });
    create();
    await settled();

    const chip = (fixture.nativeElement as HTMLElement).querySelector('.dash-twitch-app');
    expect(chip?.textContent).toContain('Twitch connected');
    expect(chip?.classList.contains('dash-twitch-app--warn')).toBe(false);
    // A Public app's token is renewed by the shell, which is the fact that
    // makes the chip safe to show without a person's involvement.
    expect(chip?.getAttribute('title')).toContain('renews the token');
  });

  it('draws no Twitch app chip on a box with no Twitch application', async () => {
    mockShell();
    create();
    await settled();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.dash-twitch-app'),
    ).toBeNull();
  });

  it('explains that the charts need the desktop app in a plain browser', () => {
    useShell('browser');
    mockShell();
    create();

    expect(text()).toContain('desktop app');
    expect((fixture.nativeElement as HTMLElement).querySelector('.kpi-grid')).toBeNull();
  });
});
