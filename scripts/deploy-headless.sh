#!/usr/bin/env bash
# Deploy the CURRENT WORKING TREE to a headless TheDorey host and restart the
# network media server unit that runs it.
#
#   ./scripts/deploy-headless.sh
#   ./scripts/deploy-headless.sh --local        # build + install HERE, no ssh
#   ./scripts/deploy-headless.sh --parity-only   # re-run the gates, ship nothing
#   ./scripts/deploy-headless.sh --parity-only --spec about-media-health   # ONE spec
#   THEDOREY_DEPLOY_HOST=bench2 ./scripts/deploy-headless.sh
#   THEDOREY_DEPLOY_DIR=/srv/thedorey THEDOREY_DEPLOY_UNIT=thedorey ./scripts/deploy-headless.sh
#
# Defaults: host `media-box`, clone `~/git/rss`, unit `thedorey-headless` on :8780,
# and the DESKTOP package. THEDOREY_DEPLOY_PACKAGE=server installs
# `the-dorey-server` instead (headless: no WebKit, no GTK, no display — see
# build-server-deb.sh). That swap is what turns a kiosk box into a plain
# server: the server package CONFLICTS with `the-dorey`, so apt removes the
# desktop one, and the kiosk unit is deliberately NOT restarted (it would
# launch the /usr/bin/thedorey that no longer exists) — disable it on the box
# and let the headless user unit own the app.
# A KIOSK box is detected, not configured: when the deb's `thedorey-kiosk` system
# unit exists it is the one restarted (and reported at the end), because that is
# what owns the app there — media-box runs kiosk on tty1 with the headless user unit
# deliberately MASKED, so reporting "thedorey-headless: inactive" there reads like
# a failed deploy when nothing is wrong.
#
# Why each step exists:
#   * The working tree is tarred (tracked + untracked, ignored files skipped),
#     not `git archive`: shipping uncommitted work to the bench before it is
#     committed is the whole point of this script.
#   * CRLF is stripped on the host. Deploying from a Windows checkout ships
#     `#!/usr/bin/env bash\r` shebangs, and the remote build script then dies
#     on its first line with a meaningless "No such file or directory".
#   * The host clone's HEAD is moved to THIS commit. The deb version is
#     `0.2.<git rev-list --count HEAD>` (scripts/sync-app-version.sh runs inside
#     the build), so a stale clone stamps an older version and About/updater
#     start lying about what is installed.
#   * `apt install --reinstall`: dpkg treats an equal version as already
#     installed, so a same-version redeploy would silently keep the old binary.
#   * A recording in flight is CUT — but only after the deploy WAITED for one
#     that is about to finish. A restart SIGKILLs the unit's whole cgroup,
#     capture ffmpeg included, and `recover_interrupted_captures` (media.rs)
#     puts a still-airing row back in the queue at startup, so the cost is the
#     partial segment rather than the rest of the airing (bench 2026-10-27:
#     five airings resumed off one restart) — but every cut also spends one of
#     the airing's two continuations. So the pre-install check WAITS TO THE END,
#     and past its budget too: THEDOREY_DEPLOY_WAIT_SECS (default 120) is where
#     waiting stops being cheap and THEDOREY_DEPLOY_WAIT_GRACE_SECS (default 300)
#     is how far past it a capture may still end to be worth waiting for —
#     stopping at the budget with it still running pays the wait and still
#     spends a continuation. Anything longer is cut (a deploy that waits out a
#     two-hour film is one nobody runs). The check is otherwise a REPORT, run
#     before the build and again before the install, naming who is recording and
#     what will be cut — and what it found is written to
#     `<app-data>/deploy-cuts.json` once the deploy is live, so About's Media
#     health drawer and the MCP tool `deploy_cuts` can answer "did the update
#     cut anything?" afterwards. EVERY deploy writes an entry, `outcome=none`
#     included: a quiet deploy and a box nobody has deployed are different
#     answers, and an empty record is only the second one. A capture whose partial is
#     under DVR_RESUME_MIN_LEFTOVER_MS old, or already pruned, IS closed out —
#     set THEDOREY_DEPLOY_REFUSE_ON_RECORDING=1 for a night you would rather
#     not disturb, and it refuses before anything is built.
#   * The deploy PROVES the process answering :8780 is the build that was just
#     installed, or fails. A restart can silently do nothing (the kiosk-browser
#     trap above, a shadowed unit) and every step still looks green while a
#     command that IS in the new binary answers "not found". Step 6 dates the
#     unit's main process against dpkg's file list for the package; see the
#     step 6 block at the end of this script.
#
# The LIVE-APP suite runs from here, against the box, once the new build is
# proven serving (`frontend/e2e/app` + `playwright.remote.config.ts`, i.e.
# `npm run e2e:remote` with THEDOREY_APP_URL pointing at this host). The
# ON-HOST sibling (`--config=playwright.app.config.ts`) is for a box with no
# origin reachable from the deploy box:
#   ssh <host> 'cd ~/git/rss/frontend && npx playwright test --config=playwright.app.config.ts'
# A suite that RUNS and fails exits 1 after the install has landed; a suite
# that cannot run (no node_modules here) is a warning. THEDOREY_DEPLOY_PARITY=0
# skips it, THEDOREY_DEPLOY_PARITY_REQUIRED=1 makes an un-runnable suite fail.
#
# Next to it runs the VOICE bench (`scripts/voice-wake-check.sh`): a recorded
# wake phrase replayed through Chromium's fake capture device, because nothing
# in the suite speaks at a microphone and the voice path is the one that fails
# silently — a browser that refuses the device, a whisper venv nobody
# installed, a wake match that stopped firing. It needs node, Playwright and a
# browser (the phrase rides in the repo, so no speech engine), the box must be
# serving, and it takes ~20 s. THEDOREY_DEPLOY_VOICE=0 skips it;
# THEDOREY_DEPLOY_VOICE_REQUIRED=1 makes an un-runnable bench fail.
#
# `--parity-only` runs those gates against whatever the box serves NOW, without
# shipping, building, installing or restarting anything: a suite verdict is
# about the build, so a spec that was wrong is settled by a commit rather than
# by cutting whatever is recording.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${THEDOREY_DEPLOY_HOST:-media-box}"
REMOTE_DIR_RAW="${THEDOREY_DEPLOY_DIR:-git/rss}"
UNIT="${THEDOREY_DEPLOY_UNIT:-thedorey-headless}"
PORT="${THEDOREY_DEPLOY_PORT:-8780}"
SSH="${THEDOREY_DEPLOY_SSH:-ssh}"

# Which package this deploy ships. DEB_GLOB is resolved on the HOST after the
# build, and DEB_PKG is what dpkg must end up owning — swapping one package for
# the other is the packages' own Conflicts, not a step here.
case "${THEDOREY_DEPLOY_PACKAGE:-desktop}" in
    desktop)
        PACKAGE=desktop
        BUILD_SCRIPT=./scripts/build-desktop-deb.sh
        DEB_GLOB='frontend/src-tauri/target/release/bundle/deb/TheDorey_*.deb'
        DEB_PKG=the-dorey
        ;;
    server)
        PACKAGE=server
        BUILD_SCRIPT=./scripts/build-server-deb.sh
        DEB_GLOB='frontend/public/downloads/thedorey-server-*.deb'
        DEB_PKG=the-dorey-server
        ;;
    *)
        echo "unknown THEDOREY_DEPLOY_PACKAGE='${THEDOREY_DEPLOY_PACKAGE}' (desktop|server)" >&2
        exit 2
        ;;
esac

PARITY_ONLY=0
LOCAL_DEPLOY=0
THEDOREY_PARITY_SPEC="${THEDOREY_PARITY_SPEC:-}"
while [ "$#" -gt 0 ]; do
    case "$1" in
        --parity-only) PARITY_ONLY=1 ;;
        --local)
            # Build, install and restart on THIS machine. The ssh wire is the
            # right shape for a bench host and the wrong one for the box you are
            # sitting at — see the LOCAL_DEPLOY block below.
            LOCAL_DEPLOY=1 ;;
        --auto)
            # Work out which specs this tree changed instead of being told. It is
            # a NARROWING, never a guess: with nothing changed under frontend/e2e
            # it says so and stops, because a subset that cannot name itself is
            # the suite's question and not this flag's.
            THEDOREY_PARITY_AUTO=1 ;;
        --spec)
            # A spec instead of the suite: a frontend-only fix is settled in
            # seconds rather than two minutes of gates, and the flags that price
            # a subset as if it were the whole run stand down (see run_parity).
            # Repeatable — `--spec a --spec b` — because a change usually touches
            # two files and they are still one verdict.
            [ "$#" -ge 2 ] || { echo "--spec needs a value (a spec file name, or part of one)" >&2; exit 2; }
            THEDOREY_PARITY_SPEC="${THEDOREY_PARITY_SPEC:+$THEDOREY_PARITY_SPEC }$2"; shift ;;
        -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown argument: $1 (try --help)" >&2; exit 2 ;;
    esac
    shift
done

command -v git tar >/dev/null 2>&1 || { echo "need git and tar on PATH" >&2; exit 1; }

# A LOCAL deploy is the same script with the wire taken out: there is no clone
# to rsync into, no `.git` on another host to move, and no ssh at all — which is
# the point, because the usual way a deploy fails on the box that needs it is
# that it cannot ssh to ITSELF (bench 2026-11-18: `ssh media-box` was refused ON
# media-box, so the deploy could not run where the work was happening).
#
# Everything after this that speaks to "the host" then runs HERE: `$SSH` is the
# string `ssh`, so the function below takes its place, and it implements the only
# two shapes this file uses — a one-argument shell string (what ssh takes) and
# `bash -s -- args` with the heredoc on stdin. The gates at the bottom are
# therefore literally the same gates, not a second implementation of them.
if [ "$LOCAL_DEPLOY" = 1 ]; then
    HOST=localhost
    REMOTE_DIR="$(pwd)"
    ssh() {
        shift
        if [ "$#" -eq 1 ]; then bash -c "$1"; else "$@"; fi
    }
