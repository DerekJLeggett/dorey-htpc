#!/usr/bin/env bash
# What a Hauppauge WinTV-dualHD needs on Linux and Debian does not ship.
#
# Two separate things, both measured on the bench (media-box, 2026-11-23, dualHD
# 2040:826d):
#
#   firmware     every ATSC channel failed to lock, and dmesg said
#                `si2157 31-0062: firmware: failed to load
#                 dvb-tuner-si2157-a30-01.fw (-2)` before the driver fell back
#                to the tuner's ROM firmware (`firmware version: 3.0.5`). The
#                fallback is not enough here: a 68-frequency sweep heard
#                nothing until this blob was installed. It is in CoreELEC's
#                dvb-firmware tree and in NO Debian firmware package
#                (`firmware-misc-nonfree` on trixie was checked with dpkg -L
#                AND dpkg-deb -c), so it has to be fetched.
#   ir-keytable  the tool About's IR card reads a keymap with. Without it the
#                card can show a receiver's protocols but not which keys its
#                keymap can produce.
#
# Usage:
#     ./scripts/setup-tuner-firmware.sh              # check, change nothing
#     sudo ./scripts/setup-tuner-firmware.sh --install
#
# The firmware is a binary blob fetched over the network, so it is pinned by
# sha256 and a mismatch is REFUSED rather than installed.
#
# Exit status: 0 everything needed is present, 1 something is missing (or the
# fetch/hash failed), 2 a usage or permission problem.

set -euo pipefail

FIRMWARE=dvb-tuner-si2157-a30-01.fw
FIRMWARE_URL="https://raw.githubusercontent.com/CoreELEC/dvb-firmware/master/firmware/${FIRMWARE}"
FIRMWARE_SHA256=8b2af7f9714834106adc075bde60433a1f6d6812383e8c3f0d4e50212fb3eb5e
FIRMWARE_DIR="${FIRMWARE_DIR:-/usr/lib/firmware}"
DEST="${FIRMWARE_DIR}/${FIRMWARE}"

usage() {
	cat <<'EOF'
Install the Si2157 tuner firmware (and ir-keytable) a WinTV-dualHD needs.

Usage:
  ./scripts/setup-tuner-firmware.sh              check only, change nothing
  sudo ./scripts/setup-tuner-firmware.sh --install
  ./scripts/setup-tuner-firmware.sh --help

The firmware is fetched from CoreELEC's dvb-firmware tree and verified against
a pinned sha256 before it is written. THEDOREY_/FIRMWARE_DIR=… overrides where
it lands (default /usr/lib/firmware), which is what makes the check runnable on
a box that installs it elsewhere.
EOF
}

mode=check
case "${1:-}" in
"" | --check) mode=check ;;
--install) mode=install ;;
-h | --help) usage; exit 0 ;;
*)
	echo "unknown argument: $1 (try --help)" >&2
	exit 2
	;;
esac

firmware_state() {
	if [ ! -f "$DEST" ]; then
		echo missing
	elif [ "$(sha256sum "$DEST" | cut -d' ' -f1)" = "$FIRMWARE_SHA256" ]; then
		echo ok
	else
		echo mismatch
	fi
}

report() {
	local rc=0
	echo "Tuner firmware"
	case "$(firmware_state)" in
	ok) echo "  ${DEST} — installed, sha256 matches" ;;
	missing)
		echo "  ${DEST} — MISSING (the tuner falls back to ROM firmware and may not tune)"
		rc=1
		;;
	mismatch)
		echo "  ${DEST} — present, but a DIFFERENT blob than the pinned one"
		rc=1
		;;
	esac
	if dmesg 2>/dev/null | grep -qi 'si2157'; then
		dmesg 2>/dev/null | grep -i 'si2157' | tail -3 | sed 's/^/  dmesg: /'
	fi

	echo
	echo "IR receiver (About → TV Tuner Admin → Hardware acceleration lists these)"
	if ! command -v ir-keytable >/dev/null 2>&1; then
		echo "  ir-keytable — NOT installed (apt install ir-keytable)"
		rc=1
	else
		echo "  ir-keytable — $(ir-keytable --version 2>/dev/null | head -1)"
		for dir in /sys/class/rc/rc*; do
			[ -e "$dir" ] || continue
			dev=${dir##*/}
			protocols=$(cat "$dir/protocols" 2>/dev/null | tr -s ' \n' ' ' || true)
			name=$(cat "$dir"/input*/name 2>/dev/null | head -1 || true)
			echo "  ${dev} — ${name:-unknown receiver} · ${protocols:-no protocols}"
		done
		if dmesg 2>/dev/null | grep -q 'Remote control support is not available'; then
			echo "  dmesg: this tuner's own receiver was REFUSED by its driver —"
			echo "         a USB IR dongle is the route (scripts/ir-remote-selftest.py --list)."
		fi
	fi
	owner=${SUDO_USER:-$(id -un)}
	if ! id -nG "$owner" | tr ' ' '\n' | grep -qx input; then
		echo "  note: ${owner} is not in the 'input' group, so ir-keytable -r cannot read a keymap"
	fi

	echo
	if [ "$rc" -ne 0 ]; then
		echo "Install what is missing with:  sudo $0 --install"
	else
		echo "Nothing to install."
	fi
	return "$rc"
}

