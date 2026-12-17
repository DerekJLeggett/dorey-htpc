#!/usr/bin/env bash
# Make THIS box a kiosk display: the app is the screen, no desktop session.
#
#   sudo ./scripts/setup-kiosk.sh              # install / re-run safely
#   sudo ./scripts/setup-kiosk.sh --remove     # put the box back
#   sudo ./scripts/setup-kiosk.sh --status     # what is installed right now
#   sudo ./scripts/setup-kiosk.sh --check-screen  # is the picture the Pi sends sane?
#   sudo ./scripts/setup-kiosk.sh --cycle      # re-handshake the TV at the kiosk mode
#
# The steps used to live in LOCAL_STACK.md as a list of commands, and every one
# of them has been missed by hand at least once: the session wrapper (which pins
# the output mode) is easy to forget, a running `getty@tty1` fights cage for the
# VT, and the headless user unit must be off or two instances fight over the
# gateway. This does them in order and then CHECKS the result, because a kiosk
# that half-installed looks exactly like a kiosk that works until you look at
# the screen.
#
# --check-screen exists because a streaked TV is NOT diagnosable from a
# screenshot (see the wrapper's header): it captures the compositor's buffer
# (`grim`) and the KMS scanout (`ffmpeg -f kmsgrab`) and compares them. Two
# matching, non-blank frames mean the Pi is sending a correct picture and the
# panel/cable is the suspect — which is exactly the case that cost a day when
# the streaks were first blamed on WebKitGTK. --cycle is the fix for that case,
# re-run on demand (a TV can latch a bad signal again after an input change).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
UNIT_DST=/etc/systemd/system/thedorey-kiosk.service
WRAPPER_DST=/usr/local/bin/thedorey-kiosk-session
RUNNER_DST=/usr/local/bin/thedorey-kiosk-run
BROWSER_DST=/usr/local/bin/thedorey-kiosk-browser
BLANK_DST=/usr/local/bin/thedorey-kiosk-blank
AUDIO_DST=/usr/local/bin/thedorey-kiosk-audio
BLANK_UNIT_DST=/etc/systemd/system/thedorey-kiosk-blank.service
LOGIND_DST=/etc/systemd/logind.conf.d/10-thedorey-kiosk.conf
UNIT=thedorey-kiosk
BLANK_UNIT=thedorey-kiosk-blank
USER_UNIT=thedorey-headless
# Which client paints the screen. `native` is the app's own webview (one
# process, the measured 60p path); `browser` is the LAN gateway in Chromium,
# which needs thedorey-headless running as the engine INSTEAD of switching it
# off — the two shapes are mutually exclusive, so this decides step 4 as well.
CLIENT="${THEDOREY_KIOSK_CLIENT:-native}"
PORT="${THEDOREY_LAN_PORT:-8780}"

MODE=install
for arg in "$@"; do
    case "$arg" in
        --remove) MODE=remove ;;
        --status) MODE=status ;;
        --check-screen) MODE=check ;;
        --cycle) MODE=cycle ;;
        -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
    esac
done

say() { printf '%s\n' "$*"; }
# The user whose session the app runs in: the kiosk unit runs as $SUDO_USER,
# and their user manager owns the unit that must be switched off.
OWNER="${SUDO_USER:-$(id -un)}"
as_owner() { runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$OWNER")" "$@" 2>/dev/null || true; }

need_root() {
    if [ "$(id -u)" -ne 0 ]; then
        echo "run this with sudo (it installs a unit and masks a getty)" >&2
        exit 2
    fi
}

lan_url() {
    ip=$(hostname -I 2>/dev/null | awk '{print $1}')
    [ -n "${ip:-}" ] && printf 'http://%s:%s/' "$ip" "$PORT" || printf 'http://<this-box>:%s/' "$PORT"
}

