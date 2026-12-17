#!/usr/bin/env bash
# Build the TheDorey deb twice:
#   1. stock       — the canonical artifact for real installs (npx tauri build)
#   2. container   — same release binary, but the window loads
#                    http://web:8085/ (the Apache gateway on the compose
#                    network) so same-origin API calls work exactly like the
#                    served PWA. Used by the VNC tryout container
#                    (docker-compose.tauri-vnc.yml).
#
#   ./scripts/build-tauri-vnc-deb.sh               # build both
#   ./scripts/build-tauri-vnc-deb.sh --skip-stock  # container deb only
#   ./scripts/build-tauri-vnc-deb.sh --skip-deb    # restash an existing deb
#
# Prereqs: rustup cargo + npm install in frontend/.
set -euo pipefail
cd "$(dirname "$0")/.."

# npx tauri build spawns cargo directly (not via npm scripts), so ~/.cargo/env
# is not inherited from interactive shells that haven't sourced it.
if ! command -v cargo >/dev/null 2>&1; then
    # shellcheck disable=SC1091
    [ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
fi
command -v cargo >/dev/null 2>&1 || { echo "cargo not found — install rustup" >&2; exit 1; }

DEB_DIR="frontend/src-tauri/target/release/bundle/deb"
STASH_DIR="docker/tauri-vnc"

# Tauri names the artifact TheDorey_<version>_<arch>.deb; derive the version
# from tauri.conf.json instead of hardcoding it (it has drifted before).
VERSION="$(node -p "require('./frontend/src-tauri/tauri.conf.json').version")"
find_deb() {
    ls -t "${DEB_DIR}"/TheDorey_"${VERSION}"_*.deb 2>/dev/null | head -n1 || true
}
DEB="$(find_deb)"
[ -n "${DEB}" ] || { echo "No TheDorey_${VERSION}_*.deb found in ${DEB_DIR} — run the stock pass first (no --skip-stock)" >&2; exit 1; }

# Stash under stable names: the Dockerfile COPYs the fixed name, and both
# container files are gitignored.
STASH_DEB="${STASH_DIR}/thedorey-container.deb"
STASH_STOCK="${STASH_DIR}/thedorey-stock.deb"

build_container_deb() {
    cd frontend
    # The Rust binary is already compiled from the stock pass, so this is
    # Angular rebuild + cargo no-op + deb repack (seconds, not minutes).
    npx tauri build --config src-tauri/tauri.container.conf.json
    cd ..
}

case "${1:-}" in
    --skip-deb)  ;;  # just restash below
    --skip-stock) build_container_deb ;;
    *)
        # Same base-config override as build-desktop-deb.sh: deb-only, no
        # updater artifacts (they need the minisign key; a .deb is never
        # updater-signed anyway — Linux updates are a manifest check).
        ( cd frontend && npx tauri build --config src-tauri/tauri.desktop.conf.json --bundles deb )
        # Both passes write the same bundle path; keep the stock artifact
        # (the canonical install deb) before the container pass overwrites it.
        cp -f "${DEB}" "${STASH_STOCK}"
        build_container_deb
        ;;
esac

# The container build context is docker/tauri-vnc/ itself (Dockerfile does
# `COPY thedorey-container.deb`), so the deb lives right next to it.
cp -f "${DEB}" "${STASH_DEB}"
echo
echo "Deb staged: ${STASH_DEB} (container profile)"
echo "Stock deb kept: ${STASH_STOCK}"
echo "Next: docker compose -f docker-compose.tauri-vnc.yml up -d --build"
