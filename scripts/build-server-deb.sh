#!/usr/bin/env bash
# Build the SERVER-ONLY TheDorey package — the headless backend and nothing else.
#
#   ./scripts/build-server-deb.sh              # native build for THIS host's arch
#   ./scripts/build-server-deb.sh --arm64      # aarch64 cross build (Docker)
#   THEDOREY_SERVER_ARCH=arm64 ./scripts/build-server-deb.sh
#
# Why a second package: `the-dorey` (build-desktop-deb.sh / …-arm64.sh) is the
# desktop shell, and it hard-depends on libwebkit2gtk / libgtk-3-0 / libayatana-
# appindicator3 / the gstreamer plugins because ITS binary (thedorey) needs
# them. A headless box wants none of that: `thedorey-server` is the same app on
# Tauri's no-op runtime (Cargo feature `server`), links no WebKit and creates no
# window — but it still cannot be installed alone from a package that drags the
# whole GUI stack in. This deb ships exactly one binary, one systemd user unit
# and their runtime deps (control file: src-tauri/debian/server-control.in):
#
#   Depends:    libc6 (the real floor), libgtk-3, libgdk-pixbuf,
#               espeak-ng, ffmpeg   (tts + the media pipeline)
#   Recommends: ccextractor        (fast live captions; ffmpeg is the
#                                   fallback, and Debian 13 has no
#                                   ccextractor candidate)
#
# The GTK entry is NOT optional and NOT a leftover: the binary NEEDs
# libgtk-3.so.0 (readelf -d: tauri's dialog/menu crates link it in both builds)
# even though no GTK main loop ever runs. Verified on media-box 2026-10-30 — the
# first version of this package declared only libc/espeak/ffmpeg, i.e. a bare
# box would have failed at exec with "libgtk-3.so.0: cannot open shared object
# file". The name is an alternative because the t64 transition renamed it in
# trixie (`libgtk-3-0t64`) while bookworm (Pi OS) still has `libgtk-3-0`.
#
# It CONFLICTS with `the-dorey` on purpose: both own /usr/bin/thedorey-server
# and the same user unit, and one box runs one app instance. `apt install
# ./thedorey-server_*.deb` therefore replaces the desktop package (dpkg -i alone
# refuses). Verify the swap with `dpkg -l | grep dorey` → the-dorey-server only,
# then `apt-get autoremove` to shed the GUI libraries the old package pulled in.
#
# NATIVE vs CROSS: a build for the host's own architecture needs no toolchain
# container — it is the same `cargo build --features server,custom-protocol`
# that build-desktop-deb.sh already runs for the desktop deb's file map, so a
# media box can be re-deployed without Docker at all. Only `--arm64` on an amd64
# box crosses, and that path is unchanged: the Docker image
# (docker/cross-arm64, ubuntu 22.04 base, no qemu/binfmt) plus the
# thedorey-cargo-home volume, so a warm cache makes it minutes.
#
# The libc floor is per arch because it is a fact about the toolchain, not a
# house style: the arm64 cross build links the container's glibc 2.35 (which is
# why that deb runs on Pi OS Bookworm AND Trixie), while a native build links
# the BUILD HOST's glibc and claiming 2.35 for it would be a lie an apt user
# only discovers at exec time.
#
# What is embedded: the binary compiles with `custom-protocol`, so
# generate_context! EMBEDS ../dist — the Angular bundle has to exist, which is
# why this builds it first exactly like the other deb scripts (the gateway
# serves that bundle to LAN browsers; without it a deb would ship a 404).
#
# Staging: frontend/public/downloads/thedorey-server-<arch>.deb. That directory
# is inside the tree ng build copies into dist/, i.e. into the NEXT binary's
# .rodata, so every sibling build script clears staged debs first (they clear
# this pattern too) — never leave one behind.
set -euo pipefail
cd "$(dirname "$0")/.."

