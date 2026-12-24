#!/usr/bin/env node
/**
 * Model-in-the-loop walk: the local model CHOOSES one action, code ACTS and
 * MEASURES the result. This is the "use it as an end user would" half.
 *
 * Why the split is enforced in the code and not in the prompt: a 3B model
 * cannot be trusted to emit Playwright, and it must never be able to name an
 * action it was not offered. So the page is discovered into a CLOSED, numbered
 * list, anything whose name looks consequential is removed BEFORE the model
 * sees it, and the answer is an index into that list. The model contributes
 * judgement ("what would a person try next?"); the browser work, the safety
 * filter and every measurement stay deterministic.
 *
 *   npm run explore:drive                          # PLAN ONLY: prints what it would press
 *   EXPLORE_DRIVE_ALLOW=1 npm run explore:drive    # press it, for real
 *   EXPLORE_DRIVE_ALLOW=1 EXPLORE_DRIVE_ROUTES=/about,/iptv/recordings npm run explore:drive
 *
 * Knobs:
 * - `EXPLORE_DRIVE_ALLOW=1` — required to press anything. Without it the run is
 *   a dry walk: the model still picks, nothing is clicked, and the plan is the
 *   output. Default OFF because this box is a live TV server.
 * - `EXPLORE_DRIVE_ROUTES` — comma-separated paths (default: the declared
 *   routes, capped by `EXPLORE_DRIVE_LIMIT`).
 * - `EXPLORE_STEPS` — model-chosen actions per route (default 4).
 * - `THEDOREY_OLLAMA_URL` — inference host (default http://127.0.0.1:11434).
 * - `EXPLORE_DRIVE_MODEL` — defaults to `EXPLORE_REVIEW_MODEL` or llama3.2:3b.
 * - `EXPLORE_DRIVE_TIMEOUT_MS` — per decision (default 120000).
 *
 * Output: `explore-out/<host>/drive-<slug>.json` + `drive.md` (a transcript a
 * human can read: what it chose, why, what changed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const require = createRequire(import.meta.url);
const { readAppRoutes } = require('../fixtures/app-routes.cjs');

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const outDir = path.join(process.cwd(), 'explore-out', hostSlug);
const ollama = (process.env.THEDOREY_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
const model =
  process.env.EXPLORE_DRIVE_MODEL ?? process.env.EXPLORE_REVIEW_MODEL ?? 'llama3.2:3b';
const steps = Number(process.env.EXPLORE_STEPS ?? 4);
const allowPress = process.env.EXPLORE_DRIVE_ALLOW === '1';
const settleMs = Number(process.env.EXPLORE_SETTLE_MS ?? 1500);
const timeoutMs = Number(process.env.EXPLORE_DRIVE_TIMEOUT_MS ?? 120_000);
const axeEnabled = process.env.EXPLORE_AXE !== '0';
const limit = Number(process.env.EXPLORE_DRIVE_LIMIT ?? 0);
const maxActions = 40;

/**
 * Never offered to the model. A press here costs a tuner, a recording or data
 * on the user's box — the model does not get to weigh that up, so the name
 * never reaches it and the executor refuses one anyway (defence in depth).
 */
const DESTRUCTIVE = new RegExp(
  [
    'delete', 'remove', 'clear', 'reset', 'erase', 'purge', 'uninstall',
    'record', 'sweep', 'refresh', 'rescan', 'scan', 'install', 'restart',
    'stop', 'update', 'save', 'unstar', 'unsubscribe', 'sign out', 'log out',
    'turn off', 'power', 'reboot', 'shutdown', 'transcribe', 'organize',
    'repair', 'cancel', 'play', 'listen', 'watch', 'tune', 'capture', 'seek',
    'download', 'cast', 'trim', 'sleep', 'start',
  ].join('|'),
  'i',
);

/** Git Bash turns `/radio` into `C:/Program Files/Git/radio`; recover the tail. */
function normalizeRoute(raw) {
  let route = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!route) return '';
  const gitBash = route.match(/\/Git\/(.+)$/i);
  if (gitBash) route = gitBash[1];
  return route.startsWith('/') ? route : `/${route}`;
}

