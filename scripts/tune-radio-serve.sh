#!/usr/bin/env bash
# tune-radio-serve — tune-and-serve.sh's radio twin. Same pipeline as the
# app's OTA radio (media.rs start_radio_live) and tune-radio-and-play.sh:
# rtl_fm → ffmpeg → HLS — but served over HTTP so any browser on the LAN
# can listen, with the TV player's channel-surfing UX:
#
#   scripts/tune-radio-serve.sh [freq] [options]
#     freq     FM frequency: MHz decimal (94.5) or kHz integer (94500).
#              Without one, the band is swept and the strongest carrier
#              plays.
#
# Options:
#   --scan           Sweep + name carriers, then exit (no playback)
#   --no-scan        Skip the startup sweep (sidebar = current station
#                    only; startup drops from ~105 s to ~15 s)
#   --port N         HTTP port (default 8096, binds 0.0.0.0)
#   --buffer MIN     Sliding timeshift window in minutes (default 30:
#                    pause / rewind / FF in the browser; 2 s segments)
#   --gain N         rtl_fm tuner gain, dB (default: 40 — the app's value)
#   --hd [N]         HD Radio via nrsc5: digital program N (0=HD1 default,
#                    1=HD2, 2=HD3) on the tuned frequency — 44.1 kHz stereo
#                    with live Title/Artist in the dial. The drawer gains
#                    HD1–HD3 buttons; a station click retunes HD to that
#                    frequency (dead air if the station has no HD signal).
#   --hd-scan        Probe every swept carrier for an HD Radio (IBOC)
#                    signal (~9 s each, ≈2–3 min for a full band) and name
#                    it from the digital SIS; the drawer tags HD carriers.
#   --probe-all      RDS-name every swept carrier at startup (~10 s each)
#   --duration MIN   Auto-stop after MIN minutes (0 = until Ctrl+C)
#   --record MIN     Record to the app's library (~/Music/thedorey-
#                    recordings/radio unless --record-dir): collects the
#                    HLS segments as they air and finalizes a lossless
#                    .m4a (mode-agnostic — works for analog and HD).
#   --record-dir DIR Recording output directory (created on demand)
#   --keep           Keep the HLS dir after exit
#   -h | --help
#
# Startup is ~105 s with the sweep (rtl_power ≤90 s + RDS probe ~10 s) —
# --no-scan when you just want one frequency fast. Without --probe-all,
# only the playing station is RDS-named; switching to an unnamed one costs
# the probe's ~10 s (the dongle must stop listening before it can probe:
# redsea needs the dongle, and wbfm playback strips the RDS carrier).
#
# COEXISTENCE with the TV CLIs (bench rule): this script reaps ONLY
# rtl_fm/nrsc5 + s16le ffmpegs — DVB adapters and the TV session are untouched,
# so TV and radio can serve side by side (TV :8095, radio :8096). The
# reverse is NOT true: the TV CLIs' and the app's reaper kill ALL
# rtl_fm — start radio AFTER TV, and expect radio to die if the TV
# session restarts.
set -euo pipefail

USAGE="$(sed -n '2,40p' "$0")"
PORT=8096; BUFFER_MIN=30; GAIN=40; DURATION=0; KEEP=0; PROBE_ALL=0; HD_SCAN=0; HD_PROG=""
RECORD_MIN=""; RECORD_DIR="$HOME/Music/thedorey-recordings/radio"
SCAN_ONLY=0; NO_SCAN=0; FREQ_IN=""
# NB: every branch must shift — a missing shift here silently spins the
# loop forever (the trap both TV CLIs document).
while [[ $# -gt 0 ]]; do
    case "$1" in
        --scan) SCAN_ONLY=1; shift ;;
        --no-scan) NO_SCAN=1; shift ;;
        --port) PORT="$2"; shift 2 ;;
        --buffer) BUFFER_MIN="$2"; shift 2 ;;
        --gain) GAIN="$2"; shift 2 ;;
        --hd)
            if [[ "${2:-}" =~ ^[0-3]$ ]]; then HD_PROG="$2"; shift 2
            else HD_PROG=0; shift; fi ;;
        --hd-scan) HD_SCAN=1; shift ;;
        --probe-all) PROBE_ALL=1; shift ;;
        --duration) DURATION="$2"; shift 2 ;;
        --record)
            if [[ "${2:-}" =~ ^[0-9]+$ ]]; then RECORD_MIN="$2"; shift 2
            else RECORD_MIN=0; shift; fi ;;
        --record-dir) RECORD_DIR="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        -h|--help) printf '%s\n' "$USAGE"; exit 0 ;;
        -*) echo "unknown option: $1" >&2; exit 1 ;;
        *)  if [[ -z "$FREQ_IN" ]]; then FREQ_IN="$1"; shift
            else echo "unexpected argument: $1" >&2; exit 1; fi ;;
    esac
done

cd "$(dirname "$0")/.."

HD_MODE=0; [[ -n "$HD_PROG" ]] && HD_MODE=1

khz_of() {
    # MHz decimal (94.5) → kHz; integer < 1080 → MHz; integer ≥ 1080 → kHz.
    awk -v f="$1" 'BEGIN {
        v = (f ~ /\./) ? f * 1000 : (f < 1080 ? f * 1000 : f);
        printf "%d", v
    }'
}
mhz_of() { awk -v k="$1" 'BEGIN { printf "%.1f", k / 1000 }'; }

# ---------------------------------------------------------------- ARBITRATION
# RADIO-ONLY reaping: rtl_fm holds the dongle, s16le ffmpegs are radio legs.
# Deliberately NOT dvbv5-zap / tsp.fifo / /dev/dvb ffmpegs — those belong to
# the TV session, which this script must not disturb (coexistence rule in
# the header).
REAPED=0
for pid in $(pgrep -x rtl_fm; true); do
    kill -9 "$pid" 2>/dev/null || true
    REAPED=$((REAPED + 1))
done
for pid in $(pgrep -x nrsc5; true); do
    kill -9 "$pid" 2>/dev/null || true
    REAPED=$((REAPED + 1))
done
for pid in $(pgrep -x ffmpeg; true); do
    cmd="$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)"
    case "$cmd" in
        *s16le*) kill -9 "$pid" 2>/dev/null || true; REAPED=$((REAPED + 1)) ;;
    esac
done
[[ "$REAPED" -gt 0 ]] && echo "reaped $REAPED stray radio process(es) (TV session untouched)" || true

sweep_error() {
    # radio_ota.rs sweep_error_message: stderr shape → actionable text.
    local err="$1"
    if grep -q 'usb_claim_interface error -6\|Device or resource busy' <<<"$err"; then
        echo "the NESDR is busy — another rtl_ tool still holds it"
    elif grep -q 'No supported devices\|Failed to open rtlsdr device\|error -3' <<<"$err"; then
        echo "no RTL-SDR dongle found — plug in the NESDR (or check USB permissions)"
    else
        echo "rtl_power sweep failed: $(grep -v '^[[:space:]]*$' <<<"$err" | tail -3 | tr '\n' '|')"
    fi
}

