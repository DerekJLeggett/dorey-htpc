import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * The diagnostics page, against the LIVE app.
 *
 * What is pinned is the page itself: every check row draws, the buttons answer,
 * and Copy report says what it did — on a LAN gateway served over plain HTTP the
 * async clipboard can be refused, so a fallback note or the report box must
 * appear rather than a silent no-op. The host values are not asserted here; the
 * unit tests pin the row rules and a shellless browser legitimately says
 * "Unavailable" for most of them.
 */
test.describe('Diagnostics page', () => {
  test('lists the checks and answers Copy report', async ({ page }) => {
    await page.goto('/diagnostics');
    await expect(page.getByRole('heading', { name: 'Diagnostics', level: 1 })).toBeVisible();
    await expect(page.locator('.diag-table tbody tr')).not.toHaveCount(0);
    await expect(page.getByRole('rowheader', { name: 'This screen' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Copy report' })).toBeEnabled();

    await page.getByRole('button', { name: 'Copy report' }).click();
    await expect(page.locator('.diag-note[role="status"]')).toContainText(/copied|select and copy/i);

    const save = page.getByRole('button', { name: 'Save report to file' });
    await expect(save).toBeEnabled();
    const downloadPromise = page.waitForEvent('download');
    await save.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^thedorey-diagnostics-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.txt$/);
    const saved = await download.path();
    expect(saved).toBeTruthy();
    expect(readFileSync(saved as string, 'utf8')).toContain('TheDorey diagnostics');
    await expect(page.locator('.diag-note[role="status"]')).toContainText(/Report saved as/);

    const auto = page.getByRole('checkbox', { name: 'Auto-refresh' });
    await expect(auto).not.toBeChecked();
    await auto.check();
    await expect(auto).toBeChecked();
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    await auto.uncheck();
    await expect(auto).not.toBeChecked();

    await expect(page.getByRole('link', { name: 'Back to About' })).toBeVisible();
  });
});
