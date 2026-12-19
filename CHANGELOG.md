# Changelog

All notable changes to TheDorey are recorded here by release. The version is the
app version shown on **About** (`0.2.<commit count>`). Older releases that
predate this file are in the git history and on GitHub Releases.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- README section on deployment shapes: headless service, Wayland kiosk with
  native or browser client, Tauri shell app, LAN browser access and optional
  VNC desktops.

### Fixed

- README promo video now uses a GitHub-hosted attachment, so GitHub shows an
  inline video player.
- Header tab colours now switch without a fade, so the accessibility gate no
  longer catches a low-contrast midpoint during route load.
- Home dashboard activity unit test no longer fails just after local midnight.

## [0.2.1032] - 2026-12-18

### Added

- Adaptive live TV streaming for OTA channels on VAAPI hardware: one ffmpeg
  process produces an HLS master playlist with three renditions (`live`, `mid`,
  `lo`), width-capped and never upscaled. `THEDOREY_OTA_ADAPTIVE=0`/`1` gives a
  manual override, and software encoding stays off by default.
- Ranked master playlist bandwidth for the adaptive ladder, so players can
  choose between the three rungs.
- HLS anchoring for adaptive playlist and fragment requests over the LAN
  gateway, including encoded session paths.
- Player-size level capping for encoded playlists on LAN clients, so phones
  choose a lower rendition.
- About switch to turn automatic update checks off or on.
- Headless Docker server image (`linux/amd64` and `linux/arm64`) with a GitHub
  Container Registry workflow.
- REST Assured API tests, browser security gate, local CI runner, nightly parity
  scripts and extra unit/e2e coverage.
- 55-second promo video, poster, README screenshots, system requirements, disk
  usage tables and deployment notes.

### Changed

- README now lists all product features in one section and links to this
  changelog.
- App version stamped to `0.2.1032`.

### Fixed

- Adaptive live master playlist listed all rungs with the audio-only bandwidth;
  each rung now declares its bitrate cap.
- DVR continuation captures retry for the rest of the airing instead of
  finalizing a stub after one failed retune.
- IPTV/live stream recording retries a failed playlist fetch with backoff
  instead of discarding the segments already recorded.
- HLS fragment and playlist anchoring no longer double-escapes percent-encoded
  names.
- Drive recording keeps the map repainting so WebGL captures contain frames.
- Music library warms artist artwork when the grid loads.
- Twitch embedded player falls back to `localhost` when the page hostname is
  empty.
- Accessibility contrast fixes for note code snippets and error text, TV-mode
  bottom padding, and a scrollable TV menu.
- Corrected the Ollama LAN test fixture address.
