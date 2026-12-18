/**
 * Twitch — public VODs on the app's OWN Twitch application.
 *
 * Neither credential shape is per-account data: a Confidential app mints an
 * app token from id + secret, while a Public app has only an id and Twitch lets
 * it in through the device code flow (one code typed on twitch.tv/activate).
 * Either way no scope is asked for and every call reads public data, so no
 * token appears in this model. Playback is Twitch's own embed, which needs the
 * page's hostname in `parent` — that is why `embedUrl` takes one instead of
 * being a constant.
 */

export interface TwitchStatus {
  /** A client ID is saved — enough to search once a token exists. */
  configured: boolean;
  /** A client SECRET is also saved: a Confidential app, which mints with no
   *  sign-in at all. */
  canMint: boolean;
  /** A Public app: the id is saved and the box still needs the device sign-in
   *  (one code typed on twitch.tv/activate). */
  needsAuthorization: boolean;
  /** A usable access token is held right now. */
  connected: boolean;
  expiresAtMs: number | null;
  /** What Twitch's API can be searched for — the shell's own wording. */
  searchNote: string;
  note: string | null;
}

/** What Twitch's `/oauth2/device` answered: the code a person types, where to
 *  type it, and how long the attempt lasts. The `device_code` stays in the
 *  shell — it is the secret half of the exchange. */
