import { describe, expect, it } from 'vitest';

import {
  durationLabel,
  embedChannelUrl,
  embedUrl,
  igdbLabel,
  kindLabel,
  playable,
  twitchConnectionChip,
  twitchFollowsChip,
  viewersLabel,
  viewsLabel,
} from './twitch.model';
import type { TwitchFollow, TwitchGame, TwitchStatus, TwitchVideo } from './twitch.model';

function follow(overrides: Partial<TwitchFollow> = {}): TwitchFollow {
  return {
    channelId: '1',
    login: 'channel',
    displayName: 'Channel',
    thumbnailUrl: null,
    addedMs: 0,
    live: false,
    viewers: 0,
    streamTitle: null,
    gameName: null,
    ...overrides,
  };
}

function status(overrides: Partial<TwitchStatus> = {}): TwitchStatus {
  return {
    configured: true,
    canMint: false,
    needsAuthorization: false,
    connected: false,
    expiresAtMs: null,
    searchNote: '',
    note: null,
    ...overrides,
  };
}

function video(viewable: string): TwitchVideo {
  return {
    id: 'v1',
    title: 'T',
    channel: 'C',
    channelLogin: 'c',
    url: 'https://twitch.tv/videos/v1',
    thumbnailUrl: null,
    publishedAt: null,
    durationSeconds: 60,
    viewCount: 0,
    kind: 'archive',
    viewable,
    language: null,
  };
}

describe('twitch model formatting helpers', () => {
  it('builds embed URLs with the page hostname and encoded ids', () => {
    expect(embedUrl('abc 123', 'kiosk.local')).toBe(
      'https://player.twitch.tv/?video=vabc%20123&parent=kiosk.local&autoplay=true',
    );
    expect(embedUrl('v1', '  ')).toBe(
      'https://player.twitch.tv/?video=vv1&parent=localhost&autoplay=true',
    );
    expect(embedChannelUrl(' Some_Login ', 'box.local')).toBe(
      'https://player.twitch.tv/?channel=Some_Login&parent=box.local&autoplay=true',
    );
    expect(embedChannelUrl('', '')).toBe(
      'https://player.twitch.tv/?channel=&parent=localhost&autoplay=true',
    );
  });

  it('formats durations, views and viewers with thresholds and zero labels', () => {
    expect(durationLabel(0)).toBe('0:00');
    expect(durationLabel(-5)).toBe('0:00');
    expect(durationLabel(Number.NaN)).toBe('0:00');
    expect(durationLabel(59)).toBe('0:59');
    expect(durationLabel(754)).toBe('12:34');
    expect(durationLabel(3600)).toBe('1:00:00');
    expect(durationLabel(3723)).toBe('1:02:03');

    expect(viewsLabel(0)).toBe('no views yet');
    expect(viewsLabel(-10)).toBe('no views yet');
    expect(viewsLabel(1)).toBe('1 view');
    expect(viewsLabel(12)).toBe('12 views');
    expect(viewsLabel(1000)).toBe('1K views');
    expect(viewsLabel(1200)).toBe('1.2K views');
    expect(viewsLabel(2_500_000)).toBe('2.5M views');

    expect(viewersLabel(0)).toBe('nobody watching yet');
    expect(viewersLabel(Number.NaN)).toBe('nobody watching yet');
    expect(viewersLabel(1)).toBe('1 watching');
    expect(viewersLabel(12_345)).toBe('12.3K watching');
    expect(viewersLabel(1_200_000)).toBe('1.2M watching');
  });

  it('labels kinds, playable videos and IGDB ids', () => {
    expect(kindLabel('archive')).toBe('Broadcast');
    expect(kindLabel('HIGHLIGHT')).toBe('Highlight');
    expect(kindLabel('upload')).toBe('Upload');
    expect(kindLabel('live')).toBe('live');
    expect(kindLabel('')).toBe('Video');

    expect(playable(video('public'))).toBe(true);
    expect(playable(video('private'))).toBe(false);

    expect(igdbLabel({ id: '1', name: 'Game', boxArtUrl: null, igdbId: ' 123 ' })).toBe('IGDB #123');
    expect(igdbLabel({ id: '1', name: 'Game', boxArtUrl: null, igdbId: '' })).toBe('');
    expect(igdbLabel(null)).toBe('');
    expect(igdbLabel(undefined)).toBe('');
  });
});

describe('twitch status chips', () => {
  it('describes unconfigured, needs-authorization, connected and ready states', () => {
    expect(twitchConnectionChip(null)).toBeNull();
    expect(twitchConnectionChip(undefined)).toBeNull();
    expect(twitchConnectionChip(status({ configured: false }))).toBeNull();

    const needsAuth = twitchConnectionChip(status({ needsAuthorization: true }));
    expect(needsAuth).toMatchObject({ text: 'Twitch needs authorizing', warn: true });
    expect(needsAuth?.hint).toContain('twitch.tv/activate');

    const confidential = twitchConnectionChip(status({ connected: true, canMint: true }));
    expect(confidential).toMatchObject({ text: 'Twitch connected', warn: false });
    expect(confidential?.hint).toContain('Confidential app');

    const publicApp = twitchConnectionChip(status({ connected: true, canMint: false }));
    expect(publicApp?.hint).toContain('Public app');

    const ready = twitchConnectionChip(status());
    expect(ready).toMatchObject({ text: 'Twitch ready', warn: false });
    expect(ready?.hint).toContain('first search mints');
  });

  it('summarises followed channels, filtering invalid rows and naming live ones', () => {
    expect(twitchFollowsChip(null)).toBeNull();
    expect(twitchFollowsChip([])).toBeNull();
    expect(twitchFollowsChip([{ ...follow(), channelId: '' }])).toBeNull();

    const quiet = twitchFollowsChip([
      follow({ channelId: '1', login: 'a' }),
      follow({ channelId: '2', login: 'b' }),
    ]);
    expect(quiet).toMatchObject({ text: '2 channels · nobody live', live: 0 });
    expect(quiet?.hint).toContain('no account is involved');

    const single = twitchFollowsChip([
      follow({ channelId: '1', login: 'a', displayName: 'Alpha', live: true }),
    ]);
    expect(single).toMatchObject({ text: '1 channel · 1 live', live: 1 });
    expect(single?.hint).toContain('Alpha is live');

    const many = twitchFollowsChip([
      follow({ channelId: '1', displayName: 'Alpha', live: true }),
      follow({ channelId: '2', displayName: 'Beta', live: true }),
      follow({ channelId: '3', displayName: '', login: 'gamma', live: true }),
      follow({ channelId: '4', displayName: 'Delta', live: false }),
    ]);
    expect(many).toMatchObject({ text: '4 channels · 3 live', live: 3 });
    expect(many?.hint).toContain('Alpha, Beta and 1 more are live');

    const fallbacks = twitchFollowsChip([
      follow({ channelId: '1', displayName: '  ', login: '  ', live: true }),
      follow({ channelId: '2', displayName: '', login: ' login ', live: true }),
      follow({ channelId: '3', displayName: '', login: '', live: true }),
    ]);
    expect(fallbacks?.hint).toContain('1, login and 1 more are live');
  });
});
