import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

/**
 * The pose demo requests a webcam + downloads a MediaPipe model at runtime, neither
 * of which is available in headless e2e, so this covers the interactive HUD controls
 * that render regardless of camera/model state.
 */
test.describe('Pose demo', () => {
  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  test('renders the demo chrome and HUD controls', async ({ page }) => {
    await page.goto('/pose-demo');

    await expect(page.getByRole('heading', { name: /Pose Detection Demo/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Mirror: ON/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Skeleton: ON/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Coach Mode: ON/ })).toBeVisible();
  });

  test('toggles the mirror setting in the HUD', async ({ page }) => {
    await page.goto('/pose-demo');

    await page.getByRole('button', { name: /Mirror: ON/ }).click();
    await expect(page.getByRole('button', { name: /Mirror: OFF/ })).toBeVisible();

    await page.getByRole('button', { name: /Mirror: OFF/ }).click();
    await expect(page.getByRole('button', { name: /Mirror: ON/ })).toBeVisible();
  });

  test('switches coach discipline chips', async ({ page }) => {
    await page.goto('/pose-demo');

    // Coach mode starts enabled; switching discipline updates the mode status line.
    await page.getByRole('button', { name: 'yoga', exact: true }).click();
    await expect(page.getByText('Mode: yoga')).toBeVisible();

    await page.getByRole('button', { name: 'dance', exact: true }).click();
    await expect(page.getByText('Mode: dance')).toBeVisible();
  });
});
