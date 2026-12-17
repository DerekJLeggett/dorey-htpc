#!/usr/bin/env bash
# tune-and-serve — tune-and-play.sh's network twin. Same pipeline as the
# app's TV tuner (media.rs start_tuner_live): dvbv5-scan → service lookup →
# zap|ffmpeg → HLS rolling window — but instead of mpv, the HLS dir is
# served over HTTP so any browser on the LAN can watch:
#
#   scripts/tune-and-serve.sh [rf] [program] [options]
#     rf       ATSC rf channel (e.g. 31) or raw Hz (e.g. 575000000)
#     program  service id on that mux (see --scan)
#
# Options:
#   --scan            Scan the rf and list services (NAME(sid)) — pick a program
#   --port N          HTTP port (default 8090, binds 0.0.0.0)
#   --hw              VAAPI hardware encode (Intel GPU) instead of x264 —
#                     ~0.2 core instead of ~2; falls back to x264 when the
#                     device/driver can't do it
#   --preset NAME     x264 speed preset (default veryfast; ignored with --hw)
#   --buffer MIN      Sliding timeshift window in minutes (default 30: the
#                     player page can pause / rewind / fast-forward across
#                     it; 0 = classic 10-segment live window)
#   --pip RF [PROG]   Second tuner (adapter1) picture-in-picture: serves a
#                     second mux at /pip/, player shows a swappable corner
#                     video + browser Picture-in-Picture buttons
#   --duration MIN    Auto-stop after MIN minutes (unattended use; 0 = run
#                     until Ctrl+C). Teardown is identical: tuners down,
#                     devices released.
#   --keep            Keep the HLS dir after exit
#   --cc              Closed captions: extract the broadcast's own CEA-608/708
#                     captions from the PSIP capture (ccextractor) and show
#                     them in the player (CC button). Nothing when the
#                     station carries no captions.
#   --stt             Whisper speech-to-text captions (CPU MODAL: small.en
#                     int8, ~2x realtime per capture — one full transcribe
#                     per capture refresh, not per segment). Use --cc first:
#                     --stt-auto prefers real CC and only falls back to
#                     whisper when the station carries none.
#   --stt-auto        CC when present, whisper otherwise (recommended)
#   -h | --help
#
# Then open the printed URL from any computer on the LAN (hls.js page; Safari
# and VLC can also open /live.m3u8 directly). Glass-to-glass latency is
# ~segment length (4 s) plus player buffering; the page auto-follows the live
# edge and the LIVE chip snaps back after a rewind.
#
# Device rules are identical to tune-and-play.sh / media.rs: untracked
# rtl_fm/dvbv5-zap/TV-ingest ffmpeg are killed before every run (orphans hold
# the dongle / DVB adapter), and the zap|ffmpeg children live in their own
# process groups so teardown is group-kill (rtl_fm ignores SIGTERM).
set -euo pipefail

RF="${1:-}"
[[ "${RF:-}" =~ ^[0-9]+$ ]] || { sed -n '2,20p' "$0"; exit 1; }
shift
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT=8090; KEEP=0; PROGRAM=""; HW=0; X264_PRESET=veryfast; DURATION=0
CAP_MODE=off
BUFFER_MIN=30; PIP_RF=""; PIP_PROGRAM=""; EXTRA_RFS=""
# NB: every branch must shift — a missing shift here silently spins the
# loop forever (the first --scan invocation hung exactly that way).
while [[ $# -gt 0 ]]; do
    case "$1" in
        --scan) SCAN_ONLY=1; shift ;;
        --port) PORT="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        --cc) CAP_MODE=cc; shift ;;
        --stt) CAP_MODE=stt; shift ;;
        --stt-auto) CAP_MODE=auto; shift ;;
        --program) PROGRAM="$2"; shift 2 ;;
        --hw) HW=1; shift ;;
        --preset) X264_PRESET="$2"; shift 2 ;;
        --duration) DURATION="$2"; shift 2 ;;
        --buffer) BUFFER_MIN="$2"; shift 2 ;;
        --rfs) EXTRA_RFS="$2"; shift 2 ;;   # extra muxes to list, "33,36"
        --pip)
            shift
            PIP_RF="${1:-}"; [[ -n "$PIP_RF" && "$PIP_RF" =~ ^[0-9]+$ ]] || { echo "--pip needs an rf channel" >&2; exit 1; }
            shift
            # Optional trailing program: --pip 26 3 (bare positional after rf).
            if [[ "${1:-}" =~ ^[0-9]+$ ]]; then PIP_PROGRAM="$1"; shift; fi
            ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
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
SCAN_ONLY="${SCAN_ONLY:-0}"

cd "$(dirname "$0")/.."

# ---------------------------------------------------------------- ARBITRATION
# Same rule as the app: clear orphaned rtl_fm/dvbv5-zap/TV-ingest ffmpeg
# (they hold the dongle / DVB adapter), then take the adapters.
for pid in $(pgrep -x rtl_fm; pgrep -x dvbv5-zap; true); do
    kill -9 "$pid" 2>/dev/null || true
done
for pid in $(pgrep -x ffmpeg); do
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cmd" in
        *s16le*|*tsp.fifo*|*"/dev/dvb"*) kill -9 "$pid" 2>/dev/null || true ;;
    esac
done

# ---------------------------------------------------------------- FREQUENCY
# tuner.rs atsc_center_frequency_hz: rf 14..69 → 473 MHz + 6 MHz steps.
freq_for_rf() {
    local rf="$1"
    if [[ "$rf" -ge 14 && "$rf" -le 69 ]]; then
        echo $((473000000 + (rf - 14) * 6000000))
    else
        echo "$rf"
    fi
}
FREQ_HZ="$(freq_for_rf "$RF")"
echo "rf $RF → $((FREQ_HZ / 1000000)) MHz"
PIP_FREQ_HZ=""
if [[ -n "$PIP_RF" ]]; then
    PIP_FREQ_HZ="$(freq_for_rf "$PIP_RF")"
    echo "pip rf $PIP_RF → $((PIP_FREQ_HZ / 1000000)) MHz (adapter1)"
fi

# Workdir lives on the scratch SSD (/mnt/scratch, 229G ext4, fstab nofail):
# the 30-min timeshift window writes ~1 GB, which neither /tmp (8 GB tmpfs =
# RAM) nor any other disk needs to carry. Falls back to /var/tmp when the
# mount is absent (other boxes, unmounted disk).
SCRATCH=/mnt/scratch/tunedl
WORK_BASE="$SCRATCH"
[[ -d "$SCRATCH" && -w "$SCRATCH" ]] || { WORK_BASE=/var/tmp; echo "(scratch SSD not mounted — workdir on /var/tmp)" >&2; }
WORK="$(mktemp -d "$WORK_BASE/thedorey-serve.XXXXXX")"
PIP_WORK=""
if [[ -n "$PIP_RF" ]]; then PIP_WORK="$(mktemp -d "$WORK_BASE/thedorey-pip.XXXXXX")"; fi
cleanup() {
    # Watchers first: a watcher caught mid-switch must not respawn after the
    # groups below are already dead.
    [[ -n "${SEED_PID:-}" ]] && kill "$SEED_PID" 2>/dev/null || true
    [[ -n "${PIP_WATCH_PID:-}" ]] && kill "$PIP_WATCH_PID" 2>/dev/null || true
    [[ -n "${MAIN_WATCH_PID:-}" ]] && kill "$MAIN_WATCH_PID" 2>/dev/null || true
    [[ -n "${CAP_PID:-}" ]] && kill "$CAP_PID" 2>/dev/null || true
    # Kill by pidfile first (post-switch these hold the LIVE pids — the
    # shell-var copies go stale after any watcher respawn), then by the
    # shell vars as belt-and-braces. Spawns are setsid'd, so pid == PGID.
    local base
    for base in "$PIP_WORK" "$WORK"; do
        [[ -n "$base" ]] || continue
        [[ -s "$base/ffmpeg.pid" ]] && kill -9 -"$(cat "$base/ffmpeg.pid")" 2>/dev/null || true
        [[ -s "$base/zap.pid" ]] && kill -9 -"$(cat "$base/zap.pid")" 2>/dev/null || true
    done
    [[ -n "${PIP_FFMPEG_PID:-}" ]] && kill -9 -"$PIP_FFMPEG_PID" 2>/dev/null || true
    [[ -n "${PIP_ZAP_PID:-}" ]] && kill -9 -"$PIP_ZAP_PID" 2>/dev/null || true
    [[ -n "${FFMPEG_PID:-}" ]] && kill -9 -"$FFMPEG_PID" 2>/dev/null || true
    [[ -n "${ZAP_PID:-}" ]] && kill -9 -"$ZAP_PID" 2>/dev/null || true
    [[ -n "${SERVER_PID:-}" ]] && kill "$SERVER_PID" 2>/dev/null || true
    [[ "$KEEP" == "0" && -n "$PIP_WORK" ]] && rm -rf "$PIP_WORK" || true
    [[ "$KEEP" == "0" && -n "${WORK:-}" ]] && rm -rf "$WORK" || true
    return 0
}
trap cleanup EXIT
# Ctrl+C / systemd TERM must reach the EXIT trap: without this the shell dies
# from the untrapped signal and leaves the setsid'd zap|ffmpeg groups running
# (they hold the adapter — the exact orphan class the reaper hunts). HUP too:
# a closed terminal/ssh drop kills with SIGHUP, which bash does NOT route
# through the EXIT trap untrapped (bench-verified orphan class).
trap 'exit 0' INT TERM HUP

# ---------------------------------------------------------------- SCAN
SCAN_CONF="$WORK/scan-init.conf"
printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$FREQ_HZ" > "$SCAN_CONF"
# Bounded: dvbv5-scan can hang past a minute on NIT read errors; the file
# carries the discovered services even when the scan is killed early.
timeout 45 dvbv5-scan -a 0 -f 0 -o "$WORK/channels.conf" "$SCAN_CONF" >/dev/null 2>&1 || true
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

