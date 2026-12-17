#!/usr/bin/env bash
# Stage the "wingetless" Windows tuner tools as Tauri sidecar binaries.
#
# Windows cannot winget-install the rtl-sdr/NRSC-5/RDS toolset (winget owns
# ffmpeg and TSDuck — those stay PATH-resolved). Instead the Windows
# installers carry five command-line exes next to the app binary (Tauri
# externalBin / "sidecars", see frontend/src-tauri/tauri.sidecars.conf.json),
# and every radio spawn site resolves them via win_tuner::resolve_tool().
#
# Everything cross-compiles on Linux — NO Windows runner needed — so both
# the updater leg (deploy-frontend.yml windows-installer) and the artifact
# legs (desktop-installers.yml) consume one artifact:
#
#   ./scripts/stage-windows-sidecars.sh            # build into frontend/src-tauri/binaries/
#   ./scripts/stage-windows-sidecars.sh --zip      # …and emit windows-sidecars.tar.gz
#
# CI shape (both workflows): a `windows-sidecars` job on ubuntu-22.04 runs
# this script with --zip and uploads the artifact; the Windows build jobs
# download it, untar into frontend/src-tauri/, and pass
# --config src-tauri/tauri.sidecars.conf.json to `tauri build`.
#
# Sources are PINNED (re-pin deliberately; the import audit re-checks every
# artifact on every run):
#   nrsc5     theori-io/nrsc5       v3.2.0  (support/win-cross-compile vendors
#             static libusb/rtl-sdr/fftw/libao → one self-contained exe)
#   libusb    libusb/libusb         v1.0.30 (autotools static, feeds rtl-sdr)
#   rtl-sdr   osmocom/rtl-sdr       v2.0.3  (STATIC-built tools, incl. winpthread)
#   liquid    jgaeddert/liquid-dsp  v1.7.0  (static, sysroot-installed, feeds redsea)
#   libiconv  gnu libiconv          1.17    (static, iconv support for redsea)
#   nlohmann  nlohmann/json         HEAD    (header-only; vendored via fake .pc)
#   libsndfile libsndfile           1.2.0   (cmake static, external codecs off)
#   redsea    windytan/redsea       v1.3.1  (fully static single exe)
#
# DLL CONTRACT: tauri-bundler copies sidecars stripping the literal
# `-<target>` from the file name and ALWAYS appends .exe for Windows
# (tauri-utils external_binaries()) — DLLs cannot ride as sidecar entries at
# all. Therefore every exe above is linked FULLY STATIC and the audit below
# FAILS the run if anything imports a non-system DLL. The staged file names
# therefore spell `<name>-x86_64-pc-windows-msvc.exe` (→ installs as
# `<name>.exe`), matching externalBin entries "binaries/<name>".
#
# Host prereqs (ubuntu-22.04):
#   sudo apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 \
#     g++-mingw-w64-x86-64 cmake meson ninja-build pkg-config autoconf \
#     automake libtool xz-utils tar gzip git curl
set -euo pipefail
cd "$(dirname "$0")/.."

NRSC5_TAG="${NRSC5_TAG:-v3.2.0}"
RTLSDR_TAG="${RTLSDR_TAG:-v2.0.3}"
LIQUID_TAG="${LIQUID_TAG:-v1.7.0}"
REDSEA_TAG="${REDSEA_TAG:-v1.3.1}"
LIBUSB_TAG="${LIBUSB_TAG:-v1.0.30}"
JSON_REF="${JSON_REF:-v3.11.3}"
ICONV_VER="${ICONV_VER:-1.17}"
SNDFILE_TAG="${SNDFILE_TAG:-1.2.0}"

OUT="frontend/src-tauri/binaries"
WORK="${WORK:-/tmp/windows-sidecars}"
HOST="x86_64-w64-mingw32"
SYSROOT="$( ${HOST}-gcc -print-sysroot 2>/dev/null || true )"
SYSROOT="${SYSROOT:-/usr/${HOST}}"
TRIPLE="x86_64-pc-windows-msvc"
PKGS="${WORK}/pkgconfig"   # assembled pkg-config dir for the cross deps

for probe in "${HOST}-gcc" "${HOST}-g++" cmake meson ninja pkg-config autoconf automake libtoolize tar; do
    command -v "$probe" >/dev/null || { echo "missing prereq: $probe — see the prereqs in the header comment" >&2; exit 1; }
