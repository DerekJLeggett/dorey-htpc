#!/usr/bin/env bash
# tune-and-play — CLI twin of the app's TV tuner pipeline (media.rs
# start_tuner_live): dvbv5-scan → service lookup → zap|ffmpeg → HLS →
# mpv. Same spawn shapes, same arguments, same arbitration and
# diagnostics, so what works here works in the app (and vice versa).
#
# Usage:
#   scripts/tune-and-play.sh [rf] [program] [options]
#     rf       ATSC rf channel (e.g. 31) or raw Hz (e.g. 575000000)
#     program  service id on that mux (see --scan)
#
# Options:
#   --scan           Scan the rf and list services (NAME(sid)) — pick a program
#   --list-stations  List Phoenix catalog Station IDs + names (for mapping)
#   --player CMD     Player command (default: mpv, fallback vlc, ffplay)
#   --keep           Keep the HLS dir after exit
#   --bench          Latency breakdown (scan/zap→first data), no player
#   -h | --help
set -euo pipefail


RF="${1:-}"
[[ "${RF:-}" =~ ^[0-9]+$ ]] || { sed -n '2,13p' "$0"; exit 1; }
shift
PLAYER="mpv"; KEEP=0; BENCH=0; PROGRAM=""
# NB: every branch must shift — a missing shift here silently spins the
# loop forever (the first --scan invocation hung exactly that way).
while [[ $# -gt 0 ]]; do
    case "$1" in
        --scan) SCAN_ONLY=1; shift ;;
        --list-stations) LIST_STATIONS=1; shift ;;
        --player) PLAYER="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        --bench) BENCH=1; shift ;;
        --program) PROGRAM="$2"; shift 2 ;;
        -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
        *)
            # Bare positional program id (usage line 2), like `31 3`.
            if [[ "$1" =~ ^[0-9]+$ && -z "$PROGRAM" ]]; then
                PROGRAM="$1"; shift
            else
                echo "unknown option: $1" >&2; exit 1
            fi
            ;;
    esac
done
SCAN_ONLY="${SCAN_ONLY:-0}"; LIST_STATIONS="${LIST_STATIONS:-0}"

cd "$(dirname "$0")/.."

# ---------------------------------------------------------------- ARBITRATION
# Same rule as the app: clear orphaned rtl_fm/dvbv5-zap/TV-ingest ffmpeg
# (they hold the dongle / DVB adapter), refuse when a tracked session lives.
for pid in $(pgrep -x rtl_fm; pgrep -x dvbv5-zap; true); do
    kill -9 "$pid" 2>/dev/null || true
done
for pid in $(pgrep -x ffmpeg); do
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cmd" in
        *s16le*|*tsp.fifo*|*"/dev/dvb"*) kill -9 "$pid" 2>/dev/null || true ;;
    esac
done

# ---------------------------------------------------------------- STATION IDS
if [[ "$LIST_STATIONS" == "1" ]]; then
    curl -s "https://thedorey.com/api/broadcast-channels/station-catalog?lineupId=USA-AMZPV-X" \
        | python3 -c '
import json, sys, re
rows = json.load(sys.stdin)
ota = [r for r in rows if re.fullmatch(r"[A-Z0-9]{4,8}(\.[a-z]{2,3})?", r.get("stationId","")) and (".us" in r["stationId"] or re.fullmatch(r"[A-Z]{4,5}", r["stationId"]))]
for r in ota[:60]:
    print(f"{r[\"stationId\"]:16} | {str(r.get(\"channelName\",\"\"))[:46]}")'
    exit 0
fi

# ---------------------------------------------------------------- FREQUENCY
# tuner.rs atsc_center_frequency_hz: rf 14..69 → 473 MHz + 6 MHz steps.
if [[ "$RF" -ge 14 && "$RF" -le 69 ]]; then
    FREQ_HZ=$((473000000 + (RF - 14) * 6000000))
else
    FREQ_HZ="$RF"
fi
echo "rf $RF → $((FREQ_HZ / 1000000)) MHz"

WORK="$(mktemp -d /tmp/thedorey-tune.XXXXXX)"
cleanup() {
    [[ -n "${ZAP_PID:-}" ]] && kill -9 -"$ZAP_PID" 2>/dev/null || true
    [[ -n "${FFMPEG_PID:-}" ]] && kill -9 -"$FFMPEG_PID" 2>/dev/null || true
    [[ "$KEEP" == "0" && -n "${WORK:-}" ]] && rm -rf "$WORK"
    return 0
}
trap cleanup EXIT

