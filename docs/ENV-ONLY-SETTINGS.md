# Settings that only exist as environment variables

Written 2026-11-13, after About gained a **Speaking rate** control. Method: every
`THEDOREY_*` the shell READS in `frontend/src-tauri/src` was listed, then
compared against what About can WRITE (the prefs behind its `status-label` rows
and the `*_set` commands) and against the worker kill-switches. Nothing here is
a claim about intent — each row is a `std::env::var` with a default, and the
"About" column says whether a control exists today.

A box's override is always the same shape, and it survives a deploy:

```bash
mkdir -p ~/.config/systemd/user/thedorey-headless.service.d
printf '[Service]\nEnvironment=THEDOREY_RADIO_BUFFER_MIN=90\n' \
  > ~/.config/systemd/user/thedorey-headless.service.d/10-tuning.conf
systemctl --user daemon-reload && systemctl --user restart thedorey-headless
```

## Already in About

| Setting | Knob | Note |
| --- | --- | --- |
| Ollama host, model, per-job pins, fallback, shared host | `THEDOREY_OLLAMA_*` | pref wins over the env var |
| Speech-to-text host | `THEDOREY_STT_URL` | `stt_host` pref wins |
| Caption language | `THEDOREY_CAPTION_LANG` | `caption_language` pref wins |
| Podcast episodes kept per show | `THEDOREY_PODCAST_EPISODES` | global + per-show, `podcast_keep_episodes` |
| IPTV captures at once (total) | `THEDOREY_IPTV_MAX_CAPTURES` | `iptv_capture_cap` pref wins |
| IPTV captures per PROVIDER | `THEDOREY_IPTV_HOST_MAX_CAPTURES` | `iptv_host_capture_cap` pref wins |
| Internet-radio rewind window | `THEDOREY_RADIO_BUFFER_MIN` | `radio_buffer_min` pref wins |
| Speaking rate | `THEDOREY_TTS_RATE` | `tts_rate` pref wins |
| Live-view lease timeout | `THEDOREY_LIVE_LEASE_SECS` | `live_lease_secs` pref wins; **0 = never** free an abandoned view. `…_LIVE_LEASE=0` still turns the janitor off entirely |
| Artwork cache bound and age | `THEDOREY_ARTWORK_MAX_MB` / `_TTL_DAYS` | `artwork_cache_max_mb` / `_ttl_days` win |
| Podcast audio cache bound and age | `THEDOREY_PODCAST_AUDIO_MB` / `_TTL_DAYS` | `podcast_audio_max_mb` / `_ttl_days` win |
| Kroger cart sign-in port | `THEDOREY_KROGER_PORT` | not a preference: the loopback port the consent redirect lands on (default **8783**), and it has to match the URI registered in the Kroger app. A `lan-tls` build uses the gateway's https port instead and this is not read |
| Whisper device and thread cap | `THEDOREY_STT_DEVICE` / `_THREADS` | `stt_device` / `stt_threads` win; the MODEL is still `THEDOREY_STT_MODEL` (a checkpoint name is not a picker) |
| Live OTA transcode + captions | `THEDOREY_OTA_TRANSCODE` / `_OTA_CC` | `ota_transcode` / `ota_captions` prefs win; unset means the env var still answers, so a box that never pressed a switch behaves exactly as before |
| Background worker off-switches | `THEDOREY_CAPTURE_RECOVERY`, `_LIBRARY_ORGANIZE`, `_AUTO_RECORD`, `_FACTCHECK`, `_ENTITIES`, `_MUSIC_LIBRARY`, `_MUSIC_LYRICS`, `_CAR_WATCH`, `_CAR_ANALYSIS`, `_STREAM_CODECS` | `workers_off` pref wins; the setter writes the SAME `=0` env vars each worker already documents into the process and restores the deployment's own values when cleared, so it is the documented switch rather than a second one |
| Spoken voice | — | `tts_voice` pref only |
| Knowledge graph per media type | `THEDOREY_ENTITIES` | per-kind prefs; the env var is a master off |
| Auto-record mode, library auto-organize | — | prefs only |
| Recording storage policy (low-disk delete, GB floor, series episodes) | — | prefs only |
| Car shopper key, daily allowance shown | `AUTODEV_API_KEY` | `auto_dev_key` pref wins |
| Kroger client pair (the Grocery page) | `KROGER_CLIENT_ID` / `KROGER_CLIENT_SECRET` | prefs `kroger_client_id` / `kroger_client_secret` win |
| Grocery deal watch on/off | `THEDOREY_GROCERY_DEALS` | pref `grocery_deals` wins where it CAN: only a stated `=0` beats it, because that is a deployment saying no — and the page says so and disables its switch rather than offering a press that cannot lift it |
| Grocery deal watch pace | `THEDOREY_GROCERY_DEAL_HOURS` | no pref: the page shows the pace in force (default 6 h) with the last-pass stamp beside it |
| Car documents and derived facts | — | per-car files under app data; nothing to set |
| Car evidence probes (`#[ignore]`d tests only) | `THEDOREY_CAR_DOCS_DIR`, `THEDOREY_CAR_VIN`, `THEDOREY_CAR_PHOTO` | read by
  `car_docs::tests::live_folder_import_reads_real_reports` and
  `car_enrich::tests::live_evidence_read_names_the_facts`; no runtime code reads
  them, so nothing is missing on a box that sets none |

