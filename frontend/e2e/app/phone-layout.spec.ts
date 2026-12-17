import { test, expect, devices, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Phone layout on the LIVE app (the LAN gateway's own bundle, no mocks).
 *
 * Two failures had the same cause: a page paying for the fixed header a
 * SECOND time on top of `main.app-content`, which already reserves
 * `--app-header-height`. At 412px that buried the first channel 279px down the
 * iptv list and the About page's tabs 165px down. Both are invisible on a
 * desktop width, which is why they survived until somebody opened the gateway
 * on a phone — so the assertion is geometric and lives at phone width.
 */
test.use({ viewport: { width: 412, height: 900 }, hasTouch: true });

interface Box {
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/** The fixed bar's box, the page's first leaf of text, and the gaps between. */
async function geometry(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector('.global-header') as HTMLElement | null;
    const main = document.querySelector('main.app-content') as HTMLElement | null;
    const h = header!.getBoundingClientRect();
    const leaves = main
      ? [...main.querySelectorAll('*')]
          .filter((n) => {
            const r = n.getBoundingClientRect();
            return (
              n.childElementCount === 0 &&
              (n.textContent || '').trim().length > 1 &&
              r.height > 4 &&
              r.width > 4
            );
          })
          .map((n) => ({ node: n as HTMLElement, rect: n.getBoundingClientRect() }))
          .sort((a, b) => a.rect.top - b.rect.top)
      : [];
    const first = leaves[0];
    return {
      headerHeight: Math.round(h.height),
      headerBottom: Math.round(h.bottom),
      declaredHeader: parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--app-header-height') || '0',
      ),
      firstText: first ? (first.node.textContent || '').trim().slice(0, 40) : null,
      firstTop: first ? Math.round(first.rect.top) : null,
      gap: first ? Math.round(first.rect.top - h.bottom) : null,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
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

/** The profile that stars something, or null on a box where none does. */
async function lineupProfile(request: APIRequestContext): Promise<number | null> {
  const profiles =
    (await ipc<{ id: number; name?: string }[]>(request, 'profiles_list')) ?? [];
  for (const profile of profiles) {
    const [iptv, broadcast] = await Promise.all([
      ipc<string[]>(request, 'favorites_list', { profileId: profile.id, kind: 'iptv' }),
      ipc<string[]>(request, 'favorites_list', { profileId: profile.id, kind: 'broadcast' }),
    ]);
    if ((iptv?.length ?? 0) + (broadcast?.length ?? 0) > 0) return profile.id;
  }
  return null;
}

/**
 * Open the app AS the profile that has a lineup.
 *
 * A fresh browser context lands on the app's default profile, and on a box
 * whose viewing profile is a different one that page stars nothing — so the
 * phone view draws its empty state and every geometry claim here measures
 * nothing at all. The picker's own key is seeded BEFORE the app boots
 * (`ProfileService.ACTIVE_KEY`), which is what line-up playback does for the
 * same reason.
 */
async function openAsLineupProfile(
  page: Page,
  request: APIRequestContext,
): Promise<number> {
  const id = await lineupProfile(request);
  test.skip(id === null, 'no profile on this box stars a station, so there is no lineup to measure');
  await page.addInitScript((profile: number) => {
    localStorage.setItem('active_profile_id', String(profile));
  }, id!);
  return id!;
}

test('draws the phone station list immediately under the header', async ({ page, request }) => {
  await openAsLineupProfile(page, request);
  await page.goto('/iptv', { waitUntil: 'domcontentloaded' });
  const firstCard = page.locator('.mobile-station-card').first();
  await expect(firstCard).toBeVisible({ timeout: 30_000 });

  const count = await page.locator('.mobile-station-card').count();
  expect(count, 'the phone view must list the lineup, not the empty state').toBeGreaterThan(0);

  const g = await page.evaluate(() => {
    const header = document.querySelector('.global-header')!.getBoundingClientRect();
    const card = document.querySelector('.mobile-station-card')!.getBoundingClientRect();
    return {
      gap: Math.round(card.top - header.bottom),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      // How much of the list a thumb sees without scrolling.
      aboveFold: [...document.querySelectorAll('.mobile-station-card')].filter(
        (n) => n.getBoundingClientRect().top < window.innerHeight,
      ).length,
    };
  });

  expect(g.gap, 'nothing may hide under the fixed header').toBeGreaterThanOrEqual(-1);
  // One header of padding is the regression this pins: 279px before the fix,
  // 76px after it. 130 leaves room for the page's own heading and filters.
  expect(g.gap, 'the list must not start a screen below the bar').toBeLessThanOrEqual(130);
  expect(g.aboveFold, 'at least a handful of channels per screen').toBeGreaterThanOrEqual(4);
  expect(g.overflowX, 'a phone must never scroll sideways').toBeLessThanOrEqual(1);
});

test('gives every station control a thumb-sized target', async ({ page, request }) => {
  await openAsLineupProfile(page, request);
  await page.goto('/iptv', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.mobile-station-card').first()).toBeVisible({ timeout: 30_000 });

  const undersized = await page.evaluate(() => {
    const boxes: Box[] = [...document.querySelectorAll('.mobile-station-card button')].map((n) => {
      const r = n.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    });
    return boxes.filter((b) => b.width > 0 && b.height > 0 && (b.width < 44 || b.height < 44)).length;
  });
  expect(undersized, 'every press target is at least 44x44').toBe(0);
});

test('starts every page under the header, never a whole bar below it', async ({ page }) => {
  // The routes that were paying the header twice: a page's own container added
  // `--app-header-height` on top of the shell's app-content padding.
  const routes = [
    '/',
    '/iptv/recordings?view=captures',
    '/upcoming',
    '/radio',
    '/music',
    '/about',
    '/remote',
    '/subscriptions',
  ];
  const rows: string[] = [];
  for (const route of routes) {
    await page.goto(route, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2_500);
    const g = await geometry(page);
    rows.push(`${route} gap=${g.gap} first=${JSON.stringify(g.firstText)}`);
    expect(g.declaredHeader, `${route}: the bar publishes its height`).toBeGreaterThan(0);
    expect(
      Math.abs(g.headerHeight - g.declaredHeader),
      `${route}: the reserved height matches the bar`,
    ).toBeLessThanOrEqual(2);
    expect(g.overflowX, `${route}: no sideways scroll at 412px`).toBeLessThanOrEqual(1);
    if (g.gap !== null) {
      expect(g.gap, `${route}: content may not start under the bar (${rows.join(' | ')})`).toBeGreaterThanOrEqual(-1);
      expect(g.gap, `${route}: one header of dead space is the bug (${rows.join(' | ')})`).toBeLessThanOrEqual(130);
    }
  }
});

/**
 * An Android UA is the one difference a real handset brings that a resized
 * Chromium does not. It used to be fatal: `isDesktopShell()` read the CLIENT's
 * UA, decided this page was the Android APP, and the whole data boot stopped
 * (3 IPC calls, "No channels available"). Nothing else about the phone — the
 * width, the DPR, the touch layer — was involved.
 */
/**
 * Every control a thumb presses in the bar itself. The eight icon pills
 * measured 36x44 here until the <=480 block gave `.gh-tab` a 2.75rem floor
 * (they are icons below 1180px, so the width IS the tap target), and three
 * more header buttons were short for the same reason. A bar of icons is still
 * a bar of controls on a phone.
 */
test('keeps every header control thumb-sized', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.global-header')).toBeVisible();

  const m = await page.evaluate(() => ({
    controls: [...document.querySelectorAll('.global-header button, .global-header a')]
      .filter((n) => n.getBoundingClientRect().width > 0)
      .map((n) => {
        const r = n.getBoundingClientRect();
        return {
          name: (n.getAttribute('aria-label') || n.textContent || '?').trim().slice(0, 22),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      }),
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
  }));

  const small = m.controls.filter((c) => c.w < 44 || c.h < 44);
  expect(small, `header controls under 44px: ${JSON.stringify(small)}`).toEqual([]);
  expect(m.overflowX, 'a thumb-sized bar must not push the page sideways').toBeLessThanOrEqual(1);
});

/**
 * The gateway listens TWICE: http on 8780 for every LAN tab, and https on 8743
 * (the `lan-tls` feature) because a phone's microphone needs a secure origin —
 * that is the origin a phone really opens, and the one the voice bench drives.
 * The bundle and the IPC shim are the same there, so the phone page must
 * measure the same; a build without the feature skips instead of failing.
 */
test('the https gateway serves the same phone page', async ({ browser, baseURL, request }) => {
  // A LAN http tab cannot open a microphone at all, so this is the origin a
  // phone really uses — and it must draw the same lineup, which means the
  // same profile discovery as the tests above, on a context of its own.
  const profile = await lineupProfile(request);
  test.skip(profile === null, 'no profile on this box stars a station, so the secure origin has no lineup');
  const httpsBase = new URL(baseURL!);
  httpsBase.protocol = 'https:';
  httpsBase.port = process.env.THEDOREY_APP_HTTPS_PORT ?? '8743';

  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true, // the certificate is minted per box, not signed
    viewport: { width: 412, height: 900 },
    hasTouch: true,
    userAgent: devices['Pixel 7'].userAgent,
  });
  // Before the page exists: an init script only reaches pages created after
  // it, and a context that opened first would land on the default profile.
  await ctx.addInitScript((id: number) => {
    localStorage.setItem('active_profile_id', String(id));
  }, profile!);
  const page = await ctx.newPage();
  const res = await page
    .goto(new URL('/iptv', httpsBase).toString(), { waitUntil: 'domcontentloaded', timeout: 45_000 })
    .catch(() => null);
  test.skip(res === null, `no https gateway at ${httpsBase.host}`);

  await expect(page.locator('.mobile-station-card').first()).toBeVisible({ timeout: 30_000 });
  const g = await page.evaluate(() => {
    const header = document.querySelector('.global-header')!.getBoundingClientRect();
    const card = document.querySelector('.mobile-station-card')!.getBoundingClientRect();
    return {
      gap: Math.round(card.top - header.bottom),
      cards: document.querySelectorAll('.mobile-station-card').length,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(g.cards, 'the secure origin must list the lineup too').toBeGreaterThan(0);
  expect(g.gap, 'nothing hides under the bar on https either').toBeLessThanOrEqual(130);
  expect(g.overflowX).toBeLessThanOrEqual(1);
  await ctx.close();
});

/**
 * The library at phone width. It is the page a phone opens to watch something,
 * and its first tile used to be buried under the bar like the station list was.
 * Reads and clicks only — nothing here changes the library.
 */
test('lists the library at phone width, under the bar and thumb-sized', async ({ page }) => {
  await page.goto('/iptv/recordings', { waitUntil: 'domcontentloaded' });
  const tile = page.locator('.capture-tile, .show-tile').first();
  await expect(tile).toBeVisible({ timeout: 45_000 });

  // The PAGE's first line of text, not its first tile: the library legitimately
  // opens with a filter row and two search fields (measured: the first tile sits
  // 399px down at 412px), so a tile's position says nothing about a doubled
  // header offset — what must not happen is the page STARTING under the bar,
  // which is the 174px bug this file exists for.
  const g = await geometry(page);
  expect(g.gap, `the page must start under the bar ("${g.firstText}")`).toBeLessThanOrEqual(130);

  const m = await page.evaluate(() => {
    const small = [...document.querySelectorAll('main button, main a')]
      .filter((n) => {
        const r = n.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && (r.width < 40 || r.height < 40);
      })
      .map((n) => (n.getAttribute('aria-label') || n.textContent || '?').trim().slice(0, 20));
    return { overflowX: document.documentElement.scrollWidth - window.innerWidth, small };
  });

  expect(m.overflowX).toBeLessThanOrEqual(1);
  expect(m.small, `library controls under 40px: ${JSON.stringify(m.small)}`).toEqual([]);
});

/**
 * The player at phone width, driven by a LIBRARY capture rather than a tuner:
 * a local file costs the box nothing and touches no recording, unlike playing a
 * live channel while four captures are running. The rules are the ones the
 * other pages already keep — the picture fills the screen, and Escape leaves no
 * player behind.
 */
/** What the element was doing when a readiness wait ran out. */
async function mediaState(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const v = document.querySelector('video');
    return {
      readyState: v?.readyState ?? null,
      networkState: v?.networkState ?? null,
      error: v?.error?.code ?? null,
      src: v?.currentSrc?.slice(0, 140) ?? null,
    };
  });
}

test('plays a library capture full-bleed and closes it with Escape', async ({ page }) => {
  // This capture plays over the LAN gateway, so readiness is a STREAM START and
  // not a layout fact: 6.4 s alone on this box, and it outlived 60 s inside the
  // full suite (bench 2026-11-15) — the waits below are therefore a ceiling the
  // suite shares with its config, and the test's own budget outlasts them.
  const mediaMs = Number(process.env['THEDOREY_APP_MEDIA_TIMEOUT_MS'] ?? 120_000);
  test.setTimeout(mediaMs + 90_000);
  // `?view=captures` because the library OPENS grouped by show — there is no
  // capture face on the default view, which is how the first version of this
  // test skipped itself on a library holding 200 captures.
  await page.goto('/iptv/recordings?view=captures', { waitUntil: 'domcontentloaded' });
  const faces = page.locator('.capture-tile__face');
  await expect(faces.first())
    .toBeVisible({ timeout: 45_000 })
    .catch(() => undefined); // an empty library is not a layout failure
  if ((await faces.count()) === 0) {
    test.skip(true, 'this library draws no capture tile');
  }

  /**
   * WHICH capture plays is not the claim — that the PLAYER does is. The newest
   * row on a recording box can be a capture that is still being written, and a
   * loaded box can take longer than the whole window to start one (the parity
   * run that timed out here at 120 s had 106 green tests beside it on load 13,
   * and the same spec then passed in 59.5 s). So up to three tiles are tried,
   * newest first, inside ONE budget; a player that cannot play any of them
   * still fails, and the failure carries each attempt's own media state rather
   * than a bare "timed out".
   */
  const video = page.locator('video').first();
  const deadline = Date.now() + mediaMs;
  const attempts: Array<Record<string, unknown>> = [];
  const tries = Math.min(3, await faces.count());
  let played = false;
  for (let i = 0; i < tries && !played; i++) {
    const window = Math.max(20_000, Math.floor((deadline - Date.now()) / (tries - i)));
    await faces.nth(i).click();
    await expect(video).toBeVisible({ timeout: 45_000 });
    played = await page
      .waitForFunction(
        () => {
          const v = document.querySelector('video');
          return !!v && v.readyState >= 2;
        },
        null,
        { timeout: window },
      )
      .then(() => true, () => false);
    if (!played) {
      attempts.push({ tile: i + 1, windowMs: window, ...(await mediaState(page)) });
      // Escape is the same exit the assertions below pin; using it here keeps a
      // failed attempt from leaving a player over the next tile.
      await page.keyboard.press('Escape');
      await expect(page.locator('video')).toHaveCount(0, { timeout: 20_000 });
    }
  }
  expect(played, `no capture reached readyState 2: ${JSON.stringify(attempts)}`).toBe(true);

  const box = await video.boundingBox();
  expect(box, 'the player must have a box').not.toBeNull();
  expect(Math.round(box!.width), 'the picture fills the phone width').toBeGreaterThanOrEqual(400);
  expect(Math.round(box!.x), 'the picture starts at the left edge').toBeLessThanOrEqual(2);

  await page.keyboard.press('Escape');
  await expect(page.locator('video')).toHaveCount(0, { timeout: 20_000 });
});

/**
 * 320px and 360px are what a small handset really reports, and they are where
 * the bar had to be fixed: the 5th-8th section pills sat off-screen at 320
 * (x=343-443), the TV kiosk bar started at x=390 and `/radio`'s control row ran
 * to x=474 until the <=480 block wrapped the nav, hid the kiosk bar and let the
 * radio buttons wrap. Both widths are measured, because a fix that only holds
 * at 360 is not a phone fix.
 */
const NARROW_ROUTES = [
  '/',
  '/iptv',
  '/iptv/recordings?view=captures',
  '/upcoming',
  '/radio',
  '/music',
  '/podcasts',
  '/podcasts/subscribed',
  '/feeds',
  '/subscriptions',
  '/about',
  '/remote',
  '/cars',
];

async function narrowSweep(page: Page, routes: string[]) {
  const rows: string[] = [];
  for (const route of routes) {
    await page.goto(route, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1_200);
    const width = page.viewportSize()!.width;
    const m = await page.evaluate(() => {
      const iw = window.innerWidth;
      /** A region that scrolls sideways is meant to be wider than the screen. */
      const inSideScroller = (n: Element) => {
        for (let p = n.parentElement; p && p !== document.body; p = p.parentElement) {
          const cs = getComputedStyle(p);
          if (/auto|scroll/.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
        }
        return false;
      };
      const inFlow = (n: Element) => {
        const cs = getComputedStyle(n);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        // The skip link parks itself above the viewport on purpose, and a
        // visually-hidden hint is clipped to a point.
        if (n.closest('[data-spatial-skip], .skip-links, .visually-hidden')) return false;
        return cs.position === 'static' || cs.position === 'relative' || cs.position === 'sticky';
      };
      const offscreen = [...document.querySelectorAll('main *')]
        .filter((n) => inFlow(n) && !inSideScroller(n))
        .filter((n) => {
          const b = n.getBoundingClientRect();
          // Hanging off the RIGHT is layout overflow. Hanging off the LEFT is
          // only a break when part of the box is still on screen: a
          // `text-indent: -9999px` hint is a static span parked far left on
          // purpose (the IPTV page's keyboard hint), not a clipped control.
          return b.width > 0 && b.height > 0 && (b.right > iw + 1 || (b.left < -1 && b.right > 1));
        })
        .slice(0, 4)
        .map(
          (n) =>
            `${(n.getAttribute('class') || n.tagName).slice(0, 26)}@${Math.round(n.getBoundingClientRect().right)}`,
        );
      const small = [...document.querySelectorAll('main button, main a, main input, main select')]
        .filter((n) => {
          const b = n.getBoundingClientRect();
          return b.width > 0 && b.height > 0 && (b.width < 40 || b.height < 40);
        })
        // A native checkbox is a 13px box with a tap area the label supplies;
        // it is not a control this page can make thumb-sized.
        .filter((n) => !['checkbox', 'radio'].includes((n.getAttribute('type') || '').toLowerCase()))
        .map((n) => (n.getAttribute('aria-label') || n.textContent || n.getAttribute('type') || n.tagName).trim().slice(0, 18));
      const kiosk = document.querySelector('.tv-kiosk-bar');
      return {
        overflowX: document.documentElement.scrollWidth - iw,
        offscreen,
        small,
        kiosk: kiosk ? getComputedStyle(kiosk).display : 'absent',
        header: Math.round(document.querySelector('.global-header')!.getBoundingClientRect().height),
        declared: parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue('--app-header-height') || '0',
        ),
      };
    });
    rows.push(`${route} ovf=${m.overflowX} off=${m.offscreen.length} small=${m.small.length} hdr=${m.header}`);
    expect(m.overflowX, `${route} at ${width}px must not scroll sideways (${rows.join(' | ')})`).toBeLessThanOrEqual(1);
    expect(
      m.offscreen,
      `${route} at ${width}px: nothing in the page may hang off the screen (${rows.join(' | ')})`,
    ).toEqual([]);
    expect(
      m.small,
      `${route} at ${width}px: every control is at least 40px (${m.small.join(', ')})`,
    ).toEqual([]);
    expect(m.kiosk, `${route} at ${width}px: the TV kiosk bar is for a TV, not a phone`).toBe('none');
    expect(Math.abs(m.header - m.declared), `${route} at ${width}px: the reserved height matches the bar`).toBeLessThanOrEqual(2);
  }
}

for (const width of [360, 320]) {
  test.describe(`a ${width}px phone`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true });

    test(`fits every page at ${width}px without a sideways scroll or a stray control`, async ({ page }) => {
      test.setTimeout(120_000);
      await narrowSweep(page, NARROW_ROUTES);
    });
  });
}

/**
 * A phone with the keyboard up is a 412x420 viewport, and a focused field must
 * not be hidden behind the fixed bar. The scroller is `main.app-content` and
 * the browser aligns a focused control with its top edge — which the header
 * covers. Measured on the live box before the fix: the podcast page's search
 * boxes and the car shopper's key field landed at top 185-195 with the bar's
 * bottom at 203, i.e. 8-18px of the field the person just tapped was behind
 * the bar. What this gate does NOT claim is the BOTTOM edge: a scroller at its
 * end legitimately leaves the last field flush against the viewport (measured
 * 431 on a 420px viewport), and a real keyboard resizes the VISUAL viewport,
 * which a resized browser window does not reproduce.
 */
test.describe('a phone with the keyboard up', () => {
  test.use({ viewport: { width: 412, height: 420 }, hasTouch: true });

  test('scrolls a focused field clear of the bar instead of under it', async ({ page }) => {
    test.setTimeout(120_000);
    const routes = ['/music', '/iptv/recordings?view=captures', '/podcasts', '/cars', '/upcoming'];
    const bad: string[] = [];
    for (const route of routes) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2_000);
      const fields = page.locator('main input:visible, main select:visible, main textarea:visible');
      const count = Math.min(await fields.count(), 4);
      for (let i = 0; i < count; i++) {
        const field = fields.nth(i);
        await field.focus();
        await page.waitForTimeout(200);
        const m = await field.evaluate((node) => {
          const b = node.getBoundingClientRect();
          const bar = document.querySelector('.global-header')!.getBoundingClientRect();
          return {
            top: Math.round(b.top),
            bar: Math.round(bar.bottom),
            label: (node.getAttribute('placeholder') || node.getAttribute('aria-label') || node.tagName)
              .trim()
              .slice(0, 24),
          };
        });
        if (m.top < m.bar - 1) bad.push(`${route} "${m.label}" top=${m.top} under the bar (${m.bar})`);
      }
    }
    expect(bad, `a focused field scrolled out of reach: ${bad.join(' | ')}`).toEqual([]);
  });
});

test.describe('an Android phone', () => {
  test.use({ userAgent: devices['Pixel 7'].userAgent });

  test('loads the lineup instead of an empty page', async ({ page, request }) => {
    await openAsLineupProfile(page, request);
    await page.goto('/iptv', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.mobile-station-card').first()).toBeVisible({ timeout: 30_000 });
    expect(await page.locator('.mobile-station-card').count()).toBeGreaterThan(0);
    await expect(page.locator('.mobile-station-empty')).toHaveCount(0);
  });
});