const wanted = (process.env.EXPLORE_DRIVE_ROUTES ?? '')
  .split(',')
  .map(normalizeRoute)
  .filter(Boolean);
const routes = wanted.length ? wanted : readAppRoutes().slice(0, limit > 0 ? limit : undefined);
const routeSlug = (route) =>
  route === '/' ? 'root' : route.replace(/^\/+/, '').replace(/[^\w.]+/g, '-');
const cap = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const SYSTEM = [
  'You are exploring a media/TV web app the way a person would, one action at a time.',
  'You are given the actions currently available on the page, numbered from 0.',
  'Answer with ONE JSON object and nothing else:',
  '  {"index": <number>, "why": "<8 words at most>"}',
  'or, when the page is finished: {"stop": true, "why": "<8 words at most>"}.',
  'Choose only from the numbered list. Never invent an index or an action.',
  'Prefer actions that reveal something a test could assert: opening a section,',
  'expanding a list, switching a tab, opening a dialog. Avoid repeating an action',
  'that already had no visible effect. No prose, no code fences.',
].join(' ');

/** Deterministic discovery: only visible, named, permitted controls. */
async function discover(page) {
  const found = await page.evaluate(
    ({ selectorSource, max }) => {
      const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      // The name Playwright's getByRole matches is the ACCESSIBLE name, which
      // leaves out aria-hidden children (the emoji icons). Raw textContent
      // included them, so the locator never matched and the control read as
      // "vanished" — one cause of 24 skipped presses in the first walk.
      const accessibleText = (el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('[aria-hidden="true"]').forEach((node) => node.remove());
        return clean(clone.textContent || '');
      };
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== 'hidden' &&
          style.display !== 'none'
        );
      };
      const region = (el) => {
        const box = el.closest('section, [role="region"], fieldset');
        if (!box) return null;
        const label = box.getAttribute('aria-label');
        if (label) return clean(label);
        const heading = box.querySelector('h1,h2,h3,h4');
        return heading ? clean(heading.textContent) : null;
      };
      const all = [...document.querySelectorAll(selectorSource)];
      return all
        .filter(visible)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const labelledBy = el.getAttribute('aria-labelledby');
          const labelText = labelledBy
            ? clean(
                labelledBy
                  .split(/\s+/)
                  .map((id) => el.ownerDocument.getElementById(id)?.textContent || '')
                  .join(' '),
              )
            : '';
          const named =
            el.getAttribute('aria-label') ||
            labelText ||
            accessibleText(el) ||
            el.getAttribute('placeholder') ||
            '';
          return {
            tag,
            role: el.getAttribute('role'),
            name: clean(named),
            testId: el.getAttribute('data-testid'),
            href: tag === 'a' ? el.getAttribute('href') : null,
            disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
            section: region(el),
          };
        })
        .filter((c) => c.name.length > 0 && !c.disabled)
        .slice(0, max);
    },
    {
      selectorSource:
        'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], ' +
        '[role="tab"], [role="link"], [role="checkbox"], [role="switch"], ' +
        '[role="searchbox"], [role="combobox"], [role="menuitem"], summary',
      max: maxActions * 3,
    },
  );

  const seen = new Set();
  const allowed = [];
  let blocked = 0;
  for (const control of found) {
    const key = `${control.role ?? control.tag}:${control.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (DESTRUCTIVE.test(control.name)) {
      blocked += 1;
      continue;
    }
    if (!control.testId && !roleOf(control)) {
      // A container (a filter row, a card wrapper) has no role to press it by,
      // and its "name" is three children's text run together. Measured on
      // /upcoming: the model picks these two steps in a row and neither can be
      // pressed, so they are not offered at all.
      continue;
    }
    // By NAME only, never by section. Measured: matching the section too made
    // every control on `/iptv/recordings` invisible, because its panels are
    // called "Scheduled recordings" and "recording" is a verb elsewhere. A
    // dangerous dialog still cannot be entered — the control that opens it is
    // blocked by name.
    allowed.push(control);
    if (allowed.length >= maxActions) break;
  }
  return { allowed, blocked };
}

/** The role to press by; `null` means this control cannot be driven safely. */
const roleOf = (control) =>
  control.role ?? (control.tag === 'a' ? 'link' : control.tag === 'button' ? 'button' : null);

function actionLine(control, i) {
  const where = control.section ? ` [${control.section}]` : '';
  const href = control.href && control.href.startsWith('/') ? ` -> ${control.href}` : '';
  return `${i}. ${control.tag}${control.role ? `[role=${control.role}]` : ''} "${control.name}"${href}${where}`;
}

/** Strip a thinking block and pull the first JSON object out of an answer. */
function parseChoice(content) {
  const text = String(content ?? '')
    .replace(/<think[\s\S]*?<\/think>/gi, '')
    .trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, raw: cap(text, 160) };
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (parsed && typeof parsed.index === 'number') {
      return { ok: true, index: parsed.index, why: cap(parsed.why, 80) };
    }
    if (parsed && parsed.stop) return { ok: true, stop: true, why: cap(parsed.why, 80) };
    return { ok: false, raw: cap(text.slice(start, end + 1), 160) };
  } catch {
    return { ok: false, raw: cap(text.slice(start, end + 1), 160) };
  }
}

/** OpenAI wire first when pinned, else Ollama, else learn from a 404 like the app. */
async function ask(prompt) {
  const headers = { 'content-type': 'application/json' };
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: prompt },
  ];
  const openAi = async () => {
    const res = await fetch(`${ollama}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, stream: false, max_tokens: 120, temperature: 0.1, messages }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`openai ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const body = await res.json();
    return String(body?.choices?.[0]?.message?.content ?? '');
  };
  if (process.env.THEDOREY_OLLAMA_API === 'openai') return openAi();

  const res = await fetch(`${ollama}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      stream: false,
      keep_alive: '30m',
      options: { num_ctx: 8192, num_predict: 120, temperature: 0.1 },
      messages,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) {
    const text = await res.text();
    if (/not found|404 page|file not found/i.test(text)) return openAi();
    throw new Error(`ollama 404: ${text.slice(0, 160)}`);
  }
  if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const body = await res.json();
  return String(body?.message?.content ?? '');
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  ignoreHTTPSErrors: true,
});
const report = { target, model, ollama, allowPress, atMs: Date.now(), routes: [] };

