#!/usr/bin/env python3
"""Unit tests for lineup-nightly.sh — fake box, fake sweep, no browser.

The weekly lineup sweep is a DIFF like parity-nightly: a first snapshot is a
baseline (nothing is a regression yet), a station that was playing and stops is
a new failure (exit 1), a recovered station is named, and a runner removed from
the lineup is named without failing. A subset run is measured but never
recorded, and a box that is down or a sweep that wrote no report exits 2 without
writing history. The trend file explains long outages, never-on-air stations and
flapping ones.

Run: python3 scripts/test_lineup_nightly.py
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest


HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "lineup-nightly.sh")
BASH = shutil.which("bash")
PYTHON3 = shutil.which("python3")
SH = shutil.which("sh")


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    os.chmod(path, mode)


class LineupNightlyTests(unittest.TestCase):
    def setUp(self):
        if not BASH or not PYTHON3 or not SH:
            self.skipTest("bash, python3 and sh are needed to run the shell script")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        os.makedirs(os.path.join(self.root, "scripts"))
        os.makedirs(os.path.join(self.root, "frontend"))
        shutil.copy2(SCRIPT, os.path.join(self.root, "scripts", "lineup-nightly.sh"))
        self.bin = os.path.join(self.root, "bin")
        self.state = os.path.join(self.root, "state")
        os.makedirs(self.bin)
        os.makedirs(self.state)

        # A deterministic second-resolution clock: each call advances one
        # second, so consecutive runs get unique history stamps without sleeps.
        write(
            os.path.join(self.bin, "date"),
            "#!/bin/sh\n"
            f"f=\"{self.state}/date.count\"\n"
            "n=0\n"
            "if [ -f \"$f\" ]; then n=$(cat \"$f\"); fi\n"
            "n=$((n + 1))\n"
            "echo \"$n\" > \"$f\"\n"
            "printf '20261201T0000%02dZ\\n' \"$n\"\n",
            0o755,
        )
        write(
            os.path.join(self.bin, "curl"),
            "#!/bin/sh\n"
            f"rc=$(cat \"{self.state}/curl.rc\" 2>/dev/null || echo 0)\n"
            "exit \"$rc\"\n",
            0o755,
        )
        write(
            os.path.join(self.bin, "npx"),
            "#!/bin/sh\n"
            f"[ -f \"{self.state}/report.json\" ] || exit 7\n"
            "mkdir -p test-results/lineup-playback\n"
            f"cp \"{self.state}/report.json\" test-results/lineup-playback/report.json\n"
            "exit \"${LINEUP_TEST_NPX_RC:-0}\"\n",
            0o755,
        )
        self.out = os.path.join(self.root, "lineup-out")

    def set_report(self, rows, wrapper=False):
        data = {"stations": rows} if wrapper else rows
        write(os.path.join(self.state, "report.json"), json.dumps(data))

    def run_nightly(self, **extra):
        env = dict(os.environ)
        env.pop("LINEUP_OUT", None)
        env.pop("LINEUP_PLAY_ONLY", None)
        env.pop("LINEUP_PLAY_LIMIT", None)
        env["PATH"] = self.bin + os.pathsep + env.get("PATH", "")
        env["LINEUP_TEST_STATE"] = self.state
        env.update(extra)
        return subprocess.run(
            [BASH, os.path.join(self.root, "scripts", "lineup-nightly.sh")],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
        )

    def regressions(self):
        with open(os.path.join(self.out, "regressions.md"), encoding="utf-8") as handle:
            return handle.read()

    def trends(self):
        with open(os.path.join(self.out, "trends.md"), encoding="utf-8") as handle:
            return handle.read()

    def latest(self):
        with open(os.path.join(self.out, "latest.json"), encoding="utf-8") as handle:
            return json.load(handle)

    def snapshots(self):
        history = os.path.join(self.out, "history")
        return sorted(os.listdir(history)) if os.path.isdir(history) else []

    def test_baseline_new_failure_recovery_and_gone(self):
        self.set_report(
            [
                {"name": "A", "index": 1, "verdict": "ok"},
                {"name": "B", "index": 2, "verdict": "ok"},
                {"name": "C", "index": 3, "verdict": "dead"},
            ],
            wrapper=True,
        )
        first = self.run_nightly()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn("20261201T000001Z sweep against", first.stdout)
        text = self.regressions()
        self.assertIn("First snapshot: it is the baseline", text)
        self.assertIn("## dead from the start", text)
        self.assertIn("- C #3 (dead)", text)
        self.assertIn("## trend (1 sweep(s) on record)", self.trends())
        self.assertEqual(
            self.latest(),
            {"A #1": "ok", "B #2": "ok", "C #3": "dead"},
        )
        self.assertEqual(len(self.snapshots()), 1)

        # A was playing and dies; C was dead and comes back. Only A is new.
        self.set_report(
            [
                {"name": "A", "index": 1, "verdict": "dead"},
                {"name": "B", "index": 2, "verdict": "ok"},
                {"name": "C", "index": 3, "verdict": "ok"},
            ],
            wrapper=True,
        )
        second = self.run_nightly()
        self.assertEqual(second.returncode, 1, second.stderr)
        self.assertIn("a station that played last time no longer does", second.stdout)
        text = self.regressions()
        self.assertIn("## NEW failure(s)", text)
        self.assertIn("- A #1 — dead (was ok)", text)
        self.assertIn("## back on air", text)
        self.assertIn("- C #3 (was dead)", text)
        self.assertNotIn("Nothing changed", text)
        self.assertEqual(len(self.snapshots()), 2)

        # A is still dead on the next sweep: no new failure, and the trend now
        # records that it has been down more than one sweep.
        self.set_report(
            [
                {"name": "A", "index": 1, "verdict": "dead"},
                {"name": "B", "index": 2, "verdict": "ok"},
                {"name": "C", "index": 3, "verdict": "ok"},
            ],
            wrapper=True,
        )
        third = self.run_nightly()
        self.assertEqual(third.returncode, 0, third.stderr)
        text = self.regressions()
        self.assertIn("Nothing changed since the previous snapshot.", text)
        self.assertNotIn("## NEW failure(s)", text)
        trend = self.trends()
        self.assertIn("### down more than one sweep", trend)
        self.assertIn("- A #1 — dead for 2 sweeps running (since 20261201T000002Z)", trend)

        # A comes back while C leaves the lineup.
        self.set_report(
            [
                {"name": "A", "index": 1, "verdict": "ok"},
                {"name": "B", "index": 2, "verdict": "ok"},
            ],
            wrapper=True,
        )
        fourth = self.run_nightly()
        self.assertEqual(fourth.returncode, 0, fourth.stderr)
        text = self.regressions()
        self.assertIn("## back on air", text)
        self.assertIn("- A #1 (was dead)", text)
        self.assertIn("## no longer in the lineup", text)
        self.assertIn("- C #3", text)
        self.assertEqual(set(self.latest()), {"A #1", "B #2"})
        self.assertEqual(len(self.snapshots()), 4)

    def test_never_on_air_and_flapping_trends(self):
        def report(x_verdict, z_verdict):
            return [
                {"name": "X", "index": 1, "verdict": x_verdict},
                {"name": "Z", "index": 2, "verdict": z_verdict},
            ]

        self.set_report(report("dead", "ok"))
        self.assertEqual(self.run_nightly().returncode, 0)

        self.set_report(report("dead", "dead"))
        second = self.run_nightly()
        self.assertEqual(second.returncode, 1, second.stderr)
        self.assertIn("- Z #2 — dead (was ok)", self.regressions())

        self.set_report(report("dead", "ok"))
        third = self.run_nightly()
        self.assertEqual(third.returncode, 0, third.stderr)
        trend = self.trends()
        self.assertIn("### never on air", trend)
        self.assertIn("- X #1 — never played in 3 sweeps (now dead)", trend)

        # Z's last four sweeps are ok, dead, ok, dead — it died and came back,
        # so it is a flapper as well as a new failure tonight.
        self.set_report(report("dead", "dead"))
        fourth = self.run_nightly()
        self.assertEqual(fourth.returncode, 1, fourth.stderr)
        trend = self.trends()
        self.assertIn("### flapping", trend)
        self.assertIn("- Z #2 — ok → dead → ok → dead", trend)
        self.assertIn("- X #1 — never played in 4 sweeps (now dead)", trend)

    def test_subset_is_measured_but_not_recorded(self):
        # A plain list report, and both subset knobs set.
        self.set_report([{"name": "A", "index": 1, "verdict": "OK"}])
        subset = self.run_nightly(LINEUP_PLAY_ONLY="A #1", LINEUP_PLAY_LIMIT="1")
        self.assertEqual(subset.returncode, 0, subset.stderr)
        self.assertIn("subset run (LINEUP_PLAY_ONLY=A #1 LINEUP_PLAY_LIMIT=1)", subset.stdout)
        self.assertIn("measured, NOT recorded", subset.stdout)
        self.assertIn("A #1", subset.stdout)
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(os.path.exists(os.path.join(self.out, "latest.json")))
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))

        # The sweep's own failure code is passed through for a subset run.
        failed = self.run_nightly(LINEUP_PLAY_ONLY="A #1", LINEUP_TEST_NPX_RC="4")
        self.assertEqual(failed.returncode, 4, failed.stderr)
        self.assertEqual(self.snapshots(), [])

        # LIMIT=0 is not a subset: it records the full snapshot.
        full = self.run_nightly(LINEUP_PLAY_LIMIT="0")
        self.assertEqual(full.returncode, 0, full.stderr)
        self.assertIn("First snapshot: it is the baseline", self.regressions())
        self.assertEqual(self.latest(), {"A #1": "ok"})
        self.assertEqual(len(self.snapshots()), 1)

    def test_box_down_exits_2_and_records_nothing(self):
        self.set_report([{"name": "A", "index": 1, "verdict": "ok"}])
        write(os.path.join(self.state, "curl.rc"), "22\n")
        result = self.run_nightly()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("is not answering — nothing measured, nothing recorded", result.stdout)
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(os.path.exists(os.path.join(self.out, "latest.json")))
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))

    def test_sweep_without_report_exits_2_and_records_nothing(self):
        # No report.json in the state dir: the npx stub exits 7 and writes
        # nothing, which is what a crashed Playwright run looks like.
        result = self.run_nightly()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("the sweep wrote no report (exit 7)", result.stdout)
        self.assertEqual(self.snapshots(), [])
        logs = sorted(name for name in os.listdir(self.out) if name.endswith(".log"))
        self.assertEqual(len(logs), 1, logs)
        self.assertFalse(os.path.exists(os.path.join(self.out, "latest.json")))
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))


if __name__ == "__main__":
    unittest.main()
