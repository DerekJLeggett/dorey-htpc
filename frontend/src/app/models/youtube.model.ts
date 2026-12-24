/**
 * YouTube, as the shell answers it.
 *
 * Two shapes are deliberately thin: a video carries only what the grid draws
 * plus its `videoId` (playback is YouTube's own IFrame player, so there is no
 * stream URL anywhere here), and a playlist says how many items it holds because
 * that is the one number a person compares.
 */

export interface YoutubeChannel {
  id: string;
  title: string;
  thumbnailUrl: string | null;
}

/**
 * Today's allowance, as the shell counts it.
 *
 * YouTube charges QUOTA, not requests: a search is 100 units of 10,000 a day, a
 * playlist item is 50. The count lives on the box because Google's own number is
 * only visible by failing, and it is an ESTIMATE: Google resets at midnight
 * Pacific while this rolls at UTC midnight.
 */
export interface YoutubeQuota {
  unitsSpent: number;
  unitsLimit: number;
  unitsLeft: number;
  searchesToday: number;
  searchesLeft: number;
  /** True with ten or fewer searches left. */
  warn: boolean;
  /** The consequence in the shell's own words — empty while there is room. */
  note: string;
}

export interface YoutubeStatus {
  /** An OAuth client is set, so a sign-in can start at all. */
  configured: boolean;
  /** An anonymous API key is set, so a search needs no Google account. */
  keyed: boolean;
  /** A search can run at all: an account OR the anonymous key. */
  searchable: boolean;
  signedIn: boolean;
  channel: YoutubeChannel | null;
  expiresAtMs: number | null;
  /** The channel is named and the credential is gone — signing in again is one press. */
  expired: boolean;
  scopes: string[];
  /** The exact loopback URI this build sends to Google. */
  redirectUri: string;
  /** Google calls the youtube scope sensitive: test users, or a verified app. */
  scopeNote: string;
  /** A search costs 100 quota units of 10,000 a day. */
  quotaNote: string;
  /** Today's estimate, so the page can warn BEFORE the press that costs it. */
  quota: YoutubeQuota;
  note: string | null;
}

export interface YoutubeBegin {
  authorizeUrl: string;
  redirectUri: string;
}

export interface YoutubeVideo {
  videoId: string;
  title: string;
  channel: string;
  /**
   * The channel's id, when the shell could read one.
   *
   * It is what makes "follow this channel" a press rather than a hunt: the feed
   * a follow is polled from takes an id and nothing else, so a search tile that
   * carries one can offer the follow at no cost. A row from an older shell has
   * none, and the follow is then asked for by link or name instead.
   */
  channelId?: string;
  description: string;
  publishedAt: string | null;
  thumbnailUrl: string | null;
}

export interface YoutubeSearchPage {
  query: string;
  videos: YoutubeVideo[];
  total: number;
  note: string | null;
}

export interface YoutubePlaylist {
  id: string;
  title: string;
  itemCount: number;
  privacy: string | null;
  thumbnailUrl: string | null;
}

/**
 * What a press WOULD do — resolved by the shell, nothing written.
 *
 * The page shows this before the item is added, so a dropdown that went stale (a
 * playlist renamed or deleted since the page loaded) is answered with a sentence
 * instead of a failed write, and two playlists of one name are a question rather
 * than a guess.
 */
export interface YoutubeAddPlan {
  videoId: string;
  playlist: YoutubePlaylist | null;
  candidates: YoutubePlaylist[];
  note: string | null;
}

/**
 * Whether a press on Sign in should navigate THIS window.
 *
 * A browser kiosk has no OS browser to launch (it runs with no DISPLAY and shows
 * one window), and the loopback callback lands on this host — so on the box's own
 * screen the consent page takes the whole window and the callback page returns it
 * to `/youtube`. Everywhere else the OS browser is the better place for a Google
 * login. Pure, so both branches are pinned without a browser or a native shell.
 */
export function signInInThisWindow(onKioskScreen: boolean): boolean {
  return onKioskScreen;
}

/** `private` unless the person says otherwise — a new playlist is theirs. */
export const PLAYLIST_PRIVACIES = ['private', 'unlisted', 'public'] as const;

