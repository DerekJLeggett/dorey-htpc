#!/usr/bin/env bash
# Compute the app version (see scripts/app-version.sh) and write it into
# tauri.conf.json + Cargo.toml (idempotent — no-op when already current).
#
# The version is based on a release tag (vX.Y.Z) or the explicit VERSION file,
# plus the commits since that base was set. It is NOT only the commit count:
# a shortened or shallow history can count fewer commits than the installed
# version, and a version that does not rise makes the updater answer "up to
# date" and the deploy ledger refuse a repeat.
#
# THEDOREY_VERSION overrides the computed value (used by deploy-headless.sh,
# which computes it in the tree being shipped because rsync carries no .git).
#
# Usage: scripts/sync-app-version.sh   (from anywhere; idempotent)
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "${SCRIPT_DIR}/.."

NEXT_VERSION="$(bash "${SCRIPT_DIR}/app-version.sh")"
case "${NEXT_VERSION}" in
    ''|*[!0-9.]*)
        echo "computed app version '${NEXT_VERSION}' is not X.Y.Z" >&2
        exit 1
        ;;
esac

CONF="frontend/src-tauri/tauri.conf.json"
CARGO="frontend/src-tauri/Cargo.toml"

CURRENT="$(node -p "require('./${CONF}').version")"
if [ "${CURRENT}" = "${NEXT_VERSION}" ]; then
    echo "Version already current: ${NEXT_VERSION}"
else
    echo "Version: ${CURRENT} -> ${NEXT_VERSION}"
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
