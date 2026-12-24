/**
 * Count what a backup file carries, and word it as one line (About → Connection
 * & Storage → Backup & Restore).
 *
 * A pure reader of the file's own JSON, so the page can say what a picked file
 * holds BEFORE the restore runs. The shell writes `tables` as a map of table
 * name to rows, and leaves credentials out of `prefs`; this applies the same
 * rule so a count cannot promise a key that will not be restored.
 */

/** The rows a TheDorey backup carries, by the role the page names. */
export interface BackupCounts {
  profiles: number;
  favorites: number;
  subscriptions: number;
  schedules: number;
  seriesRules: number;
  recordings: number;
  settings: number;
}

/** What a backup file calls itself; the shell's `backup::FORMAT`. */
export const BACKUP_FORMAT = 'thedorey-backup';

const SECRET_KEY = /key|secret|token|password|passwd|credential|session/i;

const SUBSCRIPTION_TABLES = [
  'radio_subscriptions',
  'youtube_subscriptions',
  'twitch_follows',
  'podcast_subscriptions',
  'feed_subscriptions',
];

function rows(tables: Record<string, unknown>, name: string): unknown[] {
  const value = tables[name];
  return Array.isArray(value) ? value : [];
}

function isSecretPref(row: unknown): boolean {
  const key = row && typeof row === 'object' ? (row as { key?: unknown }).key : undefined;
  return typeof key === 'string' && SECRET_KEY.test(key);
}

/** Counts from a parsed backup (or any JSON), or null when it is not one. */
export function backupCounts(payload: unknown): BackupCounts | null {
  if (!payload || typeof payload !== 'object') return null;
  const { format, tables } = payload as { format?: unknown; tables?: unknown };
  if (format !== BACKUP_FORMAT) return null;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) return null;
  const t = tables as Record<string, unknown>;
  const prefs = rows(t, 'prefs').filter((row) => !isSecretPref(row)).length;
  return {
    profiles: rows(t, 'profiles').length,
    favorites: rows(t, 'favorites').length,
    subscriptions: SUBSCRIPTION_TABLES.reduce((n, name) => n + rows(t, name).length, 0),
    schedules: rows(t, 'dvr_schedules').length,
    seriesRules: rows(t, 'series_rules').length,
    recordings: rows(t, 'recordings').length,
    settings: prefs + rows(t, 'station_mappings').length + rows(t, 'iptv_epg_map').length,
  };
}

/** "2 profiles, 51 favorites, 3 settings" — zeros are left out. */
export function backupSummaryLine(counts: BackupCounts): string {
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(counts.profiles, 'profile', 'profiles');
  add(counts.favorites, 'favorite', 'favorites');
  add(counts.subscriptions, 'subscription', 'subscriptions');
  add(counts.schedules, 'scheduled recording', 'scheduled recordings');
  add(counts.seriesRules, 'series rule', 'series rules');
  add(counts.recordings, 'recording in the library', 'recordings in the library');
  add(counts.settings, 'setting', 'settings');
  return parts.length ? parts.join(', ') : 'no rows';
}
