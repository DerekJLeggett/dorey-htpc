import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';

import {
  LocalRadioRecordingService,
  RadioRecordingMeta,
} from '../../services/local-radio-recording.service';
import { LocalRecordingsListComponent } from '../../services/local-recordings-list.component';

/**
 * Radio library — now entirely local. Tracks are this browser's OPFS radio
 * recordings (LocalRadioRecordingService); playlists are kept in localStorage.
 * The thedoreyclient library API (/radio/library/*) no longer exists.
 */
@Component({
  selector: 'app-radio-recordings',
  standalone: true,
  imports: [CommonModule, RouterLink, LocalRecordingsListComponent],
  templateUrl: './radio-recordings.component.html',
  styleUrls: ['./radio-recordings.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RadioRecordingsComponent implements OnInit, OnDestroy {
  @ViewChild('audioPlayer', { static: false })
  audioPlayerRef?: ElementRef<HTMLAudioElement>;

  private static readonly PLAYLISTS_KEY = 'radio-playlists-local';

  loading = signal(false);
  error = signal<string | null>(null);
  savingPlaylist = signal(false);
  deletingPlaylistId = signal<string | null>(null);
  tracks = signal<any[]>([]);
  playlists = signal<any[]>([]);
  searchQuery = signal('');
  selectedArtist = signal('');
  selectedGenre = signal('');
  selectedTrackIds = signal<Set<string>>(new Set());
  playlistName = signal('');
  playlistDescription = signal('');
  activePlaylistId = signal<string | null>(null);
  activeTrackId = signal<string | null>(null);
  private objectUrls = new Set<string>();

  filteredTracks = computed(() => {
    const search = this.searchQuery().trim().toLowerCase();
    const artist = this.selectedArtist();
    const genre = this.selectedGenre();

    return this.tracks().filter((track) => {
      if (artist && String(track?.artist ?? '') !== artist) {
        return false;
      }
      if (genre && String(track?.genre ?? '') !== genre) {
        return false;
      }
      if (!search) {
        return true;
      }
      const haystack = `${track?.artist ?? ''} ${track?.title ?? ''} ${track?.genre ?? ''}`.toLowerCase();
      return haystack.includes(search);
    });
  });

  artists = computed(() => {
    return Array.from(new Set(this.tracks().map((track) => String(track?.artist ?? '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b));
  });

  genres = computed(() => {
    return Array.from(new Set(this.tracks().map((track) => String(track?.genre ?? '').trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b));
  });

  selectedTracks = computed(() => {
    const selected = this.selectedTrackIds();
    return this.tracks().filter((track) => selected.has(String(track?.id ?? '')));
  });

  totalDurationLabel = computed(() => {
    const totalSeconds = this.selectedTracks().reduce((sum, track) => sum + Number(track?.durationSeconds ?? 0), 0);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  });

  constructor(public localRecording: LocalRadioRecordingService) {}

  ngOnInit(): void {
    this.refreshAll();
    this.loadPlaylistsOnly();
  }

  ngOnDestroy(): void {
    for (const url of this.objectUrls) { URL.revokeObjectURL(url); }
    this.objectUrls.clear();
  }

  refreshAll(): void {
    this.loading.set(true);
    this.error.set(null);

    this.localRecording.list()
      .then((items) => {
        this.tracks.set(this.toTrackRows(items ?? []));
        this.loading.set(false);
      })
      .catch(() => {
        this.error.set('Failed to load radio recordings.');
        this.loading.set(false);
      });
  }

  /** Map OPFS recording metadata onto the track shape the template renders. */
  private toTrackRows(items: RadioRecordingMeta[]): any[] {
    return items.map((r) => ({
      id: r.id,
      title: r.stationName || r.fileName,
      artist: r.stationName || 'Unknown Station',
      genre: 'Recording',
      fileName: r.fileName,
      durationSeconds: r.durationSeconds ?? 0,
      sizeBytes: r.sizeBytes,
      createdAt: r.createdAt,
    }));
  }

  clearFilters(): void {
    this.searchQuery.set('');
    this.selectedArtist.set('');
    this.selectedGenre.set('');
  }

  toggleTrackSelection(trackId: string): void {
    const next = new Set(this.selectedTrackIds());
    if (next.has(trackId)) {
      next.delete(trackId);
    } else {
      next.add(trackId);
    }
    this.selectedTrackIds.set(next);
  }

  isTrackSelected(trackId: string): boolean {
    return this.selectedTrackIds().has(trackId);
  }

  playTrack(track: any): void {
    const id = String(track?.id ?? '').trim();
    if (!id) {
      return;
    }
    void this.localRecording.getPlaybackUrl(id).then((url) => {
      if (!url) {
        this.error.set('Recording file not found in this browser.');
        return;
      }
      this.objectUrls.add(url);
      this.activeTrackId.set(id);
      const audio = this.audioPlayerRef?.nativeElement;
      if (!audio) {
        return;
      }
      audio.src = url;
      void audio.play().catch(() => undefined);
    });
  }

  pauseTrack(): void {
    this.audioPlayerRef?.nativeElement.pause();
  }

  stopTrack(): void {
    const audio = this.audioPlayerRef?.nativeElement;
    if (!audio) {
      return;
    }
    audio.pause();
    audio.currentTime = 0;
    this.activeTrackId.set(null);
  }

  savePlaylist(): void {
    const name = this.playlistName().trim();
    if (!name) {
      this.error.set('Playlist name is required.');
      return;
    }

    const trackIds = Array.from(this.selectedTrackIds());
    this.savingPlaylist.set(true);
    this.error.set(null);

    const activeId = this.activePlaylistId();
    const playlist = {
      id: activeId ?? `pl-${Date.now()}`,
      name,
      description: this.playlistDescription().trim(),
      trackIds,
      createdAt: new Date().toISOString(),
    };
    const others = this.playlists().filter((p) => p.id !== activeId);
    this.persistPlaylists(activeId ? [...others, playlist] : [...others, playlist]);

    this.playlistName.set('');
    this.playlistDescription.set('');
    this.selectedTrackIds.set(new Set());
    this.activePlaylistId.set(null);
    this.savingPlaylist.set(false);
    this.loadPlaylistsOnly();
  }

  loadPlaylistsOnly(): void {
    try {
      const raw = localStorage.getItem(RadioRecordingsComponent.PLAYLISTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      this.playlists.set(Array.isArray(parsed) ? parsed : []);
    } catch {
      this.playlists.set([]);
    }
  }

  private persistPlaylists(list: any[]): void {
    try {
      localStorage.setItem(RadioRecordingsComponent.PLAYLISTS_KEY, JSON.stringify(list));
    } catch {
      this.error.set('Could not save playlists in this browser.');
    }
  }

  editPlaylist(playlist: any): void {
    const trackIds = Array.isArray(playlist?.trackIds) ? playlist.trackIds.map((id: any) => String(id)) : [];
    this.activePlaylistId.set(String(playlist?.id ?? ''));
    this.playlistName.set(String(playlist?.name ?? ''));
    this.playlistDescription.set(String(playlist?.description ?? ''));
    this.selectedTrackIds.set(new Set(trackIds));
  }

  deletePlaylist(playlist: any): void {
    const playlistId = String(playlist?.id ?? '').trim();
    if (!playlistId) {
      return;
    }
    this.deletingPlaylistId.set(playlistId);
    this.persistPlaylists(this.playlists().filter((p) => p.id !== playlistId));
    if (this.activePlaylistId() === playlistId) {
      this.activePlaylistId.set(null);
      this.playlistName.set('');
      this.playlistDescription.set('');
      this.selectedTrackIds.set(new Set());
    }
    this.deletingPlaylistId.set(null);
    this.loadPlaylistsOnly();
  }

  playlistTrackTitles(playlist: any): string[] {
    const trackIds = new Set((playlist?.trackIds ?? []).map((id: any) => String(id)));
    return this.tracks()
      .filter((track) => trackIds.has(String(track?.id ?? '')))
      .map((track) => `${track?.artist ?? 'Unknown'} - ${track?.title ?? track?.fileName ?? 'Track'}`)
      .slice(0, 5);
  }

  formatDuration(track: any): string {
    const totalSeconds = Number(track?.durationSeconds ?? 0);
    if (!totalSeconds) {
      return '--:--';
    }
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }
}