else
    # Resolve the clone once, remotely, so every later command can use one
    # absolute path instead of re-quoting `~`.
    case "$REMOTE_DIR_RAW" in
        /*) REMOTE_DIR="$REMOTE_DIR_RAW" ;;
        *)  REMOTE_DIR="$($SSH "$HOST" "cd \"\$HOME/$REMOTE_DIR_RAW\" && pwd")" || {
                echo "no deploy clone on $HOST at ~/$REMOTE_DIR_RAW" >&2
                exit 1
            } ;;
    esac
    $SSH "$HOST" "test -d '$REMOTE_DIR/.git' && command -v rsync >/dev/null" || {
        echo "$HOST:$REMOTE_DIR is not a git clone with rsync available" >&2
        exit 1
    }
fi

LOCAL_SHA="$(git rev-parse HEAD)"
# The count of the tree this deploy ships, taken HERE: rsync carries no `.git`,
# so the host clone cannot count a commit that was never pushed, and the
# version used to come from origin/main and land BEHIND the code it installed.
LOCAL_COUNT="$(git rev-list --count HEAD 2>/dev/null || echo 0)"
STAGE="/tmp/thedorey-deploy-$$"
BUILD_LOG="/tmp/thedorey-deploy-build.log"
WORK="$(mktemp -d)"
cleanup() {
    rm -rf "$WORK"
    $SSH "$HOST" "rm -rf '$STAGE'" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Everything from here to the "Deployed" line is the DEPLOY, wrapped in one
# function so `--parity-only` can run the two gates below without it — see the
# branch at the end of this file. (Bash needs the functions defined before they
# are called, and they live with their explanations at the bottom; wrapping the
# body is cheaper and far less fragile than moving a hundred commented lines.)
# The two writers below are TOP-LEVEL on purpose: they close out a deploy,
# and `deploy_local` (the `--local` path) never enters `deploy()`.

# --- record what this deploy interrupted, where the app can answer it -------
# A cut leaves nothing behind: the row is resumed at startup, so the library
# shows one continuous capture and no surface ever mentions the interruption.
# About's Media health drawer and the app's own MCP tool `deploy_cuts` read this
# file on the box, and it is also the only record of a deploy that WAITED (a
# wait nobody wrote down looks like a deploy that found nothing to cut).
#
# EVERY deploy writes an entry, `none` and `unknown` included — the four
# outcomes are answers of their own, and only a record with NO entries can mean
# "this box has not been deployed since the record existed".
#
# The payload travels base64-encoded: `ssh host bash -s -- a b` joins its argv
# with spaces, so a unit name with one in it ("thedorey-kiosk + thedorey-
# headless") or a multi-line row would arrive as different arguments. The rows
# go LAST because they are the only field that may contain newlines.
record_cuts() {
    local payload
    if ! payload="$(printf '%s\n%s\n%s\n%s\n%s\n' \
        "$CUT_OUTCOME" "$CUT_WAITED" "$VERSION" "${ACTIVE_UNIT:-$UNIT}" "$CUT_ROWS" \
        | base64 | tr -d '\n')"; then
        echo "[cuts] could not encode the record — nothing written" >&2
        return 0
    fi
    $SSH "$HOST" "python3 - '$payload' '$HOST'" <<'REMOTE' || true
import base64
import json
import os
import sys
import time

encoded, host = sys.argv[1], sys.argv[2]
parts = base64.b64decode(encoded).decode("utf-8", "replace").split("\n", 4)
outcome, waited, version, unit, rows = (parts + [""] * 5)[:5]
data = os.path.join(
    os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"),
    "com.leggett.thedorey",
)
if not os.path.isdir(data):
    print("[cuts] no app data dir at %s - nothing recorded" % data)
    raise SystemExit(0)
path = os.path.join(data, "deploy-cuts.json")
try:
    with open(path, encoding="utf-8") as fh:
        entries = json.load(fh)
    if not isinstance(entries, list):
        entries = []
except Exception:
    entries = []
# The query's summary line is not a capture; a cut list of "4 recording(s) in
# flight" would name the deploy itself as one of the things it stopped.
recordings = [
    line.strip()
    for line in rows.replace("\r", "").splitlines()
    if line.strip() and "recording(s) in flight" not in line
]
entries.insert(
    0,
    {
        "atMs": int(time.time() * 1000),
        "host": host,
        "version": version,
        "unit": unit,
        "outcome": outcome,
        "waitedSecs": int(waited or 0),
        "recordings": recordings,
    },
)
entries = entries[:20]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(entries, fh, indent=2)
os.replace(tmp, path)
if outcome == "cut":
    print("[cuts] recorded: this deploy cut %d capture(s) - ask the app (`deploy_cuts`)" % len(recordings))
elif outcome == "waited":
    print("[cuts] recorded: this deploy waited %ss for %d capture(s)" % (waited, len(recordings)))
elif outcome == "unknown":
    print("[cuts] recorded: this deploy could not ask what was recording - ask the app (`deploy_cuts`)")
else:
    print("[cuts] recorded: nothing was recording - no capture was cut")
if recordings and outcome != "cut":
    # The rows a WAIT saw, or the last look a deploy that could not re-ask had.
    print("[cuts] it names %d capture(s), so the record is not blank" % len(recordings))
REMOTE
}

# --- record the version this box is now running -----------------------------
# The refusal above reads this ledger, so a deploy that shipped has to write it
# — and only once it is PROVEN live: a build that died must not block the retry
# of the same version.
record_version() {
    $SSH "$HOST" bash -s -- "$VERSION" "$(git rev-parse --short HEAD 2>/dev/null || echo unknown)" <<'REMOTE' || true
set -eu
d="${XDG_DATA_HOME:-$HOME/.local/share}/com.leggett.thedorey"
mkdir -p "$d"
ledger="$d/deploy-versions.txt"
[ -f "$ledger" ] || : > "$ledger"
if ! awk -v v="$1" '$1==v {found=1} END {exit found?0:1}' "$ledger"; then
    printf '%s %s %s
' "$1" "$2" "$(date +%s)" >> "$ledger"
    echo "[ref] recorded $1 in the box's version ledger (next run of the same tree is refused)"
fi
# Newest last, capped: a ledger, not an archive.
tail -n 40 "$ledger" > "$ledger.tmp" && mv "$ledger.tmp" "$ledger"
REMOTE
}

deploy() {

# --- 1. ship the working tree ------------------------------------------------
LIST="$WORK/files.txt"
git ls-files --deleted > "$WORK/deleted.txt"
git ls-files --cached --others --exclude-standard | grep -vxF -f "$WORK/deleted.txt" > "$LIST" || true
COUNT="$(wc -l < "$LIST")"
while IFS= read -r f; do
    [ -e "$f" ] || { echo "listed by git but missing on disk: $f" >&2; exit 1; }
done < "$LIST"
tar -czf "$WORK/src.tgz" -T "$LIST"
echo "[1/5] shipping $COUNT files ($(du -h "$WORK/src.tgz" | cut -f1)) to $HOST:$REMOTE_DIR"
$SSH "$HOST" "rm -rf '$STAGE' && mkdir -p '$STAGE'"
$SSH "$HOST" "tar xzf - -C '$STAGE'" < "$WORK/src.tgz"

# --- 2. normalise line endings + sync into the clone ------------------------
$SSH "$HOST" bash -s -- "$STAGE" "$REMOTE_DIR" "$LOCAL_SHA" "${THEDOREY_DEPLOY_ALLOW_REPEAT:-0}" "$LOCAL_COUNT" <<'REMOTE'
set -euo pipefail
stage=$1 dir=$2 sha=$3 allow_repeat=${4:-0} local_count=${5:-0}
cd "$stage"
crlf=$(grep -rIl $'\r' . | wc -l || true)
if [ "$crlf" -gt 0 ]; then
    grep -rIl $'\r' . | while IFS= read -r f; do sed -i 's/\r$//' "$f"; done
fi
echo "[2/5] normalised $crlf CRLF file(s); syncing into $dir"
# No --delete: the clone's ignored files (node_modules, target) must survive.
rsync -a --exclude='.git/' "$stage/" "$dir/"
cd "$dir"
# …which means a file deleted UPSTREAM also survives here, and the Angular
# build compiles the stale copy. That is not theoretical: two deleted services
# still referenced `environment.publicApiUrl`, which the shipped environment
# files no longer export, and `npm run build:tauri` died with TS2339 on media-box
# (2026-10-27) — and a stale file that still COMPILES would silently ride into
# the bundle instead of failing. Prune (a) whatever the clone still tracks and
# this deploy did not ship, plus (b) anything under frontend/src — the tree
# `ng build` compiles — that the deploy did not ship, tracked or not. Ignored
# build output is never touched, and an empty directory is harmless.
pruned=0
while IFS= read -r -d '' f; do
    # Count what was really there: the clone's index lists every row the
    # deletion already removed, and reporting those as "removed" every deploy
    # would make it look like the tree is still moving.
    if [ -e "$f" ] && [ ! -e "$stage/$f" ]; then
        rm -f "$f"
        pruned=$((pruned + 1))
    fi
done < <({ git ls-files -z --cached; find frontend/src -type f -print0 2>/dev/null; } | sort -zu)
if [ "$pruned" -gt 0 ]; then
    echo "[prune] removed $pruned file(s) this deploy did not ship"
fi
git fetch --quiet origin main 2>/dev/null || true
# The version is 0.2.<commit count> and it has to describe what is being
# INSTALLED, not whatever commit the clone happened to be sitting on. The
# clone is only ever AHEAD of origin/main by accident (a push that raced the
# deploy, a commit never pushed), and its stale HEAD used to ship the
# PREVIOUS version again: bench 2026-11-10 stamped 0.2.496 twice while the
# tree it built was two commits newer, so About and the updater both said
# the box was already current.
#
# So the count is the LARGER of two things that both describe this build:
# origin/main (what a clone can see) and the LOCAL tree's own HEAD count, which
# is computed on the deploying box and passed in — rsync ships no `.git`, so
# the clone cannot count a commit that was never pushed. That second half is
# the fix for a version that used to land BEHIND the tree it installed and
# then needed the installed+1 floor (and a warning nobody could act on): an
# unpushed fix is still code this deploy installs, and its own commit count
# says so. The count is handed to scripts/sync-app-version.sh as
# THEDOREY_BUILD_COUNT by the build step below.
count=$(git rev-list --count origin/main 2>/dev/null || echo 0)
ref="origin/main"
if [ "$local_count" -gt "$count" ]; then
    count=$local_count
    ref="the shipped tree"
fi
# The clone's HEAD is moved to the shipped commit where the clone HAS it, so
# the prune step above compares against the right file list. An unpushed commit
# cannot be moved to and is not a problem: the prune reads what the deploy
# shipped, and the version no longer depends on this clone at all.
if git cat-file -e "$sha^{commit}" 2>/dev/null; then
    git reset --quiet "$sha"
fi
# The number the commit graph says is what the ledger check below judges. It
# has to be taken BEFORE the bump: a repeat of the same tree is exactly the
# case where count == installed, and comparing the BUMPED count let a second
# run of the same commit resolve to installed+1 and ship again (bench
# 2026-11-10: 0.2.502 installed, the same tree built as 0.2.503).
natural=$count
# A version that does not EXCEED the installed one is the trap this exists
# for: the updater compares numbers, so installing 0.2.496 over 0.2.496 reads
# "up to date" forever. A count at or below the package's is bumped past it.
installed=$(dpkg-query -W -f='${Version}' the-dorey-server 2>/dev/null \
    || dpkg-query -W -f='${Version}' the-dorey 2>/dev/null || true)
installed_n=${installed##*.}
case "$installed_n" in ''|*[!0-9]*) installed_n=0 ;; esac
if [ "$count" -le "$installed_n" ]; then
    echo "[ref] WARNING: $count commit(s) does not exceed the installed" \
         "$installed — stamping $((installed_n + 1)) so the updater sees a" \
         "newer build" >&2
    count=$((installed_n + 1))
fi
# A number this box has ALREADY RUN is not something to paper over. The count
# is a property of the commit graph, so re-running the deploy (or a clone whose
# origin/main has not moved) resolves to the version already installed, and the
# bump below would ship the same tree as "installed + 1": code that is not new
# wearing a number that is. The ledger is the box's own record of versions it
# has been seen running (written by record_version once a deploy is PROVEN
# live, seeded from the installed package on the first run), so a repeat is
# REFUSED here — before anything is built.
data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/com.leggett.thedorey"
ledger="$data_dir/deploy-versions.txt"
version="0.2.$natural"
if [ ! -f "$ledger" ] && [ -n "${installed:-}" ]; then
    mkdir -p "$data_dir"
    printf '%s %s %s\n' "$installed" "-" "$(date +%s)" > "$ledger"
fi
seen=$(awk -v v="$version" '$1==v {print $2" seen "(strftime("%Y-%m-%d %H:%M", $3) != "" ? strftime("%Y-%m-%d %H:%M", $3) : $3); exit}' "$ledger" 2>/dev/null || true)
if [ "$allow_repeat" != 1 ] && [ -n "$seen" ]; then
    echo "[ref] REFUSING to build $version: this box has already run it ($seen)." >&2
    echo "      Nothing was built and nothing was installed. The version is" >&2
    echo "      0.2.<commit count>, so a repeat means the code is the same code:" >&2
    echo "      push main (or commit the change) and run the deploy again." >&2
    echo "      THEDOREY_DEPLOY_ALLOW_REPEAT=1 reinstalls it on purpose." >&2
    exit 1
fi
printf '%s' "$count" > "$dir/.git/thedorey-deploy-count"
echo "[ref] ${sha:0:8} — version 0.2.$count ($ref)"
REMOTE

# --- recording report: say what the restart will cut ------------------------
# Ask the APP, over the same LAN IPC bridge a browser uses, rather than the
# process table (ffmpeg runs for live views and transcodes too). A DVR row sits
# at status 'recording' for exactly as long as its capture runs — `dvr_set_status
# (id, "recording")` on the way in, dvr_complete/dvr_set_status on the way out.
# No answer at all (first deploy, gateway down, stale binary) is not a reason to
# refuse: the deploy may be exactly what is being fixed.
#
# Called BEFORE the build and again BEFORE the install, not before the restart:
# the deb's own maintainer scripts stop and start the unit, so a check placed
# after `apt install` guards the one step that was never the danger. Measured on
# media-box 2026-10-27: the unit stopped two seconds into `apt install --reinstall`
# with three captures in flight, and the check that ran afterwards could only
# refuse a restart the deploy had already made unnecessary.
# Default is CONTINUE: an interrupted capture is recoverable (its row goes back
# in the queue at startup) while a deploy that waits out a two-hour film is one
# nobody runs. THEDOREY_DEPLOY_REFUSE_ON_RECORDING=1 refuses instead.
#
# What was cut (or what the deploy waited out) is RECORDED to the app's own data
# dir as `deploy-cuts.json` once the deploy is proven live, so "what did the last
# deploy interrupt?" has an answer on the box — see `record_cuts` below, About's
# Media health drawer and the MCP tool `deploy_cuts`. A deploy that found
# nothing in flight writes an entry too (`outcome=none`), because an empty
# record has to mean "no deploy has run here", not "the last one was quiet".
#
# Between those two there was a real cost: a capture cut two minutes before its
# end still spends one of the airing's two continuations (DVR_RESUME_MAX_PARTS),
# so a trivial deploy could still truncate a programme. The pre-install check
# therefore WAITS TO THE END of the airing when the app says it finishes inside
# THEDOREY_DEPLOY_WAIT_SECS (default 120) plus THEDOREY_DEPLOY_WAIT_GRACE_SECS
# (default 300) — the budget is where waiting stops being cheap and the grace is
# how far past it a capture may still end to be worth waiting for. Stopping AT
# the budget with the capture still running is the worst of both: the deploy pays
# the wait and still spends a continuation. Longer than that is cut, as before.
#
# One `dvr_schedules_list` read over the LAN IPC bridge. Output:
#   state=none|busy|unknown
#   <one line per recording in flight>
#   maxttl=<seconds until the LAST one ends, or `unknown`>
# The TTL is what lets the caller WAIT for a capture instead of cutting it; it
# is only answered when every live row says when it finishes, because one
# open-ended row makes any wait unbounded.
report_query() {
    $SSH "$HOST" "python3 - '$PORT'" <<'PY' | tr -d '\r' || true
import json
import sys
import time
import urllib.request

port = sys.argv[1]
request = urllib.request.Request(
    "http://127.0.0.1:%s/__lan/ipc/dvr_schedules_list" % port,
    data=b"{}",
    headers={"content-type": "application/json"},
    method="POST",
)
try:
    with urllib.request.urlopen(request, timeout=10) as response:
        rows = json.loads(response.read().decode())
except Exception as err:  # noqa: BLE001  # unreachable app: not a reason to refuse
    print("state=unknown")
    print("the gateway on :%s did not answer (%s)" % (port, err))
    sys.exit(0)

if not isinstance(rows, list):
    print("state=unknown")
    print("dvr_schedules_list answered %s, not a list" % type(rows).__name__)
    sys.exit(0)
live = [r for r in rows if isinstance(r, dict) and r.get("status") == "recording"]
if not live:
    print("state=none")
    print("%d schedule row(s), none recording" % len(rows))
    sys.exit(0)
print("state=busy")
ends = []
for row in live:
    end = row.get("end_time_ms")
    ends.append(end if isinstance(end, (int, float)) else 0)
    ends_text = ""
    if isinstance(end, (int, float)) and end > 0:
        ends_text = " — ends %s" % time.strftime("%H:%M", time.localtime(end / 1000.0))
    print(
        "%s (%s)%s"
        % (row.get("show_title") or "?", row.get("channel_name") or "?", ends_text)
    )
print("%d recording(s) in flight" % len(live))
if all(end > 0 for end in ends):
    print("maxttl=%d" % max(1, int(max(ends) / 1000.0 - time.time())))
else:
    print("maxttl=unknown")
PY
}

# Report what a restart will cut. `$2` = `wait` asks it to WAIT OUT a capture
# that ends soon (the pre-install call does; the pre-build one does not, so a
# deploy never pays the budget twice).
#
# The wait runs TO THE END of the airing, not to the budget: an airing that ends
# 40 s past the budget is waited for, because stopping there would pay the wait
# AND still spend one of the capture's two continuations. The budget is where
# waiting stops being cheap and the grace is how far past it a capture may still
# end to be worth waiting for. The PRE-INSTALL pass is the one recorded — it is
# the last look before dpkg stops the unit, so its answer is what really happened.
CUT_OUTCOME=none
CUT_WAITED=0
CUT_ROWS=""

report_recordings() {
    local label="$1" allow_wait="${2:-}" budget="${THEDOREY_DEPLOY_WAIT_SECS:-120}"
    local grace="${THEDOREY_DEPLOY_WAIT_GRACE_SECS:-300}"
    local query first rest ttl waited=0 step limit deadline=0
    limit=$((budget + grace))
    echo "[$label] checking for a recording in flight"
    while :; do
        query="$(report_query)"
        first="${query%%$'\n'*}"
        # Unquoted pattern on purpose: the state literals hold no glob
        # characters, and nested quotes in this position silently stopped
        # matching the prefix.
        rest="${query#$first}"
        rest="${rest#$'\n'}"
        ttl="$(printf '%s\n' "$rest" | sed -n 's/^maxttl=//p' | head -1)"
        rest="$(printf '%s\n' "$rest" | grep -v '^maxttl=' || true)"
        case "$first" in
            state=none)
                if [ "$waited" -gt 0 ]; then
                    echo "[$label] the captures finished while waiting — nothing is cut"
                    echo "         ($rest)"
                    CUT_OUTCOME=waited
                    CUT_WAITED=$waited
                else
                    echo "[$label] nothing recording ($rest)"
                    # A quiet deploy is still a deploy that RAN, and the record
                    # has to be able to say so: without this entry an empty file
                    # cannot be told apart from a box nobody has deployed. The
                    # rows from a pre-build check are dropped — they finished
                    # during the build and this deploy cuts none of them.
                    CUT_OUTCOME=none
                    CUT_ROWS=""
                fi
                return 0
                ;;
            state=busy)
                if [ "${THEDOREY_DEPLOY_REFUSE_ON_RECORDING:-0}" = 1 ]; then
                    {
                        echo "REFUSING to restart $UNIT — a scheduled recording is in flight:"
                        printf '%s\n' "$rest" | sed 's/^/         /'
                        echo
                        echo "  A restart SIGKILLs the capture: the row ends 'interrupted' and the"
                        echo "  rest of the airing is never recorded. Re-run once it finishes, or"
                        echo "  unset THEDOREY_DEPLOY_REFUSE_ON_RECORDING to restart anyway."
                    } >&2
                    exit 1
                fi
                # Remembered whatever happens next: it is what the record names,
                # and after a wait it is what the deploy waited for.
                [ -n "$CUT_ROWS" ] || CUT_ROWS="$rest"
                # A capture that finishes in the next few minutes is WAITED FOR
                # instead of cut — past the budget too, up to the grace — because
                # stopping at the budget with it still running pays the wait and
                # still spends a continuation. Anything longer is CONTINUE: a
                # deploy that waits out a two-hour film is one nobody runs.
                if [ "$allow_wait" = wait ] && [ "$budget" -gt 0 ] \
                    && [ "$ttl" != unknown ] && [ "$ttl" -gt 0 ] \
                    && [ "$ttl" -le "$limit" ]; then
                    # Wait to the advertised end, plus a little slack for a row
                    # whose stamp is off — never forever (that is what a
                    # mismatched end time would otherwise turn into).
                    [ "$deadline" -gt 0 ] || deadline=$((ttl + 20))
                    if [ "$waited" -lt "$deadline" ]; then
                        step=15
                        [ "$ttl" -lt 15 ] && step=$((ttl + 2))
                        [ "$step" -gt "$ttl" ] && step=$ttl
                        [ "$step" -lt 1 ] && step=1
                        if [ "$waited" -eq 0 ]; then
                            if [ "$ttl" -le "$budget" ]; then
                                echo "[$label] it ends in ${ttl}s — waiting for it instead of cutting it"
                            else
                                echo "[$label] it ends in ${ttl}s — past the ${budget}s budget, waiting anyway:"
                                echo "         a cut now would spend one of the airing's two continuations"
                            fi
                        else
                            echo "[$label] still recording (${ttl}s left)"
                        fi
                        sleep "$step"
                        waited=$((waited + step))
                        continue
                    fi
                fi
                if [ "$ttl" != unknown ] && [ "$ttl" -gt "$limit" ]; then
                    echo "[$label] it ends in ${ttl}s — longer than the ${limit}s wait limit"
                fi
                echo "[$label] CONTINUING — this deploy will cut:"
                printf '%s\n' "$rest" | sed 's/^/         /'
                echo "         (an interrupted capture goes back in the queue at startup)"
                CUT_OUTCOME=cut
                CUT_WAITED=$waited
                CUT_ROWS="$rest"
                return 0
                ;;
            *)
                {
                    echo "[$label] cannot ask the app about recordings — continuing"
                    printf '%s\n' "$rest" | sed 's/^/         /'
                } >&2
                # Unknown is not a cut, but it IS an entry: "this deploy could
                # not ask" is a different answer from "nothing was recording",
                # and the rows from an earlier pass (the one that could ask) are
                # kept, because that look is the last thing known about them.
                CUT_OUTCOME=unknown
                return 0
                ;;
        esac
    done
}

# Say it before the multi-minute build, so the operator knows what the install
# is about to cut — and with REFUSE_ON_RECORDING=1, before anything at all has
# touched the running service.
report_recordings "pre-build"

# --- 3. build the deb there -------------------------------------------------
echo "[3/5] building the $PACKAGE package on $HOST (log: $BUILD_LOG)"
$SSH "$HOST" "cd '$REMOTE_DIR' && THEDOREY_BUILD_COUNT=\$(cat '$REMOTE_DIR/.git/thedorey-deploy-count' 2>/dev/null) $BUILD_SCRIPT > '$BUILD_LOG' 2>&1; rc=\$?;
    if [ \$rc -ne 0 ]; then echo '[build] FAILED'; tail -n 60 '$BUILD_LOG'; exit \$rc; fi
    tail -n 4 '$BUILD_LOG'"

# --- 4. install it ----------------------------------------------------------
# The install stops and starts the unit itself (dpkg prerm/postinst), so this is
# the last moment a capture can still be protected — a recording that STARTED
# during the build is caught here, before `apt` cuts it.
report_recordings "pre-install" wait
audio_check || return 1
DEB="$($SSH "$HOST" "ls -t '$REMOTE_DIR'/$DEB_GLOB | head -1")"
# The version comes from the package, not the filename: the server deb is staged
# as thedorey-server-amd64.deb (no version in the name), and parsing a name is
# how a rename quietly turns this line into an empty string.
VERSION="$($SSH "$HOST" "dpkg-deb -f '$DEB' Version" | tr -d '\r')"
echo "[4/5] installing $(basename "$DEB")"
$SSH "$HOST" "sudo apt install -y --reinstall '$DEB' > /tmp/thedorey-deploy-install.log 2>&1 || {
    tail -n 30 /tmp/thedorey-deploy-install.log; exit 1; }
    dpkg-query -W -f='      \${Package} \${Version}\n' '$DEB_PKG'"

# --- 5. restart the service and wait for the gateway ------------------------
# A KIOSK box (scripts/thedorey-kiosk.service: the app IS the screen, cage on
# tty1) runs the app as a SYSTEM unit instead of the headless user unit. It
# has to be restarted explicitly: the deb ships no maintainer scripts, and
# starting the user unit instead would leave the kiosk on the OLD binary while
# a second instance fights the single-instance guard.
# A hand-copied unit in ~/.config/systemd/user SHADOWS the one the deb installs
# to /usr/lib/systemd/user, so the unit keeps running the OLD ExecStart no
# matter how many times the deb is reinstalled (bench 2026-10-30: the Pi still
# launched `xvfb-run … /usr/bin/thedorey` after a deb whose unit says
# `ExecStart=/usr/bin/thedorey-server`, and only `systemctl --user cat` said
# why). The copy is a copy of OUR unit, so it is refreshed; box-specific
# settings belong in a `.d/` drop-in and those are never touched. The replaced
# file is kept as `.bak`.
refresh_shadowed_unit() {
    $SSH "$HOST" "u=\"\$HOME/.config/systemd/user/$UNIT.service\"
        [ -f \"\$u\" ] || exit 0
        cmp -s \"\$u\" /usr/lib/systemd/user/'$UNIT.service' && exit 0
        cp -a \"\$u\" \"\$u.bak\"
        cp /usr/lib/systemd/user/'$UNIT.service' \"\$u\"
        echo '[unit] replaced the stale user copy that shadows /usr/lib (kept as .bak)'" || true
}

# …but never for a SERVER deploy: that package ships no /usr/bin/thedorey, so a
# kiosk unit would restart into a missing binary. The box is expected to have
# had it disabled (a server boots to the CLI).
if [ "$PACKAGE" = desktop ] && $SSH "$HOST" "systemctl cat thedorey-kiosk.service >/dev/null 2>&1"; then
    # A BROWSER kiosk (THEDOREY_KIOSK_CLIENT=browser) is Chromium pointed at
    # the headless unit's gateway, so the kiosk unit is only the screen and the
    # server that owns :8780 is `thedorey-headless`. Restarting the kiosk alone
    # left it repainting the OLD server (bench 2026-10-30: the deb landed at
    # 21:32 while the process answering :8780 had started at 19:30, so a whole
    # deploy's new commands answered "not found"). Restart the server FIRST,
    # then the screen, which reloads the page against the new build.
    if $SSH "$HOST" "systemctl --user is-active '$UNIT' >/dev/null 2>&1"; then
        echo "[5/5] restarting $UNIT (the gateway's engine), then thedorey-kiosk"
        refresh_shadowed_unit
        $SSH "$HOST" "systemctl --user daemon-reload
            systemctl --user enable '$UNIT' >/dev/null 2>&1 || true
            systemctl --user restart '$UNIT'"
        # Both halves are the app on such a box: report both, or a green
        # "thedorey-kiosk: active" hides a server that never came back.
        ACTIVE_UNIT="thedorey-kiosk + $UNIT"
        ACTIVE_STATE_CMD="echo \"\$(systemctl is-active thedorey-kiosk)/\$(systemctl --user is-active '$UNIT')\""
        # The gateway is the ENGINE here, so that is the process to date.
        VERIFY_SCOPE=--user
        VERIFY_UNIT="$UNIT"
    else
        echo "[5/5] restarting thedorey-kiosk (kiosk display)"
        # The headless user unit is masked on a native-kiosk box, so naming it
        # would print "inactive" for a deploy that worked.
        ACTIVE_UNIT="thedorey-kiosk"
        ACTIVE_STATE_CMD="systemctl is-active thedorey-kiosk"
        # Here the kiosk unit runs the app itself (cage + thedorey).
        VERIFY_SCOPE=""
        VERIFY_UNIT="thedorey-kiosk"
    fi
    $SSH "$HOST" "sudo systemctl restart thedorey-kiosk"
else
    if [ "$PACKAGE" = server ]; then
        echo "[5/5] restarting $UNIT (server package — kiosk unit left alone)"
    else
        echo "[5/5] restarting $UNIT"
    fi
    refresh_shadowed_unit
    $SSH "$HOST" "systemctl --user daemon-reload
        systemctl --user enable '$UNIT' >/dev/null 2>&1 || true
        systemctl --user restart '$UNIT'"
    ACTIVE_UNIT="$UNIT"
    ACTIVE_STATE_CMD="systemctl --user is-active '$UNIT'"
    VERIFY_SCOPE=--user
    VERIFY_UNIT="$UNIT"
fi

for _ in $(seq 1 30); do
    if $SSH "$HOST" "curl -fsS -m 3 -o /dev/null 'http://127.0.0.1:$PORT/__lan/shim.js'" 2>/dev/null; then
        OK=1
        break
    fi
    sleep 2
done
if [ "${OK:-0}" != 1 ]; then
    echo "[verify] gateway did not answer on :$PORT — last unit log:" >&2
    $SSH "$HOST" "journalctl --user -u '$UNIT' --no-pager -n 25 2>/dev/null; \
        sudo journalctl -u thedorey-kiosk --no-pager -n 25 2>/dev/null; \
        sudo tail -n 25 /var/log/thedorey-kiosk.log 2>/dev/null" >&2 || true
    exit 1
fi

# --- 6/6: prove the process answering is the build that was installed --------
# A restart that silently did nothing leaves the OLD binary serving :8780 while
# `dpkg-query` reports the new deb, and the deploy still prints "Deployed". That
# is not theoretical: bench 2026-10-30, the deb landed at 21:32 while the
# process answering :8780 had started at 19:30, so a command that WAS in the
# new binary answered "not found" — and a deploy that looks green is the one
# nobody re-checks. So date the process: `/proc/<pid>` carries the process's
# start time, and dpkg rewrites `/var/lib/dpkg/info/<pkg>.list` when it lays the
# package down. A unit still on the old build FAILS the deploy instead of
# passing quietly. Which unit runs the app depends on the box (a kiosk's engine
# can be a different unit from its screen), so the caller passes it in.
VERIFY_OUT="$($SSH "$HOST" bash -s -- "${VERIFY_SCOPE:-}" "$VERIFY_UNIT" "$DEB_PKG" <<'REMOTE' | tr -d '\r'
set -euo pipefail
scope=$1 unit=$2 pkg=$3
bin=/usr/bin/thedorey
[ "$pkg" = the-dorey-server ] && bin=/usr/bin/thedorey-server
# systemctl show is allowed for any user, even on a system unit.
pid=$(systemctl ${scope:+$scope} show -p MainPID --value "$unit" 2>/dev/null | tr -d '[:space:]' || true)
case "$pid" in
    ''|0|*[!0-9]*) echo "state=nopid"; echo "$unit has no main process"; exit 0 ;;
esac
# `/proc/<pid>`'s timestamps ARE the process's start time (proc(5)).
started=$(stat -c %Y "/proc/$pid" 2>/dev/null || true)
if [ -z "$started" ]; then
    etimes=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)
    case "$etimes" in
        ''|*[!0-9]*) started="" ;;
        *) started=$(( $(date +%s) - etimes )) ;;
    esac
fi
installed=$(stat -c %Y "/var/lib/dpkg/info/$pkg.list" 2>/dev/null || stat -c %Y "$bin" 2>/dev/null || true)
if [ -z "$started" ] || [ -z "$installed" ]; then
    echo "state=unknown"
    echo "could not date the process (started='$started') or the package (installed='$installed')"
    exit 0
fi
# Two seconds of slack: systemd starts after dpkg has written the file list.
if [ "$started" -ge "$((installed - 2))" ]; then
    echo "state=fresh"
    echo "$unit started $(date -d "@$started" +%H:%M:%S), after $pkg was installed at $(date -d "@$installed" +%H:%M:%S)"
    exit 0
fi
echo "state=stale"
echo "$unit started $(date -d "@$started" +%H:%M:%S) but $pkg was installed at $(date -d "@$installed" +%H:%M:%S)"
echo "this process is running $(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || echo '?') from a build the deploy did not restart"
REMOTE
)"
VERIFY_STATE="${VERIFY_OUT%%$'\n'*}"
VERIFY_REST="${VERIFY_OUT#$VERIFY_STATE}"
VERIFY_REST="${VERIFY_REST#$'\n'}"
case "$VERIFY_STATE" in
    state=fresh)
        echo "[verify] new build is live — $VERIFY_REST"
        ;;
    state=stale)
        {
            echo "REFUSING to call this deployed: the unit is running the OLD build."
            printf '%s\n' "$VERIFY_REST" | sed 's/^/         /'
            echo
            echo "  The deb is installed, so the binary is new — the process is not."
            echo "  Check: systemctl cat '$VERIFY_UNIT' (a hand-copied user unit shadows"
            echo "  /usr/lib), and on a kiosk box whether the ENGINE is a different unit"
            echo "  (${UNIT} in browser mode) that this deploy restarted."
            echo "  Then: systemctl ${VERIFY_SCOPE:-} restart '$VERIFY_UNIT'"
        } >&2
        exit 1
        ;;
    *)
        {
            echo "[verify] could not date the running build — continuing"
            printf '%s\n' "$VERIFY_REST" | sed 's/^/         /'
        } >&2
        ;;
esac


record_cuts


record_version

LAN_IP="$($SSH "$HOST" "hostname -I 2>/dev/null | awk '{print \$1}'" | tr -d '\r')"
echo "Deployed $VERSION — serving http://${LAN_IP:-$HOST}:$PORT/ ($ACTIVE_UNIT: $($SSH "$HOST" "$ACTIVE_STATE_CMD" | tr -d '\r'))"

}
# end of deploy()

# --- the live-app suite, against the build that just went live ---------------
# Every step above can pass while a surface is broken: a page reading a command
# this build answers differently, a shim contract the gateway changed, an asset
# the bundle no longer ships. Those are exactly what the app-parity suite
# drives, and it is the only gate that runs INSIDE a browser against the real
# IPC bridge — so a deploy reports its own regressions instead of leaving them
# for whoever opens the page next.
#
# It runs HERE, against $HOST, not on the host: these specs talk to the gateway
# over the LAN (the box may have no browser at all). A checkout with no
# `node_modules` cannot run it, and that is a WARN — the deploy did land, and a
# deploy that cannot run a suite is not a failed deploy.
# --- is the box serving the bundle THIS TREE would produce? ------------------
# A live suite verdict is about the BUILD, and the Angular bundle is EMBEDDED in
# the binary (`custom-protocol`), so its birth is the INSTALL: a file under
# `frontend/src` newer than the package's own file list is code the box has never
# run. A spec written for the new markup then fails against the old bundle, which
# reads exactly like a regression — bench 2026-11-16, twice in one session (the
# repair window picker, then the trend bars), each time costing a full deploy to
# find out the verdict was about different code. `THEDOREY_PARITY_STALE=warn`
# downgrades it for a run that knowingly measures the older build, and `off`
# skips it.
# The live specs this working tree changed: uncommitted files plus the newest
# commit's, because a fix is usually committed by the time a gate runs. Only
# `e2e/app/*.spec.ts` — that is the suite the parity gate actually drives, so a
# changed unit spec is not a subset this gate can settle.
touched_specs() {
    local root path
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    {
        # Uncommitted work, and HEAD's OWN files. NOT `git log -1 -- frontend/e2e`:
        # with a pathspec that answers the newest commit THAT TOUCHED e2e, which
        # can be months old, so the same spec would be re-run for ever (found in a
        # scratch repo, where the first commit's spec was still being picked).
        git -C "$root" status --porcelain -- frontend/e2e 2>/dev/null | awk '{print $NF}'
        git -C "$root" diff-tree --no-commit-id --name-only -r HEAD 2>/dev/null \
            | grep -E '^frontend/e2e/app/[^/]+\.spec\.ts$' || true
    } | grep -E '^frontend/e2e/app/[^/]+\.spec\.ts$' | sort -u \
      | while read -r path; do
            # A deleted spec is not a subset that can run — naming it would be a
            # green run of nothing.
            [ -f "$root/$path" ] || continue
            basename "$path" .spec.ts
        done \
      | tr '\n' ' '
}

# The UNIT specs this tree changed (frontend/src/**/*.spec.ts). `--auto` runs
# them through ng test, because the parity suite can never price them — they are
# not in it — and a template change usually edits one.
touched_unit_specs() {
    local root path
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    {
        git -C "$root" status --porcelain -- frontend/src 2>/dev/null | awk '{print $NF}'
        git -C "$root" diff-tree --no-commit-id --name-only -r HEAD 2>/dev/null \
            | grep -E '^frontend/src/.*\.spec\.ts$' || true
    } | grep -E '^frontend/src/.*\.spec\.ts$' | sort -u \
      | while read -r path; do
            [ -f "$root/$path" ] || continue
            printf '%s\n' "${path#frontend/}"
        done \
      | tr '\n' ' '
}

