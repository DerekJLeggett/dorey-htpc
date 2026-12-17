#!/usr/bin/env bash
# Daily health check for the voice assistant: have turns started timing out
# again, and is this box swapping the model out?
#
# It reads the shell's own `[voice]` journal lines — one per planned turn,
# written by `ollama_voice_intent` — plus the live memory picture, prints one
# report, and exits 1 when something moved the wrong way. Under the timer
# (scripts/thedorey-voice-health.timer) that verdict is the journal entry at
# `journalctl --user -u thedorey-voice-health`.
#
# Two deliberate choices:
#   * the verdict judges a RECENT window, and never across a restart of the
#     shell: a timeout from before a deploy is a statement about other code
#     (`[lan] web interface on` is the floor, so a fresh boot starts clean).
#   * `--min-turns` is how many judged turns it wants before calling anything
#     a regression, because one timeout in a quiet hour is not evidence.
#
# Usage: voice-health-check.sh [options]
#   --hours N                window to report on                    (24)
#   --recent-hours N         window the verdict judges              (12)
#   --min-turns N            recent turns needed to judge            (3)
#   --max-timeout-share F    allowed share of recent timeouts       (0.2)
#   --max-llama-swap-mb N    llama-server allowed in swap           (256)
#   --max-swap-used-mb N     whole box allowed in swap             (6144)
#   --min-available-mb N     MemAvailable floor                     (512)
#   --recent-median-ms N     median turn time that is too slow     (15000)
#   --journal-file FILE      read a saved dump instead of journalctl (tests)
#   --unit NAME              systemd user unit (thedorey-headless)
#
# Exit: 0 healthy, 1 a regression, 2 the check could not run.
set -uo pipefail

UNIT=thedorey-headless
HOURS=24
RECENT=12
MIN_TURNS=3
SHARE=0.2
MAX_LLAMA_SWAP=256
# The MODEL is the thing that must not be on disk: measured 2026-11-19, a box
# with `llama-server` fully resident (0 MB swapped) still held ~1.8 GB of idle
# pages from other processes in swap, which is harmless on an NVMe. So the
# whole-box figure is a thrash backstop, and the llama-server figure is the one
# that means the model is decoding from disk.
MAX_SWAP=6144
MIN_AVAILABLE=512
MAX_MEDIAN_MS=15000
SRC=""

while [ $# -gt 0 ]; do
    case "$1" in
        --hours) HOURS=${2:-}; shift 2 ;;
        --recent-hours) RECENT=${2:-}; shift 2 ;;
        --min-turns) MIN_TURNS=${2:-}; shift 2 ;;
        --max-timeout-share) SHARE=${2:-}; shift 2 ;;
        --max-llama-swap-mb) MAX_LLAMA_SWAP=${2:-}; shift 2 ;;
        --max-swap-used-mb) MAX_SWAP=${2:-}; shift 2 ;;
        --min-available-mb) MIN_AVAILABLE=${2:-}; shift 2 ;;
        --recent-median-ms) MAX_MEDIAN_MS=${2:-}; shift 2 ;;
        --journal-file) SRC=${2:-}; shift 2 ;;
        --unit) UNIT=${2:-}; shift 2 ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        *) echo "voice-health: unknown option: $1" >&2; exit 2 ;;
    esac
done

for v in HOURS RECENT MIN_TURNS MAX_MEDIAN_MS; do
    case "${!v}" in ''|*[!0-9]*) echo "voice-health: --${v,,} must be a number" >&2; exit 2 ;; esac
done

if [ -n "$SRC" ]; then
    [ -r "$SRC" ] || { echo "voice-health: cannot read $SRC" >&2; exit 2; }
    LINES=$(grep -E '\[voice\]|web interface on' "$SRC" || true)
else
    command -v journalctl >/dev/null || { echo "voice-health: no journalctl here" >&2; exit 2; }
    LINES=$(journalctl --user -u "$UNIT" --since "-${HOURS} hours" -o short-iso --no-pager 2>/dev/null \
        | grep -E '\[voice\]|web interface on' || true)
fi

SWAP_TOTAL=$(awk '/^SwapTotal:/{print $2}' /proc/meminfo)
SWAP_FREE=$(awk '/^SwapFree:/{print $2}' /proc/meminfo)
SWAP_USED_MB=$(( (SWAP_TOTAL - SWAP_FREE) / 1024 ))
AVAIL_MB=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
P=$(pgrep -f 'llama-server --model' | head -1 || true)
LLAMA_SWAP_MB=0
LLAMA_RSS_MB=0
if [ -n "${P:-}" ]; then
    LLAMA_SWAP_MB=$(awk '/^VmSwap:/{print int($2/1024)}' "/proc/$P/status" 2>/dev/null || echo 0)
    LLAMA_RSS_MB=$(awk '/^VmRSS:/{print int($2/1024)}' "/proc/$P/status" 2>/dev/null || echo 0)
fi

