#!/usr/bin/env bash
# Build the Raspberry Pi (aarch64) TheDorey desktop .deb — locally, in Docker.
#
#   ./scripts/build-desktop-deb-arm64.sh             # build + stage deb + manifest
#   ./scripts/build-desktop-deb-arm64.sh --publish   # ... and upload it to thedorey.com
#   ./scripts/build-desktop-deb-arm64.sh --shell     # debug shell in the toolchain
#   CROSS_IMAGE=thedorey-cross-arm64 ./scripts/build-desktop-deb-arm64.sh
#
# --publish is the arm64 half of the deploy workflow: that job cannot build this
# deb (it is cross-compiled here), so its downloads/ rsync would never carry a
# linux-aarch64 file. --publish rsyncs the staged deb, its signature and
# latest.json into the box's downloads/ dir and checks the served file's size.
# DEPLOY_HOST / DEPLOY_KEY / DEPLOY_WEB_ROOT override the ssh target, as in
# frontend/scripts/deploy-frontend.sh.
#
# Why cross-compile: the Raspberry Pi 4/5 takes 1-2 h to build the shell;
# an x86_64 box cross-compiles in ~20-30 min (cold) / ~3-5 min (warm cache).
# No qemu/binfmt is involved — the toolchain runs natively on x86_64 and
# only TARGETS arm64 (see docker/cross-arm64/Dockerfile), so this works on
# any dev box or CI runner without binfmt privileges.
#
# What it stages (same convention as build-desktop-deb.sh):
#   frontend/public/downloads/thedorey-desktop-aarch64.deb   (+ .sig when signed)
#   ... and merges the linux-aarch64 entry into latest.json (helper script).
#
# The Angular bundle is built natively (x86_64) inside the container against
# the host's node_modules (bind-mounted, linux-x64 binaries are fine); the
# Rust shell is cross-compiled with a aarch64 linker and arm64 pkg-config.
#
# Signing: pass TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) to also emit the .deb.sig
# and store a real linux-aarch64 signature in latest.json (mirrors the amd64
# path in the deploy workflow). Without a key, everything stages unsigned.
# NOTE: the vars are only forwarded when NON-EMPTY — an empty-but-set
# TAURI_SIGNING_PRIVATE_KEY makes tauri attempt to decode "" as a minisign
# key and abort ("Missing comment in secret key").
#
# glibc floor: tauri.arm64.conf.json declares libc6 (>= 2.36) — the binary is
# linked against bookworm glibc 2.36, so it runs on Raspberry Pi OS Bookworm
# AND Trixie. (The amd64 deb declares >= 2.39 = trixie-only by design.)
set -euo pipefail
cd "$(dirname "$0")/.."

# Parsed before anything is checked or built: a typo is a usage error, not a
# missing-toolchain error.
PUBLISH=0
SHELL_MODE=0
for arg in "$@"; do
    case "$arg" in
        --shell) SHELL_MODE=1 ;;
        --publish) PUBLISH=1 ;;
        *) echo "Unknown argument: $arg" >&2; exit 2 ;;
    esac
done

IMAGE="${CROSS_IMAGE:-thedorey-cross-arm64}"
TARGET="aarch64-unknown-linux-gnu"
# tauri --target puts bundles under target/<triple>/release/bundle (same
# layout the deploy workflow copies the Windows NSIS installer from).
DEB_DIR="frontend/src-tauri/target/${TARGET}/release/bundle/deb"
STAGE_DIR="frontend/public/downloads"
STAGE_DEB="${STAGE_DIR}/thedorey-desktop-aarch64.deb"
CONTAINER_USER="$(id -u):$(id -g)"

if ! command -v docker >/dev/null 2>&1; then
    echo "docker not found — required for the cross toolchain" >&2
    exit 1
fi

# Same version stamp as every other build path (idempotent).
./scripts/sync-app-version.sh
VERSION="$(node -p "require('./frontend/src-tauri/tauri.conf.json').version")"