# ---------------------------------------------------------------- STATION RF STAMPS
# Rows are stamped with the rf their CAPTURE came from (list origin), so a
# drawer can offer the other mux's channels and the pip watcher knows when
# a click needs a real retune. No virtual-channel model needed — majors are
# per-station numbers, not mux keys.
gen_stations_main() {
    # Stamp rf + refresh the active program's now/next meta from the list.
    python3 - "$WORK/stations.json" "$RF" "$PROGRAM" "$WORK/meta.json" <<'PY'
import json, sys
stations, rf, prog = json.load(open(sys.argv[1])), int(sys.argv[2]), int(sys.argv[3])
for row in stations:
    row["rf"] = rf
json.dump(stations, open(sys.argv[1], "w"), indent=1)
meta = next((r for r in stations if r["program"] == prog), None)
if meta and (meta.get("now") or meta.get("next")):
    json.dump({"now": meta["now"], "next": meta["next"]}, open(sys.argv[4], "w"), indent=1)
PY
}

# Stamp each station's video codec/geometry into stations.json (drawer chips:
# "51.3 · 720p · MPEG-2"). The PSIP capture already sits on disk, so this is
# purely ffprobe CPU — no tuner time. Runs at startup and after every switch
# (fresh capture → fresh rows); failure leaves rows un-stamped, drawer chips
# simply absent.

# ---------------------------------------------------------------- PSIP CAPTURE
# Program metadata (ATSC A/65 PSIP: channel name, virtual channel, now/next
# titles + times + rating) rides the PSIP tables on base PID 0x1FFB and the
# EIT/ETT PIDs the MGT declares. The zap leg filters PIDs to one program, so
# it never sees them: before starting it, grab ~15 s of the WHOLE mux
# (dvbv5-zap -P, same adapter — serialized, adapter still exclusive) and parse
# the capture with psip_meta.py — a port of the app's epg.rs parsers
# (MGT/STT/TVCT/EIT/ETT; the on-air decode traps are documented there). The
# same capture doubles as the source probe (ffprobe below): one 15 s hold,
# two payloads. Bounded and non-fatal: no tables → no meta.json → player
# shows static text; probing then falls back to the default tier.
PSIP_TS="$WORK/psip.ts"
if command -v dvbv5-zap >/dev/null 2>&1; then
    echo "psip: capturing ~15 s of mux metadata (rf $RF)…"
    # -P = all PIDs; the scan output already carries the channel table.
    timeout 18 dvbv5-zap -a 0 -f 0 -c "$WORK/channels.conf" -P -o "$PSIP_TS" "$NAME" >/dev/null 2>&1 || true
if [[ -s "$PSIP_TS" ]] && [[ -f "$SCRIPT_DIR/psip_meta.py" ]]; then
    # meta.json = this program's now/next; stations.json = EVERY service on
    # the mux (one TVCT carries all names) AND its whole EIT lineup in one
    # pass — the sidebar rows + their now/next tooltips.
    python3 "$SCRIPT_DIR/psip_meta.py" --program "$PROGRAM" --out "$WORK/meta.json" \
        --stations "$WORK/stations.json" --streams "$PSIP_TS" \
        2>"$WORK/psip.err" \
        || echo "(psip parse failed — player falls back to static text)"
    if [[ -s "$WORK/stations.json" ]]; then
        # Stamps rf onto every row, refreshes meta.json from the list, and
        # seeds the pip leg's mux model (model-pip.json) for its drawer.
        gen_stations_main
    fi
    if [[ -s "$WORK/meta.json" ]]; then
        python3 - "$WORK/meta.json" <<'PY' 2>/dev/null || true
import json, sys
d = json.load(open(sys.argv[1]))
now = (d.get("now") or {}).get("title", "no guide")
print("psip:", d.get("channel_name") or d.get("service_name") or "?", "·", now)
PY
    fi
fi
fi

# ---------------------------------------------------------------- CAPTIONS
# Closed captions (CEA-608/708, ccextractor) and/or whisper speech-to-text,
# via scripts/captions.py. The PSIP capture is all-PIDs, so it carries the
# captions of every program on the mux; the daemon polls it and re-extracts
# as it grows. Stalls (no CC + whisper unavailable) are silent — the player
# just shows no CC button. Stt mode notes: small.en int8, loads once per
# daemon (~400 MB RAM), ~2x realtime per re-extract pass.
CAP_PID=""
if [[ "$CAP_MODE" != "off" && -s "$PSIP_TS" ]]; then
    case "$CAP_MODE" in
        cc|stt|auto) CAP_ARGS=(--mode "$CAP_MODE") ;;
    esac
    setsid python3 "$SCRIPT_DIR/captions.py" --work "$WORK" --psip "$PSIP_TS" \
        "${CAP_ARGS[@]}" >"$WORK/captions.log" 2>&1 &
    CAP_PID=$!
    echo "captions: $CAP_MODE (daemon $CAP_PID)"
elif [[ "$CAP_MODE" != "off" ]]; then
    echo "captions: skipped (no PSIP capture to mine)"
fi

# ---------------------------------------------------------------- SOURCE PROBE
# ffprobe on the PSIP capture file (a real file — probing the zap FIFO is a
# trap: ffprobe would be a second reader, and when it exits the writer eats
# SIGPIPE). -select_streams p:<program> limits the report to OUR program's
# streams, so the derived tier matches the channel, not whichever mux program
# sorts first. Probe failure → safe default tier (720p-ish caps).
W=0; H=0; FPS=0; PROBE_FROM="defaults"
if [[ -s "$PSIP_TS" ]] && command -v ffprobe >/dev/null 2>&1; then
    PJ="$(ffprobe -v quiet -select_streams "p:$PROGRAM" -print_format json \
        -show_entries stream=width,height,avg_frame_rate,r_frame_rate \
        -of json "$PSIP_TS" 2>/dev/null || true)"
    if [[ "$PJ" != *'"streams"'* ]]; then
        # Program number didn't match (some muxes map PMT program ≠ SID).
        PJ="$(ffprobe -v quiet -print_format json \
            -show_entries stream=width,height,avg_frame_rate,r_frame_rate \
            -of json "$PSIP_TS" 2>/dev/null || true)"
        PROBE_FROM="mux-first-stream"
    else
        PROBE_FROM="psip-capture (program $PROGRAM)"
    fi
    if [[ "$PJ" == *'"streams"'* ]]; then
        # One python call for all three fields. NB: the JSON rides argv —
        # `python3 -` + stdin would have the script eat its own input pipe
        # (the silent 0x0 bug this replaced).
        W_H_FPS="$(python3 -c '
import json, sys
try:
    streams = json.loads(sys.argv[1]).get("streams", [])
    v = next((s for s in streams if s.get("height")), None) or {}
    w = int(v.get("width") or 0); h = int(v.get("height") or 0)
    ar = v.get("avg_frame_rate") or v.get("r_frame_rate") or "0/1"
    n, d = (ar.split("/") + ["1"])[:2]
    fps = int(round(int(n) / (int(d) or 1)))
    print(w, h, fps)
except Exception:
    print(0, 0, 0)
' "$PJ" 2>/dev/null || echo "0 0 0")"
        read -r W H FPS <<< "$W_H_FPS"
    fi
fi

# Quality tier from the measured source. x264 runs constrained-CRF
# (crf+maxrate+bufsize); VAAPI needs an explicit target bitrate.
if   [[ "$W" -ge 1280 && "$H" -ge 1000 ]]; then   # 1080i/1080p: deint + downscale
    TIER="1080i → 720p";  SCALE=1280:720; MAXRATE=4000k; BUFSIZE=8000k; BRT=3500k; CRF=22
elif [[ "$W" -ge 1280 ]]; then                    # 720p30/60: native size
    TIER="720p";          SCALE=1280:720; MAXRATE=3000k; BUFSIZE=6000k; BRT=2500k; CRF=21
elif [[ "$W" -gt 0 ]]; then                       # SD (480i/480p): native size
    TIER="SD ${W}x${H}";  SCALE="${W}:${H}"; MAXRATE=1500k; BUFSIZE=3000k; BRT=1200k; CRF=24
else                                              # no probe: safe defaults
    TIER="unknown";       SCALE=1280:720; MAXRATE=3000k; BUFSIZE=6000k; BRT=2500k; CRF=23
fi
echo "source: ${W}x${H}@${FPS} (from $PROBE_FROM) — tier: $TIER, ≤$MAXRATE"

# ---------------------------------------------------------------- ENCODER
# The encode leg DIFFERS from the app on purpose: ATSC video is MPEG-2 and
# media.rs copies it because GStreamer decodes it — no browser can (hls.js
# needs H.264/HEVC via MSE). Copy here produces the classic "audio only" bug:
# AAC plays, MPEG-2 video is silently dropped. So: transcode to H.264, audio
# to AAC, keyframes forced on the 4s segment boundaries for clean HLS cuts.
# Encoder choice:
#   --hw  VAAPI on /dev/dri/renderD128 (Intel): ~0.2 core instead of x264's
#         ~2. Probed first with a 1s synthetic encode; falls back to x264
#         when the GPU/driver can't (headless quirks, missing iHD driver).
#         h264_vaapi is rate-controlled by -b:v (capped via -maxrate).
#   else  libx264, preset from --preset (default veryfast), zerolatency,
#         constrained CRF (CRF ceiling via maxrate/bufsize).
# Deinterlace is conditional in both paths (yadif deint=interlaced — only
# frames the decoder marks interlaced; 720p60 passes through untouched).
# Same spawn shapes (setsid, own group) so teardown is group-kill like the app.

VAAPI_DEV=/dev/dri/renderD128
VAAPI_OK=0
if [[ "$HW" == "1" ]]; then
    if [[ -e "$VAAPI_DEV" ]] && \
       ffmpeg -hide_banner -loglevel error -vaapi_device "$VAAPI_DEV" \
           -f lavfi -i testsrc=duration=1:size=1280x720:rate=30 \
           -vf 'format=nv12,hwupload' -c:v h264_vaapi -quality 4 -f null - \
           >/dev/null 2>&1; then
        VAAPI_OK=1
        echo "encoder: VAAPI (h264_vaapi on $VAAPI_DEV)"
    else
        echo "--hw requested but VAAPI probe failed — falling back to x264" >&2
    fi
fi