# --- can the launcher open the microphone? ----------------------------------
# A browser kiosk is a Chromium PAGE, and a page's first getUserMedia() lands
# behind a permission BUBBLE that nothing on a TV can answer — the assistant
# then never hears a wake word, which reads exactly like a broken mic (bench
# 2026-11-11: a USB webcam plugged into media-box, and "Hey Dorey" did nothing).
# The launcher grants capture up front with
# --use-fake-ui-for-media-stream, which AUTO-ACCEPTS the prompt and still uses
# the REAL device (`--use-fake-device-for-media-stream` would substitute a
# synthetic one, which is a different thing and would break the assistant).
# A kiosk that lost the flag looks identical to a kiosk that cannot hear, so
# install VERIFIES it and --status reports it.
MIC_FLAG=--use-fake-ui-for-media-stream
# 0 = the installed launcher grants the mic; 1 = it does not; 2 = no launcher.
mic_grant() {
    [ -x "$BROWSER_DST" ] || return 2
    grep -q -- "$MIC_FLAG" "$BROWSER_DST"
}
# The sentence --status prints, for whichever client the UNIT runs.
mic_status_text() {
    case "$1" in
        browser)
            if mic_grant; then
                printf 'granted by the kiosk launcher (%s)' "$MIC_FLAG"
            elif [ -x "$BROWSER_DST" ]; then
                printf 'NOT granted — Chromium holds the assistant behind a permission bubble nobody can press (re-run this script)'
            else
                printf 'unknown — %s is missing' "$BROWSER_DST"
            fi ;;
        *)
            printf 'native — the app\x27s own webview, so there is no browser prompt' ;;
    esac
}

# --- talking to the running compositor --------------------------------------
# wlr-randr/grim need the session's Wayland socket. Root has neither
# XDG_RUNTIME_DIR nor WAYLAND_DISPLAY for that session, so every call goes
# through runuser with the OWNER's runtime dir and the socket cage created.
OWNER_UID=$(id -u "$OWNER")
# `find` EXITS NON-ZERO when it cannot descend into a subdirectory (the
# /run/user/<uid>/doc fuse mount is not readable, even by root), and under
# `pipefail` that empties the whole substitution — the check then said "no
# Wayland session" on a box with a perfectly good one. Hence `|| true` INSIDE.
WAYLAND_SOCK=$(
    { find "/run/user/$OWNER_UID" -maxdepth 1 -name 'wayland-*' ! -name '*.lock' \
        2>/dev/null || true; } | head -1 | xargs -r basename
)
KIOSK_MODE="${THEDOREY_KIOSK_MODE:-1920x1080}"

have_compositor() {
    [ -n "${WAYLAND_SOCK:-}" ] && [ -S "/run/user/$OWNER_UID/$WAYLAND_SOCK" ] \
        && command -v wlr-randr >/dev/null 2>&1
}

# Run a compositor tool as the session owner, in that session.
as_session() {
    runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$OWNER_UID" \
        WAYLAND_DISPLAY="$WAYLAND_SOCK" "$@"
}

# The output cage is driving: the first one reporting a CURRENT mode.
kiosk_output() {
    as_session wlr-randr 2>/dev/null \
        | awk '/^[^ ]/ {name=$1} /current/ && name {print name; exit}'
}

cycle_output() {
    if ! have_compositor; then
        echo "no Wayland session to talk to (is $UNIT running? cage owns the socket)" >&2
        return 1
    fi
    local output
    output=$(kiosk_output)
    if [ -z "$output" ]; then
        echo "the compositor reports no output driving a mode" >&2
        return 1
    fi
    # off -> mode -> on, in that order: wlr-randr refuses --mode on a disabled
    # output, and the sink must see the new timing with nothing already latched
    # to the old one. This is the same cycle the session wrapper runs at boot.
    as_session wlr-randr --output "$output" --off >/dev/null
    sleep 1
    as_session wlr-randr --output "$output" --mode "$KIOSK_MODE" >/dev/null 2>&1 || true
    sleep 1
    as_session wlr-randr --output "$output" --on >/dev/null 2>&1 || true
    sleep 1
    say "cycled $output off/on at $KIOSK_MODE — the TV should have re-locked"
}

