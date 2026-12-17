import { test, expect } from '@playwright/test';

/**
 * The two ways a player enters a drive without building a route first.
 *
 * The page used to open on a preset and make every visitor press "Drive here",
 * so a reload was a rebuild and a full room still demanded a local street. Both
 * are now shortcuts a fresh browser context can exercise: the last corner is a
 * small localStorage row, and a room that already has a street hands it over in
 * `hello`. Neither test asks Overpass — a public service in a gate would make a
 * failure mean "the network was slow" rather than "the page is wrong".
 */

/** The room the dev server proxies `/room` to (playwright.config.ts). */
const ROOM_WS = 'ws://127.0.0.1:8791/room';
/**
 * The page's own address for that room, through the dev-server proxy.
 *
 * Same-origin on purpose: the lobby reads `/room/status` with `fetch`, so an
 * absolute room URL would be a CORS refusal rather than a preview — and the
 * production host serves the page from the same origin as its room.
 */
const PAGE_ROOM = 'ws://localhost:4200/room';

const CORNER = { lat: 45, lon: -110 };
const STORED_ROAD = {
  key: '45.000,-110.000',
  atMs: Date.now(),
  road: {
    name: 'Resume Test Street',
    highway: 'primary',
    points: [
      { lat: 45.0, lon: -110.0 },
      { lat: 45.001, lon: -110.0 },
      { lat: 45.002, lon: -110.0 },
    ],
    distanceM: 222,
    segments: [{ fromM: 0, name: 'Resume Test Street', highway: 'primary' }],
    startDistanceM: 0,
  },
};

/**
 * Put a street in the room by joining it as a player.
 *
 * The room adopts the first joiner's route, which is exactly the state a page
 * with no local street needs to find. The input keeps the socket inside the
 * room's 15 s grace; `seq` is the room's own ordering, and a message without it
 * is ignored.
 */
async function seedRoom(route: { lat: number; lon: number }[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(ROOM_WS);
    let seq = 0;
    const keepAlive = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            kind: 'input',
            seq: (seq += 1),
            throttle: false,
            brake: false,
            steering: 0,
            fire: false,
            rise: false,
            lower: false,
          }),
        );
      }
    }, 4_000);
    socket.addEventListener('open', () =>
      socket.send(JSON.stringify({ kind: 'join', name: 'Seeder', route, mode: 'drive' })),
    );
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { kind?: string };
      if (message.kind === 'hello') {
        clearInterval(keepAlive);
        resolve(socket);
      }
    });
    socket.addEventListener('error', () => {
      clearInterval(keepAlive);
      reject(new Error(`the room at ${ROOM_WS} is not answering`));
    });
  });
}

test('drives the last corner from the box’s own store, without a query', async ({ page }) => {
  test.setTimeout(120_000);
  const doc = JSON.stringify([STORED_ROAD]);
  // Seeded before the app boots: the page reads both stores in its constructor.
  await page.addInitScript(
    ({ roads, corner }) => {
      localStorage.setItem('thedorey.drive.roads', roads);
      localStorage.setItem('thedorey.drive.roam', roads);
      localStorage.setItem('thedorey.drive.corner', corner);
    },
    { roads: doc, corner: JSON.stringify(CORNER) },
  );

  await page.goto('/drive');
  // The landing is a picker; the exact corner and its saved street live under
  // More setup, which opens on the corner this box last drove.
  await page.locator('#drive-advanced').evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
  await expect(page.locator('#drive-lat')).toHaveValue('45.0000');
  await expect(page.locator('#drive-lon')).toHaveValue('-110.0000');
  await expect(page.locator('#drive-saved')).toContainText('Resume Test Street');
  // One press, and the stored street is DRIVEN instead of rebuilt: this must
  // not wait on a query to a public service.
  await page.locator('#drive-roam').click();
  await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator('#drive-roam-note')).toContainText('Resume Test Street', {
    timeout: 20_000,
  });
  await expect(page.locator('#drive-roam-note')).toContainText('reused');
  // And the press finished, so no "why is it rebuilding" line is left behind.
  await expect(page.locator('#drive-roam-why')).toBeHidden();
});

test('says which automatic retry is running over the stage', async ({ page }) => {
  test.setTimeout(120_000);
  // The retry is 45 s away. Only that delay is shortened, so the test can watch
  // the retry while its own requests stay open.
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) =>
      real(fn, typeof ms === 'number' && ms >= 40_000 ? 2_000 : ms, ...args);
  });
  // The first press is refused, which arms the retry; from then on the requests
  // hang, so the retry's busy state lasts long enough to read.
  let hold = false;
  await page.route('**/api/interpreter**', async (route) => {
    if (!hold) {
      await route.abort('failed');
      return;
    }
    // Held open on purpose: no answer, so the press stays busy.
  });

  await page.goto('/drive');
  // The exact point is under More setup on the new landing.
  await page.locator('#drive-advanced').evaluate((element) => {
    (element as HTMLDetailsElement).open = true;
  });
  await page.fill('#drive-lat', '33.4484');
  await page.fill('#drive-lon', '-112.074');
  await page.locator('#drive-roam').click();
  await expect(page.locator('#drive-roam-note')).toContainText('Asks again on its own', {
    timeout: 20_000,
  });

  hold = true;
  const stage = page.locator('#drive-roam-note');
  await expect(stage).toContainText('Retrying on its own — retry 1 of 2', { timeout: 20_000 });
  // The stage carries the same reason the hidden setup panel would, and says it
  // is a retry rather than a press that just failed.
  await expect(stage).toContainText('has not been read here before');
  await expect(stage).toHaveAttribute('role', 'status');
  // The open setup panel carries the same sentence, so the two cannot disagree.
  await expect(page.locator('#drive-roam-why')).toContainText('Retrying on its own');
});