# Version drift guard (copied from build-desktop-deb.sh).
CARGO_VERSION="$(grep -m1 '^version' frontend/src-tauri/Cargo.toml | sed 's/version = "\(.*\)"/\1/')"
if [ "${CARGO_VERSION}" != "${VERSION}" ]; then
    echo "Version drift: tauri.conf.json=${VERSION} but Cargo.toml=${CARGO_VERSION}" >&2
    exit 1
fi

build_image() {
    echo "== Building cross toolchain image ${IMAGE} (first run: several minutes) =="
    docker build -t "${IMAGE}" docker/cross-arm64
}

# --shell drops into the toolchain for debugging (same mounts as the build).
if [ "$SHELL_MODE" = "1" ]; then
    docker build -q -t "${IMAGE}" docker/cross-arm64 >/dev/null 2>&1 || build_image
    echo "== Toolchain shell (target: ${TARGET}) =="
    exec docker run --rm -it \
        -v "$(pwd)":/work -w /work \
        -e CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
        -e CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
        -e CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
        -e AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar \
        -e PKG_CONFIG_ALLOW_CROSS=1 \
        -e PKG_CONFIG_LIBDIR=/usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig \
        -v thedorey-cargo-home:/usr/local/cargo \
        "${IMAGE}" bash
fi

build_image

# Never ship a previous run's artifacts: the staged deb lives under public/,
# which ng build embeds into the binary (compounding bloat — see
# build-desktop-deb.sh). Clear ALL staged platform artifacts, not just this
# script's own: the arm64 build embeds the amd64 deb just as happily. Same
# for the container's dist/ output.
rm -f "${STAGE_DIR}"/thedorey-desktop-*.deb "${STAGE_DIR}"/thedorey-desktop-*.deb.sig \
      "${STAGE_DIR}"/thedorey-server-*.deb
rm -rf frontend/dist

# Container runs as the invoking user (user-owned outputs), with a named
# volume for the cargo registry so repeat builds skip the crate downloads.
# The deb files under target/ are user-owned too; frontend/node_modules stays
# host-owned (npm writes there from the container — chown if npm ci is ever
# needed inside).
# Without the deploy secret, tauri refuses to bundle updater artifacts
# ("a public key has been found, but no private key") — same local-build
# fallback as build-desktop-deb.sh: createUpdaterArtifacts=false so the deb
# stages unsigned and the manifest's linux-aarch64 signature stays empty.
SIGNING_CONFIG=''
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    SIGNING_CONFIG='{"bundle":{"createUpdaterArtifacts":false}}'
fi

# rustc gets a generous stack per codegen thread instead of the 8 MiB default:
# this crate's cross compile SIGSEGVs inside LLVM's SCCP solver at the default
# size ("rustc interrupted by SIGSEGV", with the same hint printed) — a stack
# exhaustion in LLVM, not a compiler bug to chase. Harmless when unneeded.
#
# 128 MiB is rustc's own hint, and it is the same number every other leg of
# this crate now pins (build-desktop-deb.sh, build-server-deb.sh): 64 MiB was
# enough here and then stopped being enough on the server leg (media-box
# 2026-11-03), so the value is kept equal across the legs rather than tuned per
# script — a lower one here would just be the next crash waiting for a diff.
# Override with RUST_MIN_STACK in the environment if a box ever needs more.
echo "== Building Angular bundle + cross-compiling the shell for aarch64 =="
docker run --rm \
    -v "$(pwd)":/work -w /work/frontend \
    -e CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    -e CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
    -e CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
    -e AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar \
    -e PKG_CONFIG_ALLOW_CROSS=1 \
    -e PKG_CONFIG_LIBDIR=/usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig \
    -v thedorey-cargo-home:/usr/local/cargo \
    -e SIGNING_CONFIG="${SIGNING_CONFIG}" \
    -e RUST_MIN_STACK="${RUST_MIN_STACK:-4294967296}" \
    ${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+-e TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD}"} \
    --user "${CONTAINER_USER}" \
    "${IMAGE}" \
    bash -euo pipefail -c '
        if [ ! -d node_modules ]; then
            echo "frontend/node_modules missing — run npm install on the host first" >&2
            exit 1
        fi
        # The Angular bundle first: generate_context! embeds ../dist, and this
        # script deletes dist/ just above (the tauri beforeBuildCommand has
        # not run yet — the server binary is built by hand).
        echo "== Building the Angular bundle"
        npm run build:tauri
        # Then the headless service binary: the deb copies it to
        # /usr/bin/thedorey-server (tauri.arm64.conf.json deb.files) and fails
        # on a missing source. No webview, no WebKit, no display — the same app
        # on Tauri no-op runtime, so this leg has fewer system deps than the
        # desktop build that follows.
        echo "== Cross-compiling the headless server binary (no webview)"
        ( cd src-tauri && cargo build --release --target '"${TARGET}"' \
            --no-default-features --features server,custom-protocol \
            --bin thedorey-server )
        npx tauri build --target '"${TARGET}"' --config src-tauri/tauri.arm64.conf.json ${SIGNING_CONFIG:+--config "$SIGNING_CONFIG"} --bundles deb
    '

