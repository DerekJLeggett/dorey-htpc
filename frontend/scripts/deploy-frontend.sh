#!/usr/bin/env bash
#
# Deploy the Angular frontend to the production web root (/var/www/html on
# $DEPLOY_HOST).
#
# Strategy:
#   1. Build (unless SKIP_BUILD=1) and package ./dist
#   2. Upload to a staging dir on the server
#   3. Snapshot the current web root as a timestamped backup (rollback point)
#   4. Swap in the new build, then restore any pre-existing remote-only root
#      files/dirs the Angular build doesn't produce (env.js, landing.html,
#      channel logos, pose-coach/, worklets/, ...)
#
# Usage:
#   ./scripts/deploy-frontend.sh              # build + deploy
#   SKIP_BUILD=1 ./scripts/deploy-frontend.sh # deploy the existing ./dist
#   ./scripts/deploy-frontend.sh --skip-build # same as SKIP_BUILD=1
#
set -euo pipefail

PROD_HOST="${DEPLOY_HOST:?set DEPLOY_HOST=user@host}"
PROD_KEY="${DEPLOY_KEY:-$HOME/.ssh/id_ed25519}"
WEB_ROOT="${DEPLOY_WEB_ROOT:-/var/www/html}"
STAGE_DIR="/home/admin/frontend-stage-$$"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="/var/www/html.bak-$STAMP"

SKIP_BUILD="${SKIP_BUILD:-0}"
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."

SSH="ssh -o BatchMode=yes -i $PROD_KEY"

# Privilege escalation: CI runners may run as root (no sudo binary) while the
# interactive box needs sudo to write /var/www/html.
SUDO="sudo"
if [[ $(id -u) -eq 0 ]] || ! command -v sudo >/dev/null 2>&1; then
  SUDO=""
fi

if [[ "$SKIP_BUILD" != "1" ]]; then
  echo "==> Building production bundle..."
  npx ng build --configuration production
fi

if [[ ! -f dist/index.html ]]; then
  echo "ERROR: dist/index.html not found. Run a build first." >&2
  exit 1
fi

echo "==> Packaging dist..."
TARBALL="/tmp/frontend-dist-$STAMP.tgz"
tar czf "$TARBALL" -C dist .

echo "==> Uploading to $PROD_HOST..."
scp -o BatchMode=yes -i "$PROD_KEY" "$TARBALL" "$PROD_HOST:/tmp/frontend-dist.tgz"

echo "==> Staging, backing up, and swapping on $PROD_HOST:$WEB_ROOT ..."
# shellcheck disable=SC2086
$SSH "$PROD_HOST" bash -s "$WEB_ROOT" "$BACKUP" "$STAGE_DIR" <<'REMOTE_SCRIPT'
set -euo pipefail
WEB_ROOT="$1"; BACKUP="$2"; STAGE_DIR="$3"

# 1. Unpack the new build into a staging dir and verify it.
rm -rf "$STAGE_DIR" && mkdir -p "$STAGE_DIR"
tar xzf /tmp/frontend-dist.tgz -C "$STAGE_DIR"
test -f "$STAGE_DIR/index.html"

# 2. Snapshot the current web root for rollback.
$SUDO rm -rf "$BACKUP"
$SUDO cp -a "$WEB_ROOT" "$BACKUP"

# 3. Remember which top-level entries are NOT part of the Angular build, so
#    remote-only content (env.js, logos, pose-coach/, worklets/, ...) survives
#    the swap.
find "$WEB_ROOT" -mindepth 1 -maxdepth 1 | sort > /tmp/old-entries.txt
find "$STAGE_DIR" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort > /tmp/new-entries.txt
: > /tmp/remote-only.txt
while IFS= read -r entry; do
  name="$(basename "$entry")"
  # Content-hashed build artifacts (main.<hash>.js, lazy chunks, hashed media)
  # are NOT remote-only content: old-hash leftovers must not be restored, or
  # every deploy would accumulate the previous bundles forever.
  if grep -Eq '(^|[.-])[0-9a-f]{16}\.' <<<"$name"; then
    continue
  fi
  if ! grep -Fxq "$name" /tmp/new-entries.txt; then
    echo "$name" >> /tmp/remote-only.txt
  fi
done < /tmp/old-entries.txt

# 4. Swap in the new build, then restore the remote-only entries from backup.
$SUDO rm -rf "${WEB_ROOT:?}"/*
for name in $(cat /tmp/remote-only.txt); do
  if [[ -e "$BACKUP/$name" ]]; then
    sudo cp -a "$BACKUP/$name" "$WEB_ROOT/$name"
  fi
done
sudo tar xzf /tmp/frontend-dist.tgz -C "$WEB_ROOT"

# 5. Keep ownership/permissions consistent with the web server.
if [[ -n "$SUDO" ]]; then
  $SUDO chown -R www-data:www-data "$WEB_ROOT"
fi
echo "Remote-only entries preserved: $(tr '\n' ' ' < /tmp/remote-only.txt)"
rm -f /tmp/old-entries.txt /tmp/new-entries.txt /tmp/remote-only.txt
rm -rf "$STAGE_DIR" /tmp/frontend-dist.tgz
REMOTE_SCRIPT

echo "==> Verifying deployment..."
INDEX_HASH="$(grep -o 'main\.[a-f0-9]*\.js' dist/index.html | head -1 || true)"
if [[ -n "$INDEX_HASH" ]]; then
  sleep 2
  if curl -fsS --max-time 15 "https://thedorey.com/" | grep -q "$INDEX_HASH"; then
    echo "OK: live site serves $INDEX_HASH"
  else
    echo "WARNING: live site does not yet serve $INDEX_HASH" >&2
  fi
fi

echo "==> Done (host=$PROD_HOST web_root=$WEB_ROOT). Rollback available at $PROD_HOST:$BACKUP"
echo "    Rollback with:"
echo "    $SSH $PROD_HOST \"sudo rm -rf $WEB_ROOT/* && sudo cp -a $BACKUP/. $WEB_ROOT/ && sudo chown -R www-data:www-data $WEB_ROOT\""
