#!/usr/bin/env bash
# Make THIS box a CHROMIUM kiosk display in one command.
#
#   sudo ./scripts/install-kiosk-browser.sh --dry-run   # say what it would do
#   sudo ./scripts/install-kiosk-browser.sh             # do it
#
# Why this exists beside setup-kiosk.sh: setup-kiosk.sh installs the compositor
# but ASSUMES `curl` is on the box. The browser client's readiness loop
# (`thedorey-kiosk-browser`) and setup-kiosk.sh's own wait-for-the-gateway both
# probe with `curl -fsS`, so a browser kiosk installed on a fresh box without
# curl finds nothing, exits 1, and crash-loops under `Restart=always` — a black
# TV that looks exactly like a broken app (bench 2026-11-30: a fresh Debian 13
# box had cage/wlr-randr/grim/curl all absent while Chromium was installed).
# So curl belongs in the install list, not in the README's "obviously you have
# it" column.
#
# The ENGINE is the SERVER package (`thedorey-headless`, `thedorey-server` on
# :8780); this script only paints it, so the app must already be installed:
#
#   THEDOREY_DEPLOY_PACKAGE=server bash scripts/deploy-headless.sh --local
#
# What it does, in order: the four kiosk prerequisites, a Chromium if none is
# present, a check that the engine is really installed, setup-kiosk.sh with
# THEDOREY_KIOSK_CLIENT=browser (which writes that choice into the unit), and
# `loginctl enable-linger` for the unit's user — the engine is a USER unit, and
# without linger it starts only after somebody logs in, which on a kiosk box is
# never.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)

DRY=0
for arg in "$@"; do
    case "$arg" in
        --dry-run|-n) DRY=1 ;;
        -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
    esac
done

say() { printf '%s\n' "$*"; }
plan() { say "  would run: $*"; }

if [ "$(id -u)" -ne 0 ]; then
    echo "run this with sudo: it installs packages, a system unit and masks getty@tty1" >&2
    exit 2
fi
OWNER="${SUDO_USER:-$(id -un)}"
PORT="${THEDOREY_LAN_PORT:-8780}"

# --- 1. the compositor, the mode pin, the screen check and the probe ---------
# cage is the kiosk Wayland compositor; wlr-randr is what pins the output mode
# (cage 0.3 has no mode option); grim is what `setup-kiosk.sh --check-screen`
# captures the compositor with; curl is the gateway readiness probe used by
# BOTH the launcher and setup-kiosk.sh.
say "== kiosk prerequisites (owner: $OWNER) =="
PREREQ="cage wlr-randr grim curl"
missing=""
for c in $PREREQ; do
    command -v "$c" >/dev/null 2>&1 || missing="${missing}${missing:+ }$c"
done
if [ -z "$missing" ]; then
    say "   cage, wlr-randr, grim and curl are already installed"
elif [ "$DRY" = 1 ]; then
    say "   missing: $missing"
    plan "apt-get install -y $PREREQ"
else
    say "   installing: $missing"
    # shellcheck disable=SC2086  # the list is a fixed set of package names
    DEBIAN_FRONTEND=noninteractive apt-get install -y $PREREQ
fi

# --- 2. a browser to paint with ---------------------------------------------
# Debian, Pi OS and Ubuntu disagree on the package name, and a Chrome .deb is a
# legitimate substitute, so the binary is looked up rather than assumed.
BROWSER=""
for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
    if command -v "$candidate" >/dev/null 2>&1; then
        BROWSER=$candidate
        break
    fi
done
if [ -n "$BROWSER" ]; then
    say "   browser: $BROWSER ($(command -v "$BROWSER"))"
elif [ "$DRY" = 1 ]; then
    plan "apt-get install -y chromium"
elif apt-cache show chromium >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y chromium
else
    echo "no Chromium found and apt has no 'chromium' candidate — install one and re-run" >&2
    exit 1
fi

# --- 2b. sound for the TV ----------------------------------------------------
# A kiosk that cannot make a sound is half deployed: the app plays OTA TV, radio,
# podcasts and its own narration through the session's audio server, and a
# headless Debian box has none — `setup-kiosk.sh --status` then reads
# `audio: SILENT` (bench 2026-11-30: this box had a working HDMI card and no
# server at all). Installed and started here, because the TV is the point.
AUDIO_PKGS="pulseaudio pulseaudio-utils"
if command -v pactl >/dev/null 2>&1; then
    say "   audio: pulseaudio is installed"
elif [ "$DRY" = 1 ]; then
    plan "apt-get install -y $AUDIO_PKGS"
    plan "systemctl --user start pulseaudio.socket (for $OWNER)"
else
    say "   installing: pulseaudio"
    DEBIAN_FRONTEND=noninteractive apt-get install -y $AUDIO_PKGS
