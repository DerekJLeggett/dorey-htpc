# Changelog

All notable changes to TheDorey are recorded here by release. The version is the
app version shown on **About** (a release tag or the `VERSION` file, plus
commits since that base). Older releases that
predate this file are in the git history and on GitHub Releases.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Drive: a solo street's physics sandbox. Detailed 3D cones, barrels, crates and
  road barriers are laid along the route in clusters (slalom, barrels, a crate
  stack, a barrier), each a Rapier rigid body the car pushes and topples. A
  knocked prop can hit its neighbours, and the course resets on "Drive again".
  Glancing blows spin props, drums roll into one another and a stacked crate
  wall breaks apart. Each material has its own impact sound.
- Multiplayer free driving shares the sandbox. Drivers can knock drums,
  cones, crates and barriers into one another and hear nearby impacts.
  Rejoining restores the props where the room left them.
- Multiplayer races now have alternating banks of props on straights.
  Debris stays in play between laps. Bots watch for rolling objects,
  check for cars alongside and slow down if the road is blocked.
- USS Arizona now fires a rolling broadside with fading echoes. A direct shell
  hit has its own metallic crash and identifies the ship in the driver's HUD.
- Drive: the USS Arizona is drawn in more detail — hull number 39 on both
  bows, both anchor chains out to the lake, a boot-topping band, scuttles,
  forecastle fittings, turret rangefinder hoods and blast bags, bridge
  windows, a fire-control director, funnel bands and searchlights, mast
  rigging, davits and a jackstaff.
- Drive: city streets carry more urban detail — working traffic signals that
  cycle green, amber and red at signalised junctions, street-name blades at
  crossings, overhead freeway guide and exit signs on two-leg gantries,
  OpenStreetMap planters as 3D stone boxes with shrubs, tree trunks under
  street canopies, and 3D fire hydrants. Medians and verges tagged as green
  areas are painted on the ground under them.
- Drive: single-shot sounds have more layers — roof turret, Gatling and police
  paintball shots, wall, traffic and street-prop collisions, hydrant water,
  jump launch and wreck. `window.__driveSounds` logs the new events.
- Diagnostics page: a "Save report to file" button downloads the report as a
  `.txt` file, an auto-refresh switch repeats the checks every 30 seconds, and
  each red (Check) row now shows a short hint on what to do next. The hint is
  also included in the copied and saved report.
- Weekly full live run (`scripts/full-live-nightly.sh`, `full-live-nightly.service`
  and `.timer`): one scheduled Playwright run on the box covers the live app
  suite through `127.0.0.1` with one worker, no video and
  `THEDOREY_PURSUIT_BENCH=1`, plus the My-Lineup playback and pause-hold specs
  through the remote config's lineup project. Tests that still skip are listed
  with their reasons in `live-full-out/skipped.md`, with new skips marked
  against the previous run.
- Backup & Restore on About → Connection & Storage: one press downloads one
  JSON file with the box's profiles, favourites, subscriptions, tuner mappings,
  schedule, series rules, recording list and settings (no API keys and no
  media). Restoring a picked file asks for a second press, keeps a copy of the
  current data in the `backups` folder, and replaces the data in one
  transaction, so a bad file changes nothing.
- README section on deployment shapes: headless service, Wayland kiosk with
  native or browser client, Tauri shell app, LAN browser access and optional
  VNC desktops.
- Diagnostics page (`/diagnostics`, in the More menu and linked from About):
  host load and disk, tuners, media store, Ollama and update state, plus a
  copyable report with a fallback text box when the clipboard is refused.
- World view: compass ring and elevation ladder, keyless clouds, rain radar,
  wind arrows and freeway markers, and a farthest-heard aircraft record per
  profile.
- Drive: single-shot sounds for the boss and the battleship, a
  `window.__driveSounds` debug log of one-shot sounds, and a Playwright spec
  that a solo fire press logs `shot`.
- Kiosk streaming windows: a streaming tile or voice command on the browser
  kiosk opens the site in its own Chromium window, so the app, voice and phone
  remote stay loaded behind it. Home closes the window again.