test('joins a room that already has a street without building one', async ({ page }) => {
  test.setTimeout(120_000);
  const seeder = await seedRoom([
    { lat: 45.0, lon: -110.0 },
    { lat: 45.003, lon: -110.0 },
    { lat: 45.006, lon: -110.0 },
  ]);
  try {
    // The page has no local street: no corner, no saved row, no press.
    await page.goto(`/drive?room=${encodeURIComponent(PAGE_ROOM)}`);
    await expect(page.locator('#drive-room-preview')).toContainText('Seeder', {
      timeout: 20_000,
    });
    // The lobby is reachable from Setup, and the corner controls are still the
    // ones on screen — nothing was built to get here. The exact point lives
    // under More setup on the new landing.
    await expect(page.locator('#drive-join-drive')).toBeVisible();
    await page.locator('#drive-advanced').evaluate((element) => {
      (element as HTMLDetailsElement).open = true;
    });
    await expect(page.locator('#drive-roam')).toBeVisible();
    await expect(page.locator('.drive-page--immersive')).toHaveCount(0);

    // The page joins with an EMPTY route; the room's `hello` hands it the
    // shared street, which is what starts the immersive drive.
    await page.locator('.drive-multiplayer-join .drive-btn--go').click();
    await expect(page.locator('.drive-multiplayer-state')).toContainText('Room connected', {
      timeout: 20_000,
    });
    await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 20_000 });
  } finally {
    await page
      .getByRole('button', { name: 'Leave room' })
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    seeder.close();
  }
});

test('answers a battle question from the room’s own numbers', async ({ page }) => {
  test.setTimeout(120_000);
  // The speaker is faked so the answer is observable without audio; the
  // question arrives through the same event the app's global assistant uses.
  // (The on-device Whisper is real and is not downloaded in a gate.)
  await page.addInitScript(() => {
    const scope = window as unknown as Record<string, unknown>;
    scope['SpeechSynthesisUtterance'] = class {
      lang = '';
      rate = 1;
      constructor(public text: string) {}
    };
    scope['speechSynthesis'] = {
      speak: () => undefined,
      cancel: () => undefined,
      getVoices: () => [],
    };
  });

  const seeder = await seedRoom([
    { lat: 45.0, lon: -110.0 },
    { lat: 45.003, lon: -110.0 },
    { lat: 45.006, lon: -110.0 },
  ]);
  try {
    await page.goto(`/drive?room=${encodeURIComponent(PAGE_ROOM)}`);
    await expect(page.locator('#drive-room-preview')).toContainText('Seeder', {
      timeout: 20_000,
    });
    await page.locator('.drive-multiplayer-join .drive-btn--go').click();
    await expect(page.locator('.drive-page--immersive')).toHaveCount(1, { timeout: 20_000 });

    await expect(page.locator('#drive-radio-ask')).toBeVisible({ timeout: 20_000 });
    // The wake control is rendered only where a microphone can be opened
    // (`BattleVoiceService.canListen`); WebKit exposes no mediaDevices at all,
    // so there is no chip to find and that is not a drive failure.
    const canListen = await page.evaluate(() => !!navigator.mediaDevices?.getUserMedia);
    test.skip(
      !canListen,
      'This browser exposes no microphone API, so the wake control is not rendered',
    );
    await expect(page.locator('#drive-radio-wake')).toBeVisible();
    await expect(page.locator('#drive-radio-alerts')).toHaveAttribute('aria-pressed', 'true');
    // The same seam the desktop shell's assistant uses; a question it strips the
    // wake word from lands here and is answered from the room's own snapshot.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('voice-battle-question', {
          detail: { transcript: 'how much paint have I got left?' },
        }),
      );
    });
    // The answer is the room's own paint count, not a canned line.
    await expect(page.locator('.drive-radio__answer')).toContainText('100 paint left', {
      timeout: 10_000,
    });
    await expect(page.locator('.drive-radio__answer')).toContainText('Three more hits wreck you');
    await expect(page.locator('.drive-radio__heard')).toContainText('how much paint');
  } finally {
    await page
      .getByRole('button', { name: 'Leave room' })
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    seeder.close();
  }
});
