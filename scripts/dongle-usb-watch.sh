#!/usr/bin/env bash
# Watch the RTL-SDR's USB link: how often it drops, how often the kernel
# refuses to bring it back, and when.
#
# MEASURED on the bench (2026-11-24): a Nooelec NESDR SMArt v5 enumerated as
# RTL2838, decoded 22 aircraft through the app, and later the port answered
# "Cannot enable. Maybe the USB cable is bad?" five times and then "unable to
# enumerate USB device" — the state the tracker reports as `dongle: absent`.
# This script answers "how often" from the kernel's own log, which is the only
# record that outlives a reseat.
#
#   ./scripts/dongle-usb-watch.sh                 # report the last 7 days
#   ./scripts/dongle-usb-watch.sh --days 30
#   ./scripts/dongle-usb-watch.sh --port 1-3      # a different hub port
#   ./scripts/dongle-usb-watch.sh --follow        # stream new events to a file
#   ./scripts/dongle-usb-watch.sh --record        # one tick: append what is new
#
# Both writers append to <app-data>/dongle-usb-events.tsv (THEDOREY_APP_DATA
# overrides) as `at kind line` rows, so a box can read the intervals later.
# `--record` is the TIMER's mode: it appends only the kernel lines this boot's
# view has not already been written (the state file remembers the offset), so a
# reboot neither re-dumps the log nor loses what happened between ticks.
# Install `dongle-usb-watch.{service,timer}` and enable the TIMER, not a
# daemon: the ledger then survives the session that started it.
# Nothing is installed or restarted: the port is identified from the log.
set -euo pipefail

DAYS=7
FOLLOW=0
RECORD=0
PORT=""

usage() {
  # The leading comment block, whatever its length: a line range drifts the
  # moment a bullet is added above it.
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --days) DAYS="${2:?--days needs a number}"; shift 2 ;;
    --follow) FOLLOW=1; shift ;;
    --record) RECORD=1; shift ;;
    --port) PORT="${2:?--port needs a usb port like 1-2}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

command -v journalctl >/dev/null || { echo "no journalctl on this box" >&2; exit 3; }

# The journal is the only log that survives a reboot, but a box with a
# volatile journal — or one this user cannot read — has nothing there: measured
# on the bench 2026-11-24, `journalctl -k` printed only `-- No entries --` (on
# STDOUT, so "non-empty" is NOT "it has lines") while `sudo dmesg` held the
# whole story. `dmesg` covers THIS boot only, and the report says which it read.
# Its iso stamps are boot-anchored: on this box they read ~9 h ahead of `date`
# after a clock correction, so trust the counts and the gaps, not the clock.
journal_kernel() {
  journalctl -k -o short-iso --no-pager --since "-${DAYS} days" 2>/dev/null || true
}

ring_kernel() {
  dmesg --time-format iso 2>/dev/null \
    || sudo -n dmesg --time-format iso 2>/dev/null \
    || true
}

# `journalctl -k` prints `-- No entries --` on STDOUT when it has nothing, so
# a non-empty answer is not "it has lines" — a real line starts with a stamp.
journal_has_lines() {
  journal_kernel | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
}

if journal_has_lines; then
  SOURCE="journal (last ${DAYS} day(s))"
  kernel_text() { journal_kernel; }
else
  SOURCE="kernel ring buffer (this boot only — the journal held no kernel lines)"
  kernel_text() { ring_kernel; }
fi

events() {
  kernel_text | grep -Ei 'usb|rtl|nooelec' || true
}

# The port that last carried the stick. The product string is the identity a
# reseat keeps; the device number is not.
if [ -z "$PORT" ]; then
  # `|| true`: under `pipefail` a probe that finds nothing exits 1 and would
  # end the script silently, which reads exactly like "no drops".
  PORT="$(events | grep -Ei 'Product: (NESDR|RTL2838)|Nooelec|0bda:2838' \
    | grep -oE 'usb [0-9]+-[0-9.]+' | tail -1 | awk '{print $2}' || true)"
fi
if [ -z "$PORT" ]; then
  # A timer tick on a box that has never seen the stick says NOTHING: a line
  # every five minutes is a log nobody reads, and the absence is already
  # answered by the tracker's own status.
  [ "$RECORD" = 1 ] && exit 0
  echo "No RTL-SDR has been seen in the last ${DAYS} day(s) — nothing to count."
  command -v lsusb >/dev/null && lsusb | grep -i -E '2838|nooelec' || true
  exit 0
fi

# A root-hub port reports its failures as `usb usb1-port2: Cannot enable` —
# the DEVICE path (`usb 1-2:`) never carries them, so matching only that one
# counted 22 drops and ZERO refusals on the bench (2026-11-24).
HUB="usb usb${PORT%%-*}-port${PORT##*-}"
mine() { events | grep -F -e "usb ${PORT}:" -e "${HUB}:" || true; }

classify() {
  case "$1" in
    *"USB disconnect"*) echo disconnect ;;
    *"Cannot enable"*) echo "enable-failed" ;;
    *"unable to enumerate"*) echo "gave-up" ;;
    *"New USB device found"*) echo enumerated ;;
    *"attempt power cycle"*) echo "power-cycle" ;;
    *"new high-speed USB device"*) echo enumerating ;;
    *"Product:"*|*"Manufacturer:"*|*"SerialNumber:"*) echo identity ;;
    *) echo other ;;
  esac
}

