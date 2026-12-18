import { test, expect } from '../fixtures/test';
import { mockApiDefaults } from '../fixtures/mock-api';
import { seedIptvFavorites, stubIptvShell } from '../fixtures/iptv-shell';

/**
 * The desktop EPG guide grid: station cells are clickable sticky <td>s that
 * carry the channel logo, a CORS badge, a stream-metadata chip (resolution ·
 * codec, added by the monthly probe) and the ★ favorite button — all inside a
 * fixed 180px cell with overflow:hidden. These tests pin two regressions:
 *
 *  1. Clicking a station must OPEN THE PLAYER, never scroll the page/grid.
 *  2. The extra metadata must not push the ★ out of the clipped cell — the
 *     star has to stay hit-testable (a "visible" star whose box is clipped
 *     away by the cell's overflow:hidden is not clickable at all).
 */

/**
 * ISO-8601 UTC with whole seconds. The trailing `Z` MUST survive: a bare
 * `2026-10-21T22:30:00` is parsed as LOCAL time, so stripping it slid every
 * fixture airing by the machine's UTC offset and the grid rendered empty rows
 * on any box outside UTC.
 */
const utcIso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}(?=Z$)/, '');
/**
 * The grid lays its slots out on LOCAL half-hours (epgHalfHours), while the
 * fixture times are UTC ISO strings. Anchoring the programmes on the same
 * local half-hour keeps them inside the visible window in ANY timezone — a
 * UTC-anchored fixture lands hours away on a box west of Greenwich and every
 * slot renders empty.
 */
const now = (() => {
  const d = new Date();
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() - (d.getMinutes() % 30));
  return d.getTime();
})();

/** A favorite the guide source does not carry at all (no programmes). */
const GAP_CHANNEL = {
  stationId: 'epg-gap-2',
  channelName: 'Guide Gap TV',
  channelNumber: '3.1',
  logoUrl: '',
  streamUrl: 'https://example-cdn.test/stream/gap.m3u8',
  epg: [],
};

const GUIDE_CHANNEL = {
  stationId: 'epg-guide-1',
  channelName: 'Guide Test TV',
  channelNumber: '2.1',
  logoUrl: '',
  streamUrl: 'https://example-cdn.test/stream/playlist.m3u8',
  streamResolution: '1920x1080',
  streamCodec: 'H.264',
  streamBandwidth: 3_500_000,
  epg: [
    {
      start_time: utcIso(now - 30 * 60_000),
      end_time: utcIso(now + 30 * 60_000),
      title: 'Morning Bulletin',
      category: 'News',
    },
    {
      start_time: utcIso(now + 30 * 60_000),
      end_time: utcIso(now + 3 * 3600_000),
      title: 'Midday Report',
      category: 'News',
    },
  ],
};

