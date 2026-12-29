import { TestBed, ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Subject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SwUpdate } from '@angular/service-worker';
import { NavigationEnd, Router, RouterLinkActive, provideRouter } from '@angular/router';
import { App } from './app';

/**
 * TV remote behaviour.
 *
 * A TV remote is 4-way + OK (plus Back and the transport keys). No TV browser
 * exposes a microphone to a web page — webOS processes the remote's mic
 * itself and types the transcript into the focused field, Tizen's VoiceControl
 * API is for packaged apps — so the mic button opens a text box that the TV's
 * dictation fills and OK runs through the normal command router.
 */
describe('App — TV remote', () => {
  let fixture: ComponentFixture<App>;
  let app: App;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([]),
        // PwaService injects SwUpdate at construction; the worker is not
        // enabled under test, so a disabled stub keeps DI happy.
        { provide: SwUpdate, useValue: { isEnabled: false, versionUpdates: of(), versionReady: of() } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(App);
    app = fixture.componentInstance;
    // jsdom has no layout: every element would look invisible to the focus
    // helpers and scrollIntoView is missing entirely.
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(
      [{ width: 10, height: 10 } as DOMRect] as unknown as DOMRectList,
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 10, height: 10, left: 0, top: 0, right: 10, bottom: 10, x: 0, y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    Element.prototype.scrollIntoView = vi.fn();
    // Render the shell once: the kiosk bar and <main> only exist after the
    // first change detection pass in a signal-only template.
    fixture.detectChanges();
  });

  afterEach(() => {
    // A pending content-focus retry would fire into the next test's DOM.
    const pending = (app as unknown as { contentFocusRetry: ReturnType<typeof setTimeout> | null })
      .contentFocusRetry;
    if (pending) {
      clearTimeout(pending);
      (app as unknown as { contentFocusRetry: null }).contentFocusRetry = null;
    }
    vi.restoreAllMocks();
  });

  it('keeps every section tab in the D-pad\'s reach (no roving tabindex)', () => {
    const tabs = Array.from(
      fixture.nativeElement.querySelectorAll('.gh-tab:not(.phone-home):not(.phone-more)'),
    ) as HTMLElement[];
    // IP/OTA TV, Radio, Podcasts, RSS, YouTube, Gaming, About — one pill per
    // SECTION. Recordings/Coming up and Music are rows of their section, not
    // pills.
    expect(tabs.length).toBe(7);
    expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'IP/OTA TV',
      'Radio',
      'Podcasts',
      'RSS feeds',
      'YouTube',
      'Gaming',
      'About',
    ]);

    // The old bar made only the "selected" pill tabbable, so a fresh page left
    // the whole nav row invisible to the directional search — Up from the
    // content could never open the menu. Plain focusable links fix that.
    for (const tab of tabs) {
      expect(tab.hasAttribute('tabindex'), tab.getAttribute('aria-label') ?? '').toBe(false);
    }
    const focusables = (app as unknown as { getFocusableElements: () => HTMLElement[] })
      .getFocusableElements();
    for (const tab of tabs) {
      expect(focusables, tab.getAttribute('aria-label') ?? '').toContain(tab);
    }
  });

  it('puts my recordings on the bar itself, next to the guide', () => {
    // The library ("Now Playing") is a daily destination: a tab of its own,
    // one click and one D-pad stop away, not a guess inside the More menu.
    (app as unknown as { routeUrl: { set: (v: string) => void } }).routeUrl.set('/iptv');
    fixture.detectChanges();
    const tab = fixture.nativeElement.querySelector('.gh-subnav a[href="/iptv/recordings"]') as HTMLElement | null;
    expect(tab).toBeTruthy();
    expect(tab!.textContent).toContain('Recordings');

    // The TV section tab stays active across its pages, and the guide link in
    // the sub-row is exact-match so a recordings page never lights up both.
    expect(
      (fixture.nativeElement.querySelector('.gh-tab[href="/iptv"]') as HTMLElement).classList.contains('active'),
    ).toBe(true);
    const subActives = fixture.debugElement
      .queryAll(By.directive(RouterLinkActive))
      .filter((debug) => (debug.nativeElement as HTMLElement).closest('.gh-subnav'))
      .map((debug) => ({
        href: (debug.nativeElement as HTMLElement).getAttribute('href'),
        options: debug.injector.get(RouterLinkActive).routerLinkActiveOptions,
      }));
    expect(subActives.find((a) => a.href === '/iptv')?.options).toEqual({ exact: true });
    expect(subActives.find((a) => a.href === '/iptv/recordings')?.options).toEqual({ exact: false });
  });

  it('puts the upcoming guide on the bar, beside the guide it extends', () => {
    // The EPG tab is the now/next window; "Coming up" is the 30-day question a
    // DVR actually asks, so it is a section of its own.
    (app as unknown as { routeUrl: { set: (v: string) => void } }).routeUrl.set('/upcoming');
    fixture.detectChanges();
    const tab = fixture.nativeElement.querySelector('.gh-subnav a[href="/upcoming"]') as HTMLElement | null;
    expect(tab).toBeTruthy();
    expect(tab!.textContent).toContain('Coming up');
  });

  it('puts the music library on the bar as its own section', () => {
    // Songs off the radio are a library of their own, not a filter on the TV
    // recordings — so the tab is its own D-pad stop.
    (app as unknown as { routeUrl: { set: (v: string) => void } }).routeUrl.set('/radio');
    fixture.detectChanges();
    const tab = fixture.nativeElement.querySelector('.gh-subnav a[href="/music"]') as HTMLElement | null;
    expect(tab).toBeTruthy();
    expect(tab!.textContent).toContain('Music');
    // The radio page's own row carries Radio AND Music: one section, two pages.
    const links = Array.from(fixture.nativeElement.querySelectorAll('.gh-subnav a')) as HTMLElement[];
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/radio', '/music']);
  });

  it('opens the More menu from the bar and walks it with the D-pad', async () => {
    const toggle = fixture.nativeElement.querySelector('[data-header-menu-toggle="true"]') as HTMLElement;
    expect(toggle).toBeTruthy();

    vi.useFakeTimers();
    try {
      app.toggleHeaderMenu();
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(10);

      const items = Array.from(fixture.nativeElement.querySelectorAll('.gh-menu .gh-menu__item')) as HTMLElement[];
      // Phone sections first, then the library, subscriptions and shell toggles.
      expect(items.length).toBeGreaterThanOrEqual(2);
      expect(items.some((item) => item.textContent?.includes('Subscribed podcasts'))).toBe(true);
      // OK on the More button must leave the D-pad on a real menu item.
      expect(document.activeElement).toBe(items[0]);

      // It is the same page's focusables, so Up/Down/OK work with no extra code.
      const focusables = (app as unknown as { getFocusableElements: () => HTMLElement[] })
        .getFocusableElements();
      for (const item of items) {
        expect(focusables).toContain(item);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns swipe gestures on from the More menu, and keeps the reason when it cannot', async () => {
    app.toggleHeaderMenu();
    fixture.detectChanges();
    const item = fixture.nativeElement.querySelector('[data-menu="gestures"]') as HTMLElement;
    expect(item).toBeTruthy();
    expect(item.textContent).toContain('Swipe gestures: off');

    // jsdom has no camera API, so this press is a REFUSAL. A refusal must leave
    // the menu open with the sentence a person can act on.
    item.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(app.headerMenuOpen()).toBe(true);
    expect(app.gestureNav.enabled()).toBe(false);
    const reason = fixture.nativeElement.querySelector('.gh-menu__status') as HTMLElement | null;
    expect(reason?.textContent).toContain('camera');

    // Accepting closes it: the swipes ARE the input from then on.
    vi.spyOn(app.gestureNav, 'toggle').mockResolvedValue(true);
    await app.toggleSwipeGestures();
    expect(app.headerMenuOpen()).toBe(false);
  });

  it('closes the More menu on Back and puts the D-pad back on its button', () => {
    app.toggleHeaderMenu();
    fixture.detectChanges();
    const toggle = fixture.nativeElement.querySelector('[data-header-menu-toggle="true"]') as HTMLElement;

    const back = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    app.onGlobalRemoteKeydown(back);
    fixture.detectChanges();

    expect(app.headerMenuOpen()).toBe(false);
    expect(fixture.nativeElement.querySelector('.gh-menu')).toBeNull();
    expect(document.activeElement).toBe(toggle);
    // Back dismissed the menu; it must not also leave the page.
    expect(back.defaultPrevented).toBe(true);
  });

  it('closes the header popovers on Back instead of leaving the page', () => {
    app.showRecBell.set(true);
    const navigate = vi.spyOn(app.router, 'navigateByUrl');

    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));

    expect(app.showRecBell()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('takes Back inside the bar to the page instead of out of the app', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="content-btn">Story</button>';
    const tab = fixture.nativeElement.querySelector('.gh-tab') as HTMLElement;
    tab.focus();

    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));

    expect(document.activeElement?.id).toBe('content-btn');
  });

  it('opens the dictation box when the browser has no microphone engine', () => {
    app.voiceControlService.recognitionSupported.set(false);
    const toggle = vi.spyOn(app.voiceControlService, 'toggleListening');

    app.onVoiceButton();

    expect(toggle).not.toHaveBeenCalled();
    expect(app.voiceBoxOpen()).toBe(true);
  });

  it('still starts live listening where an engine can hear the mic', () => {
    app.voiceControlService.recognitionSupported.set(true);
    const toggle = vi.spyOn(app.voiceControlService, 'toggleListening').mockImplementation(() => undefined);

    app.onVoiceButton();

    expect(toggle).toHaveBeenCalledOnce();
    expect(app.voiceBoxOpen()).toBe(false);
  });

  it('runs dictated or typed text through the voice command router', () => {
    const run = vi.spyOn(app.voiceControlService, 'submitCommand').mockImplementation(() => undefined);

    app.openVoiceCommandBox();
    app.voiceBoxText.set('  play npr  ');
    app.submitVoiceCommand();

    // Trimmed, not raw: the TV quotes/prefixes dictation with stray spaces.
    expect(run).toHaveBeenCalledWith('play npr');
    expect(app.voiceBoxOpen()).toBe(false);
    expect(app.voiceBoxText()).toBe('');
  });

  it('ignores an empty submission', () => {
    const run = vi.spyOn(app.voiceControlService, 'submitCommand').mockImplementation(() => undefined);

    app.openVoiceCommandBox();
    app.voiceBoxText.set('   ');
    app.submitVoiceCommand();

    expect(run).not.toHaveBeenCalled();
    expect(app.voiceBoxOpen()).toBe(false);
  });

  it('maps a remote Play/Pause button onto the live player', () => {
    const toggle = vi.spyOn(app, 'toggleActiveMedia').mockReturnValue(true);

    const event = new KeyboardEvent('keydown', { key: 'MediaPlayPause', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(toggle).toHaveBeenCalledOnce();
    // Handled: the browser must not also act on the key.
    expect(event.defaultPrevented).toBe(true);
  });

  it('maps a remote Home button onto the home page and closes a streaming window', () => {
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const bridge = (app as unknown as {
      sysBridge: { closeStreamingWindow: () => Promise<boolean> };
    }).sysBridge;
    const close = vi.spyOn(bridge, 'closeStreamingWindow').mockResolvedValue(true);

    const event = new KeyboardEvent('keydown', { key: 'Home', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(close).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/');
    expect(event.defaultPrevented).toBe(true);
  });

  it('maps a remote Stop button onto the live player', () => {
    const stop = vi.spyOn(app, 'stopActiveMedia').mockReturnValue(true);

    const event = new KeyboardEvent('keydown', { key: 'MediaStop', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(stop).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves the transport key alone when nothing is playing', () => {
    vi.spyOn(app, 'toggleActiveMedia').mockReturnValue(false);

    const event = new KeyboardEvent('keydown', { key: 'MediaPlayPause', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(event.defaultPrevented).toBe(false);
  });

  // A tuner's own remote has no arrows but it does have CC, a channel list and
  // a volume rocker. The kernel remap lands those on F2/F3 and the ordinary
  // AudioVolume* names, so they are wired here rather than on any one player.
  it('maps a remote CC button onto the live player\'s captions', () => {
    const toggle = vi.spyOn(app, 'toggleActiveCaptions').mockReturnValue(true);

    const event = new KeyboardEvent('keydown', { key: 'F2', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(toggle).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it('lets a player claim the CC key so its own caption button stays truthful', () => {
    const claim = vi.fn((e: Event) => e.preventDefault());
    document.addEventListener('thedorey:captions-toggle', claim);

    // Nothing is registered as live media here, so the generic fallback would
    // answer false: a true proves the CLAIM did the work.
    expect(app.toggleActiveCaptions()).toBe(true);
    expect(claim).toHaveBeenCalledOnce();

    document.removeEventListener('thedorey:captions-toggle', claim);
  });

  it('maps the remote volume rocker onto our playback, not a desktop mixer', () => {
    const adjust = vi.spyOn(app, 'adjustActiveVolume').mockReturnValue(true);

    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'AudioVolumeUp', cancelable: true }));
    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'AudioVolumeDown', cancelable: true }));

    expect(adjust).toHaveBeenNthCalledWith(1, 0.1);
    expect(adjust).toHaveBeenNthCalledWith(2, -0.1);
  });

  it('turns the volume rocker into app volume on the live player, not a desktop mixer', () => {
    const video = document.createElement('video');
    document.body.appendChild(video);
    // The capture-phase window listener registers it as the live media.
    video.dispatchEvent(new Event('play'));
    video.volume = 0.5;

    expect(app.adjustActiveVolume(0.1)).toBe(true);
    expect(video.volume).toBeCloseTo(0.6, 5);
    expect(app.toggleActiveMute()).toBe(true);
    expect(video.muted).toBe(true);
    // Un-muting on a volume press is deliberate: a rocker that changes a
    // silent player teaches nothing.
    app.adjustActiveVolume(-0.2);
    expect(video.muted).toBe(false);
    expect(video.volume).toBeCloseTo(0.4, 5);

    video.remove();
  });

  it('flips the caption track itself when no player claims the CC key', () => {
    const video = document.createElement('video');
    document.body.appendChild(video);
    video.dispatchEvent(new Event('play'));
    const track = { mode: 'hidden' } as unknown as TextTrack;
    Object.defineProperty(video, 'textTracks', { value: [track], configurable: true });

    expect(app.toggleActiveCaptions()).toBe(true);
    expect(track.mode).toBe('showing');
    expect(app.toggleActiveCaptions()).toBe(true);
    expect(track.mode).toBe('hidden');

    video.remove();
  });

  it('maps the remote list button onto the guide, but never over a live player', () => {
    const navigate = vi.spyOn(app.router, 'navigate').mockResolvedValue(true);

    const event = new KeyboardEvent('keydown', { key: 'F3', cancelable: true });
    app.onGlobalRemoteKeydown(event);

    expect(navigate).toHaveBeenCalledWith(['/iptv']);
    expect(event.defaultPrevented).toBe(true);

    // Already on the guide (the player is a modal drawn over it): pressing it
    // must not navigate the page out from under the session.
    Object.defineProperty(app.router, 'url', { value: '/iptv', configurable: true });
    const again = new KeyboardEvent('keydown', { key: 'F3', cancelable: true });
    app.onGlobalRemoteKeydown(again);

    expect(navigate).toHaveBeenCalledOnce();
    expect(again.defaultPrevented).toBe(false);
  });

  it('closes the command box on Back instead of leaving the page', () => {
    app.openVoiceCommandBox();
    const navigate = vi.spyOn(app.router, 'navigateByUrl');

    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));

    expect(app.voiceBoxOpen()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('lands focus on the page content after navigating, not on the kiosk bar', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="content-btn">Story</button>';
    const kioskHome = fixture.nativeElement.querySelector('[data-tv-kiosk-default="true"]') as HTMLElement;
    expect(kioskHome).toBeTruthy();

    (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();

    expect(document.activeElement?.id).toBe('content-btn');
  });

  it('focuses page content without scrolling the page on arrival', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="below-fold">Open in the library</button>';
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');

    (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();

    expect(document.activeElement?.id).toBe('below-fold');
    expect(scroll).not.toHaveBeenCalled();
  });

  it('keeps Right inside the kiosk bar instead of jumping to a link above it', () => {
    const bar = fixture.nativeElement.querySelector('.tv-kiosk-bar') as HTMLElement;
    const [home, menu] = Array.from(bar.querySelectorAll('button')) as HTMLElement[];
    const rect = (left: number, top: number): DOMRect => ({
      left, top, width: 60, height: 30, right: left + 60, bottom: top + 30, x: left, y: top,
      toJSON: () => ({}),
    }) as DOMRect;
    vi.spyOn(home, 'getBoundingClientRect').mockReturnValue(rect(12, 660));
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(rect(90, 660));
    // Slightly to the right, 600px above — the old heuristic picked this.
    const skip = document.createElement('a');
    skip.href = '#main-content';
    skip.textContent = 'Skip to main content';
    document.body.appendChild(skip);
    vi.spyOn(skip, 'getBoundingClientRect').mockReturnValue(rect(30, 0));

    home.focus();
    app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));

    expect(document.activeElement).toBe(menu);
    skip.remove();
  });

  it('prefers an action over a search field when landing on a page', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    // The recordings page really does lead with a transcript search box.
    main.innerHTML = '<input id="search" type="search"><button id="refresh">Refresh</button>';

    (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();

    expect(document.activeElement?.id).toBe('refresh');
  });

  it('waits for a page\'s first tile instead of parking the D-pad in its search box', async () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    // The recordings page leads with a transcript search box and paints its
    // episode tiles ~2 s later, once the IPC answers.
    main.innerHTML = '<input id="search" type="search">';
    const pending = (app as unknown as { contentFocusRetry: ReturnType<typeof setTimeout> | null })
      .contentFocusRetry;
    if (pending) {
      clearTimeout(pending);
      (app as unknown as { contentFocusRetry: null }).contentFocusRetry = null;
    }
    (app as unknown as { contentFocusRetries: number }).contentFocusRetries = 0;
    vi.useFakeTimers();
    try {
      (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();
      expect(document.activeElement?.hasAttribute('data-tv-kiosk-default')).toBe(true);

      main.innerHTML = '<input id="search" type="search"><button id="episode-tile">Show</button>';
      await vi.advanceTimersByTimeAsync(450);

      expect(document.activeElement?.id).toBe('episode-tile');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the D-pad leave a single-line search field that has nowhere left to go', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<input id="search" type="search"><button id="below">Below</button>';
    const input = main.querySelector('#search') as HTMLInputElement;
    const below = main.querySelector('#below') as HTMLElement;
    const rect = (top: number): DOMRect => ({
      left: 10, top, width: 200, height: 30, right: 210, bottom: top + 30, x: 10, y: top,
      toJSON: () => ({}),
    }) as DOMRect;
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(rect(10));
    vi.spyOn(below, 'getBoundingClientRect').mockReturnValue(rect(60));

    // Down never moves a caret in a single-line field, so it navigates.
    input.focus();
    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true });
    input.dispatchEvent(down);

    expect(document.activeElement).toBe(below);
    expect(down.defaultPrevented).toBe(true);
  });

  it('keeps the D-pad in the dictation box, the one field the TV mic types into', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="other">Other</button><input id="tv-voice-input" type="search">';
    const input = main.querySelector('#tv-voice-input') as HTMLInputElement;
    const other = main.querySelector('#other') as HTMLElement;
    vi.spyOn(other, 'getBoundingClientRect').mockReturnValue({
      left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40, x: 10, y: 10,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      left: 10, top: 100, width: 300, height: 30, right: 310, bottom: 130, x: 10, y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    app.openVoiceCommandBox();
    input.focus();
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true, bubbles: true });
    input.dispatchEvent(up);

    expect(document.activeElement).toBe(input);
    expect(up.defaultPrevented).toBe(false);
  });

  it('keeps Left inside a search field while the caret can still move', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="left-of">Left</button><input id="search" type="search" value="npr">';
    const input = main.querySelector('#search') as HTMLInputElement;
    const leftOf = main.querySelector('#left-of') as HTMLElement;
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      left: 200, top: 10, width: 200, height: 30, right: 400, bottom: 40, x: 200, y: 10,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(leftOf, 'getBoundingClientRect').mockReturnValue({
      left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40, x: 10, y: 10,
      toJSON: () => ({}),
    } as DOMRect);

    input.focus();
    input.setSelectionRange(1, 1);
    const midText = new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true, bubbles: true });
    input.dispatchEvent(midText);
    expect(document.activeElement).toBe(input);
    expect(midText.defaultPrevented).toBe(false);

    // Caret at the start: the arrow has nothing to edit, so it navigates.
    input.focus();
    input.setSelectionRange(0, 0);
    const atEdge = new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true, bubbles: true });
    input.dispatchEvent(atEdge);
    expect(document.activeElement).toBe(leftOf);
  });

  it('re-anchors the D-pad when a tile\'s tap re-renders it away', async () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<button id="tile">NPR</button><button id="other">Other</button>';
    const tile = main.querySelector('#tile') as HTMLElement;
    // A tile that expands into a fresh render: the clicked node is replaced.
    tile.addEventListener('click', () => {
      main.innerHTML = '<button id="episode">Episode 1</button>';
    });
    tile.focus();
    vi.useFakeTimers();
    try {
      app.onGlobalRemoteKeydown(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
      await vi.advanceTimersByTimeAsync(200);

      // Never left with nothing focused (the remote would go dead).
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.id).toBe('episode');
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to the kiosk bar when the page has nothing focusable', () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '<p>No controls on this page</p>';

    (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();

    expect(document.activeElement?.hasAttribute('data-tv-kiosk-default')).toBe(true);
  });

  it('moves to the page once a lazy route paints its first control', async () => {
    const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
    main.innerHTML = '';
    // The bootstrap pass already scheduled one retry on the real clock; drop
    // it so the fake timers own every retry below.
    const pending = (app as unknown as { contentFocusRetry: ReturnType<typeof setTimeout> | null })
      .contentFocusRetry;
    if (pending) {
      clearTimeout(pending);
      (app as unknown as { contentFocusRetry: null }).contentFocusRetry = null;
    }
    (app as unknown as { contentFocusRetries: number }).contentFocusRetries = 0;
    vi.useFakeTimers();
    try {
      // Nothing to focus yet: the kiosk Home button is the resting place.
      (app as unknown as { focusFirstRemoteTarget: () => void }).focusFirstRemoteTarget();
      expect(document.activeElement?.hasAttribute('data-tv-kiosk-default')).toBe(true);

      // The recordings library calls its IPC, then renders tiles.
      main.innerHTML = '<button id="late-tile">Show</button>';
      await vi.advanceTimersByTimeAsync(450);

      expect(document.activeElement?.id).toBe('late-tile');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never auto-hides the chrome, touched or not', async () => {
    const header = fixture.nativeElement.querySelector('.global-header') as HTMLElement;
    expect(header).toBeTruthy();
    // The bootstrap pass scheduled a real-clock retry; the fake timers own
    // everything from here.
    const pending = (app as unknown as { contentFocusRetry: ReturnType<typeof setTimeout> | null })
      .contentFocusRetry;
    if (pending) {
      clearTimeout(pending);
      (app as unknown as { contentFocusRetry: null }).contentFocusRetry = null;
    }
    vi.useFakeTimers();
    try {
      // A fresh page: the app focuses its first tile, nobody has touched the
      // screen. Hiding the bar here left a TV on a page with no navigation at
      // all, which reads as a broken layout.
      document.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(60_000);
      fixture.detectChanges();
      expect(header.classList.contains('tv-chrome-hidden')).toBe(false);

      // …and a press does not start an idle clock either: the hidden bar left
      // the strip it vacated unpainted (a white band above every page on the
      // kiosk's software compositor), so the chrome simply stays.
      const main = fixture.nativeElement.querySelector('#main-content') as HTMLElement;
      main.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(30_000);
      fixture.detectChanges();
      expect(header.classList.contains('tv-chrome-hidden')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The More menu is closed by a NAVIGATION, because a menu link chose a page.
   * The router's first navigation is not that: it lands on the page the shell
   * already shows, and on a loaded box it can land AFTER a press — closing the
   * menu a reader had just opened, so the item was never in the DOM (bench
   * 2026-11-24: the drive page's More-menu spec went red twice in a full gate
   * and never alone, reading "element(s) not found").
   */
  it('keeps the menu for a navigation that lands where the page already is, and ends it for one that moves', () => {
    const events = TestBed.inject(Router).events as unknown as Subject<unknown>;
    app.toggleHeaderMenu();
    expect(app.headerMenuOpen()).toBe(true);

    // Boot: the initial navigation lands on the URL the shell is already on.
    events.next(new NavigationEnd(2, '/', '/'));
    expect(app.headerMenuOpen()).toBe(true);

    // A tab, a menu link or a spoken route changes the page, so the menu goes.
    events.next(new NavigationEnd(3, '/radio', '/radio'));
    expect(app.headerMenuOpen()).toBe(false);
  });
});
