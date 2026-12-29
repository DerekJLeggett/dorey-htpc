import { Component, computed, effect, ElementRef, inject, input, signal, viewChild } from '@angular/core';
import { MediaDockService } from '../services/media-dock.service';
import { PodcastPlayerService } from '../services/podcast-player.service';
import { ProfileService } from '../services/profile.service';

@Component({
  selector: 'app-media-dock',
  standalone: true,
  host: {'[class.active]': '!!dock.session() || !!episode()'},
  templateUrl: './media-dock.html',
  styleUrl: './media-dock.css'
})
export class MediaDock {
  readonly route = input.required<string>();
  readonly dock = inject(MediaDockService);
  readonly podcast = inject(PodcastPlayerService);
  readonly profile = inject(ProfileService).activeProfileId;
  readonly episode = computed(() => this.route().startsWith('/podcasts') ? null : this.podcast.nowPlaying());
  readonly stage = viewChild<ElementRef<HTMLElement>>('stage');
  readonly large = signal(false);
  readonly duration = computed(() => this.dock.session() ? this.dock.duration() : this.podcast.duration());
  readonly position = computed(() => this.dock.session() ? this.dock.time() : this.podcast.currentTime());
  readonly playing = computed(() => this.dock.session() ? this.dock.playing() : this.podcast.playing());
  readonly video = computed(() => this.dock.session()?.kind === 'Recording' || (!!this.episode() && this.podcast.isVideo()));

  constructor() {
    let owner = this.profile();
    effect(() => {
      if (owner !== this.profile()) {
        owner = this.profile();
        this.stop();
      }
    });
    effect(() => {
      const session = this.dock.session();
      if (!session && !this.episode()) this.large.set(false);
      const host = this.stage()?.nativeElement;
      if (!host) return;
      if (session && session.media.parentNode !== host) host.replaceChildren(session.media);
      else if (!session && this.episode() && this.video()) this.podcast.attachVideoHost(host);
    });
    effect(() => {
      if (this.podcast.playing()) this.dock.stop();
    });
  }

  get media(): HTMLMediaElement | null {
    return this.dock.session()?.media ?? this.podcast.element;
  }

  speed(rate: number): void {
    if (this.media) this.media.playbackRate = rate;
  }

  volume(level: number): void {
    if (!this.media) return;
    this.media.muted = false;
    this.media.volume = level;
  }

  seek(to: number): void {
    const seconds = Math.max(0, Math.min(this.duration(), to));
    const item = this.dock.session();
    if (item) item.media.currentTime = seconds;
    else this.podcast.seek(seconds);
  }

  stamp(seconds: number): string {
    return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  }

  stop(): void {
    this.dock.stop();
    if (this.podcast.nowPlaying()) this.podcast.stop();
    this.large.set(false);
  }
}
