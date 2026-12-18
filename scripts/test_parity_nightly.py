#!/usr/bin/env python3
"""Unit tests for parity-nightly.sh — fake box, fake suite, no browser.

The script's whole job is a DIFF: the first snapshot is a baseline (never filed
as a regression), the next run names only what newly failed, a repeat stays
quiet, and a gate that could not run records nothing. Each fixture runs the real
script in a temporary repo root with a stub deploy script, so the shell and its
embedded Python are both exercised.

Run: python3 scripts/test_parity_nightly.py
"""

import os
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "parity-nightly.sh")
BASH = shutil.which("bash")
PYTHON3 = shutil.which("python3")
NODE = shutil.which("node")


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    os.chmod(path, mode)


class ParityNightlyTests(unittest.TestCase):
    def setUp(self):
        if not BASH or not PYTHON3:
            self.skipTest("bash and python3 are needed to run the shell script")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        os.makedirs(os.path.join(self.root, "scripts"))
        shutil.copy2(SCRIPT, os.path.join(self.root, "scripts", "parity-nightly.sh"))
        # The issue bot is a separate test; keep this one to the diff logic.
        write(
            os.path.join(self.root, "scripts", "regression-issues.mjs"),
            "process.exit(0);\n",
        )
        self.out = os.path.join(self.root, "parity-out")

    def stub_deploy(self, lines, rc=0):
        body = (
            "#!/usr/bin/env bash\n"
            "cat <<'PARITY_OUTPUT'\n" + "\n".join(lines) + "\nPARITY_OUTPUT\n"
            f"exit {rc}\n"
        )
        # 0644 on purpose: the repo's own deploy script is not executable on
        # every checkout, so the nightly must invoke it through bash.
        write(
            os.path.join(self.root, "scripts", "deploy-headless.sh"),
            body,
            0o644,
        )

    def run_nightly(self):
        env = dict(os.environ)
        env.pop("PARITY_OUT", None)
        env.pop("THEDOREY_DEPLOY_HOST", None)
        env.pop("THEDOREY_DEPLOY_PACKAGE", None)
        return subprocess.run(
            [BASH, os.path.join(self.root, "scripts", "parity-nightly.sh")],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
        )

    def regressions(self):
        with open(os.path.join(self.out, "regressions.md"), encoding="utf-8") as handle:
            return handle.read()

    def snapshots(self):
        history = os.path.join(self.out, "history")
        return sorted(os.listdir(history)) if os.path.isdir(history) else []

    def test_first_run_is_a_baseline_and_new_failures_are_diffed(self):
        old = "  1) [chromium] › e2e/app/a.spec.ts:10:5 › old thing fails"
        new = "  2) [chromium] › e2e/app/b.spec.ts:4:1 › new thing fails"
        gate = "[parity] FAILED — the build has a regression"

        self.stub_deploy([old, gate], rc=1)
        first = self.run_nightly()
        self.assertEqual(first.returncode, 0, first.stderr)
        text = self.regressions()
        self.assertIn("First snapshot", text)
        self.assertIn("## carried parity failure (2)", text)
        self.assertIn("old thing fails", text)
        self.assertNotIn("## parity failure (", text)
        self.assertEqual(len(self.snapshots()), 1)

        time.sleep(1.1)
        self.stub_deploy([old, new, gate], rc=1)
        second = self.run_nightly()
        self.assertEqual(second.returncode, 1, second.stderr)
        self.assertIn("NEW failure(s)", second.stdout)
        text = self.regressions()
        self.assertIn("## parity failure (1)", text)
        self.assertIn("new thing fails", text)
        self.assertNotIn("old thing fails — failed now", text)
        self.assertNotIn("## back to passing", text)
        self.assertEqual(len(self.snapshots()), 2)

        # The very next run sees the same failure: nothing is new again.
        time.sleep(1.1)
        third = self.run_nightly()
        self.assertEqual(third.returncode, 0, third.stderr)
        text = self.regressions()
        self.assertNotIn("## parity failure (", text)
        self.assertIn("Nothing new failed", text)

    def test_a_fixed_failure_is_named_and_a_clean_run_exits_zero(self):
        old = "  1) [chromium] › e2e/app/a.spec.ts:10:5 › old thing fails"
        self.stub_deploy([old], rc=1)
        self.assertEqual(self.run_nightly().returncode, 0)

        time.sleep(1.1)
        self.stub_deploy([], rc=0)
        second = self.run_nightly()
        self.assertEqual(second.returncode, 0, second.stderr)
        text = self.regressions()
        self.assertIn("## back to passing (1)", text)
        self.assertIn("old thing fails", text)
        self.assertNotIn("## parity failure (", text)
        self.assertIn("0 failure(s) in this run", text)

    def test_a_gate_that_could_not_run_records_nothing(self):
        self.stub_deploy(["box is unreachable"], rc=3)
        result = self.run_nightly()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("the gate could not run", result.stdout)
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))
        self.assertEqual(self.snapshots(), [])

    def test_a_failure_with_no_playwright_line_is_still_recorded(self):
        self.stub_deploy(["something odd happened"], rc=1)
        first = self.run_nightly()
        self.assertEqual(first.returncode, 0, first.stderr)
        text = self.regressions()
        self.assertIn("gate exited 1", text)
        self.assertIn("## carried parity failure (1)", text)

    def test_the_issue_bot_is_called_even_when_nothing_changed(self):
        marker = os.path.join(self.root, "bot-ran")
        write(
            os.path.join(self.root, "scripts", "regression-issues.mjs"),
            "import { writeFileSync } from 'node:fs';\n"
            f"writeFileSync({marker!r}, 'yes');\n",
        )
        if not NODE:
            self.skipTest("node is needed to prove the issue bot runs")
        self.stub_deploy([], rc=0)
        result = self.run_nightly()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(os.path.exists(marker))


if __name__ == "__main__":
    unittest.main()
