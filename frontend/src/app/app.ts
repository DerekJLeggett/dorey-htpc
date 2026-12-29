import { DatePipe } from '@angular/common';
import { MediaDock } from './components/media-dock';
import { MediaDockService } from './services/media-dock.service';
import { PodcastPlayerService } from './services/podcast-player.service';
import { Component, inject, computed, signal, effect, HostListener, AfterViewInit, OnDestroy, ChangeDetectionStrategy } from '@angular/core';
import { Router, RouterOutlet, RouterLink, RouterLinkActive, NavigationEnd } from '@angular/router';
import { Subscription } from 'rxjs';
import { filter } from 'rxjs/operators';
import { ThemeService } from './services/theme.service';
import { PwaService } from './services/pwa.service';
import { UiStateService } from './services/ui-state.service';
import { IptvRecordingSchedulerService } from './services/iptv-recording-scheduler.service';
import { DvrRetentionService } from './services/dvr-retention.service';
import { LocalIptvRecordingsService } from './services/local-iptv-recordings.service';
import { GamepadService, GamepadButton } from './services/gamepad.service';
import { VoiceControlService } from './services/voice-control.service';
import { WebcamGestureService } from './services/webcam-gesture.service';
import { VicinityAlertsComponent } from './components/vicinity-alerts/vicinity-alerts.component';
import { KioskWeatherComponent } from './components/kiosk-weather/kiosk-weather.component';
import { InstallPromptComponent } from './components/install-prompt/install-prompt.component';
import { OfflineIndicatorComponent } from './components/offline-indicator/offline-indicator.component';
import { LocaleSelectorComponent } from './components/locale-selector/locale-selector.component';
import { ProfilePickerComponent } from './components/profile-picker/profile-picker.component';
import { CaptureRecordingEventsService } from './services/capture-recording-events.service';
import { CaptureToastsComponent } from './components/capture-toasts/capture-toasts.component';
import { VoiceOverlayComponent } from './components/voice-overlay/voice-overlay.component';
import { CaptureToastService } from './services/capture-toast.service';
import { CaptureActivityService } from './services/capture-activity.service';
import { AppUpdateService } from './services/app-update.service';
import { ExternalLinksService } from './services/external-links.service';
import {
  installAppNavigateBridge,
  installPlayMusicBridge,
  installPlayRecordingBridge,
  installPlayerControlBridge,
  installRemoteKeyBridge,
} from './services/remote-key.service';
import { NativeMediaService } from './services/native-media.service';
import { NativeBridgeService } from './services/native-bridge.service';
import type { SystemStatus } from './models/system-status.model';
import { rememberDevices, usbWarning as usbWarningText } from './models/usb-health.model';
import { clockLabel, systemAriaLabel, systemLine } from './services/system-status.util';

/**
 * A TV remote's whole vocabulary: 4-way + OK, Back, and the transport keys.
 * TVs send the arrows/OK as ordinary key events but the play/pause/stop
 * buttons as their media-key names (or legacy keyCodes), which is why the
 * mapping lives here rather than on the player.
 */
type RemoteKey =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'back'
  | 'home'
  | 'play_pause'
  | 'stop'
  // Buttons a TV/tuner remote has that the D-pad vocabulary does not: CC,
  // the channel list, and the volume/mute rocker (which on a kiosk box has no
  // desktop mixer to drive, so it acts on our own playback).
  | 'captions'
  | 'guide'
  | 'mute'
  | 'volume_up'
  | 'volume_down';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    MediaDock,
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    DatePipe,
    VicinityAlertsComponent,
    KioskWeatherComponent,
    InstallPromptComponent,
    OfflineIndicatorComponent,
    LocaleSelectorComponent,
    ProfilePickerComponent,
    CaptureToastsComponent,
    VoiceOverlayComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.Eager,
  host: {
    '[class.tv-mode]': 'tvKioskMode()',
  },
})
export class App implements AfterViewInit, OnDestroy {
  /** App-wide capture activity — drives the header recording dot. */
  private readonly dock = inject(MediaDockService);
  private readonly podcastMedia = inject(PodcastPlayerService);
  readonly captureActivity = inject(CaptureActivityService);
  /** Desktop auto-update state (idle/unsupported in plain browsers). */
  readonly appUpdates = inject(AppUpdateService);
  /** 1s ticker that refreshes the REC chip's elapsed-time labels. */
  private recTickTimer: ReturnType<typeof setInterval> | null = null;
  private recTick = signal(Date.now());
  /**
   * The header's system chip: the clock always, and the box's own numbers
   * (free disk, load, CPU temperature) when a shell answers. Null is a real
   * answer — a browser tab has no box to report, and the chip then shows the
   * time rather than an invented zero.
   */
  readonly sysStatus = signal<SystemStatus | null>(null);
  readonly clock = signal(clockLabel(new Date()));
  /**
   * The chip's full sentence, rendered in the TICK and not in the template.
   * A method that reads `new Date()` during change detection produces a value
   * that can differ between the check and the re-check — the minute rolls over
   * while the view is being verified — which Angular rejects with NG0100
   * (measured in `app.tv-navigation.spec.ts`, exactly that minute boundary).
   */
  readonly sysAria = signal('');
  private sysTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sysBridge = inject(NativeBridgeService);
  /** REC chip popover visibility (active captures + stop buttons). */
  showRecPopover = signal(false);
  private nativeMediaForPopover = inject(NativeMediaService);

  /**
   * Whether the shell must say, above the page, why that page has no data.
   *
   * `NativeMediaService.available` means "a shell answers my commands", and
   * every page's load opens with `if (!available) return;` — correct, because a
   * browser tab has no library to read, but the page then draws nothing and the
   * reader is left with an empty screen and no reason. One sentence here covers
   * all of them. The dashboard is excluded: it already explains this inside its
   * chart grid, and two copies of the same fact read as a page that failed.
   */
  protected readonly noShell = !this.nativeMediaForPopover.available;
  /** The route the shell is on (set on every NavigationEnd). */
  protected readonly routeUrl = signal('/');

  /**
   * "The tuner (or the SDR) was here and is not any more."
   *
   * The kiosk is a TV: nobody is going to open About to find out why every
   * list is empty, and a USB cable that came loose looks exactly like a broken
   * app. The shell answers from sysfs (a directory read, never `rtl_test`), and
   * the page only speaks for a device THIS machine has enumerated before — a box
   * that never had an SDR is not missing one.
   */
  readonly usbWarning = signal('');

  private async loadUsbHealth(): Promise<void> {
    const health = await this.sysBridge.usbHealth();
    if (!health) { return; }
    // The seen-set is the dashboard's too, so the merge lives in the model:
    // two copies of it would be two ideas of what "this box has had" means.
    this.usbWarning.set(usbWarningText(health, rememberDevices(localStorage, health)));
  }

  /**
   * The TV section's own row: the guide, its library and what is coming up.
   *
   * Recordings and Coming up were header pills of their own, which put four
   * destinations about one screen on a bar measured at eight labels. They are
   * one section's pages, so they are that section's row — a plain method rather
   * than a computed so the template asks the same question the URL answers.
   */
  protected tvSection(): boolean {
    const url = this.routeUrl();
    return url.startsWith('/iptv') || url.startsWith('/upcoming') || url.startsWith('/dvr');
  }

  /** The audio section's row: internet radio, and the songs cut out of it. */
  protected audioSection(): boolean {
    const url = this.routeUrl();
    return url.startsWith('/radio') || url.startsWith('/music');
  }

  /**
   * The header's More menu (recordings library, podcast/RSS subscriptions and
   * the shell toggles). One menu instead of three hover submenus: a TV remote
   * has no hover and no Tab, so the bar holds only plain tabs and this menu is
   * opened with OK, walked with Up/Down and dismissed with Back. Fixed-
   * positioned, so it is never clipped by the bar and never shifts a page.
   */
  protected readonly phoneSections = [
    { path: '/music', title: 'Music' }, { path: '/youtube', title: 'YouTube' },
    { path: '/gaming', title: 'Gaming' }, { path: '/feeds', title: 'RSS feeds' },
    { path: '/about', title: 'About' },
  ];
  protected readonly moreSection = computed(() =>
    this.routeUrl().startsWith('/library') || this.phoneSections.some(item => item.path !== '/music' && this.routeUrl().startsWith(item.path)));

  readonly headerMenuOpen = signal(false);

  toggleHeaderMenu(event?: Event): void {
    if (event) { event.stopPropagation(); }
    if (this.headerMenuOpen()) {
      this.closeHeaderMenu();
      return;
    }
    this.showRecBell.set(false);
    this.showRecPopover.set(false);
    this.headerMenuOpen.set(true);
    this.wakeChrome();
    // The panel only exists after this render pass.
    setTimeout(() => {
      this.getFocusableElements().find(el => el.matches('.gh-menu .gh-menu__item'))?.focus({ preventScroll: true });
    }, 0);
  }

  /**
   * Close the More menu. `restoreFocus` puts the D-pad back on its toggle —
   * used when nothing navigated (a toggle inside the menu), so the remote is
   * never left pointing at a node that no longer exists.
   */
  closeHeaderMenu(restoreFocus = false): void {
    if (!this.headerMenuOpen()) { return; }
    this.headerMenuOpen.set(false);
    if (restoreFocus) {
      const focusables = this.getFocusableElements();
      const trigger = focusables.find(el => el.matches('[data-header-menu-toggle="true"]'))
        ?? focusables.find(el => el.matches('.phone-more'));
      trigger?.focus({ preventScroll: true });
    }
  }

