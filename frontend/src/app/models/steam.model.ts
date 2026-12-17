/**
 * Steam — what the store knows about a game Twitch names.
 *
 * Twitch answers a category's name and box art and stops there. Steam's own
 * API adds the things a person actually decides on: what the game costs, what
 * it is, where its page is — and, with the machine's Steam Web API key saved,
 * how many people are playing it right now. Every field here comes from the
 * shell; the webview never sees the key.
 */
export interface SteamGame {
  /** The Twitch game/category that was asked about. */
  query: string;
  /** The store's own app id, so a later press can ask by number. */
  appId: number | null;
  name: string | null;
  storeUrl: string | null;
  headerUrl: string | null;
  shortDescription: string | null;
  genres: string[];
  /** `$19.99`, `Free`, or null for an unreleased game. */
  price: string | null;
  release: string | null;
  /** `Windows`, `macOS`, `Linux` — only the platforms the store lists. */
  platforms: string[];
  /** Live players. Null when no key is saved, or the read failed. */
  playersNow: number | null;
  /** Why the count is missing, or why the card is thin — the shell's words. */
  note: string | null;
}

/**
 * Who is signed in to Steam on this box.
 *
 * OpenID hands the shell an IDENTITY (a SteamID64), not a token, so there is no
 * credential here at all. The profile fields are what the machine's Web API key
 * could read; `note` says why they are missing when it is not configured.
 */
export interface SteamAccount {
  signedIn: boolean;
  steamId: string | null;
  personaName: string | null;
  avatarUrl: string | null;
  profileUrl: string | null;
  /** `in game: Dota 2`, `online`, `offline`, `away` — the shell's words. */
  presence: string | null;
  gameName: string | null;
  /** Why the profile is thin — usually the key is missing. */
  note: string | null;
}

/** The two facts a page needs to start Steam's OpenID flow. */
export interface SteamBegin {
  /** Where to send the browser: steamcommunity.com's sign-in page. */
  url: string;
  /** The loopback redirect this box just bound, printed for the reader. */
  redirectUri: string;
}

/** `12345` → `12,345 playing now`; null is "not read", which is not zero. */
export function playersLabel(count: number | null | undefined): string {
  if (count === null || count === undefined) return 'player count not read';
  const value = Math.max(0, Math.floor(count));
  if (value === 0) return 'nobody playing right now';
  return `${value.toLocaleString('en-US')} playing now`;
}

/** `['Windows','Linux']` → `Windows · Linux`; nothing when there are none. */
export function platformLabel(platforms: readonly string[] | null | undefined): string {
  return (platforms ?? []).filter((name) => !!name).join(' · ');
}

/**
 * One game the signed-in account owns.
 *
 * `headerUrl` is the store's own artwork, built by the shell from the app id,
 * so the grid costs one library call and no per-tile lookup.
 */
export interface SteamOwnedGame {
  appId: number;
  name: string;
  playtimeMinutes: number;
  /** Steam's own "last two weeks" figure — what is being played now. */
  playtimeTwoWeeks: number;
  lastPlayedMs: number | null;
  iconUrl: string | null;
  headerUrl: string | null;
}

/** The games the signed-in account owns, most played first. */
export interface SteamLibrary {
  signedIn: boolean;
  steamId: string | null;
  games: SteamOwnedGame[];
  totalMinutes: number;
  /** Why the list is empty when it is — a private profile, not a failed read. */
  note: string | null;
}

/** One Steam announcement, already stripped of the store's BBCode. */
export interface SteamNewsItem {
  title: string;
  url: string;
  author: string;
  contents: string;
  dateMs: number | null;
  feed: string;
}

export interface SteamNews {
  appId: number;
  items: SteamNewsItem[];
  note: string | null;
}

/**
 * Minutes as a person reads them: `never played`, `45 min`, `12.4 h`, `310 h`.
 *
 * Two decimals would be false precision from a store's rounded figure, and a
 * bare `745` makes a reader do the arithmetic for every tile.
 */
export function playtimeLabel(minutes: number | null | undefined): string {
  const value = Math.max(0, Math.floor(minutes ?? 0));
  if (value <= 0) return 'never played';
  if (value < 60) return `${value} min`;
  const hours = value / 60;
  const rounded = hours >= 100 ? Math.round(hours) : Math.round(hours * 10) / 10;
  return `${rounded.toLocaleString('en-US')} h`;
}

/**
 * The video id behind a Steam announcement's link, when that link is YouTube.
 *
 * Store posts routinely link a trailer, and a press used to hand that URL to
 * the external browser — a whole other window for a 90-second video. Only the
 * shapes a publisher actually pastes are read (watch, youtu.be, shorts, embed,
 * live), so a studio's own page is never mistaken for a video.
 */
export function youTubeVideoId(url: string | null | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const usable = (value: string | null | undefined): string | null =>
    value && /^[A-Za-z0-9_-]{6,}$/.test(value) ? value : null;
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

  if (host === 'youtu.be') return usable(parsed.pathname.slice(1).split('/')[0]);
  if (host !== 'youtube.com' && host !== 'm.youtube.com' && host !== 'youtube-nocookie.com') {
    return null;
  }
  const byQuery = usable(parsed.searchParams.get('v'));
  if (byQuery) return byQuery;
  const byPath = parsed.pathname.match(/^\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{6,})/);
  return byPath ? byPath[1] : null;
}

/** The embed a press plays inside the game dialog — YouTube's own player. */
export function youTubeEmbedUrl(videoId: string): string {
  return `https://www.youtube.com/embed/${videoId}?autoplay=1&rel=0&playsinline=1`;
}