/** The playlist's visibility in words, never the enum. */
export function privacyLabel(privacy: string | null | undefined): string {
  switch ((privacy ?? '').toLowerCase()) {
    case 'public':
      return 'public';
    case 'unlisted':
      return 'unlisted';
    case 'private':
      return 'private';
    default:
      return 'visibility unknown';
  }
}

/** `12 videos` / `1 video` / `empty`, for a playlist row. */
export function itemCountLabel(count: number | null | undefined): string {
  const n = count ?? 0;
  if (n <= 0) return 'empty';
  return n === 1 ? '1 video' : `${n} videos`;
}

/** One search's price, so the estimate can be priced in searches. */
export const SEARCH_UNITS = 100;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The line above the search box: what is left, in searches.
 *
 * The unit a person presses with is a search, so the estimate is priced that way
 * rather than in a number nobody can see (100 units means nothing; "three
 * searches left" is the fact that changes a press).
 */
export function quotaLine(quota: YoutubeQuota | null | undefined): string {
  if (!quota) return '';
  const searches = Math.max(0, Math.floor(quota.searchesLeft));
  const spent = `${quota.unitsSpent.toLocaleString()} of ${quota.unitsLimit.toLocaleString()} quota units`;
  if (quota.warn) {
    return `Only ${plural(searches, 'search', 'searches')} left today · ${spent} spent.`;
  }
  const perDay = Math.max(1, Math.floor((quota.unitsLimit || 0) / SEARCH_UNITS));
  return `${searches} of ${perDay} searches left today · ${spent} spent.`;
}

/**
 * The dashboard's one-chip version of the quota line.
 *
 * The page has room for the full sentence (units, and that the count is an
 * estimate); a chip has room for the count that changes a press, with the
 * shell's own sentence behind it. Null when there is no quota to show, so a
 * card never invents a number.
 */
export function quotaChip(
  quota: YoutubeQuota | null | undefined,
): { text: string; warn: boolean; hint: string } | null {
  if (!quota) return null;
  const searches = Math.max(0, Math.floor(quota.searchesLeft));
  return {
    text: searches === 1 ? '1 YouTube search left' : `${searches} YouTube searches left`,
    warn: quota.warn === true,
    hint: (quota.note ?? '').trim() || quotaLine(quota),
  };
}

/** One question somebody asked, and when. */
export interface YoutubeHistorySearch {
  query: string;
  atMs: number;
}

/** A video with the moment it was played or starred. */
export interface YoutubeHistoryVideo {
  video: YoutubeVideo;
  atMs: number;
}

/**
 * What this box remembers, kept locally because the page works with no account.
 *
 * `searches` and `watched` are the history (cleared together); `saved` is the
 * small list somebody starred on purpose, so clearing history keeps it.
 */
export interface YoutubeHistory {
  searches: YoutubeHistorySearch[];
  watched: YoutubeHistoryVideo[];
  saved: YoutubeHistoryVideo[];
}

/**
 * One row of the local record, from EITHER shape the shell has used.
 *
 * The shell writes history entries FLAT (`{videoId, title, …, atMs}` — Rust's
 * `HistoryVideo` flattens its video), while this app's model keeps the video
 * nested under `video`. Reading the flat row as nested made `entry.video`
 * undefined and crashed the whole page on `entry.video.videoId`. Both shapes
 * are accepted here, and a row with no video id is dropped rather than drawn.
 */
export function normalizeYoutubeHistory(raw: unknown): YoutubeHistory | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const row = (value: unknown): YoutubeHistoryVideo | null => {
    if (!value || typeof value !== 'object') return null;
    const entry = value as Record<string, unknown>;
    const nested = entry['video'];
    const video = (nested && typeof nested === 'object' ? nested : entry) as Record<string, unknown>;
    const videoId = typeof video['videoId'] === 'string' ? video['videoId'].trim() : '';
    if (!videoId) return null;
    const atMs = typeof entry['atMs'] === 'number' && Number.isFinite(entry['atMs']) ? entry['atMs'] : 0;
    return {
      atMs,
      video: {
        videoId,
        title: typeof video['title'] === 'string' ? video['title'] : '',
        channel: typeof video['channel'] === 'string' ? video['channel'] : '',
        channelId: typeof video['channelId'] === 'string' ? video['channelId'] : undefined,
        description: typeof video['description'] === 'string' ? video['description'] : '',
        publishedAt: typeof video['publishedAt'] === 'string' ? video['publishedAt'] : null,
        thumbnailUrl: typeof video['thumbnailUrl'] === 'string' ? video['thumbnailUrl'] : null,
      },
    };
  };
  const rows = (value: unknown): YoutubeHistoryVideo[] =>
    (Array.isArray(value) ? value : [])
      .map(row)
      .filter((item): item is YoutubeHistoryVideo => item !== null);
  const searches = (Array.isArray(source['searches']) ? source['searches'] : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .filter((item) => typeof item['query'] === 'string')
    .map((item) => ({
      query: item['query'] as string,
      atMs: typeof item['atMs'] === 'number' && Number.isFinite(item['atMs']) ? item['atMs'] : 0,
    }));
  return {
    searches,
    watched: rows(source['watched']),
    saved: rows(source['saved']),
  };
}

/** `3 min ago` / `yesterday` — the local record is read at a glance. */
export function historyWhen(atMs: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - atMs) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? '1 h ago' : `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/** How much of a title a one-chip line can carry before it stops being a label. */
const CHIP_MAX = 42;

function chipText(text: string): string {
  const clean = text.trim();
  return clean.length > CHIP_MAX ? `${clean.slice(0, CHIP_MAX - 1).trimEnd()}…` : clean;
}

/**
 * The dashboard's line about what this box REMEMBERS.
 *
 * The quota chip answers "can I search?"; this answers "what is here?" — and on
 * a fresh anonymous box it is the only thing the dashboard has to say about
 * YouTube, since there is no account to name and no allowance to spend. A kept
 * video leads (it was a deliberate choice) and a recent question is the fallback,
 * so the line is never empty while the local record holds anything.
 */
export function keptChip(
  history: YoutubeHistory | null | undefined,
): { text: string; hint: string } | null {
  if (!history) return null;
  const saved = history.saved ?? [];
  const searches = history.searches ?? [];
  if (saved.length) {
    const title = (saved[0]?.video?.title ?? '').trim();
    if (title) {
      const more = saved.length > 1 ? ` +${saved.length - 1}` : '';
      return {
        text: `★ ${chipText(title)}${more}`,
        hint: `${saved.length} video(s) kept on this box — no Google account is attached to them.`,
      };
    }
  }
  if (searches.length) {
    const query = (searches[0]?.query ?? '').trim();
    if (query) {
      const more = searches.length > 1 ? ` +${searches.length - 1}` : '';
      return {
        text: `▶️ ${chipText(query)}${more}`,
        hint: `${searches.length} recent question(s) kept on this box — press to search again.`,
      };
    }
  }
  return null;
}

/**
 * The confirmation the page shows before a write: which playlist, what is in it,
 * and that nothing has happened yet.
 */
export function planSentence(plan: YoutubeAddPlan | null, videoTitle: string): string {
  if (!plan) return '';
  if (plan.playlist) {
    return (
      `“${videoTitle}” goes into ${plan.playlist.title} ` +
      `(${itemCountLabel(plan.playlist.itemCount)}, ${privacyLabel(plan.playlist.privacy)}) — ` +
      'nothing is written until you press Add.'
    );
  }
  if (plan.candidates.length) {
    return plan.note ?? `${plan.candidates.length} playlists share that name — pick one:`;
  }
  return plan.note ?? 'That playlist is not on this account any more.';
}

/**
 * A channel this box follows — a LOCAL fact, not a Google subscription.
 *
 * Following writes nothing to anybody's account: no OAuth scope, no
 * subscriptions.insert, no sign-in. The channel, what it has posted and whether
 * somebody has looked at it are three columns in this machine's own database,
 * per profile — which is why a box that has never seen a Google password can
 * still be told when a channel posts.
 */
export interface YoutubeSub {
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  addedMs: number;
  /** When the free uploads feed was last read; null until the first pass. */
  lastPollMs: number | null;
  /** Why the last poll could not read this channel, when it could not. */
  lastError: string | null;
  /** Uploads nobody has opened on this box yet. */
  newCount: number;
  videoCount: number;
  /** The newest upload this box holds, so a row can play it without a read. */
  latest: YoutubeChannelVideo | null;
}

/** One upload, as the channel's own public feed listed it. */
export interface YoutubeChannelVideo {
  channelId: string;
  videoId: string;
  title: string;
  publishedMs: number;
  seen: boolean;
}

/**
 * What a pasted channel question resolved to.
 *
 * A channel id or a `/channel/UC…` link resolves with no credential at all (the
 * uploads feed takes an id); an @handle costs one quota unit and a NAME 100, so
 * the note says what the resolution spent.
 */
export interface YoutubeResolve {
  channel: YoutubeChannel | null;
  candidates: YoutubeChannel[];
  note: string | null;
}

/** What one poll of the follow lists did. */
export interface YoutubePollReport {
  checked: number;
  newVideos: number;
  errors: string[];
}

export interface YoutubeNewChannel {
  channelId: string;
  title: string;
  count: number;
  titles: string[];
}

/**
 * What the shell says when a followed channel posts something.
 *
 * One event carries EVERY channel that had news in a pass, because a bell that
 * rings once per upload turns a channel's launch day into a wall of rows. The
 * follow list is per profile while the bell is app-wide, so the notice names the
 * profile it was followed in.
 */
export interface YoutubeNewNotice {
  profileId: number;
  profileName: string;
  total: number;
  channels: YoutubeNewChannel[];
}

/** `3 new` / `nothing new` — the badge on a followed channel. */
export function followBadge(sub: YoutubeSub | null | undefined): string {
  const count = Math.max(0, Math.floor(sub?.newCount ?? 0));
  if (count === 0) return 'nothing new';
  return count === 1 ? '1 new' : `${count} new`;
}

/**
 * The line under a followed channel's name.
 *
 * It says what the box KNOWS rather than what the feed promised: how many
 * uploads it holds, when the feed was last read, and — when a poll failed — the
 * shell's own sentence instead of a silent old count, because a channel that
 * stopped being readable looks exactly like one that stopped posting.
 */
export function followLine(sub: YoutubeSub, now = Date.now()): string {
  if (sub.lastError) return sub.lastError;
  const held = sub.videoCount === 1 ? '1 upload kept' : `${sub.videoCount} uploads kept`;
  if (sub.lastPollMs === null) return `${held} · first check still to come`;
  return `${held} · checked ${historyWhen(sub.lastPollMs, now)}`;
}

/**
 * The dashboard's line about the channels this box follows.
 *
 * Following is the one YouTube feature with no credential behind it, so this is
 * drawn on a box that has never signed in — a kiosk lands on `/`, and "a channel
 * posted and nobody here has opened it" is the fact that changes what somebody
 * presses next. Null when nothing is followed, so a box that has never used the
 * feature shows no chip rather than a zero.
 */
export function followsChip(
  subs: readonly YoutubeSub[] | null | undefined,
): { text: string; hint: string; fresh: number } | null {
  const rows = (subs ?? []).filter((row) => !!row && !!row.channelId);
  if (rows.length === 0) {
    return null;
  }
  const unseen = (row: YoutubeSub) => Math.max(0, Math.floor(row.newCount ?? 0));
  const fresh = rows.reduce((total, row) => total + unseen(row), 0);
  const channels = rows.length === 1 ? '1 channel followed' : `${rows.length} channels followed`;
  const waiting = rows
    .filter((row) => unseen(row) > 0)
    .sort((a, b) => unseen(b) - unseen(a));
  const named = waiting.slice(0, 2).map((row) => (row.title ?? '').trim() || row.channelId);
  const more = waiting.length - named.length;
  const backlog = fresh
    ? ` — ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''} ${
        waiting.length === 1 ? 'has' : 'have'
      } posted something nobody here has opened`
    : '';
  return {
    text:
      fresh === 0
        ? `${channels} · nothing new`
        : `${channels} · ${plural(fresh, 'new video', 'new videos')}`,
    hint:
      `This box reads these channels' public uploads feeds on its own schedule${backlog}` +
      ' — no Google account and no quota are involved.',
    fresh,
  };
}