  /**
   * The More menu's swipe-gesture switch. Turning it on CLOSES the menu (the
   * swipes are the input from now on); a REFUSAL keeps it open, because the
   * reason — no camera API, an insecure page, a refused permission — is the
   * whole answer and the menu is where it is written. Closing over a switch
   * that silently did nothing is the one outcome this must not have.
   */
  async toggleSwipeGestures(): Promise<void> {
    const on = await this.gestureNav.toggle();
    if (on) {
      this.closeHeaderMenu(true);
    }
  }

  title = 'TheDorey.com';
  themeService = inject(ThemeService);
  router = inject(Router);
  uiState = inject(UiStateService);
  voiceControlService = inject(VoiceControlService); // Voice control service - public for template access
  /**
   * Swipe gestures: a webcam swipe is a D-pad press. OFF until somebody asks
   * for it — a camera nobody wanted is a privacy problem, not a feature — and
   * the switch sits in the More menu beside voice control, because it is the
   * other way to press keys on a box whose remote keeps being refused.
   */
  gestureNav = inject(WebcamGestureService);

  /**
   * The voice planner's `control_playback` tool, applied to whatever media
   * element is actually live. The players each own their own transport, so a
   * single document-level handler keeps the tool honest across radio,
   * podcasts, IPTV and the recordings library without teaching every
   * component about voice commands.
   */
  private readonly voicePlaybackHandler = (event: Event) => {
    const action = String((event as CustomEvent<{ action?: string }>).detail?.action ?? '');
    const elements = Array.from(
      document.querySelectorAll<HTMLMediaElement>('audio, video'),
    ).filter((el) => el.currentSrc || el.src);
    for (const el of elements) {
      switch (action) {
        case 'pause':
          el.pause();
          break;
        case 'resume':
          void el.play().catch(() => undefined);
          break;
        case 'stop':
          el.pause();
          try {
            el.currentTime = 0;
          } catch {
            // Live HLS has no seekable start; pause is the stop.
          }
          break;
        case 'volume_up':
          el.volume = Math.min(1, el.volume + 0.1);
          el.muted = false;
          break;
        case 'volume_down':
          el.volume = Math.max(0, el.volume - 0.1);
          break;
        case 'mute':
          el.muted = true;
          break;
        case 'unmute':
          el.muted = false;
          break;
      }
    }
  };
  /** Unlisten handles for the MCP-driven screen bridges (see the constructor). */
  private appNavigateUnlisten: (() => void) | null = null;
  private playerControlUnlisten: (() => void) | null = null;
  private playMusicUnlisten: (() => void) | null = null;
  private gamepadService = inject(GamepadService);    private pwaService = inject(PwaService); // Initialize PWA service
    readonly recordingScheduler = inject(IptvRecordingSchedulerService);
    private readonly dvrRetention = inject(DvrRetentionService);
    private localIptvRecordings = inject(LocalIptvRecordingsService);
    /** Bell dropdown visibility. */
    showRecBell = signal(false);
    /** App-icon badge support (Chrome/Edge desktop + Android). */
    readonly badgeSupported =
      typeof navigator !== 'undefined' && 'setAppBadge' in navigator;

    toggleRecPopover(event?: Event): void {
    if (event) { event.stopPropagation(); }
    this.showRecPopover.update((v) => !v);
  }

  /** Stop a native capture session from the REC popover. */
  async stopNativeCapture(sessionId: string): Promise<void> {
    await this.nativeMediaForPopover.stop(sessionId);
  }