# -hwaccel/-hwaccel_device are INPUT options: they must precede the -i they
# apply to. NOTE (bench-verified on this Coffee Lake / i965 box): full-GPU
# MPEG-2 DECODE (hwaccel vaapi) is NOT used on purpose — with broadcast ATSC
# TS the i965 mpeg2 hw decoder either silently no-ops (exit 0, zero frames,
# "Invalid frame dimensions 0x0" on the first corrupt frame) or segfaults
# with the HLS muxer. A silent zero-output encoder is worse than CPU cost,
# so decode stays in software; only the ENCODE runs on the GPU. The proven
# chain processes a 12 s 720p60 sample in ~4.9 s wall (2.4× realtime).
if [[ "$VAAPI_OK" == "1" ]]; then
    FFMPEG_HW_INPUT=()
    FFMPEG_VIDEO=(
        -init_hw_device "vaapi=va:$VAAPI_DEV"
        -vf "yadif=0:-1:1,scale=$SCALE:flags=lanczos,format=nv12,hwupload"
        -c:v h264_vaapi -quality 4 -compression_level 4
    )
    RATE_ARGS=(-b:v "$BRT" -maxrate "$MAXRATE" -bufsize "$BUFSIZE")
else
    FFMPEG_HW_INPUT=()
    FFMPEG_VIDEO=(
        -c:v libx264 -preset "$X264_PRESET" -tune zerolatency
        -vf "yadif=0:-1:1,scale=$SCALE:flags=lanczos" -pix_fmt yuv420p
    )
    RATE_ARGS=(-crf "$CRF" -maxrate "$MAXRATE" -bufsize "$BUFSIZE")
fi

# Audio timeline continuity: RF bit errors corrupt AC-3 frames and ffmpeg
# drops them, leaving 3-4 s HOLES in the AAC timestamps. A 10-segment live
# window never lived long enough to care, but a 30-min one does — hls.js
# hits the holes ~15 min in, injects silence over them, then wedges the
# stream (bench: "Injecting 153 audio frames @ 299.9s due to 3264 ms gap",
# then Demuxer error / dead player). aresample async fills the gaps by
# time-stretching so the timeline stays contiguous. NB: async=1 ONLY — do
# NOT add first_pts=0: re-anchoring audio at t=0 while video keeps its own
# first PTS desyncs the two timelines and Chrome then never builds a
# seekable range (bench-verified).
AUDIO_ARGS=(-af "aresample=async=1")

# Timeshift window: 15 segments/min × minutes. 0 = classic 10-segment live
# window (the old default). 30 min ≈ 450 × ~2 MB ≈ 1 GB on the scratch SSD
# (/mnt/scratch — 229G; /tmp is an 8 GB tmpfs and /var/tmp shares the root
# NVMe with everything else).
if (( BUFFER_MIN > 0 )); then HLS_LIST=$((BUFFER_MIN * 15)); else HLS_LIST=10; fi

mkfifo "$WORK/tsp.fifo"
printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nSERVICE_ID = %s\n' "$FREQ_HZ" "$PROGRAM" > "$WORK/zap.conf"
# The PSIP capture's epoch is the "now" anchor for the metadata; the main zap
# starts ~20 s later, and psip_meta shifts event times by that much.
START_EPOCH="$(date +%s)"
# Zap + ffmpeg respawn as a UNIT: killing just the ffmpeg (fifo reader) makes
# the zap die of SIGPIPE on its next write — every switch would silently kill
# its tuner (bench-verified). Pidfiles make the kill targets unambiguous from
# the watcher subshells (their FFMPEG_PID/ZAP_PID copies are stale/empty).
spawn_main_zap() {
    setsid dvbv5-zap -a 0 -f 0 -c "$WORK/channels.conf" -p -r -o "$WORK/tsp.fifo" "$NAME" >/dev/null 2>&1 &
    ZAP_PID=$!
    echo "$ZAP_PID" > "$WORK/zap.pid"
}
spawn_main_zap
sleep 0.4
if [[ -s "$WORK/meta.json" ]]; then
    python3 "$SCRIPT_DIR/psip_meta.py" --program "$PROGRAM" \
        --start-epoch "$START_EPOCH" --out "$WORK/meta.json" "$PSIP_TS" \
        >/dev/null 2>&1 || true
fi

# (Re)spawn the encode leg against the CURRENT zap.conf. Used at startup and
# by the channel watcher on every switch: kill ffmpeg, rewrite zap.conf,
# spawn again — the zap itself never stops (a stopped DVR starves the fifo).
spawn_main_ffmpeg() {
    setsid ffmpeg -hide_banner -loglevel error -y \
        "${FFMPEG_HW_INPUT[@]}" \
        -i "$WORK/tsp.fifo" \
        "${FFMPEG_VIDEO[@]}" \
        "${RATE_ARGS[@]}" \
        "${AUDIO_ARGS[@]}" \
        -force_key_frames "expr:gte(t,n_forced*4)" \
        -c:a aac -b:a 128k \
        -f hls -hls_time 4 -hls_list_size "$HLS_LIST" \
        -hls_flags delete_segments+append_list+omit_endlist \
        -hls_segment_filename "$WORK/seg%03d.ts" "$WORK/live.m3u8" 2>"$WORK/ffmpeg.err" &
    FFMPEG_PID=$!
    echo "$FFMPEG_PID" > "$WORK/ffmpeg.pid"
}
spawn_main_ffmpeg

# First-data wait (the app's 90 s loop; the CLI prints progress).
for i in $(seq 1 180); do
    if [[ -s "$WORK/live.m3u8" ]]; then
        echo "first data — streaming"
        break
    fi
    if ! kill -0 "$FFMPEG_PID" 2>/dev/null; then
        echo "ffmpeg died before producing data — tuner down or program filtered" >&2
        exit 3
    fi
    sleep 0.5
done
[[ -s "$WORK/live.m3u8" ]] || { echo "no data in 90 s — antenna/mapping"; exit 3; }
echo "$NAME" > "$WORK/channel-name"   # state.json + sidebar starter

# ---------------------------------------------------------------- PiP (adapter1)
# The PiP leg runs on the SECOND adapter with the same recipe: its own zap
# conf (raw frequency — the channels.conf only covers the main mux), own
# fifo/ffmpeg in its own workdir, tighter ceiling (corner video: 720p /
# 2.5M max). Service lookup needs the pip mux's own scan — reuse pattern:
# a quick scan of the pip rf, then the same awk service lookup. No PSIP for
# the pip leg (its overlay label is just "pip rf N"); its channels come from
# its own scan conf.
start_pip() {
    printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nSERVICE_ID = %s\n' "$PIP_FREQ_HZ" "$PIP_PROGRAM" > "$PIP_WORK/zap.conf"
    echo "$PIP_NAME" > "$PIP_WORK/zap.channel"   # what spawn_pip_zap tunes
    mkfifo "$PIP_WORK/tsp.fifo"
    spawn_pip_zap
    sleep 0.4
    if [[ "$VAAPI_OK" == "1" ]]; then
        PIP_VIDEO=(-init_hw_device "vaapi=va:$VAAPI_DEV" -vf 'yadif=0:-1:1,scale=1280:720:flags=lanczos,format=nv12,hwupload' -c:v h264_vaapi -quality 3 -compression_level 4)
        PIP_RATE=(-b:v 2000k -maxrate 2500k -bufsize 5000k)
    else
        PIP_VIDEO=(-c:v libx264 -preset "$X264_PRESET" -tune zerolatency -vf 'yadif=0:-1:1,scale=1280:720:flags=lanczos' -pix_fmt yuv420p)
        PIP_RATE=(-crf 24 -maxrate 2500k -bufsize 5000k)
    fi
    spawn_pip_ffmpeg
}
# (Re)spawn the pip encode leg against the CURRENT pip zap.conf — the pip
# twin of spawn_main_ffmpeg, used by the pip channel watcher.
spawn_pip_ffmpeg() {
    setsid ffmpeg -hide_banner -loglevel error -y \
        -i "$PIP_WORK/tsp.fifo" \
        "${PIP_VIDEO[@]}" \
        "${PIP_RATE[@]}" \
        "${AUDIO_ARGS[@]}" \
        -force_key_frames "expr:gte(t,n_forced*4)" \
        -c:a aac -b:a 96k \
        -f hls -hls_time 4 -hls_list_size "$HLS_LIST" \
        -hls_flags delete_segments+append_list+omit_endlist \
        -hls_segment_filename "$PIP_WORK/seg%03d.ts" "$PIP_WORK/live.m3u8" 2>"$PIP_WORK/ffmpeg.err" &
    PIP_FFMPEG_PID=$!
    echo "$PIP_FFMPEG_PID" > "$PIP_WORK/ffmpeg.pid"
}
spawn_pip_zap() {
    setsid dvbv5-zap -a 1 -f 0 -c "$PIP_WORK/channels.conf" -p -r -o "$PIP_WORK/tsp.fifo" "$(cat "$PIP_WORK/zap.channel")" >/dev/null 2>&1 &
    PIP_ZAP_PID=$!
    echo "$PIP_ZAP_PID" > "$PIP_WORK/zap.pid"
}

if [[ -n "$PIP_RF" ]]; then
    if [[ ! -e /dev/dvb/adapter1/frontend0 ]]; then
        echo "pip: no adapter1 — running single-tuner" >&2
        PIP_WORK=""; PIP_RF=""
    elif [[ -z "$PIP_PROGRAM" ]]; then
        # Scan the pip mux now (adapter1 is idle; the main pipeline keeps
        # running) so the user can pick a program.
        printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$PIP_FREQ_HZ" > "$PIP_WORK/scan-init.conf"
        timeout 45 dvbv5-scan -a 1 -f 0 -o "$PIP_WORK/channels.conf" "$PIP_WORK/scan-init.conf" >/dev/null 2>&1 || true
        echo "pip: no program given for rf $PIP_RF; services:"
        list_services "$PIP_WORK/channels.conf" | head -20
        echo "      (rerun with --pip $PIP_RF <sid>)"
        PIP_WORK=""; PIP_RF=""
    else
        printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$PIP_FREQ_HZ" > "$PIP_WORK/scan-init.conf"
        timeout 45 dvbv5-scan -a 1 -f 0 -o "$PIP_WORK/channels.conf" "$PIP_WORK/scan-init.conf" >/dev/null 2>&1 || true
        PIP_NAME="$(awk -v sid="$PIP_PROGRAM" '/^\[/{name=substr($0,2,length($0)-2)} /SERVICE_ID/{v=$0; gsub(/[^0-9]/,"",v); if (v+0==sid+0) {print name; exit}}' "$PIP_WORK/channels.conf")"
        if [[ -z "$PIP_NAME" ]]; then
            echo "pip: rf $PIP_RF carries no program $PIP_PROGRAM. Services:"
            list_services "$PIP_WORK/channels.conf" | head -20
            echo "      dropping pip (main stream unaffected)"
            # NB: no kill here — start_pip hasn't run, nothing to tear down
            # (and `kill -9 -0` would signal our OWN process group).
            PIP_ZAP_PID=""; PIP_WORK=""; PIP_RF=""
        else
            echo "pip service: $PIP_NAME (program $PIP_PROGRAM) on adapter1"
            # Own PSIP capture on adapter1 (still free) → pip stations.json
            # for its sidebar; same one-capture-names-all trick as the main.
            if [[ -f "$SCRIPT_DIR/psip_meta.py" ]]; then
                echo "pip psip: capturing ~15 s of rf $PIP_RF metadata…"
                timeout 18 dvbv5-zap -a 1 -f 0 -c "$PIP_WORK/channels.conf" -P -o "$PIP_WORK/psip.ts" "$PIP_NAME" >/dev/null 2>&1 || true
                if [[ -s "$PIP_WORK/psip.ts" ]]; then
                    python3 "$SCRIPT_DIR/psip_meta.py" --stations "$PIP_WORK/stations.json" "$PIP_WORK/psip.ts" \
                        2>"$PIP_WORK/psip.err" || true
                fi
            fi
            # Stamp the pip rows with rf (origin: pip capture) and give the
            # pip drawer the UNION of both muxes' lists (pip's own mux first
            # — that's the cross-mux channel-surfing data; deduped by
            # "rf:program").
            python3 - "$PIP_WORK/stations.json" "$WORK/stations.json" "$RF" "$PIP_RF" <<'PY'