# The typecheck first: a type error is the cheapest thing this can find, and it
# is the SAME check the pre-push hook runs, so a green here is not a new claim.
run_unit_specs() {
    local arg includes=() rc=0
    local log="${TMPDIR:-/tmp}/thedorey-unit-${VERSION:-live}.log"
    for arg in $1; do includes+=("--include=$arg"); done
    echo "[unit] $(echo $1 | wc -w | tr -d ' ') changed spec file(s) (log: $log)"
    ( cd frontend && node node_modules/typescript/bin/tsc --noEmit -p tsconfig.spec.json ) \
        >"$log" 2>&1 || rc=$?
    if [ "$rc" -ne 0 ]; then
        echo "[unit] FAILED the typecheck — read $log" >&2
        tail -n 20 "$log" >&2
        return 1
    fi
    ( cd frontend && npx --no-install ng test --watch=false "${includes[@]}" ) >>"$log" 2>&1 || rc=$?
    grep -E 'Test Files|Tests ' "$log" | tail -2 || true
    if [ "$rc" -ne 0 ]; then
        echo "[unit] FAILED — read $log" >&2
        return 1
    fi
    echo "[unit] passed"
    return 0
}

stale_bundle_check() {
    case "${THEDOREY_PARITY_STALE:-fail}" in
        off|0|no|false) return 0 ;;
    esac
    local newest stamp pkg other tol
    newest=$(find frontend/src -type f -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
    [ -n "${newest:-}" ] || return 0
    # Which package ANSWERS is a fact about the box, not about this invocation:
    # a server box does not have the desktop package installed.
    other=the-dorey-server
    [ "$DEB_PKG" = the-dorey-server ] && other=the-dorey
    stamp=""
    for pkg in "$DEB_PKG" "$other"; do
        stamp=$($SSH "$HOST" "stat -c %Y /var/lib/dpkg/info/$pkg.list 2>/dev/null || true" | tr -d '\r')
        [ -n "${stamp:-}" ] && break
    done
    if [ -z "${stamp:-}" ]; then
        # Not being able to date the package is not evidence of a stale bundle.
        echo "[parity] could not date the installed package — the bundle's age was not checked" >&2
        return 0
    fi
    tol="${THEDOREY_PARITY_STALE_TOLERANCE:-60}"
    if [ "$newest" -le $((stamp + tol)) ]; then
        echo "[parity] the box serves a bundle built from this tree (its install is newer than frontend/src)"
        return 0
    fi
    echo "[parity] the box is serving a bundle OLDER than this tree:" >&2
    echo "[parity]   newest frontend/src file: $(date -d "@$newest" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo "$newest")" >&2
    echo "[parity]   installed package stamped: $(date -d "@$stamp" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo "$stamp") (box clock)" >&2
    if [ "${THEDOREY_PARITY_STALE:-fail}" = warn ]; then
        echo "[parity] WARNING — a suite run now measures the OLD bundle, so a red verdict may be" >&2
        echo "[parity] the tree's markup against the box's build rather than a regression" >&2
        return 0
    fi
    echo "[parity] FAILED — a verdict here would be about code the box has never run" >&2
    echo "[parity] deploy the tree (./scripts/deploy-headless.sh), or set THEDOREY_PARITY_STALE=warn" >&2
    return 1
}