  /** Elapsed mm:ss / h:mm:ss since an epoch ms, refreshed by the REC tick. */
  captureElapsed(startedAtMs: number): string {
    const total = Math.max(0, Math.floor((this.recTick() - startedAtMs) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
  }

  /** Header update chip → About tab (where installs are handled). */
  openUpdateTab(event?: Event): void {
    if (event) { event.stopPropagation(); }
    this.showRecPopover.set(false);
    this.showRecBell.set(false);
    void this.router.navigate(['/about']);
  }

  toggleRecBell(event?: Event): void {
      if (event) { event.stopPropagation(); }
      const next = !this.showRecBell();
      this.showRecBell.set(next);
      if (next) { this.recordingScheduler.markNotificationsRead(); }
    }

    closeRecBell(): void {
      if (this.showRecBell()) { this.showRecBell.set(false); }
    }

    /**
     * A system notice opens the page that answers it. The starved-index notice
     * names a queue nothing is draining, and the entity index is the one place
     * that shows both halves — what is left and how fast it is going. A bell you
     * can read but not act on is a bell that gets ignored.
     */
    openSystemNotice(event?: Event): void {
      if (event) { event.stopPropagation(); }
      this.closeRecBell();
      void this.router.navigate(['/entities']);
    }

    /**
     * The same notice, answered where the queue is FED: About's Media health
     * drawer sits beside the tuners, the store and the model, so a starved
     * index can be judged there instead of on a page that only shows the queue
     * it is costing. The drawer opens from the query string, which is why the
     * link carries its name.
     */
    openSystemHealth(event?: Event): void {
      if (event) { event.stopPropagation(); }
      this.closeRecBell();
      void this.router.navigate(['/about'], {
        queryParams: { tab: 'tuners', drawer: 'media-health' },
      });
    }

    /** Jump to IPTV (recording bell / menu) — central navigation point. */
    goToRecordings(event?: Event): void {
      if (event) { event.stopPropagation(); }
      this.closeRecBell();
      this.router.navigate(['/iptv']);
    }

    /**
     * Empty the bell on the user's ask.
     *
     * The notices are written through to disk, so dismissing them has to reach
     * the record too — otherwise the next start hands back everything just
     * cleared, which reads as the button not working.
     */
    clearBell(event?: Event): void {
      if (event) { event.stopPropagation(); }
      this.recordingScheduler.clearNotifications();
    }

    /**
     * A deploy that cut a recording is answered in the LIBRARY.
     *
     * The app resumes the airing at startup, so the capture it interrupted is a
     * row there — the entity index (what a system notice otherwise points at)
     * cannot explain it. The detail line already says so; this is the press that
     * goes there.
     */
    openSystemLibrary(event?: Event, show?: string, atMs?: number): void {
      if (event) { event.stopPropagation(); }
      this.closeRecBell();
      const wanted = (show ?? '').trim();
      const at = Number(atMs ?? 0);
      const queryParams: Record<string, string | number> = {};
      // The interrupted airing resumed into ONE row among a grid of shows, so
      // the notice opens that show rather than the top of the page…
      if (wanted) { queryParams['show'] = wanted; }
      // …and the deploy's stamp says which episode: the resume BEGAN at the cut.
      if (at > 0) { queryParams['at'] = at; }
      void this.router.navigate(
        ['/iptv/recordings'],
        Object.keys(queryParams).length > 0 ? { queryParams } : {},
      );
    }

    /**
     * The newest unread SYSTEM notice, as a header chip.
     *
     * A bell badge says "something happened" and nothing else; a deploy that cut
     * a recording, or an index that has stalled for days, is the kind of thing
     * that has to say WHICH. Reading the feed is the dismissal (the chip is
     * derived from the unread count and `markNotificationsRead`), so it cannot
     * outlive the moment the user saw the notice — and the bell's persisted
     * record is what stops a restart resurrecting one they already read.
     */
    readonly systemChip = computed(() => {
      if (this.recordingScheduler.unreadNotificationCount() === 0) {
        return null;
      }
      return this.recordingScheduler.notifications().find((n) => n.status === 'system') ?? null;
    });

    /**
     * Which entries the bell is showing: everything, the shell's own notices, or
     * what the captures did.
     *
     * One feed holds two kinds of row, and a night of scheduled recordings buries
     * the one notice that says the index stalled or an update cut a capture — the
     * entries a user actually has to act on. The filter is session state, like the
     * open bell itself: it is a way of looking at the feed, not a preference.
     */
    readonly bellFilter = signal<'all' | 'notices' | 'events'>('all');

    readonly bellRows = computed(() => {
      const rows = this.recordingScheduler.notifications();
      const only = this.bellFilter();
      if (only === 'all') { return rows; }
      // 'notices' is the shell talking about itself; everything else is a capture.
      return rows.filter((n) => (only === 'notices' ? n.status === 'system' : n.status !== 'system'));
    });

    /** Open what the chip is about: the library for a cut capture, else the index. */
    openSystemChip(event?: Event): void {
      event?.stopPropagation();
      const notice = this.systemChip();
      this.recordingScheduler.markNotificationsRead();
      if (!notice) { return; }
      if (notice.target === 'library') {
        this.openSystemLibrary(undefined, notice.show, notice.atMs);
        return;
      }
      void this.router.navigate(['/entities']);
    }

    /** Put the chip away without acting on it — it is a notice, not a dialog. */
    dismissSystemChip(event?: Event): void {
      event?.stopPropagation();
      this.recordingScheduler.markNotificationsRead();
    }

    /**
     * The chip's second action: a stalled index is judged in About's Media
     * health drawer, beside the tuners, the store and the model it is waiting
     * on.
     *
     * The bell row has offered both destinations since these notices existed
     * (the drawer AND the index); the chip had one, so the drawer was two
     * presses away from the header for no reason. Acting on the notice is
     * reading it, either way.
     */
    openSystemChipHealth(event?: Event): void {
      event?.stopPropagation();
      this.recordingScheduler.markNotificationsRead();
      this.openSystemHealth();
    }

    /** Play a completed recording straight from the bell dropdown. */
    playFromBell(event: Event, fileName: string | null | undefined): void {
      if (!fileName) { return; }
      event.stopPropagation();
      this.closeRecBell();
      (window as any).__playLocalRecording?.(fileName);
    }
  private gamepadSub: Subscription | null = null;
  private routerSub: Subscription | null = null;
  tvKioskMode = signal(true);
  readonly couch = signal(false);
  readonly inset = signal(0);

  setDisplay(couch: boolean, inset: number): void {
    this.couch.set(couch);
    this.inset.set([0, 2, 4].includes(inset) ? inset : 0);
    try {
      localStorage.setItem('livingRoom', couch ? '1' : '0');
      localStorage.setItem('screenInset', String(this.inset()));
    } catch { /* Session only on restricted devices. */ }
    this.wakeChrome();
  }

  // --- TV-mode chrome autohide -------------------------------------------
  // In kiosk mode the fixed global header and the kiosk bar slide away after
  // a few idle seconds so the page fills the screen (a real TV feel). Any
  // pointer movement, keypress, or focus change brings them back. The chrome
  // stays pinned while the user is actively inside it (focused nav button,
  // open bell dropdown) so nothing disappears mid-interaction.
  /**
   * The TV chrome no longer auto-hides at all.
   *
   * It used to slide away after a few idle seconds for a "real TV feel", and
   * that was wrong twice over on the kiosk (bench 2026-10-30, Pi 4B): a page
   * that had just loaded sat there with no navigation at all (it read as a
   * broken layout), and the strip the fixed bar vacated was never repainted by
   * the software compositor, so every page got a full-width white band above it
   * until something else invalidated the area. Fading instead of sliding did
   * not fix it either — the hole is the compositor's clear colour, not CSS.
   *
   * The signal stays so the template's `tv-chrome-hidden` bindings are inert
   * rather than a second source of truth about what is on screen.
   */
  readonly headerHidden = signal(false);
  private headerListeners: Array<[string, EventListener]> = [];
  private headerResize: ResizeObserver | null = null;
  /** Slow tick behind the header OTA-slot chip (see the constructor). */
  private otaSlotTimer: ReturnType<typeof setInterval> | null = null;
  /** Stop listening for keys pressed by another device (/remote). */
  private remoteKeyUnlisten: (() => void) | null = null;
  private playRecordingUnlisten: (() => void) | null = null;

  /**
   * A PARTIAL capture the recovery worker repaired on its own.
   *
   * A feed that simply ends makes ffmpeg exit 0, so the row says `completed`
   * and nothing on any failure path would ever mention it: the worker marks it
   * failed, explains it and rebooks the airing, and without this chip that
   * repair is completely silent. It fades after
   * [`PARTIAL_REPAIR_CHIP_MS`]; the library page is the durable surface
   * (`partialCaptures`), this is only how a user learns it happened.
   */
  readonly partialRepair = signal<{ count: number; label: string } | null>(null);
  private partialRepairUnlisten: (() => void) | null = null;
  private partialRepairTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Tooltip for the OTA-headroom chip: who holds the host's encoder budget and
   * what that means for the next view or recording. The SD case says what can
   * still start, because "full" would be a lie there.
   */
  /**
   * Clock every 30 s; the shell's figures only where a shell answers. A shell
   * that cannot answer leaves `sysStatus` null rather than half-filled, so the
   * line and the sentence drop the same facts.
   */
  private startSystemStatus(): void {
    const tick = () => {
      const now = new Date();
      this.clock.set(clockLabel(now));
      // One instant per tick: the label is built from the SAME reading as the
      // clock, so it cannot straddle a minute on its own.
      this.sysAria.set(systemAriaLabel(this.sysStatus(), now));
      void this.sysBridge.systemStatus().then((status) => {
        this.sysStatus.set(status);
        this.sysAria.set(systemAriaLabel(status, now));
      });
    };
    tick();
    this.sysTimer = setInterval(tick, 30_000);
  }

  /** The chip's compact line: free disk, load, CPU temperature. */
  sysLine(): string {
    return systemLine(this.sysStatus());
  }

  /** A press opens About, whose hardware card explains these figures. */
  openSystemStatus(event?: Event): void {
    event?.stopPropagation();
    void this.router.navigate(['/about']);
  }

  otaSlotTitle(slot: {
    capacity: number;
    holders: Array<{ title: string; channel: string }>;
    sdOnly: boolean;
  }): string {
    const hd =
      slot.capacity === 1 ? 'one full-HD OTA show' : `${slot.capacity} full-HD OTA shows`;
    const who = slot.holders
      .map((h) => h.title || h.channel || 'an unknown session')
      .join(', ');
    if (slot.sdOnly) {
      return (
        `This machine records ${hd} at a time, and ${who} is using part of that. ` +
        'A 480i subchannel can still start now — a full-HD channel has to wait for one to finish.'
      );
    }
    return (
      `This machine records ${hd} at a time, and ${who} is using it. ` +
      'Watching or recording another OTA channel starts as soon as one finishes.'
    );
  }

  /**
   * Publish the live header height as `--app-header-height` so pages reserve
   * exactly that much space. A fixed "+5.5rem" offset is wrong whenever the nav
   * wraps to a second row (measured 246px in Firefox at 1280px wide), which
   * leaves the About tab strip UNDER the fixed header — the header swallows its
   * clicks (caught by e2e/app/gateway-parity.spec.ts).
   */
  private bindHeaderHeightVar(): void {
    if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') {
      return;
    }
    const header = document.querySelector('.global-header') as HTMLElement | null;
    if (!header) {
      return;
    }
    const apply = () => {
      const height = Math.ceil(header.getBoundingClientRect().height);
      if (height > 0) {
        document.documentElement.style.setProperty('--app-header-height', `${height}px`);
      }
    };
    apply();
    this.headerResize?.disconnect();
    this.headerResize = new ResizeObserver(apply);
    this.headerResize.observe(header);
  }

  private bindHeaderAutohide(): void {
    if (typeof window === 'undefined') {
      return;
    }
    const wake = () => this.wakeChrome();
    for (const name of ['pointermove', 'pointerdown', 'keydown', 'focusin'] as const) {
      window.addEventListener(name, wake, true);
      this.headerListeners.push([name, wake]);
    }
    this.wakeChrome();
  }

  private wakeChrome(): void {
    // No idle clock: the chrome stays up (see headerHidden's note).
    this.headerHidden.set(false);
  }

  private processedRemoteEvents = new WeakSet<Event>();

  // Voice status toast: surfaces only meaningful voice events (heard commands,
  // voice actions, errors) as a small self-fading overlay, so the old fixed
  // diagnostics HUD isn't needed and listening chatter stays out of the way.
  readonly voiceToastMessage = signal<string | null>(null);
  private voiceToastTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly voiceToastDismissAfterMs = 4000;
  private readonly activeMediaElements = new Set<HTMLMediaElement>();
  // Voice toasts are noise while the user is watching/listening to something,
  // so they're suppressed while any video/audio is actively playing.
  readonly isMediaPlaying = signal(false);
  readonly voiceToastSuppressedByMedia = computed(() => this.isMediaPlaying());

  constructor() {
    // Header clock + the box's own numbers. Cheap sysfs/proc reads, so a
    // 30 s timer costs nothing beside the workers this page already runs.
    this.startSystemStatus();
    // Is the tuner and the SDR still on the USB bus? One sysfs read in the
    // shell, so this is cheap on a kiosk that reloads on every boot.
    void this.loadUsbHealth();
    // Keep the OS app-icon badge in sync with unread recording events.
    effect(() => {
      const unread = this.recordingScheduler.unreadNotificationCount();
      try {
        if (!this.badgeSupported) { return; }
        if (unread > 0) { void navigator.setAppBadge(unread); }
        else { void navigator.clearAppBadge(); }
      } catch { /* badge failures are never fatal */ }
    });
    // Capture lifecycle toasts (record started / saved / failed) from every
    // engine — native media sessions, EPG schedules, browser WebCodecs.
    inject(CaptureRecordingEventsService).wire();
    // Desktop auto-update: delayed silent check on startup; surfaced in the
    // About tab and as a header chip when a version is available.
    inject(AppUpdateService).checkAtStartup();
    // Toast action buttons: completed browser recordings play from OPFS via
    // the existing hook; native ones route to the Recordings library page.
    const captureToasts = inject(CaptureToastService);
    effect(() => {
      const action = captureToasts.lastAction();
      if (!action) { return; }
      if (action.kind === 'play-opfs' && action.fileName) {
        (window as any).__playLocalRecording?.(action.fileName);
        void this.router.navigate(['/iptv/recordings']);
      } else if (action.kind === 'open-library') {
        void this.router.navigate(['/iptv/recordings']);
      } else if (action.kind === 'open-iptv') {
        void this.router.navigate(['/iptv']);
      } else if (action.kind === 'open-radio') {
        void this.router.navigate(['/radio']);
      } else if (action.kind === 'install-update') {
        void this.router.navigate(['/about']);
      }
    });
    // App-wide active-capture tracking for the header recording dot.
    inject(CaptureActivityService).wire();
    // The OTA slot chip ("OTA 1/1: KPNX 12.2") is what explains a refused
    // second view/recording before it happens. Read once now, then on a slow
    // tick: a capture started by the ENGINE (or on the headless host) raises
    // no event in this webview, and this is one cheap IPC a minute.
    void this.recordingScheduler.refreshTunerCount();
    this.otaSlotTimer = setInterval(
      () => void this.recordingScheduler.refreshTunerCount(true),
      60_000,
    );
    // The recovery worker repairs partial captures with nobody watching (a
    // feed that ended, so the row said completed). One chip says so.
    void this.listenPartialRepairs();
    // The desktop webview drops `target="_blank"` links and would navigate
    // the whole app away on plain external ones — send them to the browser.
    inject(ExternalLinksService).install();
    // A phone on the LAN presses this screen's keys (the /remote page, for a
    // box whose IR receiver the kernel refuses). The press arrives as an event
    // and is replayed as a synthetic keydown, so it rides the SAME pipeline a
    // TV remote feeds — one navigation implementation, not two.
    void installRemoteKeyBridge().then((off) => {
      this.remoteKeyUnlisten = off;
    });
    // `play_recording_on_screen` from the shell: a kiosk has no pointer, so a
    // script otherwise cannot put a named capture on the TV. The request rides
    // a signal on NativeMediaService, so a SECOND ask for the same file plays
    // again instead of being a route navigation the page would ignore.
    void installPlayRecordingBridge((filePath) => {
      this.nativeMediaForPopover.requestPlayOnScreen(filePath);
      void this.router.navigate(['/iptv/recordings']);
    }).then((off) => {
      this.playRecordingUnlisten = off;
    });
    // MCP `app_navigate`: the tool runs in a separate process, so its request
    // arrives as an event after the shell command validated the route.
    void installAppNavigateBridge((route) => {
      void this.router.navigateByUrl(route);
    }).then((off) => {
      this.appNavigateUnlisten = off;
    });
    // MCP `app_control_playback`: one document-level handler already applies
    // the action to every live audio/video element, so the bridge feeds it.
    void installPlayerControlBridge().then((off) => {
      this.playerControlUnlisten = off;
    });
    // MCP `play_music`: the id rides the URL, which survives this page's lazy
    // load — and the same request rides an event so a page already open plays
    // it too (navigating to the URL it is on creates no component).
    void installPlayMusicBridge((trackId) => {
      window.dispatchEvent(
        new CustomEvent('music-play-request', { detail: { trackId } }),
      );
      if (!this.router.url.startsWith('/music')) {
        void this.router.navigate(['/music'], { queryParams: { play: trackId } });
      }
    }).then((off) => {
      this.playMusicUnlisten = off;
    });
    // Voice tool control_playback (see the handler's note).
    window.addEventListener('voice-playback-command', this.voicePlaybackHandler);
    // Tick while a capture is active so elapsed labels stay current; stopped
    // when the last capture ends (effect below owns the timer lifecycle).
    effect(() => {
      const active = this.captureActivity.isCapturing();
      if (active && this.recTickTimer === null) {
        this.recTick.set(Date.now());
        this.recTickTimer = setInterval(() => this.recTick.set(Date.now()), 1000);
      } else if (!active && this.recTickTimer !== null) {
        clearInterval(this.recTickTimer);
        this.recTickTimer = null;
      }
    });
    // Completed-notification clicks and bell play buttons land here.
    (window as any).__playLocalRecording = (fileName: string) => {
      this.localIptvRecordings.requestPlay(fileName);
      void this.router.navigate(['/iptv/recordings']);
    };

    if (typeof window !== 'undefined') {
      this.couch.set(localStorage.getItem('livingRoom') === '1');
      const inset = Number(localStorage.getItem('screenInset'));
      if ([2,4].includes(inset)) this.inset.set(inset);
      const savedTvMode = window.localStorage.getItem('tvKioskMode');
      if (savedTvMode === '0') {
        this.tvKioskMode.set(false);
      }
      this.bindHeaderAutohide();
    }

    // The host class is `app-root.tv-mode` (for app.css's :host rules), but
    // styles/tv-mode.css is scoped to `html.tv-mode` — without this mirror the
    // whole 10-foot tier (thick focus ring, 44px hit targets, larger type at
    // TV sizes) never applied. Keep both in step with the toggle.
    effect(() => {
      if (typeof document === 'undefined') {
        return;
      }
      document.documentElement.classList.toggle('tv-mode', this.tvKioskMode());
      const active = this.tvKioskMode() && this.couch();
      document.documentElement.classList.toggle('living-room', active);
      document.documentElement.style.setProperty('--tv-inset', active ? this.inset() + 'vw' : '0px');
    });

    // Re-evaluate chrome pinning whenever the bell opens/closes.
    effect(() => {
      this.showRecBell();
      this.wakeChrome();
    });


    this.gamepadSub = this.gamepadService.button$.subscribe(({ button }) => {
      this.onGamepadButton(button);
    });

    // Pop the toast whenever a notable voice event arrives; auto-hide shortly after.
    effect(() => {
      const message = this.voiceControlService.notableStatus();
      if (!message) {
        return;
      }
      if (this.isMediaPlaying()) {
        // Never fight the currently playing video/radio for attention.
        return;
      }
      this.voiceToastMessage.set(message);
      this.scheduleVoiceToastDismiss();
    });

    this.bindMediaPlaybackTracking();
  }

  /**
   * Media events (play/pause/ended) don't bubble, but they DO propagate in the
   * capture phase, so a window-level capture listener sees them for every
   * <video>/<audio> element anywhere in the app.
   */
  private bindMediaPlaybackTracking(): void {
    if (typeof window === 'undefined') {
      return;
    }

    const recompute = () => {
      // Drop elements that were removed from the DOM (e.g. destroyed players).
      for (const el of Array.from(this.activeMediaElements)) {
        if (!el.isConnected) {
          this.activeMediaElements.delete(el);
        }
      }
      const playing = this.activeMediaElements.size > 0;
      this.isMediaPlaying.set(playing);
      if (playing && this.voiceToastMessage()) {
        // Playback started while a toast was up: clear it right away.
        if (this.voiceToastTimer) {
          clearTimeout(this.voiceToastTimer);
          this.voiceToastTimer = null;
        }
        this.voiceToastMessage.set(null);
      }
    };

    const markPlaying = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLMediaElement) {
        if (target !== this.dock.session()?.media && !target.muted) this.dock.stop();
        if (target !== this.podcastMedia.element && !target.muted && this.podcastMedia.nowPlaying()) this.podcastMedia.stop();
        this.activeMediaElements.add(target);
        recompute();
      }
    };
    const markStopped = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLMediaElement) {
        this.activeMediaElements.delete(target);
        recompute();
      }
    };

    window.addEventListener('play', markPlaying, true);
    window.addEventListener('pause', markStopped, true);
    window.addEventListener('ended', markStopped, true);
  }

  private scheduleVoiceToastDismiss(): void {
    if (this.voiceToastTimer) {
      clearTimeout(this.voiceToastTimer);
    }
    this.voiceToastTimer = setTimeout(() => {
      this.voiceToastTimer = null;
      this.voiceToastMessage.set(null);
    }, this.voiceToastDismissAfterMs);
  }

  ngAfterViewInit(): void {
    // The header is in the DOM now: publish its real height for page offsets.
    this.bindHeaderHeightVar();

    // Claim keyboard focus immediately so the first remote keypress works
    this.focusFirstRemoteTarget();

    // Voice control is strictly user-opt-in: the header's 🎤 button starts
    // it. Auto-starting here used to engage the microphone on every page
    // load without consent (label read "Voice: ON" on a fresh profile),
    // which both surprises users and burns recognition sessions that
    // immediately fail on kiosks without a mic.

    // Re-focus first target on every route navigation so each screen is
    // immediately arrow-navigable without needing a click first
    this.routerSub = this.router.events
      .pipe(filter(e => e instanceof NavigationEnd))
      .subscribe((e) => {
        const ended = (e as NavigationEnd).urlAfterRedirects || '/';
        if (this.navigationEndsMenu(ended)) {
          this.closeHeaderMenu();
        }
        // The shell keeps its own scroller across route changes. Preserve
        // position for filters and anchors, but start a new page at the top.
        if (!ended.includes('#') && ended.split('?')[0] !== this.routeUrl().split(/[?#]/)[0]) {
          const main = document.getElementById('main-content');
          if (main) main.scrollTop = 0;
        }
        this.routeUrl.set(ended);
        this.rememberRoute(ended);
        // The page may already have focus by the time lazy content paints.
        // Never redirect a pending OK press onto the first action.
        setTimeout(() => {
          const active = document.activeElement;
          if (this.routeUrl() !== ended || active?.closest('#main-content, [role="dialog"], dialog, .gh-menu')) return;
          this.focusFirstRemoteTarget();
        }, 50);
      });
    // A kiosk comes back to the screen it was showing (the initial navigation
    // has already landed here, so this is a second navigation, not a start).
    setTimeout(() => this.restoreLastRoute(), 0);
  }

  /**
   * Does this navigation end the More menu?
   *
   * Yes when a menu link chose a page — which is the whole reason the rule
   * exists. NO when it lands on the page already on screen, because that chose
   * nothing. The router's FIRST navigation is exactly that case: it can land
   * AFTER a press on a loaded box, and closing the menu on it shut a menu the
   * reader had just opened, so the item was never in the DOM (bench
   * 2026-11-24, twice in a full gate and never alone). Pinned by the unit test
   * so the rule cannot quietly become "every navigation closes it" again.
   */
  protected navigationEndsMenu(endedUrl: string): boolean {
    return endedUrl !== this.routeUrl();
  }

  /** Where a kiosk restart should land. */
  private static readonly LAST_ROUTE_KEY = 'thedorey.lastRoute';

  /** Top-level routes that are safe to restore; anything else (a removed page
   *  from an older build) is left alone rather than retried every launch. */
  private static readonly RESTORABLE_ROUTES = new Set([
    '', 'about', 'radio', 'music', 'podcasts', 'feeds', 'subscriptions',
    'iptv', 'media', 'pose-demo', 'settings',
  ]);

  private rememberRoute(url: string): void {
    if (typeof window === 'undefined' || !this.tvKioskMode() || !url) {
      return;
    }
    try {
      window.localStorage.setItem(App.LAST_ROUTE_KEY, url);
    } catch {
      /* private mode — remembering the screen is a convenience */
    }
  }

  /**
   * Land on the screen the kiosk was showing when it stopped.
   *
   * A deploy restart or a reboot used to drop the box on the home page, so a
   * kiosk left on the guide or the library had to be walked back by hand.
   * Only TV/kiosk mode restores (a desktop window opening where it was is a
   * surprise, not a service), only known top-level routes, and never over a
   * deep link the user opened themselves.
   */
  private restoreLastRoute(): void {
    if (typeof window === 'undefined' || !this.tvKioskMode()) {
      return;
    }
    const here = window.location.pathname.replace(/\/+$/, '');
    if (here && here !== '/index.html') {
      return; // an explicit URL wins
    }
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(App.LAST_ROUTE_KEY);
    } catch {
      return;
    }
    if (!saved) {
      return;
    }
    const root = saved.split(/[?#]/)[0].replace(/^\/+/, '').split('/')[0];
    if (!App.RESTORABLE_ROUTES.has(root)) {
      return;
    }
    // Compare PATHS, not the saved string with `router.url`: during startup
    // `router.url` can still be empty, so a remembered "/" navigated to "/" a
    // second time — and that NavigationEnd closed the More menu a person had
    // opened a moment later (a press that appears dead, intermittently).
    const savedPath = saved.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
    const herePath = here || '/';
    if (savedPath === herePath) {
      return;
    }
    void this.router.navigateByUrl(saved, { replaceUrl: true });
  }

  /** How long the repaired-partial chip stays up. */
  static readonly PARTIAL_REPAIR_CHIP_MS = 10 * 60_000;

  /**
   * Follow the recovery pass's own reports.
   *
   * `partialsMarked` is the field that says this run marked captures the
   * watcher never saw fail; a run that only handled ordinary failures raises
   * the same event, so the check is on the count and not on the event.
   */
  private async listenPartialRepairs(): Promise<void> {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      this.partialRepairUnlisten = await listen<{
        partialsMarked?: number;
        partialCaptures?: Array<{ title?: string | null; file?: string | null }>;
      }>('recovery://capture', (event) => {
        const count = Number(event.payload?.partialsMarked ?? 0);
        if (!(count > 0)) {
          return;
        }
        // Name the shows that were repaired (the count alone is a riddle). Only
        // the PARTIALS' names: the same pass also carries the ordinary failures
        // it handled, and naming one of those would blame the wrong recording.
        const names = (event.payload?.partialCaptures ?? [])
          .map((entry) => (entry.title || entry.file || '').trim())
          .filter((name) => name !== '');
        this.partialRepair.set({
          count,
          label: [...new Set(names)].slice(0, 2).join(', '),
        });
        if (this.partialRepairTimer) {
          clearTimeout(this.partialRepairTimer);
        }
        this.partialRepairTimer = setTimeout(() => {
          this.partialRepair.set(null);
          this.partialRepairTimer = null;
        }, App.PARTIAL_REPAIR_CHIP_MS);
      });
    } catch {
      // A chip is a nicety: a shell without the event API must still load.
    }
  }

  /** The chip opens the library, where the repair is listed with its reason. */
  openPartialRepair(event?: Event): void {
    event?.stopPropagation();
    this.partialRepair.set(null);
    void this.router.navigate(['/iptv/recordings']);
  }

  ngOnDestroy(): void {
    if (this.sysTimer) {
      clearInterval(this.sysTimer);
      this.sysTimer = null;
    }
    if (this.otaSlotTimer) {
      clearInterval(this.otaSlotTimer);
      this.otaSlotTimer = null;
    }
    this.partialRepairUnlisten?.();
    this.partialRepairUnlisten = null;
    if (this.partialRepairTimer) {
      clearTimeout(this.partialRepairTimer);
      this.partialRepairTimer = null;
    }
    this.voiceControlService.stopListening();
    window.removeEventListener('voice-playback-command', this.voicePlaybackHandler);
    if (this.voiceToastTimer) {
      clearTimeout(this.voiceToastTimer);
      this.voiceToastTimer = null;
    }
    for (const [name, fn] of this.headerListeners) {
      window.removeEventListener(name, fn, true);
    }
    this.headerListeners = [];
    this.headerResize?.disconnect();
    this.headerResize = null;
    this.remoteKeyUnlisten?.();
    this.remoteKeyUnlisten = null;
    this.playRecordingUnlisten?.();
    this.playRecordingUnlisten = null;
    this.appNavigateUnlisten?.();
    this.appNavigateUnlisten = null;
    this.playerControlUnlisten?.();
    this.playerControlUnlisten = null;
    this.playMusicUnlisten?.();
    this.playMusicUnlisten = null;
    this.gamepadSub?.unsubscribe();
    this.gamepadSub = null;
    this.routerSub?.unsubscribe();
    this.routerSub = null;
    if (this.contentFocusRetry) {
      clearTimeout(this.contentFocusRetry);
      this.contentFocusRetry = null;
    }
  }

  /** Pending content-focus retry (lazy pages paint after NavigationEnd). */
  private contentFocusRetry: ReturnType<typeof setTimeout> | null = null;
  private contentFocusRetries = 0;

  /**
   * A route's first control often appears well after NavigationEnd (the
   * recordings library, podcasts, feeds all await IPC). Landing on the kiosk
   * bar in the meantime is correct, but staying there is not: retry a few
   * times while focus is still on that fallback, never after the user moved.
   */
  /**
   * Focus the page's first control that ACTUALLY takes focus.
   *
   * Geometry alone lies on this page: a collapsed `<details>` panel or a
   * zero-height scroller still reports boxes, and `focus()` on its inputs is
   * a silent no-op — which left the D-pad parked on the kiosk bar.
   */
  private focusFirstContentTarget(
    content: HTMLElement,
    allowTextEntry = false,
    reveal = false,
  ): HTMLElement | null {
    const candidates = this.getFocusableElements().filter(
      (el) => el !== content && content.contains(el),
    );
    // Actions before text fields: a TV remote's OK button on a focused search
    // input opens the on-screen keyboard, which is never what "you just
    // opened this page" should mean — and until a page paints something
    // actionable, waiting on the kiosk bar beats parking the D-pad in a
    // search box (the retry then keeps the page's first tile as the target).
    const ordered = [
      ...candidates.filter((el) => !this.isTextEntryTarget(el)),
      ...(allowTextEntry ? candidates.filter((el) => this.isTextEntryTarget(el)) : []),
    ];
    for (const el of ordered) {
      el.focus({ preventScroll: true });
      if (document.activeElement === el) {
        // Arriving on a page must leave it at the top. Focusing the first
        // action can land below the fold (the Coming up trouble link); scrolling
        // there hid the page heading under the fixed header. Arrow navigation
        // still reveals each target, and Back explicitly reveals this one.
        if (reveal) {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        return el;
      }
    }
    return null;
  }

  private scheduleContentFocusRetry(): void {
    // ~4 s: long enough for a lazily loaded route to call its IPC and paint
    // its first tile (the recordings library measures ~2 s on the bench).
    if (this.contentFocusRetry || this.contentFocusRetries >= 10) {
      return;
    }
    this.contentFocusRetry = setTimeout(() => {
      this.contentFocusRetry = null;
      this.contentFocusRetries++;
      const active = document.activeElement as HTMLElement | null;
      const stillOnFallback = !active || active === document.body
        || active.hasAttribute('data-tv-kiosk-default');
      if (!stillOnFallback) {
        return;
      }
      const content = document.querySelector<HTMLElement>('#main-content');
      // The last attempts accept a text field: a page whose only control is
      // a search box must still get the D-pad eventually.
      if (content && this.focusFirstContentTarget(content, this.contentFocusRetries >= 9)) {
        return;
      }
      this.scheduleContentFocusRetry();
    }, 400);
  }

  /**
   * Land the D-pad on the page. `force` is for an explicit Back press while
   * the bar has focus: that is the one case where moving out of the bar is the
   * requested action rather than stealing focus mid-navigation.
   */
  private focusFirstRemoteTarget(force = false): void {
    // Never steal focus from something already focused inside the persistent
    // header (e.g. an open nav dropdown being keyboard-navigated). Re-grabbing
    // focus here on route navigation would close the dropdown mid-interaction.
    const active = document.activeElement as HTMLElement | null;
    if (!force && (active?.closest('.global-header') || active?.id === 'media-search')) {
      return;
    }

    // Content FIRST: a remote that just picked a page should land on what the
    // page is showing. Focusing the kiosk bar's Home button on every
    // navigation left the D-pad at the bottom-left, a full crawl from the
    // story tiles the user actually wanted.
    const content = document.querySelector<HTMLElement>('#main-content');
    if (content && this.focusFirstContentTarget(content, false, force)) {
      this.contentFocusRetries = 0;
      return;
    }

    if (this.tvKioskMode()) {
      const kioskDefault = document.querySelector<HTMLElement>('[data-tv-kiosk-default="true"]');
      if (kioskDefault) {
        kioskDefault.focus({ preventScroll: true });
        // The page is still painting: come back for its first control.
        this.scheduleContentFocusRetry();
        return;
      }
    }

    const focusables = this.getFocusableElements();
    const first = focusables[0];
    if (first) {
      first.focus({ preventScroll: true });
    } else {
      // Fallback: ensure the document itself can receive keyboard events
      (document.activeElement as HTMLElement | null)?.blur();
      document.body.setAttribute('tabindex', '-1');
      document.body.focus({ preventScroll: true });
    }
  }


  showRegisterModal = signal(false);

  showRegister() {
    this.showRegisterModal.set(true);
  }

  // Global filter state for hamburger menu
  showSubscribedOnly = signal<boolean>(false);

  onShowSubscribedOnlyChange(event: Event) {
    const target = event.target as HTMLInputElement;
    this.showSubscribedOnly.set(target.checked);
  }

  /**
   * Manually close all open Bootstrap dropdowns
   * This prevents dropdowns from getting stuck when navigating
   */
  closeDropdowns(): void {
    // Get all dropdown toggle elements
    const dropdowns = document.querySelectorAll('.dropdown-toggle');

    dropdowns.forEach(dropdown => {
      // Menus here are opened and closed by Angular; clear the open state.
      const dropdownMenu = dropdown.nextElementSibling;
      if (dropdownMenu) {
        dropdownMenu.classList.remove('show');
      }
      dropdown.classList.remove('show');
      dropdown.setAttribute('aria-expanded', 'false');

      // Remove show class from parent dropdown
      const parentDropdown = dropdown.closest('.dropdown');
      if (parentDropdown) {
        parentDropdown.classList.remove('show');
      }
    });
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalRemoteKeydown(event: KeyboardEvent): void {
    this.processGlobalRemoteKeydown(event);
  }

  @HostListener('window:keydown', ['$event'])
  onGlobalRemoteKeydownWindow(event: KeyboardEvent): void {
    this.processGlobalRemoteKeydown(event);
  }

  async openMediaSearch(): Promise<void> {
    this.closeHeaderMenu();
    if (!document.getElementById('media-search')) await this.router.navigate(['/']);
    requestAnimationFrame(() => {
      const field = document.getElementById('media-search') as HTMLInputElement | null;
      field?.focus({ preventScroll: true });
      field?.select();
      field?.scrollIntoView({ block: 'center' });
    });
  }

  private processGlobalRemoteKeydown(event: KeyboardEvent): void {
    if (this.processedRemoteEvents.has(event)) {
      return;
    }
    this.processedRemoteEvents.add(event);

    if (event.defaultPrevented) {
      return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!event.repeat) void this.openMediaSearch();
      return;
    }

    const normalizedKey = this.normalizeRemoteKey(event);
    if (!normalizedKey) {
      return;
    }

    if (this.isTextEntryTarget(event.target)) {
      // Inside a text field only Escape/Back (never Backspace — that edits
      // the field) can dismiss an overlay.
      const backKey = event.key === 'Escape' || event.key === 'GoBack' || event.key === 'BrowserBack';
      if (backKey) {
        if (this.remoteLayer() && this.handleBackAction()) event.preventDefault();
        return;
      }
      // The dictation box is a modal: leaving it would lose the one field the
      // TV's mic types into, so only Escape/Back acts there.
      if (this.voiceBoxOpen()) {
        return;
      }
      // A remote has no other way OUT of a text field, so an arrow that would
      // do nothing inside it (caret already at the edge) moves focus instead.
      const arrow = normalizedKey === 'up' || normalizedKey === 'down'
        || normalizedKey === 'left' || normalizedKey === 'right';
      if (!arrow || !this.arrowLeavesTextField(event.target as HTMLElement, normalizedKey)) {
        return;
      }
    }

    this.handleRemoteAction(normalizedKey, event);
  }
  // --- TV voice command box ---------------------------------------------
  //
  // A TV browser cannot hand the page a microphone: webOS processes the
  // remote's mic itself and types the transcript into the focused field,
  // Tizen's VoiceControl API is for packaged apps, and neither browser
  // implements Web Speech. So on a TV the mic button opens a real text box:
  // the remote's mic key dictates into it and OK runs the SAME command
  // router the microphone path uses. Typing works everywhere as a fallback.
  readonly voiceBoxOpen = signal(false);
  readonly voiceBoxText = signal('');

  /**
   * Header mic button. Live listening wherever an engine can actually hear
   * us (Web Speech, or the desktop shell's on-box mic); the dictation box on
   * a TV/LAN browser, which has no way to open a microphone.
   */
  onVoiceButton(): void {
    if (this.voiceControlService.recognitionSupported() || this.voiceControlService.handsFreeAvailable()) {
      this.voiceControlService.toggleListening();
      return;
    }
    this.openVoiceCommandBox();
  }

  openVoiceCommandBox(): void {
    this.voiceBoxText.set('');
    this.voiceBoxOpen.set(true);
    // Focus in a timeout: the input only exists after this render pass, and
    // an unfocused field is exactly where the TV's dictation cannot land.
    setTimeout(() => {
      document.querySelector<HTMLInputElement>('#tv-voice-input')?.focus();
    }, 0);
  }

  closeVoiceCommandBox(): void {
    if (!this.voiceBoxOpen()) {
      return;
    }
    this.voiceBoxOpen.set(false);
    setTimeout(() => this.focusFirstRemoteTarget(), 0);
  }

  /** Run the box's text through the voice command router. */
  submitVoiceCommand(): void {
    const text = this.voiceBoxText().trim();
    this.voiceBoxOpen.set(false);
    this.voiceBoxText.set('');
    if (!text) {
      return;
    }
    this.voiceControlService.submitCommand(text);
  }

  toggleTvKioskMode(): void {
    const next = !this.tvKioskMode();
    this.tvKioskMode.set(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('tvKioskMode', next ? '1' : '0');
    }
    this.wakeChrome();
    setTimeout(() => this.focusFirstRemoteTarget(), 0);
  }

  goHomeFromKiosk(): void {
    // Close a streaming service window first (its own Chromium window on the TV
    // kiosk, the in-app browser window on the desktop): Home returns to the
    // app, which is already loaded behind it.
    void this.sysBridge.closeStreamingWindow?.().catch(() => false);
    this.router.navigateByUrl('/');
  }

  openMenuFromKiosk(): void {
    // The bar's first tab: it is always present (unlike the conditional chips),
    // and Up/Right walk the rest of the row from there.
    document.querySelector<HTMLElement>('[data-main-menu-index="0"]')
      ?.focus({ preventScroll: true });
  }

  backFromKiosk(): void {
    this.handleBackAction();
  }

  /**
   * Toggle play/pause on whichever media element is active (or was most
   * recently active), so the kiosk bar works even when the playing element is
   * in a lazily-loaded child route behind a modal.
   */
  toggleActiveMedia(): boolean {
    const el = this.findMediaElement();
    if (!el) {
      return false;
    }
    if (el.paused) {
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
    return true;
  }

  /**
   * Remote Stop: pause and rewind the active element. Live HLS has no
   * seekable start, so there pause IS stop (matching the voice tool).
   */
  stopActiveMedia(): boolean {
    const el = this.findMediaElement();
    if (!el) {
      return false;
    }
    el.pause();
    try {
      el.currentTime = 0;
    } catch {
      // Live stream: no seekable start.
    }
    return true;
  }

  /**
   * Remote CC/Subtitle: turn the active element's caption track on or off.
   *
   * The player that owns the track is asked FIRST (`thedorey:captions-toggle`
   * is cancelable), because a component keeps its own state — IPTV's CC button
   * flips a signal beside `track.mode`, and toggling the track behind its back
   * leaves that button lying. With no claimer the track is toggled directly, so
   * a recording's captions still answer the key.
   */
  toggleActiveCaptions(): boolean {
    const claim = new CustomEvent('thedorey:captions-toggle', {
      bubbles: true,
      cancelable: true,
    });
    // A claiming handler calls preventDefault(); dispatchEvent then answers
    // false and the work is already done.
    if (!document.dispatchEvent(claim)) {
      return true;
    }
    const el = this.findMediaElement();
    const tracks = el ? Array.from(el.textTracks ?? []) : [];
    if (!tracks.length) {
      return false;
    }
    const on = tracks.some((track) => track.mode === 'showing');
    for (const track of tracks) {
      track.mode = on ? 'hidden' : 'showing';
    }
    return true;
  }

  /**
   * Remote volume rocker: OUR playback, never a desktop mixer (a kiosk box has
   * none, and the tuner's own audio is the app's `<video>`).
   */
  adjustActiveVolume(delta: number): boolean {
    const el = this.findMediaElement();
    if (!el) {
      return false;
    }
    el.muted = false;
    el.volume = Math.min(1, Math.max(0, el.volume + delta));
    return true;
  }

  /** Remote mute: the same element the transport keys act on. */
  toggleActiveMute(): boolean {
    const el = this.findMediaElement();
    if (!el) {
      return false;
    }
    el.muted = !el.muted;
    return true;
  }

  /**
   * Remote list/guide: the guide IS `/iptv` (the player is a modal over it), so
   * this refuses to navigate when that is where you already are — otherwise a
   * button pressed during playback would tear the session down to reach a page
   * it is drawn on.
   */
  openGuide(): boolean {
    if (this.router.url.startsWith('/iptv')) {
      return false;
    }
    void this.router.navigate(['/iptv']);
    return true;
  }

  /**
   * True when any connected media element reports itself paused. Drives the
   * kiosk bar's play/pause glyph; falls back to "play" glyph when nothing is
   * registered (nothing has played yet this session).
   */
  readonly activeMediaPaused = computed(() => {
    // Track the signal so the label updates as playback starts/stops.
    this.isMediaPlaying();
    const el = this.findMediaElement();
    return el ? el.paused : true;
  });

  private findMediaElement(): HTMLMediaElement | null {
    if (this.dock.session()) return this.dock.session()!.media;
    if (this.podcastMedia.nowPlaying()) return this.podcastMedia.element;
    // Prefer the actually-playing element; otherwise remember the last one.
    for (const el of this.activeMediaElements) {
      if (!el.paused && !el.ended) {
        return el;
      }
    }
    let last: HTMLMediaElement | null = null;
    for (const el of this.activeMediaElements) {
      last = el;
    }
    return last;
  }

  private onGamepadButton(button: GamepadButton): void {
    let action: 'up' | 'down' | 'left' | 'right' | 'enter' | 'back' | null = null;
    switch (button) {
      case 'up':
      case 'down':
      case 'left':
      case 'right':
        action = button;
        break;
      case 'a':
      case 'select':
        action = 'enter';
        break;
      case 'b':
        action = 'back';
        break;
      // Shoulder buttons repeat while held: coarse horizontal stepping for
      // paging through grids (channel rows, article lists, carousels).
      case 'lb':
        action = 'left';
        break;
      case 'rb':
        action = 'right';
        break;
      default:
        action = null;
    }

    if (!action) {
      return;
    }

    this.handleRemoteAction(action);
  }

  private handleRemoteAction(
    normalizedKey: RemoteKey,
    keyboardEvent?: KeyboardEvent
  ): void {
    if (keyboardEvent?.defaultPrevented) {
      return;
    }

    // A dialog may have opened from a pointer or a delayed network response
    // without taking focus. OK must never activate a control behind it.
    const layer = this.remoteLayer();
    if (layer && normalizedKey === 'enter' && !layer.contains(document.activeElement)) {
      this.getFocusableElements(layer)[0]?.focus();
      keyboardEvent?.preventDefault();
      return;
    }

    // Transport keys act on the live player wherever focus happens to be; a
    // TV's Play/Pause button must never depend on the D-pad landing on a
    // button first.
    if (normalizedKey === 'play_pause') {
      if (this.toggleActiveMedia()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    if (normalizedKey === 'stop') {
      if (this.stopActiveMedia()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    // CC / list / volume: same rule as the transport keys — they act on the
    // live player wherever the D-pad happens to be pointing.
    if (normalizedKey === 'captions') {
      if (this.toggleActiveCaptions()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    if (normalizedKey === 'mute') {
      if (this.toggleActiveMute()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    if (normalizedKey === 'volume_up' || normalizedKey === 'volume_down') {
      if (this.adjustActiveVolume(normalizedKey === 'volume_up' ? 0.1 : -0.1)) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    if (normalizedKey === 'guide') {
      if (this.openGuide()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    // The phone remote's Home: close a streaming window open on the TV (or the
    // app's own browser window) and show the app's home page.
    if (normalizedKey === 'home') {
      this.goHomeFromKiosk();
      keyboardEvent?.preventDefault();
      return;
    }

    if (normalizedKey === 'back') {
      if (this.handleBackAction()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    if (normalizedKey === 'enter') {
      if (this.activateFocusedElement()) {
        keyboardEvent?.preventDefault();
      }
      return;
    }

    // A native dialog makes the rest of the document inert without setting
    // the inert attribute. Keep both keyboard and phone D-pad inside that layer.
    let focusables = this.getFocusableElements(layer ?? document);
    if (!focusables.length) {
      return;
    }

    const activeElement = document.activeElement as HTMLElement | null;
    const current = activeElement && focusables.includes(activeElement) ? activeElement : null;

    // An element can be in the list and still REFUSE focus — the library's
    // collapsed transcript panel reports a box for its input, but focusing it
    // is a silent no-op. Landing on one looked like a dead remote (Up did
    // nothing at all), so drop refused targets and take the next nearest.
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = layer && !current ? focusables[0] : this.findNextFocusable(current, focusables, normalizedKey);
      if (!next) {
        return;
      }
      next.focus({ preventScroll: true });
      if (document.activeElement === next) {
        next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        keyboardEvent?.preventDefault();
        return;
      }
      focusables = focusables.filter((el) => el !== next);
      if (!focusables.length) {
        return;
      }
    }
  }

  private normalizeRemoteKey(event: KeyboardEvent): RemoteKey | null {
    const key = event.key;
    const code = event.code;
    const keyCode = event.keyCode || (event as any).which || 0;

    switch (key) {
      case 'ArrowUp':
      case 'Up':
      case 'UI_UP':
        return 'up';
      case 'ArrowDown':
      case 'Down':
      case 'UI_DOWN':
        return 'down';
      case 'ArrowLeft':
      case 'Left':
      case 'UI_LEFT':
        return 'left';
      case 'ArrowRight':
      case 'Right':
      case 'UI_RIGHT':
        return 'right';
      case 'Enter':
      case 'NumpadEnter':
      case 'Select':
      case 'OK':
        return 'enter';
      case 'Escape':
      case 'Backspace':
      case 'GoBack':
      case 'BrowserBack':
      case 'Back':
        return 'back';
      case 'Home':
      case 'BrowserHome':
        return 'home';
      // Transport buttons (Samsung/LG/webOS TVs, Android TV webviews).
      case 'MediaPlayPause':
      case 'MediaPlay':
      case 'MediaPause':
      case 'ToggleMediaPlayPause':
      case 'PlayPause':
      case 'Play':
      case 'Pause':
        return 'play_pause';
      case 'MediaStop':
      case 'Stop':
        return 'stop';
      // CC / subtitle, channel list, and the volume rocker. F2/F3 are the
      // names a kernel remap can actually deliver (`scripts/ir-remote-keymap.sh`
      // maps KEY_SUBTITLE/KEY_MENU to them: KEY_* rc codes have no keysym of
      // their own), while the Subtitle/Info/Guide names cover TV engines that
      // forward the real thing.
      case 'F2':
      case 'Subtitle':
      case 'Caption':
      case 'MediaSubtitle':
        return 'captions';
      case 'F3':
      case 'Guide':
      case 'EPG':
      case 'Info':
      case 'MediaInfo':
        return 'guide';
      case 'AudioVolumeMute':
      case 'VolumeMute':
      case 'Mute':
        return 'mute';
      case 'AudioVolumeUp':
      case 'VolumeUp':
        return 'volume_up';
      case 'AudioVolumeDown':
      case 'VolumeDown':
        return 'volume_down';
    }

    switch (code) {
      case 'ArrowUp':
        return 'up';
      case 'ArrowDown':
        return 'down';
      case 'ArrowLeft':
        return 'left';
      case 'ArrowRight':
        return 'right';
      case 'Enter':
      case 'NumpadEnter':
        return 'enter';
      case 'Escape':
      case 'BrowserBack':
        return 'back';
      case 'Home':
        return 'home';
      case 'F2':
        return 'captions';
      case 'F3':
        return 'guide';
      case 'AudioVolumeMute':
        return 'mute';
      case 'AudioVolumeUp':
        return 'volume_up';
      case 'AudioVolumeDown':
        return 'volume_down';
      case 'MediaPlayPause':
      case 'MediaPlay':
      case 'MediaPause':
        return 'play_pause';
      case 'MediaStop':
        return 'stop';
    }

    // Legacy/TV remote keyCode fallback (Roku/webview/older engines).
    switch (keyCode) {
      case 37:
        return 'left';
      case 38:
        return 'up';
      case 39:
        return 'right';
      case 40:
        return 'down';
      case 13:
        return 'enter';
      case 8:
      case 27:
      case 10009:
      case 461:
        return 'back';
      // MediaPlayPause (179), Play (415), Pause (19), Stop (178).
      case 179:
      case 415:
      case 19:
        return 'play_pause';
      case 178:
        return 'stop';
      default:
        return null;
    }
  }

  private handleBackAction(): boolean {
    // The voice command box is the topmost layer: Back closes it before any
    // navigation, so a TV never loses the page it was on.
    if (this.voiceBoxOpen()) {
      this.closeVoiceCommandBox();
      return true;
    }

    // The More menu sits above the page too: Back dismisses it and returns the
    // D-pad to its toggle instead of walking out of the app.
    if (this.headerMenuOpen()) {
      this.closeHeaderMenu(true);
      return true;
    }

    // The header popovers (bell, active recordings) are layers as well: a
    // remote's Back must close them rather than leave the page.
    if (this.showRecBell() || this.showRecPopover()) {
      this.closeRecBell();
      this.showRecPopover.set(false);
      return true;
    }

    if (this.uiState.showFiltersPanel()) {
      this.uiState.closeFiltersPanel();
      return true;
    }

    const openModal = this.remoteLayer();
    if (openModal) {
      const closeButton = openModal.querySelector<HTMLElement>('[data-bs-dismiss="modal"], .btn-close, button[aria-label^="Close"]');
      if (closeButton) {
        closeButton.click();
      } else {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        // Component handlers still get Escape. Don't handle the synthetic
        // event a second time in the global Back handler.
        this.processedRemoteEvents.add(escape);
        openModal.dispatchEvent(escape);
      }
      return true;
    }

    // Back inside the bar means "leave the nav", not "leave the app": the
    // remote returns to the page it was watching. Submenus are gone, so a
    // Bootstrap dropdown is the only other disclosure left to close.
    const openDropdown = document.querySelector('.dropdown-menu.show');
    if (openDropdown) {
      this.closeDropdowns();
      return true;
    }

    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl?.closest('.global-header')) {
      this.focusFirstRemoteTarget(true);
      return true;
    }

    if (window.history.length > 1) {
      window.history.back();
      return true;
    }

    if (this.router.url !== '/') {
      this.router.navigateByUrl('/');
      return true;
    }

    return false;
  }

  /**
   * Would this arrow key do nothing inside the focused text field?
   *
   * A TV remote cannot Tab away, so a search box that swallows Left/Right
   * forever is a trap. A single-line field gives up its arrows when they
   * have nowhere to go (empty value, caret at the edge); Up/Down escape it
   * outright because they never move a caret. A `select` owns its arrows, and
   * so does a textarea (line navigation is real editing there).
   */
  private arrowLeavesTextField(
    target: HTMLElement,
    key: 'up' | 'down' | 'left' | 'right',
  ): boolean {
    if (target instanceof HTMLSelectElement) {
      return false;
    }
    if (target instanceof HTMLTextAreaElement) {
      return false;
    }
    if (!(target instanceof HTMLInputElement)) {
      // contenteditable: editing owns every arrow.
      return !target.isContentEditable;
    }
    const type = (target.type || 'text').toLowerCase();
    if (!['text', 'search', 'url', 'email', 'password', 'tel', 'number'].includes(type)) {
      // Checkboxes/radios/buttons: arrows are navigation, not input.
      return true;
    }
    if (key === 'up' || key === 'down') {
      return true;
    }
    const caret = target.selectionStart ?? 0;
    return key === 'left' ? caret === 0 : caret >= (target.value ?? '').length;
  }

  private isTextEntryTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
      return false;
    }
    if (target.isContentEditable) {
      return true;
    }
    const tagName = target.tagName;
    return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
  }

  private remoteLayer(): HTMLElement | null {
    const modal = document.querySelector<HTMLElement>('dialog:modal');
    if (modal) return modal;
    const layers = document.querySelectorAll<HTMLElement>(
      '.modal.show, [aria-modal="true"]:not(dialog), .gh-menu, .gh-popover, [appRemoteDialog]',
    );
    return Array.from(layers).reverse().find(el => el.getClientRects().length > 0
      && !el.closest('[aria-hidden="true"], [inert]') && getComputedStyle(el).visibility !== 'hidden') ?? null;
  }

  private getFocusableElements(root: ParentNode = document): HTMLElement[] {
    const selector = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
      'summary',
      '[role="button"]',
      '[role="link"]',
      '[data-remote-focusable="true"]'
    ].join(',');

    return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el) => {
      // The skip link is keyboard-only and parks above the viewport; letting
      // it into the spatial search makes Up from the first content row land
      // the remote on a control nobody can see.
      if (el.matches('[data-spatial-skip], #main-content, :disabled')) {
        return false;
      }
      if (el.closest('details:not([open])') && !el.closest('summary')) {
        return false;
      }
      if (el.closest('[aria-hidden="true"], [inert]')) {
        return false;
      }
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }

  private findNextFocusable(
    current: HTMLElement | null,
    focusables: HTMLElement[],
    direction: 'up' | 'down' | 'left' | 'right'
  ): HTMLElement | null {
    if (!current) {
      return direction === 'up' || direction === 'left'
        ? focusables[focusables.length - 1]
        : focusables[0];
    }

    // Walk a menu in reading order, even when items have very different widths.
    const vertical = direction === 'up' || direction === 'down';
    const editor = current.closest('dialog.home-editor');
    if (editor) {
      const rows = Array.from(editor.querySelectorAll('header, .layout-row, footer'));
      const row = rows.findIndex(el => el.contains(current));
      const column = rows[row] ? focusables.filter(el => rows[row].contains(el)).indexOf(current) : -1;
      if (column >= 0) {
        const step = direction === 'up' || direction === 'left' ? -1 : 1;
        const target = rows[vertical ? row + step : row];
        const buttons = focusables.filter(el => target?.contains(el));
        return buttons[vertical ? Math.min(column, buttons.length - 1) : column + step] ?? current;
      }
    }
    if (vertical && current.closest('.gh-menu')) {
      const index = focusables.indexOf(current);
      return focusables[index + (direction === 'down' ? 1 : -1)] ?? current;
    }

    const content = current.closest('#main-content');
    const tile = current.closest('.tiles article');
    if (tile && !vertical) {
      // Keep the same action across a shelf. The save badge is closer to
      // the previous card's right edge than its main link is.
      const sibling = direction === 'right' ? tile.nextElementSibling : tile.previousElementSibling;
      const neighbour = sibling?.querySelector<HTMLElement>(current.matches('.save') ? '.save' : 'a');
      if (neighbour && focusables.includes(neighbour)
          && Math.abs(neighbour.getBoundingClientRect().top - current.getBoundingClientRect().top) < 2) {
        return neighbour;
      }
    }
    const currentRect = current.getBoundingClientRect();
    const currentCenterX = currentRect.left + currentRect.width / 2;
    const currentCenterY = currentRect.top + currentRect.height / 2;
    // A ~42° cone. The old rule accepted anything within 1000px of the other
    // axis, so Right on the kiosk bar's Home button flew up to the "Skip to
    // main content" link (slightly to the right, 600px above) instead of the
    // next button beside it. A remote only works if a row stays a row.
    const coneSlope = 0.9;

    let directionalCandidates = focusables
      .filter((candidate) => candidate !== current)
      .map((candidate) => {
        const rect = candidate.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const horizontal = direction === 'left' || direction === 'right';
        const deltaX = centerX - currentCenterX;
        const deltaY = centerY - currentCenterY;

        const forward =
          direction === 'right' ? deltaX :
          direction === 'left' ? -deltaX :
          direction === 'down' ? deltaY :
          -deltaY;
        const cross = horizontal ? Math.abs(deltaY) : Math.abs(deltaX);

        // A wide control (e.g. Search) spans several tiles. Use the nearest
        // point on its edge so the selected column can reach it from either end.
        const overlap = horizontal
          ? Math.min(rect.bottom, currentRect.bottom) - Math.max(rect.top, currentRect.top)
          : Math.min(rect.right, currentRect.right) - Math.max(rect.left, currentRect.left);
        const aligned = overlap > 0 && (horizontal
          ? rect.right <= currentRect.left || rect.left >= currentRect.right
          : rect.bottom <= currentRect.top || rect.top >= currentRect.bottom);
        return { candidate, forward, cross: aligned ? Math.min(cross, forward * 0.2) : cross };
      })
      .filter(({ forward, cross }) => forward > 0 && cross <= forward * coneSlope)
      .sort((a, b) => {
        // Nearest in the direction wins; drift off the row/column costs double
        // so a same-row neighbour always beats a diagonal one.
        const aScore = a.forward + a.cross * 2;
        const bScore = b.forward + b.cross * 2;
        return aScore - bScore;
      });

    // Fixed chrome can be physically closer than the next offscreen row.
    // Prefer the page over the fixed header and playback controls.
    if (content && vertical) {
      const within = directionalCandidates.filter(({ candidate }) => content.contains(candidate)
        && (!candidate.matches('.tiles .save') || current.matches('.save')));
      if (within.length) directionalCandidates = within;
    }
    // On a responsive grid, line up with the card in the adjacent row
    // instead of drifting to a secondary action on the same card.
    const grid = current.closest('.ml-artists, .steam-lib__grid, .pb-grid, .rb-grid, .rb-lineup__grid, .yt-channels, .tiles, .stream-list');
    if (grid && current.matches('.ml-artist-card, .steam-lib__press, .pb-card, .rb-card-art, .tiles article > a, .stream-tile')) {
      const peers = directionalCandidates.filter(({ candidate }) => grid.contains(candidate)
        && candidate.matches('.ml-artist-card, .steam-lib__press, .pb-card, .rb-card-art, .tiles article > a, .stream-tile'));
      const aligned = peers.find(({ candidate }) => {
        const rect = candidate.getBoundingClientRect();
        return vertical ? Math.abs(rect.left - currentRect.left) < 3 : Math.abs(rect.top - currentRect.top) < 3;
      });
      if (aligned && (!vertical || !current.matches('.rb-card-art'))) return aligned.candidate;
    }
    if (directionalCandidates.length > 0) {
      return directionalCandidates[0].candidate;
    }

    const currentIndex = focusables.indexOf(current);
    if (currentIndex === -1) {
      return focusables[0];
    }

    const sequentialIndex = direction === 'up' || direction === 'left'
      ? Math.max(0, currentIndex - 1)
      : Math.min(focusables.length - 1, currentIndex + 1);
    return focusables[sequentialIndex];
  }

  private activateFocusedElement(): boolean {
    const active = document.activeElement as HTMLElement | null;
    if (!active || this.isTextEntryTarget(active)) {
      return false;
    }

    if (typeof active.click === 'function') {
      active.click();
      // Most taps on TV re-render the page (a tile expands its episodes, the
      // list refetches), and the focused node is REPLACED by the render. No
      // route change fires, so nothing else would restore focus and the
      // remote would stay dead until an arrow — which then guesses a target.
      setTimeout(() => this.restoreFocusAfterActivation(active), 120);
      return true;
    }
    return false;
  }

  /**
   * Put the D-pad back on solid ground after a control was activated.
   *
   * Only acts when focus was LOST (removed node, body); a modal or the field
   * the click focused keeps what it took.
   */
  private restoreFocusAfterActivation(previous: HTMLElement): void {
    if (this.voiceBoxOpen()) {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const lost = !active || active === document.body || active === document.documentElement;
    if (!lost) {
      return;
    }
    if (previous.isConnected) {
      previous.focus({ preventScroll: true });
      if (document.activeElement === previous) {
        return;
      }
    }
    this.focusFirstRemoteTarget();
  }

}