import json, sys
try:
    pip_rows = json.load(open(sys.argv[1]))
except Exception:
    pip_rows = []
try:
    main_rows = json.load(open(sys.argv[2]))
except Exception:
    main_rows = []
main_rf, pip_rf = int(sys.argv[3]), int(sys.argv[4])
for row in pip_rows:
    row["rf"] = pip_rf
for row in main_rows:
    row["rf"] = main_rf
seen, union = set(), []
for row in pip_rows + main_rows:            # pip's own mux first
    key = (row.get("rf"), row["program"])
    if key not in seen:
        seen.add(key)
        union.append(row)
json.dump(union, open(sys.argv[1], "w"), indent=1)
PY
            start_pip
            # Bounded first-data wait for the pip leg; a dead pip mux never
            # takes the main stream down.
            pip_ok=0
            for i in $(seq 1 60); do
                [[ -s "$PIP_WORK/live.m3u8" ]] && { pip_ok=1; break; }
                kill -0 "$PIP_FFMPEG_PID" 2>/dev/null || break
                sleep 0.5
            done
            if [[ "$pip_ok" == "1" ]]; then
                echo "$PIP_NAME" > "$PIP_WORK/channel-name"
                echo "pip: streaming"
            else
                echo "pip: no data in 30 s — dropping pip (main stream unaffected)" >&2
                kill -9 -"$PIP_ZAP_PID" 2>/dev/null || true
                kill -9 -"$PIP_FFMPEG_PID" 2>/dev/null || true
                PIP_ZAP_PID=""; PIP_FFMPEG_PID=""; PIP_WORK=""; PIP_RF=""
            fi
        fi
    fi
fi

# ---------------------------------------------------------------- CHANNEL SWITCHING
# The page lists every service on each mux (stations.json from the PSIP
# TVCT — one capture names all channels). Switching = click → POST /switch
# → a command file → a bash watcher rewrites zap.conf and respawns THAT
# leg's ffmpeg; the zap itself never stops (a stopped DVR starves the fifo
# and the adapter needs re-tuning). Same-tier same-mux switches are
# seamless-ish (~2 s); cross-mux pip switches add a retune (~6 s).
SWITCH_DIR="$WORK/switch"
mkdir -p "$SWITCH_DIR"
echo "$PROGRAM" > "$WORK/program"        # state.json: active (rf, program)
echo "$RF" > "$WORK/rf"

# ---------------------------------------------------------------- MUX SEEDING
# --rfs 33,36: scan each extra mux and merge its station list into BOTH
# drawers, so cross-mux channels are clickable from the UI without a manual
# first switch. Runs SYNCHRONOUSLY before the pip leg starts (a scan retunes
# a frontend — it cannot share adapter1 with the running pip zap; first run
# with background seeding proved that). ~65 s per rf; pip startup waits for
# it, failures just shrink the drawer. The pip watcher holds off while the
# lock file exists.
seed_extra_muxes() {
    touch "$WORK/seed.lock"
    local rf tok
    for tok in $(tr ',' ' ' <<<"$EXTRA_RFS"); do
        [[ "$tok" =~ ^[0-9]+$ ]] || continue
        rf="$(freq_for_rf "$tok")"
        printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$rf" > "$WORK/seed-$tok.conf"
        timeout 45 dvbv5-scan -a 1 -f 0 -o "$WORK/channels-rf$tok.conf" "$WORK/seed-$tok.conf" >/dev/null 2>&1 || true
        grep -q '^\[' "$WORK/channels-rf$tok.conf" 2>/dev/null || { echo "seed rf $tok: no services" >&2; continue; }
        timeout 18 dvbv5-zap -a 1 -f 0 -c "$WORK/channels-rf$tok.conf" -P -o "$WORK/psip-rf$tok.ts" "$(awk '/^\[/{print substr($0,2,length($0)-2); exit}' "$WORK/channels-rf$tok.conf")" >/dev/null 2>&1 || true
        [[ -s "$WORK/psip-rf$tok.ts" ]] || continue
        python3 "$SCRIPT_DIR/psip_meta.py" --stations "$WORK/stations-rf$tok.json" "$WORK/psip-rf$tok.ts" 2>/dev/null || true
        [[ -s "$WORK/stations-rf$tok.json" ]] && echo "seeded rf $tok: $(python3 -c "import json;print(len(json.load(open('$WORK/stations-rf$tok.json'))))" 2>/dev/null) stations"
    done
    # Rebuild both unions with every list we have (home first per drawer).
    python3 - "$WORK" "$RF" "$PIP_RF" "$EXTRA_RFS" <<'PY'
import json, sys, os
work, main_rf, pip_rf, extra = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
lists = {}
try:
    lists[main_rf] = json.load(open(f'{work}/stations.json'))
except Exception:
    pass
for tok in extra.split(','):
    p = f'{work}/stations-rf{tok.strip()}.json'
    if os.path.exists(p):
        try:
            lists[int(tok)] = json.load(open(p))
        except Exception:
            pass
def union(first_rf):
    seen, out = set(), []
    order = [first_rf] + [r for r in sorted(lists) if r != first_rf]
    for rf in order:
        for row in lists.get(rf, []):
            row["rf"] = rf
            key = (rf, row["program"])
            if key not in seen:
                seen.add(key)
                out.append(row)
    return out
if lists:
    json.dump(union(main_rf), open(f'{work}/stations.json', 'w'), indent=1)
    if pip_rf != '' and pip_rf is not None:
        p = f'{work.replace("thedorey-serve", "thedorey-pip")}/stations.json'
        if os.path.exists(os.path.dirname(p)):
            json.dump(union(int(pip_rf)), open(p, 'w'), indent=1)
PY
    rm -f "$WORK/seed.lock"
}

# Mux seeding runs HERE (after the function def, before the pip zap): it
# scans adapter1, which is still free — the only window where a scan can
# run with pip active (running zaps hold their frontends open; bench: EBUSY).
[[ -n "$EXTRA_RFS" ]] && seed_extra_muxes