run_parity() {
    case "${THEDOREY_DEPLOY_PARITY:-1}" in
        0|no|off|false)
            echo "[parity] skipped (THEDOREY_DEPLOY_PARITY=${THEDOREY_DEPLOY_PARITY})"
            return 0 ;;
    esac
    local url="http://${LAN_IP:-$HOST}:$PORT"
    # Two specs (car-shopper's gone listing, music-song-about's ad tag) seed rows
    # through the gateway's `plugin:sql` and name the database by ABSOLUTE path;
    # `THEDOREY_APP_DATA` is the override they read for it. Without it they fall
    # back to THIS box's homedir — C:\Users\… on a Windows deploy box — and the
    # remote shell answers 500 for a path that only exists here (bench 2026-12-03:
    # both specs red for exactly that, on a build that never touched either page).
    # The gate knows which host it is measuring, so it says where that box's data
    # lives; a local deploy needs nothing because the spec's own default is right.
    local remote_app_data=""
    if [ -z "${THEDOREY_APP_DATA:-}" ] && [ "$LOCAL_DEPLOY" != 1 ]; then
        remote_app_data="$($SSH "$HOST" 'printf %s "$HOME/.local/share/com.leggett.thedorey"' 2>/dev/null || true)"
    fi
    # The box's own answer goes in a FILE, not just an env var: Git Bash rewrites
    # `THEDOREY_APP_DATA=/home/user/…` into `C:\Program Files\Git\home\derek\…`
    # before npx (or any of its workers) sees it — measured 2026-12-03, and
    # `MSYS2_ENV_CONV_EXCL` did not survive the npx → node → worker hop — so both
    # seeding specs named a database no box has. `e2e/app/box-paths.ts` reads this,
    # honours it only for the origin it names (a stale document cannot misdirect a
    # local run) and joins with `/` so a Windows deploy box cannot rewrite a Linux
    # path either. Gitignored: it is a fact about another machine, not source.
    if [ -n "$remote_app_data" ]; then
        printf '{"appUrl":"%s","appData":"%s"}\n' "$url" "$remote_app_data" > frontend/e2e-remote.json
        echo "[parity] the box's app data: $remote_app_data (frontend/e2e-remote.json)"
    else
        rm -f frontend/e2e-remote.json
    fi
    local config="${THEDOREY_DEPLOY_PARITY_CONFIG:-playwright.remote.config.ts}"
    local units=""
    if [ -n "${THEDOREY_PARITY_AUTO:-}" ]; then
        units="$(touched_unit_specs)"
        if [ -z "${THEDOREY_PARITY_SPEC:-}" ] && [ -z "$units" ]; then
            echo "[parity] --auto found nothing this tree changed: no live spec under"
            echo "[parity] frontend/e2e and no unit spec under frontend/src — name one with"
            echo "[parity] --spec, or run the suite without it"
            return 2
        fi
        # Both suites a frontend change touches: the unit specs it edited, then
        # only the live specs that changed. Neither is priced as the whole gate.
        if [ -n "$units" ]; then
            echo "[parity] --auto: this tree changed $(echo $units | wc -w | tr -d ' ') unit spec(s)"
            run_unit_specs "$units" || return 1
        fi
        if [ -z "${THEDOREY_PARITY_SPEC:-}" ]; then
            THEDOREY_PARITY_SPEC="$(touched_specs)"
        fi
        if [ -z "$THEDOREY_PARITY_SPEC" ]; then
            echo "[parity] --auto: no live spec changed — the unit specs above are this"
            echo "[parity] tree's whole verdict, so nothing is driven in a browser"
            return 0
        fi
        echo "[parity] --auto: this tree changed $(echo $THEDOREY_PARITY_SPEC | wc -w | tr -d ' ') live spec(s)"
    fi
    local spec="${THEDOREY_PARITY_SPEC:-}" spec_args=()
    # Several names are ONE Playwright filter each: a single argument holding
    # spaces matches no file at all, which would be a green run of nothing.
    [ -n "$spec" ] && read -r -a spec_args <<< "$spec"
    # Before the suite, not after: a stale bundle makes every verdict about the
    # wrong code, and finding that out two minutes later is the cost this removes.
    stale_bundle_check || return 1
    if [ ! -d frontend/node_modules ] || ! command -v npx >/dev/null 2>&1; then
        echo "[parity] no frontend/node_modules (or no npx) here — the live-app suite cannot run" >&2
        if [ "${THEDOREY_DEPLOY_PARITY_REQUIRED:-0}" = 1 ]; then
            echo "[parity] THEDOREY_DEPLOY_PARITY_REQUIRED=1, and this deploy shipped without a suite" >&2
            return 1
        fi
        echo "[parity] run it where the dev dependencies are installed:" >&2
        echo "        ( cd frontend && THEDOREY_APP_URL=$url npx playwright test --config=$config --project=chromium )" >&2
        return 0
    fi
    # A browser that renders no FRAME makes every `locator.click()` fail, because
    # Playwright judges an element STABLE across two animation frames. That is
    # how a green build read as a regression (bench 2026-11-22: zero frames on a
    # bare `about:blank` on this box, `gateway-parity` timing out at its own
    # `.click()`, while the same spec passed in 2.0 s under `xvfb-run --headed`).
    # So the gate asks a blank page first and, when the answer is zero, runs the
    # suite HEADED inside Xvfb — a real compositor — instead of paying two
    # minutes for clicks that cannot settle. The check exits 2 when it cannot
    # measure (no playwright, no browser), which is also a reason to go headed.
    local run_env=(THEDOREY_APP_URL="$url") run_prefix=()
    [ -n "$remote_app_data" ] && run_env+=(THEDOREY_APP_DATA="$remote_app_data")
    if ( cd frontend && node scripts/browser-frame-check.mjs ) >/dev/null 2>&1; then
        echo "[parity] browser frames: produced, so a click can settle"
    elif command -v xvfb-run >/dev/null 2>&1; then
        echo "[parity] this box's headless browser produced NO animation frames — every"
        echo "[parity] locator.click() would time out on its stability check, so the suite"
        echo "[parity] runs HEADED under xvfb-run instead (a real compositor)"
        run_env+=(THEDOREY_E2E_HEADED=1)
        run_prefix=(xvfb-run -a)
    else
        echo "[parity] WARNING: this box's headless browser produced no animation frames and" >&2
        echo "[parity] xvfb-run is missing — expect every click-driven spec to time out" >&2
    fi
    local log="${TMPDIR:-/tmp}/thedorey-parity-${VERSION:-live}.log"
    echo "[parity] the live-app suite against $url (log: $log)"
    local rc=0
    ( cd frontend && env ${run_env[@]+"${run_env[@]}"} ${run_prefix[@]+"${run_prefix[@]}"} \
        npx --no-install playwright test \
        --config="$config" --project=chromium ${spec_args[@]+"${spec_args[@]}"} ) >"$log" 2>&1 || rc=$?
    # The summary is the answer; the failing tests name themselves above it.
    grep -E '^[[:space:]]+[0-9]+ (passed|failed|skipped)|^[[:space:]]+[0-9]+\) ' \
        "$log" | tail -8 || true
    # A green verdict is the SUITE's, and this suite plays no channel: both
    # lineup specs (the playback sweep and the paused-station hold) are excluded
    # from this config because they open live CDNs and tuner transcodes under a
    # dozen other workers. Saying so is what stops "no regressions" reading as
    # "the pause held" — the 0.2.639 deploy's red was exactly that confusion,
    # the wrong way round.
    echo "[parity] not covered here: the lineup specs (playback sweep, paused-station hold)"
    echo "         ( cd frontend && THEDOREY_APP_URL=$url npm run e2e:lineup )"
    if [ "$rc" -ne 0 ]; then
        echo "[parity] FAILED — the build that went live above has a regression" >&2
        echo "[parity] the deploy DID land; this verdict is the suite's, not the install's" >&2
        echo "[parity] full log: $log" >&2
        return 1
    fi
    if [ -n "$spec" ]; then
        # A subset cannot be priced: the total floor, the per-file file check and
        # the counts all describe the WHOLE run, so printing them here would be
        # three claims about a suite that never ran.
        echo "[parity] spec filter(s): $spec — the total floor, the per-file check and the counts"
        echo "[parity] are not priced — a subset cannot be, so this settles those specs and nothing else"
        echo "[parity] no regressions in them — the live app answers them as this build wrote it"
        return 0
    fi
    # Green is the SUITE's verdict, and a suite that ran fewer tests than it has
    # is not one: a spec renamed out of `testDir`, a `testIgnore` that grew too
    # far, or a project filter that matched nothing leaves Playwright exiting 0
    # over a smaller set — or over skips alone — and "no regressions" would then
    # be a report about nothing. The floor is the measurement this repo has:
    # chromium only, ~85 tests, so a whole file dropping is visible while a
    # genuine removal is a number a person has to move on purpose.
    local passed floor
    passed=$(grep -oE '^[[:space:]]+[0-9]+ passed' "$log" | tail -1 | grep -oE '[0-9]+' || true)
    floor="${THEDOREY_DEPLOY_PARITY_MIN:-70}"
    if [ "${passed:-0}" -lt "$floor" ]; then
        echo "[parity] FAILED — ${passed:-0} test(s) ran and this suite has at least $floor" >&2
        echo "[parity] a spec that stopped matching testDir reads exactly like a green run here" >&2
        echo "[parity] if the removal was intended, lower THEDOREY_DEPLOY_PARITY_MIN in the same change" >&2
        echo "[parity] full log: $log" >&2
        return 1
    fi
    # The floor is a TOTAL, so it cannot see one FILE leave the run: a spec that
    # stops matching `testDir` (moved, renamed, an ignore rule that grew over it)
    # takes a handful of tests with it, and 82 against a floor of 70 is still
    # green. Asking Playwright `--list` would not see it either — it parses the
    # SAME config, so a file the config stopped matching is absent from both
    # lists. The expectation is therefore the TREE: every spec under
    # `frontend/e2e/app`, minus what the config DECLARES as ignored (its own
    # `testIgnore`, read from the config in use), must have produced a result in
    # this log.
    local expected missing="" f ignored
    # `grep -o` prints ONE MATCH PER LINE, and the exemption is a space-separated
    # `case` match: leaving the newlines in made every exempt spec look required,
    # so the first live run of this check failed a green suite on the two lineup
    # specs the config deliberately ignores (0.2.688 deploy, 2026-11-16).
    ignored=$(sed -n '/testIgnore: *\[/,/\]/p' "frontend/$config" 2>/dev/null \
        | grep -oE '[A-Za-z0-9._-]+\.spec\.ts' | tr '\n' ' ' || true)
    expected=$(find frontend/e2e/app -name '*.spec.ts' -printf '%f\n' 2>/dev/null | sort -u || true)
    if [ -z "$expected" ]; then
        echo "[parity] found no spec files under frontend/e2e/app — the per-file check did not run" >&2
        echo "[parity] (the total floor above still did)" >&2
    else
        for f in $expected; do
            case " $ignored " in *" $f "*) continue ;; esac
            grep -q "$f" "$log" || missing="$missing $f"
        done
        if [ -n "$missing" ]; then
            echo "[parity] FAILED — the suite holds these files and this run produced nothing from them:" >&2
            for f in $missing; do echo "[parity]   $f" >&2; done
            echo "[parity] a spec that stopped matching testDir, or that this run filtered out, is" >&2
            echo "[parity] exactly the silence a passing total hides. The config's own testIgnore is" >&2
            echo "[parity] exempt; a spec being removed on purpose is a change a person can see." >&2
            echo "[parity] full log: $log" >&2
            return 1
        fi
    fi
    # A spec file can still RUN and be a shadow of itself: a `test.skip` guard
    # that grew, a loop that stopped iterating, half a describe block lost to a
    # merge. The total floor cannot see it and neither can the file check, so
    # each file is PRICED against a baseline that lives in the tree.
    #
    # The count is tests that EXECUTED (passed or failed), never tests listed:
    # counting listed ones made a grown `test.skip` invisible, and a separate
    # "mostly skipped" rule then fired on `gateway-proxy.spec.ts`, which skips 3
    # of its 4 on a box by design (0.2.688 run, 2026-11-16). Executed-only makes
    # the skip case a COUNT DROP, which is the thing a baseline can judge, and
    # needs no opinion about why a test is skipped.
    # The baseline is in the TREE, so whether it still describes the specs that
    # are here needs no app — and a spec deleted or renamed leaves a line nothing
    # will ever compare, which reads exactly like a green run. The rule lives in
    # one script (the one CI runs, .github/workflows/frontend-checks.yml), so the
    # two cannot drift apart.
    local counts="frontend/e2e/app/parity-counts.txt" drop keep was n thin="" item
    drop="${THEDOREY_DEPLOY_PARITY_DROP:-0.5}"
    if [ "${THEDOREY_DEPLOY_PARITY_COUNTS:-}" = write ]; then
        : > "$counts"
        for f in $expected; do
            case " $ignored " in *" $f "*) continue ;; esac
            n=$(grep -cE "^[[:space:]]*(✓|✘).*${f//./\\.}:" "$log" || true)
            printf '%s %s\n' "$n" "$f" >> "$counts"
        done
        sort -k2 -o "$counts" "$counts"
        echo "[parity] wrote $counts ($(wc -l < "$counts" | tr -d ' ') file(s)) — commit it with the change"
    fi
    # The TREE check runs AFTER a write, never before one: it refuses a spec the
    # baseline does not price, and writing the baseline is exactly how a NEW spec
    # gets priced — so checking first made the documented command unable to add
    # one at all (0.2.739: `youtube.spec.ts` was unpriced, the check said so, and
    # PARITY_COUNTS=write never got the chance to fix it).
    if command -v node >/dev/null 2>&1 && [ -f frontend/scripts/check-parity-counts.mjs ]; then
        local tree_rc=0 tree_out=""
        tree_out=$( ( cd frontend && node scripts/check-parity-counts.mjs ) 2>&1 ) || tree_rc=$?
        if [ "$tree_rc" != 0 ]; then
            echo "[parity] FAILED — the counts baseline and the spec tree disagree:" >&2
            printf '%s\n' "$tree_out" | grep -E '^!' | sed 's/^/[parity] /' >&2 || true
            echo "[parity] full log: $log" >&2
            return 1
        fi
        printf '%s\n' "$tree_out" | grep -m1 '^\[parity-counts\]' || true
    else
        echo "[parity] no node here, so the counts baseline was not checked against the tree" >&2
    fi
    if [ -f "$counts" ]; then
        for f in $expected; do
            case " $ignored " in *" $f "*) continue ;; esac
            n=$(grep -cE "^[[:space:]]*(✓|✘).*${f//./\\.}:" "$log" || true)
            was=$(awk -v k="$f" '$2==k{print $1; exit}' "$counts")
            if [ -n "${was:-}" ] && [ "$was" -ge 2 ]; then
                keep=$(awk -v w="$was" -v d="$drop" 'BEGIN{k=w*(1-d); i=int(k); if (i<k) i++; print i}')
                if [ "$n" -lt "$keep" ]; then
                    thin="$thin|$f($n of $was executed)"
                fi
            fi
        done
        if [ -n "$thin" ]; then
            echo "[parity] FAILED — these files still ran, with far fewer tests than the tree expects:" >&2
            echo "${thin#|}" | tr '|' '\n' | sed 's/^/[parity]   /' >&2
            echo "[parity] a skip guard that grew, or a describe block a merge ate, reads as a green" >&2
            echo "[parity] run; a removal on purpose means rewriting frontend/e2e/app/parity-counts.txt" >&2
            echo "[parity]   THEDOREY_DEPLOY_PARITY_COUNTS=write ./scripts/deploy-headless.sh --parity-only" >&2
            echo "[parity] full log: $log" >&2
            return 1
        fi
    else
        echo "[parity] no frontend/e2e/app/parity-counts.txt — per-file test counts were not priced" >&2
    fi
    echo "[parity] no regressions — the live app answers the suite as this build wrote it"
    echo "[parity] $passed test(s) ran (floor $floor)"
}