# ---------------------------------------------------------------- NATIVE PATH
# The app's fast path is in-process (kernel ioctls). The CLI mirrors its
# externally observable shape: lock the mux with zap -c (rf 31 scan-tested),
# then zap -p -r to pull the program's TS. Scan once, look up the service.
SCAN_CONF="$WORK/scan-init.conf"
printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$FREQ_HZ" > "$SCAN_CONF"
T0=$(date +%s.%N)
# Bounded: dvbv5-scan can hang past a minute on NIT read errors; the file
# carries the discovered services even when the scan is killed early.
timeout 45 dvbv5-scan -a 0 -f 0 -o "$WORK/channels.conf" "$SCAN_CONF" >/dev/null 2>&1 || true
T_SCAN=$(date +%s.%N)
SERVICES="$(grep -c '^\[' "$WORK/channels.conf" 2>/dev/null || echo 0)"

list_services() {
    # "[NAME]" section header + its SERVICE_ID line → "NAME(sid)".
    awk '
        /^\[/ { name = substr($0, 2, length($0) - 2); next }
        /SERVICE_ID/ { sid = $0; gsub(/[^0-9]/, "", sid); if (name != "") print name "(" sid ")" }
    ' "$1" 2>/dev/null
}

if [[ "$SCAN_ONLY" == "1" ]]; then
    echo "services on rf $RF: $SERVICES"
    list_services "$WORK/channels.conf" | head -20
    exit 0
fi

[[ "$PROGRAM" =~ ^[0-9]+$ ]] || { echo "no program given. Services on rf $RF:"; \
    list_services "$WORK/channels.conf" | head -20; exit 1; }

NAME="$(awk -v sid="$PROGRAM" '/^\[/{name=substr($0,2,length($0)-2)} /SERVICE_ID/{v=$0; gsub(/[^0-9]/,"",v); if (v+0==sid+0) {print name; exit}}' "$WORK/channels.conf")"
[[ -n "$NAME" ]] || { echo "rf $RF carries no program $PROGRAM. Available:"; \
    list_services "$WORK/channels.conf"; exit 2; }
echo "service: $NAME (program $PROGRAM) — $SERVICES on mux"

# ---------------------------------------------------------------- ZAP + FFMPEG
# Same flags as media.rs: -p (PAT/PMT), -r (raw dvr), -o FIFO; ffmpeg
# copies video, transcodes AC-3 audio to AAC (browsers can't AC-3), HLS
# rolling window.
mkfifo "$WORK/tsp.fifo"
printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nSERVICE_ID = %s\n' "$FREQ_HZ" "$PROGRAM" > "$WORK/zap.conf"
setsid dvbv5-zap -a 0 -f 0 -c "$WORK/channels.conf" -p -r -o "$WORK/tsp.fifo" "$NAME" >/dev/null 2>&1 &
ZAP_PID=$!
sleep 0.4
setsid ffmpeg -hide_banner -loglevel error -y \
    -i "$WORK/tsp.fifo" -c:v copy -c:a aac \
    -f hls -hls_time 4 -hls_list_size 10 \
    -hls_flags delete_segments+append_list+omit_endlist \
    -hls_segment_filename "$WORK/seg%03d.ts" "$WORK/live.m3u8" >/dev/null 2>&1 &
FFMPEG_PID=$!

# First-data wait (the app's 90 s loop; the CLI prints progress).
T1=$(date +%s.%N)
for i in $(seq 1 180); do
    T2=$(date +%s.%N)
    if [[ -s "$WORK/live.m3u8" ]]; then
        echo "first data in $(awk -v a="$T2" -v b="$T1" 'BEGIN { printf "%.1f", a - b }')s"
        break
    fi
    if ! kill -0 "$FFMPEG_PID" 2>/dev/null; then
        echo "ffmpeg died before producing data — tuner down or program filtered" >&2
        exit 3
    fi
    sleep 0.5
done
[[ -s "$WORK/live.m3u8" ]] || { echo "no data in 90 s — antenna/mapping"; exit 3; }

if [[ "$BENCH" == "1" ]]; then
    NOW=$(date +%s.%N)
    echo "scan: $(awk -v a="$T_SCAN" -v b="$T0" 'BEGIN { printf "%.1f", a - b }')s; zap→data: $(awk -v a="$NOW" -v b="$T1" 'BEGIN { printf "%.1f", a - b }')s; dir: $WORK"
    exit 0
fi

echo "playing: $WORK/live.m3u8 (dir $WORK)"
# NB: no `exec` — the shell (and its EXIT trap) must survive the player so
# the zap|ffmpeg groups get group-killed when playback ends.
if command -v "$PLAYER" >/dev/null 2>&1; then
    "$PLAYER" "$WORK/live.m3u8"
elif command -v vlc >/dev/null 2>&1; then
    vlc "$WORK/live.m3u8"
elif command -v ffplay >/dev/null 2>&1; then
    ffplay "$WORK/live.m3u8"
else
    echo "no player found — install mpv, or play $WORK/live.m3u8 manually"
    sleep 2
fi
