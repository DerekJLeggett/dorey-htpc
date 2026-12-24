#!/usr/bin/env bash
# Weekly My-Lineup playback sweep, run as a DIFF.
#
# A station that has gone dead is not news the next morning: it reads exactly
# like one that was always like that. So this keeps the previous verdicts and
# reports only what CHANGED — a channel that had picture and sound last week and
# does not today, and one that came back.
#
# It drives the LIVE app (the sweep needs the shell's own transcode and the
# gateway's proxy), so it runs where the box is reachable — the cron/schtasks
# wrapper the same way scripts/explore-nightly.sh does:
#
#   0 5 * * 1  cd ~/git/rss && nice -n 10 ./scripts/lineup-nightly.sh \
#                >> ~/lineup-nightly.log 2>&1
#
# Exit codes: 0 nothing regressed, 1 a station newly failed, 2 the box is down
# (a dead host is retried, never recorded as a clean night).
set -uo pipefail

# Run from the repo root whatever the caller's cwd: the sweep happens inside
# frontend/, so a script started from there (a person, or a unit with no
# WorkingDirectory) resolved $OUT under frontend/ and then failed its own
# `cd frontend` — "the sweep wrote no report" over a sweep that never started
# (bench 2026-12-01).
cd "$(dirname "${BASH_SOURCE[0]}")/.."

HOST="${THEDOREY_APP_URL:-http://media-box:8780}"
OUT="${LINEUP_OUT:-lineup-out}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
REPORT="frontend/test-results/lineup-playback/report.json"
mkdir -p "$OUT"
# ABSOLUTE, because the sweep runs from frontend/: a relative $OUT would resolve
# from there, and an absolute one landed at `..//tmp/...` (bench 2026-11-18) and
# died on a redirect into a directory that does not exist.
OUT="$(cd "$OUT" && pwd)"
HIST="$OUT/history"
mkdir -p "$HIST"

if ! curl -sf -m 10 -o /dev/null "$HOST/"; then
  echo "[lineup] $HOST is not answering — nothing measured, nothing recorded"
  exit 2
fi

echo "[lineup] $STAMP sweep against $HOST"
( cd frontend && THEDOREY_APP_URL="$HOST" npx playwright test \
    --config playwright.lineup.config.ts --project=chromium lineup-playback \
    > "$OUT/$STAMP.log" 2>&1 )
swept=$?
if [ ! -f "$REPORT" ]; then
  echo "[lineup] the sweep wrote no report (exit $swept) — see $OUT/$STAMP.log"
  exit 2
fi

# A SUBSET run is a measurement, never a baseline. `LINEUP_PLAY_LIMIT` and
# `LINEUP_PLAY_ONLY` exist for benches, and recording one as history makes every
# station the run did not reach read as "no longer in the lineup" on the next
# night's diff — the same rule the explore crawler applies to a partial crawl.
SUBSET=""
if [ -n "${LINEUP_PLAY_ONLY:-}" ]; then
  SUBSET="LINEUP_PLAY_ONLY=$LINEUP_PLAY_ONLY"
fi
if [ -n "${LINEUP_PLAY_LIMIT:-}" ] && [ "${LINEUP_PLAY_LIMIT}" != "0" ]; then
  SUBSET="${SUBSET:+$SUBSET }LINEUP_PLAY_LIMIT=$LINEUP_PLAY_LIMIT"
fi
if [ -n "$SUBSET" ]; then
  echo "[lineup] subset run ($SUBSET) — measured, NOT recorded: a partial snapshot would make every station it did not reach read as gone"
  python3 - "$REPORT" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1], encoding='utf-8'))
rows = rows if isinstance(rows, list) else rows.get('stations', [])
for row in rows:
    print('  %-8s %s #%s' % ((row.get('verdict') or '?').lower(), row.get('name'), row.get('index')))
PY
  exit "$swept"
fi

cp "$REPORT" "$HIST/$STAMP.json"
python3 - "$HIST/$STAMP.json" "$OUT" "$STAMP" <<'PY'
import glob, json, os, re, sys

snapshot, out_dir, stamp = sys.argv[1:4]
rows = json.load(open(snapshot, encoding='utf-8'))
rows = rows if isinstance(rows, list) else rows.get('stations', [])

def verdicts(rows):
    # Station NAME is the identity a reader recognises; the index disambiguates
    # two feeds of one brand without inventing a key.
    out = {}
    for row in rows:
        name = (row.get('name') or '').strip()
        if not name:
            continue
        key = '%s #%s' % (name, row.get('index'))
        out[key] = (row.get('verdict') or '?').lower()
    return out

now = verdicts(rows)
# Compare real paths: the snapshot argument and the glob can spell the same
# file differently on Windows (drive letter, separators), and a mismatch made
# the first sweep treat itself as the previous one.
snapshot_real = os.path.realpath(snapshot)
others = sorted(p for p in glob.glob(os.path.join(out_dir, 'history', '*.json'))
                if os.path.realpath(p) != snapshot_real)
