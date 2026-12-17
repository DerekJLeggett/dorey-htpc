/**
 * Shared song/artist link-outs for the unified radio player (both the
 * internet-stream and OTA-tuner sources surface them in the same
 * now-playing bar).
 *
 * The lookup is NOT in-app data — the honest affordance is link-outs to a
 * web search rather than scraped text. The URLs were previously private to
 * OtaRadioComponent's dial; they are shared now that the internet player
 * shows the same shelf whenever its stream metadata carries a song title.
 */

/** "Artist - Song" → { artist, song }; bare "Song" → { artist: null, song }. */
export function parseStreamTitle(title: string): { artist: string | null; song: string } {
  const trimmed = (title ?? '').trim();
  const cut = trimmed.indexOf(' - ');
  if (cut > 0 && cut < trimmed.length - 3) {
    const artist = trimmed.slice(0, cut).trim();
    const song = trimmed.slice(cut + 3).trim();
    if (artist && song) {
      return { artist, song };
    }
  }
  return { artist: null, song: trimmed };
}

/** Artist bio / recordings search (opened in a new tab or the shell opener). */
export function artistSearchUrl(artist: string): string {
  const name = (artist ?? '').trim();
  return name
    ? 'https://duckduckgo.com/?q=' + encodeURIComponent(`${name} musician biography`)
    : '';
}

/** Song release info / reviews search; artist narrows it when known. */
export function songSearchUrl(song: string, artist?: string | null): string {
  const track = (song ?? '').trim();
  return track
    ? 'https://duckduckgo.com/?q=' + encodeURIComponent(`${track} ${(artist ?? '').trim()} song release reviews`)
    : '';
}