if [ "$mode" = install ]; then
	if [ "$(id -u)" -ne 0 ]; then
		echo "install needs root:  sudo $0 --install" >&2
		exit 2
	fi
	if [ "$(firmware_state)" = ok ]; then
		echo "firmware: already installed (${DEST})"
	else
		tmp=$(mktemp)
		trap 'rm -f "$tmp"' EXIT
		echo "firmware: fetching ${FIRMWARE_URL}"
		if ! curl -fsSL --retry 3 -o "$tmp" "$FIRMWARE_URL"; then
			echo "firmware: download failed — nothing was installed" >&2
			exit 1
		fi
		got=$(sha256sum "$tmp" | cut -d' ' -f1)
		if [ "$got" != "$FIRMWARE_SHA256" ]; then
			echo "firmware: sha256 ${got} does not match the pinned ${FIRMWARE_SHA256} — refusing" >&2
			exit 1
		fi
		install -D -m 0644 "$tmp" "$DEST"
		echo "firmware: installed ${DEST}"
	fi
	if ! command -v ir-keytable >/dev/null 2>&1; then
		echo "ir-keytable: installing"
		apt-get install -y ir-keytable
	fi

	# `ir-keytable -r` reads a keymap through /dev/input, which needs the `input`
	# group. Without it About can show a receiver's protocols but never which
	# keys it decodes — and the permission error reads like a dead receiver.
	owner=${SUDO_USER:-$(id -un)}
	if getent group input >/dev/null 2>&1 && ! id -nG "$owner" | tr ' ' '\n' | grep -qx input; then
		usermod -aG input "$owner"
		echo "input: added ${owner} to the 'input' group (effective at the next login)"
	fi

	# The key remap lives in the driver and is per receiver: a box can carry a
	# tuner's own rc (refused by its driver) beside a USB dongle that works.
	# Every receiver is remapped now; the one with the most scancodes is the one
	# persisted at boot, because it is the one a remote can actually press.
	keymap="$(dirname "$0")/ir-remote-keymap.sh"
	if [ -f "$keymap" ]; then
		best=
		best_lines=0
		for dir in /sys/class/rc/rc*; do
			[ -e "$dir" ] || continue
			dev=${dir##*/}
			echo "keymap: applying on ${dev}"
			sh "$keymap" --device="$dev" --apply || true
			lines=$(ir-keytable -s "$dev" -r 2>/dev/null | wc -l | tr -d ' ')
			if [ "$lines" -gt "$best_lines" ]; then
				best=$dev
				best_lines=$lines
			fi
		done
		if [ -n "$best" ]; then
			if sh "$keymap" --device="$best" --install; then
				echo "keymap: ${best} re-applies at boot"
			else
				echo "keymap: ${best} was remapped for this boot, but the boot unit was NOT installed (see above)"
			fi
		fi
	else
		echo "keymap: scripts/ir-remote-keymap.sh not found beside this script — skipped"
	fi
	echo
	echo "The frontend only asks for the firmware when it is opened, so STOP any"
	echo "recording or live view and restart the app (or reboot) before checking:"
	echo "  dmesg | grep -i si2157     # no 'failed to load' line"
	echo
fi

report