# Main watcher: 'main <program> <name>' → rewrite main zap.conf, respawn ffmpeg.
(
    while true; do
        cmd="$(cat "$SWITCH_DIR/main" 2>/dev/null || true)"
        if [[ -n "$cmd" ]]; then
            rm -f "$SWITCH_DIR/main"
            prog="$(awk '{print $2}' <<<"$cmd")"
            [[ "$prog" =~ ^[0-9]+$ ]] || continue
            # || true inside the substitution: a missing/empty channels file
            # must not abort the watcher under set -e (that once left RFGEN
            # stuck forever with both watchers dead).
            nname="$(awk -v sid="$prog" '/^\[/{name=substr($0,2,length($0)-2)} /SERVICE_ID/{v=$0; gsub(/[^0-9]/,"",v); if (v+0==sid+0) {print name; exit}}' "$WORK/channels.conf" 2>/dev/null || true)"
            [[ -n "$nname" ]] || continue
            printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nSERVICE_ID = %s\n' "$FREQ_HZ" "$prog" > "$WORK/zap.conf"
            # Zap + ffmpeg cycle as a UNIT, both via pidfiles (a subshell's
            # PID vars are stale; an orphaned old muxer dual-writes the
            # playlist, and a missing re-tune leaves a SIGPIPE-dead zap).
            [[ -s "$WORK/ffmpeg.pid" ]] && kill -9 "$(cat "$WORK/ffmpeg.pid")" 2>/dev/null
            [[ -s "$WORK/zap.pid" ]] && kill -9 "$(cat "$WORK/zap.pid")" 2>/dev/null
            sleep 0.3
            spawn_main_zap
            sleep 0.4
            # Clean slate: the respawned muxer would otherwise reuse segNNN
            # names while append_list inherits the old playlist — duplicate
            # names in one playlist starve every player (bench-verified).
            gen=$(( $(cat "$WORK/gen" 2>/dev/null || echo 0) + 1 ))
            rm -f "$WORK"/live.m3u8 "$WORK"/seg*.ts
            spawn_main_ffmpeg
            for i in $(seq 1 40); do [[ -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
            echo "$gen" > "$WORK/gen"   # gen+1 = playlist gone, fresh one may lag
            echo "$nname" > "$WORK/channel-name"
            psip_epoch="$(date +%s)"
            # Re-stamp the mux from the ORIGINAL capture in the new epoch
            # domain (the EIT 'now' window moves with the epoch), then re-run
            # the stream-shape probe so any freshly-detected codec/geometry
            # lands in the drawer too. Same non-fatal shape as startup.
            python3 "$SCRIPT_DIR/psip_meta.py" --program "$prog" --start-epoch "$psip_epoch" \
                --out "$WORK/meta.json" --stations "$WORK/stations.json" --streams "$PSIP_TS" \
                >/dev/null 2>&1 || true
            if [[ -s "$WORK/stations.json" ]]; then
                python3 - "$WORK/stations.json" "$RF" "$prog" <<'PY' >/dev/null 2>&1 || true
import json, sys
stations, rf, prog = json.load(open(sys.argv[1])), int(sys.argv[2]), int(sys.argv[3])
for row in stations:
    row["rf"] = rf
json.dump(stations, open(sys.argv[1], "w"), indent=1)
PY
            fi
        fi
        sleep 0.5
    done
) &
MAIN_WATCH_PID=$!

# Pip watcher: 'pip <program> <name>' — may need a REAL retune when the
# target mux differs from the current pip rf (stop zap → scan new rf →
# fresh zap). Single-mux switches just respawn ffmpeg.
if [[ -n "$PIP_RF" ]]; then
(
    while true; do
        # Mux seeding scans adapter1 — a concurrent pip retune would clash
        # with the scan's frontend tune.
        [[ -f "$WORK/seed.lock" ]] && { sleep 2; continue; }
        cmd="$(cat "$SWITCH_DIR/pip" 2>/dev/null || true)"
        if [[ -n "$cmd" ]]; then
            rm -f "$SWITCH_DIR/pip"
            rf_tok="$(awk '{print $2}' <<<"$cmd")"
            prog="$(awk '{print $3}' <<<"$cmd")"
            [[ "$prog" =~ ^[0-9]+$ ]] || continue
            if [[ "$rf_tok" =~ ^[0-9]+$ ]] && [[ "$rf_tok" != "$PIP_RF" ]]; then
                # Early gen marker for CROSS-mux only (a retune costs ~35 s of
                # dead air; the page treats "RFGEN" as "keep waiting"). Same-
                # mux switches are fast and just land a new numeric gen.
                prev_gen="$(cat "$PIP_WORK/gen" 2>/dev/null || true)"
                echo RFGEN > "$PIP_WORK/gen"
                # CROSS-MUX: scan the new rf on adapter1, resolve the service
                # there, and swap the adapter's working files over.
                new_freq="$(freq_for_rf "$rf_tok")"
                printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nINVERSION = AUTO\n' "$new_freq" > "$PIP_WORK/scan-init.conf"
                timeout 45 dvbv5-scan -a 1 -f 0 -o "$PIP_WORK/channels-new.conf" "$PIP_WORK/scan-init.conf" >/dev/null 2>&1 || true
                # || true inside the substitution (set -e watcher-death trap —
            # see the main watcher note).
            nname="$(awk -v sid="$prog" '/^\[/{name=substr($0,2,length($0)-2)} /SERVICE_ID/{v=$0; gsub(/[^0-9]/,"",v); if (v+0==sid+0) {print name; exit}}' "$PIP_WORK/channels-new.conf" 2>/dev/null || true)"
                if [[ -z "$nname" ]]; then
                    echo "pip switch: rf $rf_tok carries no program $prog — keeping current" >&2
                    echo "${prev_gen:-0}" > "$PIP_WORK/gen"   # settle the page's wait
                    continue
                fi
                PIP_RF="$rf_tok"; PIP_FREQ_HZ="$new_freq"
                mv "$PIP_WORK/channels-new.conf" "$PIP_WORK/channels.conf"
            else
                nname="$(awk -v sid="$prog" '/^\[/{name=substr($0,2,length($0)-2)} /SERVICE_ID/{v=$0; gsub(/[^0-9]/,"",v); if (v+0==sid+0) {print name; exit}}' "$PIP_WORK/channels.conf")"
                [[ -n "$nname" ]] || continue
            fi
            printf '[LIVE-OTA]\nDELIVERY_SYSTEM = ATSC\nFREQUENCY = %s\nMODULATION = VSB/8\nSERVICE_ID = %s\n' "$PIP_FREQ_HZ" "$prog" > "$PIP_WORK/zap.conf"
            echo "$nname" > "$PIP_WORK/zap.channel"   # retune target
            # Same pidfile + unit-cycle + clean-slate rules as the main.
            [[ -s "$PIP_WORK/ffmpeg.pid" ]] && kill -9 "$(cat "$PIP_WORK/ffmpeg.pid")" 2>/dev/null
            [[ -s "$PIP_WORK/zap.pid" ]] && kill -9 "$(cat "$PIP_WORK/zap.pid")" 2>/dev/null
            sleep 0.3
            spawn_pip_zap
            sleep 0.4
            # Fresh PSIP for the new mux (if we retuned): regenerate the pip
            # drawer's station list — the union again, with the NEW mux's
            # rows first — so the drawer follows the tuner.
            if [[ -f "$SCRIPT_DIR/psip_meta.py" ]]; then
                rm -f "$PIP_WORK/psip.ts"
                timeout 18 dvbv5-zap -a 1 -f 0 -c "$PIP_WORK/channels.conf" -P -o "$PIP_WORK/psip.ts" "$nname" >/dev/null 2>&1 || true
                if [[ -s "$PIP_WORK/psip.ts" ]]; then
                    python3 "$SCRIPT_DIR/psip_meta.py" --stations "$PIP_WORK/stations-new.json" "$PIP_WORK/psip.ts" \
                        2>"$PIP_WORK/psip.err" || true
                    [[ -s "$PIP_WORK/stations-new.json" ]] && mv "$PIP_WORK/stations-new.json" "$PIP_WORK/stations.json"
                fi
            fi
            python3 - "$PIP_WORK/stations.json" "$WORK/stations.json" "$RF" "$PIP_RF" <<'PY'
import json, sys
try:
    pip_rows = json.load(open(sys.argv[1]))
except Exception:
    pip_rows = []
try:
    main_rows = json.load(open(sys.argv[2]))
except Exception:
    main_rows = []
main_rf, pip_rf = int(sys.argv[3]), int(sys.argv[4])
for row in pip_rows:
    row["rf"] = pip_rf
for row in main_rows:
    row["rf"] = main_rf
seen, union = set(), []
for row in pip_rows + main_rows:
    key = (row.get("rf"), row["program"])
    if key not in seen:
        seen.add(key)
        union.append(row)
json.dump(union, open(sys.argv[1], "w"), indent=1)
PY
            # Numeric-safe increment: the gen file can transiently hold
            # "RFGEN" (and $(( RFGEN + 1 )) killed the watcher under set -e).
            pgen=$(python3 -c "print(int(open('$PIP_WORK/gen').read().strip() or 0) + 1)" 2>/dev/null || echo 1)
            rm -f "$PIP_WORK"/live.m3u8 "$PIP_WORK"/seg*.ts
            spawn_pip_ffmpeg
            for i in $(seq 1 40); do [[ -s "$PIP_WORK/live.m3u8" ]] && break; sleep 0.5; done
            echo "$pgen" > "$PIP_WORK/gen"
            echo "$nname" > "$PIP_WORK/channel-name"
        fi
        sleep 0.5
    done
) &
PIP_WATCH_PID=$!
fi

# Mux seeding with no pip leg: adapter1 is free the whole session, so the
# scans can run after the main pipeline is up.
[[ -z "$PIP_RF" && -n "$EXTRA_RFS" ]] && seed_extra_muxes

# ---------------------------------------------------------------- PLAYER PAGE
# One origin serves the page AND the HLS files → no CORS anywhere. hls.js
# from CDN (the client needs internet once for that; Safari/VLC don't).
# Buffer/edge behavior: the server's playlist carries up to --buffer minutes
# of sliding history — seek back anywhere inside it and hls.js plays from
# there. The LIVE chip + double-click snap back to the live edge; the pip
# corner swaps with the main view; the PiP buttons use the browser's real
# requestPictureInPicture (works on the pip corner or, one tuner, the main).
PIP_CFG_JSON="{\"enabled\": $( [[ -n "$PIP_RF" ]] && echo true || echo false ), \"rf\": \"${PIP_RF:-}\", \"program\": \"${PIP_PROGRAM:-}\", \"mainProgram\": \"$PROGRAM\", \"mainRf\": \"$RF\"}"
META_PRESENT=$([[ -s "$WORK/meta.json" ]] && echo 1 || echo 0)
BUFFER_SECONDS=$((BUFFER_MIN * 60))
cat > "$WORK/index.html" <<HTML
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Live OTA</title>
<style>
  body { margin:0; background:#000; color:#ddd; font:14px system-ui, sans-serif;
         display:flex; flex-direction:column; align-items:center; min-height:100vh; }
  .stage { position:relative; width:min(100%, 1280px); margin-top:4vh; }
  video { width:100%; background:#000; display:block; }
  #pip { position:absolute; right:8px; bottom:8px; width:24%; border:1px solid #444;
         border-radius:6px; z-index:2; cursor:pointer; }
  #pip::before { content:"pip rf ${PIP_RF:-}"; position:absolute; top:-1px; left:-1px;
         font-size:10px; background:#000a; padding:1px 6px;
         border-radius:6px 0 6px 0; color:#aaa; z-index:3; }
  #pip.video-off { display:none; }
  .stage.swapped #tv { position:absolute; right:8px; bottom:8px; width:24%;
       border:1px solid #444; border-radius:6px; }
  .stage.swapped #pip { position:relative; width:100%; border:none; }
  .bar { display:flex; gap:10px; align-items:center; margin:10px 0; flex-wrap:wrap; justify-content:center; }
  button { background:#222; color:#ddd; border:1px solid #555; border-radius:6px;
           padding:5px 12px; cursor:pointer; font:inherit; }
  button:hover { background:#333; }
  button.video-off { display:none; }
  .chip { border:1px solid #444; border-radius:12px; padding:2px 10px; font-size:12px; }
  #live-chip { cursor:pointer; user-select:none; }
  #live-chip.behind { color:#ffb454; border-color:#ffb454; }
  #meta { min-height:3.2em; text-align:center; opacity:.85; }
  #meta .t { font-size:16px; color:#fff; }
  #meta .s { font-size:12px; opacity:.7 }
  p { opacity:.6 }
  /* ── channel sidebars ── */
  .rail { position:fixed; top:8px; left:8px; z-index:12; display:flex; flex-direction:column; gap:4px; }
  .rail button { background:#111d; border:1px solid #555; border-radius:6px;
                 color:#ddd; padding:4px 9px; cursor:pointer; font:12px system-ui; }
  .rail button:hover { background:#333d; }
  .drawer { position:fixed; left:0; top:0; bottom:0; width:225px; z-index:11;
            background:#0d0d0df0; border-right:1px solid #333; overflow-y:auto;
            transform:translateX(-105%); transition:transform .22s ease; padding:40px 0 12px; }
  .drawer.open { transform:none; }
  .drawer h3 { margin:0; padding:8px 12px; font-size:12px; color:#999;
               border-bottom:1px solid #262626; position:sticky; top:40px; background:#0d0d0d; }
  .drawer h3 small { color:#666; }
  .drawer .ch { display:block; width:100%; text-align:left; padding:7px 12px;
                background:none; border:0; border-bottom:1px solid #1c1c1c;
                color:#ccc; cursor:pointer; font:13px system-ui; }
  .drawer .ch:hover { background:#1e1e1e; }
  .drawer .ch.switching { color:#ffb454; }
  .drawer .ch.active { background:#1c2b22; color:#fff; box-shadow:inset 3px 0 0 #4a9; }
  .drawer .ch .vc { color:#4a9; font-size:11px; min-width:34px; }
  .drawer .ch .ch-top { display:flex; gap:6px; align-items:baseline; }
  .drawer .ch .xrf { margin-left:auto; font-size:9px; color:#8bd; border:1px solid #457;
                     border-radius:4px; padding:0 4px; }
  .drawer .ch .now { display:block; font-size:11px; color:#9a9; opacity:.8;
                     white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .drawer .ch .shape { display:inline-block; font-size:9px; color:#78a; margin-left:6px;
                       border:1px solid #557; border-radius:4px; padding:0 4px; }
  #cc-chip { cursor:pointer; }
  #cc-chip.on { color:#4a9; border-color:#4a9; font-weight:700; }
  .drawer .none { padding:10px 12px; color:#777; font-size:12px; }
</style>
</head>
<body>
<div class="rail">
  <button id="tab-main" title="channel list — main">☰ main</button>
  <button id="tab-pip" class="video-off" title="channel list — pip">☰ pip</button>
</div>
<nav class="drawer" id="drawer-main">
  <h3>main · rf ${RF} <small>click to tune</small></h3>
  <div class="none">loading stations…</div>
</nav>
<nav class="drawer" id="drawer-pip">
  <h3>pip · rf ${PIP_RF:-} <small>click to tune</small></h3>
  <div class="none">loading stations…</div>
</nav>
<div class="stage" id="stage">
  <video id="tv" controls autoplay muted playsinline>
    <track id="cc-track" kind="captions" label="Captions" default hidden>
  </video>
  <video id="pip" class="video-off" controls muted playsinline></video>
</div>
<div class="bar">
  <button id="swap-btn" class="video-off" title="swap main and pip">⇄ swap</button>
  <button id="pip-btn" class="video-off" title="pop the pip corner out">⧉ pip PiP</button>
  <button id="main-pip-btn" title="pop the main video out">⧉ main PiP</button>
  <span id="live-chip" class="chip" title="click to jump to the live edge">LIVE</span>
  <span id="behind-chip" class="chip">−0 s</span>
  <span id="cc-chip" class="chip video-off" title="toggle captions (CC = broadcast captions, ST = whisper speech-to-text)">CC</span>
</div>
<div id="meta"></div>
<p>Live OTA · rewind/pause works inside the ${BUFFER_MIN}-min window · double-click video or click LIVE to snap back · refresh if it stalls</p>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script>
<script>
  const video = document.getElementById('tv');
  const pip = document.getElementById('pip');
  const stage = document.getElementById('stage');
  const CFG = $PIP_CFG_JSON;
  const META_PRESENT = $META_PRESENT;
  const BACKBUF = $BUFFER_SECONDS > 0 ? $BUFFER_SECONDS : 30;
  let swapped = false;

  function attach(el, url) {
    // Prefer hls.js/MSE over native whenever MSE exists: Chrome 154 answers
    // canPlayType('vnd.apple.mpegurl') with "maybe" and then plays natively
    // but exposes NO seekable range — which breaks the LIVE/rewind controls
    // (bench-verified). The MSE path is the only one with a real timeline.
    if (window.Hls && Hls.isSupported()) {
      // NB: NO liveDurationInfinity here — bench-verified on Chrome 154 that
      // it wedges the stream mid-window (hls.js aborts + resets the MSE
      // SourceBuffers → DEMUXER_ERROR_COULD_NOT_PARSE). Plain live mode
      // follows the sliding edge on its own; backBufferLength keeps the
      // rewind buffer.
      const hls = new Hls({ backBufferLength: BACKBUF, ...(window.PAGE_HLS_OPTS || {}) });
      hls.loadSource(url);
      hls.attachMedia(el);
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        const isPip = el === pip;
        // A channel switch OWNS recovery for its leg (it wipes the playlist
        // by design and rebuilds after the new generation); an auto-rebuild
        // racing the switch's rebuild orphans the video element (bench:
        // frozen main video despite a healthy new stream).
        if (switching[isPip ? 'pip' : 'main']) return;
        // NEVER reload the page from an hls error: mid-switch the watcher
        // wipes the playlist for a second and a reload here used to blink
        // the whole player (and detach the sidebar mid-click). Both legs
        // rebuild their own session, bounded.
        const retries = isPip ? ++pipRetries : ++mainRetries;
        const cap = isPip ? 10 : 20;
        if (retries > cap) return;
        try { hls.destroy(); } catch (_e) {}
        setTimeout(() => {
          const fresh = attach(el, new URL(isPip ? 'pip/live.m3u8' : 'live.m3u8', location.href).href);
          if (isPip) pipHls = fresh; else mainHls = fresh;
          kick(el);
        }, 2500);
      });
      return hls;
    }
    if (el.canPlayType('application/vnd.apple.mpegurl')) {
      el.src = url; // Safari native HLS
      return null;
    }
    document.body.innerHTML = '<p style="margin-top:20vh">No MSE support — open live.m3u8 in VLC instead.</p>';
    return null;
  }
  let mainHls = attach(video, new URL('live.m3u8', location.href).href);
  let pipHls = null, pipRetries = 0, mainRetries = 0;
  const switching = { main: false, pip: false }; // a channel switch is in flight
  if (CFG.enabled) {
    pipHls = attach(pip, new URL('pip/live.m3u8', location.href).href);
    pip.addEventListener('playing', () => { pipRetries = 0; });
    pip.classList.remove('video-off');
    document.getElementById('swap-btn').classList.remove('video-off');
    document.getElementById('pip-btn').classList.remove('video-off');
    document.getElementById('tab-pip').classList.remove('video-off');
    // Native paths (and some autoplay policies) park the corner video.
    setTimeout(() => kick(pip), 1500);
  }

  // ── captions (closed captions from the broadcast, or whisper STT) ──────
  // captions.vtt is regenerated by the server-side captions.py daemon as
  // the PSIP capture grows; captions.meta says which source produced it:
  // "cc" = the station's real CEA-608/708 captions, "auto" = whisper
  // speech-to-text (rougher, machine-made — say so in the chip label).
  // The track src busts with a cache-buster so WebKit/Chrome re-fetch
  // instead of serving the cached file from the first generation.
  const ccChip = document.getElementById('cc-chip');
  const ccTrack = document.getElementById('cc-track');
  let ccOn = false, ccSrc = null;
  function ccApply() {
    if (ccOn && ccSrc) {
      ccTrack.src = ccSrc;
      ccTrack.hidden = false;
      ccTrack.track.mode = 'showing';
      ccChip.classList.add('on');
      video.textTracks && video.textTracks[0] && (video.textTracks[0].mode = 'showing');
    } else {
      ccTrack.track.mode = 'disabled';
      ccChip.classList.remove('on');
    }
  }
  function ccRefresh() {
    fetch('captions.meta', { cache: 'no-store' }).then(r => r.ok ? r.text() : null).then(meta => {
      if (!meta) { ccSrc = null; if (!ccOn) ccChip.classList.add('video-off'); return; }
      const source = meta.trim();
      const bust = Math.floor(Date.now() / 20000);   // re-fetch regularly
      const next = 'captions.vtt?cb=' + bust + (source === 'auto' ? '&src=auto' : '');
      ccChip.classList.remove('video-off');
      ccChip.textContent = source === 'auto' ? 'ST' : 'CC';
      ccSrc = next;
      ccApply();
    }).catch(() => {});
  }
  ccChip.onclick = () => { ccOn = !ccOn; ccApply(); };
  ccRefresh();
  setInterval(ccRefresh, 30000);   // the daemon regenerates ~every capture pass

  // ── channel sidebars (stations.json from the PSIP TVCT) ────────────────
  // Click a station → POST /switch {which, program} → the server-side
  // watcher rewrites that leg's zap.conf and respawns its ffmpeg; the page
  // then reloads that video's hls.js session. Main switches also refresh
  // the now/next line once the new metadata lands.
  // Autoplay after a (re)build can't be a one-shot: right after attach the
  // element has no buffered data yet, the single play() rejects, and the
  // video stays frozen forever. Keep nudging until it actually plays.
  async function kick(el) {
    for (let i = 0; i < 12; i++) {
      try { await el.play(); if (!el.paused) return; } catch (_e) {}
      await new Promise(res => setTimeout(res, 800));
    }
  }

  const drawers = { main: document.getElementById('drawer-main'),
                    pip: document.getElementById('drawer-pip') };
  const STATIONS = { main: [], pip: [] };
  function toggleDrawer(which) {
    const target = drawers[which];
    const open = !target.classList.contains('open');
    Object.values(drawers).forEach(d => d.classList.remove('open'));
    if (open) target.classList.add('open');
  }
  document.getElementById('tab-main').onclick = () => toggleDrawer('main');
  document.getElementById('tab-pip').onclick = () => toggleDrawer('pip');

  function fillDrawer(which, stations, activeProg) {
    STATIONS[which] = stations || [];
    // Accept a bare program id (initial render) or {rf, program} (refresh).
    if (activeProg === null || activeProg === undefined || typeof activeProg === 'object') {
      // keep as-is
    } else {
      activeProg = { program: activeProg, rf: which === 'main' ? CFG.mainRf : CFG.rf };
    }
    const isActive = st => activeProg && typeof activeProg === 'object' &&
      String(st.program) === String(activeProg.program) &&
      String(st.rf || '') === String(activeProg.rf || '');
    if (!stations || !stations.length) {
      drawers[which].querySelector('.none').textContent = 'no stations parsed';
      return;
    }
    drawers[which].querySelectorAll('.ch').forEach(b => b.remove());
    const none = drawers[which].querySelector('.none');
    if (none) none.remove();
    const homeRf = which === 'main' ? CFG.mainRf : CFG.rf;
    const fmtT = e => e ? new Date(e.start_epoch * 1000).toTimeString().slice(0, 5) : '';
    for (const st of stations) {
      const b = document.createElement('button');
      const cross = st.rf && String(st.rf) !== String(homeRf);
      b.className = 'ch' + (isActive(st) ? ' active' : '');
      b.dataset.prog = st.program;
      b.dataset.name = st.name;
      b.dataset.vc = st.vchannel;
      b.dataset.rf = st.rf || '';
      if (cross) b.dataset.xrf = st.rf;
      // now/next guide: a small gray "now" line on the row + the full
      // detail on hover (title attr — free tooltip, no CSS popovers needed).
      if (st.now) b.dataset.now = 'now ' + fmtT(st.now) + ' ' + st.now.title;
      // codec/res chip (psip_meta.py --streams): "MPEG-2 720p" per row.
      if (st.codec) b.dataset.shape = st.codec + (st.res ? ' ' + st.res + 'p' : '');
      const tip = [st.vchannel + ' ' + st.name];
      if (st.now) tip.push('now:  ' + fmtT(st.now) + '  ' + st.now.title + (st.now.rating ? '  [' + st.now.rating + ']' : ''));
      if (st.next) tip.push('next: ' + fmtT(st.next) + '  ' + st.next.title);
      if (cross) tip.push('on rf ' + st.rf + ' — retuning takes ~35 s');
      b.title = tip.join('\n');
      setLabel(b);
      b.onclick = () => switchStream(which, st.program, st.rf, b);
      drawers[which].appendChild(b);
    }
  }
  function setLabel(btn) {
    btn.innerHTML = '';
    const top = document.createElement('span');
    top.className = 'ch-top';
    const vc = document.createElement('span');
    vc.className = 'vc';
    vc.textContent = btn.dataset.vc || '';
    top.appendChild(vc);
    top.appendChild(document.createTextNode(btn.dataset.name || ''));
    if (btn.dataset.shape) {
      const shape = document.createElement('span');
      shape.className = 'shape';
      shape.textContent = btn.dataset.shape;
      top.appendChild(shape);
    }
    if (btn.dataset.xrf) {
      const x = document.createElement('span');
      x.className = 'xrf';
      x.textContent = 'rf' + btn.dataset.xrf;
      top.appendChild(x);
    }
    btn.appendChild(top);
    if (btn.dataset.now) {
      const sub = document.createElement('span');
      sub.className = 'now';
      sub.textContent = btn.dataset.now;
      btn.appendChild(sub);
    }
  }

  async function switchStream(which, prog, rf, btn) {
    const homeRf = which === 'main' ? CFG.mainRf : CFG.rf;
    const isCross = rf && String(rf) !== String(homeRf);
    if (btn) {
      btn.classList.add('switching');
      btn.dataset.name = isCross ? 'retuning ~35 s…' : 'tuning…';
      btn.dataset.now = '';
      setLabel(btn);
    }
    const body = new URLSearchParams({ which, program: String(prog) });
    if (isCross) body.set('rf', String(rf));
    let genBefore = null;
    try {
      genBefore = (await (await fetch('state.json', { cache: 'no-store' })).json())[which].gen;
      const r = await fetch('switch', { method: 'POST', body });
      if (!r.ok) throw new Error(await r.text());
    } catch (e) {
      if (btn) { btn.classList.remove('switching'); btn.dataset.name = 'failed'; setLabel(btn); }
      console.warn('switch failed:', e);
      return;
    }
    switching[which] = true; // error handler stands down while the retune runs
    // The watcher kills the muxer, WIPES the playlist (segment names must
    // never repeat inside one playlist), respawns and announces a new
    // generation in state.json — rebuild only once the new generation is
    // serving, or the fresh session inherits stale data and starves. A pip
    // cross-mux retune announces "RFGEN" first (~35 s of scanning + PSIP
    // capture ahead); keep waiting through it. Main gen is numeric only.
    const settled = g => g !== 'RFGEN' && g !== '' && String(g) !== String(genBefore);
    let gen = genBefore;
    for (let i = 0; i < 90 && !settled(gen); i++) {
      await new Promise(res => setTimeout(res, 500));
      try { gen = (await (await fetch('state.json', { cache: 'no-store' })).json())[which].gen; } catch (_e) {}
    }
    if (gen === genBefore) { // watcher never acknowledged — leave as was
      switching[which] = false;
      if (btn) { btn.classList.remove('switching'); btn.dataset.name = 'stuck'; setLabel(btn); }
      return;
    }
    if (which === 'main') {
      if (mainHls) mainHls.destroy();
      mainHls = attach(video, new URL('live.m3u8', location.href).href);
      kick(video);
      setTimeout(() => fetch('meta.json').then(r => r.ok ? r.json() : null).then(m => {
        if (m && m.now) {
          const el = document.getElementById('meta');
          el.innerHTML = '<div class="t"></div><div class="s"></div>';
          el.querySelector('.t').textContent = m.channel_name || '';
          el.querySelector('.s').textContent = 'now: ' + (m.now.title || '?') +
            (m.next && m.next.title ? '  ·  next: ' + m.next.title : '');
        }
      }).catch(() => {}), 4000);
    } else {
      if (pipHls) pipHls.destroy();
      pipHls = attach(pip, new URL('pip/live.m3u8', location.href).href);
      kick(pip);
    }
    if (btn) {
      // restore real labels from the stations map, then mark the new active
      drawers[which].querySelectorAll('.ch').forEach(b => {
        const st = STATIONS[which].find(s => String(s.program) === b.dataset.prog);
        b.dataset.name = st ? st.name : b.dataset.name;
        b.classList.remove('active', 'switching');
        setLabel(b);
      });
      btn.classList.add('active');
      // Give the click its visual feedback, then get the drawer out of the way.
      setTimeout(() => drawers[which].classList.remove('open'), 1400);
    }
    switching[which] = false; // error handler resumes normal retry caps
  }

  fetch('stations.json').then(r => r.ok ? r.json() : null)
    .then(s => fillDrawer('main', s, CFG.mainProgram)).catch(() => {});
  if (CFG.enabled) {
    fetch('pip/stations.json').then(r => r.ok ? r.json() : null)
      .then(s => fillDrawer('pip', s, CFG.program)).catch(() => {});
  }
  // Re-pull the lists periodically: mux seeding (~90 s) and pip cross-mux
  // retunes rewrite them server-side; rows re-render with fresh tooltips
  // and the (rf, program)-accurate active marker.
  async function refreshStations() {
    try {
      const st = await fetch('state.json', { cache: 'no-store' }).then(r => r.json());
      const m = await fetch('stations.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
      if (m) fillDrawer('main', m, st.main);
      if (CFG.enabled) {
        const p = await fetch('pip/stations.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
        if (p) fillDrawer('pip', p, st.pip);
      }
    } catch (_e) {}
  }
  setInterval(refreshStations, 45000);
  setTimeout(refreshStations, 90000); // right after --rfs seeding lands

  // ── keyboard channel surf ────────────────────────────────────────────────
  // Digits type a target (program number or virtual channel like "513") into
  // the main drawer's h3 title line; Enter tunes the best match, Backspace
  // edits, Escape cancels. The drawer must be OPEN for capture: with it shut
  // every keystroke would retune the video mid-playback.
  const digit = { buf: '' };
  function digitEcho(which) {
    const h3 = drawers[which].querySelector('h3');
    const echo = h3.querySelector('.kbd');
    const label = digit.buf ? ' → tune ' + digit.buf : '';
    if (echo) echo.textContent = label;
    else {
      const el = document.createElement('small');
      el.className = 'kbd';
      el.style.color = '#ffb454';
      el.textContent = label;
      h3.appendChild(el);
    }
  }
  function digitClear(which) { digit.buf = ''; digitEcho(which); }
  function digitCandidates(which, buf) {
    // Match order: vchannel with the dot typed through ("513" → 51.3),
    // exact program number, vchannel major ("51" → 51.1, 51.2 …), then
    // program-prefix. First non-empty pool wins.
    const rows = STATIONS[which];
    const normvc = s => String(s.vchannel || '').replace('.', '');
    const pools = [
      rows.filter(s => normvc(s) === buf),
      rows.filter(s => String(s.program) === buf),
      rows.filter(s => normvc(s).startsWith(buf)),
      rows.filter(s => String(s.program).startsWith(buf)),
    ];
    for (const pool of pools) if (pool.length) return pool;
    return [];
  }
  document.addEventListener('keydown', ev => {
    // Never fight with form fields or browser shortcuts (Ctrl+R etc.).
    if (ev.ctrlKey || ev.metaKey || ev.altKey || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    const which = drawers.main.classList.contains('open') ? 'main' :
                  CFG.enabled && drawers.pip.classList.contains('open') ? 'pip' : null;
    if (!which) return;
    if (/^[0-9]$/.test(ev.key)) {
      if (digit.buf.length < 5) { digit.buf += ev.key; digitEcho(which); }
      ev.preventDefault();
    } else if (ev.key === 'Backspace' && digit.buf) {
      digit.buf = digit.buf.slice(0, -1); digitEcho(which); ev.preventDefault();
    } else if (ev.key === 'Enter' && digit.buf) {
      const cands = digitCandidates(which, digit.buf);
      if (!cands.length) { digitClear(which); return; }
      const st = cands[0];
      digitClear(which);
      switchStream(which, st.program, st.rf, drawers[which].querySelector('.ch[data-prog="' + st.program + '"]'));
      ev.preventDefault();
    } else if (ev.key === 'Escape') {
      if (digit.buf) { digitClear(which); ev.preventDefault(); }
    }
  });

  // ── live edge tracking (LIVE chip + behind counter) ────────────────────
  const liveChip = document.getElementById('live-chip');
  const behindChip = document.getElementById('behind-chip');
  let live = true;
  function edge() {
    return video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0;
  }
  function goLive() {
    // play() unconditionally: right after a channel-switch rebuild the
    // seekable range is still empty and a seek-guarded play would no-op,
    // leaving the main video frozen (bench-found).
    if (video.seekable.length) video.currentTime = edge();
    video.play().catch(() => {});
  }
  setInterval(() => {
    if (!video.seekable.length) return;
    const on = video.currentTime >= edge() - 8;
    if (on !== live) { live = on; liveChip.classList.toggle('behind', !live);
      liveChip.textContent = live ? 'LIVE' : 'REWOUND'; }
    const behind = Math.round(edge() - video.currentTime);
    behindChip.textContent = (behind > 0 ? '−' + behind + ' s' : 'live');
    // The server keeps appending; follow the edge while in live mode (native
    // Safari doesn't on its own, and hls.js can drift on slow decodes).
    if (live && !video.paused && behind > 6) video.currentTime = edge();
  }, 1000);
  liveChip.onclick = goLive;
  video.addEventListener('dblclick', goLive);

  // ── stall watchdog ──────────────────────────────────────────────────
  // Long windows can still accumulate real holes in the source timeline
  // (RF bit errors → dropped audio frames). If the head stops moving while
  // playback is expected: snap to the live edge, then an explicit play(),
  // then a bounded reload — never an infinite reload loop.
  let lastT = 0, stuck = 0;
  setInterval(() => {
    if (video.readyState < 2) return;           // nothing decoded yet
    const moved = Math.abs(video.currentTime - lastT) > 0.2;
    lastT = video.currentTime;
    if (moved) { stuck = 0; mainRetries = 0; return; }
    stuck++;
    if (stuck === 2) goLive();
    else if (stuck === 4) video.play().catch(() => {});
    else if (stuck >= 6) {
      const n = (+sessionStorage.tasReloads || 0) + 1;
      if (n <= 2) { sessionStorage.tasReloads = n; location.reload(); }
    }
  }, 1000);
  // A tab that plays cleanly for 5 min earns its reload budget back.
  setInterval(() => {
    if (!video.paused && video.readyState >= 2) sessionStorage.tasReloads = 0;
  }, 300000);

  // ── pip swap + browser Picture-in-Picture ──────────────────────────────
  document.getElementById('swap-btn').onclick = () => {
    swapped = !swapped;
    stage.classList.toggle('swapped', swapped);
    if (swapped) pip.play().catch(() => {});
  };
  async function popOut(el, btn) {
    try {
      if (document.pictureInPictureElement === el) await document.exitPictureInPicture();
      else await el.requestPictureInPicture();
    } catch (e) { btn.title = 'PiP failed: ' + e; }
  }
  document.getElementById('pip-btn').onclick = function () { popOut(pip, this); };
  document.getElementById('main-pip-btn').onclick = function () { popOut(video, this); };

  // ── PSIP metadata (ATSC A/65: channel name, now/next, rating) ──────────
  // The guide is a start-of-session snapshot; roll now→next forward client-
  // side as programs end so long (30-min-buffer) stays stay correct.
  if (META_PRESENT) {
    const metaBox = document.getElementById('meta');
    const hhmm = d => d.toTimeString().slice(0, 5);
    const label = (ev, tag) => {
      if (!ev || !ev.title) return '';
      let t = tag + ': ' + ev.title;
      if (ev.start_epoch && ev.duration_seconds) {
        const s = new Date(ev.start_epoch * 1000);
        const e = new Date((ev.start_epoch + ev.duration_seconds) * 1000);
        t += '  ' + hhmm(s) + '–' + hhmm(e);
      }
      if (ev.rating) t += ' · ' + ev.rating;
      return t;
    };
    let m = null;
    const render = () => {
      if (!m) return;
      const sec = Math.floor(Date.now() / 1000);
      let now = m.now, next = m.next;
      if (now && next && now.start_epoch + now.duration_seconds <= sec) { now = next; next = null; }
      metaBox.innerHTML =
        '<div class="t">' + (m.channel_name || m.service_name || '') + '</div>' +
        '<div class="s">' + label(now, 'now') +
        (next ? ' &nbsp;·&nbsp; ' + label(next, 'next') : '') +
        (next ? '' : ' &nbsp;·&nbsp; guide from stream start') + '</div>';
    };
    fetch('meta.json').then(r => r.json()).then(j => {
      m = j; render(); setInterval(render, 30000);
    }).catch(() => {});
  }
</script>
</body>
</html>
HTML

# Tiny static server with the MIME types HLS needs (python's defaults would
# send .m3u8 as octet-stream, which Safari's native player rejects).
# Serves both workdirs: the root is $WORK, and /pip/* maps into $PIP_WORK so
# the single origin carries both streams (no CORS anywhere).
cat > "$WORK/serve.py" <<PY
import http.server, os, time
ROOT = "$WORK"
PIP = "$PIP_WORK" or None

def _slurp(path):
    try:
        return open(path).read().strip()
    except OSError:
        return ''

def _int_or(v, default=0):
    # gen files can transiently hold "RFGEN" (pip cross-mux retune marker);
    # state.json must never 500 on that.
    try:
        return int(v)
    except (TypeError, ValueError):
        return default

def _zombie(path):
    # True while a switch command sits unclaimed (>3 s = watcher dead).
    try:
        return time.time() - os.path.getmtime(path) > 3
    except OSError:
        return False
class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.m3u8': 'application/vnd.apple.mpegurl',
        '.ts': 'video/mp2t',
        '.vtt': 'text/vtt',
    }
    def log_message(self, *a):  # keep tuner output readable
        pass
    def copyfile(self, src, dst):
        # Browsers routinely abort segment fetches mid-flight (they only keep
        # the rolling window's tail); a dead client must not print a traceback
        # per abandoned segment.
        try:
            super().copyfile(src, dst)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
    def translate_path(self, path):
        path = path.split('?')[0].split('#')[0]
        if PIP and path.startswith('/pip/'):
            sub = os.path.normpath(path[len('/pip/'):]).lstrip('/')
            target = os.path.realpath(os.path.join(PIP, sub))
            if target.startswith(os.path.realpath(PIP) + os.sep) or target == os.path.realpath(PIP):
                return target
            return os.path.join(ROOT, 'forbidden')  # traversal attempt
        target = os.path.realpath(os.path.join(ROOT, path.lstrip('/')))
        if target.startswith(os.path.realpath(ROOT) + os.sep) or target == os.path.realpath(ROOT):
            return target
        return os.path.join(ROOT, 'forbidden')
    def do_POST(self):
        if self.path.split('?')[0].rstrip('/') == '/switch':
            n = int(self.headers.get('Content-Length') or 0)
            params = dict(p.split('=', 1) for p in self.rfile.read(n).decode().split('&') if '=' in p)
            which = params.get('which', '')
            prog = params.get('program', '')
            if which not in ('main', 'pip') or not prog.isdigit():
                self.send_response(400); self.end_headers()
                self.wfile.write(b'bad which/program')
                return
            if which == 'pip' and not PIP:
                self.send_response(409); self.end_headers()
                self.wfile.write(b'no pip tuner')
                return
            # Drop the command for the leg's bash watcher (it rewrites
            # zap.conf + respawns that ffmpeg).
            with open(os.path.join(ROOT, 'switch', which), 'w') as f:
                f.write(f'{which} {prog}')
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.end_headers()
            self.wfile.write(f'switching {which} to program {prog}'.encode())
            return
        self.send_response(404); self.end_headers()
    def do_GET(self):
        if self.path.split('?')[0].rstrip('/') == '/state.json':
            import json as _json
            state = {
                'main': {'name': _slurp(os.path.join(ROOT, 'channel-name')),
                         'gen': _int_or(_slurp(os.path.join(ROOT, 'gen'))),
                         'zombie': _zombie(os.path.join(ROOT, 'switch', 'main'))},
            }
            if PIP:
                state['pip'] = {'name': _slurp(os.path.join(PIP, 'channel-name')),
                                'gen': _slurp(os.path.join(PIP, 'gen')) or 0,
                                'zombie': _zombie(os.path.join(ROOT, 'switch', 'pip'))}
            body = _json.dumps(state).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            # Heuristic caching once returned a stale gen-0 body to the page's
            # switch polling — live state must never be cached.
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()
    def end_headers(self):
        # Live JSON must never be cached (a stale stations.json once emptied
        # the sidebars). NB: headers can only be added inside end_headers —
        # a bare send_header() before send_response() raises.
        if self.path.split('?')[0].rstrip('/') in ('/meta.json', '/stations.json', '/pip/stations.json', '/captions.meta'):
            self.send_header('Cache-Control', 'no-store')
        if self.path.split('?')[0].startswith('/captions.vtt'):
            # The daemon rewrites captions.vtt in place; a cached copy at
            # generation N leaves ghost cues from a playlist the page is no
            # longer playing. No-store is safe (LAN-local, tiny).
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()
http.server.ThreadingHTTPServer.allow_reuse_address = True
http.server.ThreadingHTTPServer(('0.0.0.0', $PORT), Handler).serve_forever()
PY

python3 "$WORK/serve.py" &
SERVER_PID=$!

echo
echo "──────────────────────────────────────────────"
for ip in $(hostname -I 2>/dev/null); do
    echo "  watch:  http://$ip:$PORT/"
done
echo "  (this box)  http://localhost:$PORT/"
echo "  VLC fallback: http://<this-ip>:$PORT/live.m3u8"
[[ -n "$PIP_RF" ]] && echo "  pip (adapter1): $PIP_NAME rf $PIP_RF — /pip/live.m3u8"
echo "  timeshift window: $BUFFER_MIN min ($HLS_LIST segments on $WORK_BASE)"
echo "──────────────────────────────────────────────"
if [[ "$DURATION" =~ ^[0-9]+$ ]] && [[ "$DURATION" -gt 0 ]]; then
    echo "auto-stop in $DURATION min (Ctrl+C stops now)"
    # The MAIN shell sleeps out the duration in interruptible slices
    # (sleep & wait: a trapped INT/TERM/HUP interrupts the wait immediately),
    # then takes the server down — the EXIT trap does the tuner teardown
    # (group-kill zap|ffmpeg, release devices). One code path serves "timer
    # fired" and "operator said stop". The old backgrounded
    # `( sleep N; kill … ) &` subshell died with the parent session on HUP
    # (detached runs) and the stop signal was simply never sent.
    total=$((DURATION * 60)); slept=0
    while (( slept < total )); do
        sleep 5 & wait $! || true
        slept=$((slept + 5))
        kill -0 "$SERVER_PID" 2>/dev/null || break # server died early
    done
    kill -TERM "$SERVER_PID" 2>/dev/null || true
else
    echo "Ctrl+C to stop (tunes down, devices released)"
    echo
    # NB: no `exec` — the shell (and its EXIT trap) must survive so the
    # zap|ffmpeg groups get group-killed when the server stops.
    wait "$SERVER_PID" || true
fi
