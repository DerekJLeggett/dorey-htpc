import { ActivatedRoute } from '@angular/router';
import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import type {
  UpcomingAiring,
  UpcomingGuide,
  UpcomingTitle,
} from '../../models/upcoming-guide.model';
import { AiAskComponent } from '../ai-ask/ai-ask.component';
import { upcomingAiContext } from '../../services/ai-context.util';
import { NativeMediaService } from '../../services/native-media.service';
import type { DvrSeriesSweepState } from '../../services/native-media.service';
import { ruleSweepLine, ruleSweepStat } from '../../services/series-sweep.util';
import { IptvRecordingSchedulerService } from '../../services/iptv-recording-scheduler.service';
import type { IptvSeriesRule } from '../../services/iptv-recording-scheduler.service';
import {
  ATTENTION_ROWS,
  AttentionRow,
  attentionRows,
  clockWindow,
  windowLeftText,
} from '../../services/dvr-attention.util';
import { RecordConflictPanel, recordConflictPanel } from '../../services/record-conflict.util';
import {
  AiringState,
  UpcomingLimits,
  UpcomingPlan,
  airingState,
  airingWindowLabel,
  artworkStatusLine,
  bookedBy,
  captureWindowNote,
  currentAiring,
  pageSignature,
  pickPoster,
  planAll,
  scheduledAiringKeys,
  scheduledAiringSeries,
  seriesRuleIndex,
  seriesRulesByTitle,
  seriesRuleState,
  shortWhen,
} from './upcoming-guide.util';

/** Titles per page: what the grid draws at once, not what the window holds. */
const PAGE_LIMIT = 300;
/** Poster lookups per page: every tile the page draws, so art is not only in
 * the first rows of a full 300-tile grid. Chunked below, so the page stays
 * responsive while the sidecar reads run. */
const POSTER_BUDGET = 300;
/** Chunk size for the sidecar reads. */
const POSTER_CHUNK = 6;
/** Typing in the search box is not a filter per keystroke. */
const QUERY_DEBOUNCE_MS = 300;

type Kind = 'all' | 'movie' | 'series';

/** One airing the series sweep is holding for a free slot. */
interface QueueDeferredRow {
  key: string;
  title: string;
  channel: string;
  windowText: string;
  /** `1 h 12 m left to start` — how long the sweep can still book it. */
  leftText: string;
}

/**
 * One airing the queue could not record. The shape and the computation are the
 * shared `attentionRows` — About's Media health draws the same list.
 */
type QueueTroubleRow = AttentionRow;

/**
 * The upcoming guide: every airing the Schedules Direct capture knows about in
 * the next N days, grouped by TITLE, filtered by kind/genre/rating/text.
 *
 * The EPG page answers "what is on now"; a DVR asks "what can I record". Each
 * tile therefore offers the two choices a viewer actually makes — record the
 * airing it names (what is on now, else the next), or follow the series — and
 * the state of every other showing lives in the drawer beside them. It never
 * books a LATER airing on the reader's behalf: the airing a press names is the
 * airing it books, and a clash that creates is answered at the press by the
 * conflict panel, because which show to give up is the person's call. Filtering,
 * facet counts and paging happen in the shell
 * (the window is far larger than one page); this component holds the reads, the
 * knobs and the accumulator that Load more appends to.
 */