# --- the assistant hears the box, against the build that went live -----------
# The suite drives pages; nothing in it speaks at the microphone. The voice path
# is the one that fails SILENTLY — a capture device the browser refuses, a
# whisper venv nobody installed, a wake match that stopped firing all look like
# an assistant that needs a louder room — so the deploy replays a recorded wake
# phrase through Chromium's fake capture device and asserts that the page woke.
#
# Exit 2/3 from the bench is "this machine cannot measure" (the headless-shell
# trap is one of them) and stays a WARNING, exactly as an un-runnable suite
# does. Exit 1 is the assistant staying dormant, which FAILS the gate: a box
# that has stopped hearing its own name is the state nobody notices.
run_voice() {
    case "${THEDOREY_DEPLOY_VOICE:-1}" in
        0|no|off|false)
            echo "[voice] skipped (THEDOREY_DEPLOY_VOICE=${THEDOREY_DEPLOY_VOICE})"
            return 0 ;;
    esac
    if [ ! -f scripts/voice-wake-check.sh ] || [ ! -d frontend/node_modules/playwright ] \
        || ! command -v node >/dev/null 2>&1; then
        echo "[voice] needs node, frontend/node_modules and scripts/voice-wake-check.sh — cannot run here" >&2
        if [ "${THEDOREY_DEPLOY_VOICE_REQUIRED:-0}" = 1 ]; then
            echo "[voice] THEDOREY_DEPLOY_VOICE_REQUIRED=1, and this deploy shipped without the bench" >&2
            return 1
        fi
        echo "[voice] run it where the dev dependencies are installed:" >&2
        echo "        ./scripts/voice-wake-check.sh http://${LAN_IP:-$HOST}:$PORT" >&2
        return 0
    fi
    local url="http://${LAN_IP:-$HOST}:$PORT"
    local log="${TMPDIR:-/tmp}/thedorey-voice-${VERSION:-live}.log"
    echo "[voice] a wake phrase at $url, through the browser's own capture stack (log: $log)"
    local rc=0
    bash scripts/voice-wake-check.sh "$url" >"$log" 2>&1 || rc=$?
    if [ "$rc" = 2 ]; then
        # Exit 2 is TWO different verdicts and naming the wrong one sends the
        # reader after the wrong thing: a page this machine could not LOAD says
        # nothing about secure contexts (bench 2026-11-12: a goto timeout from
        # the Windows box was announced as a microphone problem, and the same
        # clip was heard on the box in 17.6 s), and a plain-http LAN origin — not
        # a secure context, so no page there can open a microphone — says nothing
        # about the box. Either way the measurement is made where the screen is:
        # the host, whose clone carries node_modules and a Playwright browser.
        if grep -qi 'could not load' "$log"; then
            echo "[voice] $url would not load from this machine — asking the host, where the kiosk paints it"
        else
            echo "[voice] $url cannot capture audio (a LAN http origin is not a secure context) — asking the host"
        fi
        local host_log="${TMPDIR:-/tmp}/thedorey-voice-${VERSION:-live}-host.log"
        local simulated=0
        rc=0
        if [ "${THEDOREY_DEPLOY_VOICE_BROWSER:-on}" = off ]; then
            # The WARN arm is the one that says "the page loads and the BROWSER
            # did not", and it is only reachable when the host cannot run
            # Playwright — which used to mean moving node_modules by hand to
            # prove it. Simulating it is honest as long as it SAYS so: the
            # gateway probe below is real, and the verdict beside it is not a
            # measurement of the box.
            simulated=1
            rc=3
            echo "[voice] THEDOREY_DEPLOY_VOICE_BROWSER=off — treating the host's browser as unavailable on purpose" >&2
        else
            $SSH "$HOST" "cd '$REMOTE_DIR' && bash scripts/voice-wake-check.sh http://127.0.0.1:$PORT" \
                >"$host_log" 2>&1 || rc=$?
        fi
        if [ "$rc" != 0 ] && [ "$rc" != 1 ]; then
            echo "[voice] the bench could not measure on the host either (exit $rc) — asking the gateway itself" >&2
            if [ "$simulated" = 1 ]; then
                echo "[voice] that exit 3 is SIMULATED (no browser was run on the host); the probe below is real" >&2
            else
                # The bench's own last lines say WHICH "cannot measure" it was; the
                # tool hint below is only true for the missing-tool case (exit 3).
                tail -3 "$host_log" | sed 's/^/[voice] /' >&2 || true
                if [ "$rc" = 3 ]; then
                    echo "[voice] exit 3 is a missing tool: node, frontend/node_modules and a" >&2
                    echo "[voice] Playwright browser in $REMOTE_DIR" >&2
                fi
            fi
            # "A browser could not load it" and "nothing is serving it" are
            # different failures and only one of them is the deploy's: curl
            # states the http status, a browser that timed out does not. The
            # gate used to end both ways with "the deploy is unaffected" —
            # bench 2026-11-16 — over a gateway that answered the page in 1.5 ms
            # while every browser on the box failed to open it, which is a
            # warning standing on an unmeasured claim. So ask the gateway.
            local probe code elapsed
            probe=$($SSH "$HOST" "curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 20 http://127.0.0.1:$PORT/" 2>/dev/null | tr -d '\r')
            code=${probe%% *}
            elapsed=${probe##* }
            if [ "$code" != "200" ]; then
                echo "[voice] FAILED — the gateway on $HOST did not serve the page (http ${code:-no answer})" >&2
                echo "[voice] that is the box, not the browser: nothing on :$PORT answers what a kiosk" >&2
                echo "[voice] would paint, so the assistant cannot be heard on it either. Check the unit:" >&2
                echo "[voice]   systemctl --user status thedorey-headless; journalctl --user -u thedorey-headless" >&2
                echo "[voice] the deploy DID land; this verdict is the SERVING path's, not the install's" >&2
                echo "[voice] full log: $host_log" >&2
                return 1
            fi
            echo "[voice] the gateway serves the page (200 in ${elapsed}s), so the page loads and the" >&2
            echo "[voice] BROWSER did not — the assistant was not measured here, which is not a verdict" >&2
        fi
        log="$host_log"
    fi
    grep -E '^(capture|phrase|awake|heard|state|action|toast) ' "$log" | sed 's/^/[voice] /' || true
    if [ "$rc" = 0 ]; then
        echo "[voice] the assistant heard it and opened"
        return 0
    fi
    if [ "$rc" = 2 ] || [ "$rc" = 3 ]; then
        echo "[voice] could not measure on this machine (bench exit $rc) — the deploy is unaffected" >&2
        if [ "${THEDOREY_DEPLOY_VOICE_REQUIRED:-0}" = 1 ]; then return 1; fi
        return 0
    fi
    {
        echo "[voice] FAILED — the assistant stayed dormant on its wake word"
        echo "[voice] that is this build OR the box: About says whether speech-to-text is"
        echo "[voice] installed, and the bench's own diagnostics below say which stage ran"
        echo "[voice] the deploy DID land; this verdict is the voice path's, not the install's"
        echo "[voice] full log: $log"
        # The bench's own reason, inline: a verdict without it sends the next
        # person to the log to find out whether the mic, whisper or the page was
        # the problem.
        tail -6 "$log" | sed 's/^/[voice]   /' || true
    } >&2
    return 1
}