try {
  for (const route of routes) {
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(cap(msg.text(), 160));
    });
    page.on('pageerror', (err) => consoleErrors.push(cap(`pageerror: ${err.message}`, 160)));

    const run = { route, steps: [], skipped: [] };
    process.stdout.write(`\n${route}${allowPress ? '' : '  (plan only)'}\n`);
    try {
      await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
      await page.waitForTimeout(settleMs);

      const history = [];
      const pressed = new Set();
      let blankStreak = 0;
      for (let n = 1; n <= steps; n += 1) {
        let { allowed: discovered, blocked } = await discover(page);
        if (!discovered.length) {
          // A press can leave the page mid-render (the library re-reads its
          // index), and an empty snapshot then reads as "nothing to press".
          // One bounded retry separates that from a genuinely bare page.
          await page.waitForTimeout(1500);
          ({ allowed: discovered, blocked } = await discover(page));
        }
        // A control this walk already pressed is not offered again. Measured
        // on the first run: a 3B model re-picks the same entry from a fresh
        // list every step, and a repeat press teaches a test nothing.
        const allowed = discovered.filter(
          (control) => !pressed.has(`${roleOf(control) ?? control.tag}|${control.name}`),
        );
        if (!allowed.length) {
          run.steps.push({
            n,
            skipped: discovered.length
              ? 'every permitted control has been tried'
              : `nothing pressable left (${blocked} withheld as consequential)`,
          });
          break;
        }
        const before = await page.evaluate(() => ({
          path: location.pathname,
          text: document.body.innerText.length,
        }));
        const prompt = [
          `ROUTE ${route} — now at ${before.path}`,
          `Already done: ${history.length ? history.join('; ') : 'nothing yet'}`,
          `Available actions (${allowed.length}, ${blocked} withheld as consequential):`,
          ...allowed.map(actionLine),
          'Which ONE action would a person try next? JSON only.',
        ].join('\n');

        const started = Date.now();
        let choice;
        try {
          choice = parseChoice(await ask(prompt));
        } catch (err) {
          const message = cap(err instanceof Error ? err.message : String(err), 200);
          run.steps.push({ n, error: message, ms: Date.now() - started });
          console.log(`  ${n}. inference failed: ${message}`);
          break;
        }

        const step = { n, ms: Date.now() - started, choice, offered: allowed.length, withheld: blocked };
        if (!choice.ok) {
          step.error = 'the model did not answer with a usable index';
          step.raw = choice.raw;
          run.steps.push(step);
          break;
        }
        if (choice.stop) {
          step.stopped = choice.why ?? 'model said stop';
          run.steps.push(step);
          break;
        }

        const control = allowed[choice.index];
        if (!control) {
          step.error = `index ${choice.index} is outside the offered ${allowed.length}`;
          run.steps.push(step);
          break;
        }
        if (DESTRUCTIVE.test(control.name)) {
          // Unreachable by construction; kept so a future discovery change
          // cannot quietly hand the model a consequential press.
          step.error = `refused a consequential control: ${control.name}`;
          run.steps.push(step);
          break;
        }

        step.action = { tag: control.tag, role: roleOf(control), name: control.name, section: control.section };
        const role = roleOf(control);
        if (!allowPress || !role) {
          step.planned = allowPress ? 'no role to press it by' : 'not pressed (plan only)';
          run.steps.push(step);
          pressed.add(`${role ?? control.tag}|${control.name}`);
          console.log(`  ${n}. ${cap(control.name, 40)} … ${step.planned}`);
          continue;
        }

        try {
          // The list was measured before the model thought; the page may have
          // re-rendered since. Look the SAME control up in a fresh snapshot
          // right before the press, and press only what is still there.
          const fresh = await discover(page).catch(() => null);
          const same = fresh?.allowed.find(
            (c) =>
              (roleOf(c) ?? c.tag) === (role ?? control.tag) &&
              c.name === control.name &&
              (c.href ?? null) === (control.href ?? null),
          );
          const target = same ?? control;
          const locator = target.testId
            ? page.getByTestId(target.testId).first()
            : page.getByRole(roleOf(target), { name: target.name, exact: true }).first();
          if (!(await locator.count().catch(() => 0))) {
            step.error = 'control vanished between discovery and the press';
            run.steps.push(step);
            continue;
          }
          try {
            await locator.click({ timeout: 5_000 });
          } catch (first) {
            // A dropdown or dialog the PREVIOUS press opened can cover this
            // control; that is a state fact, not a broken page. Dismiss it
            // once and press for real before calling it a failure.
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(250);
            await locator.click({ timeout: 5_000 });
            step.retriedAfterEscape = true;
          }
          await page.waitForTimeout(1200);
          const after = await page.evaluate(() => ({
            path: location.pathname,
            text: document.body.innerText.length,
            dialogs: document.querySelectorAll('[role="dialog"], .modal.show, [aria-modal="true"]').length,
          }));
          step.effect = {
            path: after.path,
            routeChanged: after.path !== before.path,
            textDelta: after.text - before.text,
            dialogOpened: after.dialogs > 0,
          };
          if (axeEnabled) {
            try {
              const results = await new AxeBuilder({ page })
                .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
                .analyze();
              step.effect.axeSerious = results.violations.filter(
                (v) => v.impact === 'critical' || v.impact === 'serious',
              ).length;
            } catch (err) {
              step.effect.axeError = cap(err instanceof Error ? err.message : String(err), 120);
            }
          }
          step.consoleErrors = consoleErrors.slice(-4);
          pressed.add(`${role}|${control.name}`);
          const noEffect =
            !step.effect.routeChanged && step.effect.textDelta === 0 && !step.effect.dialogOpened;
          blankStreak = noEffect ? blankStreak + 1 : 0;
          history.push(`${control.name} (${step.effect.routeChanged ? 'navigated' : 'stayed'})`);

          // Follow the app if the press navigated, or the run practices one route.
          if (step.effect.routeChanged) {
            await page.goto(`${target}${route}`, { waitUntil: 'load', timeout: 45_000 });
            await page.waitForTimeout(settleMs);
          } else {
            // Leave the page as it was found: an open menu would otherwise
            // swallow the next press, which reads as "the control is broken".
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(200);
          }
        } catch (err) {
          step.error = cap(err instanceof Error ? err.message : String(err), 180);
        }
        run.steps.push(step);
        if (blankStreak >= 2) {
          run.steps.push({
            n: n + 1,
            skipped: 'two presses had no visible effect — stopping this route',
          });
        }

        const effect = step.effect
          ? `${step.effect.routeChanged ? '-> ' + step.effect.path : 'same route'} text${step.effect.textDelta >= 0 ? '+' : ''}${step.effect.textDelta}${step.effect.dialogOpened ? ' dialog' : ''}${step.effect.axeSerious != null ? ` axe=${step.effect.axeSerious}` : ''}`
          : (step.planned ?? step.error ?? '');
        console.log(
          `  ${n}. ${cap(control.name, 40)} … ${Math.round(step.ms / 1000)}s ${effect}${choice.why ? ` :: ${choice.why}` : ''}`,
        );
        if (blankStreak >= 2) break;
      }
    } catch (err) {
      run.error = cap(err instanceof Error ? err.message : String(err), 200);
    } finally {
      await page.close().catch(() => {});
    }
    report.routes.push(run);
    fs.writeFileSync(
      path.join(outDir, `drive-${routeSlug(route)}.json`),
      JSON.stringify(run, null, 2),
    );
  }
} finally {
  await browser.close();
}

