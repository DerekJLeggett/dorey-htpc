import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Gaming (Steam + Twitch) against the LIVE app, and the accounts it depends on
 * where they now live: About → Connection & Storage.
 *
 * What can only be observed on a running box: the shell owns the client pair,
 * the Steam key and the SteamID, so both pages' state is a fact about MACHINE
 * CONFIGURATION they must agree with — and every answer here is a boolean or
 * the shell's own sentence, never a credential.
 *
 * Nothing here presses Search (three Helix reads) or Launch (it would open a
 * window on the box). The one press that spends something is the Public-app
 * code, and only on a box that is actually waiting for one.
 */

interface TwitchStatus {
  configured: boolean;
  canMint: boolean;
  needsAuthorization: boolean;
  connected: boolean;
  expiresAtMs: number | null;
  searchNote: string;
  note: string | null;
}

interface DesktopApp {
  id: string;
  label: string;
  installed: boolean;
  path: string | null;
  note: string | null;
}

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

/** About opens on its first tab; the credential rows are in the second. */
async function openStorage(page: Page): Promise<void> {
  await page.goto('/about');
  await page.getByRole('tab', { name: 'Connection & Storage' }).click();
  await expect(page.locator('#twitch-credentials-row')).toBeVisible();
}

test.describe('Twitch', () => {
  test('keeps the app pair in About, and never draws the secret', async ({
    page,
    request,
  }) => {
    const status = await ipc<TwitchStatus>(request, 'twitch_status');

    // The answer a LAN tab can read names state, never a credential.
    for (const key of ['clientId', 'secret', 'clientSecret', 'accessToken', 'token']) {
      expect(status as unknown as Record<string, unknown>, `${key} must not cross the bridge`)
        .not.toHaveProperty(key);
    }

    await openStorage(page);
    const row = page.locator('#twitch-credentials-row');

    if (status.configured) {
      // Configured: the fields are closed, so nothing invites somebody to paste
      // a credential again.
      await expect(row.locator('input[type="password"]')).toHaveCount(0);
      if (status.connected) {
        await expect(row).toContainText('Connected');
      } else if (status.needsAuthorization) {
        await expect(row.locator('.auth__device button')).toHaveText(/Authorize/);
        await expect(row).toContainText('twitch.tv/activate');
      } else {
        await expect(row).toContainText('mints the app access token');
      }
    } else {
      await expect(row.getByLabel('Twitch client id')).toBeVisible();
      // The row is the FORM that asks for the id, so it shows what to paste —
      // the dashboard is where the shell's own "not configured" sentence draws.
      // Asserting that sentence here went stale the moment About's copy moved.
      await expect(row).toContainText('Twitch developer console');
      await expect(row.getByLabel('Twitch client secret')).toBeVisible();
    }
  });

  test('is a main-menu entry called Gaming, with accounts in About', async ({ page }) => {
    await page.goto('/');
    // Wait for the app to have BOOTSTRAPPED before pressing: the button exists
    // as soon as the shell renders, and on a loaded box a press that lands
    // between render and hydration opens nothing.
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
    const pill = page.locator('.gh-nav a[aria-label="Gaming"]');
    await expect(pill).toHaveCount(1);
    await Promise.all([page.waitForURL(/\/gaming$/), pill.click()]);
    await expect(page.getByRole('heading', { name: 'Gaming', exact: true })).toBeVisible();

    // No credential field on the TV surface: the page POINTS at About, which is
    // the whole point of moving them.
    await expect(page.getByLabel('Twitch client id')).toHaveCount(0);
    await expect(page.getByLabel('Steam Web API key')).toHaveCount(0);
    await expect(page.locator('.tw')).toContainText('About → Connection & Storage');
    await expect(page.locator('.tw a[href="/about"]')).toHaveCount(1);

    // The address it used to live on keeps working, because every bookmark and
    // the dashboard chip still point at /twitch.
    await page.goto('/twitch');
    await expect(page).toHaveURL(/\/gaming$/);
    await expect(page.getByRole('heading', { name: 'Gaming', exact: true })).toBeVisible();
  });

  test('fits a phone: no sideways scroll, and content under the bar', async ({ page }) => {
    await page.setViewportSize({ width: 412, height: 900 });
    await page.goto('/twitch');
    await expect(page.getByRole('heading', { name: 'Gaming', exact: true })).toBeVisible();

    const measured = await page.evaluate(() => {
      const header = document.querySelector('.global-header') as HTMLElement | null;
      const main = (document.querySelector('main.app-content') ?? document.body) as HTMLElement;
      const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      let top: number | null = null;
      let node: Node | null = walker.nextNode();
      while (node) {
        if ((node.textContent ?? '').trim()) {
          const el = node.parentElement;
          const rect = el?.getBoundingClientRect();
          if (rect && rect.width > 0 && rect.height > 0) {
            top = rect.top;
            break;
          }
        }
        node = walker.nextNode();
      }
      return {
        headerBottom: header ? header.getBoundingClientRect().bottom : 0,
        firstTop: top,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        text: (main.textContent ?? '').trim().length,
      };
    });

    expect(measured.text, 'the page must have something to read').toBeGreaterThan(20);
    expect(measured.firstTop, 'a first text leaf must exist').not.toBeNull();
    expect(measured.firstTop! - measured.headerBottom).toBeLessThanOrEqual(130);
    expect(measured.overflow).toBeLessThanOrEqual(0);
  });

  /**
   * A Public app's one sign-in, on the box that has one waiting.
   *
   * Skipped elsewhere by design: this state is a fact about MACHINE
   * CONFIGURATION, and a spec that pressed Authorize on a configured box would
   * spend a device code (and a poll) on every parity run.
   */
  test('asks a Public app for one code, and shows the QR a phone scans', async ({
    page,
    request,
  }) => {
    const status = await ipc<TwitchStatus>(request, 'twitch_status');
    if (!status.configured || !status.needsAuthorization) {
      test.skip(true, 'this box has no Public app waiting for its code');
      return;
    }

    await openStorage(page);
    const row = page.locator('#twitch-credentials-row');
    await expect(row.locator('.auth__device button')).toHaveText(/Authorize/);
    await expect(row).toContainText('twitch.tv/activate');
    // The id is saved, so nothing asks for a secret a Public app does not have.
    await expect(row.locator('input[type="password"]')).toHaveCount(0);

    await row.locator('.auth__device button').click();
    await expect(row.locator('.auth__device-code')).toHaveText(
      /^[A-Z0-9]{4,8}(-[A-Z0-9]{4,8})?$/i,
      { timeout: 30_000 },
    );
    await expect(row.locator('.auth__link').first()).toHaveAttribute(
      'href',
      /twitch\.tv\/activate/,
    );
    // The QR is the phone's route in, and it appears WITH the code (a QR of an
    // address nobody has a code for decides nothing).
    await expect(row.locator('.auth__qr svg')).toHaveCount(1);
    await expect(row).toContainText('Waiting for Twitch to confirm');
  });

  /**
   * A poll answers a STATE, never a crash — and which state depends on a fact
   * this spec does not own: a code waiting from the test above is pending, and
   * with nothing waiting the shell names the refusal.
   */
  test('answers a poll with a real state, waiting or not', async ({ request }) => {
    const res = await request.post('/__lan/ipc/twitch_device_poll', { data: {} });
    if (res.ok()) {
      const answer = (await res.json()) as { state: string; status: TwitchStatus };
      expect(['pending', 'slow_down']).toContain(answer.state);
      expect(answer.status.needsAuthorization).toBe(true);
      return;
    }
    expect(await res.text()).toContain('No Twitch authorization is waiting');
  });

  /** The chip a kiosk sees first, checked against the shell that produced it. */
  test('draws the app chip that agrees with the shell', async ({ page, request }) => {
    const status = await ipc<TwitchStatus>(request, 'twitch_status');
    await page.goto('/');
    const chip = page.locator('.dash-twitch-app');

    if (!status.configured) {
      await expect(chip).toHaveCount(0);
      return;
    }

    await expect(chip).toHaveCount(1);
    await expect(chip).toContainText(
      status.connected
        ? 'Twitch connected'
        : status.needsAuthorization
          ? 'Twitch needs authorizing'
          : 'Twitch ready',
    );
    await expect(chip).toHaveAttribute('href', '/twitch');
    if (status.needsAuthorization) {
      await expect(chip).toHaveClass(/dash-twitch-app--warn/);
    } else {
      await expect(chip).not.toHaveClass(/dash-twitch-app--warn/);
    }
  });

  test('refuses to start a device sign-in with no client id', async ({ request }) => {
    const status = await ipc<TwitchStatus>(request, 'twitch_status');
    if (status.configured) {
      test.skip(true, 'this box has a client id; starting a code would spend one');
      return;
    }
    const res = await request.post('/__lan/ipc/twitch_device_begin', { data: {} });
    expect(res.ok()).toBe(false);
    expect(await res.text()).toContain('client id');
  });

  /**
   * The Steam key is a MACHINE fact, and the answer that crosses the bridge is
   * a boolean — never the key. Nothing is pressed and nothing is fetched.
   */
  test('agrees about the Steam key in About, without drawing it', async ({ page, request }) => {
    const res = await request.post('/__lan/ipc/steam_key_get', { data: {} });
    expect(res.ok()).toBe(true);
    const configured = (await res.json()) as boolean;
    expect(typeof configured, 'the bridge answers configured/not, not a key').toBe('boolean');

    await openStorage(page);
    const row = page.locator('#steam-key-row');
    await expect(row).toContainText('steamcommunity.com/dev/apikey');
    const input = row.getByLabel('Steam Web API key');

    if (configured) {
      await expect(row).toContainText('Steam Web API key saved');
      await expect(input).toHaveCount(0);
    } else {
      await expect(input).toHaveCount(1);
      await expect(row).not.toContainText('Steam Web API key saved');
    }
  });

  /**
   * Steam OpenID: About must agree with the shell about whether an account is
   * signed in, and the answer is an identity — never a token. Nothing is
   * pressed, so no sign-in is started.
   */
  test('agrees about the Steam account without signing in', async ({ page, request }) => {
    const res = await request.post('/__lan/ipc/steam_account', { data: {} });
    expect(res.ok()).toBe(true);
    const account = (await res.json()) as { signedIn?: boolean };
    expect(typeof account.signedIn, 'the bridge answers a shape, not a token').toBe('boolean');

    await openStorage(page);
    const row = page.locator('#steam-key-row');
    if (account.signedIn) {
      await expect(row.locator('.auth__account')).toBeVisible();
      await expect(row.getByRole('button', { name: /Sign in with Steam/ })).toHaveCount(0);
    } else {
      await expect(row.getByRole('button', { name: /Sign in with Steam/ })).toBeVisible();
      await expect(row.locator('.auth__account')).toHaveCount(0);
    }
    // The one thing a phone cannot do is stated where the press is.
    await expect(row).toContainText('loopback');
  });

  /**
   * The launcher row: a curated allowlist, and an app this box does not have
   * says so rather than offering a press that can only fail. Read-only — the
   * suite never presses Launch, which would open a window on the box.
   */
  test('offers a launcher row that agrees with the shell', async ({ page, request }) => {
    const apps = await ipc<DesktopApp[]>(request, 'desktop_apps');
    expect(apps.length, 'the shell names at least one app').toBeGreaterThan(0);
    for (const app of apps) {
      expect(['steam', 'steamlink', 'steamlink-desktop']).toContain(app.id);
      expect(app.installed, `${app.id} disagrees with its path`).toBe(app.path !== null);
    }

    await page.goto('/gaming');
    await expect(page.getByRole('heading', { name: 'Gaming', exact: true })).toBeVisible();
    const row = page.locator('.steam-lib__launch');
    await expect(row).toHaveCount(1);

    for (const app of apps) {
      // EXACT text: "Steam" is a prefix of "Steam Link", so a loose name
      // matched both rows and this test failed on its own locator.
      const expected = app.installed ? `Launch ${app.label}` : `${app.label} is not installed`;
      const button = row.getByRole('button', { name: expected, exact: true });
      await expect(button).toHaveCount(1);
      if (app.installed) {
        await expect(button).toBeEnabled();
      } else {
        await expect(button).toBeDisabled();
        // A disabled press still says what to install.
        await expect(button).toHaveAttribute('title', /nstall/);
      }
    }
  });
});
