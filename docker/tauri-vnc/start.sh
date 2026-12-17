#!/bin/bash
# tauri-vnc entrypoint: virtual X display + window manager + VNC + noVNC +
# the TheDorey deb. Everything runs as UID 1000 (see Dockerfile).
set -u

GEOMETRY="${SCREEN_GEOMETRY:-1280x800x24}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
VNC_PASSWORD="${VNC_PASSWORD:-}"

export DISPLAY=:99
export TZ="${TZ:-America/Phoenix}"

# Session D-Bus: webkit2gtk queries it (proxy resolver, spellcheck settings).
if command -v dbus-launch >/dev/null 2>&1; then
    eval "$(dbus-launch --sh-syntax)"
    export DBUS_SESSION_BUS_ADDRESS
fi

echo "[tauri-vnc] Xvfb ${GEOMETRY} on :99"
# Clean stale X sockets/locks from an unclean container stop (docker restart
# keeps the filesystem; a leftover socket makes GTK init fail next boot).
rm -f /tmp/.X11-unix/X99 /tmp/.X99-lock 2>/dev/null || true
Xvfb :99 -screen 0 "${GEOMETRY}" -nolisten tcp &
XVFB_PID=$!

# Give X a moment, then a light window manager (resize/focus handling for GTK).
for i in $(seq 1 20); do
    xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1 && break
    sleep 0.25
done
openbox &
OPENBOX_PID=$!

echo "[tauri-vnc] x11vnc :${VNC_PORT} -> websockify/noVNC :${NOVNC_PORT}"
VNC_ARGS=(-display "${DISPLAY}" -forever -shared -rfbport "${VNC_PORT}" -quiet)
if [ -n "${VNC_PASSWORD}" ]; then
    VNC_ARGS+=(-passwd "${VNC_PASSWORD}")
fi
x11vnc "${VNC_ARGS[@]}" &
X11VNC_PID=$!

websockify --web /usr/share/novnc 0.0.0.0:"${NOVNC_PORT}" localhost:"${VNC_PORT}" &
WEBSOCKIFY_PID=$!

APP_CMD=(/usr/bin/thedorey)
if [ "${#}" -gt 0 ]; then
    APP_CMD=("${@}")
fi

echo "[tauri-vnc] launching: ${APP_CMD[*]}"
while true; do
    "${APP_CMD[@]}" &
    APP_PID=$!
    wait "${APP_PID}" || true
    EXIT_CODE=$?
    # Exit code 0 after a user quit: stop supervising (docker stop path).
    if [ "${EXIT_CODE}" -eq 0 ]; then
        echo "[tauri-vnc] app exited cleanly"
        break
    fi
    echo "[tauri-vnc] app exited with ${EXIT_CODE}; restarting in 2s"
    sleep 2
done

cleanup() {
    kill "${X11VNC_PID}" "${WEBSOCKIFY_PID}" "${OPENBOX_PID}" "${XVFB_PID}" 2>/dev/null || true
    wait 2>/dev/null || true
}
trap cleanup EXIT TERM INT

wait
