import { describe, expect, it } from 'vitest';

import { gamingAiContext, tvShowAiContext, upcomingAiContext } from './ai-context.util';
import type { TwitchFollow } from '../models/twitch.model';
import type { UpcomingTitle } from '../models/upcoming-guide.model';

const FOLLOW: TwitchFollow = {
  channelId: '1',
  login: 'shroud',
  displayName: 'shroud',
  thumbnailUrl: null,
  addedMs: 1,
  live: true,
  viewers: 12000,
  streamTitle: 'ranked',
  gameName: 'VALORANT',
};

const TITLE: UpcomingTitle = {
  key: 'movie-1',
  title: 'Deep Sea',
  kind: 'movie',
  genres: ['Documentary'],
  rating: 'PG',
  description: 'Life under the waves.',
  programId: 'p1',
  airings: [
    {
      stationId: 'DEMO',
      channelName: 'Demo',
      startMs: Date.UTC(2030, 0, 1, 20, 0),
      endMs: Date.UTC(2030, 0, 1, 22, 0),
      recordable: true,
      streamUrl: null,
    },
  ],
};

describe('AI page context builders', () => {
  it('builds a TV show context with channel, genres and description', () => {
    const text = tvShowAiContext(
      {
        title: 'Evening News',
        description: 'The day in review.',
        start_time: '2030-01-01T20:00:00Z',
        end_time: '2030-01-01T21:00:00Z',
        category: 'News',
        rating: 'TV-PG',
      },
      'Demo 5',
    );
    expect(text).toContain('Show: Evening News');
    expect(text).toContain('Channel: Demo 5');
    expect(text).toContain('Genres: News');
    expect(text).toContain('Description: The day in review.');
    expect(tvShowAiContext(null, 'Demo 5')).toBe('');
  });

  it('caps the Coming up context and keeps each title compact', () => {
    const titles = Array.from({ length: 30 }, (_, i) => ({ ...TITLE, title: `Show ${i}` }));
    const text = upcomingAiContext(titles);
    expect(text).toContain('25 of 30 shown');
    expect(text).toContain('- Show 0 (movie) | genres: Documentary | rating: PG');
    expect(text).not.toContain('Show 29');
  });

  it('builds the Gaming context from follows, Steam games and top games', () => {
    const text = gamingAiContext(
      [FOLLOW, { ...FOLLOW, displayName: 'offlineguy', live: false, viewers: 0, streamTitle: null }],
      {
        signedIn: true,
        steamId: '1',
        games: [
          { appId: 1, name: 'Dota 2', playtimeMinutes: 600, playtimeTwoWeeks: 120, lastPlayedMs: null, iconUrl: null, headerUrl: null },
        ],
        totalMinutes: 600,
        note: null,
      },
      [{ id: 'g1', name: 'Just Chatting', boxArtUrl: null, igdbId: null }],
    );
    expect(text).toContain('- shroud — LIVE, 12000 viewers, playing VALORANT, ranked');
    expect(text).toContain('- offlineguy — offline');
    expect(text).toContain('- Dota 2 — 10 h total, 2 h in the last two weeks');
    expect(text).toContain('Top games on Twitch now: Just Chatting');
  });
});
