#!/bin/sh
# Map an IR remote's buttons onto the keys TheDorey already understands.
#
# Why this exists (bench: media-box 2026-10-29, Hauppauge WinTV-dualHD 01595):
# that receiver's bundled remote has NO arrow keys — volume/channel up/down,
# OK, play/pause, FF/REW, digits, power, mute, CC, list, back — so
#   * nothing sends ArrowUp/ArrowDown and the app's D-pad cannot be moved, and
#   * the buttons it does have arrive as KEY_OK / KEY_EXIT / KEY_CHANNELUP,
#     which have no xkb symbol at their keycodes: the webview never sees Enter
#     or Escape, so OK and Back "do nothing". That is a kernel-keymap problem,
#     not an app one.
#
# The remap is by CURRENT KEY NAME rather than by scancode, so it works for
# whichever protocol the receiver speaks and needs no guessing about which
# physical button sent what:
#
#     KEY_CHANNELUP   -> KEY_UP        the missing D-pad, on channel up/down
#     KEY_CHANNELDOWN -> KEY_DOWN
#     KEY_REWIND      -> KEY_LEFT      seek left / move left
#     KEY_FASTFORWARD -> KEY_RIGHT
#     KEY_OK          -> KEY_ENTER     what the app actually listens for
#     KEY_EXIT/BACK   -> KEY_ESC       Back: layers, players, pages
#     KEY_PLAY/PAUSE  -> KEY_PLAYPAUSE  the app's play_pause
#     KEY_SUBTITLE    -> KEY_F2        CC: captions on/off (app.ts 'captions')
#     KEY_MENU        -> KEY_F3        list: opens the guide ('guide')
#     KEY_NUMERIC_n   -> KEY_n         digits type into a field
#
# Volume/mute keys are NOT remapped: `app.ts` answers the keys the webview
# already receives from them (AudioVolumeUp/Down/Mute) by acting on the app's
# own playback, which is the only mixer a kiosk box has.
#
# Usage:
#     sudo ./scripts/ir-remote-keymap.sh                      # dry run
#     sudo ./scripts/ir-remote-keymap.sh --apply              # this boot
#     sudo ./scripts/ir-remote-keymap.sh --apply --install    # …and at boot
#     sudo ./scripts/ir-remote-keymap.sh --apply --protocols=nec
#     sudo ./scripts/ir-remote-keymap.sh --device=rc1
#
# PROTOCOLS is empty by default (leave the receiver alone). Pass one — this
# class of receiver decodes ONE protocol at a time (`em28xx`: writing
# "rc-5 nec" leaves nec, writing "+nec" leaves nec too), and the dualHD's
# bundled remote speaks NEC while the kernel boots that receiver in rc-5.
# A button whose protocol is not enabled never becomes a key at all.
#
# The remap lives in the driver, so a reboot or a replug restores the default
# table: --install writes a oneshot unit that re-applies it. Verify with
# scripts/ir-remote-probe.py (what the app receives) or
# `ir-keytable -s rc0 -t` (scancode plus the key name the kernel decodes).
set -eu

DEV=rc0
APPLY=0
INSTALL=0
PROTOCOLS=""
SELF=$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")
BIN=/usr/local/sbin/thedorey-ir-keymap
UNIT=/etc/systemd/system/thedorey-ir-keymap.service

# current key name -> the key the app understands
MAP="KEY_CHANNELUP=KEY_UP
KEY_CHANNELDOWN=KEY_DOWN
KEY_REWIND=KEY_LEFT
KEY_FASTFORWARD=KEY_RIGHT
KEY_OK=KEY_ENTER
KEY_EXIT=KEY_ESC
KEY_BACK=KEY_ESC
KEY_PLAY=KEY_PLAYPAUSE
KEY_PAUSE=KEY_PLAYPAUSE
KEY_SUBTITLE=KEY_F2
KEY_MENU=KEY_F3
KEY_NUMERIC_0=KEY_0
KEY_NUMERIC_1=KEY_1
KEY_NUMERIC_2=KEY_2
KEY_NUMERIC_3=KEY_3
KEY_NUMERIC_4=KEY_4
KEY_NUMERIC_5=KEY_5
KEY_NUMERIC_6=KEY_6
KEY_NUMERIC_7=KEY_7
KEY_NUMERIC_8=KEY_8
KEY_NUMERIC_9=KEY_9"

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --install) APPLY=1; INSTALL=1 ;;
    --device=*) DEV=${arg#*=} ;;
    --protocols=*) PROTOCOLS=${arg#*=} ;;
    -h|--help) sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

