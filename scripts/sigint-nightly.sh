#!/usr/bin/env bash
# A scheduled SIGINT survey: measure, keep the snapshot, diff it against the
# previous one, and say what changed. Meant for cron/systemd-timer, so its exit
# status is the whole report on a quiet night:
#
#   0  measured (and either the first snapshot or nothing new)
#   1  an emission appeared that was not there before (only with SIGINT_FAIL_ON_NEW)
#   3  could not measure — no sensor, or the dongle/adapter was busy
#
# A dead sensor is 3, never 0: a box with no dongle must not read as a quiet
# band, which is the one failure this kind of scheduled job hides best.
#
#   */30 * * * *  cd ~/git/rss && ./scripts/sigint-nightly.sh >> ~/sigint.log 2>&1
#
# Everything is a knob, because the interesting band and the sensor differ per
# box (the dvb one needs ATSC muxes NAMED, not a frequency range):

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON="${SIGINT_PYTHON:-python3}"

SENSOR="${SIGINT_SENSOR:-rtl}"
RANGE="${SIGINT_RANGE:-88M:108M}"
MUXES="${SIGINT_MUXES:-}"
SECONDS_="${SIGINT_SECONDS:-6}"
GAIN="${SIGINT_GAIN:-}"
DIR="${SIGINT_DIR:-sigint-out/surveys}"
KEEP="${SIGINT_KEEP:-30}"
TOL="${SIGINT_TOL:-50k}"
DELTA_DB="${SIGINT_DELTA_DB:-3.0}"

ARGS=(survey --sensor "$SENSOR" --dir "$DIR" --keep "$KEEP"
      --tol "$TOL" --delta-db "$DELTA_DB" --seconds "$SECONDS_")

if [ "$SENSOR" = "dvb" ]; then
    if [ -z "$MUXES" ]; then
        echo "sigint-nightly: the dvb sensor needs SIGINT_MUXES (e.g. 18,33,37)" >&2
        exit 2
    fi
    ARGS+=(--muxes "$MUXES")
else
    ARGS+=(--range "$RANGE")
fi

if [ -n "$GAIN" ]; then
    # Automatic gain puts this RTL-SDR's floor near full scale and hides weak
    # carriers (measured: 1 station at auto, 8 at 0 dB), so a scheduled survey
    # that pinches one frequency band wants a fixed gain.
    ARGS+=(--gain "$GAIN")
fi
if [ "${SIGINT_FAIL_ON_NEW:-0}" = "1" ]; then
    ARGS+=(--fail-on-new)
fi

echo "=== $(date -u '+%Y-%m-%dT%H:%M:%SZ') sigint survey (${SENSOR}) ==="
"$PYTHON" "$HERE/sigint.py" "${ARGS[@]}"
status=$?
case "$status" in
    0) ;;
    1) echo "sigint-nightly: a new emission appeared (SIGINT_FAIL_ON_NEW=1)" >&2 ;;
    3) echo "sigint-nightly: could not measure — no sensor, or the device is busy" >&2 ;;
    *) echo "sigint-nightly: sigint.py exited $status" >&2 ;;
esac
exit "$status"
