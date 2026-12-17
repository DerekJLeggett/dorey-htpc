#!/usr/bin/env bash
# Compute the desktop app version as 0.2.<build-count> and write it into
# tauri.conf.json + Cargo.toml (idempotent — no-op when already current).
#
# The build count is `git rev-list --count HEAD`: monotonic with the
# commit graph and identical on every machine that checks out the same
# commit — which is what keeps the Windows installer (CI job 1) and the
# Linux .deb (CI job 2, same workflow, same commit) at the SAME version.
#
# Why this exists: both files were pinned at 0.2.0 and nothing in the
# deploy pipeline ever bumped them. Every deploy then shipped
# "version 0.2.0": latest.json matched the installed 0.2.0, the updater
# concluded "up to date" forever, and the About page never moved.
#
# Usage: scripts/sync-app-version.sh   (from anywhere; idempotent)
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v git >/dev/null 2>&1; then
    echo "git not found — cannot compute the build count" >&2
    exit 1
fi

# The count can be handed in by the caller. `deploy-headless.sh` resolves it
# against origin/main on the HOST and passes it in: the clone there can be
# sitting on an older commit (a push that raced the deploy, a commit that was
# never pushed), and stamping the clone's count shipped the PREVIOUS version
# again — twice in a row on the bench, so the box ran newer code under
# 0.2.496 while the updater answered "up to date" (2026-11-10).
BUILD_COUNT="${THEDOREY_BUILD_COUNT:-$(git rev-list --count HEAD)}"
case "${BUILD_COUNT}" in
    ''|*[!0-9]*)
        echo "THEDOREY_BUILD_COUNT='${BUILD_COUNT}' is not a commit count" >&2
        exit 1
        ;;
esac
MAJOR_MINOR="$(node -p "require('./frontend/src-tauri/tauri.conf.json').version.split('.').slice(0,2).join('.')")"
NEXT_VERSION="${MAJOR_MINOR}.${BUILD_COUNT}"

CONF="frontend/src-tauri/tauri.conf.json"
CARGO="frontend/src-tauri/Cargo.toml"

CURRENT="$(node -p "require('./${CONF}').version")"
if [ "${CURRENT}" = "${NEXT_VERSION}" ]; then
    echo "Version already current: ${NEXT_VERSION}"
else
    echo "Version: ${CURRENT} -> ${NEXT_VERSION} (0.2.<git build count> = ${BUILD_COUNT})"
    node -e '
      const fs = require("fs");
      const path = process.argv[1];
      const version = process.argv[2];
      const conf = JSON.parse(fs.readFileSync(path, "utf8"));
      conf.version = version;
      fs.writeFileSync(path, JSON.stringify(conf, null, 2) + "\n");
    ' "${CONF}" "${NEXT_VERSION}"
    # Cargo.toml: replace only the package version line (the first
    # `version = "…"` under [package], before any dependency section).
    # Node-only for portability — the Windows CI runner lacks python3.
    node -e '
      const fs = require("fs");
      const [path, version] = process.argv.slice(1);
      const src = fs.readFileSync(path, "utf8");
      const idx = src.indexOf("[dependencies]");
      const head = idx >= 0 ? src.slice(0, idx) : src;
      const tail = idx >= 0 ? src.slice(idx) : "";
      const updated = head.replace(/^version = ".*"$/m, `version = "${version}"`);
      fs.writeFileSync(path, updated + tail);
    ' "$CARGO" "$NEXT_VERSION"
fi

# Keep Cargo.lock in step so the Rust cache and --locked builds stay valid.
if command -v cargo >/dev/null 2>&1; then
    ( cd frontend/src-tauri && cargo update -p thedorey --quiet ) || true
fi