# The journal lines go through a FILE, never a pipe: `python3 -` reads its own
# program from stdin, so a heredoc discards anything piped into it — which is
# how the first version reported "0 turns" over 82 real ones, and why the
# SIGPIPE on the writing end made it exit 141 while printing OK.
TURNS=$(mktemp)
trap 'rm -f "$TURNS"' EXIT
printf '%s\n' "$LINES" > "$TURNS"

RECENT="$RECENT" MIN_TURNS="$MIN_TURNS" SHARE="$SHARE" \
    MAX_LLAMA_SWAP="$MAX_LLAMA_SWAP" SWAP_USED_MB="$SWAP_USED_MB" MAX_SWAP="$MAX_SWAP" \
    AVAIL_MB="$AVAIL_MB" MIN_AVAILABLE="$MIN_AVAILABLE" \
    LLAMA_SWAP_MB="$LLAMA_SWAP_MB" LLAMA_RSS_MB="$LLAMA_RSS_MB" HOURS="$HOURS" \
    MAX_MEDIAN_MS="$MAX_MEDIAN_MS" \
    python3 - "$TURNS" <<'PY'
import os
import re
import sys
from datetime import datetime, timedelta


def num(key, cast=float):
    return cast(os.environ[key])


recent_hours = num("RECENT")
min_turns = num("MIN_TURNS", int)
share_max = num("SHARE")
max_llama_swap = num("MAX_LLAMA_SWAP", int)
swap_used = num("SWAP_USED_MB", int)
max_swap = num("MAX_SWAP", int)
avail = num("AVAIL_MB", int)
min_avail = num("MIN_AVAILABLE", int)
max_median = num("MAX_MEDIAN_MS", int)
llama_swap = num("LLAMA_SWAP_MB", int)
llama_rss = num("LLAMA_RSS_MB", int)
hours = num("HOURS", int)

now = datetime.now().astimezone()
starts, turns, unparsed = [], [], 0
for line in open(sys.argv[1], errors="replace"):
    line = line.rstrip("\n")
    if "[voice]" not in line and "web interface on" not in line:
        continue
    stamp = line.split(" ", 1)[0]
    try:
        when = datetime.fromisoformat(stamp)
    except ValueError:
        unparsed += 1
        continue
    if when.tzinfo is None:
        when = when.astimezone()
    if "web interface on" in line:
        starts.append(when)
        continue
    ms = re.findall(r"in (\d+)ms\s*$", line)
    turns.append((when, int(ms[-1]) if ms else None, "did not answer within" in line))

cutoff = now - timedelta(hours=recent_hours)
started = max(starts) if starts else None
floored = started is not None and started > cutoff
if floored:
    cutoff = started

judged = [t for t in turns if t[0] >= cutoff]
decided = [t for t in judged if t[1] is not None]
timeouts = [t for t in decided if t[2]]
slowest = max((t[1] for t in turns if t[1] is not None), default=None)
median = None
if decided:
    ordered = sorted(t[1] for t in decided)
    median = ordered[len(ordered) // 2]


def human(ms):
    if ms is None:
        return "?"
    return f"{ms} ms" if ms < 1000 else f"{ms / 1000:.1f} s"


window = f"the last {recent_hours:g} h"
if floored:
    window += f", and only since the shell started at {cutoff:%H:%M}"
print(f"voice-health {now:%Y-%m-%d %H:%M} — window {hours} h, verdict on {window}")
if decided:
    print(f"  turns      {len(turns)} in the window, {len(decided)} judged — "
          f"median {human(median)}, slowest {human(slowest)}, {len(timeouts)} timed out")
else:
    print(f"  turns      {len(turns)} in the window — none to judge")

print(f"  memory     {swap_used} MB in swap · llama-server {llama_swap} MB swapped, "
      f"{llama_rss} MB resident · {avail} MB available")

problems = []
if len(decided) >= min_turns:
    share = len(timeouts) / len(decided)
    if share > share_max:
        problems.append(
            f"{len(timeouts)} of {len(decided)} turns timed out ({share:.0%}, allowed "
            f"{share_max:.0%}) — the model is being starved again: check for a background "
            "pass holding the slot, and `journalctl --user -u thedorey-headless | grep '\\[voice\\]'`"
        )
    if median is not None and median > max_median:
        problems.append(f"the median turn took {human(median)} — the planner is queuing behind work")
elif timeouts:
    print(f"  history    {len(timeouts)} timeout(s) since that point, but only {len(decided)} "
          f"turn(s) to judge — below --min-turns {min_turns}, not a verdict")

if llama_swap > max_llama_swap:
    problems.append(
        f"llama-server has {llama_swap} MB of the model in swap (allowed {max_llama_swap}) — "
        "it will decode from disk; see the swap note in AGENTS.md"
    )
if swap_used > max_swap:
    problems.append(f"{swap_used} MB of swap is in use (allowed {max_swap})")
if avail < min_avail:
    problems.append(f"only {avail} MB of memory available (floor {min_avail})")

if unparsed:
    print(f"  notes      {unparsed} line(s) carried no usable timestamp")

if problems:
    print("  verdict    FAILED")
    for p in problems:
        print(f"    - {p}")
    sys.exit(1)

print("  verdict    OK" + ("" if decided else " (no recent turns to judge)"))
PY