# RDS sweep-parse + probe — the proven pyhelper from tune-radio-and-play.sh
# (kept standalone here so both CLIs run without each other).
pyhelper() {
python3 - "$@" <<'PY'
import json, math, os, select, subprocess, sys, time

FM_LOW, FM_HIGH = 87900, 107900
PROBE_SECS = 10

def rust_round(x):
    return int(math.floor(x + 0.5))

def candidates(line):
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
    # radio_ota.rs probe_station_name: rtl_fm 171 kHz baseband → redsea;
    # most frequent candidate wins. SIGKILL teardown (rtl_fm ignores TERM).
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
                break
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                break
            chunk = os.read(fd, 2048)
            if not chunk:
                break
            carry += chunk
            while b"\n" in carry:
                raw, carry = carry.split(b"\n", 1)
                for cand in candidates(raw.decode("utf-8", "replace").strip()):
                    counts[cand] = counts.get(cand, 0) + 1
    finally:
        for p in (redsea, rtl):
            try:
                p.kill()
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

def rds_meta(line):
    """(radiotext, prog_type) from one redsea JSON line, best-effort.
    RadioText is the 32/64-char scrolling text most FM stations broadcast
    (song title, slogan); prog_type is the 8A-A format code name. Both
    optional — most redsea lines carry neither."""
    try:
        obj = json.loads(line)
    except ValueError:
        return None, None
    if not isinstance(obj, dict):
        return None, None
    rt = obj.get("radio_text")
    if isinstance(rt, list):
        rt = "".join(t for t in rt if isinstance(t, str))
    elif not isinstance(rt, str):
        rt = None
    if rt:
        rt = rt.strip()
        rt = rt or None
    pt = obj.get("prog_type")
    if not isinstance(pt, str) or not pt.strip():
        pt = None
    return rt, (pt.strip() if pt else None)

def probe_identity(freq_khz):
    """(name, radiotext, prog_type) — one rtl_fm|redsea capture feeds all
    three: the callsign search shares its JSON lines with RadioText. rt is
    the MOST FREQUENT distinct text (scrolling text repeats); None when the
    station doesn't carry RDS/cells (graceful: dial just shows the name)."""
    rtl = subprocess.Popen(
        ["rtl_fm", "-f", f"{freq_khz}k", "-M", "fm", "-s", "171k",
         "-A", "std", "-F", "9", "-l", "0", "-"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    redsea = subprocess.Popen(
        ["redsea", "-r", "171000", "-u"],
        stdin=rtl.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    rtl.stdout.close()
    counts = {}
    rt_counts = {}
    prog_type = None
    fd = redsea.stdout.fileno()
    carry = b""
    deadline = time.monotonic() + PROBE_SECS
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                break
            chunk = os.read(fd, 2048)
            if not chunk:
                break
            carry += chunk
            while b"\n" in carry:
                raw, carry = carry.split(b"\n", 1)
                line = raw.decode("utf-8", "replace").strip()
                for cand in candidates(line):
                    counts[cand] = counts.get(cand, 0) + 1
                rt, pt = rds_meta(line)
                if rt:
                    rt_counts[rt] = rt_counts.get(rt, 0) + 1
                if pt and not prog_type:
                    prog_type = pt
    finally:
        for p in (redsea, rtl):
            try:
                p.kill()
            except OSError:
                pass
        for p in (redsea, rtl):
            try:
                p.wait()
            except OSError:
                pass
    name = max(counts.items(), key=lambda kv: kv[1])[0] if counts else None
    rt = max(rt_counts.items(), key=lambda kv: kv[1])[0] if rt_counts else None
    return name, rt, prog_type

def parse_sweep_peaks(text):
    # radio_ota.rs parse_sweep_peaks: per-row median excess bucketed into
    # 100 kHz cells; a cell is a station at p75 ≥ 8 dB with ≥3 samples;
    # skirt merge keeps the strongest of each cluster. 0 dB → 0, 30 → 100.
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
    peaks.sort(key=lambda p: p[0])
    peaks.sort(key=lambda p: -p[1])
    kept = []
    for cell, score in peaks:
        if all(abs(other - cell) > 100 for other, _ in kept):
            kept.append((cell, score))
    return kept

mode, arg = sys.argv[1], sys.argv[2]
if mode == "probe":
    name = probe_name(int(arg))
    if name:
        print(name)
elif mode == "identity":
    name, rt, pt = probe_identity(int(arg))
    print(json.dumps({"name": name, "radiotext": rt, "prog_type": pt}))
elif mode == "peaks":
    with open(arg, encoding="utf-8", errors="replace") as fh:
        peaks = parse_sweep_peaks(fh.read())
    for khz, score in peaks:
        print(f"{khz} {score}")
PY
}

# ---------------------------------------------------------------- WORKDIR
# Same home as the TV player (scratch SSD; /var/tmp fallback — /tmp is an
# 8 GB tmpfs). 30 min of radio AAC is only ~29 MB, but consistency wins.
WORK_BASE=/mnt/scratch/tunedl
[[ -d "$WORK_BASE" && -w "$WORK_BASE" ]] || { WORK_BASE=/var/tmp; echo "(scratch SSD not mounted — workdir on /var/tmp)" >&2; }
WORK="$(mktemp -d "$WORK_BASE/thedorey-radio.XXXXXX")"
STATIONS_JSON="$WORK/stations.json"   # the scan block references it (set -u)
GROUP_PID=""
SERVER_PID=""
cleanup() {
    # The switch watcher is a background subshell — without this it outlives
    # the script and keeps respawning the pipe after teardown (the TV CLIs
    # kill their watcher PIDs the same way).
    [[ -n "${WATCH_PID:-}" ]] && kill "$WATCH_PID" 2>/dev/null || true
    [[ -n "${HD_META_PID:-}" ]] && kill "$HD_META_PID" 2>/dev/null || true
    [[ -n "${REC_PID:-}" ]] && kill "$REC_PID" 2>/dev/null || true
    # In-flight recording: let the collector finalize (concat -c copy, a few
    # seconds) before killing it — Ctrl+C must not lose the take.
    if [[ -n "${REC_COLLECT_PID:-}" ]] && kill -0 "$REC_COLLECT_PID" 2>/dev/null; then
        touch "$WORK/record.stop" 2>/dev/null || true
        sleep 2
    fi
    [[ -n "${REC_COLLECT_PID:-}" ]] && kill "$REC_COLLECT_PID" 2>/dev/null || true
    [[ -n "${SERVER_PID:-}" ]] && kill "$SERVER_PID" 2>/dev/null || true
    # Group-kill the rtl_fm|ffmpeg pipe (rtl_fm ignores TERM — KILL only).
    local gp="${GROUP_PID:-}"
    [[ -s "$WORK/radio.pid" ]] && gp="$(cat "$WORK/radio.pid")"
    [[ -n "$gp" ]] && kill -KILL -- "-$gp" 2>/dev/null || true
    # HD pipeline legs (separate process groups — see hdmeta.py):
    [[ -s "$WORK/hd.pid" ]] && kill -KILL -- "-$(cat "$WORK/hd.pid")" 2>/dev/null || true
    [[ -s "$WORK/hdff.pid" ]] && kill -KILL "$(cat "$WORK/hdff.pid")" 2>/dev/null || true
    [[ "$KEEP" == "0" && -n "${WORK:-}" ]] && rm -rf "$WORK"
    return 0
}
trap cleanup EXIT
# HUP (closed terminal), INT, TERM → EXIT trap teardown. NB: under nohup
# the HUP trap is a silent no-op (bash can't trap exec-ignored signals) —
# use setsid + redirect or --duration.
trap 'exit 0' INT TERM HUP

# ---------------------------------------------------------------- SCAN
if [[ "$NO_SCAN" != "1" ]]; then
    echo "sweeping 87.9–107.9 MHz (rtl_power, ≤90 s)…"
    if ! rtl_power -f "87900000:107900000:50000" -g "$GAIN" -i 3 -e 90 \
            "$WORK/sweep.csv" 2>"$WORK/rtl_power.err"; then
        sweep_error "$(cat "$WORK/rtl_power.err")" >&2
        exit 3
    fi
    # peaks → stations.json rows: {"khz", "mhz", "score", "name": null}
    if ! pyhelper peaks "$WORK/sweep.csv" > "$WORK/peaks.txt" 2>/dev/null || [[ ! -s "$WORK/peaks.txt" ]]; then
        echo "no carriers cleared the noise floor — check the antenna" >&2
        exit 3
    fi
    python3 - "$WORK/peaks.txt" "$WORK/stations.json" <<'PY'
import json, sys
rows = []
for line in open(sys.argv[1]):
    f = line.split()
    if len(f) >= 2:
        rows.append({"khz": int(f[0]), "mhz": round(int(f[0]) / 1000, 1),
                     "score": int(f[1]), "name": None})
json.dump(rows, open(sys.argv[2], "w"), indent=1)
print(f"{len(rows)} carriers above the noise floor")
PY
    # --hd-scan: nrsc5-sync test per carrier (~9 s each). Sidebands sit ~20 dB
    # under the analog carrier, so a strong sweep score does NOT imply HD —
    # only the decoder can tell. SIS names override RDS here (fresher).
    if [[ "$HD_SCAN" == 1 && -s "$STATIONS_JSON" ]]; then
        NCARS=$(python3 -c "import json;print(len(json.load(open('$STATIONS_JSON'))))")
        echo "HD-probing $NCARS carriers (~9 s each, ≈$((NCARS * 9 / 60)) min)…"
        python3 - "$STATIONS_JSON" > "$WORK/hdcars.txt" <<'PY'
import json, sys
print('\n'.join(str(r['khz']) for r in json.load(open(sys.argv[1]))))
PY
        while read -r ckhz; do
            [[ -n "$ckhz" ]] || continue
            echo "  HD probe $(mhz_of "$ckhz") MHz…"
            timeout -k 2 9 nrsc5 -g "$GAIN" -o /dev/null -t raw "$(mhz_of "$ckhz")" 0 \
                2>"$WORK/hdscan-$ckhz.log" || true
        done < "$WORK/hdcars.txt"
        python3 - "$STATIONS_JSON" "$WORK" <<'PY'
import json, os, re, sys
sp, work = sys.argv[1], sys.argv[2]
rows = json.load(open(sp))
found = 0
for r in rows:
    p = os.path.join(work, 'hdscan-%d.log' % r['khz'])
    if not os.path.exists(p):
        continue
    txt = open(p, encoding='utf-8', errors='replace').read()
    if 'Synchronized' not in txt:
        continue
    r['hd'] = 1
    found += 1
    m = re.findall(r'Station name: (.+)', txt)
    if m:
        r['name'] = m[-1].strip()
    else:
        s = re.findall(r'Slogan: (.+)', txt)
        if s and not r.get('name'):
            r['name'] = s[-1].strip()
json.dump(rows, open(sp, 'w'), indent=1)
print('%d of %d carriers carry HD Radio' % (found, len(rows)))
PY
    fi
fi

# ---------------------------------------------------------------- STATION PICK
KHZ=""
if [[ -n "$FREQ_IN" ]]; then
    KHZ="$(khz_of "$FREQ_IN")"
    if [[ "$KHZ" -lt 87900 || "$KHZ" -gt 107900 ]]; then
        echo "note: $(mhz_of "$KHZ") MHz is outside the US FM band (87.9–107.9)" >&2
    fi
elif [[ -s "$STATIONS_JSON" ]]; then
    # Strongest swept carrier — with a fallback walk: sweep score ≠
    # receivability (the bench's top-scored 88.3 was dead air), so try the
    # next carriers down until one actually produces audio.
    KHZ=$(python3 -c "
import json
rows = json.load(open('$STATIONS_JSON'))
print('\n'.join(str(r['khz']) for r in sorted(rows, key=lambda r: -r['score'])[:5]))
")
    picked=""
    for cand in $KHZ; do
        echo "trying auto-picked FM $(mhz_of "$cand") (audio test ~12 s)…"
        # Cheap audio liveness test: 8 s of rtl_fm must fill its buffer.
        if timeout 8 rtl_fm -f "${cand}k" -M wbfm -g "$GAIN" - 2>/dev/null | dd of=/dev/null bs=32000 count=100 2>/dev/null; then
            picked="$cand"; break
        fi
    done
    [[ -n "$picked" ]] || { echo "none of the top swept carriers produce audio — check the antenna" >&2; exit 3; }
    KHZ="$picked"
else
    echo "no frequency given and no sweep (--no-scan) — nothing to tune" >&2
    exit 1
fi

# Name the playing station now; with --probe-all, name everything (each
# probe holds the dongle ~10 s).
probe_into_list() {
    local khz="$1" name rt pt rtfile
    # identity probe: one capture yields callsign AND RadioText/prog_type —
    # the dial's now-playing line on analog (HD gets Title/Artist via nrsc5).
    # Runs at tune time only (the dongle is busy during playback; redsea
    # needs the 171 kHz baseband the wbfm pipe doesn't carry). JSON rides a
    # TEMP FILE, not argv — RadioText can carry any characters.
    rtfile="$(mktemp)"
    pyhelper identity "$khz" > "$rtfile" 2>/dev/null || true
    eval "$(python3 - "$rtfile" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
name = (d.get('name') or '').replace("'", "'\\''")
rt = (d.get('radiotext') or '').replace("'", "'\\''")
pt = (d.get('prog_type') or '').replace("'", "'\\''")
print(f"NAME='{name}' RT='{rt}' PT='{pt}'")
PY
)"
    rm -f "$rtfile"
    name="$NAME" rt="$RT" pt="$PT"
    if [[ -n "$rt$pt" && -s "$STATIONS_JSON" ]]; then
        python3 - "$STATIONS_JSON" "$khz" "$rt" "$pt" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    if r["khz"] == int(sys.argv[2]):
        if sys.argv[3]:
            r["radiotext"] = sys.argv[3]
        if sys.argv[4]:
            r["prog_type"] = sys.argv[4]
json.dump(rows, open(sys.argv[1], "w"), indent=1)
PY
    fi
    if [[ -n "$pt" ]]; then
        printf '%s\n' "$pt" > "$WORK/progtype.txt"
    else
        : > "$WORK/progtype.txt"
    fi
    # rds.txt = the dial's analog now-playing banner, polled via state.json.
    if [[ -n "$rt" ]]; then
        printf '%s
' "$rt" > "$WORK/rds.txt"
    elif [[ -n "$pt" ]]; then
        printf '%s
' "$pt" > "$WORK/rds.txt"
    else
        : > "$WORK/rds.txt"   # station carries no RT — dial shows nothing
    fi
    [[ -n "$name" ]] && echo "$name" || true
}
CUR_NAME=""
if [[ "$HD_MODE" != 1 ]]; then
echo "probing FM $(mhz_of "$KHZ") for RDS identity (~10 s)…"
CUR_NAME="$(probe_into_list "$KHZ")"
if [[ "$PROBE_ALL" == "1" && -s "$STATIONS_JSON" ]]; then
    python3 - "$STATIONS_JSON" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))
print("\n".join(str(r["khz"]) for r in rows if not r["name"]))
PY
    while read -r pk; do
        [[ -n "$pk" ]] || continue
        echo "  probing $(mhz_of "$pk") MHz…"
        probe_into_list "$pk" > /dev/null
    done < <(python3 - "$STATIONS_JSON" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))
