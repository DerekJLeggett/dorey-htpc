//! Which catalog streams this browser engine cannot decode, probed ahead of
//! time so the grid can say so BEFORE a viewer waits through a conversion.
//!
//! The IPTV grid's conversion chip used to have one source: what happened the
//! last time the channel was opened (hls.js dropped an AC-3/E-AC-3 audio PID or
//! an MPEG-2 video PID and the shell re-encoded it). That is the truth, but it
//! only arrives AFTER somebody has sat through the wait — the first viewer of
//! an MPEG-2 channel sees a black screen and a "Converting…" overlay with
//! nothing to explain it. The streams themselves say which they are, and
//! ffprobe can read that from the master/media playlist without playing
//! anything.
//!
//! So this module probes the user's OWN lineup (favourites, every profile) in
//! the background and records what each stream carries. A channel whose video
//! or audio no browser can decode gets a note the grid renders as
//! `MPEG-2 → H.264` before its first play; a channel that probed clean gets a
//! `direct` marker instead, which carries no badge — it only stops the next
//! pass from re-probing it.
//!
//! Deliberate limits:
//!
//! * Only the lineup, never the whole catalog: 10k stations at ~3-10 s each is
//!   hours of somebody else's bandwidth for rows nobody will open.
//! * HEVC is NOT called unplayable. Chromium/MSE plays it on hardware that
//!   advertises support and not otherwise, so a badge would be a coin flip —
//!   the runtime drop is what decides, and the observed note still covers it.
//! * A note expires (`NOTE_TTL_MS`): a head-end that switches to H.264 must not
//!   wear last month's label, and the next pass re-probes it.
//! * Probes are COOKIE-FREE and use the static UA, like every other outbound
//!   media request in this app.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::iptv_catalog::Catalog;
use crate::store::Store;

/// The notes live beside the other per-install caches (artwork, defects).
pub const NOTES_FILE: &str = "stream-codecs.json";
/// A probe is a fact about the stream, not a verdict for ever.
pub const NOTE_TTL_MS: i64 = 14 * 24 * 3600 * 1000;
/// Bound on the document (the lineup is ~150 rows today, but a user can star
/// far more than that).
const MAX_ENTRIES: usize = 2000;
/// How many streams one pass may probe. A pass runs every 12 h, so a big
/// lineup fills in over a few passes instead of hammering providers at once.
const MAX_PER_PASS: usize = 240;
const WORKERS: usize = 6;
/// ffprobe reads a playlist and its first segment; 20 s is generous for a feed
/// that answers at all, and a feed that does not is not worth waiting on.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const PASS_INTERVAL: Duration = Duration::from_secs(12 * 3600);
const START_DELAY: Duration = Duration::from_secs(90);
const WORKER_ENV_OFF: &str = "THEDOREY_STREAM_CODECS";

/// Video codecs no browser's MSE can decode, so hls.js has no remuxer and
/// drops the PID: the channel plays sound over a black picture.
///
/// `mpeg4` is MPEG-4 Part 2 (ffprobe's name for it — H.264 comes back as
/// `h264`). HEVC is deliberately absent: see the module note.
const UNPLAYABLE_VIDEO: &[&str] = &[
    "mpeg2video", "mpeg1video", "mpeg4", "msmpeg4v3", "msmpeg4v2", "wmv3", "vc1", "h263",
    "flv1", "theora", "rv30", "rv40",
];

/// Audio codecs the engine cannot decode, so hls.js skips the PID and the
/// picture arrives silent (`mp2` is what an ATSC-style head-end serves).
const UNPLAYABLE_AUDIO: &[&str] = &["ac3", "eac3", "mp2", "dts", "truehd"];

/// What the grid chips: `audio`/`video` are the two conversions the shell can
/// do, and `direct` is "probed, plays as it is" — bookkeeping rather than a
/// badge (the web layer drops it).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamCodecNote {
    /// `audio` | `video` | `direct`
    pub kind: String,
    /// The source codec ffprobe named, when it named one.
    pub codec: Option<String>,
    pub at_ms: i64,
}

