import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  signal,
} from '@angular/core';

/** Scan speeds (× real time) for 1, 2 and 3 presses of Left/Right. */
const SCAN_RATES = [2, 6, 16] as const;
/** Reverse-scan tick: playback cannot run backwards, so it is stepped. */
const STEP_MS = 100;
/** Auto-hide delay for the chrome. */
const CHROME_MS = 2_600;
/** How long the play/pause glyph lingers after a toggle. */
const FLASH_MS = 650;

/**
 * One transport overlay for ANY `<video>` the app plays — live TV, a rolling
 * timeshift window, or a finished recording. Same look, same gestures, TiVo
 * style:
 *
 *  - **click** on the picture = play / pause (and back to normal play from a scan)
 *  - **Right** 1/2/3 times = fast-forward at 2× / 6× / 16×
 *  - **Left** 1/2/3 times = rewind at 2× / 6× / 16×
 *  - the opposite arrow steps the speed back down; play (click, Enter, Space)
 *    returns to normal speed
 *  - a progress bar is always visible along the bottom
 *
 * The overlay owns no playback state of its own: it drives the element it is
 * given and reads its events, so a host keeps its own `(play)`/`(pause)`/
 * `timeupdate` handling. It is a sibling of the `<video>` (not a wrapper), so
 * a host's `@ViewChild('player')` keeps working; clicks pass through the
 * overlay to the video because the host box is `pointer-events: none` and only
 * the controls themselves opt back in.
 *
 * Reverse scan is a stepped seek, not a negative `playbackRate` (no browser
 * decodes backwards): the element pauses and jumps back in small slices, which
 * looks like a fast rewind and lands exactly where the release left it.
 */