print("\n".join(str(r["khz"]) for r in rows if not r["name"]))
PY
)
fi
fi  # HD_MODE != 1 (HD skips RDS probes: SIS names arrive via the daemon)
[[ -n "$CUR_NAME" ]] && echo "station: $CUR_NAME" || CUR_NAME="$(mhz_of "$KHZ") MHz"

# Timeshift window: 30 segments/min × minutes. 0 = classic 12-segment
# window (the app's shape). 30 min ≈ 29 MB of AAC.
if (( BUFFER_MIN > 0 )); then HLS_LIST=$((BUFFER_MIN * 30)); else HLS_LIST=12; fi

# ---------------------------------------------------------------- SPAWN
# One process group for the whole pipe (setsid bash = leader): ONE group
# kill tears down rtl_fm AND ffmpeg, including an rtl_fm that ignores
# SIGTERM. Pidfile survives switch respawns (watcher subshell safety).
spawn_radio() {
    # $1 = kHz — the `k` suffix is LOAD-BEARING: bare 94500 parses as 94.5
    # kHz, the R820T2 can't lock there ("[R82XX] PLL not locked!"), and
    # rtl_fm happily streams demodulated noise at −53 dB (bench A/B:
    # -f 94500 silent vs -f 94500k at −16.6 dB; media.rs always sends "…k").
    setsid bash -c '
        rtl_fm -f "$1k" -M wbfm -g "$2" - | ffmpeg -hide_banner -loglevel error -y \
            -f s16le -ar 32000 -ac 1 -i pipe:0 \
            -c:a aac -b:a 128k \
            -f hls -hls_time 2 -hls_list_size "$3" \
            -hls_flags delete_segments+append_list+omit_endlist \
            -hls_segment_filename "$4/seg%03d.ts" "$4/live.m3u8"
    ' _ "$1" "$GAIN" "$HLS_LIST" "$WORK" &>"$WORK/pipeline.err" &
    GROUP_PID=$!
    echo "$GROUP_PID" > "$WORK/radio.pid"
}
if [[ "$HD_MODE" == 1 ]]; then
    # HD mode: the metadata daemon OWNS the pipeline — it (re)spawns
    # nrsc5|ffmpeg from $WORK/khz + $WORK/hdprog files and parses nrsc5's
    # stderr (SIS station name, PSD Title/Artist) into state files. The
    # switch watcher just rewrites those files, so switching logic stays
    # identical to analog. nrsc5 audio is 44.1 kHz stereo.
    echo "$KHZ" > "$WORK/khz"
    echo "$HD_PROG" > "$WORK/hdprog"
    echo "$GAIN" > "$WORK/gain"; echo "$HLS_LIST" > "$WORK/hlslist"
    echo "$(mhz_of "$KHZ") MHz" > "$WORK/channel-name"
    cat > "$WORK/hdmeta.py" <<'PYEOF'
