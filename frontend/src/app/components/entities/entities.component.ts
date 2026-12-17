import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';

import { NativeBridgeService } from '../../services/native-bridge.service';
import type { OllamaLanExposure } from '../../services/native-bridge.service';
import {
  EntityAnalysisHealth,
  EntityMention,
  EntityQuoteProgress,
  EntitySummary,
  NativeMediaService,
  OutletProfile,
  OutletSource,
  SourceAnalysis,
} from '../../services/native-media.service';
import { quoteBackfillStalled, timeAgo } from '../../services/entity-quote.util';
import { analysisQueueLine } from '../../services/analysis-backlog.util';
// The same bar arithmetic the dashboard uses, so a share reads the same way on
// both pages instead of two roundings disagreeing by a pixel.
import { sharePercent } from '../../services/home-insights.util';
import { ProfileService, profileIcon } from '../../services/profile.service';

/** One heading of the entity list: a category, or a kind when there is none. */
export interface EntityCategoryGroup {
  /** `Automobile`, or the kind (`Thing`) when the model placed it nowhere. */
  label: string;
  /** The broad bucket the shell answered with (`thing`, `person`, …). */
  kind: string;
  /** True when the label came from the model, false when it is the kind. */
  named: boolean;
  rows: EntitySummary[];
}

/**
 * The shell analyses two media types, and each can be switched off on its own
 * in About, so a dossier says which one a mention came from. `article` is a
 * story from a subscribed RSS feed, `episode` is a transcribed podcast episode;
 * an unknown kind is shown as the shell spelled it rather than hidden.
 */
export function mediaLabel(kind: string): string {
  switch ((kind || '').trim().toLowerCase()) {
    case 'article':
      return 'RSS';
    case 'episode':
      return 'Podcast';
    default:
      return kind || 'Source';
  }
}

/** The badge's tooltip: what that kind actually is, in a sentence. */
export function mediaTitle(kind: string): string {
  switch ((kind || '').trim().toLowerCase()) {
    case 'article':
      return 'A story from a feed you subscribe to';
    case 'episode':
      return 'A podcast episode the shell transcribed';
    default:
      return kind ? `${kind} source` : 'Source';
  }
}

/** `thing` → `Thing`, `org` → `Organization`: the fallback heading. */
function kindLabel(kind: string): string {
  const k = (kind || '').trim().toLowerCase();
  if (!k) {
    return 'Other';
  }
  if (k === 'org') {
    return 'Organization';
  }
  return k.charAt(0).toUpperCase() + k.slice(1);
}

/**
 * How many analysed pieces of ONE outlet the shell needs before it profiles it
 * (`outlets::MIN_SAMPLES`). Mirrored here because the page states the rule: a
 * list of three rows beside a library of hundreds of sources otherwise reads as
 * "only three sources were processed" (bench 2026-11-05).
 */
export const OUTLET_MIN_SAMPLES = 5;

/** How many outlets the at-a-glance chart draws; the full list stays below it. */
const OUTLET_CHART_ROWS = 8;

/** One bar of the outlets chart: an outlet, its count, and its share of the biggest. */
export interface OutletBar {
  outlet: string;
  analysed: number;
  profiled: boolean;
  /** Width of the bar, as a percentage of the busiest outlet's count. */
  percent: number;
}

/**
 * The entity index: people, places and things named in podcast transcripts and
 * RSS articles, with a dossier per entity (what it said, what was said about
 * it, by whom) and the synopsis of each source behind a mention.
 */
