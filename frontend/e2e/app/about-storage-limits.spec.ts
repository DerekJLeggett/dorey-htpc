import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * About → Connection & Storage → what the box is allowed to keep.
 *
 * Four settings landed together because they share one failure mode: a value
 * the shell reads on a BACKGROUND thread (the cache sweepers, the lease
 * janitor, every whisper spawn). A row that saves to the store but not to the
 * process looks correct until the next restart, and a row that renders a
 * number the shell never used is worse than no row at all — so each control is
 * compared with the command that answers what is really in force.
 *
 * The second half is layout, because these rows are `input` beside `input`
 * beside a button: on a 390 px phone the panel must wrap rather than scroll
 * sideways, and on the 1920x1080 kiosk the whole set has to be reachable.
 *
 * Nothing here writes: the values belong to whoever owns the machine, so the
 * spec reads both sides and presses nothing that saves.
 */

interface CacheLimits {
  maxMb: number;
  ttlDays: number;
  chosenMaxMb: number | null;
  chosenTtlDays: number | null;
  defaultMaxMb: number;
  defaultTtlDays: number;
  envSet: boolean;
}

interface LiveLease {
  effective: number;
  chosen: number | null;
  default: number;
  envSet: boolean;
  disabled: boolean;
}

interface SttSettings {
  device: string;
  threads: number;
  chosenDevice: string | null;
  chosenThreads: number | null;
  defaultThreads: number;
  envSet: boolean;
  remoteOk: boolean;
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

interface OtaOptions {
  transcode: boolean;
  captions: boolean;
  chosenTranscode: boolean | null;
  chosenCaptions: boolean | null;
  envSet: boolean;
}

interface WorkerState {
  workers: { id: string; label: string; on: boolean; envOff: boolean; chosenOff: boolean }[];
  chosenOff: string[];
}

const CONTROLS = [
  '#artwork-max-mb',
  '#artwork-ttl-days',
  '#podcast-max-mb',
  '#podcast-ttl-days',
  '#live-lease-secs',
  '#stt-device',
  '#stt-threads',
  '#ota-transcode',
  '#ota-captions',
  '#worker-capture_recovery',
];

async function openStorage(page: Page): Promise<void> {
  await page.goto('/about?tab=connection');
  await expect(page.locator('#artwork-max-mb')).toBeVisible();
}

test.describe('About → cache bounds, the live lease and whisper', () => {
  test('the four rows read what the shell enforces, and fit a phone and a TV', async ({
    page,
    request,
  }) => {
    const artwork = await ipc<CacheLimits>(request, 'artwork_cache_limits');
    const podcast = await ipc<CacheLimits>(request, 'podcast_audio_limits');
    const lease = await ipc<LiveLease>(request, 'live_lease');
    const stt = await ipc<SttSettings>(request, 'stt_settings');

    // The shipped defaults, so a box that answers zeros cannot pass this.
    expect(artwork.defaultMaxMb).toBe(400);
    expect(podcast.defaultMaxMb).toBe(4096);
    expect(lease.default).toBe(180);
    expect(['auto', 'cpu', 'cuda']).toContain(stt.device);
    expect(stt.threads).toBeGreaterThanOrEqual(0);

    await openStorage(page);

    // Every control shows the value the shell is really using — the chosen one
    // when there is one, else what the default or a deployment produced.
    await expect(page.locator('#artwork-max-mb')).toHaveValue(
      String(artwork.chosenMaxMb ?? artwork.maxMb),
    );
    await expect(page.locator('#artwork-ttl-days')).toHaveValue(
      String(artwork.chosenTtlDays ?? artwork.ttlDays),
    );
    await expect(page.locator('#podcast-max-mb')).toHaveValue(
      String(podcast.chosenMaxMb ?? podcast.maxMb),
    );
    await expect(page.locator('#podcast-ttl-days')).toHaveValue(
      String(podcast.chosenTtlDays ?? podcast.ttlDays),
    );
    await expect(page.locator('#live-lease-secs')).toHaveValue(
      String(lease.chosen ?? lease.effective),
    );
    await expect(page.locator('#stt-device')).toHaveValue(stt.device);
    await expect(page.locator('#stt-threads')).toHaveValue(
      String(stt.chosenThreads ?? stt.threads),
    );

    // The words under the controls name the bound in force, which is how a
    // saved-but-not-applied value would show up on screen.
    const artworkHint = page
      .locator('.url-editor-row', { hasText: 'Artwork cache limit' })
      .locator('.default-hint');
    await expect(artworkHint).toContainText(`In force: ${artwork.maxMb} MB`);
    await expect(artworkHint).toContainText(`after ${artwork.ttlDays} days`);
    const leaseHint = page
      .locator('.url-editor-row', { hasText: 'Free an abandoned stream after' })
      .locator('.default-hint');
    await expect(leaseHint).toContainText(`In force: ${lease.effective} s`);
    await expect(leaseHint).toContainText('Only a live VIEW is freed');
    const sttHint = page
      .locator('.url-editor-row', { hasText: 'Speech-to-text engine' })
      .locator('.default-hint');
    await expect(sttHint).toContainText(`In force: ${stt.device}`);

    // Beyond the numbers: what a live channel costs, and what else may run.
    const ota = await ipc<OtaOptions>(request, 'ota_options');
    const workers = await ipc<WorkerState>(request, 'workers');
    await expect(page.locator('#ota-transcode')).toBeChecked({ checked: ota.transcode });
    await expect(page.locator('#ota-captions')).toBeChecked({ checked: ota.captions });
    // The switch list is the shell's own, not a copy in the template — a worker
    // this build does not have cannot appear, and one it has cannot be missing.
    expect(workers.workers.length).toBeGreaterThan(5);
    for (const worker of workers.workers) {
      await expect(
        page.locator(`#worker-${worker.id}`),
        `${worker.label} is drawn`,
      ).toBeVisible();
      await expect(page.locator(`#worker-${worker.id}`)).toBeChecked({ checked: worker.on });
    }
    // Bounded by the ROW'S OWN LABEL, not by its text: the caption-language row
    // below says "live TV captions" and `hasText` is case-insensitive and
    // matches descendants, so a bare `hasText: 'Live TV'` resolved TWO rows
    // (bench 2026-11-14: the parity run for 0.2.619 failed on strict mode over
    // exactly this).
    const otaHint = page
      .locator('.url-editor-row')
      .filter({ has: page.locator('.url-label', { hasText: /^\s*Live TV\s*$/ }) })
      .locator('.default-hint');
    await expect(otaHint).toHaveCount(1);
    await expect(otaHint).toContainText(ota.transcode ? 'transcoding to H.264' : 'copying the stream');

    // A phone: the rows wrap, the page does not scroll sideways, and every
    // control is still big enough to press with a thumb.
    await page.setViewportSize({ width: 390, height: 844 });
    for (const id of CONTROLS) {
      const control = page.locator(id);
      await control.scrollIntoViewIfNeeded();
      await expect(control, `${id} is on screen at 390 px`).toBeVisible();
      const box = await control.boundingBox();
      expect(box, `${id} has a box`).not.toBeNull();
      expect(box!.height, `${id} is tall enough to press`).toBeGreaterThanOrEqual(24);
    }
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(sideways, 'the About panel wraps instead of scrolling sideways').toBeLessThanOrEqual(1);

    // The kiosk: 1920 wide must not turn one row into a column of orphaned
    // fields, and the whole set stays on the page.
    await page.setViewportSize({ width: 1920, height: 1080 });
    for (const id of CONTROLS) {
      const control = page.locator(id);
      const box = await control.boundingBox();
      expect(box, `${id} has a box on the TV`).not.toBeNull();
      // A switch is SQUARE, and WCAG 2.5.8's 24x24 is the whole target: 40 px
      // wide would be a slider this row does not draw (bench 2026-11-14: the
      // Live TV pair measured 24x24 and failed a width rule written for the
      // text fields beside it).
      const isSwitch = (await control.getAttribute('type')) === 'checkbox';
      expect(
        box!.width,
        isSwitch
          ? `${id} is a full-size switch at 1920 px`
          : `${id} keeps a usable width at 1920 px`,
      ).toBeGreaterThanOrEqual(isSwitch ? 24 : 40);
    }
  });
});
