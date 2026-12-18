# TheDorey

**An open, self-hosted alternative to a smart-TV interface or commercial HTPC
front end.** One app gives a living-room screen live TV, radio, IPTV, podcasts,
news feeds, music and recordings — with no account, no ads, no telemetry and no
central server.

It runs on a machine you own (a mini PC, a Raspberry Pi, a laptop), drives a TV
with a 10-foot, remote-friendly UI, and shares the same library with every other
browser on your network.

## Features

| Area | What you get |
|---|---|
| **Live TV** | Over-the-air tuning with a USB DVB tuner, PSIP now/next, closed captions (CEA-608), Schedules Direct guide data. |
| **DVR** | Scheduled and series recordings, tuner-conflict handling, disk-space guards, a recordings library with transcripts and artwork. |
| **IPTV** | Bundled public channel catalog, guide (EPG), favourites, per-channel recording. |
| **Radio** | FM scan with RDS names, HD Radio decoding (title/artist/art), internet-radio directory, lossless recording. |
| **Podcasts** | Subscribe, resume, chapters, background download; optional AI transcripts and summaries. |
| **Feeds & briefings** | RSS reader with topic cards built from stories and transcribed episodes, read aloud on request. |
| **Music library** | Local library browser and player. |
| **Voice** | Push-to-talk or "hey Dorey" wake word; local speech recognition, local model for answers and live caption translation. |
| **Remote & TV browser** | 4-way + OK + Back navigation, IR remote key-mapping, phone-as-remote via QR code. |
| **Extras** | 3D world view, street-level drive, SIGINT/RF survey tools, vehicle shopper, groceries. |

Everything is local-first: catalogs ship inside the app, outbound requests carry
no cookies or viewer fingerprint, and recordings, transcripts and artwork stay
on the host. AI features use a local [Ollama](https://ollama.com) model.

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
| `standalone/` | The street-drive page packaged as its own small web service (Node host + Docker). |
| `docker/` | Cross-build and headless-VNC container images. |
| `docs/` | [User guide](docs/USER-GUIDE.md), [env-only settings](docs/ENV-ONLY-SETTINGS.md), [SIGINT toolkit](docs/SIGINT.md), [3D world view](docs/WORLD-VIEW.md). |

The Tauri shell is the data layer; the Angular client is the same code whether
it runs in the desktop window, a kiosk, or a LAN browser tab.

## Getting started

Requirements: Node 20+, stable Rust, and the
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

Precompiled installers are built by GitHub Actions
(`.github/workflows/desktop-installers.yml`): Linux x86_64 and aarch64
(`.deb`, `.rpm`, `.AppImage`), Windows x86_64 (`.msi`, `-setup.exe`), and macOS
arm64 and x86_64 (`.app`, `.dmg`). Pushing a `v*` tag publishes them on the
repository's Releases page; running the workflow by hand leaves them as run
artifacts. Installers are unsigned, so the OS may show a first-run warning.

Optional: `THEDOREY_LAN_PORT` (default `8780`, `0` disables the LAN gateway) and
`THEDOREY_LAN_BIND`; the rest are in [ENV-ONLY-SETTINGS](docs/ENV-ONLY-SETTINGS.md).
Integrations are configured by you and never bundled: a
[Schedules Direct](https://www.schedulesdirect.org) account for guide data,
Ollama for AI features, and your own API keys for the drive page
(`standalone/.env.example`).

## Testing

```bash
cd frontend
npm test                    # unit tests
npm run e2e                 # Playwright end-to-end
cd src-tauri && cargo test  # shell tests
```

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

<img width="1885" height="769" alt="image" src="https://github.com/user-attachments/assets/f00a37e7-ccac-4db5-be30-f10e7c0fc06d" />
<img width="1897" height="945" alt="image" src="https://github.com/user-attachments/assets/be497a9b-4283-4609-8a08-1741a406442d" />
<img width="1672" height="774" alt="image" src="https://github.com/user-attachments/assets/e3d63d5f-7d79-4aae-b98f-9f62513dc934" />
<img width="1134" height="887" alt="image" src="https://github.com/user-attachments/assets/2f9e6f87-3c83-4df5-adee-cdbd4534253f" />
<img width="1475" height="791" alt="image" src="https://github.com/user-attachments/assets/5c48e8c9-03f5-4a9d-b1f7-3995bd3949cb" />
<img width="1705" height="932" alt="image" src="https://github.com/user-attachments/assets/aa3d1ff7-c562-40ef-83c4-79aafd0d4418" />
<img width="1872" height="907" alt="image" src="https://github.com/user-attachments/assets/b2b3546e-1a13-4eb2-9926-622f7306af89" />
<img width="1779" height="939" alt="image" src="https://github.com/user-attachments/assets/1125e6e9-c32d-4918-9712-74d904a369d8" />
<img width="1765" height="923" alt="image" src="https://github.com/user-attachments/assets/90231b46-7669-4600-813c-1e2a76f2949d" />
<img width="1833" height="896" alt="image" src="https://github.com/user-attachments/assets/6dfcb560-cbf5-4560-bb74-a128c6e0a1a4" />
<img width="1850" height="923" alt="image" src="https://github.com/user-attachments/assets/26073bc4-5d84-4862-a5f7-bc2c6198e9d5" />