REQUEST=""
for arg in "$@"; do
    case "$arg" in
        --arm64|arm64) REQUEST=arm64 ;;
        --native|native) REQUEST=native ;;
        -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
    esac
done
REQUEST="${REQUEST:-${THEDOREY_SERVER_ARCH:-native}}"

HOST_ARCH="$(dpkg --print-architecture)"
case "$REQUEST" in
    native) PKG_ARCH="$HOST_ARCH" ;;
    arm64)  PKG_ARCH=arm64 ;;
    *) echo "unknown arch '$REQUEST' (native|arm64)" >&2; exit 2 ;;
esac
case "$PKG_ARCH" in
    arm64) SUFFIX=aarch64 ;;
    amd64) SUFFIX=amd64 ;;
    *) echo "unsupported architecture '$PKG_ARCH'" >&2; exit 2 ;;
esac
# Same architecture as the host ⇒ no cross toolchain, no container.
if [ "$PKG_ARCH" = "$HOST_ARCH" ]; then NATIVE=1; else NATIVE=0; fi

IMAGE="${CROSS_IMAGE:-thedorey-cross-arm64}"
PKG="the-dorey-server"
MAINTAINER="TheDorey contributors <maintainer@example.com>"
STAGE_DIR="frontend/public/downloads"
STAGE_DEB="${STAGE_DIR}/thedorey-server-${SUFFIX}.deb"
CONTAINER_USER="$(id -u):$(id -g)"

# Same version stamp as every other build path (idempotent): 0.2.<git count>.
./scripts/sync-app-version.sh
VERSION="$(node -p "require('./frontend/src-tauri/tauri.conf.json').version")"
CARGO_VERSION="$(grep -m1 '^version' frontend/src-tauri/Cargo.toml | sed 's/version = "\(.*\)"/\1/')"
if [ "${CARGO_VERSION}" != "${VERSION}" ]; then
    echo "Version drift: tauri.conf.json=${VERSION} but Cargo.toml=${CARGO_VERSION}" >&2
    exit 1
fi

# Never ship (or embed) a previous run's artifact. The staged deb lives under
# public/, which ng build copies into dist/ and generate_context! embeds into the
# binary — and not just ITS OWN deb: this script's first real run embedded the
# 57 MB amd64 deb staged for publishing and produced an 85 MB thedorey-server
# (29 MB is the honest size). Clear every platform's staged artifact, exactly as
# the desktop scripts do.
rm -f "${STAGE_DIR}"/thedorey-desktop-*.deb "${STAGE_DIR}"/thedorey-desktop-*.deb.sig \
      "${STAGE_DIR}"/thedorey-server-*.deb
rm -rf frontend/dist

