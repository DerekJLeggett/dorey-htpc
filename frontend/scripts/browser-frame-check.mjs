#!/usr/bin/env node
/**
 * Does THIS box's browser actually produce animation frames?
 *
 * Playwright's `locator.click()` waits for the element to be STABLE, and it
 * measures stability across two `requestAnimationFrame` ticks. A browser whose
 * renderer never delivers a frame therefore makes every click time out — which
 * reads exactly like a page full of broken buttons, and turned a green gate
 * red for a build nobody had changed (bench 2026-11-22: zero frames on a bare
 * `about:blank`, `gateway-parity` failing at its own `.click()`, while the same
 * spec passed under a real compositor).
 *
 * So the gate asks this question BEFORE it runs a suite, on a blank page that
 * owes the app nothing:
 *
 *   0  frames are being produced — a dead click is the app's problem
 *   1  NO frames — every `locator.click()` will time out; run it headed
 *   2  could not measure (no browser / playwright) — never read as a pass
 *
 * Headed inside `xvfb-run` is the working shape on a display-less box:
 * `xvfb-run -a npx playwright test … --headed` measured 10 frames where
 * headless measured none.
 */
// Imported DYNAMICALLY so a missing playwright is exit 2 ("cannot measure") and
// never exit 1 ("this browser is frame-dead"), which would send the gate to
// Xvfb for a reason that has nothing to do with frames.
const budget = Number(process.env.THEDOREY_FRAME_CHECK_MS ?? 2000);
const args = process.env.THEDOREY_E2E_ARGS ? JSON.parse(process.env.THEDOREY_E2E_ARGS) : [];

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (error) {
  console.log(`frame-check: playwright is not installed here (${firstLine(error)})`);
  process.exit(2);
}

let browser;
try {
  browser = await chromium.launch({ args });
} catch (error) {
  console.log(`frame-check: could not launch a browser (${firstLine(error)})`);
  process.exit(2);
}

try {
  const page = await browser.newPage();
  await page.setContent('<h1>frame check</h1>');
  const frames = await page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        let seen = 0;
        const cap = setTimeout(() => resolve(seen), ms + 500);
        const stop = performance.now() + ms;
        const tick = () => {
          seen += 1;
          if (performance.now() < stop) {
            requestAnimationFrame(tick);
          } else {
            clearTimeout(cap);
            resolve(seen);
          }
        };
        requestAnimationFrame(tick);
      }),
    budget,
  );
  console.log(`frame-check: ${frames} animation frame(s) in ${budget} ms`);
  process.exit(frames > 0 ? 0 : 1);
} catch (error) {
  console.log(`frame-check: could not measure (${firstLine(error)})`);
  process.exit(2);
} finally {
  await browser.close();
}

function firstLine(error) {
  return String(error instanceof Error ? error.message : error).split('\n')[0];
}