/** `Today` / `3 days ago` for an upload's own publish date. */
export function publishedWhen(ms: number, now = Date.now()): string {
  if (!ms) return 'date unknown';
  return historyWhen(ms, now);
}

/** A category YouTube assigns videos to (`videoCategories.list`). */
export interface YoutubeCategory { id: string; title: string }

/** A channel a category browse turned up, with the videos that put it there. */
export interface BrowseChannel {
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  videos: string[];
}

export interface YoutubeBrowse {
  categoryId: string;
  title: string;
  channels: BrowseChannel[];
  fetchedMs: number;
  note: string | null;
  /** YouTube's own cursor for the next page; null on the last one. */
  nextPageToken: string | null;
}

/**
 * One upload of a followed channel, from the channel's own uploads playlist.
 *
 * This is a different source from `YoutubeChannelVideo` (the public uploads
 * feed, newest ~15, no quota): this one pages all the way back at one quota unit
 * per page, and carries the DESCRIPTION — which is what an analysis reads, and
 * why analysing a listed episode costs nothing.
 */
export interface YoutubeEpisode {
  videoId: string;
  title: string;
  description: string;
  publishedMs: number;
  thumbnailUrl: string | null;
}

export interface YoutubeEpisodes {
  channelId: string;
  title: string;
  videos: YoutubeEpisode[];
  fetchedMs: number;
  /** The cursor for the page after this one; null on the last. */
  nextPageToken: string | null;
  note: string | null;
}

