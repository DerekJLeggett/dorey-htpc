#!/usr/bin/env node
/**
 * Compare local Ollama models on the app's OWN analysis prompt.
 *
 * The prompt text below is copied verbatim from `frontend/src-tauri/src/ollama.rs`
 * (`RECORDING_PREAMBLE` + the `analysis` branch of `single_recording_system`),
 * so this measures the job the library actually asks a model to do — not a
 * synthetic benchmark. Keep it in step if that prompt changes; the unit test
 * `RECORDING_PREAMBLE` in the same file is the source of truth.
 *
 * What it measures, and what it does NOT: wall time, tokens, decode rate, and a
 * STRUCTURAL rubric (overview line, topic bullets, ads section, timestamped
 * notable moments) plus a crude grounding ratio (how many proper names in the
 * answer actually occur in the transcript). None of that is an accuracy score —
 * read the answers before believing a winner.
 *
 *   node scripts/compare-ollama-models.mjs                       # three models
 *   node scripts/compare-ollama-models.mjs --only llama3.2:3b
 *   node scripts/compare-ollama-models.mjs --transcript some.txt
 *
 * Transcript source, in order: --transcript, THEDOREY_TRANSCRIPT, or fetched
 * from the box (`THEDOREY_APP_URL`, default http://media-box:8780) through the LAN
 * gateway: the newest video capture's `.txt` sidecar via /__lan/asset.
 *
 * Each run writes `frontend/explore-out/model-runs/<model>.json` and rewrites
 * `frontend/explore-out/models.md` from every run present, so the three models
 * can be benched in separate commands (a cold 9B load can take minutes).
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const APP_URL = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const OLLAMA = (process.env.THEDOREY_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
const MODELS = (flag('--only') ?? process.env.EXPLORE_MODELS ?? 'llama3.2:3b,ornith:latest,bonsai-2:latest')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX ?? 8192);
const NUM_PREDICT = Number(process.env.EXPLORE_NUM_PREDICT ?? 500);
const BODY_CHARS = 5000;
const TIMEOUT_MS = Number(process.env.EXPLORE_MODEL_TIMEOUT_MS ?? 900_000);

/** Verbatim from `ollama.rs` — the app's own instructions for this task. */
const RECORDING_PREAMBLE =
  'The input is a speech-to-text transcript of a recorded broadcast, so expect ' +
  'errors, fragments and repeated lines. Timestamps in [brackets] are the ' +
  'capture clock. Never invent facts that are not in it. No preamble.';
const ANALYSIS_SYSTEM =
  "Analyse this recorded broadcast transcript: one overview sentence; then a " +
  "'Topics:' section with 3-6 '- ' bullets; then an 'Ads & music:' section with " +
  "'- ' bullets (or '- none detected'); then a 'Notable moments:' section with " +
  'up to 3 \'- \' bullets, each quoting the [timestamp] where it happens. Keep ' +
  'names, numbers, places and times.';

/** The newest video capture's transcript, through the gateway the crawler uses. */
async function transcriptFromBox() {
  const listRes = await fetch(`${APP_URL}/__lan/ipc/recordings_list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ limit: 2000 }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!listRes.ok) throw new Error(`recordings_list ${listRes.status}`);
  const rows = await listRes.json();
  const videos = (Array.isArray(rows) ? rows : []).filter(
    (r) => typeof r?.file_path === 'string' && /\.(mp4|mkv|ts|m4v)$/i.test(r.file_path),
  );
  for (const row of videos) {
    const txt = `${row.file_path.replace(/\.[^.]+$/, '')}.txt`;
    const res = await fetch(`${APP_URL}/__lan/asset/${encodeURIComponent(txt)}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const text = await res.text();
      if (text.trim().length > 400) {
        return { text, source: `${APP_URL} :: ${txt}` };
      }
    }
  }
  throw new Error(`no transcript sidecar found on ${APP_URL} — pass --transcript <file>`);
}

