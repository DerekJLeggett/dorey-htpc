import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

/**
 * About → Connection & Storage → Speaking rate, against the LIVE app.
 *
 * The rate is a MACHINE preference: `tts::rate_wpm` decides it once for the
 * process (About's choice > `THEDOREY_TTS_RATE` > 160), and every narration —
 * the assistant's spoken answers AND the pre-generated briefing readings, which
 * run with no webview open — reads that one value. So the row has to agree with
 * the shell, not with localStorage: the shell may clamp the choice, and a
 * deployment override beats a stale pref. This spec reads the shell's own
 * answer and compares the control with it.
 *
 * It presses nothing. The rate belongs to whoever owns the box; a suite that
 * changed it would leave the next reader listening to somebody else's pace.
 */

interface TtsRate {
  stored: number | null;
  wpm: number;
}

const PRESETS = ['130', '160', '190', '220'];

async function ipc<T>(
  request: APIRequestContext,
  cmd: string,
  data: Record<string, unknown> = {},
): Promise<T> {
  const res = await request.post(`/__lan/ipc/${cmd}`, { data });
  expect(res.ok(), `${cmd} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

async function openVoiceSettings(page: Page): Promise<void> {
  await page.goto('/about?tab=connection');
  // The row IS the wait: it renders from the shell's answer (`tts_rate_get`),
  // so seeing it means the read landed. It draws whether or not the box has any
  // synthesiser voices — the fallback sentence below it is a different fact.
  await expect(page.locator('.status-line', { hasText: 'Speaking rate' })).toBeVisible();
}

test.describe('About → Speaking rate', () => {
  test('the control shows the pace the shell will really speak at', async ({ page, request }) => {
    const rate = await ipc<TtsRate>(request, 'tts_rate_get');
    expect(typeof rate.wpm, 'tts_rate_get must answer a pace').toBe('number');
    expect(rate.wpm).toBeGreaterThan(0);

    await openVoiceSettings(page);
    const row = page.locator('.status-line', { hasText: 'Speaking rate' });
    const select = row.locator('select');

    // A stored choice marks its own option; no choice reads as "System
    // default", which is this machine's pace rather than a blank.
    await expect(select).toHaveValue(rate.stored === null ? '' : String(rate.stored));

    const values = await select
      .locator('option')
      .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
    expect(values).toContain('');
    for (const preset of PRESETS) {
      expect(values, `the presets include ${preset}`).toContain(preset);
    }
    // A select whose value matches no option renders blank, so a stored rate
    // that is not a preset keeps a row of its own rather than hiding.
    if (rate.stored !== null && !PRESETS.includes(String(rate.stored))) {
      expect(values).toContain(String(rate.stored));
    }
    expect(values.length).toBe(rate.stored === null || PRESETS.includes(String(rate.stored)) ? 5 : 6);

    // The hint names the pace IN FORCE — the shell's number, which is what a
    // clamped choice or a deployment override actually produces.
    const hint = page.locator('p.section-help', { hasText: 'words a minute' });
    await expect(hint).toBeVisible();
    await expect(hint).toContainText(`${rate.wpm} words a minute`);
    if (rate.stored === null) {
      await expect(hint).toContainText("this machine's own pace");
    }
    if (rate.stored !== null && rate.stored !== rate.wpm) {
      // The pref survives a clamp; the sentence must not claim the stored
      // number is the one being spoken.
      await expect(hint).not.toContainText(`about ${rate.stored} words`);
    }
  });
});
