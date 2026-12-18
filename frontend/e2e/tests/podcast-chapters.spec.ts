import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedLocalMedia } from '../fixtures/local-media';

/**
 * Podcast topic markers on the playback timeline.
 *
 * The shell's capture pipeline writes chapter markers for each captured
 * episode (`podcast_ai_episodes` rows carry `chapters`). This spec stubs that
 * IPC and pins the user-visible contract:
 *   1. A summarized episode lists its topics with their start times.
 *   2. Clicking a topic starts the episode in the mini player.
 *   3. The mini player's timeline renders the markers as a rail.
 *
 * In the shell every Angular HTTP call routes through plugin-http, so the stub
 * answers that protocol too (body chunks carry a trailing 0; a lone trailing 1
 * closes the stream) — the feed itself comes from the episode's own origin.
 */

const SUB = {
  id: 201,
  feedUrl: 'https://feeds.example.test/chapters.xml',
  title: 'Chapters Show',
  author: 'Host Person',
  image: 'https://img.example.test/chapters.png',
  description: 'A show with a topic timeline.',
  subscribedAt: '2026-08-01T00:00:00.000Z',
};

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Chapters Show</title>
  <item>
    <title>Episode with topics</title>
    <link>https://feeds.example.test/chapters/ep1</link>
    <enclosure url="https://audio-cdn.test/topics.mp3" type="audio/mpeg" length="0"/>
    <pubDate>2026-08-30T08:00:00Z</pubDate>
  </item>
</channel></rss>`;

const AI_ROW = {
  episodeId: 'https://feeds.example.test/chapters.xml#ep1',
  feedUrl: 'https://feeds.example.test/chapters.xml',
  podcastTitle: 'Chapters Show',
  title: 'Episode with topics',
  link: 'https://feeds.example.test/chapters/ep1',
  audioUrl: 'https://audio-cdn.test/topics.mp3',
  published: '2026-08-30T08:00:00Z',
  publishedMs: 1_787_155_200_000,
  durationSeconds: 1800,
  filePath: 'C:/podcast-cache/deadbeef.mp3',
  downloadState: 'downloaded',
  downloadError: null,
  bytes: 24_000_000,
  transcriptState: 'done',
  transcriptError: null,
  transcriptChars: 20_000,
  summary: 'A conversation about hardware, testing and lunar dust.',
  summaryModel: 'qwen3.5:latest',
  summarizedMs: 1_792_600_000_000,
  chapters: [
    { startSeconds: 0, title: 'Cold open' },
    { startSeconds: 754, title: 'Interview: Ada Lovelace' },
  ],
  chaptersMs: 1_792_600_000_000,
  wanted: true,
  requested: false,
  updatedMs: 1_792_600_000_000,
};

const INIT_SHELL_STUB = `
  (() => {
    const calls = [];
    const json = (obj, status = 200) => ({
      status,
      statusText: 'OK',
      url: 'stub://local',
      headers: [['content-type', 'application/json']],
      bodyText: JSON.stringify(obj),
    });
    const xml = () => ({
      status: 200,
      statusText: 'OK',
      url: 'stub://feed',
      headers: [['content-type', 'application/rss+xml']],
      bodyText: ${JSON.stringify(FEED_XML)},
    });
    const respondHttp = (clientConfig) => {
      const url = String(clientConfig.url || '');
      if (url.includes('chapters.xml')) return xml();
      if (url.includes('/api/config')) return json({});
      if (url.includes('/health')) return json({ status: 'ok' });
      if (/favorites|feeds|podcasts|radio|weather|missing|alerts|stations/.test(url)) return json([]);
      return json({});
    };
    let rid = 1;
    const pending = new Map();
    const bodyReads = new Map();
    const invoke = (cmd, args = {}) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case 'plugin:http|fetch': {
          const id = rid++;
          pending.set(id, respondHttp(args.clientConfig || {}));
          return Promise.resolve(id);
        }
        case 'plugin:http|fetch_send': {
          const rec = pending.get(args.rid) || json({}, 500);
          const bodyRid = rid++;
          pending.set(bodyRid, rec);
          return Promise.resolve({
            status: rec.status,
            statusText: rec.statusText,
            url: rec.url,
            headers: rec.headers,
            rid: bodyRid,
          });
        }
        case 'plugin:http|fetch_read_body': {
          const reads = (bodyReads.get(args.rid) ?? 0) + 1;
          bodyReads.set(args.rid, reads);
          if (reads === 1) {
            const rec = pending.get(args.rid) || { bodyText: '' };
            const bytes = new TextEncoder().encode(rec.bodyText);
            const out = new Uint8Array(bytes.length + 1);
            out.set(bytes, 0);
            out[bytes.length] = 0;
            return Promise.resolve(out);
          }
          return Promise.resolve(new Uint8Array([1]));
        }
        case 'plugin:http|fetch_cancel':
        case 'plugin:http|fetch_cancel_body':
          return Promise.resolve();
        case 'plugin:event|listen':
          return Promise.resolve(1);
        case 'podcast_ai_episodes':
          return Promise.resolve(${JSON.stringify([AI_ROW])});
        case 'podcast_ai_refresh':
          return Promise.resolve(${JSON.stringify([AI_ROW])});
        case 'podcast_ai_request':
          return Promise.resolve(${JSON.stringify([AI_ROW])});
        default:
          return Promise.resolve(null);
      }
    };
    const w = window;
    w.__TAURI_INTERNALS__ = { invoke, transformCallback: (cb) => cb };
    w.__TAURI_PLATFORM__ = w.__TAURI_PLATFORM__ ?? { type: 'linux' };
    w.__shellStub = { calls };
  })();
