#!/usr/bin/env bash
# Nightly exploratory crawl + regression diff against the box.
#
#   ./scripts/explore-nightly.sh                 # media-box, every declared route
#   THEDOREY_APP_URL=http://other:8780 ./scripts/explore-nightly.sh
#
# Exits non-zero when something REGRESSED (a new serious axe rule, a new console
# error, a route that got materially slower), so a scheduler or CI can surface
# it. Snapshots and `regressions.md` live in `frontend/explore-out/<host>/`
# (gitignored: a record of one box over time, not source).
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

echo "[explore] $(date -u '+%Y-%m-%d %H:%M UTC') crawling ${THEDOREY_APP_URL:-http://media-box:8780}"
node e2e/explore/crawl.mjs || { echo '[explore] crawl failed — the box may be down'; exit 2; }

node e2e/explore/history.mjs
status=$?
if [ "$status" -eq 1 ]; then
  echo '[explore] regressions found — see explore-out/*/regressions.md'
else
  echo '[explore] no regressions'
fi
exit "$status"
