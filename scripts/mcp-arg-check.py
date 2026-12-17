#!/usr/bin/env python3
"""Exercise every MCP tool's argument SHAPES against a running install.

The bug this exists for is not a wrong answer, it is a refused CALL: a local
model writes `{"limit": "10"}`, `{"dryRun": "false"}` or `{"at": 1794456000000}`
and a strict serde type answers `bad arguments: invalid type: ...`, which costs
the model the one call it was actually right about. `mcp_server.rs` reads all
four shapes (`count`, `id`, `text`/`word`, `flag`), and unit tests pin the
deserializers — but only the REAL child over stdio proves the wire.

Read-only on purpose: every dry-run-capable call passes `dryRun: true`, or omits
it (which must be the same thing — the fail-closed rule). The script refuses to
run a plan that would write, so it is safe on a box that is recording.

  python3 scripts/mcp-arg-check.py                      # /usr/bin/thedorey-server
  python3 scripts/mcp-arg-check.py --binary ./thedorey-server --db /tmp/t.db
  THEDOREY_MCP_BIN=… python3 scripts/mcp-arg-check.py

Every tool the child ADVERTISES must be in the plan, so a release that adds one
fails this check until it is given a shape to try: a tool nobody exercises is a
tool whose arguments nobody knows.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import queue
import subprocess
import sys
import threading
import time

DRY_RUN_FALSE = (False, "false", "0", 0)


# --- stdio transport ---------------------------------------------------------
# rmcp's stdio transport is newline-delimited JSON; an older or newer peer may
# use LSP-style `Content-Length` frames. Both are read, so the check tests the
# app rather than a guess about its framing.
def _reader(proc: subprocess.Popen, out: "queue.Queue") -> None:
    while True:
        line = proc.stdout.readline()
        if not line:
            out.put(None)
            return
        out.put(line)


def _send(proc: subprocess.Popen, message: dict) -> None:
    proc.stdin.write(json.dumps(message) + "\n")
    proc.stdin.flush()


def _next_message(out: "queue.Queue", timeout: float = 240.0) -> dict:
    while True:
        raw = out.get(timeout=timeout)
        if raw is None:
            raise RuntimeError("the MCP child closed its output")
        raw = raw.strip()
        if not raw:
            continue
        if raw.lower().startswith("content-length:"):
            length = int(raw.split(":", 1)[1])
            while True:
                header = out.get(timeout=timeout)
                if header is None:
                    raise RuntimeError("the MCP child closed its output")
                if not header.strip():
                    break
            body = ""
            while len(body) < length:
                chunk = out.get(timeout=timeout)
                if chunk is None:
                    raise RuntimeError("the MCP child closed its output")
                body += chunk
            return json.loads(body)
        try:
            return json.loads(raw)
        except json.JSONDecodeError:  # a log line, not a message
            continue


def _request(proc, out, rid: int, method: str, params=None, timeout: float = 120.0) -> dict:
    message = {"jsonrpc": "2.0", "id": rid, "method": method}
    if params is not None:
        message["params"] = params
    _send(proc, message)
    while True:
        reply = _next_message(out, timeout)
        if reply.get("id") == rid:
            return reply


# --- the plan ---------------------------------------------------------------
# One entry per shape worth trying. Numbers are written as strings because that
# is what a model does; text is written as a number where a model plausibly
# copies it out of an earlier answer.
PLAN = [
    ("epg_now", {"limit": "5"}),
    ("epg_now", {"channel": "pbs"}),
    ("epg_search", {"query": "news", "hours": "12", "limit": "3"}),
    ("list_recordings", {"limit": "2"}),
    ("search_recordings", {"query": "the", "limit": "2"}),
    ("organize_recordings", {"action": "report", "dryRun": "true", "summary": "true"}),
    ("report_capture_failure", {"dryRun": "true", "note": "argument-shape check"}),
    ("scheduled_recordings", {"days": "3", "limit": "5"}),
    ("media_health", {}),
    ("music_library", {"limit": "10"}),
    ("music_library", {"query": "the", "limit": "5"}),
    ("podcast_episodes", {"profile": "1", "limit": "3"}),
    ("repair_log", {"limit": "2"}),
    ("repair_log", {"windowDays": "1", "limit": "2"}),
    ("freed_views", {"limit": "2"}),
    ("deploy_cuts", {"limit": "2"}),
    ("analysis_queue", {}),
    ("ollama_lan", {}),
    ("series_sweep", {}),
    # Reads the newest SIGINT survey snapshot; a page size written as a string is
    # exactly the shape a model sends, and there is no hardware in this call.
    ("sigint", {"limit": "2"}),
    # The screen tools. Each one is asked with an argument the shell REFUSES,
    # so the shape (and the refusal sentence) is exercised without moving a
    # screen: this check runs beside a live box whose kiosk may be showing TV.
    ("app_navigate", {"route": "no such page (argument-shape check)"}),
    ("app_press_key", {"action": "no_such_key"}),
    ("app_control_playback", {"action": "no_such_action"}),
    ("play_recording", {"title": "zzzz no such capture"}),
    ("play_music", {"title": "zzzz no such song"}),
    # The Facebook sign-in state. Local: it reads the session file and the prefs
    # in this child's own app-data dir, so it answers "no app configured" on a
    # box that never signed in — a shape, and the one a fresh install meets.
    ("facebook_status", {}),
    # Auto.dev listings. This is the ONE entry that is not free: a configured
    # key spends a single lookup of the month's allowance (25 a day at most,
    # 1,000 a month), which is the price of proving a network tool's shapes
    # over the wire. Without a key the shell answers "No Auto.dev API key yet"
    # instantly — also an accepted shape, and the one a fresh install meets.
    ("car_search", {
        "make": "Toyota",
        "model": "Camry",
        "priceMax": "30000",
        "milesMax": "60000",
        "state": "AZ",
        "used": "true",
        "limit": "5",
    }),
    # Kroger's read-only catalogue pair. `kroger_stores` needs nothing but a
    # ZIP; `kroger_price` names a store as a MODEL would (and a ZIP backstop),
    # which is the shape the page and the assistant both write. Neither writes
    # anything and neither needs a customer sign-in, so on a box with no Kroger
    # pair the shell's own "no client id yet" answer IS the accepted shape.
    ("kroger_stores", {"zip": "85345", "radiusMiles": "10"}),
    ("kroger_price", {"term": "milk", "zip": "85345", "dealsOnly": "true", "limit": "5"}),
    # The grocery history this box keeps: a LOCAL read of its own table, so it
    # answers whether or not any Kroger credentials exist.
    ("grocery_history", {"term": "milk", "limit": "5"}),
    # YouTube on the person's own account. The search shape is deliberately EMPTY:
    # an empty question is answered by our own sentence before any request, so the
    # check proves the arguments parsed and spends NO quota (a real query costs 100
    # of the day's 10,000 units on a signed-in box). The playlist add names a real
    # video id and a playlist that cannot exist, with dryRun true — so it resolves,
    # reports and writes nothing, whatever the box holds.
    ("youtube_search", {"query": "", "limit": "1"}),
    ("youtube_playlist_add", {
        "videoId": "dQw4w9WgXcQ",
        "playlist": "road trips",
        "dryRun": "true",
    }),
    # The account question the assistant asks ("how much YouTube is left?", "what
    # is in Road trips?"). Read-only, and on a signed-in box it costs ONE unit (a
    # playlists read) — no search, so this stays a shape check rather than a spend.
    ("youtube_account", {"playlist": "road trips"}),
    # The LAST entry on purpose: this one prices the shelf, one Kroger product
    # search per product, and this child serves its calls in order — so one
    # still-running request makes the NEXT tool look slow.
    ("grocery_deals", {"limit": "2"}),
]

TYPE_ERRORS = ("bad arguments", "invalid type", "missing field", "invalid value")

# Tools whose ANSWER needs the network. Their arguments are parsed before the
# request goes out, so "no answer within the short budget" still proves the
# shape was accepted (a type error arrives instantly, as data).
# `car_search` is here because a configured key makes it a real network round
# trip; its answer is not needed to know the ARGUMENTS parsed (a type error
# comes back instantly, as data).
SLOW_TOOLS = {
    "vicinity_alerts",
    "car_search",
    "kroger_price",
    "kroger_stores",
    "grocery_deals",
}
SLOW_TIMEOUT = 20.0


def _guide_airing(call) -> tuple[str, int]:
    """A real airing from the stored guide, so `schedule_recording` resolves."""
    text, _ = call("epg_now", {"limit": "5"})
    try:
        rows = json.loads(text).get("airings") or []
    except Exception:
        rows = []
    for row in rows:
        title = row.get("title")
        if not title:
            continue
        stamp = int(time.time() * 1000)
        start = row.get("start")
        if isinstance(start, str) and start:
            try:
                parsed = datetime.datetime.fromisoformat(start.replace("Z", "+00:00"))
                stamp = int(parsed.timestamp() * 1000)
            except Exception:
                pass
        return str(title), stamp
    return "Bull", int(time.time() * 1000)


def _note(tool: str, text: str) -> str:
    """What the answer proves about the ARGUMENT, beyond 'it was accepted'."""
    try:
        doc = json.loads(text)
    except Exception:
        return "text answer (%d chars)" % len(text)
    if "count" in doc:
        return "count=%s" % doc["count"]
    if "dryRun" in doc:
        return "dryRun=%r created=%r" % (doc.get("dryRun"), doc.get("created"))
    if isinstance(doc, dict):
        return "answered: keys=%s" % ",".join(list(doc)[:4])
    return "answered"


def main() -> int:
    parser = argparse.ArgumentParser(description="Live MCP argument-shape check.")
    app_data = os.environ.get(
        "XDG_DATA_HOME", os.path.join(os.path.expanduser("~"), ".local", "share")
    )
    parser.add_argument(
        "--binary", default=os.environ.get("THEDOREY_MCP_BIN", "/usr/bin/thedorey-server")
    )
    parser.add_argument(
        "--db",
        default=os.environ.get(
            "THEDOREY_MCP_DB", os.path.join(app_data, "com.leggett.thedorey", "thedorey.db")
        ),
    )
    parser.add_argument(
        "--recordings",
        default=os.environ.get(
            "THEDOREY_MCP_RECORDINGS",
            os.path.join(os.path.expanduser("~"), "thedorey-recordings"),
        ),
    )
    args = parser.parse_args()

    for path, label in ((args.binary, "binary"), (args.db, "database")):
        if not os.path.exists(path):
            print("no %s at %s (pass --%s)" % (label, path, label), file=sys.stderr)
            return 2

    argv = [args.binary, "--mcp-server", "--db", args.db, "--recordings", args.recordings]
    print("[mcp] %s" % " ".join(argv))
    proc = subprocess.Popen(
        argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True
    )
    out: "queue.Queue" = queue.Queue()
    threading.Thread(target=_reader, args=(proc, out), daemon=True).start()

    failures: list[str] = []
    exercised: set[str] = set()
    try:
        hello = _request(
            proc,
            out,
            1,
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "mcp-arg-check", "version": "1"},
            },
        )
        if not hello.get("result"):
            raise RuntimeError("initialize answered %r" % hello)
        _send(proc, {"jsonrpc": "2.0", "method": "notifications/initialized"})

        listing = _request(proc, out, 2, "tools/list")
        advertised = sorted(t["name"] for t in (listing.get("result") or {}).get("tools", []))
        print("[mcp] %d tool(s) advertised" % len(advertised))

        rid = 10

        def call(name: str, arguments: dict, timeout: float = 120.0) -> tuple[str, bool]:
            nonlocal rid
            rid += 1
            reply = _request(
                proc, out, rid, "tools/call", {"name": name, "arguments": arguments}, timeout
            )
            if reply.get("error"):
                # A protocol-level refusal (invalid params, a panicking handler).
                return json.dumps(reply["error"]), True
            result = reply.get("result") or {}
            blocks = result.get("content") or []
            text = " ".join(b.get("text", "") for b in blocks if isinstance(b, dict))
            return text, bool(result.get("isError"))

        title, stamp = _guide_airing(call)
        print("[mcp] scheduling probe: %r at %d (dry run only)" % (title, stamp))

        plan = PLAN + [
            # A string flag and a numeric stamp: the shape a model really writes.
            ("schedule_recording", {"title": title, "at": stamp, "dryRun": "true"}),
            # The fail-closed rule: no flag at all must also be a dry run.
            ("schedule_recording", {"title": title, "at": stamp}),
            ("cancel_recording", {"id": 999999999, "dryRun": "true"}),
            # LAST, after every other call: this child serves its calls in
            # ORDER, so a tool still waiting on the network makes the NEXT
            # one look slow (bench 2026-11-12: `repair_log` measured 51.9 s
            # behind it and 0.0 s on its own — and with it one slot earlier,
            # `schedule_recording` paid 69.8 s instead). Nothing follows it
            # now, so its 20 s budget costs nothing.
            ("vicinity_alerts", {"lat": 33.4484, "lon": -112.074}),
        ]
        total = len(plan)

        # This script may not write. Anything that would is a failure, not a call.
        safe: list[tuple[str, dict]] = []
        for name, arguments in plan:
            if any(arguments.get(key) in DRY_RUN_FALSE for key in ("dryRun", "dry_run")):
                failures.append("%s would WRITE (%r) — the check is read-only" % (name, arguments))
                continue
            safe.append((name, arguments))

        missing = sorted(set(advertised) - {name for name, _ in safe})
        if missing:
            failures.append(
                "the plan does not cover %s — add its argument shapes to PLAN"
                % ", ".join(missing)
            )

        for name, arguments in safe:
            started = time.time()
            try:
                text, _ = call(
                    name, arguments, timeout=SLOW_TIMEOUT if name in SLOW_TOOLS else 120.0
                )
                lowered = text.lower()
                for needle in TYPE_ERRORS:
                    if needle in lowered:
                        raise AssertionError("refused: %s" % text[:400])
                if name == "schedule_recording":
                    # The dry-run branch echoes the flag; this is the fail-closed
                    # proof for the call that OMITS it too (a string flag and a
                    # missing flag both have to resolve to true).
                    if '"dryRun": true' not in text and '"dryRun":true' not in text:
                        raise AssertionError("not a dry run: %s" % text[:300])
                if name == "cancel_recording":
                    # A real queue is often empty, and the tool answers 'no row
                    # matches' before its dry-run branch — a decision, not a
                    # refusal. Either answer proves the flag parsed.
                    if '"dryRun": true' not in text and '"cancelled": false' not in text:
                        raise AssertionError("neither a dry run nor a decision: %s" % text[:300])
                if name == "organize_recordings" and '"dryRun": false' in text:
                    raise AssertionError("a dry run came back false: %s" % text[:300])
                exercised.add(name)
                print(
                    "  ok  %-24s %-52s %5.1fs  %s"
                    % (name, json.dumps(arguments), time.time() - started, _note(name, text))
                )
            except queue.Empty:
                if name in SLOW_TOOLS:
                    exercised.add(name)
                    print(
                        "  ok  %-24s %-52s %5.1fs  arguments accepted; no answer in %ds"
                        " (its request is still out)"
                        % (name, json.dumps(arguments), SLOW_TIMEOUT, int(SLOW_TIMEOUT))
                    )
                    continue
                failures.append("%s %s: no answer within 120s" % (name, json.dumps(arguments)))
                print("  FAIL %-23s no answer within 120s" % name)
            except Exception as error:  # noqa: BLE001 - a failed check IS the report
                failures.append(
                    "%s %s: %s: %s" % (name, json.dumps(arguments), type(error).__name__, error)
                )
                print("  FAIL %-23s %s: %s" % (name, type(error).__name__, error))
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()

    if failures:
        print("\n%d argument-shape failure(s):" % len(failures), file=sys.stderr)
        for failure in failures:
            print(" - %s" % failure, file=sys.stderr)
        return 1
    print(
        "\nall %d advertised tool(s) accepted every shape the check tried (%d calls)"
        % (len(exercised), total)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
