/**
 * Fails fast, with an actionable message, when the desktop app is not
 * serving its LAN gateway. The app suite has no webServer: starting the
 * real shell is the caller's job.
 *
 * It also waits for a box that is still RECOVERING. A deploy restarts the unit,
 * and the interrupted-capture resume, the entity workers and the transcription
 * backfill all wake with it: the gateway answers throughout, but a page that
 * renders in 0.3 s on a settled box takes 8-12 s while those own the cores —
 * which reads as a dozen spec failures that all pass on a re-run (bench
 * 2026-11-15: a deploy's own parity run right after the restart reported 12
 * failures in 4.6 min, every one of them a timeout, and the same suite against
 * the settled box finished 17/17 in 32.7 s). One round trip through the real
 * IPC dispatch is the measurement, because the storm shows up there first.
 *
 * The wait never fails the run: a box that stays busy is measured with the
 * widened ceilings in `playwright.app.config.ts` and says so in the log, while
 * a box that never answers at all has already been refused by the shim check.
 */
const SETTLE_BUDGET_MS = Number(process.env.THEDOREY_APP_SETTLE_MS ?? 180_000);
const SETTLE_RTT_MS = Number(process.env.THEDOREY_APP_SETTLE_RTT_MS ?? 1_500);

/** Time one real IPC call — the same dispatch every page read goes through. */
async function ipcRoundTrip(base: string): Promise<number> {
  const started = Date.now();
  const res = await fetch(`${base}/__lan/ipc/deploy_cuts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  });
  await res.text();
  return Date.now() - started;
}

export default async function globalSetup(): Promise<void> {
  const base = process.env.THEDOREY_APP_URL ?? 'http://127.0.0.1:8780';
  try {
    const res = await fetch(`${base}/__lan/shim.js`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.text();
    if (!body.includes('__TAURI_INTERNALS__')) {
      throw new Error('response is not the LAN IPC shim');
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `The desktop app's LAN gateway is not answering at ${base} (${detail}).\n` +
        `Start the app first — \`npm run app:dev\`, or launch the installed binary — ` +
        `or set THEDOREY_APP_URL to its gateway origin.`,
    );
  }

  const started = Date.now();
  let last = 0;
  let lastError = '';
  while (Date.now() - started < SETTLE_BUDGET_MS) {
    try {
      last = await ipcRoundTrip(base);
      if (last <= SETTLE_RTT_MS) {
        const waited = Date.now() - started;
        if (waited > 3_000) {
          console.log(
            `[app-suite] waited ${Math.round(waited / 1000)} s for the box to settle ` +
              `(IPC round trip ${last} ms, budget ${SETTLE_RTT_MS} ms)`,
          );
        }
        return;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  console.log(
    `[app-suite] the box is still busy after ${Math.round(
      (Date.now() - started) / 1000,
    )} s — the last IPC round trip took ${last} ms${lastError ? ` (${lastError})` : ''}. ` +
      `Running anyway: the timeouts in this config are for a loaded box.`,
  );
}