## Worth a control

Nothing left on this list as of 2026-11-14: the last two rows — the live OTA
transcode/captions switches and the background worker kill-switches — are in
About now (`ota_options` / `workers`, listed above). The list is kept as a
placeholder so the next audit has somewhere to land.

## Fine as an environment variable

- **`THEDOREY_PIPER` / `THEDOREY_PIPER_VOICE`** — the neural voice is opt-in by
  design (a model path is not something a picker should invent). The About row
  would have to browse for a `.onnx`, which is a file picker, not a setting.
  Measured on media-box (piper-tts 1.8.0, `en_US-amy-medium`): 1.5-2.2 s of wall
  time for a 9.9 s sentence, i.e. ~5x realtime with the model load inside a
  fresh process, against espeak's 0.03 s and the same 44 kB/s of audio — about
  two seconds of one core per answer, which is the whole reason it is a choice.
- **`THEDOREY_HW_VIDEO` / `THEDOREY_OTA_VAAPI`** — pins the encoder. About
  already reports which one was picked, and a wrong pin is worse than the probe.
- **`THEDOREY_OLLAMA_NUM_CTX`** — a server-shaped budget; the fit report prices
  it, and every existing box sets it in a drop-in.
- **`THEDOREY_CAR_DAILY_CALLS` / `_CAR_WATCH_HOURS` / `_CAR_WATCH_PAGES`,
  `VEHICLE_HISTORY_API_KEY`** — spend limits and a second credential. The page
  shows today's count; raising the limit is an operator decision.
- **`THEDOREY_DONGLE_PROBE_SECS`** — a diagnostic cache, not a preference.
- **`THEDOREY_WHISPER_VENV`, `THEDOREY_TOOLS_DIR`** — install locations, and both
  exist to rescue a box whose layout is unusual.

## Operator-only (deployment shape, never a UI)

`THEDOREY_LAN_PORT` / `_LAN_BIND` / `_LAN_TLS_PORT` / `_LAN_TLS_DIR`,
`THEDOREY_MULTIPLAYER_PORT` / `_MULTIPLAYER_BIND` (the Terrain drive room;
port `8782` by default, `0` disables it; private/loopback peers only),
`THEDOREY_HEADLESS` / `THEDOREY_KIOSK` / `_KIOSK_CLIENT`,
`THEDOREY_GITHUB_REPO` / `_GITHUB_TOKEN` (issue filing), `THEDOREY_LIVE_*` and
`THEDOREY_HW_TEST_*` (bench probes), and the deploy script's own knobs
(`THEDOREY_DEPLOY_*`).

## If this list is worked

Each entry needs the same four pieces, and the existing settings are the
template: a pref, a `*_get`/`*_set` command pair (the setter clamped shell-side
and the getter reporting what is IN FORCE, not what was typed), a row in About,
and the env var kept as the deployment override — never replaced, because a
headless box has no UI to press.
