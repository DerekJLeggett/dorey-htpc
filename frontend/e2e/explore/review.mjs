#!/usr/bin/env node
/**
 * Ask a LOCAL model to read the crawl's facts and word findings.
 *
 * This is the half a local model is genuinely good at: the crawl has already
 * measured everything (axe, console, network, timings, focus order, click
 * effects), so the model only ranks and explains, and every sentence it writes
 * is anchored to an id it was handed. It never touches the browser, so it
 * cannot invent a violation — only mis-prioritise one, which a human reading
 * the same JSON can catch.
 *
 *   npm run explore:review                      # every crawled route, 3B model
 *   EXPLORE_REVIEW_MODEL=ornith:latest npm run explore:review
 *   EXPLORE_REVIEW_LIMIT=3 npm run explore:review
 *
 * Knobs:
 * - `THEDOREY_OLLAMA_URL` — default http://127.0.0.1:11434.
 * - `EXPLORE_REVIEW_MODEL` — default llama3.2:3b (the resident one here; every
 *   switch is a fresh llama-server load, so name a model you keep loaded).
 * - `EXPLORE_REVIEW_LIMIT` — routes to review, newest crawl first (default all).
 * - `EXPLORE_REVIEW_ROUTES` — comma-separated paths to review.
 * - `EXPLORE_REVIEW_TIMEOUT_MS` — per route (default 240000). A 3B model on this
 *   box writes ~4 tokens a second and a COLD load can take minutes on its own,
 *   which is why each route fails fast instead of hanging the whole run: a
 *   timeout is reported in the findings as a failure, never as "nothing found".
 *
 * Output: `explore-out/<host>/findings.md` + `findings.json`.
 */
import fs from 'node:fs';
import path from 'node:path';

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const outDir = path.join(process.cwd(), 'explore-out', hostSlug);
const ollama = (process.env.THEDOREY_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
const model = process.env.EXPLORE_REVIEW_MODEL ?? 'llama3.2:3b';
const timeoutMs = Number(process.env.EXPLORE_REVIEW_TIMEOUT_MS ?? 240_000);
const numPredict = Number(process.env.EXPLORE_REVIEW_MAX_TOKENS ?? 250);
const limit = Number(process.env.EXPLORE_REVIEW_LIMIT ?? 0);

if (!fs.existsSync(path.join(outDir, 'index.json'))) {
  console.error(`no crawl at ${outDir} — run \`npm run explore:crawl\` first`);
  process.exit(1);
}

const index = JSON.parse(fs.readFileSync(path.join(outDir, 'index.json'), 'utf8'));
/** Git Bash turns `/radio` into `C:/Program Files/Git/radio`; recover the tail. */
const normalizeRoute = (raw) => {
  let route = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!route) return '';
  const gitBash = route.match(/\/Git\/(.+)$/i);
  if (gitBash) route = gitBash[1];
  return route.startsWith('/') ? route : `/${route}`;
};

const wanted = (process.env.EXPLORE_REVIEW_ROUTES ?? '')
  .split(',')
  .map(normalizeRoute)
  .filter(Boolean);
const routeSlug = (route) =>
  route === '/' ? 'root' : route.replace(/^\/+/, '').replace(/[^\w.]+/g, '-');
const fileFor = (route) => path.join(outDir, `${routeSlug(route)}.json`);
const routes = (wanted.length ? wanted : index.routes.map((r) => r.route)).filter((route) =>
  fs.existsSync(fileFor(route)),
);
const picked = limit > 0 ? routes.slice(0, limit) : routes;

/**
 * A thinking model can spend the whole budget inside `<Think>…</Think>` and
 * return an EMPTY content field (measured on ornith: 9B, four routes, 0/4).
 * The tags are stripped before the emptiness check, and the wire asks the server
 * not to think at all — the same two things `ollama_compat.rs` does.
 */
const stripThink = (text) =>
  String(text ?? '')
    .replace(/<think[\s\S]*?<\/think>/gi, '')
    .trim();

