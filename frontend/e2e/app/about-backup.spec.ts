import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

/**
 * About → Connection & Storage → Backup & Restore, against the LIVE app.
 *
 * The live box holds real data, so this spec NEVER confirms a restore. It
 * proves three things that need no write: the shell builds a backup (read-only)
 * without API keys, the page saves that file through the browser's own
 * download, and a picked file is read and shown before the second press that
 * would restore it. A file that is not a backup is refused at the picker.
 */

const BACKUP_FORMAT = 'thedorey-backup';

test.describe('About → Backup & Restore', () => {
  test('downloads a backup without credentials and confirms a picked file', async ({
    page,
    request,
  }) => {
    const answer = await request.post('/__lan/ipc/backup_create', { data: {} });
    test.skip(!answer.ok(), 'this shell has no backup_create command — deploy a build that has it');

    await page.goto('/about?tab=connection');
    const card = page.locator('[data-backup-card]');
    await expect(card).toBeVisible();

    // One press saves one JSON file the shell built from the box's own data.
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      card.getByRole('button', { name: 'Download backup' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(
      /^thedorey-backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.json$/,
    );
    const path = await download.path();
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      format: string;
      version: number;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    expect(parsed.format).toBe(BACKUP_FORMAT);
    expect(parsed.version).toBe(1);
    for (const table of [
      'profiles',
      'favorites',
      'radio_subscriptions',
      'podcast_subscriptions',
      'feed_subscriptions',
      'dvr_schedules',
      'series_rules',
      'recordings',
      'prefs',
    ]) {
      expect(Array.isArray(parsed.tables[table]), `${table} is in the backup`).toBe(true);
    }
    // A box always has at least the Default profile, and no key leaves the box.
    expect(parsed.tables['profiles'].length).toBeGreaterThan(0);
    for (const pref of parsed.tables['prefs']) {
      expect(String(pref['key']), 'a credential leaked into the backup').not.toMatch(
        /key|secret|token|password|passwd|credential|session/i,
      );
    }
    await expect(card.locator('[data-backup-notice]')).toContainText(
      /Saved thedorey-backup-.*\.json/,
    );

    const picker = card.locator('input[type="file"]');

    // Not a backup: refused right here, before any command reaches the box.
    await picker.setInputFiles({
      name: 'not-a-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"hello":"world"}'),
    });
    await expect(card.locator('[data-backup-error]')).toContainText('not a TheDorey backup');
    await expect(card.locator('.backup-confirm')).toHaveCount(0);

    // A backup file is counted and waits for the second press; Cancel leaves
    // the box exactly as it was.
    const sample = {
      format: BACKUP_FORMAT,
      version: 1,
      created_at_ms: Date.now(),
      app_version: 'test',
      tables: {
        profiles: [{ id: 1, name: 'Default', icon: 'person', created_at_ms: 1 }],
        favorites: [{}, {}],
        prefs: [],
      },
    };
    await picker.setInputFiles({
      name: 'sample.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(sample)),
    });
    const confirm = card.locator('.backup-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('sample.json');
    await expect(confirm).toContainText('1 profile, 2 favorites');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
  });
});
