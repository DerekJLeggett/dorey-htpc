import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAppRoutes, PARSER_SANITY_ANCHORS } from '../fixtures/app-routes.cjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outputDir = path.join(rootDir, 'e2e-coverage');

function statusOf(result) {
  if (result.status === 'skipped' || result.status === 'interrupted') return 'skipped';
  if (result.status === 'passed') return 'passed';
  if (result.status === 'failed' || result.status === 'timedOut') return 'failed';
  return result.status;
}

const countStatus = (rows, status) => rows.filter((r) => r.status === status).length;

/**
 * Routes actually visited during the test, attached by the shared `page`
 * fixture in e2e/fixtures/test.ts (initial goto + router navigations).
 */
function visitedRoutesOf(result) {
  try {
    const attachment = (result.attachments || []).find((a) => a.name === 'visited-routes');
    if (!attachment) return [];
    const parsed = JSON.parse(attachment.body.toString('utf8'));
    return Array.isArray(parsed) ? parsed.filter((r) => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

export default class E2eCoverageReporter {
  onBegin() {
    this.entries = [];
    this.startedAt = Date.now();
  }

  onTestEnd(test, result) {
    // titlePath is ["<root>", "<project>", "<spec-file>", ...describe titles, test title]
    const titleParts = test.titlePath();
    const project = titleParts.length >= 2 ? titleParts[1] : (titleParts[0] || 'unknown');
    this.entries.push({
      project,
      title: titleParts.slice(2).join(' > '),
      file: path.basename(test.location.file),
      status: statusOf(result),
      durationMs: result.duration,
      routes: visitedRoutesOf(result),
    });
  }

  onEnd() {
    if (!this.entries) return;
    try {
      fs.mkdirSync(outputDir, { recursive: true });
      this.writeSummary();
    } catch (error) {
      // Never fail the test run because the coverage report could not be written.
      console.error('[e2e coverage] failed to write report:', error);
    }
  }

  writeSummary() {
    const projects = [...new Set(this.entries.map((e) => e.project))].filter(Boolean).sort();
    const byFile = new Map();
    for (const entry of this.entries) {
      if (!byFile.has(entry.file)) byFile.set(entry.file, []);
      byFile.get(entry.file).push(entry);
    }
    const fileNames = [...byFile.keys()].sort();

    const totals = {
      passed: countStatus(this.entries, 'passed'),
      skipped: countStatus(this.entries, 'skipped'),
      failed: countStatus(this.entries, 'failed'),
    };
    const elapsedSec = Math.round((Date.now() - this.startedAt) / 1000);

    const rowsMd = fileNames.map((file) => {
      const rows = byFile.get(file);
      const cells = projects
        .map((project) => {
          const projRows = rows.filter((r) => r.project === project);
          const p = countStatus(projRows, 'passed');
          const s = countStatus(projRows, 'skipped');
          const f = countStatus(projRows, 'failed');
          if (p === 0 && s === 0 && f === 0) return '—';
          return f > 0 ? `**${f}✗** / ${p}✓ / ${s}–` : `${p}✓${s ? ` / ${s}–` : ''}`;
        })
        .join(' | ');
      return `| ${file} | ${cells} | ${countStatus(rows, 'passed')} | ${countStatus(rows, 'skipped')} | ${countStatus(rows, 'failed')} |`;
    }).join('\n');

    // Aggregate real route visits across the whole run.
    const routeFiles = new Map(); // route -> { files: Set<file>, tests: number }
    for (const entry of this.entries) {
      for (const route of entry.routes) {
        if (!routeFiles.has(route)) routeFiles.set(route, { files: new Set(), tests: 0 });
        const info = routeFiles.get(route);
        info.files.add(entry.file);
        info.tests += 1;
      }
    }
    const routeRows = [...routeFiles.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([route, info]) => `| ${route} | ${[...info.files].sort().join(', ')} | ${info.tests} |`)
      .join('\n');
    const routes = [...routeFiles.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([route, info]) => ({ route, specFiles: [...info.files].sort(), testRuns: info.tests }));

    // Compare against the routes actually declared in src/app/app.routes.ts so
    // reports surface under-tested routes, and flag a silently broken parser.
    let appRoutes = [];
    let parserWarning = null;
    try {
      appRoutes = readAppRoutes();
      const missingAnchors = PARSER_SANITY_ANCHORS.filter((a) => !appRoutes.includes(a));
      if (appRoutes.length === 0 || missingAnchors.length > 0) {
        parserWarning = `app route parser looks broken (${appRoutes.length} routes parsed; missing sanity anchors: ${missingAnchors.join(', ') || 'all'})`;
      }
    } catch (error) {
      parserWarning = `app route parser failed: ${error.message}`;
    }
    const visitedRouteSet = new Set(routes.map((r) => r.route));
    const routeGaps = appRoutes.filter((route) => !visitedRouteSet.has(route));

    const markdown = [
      '# E2E coverage report',
      '',
      `_Generated by \`npm run e2e\` via \`e2e/reporters/coverage-reporter.mjs\`. Last run: ${new Date().toISOString()} (${elapsedSec}s). Browser projects: ${projects.join(', ')}._`,
      '',
      '## Run summary',
      '',
      '| Status | Count |',
      '| --- | --- |',
      `| Passed | ${totals.passed} |`,
      `| Skipped | ${totals.skipped} |`,
      `| Failed | ${totals.failed} |`,
      '',
      '> Skipped tests are narrow-viewport/mobile cases where the product intentionally hides or overflows the UI (e.g. the RSS reader sidebar search, desktop header dropdown hovers).',
      '',
      '## Results per spec file',
      '',
      `| Spec | ${projects.join(' | ')} | Passed | Skipped | Failed |`,
      `| --- | ${projects.map(() => '---').join(' | ')} | --- | --- | --- |`,
      rowsMd,
      '',
      '## Routes visited by the suite',
      '',
      '| Route | Spec files that visited it | Test runs |',
      '| --- | --- | --- |',
      routeRows,
      '',
      '> Route coverage is recorded by the shared `page` fixture (e2e/fixtures/test.ts) from real page visits — initial gotos plus client-side router navigations — attached per test and aggregated here.',
      '',
      '## Route coverage gaps',
      '',
      'Declared in `src/app/app.routes.ts` but not visited by this run:',
      '',
      routeGaps.length > 0
        ? routeGaps.map((route) => `- \`${route}\``).join('\n')
        : '_None — every declared route was visited._',
      '',
      ...(parserWarning ? [`> ⚠ ${parserWarning} — treat the gap list above as unreliable.`, ''] : []),
    ].join('\n');

    fs.writeFileSync(path.join(outputDir, 'coverage.md'), markdown);
    fs.writeFileSync(
      path.join(outputDir, 'coverage.json'),
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          durationSeconds: elapsedSec,
          projects,
          totals,
          tests: this.entries,
          routes,
          appRoutes,
          routeGaps,
          parserSanity: parserWarning ? { ok: false, warning: parserWarning } : { ok: true },
        },
        null,
        2
      )
    );
  }
}

// Allow running the reporter directly to summarize the latest run:
//   npm run e2e:coverage  ->  node e2e/reporters/coverage-reporter.mjs
function printLatestSummary() {
  const jsonPath = path.join(outputDir, 'coverage.json');
  if (!fs.existsSync(jsonPath)) {
    console.error('[e2e coverage] no coverage.json yet - run `npm run e2e` first to generate the report.');
    process.exit(1);
  }
  const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const byProject = new Map();
  for (const t of report.tests) {
    if (!byProject.has(t.project)) byProject.set(t.project, { passed: 0, skipped: 0, failed: 0 });
    byProject.get(t.project)[t.status] += 1;
  }
  console.log(`\nE2E coverage report (generated ${report.generatedAt}, ${report.durationSeconds}s):\n`);
  const rows = [...byProject.entries()].map(
    ([project, counts]) =>
      `  ${project.padEnd(14)} passed ${String(counts.passed).padStart(3)}  skipped ${String(counts.skipped).padStart(3)}  failed ${String(counts.failed).padStart(3)}`
  );
  console.log(rows.join('\n'));
  console.log(`  ${'-'.repeat(52)}`);
  console.log(
    `  ${'TOTAL'.padEnd(14)} passed ${String(report.totals.passed).padStart(3)}  skipped ${String(report.totals.skipped).padStart(3)}  failed ${String(report.totals.failed).padStart(3)}`
  );
  console.log(`\n  Full report: e2e-coverage/coverage.md (routes actually visited: ${report.routes.length})\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  printLatestSummary();
}