# --- the MCP argument shapes, against the installed binary -------------------
# The ONE surface a browser suite cannot reach: the app's own MCP server is a
# separate process (`--mcp-server`), so the parity suite proves the gateway and
# this proves the toolset. The bug class is a REFUSED CALL — a model writes
# `{"limit":"10"}` or `{"dryRun":"false"}` and a strict type answers "bad
# arguments" — and no page exercises a tool call. It runs ON the host, because
# the binary and the database live there, and it is READ-ONLY by construction:
# the script refuses a plan entry that would write.
run_mcp_args() {
    case "${THEDOREY_DEPLOY_MCP:-1}" in
        0|no|off|false)
            echo "[mcp] skipped (THEDOREY_DEPLOY_MCP=${THEDOREY_DEPLOY_MCP})"
            return 0 ;;
    esac
    MCP_VERDICT=ok
    local bin="/usr/bin/thedorey-server" other="/usr/bin/thedorey"
    if [ "${THEDOREY_DEPLOY_PACKAGE:-desktop}" = desktop ]; then
        bin="/usr/bin/thedorey"; other="/usr/bin/thedorey-server"
    fi
    echo "[mcp] argument shapes against $HOST:$bin"
    local out="" rc=0
    # The other package's name is the FALLBACK: which binary is installed and
    # which variable ran the deploy are different facts (a server deploy with
    # the default set, or a hand-installed swap), and a check that refuses to
    # look at the binary that IS there measures nothing.
    out=$($SSH "$HOST" bash -s -- "$REMOTE_DIR/scripts/mcp-arg-check.py" "$bin" "$other" <<'REMOTE'
set -u
script=$1 bin=$2 alt=$3
if [ ! -x "$bin" ] && [ -x "$alt" ]; then bin=$alt; fi
[ -x "$bin" ] || { echo "missing $2 (and $3)"; exit 3; }
command -v python3 >/dev/null 2>&1 || { echo "no python3 on this host"; exit 3; }
[ -f "$script" ] || { echo "missing $script"; exit 3; }
unit=$(systemctl --user cat thedorey-headless 2>/dev/null | grep -E '^ExecStart' || true)
db=$(printf '%s\n' "$unit" | sed -n 's/.*--db[= ]"\?\([^" ]*\)"\?.*/\1/p')
rec=$(printf '%s\n' "$unit" | sed -n 's/.*--recordings[= ]"\?\([^" ]*\)"\?.*/\1/p')
[ -n "${db:-}" ] || db="$HOME/.local/share/com.leggett.thedorey/thedorey.db"
[ -n "${rec:-}" ] || rec="$HOME/thedorey-recordings"
exec python3 "$script" --binary "$bin" --db "$db" --recordings "$rec"
REMOTE
    ) || rc=$?
    printf '%s\n' "$out" | grep -E '^\[mcp\]|^  (ok|FAIL)|^all ' | tail -8 || true
    if [ "$rc" = 3 ]; then
        # Not being able to MEASURE is not evidence of a broken toolset.
        echo "[mcp] could not run the check: $(printf '%s\n' "$out" | tail -1)" >&2
        MCP_VERDICT="could not run"
        if [ "${THEDOREY_DEPLOY_MCP_REQUIRED:-0}" = 1 ]; then MCP_VERDICT="FAILED"; return 1; fi
        return 0
    fi
    if [ "$rc" -ne 0 ]; then
        MCP_VERDICT="FAILED"
        echo "[mcp] FAILED — a tool refused the shape a model writes" >&2
        printf '%s\n' "$out" | grep -E '^  FAIL|^- |^! ' | head -8 >&2 || true
        echo "[mcp] the deploy DID land; this verdict is the toolset's, not the install's" >&2
        return 1
    fi
    # "Every advertised tool accepted every shape" is also true of a child that
    # advertised NO tools, and of a plan that lost entries: the check's own exit
    # status cannot tell a toolset from an empty one. The count it prints is the
    # measurement, so it gets a floor.
    local tools min
    tools=$(printf '%s\n' "$out" | grep -oE '^all [0-9]+ advertised' | grep -oE '[0-9]+' | tail -1 || true)
    min="${THEDOREY_DEPLOY_MCP_MIN:-20}"
    if [ "${tools:-0}" -lt "$min" ]; then
        MCP_VERDICT="FAILED"
        echo "[mcp] FAILED — the child advertised ${tools:-0} tool(s); this build ships at least $min" >&2
        echo "[mcp] a server that advertises nothing passes a shapes-only check, which is the hole" >&2
        echo "[mcp] if the removal was intended, lower THEDOREY_DEPLOY_MCP_MIN in the same change" >&2
        return 1
    fi
    echo "[mcp] every advertised tool accepted every shape the check tried"
    echo "[mcp] $tools tool(s) advertised (floor $min)"
}

