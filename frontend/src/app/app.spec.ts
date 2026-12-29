import { Component, ChangeDetectionStrategy } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { SwUpdate } from '@angular/service-worker';
import { Router, provideRouter } from '@angular/router';
import { App } from './app';

/**
 * The shell's event API, as a page would see it: `listen` hands back the
 * channel's handler so a test can deliver a pass the way the shell does.
 */
const { listenMock, eventHandlers } = vi.hoisted(() => {
  type Handler = (event: { payload: unknown }) => void;
  const eventHandlers: Array<{ event: string; handler: Handler }> = [];
  const listenMock = vi.fn(async (event: string, handler: Handler) => {
    eventHandlers.push({ event, handler });
    return () => undefined;
  });
  return { listenMock, eventHandlers };
});

vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }));

/** Stands in for the entity index: this test is about ARRIVING, not rendering. */
@Component({ selector: 'app-entities-stub', standalone: true, changeDetection: ChangeDetectionStrategy.Eager,
 template: '<p class="entities-stub">Entity index</p>' })
class EntitiesStub {}

/** Stands in for About: the health action only has to LAND there. */
@Component({ selector: 'app-about-stub', standalone: true, changeDetection: ChangeDetectionStrategy.Eager,
 template: '<p class="about-stub">About</p>' })
class AboutStub {}

