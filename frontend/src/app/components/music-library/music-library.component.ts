import { MediaDockService } from '../../services/media-dock.service';
import { noteListen } from '../../services/recent-listens.util';
import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';

import { EqualizerComponent } from '../equalizer/equalizer.component';
import { VideoControlsComponent } from '../video-controls/video-controls.component';
import { SectionHeroComponent } from '../section-hero/section-hero.component';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { ArtistInfo, ArtistInfoService } from '../../services/artist-info.service';
import {
  ArtistGroup,
  LyricLine,
  activeLyricIndex,
  artistKey,
  groupByArtist,
} from '../../services/music-groups.util';
import { TrackLyricsService } from '../../services/track-lyrics.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { isLanClient } from '../../services/platform-info';
import {
  MusicOrganizeReport,
  MusicPlaylist,
  MusicScanReport,
  MusicLyrics,
  MusicTrack,
  NativeMediaService,
} from '../../services/native-media.service';

/**
 * The MUSIC library — songs, not recordings.
 *
 * Every radio capture (HD Radio tuner or an internet stream) carries the
 * station's now-playing metadata while it records; the shell cuts the capture
 * into one tagged file per song (`Music/<Artist>/<Title>.m4a`) and indexes it
 * in `music_tracks`. This page is that index: a song is listed once however
 * often it was heard (`heardCount`), which is what makes it a music library
 * rather than a second recording list.
 *
 * TV recordings stay on /iptv/recordings — a different table, a different
 * page, on purpose.
 */