@Component({
  selector: 'app-entities',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './entities.component.html',
  styleUrls: ['./entities.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EntitiesComponent implements OnInit, OnDestroy {
  private readonly media = inject(NativeMediaService);

  /** No shell behind this page: nothing has indexed anything here at all. */
  protected readonly shellless = !this.media.available;
  private readonly bridge = inject(NativeBridgeService);
  /**
   * The index is PER PROFILE, and every read below passes this: the page used
   * to show whichever profile the shell called "default" while the rest of the
   * app followed the picker, so a box with several profiles showed someone
   * else's library (bench 2026-11-05).
   */
  private readonly profiles = inject(ProfileService);
  private unlisten: (() => void) | null = null;

  readonly entities = signal<EntitySummary[]>([]);
  readonly loading = signal(true);
  readonly query = signal('');

  /**
   * The list grouped by CATEGORY (`Automobile`), not by kind.
   *
   * A Honda Passport is a `thing`, which is true and useless: the shell has the
   * model name the class of thing it is and folds that answer onto its own
   * list, so a person's library reads Automobile · Automobile · Automobile
   * instead of one long Thing. An entity the model could not place keeps its
   * kind as its group, which is the honest bucket rather than a guess.
   *
   * Named categories come first (alphabetically), then the kind fallbacks, so
   * searching never reshuffles a category from one end of the page to the
   * other.
   */
  readonly categoryGroups = computed<EntityCategoryGroup[]>(() => {
    const groups = new Map<string, EntityCategoryGroup>();
    for (const e of this.entities()) {
      const named = (e.category ?? '').trim();
      const label = named || kindLabel(e.kind);
      const key = named ? `category:${label.toLowerCase()}` : `kind:${e.kind}`;
      const group = groups.get(key) ?? { label, kind: e.kind, named: !!named, rows: [] };
      group.rows.push(e);
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => {
      if (a.named !== b.named) {
        return a.named ? -1 : 1;
      }
      return a.label.localeCompare(b.label);
    });
  });
  /**
   * How much of the index still has no sentence, across the loaded list.
   *
   * The shell repairs those a source at a time, so the honest presentation is a
   * number that goes down — an entity whose every mention lacks a quote shows
   * its source's synopsis instead, which reads as a bug without this line.
   */
  /**
   * The shell's own quote queue (missing/sources/asked/lastMs), so the page can
   * show the backfill DRAINING rather than a number that never moves.
   *
   * Null on a shell that predates it (and in a plain browser): the page then
   * says only what the rows carry instead of inventing a queue.
   */
  readonly quoteProgress = signal<EntityQuoteProgress | null>(null);

  /** Analyses the shell could not finish, and the window they are parked for. */
  readonly analysisHealth = signal<EntityAnalysisHealth | null>(null);
  readonly retryMs = signal(6 * 3_600_000);

  /** Who else is using this machine's Ollama (null = no shell / not asked). */
  readonly exposure = signal<OllamaLanExposure | null>(null);

  /** Sources with no analysis yet, and the rate draining them (per hour). */
  readonly analysisBacklog = signal(0);
  readonly analysisThroughput = signal(0);
  /** What the last week sustained, so a burst today cannot promise it. */
  readonly analysisWeekRate = signal(0);
  /** Sources analysed over the last 7 days — the index's real coverage. */
  readonly analysedWeek = signal(0);

  /**
   * "Backlog: 6,071 sources waiting, and nothing has finished in the last 24 h —
   * no estimate until the model answers."
   *
   * The lines above say how much of the index still has no quote; this one says
   * how much of it has not been READ yet, which is the queue that makes the
   * index grow at all. Priced by the measured rate, so a queue draining at 0.5
   * an hour is four days of work rather than a number nobody can act on.
   */
  readonly analysisBacklogLine = computed(() =>
    // Same line as the home card, from the same helper: the queue priced, plus
    // the silence once the index has had no turn. A number that reads one way
    // on one page and another way on the next is worse than no number.
    analysisQueueLine(
      this.analysisBacklog(),
      this.analysisThroughput(),
      this.analysisWeekRate(),
      this.analysisHealth()?.lastDoneMs ?? 0,
    ),
  );

  /**
   * "3 sources could not be analysed (the last one 12 min ago), so nothing they
   * name is in the index. The shell said: … They are retried after 6 h."
   *
   * A failed analysis is parked rather than lost, and while it waits it
   * contributes NOTHING to the list — so the page reads as a library with no new
   * material exactly when the model is the thing that broke (bench 2026-11-04:
   * two sources for days while every turn timed out). Null when nothing is
   * parked, so a healthy index says nothing at all.
   */
  readonly analysisFailure = computed(() => {
    const h = this.analysisHealth();
    if (!h || h.failed <= 0) {
      return null;
    }
    const n = h.failed === 1 ? '1 source' : `${h.failed.toLocaleString()} sources`;
    const when = h.lastMs > 0 ? ` (the last one ${this.ago(h.lastMs)})` : '';
    const error = (h.lastError || '').trim().replace(/\.$/, '');
    const why = error ? ` The shell said: ${error}.` : '';
    const hours = Math.max(1, Math.round(this.retryMs() / 3_600_000));
    return `${n} could not be analysed${when}, so nothing they name is in the index.${why} They are retried after ${hours} h.`;
  });

  /**
   * "A device is using this machine's Ollama (192.0.2.237), so analyses here
   * wait their turn — the last one landed 3 days ago."
   *
   * The index looks healthiest exactly when another device holds the GPU: no
   * turn runs, so nothing fails and nothing is indexed (bench 2026-11-04: two
   * sources for days while one device held five sockets). Null when no other
   * device is attached to this machine's Ollama.
   */
  readonly sharedHostNote = computed(() => {
    const exposure = this.exposure();
    if (!exposure || !exposure.local || exposure.peers.length === 0) {
      return null;
    }
    const who = exposure.peers
      .map((peer) => (peer.count > 1 ? `${peer.addr} (${peer.count})` : peer.addr))
      .join(', ');
    const devices =
      exposure.peers.length === 1 ? 'A device is' : `${exposure.peers.length} devices are`;
    const lastDone = this.analysisHealth()?.lastDoneMs ?? 0;
    const moved =
      lastDone > 0
        ? `the last analysis landed ${this.ago(lastDone)}`
        : 'no analysis has landed here yet';
    return `${devices} using this machine's Ollama (${who}), so analyses here wait their turn — ${moved}.`;
  });

  /**
   * "227 sources still need a quote — 20 of them asked so far (last one 6 min
   * ago)." The count alone cannot tell a queue that is draining from one that
   * is stuck, and a person watching the page deserves the difference.
   */
  readonly quoteQueue = computed(() => {
    const q = this.quoteProgress();
    if (!q || q.missing <= 0) {
      return null;
    }
    const sources = q.sources === 1 ? '1 source' : `${q.sources.toLocaleString()} sources`;
    const asked = q.asked > 0 ? ` — ${q.asked.toLocaleString()} of them asked so far` : '';
    const last = q.asked > 0 && q.lastMs ? `, the last one ${this.ago(q.lastMs)}` : '';
    // A queue that has stopped moving is not the same as a slow one, and the
    // count above cannot say which it is.
    const stalled = quoteBackfillStalled(q, Date.now())
      ? ` Nothing has been asked for over an hour, so the model may be busy or down.`
      : '';
    return `${sources} still need a quote${asked}${last}.${stalled}`;
  });

  /** "6 min ago" — how long since the backfill's last turn ('' when never). */
  ago(ms: number): string {
    return timeAgo(ms, Date.now());
  }

  readonly unquotedMentions = computed(() =>
    this.entities().reduce((sum, e) => sum + (e.unquoted ?? 0), 0),
  );
  readonly totalMentions = computed(() =>
    this.entities().reduce((sum, e) => sum + e.mentions, 0),
  );

  readonly selected = signal<EntitySummary | null>(null);
  readonly mentions = signal<EntityMention[]>([]);
  readonly analyses = signal<Record<string, SourceAnalysis | null>>({});

  readonly said = computed(() => this.mentions().filter(m => m.relation === 'said'));
  readonly about = computed(() => this.mentions().filter(m => m.relation === 'about'));
  readonly mentioned = computed(() => this.mentions().filter(m => m.relation === 'mentioned'));
  readonly groups = computed(() => [
    { title: 'Said', rows: this.said() },
    { title: 'Said about', rows: this.about() },
    { title: 'Mentioned', rows: this.mentioned() },
  ]);

  /**
   * "Built from 4 RSS articles and 2 podcast episodes" — DISTINCT sources per
   * media type, not mentions, because one article naming an entity four times
   * is still one article.
   */
  readonly sourceBreakdown = computed(() => {
    const seen = new Map<string, Set<string>>();
    for (const m of this.mentions()) {
      const kind = (m.sourceKind || '').trim().toLowerCase() || 'source';
      const set = seen.get(kind) ?? new Set<string>();
      set.add(this.sourceKey(m));
      seen.set(kind, set);
    }
    const parts = [...seen.entries()]
      .sort((a, b) => b[1].size - a[1].size)
      .map(([kind, set]) => {
        const n = set.size;
        if (kind === 'article') {
          return `${n} RSS ${n === 1 ? 'article' : 'articles'}`;
        }
        if (kind === 'episode') {
          return `${n} podcast ${n === 1 ? 'episode' : 'episodes'}`;
        }
        return `${n} ${kind} ${n === 1 ? 'source' : 'sources'}`;
      });
    if (!parts.length) {
      return '';
    }
    return `Built from ${parts.join(' and ')}.`;
  });

  readonly mediaLabel = mediaLabel;
  readonly mediaTitle = mediaTitle;

  readonly outlets = signal<OutletProfile[]>([]);
  /** The threshold the shell profiles an outlet at, quoted in the page. */
  readonly outletMinSamples = OUTLET_MIN_SAMPLES;
  /**
   * Every outlet with analysed pieces and whether it is profiled.
   *
   * `outlets` is only the PROFILED ones (what each row is rated on); this is
   * the whole list, so the page can say how many pieces an unprofiled outlet
   * has and how far it is from a profile. Empty on a shell that predates it.
   */
  readonly outletReads = signal<{ outlet: string; analysed: number; profiled: boolean }[]>([]);
  readonly rating = signal<string | null>(null);

  /**
   * The outlet whose pieces are open, and the pieces the shell answered.
   *
   * A bar is a count, and a count nobody can look inside is a number to take on
   * trust: the whole point of charting the outlets was that one feed carried
   * 214 of 234 sources, and "which stories?" is the next question. Read-only,
   * so the LAN gateway serves it too.
   */
  readonly outletPicked = signal<string | null>(null);
  readonly outletSources = signal<OutletSource[]>([]);
  readonly outletOpening = signal(false);

  /** How many pieces the OPEN outlet's bar counted (0 = nothing open). */
  readonly outletPickedCount = computed(() => {
    const picked = this.outletPicked();
    if (!picked) {
      return 0;
    }
    return this.outletReads().find((row) => row.outlet === picked)?.analysed ?? 0;
  });

  /**
   * The outlets the index reads MOST, as bars.
   *
   * The rated rows below are only the outlets past the profiling threshold and
   * the full list is a `<details>`, so the biggest feeds in the index had no
   * shape anywhere: on the bench one feed carried 214 of 234 sources and the
   * page said so only as a line of text. It reads `outletReads`, which the
   * shell answers for the ACTIVE profile, so the chart follows the picker like
   * every other number here. Empty on a shell that predates the field.
   */
  readonly outletChart = computed<OutletBar[]>(() => {
    const rows = [...this.outletReads()]
      .sort((a, b) => b.analysed - a.analysed || a.outlet.localeCompare(b.outlet))
      .slice(0, OUTLET_CHART_ROWS);
    const max = Math.max(1, ...rows.map((row) => row.analysed));
    return rows.map((row) => ({ ...row, percent: sharePercent(row.analysed, max) }));
  });

  /**
   * Whose index this is, as a chip in the heading.
   *
   * Every read on this page is scoped to the active profile, and the numbers
   * differ by a factor between them on the same box (bench 2026-11-05: 234
   * sources on one profile, 1,153 on the other), so a screenshot — or a TV
   * across the room — has to say which one it is showing. Empty when the shell
   * names no profile (a plain browser), and the heading then says nothing
   * rather than inventing a name.
   */
  readonly profileName = computed(() => {
    const profile = this.profiles.activeProfile?.() ?? null;
    const name = (profile?.name ?? '').trim();
    if (!name) {
      return '';
    }
    return `${profileIcon(profile?.icon)} ${name}`;
  });

  /**
   * "234 sources analysed in the last 7 days. An outlet is profiled once at
   * least 5 of its own pieces have been read, so 3 outlets have a profile —
   * each row is rated on that outlet's own pieces, not on the whole index."
   *
   * The bottom of this page lists one row per PROFILED outlet, and the shell
   * only profiles an outlet with `OUTLET_MIN_SAMPLES` analysed pieces of its
   * own. Three rows beside a library of hundreds of sources read as "the app
   * only processed three sources" (bench 2026-11-05: 234 analysed sources from
   * four outlets, 214 of them one feed), so the section carries the week's
   * count, the number of outlets READ (not just rated), the threshold and what
   * a row's number actually counts. Null when the shell has no history to
   * report (plain browser, older shell).
   */
  readonly outletCoverage = computed(() => {
    const reads = this.outletReads();
    const sources = this.analysedWeek();
    const profiled = reads.length
      ? reads.filter((o) => o.profiled).length
      : this.outlets().length;
    if (sources <= 0 && profiled === 0) {
      return null;
    }
    const read =
      sources > 0
        ? `${sources.toLocaleString()} source${sources === 1 ? '' : 's'} analysed in the last 7 days`
        : 'No source in this profile has been analysed yet';
    const outlets = reads.length
      ? `, from ${reads.length === 1 ? '1 outlet' : `${reads.length.toLocaleString()} outlets`}`
      : '';
    const rule = `An outlet is profiled once at least ${OUTLET_MIN_SAMPLES} of its own pieces have been read`;
    if (profiled === 0) {
      return `${read}${outlets}. ${rule}, and none has that many yet.`;
    }
    const listed =
      profiled === 1 ? '1 outlet has a profile' : `${profiled} outlets have a profile`;
    return `${read}${outlets}. ${rule}, so ${listed} — each row is rated on that outlet's own pieces, not on the whole index.`;
  });

  /**
   * Open (or close) one bar's pieces. Pressing the open one closes it, so a
   * remote's OK toggles the list instead of only ever adding to the page.
   */
  async openOutlet(outlet: string): Promise<void> {
    if (this.outletPicked() === outlet) {
      this.closeOutlet();
      return;
    }
    this.outletPicked.set(outlet);
    this.outletSources.set([]);
    this.outletOpening.set(true);
    try {
      this.outletSources.set(
        await this.media.outletSources(outlet, this.profiles.activeProfileId()),
      );
    } finally {
      this.outletOpening.set(false);
    }
  }

  closeOutlet(): void {
    this.outletPicked.set(null);
    this.outletSources.set([]);
  }

  async rateOutlet(outlet: string): Promise<void> {
    this.rating.set(outlet);
    const fresh = await this.media.rateOutlet(outlet, this.profiles.activeProfileId());
    if (fresh) {
      this.outlets.update(list => [fresh, ...list.filter(o => o.outlet !== fresh.outlet)]);
    }
    this.rating.set(null);
  }

  private initialised = false;
  /** The profile the current list was read for (0 = nothing read yet). */
  private loadedProfile = 0;

  constructor() {
    // Switching profile re-reads this page instead of leaving another
    // profile's index on screen until a reload. `initialised` keeps the
    // effect's first run from loading a second time beside `ngOnInit`.
    effect(() => {
      const profile = this.profiles.activeProfileId();
      if (!this.initialised || profile === this.loadedProfile) {
        return;
      }
      void this.loadForProfile();
    });
  }

  async ngOnInit(): Promise<void> {
    // Guard: this hook loads several things, and a second run would replace the
    // list under a write already in flight (a spec that awaits `ngOnInit` by
    // hand and then lets change detection call it again is exactly that).
    if (this.initialised) {
      return;
    }
    this.initialised = true;
    await this.loadForProfile();
    await this.listenUpdates();
    await this.listenOutlets();
  }

  /** Everything this page reads, for the ACTIVE profile. */
  private async loadForProfile(): Promise<void> {
    const profile = this.profiles.activeProfileId();
    this.loadedProfile = profile;
    this.categories.set(await this.media.entityCategories());
    this.outlets.set(await this.media.outletProfiles(profile));
    await this.refreshQuoteProgress();
    await this.reload();
  }

  ngOnDestroy(): void {
    this.unlisten?.();
    this.unlisten = null;
    this.unlistenOutlets?.();
    this.unlistenOutlets = null;
  }

  private unlistenOutlets: (() => void) | null = null;

  private async listenUpdates(): Promise<void> {
    if (!this.bridge.isNative) {
      return;
    }
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.unlisten = await listen('entities://updated', () => {
        void this.reload();
        // The backfill emits this as it works, so the queue figure above the
        // list moves with it instead of waiting for a reload.
        void this.refreshQuoteProgress();
        const sel = this.selected();
        if (sel) {
          void this.open(sel);
        }
      });
    } catch {
      /* plain browser: no shell events */
    }
  }

  /**
   * The outlets worker rates one outlet at a time, and a rating flips a bar in
   * the chart from "read but not profiled" to rated. It has its own event, so
   * the page re-reads those two answers instead of waiting for the next source
   * to be filed (which is a different worker on a different schedule).
   */
  private async listenOutlets(): Promise<void> {
    if (!this.bridge.isNative) {
      return;
    }
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.unlistenOutlets = await listen('outlets://updated', () => {
        void this.refreshOutlets();
      });
    } catch {
      /* plain browser: no shell events */
    }
  }

  /** The rated rows, and the per-outlet coverage the chart above them is drawn from. */
  private async refreshOutlets(): Promise<void> {
    this.outlets.set(await this.media.outletProfiles(this.profiles.activeProfileId()));
    await this.refreshQuoteProgress();
  }

  private async refreshQuoteProgress(): Promise<void> {
    const res = await (
      this.media.entityExtraction?.(this.profiles.activeProfileId()) ?? Promise.resolve(null)
    ).catch(() => null);
    this.quoteProgress.set(res?.quotes ?? null);
    this.analysisHealth.set(res?.analysis ?? null);
    this.analysisBacklog.set(res?.backlog ?? 0);
    this.analysisThroughput.set(res?.throughput?.perHour ?? 0);
    const week = res?.history ?? [];
    const analysed = week.reduce((sum, day) => sum + day.analysed, 0);
    this.analysedWeek.set(analysed);
    this.outletReads.set(res?.outlets ?? []);
    this.analysisWeekRate.set(week.length ? analysed / (7 * 24) : 0);
    this.exposure.set(res?.lan ?? null);
    this.retryMs.set(res?.retryMs && res.retryMs > 0 ? res.retryMs : 6 * 3_600_000);
  }

  async reload(): Promise<void> {
    this.loading.set(true);
    this.entities.set(
      await this.media.entitiesList(this.query(), undefined, this.profiles.activeProfileId()),
    );
    this.loading.set(false);
  }

  async search(value: string): Promise<void> {
    this.query.set(value);
    await this.reload();
  }

  async open(entity: EntitySummary): Promise<void> {
    this.selected.set(entity);
    this.analyses.set({});
    const rows = await this.media.entityDossier(entity.key, this.profiles.activeProfileId());
    this.mentions.set(rows);
    await this.loadAliases(entity.key);
    const seen = new Set<string>();
    for (const m of rows) {
      const k = this.sourceKey(m);
      if (seen.has(k)) {
        continue;
      }
      seen.add(k);
      const a = await this.media.sourceAnalysis(m.sourceKind, m.sourceId);
      this.analyses.update(cur => ({ ...cur, [k]: a }));
    }
  }

  close(): void {
    this.selected.set(null);
    this.mentions.set([]);
    this.aliases.set([]);
    this.mergeTarget.set('');
  }

  // --- The category is the model's answer, so it has to be correctable ------
  //
  // The page groups by category, which makes a wrong one visible — a bare
  // "The Bear" filed as an Animal. A person knows better than the model about
  // their own library, so the dossier carries the choice: a label, "none of
  // them", or back to automatic. The LABELS come from the shell (one list, so
  // the picker can never offer something the shell refuses to store).
  readonly categories = signal<{ label: string; kind: string }[]>([]);
  readonly categorySaving = signal(false);
  readonly categoryError = signal<string | null>(null);

  /** The labels that apply to the open entity's kind ("Company" is not a thing). */
  readonly categoryChoices = computed(() => {
    const kind = this.selected()?.kind ?? '';
    return this.categories().filter((c) => c.kind === kind);
  });

  /** `''` = automatic, `'-'` = none of them, anything else = a label. */
  async setCategory(value: string): Promise<void> {
    const sel = this.selected();
    if (!sel || this.categorySaving()) {
      return;
    }
    const category = value === '' ? null : value === '-' ? '' : value;
    this.categorySaving.set(true);
    this.categoryError.set(null);
    try {
      if (!(await this.media.entityCategorySet(sel.key, category, this.profiles.activeProfileId()))) {
        this.categoryError.set('That category could not be saved.');
        return;
      }
      // The entity moved to another group in the list, so re-read it and keep
      // the dossier open on the fresh row (the mentions do not change).
      await this.reload();
      this.selected.set(this.entities().find((e) => e.key === sel.key) ?? { ...sel, category });
    } finally {
      this.categorySaving.set(false);
    }
  }

  /** Names that were merged into the open entity (the dossier already includes them). */
  readonly aliases = signal<string[]>([]);
  readonly mergeTarget = signal('');
  readonly mergeChoices = computed(() => {
    const sel = this.selected();
    return this.entities().filter(e => e.key !== sel?.key);
  });

  private async loadAliases(key: string): Promise<void> {
    const pairs = await this.media.entityAliasesList(this.profiles.activeProfileId());
    this.aliases.set(pairs.filter(([, canonical]) => canonical === key).map(([alias]) => alias));
  }

  async merge(): Promise<void> {
    const sel = this.selected();
    const target = this.mergeTarget();
    if (!sel || !target) {
      return;
    }
    // The open entity becomes an alias of the chosen one.
    if (await this.media.entityAliasSet(sel.key, target, this.profiles.activeProfileId())) {
      const dest = this.entities().find(e => e.key === target) ?? null;
      this.mergeTarget.set('');
      await this.reload();
      if (dest) {
        await this.open(dest);
      } else {
        this.close();
      }
    }
  }

  async unmerge(alias: string): Promise<void> {
    const sel = this.selected();
    if (sel && (await this.media.entityAliasSet(alias, null, this.profiles.activeProfileId()))) {
      await this.reload();
      await this.open(sel);
    }
  }

  sourceKey(m: EntityMention): string {
    return `${m.sourceKind}:${m.sourceId}`;
  }

  analysisFor(m: EntityMention): SourceAnalysis | null {
    return this.analyses()[this.sourceKey(m)] ?? null;
  }

  when(ms: number): string {
    return ms > 0 ? new Date(ms).toLocaleDateString() : '';
  }
}