- Phone remote: Home button, and remote keys now drive an open in-app browser
  window (Home closes it). Remote clicks over the LAN arrive at once instead
  of waiting in an 8 KiB write buffer.
- Drive rooms: players join and respawn at spread points along the route
  instead of piling on the first point; cars are drawn at the pose track's
  sampled position between room snapshots.
- LAN gateway: gzip, ETag/304 and immutable caching for content-hashed static
  assets; an `adsb_stop` from a LAN tab is refused.
- Nightly explorer crawls and axe-checks both the light and dark themes, and
  keeps a separate history for each.

### Changed

- Split pure helpers out of the four largest files: camera and look math
  (`city-drive-camera.util.ts`), radar/tile/bounds geometry
  (`drive-geometry.util.ts`), show cast and metadata formatting
  (`show-details.util.ts`), and caption text parsing (`media_captions.rs`).
  Behaviour is unchanged.
- Frontend toolchain updated to Angular 22.3 and TypeScript 6.0 (the Angular
  migrations updated `provideHttpClient` with `withXhr()` and marked eager
  change detection explicitly). The unused `vosk-browser` package is removed,
  so `npm audit` reports 0 vulnerabilities.
- `Cargo.lock` refreshed within the existing version ranges; weekly Dependabot
  checks now cover npm (`frontend`), Cargo (`frontend/src-tauri`), Maven
  (`api-tests`) and GitHub Actions. CI runs `npm audit --audit-level=high`,
  and a new `rust-tests` job runs `cargo test --lib --locked` on Ubuntu with
  the Tauri Linux headers.
- `tiny_http` is vendored under `frontend/src-tauri/vendor/tiny_http` with its
  HTTPS backend patched from rustls 0.20 + ring 0.16 to rustls 0.23, which the
  app already builds for reqwest. This closes GitHub's remaining `ring` and
  `rustls` alerts; the `lan-tls` feature still builds and works the same way.
- Initial bundle: removed the unused Leaflet JavaScript and CSS and the
  Bootstrap JavaScript bundle from the page (the built main chunk is 180 KB).
- YouTube history rows are normalised, so the shell's flat rows and the nested
  rows older pages used both read the same way.
- The Phoenix drive preset is now at Tempe Town Lake, inside the USS Arizona's
  gun reach, and the drive seed matches.
- Radio's record button uses the box's recorder when a shell is available and
  shows the native recording state; IPTV's guide says why it is empty when a
  language filter matches nothing and offers Show all languages.
- The explorer click walk uses accessible names and re-finds a control right
  before pressing it.

### Fixed

- Release versioning now starts from a release tag (`vX.Y.Z`) or the explicit
  `VERSION` file, plus the commits since that base, instead of only the git
  commit count. A shortened or shallow history can no longer put the version
  below the installed one (the last deploy warned that 35 commits did not
  pass `0.2.1063`). `VERSION` is set to `0.2.1064`; CI, the deb builds and
  the Docker image stamp from the same `scripts/app-version.sh`, and
  `deploy-headless.sh` passes that version to the build. A deploy now refuses
  a version already in the box ledger or not newer than the installed
  package, and names the fix.
- README promo video now uses a GitHub-hosted attachment, so GitHub shows an
  inline video player.
- Header tab colours now switch without a fade, so the accessibility gate no
  longer catches a low-contrast midpoint during route load.
- Home dashboard activity unit test no longer fails just after local midnight.
- Accessibility labels for the home link, profile chip and phone-remote volume
  buttons; contrast fixes in Upcoming, Home, Grocery, Twitch and the
  recordings list; the resumed button is no longer nested in the show tile.
- A profile choice is kept across a transient IPC failure instead of falling
  back to Default.
- The world AZ 511 spec finds its coordinate fields by label (the inputs now
  have `world-lat` and `world-lon` ids).
- Windows CI fixes: Python tests run with UTF-8 stdio, the lineup nightly
  compares real paths, and the issues script prints forward-slash paths.
- Flaky e2e fixes: the About parity test waits for `domcontentloaded`, and the
  app shell and airliner mesh tests have 20 s timeouts.
- Removed an unused `scheduleRecording` stub and an empty TODO comment.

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
