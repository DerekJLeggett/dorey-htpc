import { Component, ElementRef, Input, ViewChild, AfterViewInit, OnDestroy, ChangeDetectionStrategy } from '@angular/core';

@Component({
  selector: 'app-equalizer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  template: `<canvas #eqCanvas width="600" height="60" style="width:100%;height:60px;display:block;"></canvas>`
})
export class EqualizerComponent implements AfterViewInit, OnDestroy {
  @ViewChild('eqCanvas') eqCanvas!: ElementRef<HTMLCanvasElement>;
  @Input() audioElement?: HTMLAudioElement;
  private ctx?: CanvasRenderingContext2D;
  private audioCtx?: AudioContext;
  private analyser?: AnalyserNode;
  private animationId?: number;
  private wired = false;
  private unreadableNoted = false;
  private onPlaying = () => {
    this.setupEqualizer();
    this.startLoop();
  };
  /** Paused/stopped/ended: stop the frame loop and leave ONE flat frame. */
  private onStopped = () => {
    this.stopLoop();
    this.renderFrame();
  };

  ngAfterViewInit() {
    if (!this.audioElement) {
      return;
    }
    this.ctx = this.eqCanvas.nativeElement.getContext('2d')!;
    // WebAudio permanently reroutes the element's output through the
    // graph, and in the WebKitGTK webview a graph created before a user
    // gesture (suspended context) — or a second graph on an already
    // connected element (page revisit) — silently kills live playback
    // after a couple of seconds. So the graph is bound lazily, on the
    // first real playback event, inside the user-gesture task chain; the
    // canvas renders flat bars until then. Playback itself must NEVER
    // depend on this component: any failure just disables the visual.
    this.audioElement.addEventListener('playing', this.onPlaying);
    this.audioElement.addEventListener('pause', this.onStopped);
    this.audioElement.addEventListener('ended', this.onStopped);
    this.audioElement.addEventListener('emptied', this.onStopped);
    // Idle: one flat frame, no timer. A canvas that redraws inside a
    // requestAnimationFrame loop forever keeps a full-width layer dirty on
    // every frame, which on a 10-foot 1080p kiosk (GPU raster behind GL
    // compositing, or a software compositor) costs a large slice of a core
    // for a picture that is not moving (bench 2026-10-29, Pi 4B: the radio
    // page held ~60% of a core while paused).
    this.renderFrame();
  }

  private setupEqualizer() {
    if (this.wired || !this.audioElement) {
      return;
    }
    // Media the app cannot read CORS-cleanly (a podcast enclosure served from
    // its own host, with no Access-Control-Allow-Origin) yields ZEROES from
    // createMediaElementSource, and the source node takes over the element's
    // output — so a perfectly "playing" episode (currentTime advancing) is
    // SILENT. Verified on the bench with an endpoint peak meter: the routed
    // element measured -77 dBFS on the speakers while the same mp3 loaded
    // into a plain element measured 0.07-0.62. Such media stays DIRECT; the
    // canvas just sits flat. Re-checked per playback event, so an episode
    // that later streams from the on-device cache (blob:, same-origin) still
    // gets its visualizer.
    if (!this.samplesReadable(this.audioElement)) {
      if (!this.unreadableNoted) {
        this.unreadableNoted = true;
        console.info(
          '[equalizer] cross-origin media without CORS — visualizer off so playback stays audible:',
          this.audioElement.currentSrc || this.audioElement.src,
        );
      }
      return;
    }
    this.wired = true;
    try {
      this.audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const source = this.audioCtx.createMediaElementSource(this.audioElement);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256; // More columns
      source.connect(this.analyser);
      this.analyser.connect(this.audioCtx.destination);
      // A suspended context swallows everything the element plays.
      void this.audioCtx.resume();
    } catch (err) {
      // Already-connected element (page revisit) or no WebAudio: drop the
      // visualizer — the element keeps playing straight to the speakers.
      console.warn('[equalizer] disabled (audio stays direct):', err);
      this.analyser = undefined;
      void this.audioCtx?.close().catch(() => undefined);
      this.audioCtx = undefined;
    }
  }

