#!/usr/bin/env python3
"""One-off migration: rewrite legacy thedoreyclient-jar tuner URLs in thedorey.db.

The retired desktop jar stored broadcast (OTA) station mappings as HTTP URLs of
its own streaming endpoint, e.g.::

    http://127.0.0.1:8081/client-api/iptv/atsc/15/1
    http://127.0.0.1:8081/api/iptv/atsc/15/1

Rows like that are still present in real desktop databases. The web viewer now
normalizes them at play time (playback-url.util.ts), but the canonical form is
`atsc://rf=N;program=P`. This script rewrites every legacy row in place and
leaves anything already canonical (or otherwise shaped) untouched.

Usage:
    python3 scripts/migrate-station-mappings.py [--db PATH] [--dry-run]

Default DB path: ~/.local/share/com.leggett.thedorey/thedorey.db
(The ~/.config/com.leggett.thedorey/thedorey.db copy has no station_mappings
table; the script skips missing tables with a warning instead of failing.)

Safety: a timestamped .bak copy of the database is written next to it before
any UPDATE is applied (unless --dry-run). Run while the desktop app is closed
so the WAL is checkpointed into the main file.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

DEFAULT_DB = Path.home() / ".local/share/com.leggett.thedorey/thedorey.db"

# Legacy jar URL shapes -> atsc://rf=N;program=P
#   [scheme://host][:port] / [client-]api / iptv / atsc / RF / PROGRAM [/]
LEGACY_URL_RE = re.compile(
    r"^https?://[^/]+/(?:client-)?api/iptv/atsc/(\d+)/(\d+)/?$",
    re.IGNORECASE,
)


def canonical_url(channel_url: str) -> str | None:
    """Return the canonical atsc:// URL for a legacy jar URL, else None."""
    url = (channel_url or "").strip()
    match = LEGACY_URL_RE.match(url)
    if not match:
        return None
    return f"atsc://rf={match.group(1)};program={match.group(2)}"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="path to thedorey.db")
    parser.add_argument("--dry-run", action="store_true", help="report planned rewrites without touching the DB")
    args = parser.parse_args()

    if not args.db.is_file():
        print(f"error: database not found: {args.db}", file=sys.stderr)
        return 1

    conn = sqlite3.connect(args.db)
    try:
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "station_mappings" not in tables:
            print(f"warning: {args.db} has no station_mappings table; nothing to migrate")
            return 0

        rows = conn.execute("SELECT scanned_channel_id, channel_url FROM station_mappings").fetchall()
        rewrites: list[tuple[str, int]] = []
        for row_id, channel_url in rows:
            target = canonical_url(channel_url)
            if target and target != (channel_url or "").strip():
                rewrites.append((target, row_id))

        already = sum(1 for _, url in rows if (url or "").strip().startswith("atsc://"))
        other = len(rows) - len(rewrites) - already
        print(f"station_mappings: {len(rows)} rows "
              f"({len(rewrites)} legacy jar URLs, {already} already canonical, {other} other)")

        if not rewrites:
            print("nothing to migrate")
            return 0

        for target, _ in rewrites:
            print(f"  rewrite -> {target}")

        if args.dry_run:
            print("dry-run: no changes written")
            return 0

        backup = args.db.with_name(
            f"{args.db.name}.bak-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
        )
        shutil.copy2(args.db, backup)
        print(f"backup written: {backup}")

        conn.executemany(
            "UPDATE station_mappings SET channel_url = ? WHERE scanned_channel_id = ?", rewrites
        )
        conn.commit()

        # Post-migration verification.
        remaining = 0
        for _, channel_url in conn.execute("SELECT scanned_channel_id, channel_url FROM station_mappings"):
            if canonical_url(channel_url) and not (channel_url or "").strip().startswith("atsc://"):
                remaining += 1
        canonical = sum(
            1 for (url,) in conn.execute("SELECT channel_url FROM station_mappings")
            if (url or "").strip().startswith("atsc://")
        )
        print(f"migration complete: {len(rewrites)} rows rewritten; "
              f"{canonical} canonical, {remaining} legacy remaining")
        return 0 if remaining == 0 else 1
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
