import { Injectable, inject, signal } from '@angular/core';
import { ViewingService } from './viewing.service';

interface Session {
  title: string;
  kind: 'Music' | 'Radio' | 'Recording';
  media: HTMLMediaElement;
  recording?: { id: string; profile: number };
}

/** Playback outside the lifetime of a routed view. Never retain the view's event handlers. */
@Injectable({providedIn: 'root'})
export class MediaDockService {
  private readonly viewing = inject(ViewingService);
  readonly session = signal<Session | null>(null);
  readonly error = signal('');
  readonly playing = signal(false);
  readonly time = signal(0);
  readonly duration = signal(0);
  private events?: AbortController;

  carry(source: HTMLMediaElement | null, kind: Session['kind'], title: string, recording?: Session['recording'], allowPaused = false): boolean {
    const url = source?.currentSrc || source?.src;
    if (!source || !url || (source.paused && !allowPaused) || source.ended || source.error || !/^https?:/i.test(url)) return false;
    this.stop();
    const paused = source.paused;
    source.pause();
    const media = document.createElement(kind === 'Recording' ? 'video' : 'audio');
    media.setAttribute('playsinline', '');
    media.volume = source.volume;
    media.muted = source.muted;
    media.playbackRate = source.playbackRate;
    const start = kind === 'Radio' ? 0 : source.currentTime;
    this.session.set({media, title, kind, recording});
    this.time.set(start);
    this.duration.set(0);
    this.events = new AbortController();
    const options = { signal: this.events.signal };
    media.addEventListener('loadedmetadata', () => {
      if (start && start < media.duration) media.currentTime = start;
    }, options);
    media.addEventListener('durationchange', () => this.duration.set(Number.isFinite(media.duration) ? media.duration : 0), options);
    media.addEventListener('timeupdate', () => {
      this.time.set(media.currentTime);
      if (!media.paused) this.checkpoint(false);
    }, options);
    media.addEventListener('playing', () => { this.error.set(''); this.playing.set(true); }, options);
    media.addEventListener('pause', () => { this.playing.set(false); this.checkpoint(true); }, options);
    media.addEventListener('ended', () => this.stop(), options);
    media.addEventListener('error', () => this.error.set('Playback failed. Try again.'), options);
    media.src = url;
    if (!paused) this.toggle();
    return true;
  }

  private checkpoint(flush: boolean): void {
    const item = this.session();
    if (!item?.recording || !item.media.currentTime) return;
    const {id, profile} = item.recording;
    this.viewing.remember(id, item.media.currentTime, this.duration(), item.media.ended, profile, flush);
  }

  toggle(): void {
    const media = this.session()?.media;
    if (!media) return;
    if (!media.paused) return media.pause();
    if (media.error) media.load();
    void media.play().catch(() => {
      if (this.session()?.media === media) this.error.set('Press play to resume');
    });
  }

  stop(): void {
    const media = this.session()?.media;
    if (!media) return;
    if (!media.paused || media.ended) this.checkpoint(true);
    this.events?.abort();
    media.pause();
    media.removeAttribute('src');
    media.load();
    media.remove();
    this.session.set(null);
    this.playing.set(false);
    this.error.set('');
  }
}
