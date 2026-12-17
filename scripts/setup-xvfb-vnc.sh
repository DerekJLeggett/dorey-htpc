#!/usr/bin/env bash
# A VIRTUAL DESKTOP on a box that has no desktop of its own.
#
# `thedorey-server` has no webview, and a kiosk box's tty1 belongs to cage (a
# Wayland compositor, not an X server), so there is nowhere to open a GUI app on
# such a machine — and nothing to look at if there were. This installs an X
# server that is on no screen at all (Xvfb), a window manager on it, and x11vnc
# beside them, so a VNC client on the LAN gets a real desktop.
#
# It is ADDITIVE: nothing here touches the kiosk units, the LAN gateway, the DVR
# or the app. Removing it is `--remove`.
#
#   sudo ./scripts/setup-xvfb-vnc.sh            # install + start
#   sudo ./scripts/setup-xvfb-vnc.sh --status   # what is installed and running
#   sudo ./scripts/setup-xvfb-vnc.sh --remove   # stop + disable (keeps packages)
#
# Knobs: THEDOREY_VNC_DISPLAY (default :0), THEDOREY_VNC_GEOMETRY
# (1920x1080x24), THEDOREY_VNC_PORT (5900), THEDOREY_VNC_LISTEN (0.0.0.0; set
# 127.0.0.1 for a tunnel-only desktop), THEDOREY_VNC_VIEWER (1 = open the app on
# this desktop too; 0 = an empty desktop).
#
# TWO servers, because they answer two different questions. Port 5900 is a
# DESKTOP: an Xvfb display with a window manager, where you can open a GUI tool
# on a box whose own screen belongs to the kiosk. Port 5901 is the KIOSK ITSELF:
# `wayvnc` attaches to cage's Wayland socket on tty1 and mirrors the screen the
# TV is showing — the browser, the page, whatever is playing on it. X cannot see
# a Wayland surface (which is why 5900 alone looks like an empty desktop and
# used to read as "the kiosk browser is missing"), so the mirror cannot be
# done by x11vnc at all.
#
# The password lives in /etc/thedorey-vnc/passwd (0600, root) and is printed
# ONCE on the first install. `x11vnc -storepasswd` rewrites it.
set -euo pipefail

DISPLAY_NUM="${THEDOREY_VNC_DISPLAY:-:0}"
GEOMETRY="${THEDOREY_VNC_GEOMETRY:-1920x1080x24}"
PORT="${THEDOREY_VNC_PORT:-5900}"
LISTEN="${THEDOREY_VNC_LISTEN:-0.0.0.0}"
KIOSK_PORT="${THEDOREY_VNC_KIOSK_PORT:-5901}"
KIOSK_LISTEN="${THEDOREY_VNC_KIOSK_LISTEN:-$LISTEN}"
MIRROR="${THEDOREY_VNC_KIOSK:-1}"
# Browser access: noVNC static files + websockify, one port per target, so a
# phone or a laptop needs no VNC client at all.
WEB="${THEDOREY_VNC_WEB:-1}"
WEB_PORT="${THEDOREY_VNC_WEB_PORT:-6080}"
WEB_DESKTOP_PORT="${THEDOREY_VNC_WEB_DESKTOP_PORT:-6081}"
NOVNC_DIR=/usr/share/novnc
CONF_DIR=/etc/thedorey-vnc
PASS_FILE="$CONF_DIR/passwd"
UNITS=(xvfb.service xvfb-wm.service xvfb-vnc.service wayvnc-kiosk.service)

need_root() {
    if [ "$(id -u)" -ne 0 ]; then
        echo "run this as root: sudo $0 ${*:-}" >&2
        exit 1
    fi
}

wm_path() {
    for wm in /usr/bin/openbox /usr/bin/twm /usr/bin/fluxbox; do
        [ -x "$wm" ] && { echo "$wm"; return 0; }
    done
    return 1
}

# The display the units actually use, asked of the installed unit — not of this
# shell's variable, which knows nothing about what was installed last time.
installed_display() {
    local found=''
    found="$(grep -m1 -o 'Xvfb :[0-9]\+' /etc/systemd/system/xvfb.service 2>/dev/null | grep -o ':[0-9]\+' || true)"
    echo "${found:-$DISPLAY_NUM}"
}

