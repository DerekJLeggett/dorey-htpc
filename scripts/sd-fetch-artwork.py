#!/usr/bin/env python3
"""Download Schedules Direct artwork into ~/.xmltv/SD-artwork/ (media-box).

The capture DB (~/.xmltv/SchedulesDirect.DB written by tv_grab_zz_sdjson_sqlite
at 12:30 daily) holds schedules + program/cast metadata but NOT artwork — the
schedules payload only carries boolean flags (hasImageArtwork / hasEpisodeArtwork
/ hasSeriesArtwork / hasMovieArtwork / hasSportsArtwork and cast personIds).
Artwork itself is a separate API surface (API-20141201):

  POST /20141201/metadata/programs/      index of image elements per programID
  GET  /20141201/celebrity/{personId}    celebrity record incl. headshot images
  GET  /20141201/image/{uri}             the bytes (303 → S3 pre-signed URL)
                                         (certificate-only; token in header)

This script reads the capture to find interesting programs, downloads their
artwork, saves the files next to the capture, and writes a small index.json per
program so the desktop shell (sd_epg.rs / iptv-viewer) can attach images to
guide events without needing its own SD credentials —

  ~/.xmltv/SD-artwork/<programID>/<name>.jpg      program artwork bytes
  ~/.xmltv/SD-artwork/<programID>/index.json      [{"file","aspect","width",
                                                    "height","category","tier"}]
  ~/.xmltv/SD-artwork/<programID>/cast/<personId>.jpg   headshot (same-token
                                                   celebrity record, own dir)
  ~/.xmltv/SD-artwork/.status.json                the last run's outcome
                                                   (state, images, reason) —
                                                   the shell's answer to "why
                                                   is the grid bare?"

Authentication: the capture DB settings table stores username + passwordhash
(the SHA1-hex SD accepts directly as the token request's password — the same
value the grabber posts), so no plaintext password is needed; the token is
reused from the DB's `token` setting when young (<20 h — the same reuse window
the grabber applies) and written back after login.

Selection (default: all OTA lineups): every airing whose program has any
artwork flag within the horizon → its own id (EP/MV/SH), plus the series (SH)
fallback id an EP maps to, so a title page without episode-tier art still gets
the series poster. Celebrity headshots: cast personIds of those programs.

Idempotent: existing image files are kept (hash-named, content-stable), the
index.json is always rewritten, and a program already indexed skips the
metadata call unless --refresh.

Run server-side (next to the 12:30 grab), not client-side: SD counts requests
against account/IP and images are a few KB each — one batched nightly fetch
beats per-client polling.

Docs: https://github.com/SchedulesDirect/JSON-Service/wiki (API-20141201,
Retrieving-Images, API-20141201-Celebrity-metadata).
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

API = "https://json.schedulesdirect.org/20141201"
DEFAULT_DB = Path.home() / ".xmltv" / "SchedulesDirect.DB"
DEFAULT_OUT = Path.home() / ".xmltv" / "SD-artwork"
TOKEN_REUSE_SEC = 20 * 3600  # grabber reuses its token <20 h; match that
USER_AGENT = "sd-fetch-artwork/1.0 (tv_grab_zz_sdjson_sqlite companion)"
ASPECT_CHOICES = ("2x3", "3x4", "16x9", "1x1", "4x3")  # SD's own aspect strings
ARTWORK_FLAG_KEYS = (
    "hasImageArtwork", "hasEpisodeArtwork", "hasSeriesArtwork",
    "hasMovieArtwork", "hasSportsArtwork",
)


#: Images this process actually wrote — reported on abort, so the log and the
#: status file say how much of SD's daily image budget went.
IMAGES_DOWNLOADED = 0

#: The output tree of the run in progress, so the abort handler can record WHY
#: it stopped next to the tree the shell reads.
STATUS_OUT: Path | None = None
STATUS_NAME = ".status.json"


class SdAccountDisabled(RuntimeError):
    """SD answered with a code-5002 MAX_IMAGE_DOWNLOADS envelope — the account
    is cut off for image requests until support resets it. Hammering further
    requests only prolongs the ban, so callers abort the run."""


#: Real image magic prefixes (what an error envelope never starts with) —
#: the 2026-10-12 incident: SD returned a JSON error body with HTTP 200 and
#: the old code wrote it to disk as `<name>.jpg`, which then rode the
#: sidecar into the show-details modal as a broken "image".
IMAGE_MAGICS = (
    b"\xff\xd8\xff",           # JPEG
    b"\x89PNG\r\n\x1a\n",     # PNG
    b"GIF87a",                  # GIF
    b"GIF89a",
)


def _looks_like_image(body: bytes) -> bool:
    if not body or len(body) < 12:
        return False
    if any(body.startswith(m) for m in IMAGE_MAGICS):
        return True
    return body.startswith(b"RIFF") and body[8:12] == b"WEBP"  # WEBP


def _sd_error_payload(body: bytes) -> dict | None:
    """SD API error envelope ({"response":…, "code":…}) or None."""
    stripped = body[:2000].lstrip()
    if not stripped.startswith(b"{"):
        return None
    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    if isinstance(payload, dict) and ("code" in payload or "response" in payload):
        return payload
    return None


def _raise_if_account_disabled(body: bytes) -> None:
    payload = _sd_error_payload(body)
    if payload and (
        payload.get("response") == "MAX_IMAGE_DOWNLOADS" or payload.get("code") == 5002
    ):
        message = (payload.get("message") or "").strip() or "SD account disabled"
        raise SdAccountDisabled(message)


def _cached_image_ok(path: Path) -> bool:
    """Validate a previously-downloaded file before reusing its bytes."""
    try:
        return _looks_like_image(path.read_bytes())
    except OSError:
        return False


def write_status(**fields) -> None:
    """Record this run's outcome in `<out>/.status.json` for the shell to read.

    The fetching is a cron job nobody watches, so "the grid has no posters"
    needs a reason that outlives the process: a pass still running, one that
    finished, or an abort on SD's daily image counter (code 5002, which resets
    at 00:00Z and is what actually stops a catch-up). `.tmp` + rename like the
    app's other records; an unwritable tree is not a failure, the pass still
    downloads.
    """
    out = STATUS_OUT
    if out is None:
        return
    payload = {"atMs": int(time.time() * 1000), "images": IMAGES_DOWNLOADED, **fields}
    try:
        out.mkdir(parents=True, exist_ok=True)
        tmp = out / (STATUS_NAME + ".tmp")
        tmp.write_text(json.dumps(payload, indent=1) + "\n")
        tmp.replace(out / STATUS_NAME)
    except OSError:
        pass


def _prune_corrupt_cached(target: Path) -> None:
    if not (target.exists() and not _cached_image_ok(target)):
        return
    print(f"WARN: pruning invalid cached image {target} "
          "(a pre-validation SD error body?)", flush=True)
    try:
        target.unlink()
    except OSError:
        pass


class SdClient:
    """Token-managed SD client; token lives in the capture DB's settings."""

    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.token: str | None = None

    def _read_creds(self) -> tuple[str, str]:
        con = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
        settings = dict(con.execute("SELECT tag, value FROM settings"))
        con.close()
        user = (settings.get("username") or "").strip()
        pwhash = (settings.get("passwordhash") or "").strip()
        if not user or not pwhash:
            sys.exit(
                "capture DB lacks username/passwordhash — run "
                "`tv_grab_zz_sdjson_sqlite --manage-lineups` once to store them"
            )
        return user, pwhash

    def _load_token(self) -> tuple[str | None, float]:
        con = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
        row = con.execute("SELECT value FROM settings WHERE tag='token'").fetchone()
        con.close()
        if not row:
            return None, 0.0
        parts = (row[0] or "").split(" ")
        if len(parts) != 2:
            return None, 0.0
        try:
            return parts[0], float(parts[1])
        except ValueError:
            return None, 0.0

    def _persist_token(self, token: str) -> None:
        con = sqlite3.connect(self.db_path)
        con.execute(
            "INSERT INTO settings (tag, value) VALUES ('token', ?) "
            "ON CONFLICT(tag) DO UPDATE SET value = excluded.value",
            (f"{token} {time.time()}",),
        )
        con.commit()
        con.close()

    def ensure_token(self) -> str:
        """Reuse a young DB token, else login with username + passwordhash."""
        now = time.time()
        token, acquired = self._load_token()
        if token and now - acquired < TOKEN_REUSE_SEC:
            # /status validates; a 3000 maintenance body still proves the
            # token exists server-side, so accept it and let a later 403
            # surface as a normal failure.
            self.token = token
            req = self.request("GET", f"{API}/status")
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    resp = json.loads(r.read())
                if resp.get("code") in (0, 3000):
                    return self.token
                # An envelope with an unexpected code still names the account
                # state — a 5002 here means stop before login hammers deeper.
                _raise_if_account_disabled(json.dumps(resp).encode())
            except SdAccountDisabled:
                raise
            except Exception:
                pass  # fall through and mint a fresh token
        user, pwhash = self._read_creds()
        body = json.dumps({"username": user, "password": pwhash}).encode()
        req = urllib.request.Request(f"{API}/token", data=body, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                resp = json.loads(r.read())
        except urllib.error.HTTPError as e:
            err_body = e.read() or b""
            _raise_if_account_disabled(err_body)
            sys.exit(f"SD login failed: HTTP {e.code} {err_body[:200]!r}")
        # The token response is {"code": 0, "message": "OK", "token": …} —
        # it has no `response` field (that's the generic POST envelope).
        if resp.get("code") != 0 or not resp.get("token"):
            sys.exit(f"SD login failed: {resp.get('message', resp)}")
        self.token = resp["token"]
        self._persist_token(self.token)
        return self.token

    def request(self, method: str, url: str, body: bytes | None = None) -> urllib.request.Request:
        req = urllib.request.Request(url, data=body, method=method)
        if self.token:
            req.add_header("token", self.token)
        req.add_header("User-Agent", USER_AGENT)
        req.add_header("Accept", "application/json")
        return req


def _artwork_flagged(details: dict) -> bool:
    return any(bool(details.get(k)) for k in ARTWORK_FLAG_KEYS)


def series_program_id(program_id: str) -> str | None:
    """EP003851900001 → SH003851900000 (the series-level art id).

    SD programIDs are 14 chars: two-letter type + 12 digits; the SH series
    root keeps the episode's first 8 digits (wiki pair EP003851900001 ↔
    SH003851900000) and zeroes the rest.
    """
    if re.match(r"^EP\d{12}$", program_id):
        return "SH" + program_id[2:10] + "0000"
    return None


def collect_programs(
    con: sqlite3.Connection,
    lineups: list[str],
    horizon_days: int,
    max_programs: int | None,
) -> dict[str, dict]:
    """programID → {details, person_ids, series_id} for flagged airings.

    EP ids get the series-id fallback appended (SH art when no episode art
    exists); SH/MV ids stand alone.
    """
    placeholders = ",".join("?" for _ in lineups)
    cutoff = (datetime.now(timezone.utc) - timedelta(days=horizon_days)).strftime("%Y-%m-%d")
    # FUTURE AIRINGS FIRST, then chronological. A backlog pass is hours of
    # image downloads (~1.5 s per new programme, bench 2026-11-09), and the
    # guide / Coming up pages read NOW forward — while `cutoff` reaches back
    # `horizon_days` because those airings are still worth having for the
    # library. Sorting on the earliest stamp alone therefore filled LAST
    # WEEK's programmes first and left today's grid bare for hours. `day` is
    # the grabber's own YYYY-MM-DD column, so this comparison is exact.
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    rows = con.execute(
        f"""
        SELECT p.program, p.details, MIN(s.day) AS first_day,
               MIN(s.starttime) AS first_start
        FROM schedules s
        JOIN channels c ON c.station = s.station AND c.lineup IN ({placeholders})
        JOIN programs p ON p.program = s.program
        WHERE s.day >= ?
        GROUP BY p.program
        ORDER BY (MIN(s.day) >= ?) DESC, first_day, first_start
        """,
        (*lineups, cutoff, today),
    ).fetchall()

    out: dict[str, dict] = {}
    for program, raw, _first_day, _first_start in rows:
        if max_programs is not None and len(out) >= max_programs:
            break
        try:
            d = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            continue
        if not _artwork_flagged(d):
            continue
        persons = {
            str(m.get("personId")).strip()
            for m in (d.get("cast") or [])
            if str(m.get("personId") or "").strip().isdigit()
        }
        out[program] = {"details": d, "person_ids": persons,
                        "series_id": series_program_id(program)}
    return out


def fetch_image_indexes(
    client: SdClient, program_ids: list[str], batch_size: int, sleep_s: float
) -> dict[str, list[dict]]:
    """POST /metadata/programs/ → programID → [image element, …]."""
    out: dict[str, list[dict]] = {}
    for i in range(0, len(program_ids), batch_size):
        batch = program_ids[i : i + batch_size]
        body = json.dumps(batch).encode()
        req = client.request("POST", f"{API}/metadata/programs/", body)
        req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                resp = json.loads(r.read())
        except urllib.error.HTTPError as e:
            err_body = e.read()
            _raise_if_account_disabled(err_body)
            print(f"WARN: metadata batch @{i} failed HTTP {e.code}: {err_body[:200]!r}",
                  flush=True)
            time.sleep(sleep_s)
            continue
        except Exception as e:  # resilience: skip batch, keep going
            print(f"WARN: metadata batch @{i} failed: {e}", flush=True)
            time.sleep(sleep_s)
            continue
        if isinstance(resp, list):
            for element in resp:
                if not isinstance(element, dict):
                    continue
                pid = element.get("programID")
                data = element.get("data")
                if pid and isinstance(data, list):
                    out[pid] = data
        time.sleep(sleep_s)
    return out


def fetch_celebrity(client: SdClient, person_id: str) -> dict | None:
    req = client.request("GET", f"{API}/celebrity/{person_id}")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read()
            if r.status == 200:
                _raise_if_account_disabled(body)
                return json.loads(body)
    except urllib.error.HTTPError as e:
        _raise_if_account_disabled(e.read())
        print(f"WARN: celebrity {person_id} HTTP {e.code}", flush=True)
    except Exception as e:
        print(f"WARN: celebrity {person_id} failed: {e}", flush=True)
    return None


def download_image(client: SdClient, out_dir: Path, file_name: str, uri: str) -> bool:
    """GET /image/{uri} (token header; 303 → S3) → save to path. Returns ok.

    Only genuine image bytes are written: SD sometimes answers error
    envelopes (or HTML) with HTTP 200, and an error body saved as `.jpg`
    poisons the sidecar — the modal then serves it as a broken image
    (see tests/test_sd_fetch_artwork.py)."""
    req = client.request("GET", f"{API}/image/{uri}")
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            body = r.read()
    except urllib.error.HTTPError as e:
        err_body = e.read()
        _raise_if_account_disabled(err_body)
        if e.code != 404:
            print(f"WARN: image {uri} HTTP {e.code}", flush=True)
        return False
    except Exception as e:
        print(f"WARN: image {uri} failed: {e}", flush=True)
        return False
    if not body:
        return False
    if not _looks_like_image(body):
        # Some SD paths carry account errors on HTTP 200; classify the body
        # before giving up — a disabled account must abort the whole run.
        _raise_if_account_disabled(body)
        print(f"WARN: image {uri} is {body[:24]!r} — not image bytes, not saved",
              flush=True)
        return False
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / file_name).write_bytes(body)
    global IMAGES_DOWNLOADED
    IMAGES_DOWNLOADED += 1
    return True