@Component({
  selector: 'app-upcoming',
  imports: [DatePipe, RouterLink, AiAskComponent],
  templateUrl: './upcoming.component.html',
  styleUrl: './upcoming.component.css',
  // A grid of up to 300 tiles: an unrelated zone event (a clock, a bell, a
  // notification) must not re-check all of them. Every piece of state this
  // page draws is a signal, so OnPush loses nothing.
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UpcomingComponent implements OnInit, OnDestroy {
  private readonly media = inject(NativeMediaService);
  readonly scheduler = inject(IptvRecordingSchedulerService);

  readonly guide = signal<UpcomingGuide | null>(null);
  readonly titles = signal<UpcomingTitle[]>([]);
  readonly loading = signal(false);
  readonly loadingMore = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly busyKey = signal<string | null>(null);
  readonly busySeriesKey = signal<string | null>(null);

  /**
   * The clash the last press created, in the panel the IPTV viewer opens.
   *
   * `findTunerConflicts` has already priced the airing against the host's
   * tuners/encode units and stream slots, so the panel is not a warning to act
   * on later: it names every airing in the over-subscribed window with the one
   * just booked marked, and the user picks what to give up. Nothing is
   * cancelled for them.
   */
  readonly conflict = signal<RecordConflictPanel | null>(null);
  /** The airing being cancelled from the panel, so a row cannot be pressed twice. */
  readonly conflictCancelling = signal<string | null>(null);
  /** The queued airing being cancelled from the trouble list. */
  readonly troubleCancelling = signal<string | null>(null);
  /** The show whose next airing is being booked from the trouble list. */
  readonly troubleRecovering = signal<string | null>(null);
  /** A row whose recovery found nothing to book, so the series rule is offered. */
  readonly troubleOffer = signal<string | null>(null);
  /** The row whose series rule is being created. */
  readonly troubleSeriesBusy = signal<string | null>(null);
  private lastScheduledId: string | null = null;
  /**
   * The shell's last series sweep, per rule. Read once on open and after a
   * press that swept — the tile can then say what the rule DID instead of only
   * that it exists, which is the difference between a rule that is working and
   * one that has never found anything to book.
   */
  readonly sweepState = signal<DvrSeriesSweepState | null>(null);

  readonly days = signal(14);
  readonly kind = signal<Kind>('movie');
  readonly genre = signal<string | null>(null);
  readonly rating = signal<string | null>(null);
  readonly query = signal('');

  /** Title key → `data:` URL, filled in lazily from the artwork sidecar. */
  readonly posters = signal<Record<string, string>>({});

  /**
   * The tiles whose airing drawer is open.
   *
   * The list under a collapsed `<details>` used to be rendered anyway, so a
   * Series window put ~40,000 elements on the page (1,100 airing rows) and the
   * chip's own press cost 454 ms against 60 ms for Movies, whose tiles have
   * fewer showings. The drawer's content is now drawn only while it is open —
   * the summary that says "N airings" is always there, so nothing is hidden
   * that a reader needed before pressing.
   */
  private readonly openAirings = signal<ReadonlySet<string>>(new Set<string>());

  /**
   * One sentence about the artwork DOWNLOADER (running / refused / gone quiet)
   * from the sidecar's own record, or null while posters are simply arriving.
   */
  readonly artworkNote = signal<string | null>(null);

  readonly dayOptions = [7, 14, 30];
  readonly kinds: Array<{ value: Kind; label: string }> = [
    { value: 'movie', label: 'Movies' },
    { value: 'series', label: 'Series' },
    { value: 'all', label: 'Everything' },
  ];

  private loadToken = 0;
  private posterToken = 0;
  private queryTimer: ReturnType<typeof setTimeout> | null = null;
  /** A sentence the NEXT load puts on screen — a filter it had to clear. */
  private pendingNote: string | null = null;
  /** The page a "load more" press would ask for, fetched ahead of the press. */
  private prefetched: { key: string; guide: UpcomingGuide } | null = null;
  private prefetching: string | null = null;

  /** What the AI panel sees: the titles currently on this page. */
  readonly aiContext = computed(() => upcomingAiContext(this.titles()));

  readonly total = computed(() => this.guide()?.totalTitles ?? 0);
  readonly canLoadMore = computed(() => !!this.guide()?.truncated);

  readonly genres = computed(() => this.guide()?.genres ?? []);
  readonly ratings = computed(() => this.guide()?.ratings ?? []);

  readonly captureNote = computed(() => {
    const guide = this.guide();
    return guide ? captureWindowNote(guide, guide.nowMs) : '';
  });

  readonly lineups = computed(() => (this.guide()?.lineups ?? []).join(', '));

  private readonly limits = computed<UpcomingLimits>(() => ({
    otaCapacity: this.scheduler.otaCapacity(),
    tuners: this.scheduler.tunerCount(),
    units: this.scheduler.otaUnits(),
    hdUnits: this.scheduler.otaHdUnits(),
    programUnits: this.scheduler.otaProgramUnits(),
    streamCapacity: this.scheduler.iptvCapacity(),
  }));

  /**
   * Each visible title's airings, priced ONCE — the picks below and the
   * "record all" button both read this, so the count on screen is the count a
   * press books.
   */
  private readonly plans = computed<Map<string, UpcomingPlan>>(() => {
    const limits = this.limits();
    const booked = this.scheduler.schedules();
    const now = this.guide()?.nowMs ?? Date.now();
    return planAll(this.titles(), booked, limits, now);
  });

  /** The airings already in the queue — the tile badge and the row labels. */
  readonly scheduledAirings = computed(() =>
    scheduledAiringKeys(this.scheduler.schedules()),
  );

  /**
   * The queue's own answer to "who booked this airing".
   *
   * A series rule books rows by itself, so a tile whose airing it already took
   * read "Already scheduled" beside a "Record series" button with nothing
   * saying the two were the same rule doing its job.
   */
  readonly scheduledSeries = computed(() =>
    scheduledAiringSeries(this.scheduler.schedules()),
  );

  /**
   * Airings the series sweep is HOLDING for a free slot.
   *
   * A deferred airing is not a schedule row yet — the sweep keeps it in its own
   * queue and retries every 90 s while the programme is still on — so it cannot
   * appear in `trouble` (which cancels rows) and would otherwise be invisible
   * until it either booked or the airing passed. It rides the sweep's own
   * record, so this costs no extra read, and a closed window is not "waiting".
   */
  readonly deferred = computed<QueueDeferredRow[]>(() => {
    const rows = this.sweepState()?.deferredAirings ?? [];
    const now = Date.now();
    return rows
      .filter((row) => row.endMs > now)
      .sort((a, b) => a.startMs - b.startMs)
      .slice(0, ATTENTION_ROWS)
      .map((row) => ({
        key: `${row.stationId}:${row.startMs}`,
        title: row.showTitle || 'Untitled',
        channel: row.channelName || '',
        windowText: clockWindow(row.startMs, row.endMs),
        leftText: windowLeftText(row.endMs, now),
      }));
  });

  /**
   * The queue's own trouble, where the airings are booked.
   *
   * A row still `scheduled` carrying a reason is WAITING (a busy tuner, a full
   * disk, a stream slot); `missed`/`failed` are what it turned into. The library
   * draws the same rows from the same table — and this page is where a person
   * stands when they book the NEXT airing, so a night that is already
   * over-subscribed has to be visible here instead of one page away.
   */
  readonly trouble = computed<QueueTroubleRow[]>(() =>
    attentionRows(this.scheduler.schedules(), Date.now()),
  );

  /**
   * Every series rule, keyed the way a tile asks for it (base station + show).
   * The IPTV page writes catalog ids and this page writes the guide's `@SD`
   * mint, so the key ignores the namespace marker on both sides.
   */
  private readonly seriesIndex = computed(() =>
    seriesRuleIndex(this.scheduler.seriesRules()),
  );

  /**
   * Each visible title's rules, resolved once per page.
   *
   * A tile asks for its rules four or five times (chip, paused state, button
   * label, hint, sweep line), and each of those used to scan and sort the whole
   * rule index — on a 300-tile grid that is ~1,500 scans per check cycle. The
   * index only changes when the rules do, so the lookup happens here instead.
   */
  private readonly rulesByTitle = computed(() =>
    seriesRulesByTitle(this.seriesIndex(), this.titles()),
  );

  /**
   * How many of each title's airings are already in the queue.
   *
   * The tile badge and the tile's own row labels read it, and it used to be a
   * fresh `filter` over the airings on every binding read; the answer only
   * moves when the guide or the queue does, so it is counted once.
   */
  private readonly scheduledCounts = computed(() => {
    const held = this.scheduledAirings();
    const counts = new Map<string, number>();
    for (const title of this.titles()) {
      let count = 0;
      for (const airing of title.airings) {
        if (airingState(airing, held) === 'scheduled') {
          count += 1;
        }
      }
      counts.set(title.key, count);
    }
    return counts;
  });

  private readonly landing = inject(ActivatedRoute, { optional: true });
  ngOnInit(): void {
    const q = this.landing?.snapshot.queryParamMap.get('q');
    if (q) { this.kind.set('all'); this.query.set(q); }
    void this.load(0, false);
    void this.loadSweepState();
    void this.loadArtworkStatus();
  }

  ngOnDestroy(): void {
    if (this.queryTimer) {
      clearTimeout(this.queryTimer);
    }
  }

  /** Reload the first page (a filter or window change). */
  reload(): void {
    void this.load(0, false);
  }

  /** Append the next page; the list keeps reading as one guide. */
  loadMore(): void {
    if (this.loading() || this.loadingMore() || !this.canLoadMore()) {
      return;
    }
    const offset = this.titles().length;
    const held = this.prefetched;
    this.prefetched = null;
    if (held && held.key === this.signature(offset)) {
      // The page already arrived while the reader was scrolling: appending it
      // is a render, not a round trip, and the next one starts warming now.
      this.applyPage(held.guide, true);
      this.prefetchNext();
      return;
    }
    void this.load(offset, true);
  }

  /** Show one page: append it to the list, or replace the list with it. */
  private applyPage(guide: UpcomingGuide, append: boolean): void {
    this.guide.set(guide);
    if (!append) {
      this.titles.set(guide.titles);
      return;
    }
    const seen = new Set(this.titles().map((title) => title.key));
    this.titles.set([
      ...this.titles(),
      ...guide.titles.filter((title) => !seen.has(title.key)),
    ]);
  }

  /**
   * Fetch the page a "load more" press would ask for, before it is pressed.
   *
   * The shell answers a cached page in ~0.1 s, and this makes the press cost
   * nothing at all: the next page is asked for as soon as the current one
   * lands, and kept only if the filters and offset still match when it
   * arrives (a page held across a filter change answers a different list).
   */
  private prefetchNext(): void {
    if (!this.canLoadMore()) {
      this.prefetched = null;
      return;
    }
    const offset = this.titles().length;
    const key = this.signature(offset);
    if (this.prefetched?.key === key || this.prefetching === key) {
      return;
    }
    this.prefetching = key;
    void this.media
      .upcomingGuide({
        days: this.days(),
        kind: this.kind(),
        genre: this.genre(),
        rating: this.rating(),
        query: this.query(),
        offset,
        limit: PAGE_LIMIT,
      })
      .then((guide) => {
        if (this.prefetching === key) {
          this.prefetching = null;
        }
        if (guide && this.signature(offset) === key) {
          this.prefetched = { key, guide };
        }
      })
      .catch(() => {
        if (this.prefetching === key) {
          this.prefetching = null;
        }
      });
  }

  private signature(offset: number): string {
    return pageSignature(
      this.days(),
      this.kind(),
      this.genre(),
      this.rating(),
      this.query(),
      offset,
    );
  }

  private async load(offset: number, append: boolean): Promise<void> {
    const token = ++this.loadToken;
    this.error.set(null);
    if (append) {
      this.loadingMore.set(true);
    } else {
      this.loading.set(true);
      // The note belongs to THIS read when a filter was cleared on the way here
      // (see clearStaleFacets): clearing it again would swallow the reason the
      // reader's selection just changed.
      this.notice.set(this.pendingNote);
      this.pendingNote = null;
      // A held page answers the previous question; the list is about to change.
      this.prefetched = null;
    }
    try {
      // Capacity only moves when hardware does, so only the page's FIRST read
      // forces a fresh probe: a forced one on every filter change and every
      // "load more" added a tuner probe to each. The rest ride the
      // scheduler's own minute-long cache. It is NOT awaited with the guide: a
      // `media_health` read is a second IPC round trip on a box that is also
      // recording, and awaiting it made every filter change wait on hardware
      // the page does not draw (bench 2026-11-11: a genre press took 1.2-3.7 s
      // to show a count the shell had already answered in milliseconds).
      void this.scheduler.refreshTunerCount(this.guide() === null);
      const guide = await this.media.upcomingGuide({
          days: this.days(),
          kind: this.kind(),
          genre: this.genre(),
          rating: this.rating(),
          query: this.query(),
          offset,
          limit: PAGE_LIMIT,
        });
      if (token !== this.loadToken) {
        return;
      }
      if (!guide) {
        this.guide.set(null);
        this.titles.set([]);
        this.error.set(
          'The upcoming guide reads the desktop app\'s guide capture — open this page on the host (or through its LAN address).',
        );
        return;
      }
      this.applyPage(guide, append);
      // A genre or rating the new list does not offer hides every title behind
      // a control that no longer lists it — so it is cleared and re-read.
      if (!append && this.clearStaleFacets(guide)) {
        return;
      }
      void this.loadPosters(guide.titles);
      this.prefetchNext();
    } catch (err) {
      if (token !== this.loadToken) {
        return;
      }
      this.error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (token === this.loadToken) {
        this.loading.set(false);
        this.loadingMore.set(false);
      }
    }
  }

  setDays(value: string): void {
    const days = Number(value);
    if (!Number.isFinite(days) || days <= 0 || days === this.days()) {
      return;
    }
    this.days.set(days);
    this.reload();
  }

  setKind(kind: Kind): void {
    if (kind === this.kind()) {
      return;
    }
    this.kind.set(kind);
    this.reload();
  }

  /**
   * Drop a genre or rating the browsed KIND does not offer.
   *
   * The shell scopes both lists to the kind (see `facets_scoped`), so a genre
   * chosen while browsing Movies can be absent from Series — and the page would
   * then answer "nothing matches this window" under a dropdown holding a value
   * it does not list, which reads as an empty guide rather than a stale filter.
   * The re-read asks for the kind with the filter gone, and the note says what
   * happened instead of silently changing the question.
   */
  private clearStaleFacets(guide: UpcomingGuide): boolean {
    const dropped: string[] = [];
    const genre = this.genre();
    if (genre && !guide.genres.some((facet) => facet.label === genre)) {
      this.genre.set(null);
      dropped.push(`the genre “${genre}”`);
    }
    const rating = this.rating();
    if (rating && !guide.ratings.some((facet) => facet.label === rating)) {
      this.rating.set(null);
      dropped.push(`the rating “${rating}”`);
    }
    if (dropped.length === 0) {
      return false;
    }
    const label = (this.kinds.find((option) => option.value === this.kind())?.label ?? 'this list')
      .toLowerCase();
    this.pendingNote =
      `${dropped.join(' and ')} ${dropped.length === 1 ? 'is' : 'are'} not what ` +
      `${label} carry, so that filter was cleared.`;
    void this.load(0, false);
    return true;
  }

  setGenre(value: string): void {
    const next = value || null;
    if (next === this.genre()) {
      return;
    }
    this.genre.set(next);
    this.reload();
  }

  setRating(value: string): void {
    const next = value || null;
    if (next === this.rating()) {
      return;
    }
    this.rating.set(next);
    this.reload();
  }

  /** Typing is debounced; a filter reload per keystroke would thrash the IPC. */
  setQuery(value: string): void {
    this.query.set(value);
    if (this.queryTimer) {
      clearTimeout(this.queryTimer);
    }
    this.queryTimer = setTimeout(() => {
      this.queryTimer = null;
      this.reload();
    }, QUERY_DEBOUNCE_MS);
  }

  clearFilters(): void {
    const hadQuery = !!this.query();
    this.genre.set(null);
    this.rating.set(null);
    this.query.set('');
    if (hadQuery && this.queryTimer) {
      clearTimeout(this.queryTimer);
      this.queryTimer = null;
    }
    this.reload();
  }

  hasFilters(): boolean {
    return !!this.genre() || !!this.rating() || !!this.query();
  }

  poster(title: UpcomingTitle): string {
    return this.posters()[title.key] ?? '';
  }

  metaLine(title: UpcomingTitle): string {
    return [title.kind === 'movie' ? 'Movie' : 'Series', ...title.genres.slice(0, 3)].join(' · ');
  }

  nextLine(title: UpcomingTitle): string {
    const first = title.airings[0];
    if (!first) {
      return 'No airing';
    }
    const more = title.airings.length > 1 ? ` · +${title.airings.length - 1} more` : '';
    return `Next ${airingWindowLabel(first)} on ${first.channelName}${more}`;
  }

  /**
   * The airing the tile's record button books: what is on now, else the next.
   *
   * NOT "the earliest one that does not clash" — that booked a later showing
   * than the one the tile names, so a press did not record what the reader had
   * just read. A clash is answered where the choice is made (the conflict
   * panel), not by quietly moving the recording.
   */
  airingFor(title: UpcomingTitle): UpcomingAiring | null {
    return currentAiring(title, this.guide()?.nowMs ?? Date.now());
  }

  /** `Tue 8:00 PM on CBS` — what the button would book, for its own label. */
  recTarget(title: UpcomingTitle): string {
    const airing = this.airingFor(title);
    return airing
      ? `${shortWhen(airing.startMs)} on ${airing.channelName}`
      : 'nothing is left to record';
  }

  /** The record button's label: the choice, not the airing it happens to be. */
  recLabel(title: UpcomingTitle): string {
    const airing = this.airingFor(title);
    if (!airing) {
      return 'No airing left';
    }
    if (this.airingState(airing) !== 'scheduled') {
      return 'Record current airing';
    }
    // Say WHICH booking holds it: a series rule already booking this airing is
    // why the button beside this one is not a second way to do the same thing.
    return this.bookingOf(airing) === 'series' ? 'Booked by series' : 'Already scheduled';
  }

  /** Whether this tile's own airing cannot be booked at all. */
  recDisabled(title: UpcomingTitle): boolean {
    const airing = this.airingFor(title);
    return (
      !airing ||
      this.airingState(airing) === 'scheduled' ||
      !airing.recordable ||
      !airing.streamUrl
    );
  }

  /**
   * The tile's own sentence, before the press.
   *
   * Quiet on a free airing: the button already says what it does. It speaks
   * when the press cannot happen (no channel, already queued) and when the
   * airing clashes — a clash is not a refusal here, so the sentence says what
   * the press will ask instead of pretending the option is gone.
   */
  recNote(title: UpcomingTitle): string {
    const airing = this.airingFor(title);
    if (!airing) {
      return 'no future airing is left';
    }
    if (this.airingState(airing) === 'scheduled') {
      const when = `${airingWindowLabel(airing)} on ${airing.channelName}`;
      return this.bookingOf(airing) === 'series'
        ? `your series rule already booked this airing — ${when}, so there is nothing to add`
        : `already in the queue — ${when}`;
    }
    if (!airing.recordable || !airing.streamUrl) {
      return 'this channel cannot be started here — no tuner mapping or catalog stream';
    }
    const blocked = this.plans()
      .get(title.key)
      ?.blocked.find(
        (entry) => entry.airing.stationId === airing.stationId && entry.airing.startMs === airing.startMs,
      );
    return blocked
      ? `this airing clashes: ${blocked.reason} — booking it asks which show to give up`
      : '';
  }

  /** How many of a title's airings are already in the queue. */
  scheduledCount(title: UpcomingTitle): number {
    return this.scheduledCounts().get(title.key) ?? 0;
  }

  /** Who booked this airing: the series rule, a hand-scheduled press, or nobody. */
  bookingOf(airing: UpcomingAiring): 'series' | 'hand' | null {
    return bookedBy(airing, this.scheduledSeries());
  }

  /** One airing row's own state: queued, startable, or nothing to start. */
  airingState(airing: UpcomingAiring): AiringState {
    return airingState(airing, this.scheduledAirings());
  }

  airingLabel(airing: UpcomingAiring): string {
    const state = this.airingState(airing);
    if (state === 'scheduled') {
      // Which rule took it, on the row that shows it: the drawer is where a
      // reader checks whether tonight is covered.
      return this.bookingOf(airing) === 'series' ? 'series rule ✓' : 'scheduled ✓';
    }
    return state === 'recordable' ? 'recordable' : 'no stream';
  }

  /** Whether a tile's airing list is on screen (its drawer is open). */
  airingsOpen(title: UpcomingTitle): boolean {
    return this.openAirings().has(title.key);
  }

  /**
   * Follow the drawer's own open state, so the list is rendered only while a
   * reader can see it. The event fires on the `<details>` element itself, which
   * is why it is bound there rather than on the summary.
   */
  onAiringsToggled(title: UpcomingTitle, event: Event): void {
    const open = (event.target as HTMLDetailsElement).open;
    this.openAirings.update((keys) => {
      const next = new Set(keys);
      if (open) {
        next.add(title.key);
      } else {
        next.delete(title.key);
      }
      return next;
    });
  }

  /**
   * Book the airing this tile names — what is on now, else the next showing.
   *
   * The two options a viewer is offered are this and the series rule beside it:
   * "record the thing you are looking at" must not turn into "record some other
   * showing", which is what an earliest-free-airing pick did whenever the
   * named one clashed.
   */
  async recordCurrent(title: UpcomingTitle): Promise<void> {
    const airing = this.airingFor(title);
    if (!airing) {
      this.notice.set(`“${title.title}” — no future airing is left.`);
      return;
    }
    if (this.airingState(airing) === 'scheduled') {
      this.notice.set(
        `“${title.title}” is already scheduled for ${airingWindowLabel(airing)} on ${airing.channelName}.`,
      );
      return;
    }
    if (!airing.recordable || !airing.streamUrl) {
      this.notice.set(
        `“${title.title}” — ${airing.channelName} cannot be started here (no tuner mapping or catalog stream).`,
      );
      return;
    }
    this.busyKey.set(title.key);
    try {
      const booked = await this.scheduler.schedule({
        stationId: airing.stationId,
        // The guide has no numeric program id; the start stamp is the identity
        // the schedule row is keyed by (the same convention the guide sweep
        // uses).
        programId: 0,
        showTitle: title.title,
        description: title.description ?? undefined,
        channelName: airing.channelName,
        streamUrl: airing.streamUrl!,
        startTimeMs: airing.startMs,
        endTimeMs: airing.endMs,
      });
      this.notice.set(
        `Recording “${title.title}” — ${airingWindowLabel(airing)} on ${airing.channelName}.`,
      );
      this.showConflictFor(booked?.id ?? null);
    } catch (err) {
      this.notice.set(
        `Could not schedule “${title.title}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.busyKey.set(null);
    }
  }

  /**
   * Open the clash panel for the airing just booked, if it landed in one.
   *
   * `schedule()` has already reloaded the rows and refreshed the capacity, so
   * `conflictFor` prices the window INCLUDING the new airing — which is the
   * whole point of drawing it here: the press that created the clash is the
   * moment the choice is made, not a bell entry read a page later.
   */
  private showConflictFor(scheduleId: string | null): void {
    if (!scheduleId) {
      return;
    }
    this.lastScheduledId = scheduleId;
    this.conflict.set(recordConflictPanel(this.scheduler.conflictFor(scheduleId), scheduleId));
  }

  /** Give up one airing in the clash panel, and re-price what is left. */
  async cancelConflict(scheduleId: string): Promise<void> {
    if (this.conflictCancelling()) {
      return;
    }
    const row = this.conflict()?.rows.find((r) => r.id === scheduleId);
    const mine = scheduleId === this.lastScheduledId;
    this.conflictCancelling.set(scheduleId);
    try {
      await this.scheduler.cancel(scheduleId);
      // Re-price the airing that was just booked: cancelling one of the OTHERS
      // can clear the clash, and cancelling that one ends it either way.
      const panel = this.lastScheduledId
        ? recordConflictPanel(this.scheduler.conflictFor(this.lastScheduledId), this.lastScheduledId)
        : null;
      this.conflict.set(panel);
      const name = row?.title ?? 'That airing';
      this.notice.set(
        mine
          ? `“${name}” will not be recorded — ${panel ? 'the airings left still clash' : 'nothing clashes now'}.`
          : `Cancelled “${name}” — the airing just booked ${panel ? 'still clashes with what is left' : 'no longer clashes'}.`,
      );
    } catch (err) {
      this.notice.set(
        `Could not cancel “${row?.title ?? 'that airing'}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.conflictCancelling.set(null);
    }
  }

  /** Leave the clash alone: the bell keeps the warning, nothing is cancelled. */
  dismissConflict(): void {
    this.conflict.set(null);
    this.conflictCancelling.set(null);
  }

  /**
   * Whether a trouble row can be booked again.
   *
   * Only an airing that is already OVER: a row still `scheduled` with a reason
   * is waiting for a slot and the engine retries it mid-window, so booking the
   * next showing on top of it would record the same programme twice.
   */
  troubleCanRecover(row: QueueTroubleRow): boolean {
    return !row.waiting;
  }

  /**
   * What the second press does, in the row's own state.
   *
   * `Cancel` is right for an airing that has not started — it gives up the
   * booking. A missed or failed row has nothing left to give up, so that press
   * only clears the notice, and calling it Cancel implied it could still have
   * recorded.
   */
  troubleCancelLabel(row: QueueTroubleRow): string {
    return row.waiting ? 'Cancel' : 'Dismiss';
  }

  /**
   * Book the NEXT airing of a show whose own airing did not record.
   *
   * This panel used to answer a failed night with one button, Cancel — a press
   * that gives up the booking and hands nothing back, which is not what
   * somebody standing on the page that books airings wants. It reads the guide
   * for the show's own title and books the next airing this box can start, so a
   * dead feed costs one showing rather than the series. A guide that no longer
   * carries the show says so instead of pretending something was booked, and an
   * airing already in the queue is never booked a second time.
   */
  async recoverTrouble(row: QueueTroubleRow): Promise<void> {
    if (this.troubleRecovering() || row.waiting) {
      return;
    }
    this.troubleRecovering.set(row.id);
    // A fresh attempt answers afresh: an offer from the last press is not a
    // statement about this one.
    this.troubleOffer.set(null);
    try {
      const read = await this.media.upcomingGuide({
        // The trouble window is the library's, this one is the guide's: a weekly
        // show may have nothing left in a 7-day window, so ask for the widest
        // window the page offers rather than the one currently picked.
        days: Math.max(this.days(), 14),
        kind: 'all',
        query: row.title,
      });
      const now = read?.nowMs ?? Date.now();
      const name = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
      const titles = read?.titles ?? [];
      const match =
        titles.find((t) => name(t.title) === name(row.title)) ??
        // A single result whose title only carries a trailing qualifier IS that
        // show ("Bull ION Plus" for "Bull"); anything else is a different
        // programme the search happened to answer, and is never booked.
        (titles.length === 1 && name(titles[0].title).startsWith(name(row.title))
          ? titles[0]
          : undefined);
      if (!match) {
        // Nothing to book now, but the series rule is exactly what catches the
        // next airing as the guide updates — offering it here is the difference
        // between a dead end and one press that keeps the show booked.
        this.troubleOffer.set(row.id);
        this.notice.set(
          `The guide carries no further airing of “${row.title}” — nothing was booked. ` +
            'Record the series instead and new airings are booked as the guide updates.',
        );
        return;
      }
      const candidates = match.airings.filter(
        (a) =>
          a.startMs > now &&
          a.recordable &&
          !!a.streamUrl &&
          this.airingState(a) !== 'scheduled',
      );
      if (!candidates.length) {
        const held = match.airings.some((a) => this.airingState(a) === 'scheduled');
        if (held) {
          this.notice.set(
            `The next airing of “${match.title}” is already in the queue — nothing was booked.`,
          );
        } else {
          this.troubleOffer.set(row.id);
          this.notice.set(
            `“${match.title}” has no airing left that this box can start — nothing was booked. ` +
              'Record the series instead and new airings are booked as the guide updates.',
          );
        }
        return;
      }
      // The press says "record the NEXT airing", not "record it even though it
      // clashes", so a showing that would over-subscribe the box is passed over
      // for one that fits — the page's own pricing, the same sweep the tile's
      // note uses. When every showing clashes the earliest is still booked and
      // the conflict panel answers the press, exactly as a tile's press does.
      const plan = planAll(
        [{ ...match, airings: candidates }],
        this.scheduler.schedules(),
        this.limits(),
        now,
      ).get(match.key);
      const bookable = plan?.bookable ?? [];
      const airing = bookable[0] ?? candidates[0];
      const passedOver =
        bookable.length > 0 && bookable[0] !== candidates[0]
          ? (plan?.blocked[0]?.reason ?? '')
          : '';
      const booked = await this.scheduler.schedule({
        stationId: airing.stationId,
        // The guide has no numeric program id; the start stamp is the identity
        // the schedule row is keyed by, exactly as the tile's own press does.
        programId: 0,
        showTitle: match.title,
        description: match.description ?? undefined,
        channelName: airing.channelName,
        streamUrl: airing.streamUrl!,
        startTimeMs: airing.startMs,
        endTimeMs: airing.endMs,
      });
      this.troubleOffer.set(null);
      this.notice.set(
        `Booked the next “${match.title}” — ${airingWindowLabel(airing)} on ` +
          `${airing.channelName}` +
          (passedOver ? `, passing over the earlier showing (${passedOver})` : '') +
          ', in place of the airing that did not record.',
      );
      this.showConflictFor(booked?.id ?? null);
    } catch (err) {
      this.notice.set(
        `Could not book the next airing of “${row.title}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.troubleRecovering.set(null);
    }
  }

  /**
   * Keep a show booked as a rule when the guide holds no airing to book now.
   *
   * The offer appears only after a recovery press came back with nothing: a
   * series rule is a standing commitment, and it should not sit beside the
   * press that answers a single failure. Creating it here is the same call the
   * tile's "Record series" makes, plus one sweep so the answer names what the
   * rule booked immediately.
   */
  async bookSeriesFromTrouble(row: AttentionRow): Promise<void> {
    if (this.troubleSeriesBusy()) {
      return;
    }
    this.troubleSeriesBusy.set(row.id);
    try {
      await this.scheduler.enableSeries(row.stationId, row.title);
      const sweep = await this.media.dvrSeriesSweep();
      void this.loadSweepState();
      this.troubleOffer.set(null);
      const channels = `${row.channel || 'its channel'}`;
      this.notice.set(
        sweep
          ? `Series rule on ${channels} for “${row.title}” — ${sweep.booked} airing${sweep.booked === 1 ? '' : 's'} booked now, and new ones as the guide updates.`
          : `Series rule on ${channels} for “${row.title}” — new airings are booked as the guide updates.`,
      );
    } catch (err) {
      this.notice.set(
        `Could not set the series rule for “${row.title}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.troubleSeriesBusy.set(null);
    }
  }

  /** Drop one airing the queue could not record, or dismiss one already over. */
  async cancelTrouble(scheduleId: string): Promise<void> {
    if (this.troubleCancelling()) {
      return;
    }
    const row = this.trouble().find((r) => r.id === scheduleId);
    this.troubleCancelling.set(scheduleId);
    try {
      await this.scheduler.cancel(scheduleId);
      this.notice.set(
        row?.waiting
          ? `Cancelled “${row.title}” — it will not be recorded.`
          : `Dismissed “${row?.title ?? 'that airing'}” — it never recorded, and nothing else changed.`,
      );
    } catch (err) {
      this.notice.set(
        `Could not cancel “${row?.title ?? 'that airing'}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.troubleCancelling.set(null);
    }
  }

  /** The channels a series rule would be created on: every one that can start. */
  seriesStations(title: UpcomingTitle): string[] {
    const plan = this.plans().get(title.key);
    if (!plan) {
      return [];
    }
    const stations = new Set<string>();
    for (const airing of plan.usable) {
      if (airing.recordable && airing.streamUrl) {
        stations.add(airing.stationId);
      }
    }
    return [...stations];
  }

  /** The rules covering this title, on any channel it airs on. */
  rulesFor(title: UpcomingTitle): IptvSeriesRule[] {
    return this.rulesByTitle().get(title.key) ?? [];
  }

  /** `on`, `paused` (every matching rule switched off), or `off`. */
  seriesState(title: UpcomingTitle): 'on' | 'paused' | 'off' {
    return seriesRuleState(this.rulesFor(title));
  }

  /** The poster chip: a guess that this tile is followed by a rule, at a look. */
  seriesBadge(title: UpcomingTitle): string {
    const state = this.seriesState(title);
    return state === 'on' ? 'Series' : state === 'paused' ? 'Series paused' : '';
  }

  seriesButtonLabel(title: UpcomingTitle): string {
    const state = this.seriesState(title);
    return state === 'on'
      ? 'Turn off series rule'
      : state === 'paused'
        ? 'Resume series rule'
        : 'Record series';
  }

  /** The sentence under the series button, in the rule's own state. */
  seriesHint(title: UpcomingTitle): string {
    const rules = this.rulesFor(title);
    const state = this.seriesState(title);
    const channels = `${rules.length} channel${rules.length === 1 ? '' : 's'}`;
    if (state === 'on') {
      return `On ${channels} — every new airing is booked as the guide updates.`;
    }
    if (state === 'paused') {
      return `Paused on ${channels} — nothing new is booked until it is resumed.`;
    }
    const stations = this.seriesStations(title).length;
    return `Books every future airing on the ${stations} channel(s) this show airs on, and keeps doing it as the guide updates.`;
  }

  /**
   * What the last sweep did for this tile's rule, in one line, or ''.
   *
   * A rule that is on and has booked nothing for a fortnight looks exactly like
   * a rule that is working, so the tile says what the sweep found: airings in
   * the guide, booked, waiting for a slot, or a station it cannot record. The
   * first rule with something to say answers; a shell that predates per-rule
   * stats answers nothing at all rather than a made-up zero.
   */
  seriesStat(title: UpcomingTitle): string {
    const state = this.sweepState();
    if (!state) {
      return '';
    }
    for (const rule of this.rulesFor(title)) {
      const stat = ruleSweepStat(state, rule.stationId, rule.showTitle);
      const line = ruleSweepLine(stat, state.atMs, Date.now());
      if (line) {
        return line;
      }
    }
    return '';
  }

  private async loadSweepState(): Promise<void> {
    try {
      const state = await this.media.dvrSeriesSweepState?.();
      this.sweepState.set(state ?? null);
    } catch {
      this.sweepState.set(null);
    }
  }

  /**
   * Switch the rule off (or back on), from the tile that shows it.
   *
   * Turning it OFF pauses rather than deletes: the rule is what the user asked
   * for, "not right now" is not "forget it", and resuming re-enables the same
   * keys. Creating one is the same press as before — the tile's only job here
   * is to make an existing rule visible instead of only reachable from the IPTV
   * page's own control.
   */
  async toggleSeries(title: UpcomingTitle): Promise<void> {
    const state = this.seriesState(title);
    if (state === 'off') {
      await this.recordSeries(title);
      return;
    }
    this.busySeriesKey.set(title.key);
    try {
      if (state === 'on') {
        for (const rule of this.rulesFor(title)) {
          if (rule.enabled) {
            await this.scheduler.disableSeries(rule.key);
          }
        }
        this.notice.set(
          `Series rule paused for “${title.title}” — nothing new is booked until it is resumed.`,
        );
        return;
      }
      for (const rule of this.rulesFor(title)) {
        await this.scheduler.enableSeries(rule.stationId, rule.showTitle);
      }
      const sweep = await this.media.dvrSeriesSweep();
      void this.loadSweepState();
      this.notice.set(
        sweep
          ? `Series rule back on for “${title.title}” — ${sweep.booked} airing${sweep.booked === 1 ? '' : 's'} booked now.`
          : `Series rule back on for “${title.title}” — new airings are booked in the background.`,
      );
    } catch (err) {
      this.notice.set(
        `Could not change the series rule for “${title.title}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.busySeriesKey.set(null);
    }
  }

  /**
   * Keep this show booked as the guide updates.
   *
   * It creates a rule per channel the show airs on — the shell's rules are
   * keyed station + show, the same shape the IPTV player writes — and then asks
   * the shell for one sweep, so the press books what the guide already holds
   * instead of waiting for the next background pass. The sweep mints ordinary
   * schedule rows, cancellable like any other.
   */
  async recordSeries(title: UpcomingTitle): Promise<void> {
    const stations = this.seriesStations(title);
    if (stations.length === 0) {
      this.notice.set(`“${title.title}” — no channel airing it can be recorded from.`);
      return;
    }
    this.busySeriesKey.set(title.key);
    try {
      for (const stationId of stations) {
        await this.scheduler.enableSeries(stationId, title.title);
      }
      const sweep = await this.media.dvrSeriesSweep();
      void this.loadSweepState();
      const channels = `${stations.length} channel${stations.length === 1 ? '' : 's'}`;
      this.notice.set(
        sweep
          ? `Series rule on ${channels} for “${title.title}” — ${sweep.booked} airing${sweep.booked === 1 ? '' : 's'} booked now, and new ones as the guide updates.`
          : `Series rule on ${channels} for “${title.title}” — new airings are booked in the background.`,
      );
    } catch (err) {
      this.notice.set(
        `Could not set the series rule for “${title.title}”: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.busySeriesKey.set(null);
    }
  }

  /**
   * Ask the shell how the artwork downloader is doing, once on open.
   *
   * Posters are a cron job on the host, and Schedules Direct stops serving
   * images once the day's counter is spent — so a grid of fallback glyphs needs
   * a reason that is not "the guide carries no artwork for these shows". A
   * shell without the read (or a LAN tab on an older build) leaves this null
   * and the page says nothing rather than guessing.
   */
  private async loadArtworkStatus(): Promise<void> {
    try {
      const status = await this.media.sdArtworkStatus();
      this.artworkNote.set(artworkStatusLine(status, Date.now()));
    } catch {
      this.artworkNote.set(null);
    }
  }

  private async loadPosters(titles: ReadonlyArray<UpcomingTitle>): Promise<void> {
    const which = ++this.posterToken;
    const list = titles.filter((title) => !!title.programId).slice(0, POSTER_BUDGET);
    for (let i = 0; i < list.length; i += POSTER_CHUNK) {
      if (which !== this.posterToken) {
        return;
      }
      const chunk = list.slice(i, i + POSTER_CHUNK);
      const found: Record<string, string> = {};
      await Promise.all(
        chunk.map(async (title) => {
          if (this.posters()[title.key]) {
            return;
          }
          try {
            const detail = await this.media.sdEpgProgramDetail(title.programId!);
            const image = pickPoster(detail?.artwork ?? []);
            if (!image) {
              return;
            }
            found[title.key] = `data:${image.mime};base64,${image.dataBase64}`;
          } catch {
            // A missing poster is not a page error: the tile falls back to its
            // kind glyph, exactly like a library tile with no artwork.
          }
        }),
      );
      if (which !== this.posterToken) {
        return;
      }
      this.mergePosters(found);
    }
  }

  /**
   * Fold one chunk's posters into the map.
   *
   * ONE signal write per chunk: every write re-checks the whole grid, and a
   * write per image meant seventy-two redraws of three hundred tiles before the
   * posters had even landed.
   */
  private mergePosters(found: Record<string, string>): void {
    if (Object.keys(found).length === 0) {
      return;
    }
    this.posters.update((map) => ({ ...map, ...found }));
  }
}