# Pick a display nothing else is using.
#
# On media-box, `:0` was held by pid 1505 — cage's own Xwayland, a LIVE X server on
# the kiosk's display — so Xvfb refuses to start ("Server is already active for
# display 0") and the first install came up `enabled / failed` with nothing on
# the port. The desktop therefore takes the first FREE display rather than
# insisting on a number, and a lock whose pid is GONE is cleared (a dead server
# blocks a display just as hard as a live one — this box had such a lock, dated
# two days earlier). An explicitly requested display that is busy is an error,
# never a silent move.
choose_display() {
    # A RE-INSTALL keeps the display it already installed. The running Xvfb holds
    # its own lock, so "the first free display" looked taken and moved a live
    # desktop from :1 to :2 (bench 2026-11-15) — every client's DISPLAY, the
    # bare `xterm` habit and any note naming the number all quietly broke.
    if [ -e /etc/systemd/system/xvfb.service ]; then
        local current own holder
        current="$(installed_display)"
        own="$(systemctl show -p MainPID --value xvfb.service 2>/dev/null || true)"
        holder="$(tr -dc '0-9' <"/tmp/.X${current#:}-lock" 2>/dev/null || true)"
        if [ -n "$own" ] && [ "$own" != 0 ] && [ "$holder" = "$own" ]; then
            DISPLAY_NUM="$current"
            return 0
        fi
    fi
    local explicit=0
    [ -n "${THEDOREY_VNC_DISPLAY:-}" ] && explicit=1
    local n lock sock holder
    for n in 0 1 2 3 4 5; do
        lock="/tmp/.X${n}-lock"
        sock="/tmp/.X11-unix/X${n}"
        if [ ! -e "$lock" ]; then
            DISPLAY_NUM=":$n"
            return 0
        fi
        holder="$(tr -dc '0-9' <"$lock" 2>/dev/null || true)"
        if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
            if [ "$explicit" = 1 ] && [ "$DISPLAY_NUM" = ":$n" ]; then
                echo "display :$n is held by pid $holder — set THEDOREY_VNC_DISPLAY=:1 to use another" >&2
                exit 1
            fi
            continue
        fi
        echo "clearing a stale display lock: $lock (pid ${holder:-?} is gone)"
        rm -f "$lock" "$sock"
        DISPLAY_NUM=":$n"
        return 0
    done
    echo "no free X display in :0-:5" >&2
    exit 1
}

status() {
    DISPLAY_NUM="$(installed_display)"
    echo "xvfb-vnc on $(hostname):"
    for bin in Xvfb x11vnc; do
        if command -v "$bin" >/dev/null 2>&1; then
            echo "  $bin: $(command -v "$bin")"
        else
            echo "  $bin: MISSING (apt-get install $([ "$bin" = x11vnc ] && echo x11vnc || echo xvfb))"
        fi
    done
    local wm
    wm="$(wm_path || true)"
    echo "  window manager: ${wm:-MISSING (apt-get install openbox)}"
    if [ -s "$PASS_FILE" ]; then
        echo "  password file: $PASS_FILE"
    else
        echo "  password file: none — VNC would refuse every client"
    fi
    for unit in "${UNITS[@]}"; do
        # One line each: `is-enabled` exits non-zero for `disabled` while still
        # PRINTING it, so a `|| echo` fallback used to append a second word and
        # the status page read `enabled / failed` beside a stray `inactive`.
        local en active
        en="$(systemctl is-enabled "$unit" 2>/dev/null | head -1)" || true
        active="$(systemctl is-active "$unit" 2>/dev/null | head -1)" || true
        printf '  %-18s %s / %s\n' "$unit" "${en:-not-found}" "${active:-inactive}"
    done
    local line
    line="$(ss -ltn 2>/dev/null | awk -v p=":$PORT" '$4 ~ p"$" {print $4; exit}')"
    if [ -n "$line" ]; then
        echo "  listening: $line (vnc://$(hostname):$PORT — the X desktop)"
    else
        echo "  listening: nothing on $PORT"
    fi
    if command -v websockify >/dev/null 2>&1 && [ -f "$NOVNC_DIR/vnc.html" ]; then
        echo "  in a browser: http://$(hostname):$WEB_PORT/vnc.html (the kiosk)" 
        echo "                http://$(hostname):$WEB_DESKTOP_PORT/vnc.html (the X desktop)"
    fi
    local mirror
    mirror="$(ss -ltn 2>/dev/null | awk -v p=":$KIOSK_PORT" '$4 ~ p"$" {print $4; exit}')"
    if [ -n "$mirror" ]; then
        echo "  kiosk mirror: $mirror (the kiosk's own screen; loopback only — a browser tab, or"
        echo "                ssh -L $KIOSK_PORT:127.0.0.1:$KIOSK_PORT $(hostname) for a native client)"
    else
        echo "  kiosk mirror: nothing on $KIOSK_PORT (wayvnc needs the kiosk running)"
    fi
    if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then
        echo "  display ${DISPLAY_NUM}: socket present"
    else
        echo "  display ${DISPLAY_NUM}: no socket"
    fi
}

remove() {
    for unit in "${UNITS[@]}"; do
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
        rm -f "/etc/systemd/system/$unit"
    done
    systemctl daemon-reload
    echo "removed: ${UNITS[*]} (packages and $CONF_DIR left in place)"
}

install_all() {
    export DEBIAN_FRONTEND=noninteractive
    local missing=()
    command -v Xvfb >/dev/null 2>&1 || missing+=(xvfb)
    command -v x11vnc >/dev/null 2>&1 || missing+=(x11vnc)
    # The kiosk MIRROR needs a wlroots-aware server: x11vnc cannot see a Wayland
    # surface, so this is the only thing that can show the TV's own screen.
    command -v wayvnc >/dev/null 2>&1 || missing+=(wayvnc)
    if [ "$WEB" != 0 ]; then
        command -v websockify >/dev/null 2>&1 || missing+=(websockify)
        [ -f "$NOVNC_DIR/vnc.html" ] || missing+=(novnc)
    fi
    ( wm_path >/dev/null 2>&1 ) || missing+=(openbox)
    command -v xterm >/dev/null 2>&1 || missing+=(xterm)
    if [ "${#missing[@]}" -gt 0 ]; then
        echo "installing: ${missing[*]}"
        apt-get update -qq
        # openbox is the smallest window manager that gives a right-click menu;
        # xterm is what that menu runs. Neither pulls a desktop environment.
        apt-get install -y --no-install-recommends "${missing[@]}" || {
            echo "apt could not install ${missing[*]}" >&2
            exit 1
        }
    fi
    local wm
    if ! wm="$(wm_path)"; then
        echo "no window manager available (tried openbox, twm, fluxbox)" >&2
        exit 1
    fi

    install -d -m 700 "$CONF_DIR"
    if [ ! -s "$PASS_FILE" ]; then
        local pass
        pass="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 12)"
        x11vnc -storepasswd "$pass" "$PASS_FILE" >/dev/null
        chmod 600 "$PASS_FILE"
        echo "VNC password (shown once, also in $CONF_DIR/password.txt): $pass"
        printf '%s\n' "$pass" >"$CONF_DIR/password.txt"
        chmod 600 "$CONF_DIR/password.txt"
    fi

    choose_display

    cat >/etc/systemd/system/xvfb.service <<UNIT
[Unit]
Description=Xvfb virtual display ${DISPLAY_NUM} (${GEOMETRY}) for remote desktop
After=systemd-user-sessions.service

[Service]
ExecStart=/usr/bin/Xvfb ${DISPLAY_NUM} -screen 0 ${GEOMETRY} -ac +extension GLX +render -noreset
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

    cat >/etc/systemd/system/xvfb-wm.service <<UNIT
[Unit]
Description=Window manager on the Xvfb display ${DISPLAY_NUM}
Requires=xvfb.service
After=xvfb.service

[Service]
Environment=DISPLAY=${DISPLAY_NUM}
ExecStart=${wm}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

    cat >/etc/systemd/system/xvfb-vnc.service <<UNIT
[Unit]
Description=x11vnc on the Xvfb display ${DISPLAY_NUM} (port ${PORT})
Requires=xvfb.service
After=xvfb.service xvfb-wm.service

[Service]
Environment=DISPLAY=${DISPLAY_NUM}
ExecStart=/usr/bin/x11vnc -display ${DISPLAY_NUM} -rfbauth ${PASS_FILE} \\
    -rfbport ${PORT} -listen ${LISTEN} -forever -shared -repeat -noxdamage \\
    -o /var/log/x11vnc.log
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

    # The KIOSK MIRROR. cage is a Wayland compositor on tty1 and x11vnc cannot see
    # a Wayland surface, so the screen the TV is showing is served by wayvnc — the
    # only server that can attach to that socket. It runs as the SESSION OWNER
    # (the socket is theirs), waits for the socket instead of failing when the
    # kiosk is down, and needs a TLS key pair because wayvnc's auth is VeNCrypt:
    # an unauthenticated VNC port would let anyone on the LAN type into the TV.
    if [ "$MIRROR" != 0 ]; then
        local run_user run_home run_uid
        run_user="${SUDO_USER:-$(id -un)}"
        if [ "$run_user" = root ]; then
            echo "note: not installing the kiosk mirror — wayvnc must run as the session owner" >&2
        else
            run_home="$(getent passwd "$run_user" | cut -d: -f6)"
            run_uid="$(id -u "$run_user")"
            # The plain-text password is what wayvnc needs, and it is the SAME one
            # x11vnc uses — two answers to "what is the password?" is how people
            # stop using a feature.
            if [ ! -s "$CONF_DIR/password.txt" ]; then
                local fresh
                fresh="$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 12)"
                x11vnc -storepasswd "$fresh" "$PASS_FILE" >/dev/null
                chmod 600 "$PASS_FILE"
                printf '%s\n' "$fresh" >"$CONF_DIR/password.txt"
                chmod 600 "$CONF_DIR/password.txt"
                echo "VNC password (regenerated, shown once): $fresh"
            fi
            # LOOPBACK ONLY, and no VNC password on this port. wayvnc's auth is
            # VeNCrypt, which noVNC CANNOT negotiate — with it on, the browser door
            # answered "Failed to connect to server" while a native client with
            # the same password got in (bench 2026-11-15), and a mirror that never
            # renders in a browser is not the mirror this box needs. So the
            # credentials live on the HTTP door instead: websockify's basic auth
            # on :${WEB_PORT}, and a socket no other host can reach.
            cat >"$CONF_DIR/wayvnc.conf" <<CONF
address=127.0.0.1
port=${KIOSK_PORT}
enable_auth=false
CONF
            # The mirror runs as the SESSION OWNER, and `$CONF_DIR` is 700 root, so
            # nobody but root could read its own config — wayvnc then failed to
            # start and the port stayed closed while systemd restarted it (bench
            # 2026-11-15). Traverse-only on the directory, group-readable files:
            # the password never becomes world-readable, and the mirror works.
            chmod 711 "$CONF_DIR"
            chown "root:$run_user" "$CONF_DIR/wayvnc.conf"
            chmod 640 "$CONF_DIR/wayvnc.conf"
            cat >/usr/local/bin/thedorey-wayvnc-kiosk <<'HELPER'
#!/usr/bin/env bash
# Serve the KIOSK's own screen over VNC.
#
# The kiosk is cage (wlroots) on tty1, so its picture lives on a Wayland socket
# and no X server can read it — this is the only way to see the TV from here.
# The socket exists only while the kiosk runs, so the helper WAITS for one: a
# box whose kiosk is restarting must retry rather than fail for good.
set -eu
RUNTIME="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
SOCK="$RUNTIME/${WAYLAND_DISPLAY:-wayland-0}"
waited=0
while [ "$waited" -lt 300 ]; do
    [ -S "$SOCK" ] && break
    sleep 2
    waited=$((waited + 2))
done
if [ ! -S "$SOCK" ]; then
    echo "wayvnc-kiosk: no Wayland socket at $SOCK after ${waited}s — is the kiosk running?" >&2
    exit 1
fi
OUTPUT="${THEDOREY_VNC_KIOSK_OUTPUT:-}"
if [ -n "$OUTPUT" ]; then
    exec /usr/bin/wayvnc -C /etc/thedorey-vnc/wayvnc.conf -o "$OUTPUT"
fi
exec /usr/bin/wayvnc -C /etc/thedorey-vnc/wayvnc.conf
HELPER
            chmod 755 /usr/local/bin/thedorey-wayvnc-kiosk
            cat >/etc/systemd/system/wayvnc-kiosk.service <<UNIT
[Unit]
Description=wayvnc mirror of the kiosk screen on tty1 (port ${KIOSK_PORT})
After=multi-user.target
# A mirror of a session that is not up yet is not a bug to give up on: the
# helper waits for the socket, and the limit keeps a box with NO kiosk quiet.
StartLimitIntervalSec=600
StartLimitBurst=40

[Service]
User=${run_user}
Environment=HOME=${run_home}
Environment=XDG_RUNTIME_DIR=/run/user/${run_uid}
Environment=WAYLAND_DISPLAY=wayland-0
ExecStart=/usr/local/bin/thedorey-wayvnc-kiosk
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
        fi
    fi

    # BROWSER ACCESS: noVNC's static files served by websockify, which also
    # proxies the WebSocket to the VNC server. Two ports, one per target, so a
    # phone or a laptop needs no VNC client — and the VNC password is still what
    # the page asks for, because websockify is a transport, not an authenticator.
    if [ "$WEB" != 0 ]; then
        cat >/etc/systemd/system/vncweb-kiosk.service <<UNIT
[Unit]
Description=noVNC in a browser for the kiosk screen (port ${WEB_PORT})
After=wayvnc-kiosk.service

[Service]
# --web-auth is the STATIC-FILES half of the guard: without it the page itself
# answers 200 to anyone and the plugin only covers the socket (measured: 200
# unauthenticated, bench 2026-11-15). Both halves, or neither is a door.
ExecStart=/usr/bin/websockify --web=${NOVNC_DIR} --file-only --web-auth \\
    --auth-plugin=BasicHTTPAuth --auth-source=${run_user}:$(cat "$CONF_DIR/password.txt") \\
    0.0.0.0:${WEB_PORT} 127.0.0.1:${KIOSK_PORT}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
        # The credentials are in the unit's ExecStart, so the unit is root-only:
        # systemd reads it as root, and no other user on the box can ask it for the
        # password of a screen mirror.
        chmod 600 /etc/systemd/system/vncweb-kiosk.service

        cat >/etc/systemd/system/vncweb-desktop.service <<UNIT
[Unit]
Description=noVNC in a browser for the X desktop (port ${WEB_DESKTOP_PORT})
After=xvfb-vnc.service

[Service]
ExecStart=/usr/bin/websockify --web=${NOVNC_DIR} 0.0.0.0:${WEB_DESKTOP_PORT} 127.0.0.1:${PORT}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
    fi

    systemctl daemon-reload
    # `enable --now` does NOT restart a running unit, so a re-install over a
    # live one would keep the old geometry in memory and look identical.
    systemctl enable xvfb.service xvfb-wm.service xvfb-vnc.service >/dev/null
    systemctl restart xvfb.service
    systemctl restart xvfb-wm.service
    systemctl restart xvfb-vnc.service
    if [ -f /etc/systemd/system/wayvnc-kiosk.service ]; then
        systemctl enable wayvnc-kiosk.service >/dev/null
        systemctl restart wayvnc-kiosk.service
    fi
    for unit in vncweb-kiosk.service vncweb-desktop.service; do
        if [ -f "/etc/systemd/system/$unit" ]; then
            systemctl enable "$unit" >/dev/null
            systemctl restart "$unit"
        fi
    done

    # Prove it, rather than assuming systemd started what it was asked to.
    local waited=0
    while [ "$waited" -lt 20 ]; do
        if ss -ltn 2>/dev/null | awk -v p=":$PORT" '$4 ~ p"$" {found=1} END{exit !found}'; then
            break
        fi
        sleep 1
        waited=$((waited + 1))
    done
    local banner=''
    if command -v timeout >/dev/null 2>&1; then
        banner="$(timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$PORT && head -c 12 <&3" 2>/dev/null || true)"
    fi
    echo
    status
    echo
    if [ -n "$banner" ]; then
        echo "handshake: ${banner%$'\r'}"
        echo "connect with a VNC client to $(hostname):$PORT (or the box's IP), password above."
    else
        echo "NO VNC HANDSHAKE on 127.0.0.1:$PORT — see: journalctl -u xvfb-vnc.service -n 30" >&2
        exit 1
    fi
}

case "${1:-}" in
    --status) status ;;
    --remove) need_root "$@"; remove ;;
    --install|"") need_root "$@"; install_all ;;
    *) echo "usage: $0 [--install|--status|--remove]" >&2; exit 2 ;;
esac