impl StreamCodecNote {
    fn new(kind: &str, codec: Option<String>, at_ms: i64) -> Self {
        Self {
            kind: kind.to_string(),
            codec,
            at_ms,
        }
    }
}

/// What a stream carries, as ffprobe reports it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Probe {
    pub video: Option<String>,
    pub audio: Option<String>,
}

pub fn notes_path(app_data: &Path) -> PathBuf {
    app_data.join(NOTES_FILE)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn normalize(codec: &str) -> Option<String> {
    let codec = codec.trim().to_ascii_lowercase();
    (!codec.is_empty()).then_some(codec)
}

/// ffprobe's `-show_entries stream=codec_name,codec_type -of csv=p=0` output:
/// one `codec,type` line per stream, plus blank lines for side data.
pub fn parse_probe(text: &str) -> Option<Probe> {
    let mut probe = Probe::default();
    for line in text.lines() {
        let line = line.trim();
        // ffprobe separates a stream's lines with blanks; a blank must not
        // abandon the answer (it did, and every real probe returned None).
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split(',');
        let Some(codec) = normalize(parts.next().unwrap_or("")) else {
            continue;
        };
        let kind = parts.next().unwrap_or("").trim();
        match kind {
            "video" => {
                probe.video.get_or_insert(codec);
            }
            "audio" => {
                probe.audio.get_or_insert(codec);
            }
            _ => {}
        }
    }
    (probe.video.is_some() || probe.audio.is_some()).then_some(probe)
}

/// The badge note for a stream, or `direct` when this engine can play it.
///
/// Video wins over audio when both are unplayable: a black picture with sound
/// is the worse failure, and the transcode fixes the audio on the way through
/// anyway.
pub fn note_for(probe: &Probe, at_ms: i64) -> StreamCodecNote {
    if let Some(video) = probe
        .video
        .as_deref()
        .filter(|codec| UNPLAYABLE_VIDEO.contains(codec))
    {
        return StreamCodecNote::new("video", Some(video.to_string()), at_ms);
    }
    if let Some(audio) = probe
        .audio
        .as_deref()
        .filter(|codec| UNPLAYABLE_AUDIO.contains(codec))
    {
        return StreamCodecNote::new("audio", Some(audio.to_string()), at_ms);
    }
    StreamCodecNote::new("direct", None, at_ms)
}

/// Probe one stream. `None` when ffprobe cannot say anything (dead URL, no
/// playlist, a hang past the deadline) — an unanswered probe is skipped, never
/// recorded as good.
fn probe_stream(url: &str) -> Option<Probe> {
    let mut child = crate::media::no_console(Command::new("ffprobe"))
        .args([
            "-v",
            "error",
            // A dead CDN hangs on connect; ffprobe's own read timeout plus the
            // deadline below keep one bad feed from owning a worker thread.
            "-rw_timeout",
            "12000000",
            "-user_agent",
            "Mozilla/5.0 (X11; Linux) thedorey",
            "-show_entries",
            "stream=codec_name,codec_type",
            "-of",
            "csv=p=0",
        ])
        .arg(url)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // Read on its own thread: a child that talks while we poll `try_wait`
    // fills the pipe and stops, which reads as a hang.
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            Err(_) => {
                timed_out = true;
                let _ = child.kill();
                break;
            }
        }
    }
    let text = reader.join().unwrap_or_default();
    if timed_out && text.trim().is_empty() {
        return None;
    }
    parse_probe(&text)
}