done
# Cross deps resolve through meson 1.x (0.61 e.g. cannot: "Pkg-config binary
# for machine 1 not found"). CI grep: verified with 1.7.0.
major="$(meson --version | cut -d. -f1)"
[ "${major:-0}" -ge 1 ] || { echo "meson >= 1.0 required (got: $(meson --version)) — pip3 install -U meson" >&2; exit 1; }

emit() { # emit <exe-name> <src-file> — file name carries the bundler contract
    [ -f "$2" ] || { echo "stage failed: $2 missing" >&2; exit 1; }
    cp -f "$2" "${OUT}/$1-${TRIPLE}.exe"
    echo "  staged $1-${TRIPLE}.exe (installs as $1.exe)"
}

run() ( cd "$1" && shift && "$@" )      # run <dir> <cmd…> — cd-in-place
log() { tail -40 "$1" >&2; }            # dump a build log on failure

rm -rf "${WORK}"
mkdir -p "${WORK}" "${OUT}" "${PKGS}"
echo "== windows sidecar staging → ${OUT} (work: ${WORK})"

# --------------------------------------------------------------------------
# 1. nrsc5 (HD Radio): THE tool of the HD path, self-contained via upstream's
#    vendored-static cross script (needs only the mingw toolchain + cmake).
echo "-- nrsc5 ${NRSC5_TAG}"
git clone --quiet --depth 1 --branch "${NRSC5_TAG}" https://github.com/theori-io/nrsc5.git "${WORK}/nrsc5"
if ! ( cd "${WORK}/nrsc5" && bash support/win-cross-compile 64 -j4 >build.log 2>&1 ); then
    log "${WORK}/nrsc5/build.log"; exit 1
fi
N="$(find "${WORK}/nrsc5" -name nrsc5.exe | head -1)"
emit nrsc5 "$N"

# --------------------------------------------------------------------------
# 2. libusb v1.0.30: autotools static build (the tagged trees carried no
#    CMake; the rtl-sdr tools link its .a directly).
echo "-- libusb ${LIBUSB_TAG}"
git clone --quiet --depth 1 --branch "${LIBUSB_TAG}" https://github.com/libusb/libusb.git "${WORK}/libusb"
(
    cd "${WORK}/libusb"
    ./bootstrap.sh >build.log 2>&1
    ./configure --host=${HOST} --prefix="${WORK}/libusb-prefix" \
        --enable-static --disable-shared --disable-examples-build --disable-tests-build \
        >>build.log 2>&1 \
    && make -j4 >>build.log 2>&1 && make install >>build.log 2>&1
) || { log "${WORK}/libusb/build.log"; exit 1; }
mkdir -p "${WORK}/libusb-prefix/lib/pkgconfig"
cp "${WORK}/libusb-prefix/lib/pkgconfig/libusb-1.0.pc" "${PKGS}/" 2>/dev/null || true
PKG_CONFIG_LIBDIR="${PKGS}:${PKG_CONFIG_LIBDIR:-}"

# --------------------------------------------------------------------------
# 3. rtl-sdr v2.0.3: STATIC tools (the CMake hardwires the shared target, so
#    the patch below links rtl_* against rtlsdr_static and drags winpthread
#    statically; libusb links via pkg-config on the prebuilt static .a).
echo "-- rtl-sdr ${RTLSDR_TAG}"
git clone --quiet --depth 1 --branch "${RTLSDR_TAG}" https://github.com/osmocom/rtl-sdr.git "${WORK}/rtl-sdr"
sed -i "${WORK}/rtl-sdr/src/CMakeLists.txt" \
    -e 's/target_link_libraries(rtl_sdr rtlsdr/target_link_libraries(rtl_sdr rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_tcp rtlsdr/target_link_libraries(rtl_tcp rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_test rtlsdr/target_link_libraries(rtl_test rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_fm rtlsdr/target_link_libraries(rtl_fm rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_power rtlsdr/target_link_libraries(rtl_power rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_adsb rtlsdr/target_link_libraries(rtl_adsb rtlsdr_static/' \
    -e 's/target_link_libraries(rtl_eeprom rtlsdr/target_link_libraries(rtl_eeprom rtlsdr_static/' \
    -e 's/^\(target_link_libraries(rtl_[a-z]* rtlsdr_static\)/\1 -Wl,-Bstatic -l:libwinpthread.a/' \
    || exit 1