# Is the picture the Pi SENDS sane? Compares the two frames that matter.
screen_check() {
    if ! have_compositor; then
        echo "no Wayland session to capture (is $UNIT running?)" >&2
        return 1
    fi
    command -v grim >/dev/null 2>&1 || { echo "grim is missing: apt install grim" >&2; return 1; }
    command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is missing: apt install ffmpeg" >&2; return 1; }

    # Separate `local` lines on purpose: bash expands ALL of a `local` line's
    # words before it assigns any of them, so `local a=1 b=$a/x` dies under
    # `set -u` with "a: unbound variable".
    local dir=/var/tmp/thedorey-kiosk-check
    local compositor=$dir/compositor.png
    local scanout=$dir/scanout.png
    rm -rf "$dir"
    mkdir -p "$dir"
    chown "$OWNER" "$dir"

    say "== what the compositor drew =="
    if ! as_session grim -t png "$compositor"; then
        echo "grim could not capture the compositor's buffer" >&2
        return 1
    fi
    say "== what the KMS scanout holds =="
    # CAP_SYS_ADMIN: kmsgrab reads the DRM framebuffer, which is why this whole
    # check runs as root. hwdownload is required — the raw frame is a GPU object.
    #
    # The download format is the FRAMEBUFFER's own, and the two kinds of box
    # disagree about it: an x86/i915 scanout is BGR0, while the Pi's vc4 frame
    # is ABGR8888 and refuses bgr0 with "Invalid output format bgr0 for hwframe
    # download" (bench 2026-10-30). Asking only for bgr0 made this check report
    # "kmsgrab could not read the scanout (needs root and a vc4/DRM card)" on a
    # Pi whose scanout read fine as rgba — i.e. the one check that separates a
    # bad RENDER from a bad CABLE was switched off exactly where it was needed.
    # Try the plausible formats and keep the first that writes a frame.
    local scanout_fmt=""
    for fmt in bgr0 rgba rgb0 argb; do
        rm -f "$scanout"
        # Keep ffmpeg's own words: its template line names the framebuffer's
        # FORMAT and MODIFIER, and a tiled modifier is the one case no format
        # can download (see the failure branch below).
        if ffmpeg -hide_banner -nostdin -loglevel info -f kmsgrab -i - \
                -frames:v 1 -vf "hwdownload,format=$fmt" -y "$scanout" \
                2>"$dir/kmsgrab-$fmt.log" \
            && [ -s "$scanout" ]; then
            scanout_fmt=$fmt
            break
        fi
    done
    if [ -z "$scanout_fmt" ]; then
        # NOT every box can be compared, and the difference matters. i915 hands
        # over a TILED framebuffer (modifier != 0) and hwdownload can only
        # linearise an untiled one, so every format fails with "Invalid
        # argument" while the kiosk is perfectly healthy. The message used to
        # say "needs root and a DRM card", which sends the reader hunting a
        # permission problem that does not exist (bench 2026-11-11, media-box:
        # format 34325258 / XR24, modifier 100000000000004). Report the
        # framebuffer as the card describes it, then answer the one question
        # the compositor's own frame can still answer.
        local tpl=""
        local fbname=""
        tpl=$(cat "$dir"/kmsgrab-*.log 2>/dev/null \
            | sed -n 's/.*Template framebuffer is [0-9]*: \([0-9]*x[0-9]*\) format \([0-9]*\) modifier \([0-9a-f]*\).*/\1 \2 \3/p' \
            | head -1)
        if [ -n "$tpl" ]; then
            # shellcheck disable=SC2086
            set -- $tpl
            case "${2:-}" in
                875713112) fbname="XR24" ;;
                875713089) fbname="AR24" ;;
            esac
            say "scanout:    ${1:-?} format ${2:-?}${fbname:+ ($fbname)} modifier ${3:-?}"
            if [ "${3:-0}" != 0 ]; then
                say "            TILED framebuffer — hwdownload can only linearise an untiled"
                say "            one, so the scanout cannot be read back on this card at all."
            fi
        else
            say "scanout:    kmsgrab produced no frame (no DRM card reported, or not root)"
        fi
        local cflat
        cflat=$(ffmpeg -hide_banner -nostdin -loglevel error -i "$compositor" \
            -vf 'signalstats,metadata=print:file=-' -frames:v 1 -f null - 2>/dev/null \
            | awk -F= '/YMIN/ {min=$2} /YMAX/ {max=$2} END {if (min != "" && min == max) print "flat"; else print "content"}')
        say "compositor: $(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$compositor" 2>/dev/null) $cflat"
        say ""
        if [ "$cflat" = flat ]; then
            say "VERDICT: the compositor's frame is a single flat colour — nothing is being"
            say "         drawn. Check the app and restart $UNIT."
            return 1
        fi
        say "VERDICT: the compositor IS drawing content, but this card's scanout cannot be"
        say "         read back, so the picture cannot be compared here. Compare the TV"
        say "         against http://127.0.0.1:$PORT/ by eye before blaming the cable."
        return 0
    fi

    local size_a size_b
    size_a=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height \
        -of csv=p=0:s=x "$compositor")
    size_b=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height \
        -of csv=p=0:s=x "$scanout")
    say "compositor: $size_a  scanout: $size_b"

    # A flat frame is not a picture: YMIN == YMAX means one solid colour, which
    # is what a wedged or blank webview looks like. Cheap, and it separates
    # "nothing is being drawn" from "the wire is wrong".
    local flat
    flat=$(ffmpeg -hide_banner -nostdin -loglevel error -i "$scanout" \
        -vf 'signalstats,metadata=print:file=-' -frames:v 1 -f null - 2>/dev/null \
        | awk -F= '/YMIN/ {min=$2} /YMAX/ {max=$2} END {if (min !="" && min == max) print "flat"; else print "content"}')

    local score
    score=$(
        ffmpeg -hide_banner -nostdin -loglevel info -i "$compositor" -i "$scanout" \
            -lavfi '[0:v]format=rgb24[x];[1:v]format=rgb24[y];[x][y]ssim' -f null - 2>&1 \
        | sed -n 's/.*All:\([0-9.]*\).*/\1/p' | tail -1
    )
    score=${score:-0}

    say ""
    say "ssim:       $score (1.0 = the scanout is exactly what the compositor drew)"
    say "frames:     $flat"
    say "mode:       $KIOSK_MODE pinned; $(grep -E 'kiosk: .*(cycled|could not cycle)' /var/log/"$UNIT".log 2>/dev/null | tail -1 | sed 's/^kiosk: //' || echo 'no handshake in the log')"
    say "captures:   $dir/{compositor,scanout}.png (scanout via kmsgrab, $scanout_fmt)"
    say ""
    if [ "$flat" = flat ]; then
        say "VERDICT: the scanout is a single flat colour — nothing is being drawn."
        say "         Check the app (curl -fsS http://127.0.0.1:$PORT/) and restart $UNIT."
        return 1
    fi
    if awk -v s="$score" 'BEGIN { exit !(s >= 0.98) }'; then
        say "VERDICT: the frames the Pi sends are correct, so a streaky screen is the"
        say "         SINK or the cable, not the render. Fix it with: sudo $0 --cycle"
        say "         (and check the TV input / HDMI cable if that does not hold)."
        return 0
    fi
    if awk -v s="$score" 'BEGIN { exit !(s >= 0.90) }'; then
        say "VERDICT: close but not identical — likely a partial frame mid-composite."
        say "         Re-run this check; if it stays low, keep both PNGs for a report."
        return 1
    fi
    say "VERDICT: the scanout does NOT match what the compositor drew — this IS a"
    say "         render/scanout fault (sizes above show whether the raster differs)."
    say "         Keep $dir and open a defect with both images."
    return 1
}