for path in reversed(others):
    try:
        prev_rows = json.load(open(path, encoding='utf-8'))
    except Exception:
        continue
    prev_rows = prev_rows if isinstance(prev_rows, list) else prev_rows.get('stations', [])
    previous = verdicts(prev_rows)
    break

previous = previous if others else None

counts = {}
for verdict in now.values():
    counts[verdict] = counts.get(verdict, 0) + 1
summary = ', '.join('%d %s' % (n, k) for k, n in sorted(counts.items()))

lines = ['# My Lineup sweep — %s' % stamp, '',
         '%d station(s): %s' % (len(now), summary or 'nothing played'), '']

# The first snapshot is the BASELINE: it says what is dead so a reader knows,
# and nothing in it is a regression. It is not a reason to stop early either —
# the trend below is written on every full run, so a fresh directory gets one
# from the first night instead of starting to speak on the second.
first = previous is None
if first:
    previous = {}
    lines.append('First snapshot: it is the baseline, so nothing is a regression yet.')
    dead = sorted(k for k, v in now.items() if v != 'ok')
    if dead:
        lines += ['', '## dead from the start'] + ['- %s (%s)' % (k, now[k]) for k in dead]

newly_dead = sorted(k for k in now if now[k] != 'ok' and previous.get(k, 'ok') == 'ok')
recovered = sorted(k for k in now if now[k] == 'ok' and k in previous and previous[k] != 'ok')
gone = sorted(k for k in previous if k not in now)

if newly_dead and not first:
    lines += ['## NEW failure(s)'] + ['- %s — %s (was %s)' % (k, now[k], previous.get(k, 'ok'))
                                      for k in newly_dead]
if recovered:
    lines += ['', '## back on air'] + ['- %s (was %s)' % (k, previous[k]) for k in recovered]
if gone:
    lines += ['', '## no longer in the lineup'] + ['- %s' % k for k in gone]
if not first and not (newly_dead or recovered or gone):
    lines += ['Nothing changed since the previous snapshot.']

# Week over week: the diff above is one night against the last one, and a
# station dead for a month reads exactly like one that died last night. The
# history directory holds every snapshot, so the shape of the run is a thing
# this can say and a person cannot: how long a station has been down, whether it
# has EVER played, and which ones flap. Only stations this run saw are judged,
# because one that left the lineup is already named above.
history = sorted(glob.glob(os.path.join(out_dir, 'history', '*.json')))
run_stamps = [os.path.basename(path)[:-5] for path in history]
series = {}
for path in history:
    try:
        rows = json.load(open(path, encoding='utf-8'))
    except Exception:
        continue
    rows = rows if isinstance(rows, list) else rows.get('stations', [])
    for key, verdict in verdicts(rows).items():
        series.setdefault(key, []).append(verdict)

long_down = []
never_ok = []
flapping = []
for key in sorted(now):
    runs = series.get(key, [])
    streak = 0
    for verdict in reversed(runs):
        if verdict == 'ok':
            break
        streak += 1
    if streak >= 2:
        since = run_stamps[len(run_stamps) - streak] if len(run_stamps) >= streak else '?'
        long_down.append('- %s — %s for %d sweeps running (since %s)'
                         % (key, now[key], streak, since))
    if runs and all(verdict != 'ok' for verdict in runs) and len(runs) >= 3:
        never_ok.append('- %s — never played in %d sweeps (now %s)' % (key, len(runs), now[key]))
    # FLAPPING means it came back at least once and went again: a station that
    # has only just died is a NEW failure (named above), not a flapper, and
    # calling it one adds a second line about the same night.
    recent = runs[-4:]
    died = any(recent[i] != 'ok' and recent[i - 1] == 'ok' for i in range(1, len(recent)))
    returned = any(recent[i] == 'ok' and recent[i - 1] != 'ok' for i in range(1, len(recent)))
    if len(recent) == 4 and died and returned and streak < 2:
        flapping.append('- %s — %s' % (key, ' → '.join(recent)))

trend = ['## trend (%d sweep(s) on record)' % len(history)]
if long_down:
    trend += ['', '### down more than one sweep'] + long_down
if never_ok:
    trend += ['', '### never on air'] + never_ok
if flapping:
    trend += ['', '### flapping'] + flapping
if not (long_down or never_ok or flapping):
    trend += ['', 'Every station this sweep saw has played at some point and none '
                   'is mid-run: nothing to say beyond the diff above.']
lines += [''] + trend
open(os.path.join(out_dir, 'trends.md'), 'w', encoding='utf-8').write('\n'.join(trend) + '\n')

json.dump(now, open(os.path.join(out_dir, 'latest.json'), 'w', encoding='utf-8'),
          indent=1, sort_keys=True)
open(os.path.join(out_dir, 'regressions.md'), 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
print('\n'.join(lines))
sys.exit(1 if (newly_dead and not first) else 0)
PY

status=$?
if [ "$status" -eq 1 ]; then
  echo "[lineup] a station that played last time no longer does — see $OUT/regressions.md"
fi
exit "$status"
