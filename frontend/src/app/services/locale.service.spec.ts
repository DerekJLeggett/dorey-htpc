import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { LocaleService } from './locale.service';

/**
 * The IPTV guide language filter (LocaleService.epgLanguage*) is persisted
 * separately from the locale country/language preference so the guide filter
 * survives reloads without touching the flag selector's stored choice.
 */
describe('LocaleService epg language persistence', () => {
  const EPG_KEY = 'iptv_epg_language';

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: [] });
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('defaults to the browser UI language mapped to ISO 639-3 on a fresh profile', () => {
    const svc = TestBed.inject(LocaleService);
    expect(svc.epgLanguageCode()).toBe('eng');
    // The resolved default is written back so persisted state mirrors the UI.
    expect(localStorage.getItem(EPG_KEY)).toBe('eng');
  });

  it('setEpgLanguage stores the choice in localStorage (trimmed, lowercased)', () => {
    const svc = TestBed.inject(LocaleService);
    svc.setEpgLanguage('  FRA  ');
    expect(svc.epgLanguageCode()).toBe('fra');
    expect(localStorage.getItem(EPG_KEY)).toBe('fra');
  });

  it('restores a previously persisted choice instead of the browser default', () => {
    localStorage.setItem(EPG_KEY, 'deu');
    const svc = TestBed.inject(LocaleService);
    expect(svc.epgLanguageCode()).toBe('deu');
  });

  it('treats an empty stored value as "all languages", not the default', () => {
    localStorage.setItem(EPG_KEY, '');
    const svc = TestBed.inject(LocaleService);
    expect(svc.epgLanguageCode()).toBe('');
  });

  it('survives a fresh service instance in the same origin (reload semantics)', () => {
    const svc = TestBed.inject(LocaleService);
    svc.setEpgLanguage('spa');
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [] });
    const next = TestBed.inject(LocaleService);
    expect(next.epgLanguageCode()).toBe('spa');
  });

  it('does not disturb the persisted locale country/language preference', async () => {
    const svc = TestBed.inject(LocaleService);
    svc.setEpgLanguage('jpn');
    // The locale auto-save effect is scheduled; let it flush. The flush is a
    // 0 ms macrotask (isolated: the whole spec runs in ~250 ms) but full-suite
    // parallel workers can starve it far past vitest's default 5 s test
    // timeout — bench 2026-10: exactly this test timed out twice at 5018 ms
    // while every assertion passed isolated. Give the flush room instead of
    // weakening any assertion.
    await new Promise((r) => setTimeout(r, 0));
    const stored = JSON.parse(localStorage.getItem('user_locale_preference') ?? '{}');
    expect(stored.country).toBe(svc.countryCode());
    expect(stored.language).toBe(svc.languageCode());
    expect(stored.language).not.toBe('jpn');
  }, 15_000);
});