# --- what the screen costs ---------------------------------------------------
# The kiosk's process tree, so the answer to "I see three or four chromium
# processes" is a number instead of a shrug: Chromium is multiprocess BY
# DESIGN (a browser process, a zygote pair, a GPU process, one utility per
# service, a renderer per frame), and this box's kiosk is ONE browser.
#
# The tree is walked from the unit's MainPID because its CGROUP IS EMPTY: the
# unit runs with PAMName=login, so the session's processes land in the owner's
# session scope, and Chromium moves itself again into app-org.chromium…scope
# (bench 2026-10-30: `cat /sys/fs/cgroup/system.slice/thedorey-kiosk.service/
# cgroup.procs` printed nothing while the browser was painting the TV). Parent
# links are the one thing that still describes the kiosk.
kiosk_pids() {
    local main
    main=$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null || true)
    [ -n "${main:-}" ] && [ "$main" -gt 0 ] || return 0
    ps -eo pid=,ppid= | awk -v root="$main" '
        { kids[$2] = kids[$2] " " $1 }
        END {
            n = 1; list[1] = root;
            for (i = 1; i <= n; i++) {
                split(kids[list[i]], c, " ");
                for (j in c) if (c[j] != "") { n++; list[n] = c[j] }
            }
            for (i = 1; i <= n; i++) print list[i]
        }'
}

# plural <n> <word> → sets PLURAL ("1 GPU", "2 GPUs", "3 utilities").
# Assigns rather than printing so `set -e` has no failing substitution to trip
# over.
plural() {
    local word="$2"
    if [ "$1" -ne 1 ]; then
        case "$word" in
            utility) word=utilities ;;
            *) word="${word}s" ;;
        esac
    fi
    PLURAL="$1 $word"
}