const SYSTEM = [
  'You are reviewing machine-recorded facts from an automated browser crawl of a media/TV app.',
  'The facts are complete. Use ONLY them; never invent a control, a click, a violation, a',
  'selector or a number. A "focus order" line is an observation, not a press that did not',
  'happen — do not suggest pressing controls the crawl did not press.',
  'Cite evidence exactly as (axe=<rule id>, <n> nodes), (http=<status> <path>),',
  '(console=<first words>), (perf=<metric>=<value>) or (focus=<element>).',
  'Each finding: "<critical|high|medium|low>: <what a person would notice, and what to check',
  'to fix it> (<evidence>)". Rank by what someone watching a TV notices first; skip cosmetics.',
  'At most 5 findings. If nothing is substantive, answer exactly "nothing to report".',
  'No preamble, no headings, no bullet characters, no restating the input.',
].join(' ');

/** A compact, fact-only digest of one route — bounded so a 3B model can hold it. */
function digest(record) {
  const lines = [`ROUTE ${record.route} (${record.url})`];
  if (record.error) lines.push(`LOAD ERROR: ${record.error}`);
  const perf = record.perf ?? {};
  lines.push(
    `perf: load=${perf.loadMs}ms dcl=${perf.domContentLoadedMs}ms lcp=${perf.lcpMs}ms ` +
      `longestTask=${perf.longestTaskMs}ms (${perf.longTaskCount}) domNodes=${perf.domNodes} ` +
      `resources=${perf.resourceCount} transfer=${perf.transferBytes}`,
  );
  if (record.axe?.error) {
    lines.push(`axe: DID NOT RUN (${record.axe.error}) — this is not a clean result`);
  } else {
    const violations = record.axe?.violations ?? [];
    lines.push(`axe: ${violations.length} violation(s)`);
    for (const v of violations.slice(0, 10)) {
      lines.push(
        `  axe=${v.id} impact=${v.impact} nodes=${v.nodes} targets=${v.targets.join(', ')} :: ${v.help}`,
      );
      if (v.summary) lines.push(`    ${v.summary}`);
    }
  }
  for (const [label, list] of [
    ['console', record.console],
    ['bad http', record.badStatus],
    ['failed request', record.failedRequests],
    ['page error', record.pageErrors],
  ]) {
    const items = list ?? [];
    if (!items.length) continue;
    lines.push(`${label}: ${items.length}`);
    for (const item of items.slice(0, 8)) lines.push(`  ${item}`);
  }
  const focus = (record.focus ?? []).filter((f) => f && !f.error);
  if (focus.length) {
    lines.push(`focus order (12 tabs): ${focus.map((f) => f.name ?? f.tag).join(' -> ')}`);
  }
  for (const click of record.clicks ?? []) {
    const name = click.control?.name ?? '?';
    if (click.error) lines.push(`click=${name}: ERROR ${click.error}`);
    else if (click.skipped) lines.push(`click=${name}: skipped (${click.skipped})`);
    else {
      lines.push(
        `click=${name}: routeChanged=${click.after?.routeChanged} textDelta=${click.after?.textDelta} ` +
          `dialog=${click.after?.dialogOpened} errors=${(click.consoleErrors ?? []).length}`,
      );
      for (const err of (click.consoleErrors ?? []).slice(0, 3)) lines.push(`    ${err}`);
    }
  }
  const headings = (record.dom?.headings ?? []).map((h) => `h${h.level}:${h.text}`);
  if (headings.length) lines.push(`headings: ${headings.slice(0, 12).join(' | ')}`);
  return lines.join('\n');
}

/**
 * OpenAI wire, the shape `ollama_compat.rs` uses for llama-server/vLLM: the
 * host has no `/api/chat` at all, so a 404 whose body says "not found" is how
 * this script learns the same thing the app learns.
 */