  ngOnDestroy() {
    this.audioElement?.removeEventListener('playing', this.onPlaying);
    this.audioElement?.removeEventListener('pause', this.onStopped);
    this.audioElement?.removeEventListener('ended', this.onStopped);
    this.audioElement?.removeEventListener('emptied', this.onStopped);
    this.stopLoop();
    // contexts are a finite browser resource; leaking one per page visit
    // eventually suspends them all — taking the routed element with it.
    void this.audioCtx?.close().catch(() => undefined);
    this.audioCtx = undefined;
    this.analyser = undefined;
    this.wired = false;
    this.unreadableNoted = false;
  }

  /**
   * True when Web Audio can actually READ this element's samples. Only
   * CORS-same-origin media (blob:/data: sources, same-origin URLs, or a load
   * made with an explicit `crossorigin` attribute) can be metered; anything
   * else would be routed into the graph as silence.
   */
  private samplesReadable(el: HTMLAudioElement): boolean {
    if (el.crossOrigin) {
      return true;
    }
    const src = (el.currentSrc || el.src || '').trim();
    if (!src) {
      return false;
    }
    if (/^(blob:|data:|filesystem:)/i.test(src)) {
      return true;
    }
    try {
      return new URL(src, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }

  private stopLoop() {
    if (this.animationId !== undefined) {
      cancelAnimationFrame(this.animationId);
      this.animationId = undefined;
    }
  }

  private startLoop() {
    if (this.animationId === undefined) {
      this.draw();
    }
  }

  /** One frame per animation callback, only while the element is playing. */
  draw() {
    this.renderFrame();
    this.animationId = requestAnimationFrame(() => this.draw());
  }

  private renderFrame() {
    if (!this.ctx) return;
    const width = this.eqCanvas.nativeElement.width;
    const height = this.eqCanvas.nativeElement.height;
    this.ctx.clearRect(0, 0, width, height);
    let dataArray: Uint8Array<ArrayBuffer> | null = null;
    let binCount = 96;
    if (this.analyser) {
      binCount = this.analyser.frequencyBinCount;
      dataArray = new Uint8Array(binCount);
      this.analyser.getByteFrequencyData(dataArray);
    }
    const barWidth = Math.max(2, width / binCount - 1); // Narrower bars, 1px gap
    for (let i = 0; i < binCount; i++) {
      const level = dataArray ? dataArray[i] / 255 : 0.04;
      const barHeight = level * height;
      // Rainbow color spectrum
      const percent = i / binCount;
      const color = this.getRainbowColor(percent);
      this.ctx.fillStyle = color;
      this.ctx.fillRect(i * (barWidth + 1), height - barHeight, barWidth, barHeight);
    }
  }


  getRainbowColor(percent: number): string {
    // HSV rainbow: h = 0-360, s = 100%, v = 100%
    const h = percent * 360;
    return this.hsvToRgb(h, 1, 1);
  }

  hsvToRgb(h: number, s: number, v: number): string {
    let c = v * s;
    let x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    let m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; b = 0; }
    else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; }
    else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; }
    else { r = c; g = 0; b = x; }
    r = Math.round((r + m) * 255);
    g = Math.round((g + m) * 255);
    b = Math.round((b + m) * 255);
    return `rgb(${r},${g},${b})`;
  }

  interpolateColor(color1: string, color2: string, t: number): string {
    // Parse hex colors
    const c1 = color1.startsWith('#') ? color1.slice(1) : color1;
    const c2 = color2.startsWith('#') ? color2.slice(1) : color2;
    const r1 = parseInt(c1.substring(0, 2), 16);
    const g1 = parseInt(c1.substring(2, 4), 16);
    const b1 = parseInt(c1.substring(4, 6), 16);
    const r2 = parseInt(c2.substring(0, 2), 16);
    const g2 = parseInt(c2.substring(2, 4), 16);
    const b2 = parseInt(c2.substring(4, 6), 16);
    const r = Math.round(r1 + (r2 - r1) * t);
    const g = Math.round(g1 + (g2 - g1) * t);
    const b = Math.round(b1 + (b2 - b1) * t);
    return `rgb(${r},${g},${b})`;
  }

}
