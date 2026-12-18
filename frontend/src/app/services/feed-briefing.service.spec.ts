import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FeedBriefingService } from './feed-briefing.service';
import { LocaleService } from './locale.service';
import { NativeBridgeService } from './native-bridge.service';
import { NativeMediaService } from './native-media.service';
import { ProfileService } from './profile.service';

function setup(available = true) {
  const native = {
    available,
    lastInvokeError: vi.fn().mockReturnValue('shell failed'),
    feedBriefingLocaleSet: vi.fn().mockResolvedValue(undefined),
  };
  const bridge = {
    absoluteFileUrl: vi.fn(async (path: string) => `http://localhost/asset/${path}`),
  };
  const profiles = { activeProfileId: vi.fn().mockReturnValue(2) };
  const locale = {
    languageCode: signal('en'),
    countryCode: signal('US'),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: NativeMediaService, useValue: native },
      { provide: NativeBridgeService, useValue: bridge },
      { provide: ProfileService, useValue: profiles },
      { provide: LocaleService, useValue: locale },
    ],
  });
  return { service: TestBed.inject(FeedBriefingService), native, bridge, profiles, locale };
}

afterEach(() => {
  vi.useRealTimers();
  TestBed.resetTestingModule();
});

describe('FeedBriefingService', () => {
  it('splits narration into sentences, keeping punctuation, and caches the split', () => {
    const { service } = setup();
    expect(service.sentences('')).toEqual([]);
    const text = 'First sentence. Second one! Third?';
    expect(service.sentences(text)).toEqual(['First sentence.', 'Second one!', 'Third?']);
    expect(service.sentences(text)).toBe(service.sentences(text));
    expect(service.sentences('No terminator')).toEqual(['No terminator']);
  });

  it('formats relative times from minutes to days', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    const { service } = setup();
    const now = Date.now();
    expect(service.relativeTime(0)).toBe('');
    expect(service.relativeTime(now + 60_000)).toBe('just now');
    expect(service.relativeTime(now - 5 * 60_000)).toBe('5m ago');
    expect(service.relativeTime(now - 3 * 3_600_000)).toBe('3h ago');
    expect(service.relativeTime(now - 2 * 86_400_000)).toBe('2d ago');
  });

  it('builds narration keys per category and summary stamp', () => {
    const { service } = setup();
    expect(service.narrationKey({ category: 'news', generatedMs: 100 } as never)).toBe('news@100');
    expect(service.isSpoken('news@100', 0)).toBe(false);
  });

  it('sends the language and country names to the shell', async () => {
    const { service, native } = setup();
    await service.syncLocale();
    expect(native.feedBriefingLocaleSet).toHaveBeenCalledWith(
      'en',
      'English',
      'United States',
      2,
    );
  });

  it('does not call the shell when it is unavailable', async () => {
    const { service, native } = setup(false);
    await service.syncLocale();
    await service.load();
    expect(native.feedBriefingLocaleSet).not.toHaveBeenCalled();
    expect(service.status()).toBeNull();
  });
});
