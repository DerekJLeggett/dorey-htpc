# Cross-compile image for the Raspberry Pi (aarch64) TheDorey desktop deb.
#
# The toolchain runs NATIVELY on x86_64 and only targets arm64, so no
# qemu/binfmt is required (dev boxes and CI runners here don't have it):
#   * Rust     — aarch64-unknown-linux-gnu target, linker = aarch64-linux-gnu-gcc
#   * C deps   — rusqlite(bundled) et al. via CC_aarch64_unknown_linux_gnu
#   * pkg-conf — PKG_CONFIG_LIBDIR pinned to the arm64 .pc files
#   * node/ng  — the Angular bundle build runs natively (x86_64) against the
#                host's node_modules (mounted in; linux-x64 binaries work)
#
# Base is ubuntu:22.04, NOT debian:bookworm: Debian's gobject-introspection
# multiarch chain (python3:arm64 + build-essential:arm64) is unresolvable in
# a container, while jammy installs the arm64 Tauri dev stack cleanly.
# Jammy webkit2gtk 4.1 (2.40) matches Raspberry Pi OS Bookworm's runtime
# version, and sonames are stable across Bookworm and Trixie.
#
# glibc compatibility: the binary is linked against THIS image's glibc
# (jammy = 2.35), so the produced deb runs on Raspberry Pi OS Bookworm
# AND Trixie (64-bit). The deb declares libc6 (>= 2.35) accordingly —
# see tauri.arm64.conf.json.
#
# Build/run is owned by scripts/build-desktop-deb-arm64.sh; don't docker
# build this by hand (the cargo-home chmod below only matters with the
# named-volume cache that script mounts).
FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates gnupg \
 # Node 22 — jammy ships 12, far too old for Angular 21.
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

# aarch64 cross toolchain + the Tauri/GTK dev stack FOR arm64 (headers and
# pkg-config files only — nothing here is executed for the target).
# python3 is listed explicitly so apt's resolver accepts the
# gobject-introspection:arm64 chain instead of deferring it.
# Native gcc is required too: cargo build scripts (proc-macro2, serde, …)
# are compiled for the HOST and linked with `cc`. libc6-dev provides the host
# CRT objects (Scrt1.o etc.) — --no-install-recommends skips it otherwise.
# Dual-arch apt sources: archive.ubuntu.com carries amd64 only — arm64
# indexes live on ports.ubuntu.com (404s on archive are expected for arm64).
RUN rm -f /etc/apt/sources.list.d/*.sources \
 && { printf 'deb [arch=amd64] http://archive.ubuntu.com/ubuntu jammy main restricted universe multiverse\n'; \
      printf 'deb [arch=amd64] http://archive.ubuntu.com/ubuntu jammy-updates main restricted universe multiverse\n'; \
      printf 'deb [arch=amd64] http://archive.ubuntu.com/ubuntu jammy-backports main restricted universe multiverse\n'; \
      printf 'deb [arch=amd64] http://security.ubuntu.com/ubuntu jammy-security main restricted universe multiverse\n'; \
      printf 'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy main restricted universe multiverse\n'; \
      printf 'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy-updates main restricted universe multiverse\n'; \
      printf 'deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports jammy-security main restricted universe multiverse\n'; \
    } > /etc/apt/sources.list \
 && dpkg --add-architecture arm64 \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      gcc \
      libc6-dev \
      gcc-aarch64-linux-gnu \
      g++-aarch64-linux-gnu \
      pkg-config \
      git \
      xz-utils \
      python3 \
      libwebkit2gtk-4.1-dev:arm64 \
      libgtk-3-dev:arm64 \
      libayatana-appindicator3-dev:arm64 \
      librsvg2-dev:arm64 \
      libssl-dev:arm64 \
 && rm -rf /var/lib/apt/lists/*

# Rust with the aarch64 target. CARGO_HOME is world-writable so the
# named-volume registry cache mounted by build-desktop-deb-arm64.sh works
# for any host UID (containers run as the invoking user to keep bind-mount
# files user-owned — root-owned files in mounts have bitten this repo).
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal \
      --default-toolchain stable \
      --target aarch64-unknown-linux-gnu \
 && chmod -R a+rwX /usr/local/cargo