#!/usr/bin/env python3
"""HD Radio daemon: owns the nrsc5|ffmpeg pipeline (spawn/respawn) and
parses nrsc5's stderr (SIS station name, PSD Title/Artist) into the state
files serve.py reads. Reads nrsc5's stderr DIRECTLY from the pipe — the
earlier bash variant tailed a log file and its copies died silently on
the bench. Exits when the workdir disappears (script cleanup removes it)."""
import os, re, select, subprocess, sys, time

WORK = sys.argv[1]

def readf(name, default=''):
    try:
        return open(os.path.join(WORK, name)).read().strip()
    except OSError:
        return default

def kill_group(pid):
    try:
        os.killpg(os.getpgid(pid), 9)
    except (ProcessLookupError, PermissionError, OSError):
        pass

nr = ff = None
cur = None

def teardown():
    global nr, ff, cur
    for p in (nr, ff):
        if p is not None:
            kill_group(p.pid)
            try:
                p.kill()
            except OSError:
                pass
    # Reap, or every switch leaves a defunct nrsc5 in the process table.
    for p in (nr, ff):
        if p is not None:
            try:
                p.wait(timeout=3)
            except Exception:
                pass
    nr = ff = None
    cur = None

while True:
    if not os.path.isdir(WORK):
        break
    khz = readf('khz')
    prog = readf('hdprog')
    if not khz or not prog:
        time.sleep(1)
        continue
    if (khz, prog) != cur:
        teardown()
        for name in ('hdsong', 'hdartist'):
            try:
                open(os.path.join(WORK, name), 'w').close()
            except OSError:
                pass
        for f in os.listdir(WORK):
            if f == 'live.m3u8' or (f.startswith('seg') and f.endswith('.ts')):
                try:
                    os.unlink(os.path.join(WORK, f))
                except OSError:
                    pass
        mhz = "%.1f" % (int(khz) / 1000.0)
        os.makedirs(os.path.join(WORK, 'aas'), exist_ok=True)
        nr = subprocess.Popen(
            ['nrsc5', '-g', readf('gain', '40'), '-o', '-', '-t', 'raw', mhz, prog,
             '--dump-aas-files', os.path.join(WORK, 'aas')],
            # stdout MUST be PIPE: it feeds ffmpeg's stdin (DEVNULL here made
            # nr.stdout None → AttributeError on close → daemon dead on arrival).
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        ff = subprocess.Popen(
            ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
             '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0',
             '-c:a', 'aac', '-b:a', '128k',
             '-f', 'hls', '-hls_time', '2', '-hls_list_size', readf('hlslist', '900'),
             '-hls_flags', 'delete_segments+append_list+omit_endlist',
             '-hls_segment_filename', WORK + '/seg%03d.ts', WORK + '/live.m3u8'],
            stdin=nr.stdout, stderr=subprocess.DEVNULL, start_new_session=True)
        nr.stdout.close()
        open(os.path.join(WORK, 'hdkhz'), 'w').write(khz)
        open(os.path.join(WORK, 'hdprog.cur'), 'w').write(prog)
        open(os.path.join(WORK, 'hd.pid'), 'w').write(str(nr.pid))
        open(os.path.join(WORK, 'hdff.pid'), 'w').write(str(ff.pid))
        cur = (khz, prog)
    # Drain whatever nrsc5 has logged (non-blocking, 0.5 s window).
    if nr is not None and nr.stderr is not None:
        try:
            ready, _, _ = select.select([nr.stderr], [], [], 0.5)
            while ready:
                chunk = os.read(nr.stderr.fileno(), 65536)
                if not chunk:
                    break
                for line in chunk.decode('utf-8', 'replace').splitlines():
                    m = re.search(r'Station name: (.+)', line)
                    if m:
                        name = m.group(1).strip()
                        open(os.path.join(WORK, 'hdname'), 'w').write(name)
                        open(os.path.join(WORK, 'channel-name'), 'w').write(name)
                        continue
                    m = re.match(r'.*Title: (.+)', line)
                    if m:
                        open(os.path.join(WORK, 'hdsong'), 'w').write(m.group(1).strip())
                    m = re.match(r'.*Artist: (.+)', line)
                    if m:
                        open(os.path.join(WORK, 'hdartist'), 'w').write(m.group(1).strip())
                ready, _, _ = select.select([nr.stderr], [], [], 0)
        except (OSError, ValueError):
            pass
    # Album art: nrsc5 dumps AAS LOT files (jpeg/png) into WORK/aas; point
    # hdart at the newest so the page can fetch /art.jpg.
    try:
        aasdir = os.path.join(WORK, 'aas')
        arts = [os.path.join(aasdir, f) for f in os.listdir(aasdir)
                if f.lower().endswith(('.jpg', '.jpeg', '.png'))]
        if arts:
            newest = max(arts, key=os.path.getmtime)
            if os.path.getsize(newest) > 200 and os.path.basename(newest) != readf('hdart'):
                open(os.path.join(WORK, 'hdart'), 'w').write(os.path.basename(newest))
    except OSError:
        pass
    # Respawn if either leg died (dongle error, ffmpeg exit on EOF).
    if nr is not None and (nr.poll() is not None or ff.poll() is not None):
        teardown()
    time.sleep(0.5)
PYEOF
    setsid nohup python3 "$WORK/hdmeta.py" "$WORK" >/dev/null 2>&1 &
    HD_META_PID=$!
    echo "HD Radio: nrsc5 program $HD_PROG on $(mhz_of "$KHZ") MHz (daemon $HD_META_PID)"
else
    spawn_radio "$KHZ"   # initial tune (the watcher only handles switches)
fi

# ---------------------------------------------------------------- SWITCHING
# 'main <khz>' → stop group → RDS-probe the new frequency (dongle must be
# free) → clean playlist → respawn → gen++. Probe-first: the name lands in
# stations.json so the drawer shows real callsigns after each switch.
SWITCH_DIR="$WORK/switch"
mkdir -p "$SWITCH_DIR"
echo "$KHZ" > "$WORK/khz"
echo "$CUR_NAME" > "$WORK/channel-name"
: > "$WORK/gen"