test.describe('IPTV EPG guide interactions', () => {
  test.beforeEach(async ({ page }) => {
    // The guide table is the desktop grid; phone-width layouts replace it.
    test.skip((page.viewportSize()?.width ?? 0) <= 1024, 'Desktop EPG grid only');
    await mockApiDefaults(page);
    // My Lineup resolves favorites + guide through the SHELL: the bundled
    // catalog supplies the station identity, the locally stored guide the
    // rows. The public timeline endpoint this spec used to mock is retired,
    // and a plain browser has no catalog at all — so the grid only exists
    // behind a shell stub (see fixtures/iptv-shell.ts).
    await stubIptvShell(page, [GUIDE_CHANNEL]);
    // The viewer's default mode is 'lineup' (favorites only) — seed one.
    await seedIptvFavorites(page, ['epg-guide-1']);
  });

  function channelCell(page: import('@playwright/test').Page): import('@playwright/test').Locator {
    return page.getByRole('cell', { name: `Channel ${GUIDE_CHANNEL.channelName}` });
  }

  /**
   * Open the guide with the seeded channel visible. There is no "Restricted"
   * filter to step past: every request rides the shell's HTTP plugin, so a
   * stream is never browser-restricted and nothing is ever hidden from the
   * grid (see AGENTS.md, "CORS is not a concept in this app any more").
   */
  async function openGuide(page: import('@playwright/test').Page): Promise<import('@playwright/test').Locator> {
    await page.goto('/iptv');
    const cell = channelCell(page);
    await expect(cell).toBeVisible();
    return cell;
  }

  test('a favorite with no guide rows says so instead of painting dashes', async ({ page }) => {
    await stubIptvShell(page, [GUIDE_CHANNEL, GAP_CHANNEL]);
    await seedIptvFavorites(page, ['epg-guide-1', 'epg-gap-2']);
    await page.goto('/iptv');

    // The gap row still lists the station (it is playable)…
    await expect(page.getByRole('cell', { name: `Channel ${GAP_CHANNEL.channelName}` })).toBeVisible();
    // …but its schedule cells are one honest message, not a row of “—”.
    const gap = page.locator('td.epg-no-guide');
    await expect(gap).toHaveCount(1);
    await expect(gap).toContainText('No guide data for this channel');
    // The channel that DOES have a guide keeps its programme cells.
    await expect(page.getByRole('button', { name: 'Show details for Morning Bulletin' })).toBeVisible();
  });

  test('clicking a station in the guide plays it without scrolling the page', async ({ page }) => {
    const cell = await openGuide(page);

    // Scroll the inner grid scroller and the document so any jump is detectable.
    await page.evaluate(() => {
      const grid = document.querySelector('.epg-grid-scroll') as HTMLElement | null;
      if (grid) { grid.scrollTop = 150; }
      document.scrollingElement!.scrollTop = 60;
    });
    const before = await readScroll(page);

    // The cell centre holds the channel-info button; click near the edge to
    // hit the channel cell itself (which plays the channel).
    await cell.click({ position: { x: 6, y: 6 } });

    // Playback opens in-page (the full-screen player overlay).
    await expect(page.locator('.iptv-modal-overlay')).toBeVisible();

    // Focus/autofocus/mount side effects must not scroll either scroller.
    await page.waitForTimeout(700);
    const after = await readScroll(page);
    expect(Math.abs(after.doc - before.doc), `document scroll jumped on station click (${before.doc} → ${after.doc})`).toBeLessThanOrEqual(2);
    expect(Math.abs(after.grid - before.grid), `grid scroll jumped on station click (${before.grid} → ${after.grid})`).toBeLessThanOrEqual(2);
  });

  test('arrow keys walk stations and scroll the guide past the visible rows', async ({ page }) => {
    // Enough stations to overflow the grid's own scroller, a guide-gap row in
    // the middle (no programme cells at all), and two shows per station so
    // Left/Right has somewhere to go without leaving the grid.
    const stations = Array.from({ length: 16 }, (_, i) => ({
      stationId: `epg-row-${i}`,
      channelName: i === 2 ? 'Gap Row TV' : `Row ${i} TV`,
      channelNumber: `${20 + i}.1`,
      logoUrl: '',
      streamUrl: `https://example-cdn.test/stream/row-${i}.m3u8`,
      epg: i === 2 ? [] : GUIDE_CHANNEL.epg.map((entry) => ({ ...entry })),
    }));
    await stubIptvShell(page, stations);
    await seedIptvFavorites(page, Array.from({ length: 16 }, (_, i) => `epg-row-${i}`));

    await page.goto('/iptv');
    const table = page.locator('table.epg-html-grid');
    await expect(table).toBeVisible();
    await table.focus();

    // One press = one station, not two (the event used to bubble twice).
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('td.selected-epg-channel')).toHaveAttribute('aria-label', 'Channel Row 1 TV');
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('td.selected-epg-channel')).toHaveAttribute('aria-label', 'Channel Gap Row TV');

    // A guide gap has no show cells: Right keeps the station selected instead
    // of dropping the highlight into nothing.
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('td.selected-epg-channel')).toHaveAttribute('aria-label', 'Channel Gap Row TV');
    await expect(page.locator('td.selected-epg-cell')).toHaveCount(0);

    // Right from a station with a guide lands on its first SHOW cell, and Left
    // comes back to the station column.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('td.selected-epg-cell')).toHaveCount(1);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('td.selected-epg-channel')).toHaveAttribute('aria-label', 'Channel Row 3 TV');

    // Keep going down: once the highlight passes the last visible row the
    // guide must scroll itself, or every further Down looks like a dead key.
    const scroller = page.locator('.epg-grid-scroll');
    const before = await scroller.evaluate((el) => el.scrollTop);
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('ArrowDown');
    }
    await expect(page.locator('td.selected-epg-channel')).toHaveAttribute('aria-label', 'Channel Row 11 TV');
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollTop), { timeout: 3000 })
      .toBeGreaterThan(before + 30);
  });

  test('favorite star stays clickable beside the stream metadata chip', async ({ page }) => {
    const cell = await openGuide(page);

    const star = cell.getByRole('button', { name: /from favorites/ });
    await expect(star).toBeVisible();

    const probe = await star.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cellBox = el.closest('td')!.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const at = document.elementFromPoint(cx, cy);
      return {
        starBox: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
        cellBox: { left: cellBox.left, right: cellBox.right, top: cellBox.top, bottom: cellBox.bottom },
        hitElement: at ? (at as HTMLElement).tagName + (at === el ? ' (star)' : at === el.parentElement ? ' (parent)' : '') : 'null',
        starHit: at === el || (el.contains(at as Node) ?? false),
        starInsideCell: r.left >= cellBox.left - 1 && r.right <= cellBox.right + 1 && r.top >= cellBox.top - 1 && r.bottom <= cellBox.bottom + 1,
      };
    });

    expect(probe.starInsideCell,
      `star box ${JSON.stringify(probe.starBox)} escapes its clipped cell ${JSON.stringify(probe.cellBox)} — the metadata pushed it out of the clickable area`).toBe(true);
    expect(probe.starHit,
      `star center is hit by ${probe.hitElement}, not the star — something overlaps or clips it`).toBe(true);
  });
});

async function readScroll(page: import('@playwright/test').Page): Promise<{ doc: number; grid: number }> {
  return page.evaluate(() => ({
    doc: document.scrollingElement ? document.scrollingElement.scrollTop : 0,
    grid: (document.querySelector('.epg-grid-scroll') as HTMLElement | null)?.scrollTop ?? 0,
  }));
}
