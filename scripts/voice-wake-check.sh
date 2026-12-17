#!/usr/bin/env bash
# Speak a wake phrase at a RUNNING app and say whether the assistant woke.
#
#   ./scripts/voice-wake-check.sh                          # http://127.0.0.1:8780
#   ./scripts/voice-wake-check.sh http://media-box:8780        # another box
#   THEDOREY_WAKE_PHRASE="okay dorey" ./scripts/voice-wake-check.sh
#
# Needs: node and this checkout's frontend/node_modules (Playwright + a
# Chromium build). The app must already be serving `url` — on a kiosk box that
# is the gateway on :8780, and the box's own microphone is not used: a recorded
# phrase is replayed through Chromium's fake capture device, so a run is
# deterministic and needs no speech engine. espeak-ng and ffmpeg are needed only
# to synthesise a different phrase (THEDOREY_WAKE_PHRASE). Exits 0 awake, 1
# dormant, 2 the browser has no capture stack, 3 something is missing. See
# voice-wake-check.cjs for why.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)

if [ ! -d "$ROOT/frontend/node_modules/playwright" ]; then
    echo "frontend/node_modules/playwright is missing — run: ( cd $ROOT/frontend && npm install )" >&2
    exit 3
fi
command -v node >/dev/null 2>&1 || { echo "node is missing" >&2; exit 3; }
if [ -n "${THEDOREY_WAKE_PHRASE:-}" ] && [ -z "${THEDOREY_WAKE_WAV:-}" ]; then
    # Synthesising a different phrase is the only path that needs these.
    need=""
    command -v espeak-ng >/dev/null 2>&1 || command -v espeak >/dev/null 2>&1 || need="espeak-ng"
    command -v ffmpeg >/dev/null 2>&1 || need="$need ffmpeg"
    [ -z "$need" ] || { echo "THEDOREY_WAKE_PHRASE needs$need (or pass THEDOREY_WAKE_WAV)" >&2; exit 3; }
fi

# ESM would not walk up from here; CommonJS resolution honours NODE_PATH, which
# is what lets the bench live in scripts/ instead of beside node_modules.
NODE_PATH="$ROOT/frontend/node_modules${NODE_PATH:+:$NODE_PATH}" \
    exec "${NODE:-node}" "$ROOT/scripts/voice-wake-check.cjs" "$@"
