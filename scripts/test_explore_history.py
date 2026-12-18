#!/usr/bin/env python3
"""Unit tests for frontend/e2e/explore/history.mjs — crawl diff, no browser.

The history script turns a single crawl into a series: a whole first crawl is a
baseline (carrying its pre-existing bad rows without failing), a later crawl
names only what is NEW, and a subset or partial/error crawl is diffed but never
recorded as the next baseline. The fixtures run the real script from a temporary
working directory with index/route JSON files under explore-out/<host>/.

Run: python3 scripts/test_explore_history.py
"""

import csv
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest


HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(ROOT, "frontend", "e2e", "explore", "history.mjs")
NODE = shutil.which("node")
STAMP_1 = "2026-12-01T00-00-00"


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(value, handle)


class ExploreHistoryTests(unittest.TestCase):
    def setUp(self):
        if not NODE:
            self.skipTest("node is needed to run history.mjs")
        self.tmp = tempfile.TemporaryDirectory()
        self.cwd = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        self.out = os.path.join(self.cwd, "explore-out", "box")
        self.history = os.path.join(self.out, "history")

    def run_history(self, **env_extra):
        env = dict(os.environ)
        for key in ("EXPLORE_HISTORY_KEEP", "EXPLORE_SLOW_RESOURCE_MS", "EXPLORE_ROUTES"):
            env.pop(key, None)
        env["THEDOREY_APP_URL"] = "http://box:8780"
        env.update(env_extra)
        return subprocess.run(
            [NODE, SCRIPT],
            cwd=self.cwd,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
        )

    def write_index(self, stamp, routes, declared_routes=None, declared=None, **extra):
        entries = []
        for route in routes:
            entries.append({"route": route} if isinstance(route, str) else route)
        index = {"host": "box", "atMs": stamp, "routes": entries}
        if declared_routes is not None:
            index["declaredRoutes"] = declared_routes
        if declared is not None:
            index["declared"] = declared
        index.update(extra)
        write_json(os.path.join(self.out, "index.json"), index)

    def perf(self, load=100, lcp=90, longest=50, dom=120, slow=None):
        data = {"loadMs": load, "lcpMs": lcp, "longestTaskMs": longest, "domNodes": dom}
        if slow is not None:
            data["slowResources"] = slow
        return data

    def record(
        self,
        axe=None,
        console=None,
        bad=None,
        failed=None,
        refs=None,
        perf=None,
    ):
        return {
            "axe": {"violations": axe or []},
            "console": console or [],
            "badStatus": bad or [],
            "failedRequests": failed or [],
            "badStatusRefs": refs or {},
            "perf": perf or self.perf(),
        }

    def write_route(self, route, record, base=None):
        slug = "root" if route == "/" else route.lstrip("/").replace("/", "-").replace(".", "-")
        write_json(os.path.join(base or self.out, name := f"{slug}.json"), record)

    def regressions(self):
        with open(os.path.join(self.out, "regressions.md"), encoding="utf-8") as handle:
            return handle.read()

    def trend_rows(self):
        path = os.path.join(self.out, "trend.csv")
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8", newline="") as handle:
            return list(csv.DictReader(handle))

    def snapshots(self):
        if not os.path.isdir(self.history):
            return []
        return sorted(
            name
            for name in os.listdir(self.history)
            if os.path.isdir(os.path.join(self.history, name))
        )

    def test_first_crawl_is_the_baseline_with_carried_rows_and_trend(self):
        self.write_index(
            "2026-12-01T00:00:00Z", ["/", "/about"], declared_routes=["/", "/about"], declared=2
        )
        self.write_route(
            "/",
            self.record(
                axe=[{"id": "color-contrast", "impact": "serious"}],
                bad=["404 /api/missing"],
                failed=["GET /api/gone :: net::ERR_FAILED"],
                refs={"/api/missing": ["main-abc.js"]},
            ),
        )
        self.write_route("/about", self.record())

        result = self.run_history()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"baseline recorded at {STAMP_1}", result.stdout)
        snap = os.path.join(self.history, STAMP_1)
        self.assertTrue(os.path.isfile(os.path.join(snap, "index.json")))
        self.assertTrue(os.path.isfile(os.path.join(snap, "root.json")))
        self.assertTrue(os.path.isfile(os.path.join(snap, "about.json")))

        text = self.regressions()
        self.assertIn("First crawl recorded as the baseline", text)
        self.assertIn("## carried bad response(s) (1)", text)
        self.assertIn("- `/` — 404 /api/missing (asked for by main-abc.js)", text)
        self.assertIn("## carried failed request(s) (1)", text)
        self.assertIn("- `/` — GET /api/gone :: net::ERR_FAILED", text)
        self.assertIn("Pre-existing", text)
        self.assertNotIn("**0 regression(s).**", text)
        self.assertNotIn("new axe", text)

        rows = self.trend_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            rows[0],
            {
                "stamp": STAMP_1,
                "route": "/",
                "seriousAxe": "1",
                "axeTotal": "1",
                "consoleErrors": "0",
                "badResponses": "1",
                "loadMs": "100",
                "lcpMs": "90",
                "longestTaskMs": "50",
                "domNodes": "120",
            },
        )
        self.assertEqual(rows[1]["route"], "/about")
        self.assertEqual(rows[1]["seriousAxe"], "0")

    def test_diff_names_only_new_regressions_and_appends_trend(self):
        self.write_index("2026-12-01T00:00:00Z", ["/", "/about"], declared_routes=["/", "/about"])
        self.write_route(
            "/",
            self.record(
                axe=[{"id": "old-minor", "impact": "moderate"}],
                bad=["404 /api/old"],
                perf=self.perf(load=100, longest=100),
            ),
        )
        self.write_route(
            "/about",
            self.record(
                axe=[{"id": "old-axe", "impact": "critical"}],
                console=["old console"],
            ),
        )
        self.assertEqual(self.run_history().returncode, 0)

        self.write_index(
            "2026-12-02T00:00:00Z",
            ["/", "/about", "/new"],
            declared_routes=["/", "/about", "/new"],
            declared=3,
        )
        self.write_route(
            "/",
            self.record(
                axe=[
                    {"id": "old-minor", "impact": "moderate"},
                    {"id": "new-serious", "impact": "serious"},
                    {"id": "new-minor", "impact": "moderate"},
                ],
                console=["boom"],
                bad=["404 /api/old", "500 /api/new"],
                failed=["GET /api/fail :: net::ERR_FAILED"],
                refs={"/api/new": ["chunk-x.js", "main.js"]},
                perf=self.perf(
                    load=1000,
                    lcp=500,
                    longest=400,
                    dom=200,
                    slow=[
                        {"ms": 1200, "url": "/api/slow", "bytes": 2048},
                        {"ms": 500, "url": "/api/ok", "bytes": 10},
                    ],
                ),
            ),
        )
        self.write_route(
            "/about",
            self.record(
                axe=[],
                console=["old console"],
            ),
        )
        self.write_route("/new", self.record())

        result = self.run_history()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("10 change(s), 7 regression(s) since 2026-12-01T00-00-00", result.stdout)
        self.assertIn("! /: new axe — new-serious (serious)", result.stdout)

        text = self.regressions()
        self.assertIn(
            "Comparing 2026-12-02T00-00-00 against 2026-12-01T00-00-00.", text
        )
        self.assertIn("## new axe (2)", text)
        self.assertIn("- `/` — new-serious (serious)", text)
        self.assertIn("- `/` — new-minor (moderate)", text)
        self.assertIn("## new console error (1)", text)
        self.assertIn("- `/` — boom", text)
        self.assertIn("## new bad response (1)", text)
        self.assertIn(
            "- `/` — 1 -> 2: 500 /api/new (asked for by chunk-x.js, main.js)", text
        )
        self.assertIn("## new failed request (1)", text)
        self.assertIn("- `/` — 0 -> 1: GET /api/fail :: net::ERR_FAILED", text)
        self.assertIn("## slower load (1)", text)
        self.assertIn("- `/` — 100ms -> 1000ms", text)
        self.assertIn("## longer task (1)", text)
        self.assertIn("- `/` — 100ms -> 400ms", text)
        self.assertIn("## slow resource (1)", text)
        self.assertIn("- `/` — 1200ms /api/slow (2048 B)", text)
        self.assertNotIn("500ms /api/ok", text)
        self.assertIn("## new route (1)", text)
        self.assertIn("- `/new` — not in the previous crawl", text)
        self.assertIn("## axe fixed (1)", text)
        self.assertIn("- `/about` — old-axe", text)
        self.assertIn("**7 regression(s).**", text)

        rows = self.trend_rows()
        self.assertEqual(len(rows), 5)
        recent = {row["route"]: row for row in rows if row["stamp"] == "2026-12-02T00-00-00"}
        self.assertEqual(recent["/"]["seriousAxe"], "1")
        self.assertEqual(recent["/"]["axeTotal"], "3")
        self.assertEqual(recent["/"]["consoleErrors"], "1")
        self.assertEqual(recent["/"]["badResponses"], "2")
        self.assertEqual(recent["/"]["loadMs"], "1000")
        self.assertEqual(recent["/"]["longestTaskMs"], "400")
        self.assertEqual(recent["/"]["domNodes"], "200")
        self.assertEqual(recent["/about"]["consoleErrors"], "1")
        self.assertEqual(recent["/new"]["route"], "/new")

    def test_improvement_exits_zero_and_slow_resource_threshold_is_knobbed(self):
        self.write_index("2026-12-03T00:00:00Z", ["/"], declared_routes=["/"], declared=1)
        self.write_route(
            "/",
            self.record(
                axe=[{"id": "fixed", "impact": "serious"}],
                console=["old"],
                perf=self.perf(load=1000, longest=500),
            ),
        )
        self.assertEqual(self.run_history().returncode, 0)

        self.write_index("2026-12-04T00:00:00Z", ["/"], declared_routes=["/"], declared=1)
        self.write_route(
            "/",
            self.record(
                axe=[],
                console=[],
                perf=self.perf(
                    load=1300,
                    longest=650,
                    slow=[{"ms": 999, "url": "/api/x", "bytes": 1}],
                ),
            ),
        )
        improved = self.run_history()
        self.assertEqual(improved.returncode, 0, improved.stderr)
        self.assertIn("1 change(s), 0 regression(s)", improved.stdout)
        text = self.regressions()
        self.assertIn("## axe fixed (1)", text)
        self.assertIn("**No regressions.**", text)

        # The same 999 ms resource fails once the threshold is lowered below it.
        self.write_index("2026-12-05T00:00:00Z", ["/"], declared_routes=["/"], declared=1)
        slow = self.run_history(EXPLORE_SLOW_RESOURCE_MS="500")
        self.assertEqual(slow.returncode, 1, slow.stderr)
        text = self.regressions()
        self.assertIn("## slow resource (1)", text)
        self.assertIn("- `/` — 999ms /api/x (1 B)", text)
        self.assertIn("**1 regression(s).**", text)

    def test_subset_is_diffed_but_never_recorded(self):
        self.write_index("2026-12-06T00:00:00Z", ["/", "/about"], declared_routes=["/", "/about"])
        self.write_route("/", self.record())
        self.write_route("/about", self.record())
        self.assertEqual(self.run_history().returncode, 0)

        self.write_index(
            "2026-12-07T00:00:00Z",
            ["/"],
            declared_routes=["/", "/about"],
            requestedRoutes=["/"],
        )
        self.write_route("/", self.record(console=["subset boom"]))
        subset = self.run_history()
        self.assertEqual(subset.returncode, 1, subset.stderr)
        self.assertIn("subset crawl (1 route(s)) — diffed, not recorded as a baseline", subset.stdout)
        self.assertIn(
            "subset run: 1 change(s), 1 regression(s) against 2026-12-06T00-00-00 — not recorded as a baseline",
            subset.stdout,
        )
        self.assertEqual(self.snapshots(), ["2026-12-06T00-00-00"])
        text = self.regressions()
        self.assertIn(
            "SUBSET run (1 route(s)) against 2026-12-06T00-00-00 — diffed, not recorded as a baseline.",
            text,
        )
        self.assertIn("## new console error (1)", text)
        self.assertIn("- `/` — subset boom", text)
        rows = self.trend_rows()
        self.assertEqual(sum(1 for row in rows if row["stamp"] == "2026-12-07T00-00-00"), 1)

        # A subset with a failed route only warns; it is still diffed, not recorded.
        self.write_index(
            "2026-12-08T00:00:00Z",
            [{"route": "/", "error": "net::ERR_FAILED"}],
            declared_routes=["/", "/about"],
            requestedRoutes=["/"],
        )
        failed = self.run_history()
        self.assertIn("1 route(s) did not load — their rows are errors, not measurements", failed.stdout)
        self.assertIn("subset crawl (1 route(s))", failed.stdout)
        self.assertEqual(self.snapshots(), ["2026-12-06T00-00-00"])

    def test_partial_crawl_is_refused_without_recording(self):
        declared = ["/"] + [f"/r{i}" for i in range(1, 10)]
        self.write_index("2026-12-09T00:00:00Z", ["/"], declared_routes=declared, declared=10)
        result = self.run_history()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            "only 1 of the 10 declared route(s) were crawled — that is a partial run, not a baseline, so nothing was recorded.",
            result.stderr,
        )
        self.assertIn(
            "Missing: /r1, /r2, /r3, /r4, /r5, /r6, /r7, /r8 (+1 more).",
            result.stderr,
        )
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))
        self.assertFalse(os.path.exists(os.path.join(self.out, "trend.csv")))

    def test_legacy_partial_index_uses_declared_count(self):
        # No declaredRoutes list and no app.routes.ts in the working directory:
        # the index's own count is enough to refuse the baseline, with no names.
        self.write_index("2026-12-10T00:00:00Z", ["/"], declared=2)
        result = self.run_history()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("only 1 of the 2 declared route(s) were crawled", result.stderr)
        self.assertIn("nothing was recorded. Re-run `npm run explore:crawl` to completion.", result.stderr)
        self.assertEqual(self.snapshots(), [])

    def test_failed_route_refuses_baseline_without_recording(self):
        self.write_index(
            "2026-12-11T00:00:00Z",
            ["/", {"route": "/about", "error": "net::ERR_TIMED_OUT"}],
            declared_routes=["/", "/about"],
            declared=2,
        )
        self.write_route("/", self.record())
        self.write_route("/about", self.record())
        result = self.run_history()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            "1 route(s) did not load, so this crawl is not a baseline and nothing was recorded: /about (net::ERR_TIMED_OUT).",
            result.stderr,
        )
        self.assertIn("Re-run `npm run explore:crawl` once they load.", result.stderr)
        self.assertEqual(self.snapshots(), [])
        self.assertFalse(os.path.exists(os.path.join(self.out, "regressions.md")))

    def test_missing_crawl_and_history_pruning(self):
        missing = self.run_history()
        self.assertEqual(missing.returncode, 1, missing.stderr)
        self.assertIn("no crawl at", missing.stderr)
        self.assertIn("run `npm run explore:crawl` first", missing.stderr)

        old = [
            "2026-11-01T00-00-00",
            "2026-11-02T00-00-00",
            "2026-11-03T00-00-00",
            "2026-11-04T00-00-00",
        ]
        for stamp in old:
            snap = os.path.join(self.history, stamp)
            write_json(os.path.join(snap, "root.json"), self.record())
            write_json(os.path.join(snap, "index.json"), {"host": "box"})

        current = "2026-12-12T00-00-00"
        self.write_index("2026-12-12T00:00:00Z", ["/"], declared_routes=["/"], declared=1)
        self.write_route("/", self.record())
        # KEEP=1 is clamped to at least 2, so the previous baseline survives.
        result = self.run_history(EXPLORE_HISTORY_KEEP="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Nothing changed: no new axe rule, console error, bad response or timing.", self.regressions())
        self.assertEqual(
            self.snapshots(),
            ["2026-11-04T00-00-00", current],
        )


if __name__ == "__main__":
    unittest.main()
