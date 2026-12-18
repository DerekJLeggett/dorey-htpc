import { test, expect, Page } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';

const viewportWidth = (page: Page): number => page.viewportSize()?.width ?? 0;

/**
 * The a11y and route gates run against the static production build where the
 * dev-only toast injection seam doesn't exist; skip toast diagnostics there.
 */
const isProdBuildGate = (): boolean => !!process.env.E2E_GATE_RUN;

test.describe('App shell', () => {
  // Hover-driven dropdown navigation flakes under full parallel load; retry
  // beyond the CI-wide setting.
  test.describe.configure({ retries: 3 });

  test.beforeEach(async ({ page }) => {
    await mockApiDefaults(page);
  });

  test('defaults to TV kiosk mode with its control bar', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Kiosk bar is hidden on phone-width viewports');
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Focus main menu' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'In-app Back' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Voice command' })).toBeVisible();
  });

  test('disabling TV kiosk mode hides the bar and persists across reloads', async ({ page }) => {
    // The header's right-side controls overflow past phone-width viewports.
    test.skip(viewportWidth(page) <= 1024, 'Header controls are only reachable on wide viewports');
    await page.goto('/');

    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: /TV mode: on/ }).click();

    await expect(page.getByRole('button', { name: 'Go to Home' })).toHaveCount(0);
    await page.getByRole('button', { name: 'More' }).click();
    await expect(page.getByRole('menuitem', { name: /TV mode: off/ })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Go to Home' })).toHaveCount(0);
  });

  test('kiosk Home button navigates back to the home route', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Kiosk bar is hidden on phone-width viewports');
    await page.goto('/about');

    await page.getByRole('button', { name: 'Go to Home' }).click();

    await expect(page).toHaveURL('/');
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  });

  test('theme toggle flips data-theme and its accessible label', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Header controls are only reachable on wide viewports');
    await page.goto('/');

    const initial = (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) ?? 'dark';
    const initialItem = initial === 'dark' ? /Light theme/ : /Dark theme/;
    const nextItem = initial === 'dark' ? /Dark theme/ : /Light theme/;

    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: initialItem }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', initial === 'dark' ? 'light' : 'dark');
    await page.getByRole('button', { name: 'More' }).click();
    await expect(page.getByRole('menuitem', { name: nextItem })).toBeVisible();
  });

  test('voice control toggle is available in the header', async ({ page }) => {
    await page.goto('/');

    await page.getByRole('button', { name: 'More' }).click();
    await expect(page.getByRole('menuitem', { name: /Voice control: (on|off)/ })).toBeVisible();
  });

  test('voice toast appears on a voice event and auto-hides', async ({ page }) => {
    test.skip(isProdBuildGate(), 'Toast injection seam exists only in dev builds');
    await page.goto('/');

    // Inject a meaningful voice event via the dev-only diagnostic seam (no real mic needed).
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent<string>('voice-diagnostic-status', { detail: 'Voice action: test toast' }));
    });

    const toast = page.locator('.voice-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Voice action: test toast');

    // The toast must disappear on its own without any user interaction.
    await expect(toast).toBeHidden({ timeout: 8_000 });
  });

  test('voice toast is suppressed while a video is playing', async ({ page }) => {
    test.skip(isProdBuildGate(), 'Toast injection seam exists only in dev builds');
    test.skip(viewportWidth(page) <= 1024, 'Header controls are only reachable on wide viewports');
    await page.goto('/');

    // Simulate active playback with a DOM-attached media element that reports
    // itself as playing (paused=false); the app suppresses toasts in that state.
    const videoHandle = await page.evaluateHandle(() => {
      const video = document.createElement('video');
      video.src = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=';
      video.muted = true;
      video.style.position = 'fixed';
      video.style.width = '160px';
      video.style.left = '16px';
      video.style.bottom = '16px';
      video.style.zIndex = '10002';
      document.body.appendChild(video);
      return video;
    });

    try {
      // Confirm the happy path first: with no playback, the toast shows.
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent<string>('voice-diagnostic-status', { detail: 'Voice action: pre-play toast' }));
      });
      await expect(page.locator('.voice-toast')).toContainText('Voice action: pre-play toast');

      // Start playback; any toast on screen must clear immediately.
      await page.evaluate((video) => video.play().catch(() => undefined), videoHandle);
      await expect(page.locator('.voice-toast')).toBeHidden();

      // While playing, new voice events must not surface a toast.
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent<string>('voice-diagnostic-status', { detail: 'Voice action: muted during video' }));
      });
      await expect(page.locator('.voice-toast')).toHaveCount(0);
    } finally {
      await page.evaluate((video) => video.remove(), videoHandle);
    }
  });

  test('in kiosk mode the Home control receives initial focus', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1100, 'Focus assertion is for the desktop kiosk layout');
    await page.goto('/about');

    await expect(page.locator('[data-tv-kiosk-default="true"]')).toBeFocused();
  });

  // Regression tests for the kiosk focus-stealer: on route navigation the app
  // re-grabs focus for remote-control navigation. It must NOT steal focus back
  // from something already focused inside the persistent header, or keyboard/
  // remote users lose their place and open nav dropdowns get closed (the
  // historic source of e2e flakes). Keyboard activation is used deliberately:
  // a mouse click would itself move focus into the header button.
  test('kiosk focus management does not steal focus from the header on navigation', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Dropdown affordance is desktop-only');
    await page.goto('/iptv');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();

    // Keyboard-navigate into the TV section's header row the way a remote user would.
    const recordings = page.locator('.gh-subnav__link', { hasText: 'Recordings' });
    await expect(recordings).toBeVisible();
    await recordings.focus();

    // Activate the link with the keyboard: the route changes while focus stays
    // on the link. The kiosk re-focus timer must NOT yank focus to the kiosk
    // default control (which would close the subnav mid-interaction).
    await recordings.press('Enter');
    await expect(page).toHaveURL(/\/iptv\/recordings/);

    await expect(recordings).toBeFocused();
    await expect(recordings).toBeVisible();
  });

  test('kiosk focus management still re-grabs focus outside the header on navigation', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1100, 'Focus assertion is for the desktop kiosk layout');
    await page.goto('/twitch');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();

    // Focus a content link (not in the header), then navigate with the
    // keyboard so focus never lands on a header control.
    const contentLink = page.locator('main a.tw__link-btn');
    await expect(contentLink).toBeVisible();
    await contentLink.focus();
    await contentLink.press('Enter');
    await expect(page).toHaveURL(/\/about/);

    // The activated link is destroyed with the old route, so focus must land
    // on the new page's first control (not be lost to the document body).
    await expect
      .poll(() => page.evaluate(() => !!document.activeElement?.closest('#main-content')), { timeout: 5_000 })
      .toBe(true);
  });

  test('nav dropdowns reveal submenu links that navigate', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Dropdown affordance is desktop-only');
    await page.goto('/iptv');

    // The TV section's own row holds the guide's pages.
    const recordings = page.locator('.gh-subnav__link', { hasText: 'Recordings' });
    await expect(recordings).toBeVisible();
    await recordings.click();
    await expect(page).toHaveURL(/\/iptv\/recordings/);

    // The More menu holds the remaining library destinations.
    await page.getByRole('button', { name: 'More' }).click();
    const subscriptions = page.getByRole('menuitem', { name: /RSS subscriptions/ });
    await expect(subscriptions).toBeVisible();
    await subscriptions.click();
    await expect(page).toHaveURL(/\/subscriptions/);
  });
});