@Component({
  selector: 'app-video-controls',
  standalone: true,
  imports: [DecimalPipe],
  templateUrl: './video-controls.component.html',
  styleUrl: './video-controls.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VideoControlsComponent implements OnChanges, OnDestroy {
  /** The element this overlay drives — a <video> OR an <audio> element. */
  @Input() video: HTMLMediaElement | null = null;
  /** Live broadcast: shows a LIVE chip and never seeks past the live edge. */
  @Input() live = false;
  /** Show the "← Back" control (it emits `close`; the host decides what that means). */
  @Input() showClose = true;
  /** Accessible name for the transport group. */
  @Input() label = 'Video playback controls';
  /**
   * Gestures only: no bar, no glyph. For an inline audio player that already
   * draws its own transport (the music and podcast surfaces) this overlay is
   * the shared keyboard/click contract without a second set of controls.
   */
  @Input() headless = false;
  /**
   * A second click surface (a picture-less player's artwork/info panel):
   * clicking it toggles playback, the same as clicking a video picture.
   */
  @Input() clickTarget: HTMLElement | null = null;
  /**
   * Inline players live on a page full of lists, so they only claim the
   * transport keys while focus is inside their own surface. A modal video
   * player claims them wherever focus happens to be.
   */
  @Input() inline = false;
  /** Emitted by the back control. The overlay never decides playback's fate. */
  @Output() close = new EventEmitter<void>();

  readonly paused = signal(true);
  readonly current = signal(0);
  readonly duration = signal(0);
  readonly seekStart = signal(0);
  readonly seekEnd = signal(0);
  readonly chrome = signal(true);
  /** '▶' / '⏸' glyph shown briefly after a toggle. */
  readonly flash = signal<'play' | 'pause' | null>(null);
  /** −1 = scanning back, 1 = scanning forward, 0 = not scanning. */
  readonly shuttleDir = signal<0 | -1 | 1>(0);
  readonly shuttleRate = signal(1);

  private stepTimer: ReturnType<typeof setInterval> | null = null;
  private chromeTimer: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  /** Every listener, with its target, so detach is exhaustive. */
  private readonly bound: Array<{
    target: EventTarget;
    type: string;
    fn: EventListener;
    capture: boolean;
  }> = [];

  constructor(private readonly host: ElementRef<HTMLElement>) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['video'] || changes['clickTarget'] || changes['inline']) {
      this.detach();
      this.attach((changes['video']?.currentValue ?? this.video) as HTMLMediaElement | null);
    }
  }

  ngOnDestroy(): void {
    this.detach();
    this.endShuttle(false);
    this.clearChromeTimer();
  }

  // ---- formatting / geometry -------------------------------------------

  /** Minutes:seconds (hours only when the media needs them). */
  fmt(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return this.live ? 'LIVE' : '0:00';
    }
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hrs > 0
      ? `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${mins}:${String(secs).padStart(2, '0')}`;
  }

  /** 0–100 position inside the seekable window (a live window is not 0→n). */
  progress(): number {
    const start = this.seekStart();
    const end = this.seekEnd() || this.duration();
    const span = end - start;
    if (!Number.isFinite(span) || span <= 0) {
      return 0;
    }
    const at = Math.min(Math.max(this.current() - start, 0), span);
    return (at / span) * 100;
  }

  /** Scrubbing only makes sense where the element reports a seekable range. */
  seekable(): boolean {
    return this.seekEnd() > this.seekStart();
  }

  // ---- user actions ----------------------------------------------------

  /** Click on the picture, or the play/pause button, or Space/Enter. */
  toggle(): void {
    const video = this.video;
    if (!video) {
      return;
    }
    if (this.shuttleDir() !== 0) {
      // Like TiVo's Play: leave the scan and run at normal speed from here.
      this.endShuttle(true);
      this.paused.set(false);
      this.showFlash('play');
      this.poke();
      return;
    }
    if (video.paused) {
      // Optimistic: a live playlist can take a moment to report `play`, and
      // the button the viewer just pressed must not keep saying "Play".
      this.paused.set(false);
      void video.play().catch(() => this.paused.set(true));
      this.showFlash('play');
    } else {
      this.paused.set(true);
      video.pause();
      this.showFlash('pause');
    }
    this.poke();
  }

  /** Seek from a click on the progress track. */
  seekTo(event: MouseEvent): void {
    const video = this.video;
    if (!video) {
      return;
    }
    // A remote's OK on the focused track arrives as a click with no pointer
    // position (clientX 0, detail 0). Reading that as "the very start" jumped
    // playback to 0:00 — the arrows are how a remote seeks.
    if (event.detail === 0) {
      return;
    }
    const track = event.currentTarget as HTMLElement | null;
    if (!track) {
      return;
    }
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const fraction = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    const start = this.seekStart();
    const end = this.seekEnd() || this.duration();
    if (!(end > start)) {
      return;
    }
    const target = this.clamp(start + fraction * (end - start));
    video.currentTime = target;
    this.current.set(target);
    this.poke();
  }

  /** The back control: the host decides what leaving playback means. */
  closePlayer(): void {
    this.close.emit();
  }

  /** Reveal the chrome and restart the auto-hide clock. */
  poke(): void {
    this.chrome.set(true);
    this.clearChromeTimer();
    this.chromeTimer = setTimeout(() => {
      // Stay up while paused or scanning: those are the states where the
      // controls are the only thing telling the viewer what is happening.
      if (this.paused() || this.shuttleDir() !== 0) {
        this.poke();
        return;
      }
      this.chrome.set(false);
    }, CHROME_MS);
  }

  // ---- element wiring --------------------------------------------------

  private attach(video: HTMLMediaElement | null): void {
    if (!video) {
      return;
    }
    const on = (type: string, fn: EventListener) => {
      video.addEventListener(type, fn);
      this.bound.push({ target: video, type, fn, capture: false });
    };
    on('click', () => this.toggle());
    on('pointermove', () => this.poke());
    on('play', () => {
      this.paused.set(false);
      this.refreshRanges();
      this.poke();
    });
    on('pause', () => {
      if (this.shuttleDir() !== 0) {
        return;
      }
      this.paused.set(true);
      this.showFlash('pause');
      this.poke();
    });
    on('playing', () => this.paused.set(false));
    on('timeupdate', () => {
      this.current.set(video.currentTime || 0);
      this.refreshRanges();
      // A forward scan that has caught the live edge goes back to normal play.
      if (this.shuttleDir() > 0 && this.live && this.seekEnd() > 0 && video.currentTime >= this.seekEnd() - 1.5) {
        this.endShuttle();
      }
    });
    on('loadedmetadata', () => this.refreshRanges());
    on('durationchange', () => this.refreshRanges());
    on('seeked', () => {
      this.current.set(video.currentTime || 0);
      this.refreshRanges();
    });
    on('ended', () => {
      this.endShuttle(false);
      this.paused.set(true);
      this.poke();
    });
    on('keydown', (event) => this.onKeyDown(event as KeyboardEvent));

    // Keys pressed while one of OUR buttons has focus never reach the video,
    // so the overlay also listens in the capture phase on its own box — and on
    // the DOCUMENT in the capture phase for the case every media host has: a
    // press while focus sits on the page (the tile that opened the player, a
    // header pill, the body).
    //
    // Document capture, not window bubble: the shell's own D-pad handler
    // (app.ts) listens on `document` in the bubble phase, and it moves focus on
    // Left/Right and preventDefaults them — so a window-bubble listener here
    // never saw an arrow at all, and ff/rew was dead whenever focus was not on
    // the video (the common case: the player opens while its tile still has
    // focus). Capture at the document runs BEFORE that handler, and the
    // preventDefault is the handshake the shell already honours. Typing guards
    // live in `onKeyDown`.
    const hostKeys = (event: Event) => this.onKeyDown(event as KeyboardEvent);
    this.host.nativeElement.addEventListener('keydown', hostKeys, true);
    this.bound.push({ target: this.host.nativeElement, type: 'keydown', fn: hostKeys, capture: true });
    // A modal player (video) claims the arrows wherever focus is; an INLINE
    // audio player only claims them inside its own surface, or the D-pad could
    // never leave the player to reach the page's lists.
    const keyScope: EventTarget = this.inline && this.clickTarget ? this.clickTarget : document;
    keyScope.addEventListener('keydown', hostKeys, true);
    this.bound.push({ target: keyScope, type: 'keydown', fn: hostKeys, capture: true });
    if (this.clickTarget && this.clickTarget !== video) {
      const surface = (event: Event) => this.onSurfaceClick(event as MouseEvent);
      this.clickTarget.addEventListener('click', surface);
      this.bound.push({ target: this.clickTarget, type: 'click', fn: surface, capture: false });
    }

    this.paused.set(video.paused);
    this.current.set(video.currentTime || 0);
    this.refreshRanges();
    this.poke();
    // A modal video player is the whole screen: let the remote drive it
    // without needing a click. An inline audio player must never steal focus
    // from the page the viewer is navigating.
    if (!this.headless) {
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body || active === this.host.nativeElement) {
        try {
          video.focus({ preventScroll: true });
        } catch {
          /* focus is best-effort */
        }
      }
    }
  }

  private detach(): void {
    for (const { target, type, fn, capture } of this.bound) {
      target.removeEventListener(type, fn, capture);
    }
    this.bound.length = 0;
  }

  private refreshRanges(): void {
    const video = this.video;
    if (!video) {
      return;
    }
    const duration = video.duration;
    if (Number.isFinite(duration) && duration > 0) {
      this.duration.set(duration);
    }
    let start = 0;
    let end = Number.isFinite(duration) ? duration : 0;
    try {
      if (video.seekable && video.seekable.length > 0) {
        start = video.seekable.start(0);
        end = video.seekable.end(video.seekable.length - 1);
      }
    } catch {
      /* a live playlist can be temporarily unseekable */
    }
    this.seekStart.set(Number.isFinite(start) ? start : 0);
    this.seekEnd.set(Number.isFinite(end) ? end : 0);
  }

  // ---- keyboard: tap vs hold -------------------------------------------

  /**
   * Click-to-pause on a player surface that has no picture of its own (the
   * music page's artwork panel, the podcast mini player). Controls keep their
   * own clicks, and a native `<audio controls>` owns every click inside it —
   * handling those here as well would toggle twice.
   */
  private onSurfaceClick(event: MouseEvent): void {
    if (event.defaultPrevented) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }
    if (
      target.closest(
        'button, a, input, select, textarea, label, summary, [role="slider"], [role="menu"]',
      )
    ) {
      return;
    }
    if (target === this.video && this.video?.hasAttribute('controls')) {
      return;
    }
    this.toggle();
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const target = event.target as HTMLElement | null;
    // Typing (a search box, the station filter) must never be hijacked.
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }
    // A focused button owns Enter/Space — activating it AND toggling playback
    // would be one press doing two things.
    const onControl =
      !!target && (target.tagName === 'BUTTON' || target.tagName === 'A' || target.tagName === 'SELECT');
    switch (event.key) {
      case 'ArrowLeft':
      case 'MediaRewind':
      case 'Rewind':
        event.preventDefault();
        if (!event.repeat) {
          this.step(-1);
        }
        break;
      case 'ArrowRight':
      case 'MediaFastForward':
      case 'FastForward':
        event.preventDefault();
        if (!event.repeat) {
          this.step(1);
        }
        break;
      case ' ':
      case 'Enter':
        if (onControl) {
          break;
        }
        event.preventDefault();
        this.toggle();
        break;
      case 'Play':
      case 'Pause':
      case 'PlayPause':
        event.preventDefault();
        this.toggle();
        break;
      // A remote's Back must always leave the player, even in a host whose
      // video element carries no key handler of its own. Hosts that want a
      // two-step Back (fullscreen first) preventDefault in their own handler,
      // and the guard at the top of this method then leaves it to them.
      case 'Escape':
      case 'Backspace':
      case 'BrowserBack':
      case 'MediaStop':
      case 'Stop':
        if (!this.showClose) {
          break;
        }
        event.preventDefault();
        this.closePlayer();
        break;
      default:
        break;
    }
  }

  /** Left/Right press: one more notch in that direction, or one notch back toward play. */
  private step(dir: -1 | 1): void {
    this.poke();
    const current = this.shuttleDir();
    if (current === 0) {
      this.startShuttle(dir, 0);
      return;
    }
    const index = SCAN_RATES.indexOf(this.shuttleRate() as (typeof SCAN_RATES)[number]);
    if (current === dir) {
      this.startShuttle(dir, Math.min(SCAN_RATES.length - 1, index + 1));
    } else if (index === 0) {
      this.endShuttle();
    } else {
      this.startShuttle(current, index - 1);
    }
  }

  private startShuttle(dir: -1 | 1, index: number): void {
    const video = this.video;
    if (!video) {
      return;
    }
    const rate = SCAN_RATES[index];
    this.endShuttle(false);
    this.shuttleDir.set(dir);
    this.shuttleRate.set(rate);
    this.chrome.set(true);
    if (dir > 0) {
      // Forward scan is a real playback rate: smooth, with audio, and the
      // element itself stops at the live edge.
      video.playbackRate = rate;
      this.paused.set(false);
      if (video.paused) {
        void video.play().catch(() => undefined);
      }
    } else {
      // No engine decodes backwards: pause and step back in slices.
      video.pause();
      this.stepTimer = setInterval(() => this.reverseStep(), STEP_MS);
    }
  }

  private reverseStep(): void {
    const video = this.video;
    if (!video) {
      return;
    }
    const step = (this.shuttleRate() * STEP_MS) / 1000;
    const target = this.clamp(video.currentTime - step, true);
    video.currentTime = target;
    this.current.set(target);
    if (target <= this.seekStart() + 0.05) {
      // Hit the start of the recording (or the oldest buffered live frame).
      this.endShuttle();
    }
  }

  /** Release the key: Tivo resumes normal playback from where the scan ended. */
  private endShuttle(resume = true): void {
    const dir = this.shuttleDir();
    this.shuttleDir.set(0);
    this.shuttleRate.set(1);
    if (this.stepTimer) {
      clearInterval(this.stepTimer);
      this.stepTimer = null;
    }
    const video = this.video;
    if (!video) {
      return;
    }
    if (dir > 0) {
      video.playbackRate = 1;
    }
    if (!resume) {
      return;
    }
    void video.play().catch(() => undefined);
  }

  private clamp(time: number, backwards = false): number {
    const video = this.video;
    const start = this.seekStart();
    let end = this.seekEnd() || this.duration();
    if (this.live && end > 0) {
      // Stay a beat behind the live edge so the player never asks for a
      // segment the server has not published yet.
      end = Math.max(start, end - 1);
    }
    let next = time;
    if (backwards || next < start) {
      next = Math.max(start, next);
    }
    if (end > 0 && next > end) {
      next = end;
    }
    if (!Number.isFinite(next) && video) {
      return video.currentTime;
    }
    return next;
  }

  private clearChromeTimer(): void {
    if (this.chromeTimer) {
      clearTimeout(this.chromeTimer);
      this.chromeTimer = null;
    }
  }

  // ---- feedback --------------------------------------------------------

  private showFlash(kind: 'play' | 'pause'): void {
    this.flash.set(kind);
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
    }
    this.flashTimer = setTimeout(() => {
      this.flash.set(null);
      this.flashTimer = null;
    }, FLASH_MS);
  }
}
