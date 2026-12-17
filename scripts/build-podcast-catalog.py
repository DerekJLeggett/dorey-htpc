#!/usr/bin/env python3
"""Builds the self-contained podcast discovery catalog shipped in the app.

Source data comes from the public Podcast Index datasets
(https://podcastindex.org/datasets), which are free to mirror:

  * recommendations.json  - shows recommended via <podcast:podroll> tags,
                            ranked by how often they are recommended.
  * podcastindex_feeds.db - the weekly SQLite dump of every feed the index
                            polls (title, URL, artwork, description,
                            language, categories, episode count, ...).

The recommendations list is the curation signal (4.7M feeds is far too many
to bundle, and the dump's popularityScore is only a 0-9 bucket). We keep a
recommended show when it received at least `--min-popularity` recommendations
(default 2), is still alive, is not a duplicate, and has a usable feed URL.

Output shape matches resources/rss-catalog.json.gz so `rss_catalog.rs` can
merge both snapshots. Feed ids are offset into their own range so they never
collide with the curated RSS catalog, and categories get ids in a 10000+
range.

Usage:
  python scripts/build-podcast-catalog.py
  python scripts/build-podcast-catalog.py --db /tmp/podcastindex_feeds.db \
      --recommendations /tmp/recommendations.json
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import re
import sqlite3
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

RECS_URL = "https://public.podcastindex.org/recommendations.json"
DB_URL = "https://public.podcastindex.org/podcastindex_feeds.db.tgz"
USER_AGENT = "thedorey-desktop podcast-catalog-builder (https://thedorey.com)"

DEFAULT_OUT = Path(__file__).resolve().parent.parent / "frontend/src-tauri/resources/podcast-catalog.json.gz"

# Podcast Index feed ids are sequential; shift them into their own id space so
# the merged catalog's ids stay unique next to the curated RSS feeds (1..N).
FEED_ID_OFFSET = 1_000_000_000
CATEGORY_ID_BASE = 10_001

MAX_DESCRIPTION = 240

# Enclosure extensions that mean the show publishes video episodes. The
# weekly dump's `contentType` is the FEED's HTTP type (RSS/XML), not the
# episode media type, so the newest enclosure URL is the usable signal.
VIDEO_EXTENSIONS = {".mp4", ".m4v", ".mov", ".webm"}

# Apple's category slugs, with the handful of legacy subcategory slugs folded
# into their parent so we don't ship one-show pills.
CATEGORY_NAMES = {
    "arts": "Arts",
    "business": "Business",
    "comedy": "Comedy",
    "education": "Education",
    "fiction": "Fiction",
    "games": "Games",
    "government": "Government",
    "health": "Health & Fitness",
    "history": "History",
    "kids": "Kids & Family",
    "leisure": "Leisure",
    "music": "Music",
    "news": "News",
    "religion": "Religion & Spirituality",
    "science": "Science",
    "society": "Society & Culture",
    "sports": "Sports",
    "technology": "Technology",
    "true crime": "True Crime",
    "tv": "TV & Film",
}
CATEGORY_ALIASES = {
    "christianity": "religion",
    "performing": "arts",
    "drama": "arts",
    "soccer": "sports",
    "language": "education",
}

TAG_RE = re.compile(r"<[^>]+>")


def category_name(slug: str) -> str:
    slug = CATEGORY_ALIASES.get(slug, slug)
    return CATEGORY_NAMES.get(slug) or slug.replace("-", " ").title()


def clean_text(value) -> str:
    """Plain text for a card: entities decoded, tags stripped, no mojibake."""
    text = html.unescape(str(value or ""))
    text = TAG_RE.sub(" ", text)
    text = text.replace("\ufffd", "'").replace("\xa0", " ")
    return " ".join(text.split())


def media_kind(category_slug: str, enclosure_url: str) -> str:
    """Bucketed media type for the podcast browser's Type filter.

    Video wins over music (a music video show is still video), then the
    Music category marks music-only shows, everything else is audio.
    """
    suffix = Path(urlsplit(enclosure_url or "").path).suffix.lower()
    if suffix in VIDEO_EXTENSIONS:
        return "video"
    if category_name(category_slug).lower() == "music":
        return "music"
    return "audio"


def truncate(text: str, limit: int = MAX_DESCRIPTION) -> str:
    if len(text) <= limit:
        return text
    cut = text[: limit - 1]
    space = cut.rfind(" ")
    if space > limit // 2:
        cut = cut[:space]
    return cut.rstrip(" ,.;:-") + "…"


def download(url: str, dest: Path) -> Path:
    if dest.exists() and dest.stat().st_size > 0:
        print(f"  using cached {dest} ({dest.stat().st_size / 1e6:.0f} MB)")
        return dest
    print(f"  downloading {url}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=120) as res, partial.open("wb") as out:
        total = int(res.headers.get("Content-Length") or 0)
        done = 0
        while True:
            chunk = res.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            if total:
                pct = done * 100 // total
                if pct // 10 != (done - len(chunk)) * 100 // total // 10:
                    print(f"    {pct}% ({done / 1e6:.0f}/{total / 1e6:.0f} MB)")
    partial.replace(dest)
    return dest


def load_database(tgz: Path, cache_dir: Path) -> Path:
    db = cache_dir / "podcastindex_feeds.db"
    if db.exists() and db.stat().st_size > 0:
        print(f"  using extracted {db} ({db.stat().st_size / 1e6:.0f} MB)")
        return db
    print(f"  extracting {tgz.name}")
    with tarfile.open(tgz, "r:gz") as tar:
        member = next((m for m in tar.getmembers() if m.name.endswith(".db")), None)
        if member is None:
            raise SystemExit(f"{tgz} contains no .db member")
        src = tar.extractfile(member)
        if src is None:
            raise SystemExit(f"cannot read {member.name} from {tgz}")
        tmp = cache_dir / (db.name + ".part")
        with src, tmp.open("wb") as out:
            while True:
                chunk = src.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
        tmp.replace(db)
    return db


def iso_utc(ts) -> str | None:
    try:
        ts = int(ts or 0)
    except (TypeError, ValueError):
        return None
    if ts <= 0:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def build(db_path: Path, recs_path: Path, min_popularity: int) -> dict:
    recs = [
        r
        for r in json.loads(recs_path.read_text(encoding="utf-8"))
        if int(r.get("popularity") or 0) >= min_popularity and int(r.get("feedId") or 0) > 0
    ]
    recs.sort(key=lambda r: (-int(r.get("popularity") or 0), int(r["feedId"])))
    print(f"  {len(recs)} recommendations with popularity >= {min_popularity}")

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows: dict[int, tuple] = {}
        ids = [int(r["feedId"]) for r in recs]
        for start in range(0, len(ids), 900):
            chunk = ids[start : start + 900]
            marks = ",".join("?" * len(chunk))
            query = (
                "select id, url, link, title, imageUrl, description, language, category1, "
                "episodeCount, newestItemPubdate, dead, duplicateOf, itunesAuthor, "
                "explicit, newestEnclosureUrl "
                f"from podcasts where id in ({marks})"
            )
            for row in conn.execute(query, chunk):
                rows[int(row[0])] = row
    finally:
        conn.close()
    print(f"  {len(rows)} matched rows in the feeds database")

    used_categories: set[str] = set()
    feeds = []
    for rec in recs:
        row = rows.get(int(rec["feedId"]))
        if row is None:
            continue
        (feed_id, url, link, title, image, description, language, category1,
         episodes, newest, dead, duplicate_of, author, explicit, newest_url) = row
        if (dead or 0) != 0 or (duplicate_of or "") not in ("", None):
            continue
        feed_url = clean_text(url) or clean_text(rec.get("url"))
        if not feed_url.lower().startswith(("http://", "https://")):
            continue
        feed_title = clean_text(title) or clean_text(rec.get("title"))
        if not feed_title:
            continue
        slug = clean_text(category1).lower()
        if not slug:
            continue
        name = category_name(slug)
        used_categories.add(name)
        feeds.append(
            {
                "id": FEED_ID_OFFSET + int(feed_id),
                "feedUrl": feed_url,
                "siteUrl": clean_text(link) or None,
                "feedTitle": feed_title[:200],
                "feedDescription": truncate(clean_text(description)) or None,
                "logoUrl": clean_text(image) or clean_text(rec.get("image")) or None,
                "categoryId": None,  # assigned after the id list is known
                "categoryName": name,
                "fetchStatus": "success",
                "corsStatus": None,
                "feedLanguage": clean_text(language) or None,
                "itunesAuthor": clean_text(author) or None,
                "explicit": 1 if explicit else 0,
                "medium": media_kind(slug, clean_text(newest_url)),
                "feedGenerator": None,
                "feedItemCount": int(episodes or 0),
                "lastFetched": iso_utc(newest),
                "lastError": None,
                "kind": "podcast",
                "popularity": int(rec.get("popularity") or 0),
            }
        )

    # Ids follow the sorted display names, so adding a category cannot
    # renumber the ones already shipped.
    category_ids = {
        name: CATEGORY_ID_BASE + idx
        for idx, name in enumerate(sorted(used_categories, key=str.casefold))
    }
    for feed in feeds:
        feed["categoryId"] = category_ids[feed.pop("categoryName")]

    feeds.sort(
        key=lambda f: (-f["popularity"], f["feedTitle"].casefold(), f["feedUrl"])
    )
    categories = [
        {"id": cid, "name": name} for name, cid in category_ids.items()
    ]
    return {
        "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": f"{RECS_URL} + {DB_URL}",
        "categories": categories,
        "feeds": feeds,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", type=Path, help="podcastindex_feeds.db (downloads the weekly dump if omitted)")
    parser.add_argument("--recommendations", type=Path, help="recommendations.json (downloaded if omitted)")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--min-popularity", type=int, default=2)
    parser.add_argument("--cache-dir", type=Path, default=Path(tempfile.gettempdir()) / "thedorey-podcastindex")
    args = parser.parse_args()

    cache_dir = args.cache_dir
    cache_dir.mkdir(parents=True, exist_ok=True)

    recs_path = args.recommendations or download(RECS_URL, cache_dir / "recommendations.json")
    if args.db:
        db_path = args.db
    else:
        tgz = download(DB_URL, cache_dir / "podcastindex_feeds.db.tgz")
        db_path = load_database(tgz, cache_dir)

    print("Building podcast catalog …")
    snapshot = build(db_path, recs_path, args.min_popularity)

    raw = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    gz = gzip.compress(raw, 9)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes(gz)

    print(
        f"Wrote {args.out}\n  feeds={len(snapshot['feeds'])} "
        f"categories={len(snapshot['categories'])} "
        f"raw={len(raw) / 1024:.0f}KB gz={len(gz) / 1024:.0f}KB"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
