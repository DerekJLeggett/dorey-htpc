# TheDorey

**An open, self-hosted alternative to a smart-TV interface or commercial HTPC
front end.** One app gives a living-room screen live TV, radio, IPTV, podcasts,
news feeds, music and recordings — with no account, no ads, no telemetry and no
central server.

It runs on a machine you own (a mini PC, a Raspberry Pi, a laptop), drives a TV
with a 10-foot, remote-friendly UI, and shares the same library with every other
browser on your network.

## Promo video and screenshots

https://github.com/user-attachments/assets/a23ec7fc-48d1-48c5-82dd-3e4afa7c5421

Promo video — silent, H.264 MP4, 1280×720, about 1.9 MB. It is recorded from
the real app. The same MP4 and poster are stored in this repository at
[docs/media/thedorey-promo.mp4](docs/media/thedorey-promo.mp4). Rebuild it with
`cd frontend && npm run promo:video`.

### Screenshots

| | |
|---|---|
| ![TV guide with weather panel](https://github.com/user-attachments/assets/f00a37e7-ccac-4db5-be30-f10e7c0fc06d) | ![Recordings library with posters and series counts](https://github.com/user-attachments/assets/be497a9b-4283-4609-8a08-1741a406442d) |
| ![Search upcoming shows in a 14-day window](https://github.com/user-attachments/assets/e3d63d5f-7d79-4aae-b98f-9f62513dc934) | ![Radio lineup with starred stations](https://github.com/user-attachments/assets/2f9e6f87-3c83-4df5-adee-cdbd4534253f) |
| ![Music library built from radio captures](https://github.com/user-attachments/assets/5c48e8c9-03f5-4a9d-b1f7-3995bd3949cb) | ![Podcast episodes with AI summaries and topics](https://github.com/user-attachments/assets/aa3d1ff7-c562-40ef-83c4-79aafd0d4418) |
| ![Browse and subscribe to podcasts](https://github.com/user-attachments/assets/b2b3546e-1a13-4eb2-9926-622f7306af89) | ![RSS reader with an AI briefing](https://github.com/user-attachments/assets/1125e6e9-c32d-4918-9712-74d904a369d8) |
| ![RSS feed directory](https://github.com/user-attachments/assets/90231b46-7669-4600-813c-1e2a76f2949d) | ![YouTube channels to browse and subscribe](https://github.com/user-attachments/assets/6dfcb560-cbf5-4560-bb74-a128c6e0a1a4) |
| ![3D world view driving with the voice assistant](https://github.com/user-attachments/assets/26073bc4-5d84-4862-a5f7-bc2c6198e9d5) | |

## Features

See [CHANGELOG.md](CHANGELOG.md) for changes by release.

| Area | What you get |
|---|---|
| **Live TV (OTA)** | Over-the-air tuning with a USB DVB/ATSC tuner, channel scan and mapping, PSIP now/next, closed captions (CEA-608) with live translation, and EPG guide data (a paid Schedules Direct subscription is required). On Intel/AMD VAAPI hardware, live TV also sends an adaptive three-rendition HLS ladder so phones and slower LAN links pick a lower bitrate; SD channels are never upscaled. Use `THEDOREY_OTA_ADAPTIVE=0` to turn the ladder off or `1` to force it on for software encoding. |
| **DVR & recordings** | Scheduled and series recordings, tuner-conflict and capacity checks, disk-space guards, retention limits, capture continuation after a failed retune, and a recordings library with posters, artwork, transcripts and AI summaries/tags. Recordings run on the host, not in the browser tab. |
| **IPTV** | Bundled public channel catalog, country/language/category filters, search, favourites, guide (EPG, needs a paid Schedules Direct subscription), live playback and per-channel recording. |
| **Radio** | FM scan with RDS names, HD Radio decoding (title, artist and artwork), internet-radio directory and browsing, rewind buffer, station recordings and lossless capture. |
| **Music library** | Songs split from radio captures into `Artist/Title` files with tags, artist and title browsing, artwork lookup, and playback. |
| **Podcasts** | Browse and subscribe to the bundled Podcast Index directory, background episode download, chapters, resume, optional AI transcripts, summaries and topics, kept episodes, and audio extraction for video episodes. |
| **Feeds & briefings** | RSS feed directory and reader, subscriptions, background fetching, topic cards built from stories and transcribed podcast episodes, and read-aloud morning briefings. |
| **Knowledge index** | Entity and outlet profiles built from subscribed RSS articles and transcribed podcast episodes, with links back to where each mention came from. |
| **YouTube** | Sign in with your own Google account, follow channels, search, star videos, keep playlists and recent history, and play videos in YouTube's own embedded player. |
| **Gaming** | Steam account and game library, plus Twitch channels, games and videos you follow, played in Twitch's own embedded player. |
| **Voice & captions** | Push-to-talk or "hey Dorey" wake word, local speech recognition, local Ollama model for answers, spoken replies and read-aloud text, plus live caption translation and a caption-language choice. |
| **Home & guide** | Home dashboard with weather, local alerts, streaming-service status, recording activity, library statistics, music, podcasts, knowledge index and news; an Upcoming page for the next 30 days with search, genre/rating filters and one-press recording. |
| **Remote & TV browser** | 4-way + OK + Back navigation on a 10-foot TV layout, IR remote key mapping, and a phone-as-remote page reached by QR code. Profiles keep per-person views and settings. |
| **3D world view** | Interactive 3D map with OpenFreeMap basemap and buildings, AWS terrain, Esri satellite imagery, GeoJSON and PMTiles overlays, ADS-B aircraft, and optional Arizona 511 traffic cameras and road weather. |
| **Street drive** | 3D terrain drive with buildings and street-level imagery, solo exploration, multiplayer rooms and races, gamepad/voice controls, and in-app video recording. |
| **RF & signal tools** | Receive-only `scripts/sigint.py` toolkit for scans, surveys, signal identification, direction finding and distance estimates, plus the in-app Signals on the Air spectrum view with a diff against the previous survey. |
| **Car shopper & grocery** | Car shopper with Auto.dev listings, saved searches, starred/watched cars, photos and seller checks; grocery page with Kroger stores, products, deals, cart sign-in, receipts, frequent items and deal watch. |
| **Sharing, updates & deployment** | LAN gateway (HTTP and HTTPS) for every browser on the network, installable PWA with an offline indicator, automatic update checks from GitHub Releases (with an About switch to turn them off), Linux/Windows/macOS desktop packages, a headless server `.deb`, Docker images for amd64/arm64, kiosk setup and an MCP automation server. |

Everything is local-first: catalogs ship inside the app, outbound requests carry
no cookies or viewer fingerprint, and recordings, transcripts and artwork stay
on the host. AI features use a local [Ollama](https://ollama.com) model.

## Ways to run it

You can pick the deployment shape that fits the box. The same backend and the
same UI serve all of these.

| Shape | What runs on the host | What the user sees | Good for |
|---|---|---|---|
| **Headless service** | `thedorey-server` from the server `.deb` (`THEDOREY_DEPLOY_PACKAGE=server bash scripts/deploy-headless.sh --local`) or the Docker image. No display, no Wayland, no WebKit. | Nothing on the host. Every device opens `http://<host>:8780/` in a browser, PWA or TV. | A mini PC, NAS or Pi in a cupboard as a whole-home DVR and media server. |
| **Headless + Wayland kiosk** | The headless service owns the tuners, DVR and LAN gateway. A Wayland compositor (`cage`) on tty1 paints the screen. | The full 10-foot UI on a TV, remote or phone controlled. | A Pi or mini PC connected to the living-room TV. |
| **Tauri shell app** | The desktop package (`the-dorey` on Linux, `.msi`/`.exe` on Windows, `.dmg`/`.app` on macOS). Runs the backend and its own webview window. | A normal desktop window, or full screen. | A laptop or desktop used directly as a media centre. |
| **LAN browser only** | Nothing new: any running host above serves the LAN gateway. | Any browser tab on a phone, tablet, laptop or TV. | Watching or managing from other rooms without installing anything. |

Details for each shape:

- **Headless service** — `the-dorey-server` is the same app on Tauri's no-op
  runtime. It needs no display and no Wayland session. The Docker image runs the
  same binary. Open `http://<host>:8780/` on any LAN device; `:8743` serves HTTPS
  when TLS is configured. `THEDOREY_LAN_PORT=0` turns the gateway off.
- **Wayland kiosk** — `sudo scripts/setup-kiosk.sh` installs a `cage` Wayland
  session on tty1, pins the output mode, masks `getty@tty1` and switches the
  headless user unit off (native client) or on (browser client). Pick the kiosk
  client at install time with `THEDOREY_KIOSK_CLIENT`:
  - `native` (default) — the app's own webview from the desktop package. One
    process.
  - `browser` — Chromium pointing at the LAN gateway, with the headless server
    package as the engine. Use `scripts/install-kiosk-browser.sh` to install
    Chromium, `cage`, `wlr-randr`, `grim`, `curl` and the kiosk in one command.
  `scripts/setup-kiosk.sh` also handles the TV remote: the power key blanks the
  screen while recordings keep running, and `--status`, `--check-screen`,
  `--cycle` and `--remove` manage the box.
- **Tauri shell app** — run `npm run app:dev` for live reload, or
  `npm run app:build` / the GitHub Release installers for a packaged app. The
  desktop window also serves the LAN gateway, so phones and TVs on the network
  can use it at the same time.
- **LAN browser access** — no client install, no app store. The Angular UI is
  the same code in a browser tab, a PWA, the desktop window, or a kiosk. A TV
  browser gets the 10-foot layout (4-way + OK + Back), and
  `http://<host>:8780/remote` is the phone remote.
- **Optional virtual desktops** — `sudo scripts/setup-xvfb-vnc.sh` adds an
  off-screen X desktop (port 5900) and a VNC mirror of the kiosk TV screen
  (port 5901, via `wayvnc`). It is additive and leaves the kiosk and gateway
  alone.

## Usage scenarios

- **Living-room HTPC / kiosk** — a Pi or mini PC boots straight into the app
  full-screen on the TV (`scripts/setup-kiosk.sh`), controlled by an IR remote
  or a phone.
- **Whole-home DVR** — the host records antenna TV and radio; any laptop, phone
  or TV browser on the LAN watches live or plays back at `http://<host>:8780`.
- **Cord-cutter guide** — merge antenna, IPTV and radio into one lineup with a
  single searchable guide.
- **Desktop media center** — run it as a normal Linux/Windows/macOS app.
- **Viewer-only PWA** — a plain browser tab is a viewer for whatever a host
  provides; it carries no catalogs of its own.

## Architecture

```
          ┌──────────────── host (mini PC / Pi / desktop) ────────────────┐
 antenna ─┤ USB DVB tuner                                                 │
 internet ┤ public IPTV / RSS / podcast / radio sources                   │
          │                                                               │
          │  Tauri shell (Rust, frontend/src-tauri)                       │
          │   ├─ tuner, DVR scheduler, recorder, retention                │
          │   ├─ catalogs + guide (EPG/PSIP) in local SQLite              │
          │   ├─ AI workers: speech-to-text, TTS, captions, summaries     │
          │   ├─ MCP server for automation                                │
          │   └─ LAN gateway :8780 ───────────────┐                       │
          │                                        │                       │
          │  Angular UI (frontend/src) ◄───────────┤ same UI over HTTP     │
          └────────────────────────────────────────┼───────────────────────┘
                                                   ▼
                                   TV browser · phone · laptop on the LAN
```

| Path | What it is |
|---|---|
| `frontend/` | Angular app (signals, standalone components, lazy routes) and the Tauri shell in `frontend/src-tauri`. |
| `scripts/` | Build (deb, arm64 cross-build), catalog snapshots, kiosk and tuner setup, RF tooling. |
| `docker/` | Cross-build and headless-VNC container images. |
| `docs/` | [User guide](docs/USER-GUIDE.md), [env-only settings](docs/ENV-ONLY-SETTINGS.md), [SIGINT toolkit](docs/SIGINT.md), [3D world view](docs/WORLD-VIEW.md). |

The Tauri shell is the data layer; the Angular client is the same code whether
it runs in the desktop window, a kiosk, or a LAN browser tab.

## System requirements

TheDorey runs on a host you own and serves the same UI to browsers on your
network. Choose a row by what you want to do.

| | Minimum | Recommended |
|---|---|---|
| **CPU** | 2 cores, 64-bit x86_64 or arm64, for the UI and playback. OTA TV recording needs 4 threads for one HD channel (a Raspberry Pi 4B is 4 cores and records one HD channel at a time). | 6+ threads with a hardware H.264 encoder, or 8+ cores with software x264, for two HD OTA recordings at once. 12+ threads (hardware) or 16+ cores (software) for three. |
| **RAM** | 2 GB. | 8 GB. Use 16 GB or more for local AI (Ollama) on CPU. A GPU with enough VRAM makes AI faster but is optional. |
| **Disk** | 2 GB free for the app, database and caches (the Docker image is about 0.7 GB). Recordings need extra space. | SSD with 100 GB or more free for recordings. The default retention cap is 100 GB and 30 days. |
| **GPU** | Not required. | Hardware video encoder (Intel/AMD VAAPI or Raspberry Pi V4L2) for OTA transcoding; optional GPU for AI. |
| **OS** | Linux x86_64/arm64, Windows x86_64 or macOS arm64/x86_64 desktop app; or Docker (`linux/amd64`, `linux/arm64`). Any modern browser (Chromium, Firefox, WebKit) as a LAN viewer. | Same. |
| **Tuner** | Not needed for IPTV, radio streams, podcasts, RSS and music. | RTL-SDR or DVB/ATSC USB tuner for over-the-air TV and FM/HD Radio. |
| **Network** | LAN for other devices; internet for IPTV, podcasts, RSS, guide data and artwork. | Wired Ethernet for the host. |

OTA TV recording capacity comes from the encoder and CPU threads. The app
measures this and shows the limit under **About → Hardware**:

- Hardware H.264 encoder: 1 HD slot at 4 or fewer threads, 2 at 6+, 3 at 12+.
- Software x264: 1 HD slot below 8 threads, 2 at 8+, 3 at 16+.
- An SD subchannel costs one third of an HD slot, so two SD recordings can share a 4-thread box.

AI features (answers, transcripts, summaries) use a local Ollama model. They are
optional. Each model needs several GB of RAM or VRAM. On CPU alone, expect about
0.75 billion parameters per core to stay interactive.

### Disk space used by recordings

Sizes are approximate and use decimal GB (1 GB = 1,000,000,000 bytes).

| Recording | Format | Per hour |
|---|---|---|
| Over-the-air TV (OTA) | H.264 3500 kbps + AAC 128 kbps | about 1.6 GB |
| IPTV / network stream | Copied stream at the source bitrate | about 2.7 GB when planned at 6 Mbps; about 1.4 GB at 3 Mbps, 3.6 GB at 8 Mbps, 6.8 GB at 15 Mbps |
| FM / HD Radio (OTA) | AAC 128 kbps | about 58 MB (0.06 GB) |
| Internet radio | AAC 192 kbps stereo | about 86 MB (0.09 GB) |

Other disk notes:

- A scheduled recording starts only when free space is at least the expected
  file size plus 1 GB. The app keeps that 1 GB free for itself.
- Retention deletes captures older than 30 days and keeps the total under
  100 GB by default. Change this with the `recording_retention_days` and
  `recording_max_gb` preferences (`0` means unlimited).
- Captions, transcripts, artwork and the SQLite database add little space.
  Ollama models, if you use AI features, add several GB each.

## Getting started

Build requirements: Node 20+, stable Rust, and the
[Tauri Linux prerequisites](https://tauri.app/start/prerequisites/).

```bash
cd frontend
npm ci

npm run app:dev      # desktop app with live reload (Tauri + Angular)
npm start            # UI only, in a browser at http://localhost:4200
npm run app:build    # release bundle for your platform
```

Packaged builds: `scripts/build-desktop-deb.sh` (amd64) and
`scripts/build-desktop-deb-arm64.sh` (Raspberry Pi). Turn a box into a
dedicated TV with `sudo scripts/setup-kiosk.sh`.

### Docker (headless server)

A ready-to-run headless server image is published to GitHub Container Registry
on every `v*` tag, with linux/amd64 and linux/arm64 in one manifest:

```bash
docker run -d --name thedorey \
  -p 8780:8780 \
  -v thedorey-data:/data \
  ghcr.io/derekjleggett/dorey-htpc:latest
```

Open `http://localhost:8780/`. The container runs `thedorey-server` (the LAN
web gateway and backend, no display needed). The `/data` volume holds the
SQLite store, LAN TLS certificate, recordings and music library. Pass hardware
through when needed (for example `--device /dev/dvb` for a DVB tuner, or
`-p 8743:8743` for HTTPS).

The workflow `.github/workflows/docker-image.yml` also publishes an `edge` tag
on manual runs. A new GHCR package starts private: set its visibility to Public
under your GitHub Packages settings after the first publish so others can pull
it without logging in. To mirror releases to Docker Hub, add
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` repository secrets; without them only
GHCR is updated. Build the image yourself with
`docker build -f docker/server/Dockerfile -t thedorey .`.

Precompiled installers are built by GitHub Actions
(`.github/workflows/desktop-installers.yml`): Linux x86_64 and aarch64
(`.deb`, `.rpm`, `.AppImage`), Windows x86_64 (`.msi`, `-setup.exe`), and macOS
arm64 and x86_64 (`.app`, `.dmg`). Pushing a `v*` tag publishes them on the
repository's Releases page; running the workflow by hand leaves them as run
artifacts. Installers are unsigned, so the OS may show a first-run warning.

Optional: `THEDOREY_LAN_PORT` (default `8780`, `0` disables the LAN gateway) and
`THEDOREY_LAN_BIND`; the rest are in [ENV-ONLY-SETTINGS](docs/ENV-ONLY-SETTINGS.md).
Integrations are configured by you and never bundled: a paid
[Schedules Direct](https://www.schedulesdirect.org) subscription for EPG guide
data, Ollama for AI features, and your own API keys for the drive page.

## Testing

```bash
cd frontend
npm test                    # unit tests
npm run e2e                 # Playwright end-to-end (records video)
npm run e2e:a11y            # WCAG AA axe gate, three desktop engines
npm run e2e:security        # headers, traversal, write-method and XSS checks
cd src-tauri && cargo test  # shell tests

mvn -f api-tests/pom.xml test -Dapi.base=http://127.0.0.1:8780   # REST Assured API tests
./scripts/ci-local.sh       # fast local checks (same list as CI, run in parallel)
```

`./scripts/ci-local.sh` runs independent checks at the same time (`CI_JOBS=4` by
default) and also runs the REST Assured suite when Maven and an app are present
(`SKIP_API=1` skips it). Playwright records video by default; set
`PW_VIDEO=retain-on-failure` or `PW_VIDEO=off` to trim artifacts, and
`PW_WORKERS=<n>` to change the worker count. The accessibility and security
gates expect the browser engines from `npm run e2e:install` (the security gate
needs Chromium only).

## Deploying a web build

`frontend/scripts/deploy-frontend.sh` builds the PWA and rsyncs it to the server
named by `DEPLOY_HOST=user@host`. Nothing deploys by default; the deploy
workflows only run in a fork that supplies its own SSH secrets.

## Contributing

Released under the [MIT License](LICENSE). Issues and pull requests are welcome. Run the unit tests and
`node scripts/check-imports.mjs` (in `frontend/`) first. Never commit API keys, `.env`
files or personal data.

## Credits

Includes the Kenney Car Kit (CC0). Uses OpenStreetMap, Mapillary, Radio-Browser,
OpenFreeMap and public IPTV catalogs under their own terms.