fi

if [ "$DRY" = 0 ] && command -v pactl >/dev/null 2>&1; then
    OWNER_ID=$(id -u "$OWNER")
    as_owner() { sudo -u "$OWNER" XDG_RUNTIME_DIR="/run/user/$OWNER_ID" "$@" ; }
    # Socket activation needs the user's own systemd; linger (step 5) makes it
    # exist before a login, but start it now so the check below can measure.
    as_owner systemctl --user start pulseaudio.socket 2>/dev/null || true
    as_owner systemctl --user start pulseaudio.service 2>/dev/null || true
    sleep 2
    if as_owner pactl info >/dev/null 2>&1; then
        sinks=$(as_owner pactl list short sinks 2>/dev/null | awk '{print $2}' | grep -c hdmi || true)
        if [ "$sinks" -eq 0 ]; then
            # module-udev-detect can register every card but the one on the TV
            # (measured here: the Intel PCH was fully present in udev and never
            # became a card), so load the HDA card explicitly. Harmless on a box
            # where udev does find it: the second card just has no free device.
            PULSE_DIR="/home/$OWNER/.config/pulse"
            if [ ! -f "$PULSE_DIR/default.pa" ]; then
                install -d -o "$OWNER" -g "$OWNER" "$PULSE_DIR"
                cat > "$PULSE_DIR/default.pa" <<'PULSE'
.include /etc/pulse/default.pa
# Load the PCI HDA card explicitly: module-udev-detect does not always register
# it, and that card is the HDMI output the TV kiosk plays through.
.nofail
load-module module-alsa-card device_id=0 name=alsa_hdmi_card
set-default-sink alsa_output.alsa_hdmi_card.hdmi-stereo
.fail
PULSE
                chown "$OWNER:$OWNER" "$PULSE_DIR/default.pa"
                as_owner pulseaudio -k 2>/dev/null || true
                sleep 2
                as_owner pactl info >/dev/null 2>&1 || true
            fi
        fi
        as_owner pactl set-sink-mute @DEFAULT_SINK@ 0 2>/dev/null || true
        say "   audio: $(as_owner pactl info 2>/dev/null | sed -n 's/^Default Sink: //p')"
    else
        say "   audio: pulseaudio installed but not answering for $OWNER (a reboot will start it)"
    fi
fi

# --- 3. the engine this browser paints --------------------------------------
# A browser kiosk is only a screen: the app, the tuners, the DVR and the
# gateway all live in `thedorey-server`. Installing the kiosk over a box with
# no engine would paint ERR_CONNECTION_REFUSED on every boot, so refuse with
# the command that fixes it.
if [ ! -x /usr/bin/thedorey-server ]; then
    {
        echo "no /usr/bin/thedorey-server: a browser kiosk paints the gateway that"
        echo "binary serves, so install the server package first:"
        echo "  THEDOREY_DEPLOY_PACKAGE=server bash scripts/deploy-headless.sh --local"
    } >&2
    exit 1
fi
say "   engine: /usr/bin/thedorey-server"

# --- 4. install the kiosk itself --------------------------------------------
# setup-kiosk.sh does the six steps and CHECKS the result: the unit, the client
# choice written into it, getty@tty1 masked, the power key blanking instead of
# powering off, the engine switched on, and the microphone grant verified in
# the launcher.
say "== installing the browser kiosk (cage + Chromium on :$PORT) =="
if [ "$DRY" = 1 ]; then
    plan "THEDOREY_KIOSK_CLIENT=browser $HERE/setup-kiosk.sh"
else
    THEDOREY_KIOSK_CLIENT=browser "$HERE/setup-kiosk.sh"
fi

# --- 5. start the engine before anybody logs in ------------------------------
# `thedorey-headless` is a USER unit. Without linger it is started at the first
# login of that user, and a kiosk box has none — the TV would sit on a refused
# connection until somebody logged in over ssh.
if [ "$DRY" = 1 ]; then
    plan "loginctl enable-linger $OWNER"
elif loginctl show-user "$OWNER" -p Linger 2>/dev/null | grep -q 'Linger=yes'; then
    say "   linger already enabled for $OWNER (the engine starts at boot)"
else
    loginctl enable-linger "$OWNER"
    say "   linger enabled for $OWNER (the engine starts at boot)"
fi

say ""
if [ "$DRY" = 1 ]; then
    say "dry run: nothing was installed, enabled or restarted."
else
    say "Chromium kiosk installed — the next boot paints :$PORT in cage on tty1."
    say "Check it: sudo $HERE/setup-kiosk.sh --status   (expect 'audio: audible')"
    say "Picture:  sudo $HERE/setup-kiosk.sh --check-screen"
fi
