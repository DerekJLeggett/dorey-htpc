#!/usr/bin/env bash
# tune-radio-and-play — CLI twin of the app's OTA radio pipeline
# (media.rs start_radio_live + radio_ota.rs scan/probe): rtl_fm → ffmpeg →
# HLS → player, and rtl_power → RDS naming for scans. Same spawn shapes,
# same arguments, same budgets, so what works here works in the app (and
# vice versa). TV twin: scripts/tune-and-play.sh.
#
# Tool deps: rtl-sdr (rtl_fm/rtl_power/rtl_test), redsea, ffmpeg, python3.
# Run while the app is idle: like the app's own reaper, this kills every
# UNTRACKED rtl_fm/dvbv5-zap/s16le-ffmpeg holding the dongle.
#
# Usage:
#   scripts/tune-radio-and-play.sh <freq> [options]
#     freq     FM frequency: MHz decimal (94.5) or kHz integer (94500)
#
# Options:
#   --scan           Sweep the US FM band (rtl_power, ≤90 s) and name each
#                    carrier via RDS (redsea, ~10 s per station)
#   --id <freq>      Identify one frequency via RDS probe (callsign/PS)
#   --state          Dongle check (rtl_test): present | busy | absent
#   --player CMD     Player command (default: mpv, fallback vlc, ffplay)
#   --gain N         rtl_fm tuner gain, dB (default: 40 — the app's value)
#   --bench          Latency to first audio data, no player
#   --keep           Keep the HLS dir after exit
#   -h | --help
set -euo pipefail

USAGE="$(sed -n '2,25p' "$0")"

PLAYER="mpv"; GAIN="40"; KEEP=0; BENCH=0; MODE="live"; FREQ_IN=""; ID_FREQ=""
# NB: every branch must shift — a missing shift here silently spins the
# loop forever (the trap the TV CLI documents).
while [[ $# -gt 0 ]]; do
    case "$1" in
        --scan) MODE="scan"; shift ;;
        --state) MODE="state"; shift ;;
        --id) [[ $# -ge 2 ]] || { echo "--id needs a frequency" >&2; exit 1; }
              MODE="id"; ID_FREQ="$2"; shift 2 ;;
        --player) PLAYER="$2"; shift 2 ;;
        --gain) GAIN="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        --bench) BENCH=1; shift ;;
        -h|--help) printf '%s\n' "$USAGE"; exit 0 ;;
        -*) echo "unknown option: $1" >&2; exit 1 ;;
        *)  if [[ -z "$FREQ_IN" ]]; then FREQ_IN="$1"; shift
            else echo "unexpected argument: $1" >&2; exit 1; fi ;;
    esac
done

cd "$(dirname "$0")/.."

khz_of() {
    # MHz decimal (94.5) → kHz; integer < 1080 → MHz; integer ≥ 1080 → kHz.
    awk -v f="$1" 'BEGIN {
        v = (f ~ /\./) ? f * 1000 : (f < 1080 ? f * 1000 : f);
        printf "%d", v
    }'
}
mhz_of() { awk -v k="$1" 'BEGIN { printf "%.1f", k / 1000 }'; }