(
    while true; do
        # HD mode: the daemon owns teardown/respawn/probe — the watcher only
        # routes requests (khz or hdprog) and runs the gen handshake.
        if [[ "$HD_MODE" == 1 ]]; then
            hp="$(cat "$SWITCH_DIR/hdprog" 2>/dev/null || true)"
            cmd="$(cat "$SWITCH_DIR/main" 2>/dev/null || true)"
            if [[ -n "$hp" ]]; then
                rm -f "$SWITCH_DIR/hdprog"
                if [[ "$hp" =~ ^[0-3]$ ]]; then
                    prev_gen="$(cat "$WORK/gen" 2>/dev/null || true)"
                    case "$prev_gen" in ''|RFGEN) prev_gen=0 ;; esac
                    echo RFGEN > "$WORK/gen"
                    echo "$hp" > "$WORK/hdprog"
                    gen=$((prev_gen + 1))
                    for i in $(seq 1 10); do [[ ! -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
                    for i in $(seq 1 80); do [[ -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
                    echo "$gen" > "$WORK/gen"
                fi
            elif [[ -n "$cmd" ]]; then
                rm -f "$SWITCH_DIR/main"
                nkhz="$(awk '{print $2}' <<<"$cmd")"
                if [[ "$nkhz" =~ ^[0-9]+$ ]]; then
                    prev_gen="$(cat "$WORK/gen" 2>/dev/null || true)"
                    case "$prev_gen" in ''|RFGEN) prev_gen=0 ;; esac
                    echo RFGEN > "$WORK/gen"
                    echo "$nkhz" > "$WORK/khz"
                    gen=$((prev_gen + 1))
                    for i in $(seq 1 10); do [[ ! -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
                    for i in $(seq 1 80); do [[ -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
                    echo "$gen" > "$WORK/gen"
                    echo "$nkhz" > "$WORK/khz"
                    echo "$(mhz_of "$nkhz") MHz" > "$WORK/channel-name"
                fi
            fi
            sleep 0.5
            continue
        fi
        cmd="$(cat "$SWITCH_DIR/main" 2>/dev/null || true)"
        if [[ -n "$cmd" ]]; then
            rm -f "$SWITCH_DIR/main"
            nkhz="$(awk '{print $2}' <<<"$cmd")"
            [[ "$nkhz" =~ ^[0-9]+$ ]] || continue
            # Numeric gen BEFORE the RFGEN clobber (the TV watcher's order —
            # reading after gives 0+1 forever and the counter never moves).
            prev_gen="$(cat "$WORK/gen" 2>/dev/null || true)"
            case "$prev_gen" in ''|RFGEN) prev_gen=0 ;; esac
            echo RFGEN > "$WORK/gen"     # probe + respawn ≈ 15 s; page waits
            # Teardown BEFORE the probe: redsea needs the dongle.
            gp="$(cat "$WORK/radio.pid" 2>/dev/null || true)"
            [[ -n "$gp" ]] && kill -KILL -- "-$gp" 2>/dev/null || true
            sleep 0.5
            nname="$(pyhelper probe "$nkhz" 2>/dev/null || true)"
            [[ -s "$STATIONS_JSON" ]] && python3 - "$STATIONS_JSON" "$nkhz" "$nname" <<'PY' || true
import json, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    if r["khz"] == int(sys.argv[2]):
        r["name"] = sys.argv[3] or r["name"]
json.dump(rows, open(sys.argv[1], "w"), indent=1)
PY
            # RadioText refresh comes from the live rds.txt poller below —
            # the probe here stays name-only (one dongle, one capture).
            gen=$((prev_gen + 1))
            rm -f "$WORK"/live.m3u8 "$WORK"/seg*.ts
            spawn_radio "$nkhz"
            for i in $(seq 1 40); do [[ -s "$WORK/live.m3u8" ]] && break; sleep 0.5; done
            echo "$gen" > "$WORK/gen"
            echo "${nname:-$(mhz_of "$nkhz") MHz}" > "$WORK/channel-name"
            echo "$nkhz" > "$WORK/khz"
        fi
        sleep 0.5
    done
) &
WATCH_PID=$!

# ---------------------------------------------------------------- PLAYER PAGE
cat > "$WORK/index.html" <<HTML
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Live OTA Radio</title>
<style>
  body { margin:0; background:#000; color:#ddd; font:14px system-ui, sans-serif;
         display:flex; flex-direction:column; align-items:center; min-height:100vh; }
  .stage { width:min(100%, 640px); margin-top:14vh; }
  audio { width:100%; margin-top:10px; }
  .dial { text-align:center; margin-top:6px; }
  .dial .name { font-size:26px; color:#fff; }
  .dial .sub { font-size:13px; opacity:.65; margin-top:2px; }
  .bar { display:flex; gap:10px; align-items:center; margin:14px 0; flex-wrap:wrap; justify-content:center; }
  .chip { border:1px solid #444; border-radius:12px; padding:2px 10px; font-size:12px; }
  #live-chip { cursor:pointer; user-select:none; }
  .chip.hd { cursor:pointer; background:none; color:#ccc; }
  .chip.hd:hover { border-color:#4a9; color:#fff; }
  .chip.hd.active { border-color:#4a9; color:#4a9; font-weight:700; }
  .song { color:#fff; opacity:.9; margin-top:4px; }
  #live-chip.behind { color:#ffb454; border-color:#ffb454; }
  .rail { position:fixed; top:8px; left:8px; z-index:12; }
  .rail button { background:#111d; border:1px solid #555; border-radius:6px;
                 color:#ddd; padding:4px 9px; cursor:pointer; font:12px system-ui; }
  .rail button:hover { background:#333d; }
  .drawer { position:fixed; left:0; top:0; bottom:0; width:225px; z-index:11;
            background:#0d0d0df0; border-right:1px solid #333; overflow-y:auto;
            transform:translateX(-105%); transition:transform .22s ease; padding:40px 0 12px; }
  .drawer.open { transform:none; }
  .drawer h3 { margin:0; padding:8px 12px; font-size:12px; color:#999;
               border-bottom:1px solid #262626; position:sticky; top:40px; background:#0d0d0d; }
  .drawer .ch { display:block; width:100%; text-align:left; padding:7px 12px;
                background:none; border:0; border-bottom:1px solid #1c1c1c;
                color:#ccc; cursor:pointer; font:13px system-ui; }
  .drawer .ch:hover { background:#1e1e1e; }
  .drawer .ch.active { background:#1c2b22; color:#fff; box-shadow:inset 3px 0 0 #4a9; }
  .drawer .ch.switching { color:#ffb454; }
  .drawer .ch .mhz { color:#4a9; font-size:11px; display:inline-block; min-width:44px; }
  .drawer .ch .sig { float:right; font-size:10px; color:#777; }
  .drawer .ch .hdtag { float:right; font-size:9px; border:1px solid #4a9; color:#4a9;
                       border-radius:4px; padding:0 3px; margin-left:6px; }
  .drawer .none { padding:10px 12px; color:#777; font-size:12px; }
  p { opacity:.6 }
</style>
</head>
<body>
<div class="rail"><button id="tab">☰ stations</button></div>
<nav class="drawer" id="drawer">
  <h3>FM band · 87.9–107.9 <small>click to tune</small></h3>
  <div class="none">loading stations…</div>
</nav>
<div class="stage">
  <div class="dial">
    <img id="st-art" alt="" style="display:none;width:72px;height:72px;object-fit:cover;border-radius:8px">
    <div class="name" id="st-name"></div>
    <div class="sub" id="st-sub"></div>
    <div class="sub song" id="st-song"></div>
  </div>
  <audio id="radio" controls autoplay></audio>
</div>
<div class="bar" id="hd-bar" style="display:none">
  <button class="chip hd" data-p="0">HD1</button>
  <button class="chip hd" data-p="1">HD2</button>
  <button class="chip hd" data-p="2">HD3</button>
  <button class="chip hd" data-p="3">HD4</button>
</div>
<div class="bar">
  <span id="rec-chip" class="chip" style="display:none;cursor:pointer;color:#e55;border-color:#e55" title="click to stop and save the recording">● REC</span>
  <span id="live-chip" class="chip" title="click to jump to the live edge">LIVE</span>
  <span id="behind-chip" class="chip">−0 s</span>
  <span id="astat" class="chip" style="opacity:.6" title="audio element state: paused/muted/volume/readyState/hls">…</span>
</div>
<div id="tap" style="display:none;position:fixed;inset:0;z-index:20;background:#000c;align-items:center;justify-content:center;flex-direction:column;cursor:pointer">
  <div style="font-size:54px">▶</div>
  <div style="margin-top:8px;font-size:16px">tap to start audio</div>
  <div style="margin-top:6px;font-size:12px;opacity:.6">the browser blocked autoplay — one click starts the stream</div>
</div>
<p>Live OTA Radio · pause/rewind works inside the ${BUFFER_MIN}-min window · click LIVE to snap back</p>
<script src="hls.min.js" onerror="this.remove();window.__nohls=1"></script>
<script>
  // Local bundle first (works LAN-only); CDN fallback only when the repo
  // checkout lacks node_modules.
  if (!window.Hls) document.write('<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"><\/script>');
</script>
<script>
  const audio = document.getElementById('radio');
  const BACKBUF = ${BUFFER_MIN} * 60;
  let hls = null, retries = 0;

  function attach() {
    if (window.Hls && Hls.isSupported()) {
      // No liveDurationInfinity: wedges mid-window on Chrome (see the TV
      // player's bench notes — same failure, audio-only included).
      const h = new Hls({ backBufferLength: BACKBUF });
      h.loadSource(new URL('live.m3u8', location.href).href);
      h.attachMedia(audio);
      h.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) return;
        if (++retries > 20) return;
        try { h.destroy(); } catch (_e) {}
        setTimeout(attach, 2500);
      });
      return h;
    }
    if (window.Hls === undefined) {
      // Bundle + CDN both failed: desktop Chrome cannot natively demux .ts,
      // so say so instead of silently fetching segments with no audio.
      console.error('hls.js unavailable — native HLS will not play in desktop Chrome');
      var warn = document.createElement('div');
      warn.style.cssText = 'margin:14px auto;max-width:520px;padding:10px 14px;border:1px solid #b4541e;border-radius:8px;color:#ffb454;font-size:13px;text-align:left';
      warn.textContent = 'Player library failed to load (hls.min.js). Reload once the network is up — without it Chrome cannot play the stream.';
      document.querySelector('.stage').appendChild(warn);
      return null;
    }
    audio.src = new URL('live.m3u8', location.href).href; // Safari native HLS
    return null;
  }
  hls = attach();
  audio.addEventListener('playing', () => { retries = 0; });
  async function kick() {
    const tap = document.getElementById('tap');
    for (let i = 0; i < 12; i++) {
      try { await audio.play(); if (!audio.paused) { tap.style.display = 'none'; return; } } catch (_e) {}
      // Autoplay policy blocked the un-gestured play(): show the overlay so
      // a user click (a real gesture) can start the audio.
      tap.style.display = 'flex';
      await new Promise(res => setTimeout(res, 800));
    }
    tap.style.display = 'flex';
  }
  kick();

  // ── live edge tracking ─────────────────────────────────────────────────
  const liveChip = document.getElementById('live-chip');
  const behindChip = document.getElementById('behind-chip');
  let live = true;
  const edge = () => audio.seekable.length ? audio.seekable.end(audio.seekable.length - 1) : 0;
  function goLive() {
    if (audio.seekable.length) audio.currentTime = edge();
    audio.play().catch(() => {});
  }
  liveChip.onclick = goLive;
  const tap = document.getElementById('tap');
  tap.onclick = () => { tap.style.display = 'none'; audio.play().catch(() => { tap.style.display = 'flex'; }); };
  const recChip = document.getElementById('rec-chip');
  recChip.onclick = async () => {
    recChip.textContent = 'saving…';
    try { await fetch('record', { method: 'POST', body: 'action=stop' }); } catch (_e) {}
  };
  // Audio-element truth line: when "no audio" is reported, this says whether
  // the element is paused, muted, at zero volume — or fine and the problem
  // is OS/browser output routing (Windows mixer, HDMI vs speakers).
  setInterval(() => {
    document.getElementById('astat').textContent =
      (audio.paused ? 'PAUSED' : 'playing') +
      (audio.muted ? ' · MUTED' : '') +
      ' · vol ' + audio.volume.toFixed(2) +
      ' · rs' + audio.readyState +
      ' · hls ' + (hls ? '1' : '0');
  }, 1000);
  setInterval(() => {
    if (!audio.seekable.length) return;
    const on = audio.currentTime >= edge() - 6;
    if (on !== live) { live = on; liveChip.classList.toggle('behind', !live);
      liveChip.textContent = live ? 'LIVE' : 'REWOUND'; }
    const behind = Math.round(edge() - audio.currentTime);
    behindChip.textContent = behind > 0 ? '−' + behind + ' s' : 'live';
    if (live && !audio.paused && behind > 4) audio.currentTime = edge();
  }, 1000);

  // ── station drawer ─────────────────────────────────────────────────────
  const drawer = document.getElementById('drawer');
  let stations = [];
  document.getElementById('tab').onclick = () => drawer.classList.toggle('open');

  function fill(sts, curKhz) {
    stations = sts || [];
    drawer.querySelectorAll('.ch').forEach(b => b.remove());
    const none = drawer.querySelector('.none');
    if (none && stations.length) none.remove();
    for (const st of stations) {
      const b = document.createElement('button');
      b.className = 'ch' + (String(st.khz) === String(curKhz) ? ' active' : '');
      b.dataset.khz = st.khz;
      b.dataset.name = st.name || '';
      b.title = st.name ? st.name + ' — ' + st.mhz.toFixed(1) + ' MHz (signal ' + st.score + '/100)'
                        : st.mhz.toFixed(1) + ' MHz (signal ' + st.score + '/100, unnamed — will RDS-probe on tune)';
      const mhz = document.createElement('span');
      mhz.className = 'mhz';
      mhz.textContent = st.mhz.toFixed(1);
      b.appendChild(mhz);
      b.appendChild(document.createTextNode(st.name || 'unnamed'));
      const sig = document.createElement('span');
      sig.className = 'sig';
      sig.textContent = '▮'.repeat(Math.max(1, Math.round(st.score / 20)));
      b.appendChild(sig);
      if (st.hd) {
        const tag = document.createElement('span');
        tag.className = 'hdtag';
        tag.textContent = 'HD';
        b.appendChild(tag);
      }
      b.onclick = () => switchTo(st.khz, b);
      drawer.appendChild(b);
    }
  }
  async function refresh(curKhz) {
    try {
      const [sts, st] = await Promise.all([
        fetch('stations.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null),
        fetch('state.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null),
      ]);
      fill(sts, curKhz || (st && st.main && st.main.khz));
      if (st && st.main) {
        document.getElementById('st-name').textContent = st.main.name || '';
        document.getElementById('st-sub').textContent =
          'FM ' + (st.main.khz / 1000).toFixed(1) + ' MHz · ' +
          (st.main.hd !== '' ? 'HD Radio nrsc5' : 'NESDR rtl_fm') + ' · ' + (${BUFFER_MIN}) + '-min buffer';
        // HD subchannel row + now-playing song (HD mode only)
        const hdRow = document.getElementById('hd-bar');
        if (st.main.hd !== '') {
          hdRow.style.display = 'flex';
          hdRow.querySelectorAll('.hd').forEach(b => b.classList.toggle('active', b.dataset.p === String(st.main.hd)));
          document.getElementById('st-song').textContent =
            (st.main.song || '') + (st.main.artist ? ' — ' + st.main.artist : '');
          document.getElementById('st-song').dataset.rds = '';
        } else {
          hdRow.style.display = 'none';
          // Analog RDS now-playing: RadioText (song/slogan) from the
          // tune-time probe; prog_type as a small genre tag suffix. Blank
          // when the station carries neither — the line simply stays empty.
          const songEl = document.getElementById('st-song');
          const rt = st.main.radiotext || '';
          songEl.dataset.rds = '1';
          songEl.textContent = rt + (rt && st.main.prog_type ? '  ·  ' + st.main.prog_type : (!rt ? '' : ''));
        }
        if (st.main.rec === 'on') { recChip.style.display = 'inline-block'; recChip.textContent = '● REC'; }
        else if (st.main.rec === 'done') { recChip.style.display = 'inline-block'; recChip.textContent = 'saved ✓'; }
        else recChip.style.display = 'none';
        // Album art (HD mode): hdart holds the newest AAS dump filename;
        // /art.jpg serves it. Swap only when the file name changes.
        const art = document.getElementById('st-art');
        if (st.main.art && st.main.hd !== '') {
          if (art.dataset.v !== st.main.art) {
            art.src = '/art.jpg?v=' + encodeURIComponent(st.main.art);
            art.dataset.v = st.main.art;
          }
          art.style.display = 'inline-block';
        } else {
          art.style.display = 'none';
        }
      }
    } catch (_e) {}
  }
  // HD subchannel switch (HD mode only — state.main.hd non-empty): same
  // gen handshake as a station retune; the frequency never changes.
  async function switchHd(p) {
    let genBefore = null;
    try { genBefore = (await (await fetch('state.json', { cache: 'no-store' })).json()).main.gen; } catch (_e) {}
    try {
      const r = await fetch('switch', { method: 'POST', body: new URLSearchParams({ which: 'hdprog', program: String(p) }) });
      if (!r.ok) return;
    } catch (_e) { return; }
    const settled = g => g !== 'RFGEN' && g !== '' && String(g) !== String(genBefore);
    for (let i = 0; i < 90; i++) {
      await new Promise(res => setTimeout(res, 500));
      try {
        const st = await fetch('state.json', { cache: 'no-store' }).then(r => r.json());
        if (settled(st.main.gen)) break;
      } catch (_e) {}
    }
    if (hls) { try { hls.destroy(); } catch (_e) {} hls = null; }
    retries = 0;
    hls = attach();
    kick();
  }
  document.querySelectorAll('#hd-bar .hd').forEach(b => b.onclick = () => switchHd(b.dataset.p));

  async function switchTo(khz, btn) {
    let genBefore = null;
    try { genBefore = (await (await fetch('state.json', { cache: 'no-store' })).json()).main.gen; } catch (_e) {}
    if (btn) { btn.classList.add('switching'); btn.dataset.name = 'tuning…'; }
    try {
      const r = await fetch('switch', { method: 'POST', body: new URLSearchParams({ which: 'main', program: String(khz) }) });
      if (!r.ok) throw new Error(await r.text());
    } catch (e) {
      if (btn) { btn.classList.remove('switching'); btn.dataset.name = 'failed'; }
      return;
    }
    // Wait for the new generation (probe ~10 s + respawn), then rebuild.
    // Gen must CHANGE, not merely be numeric — a same-station retune keeps
    // khz constant (the TV page's settled() shape).
    const settled = g => g !== 'RFGEN' && g !== '' && String(g) !== String(genBefore);
    for (let i = 0; i < 90; i++) {
      await new Promise(res => setTimeout(res, 500));
      try {
        const st = await fetch('state.json', { cache: 'no-store' }).then(r => r.json());
        if (String(st.main.khz) === String(khz) && settled(st.main.gen)) break;
      } catch (_e) {}
    }
    if (hls) { try { hls.destroy(); } catch (_e) {} hls = null; }
    retries = 0;
    hls = attach();
    kick();
    await refresh(khz);
    drawer.classList.remove('open');
  }
  refresh(null);
  setInterval(refresh, 20000);

  // ── keyboard direct-tune ───────────────────────────────────────────────
  // Digits build a frequency: "94" → 94.0, "945" → 94.5, then Enter tunes.
  // Program-style kHz entries (5 digits, ≥ 87900) pass through literally.
  // The h3 header echoes the buffer; Escape/Backspace edit/cancel. Only
  // captures keys while a normal field isn't focused — the page has no
  // inputs, so this is always on.
  const tuneBuf = { v: '' };
  function tuneEcho() {
    const h3 = drawer.querySelector('h3');
    let echo = h3.querySelector('.kbd');
    if (!echo) {
      echo = document.createElement('small');
      echo.className = 'kbd';
      echo.style.color = '#ffb454';
      h3.appendChild(echo);
    }
    echo.textContent = tuneBuf.v ? ' → tune ' + tuneBuf.v : '';
  }
  function khzFromBuf(buf) {
    // Two shapes, both checked in-band only:
    //   5 digits  → kHz literal ("94500" → 94.5 MHz)
    //   2 digits  → whole MHz ("94" → 94.0)
    //   3–4 digits → MHz with trailing decimal ("945" → 94.5,
    //                 "1017" → 101.7)
    if (!/^[0-9]{1,5}$/.test(buf)) return null;
    const n = parseInt(buf, 10);
    const inBand = k => k >= 87900 && k <= 107900;
    if (buf.length >= 5 && inBand(n)) return String(n);
    if (buf.length === 2 && inBand(n * 1000)) return String(n * 1000);
    if (buf.length === 3 || buf.length === 4) {
      // Frequency-shaped digits: decimal point sits before the LAST digit.
      // "945"→94.5, "88"→8.8(not 88!)… no: 2-digit buffers already handled.
      // 3-digit: 945 → 94.5 = 94500 kHz = n × 100. 4-digit: 1017 → 101.7
      // = n × 100. So BOTH shapes are simply n × 100 — the MHz-style carry
      // is implicit in the digit count. In-band guard rejects the garbage.
      const khz = n * 100;
      if (inBand(khz)) return String(khz);
    }
    return null;
  }
  document.addEventListener('keydown', ev => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    if (/^[0-9]$/.test(ev.key)) {
      tuneBuf.v = (tuneBuf.v + ev.key).slice(0, 6);
      tuneEcho();
      ev.preventDefault();
    } else if (ev.key === 'Backspace' && tuneBuf.v) {
      tuneBuf.v = tuneBuf.v.slice(0, -1); tuneEcho(); ev.preventDefault();
    } else if ((ev.key === 'Enter' || ev.key === '.') && tuneBuf.v) {
      const khz = khzFromBuf(tuneBuf.v);
      tuneBuf.v = ''; tuneEcho();
      if (khz) switchTo(khz, document.querySelector('.ch[data-khz="' + khz + '"]'));
      ev.preventDefault();
    } else if (ev.key === 'Escape') {
      if (tuneBuf.v) { tuneBuf.v = ''; tuneEcho(); ev.preventDefault(); }
    }
  });
</script>
</body>
</html>
HTML

# Bundle hls.js from the repo so the page works LAN-only. Without it the
# page drops Chrome onto native HLS, which cannot demux .ts — the player
# fetches segments and stays silent (bench: "the browser is trying to play
# .ts stream"). CDN <script> fallback remains for bare checkouts.
HLS_SRC="$PWD/frontend/node_modules/hls.js/dist/hls.min.js"
if [[ -s "$HLS_SRC" ]]; then cp "$HLS_SRC" "$WORK/hls.min.js"; else
    echo "(no local hls.js — page will try the CDN; install frontend deps for LAN-only use)" >&2
fi

# Server: same shape as the TV one (MIME map, /switch, /state.json no-store,
# BrokenPipeError swallow, path traversal guard) minus the pip mapping.
cat > "$WORK/serve.py" <<PY
import http.server, os, time
ROOT = "$WORK"

def _slurp(path):
    try:
        return open(path).read().strip()
    except OSError:
        return ''

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.m3u8': 'application/vnd.apple.mpegurl',
        '.ts': 'video/mp2t',
    }
    def log_message(self, *a):  # keep tuner output readable
        pass
    def copyfile(self, src, dst):
        try:
            super().copyfile(src, dst)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
    def end_headers(self):
        # Live JSON must never be cached (the TV player's bench finding).
        if self.path.split('?')[0].rstrip('/') in ('/state.json', '/stations.json'):
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()
    def do_POST(self):
        if self.path.split('?')[0].rstrip('/') == '/record':
            n = int(self.headers.get('Content-Length') or 0)
            params = dict(p.split('=', 1) for p in self.rfile.read(n).decode().split('&') if '=' in p)
            if params.get('action') == 'stop':
                open(os.path.join(ROOT, 'record.stop'), 'w').close()
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain')
                self.end_headers()
                self.wfile.write(b'stopping recording')
                return
            self.send_response(400); self.end_headers()
            self.wfile.write(b'bad action')
            return
        if self.path.split('?')[0].rstrip('/') == '/switch':
            n = int(self.headers.get('Content-Length') or 0)
            params = dict(p.split('=', 1) for p in self.rfile.read(n).decode().split('&') if '=' in p)
            which = params.get('which', '')
            prog = params.get('program', '')
            if which == 'hdprog':
                if not prog.isdigit() or int(prog) > 3:
                    self.send_response(400); self.end_headers()
                    self.wfile.write(b'bad hd program')
                    return
                with open(os.path.join(ROOT, 'switch', 'hdprog'), 'w') as f:
                    f.write(prog)
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain')
                self.end_headers()
                self.wfile.write(f'switching to HD{int(prog) + 1}'.encode())
                return
            if which != 'main' or not prog.isdigit():
                self.send_response(400); self.end_headers()
                self.wfile.write(b'bad which/program')
                return
            with open(os.path.join(ROOT, 'switch', 'main'), 'w') as f:
                f.write(f'main {prog}')
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.end_headers()
            self.wfile.write(f'switching to {prog} kHz'.encode())
            return
        self.send_response(404); self.end_headers()
    def do_GET(self):
        if self.path.split('?')[0].rstrip('/') == '/art.jpg':
            import glob
            arts = sorted(glob.glob(os.path.join(ROOT, 'aas', '*')),
                          key=lambda p: os.path.getmtime(p), reverse=True)
            if arts and os.path.getsize(arts[0]) > 200:
                ctype = 'image/png' if arts[0].lower().endswith('.png') else 'image/jpeg'
                try:
                    with open(arts[0], 'rb') as fh:
                        body = fh.read()
                    self.send_response(200)
                    self.send_header('Content-Type', ctype)
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True
                return
            self.send_response(404)
            self.end_headers()
            return
        if self.path.split('?')[0].rstrip('/') == '/state.json':
            import json as _json
            state = {'main': {
                'name': _slurp(os.path.join(ROOT, 'channel-name')),
                'khz': _slurp(os.path.join(ROOT, 'khz')),
                'gen': _slurp(os.path.join(ROOT, 'gen')) or '0',
                'song': _slurp(os.path.join(ROOT, 'hdsong')),
                'artist': _slurp(os.path.join(ROOT, 'hdartist')),
                # Analog RDS: radiotext/prog_type from the tune-time probe
                # (rds.txt, written by probe_into_list); empty on HD mode.
                'radiotext': _slurp(os.path.join(ROOT, 'rds.txt')),
                'prog_type': _slurp(os.path.join(ROOT, 'progtype.txt')),
                'art': _slurp(os.path.join(ROOT, 'hdart')),
                'hd': _slurp(os.path.join(ROOT, 'hdprog.cur')),
                'rec': ('done' if _slurp(os.path.join(ROOT, 'recording.out'))
                        else ('on' if os.path.exists(os.path.join(ROOT, 'rec.active')) else '')),
            }}
            body = _json.dumps(state).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()
    def translate_path(self, path):
        path = path.split('?')[0].split('#')[0]
        target = os.path.realpath(os.path.join(ROOT, path.lstrip('/')))
        if target.startswith(os.path.realpath(ROOT) + os.sep) or target == os.path.realpath(ROOT):
            return target
        return os.path.join(ROOT, 'forbidden')

http.server.ThreadingHTTPServer.allow_reuse_address = True
http.server.ThreadingHTTPServer(('0.0.0.0', $PORT), Handler).serve_forever()
PY

# First-audio wait (the app's 10 s loop; playlist non-empty = locked).
HD_WAIT=40; [[ "$HD_MODE" == 1 ]] && HD_WAIT=120   # nrsc5 sync ~5-8 s
for _ in $(seq 1 $HD_WAIT); do
    [[ -s "$WORK/live.m3u8" ]] && break
    # Analog only: in HD mode the daemon owns the pipeline (GROUP_PID is
    # empty; nrsc5 takes ~5 s to sync and the daemon respawns on its own).
    if [[ "$HD_MODE" != 1 ]]; then
        kill -0 "$GROUP_PID" 2>/dev/null || {
            echo "no audio from FM $(mhz_of "$KHZ") — nothing broadcasting there (or the dongle is busy)" >&2
            tail -n 5 "$WORK/pipeline.err" >&2 2>/dev/null || true
            exit 3
        }
    fi
    sleep 0.25
done
[[ -s "$WORK/live.m3u8" ]] || { echo "no audio in 10 s" >&2; exit 3; }
echo "first audio — streaming"

# Silence guard: segments existing ≠ audio. A PLL-unlocked rtl_fm streams
# −53 dB noise that passes every liveness check (the -f 94500 trap above);
# decode one landed segment and warn if it's effectively silent.
sleep 2.5
SEG1="$(ls -t "$WORK"/seg*.ts 2>/dev/null | head -1 || true)"
if [[ -n "$SEG1" ]]; then
    # || true twice over: the segment may be mid-write and fail ffmpeg, and
    # with set -euo pipefail a failed substitution in an assignment KILLS
    # the script (this exact guard once died here, before the banner).
    MEAN_DB=$( { ffmpeg -hide_banner -i "$SEG1" -af volumedetect -f null - 2>&1 \
        | sed -n 's/.*mean_volume: \(-\?[0-9.]*\) dB.*/\1/p'; true; } | head -1)
    if [[ -n "$MEAN_DB" ]] && awk -v v="$MEAN_DB" 'BEGIN { exit !(v < -45) }'; then
        echo "WARNING: ${MEAN_DB} dB mean on $(basename "$SEG1") — stream is effectively silent" >&2
        echo "         (rtl_fm -f needs the 'k' suffix; check [R82XX] PLL lock below)" >&2
        tail -n 3 "$WORK/pipeline.err" >&2 2>/dev/null || true
    fi
fi

python3 "$WORK/serve.py" &
SERVER_PID=$!

# ---------------------------------------------------------------- RECORDING
# Collect HLS segments as they appear (tail the playlist's newest segment
# name; duplicates/stale rows are skipped), copy each to seg-list order.
# Finalize = ffmpeg concat demuxer with -c copy: no re-encode, both modes
# (analog 32k mono / HD 44.1k stereo) stay bit-exact AAC. Survives switches
# (the frequency/name files tell the truth at finalize time).
REC_PID=""; REC_COLLECT_PID=""
if [[ -n "$RECORD_MIN" ]]; then
    mkdir -p "$RECORD_DIR"
    cat > "$WORK/recorder.sh" <<'RECEOF'
#!/usr/bin/env bash
# Recording collector: copies live HLS segments as they air; on
# record.stop finalizes a lossless .m4a (concat -c copy) into the app's
# library. One-shot when record.min is numeric >0, else keeps recording
# until stopped again. $1=work $2=outdir
WORK="$1"; OUTDIR="$2"
trap 'rm -f "$WORK/rec.active"' EXIT
: > "$WORK/rec.active"   # liveness marker for state.json (record.min lies)
COPIED=""; LAST=""
finalize() {
    local LIST="$WORK/rec-list.txt" N TS NAME KHZ OUT
    printf '%b\n' "$COPIED" | grep '^file ' > "$LIST" || true
    N=$(grep -c '^file ' "$LIST" 2>/dev/null || echo 0)
    if (( N > 0 )); then
        TS=$(date +%Y%m%d-%H%M%S)
        NAME=$(tr -c 'A-Za-z0-9' '-' < "$WORK/channel-name" 2>/dev/null | sed 's/-\+$//')
        KHZ=$(cat "$WORK/khz" 2>/dev/null)
        OUT="$OUTDIR/radio-${NAME:-fm}-${KHZ:-unknown}-$TS.m4a"
        ffmpeg -hide_banner -loglevel error -y -f concat -safe 0 -i "$LIST" \
            -c copy -movflags +faststart "$OUT" 2>"$WORK/rec.err" \
            && echo "$OUT" > "$WORK/recording.out"
    fi
    rm -f "$WORK"/rec-*.ts
    COPIED=""; LAST=""
}
while true; do
    if [[ -f "$WORK/record.stop" ]]; then
        finalize
        rm -f "$WORK/record.stop"
        m=$(cat "$WORK/record.min" 2>/dev/null || echo 0)
        [[ "$m" =~ ^[0-9]+$ && "$m" -gt 0 ]] && exit 0   # one-shot timer
    fi
    seg="$(grep -o 'seg[0-9]*\.ts' "$WORK/live.m3u8" 2>/dev/null | tail -1 || true)"
    if [[ -n "$seg" && "$seg" != "$LAST" && -s "$WORK/$seg" ]]; then
        cp -f "$WORK/$seg" "$WORK/rec-$seg" 2>/dev/null || true
        COPIED="$COPIED\nfile '$WORK/rec-$seg'"
        LAST="$seg"
    fi
    sleep 1
done
RECEOF
    bash -n "$WORK/recorder.sh" || true
    echo "$RECORD_MIN" > "$WORK/record.min"
    bash "$WORK/recorder.sh" "$WORK" "$RECORD_DIR" &
    REC_COLLECT_PID=$!
    if [[ "$RECORD_MIN" -gt 0 ]]; then
        # Timed record armed at launch; the collector finalizes+exits.
        ( sleep "$((RECORD_MIN * 60))"; touch "$WORK/record.stop" ) 2>/dev/null &
        REC_PID=$!
        echo "recording ${RECORD_MIN} min → $RECORD_DIR (REC chip stops early)"
    else
        echo "recording (open-ended) → $RECORD_DIR (REC chip stops)"
    fi
fi

echo
echo "──────────────────────────────────────────────"
for ip in $(hostname -I 2>/dev/null); do
    echo "  listen:  http://$ip:$PORT/"
done
echo "  (this box)  http://localhost:$PORT/"
echo "  stations: $( [[ -s "$STATIONS_JSON" ]] && python3 -c "import json;print(len(json.load(open('$STATIONS_JSON'))))" || echo 0 ) swept$( [[ "$PROBE_ALL" == "1" ]] && echo ', RDS-named' )"
echo "  timeshift window: $BUFFER_MIN min ($HLS_LIST segments on $WORK_BASE)"
echo "──────────────────────────────────────────────"
if [[ "$DURATION" =~ ^[0-9]+$ ]] && [[ "$DURATION" -gt 0 ]]; then
    echo "auto-stop in $DURATION min (Ctrl+C stops now)"
    total=$((DURATION * 60)); slept=0
    while (( slept < total )); do
        sleep 5 & wait $! || true
        slept=$((slept + 5))
        kill -0 "$SERVER_PID" 2>/dev/null || break
    done
    kill -TERM "$SERVER_PID" 2>/dev/null || true
else
    echo "Ctrl+C to stop (dongle released)"
    echo
    wait "$SERVER_PID" || true
fi