# "9 processes — 1029 MB RSS — 1 browser + 2 renderers + 1 GPU …". RSS is
# summed over the unit's processes, which counts a shared page once per
# process: an upper bound, and the only cheap number that is not a guess.
kiosk_usage() {
    local pid cmd total=0 rss_pages=0 browser=0 renderer=0 gpu=0 zygote=0 util=0
    local crash=0 compositor=0 other=0 parts=""
    for pid in $(kiosk_pids); do
        total=$((total + 1))
        rss_pages=$((rss_pages + $(awk '{print $2}' "/proc/$pid/statm" 2>/dev/null || echo 0)))
        cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
        case "$cmd" in
            *--type=renderer*) renderer=$((renderer + 1)) ;;
            *--type=gpu-process*) gpu=$((gpu + 1)) ;;
            *--type=zygote*) zygote=$((zygote + 1)) ;;
            *--type=utility*) util=$((util + 1)) ;;
            *chrome_crashpad_handler*) crash=$((crash + 1)) ;;
            */chromium\ *|*/chromium) browser=$((browser + 1)) ;;
            */cage*) compositor=$((compositor + 1)) ;;
            *) other=$((other + 1)) ;;
        esac
    done
    local mb=$((rss_pages / 256))
    if [ "$total" -eq 0 ]; then
        say "processes:  none — the kiosk unit is not running"
        return 0
    fi
    say "processes:  $total in the kiosk tree — ${mb} MB RSS summed (upper bound: shared pages count once per process)"
    # The browser's own shape, which is the part people mistake for a leak.
    # cage, the runner shell and PAM's helpers are in the count above but not
    # here: a shape line that pads itself with tty plumbing explains nothing.
    for pair in "browser:$browser" "renderer:$renderer" "GPU:$gpu" "zygote:$zygote" \
                "utility:$util" "crashpad:$crash"; do
        [ "${pair#*:}" -gt 0 ] || continue
        plural "${pair#*:}" "${pair%%:*}"
        parts="${parts}${parts:+ + }$PLURAL"
    done
    say "browser:    ${parts:-no Chromium (the native client paints in the app itself)}"
}

status() {
    # `systemctl is-enabled` also EXITS non-zero for masked/disabled units while
    # still printing the word, so take its output and never its status.
    say "unit:       $(systemctl is-enabled "$UNIT" 2>/dev/null | head -1 || true) / $(systemctl is-active "$UNIT" 2>/dev/null || true)"
    say "runner:     $([ -x "$RUNNER_DST" ] && echo installed || echo missing)"
    # The INSTALLED unit is the truth about which client actually runs (a
    # standalone `--status` does not carry THEDOREY_KIOSK_CLIENT), which is
    # exactly the drift that hid a browser kiosk starting the native one.
    # `|| true` INSIDE the substitution: a box with no kiosk unit has no such
    # file, `sed` exits 2, and under `set -e` a bare assignment aborts the whole
    # status report between `runner:` and `client:` (bench 2026-11-22: --status
    # exited 2 on an uninstalled box and printed only two lines).
    CLIENT_NOW="$(sed -n 's/^Environment=THEDOREY_KIOSK_CLIENT=//p' "$UNIT_DST" 2>/dev/null | head -1 || true)"
    CLIENT_NOW="${CLIENT_NOW:-native}"
    if [ "$CLIENT_NOW" = browser ]; then
        say "client:     browser (Chromium on the gateway; helper $([ -x "$BROWSER_DST" ] && echo installed || echo missing); engine = the $USER_UNIT user unit)"
    else
        say "client:     native (the app's own webview; needs /usr/bin/thedorey $([ -x /usr/bin/thedorey ] && echo present || echo MISSING))"
    fi
    say "microphone: $(mic_status_text "$CLIENT_NOW")"
    say "wrapper:    $([ -x "$WRAPPER_DST" ] && echo installed || echo missing)"
    # Whether the box can actually be HEARD, not only whether the helper is
    # installed: a muted sink (or one at 0%) reads as "no sound" with every
    # profile and level looking healthy, and a missing server reads as a driver
    # bug. The helper is asked as the session OWNER, because `pactl` has to talk
    # to that user's server, not root's.
    if [ -x "$AUDIO_DST" ]; then
        audio_report="$(as_owner "$AUDIO_DST" --status 2>/dev/null || true)"
        audio_state="$(printf '%s\n' "$audio_report" | sed -n 's/^kiosk-audio: state: //p' | tail -1)"
        audio_server="$(printf '%s\n' "$audio_report" | sed -n 's/^kiosk-audio: server: //p' | tail -1)"
        case "${audio_state:-}" in
            audible) audio_state="audible (server: ${audio_server:-unknown})" ;;
            silent) audio_state="SILENT — the session will unmute a muted mixer, not a missing server" ;;
            "") audio_state="unknown — could not ask $AUDIO_DST" ;;
        esac
        say "audio:      $audio_state"
    else
        say "audio:      helper missing — re-run sudo $0 (a muted box cannot unmute itself)"
    fi
    say "power key:  $(systemctl is-enabled "$BLANK_UNIT" 2>/dev/null | head -1 || true) / $(systemctl is-active "$BLANK_UNIT" 2>/dev/null || true)"
    say "logind:     $([ -f "$LOGIND_DST" ] && echo 'power/suspend keys ignored' || echo 'default (the remote powers the box OFF)')"
    say "getty@tty1: $(systemctl is-enabled getty@tty1.service 2>/dev/null | head -1 || true) / $(systemctl is-active getty@tty1.service 2>/dev/null || true)"
    say "user unit:  $(runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$OWNER")" \
        systemctl --user is-enabled "$USER_UNIT" 2>/dev/null | head -1 || true)"
    say "gateway:    $(curl -fsS -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" 2>/dev/null || echo 'no answer')"
    kiosk_usage
    if [ -f /var/log/"$UNIT".log ]; then
        say "renderer:   $(grep -E 'webview renderer' /var/log/"$UNIT".log | tail -1 | sed 's/^.*\[app\] //' || true)"
        say "mode:       $(grep -E 'kiosk: .* output' /var/log/"$UNIT".log | tail -1 | sed 's/^kiosk: //' || true)"
        # The handshake line is the one that answers "the screen is streaked":
        # without the off/on cycle a 4K TV can display an un-locked signal while
        # every frame the Pi renders is perfect (see the wrapper's header).
        say "handshake:  $(grep -E 'kiosk: .*(cycled|could not cycle|pinned to|refused mode)' /var/log/"$UNIT".log | tail -1 | sed 's/^kiosk: //' || true)"
    fi
    say "screen:     $(lan_url)"
    say "picture:    sudo $0 --check-screen   (compares the drawn frame with the scanout)"
}