pyhelper() {
python3 - "$@" <<'PY'
import json, math, os, select, subprocess, sys, time

FM_LOW, FM_HIGH = 87900, 107900
PROBE_SECS = 10

def rust_round(x):
    # f64::round: half away from zero (values here are positive).
    return int(math.floor(x + 0.5))

def candidates(line):
    # radio_ota.rs line_identities: callsign, ps, callsign_uncertain —
    # trimmed, trailing ':'/'-' stripped, ≥2 chars incl. alphanumeric.
    out = []
    try:
        obj = json.loads(line)
    except ValueError:
        return out
    if not isinstance(obj, dict):
        return out
    for key in ("callsign", "ps", "callsign_uncertain"):
        v = obj.get(key)
        if not isinstance(v, str):
            continue
        c = v.strip().rstrip(':-').strip()
        if len(c) >= 2 and any(ch.isascii() and ch.isalnum() for ch in c):
            out.append(c)
    return out

def probe_name(freq_khz):
    # radio_ota.rs probe_station_name: rtl_fm 171 kHz baseband (no -r, no
    # gain) → redsea -r 171000 -u (RBDS); RDS_PROBE_SECS budget; the most
    # frequent candidate wins. Children die by SIGKILL (rtl_fm ignores
    # SIGTERM), mirroring the Rust reader-thread + deadline enforcement.
    rtl = subprocess.Popen(
        ["rtl_fm", "-f", f"{freq_khz}k", "-M", "fm", "-s", "171k",
         "-A", "std", "-F", "9", "-l", "0", "-"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    redsea = subprocess.Popen(
        ["redsea", "-r", "171000", "-u"],
        stdin=rtl.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    rtl.stdout.close()
    counts = {}
    fd = redsea.stdout.fileno()
    carry = b""
    deadline = time.monotonic() + PROBE_SECS
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break                       # budget spent
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                break
            chunk = os.read(fd, 2048)       # whatever arrived, like Rust read()
            if not chunk:
                break                       # redsea died (dongle held elsewhere?)
            carry += chunk
            while b"\n" in carry:
                raw, carry = carry.split(b"\n", 1)
                for cand in candidates(raw.decode("utf-8", "replace").strip()):
                    counts[cand] = counts.get(cand, 0) + 1
    finally:
        for p in (redsea, rtl):
            try:
                p.kill()                    # SIGKILL, like Rust Child::kill
            except OSError:
                pass
        for p in (redsea, rtl):
            try:
                p.wait()
            except OSError:
                pass
    if not counts:
        return None
    return max(counts.items(), key=lambda kv: kv[1])[0]

def parse_sweep_peaks(text):
    # radio_ota.rs parse_sweep_peaks: every bin's excess over its OWN row's
    # median bucketed into the 100 kHz US carrier cell it covers, across
    # ALL rows; a cell is a station when its p75 excess clears 8 dB with
    # ≥3 samples; skirt merge keeps the strongest cell of each ≤100 kHz
    # cluster. Score: 0 dB over floor → 0, 30 dB → 100.
    cells = {}
    for line in text.splitlines():
        f = line.split(",")
        if len(f) < 8:
            continue
        try:
            low, step = float(f[2]), float(f[4])
        except ValueError:
            continue
        if step <= 0:
            continue
        bins = []
        for v in f[6:]:
            try:
                db = float(v)
            except ValueError:
                continue
            if -300.0 < db < 300.0:
                bins.append(db)
        if len(bins) < 5:
            continue
        s = sorted(bins)
        median = s[len(s) // 2]
        for i, db in enumerate(bins):
            center = low + step * i + step / 2.0
            cell = rust_round((center / 1000.0) / 100.0) * 100
            if cell < FM_LOW or cell > FM_HIGH:
                continue
            cells.setdefault(cell, []).append(db - median)
    peaks = []
    for cell, xs in cells.items():
        if len(xs) < 3:
            continue
        xs.sort()
        p75 = xs[min(len(xs) * 3 // 4, len(xs) - 1)]
        if p75 < 8.0:
            continue
        score = max(0, min(100, rust_round(p75 / 12.0 * 100.0)))
        peaks.append((cell, score))
    peaks.sort(key=lambda p: p[0])          # stable base: ascending cell
    peaks.sort(key=lambda p: -p[1])         # then strongest first (merge order)
    kept = []
    for cell, score in peaks:
        if all(abs(other - cell) > 100 for other, _ in kept):
            kept.append((cell, score))
    return kept

mode, arg = sys.argv[1], sys.argv[2]
if mode == "id":
    name = probe_name(int(arg))
    if name:
        print(name)
elif mode == "scan":
    with open(arg, encoding="utf-8", errors="replace") as fh:
        peaks = parse_sweep_peaks(fh.read())
    if not peaks:
        print("no carriers cleared the noise floor — check the antenna", file=sys.stderr)
        sys.exit(0)
    for n, (khz, score) in enumerate(peaks, 1):
        print(f"probing {khz / 1000.0:.1f} MHz ({n}/{len(peaks)}) …", file=sys.stderr, flush=True)
        name = probe_name(khz)
        print(f"{khz / 1000.0:7.1f} MHz  score {score:3d}  {name or '(no RDS)'}", flush=True)
PY
}

sweep_error() {
    # radio_ota.rs sweep_error_message: stderr shape → actionable text.
    local err="$1"
    if grep -q 'usb_claim_interface error -6\|Device or resource busy' <<<"$err"; then
        echo "the NESDR is busy — another rtl_ tool still holds it; stop other tuner sessions or kill stale rtl_fm/rtl_power processes"
    elif grep -q 'No supported devices\|Failed to open rtlsdr device\|error -3' <<<"$err"; then
        echo "no RTL-SDR dongle found — plug in the NESDR (if it is plugged in, check USB permissions: rtl udev rule or plugdev group)"
    else
        echo "rtl_power sweep failed: $(grep -v '^[[:space:]]*$' <<<"$err" | tail -3 | tr '\n' '|')"
    fi
}

# ---------------------------------------------------------------- STATE
if [[ "$MODE" == "state" ]]; then
    # radio_ota.rs dongle_state: rtl_test -t, stderr markers (rtl-sdr tools
    # print status to STDERR), 4 s deadline, busy checked FIRST.
    ERR="$(mktemp)"
    timeout 4 rtl_test -t >/dev/null 2>"$ERR" || true
    out="$(cat "$ERR")"; rm -f "$ERR"
    if grep -q 'usb_claim_interface error\|Device or resource busy' <<<"$out"; then
        echo "dongle: busy — another rtl_ tool holds it"
        exit 4
    elif grep -q 'Found' <<<"$out" && grep -q 'device' <<<"$out"; then
        echo "dongle: present"
        exit 0
    else
        echo "dongle: absent (or no USB permission)"
        exit 4
    fi
fi

# ---------------------------------------------------------------- ARBITRATION
# Same rule as the app (media.rs reap_orphaned_media_processes): untracked
# rtl_fm / dvbv5-zap / s16le-or-tsp.fifo ffmpegs hold the dongle or adapters.
# SIGKILL only — rtl_fm ignores SIGTERM (verified live).
REAPED=0
for pid in $(pgrep -x rtl_fm; pgrep -x dvbv5-zap; true); do
    kill -9 "$pid" 2>/dev/null || true
    REAPED=$((REAPED + 1))
done
for pid in $(pgrep -x ffmpeg; true); do
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cmd" in
        *s16le*|*tsp.fifo*|*"/dev/dvb"*)
            kill -9 "$pid" 2>/dev/null || true
            REAPED=$((REAPED + 1)) ;;
    esac
done
[[ "$REAPED" -gt 0 ]] && echo "reaped $REAPED stray media process(es)" || true

# ---------------------------------------------------------------- SCAN
if [[ "$MODE" == "scan" ]]; then
    # radio_ota.rs run_scan: rtl_power over 87.9–107.9 MHz, 50 kHz bins
    # (ceiling — the device picks the real width), 3 s integration,
    # 90 s exit budget; CSV is a POSITIONAL argument, stderr has the status.
    WORK="$(mktemp -d /tmp/thedorey-radio-scan.XXXXXX)"
    trap 'rm -rf "$WORK"' EXIT
    trap 'exit 130' INT
    echo "sweeping 87.9–107.9 MHz (rtl_power, ≤90 s)…"
    if ! rtl_power -f "87900000:107900000:50000" -g 40 -i 3 -e 90 \
            "$WORK/sweep.csv" 2>"$WORK/rtl_power.err"; then
        sweep_error "$(cat "$WORK/rtl_power.err")" >&2
        exit 3
    fi
    pyhelper scan "$WORK/sweep.csv"
    exit 0
fi

# ---------------------------------------------------------------- ID
if [[ "$MODE" == "id" ]]; then
    # Mirrors probe_station_name alone (the app doesn't reap before probes).
    K="$(khz_of "$ID_FREQ")"
    echo "probing FM $(mhz_of "$K") for RDS identity (~10 s)…" >&2
    NAME="$(pyhelper id "$K")"
    if [[ -n "$NAME" ]]; then
        echo "FM $(mhz_of "$K") → $NAME"
    else
        echo "FM $(mhz_of "$K") → no RDS identity within 10 s (silent carrier, no RDS, or dongle held)"
        exit 5
    fi
    exit 0
fi

# ---------------------------------------------------------------- LIVE
# media.rs start_radio_live: reap → spawn rtl_fm (own process group) →
# ffmpeg s16le/32k/mono → aac 128k HLS (2 s segments × 12 window) → 10 s
# first-data wait → play.
[[ -n "$FREQ_IN" ]] || { printf '%s\n' "$USAGE"; exit 1; }
K="$(khz_of "$FREQ_IN")"
if [[ "$K" -lt 87900 || "$K" -gt 107900 ]]; then
    echo "note: $(mhz_of "$K") MHz is outside the US FM band (87.9–107.9)" >&2
fi
echo "FM $(mhz_of "$K") (rtl_fm -f ${K}k -M wbfm -g $GAIN)"

WORK="$(mktemp -d /tmp/thedorey-radio.XXXXXX)"
GROUP_PID=""
cleanup() {
    # Group teardown mirrors media.rs kill_group: TERM first (usually
    # pointless for rtl_fm) → 800 ms grace → KILL, reaching the whole pipe.
    if [[ -n "$GROUP_PID" ]]; then
        kill -TERM -- "-$GROUP_PID" 2>/dev/null || true
        sleep 0.8
        kill -KILL -- "-$GROUP_PID" 2>/dev/null || true
    fi
    [[ "$KEEP" == "0" && -n "$WORK" ]] && rm -rf "$WORK"
    return 0
}
trap cleanup EXIT
trap 'exit 130' INT

# One process group for the whole pipe: setsid bash becomes group leader,
# both children inherit it — exactly the app's supervisor seam, where ONE
# group-kill tears down rtl_fm AND ffmpeg, including an rtl_fm that
# ignores SIGTERM.
setsid bash -c '
    rtl_fm -f "$1" -M wbfm -g "$2" - | ffmpeg -hide_banner -loglevel error -y \
        -f s16le -ar 32000 -ac 1 -i pipe:0 \
        -c:a aac -b:a 128k \
        -f hls -hls_time 2 -hls_list_size 12 \
        -hls_flags delete_segments+append_list+omit_endlist \
        -hls_segment_filename "$3/seg%03d.ts" "$3/live.m3u8"
' _ "${K}k" "$GAIN" "$WORK" &>"$WORK/pipeline.err" &
GROUP_PID=$!

# First-audio wait (the app's 10 s loop; playlist non-empty = locked).
T0=$(date +%s.%N); LOCKED=0
for _ in $(seq 1 40); do
    if [[ -s "$WORK/live.m3u8" ]]; then LOCKED=1; break; fi
    kill -0 "$GROUP_PID" 2>/dev/null || break
    sleep 0.25
done
if [[ "$LOCKED" != "1" ]]; then
    echo "no audio from FM $(mhz_of "$K") — nothing broadcasting there (or the dongle is busy)" >&2
    echo "--- pipeline stderr (tail) ---" >&2
    tail -n 5 "$WORK/pipeline.err" >&2 2>/dev/null || true
    exit 3
fi
T1=$(date +%s.%N)
echo "first audio in $(awk -v a="$T1" -v b="$T0" 'BEGIN { printf "%.1f", a - b }')s"

if [[ "$BENCH" == "1" ]]; then
    echo "dir: $WORK (use --keep to preserve segments)"
    exit 0
fi

echo "playing: $WORK/live.m3u8 (dir $WORK)"
# NB: no `exec` — the shell (and its EXIT trap) must survive the player so
# the rtl_fm|ffmpeg group gets group-killed when playback ends.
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