/// Live notes only: an expired one is dropped rather than shown as current.
pub fn load(app_data: &Path, now: i64) -> BTreeMap<String, StreamCodecNote> {
    let Ok(raw) = std::fs::read_to_string(notes_path(app_data)) else {
        return BTreeMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<BTreeMap<String, serde_json::Value>>(&raw) else {
        return BTreeMap::new();
    };
    let mut notes = BTreeMap::new();
    for (station_id, value) in parsed {
        let kind = value.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if !matches!(kind, "audio" | "video" | "direct") {
            continue;
        }
        let Some(at_ms) = value.get("atMs").and_then(|v| v.as_i64()) else {
            continue;
        };
        if now - at_ms > NOTE_TTL_MS {
            continue;
        }
        let codec = value
            .get("codec")
            .and_then(|v| v.as_str())
            .and_then(normalize);
        notes.insert(
            station_id,
            StreamCodecNote {
                kind: kind.to_string(),
                codec,
                at_ms,
            },
        );
    }
    notes
}

/// Write the notes atomically (a crash mid-write must not leave half a
/// document behind) and keep the document bounded.
pub fn save(app_data: &Path, notes: &BTreeMap<String, StreamCodecNote>) -> Result<(), String> {
    let mut entries: Vec<(&String, &StreamCodecNote)> = notes.iter().collect();
    entries.sort_by(|a, b| b.1.at_ms.cmp(&a.1.at_ms));
    entries.truncate(MAX_ENTRIES);
    let document: BTreeMap<&String, &StreamCodecNote> = entries.into_iter().collect();
    let body = serde_json::to_vec_pretty(&document).map_err(|e| e.to_string())?;
    let path = notes_path(app_data);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let temp = path.with_extension("json.part");
    std::fs::write(&temp, body).map_err(|e| format!("write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("write {}: {e}", path.display()))
}

/// The document the web layer reads: only the conversion notes (a `direct`
/// marker is bookkeeping and carries no badge), newest first for stable output.
pub fn notes_json(app_data: &Path) -> serde_json::Value {
    let notes = load(app_data, now_ms());
    let mut map = serde_json::Map::new();
    for (station_id, note) in notes {
        if note.kind == "direct" {
            continue;
        }
        if let Ok(value) = serde_json::to_value(&note) {
            map.insert(station_id, value);
        }
    }
    serde_json::Value::Object(map)
}

/// The lineup: every profile's starred internet stations, resolved to a stream
/// URL, minus the ones already probed inside the TTL.
pub fn pending(
    catalog: &Catalog,
    notes: &BTreeMap<String, StreamCodecNote>,
    favorites: &[String],
    limit: usize,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for station_id in favorites {
        if !seen.insert(station_id.as_str()) {
            continue;
        }
        if notes.contains_key(station_id) {
            continue;
        }
        let Some(station) = catalog.station_for(station_id) else {
            continue;
        };
        let Some(url) = station
            .stream_url
            .filter(|url| !url.trim().is_empty())
            .or_else(|| station.streams.first().cloned())
        else {
            continue;
        };
        out.push((station_id.clone(), url));
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn favorite_ids(store: &Store, catalog: &Catalog) -> Vec<String> {
    // Every profile's stars, because the lineup is per profile and the probe
    // is about the streams this host will be asked to play. An unreadable
    // profile list falls back to the default profile rather than probing
    // nothing (that failure is invisible otherwise).
    let mut profile_ids: Vec<i64> = match store.profiles_list() {
        Ok(profiles) => profiles.into_iter().map(|profile| profile.id).collect(),
        Err(error) => {
            eprintln!("[codecs] cannot list profiles ({error}); reading the default profile");
            Vec::new()
        }
    };
    if profile_ids.is_empty() {
        profile_ids.push(crate::store::DEFAULT_PROFILE_ID);
    }
    let mut ids: Vec<String> = Vec::new();
    let mut unresolved = 0usize;
    for profile_id in profile_ids {
        let rows = match store.favorites_list(profile_id, "iptv") {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("[codecs] profile {profile_id}: cannot read favorites: {error}");
                continue;
            }
        };
        for row in rows {
            let id = row.station_id.trim().to_string();
            // A broadcast capture mint (`KNXVDT.us@SD`) is not a catalog
            // stream; the probe has nothing to read for it.
            if id.is_empty() || id.ends_with("@SD") || ids.contains(&id) {
                continue;
            }
            if catalog.station_for(&id).is_none() {
                unresolved += 1;
                if unresolved <= 3 {
                    eprintln!("[codecs] {id} is starred but the catalog does not know it");
                }
                continue;
            }
            ids.push(id);
        }
    }
    ids
}

/// One pass: probe what is left of the lineup and record what each stream is.
/// Returns how many streams answered (notes written or refreshed).
pub fn probe_pass(app_data: &Path, store: &Store, catalog: &Catalog) -> Result<usize, String> {
    let now = now_ms();
    let mut notes = load(app_data, now);
    let favorites = favorite_ids(store, catalog);
    let queue = pending(catalog, &notes, &favorites, MAX_PER_PASS);
    eprintln!(
        "[codecs] lineup: {} starred station(s) in the catalog, {} to probe now",
        favorites.len(),
        queue.len()
    );
    if queue.is_empty() {
        return Ok(0);
    }
    let next = AtomicUsize::new(0);
    let missed = AtomicUsize::new(0);
    let results: Mutex<Vec<(String, StreamCodecNote)>> = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(queue.len()) {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some((station_id, url)) = queue.get(index) else {
                    break;
                };
                let Some(probe) = probe_stream(url) else {
                    // A feed that will not answer is skipped, never called
                    // good — but SAY SO, or an empty document reads as "every
                    // stream here plays" (it did, and the probe looked dead).
                    missed.fetch_add(1, Ordering::Relaxed);
                    continue;
                };
                let note = note_for(&probe, now_ms());
                if let Ok(mut guard) = results.lock() {
                    guard.push((station_id.clone(), note));
                }
            });
        }
    });
    let results = results.into_inner().unwrap_or_default();
    let answered = results.len();
    let skipped = missed.into_inner();
    if skipped > 0 {
        eprintln!("[codecs] {skipped} stream(s) did not answer and were not recorded");
    }
    for (station_id, note) in results {
        if note.kind != "direct" {
            eprintln!(
                "[codecs] {} needs a {} conversion ({})",
                station_id,
                note.kind,
                note.codec.as_deref().unwrap_or("unnamed")
            );
        }
        notes.insert(station_id, note);
    }
    if answered > 0 {
        save(app_data, &notes)?;
    }
    Ok(answered)
}

