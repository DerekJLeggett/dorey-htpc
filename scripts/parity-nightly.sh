#!/usr/bin/env bash
# Nightly live-app parity gate against the bench box — ship nothing.
#
#   ./scripts/parity-nightly.sh
#   THEDOREY_DEPLOY_HOST=bench2 ./scripts/parity-nightly.sh
#   THEDOREY_DEPLOY_PACKAGE=server ./scripts/parity-nightly.sh
#
# Runs `scripts/deploy-headless.sh --parity-only` against whatever the box
# serves NOW. It builds nothing, installs nothing and restarts nothing.
#
# Each run's log is kept in `parity-out/<stamp>.log`; the failing tests are
# stored in `parity-out/history/<stamp>.json`, and `parity-out/regressions.md`
# names only what is NEW since the previous run (the same diff rule the crawl
# and the lineup sweep use). The first run is the baseline and names nothing as
# a regression. `scripts/regression-issues.mjs` then files one issue per new
# failure and refreshes the dashboard when a token is set.
#
# The machine that runs this needs `frontend/node_modules`, Playwright's
# Chromium, and a reachable box. The default stale-bundle check fails when the
# checkout is ahead of the installed build; deploy first, or set
# THEDOREY_PARITY_STALE=warn if the checkout is known to be ahead.
#
# Scheduling: install parity-nightly.service + parity-nightly.timer (03:30
# local, every night), or use cron:
#   30 3 * * * cd ~/git/rss && ./scripts/parity-nightly.sh >> ~/parity-nightly.log 2>&1
#
# Exit codes: 0 nothing new failed, 1 a test newly failed, 2 the gate could not
# run (box down, no node_modules, stale bundle).
set -uo pipefail

cd "$(dirname "$0")/.."

OUT="${PARITY_OUT:-parity-out}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
mkdir -p "$OUT/history"
LOG="$OUT/$STAMP.log"

echo "[parity-nightly] $STAMP gate against ${THEDOREY_DEPLOY_HOST:-media-box} (package: ${THEDOREY_DEPLOY_PACKAGE:-desktop})"
# `bash`, not `./`: the repo is checked out on Windows too, where a shell
# script can come back without its exec bit and `./scripts/...` is "Permission
# denied" rather than a gate run.
bash ./scripts/deploy-headless.sh --parity-only >"$LOG" 2>&1
rc=$?
cat "$LOG"
if [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then
  echo "[parity-nightly] the gate could not run (exit $rc) — nothing recorded; see $LOG"
  exit 2
fi

python3 - "$LOG" "$OUT" "$STAMP" "$rc" <<'PY'
import glob, json, os, re, sys

log_path, out_dir, stamp, rc = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
text = open(log_path, encoding='utf-8', errors='replace').read()
failures = []
for line in text.splitlines():
    match = re.match(r'^\s*\d+\)\s+\[[^\]]+\]\s+›\s+(.+?)\s*$', line)
    if match:
        failures.append(match.group(1).strip())
    elif re.match(r'^\[parity\] FAILED\b', line):
        failures.append(line.strip())
if rc != 0 and not failures:
    failures.append('[parity] gate exited %d (see log)' % rc)
now = sorted(set(failures))

history_dir = os.path.join(out_dir, 'history')
snapshot = os.path.join(history_dir, stamp + '.json')
previous = None
for path in reversed(sorted(glob.glob(os.path.join(history_dir, '*.json')))):
    if path == snapshot:
        continue
    try:
        previous = json.load(open(path, encoding='utf-8'))
    except Exception:
        continue
    break

first = previous is None
prev_keys = set(previous or {})
newly = sorted(k for k in now if k not in prev_keys) if not first else []
fixed = sorted(k for k in prev_keys if k not in now)

json.dump({k: True for k in now}, open(snapshot, 'w', encoding='utf-8'), indent=1, sort_keys=True)

host = os.environ.get('THEDOREY_DEPLOY_HOST', 'media-box')
lines = ['# Parity gate regressions — %s' % stamp, '',
         '%d failure(s) in this run against %s.' % (len(now), host), '']
if first:
    lines.append('First snapshot: it is the baseline, so nothing is a regression yet.')
    if now:
        lines += ['', '## carried parity failure (%d)' % len(now), ''] + \
                 ['- `%s` — failed on the first snapshot' % k for k in now]
else:
    if newly:
        lines += ['## parity failure (%d)' % len(newly), ''] + \
                 ['- `%s` — failed now, did not fail in the previous run' % k for k in newly]
    if fixed:
        lines += ['', '## back to passing (%d)' % len(fixed), ''] + ['- `%s`' % k for k in fixed]
    if not newly:
        lines.append('Nothing new failed since the previous run.')
open(os.path.join(out_dir, 'regressions.md'), 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
print('\n'.join(lines))
sys.exit(1 if newly else 0)
PY
status=$?

if [ "$status" -eq 1 ]; then
  echo "[parity-nightly] NEW failure(s) — see $OUT/regressions.md"
else
  echo "[parity-nightly] nothing new failed"
fi

# File issues / refresh the dashboard. A missing token is a dry run, not an error.
if command -v node >/dev/null 2>&1; then
  node scripts/regression-issues.mjs || echo "[parity-nightly] issue filing failed (see above)" >&2
fi

exit "$status"
