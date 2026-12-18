# syntax=docker/dockerfile:1
# Headless TheDorey server image.
#
# Builds the `thedorey-server` binary (the same app on Tauri's no-op runtime,
# Cargo features `server,custom-protocol,lan-tls`) with the Angular bundle
# embedded, then ships the runtime libraries and media tools it needs.
#
#   docker build -f docker/server/Dockerfile -t thedorey .
#   docker run -d --name thedorey -p 8780:8780 \
#     -v thedorey-data:/data thedorey
#   open http://localhost:8780/
#
# State (SQLite store, LAN TLS cert, recordings and music library) lives under
# /data. Mount a volume there. Tuners and audio hardware are optional device
# mounts (for example --device /dev/dvb).
#
# The binary still links GTK at build time (tauri's dialog/menu crates pull it
# in), so the builder installs the GTK dev headers and the runtime installs the
# libraries. WebKit is not linked and no display is needed.

FROM node:22-bookworm-slim AS web
WORKDIR /src
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build:tauri

FROM rust:1-bookworm AS server
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates pkg-config libssl-dev \
        libgtk-3-dev libgdk-pixbuf-2.0-dev libglib2.0-dev libpango1.0-dev \
        libatk1.0-dev libcairo2-dev librsvg2-dev libsoup-3.0-dev \
        libjavascriptcoregtk-4.1-dev libwebkit2gtk-4.1-dev \
        libayatana-appindicator3-dev libasound2-dev libudev-dev libxdo-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src/frontend
COPY frontend/src-tauri ./src-tauri
COPY --from=web /src/dist ./dist
RUN cd src-tauri && RUST_MIN_STACK=4294967296 cargo build --release \
        --no-default-features --features server,custom-protocol,lan-tls \
        --bin thedorey-server

FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive \
    TZ=UTC \
    HOME=/data \
    XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/data/.config \
    XDG_CACHE_HOME=/data/.cache \
    THEDOREY_LAN_PORT=8780 \
    THEDOREY_LAN_BIND=0.0.0.0

# Runtime libraries from the binary's ldd, plus the tools it shells out to:
# ffmpeg for captures/transcode, espeak-ng for speech, openssl for the LAN TLS
# certificate, curl for the health check, tini to pass signals and reap children.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl espeak-ng ffmpeg openssl tini tzdata \
        libgtk-3-0 libgdk-pixbuf-2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --home-dir /data --uid 1000 --shell /usr/sbin/nologin thedorey \
    && mkdir -p /data/.config /data/.cache \
    && chown -R 1000:1000 /data

COPY --from=server /src/frontend/src-tauri/target/release/thedorey-server /usr/local/bin/thedorey-server

USER 1000:1000
VOLUME ["/data"]
EXPOSE 8780

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${THEDOREY_LAN_PORT}/" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/thedorey-server"]