need_root

if [ "$MODE" = status ]; then
    status
    exit 0
fi

if [ "$MODE" = check ]; then
    screen_check
    exit $?
fi

if [ "$MODE" = cycle ]; then
    cycle_output
    exit $?
fi

if [ "$MODE" = remove ]; then
    say "== removing the kiosk display =="
    systemctl disable --now "$UNIT" 2>/dev/null || true
    systemctl unmask getty@tty1.service 2>/dev/null || true
    systemctl enable --now getty@tty1.service 2>/dev/null || true
    systemctl disable --now "$BLANK_UNIT" 2>/dev/null || true
    rm -f "$UNIT_DST" "$WRAPPER_DST" "$RUNNER_DST" "$BROWSER_DST" "$AUDIO_DST" \
        "$BLANK_UNIT_DST" "$BLANK_DST" "$LOGIND_DST"
    systemctl daemon-reload
    # logind only re-reads its drop-ins on restart (or reboot): until then the
    # power button stays ignored, which is the safe direction to leave it.
    # The headless user unit is the normal way a box runs the app.
    as_owner systemctl --user enable --now "$USER_UNIT"
    say "== done: $USER_UNIT is back on, getty@tty1 is reachable, the kiosk unit is gone =="
    status
    exit 0
fi

# A native kiosk IS the desktop binary; a server-only install (`the-dorey-server`)
# has no such file and no webview, so refuse BEFORE the script switches the
# headless engine off for the native shape — that combination paints nothing,
# and the failure would only show up as a black TV after a reboot.
if [ "$CLIENT" = native ] && [ ! -x /usr/bin/thedorey ]; then
    echo "This box has no /usr/bin/thedorey (the desktop shell) — a NATIVE kiosk would paint nothing." >&2
    echo "Install the desktop package, or run this as the browser client:" >&2
    echo "  sudo THEDOREY_KIOSK_CLIENT=browser $0" >&2
    exit 1
fi

say "== installing the kiosk display for user $OWNER =="

# --- 1. the compositor, and the tool that pins the mode ----------------------
# wlr-randr is not optional: cage has NO mode option, so without it a 4K TV
# (which advertises 4K as preferred) is the only resolution available. grim is
# what --check-screen captures the compositor with (apt has it on Pi OS).
# The browser client additionally needs a browser — Debian, Pi OS and Ubuntu
# disagree on the package name, so try the ones that exist and point at the
# package if none is installable.
BROWSER_PKG=""
if [ "$CLIENT" = browser ]; then
    if command -v chromium >/dev/null 2>&1 || command -v chromium-browser >/dev/null 2>&1 \
        || command -v google-chrome >/dev/null 2>&1; then
        BROWSER_PKG=installed
    elif apt-cache show chromium >/dev/null 2>&1; then
        BROWSER_PKG=chromium
    elif apt-cache show chromium-browser >/dev/null 2>&1; then
        BROWSER_PKG=chromium-browser
    else
        echo "THEDOREY_KIOSK_CLIENT=browser needs Chromium, and apt has no chromium/chromium-browser here." >&2
        echo "Install a Chromium build (or a Chrome .deb) and re-run, or leave the client at native." >&2
        exit 1
    fi