if [ "$NATIVE" = 1 ]; then
    # ---- native: the host compiles its own binary ------------------------
    if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
        # rustup installs to ~/.cargo/bin, which a non-interactive ssh does not
        # get (deploy-headless.sh runs this over ssh, where `cargo` was once
        # "command not found" while the box had a perfectly good toolchain).
        . "$HOME/.cargo/env"
    fi
    command -v cargo >/dev/null 2>&1 || { echo "cargo not on PATH" >&2; exit 1; }
    [ -d frontend/node_modules ] || {
        echo "frontend/node_modules missing — run npm install on this host first" >&2
        exit 1
    }

    echo "== Building the Angular bundle + the headless binary for $PKG_ARCH (native)"
    (
        cd frontend
        npm run build:tauri
        # RUST_MIN_STACK: rustc's own analysis recursion dies with a SIGSEGV
        # inside LLVM on this crate without it (the arm64 cross build needs it
        # in the container for the same reason — see build-desktop-deb.sh).
        # RUST_MIN_STACK is rustc's OWN suggested value here (128 MiB): this leg
        # builds the LIB for the whole crate, and the analysis recursion inside
        # LLVM runs out of stack on it — 32 MiB died first, then 64 MiB did too
        # (media-box 2026-11-03, SIGSEGV with the "increase rustc's stack size"
        # hint, no source error at all). It is not a code bug and not a build
        # misconfiguration, so the number has to be generous rather than tuned,
        # and it is the SAME number on every leg (build-desktop-deb.sh and both
        # cross builds) — a leg with a smaller one is a crash waiting for the
        # next diff, which is exactly how this became 128.
        # An interrupted attempt also leaves corrupt artifacts, so a crash here
        # needs `cargo clean -p thedorey` before retrying.
        (
            cd src-tauri
            RUST_MIN_STACK="${RUST_MIN_STACK:-4294967296}" cargo build --release \
                --no-default-features --features server,custom-protocol,lan-tls \
                --bin thedorey-server
        )
    )

    TARGET_DIR="frontend/src-tauri/target/release"
    ROOT="frontend/src-tauri/target/server-deb"
    LIBC_FLOOR="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
    LIBC_FLOOR="${LIBC_FLOOR:-2.35}"

    BIN="${TARGET_DIR}/thedorey-server"
    [ -f "$BIN" ] || { echo "missing $BIN" >&2; exit 1; }
    # No strip step: [profile.release] already sets strip = true, and the binary
    # really is ~29 MB. An 85 MB one is NOT an unstripped build — it is a staged
    # deb embedded from public/ (see the cleanup above).
    rm -rf "$ROOT"
    mkdir -p "$ROOT/DEBIAN" "$ROOT/usr/bin" "$ROOT/usr/lib/systemd/user" \
             "$ROOT/usr/share/doc/$PKG"
    install -m 0755 "$BIN" "$ROOT/usr/bin/thedorey-server"
    # The same unit the desktop deb installs (one file, one owner): a box
    # switching packages keeps its enabled symlink and its drop-ins.
    install -m 0644 frontend/src-tauri/systemd/thedorey-headless.service \
        "$ROOT/usr/lib/systemd/user/thedorey-headless.service"
    install -m 0644 frontend/src-tauri/debian/copyright "$ROOT/usr/share/doc/$PKG/copyright"
    install -m 0644 frontend/src-tauri/debian/changelog.gz "$ROOT/usr/share/doc/$PKG/changelog.gz"
    SIZE="$(du -sk "$ROOT/usr" | cut -f1)"
    sed -e "s|@PACKAGE@|$PKG|g" \
        -e "s|@VERSION@|$VERSION|g" \
        -e "s|@ARCH@|$PKG_ARCH|g" \
        -e "s|@MAINTAINER@|$MAINTAINER|g" \
        -e "s|@LIBC@|$LIBC_FLOOR|g" \
        -e "s|@SIZE@|$SIZE|g" \
        frontend/src-tauri/debian/server-control.in > "$ROOT/DEBIAN/control"
    mkdir -p "$STAGE_DIR"
    dpkg-deb --root-owner-group --build "$ROOT" "$STAGE_DEB"