(
    cd "${WORK}/rtl-sdr"
    PKG_CONFIG_PATH="${PKGS}:${PKG_CONFIG_PATH:-}" \
    cmake -S . -B build -DCMAKE_SYSTEM_NAME=Windows \
        -DCMAKE_C_COMPILER=${HOST}-gcc \
        -DCMAKE_INSTALL_PREFIX="${WORK}/rtlsdr-prefix" \
        -DBUILD_STATIC_LIBS=ON -DINSTALL_UDEV_RULES=OFF \
        -DCMAKE_EXE_LINKER_FLAGS="-static" \
        >build.log 2>&1 \
    && cmake --build build -j4 >>build.log 2>&1 \
    && cmake --install build >>build.log 2>&1
) || { log "${WORK}/rtl-sdr/build.log"; exit 1; }
emit rtl_fm    "${WORK}/rtlsdr-prefix/bin/rtl_fm.exe"
emit rtl_test  "${WORK}/rtlsdr-prefix/bin/rtl_test.exe"
emit rtl_power "${WORK}/rtlsdr-prefix/bin/rtl_power.exe"

# --------------------------------------------------------------------------
# 4. liquid-dsp v1.7.0 (static) — installed into the mingw SYSROOT because
#    redsea's meson probes it with cc.find_library('liquid') (default paths).
#    Two upstream-blessed configure.ac patches (same as redsea's own CI): a
#    `-lc` check and sys/resource.h are POSIX-only and fail cross targets.
echo "-- liquid-dsp ${LIQUID_TAG} (sysroot: ${SYSROOT})"
git clone --quiet --depth 1 --branch "${LIQUID_TAG}" https://github.com/jgaeddert/liquid-dsp.git "${WORK}/liquid"
sed -i \
    -e 's/^AC_CHECK_LIB(\[c\],\[main\],\[\],\[AC_MSG_ERROR(Could not use standard C library)\],   \[\])$//' \
    -e 's|sys/resource\.h ||' \
    "${WORK}/liquid/configure.ac" || exit 1
(
    cd "${WORK}/liquid"
    ./bootstrap.sh >build.log 2>&1
    ./configure --host=${HOST} --prefix="${SYSROOT}" >>build.log 2>&1 \
    && make -j4 >>build.log 2>&1 && sudo make install >>build.log 2>&1
) || { log "${WORK}/liquid/build.log"; exit 1; }

# --------------------------------------------------------------------------
# 5. redsea v1.3.1 (RDS PS names): meson cross build, fully static. Deps:
#      - libiconv (autotools static, tarball)
#      - libsndfile 1.2.0 (cmake static, external codecs off — redsea reads WAV)
#      - nlohmann_json (header-only; a vendored-header . impersonates the .pc)
echo "-- libiconv ${ICONV_VER}"
curl -sL -o "${WORK}/libiconv.tar.gz" \
    "https://ftp.gnu.org/pub/gnu/libiconv/libiconv-${ICONV_VER}.tar.gz"
mkdir -p "${WORK}/iconv-prefix"
( cd "${WORK}" && tar xzf libiconv.tar.gz \
  && cd "libiconv-${ICONV_VER}" \
  && ./configure --host=${HOST} --prefix="${WORK}/iconv-prefix" \
      --enable-static --disable-shared >build.log 2>&1 \
  && make -j4 >>build.log 2>&1 && make install >>build.log 2>&1 ) \
    || { log "${WORK}/libiconv-${ICONV_VER}/build.log"; exit 1; }

echo "-- libsndfile ${SNDFILE_TAG}"
git clone --quiet --depth 1 --branch "${SNDFILE_TAG}" https://github.com/libsndfile/libsndfile.git "${WORK}/libsndfile"
(
    cd "${WORK}/libsndfile"
    cmake -S . -B build -DCMAKE_SYSTEM_NAME=Windows \
        -DCMAKE_C_COMPILER=${HOST}-gcc -DCMAKE_CXX_COMPILER=${HOST}-g++ \
        -DCMAKE_INSTALL_PREFIX="${WORK}/sndfile-prefix" -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=OFF -DBUILD_PROGRAMS=OFF -DBUILD_EXAMPLES=OFF \
        -DBUILD_TESTING=OFF -DENABLE_EXTERNAL_LIBS=OFF -DENABLE_MPEG=OFF \
        >build.log 2>&1 \
    && cmake --build build -j4 >>build.log 2>&1 \
    && cmake --install build >>build.log 2>&1
) || { log "${WORK}/libsndfile/build.log"; exit 1; }

