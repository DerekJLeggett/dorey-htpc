#!/usr/bin/env node
/**
 * Score review passes against the facts they were given — deterministically.
 *
 * The review pass asks a local model to word findings from a measured digest.
 * Whether the wording is good is a human call; whether it CITED THINGS THAT
 * WERE NOT THERE is not. This reads `findings-<model>.json` for every model
 * that has run against the same crawl and checks each finding against its own
 * digest:
 *
 *  - `axe=<rule id>` must appear in that route's axe violations;
 *  - `perf=<metric>=` must be a metric the digest actually printed;
 *  - `console=`/`http=`/`focus=` citations need those facts to exist;
 *  - a finding that talks about clicking or pressing when the crawl recorded
 *    no clicks is inventing an action.
 *
 *   node e2e/explore/compare-reviews.mjs
 *
 * Output: `explore-out/<host>/review-compare.md`, plus a line per model. Exit
 * code is 0 always — a comparison is information, and the sizes being compared
 * are different models, not a gate.
 */
import fs from 'node:fs';
import path from 'node:path';

const target = (process.env.THEDOREY_APP_URL ?? 'http://media-box:8780').replace(/\/+$/, '');
const hostSlug = new URL(target).hostname.replace(/[^\w.-]+/g, '_');
const outDir = path.join(process.cwd(), 'explore-out', hostSlug);

const files = fs
  .readdirSync(outDir)
  .filter((name) => /^findings-.+\.json$/.test(name))
  .sort();
if (!files.length) {
  console.error(`no findings-<model>.json in ${outDir} — run \`npm run explore:review\` first`);
  process.exit(1);
}

/** What a digest actually contains, so a citation can be checked against it. */
function factsOf(digest) {
  const axeIds = new Set();
  for (const match of String(digest ?? '').matchAll(/axe=([a-z0-9-]+)/gi)) axeIds.add(match[1].toLowerCase());
  const perfMetrics = new Set();
  for (const match of String(digest ?? '').matchAll(/\b(load|dcl|lcp|longestTask|domNodes|resources|transfer)=\d/gi)) {
    perfMetrics.add(match[1].toLowerCase());
  }
  return {
    axeIds,
    perfMetrics,
    hasConsole: /(^|\n)console: \d/.test(digest ?? ''),
    hasHttp: /(^|\n)bad http: \d/.test(digest ?? ''),
    hasFocus: /focus order \(/.test(digest ?? ''),
    hasClicks: /(^|\n)click=/.test(digest ?? ''),
  };
}

const models = [];
for (const file of files) {
  const data = JSON.parse(fs.readFileSync(path.join(outDir, file), 'utf8'));
  const rows = [];
  for (const finding of data.findings ?? []) {
    if (!finding.ok) {
      rows.push({ route: finding.route, ok: false, reason: `review failed: ${finding.error}` });
      continue;
    }
    const facts = factsOf(finding.digest);
    const text = String(finding.content ?? '');
    const lines = text
      .split('\n')
      .map((line) => line.replace(/^[\s*\-•]+/, '').trim())
      .filter((line) => line.length > 3 && !/^nothing to report\.?$/i.test(line));

    let validCites = 0;
    let badCites = [];
    for (const match of text.matchAll(/axe=([a-z0-9-]+)/gi)) {
      const id = match[1].toLowerCase();
      if (facts.axeIds.has(id)) validCites += 1;
      else badCites.push(`axe=${id}`);
    }
    for (const match of text.matchAll(/perf=(\w+)=/gi)) {
      const metric = match[1].toLowerCase();
      if (facts.perfMetrics.has(metric)) validCites += 1;
      else badCites.push(`perf=${metric}`);
    }
    for (const match of text.matchAll(/http=(\d+|\?|<)/gi)) {
      if (facts.hasHttp) validCites += 1;
      else badCites.push('http=');
    }
    if (/console=/i.test(text)) {
      if (facts.hasConsole) validCites += 1;
      else badCites.push('console=');
    }
    // Template echoes ("(http=<status> <path>)") are a failed citation, not a
    // placeholder: the reader cannot check anything with it.
    const echoed = /<[a-z ]+>/i.test(text);
    const inventedPress = !facts.hasClicks && /\b(click|press|tap)\w*\b/i.test(text);

    rows.push({
      route: finding.route,
      ok: true,
      findings: lines.length,
      validCites,
      badCites: [...new Set(badCites)],
      echoed,
      inventedPress,
      chars: text.length,
      tokens: finding.evalCount ?? null,
      wallMs: finding.wallMs ?? null,
    });
  }
  const usable = rows.filter((r) => r.ok && r.validCites > 0 && !r.badCites.length && !r.inventedPress && !r.echoed);
  models.push({
    model: data.model,
    file,
    routes: rows.length,
    usableRoutes: usable.length,
    findings: rows.reduce((sum, r) => sum + (r.findings ?? 0), 0),
    badCites: rows.reduce((sum, r) => sum + (r.badCites?.length ?? 0), 0),
    echoed: rows.filter((r) => r.echoed).length,
    inventedPress: rows.filter((r) => r.inventedPress).length,
    avgTokens: (() => {
      const counted = rows.filter((r) => r.tokens);
      return counted.length ? Math.round(counted.reduce((s, r) => s + r.tokens, 0) / counted.length) : null;
    })(),
    avgWallS: (() => {
      const counted = rows.filter((r) => r.wallMs);
      return counted.length ? Math.round(counted.reduce((s, r) => s + r.wallMs, 0) / counted.length / 1000) : null;
    })(),
    rows,
  });
}

const md = [
  `# Review comparison — ${hostSlug}`,
  '',
  'Each model read the SAME crawl digests. "Usable" means every citation exists in',
  'the facts it was handed, nothing was echoed as a template, and it did not',
  'describe a press the crawl never made. Wording quality is still a human call.',
  '',
  '| model | routes usable | findings | bad citations | echoed template | invented press | avg tokens | avg wall |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ...models.map(
    (m) =>
      `| \`${m.model}\` | ${m.usableRoutes}/${m.routes} | ${m.findings} | ${m.badCites} | ${m.echoed} | ${m.inventedPress} | ${m.avgTokens ?? '?'} | ${m.avgWallS ?? '?'}s |`,
  ),
  '',
];
for (const model of models) {
  md.push(`## \`${model.model}\``, '');
  for (const row of model.rows) {
    if (!row.ok) {
      md.push(`- \`${row.route}\` — ${row.reason}`);
      continue;
    }
    const flags = [
      row.badCites.length ? `bad: ${row.badCites.join(', ')}` : '',
      row.echoed ? 'echoed a template' : '',
      row.inventedPress ? 'described a press that never happened' : '',
    ].filter(Boolean);
    md.push(
      `- \`${row.route}\` — ${row.findings} finding(s), ${row.validCites} valid citation(s)${flags.length ? ` — ${flags.join('; ')}` : ''}`,
    );
  }
  md.push('');
}
fs.writeFileSync(path.join(outDir, 'review-compare.md'), md.join('\n'));
for (const model of models) {
  console.log(
    `${model.model.padEnd(18)} ${model.usableRoutes}/${model.routes} usable · ${model.findings} finding(s) · ` +
      `${model.badCites} bad cite(s) · ${model.echoed} echo(es) · ${model.inventedPress} invented press · ` +
      `${model.avgTokens ?? '?'} tok · ${model.avgWallS ?? '?'}s`,
  );
}
console.log(`-> ${path.relative(process.cwd(), path.join(outDir, 'review-compare.md'))}`);