def rank_images(
    entries: list[dict],
    aspect: str | None,
    preferred_tier: str | None = None,
) -> list[dict]:
    """Preference: wanted aspect > wanted tier > primary > Iconic > Banner;
    larger assets beat smaller ones."""

    def score(e: dict) -> int:
        s = 0
        if str(e.get("primary") or "").lower() == "true":
            s += 50
        cat = (e.get("category") or "").lower()
        if "iconic" in cat:
            s += 40
        elif "banner" in cat:
            s += 30
        try:
            s += min(int(e.get("width") or 0), int(e.get("height") or 0))
        except (TypeError, ValueError):
            pass
        if aspect and e.get("aspect") == aspect:
            s += 200
        if preferred_tier and str(e.get("tier") or "").lower() == preferred_tier:
            s += 400
        return s

    return sorted(entries, key=score, reverse=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--lineup", action="append", default=[],
                        help="restrict to one lineup (repeatable); default: all OTA lineups")
    parser.add_argument("--horizon-days", type=int, default=7,
                        help="consider airings from N days ago forward (default 7)")
    parser.add_argument("--aspect", choices=ASPECT_CHOICES, default=None,
                        help="prefer one aspect when several are available")
    parser.add_argument("--max-items-per-program", type=int, default=2,
                        help="artwork images kept per program (default 2)")
    parser.add_argument("--batch-size", type=int, default=500,
                        help="programIDs per metadata request (server max 500)")
    parser.add_argument("--sleep", type=float, default=0.3,
                        help="seconds between server requests (default 0.3)")
    parser.add_argument("--max-programs", type=int, default=None,
                        help="cap fetched programs (smoke-test / slow ramp)")
    parser.add_argument("--skip-cast", action="store_true",
                        help="skip the celebrity-headshot phase")
    parser.add_argument("--skip-image", action="store_true",
                        help="metadata-only pass: write indexes, no image bytes")
    parser.add_argument("--refresh", action="store_true",
                        help="re-download everything, ignoring cached files")
    parser.add_argument("--poster-only", action="store_true",
                        help="one image per programme and no cast/celebrity phase — "
                             "the grid's poster for the least of SD's daily image "
                             "budget (what the nightly cron runs)")
    args = parser.parse_args()
    if args.poster_only:
        args.max_items_per_program = min(args.max_items_per_program, 1)
        args.skip_cast = True

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    lineups = args.lineup or [
        r[0] for r in con.execute(
            "SELECT lineup FROM lineups WHERE lineup LIKE '%OTA%' ORDER BY lineup"
        )
    ] or [r[0] for r in con.execute("SELECT lineup FROM lineups ORDER BY lineup")]
    if not lineups:
        sys.exit("capture DB has no lineups — run tv_grab_zz_sdjson_sqlite first")
    print(f"lineups: {', '.join(lineups)}", flush=True)

    programs = collect_programs(con, lineups, args.horizon_days, args.max_programs)
    con.close()
    print(f"{len(programs)} program(s) flagged with artwork in horizon", flush=True)
    if not programs:
        return 0

    client = SdClient(args.db)
    client.ensure_token()

    out_dir = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    global STATUS_OUT
    STATUS_OUT = out_dir
    started = time.time()
    write_status(state="running", programs=len(programs))

    # Phase 1: program artwork.
    todo_ids: list[str] = []
    cached_indexes: dict[str, list[dict]] = {}
    for pid in programs:
        idx_path = out_dir / pid / "index.json"
        if idx_path.exists() and not args.refresh:
            try:
                rows = json.loads(idx_path.read_text())
                if isinstance(rows, list) and rows:
                    cached_indexes[pid] = rows
                    continue  # program already served; keep its index
            except Exception:
                pass
        todo_ids.append(pid)

    fetched = fetch_image_indexes(client, todo_ids, args.batch_size, args.sleep)
    print(f"metadata: {len(fetched)} index(es) fetched, {len(cached_indexes)} cached",
          flush=True)

    stats = {"indexed": 0, "downloaded": 0, "kept": 0, "missing": 0}
    # Merge: EP ids prefer episode-tier art, then fall back to their SH index.
    for pid, entry in programs.items():
        idx_dir = out_dir / pid
        idx_dir.mkdir(parents=True, exist_ok=True)
        walls: list[dict] = list(fetched.get(pid) or [])
        if entry["series_id"] and entry["series_id"] != pid:
            walls.extend(fetched.get(entry["series_id"]) or [])
            # Series art lands under the SH directory the same way, so the
            # title-page and episode-modal both resolve their id.
        # Episode ids want episode-tier art first (a live-action still beats
        # the series poster in the modal); series ids want Series tier.
        tier = "episode" if re.match(r"^EP\d{12}$", pid) else "series"
        selected = rank_images(walls, args.aspect, tier)[: max(0, args.max_items_per_program)]
        rows: list[dict] = []
        for e in selected:
            uri = e.get("uri") or ""
            if not uri:
                continue
            file_name = uri.rsplit("/", 1)[-1]
            if not file_name:
                continue
            target = idx_dir / file_name
            _prune_corrupt_cached(target)
            if target.exists() and target.is_file() and not args.refresh:
                stats["kept"] += 1
            elif not args.skip_image:
                if download_image(client, idx_dir, file_name, uri):
                    stats["downloaded"] += 1
                else:
                    continue  # no file, no index row
            else:
                continue
            rows.append({
                "file": file_name,
                "aspect": e.get("aspect"),
                "width": e.get("width"),
                "height": e.get("height"),
                "category": e.get("category"),
                "tier": e.get("tier"),
            })
        # Cached index rows ride along when nothing new was selected this run.
        if not rows and pid in cached_indexes:
            rows = cached_indexes[pid]
        (idx_dir / "index.json").write_text(json.dumps(rows, indent=1) + "\n")
        stats["indexed"] += 1
        # One SH file may be referenced by many EPs; ensure it materializes.
        if entry["series_id"] and entry["series_id"] != pid:
            sh_dir = out_dir / entry["series_id"]
            sh_rows: list[dict] = []
            for e in rank_images(fetched.get(entry["series_id"]) or [],
                                 args.aspect)[: max(0, args.max_items_per_program)]:
                uri = e.get("uri") or ""
                if not uri:
                    continue
                file_name = uri.rsplit("/", 1)[-1]
                if not file_name:
                    continue
                target = sh_dir / file_name
                _prune_corrupt_cached(target)
                if target.exists() and target.is_file() and not args.refresh:
                    sh_rows.append({"file": file_name, "aspect": e.get("aspect"),
                                    "width": e.get("width"), "height": e.get("height"),
                                    "category": e.get("category"), "tier": e.get("tier")})
                    stats["kept"] += 1
                    continue
                if args.skip_image:
                    continue
                if download_image(client, sh_dir, file_name, uri):
                    sh_rows.append({"file": file_name, "aspect": e.get("aspect"),
                                    "width": e.get("width"), "height": e.get("height"),
                                    "category": e.get("category"), "tier": e.get("tier")})
                    stats["downloaded"] += 1
            sh_dir.mkdir(parents=True, exist_ok=True)
            if sh_rows:
                (sh_dir / "index.json").write_text(json.dumps(sh_rows, indent=1) + "\n")

    # Dedupe after loop: stats["indexed"] stamped once per EP id.
    print(f"artwork: {stats['indexed']} indexed / {stats['downloaded']} downloaded"
          f" / {stats['kept']} reused", flush=True)

    # Phase 3: celebrity records (bio + non-headshot images). The capture's
    # cast list only names people; the celebrity API record carries character
    # context, birthplace, bio and additional image categories (fan art,
    # character art) the modal's people cards render. Written under
    # SD-artwork/celebrity/<personId>/ so it is keyed independently of which
    # program mentioned the person (an actor crossing two shows gets ONE
    # record). info.json is always refreshed (bio edits); images are kept.
    if not args.skip_cast:
        celeb_root = out_dir / "celebrity"
        all_persons: set[str] = set()
        for entry in programs.values():
            all_persons.update(entry["person_ids"])
        celeb_done = celeb_missed = 0
        for person_id in sorted(all_persons):
            celeb_dir = celeb_root / person_id
            info_path = celeb_dir / "info.json"
            if info_path.exists() and not args.refresh:
                celeb_done += 1
                continue
            celeb = fetch_celebrity(client, person_id)
            if not celeb:
                celeb_missed += 1
                time.sleep(args.sleep)
                continue
            celeb_dir.mkdir(parents=True, exist_ok=True)
            # The full record is what the shell picks apart; keep it whole so
            # new API fields surface without re-fetching everything.
            info_path.write_text(json.dumps(celeb, indent=1) + "\n")
            for img in celeb.get("images") or []:
                uri = img.get("uri") or ""
                if not uri:
                    continue
                file_name = uri.rsplit("/", 1)[-1]
                if not file_name:
                    continue
                target = celeb_dir / file_name
                _prune_corrupt_cached(target)
                if target.exists() and target.is_file() and not args.refresh:
                    continue
                if not args.skip_image:
                    download_image(client, celeb_dir, file_name, uri)
                    time.sleep(args.sleep)
            celeb_done += 1
        print(f"celebrity: {celeb_done} record(s), {celeb_missed} missed", flush=True)

    # Phase 2: celebrity headshots (under each program's cast/ dir).
    if not args.skip_cast:
        person_map: dict[str, set[str]] = {}
        for pid, entry in programs.items():
            key = entry["series_id"] or pid
            person_map.setdefault(key, set()).update(entry["person_ids"])
        done = failed = 0
        for sh_id, persons in sorted(person_map.items()):
            if not persons:
                continue
            cast_dir = out_dir / sh_id / "cast"
            for person_id in sorted(persons):
                target = cast_dir / f"{person_id}.jpg"
                _prune_corrupt_cached(target)
                if target.exists() and target.is_file() and not args.refresh:
                    done += 1
                    continue
                celeb = fetch_celebrity(client, person_id)
                if not celeb:
                    failed += 1
                    time.sleep(args.sleep)
                    continue
                headshots = [
                    i for i in (celeb.get("images") or [])
                    if "headshot" in (i.get("category") or "").lower()
                ]
                best = max(
                    headshots,
                    key=lambda i: min(int(i.get("width") or 0), int(i.get("height") or 0)),
                ) if headshots else None
                uri = (best or {}).get("uri")
                if uri and download_image(client, cast_dir, f"{person_id}.jpg", uri):
                    done += 1
                else:
                    failed += 1
                time.sleep(args.sleep)
        print(f"cast: {done} headshot(s) available, {failed} missed", flush=True)

    write_status(state="done", programs=len(programs), indexed=stats["indexed"],
                 downloaded=stats["downloaded"], kept=stats["kept"],
                 seconds=round(time.time() - started))
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except SdAccountDisabled as exc:
        # Stop quietly: every further request deepens the SD image ban.
        print(f"ABORT: Schedules Direct account disabled for image requests: {exc}",
              file=sys.stderr, flush=True)
        print(f"ABORT: stopped after {IMAGES_DOWNLOADED} image(s) this run — the "
              "next run resumes where this one stopped", file=sys.stderr, flush=True)
        write_status(state="aborted", reason=str(exc))
        code = 2
    raise SystemExit(code)
