import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * The About page's browser-mode surfaces: platform download links and the
 * desktop-shell-only Updates card staying hidden outside the Tauri shell
 * (the update state starts 'unsupported' in a plain browser).
 */
test.describe('About page downloads', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  test('offers Linux and Windows installers in browser mode', async ({ page }) => {
    await page.goto('/about');

    const deb = page.locator('a[data-desktop-deb]');
    await expect(deb).toBeVisible();
    await expect(deb).toHaveAttribute('href', '/downloads/thedorey-desktop-amd64.deb');
    await expect(deb).toHaveAttribute('download', '');

    const arm64 = page.locator('a[data-desktop-deb-arm64]');
    await expect(arm64).toBeVisible();
    await expect(arm64).toHaveAttribute('href', '/downloads/thedorey-desktop-aarch64.deb');
    await expect(arm64).toHaveAttribute('download', '');

    const exe = page.locator('a[data-desktop-windows]');
    await expect(exe).toBeVisible();
    await expect(exe).toHaveAttribute('href', '/downloads/thedorey-desktop-x64-setup.exe');
    await expect(exe).toHaveAttribute('download', '');
  });

  test('hides the Updates card outside the desktop shell', async ({ page }) => {
    await page.goto('/about');

    // The updates card only renders when the update state is supported,
    // which requires the Tauri shell.
    await expect(page.locator('[data-updates-card]')).toHaveCount(0);
  });

  test('opens the Tuner Admin tab showing the desktop-required notice in browser mode', async ({ page }) => {
    await page.goto('/about?tab=tuners');

    await expect(page.getByRole('tabpanel', { name: 'TV Tuner Admin' })).toBeAttached();
    await expect(page.getByText('Desktop app required')).toBeVisible();
  });
});