export interface TwitchDeviceStart {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

/**
 * One answer to "has that code been approved yet?".
 *
 * `state` is `pending` (keep polling), `slow_down` (keep polling, less often),
 * `authorized`, `expired` or `denied`. `status` is the shell's state AFTER the
 * check, so the page redraws from one answer instead of asking twice.
 */
export interface TwitchDevicePoll {
  state: 'pending' | 'slow_down' | 'authorized' | 'expired' | 'denied' | string;
  note: string | null;
  status: TwitchStatus;
}

export interface TwitchChannel {
  /** Broadcaster user id: what `/videos?user_id=` takes. */
  id: string;
  /** The name in a twitch.tv URL. */
  login: string;
  displayName: string;
  gameName: string;
  title: string;
  thumbnailUrl: string | null;
  isLive: boolean;
}

export interface TwitchCategory {
  /** Game/category id: what `/videos?game_id=` takes. */
  id: string;
  name: string;
  boxArtUrl: string | null;
}

/**
 * A game/category from `/helix/games`.
 *
 * `igdbId` is the identity behind the name: Twitch renames categories, and
 * IGDB's id is what anything keyed elsewhere would join on. Twitch sends it as
 * an empty string for some categories, which the page must not render as `#`.
 */
export interface TwitchGame {
  id: string;
  name: string;
  boxArtUrl: string | null;
  igdbId: string | null;
}

/**
 * A channel that is live RIGHT NOW (`/helix/streams`).
 *
 * A stream is a channel, not a video: the embed takes `?channel=<login>` where
 * a VOD takes `?video=v<id>`. `userLogin` is therefore the value `watchLive`
 * needs, and the same channel can have no VOD at all.
 */
export interface TwitchStream {
  id: string;
  userId: string;
  userLogin: string;
  userName: string;
  gameId: string;
  gameName: string;
  title: string;
  viewerCount: number;
  startedAt: string | null;
  thumbnailUrl: string | null;
  language: string | null;
  isMature: boolean;
}

/**
 * A channel this profile follows ON THIS BOX.
 *
 * A follow is a local row: no Twitch account, no client pair, no network. The
 * `live` half is a read of the current minute (one `/helix/streams` call for
 * the whole list, cached briefly), so a refused read leaves it false rather
 * than losing the channel somebody followed.
 */
export interface TwitchFollow {
  channelId: string;
  login: string;
  displayName: string;
  thumbnailUrl: string | null;
  addedMs: number;
  live: boolean;
  viewers: number;
  streamTitle: string | null;
  gameName: string | null;
}

export interface TwitchVideo {
  id: string;
  title: string;
  channel: string;
  channelLogin: string;
  url: string;
  thumbnailUrl: string | null;
  publishedAt: string | null;
  /** Parsed by the shell from Twitch's `3h8m33s`. */
  durationSeconds: number;
  viewCount: number;
  /** `archive` | `highlight` | `upload`. */
  kind: string;
  /** Twitch's own `viewable`; anything but `public` cannot be embedded. */
  viewable: string;
  language: string | null;
}

export interface TwitchVideoPage {
  videos: TwitchVideo[];
  /** Channels live on this entity when the listing was read; empty if none. */
  streams?: TwitchStream[];
  /** The next page's cursor; null on the last page. */
  cursor: string | null;
  /**
   * The game a category listing belongs to, read in the same press. Null for a
   * channel's videos, and on a shell that predates the field — the videos are
   * the answer either way.
   */
  game?: TwitchGame | null;
}

/**
 * The IFrame player URL.
 *
 * `parent` is the ONE parameter a person cannot get wrong and the app cannot
 * guess: Twitch refuses to embed unless it matches the hostname the page is
 * served from, so a kiosk on `127.0.0.1:8780` and a phone on
 * `192.0.2.237:8780` each need their own. The VOD id is prefixed `v` — that
 * is Twitch's own syntax for a video (a bare id is a channel name).
 */
export function embedUrl(videoId: string, hostname: string): string {
  const parent = (hostname || '').trim() || 'localhost';
  return (
    `https://player.twitch.tv/?video=v${encodeURIComponent(videoId)}` +
    `&parent=${encodeURIComponent(parent)}&autoplay=true`
  );
}

/** `3723` → `1:02:03`, `754` → `12:34`. */
/**
 * The IFrame player URL for a LIVE channel. `parent` has the same one-shot
 * meaning as in `embedUrl`: Twitch refuses an embed that names another host.
 * The login, not the user id, is what Twitch's player takes.
 */
export function embedChannelUrl(login: string, hostname: string): string {
  const parent = (hostname || '').trim() || 'localhost';
  const channel = (login || '').trim();
  return (
    `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}` +
    `&parent=${encodeURIComponent(parent)}&autoplay=true`
  );
}

export function durationLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/** `1200` → `1.2K views`, `1` → `1 view`, `0` → `no views yet`. */
export function viewsLabel(count: number): string {
  const value = Math.max(0, Math.floor(count || 0));
  if (value === 0) return 'no views yet';
  const words =
    value >= 1_000_000
      ? `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
      : value >= 1_000
        ? `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
        : String(value);
  return `${words} ${value === 1 ? 'view' : 'views'}`;
}

/** `12345` → `12.3K watching`, `1` → `1 watching`, `0` → `nobody watching yet`. */
export function viewersLabel(count: number): string {
  const value = Math.max(0, Math.floor(count || 0));
  if (value === 0) return 'nobody watching yet';
  const words =
    value >= 1_000_000
      ? `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
      : value >= 1_000
        ? `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
        : String(value);
  return `${words} watching`;
}

/**
 * The dashboard's line about the Twitch APPLICATION itself, as opposed to the
 * channels this box follows.
 *
 * A follow needs no credential, so its chip exists on any box; this one exists
 * only where a Twitch application is saved, and it is the state that decides
 * whether a search can work at all. A Public app (client id only) sits at
 * `needsAuthorization` until somebody types Twitch's one code, which is
 * otherwise a fact a person discovers by pressing Search and reading an error.
 */
export function twitchConnectionChip(
  status: TwitchStatus | null | undefined,
): { text: string; hint: string; warn: boolean } | null {
  if (!status || !status.configured) return null;
  if (status.needsAuthorization) {
    return {
      text: 'Twitch needs authorizing',
      hint:
        'This Twitch app has a client id but no token yet. Open Twitch and press Authorize — a Public app has no ' +
        'secret, and typing Twitch’s code once on twitch.tv/activate is the whole sign-in.',
      warn: true,
    };
  }
  if (status.connected) {
    return {
      text: 'Twitch connected',
      hint: status.canMint
        ? 'A Confidential app: the shell mints and renews the app token from the saved client id and secret.'
        : 'A Public app: authorized once with a code, and the shell renews the token on its own.',
      warn: false,
    };
  }
  return {
    text: 'Twitch ready',
    hint: 'The client credentials are saved; the first search mints the app token. No account is involved.',
    warn: false,
  };
}

/**
 * The dashboard's line about the Twitch channels this box follows.
 *
 * A follow is local, so this is drawn on a box with no Twitch credential at
 * all; who is live is the one part that needs a read. Null when nothing is
 * followed, so a box that has never used the feature shows no chip rather than
 * a zero.
 */
export function twitchFollowsChip(
  rows: readonly TwitchFollow[] | null | undefined,
): { text: string; hint: string; live: number } | null {
  const list = (rows ?? []).filter((row) => !!row && !!row.channelId);
  if (list.length === 0) return null;
  const live = list.filter((row) => row.live);
  const channels = list.length === 1 ? '1 channel' : `${list.length} channels`;
  const named = live
    .slice(0, 2)
    .map((row) => (row.displayName || row.login || '').trim() || row.channelId);
  const more = live.length - named.length;
  return {
    text: live.length
      ? `${channels} · ${live.length} live`
      : `${channels} · nobody live`,
    hint: live.length
      ? `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''} ${
          live.length === 1 ? 'is' : 'are'
        } live on Twitch right now. Followed on this box — no account is involved.`
      : 'These channels are followed on this box. Who is live is read from Twitch at most every couple of minutes; no account is involved.',
    live: live.length,
  };
}

/** Twitch's `type` in words; an unknown one is left as the API spelled it. */
export function kindLabel(kind: string): string {
  switch ((kind || '').toLowerCase()) {
    case 'archive':
      return 'Broadcast';
    case 'highlight':
      return 'Highlight';
    case 'upload':
      return 'Upload';
    default:
      return kind || 'Video';
  }
}

/** `public` is the only viewable state the embed can play. */
export function playable(video: TwitchVideo): boolean {
  return video.viewable === 'public';
}

/** A game's IGDB id in words, or nothing when Twitch sent none. */
export function igdbLabel(game: TwitchGame | null | undefined): string {
  const id = (game?.igdbId ?? '').trim();
  return id ? `IGDB #${id}` : '';
}