/**
 * A section of an episode, at the timestamp the CREATOR wrote.
 *
 * YouTube's API publishes no transcript (captions download is owner-only), so a
 * section is a chapter line from the description — never a timestamp a model
 * invented, because a wrong one is a link that plays the wrong minute.
 */
export interface EpisodeSegment {
  startMs: number;
  title: string;
}

/**
 * What one episode is about, kept per video on this box.
 *
 * `segmentSource` says where the sections came from: `description` when the
 * creator wrote chapters, `none` when they did not — which is the honest answer
 * rather than a section list invented from a title.
 */
export interface YoutubeEpisodeAnalysis {
  videoId: string;
  title: string;
  summary: string;
  topics: string[];
  segments: EpisodeSegment[];
  segmentSource: 'description' | 'none' | string;
  atMs: number;
  model: string | null;
  note: string | null;
  /**
   * `audio` when the model read the episode's own spoken words, `none` when it
   * read only the description. A summary of what was SAID and a summary of what
   * the creator typed are different claims, so the row never shows them alike.
   */
  transcriptSource: 'audio' | 'none' | string;
  transcriptChars: number;
  transcriptWords: number;
  descriptionHash: string;
}

/**
 * What this box has of one episode's own audio, transcribed on this machine.
 *
 * The transcript itself stays a file beside the audio; this is the record the
 * page draws — how much of it there is, and the opening of it.
 */
export interface YoutubeTranscript {
  videoId: string;
  source: 'audio' | string;
  chars: number;
  words: number;
  excerpt: string;
  atMs: number;
  note: string | null;
}

/** One sentence for a transcript row: how much speech, read where. */
export function transcriptLine(record: YoutubeTranscript | null | undefined): string {
  if (!record) return '';
  const words = record.words > 0 ? `${record.words.toLocaleString()} word(s)` : `${record.chars.toLocaleString()} character(s)`;
  return `Transcript: ${words} of the episode's own audio, read on this machine.`;
}

/** `12:34` / `1:02:09` — a section's start, the way YouTube writes one. */
export function chapterStamp(ms: number): string {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const two = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${two}`;
  return `${minutes}:${two}`;
}

/**
 * A stable colour per category id: six tones keyed by the ID, not the label, so
 * a category keeps its colour on every build and a renamed one does not move.
 * A row of colours reads as places to go; a row of grey buttons reads as a
 * filter.
 */
export function categoryTone(id: string): number {
  let hash = 0;
  const key = (id || '').trim();
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % 6;
}