DEB="$(ls -t "${DEB_DIR}"/TheDorey_"${VERSION}"_arm64.deb 2>/dev/null | head -n1 || true)"
[ -n "${DEB}" ] || { echo "No TheDorey_${VERSION}_arm64.deb found in ${DEB_DIR}" >&2; exit 1; }

mkdir -p "${STAGE_DIR}"
cp -f "${DEB}" "${STAGE_DEB}"
echo "Staged: ${STAGE_DEB}"

# Updater signature + manifest entry (linux-aarch64), merged — the amd64 deb
# and Windows entries staged by other builds are preserved.
LINUX_SIG=""
if [ -f "${DEB}.sig" ]; then
    cp -f "${DEB}.sig" "${STAGE_DEB}.sig"
    LINUX_SIG="${DEB}.sig"
    echo "Staged: ${STAGE_DEB}.sig (updater signature)"
fi
node scripts/stage-updater-manifest.mjs "${VERSION}" linux-aarch64 "thedorey-desktop-aarch64.deb" ${LINUX_SIG:+"${LINUX_SIG}"}

# The same two steps the deploy workflow runs for downloads/, from the only
# place that can produce this file: stage on the box, elevate into the
# root-owned docroot, then read the result back over HTTPS. Nothing is
# published unless the build succeeded above.
if [ "$PUBLISH" = "1" ]; then
    PUB_HOST="${DEPLOY_HOST:?set DEPLOY_HOST=user@host}"
    PUB_KEY="${DEPLOY_KEY:-$HOME/.ssh/id_ed25519}"
    WEB_ROOT="${DEPLOY_WEB_ROOT:-/var/www/html}"
    REMOTE_STAGE="/tmp/downloads-publish-$$"
    URL="https://thedorey.com/downloads/thedorey-desktop-aarch64.deb"
    FILES=("${STAGE_DEB}" "${STAGE_DIR}/latest.json")
    if [ -f "${STAGE_DEB}.sig" ]; then
        FILES+=("${STAGE_DEB}.sig")
    fi

    [ -f "$PUB_KEY" ] || { echo "Deploy key $PUB_KEY not found (set DEPLOY_KEY)" >&2; exit 1; }
    command -v scp >/dev/null 2>&1 || { echo "scp not found — needed for --publish" >&2; exit 1; }

    echo "== Publishing to ${PUB_HOST}:${WEB_ROOT}/downloads"
    SSH_OPTS=(-o BatchMode=yes -i "$PUB_KEY")
    ssh "${SSH_OPTS[@]}" "$PUB_HOST" "mkdir -p '$REMOTE_STAGE'"
    scp "${SSH_OPTS[@]}" "${FILES[@]}" "$PUB_HOST:$REMOTE_STAGE/"
    # No --delete: the amd64 deb, the Windows setup and the legacy files in
    # downloads/ are published by other builds and must survive this one.
    ssh "${SSH_OPTS[@]}" "$PUB_HOST" \
        "sudo mkdir -p '$WEB_ROOT/downloads' \
         && sudo rsync -a '$REMOTE_STAGE/' '$WEB_ROOT/downloads/' \
         && sudo chown -R www-data:www-data '$WEB_ROOT/downloads' \
         && rm -rf '$REMOTE_STAGE'"

    LOCAL_SIZE="$(wc -c < "$STAGE_DEB" | tr -d ' ')"
    LIVE_SIZE="$(curl -sI --max-time 30 "$URL" | tr -d '\r' | awk 'tolower($1) == "content-length:" { print $2 }' | tail -n1)"
    CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$URL")"
    echo "${CODE:-none}  ${URL}  (${LIVE_SIZE:-?} bytes live, ${LOCAL_SIZE} staged)"
    if [ "$CODE" != "200" ] || [ "$LIVE_SIZE" != "$LOCAL_SIZE" ]; then
        echo "Publish check failed: expected 200 and ${LOCAL_SIZE} bytes, got ${CODE:-none} and ${LIVE_SIZE:-no content-length}." >&2
        exit 1
    fi

    # The updater reads the manifest, not the file: the arm entry has to be the
    # one this build just wrote, or a Pi keeps seeing the old version.
    curl -fsS --max-time 30 https://thedorey.com/downloads/latest.json | VERSION="$VERSION" node -e '
      const version = process.env.VERSION;
      let body = "";
      process.stdin.on("data", (c) => (body += c));
      process.stdin.on("end", () => {
        const m = JSON.parse(body);
        const arm = m.platforms && m.platforms["linux-aarch64"];
        if (!arm) { console.error("latest.json has no linux-aarch64 entry"); process.exit(1); }
        if (m.version !== version) {
          console.error("latest.json is v" + m.version + ", this build is v" + version);
          process.exit(1);
        }
        console.log("live latest.json: v" + m.version + ", linux-aarch64 " + (arm.signature ? "signed" : "unsigned"));
      });
    '
    # This publish rewrote latest.json for every platform at once. The amd64
    # deb and the Windows setup come from other builds, so the only way this
    # build can break them is by publishing a manifest that points somewhere
    # dead — check every link it now carries, not just the arm one.
    PLATFORMS="$(curl -fsS --max-time 30 https://thedorey.com/downloads/latest.json | node -e '
      let body = "";
      process.stdin.on("data", (c) => (body += c));
      process.stdin.on("end", () => {
        const m = JSON.parse(body);
        for (const [name, entry] of Object.entries(m.platforms || {})) {
          if (entry && entry.url) console.log(name + " " + entry.url);
        }
      });
    ')"
    BAD_PLATFORM=0
    CHECKED_PLATFORMS=0
    while read -r platform url; do
        [ -n "$url" ] || continue
        CHECKED_PLATFORMS=$((CHECKED_PLATFORMS + 1))
        PCODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$url")"
        echo "  ${PCODE:-none}  ${platform}  ${url}"
        [ "$PCODE" = "200" ] || BAD_PLATFORM=1
    done <<< "$PLATFORMS"
    if [ "$CHECKED_PLATFORMS" = "0" ]; then
        echo "Publish check failed: the live latest.json lists no platform download to verify." >&2
        exit 1
    fi
    if [ "$BAD_PLATFORM" != "0" ]; then
        echo "Publish check failed: an installer link in latest.json does not answer 200 (see above) — the updaters on that platform are left with a dead download." >&2
        exit 1
    fi
    echo "Published v${VERSION} (aarch64)."
fi

echo
echo "Pi install: scp ${STAGE_DEB} pi: && ssh pi sudo dpkg -i thedorey-desktop-aarch64.deb"
# dpkg only REPLACES the file: the deb has no maintainer script, so a running
# app keeps the OLD binary in memory until the unit is restarted (bench
# 2026-10-29: a fresh 0.2.335 install still answered `3840x2160` on About —
# the previous build's answer — for 96 minutes). Restart the unit after the
# install, whichever one owns the app on that box.
echo "Restart:    ssh pi sudo systemctl restart thedorey-kiosk"
echo "            (headless box: ssh pi systemctl --user restart thedorey-headless)"
echo "Deploy:     ./scripts/build-desktop-deb-arm64.sh --publish  (build + uploads this deb)"
