#!/usr/bin/env python3
"""Unit tests for regression-issues.mjs — reports, dedup and the dashboard.

The bot is the one place a nightly failure becomes a GitHub issue, so the
things that must not break are: a baseline section is not filed, timing rows
keep one stable id when the numbers move, an existing issue with the same id is
not opened twice, and a dry run never calls GitHub.

Run: python3 scripts/test_regression_issues.py
"""

import http.server
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "regression-issues.mjs")
NODE = shutil.which("node")


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


class MockGitHub:
    """The two endpoints the bot uses: list labelled issues and open one."""

    def __init__(self):
        self.issues = []
        self.posts = []
        self.get_queries = []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                owner.get_queries.append(self.path)
                if not self.path.startswith("/repos/owner/repo/issues"):
                    self.send_response(404)
                    self.end_headers()
                    return
                body = json.dumps(owner.issues).encode("utf-8")
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                length = int(self.headers.get("content-length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                marker = re.search(r"regression-id:\s*([a-f0-9]+)", payload.get("body", ""))
                owner.posts.append(
                    {
                        "path": self.path,
                        "payload": payload,
                        "authorization": self.headers.get("authorization", ""),
                        "id": marker.group(1) if marker else None,
                    }
                )
                issue = {
                    "number": len(owner.issues) + 1,
                    "title": payload.get("title", ""),
                    "body": payload.get("body", ""),
                }
                owner.issues.append(issue)
                body = json.dumps({"number": issue["number"]}).encode("utf-8")
                self.send_response(201)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.server.server_address[1]

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class RegressionIssuesTests(unittest.TestCase):
    def setUp(self):
        if not NODE:
            self.skipTest("node is needed to run regression-issues.mjs")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.addCleanup(self.tmp.cleanup)
        os.makedirs(os.path.join(self.root, "scripts"))
        shutil.copy2(SCRIPT, os.path.join(self.root, "scripts", "regression-issues.mjs"))

    def run_bot(self, args=(), env=None):
        child_env = dict(os.environ)
        for key in ("GITHUB_TOKEN", "GH_TOKEN", "THEDOREY_GITHUB_TOKEN", "GITHUB_REPOSITORY", "GITHUB_API_URL"):
            child_env.pop(key, None)
        if env:
            child_env.update(env)
        return subprocess.run(
            [NODE, os.path.join(self.root, "scripts", "regression-issues.mjs"), *args],
            cwd=self.root,
            env=child_env,
            text=True,
            capture_output=True,
            timeout=60,
        )

    def dashboard(self):
        with open(
            os.path.join(self.root, "frontend", "explore-out", "dashboard.md"),
            encoding="utf-8",
        ) as handle:
            return handle.read()

    def test_a_dry_run_parses_reports_and_writes_the_dashboard(self):
        write(
            os.path.join(self.root, "frontend", "explore-out", "box1", "regressions.md"),
            "# Crawl regressions — box1\n\n"
            "## new axe (1)\n\n"
            "- `/about` — color-contrast (serious)\n\n"
            "## slower load (1)\n\n"
            "- `/` — 1000ms -> 1600ms\n\n"
            "## slow resource (1)\n\n"
            "- `/about` — 1200ms https://x.example/a.js (100 B)\n\n"
            "## carried bad response(s) (1)\n\n"
            "- `/old` — 404 https://x.example/old\n\n"
            "## axe fixed (1)\n\n"
            "- `/` — label\n",
        )
        write(
            os.path.join(self.root, "frontend", "explore-out", "box2", "regressions.md"),
            "# Crawl regressions — box2\n\n"
            "## slower load (1)\n\n"
            "- `/` — 900ms -> 1400ms\n\n"
            "## slow resource (1)\n\n"
            "- `/about` — 800ms https://x.example/a.js (50 B)\n",
        )
        write(
            os.path.join(self.root, "parity-out", "regressions.md"),
            "# Parity gate regressions — stamp\n\n"
            "## parity failure (1)\n\n"
            "- `e2e/app/a.spec.ts:1:1 › fails` — failed now, did not fail in the previous run\n\n"
            "## carried parity failure (1)\n\n"
            "- `e2e/app/old.spec.ts:1:1 › old` — failed on the first snapshot\n",
        )
        write(
            os.path.join(self.root, "lineup-out", "regressions.md"),
            "# My Lineup sweep — stamp\n\n"
            "## NEW failure(s)\n\n"
            "- Station #1 — dead (was ok)\n",
        )
        write(
            os.path.join(self.root, "frontend", "explore-out", "box1", "trend.csv"),
            "stamp,route,seriousAxe,axeTotal,consoleErrors,badResponses,loadMs,lcpMs,longestTaskMs,domNodes\n"
            "2026-12-17T00-00-00,/,0,1,0,0,1000,900,100,50\n"
            "2026-12-18T00-00-00,/,1,2,1,0,1600,1400,120,55\n",
        )
        write(
            os.path.join(self.root, "lineup-out", "latest.json"),
            json.dumps({"Station #1": "dead", "Station #2": "ok"}),
        )

        result = self.run_bot(["--dry-run"])
        self.assertEqual(result.returncode, 0, result.stderr)
        # Stable timings collapse across hosts: new axe + slower load + slow
        # resource + parity failure + lineup failure = 5.
        self.assertIn("5 regression(s) from 4 report(s)", result.stdout)
        self.assertIn("(dry run", result.stdout)
        self.assertIn("would open: [regression] new axe: /about", result.stdout)
        text = self.dashboard()
        self.assertIn("| new axe | `/about` | color-contrast (serious) | dry run |", text)
        self.assertIn("| parity failure | `e2e/app/a.spec.ts:1:1 › fails` |", text)
        self.assertIn("| new failure | `Station #1` | dead (was ok) | dry run |", text)
        self.assertNotIn("/old", text)
        self.assertNotIn("label", text)
        self.assertNotIn("e2e/app/old.spec.ts", text)
        self.assertIn("| box1 | 2026-12-18T00-00-00 | 1 | 1 | 1 | 0 | 1600 ms |", text)
        self.assertIn("1 of 2 station(s) ok.", text)
        self.assertIn("Station #1 (dead)", text)
        # Every regression row appears exactly once despite the duplicate hosts.
        self.assertEqual(text.count("`/about`"), 2)
        self.assertEqual(text.count("`/`"), 1)

    def test_the_same_regression_is_filed_once_then_deduplicated(self):
        write(
            os.path.join(self.root, "parity-out", "regressions.md"),
            "# Parity gate regressions — stamp\n\n"
            "## parity failure (1)\n\n"
            "- `e2e/app/a.spec.ts:1:1 › fails` — failed now, did not fail in the previous run\n",
        )
        with MockGitHub() as mock:
            env = {
                "GITHUB_API_URL": mock.url,
                "GITHUB_REPOSITORY": "owner/repo",
                "GITHUB_TOKEN": "test-token",
            }
            first = self.run_bot(env=env)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(len(mock.posts), 1, first.stdout)
            post = mock.posts[0]
            self.assertEqual(post["path"], "/repos/owner/repo/issues")
            self.assertEqual(post["authorization"], "Bearer test-token")
            self.assertEqual(post["payload"]["labels"], ["regression"])
            self.assertEqual(
                post["payload"]["title"],
                "[regression] parity failure: e2e/app/a.spec.ts:1:1 › fails",
            )
            self.assertIsNotNone(post["id"])
            self.assertIn("A nightly check reported a new regression.", post["payload"]["body"])
            self.assertIn("frontend/explore-out/dashboard.md", first.stdout)
            self.assertRegex(first.stdout, r"opened #1:")
            self.assertIn("| parity failure |", self.dashboard())
            self.assertIn("| #1 |", self.dashboard())
            self.assertTrue(any("labels=regression" in query for query in mock.get_queries))

            second = self.run_bot(env=env)
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(len(mock.posts), 1, "the second run must not open another issue")
            self.assertIn("1 regression(s) from 1 report(s), 1 with an issue", second.stdout)
            self.assertIn("| #1 |", self.dashboard())

    def test_a_failed_github_call_exits_nonzero_but_still_writes_the_dashboard(self):
        write(
            os.path.join(self.root, "parity-out", "regressions.md"),
            "# Parity gate regressions — stamp\n\n"
            "## parity failure (1)\n\n"
            "- `e2e/app/a.spec.ts:1:1 › fails` — failed now\n",
        )
        with MockGitHub() as mock:
            result = self.run_bot(
                env={
                    "GITHUB_API_URL": mock.url + "/broken",
                    "GITHUB_REPOSITORY": "owner/repo",
                    "GITHUB_TOKEN": "test-token",
                }
            )
        # The GET answers 404, so the bot reports the failure, files nothing and
        # exits 1 — while still writing the dashboard.
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("could not read existing issues", result.stderr)
        self.assertEqual(mock.posts, [])
        self.assertTrue(os.path.exists(os.path.join(self.root, "frontend", "explore-out", "dashboard.md")))

    def test_an_extra_report_flag_is_read(self):
        extra = os.path.join(self.root, "notes", "regressions.md")
        write(
            extra,
            "# Extra\n\n## new console error (1)\n\n- `/tv` — boom\n",
        )
        result = self.run_bot(["--dry-run", "--report", "notes/regressions.md", "--label", "nightly"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("1 regression(s) from 1 report(s)", result.stdout)
        self.assertIn("would open: [nightly] new console error: /tv", result.stdout)


if __name__ == "__main__":
    unittest.main()
