import { TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';

import { EntitiesComponent } from './entities.component';
import {
  EntityMention,
  EntitySummary,
  NativeMediaService,
  SourceAnalysis,
} from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ProfileService } from '../../services/profile.service';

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

const entity: EntitySummary = {
  key: 'jane doe',
  name: 'Jane Doe',
  kind: 'person',
  category: '',
  mentions: 2,
  sources: 2,
  lastMs: 1_770_000_000_000,
};

function mention(overrides: Partial<EntityMention>): EntityMention {
  return {
    entityKey: 'jane doe',
    name: 'Jane Doe',
    kind: 'person',
    category: '',
    relation: 'said',
    byWhom: '',
    quote: 'We will build it.',
    stance: 'neutral',
    sourceKind: 'article',
    sourceId: 'a1',
    sourceTitle: 'Plan announced',
    outlet: 'Daily',
    publishedMs: 1_770_000_000_000,
    ...overrides,
  } as EntityMention;
}

const analysis = {
  sourceKind: 'article',
  sourceId: 'a1',
  state: 'done',
  title: 'Plan announced',
  outlet: 'Daily',
  publishedMs: 0,
  synopsis: 'About a new plan.',
  conclusions: ['Funding is likely uncertain'],
  intent: 'inform',
  tone: 'neutral',
  claims: [],
  updatedMs: 0,
} as unknown as SourceAnalysis;

const outletProfile = {
  outlet: 'Daily',
  lean: 'center',
  sensationalism: 'low',
  sourcing: 'strong',
  confidence: 'low',
  rationale: 'Few sources.',
  evidence: ['Plan announced'],
  sampleSize: 5,
  model: 'm',
  generatedMs: 0,
};

