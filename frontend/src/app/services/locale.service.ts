import { Injectable, signal, computed, effect, inject, EnvironmentInjector } from '@angular/core';

export interface CountryInfo {
  code: string;
  name: string;
  languages: string[];
}

/** ISO 639-2/3 code for the browser/OS UI language ("en-US" -> "eng").
 *  Falls back to the raw primary subtag for unlisted languages — the backend
 *  match is a JSON-element LIKE, so an unknown code simply matches nothing. */
function defaultEpgLanguage(): string {
  const primary = (typeof navigator !== 'undefined' ? navigator.language : '')
    .split('-')[0]?.toLowerCase() ?? '';
  if (!primary) { return ''; }
  const byCode2: Record<string, string> = {
    en: 'eng', fr: 'fra', es: 'spa', de: 'deu', it: 'ita', pt: 'por',
    ru: 'rus', ja: 'jpn', zh: 'zho', ko: 'kor', ar: 'ara', hi: 'hin',
    nl: 'nld', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', pl: 'pol',
    tr: 'tur', he: 'heb'
  };
  return byCode2[primary] ?? primary;
}

@Injectable({
  providedIn: 'root',
})
export class LocaleService {
  private readonly STORAGE_KEY = 'user_locale_preference';
  /** ISO 639-3 code for the IPTV guide language filter (separate from the
   *  UI language; persisted so the choice survives reloads/devices). */
  private readonly EPG_LANGUAGE_KEY = 'iptv_epg_language';

  // Country and language signals
  countryCode = signal<string>('us');
  languageCode = signal<string>('en');

  /** IPTV guide language filter (ISO 639-3). '' = all languages. */
  private readonly epgLanguage = signal<string>('');

  /** Read-only access for components (IptvViewer's language filter). */
  epgLanguageCode = () => this.epgLanguage();

  /** Persist the guide language choice (localStorage; best-effort). */
  setEpgLanguage(code: string): void {
    const value = (code ?? '').trim().toLowerCase();
    this.epgLanguage.set(value);
    try {
      localStorage.setItem(this.EPG_LANGUAGE_KEY, value);
    } catch { /* private mode */ }
  }

  // Computed flag path
  flagPath = computed(() => `assets/flags/${this.countryCode()}.svg`);

  // Popular countries with their primary languages
  private readonly countries: CountryInfo[] = [
    { code: 'us', name: 'United States', languages: ['en'] },
    { code: 'gb', name: 'United Kingdom', languages: ['en'] },
    { code: 'ca', name: 'Canada', languages: ['en', 'fr'] },
    { code: 'au', name: 'Australia', languages: ['en'] },
    { code: 'de', name: 'Germany', languages: ['de'] },
    { code: 'fr', name: 'France', languages: ['fr'] },
    { code: 'es', name: 'Spain', languages: ['es'] },
    { code: 'it', name: 'Italy', languages: ['it'] },
    { code: 'pt', name: 'Portugal', languages: ['pt'] },
    { code: 'br', name: 'Brazil', languages: ['pt'] },
    { code: 'mx', name: 'Mexico', languages: ['es'] },
    { code: 'ar', name: 'Argentina', languages: ['es'] },
    { code: 'nl', name: 'Netherlands', languages: ['nl'] },
    { code: 'se', name: 'Sweden', languages: ['sv'] },
    { code: 'no', name: 'Norway', languages: ['no'] },
    { code: 'dk', name: 'Denmark', languages: ['da'] },
    { code: 'fi', name: 'Finland', languages: ['fi'] },
    { code: 'pl', name: 'Poland', languages: ['pl'] },
    { code: 'ru', name: 'Russia', languages: ['ru'] },
    { code: 'jp', name: 'Japan', languages: ['ja'] },
    { code: 'cn', name: 'China', languages: ['zh'] },
    { code: 'kr', name: 'South Korea', languages: ['ko'] },
    { code: 'in', name: 'India', languages: ['hi', 'en'] },
    { code: 'tr', name: 'Turkey', languages: ['tr'] },
    { code: 'sa', name: 'Saudi Arabia', languages: ['ar'] },
    { code: 'ae', name: 'UAE', languages: ['ar', 'en'] },
    { code: 'il', name: 'Israel', languages: ['he', 'en'] },
    { code: 'za', name: 'South Africa', languages: ['en', 'af'] },
    { code: 'nz', name: 'New Zealand', languages: ['en'] },
    { code: 'ie', name: 'Ireland', languages: ['en', 'ga'] },
  ];

