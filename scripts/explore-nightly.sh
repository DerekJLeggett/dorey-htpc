#!/usr/bin/env bash
# Nightly exploratory crawl + accessibility and regression diff against the box.
#
#   ./scripts/explore-nightly.sh                 # media-box, every declared route
#   THEDOREY_APP_URL=http://other:8780 ./scripts/explore-nightly.sh
#
# Both themes run: the crawl forces light, then dark (`EXPLORE_THEME`), and
# measures axe on every declared route in each theme. Snapshots for a theme live
# in `frontend/explore-out/<host>-<theme>/`, so the two histories never diff
# against each other.
#
# Exits non-zero when something REGRESSED (a new serious axe rule, a new console
# error, a route that got materially slower, or a crawl that failed), so a
# scheduler or CI can surface it. Snapshots and `regressions.md` live in
# `frontend/explore-out/` (gitignored: a record of one box over time, not
# source).
#
# Scheduling:
#   # Linux / macOS
#   0 4 * * * cd /path/to/repo && ./scripts/explore-nightly.sh >> /tmp/explore.log 2>&1
#   # Windows (run once, in an elevated prompt, replacing the path)
#   schtasks /CREATE /SC DAILY /ST 04:00 /TN "the-dorey explore" \
#     /TR "C:\Program Files\Git\bin\bash.exe C:\path\to\repo\scripts\explore-nightly.sh"
set -uo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root/frontend" || exit 1

target="${THEDOREY_APP_URL:-http://media-box:8780}"
failed=0
for theme in light dark; do
  echo "[explore] $(date -u '+%Y-%m-%d %H:%M UTC') crawling ${target} (${theme} theme)"
  if ! EXPLORE_THEME="$theme" node e2e/explore/crawl.mjs; then
    echo "[explore] ${theme}: crawl failed — the box may be down or the crawl found a failure"
    failed=1
    continue
  fi

  status=0
  EXPLORE_THEME="$theme" node e2e/explore/history.mjs || status=$?
  if [ "$status" -eq 1 ]; then
    echo "[explore] ${theme}: regressions found — see explore-out/*-${theme}/regressions.md"
    failed=1
  elif [ "$status" -ne 0 ]; then
    echo "[explore] ${theme}: history check failed (exit ${status})"
    failed=1
  else
    echo "[explore] ${theme}: no regressions"
  fi
done
exit "$failed"
