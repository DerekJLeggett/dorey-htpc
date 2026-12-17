import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { RadioNowPlayingComponent } from './radio-now-playing.component';
import { RadioPlayerService } from '../../services/radio-player.service';
import { ArtistInfoService } from '../../services/artist-info.service';
import { SongIdentifyService } from '../../services/song-identify.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { ArtworkProxyService } from '../../services/artwork-proxy.service';
import { WikimediaService } from '../../services/wikimedia.service';

/**
 * The bar's ST button is the ONLY speech-to-text affordance a streaming
 * station shows while it plays (the OTA tuner starts its whisper daemon with
 * the live session, so its bar has no ST control at all). The template bound
 * `(click)="toggleStt"` — an alias reference, not a call — so pressing ST on
 * internet radio did nothing: no invoke, no toast, no whisper process. This
 * pins the invocation.
 */
describe('RadioNowPlayingComponent ST control', () => {
  let player: RadioPlayerService;
  let lookupStation: ReturnType<typeof vi.fn>;

  function mount(): HTMLElement {
    const fixture = TestBed.createComponent(RadioNowPlayingComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function stButton(root: HTMLElement): HTMLButtonElement | undefined {
    return [...root.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim().startsWith('ST'),
    ) as HTMLButtonElement | undefined;
  }

  beforeEach(() => {
    lookupStation = vi.fn(() => Promise.resolve(null));
    TestBed.configureTestingModule({
      imports: [RadioNowPlayingComponent],
      providers: [
        { provide: ArtistInfoService, useValue: { lookup: vi.fn(() => Promise.resolve(null)) } },
        { provide: SongIdentifyService, useValue: { identifyFromLines: vi.fn(() => Promise.resolve(null)) } },
        { provide: NativeBridgeService, useValue: { isDesktop: true } },
        { provide: ArtworkProxyService, useValue: { resolve: vi.fn((url: string) => Promise.resolve(url)) } },
        { provide: WikimediaService, useValue: { lookupStation, lookupArtist: vi.fn() } },
      ],
    });
    player = TestBed.inject(RadioPlayerService);
  });

  it('calls the internet source toggleStt control when ST is pressed', () => {
    const toggleStt = vi.fn();
    player.nowPlaying.set({
      source: 'internet',
      name: 'BBC World Service',
      subtitle: 'Listening live',
      controls: { stop: vi.fn(), toggleStt },
    });

    const button = stButton(mount());
    expect(button, 'the bar offers ST for a streaming station').toBeTruthy();

    button!.click();

    expect(toggleStt).toHaveBeenCalledTimes(1);
  });

  it('offers no ST control for the OTA source (its session runs whisper)', () => {
    player.nowPlaying.set({
      source: 'ota',
      name: 'KUPD 101.1',
      subtitle: 'FM 101.1 MHz · HD1 · live',
      controls: { stop: vi.fn() },
    });

    expect(stButton(mount())).toBeUndefined();
  });

  /**
   * The station card is the bar's answer to "what am I listening to?" — it
   * must render the resolved article and link out, and must not fire for an
   * empty snapshot (no station, no lookup).
   */
  it('renders the station card from the encyclopedia lookup', async () => {
    lookupStation.mockResolvedValue({
      title: 'KJZZ (FM)',
      description: 'NPR member station in Phoenix',
      extract: 'KJZZ (91.5 FM) is a National Public Radio member station in Phoenix, Arizona.',
      officialSite: 'https://kjzz.org',
      url: 'https://en.wikipedia.org/wiki/KJZZ_(FM)',
    });
    player.nowPlaying.set({
      source: 'ota',
      name: 'KJZZ',
      subtitle: 'FM 91.5 MHz · HD1 · live',
      controls: { stop: vi.fn() },
    });

    const fixture = TestBed.createComponent(RadioNowPlayingComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    expect(lookupStation).toHaveBeenCalledWith('KJZZ');
    const card = root.querySelector('.rb-np-station');
    expect(card, 'the station card renders when an article resolves').toBeTruthy();
    expect(card!.textContent).toContain('National Public Radio member station');
    const links = [...card!.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('https://kjzz.org');
    expect(links).toContain('https://en.wikipedia.org/wiki/KJZZ_(FM)');
  });

  it('does not ask the encyclopedia anything while nothing is playing', () => {
    mount();
    expect(lookupStation).not.toHaveBeenCalled();
  });
});
