#!/usr/bin/env bash
# Build the desktop (stock) TheDorey .deb and stage it where the web tiers
# serve it, so the About page's download link works everywhere:
#
#   frontend/public/downloads/thedorey-desktop-amd64.deb
#
# That single staging point covers every deployment:
#   * prod   — deploy-frontend.yml / deploy-frontend.sh rsync dist/ (ng build
#              copies public/ into dist) up to /var/www/html/downloads
#   * local  — the compose `web` image copies it at build time, and the
#              docker-compose.yml bind mount serves the staged file live
#
#   ./scripts/build-desktop-deb.sh
#   docker compose up -d --build web     # or nothing: the bind mount is live
#
# Prereqs: rustup cargo + npm install in frontend/ (same as
# build-tauri-vnc-deb.sh). CI runs this script from deploy-frontend.yml.
set -euo pipefail
cd "$(dirname "$0")/.."

# npx tauri build spawns cargo directly (not via npm scripts), so ~/.cargo/env
# is not inherited from interactive shells that haven't sourced it.
if ! command -v cargo >/dev/null 2>&1; then
    # shellcheck disable=SC1091
    [ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
fi
command -v cargo >/dev/null 2>&1 || { echo "cargo not found — install rustup" >&2; exit 1; }

# rustc's default 8 MB main stack is not enough for the release build of this
# crate. On media-box (rustc 1.98.1 / LLVM 22.1, 2026-10-27) the `thedorey` lib
# build died with "rustc interrupted by SIGSEGV", its backtrace landing in
# LLVM's AnalysisManager/PassManager recursion, followed by rustc's own
# "help: you can increase rustc's stack size by setting RUST_MIN_STACK" — the
# same exhaustion the arm64 CROSS build carries RUST_MIN_STACK for
# (build-desktop-deb-arm64.sh). A SIGSEGV inside a compiler reads like a broken
# toolchain, so the value is pinned here instead of being left to each box.
# The crate outgrew 32 MB: on 2026-10-28 the BIN link step (thin LTO over the
# whole lib) crashed with rustc asking for 67108864, and the interrupted write
# had left corrupt bitcode in the cache — the NEXT build then failed with
# "failed to parse bitcode for LTO module: Invalid record" until `cargo clean
# -p thedorey`.
#
# Then the crate outgrew 64 MB one week later: media-box 2026-11-03, the same lib
# built for release on the SERVER leg crashed at 67108864 (no source error, just
# "rustc interrupted by SIGSEGV" and rustc's own "increase rustc's stack size"
# hint naming 128 MiB). 64 MiB had worked an hour earlier, which is what
# recursion exhaustion looks like — it is a depth, not a diff. So every leg that
# builds this crate's lib now carries rustc's own number, and all four legs (this
# native one, the two arm64 cross builds, and the server deb's native leg) are
# kept equal on purpose: the same crate at the same profile must not depend on
# which script a person happened to run.
#
# When a SIGSEGV appears out of nowhere, clean the crate's artifacts before
# believing the code — an interrupted build leaves corrupt bitcode behind.
#
# Raised again on 2026-11-20 (0.2.794): this tree exhausted 256 MiB in BOTH
# halves of the release build. `cargo clean -p thedorey --release` plus
# RUST_MIN_STACK=2147483648 built the lib, and then the BIN's thin LTO died
# with rustc asking for 4 GiB — which it then built in 3m35s. The default is
# therefore rustc's own number, not one a person has to discover on a deploy.
: "${RUST_MIN_STACK:=4294967296}"
export RUST_MIN_STACK

# The Angular build runs a worker pool sized by the core count, each worker with
# its own V8 heap. On media-box (6 cores / 15 GB, 2026-10-28) that crashed the
# build reproducibly with a V8 fatal — "Unknown type: 16093" inside the GC
# Scavenger, then the same crash inside typescript's binder — exit 133, while
# `tsc --noEmit` on the same tree was clean. Two workers and a 3 GB heap cap
# build it in one pass. Both are defaults, so a caller (or CI) can override.
: "${NG_BUILD_MAX_WORKERS:=2}"
: "${NODE_OPTIONS:=--max-old-space-size=3072}"
export NG_BUILD_MAX_WORKERS NODE_OPTIONS

# Stamp the version (0.2.<git build count>) before reading it: both files
# were pinned at 0.2.0 forever, so latest.json always matched the installed
# version and the updater never fired. Idempotent; the Windows CI leg runs
# the same script before its tauri build, keeping both legs at one version.
./scripts/sync-app-version.sh

VERSION="$(node -p "require('./frontend/src-tauri/tauri.conf.json').version")"

# Version drift guard: Tauri names/sells the deb from tauri.conf.json, while
# Cargo.toml's version goes into the binary metadata — a drift ships a deb
# labeled 0.2.0 containing a binary that reports 0.1.0. (Both drifted apart
# from the VNC script's hardcoded name once already.)
CARGO_VERSION="$(grep -m1 '^version' frontend/src-tauri/Cargo.toml | sed 's/version = "\(.*\)"/\1/')"
if [ "${CARGO_VERSION}" != "${VERSION}" ]; then
    echo "Version drift: tauri.conf.json=${VERSION} but Cargo.toml=${CARGO_VERSION}" >&2
    echo "Bump both together (and Cargo.lock via cargo build) before building the deb." >&2
    exit 1
fi

DEB_DIR="frontend/src-tauri/target/release/bundle/deb"
STAGE_DIR="frontend/public/downloads"
STAGE_DEB="${STAGE_DIR}/thedorey-desktop-amd64.deb"

# ---------------------------------------------------------------------------
# The headless service binary — the SAME app on Tauri's no-op runtime (Cargo
# feature `server`): no webview, no display, GTK never initialised, Xvfb not
# involved. `systemd/thedorey-headless.service` runs it, and the deb's file map
# copies it to /usr/bin/thedorey-server, so it MUST exist before the bundle:
# tauri fails on a missing source file, and a stale one would ship the previous
# build's backend.
#
# This is a second compile of the crate on purpose. The runtime is a
# compile-time choice (a binary that links wry needs WebKit), and
# `custom-protocol` is what makes generate_context! embed ../dist instead of
# pointing at the dev server — a plain `cargo build` would produce a server that
# serves nothing.
# ---------------------------------------------------------------------------
# The Angular bundle first: `generate_context!` embeds ../dist, and this build is
# a hand-rolled cargo invocation — tauri's beforeBuildCommand has not run yet.
# (`tauri build` below runs it again; ng's own cache makes that cheap.)
echo "== Building the Angular bundle (embedded by both binaries)"
( cd frontend && npm run build:tauri )

echo "== Building the headless server binary (no webview)"
( cd frontend/src-tauri && cargo build --release --no-default-features \
    --features server,custom-protocol --bin thedorey-server )


# --bundles deb skips the rpm/appimage repacks. The Angular bundle it embeds is
# the production build (tauri.conf.json beforeBuildCommand), same as the PWA.
# --config merges tauri.desktop.conf.json over the base: deb-only targets and
# createUpdaterArtifacts=true — with TAURI_SIGNING_PRIVATE_KEY set (the deploy
# workflow's secret), tauri also emits a .deb.sig and the staged manifest
# carries a real linux-x86_64 signature: updater-plugin ≥2.10 installs deb
# updates directly, so installed Linux apps auto-update like Windows ones.
# Without the key (local builds) the deb stages unsigned and the linux
# signature stays empty — the About-page download still works.
#
# The staging point below lives under public/, which ng build copies into
# dist/ — and Tauri embeds dist/ into the binary. A deb staged here by a
# previous run would therefore be swallowed into the new binary's .rodata
# (~40 MB of bloat, compounding every build). Clear ALL staged platform
# artifacts first — not just this script's own: the amd64 build embeds the
# arm64 deb just as happily (0.2.228 amd64 shipped 70 MB because 35 MB of
# arm64 deb rode along). The manifest stays; staging below re-adds the debs.
rm -f "${STAGE_DIR}"/thedorey-desktop-*.deb "${STAGE_DIR}"/thedorey-desktop-*.deb.sig \
      "${STAGE_DIR}"/thedorey-server-*.deb   # server-only package, same embedding risk
# Without the deploy secret, tauri refuses to bundle updater artifacts
# ("a public key has been found, but no private key") — fall back to
# createUpdaterArtifacts=false so local builds stage unsigned, as this
# script has always documented: no .deb.sig emitted, and the manifest's
# linux-x86_64 signature stays empty (the About-page download still works).
SIGNING_ARGS=()
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    SIGNING_ARGS=(--config '{"bundle":{"createUpdaterArtifacts":false}}')
fi
( cd frontend && npx tauri build --config src-tauri/tauri.desktop.conf.json "${SIGNING_ARGS[@]}" --bundles deb )

# Tauri names the artifact TheDorey_<version>_<arch>.deb; pick the freshest
# match instead of hardcoding arch or version here.
DEB="$(ls -t "${DEB_DIR}"/TheDorey_"${VERSION}"_*.deb 2>/dev/null | head -n1 || true)"
[ -n "${DEB}" ] || { echo "No TheDorey_${VERSION}_*.deb found in ${DEB_DIR}" >&2; exit 1; }

mkdir -p "${STAGE_DIR}"
cp -f "${DEB}" "${STAGE_DEB}"
echo
echo "Staged: ${STAGE_DEB} (served at /downloads/thedorey-desktop-amd64.deb)"

# Updater signature (only exists when the build ran with the signing key).
LINUX_SIG=""
if [ -f "${DEB}.sig" ]; then
    cp -f "${DEB}.sig" "${STAGE_DEB}.sig"
    LINUX_SIG="${DEB}.sig"
    echo "Staged: ${STAGE_DEB}.sig (updater signature)"
fi
echo "Local stack: docker compose up -d --build web (or nothing — the bind mount serves it live)"

# ---------------------------------------------------------------------------
# Update manifest (latest.json) — consumed by the Tauri updater on Windows
# and by the Linux shell's version check (a system .deb can't self-swap).
# The Windows setup.exe itself is built by the deploy workflow's windows-leg
# job (signing env is a GitHub secret, not reproducible on a dev box) and
# synced into the same downloads/ dir before this manifest matters.
#
# The manifest is UPDATED, not rewritten: scripts/build-desktop-deb-arm64.sh
# merges its linux-aarch64 entry into the same file, and deploy-frontend.yml
# injects the real windows-x86_64 signature at deploy time. One build must
# never drop another build's platform.
# ---------------------------------------------------------------------------
node scripts/stage-updater-manifest.mjs \
    "${VERSION}" linux-x86_64 "thedorey-desktop-amd64.deb" ${LINUX_SIG:+"${LINUX_SIG}"}
# The helper updates the manifest in place: the linux-aarch64 entry staged by
# scripts/build-desktop-deb-arm64.sh and the windows-x86_64 entry injected by
# the deploy workflow survive this call. Valid JSON is asserted by the helper.
echo "Staged: ${STAGE_DIR}/latest.json (version ${VERSION})"
