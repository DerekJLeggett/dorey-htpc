import { describe, expect, it } from 'vitest';
import { BACKUP_FORMAT, backupCounts, backupSummaryLine } from './backup-summary.util';

const file = (tables: Record<string, unknown[]>) => ({
  format: BACKUP_FORMAT,
  version: 1,
  tables,
});

describe('backupCounts', () => {
  it('counts profiles, favorites, subscriptions, schedule, recordings and settings', () => {
    const counts = backupCounts(
      file({
        profiles: [{}, {}],
        favorites: [{}],
        feed_subscriptions: [{}, {}],
        podcast_subscriptions: [{}],
        dvr_schedules: [{}, {}, {}],
        series_rules: [{}],
        recordings: [{}, {}, {}, {}],
        station_mappings: [{}],
        prefs: [{ key: 'briefing_language:1', value: 'en' }, { key: 'youtube_api_key', value: 'x' }],
      }),
    );
    expect(counts).toEqual({
      profiles: 2,
      favorites: 1,
      subscriptions: 3,
      schedules: 3,
      seriesRules: 1,
      recordings: 4,
      settings: 2,
    });
  });

  it('does not count credentials in prefs, matching the shell that writes the file', () => {
    const counts = backupCounts(
      file({
        profiles: [{}],
        prefs: [
          { key: 'youtube_api_key', value: 'x' },
          { key: 'twitch_client_secret', value: 'x' },
          { key: 'steam_session', value: 'x' },
          { key: 'tts_voice', value: 'en' },
        ],
      }),
    );
    expect(counts?.settings).toBe(1);
  });

  it('rejects JSON that is not a TheDorey backup', () => {
    expect(backupCounts(null)).toBeNull();
    expect(backupCounts({ tables: {} })).toBeNull();
    expect(backupCounts({ format: 'other', tables: {} })).toBeNull();
    expect(backupCounts({ format: BACKUP_FORMAT, tables: [] })).toBeNull();
  });
});

describe('backupSummaryLine', () => {
  it('lists only the non-zero roles with singular words', () => {
    expect(
      backupSummaryLine({
        profiles: 1,
        favorites: 1,
        subscriptions: 0,
        schedules: 2,
        seriesRules: 0,
        recordings: 0,
        settings: 0,
      }),
    ).toBe('1 profile, 1 favorite, 2 scheduled recordings');
  });

  it('says so when nothing is carried', () => {
    expect(
      backupSummaryLine({
        profiles: 0,
        favorites: 0,
        subscriptions: 0,
        schedules: 0,
        seriesRules: 0,
        recordings: 0,
        settings: 0,
      }),
    ).toBe('no rows');
  });
});
