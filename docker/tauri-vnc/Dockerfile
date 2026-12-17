# tauri-vnc — run the packaged TheDorey deb in a virtual display, exposed over
# VNC + noVNC so the native shell can be tried out from a browser.
#
# The deb is built on the host by ../build-tauri-vnc-deb.sh (a tauri.container
# profile: same release binary, but the window loads http://web:8085/ — the
# Apache gateway on the compose network — instead of the bundled dist).
# Same-origin API calls then work exactly like the served PWA, with no
# app-code changes.
#
#   docker compose -f docker-compose.tauri-vnc.yml up -d --build
#   open http://localhost:6080/vnc.html   (or connect VNC to :5900)
#
# Debian 13 (trixie) matches the host that builds the deb.

FROM debian:trixie-slim

ENV TZ=America/Phoenix \
    DEBIAN_FRONTEND=noninteractive

# deb dependencies come from the deb's Depends (libwebkit2gtk-4.1-0,
# libgtk-3-0); the rest is the VNC plumbing. git wwwdic is pulled in only as
# webkit2gtk's recommended extra — not needed, hence --no-install-recommends
# on everything and the explicit picks below.
#
# The GStreamer plugin sets are NOT optional: webkit2gtk's MSE (MediaSource)
# — which hls.js needs — is backed by GStreamer, and a bare
# libwebkit2gtk-4.1-0 pulls none of the demuxers/decoders. Without them
# MediaSource.isTypeSupported() reports false and IPTV HLS playback fails
# with "HLS is not supported in this browser." A real desktop install gets
# these via webkit's Recommends; --no-install-recommends skips them, so they
# are picked explicitly (good: qtdemux for MSE; libav: h264/aac decode;
# bad: mpegtsdemux for .ts HLS segments).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        gstreamer1.0-plugins-base \
        gstreamer1.0-plugins-good \
        gstreamer1.0-plugins-bad \
        gstreamer1.0-libav \
        gstreamer1.0-tools \
        xvfb \
        x11-utils \
        x11-xserver-utils \
        xdotool \
        openbox \
        dbus-x11 \
        libnss3 \
        x11vnc \
        novnc \
        websockify \
        curl \
        procps \
    && rm -rf /var/lib/apt/lists/*

# Fix up noVNC's bundled vnc.html softlink layout (Debian ships /usr/share/novnc
# with vnc.html present; expose it at the webroot root).
RUN ln -sf /usr/share/novnc/vnc.html /usr/share/novnc/index.html

# The deb (built by ../build-tauri-vnc-deb.sh, which stashes it under this
# stable name) is copied into the image and installed; apt resolves
# libwebkit2gtk-4.1-0 / libgtk-3-0 at build time.
COPY thedorey-container.deb /tmp/thedorey.deb
RUN apt-get update \
    && apt-get install -y --no-install-recommends /tmp/thedorey.deb \
    && rm -f /tmp/thedorey.deb \
    && rm -rf /var/lib/apt/lists/*

# Run as UID 1000 (compose stack convention); webkit doesn't love running as
# root. The entrypoint needs a writable HOME for webkit's caches.
RUN useradd --create-home --uid 1000 thedorey \
    && mkdir -p /home/thedorey/.cache \
    && chown -R thedorey:thedorey /home/thedorey
USER thedorey
WORKDIR /home/thedorey

EXPOSE 5900 6080

COPY --chown=thedorey:thedorey start.sh /usr/local/bin/start.sh
ENTRYPOINT ["/usr/local/bin/start.sh"]