async function askOpenAi(prompt) {
  const res = await fetch(`${ollama}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      max_tokens: numPredict,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`openai ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const body = await res.json();
  const content = stripThink(body?.choices?.[0]?.message?.content);
  if (!content) {
    throw new Error('the model returned no content on the OpenAI wire');
  }
  return {
    content,
    wire: 'openai',
    evalCount: body?.usage?.completion_tokens ?? body?.timings?.predicted_n ?? null,
    promptEvalCount: body?.usage?.prompt_tokens ?? body?.timings?.prompt_n ?? null,
    evalMs: body?.timings?.predicted_ms ? Math.round(body.timings.predicted_ms) : null,
  };
}

async function ask(prompt) {
  const res = await fetch(`${ollama}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      // Keep the model resident: every eviction costs a whole llama-server load
      // (measured 433 s on this box), which dwarfs the review itself.
      keep_alive: '30m',
      think: false,
      options: { num_ctx: 8192, num_predict: numPredict, temperature: 0.2 },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) {
    const text = await res.text();
    if (/not found|404 page|file not found/i.test(text)) {
      return askOpenAi(prompt);
    }
    throw new Error(`ollama 404: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const body = await res.json();
  const content = stripThink(body?.message?.content);
  if (!content) {
    throw new Error(
      'the model returned no content (a thinking model can spend the whole budget on its block)',
    );
  }
  return {
    content,
    wire: 'ollama',
    evalCount: body?.eval_count ?? null,
    promptEvalCount: body?.prompt_eval_count ?? null,
    evalMs: body?.eval_duration ? Math.round(body.eval_duration / 1e6) : null,
  };
}

const findings = [];
for (const route of picked) {
  const record = JSON.parse(fs.readFileSync(fileFor(route), 'utf8'));
  const input = digest(record);
  const started = Date.now();
  process.stdout.write(`reviewing ${route} with ${model} … `);
  try {
    const answer = await ask(input);
    findings.push({ route, ok: true, ...answer, wallMs: Date.now() - started, digest: input });
    console.log(`${Math.round((Date.now() - started) / 1000)}s`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    findings.push({ route, ok: false, error: message, wallMs: Date.now() - started, digest: input });
    console.log(`failed: ${message}`);
  }
}

const when = new Date(index.finishedAt ?? Date.now()).toISOString().replace('T', ' ').slice(0, 16);
const md = [
  `# Exploratory findings — ${index.host}`,
  '',
  `Crawl: ${index.routes.length} route(s) from ${index.target} at ${when} UTC${index.walked ? ', with control presses' : ', without control presses'}.`,
  `Reviewer: \`${model}\` on ${ollama}. The facts are the crawl's; the model only ranked and worded them.`,
  '',
  ...findings.flatMap((f) => [
    `## ${f.route}`,
    '',
    f.ok ? f.content : `> review failed: ${f.error}`,
    '',
    f.ok
      ? `_${Math.round(f.wallMs / 1000)}s · ${f.evalCount ?? '?'} tokens out${f.promptEvalCount ? `, ${f.promptEvalCount} in` : ''}_`
      : '',
    '',
  ]),
];

// One file per MODEL as well as the "latest" pair: comparing two reviewers is
// the point of `compare-reviews.mjs`, and a second run used to overwrite the
// first one's evidence.
const modelSlug = model.replace(/[^\w.-]+/g, '_');
const payload = JSON.stringify({ target: index.target, model, ollama, atMs: Date.now(), findings }, null, 2);
fs.writeFileSync(path.join(outDir, `findings-${modelSlug}.md`), md.join('\n'));
fs.writeFileSync(path.join(outDir, `findings-${modelSlug}.json`), payload);
fs.writeFileSync(path.join(outDir, 'findings.md'), md.join('\n'));
fs.writeFileSync(path.join(outDir, 'findings.json'), payload);
const reviewed = findings.filter((f) => f.ok).length;
const substantive = findings.filter((f) => f.ok && !/^nothing to report\.?$/i.test(f.content)).length;
console.log(
  `\n${reviewed}/${findings.length} reviewed, ${substantive} with findings -> ` +
    path.relative(process.cwd(), path.join(outDir, 'findings.md')),
);