fi
BROWSER_ARG=""
if [ "$CLIENT" = browser ] && [ "$BROWSER_PKG" != installed ]; then
    BROWSER_ARG=$BROWSER_PKG
fi
if ! command -v cage >/dev/null 2>&1 || ! command -v wlr-randr >/dev/null 2>&1 \
    || ! command -v grim >/dev/null 2>&1 || [ -n "$BROWSER_ARG" ]; then
    say "[1/6] installing cage + wlr-randr + grim${BROWSER_ARG:+ + $BROWSER_ARG}"
    if command -v apt-get >/dev/null 2>&1; then
        DEBIAN_FRONTEND=noninteractive apt-get install -y cage wlr-randr grim $BROWSER_ARG
    else
        echo "install cage, wlr-randr and grim with this box's package manager" >&2
        exit 1
    fi
else
    say "[1/6] cage, wlr-randr and grim${BROWSER_PKG:+ and chromium} already installed"
fi

# --- 2. the session wrapper (pins the output mode, then runs the app) -------
CLIENT_DST=""
[ "$CLIENT" = browser ] && CLIENT_DST=" + $BROWSER_DST"
say "[2/6] installing $WRAPPER_DST + $RUNNER_DST$CLIENT_DST + $AUDIO_DST"
install -m 0755 "$HERE/thedorey-kiosk-session" "$WRAPPER_DST"
# The audio helper the session runs before the app: a kiosk that boots muted is
# "sound doesn't work" with every level on the box looking healthy.
install -m 0755 "$HERE/thedorey-kiosk-audio" "$AUDIO_DST"
# The unit's ExecStart: cage with wlroots' [INFO] startup chatter filtered out
# (it refilled the log on every restart; WARNING/ERROR still land in it).
install -m 0755 "$HERE/thedorey-kiosk-run" "$RUNNER_DST"
# The browser client, only when that is the chosen shape: it is a client of the
# gateway, so a native kiosk has no use for it (and an installed-but-unused
# helper is one more thing to wonder about while reading --status).
if [ "$CLIENT" = browser ]; then
    install -m 0755 "$HERE/thedorey-kiosk-browser" "$BROWSER_DST"
else
    rm -f "$BROWSER_DST"
fi

# --- 3. the unit ------------------------------------------------------------
say "[3/6] installing $UNIT_DST (client: $CLIENT)"
install -m 0644 "$HERE/thedorey-kiosk.service" "$UNIT_DST"
# WHICH client the unit paints with lives in the UNIT, not in the shell that
# ran this script: thedorey-kiosk-run reads THEDOREY_KIOSK_CLIENT when it starts
# and defaults to native. Installing the browser helper alone left the unit
# starting the NATIVE client — which needs /usr/bin/thedorey, a binary a
# server-only install (`the-dorey-server`) never provides, so the kiosk died on
# "not found" while --status happily said "browser". Write the choice in, and
# clear it when the box goes back to native.
if [ "$CLIENT" = browser ]; then
    sed -i '/^Environment=THEDOREY_KIOSK_CLIENT=/d' "$UNIT_DST"
    sed -i 's#^Environment=THEDOREY_KIOSK=1$#Environment=THEDOREY_KIOSK=1\nEnvironment=THEDOREY_KIOSK_CLIENT=browser#' "$UNIT_DST"
    grep -q '^Environment=THEDOREY_KIOSK_CLIENT=browser$' "$UNIT_DST" \
        || { echo "could not record the browser client in $UNIT_DST" >&2; exit 1; }
else
    sed -i '/^Environment=THEDOREY_KIOSK_CLIENT=/d' "$UNIT_DST"
fi