@Component({
  selector: 'app-music-library',
  standalone: true,
  imports: [CommonModule, SectionHeroComponent, EqualizerComponent, ProxiedArtworkDirective, VideoControlsComponent],
  templateUrl: './music-library.component.html',
  styleUrls: ['./music-library.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MusicLibraryComponent implements OnInit, OnDestroy {
  private readonly native = inject(NativeMediaService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  /** No shell behind this page: there are no captures to cut songs out of. */
  protected readonly shellless = !this.native.available;
  private readonly bridge = inject(NativeBridgeService);
  private readonly artistInfo = inject(ArtistInfoService);
  private readonly lyricsService = inject(TrackLyricsService);

  /** Artist drilled into (key), null = the artist grid. */
  readonly selectedArtist = signal<string | null>(null);
  /** Albums iTunes supplied for songs whose tags carry none (by track id). */
  readonly lookedUpAlbums = signal<Record<string, string>>({});
  /** Artwork URLs returned with album lookups; the artwork proxy saves the images on disk. */
  readonly lookedUpArtwork = signal<Record<string, string>>({});
  readonly artistImages = signal<Record<string, string>>({});
  readonly info = signal<ArtistInfo | null>(null);
  readonly lyrics = signal<LyricLine[]>([]);
  readonly storedLyrics = signal<MusicLyrics | null>(null);
  /** The on-demand "what is this song about" press, and its own sentence. */
  readonly lyricsBusy = signal(false);
  readonly lyricsNote = signal<string | null>(null);
  /** Per-row "what is this song about", available without playing the song. */
  readonly aboutFor = signal<string | null>(null);
  readonly aboutLyrics = signal<MusicLyrics | null>(null);
  readonly aboutBusy = signal(false);
  readonly aboutNote = signal<string | null>(null);
  readonly lyricIndex = signal(-1);
  readonly audioEl = signal<HTMLAudioElement | null>(null);
  private lookedUp = new Set<string>();

  readonly groups = computed<ArtistGroup[]>(() => {
    const albums = this.lookedUpAlbums();
    return groupByArtist(this.filtered(), (t) => t.album || albums[t.id]);
  });

  readonly shownArtist = computed(() => {
    const key = this.selectedArtist();
    return key === null ? null : this.groups().find((g) => g.key === key) ?? null;
  });

  readonly playlists = signal<MusicPlaylist[]>([]);
  /** 'library' = artists/albums, 'playlists' = Favorites + user playlists. */
  readonly view = signal<'library' | 'playlists'>('library');
  readonly openPlaylistId = signal<string | null>(null);
  /** Playlist the current song was started from; null = the artist's songs. */
  readonly playContext = signal<string | null>(null);
  /** Track id whose "add to playlist" menu is open. */
  readonly pickerFor = signal<string | null>(null);
  readonly newPlaylistName = signal('');

  readonly favoriteIds = computed(
    () => new Set(this.playlists().find((p) => p.id === 'favorites')?.trackIds ?? []),
  );

  readonly openPlaylist = computed(() => {
    const id = this.openPlaylistId();
    return id === null ? null : this.playlists().find((p) => p.id === id) ?? null;
  });

  playlistTracks(playlist: MusicPlaylist): MusicTrack[] {
    const byId = new Map(this.tracks().map((t) => [t.id, t]));
    return playlist.trackIds.map((id) => byId.get(id)).filter((t): t is MusicTrack => !!t);
  }

  /** Next/previous and auto-advance walk the playing artist's songs in shown order. */
  readonly queue = computed(() => {
    const t = this.nowPlaying();
    if (!t) return [];
    const ctx = this.playContext();
    const pl = ctx ? this.playlists().find((p) => p.id === ctx) : null;
    if (pl) {
      const list = this.playlistTracks(pl);
      if (list.some((x) => x.id === t.id)) return list;
    }
    const g = this.groups().find((x) => x.key === artistKey(t.artist));
    return g ? g.albums.flatMap((a) => a.tracks) : [t];
  });

  readonly tracks = signal<MusicTrack[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  /** Last "Scan radio captures" answer, shown under the button. */
  readonly scanNote = signal<string | null>(null);
  readonly scanning = signal(false);
  readonly search = signal('');
  /** Song currently loaded in the player (null = nothing playing). */
  readonly activeId = signal<string | null>(null);
  readonly playbackUrl = signal<string | null>(null);
  readonly playing = signal(false);

  readonly nowPlaying = computed(() => {
    const id = this.activeId();
    return id ? this.tracks().find((t) => t.id === id) ?? null : null;
  });

  readonly filtered = computed(() => {
    const needle = this.search().trim().toLowerCase();
    const rows = this.tracks();
    if (!needle) {
      return rows;
    }
    return rows.filter((t) =>
      `${t.title} ${t.artist} ${t.album ?? ''} ${t.station ?? ''}`
        .toLowerCase()
        .includes(needle),
    );
  });

  readonly artistCount = computed(
    () => groupByArtist(this.tracks()).length,
  );

  readonly totalMinutes = computed(() => {
    const seconds = this.tracks().reduce((sum, t) => sum + Math.max(0, t.durationSeconds), 0);
    return Math.round(seconds / 60);
  });

  private unlisten: (() => void) | null = null;
  /** A song the shell asked for while this page was ALREADY open. */
  private windowPlayRequest: ((event: Event) => void) | null = null;
  /** Bumped on refresh/destroy so an older artwork warm pass stops. */
  private warmSeq = 0;

  ngOnInit(): void {
    void this.refresh().then(() => this.playRequested());
    void this.listenLibrary();
    if (typeof window !== 'undefined') {
      this.windowPlayRequest = (event: Event) => {
        const id = String(
          (event as CustomEvent<{ trackId?: string }>).detail?.trackId ?? '',
        ).trim();
        const track = id ? this.tracks().find((t) => t.id === id) : null;
        if (track) {
          void this.play(track);
        }
      };
      window.addEventListener('music-play-request', this.windowPlayRequest);
    }
  }

  /**
   * `?play=<trackId>` is how the shell (and an MCP tool) puts ONE song on the
   * screen. The id rides the URL because this page is lazy-loaded — an event
   * fired while the route was still loading would be missed — and the query is
   * cleaned afterwards so a reload starts on the library rather than replaying
   * a song somebody asked for once.
   */
  private async playRequested(): Promise<void> {
    const id = this.route.snapshot.queryParamMap.get('play');
    if (!id) {
      return;
    }
    const track = this.tracks().find((t) => t.id === id);
    if (track) {
      await this.play(track);
    }
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { play: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  readonly dock = inject(MediaDockService);

  ngOnDestroy(): void {
    this.dock.carry(this.audioEl(), 'Music', this.nowPlaying()?.title || 'Music');
    this.warmSeq++;
    this.unlisten?.();
    this.unlisten = null;
    if (this.windowPlayRequest) {
      window.removeEventListener('music-play-request', this.windowPlayRequest);
      this.windowPlayRequest = null;
    }
  }

  /** Read the library. A plain browser has no shell and no files: empty. */
  async refresh(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const [rows, lists] = await Promise.all([
        this.native.musicTracks(),
        this.native.musicPlaylists().catch(() => [] as MusicPlaylist[]),
      ]);
      this.tracks.set(rows);
      this.playlists.set(lists);
      // The artist grid draws artwork on its first paint; a lookup only ran
      // when an artist or song was clicked, so every tile stayed the ♫
      // placeholder until then. Warm one lookup per artist that has no art.
      void this.warmArtistArtwork(rows);
      // A song can disappear (the file was deleted outside the app): never
      // leave the player pointing at it.
      const active = this.activeId();
      if (active && !rows.some((t) => t.id === active)) {
        this.stop();
      }
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not read the music library.');
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Cut any finished radio capture that still has songs waiting. The shell
   * does the same sweep every five minutes; this is the impatient button, so
   * it says what happened instead of silently reloading.
   */
  async scan(): Promise<void> {
    if (this.scanning()) {
      return;
    }
    this.scanning.set(true);
    this.scanNote.set(null);
    try {
      const report: MusicScanReport | null = await this.native.musicScan();
      if (!report) {
        this.scanNote.set('Scanning needs the desktop app.');
        return;
      }
      this.scanNote.set(this.describeScan(report));
      await this.refresh();
    } catch (e) {
      this.scanNote.set(e instanceof Error ? e.message : 'The scan failed.');
    } finally {
      this.scanning.set(false);
    }
  }

  /** Deleting songs is a desktop action; the gateway refuses it for LAN tabs. */
  readonly lanClient = isLanClient();
  /** Preview of the cleanup (commercials, duplicates, missing files); null until requested. */
  readonly organizePreview = signal<MusicOrganizeReport | null>(null);
  readonly organizing = signal(false);

  readonly organizeCount = computed(() => {
    const r = this.organizePreview();
    return r ? r.commercials.length + r.duplicates.length + r.missing.length : 0;
  });

  /** Two-press flow: the first press only lists what would go. */
  async organizePreviewRun(): Promise<void> {
    if (this.organizing()) return;
    this.organizing.set(true);
    this.scanNote.set(null);
    try {
      const report = await this.native.musicOrganize(true);
      if (!report) {
        this.scanNote.set('Organizing needs the desktop app.');
        return;
      }
      this.organizePreview.set(report);
      if (!report.commercials.length && !report.duplicates.length && !report.missing.length) {
        this.scanNote.set(`Nothing to clean — ${report.scanned} songs look fine.`);
        this.organizePreview.set(null);
      }
    } catch (e) {
      this.scanNote.set(e instanceof Error ? e.message : 'The survey failed.');
    } finally {
      this.organizing.set(false);
    }
  }

  async organizeApply(): Promise<void> {
    if (this.organizing()) return;
    this.organizing.set(true);
    try {
      const report = await this.native.musicOrganize(false);
      this.organizePreview.set(null);
      if (report) {
        const mb = (report.bytesFreed / 1_048_576).toFixed(1);
        this.scanNote.set(`Cleaned ${report.removed} song(s), freed ${mb} MB.`);
      }
      await this.refresh();
    } catch (e) {
      this.scanNote.set(e instanceof Error ? e.message : 'The cleanup failed.');
    } finally {
      this.organizing.set(false);
    }
  }

  organizeCancel(): void {
    this.organizePreview.set(null);
  }

  /**
   * The recording a song was cut out of, when it was cut out of one.
   *
   * `source_capture` is written by the sweep and left null by the listen path,
   * so this is the ONLY thing that tells a recorded song from one heard live —
   * the library holds both and, without it, they read identically.
   */
  captureLabel(track: MusicTrack): string | null {
    const path = track.sourceCapture?.trim();
    if (!path) return null;
    const name = path.split(/[\\/]/).pop() ?? path;
    return name.replace(/\.[^.]+$/, '');
  }

  private describeScan(report: MusicScanReport): string {
    if (report.failed > 0) {
      return `Could not cut ${report.failed} capture(s)${report.error ? `: ${report.error}` : ''}.`;
    }
    if (report.tracks > 0) {
      const dup = report.duplicates > 0 ? `, ${report.duplicates} already in the library` : '';
      return `Added ${report.tracks} song${report.tracks === 1 ? '' : 's'}${dup}.`;
    }
    if (report.duplicates > 0) {
      return `${report.duplicates} song${report.duplicates === 1 ? ' was' : 's were'} already in the library.`;
    }
    if (report.captures === 0) {
      // "Nothing found" and "nothing to look at" are different answers, and the
      // second is the one a person pressing this on a box that has recorded no
      // radio needs: the library was filled by LISTENING, which needs no
      // capture at all.
      return 'There is no radio capture on disk with a now-playing timeline, so there was nothing to cut — listening to a station already fills this library, and a RECORDED one yields songs only when the station sends titles (HD Radio, or a stream that carries them). Analog FM sends none while it is recording.';
    }
    if (report.pending > 0) {
      return 'Nothing new yet — a capture still recording is cut once it ends.';
    }
    return 'No radio capture with broadcast metadata to cut.';
  }

  async toggleFavorite(track: MusicTrack): Promise<void> {
    await this.setMembership('favorites', track.id, !this.favoriteIds().has(track.id));
  }

  isInPlaylist(playlist: MusicPlaylist, track: MusicTrack): boolean {
    return playlist.trackIds.includes(track.id);
  }

  togglePicker(track: MusicTrack): void {
    this.newPlaylistName.set('');
    this.pickerFor.update((id) => (id === track.id ? null : track.id));
  }

  async togglePlaylistMember(playlist: MusicPlaylist, track: MusicTrack): Promise<void> {
    await this.setMembership(playlist.id, track.id, !this.isInPlaylist(playlist, track));
  }

  /** Create a playlist, optionally seeding it with the song whose menu is open. */
  async createPlaylist(seed?: MusicTrack): Promise<void> {
    const name = this.newPlaylistName().trim();
    if (!name) return;
    try {
      const id = await this.native.musicPlaylistCreate(name);
      if (!id) {
        this.error.set('Could not create the playlist.');
        return;
      }
      this.newPlaylistName.set('');
      if (seed) await this.native.musicPlaylistTrackSet(id, seed.id, true);
      await this.reloadPlaylists();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not create the playlist.');
    }
  }

  async deletePlaylist(playlist: MusicPlaylist): Promise<void> {
    if (playlist.id === 'favorites') return;
    try {
      await this.native.musicPlaylistDelete(playlist.id);
      if (this.openPlaylistId() === playlist.id) this.openPlaylistId.set(null);
      await this.reloadPlaylists();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not delete the playlist.');
    }
  }

  async removeFromPlaylist(playlist: MusicPlaylist, track: MusicTrack): Promise<void> {
    await this.setMembership(playlist.id, track.id, false);
  }

  async playFromArtist(track: MusicTrack): Promise<void> {
    this.playContext.set(null);
    await this.play(track);
  }

  /** Play a song as part of a playlist so next/auto-advance stay inside it. */
  async playFrom(playlist: MusicPlaylist, track: MusicTrack): Promise<void> {
    this.playContext.set(playlist.id);
    await this.play(track);
  }

  private async setMembership(playlistId: string, trackId: string, on: boolean): Promise<void> {
    try {
      await this.native.musicPlaylistTrackSet(playlistId, trackId, on);
      await this.reloadPlaylists();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : 'Could not update the playlist.');
    }
  }

  private async reloadPlaylists(): Promise<void> {
    this.playlists.set(await this.native.musicPlaylists());
  }

  /** Load one song into the player (asset protocol / LAN gateway). */
  async play(track: MusicTrack): Promise<void> {
    this.error.set(null);
    const url = await this.bridge.absoluteFileUrl(track.filePath);
    if (!url) {
      this.error.set('Cannot play that song — its file is not reachable from this window.');
      return;
    }
    this.activeId.set(track.id);
    this.playbackUrl.set(url);
    this.lyrics.set([]);
    this.storedLyrics.set(null);
    this.lyricIndex.set(-1);
    this.info.set(null);
    void this.loadDetails(track);
  }

  stop(): void {
    this.playbackUrl.set(null);
    this.activeId.set(null);
    this.playContext.set(null);
    this.playing.set(false);
    this.audioEl.set(null);
    this.info.set(null);
    this.lyrics.set([]);
    this.storedLyrics.set(null);
  }

  openArtist(group: ArtistGroup): void {
    this.selectedArtist.set(group.key);
    for (const track of group.albums.flatMap((a) => a.tracks)) {
      void this.lookupTrackInfo(track, group.key);
    }
  }

  /**
   * Fill the artist tiles' artwork before the user opens an artist.
   *
   * One lookup per artist that has no artwork yet: it tries the artist's
   * songs in order and stops once a song cover or artist photo arrives, so
   * the grid fills without waiting for every track. Opening the artist still
   * looks up the remaining songs for their album covers. Ad tags are skipped
   * (they are not songs and would waste a catalog request on a station name).
   */
  private async warmArtistArtwork(rows: MusicTrack[]): Promise<void> {
    const seq = ++this.warmSeq;
    const albums = this.lookedUpAlbums();
    const groups = groupByArtist(rows, (t) => t.album || albums[t.id]);
    for (const group of groups) {
      if (seq !== this.warmSeq) {
        return;
      }
      if (this.artistArtwork(group)) {
        continue;
      }
      for (const album of group.albums) {
        for (const track of album.tracks) {
          if (seq !== this.warmSeq) {
            return;
          }
          if (track.adTag) {
            continue;
          }
          await this.lookupTrackInfo(track, group.key);
          if (seq !== this.warmSeq || this.artistArtwork(group)) {
            break;
          }
        }
        if (seq !== this.warmSeq || this.artistArtwork(group)) {
          break;
        }
      }
    }
  }

  albumArtwork(album: { tracks: MusicTrack[] }): string | null {
    const artwork = this.lookedUpArtwork();
    return album.tracks
      .map((track) => artwork[track.id] ?? track.artworkUrl)
      .find(Boolean) ?? null;
  }

  artistArtwork(group: ArtistGroup): string | null {
    const images = this.artistImages();
    return images[group.key] ?? this.albumArtwork({ tracks: group.albums.flatMap((a) => a.tracks) });
  }

  back(): void {
    this.selectedArtist.set(null);
  }

  step(delta: number): void {
    const q = this.queue();
    const i = q.findIndex((t) => t.id === this.activeId());
    const next = q[i + delta];
    if (next) {
      void this.play(next);
    }
  }

  onEnded(audio: HTMLAudioElement): void {
    this.onPlaybackState(audio);
    const q = this.queue();
    if (q.findIndex((t) => t.id === this.activeId()) < q.length - 1) {
      this.step(1);
    }
  }

  onTimeUpdate(audio: HTMLAudioElement): void {
    const lines = this.lyrics();
    if (lines.length && lines[0].at !== null) {
      this.lyricIndex.set(activeLyricIndex(lines, audio.currentTime));
    }
  }

  onPlaybackState(audio: HTMLAudioElement): void {
    this.audioEl.set(audio);
    const track = this.nowPlaying();
    if (track && !audio.paused && !this.playing()) noteListen('music', track.id, track.title, track.artist);
    this.playing.set(!audio.paused);
  }

  /** Enrich album grouping and artwork for a song when its artist is opened. */
  private async lookupTrackInfo(track: MusicTrack, key: string): Promise<void> {
    if (this.lookedUp.has(track.id) || (track.album && track.artworkUrl)) return;
    this.lookedUp.add(track.id);
    try {
      const found = await this.artistInfo.lookup(track.title, track.artist);
      const album = track.album || found.album || null;
      const artworkUrl = track.artworkUrl || found.songArtwork || null;
      if (found.album && !track.album) {
        this.lookedUpAlbums.update((m) => ({ ...m, [track.id]: found.album! }));
      }
      if (found.songArtwork) {
        this.lookedUpArtwork.update((m) => ({ ...m, [track.id]: found.songArtwork! }));
      }
      if (found.artistImage) {
        this.artistImages.update((m) => ({ ...m, [key]: found.artistImage! }));
      }
      if ((!track.album && album) || (!track.artworkUrl && artworkUrl)) {
        await this.native.musicTrackMetadataSet(track.id, album, artworkUrl);
        this.tracks.update((rows) =>
          rows.map((row) =>
            row.id === track.id
              ? { ...row, album, artworkUrl }
              : row,
          ),
        );
      }
    } catch {
      /* Catalog and persistence failures leave embedded tags and cached images usable. */
    }
  }

  /**
   * Ask for THIS song's description now, rather than waiting for the worker.
   *
   * The worker's queue is one track per five-minute pass, which is invisible
   * from here: a song with no row looked identical to one whose analysis was
   * merely hours away, and a song whose attempt failed said nothing for six
   * hours. The press answers from the stored row, so "no lyrics detected" and
   * the shell's own failure sentence both land on the page.
   */
  async analyseSong(track: MusicTrack | null): Promise<void> {
    if (!track || this.lyricsBusy()) return;
    this.lyricsBusy.set(true);
    this.lyricsNote.set(null);
    try {
      const row = await this.native.musicLyricsRun(track.id);
      if (this.activeId() !== track.id) return;
      this.storedLyrics.set(row);
      if (!row) {
        this.lyricsNote.set('this build cannot analyse a song');
      } else if (row.state === 'failed') {
        this.lyricsNote.set(row.error ?? 'the analysis failed — try again later');
      }
    } finally {
      this.lyricsBusy.set(false);
    }
  }

  /**
   * Open a song's own "what is this song about" panel, without playing it.
   *
   * The now-playing panel offers this for the song actually playing, which left
   * every OTHER recorded song in the library without the option; a row's own
   * press reads the SAME stored row and shows it in place.
   */
  async toggleAbout(track: MusicTrack): Promise<void> {
    if (this.aboutFor() === track.id) {
      this.aboutFor.set(null);
      return;
    }
    this.aboutFor.set(track.id);
    this.aboutLyrics.set(null);
    this.aboutNote.set(null);
    const row = await this.native.musicLyrics(track.id);
    if (this.aboutFor() === track.id) {
      this.aboutLyrics.set(row);
    }
  }

  /** Ask for THIS row's description now, rather than waiting for the worker. */
  async analyseAbout(track: MusicTrack): Promise<void> {
    if (this.aboutBusy()) return;
    this.aboutBusy.set(true);
    this.aboutNote.set(null);
    try {
      const row = await this.native.musicLyricsRun(track.id);
      if (this.aboutFor() !== track.id) return;
      this.aboutLyrics.set(row);
      if (!row) {
        this.aboutNote.set('this build cannot analyse a song');
      } else if (row.state === 'failed') {
        this.aboutNote.set(row.error ?? 'the analysis failed — try again later');
      }
    } catch (e) {
      this.aboutNote.set(
        e instanceof Error ? e.message : 'the analysis failed — try again later',
      );
    } finally {
      this.aboutBusy.set(false);
    }
  }

  private async loadStoredLyrics(track: MusicTrack): Promise<void> {
    const stored = await this.native.musicLyrics(track.id);
    if (this.activeId() === track.id) this.storedLyrics.set(stored);
  }

  private async loadDetails(track: MusicTrack): Promise<void> {
    const [info, lyrics] = await Promise.all([
      this.artistInfo.lookup(track.title, track.artist).catch(() => null),
      this.lyricsService.lookup(track.artist, track.title, track.durationSeconds),
    ]);
    if (this.activeId() !== track.id) return;
    this.info.set(info);
    this.lyrics.set(lyrics);
    await this.loadStoredLyrics(track);
    if (info?.songArtwork) {
      this.lookedUpArtwork.update((m) => ({ ...m, [track.id]: info.songArtwork! }));
    }
    if (info?.artistImage) {
      this.artistImages.update((m) => ({ ...m, [artistKey(track.artist)]: info.artistImage! }));
    }
    if (info?.album && !track.album) {
      this.lookedUpAlbums.update((m) => ({ ...m, [track.id]: info.album! }));
    }
    if (info && (info.album || info.songArtwork)) {
      try {
        await this.native.musicTrackMetadataSet(
          track.id,
          track.album || info.album || null,
          track.artworkUrl || info.songArtwork || null,
        );
        this.tracks.update((rows) =>
          rows.map((row) =>
            row.id === track.id
              ? {
                  ...row,
                  album: row.album || info.album || null,
                  artworkUrl: row.artworkUrl || info.songArtwork || null,
                }
              : row,
          ),
        );
      } catch {
        // The metadata lookup is optional; the playback panel still renders.
      }
    }
  }

  formatDuration(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  /** `14 Feb 2026` — when this song was first recorded into the library. */
  formatHeard(ms: number): string {
    if (!ms) {
      return '';
    }
    return new Date(ms).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  private async listenLibrary(): Promise<void> {
    if (!this.bridge.isNative) {
      return;
    }
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const offLibrary = await listen('music://library', () => {
        void this.refresh();
      });
      const offLyrics = await listen('music://lyrics', () => {
        const t = this.nowPlaying();
        if (t) void this.loadStoredLyrics(t);
      });
      this.unlisten = () => {
        offLibrary();
        offLyrics();
      };
    } catch {
      /* plain browser: no shell events */
    }
  }
}
