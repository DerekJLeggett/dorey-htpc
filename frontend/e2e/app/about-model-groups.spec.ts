import { test, expect, type APIRequestContext } from '@playwright/test';

/**
 * About → Connection & Storage → Local AI, against the LIVE app.
 *
 * The panel used to carry ONE PICKER PER JOB (live caption summary, recording
 * summary, podcast chapters, MCP tool chat, thumbnail, transcript search) —
 * four of them for the same text work, and every split between those four is
 * another whole llama-server load on a box that keeps one model resident.
 *
 * It now draws three choices:
 *  - **text jobs** — one picker that pins all four at once;
 *  - **thumbnail** (vision) and **transcript search** (embedding) — their own,
 *    because a model that can do one of those cannot do the other.
 *
 * The 412px half exists because the panel was 491px wide on a 412px screen:
 * `.about-page` is a single-column grid whose `auto` track sized to
 * max-content, and a `<select>` is `white-space: pre`, so one long option
 * stretched every tab while `main.app-content` clipped the overflow and hid
 * it. `minmax(0, 1fr)` plus a phone-width floor on the pickers is the fix, and
 * a page-level `scrollWidth` check would have missed it — measure BOXES.
 *
 * Nothing here writes: the pickers are read, never changed, so a run cannot
 * pin a model on somebody's box.
 *
 * It EXECUTES on a box whose AI host is down, because both tests used to skip
 * the moment `ollama_status` said `reachable: false` — and a file whose every
 * test skips is `0 of N executed`, which fails the deploy's per-file gate on a
 * green suite (bench 2026-12-04: media-box's host pref is `http://gpu-box:11434` and
 * that machine's Ollama is loopback-only, so the suite ran 147 passed / 0 failed
 * and the gate still refused the build). The rows live inside the panel's
 * `reachable` branch, so an unreachable box draws NONE of them and says so
 * instead: "Local AI (Ollama) Not running" and "Start Ollama (<url>) to enable
 * live caption summaries". That is what the other branch asserts — a panel must
 * not offer model choices it cannot honour.
 */

interface OllamaStatus {
  reachable: boolean;
  url?: string;
  models?: string[];
}

interface OllamaModelChoice {
  routing?: Array<{ task: string; label: string; model: string; source: string; pinned?: string | null }>;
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

async function openAiTab(
  page: import('@playwright/test').Page,
): Promise<import('@playwright/test').Locator> {
  await page.goto('/about');
  await page.getByRole('tab', { name: 'Connection & Storage' }).click();
  const panel = page.locator('.about-tab-panel');
  await expect(panel).toBeVisible();
  return panel;
}

test('draws one model choice for the text jobs, and one each where a model cannot serve', async ({
  page,
  request,
}) => {
  const status = await ipc<OllamaStatus>(request, 'ollama_status');
  const panel = await openAiTab(page);
  const rows = page.locator('.model-routing .status-line');

  if (!status?.reachable) {
    // A host that does not answer is a sentence naming the address it tried —
    // the one fact a reader needs to fix it — and no picker, because a choice
    // over a model server nothing can reach is a control that cannot work.
    expect(status.url, 'the shell names the address it tried').toBeTruthy();
    await expect(panel.getByText('Start Ollama', { exact: false })).toBeVisible();
    await expect(panel.getByText(status.url!, { exact: false }).first()).toBeVisible();
    await expect(rows, 'an unreachable host draws no model rows').toHaveCount(0);
    return;
  }

  // Six tasks, three choices: the four text jobs, the image job, the embedder.
  await expect(rows).toHaveCount(3);

  const labels = (await rows.locator('.status-label').allTextContents()).map((text) => text.trim());
  expect(labels[0], 'the text jobs share the first row').toMatch(/^Text jobs/);
  expect(labels[0]).toContain('live captions');
  expect(labels.join(' | ')).toContain('Thumbnail');
  expect(labels.join(' | ')).toContain('Transcript semantic search');

  // The text row is ONE picker, and its list is the shell's own model list.
  const choice = await ipc<OllamaModelChoice>(request, 'ollama_model_get');
  expect(choice?.routing?.length, 'the shell still routes six jobs').toBe(6);
  const offered = (await rows.first().locator('select option').allTextContents()).map((text) =>
    text.trim(),
  );
  expect(offered.length, 'the text picker always offers a choice').toBeGreaterThan(0);
  for (const model of status.models ?? []) {
    expect(offered, `the text picker offers ${model}`).toContain(model);
  }
});

test('keeps every model row on the page at 412px', async ({ page, request }) => {
  const status = await ipc<OllamaStatus>(request, 'ollama_status');
  await page.setViewportSize({ width: 412, height: 900 });
  await openAiTab(page);
  if (status?.reachable) {
    await expect(page.locator('.model-routing .status-line')).toHaveCount(3);
  } else {
    await expect(page.locator('.model-routing .status-line')).toHaveCount(0);
  }

  const m = await page.evaluate(() => {
    const panel = document.querySelector('.about-tab-panel')?.getBoundingClientRect();
    // The host field is drawn in BOTH states, so the measurement exists on a
    // box whose model rows do not.
    const boxes = [
      ...document.querySelectorAll(
        '.about-tab-panel .url-input, .model-routing .status-line, .model-routing select',
      ),
    ].map((el) => el.getBoundingClientRect());
    return {
      innerWidth: window.innerWidth,
      panelRight: panel ? Math.round(panel.right) : null,
      worstRight: boxes.length ? Math.round(Math.max(...boxes.map((r) => r.right))) : null,
      narrowest: boxes.length ? Math.round(Math.min(...boxes.map((r) => r.width))) : 0,
    };
  });

  expect(m.panelRight, 'the About panel stays on the page').not.toBeNull();
  expect(m.panelRight!, 'the About panel stays on the page').toBeLessThanOrEqual(m.innerWidth + 1);
  expect(m.worstRight!, 'no AI row or picker hangs past the right edge').toBeLessThanOrEqual(
    m.innerWidth + 1,
  );
  expect(m.narrowest, 'every AI control still has a box').toBeGreaterThan(0);
});
