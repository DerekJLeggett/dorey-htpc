#!/usr/bin/env bash
# Weekly full live check: the whole live app suite on the host's own gateway,
# plus the two My-Lineup specs the deploy gate excludes.
#
# What the deploy gate does NOT cover, and what this run adds:
#   * The deploy gate drives the box over its LAN IP, where three
#     gateway-proxy cases skip because their test upstreams listen on the
#     runner's own loopback. Here the default URL is 127.0.0.1 on the box, so
#     those upstreams are reachable and the cases run.
#   * The long drive cases skip when the renderer is starved of frames or the
#     fps floor is not met. This run uses one worker, turns video off and sets
#     THEDOREY_PURSUIT_BENCH=1, so it measures on a quiet page instead of the
#     deploy's shared one.
#   * The lineup specs (playback sweep and paused-station hold) are excluded
#     from the deploy gate. THEDOREY_REMOTE_LINEUP=1 adds the remote config's
#     `lineup` project, so ONE Playwright invocation runs both the app suite
#     and the lineup specs (the lineup project plays one channel at a time).
#
# Anything that still skips (missing host data or credentials, or the opposite
# machine state) is listed with its skip reason in skipped.md on every run, and
# against the previous run so a NEW skip is visible. Skips do not fail the run;
# failures do.
#
# Exit codes: 0 no test failed, 1 a test failed, 2 the box or the run could not
# produce a report.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

URL="${THEDOREY_APP_URL:-http://127.0.0.1:8780}"
URL="${URL%/}"
OUT="${FULL_LIVE_OUT:-live-full-out}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
LOG="$OUT/$STAMP.log"
REPORT="$OUT/$STAMP.json"
SKIP_SNAPSHOT="$OUT/skipped-$STAMP.json"

if ! curl -sf -m 10 -o /dev/null "$URL/"; then
  echo "[full-live] $URL is not answering — nothing measured, nothing recorded"
  exit 2
fi

echo "[full-live] $STAMP: full live suite + lineup specs against $URL"

# A headless box that produces no animation frames makes every click time out
# on Playwright's stability check; run headed under Xvfb when that is the case.
run_prefix=()
if ! ( cd frontend && node scripts/browser-frame-check.mjs ) >/dev/null 2>&1; then
  if command -v xvfb-run >/dev/null 2>&1; then
    echo "[full-live] no animation frames headless — running headed under xvfb-run"
    export THEDOREY_E2E_HEADED=1
    run_prefix=(xvfb-run -a)
  fi
fi

export THEDOREY_APP_URL="$URL"
export THEDOREY_REMOTE_LINEUP=1
export THEDOREY_PURSUIT_BENCH=1
export PW_WORKERS="${PW_WORKERS:-1}"
export PW_VIDEO="${PW_VIDEO:-off}"
export THEDOREY_JSON_REPORT="$REPORT"
export LINEUP_REPORT="${LINEUP_REPORT:-$OUT/$STAMP-lineup.json}"

( cd frontend && ${run_prefix[@]+"${run_prefix[@]}"} npx --no-install playwright test \
    --config=playwright.remote.config.ts \
    --project=chromium --project=lineup \
    ) >"$LOG" 2>&1
rc=$?

if [ ! -f "$REPORT" ]; then
  echo "[full-live] the run wrote no JSON report (exit $rc) — see $LOG"
  tail -n 20 "$LOG" 2>/dev/null || true
  exit 2
fi

python3 - "$REPORT" "$SKIP_SNAPSHOT" "$OUT" "$STAMP" "$URL" <<'PY'
import glob, json, os, sys

report_path, snapshot_path, out_dir, stamp, url = sys.argv[1:6]
try:
    report = json.load(open(report_path, encoding='utf-8'))
except Exception as exc:
    print(f'[full-live] cannot read the JSON report: {exc}')
    sys.exit(2)

passed = failed = skipped = flaky = 0
skips = []

def skip_reason(test):
    sources = [test.get('annotations', []) or []]
    for result in test.get('results', []) or []:
        sources.append(result.get('annotations', []) or [])
    for source in sources:
        for ann in source:
            if ann.get('type') == 'skip' and ann.get('description'):
                return str(ann['description'])
    return ''

def walk(suites, trail):
    global passed, failed, skipped, flaky
    for suite in suites or []:
        title = suite.get('title') or ''
        path = trail + ([title] if title else [])
        file = suite.get('file') or ''
        for spec in suite.get('specs', []) or []:
            spec_title = spec.get('title') or ''
            for test in spec.get('tests', []) or []:
                status = test.get('status')
                if status == 'skipped' or test.get('expectedStatus') == 'skipped':
                    skipped += 1
                    skips.append({
                        'file': spec.get('file') or file,
                        'title': ' › '.join([p for p in path if p] + [spec_title]),
                        'reason': skip_reason(test),
                    })
                    continue
                if status == 'unexpected':
                    failed += 1
                elif status in ('expected', 'flaky'):
                    passed += 1
                    if status == 'flaky':
                        flaky += 1
        walk(suite.get('suites', []), path)

walk(report.get('suites', []), [])
if not (passed or failed or skipped) and report.get('stats'):
    stats = report['stats']
    passed = stats.get('expected', 0)
    failed = stats.get('unexpected', 0)
    skipped = stats.get('skipped', 0)
    flaky = stats.get('flaky', 0)

# Newly skipped since the previous run, if there is one.
previous = set()
others = sorted(p for p in glob.glob(os.path.join(out_dir, 'skipped-*.json'))
                if os.path.realpath(p) != os.path.realpath(snapshot_path))
if others:
    try:
        previous = set(json.load(open(others[-1], encoding='utf-8')))
    except Exception:
        previous = set()

now = sorted(f"{row['file']} › {row['title']}" for row in skips)
newly = sorted(key for key in now if key not in previous)
json.dump(now, open(snapshot_path, 'w', encoding='utf-8'), indent=1)

lines = ['# Full live run — %s' % stamp, '',
         'Against %s.' % url, '',
         '%d passed, %d failed, %d skipped%s.' % (
             passed, failed, skipped,
             ', %d flaky' % flaky if flaky else ''),
         '', '## skipped (%d)' % len(skips), '']
if not skips:
    lines.append('No test skipped.')
else:
    if newly:
        lines += ['### newly skipped since the previous run', '']
        lines += ['- `%s`' % key for key in newly]
        lines.append('')
    for row in sorted(skips, key=lambda r: (r['file'], r['title'])):
        reason = row['reason'] or 'no reason recorded'
        lines.append('- `%s` › %s — %s' % (row['file'], row['title'], reason))
text = '\n'.join(lines) + '\n'
open(os.path.join(out_dir, 'skipped.md'), 'w', encoding='utf-8').write(text)
print(text)

sys.exit(1 if failed else 0)
PY
status=$?

if [ "$status" -eq 1 ]; then
  echo "[full-live] a test FAILED — see $LOG"
elif [ "$status" -eq 0 ]; then
  echo "[full-live] no test failed; skipped list in $OUT/skipped.md"
fi
exit "$status"