else
    # ---- cross: aarch64 in the toolchain container -----------------------
    command -v docker >/dev/null 2>&1 || {
        echo "docker not found — required for the cross toolchain" >&2
        exit 1
    }
    docker image inspect "${IMAGE}" >/dev/null 2>&1 || {
        echo "== Building cross toolchain image ${IMAGE} (first run: several minutes) =="
        docker build -t "${IMAGE}" docker/cross-arm64
    }

    echo "== Building the Angular bundle + the headless binary for aarch64"
    docker run --rm \
        -v "$(pwd)":/work -w /work/frontend \
        -e CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
        -e CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
        -e CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
        -e AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar \
        -e PKG_CONFIG_ALLOW_CROSS=1 \
        -e PKG_CONFIG_LIBDIR=/usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig \
        -v thedorey-cargo-home:/usr/local/cargo \
        -e RUST_MIN_STACK="${RUST_MIN_STACK:-4294967296}" \
        -e PKG_NAME="${PKG}" -e PKG_VERSION="${VERSION}" -e PKG_ARCH=arm64 \
        -e PKG_MAINTAINER="${MAINTAINER}" \
        -e PKG_TARGET=aarch64-unknown-linux-gnu \
        --user "${CONTAINER_USER}" \
        "${IMAGE}" \
        bash -euo pipefail -c '
            if [ ! -d node_modules ]; then
                echo "frontend/node_modules missing — run npm install on the host first" >&2
                exit 1
            fi
            echo "== Building the Angular bundle (embedded by the server binary)"
            npm run build:tauri
            echo "== Cross-compiling thedorey-server (no webview)"
            ( cd src-tauri && cargo build --release --target "$PKG_TARGET" \
                --no-default-features --features server,custom-protocol,lan-tls \
                --bin thedorey-server )

            # ---- assemble the deb by hand ---------------------------------
            # Deliberately NOT `tauri build`: the bundler derives Depends from
            # the desktop binary and its config, which is exactly the GUI stack
            # this package exists to avoid. The control template is shared with
            # the native build so the two arches cannot drift.
            BIN="src-tauri/target/$PKG_TARGET/release/thedorey-server"
            [ -f "$BIN" ] || { echo "missing $BIN" >&2; exit 1; }
            ROOT="src-tauri/target/$PKG_TARGET/server-deb"
            rm -rf "$ROOT"
            mkdir -p "$ROOT/DEBIAN" "$ROOT/usr/bin" "$ROOT/usr/lib/systemd/user" \
                     "$ROOT/usr/share/doc/$PKG_NAME"
            install -m 0755 "$BIN" "$ROOT/usr/bin/thedorey-server"
            install -m 0644 src-tauri/systemd/thedorey-headless.service \
                "$ROOT/usr/lib/systemd/user/thedorey-headless.service"
            install -m 0644 src-tauri/debian/copyright "$ROOT/usr/share/doc/$PKG_NAME/copyright"
            install -m 0644 src-tauri/debian/changelog.gz "$ROOT/usr/share/doc/$PKG_NAME/changelog.gz"
            SIZE="$(du -sk "$ROOT/usr" | cut -f1)"
            # glibc 2.35 is the container toolchain floor, which is what makes
            # this deb run on Pi OS Bookworm AND Trixie.
            sed -e "s|@PACKAGE@|$PKG_NAME|g" \
                -e "s|@VERSION@|$PKG_VERSION|g" \
                -e "s|@ARCH@|$PKG_ARCH|g" \
                -e "s|@MAINTAINER@|$PKG_MAINTAINER|g" \
                -e "s|@LIBC@|2.35|g" \
                -e "s|@SIZE@|$SIZE|g" \
                src-tauri/debian/server-control.in > "$ROOT/DEBIAN/control"
            # cwd is /work/frontend, so the staging dir is `public/downloads` —
            # NOT ../public (that is the repo root one, where nothing serves it
            # and nothing clears it before the next build embeds it).
            mkdir -p public/downloads
            dpkg-deb --root-owner-group --build "$ROOT" \
                "public/downloads/$(basename '"${STAGE_DEB}"')"
        '
fi

[ -f "${STAGE_DEB}" ] || { echo "no deb staged at ${STAGE_DEB}" >&2; exit 1; }

echo
echo "Built:   ${STAGE_DEB} (from $(git rev-list --count HEAD) commits)"
dpkg-deb -f "${STAGE_DEB}" Package Version Architecture Depends Recommends 2>/dev/null || true
echo
echo "Install: sudo apt install ./$(basename "${STAGE_DEB}")"
echo "         (apt, not dpkg -i: this package CONFLICTS with the-dorey, and apt"
echo "          is what removes the desktop package it replaces)"
echo "Then:    systemctl --user daemon-reload"
echo "         systemctl --user enable --now thedorey-headless"
echo "Optional: sudo apt-get autoremove   # sheds webkit/gtk/gstreamer"
