import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { MusicLibraryComponent } from './music-library.component';
import { MusicLyrics, MusicScanReport, MusicTrack, NativeMediaService } from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ArtistInfoService } from '../../services/artist-info.service';
import { TrackLyricsService } from '../../services/track-lyrics.service';

function song(overrides: Partial<MusicTrack> = {}): MusicTrack {
  return {
    id: 'abc123',
    title: 'Under Pressure',
    artist: 'Queen',
    album: null,
    artworkUrl: null,
    station: 'FM 101.1 HD1',
    filePath: 'C:/recordings/Music/Queen/Under Pressure.m4a',
    durationSeconds: 245,
    sourceCapture: 'C:/recordings/KUPD_1700000000000.mp4',
    firstHeardMs: 1_770_000_000_000,
    lastHeardMs: 1_770_000_000_000,
    heardCount: 1,
    ...overrides,
  };
}

function report(overrides: Partial<MusicScanReport> = {}): MusicScanReport {
  return {
    captures: 1,
    processed: 1,
    tracks: 2,
    duplicates: 0,
    skipped: 0,
    failed: 0,
    pending: 0,
    error: null,
    ...overrides,
  };
}

describe('MusicLibraryComponent', () => {
  function setup(
    rows: MusicTrack[],
    scan: MusicScanReport | null = report(),
    playUrl: string | null = 'asset://localhost/%2Fsong.m4a',
  ) {
    const playlists: { id: string; name: string; trackIds: string[] }[] = [
      { id: 'favorites', name: 'Favorites', trackIds: [] },
    ];
    const native = {
      musicTracks: vi.fn(async () => rows),
      musicLyrics: vi.fn(async (): Promise<MusicLyrics | null> => null),
      musicLyricsRun: vi.fn(async (): Promise<MusicLyrics | null> => null),
      musicTrackMetadataSet: vi.fn(async () => {}),
      musicPlaylists: vi.fn(async () =>
        playlists.map((p) => ({ ...p, trackIds: [...p.trackIds] })),
      ),
      musicPlaylistCreate: vi.fn(async (name: string) => {
        playlists.push({ id: 'pl-1', name, trackIds: [] });
        return 'pl-1';
      }),
      musicPlaylistDelete: vi.fn(async () => {}),
      musicPlaylistTrackSet: vi.fn(async (pid: string, tid: string, on: boolean) => {
        const p = playlists.find((x) => x.id === pid)!;
        p.trackIds = on ? [...p.trackIds, tid] : p.trackIds.filter((t) => t !== tid);
      }),
      musicScan: vi.fn(async () => scan),
      musicOrganize: vi.fn(async (dryRun = true) => ({
        dryRun,
        scanned: 2,
        commercials: [{ id: 'ad1', artist: 'Station', title: 'Ad', reason: 'ad' }],
        duplicates: [],
        missing: [],
        bytesFreed: dryRun ? 0 : 2_097_152,
        removed: dryRun ? 0 : 1,
      })),
    };
    const bridge = {
      isNative: false,
      absoluteFileUrl: vi.fn(async () => playUrl),
    };
    const info = {
      lookup: vi.fn(async () => ({
        album: 'Hot Space',
        songArtwork: 'https://artwork.test/hot-space.jpg',
        artistImage: 'https://artwork.test/queen.jpg',
      })),
    };
    const lyrics = { lookup: vi.fn(async () => []) };
    TestBed.configureTestingModule({
      imports: [MusicLibraryComponent],
      providers: [
        { provide: NativeMediaService, useValue: native },
        { provide: NativeBridgeService, useValue: bridge },
        { provide: ArtistInfoService, useValue: info },
        { provide: TrackLyricsService, useValue: lyrics },
        // The page reads `?play=<id>` so an MCP tool's request survives its
        // lazy load; a plain provideRouter gives it an empty query here.
        provideRouter([]),
      ],
    });
    const fixture = TestBed.createComponent(MusicLibraryComponent);
    // First change detection runs ngOnInit (the page's own load); the tests
    // then await an explicit refresh so the assertions see settled state.
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, native, bridge, info };
  }

  it('lists the library with artist, station and counts', async () => {
    const { fixture, component } = setup([
      song(),
      song({ id: 'def456', title: 'One', artist: 'Metallica', station: 'FM 94.5' }),
    ]);

    await component.refresh();
    fixture.detectChanges();

    expect(component.tracks().length).toBe(2);
    expect(component.artistCount()).toBe(2);
    let text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Metallica');
    expect(text).toContain('2 songs');

    component.openArtist(component.groups().find((g) => g.name === 'Queen')!);
    fixture.detectChanges();
    text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Under Pressure');
    expect(text).toContain('FM 101.1 HD1');
    expect(text).toContain('Singles');
  });

  it('favorites songs and builds a playlist across artists', async () => {
    const { component } = setup([
      song(),
      song({ id: 'def456', title: 'One', artist: 'Metallica' }),
    ]);
    await component.refresh();
    const [a, b] = component.tracks();
    await component.toggleFavorite(a);
    expect(component.favoriteIds().has(a.id)).toBe(true);
    await component.toggleFavorite(a);
    expect(component.favoriteIds().has(a.id)).toBe(false);

    await component.createPlaylist(a);
    component.newPlaylistName.set('Mix');
    await component.createPlaylist(a);
    const mix = component.playlists().find((p) => p.id === 'pl-1')!;
    await component.togglePlaylistMember(mix, b);
    const updated = component.playlists().find((p) => p.id === 'pl-1')!;
    expect(updated.trackIds).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it('shows artist artwork on the first render without opening the artist', async () => {
    const { fixture, component, info } = setup([song()]);
    await component.refresh();
    // The warm pass runs in the background; let its lookup settle.
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();

    const group = component.groups()[0];
    expect(info.lookup).toHaveBeenCalledWith('Under Pressure', 'Queen');
    expect(component.artistArtwork(group)).toBe('https://artwork.test/queen.jpg');
    const cover = (fixture.nativeElement as HTMLElement).querySelector('img.ml-artist-card__cover');
    expect(cover).not.toBeNull();
    expect(cover?.getAttribute('alt')).toContain('Queen');
  });

  it('files an album-less song under the album iTunes names', async () => {
    const { component } = setup([song()]);
    await component.refresh();
    component.openArtist(component.groups()[0]);
    await Promise.resolve();
    await Promise.resolve();
    expect(component.groups()[0].albums[0].name).toBe('Hot Space');
    expect(component.albumArtwork(component.groups()[0].albums[0])).toBe(
      'https://artwork.test/hot-space.jpg',
    );
    expect(component.artistArtwork(component.groups()[0])).toBe('https://artwork.test/queen.jpg');
    expect(component.tracks()[0].album).toBe('Hot Space');
    expect(component.tracks()[0].artworkUrl).toBe('https://artwork.test/hot-space.jpg');
  });

  it('advances through the artist queue when a song ends', async () => {
    const { component } = setup([
      song(),
      song({ id: 'zzz', title: 'Bicycle Race' }),
    ]);
    await component.refresh();
    await component.play(component.tracks()[0]);
    const first = component.activeId();
    component.step(-1);
    await Promise.resolve();
    await Promise.resolve();
    expect(component.activeId()).not.toBe(first);
  });

  it('filters by title, artist or station without touching the library', async () => {
    const { component } = setup([
      song(),
      song({ id: 'def456', title: 'One', artist: 'Metallica', station: 'FM 94.5' }),
    ]);
    await component.refresh();

    component.search.set('metall');
    expect(component.filtered().map((t) => t.title)).toEqual(['One']);

    component.search.set('fm 101');
    expect(component.filtered().map((t) => t.title)).toEqual(['Under Pressure']);

    component.search.set('');
    expect(component.filtered().length).toBe(2);
  });

  it('plays a song through the shell asset URL and shows the player', async () => {
    const { fixture, component, bridge } = setup([song()]);
    await component.refresh();

    await component.play(component.tracks()[0]);
    fixture.detectChanges();

    expect(bridge.absoluteFileUrl).toHaveBeenCalledWith(song().filePath);
    expect(component.playbackUrl()).toBe('asset://localhost/%2Fsong.m4a');
    expect(component.nowPlaying()?.title).toBe('Under Pressure');
    expect(fixture.nativeElement.querySelector('audio')).not.toBeNull();

    component.stop();
    fixture.detectChanges();
    expect(component.playbackUrl()).toBeNull();
    expect(fixture.nativeElement.querySelector('audio')).toBeNull();
  });

  it('never pretends to play a file the window cannot reach', async () => {
    const { component } = setup([song()], report(), null);
    await component.refresh();

    await component.play(component.tracks()[0]);

    expect(component.playbackUrl()).toBeNull();
    expect(component.error()).toContain('not reachable');
  });

  it('shows the stored whisper lyrics with their summary and a caveat', async () => {
    const { fixture, component, native } = setup([song()]);
    native.musicLyrics.mockResolvedValue({
      trackId: song().id,
      state: 'done',
      lyrics: 'Pressure pushing down on me\nUnder pressure',
      summary: 'A song about stress and love.',
      updatedMs: 1,
    });
    await component.refresh();

    await component.play(component.tracks()[0]);
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="song-summary"]')?.textContent).toContain(
      'stress and love',
    );
    expect(el.textContent).toContain('Auto-transcribed');
    expect(el.querySelectorAll('.ml-lyric').length).toBe(2);
  });

  it('asks for one song’s description on demand, and shows what came back', async () => {
    const { fixture, component, native } = setup([song()]);
    native.musicLyricsRun.mockResolvedValue({
      trackId: song().id,
      state: 'done',
      lyrics: 'i hear your voice in the wind',
      summary: 'A song about the road and letting go.',
      model: 'llama3.2:3b',
      updatedMs: 2,
    });
    await component.refresh();
    await component.play(component.tracks()[0]);
    await new Promise((r) => setTimeout(r));

    // Nothing stored for this song, so the panel offers the press rather than
    // an empty space…
    await component.analyseSong(component.tracks()[0]);
    fixture.detectChanges();

    expect(native.musicLyricsRun).toHaveBeenCalledWith(song().id);
    const el = fixture.nativeElement as HTMLElement;
    // …and the answer lands where a stored summary draws, under its own heading.
    expect(el.querySelector('[data-testid="song-summary"]')?.textContent).toContain('letting go');
    expect(el.textContent).toContain('What this song is about');
  });

  it('says when no lyrics were detected', async () => {
    const { fixture, component, native } = setup([song()]);
    native.musicLyrics.mockResolvedValue({
      trackId: song().id,
      state: 'none',
      lyrics: '',
      summary: '',
      updatedMs: 1,
    });
    await component.refresh();

    await component.play(component.tracks()[0]);
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="song-no-lyrics"]')).not.toBeNull();
    expect(el.querySelector('.ml-lyric')).toBeNull();
  });

  it('says when the row is an ad break, instead of claiming there are no lyrics', async () => {
    const { fixture, component, native } = setup([song({ title: 'ADWTAG_120000' })]);
    native.musicLyrics.mockResolvedValue({
      trackId: song().id,
      state: 'none',
      lyrics: '',
      summary: '',
      error: '“ADWTAG_120000” is a broadcast ad tag, not a song',
      updatedMs: 1,
    });
    await component.refresh();
    await component.play(component.tracks()[0]);
    await new Promise((r) => setTimeout(r));
    fixture.detectChanges();

    const line = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="song-no-lyrics"]',
    );
    expect(line?.textContent).toContain('broadcast ad tag');
    expect(line?.textContent).not.toContain('No lyrics detected');
  });

  it('marks an ad-tag row in the list, so it is not read as a song', async () => {
    const { fixture, component } = setup([
      song({ id: 'ad-tag', title: 'ADWTAG_120000', artist: 'KLVK', adTag: true }),
    ]);
    await component.refresh();
    component.openArtist(component.groups()[0]);
    fixture.detectChanges();

    const badges = (fixture.nativeElement as HTMLElement).querySelectorAll('.ml-ad-tag');
    expect(badges.length).toBe(1);
    expect(badges[0].textContent).toContain('ad break');
  });

  it('says which songs were cut out of a recording, and says nothing for the rest', async () => {
    const { fixture, component } = setup([
      song({ id: 'cut', title: 'Cut Song', sourceCapture: 'C:/recordings/KUPD_1700000000000.mp4' }),
      song({ id: 'heard', title: 'Heard Song', sourceCapture: null }),
    ]);
    await component.refresh();
    component.openArtist(component.groups()[0]);
    fixture.detectChanges();

    const chips = (fixture.nativeElement as HTMLElement).querySelectorAll('.ml-source');
    // ONE chip, for the one song a recording produced: a song heard live has no
    // capture to name, and a chip on every row would say nothing.
    expect(chips.length).toBe(1);
    expect(chips[0].getAttribute('title')).toContain('KUPD_1700000000000');
  });

  it('scans radio captures and reports what it added', async () => {
    const { component, native } = setup([song()], report({ tracks: 2, duplicates: 1, captures: 3 }));

    await component.scan();

    expect(native.musicScan).toHaveBeenCalled();
    expect(component.scanNote()).toContain('Added 2 songs');
    expect(component.scanNote()).toContain('1 already in the library');
    // The library is re-read so the new songs are on screen.
    expect(native.musicTracks.mock.calls.length).toBeGreaterThan(1);
  });

  it('previews the cleanup first and only removes songs on apply', async () => {
    const { component, native } = setup([song()]);

    await component.organizePreviewRun();

    expect(native.musicOrganize).toHaveBeenCalledWith(true);
    expect(component.organizePreview()?.commercials.length).toBe(1);

    await component.organizeApply();

    expect(native.musicOrganize).toHaveBeenLastCalledWith(false);
    expect(component.organizePreview()).toBeNull();
    expect(component.scanNote()).toContain('Cleaned 1 song');
  });

  it('says honestly when there was nothing to cut', async () => {
    const { component } = setup(
      [],
      report({ processed: 0, tracks: 0, duplicates: 0, pending: 1, captures: 1 }),
    );

    await component.scan();

    expect(component.scanNote()).toContain('still recording');
  });

  it('says there was no radio capture at all, not that a search came up empty', async () => {
    const { component } = setup(
      [],
      report({ captures: 0, processed: 0, tracks: 0, duplicates: 0, pending: 0 }),
    );

    await component.scan();

    // This library is filled by LISTENING, which needs no capture, so a box that
    // has recorded no radio must not be told its captures held no metadata.
    expect(component.scanNote()).toContain('no radio capture on disk');
    expect(component.scanNote()).toContain('listening to a station');
  });

  it('explains what does and does not produce songs when empty', async () => {
    const { fixture } = setup([]);
    const component = fixture.componentInstance;
    await component.refresh();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('No songs yet');
    expect(text).toContain('HD Radio');
    expect(text).toContain('Analog FM');
  });
});