/// Probe the lineup in the background: 90 s after launch, then every 12 h.
/// `THEDOREY_STREAM_CODECS=0` disables it (a box whose providers rate-limit
/// probes can still get the badge from actually watching a channel).
pub fn spawn_worker(store: Arc<Store>, app_data: PathBuf, app: crate::AppHandle) {
    if std::env::var(WORKER_ENV_OFF)
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("stream-codecs".into())
        .spawn(move || {
            std::thread::sleep(START_DELAY);
            loop {
                match crate::iptv_catalog::catalog(&app)
                    .and_then(|catalog| probe_pass(&app_data, &store, &catalog))
                {
                    Ok(0) => {}
                    Ok(n) => {
                        eprintln!("[codecs] probed {n} lineup stream(s)");
                        let _ = tauri::Emitter::emit(&app, "stream-codecs://updated", n);
                    }
                    Err(error) => eprintln!("[codecs] probe pass failed: {error}"),
                }
                std::thread::sleep(PASS_INTERVAL);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(video: &str, audio: &str) -> Probe {
        Probe {
            video: normalize(video),
            audio: normalize(audio),
        }
    }

    #[test]
    fn reads_ffprobe_csv_output() {
        let text = "mpeg2video,video,\nmp2,audio\n\n";
        let parsed = parse_probe(text).expect("a mux with both");
        assert_eq!(parsed.video.as_deref(), Some("mpeg2video"));
        assert_eq!(parsed.audio.as_deref(), Some("mp2"));
        // Audio-only ITP streams are fine too, and a blank answer is not a probe.
        assert_eq!(parse_probe("mp3,audio\n").unwrap().video, None);
        assert!(parse_probe("").is_none());
        assert!(parse_probe("\n\n").is_none());
    }

    #[test]
    fn an_mpeg2_stream_is_marked_for_conversion() {
        let note = note_for(&probe("mpeg2video", "mp2"), 1);
        assert_eq!(note.kind, "video");
        assert_eq!(note.codec.as_deref(), Some("mpeg2video"));
    }

    #[test]
    fn ac3_audio_is_marked_and_aac_is_not() {
        let note = note_for(&probe("h264", "ac3"), 1);
        assert_eq!(note.kind, "audio");
        assert_eq!(note.codec.as_deref(), Some("ac3"));
        assert_eq!(note_for(&probe("h264", "aac"), 1).kind, "direct");
        assert_eq!(note_for(&probe("h264", "mp3"), 1).kind, "direct");
    }

    #[test]
    fn a_stream_that_is_bad_both_ways_is_reported_as_video() {
        // A black picture with sound is the worse failure, and the conversion
        // repairs the audio on the way through.
        let note = note_for(&probe("mpeg2video", "ac3"), 1);
        assert_eq!(note.kind, "video");
    }

    #[test]
    fn hevc_is_never_called_unplayable() {
        // Chromium plays it on hardware that advertises support; a badge would
        // be a guess, and the runtime drop still covers the other case.
        assert_eq!(note_for(&probe("hevc", "aac"), 1).kind, "direct");
    }

    #[test]
    fn notes_survive_a_round_trip_and_expire() {
        let dir = std::env::temp_dir().join(format!("thedorey-codecs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = notes_path(&dir);
        let _ = std::fs::remove_file(&path);
        let now = now_ms();
        let mut notes = BTreeMap::new();
        notes.insert(
            "Telefe.ar".to_string(),
            StreamCodecNote::new("video", Some("mpeg2video".into()), now),
        );
        notes.insert(
            "CNN.us".to_string(),
            StreamCodecNote::new("direct", None, now),
        );
        save(&dir, &notes).unwrap();
        let loaded = load(&dir, now);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded["Telefe.ar"].codec.as_deref(), Some("mpeg2video"));
        // The web layer sees the conversion note only; `direct` is bookkeeping.
        let json = notes_json(&dir);
        assert!(json.get("Telefe.ar").is_some());
        assert!(json.get("CNN.us").is_none());
        // ...and an entry past the TTL is gone rather than stale.
        assert!(load(&dir, now + NOTE_TTL_MS + 1).is_empty());
        // A corrupt document reads as empty instead of failing.
        std::fs::write(&path, "{ not json").unwrap();
        assert!(load(&dir, now).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_lineup_is_every_profiles_stars_and_only_catalog_streams() {
        let dir = std::env::temp_dir().join(format!("thedorey-lineup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
        let catalog = crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog");
        let Some(sample) = catalog.station_ids().next().map(str::to_string) else {
            return;
        };
        store
            .favorite_set(crate::store::DEFAULT_PROFILE_ID, "iptv", &sample, None, true)
            .unwrap();
        // A broadcast capture mint names no catalog stream, and a radio star
        // is not an IPTV row at all.
        store
            .favorite_set(crate::store::DEFAULT_PROFILE_ID, "iptv", "KNXVDT.us@SD", None, true)
            .unwrap();
        store
            .favorite_set(crate::store::DEFAULT_PROFILE_ID, "radio", "kbaq", None, true)
            .unwrap();
        let ids = favorite_ids(&store, &catalog);
        assert_eq!(ids, vec![sample]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stream_already_probed_is_not_queued_again() {
        let catalog = crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog");
        let Some(station) = catalog.station_ids().next().map(|id| id.to_string()) else {
            return;
        };
        let favorites = vec![station.clone(), station.clone()];
        let queue = pending(&catalog, &BTreeMap::new(), &favorites, 10);
        // Deduped, and resolved to a stream URL.
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].0, station);
        assert!(!queue[0].1.trim().is_empty());
        // Once noted, it is not probed again until the note expires.
        let mut notes = BTreeMap::new();
        notes.insert(
            station.clone(),
            StreamCodecNote::new("video", Some("mpeg2video".into()), now_ms()),
        );
        assert!(pending(&catalog, &notes, &favorites, 10).is_empty());
    }
}
