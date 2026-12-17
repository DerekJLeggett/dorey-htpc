#!/usr/bin/env node
/**
 * Run the unit suite and KEEP the whole log.
 *
 * `ng test --watch=false | tail` is how an intermittent failure gets lost: the
 * terminal shows "1 failed" and the line naming the test was thrown away by the
 * pipe. This writes every line to `frontend/unit-test.log` (gitignored) and, on
 * a failure, prints the failing section from that file — so the next flake
 * names itself instead of costing another morning of re-runs.
 *
 * Usage: `npm run test:log` (extra args are passed through, e.g. `--include`).
 */
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const frontend = dirname(here);
const logPath = join(frontend, 'unit-test.log');
const extra = process.argv.slice(2);

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const child = spawn(npx, ['ng', 'test', '--watch=false', ...extra], {
  cwd: frontend,
  // `npx.cmd` is a batch file on Windows and needs a shell to start.
  shell: process.platform === 'win32',
  stdio: ['ignore', 'pipe', 'pipe'],
});

const log = createWriteStream(logPath);
child.stdout.pipe(log);
child.stderr.pipe(log);
// Streaming the output as well as writing it: a run that hangs still shows
// where it stopped.
child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

child.on('error', (error) => {
  console.error(`[unit] could not start the test runner: ${error.message}`);
  process.exitCode = 1;
});

child.on('close', (code) => {
  log.end(() => {
    console.log(`\n[unit] full log: ${logPath}`);
    if (code === 0) {
      return;
    }
    // The reporter prints its failures BEFORE the summary, in a block that
    // starts with FAIL (vitest) or a ❯ marker naming the file.
    const text = readFileSync(logPath, 'utf8');
    const start = text.search(/^\s*(FAIL|❯\s+src\/)/m);
    console.error('\n[unit] the run failed; the section that names it:\n');
    console.error(start >= 0 ? text.slice(start, start + 4000) : text.slice(-4000));
  });
  process.exitCode = code ?? 1;
});
