#!/usr/bin/env bash
# One-shot user-local Android SDK install for Tauri Android builds.
# Installs under ~/Android/Sdk (no sudo). Safe to re-run.
set -euo pipefail
export ANDROID_HOME=$HOME/Android/Sdk
mkdir -p "$ANDROID_HOME/cmdline-tools"

echo "[1/4] downloading cmdline-tools"
curl -fsSL -o /tmp/ct.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
rm -rf /tmp/ct && unzip -q /tmp/ct.zip -d /tmp/ct
rm -rf "$ANDROID_HOME/cmdline-tools/latest"
mv /tmp/ct/cmdline-tools "$ANDROID_HOME/cmdline-tools/latest"
rm -f /tmp/ct.zip

echo "[2/4] accepting licenses"
yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null

echo "[3/4] installing platform-tools, android-34, build-tools 34, NDK 27"
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" \
  "platform-tools" "platforms;android-34" "build-tools;34.0.0" "ndk;27.0.12077973" >/dev/null

echo "[4/4] done"
echo "SDK_INSTALL_DONE"
