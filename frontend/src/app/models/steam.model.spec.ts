import {
  playersLabel,
  platformLabel,
  youTubeEmbedUrl,
  youTubeVideoId,
} from './steam.model';

describe('Steam model', () => {
  it('says a count it could not read differently from zero players', () => {
    expect(playersLabel(null)).toBe('player count not read');
    expect(playersLabel(undefined)).toBe('player count not read');
    expect(playersLabel(0)).toBe('nobody playing right now');
    expect(playersLabel(1)).toBe('1 playing now');
    expect(playersLabel(12_345)).toBe('12,345 playing now');
    // A negative is not a count; it reads as zero rather than as "-3 playing".
    expect(playersLabel(-5)).toBe('nobody playing right now');
  });

  it('names only the platforms the store lists', () => {
    expect(platformLabel(['Windows', 'macOS', 'Linux'])).toBe('Windows · macOS · Linux');
    expect(platformLabel(['Linux'])).toBe('Linux');
    expect(platformLabel([])).toBe('');
    expect(platformLabel(null)).toBe('');
    expect(platformLabel(['Windows', ''])).toBe('Windows');
  });

  it('reads the video id a store announcement links, and nothing else', () => {
    expect(youTubeVideoId('https://www.youtube.com/watch?v=abc123XYZ_-')).toBe('abc123XYZ_-');
    expect(youTubeVideoId('https://youtu.be/abc123XYZ_-?t=30')).toBe('abc123XYZ_-');
    expect(youTubeVideoId('https://www.youtube.com/shorts/abc123XYZ_-')).toBe('abc123XYZ_-');
    expect(youTubeVideoId('https://www.youtube.com/embed/abc123XYZ_-')).toBe('abc123XYZ_-');
    expect(youTubeVideoId('https://m.youtube.com/watch?v=abc123XYZ_-')).toBe('abc123XYZ_-');
    // A store page, another host, or a malformed URL is a LINK, not a video.
    expect(youTubeVideoId('https://store.steampowered.com/news/1')).toBeNull();
    expect(youTubeVideoId('https://notyoutube.com/watch?v=abc123XYZ_-')).toBeNull();
    expect(youTubeVideoId('not a url')).toBeNull();
    expect(youTubeVideoId(null)).toBeNull();
    expect(youTubeEmbedUrl('abc123XYZ_-')).toContain('/embed/abc123XYZ_-');
  });
});