# --- --parity-only: settle a verdict, change nothing -------------------------
# A suite verdict is about the BUILD, not about the install: when the failure was
# the spec itself (a fix in frontend/e2e), the box does not need rebuilding to
# learn that the build is fine — but without this the only way to settle a red
# verdict was to ship the whole tree again, which cuts whatever is recording for
# nothing. This re-runs both gates against what $HOST serves NOW: it ships no
# tree, builds no deb, installs nothing and restarts no unit. It exits on the
# gates' own verdict, exactly as the tail of a real deploy does.
# The gate record exists because a deploy that INSTALLED and then died leaves
# every other trace looking finished: the deb is on disk, the unit restarted,
# `Deployed` printed, and only the gates are missing (bench 2026-11-16: 0.2.695
# went live exactly that way and the parity/voice/MCP section never ran). It is
# written ONLY once every enabled gate has RETURNED, so its absence for the
# installed version is the evidence — and it outlives the process that forgot.
gates_canary() {
    $SSH "$HOST" "bash -s" <<'REMOTE'
set -u
D="$HOME/.local/share/com.leggett.thedorey"
installed=$(dpkg-query -W -f='${Version}' the-dorey-server 2>/dev/null || true)
[ -n "$installed" ] || installed=$(dpkg-query -W -f='${Version}' the-dorey 2>/dev/null || true)
[ -n "$installed" ] || { echo "cannot-ask"; exit 0; }
if [ ! -f "$D/deploy-gates.json" ]; then echo "none $installed"; exit 0; fi
python3 - "$D/deploy-gates.json" "$installed" <<'PY'
import json, sys
path, installed = sys.argv[1], sys.argv[2]
try:
    rows = json.load(open(path))
except Exception:
    rows = []
if not isinstance(rows, list):
    rows = []
if any(isinstance(r, dict) and r.get("version") == installed for r in rows):
    print("ok %s" % installed)
else:
    newest = rows[0].get("version") if rows and isinstance(rows[0], dict) else "none"
    print("gap %s %s" % (installed, newest))
PY
REMOTE
}

gates_canary_report() {
    local answer state installed newest
    answer="$(gates_canary | tr -d '\r')"
    state="${answer%% *}"
    installed="${answer#* }"
    case "$state" in
        ok)
            echo "[gates] $installed is gate-verified on $HOST" ;;
        gap)
            newest="${installed#* }"; installed="${installed%% *}"
            echo "[gates] WARNING: $installed is installed here and its gate section never" >&2
            echo "[gates] reported (the newest record is $newest) — the run that installed it" >&2
            echo "[gates] ended before parity/voice/mcp finished. This run records its own." >&2 ;;
        none)
            echo "[gates] no gate record on this box yet — $installed has never been" >&2
            echo "[gates] gate-verified here. This run starts the record." >&2 ;;
        *)
            echo "[gates] could not read the gate record on $HOST" ;;
    esac
}

# What this run actually verified, from the same env vars that gate the steps:
# a skipped gate is recorded as SKIPPED, never as a pass it did not earn.
gate_summary() {
    local parts=""
    case "${THEDOREY_DEPLOY_PARITY:-1}" in
        0|no|off|false) parts="parity skipped" ;;
        *) parts="parity ok" ;;
    esac
    case "${THEDOREY_DEPLOY_VOICE:-1}" in
        0|no|off|false) parts="$parts · voice skipped" ;;
        *) parts="$parts · voice ok" ;;
    esac
    case "${THEDOREY_DEPLOY_MCP:-1}" in
        0|no|off|false) parts="$parts · mcp skipped" ;;
        # What the step ANSWERED, not what the env var allowed: a failing check
        # used to be recorded as "mcp ok" because the record was built from the
        # setting, which is a pass the run did not earn (bench 2026-11-17).
        *) parts="$parts · mcp ${MCP_VERDICT:-ok}" ;;
    esac
    printf '%s' "$parts"
}

# A run narrowed to named specs is NOT the gate: it executes a slice of the
# parity suite, so it must never leave a record that reads "parity ok" — that is
# exactly the overstatement the record exists to prevent (bench 2026-11-16: a
# --spec run of 16 tests wrote a full record for the version it happened to
# touch). --auto narrows too, so it takes the same branch.
gates_narrowed() {
    [ -n "${THEDOREY_PARITY_SPEC:-}" ]
}

record_gates() {
    local version="$1" summary="$2" payload
    payload="$(printf '%s' "$summary" | base64 | tr -d '\n')"
    $SSH "$HOST" "bash -s" <<REMOTE
set -u
D="\$HOME/.local/share/com.leggett.thedorey"
mkdir -p "\$D"
python3 - "\$D/deploy-gates.json" "\$(date +%s%3N)" '$version' "\$(printf '%s' '$payload' | base64 -d)" <<'PY'
import json, os, sys
path, now, version, summary = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
try:
    rows = json.load(open(path))
    if not isinstance(rows, list):
        rows = []
except Exception:
    rows = []
rows.insert(0, {"atMs": now, "version": version, "gates": summary})
tmp = path + ".tmp"
json.dump(rows[:20], open(tmp, "w"), indent=1)
os.replace(tmp, path)
print("[gates] recorded " + version + " — " + summary)
PY
REMOTE
}