describe('App', () => {
  beforeEach(async () => {
    // The bell's system notices are written through to storage now, and the
    // scheduler restores them at construction — a notice from one test would
    // otherwise ring the next test's badge (and chip).
    localStorage.removeItem('thedorey.bell.systemNotices');
    localStorage.removeItem('thedorey.deployCutNotified');
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        // The shell template renders routerLink directives, and the kiosk bar's
        // chips navigate (an update chip goes to /about, a system notice to
        // /entities or to About's drawer). Stubs keep those navigations from
        // rejecting into an unhandled NG04002 after the spec that made them.
        provideRouter([
          { path: 'entities', component: EntitiesStub },
          { path: 'about', component: AboutStub },
        ]),
        // PwaService injects SwUpdate at construction; the service worker is
        // not enabled under test, so a disabled stub keeps the DI graph happy.
        { provide: SwUpdate, useValue: { isEnabled: false, versionUpdates: of(), versionReady: of() } },
      ],
    }).compileComponents();
  });

  it('resets the shared scroller on page changes but keeps it for filters', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const router = TestBed.inject(Router);
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    await router.navigateByUrl('/entities');
    main.scrollTop = 650;
    await router.navigateByUrl('/entities?q=music');
    expect(main.scrollTop).toBe(650);
    await router.navigateByUrl('/about');
    expect(main.scrollTop).toBe(0);
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  /**
   * No shell answers this page's commands, so every page's load returns early
   * and draws itself empty — the blank screen a reader reported as a broken
   * app. The shell owes them the reason, on every page but the dashboard,
   * which explains it inside its own chart grid.
   */
  it('says why a page has no data when no shell answers it', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.no-shell'), 'the dashboard explains itself').toBeNull();

    await TestBed.inject(Router).navigateByUrl('/entities');
    fixture.detectChanges();
    await fixture.whenStable();

    const note = el.querySelector('.no-shell');
    expect(note?.textContent).toContain('8780');
    expect(note?.textContent).toContain('desktop app');
  }, 20_000);

  it('should render title', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain('TheDorey.com');
  });

  /**
   * A partial capture is repaired with nobody watching, and its row said
   * `completed` beforehand — so the header is the only place a user can learn
   * that it happened at all. Clicking it must land on the library, where the
   * list names the capture and the reason.
   */
  it('announces a partial capture the recovery pass repaired', async () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    app.partialRepair.set({ count: 1, label: 'Bull' });
    fixture.detectChanges();

    const chip = fixture.nativeElement.querySelector('.gh-repair') as HTMLButtonElement;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain('Repaired 1 partial');
    expect(chip.textContent).toContain('Bull');

    chip.click();
    expect(navigate).toHaveBeenCalledWith(['/iptv/recordings']);
    // Dismissed by the press: the library is where it now lives.
    expect(app.partialRepair()).toBeNull();
  });

  /**
   * The starved-index notice names a queue nothing is draining, and the bell row
   * carries a way there: reading "6,071 sources waiting" without being able to
   * open the page that shows the queue is a notice that gets ignored.
   */
  it('takes a system notice to the page that answers it', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    // Seeded through the public signal the scheduler's feed already exposes: a
    // recording none of this, just the notice the shell emits once a day.
    app.recordingScheduler.notifications.set([
      {
        tsMs: Date.now(),
        status: 'system',
        scheduleId: 'system',
        showTitle: 'Entity index stalled',
        channelName: '',
        detail: '6,071 sources waiting and nothing analysed for 3 h — the model has had no turn for the index',
      },
    ]);
    app.showRecBell.set(true);
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.gh-rec-row') as HTMLElement;
    expect(row.textContent).toContain('Entity index stalled');
    expect(row.textContent).toContain('no turn for the index');

    // The row carries two actions (the queue, and the drawer it is fed from),
    // so the press names which one it means.
    const action = row.querySelector(
      '.gh-popover__action[aria-label="Open the entity index"]',
    ) as HTMLButtonElement;
    expect(action).toBeTruthy();
    action.click();

    expect(navigate).toHaveBeenCalledWith(['/entities']);
    // Closed behind it: the notice has somewhere to be read now.
    expect(app.showRecBell()).toBe(false);
  });

  /**
   * A deploy's cut notice is about ONE row: the airing the update interrupted,
   * which the app resumed at startup. So the bell carries a single action — the
   * library, at that show — instead of the entity-index pair a system notice
   * otherwise gets (which cannot explain a deploy cutting a recording).
   */
  it('sends a deploy notice to the recording it interrupted', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    app.recordingScheduler.noteSystemNotice(
      'Update 0.2.432 cut 1 recording',
      'Duck Dynasty (Duck Dynasty) — the airing continues at startup',
      { target: 'library', show: 'Duck Dynasty' },
    );
    app.showRecBell.set(true);
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.gh-rec-row') as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('Update 0.2.432 cut 1 recording');
    expect(row.querySelector('[aria-label="Open the entity index"]')).toBeNull();
    expect(row.querySelector('[aria-label="Open media health"]')).toBeNull();

    const open = row.querySelector('[aria-label="Open the recordings library"]') as HTMLButtonElement;
    expect(open).toBeTruthy();
    open.click();

    // Both halves matter: the page, and WHICH show in it.
    expect(navigate).toHaveBeenCalledWith(
      ['/iptv/recordings'],
      { queryParams: { show: 'Duck Dynasty' } },
    );
  });

  /**
   * The feed is persisted, so it needed a way out: a deploy from last week
   * otherwise sits at the top of the bell forever, and the next notice reads as
   * part of the same event. The dismissal has to reach the record too.
   */
  it('clears its feed from the dropdown, and the record with it', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;

    app.recordingScheduler.noteSystemNotice(
      'Update 0.2.432 cut 1 recording',
      'Duck Dynasty (Duck Dynasty) — the airing continues at startup',
      { target: 'library', show: 'Duck Dynasty' },
    );
    app.showRecBell.set(true);
    fixture.detectChanges();

    const clear = fixture.nativeElement.querySelector('.gh-popover__title-action') as HTMLButtonElement;
    expect(clear?.textContent).toContain('Clear');
    clear.click();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(app.recordingScheduler.notifications()).toEqual([]);
    expect(el.querySelector('.gh-popover__empty')?.textContent).toContain('No recording activity yet');
    expect(JSON.parse(localStorage.getItem('thedorey.bell.systemNotices') ?? '{}'))
      .toEqual(expect.objectContaining({ items: [] }));
  });

  /**
   * The bell badge only says a number; a notice has to say WHICH. The chip is
   * derived from the unread count, so reading the feed dismisses it — a notice
   * that survives having been seen is a notification the user learns to ignore.
   */
  /**
   * The chip's OTHER destination. A stalled index is judged in About's Media
   * health drawer — the bell row has always offered that, and the chip left it
   * two presses away for no reason. Acting on the notice reads it, either way.
   */
  it('opens media health from a stalled-index chip', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    app.recordingScheduler.noteSystemNotice(
      'Entity index stalled', '6,100 sources waiting', { key: 'entities-stall' },
    );
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const health = el.querySelector('.gh-notice__action') as HTMLButtonElement;
    expect(health?.getAttribute('aria-label')).toBe('Open media health');
    health.click();
    fixture.detectChanges();

    expect(navigate).toHaveBeenCalledWith(
      ['/about'],
      { queryParams: { tab: 'tuners', drawer: 'media-health' } },
    );
    expect(app.recordingScheduler.unreadNotificationCount()).toBe(0);
    expect((fixture.nativeElement as HTMLElement).querySelector('.gh-notice')).toBeNull();
  });

  /**
   * One feed, two kinds of row, and a night of scheduled recordings buries the
   * notice that has to be acted on. The filter is how that notice is found
   * without losing the events.
   */
  it('narrows the bell to notices or to recording events', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;

    app.recordingScheduler.noteSystemNotice('Entity index stalled', '6,100 sources waiting', { key: 'entities-stall' });
    app.recordingScheduler.notifications.update((rows) => [
      { tsMs: Date.now() + 1, status: 'completed', scheduleId: 'st:1:2',
        showTitle: 'Bull', channelName: 'ION', detail: 'recorded' },
      ...rows,
    ]);
    app.showRecBell.set(true);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.gh-rec-row').length).toBe(2);

    (el.querySelector('[aria-label="Show only"] .gh-popover__seg-btn:nth-child(2)') as HTMLButtonElement).click();
    fixture.detectChanges();
    let rows = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.gh-rec-row'));
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain('Entity index stalled');

    (el.querySelector('[aria-label="Show only"] .gh-popover__seg-btn:nth-child(3)') as HTMLButtonElement).click();
    fixture.detectChanges();
    rows = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.gh-rec-row'));
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain('Bull');

    (el.querySelector('[aria-label="Show only"] .gh-popover__seg-btn:nth-child(1)') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelectorAll('.gh-rec-row').length).toBe(2);
  });

  /**
   * "Clear" is the whole feed; a row can go on its own. The feed is written
   * through, so a week of notices used to force a choice between living with
   * them and losing one still worth keeping.
   */
  it('drops a single bell row without clearing the rest', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;

    app.recordingScheduler.noteSystemNotice('Update 0.2.430 cut 1 recording', 'Duck Dynasty — ends 18:00');
    app.recordingScheduler.noteSystemNotice('Update 0.2.434 cut 1 recording', 'Duck Dynasty — ends 10:00');
    app.showRecBell.set(true);
    fixture.detectChanges();

    const rows = (fixture.nativeElement as HTMLElement).querySelectorAll('.gh-rec-row');
    expect(rows.length).toBe(2);
    const dismiss = rows[0].querySelector('[aria-label="Dismiss this entry"]') as HTMLButtonElement;
    expect(dismiss).toBeTruthy();
    dismiss.click();
    fixture.detectChanges();

    const left = (fixture.nativeElement as HTMLElement).querySelectorAll('.gh-rec-row');
    expect(left.length).toBe(1);
    // Newest first, so the row that went is the 0.2.434 one.
    expect(left[0].textContent).toContain('0.2.430');
    // And the record agrees: a restart must not hand the row back.
    expect(JSON.parse(localStorage.getItem('thedorey.bell.systemNotices') ?? '{}').items.length).toBe(1);
  });

  it('announces an unread system notice in the header, and dismisses it', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;

    app.recordingScheduler.noteSystemNotice(
      'Update 0.2.432 cut 1 recording',
      'Duck Dynasty (Duck Dynasty) — the airing continues at startup',
      { target: 'library', show: 'Duck Dynasty' },
    );
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const chip = el.querySelector('.gh-notice') as HTMLButtonElement;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain('Update 0.2.432 cut 1 recording');
    expect(chip.getAttribute('aria-label')).toContain('open the recordings library');
    // One destination only: the library, not the media-health drawer.
    expect(el.querySelector('.gh-notice__action')).toBeNull();

    (el.querySelector('.gh-notice__dismiss') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect((fixture.nativeElement as HTMLElement).querySelector('.gh-notice')).toBeNull();
    expect(app.recordingScheduler.unreadNotificationCount()).toBe(0);
  });

  /**
   * The real thing: a mounted route, a real Router, no spy. The stubbed version
   * above proves the handler calls `navigate`; this proves the app actually
   * lands on the entity index when the notice is opened.
   */
  describe('system notice navigation', () => {
    beforeEach(async () => {
      await TestBed.resetTestingModule();
      await TestBed.configureTestingModule({
        imports: [App, EntitiesStub, AboutStub],
        providers: [
          provideRouter([
            { path: 'entities', component: EntitiesStub },
            { path: 'about', component: AboutStub },
          ]),
          { provide: SwUpdate, useValue: { isEnabled: false, versionUpdates: of(), versionReady: of() } },
        ],
      }).compileComponents();
    });

    it('lands on /entities when the starved notice is opened', async () => {
      const fixture = TestBed.createComponent(App);
      const app = fixture.componentInstance;
      fixture.detectChanges();

      app.recordingScheduler.notifications.set([
        {
          tsMs: Date.now(),
          status: 'system',
          scheduleId: 'system',
          showTitle: 'Entity index stalled',
          channelName: '',
          detail: '6,071 sources waiting and nothing analysed for 3 h',
        },
      ]);
      app.showRecBell.set(true);
      fixture.detectChanges();

      const action = fixture.nativeElement.querySelector(
        '.gh-rec-row .gh-popover__action[aria-label="Open the entity index"]',
      ) as HTMLButtonElement;
      expect(action).toBeTruthy();
      action.click();

      await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/entities'));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.entities-stub')).toBeTruthy();
    });

    /**
     * The other half of the same notice: the queue is shown on one page, but
     * what STARVES it (the tuners, the store, the model's host) is in About's
     * Media health drawer — so the bell links to the drawer by name rather than
     * making somebody find it.
     */
    it('lands on About with the media health drawer named', async () => {
      const fixture = TestBed.createComponent(App);
      const app = fixture.componentInstance;
      fixture.detectChanges();

      app.recordingScheduler.notifications.set([
        {
          tsMs: Date.now(),
          status: 'system',
          scheduleId: 'system',
          showTitle: 'Entity index stalled',
          channelName: '',
          detail: '6,071 sources waiting and nothing analysed for 3 h',
        },
      ]);
      app.showRecBell.set(true);
      fixture.detectChanges();

      const actions = Array.from(
        fixture.nativeElement.querySelectorAll('.gh-rec-row .gh-popover__action'),
      ) as HTMLButtonElement[];
      // health, the index, and the per-row dismiss.
      expect(actions.length).toBe(3);
      expect(actions.some((b) => b.getAttribute('aria-label') === 'Dismiss this entry')).toBe(true);
      const health = actions.find(
        (button) => button.getAttribute('aria-label') === 'Open media health',
      );
      expect(health).toBeTruthy();
      health!.click();

      await vi.waitFor(() =>
        expect(TestBed.inject(Router).url).toBe('/about?tab=tuners&drawer=media-health'),
      );
      fixture.detectChanges();
      // About's constructor is what OPENS the drawer from that query string.
      expect(fixture.nativeElement.querySelector('.about-stub')).toBeTruthy();
      expect(app.showRecBell()).toBe(false);
    });
  });

  /** The `recovery://capture` listener itself, not just the chip it drives. */
  describe('recovery pass events', () => {
    afterEach(() => {
      vi.useRealTimers();
      listenMock.mockReset();
      listenMock.mockImplementation(async (event: string, handler: any) => {
        eventHandlers.push({ event, handler });
        return () => undefined;
      });
      eventHandlers.length = 0;
    });

    /** Deliver a pass to the newest `recovery://capture` handler. */
    const deliver = (payload: unknown): void => {
      const channels = eventHandlers.filter((h) => h.event === 'recovery://capture');
      expect(channels.length).toBeGreaterThan(0);
      channels[channels.length - 1].handler({ payload });
    };

    it('raises the chip only for a pass that repaired a partial capture', async () => {
      const fixture = TestBed.createComponent(App);
      const app = fixture.componentInstance;
      await (app as any).listenPartialRepairs();

      // A pass that only handled ordinary failures raises the SAME event: the
      // count, not the event, is the signal, or every dead feed would announce
      // a repair that never happened.
      deliver({ captures: 3, partialsMarked: 0, partialCaptures: [] });
      expect(app.partialRepair()).toBeNull();

      // …and the names come from the partials alone. A pass that repaired one
      // partial and also handled two ordinary failures must not read
      // "repaired: CBS 5 News".
      deliver({
        captures: 3,
        partialsMarked: 1,
        partialCaptures: [{ title: 'Bull' }, { title: 'Bull' }],
        handled: [{ title: 'CBS 5 News' }, { title: 'NCIS' }],
      });
      expect(app.partialRepair()).toEqual({ count: 1, label: 'Bull' });
    });

    it('names at most two shows and clears itself after ten minutes', async () => {
      vi.useFakeTimers();
      const fixture = TestBed.createComponent(App);
      const app = fixture.componentInstance;
      await (app as any).listenPartialRepairs();

      deliver({
        partialsMarked: 3,
        partialCaptures: [{ title: 'Bull' }, { title: 'NCIS' }, { title: 'The Rock' }],
      });
      expect(app.partialRepair()).toEqual({ count: 3, label: 'Bull, NCIS' });

      vi.advanceTimersByTime(App.PARTIAL_REPAIR_CHIP_MS + 1);
      expect(app.partialRepair()).toBeNull();
    });

    it('stays quiet on a shell with no event API', async () => {
      listenMock.mockReset();
      listenMock.mockImplementation(async () => {
        throw new Error('no event API in this shell');
      });
      const fixture = TestBed.createComponent(App);
      const app = fixture.componentInstance;

      // A browser build has no `@tauri-apps/api` bridge at all. The chip is a
      // nicety: it must cost nothing and never break the page that hosts it.
      await expect((app as any).listenPartialRepairs()).resolves.toBeUndefined();
      expect(app.partialRepair()).toBeNull();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('.gh-repair')).toBeNull();
    });
  });
});
