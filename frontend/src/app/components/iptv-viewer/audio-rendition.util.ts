/**
 * Label for one hls.js audio rendition in the player's track picker.
 *
 * A master playlist's `EXT-X-MEDIA` audio group can carry several tracks (a
 * channel that broadcasts in two languages, or a commentary feed). hls.js
 * exposes them as `audioTracks` with `name`, `lang` and `attrs` filled from
 * whatever the head-end wrote — and the head-end often writes nothing at all,
 * or writes a `lang` where a `name` belongs.
 *
 * Rules, in order:
 * 1. a real `name` wins (Safari/webOS remotes show this string, so a picker
 *    should say the same thing),
 * 2. else the language's English name (`spa` → "Spanish"), because "spa" tells
 *    a viewer nothing at a glance,
 * 3. else `Track N` — a numbered control is honest, where an empty row is not.
 *
 * A name that is just the language code (`name: "en"`) is treated as no name,
 * since rule 2 says the same thing better.
 */
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', eng: 'English',
  es: 'Spanish', spa: 'Spanish',
  fr: 'French', fra: 'French', fre: 'French',
  de: 'German', deu: 'German', ger: 'German',
  it: 'Italian', ita: 'Italian',
  pt: 'Portuguese', por: 'Portuguese',
  ru: 'Russian', rus: 'Russian',
  ar: 'Arabic', ara: 'Arabic',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese',
  ja: 'Japanese', jpn: 'Japanese',
  ko: 'Korean', kor: 'Korean',
  hi: 'Hindi', hin: 'Hindi',
  nl: 'Dutch', nld: 'Dutch', dut: 'Dutch',
  pl: 'Polish', pol: 'Polish',
  tr: 'Turkish', tur: 'Turkish',
  sv: 'Swedish', swe: 'Swedish',
  no: 'Norwegian', nor: 'Norwegian',
  da: 'Danish', dan: 'Danish',
  fi: 'Finnish', fin: 'Finnish',
  he: 'Hebrew', heb: 'Hebrew',
  uk: 'Ukrainian', ukr: 'Ukrainian',
  ro: 'Romanian', ron: 'Romanian', rum: 'Romanian',
  el: 'Greek', ell: 'Greek', gre: 'Greek',
  cs: 'Czech', ces: 'Czech', cze: 'Czech',
  hu: 'Hungarian', hun: 'Hungarian',
  vi: 'Vietnamese', vie: 'Vietnamese',
  tl: 'Tagalog', tgl: 'Tagalog', fil: 'Filipino',
};

/** The slice of an hls.js rendition entry this label needs. */
export interface AudioRenditionLike {
  name?: string | null;
  lang?: string | null;
}

export function audioRenditionLabel(track: AudioRenditionLike | null | undefined, index: number): string {
  const lang = String(track?.lang ?? '').trim().toLowerCase();
  const name = String(track?.name ?? '').trim();
  if (name && name.toLowerCase() !== lang) {
    return name;
  }
  const language = LANGUAGE_NAMES[lang];
  if (language) {
    return language;
  }
  if (lang) {
    return lang.toUpperCase();
  }
  return `Track ${index + 1}`;
}
