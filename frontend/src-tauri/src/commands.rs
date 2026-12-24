// Tauri commands exposed to the webview (see lib.rs for wiring).

use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Emitter, Manager};

use crate::media;
use crate::store::Store;

/// The app's shared SQLite store, owned by lib.rs setup.
pub struct AppState {
    pub store: Arc<Store>,
}

// ---------------------------------------------------------------------------
// Media sessions (radio recording, IPTV timeshift, live sessions)
// ---------------------------------------------------------------------------

/// Start a native radio recording session (ffmpeg capture of the station
/// stream into the recordings folder). Returns the session id for
/// `media_stop`. Indexed into the recordings library when it ends.
#[tauri::command]
pub fn radio_record_start(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    stream_url: String,
    station_name: String,
    station_uuid: String,
) -> Result<String, String> {
    media::sessions().start_radio(
        &state.store,
        &app,
        &stream_url,
        &station_name,
        &station_uuid,
    )
}

/// Start a native IPTV capture session (rolling copy of a live stream into
/// the recordings folder — "Record" in the player chrome). The webview plays
/// the stream itself; this session only owns the ffmpeg capture. Optional
/// `title` ("Show__Channel") names the file like EPG-scheduled recordings.
/// Returns the session id for `media_stop`.
#[tauri::command]
pub fn iptv_timeshift_start(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    stream_url: String,
    channel_name: String,
    title: Option<String>,
) -> Result<String, String> {
    media::sessions().start_timeshift(
        &state.store,
        &app,
        &stream_url,
        &channel_name,
        title.as_deref(),
        None,
    )
}

/// "I am still watching this session." The player beats every 30 s while a
/// live view is on screen; a tab that closes (or crashes) stops beating and
/// the shell's janitor stops the session after a few minutes instead of
/// transcoding for nobody (`media::sweep_idle_views`). False = the session is
/// already gone, so the caller can stop beating.
#[tauri::command]
pub fn media_keepalive(id: String) -> bool {
    media::note_view_lease(&id)
}

/// Stop a media session (radio/timeshift/live) by id. Finalizes the ffmpeg
/// capture, indexes the file, and emits `media://finished`. Returns false
/// when the id is unknown.
#[tauri::command]
pub fn media_stop(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    id: String,
) -> Result<bool, String> {
    media::sessions().stop(&state.store, Some(&app), &id)
}

/// Start a native OTA/broadcast live session: dvbv5-zap tunes the channel
/// (atsc://rf=<rf>;program=<program>), ffmpeg remuxes to a live HLS playlist
/// under the recordings dir. Returns the session id; the webview plays
/// `tuner_playlist_url` for the session through the asset protocol.
///
/// ASYNC: the body blocks for up to ~2 minutes (adapter probes, dvbv5-scan,
/// per-adapter zap attempts, the 90 s first-segment lock loop). A sync
/// command runs on the MAIN thread — that blocked the whole webview (UI
/// froze, tuner light on) for the entire tune. The async form runs the
/// blocking body on a worker pool thread and the UI stays responsive.
#[tauri::command(async)]
pub async fn tuner_live_start(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    atsc_url: String,
    channel_name: String,
) -> Result<String, String> {
    let store = state.store.clone();
    // Move the blocking work off the async runtime's worker threads too —
    // spawn_blocking keeps the tokio pool free for the rest of the app.
    tauri::async_runtime::spawn_blocking(move || {
        media::sessions().start_tuner_live(
            &store,
            &crate::commands::current_recording_dir(&app),
            &atsc_url,
            &channel_name,
        )
    })
    .await
    .map_err(|e| format!("tune task failed: {e}"))?
}

/// Asset-protocol playback URL for a live tuner session's HLS playlist.
#[tauri::command]
pub fn tuner_playlist_url(app: crate::AppHandle, id: String) -> Result<Option<String>, String> {
    let Some(path) = media::sessions().tuner_playlist_path(&id) else {
        return Ok(None);
    };
    use tauri::Manager;
    // Widen the asset scope to the live dir (the recordings dir is already
    // scoped; live sessions live in a subdir, but scope() keeps it explicit).
    if let Some(parent) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    Ok(Some(asset_playback_url(&path)))
}

/// The live OTA TV session's caption WebVTT as an asset-protocol URL (once
/// ccextractor has produced one). The webview loads it as a <track
/// kind=captions>; cache-busting is the caller's job (WebKitGTK caches
/// asset:// aggressively — the recorder rewrites cc.vtt in place).
#[tauri::command]
pub fn tuner_caption_url(app: crate::AppHandle, id: String) -> Result<Option<String>, String> {
    let Some(path) = media::sessions().tuner_caption_path(&id) else {
        return Ok(None);
    };
    use tauri::Manager;
    if let Some(parent) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    Ok(Some(asset_playback_url(&path)))
}

/// Translated caption WebVTT for a live OTA TV session, in `lang`.
///
/// CC translation is a POLL, not an event: the caption recorder rewrites
/// `cc.vtt` as the broadcast grows, so the viewer asks again every few
/// seconds and gets the same asset path back once the track is current
/// (`live_translate::translate_track` fingerprints the source and only pays
/// for new lines). Returning the existing file while a translation runs is
/// deliberate — a blank track for one poll would flash captions off.
#[tauri::command(async)]
pub fn tuner_caption_translate(
    app: crate::AppHandle,
    id: String,
    lang: String,
) -> Result<Option<String>, String> {
    let Some(source) = media::sessions().tuner_caption_path(&id) else {
        return Ok(None);
    };
    let lang = crate::live_translate::normalize_language(&lang);
    let out = source.with_file_name(format!("cc-{lang}.vtt"));
    crate::live_translate::translate_track(&source, &out, &lang)?;
    if !out.is_file() {
        return Ok(None);
    }
    use tauri::Manager;
    if let Some(parent) = out.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    Ok(Some(asset_playback_url(&out)))
}

/// The live frontend's PSIP on Linux — `None` when this session is not a
/// native/zap tuner session, so the caller falls through to the file paths.
#[cfg(all(target_os = "linux", not(mobile)))]
fn live_psip_from_frontend(id: &str) -> Option<Option<crate::live_psip::LivePsipSnapshot>> {
    media::sessions()
        .live_adapter(id)
        .map(|adapter| crate::live_psip::snapshot_from_tuner(adapter).ok())
}

/// Windows/BDA sessions live in `win_tuner`; there is no frontend to filter.
#[cfg(not(all(target_os = "linux", not(mobile))))]
fn live_psip_from_frontend(_id: &str) -> Option<Option<crate::live_psip::LivePsipSnapshot>> {
    None
}

/// On-air PSIP now/next for a running live OTA TV session. Reads the
/// session's PSIP without re-tuning the adapter (a second tune would fight
/// the live session). Linux reads section filters off the frontend the
/// session already owns — its `cc-capture.ts` is an ffmpeg remux of one
/// program and can never carry PSIP (bench 2026-10-24: zero 0x1FFB
/// packets). Windows sessions keep a TSDuck-written tee (`psip-capture.ts`);
/// the caption file (`cc-capture.ts`) is only a fallback there. None while no
/// capture has PSIP yet (startup).
#[tauri::command(async)]
pub fn tuner_live_psip(id: String) -> Result<Option<crate::live_psip::LivePsipSnapshot>, String> {
    if let Some(snapshot) = live_psip_from_frontend(&id) {
        return Ok(snapshot);
    }
    let Some(capture) = crate::win_tuner::psip_capture_path(&id)
        .or_else(|| media::sessions().live_capture_path(&id))
        .or_else(|| crate::win_tuner::capture_path(&id))
    else {
        return Ok(None);
    };
    Ok(crate::live_psip::snapshot_from_capture(&capture).ok())
}

/// The live OTA radio session's whisper caption WebVTT as an asset-protocol
/// URL (once the embedded stt daemon has produced one). Same shape as
/// tuner_caption_url: cache-busting is the caller's job (WebKitGTK caches
/// asset:// aggressively and the daemon rewrites st.vtt in place).
#[tauri::command]
pub fn radio_caption_url(app: crate::AppHandle, id: String) -> Result<Option<String>, String> {
    let Some(path) = media::sessions().radio_caption_path(&id) else {
        return Ok(None);
    };
    use tauri::Manager;
    if let Some(parent) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    Ok(Some(asset_playback_url(&path)))
}

/// A native radio recording's transcript WebVTT text — the `<stem>.vtt`
/// sitting next to the captured mp4 (the programme's own broadcast captions
/// when it had them, else the batch whisper job's). None until a file has
/// landed (whisper missing → never; still running → None too, the panel just
/// offers no transcript rather than a fake "pending").
/// Path guard: recordings rows are absolute paths written by this app's
/// own watchers, but never honor relative or upward-traversing input.
#[tauri::command]
pub fn radio_recording_transcript(file_path: String) -> Result<Option<String>, String> {
    let path = std::path::PathBuf::from(&file_path);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Ok(None);
    }
    let vtt = path.with_extension("vtt");
    match std::fs::read_to_string(&vtt) {
        Ok(text) if !text.trim().is_empty() => Ok(Some(text)),
        _ => Ok(None),
    }
}

/// Transcribe a finished capture. Two sources, in order: the programme's own
/// broadcast captions (CEA-608/708 in the video bitstream — no Python, no
/// model), then the embedded faster-whisper batch on the audio track. Radio
/// and TV/IPTV captures alike; either way the result is the same
/// `<stem>.vtt` + `<stem>.txt` the Transcript panel and every Ollama
/// post-analysis (summary, analysis, tags) already read.
///
/// Returns false when a transcript now exists and nothing was queued (captions
/// are decoded synchronously, so the library can render them at once). Errors
/// are actionable — no captions and no whisper, capture gone — because the
/// user explicitly asked for this transcription.
#[tauri::command]
pub async fn recording_transcribe(file_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = require_recording(&file_path)?;
        crate::media::spawn_recording_transcribe_now(&path)
    })
    .await
    .map_err(|e| format!("transcribe task failed: {e}"))?
}

/// One timed caption cue from a recording's `<stem>.vtt` sidecar (broadcast
/// captions or whisper).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptCue {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

/// `00:01:02.500` / `01:02.500` / `62.5` → milliseconds.
fn cue_clock_ms(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let mut total = 0f64;
    let mut parts = 0;
    for piece in raw.split(':') {
        let value: f64 = piece.trim().parse().ok()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
        total = total * 60.0 + value;
        parts += 1;
    }
    (parts >= 1).then(|| (total * 1000.0).round() as i64)
}

/// WebVTT from whisper → timed cues. Cue identifiers, `WEBVTT`/`NOTE` blocks,
/// styling tags and blank lines are skipped, so the player can show the line
/// that belongs to the current playback position.
fn parse_vtt_cues(raw: &str) -> Vec<TranscriptCue> {
    fn plain(line: &str) -> String {
        // Drop `<c>`, `<00:00:01.000>` and `<v Name>` styling spans.
        let mut out = String::new();
        let mut depth = 0usize;
        for ch in line.chars() {
            match ch {
                '<' => depth += 1,
                '>' if depth > 0 => depth -= 1,
                _ if depth == 0 => out.push(ch),
                _ => {}
            }
        }
        out.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&nbsp;", " ")
            .trim()
            .to_string()
    }

    let mut cues = Vec::new();
    let mut pending: Option<(i64, i64)> = None;
    let mut text: Vec<String> = Vec::new();
    let flush = |pending: &mut Option<(i64, i64)>,
                 text: &mut Vec<String>,
                 cues: &mut Vec<TranscriptCue>| {
        let Some((start_ms, end_ms)) = pending.take() else {
            text.clear();
            return;
        };
        let joined = plain(&text.join(" "));
        text.clear();
        if joined.is_empty() {
            return;
        }
        cues.push(TranscriptCue {
            start_ms,
            end_ms: end_ms.max(start_ms),
            text: joined,
        });
    };
    for line in raw.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            flush(&mut pending, &mut text, &mut cues);
            continue;
        }
        if line.trim_start().starts_with("WEBVTT") || line.trim_start().starts_with("NOTE") {
            continue;
        }
        if let Some((left, right)) = line.split_once("-->") {
            flush(&mut pending, &mut text, &mut cues);
            let start = cue_clock_ms(left);
            // Settings ("align:start position:0%") follow the end clock.
            let end = right.split_whitespace().next().and_then(cue_clock_ms);
            if let (Some(start_ms), Some(end_ms)) = (start, end) {
                pending = Some((start_ms, end_ms));
            }
            continue;
        }
        if pending.is_some() {
            text.push(line.to_string());
        }
        // A line that is neither a header, a clock nor cue text is a cue id:
        // ignored, because the next clock line starts the cue.
    }
    flush(&mut pending, &mut text, &mut cues);
    cues
}

/// Timed transcript cues for playback captions. Reads the whisper `.vtt`
/// beside the capture; a missing sidecar is an empty list, never an error —
/// the player simply has no captions yet.
#[tauri::command]
pub fn recording_transcript_cues(file_path: String) -> Result<Vec<TranscriptCue>, String> {
    let path = recording_path(&file_path)?;
    let vtt = path.with_extension("vtt");
    let Ok(raw) = std::fs::read_to_string(&vtt) else {
        return Ok(Vec::new());
    };
    Ok(parse_vtt_cues(&raw))
}

/// The deploy that cut this capture, from the capture's OWN sidecar.
///
/// The library's marker reads the host's `deploy-cuts.json`, which keeps twenty
/// entries; the shell writes the same fact beside the media when it resumes an
/// interrupted airing, so a capture from last month can still say which build
/// interrupted it — and how many parts were rejoined into the file.
#[tauri::command]
pub fn recording_deploy_cut(
    file_path: String,
) -> Result<Option<crate::media::DeployCutMark>, String> {
    let path = recording_path(&file_path)?;
    Ok(crate::media::read_deploy_cut_mark(&path))
}

/// Where a capture's transcript came from: `"captions"` (the programme's own
/// broadcast captions), `"whisper"` (machine transcription), or null when it
/// has no transcript yet. The library labels the transcript with it, so a
/// caption transcript is not mistaken for a guess at the dialogue.
#[tauri::command]
pub fn recording_transcript_source(file_path: String) -> Result<Option<String>, String> {
    let path = recording_path(&file_path)?;
    Ok(crate::media::transcript_source_for(&path).map(str::to_string))
}

/// The language a caption transcript is in (`en`, `es`, …) — read from its
/// NOTE, null for whisper transcripts. A Spanish caption track on an English
/// channel is real (Ocean's Twelve, Cinemax, bench 2026-10-22), so the library
/// says which language it is showing.
#[tauri::command]
pub fn recording_transcript_language(file_path: String) -> Result<Option<String>, String> {
    let path = recording_path(&file_path)?;
    Ok(crate::media::transcript_language_for(&path))
}

/// Throw away a capture's transcript and build it again — the programme's own
/// captions first, in the preferred language, whisper only when there are none.
/// Returns true when a whisper batch was queued (captions answer at once).
#[tauri::command]
pub async fn recording_transcript_retry(file_path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = require_recording(&file_path)?;
        // Both sidecars go: the .txt is what every AI action reads, and a stale
        // one would summarize the OLD language.
        let _ = std::fs::remove_file(path.with_extension("vtt"));
        let _ = std::fs::remove_file(path.with_extension("txt"));
        crate::media::spawn_recording_transcribe_now(&path)
    })
    .await
    .map_err(|e| format!("retry task failed: {e}"))?
}

/// The language the programme's own captions should be transcribed in
/// (`en` default, `any` keeps whatever the channel offers).
#[tauri::command]
pub fn caption_language(state: tauri::State<AppState>) -> String {
    state
        .store
        .pref_get("caption_language")
        .ok()
        .flatten()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(crate::media::caption_language)
}

#[tauri::command]
pub fn caption_language_set(state: tauri::State<AppState>, language: String) -> Result<(), String> {
    let lang = language.trim().to_ascii_lowercase();
    if lang.is_empty() {
        return Err("pick a caption language".into());
    }
    state.store.pref_set("caption_language", &lang)?;
    crate::media::set_caption_language(&lang);
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IptvCaptureCap {
    /// What the recorder enforces right now.
    pub effective: usize,
    /// About's saved choice, if any (0 = no bound).
    pub chosen: Option<usize>,
    /// What this machine's thread count suggests.
    pub recommended: usize,
    /// What it would run with no choice and no env var.
    pub default: usize,
    pub threads: usize,
    /// Whether `THEDOREY_IPTV_MAX_CAPTURES` is in play when nothing is chosen.
    pub env_set: bool,
}

#[tauri::command]
pub fn iptv_capture_cap(state: tauri::State<AppState>) -> IptvCaptureCap {
    let threads = crate::media::installed_threads();
    let chosen = state
        .store
        .pref_get("iptv_capture_cap")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<usize>().ok());
    IptvCaptureCap {
        effective: crate::media::network_capture_capacity(threads),
        chosen,
        recommended: crate::media::recommended_network_capture_capacity(threads),
        default: (threads / 2).clamp(2, 6),
        threads,
        env_set: std::env::var(crate::media::IPTV_CAPTURE_CAP_ENV).is_ok(),
    }
}

/// `None` clears the choice (env var / default apply again).
#[tauri::command]
pub fn iptv_capture_cap_set(state: tauri::State<AppState>, cap: Option<usize>) -> Result<(), String> {
    match cap {
        Some(n) if n > 64 => return Err("pick a number between 0 and 64".into()),
        Some(n) => state.store.pref_set("iptv_capture_cap", &n.to_string())?,
        None => state.store.pref_set("iptv_capture_cap", "")?,
    }
    crate::media::set_iptv_capture_cap_override(cap);
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IptvHostCap {
    /// Captures this host will run from any ONE streaming provider right now.
    pub effective: usize,
    /// About's saved choice (0 = no bound).
    pub chosen: Option<usize>,
    /// What it would run with no choice and no env var.
    pub default: usize,
    /// Whether `THEDOREY_IPTV_HOST_MAX_CAPTURES` applies when nothing is chosen.
    pub env_set: bool,
}

/// The per-PROVIDER capture bound: the total above prices this machine's CPU,
/// this one prices what a provider will serve to one address.
#[tauri::command]
pub fn iptv_host_cap(state: tauri::State<AppState>) -> IptvHostCap {
    let chosen = state
        .store
        .pref_get("iptv_host_capture_cap")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<usize>().ok());
    IptvHostCap {
        effective: crate::media::per_host_capture_capacity(),
        chosen,
        default: crate::media::default_host_capture_capacity(),
        env_set: std::env::var(crate::media::IPTV_HOST_CAP_ENV).is_ok(),
    }
}

/// `None` clears the choice (env var / default apply again).
#[tauri::command]
pub fn iptv_host_cap_set(
    state: tauri::State<AppState>,
    cap: Option<usize>,
) -> Result<(), String> {
    match cap {
        Some(n) if n > 32 => return Err("pick a number between 0 and 32".into()),
        Some(n) => state.store.pref_set("iptv_host_capture_cap", &n.to_string())?,
        None => state.store.pref_set("iptv_host_capture_cap", "")?,
    }
    crate::media::set_host_capture_cap_override(cap);
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioBuffer {
    /// Minutes a listener can rewind, in force now.
    pub effective: i64,
    /// About's saved choice.
    pub chosen: Option<i64>,
    /// What it would run with no choice and no env var.
    pub default: i64,
    /// Whether `THEDOREY_RADIO_BUFFER_MIN` applies when nothing is chosen.
    pub env_set: bool,
}

/// The internet-radio pause/rewind window, in minutes.
#[tauri::command]
pub fn radio_buffer(state: tauri::State<AppState>) -> RadioBuffer {
    let chosen = state
        .store
        .pref_get("radio_buffer_min")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<i64>().ok());
    RadioBuffer {
        effective: crate::media::radio_buffer_min(),
        chosen,
        default: crate::media::default_radio_buffer_min(),
        env_set: std::env::var(crate::media::RADIO_BUFFER_ENV).is_ok(),
    }
}

/// `None` clears the choice. A number outside the window is REFUSED rather than
/// clamped: a typed 0 that silently became 1 is a number nobody chose.
#[tauri::command]
pub fn radio_buffer_set(
    state: tauri::State<AppState>,
    minutes: Option<i64>,
) -> Result<(), String> {
    match minutes {
        Some(n) if !(1..=crate::media::RADIO_BUFFER_MAX_MIN).contains(&n) => {
            return Err(format!(
                "pick between 1 and {} minutes",
                crate::media::RADIO_BUFFER_MAX_MIN
            ))
        }
        Some(n) => state.store.pref_set("radio_buffer_min", &n.to_string())?,
        None => state.store.pref_set("radio_buffer_min", "")?,
    }
    crate::media::set_radio_buffer_min(minutes);
    Ok(())
}

/// One disk cache's two bounds (About → Connection & Storage).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheLimits {
    /// Megabytes the cache may hold right now.
    pub max_mb: u64,
    /// Days before an entry is fetched again.
    pub ttl_days: u64,
    /// About's saved pair (null = automatic).
    pub chosen_max_mb: Option<u64>,
    pub chosen_ttl_days: Option<u64>,
    pub default_max_mb: u64,
    pub default_ttl_days: u64,
    /// Whether the deployment pinned a bound with an env var.
    pub env_set: bool,
}

const CACHE_TTL_MAX_DAYS: u64 = 3650;

fn pref_u64(store: &crate::store::Store, key: &str) -> Option<u64> {
    store
        .pref_get(key)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn check_cache_limits(max_mb: Option<u64>, ttl_days: Option<u64>, range: std::ops::RangeInclusive<u64>) -> Result<(), String> {
    if let Some(mb) = max_mb {
        if !range.contains(&mb) {
            return Err(format!("pick between {} and {} MB", range.start(), range.end()));
        }
    }
    if let Some(days) = ttl_days {
        if days > CACHE_TTL_MAX_DAYS {
            return Err(format!("pick 0 to {CACHE_TTL_MAX_DAYS} days"));
        }
    }
    Ok(())
}

/// The artwork cache's size bound and re-fetch age.
#[tauri::command]
pub fn artwork_cache_limits(state: tauri::State<AppState>) -> CacheLimits {
    CacheLimits {
        max_mb: crate::artwork_cache::max_mb(),
        ttl_days: crate::artwork_cache::ttl_days(),
        chosen_max_mb: pref_u64(&state.store, "artwork_cache_max_mb"),
        chosen_ttl_days: pref_u64(&state.store, "artwork_cache_ttl_days"),
        default_max_mb: crate::artwork_cache::default_max_mb(),
        default_ttl_days: crate::artwork_cache::default_ttl_days(),
        env_set: crate::artwork_cache::env_set(),
    }
}

/// `None` clears both bounds. Out of range is refused, never clamped.
#[tauri::command]
pub fn artwork_cache_limits_set(
    state: tauri::State<AppState>,
    max_mb: Option<u64>,
    ttl_days: Option<u64>,
) -> Result<(), String> {
    check_cache_limits(max_mb, ttl_days, crate::artwork_cache::RANGE_MB)?;
    state.store.pref_set(
        "artwork_cache_max_mb",
        &max_mb.map(|v| v.to_string()).unwrap_or_default(),
    )?;
    state.store.pref_set(
        "artwork_cache_ttl_days",
        &ttl_days.map(|v| v.to_string()).unwrap_or_default(),
    )?;
    crate::artwork_cache::set_limits(max_mb, ttl_days);
    Ok(())
}

/// The podcast playback cache's size bound and re-fetch age.
#[tauri::command]
pub fn podcast_audio_limits(state: tauri::State<AppState>) -> CacheLimits {
    CacheLimits {
        max_mb: crate::podcast_audio_cache::max_mb(),
        ttl_days: crate::podcast_audio_cache::ttl_days(),
        chosen_max_mb: pref_u64(&state.store, "podcast_audio_max_mb"),
        chosen_ttl_days: pref_u64(&state.store, "podcast_audio_ttl_days"),
        default_max_mb: crate::podcast_audio_cache::default_max_mb(),
        default_ttl_days: crate::podcast_audio_cache::default_ttl_days(),
        env_set: crate::podcast_audio_cache::env_set(),
    }
}

#[tauri::command]
pub fn podcast_audio_limits_set(
    state: tauri::State<AppState>,
    max_mb: Option<u64>,
    ttl_days: Option<u64>,
) -> Result<(), String> {
    check_cache_limits(max_mb, ttl_days, crate::podcast_audio_cache::RANGE_MB)?;
    state.store.pref_set(
        "podcast_audio_max_mb",
        &max_mb.map(|v| v.to_string()).unwrap_or_default(),
    )?;
    state.store.pref_set(
        "podcast_audio_ttl_days",
        &ttl_days.map(|v| v.to_string()).unwrap_or_default(),
    )?;
    crate::podcast_audio_cache::set_limits(max_mb, ttl_days);
    Ok(())
}

/// How long a live view nobody is watching keeps its tuner (About).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveLease {
    /// Seconds in force now (0 = never free a view on the lease).
    pub effective: i64,
    pub chosen: Option<i64>,
    pub default: i64,
    /// Whether `THEDOREY_LIVE_LEASE_SECS` applies when nothing is chosen.
    pub env_set: bool,
    /// Whether the deployment turned the janitor off entirely (`…_LIVE_LEASE=0`).
    pub disabled: bool,
}

#[tauri::command]
pub fn live_lease(state: tauri::State<AppState>) -> LiveLease {
    LiveLease {
        effective: crate::media::lease_secs(),
        chosen: state
            .store
            .pref_get("live_lease_secs")
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse::<i64>().ok()),
        default: crate::media::default_lease_secs(),
        env_set: std::env::var(crate::media::LEASE_ENV).is_ok(),
        disabled: matches!(
            std::env::var(crate::media::LEASE_OFF_ENV).as_deref(),
            Ok("0")
        ),
    }
}

/// `None` clears the choice. 0 is "never" — accepted, because a box that must
/// never cut a stream for somebody else says so with a number, not a typo.
#[tauri::command]
pub fn live_lease_set(state: tauri::State<AppState>, secs: Option<i64>) -> Result<(), String> {
    if let Some(n) = secs {
        if !(0..=3600).contains(&n) {
            return Err("pick 0 (never) or up to 3600 seconds".into());
        }
    }
    state
        .store
        .pref_set("live_lease_secs", &secs.map(|v| v.to_string()).unwrap_or_default())?;
    crate::media::set_lease_secs(secs);
    Ok(())
}

/// Which whisper runs, where, and how many threads it may take (About).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SttSettings {
    /// "auto" | "cpu" | "cuda", in force now.
    pub device: String,
    /// Threads an unattended batch may use (0 = the library decides).
    pub threads: i64,
    pub chosen_device: Option<String>,
    pub chosen_threads: Option<i64>,
    pub default_threads: i64,
    pub env_set: bool,
    /// Whether a remote transcription host answers (local whisper is not needed
    /// when it does, and the device choice then decides nothing).
    pub remote_ok: bool,
}

#[tauri::command]
pub fn stt_settings(state: tauri::State<AppState>) -> SttSettings {
    SttSettings {
        device: crate::media::stt_device(),
        threads: crate::media::stt_threads(),
        chosen_device: state
            .store
            .pref_get("stt_device")
            .ok()
            .flatten()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()),
        chosen_threads: state
            .store
            .pref_get("stt_threads")
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse::<i64>().ok()),
        default_threads: crate::media::default_stt_threads(),
        // The device's env is written by this app when About saves one, so it
        // asks whether the DEPLOYMENT set it; the thread cap is only ever read.
        env_set: crate::media::stt_device_from_deployment()
            || std::env::var(crate::media::STT_THREADS_ENV).is_ok(),
        remote_ok: crate::stt_remote::ready(),
    }
}

#[tauri::command]
pub fn stt_settings_set(
    state: tauri::State<AppState>,
    device: Option<String>,
    threads: Option<i64>,
) -> Result<(), String> {
    crate::media::set_stt_settings(device.clone(), threads)?;
    state.store.pref_set(
        "stt_device",
        &device
            .map(|d| d.trim().to_ascii_lowercase())
            .unwrap_or_default(),
    )?;
    state
        .store
        .pref_set("stt_threads", &threads.map(|v| v.to_string()).unwrap_or_default())?;
    Ok(())
}

/// The live-OTA switches: whether the transcode re-encodes for LAN browsers,
/// and whether the station's captions ride along.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaOptions {
    /// In force now.
    pub transcode: bool,
    pub captions: bool,
    /// About's saved pair (null = automatic / deployment default).
    pub chosen_transcode: Option<bool>,
    pub chosen_captions: Option<bool>,
    pub env_set: bool,
}

/// A stored on/off switch, or `None` when nothing was chosen.
///
/// BOTH halves matter. An empty value is "no choice", never "off": clearing a
/// switch deletes the pref, and a build that stored `""` for a cleared one
/// (this one did) read the absence back as a deliberate NO and pinned the
/// feature off — the row said OFF while the box was transcoding, and the
/// startup restore made it true (bench 2026-11-14). And only the documented ON
/// spellings are ON, so anything else somebody wrote is an explicit off rather
/// than silently ignored.
pub(crate) fn pref_flag(raw: Option<String>) -> Option<bool> {
    let raw = raw?;
    match raw.trim() {
        "" => None,
        "1" | "on" | "true" => Some(true),
        _ => Some(false),
    }
}

/// One stored switch, read through `pref_flag` (an absent pref is `None`).
///
/// A plain fn rather than a closure on purpose: these live in `configure`'s
/// body, whose type-check is the release build's slowest and most stack-hungry
/// phase (bench 2026-11-14: nested closures there were where rustc's ICE
/// backtrace ended).
fn stored_flag(store: &crate::store::Store, key: &str) -> Option<bool> {
    pref_flag(store.pref_get(key).ok().flatten())
}

/// Save one switch, or DELETE the pref when the switch is cleared.
fn store_flag(
    store: &crate::store::Store,
    key: &str,
    value: Option<bool>,
) -> Result<(), String> {
    match value {
        Some(on) => store.pref_set(key, if on { "1" } else { "0" }),
        None => store.pref_delete(key),
    }
}

#[tauri::command]
pub fn ota_options(state: tauri::State<AppState>) -> OtaOptions {
    let (chosen_transcode, chosen_captions) = crate::media::ota_switches();
    // Reading the prefs rather than the atomics keeps the row honest about a
    // choice saved before this process restored it.
    OtaOptions {
        transcode: crate::media::ota_transcode_on(),
        captions: crate::media::ota_captions_wanted(),
        chosen_transcode: stored_flag(&state.store, "ota_transcode").or(chosen_transcode),
        chosen_captions: stored_flag(&state.store, "ota_captions").or(chosen_captions),
        env_set: crate::media::ota_env_set(),
    }
}

/// `None` clears a switch (the deployment's value or the shipped default
/// applies again). A live session keeps the flags it was started with — a
/// transcode already running is not restarted under a viewer.
#[tauri::command]
pub fn ota_options_set(
    state: tauri::State<AppState>,
    transcode: Option<bool>,
    captions: Option<bool>,
) -> Result<(), String> {
    // `None` DELETES the row: a cleared switch has to be absent, because a
    // stored `""` reads back as a choice by anything that compares text.
    store_flag(&state.store, "ota_transcode", transcode)?;
    store_flag(&state.store, "ota_captions", captions)?;
    crate::media::set_ota_switches(transcode, captions);
    Ok(())
}

/// Every background worker and whether it is on, plus what About switched off.
#[tauri::command]
pub fn workers() -> serde_json::Value {
    serde_json::json!({
        "workers": crate::workers::status(),
        "chosenOff": crate::workers::off_list(),
    })
}

/// Switch workers off (and back on). Ids are validated against the shell's own
/// list, so a typo is refused instead of stored as a worker that does not exist.
#[tauri::command]
pub fn workers_set(
    state: tauri::State<AppState>,
    off: Option<Vec<String>>,
) -> Result<(), String> {
    let ids = off.unwrap_or_default();
    crate::workers::set_off(&ids)?;
    state.store.pref_set(
        crate::workers::PREF,
        &serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into()),
    )
}

/// Startup restore of the four cache/media settings, so the shell and the
/// command layer apply a saved choice the same way.
pub fn restore_cache_and_media_limits(store: &crate::store::Store) {
    crate::artwork_cache::set_limits(
        pref_u64(store, "artwork_cache_max_mb"),
        pref_u64(store, "artwork_cache_ttl_days"),
    );
    crate::podcast_audio_cache::set_limits(
        pref_u64(store, "podcast_audio_max_mb"),
        pref_u64(store, "podcast_audio_ttl_days"),
    );
    let lease = store
        .pref_get("live_lease_secs")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<i64>().ok());
    crate::media::set_lease_secs(lease);
    let device = store
        .pref_get("stt_device")
        .ok()
        .flatten()
        .filter(|v| !v.trim().is_empty());
    let threads = store
        .pref_get("stt_threads")
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<i64>().ok());
    let _ = crate::media::set_stt_settings(device, threads);
    crate::media::set_ota_switches(
        stored_flag(store, "ota_transcode"),
        stored_flag(store, "ota_captions"),
    );
    // The workers are applied BEFORE any of them is spawned (this runs in the
    // setup hook), so a launch-time switch check sees the saved answer.
    let off = store.pref_get(crate::workers::PREF).ok().flatten();
    crate::workers::restore(off.as_deref());
}

/// The event the app's own screen listens on for a key pressed elsewhere.
pub const REMOTE_KEY_EVENT: &str = "remote://key";

/// Every button a phone (or any LAN client) may press on THIS machine.
///
/// Deliberately the same vocabulary `app.ts` derives from a key event (its
/// `RemoteKey`), and nothing else: a remote can press buttons, it cannot type.
/// A box whose IR receiver the kernel refuses (the WinTV-dualHD case) is
/// otherwise unreachable from the sofa, and the alternative — letting a LAN
/// client inject arbitrary keys — would be a text channel into the app.
pub const REMOTE_ACTIONS: &[&str] = &[
    "up",
    "down",
    "left",
    "right",
    "enter",
    "back",
    "home",
    "play_pause",
    "stop",
    "captions",
    "guide",
    "mute",
    "volume_up",
    "volume_down",
];

/// Is this one of the buttons a remote has? (Exposed for the unit test.)
pub fn is_remote_action(action: &str) -> bool {
    REMOTE_ACTIONS.contains(&action)
}

/// Press one button on the machine's own screen.
///
/// The app turns the emitted action back into the synthetic keydown a TV would
/// send, so the existing pipeline (a player claiming a key, Back walking out of
/// a layer, spatial nav) is unchanged — it cannot tell a phone from a remote.
#[tauri::command]
pub fn remote_key(app: crate::AppHandle, action: String) -> Result<(), String> {
    let action = action.trim().to_ascii_lowercase();
    if !is_remote_action(&action) {
        return Err(format!("unknown remote action: {action}"));
    }
    // A host with no screen at all has nothing to press on, and answering Ok
    // would make the phone's button look dead. Say so instead. A headless
    // SERVICE still has a viewer when a browser is on its gateway — that is the
    // screen on a browser kiosk, and the key reaches it over SSE.
    if !crate::has_viewer(&app) {
        return Err(
            "this host has no screen: the phone remote drives a machine that is showing the \
             app (a kiosk, a desktop session, or a browser on this host's gateway), not a \
             headless server"
                .to_string(),
        );
    }
    // Desktop shell: the app's own browser window is in front of the app, so
    // the remote drives the site there; Home closes the window. A browser
    // kiosk has no such window — its streaming window is its own Chromium
    // process, and the app page behind it handles Home.
    if crate::in_app_browser::is_open(&app) {
        if let Some(nav) = in_app_browser_action(&action) {
            return crate::in_app_browser::nav(&app, nav);
        }
    }
    app.emit(REMOTE_KEY_EVENT, action).map_err(|e| e.to_string())
}

/// How a remote button maps onto the app's own browser window while that
/// window is open. `None`: the app itself handles the button.
fn in_app_browser_action(action: &str) -> Option<&'static str> {
    Some(match action {
        "up" => "scroll-up",
        "down" => "scroll-down",
        "left" => "back-or-close",
        "right" => "forward",
        "enter" => "activate",
        "back" => "back-or-close",
        "home" => "close",
        "play_pause" => "play-pause",
        "stop" => "stop",
        _ => return None,
    })
}

/// The event the app's own screen listens on to open ONE capture.
pub const PLAY_RECORDING_EVENT: &str = "player://recording";

/// Put one named capture on THIS machine's screen.
///
/// A kiosk has no pointer and its library is a grid of tiles behind a remote:
/// there was no way to ask it to play a specific file, which also meant a
/// 60p capture could not be measured end to end without a human in front of the
/// TV. The event carries the capture's absolute path; `app.ts` navigates to the
/// library and the page plays the row it already indexed.
///
/// Only a file INSIDE the recordings folder is accepted (resolved, so `..` and
/// symlinks cannot escape it): this presses a button in the library, it is not
/// an "open any path on this host" channel. Deliberately absent from the LAN
/// dispatch table — a LAN client plays media in its own browser, and putting
/// video on the host's TV is the host's business.
#[tauri::command]
pub fn play_recording_on_screen(app: crate::AppHandle, file_path: String) -> Result<(), String> {
    if !crate::has_viewer(&app) {
        return Err(
            "this host has no screen: there is no player to open (a headless box runs the app \
             without a window, and no browser is connected to its gateway)"
                .to_string(),
        );
    }
    let resolved = resolve_capture_in(&current_recording_dir(&app), &file_path)?;
    app.emit(PLAY_RECORDING_EVENT, resolved.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

/// Resolve `file_path` to an existing file INSIDE the recordings folder.
///
/// Split out of the command so the rule that matters — a request cannot walk
/// out of the library with `..` or a symlink — is testable without an app.
fn resolve_capture_in(root: &std::path::Path, file_path: &str) -> Result<PathBuf, String> {
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let wanted = PathBuf::from(file_path.trim());
    if wanted.as_os_str().is_empty() {
        return Err("no capture named".to_string());
    }
    let resolved = wanted
        .canonicalize()
        .map_err(|e| format!("no such capture: {} ({e})", wanted.display()))?;
    if !resolved.starts_with(&root) {
        return Err(format!(
            "{} is outside the recordings folder — this plays what the library holds, it does \
             not open arbitrary paths",
            resolved.display()
        ));
    }
    if !resolved.is_file() {
        return Err(format!("{} is not a file", resolved.display()));
    }
    Ok(resolved)
}

/// The event the app's own screen listens on to open a page.
pub const APP_NAVIGATE_EVENT: &str = "app://navigate";

/// The event the app's own screen listens on to pause/resume/stop whatever is playing.
pub const PLAYER_CONTROL_EVENT: &str = "player://control";

/// The event the app's own screen listens on to put ONE song in the music player.
pub const PLAY_MUSIC_EVENT: &str = "player://music";

/// Every page the app declares. A navigation request may only name one of
/// these: an MCP tool (or a script) should not be able to walk the router into
/// a path that does not exist and leave the screen blank.
pub const APP_ROUTES: &[&str] = &[
    "/",
    "/about",
    "/radio",
    "/music",
    "/entities",
    "/radio/recordings",
    "/podcasts",
    "/podcasts/subscribed",
    "/feeds",
    "/subscriptions",
    "/iptv",
    "/iptv/recordings",
    "/upcoming",
    "/media",
    "/pose-demo",
    "/remote",
    "/cars",
    "/grocery",
    "/youtube",
    "/gaming",
];

/// What a person (or a model) calls a page, folded onto the route it means.
///
/// A model asked to "open my recordings" should not have to know that this app
/// spells it `/iptv/recordings`, and a pasted link is a way of naming a page
/// too. Unknown words return `None` — a guess at a route is how a screen ends
/// up blank.
pub fn canonical_route(request: &str) -> Option<&'static str> {
    let raw = request.trim().to_ascii_lowercase();
    if raw.is_empty() {
        return None;
    }
    // A pasted link names a host and a path: the path is the page.
    let raw = match raw.split_once("://") {
        Some((_, rest)) => match rest.split_once('/') {
            Some((_, path)) => format!("/{path}"),
            None => "/".to_string(),
        },
        None => raw,
    };
    // A query or a fragment is not part of the page's identity.
    let raw = raw.split(|c| c == '?' || c == '#').next().unwrap_or("").trim();
    let key = raw.trim_end_matches('/');
    let route = match key {
        "" | "/" | "home" | "dashboard" | "start" => "/",
        "tv" | "guide" | "iptv" | "/iptv" | "live tv" | "live" => "/iptv",
        "recordings"
        | "library"
        | "my recordings"
        | "now playing"
        | "iptv recordings"
        | "/iptv/recordings" => "/iptv/recordings",
        "upcoming" | "coming up" | "/upcoming" => "/upcoming",
        "radio" | "internet radio" | "/radio" => "/radio",
        "music" | "songs" | "/music" => "/music",
        "entities" | "knowledge" | "entity index" | "/entities" => "/entities",
        "podcasts" | "podcast" | "/podcasts" => "/podcasts",
        "subscribed podcasts" | "my podcasts" | "/podcasts/subscribed" => {
            "/podcasts/subscribed"
        }
        "feeds" | "rss" | "/feeds" => "/feeds",
        "subscriptions" | "my feeds" | "/subscriptions" => "/subscriptions",
        "radio recordings" | "/radio/recordings" => "/radio/recordings",
        "cars" | "car shopper" | "car shopping" | "/cars" => "/cars",
        "grocery" | "groceries" | "shopping" | "/grocery" => "/grocery",
        "youtube" | "/youtube" => "/youtube",
        "gaming" | "games" | "twitch" | "steam" | "/gaming" => "/gaming",
        "about" | "settings" | "/about" => "/about",
        "remote" | "phone remote" | "/remote" => "/remote",
        "media" | "/media" => "/media",
        "pose" | "pose demo" | "/pose-demo" => "/pose-demo",
        _ => return None,
    };
    Some(route)
}

/// What `app_control_playback` accepts, folded onto the action the screen's
/// handler understands (`play` is `resume`; `unmute` is its own action).
pub fn canonical_playback_action(action: &str) -> Option<&'static str> {
    match action.trim().to_ascii_lowercase().as_str() {
        "pause" => Some("pause"),
        "resume" | "play" | "unpause" => Some("resume"),
        "stop" => Some("stop"),
        "mute" => Some("mute"),
        "unmute" => Some("unmute"),
        "volume_up" | "volume up" | "louder" => Some("volume_up"),
        "volume_down" | "volume down" | "quieter" => Some("volume_down"),
        _ => None,
    }
}

/// Open one of the app's own pages on THIS machine's screen.
///
/// The MCP child is a separate process with no webview of its own, so a
/// navigation request reaches the running app over its loopback gateway, which
/// runs this command and emits the event the app shell listens on. A route is
/// validated against `APP_ROUTES` (with the names people actually use folded
/// on by `canonical_route`), so a model cannot walk the router somewhere that
/// does not exist.
#[tauri::command]
pub fn app_navigate(app: crate::AppHandle, route: String) -> Result<(), String> {
    if !crate::has_viewer(&app) {
        return Err(
            "this host has no screen: there is no page to open (a headless box runs the app \
             without a window, and no browser is connected to its gateway)"
                .to_string(),
        );
    }
    let route = canonical_route(&route).ok_or_else(|| {
        format!(
            "“{}” is not a page this app has — ask for one of: {}",
            route.trim(),
            APP_ROUTES.join(", ")
        )
    })?;
    app.emit(APP_NAVIGATE_EVENT, route.to_string())
        .map_err(|e| e.to_string())
}

/// Pause, resume, stop or change the volume of whatever is playing on THIS
/// machine's screen.
///
/// One document-level handler already applies this vocabulary to every live
/// media element (radio, podcasts, live TV and the library), so this command
/// reuses it instead of teaching each player a second control path.
#[tauri::command]
pub fn app_control_playback(app: crate::AppHandle, action: String) -> Result<(), String> {
    if !crate::has_viewer(&app) {
        return Err(
            "this host has no screen: there is no player to control (a headless box runs the \
             app without a window, and no browser is connected to its gateway)"
                .to_string(),
        );
    }
    let action = canonical_playback_action(&action).ok_or_else(|| {
        format!(
            "unknown playback action: {} (use pause, resume, stop, mute, unmute, volume_up or \
             volume_down)",
            action.trim()
        )
    })?;
    app.emit(PLAYER_CONTROL_EVENT, action.to_string())
        .map_err(|e| e.to_string())
}

/// Put one library song on THIS machine's screen.
///
/// The track id is resolved against the store first, so a stale or invented id
/// is an error rather than a player that opens and says nothing. The page
/// receives `?play=<id>`, which survives it being lazy-loaded.
#[tauri::command]
pub fn play_music_on_screen(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    track_id: String,
) -> Result<(), String> {
    if !crate::has_viewer(&app) {
        return Err(
            "this host has no screen: there is no player to open (a headless box runs the app \
             without a window, and no browser is connected to its gateway)"
                .to_string(),
        );
    }
    let id = track_id.trim();
    if id.is_empty() {
        return Err("no song named".to_string());
    }
    if state.store.music_track_get(id)?.is_none() {
        return Err(format!(
            "no song in this library has id {id} — ask the music library for what is there"
        ));
    }
    app.emit(PLAY_MUSIC_EVENT, id.to_string())
        .map_err(|e| e.to_string())
}

/// The loopback address of this app's own gateway, for the MCP child.
///
/// The child is a separate process, so it reaches the running app the same way
/// a LAN tab does. `local_asset_base` is the address the shell's own media URLs
/// use and is only set when the gateway bound a loopback interface; the
/// fallback reads the deployment's port, then the default.
pub fn app_gateway_url() -> String {
    if let Some(base) = crate::lan_server::local_asset_base() {
        return base;
    }
    let port = std::env::var("THEDOREY_LAN_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(8780);
    format!("http://127.0.0.1:{port}")
}

/// One transcript-search hit: the recording it belongs to (file_path =
/// the capture's mp4, directly playable through the asset protocol),
/// plus the matched line's cue timestamp and text.
#[derive(serde::Serialize)]
pub struct RadioTranscriptHit {
    file_path: String,
    file_name: String,
    ts: String,
    text: String,
}

/// `<stem>.txt` beside a capture, one directory level deep.
///
/// The organizer files captures under `<recordings>/<Show>/`, and the library
/// only ever uses that one level (`retention::scan_captures` reads the same
/// depth), so a transcript search that read the ROOT alone missed every
/// capture the library organizes — which is most of them. Live-session scratch
/// dirs are skipped: their names carry the `-media-` marker, and nothing in
/// them is a recording a person can play.
fn transcript_sidecars(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let is_txt = |path: &std::path::Path| {
        path.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("txt"))
                .unwrap_or(false)
    };
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    let mut subdirs: Vec<std::path::PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let scratch = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.contains("-media-"))
                .unwrap_or(true);
            if !scratch {
                subdirs.push(path);
            }
            continue;
        }
        if is_txt(&path) {
            out.push(path);
        }
    }
    for sub in subdirs {
        if let Ok(entries) = std::fs::read_dir(&sub) {
            for entry in entries.flatten() {
                let path = entry.path();
                if is_txt(&path) {
                    out.push(path);
                }
            }
        }
    }
    out.sort(); // stable hit order across polls
    out
}

/// The playable file a transcript belongs to.
///
/// The first version only looked for `.mp4`, so a `.mkv`, `.ts` or a cut
/// `.m4a` capture matched its transcript and then could not be played — the hit
/// was dropped as if the transcript were orphaned.
fn capture_beside(txt: &std::path::Path) -> Option<std::path::PathBuf> {
    ["mp4", "mkv", "webm", "ts", "m4a", "mp3", "aac", "flac", "wav"]
        .iter()
        .map(|ext| txt.with_extension(ext))
        .find(|candidate| candidate.is_file())
}

/// Case-insensitive substring search over the whisper transcripts beside native
/// captures (`<stem>.txt`, written by the caption decode or the whisper batch).
/// One hit per matched line; ts hugs the cue marker `[MM:SS.mmm] ` prefix the
/// writer emits, empty for lines without one. Covers the recordings root AND
/// one level of `<Show>/` folders, and any playable capture extension — this is
/// "search what was SAID in my library", not a radio-only scan. Capped: 100
/// hits overall (early-exit — recordings scans shouldn't grow unbounded with the
/// library). Returns [] for empty queries and for machines without the
/// recordings dir at all.
#[tauri::command]
pub fn radio_transcript_search(
    app: crate::AppHandle,
    query: String,
) -> Result<Vec<RadioTranscriptHit>, String> {
    const MAX_HITS: usize = 100;
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(vec![]);
    }
    let dir = current_recording_dir(&app);
    let mut hits: Vec<RadioTranscriptHit> = Vec::new();
    for txt in transcript_sidecars(&dir) {
        let Some(capture) = capture_beside(&txt) else {
            continue; // txt without its capture (deleted mid-run?) — not playable
        };
        let Ok(text) = std::fs::read_to_string(&txt) else {
            continue;
        };
        let file_path = capture.to_string_lossy().into_owned();
        let file_name = capture
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        for line in text.lines() {
            let lower = line.to_lowercase();
            if !lower.contains(&needle) {
                continue;
            }
            // `[MM:SS.mmm] text` cue prefix (the batch writer's shape).
            let (ts, body) = match (line.find('['), line.find("] ")) {
                (Some(a), Some(b)) if a == 0 && b > a => {
                    (line[1..b].to_string(), line[b + 2..].to_string())
                }
                _ => (String::new(), line.to_string()),
            };
            hits.push(RadioTranscriptHit {
                file_path: file_path.clone(),
                file_name: file_name.clone(),
                ts,
                text: body,
            });
            if hits.len() >= MAX_HITS {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

/// Percent-encode a path for use in an asset:// URL, matching Tauri's
/// `convertFileSrc` on the JS side (encodeURIComponent semantics).
fn asset_encode(path: &str) -> String {
    const UNENCODED: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(path, UNENCODED).to_string()
}

/// Asset-protocol URL for a path, in the shape THIS platform's webview can
/// actually fetch — the same switch Tauri's own JS `convertFileSrc` makes.
///
/// WebView2 (Windows) has no `asset://` scheme at all: wry serves the asset
/// protocol at `http://asset.localhost/<encoded>`, and a hand-built
/// `asset://localhost/…` URL dies as a CORS-blocked request ("Cross origin
/// requests are only supported for protocol schemes: …", hls.js then reports
/// a fatal manifestLoadError and plays nothing — bench-verified: the same
/// playlist fetched as `http://asset.localhost/…` answers 200 with the
/// manifest). Everything that rides this helper (live tuner playlists,
/// caption tracks, the internet timeshift buffer) was unfetchable on Windows.
///
/// `windows` is a parameter rather than `cfg!` so both shapes are unit-tested
/// on every host.
fn asset_url_shape(windows: bool, encoded_path: &str) -> String {
    if windows {
        format!("http://asset.localhost/{encoded_path}")
    } else {
        format!("asset://localhost/{encoded_path}")
    }
}

/// Playback URL for `path` through the asset protocol, platform-correct.
fn asset_playback_url(path: &std::path::Path) -> String {
    asset_url_shape(cfg!(windows), &asset_encode(&path.to_string_lossy()))
}

/// Tuners the host can be scanned with, plus the scan files available for
/// sweeps. Replaces thedoreyclient's /iptv/tuner-scan/tuners.
///
/// Linux: /dev/dvb/adapterN with a demux0 node, and the dvb-apps ATSC
/// frequency lists. Windows has neither — the scan rides TSDuck (BDA tuners
/// via `-I dvb`, `tsscan --usa` for the band layout), so the list carries the
/// BDA devices and one synthetic frequency-list entry the Windows scan
/// ignores. `hint` explains an empty list, where the platform-specific
/// answer differs ("/dev/dvb" means nothing on Windows).
#[tauri::command]
pub fn tuner_list() -> serde_json::Value {
    if cfg!(windows) {
        let tuners: Vec<String> = crate::win_tuner::list_devices()
            .iter()
            .map(|d| format!("BDA {}: {} ({})", d.index, d.name, d.standards))
            .collect();
        let hint = if !tuners.is_empty() {
            String::new()
        } else if crate::win_tuner::scan_available() {
            "no BDA tuner found — attach an ATSC/DVB tuner (TSDuck is installed)".to_string()
        } else {
            "TSDuck not found — install it (winget install -e --id TSDuck.TSDuck) to scan"
                .to_string()
        };
        return serde_json::json!({
            "tuners": tuners,
            "scanFiles": [crate::win_tuner::WIN_SCAN_FILE],
            "defaultScanFile": crate::win_tuner::WIN_SCAN_FILE,
            "hint": hint,
        });
    }
    let tuners = crate::tuner::list_tuners();
    let hint = if tuners.is_empty() {
        "no /dev/dvb adapters with a demux0 node — attach a tuner (or pass it into the container)"
            .to_string()
    } else {
        String::new()
    };
    serde_json::json!({
        "tuners": tuners,
        "scanFiles": crate::tuner::available_scan_files()
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect::<Vec<String>>(),
        "defaultScanFile": crate::tuner::DEFAULT_SCAN_FILE,
        "hint": hint,
    })
}

/// List previously scanned channels (the tuner database rows the mapping
/// workflow edits). Replaces thedoreyclient's /iptv/tuner-scan/channels.
#[tauri::command]
pub fn tuner_channels_list(
    state: tauri::State<AppState>,
) -> Result<Vec<crate::store::ScannedChannelRow>, String> {
    state.store.scanned_channels_list()
}

/// Fetch the mux's on-air EPG (PSIP): now/next + 12 h of events per
/// virtual channel, with titles, ETT descriptions and ratings. Holds the
/// DVB adapter for ~10–25 s; ASYNC for the same reason as tuner_live_start
/// (a sync command runs on the MAIN thread and freezes the webview).
#[cfg(all(target_os = "linux", not(mobile)))]
#[tauri::command(async)]
pub async fn tuner_epg_fetch(rf: u8) -> Result<crate::epg::EpgGuide, String> {
    let adapter = 0u32;
    tauri::async_runtime::spawn_blocking(move || crate::epg::fetch_epg(adapter, rf))
        .await
        .map_err(|e| format!("epg task failed: {e}"))?
}

/// EPG fetch stub on platforms without the native tuner path.
#[cfg(not(all(target_os = "linux", not(mobile))))]
#[tauri::command(async)]
pub async fn tuner_epg_fetch(_rf: u8) -> Result<crate::epg::EpgGuide, String> {
    Err("EPG requires the native tuner (Linux desktop)".into())
}

/// Stage of the running/most-recent EPG fetch, for the webview's progress
/// poll while the fetch promise is in flight (~10–25 s on air). Same
/// pattern as `tuner_scan_status`.
#[cfg(all(target_os = "linux", not(mobile)))]
#[tauri::command]
pub fn tuner_epg_status() -> Result<Option<crate::epg::EpgProgress>, String> {
    Ok(crate::epg::epg_progress())
}

/// Non-Linux arm: the fetch stub never runs a job, so there is no progress.
#[cfg(not(all(target_os = "linux", not(mobile))))]
#[tauri::command]
pub fn tuner_epg_status() -> Result<Option<crate::epg::EpgProgress>, String> {
    Ok(None)
}

// ---------------------------------------------------------------------------
// Schedules Direct local-DB EPG (per-user capture, read-only)
// ---------------------------------------------------------------------------

// --- native SD capture client ---------------------------------------------
// Writes the same capture DB the grabber maintains — credentials once on the
// About page, then the app refreshes it in-process (no Perl, no Strawberry).

/// Status of the user's local Schedules Direct capture
/// (~/.xmltv/SchedulesDirect.DB written by tv_grab_zz_sdjson_sqlite):
/// DB present, which lineups it holds, how much guide data there is.
/// Works on every platform — it's just a read-only SQLite file.
#[tauri::command]
pub fn sd_epg_status(db_path: Option<String>) -> Result<crate::sd_epg::SdEpgStatus, String> {
    Ok(crate::sd_epg::sd_epg_status(db_path))
}

/// Link status of the native SD capture client: credentials recorded,
/// grab running/phase, last success or error. Cheap — settings reads.
#[tauri::command]
pub fn sd_grab_status() -> crate::sd_client::GrabStatus {
    crate::sd_client::grab_status()
}

/// Save SD credentials after a REAL validation login (the API's rejection
/// text is the UI error), then kick the first grab. Heavy(login round-trip)
/// → blocking pool, like the sd_epg reads.
#[tauri::command(async)]
pub async fn sd_link_account(username: String, password: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_client::link_account(&username, &password)
    })
    .await
    .map_err(|e| format!("sd link task failed: {e}"))?
}

/// Manual refresh (About-panel button). False when a grab is already
/// running — the UI keys off that instead of erroring.
#[tauri::command]
pub fn sd_grab_now() -> bool {
    crate::sd_client::spawn_grab()
}

/// Fetch the guide for one lineup straight from the local SD capture.
/// Read-only on the user's own DB (WAL lets this run during a grab);
/// ASYNC like the tuner fetches — large captures take seconds.
/// `station_ids` restricts the read to `<CALLSIGN>.us@SD` rows (the
/// viewer joins only mapped stations; an unfiltered OTA lineup ships
/// ~17 MB over the LAN IPC bridge and takes 10+ s to build).
#[tauri::command(async)]
pub async fn sd_epg_fetch(
    lineup: String,
    db_path: Option<String>,
    station_ids: Option<Vec<String>>,
) -> Result<crate::sd_epg::SdGuide, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_epg::fetch_sd_guide(&lineup, db_path, station_ids.as_deref())
    })
    .await
    .map_err(|e| format!("sd epg task failed: {e}"))?
}

/// Artwork + cast enrichment for one SD program: reads the artwork sidecar
/// (~/.xmltv/SD-artwork/<id>/), filled by the in-app `sd_artwork` worker or
/// `scripts/sd-fetch-artwork.py`, plus the capture's cast list. No network,
/// no SD credentials in the shell. ASYNC + blocking pool for symmetry with
/// the other sd_epg reads.
#[tauri::command(async)]
pub async fn sd_epg_program_detail(
    program_id: String,
    db_path: Option<String>,
    artwork_dir: Option<String>,
) -> Result<crate::sd_epg::SdProgramDetail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_epg::sd_epg_program_detail(&program_id, db_path, artwork_dir)
    })
    .await
    .map_err(|e| format!("sd program detail task failed: {e}"))?
}

/// Freshness and last-run outcome of the artwork sidecar the Coming up grid
/// reads (`scripts/sd-fetch-artwork.py` writes it on the host, nightly).
/// The fetch is a cron job and Schedules Direct caps image requests per day,
/// so "this show has no poster" and "posters stopped arriving" look identical
/// from a page — this read is how it tells them apart. ASYNC + blocking pool
/// like the other sd_epg reads (it walks the programme dirs once).
#[tauri::command(async)]
pub async fn sd_artwork_status(
    artwork_dir: Option<String>,
) -> Result<crate::sd_epg::SdArtworkStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_epg::sd_artwork_status(artwork_dir)
    })
    .await
    .map_err(|e| format!("sd artwork status task failed: {e}"))
}

/// Title search over the SD capture's series programs — the recordings
/// library's fallback resolver: recordings not scheduled through the DVR
/// (local IPTV captures, manual saves) carry no sdProgramId, so their
/// show tiles look up their series by DISPLAY TITLE instead. ASYNC +
/// blocking pool like the other sd_epg reads (LIKE-scan over `programs`).
#[tauri::command(async)]
pub async fn sd_epg_program_search(
    title: String,
    db_path: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<crate::sd_epg::SdProgramMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_epg::sd_epg_program_search(&title, db_path, limit)
    })
    .await
    .map_err(|e| format!("sd program search task failed: {e}"))?
}

/// Per-episode metadata for the recordings library: the airing of one
/// series active at a given epoch (episode title + description from the
/// SD capture's program rows). ASYNC + blocking pool like the other
/// sd_epg reads; ~2 ms against the live capture.
#[tauri::command(async)]
pub async fn sd_epg_program_airing(
    program_id: String,
    start_epoch: i64,
    db_path: Option<String>,
) -> Result<Option<crate::sd_epg::SdProgramAiring>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::sd_epg::sd_epg_program_airing(&program_id, start_epoch, db_path)
    })
    .await
    .map_err(|e| format!("sd program airing task failed: {e}"))?
}

/// Recording metadata SIDEcar stored ALONGSIDE the capture itself:
/// `<recording>.sd.json` next to the media file (e.g.
/// `Show_Channel_20260915_1100.mp4.sd.json`). Holds the SD enrichment —
/// program id, poster/episode images, cast, genres, series description,
/// and the per-recording episode title/description — so the recordings
/// page stays enriched across restarts and far past the capture's ~7-day
/// schedule window, instead of re-resolving (or failing to) from a live
/// query. The frontend composes and owns the schema; here we only
/// validate, read, and write. Sidecar writes append `.sd.json` to the
/// recording's existing path (no joins at other locations), and saving
/// requires the media file to exist first.
#[tauri::command(async)]
pub async fn recording_sd_meta_load(
    file_path: String,
) -> Result<Option<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cleaned = file_path.trim();
        if cleaned.is_empty() {
            return Ok(None);
        }
        let sidecar = PathBuf::from(format!("{cleaned}.sd.json"));
        match std::fs::read_to_string(&sidecar) {
            Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(value) => Ok(Some(value)),
                Err(_) => Ok(None), // corrupt sidecar reads as absent; a resave overwrites it
            },
            Err(_) => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("recording sd meta load task failed: {e}"))?
}

/// Save an SD metadata sidecar next to a recording file. Returns the
/// sidecar path on success; an error when the media file is missing or
/// the payload is not JSON.
#[tauri::command(async)]
pub async fn recording_sd_meta_save(file_path: String, payload: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cleaned = file_path.trim();
        if cleaned.is_empty() {
            return Err("empty recording path".into());
        }
        let media = PathBuf::from(cleaned);
        if !media.is_file() {
            return Err(format!(
                "refusing to write sidecar: recording missing at {cleaned}"
            ));
        }
        let value = serde_json::from_str::<serde_json::Value>(&payload)
            .map_err(|e| format!("sidecar payload is not JSON: {e}"))?;
        let sidecar = PathBuf::from(format!("{cleaned}.sd.json"));
        std::fs::write(
            &sidecar,
            serde_json::to_vec_pretty(&value)
                .map_err(|e| format!("sidecar serialize failed: {e}"))?,
        )
        .map_err(|e| format!("sidecar write failed: {e}"))?;
        Ok(sidecar.display().to_string())
    })
    .await
    .map_err(|e| format!("recording sd meta save task failed: {e}"))?
}

/// Read MANY recording sidecars in one call, in the order asked.
///
/// The library asks about every capture it draws, and asking one IPC at a time
/// made the sidecars the page's entry fee: 200 captures meant 200 round trips
/// before a single kind, genre or rating could be drawn (measured 5.5-8.2 s to
/// the first priced tile over the LAN gateway, against 1.5-1.8 s once the reads
/// rode one call). Answers are positional — `None` for a missing or corrupt
/// sidecar — so the caller keys them by index rather than re-matching paths.
#[tauri::command(async)]
pub async fn recording_sd_meta_load_many(
    file_paths: Vec<String>,
) -> Result<Vec<Option<serde_json::Value>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(file_paths
            .iter()
            .map(|file_path| {
                let cleaned = file_path.trim();
                if cleaned.is_empty() {
                    return None;
                }
                let sidecar = PathBuf::from(format!("{cleaned}.sd.json"));
                let raw = std::fs::read_to_string(&sidecar).ok()?;
                // A corrupt sidecar reads as absent, exactly as the single read.
                serde_json::from_str::<serde_json::Value>(&raw).ok()
            })
            .collect())
    })
    .await
    .map_err(|e| format!("recording sd meta load task failed: {e}"))?
}

/// Stations in the local SD capture for the STATION MAPPING picker: ids
/// (`<CALLSIGN>.us@SD`), channums, names and schedule coverage. OTA
/// lineups only by default; pass `lineup` to scope explicitly. ASYNC —
/// the schedule-count subquery touches ~1M rows on a full capture.
#[tauri::command(async)]
pub async fn sd_epg_stations(
    lineup: Option<String>,
    db_path: Option<String>,
) -> Result<Vec<crate::sd_epg::SdStationInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::sd_epg::sd_epg_stations(lineup, db_path))
        .await
        .map_err(|e| format!("sd epg stations task failed: {e}"))?
}

/// Start a tuner sweep over the ATSC band and import the result into the
/// shell's SQLite store. Native path: spawns an in-process scan job (tune →
/// PAT/TVCT/PMT per frequency, progress pollable via `tuner_scan_status`)
/// and returns immediately. Falls back to the legacy synchronous
/// dvbv5-scan sweep when the native job can't start (e.g. no /dev/dvb).
/// Native scan-job status helper. In-process tuner access only exists on
/// Linux desktop (`native_tuner` is cfg-gated the same way in lib.rs);
/// Windows/BDA and mobile shells report no native job so callers fall
/// through to the legacy dvbv5-scan sweep.
#[cfg(all(target_os = "linux", not(mobile)))]
fn native_scan_scanning() -> bool {
    crate::native_tuner::native_scan_status()
        .map(|s| s.phase == "scanning")
        .unwrap_or(false)
}

#[cfg(not(all(target_os = "linux", not(mobile))))]
fn native_scan_scanning() -> bool {
    false
}

#[cfg(all(target_os = "linux", not(mobile)))]
fn try_begin_native_scan(
    adapter: u32,
    store: std::sync::Arc<crate::store::Store>,
    replace: bool,
) -> bool {
    crate::native_tuner::begin_native_scan(adapter, store, replace)
}

#[cfg(not(all(target_os = "linux", not(mobile))))]
fn try_begin_native_scan(
    _adapter: u32,
    _store: std::sync::Arc<crate::store::Store>,
    _replace: bool,
) -> bool {
    false
}

#[cfg(all(target_os = "linux", not(mobile)))]
fn native_scan_status_json() -> Option<serde_json::Value> {
    crate::native_tuner::native_scan_status().map(|s| {
        serde_json::json!({
            "phase": s.phase,
            "currentRf": s.current_rf,
            "total": s.total,
            "done": s.done,
            "found": s.found,
            "imported": s.imported,
            "error": s.error,
        })
    })
}

#[cfg(not(all(target_os = "linux", not(mobile))))]
fn native_scan_status_json() -> Option<serde_json::Value> {
    None
}

// Windows band scan (TSDuck `tsscan`): the same poll contract as the native
// Linux job, so the About page's progress display is platform-blind.

#[cfg(windows)]
fn begin_win_scan_scan(
    adapter: u32,
    store: std::sync::Arc<crate::store::Store>,
    replace: bool,
) -> Result<(), String> {
    crate::win_tuner::begin_win_scan(adapter, store, replace)
}

#[cfg(not(windows))]
fn begin_win_scan_scan(
    _adapter: u32,
    _store: std::sync::Arc<crate::store::Store>,
    _replace: bool,
) -> Result<(), String> {
    Err("the Windows TV scan is unavailable on this platform".into())
}

#[cfg(windows)]
fn win_scan_status_json() -> Option<serde_json::Value> {
    // The mapping lives in win_tuner so it is unit-tested against the UI's
    // TunerScanStatus keys (scan_status_wire_is_camel_case_for_the_ui).
    crate::win_tuner::win_scan_status().map(|s| crate::win_tuner::win_scan_status_wire(&s))
}

#[cfg(not(windows))]
fn win_scan_status_json() -> Option<serde_json::Value> {
    None
}

#[cfg(windows)]
fn cancel_win_scan() -> bool {
    crate::win_tuner::win_scan_cancel();
    true
}

#[cfg(not(windows))]
fn cancel_win_scan() -> bool {
    false
}

#[tauri::command]
pub fn tuner_scan_run(
    state: tauri::State<AppState>,
    scan_file: Option<String>,
    adapter: Option<u32>,
    replace_existing: Option<bool>,
) -> Result<serde_json::Value, String> {
    let adapter = adapter.unwrap_or(0);
    let replace = replace_existing.unwrap_or(true);
    // A job already running: report it instead of silently starting a
    // second sweep over the same adapter.
    if native_scan_scanning() {
        return Ok(serde_json::json!({ "started": false, "native": true, "busy": true }));
    }
    if try_begin_native_scan(adapter, state.store.clone(), replace) {
        return Ok(serde_json::json!({ "started": true, "native": true }));
    }
    // Windows: TSDuck's tsscan replaces dvbv5-scan — there is no /dev/dvb and
    // no dvb-apps frequency file, so a real scan job has to exist before the
    // legacy fallback below (which cannot work there) can claim the adapter.
    // `scan_file` is deliberately ignored: the `--usa` region layout drives
    // the sweep.
    if cfg!(windows) {
        match begin_win_scan_scan(adapter, state.store.clone(), replace) {
            Ok(()) => {
                return Ok(serde_json::json!({ "started": true, "native": false, "windows": true }))
            }
            Err(err) => return Err(err),
        }
    }
    // Legacy fallback (also its own error surface when the adapter is held).
    let scan_file = scan_file
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| crate::tuner::DEFAULT_SCAN_FILE.to_string());
    let result = crate::tuner::run_dvbv5_scan(&state.store, &scan_file, adapter, replace);
    Ok(serde_json::json!({
        "started": false,
        "native": false,
        "success": result.success,
        "error": result.error,
        "outputTail": result.output_tail,
        "imported": result.imported,
        "outputFile": result.output_file,
        "channels": result.channels,
    }))
}

/// Progress of the scan job, if one has ever run this session:
/// phase "scanning" | "done" | "error". Polled by the webview while its
/// scan request reports the job was started. Native (Linux) job first; on
/// Windows the TSDuck band-scan job is the only one that exists.
#[tauri::command]
pub fn tuner_scan_status() -> Result<Option<serde_json::Value>, String> {
    Ok(native_scan_status_json().or_else(win_scan_status_json))
}

/// Stop a running Windows band scan (`tsscan`, a minutes-long sweep). The
/// native Linux scan has no cancel — it is bounded by its own timeout — so
/// this reports false there.
#[tauri::command]
pub fn tuner_scan_cancel() -> Result<bool, String> {
    Ok(cancel_win_scan())
}

// ------------------------------------------------------------------
// OTA radio (RTL-SDR): the radio twin of the tuner-scan commands —
// sweep the FM band, name stations via RDS, save to the local store,
// listen live / record through the same HLS session machinery as TV.
// ------------------------------------------------------------------

/// Start an OTA radio band scan (rtl_power sweep + RDS probes). Returns
/// `{started, busy?}`; poll `radio_ota_scan_status` for progress.
#[tauri::command]
pub fn radio_ota_scan_run(state: tauri::State<AppState>) -> Result<serde_json::Value, String> {
    match crate::radio_ota::begin_radio_scan(std::sync::Arc::clone(&state.store)) {
        Ok(()) => Ok(serde_json::json!({ "started": true })),
        Err(err) if err.contains("already running") => {
            Ok(serde_json::json!({ "started": false, "busy": true }))
        }
        Err(err) => Err(err),
    }
}

/// Quick dongle state probe for the Scan button: "present" | "busy" |
/// "absent" | "unknown". Lets the UI fail fast (with the same message the
/// sweep would give) instead of burning the rtl_power budget on a doomed
/// run. "unknown" — rtl_test missing or probe inconclusive — must not
/// block the scan; the sweep decides.
#[tauri::command]
pub fn radio_ota_dongle_state() -> Result<String, String> {
    Ok(match crate::radio_ota::dongle_state() {
        crate::radio_ota::DongleState::Present => "present",
        crate::radio_ota::DongleState::Busy => "busy",
        crate::radio_ota::DongleState::Absent => "absent",
        crate::radio_ota::DongleState::Unknown => "unknown",
    }
    .to_string())
}

/// Liveness of a native media session (live/record): false once its child
/// exited and the self-clean watcher dropped it — its playlist is frozen
/// from that point. The radio player's watchdog polls this so a dead
/// tuner session surfaces as "retune" instead of looping stale audio.
#[tauri::command]
pub fn media_session_alive(id: String) -> Result<bool, String> {
    Ok(crate::media::sessions().is_alive(&id))
}

/// One-shot health snapshot of the whole media subsystem: tracked
/// sessions (id, kind, title, channel, fresh output) plus dongle state.
/// The single diagnostic surface for external-media sessions — instead
/// of grepping processes whenever playback misbehaves.
/// The dongle state, memoized for the readers that POLL it.
///
/// `radio_ota::dongle_state` runs `rtl_test -t`: measured on media-box that costs
/// **3.4 s** on a box with no SDR stick (the probe burns its own timeout), and
/// the header's OTA chip reads `media_health` every 60 s for an 856-byte
/// answer — 3 s of a core a minute to learn nothing changed. The state only
/// moves when a dongle is plugged in or a scan claims it, so the polling reader
/// waits out a short memo (`THEDOREY_DONGLE_PROBE_SECS`, default 60, 0 = never
/// cache) while a scan's own pre-flight keeps calling `dongle_state()` for the
/// exact answer.
fn dongle_state_cached() -> crate::radio_ota::DongleState {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    static LAST: Mutex<Option<(Instant, crate::radio_ota::DongleState)>> = Mutex::new(None);
    let ttl = std::env::var("THEDOREY_DONGLE_PROBE_SECS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(60);
    if ttl == 0 {
        return crate::radio_ota::dongle_state();
    }
    if let Ok(guard) = LAST.lock() {
        if let Some((at, state)) = guard.as_ref() {
            if at.elapsed() < Duration::from_secs(ttl) {
                return state.clone();
            }
        }
    }
    let state = crate::radio_ota::dongle_state();
    if let Ok(mut guard) = LAST.lock() {
        *guard = Some((Instant::now(), state.clone()));
    }
    state
}

#[tauri::command]
pub fn media_health(state: tauri::State<AppState>) -> Result<serde_json::Value, String> {
    let sessions = crate::media::sessions()
        .health_snapshot()
        .into_iter()
        .map(|s| {
            serde_json::json!({
                "id": s.id,
                "kind": s.kind,
                "title": s.title,
                "channel": s.channel,
                "producing": s.producing,
            })
        })
        .collect::<Vec<_>>();
    let dongle = dongle_state_cached();
    Ok(serde_json::json!({
        "sessions": sessions,
        "dongle": match dongle {
            crate::radio_ota::DongleState::Present => "present",
            crate::radio_ota::DongleState::Busy => "busy",
            crate::radio_ota::DongleState::Absent => "absent",
            crate::radio_ota::DongleState::Unknown => "unknown",
        },
        // Physical DVB tuners on the host — clients derive "can another
        // OTA recording start?" from sessions-vs-tuners without hardcoding.
        "tuners": crate::tuner::list_tuners().len(),
        // OTA captures the host can carry AT ONCE: the tuner count capped by
        // the encode path (a Pi 4B enumerates two tuners but one safe
        // concurrent OTA capture — see media::dvr_ota_capacity). Clients use
        // this for the limit they show and warn against, so it never promises
        // more than the engine will actually start. 0 = unknown.
        "otaCapacity": crate::media::ota_capture_capacity(),
        // The same budget in ENCODE UNITS, plus the price of each programme the
        // host has actually measured (`rf=N;program=M` → units). A client that
        // prices an airing itself — the header chip, the web DVR engine — must
        // spend units, not slots: an SD subchannel costs a third of an HD main
        // (see media::capture_units), so a slot-based client refuses a second
        // 480i capture the engine would run. `otaHdUnits` prices everything the
        // measurement map does not know.
        "otaUnits": crate::media::ota_units_now().0,
        "otaUnitsUsed": crate::media::ota_units_now().1,
        // NETWORK captures the host will run at once, and how many are running:
        // a stream capture claims no tuner and no encode units, its bound is a
        // slot count (see media::network_capture_capacity). A client counting
        // rows for the over-subscription warning must count streams in this
        // currency and OTA rows in the unit budget above. 0 = no bound claimed
        // (the engine starts any number of them).
        "iptvCapacity": crate::media::iptv_capture_capacity(),
        "iptvRunning": crate::media::stream_captures_running(&state.store),
        "otaHdUnits": crate::media::ota_hd_units(),
        "otaProgramUnits": crate::media::ota_program_units(),
        "storeOk": state.store.health_check().is_ok(),
        "gpu": webview_gpu_state(),
        // Live views the lease janitor freed, newest first — across restarts
        // (media::init_freed_view_log restores the file at startup). A closed
        // tab runs no teardown, so the shell stops its session after a few
        // minutes; this is the record of what it took down, which is what
        // "why did my picture stop?" / "is anything still transcoding?"
        // needs (the session is already gone from `sessions`).
        "idleViewsFreed": crate::media::recent_freed_views()
            .into_iter()
            .map(|v| {
                serde_json::json!({
                    "atMs": v.at_ms,
                    "kind": v.kind,
                    "title": v.title,
                    "channel": v.channel,
                })
            })
            .collect::<Vec<_>>(),
    }))
}

/// Webview GPU-acceleration state for diagnostics. WebKitGTK's DMABUF
/// renderer is the accelerated default; the documented escape hatches
/// (WEBKIT_DISABLE_DMABUF_RENDERER — the headless unit sets it, and
/// WEBKIT_DISABLE_COMPOSITING_MODE) force software paths. Surfaced in
/// media_health so "is this build hardware-accelerated?" is one drawer
/// away instead of an env-var archaeology session.
pub fn webview_gpu_state() -> &'static str {
    if !cfg!(all(target_os = "linux", not(mobile))) {
        // WKWebView / WebView2 manage their own acceleration; nothing here
        // can disable it, so report the unknown-but-default state.
        return "default";
    }
    if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some() {
        "compositing-disabled (software)"
    } else if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some() {
        "dmabuf-renderer-disabled (software)"
    } else {
        "accelerated (dmabuf)"
    }
}

/// Progress of the OTA radio scan job, if one has run this session:
/// phase "sweeping" | "naming" | "done" | "error".
#[tauri::command]
pub fn radio_ota_scan_status() -> Result<Option<serde_json::Value>, String> {
    Ok(radio_scan_status_json(crate::radio_ota::radio_scan_status()))
}

/// Poll payload for the OTA radio scan job. Split out of the command so the
/// wire keys can be pinned by a unit test: the UI reads camelCase
/// (`currentKhz`), and a snake_case slip here silently zeroes every number in
/// the progress bar (the station payload shipped that bug once already).
fn radio_scan_status_json(
    job: Option<crate::radio_ota::RadioScanJob>,
) -> Option<serde_json::Value> {
    job.map(|s| {
        serde_json::json!({
            "phase": s.phase,
            "currentKhz": s.current_khz,
            "total": s.total,
            "done": s.done,
            "found": s.found,
            "reaped": s.reaped,
            "notice": s.notice,
            "error": s.error,
        })
    })
}

/// Ask the running scan to stop (takes effect between steps).
#[tauri::command]
pub fn radio_ota_scan_cancel() -> Result<(), String> {
    crate::radio_ota::radio_scan_cancel();
    Ok(())
}

// ---------------------------------------------------------------------------
// Wikimedia lookup cache (per profile; TTL and pruning live in the store)
// ---------------------------------------------------------------------------

/// Largest cached article payload accepted from the webview/LAN client. A
/// lead extract plus a few URLs is a few KB; the cap keeps a broken or
/// hostile caller from stuffing the store.
const WIKI_CACHE_MAX_PAYLOAD: usize = 256 * 1024;

/// One cached Wikimedia payload for this profile, or null when it is
/// missing or older than `max_age_ms` (the store deletes expired rows).
#[tauri::command]
pub fn wiki_cache_get(
    state: tauri::State<AppState>,
    key: String,
    max_age_ms: i64,
    profile_id: Option<i64>,
) -> Result<Option<String>, String> {
    state.store.wiki_cache_get(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &key,
        max_age_ms,
    )
}

/// Upsert one cached Wikimedia payload (JSON) for this profile.
#[tauri::command]
pub fn wiki_cache_put(
    state: tauri::State<AppState>,
    key: String,
    payload: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    if key.trim().is_empty() || key.len() > 300 {
        return Err("wiki cache key must be 1..=300 characters".into());
    }
    if payload.len() > WIKI_CACHE_MAX_PAYLOAD {
        return Err(format!(
            "wiki cache payload is {} bytes (limit {WIKI_CACHE_MAX_PAYLOAD})",
            payload.len()
        ));
    }
    state.store.wiki_cache_put(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &key,
        &payload,
    )
}

/// Favorites by kind ("iptv" | "radio" | "radio_ota"), in add order.
#[tauri::command]
pub fn favorites_list(
    state: tauri::State<AppState>,
    kind: String,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::Favorite>, String> {
    state.store.favorites_list(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &kind,
    )
}

/// Set or clear one favorite. `name` labels new rows for the lineup UI.
#[tauri::command]
pub fn favorite_set(
    state: tauri::State<AppState>,
    kind: String,
    station_id: String,
    name: Option<String>,
    on: bool,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.favorite_set(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &kind,
        &station_id,
        name.as_deref(),
        on,
    )
}

/// Set or clear several IPTV favorites atomically without replacing other ids.
#[tauri::command]
pub fn iptv_favorites_set_many(
    state: tauri::State<AppState>,
    station_ids: Vec<String>,
    on: bool,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.favorites_set_many(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        "iptv",
        &station_ids,
        on,
    )
}

/// Replace a profile+kind's whole favorite set (full-set push semantics,
/// matching favorites_replace in the store). `favorites` carries the new
/// set; rows absent from it are removed.
#[tauri::command]
pub fn favorites_replace(
    state: tauri::State<AppState>,
    kind: String,
    favorites: Vec<crate::store::Favorite>,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.favorites_replace(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &kind,
        &favorites,
    )
}

// ------------------------------------------------------------------
// Bundled RSS + podcast catalog (no central API)
// ------------------------------------------------------------------

/// Catalog rows, optionally filtered to one `kind` ("feed" or "podcast").
/// The curated RSS browser asks for "feed"; the Podcasts page asks for
/// "podcast"; omitting it returns both merged.
#[tauri::command]
pub fn rss_catalog_feeds(
    app: crate::AppHandle,
    kind: Option<String>,
) -> Result<Vec<crate::rss_catalog::FeedRow>, String> {
    Ok(crate::rss_catalog::catalog(&app)?.feeds_of_kind(kind.as_deref()))
}

/// Discovery categories used by one catalog kind (all categories when no
/// kind is given). Category ids are source-scoped, so both lists are disjoint.
#[tauri::command]
pub fn rss_catalog_categories(
    app: crate::AppHandle,
    kind: Option<String>,
) -> Result<Vec<crate::rss_catalog::CategoryRow>, String> {
    Ok(crate::rss_catalog::catalog(&app)?.categories_for_kind(kind.as_deref()))
}

// ------------------------------------------------------------------
// Vicinity alerts (severe weather + missing kids near the visitor)
// ------------------------------------------------------------------

/// Weather (NWS) and missing-child (NCMEC) alerts within the vicinity radius
/// of `(lat, lon)`. Nothing is stored: the shell queries the upstream feeds for
/// the visitor's own state directly, replacing the retired API's country-wide
/// sync. Runs blocking network I/O, so it is dispatched off the main thread.
#[tauri::command]
pub async fn vicinity_alerts(
    lat: f64,
    lon: f64,
) -> Result<Vec<crate::vicinity_alerts::VicinityAlert>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::vicinity_alerts::fetch_vicinity(lat, lon))
        .await
        .map_err(|e| format!("vicinity_alerts task failed: {e}"))?
}

/// The area's everyday forecast (NWS): what it is doing now and the next few
/// days, as opposed to the severe-only alert above. `lat`/`lon` are the
/// visitor's position when the page has one; with neither, the shell places the
/// box's own postal code — the answer the guide lineup already carries — so a
/// headless box and a refused location prompt still get a forecast. Blocking
/// network I/O, dispatched off the main thread.
#[tauri::command]
pub async fn weather_forecast(
    lat: Option<f64>,
    lon: Option<f64>,
) -> Result<crate::weather_forecast::WeatherForecast, String> {
    tauri::async_runtime::spawn_blocking(move || crate::weather_forecast::forecast(lat, lon))
        .await
        .map_err(|e| format!("weather_forecast task failed: {e}"))?
}

// ------------------------------------------------------------------
// Local internet-radio subscriptions (Radio-Browser records)
// ------------------------------------------------------------------

/// Subscribed internet-radio stations, locally stored full directory records.
#[tauri::command]
pub fn radio_subscriptions_list(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<serde_json::Value>, String> {
    state
        .store
        .radio_subscriptions_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Subscribe (or refresh an existing subscription) with the full record, so
/// My Lineup still works when the directory is unreachable.
#[tauri::command]
pub fn radio_subscription_save(
    state: tauri::State<AppState>,
    station: serde_json::Value,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.radio_subscription_save(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &station,
    )
}

/// Unsubscribe locally.
#[tauri::command]
pub fn radio_subscription_remove(
    state: tauri::State<AppState>,
    station_uuid: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.radio_subscription_remove(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &station_uuid,
    )
}

// ------------------------------------------------------------------
// Profiles + per-profile favorites/subscriptions
//
// Favorites and podcast/RSS subscriptions are scoped per profile; the
// recording library stays shared across all profiles. The Default profile
// (id 1) always exists and owns any pre-profile data.
// ------------------------------------------------------------------

/// List user profiles (name + icon key), oldest first.
#[tauri::command]
pub fn profiles_list(state: tauri::State<AppState>) -> Result<Vec<crate::store::Profile>, String> {
    state.store.profiles_list()
}

/// Create a profile (simple name + icon key from the frontend avatar set).
#[tauri::command]
pub fn profile_create(
    state: tauri::State<AppState>,
    name: String,
    icon: String,
) -> Result<crate::store::Profile, String> {
    state.store.profile_create(&name, &icon)
}

/// Rename and/or re-icon a profile.
#[tauri::command]
pub fn profile_update(
    state: tauri::State<AppState>,
    id: i64,
    name: String,
    icon: String,
) -> Result<(), String> {
    state.store.profile_update(id, &name, &icon)
}

/// Delete a profile and everything scoped to it. The Default profile (id 1)
/// cannot be deleted.
#[tauri::command]
pub fn profile_delete(state: tauri::State<AppState>, id: i64) -> Result<(), String> {
    state.store.profile_delete(id)
}

/// List a profile's podcast subscriptions (store's snake_case shape).
#[tauri::command]
pub fn podcasts_list(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::PodcastSubscription>, String> {
    state
        .store
        .podcasts_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Subscribe a profile to a podcast. `subscription` uses the store's
/// snake_case PodcastSubscription shape (feed_url, podcast_id, title, author,
/// image, description, subscribed_at).
#[tauri::command]
pub fn podcast_sub(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
    subscription: crate::store::PodcastSubscription,
) -> Result<(), String> {
    state.store.podcast_sub(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &subscription,
    )
}

/// Remove one podcast from a profile's subscriptions. Its captured episodes
/// (downloaded audio, transcripts, summaries) go with it — the cache is ours,
/// not the user's library.
#[tauri::command]
pub fn podcast_unsub(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
    feed_url: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    state.store.podcast_unsub(profile, &feed_url)?;
    if let Ok(cache) = crate::podcast_ai::cache_dir(&app) {
        crate::podcast_ai::forget_feed(&state.store, profile, &feed_url, &cache)?;
    }
    Ok(())
}

/// List a profile's RSS feed subscriptions (store's snake_case shape).
#[tauri::command]
pub fn feeds_list(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::FeedSubscription>, String> {
    state
        .store
        .feeds_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Subscribe a profile to an RSS feed. `subscription` uses the store's
/// snake_case FeedSubscription shape.
#[tauri::command]
pub fn feed_sub(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
    subscription: crate::store::FeedSubscription,
) -> Result<(), String> {
    state.store.feed_sub(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &subscription,
    )
}

/// Remove one RSS feed from a profile's subscriptions.
#[tauri::command]
pub fn feed_unsub(
    state: tauri::State<AppState>,
    feed_url: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.feed_unsub(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &feed_url,
    )
}

/// Mark one of a profile's RSS feeds as read (drives unread dots).
#[tauri::command]
pub fn feed_mark_read(
    state: tauri::State<AppState>,
    feed_url: String,
    read_at: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.feed_mark_read(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &feed_url,
        &read_at,
    )
}

/// Record a feed's newest item date per profile (unread-dot bookkeeping).
#[tauri::command]
pub fn feed_record_latest(
    state: tauri::State<AppState>,
    feed_url: String,
    latest_item_date: Option<String>,
    fetched_at: String,
    profile_id: Option<i64>,
) -> Result<(), String> {
    state.store.feed_record_latest(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &feed_url,
        latest_item_date.as_deref(),
        &fetched_at,
    )
}

// ---------------------------------------------------------------------------
// Podcast episode capture (download → transcript → AI summary)
// ---------------------------------------------------------------------------

/// How many of each subscribed show's newest episodes the shell downloads and
/// keeps. About's choice > `THEDOREY_PODCAST_EPISODES` > 3.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastKeep {
    /// What the pipeline enforces right now.
    pub effective: usize,
    /// About's saved choice, if any.
    pub chosen: Option<usize>,
    /// What the deployment env var (or the built-in default) says.
    pub default: usize,
    pub env_set: bool,
    /// Shows with their own window, keyed by feed URL. A show absent here is
    /// kept at `effective`.
    pub overrides: std::collections::BTreeMap<String, usize>,
}

#[tauri::command]
pub fn podcast_keep_episodes(state: tauri::State<AppState>) -> PodcastKeep {
    let chosen = state
        .store
        .pref_get(crate::podcast_ai::KEEP_PREF)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<usize>().ok());
    PodcastKeep {
        effective: crate::podcast_ai::keep_episodes(&state.store),
        chosen,
        default: crate::podcast_ai::env_keep_episodes(),
        env_set: std::env::var("THEDOREY_PODCAST_EPISODES").is_ok(),
        overrides: crate::podcast_ai::keep_overrides(&state.store),
    }
}

/// Give ONE show its own window (`None` clears it, so the global count applies
/// again). The captures that fall outside are swept NOW for every profile — the
/// same immediate answer the global setter gives, because "keep 1 of this show"
/// followed by a card still listing five reads as a dead control.
#[tauri::command]
pub fn podcast_keep_override_set(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    feed_url: String,
    count: Option<usize>,
) -> Result<PodcastKeep, String> {
    crate::podcast_ai::set_keep_for(&state.store, &feed_url, count)?;
    if let Ok(cache) = crate::podcast_ai::cache_dir(&app) {
        let ids: Vec<i64> = state
            .store
            .profiles_list()
            .map(|rows| rows.into_iter().map(|p| p.id).collect())
            .unwrap_or_else(|_| vec![crate::store::DEFAULT_PROFILE_ID]);
        for id in ids {
            crate::podcast_ai::trim(&state.store, id, &cache);
        }
    }
    Ok(podcast_keep_episodes(state))
}

/// `None` clears About's choice (the env var / default apply again). The
/// captures already outside the new window are swept NOW rather than at the
/// next feed sync — lowering a limit and watching nothing happen reads as a
/// dead control.
#[tauri::command]
pub fn podcast_keep_episodes_set(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    count: Option<usize>,
) -> Result<PodcastKeep, String> {
    match count {
        Some(n) if !(1..=20).contains(&n) => {
            return Err("pick a whole number between 1 and 20".into())
        }
        Some(n) => state
            .store
            .pref_set(crate::podcast_ai::KEEP_PREF, &n.to_string())?,
        None => state.store.pref_set(crate::podcast_ai::KEEP_PREF, "")?,
    }
    // The setting is global, so every profile is swept. A failure to read the
    // profile list falls back to the default one (the pipeline sweeps the
    // rest on its own next pass).
    if let Ok(cache) = crate::podcast_ai::cache_dir(&app) {
        let ids: Vec<i64> = state
            .store
            .profiles_list()
            .map(|rows| rows.into_iter().map(|p| p.id).collect())
            .unwrap_or_else(|_| vec![crate::store::DEFAULT_PROFILE_ID]);
        for id in ids {
            crate::podcast_ai::trim(&state.store, id, &cache);
        }
    }
    Ok(podcast_keep_episodes(state))
}

/// Captured episodes of a profile with their pipeline state and AI summary.
/// The subscribed-podcasts page renders summaries straight from this read
/// (no feed fetch, no model call).
#[tauri::command]
pub fn podcast_ai_episodes(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::PodcastEpisode>, String> {
    state
        .store
        .podcast_episodes_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Trim ONE show to the retained window now (the subscribed card's own
/// button). The pipeline enforces the same rule on every pass, so an answer of
/// 0 means the card was already inside the window — that is a result, not a
/// failure.
#[tauri::command]
pub fn podcast_ai_trim_feed(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    feed_url: String,
) -> Result<usize, String> {
    let feed = feed_url.trim();
    if feed.is_empty() {
        return Err("no podcast feed to trim".into());
    }
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let cache = crate::podcast_ai::cache_dir(&app)?;
    Ok(crate::podcast_ai::trim_feed(
        &state.store,
        profile,
        &cache,
        feed,
    ))
}

/// Live progress of the captures running right now — how far an HTTP audio
/// download has got, or how much of a video episode's timeline ffmpeg has
/// extracted. In-memory only: the entries exist exactly as long as the work
/// does, so a 3 GB episode shows movement instead of a frozen row.
#[tauri::command]
pub fn podcast_ai_progress() -> Vec<crate::podcast_ai::CaptureProgress> {
    crate::podcast_ai::capture_progress()
}

/// Re-read every subscribed show's feed now (newest episodes recorded), then
/// start the download/transcribe/summarize pipeline in the background.
/// Returns the freshly discovered rows; the UI polls for summaries.
#[tauri::command]
pub async fn podcast_ai_refresh(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::PodcastEpisode>, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let cache = crate::podcast_ai::cache_dir(&app)?;
    let worker_store = store.clone();
    let rows = tauri::async_runtime::spawn_blocking(move || {
        let now = crate::store::now_ms();
        let report = crate::podcast_ai::discover(&store, profile, &cache, now)?;
        for error in &report.errors {
            eprintln!("[podcast_ai] {error}");
        }
        store.podcast_episodes_list(profile)
    })
    .await
    .map_err(|e| format!("podcast refresh task failed: {e}"))??;
    crate::podcast_ai::spawn_worker(worker_store, app, profile);
    Ok(rows)
}

/// Ask for one specific episode (older than the newest-N window or not yet
/// discovered). The audio URL is validated against the show's own feed, so a
/// webview cannot make the shell download an arbitrary URL.
#[tauri::command]
pub async fn podcast_ai_request(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    feed_url: String,
    audio_url: String,
) -> Result<Vec<crate::store::PodcastEpisode>, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let worker_store = store.clone();
    let rows = tauri::async_runtime::spawn_blocking(move || {
        let now = crate::store::now_ms();
        let found =
            crate::podcast_ai::request_episode(&store, profile, &feed_url, &audio_url, now)?;
        if found.is_none() {
            return Err("that episode is not in the show's feed".to_string());
        }
        store.podcast_episodes_list(profile)
    })
    .await
    .map_err(|e| format!("podcast request task failed: {e}"))??;
    crate::podcast_ai::spawn_worker(worker_store, app, profile);
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Local RSS articles + AI category briefings (home page)
// ---------------------------------------------------------------------------

/// Stored articles by provider/category plus the latest Ollama briefing per
/// category — a topic summarized over its RSS articles AND its podcast
/// transcripts becomes one card — what the home page renders (one call, no
/// follow-up fetches). The catalog resolves a show's category.
#[tauri::command]
pub fn feed_briefing_status(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
) -> Result<crate::feed_briefing::BriefingStatus, String> {
    let catalog = crate::rss_catalog::catalog(&app).ok();
    crate::feed_briefing::status(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        catalog.as_deref(),
    )
}

/// Mirror the web layer's locale into the shell.
///
/// The briefings are written by the shell, which has no idea what language the
/// UI is in or where the user lives: this is that answer, kept in prefs so it
/// survives a restart and the headless scheduler uses today's value. Country
/// and language come from the picker (names resolved with `Intl.DisplayNames`
/// there, so the shell needs no country table of its own).
#[tauri::command]
pub fn feed_briefing_locale_set(
    state: tauri::State<AppState>,
    profile_id: Option<i64>,
    language: String,
    language_label: String,
    country: String,
) -> Result<bool, String> {
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    state
        .store
        .pref_set(&format!("briefing_language:{profile}"), language.trim())?;
    state.store.pref_set(
        &format!("briefing_language_label:{profile}"),
        language_label.trim(),
    )?;
    state
        .store
        .pref_set(&format!("briefing_country:{profile}"), country.trim())?;
    Ok(true)
}

/// Refresh every subscribed feed into the local article store and regenerate
/// the category briefings that have new material. Long-running (network + the
/// local model), so it runs off the async runtime and returns the fresh status.
#[tauri::command]
pub async fn feed_briefing_refresh(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    model: Option<String>,
    summarize: Option<bool>,
) -> Result<crate::feed_briefing::BriefingStatus, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let catalog = crate::rss_catalog::catalog(&app).ok();
    let summarize = summarize.unwrap_or(true);
    let warm_app = app.clone();
    let warm_store = store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // The button is an explicit ask, so it rewrites today's cards even
        // when the day's forced pass already happened: a card built from
        // material the prompt has since been fixed for must not sit there
        // until tomorrow (it read as "Refresh does nothing").
        let report = crate::feed_briefing::refresh(
            &store,
            profile,
            catalog.as_deref(),
            model.as_deref(),
            summarize,
            true,
        );
        for error in &report.errors {
            eprintln!("[feed_briefing] {error}");
        }
        // New summaries get their newscaster readings written in the
        // background, so the play button is instant on the home page.
        if report.summaries > 0 {
            crate::feed_briefing::spawn_narration_warmup(warm_app, warm_store, profile);
        }
        crate::feed_briefing::status(&store, profile, catalog.as_deref())
    })
    .await
    .map_err(|e| format!("briefing task failed: {e}"))?
}

/// One AI summary per still-subscribed feed: what each publication is
/// reporting right now. This is a READ of the stored rows — the shell's
/// scheduler writes them, so opening the RSS reader never loads a model.
#[tauri::command]
pub fn feed_summaries(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::FeedSummary>, String> {
    crate::feed_briefing::feed_summaries(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Summarize ONE feed now (the reader's own button) and return the fresh row,
/// so the page renders it without a second read. Blocking (a model run), so it
/// stays off the async runtime.
#[tauri::command]
pub async fn feed_summary_refresh(
    state: tauri::State<'_, AppState>,
    feed_url: String,
    model: Option<String>,
    profile_id: Option<i64>,
) -> Result<crate::store::FeedSummary, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    tauri::async_runtime::spawn_blocking(move || {
        crate::feed_briefing::summarise_feed_now(
            &store,
            profile,
            feed_url.trim(),
            model.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("summary task failed: {e}"))?
}

/// Stored articles of ONE subscribed feed, newest first (the RSS reader reads
/// these first, so recent stories show without waiting for the network).
#[tauri::command]
pub fn feed_articles_list(
    state: tauri::State<AppState>,
    feed_url: String,
    profile_id: Option<i64>,
    limit: Option<i64>,
) -> Result<Vec<crate::store::FeedArticle>, String> {
    state.store.feed_articles_for_feed(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        feed_url.trim(),
        0,
        limit.unwrap_or(100).clamp(1, 500),
    )
}

/// Fetch ONE subscribed feed into the local store now (no model run). Used by
/// the RSS reader to prefetch fresh stories when a feed is opened.
#[tauri::command]
pub async fn feed_articles_refresh(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    feed_url: String,
    profile_id: Option<i64>,
) -> Result<usize, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let catalog = crate::rss_catalog::catalog(&app).ok();
    tauri::async_runtime::spawn_blocking(move || {
        crate::feed_briefing::refresh_one(
            &store,
            profile,
            feed_url.trim(),
            catalog.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("feed refresh task failed: {e}"))?
}

/// How long stored RSS articles are kept.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedRetention {
    /// What the shell deletes by right now, in days.
    pub effective_days: u32,
    /// About's saved choice, if any.
    pub chosen_days: Option<u32>,
    /// The deployment env var or built-in default.
    pub default_days: u32,
    pub env_set: bool,
}

fn feed_retention_state(store: &crate::store::Store) -> FeedRetention {
    let chosen = store
        .pref_get(crate::feed_briefing::RETENTION_DAYS_PREF)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|n| (1..=crate::feed_briefing::MAX_RETENTION_DAYS).contains(n));
    let default = crate::feed_briefing::env_retention_days();
    FeedRetention {
        effective_days: chosen.unwrap_or(default),
        chosen_days: chosen,
        default_days: default,
        env_set: std::env::var("THEDOREY_FEED_RETENTION_DAYS").is_ok(),
    }
}

#[tauri::command]
pub fn feed_retention_get(state: tauri::State<AppState>) -> FeedRetention {
    feed_retention_state(&state.store)
}

/// `None` clears About's choice (the env var / default apply again). Old
/// articles outside the new window are deleted NOW.
#[tauri::command]
pub fn feed_retention_set(
    state: tauri::State<'_, AppState>,
    days: Option<u32>,
) -> Result<FeedRetention, String> {
    match days {
        Some(n) if !(1..=crate::feed_briefing::MAX_RETENTION_DAYS).contains(&n) => {
            return Err(format!(
                "pick a whole number of days between 1 and {}",
                crate::feed_briefing::MAX_RETENTION_DAYS
            ))
        }
        Some(n) => state
            .store
            .pref_set(crate::feed_briefing::RETENTION_DAYS_PREF, &n.to_string())?,
        None => state
            .store
            .pref_set(crate::feed_briefing::RETENTION_DAYS_PREF, "")?,
    }
    crate::feed_briefing::prune_all_profiles(&state.store);
    Ok(feed_retention_state(&state.store))
}

/// Persist the spoken-voice choice (About → Spoken voice). The shell needs its
/// own copy because it narrates briefings on a schedule, with no webview open.
#[tauri::command]
pub fn tts_voice_pref_set(
    state: tauri::State<AppState>,
    voice: Option<String>,
) -> Result<(), String> {
    crate::tts::store_voice(&state.store, voice.as_deref())
}

/// The spoken-word rate About offers: the stored choice (`None` = this
/// machine's own) and the words a minute actually in force (choice >
/// `THEDOREY_TTS_RATE` > the app's default). Read-only.
#[tauri::command]
pub fn tts_rate_get(state: tauri::State<AppState>) -> Result<crate::tts::TtsRate, String> {
    Ok(crate::tts::rate_state(&state.store))
}

/// Persist About's spoken-word rate and apply it at once (blank clears the
/// choice, so the deployment's env var or the app default speaks again).
#[tauri::command]
pub fn tts_rate_pref_set(
    state: tauri::State<AppState>,
    rate: Option<u32>,
) -> Result<(), String> {
    crate::tts::store_rate(&state.store, rate)
}

/// Read one stored briefing aloud like a newscaster: synthesizes a WAV beside
/// the app data (asset-protocol scope) on first use and reuses it while the
/// summary and voice are unchanged. Blocking (a synthesiser run plus file I/O),
/// so it stays off the async runtime.
#[tauri::command]
pub async fn feed_briefing_narrate(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    category: String,
    voice: Option<String>,
) -> Result<crate::feed_briefing::BriefingNarration, String> {
    let store = state.store.clone();
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    tauri::async_runtime::spawn_blocking(move || {
        crate::feed_briefing::narrate(&app, &store, profile, &category, voice.as_deref())
    })
    .await
    .map_err(|e| format!("narration task failed: {e}"))?
}

/// Saved OTA radio stations (strongest first).
#[tauri::command]
pub fn radio_ota_stations_list(
    state: tauri::State<AppState>,
) -> Result<Vec<crate::store::OtaRadioStation>, String> {
    state.store.ota_radio_stations_list()
}

/// HD Radio subchannels (HD2+) of the saved stations — the mux lineup the
/// scan's single nrsc5 probe discovered. The Radio page renders one row per
/// subchannel; the parent station row is HD1.
#[tauri::command]
pub fn radio_ota_hd_subchannels(
    state: tauri::State<AppState>,
) -> Result<Vec<crate::store::HdSubchannel>, String> {
    state.store.ota_radio_hd_programs_list()
}

/// Rename a saved station (manual label beats future RDS reads).
#[tauri::command]
pub fn radio_ota_station_rename(
    state: tauri::State<AppState>,
    frequency_khz: i64,
    name: String,
) -> Result<bool, String> {
    state
        .store
        .ota_radio_station_rename(frequency_khz, name.trim())
}

/// Set a station's caption language for its speech-to-text sessions
/// ('translate' = auto-detect and caption in English, 'auto' = verbatim
/// in whatever is spoken, an ISO-639 code = pinned verbatim, None = the
/// deployment default). Cleared/absent values fall back to the default —
/// see radio_stt.py for the exact semantics.
#[tauri::command]
pub fn radio_ota_station_lang_set(
    state: tauri::State<AppState>,
    frequency_khz: i64,
    lang: Option<String>,
) -> Result<bool, String> {
    state.store.ota_radio_station_lang_set(
        frequency_khz,
        lang.as_deref().map(str::trim).filter(|l| !l.is_empty()),
    )
}

/// Remove a station from the saved list.
#[tauri::command]
pub fn radio_ota_station_delete(
    state: tauri::State<AppState>,
    frequency_khz: i64,
) -> Result<(), String> {
    state.store.ota_radio_station_delete(frequency_khz)
}

/// Every manual station logo, as [frequencyKhz, absoluteImagePath] pairs.
#[tauri::command]
pub fn radio_ota_logos_all(state: tauri::State<AppState>) -> Result<Vec<(i64, String)>, String> {
    state.store.ota_radio_logos_all()
}

/// Sanitized file extension for a persisted logo source (path or URL).
fn logo_source_ext(source: &str) -> String {
    let tail = source.split(['\n', '?', '#']).next().unwrap_or("");
    match tail.rsplit('/').next().unwrap_or("").rsplit('.').next() {
        Some(ext @ ("png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "avif")) => {
            ext.to_lowercase()
        }
        _ => "png".to_string(),
    }
}

/// Persist a right-clicked now-playing artwork as a station's manual logo.
///
/// The HD metadata slot cycles song art, which is often the station's logo,
/// but the underlying file lives in the live session dir and dies with it —
/// so the image is COPIED (local path) or DOWNLOADED (remote favicon URL)
/// into `app-data/station-logos/<khz>.<ext>` and pinned in the store as an
/// override over the directory favicon. Async so the network fetch can't
/// stall the UI thread; new bytes land via tmp+rename for atomic swap.
#[tauri::command]
pub async fn radio_ota_station_logo_set(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    frequency_khz: i64,
    artwork_path: Option<String>,
    artwork_url: Option<String>,
) -> Result<Option<String>, String> {
    let (bytes, ext): (Vec<u8>, String) =
        if let Some(p) = artwork_path.filter(|p| !p.trim().is_empty()) {
            let src = std::path::PathBuf::from(p.trim());
            let ext = logo_source_ext(p.trim());
            let data = std::fs::read(&src).map_err(|e| format!("cannot read {src:?}: {e}"))?;
            (data, ext)
        } else if let Some(u) = artwork_url.filter(|u| !u.trim().is_empty()) {
            let url = u.trim().to_string();
            let ext = logo_source_ext(&url);
            let data = tauri::async_runtime::spawn_blocking(move || {
                reqwest::blocking::Client::builder()
                    .timeout(std::time::Duration::from_secs(20))
                    .build()
                    .map_err(|e| format!("http client: {e}"))?
                    .get(&url)
                    .send()
                    .and_then(|r| r.error_for_status())
                    .map_err(|e| format!("fetch {url}: {e}"))?
                    .bytes()
                    .map(|b| b.to_vec())
                    .map_err(|e| format!("read {url}: {e}"))
            })
            .await
            .map_err(|e| format!("join: {e}"))??;
            (data, ext)
        } else {
            return Err("no artwork source given".into());
        };
    if bytes.is_empty() {
        return Err("artwork was empty".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {e}"))?
        .join("station-logos");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let target = dir.join(format!("{frequency_khz}.{ext}"));
    let target_display = target.to_string_lossy().into_owned();
    let tmp = dir.join(format!(".{frequency_khz}.tmp"));
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&tmp, &bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, &target).map_err(|e| format!("swap {}: {e}", target.display()))
    })
    .await
    .map_err(|e| format!("join: {e}"))??;
    let stored = target_display;
    state.store.ota_radio_logo_set(frequency_khz, &stored)?;
    Ok(Some(stored))
}

/// Start live listening on an FM frequency: rtl_fm → ffmpeg HLS, played
/// through the asset protocol like broadcast TV. Returns the session id.
/// `lang`: the station's caption setting (translate/auto/ISO-639; None =
/// the deployment's THEDOREY_RADIO_STT_LANG default) — passed to the
/// whisper daemon so bilingual bands caption the way each station wants.
#[tauri::command]
pub fn radio_ota_live_start(
    app: crate::AppHandle,
    frequency_khz: i64,
    name: String,
    lang: Option<String>,
) -> Result<String, String> {
    crate::media::sessions().start_radio_ota_live(
        &current_recording_dir(&app),
        frequency_khz,
        &name,
        lang.as_deref().filter(|l| !l.trim().is_empty()),
    )
}

/// HD Radio (IBOC) variant: nrsc5 decodes the digital sidebands (44.1 kHz
/// stereo) and pushes SIS/PSD metadata as `radio://meta` events. program:
/// 0 = HD1 … 3 = HD4 on the tuned frequency. `lang` = caption setting, as
/// for the analog start (None = the deployment default).
#[tauri::command]
pub fn radio_ota_hd_live_start(
    app: crate::AppHandle,
    frequency_khz: i64,
    program: i64,
    name: String,
    lang: Option<String>,
) -> Result<String, String> {
    crate::media::sessions().start_radio_ota_hd_live(
        &current_recording_dir(&app),
        Some(&app),
        frequency_khz,
        program,
        &name,
        lang.as_deref().filter(|l| !l.trim().is_empty()),
    )
}

/// HD Radio (IBOC) capture: nrsc5 decodes the digital program into the
/// recordings library (indexed like the analog OTA capture). program:
/// 0 = HD1 … 3 = HD4.
#[tauri::command]
pub fn radio_ota_hd_record_start(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
    frequency_khz: i64,
    program: i64,
    name: String,
) -> Result<String, String> {
    // The managed state is `AppState`, so asking for `State<Arc<Store>>` here
    // resolved to nothing and every call died with "state not managed" — HD
    // captures could not start from the UI at all. Borrow the store off it.
    crate::media::sessions().start_radio_ota_hd_recording(
        &state.store,
        Some(&app),
        frequency_khz,
        program,
        &name,
    )
}

/// Asset-protocol URL of a live OTA radio session's playlist (null while
/// starting / unknown). Same contract as `tuner_playlist_url`.
#[tauri::command]
pub fn radio_ota_live_playlist_url(
    app: crate::AppHandle,
    id: String,
) -> Result<Option<String>, String> {
    let Some(path) = crate::media::sessions().tuner_playlist_path(&id) else {
        return Ok(None);
    };
    use tauri::Manager;
    if let Some(parent) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    Ok(Some(asset_playback_url(&path)))
}

/// Record an FM frequency natively into the recordings library (kind
/// 'radio', like internet-radio captures). Returns the session id.
#[tauri::command]
pub fn radio_ota_record_start(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    frequency_khz: i64,
    name: String,
) -> Result<String, String> {
    crate::media::sessions().start_radio_ota_recording(
        &state.store,
        Some(&app),
        frequency_khz,
        &name,
    )
}

/// Record the CURRENT radio live session while it keeps playing: the
/// capture reads the session's on-disk HLS with -c copy (no dongle, no
/// extra tuner). `name` labels the file/library row — the bar passes the
/// current song. Returns the capture session id.
#[tauri::command]
pub fn radio_ota_live_record_start(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    live_session_id: String,
    name: String,
) -> Result<String, String> {
    crate::media::sessions().start_radio_ota_capture(
        &state.store,
        &app,
        &live_session_id,
        name.trim(),
    )
}

/// Timeshift buffer for an internet streaming radio station while the
/// webview listens: a headless ffmpeg HLS capture (rolling window,
/// THEDOREY_RADIO_BUFFER_MIN — default 30 min) that the player's element
/// rides via hls.js instead of the direct stream URL, enabling pause plus
/// ±10 s rewind/ff with a buffer always maintained, like the live-TV
/// path. No whisper, no captions — the buffer session only. One at a
/// time; each start retargets it. Returns the session id.
#[tauri::command]
pub fn radio_internet_ts_start(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    stream_url: String,
    station_name: String,
) -> Result<String, String> {
    crate::media::sessions().start_radio_stream_ts(
        &state.store,
        &current_recording_dir(&app),
        stream_url.trim(),
        station_name.trim(),
    )
}

/// Live IPTV channel through the shell's ffmpeg: audio re-encoded to stereo
/// AAC so AC-3 channels (Cinemax, Starz, HBO Hits…) have sound in a browser
/// engine, video copied — or re-encoded to H.264 when `transcodeVideo` says
/// the browser dropped the source's video codec (MPEG-2/MPEG-4 IPTV feeds)
/// and would otherwise show audio over a black screen. Returns the session
/// id; the playlist comes from `radio_ota_live_playlist_url`. One at a time.
#[tauri::command(async)]
pub async fn iptv_ts_start(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    stream_url: String,
    channel_name: String,
    transcode_video: Option<bool>,
) -> Result<String, String> {
    let store = state.store.clone();
    let root = current_recording_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        crate::media::sessions().start_iptv_stream_ts(
            &store,
            &root,
            stream_url.trim(),
            channel_name.trim(),
            transcode_video.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Streams in the user's lineup that this engine cannot decode, keyed by
/// station id (`{kind, codec, atMs}`) — what the background prober recorded,
/// so the IPTV grid can badge a channel before its first play.
#[tauri::command(async)]
pub async fn iptv_stream_codecs(app: crate::AppHandle) -> Result<serde_json::Value, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::stream_codec::notes_json(&app_data))
}

/// Probe the lineup NOW. The background worker's cadence is 12 h, so a channel
/// starred five minutes ago would otherwise wait for the next pass — and a box
/// whose providers rate-limit probes can turn the worker off and run this by
/// hand. Returns how many streams answered (the rest are left unrecorded).
#[tauri::command(async)]
pub async fn iptv_stream_codecs_probe(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<usize, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let catalog = crate::iptv_catalog::catalog_from_dir(Some(&app_data))?;
        crate::stream_codec::probe_pass(&app_data, &store, &catalog)
    })
    .await
    .map_err(|e| e.to_string())?
}
/// webview plays it: a headless ffmpeg HLS capture of the station URL
/// feeding the embedded whisper daemon (the OTA radio ST machinery — no
/// dongle, no playback piping). One session at a time; each start
/// retargets it. Returns the capture session id for stopping/polling.
/// `lang`: caption setting for this capture (translate/auto/ISO-639;
/// None = the deployment's THEDOREY_RADIO_STT_LANG default).
///
/// The webview starts this WITH the station's listen (caption parity with
/// the OTA tuner, whose daemon starts with its session), so it must never
/// block: the start waits up to 10 s for the capture's first audio, and a
/// sync command would freeze the UI thread for that whole window on every
/// station change. `(async)` + spawn_blocking keeps that wait off the main
/// thread.
#[tauri::command(async)]
pub async fn radio_internet_st_start(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    stream_url: String,
    station_name: String,
    lang: Option<String>,
) -> Result<String, String> {
    let store = Arc::clone(&state.store);
    let session_root = current_recording_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        crate::media::sessions().start_radio_stream_stt(
            &store,
            &session_root,
            stream_url.trim(),
            station_name.trim(),
            lang.as_deref().filter(|l| !l.trim().is_empty()),
        )
    })
    .await
    .map_err(|e| format!("speech-to-text start task failed: {e}"))?
}

/// List station mappings (broadcast channel → station + play URL) from the
/// local SQLite store. Replaces thedoreyclient's /iptv/station-mappings.
#[tauri::command]
pub fn station_mappings_list(
    state: tauri::State<AppState>,
) -> Result<Vec<crate::store::StationMapping>, String> {
    state.store.station_mappings_list()
}

/// Save (or update) one station mapping.
#[tauri::command]
pub fn station_mapping_put(
    state: tauri::State<AppState>,
    scanned_channel_id: String,
    station_id: String,
    channel_url: String,
    channel_name: Option<String>,
    confidence: Option<String>,
) -> Result<(), String> {
    state.store.station_mapping_put(
        &scanned_channel_id,
        &station_id,
        &channel_url,
        channel_name.as_deref(),
        confidence.as_deref().unwrap_or("manual"),
    )
}

/// Delete the mapping(s) for a station id.
#[tauri::command]
pub fn station_mapping_delete(
    state: tauri::State<AppState>,
    station_id: String,
) -> Result<(), String> {
    state.store.station_mapping_delete(&station_id)
}

// ------------------------------------------------------------------
// DVR schedules + series rules (IPTV/EPG recordings)
//
// The scheduler state lives in the shell's SQLite store (dvr_schedules /
// series_rules tables) so every client — the desktop webview AND LAN
// browsers through the /__lan/ipc proxy — schedules and reads recordings
// through the Tauri app, sharing one engine's view.
// ------------------------------------------------------------------

/// The DVR schedules a screen reads, newest airing first (store's snake_case
/// shape): every live row plus the newest `DVR_UI_HISTORY_ROWS` finished ones.
///
/// The whole table is the engine's view (`Store::dvr_list`); a UI re-reads
/// this one on a 5 s poll, and the full history cost 1.1 MB per read.
///
/// Each row carries `stoppedOutside` when the recorder was ended from outside
/// (a deploy, the stall reaper, the OOM killer) rather than failing on the
/// stream, and `cause` when the signature table has a sentence for its error.
/// The row's own `error` cannot say either — a signal death and an AC-3
/// refusal both end in a kill note, and "no signal" explains nothing — so the
/// judgement is made once, here, with the table the post-mortems use; the
/// library and the Scheduled Recordings modal word the sentence from it.
#[tauri::command]
pub fn dvr_schedules_list(
    state: tauri::State<AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    let rows = state.store.dvr_list_for_ui()?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let stopped = crate::failure_analysis::stopped_from_outside(row.error.as_deref());
            let cause = crate::failure_analysis::known_cause_sentence(row.error.as_deref());
            let mut value = serde_json::to_value(&row).unwrap_or(serde_json::Value::Null);
            if stopped {
                value["stoppedOutside"] = serde_json::json!(true);
            }
            if cause.is_some() {
                value["cause"] = serde_json::json!(cause);
            }
            value
        })
        .collect())
}

/// Create a schedule; idempotent per (station, program, start). Returns
/// false when an equivalent non-cancelled row already exists.
#[tauri::command]
pub fn dvr_schedule_create(
    state: tauri::State<AppState>,
    schedule: crate::store::DvrSchedule,
) -> Result<bool, String> {
    state.store.dvr_schedule(&schedule)
}

/// Set a schedule's status (cancelled/failed/...) with an optional error.
#[tauri::command]
pub fn dvr_schedule_set_status(
    state: tauri::State<AppState>,
    id: String,
    status: String,
    error: Option<String>,
) -> Result<(), String> {
    state.store.dvr_set_status(&id, &status, error.as_deref())
}

/// Remove a schedule row entirely (user-initiated cleanup).
#[tauri::command]
pub fn dvr_schedule_delete(state: tauri::State<AppState>, id: String) -> Result<(), String> {
    state.store.dvr_delete(&id)
}

/// Stop the native capture executing a dvr_schedules row (user cancel from
/// any LAN client). Keeps the partial file; the capture watcher finalizes
/// the row (completed-with-partial) as with any user stop. Returns false
/// when the engine has no capture for this row.
#[tauri::command]
pub fn dvr_schedule_stop_capture(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    id: String,
) -> Result<bool, String> {
    match media::sessions().session_for_dvr_schedule(&id) {
        Some(session_id) => {
            media::sessions().stop(&state.store, Some(&app), &session_id)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// All series rules, oldest first.
#[tauri::command]
pub fn dvr_series_list(
    state: tauri::State<AppState>,
) -> Result<Vec<crate::store::SeriesRule>, String> {
    state.store.series_list()
}

/// Enable (or re-enable) a "record every new episode" rule.
#[tauri::command]
pub fn dvr_series_enable(
    state: tauri::State<AppState>,
    key: String,
    station_id: String,
    show_title: String,
) -> Result<(), String> {
    state.store.series_enable(&key, &station_id, &show_title)
}

/// A rule that is off has no airings left on the books.
///
/// The bookings are cancelled HERE rather than in the webview because the
/// series sweep (`series_sweep`) books rows of its own: the store is the only
/// place that can see every airing a rule made, whatever booked it.
fn cancel_series_airings(state: &tauri::State<AppState>, key: &str, enabled: bool) -> usize {
    if enabled {
        return 0;
    }
    match state.store.dvr_cancel_series(key) {
        Ok(0) => 0,
        Ok(n) => {
            eprintln!("[dvr] series {key} is off — cancelled {n} scheduled airing(s)");
            n
        }
        Err(e) => {
            eprintln!("[dvr] could not cancel the airings of series {key}: {e}");
            0
        }
    }
}

/// Enable/disable a series rule without recreating it.
#[tauri::command]
pub fn dvr_series_set_enabled(
    state: tauri::State<AppState>,
    key: String,
    enabled: bool,
) -> Result<(), String> {
    state.store.series_set_enabled(&key, enabled)?;
    // Turning it off is cancelling the series: the airings it booked go with it
    // (turning it back on sweeps them again).
    cancel_series_airings(&state, &key, enabled);
    Ok(())
}

/// Delete a series rule.
#[tauri::command]
pub fn dvr_series_delete(state: tauri::State<AppState>, key: String) -> Result<(), String> {
    // The rows go with the rule: a deleted series that keeps recording its
    // queued episodes is a rule nobody can see or stop from the guide.
    cancel_series_airings(&state, &key, false);
    state.store.series_delete(&key)
}

/// Book the future airings of every enabled series rule, now.
///
/// The same pass the background worker runs (`series_sweep`): Coming up presses
/// it right after creating a rule, so the press has an answer today instead of
/// at the next two-hourly sweep. Rows are ordinary `dvr_schedules` entries, so
/// the engine's capacity budget still decides what actually records.
#[tauri::command]
pub fn dvr_series_sweep(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
) -> Result<crate::series_sweep::SweepReport, String> {
    crate::series_sweep::sweep(&app, &state.store)
}

/// What the last series sweep did — read, never run.
///
/// `None` means no sweep has run here since this record existed (a pass that
/// books nothing still writes one), which is a different answer from "there is
/// nothing to book". Read-only, so the library page can ask over the LAN.
#[tauri::command]
pub fn dvr_series_sweep_state(
    state: tauri::State<AppState>,
) -> Result<Option<crate::series_sweep::SweepState>, String> {
    Ok(crate::series_sweep::state(&state.store))
}

// ---------------------------------------------------------------------------
// Recording library + prefs
// ---------------------------------------------------------------------------

/// Re-index capture files that exist in the recordings directory but are
/// missing from the library: sessions that ended ungracefully (process
/// killed, crash) were never indexed by their finishing watcher. Idempotent;
/// returns the number of rows added.
#[tauri::command]
pub fn recordings_reconcile(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
) -> Result<usize, String> {
    crate::media::reconcile_recordings(&state.store, &current_recording_dir(&app))
}

#[tauri::command]
pub fn recordings_list(
    state: tauri::State<AppState>,
    limit: Option<i64>,
) -> Result<Vec<crate::store::LibraryRecording>, String> {
    state.store.recordings_list(limit.unwrap_or(200))
}

/// Organize the library from the app itself (the MCP tool `organize_recordings`
/// drives the same module from a child process). `action` is report,
/// consolidate, delete_failed or recover (partial recordings: mark failed →
/// diagnose → rebook the next airing → clear); `dryRun` defaults to true in the
/// request, so the recordings page previews first and applies on a second
/// press. `diagnose` lets the survey write a missing post-mortem,
/// `worthlessOnly` keeps a capture that still holds playable media.
#[tauri::command]
pub async fn library_organize(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    action: String,
    dry_run: Option<bool>,
    group_by: Option<String>,
    limit: Option<u32>,
    diagnose: Option<bool>,
    worthless_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    let request = crate::library_organize::Request {
        action: crate::library_organize::Action::parse(&action)?,
        dry_run: dry_run.unwrap_or(true),
        group_by: crate::library_organize::GroupBy::parse(group_by.as_deref().unwrap_or(""))?,
        limit: limit.unwrap_or(500).max(1) as usize,
        diagnose: diagnose.unwrap_or(false),
        worthless_only: worthless_only.unwrap_or(false),
        ..Default::default()
    };
    let catalog = crate::iptv_catalog::catalog(&app)?;
    let store = state.store.clone();
    let recordings = current_recording_dir(&app);
    // A survey with `diagnose` asks the local model about every failure that
    // has no post-mortem yet, so it must not hold an async worker.
    tauri::async_runtime::spawn_blocking(move || {
        crate::library_organize::run(&store, &recordings, &catalog, &request)
    })
    .await
    .map_err(|e| format!("organize task: {e}"))?
}

/// The library organizer's own background pass: what the last survey found,
/// and whether this install lets it move anything.
#[tauri::command]
pub fn library_organize_auto(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(match crate::library_organize::load_status(&app_data) {
        Some(status) => status,
        None => serde_json::json!({
            "generatedMs": serde_json::Value::Null,
            "enabled": crate::library_organize::auto_enabled(&state.store),
            "report": serde_json::Value::Null,
            "applied": serde_json::Value::Null,
            "note": "The organizer has not surveyed the library yet — it runs a few minutes after launch. Use “Survey now” to do it immediately.",
        }),
    })
}

/// Let the periodic pass consolidate the library (true) or only survey it
/// (false, the default).
#[tauri::command]
pub fn library_organize_auto_set(
    state: tauri::State<AppState>,
    on: bool,
) -> Result<(), String> {
    state
        .store
        .pref_set(crate::library_organize::AUTO_PREF, if on { "1" } else { "0" })
}

// ---------------------------------------------------------------------------
// Auto-record suggestions (what the app thinks you would record)
// ---------------------------------------------------------------------------

/// The stored suggestions plus the mode the user chose. Never runs a pass: the
/// panel reads, and the worker or the button does the work.
#[tauri::command]
pub fn auto_record_status(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let mode = crate::auto_record::mode(&state.store);
    Ok(match crate::auto_record::load_status(&app_data) {
        Some(mut status) => {
            // The mode is a live preference; a stored pass may predate a
            // change to it, and the panel must show what is set NOW.
            if let Some(object) = status.as_object_mut() {
                object.insert("mode".into(), serde_json::Value::String(mode));
            }
            status
        }
        None => serde_json::json!({
            "generatedMs": serde_json::Value::Null,
            "mode": mode,
            "model": serde_json::Value::Null,
            "candidates": [],
            "booked": [],
            "tasteShows": [],
            "genres": [],
            "note": "No suggestions yet — the app reads the guide a few minutes after launch.",
        }),
    })
}

/// `off` | `suggest` | `auto`. Anything else is stored as `off`, because the
/// difference between them is whether the app records without being asked.
#[tauri::command]
pub fn auto_record_mode_set(
    state: tauri::State<AppState>,
    mode: String,
) -> Result<String, String> {
    state
        .store
        .pref_set(crate::auto_record::MODE_PREF, mode.trim())?;
    Ok(crate::auto_record::mode(&state.store))
}

/// Run a suggestion pass now (the worker's own pass, on demand).
#[tauri::command]
pub async fn auto_record_run(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let recordings = current_recording_dir(&app);
    let store = state.store.clone();
    let catalog = crate::iptv_catalog::catalog(&app)?;
    // Reads the whole guide and asks the model to rank what it finds.
    tauri::async_runtime::spawn_blocking(move || {
        crate::auto_record::run_pass(&store, &catalog, &recordings, &app_data)
    })
    .await
    .map_err(|e| format!("the suggestion pass failed: {e}"))?
}

/// Record one suggested airing (`key` = `stationId@startMs` from the status).
#[tauri::command]
pub fn auto_record_accept(
    app: crate::AppHandle,
    state: tauri::State<AppState>,
    key: String,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let catalog = crate::iptv_catalog::catalog(&app)?;
    crate::auto_record::accept(&state.store, &catalog, &app_data, key.trim())
}

/// Stop offering one suggestion until its airing has passed.
#[tauri::command]
pub fn auto_record_dismiss(
    app: crate::AppHandle,
    key: String,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::auto_record::dismiss(&app_data, key.trim())
}

/// Run the organizer's background pass right now: always a survey, plus the
/// consolidation when the pref allows it. Returns the same document the panel
/// reads back.
#[tauri::command]
pub async fn library_organize_auto_run(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    let recordings = current_recording_dir(&app);
    let catalog = crate::iptv_catalog::catalog(&app)?;
    // Moving a library is disk work, and the survey walks every row.
    tauri::async_runtime::spawn_blocking(move || {
        crate::library_organize::auto_pass(&store, &recordings, &catalog, &app_data)
    })
    .await
    .map_err(|e| format!("library survey failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Music library (songs cut out of radio captures)
// ---------------------------------------------------------------------------

/// Songs in the music library, artist-then-title. This is a SEPARATE library
/// from `recordings_list`: a song is a tagged file cut out of a radio capture
/// at a broadcast metadata change, not a capture of one airing.
#[tauri::command]
pub fn music_tracks_list(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<MusicTrackRow>, String> {
    let rows = state.store.music_tracks_list()?;
    Ok(rows
        .into_iter()
        .map(|track| MusicTrackRow {
            ad_tag: crate::music_library::ad_tag_reason(&track).is_some(),
            track,
        })
        .collect())
}

/// One row per song, plus the one thing the PAGE draws that the stored row does
/// not carry: whether it is really a broadcast ad tag.
///
/// The rule lives in `music_library` (the same one the caption sweep and the
/// description press ask), so the page renders a badge from a flag the shell
/// computed instead of re-implementing the classifier.
#[derive(serde::Serialize)]
pub struct MusicTrackRow {
    #[serde(flatten)]
    pub track: crate::store::MusicTrack,
    #[serde(rename = "adTag")]
    pub ad_tag: bool,
}

/// What About shows about the music library's ad-tag cleanup.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicAdsStatus {
    pub enabled: bool,
    /// The deployment's own switch (`THEDOREY_MUSIC_ADS=0`): a page cannot lift it.
    pub deployment_off: bool,
    /// Rows the library still holds that the next pass will drop.
    pub tagged: i64,
}

fn music_ads_status(state: &tauri::State<'_, AppState>) -> Result<MusicAdsStatus, String> {
    let rows = state.store.music_tracks_list()?;
    let tagged = rows
        .iter()
        .filter(|t| crate::music_library::ad_tag_reason(t).is_some())
        .count() as i64;
    Ok(MusicAdsStatus {
        enabled: crate::music_library::ads_sweep_enabled(&state.store),
        deployment_off: crate::music_library::ads_env_off(),
        tagged,
    })
}

#[tauri::command]
pub fn music_ads_get(state: tauri::State<'_, AppState>) -> Result<MusicAdsStatus, String> {
    music_ads_status(&state)
}

/// Write the choice: `false` stores the no, `true` stores the yes. The env
/// veto is not cleared here — it is the deployment's, not the page's.
#[tauri::command]
pub fn music_ads_set(
    state: tauri::State<'_, AppState>,
    on: bool,
) -> Result<MusicAdsStatus, String> {
    state
        .store
        .pref_set("music_drop_ads", if on { "1" } else { "0" })?;
    music_ads_status(&state)
}

/// Entities ranked by how many sources name them.
#[tauri::command]
pub fn entities_list(
    state: tauri::State<'_, AppState>,
    query: Option<String>,
    limit: Option<i64>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::EntitySummary>, String> {
    state.store.entities_list(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        query.as_deref().unwrap_or(""),
        limit.unwrap_or(100).clamp(1, 500),
    )
}

/// The home page's briefing: the entities named most in a window, each with
/// its newest mention per source (verbatim quotes, or the source's synopsis
/// line when there is none).
///
/// One read, because a page load must not fan out into a dossier call per
/// entity: the ranking is the entity index's own, only bounded by the window.
#[tauri::command]
pub fn entity_briefing(
    state: tauri::State<'_, AppState>,
    window_days: Option<i64>,
    limit: Option<i64>,
    points: Option<i64>,
    profile_id: Option<i64>,
) -> Result<crate::store::EntityBriefing, String> {
    state.store.entity_briefing(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        window_days.unwrap_or(7),
        limit.unwrap_or(12),
        points.unwrap_or(3),
    )
}

/// Entities gaining attention: distinct sources naming each in the recent
/// window, against the same-length window before it.
///
/// A single-window ranking cannot tell a name that just started appearing from
/// one that has dominated for a month; this is the comparison that answers
/// "what changed". Sources, not mentions: one outlet repeating a name ten
/// times is one voice.
#[tauri::command]
pub fn entity_movers(
    state: tauri::State<'_, AppState>,
    window_days: Option<i64>,
    limit: Option<i64>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::EntityMover>, String> {
    let days = window_days.unwrap_or(7).clamp(1, 30);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    state.store.entity_movers(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        days * 24 * 3600 * 1000,
        now_ms,
        limit.unwrap_or(6).clamp(1, 20),
    )
}

/// Every mention of one entity, with the source, speaker and quote.
#[tauri::command]
pub fn entity_dossier(
    state: tauri::State<'_, AppState>,
    key: String,
    limit: Option<i64>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::EntityMention>, String> {
    state.store.entity_mentions_for(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &key,
        limit.unwrap_or(200).clamp(1, 1000),
    )
}

/// Confirmed entity aliases as `[alias, canonical]` pairs.
#[tauri::command]
pub fn entity_aliases_list(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<(String, String)>, String> {
    state
        .store
        .entity_aliases_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Declares `alias` the same entity as `canonical`, or clears it when `canonical` is null.
#[tauri::command]
pub fn entity_alias_set(
    state: tauri::State<'_, AppState>,
    alias: String,
    canonical: Option<String>,
    profile_id: Option<i64>,
) -> Result<(), String> {
    let pid = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    match canonical {
        Some(c) if !c.trim().is_empty() => state.store.entity_alias_set(pid, &alias, &c),
        _ => state.store.entity_alias_remove(pid, &alias),
    }
}

/// The categories an entity can be filed under: every label with its kind.
///
/// The dossier's picker is built from this, so a person cannot be offered a
/// label the shell would refuse to store.
#[tauri::command]
pub fn entity_categories() -> Vec<(String, String)> {
    crate::entities::categories()
        .into_iter()
        .map(|(label, kind)| (label.to_string(), kind.to_string()))
        .collect()
}

/// File an entity under a category BY HAND, or hand it back to the model.
///
/// The model gets some bare names wrong ("The Bear" is not an Animal), and the
/// page groups by category, so a wrong answer is visible and has to be
/// answerable. `category` is the label, `""` for "none of them", and `null` to
/// let the background pass ask again. The label is folded onto the shell's own
/// list for the entity's kind, so a hand-typed value cannot put a stray group
/// on the page; the folded spelling is what gets stored.
#[tauri::command]
pub fn entity_category_set(
    state: tauri::State<'_, AppState>,
    key: String,
    category: Option<String>,
    profile_id: Option<i64>,
) -> Result<usize, String> {
    let pid = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let Some(kind) = state.store.entity_kind_of(pid, &key)? else {
        return Err("that entity is not in the index".into());
    };
    let value = match category.as_deref().map(str::trim) {
        None => None,
        // Answered: no listed label describes it, so it groups under its kind
        // and the model is never asked about it again.
        Some("") => Some(String::new()),
        Some(label) => {
            let folded = crate::entities::fold_category(&kind, label);
            if folded.is_empty() {
                return Err(format!("{label} is not a category of a {kind}"));
            }
            Some(folded)
        }
    };
    state
        .store
        .entity_category_override(pid, &key, value.as_deref())
}

/// Clear the once-a-day stall notice stamp, and say whether the index is
/// starved RIGHT NOW.
///
/// The notice is a day's news (`stall_notice_due`), so proving it on a live box
/// used to mean waiting for midnight — or restarting, which reset the stamp by
/// accident. This clears it on purpose and answers with the queue the next idle
/// pass would announce, so "it did not ring" can be told apart from "there was
/// nothing to ring about". Reachable over the LAN bridge, like every other read.
#[tauri::command]
pub fn entities_stall_reset(state: tauri::State<'_, AppState>) -> serde_json::Value {
    crate::entities::reset_stall_notice();
    let mut report = crate::entities::stall_report(&state.store);
    if let Some(map) = report.as_object_mut() {
        map.insert("cleared".into(), serde_json::Value::Bool(true));
        // The stamp is this PROCESS's state, so the shared report cannot carry
        // it: a child reading the same database has its own.
        map.insert(
            "noticeSentToday".into(),
            serde_json::Value::Bool(crate::entities::notice_sent_today()),
        );
    }
    report
}

/// What the starved notice would say RIGHT NOW — read-only.
///
/// `entities_stall_reset` answers the same question and clears the stamp, which
/// is a diagnostic action. A page that only wants to SHOW the queue must not
/// reset the once-a-day notice under the bell's feet, so this is the read half:
/// the queue's backlog, whether it is starved, and which other devices are
/// holding the model it waits behind.
#[tauri::command]
pub fn entities_stall_report(state: tauri::State<'_, AppState>) -> serde_json::Value {
    let mut report = crate::entities::stall_report(&state.store);
    if let Some(map) = report.as_object_mut() {
        // The once-a-day stamp is this PROCESS's state (a child has its own), so
        // the shared report cannot carry it.
        map.insert(
            "noticeSentToday".into(),
            serde_json::Value::Bool(crate::entities::notice_sent_today()),
        );
    }
    report
}

/// Which media types the entity worker reads.
///
/// Entity extraction is a model turn per article and per transcribed episode,
/// so a busy feed can be turned off without losing what was already extracted:
/// the switch stops NEW analysis of that kind (and its quote backfill), and
/// leaves every stored mention, dossier, category and outlet profile alone.
#[tauri::command]
pub fn entity_extraction_get(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<serde_json::Value, String> {
    // The index is PER PROFILE, and this read used to answer for the default
    // one whatever the picker said — so a box whose active profile held
    // hundreds of sources showed the other profile's three outlets beside them
    // (bench 2026-11-05).
    let pid = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let mut kinds = serde_json::Map::new();
    for (kind, pref) in crate::entities::KINDS {
        kinds.insert(
            kind.to_string(),
            serde_json::Value::Bool(crate::entities::kind_enabled(&state.store, pref)),
        );
    }
    // The quote backfill's progress rides the same read: it is the only place
    // a person can see the index repairing a library that predates the quote
    // prompt, and a queue that stops draining is otherwise invisible.
    let quotes = state
        .store
        .entity_quote_progress(pid, crate::entities::quote_window_start())
        .unwrap_or_default();
    // Analyses the index could not finish. A failed source is parked for the
    // retry window and contributes nothing to the entity list meanwhile, so
    // without this the page looks like a library with no new material while
    // every turn is in fact timing out (bench 2026-11-04).
    let retry_ms = crate::entities::RETRY_MS;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let analysis = state
        .store
        .entity_analysis_health(pid, now_ms - retry_ms)
        .unwrap_or_default();
    // How fast the index is actually growing. A count and a failure count both
    // read the same on a starved box and on a quiet library; a rate does not.
    let throughput = state
        .store
        .entity_analysis_throughput(pid, 24 * 3_600_000, now_ms)
        .unwrap_or_default();
    // The last week, one bucket a day. A rate that is climbing and one that is
    // flat read the same today, and "nothing for four days" is the answer
    // somebody staring at a stalled index actually needs.
    //
    // Zero-filled on purpose: the store reports only days that had work, and a
    // page that draws a week needs the empty days as visible gaps. Sending all
    // seven buckets also makes "empty" unambiguous — a shell that predates the
    // field answers [], which the page reads as "no trend to show".
    const DAY: i64 = 86_400_000;
    let mut counts: std::collections::BTreeMap<i64, i64> = state
        .store
        .entity_analysis_daily(pid, 7, now_ms)
        .unwrap_or_default()
        .into_iter()
        .collect();
    let today = now_ms / DAY * DAY;
    let history = (0..7)
        .map(|i| {
            let day = today - (6 - i) * DAY;
            serde_json::json!({
                "dayStartMs": day,
                "analysed": counts.remove(&day).unwrap_or(0),
            })
        })
        .collect::<Vec<_>>();
    // The queue the rate is draining, bounded by the SAME window the analyser
    // selects from — a source outside it is work no pass will ever pick up, and
    // pricing it would make the estimate a lie. The retry bound matches too, so
    // a source parked after a failure is not counted as backlog.
    let backlog = state
        .store
        .entity_analysis_backlog(
            pid,
            crate::entities::analysis_window_start(),
            now_ms - retry_ms,
        )
        .unwrap_or(0);
    // Every outlet with analysed pieces and whether it is profiled, so the page
    // can name the ones below the threshold instead of showing only the rated
    // few and leaving the rest looking unprocessed.
    let outlets = state
        .store
        .outlet_coverage(pid)
        .unwrap_or_default()
        .into_iter()
        .map(|(outlet, analysed, profiled)| {
            serde_json::json!({"outlet": outlet, "analysed": analysed, "profiled": profiled})
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({
        "kinds": kinds,
        "quotes": quotes,
        "analysis": analysis,
        "throughput": throughput,
        "history": history,
        "backlog": backlog,
        "outlets": outlets,
        "retryMs": retry_ms,
        // Who else is using this machine's Ollama: the analysis queue looks
        // healthiest when another device is holding the GPU, so the page that
        // shows the queue also carries the reason.
        "lan": crate::ollama_lan::exposure(
            &crate::ollama::base_url(),
            state
                .store
                .pref_get("ollama_shared_host")?
                .map(|value| value.trim() == "1")
                .unwrap_or(false),
        ),
        // The deployment kill switch still wins over every toggle here, and a
        // box that runs with it off must say why the checkboxes do nothing.
        "disabledByEnv": std::env::var("THEDOREY_ENTITIES").as_deref() == Ok("0"),
    }))
}

/// Turn one media type's entity extraction on or off.
#[tauri::command]
pub fn entity_extraction_set(
    state: tauri::State<'_, AppState>,
    kind: String,
    on: bool,
) -> Result<(), String> {
    let Some((_, pref)) = crate::entities::KINDS.iter().find(|(k, _)| *k == kind) else {
        return Err(format!(
            "{kind} is not a source kind ({})",
            crate::entities::KINDS
                .iter()
                .map(|(k, _)| *k)
                .collect::<Vec<_>>()
                .join(", ")
        ));
    };
    state.store.pref_set(pref, if on { "1" } else { "0" })
}

/// Model-inferred editorial profiles of outlets with enough analysed sources.
#[tauri::command]
pub fn outlet_profiles_list(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::OutletProfile>, String> {
    state
        .store
        .outlet_profiles_list(profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID))
}

/// Rates one outlet now (a model run), instead of waiting for the worker.
#[tauri::command]
pub async fn outlet_rate(
    state: tauri::State<'_, AppState>,
    outlet: String,
    profile_id: Option<i64>,
) -> Result<crate::store::OutletProfile, String> {
    let store = state.store.clone();
    let pid = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    tauri::async_runtime::spawn_blocking(move || crate::outlets::rate(&store, pid, &outlet))
        .await
        .map_err(|e| e.to_string())?
}

/// The pieces one outlet contributed to the index — what a bar of the outlet
/// chart is made of (read-only, so a LAN tab may ask too).
#[tauri::command]
pub fn outlet_sources(
    state: tauri::State<'_, AppState>,
    outlet: String,
    limit: Option<i64>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::OutletSource>, String> {
    state.store.outlet_sources(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &outlet,
        limit.unwrap_or(50).clamp(1, 200),
    )
}

/// Claim checks (corroborated / contradicted / unverified) for one source.
#[tauri::command]
pub fn claim_checks_get(
    state: tauri::State<'_, AppState>,
    kind: String,
    id: String,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::ClaimCheck>, String> {
    state.store.claim_checks_for(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &kind,
        &id,
    )
}

/// The library's claim checks in one read: verdict counts and how many sources
/// hold claims nothing has checked. Read-only, so a LAN tab may ask it too.
#[tauri::command]
pub fn claim_check_summary(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<crate::store::ClaimCheckSummary, String> {
    let profile = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut summary = state.store.claim_check_summary(profile)?;
    summary.trend = state.store.claim_check_trend(profile, now)?;
    summary.outlets = state.store.claim_outlet_summary(profile, 8)?;
    Ok(summary)
}

/// The claims behind one verdict, newest first — what a pill opens. Read-only,
/// so a LAN tab may ask it too.
#[tauri::command]
pub fn claim_checks_list(
    state: tauri::State<'_, AppState>,
    verdict: String,
    limit: Option<i64>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::ClaimVerdictRow>, String> {
    let verdict = verdict.trim().to_lowercase();
    if !matches!(verdict.as_str(), "corroborated" | "contradicted" | "unverified") {
        return Err(format!("unknown claim verdict '{verdict}'"));
    }
    state.store.claim_checks_list(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &verdict,
        limit.unwrap_or(12).clamp(1, 50),
    )
}

/// Checks one source's claims now (a model run).
#[tauri::command]
pub async fn claim_check_run(
    state: tauri::State<'_, AppState>,
    kind: String,
    id: String,
    profile_id: Option<i64>,
) -> Result<Vec<crate::store::ClaimCheck>, String> {
    let store = state.store.clone();
    let pid = profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    tauri::async_runtime::spawn_blocking(move || crate::factcheck::check_source(&store, pid, &kind, &id))
        .await
        .map_err(|e| e.to_string())?
}

/// Synopsis, conclusions, intent and tone for one article or episode.
#[tauri::command]
pub fn source_analysis_by_link(
    state: tauri::State<'_, AppState>,
    link: String,
    profile_id: Option<i64>,
) -> Result<Option<crate::store::SourceAnalysis>, String> {
    state.store.source_analysis_by_link(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &link,
    )
}

#[tauri::command]
pub fn source_analysis_get(
    state: tauri::State<'_, AppState>,
    kind: String,
    id: String,
    profile_id: Option<i64>,
) -> Result<Option<crate::store::SourceAnalysis>, String> {
    state.store.source_analysis_get(
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &kind,
        &id,
    )
}

/// What one song is about, on demand.
///
/// The music worker reads one track per five-minute pass, so a song the user has
/// just opened can wait behind a backlog; this pays for THAT song now (whisper
/// lyrics, then the model's 2-3 sentence description). Long and blocking, so it
/// runs off the async runtime exactly as `recording_transcribe` does.
#[tauri::command]
pub async fn music_lyrics_run(
    state: tauri::State<'_, AppState>,
    track_id: String,
) -> Result<Option<crate::store::MusicLyrics>, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || crate::music_library::lyrics_run(&store, &track_id))
        .await
        .map_err(|e| format!("lyrics task failed: {e}"))?
}

/// Machine-transcribed lyrics + summary for one song (None until the
/// background pass has reached it).
#[tauri::command]
pub fn music_lyrics_get(
    state: tauri::State<'_, AppState>,
    track_id: String,
) -> Result<Option<crate::store::MusicLyrics>, String> {
    state.store.music_lyrics_get(&track_id)
}

/// Playlists (Favorites first) with their song ids.
#[tauri::command]
pub fn music_playlists_list(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::store::MusicPlaylist>, String> {
    state.store.music_playlists_list()
}

/// Create a playlist; returns its id.
#[tauri::command]
pub fn music_playlist_create(
    state: tauri::State<'_, AppState>,
    name: String,
) -> Result<String, String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 80 {
        return Err("playlist name must be 1-80 characters".into());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let id = format!("pl-{now}");
    state.store.music_playlist_create(&id, &name, now)?;
    Ok(id)
}

#[tauri::command]
pub fn music_playlist_delete(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state.store.music_playlist_delete(&id)
}

/// Add (`on`) or remove one song from a playlist; `favorites` is the heart.
#[tauri::command]
pub fn music_playlist_track_set(
    state: tauri::State<'_, AppState>,
    playlist_id: String,
    track_id: String,
    on: bool,
) -> Result<(), String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    state
        .store
        .music_playlist_track_set(&playlist_id, &track_id, on, now)
}

/// Store album and artwork metadata returned by the public music catalog.
#[tauri::command]
pub fn music_track_metadata_set(
    state: tauri::State<'_, AppState>,
    id: String,
    album: Option<String>,
    artwork_url: Option<String>,
) -> Result<(), String> {
    let album = album.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    if album.as_ref().is_some_and(|value| value.len() > 256) {
        return Err("album name is too long".into());
    }
    let artwork_url = artwork_url
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if artwork_url.as_ref().is_some_and(|value| {
        value.len() > 2048 || !value.to_ascii_lowercase().starts_with("https://")
    }) {
        return Err("artwork URL must be an HTTPS URL no longer than 2048 characters".into());
    }
    state.store.music_track_metadata_set(
        &id,
        album.as_deref(),
        artwork_url.as_deref(),
    )
}

/// Cut any radio capture that has a now-playing timeline but no songs yet.
/// Idempotent — a capture already handled carries its `.music.json` marker;
/// the background worker runs the same sweep every 5 minutes.
#[tauri::command]
pub async fn music_library_scan(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<crate::music_library::SweepReport, String> {
    let store = state.store.clone();
    let dir = current_recording_dir(&app);
    // Every song it finds is one ffmpeg copy pass; a first scan over a whole
    // back catalogue of captures must not block the async runtime.
    tauri::async_runtime::spawn_blocking(move || crate::music_library::sweep(&store, &dir))
        .await
        .map_err(|e| format!("music scan failed: {e}"))
}

/// Survey the music library for commercials, station IDs, duplicates and rows
/// whose file is gone. `dry_run` defaults to TRUE: nothing is deleted until the
/// caller says so.
#[tauri::command]
pub async fn music_library_organize(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    dry_run: Option<bool>,
) -> Result<crate::music_library::OrganizeReport, String> {
    let store = state.store.clone();
    let root = crate::music_library::music_root(&current_recording_dir(&app));
    let dry = dry_run.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        crate::music_library::organize(&store, &root, dry)
    })
    .await
    .map_err(|e| format!("music organize failed: {e}"))
}

/// Failed-capture recovery: diagnose, file a defect when the app is at fault,
/// clear the dead capture and reschedule the show's next airing. The same
/// pass runs on a timer (capture_recovery::spawn_worker); this is the button.
#[tauri::command]
pub async fn capture_recovery_run(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    dry_run: Option<bool>,
) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    let recordings = current_recording_dir(&app);
    let dry_run = dry_run.unwrap_or(true);
    // A pass may consult the model and the GitHub API; it must not hold the
    // async runtime's worker (capture_recovery blocks on the defect post).
    tauri::async_runtime::spawn_blocking(move || {
        crate::capture_recovery::run(&store, &recordings, &app_data, dry_run)
    })
    .await
    .map_err(|e| format!("recovery task: {e}"))?
}

#[tauri::command]
pub fn recording_delete(state: tauri::State<AppState>, file_path: String) -> Result<(), String> {
    // Remove from the index; the file itself is deleted by the fs plugin
    // path (the web layer owns delete UI) or left on disk when out of scope.
    state.store.recordings_delete(&file_path)
}

// ---------------------------------------------------------------------------
// LAN discovery (existing)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone)]
pub struct LanCandidate {
    /// e.g. http://192.0.2.10:8080
    pub url: String,
    /// Where this guess came from (shown in the UI): "local subnet",
    /// "common name", "this host".
    pub source: String,
}

/// Local IPv4 addresses (CIDR included, e.g. 192.0.2.23/24) via `ip`,
/// falling back to `hostname -I` (no prefix).
fn local_ipv4s() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(text) = std::process::Command::new("ip")
        .args(["-4", "-o", "addr", "show", "scope", "global"])
        .output()
    {
        let text = String::from_utf8_lossy(&text.stdout);
        for line in text.lines() {
            // "2: wlan0    inet 192.0.2.23/24 brd ..."
            for field in line.split_whitespace() {
                if field.contains('.') && field.contains('/') {
                    out.push(field.to_string());
                }
            }
        }
    }
    if out.is_empty() {
        if let Ok(text) = std::process::Command::new("hostname").arg("-I").output() {
            let text = String::from_utf8_lossy(&text.stdout);
            for tok in text.split_whitespace() {
                if tok.contains('.') && !tok.contains('/') {
                    // hostname -I lacks the prefix; assume /24
                    out.push(format!("{tok}/24"));
                }
            }
        }
    }
    out
}

fn push_candidates(
    set: &mut HashSet<String>,
    list: &mut Vec<LanCandidate>,
    host: &str,
    port: &str,
    source: &str,
) {
    let url = if port == "80" {
        format!("http://{host}")
    } else {
        format!("http://{host}:{port}")
    };
    if set.insert(url.clone()) {
        list.push(LanCandidate {
            url,
            source: source.to_string(),
        });
    }
}

/// Base URL of this process's OWN loopback gateway, for media elements.
///
/// WebKitGTK cannot play a custom scheme at all: `convertFileSrc` hands the
/// webview `asset://…` and a `<video>`/`<audio>` answers
/// `MEDIA_ERR_SRC_NOT_SUPPORTED` (src not supported, networkState NO_SOURCE)
/// even though the SAME bytes play from `http://127.0.0.1`. That is why a
/// recorded show opened black in the kiosk while the artwork (an `<img>`, no
/// media pipeline) rendered fine. `lan_server` already serves the identical
/// asset-scope reader with Range support at `/__lan/asset`, so the desktop
/// shell streams local media from there instead.
///
/// None when the gateway is disabled (`THEDOREY_LAN_PORT=0`) or bound to one
/// LAN address; the web layer then keeps `asset://` (fine on Windows/macOS).
#[tauri::command]
pub fn local_asset_base() -> Option<String> {
    crate::lan_server::local_asset_base()
}

/// The street's own board: the best score each callsign has reached in the room.
///
/// The standalone host serves this as `/leaderboard.json`; the app's room is a
/// Rust task with no page of its own, so the same table is read here. `name` is
/// the callsign this browser drives under, so the answer can say where it
/// stands; the document is the shape the page already parses.
#[tauri::command]
pub fn drive_leaderboard(name: Option<String>) -> serde_json::Value {
    crate::drive_leaderboard::document(name.as_deref())
}

/// The battle coach: one press, one short piece of advice from this box's model.
///
/// `state` is what the page can see (speed, street, traffic, police, the room's
/// scoreboard); `question` is what the player asked, or nothing for "what should
/// I do next?". Async because a model turn is a blocking HTTP call and the
/// command thread must not be held for it.
#[tauri::command]
pub async fn drive_assistant(
    state: crate::drive_assistant::DriveState,
    question: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::drive_assistant::ask(&state, question.as_deref().unwrap_or(""))
    })
    .await
    .map_err(|e| format!("the battle coach task failed: {e}"))?
}

#[tauri::command]
pub fn multiplayer_endpoint() -> Option<String> {
    #[cfg(desktop)]
    {
        crate::multiplayer::endpoint()
    }
    #[cfg(not(desktop))]
    {
        None
    }
}

/// Enumerate candidate base URLs for the thedoreyclient jar:
///  - this device's own subnet neighbours' common gateway addresses (.1/.2/.254)
///  - well-known docker-compose service names and mDNS-style names
///  - this machine itself (running the jar on the same box)
///
/// Ports: 8080 (the jar's published port) and 80 (an Apache gateway).
///
/// Where a phone on this network should open `/remote`. The kiosk shows this
/// as a QR code, because the box that needs a different input device is exactly
/// the one you cannot type an address into from the sofa.
#[tauri::command]
pub fn lan_remote_url() -> Option<String> {
    let port = std::env::var("THEDOREY_LAN_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(8780);
    // A routable IPv4, never loopback: the phone is not on this box.
    let ip = local_ipv4s()
        .into_iter()
        .filter_map(|cidr| cidr.split('/').next().map(|ip| ip.trim().to_string()))
        .find(|ip| !ip.is_empty() && !ip.starts_with("127."))?;
    Some(format!("http://{ip}:{port}/remote"))
}

/// Enumerate candidate base URLs for the thedoreyclient jar:
///  - this device's own subnet neighbours' common gateway addresses (.1/.2/.254)
///  - well-known docker-compose service names and mDNS-style names
///  - this machine itself (running the jar on the same box)
///
/// Ports: 8080 (the jar's published port) and 80 (an Apache gateway).
#[tauri::command]
pub fn lan_candidates() -> Vec<LanCandidate> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    // Subnet-derived candidates from every local interface
    for cidr in local_ipv4s() {
        let Some((ip, prefix)) = cidr.split_once('/') else {
            continue;
        };
        let octets: Vec<&str> = ip.split('.').collect();
        if octets.len() != 4 {
            continue;
        }
        let prefix: u8 = prefix.parse().unwrap_or(24);
        if prefix < 16 {
            continue;
        } // skip huge/unexpected scopes
        let subnet = format!("{}.{}.{}", octets[0], octets[1], octets[2]);
        for last in ["1", "2", "254"] {
            let host = format!("{subnet}.{last}");
            push_candidates(&mut seen, &mut out, &host, "8080", "local subnet");
        }
    }

    // Common names: docker-compose service, mDNS, bare hostnames
    for name in ["thedoreyclient", "thedorey", "thedorey.local", "media-box"] {
        push_candidates(&mut seen, &mut out, name, "8080", "common name");
        push_candidates(&mut seen, &mut out, name, "80", "common name");
    }

    // This machine (jar may run on the same box)
    if let Ok(name) = crate::media::no_console(std::process::Command::new("hostname")).output() {
        let name = String::from_utf8_lossy(&name.stdout).trim().to_string();
        if !name.is_empty() {
            push_candidates(&mut seen, &mut out, &name, "8080", "this host");
        }
    }

    out
}

// ---------------------------------------------------------------------------
// Tuner hardware availability
// ---------------------------------------------------------------------------

/// Whether the OTA tuner userland can run on this machine: the rtl-sdr
/// command-line tools the tuner paths need resolve to files. Linux is the
/// tuner modules' home (apt's rtl-sdr package); Windows joined in the
/// phase-1 Windows build — the radio spawns are plain Stdio pipes (no
/// kernel taps) and the wingetless tools ride the app's sidecar bundle
/// (or hand-installed PATH copies). macOS/mobile get false. Windows TV
/// (TSDuck/BDA) is a separate gate (win_tuner_*).
#[tauri::command]
pub fn tuner_available() -> bool {
    if !cfg!(all(target_os = "linux", not(mobile))) && !cfg!(windows) {
        return false;
    }
    // Existence lookup only — never spawn rtl_test: with no arguments it
    // ATTACHES to the dongle, and dongle liveness is the tuner code's own
    // job. resolve_tool also credits the Windows sidecar bundle and the
    // THEDOREY_TOOLS_DIR override, not just PATH.
    ["rtl_test", "rtl_fm", "rtl_power"]
        .iter()
        .all(|bin| crate::win_tuner::resolve_tool(bin).is_some())
}

// ---------------------------------------------------------------------------
// Tuner tool inventory (About page "Tuner setup")
// ---------------------------------------------------------------------------

/// One tuner tool PATH probe for the About page's setup block.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunerToolStatus {
    pub tool: String,
    pub found: bool,
}

/// Probe each tuner tool the shell can spawn — tsp (Windows OTA TV), the
/// rtl-sdr trio (FM/HD radio), and the optional helpers nrsc5 (HD Radio)
/// and redsea (RDS names). File existence per tool: the Windows sidecar
/// bundle first, then PATH.
#[tauri::command]
pub fn tuner_setup() -> Vec<TunerToolStatus> {
    ["tsp", "rtl_test", "rtl_fm", "rtl_power", "nrsc5", "redsea"]
        .iter()
        .map(|tool| TunerToolStatus {
            tool: tool.to_string(),
            found: crate::win_tuner::resolve_tool(tool).is_some(),
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Speech-to-text status + whisper install (About page)
// ---------------------------------------------------------------------------

/// About-page speech-to-text state: interpreter plus faster_whisper
/// availability, the target venv, and the install action's phase (the venv
/// + pip run in a shell thread; poll stt_status while it goes).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SttStatus {
    /// A working interpreter resolves (venv or system Python).
    pub python_ok: bool,
    /// The interpreter imports faster_whisper (radio captions + song ID).
    pub whisper_ok: bool,
    /// Exact interpreter the daemon uses ("…Scripts\python.exe",
    /// "python3", …); null when none runs.
    pub interpreter: Option<String>,
    /// The venv the daemon prefers (and the installer targets).
    pub venv: String,
    /// Install action phase: idle | running | done | failed.
    pub install_phase: String,
    pub install_error: Option<String>,
    /// The configured remote host and whether it answers (About's
    /// "Speech-to-text host" row). None when no host is configured.
    pub remote: Option<SttRemoteStatus>,
}

/// One remote speech-to-text backend's live state.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SttRemoteStatus {
    pub url: String,
    /// Answered a health probe (this, not "a URL is set", is what makes the
    /// podcasts/recordings pipelines consider transcription possible).
    pub ready: bool,
    pub model: Option<String>,
    pub device: Option<String>,
    pub error: Option<String>,
}

impl From<crate::stt_remote::Status> for SttRemoteStatus {
    fn from(s: crate::stt_remote::Status) -> Self {
        SttRemoteStatus {
            url: s.url,
            ready: s.ready,
            model: s.model,
            device: s.device,
            error: s.error,
        }
    }
}

/// The remote host in force plus where that value came from, so About can
/// explain it and offer Reset (same shape as the Ollama host row).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SttEndpoint {
    /// In force now; null means "this machine only".
    pub url: Option<String>,
    /// The About choice (null when the value comes from the env).
    pub preferred: Option<String>,
    pub env_url: Option<String>,
}

fn stt_endpoint() -> SttEndpoint {
    SttEndpoint {
        url: crate::stt_remote::url(),
        preferred: crate::stt_remote::preferred_url(),
        env_url: crate::stt_remote::env_url(),
    }
}

#[tauri::command]
pub fn stt_url_get() -> SttEndpoint {
    stt_endpoint()
}

/// Point batch speech-to-text at another machine's model (About). Persisted
/// (prefs key `stt_host`) so a headless box keeps its GPU server across
/// restarts; null/empty clears the choice and local whisper serves again.
#[tauri::command]
pub async fn stt_url_set(
    state: tauri::State<'_, AppState>,
    url: Option<String>,
) -> Result<SttEndpoint, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let saved = crate::stt_remote::set_url(url.as_deref())?;
        store.pref_set("stt_host", saved.as_deref().unwrap_or(""))?;
        Ok(stt_endpoint())
    })
    .await
    .map_err(|e| format!("stt host task failed: {e}"))?
}

#[tauri::command]
pub fn stt_status() -> SttStatus {
    let (interpreter, whisper_ok, venv) = crate::media::stt_probe();
    let (phase, error) = crate::media::stt_install_state();
    let remote_status = crate::stt_remote::status();
    SttStatus {
        python_ok: interpreter.is_some(),
        whisper_ok,
        interpreter,
        venv,
        install_phase: phase.to_string(),
        install_error: error,
        remote: if remote_status.url.is_empty() {
            None
        } else {
            Some(remote_status.into())
        },
    }
}

/// Start the faster-whisper venv install (About-page button). Returns
/// immediately; poll stt_status for the phase (running → done/failed).
/// Idempotent: an interpreter that already imports faster_whisper is an
/// Ok no-op.
#[tauri::command]
pub fn stt_whisper_install() -> Result<bool, String> {
    crate::media::stt_whisper_install()?;
    Ok(true)
}

/// Transcribe a push-to-talk clip from the webview: base64 16-bit mono PCM
/// plus its sample rate. The shell writes a WAV and runs the same embedded
/// faster-whisper batch path recordings use; returns plain text.
#[tauri::command]
pub async fn stt_transcribe_audio(pcm_base64: String, sample_rate: u32) -> Result<String, String> {
    use base64::Engine as _;
    tauri::async_runtime::spawn_blocking(move || {
        let pcm = base64::engine::general_purpose::STANDARD
            .decode(pcm_base64.trim())
            .map_err(|e| format!("audio decode failed: {e}"))?;
        crate::media::stt_transcribe_pcm(&pcm, sample_rate)
    })
    .await
    .map_err(|e| format!("transcribe task failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Local Ollama (LLM layer over the whisper transcript)
// ---------------------------------------------------------------------------

/// Plan a spoken command with the LOCAL Ollama model. Returns tool calls the
/// webview executes (`play_radio`, `search_radio`, `play_recording`,
/// `navigate`, `answer`) — the model never mutates playback state itself.
/// `route` is the current screen, so "play this" has context.
#[tauri::command]
pub async fn ollama_voice_intent(
    app: crate::AppHandle,
    transcript: String,
    route: Option<String>,
    model: Option<String>,
    history: Option<Vec<crate::ollama::VoiceExchange>>,
) -> Result<crate::ollama::VoicePlan, String> {
    // A spoken command may consult the user's OWN MCP servers (About → MCP
    // tools): their tools are offered to the planner, and at most one call of
    // theirs is executed here — the tool's answer is what the assistant says.
    // With nothing configured (or nothing enabled AND allowlisted) this is the
    // plain local planner, and every MCP failure falls back to it: a broken
    // server config must never be why the assistant stops answering.
    let servers: Vec<_> = mcp_config_dir(&app)
        .and_then(|dir| crate::mcp::load_servers(&dir))
        .unwrap_or_default()
        .into_iter()
        .filter(|s| s.enabled && !s.allowed_tools.is_empty())
        .collect();
    let started = std::time::Instant::now();
    let screen = route.clone();
    let heard = transcript.clone();
    // The last few exchanges, as the webview remembers them: without them a
    // follow-up ("the other one", "under thirty thousand") arrives as a brand
    // new request with nothing to refer to.
    let history = history.unwrap_or_default();
    let planned = if servers.is_empty() {
        let screen_in = screen.clone();
        let model_in = model.clone();
        let history_in = history.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::ollama::voice_intent_with(
                &transcript,
                screen_in.as_deref(),
                model_in.as_deref(),
                &history_in,
                &[],
                &[],
            )
        })
        .await
        .map_err(|e| format!("voice intent task failed: {e}"))?
    } else {
        crate::mcp::voice_tool_plan(
            servers,
            &transcript,
            screen.as_deref(),
            model.as_deref(),
            &history,
        )
        .await
    };
    record_voice_turn(
        &app,
        &heard,
        screen.as_deref(),
        planned.as_ref().map_err(String::as_str),
        started.elapsed(),
    );
    planned
}

/// Car shopper: ONE Auto.dev listings call, the same search the page and the
/// voice/MCP tools make. The key lives shell-side and never reaches a webview,
/// a LAN tab or a log line.
#[tauri::command]
pub async fn car_search(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    query: crate::car_shopper::CarQuery,
) -> Result<crate::car_shopper::CarSearch, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::car_shopper::search(&store, &app_data, query).await
}

/// Whether a Steam Web API key is saved — never the key itself, because this
/// answer crosses the LAN bridge and the pages only need to say "configured".
#[tauri::command]
pub fn steam_key_get(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(crate::steam::configured(&state.store))
}

/// Save (or clear) the Steam Web API key. Loopback-only at the gateway: it is a
/// credential write, not a read, and the store card it buys stays readable from
/// a LAN tab.
#[tauri::command]
pub fn steam_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    crate::steam::set_key(&state.store, key)
}

/// Whether an ArcGIS API key is saved — never the key. This is what About
/// draws, and it is reachable from a LAN tab like every other "configured" read.
#[tauri::command]
pub fn arcgis_key_get(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(crate::arcgis::configured(&state.store))
}

/// The ArcGIS key itself, for the optional Esri scene on `/world`.
///
/// Deliberately NOT a "configured" answer: Esri's 3D SDK runs in the page, so a
/// scene cannot be built without the value crossing this boundary. Every other
/// key in this app makes its calls in this process and never leaves it; this one
/// is a client-side identifier by design, and About still only renders whether
/// one is stored.
#[tauri::command]
pub fn arcgis_key_for_scene(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    Ok(crate::arcgis::scene_key(&state.store))
}

/// Save (or clear) the ArcGIS API key.
#[tauri::command]
pub fn arcgis_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    crate::arcgis::set_key(&state.store, key)
}

/// The Steam store card behind a Twitch game: header art, price, genres and —
/// with a key — how many people are playing right now.
#[tauri::command]
pub async fn steam_game(
    state: tauri::State<'_, AppState>,
    query: String,
) -> Result<crate::steam::SteamGame, String> {
    crate::steam::game(&state.store, &query).await
}

/// The games the signed-in Steam account owns, with playtime and the store's
/// own header art. It needs BOTH credentials — the machine's key and an OpenID
/// sign-in — and the answer names whichever one is missing.
#[tauri::command]
pub async fn steam_library(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::steam::SteamLibrary, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::steam::library(&state.store, &app_data).await
}

/// One game's Steam announcements. Public — no key and no sign-in.
#[tauri::command]
pub async fn steam_news(app_id: u64) -> Result<crate::steam::SteamNews, String> {
    crate::steam::news(app_id).await
}

/// Start Steam's OpenID sign-in WITHOUT waiting for it: the loopback listener
/// is bound HERE and the Steam URL comes straight back, so a kiosk page can show
/// the sign-in itself. Loopback-only at the gateway, like every sign-in.
#[tauri::command]
pub fn steam_openid_begin(
    app: crate::AppHandle,
    back: Option<String>,
) -> Result<crate::steam::SteamBegin, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::steam::begin(&app_data, back)
}

/// Who is signed in to Steam on this box, with the profile the machine's key can
/// read — never a token, because OpenID hands back an identity.
#[tauri::command]
pub async fn steam_account(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::steam::SteamAccount, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    Ok(crate::steam::account(&store, &app_data).await)
}

/// Forget the SteamID. Loopback-only: it changes this machine's session.
#[tauri::command]
pub fn steam_sign_out(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::steam::sign_out(&app_data)
}

/// The desktop apps this box may start (Steam, Steam Link), with whether each
/// is really installed. A READ: a LAN tab may ask it, because "is Steam on this
/// machine?" is what the launch row has to answer before it offers a press.
#[tauri::command]
pub fn desktop_apps() -> Vec<crate::launcher::DesktopApp> {
    crate::launcher::apps()
}

/// Start one allowlisted desktop app. The id is the only thing a page can
/// name — the shell resolves the session (the TV kiosk's Wayland socket, or a
/// nested cage on the virtual desktop) itself, because its own unit has no
/// display. Reachable from a LAN peer on purpose: `/remote` is the control
/// surface for the box's screen.
#[tauri::command]
pub fn desktop_app_launch(id: String) -> Result<String, String> {
    crate::launcher::launch(&id)
}

/// Close one allowlisted app the box started. A kiosk has ONE window and no
/// Alt-Tab (`cage` is a single-surface compositor), so a full-screen game
/// client has no way out of its own — this is that way. Reachable from a LAN
/// peer for the launch's own reason: `/remote` is the control surface for the
/// box's screen, and the shell's allowlist is what bounds the id.
#[tauri::command]
pub fn desktop_app_stop(id: String) -> Result<String, String> {
    crate::launcher::stop(&id)
}

/// Whether an Auto.dev key is configured — never the key itself, because the
/// answer crosses the LAN bridge and About only needs to say "configured".
#[tauri::command]
pub fn car_key_get(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    Ok(crate::car_shopper::key_configured(&state.store))
}

/// Save (or clear) the Auto.dev key. Called from About's Car shopper field;
/// an empty value removes it rather than storing a blank one.
#[tauri::command]
pub fn car_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    match key.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        Some(clean) => {
            state.store.pref_set(crate::car_shopper::KEY_PREF, &clean)?;
            Ok(true)
        }
        None => {
            state.store.pref_set(crate::car_shopper::KEY_PREF, "")?;
            Ok(false)
        }
    }
}

// ---------------------------------------------------------------------------
// Grocery (Kroger's own catalogue)
// ---------------------------------------------------------------------------

/// Who is signed in to a Kroger account here, when that token runs out, and the
/// redirect the app's settings must list — never the token itself.
#[tauri::command]
pub fn kroger_cart_status(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::kroger::KrogerCartStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::kroger::cart_status(&state.store, &app_data))
}

/// Start a customer sign-in WITHOUT waiting for it: the listener is bound (or
/// the gateway's route armed), and the consent URL comes straight back so a page
/// that IS the screen can show the consent page itself.
///
/// Loopback only at the gateway: the redirect lands on THIS host, so a browser
/// on another device could neither see the consent page nor finish the flow.
#[tauri::command]
pub fn kroger_cart_begin(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    return_url: Option<String>,
) -> Result<crate::kroger::KrogerBegin, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::kroger::begin(state.store.clone(), &app_data, return_url)
}

/// Add ONE shelf row to the signed-in customer's cart at a store. This is the
/// only write in the grocery module, and it needs a person's own consent — the
/// app's client pair cannot buy anything.
#[tauri::command]
pub async fn kroger_cart_add(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    location_id: String,
    upc: String,
    quantity: Option<u32>,
    modality: Option<String>,
    label: Option<String>,
    profile_id: Option<i64>,
    item: Option<crate::grocery_history::PurchaseInput>,
) -> Result<crate::kroger::KrogerCartAdd, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::kroger::cart_add(
        &state.store,
        &app_data,
        &location_id,
        &upc,
        quantity.unwrap_or(1),
        modality.as_deref(),
        label.as_deref(),
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        item.as_ref(),
    )
    .await
}

#[tauri::command]
pub fn kroger_cart_sign_out(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::kroger::sign_out(&app_data)
}

/// What the box has for Kroger: whether the client pair is configured, which
/// half is missing, and never the values — this answer crosses the LAN bridge
/// and a page only needs to say "configured".
#[tauri::command]
pub fn kroger_status(state: tauri::State<'_, AppState>) -> Result<crate::kroger::KrogerStatus, String> {
    Ok(crate::kroger::status(&state.store))
}

/// Save (or clear, with an empty value) the app's Kroger client pair. Kroger
/// mints id and secret together, so clearing one half leaves the app
/// unconfigured rather than half-ready.
#[tauri::command]
pub fn kroger_credentials_set(
    state: tauri::State<'_, AppState>,
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Result<crate::kroger::KrogerStatus, String> {
    crate::kroger::set_credentials(&state.store, client_id, client_secret)?;
    Ok(crate::kroger::status(&state.store))
}

/// Which stores are near a ZIP (or a coordinate). One read, no cart.
#[tauri::command]
pub async fn kroger_locations(
    state: tauri::State<'_, AppState>,
    zip: Option<String>,
    lat: Option<f64>,
    lon: Option<f64>,
    radius_miles: Option<u32>,
) -> Result<crate::kroger::KrogerStores, String> {
    let store = state.store.clone();
    crate::kroger::locations(&store, zip.as_deref(), lat, lon, radius_miles).await
}

/// One store's shelf for a term, with prices, aisles and stock. `dealsOnly`
/// filters the ANSWER: Kroger's product endpoint has no promotion parameter.
#[tauri::command]
pub async fn kroger_products(
    state: tauri::State<'_, AppState>,
    term: String,
    location_id: String,
    limit: Option<u32>,
    deals_only: Option<bool>,
) -> Result<crate::kroger::KrogerProductSearch, String> {
    let store = state.store.clone();
    crate::kroger::products(
        &store,
        &term,
        &location_id,
        limit.unwrap_or(crate::kroger::DEFAULT_PRODUCTS),
        deals_only.unwrap_or(false),
    )
    .await
}

/// ONE product's own page: the picture, the nutrition panel, the ingredients,
/// the allergens, the aisle and the store's rating. A press spends one request —
/// a deal check prices a hundred products and none of this belongs on that wire.
#[tauri::command]
pub async fn kroger_product_detail(
    state: tauri::State<'_, AppState>,
    upc: String,
    location_id: Option<String>,
) -> Result<crate::kroger::ProductDetails, String> {
    let store = state.store.clone();
    crate::kroger::product_detail(&store, &upc, location_id.as_deref().unwrap_or(""))
        .await
}

// ---------------------------------------------------------------------------
// The grocery history this box keeps, and the deal watch built on it
// ---------------------------------------------------------------------------

/// The history, plus the rollup of what has been bought more than once. Kroger
/// exposes no order history, so this is the only one there is: what the app
/// added, and what a person pasted from an export.
#[tauri::command]
pub fn grocery_purchases(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    limit: Option<usize>,
) -> Result<crate::grocery_history::GroceryPurchaseList, String> {
    crate::grocery_history::purchases(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        limit.unwrap_or(crate::grocery_history::LIST_LIMIT),
    )
}

/// Give the history rows that name no store the one a person picked.
///
/// A receipt prints the shop's NAME, not a `locationId`, so those rows were ones
/// no shelf check could price — and the background pass skipped them for the
/// same reason. Only storeless rows are touched, so a second press changes
/// nothing; it is a press at all because which shop these came from is the
/// person's to say.
#[tauri::command]
pub fn grocery_store_adopt(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    location_id: String,
    store_name: Option<String>,
) -> Result<crate::grocery_history::StoreAdopt, String> {
    crate::grocery_history::adopt_store(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &location_id,
        store_name.as_deref(),
    )
}

/// Take a pasted receipt export (delimited lines or a JSON array) into the
/// history. Every row that cannot be read is named in the answer.
#[tauri::command]
pub fn grocery_purchase_import(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    text: String,
) -> Result<crate::grocery_history::ImportReport, String> {
    crate::grocery_history::import(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &text,
    )
}

/// Read a receipt FILE into the history: the PDF Kroger's receipt page prints
/// (its own text layer, so the figures are exact) or a photo of the paper (the
/// vision model reads it). `data` is base64 because the PAGE owns the file.
#[tauri::command]
pub fn grocery_receipt_import(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    name: String,
    data: String,
) -> Result<crate::grocery_history::ReceiptReport, String> {
    crate::grocery_history::import_receipt(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &name,
        &data,
    )
}

/// Give receipt rows their product NAME back: a receipt prints the item and then
/// its code on the next line, so a row filed before the parser knew that is
/// called `UPC` and no shelf can price it. One lookup per distinct code fixes
/// every row that carries it, and no purchase is deleted to fix a name.
#[tauri::command]
pub async fn grocery_repair_names(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    store_id: Option<String>,
    limit: Option<u32>,
) -> Result<crate::grocery_history::RepairReport, String> {
    let store = state.store.clone();
    crate::grocery_history::repair_names(
        &store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        store_id.as_deref(),
        limit.unwrap_or(20),
    )
    .await
}

/// Price the products this machine has bought repeatedly at one store, and say
/// which of them the shelf has under what was paid. Each product is one Kroger
/// search, so this is bounded and it is the only network work a history costs.
#[tauri::command]
pub async fn grocery_deal_watch(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    store_id: Option<String>,
    limit: Option<usize>,
) -> Result<crate::grocery_history::DealWatch, String> {
    let store = state.store.clone();
    crate::grocery_history::deal_watch(
        &store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        store_id.as_deref(),
        limit.unwrap_or(crate::grocery_history::DEAL_LIMIT),
    )
    .await
}

/// What the background deal watch has done, and the switch the page owns. The
/// stamp and the watched count are why a person can tell "nothing on offer"
/// from "nothing has looked".
#[tauri::command]
pub fn grocery_deal_status(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
) -> Result<crate::grocery_history::DealStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::grocery_history::status(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &app_data,
    )
}

/// Turn the background pass on or off. The answer is the status AFTER the
/// change, so a page cannot draw a switch the shell did not accept.
#[tauri::command]
pub fn grocery_deals_set(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
    on: bool,
) -> Result<crate::grocery_history::DealStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::grocery_history::set_enabled(&state.store, on)?;
    crate::grocery_history::status(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &app_data,
    )
}

/// Write the history to a JSON file in the app's own data directory, in the
/// shape this page's import reads — so a reinstall loses nothing and another
/// box gains everything by one paste.
#[tauri::command]
pub fn grocery_purchase_export(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
) -> Result<crate::grocery_history::ExportReport, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::grocery_history::export(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &app_data,
        crate::store::now_ms(),
    )
}

// ---------------------------------------------------------------------------
// Facebook sign-in (and the honest word about Marketplace)
// ---------------------------------------------------------------------------

/// What the app knows about the Facebook account: configured, signed in, who it
/// is — and never the token, because this answer crosses the LAN bridge.
#[tauri::command]
pub fn facebook_status(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::facebook::FacebookStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::facebook::status(&state.store, &app_data))
}

/// Start a sign-in WITHOUT waiting for it: the listener is bound, the `state`
/// is minted, and the consent URL comes straight back.
///
/// This is the half a page that IS the screen needs. `facebook_sign_in` opens
/// the OS browser, which a browser kiosk has none of (it runs as a systemd user
/// unit with no DISPLAY, and cage shows one window), so the press there opened
/// nothing and sat on the listener for four minutes. Only a LOOPBACK peer may
/// call it (the LAN gateway refuses the rest): the redirect lands on this host.
#[tauri::command]
pub fn facebook_begin(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    return_url: Option<String>,
) -> Result<crate::facebook::FacebookBegin, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::facebook::begin(state.store.clone(), &app_data, return_url)
}

/// Save (or clear) the app's own Facebook credentials. Meta's app id and secret
/// are the app's, not a person's, so this is the one field pair that makes the
/// "Sign in with Facebook" button possible at all — an empty secret clears
/// both, so a half-configured app can never look ready.
#[tauri::command]
pub fn facebook_app_set(
    state: tauri::State<'_, AppState>,
    app_id: Option<String>,
    secret: Option<String>,
) -> Result<bool, String> {
    crate::facebook::set_app(&state.store, app_id, secret)
}

/// Start the sign-in: the consent page opens in the OS browser and the code
/// comes back to this host's loopback listener, which is why the answer can
/// take minutes. The LAN gateway refuses this command — a browser on another
/// device must not be able to start (or finish) a flow on the host.
#[tauri::command]
pub async fn facebook_sign_in(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::facebook::FacebookStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::facebook::sign_in(store, &app_data).await
}

/// Ask Meta whether the stored session still works, and refresh the expiry and
/// the avatar it answers with.
///
/// The ONLY reader of the stored token: every other surface reads the identity
/// and the expiry, which is why a check is the whole reason the token is kept.
/// Loopback only at the gateway — it spends a credential that lives on the host.
#[tauri::command]
pub async fn facebook_verify(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::facebook::FacebookStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::facebook::verify(&store, &app_data).await
}

/// Forget the token (and the account name it was stored with).
#[tauri::command]
pub fn facebook_sign_out(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::facebook::sign_out(&app_data)
}

// ---------------------------------------------------------------------------
// Twitch — public videos on the app's OWN client credentials (no account)
// ---------------------------------------------------------------------------

/// Whether a client pair is saved and an app access token is held. Never the
/// secret: this answer crosses the LAN bridge.
#[tauri::command]
pub fn twitch_status(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::twitch::TwitchStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::twitch::status(&state.store, &app_data))
}

/// Save (or clear) the Twitch application's credentials. An id ALONE is a
/// complete Public app and is saved as one — Twitch limits a Public client to
/// the device code flow, so it has no secret to give. Reachable over the LAN
/// like the YouTube key: a headless box is configured from a browser tab.
#[tauri::command]
pub fn twitch_client_set(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    client_id: Option<String>,
    secret: Option<String>,
) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::set_client(&state.store, &app_data, client_id, secret)
}

/// Start Twitch's device code flow: the code to type and where to type it. Only
/// the client id is needed, which is a Public app's whole credential — and the
/// `device_code` stays in the shell, because it is the secret half of the
/// exchange.
#[tauri::command]
pub async fn twitch_device_begin(
    state: tauri::State<'_, AppState>,
) -> Result<crate::twitch::TwitchDeviceStart, String> {
    crate::twitch::device_begin(&state.store).await
}

/// One poll of that code. Twitch answers "pending" until somebody types it;
/// the token is kept the moment it answers with one, so this call is also the
/// write. The page redraws from the `status` it carries instead of asking
/// twice.
#[tauri::command]
pub async fn twitch_device_poll(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::twitch::TwitchDevicePoll, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::device_poll(&state.store, &app_data).await
}

/// Forget the token, keeping the client id saved: signing out of a Public app
/// is one press, not re-typing the app's identity.
#[tauri::command]
pub fn twitch_sign_out(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::sign_out(&app_data)
}

/// Channels matching the words. Twitch has no video-title search, so a channel
/// and a category are the two things the page can search for.
#[tauri::command]
pub async fn twitch_search_channels(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    query: String,
    first: Option<u32>,
) -> Result<Vec<crate::twitch::TwitchChannel>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::search_channels(&state.store, &app_data, &query, first).await
}

/// Games/categories matching the words.
#[tauri::command]
pub async fn twitch_search_categories(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    query: String,
    first: Option<u32>,
) -> Result<Vec<crate::twitch::TwitchCategory>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::search_categories(&state.store, &app_data, &query, first).await
}

/// One channel's or one category's videos, newest first (`cursor` pages).
#[tauri::command]
pub async fn twitch_videos(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    user_id: Option<String>,
    game_id: Option<String>,
    first: Option<u32>,
    cursor: Option<String>,
) -> Result<crate::twitch::TwitchVideoPage, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::videos(
        &state.store,
        &app_data,
        user_id.as_deref(),
        game_id.as_deref(),
        first,
        cursor.as_deref(),
    )
    .await
}

/// Game records behind category ids or exact names — `/helix/games`. This is
/// what puts a game's box art and IGDB id beside its videos.
#[tauri::command]
pub async fn twitch_games(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    ids: Option<Vec<String>>,
    names: Option<Vec<String>>,
) -> Result<Vec<crate::twitch::TwitchGame>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::games(
        &state.store,
        &app_data,
        &ids.unwrap_or_default(),
        &names.unwrap_or_default(),
    )
    .await
}

/// What Twitch is being watched most right now — `/helix/games/top`. One read,
/// and the page has something to press before anything is typed.
#[tauri::command]
pub async fn twitch_top_games(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    first: Option<u32>,
) -> Result<Vec<crate::twitch::TwitchGame>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::top_games(&state.store, &app_data, first).await
}

/// The top live channel in a game's category — what a Steam library row links
/// to. A read, so it costs the app token and nothing else.
#[tauri::command]
pub async fn twitch_game_stream(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    game: String,
) -> Result<crate::twitch::TwitchStream, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::top_stream(&state.store, &app_data, &game).await
}

/// The Twitch channels this profile follows. LOCAL: no client credential and
/// no network are involved, so the list renders on a box that cannot reach
/// Twitch at all.
#[tauri::command]
pub fn twitch_follows(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::twitch::TwitchFollow>, String> {
    crate::twitch::follows(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Follow one channel. LOCAL, always — nothing is written to anybody's Twitch
/// account, and the press needs no client pair either.
#[tauri::command]
pub fn twitch_follow(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    channel_id: String,
    login: String,
    display_name: Option<String>,
    thumbnail_url: Option<String>,
) -> Result<crate::twitch::TwitchFollow, String> {
    crate::twitch::follow(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &channel_id,
        &login,
        display_name.as_deref().unwrap_or(""),
        thumbnail_url.as_deref(),
    )
}

#[tauri::command]
pub fn twitch_unfollow(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    channel_id: String,
) -> Result<bool, String> {
    crate::twitch::unfollow(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &channel_id,
    )
}

/// The followed channels with who is LIVE right now — one `/helix/streams` read
/// for the whole list, cached for two minutes. A refused read leaves every row
/// followed-but-not-live rather than failing the list.
#[tauri::command]
pub async fn twitch_follows_live(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
) -> Result<Vec<crate::twitch::TwitchFollow>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::twitch::follows_live(
        &state.store,
        &app_data,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
    .await
}

// ---------------------------------------------------------------------------
// YouTube — the person's own Google account: search, playlists, playback
// ---------------------------------------------------------------------------

/// What the shell knows about the YouTube account: configured, signed in, which
/// channel — and never a token, because this answer crosses the LAN bridge.
#[tauri::command]
pub fn youtube_status(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::youtube::YoutubeStatus, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::youtube::status(&state.store, &app_data))
}

/// Save (or clear) the OAuth client from the Google Cloud console. An empty pair
/// clears BOTH, so a half-configured app can never look ready.
#[tauri::command]
pub fn youtube_client_set(
    state: tauri::State<'_, AppState>,
    client_id: Option<String>,
    secret: Option<String>,
) -> Result<bool, String> {
    crate::youtube::set_client(&state.store, client_id, secret)
}

/// Start a sign-in WITHOUT waiting for it: the listener is bound, the `state` is
/// minted, and the consent URL comes straight back so the page can navigate to
/// it. A browser kiosk has no OS browser to launch, which is exactly why the
/// flow is split this way. Only a LOOPBACK peer may call it (the LAN gateway
/// refuses the rest): the redirect lands on this host.
#[tauri::command]
pub fn youtube_begin(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    return_url: Option<String>,
) -> Result<crate::youtube::YoutubeBegin, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::begin(state.store.clone(), &app_data, return_url)
}

/// Forget the refresh token and the channel it was stored with.
#[tauri::command]
pub fn youtube_sign_out(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::sign_out(&app_data)
}

/// Search with the signed-in account's own token, so the person's private
/// videos answer too — an API key would see only what the world sees.
#[tauri::command]
pub async fn youtube_search(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    query: String,
    max: Option<u32>,
    refresh: Option<bool>,
) -> Result<crate::youtube::YoutubeSearchPage, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::search(&state.store, &app_data, &query, max, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn youtube_playlists(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<Vec<crate::youtube::YoutubePlaylist>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::playlists(&state.store, &app_data).await
}

/// Create a playlist on the signed-in channel (a WRITE, so the gateway keeps it
/// on the host's own page).
#[tauri::command]
pub async fn youtube_playlist_create(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    title: String,
    privacy: Option<String>,
) -> Result<crate::youtube::YoutubePlaylist, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::playlist_create(&state.store, &app_data, &title, privacy.as_deref()).await
}

/// Which playlist a press WOULD write to, resolved and answered WITHOUT
/// writing: a dropdown that went stale (renamed or deleted since the page
/// loaded) is caught here, and the same resolver the MCP tool uses picks it.
#[tauri::command]
pub async fn youtube_playlist_plan(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    video_id: String,
    playlist: String,
) -> Result<crate::youtube::YoutubeAddPlan, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::playlist_plan(&state.store, &app_data, &video_id, &playlist).await
}

/// Add one video to one playlist (a WRITE, same rule as a create).
#[tauri::command]
pub async fn youtube_playlist_add(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    playlist_id: String,
    video_id: String,
) -> Result<String, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::playlist_add(&state.store, &app_data, &playlist_id, &video_id).await
}

/// Save (or clear) the ANONYMOUS YouTube API key — the credential that lets a
/// search run with no Google account at all. It is a pref like the OAuth pair,
/// and the LAN may set it: a headless box is configured from a browser tab.
#[tauri::command]
pub fn youtube_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    crate::youtube::set_api_key(&state.store, key)
}

/// What this box remembers locally: recent searches, what was played, and the
/// videos somebody starred. No account is involved, so the record lives here.
#[tauri::command]
pub fn youtube_history(app: crate::AppHandle) -> Result<crate::youtube::YoutubeHistory, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::youtube::read_history(&app_data))
}

/// Forget the searches and what was played, KEEPING the stars.
#[tauri::command]
pub fn youtube_history_clear(app: crate::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::clear_history(&app_data)
}

/// Forget ONE row: a question (`kind: "search"`, keyed by its words) or a play
/// (`kind: "watched"`, keyed by video id). A star is not a history row — it is
/// removed by unstarring it — and the kind names that rather than guessing.
#[tauri::command]
pub fn youtube_history_forget(
    app: crate::AppHandle,
    kind: String,
    key: String,
) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::forget_history(&app_data, &kind, &key)
}

/// A video that was opened in the player, so the page can offer it again.
#[tauri::command]
pub fn youtube_watch(
    app: crate::AppHandle,
    video: crate::youtube::YoutubeVideo,
) -> Result<(), String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::record_watch(&app_data, &video)
}

/// Star a video locally; answers whether it is kept NOW, so the button and the
/// saved list cannot disagree about a press.
#[tauri::command]
pub fn youtube_save(
    app: crate::AppHandle,
    video: crate::youtube::YoutubeVideo,
) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::toggle_saved(&app_data, &video)
}

// ---------------------------------------------------------------------------
// YouTube channels followed ON THIS BOX (local, per profile)
// ---------------------------------------------------------------------------

/// The channels this profile follows, with what each has posted since it was
/// last opened. A follow is a row in this box's own SQLite: nothing is written
/// to a Google account and no credential is involved.
#[tauri::command]
pub fn youtube_subscriptions(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::youtube_subs::YoutubeSub>, String> {
    crate::youtube_subs::list(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Follow one channel. LOCAL, always — and it needs no key and no sign-in: the
/// uploads feed is public, so a box with neither can still be told when a
/// channel posts.
#[tauri::command]
pub fn youtube_subscribe(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    channel_id: String,
    title: Option<String>,
    thumbnail_url: Option<String>,
) -> Result<crate::youtube_subs::YoutubeSub, String> {
    crate::youtube_subs::subscribe(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &channel_id,
        title.as_deref().unwrap_or(""),
        thumbnail_url.as_deref(),
    )
}

/// Which channel a pasted id, link, @handle or name means. A link or an id is
/// free (no credential at all); a handle costs one quota unit and a name 100, so
/// the answer says what it spent.
#[tauri::command]
pub async fn youtube_channel_resolve(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    query: String,
) -> Result<crate::youtube_subs::YoutubeResolve, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube_subs::resolve(&state.store, &app_data, &query).await
}

/// Unfollow (and drop the uploads this box stored for it).
#[tauri::command]
pub fn youtube_unsubscribe(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    channel_id: String,
) -> Result<bool, String> {
    crate::youtube_subs::unsubscribe(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &channel_id,
    )
}

/// One channel's stored uploads, newest first. Reading this marks them seen,
/// which is what the "N new" badge counts.
#[tauri::command]
pub fn youtube_channel_videos(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    channel_id: String,
) -> Result<Vec<crate::youtube_subs::YoutubeChannelVideo>, String> {
    crate::youtube_subs::videos(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &channel_id,
    )
}

/// Poll the follows NOW — the page's Check now press. The background worker runs
/// the same pass every half hour; neither spends any quota.
#[tauri::command]
pub async fn youtube_subscriptions_check(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
) -> Result<crate::youtube_subs::YoutubePollReport, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::youtube_subs::poll_all(&store, &app_data, Some(&app), profile_id).await
}

/// Keep a car search with the cars it showed, so coming back to them spends
/// no Auto.dev call. The page sends the QUERY it searched with: the shell's own
/// words for a search ("Toyota Camry under $30,000") cannot be turned back into
/// the filters that produced them.
#[tauri::command]
pub fn car_search_save(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    label: Option<String>,
    query: crate::car_shopper::CarQuery,
    search: crate::car_shopper::CarSearch,
) -> Result<crate::car_shopper::SavedSearch, String> {
    crate::car_shopper::save(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        label.as_deref(),
        &query,
        &search,
    )
}

/// The searches this profile kept, newest first.
#[tauri::command]
pub fn car_saved_list(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::car_shopper::SavedSearch>, String> {
    crate::car_shopper::saved(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Forget one kept search. False = nothing had that id (a page holding a stale
/// one), which is an answer and not a failure.
#[tauri::command]
pub fn car_saved_delete(state: tauri::State<'_, AppState>, id: i64) -> Result<bool, String> {
    crate::car_shopper::forget(&state.store, id)
}

/// The car watches this profile holds, with how many cars each has not
/// announced yet.
#[tauri::command]
pub fn car_watch_list(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
) -> Result<Vec<crate::car_watch::CarWatch>, String> {
    crate::car_watch::watches(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Create a watch (no id) or edit one. A label nobody typed becomes the
/// search's own words, and the answer is what is actually stored.
#[tauri::command]
pub fn car_watch_save(
    state: tauri::State<'_, AppState>,
    id: Option<i64>,
    profile_id: Option<i64>,
    label: Option<String>,
    query: crate::car_shopper::CarQuery,
    enabled: Option<bool>,
) -> Result<Option<crate::car_watch::CarWatch>, String> {
    crate::car_watch::save(
        &state.store,
        id,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        label.as_deref(),
        &query,
        enabled.unwrap_or(true),
    )
}

/// Forget a watch and every listing it had stored.
#[tauri::command]
pub fn car_watch_delete(state: tauri::State<'_, AppState>, id: i64) -> Result<bool, String> {
    crate::car_watch::forget(&state.store, id)
}

/// The cars a watch has stored, newest first. `includeGone` keeps the ones a
/// pass no longer found — that is the record of what left the market.
#[tauri::command]
pub fn car_watch_listings(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    id: i64,
    include_gone: Option<bool>,
) -> Result<Vec<crate::car_watch::WatchedListing>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_watch::stored(&state.store, &app_data, id, include_gone.unwrap_or(true))
}

/// Star or un-star one car for the active profile.
///
/// A favourite is a decision about the CAR, keyed by VIN in its own table, so
/// every pass that rewrites the listing row leaves it alone and the same car
/// found by another watch wears it too.
#[tauri::command]
pub fn car_favorite_set(
    state: tauri::State<'_, AppState>,
    profile_id: Option<i64>,
    vin: String,
    on: bool,
) -> Result<bool, String> {
    crate::car_watch::set_favorite(
        &state.store,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
        &vin,
        on,
    )
}

/// The cars this profile has starred, across EVERY watch.
///
/// A star belongs to the car, so the shortlist is not kept inside whichever
/// watch happened to find it: this is ONE query, and it costs no Auto.dev call
/// (every row is already on this machine).
#[tauri::command]
pub fn car_favorites_list(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    profile_id: Option<i64>,
) -> Result<Vec<crate::car_watch::StarredCar>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_watch::favorites(
        &state.store,
        &app_data,
        profile_id.unwrap_or(crate::store::DEFAULT_PROFILE_ID),
    )
}

/// Run a watch now — one Auto.dev call, counted against the same daily budget
/// the page uses — or every enabled watch when no id is given.
#[tauri::command]
pub async fn car_watch_run(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    id: Option<i64>,
    pages: Option<u32>,
) -> Result<Vec<crate::car_watch::WatchRun>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::car_watch::run_now(&store, &app_data, id, pages).await
}

/// One car's specs, by VIN. NHTSA's decode is free and answers what the car IS;
/// `equipment` adds Auto.dev's factory-options sheet, which is the paid call and
/// is cached on disk for good.
#[tauri::command]
pub async fn car_specs(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vin: String,
    wanted: Option<Vec<String>>,
    equipment: Option<bool>,
) -> Result<crate::car_shopper::CarSpecs, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    crate::car_shopper::specs(
        &store,
        &app_data,
        &vin,
        &wanted.unwrap_or_default(),
        equipment.unwrap_or(false),
    )
    .await
}

/// One car's Carfax report: ask carfax.com once, then store the answer.
///
/// The report cannot be DOWNLOADED by a program — carfax.com answers 403 with a
/// JavaScript challenge — so the honest answer is recorded either way: the page
/// when one really came back, the refusal (and what to do instead) when it did
/// not. Nothing here spends an Auto.dev lookup.
#[tauri::command]
pub async fn car_carfax_fetch(
    app: crate::AppHandle,
    vin: String,
    url: String,
) -> Result<crate::car_carfax::CarfaxReport, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_carfax::fetch(&app_data, &vin, &url).await
}

/// Re-price a watch's STORED cars against the criteria it holds now — no
/// Auto.dev call, because the cars are already on this machine.
#[tauri::command]
pub fn car_watch_reapply(
    state: tauri::State<'_, AppState>,
    id: i64,
) -> Result<crate::car_watch::Reapply, String> {
    crate::car_watch::reapply(&state.store, id)
}

/// Mark what a notice already covered as announced, and answer how many are
/// still unannounced (`0` = the bell is current).
#[tauri::command]
pub fn car_watch_ack(state: tauri::State<'_, AppState>, id: Option<i64>) -> Result<i64, String> {
    crate::car_watch::ack(&state.store, id)
}

/// What the watches have done lately: the last pass, what each one holds, and
/// how much of today's shared allowance is spent. A READ — the page that spends
/// a lookup is `/cars`.
#[tauri::command]
pub fn car_watch_health(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::car_watch::WatchHealth, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_watch::health(&state.store, &app_data)
}

/// The makes NHTSA's vPIC lists for cars, trucks and MPVs — the suggestion
/// list behind the car form. Free and keyless, so this never touches the
/// Auto.dev allowance; a cached copy is served when vPIC does not answer.
#[tauri::command]
pub async fn car_vpic_makes(app: crate::AppHandle) -> Result<crate::car_vpic::VpicList, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_vpic::makes(&app_data.join("car-vpic")).await)
}

/// The models of one make, for a year when the form has one.
#[tauri::command]
pub async fn car_vpic_models(
    app: crate::AppHandle,
    make: String,
    year: Option<u16>,
) -> Result<crate::car_vpic::VpicList, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_vpic::models(&app_data.join("car-vpic"), &make, year).await
}

/// A car's profile as the local model read it, from disk — no model turn.
///
/// Every read is local, so a list of thirty cars costs thirty file reads and no
/// model load at all. `None` is "nothing has read this one yet", which the page
/// draws as a button rather than an error.
#[tauri::command]
pub fn car_analysis_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<Option<crate::car_analysis::CarAnalysis>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_analysis::stored(&app_data, &vin))
}

/// Ask the local model about ONE stored car: what it is, whether the asking
/// price is fair and how it is likely to hold up.
///
/// The profile is built from the facts this machine already holds (the free VIN
/// decode, the listing's own history, the Carfax record) and spends NO Auto.dev
/// lookup, so this can be pressed as often as the box can answer.
#[tauri::command]
pub async fn car_analysis_run(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_analysis::CarAnalysis, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let row = state.store.car_watch_listing_by_vin(&vin)?.ok_or_else(|| {
        format!("no watched car has the VIN {vin} — run its watch first")
    })?;
    let listing: crate::car_shopper::CarListing = serde_json::from_str(&row.payload)
        .map_err(|e| format!("that car's stored listing could not be read: {e}"))?;
    let store = state.store.clone();
    let _ = store;
    crate::car_analysis::analyse(&app_data, &listing).await
}

/// One car's original factory window sticker (the Monroney label).
///
/// windowsticker.org serves the manufacturer's own PDF; the shell asks once per
/// VIN and keeps the file on this machine, plus the record of what was said —
/// "no factory label" is a normal answer for the makes that do not publish one.
/// Nothing here spends an Auto.dev lookup.
#[tauri::command]
pub async fn car_sticker_fetch(
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_sticker::Sticker, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_sticker::lookup(&app_data, &vin).await
}

/// What this machine already read about one car's PAID vehicle history — no
/// lookup, so a row draws it offline.
#[tauri::command]
pub fn car_history_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<Option<crate::car_history::History>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_history::stored(&app_data, &vin))
}

/// Buy ONE vehicle-history record for a stored car.
///
/// This is the only lookup in the car shopper that costs money and is not
/// Auto.dev's (an NMVTIS report is about a dollar). It refuses with a sentence
/// when no key is set, and the answer — the record OR the refusal — is stored,
/// so the same car is never bought twice. `THEDOREY_CAR_HISTORY` is not a
/// switch: the key's presence is.
#[tauri::command]
pub async fn car_history_fetch(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_history::History, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_history::fetch(&app_data, &state.store, &vin).await
}

/// Whether a vehicle-history key is set, what it buys and what it costs —
/// never the key itself.
#[tauri::command]
pub fn car_history_key_get(
    state: tauri::State<'_, AppState>,
) -> Result<crate::car_history::KeyStatus, String> {
    Ok(crate::car_history::key_status(&state.store))
}

/// Save (or clear) the paid vehicle-history key. An empty value clears it
/// rather than storing a blank one, exactly as the Auto.dev key does.
#[tauri::command]
pub fn car_history_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    match key
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        Some(clean) => {
            state.store.pref_set(crate::car_history::KEY_PREF, &clean)?;
            Ok(true)
        }
        None => {
            state.store.pref_set(crate::car_history::KEY_PREF, "")?;
            Ok(false)
        }
    }
}

/// The seller's own picture, as this machine holds it — no request.
#[tauri::command]
pub fn car_photo_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<Option<crate::car_photos::CarPhoto>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_photos::stored(&app_data, &vin))
}

/// Keep this car's listing picture. Free: the URL arrived with the search that
/// stored the car, so this spends no Auto.dev lookup — and only an https URL
/// that really returns an image is kept.
#[tauri::command]
pub async fn car_photo_fetch(
    app: crate::AppHandle,
    vin: String,
    url: String,
) -> Result<crate::car_photos::CarPhoto, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_photos::fetch(&app_data, &vin, &url).await
}

/// The seller's picture as a data URL (the bytes). The gateway's asset route
/// refuses an app-data path, so a thumbnail cannot be an `asset://`/`/__lan/`
/// URL — the page asks the shell for the image itself.
#[tauri::command]
pub fn car_photo_data(app: crate::AppHandle, vin: String) -> Result<Option<String>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_photos::data_url(&app_data, &vin))
}

/// Every picture a listing carries, kept — not only the one it chose for the
/// grid. The gallery is where the other side, the interior and the dash are,
/// and a vision turn can only judge what it is given. One 404 does not stop the
/// rest; only an https URL from the listing is ever followed.
#[tauri::command]
pub async fn car_photo_fetch_all(
    app: crate::AppHandle,
    vin: String,
    urls: Vec<String>,
) -> Result<Vec<crate::car_photos::CarPhoto>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_photos::fetch_all(&app_data, &vin, &urls).await
}

/// Keep the picture of EVERY stored car, with no model turn: one press, a
/// background thread, and `car_photos_progress` while it runs.
///
/// This is the sibling of `car_vision_backfill` and exists because the two costs
/// are different: a picture is free bandwidth (the URL came back with the search
/// that stored the car), while a vision read is a model turn per car. A person
/// asking why a column is empty needs the first, not the second. The press
/// answers at once with the size of the job, because a command that blocked for
/// a hundred CDN fetches would look like a hang.
#[tauri::command]
pub fn car_photos_backfill(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::car_photos::Progress, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    if crate::car_photos::progress().running {
        return Ok(crate::car_photos::progress());
    }
    let total = crate::car_photos::pending(&store, &app_data)?;
    let first = crate::car_photos::begin(total);
    if !first.running {
        return Ok(first);
    }
    let worker_data = app_data.clone();
    std::thread::spawn(move || {
        if let Err(error) = crate::car_photos::drain(&store, &worker_data) {
            eprintln!("[car-photos] the picture sweep stopped: {error}");
        }
        // Whatever ended it: a page must not poll a sweep that is not running.
        crate::car_photos::stop();
    });
    Ok(first)
}

/// What a picture sweep is doing — no network, no store read.
#[tauri::command]
pub fn car_photos_progress() -> crate::car_photos::Progress {
    crate::car_photos::progress()
}

/// What this machine holds about one car: the documents a person attached or
/// imported, the factory label the shell fetched, and their TEXT.
///
/// The text is the point. A CARFAX report says the body style, engine and how
/// many owners the car really had; a window sticker says every factory option.
/// Neither is in a listing, and both are what `car_enrich` reads.
#[tauri::command]
pub fn car_docs_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_docs::CarDocs, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_docs::docs(&app_data, &vin))
}

/// File ONE document against a car.
///
/// The page reads the file itself (the File API works on a LAN tab and on the
/// desktop alike) and sends the bytes base64, so one code path serves both
/// shapes of the app — a shell-side file dialog would exist on only one.
#[tauri::command]
pub fn car_docs_attach(
    app: crate::AppHandle,
    vin: String,
    name: String,
    data: String,
) -> Result<crate::car_docs::CarDoc, String> {
    use base64::Engine as _;
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let payload = data
        .split_once("base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(data.as_str());
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| format!("that file's bytes could not be read: {e}"))?;
    crate::car_docs::attach(&app_data, &vin, &name, &bytes, "upload")
}

/// File a SET of dropped files, each under the VIN its own text or name names.
///
/// A folder of downloads is not one car — fifteen CARFAX reports name fifteen
/// VINs — so every file is filed by ITS own identity and `vin` is only the
/// fallback for a file that names none (a photo off a phone). One call rather
/// than one per file, because a folder drop is one gesture and each failure is
/// reported against its own file name.
#[tauri::command]
pub fn car_docs_attach_many(
    app: crate::AppHandle,
    vin: Option<String>,
    docs: Vec<serde_json::Value>,
) -> Result<crate::car_docs::CarImport, String> {
    use base64::Engine as _;
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if docs.is_empty() {
        return Err("no file was dropped".into());
    }
    let mut files: Vec<(String, Vec<u8>)> = Vec::with_capacity(docs.len());
    for row in docs {
        let name = row
            .get("name")
            .and_then(|value| value.as_str())
            .unwrap_or("dropped file")
            .to_string();
        let data = row.get("data").and_then(|value| value.as_str()).unwrap_or("");
        let payload = data
            .split_once("base64,")
            .map(|(_, rest)| rest)
            .unwrap_or(data);
        match base64::engine::general_purpose::STANDARD.decode(payload.trim()) {
            Ok(bytes) => files.push((name, bytes)),
            Err(error) => {
                return Err(format!("{name}: its bytes could not be read: {error}"))
            }
        }
    }
    Ok(crate::car_docs::file_batch(&app_data, &files, vin.as_deref()))
}

/// Read a folder and file every document in it under the VIN its own text (or
/// its name) names. Fifteen CARFAX reports in a Downloads folder should not
/// have to be uploaded one at a time; a file that names no VIN is skipped with
/// the reason rather than dropped onto a guessed car.
#[tauri::command]
pub fn car_docs_import(
    app: crate::AppHandle,
    dir: String,
) -> Result<crate::car_docs::CarImport, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_docs::import_folder(&app_data, &dir)
}

/// Forget one attached document (the factory label is not in this index).
#[tauri::command]
pub fn car_docs_delete(
    app: crate::AppHandle,
    vin: String,
    id: String,
) -> Result<bool, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::car_docs::delete(&app_data, &vin, &id)
}

/// What the extra evidence already established for this car — no model turn.
#[tauri::command]
pub fn car_enrich_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<Option<crate::car_enrich::CarDerived>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_enrich::stored(&app_data, &vin))
}

/// What the extra evidence established for SEVERAL cars at once.
///
/// The watch table draws a column per derived fact, and one read per row is one
/// round trip per row; `None` at a position is a car nothing has read yet.
#[tauri::command]
pub fn car_enrich_get_many(
    app: crate::AppHandle,
    vins: Vec<String>,
) -> Result<Vec<Option<crate::car_enrich::CarDerived>>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_enrich::get_many(&app_data, &vins))
}

/// Is a read of this car's evidence running right now? A model turn over a
/// 13 000-character report is minutes on a CPU box, and the page asks this
/// instead of leaving a button spinning for ever.
#[tauri::command]
pub fn car_enrich_running(vin: String) -> bool {
    crate::car_enrich::running(&vin)
}

/// Read EVERYTHING this machine holds about one car — every attached document's
/// text, the window sticker's text and up to four kept pictures — and write down
/// the facts the listing does not carry: body style, size class, cab, engine,
/// drivetrain and the equipment (adaptive cruise, leather, CarPlay…), each with
/// the source it came from.
///
/// A model turn, so it runs on a blocking thread; the page polls
/// `car_enrich_running` and then reads `car_enrich_get`.
#[tauri::command]
pub async fn car_enrich_run(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_enrich::CarDerived, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    let key = vin.trim().to_ascii_uppercase();
    crate::car_enrich::begin(&key);
    let worker = key.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let row = store
            .car_watch_listing_by_vin(&worker)?
            .ok_or_else(|| format!("{worker} is not a car this machine has stored"))?;
        let listing: crate::car_shopper::CarListing = serde_json::from_str(&row.payload)
            .map_err(|e| format!("{worker} has an unreadable stored listing: {e}"))?;
        crate::car_enrich::analyse(&app_data, &listing)
    })
    .await
    .map_err(|e| format!("the evidence read failed: {e}"));
    crate::car_enrich::end(&key);
    out?
}

/// What the vision model read from this car's picture — no model turn.
#[tauri::command]
pub fn car_vision_get(
    app: crate::AppHandle,
    vin: String,
) -> Result<Option<crate::car_vision::CarVision>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::car_vision::stored(&app_data, &vin))
}

/// Ask the vision model what the seller's picture shows. One turn, one photo:
/// condition and visible damage, never a price and never reliability.
#[tauri::command]
pub async fn car_vision_run(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vin: String,
) -> Result<crate::car_vision::CarVision, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let row = store
            .car_watch_listing_by_vin(&vin.trim().to_ascii_uppercase())?
            .ok_or_else(|| format!("{vin} is not a car this machine has stored"))?;
        let listing: crate::car_shopper::CarListing = serde_json::from_str(&row.payload)
            .map_err(|e| format!("{vin} has an unreadable stored listing: {e}"))?;
        crate::car_vision::analyse(&app_data, &listing)
    })
    .await
    .map_err(|e| format!("the vision task failed: {e}"))?
}

/// Keep AND read the picture of every stored car: one press, a background
/// thread, and `car_vision_progress` while it runs.
///
/// The press answers at once with the size of the job, because the drain is
/// minutes of vision turns on a CPU box — a command that blocked for that would
/// look like a hang, and a button with no progress reads as broken. `pending`
/// is counted before the thread starts, so the first poll already knows.
#[tauri::command]
pub fn car_vision_backfill(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
) -> Result<crate::car_vision::Progress, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    if crate::car_vision::progress().running {
        return Ok(crate::car_vision::progress());
    }
    let total = crate::car_vision::pending(&store, &app_data)? as u32;
    let first = crate::car_vision::begin(total);
    if !first.running {
        return Ok(first);
    }
    let worker_app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = crate::car_vision::drain(&store, &app_data, &worker_app) {
            eprintln!("[car-vision] the whole-list read stopped: {error}");
        }
        // Whatever ended it, the page must stop polling a job that is not
        // running: a drain that died on a model call is not still reading.
        crate::car_vision::stop();
    });
    Ok(first)
}

/// What a whole-list read is doing — no model turn, no store read.
#[tauri::command]
pub fn car_vision_progress() -> crate::car_vision::Progress {
    crate::car_vision::progress()
}

/// Compare two or three stored cars with the local model. The SET is the
/// person's: a pick outside it is dropped rather than recommended.
#[tauri::command]
pub async fn car_compare(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    vins: Vec<String>,
) -> Result<crate::car_compare::Comparison, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::car_compare::compare_vins(&store, &app_data, &vins)
    })
    .await
    .map_err(|e| format!("the comparison task failed: {e}"))?
}

/// Mail on this box: whether neomutt is installed and pointed at Gmail, and
/// whether the app-password file is there and private. READ-ONLY — the app has
/// no mail client on purpose (no keychain, so an in-app reader would mean a
/// plaintext password in the database), so this answers "is the box's own mail
/// set up?" without opening a mailbox or reading a secret.
#[tauri::command]
pub fn mail_status() -> crate::mail_status::MailStatus {
    crate::mail_status::status()
}

const VOICE_LOG_FILE: &str = "voice-log.json";

/// One line per spoken turn in `<app-data>/voice-log.json`, plus a journal line.
///
/// The assistant kept no record of what it heard or answered, so "review the
/// voice logs" had nothing to review (bench 2026-11-12: zero voice lines in ten
/// days of journal) and a bad answer could not be studied afterwards. The file
/// is bounded (`VOICE_LOG_MAX`, newest first) and written through a temp file
/// like the other records here; the journal line is the cheap half, so
/// `journalctl | grep '\[voice\]'` is a review with nothing to copy around.
fn record_voice_turn(
    app: &crate::AppHandle,
    heard: &str,
    route: Option<&str>,
    plan: Result<&crate::ollama::VoicePlan, &str>,
    elapsed: std::time::Duration,
) {
    let elapsed_ms = elapsed.as_millis().min(i64::MAX as u128) as i64;
    let entry = crate::ollama::voice_log_entry(heard, route, plan, elapsed_ms);
    let did = entry["tools"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|call| call["tool"].as_str())
                .collect::<Vec<_>>()
                .join("+")
        })
        .unwrap_or_default();
    let outcome = if !did.is_empty() {
        did
    } else {
        entry["error"]
            .as_str()
            .unwrap_or("no action")
            .to_string()
    };
    eprintln!(
        "[voice] heard={:?} on {} -> {} in {}ms",
        heard.trim(),
        route.unwrap_or("/"),
        outcome,
        elapsed_ms
    );
    let Ok(dir) = tauri::Manager::path(app).app_data_dir() else {
        return;
    };
    let path = dir.join(VOICE_LOG_FILE);
    let existing: Vec<serde_json::Value> = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let entries = crate::ollama::voice_log_ring(existing, entry);
    let tmp = path.with_extension("json.tmp");
    if let Ok(text) = serde_json::to_vec_pretty(&entries) {
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

/// Is a local Ollama reachable, and is the configured model pulled?
#[tauri::command]
pub async fn ollama_status() -> Result<crate::ollama::OllamaStatus, String> {
    tauri::async_runtime::spawn_blocking(crate::ollama::status)
        .await
        .map_err(|e| format!("ollama task failed: {e}"))
}

/// The last few Ollama model loads that failed, newest first — read from
/// Ollama's own server log so the About drawer answers "why did the AI stop
/// working" without anyone hunting `server.log` by hand. Empty (never an
/// error) when the log isn't there: systemd installs journal it, remote
/// Ollama has no local log.
#[tauri::command]
pub fn ollama_crash_log() -> Vec<crate::ollama::OllamaCrash> {
    crate::ollama::crash_log()
}

/// Which model each AI task would use on THIS machine, and why — hardware
/// probe plus Ollama's own metadata (`capabilities`, parameter size,
/// quantization, KV geometry) over installed models AND registry candidates.
/// A pick flagged `installed: false` needs a download; About offers it, and
/// `ollama_fit::ensure_task_model` starts one in the background when a task
/// has no installed model. Nothing changes the app-wide model without the
/// About picker (or THEDOREY_OLLAMA_MODEL). Read on demand (it calls
/// `nvidia-smi` and `/api/show` per model), never polled.
#[tauri::command]
pub async fn ollama_model_fit() -> Result<crate::ollama_fit::Report, String> {
    tauri::async_runtime::spawn_blocking(crate::ollama_fit::report)
        .await
        .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Read one spoken answer aloud with the OS synthesiser (SAPI / `say` /
/// speech-dispatcher + espeak). The Linux webview has no `speechSynthesis`,
/// so the voice assistant would otherwise be mute there. Returns as soon as
/// the engine starts — not when the sentence ends.
#[tauri::command]
pub async fn tts_speak(text: String, voice: Option<String>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::tts::speak(&text, voice.as_deref()).map(|_| true)
    })
    .await
    .map_err(|e| format!("tts task failed: {e}"))?
}

/// Stop the reading `tts_speak` started. `false` when nothing was speaking.
#[tauri::command]
pub async fn tts_stop() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(crate::tts::stop)
        .await
        .map_err(|e| format!("tts task failed: {e}"))
}

/// Installed synthesiser voices for the About page's voice picker. Empty when
/// the platform engine cannot list them (spd-say, headless), which hides the
/// picker instead of offering names that would not speak.
#[tauri::command]
pub async fn tts_voices() -> Result<Vec<crate::tts::TtsVoice>, String> {
    tauri::async_runtime::spawn_blocking(crate::tts::voices)
        .await
        .map_err(|e| format!("tts task failed: {e}"))
}

/// Summarize a finished radio recording from its whisper transcript text
/// (chunked map-reduce, so hours-long captures stay within the context).
#[tauri::command]
pub async fn ollama_summarize_recording(
    text: String,
    model: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::ollama::summarize_recording(&text, model.as_deref())
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Run an LLM task over live radio caption text: summary | classify |
/// keypoints | translate (arg = language) | ask (arg = question). The
/// frontend sends the transcript it already holds (internet and OTA alike).
#[tauri::command]
pub async fn ollama_transcript_task(
    kind: String,
    text: String,
    arg: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::ollama::transcript_task(&kind, &text, arg.as_deref(), model.as_deref())
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Answer a question about what is on the current page, using only the page
/// context the frontend sends (TV guide show, Coming up lineup, Gaming follows,
/// signal survey). Interactive budget, so a press never queues behind a
/// background pass.
#[tauri::command]
pub async fn ollama_ask_context(context: String, question: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::ollama::ask_context(&context, &question)
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Structured post-recording analysis over a whisper transcript:
/// `analysis` (topics + ads/music + timestamped moments), `keypoints`,
/// `ads`, or the legacy `summary`. Long transcripts are sampled and
/// map-reduced shell-side so a multi-hour capture stays bounded.
#[tauri::command]
pub async fn ollama_analyze_recording(
    kind: String,
    text: String,
    model: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::ollama::recording_task(&kind, &text, model.as_deref())
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Diagnose a failed capture: the shell gathers the evidence (the capture's
/// stderr tail, its real size on disk, whether it still exists), the local
/// model explains it. Works for library rows that produced no bytes and for
/// DVR rows that only carry an error string (no file path). The answer is
/// also persisted to `<capture>.diagnosis.json`, so the automatic post-mortem
/// and this button share one record.
#[tauri::command]
pub async fn ollama_diagnose_recording(
    input: crate::ollama::DiagnoseInput,
    model: Option<String>,
) -> Result<crate::ollama::FailureDiagnosis, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let record = crate::failure_analysis::diagnose_and_store(input, model.as_deref())?;
        Ok(crate::ollama::FailureDiagnosis {
            diagnosis: record.diagnosis,
            log_excerpt: record.log_excerpt,
            log_source: record.log_source,
        })
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// What the app can say about a failed capture RIGHT NOW, before (or instead
/// of) a post-mortem.
///
/// `diagnosis` is the stored `<capture>.diagnosis.json`; `cause` is the
/// signature table's own sentence for the row's error, and it needs no model.
/// The library shows the rules' answer immediately, so a capture the app
/// itself ended — whose whole explanation is "SIGKILL — no stderr at all" —
/// reads as "stopped from outside" instead of an unexplained crash while the
/// background pass is still queued behind a model.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingExplanation {
    pub diagnosis: Option<crate::failure_analysis::AutoDiagnosis>,
    pub cause: Option<String>,
    pub stopped_outside: bool,
}

/// The automatic post-mortem stored beside a recording, plus the rules' own
/// answer for the row's error (which needs no post-mortem to exist).
#[tauri::command]
pub fn recording_failure_diagnosis(
    file_path: String,
    error: Option<String>,
) -> Result<RecordingExplanation, String> {
    let path = recording_path(&file_path)?;
    let stored = crate::failure_analysis::load(&path);
    // The row's error is the freshest evidence; a stored record carries the one
    // it was written with, so a legacy record can still be classified.
    let text = error
        .as_deref()
        .or_else(|| stored.as_ref().and_then(|d| d.error.as_deref()));
    Ok(RecordingExplanation {
        cause: crate::failure_analysis::known_cause_sentence(text),
        stopped_outside: crate::failure_analysis::stopped_from_outside(text),
        diagnosis: stored,
    })
}

// ---------------------------------------------------------------------------
// Ollama model choice + registry downloads (About screen)
// ---------------------------------------------------------------------------

/// The app-wide model in force and where it came from. `preferred` is the
/// About-screen choice (null = env/default); `routing` is what each TASK will
/// actually use, which can differ (image model for thumbnails, embedding model
/// for search, best fitting prose model when nothing is pinned).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub model: String,
    pub preferred: Option<String>,
    pub routing: Vec<crate::ollama::TaskRouting>,
}

#[tauri::command]
pub fn ollama_model_get() -> ModelChoice {
    ModelChoice {
        model: crate::ollama::default_model(),
        preferred: crate::ollama::preferred_model(),
        routing: crate::ollama::routing(),
    }
}

/// Pick the app-wide model from the About screen. Persisted per app (prefs key
/// `ollama_model`) so every future launch keeps it; empty clears the choice,
/// falling back to THEDOREY_OLLAMA_MODEL / the built-in default.
#[tauri::command]
pub async fn ollama_model_set(
    state: tauri::State<'_, AppState>,
    model: Option<String>,
) -> Result<ModelChoice, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let value = model.as_deref().map(str::trim).filter(|m| !m.is_empty());
        store.pref_set("ollama_model", value.unwrap_or(""))?;
        crate::ollama::set_preferred_model(value);
        Ok(ModelChoice {
            model: crate::ollama::default_model(),
            preferred: crate::ollama::preferred_model(),
            routing: crate::ollama::routing(),
        })
    })
    .await
    .map_err(|e| format!("ollama model task failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Ollama host (About screen)
// ---------------------------------------------------------------------------

/// Where Ollama requests go. `url` is what is in force NOW (About choice,
/// else THEDOREY_OLLAMA_URL, else 127.0.0.1); `preferred` is only the About
/// choice, so the UI can show whether a value was chosen here and offer Reset.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaEndpoint {
    pub url: String,
    pub preferred: Option<String>,
    pub env_url: Option<String>,
    pub default_url: String,
}

fn ollama_endpoint() -> OllamaEndpoint {
    OllamaEndpoint {
        url: crate::ollama::base_url(),
        preferred: crate::ollama::preferred_base_url(),
        env_url: crate::ollama::env_base_url(),
        default_url: crate::ollama::default_base_url().to_string(),
    }
}

#[tauri::command]
pub fn ollama_url_get() -> OllamaEndpoint {
    ollama_endpoint()
}

/// Point every AI call at another Ollama server ("Ollama host" in About).
/// Persisted per app (prefs key `ollama_host`) so a headless box can keep
/// using the desktop's GPU across restarts; null/empty clears the choice.
/// The fit report is dropped because a different server has different models.
#[tauri::command]
pub async fn ollama_url_set(
    state: tauri::State<'_, AppState>,
    url: Option<String>,
) -> Result<OllamaEndpoint, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let saved = crate::ollama::set_base_url(url.as_deref())?;
        store.pref_set("ollama_host", saved.as_deref().unwrap_or(""))?;
        crate::ollama_fit::invalidate_cache();
        Ok(ollama_endpoint())
    })
    .await
    .map_err(|e| format!("ollama host task failed: {e}"))?
}

/// This box is deliberately another machine's AI host (About's checkbox).
pub(crate) const OLLAMA_SHARED_HOST_PREF: &str = "ollama_shared_host";

/// Who else is using this machine's Ollama (`OLLAMA_HOST=0.0.0.0`).
///
/// Ollama answers one request per model by default, so a device on the LAN
/// streaming turns to this server makes the app's own analyses wait — the GPU
/// reads busy while the index does not grow. `shared: Some(true)` records that
/// this box IS meant to be an AI host (what About's checkbox writes), which
/// turns the warning into a statement.
#[tauri::command]
pub async fn ollama_lan_status(
    state: tauri::State<'_, AppState>,
    shared: Option<bool>,
) -> Result<crate::ollama_lan::LanExposure, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(on) = shared {
            store.pref_set(OLLAMA_SHARED_HOST_PREF, if on { "1" } else { "0" })?;
        }
        let on = store
            .pref_get(OLLAMA_SHARED_HOST_PREF)?
            .map(|value| value.trim() == "1")
            .unwrap_or(false);
        Ok(crate::ollama_lan::exposure(&crate::ollama::base_url(), on))
    })
    .await
    .map_err(|e| format!("ollama lan task failed: {e}"))?
}

/// A second Ollama used when the primary does not answer at all.
///
/// Persisted (prefs key `ollama_host_fallback`) so a headless box keeps its
/// spare across restarts, and validated with the same rules as the primary: a
/// bare `host:11434` gets `http://`, a pasted `/api` is dropped.
#[tauri::command]
pub fn ollama_fallback_set(
    state: tauri::State<'_, AppState>,
    url: Option<String>,
) -> Result<Option<String>, String> {
    let clean = crate::ollama::set_fallback_url(url.as_deref())?;
    state
        .store
        .pref_set(OLLAMA_FALLBACK_HOST_PREF, clean.as_deref().unwrap_or(""))?;
    Ok(clean)
}

/// The fallback host in force right now (null when none is set).
#[tauri::command]
pub fn ollama_fallback_get() -> Option<String> {
    crate::ollama::fallback_url()
}

/// Prefs key for About's fallback Ollama host.
pub(crate) const OLLAMA_FALLBACK_HOST_PREF: &str = "ollama_host_fallback";

/// Persisted per-task model pins (About's routing rows), one JSON object.
const OLLAMA_TASK_PINS_PREF: &str = "ollama_task_models";

/// The pins stored for this install (empty when none were ever set).
pub(crate) fn stored_task_pins(
    store: &crate::store::Store,
) -> std::collections::BTreeMap<String, String> {
    store
        .pref_get(OLLAMA_TASK_PINS_PREF)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Pin ONE task to a model (About's per-row picker), leaving every other task
/// alone. An empty `model` clears the pin, so that task follows the app-wide
/// choice again. Persisted, so a restart keeps the split.
#[tauri::command]
pub async fn ollama_task_model_set(
    state: tauri::State<'_, AppState>,
    task: String,
    model: Option<String>,
) -> Result<ModelChoice, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let task = task.trim().to_string();
        if !crate::ollama_fit::tasks()
            .iter()
            .any(|(name, _)| *name == task)
        {
            return Err(format!("unknown AI task: {task}"));
        }
        let value = model.as_deref().map(str::trim).filter(|m| !m.is_empty());
        crate::ollama::set_task_pin(&task, value);

        let mut pins = stored_task_pins(&store);
        match value {
            Some(model) => {
                pins.insert(task, model.to_string());
            }
            None => {
                pins.remove(&task);
            }
        }
        let raw = serde_json::to_string(&pins).map_err(|e| format!("encode task pins: {e}"))?;
        store.pref_set(OLLAMA_TASK_PINS_PREF, &raw)?;

        Ok(ModelChoice {
            model: crate::ollama::default_model(),
            preferred: crate::ollama::preferred_model(),
            routing: crate::ollama::routing(),
        })
    })
    .await
    .map_err(|e| format!("ollama task model task failed: {e}"))?
}

/// The four text jobs About offers ONE model choice for: live captions,
/// recording summaries, podcast chapters and MCP tool chat.
const TEXT_TASKS: [&str; 4] = ["live", "analysis", "chapters", "tools"];

/// Collapse a legacy per-job text pin set to the one choice About can express.
///
/// Pins for four text jobs were four pickers, and every split between them is
/// another whole model load. All four naming the SAME model IS that one
/// choice, so it stays; pins that disagree, or that cover only some of the
/// jobs, are not a choice the page can show any more — they are dropped so all
/// four follow the app-wide model again. Jobs outside the group are untouched.
/// Returns the map to keep and how many pins it dropped.
fn collapse_text_pins(
    pins: &std::collections::BTreeMap<String, String>,
) -> (std::collections::BTreeMap<String, String>, usize) {
    let named: Vec<&String> = TEXT_TASKS.iter().filter_map(|task| pins.get(*task)).collect();
    if named.is_empty() {
        return (pins.clone(), 0);
    }
    let agreed = named.len() == TEXT_TASKS.len() && named.iter().all(|model| *model == named[0]);
    if agreed {
        return (pins.clone(), 0);
    }
    let mut next = pins.clone();
    for task in TEXT_TASKS {
        next.remove(task);
    }
    (next, named.len())
}

/// Apply that once at startup and answer the pins to restore, so no box keeps
/// a hidden text split after the panel became one selection.
pub(crate) fn take_stored_task_pins(
    store: &crate::store::Store,
) -> std::collections::BTreeMap<String, String> {
    let pins = stored_task_pins(store);
    let (next, dropped) = collapse_text_pins(&pins);
    if dropped == 0 {
        return pins;
    }
    let raw = match serde_json::to_string(&next) {
        Ok(raw) => raw,
        Err(e) => {
            eprintln!("[ollama] could not encode the task pins: {e}");
            return pins;
        }
    };
    if let Err(e) = store.pref_set(OLLAMA_TASK_PINS_PREF, &raw) {
        eprintln!("[ollama] could not collapse {dropped} legacy text model pin(s): {e}");
        return pins;
    }
    eprintln!(
        "[ollama] collapsed {dropped} legacy per-job text model pin(s) — live captions, \
         summaries, chapters and tool chat share one model choice now"
    );
    next
}

/// What "use one model for every job" did: the routing afterwards, plus the
/// jobs that still need a model of their own because this one cannot do them.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUnify {
    pub choice: ModelChoice,
    pub separators: Vec<String>,
}

/// Make ONE model serve every job it can: set it app-wide AND clear every
/// per-task pin.
///
/// A pin is sticky and invisible in the picker, so "chapters on the big model"
/// outlives choosing something else globally — and every surviving split is
/// another llama-server load that evicts the model the next turn needs (bench
/// 2026-11-04: three loads in 41 s on a 7.9 GiB card, one of them 433 s, while
/// the entity index sat at two sources). The jobs the model genuinely cannot do
/// keep their own and are named back, so About can say what will still switch.
#[tauri::command]
pub async fn ollama_model_unify(
    state: tauri::State<'_, AppState>,
    model: String,
) -> Result<ModelUnify, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let value = model.trim().to_string();
        if value.is_empty() {
            return Err("no model to use for every task".into());
        }
        store.pref_set("ollama_model", &value)?;
        crate::ollama::set_preferred_model(Some(&value));
        crate::ollama::set_task_pins(std::collections::BTreeMap::new());
        store.pref_set(OLLAMA_TASK_PINS_PREF, "{}")?;
        let choice = ModelChoice {
            model: crate::ollama::default_model(),
            preferred: crate::ollama::preferred_model(),
            routing: crate::ollama::routing(),
        };
        let separators = crate::ollama::tasks_outside(&choice.routing, &value);
        Ok(ModelUnify { choice, separators })
    })
    .await
    .map_err(|e| format!("ollama unify task failed: {e}"))?
}

/// Download one model from the Ollama registry (About's Download button).
/// Blocks until the pull finishes, so the caller's busy state is truthful.
#[tauri::command]
pub async fn ollama_pull_model(model: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::ollama::pull_model(&model))
        .await
        .map_err(|e| format!("ollama pull task failed: {e}"))?
}

/// Models downloading right now (background pulls started by a task that had
/// no installed model). Polled by About while its drawer is open.
#[tauri::command]
pub fn ollama_pulling() -> Vec<String> {
    crate::ollama::pulling()
}

// ---------------------------------------------------------------------------
// MCP host (local stdio servers → Ollama tool calls)
// ---------------------------------------------------------------------------

fn mcp_config_dir(app: &crate::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {e}"))
}

/// Configured MCP servers (About → MCP tools). Config lives in
/// `<app-data>/mcp-servers.json`; a missing file is an empty list.
#[tauri::command(async)]
pub async fn mcp_servers_load(
    app: crate::AppHandle,
) -> Result<Vec<crate::mcp::McpServerConfig>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = mcp_config_dir(&app)?;
        crate::mcp::load_servers(&dir)
    })
    .await
    .map_err(|e| format!("mcp config task failed: {e}"))?
}

/// Persist the server list after validating ids/commands. Saving does not
/// start anything; a server contributes tools only when enabled AND its
/// allowlist names them (or is "*").
#[tauri::command(async)]
pub async fn mcp_servers_save(
    app: crate::AppHandle,
    servers: Vec<crate::mcp::McpServerConfig>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = mcp_config_dir(&app)?;
        crate::mcp::save_servers(&dir, &servers)?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("mcp config task failed: {e}"))?
}

/// Config for the app's OWN MCP server — the "Add TheDorey tools" button in
/// About → MCP tools. The command is this running binary re-entered with
/// `--mcp-server`, so the guide/recording tools need no extra install and no
/// runtime (no Node). The allowlist is exactly `mcp_server::TOOL_NAMES`, so a
/// tool added to the server is granted the next time this button is pressed —
/// an existing entry on disk keeps its own (possibly trimmed) allowlist until
/// then, which is why About offers to refresh it.
#[tauri::command]
pub fn mcp_builtin_server(app: crate::AppHandle) -> Result<crate::mcp::McpServerConfig, String> {
    let exe =
        std::env::current_exe().map_err(|e| format!("cannot resolve this app's binary: {e}"))?;
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {e}"))?;
    let db = app_data.join("thedorey.db");
    let recordings = current_recording_dir(&app);
    Ok(crate::mcp::McpServerConfig {
        id: "thedorey".into(),
        name: "TheDorey guide & library".into(),
        enabled: true,
        command: exe.to_string_lossy().into_owned(),
        args: vec![
            crate::mcp_server::FLAG.into(),
            // The child is a separate process with no webview, so it drives the
            // running app through this machine's own loopback gateway.
            "--app-url".into(),
            app_gateway_url(),
            "--db".into(),
            db.to_string_lossy().into_owned(),
            "--recordings".into(),
            recordings.to_string_lossy().into_owned(),
            "--app-data".into(),
            app_data.to_string_lossy().into_owned(),
        ],
        env: Default::default(),
        allowed_tools: crate::mcp_server::TOOL_NAMES
            .iter()
            .map(|name| name.to_string())
            .collect(),
    })
}

/// Start one server, complete the MCP handshake, list its tools, and stop
/// it. The UI uses this before the user picks an allowlist; the child's
/// command is exactly what the form shows (no shell interpretation).
#[tauri::command]
pub async fn mcp_server_discover(
    config: crate::mcp::McpServerConfig,
) -> Result<crate::mcp::McpDiscovery, String> {
    crate::mcp::discover(&config).await
}

/// Ask the local model a question with MCP tools attached. Every enabled
/// server with an allowlist is spawned for the duration of the call; tools
/// are namespaced per server, results are capped, and the loop stops on an
/// answer or after `maxSteps` turns. One broken server is reported in
/// `serverErrors` instead of failing the whole chat.
#[tauri::command]
pub async fn ollama_mcp_chat(
    app: crate::AppHandle,
    question: String,
    model: Option<String>,
    max_steps: Option<usize>,
) -> Result<crate::mcp::McpChatResult, String> {
    let dir = mcp_config_dir(&app)?;
    let servers = crate::mcp::load_servers(&dir)?;
    crate::mcp::chat_with_servers(
        servers,
        &question,
        model,
        max_steps.unwrap_or(crate::mcp::DEFAULT_MAX_STEPS),
    )
    .await
}

// ---------------------------------------------------------------------------
// AI catalogue metadata (persisted sidecar next to the capture)
// ---------------------------------------------------------------------------

/// Sidecar name for a recording's AI metadata: `<capture>.ai.json`, the
/// same "append to the media path" shape as `<capture>.sd.json`, so a
/// recording and its derived metadata can never drift apart.
pub(crate) fn ai_meta_sidecar(media: &std::path::Path) -> PathBuf {
    PathBuf::from(format!("{}.ai.json", media.display()))
}

/// Persist a capture's AI document, KEEPING the summary/analysis that the
/// automatic pipeline already wrote when this one does not carry them.
///
/// Two writers share `<capture>.ai.json`: the metadata prompt (tags, topics,
/// people, ads) and the pipeline (long summary + analysis). Without the merge
/// a re-tag would silently drop the summary the library is displaying.
pub(crate) fn write_ai_meta(
    media: &std::path::Path,
    mut doc: crate::ollama::RecordingAiMeta,
) -> Result<crate::ollama::RecordingAiMeta, String> {
    if let Some(previous) = read_ai_meta(media) {
        if doc.transcript_summary.is_none() {
            doc.transcript_summary = previous.transcript_summary;
        }
        if doc.analysis.is_none() {
            doc.analysis = previous.analysis;
        }
    }
    std::fs::write(
        ai_meta_sidecar(media),
        serde_json::to_vec_pretty(&doc).map_err(|e| format!("ai meta serialize failed: {e}"))?,
    )
    .map_err(|e| format!("ai meta write failed: {e}"))?;
    Ok(doc)
}

/// An absolute, `..`-free recording path. Existence is checked separately:
/// loading metadata for a deleted row is legitimate (the sidecar may still
/// be there), generating it for one is not.
fn recording_path(file_path: &str) -> Result<PathBuf, String> {
    let cleaned = file_path.trim();
    if cleaned.is_empty() {
        return Err("empty recording path".into());
    }
    let path = PathBuf::from(cleaned);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("recording path must be absolute: {cleaned}"));
    }
    Ok(path)
}

fn require_recording(file_path: &str) -> Result<PathBuf, String> {
    let path = recording_path(file_path)?;
    if !path.is_file() {
        return Err(format!("recording missing at {}", path.display()));
    }
    Ok(path)
}

/// Result of the metadata command: the parsed document plus where it was
/// persisted, and whether this call reused the sidecar (no model run).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingAiMetaResult {
    pub meta: crate::ollama::RecordingAiMeta,
    pub sidecar_path: String,
    pub cached: bool,
}

/// Read a recording's persisted AI metadata, if any. Corrupt sidecars read
/// as absent (a regenerate overwrites them), matching the SD loader.
#[tauri::command(async)]
pub async fn recording_ai_meta_load(
    file_path: String,
) -> Result<Option<crate::ollama::RecordingAiMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let media = recording_path(&file_path)?;
        match std::fs::read_to_string(ai_meta_sidecar(&media)) {
            Ok(raw) => Ok(serde_json::from_str::<crate::ollama::RecordingAiMeta>(&raw).ok()),
            Err(_) => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("ai meta load task failed: {e}"))?
}

/// One "more like this" hit: a sibling capture in the recordings library
/// whose AI metadata is closest to the target's.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarRecording {
    pub file_path: String,
    pub file_name: String,
    pub title: String,
    pub score: f32,
    pub facets: Vec<String>,
}

/// Stable, deterministic ranking: score descending, ties by candidate order
/// (filesystem listing order is sorted by the caller).
fn rank_similar(scores: &[f32], limit: usize) -> Vec<(usize, f32)> {
    let mut ranked: Vec<(usize, f32)> = scores.iter().copied().enumerate().collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    ranked.truncate(limit);
    ranked
}

/// The text embedded for similarity: the model's own title/summary/topics/
/// tags/people/places, falling back to the filename when a capture has no
/// sidecar yet (untagged captures can still match on spoken content names).
fn similar_text(meta: Option<&crate::ollama::RecordingAiMeta>, stem: &str) -> String {
    let fallback = || stem.replace(['_', '-'], " ");
    let Some(meta) = meta else {
        return fallback();
    };
    let mut parts: Vec<String> = Vec::new();
    for value in meta.title.iter().chain(meta.summary.iter()) {
        parts.push(value.clone());
    }
    for list in [
        &meta.topics,
        &meta.tags,
        &meta.people,
        &meta.places,
        &meta.organizations,
    ] {
        parts.extend(list.iter().cloned());
    }
    let text = parts.join(". ");
    if text.trim().is_empty() {
        fallback()
    } else {
        text
    }
}

pub(crate) fn read_ai_meta(media: &std::path::Path) -> Option<crate::ollama::RecordingAiMeta> {
    let raw = std::fs::read_to_string(ai_meta_sidecar(media)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Core of "more like this", with the embedder injected so the ranking can
/// be exercised without a running Ollama (same pattern as semantic search).
fn similarity_in<F>(
    dir: &std::path::Path,
    target: &std::path::Path,
    limit: usize,
    embed: F,
) -> Result<Vec<SimilarRecording>, String>
where
    F: Fn(&[String]) -> Result<Vec<Vec<f32>>, String>,
{
    let target_stem = target
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let target_text = similar_text(read_ai_meta(target).as_ref(), &target_stem);

    let mut candidates: Vec<(std::path::PathBuf, String, crate::ollama::RecordingAiMeta)> =
        Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let mut sidecars: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".ai.json"))
                .unwrap_or(false)
        })
        .collect();
    sidecars.sort();
    for sidecar in sidecars {
        let Some(media_name) = sidecar
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".ai.json"))
        else {
            continue;
        };
        let media = dir.join(media_name);
        if !media.is_file() || media == target {
            continue;
        }
        let Some(meta) = read_ai_meta(&media) else {
            continue; // corrupt sidecar — regenerate, don't rank garbage
        };
        candidates.push((media, media_name.to_string(), meta));
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let mut texts = Vec::with_capacity(candidates.len() + 1);
    texts.push(target_text);
    for (_, name, meta) in &candidates {
        let stem = std::path::Path::new(name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| name.clone());
        texts.push(similar_text(Some(meta), &stem));
    }
    let vectors = embed(&texts)?;
    if vectors.len() != texts.len() {
        return Err("embedding count mismatch".into());
    }
    let scores: Vec<f32> = vectors
        .iter()
        .skip(1)
        .map(|v| crate::ollama::cosine(&vectors[0], v))
        .collect();
    let limit = limit.min(candidates.len());
    Ok(rank_similar(&scores, limit)
        .into_iter()
        .map(|(index, score)| {
            let (path, file_name, meta) = &candidates[index];
            SimilarRecording {
                file_path: path.display().to_string(),
                file_name: file_name.clone(),
                title: meta
                    .title
                    .clone()
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or_else(|| file_name.clone()),
                score,
                facets: meta.facets(),
            }
        })
        .collect())
}

/// "More like this" across the recordings library: embed the target's AI
/// metadata and rank sibling captures by cosine similarity. Only captures
/// with an AI sidecar are candidates (they are the ones with text to embed);
/// the target itself is excluded. Returns [] when nothing comparable exists.
#[tauri::command]
pub async fn recordings_similar(
    app: crate::AppHandle,
    file_path: String,
    limit: Option<usize>,
    model: Option<String>,
) -> Result<Vec<SimilarRecording>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = require_recording(&file_path)?;
        let dir = current_recording_dir(&app);
        let model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(crate::ollama::embed_model);
        let embedder = |texts: &[String]| embed_with_cache(texts, &model, crate::ollama::embed);
        similarity_in(&dir, &target, limit.unwrap_or(6).clamp(1, 20), embedder)
    })
    .await
    .map_err(|e| format!("similar recordings task failed: {e}"))?
}

/// Build (or reuse) catalogue metadata for one recording: topics, tags,
/// people/places/organizations, language, ads and music breaks. `text` is
/// the transcript the UI already holds; when absent the `<stem>.txt` whisper
/// sidecar beside the capture is used. Persisted to `<capture>.ai.json` so
/// reopening the library costs no model run.
#[tauri::command]
pub async fn ollama_recording_metadata(
    file_path: String,
    text: Option<String>,
    model: Option<String>,
    refresh: Option<bool>,
) -> Result<RecordingAiMetaResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let media = require_recording(&file_path)?;
        let sidecar = ai_meta_sidecar(&media);
        let sidecar_path = sidecar.display().to_string();
        if refresh != Some(true) {
            if let Ok(raw) = std::fs::read_to_string(&sidecar) {
                if let Ok(meta) = serde_json::from_str::<crate::ollama::RecordingAiMeta>(&raw) {
                    return Ok(RecordingAiMetaResult {
                        meta,
                        sidecar_path,
                        cached: true,
                    });
                }
            }
        }
        let provided = text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let transcript = match provided {
            Some(text) => text,
            None => std::fs::read_to_string(media.with_extension("txt")).map_err(|_| {
                "no transcript for this recording — transcribe it first (AI metadata reads \
only what was said)"
                    .to_string()
            })?,
        };
        let meta = crate::ollama::recording_metadata(&transcript, model.as_deref())?;
        let meta = write_ai_meta(&media, meta)?;
        Ok(RecordingAiMetaResult {
            meta,
            sidecar_path,
            cached: false,
        })
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Semantic transcript search (local embeddings)
// ---------------------------------------------------------------------------

/// How many whisper cues go into one embedded chunk, and how many chunks a
/// single capture contributes. Long captures are sampled evenly, so the
/// library cost stays bounded regardless of recording length.
const EMBED_CHUNK_LINES: usize = 6;
const EMBED_CHUNKS_PER_FILE: usize = 40;
const EMBED_MAX_FILES: usize = 200;
const EMBED_BATCH: usize = 32;
/// Cosine floor for a hit; below this the chunk shares no vocabulary and the
/// result is noise a user has to scroll past.
const EMBED_MIN_SCORE: f32 = 0.18;

/// One semantic hit: the recording, the best-matching chunk's cue time, the
/// chunk text, and the similarity score (0..1).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingSemanticHit {
    pub file_path: String,
    pub file_name: String,
    pub score: f32,
    pub ts: String,
    pub text: String,
}

/// `[MM:SS.mmm] body` → (cue, body); no cue → ("", line). Shared with the
/// substring search so both searches report the same timestamps.
fn split_transcript_cue(line: &str) -> (String, String) {
    match (line.find('['), line.find("] ")) {
        (Some(a), Some(b)) if a == 0 && b > a => {
            (line[1..b].to_string(), line[b + 2..].to_string())
        }
        _ => (String::new(), line.to_string()),
    }
}

struct TranscriptChunk {
    file_index: usize,
    ts: String,
    text: String,
}

/// Group a transcript into overlapping-free fixed-size chunks, keeping the
/// first cue time of each so a hit points at a playable moment.
fn transcript_chunks(text: &str) -> Vec<(String, String)> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let mut out = Vec::new();
    for window in lines.chunks(EMBED_CHUNK_LINES) {
        let (ts, _) = split_transcript_cue(window[0]);
        let body = window
            .iter()
            .map(|l| split_transcript_cue(l).1)
            .collect::<Vec<_>>()
            .join(" ");
        if body.trim().len() >= 3 {
            out.push((ts, body));
        }
    }
    out
}

fn sample_evenly<T: Clone>(items: &[T], max: usize) -> Vec<T> {
    if items.len() <= max {
        return items.to_vec();
    }
    let step = items.len() as f64 / max as f64;
    (0..max)
        .map(|i| items[((i as f64) * step) as usize].clone())
        .collect()
}

/// Bounded process-wide cache of chunk embeddings: a search re-embeds only
/// text it has not seen (the library's chunks are identical across queries —
/// only the query changes). Keyed by model + text, so a model switch cannot
/// mix spaces. ~4000 × 768 f32 ≈ 12 MB at the cap.
const EMBED_VECTOR_CACHE_MAX: usize = 4000;
static EMBED_VECTOR_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, Vec<f32>>>,
> = std::sync::OnceLock::new();

fn embed_with_cache<F>(texts: &[String], model: &str, embed: F) -> Result<Vec<Vec<f32>>, String>
where
    F: Fn(&[String], Option<&str>) -> Result<Vec<Vec<f32>>, String>,
{
    let cache =
        EMBED_VECTOR_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let key = |text: &str| format!("{model}\u{1}{text}");
    let mut missing: Vec<(usize, String)> = Vec::new();
    {
        let cache = cache
            .lock()
            .map_err(|_| "embedding cache poisoned".to_string())?;
        for (i, text) in texts.iter().enumerate() {
            if !cache.contains_key(&key(text)) {
                missing.push((i, text.clone()));
            }
        }
    }
    if !missing.is_empty() {
        let batch: Vec<String> = missing.iter().map(|(_, t)| t.clone()).collect();
        let vectors = embed(&batch, Some(model))?;
        if vectors.len() != batch.len() {
            return Err(format!(
                "embedding count mismatch: asked {}, got {}",
                batch.len(),
                vectors.len()
            ));
        }
        let mut cache = cache
            .lock()
            .map_err(|_| "embedding cache poisoned".to_string())?;
        if cache.len() + vectors.len() > EMBED_VECTOR_CACHE_MAX {
            cache.clear();
        }
        for ((_, text), vector) in missing.into_iter().zip(vectors) {
            cache.insert(key(&text), vector);
        }
    }
    let cache = cache
        .lock()
        .map_err(|_| "embedding cache poisoned".to_string())?;
    // Every text must resolve: a short vector list would silently misalign
    // chunks with scores (wrong recording ranked for a chunk).
    texts
        .iter()
        .map(|text| {
            cache
                .get(&key(text))
                .cloned()
                .ok_or_else(|| "embedding cache lost a vector".to_string())
        })
        .collect()
}

/// Semantic search core, with the embedder injected so the ranking is
/// unit-tested without a model: `embed` must map texts to vectors in order.
fn semantic_search_in<F>(
    dir: &std::path::Path,
    query: &str,
    embed: F,
    limit: usize,
) -> Result<Vec<RecordingSemanticHit>, String>
where
    F: Fn(&[String]) -> Result<Vec<Vec<f32>>, String>,
{
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let mut txts: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("txt"))
                .unwrap_or(false)
                && p.is_file()
        })
        .collect();
    txts.sort();
    txts.truncate(EMBED_MAX_FILES);

    let mut captures: Vec<(PathBuf, String)> = Vec::new();
    let mut chunks: Vec<TranscriptChunk> = Vec::new();
    for txt in &txts {
        let capture = txt.with_extension("mp4");
        if !capture.is_file() {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(txt) else {
            continue;
        };
        let file_index = captures.len();
        let name = capture
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        captures.push((capture, name));
        for (ts, text) in sample_evenly(&transcript_chunks(&text), EMBED_CHUNKS_PER_FILE) {
            chunks.push(TranscriptChunk {
                file_index,
                ts,
                text,
            });
        }
    }
    if chunks.is_empty() {
        return Ok(Vec::new());
    }

    let query_vec = embed(&[query.to_string()])
        .map_err(|e| format!("embedding failed: {e}"))?
        .into_iter()
        .next()
        .ok_or_else(|| "embedding model returned no vector for the query".to_string())?;
    let mut vectors: Vec<Vec<f32>> = Vec::with_capacity(chunks.len());
    for batch in chunks.chunks(EMBED_BATCH) {
        let texts: Vec<String> = batch.iter().map(|c| c.text.clone()).collect();
        let mut got = embed(&texts)?;
        if got.len() != batch.len() {
            return Err(format!(
                "embedding count mismatch: asked {}, got {}",
                batch.len(),
                got.len()
            ));
        }
        vectors.append(&mut got);
    }
    if query_vec.is_empty() {
        return Err("embedding model returned an empty query vector".into());
    }

    // Best chunk per capture: the row says "this recording discusses X", the
    // snippet says where and when.
    let mut best: Vec<Option<(f32, &TranscriptChunk)>> = vec![None; captures.len()];
    for (chunk, vector) in chunks.iter().zip(vectors.iter()) {
        let score = crate::ollama::cosine(&query_vec, vector);
        if score < EMBED_MIN_SCORE {
            continue;
        }
        match &best[chunk.file_index] {
            Some((top, _)) if *top >= score => {}
            _ => best[chunk.file_index] = Some((score, chunk)),
        }
    }
    let mut hits: Vec<RecordingSemanticHit> = Vec::new();
    for (i, entry) in best.into_iter().enumerate() {
        let Some((score, chunk)) = entry else {
            continue;
        };
        let (path, name) = &captures[i];
        hits.push(RecordingSemanticHit {
            file_path: path.to_string_lossy().into_owned(),
            file_name: name.clone(),
            score,
            ts: chunk.ts.clone(),
            text: chunk.text.clone(),
        });
    }
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    hits.truncate(limit.clamp(1, 50));
    Ok(hits)
}

/// Semantic search over the library's whisper transcripts: embeds the query
/// and every transcript chunk on-box and ranks captures by their best
/// matching chunk. Works for paraphrases the substring search misses
/// ("highway slowdowns" → "traffic is heavy on Interstate 10").
#[tauri::command]
pub async fn ollama_transcript_search(
    app: crate::AppHandle,
    query: String,
    model: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<RecordingSemanticHit>, String> {
    let dir = current_recording_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(crate::ollama::embed_model);
        let embedder = |texts: &[String]| embed_with_cache(texts, &model, crate::ollama::embed);
        semantic_search_in(&dir, &query, embedder, limit.unwrap_or(20))
    })
    .await
    .map_err(|e| format!("semantic search task failed: {e}"))?
}

// ---------------------------------------------------------------------------
// Vision thumbnails (frame sampling + caption)
// ---------------------------------------------------------------------------

/// Sidecar document beside the chosen thumbnail, so a re-open (or a restart)
/// shows the same frame and caption without paying for vision again.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThumbSidecar {
    thumb_path: String,
    caption: String,
    frame_index: usize,
    model: String,
    generated_at_ms: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingThumbnail {
    pub thumb_path: String,
    pub caption: String,
    pub frame_index: usize,
    pub cached: bool,
}

pub(crate) fn thumb_path_for(media: &std::path::Path) -> PathBuf {
    media.with_extension("thumb.jpg")
}

pub(crate) fn thumb_sidecar_for(media: &std::path::Path) -> PathBuf {
    PathBuf::from(format!("{}.ai.thumb.json", media.display()))
}

fn ffprobe_duration_seconds(media: &std::path::Path) -> Option<f64> {
    let out = crate::media::no_console(std::process::Command::new("ffprobe"))
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=nw=1:nk=1",
        ])
        .arg(media)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<f64>()
        .ok()
}

/// Sample frames across the middle 80% of the capture (the first/last 10%
/// are idents and credits) at 640px wide. Returns the frames ffmpeg could
/// actually decode; an audio-only capture yields none.
pub(crate) fn extract_thumb_frames(
    media: &std::path::Path,
    dir: &std::path::Path,
) -> Result<Vec<PathBuf>, String> {
    let duration = ffprobe_duration_seconds(media);
    let fractions = [0.1, 0.3, 0.5, 0.7, 0.9];
    let mut frames = Vec::new();
    for (i, fraction) in fractions.iter().enumerate() {
        let seek = match duration {
            Some(d) if d.is_finite() && d > 0.0 => format!("{:.3}", d * fraction),
            // No duration (corrupt index): walk a few fixed offsets instead.
            _ => format!("{}", 5 + i * 10),
        };
        let out = dir.join(format!("frame-{i}.jpg"));
        let output = crate::media::no_console(std::process::Command::new("ffmpeg"))
            .args(["-v", "error", "-nostdin", "-y", "-ss", &seek])
            .arg("-i")
            .arg(media)
            .args([
                "-frames:v",
                "1",
                "-vf",
                "scale=640:-2",
                "-an",
                "-sn",
                "-q:v",
                "3",
            ])
            .arg(&out)
            .output()
            .map_err(|e| format!("ffmpeg unavailable: {e}"))?;
        if output.status.success()
            && out
                .metadata()
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
        {
            frames.push(out);
        }
    }
    if frames.is_empty() {
        return Err(
            "no video frames in this capture — audio-only recordings have no thumbnail".to_string(),
        );
    }
    Ok(frames)
}

/// A previously generated thumbnail, if its sidecar and image both exist.
pub(crate) fn load_thumbnail(media: &std::path::Path) -> Option<RecordingThumbnail> {
    let raw = std::fs::read_to_string(thumb_sidecar_for(media)).ok()?;
    let cached: ThumbSidecar = serde_json::from_str(&raw).ok()?;
    if !std::path::Path::new(&cached.thumb_path).is_file() {
        return None;
    }
    Some(RecordingThumbnail {
        thumb_path: cached.thumb_path,
        caption: cached.caption,
        frame_index: cached.frame_index,
        cached: true,
    })
}

/// Where a capture's plain poster frame lives (`<stem>.poster.jpg`).
fn poster_path_for(media: &std::path::Path) -> PathBuf {
    media.with_extension("poster.jpg")
}

/// One representative frame from a capture, cached beside it as
/// `<stem>.poster.jpg`.
///
/// The recordings grid prefers real show artwork (Schedules Direct art, then
/// the IPTV guide's `<programme><icon>`), but most FAST-channel captures have
/// neither — and the channel's network logo says nothing about what is on.
/// A frame from the show itself is the honest fallback: no model, one ffmpeg
/// seek, cached for every later page load. An existing AI-chosen
/// `<stem>.thumb.jpg` is reused when present (the model already picked a
/// representative frame); audio-only captures answer `None` and keep the
/// channel-logo fallback.
#[tauri::command(async)]
pub async fn recording_poster_frame(file_path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let media = require_recording(&file_path)?;
        Ok(poster_frame_for(&media)?.map(|path| path.display().to_string()))
    })
    .await
    .map_err(|e| format!("poster task failed: {e}"))?
}

/// The extract-once work behind `recording_poster_frame`, shared with the
/// background sweeper: an existing poster or AI thumbnail wins, otherwise one
/// ffmpeg seek writes `<stem>.poster.jpg`.
pub(crate) fn poster_frame_for(media: &std::path::Path) -> Result<Option<PathBuf>, String> {
    let poster = poster_path_for(media);
    if poster.is_file() {
        return Ok(Some(poster));
    }
    let thumb = thumb_path_for(media);
    if thumb.is_file() {
        return Ok(Some(thumb));
    }
    let duration = ffprobe_duration_seconds(media).unwrap_or(0.0);
    // 25% in: past the ident and opening titles, still inside the show.
    let seek = if duration.is_finite() && duration > 60.0 {
        (duration * 0.25).clamp(30.0, duration - 5.0)
    } else {
        10.0
    };
    let output = crate::media::no_console(std::process::Command::new("ffmpeg"))
        .args([
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-ss",
            &format!("{seek:.3}"),
        ])
        .arg("-i")
        .arg(media)
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=640:-2",
            "-an",
            "-sn",
            "-q:v",
            "3",
        ])
        .arg(&poster)
        .output()
        .map_err(|e| format!("ffmpeg unavailable: {e}"))?;
    let wrote = output.status.success()
        && poster
            .metadata()
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false);
    if !wrote {
        // Never leave a half-written JPEG behind (it would be served as
        // the poster forever); an audio-only capture simply has none.
        let _ = std::fs::remove_file(&poster);
        return Ok(None);
    }
    Ok(Some(poster))
}

/// Captures per sweep pass — one ffmpeg seek each, in the background.
const POSTER_SWEEP_BUDGET: usize = 20;

/// A row the sweeper can give a poster frame to: a finished VIDEO capture
/// whose file exists and that has neither a poster frame nor an AI thumbnail.
fn poster_sweep_candidate(row: &crate::store::LibraryRecording) -> bool {
    if row.kind.to_ascii_lowercase().starts_with("radio") {
        return false;
    }
    if row.status.as_deref() == Some("failed") {
        return false;
    }
    let media = std::path::Path::new(&row.file_path);
    if !media.is_file() {
        return false;
    }
    !poster_path_for(media).is_file() && !thumb_path_for(media).is_file()
}

/// Does the local guide know a real show image for this capture? Then the grid
/// shows that and a frame is not needed.
fn capture_has_guide_art(
    store: &crate::store::Store,
    row: &crate::store::LibraryRecording,
) -> bool {
    let query = crate::iptv_epg::ShowArtQuery {
        title: row.title.clone(),
        channel: row.channel.clone(),
        at_ms: None,
    };
    matches!(
        crate::iptv_epg::show_art(store, &[query]),
        Ok(found) if found.first().and_then(|icon| icon.as_ref()).is_some()
    )
}

/// One pass: every finished video capture with no artwork anywhere gets a
/// frame from itself, capped per pass so a big library drains gradually.
fn poster_sweep_pass(store: &crate::store::Store) -> usize {
    let Ok(rows) = store.recordings_list(500) else {
        return 0;
    };
    let mut made = 0;
    for row in rows {
        if made >= POSTER_SWEEP_BUDGET {
            break;
        }
        if !poster_sweep_candidate(&row) || capture_has_guide_art(store, &row) {
            continue;
        }
        if poster_frame_for(std::path::Path::new(&row.file_path))
            .ok()
            .flatten()
            .is_some()
        {
            made += 1;
        }
    }
    made
}

/// Poster frames without anyone opening the library: the grid's own fallback
/// only fires while its page is open (and is budgeted per load), so a recorded
/// movie/show with no Schedules Direct art and no guide icon kept showing the
/// channel logo until someone scrolled to it. First pass ~2 min after startup,
/// then every 30 min, and only on an idle box; only captures with no artwork
/// at all pay for ffmpeg.
pub fn spawn_poster_sweeper(store: Arc<crate::store::Store>) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(120));
        loop {
            // One ffmpeg seek per capture: a nicety, so it never runs beside a
            // recording or a person waiting on the model.
            let made = if crate::schedule::idle(&store) {
                poster_sweep_pass(&store)
            } else {
                0
            };
            if made > 0 {
                eprintln!("[recordings] generated {made} poster frame(s)");
            }
            std::thread::sleep(std::time::Duration::from_secs(30 * 60));
        }
    });
}

/// Read a persisted AI thumbnail without running vision (page load).
#[tauri::command(async)]
pub async fn recording_thumbnail_load(
    file_path: String,
) -> Result<Option<RecordingThumbnail>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let media = recording_path(&file_path)?;
        Ok(load_thumbnail(&media))
    })
    .await
    .map_err(|e| format!("thumbnail load task failed: {e}"))?
}

/// Pick and persist a representative thumbnail for a VIDEO capture with the
/// local vision model: sample frames, let the model choose one, copy it
/// beside the recording as `<stem>.thumb.jpg` and caption it. Cached in
/// `<capture>.ai.thumb.json`; pass `refresh` to resample. Captions describe
/// only what is visible (no invented episode details).
#[tauri::command]
pub async fn ollama_recording_thumbnail(
    file_path: String,
    model: Option<String>,
    refresh: Option<bool>,
) -> Result<RecordingThumbnail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let media = require_recording(&file_path)?;
        if refresh == Some(true) {
            // Drop the cached answer so the pass below samples again.
            let _ = std::fs::remove_file(thumb_sidecar_for(&media));
        }
        ensure_thumbnail(&media, model.as_deref())
    })
    .await
    .map_err(|e| format!("ollama task failed: {e}"))?
}

/// Pick and persist a video capture's thumbnail, reusing the cached one.
///
/// Shared by the manual command and the automatic pipeline (which calls this
/// on every pass), so the cache check lives here rather than in the command.
pub(crate) fn ensure_thumbnail(
    media: &std::path::Path,
    model: Option<&str>,
) -> Result<RecordingThumbnail, String> {
    if let Some(cached) = load_thumbnail(media) {
        return Ok(cached);
    }
    let thumb = thumb_path_for(media);
    let sidecar = thumb_sidecar_for(media);
    let model = model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(crate::ollama::vision_model);
    if !crate::ollama::has_vision_model(Some(&model))? {
        // No vision model on this box: start its download instead of
        // sending the user to a terminal. The next click finds it ready.
        crate::ollama::pull_in_background(&model);
        return Err(format!(
                "vision model '{model}' is not installed yet — downloading it now; try again when the pull finishes"
            ));
    }
    let tmp = std::env::temp_dir().join(format!(
        "thedorey-thumbs-{}-{}",
        std::process::id(),
        crate::ollama::now_ms()
    ));
    std::fs::create_dir_all(&tmp).map_err(|e| format!("thumbnail temp dir: {e}"))?;
    let result = (|| {
        use base64::Engine as _;
        let frames = extract_thumb_frames(media, &tmp)?;
        let mut payloads = Vec::with_capacity(frames.len());
        for frame in &frames {
            let bytes = std::fs::read(frame)
                .map_err(|e| format!("read sampled frame {}: {e}", frame.display()))?;
            payloads.push(base64::engine::general_purpose::STANDARD.encode(bytes));
        }
        let choice = crate::ollama::choose_thumbnail_frame(&payloads, Some(&model))?;
        let chosen = frames
            .get(choice.index)
            .ok_or_else(|| "vision model chose a frame out of range".to_string())?;
        std::fs::copy(chosen, &thumb)
            .map_err(|e| format!("save thumbnail {}: {e}", thumb.display()))?;
        let document = ThumbSidecar {
            thumb_path: thumb.display().to_string(),
            caption: choice.caption,
            frame_index: choice.index,
            model: model.clone(),
            generated_at_ms: crate::ollama::now_ms(),
        };
        std::fs::write(
            &sidecar,
            serde_json::to_vec_pretty(&document)
                .map_err(|e| format!("thumbnail sidecar serialize: {e}"))?,
        )
        .map_err(|e| format!("thumbnail sidecar write: {e}"))?;
        Ok(RecordingThumbnail {
            thumb_path: document.thumb_path,
            caption: document.caption,
            frame_index: document.frame_index,
            cached: false,
        })
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

// ---------------------------------------------------------------------------
// Windows OTA TV (TSDuck foundation — "tsduck tunes, ffmpeg captures")
// ---------------------------------------------------------------------------

/// TSDuck toolchain on PATH (`tsp` tunes BDA/ATSC tuners on Windows via
/// `-I dvb`). Phase-1 gate for the Windows TV build — the Linux desktop
/// already has its native pipeline and never consults this.
#[tauri::command]
pub fn win_tuner_available() -> bool {
    crate::win_tuner::tsp_available()
}

/// One started Windows tuner session: id (for win_tuner_stop) + the path
/// of its live.m3u8 (any client plays it; phase 2 wires the UI surfaces).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WinTunerSession {
    pub id: String,
    pub playlist_path: String,
}

/// Tune a Windows OTA TV frequency (Hz) and start capturing: runs
/// `tsp -I dvb --usa --<band>-channel N -O fork "ffmpeg …"`, waits bounded
/// for the first TS, and returns the session id + playlist path. Whole-mux
/// passthrough here; the viewer's `tuner_live_start` path adds `-P zap` so a
/// station click plays the clicked service.
#[tauri::command]
pub fn win_tuner_start(freq_hz: i64) -> Result<WinTunerSession, String> {
    if !(0..=2_147_483_647).contains(&freq_hz) {
        return Err("unreasonable frequency".into());
    }
    // Label-less, whole-mux tap: the "all tuners in use" message names it by
    // adapter alone.
    let (id, playlist) = crate::win_tuner::start_live(freq_hz as u64, None, "")?;
    Ok(WinTunerSession {
        id,
        playlist_path: playlist.to_string_lossy().into_owned(),
    })
}

/// Stop one Windows tuner session by id. Returns whether it existed.
#[tauri::command]
pub fn win_tuner_stop(id: String) -> bool {
    crate::win_tuner::stop(&id)
}

// ---------------------------------------------------------------------------
// Recordings directory
// ---------------------------------------------------------------------------

/// What the About page shows under Recordings. camelCase on the wire: the
/// bridge and About page read `isDefault` (an `is_default` payload left the
/// page treating every custom folder as the default).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingDirInfo {
    pub path: String,
    pub is_default: bool,
}

const RECORDING_DIR_FILE: &str = "recording-dir.txt";

pub fn recording_dir_override(app: &crate::AppHandle) -> Option<PathBuf> {
    let file = app.path().app_data_dir().ok()?.join(RECORDING_DIR_FILE);
    let path = std::fs::read_to_string(file).ok()?.trim().to_string();
    if path.is_empty() {
        return None;
    }
    Some(PathBuf::from(path))
}

fn store_recording_dir_override(
    app: &crate::AppHandle,
    dir: Option<&PathBuf>,
) -> Result<(), String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir unavailable: {e}"))?;
    std::fs::create_dir_all(&base).map_err(|e| format!("cannot create app data dir: {e}"))?;
    let file = base.join(RECORDING_DIR_FILE);
    match dir {
        Some(d) => std::fs::write(&file, d.to_string_lossy().as_bytes())
            .map_err(|e| format!("cannot persist recording dir: {e}")),
        None => {
            let _ = std::fs::remove_file(&file);
            Ok(())
        }
    }
}

/// Absolute path of the active recordings directory: the user-chosen override
/// or `~/Music/thedorey-recordings` (falling back to app-data/recordings).
pub fn current_recording_dir(app: &crate::AppHandle) -> PathBuf {
    recording_dir_override(app).unwrap_or_else(|| match app.path().audio_dir() {
        Ok(base) => base.join("thedorey-recordings"),
        Err(_) => app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("recordings"),
    })
}

/// Grant the recordings directory to both filesystem scopes: the fs plugin's
/// (read/write from the webview) and the asset protocol's (playback of the
/// recorded files via convertFileSrc in media elements). Recursive, so
/// subdirectories stay accessible. The directory is created when missing so
/// the default location exists from first launch.
// ---------------------------------------------------------------------------
// Persistent artwork cache (station logos, podcast art, episode posters)
// ---------------------------------------------------------------------------

/// The local file for a remote image, downloaded once and kept in
/// `<app-data>/artwork-cache` (`artwork_cache.rs` owns the TTL, the size bound
/// and the housekeeping). Returned as an absolute path; the web layer turns it
/// into an `asset://` URL, so a cached logo costs no network in any later
/// session or page load.
///
/// `None` means "no cached copy and it could not be fetched" — a logo the host
/// refuses, serves as something that is not an image, or a network blip. That
/// is a MISS, not a shell failure: the web layer falls back to a live fetch,
/// and treating it as an error put a 500 in every LAN tab's console for one
/// channel whose logo a CDN serves as `application/octet-stream` (2026-10-28).
/// Real shell problems (no app-data dir, a panicked task) still error.
#[tauri::command(async)]
pub async fn artwork_cache_get(
    app: crate::AppHandle,
    url: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::artwork_cache::dir(&app)?;
        // Idempotent, and covers a cache created after startup (upgrade from a
        // build that had no cache).
        crate::artwork_cache::scope_asset(&app, &dir);
        Ok(crate::artwork_cache::ensure(&dir, &url)
            .ok()
            .map(|path| path.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("artwork cache task failed: {e}"))?
}

/// What the artwork cache holds right now (About → Connection & Storage).
#[tauri::command]
pub fn artwork_cache_stats(
    app: crate::AppHandle,
) -> Result<crate::artwork_cache::CacheStats, String> {
    let dir = crate::artwork_cache::dir(&app)?;
    Ok(crate::artwork_cache::stats(&dir))
}

/// Delete every cached logo/poster. The next view re-downloads what it needs.
#[tauri::command]
pub fn artwork_cache_clear(
    app: crate::AppHandle,
) -> Result<crate::artwork_cache::CacheStats, String> {
    let dir = crate::artwork_cache::dir(&app)?;
    Ok(crate::artwork_cache::clear(&dir))
}

/// Partial captures the recovery pass repaired on its own, newest first
/// (About → Connection & Storage → Recent repairs). The header's chip is only
/// a ten-minute notice; this file is what survives a restart, and reading it is
/// one small file.
#[tauri::command]
pub fn recovery_repair_log(app: crate::AppHandle) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(serde_json::Value::Array(
        crate::capture_recovery::read_repair_log(&app_data),
    ))
}

/// What the last deploys did to a recording (About → Media health → Deploy
/// record). Replacing the binary stops the unit, so an airing in flight is
/// cut — and the app resumes it at startup and joins the parts, which is why
/// the library shows one continuous capture and nothing else names the
/// interruption. The deploy script writes every entry itself, once the deploy
/// is proven live; an empty record means no deploy has run on this box since
/// the record existed (not that the last one cut nothing, which it says
/// outright). Read-only, one small file, and safe over the LAN: it is a record
/// of what happened, not a control.
#[tauri::command]
pub fn deploy_cuts(app: crate::AppHandle) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    serde_json::to_value(crate::capture_recovery::read_deploy_cuts(&app_data))
        .map_err(|e| e.to_string())
}

/// The versions this box has actually RUN (About → Media health → Deploy
/// versions). The deploy script writes the ledger once a build is proven live
/// and refuses a repeat from it, so this list survives the process it replaced —
/// and unlike the cut record beside it, a deploy that cut nothing still shows
/// up. Read-only, one small file, and safe over the LAN: a record, not a
/// control.
#[tauri::command]
pub fn deploy_versions(app: crate::AppHandle) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    serde_json::to_value(crate::capture_recovery::read_deploy_versions(&app_data))
        .map_err(|e| e.to_string())
}

/// What the box's own receiver last measured on the air (`/sigint`): the newest
/// survey snapshot, the one before it, and the difference between them.
///
/// `scripts/sigint.py survey` writes one snapshot per pass and the
/// `thedorey-sigint-survey` timer runs it hourly, so the record is the only
/// durable answer to "what is on this band" — a live sweep owns the dongle while
/// somebody may be waiting on a voice turn. Read-only (files only, no hardware),
/// so it is safe over the LAN and can never collide with a sweep or a recording.
#[tauri::command]
pub fn sigint_surveys(app: crate::AppHandle) -> Result<serde_json::Value, String> {
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::sigint::report(&app_data))
}

/// Whether an AZ 511 developer key is configured — never the key itself, which
/// travels in the API's query string and must not cross an IPC boundary.
#[tauri::command]
pub fn az511_status(
    state: tauri::State<'_, AppState>,
) -> Result<crate::az511::Az511Status, String> {
    Ok(crate::az511::status(&state.store))
}

/// Save (or clear) the AZ 511 developer key from the world page's own field.
#[tauri::command]
pub fn az511_key_set(
    state: tauri::State<'_, AppState>,
    key: Option<String>,
) -> Result<bool, String> {
    crate::az511::set_key(&state.store, key.as_deref())
}

/// Every AZ 511 camera, with the still each enabled view offers. Cached for
/// five minutes by the module, because the API allows ten calls a minute.
#[tauri::command]
pub async fn az511_cameras(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::az511::Camera>, String> {
    let key = crate::az511::key(&state.store);
    crate::az511::cameras(key.as_deref()).await
}

/// Every AZ 511 road-weather station (air/surface temperature, wind, humidity,
/// level of grip), cached for five minutes with the cameras.
#[tauri::command]
pub async fn az511_weather(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::az511::WeatherStation>, String> {
    let key = crate::az511::key(&state.store);
    crate::az511::weather(key.as_deref()).await
}

/// Every live AZ 511 traffic event — a crash, a closure, roadwork — with the
/// road, the direction, the lanes and whether the road is shut. Cached for five
/// minutes with the cameras, because it shares the same ten-calls-a-minute
/// allowance; a drive with no key still gets an honest estimate (see the page's
/// `trafficCondition`), so this refusing is not a broken drive.
#[tauri::command]
pub async fn az511_events(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::az511::TrafficEvent>, String> {
    let key = crate::az511::key(&state.store);
    crate::az511::events(key.as_deref()).await
}

/// Every AZ 511 dynamic message sign — the roadside boards — with the text each
/// one is displaying right now. Cached for five minutes with the cameras: a
/// board does not change between two presses, and this shares the same
/// ten-calls-a-minute allowance. A drive with no key simply shows no board.
#[tauri::command]
pub async fn az511_signs(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::az511::MessageSign>, String> {
    let key = crate::az511::key(&state.store);
    crate::az511::signs(key.as_deref()).await
}

/// Every AZ 511 alert — the agency's own regional notices — cached for five
/// minutes with the cameras. The endpoint carries no coordinate (only the
/// regions it affects), so the drive shows one as a warning line rather than a
/// place on the road.
#[tauri::command]
pub async fn az511_alerts(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<crate::az511::Alert>, String> {
    let key = crate::az511::key(&state.store);
    crate::az511::alerts(key.as_deref()).await
}

/// The world page's saved trips, as the page last wrote them (`""` = none).
///
/// Kept on the BOX so the kiosk and a phone share one list; the document is the
/// page's own, and a shell that cannot answer reads as “nothing to say” rather
/// than an empty list.
#[tauri::command]
pub fn az511_trips_get(state: tauri::State<'_, AppState>) -> Result<String, String> {
    crate::az511::trips(&state.store)
}

#[tauri::command]
pub fn az511_trips_set(
    state: tauri::State<'_, AppState>,
    trips: String,
) -> Result<bool, String> {
    crate::az511::set_trips(&state.store, &trips)
}

/// The streets `/drive` has already roamed, as the page last wrote them (`""`
/// = none kept here yet). Kept on the BOX so a fresh browser context — a test,
/// a phone, the kiosk — finds the road already read instead of rebuilding it.
#[tauri::command]
pub fn drive_roads_get(state: tauri::State<'_, AppState>) -> Result<String, String> {
    crate::drive_roads::roads(&state.store)
}

#[tauri::command]
pub fn drive_roads_set(
    state: tauri::State<'_, AppState>,
    roads: String,
) -> Result<bool, String> {
    crate::drive_roads::set_roads(&state.store, &roads)
}

/// A ROAD route between two points, so a corridor follows highways instead of a
/// straight line (OSRM's public demo server: no key, cached ten minutes). The
/// page falls back to the straight line on any error and says why.
#[tauri::command]
pub async fn az511_route(
    from_lat: f64,
    from_lon: f64,
    to_lat: f64,
    to_lon: f64,
) -> Result<crate::az511::RoadRoute, String> {
    crate::az511::road_route(from_lat, from_lon, to_lat, to_lon).await
}

/// Whether a Mapillary token is saved — never the token itself.
#[tauri::command]
pub fn mapillary_status(state: tauri::State<'_, AppState>) -> crate::mapillary::Status {
    crate::mapillary::status(&state.store)
}

/// Save (or clear, with null/empty) the Mapillary client token.
#[tauri::command]
pub fn mapillary_token_set(
    state: tauri::State<'_, AppState>,
    token: Option<String>,
) -> Result<bool, String> {
    crate::mapillary::set_token(&state.store, token.as_deref())
}

/// Save (or clear, with two empty values) the app's client id and secret; the
/// shell builds Mapillary's client token (`MLY|id|secret`) from the pair. The
/// secret is never echoed back — `mapillary_status` only says whether it is set.
#[tauri::command]
pub fn mapillary_client_set(
    state: tauri::State<'_, AppState>,
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Result<bool, String> {
    crate::mapillary::set_client(
        &state.store,
        client_id.as_deref(),
        client_secret.as_deref(),
    )
}

/// Street-level images around a point, nearest first (read-only, so the LAN
/// gateway may serve it).
#[tauri::command]
pub async fn mapillary_images(
    state: tauri::State<'_, AppState>,
    lat: f64,
    lon: f64,
    radius_m: Option<f64>,
    limit: Option<usize>,
) -> Result<Vec<crate::mapillary::StreetImage>, String> {
    let token = crate::mapillary::key(&state.store);
    crate::mapillary::images(
        token.as_deref(),
        lat,
        lon,
        radius_m.unwrap_or(500.0),
        limit.unwrap_or(60),
    )
    .await
}

/// One capture sequence in drive order — the street a `/drive` session walks.
#[tauri::command]
pub async fn mapillary_sequence(
    state: tauri::State<'_, AppState>,
    sequence_id: String,
) -> Result<Vec<crate::mapillary::StreetImage>, String> {
    let token = crate::mapillary::key(&state.store);
    crate::mapillary::sequence(token.as_deref(), &sequence_id).await
}

// ---------------------------------------------------------------------------
// ADS-B aircraft (the world map's aircraft tracker)
// ---------------------------------------------------------------------------

/// The app data dir, for the module that owns `<app-data>/adsb`.
fn adsb_app_data(app: &crate::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))
}

/// Whether the aircraft tracker is running, and whether this machine could run
/// it at all. Never probes the dongle: `rtl_test` costs seconds on a box with
/// no SDR, and this is read when the panel opens.
#[tauri::command]
pub fn adsb_status(app: crate::AppHandle) -> Result<crate::adsb::Status, String> {
    Ok(crate::adsb::status(&adsb_app_data(&app)?))
}

/// Claim the SDR and start a decoder (readsb / dump1090-fa / dump1090). Blocks
/// on the dongle probe and a short liveness wait, so it runs OFF the command
/// thread; a refusal is the shell's sentence, not a silent empty map.
#[tauri::command]
pub async fn adsb_start(app: crate::AppHandle) -> Result<crate::adsb::Status, String> {
    let dir = adsb_app_data(&app)?;
    tauri::async_runtime::spawn_blocking(move || crate::adsb::start(&dir))
        .await
        .map_err(|e| format!("the aircraft tracker task failed: {e}"))?
}

/// Kill the decoder and let go of the dongle. `false` means nothing was
/// running, which a second press legitimately discovers.
#[tauri::command]
pub fn adsb_stop() -> bool {
    crate::adsb::stop()
}

/// The decoder's current aircraft, filtered to what it has heard recently.
/// Read-only, so a LAN tab on the box can draw the same map.
#[tauri::command]
pub fn adsb_aircraft(app: crate::AppHandle) -> Result<crate::adsb::Report, String> {
    crate::adsb::report(&adsb_app_data(&app)?)
}

/// The library's side of a deploy: which captures carry a deploy mark, from
/// each capture's OWN sidecar (About → Media health → Deploy record).
///
/// The host's record says what a deploy did; this says what it became. A cut
/// airing the app resumed and joined is ONE row here with `parts > 1`, which is
/// the sentence that makes "it cut a recording" and the library agree.
#[tauri::command]
pub fn deploy_cut_captures(
    state: tauri::State<AppState>,
) -> Result<serde_json::Value, String> {
    let rows = state.store.recordings_list(400)?;
    serde_json::to_value(crate::capture_recovery::cut_captures(&rows))
        .map_err(|e| e.to_string())
}

/// Forget the live views the lease janitor freed (About → Media health →
/// Stopped streams → Clear). The record is a diagnostic rather than history:
/// a sweep is reported once and then the next one should start clean. Returns
/// how many entries were dropped, which the page reports back as a sentence.
#[tauri::command]
pub fn freed_views_clear() -> usize {
    crate::media::clear_freed_views()
}

/// Which clocks and which video path this machine is actually running
/// (About → Connection & Storage → Hardware acceleration). Read on open: the
/// video side runs one throwaway ffmpeg frame, so it must never be polled.
#[tauri::command]
pub fn hardware_status() -> crate::hardware_status::HardwareStatus {
    crate::hardware_status::hardware_status()
}

/// Where the sound and the picture are going, on its own: two `pactl` calls and
/// a handful of sysfs reads, with NO video probe, so the home page can show it
/// on every visit (a kiosk lands there after a restart, which is exactly when
/// "no sound" gets noticed). About's hardware card reads the same block through
/// `hardware_status`.
#[tauri::command]
pub fn av_status() -> crate::hardware_status::OutputStatus {
    crate::hardware_status::av_status()
}

/// Time, load, CPU temperature and the library's disk — the header's status
/// chip. A handful of sysfs/proc reads, deliberately WITHOUT the video probe
/// `hardware_status` runs, so a page may poll it.
#[tauri::command]
pub fn system_status(app: crate::AppHandle) -> crate::hardware_status::SystemStatus {
    crate::hardware_status::system_status(&app)
}

/// Are the tuner and the SDR on the USB bus?
///
/// A sysfs read and nothing else — no `rtl_test`, no adapter claim — so the
/// kiosk can ask on every load without spawning the probe that can wedge in D
/// state behind a kernel DVB driver. `media_health` is the question "does it
/// work"; this is the question "is it plugged in", and they are different
/// fixes.
#[tauri::command]
pub fn usb_health() -> crate::usb_health::UsbHealth {
    crate::usb_health::probe()
}

/// Reset the SDR's USB port by toggling its sysfs `authorized` attribute.
///
/// Runs on a blocking thread because the toggle waits for the stick to
/// enumerate again; needs root on Linux. A refusal is a sentence in the
/// answer rather than an error string.
#[tauri::command]
pub async fn dongle_reset() -> crate::usb_health::DongleReset {
    tauri::async_runtime::spawn_blocking(crate::usb_health::reset)
        .await
        .unwrap_or_else(|err| crate::usb_health::DongleReset {
            ok: false,
            port: None,
            product: None,
            was_present: false,
            present: false,
            note: format!("The USB reset did not finish: {err}"),
        })
}

/// What the schedule gate has been doing — the answer to "why has the nightly
/// work not run?" without a shell: whether the box is idle NOW (and why not),
/// how much of the last day it was, and which jobs are still waiting for a
/// window. Read-only, cheap (prefs only), so About reads it with its drawer.
#[tauri::command]
pub fn schedule_status(state: tauri::State<AppState>) -> crate::schedule::ScheduleStatus {
    crate::schedule::status(&state.store)
}

// ---------------------------------------------------------------------------
// Podcast playback cache (offline re-listening)
// ---------------------------------------------------------------------------

/// Which of these episode URLs already have audio on disk. Index-only: never
/// downloads, so the podcasts page can ask on every load. Returns one entry
/// per URL, aligned with the input.
#[tauri::command(async)]
pub async fn podcast_audio_cached(app: crate::AppHandle, urls: Vec<String>) -> Vec<Option<String>> {
    let count = urls.len();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(dir) = crate::podcast_audio_cache::dir(&app) else {
            return vec![None; count];
        };
        urls.iter()
            .map(|url| {
                crate::podcast_audio_cache::cached(&dir, url)
                    .map(|path| path.to_string_lossy().to_string())
            })
            .collect()
    })
    .await
    .unwrap_or_else(|_| vec![None; count])
}

/// Keep one episode's audio for offline playback (played once, then local).
/// Runs in the background; `None` means the download failed and the page keeps
/// streaming the remote URL.
#[tauri::command(async)]
pub async fn podcast_audio_cache(
    app: crate::AppHandle,
    url: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::podcast_audio_cache::dir(&app)?;
        crate::podcast_audio_cache::scope_asset(&app, &dir);
        Ok(crate::podcast_audio_cache::ensure(&dir, &url)
            .ok()
            .map(|path| path.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("podcast audio cache task failed: {e}"))?
}

/// Artwork the user actually browses: podcast show art, radio favicons and
/// the IPTV favorites' logos (the TV station logos in My Lineup). The shell
/// reads the persisted lineups, so this runs before any page renders.
fn warmup_artwork_urls(app: &crate::AppHandle, store: &crate::store::Store) -> Vec<String> {
    use std::collections::BTreeSet;
    let mut urls: BTreeSet<String> = BTreeSet::new();
    let profiles = store.profiles_list().unwrap_or_default();
    let ids: Vec<i64> = if profiles.is_empty() {
        vec![crate::store::DEFAULT_PROFILE_ID]
    } else {
        profiles.into_iter().map(|p| p.id).collect()
    };
    for profile in ids {
        for podcast in store.podcasts_list(profile).unwrap_or_default() {
            if let Some(url) = podcast.image.filter(|u| u.starts_with("http")) {
                urls.insert(url);
            }
        }
        for station in store.radio_subscriptions_list(profile).unwrap_or_default() {
            if let Some(url) = station
                .get("favicon")
                .and_then(|v| v.as_str())
                .filter(|u| u.starts_with("http"))
            {
                urls.insert(url.to_string());
            }
        }
        let favorite_ids: Vec<String> = store
            .favorites_list(profile, "iptv")
            .unwrap_or_default()
            .into_iter()
            .map(|f| f.station_id)
            .collect();
        if favorite_ids.is_empty() {
            continue;
        }
        if let Ok(catalog) = crate::iptv_catalog::catalog(app) {
            for station in catalog.stations_by_ids(&favorite_ids) {
                if let Some(url) = station.logo.filter(|u| u.starts_with("http")) {
                    urls.insert(url);
                }
            }
        }
    }
    urls.into_iter().collect()
}

/// Warm the artwork cache once per launch (90 s in, on its own thread): the
/// first visit to the guide, the podcast page or a radio lineup then shows
/// logos from disk instead of waiting on a dozen providers.
pub fn spawn_artwork_warmup(app: crate::AppHandle, store: Arc<crate::store::Store>) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(90));
        let Ok(dir) = crate::artwork_cache::dir(&app) else {
            return;
        };
        crate::artwork_cache::scope_asset(&app, &dir);
        let urls = warmup_artwork_urls(&app, &store);
        if urls.is_empty() {
            return;
        }
        let fetched = crate::artwork_cache::warm(&dir, &urls, 300);
        if fetched > 0 {
            eprintln!(
                "[artwork] warmed {fetched} of {} lineup image(s)",
                urls.len()
            );
        }
    });
}

pub fn scope_recording_dir(app: &crate::AppHandle, dir: &PathBuf) {
    use tauri::Manager;
    use tauri_plugin_fs::FsExt;

    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("could not create recording dir {}: {e}", dir.display());
    }
    if let Err(e) = app.fs_scope().allow_directory(dir, true) {
        eprintln!("could not scope recording dir {}: {e}", dir.display());
    }
    // Playback: media elements load recordings through the asset protocol,
    // whose scope is separate from the fs plugin's. Requires the
    // `tauri/protocol-asset` feature (enabled in Cargo.toml).
    if let Err(e) = app.asset_protocol_scope().allow_directory(dir, true) {
        eprintln!(
            "could not grant asset protocol scope for {}: {e}",
            dir.display()
        );
    }
}

/// Free/total bytes of the volume holding the recordings directory.
#[derive(Serialize)]
pub struct DiskSpace {
    pub free_bytes: u64,
    pub total_bytes: u64,
}

/// Disk space for the recordings volume; None where statvfs is unavailable.
#[tauri::command]
pub fn recordings_disk_space(app: crate::AppHandle) -> Option<DiskSpace> {
    #[cfg(target_os = "linux")]
    {
        let dir = current_recording_dir(&app);
        let probe = if dir.exists() {
            dir
        } else {
            dir.parent()?.to_path_buf()
        };
        let c = std::ffi::CString::new(probe.to_string_lossy().as_bytes()).ok()?;
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        let frsize = st.f_frsize as u64;
        Some(DiskSpace {
            free_bytes: st.f_bavail as u64 * frsize,
            total_bytes: st.f_blocks as u64 * frsize,
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        None
    }
}

/// What the About page shows under Recordings.
#[tauri::command]
pub fn recording_dir(app: crate::AppHandle) -> RecordingDirInfo {
    let override_dir = recording_dir_override(&app);
    RecordingDirInfo {
        path: current_recording_dir(&app).to_string_lossy().into_owned(),
        is_default: override_dir.is_none(),
    }
}

/// Point recordings at a user-picked directory (persisted) and extend the
/// fs plugin + asset protocol scopes so reads, writes and playback there
/// succeed. The directory itself is created if missing.
#[tauri::command]
pub fn grant_recording_dir(app: crate::AppHandle, dir: String) -> Result<RecordingDirInfo, String> {
    let path = PathBuf::from(&dir);
    if !path.is_absolute() {
        return Err(format!("not an absolute path: {dir}"));
    }
    // Make sure the fs plugin is up before scoping (also validates setup).
    scope_recording_dir(&app, &path);
    store_recording_dir_override(&app, Some(&path))?;

    Ok(RecordingDirInfo {
        path: path.to_string_lossy().into_owned(),
        is_default: false,
    })
}

/// Reset to the default recordings dir (the old dir's fs scope stays; it is
/// harmless). The default dir is scoped at startup.
#[tauri::command]
pub fn reset_recording_dir(app: crate::AppHandle) -> Result<RecordingDirInfo, String> {
    store_recording_dir_override(&app, None)?;
    Ok(recording_dir(app))
}

// ---------------------------------------------------------------------------
// Streaming app windows (Netflix/Paramount+/Pluto/Peacock/Hulu tiles)
// ---------------------------------------------------------------------------

/// Streaming-service domains allowed in an app window. Suffix match: the
/// host must equal the entry or end with ".entry", so lookalikes
/// ("evil-netflix.com", "netflix.com.evil.io") never pass.
const APP_WINDOW_HOSTS: &[&str] = &[
    "netflix.com",
    "paramountplus.com",
    "pluto.tv",
    "peacocktv.com",
    "hulu.com",
    "disneyplus.com",
    "primevideo.com",
    "max.com",
    "tv.apple.com",
];

/// Validate an app-window URL: https only, host on the streaming allow-list.
/// Standalone so the LAN surface and tests share one definition.
pub(crate) fn parse_app_window_url(url: &str) -> Result<String, String> {
    let parsed = tauri::Url::parse(url).map_err(|e| format!("not a URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "only https URLs are allowed, got {}",
            parsed.scheme()
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?
        .to_ascii_lowercase();
    let allowed = APP_WINDOW_HOSTS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")));
    if !allowed {
        return Err(format!("host not allowed in an app window: {host}"));
    }
    Ok(parsed.to_string())
}

/// Open a streaming service in a chromeless Chromium app window
/// (`--app=<url>`) instead of a browser tab. The validated URL is passed as a
/// single argv entry — no shell, no injection. Tries the browser binary
/// names and install paths in order (Chrome is NOT on PATH on Windows) —
/// the first spawnable one wins. The child is detached
/// (never waited): when a Chrome instance is already running, `--app` forwards
/// to it and the spawned process exits immediately; when it is not, the app
/// window must outlive this command anyway.
///
/// Returns the binary that launched, for the UI toast.
#[tauri::command]
pub fn open_app_window(url: String) -> Result<String, String> {
    let url = parse_app_window_url(&url)?;
    // One merged, OS-ordered list: every miss is a cheap NotFound that
    // moves on, so there is no per-OS branching to keep in sync.
    const CANDIDATES: &[&str] = &[
        // Linux PATH names
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        // Windows: PATH name, then the standard install locations —
        // Chrome, then Edge (every machine that streams has at least Edge).
        "chrome",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        // macOS bundles
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    for bin in CANDIDATES {
        match std::process::Command::new(bin)
            .args([format!("--app={url}"), "--window-size=1280,800".to_string()])
            .spawn()
        {
            Ok(_child) => return Ok(bin.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("failed to launch {bin}: {e}")),
        }
    }
    Err(
        "no Chrome/Chromium/Edge binary found (tried google-chrome, chromium, chrome, the Windows install paths, and the macOS bundles)"
            .to_string(),
    )
}

/// Open a streaming service in its own browser window on the TV (browser
/// kiosk) — see `streaming_window.rs`. The app page stays loaded behind it, so
/// voice and the phone remote keep working. Returns the binary that launched.
#[tauri::command]
pub fn streaming_window_open(app: crate::AppHandle, url: String) -> Result<String, String> {
    crate::streaming_window::open(&app, &url)
}

/// Close the streaming window opened by `streaming_window_open`, or the app's
/// own browser window on the desktop shell. False when neither was open
/// (pressing Home twice is harmless).
#[tauri::command]
pub fn streaming_window_close(app: crate::AppHandle) -> Result<bool, String> {
    Ok(crate::streaming_window::close(&app))
}

// ---------------------------------------------------------------------------
// External links (feed articles, station homepages, docs)
// ---------------------------------------------------------------------------

/// Schemes an in-app link may hand to the OS.
fn parse_external_link(url: &str) -> Result<String, String> {
    let parsed = tauri::Url::parse(url.trim()).map_err(|e| format!("not a URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Ok(parsed.to_string()),
        other => Err(format!("refusing to open scheme: {other}")),
    }
}

/// Open a link in the user's default browser.
///
/// The Tauri webview has no browser chrome: a `target="_blank"` anchor is
/// silently dropped (nothing happens at all), and a plain anchor navigates the
/// whole APP to the site with no way back — the RSS reader's "Read original
/// article" link did exactly that. The UI routes every external link here
/// instead. The validated URL is handed to the OS opener as a single argv
/// entry (no shell, no injection) and the child is detached so a cold browser
/// start never blocks the IPC call.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let url = parse_external_link(&url)?;
    open::that_detached(&url).map_err(|e| format!("could not open {url}: {e}"))
}

/// Show a web page in the app's own browser window (bar + third-party page,
/// no IPC on the page — see `in_app_browser.rs`).
///
/// ASYNC on purpose: adding a child webview from a synchronous command
/// deadlocks WebView2 on Windows.
#[tauri::command]
pub async fn in_app_browser_open(app: crate::AppHandle, url: String) -> Result<(), String> {
    crate::in_app_browser::open(app, url).await
}

/// One press of the in-app browser's bar (back / forward / reload / external /
/// close). Only the bar's own webview has the capability to call this.
#[tauri::command]
pub fn in_app_browser_nav(app: crate::AppHandle, action: String) -> Result<(), String> {
    crate::in_app_browser::nav(&app, &action)
}

// ---------------------------------------------------------------------------
// Self-contained IPTV catalog + favorite-only EPG
// ---------------------------------------------------------------------------

/// Countries that have stations in the bundled (or refreshed) catalog.
#[tauri::command]
pub fn iptv_catalog_countries(
    app: crate::AppHandle,
) -> Result<Vec<crate::iptv_catalog::CountryDto>, String> {
    Ok(crate::iptv_catalog::catalog(&app)?.countries())
}

/// Stations for one ISO country — no EPG, just identity/logo/streams.
#[tauri::command]
pub fn iptv_catalog_stations(
    app: crate::AppHandle,
    country: String,
) -> Result<Vec<crate::iptv_catalog::StationDto>, String> {
    Ok(crate::iptv_catalog::catalog(&app)?.stations_in(&country))
}

/// Resolve station ids across every country — My Lineup favorites stay
/// resolvable while the station browser shows a different country.
#[tauri::command]
pub fn iptv_catalog_stations_by_ids(
    app: crate::AppHandle,
    station_ids: Vec<String>,
) -> Result<Vec<crate::iptv_catalog::StationDto>, String> {
    Ok(crate::iptv_catalog::catalog(&app)?.stations_by_ids(&station_ids))
}

/// Optional catalog refresh from iptv-org's public static datasets.
#[tauri::command]
pub async fn iptv_catalog_refresh(
    app: crate::AppHandle,
) -> Result<crate::iptv_catalog::RefreshDto, String> {
    tauri::async_runtime::spawn_blocking(move || crate::iptv_catalog::refresh(&app))
        .await
        .map_err(|e| format!("catalog refresh task failed: {e}"))?
}

/// Collect guides for the requested FAVORITED stations only.
#[tauri::command]
pub async fn iptv_epg_refresh(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    station_ids: Vec<String>,
) -> Result<crate::iptv_epg::EpgRefreshDto, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let catalog = crate::iptv_catalog::catalog(&app)?;
        crate::iptv_epg::refresh(&store, &catalog, &station_ids)
    })
    .await
    .map_err(|e| format!("epg refresh task failed: {e}"))?
}

/// Stored guide rows for the requested stations over the next `hours`.
///
/// A row is what the grid cell draws (title, times, category, the booking's
/// program id). `details` adds the fields only the details drawer and the
/// show search read — the plot summary, the episode title, the station id —
/// which the page asks for one station at a time (`fillShowDetails`), because
/// a 421-station page of them was 1.27 MB and 2 438 airings of summaries.
#[tauri::command]
pub fn iptv_epg_timeline(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    station_ids: Vec<String>,
    hours: u32,
    details: Option<bool>,
) -> Result<Vec<crate::iptv_epg::ChannelTimelineDto>, String> {
    let catalog = crate::iptv_catalog::catalog(&app)?;
    crate::iptv_epg::timeline_with_details(
        &state.store,
        &catalog,
        &station_ids,
        hours,
        details.unwrap_or(false),
    )
}

/// How much of the starred IPTV lineup has a guide, and which favorites are
/// gaps. `station_ids` is the caller's favorite set (the page reads it).
#[tauri::command]
pub fn iptv_epg_coverage(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    station_ids: Vec<String>,
) -> Result<crate::iptv_epg::EpgCoverageDto, String> {
    let catalog = crate::iptv_catalog::catalog(&app)?;
    crate::iptv_epg::coverage(&state.store, &catalog, &station_ids)
}

/// Read-only EPG availability for catalog stations, including non-favorites.
#[tauri::command]
pub fn iptv_epg_availability(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    station_ids: Vec<String>,
) -> Result<crate::iptv_epg::EpgAvailabilityDto, String> {
    let catalog = crate::iptv_catalog::catalog(&app)?;
    crate::iptv_epg::availability(&state.store, &catalog, &station_ids)
}

/// Guide channels a favorite could be pointed at, best first (the picker).
#[tauri::command]
pub fn iptv_epg_candidates(
    state: tauri::State<AppState>,
    app: crate::AppHandle,
    station_id: String,
) -> Result<crate::iptv_epg::EpgCandidatesDto, String> {
    let catalog = crate::iptv_catalog::catalog(&app)?;
    crate::iptv_epg::candidates(&state.store, &catalog, &station_id)
}

/// Point a favorite at a hand-picked guide channel (None clears it). The
/// caller refreshes that station afterwards so its rows land immediately.
#[tauri::command]
pub fn iptv_epg_map_set(
    state: tauri::State<AppState>,
    station_id: String,
    sd_station: Option<String>,
    lineup: Option<String>,
    label: Option<String>,
) -> Result<(), String> {
    let station_id = station_id.trim();
    if station_id.is_empty() {
        return Err("station_id is required".into());
    }
    match sd_station.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sd) => state.store.epg_map_set(
            station_id,
            sd,
            lineup.as_deref().unwrap_or_default().trim(),
            label.as_deref(),
        ),
        None => state.store.epg_map_delete(station_id),
    }
}

/// Guide artwork for the recording library: the SHOW's poster (`<programme>
/// <icon>`), so the grid shows what is on instead of the channel's network
/// logo. One entry per query, `None` where the stored guide can't answer.
#[tauri::command]
pub fn iptv_epg_show_art(
    state: tauri::State<'_, AppState>,
    queries: Vec<crate::iptv_epg::ShowArtQuery>,
) -> Result<Vec<Option<String>>, String> {
    crate::iptv_epg::show_art(&state.store, &queries)
}

/// Drop stored guide rows for channels that are no longer favorites.
#[tauri::command]
pub fn iptv_epg_forget(
    state: tauri::State<'_, AppState>,
    station_ids: Vec<String>,
) -> Result<(), String> {
    state.store.epg_forget(&station_ids)
}

/// Oldest guide refresh stamp across the stations (`None` = never collected).
#[tauri::command]
pub fn iptv_epg_last_refresh(
    state: tauri::State<'_, AppState>,
    station_ids: Vec<String>,
) -> Result<Option<i64>, String> {
    state.store.epg_oldest_refresh(&station_ids)
}

#[cfg(test)]
mod tests {
    /// A page a person (or a model) names, folded onto the route the app
    /// actually declares — and an unknown word refused rather than guessed at.
    #[test]
    fn a_route_is_what_the_app_declares() {
        assert_eq!(super::canonical_route("IPTV"), Some("/iptv"));
        assert_eq!(super::canonical_route("/iptv/"), Some("/iptv"));
        assert_eq!(
            super::canonical_route("my recordings"),
            Some("/iptv/recordings")
        );
        assert_eq!(
            super::canonical_route("https://box:8780/youtube?x=1"),
            Some("/youtube")
        );
        assert_eq!(super::canonical_route("home"), Some("/"));
        assert_eq!(super::canonical_route("nowhere at all"), None);
        assert_eq!(super::canonical_route("  "), None);
    }

    #[test]
    fn a_playback_action_folds_onto_the_one_the_player_obeys() {
        assert_eq!(super::canonical_playback_action("PLAY"), Some("resume"));
        assert_eq!(super::canonical_playback_action(" pause "), Some("pause"));
        assert_eq!(super::canonical_playback_action("unmute"), Some("unmute"));
        assert_eq!(
            super::canonical_playback_action("volume up"),
            Some("volume_up")
        );
        assert_eq!(super::canonical_playback_action("skip"), None);
    }

    #[test]
    fn a_split_text_model_pin_set_collapses_to_the_one_choice_about_offers() {
        use std::collections::BTreeMap;
        let pins = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(task, model)| (task.to_string(), model.to_string()))
                .collect::<BTreeMap<String, String>>()
        };

        // The same model on all four IS the one choice: kept, with nothing
        // else touched.
        let agreed = pins(&[
            ("live", "a"),
            ("analysis", "a"),
            ("chapters", "a"),
            ("tools", "a"),
            ("vision", "v"),
        ]);
        let (kept, dropped) = super::collapse_text_pins(&agreed);
        assert_eq!(dropped, 0);
        assert_eq!(kept, agreed);

        // A split, or a pin covering only some of the jobs, is not a choice
        // the panel can show: all four follow the app-wide model again.
        let split = pins(&[("analysis", "a"), ("chapters", "b"), ("vision", "v")]);
        let (collapsed, dropped) = super::collapse_text_pins(&split);
        assert_eq!(dropped, 2);
        assert_eq!(collapsed.get("vision").map(String::as_str), Some("v"));
        assert_eq!(collapsed.get("analysis"), None);
        assert_eq!(collapsed.get("chapters"), None);

        // One job pinned alone is still a split (the other three would use
        // another model).
        let single = pins(&[("tools", "a")]);
        assert_eq!(super::collapse_text_pins(&single).1, 1);

        // Nothing pinned at all is a no-op.
        assert_eq!(super::collapse_text_pins(&BTreeMap::new()).1, 0);
    }

    use super::{
        ai_meta_sidecar, asset_encode, asset_playback_url, asset_url_shape, embed_with_cache,
        extract_thumb_frames, parse_app_window_url, parse_external_link, parse_vtt_cues,
        is_remote_action, poster_sweep_candidate, pref_flag, radio_scan_status_json, rank_similar,
        read_ai_meta, recording_path, resolve_capture_in, semantic_search_in, similar_text,
        similarity_in, split_transcript_cue, thumb_path_for, transcript_chunks, tuner_setup,
        write_ai_meta,
    };

    /// A cleared switch is ABSENT, not off. The shell wrote `""` for "automatic"
    /// once and read it back as a deliberate NO: About showed the Live TV
    /// transcode off while the box was transcoding to H.264, and the startup
    /// restore pinned it off for the next launch (bench 2026-11-14, 0.2.617).
    #[test]
    fn a_cleared_switch_is_not_an_off_one() {
        assert_eq!(pref_flag(None), None);
        assert_eq!(pref_flag(Some(String::new())), None);
        assert_eq!(pref_flag(Some("  ".into())), None);
        assert_eq!(pref_flag(Some("1".into())), Some(true));
        assert_eq!(pref_flag(Some("on".into())), Some(true));
        assert_eq!(pref_flag(Some("0".into())), Some(false));
        // Anything else somebody wrote is an explicit off, never silence.
        assert_eq!(pref_flag(Some("maybe".into())), Some(false));
    }

    /// `play_recording_on_screen` presses a button in the library; it must not
    /// become "open any path on this host", so the folder is the fence — and a
    /// `..` (or a symlink) that resolves outside is refused, not normalised.
    #[test]
    fn a_play_request_cannot_leave_the_recordings_folder() {
        let dir = std::env::temp_dir().join(format!("thedorey-play-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Bull")).unwrap();
        let capture = dir.join("Bull").join("Bull_ep1.mp4");
        std::fs::write(&capture, b"x").unwrap();
        let outside = std::env::temp_dir()
            .join(format!("thedorey-play-outside-{}.mp4", std::process::id()));
        std::fs::write(&outside, b"x").unwrap();

        // A capture the library holds, by its absolute path (what the shell
        // and the web layer both carry).
        assert_eq!(
            resolve_capture_in(&dir, capture.to_str().unwrap()).unwrap(),
            capture.canonicalize().unwrap()
        );

        // A `..` out of the folder, and a file that does not exist.
        let escape = dir.join("..").join(outside.file_name().unwrap());
        let err = resolve_capture_in(&dir, escape.to_str().unwrap()).unwrap_err();
        assert!(err.contains("outside the recordings folder"), "{err}");
        assert!(resolve_capture_in(&dir, dir.join("nope.mp4").to_str().unwrap()).is_err());
        assert!(resolve_capture_in(&dir, "   ").is_err());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&outside);
    }

    /// A LAN client may press buttons, never type. The allowlist is the whole
    /// guard on `remote_key`, so pin both sides of it: every action the phone
    /// page offers, and a refusal for everything a keyboard could send.
    #[test]
    fn the_phone_remote_only_presses_buttons_a_remote_has() {
        for action in [
            "up", "down", "left", "right", "enter", "back", "home", "play_pause", "stop",
            "captions", "guide", "mute", "volume_up", "volume_down",
        ] {
            assert!(is_remote_action(action), "{action} is a remote button");
        }
        // Anything that would let a LAN client type into the app.
        for action in ["a", "F2", "ArrowUp", "Escape", "toString", ""] {
            assert!(!is_remote_action(action), "{action} must be refused");
        }
    }

    /// The radio scan poll payload is the UI's progress source (seconds of the
    /// sweep budget while sweeping, candidate count while naming, plus the
    /// zero-carrier notice). Pin every key the TS interface reads.
    #[test]
    fn radio_scan_status_wire_keys_match_the_ui() {
        let job = crate::radio_ota::RadioScanJob {
            phase: "sweeping".into(),
            current_khz: 0,
            done: 12,
            total: 90,
            found: 2,
            reaped: 1,
            notice: Some("Scan stopped — nothing was saved.".into()),
            error: None,
        };
        let json = radio_scan_status_json(Some(job)).expect("a job yields a payload");
        for key in [
            "phase",
            "currentKhz",
            "total",
            "done",
            "found",
            "reaped",
            "notice",
            "error",
        ] {
            assert!(json.get(key).is_some(), "missing wire key '{key}': {json}");
        }
        assert!(
            json.get("current_khz").is_none(),
            "no snake_case at the wire: {json}"
        );
        assert!(radio_scan_status_json(None).is_none(), "no job, no payload");
    }

    #[test]
    fn tuner_setup_lists_the_inventory_consistently() {
        let rows = tuner_setup();
        let names: Vec<&str> = rows.iter().map(|r| r.tool.as_str()).collect();
        assert_eq!(
            names,
            ["tsp", "rtl_test", "rtl_fm", "rtl_power", "nrsc5", "redsea"]
        );
        for row in &rows {
            assert_eq!(
                row.found,
                crate::win_tuner::resolve_tool(&row.tool).is_some(),
                "{} must self-match the tool probe",
                row.tool
            );
        }
    }

    #[test]
    fn asset_url_matches_the_platform_scheme() {
        // The whole point: WebView2 cannot fetch `asset://` at all, so the
        // Windows shape must be the http asset host (wry's twin handler),
        // while the other webviews keep the custom scheme. A path with both
        // a drive colon and backslashes must stay fully encoded either way.
        let encoded = asset_encode(r"C:\Users\derek\Music\live\live.m3u8");
        assert_eq!(encoded, "C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8");
        assert_eq!(
            asset_url_shape(true, &encoded),
            "http://asset.localhost/C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8"
        );
        assert_eq!(
            asset_url_shape(false, &encoded),
            "asset://localhost/C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8"
        );
        // The live shape follows the host's own webview.
        let live = asset_playback_url(std::path::Path::new("/tmp/live/live.m3u8"));
        if cfg!(windows) {
            assert!(live.starts_with("http://asset.localhost/"), "{live}");
        } else {
            assert!(live.starts_with("asset://localhost/"), "{live}");
        }
    }

    #[test]
    fn app_window_accepts_allow_listed_https() {
        assert_eq!(
            parse_app_window_url("https://www.netflix.com").unwrap(),
            "https://www.netflix.com/"
        );
        assert!(parse_app_window_url("https://pluto.tv/tv").is_ok());
        assert!(parse_app_window_url("https://www.peacocktv.com/").is_ok());
        assert!(parse_app_window_url("https://watch.paramountplus.com/show").is_ok());
        assert!(parse_app_window_url("https://www.hulu.com/").is_ok());
        assert!(parse_app_window_url("https://www.disneyplus.com/").is_ok());
        assert!(parse_app_window_url("https://www.primevideo.com/").is_ok());
        assert!(parse_app_window_url("https://www.max.com/").is_ok());
        assert!(parse_app_window_url("https://tv.apple.com/").is_ok());
    }

    #[test]
    fn a_remote_drives_an_open_browser_window_and_home_closes_it() {
        assert_eq!(super::in_app_browser_action("up"), Some("scroll-up"));
        assert_eq!(super::in_app_browser_action("back"), Some("back-or-close"));
        assert_eq!(super::in_app_browser_action("home"), Some("close"));
        assert_eq!(super::in_app_browser_action("captions"), None);
    }

    #[test]
    fn app_window_rejects_non_https() {
        assert!(parse_app_window_url("http://www.netflix.com").is_err());
        assert!(parse_app_window_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn app_window_rejects_non_allow_listed_hosts() {
        // exact host not on the list
        assert!(parse_app_window_url("https://www.youtube.com/").is_err());
        // lookalikes: prefix and suffix tricks
        assert!(parse_app_window_url("https://evil-netflix.com/").is_err());
        assert!(parse_app_window_url("https://netflix.com.evil.io/").is_err());
        // subdomain OF an allowed host is fine
        assert!(parse_app_window_url("https://watch.pluto.tv/x").is_ok());
    }

    #[test]
    fn app_window_rejects_garbage() {
        assert!(parse_app_window_url("not a url").is_err());
        assert!(parse_app_window_url("").is_err());
    }

    #[test]
    fn external_links_accept_web_and_mail_schemes() {
        assert_eq!(
            parse_external_link("https://example.com/article?id=1").unwrap(),
            "https://example.com/article?id=1"
        );
        assert!(parse_external_link("http://127.0.0.1:8081/").is_ok());
        assert!(parse_external_link("  https://example.com/  ").is_ok());
        assert!(parse_external_link("mailto:news@example.com").is_ok());
    }

    #[test]
    fn external_links_reject_non_web_schemes() {
        // Feed HTML is untrusted: never hand the OS a local file, inline data
        // or a script/custom scheme to execute.
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ms-settings:",
            "not a url",
            "",
        ] {
            assert!(parse_external_link(bad).is_err(), "{bad} must be refused");
        }
    }

    /// Playback captions come from the whisper sidecar: cue ids, settings and
    /// styling must not leak into the words on screen.
    #[test]
    fn vtt_cues_carry_times_and_plain_text() {
        let vtt = "WEBVTT\n\nNOTE generated by whisper\n\n\
            1\n00:00:01.500 --> 00:00:04.000 align:start position:0%\n\
            <c>Hello</c> there &amp; welcome\n\n\
            00:01:02.250 --> 00:01:05.000\nSecond cue speaks\n";
        let cues = parse_vtt_cues(vtt);
        assert_eq!(cues.len(), 2, "{cues:?}");
        assert_eq!(cues[0].start_ms, 1500);
        assert_eq!(cues[0].end_ms, 4000);
        assert_eq!(cues[0].text, "Hello there & welcome");
        assert_eq!(cues[1].start_ms, 62_250);
        assert_eq!(cues[1].text, "Second cue speaks");
        assert!(parse_vtt_cues("WEBVTT\n").is_empty());
    }

    /// Whisper cues group into fixed-size chunks; each chunk carries the cue
    /// of its first line so a semantic hit points at a playable moment.
    #[test]
    fn transcript_chunks_keep_the_first_cue_time() {
        let lines: Vec<String> = (0..8)
            .map(|i| format!("[00:{:02}:00.000] line {i}", i))
            .collect();
        let chunks = transcript_chunks(&lines.join("\n\n")); // blank lines ignored
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].0, "00:00:00.000");
        assert_eq!(chunks[0].1, "line 0 line 1 line 2 line 3 line 4 line 5");
        assert_eq!(chunks[1].0, "00:06:00.000");
        assert_eq!(split_transcript_cue("[01:02] hi").0, "01:02");
        assert_eq!(split_transcript_cue("no cue").1, "no cue");
        assert!(transcript_chunks("  \n \n").is_empty());
    }

    /// Ranking is by the injected embedder, not by keywords: the query
    /// "highway slowdowns" must find the traffic capture, while the weather
    /// capture (zero similarity) is filtered rather than shown at score 0.
    #[test]
    fn semantic_search_ranks_by_embedding_and_survives_bad_input() {
        let dir = std::env::temp_dir().join(format!("thedorey-sem-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let write = |stem: &str, body: &str| {
            std::fs::write(dir.join(format!("{stem}.txt")), body).unwrap();
            std::fs::write(dir.join(format!("{stem}.mp4")), b"").unwrap();
        };
        write(
            "A_weather",
            "[00:00:05.000] Sunny and warm all week.\n[00:00:20.000] Highs near ninety.",
        );
        write(
            "B_traffic",
            "[00:01:00.000] Traffic is heavy on Interstate 10.\n[00:01:20.000] Expect delays.",
        );
        write(
            "C_orphan",
            "[00:00:01.000] orphan transcript with no capture",
        );
        std::fs::remove_file(dir.join("C_orphan.mp4")).unwrap();

        let fake = |texts: &[String]| {
            Ok(texts
                .iter()
                .map(|t| {
                    let t = t.to_lowercase();
                    if t.contains("traffic") || t.contains("highway") || t.contains("interstate") {
                        vec![0.0, 1.0]
                    } else if t.contains("sunny") || t.contains("weather") {
                        vec![1.0, 0.0]
                    } else {
                        vec![0.5, 0.5]
                    }
                })
                .collect())
        };
        let hits = semantic_search_in(&dir, "highway slowdowns", fake, 10).unwrap();
        assert_eq!(
            hits.len(),
            1,
            "weather must score below the floor: {hits:?}"
        );
        assert_eq!(hits[0].file_name, "B_traffic.mp4");
        assert_eq!(hits[0].ts, "00:01:00.000");
        assert!(hits[0].text.contains("Interstate 10"));
        assert!(hits[0].score > 0.99);
        assert!(hits[0].file_path.ends_with("B_traffic.mp4"));

        // Empty query never calls the model; a broken embedder is surfaced.
        let never = |_: &[String]| -> Result<Vec<Vec<f32>>, String> {
            panic!("empty query must not embed")
        };
        assert!(semantic_search_in(&dir, "   ", never, 10)
            .unwrap()
            .is_empty());
        let broken = |_: &[String]| Err("model not pulled".to_string());
        let err = semantic_search_in(&dir, "traffic", broken, 10).unwrap_err();
        assert!(err.contains("model not pulled"), "{err}");
        // Limit is clamped, not trusted.
        let hits = semantic_search_in(&dir, "traffic", fake, 0).unwrap();
        assert_eq!(hits.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two writers share `<capture>.ai.json` (the metadata prompt and the
    /// automatic pipeline). A document that carries no summary must not erase
    /// the one the library is already displaying — but a document that DOES
    /// carry one (a deliberate re-run) wins.
    #[test]
    fn an_ai_document_rewrite_keeps_the_pipeline_summary() {
        let dir = std::env::temp_dir().join(format!("thedorey-ai-merge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("Show.mp4");
        std::fs::write(&media, b"x").unwrap();

        let mut pipeline = crate::ollama::RecordingAiMeta::default();
        pipeline.transcript_summary = Some("The council funded a library.".into());
        pipeline.analysis = Some("Topics:\n- library".into());
        write_ai_meta(&media, pipeline).unwrap();

        // A re-tag carries tags only: the summary and analysis survive.
        let mut retag = crate::ollama::RecordingAiMeta::default();
        retag.topics = vec!["library".into()];
        let saved = write_ai_meta(&media, retag).unwrap();
        assert_eq!(
            saved.transcript_summary.as_deref(),
            Some("The council funded a library.")
        );
        assert_eq!(saved.analysis.as_deref(), Some("Topics:\n- library"));
        assert_eq!(saved.topics, vec!["library".to_string()]);
        // ... and it is on disk, not just in the answer.
        let on_disk = read_ai_meta(&media).expect("sidecar");
        assert_eq!(on_disk.analysis.as_deref(), Some("Topics:\n- library"));

        let mut rerun = crate::ollama::RecordingAiMeta::default();
        rerun.transcript_summary = Some("A fresh summary.".into());
        assert_eq!(
            write_ai_meta(&media, rerun)
                .unwrap()
                .transcript_summary
                .as_deref(),
            Some("A fresh summary.")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Real Ollama: the metadata command writes `<capture>.ai.json`, the
    /// loader reads it back, and a second call is served from the sidecar
    /// (cached, no second model run).
    ///   cargo test --lib metadata_sidecar -- --ignored --test-threads=1
    #[test]
    #[ignore = "needs a local Ollama with a chat model"]
    fn live_metadata_sidecar_roundtrip() {
        let dir = std::env::temp_dir().join(format!("thedorey-ai-sidecar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("Morning_Show_1792420980115.mp4");
        std::fs::write(&media, b"not really media").unwrap();
        let path = media.to_string_lossy().into_owned();
        let transcript = "[00:00:05.000] The council voted to fund the new library.\n\
[00:00:20.000] Traffic is heavy on Interstate 10.\n\
[00:00:35.000] This break is brought to you by Bob's Auto Parts.";

        let first = tauri::async_runtime::block_on(super::ollama_recording_metadata(
            path.clone(),
            Some(transcript.to_string()),
            None,
            Some(false),
        ))
        .expect("metadata command");
        assert!(!first.cached);
        assert!(!first.meta.is_empty());
        let sidecar = std::path::Path::new(&first.sidecar_path);
        assert!(
            sidecar.is_file(),
            "sidecar must be on disk: {}",
            first.sidecar_path
        );
        assert!(
            first.sidecar_path.ends_with(".mp4.ai.json"),
            "{}",
            first.sidecar_path
        );

        let loaded = tauri::async_runtime::block_on(super::recording_ai_meta_load(path.clone()))
            .expect("load command")
            .expect("sidecar parses");
        assert_eq!(loaded.summary, first.meta.summary);
        assert_eq!(loaded.topics, first.meta.topics);

        let second = tauri::async_runtime::block_on(super::ollama_recording_metadata(
            path,
            None,
            None,
            Some(false),
        ))
        .expect("cached metadata command");
        assert!(second.cached, "second call must reuse the sidecar");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Real ffmpeg + the installed vision model: sample frames from a
    /// generated 10 s clip, let the model pick/caption one, and prove an
    /// audio-only capture fails with an honest message instead of a blank
    /// "thumbnail".
    ///   cargo test --lib thumbnail -- --ignored --test-threads=1
    #[test]
    #[ignore = "needs ffmpeg and a vision model in local Ollama"]
    fn live_thumbnail_samples_a_real_video() {
        use base64::Engine as _;
        let dir = std::env::temp_dir().join(format!("thedorey-thumb-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("sample.mp4");
        let made = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
            .arg("testsrc=size=320x240:rate=10:duration=10")
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(&video)
            .status();
        let Ok(status) = made else {
            eprintln!("skipped: ffmpeg not available");
            return;
        };
        assert!(status.success(), "could not synthesize the test clip");

        let frames = extract_thumb_frames(&video, &dir).expect("frames from a video");
        assert_eq!(frames.len(), 5, "one frame per sample point: {frames:?}");
        for frame in &frames {
            assert!(
                frame.metadata().unwrap().len() > 1000,
                "{} is empty",
                frame.display()
            );
        }
        let payloads: Vec<String> = frames
            .iter()
            .map(|f| base64::engine::general_purpose::STANDARD.encode(std::fs::read(f).unwrap()))
            .collect();
        let choice = crate::ollama::choose_thumbnail_frame(&payloads, None)
            .expect("vision model must choose a frame");
        assert!(choice.index < frames.len());
        assert!(
            !choice.caption.trim().is_empty(),
            "caption must describe the frame"
        );

        // Audio-only: no video stream, so the action must explain itself.
        let audio = dir.join("audio.mp4");
        let made = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=3"])
            .args(["-c:a", "aac"])
            .arg(&audio)
            .status();
        if let Ok(status) = made {
            if status.success() {
                let err = extract_thumb_frames(&audio, &dir).unwrap_err();
                assert!(err.contains("audio-only"), "{err}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A second search embeds only the texts it has not seen, and assembles
    /// results in request order (chunk↔score alignment is the ranking).
    #[test]
    fn embedding_cache_reembeds_only_new_text() {
        use std::sync::Mutex;
        let batches: Mutex<Vec<Vec<String>>> = Mutex::new(Vec::new());
        let fake = |texts: &[String], _model: Option<&str>| {
            batches.lock().unwrap().push(texts.to_vec());
            Ok(texts
                .iter()
                .map(|t| vec![t.chars().count() as f32, 1.0])
                .collect())
        };
        let model = format!("test-embed-{}", std::process::id());
        let first =
            embed_with_cache(&["alpha".to_string(), "beta".to_string()], &model, fake).unwrap();
        assert_eq!(first.len(), 2);

        // beta is cached: only gamma goes to the model, and the returned
        // vectors stay in [beta, gamma] order.
        let second =
            embed_with_cache(&["beta".to_string(), "gamma".to_string()], &model, fake).unwrap();
        assert_eq!(second.len(), 2);
        assert_eq!(second[0], first[1]);
        assert_eq!(second[1], vec![5.0, 1.0]);
        let batches = batches.into_inner().unwrap();
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[1], vec!["gamma".to_string()]);
    }

    /// "More like this" embeds the model's catalogue text (not the
    /// filename), and an untagged capture still contributes its stem.
    #[test]
    fn similar_text_prefers_catalogue_over_filename() {
        let meta = crate::ollama::RecordingAiMeta {
            title: Some("Morning News".into()),
            summary: Some("Weather and a council vote.".into()),
            topics: vec!["traffic".into()],
            tags: vec!["local".into()],
            people: vec!["Ana Ruiz".into()],
            places: vec!["Phoenix".into()],
            organizations: vec!["City Council".into()],
            ..Default::default()
        };
        let text = similar_text(Some(&meta), "2026-10-18_07-00_KNXV.mp4");
        for needle in [
            "Morning News",
            "council vote",
            "traffic",
            "local",
            "Ana Ruiz",
            "Phoenix",
            "City Council",
        ] {
            assert!(text.contains(needle), "missing {needle}: {text}");
        }
        assert!(
            !text.contains("2026-10-18"),
            "filename must not leak in: {text}"
        );

        assert_eq!(similar_text(None, "Rock_Show-42"), "Rock Show 42");
        assert_eq!(
            similar_text(Some(&Default::default()), "Rock_Show"),
            "Rock Show"
        );
    }

    /// Ranking is score-descending, deterministic on ties, and truncates.
    #[test]
    fn similar_ranking_is_ordered_and_bounded() {
        assert_eq!(
            rank_similar(&[0.2, 0.9, 0.9, 0.5], 2),
            vec![(1, 0.9), (2, 0.9)]
        );
        assert_eq!(rank_similar(&[0.2, 0.9], 5), vec![(1, 0.9), (0, 0.2)]);
        assert!(rank_similar(&[], 3).is_empty());
    }

    /// End-to-end over a temp library: only sidecar'd siblings are ranked,
    /// the target is excluded, and an injected embedder keeps it offline.
    #[test]
    fn similar_ranks_tagged_siblings_and_honours_limit() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-similar-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, meta: serde_json::Value| {
            std::fs::write(dir.join(name), b"x").unwrap();
            std::fs::write(dir.join(format!("{name}.ai.json")), meta.to_string()).unwrap();
        };
        write(
            "news-a.mp4",
            serde_json::json!({ "title": "Morning News", "topics": ["news", "traffic"] }),
        );
        write(
            "news-b.mp4",
            serde_json::json!({ "title": "Evening News", "topics": ["news", "weather"] }),
        );
        write(
            "music-c.mp4",
            serde_json::json!({ "title": "Late Night Jazz", "topics": ["music"] }),
        );
        // Untagged capture: no sidecar, so it cannot be compared.
        std::fs::write(dir.join("untagged-d.mp4"), b"x").unwrap();
        // Corrupt sidecar: reads as absent rather than ranking garbage.
        std::fs::write(dir.join("broken-e.mp4"), b"x").unwrap();
        std::fs::write(dir.join("broken-e.mp4.ai.json"), b"not json").unwrap();

        let embed = |texts: &[String]| {
            Ok(texts
                .iter()
                .map(|t| {
                    let t = t.to_lowercase();
                    if t.contains("news") {
                        vec![1.0, 0.0]
                    } else if t.contains("music") || t.contains("jazz") {
                        vec![0.0, 1.0]
                    } else {
                        vec![0.5, 0.5]
                    }
                })
                .collect())
        };

        let target = dir.join("news-a.mp4");
        let hits = similarity_in(&dir, &target, 6, embed).unwrap();
        assert_eq!(hits.len(), 2, "untagged/corrupt/target excluded: {hits:?}");
        assert_eq!(hits[0].file_name, "news-b.mp4");
        assert!(
            hits[0].score > 0.99,
            "same topic must win: {}",
            hits[0].score
        );
        assert_eq!(hits[1].file_name, "music-c.mp4");
        assert!(
            hits[1].score < 0.01,
            "unrelated must score ~0: {}",
            hits[1].score
        );

        let limited = similarity_in(&dir, &target, 1, embed).unwrap();
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].file_name, "news-b.mp4");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Sidecars sit next to the capture and paths are absolute-only, the
    /// same guard the transcript reader uses (no relative or `..` input).
    #[test]
    fn ai_sidecars_are_adjacent_and_paths_are_guarded() {
        let media = std::env::temp_dir().join("Show_123.mp4");
        assert!(ai_meta_sidecar(&media)
            .to_string_lossy()
            .ends_with("Show_123.mp4.ai.json"));
        assert!(thumb_path_for(&media)
            .to_string_lossy()
            .ends_with("Show_123.thumb.jpg"));

        assert!(recording_path("   ").is_err());
        assert!(recording_path("relative/Show.mp4").is_err());
        assert!(recording_path("C:\\rec\\..\\Windows\\x.mp4").is_err());
        let absolute = media.to_string_lossy().into_owned();
        assert_eq!(recording_path(&absolute).unwrap(), media);
    }

    /// The sweeper's rule: only a finished VIDEO capture that has neither a
    /// frame nor an AI thumbnail is worth an ffmpeg seek.
    #[test]
    fn only_video_captures_without_any_image_get_a_poster_frame() {
        fn row(path: &str, kind: &str, status: Option<&str>) -> crate::store::LibraryRecording {
            crate::store::LibraryRecording {
                file_path: path.into(),
                kind: kind.into(),
                title: Some("Movie Night".into()),
                channel: Some("WXYZ".into()),
                started_at: "2026-10-01T12:00:00Z".into(),
                duration_seconds: Some(1800),
                size_bytes: Some(1000),
                container: Some("mkv".into()),
                status: status.map(str::to_string),
                error: None,
                genre: None,
            }
        }

        let dir =
            std::env::temp_dir().join(format!("thedorey-poster-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("Show.mkv");
        std::fs::write(&media, b"fake").unwrap();
        let path = media.to_string_lossy().to_string();

        assert!(poster_sweep_candidate(&row(&path, "tv", Some("completed"))));
        // An existing frame (or the AI's chosen thumbnail) is the answer.
        std::fs::write(dir.join("Show.poster.jpg"), b"jpg").unwrap();
        assert!(!poster_sweep_candidate(&row(
            &path,
            "tv",
            Some("completed")
        )));
        std::fs::remove_file(dir.join("Show.poster.jpg")).unwrap();
        std::fs::write(dir.join("Show.thumb.jpg"), b"jpg").unwrap();
        assert!(!poster_sweep_candidate(&row(
            &path,
            "tv",
            Some("completed")
        )));
        std::fs::remove_file(dir.join("Show.thumb.jpg")).unwrap();

        // Audio has no frame, a failed capture has nothing to show, and a
        // path that is gone must not even be probed.
        assert!(!poster_sweep_candidate(&row(
            &path,
            "radio-ts",
            Some("completed")
        )));
        assert!(!poster_sweep_candidate(&row(&path, "tv", Some("failed"))));
        assert!(!poster_sweep_candidate(&row(
            &dir.join("gone.mkv").to_string_lossy(),
            "tv",
            Some("completed"),
        )));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------------------------------------------------------------------------
// Upcoming guide (the /upcoming page)
// ---------------------------------------------------------------------------

/// The next `days` of the user's own lineup, grouped by title. Read-only: the
/// capture is never written and no model is involved.
///
/// "The user's lineup" is resolved here: a saved OTA mapping makes a broadcast
/// channel theirs, and a starred catalog station makes a streaming channel
/// theirs. Airings on any other channel — the capture holds every lineup the
/// account does, including streaming packages this box cannot play — are not
/// read at all, which is what keeps the page free of "no stream" rows.
#[tauri::command]
pub fn upcoming_guide(
    app: crate::AppHandle,
    state: tauri::State<'_, AppState>,
    days: Option<u32>,
    kind: Option<String>,
    genre: Option<String>,
    rating: Option<String>,
    query: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<crate::upcoming_guide::UpcomingGuide, String> {
    let catalog = crate::iptv_catalog::catalog(&app).ok();
    let mappings = state.store.station_mappings_list().unwrap_or_default();
    let lineup = crate::upcoming_guide::followed_streams(&state.store, catalog.as_deref());
    let filters = crate::upcoming_guide::Filters {
        kind,
        genre,
        rating,
        query,
    };
    crate::upcoming_guide::load(
        days.unwrap_or(14),
        &filters,
        offset.unwrap_or(0),
        limit.unwrap_or(crate::upcoming_guide::PAGE_DEFAULT),
        &mappings,
        catalog.as_deref(),
        &lineup,
    )
}

#[tauri::command]
pub async fn youtube_categories(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    refresh: Option<bool>,
) -> Result<Vec<crate::youtube::YoutubeCategory>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::categories(&state.store, &app_data, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn youtube_browse(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    category_id: String,
    title: Option<String>,
    refresh: Option<bool>,
    page_token: Option<String>,
) -> Result<crate::youtube::YoutubeBrowse, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::browse(
        &state.store,
        &app_data,
        &category_id,
        &title.unwrap_or_default(),
        refresh.unwrap_or(false),
        page_token.as_deref(),
    )
    .await
}

/// One page of a followed channel's uploads. One quota unit per page, kept for a
/// day — a Load-more press is not a search, so it costs a hundredth of one.
#[tauri::command]
pub async fn youtube_channel_episodes(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    channel_id: String,
    title: Option<String>,
    refresh: Option<bool>,
    page_token: Option<String>,
) -> Result<crate::youtube::YoutubeEpisodes, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::episodes(
        &state.store,
        &app_data,
        &channel_id,
        &title.unwrap_or_default(),
        refresh.unwrap_or(false),
        page_token.as_deref(),
    )
    .await
}

/// Analyse one episode. The model turn is a blocking call inside an async
/// command exactly as `car_analysis::analyse` does it, so the fetch is awaited
/// first and the turn happens once, on this command's own thread.
#[tauri::command]
pub async fn youtube_episode_analyse(
    state: tauri::State<'_, AppState>,
    app: crate::AppHandle,
    video_id: String,
    channel: Option<String>,
    force: Option<bool>,
) -> Result<crate::youtube::YoutubeEpisodeAnalysis, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::youtube::analyse_episode(
        &state.store,
        &app_data,
        &video_id,
        &channel.unwrap_or_default(),
        force.unwrap_or(false),
    )
    .await
}

/// What this box already knows about one episode: read-only, no model, no quota.
#[tauri::command]
pub fn youtube_episode_analysis(
    app: crate::AppHandle,
    video_id: String,
) -> Result<Option<crate::youtube::YoutubeEpisodeAnalysis>, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::youtube::analysis(&app_data, &video_id))
}

/// Transcribe one episode's own SPOKEN audio.
///
/// Two long, blocking halves — an external download and a whisper batch — so the
/// whole thing runs off the async runtime exactly as `recording_transcribe`
/// does. YouTube publishes no captions to anybody but the video's owner, which
/// is why the sound track itself is the only route to the words; a box with no
/// downloader answers one sentence saying so rather than a silent failure.
#[tauri::command]
pub async fn youtube_episode_transcribe(
    app: crate::AppHandle,
    video_id: String,
    force: Option<bool>,
) -> Result<crate::youtube::YoutubeTranscript, String> {
    use tauri::Manager;
    let app_data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::youtube::transcribe_episode(&app_data, &video_id, force.unwrap_or(false))
    })
    .await
    .map_err(|e| format!("transcribe task failed: {e}"))?
}