APP_DATA="${THEDOREY_APP_DATA:-$HOME/.local/share/com.leggett.thedorey}"
LOG="$APP_DATA/dongle-usb-events.tsv"
STATE="$APP_DATA/dongle-usb-watch.state"

# One tick, for a systemd user timer. `mine` is the log's view of this stick,
# newest last; the ledger has consumed the first N of those lines, so the tick
# appends the rest. The count is remembered WITH the boot id, because the usual
# source is the kernel ring buffer (this boot only) and a reboot legitimately
# starts the view over — an offset from the previous boot would either skip new
# events or re-append old ones.
if [ "$RECORD" = 1 ]; then
  mkdir -p "$APP_DATA"
  [ -s "$LOG" ] || printf 'at\tkind\tline\n' > "$LOG"
  BOOT_ID="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo unknown)"
  total="$(mine | wc -l)"
  consumed=0
  had_state=0
  if [ -s "$STATE" ]; then
    had_state=1
    state_boot=""; state_consumed=""
    read -r state_boot state_consumed < "$STATE" || true
    # A numeric offset that still fits this boot's view is the one to trust.
    if [ "${state_boot:-}" = "$BOOT_ID" ] \
       && [ -n "${state_consumed:-}" ] \
       && [ "$state_consumed" -le "$total" ] 2>/dev/null; then
      consumed="$state_consumed"
    fi
  fi
  # A ledger an earlier writer (`--follow`, or an install on an older box)
  # already filled has no offset to say how much of it this view explains, and
  # two writers appending one ring buffer is how the same drop gets counted
  # twice. So the FIRST tick on a ledger that has rows ADOPTS the view instead
  # of copying it; a box with no ledger at all copies it, because that copy is
  # the history a person is installing this for.
  rows=$(( $(wc -l < "$LOG") - 1 ))
  if [ "$had_state" = 0 ] && [ "$rows" -gt 0 ]; then
    consumed="$total"
  fi
  added=0
  if [ "$total" -gt "$consumed" ]; then
    # `tail -n +N` is 1-based, so the first UNCONSUMED line is consumed + 1.
    while IFS= read -r line; do
      kind="$(classify "$line")"
      [ "$kind" = other ] && continue
      printf '%s\t%s\t%s\n' "$(date -Iseconds)" "$kind" "$line" >> "$LOG"
      added=$((added + 1))
    done < <(mine | tail -n "+$((consumed + 1))")
  fi
  printf '%s\t%s\n' "$BOOT_ID" "$total" > "$STATE"
  # Quiet on a tick where nothing happened: the timer runs this every five
  # minutes, and 288 "0 events" lines a day is a journal nobody reads. The
  # offset in the state file is the proof a tick ran at all.
  if [ "$added" -gt 0 ]; then
    printf 'recorded %s new event(s) for usb %s (%s row(s) in the ledger)\n' \
      "$added" "$PORT" "$(( $(wc -l < "$LOG") - 1 ))"
  fi
  exit 0
fi

if [ "$FOLLOW" = 1 ]; then
  mkdir -p "$APP_DATA"
  [ -s "$LOG" ] || printf 'at\tkind\tline\n' > "$LOG"
  echo "watching usb ${PORT}; appending to $LOG (Ctrl-C stops)"
  if [ "${SOURCE#journal}" = "$SOURCE" ]; then
    sudo -n dmesg -w --time-format iso 2>/dev/null
  else
    journalctl -k -f -o short-iso --no-pager 2>/dev/null
  fi \
    | grep --line-buffered -F -e "usb ${PORT}:" -e "${HUB}:" \
    | while IFS= read -r line; do
        kind="$(classify "$line")"
        [ "$kind" = other ] && continue
        printf '%s\t%s\t%s\n' "$(date -Iseconds)" "$kind" "$line" >> "$LOG"
        printf '%s  %s\n' "$kind" "$line"
      done
  exit 0
fi

count() { mine | grep -c "$1" || true; }
disconnects=$(count "USB disconnect")
# ONE line per enumeration: a successful one also prints `new high-speed USB
# device number N`, so matching both halves double-counted (43 for 21).
enumerated=$(count "New USB device found")
failed=$(count "Cannot enable")
cycles=$(count "attempt power cycle")
gave_up=$(count "unable to enumerate")

echo "RTL-SDR USB link (usb ${PORT})"
echo "  source           ${SOURCE}"
printf '  disconnects      %s\n' "$disconnects"
printf '  enumerations     %s\n' "$enumerated"
printf '  enable failures  %s\n' "$failed"
printf '  power cycles     %s\n' "$cycles"
printf '  gave up          %s\n' "$gave_up"
if [ "$disconnects" -gt 1 ]; then
  echo "  → more than one drop: the cable/port is the suspect, not the app"
fi

echo "Recent events:"
mine | tail -8 | while IFS= read -r line; do
  printf '  %-13s %s\n' "$(classify "$line")" "$line"
done

if [ -s "$LOG" ]; then
  printf 'Recorded: %s event(s) in %s\n' "$(( $(wc -l < "$LOG") - 1 ))" "$LOG"
fi

if command -v lsusb >/dev/null && lsusb | grep -qiE '2838|nooelec'; then
  echo "Currently: enumerated"
else
  echo "Currently: NOT enumerated"
fi
