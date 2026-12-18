#!/usr/bin/env python3
"""Tests for the Node guard scripts run without npm dependencies.

`check-parity-counts.mjs` keeps the baseline in step with the spec tree, and
`check-workflow-shell.mjs` parses every workflow `run:` block with `bash -n`.
Both encode CI failure modes that only show up when a file is added, renamed or
edited wrongly, so each test feeds them a temporary fixture and checks the exit
code and the named problem.

Run: python3 scripts/test_guard_scripts.py
"""

import os
import shutil
import subprocess
import tempfile
import unittest


HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PARITY = os.path.join(ROOT, "frontend", "scripts", "check-parity-counts.mjs")
WORKFLOW = os.path.join(ROOT, "frontend", "scripts", "check-workflow-shell.mjs")
NODE = shutil.which("node")


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


class GuardScriptTests(unittest.TestCase):
    def setUp(self):
        if not NODE:
            self.skipTest("node is needed to run the guard scripts")

    def run_parity(self, files, counts=None, config="export default [];", config_exists=True):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = os.path.join(tmp, "app")
            for rel in files:
                write(os.path.join(app_dir, rel), "// spec\n")
            counts_path = os.path.join(tmp, "parity-counts.txt")
            if counts is not None:
                write(counts_path, counts)
            config_path = os.path.join(tmp, "playwright.remote.config.ts")
            if config_exists:
                write(config_path, config)
            return subprocess.run(
                [
                    NODE,
                    PARITY,
                    "--app-dir",
                    app_dir,
                    "--counts",
                    counts_path,
                    "--config",
                    config_path,
                ],
                cwd=ROOT,
                text=True,
                capture_output=True,
                timeout=30,
            )

    def test_parity_counts_valid_tree_and_config_exemption(self):
        result = self.run_parity(
            ["a.spec.ts", "nested/b.spec.ts", "exempt.spec.ts"],
            counts="# baseline\n2 a.spec.ts\n\n3 b.spec.ts\n",
            config="export default [{ testIgnore: ['**/exempt.spec.ts'] }];\n",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("2 spec file(s) run here and every one is priced", result.stdout)
        self.assertIn("(1 exempt by the config, 2 entries", result.stdout)

    def test_parity_counts_reports_unpriced_spec(self):
        result = self.run_parity(
            ["a.spec.ts", "nested/b.spec.ts", "exempt.spec.ts", "c.spec.ts"],
            counts="2 a.spec.ts\n3 b.spec.ts\n",
            config="export default [{ testIgnore: ['**/exempt.spec.ts'] }];\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("! not priced:", result.stderr)
        self.assertIn("c.spec.ts — the gate cannot notice it losing tests", result.stderr)
        self.assertIn(
            "1 problem(s): 3 spec file(s) run here, 2 priced, 1 exemption(s)",
            result.stderr,
        )

    def test_parity_counts_missing_counts_and_config(self):
        result = self.run_parity(["a.spec.ts"], counts=None, config_exists=False)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("the exemption list could not be read", result.stderr)
        self.assertIn("the deploy gate would price nothing", result.stderr)

    def test_parity_counts_stale_entry(self):
        result = self.run_parity(
            ["a.spec.ts"],
            counts="1 a.spec.ts\n2 gone.spec.ts\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("! stale entry: gone.spec.ts — that spec is not in the tree any more", result.stderr)

    def test_parity_counts_duplicate_basename(self):
        result = self.run_parity(
            ["one/dup.spec.ts", "two/dup.spec.ts"],
            counts="1 dup.spec.ts\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("dup.spec.ts names two specs", result.stderr)
        self.assertIn("the baseline cannot tell them apart", result.stderr)

    def test_parity_counts_bad_baseline_lines(self):
        result = self.run_parity(
            ["a.spec.ts"],
            counts="# comment\n\nnot a count\n0 a.spec.ts\n1 a.spec.ts\n1 a.spec.ts\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("! unreadable baseline line: not a count", result.stderr)
        self.assertIn("a.spec.ts: a count of 0 prices nothing", result.stderr)
        self.assertIn("a.spec.ts: listed twice", result.stderr)

    def test_parity_counts_priced_but_exempt(self):
        result = self.run_parity(
            ["a.spec.ts", "exempt.spec.ts"],
            counts="1 a.spec.ts\n1 exempt.spec.ts\n",
            config="export default [{ testIgnore: ['**/exempt.spec.ts'] }];\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            "exempt.spec.ts — the config does not run it here",
            result.stderr,
        )
        self.assertIn("priced but exempt", result.stderr)

    def test_parity_counts_unparseable_test_ignore(self):
        result = self.run_parity(
            ["a.spec.ts"],
            counts="1 a.spec.ts\n",
            config="export default [{ testIgnore: dynamicList }];\n",
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            "testIgnore is set but no globs were parsed — update this check",
            result.stderr,
        )

    def run_workflow(self, yaml_text):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "workflow.yml")
            write(path, yaml_text)
            return subprocess.run(
                [NODE, WORKFLOW, path],
                cwd=ROOT,
                text=True,
                capture_output=True,
                timeout=30,
            )

    def test_workflow_shell_checks_bash_and_sh_but_skips_other_shells(self):
        result = self.run_workflow(
            "name: test\n"
            "on: push\n"
            "jobs:\n"
            "  build:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: bash block\n"
            "        shell: bash\n"
            "        run: |\n"
            "          set -euo pipefail\n"
            "          if [ -f a ]; then\n"
            "            echo ok\n"
            "          fi\n"
            "      - name: sh block\n"
            "        shell: sh\n"
            "        run: |\n"
            "          echo hi\n"
            "  windows:\n"
            "    runs-on: windows-latest\n"
            "    steps:\n"
            "      - name: skip powershell\n"
            "        shell: pwsh\n"
            "        run: |\n"
            "          if ($true) { Write-Host ok }\n"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("2 run block(s) in 1 workflow(s) parse as bash.", result.stdout)
        self.assertIn("Skipped 1 run block(s) written for another shell:", result.stdout)
        self.assertIn("shell: pwsh", result.stdout)

    def test_workflow_shell_reports_invalid_block_with_job_and_step(self):
        result = self.run_workflow(
            "name: broken\n"
            "on: push\n"
            "jobs:\n"
            "  deploy:\n"
            "    runs-on: ubuntu-latest\n"
            "    steps:\n"
            "      - name: broken step\n"
            "        run: |\n"
            "          if true; then\n"
            "            echo hi\n"
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('job "deploy", step "broken step"', result.stderr)
        self.assertIn("1 of 1 run block(s) do not parse as bash.", result.stderr)


if __name__ == "__main__":
    unittest.main()
