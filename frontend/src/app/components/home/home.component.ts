import { MediaHubComponent } from './media-hub.component';
import { Component, OnDestroy, OnInit, computed, effect, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { RouterLink } from '@angular/router';

import { FacebookStatus } from '../../models/car-shopper.model';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { facebookChipLabel, facebookSentence } from '../../services/facebook-status.util';
import { followsChip, keptChip, quotaChip } from '../../models/youtube.model';
import {
  TwitchFollow,
  TwitchStatus,
  twitchConnectionChip,
  twitchFollowsChip,
} from '../../models/twitch.model';
import type { YoutubeHistory, YoutubeStatus, YoutubeSub } from '../../models/youtube.model';

import {
  DvrScheduleRow,
  LibraryRecordingRow,
  NativeMediaService,
} from '../../services/native-media.service';
import { HardwareOutputStatus, NativeBridgeService } from '../../services/native-bridge.service';
import type { PodcastAiEpisode } from '../../models/podcast-ai.model';
import { ProfileService, profileIcon } from '../../services/profile.service';
import {
  rememberDevices,
  usbChip as usbChipFor,
  type UsbHealth,
} from '../../models/usb-health.model';
import { VicinityAlertsService } from '../../services/vicinity-alerts.service';
import { parseRouteTrips } from '../../services/az511.util';
import type { RouteTrip } from '../../services/az511.util';
import {
  ageText,
  alertTone,
  forecastHeadline,
  toneWord,
} from '../../services/weather-forecast.util';
import {
  activityWindowDays,
  causeBuckets,
  categoryBuckets,
  dailyActivity,
  dvrSlices,
  failureActivity,
  formatBytes,
  formatHours,
  indexTrend,
  libraryTotals,
  maxCount,
  podcastSlices,
  relativeAge,
  sharePercent,
  shortLabel,
  sumCount,
  topArtists,
  topBy,
} from '../../services/home-insights.util';

type IndexRead = Awaited<ReturnType<NativeMediaService['entityExtraction']>>;
import {
  repairCompareLine,
  repairTrend,
  repairTrendLine,
  repairWeekCompare,
} from '../../services/repair-trend.util';

type BriefingRead = Awaited<ReturnType<NativeMediaService['entityBriefing']>>;
type RepairRead = Awaited<ReturnType<NativeBridgeService['recoveryRepairLog']>>;
type MoverRead = Awaited<ReturnType<NativeMediaService['entityMovers']>>;
type ClaimSummaryRead = Awaited<ReturnType<NativeMediaService['claimCheckSummary']>>;
type ClaimRowsRead = Awaited<ReturnType<NativeMediaService['claimChecksList']>>;
type ClaimVerdict = 'corroborated' | 'contradicted' | 'unverified';

/** How many failed captures the dashboard asks the shell to explain. */
const FAILURE_CAUSE_READS = 8;

/** How many trip chips the dashboard draws before the map's own list takes over. */
const ROUTE_CHIPS_MAX = 3;

/**
 * A chip names ONE trip, so a very long name is shortened rather than pushing
 * the rest of the header row apart.
 */
function shortTripName(name: string): string {
  const text = name.trim();
  return text.length > 26 ? `${text.slice(0, 25).trimEnd()}…` : text;
}

/** One tile in the "at a glance" row: a number, what it counts, and where to dig. */
interface Kpi {
  label: string;
  value: string;
  detail: string;
  link: string;
}

/** One streaming service's mark: name, link, monogram and its own colours. */
interface StreamingService {
  name: string;
  url: string;
  mark: string;
  colour: string;
  ink: string;
}

/**
 * The home page is a dashboard over the app's OWN index: captures, songs,
 * subscribed episodes, the DVR queue and the entity index.
 *
 * Every number comes from a command the shell already exposes for another page
 * — `recordings_list`, `music_tracks_list`, `podcast_ai_episodes`,
 * `dvr_schedules_list`, `entity_extraction_get` — so the dashboard costs one
 * read each and never touches a network or a model. The aggregation itself is
 * pure (`home-insights.util`), which is what makes the bars testable without a
 * shell or a browser.
 */
@Component({
  selector: 'app-home',
  templateUrl: './home.component.html',
  styleUrls: ['./home.component.css'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [RouterLink, ProxiedArtworkDirective, MediaHubComponent],
})
export class HomeComponent implements OnInit, OnDestroy {
  readonly nativeMedia = inject(NativeMediaService);
  private readonly bridge = inject(NativeBridgeService);
  /**
   * The entity index is PER PROFILE, so the knowledge cards read the active
   * one — otherwise the dashboard can show another profile's index beside the
   * entities page that reads the right one (bench 2026-11-05).
   */
  private readonly profiles = inject(ProfileService);

  /** Which profile the numbers on screen were read for (0 = nothing read). */
  private loadedProfile = 0;

  /** The dashboard's inputs, one signal per shell read. */
  readonly captures = signal<LibraryRecordingRow[]>([]);
  readonly tracks = signal<Awaited<ReturnType<NativeMediaService['musicTracks']>>>([]);
  readonly episodes = signal<PodcastAiEpisode[]>([]);
  readonly dvr = signal<DvrScheduleRow[]>([]);
  readonly index = signal<IndexRead | null>(null);
  readonly summaries = signal<Awaited<ReturnType<NativeMediaService['entitiesList']>>>([]);
  /** What the library is talking about now (one shell read, never a model). */
  readonly briefing = signal<BriefingRead>(null);

  /**
   * The third-party services a person already pays for.
   *
   * A kiosk has no app store and no desktop dock, so this row is the shortest
   * route from "what can I watch" to the service itself. On the box's browser
   * kiosk the tile opens the site in its own Chromium window on the TV, so the
   * app page (voice and the phone remote) stays loaded behind it; the desktop
   * shell opens its in-app browser, and a LAN tab opens its own tab. Nothing
   * here reads a shell command or a credential.
   */
    readonly streamingServices: readonly StreamingService[] = [
    { name: 'Netflix', url: 'https://www.netflix.com', mark: 'N', colour: '#e50914', ink: '#fff' },
    { name: 'Paramount+', url: 'https://www.paramountplus.com', mark: 'P+', colour: '#0064ff', ink: '#fff' },
    { name: 'Disney+', url: 'https://www.disneyplus.com', mark: 'D+', colour: '#113ccf', ink: '#fff' },
    { name: 'Hulu', url: 'https://www.hulu.com', mark: 'H', colour: '#1ce783', ink: '#05221a' },
    { name: 'Prime Video', url: 'https://www.primevideo.com', mark: 'PV', colour: '#00a8e1', ink: '#012b36' },
    { name: 'Max', url: 'https://www.max.com', mark: 'max', colour: '#5c2d91', ink: '#fff' },
    { name: 'Peacock', url: 'https://www.peacocktv.com', mark: 'P', colour: '#f5c518', ink: '#231d00' },
    { name: 'Apple TV+', url: 'https://tv.apple.com', mark: 'tv+', colour: '#2b2b2b', ink: '#fff' },
  ];

  /**
   * A streaming tile pressed on the browser kiosk. Anywhere else the plain link
   * is right (desktop in-app browser, LAN tab), so only the kiosk is taken
   * over here; if the shell cannot open the window the tab navigates instead.
   */
  openStreaming(event: Event, service: StreamingService): void {
    if (!this.bridge.onKioskScreen()) {
      return;
    }
    event.preventDefault();
    void this.bridge.openStreamingWindow(service.url).then((started) => {
      if (!started) {
        window.location.assign(service.url);
      }
    });
  }
  /** Names gaining attention: this week's sources against the week before. */
  readonly movers = signal<MoverRead>([]);
  /** Verdict counts across the library's claim checks (one read, no model). */
  readonly claims = signal<ClaimSummaryRead>(null);

  /**
   * The recovery pass's repairs, for the WEEK.
   *
   * About's row is the record and stays the place a person reads it; this is the
   * shape, because "three nights running" is what sends somebody to look at the
   * feed while a list of rows reads as three separate accidents — and the home
   * page is where they look first. Nothing is drawn for a week with no repair.
   */
  readonly repairs = signal<RepairRead>([]);
  readonly repairWeek = computed(() => repairTrend(this.repairs(), Date.now(), 7));
  readonly repairWeekPeak = computed(() =>
    Math.max(1, ...this.repairWeek().days.map((day) => day.count)),
  );
  readonly repairWeekSentence = computed(() => repairTrendLine(this.repairWeek(), 7));
  /**
   * The week against the one before it. A card that only counts cannot say
   * whether a feed has STARTED failing — "3 this week" over 3 last week is a
   * steady fault and over 0 is a new one — and the comparison reads the same
   * entries, so it can never describe a different record than the bars.
   */
  readonly repairCompareLine = computed(() =>
    repairCompareLine(repairWeekCompare(this.repairs())),
  );
  /** The verdict whose claims are open, and the rows behind it (null = reading). */
  readonly claimVerdict = signal<ClaimVerdict | null>(null);
  readonly claimRows = signal<ClaimRowsRead | null>(null);
  /** The overlay's own forecast poll — the dashboard reads it, never asks again. */
  private readonly vicinity = inject(VicinityAlertsService);
  readonly output = signal<HardwareOutputStatus | null>(null);
  /**
   * The USB link, beside the box's sound and display: on a kiosk the tuner and
   * the SDR are the OTHER two halves of "can this box do its job", and a cable
   * is a fault nothing on this page could say otherwise. `usb_health` is a
   * sysfs read in the shell — never `rtl_test` — so it is safe on every open.
   */
  readonly usb = signal<UsbHealth | null>(null);
  /** The devices this machine has enumerated before, which is what makes an
   *  absence news rather than a desktop's normal shape. */
  readonly usbSeen = signal<string[]>([]);
  readonly usbChip = computed(() => usbChipFor(this.usb(), this.usbSeen()));
  /**
   * The Facebook account behind the Car shopper's Marketplace hand-off.
   *
   * Read here because a kiosk box lands on `/` and the question that follows a
   * dead Marketplace search ("am I even signed in?") was answered only inside
   * About or on `/cars`. One read, no model, no lookup.
   */
  readonly facebook = signal<FacebookStatus | null>(null);

  /**
   * Today's YouTube allowance, as the shell counts it.
   *
   * A kiosk lands on `/`, and "how many searches has the day got left?" is the
   * one fact that changes whether somebody asks the assistant for something.
   * Drawn only once an account is SIGNED IN: an unsigned box spends nothing,
   * and a chip about a page it cannot use is noise. One cheap read, no quota,
   * no model.
   */
  readonly youtube = signal<YoutubeStatus | null>(null);
  readonly youtubeChip = computed(() => {
    const status = this.youtube();
    // A KEY-only box searches too, and its allowance is the one that runs out
    // first (one project's 10,000 units are shared by every install using it).
    return status?.searchable ? quotaChip(status.quota) : null;
  });
  /**
   * What this box REMEMBERS, which is the only thing a box with no account and
   * no key has to show. Drawn without `searchable` on purpose: a fresh
   * anonymous box that has already played something must not read as a page
   * that knows nothing, and a starring is the one YouTube fact that has no
   * credential behind it at all.
   */
  readonly youtubeMemory = signal<YoutubeHistory | null>(null);
  readonly youtubeKept = computed(() => keptChip(this.youtubeMemory()));
  /**
   * The channels THIS profile follows, and what they posted.
   *
   * Following is the one YouTube feature with no credential behind it, so a box
   * that has never signed in can still say a channel posted — and the bell is a
   * passing notice while a chip is still there an hour later.
   */
  readonly follows = signal<YoutubeSub[] | null>(null);
  readonly followsChip = computed(() => followsChip(this.follows()));
  /**
   * The Twitch channels this profile follows, and who is live.
   *
   * A follow is local, so the chip exists with no Twitch credential at all; the
   * live count is one `streams` read the shell caches for a couple of minutes,
   * which is why the dashboard may ask on every open.
   */
  readonly twitchFollows = signal<TwitchFollow[] | null>(null);
  readonly twitchChip = computed(() => twitchFollowsChip(this.twitchFollows()));
  /**
   * The Twitch APPLICATION's own state — a client id, a secret, a token — which
   * is a different fact from the channels this box follows. A Public app sits
   * unauthorized until one code is typed, and nothing else on the dashboard
   * would say so before a search failed.
   */
  readonly twitchApp = signal<TwitchStatus | null>(null);
  readonly twitchAppChip = computed(() => twitchConnectionChip(this.twitchApp()));

  /**
   * The AZ 511 trips saved for the map's route check.
   *
   * They live on the BOX (a pref), so the kiosk and a phone share one list, and
   * a trip saved from the sofa is one press from the traffic panel. Read here
   * because a kiosk lands on `/` and the map is two presses away; nothing on
   * this chip reads the camera feed, the key or a routing service.
   */
  readonly routeTrips = signal<RouteTrip[]>([]);
  /**
   * One chip per saved trip, so a kiosk can check the drive it cares about in
   * ONE press: each link carries `?az511=1&trip=<name>`, which opens the map's
   * traffic panel and checks that trip on arrival.
   *
   * Per-trip rather than one cycling chip on purpose: a cycling label needs a
   * dashboard interval, and a tick-built aria-label once cost NG0100 on this
   * page. The numbers are quoted from the trip's LAST check and never derived
   * from the corridor width — a trip nobody has checked says so.
   */
  readonly routeChips = computed(() =>
    this.routeTrips()
      .slice(0, ROUTE_CHIPS_MAX)
      .map((trip) => {
        const checked = trip.lastMiles !== undefined && trip.lastCameras !== undefined;
        const cameras = trip.lastCameras === 1 ? 'camera' : 'cameras';
        return {
          name: trip.name,
          text: checked
            ? `${shortTripName(trip.name)} · ${trip.lastMiles} mi · ${trip.lastCameras} ${cameras}`
            : `${shortTripName(trip.name)} · not checked yet`,
          hint: checked
            ? `${trip.name} — ${trip.lastMiles} mi, ${trip.lastCameras} ${cameras} on the last check. Press to open the map and check it again.`
            : `${trip.name} — not checked yet. Press to check its cameras on the map.`,
          params: { az511: 1, trip: trip.name },
        };
      }),
  );
  /** Trips the cap left out, so the row never presents itself as the whole list. */
  readonly routeChipOverflow = computed(() =>
    Math.max(0, this.routeTrips().length - ROUTE_CHIPS_MAX),
  );

  /**
   * Why the newest failed captures stopped, as the shell's rules answered.
   * Bounded on purpose: this is a chart of causes, not a library scan.
   */
  readonly failureCauses = signal<{ cause: string | null; stoppedOutside: boolean }[]>([]);
  readonly causesLoaded = signal(false);

  readonly loading = signal(false);
  readonly lastReadMs = signal(0);

  /**
   * Whose numbers these are.
   *
   * Two of the cards (subscribed episodes, the knowledge index) are read for the
   * active profile, and that profile's index is a different size by a factor on
   * the same box — so the dashboard that reads it has to name it. Empty (no
   * chip) when the shell has no profile, rather than inventing "Default".
   */
  readonly profileName = computed(() => {
    const profile = this.profiles.activeProfile?.() ?? null;
    const name = (profile?.name ?? '').trim();
    return name ? `${profileIcon(profile?.icon)} ${name}` : '';
  });

  /** The dashboard's own words for it: a chip, with the full sentence behind it. */
  readonly facebookChip = computed(() => facebookChipLabel(this.facebook()));
  readonly facebookHint = computed(() => facebookSentence(this.facebook()));

  /**
   * The area's weather, from the read the overlay already polls — no second
   * call, and no extra command for a page that already reads eleven things.
   *
   * A replayed answer (the service refused, so the shell replayed its last good
   * read) carries its age, so a card is never silently a day old.
   */
  readonly forecastChip = computed(() => {
    const forecast = this.vicinity.forecast();
    const text = forecastHeadline(forecast);
    if (!text) {
      return null;
    }
    const place = (forecast?.place ?? '').trim();
    const line = [text, place].filter(Boolean).join(' · ');
    const age = ageText(forecast?.ageMinutes ?? null);
    // A warning near the visitor tones the chip here too: a restarted kiosk
    // lands on the dashboard, and one alert must not be visible on one surface
    // and invisible on another.
    const tone = alertTone(this.vicinity.alerts());
    const word = toneWord(tone);
    const alert = word
      ? (this.vicinity
          .alerts()
          .find(
            (near) => near.kind === 'weather' && (near.severity ?? '').trim().toLowerCase() === tone,
          ) ?? null)
      : null;
    return {
      text: line,
      age,
      tone,
      word,
      hint: [line, age, alert?.title].filter(Boolean).join(' · '),
    };
  });

  // ---- Derived charts -------------------------------------------------
  readonly totals = computed(() => libraryTotals(this.captures()));
  /** The charts' span: 14 days, or enough to actually reach the newest capture. */
  readonly windowDays = computed(() => activityWindowDays(this.captures()));
  readonly daily = computed(() => dailyActivity(this.captures(), this.windowDays()));
  readonly maxDaily = computed(() => maxCount(this.daily()));
  readonly dailyTotal = computed(() => sumCount(this.daily()));
  /** Hours INSIDE the window — the tiles above count the whole library. */
  readonly dailyHours = computed(() =>
    this.daily().reduce((total, day) => total + day.hours, 0),
  );

  readonly shows = computed(() => topBy(this.captures(), 'title', 6));
  readonly channels = computed(() => topBy(this.captures(), 'channel', 6));
  readonly genres = computed(() => topBy(this.captures(), 'genre', 6));
  readonly maxShows = computed(() => maxCount(this.shows()));
  readonly maxChannels = computed(() => maxCount(this.channels()));
  readonly maxGenres = computed(() => maxCount(this.genres()));

  readonly artists = computed(() => topArtists(this.tracks(), 6));
  readonly maxArtists = computed(() => maxCount(this.artists()));

  readonly podcasts = computed(() => podcastSlices(this.episodes()));
  readonly podcastTotal = computed(() => sumCount(this.podcasts()));
  readonly transcribed = computed(
    () => this.episodes().filter((episode) => episode.transcriptState === 'done').length,
  );

  readonly dvrStates = computed(() => dvrSlices(this.dvr()));
  readonly dvrTotal = computed(() => sumCount(this.dvrStates()));
  readonly upcoming = computed(
    () => this.dvr().filter((row) => row.status === 'scheduled' || row.status === 'recording').length,
  );
  /**
   * Troubled airings in the DVR queue. The failure chart reads the recording
   * INDEX, so a library with nothing failed beside a queue full of failures is
   * a real, confusing shape — the card has to say which table it read.
   */
  readonly dvrTrouble = computed(
    () =>
      this.dvr().filter((row) =>
        ['failed', 'missed', 'interrupted'].includes((row.status ?? '').trim().toLowerCase()),
      ).length,
  );

  readonly entityDays = computed(() => indexTrend(this.index()?.history ?? []));
  readonly maxEntities = computed(() => maxCount(this.entityDays()));

  /** The widest recent reach, so the mover bars share one scale. */
  readonly maxMover = computed(() => Math.max(1, ...this.movers().map((row) => row.recent)));
  readonly claimTotal = computed(() => {
    const c = this.claims();
    return c ? c.corroborated + c.contradicted + c.unverified : 0;
  });
  readonly claimTrend = computed(() => this.claims()?.trend ?? []);
  readonly claimTrendMax = computed(() =>
    Math.max(1, ...this.claimTrend().map((d) => d.corroborated + d.contradicted + d.unverified)),
  );
  readonly claimTrendTotal = computed(() =>
    this.claimTrend().reduce((total, d) => total + d.corroborated + d.contradicted + d.unverified, 0),
  );
  /**
   * Each outlet's corroboration rate over its own checks. The rate is computed
   * here from the three counts, so the card never shows a percentage whose
   * denominator it cannot state.
   */
  readonly claimOutlets = computed(() =>
    (this.claims()?.outlets ?? []).map((row) => {
      const total = row.corroborated + row.contradicted + row.unverified;
      return {
        ...row,
        total,
        rate: total ? Math.round((row.corroborated / total) * 100) : 0,
      };
    }),
  );
  readonly analysedWeek = computed(() => sumCount(this.entityDays()));

  // ---- Failures, and what the index is about -------------------------
  readonly failureDays = computed(() => failureActivity(this.captures(), this.windowDays()));
  readonly failureTotal = computed(() => sumCount(this.failureDays()));
  readonly maxFailureDays = computed(() => maxCount(this.failureDays()));
  readonly causes = computed(() => causeBuckets(this.failureCauses()));
  readonly maxCause = computed(() => maxCount(this.causes()));

  readonly categories = computed(() => categoryBuckets(this.summaries()));
  readonly maxCategory = computed(() => maxCount(this.categories()));
  readonly filedEntities = computed(() => sumCount(this.categories()));
  readonly unfiledEntities = computed(
    () => this.summaries().filter((row) => !(row.category ?? '').trim()).length,
  );

  readonly kpis = computed<Kpi[]>(() => {
    const totals = this.totals();
    const songHours = this.tracks().reduce(
      (total, track) => total + Math.max(0, track.durationSeconds ?? 0),
      0,
    ) / 3600;
    return [
      {
        label: 'Captures',
        value: String(totals.captures),
        detail: `${formatHours(totals.hours)} recorded`,
        link: '/iptv/recordings',
      },
      {
        label: 'Library size',
        value: formatBytes(totals.bytes),
        detail: totals.channels === 1 ? '1 channel' : `${totals.channels} channels`,
        link: '/iptv/recordings',
      },
      {
        label: 'Songs',
        value: String(this.tracks().length),
        detail: `${formatHours(songHours)} of music`,
        link: '/music',
      },
      {
        label: 'Episodes transcribed',
        value: String(this.transcribed()),
        detail: `of ${this.episodes().length} captured`,
        link: '/podcasts/subscribed',
      },
      {
        label: 'Sources analysed',
        value: String(this.analysedWeek()),
        detail: 'in the last 7 days',
        link: '/entities',
      },
      {
        label: 'Scheduled',
        value: String(this.upcoming()),
        detail: 'upcoming and recording',
        link: '/iptv/recordings',
      },
    ];
  });

  /** Nothing at all in the index: the charts would be empty boxes. */
  readonly empty = computed(
    () => this.captures().length === 0 && this.tracks().length === 0 && this.episodes().length === 0,
  );

  constructor() {
    // The podcast pipeline and the entity index are PER PROFILE, so switching
    // the picker re-reads instead of leaving the previous profile's numbers on
    // screen until a reload. The captures, songs and DVR queue are one library
    // for the machine (the footnote says so), which is why those cards do not
    // move with the picker — pretending otherwise would invent a scope the
    // shell does not have.
    effect(() => {
      const profile = this.profiles.activeProfileId();
      if (!this.loadedProfile || profile === this.loadedProfile) {
        return;
      }
      void this.load();
    });
  }

  ngOnInit(): void {
    void this.load();
    void this.listenShellEvents();
  }

  ngOnDestroy(): void {
    this.unlistenEntities?.();
    this.unlistenEntities = null;
    this.unlistenFactcheck?.();
    this.unlistenFactcheck = null;
  }

  private unlistenEntities: (() => void) | null = null;
  private unlistenFactcheck: (() => void) | null = null;
  /** A fact-check event that arrived while the claims card was already reading. */
  private claimsDirty = false;
  private claimsReading = false;

  /**
   * One pass over the shell's index. Every read is independent, and a read
   * that fails (an older shell without the command) leaves its chart empty
   * rather than taking the page down.
   */
  async load(): Promise<void> {
    if (!this.nativeMedia.available || this.loading()) {
      return;
    }
    const profile = this.profiles.activeProfileId();
    this.loading.set(true);
    this.loadedProfile = profile;
    try {
      const [captures, tracks, episodes, dvr, index, briefing, movers, summaries, output, usb, claims, repairs, facebook, youtube, youtubeMemory, follows, twitchFollows, twitchApp, tripsText] =
        await Promise.all([
        this.nativeMedia.recordingsLibrary(),
        this.nativeMedia.musicTracks().catch(() => []),
        this.nativeMedia.podcastAiEpisodes(profile).catch(() => null),
        this.nativeMedia.dvrSchedulesList().catch(() => null),
        this.nativeMedia.entityExtraction(profile).catch(() => null),
        this.nativeMedia.entityBriefing(7, 5, 1, profile).catch(() => null),
        this.nativeMedia.entityMovers(7, 6, profile).catch(() => []),
        this.nativeMedia.entitiesList('', 400, profile).catch(() => []),
        this.bridge.isDesktop ? this.bridge.avStatus().catch(() => null) : Promise.resolve(null),
        // A directory read in the shell (never `rtl_test`, which can wedge
        // behind a kernel DVB driver), so the chip costs less than a stat.
        this.bridge.usbHealth().catch(() => null),
        this.nativeMedia.claimCheckSummary(profile).catch(() => null),
        // One small file, and a failure (an older shell without the command)
        // simply leaves the card out rather than taking the page down.
        this.bridge.recoveryRepairLog().catch(() => []),
        // A shell without the command answers an error, which is caught: the
        // chip is simply absent rather than claiming nobody signed in.
        this.bridge.facebookStatus().catch(() => null),
        // Today's YouTube searches, so running out is visible before anybody
        // opens the page. A shell without the command answers an error, which
        // is caught: the chip is simply absent.
        this.bridge.youtubeStatus().catch(() => null),
        // What this box remembers. A shell without the command answers an
        // error, which is caught: the chip is absent rather than empty.
        this.bridge.youtubeHistory().catch(() => null),
        // The follow list is per profile and needs no credential at all. A shell
        // without the command answers an error, which is caught: no chip.
        this.bridge.youtubeSubscriptions(profile).catch(() => null),
        // Twitch follows are local rows too: a shell without the command
        // answers an error, which is caught — no chip rather than an empty one.
        this.bridge.twitchFollowsLive(profile).catch(() => null),
        // The app's own state, so a Public box that still needs its one code
        // says so on the page a kiosk lands on. A shell without the command
        // answers an error, which is caught: no chip.
        this.bridge.twitchStatus().catch(() => null),
        // The map's saved trips, which live on the box so a phone and the kiosk
        // share one list. A shell that cannot answer is caught: no chip.
        this.bridge.az511TripsGet().catch(() => null),
      ]);
      this.captures.set(captures);
      this.tracks.set(tracks);
      this.episodes.set(episodes ?? []);
      this.dvr.set(dvr ?? []);
      this.index.set(index);
      this.summaries.set(summaries);
      this.briefing.set(briefing);
      this.movers.set(movers);
      this.output.set(output);
      this.usb.set(usb ?? null);
      this.usbSeen.set(rememberDevices(localStorage, usb ?? null));
      this.claims.set(claims);
      this.repairs.set(repairs ?? []);
      this.facebook.set(facebook ?? null);
      this.youtube.set(youtube ?? null);
      this.youtubeMemory.set(youtubeMemory ?? null);
      this.follows.set(follows ?? null);
      this.twitchFollows.set(twitchFollows ?? null);
      this.twitchApp.set(twitchApp ?? null);
      this.routeTrips.set(parseRouteTrips(tripsText));
      this.lastReadMs.set(Date.now());
      // The causes are a second, bounded pass so the dashboard paints without
      // waiting on them; each one is a cheap rules lookup in the shell.
      void this.loadFailureCauses(captures);
    } finally {
      this.loading.set(false);
      // A profile switch that arrived mid-read is not answered by that read.
      if (this.loadedProfile !== this.profiles.activeProfileId()) {
        void this.load();
      }
    }
  }

  /** At most `FAILURE_CAUSE_READS` cause lookups, newest failed captures first. */
  private async loadFailureCauses(captures: LibraryRecordingRow[]): Promise<void> {
    const failed = captures
      .filter((row) => {
        const status = (row.status ?? '').trim().toLowerCase();
        return status === 'failed' || status === 'interrupted';
      })
      .slice(0, FAILURE_CAUSE_READS);
    try {
      this.failureCauses.set(
        await Promise.all(
          failed.map((row) => this.nativeMedia.recordingFailureCause(row.file_path, row.error)),
        ),
      );
    } finally {
      this.causesLoaded.set(true);
    }
  }

  /** The analysis worker files a source and the queue moves: re-read once. */
  /**
   * Shell events, from ONE import so the two subscriptions cannot disagree
   * about where `listen` came from. The analysis worker changes the index, so
   * that one re-reads the dashboard; the fact-check worker files ONE source's
   * verdicts every few seconds while it has work, so that one re-reads the
   * claims card alone — a count, not the dashboard's ten reads. A burst that
   * arrives mid-read is remembered and served once when that read lands, so a
   * forty-source pass costs two reads rather than forty.
   */
  private async listenShellEvents(): Promise<void> {
    if (!this.bridge.isNative) {
      return;
    }
    let listen: (name: string, handler: () => void) => Promise<() => void>;
    try {
      ({ listen } = await import('@tauri-apps/api/event'));
    } catch {
      /* plain browser: no shell events */
      return;
    }
    try {
      this.unlistenEntities = await listen('entities://updated', () => {
        void this.load();
      });
    } catch {
      /* one refusal must not cost the other subscription */
    }
    try {
      this.unlistenFactcheck = await listen('factcheck://updated', () => {
        void this.refreshClaims();
      });
    } catch {
      /* the claims card simply stays as it was read on open */
    }
  }

  /**
   * The scoreboard, and the drill-down while one is open: a verdict that landed
   * after the list was read would otherwise sit in the count above a list that
   * does not hold it.
   */
  async refreshClaims(): Promise<void> {
    if (this.claimsReading) {
      this.claimsDirty = true;
      return;
    }
    this.claimsReading = true;
    try {
      do {
        this.claimsDirty = false;
        const profile = this.profiles.activeProfileId();
        const claims = await this.nativeMedia.claimCheckSummary(profile).catch(() => null);
        if (profile === this.profiles.activeProfileId()) {
          this.claims.set(claims);
        }
        const verdict = this.claimVerdict();
        if (verdict) {
          const rows = await this.nativeMedia.claimChecksList(verdict, 12, profile);
          if (this.claimVerdict() === verdict) {
            this.claimRows.set(rows);
          }
        }
      } while (this.claimsDirty);
    } finally {
      this.claimsReading = false;
    }
  }

  /**
   * Open one verdict's claims (a second press closes them). Read on demand —
   * the scoreboard is one cheap count, the claims are only fetched when asked
   * — and a late answer for a pill already closed is dropped.
   */
  async toggleClaimVerdict(verdict: ClaimVerdict): Promise<void> {
    if (this.claimVerdict() === verdict) {
      this.claimVerdict.set(null);
      this.claimRows.set(null);
      return;
    }
    this.claimVerdict.set(verdict);
    this.claimRows.set(null);
    const rows = await this.nativeMedia.claimChecksList(
      verdict,
      12,
      this.profiles.activeProfileId(),
    );
    if (this.claimVerdict() === verdict) {
      this.claimRows.set(rows);
    }
  }

  /** A day of the claims trend, short enough for a 10-foot chart label. */
  dayLabel(ms: number): string {
    return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /** The briefing's relation, in one phrase a card can read. */
  relationLabel(relation: string, byWhom: string): string {
    const who = (byWhom ?? '').trim();
    const rel = (relation ?? '').trim().toLowerCase();
    if (rel === 'said') {
      return who ? `${who} said` : 'Said';
    }
    if (rel === 'about') {
      return who ? `${who} reported` : 'Reported';
    }
    return 'Mentioned';
  }

  /** How a name is being talked about, as one sentence of sources. */
  stanceLine(row: {
    positive: number;
    negative: number;
    neutral: number;
    disputed: number;
  }): string {
    const parts: string[] = [];
    if (row.positive) {
      parts.push(`${row.positive} positive`);
    }
    if (row.negative) {
      parts.push(`${row.negative} negative`);
    }
    if (row.neutral) {
      parts.push(`${row.neutral} neutral`);
    }
    if (row.disputed) {
      parts.push(`${row.disputed} disputed`);
    }
    return parts.join(' · ');
  }

  // ---- Template helpers (pure formatting, nothing reads state) --------
  hours(value: number): string {
    return formatHours(value);
  }

  bytes(value: number): string {
    return formatBytes(value);
  }

  pct(value: number, max: number): number {
    return sharePercent(value, max);
  }

  age(value: number): string {
    return relativeAge(value);
  }

  /** A bar label; the full sentence stays in the bar's tooltip. */
  short(value: string): string {
    return shortLabel(value);
  }

  /** Screen readers get the pipeline as words, not as coloured segments. */
  sliceLabel(slices: { count: number; label: string }[]): string {
    return slices.map((slice) => `${slice.count} ${slice.label.toLowerCase()}`).join(', ');
  }

  /**
   * One line for the chip: the sound's destination, then the display.
   *
   * A box with NO audio server says so — there is no sink to name and every
   * level on it is irrelevant, which is the state that reads as "drivers are
   * broken" (bench 2026-11-22). The chip links to About, where the fix is.
   */
  outputLabel(out: HardwareOutputStatus): string {
    const sound =
      out.server === null
        ? 'no sound server'
        : out.sound === 'hdmi'
          ? 'HDMI sound'
          : out.sound === 'analog'
            ? 'Analog sound'
            : out.sound === 'unknown'
              ? 'sound unknown'
              : `${out.sound} sound`;
    const display = out.displays.length ? out.displays.join(' · ') : 'no display';
    return `${sound} · ${display}`;
  }

  /** The chip's tooltip: the shell's own sentence, plus where the fix lives. */
  outputHint(out: HardwareOutputStatus): string {
    const note = out.note ?? '';
    if (out.server === null) {
      return `${note} Open About → Connection & Storage for the fix.`.trim();
    }
    return note;
  }
}