describe('EntitiesComponent', () => {
  function setup(
    rows: EntitySummary[],
    mentions: EntityMention[] = [],
    onCategory?: (key: string, category: string | null) => void,
    shell = false,
  ) {
    eventHandlers.clear();
    const native = {
      entitiesList: vi.fn(async () => rows),
      entityDossier: vi.fn(async () => mentions),
      sourceAnalysis: vi.fn(async () => analysis),
      entityAliasesList: vi.fn(async () => [['j. doe', 'jane doe']] as [string, string][]),
      entityAliasSet: vi.fn(async () => true),
      entityCategories: vi.fn(async () => [
        { label: 'Television series', kind: 'thing' },
        { label: 'Automobile', kind: 'thing' },
        { label: 'Company', kind: 'org' },
      ]),
      entityCategorySet: vi.fn(async (key: string, category: string | null) => {
        onCategory?.(key, category);
        return true;
      }),
      outletProfiles: vi.fn(async () => [outletProfile]),
      outletSources: vi.fn(async () => [
        {
          sourceKind: 'article',
          sourceId: 'a1',
          title: 'Corridor widening approved',
          publishedMs: Date.now() - 3_600_000,
          analysedMs: Date.now() - 3_000_000,
          entities: 2,
        },
      ]),
      rateOutlet: vi.fn(async () => ({ ...outletProfile, lean: 'right', sampleSize: 9 })),
      entityExtraction: vi.fn(async () => ({
        kinds: { article: true, episode: true },
        disabledByEnv: false,
        quotes: { missing: 1237, sources: 227, asked: 20, lastMs: Date.now() - 6 * 60_000 },
        // 234 sources read this week, as the bench box reports it.
        history: [
          { dayStartMs: 0, analysed: 200 },
          { dayStartMs: 86_400_000, analysed: 34 },
        ],
        // Every outlet read, including the ones below the profiling threshold.
        outlets: [
          { outlet: 'Daily', analysed: 200, profiled: true },
          { outlet: 'Second', analysed: 30, profiled: true },
          { outlet: 'Third', analysed: 4, profiled: false },
        ],
      })),
    };
    // The page reads the ACTIVE profile's index; a controllable signal is what
    // makes the switch testable without a real profile store.
    const activeProfile = signal(1);
    // The heading names the profile it is showing, so the stub carries the
    // `activeProfile` computed the real service derives from the picker.
    const profileInfo = computed(() => ({
      id: activeProfile(),
      name: activeProfile() === 2 ? 'Derek' : 'Default',
      icon: activeProfile() === 2 ? 'tiger' : 'person',
      created_at_ms: 0,
    }));
    TestBed.configureTestingModule({
      imports: [EntitiesComponent],
      providers: [
        { provide: NativeMediaService, useValue: native },
        { provide: NativeBridgeService, useValue: { isNative: shell } },
        {
          provide: ProfileService,
          useValue: { activeProfileId: activeProfile, activeProfile: profileInfo },
        },
      ],
    });
    const fixture = TestBed.createComponent(EntitiesComponent);
    return { fixture, native, cmp: fixture.componentInstance, activeProfile };
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it('loads the entity list', async () => {
    const { fixture, cmp, native } = setup([entity]);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(cmp.entities()).toHaveLength(1);
    expect(fixture.nativeElement.textContent).toContain('Jane Doe');
    expect(native.entitiesList).toHaveBeenCalledWith('', undefined, 1);
  });

  it('lists outlet profiles and re-rates one', async () => {
    const { fixture, cmp, native } = setup([entity]);
    await cmp.ngOnInit();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('lean: center');
    expect(fixture.nativeElement.textContent).toContain('low confidence');
    await cmp.rateOutlet('Daily');
    expect(native.rateOutlet).toHaveBeenCalledWith('Daily', 1);
    expect(cmp.outlets()).toHaveLength(1);
    expect(cmp.outlets()[0].lean).toBe('right');
  });

  /**
   * The gap line can say how big the gap is; only the shell's queue can say
   * whether anything is being done about it. Both halves are needed: a count
   * that never moves reads as a stuck index.
   */
  it('says how much of the quote queue the shell has worked through', async () => {
    const rows = [{ ...entity, unquoted: 2 }];
    const { fixture, cmp, native } = setup(rows);
    await cmp.ngOnInit();
    fixture.detectChanges();

    const queue = cmp.quoteQueue()!;
    expect(queue).toContain('227 sources still need a quote');
    expect(queue).toContain('20 of them asked so far');
    expect(queue).toContain('6 min ago');
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('2 of 2 mentions have no quote yet');
    expect(text).toContain('227 sources still need a quote');

    // Nothing waiting: no queue sentence at all (the gap line is gone too).
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 227, lastMs: Date.now() },
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    expect(cmp.quoteQueue()).toBeNull();

    // A queue that has not moved in an hour is a model problem, and the line
    // has to say so rather than reading as a slow but healthy index.
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 900, sources: 100, asked: 20, lastMs: Date.now() - 3 * 3_600_000 },
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    expect(cmp.quoteQueue()).toContain('3 h ago');
    expect(cmp.quoteQueue()).toContain('model may be busy or down');
  });

  /**
   * The backlog is the part of the index nobody has READ yet, and "N waiting"
   * alone cannot say whether that is an hour or a week — which is the question
   * this page exists to answer when the index looks stuck.
   */
  it('prices what has never been read at the measured rate', async () => {
    const { fixture, cmp, native } = setup([entity]);
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      throughput: { analysed: 12, hours: 24, perHour: 0.5 },
      backlog: 4,
    }));
    await cmp.ngOnInit();
    fixture.detectChanges();
    expect(cmp.analysisBacklogLine()).toContain('4 sources waiting');
    expect(cmp.analysisBacklogLine()).toContain('about 8 h at the current rate');
    expect(fixture.nativeElement.textContent).toContain('4 sources waiting');

    // Nothing coming off the queue: no flattering estimate.
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      throughput: { analysed: 0, hours: 24, perHour: 0 },
      backlog: 40,
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    expect(cmp.analysisBacklogLine()).toContain('no estimate until the model answers');

    // A burst today must not promise a pace the box has not held: the week's
    // trend is what it still owes.
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      throughput: { analysed: 12, hours: 24, perHour: 0.5 },
      history: [{ dayStartMs: Date.now() - 86_400_000, analysed: 24 }],
      backlog: 4,
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    expect(cmp.analysisBacklogLine()).toContain("this week's pace of 0.1/h");
    expect(cmp.analysisBacklogLine()).toContain('about 28 h');

    // A drained queue says nothing at all: the quote lines above already speak.
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      throughput: { analysed: 12, hours: 24, perHour: 0.5 },
      backlog: 0,
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    fixture.detectChanges();
    expect(cmp.analysisBacklogLine()).toBeNull();
  });

  /**
   * A failed analysis is parked for the retry window and contributes nothing to
   * the index meanwhile, so the page has to NAME it — the two sources that sat
   * there for days while every turn timed out (2026-11-04) looked exactly like a
   * library with no new stories.
   */
  it('names the sources the shell could not analyse, and how long they wait', async () => {
    const { fixture, cmp, native } = setup([entity]);
    await cmp.ngOnInit();
    fixture.detectChanges();
    // Nothing parked: a healthy index says nothing about failures.
    expect(cmp.analysisFailure()).toBeNull();

    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      analysis: {
        failed: 3,
        lastMs: Date.now() - 12 * 60_000,
        lastError: 'qwen2.5-coder-8k:latest did not answer within 900 s of analysis work',
        model: 'qwen2.5-coder-8k:latest',
      },
      retryMs: 6 * 3_600_000,
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    fixture.detectChanges();

    const failure = cmp.analysisFailure()!;
    expect(failure).toContain('3 sources could not be analysed');
    expect(failure).toContain('12 min ago');
    expect(failure).toContain('did not answer within 900 s');
    expect(failure).toContain('retried after 6 h');
    expect(fixture.nativeElement.textContent).toContain('3 sources could not be analysed');
  });

  /**
   * The index looks healthiest exactly when another device holds the GPU: no
   * turn runs, so nothing fails and nothing is indexed (bench 2026-11-04: two
   * sources for days while one device held five sockets). The page has to name
   * the device and say how long the queue has waited.
   */
  it('says when another device is holding the GPU the analyses need', async () => {
    const { fixture, cmp, native } = setup([entity]);
    await cmp.ngOnInit();
    fixture.detectChanges();
    // Nobody else attached: the index says nothing about the GPU.
    expect(cmp.sharedHostNote()).toBeNull();

    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      analysis: {
        failed: 0,
        lastMs: 0,
        lastError: '',
        model: '',
        analysed: 0,
        lastDoneMs: Date.now() - 5 * 60_000,
      },
      retryMs: 6 * 3_600_000,
      lan: {
        url: 'http://127.0.0.1:11434',
        local: true,
        port: 11434,
        listeningOnAll: true,
        shared: false,
        peers: [{ addr: '192.0.2.237', count: 5 }],
      },
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    fixture.detectChanges();

    const note = cmp.sharedHostNote()!;
    expect(note).toContain('A device is using this machine');
    expect(note).toContain('192.0.2.237 (5)');
    expect(note).toContain('5 min ago');
    expect(fixture.nativeElement.textContent).toContain('192.0.2.237 (5)');

    // An Ollama on another machine is that host's business, not this page's.
    (native as unknown as { entityExtraction: unknown }).entityExtraction = vi.fn(async () => ({
      kinds: { article: true, episode: true },
      disabledByEnv: false,
      quotes: { missing: 0, sources: 0, asked: 3, lastMs: Date.now() },
      lan: {
        url: 'http://192.0.2.237:11434',
        local: false,
        port: 11434,
        listeningOnAll: true,
        shared: false,
        peers: [{ addr: '192.0.2.10', count: 2 }],
      },
    }));
    await (cmp as unknown as { refreshQuoteProgress: () => Promise<void> }).refreshQuoteProgress();
    expect(cmp.sharedHostNote()).toBeNull();
  });

  it('groups the list by category, and by kind where the model placed nothing', async () => {
    // The ask: Honda Passport → thing → Automobile, grouped like Automobile.
    // The shell files the model's answer; the page only has to present it.
    const rows: EntitySummary[] = [
      { ...entity, key: 'honda passport', name: 'Honda Passport', kind: 'thing', category: 'Automobile' },
      { ...entity, key: 'ford f150', name: 'Ford F-150', kind: 'thing', category: 'Automobile' },
      { ...entity, key: 'phoenix', name: 'Phoenix', kind: 'place', category: 'City' },
      { ...entity, key: 'jane doe', name: 'Jane Doe', kind: 'person', category: '' },
    ];
    const { fixture, cmp } = setup(rows);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    // Named categories first (alphabetically), then the kind fallback.
    expect(cmp.categoryGroups().map((g) => g.label)).toEqual(['Automobile', 'City', 'Person']);
    expect(cmp.categoryGroups()[0].rows.map((r) => r.name)).toEqual([
      'Honda Passport',
      'Ford F-150',
    ]);
    expect(cmp.categoryGroups()[2].named).toBe(false);

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Automobile');
    expect(text).toContain('City');
    // The kinds are still named, so a category is never a claim about the
    // bucket it came from.
    expect(text).toContain('thing');
  });

  it('shows the category on the dossier, and nothing when there is none', async () => {
    const rows = [{ ...entity, key: 'honda passport', name: 'Honda Passport', kind: 'thing', category: 'Automobile' }];
    const { fixture, cmp } = setup(rows, [mention({ entityKey: 'honda passport', kind: 'thing' })]);
    await cmp.ngOnInit();
    await cmp.open(rows[0]);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Automobile');

    await cmp.open(entity);
    fixture.detectChanges();
    expect(cmp.selected()?.category).toBe('');
  });

  it('shows an empty state without throwing', async () => {
    const { fixture, cmp } = setup([]);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(cmp.entities()).toEqual([]);
    expect(cmp.loading()).toBe(false);
  });

  it('groups a dossier by relation and loads each source synopsis once', async () => {
    const rows = [
      mention({ relation: 'said' }),
      mention({ relation: 'about', byWhom: 'John' }),
      mention({ relation: 'mentioned', sourceId: 'a2' }),
    ];
    const { fixture, cmp, native } = setup([entity], rows);
    await cmp.ngOnInit();
    await cmp.open(entity);
    fixture.detectChanges();
    expect(cmp.said()).toHaveLength(1);
    expect(cmp.about()).toHaveLength(1);
    expect(cmp.mentioned()).toHaveLength(1);
    expect(native.sourceAnalysis).toHaveBeenCalledTimes(2);
    expect(cmp.analysisFor(rows[0])?.synopsis).toBe('About a new plan.');
    expect(fixture.nativeElement.textContent).toContain('About a new plan.');
  });

  it('lists aliases and unmerges one', async () => {
    const { cmp, native } = setup([entity], [mention({})]);
    await cmp.open(entity);
    expect(cmp.aliases()).toEqual(['j. doe']);
    await cmp.unmerge('j. doe');
    expect(native.entityAliasSet).toHaveBeenCalledWith('j. doe', null, 1);
  });

  it('merges the open entity into the chosen one', async () => {
    const other = { ...entity, key: 'janet doe', name: 'Janet Doe' };
    const { cmp, native } = setup([entity, other], [mention({})]);
    await cmp.ngOnInit();
    await cmp.open(entity);
    cmp.mergeTarget.set('janet doe');
    await cmp.merge();
    expect(native.entityAliasSet).toHaveBeenCalledWith('jane doe', 'janet doe', 1);
    expect(cmp.selected()?.key).toBe('janet doe');
  });

  it('files the open entity under a hand-picked category, and moves it', async () => {
    // The ask: the model filed "The Bear" as an Animal; a person knows it is a
    // show. The picker writes the answer and the list re-reads it.
    const rows: EntitySummary[] = [
      { ...entity, key: 'the bear', name: 'The Bear', kind: 'thing', category: 'Animal' },
    ];
    // The shell's own answer, so the re-read after saving shows the new row.
    const { cmp, native } = setup(
      rows,
      [mention({ entityKey: 'the bear', kind: 'thing' })],
      (_key, category) => {
        rows[0].category = category;
      },
    );
    await cmp.ngOnInit();
    await cmp.open(rows[0]);

    // Only the labels that fit this entity's kind — "Company" is an org.
    expect(cmp.categoryChoices().map((c) => c.label)).toEqual(['Television series', 'Automobile']);

    await cmp.setCategory('Television series');
    expect(native.entityCategorySet).toHaveBeenCalledWith('the bear', 'Television series', 1);
    expect(cmp.selected()?.category).toBe('Television series');
  });

  it('sends the two deliberate blanks: none of them, and back to automatic', async () => {
    const { cmp, native } = setup([entity], [mention({})]);
    await cmp.ngOnInit();
    await cmp.open({ ...entity, category: 'Animal' });
    // `-` is "no category": an answer the model must not be asked again.
    await cmp.setCategory('-');
    expect(native.entityCategorySet).toHaveBeenLastCalledWith('jane doe', '', 1);
    // '' is "let the model decide": the shell stores NULL and asks again.
    await cmp.setCategory('');
    expect(native.entityCategorySet).toHaveBeenLastCalledWith('jane doe', null, 1);
  });

  it('says how many outlets have a profile, and why more are not listed', async () => {
    // The bottom of the page lists one row per PROFILED outlet, and the shell
    // needs `MIN_SAMPLES` analysed pieces of an outlet before it profiles it.
    // Three rows beside a library of hundreds of sources read as "only three
    // sources were processed" (bench 2026-11-05), so the section states the
    // week's real count and the threshold.
    const { fixture, cmp } = setup([entity]);
    await cmp.ngOnInit();
    cmp.outlets.set([
      outletProfile,
      { ...outletProfile, outlet: 'Second', sampleSize: 8 },
      { ...outletProfile, outlet: 'Third', sampleSize: 12 },
    ]);
    cmp.outletReads.set([
      { outlet: 'Daily', analysed: 200, profiled: true },
      { outlet: 'Second', analysed: 30, profiled: true },
      { outlet: 'Third', analysed: 12, profiled: true },
    ]);
    cmp.analysedWeek.set(234);
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('234 sources analysed in the last 7 days');
    expect(text).toContain('from 3 outlets');
    expect(text).toContain('at least 5 of its own pieces');
    expect(text).toContain('3 outlets have a profile');
    // The per-row figure is that outlet's sample, not the index total.
    expect(text).toContain('rated on 5 of its pieces');
  });

  it('says why no outlet is profiled instead of showing an empty section', async () => {
    const { fixture, cmp } = setup([entity]);
    await cmp.ngOnInit();
    cmp.outlets.set([]);
    cmp.outletReads.set([]);
    cmp.analysedWeek.set(234);
    fixture.detectChanges();

    expect((fixture.nativeElement.textContent as string)).toContain(
      'none has that many yet',
    );
  });

  /**
   * Follow-up to the coverage line: a rated row exists only for an outlet that
   * cleared the threshold, so the outlets BELOW it used to be invisible — the
   * page showed three names beside a library that had read four, and nothing
   * said which one was missing or how far off it was.
   */
  it('lists every outlet it has read, with how far it is from a profile', async () => {
    const { fixture, cmp } = setup([entity]);
    await cmp.ngOnInit();
    cmp.outletReads.set([
      { outlet: 'Car and Driver', analysed: 214, profiled: true },
      { outlet: 'Innovation Now', analysed: 8, profiled: true },
      { outlet: 'New Heights', analysed: 4, profiled: false },
    ]);
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Every outlet read (3)');
    expect(text).toContain('Car and Driver');
    expect(text).toContain('214 pieces read');
    expect(text).toContain('needs 5 for a profile');
  });

  /**
   * Every number here is one profile's, and the two differ by a factor on the
   * same box, so the page says whose index it is — a screenshot of it otherwise
   * cannot.
   */
  it('names the profile whose index it is, and follows a switch', async () => {
    const { fixture, cmp, activeProfile } = setup([entity]);
    await cmp.ngOnInit();
    fixture.detectChanges();
    expect(cmp.profileName()).toContain('Default');
    expect(fixture.nativeElement.querySelector('.entity-profile')?.textContent).toContain(
      'Default',
    );

    activeProfile.set(2);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(cmp.profileName()).toContain('Derek');
  });

  /**
   * Which feeds the index lives on, as bars: one outlet carried 214 of 234
   * sources and the page said so only inside a disclosure and a sentence.
   */
  it('charts the outlets the index reads most, biggest first', async () => {
    const { fixture, cmp } = setup([entity]);
    await cmp.ngOnInit();
    cmp.outletReads.set([
      { outlet: 'Car and Driver', analysed: 214, profiled: true },
      { outlet: 'Innovation Now', analysed: 8, profiled: true },
      { outlet: 'New Heights', analysed: 4, profiled: false },
    ]);
    fixture.detectChanges();

    const chart = cmp.outletChart();
    expect(chart.map((row) => row.outlet)).toEqual([
      'Car and Driver',
      'Innovation Now',
      'New Heights',
    ]);
    // Widths are a share of the busiest outlet, and a floor keeps the smallest
    // one visible instead of a zero-width bar that reads as unread.
    expect(chart[0].percent).toBe(100);
    expect(chart[2].percent).toBeGreaterThan(0);
    const names = [...fixture.nativeElement.querySelectorAll('.outlet-chart__name')].map(
      (node: Element) => node.textContent?.trim(),
    );
    expect(names).toEqual(['Car and Driver', 'Innovation Now', 'New Heights']);
    expect(fixture.nativeElement.textContent).toContain('The 3 busiest of 3 outlets');
  });

  /**
   * A bar is a count, and "which stories?" is the question a count cannot
   * answer: the drill-down reads the same rows the count is made of.
   */
  it('opens the pieces behind a bar, and closes on a second press', async () => {
    const { fixture, cmp, native } = setup([entity]);
    await cmp.ngOnInit();
    fixture.detectChanges();

    const pick = fixture.nativeElement.querySelector('.outlet-chart__pick') as HTMLButtonElement;
    expect(pick).toBeTruthy();
    pick.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    // The busiest bar, for the ACTIVE profile.
    expect(native.outletSources).toHaveBeenCalledWith('Daily', 1);
    expect(cmp.outletPicked()).toBe('Daily');
    expect(cmp.outletSources()).toHaveLength(1);
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Daily — what it contributed');
    expect(text).toContain('Corridor widening approved');
    expect(text).toContain('2 entities');

    // Pressing the open bar again closes it instead of leaving the page longer.
    (fixture.nativeElement.querySelector('.outlet-chart__pick') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(cmp.outletPicked()).toBeNull();
    expect(cmp.outletSources()).toEqual([]);
    expect(fixture.nativeElement.textContent).not.toContain('what it contributed');
  });

  it('caps the chart and keeps the full list for the disclosure', async () => {
    const { cmp } = setup([entity]);
    await cmp.ngOnInit();
    const many = Array.from({ length: 12 }, (_, i) => ({
      outlet: `Outlet ${String(i).padStart(2, '0')}`,
      analysed: 100 - i,
      profiled: true,
    }));
    cmp.outletReads.set(many);

    expect(cmp.outletChart()).toHaveLength(8);
    expect(cmp.outletChart()[0].outlet).toBe('Outlet 00');
    expect(cmp.outletChart().at(-1)?.outlet).toBe('Outlet 07');
    expect(cmp.outletReads()).toHaveLength(12);
  });

  /**
   * The outlets worker has its own event, and a rating is the only thing that
   * turns a grey bar into a rated row. Waiting for the NEXT source analysis
   * (a different worker) left a fresh rating off the page for minutes.
   */
  it('re-reads the outlets when the outlets worker rates one', async () => {
    const { fixture, cmp, native } = setup([entity], [], undefined, true);
    await cmp.ngOnInit();
    await until(() => eventHandlers.has('outlets://updated'));

    native.outletProfiles.mockResolvedValueOnce([
      { ...outletProfile, outlet: 'Second', sampleSize: 9 },
    ]);
    eventHandlers.get('outlets://updated')?.({});
    await until(() => cmp.outlets().some((o) => o.outlet === 'Second'));

    // Only the rated rows and their coverage are re-read; the entity list is
    // the analysis worker's event, not this one.
    expect(native.outletProfiles).toHaveBeenCalledTimes(2);
    expect(native.entitiesList).toHaveBeenCalledTimes(1);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Second');
  });

  /**
   * The index is per profile. Reading the default one left another profile's
   * library on screen however the picker was set, which is how a box with two
   * profiles showed 3 outlets beside 234 sources (bench 2026-11-05).
   */
  it('re-reads the index when the active profile changes', async () => {
    const { fixture, cmp, native, activeProfile } = setup([entity]);
    await cmp.ngOnInit();
    native.entitiesList.mockClear();
    native.entityExtraction.mockClear();
    native.outletProfiles.mockClear();

    activeProfile.set(2);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));

    expect(native.entitiesList).toHaveBeenCalledWith('', undefined, 2);
    expect(native.entityExtraction).toHaveBeenCalledWith(2);
    expect(native.outletProfiles).toHaveBeenCalledWith(2);
    expect(cmp.outlets()).toHaveLength(1);
  });

  it('says which media type each mention came from', async () => {
    // Two analysed kinds, each switchable on its own in About, so a dossier
    // that says "source" without saying which kind is half an answer. Distinct
    // SOURCES are counted, not mentions: one article naming it twice is one
    // article.
    const rows = [
      mention({ relation: 'said', sourceId: 'a1', sourceTitle: 'Plan announced' }),
      mention({ relation: 'mentioned', sourceId: 'a1', sourceTitle: 'Plan announced' }),
      mention({
        relation: 'about',
        sourceId: 'ep9',
        sourceKind: 'episode',
        sourceTitle: 'Episode 412',
        outlet: 'The Show',
      }),
    ];
    const { fixture, cmp } = setup([entity], rows);
    await cmp.ngOnInit();
    await cmp.open(entity);
    fixture.detectChanges();

    expect(cmp.sourceBreakdown()).toBe('Built from 1 RSS article and 1 podcast episode.');
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('RSS');
    expect(text).toContain('Podcast');

    // The labels are the shell's kinds, spelled for a reader.
    expect(cmp.mediaLabel('article')).toBe('RSS');
    expect(cmp.mediaLabel('episode')).toBe('Podcast');
    expect(cmp.mediaLabel('')).toBe('Source');
  });

  it('says how many mentions still have no quote, per entity and in total', async () => {
    // Those sources were analysed before the index asked a `mentioned` entity
    // for a sentence; the shell repairs them a source at a time, so the page
    // has to present a number that goes down rather than an empty-looking
    // dossier.
    const rows: EntitySummary[] = [
      { ...entity, key: 'mayor', name: 'Mayor', mentions: 4, sources: 3, unquoted: 3 },
      { ...entity, key: 'governor', name: 'Governor', mentions: 2, sources: 2, unquoted: 0 },
    ];
    const { fixture, cmp } = setup(rows);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(cmp.unquotedMentions()).toBe(3);
    expect(cmp.totalMentions()).toBe(6);
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('3 of 6 mentions have no quote yet');
    expect(text).toContain('3 need a quote');
    // A fully quoted entity carries no badge.
    expect(text).not.toContain('0 need a quote');
  });

  it('closes the dossier', async () => {
    const { cmp } = setup([entity], [mention({})]);
    await cmp.open(entity);
    cmp.close();
    expect(cmp.selected()).toBeNull();
    expect(cmp.mentions()).toEqual([]);
  });
});