`;

test.describe('Podcast playback topics', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
    await seedLocalMedia(page, { 'podcast-subscriptions': [SUB] });
    await page.addInitScript(INIT_SHELL_STUB);
  });

  test('lists an episode’s topics and jumps to one in the mini player', async ({ page }) => {
    await page.goto('/podcasts/subscribed');

    const card = page.locator('.podcast-card').filter({ hasText: 'Chapters Show' });
    await expect(card).toBeVisible();

    // Topics are part of the AI summary panel.
    await card.locator('.episode-ai__details summary').click();
    const chips = card.locator('.topic-chip');
    await expect(chips).toHaveCount(2);
    await expect(chips.nth(0)).toContainText('0:00 Cold open');
    await expect(chips.nth(1)).toContainText('12:34 Interview: Ada Lovelace');
    await expect(chips.nth(1)).toHaveAttribute('title', 'Play from 12:34');

    // Activate with the keyboard: the chip sits near the bottom of the card,
    // where the fixed kiosk bar can cover a pointer click.
    await chips.nth(1).focus();
    await page.keyboard.press('Enter');

    // The episode starts and the timeline shows the same markers as a rail.
    await expect(page.locator('.mini-player')).toBeVisible();
    await expect(page.locator('.mini-player__audio')).toHaveAttribute(
      'src',
      'https://audio-cdn.test/topics.mp3',
    );
    await expect(page.locator('.mini-player app-podcast-chapter-rail')).toBeVisible();
    await expect(page.locator('.mini-player .chapter-rail__seg')).toHaveCount(2);
    await expect(page.locator('.mini-player .chapter-chip').nth(1)).toContainText(
      'Interview: Ada Lovelace',
    );
  });

  test('hides the topics when the episode has no timeline yet', async ({ page }) => {
    await page.addInitScript(`
      (() => {
        const original = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (cmd, args) =>
          cmd === 'podcast_ai_episodes'
            ? Promise.resolve([${JSON.stringify({ ...AI_ROW, chapters: null, chaptersMs: null })}])
            : original(cmd, args);
      })();
    `);
    await page.goto('/podcasts/subscribed');

    const card = page.locator('.podcast-card').filter({ hasText: 'Chapters Show' });
    await card.locator('.episode-ai__details summary').click();
    await expect(card.locator('.topic-chip')).toHaveCount(0);
  });
});
