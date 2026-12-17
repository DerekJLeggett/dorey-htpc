#!/usr/bin/env bash
# aarch64 cross build of the SERVER-ONLY package.
#
# Kept as its own entry point because that is how the docs, the Pi deploy and
# CI refer to it; the implementation — and the native (no-Docker) path — lives
# in build-server-deb.sh, so the two cannot drift apart.
#
#   ./scripts/build-server-deb-arm64.sh        # build + stage the deb
set -euo pipefail
exec "$(dirname "$0")/build-server-deb.sh" --arm64 "$@"