command -v ir-keytable >/dev/null 2>&1 || {
  echo "ir-keytable is not installed: sudo apt install ir-keytable" >&2
  exit 2
}

SYSFS=/sys/class/rc/$DEV/protocols
[ -r "$SYSFS" ] || {
  echo "no receiver at /sys/class/rc/$DEV — is the tuner plugged in?" >&2
  exit 2
}

# `ir-keytable -r` prints "scancode 0x0020 = KEY_CHANNELUP (0x192)".
current=$(ir-keytable -s "$DEV" -r 2>/dev/null | sed -n \
  's/^scancode \(0x[0-9a-fA-F]*\) = \(KEY_[A-Z0-9_]*\).*/\1=\2/p')
if [ -z "$current" ]; then
  echo "no scancode table on ${DEV} (ir-keytable -s ${DEV})" >&2
  exit 2
fi

echo "receiver: ${DEV}  protocols: $(cat "$SYSFS")  (one may be enabled at a time)"

pairs=""
plan=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  from=${line%%=*}
  to=${line#*=}
  # Every scancode currently decoded AS $from moves to $to. Scancodes that
  # already carry the target need nothing, which makes a second run a no-op.
  matches=$(printf '%s\n' "$current" | awk -F= -v k="$from" '$2 == k { print $1 }')
  [ -n "$matches" ] || continue
  for scan in $matches; do
    pairs="${pairs}${pairs:+,}${scan}=${to}"
    plan="${plan}  ${scan}  ${from} -> ${to}
"
  done
done <<EOF
$MAP
EOF

if [ -z "$pairs" ] && [ -z "$PROTOCOLS" ]; then
  echo "nothing to remap on ${DEV}: no scancode currently sends one of the source keys"
  echo "(scripts/ir-remote-probe.py --list shows what the remote really sends)"
  # `--install` still has work to do: a table that is ALREADY remapped (this
  # script ran once, or a boot re-applied it) must not stop the boot unit from
  # being written. Exiting here is why a second `--apply --install` reported
  # success while /etc/systemd/system/thedorey-ir-keymap.service did not exist.
  if [ "$INSTALL" -eq 0 ]; then
    exit 0
  fi
fi

[ -z "$pairs" ] || {
  echo "key remap:"
  printf '%s' "$plan"
}
[ -z "$PROTOCOLS" ] || echo "protocol: ${PROTOCOLS}"

if [ "$APPLY" -eq 0 ]; then
  echo "dry run — re-run with --apply to write this"
  exit 0
fi

if [ -n "$PROTOCOLS" ]; then
  # The LAST name wins on receivers that decode one protocol at a time, which
  # is why this is a single value and not a list.
  printf '%s' "$PROTOCOLS" >"$SYSFS"
  echo "protocol set to $(cat "$SYSFS")"
fi

if [ -n "$pairs" ]; then
  ir-keytable -s "$DEV" -k "$pairs" >/dev/null
  echo "applied: $(printf '%s' "$pairs" | tr ',' '\n' | wc -l) scancode(s)"
fi

if [ "$INSTALL" -eq 1 ]; then
  # Re-apply at every boot: the remap lives in the driver, so a reboot (or a
  # replug) restores the default table and the remote reverts to KEY_OK.
  install -m 0755 "$SELF" "$BIN"
  cat >"$UNIT" <<UNITEOF
[Unit]
Description=Remap the TV tuner's IR remote onto TheDorey's keys
After=multi-user.target

[Service]
Type=oneshot
RemainAfterExit=yes
# A box with the tuner unplugged at boot is not a failure worth reporting.
ExecStart=/bin/sh -c '${BIN} --apply --device=${DEV}${PROTOCOLS:+ --protocols=${PROTOCOLS}} || true'

[Install]
WantedBy=multi-user.target
UNITEOF
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null
  echo "installed ${BIN} + ${UNIT} (re-applies at boot)"
fi
