import type { EpgEntry } from '../models/epg-entry.model';
import type { SteamLibrary } from '../models/steam.model';
import type { TwitchFollow, TwitchGame } from '../models/twitch.model';
import type { UpcomingTitle } from '../models/upcoming-guide.model';

/**
 * Plain-text page facts for the shared "Ask AI" panel. Each builder is pure
 * and bounded: the local model gets only what the page already shows, clipped
 * so the prompt stays small and fast on a CPU-only box.
 */

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function numeric(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return null;
}

/** One TV guide airing in the Show Details modal. */
export function tvShowAiContext(
  show: EpgEntry | null | undefined,
  channelName: string | null | undefined,
): string {
  if (!show || !show.title) {
    return '';
  }
  const lines = [`Show: ${show.title}`];
  if (channelName) {
    lines.push(`Channel: ${channelName}`);
  }
  const start = numeric(show.start_time ?? show.startTime);
  const end = numeric(show.end_time ?? show.endTime);
  if (start || end) {
    lines.push(`Time: ${start ?? '?'} to ${end ?? '?'}`);
  }
  if (show.episodeTitle) {
    lines.push(`Episode: ${show.episodeTitle}`);
  }
  if (show.seasonNum) {
    lines.push(`Season: ${show.seasonNum}`);
  }
  if (show.rating) {
    lines.push(`Rating: ${show.rating}`);
  }
  const genres = show.genres?.length
    ? show.genres
    : show.category
      ? [show.category]
      : [];
  if (genres.length) {
    lines.push(`Genres: ${genres.join(', ')}`);
  }
  if (show.description) {
    lines.push(`Description: ${clip(show.description, 1200)}`);
  }
  return lines.join('\n');
}

/** The Coming up page's visible titles. */
export function upcomingAiContext(titles: UpcomingTitle[], limit = 25): string {
  if (!titles.length) {
    return '';
  }
  const rows = titles.slice(0, limit).map((title) => {
    const parts = [`- ${title.title} (${title.kind})`];
    if (title.genres.length) {
      parts.push(`genres: ${title.genres.join(', ')}`);
    }
    if (title.rating) {
      parts.push(`rating: ${title.rating}`);
    }
    const next = title.airings[0];
    if (next) {
      parts.push(`next: ${new Date(next.startMs).toISOString()} on ${next.channelName}`);
    }
    if (title.description) {
      parts.push(clip(title.description, 180));
    }
    return parts.join(' | ');
  });
  const shown = Math.min(titles.length, limit);
  return [`Coming up TV titles (${shown} of ${titles.length} shown):`, ...rows].join('\n');
}

/** The Gaming page's follows, Steam library and what Twitch is watching. */
export function gamingAiContext(
  follows: TwitchFollow[],
  library: SteamLibrary | null,
  topGames: TwitchGame[] = [],
): string {
  const lines: string[] = [];
  if (follows.length) {
    lines.push(`Twitch channels followed (${follows.length}):`);
    for (const follow of follows.slice(0, 30)) {
      const name = follow.displayName || follow.login;
      if (follow.live) {
        const bits = ['LIVE', `${follow.viewers} viewers`];
        if (follow.gameName) {
          bits.push(`playing ${follow.gameName}`);
        }
        if (follow.streamTitle) {
          bits.push(clip(follow.streamTitle, 100));
        }
        lines.push(`- ${name} — ${bits.join(', ')}`);
      } else {
        lines.push(`- ${name} — offline${follow.gameName ? `, usually ${follow.gameName}` : ''}`);
      }
    }
  }
  const games = library?.games ?? [];
  if (games.length) {
    lines.push(`Steam library (most played, ${Math.min(games.length, 15)} of ${games.length} shown):`);
    for (const game of games.slice(0, 15)) {
      const hours = Math.round(game.playtimeMinutes / 6) / 10;
      const recent =
        game.playtimeTwoWeeks > 0
          ? `, ${Math.round(game.playtimeTwoWeeks / 6) / 10} h in the last two weeks`
          : '';
      lines.push(`- ${game.name} — ${hours} h total${recent}`);
    }
  }
  if (topGames.length) {
    lines.push(`Top games on Twitch now: ${topGames.slice(0, 10).map((g) => g.name).join(', ')}`);
  }
  return lines.join('\n');
}