/** The transcript: what it chose, why, and what actually changed. */
const lines = [
  `# Model-driven walk — ${hostSlug}`,
  '',
  `Model: \`${model}\` on ${ollama}. ${allowPress ? 'Presses were executed.' : 'PLAN ONLY — nothing was pressed.'}`,
  `Box: ${target}. Controls whose name looks consequential are withheld before the model sees them.`,
  '',
];
for (const run of report.routes) {
  lines.push(`## ${run.route}`, '');
  if (run.error) lines.push(`> route failed: ${run.error}`, '');
  for (const step of run.steps) {
    if (step.skipped) {
      lines.push(`- (${step.n}) skipped: ${step.skipped}`);
      continue;
    }
    if (step.error) {
      lines.push(`- (${step.n}) **failed**: ${step.error}${step.raw ? ` — raw: \`${step.raw}\`` : ''}`);
      continue;
    }
    if (step.stopped) {
      lines.push(`- (${step.n}) stop: ${step.stopped}`);
      continue;
    }
    const e = step.effect;
    const effect = e
      ? `${e.routeChanged ? `navigated to \`${e.path}\`` : 'stayed on the page'}, text ${e.textDelta >= 0 ? '+' : ''}${e.textDelta}${e.dialogOpened ? ', dialog opened' : ''}${e.axeSerious != null ? `, ${e.axeSerious} serious axe` : ''}`
      : (step.planned ?? 'no effect recorded');
    lines.push(
      `- (${step.n}) \`${step.action.name}\` — ${effect} — _${Math.round(step.ms / 1000)}s, ${step.offered} offered / ${step.withheld} withheld_${step.choice?.why ? ` (model: ${step.choice.why})` : ''}`,
    );
  }
  lines.push('');
}
fs.writeFileSync(path.join(outDir, 'drive.md'), lines.join('\n'));
fs.writeFileSync(path.join(outDir, 'drive.json'), JSON.stringify(report, null, 2));

const executed = report.routes.flatMap((r) => r.steps).filter((s) => s.effect).length;
const refused = report.routes.flatMap((r) => r.steps).filter((s) => s.error).length;
console.log(
  `\n${executed} action(s) executed, ${refused} refused/failed -> ` +
    path.relative(process.cwd(), path.join(outDir, 'drive.md')),
);