echo "-- nlohmann_json ${JSON_REF} (headers only)"
git clone --quiet --depth 1 --branch "${JSON_REF}" https://github.com/nlohmann/json.git "${WORK}/json"
mkdir -p "${WORK}/json-prefix/include" "${PKGS}"
cp -r "${WORK}/json/include/." "${WORK}/json-prefix/include/"
cat > "${PKGS}/nlohmann_json.pc" <<EOF
prefix=${WORK}/json-prefix
includedir=\${prefix}/include

Name: nlohmann_json
Description: header-only json (vendored headers for the sidecar staging)
Version: ${JSON_REF#v}
Cflags: -I\${includedir}
Libs:
EOF

cat > "${WORK}/mingw-cross.txt" <<EOF
[host_machine]
system = 'windows'
cpu_family = 'x86_64'
cpu = 'x86_64'
endian = 'little'
[binaries]
c = ['${HOST}-gcc']
cpp = ['${HOST}-g++']
ar = ['${HOST}-ar']
strip = ['${HOST}-strip']
pkg-config = ['pkg-config']
[built-in options]
c_args = ['-I${WORK}/iconv-prefix/include']
cpp_args = ['-I${WORK}/iconv-prefix/include']
c_link_args = ['-L${WORK}/iconv-prefix/lib', '-static-libgcc', '-static']
cpp_link_args = ['-L${WORK}/iconv-prefix/lib', '-static-libgcc', '-static-libstdc++', '-static']
EOF

echo "-- redsea ${REDSEA_TAG}"
git clone --quiet --depth 1 --branch "${REDSEA_TAG}" https://github.com/windytan/redsea.git "${WORK}/redsea"
(
    cd "${WORK}/redsea"
    PKG_CONFIG_PATH="${PKGS}:${WORK}/sndfile-prefix/lib/pkgconfig:${PKG_CONFIG_PATH:-}" \
    meson setup build --cross-file "${WORK}/mingw-cross.txt" \
        --buildtype=release --default-library=static >meson.log 2>&1 \
    && ninja -C build >>meson.log 2>&1
) || { log "${WORK}/redsea/meson.log"; exit 1; }
emit redsea "${WORK}/redsea/build/redsea.exe"

# --------------------------------------------------------------------------
# 6. Audit: every staged exe must import NOTHING beyond the Windows system
#    DLL set (a missed dependency here is a dotted About row or an unbuildable
#    installer — never let it through silently).
echo "-- import audit"
SYS_RE='^(KERNEL32\.dll|api-ms-|ntdll|USER32\.dll|msvcrt\.dll|msvcp|ucrtbase\.dll|vcruntime|ADVAPI32\.dll|SETUPAPI\.dll|WS2_32\.dll|WINUSB\.dll|WINMM\.dll|ole32\.dll|OLEAUT32\.dll|SHELL32\.dll|cfgmgr32\.dll|POWRPROF\.dll|avrt\.dll)$'
fail=0
for exe in "${OUT}"/*-${TRIPLE}.exe; do
    missing="$( (${HOST}-objdump -p "$exe" 2>/dev/null || echo "") \
        | sed -n 's/^.*DLL Name: //p' | grep -iEv "$SYS_RE" || true)"
    if [ -n "$missing" ]; then
        echo "AUDIT FAIL $(basename "$exe") imports non-system DLLs: $missing" >&2
        fail=1
    fi
done
[ "$fail" -eq 0 ] || { echo "import audit failed — rebuild statically; DLLs cannot ride as sidecars" >&2; exit 1; }

# --------------------------------------------------------------------------
# 7. ship it
if [[ "${1:-}" == "--zip" ]]; then
    tar -czf windows-sidecars.tar.gz -C frontend/src-tauri binaries
    echo "staged artifact: ${PWD}/windows-sidecars.tar.gz"
fi
ls -la "${OUT}"
