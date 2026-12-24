#!/usr/bin/env python3
"""Unit tests for full-live-nightly.sh — fake box, fake suite, no browser.

The weekly full live run must drive one Playwright invocation with the lineup
project enabled, list every skipped test with its reason, show newly skipped
tests against the previous run, and fail only when a test failed (never on a
skip). A dead box or a missing report exits 2 without writing a snapshot.

Run: python3 scripts/test_full_live_nightly.py
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest


HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "full-live-nightly.sh")
BASH = shutil.which("bash")
PYTHON3 = shutil.which("python3")
SH = shutil.which("sh")


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    os.chmod(path, mode)


def report(passed=2, failed=0, skipped=1):
    suites = [
        {
            "title": "",
            "file": "e2e/app/a.spec.ts",
            "specs": [],
            "suites": [
                {
                    "title": "A",
                    "file": "e2e/app/a.spec.ts",
                    "specs": [
                        {
                            "title": "passes",
                            "file": "e2e/app/a.spec.ts",
                            "tests": [
                                {
                                    "status": "expected",
                                    "expectedStatus": "passed",
                                    "annotations": [],
                                    "results": [{"status": "passed"}],
                                }
                            ],
                        },
                        {
                            "title": "skips with a reason",
                            "file": "e2e/app/a.spec.ts",
                            "tests": [
                                {
                                    "status": "skipped",
                                    "expectedStatus": "skipped",
                                    "annotations": [{"type": "skip", "description": "no host data"}],
                                    "results": [{"status": "skipped"}],
                                }
                            ],
                        },
                    ],
                }
            ],
        }
    ]
    return {
        "suites": suites,
        "stats": {
            "expected": passed,
            "unexpected": failed,
            "skipped": skipped,
            "flaky": 0,
        },
    }


class FullLiveNightlyTests(unittest.TestCase):
    def setUp(self):
        if not BASH or not PYTHON3 or not SH:
            self.skipTest("bash, python3 and sh are needed to run the shell script")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        os.makedirs(os.path.join(self.root, "scripts"))
        os.makedirs(os.path.join(self.root, "frontend", "scripts"))
        shutil.copy2(SCRIPT, os.path.join(self.root, "scripts", "full-live-nightly.sh"))
        write(os.path.join(self.root, "frontend", "scripts", "browser-frame-check.mjs"), "process.exit(0);\n")
        self.bin = os.path.join(self.root, "bin")
        self.state = os.path.join(self.root, "state")
        os.makedirs(self.bin)
        os.makedirs(self.state)
        self.out = os.path.join(self.root, "live-full-out")

        write(
            os.path.join(self.bin, "curl"),
            "#!/bin/sh\n"
            f"rc=$(cat \"{self.state}/curl.rc\" 2>/dev/null || echo 0)\n"
            "exit \"$rc\"\n",
            0o755,
        )
        write(
            os.path.join(self.bin, "date"),
            "#!/bin/sh\nprintf '20261224T050000Z\\n'\n",
            0o755,
        )
        # Record the environment and arguments, then write the JSON report the
        # script asked for (and optionally fail like a failed suite).
        write(
            os.path.join(self.bin, "npx"),
            "#!/bin/sh\n"
            f"echo \"$@\" > \"{self.state}/args.txt\"\n"
            f"env > \"{self.state}/env.txt\"\n"
            f"[ -f \"{self.state}/report.json\" ] && cp \"{self.state}/report.json\" \"$THEDOREY_JSON_REPORT\"\n"
            f"exit \"$(cat \"{self.state}/npx.rc\" 2>/dev/null || echo 0)\"\n",
            0o755,
        )

    def run_nightly(self, report_obj, npx_rc=0, curl_rc=0):
        write(os.path.join(self.state, "report.json"), json.dumps(report_obj))
        write(os.path.join(self.state, "npx.rc"), str(npx_rc))
        write(os.path.join(self.state, "curl.rc"), str(curl_rc))
        env = dict(os.environ)
        env["PATH"] = self.bin + os.pathsep + env.get("PATH", "")
        env.pop("THEDOREY_APP_URL", None)
        env.pop("FULL_LIVE_OUT", None)
        return subprocess.run(
            [BASH, os.path.join(self.root, "scripts", "full-live-nightly.sh")],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
        )

    def test_runs_both_projects_and_lists_skips_with_reasons(self):
        result = self.run_nightly(report())
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        args = open(os.path.join(self.state, "args.txt"), encoding="utf-8").read()
        self.assertIn("--project=chromium", args)
        self.assertIn("--project=lineup", args)
        env = open(os.path.join(self.state, "env.txt"), encoding="utf-8").read()
        self.assertIn("THEDOREY_REMOTE_LINEUP=1", env)
        self.assertIn("THEDOREY_PURSUIT_BENCH=1", env)
        self.assertIn("THEDOREY_APP_URL=http://127.0.0.1:8780", env)
        self.assertIn("PW_WORKERS=1", env)
        skipped = open(os.path.join(self.out, "skipped.md"), encoding="utf-8").read()
        self.assertIn("skips with a reason", skipped)
        self.assertIn("no host data", skipped)
        self.assertIn("1 passed, 0 failed, 1 skipped", skipped)
        self.assertIn("newly skipped since the previous run", skipped)

    def test_failed_test_exits_one_and_a_dead_box_exits_two(self):
        failed = report(passed=1, failed=1)
        failed["suites"][0]["suites"][0]["specs"][0]["tests"][0] = {
            "status": "unexpected",
            "expectedStatus": "passed",
            "annotations": [],
            "results": [{"status": "failed"}],
        }
        result = self.run_nightly(failed, npx_rc=1)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("a test FAILED", result.stdout)

        skipped_md = os.path.join(self.out, "skipped.md")
        if os.path.exists(skipped_md):
            os.remove(skipped_md)
        down = self.run_nightly(report(), curl_rc=7)
        self.assertEqual(down.returncode, 2)
        self.assertIn("is not answering", down.stdout)
        self.assertFalse(os.path.exists(skipped_md))

    def test_a_second_run_does_not_call_old_skips_new(self):
        first = self.run_nightly(report())
        self.assertEqual(first.returncode, 0, first.stderr)
        # Different stamp on the next run so both snapshots exist.
        write(
            os.path.join(self.bin, "date"),
            "#!/bin/sh\nprintf '20261225T050000Z\\n'\n",
            0o755,
        )
        second = self.run_nightly(report())
        self.assertEqual(second.returncode, 0, second.stderr)
        skipped = open(os.path.join(self.out, "skipped.md"), encoding="utf-8").read()
        self.assertNotIn("newly skipped since the previous run", skipped)


if __name__ == "__main__":
    unittest.main()