  constructor() {
    // Load saved preference or detect from browser
    this.initializeLocale();

    // Restore the persisted IPTV guide language; default to the browser/OS
    // UI language mapped to ISO 639-3 so a fresh profile is pre-filtered.
    // A stored EMPTY value is a real choice ("All languages"), not absence —
    // only a missing key falls back to the default. The resolved value is
    // written back so the persisted state always mirrors what the UI shows.
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(this.EPG_LANGUAGE_KEY);
    } catch { /* storage unavailable */ }
    const resolved = stored !== null ? stored.trim().toLowerCase() : defaultEpgLanguage();
    this.epgLanguage.set(resolved);
    try {
      localStorage.setItem(this.EPG_LANGUAGE_KEY, resolved);
    } catch { /* private mode */ }

    // Auto-save when locale changes. The constructor runs outside this
    // service's injection context, so the effect must be created inside an
    // explicit injector context — an untracked effect() call here throws and
    // the auto-save silently never registers.
    inject(EnvironmentInjector).runInContext(() => {
      effect(() => {
        const locale = {
          country: this.countryCode(),
          language: this.languageCode(),
        };
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(locale));
      });
    });
  }

  /**
   * Initialize locale from storage or browser
   */
  private initializeLocale(): void {
    const saved = localStorage.getItem(this.STORAGE_KEY);
    if (saved) {
      try {
        const { country, language } = JSON.parse(saved);
        if (country) this.countryCode.set(country.toLowerCase());
        if (language) this.languageCode.set(language.toLowerCase());
        return;
      } catch (e) {
        console.warn('Failed to parse saved locale preference');
      }
    }

    // Detect from browser
    this.detectFromBrowser();
  }

  /**
   * Detect locale from browser settings
   */
  private detectFromBrowser(): void {
    const browserLocale = navigator.language || 'en-US';
    const parts = browserLocale.split('-');
    const lang = parts[0]?.toLowerCase() || 'en';
    const country = parts[1]?.toLowerCase() || 'us';

    // Find matching country or default to US
    const matchedCountry = this.countries.find(c => c.code === country);
    if (matchedCountry) {
      this.countryCode.set(country);
      // Use first available language or detected language
      const matchedLang = matchedCountry.languages.find(l => l === lang) || matchedCountry.languages[0];
      this.languageCode.set(matchedLang);
    } else {
      this.countryCode.set('us');
      this.languageCode.set(lang);
    }
  }

  /**
   * Set country and update language to match
   */
  setCountry(countryCode: string): void {
    const country = this.countries.find(c => c.code === countryCode.toLowerCase());
    if (country) {
      this.countryCode.set(country.code);
      // Default to first language of that country
      this.languageCode.set(country.languages[0]);
    }
  }

  /**
   * Set language directly
   */
  setLanguage(languageCode: string): void {
    this.languageCode.set(languageCode.toLowerCase());
  }

  /**
   * Pick one of the current country's languages without changing the country.
   * Falls back to the country's primary language for unknown codes.
   */
  selectLanguage(languageCode: string): void {
    const lang = languageCode.toLowerCase();
    const available = this.getAvailableLanguages();
    this.languageCode.set(available.includes(lang) ? lang : (available[0] ?? 'en'));
  }

  /**
   * Get list of available countries
   */
  getCountries(): CountryInfo[] {
    return this.countries;
  }

  /**
   * Get current country info
   */
  getCurrentCountry(): CountryInfo | undefined {
    return this.countries.find(c => c.code === this.countryCode());
  }

  /**
   * Get available languages for current country
   */
  getAvailableLanguages(): string[] {
    const country = this.getCurrentCountry();
    return country?.languages || ['en'];
  }
}