async function loadTranscript() {
  const given = flag('--transcript') ?? process.env.THEDOREY_TRANSCRIPT;
  if (given) {
    return { text: fs.readFileSync(given, 'utf8'), source: path.resolve(given) };
  }
  return transcriptFromBox();
}

/** Trim to the same 5000 characters the bench used, on a line boundary. */
function bodyOf(text) {
  if (text.length <= BODY_CHARS) return text;
  const cut = text.slice(0, BODY_CHARS);
  const at = cut.lastIndexOf('\n');
  return at > 400 ? cut.slice(0, at) : cut;
}

/** Structural checks only — a shape the prompt asked for, not a truth claim. */
function rubric(answer) {
  const lines = answer.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines.find((l) => !l.startsWith('-')) ?? '';
  const section = (name) => {
    const start = lines.findIndex((l) => new RegExp(`^${name}:?$`, 'i').test(l));
    if (start < 0) return [];
    const rest = [];
    for (const line of lines.slice(start + 1)) {
      if (/^(topics|ads & music|notable moments|summary|key points):?$/i.test(line)) break;
      rest.push(line);
    }
    return rest;
  };
  const topics = section('Topics').filter((l) => l.startsWith('- '));
  const ads = section('Ads & music');
  const notable = section('Notable moments').filter((l) => l.startsWith('- '));
  const stamped = notable.filter((l) => /\[\d{1,2}:\d{2}/.test(l));
  return {
    overviewChars: first.length,
    topics: topics.length,
    adsSection: ads.length > 0,
    adsNone: ads.some((l) => /^-\s*none detected/i.test(l)),
    notable: notable.length,
    notableStamped: stamped.length,
    shapeOk: first.length >= 40 && topics.length >= 3 && ads.length > 0,
  };
}

/** How many proper names the answer uses that the transcript actually contains. */
function grounding(answer, transcript) {
  const hay = transcript.toLowerCase();
  const names = new Set(
    (answer.match(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})*/g) ?? [])
      .map((n) => n.trim())
      .filter((n) => !/^(The|And|But|This|That|Then|When|With|From|After|Before|Topics|Ads|Notable|Moments|Music)$/.test(n)),
  );
  const found = [...names].filter((n) => hay.includes(n.toLowerCase()));
  return { names: names.size, found: found.length, missing: [...names].filter((n) => !found.includes(n)).slice(0, 8) };
}

const SYSTEM = `${RECORDING_PREAMBLE} ${ANALYSIS_SYSTEM}`;
const messagesFor = (body) => [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: body },
];

/**
 * OpenAI-wire host (llama-server, vLLM): the shape `ollama_compat.rs` uses.
 *
 * llama-server carries no `/api/chat` at all — the app learns that from a 404
 * and translates, so the bench must too, or the same host would look "broken"
 * here while the app talks to it happily. Its `timings` block is the honest
 * decode figure (usage alone has no duration).
 */
