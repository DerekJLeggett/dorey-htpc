#!/usr/bin/env node
/**
 * Guard: every `run:` block in every workflow is valid bash.
 *
 * GitHub parses a step's script on the runner, inside a job that has already
 * spent minutes — the deploy in deploy-frontend.yml runs after a 20-minute
 * .deb build, so a missing `fi` there costs a whole run before anyone sees it.
 * This reads the workflow YAML directly (no npm dependency: the guards in this
 * directory run before an `npm ci`), pulls out each `run:` scalar and hands it
 * to `bash -n`, which parses without running anything.
 *
 * `${{ … }}` expressions are left as written: bash reads them as a parameter
 * expansion, which `-n` accepts and never expands.
 *
 * Steps that name a `shell:` other than bash/sh are skipped — a `pwsh`,
 * `cmd` or `python` block is a different language, and `bash -n` on it would
 * only produce noise. A step with no `shell:` inherits the runner's default
 * (bash on Linux/macOS, pwsh on Windows); those are checked as bash, so a
 * Windows step that needs pwsh has to say so.
 *
 *   node frontend/scripts/check-workflow-shell.mjs               # all workflows
 *   node frontend/scripts/check-workflow-shell.mjs broken.yml    # just one
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowsDir = join(root, '.github', 'workflows');

const files =
  process.argv.length > 2
    ? process.argv.slice(2)
    : readdirSync(workflowsDir)
        .filter((f) => /\.ya?ml$/.test(f))
        .sort()
        .map((f) => join(workflowsDir, f));

const show = (file) => relative(root, file).split(sep).join('/');
const clean = (value) => String(value).trim().replace(/^['"]|['"]$/g, '');

/** Strip the indentation YAML's block scalar removes: the least-indented line wins. */
function dedent(body) {
  const indents = body.filter((l) => l.trim() !== '').map((l) => l.match(/^\s*/)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return body.map((l) => (l.trim() === '' ? '' : l.slice(min))).join('\n');
}

/** The job id, step name and explicit shell that own the line at `at`. */
function context(lines, at) {
  let shell = null;
  let name = null;
  let job = null;
  for (let k = at - 1; k >= 0; k--) {
    const line = lines[k];
    if (/^\s*- /.test(line)) {
      const named = /^\s*- name:[ \t]*(.*)$/.exec(line);
      if (named) name = clean(named[1]);
      break;
    }
    if (shell === null) {
      const declared = /^\s*shell:[ \t]*(.+)$/.exec(line);
      if (declared) shell = clean(declared[1]);
    }
    if (name === null) {
      const named = /^\s*name:[ \t]*(.+)$/.exec(line);
      if (named) name = clean(named[1]);
    }
  }
  for (let k = at; k >= 0; k--) {
    // A job id is a two-space key under `jobs:`; jobs, needs, steps, … are deeper.
    const match = /^ {2}([A-Za-z0-9_-]+):[ \t]*$/.exec(lines[k]);
    if (match) {
      job = match[1];
      break;
    }
  }
  return { job, name, shell };
}

/** Every `run:` scalar in one workflow, with the job/step it belongs to. */
function blocks(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /^(\s*)(?:- )?run:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    // Where `run:` starts, so the block's body is everything deeper than it.
    const keyIndent = match[1].length + (line[match[1].length] === '-' ? 2 : 0);
    const value = match[2].trim();
    const at = i;
    let script = value;
    if (/^[|>][-+]?\d*$/.test(value) || value === '') {
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const text = lines[j];
        if (text.trim() === '') {
          body.push('');
          continue;
        }
        if (text.match(/^\s*/)[0].length <= keyIndent) break;
        body.push(text);
      }
      i = j - 1;
      script = dedent(body);
    }
    found.push({ ...context(lines, at), script, line: at + 1 });
  }
  return found;
}

const tmp = mkdtempSync(join(tmpdir(), 'workflow-shell-'));
const failures = [];
const skipped = [];
let checked = 0;

for (const file of files) {
  for (const block of blocks(file)) {
    // A declared non-bash shell is a different language; bash cannot judge it.
    if (block.shell && !/^(bash|sh)\b/i.test(block.shell)) {
      skipped.push(`${show(file)}:${block.line} (shell: ${block.shell})`);
      continue;
    }
    checked += 1;
    const scriptPath = join(tmp, `${checked}.sh`);
    writeFileSync(scriptPath, block.script + '\n');
    const run = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
    if (run.error) {
      console.error(`could not run bash: ${run.error.message}`);
      rmSync(tmp, { recursive: true, force: true });
      process.exit(2);
    }
    if (run.status !== 0) {
      failures.push({
        where: `${show(file)}:${block.line}`,
        job: block.job,
        step: block.name,
        // Point at the workflow line, not the scratch copy bash parsed.
        message: (run.stderr || '').trim().replaceAll(scriptPath, `${show(file)}:${block.line}`),
      });
    }
  }
}

rmSync(tmp, { recursive: true, force: true });

for (const failure of failures) {
  console.error(`\n${failure.where}  job "${failure.job ?? '?'}", step "${failure.step ?? '(unnamed)'}"`);
  console.error(failure.message.replace(/^/gm, '  '));
}
if (skipped.length) {
  console.log(`Skipped ${skipped.length} run block(s) written for another shell:`);
  for (const entry of skipped) console.log(`  ${entry}`);
}

if (failures.length) {
  console.error(`\n${failures.length} of ${checked} run block(s) do not parse as bash.`);
  process.exit(1);
}
console.log(`${checked} run block(s) in ${files.length} workflow(s) parse as bash.`);
