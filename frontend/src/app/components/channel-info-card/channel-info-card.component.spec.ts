import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { ChannelInfoCardComponent } from './channel-info-card.component';
import { ArtworkProxyService } from '../../services/artwork-proxy.service';
import { WikimediaService } from '../../services/wikimedia.service';

/**
 * The TV surfaces' "About this channel" card: it must ask the encyclopedia
 * for the TELEVISION article (a call sign can name both a radio and a TV
 * station), render the extract and links, and say so when nothing resolves.
 */
describe('ChannelInfoCardComponent', () => {
  let lookupStation: ReturnType<typeof vi.fn>;

  const mount = async (name = 'KPNX') => {
    const fixture = TestBed.createComponent(ChannelInfoCardComponent);
    fixture.componentRef.setInput('name', name);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  };

  beforeEach(() => {
    lookupStation = vi.fn().mockResolvedValue({
      title: 'KPNX',
      description: 'TV station in Mesa, Arizona',
      extract: 'KPNX (channel 12) is a television station licensed to Mesa, Arizona.',
      officialSite: 'https://www.12news.com/',
      url: 'https://en.wikipedia.org/wiki/KPNX',
    });
    TestBed.configureTestingModule({
      imports: [ChannelInfoCardComponent],
      providers: [
        { provide: WikimediaService, useValue: { lookupStation } },
        {
          provide: ArtworkProxyService,
          useValue: { resolve: vi.fn((url: string) => Promise.resolve(url)) },
        },
      ],
    });
  });

  it('resolves the TV article and renders the extract plus links', async () => {
    const fixture = await mount('KPNX');
    const root = fixture.nativeElement as HTMLElement;

    expect(lookupStation).toHaveBeenCalledWith('KPNX', 'tv');
    expect(root.querySelector('.cic-title')?.textContent).toContain('KPNX');
    expect(root.querySelector('.cic-text')?.textContent).toContain('television station');
    const links = [...root.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('https://www.12news.com/');
    expect(links).toContain('https://en.wikipedia.org/wiki/KPNX');
  });

  it('shows a lookup state until the answer lands', async () => {
    let resolve: (v: unknown) => void = () => {};
    lookupStation.mockReturnValue(new Promise((r) => (resolve = r)));

    const fixture = TestBed.createComponent(ChannelInfoCardComponent);
    fixture.componentRef.setInput('name', 'BBC One');
    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.cic-muted')?.textContent).toContain('Looking up');

    resolve({ title: 'BBC One', extract: 'BBC One is a British television channel.' });
    await fixture.whenStable();
    fixture.detectChanges();

    expect(root.querySelector('.cic-text')?.textContent).toContain('British television channel');
  });

  it('says there is no article instead of rendering an empty card', async () => {
    lookupStation.mockResolvedValue(null);
    const fixture = await mount('Some Local Channel');
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('.cic-title')?.textContent).toContain('Some Local Channel');
    expect(root.querySelector('.cic-muted')?.textContent).toContain('No encyclopedia article');
  });

  it('retargets when the channel changes', async () => {
    const fixture = await mount('KPNX');
    fixture.componentRef.setInput('name', 'KJZZ-TV');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(lookupStation).toHaveBeenLastCalledWith('KJZZ-TV', 'tv');
  });

  it('closes on Escape and on the ✕ button', async () => {
    const fixture = await mount();
    let closes = 0;
    fixture.componentInstance.closed.subscribe(() => (closes += 1));

    const root = fixture.nativeElement as HTMLElement;
    root.querySelector('.cic-overlay')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    (root.querySelector('.cic-close') as HTMLButtonElement).click();

    expect(closes).toBe(2);
  });
});
