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
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Focus main menu' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'In-app Back' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disable TV kiosk mode' })).toBeVisible();
  });

  test('disabling TV kiosk mode hides the bar and persists across reloads', async ({ page }) => {
    // The header's right-side controls overflow past phone-width viewports.
    test.skip(viewportWidth(page) <= 1024, 'Header controls are only reachable on wide viewports');
    await page.goto('/');

    await page.getByRole('button', { name: 'Disable TV kiosk mode' }).click();

    await expect(page.getByRole('button', { name: 'Go to Home' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Enable TV kiosk mode' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Go to Home' })).toHaveCount(0);
  });

  test('kiosk Home button navigates back to the home route', async ({ page }) => {
    await page.goto('/about');

    await page.getByRole('button', { name: 'Go to Home' }).click();

    await expect(page).toHaveURL('/');
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  });

  test('theme toggle flips data-theme and its accessible label', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Header controls are only reachable on wide viewports');
    await page.goto('/');

    const initial = (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) ?? 'dark';
    const initialLabel = initial === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';

    await page.getByRole('button', { name: initialLabel }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', initial === 'dark' ? 'light' : 'dark');
    await expect(page.getByRole('button', { name: initialLabel })).toHaveCount(0);
    await expect(page.getByRole('button', { name: initial === 'dark' ? 'Switch to dark mode' : 'Switch to light mode' })).toBeVisible();
  });

  test('voice control toggle is available in the header', async ({ page }) => {
    await page.goto('/');

    // Voice listening can auto-start (or not) depending on the browser, so accept either label.
    // The old fixed VOICE STATUS diagnostics HUD was removed; the toggle button is all that remains.
    await expect(page.getByRole('button', { name: /(Start|Stop) voice control/ })).toBeVisible();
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
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();

    // Keyboard-navigate into the IPTV submenu the way a remote user would.
    const dropdownToggle = page.locator('.iptv-menu-dropdown').getByRole('button');
    await dropdownToggle.focus();
    const recordings = page.getByRole('menuitem', { name: 'Recordings' });
    await expect(recordings).toBeVisible();
    await recordings.focus();

    // Activate the link with the keyboard: the route changes while focus stays
    // on the link. The kiosk re-focus timer must NOT yank focus to the kiosk
    // default control (which would close the submenu mid-interaction).
    await recordings.press('Enter');
    await expect(page).toHaveURL(/\/iptv\/recordings/);

    await expect(recordings).toBeFocused();
    await expect(recordings).toBeVisible();
  });

  test('kiosk focus management still re-grabs focus outside the header on navigation', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1100, 'Focus assertion is for the desktop kiosk layout');
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'Go to Home' })).toBeVisible();

    // Focus a content link (home page tile), not the header, then navigate
    // with the keyboard so focus never lands on a header control. Scope to the
    // home tile: the header nav has a Pose Demo link too, and it comes first
    // in the DOM.
    const poseDemo = page.locator('a.tv-guide-link', { hasText: 'Pose Demo' });
    await poseDemo.focus();
    await poseDemo.press('Enter');
    await expect(page).toHaveURL(/\/pose-demo/);

    // The activated link is destroyed with the old route, so the kiosk default
    // (header Home control) must receive focus again.
    await expect(page.locator('[data-tv-kiosk-default="true"]')).toBeFocused({ timeout: 5_000 });
  });

  test('nav dropdowns reveal submenu links that navigate', async ({ page }) => {
    test.skip(viewportWidth(page) <= 1024, 'Dropdown affordance is desktop-only');
    await page.goto('/');

    // Open the submenus by clicking their toggle buttons (toggleSubmenu sets
    // display:block explicitly). Clicking is deterministic on every engine —
    // revealing via :focus-within depends on focus persistence, which webkit's
    // kiosk focus management disrupts after programmatic focus().
    await page.locator('.iptv-menu-dropdown').getByRole('button').click();
    await expect(page.getByRole('menuitem', { name: 'Recordings' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Recordings' }).click();
    await expect(page).toHaveURL(/\/iptv\/recordings/);

    // RSS dropdown -> subscriptions.
    await page.goto('/');
    await page.locator('.rss-menu-dropdown').getByRole('button').click();
    await expect(page.getByRole('menuitem', { name: 'Subscriptions' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Subscriptions' }).click();
    await expect(page).toHaveURL(/\/subscriptions/);
  });
});