# --- --local: build, install and restart on THIS box -------------------------
# The remote flow ships a tree and lets the HOST build it. Here the tree is
# already the one that builds: `scripts/build-server-deb.sh` (or the desktop
# script) runs in this clone, the deb it stages is installed with apt, the unit
# that owns the app is restarted, and the process proving the deploy is the
# build that ANSWERS rather than the one it replaced.
# A recording in flight is handled exactly as on a remote box: REPORTED first,
# and waited for before the install when it ends soon.
local_recordings_query() {
    python3 - "$PORT" <<'PY'
import json, sys, time, urllib.request

port = sys.argv[1]
request = urllib.request.Request(
    "http://127.0.0.1:%s/__lan/ipc/dvr_schedules_list" % port,
    data=b"{}",
    headers={"content-type": "application/json"},
    method="POST",
)
try:
    with urllib.request.urlopen(request, timeout=10) as response:
        rows = json.loads(response.read().decode())
except Exception as err:  # noqa: BLE001  # an unreachable app is not a reason to refuse
    print("state=unknown")
    print("the gateway on :%s did not answer (%s)" % (port, err))
    raise SystemExit
if not isinstance(rows, list):
    print("state=unknown")
    print("dvr_schedules_list answered %s, not a list" % type(rows).__name__)
    raise SystemExit
live = [r for r in rows if isinstance(r, dict) and r.get("status") == "recording"]
if not live:
    print("state=none")
    print("%d schedule row(s), none recording" % len(rows))
    raise SystemExit
print("state=busy")
ends = []
for row in live:
    end = row.get("end_time_ms")
    ends.append(end if isinstance(end, (int, float)) else 0)
    when = ""
    if isinstance(end, (int, float)) and end > 0:
        when = " - ends %s" % time.strftime("%H:%M", time.localtime(end / 1000.0))
    print("%s (%s)%s" % (row.get("show_title") or "?", row.get("channel_name") or "?", when))
if all(end > 0 for end in ends):
    print("maxttl=%d" % max(1, int(max(ends) / 1000.0 - time.time())))
else:
    print("maxttl=unknown")
PY
}

# The recording report a local deploy needs, read here rather than through
# `report_recordings` — that helper lives inside `deploy()`, so a local run
# cannot call it (found the first time --local ran: "report_recordings: command
# not found"). Same answers, same meanings: a restart SIGKILLs the unit's whole
# cgroup and the airing comes back as one joined capture only if the engine was
# running, so a capture that ends within the budget is WAITED FOR.
local_recordings() {
    local label="$1" allow_wait="${2:-}" budget="${THEDOREY_DEPLOY_WAIT_SECS:-120}" out ttl
    echo "[$label] checking for a recording in flight"
    out="$(local_recordings_query | tr -d '\r')"
    case "$out" in
        state=none*)
            CUT_OUTCOME=none
            CUT_WAITED=0
            CUT_ROWS=""
            echo "[$label] nothing recording ($(printf '%s\n' "$out" | sed -n '2p'))"
            return 0 ;;
        state=unknown*)
            # Failing to ASK is an outcome of its own: `none` would claim nothing
            # was in flight, which is the one thing this run could not see.
            CUT_OUTCOME=unknown
            CUT_WAITED=0
            CUT_ROWS=""
            echo "[$label] WARNING: could not ask what is recording:"
            printf '%s\n' "$out" | sed 's/^/         /'
            return 0 ;;
    esac
    CUT_OUTCOME=cut
    CUT_WAITED=0
    CUT_ROWS="$(printf '%s\n' "$out" | sed '1d;/^maxttl=/d')"
    printf '%s\n' "$out" | sed '1d;/^maxttl=/d;s/^/         /'
    if [ "${THEDOREY_DEPLOY_REFUSE_ON_RECORDING:-0}" = 1 ]; then
        echo "[$label] REFUSING to restart $UNIT — a scheduled recording is in flight" >&2
        return 1
    fi
    ttl="$(printf '%s\n' "$out" | sed -n 's/^maxttl=//p' | head -1)"
    if [ "$allow_wait" = wait ] && [ -n "$ttl" ] && [ "$ttl" -gt 0 ] && [ "$ttl" -le "$budget" ]; then
        echo "[$label] it ends in ${ttl}s — waiting for it instead of cutting it"
        CUT_OUTCOME=waited
        CUT_WAITED="$ttl"
        sleep $((ttl + 20))
        out="$(local_recordings_query | tr -d '\r')"
        case "$out" in
            state=none*)
                # They finished during the wait, so this deploy cuts none of
                # them and the record says so instead of naming rows it spared.
                echo "[$label] the capture finished while waiting — nothing is cut"
                CUT_OUTCOME=none
                CUT_WAITED=0
                CUT_ROWS="" ;;
            *) echo "[$label] WARNING: still recording after the wait — the restart cuts it" ;;
        esac
    fi
    return 0
}

# --- the one thing a restart can leave silent -------------------------------
# A deploy restarts the unit that paints the TV. On a kiosk box the session then
# runs `scripts/thedorey-kiosk-audio`, which unmutes what it can; what it cannot
# fix is a box with NO sound server, and that box comes back silent with nothing
# in the deploy's log saying why. The verdict lives in its own script so it can
# be exercised without a box (`deploy-audio-check`), and the refusal only fires
# for a KIOSK: a headless host has no screen to be silent on.
audio_check() {
    local rc=0
    case "${THEDOREY_DEPLOY_AUDIO:-1}" in
        0|no|off|false)
            echo "[audio] skipped (THEDOREY_DEPLOY_AUDIO=0)"
            return 0
            ;;
    esac
    $SSH "$HOST" "bash '$REMOTE_DIR/scripts/deploy-audio-check'" || rc=$?
    return "$rc"
}

deploy_local() {
    local started log deb i code pid start stamp
    started=$(date +%s)
    command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null || {
        echo "[local] installing a deb here needs sudo without a password" >&2
        return 1
    }
    local_recordings pre-build
    log=/tmp/thedorey-local-build.log
    echo "[local] building the $PACKAGE package in $(pwd) (log: $log)"
    # `bash` explicitly: this repo is checked out on Windows too, where a shell
    # script comes back without its exec bit and `./scripts/…` is "Permission
    # denied" rather than a build (found the first time --local ran here).
    if ! bash "$BUILD_SCRIPT" >"$log" 2>&1; then
        echo "[local] the build FAILED — nothing was installed; read $log" >&2
        tail -n 12 "$log" >&2 || true
        return 1
    fi
    deb="$(ls -t $DEB_GLOB 2>/dev/null | head -1)"
    [ -n "$deb" ] || { echo "[local] the build produced no deb matching $DEB_GLOB" >&2; return 1; }
    echo "[local] built $(basename "$deb") in $(($(date +%s) - started))s"
    # The pre-INSTALL look is the one the record keeps, exactly as remotely: it is
    # the last look before dpkg stops the unit.
    local_recordings pre-install wait
    audio_check || return 1
    sudo -n apt install -y --reinstall "./$deb" >/tmp/thedorey-local-install.log 2>&1 || {
        echo "[local] apt refused the install — read /tmp/thedorey-local-install.log" >&2
        tail -n 8 /tmp/thedorey-local-install.log >&2 || true
        return 1
    }
    VERSION="$(dpkg-query -W -f='${Version}' "$DEB_PKG" 2>/dev/null || true)"
    systemctl --user daemon-reload || true
    systemctl --user restart "$UNIT" || { echo "[local] could not restart $UNIT" >&2; return 1; }
    # The kiosk is only the SCREEN on a browser kiosk (this process is the
    # engine) and the app itself on a native one — either way a restart is what
    # paints the bundle this deb just embedded.
    if [ -n "$(systemctl list-unit-files 'thedorey-kiosk*' 2>/dev/null | head -1)" ]; then
        if sudo -n systemctl restart thedorey-kiosk >/dev/null 2>&1; then
            echo "[local] restarted thedorey-kiosk (the screen)"
        else
            echo "[local] note: thedorey-kiosk did not restart — the screen keeps the old bundle"
        fi
    fi
    code=""
    for i in $(seq 1 30); do
        code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
        [ "$code" = 200 ] && break
        sleep 1
    done
    if [ "$code" != 200 ]; then
        echo "[local] the gateway is not answering on :$PORT (http ${code:-none})" >&2
        systemctl --user status "$UNIT" --no-pager -n 15 >&2 || true
        return 1
    fi
    # "Deployed" must be the build that ANSWERS: dpkg writes the package's file
    # list as it lays the package down, and /proc/<pid>'s own stamp is the process
    # start, so a process older than the package is the PREVIOUS binary still
    # serving (the kiosk-browser trap in another shape).
    if [ "$PACKAGE" = server ]; then pid="$(pgrep -x thedorey-server | head -1)"; else pid="$(pgrep -x thedorey | head -1)"; fi
    start="$(stat -c %Y "/proc/${pid:-none}" 2>/dev/null || true)"
    stamp="$(stat -c %Y "/var/lib/dpkg/info/$DEB_PKG.list" 2>/dev/null || true)"
    if [ -n "${pid:-}" ] && [ -n "${start:-}" ] && [ -n "${stamp:-}" ] && [ "$start" -lt "$stamp" ]; then
        echo "[local] $UNIT is serving the PREVIOUS binary: it started $(date -d "@$start" '+%H:%M:%S') and the package was laid down $(date -d "@$stamp" '+%H:%M:%S')" >&2
        return 1
    fi
    echo "Deployed $VERSION — serving http://127.0.0.1:$PORT/ ($UNIT: $(systemctl --user is-active "$UNIT"))"
    # EVERY deploy writes the record, `--local` included. Both writers used to
    # live INSIDE `deploy()`, which the local path never enters, so local
    # deploys left `deploy-cuts.json` and the version ledger frozen at the last
    # remote one (bench 2026-11-19: 0.2.758 while the box ran 0.2.785) — and
    # `library-resumed`'s upper bound is the record's newest entry, so it failed
    # a page whose sections were right.
    record_cuts
    record_version
    # The crate is rebuilt whether or not any Rust changed: sync-app-version stamps
    # a new version into Cargo.toml, which moves the crate's fingerprint, and the
    # Angular bundle is embedded in the binary besides. Measured on media-box
    # 2026-11-18: a YouTube-page-only change still ran `Compiling thedorey` for
    # ~4 min, so this does NOT claim a saving it cannot make.
    echo "[local] freeze to serving: $(($(date +%s) - started))s (the crate is rebuilt even for a frontend-only change: every deploy moves the version stamp in Cargo.toml and embeds the bundle)"
}

if [ "$PARITY_ONLY" = 1 ]; then
    LAN_IP="$($SSH "$HOST" "hostname -I 2>/dev/null | awk '{print \$1}'" | tr -d '\r')"
    # Which package ANSWERS is a fact about the box, not about this invocation:
    # DEB_PKG follows THEDOREY_DEPLOY_PACKAGE (desktop by default) and a box
    # swapped to the server package — the usual headless shape — does not have
    # the desktop one, so the other name is the fallback, exactly as
    # run_mcp_args treats the binary. Without it this printed "build live" on
    # every server box (bench 2026-11-12) while dpkg had the version all along.
    OTHER_PKG=the-dorey-server
    [ "$DEB_PKG" = the-dorey-server ] && OTHER_PKG=the-dorey
    VERSION=""
    for pkg in "$DEB_PKG" "$OTHER_PKG"; do
        VERSION="$($SSH "$HOST" "dpkg-query -W -f='\${Version}' '$pkg' 2>/dev/null || true" | tr -d '\r')"
        [ -n "$VERSION" ] && break
    done
    VERSION="${VERSION:-live}"
    echo "[parity-only] re-running the gates against what $HOST serves now (build $VERSION)"
    echo "[parity-only] nothing is shipped, built, installed or restarted"
    gates_canary_report
    run_parity || exit 1
    run_voice || exit 1
    run_mcp_args || exit 1
    if gates_narrowed; then
        echo "[gates] not recorded — this run verified $(echo $THEDOREY_PARITY_SPEC | wc -w | tr -d ' ') spec file(s),"
        echo "[gates] not the gate; the record keeps naming the last FULL gate"
    else
        record_gates "$VERSION" "$(gate_summary)"
        echo "[gates] verified $VERSION — $(gate_summary)"
    fi
    exit 0
fi

gates_canary_report
if [ "$LOCAL_DEPLOY" = 1 ]; then
    deploy_local || exit 1
else
    deploy
fi
run_parity || exit 1
run_voice || exit 1
run_mcp_args || exit 1
if gates_narrowed; then
    echo "[gates] not recorded — this run verified $(echo $THEDOREY_PARITY_SPEC | wc -w | tr -d ' ') spec file(s),"
    echo "[gates] not the gate; the record keeps naming the last FULL gate"
else
    record_gates "$VERSION" "$(gate_summary)"
    echo "[gates] verified $VERSION — $(gate_summary)"
fi