# --- 3b. the remote's POWER button must not stop the box ---------------------
# logind's default is HandlePowerKey=poweroff, and a TV remote sends KEY_POWER:
# one press ended the evening and nothing scheduled recorded (bench 2026-10-30).
# The key is ignored here and thedorey-kiosk-blank watches the input devices
# instead, so the picture goes away while the app, the tuner and every recording
# keep running. Both halves are needed — either alone is a half-answer.
say "[3b/6] installing $BLANK_DST + $LOGIND_DST (power = screen off, not poweroff)"
# `logind.conf.d/` does not exist on a stock bookworm/trixie box, and
# `install` into a missing directory fails — which, under `set -e`, aborted
# the whole install at step 3b and left the kiosk unit installed but neither
# enabled nor started (bench 2026-11-11). The directory comes FIRST.
mkdir -p "$(dirname "$LOGIND_DST")"
install -m 0644 "$HERE/thedorey-kiosk-logind.conf" "$LOGIND_DST.tmp"
mv "$LOGIND_DST.tmp" "$LOGIND_DST"
install -m 0755 "$HERE/thedorey-kiosk-blank.py" "$BLANK_DST"
# The unit ships with the bench box's user baked in (User=derek,
# XDG_RUNTIME_DIR=/run/user/1000); rewrite both for THIS box's owner, since a
# watcher that cannot open the Wayland socket cannot blank anything.
sed -e "s/^User=.*/User=$OWNER/" \
    -e "s#XDG_RUNTIME_DIR=/run/user/[0-9]*#XDG_RUNTIME_DIR=/run/user/$OWNER_UID#" \
    "$HERE/thedorey-kiosk-blank.service" > "$BLANK_UNIT_DST"
chmod 0644 "$BLANK_UNIT_DST"
systemctl enable "$BLANK_UNIT" >/dev/null 2>&1 || true
# The watcher reads the input devices DIRECTLY (it parses struct input_event), and
# /dev/input/event* is root:input — so an owner outside `input` starts, cannot
# open one, and exits 1 into `Restart=always`: bench 2026-11-30 found the unit at
# restart counter 282 with `[blank] no readable /dev/input/event*`. The group is
# re-read when the unit starts, so a restart (step 5) is enough for it to take.
if ! id -nG "$OWNER" | tr ' ' '\n' | grep -qx input; then
    if usermod -aG input "$OWNER"; then
        say "   added $OWNER to the 'input' group (the power-key watcher needs it)"
    else
        say "   WARN: could not add $OWNER to 'input' — the power button will not blank the screen"
    fi
fi
systemctl daemon-reload

# --- 4. one app instance, and tty1 is cage's --------------------------------
# A running getty on the same VT SIGHUPs the unit's ExecStartPre and cage dies
# within seconds; two app instances fight over the LAN gateway.
#
# ONE app instance EITHER WAY, but which one differs by client: the native
# kiosk IS the app (so the headless unit must be off), while the browser kiosk
# is a client OF it (so the headless unit must be on — it owns the tuners, the
# DVR and the gateway the browser paints).
systemctl stop "getty@tty1.service" 2>/dev/null || true
systemctl mask "getty@tty1.service" >/dev/null 2>&1 || true
if [ "$CLIENT" = browser ]; then
    say "[4/6] freeing tty1 and switching the headless unit ON (it is the engine)"
    as_owner systemctl --user enable --now "$USER_UNIT"
else
    say "[4/6] freeing tty1 and switching the headless unit off"
    as_owner systemctl --user disable --now "$USER_UNIT"
fi

# --- 5. start it and prove it works -----------------------------------------
say "[5/6] starting $UNIT"
systemctl enable "$UNIT" >/dev/null 2>&1 || true
# `enable --now` does NOT touch an already-running unit, so a re-run would keep
# the previous wrapper/unit in memory and look identical in the log — restart.
systemctl restart "$UNIT"
systemctl restart "$BLANK_UNIT" 2>/dev/null || true

for _ in $(seq 1 30); do
    if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; then
        break
    fi
    sleep 2
done

say ""
status
say ""
if ! systemctl is-active --quiet "$UNIT"; then
    echo "the kiosk unit is NOT running — last log lines:" >&2
    tail -n 25 /var/log/"$UNIT".log 2>/dev/null >&2 || journalctl -u "$UNIT" -n 25 --no-pager >&2
    exit 1
fi
if ! curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; then
    echo "the app is up but the LAN gateway on :$PORT did not answer" >&2
    tail -n 25 /var/log/"$UNIT".log 2>/dev/null >&2 || true
    exit 1
fi
# The same LAST check the unit gets: the launcher is only useful if it grants the
# microphone, and installing it without the flag is precisely the state that
# reads as "the assistant stopped hearing" weeks later.
if [ "$CLIENT" = browser ]; then
    if ! mic_grant; then
        echo "$BROWSER_DST does not grant the microphone ($MIC_FLAG is missing)." >&2
        echo "A browser kiosk cannot answer Chromium's permission bubble, so the assistant" >&2
        echo "would never wake. Reinstall the launcher from $HERE/thedorey-kiosk-browser." >&2
        exit 1
    fi
    say "Assistant mic: granted by the launcher ($MIC_FLAG) — say “Hey Dorey”."
fi

say "Kiosk is live: $(lan_url) is on the TV, and $(lan_url)remote is the phone remote."