async function runOpenAi(model, body, started = Date.now()) {
  const res = await fetch(`${OLLAMA}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      max_tokens: NUM_PREDICT,
      temperature: 0.2,
      messages: messagesFor(body),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const wallMs = Date.now() - started;
  if (!res.ok) {
    return { ok: false, wire: 'openai', wallMs, error: `http ${res.status}: ${(await res.text()).slice(0, 200)}` };
  }
  const answer = await res.json();
  const content = String(answer?.choices?.[0]?.message?.content ?? '').trim();
  const t = answer?.timings ?? {};
  const tokens = answer?.usage?.completion_tokens ?? t.predicted_n ?? null;
  const decodeMs = t.predicted_ms ? Math.round(t.predicted_ms) : null;
  return {
    ok: content.length > 0,
    wire: 'openai',
    wallMs,
    content,
    empty: content.length === 0,
    promptTokens: answer?.usage?.prompt_tokens ?? t.prompt_n ?? null,
    tokens,
    decodeMs,
    loadMs: t.load_ms ? Math.round(t.load_ms) : 0,
    queueMs: Math.max(0, wallMs - (t.prompt_ms ?? 0) - (t.predicted_ms ?? 0) - (t.load_ms ?? 0)),
    tokensPerSecond: tokens && decodeMs ? Math.round((tokens / (decodeMs / 1000)) * 10) / 10 : null,
  };
}

async function runOllama(model, body) {
  const started = Date.now();
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      options: { num_ctx: NUM_CTX, num_predict: NUM_PREDICT, temperature: 0.2 },
      messages: messagesFor(body),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const wallMs = Date.now() - started;
  if (res.status === 404) {
    const bodyText = await res.text();
    const notOllama = /not found|404 page|file not found/i.test(bodyText);
    if (notOllama && process.env.THEDOREY_OLLAMA_API !== 'ollama') {
      return runOpenAi(model, body, started);
    }
    return { ok: false, wallMs, error: `ollama 404: ${bodyText.slice(0, 200)}` };
  }
  if (!res.ok) {
    return { ok: false, wallMs, error: `ollama ${res.status}: ${(await res.text()).slice(0, 200)}` };
  }
  const answer = await res.json();
  const content = String(answer?.message?.content ?? '').trim();
  const evalCount = answer?.eval_count ?? null;
  const evalMs = answer?.eval_duration ? Math.round(answer.eval_duration / 1e6) : null;
  const loadMs = answer?.load_duration ? Math.round(answer.load_duration / 1e6) : 0;
  const promptMs = answer?.prompt_eval_duration ? Math.round(answer.prompt_eval_duration / 1e6) : 0;
  // Ollama answers one request per model: whatever is left of `total_duration`
  // after load/prompt/eval is time spent WAITING for the scheduler, i.e. other
  // clients (here: the app on media-box). Without this split a contended box reads
  // as a slow model — a 2-token answer once showed 165 s wall with 16 ms eval.
  const totalMs = answer?.total_duration ? Math.round(answer.total_duration / 1e6) : wallMs;
  const queueMs = Math.max(0, totalMs - loadMs - promptMs - (evalMs ?? 0));
  return {
    ok: content.length > 0,
    wire: 'ollama',
    wallMs,
    content,
    empty: content.length === 0,
    promptTokens: answer?.prompt_eval_count ?? null,
    tokens: evalCount,
    decodeMs: evalMs,
    loadMs,
    queueMs,
    tokensPerSecond: evalCount && evalMs ? Math.round((evalCount / (evalMs / 1000)) * 10) / 10 : null,
  };
}

async function runSearch(model, body) {
  if (process.env.THEDOREY_OLLAMA_API === 'openai') {
    return runOpenAi(model, body);
  }
  return runOllama(model, body);
}

const transcript = await loadTranscript();
const body = bodyOf(transcript.text);
const runsDir = path.join(process.cwd(), 'explore-out', 'model-runs');
fs.mkdirSync(runsDir, { recursive: true });
// One file per (model, host): the same weights on Ollama and on a bare
// llama-server are two different measurements, and merging them hid that.
const hostTag = new URL(OLLAMA).port || 'default';
const runFile = (model) => path.join(runsDir, `${model.replace(/[^\w.-]+/g, '_')}-${hostTag}.json`);

console.log(
  `prompt: ${RECORDING_PREAMBLE.length + ANALYSIS_SYSTEM.length} chars of instructions, ` +
    `${body.length} chars of transcript (${transcript.source})`,
);
console.log(`models: ${MODELS.join(', ')} · num_ctx ${NUM_CTX} · num_predict ${NUM_PREDICT}\n`);

for (const model of MODELS) {
  process.stdout.write(`${model.padEnd(20)} … `);
  try {
    const result = await runSearch(model, body);
    const record = {
      model,
      atMs: Date.now(),
      target: APP_URL,
      ollama: OLLAMA,
      bodyChars: body.length,
      options: { num_ctx: NUM_CTX, num_predict: NUM_PREDICT },
      ...result,
      rubric: result.ok ? rubric(result.content) : null,
      grounding: result.ok ? grounding(result.content, transcript.text) : null,
    };
    fs.writeFileSync(runFile(model), JSON.stringify(record, null, 2));
    if (!result.ok) {
      console.log(`FAILED (${result.error ?? 'empty content'}) in ${Math.round(result.wallMs / 1000)}s`);
      continue;
    }
    const r = record.rubric;
    const g = record.grounding;
    console.log(
      `${Math.round(result.wallMs / 1000)}s · ${result.tokens ?? '?'} tok · ` +
        `${result.tokensPerSecond ?? '?'} t/s · shape ${r.shapeOk ? 'ok' : 'BAD'} ` +
        `(topics ${r.topics}, notable ${r.notableStamped}/${r.notable}) · ` +
        `names ${g.found}/${g.names} in transcript`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    fs.writeFileSync(
      runFile(model),
      JSON.stringify({ model, atMs: Date.now(), ok: false, error: message }, null, 2),
    );
    console.log(`FAILED (${message})`);
  }
}

/** Rewrite the report from EVERY run on disk, so split benches merge. */
const runs = fs
  .readdirSync(runsDir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8')))
  .sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));

const md = [
  '# Local model comparison — the app’s own analysis prompt',
  '',
  `Prompt: \`RECORDING_PREAMBLE\` + the \`analysis\` system text from \`ollama.rs\`, verbatim.`,
  `Transcript: ${body.length} chars from ${transcript.source}.`,
  `Options: num_ctx ${NUM_CTX}, num_predict ${NUM_PREDICT}, temperature 0.2.`,
  '',
  '| model (wire) | wall | queued | load | tokens | t/s | shape | topics | notable w/ time | names in transcript |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...runs.map((r) => {
    if (!r.ok) return `| \`${r.model}\` | ${Math.round((r.wallMs ?? 0) / 1000)}s | — | — | — | — | FAILED: ${r.error ?? 'empty content'} | — | — | — |`;
    return `| \`${r.model}\` (${r.wire ?? 'ollama'}) | ${Math.round(r.wallMs / 1000)}s | ${Math.round((r.queueMs ?? 0) / 1000)}s | ${Math.round((r.loadMs ?? 0) / 1000)}s | ${r.tokens ?? '?'} | ${r.tokensPerSecond ?? '?'} | ${r.rubric.shapeOk ? 'ok' : '**bad**'} | ${r.rubric.topics} | ${r.rubric.notableStamped}/${r.rubric.notable} | ${r.grounding.found}/${r.grounding.names} |`;
  }),
  '',
  'Wall time includes the model load, which on this box is the dominant cost of a switch ' +
    '(measured 433 s once while another generation held the card). Tokens and t/s come from ' +
    "Ollama's own counters. The rubric is structural, and the name check only asks whether a " +
    'capitalised phrase occurs somewhere in the transcript — read the answers before drawing a ' +
    'conclusion about quality.',
  '',
  ...runs.flatMap((r) => [
    `## \`${r.model}\``,
    '',
    r.ok
      ? [
          `_wall ${Math.round(r.wallMs / 1000)}s · prompt ${r.promptTokens ?? '?'} tok · ${r.tokens ?? '?'} out · ${r.tokensPerSecond ?? '?'} t/s · ` +
            `names not found: ${r.grounding.missing.length ? r.grounding.missing.join(', ') : 'none'}_`,
          '',
          '```text',
          r.content.slice(0, 2500),
          '```',
        ].join('\n')
      : `> failed: ${r.error ?? 'empty content'}`,
    '',
  ]),
];
fs.mkdirSync(path.join(process.cwd(), 'explore-out'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), 'explore-out', 'models.md'), md.join('\n'));
console.log(`\nreport -> ${path.relative(process.cwd(), path.join(process.cwd(), 'explore-out', 'models.md'))}`);
