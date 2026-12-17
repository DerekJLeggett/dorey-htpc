//! Music library: songs cut out of radio captures.
//!
//! A radio capture is ONE long file. The station usually told us what it was
//! playing while we recorded it, though:
//!
//!   * HD Radio — nrsc5 logs the PSD fields on stderr (`Title: …`,
//!     `Artist: …`), already parsed by `media::parse_radio_meta_line`.
//!   * Internet streams — the ICY metadata block carries
//!     `StreamTitle='Artist - Title';`.
//!   * Analog FM — nothing: `rtl_fm` cannot decode RDS while it is feeding
//!     the capture, so an analog capture produces no songs (a real,
//!     documented limit — see AGENTS.md).
//!
//! Whoever receives that metadata appends it to a `<capture>.nowplaying.jsonl`
//! timeline beside the capture. This module reads that timeline and cuts the
//! capture into separate, TAGGED per-song files under
//! `<recordings>/Music/<Artist>/<Title>.m4a`, indexing them in `music_tracks`.
//!
//! The library is deliberately NOT `recordings`: a song is something you
//! play and re-hear, a recording is one airing of a programme. The same song
//! recorded twice (two stations, two nights) stays ONE row — `heard_count`
//! counts the airings and the first file is kept.
//!
//! Design rules, learned from the rest of the app:
//!
//!   * **State lives in files next to the capture.** The writers run in the
//!     media layer (a pipe reader thread, an HTTP poller) and the reader is a
//!     sweep that may run minutes later, after a restart. A file is the only
//!     thing both sides can share.
//!   * **Idempotent.** A capture that was already turned into songs carries a
//!     `<capture>.music.json` marker and is skipped. Cutting the same capture
//!     twice would stack duplicate files.
//!   * **Never cut a file that is still growing** (`SETTLE_MS`).
//!   * **Two directory levels.** `Music/<Artist>/<Title>.m4a` is out of
//!     `retention::scan_captures`' reach (it reads the top level and one
//!     level down), so a retention policy can never delete the library.
//!     It also means an artist folder always exists, even for "Unknown".

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::store::{LibraryRecording, MusicTrack, Store};

/// Suffix of the now-playing timeline written beside a radio capture.
pub const TIMELINE_SUFFIX: &str = ".nowplaying.jsonl";
/// Suffix of the "this capture was already turned into songs" marker.
pub const MARKER_SUFFIX: &str = ".music.json";
/// Directory (inside the recordings dir) the song files live in.
pub const MUSIC_DIR: &str = "Music";

/// A song shorter than this is a jingle, an advert or a DJ link — not music.
/// Broadcast metadata also flickers (an ad break announcing a title for 3 s),
/// and a library full of 4-second "songs" is worse than a missing one.
const MIN_TRACK_SECONDS: i64 = 40;
/// A capture modified this recently may still be recording.
const SETTLE_MS: i64 = 90_000;
/// How far past the last metadata change the final song runs. ffmpeg stops at
/// EOF anyway, so this only has to be longer than any real song.
const TAIL_MS: i64 = 5 * 60_000;
/// A capture whose extraction FAILED is retried after this long (a disk-full
/// or a transient ffmpeg failure must not be one-shot), and is never retried
/// on every sweep — that would re-cut a broken file forever.
const FAILED_RETRY_MS: i64 = 6 * 60 * 60 * 1000;
/// ICY polls: a stream that reports nothing is polled anyway, cheaply.
const ICY_POLL_MS: u64 = 12_000;
/// The proxy's static identity (never the viewer's): see AGENTS.md.
const ICY_UA: &str = "Mozilla/5.0 (X11; Linux) thedorey";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------
// Sidecar paths
// ---------------------------------------------------------------------

fn sibling(capture: &Path, suffix: &str) -> PathBuf {
    let stem = capture
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "capture".to_string());
    let name = format!("{stem}{suffix}");
    match capture.parent() {
        Some(dir) => dir.join(name),
        None => PathBuf::from(name),
    }
}

/// `<capture>.nowplaying.jsonl` — the metadata timeline beside a capture.
pub fn capture_timeline(capture: &Path) -> PathBuf {
    sibling(capture, TIMELINE_SUFFIX)
}

/// `<capture>.music.json` — written once the capture has been cut into songs
/// (or was found to have nothing to cut).
pub fn capture_marker(capture: &Path) -> PathBuf {
    sibling(capture, MARKER_SUFFIX)
}

/// `<recordings>/Music` — the library's own directory.
pub fn music_root(recording_dir: &Path) -> PathBuf {
    recording_dir.join(MUSIC_DIR)
}

// ---------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------

/// One metadata change, as written by the media layer.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MarkEvent {
    pub at_ms: i64,
    /// `song` | `artist` (SIS `name` events are station identity, not music).
    pub field: String,
    pub value: String,
}

/// Append one metadata change to a capture's timeline.
///
/// Repeats are dropped: HD Radio re-announces the current title every few
/// seconds and an ICY block repeats the same StreamTitle until the song
/// changes. A timeline that logged every repeat would answer the same
/// question with a megabyte of noise.
pub fn append_event(timeline: &Path, at_ms: i64, field: &str, value: &str) {
    let value = value.trim();
    if value.is_empty() {
        return;
    }
    if !matches!(field, "song" | "artist") {
        return;
    }
    let existing = std::fs::read_to_string(timeline).unwrap_or_default();
    if let Some(last) = existing.lines().rev().find(|l| !l.trim().is_empty()) {
        if let Ok(prev) = serde_json::from_str::<MarkEvent>(last) {
            if prev.field == field && prev.value == value {
                return;
            }
        }
    }
    let event = MarkEvent {
        at_ms,
        field: field.to_string(),
        value: value.to_string(),
    };
    let Ok(line) = serde_json::to_string(&event) else {
        return;
    };
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(timeline)
    {
        // A failed write must never take a capture down: worst case the
        // song is missing from the library.
        let _ = writeln!(file, "{line}");
    }
}

/// Anchor a capture's timeline at its own zero.
///
/// Metadata events are stamped with the WALL CLOCK, and the first one can
/// arrive minutes into a capture (a record-while-listening rider starts
/// mid-song; an HD receiver needs a few seconds to sync). Without an anchor
/// the extractor would treat that first event as t=0 and cut every song
/// early by the capture's metadata delay.
pub fn write_anchor(capture: &Path, at_ms: i64) {
    write_anchor_to(&capture_timeline(capture), at_ms);
}

/// Anchor a timeline file directly (a live listen has no capture beside it).
pub fn write_anchor_to(timeline: &Path, at_ms: i64) {
    let event = MarkEvent {
        at_ms,
        field: "start".to_string(),
        value: String::new(),
    };
    if let Ok(json) = serde_json::to_string(&event) {
        let _ = std::fs::write(timeline, format!("{json}\n"));
    }
}

/// The timeline beside a LIVE listen buffer (`<session>/listen.nowplaying.jsonl`).
///
/// A streaming-radio listen is not a capture: the audio is the rolling HLS
/// window the pause/rewind buffer maintains, and it is deleted when the
/// listener stops. Songs are therefore cut from the segments still on disk
/// the moment the next one is announced — see `spawn_listen_songs`.
pub fn listen_timeline(dir: &Path) -> PathBuf {
    dir.join("listen.nowplaying.jsonl")
}

/// Where a capture's own timeline starts, in wall-clock ms.
///
/// The anchor is authoritative; without one (a timeline written by an older
/// build) the capture's name carries the start stamp — every capture this app
/// writes is `<title>_<epochMs>.<ext>`. The first event is the last resort,
/// and only crudely right.
fn capture_base_ms(events: &[MarkEvent], capture: &Path) -> i64 {
    if let Some(anchor) = events.iter().find(|e| e.field == "start") {
        return anchor.at_ms;
    }
    if let Some(stem) = capture.file_stem().and_then(|s| s.to_str()) {
        if let Some((_, stamp)) = stem.rsplit_once('_') {
            if stamp.len() >= 12 && stamp.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(ms) = stamp.parse::<i64>() {
                    return ms;
                }
            }
        }
    }
    events.first().map(|e| e.at_ms).unwrap_or(0)
}

/// Read a timeline back (missing/unreadable = no events).
pub fn read_events(timeline: &Path) -> Vec<MarkEvent> {
    let Ok(text) = std::fs::read_to_string(timeline) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<MarkEvent>(line).ok())
        .collect()
}

// ---------------------------------------------------------------------
// Segments
// ---------------------------------------------------------------------

/// One song as it sat in the capture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackSegment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub title: String,
    pub artist: Option<String>,
}

impl TrackSegment {
    pub fn seconds(&self) -> i64 {
        ((self.end_ms - self.start_ms) / 1000).max(0)
    }
}

/// Turn a metadata timeline into song segments.
///
/// The station announces the NEXT song only after it started, so a segment
/// runs until the following one begins (`end_ms` is re-derived from the
/// neighbour, never from the announcement — a late announcement would
/// otherwise truncate the song that just played).
pub fn segments(events: &[MarkEvent], end_ms: i64, min_seconds: i64) -> Vec<TrackSegment> {
    let mut out: Vec<TrackSegment> = Vec::new();
    let mut pending_artist: Option<String> = None;
    let mut open: Option<TrackSegment> = None;

    for event in events {
        match event.field.as_str() {
            "artist" => {
                let value = event.value.trim();
                if value.is_empty() {
                    continue;
                }
                match open.as_mut() {
                    // The usual shape: Title first, Artist right after it.
                    Some(seg) if seg.artist.is_none() => {
                        seg.artist = Some(value.to_string());
                    }
                    // Artist first (some stations), or an echo for the song
                    // already closed: it belongs to the NEXT song.
                    Some(seg) => {
                        if seg.artist.as_deref() != Some(value) {
                            pending_artist = Some(value.to_string());
                        }
                    }
                    None => pending_artist = Some(value.to_string()),
                }
            }
            "song" => {
                let title = event.value.trim();
                if title.is_empty() {
                    continue;
                }
                if let Some(seg) = open.as_ref() {
                    if seg.title == title {
                        continue; // repeat announcement of the same song
                    }
                }
                if let Some(mut seg) = open.take() {
                    seg.end_ms = event.at_ms;
                    out.push(seg);
                }
                open = Some(TrackSegment {
                    start_ms: event.at_ms,
                    end_ms: event.at_ms,
                    title: title.to_string(),
                    artist: pending_artist.take(),
                });
            }
            _ => {}
        }
    }
    if let Some(mut seg) = open.take() {
        seg.end_ms = end_ms.max(seg.start_ms);
        out.push(seg);
    }

    // A song ends where the next one starts.
    for i in 0..out.len() {
        if i + 1 < out.len() {
            out[i].end_ms = out[i + 1].start_ms.max(out[i].start_ms);
        } else {
            out[i].end_ms = end_ms.max(out[i].start_ms);
        }
    }
    out.retain(|seg| {
        seg.seconds() >= min_seconds
            && seg.title.chars().filter(|c| c.is_alphanumeric()).count() >= 2
    });
    out
}

/// How far either side of an announcement a quiet gap may sit and still be
/// taken as the song's real edge.
const SNAP_WINDOW_MS: i64 = 20_000;
/// Gaps shorter than this are a breath inside a song, not a song change.
const SNAP_MIN_SILENCE_S: f64 = 0.3;

/// The point inside the nearest quiet gap to `at_ms`, or `at_ms` itself.
/// `silences` are `(start_ms, end_ms)` in the same clock as `at_ms`.
fn snap_boundary(at_ms: i64, silences: &[(i64, i64)], window_ms: i64) -> i64 {
    silences
        .iter()
        .map(|(s, e)| (s + e) / 2)
        .filter(|mid| (mid - at_ms).abs() <= window_ms)
        .min_by_key(|mid| (mid - at_ms).abs())
        .unwrap_or(at_ms)
}

/// Move each song boundary onto the nearest quiet gap, keeping the songs in
/// order and non-empty. A station's title rarely changes at the exact instant
/// the audio does; where there is no gap (crossfades) the announced time stays.
fn snap_segments(segs: &mut [TrackSegment], silences: &[(i64, i64)]) {
    if silences.is_empty() {
        return;
    }
    for i in 0..segs.len() {
        let floor = if i == 0 { i64::MIN } else { segs[i - 1].start_ms + 1000 };
        let snapped = snap_boundary(segs[i].start_ms, silences, SNAP_WINDOW_MS);
        let ceil = segs[i].end_ms - 1000;
        let snapped = snapped.max(floor).min(ceil.max(floor));
        // Only a boundary shared with the previous song moves its end too.
        if i > 0 && segs[i - 1].end_ms == segs[i].start_ms {
            segs[i - 1].end_ms = snapped;
        }
        segs[i].start_ms = snapped;
    }
}

/// Quiet gaps in the audio ffmpeg reads from `input_args`, in ms from its
/// start. Empty when ffmpeg cannot run — snapping is an improvement, never a
/// requirement.
fn detect_silences(input_args: &[&std::ffi::OsStr]) -> Vec<(i64, i64)> {
    let mut cmd = crate::media::ffmpeg_command();
    cmd.args(["-hide_banner", "-nostdin", "-nostats"]);
    cmd.args(input_args);
    cmd.args([
        "-vn",
        "-af",
        &format!("silencedetect=noise=-38dB:d={SNAP_MIN_SILENCE_S}"),
        "-f",
        "null",
        "-",
    ]);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    match cmd.output() {
        Ok(out) => parse_silences(&String::from_utf8_lossy(&out.stderr)),
        Err(_) => Vec::new(),
    }
}

fn parse_silences(stderr: &str) -> Vec<(i64, i64)> {
    let value = |line: &str, key: &str| -> Option<f64> {
        let rest = &line[line.find(key)? + key.len()..];
        rest.split_whitespace().next()?.parse().ok()
    };
    let mut out = Vec::new();
    let mut open: Option<f64> = None;
    for line in stderr.lines() {
        if let Some(s) = value(line, "silence_start:") {
            open = Some(s);
        } else if let Some(e) = value(line, "silence_end:") {
            if let Some(s) = open.take() {
                out.push(((s * 1000.0) as i64, (e * 1000.0) as i64));
            }
        }
    }
    out
}

/// Split a broadcast now-playing string into (artist, title).
///
/// ICY streams overwhelmingly send `"Artist - Title"`; HD Radio sends the
/// fields separately, so this only runs on the merged ICY string. When the
/// separator is absent (a station that sends only the title) the artist stays
/// unknown rather than inventing one.
pub fn split_stream_title(raw: &str) -> (Option<String>, String) {
    let raw = raw.trim();
    for sep in [" - ", " – ", " — ", " ~ "] {
        if let Some((left, right)) = raw.split_once(sep) {
            let (left, right) = (left.trim(), right.trim());
            if !left.is_empty() && right.chars().count() >= 2 {
                return (Some(left.to_string()), right.to_string());
            }
        }
    }
    (None, raw.to_string())
}

// ---------------------------------------------------------------------
// Names + ids
// ---------------------------------------------------------------------

/// Lowercase alphanumerics only — the identity of a song for de-duplication.
/// Punctuation drift between broadcasters ("Don't Stop" / "Dont Stop") must
/// not create two library entries for one song.
pub fn track_key(value: &str) -> String {
    value
        .chars()
        .filter_map(|c| {
            if c.is_alphanumeric() {
                Some(c.to_lowercase().next().unwrap_or(c))
            } else if c.is_whitespace() {
                Some(' ')
            } else {
                None
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Stable library id for a song: FNV-1a over the normalized artist+title.
/// Local and deterministic (identical on every platform and run), which is
/// what makes "the same song recorded twice is one row" work.
pub fn track_id(artist: &str, title: &str) -> String {
    let key = format!("{}\u{1f}{}", track_key(artist), track_key(title));
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in key.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// A name the filesystem (on every platform this ships to) accepts.
fn safe_name(value: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let capped: String = trimmed.chars().take(90).collect();
    let capped = capped.trim().to_string();
    if capped.is_empty() {
        fallback.to_string()
    } else {
        capped
    }
}

/// `Music/<Artist>/<Title>.m4a`, never colliding with an existing file.
fn target_path(root: &Path, artist: &str, title: &str) -> PathBuf {
    let artist_dir = safe_name(artist, "Unknown Artist");
    let file = safe_name(title, "Untitled");
    let dir = root.join(artist_dir);
    let mut candidate = dir.join(format!("{file}.m4a"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{file} ({n}).m4a"));
        n += 1;
    }
    candidate
}

// ---------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------

/// What one capture produced.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ExtractOutcome {
    pub tracks: usize,
    /// Songs already in the library (their just-cut files were removed).
    pub duplicates: usize,
    /// Segments too short to be a song (jingles, ad breaks, DJ links).
    pub skipped: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct Marker {
    at_ms: i64,
    tracks: usize,
    duplicates: usize,
    error: Option<String>,
}

fn read_marker(capture: &Path) -> Option<Marker> {
    let text = std::fs::read_to_string(capture_marker(capture)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_marker(capture: &Path, outcome: &ExtractOutcome) {
    let marker = Marker {
        at_ms: now_ms(),
        tracks: outcome.tracks,
        duplicates: outcome.duplicates,
        error: outcome.error.clone(),
    };
    if let Ok(json) = serde_json::to_string_pretty(&marker) {
        let _ = std::fs::write(capture_marker(capture), json);
    }
}

/// Cut one segment out of the capture with `-c copy` (no re-encode: the
/// capture already carries AAC) and write the song's tags into the container.
fn cut_segment(
    capture: &Path,
    segment: &TrackSegment,
    target: &Path,
    album: Option<&str>,
    station: Option<&str>,
) -> Result<(), String> {
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let artist = segment
        .artist
        .clone()
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let start = format!("{:.3}", segment.start_ms as f64 / 1000.0);
    let length = format!("{:.3}", (segment.seconds()).max(1) as f64);
    let mut cmd = crate::media::ffmpeg_command();
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .arg("-ss")
        .arg(&start)
        .arg("-i")
        .arg(capture)
        .arg("-t")
        .arg(&length);
    finish_song(
        cmd,
        target,
        &segment.title,
        &artist,
        album,
        station,
    )
}

/// Shared tail of a song cut: the container copy, the tags and the "ffmpeg
/// exited 0 but wrote nothing" guard. Both sources use it — a finished capture
/// (one file, seeked) and the live listen buffer (a concat list of the
/// segments still on disk) — so a song is tagged the same way whichever path
/// produced it.
fn finish_song(
    mut cmd: std::process::Command,
    target: &Path,
    title: &str,
    artist: &str,
    album: Option<&str>,
    station: Option<&str>,
) -> Result<(), String> {
    cmd.args(["-vn", "-map", "0:a:0", "-c", "copy"])
        .args(["-metadata", &format!("title={title}")])
        .args(["-metadata", &format!("artist={artist}")]);
    if let Some(album) = album.filter(|a| !a.trim().is_empty()) {
        cmd.args(["-metadata", &format!("album={album}")]);
    }
    // Provenance travels with the file: where it came from is a fact the
    // library row also holds, but a copied-out file must keep it.
    let comment = match station.filter(|s| !s.trim().is_empty()) {
        Some(station) => format!("Recorded from {station} · TheDorey"),
        None => "Recorded from radio · TheDorey".to_string(),
    };
    cmd.args(["-metadata", &format!("comment={comment}")]);
    cmd.args(["-movflags", "+faststart"]).arg(target);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let output = cmd
        .output()
        .map_err(|e| format!("cannot run ffmpeg: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(target);
        let err = String::from_utf8_lossy(&output.stderr);
        let tail = err
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("ffmpeg failed")
            .trim()
            .to_string();
        return Err(tail);
    }
    // A "successful" copy that wrote nothing is not a song.
    match std::fs::metadata(target) {
        Ok(meta) if meta.len() > 4096 => Ok(()),
        _ => {
            let _ = std::fs::remove_file(target);
            Err("ffmpeg wrote no audio".to_string())
        }
    }
}

fn station_for(store: &Store, capture: &Path) -> Option<String> {
    let path = capture.to_string_lossy().to_string();
    store
        .recording_by_path(&path)
        .ok()
        .flatten()
        .and_then(|row: LibraryRecording| row.channel)
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
}

/// How long the capture actually is, in ms (None when the library never
/// learned it — a session that died before finalizing).
fn capture_duration_ms(store: &Store, capture: &Path) -> Option<i64> {
    let path = capture.to_string_lossy().to_string();
    store
        .recording_by_path(&path)
        .ok()
        .flatten()
        .and_then(|row: LibraryRecording| row.duration_seconds)
        .filter(|secs| *secs > 0)
        .map(|secs| secs * 1000)
}

/// Turn ONE capture into songs. Idempotent for callers (the marker decides);
/// this function itself always does the work it is asked to.
pub fn extract_capture(store: &Arc<Store>, capture: &Path, root: &Path) -> ExtractOutcome {
    let mut outcome = ExtractOutcome::default();
    let timeline = capture_timeline(capture);
    let events = read_events(&timeline);
    if events.is_empty() {
        return outcome;
    }
    // Timeline stamps are WALL CLOCK; ffmpeg wants offsets from the start of
    // the file (see `capture_base_ms`).
    let base_ms = capture_base_ms(&events, capture);
    let rel: Vec<MarkEvent> = events
        .iter()
        .map(|e| MarkEvent {
            at_ms: (e.at_ms - base_ms).max(0),
            field: e.field.clone(),
            value: e.value.clone(),
        })
        .collect();
    // The last song runs to the end of the FILE: the indexed duration is the
    // capture's real length, and only a capture that never got one falls back
    // to "a little past the last announcement" (ffmpeg stops at EOF either
    // way, so this only affects the reported length).
    let last_at = rel.last().map(|e| e.at_ms).unwrap_or(0);
    let end_ms = capture_duration_ms(store, capture)
        .map(|ms| ms.max(last_at))
        .unwrap_or(last_at + TAIL_MS);
    let mut segments = segments(&rel, end_ms, MIN_TRACK_SECONDS);
    if segments.is_empty() {
        return outcome;
    }
    snap_segments(
        &mut segments,
        &detect_silences(&[std::ffi::OsStr::new("-i"), capture.as_os_str()]),
    );
    let station = station_for(store, capture);
    let source = Some(capture.to_string_lossy().to_string());

    for segment in &segments {
        // A playout tag names an ad break, not a song: never write the file.
        if broadcast_ad_tag(&segment.title)
            || segment.artist.as_deref().is_some_and(broadcast_ad_tag)
        {
            continue;
        }
        let artist = segment
            .artist
            .clone()
            .unwrap_or_else(|| "Unknown Artist".to_string());
        let id = track_id(&artist, &segment.title);
        // Known already: don't even spend the copy.
        if let Ok(Some(_)) = store.music_track_get(&id) {
            outcome.duplicates += 1;
            let _ = store.music_track_heard(&id, base_ms + segment.start_ms);
            continue;
        }
        let target = target_path(root, &artist, &segment.title);
        if let Err(error) = cut_segment(capture, segment, &target, None, station.as_deref()) {
            outcome.error.get_or_insert(error);
            continue;
        }
        let heard_ms = base_ms + segment.start_ms;
        let track = MusicTrack {
            id,
            title: segment.title.clone(),
            artist,
            album: None,
            artwork_url: None,
            station: station.clone(),
            file_path: target.to_string_lossy().into_owned(),
            duration_seconds: segment.seconds(),
            source_capture: source.clone(),
            first_heard_ms: heard_ms,
            last_heard_ms: heard_ms,
            heard_count: 1,
        };
        match store.music_track_add(&track) {
            Ok(true) => outcome.tracks += 1,
            Ok(false) => {
                // Lost a race with another sweep (or a duplicate that was not
                // indexed yet): keep the library clean.
                let _ = std::fs::remove_file(&target);
                outcome.duplicates += 1;
            }
            Err(error) => {
                let _ = std::fs::remove_file(&target);
                outcome.error.get_or_insert(error);
            }
        }
    }
    outcome.skipped = count_short_segments(&rel, end_ms);
    write_marker(capture, &outcome);
    outcome
}

fn count_short_segments(events: &[MarkEvent], end_ms: i64) -> usize {
    let all = segments(events, end_ms, 0);
    all.len()
        .saturating_sub(segments(events, end_ms, MIN_TRACK_SECONDS).len())
}

// ---------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------

#[derive(Debug, Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepReport {
    /// Captures with a metadata timeline (candidates, handled or not).
    pub captures: usize,
    /// Captures cut into songs in THIS pass.
    pub processed: usize,
    /// Songs added to the library.
    pub tracks: usize,
    /// Songs already known (cut, then removed — or skipped before cutting).
    pub duplicates: usize,
    /// Segments too short to be songs.
    pub skipped: usize,
    /// Captures whose extraction failed (retried after 6 h).
    pub failed: usize,
    /// Captures still recording, or already done.
    pub pending: usize,
    pub error: Option<String>,
}

impl SweepReport {
    fn note(&mut self, outcome: ExtractOutcome) {
        self.processed += 1;
        self.tracks += outcome.tracks;
        self.duplicates += outcome.duplicates;
        self.skipped += outcome.skipped;
        if outcome.error.is_some() {
            self.failed += 1;
        }
    }
}

/// Every `<capture>.nowplaying.jsonl` in the recordings directory and in its
/// show folders (the organizer moves a capture and its sidecars together).
fn timeline_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(top) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in top.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            // Never descend into the library itself or a live-session work
            // directory (those hold playlists, not captures).
            let name = entry.file_name().to_string_lossy().to_string();
            if name == MUSIC_DIR || name.starts_with("radio-") || name.starts_with("live-") {
                continue;
            }
            if let Ok(sub) = std::fs::read_dir(&path) {
                for e in sub.flatten() {
                    if let Some(found) = as_timeline(e.path()) {
                        out.push(found);
                    }
                }
            }
        } else if let Some(found) = as_timeline(path) {
            out.push(found);
        }
    }
    out
}

fn as_timeline(path: PathBuf) -> Option<PathBuf> {
    let name = path.file_name()?.to_string_lossy().to_string();
    name.ends_with(TIMELINE_SUFFIX).then_some(path)
}

fn capture_for(timeline: &Path) -> PathBuf {
    let name = timeline
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem = name.trim_end_matches(TIMELINE_SUFFIX).to_string();
    match timeline.parent() {
        Some(dir) => dir.join(stem),
        None => PathBuf::from(stem),
    }
}

fn modified_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Walk every capture with a metadata timeline and cut the ones that have not
/// been cut yet. Safe to run as often as you like.
pub fn sweep(store: &Arc<Store>, recording_dir: &Path) -> SweepReport {
    let mut report = SweepReport::default();
    let root = music_root(recording_dir);
    let now = now_ms();
    for timeline in timeline_files(recording_dir) {
        report.captures += 1;
        let capture = capture_for(&timeline);
        if !capture.is_file() {
            report.pending += 1;
            continue;
        }
        if now - modified_ms(&capture) < SETTLE_MS {
            report.pending += 1; // still recording
            continue;
        }
        if let Some(marker) = read_marker(&capture) {
            let retry = marker.error.is_some() && now - marker.at_ms > FAILED_RETRY_MS;
            if !retry {
                report.pending += 1;
                continue;
            }
        }
        let events = read_events(&timeline);
        if events.is_empty() {
            // A timeline with nothing usable (a station that only sent station
            // identity) — mark it done, otherwise every sweep re-reads it.
            write_marker(&capture, &ExtractOutcome::default());
            report.pending += 1;
            continue;
        }
        let outcome = extract_capture(store, &capture, &root);
        if outcome.error.is_some() && outcome.tracks == 0 {
            report.error = outcome.error.clone();
        }
        report.note(outcome);
    }
    report
}

/// Words that make a transcript worth keeping, and the loop check: Whisper
/// on instrumental passages hallucinates one phrase over and over.
fn lyrics_usable(text: &str) -> bool {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.len() < 12 {
        return false;
    }
    let lines: Vec<String> = text
        .lines()
        .map(|l| l.trim().to_lowercase())
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() >= 8 {
        let mut counts = std::collections::HashMap::new();
        for l in &lines {
            *counts.entry(l.as_str()).or_insert(0usize) += 1;
        }
        let top = counts.values().copied().max().unwrap_or(0);
        if top * 10 > lines.len() * 6 {
            return false;
        }
    }
    true
}

const LYRICS_SYSTEM: &str = "You summarize songs from machine-transcribed lyrics. \
The transcript may contain recognition errors. In 2-3 plain sentences describe the \
song's subject, mood and themes. Do not quote or paraphrase line by line, do not \
invent facts about the artist, and say so briefly if the text is too garbled to tell.";

/// One song per call: transcribe, judge, summarize, store. Failures are
/// stamped so a dead model or backend is not re-asked every tick.
fn lyrics_for_track(store: &Store, t: &crate::store::MusicTrack) {
    // An ad break is not a song, and transcribing one is exactly how a
    // commercial came to be described as music: no whisper pass, no model turn.
    if let Some(reason) = ad_tag_reason(t) {
        store_not_a_song(store, t, &reason);
        return;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut row = crate::store::MusicLyrics {
        track_id: t.id.clone(),
        state: "failed".into(),
        lyrics: String::new(),
        summary: String::new(),
        model: None,
        error: None,
        updated_ms: now,
    };
    let path = PathBuf::from(&t.file_path);
    let result = crate::media::transcribe_media_now(&path, Duration::from_secs(1800));
    // The text lives in the database only; drop the sidecars it wrote.
    let _ = std::fs::remove_file(path.with_extension("txt"));
    let _ = std::fs::remove_file(path.with_extension("vtt"));
    match result {
        Err(e) if e.contains("no speech") => row.state = "none".into(),
        Err(e) => row.error = Some(e),
        Ok(text) if !lyrics_usable(&text) => row.state = "none".into(),
        Ok(text) => {
            row.lyrics = text.trim().to_string();
            let model = crate::ollama::model_for("analysis");
            let prompt = format!(
                "Song: {} — {}\n\nTranscribed lyrics:\n{}",
                t.artist,
                t.title,
                row.lyrics.chars().take(6000).collect::<String>()
            );
            match crate::ollama::chat(LYRICS_SYSTEM, &prompt, Some(model.as_str())) {
                Ok(s) => {
                    row.summary = s.trim().to_string();
                    row.model = Some(model);
                    row.state = "done".into();
                }
                // Keep the lyrics; a later pass re-asks for the summary.
                Err(e) => {
                    row.error = Some(e);
                    row.state = "failed".into();
                }
            }
        }
    }
    if let Err(e) = store.music_lyrics_put(&row) {
        eprintln!("[music] lyrics store failed for {}: {e}", t.id);
    }
}

/// What one song is about, asked NOW.
///
/// The worker reads one track per five-minute pass, so a song somebody has
/// just opened can sit behind a backlog of captures — and a song whose earlier
/// attempt failed is not retried for six hours. This is the press that pays for
/// THAT song immediately: the same transcribe-then-summarise path the worker
/// runs, one track, no queue. Blocking (a whisper pass plus a model turn), so
/// the command layer calls it off the async runtime.
///
/// The answer is the STORED row either way: "no lyrics detected" is a real
/// result and so is a failure with its own sentence, and both belong on the
/// page rather than in a log line.
pub fn lyrics_run(
    store: &Store,
    track_id: &str,
) -> Result<Option<crate::store::MusicLyrics>, String> {
    let Some(track) = store.music_track_get(track_id)? else {
        return Err("that song is not in the library".to_string());
    };
    if !std::path::Path::new(&track.file_path).is_file() {
        return Err("the song's file is gone — rescan the library".to_string());
    }
    if let Some(reason) = ad_tag_reason(&track) {
        return Ok(store_not_a_song(store, &track, &reason));
    }
    if !crate::media::stt_ready() {
        return Err(
            "speech-to-text needs Python + faster-whisper — install it from the About page"
                .to_string(),
        );
    }
    lyrics_for_track(store, &track);
    store.music_lyrics_get(track_id)
}

/// At most one transcription per pass. Failed rows retry after 6 h.
fn lyrics_pass(store: &Store) -> bool {
    if std::env::var("THEDOREY_MUSIC_LYRICS").as_deref() == Ok("0") || !crate::media::stt_ready() {
        return false;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let Ok(pending) = store.music_lyrics_pending(now - 6 * 3600 * 1000, 1) else {
        return false;
    };
    match pending.first() {
        Some(t) if std::path::Path::new(&t.file_path).is_file() => {
            lyrics_for_track(store, t);
            true
        }
        Some(t) => {
            let _ = store.music_lyrics_put(&crate::store::MusicLyrics {
                track_id: t.id.clone(),
                state: "none".into(),
                lyrics: String::new(),
                summary: String::new(),
                model: None,
                error: Some("file missing".into()),
                updated_ms: now,
            });
            true
        }
        None => false,
    }
}

/// Background pass: cut finished radio captures into songs without anyone
/// asking. First pass 90 s after launch (captures stopped just before the
/// restart are the interesting ones), then every 5 min. A pass is a stat()
/// per capture unless there is work — cheap enough to run this often.
/// `THEDOREY_MUSIC_LIBRARY=0` disables it.
/// Drop every row the now-playing field tagged as an ad break — the ROW and its
/// file, because a library of songs should not carry a two-minute commercial
/// that no press will ever play on purpose.
///
/// This is the scheduled half of the same judgement `is_commercial` makes for
/// the cleanup press, and it is deliberately ONLY the tag shape: a 42-second
/// interlude, a station ID and a talk block are all left to the press, which a
/// person makes with the list in front of them. The media is a cut from a
/// capture the library keeps, so nothing here is the only copy of anything.
/// `THEDOREY_MUSIC_ADS=0` turns the scheduled pass off.
/// The deployment's own switch, which no page can lift (`THEDOREY_MUSIC_ADS=0`).
pub fn ads_env_off() -> bool {
    std::env::var("THEDOREY_MUSIC_ADS").as_deref() == Ok("0")
}

/// Whether the scheduled ad-tag sweep runs: About's choice with an env veto.
///
/// ABSENT means ON (an upgrade must not silently stop cleaning a library the
/// user already has), only a stored `"0"` is somebody saying no, and the read
/// happens on every tick so a press stops the next pass without a restart.
pub fn ads_sweep_enabled(store: &Store) -> bool {
    if ads_env_off() {
        return false;
    }
    store.pref_get("music_drop_ads").ok().flatten().as_deref() != Some("0")
}

pub fn sweep_ad_tags(store: &Arc<Store>, root: &Path, dry_run: bool) -> Vec<OrganizeItem> {
    let mut dropped = Vec::new();
    let tracks = store.music_tracks_list().unwrap_or_default();
    for t in tracks {
        let Some(reason) = ad_tag_reason(&t) else {
            continue;
        };
        if !dry_run {
            remove_track_file(&t.file_path, root);
            // `music_track_delete` is the one writer that also drops the row's
            // lyrics AND its playlist membership, so a swept song cannot leave
            // a dangling id inflating a playlist's count.
            if let Err(e) = store.music_track_delete(&t.id) {
                eprintln!("[music] could not forget ad tag {}: {e}", t.id);
                continue;
            }
        }
        dropped.push(OrganizeItem {
            id: t.id.clone(),
            artist: t.artist.clone(),
            title: t.title.clone(),
            reason,
        });
    }
    dropped
}

pub fn spawn_worker(store: Arc<Store>, dir: PathBuf, app: crate::AppHandle) {
    if std::env::var("THEDOREY_MUSIC_LIBRARY").as_deref() == Ok("0") {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("music-library".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(90));
            loop {
                // Cutting songs out of a capture and transcribing a track are
                // both ffmpeg work; on a box that is recording or whose model
                // is answering a person, they wait.
                if !crate::schedule::idle(&store) {
                    std::thread::sleep(Duration::from_secs(300));
                    continue;
                }
                let report = sweep(&store, &dir);
                if report.processed > 0 {
                    eprintln!(
                        "[music] {} capture(s) → {} song(s), {} duplicate(s), {} failed",
                        report.processed, report.tracks, report.duplicates, report.failed
                    );
                    use tauri::Emitter;
                    let _ = app.emit(
                        "music://library",
                        serde_json::json!({
                            "tracks": report.tracks,
                            "duplicates": report.duplicates,
                        }),
                    );
                }
                // The cutter no longer keeps an ad tag, but a library built
                // before that rule still holds them: this is the pass that
                // clears the ones already on disk.
                if ads_sweep_enabled(&store) {
                    let dropped = sweep_ad_tags(&store, &dir, false);
                    if !dropped.is_empty() {
                        eprintln!(
                            "[music] dropped {} broadcast ad tag(s) from the library",
                            dropped.len()
                        );
                        use tauri::Emitter;
                        let _ = app.emit(
                            "music://library",
                            serde_json::json!({ "adTagsDropped": dropped.len() }),
                        );
                    }
                }
                if lyrics_pass(&store) {
                    use tauri::Emitter;
                    let _ = app.emit("music://lyrics", serde_json::json!({}));
                    // Drain a backlog without waiting the full interval.
                    std::thread::sleep(Duration::from_secs(20));
                    continue;
                }
                std::thread::sleep(Duration::from_secs(300));
            }
        });
}

#[cfg(test)]
mod lyrics_tests {
    use super::lyrics_usable;

    #[test]
    fn short_or_looping_transcripts_are_not_lyrics() {
        assert!(!lyrics_usable("la la la"));
        let looped = "thank you for watching\n".repeat(12);
        assert!(!lyrics_usable(&looped));
        let real = "walking down the road tonight\nthe city lights are low\n\
                    i hear your voice in the wind\nand i just let it go";
        assert!(lyrics_usable(real));
    }
}

// ---------------------------------------------------------------------
// ICY (internet-stream) now-playing
// ---------------------------------------------------------------------

/// Read ONE ICY metadata block: `StreamTitle='…';`.
///
/// The protocol is a raw stream, not a request/response body: ask for
/// metadata (`Icy-MetaData: 1`), skip `icy-metaint` audio bytes, then read a
/// length byte (×16) followed by the block. One connection per poll and the
/// connection is dropped — a listener's stream is a separate connection and
/// discarding this one interrupts nothing.
#[cfg(test)]
fn fetch_icy_title(stream_url: &str) -> Option<String> {
    use std::io::Read;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .ok()?;
    let mut response = client
        .get(stream_url)
        .header("Icy-MetaData", "1")
        .header("User-Agent", ICY_UA)
        .send()
        .ok()?;
    let metaint: usize = response
        .headers()
        .get("icy-metaint")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse().ok())?;
    if metaint == 0 || metaint > 64 * 1024 {
        return None;
    }
    let mut audio = vec![0u8; metaint];
    response.read_exact(&mut audio).ok()?;
    let mut length = [0u8; 1];
    response.read_exact(&mut length).ok()?;
    let length = length[0] as usize * 16;
    if length == 0 {
        return None;
    }
    let mut block = vec![0u8; length];
    response.read_exact(&mut block).ok()?;
    parse_stream_title(&block)
}

/// `StreamTitle='…';` out of one ICY metadata block.
fn parse_stream_title(block: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(block)
        .trim_end_matches('\0')
        .to_string();
    let start = text.find("StreamTitle='")? + "StreamTitle='".len();
    let rest = &text[start..];
    let end = rest.find("';").unwrap_or(rest.len());
    let title = rest[..end].trim().to_string();
    (!title.is_empty()).then_some(title)
}

/// Hold ONE connection to the stream and report every title change the moment
/// its metadata block arrives.
///
/// Polling stamped a change with the instant the poll noticed it — up to
/// `ICY_POLL_MS` after the station sent it. A block sits at a fixed position
/// in the audio, so reading continuously stamps each change at (nearly) the
/// point in the stream where it takes effect. Reconnects after a drop, and
/// returns once `keep_going` is false (checked once per audio chunk).
fn watch_icy_titles(
    stream_url: &str,
    keep_going: &dyn Fn() -> bool,
    on_title: &mut dyn FnMut(String),
) {
    use std::io::Read;
    while keep_going() {
        let client = match reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            // Bounds one connection; a longer listen simply reconnects.
            .timeout(Duration::from_secs(600))
            .build()
        {
            Ok(client) => client,
            Err(_) => return,
        };
        let response = client
            .get(stream_url)
            .header("Icy-MetaData", "1")
            .header("User-Agent", ICY_UA)
            .send();
        if let Ok(mut response) = response {
            let metaint: usize = response
                .headers()
                .get("icy-metaint")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0);
            if metaint == 0 || metaint > 64 * 1024 {
                return; // this stream carries no ICY metadata at all
            }
            let mut audio = vec![0u8; metaint];
            let mut length = [0u8; 1];
            while keep_going() {
                if response.read_exact(&mut audio).is_err()
                    || response.read_exact(&mut length).is_err()
                {
                    break;
                }
                let length = length[0] as usize * 16;
                if length == 0 {
                    continue; // unchanged since the last block
                }
                let mut block = vec![0u8; length];
                if response.read_exact(&mut block).is_err() {
                    break;
                }
                if let Some(title) = parse_stream_title(&block) {
                    on_title(title);
                }
            }
        }
        if keep_going() {
            std::thread::sleep(Duration::from_secs(5));
        }
    }
}

/// Poll an internet radio capture's stream for now-playing metadata for as
/// long as the capture runs, appending it to that capture's timeline.
pub fn spawn_icy_reader(stream_url: String, session_id: String) {
    let url = stream_url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return; // never for a local file / pseudo-URL
    }
    let _ = std::thread::Builder::new()
        .name("radio-icy-meta".into())
        .spawn(move || {
            let mut last = String::new();
            // Give the capture a moment to start before the first read.
            std::thread::sleep(Duration::from_secs(5));
            watch_icy_titles(
                &url,
                &|| crate::media::session_active(&session_id),
                &mut |title| {
                    if title == last {
                        return;
                    }
                    let Some(capture) = crate::media::session_capture_path(&session_id) else {
                        return;
                    };
                    let (artist, song) = split_stream_title(&title);
                    let timeline = capture_timeline(&capture);
                    let at = now_ms();
                    // Song first, artist second: the song opens the
                    // segment, the artist (same instant) tags it.
                    append_event(&timeline, at, "song", &song);
                    if let Some(artist) = artist {
                        append_event(&timeline, at, "artist", &artist);
                    }
                    last = title;
                },
            );
        });
}

// ---------------------------------------------------------------------
// Live listening (the streaming-radio buffer)
// ---------------------------------------------------------------------

/// One segment of a live listen buffer, in play order.
#[derive(Debug, Clone, PartialEq)]
struct BufferSegment {
    path: PathBuf,
    seconds: f64,
}

/// The segments still on disk, oldest first, with their playlist durations.
///
/// The buffer is the same rolling HLS window the listener pauses and rewinds
/// in (`<session>/live.m3u8`, 2 s segments, oldest deleted at the window
/// edge), so it is read exactly as ffmpeg wrote it — no second fetch of the
/// station and no copy of the audio.
fn read_buffer_segments(dir: &Path) -> Vec<BufferSegment> {
    let text = std::fs::read_to_string(dir.join("live.m3u8")).unwrap_or_default();
    let mut out = Vec::new();
    let mut pending: Option<f64> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let duration = rest
                .split(',')
                .next()
                .unwrap_or("")
                .trim()
                .parse::<f64>()
                .unwrap_or(0.0);
            pending = Some(duration.max(0.0));
        } else if line.is_empty() || line.starts_with('#') {
            continue; // comments, #EXT-X-* headers, #EXT-X-ENDLIST
        } else if let Some(seconds) = pending.take() {
            let raw = Path::new(line);
            let path = if raw.is_absolute() {
                raw.to_path_buf()
            } else {
                dir.join(raw)
            };
            if path.is_file() {
                out.push(BufferSegment { path, seconds });
            }
        }
    }
    out
}

/// Where one song sits inside the segments that are still on disk.
#[derive(Debug, Clone, PartialEq)]
struct CutPlan {
    /// Indexes into the buffer segments, in order.
    segments: Vec<usize>,
    /// How far into the first segment the song starts.
    skip_seconds: f64,
    /// How much audio to take.
    length_seconds: f64,
}

/// Map a song's wall-clock span onto the buffer segments that still hold it.
///
/// `window_start_ms` is when the OLDEST available segment began. A song whose
/// head has already rolled out of the window is `None`: a cut starting
/// mid-song teaches the listener nothing and would be filed under the wrong
/// start time.
fn plan_cut(
    segments: &[BufferSegment],
    window_start_ms: i64,
    start_ms: i64,
    end_ms: i64,
) -> Option<CutPlan> {
    if segments.is_empty() || end_ms <= start_ms {
        return None;
    }
    let mut chosen: Vec<usize> = Vec::new();
    let mut first_start = 0.0f64;
    let mut last_end = 0.0f64;
    let mut at = window_start_ms as f64;
    for (index, segment) in segments.iter().enumerate() {
        let seg_start = at;
        let seg_end = at + segment.seconds * 1000.0;
        if seg_end > start_ms as f64 && seg_start < end_ms as f64 {
            if chosen.is_empty() {
                if seg_start > start_ms as f64 {
                    return None; // the song's head is gone from the window
                }
                first_start = seg_start;
            }
            chosen.push(index);
            last_end = seg_end;
        }
        at = seg_end;
    }
    if chosen.is_empty() {
        return None;
    }
    let skip = ((start_ms as f64 - first_start) / 1000.0).max(0.0);
    let length = ((end_ms as f64).min(last_end) - start_ms as f64) / 1000.0;
    if length < 1.0 {
        return None;
    }
    Some(CutPlan {
        segments: chosen,
        skip_seconds: skip,
        length_seconds: length,
    })
}

/// Cut one planned span out of the buffer with `-c copy`.
///
/// The segments are concatenated (they are one continuous HLS stream, so their
/// timestamps line up) and the span is seeked inside that. The concat list is
/// written beside them and removed afterwards.
fn cut_from_buffer(
    segments: &[BufferSegment],
    plan: &CutPlan,
    list: &Path,
    target: &Path,
    title: &str,
    artist: &str,
    station: Option<&str>,
) -> Result<(), String> {
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let mut body = String::new();
    for index in &plan.segments {
        let path = &segments[*index].path;
        // Single quotes around a path the app itself wrote (no quoting tricks
        // inside ffmpeg's concat format beyond the quote itself).
        let escaped = path.to_string_lossy().replace('\'', "'\\''");
        body.push_str(&format!("file '{escaped}'\n"));
    }
    std::fs::write(list, body).map_err(|e| format!("cannot write the cut list: {e}"))?;
    let mut cmd = crate::media::ffmpeg_command();
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .args(["-ss", &format!("{:.3}", plan.skip_seconds)])
        .args(["-f", "concat", "-safe", "0", "-i"])
        .arg(list)
        .args(["-t", &format!("{:.3}", plan.length_seconds)]);
    let result = finish_song(cmd, target, title, artist, None, station);
    let _ = std::fs::remove_file(list);
    result
}

/// How far the live cutter has got, kept beside the buffer.
///
/// A file, not the thread's memory: `media::stop` finishes the last song from
/// the stop path (before it deletes the buffer), and a restart between passes
/// must not re-cut songs that are already indexed.
fn listen_state(dir: &Path) -> PathBuf {
    dir.join("listen.state.json")
}

fn read_cut_until(dir: &Path) -> i64 {
    std::fs::read_to_string(listen_state(dir))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.get("cutUntilMs").and_then(|v| v.as_i64()))
        .unwrap_or(0)
}

fn write_cut_until(dir: &Path, at_ms: i64) {
    let body = serde_json::json!({ "cutUntilMs": at_ms });
    let _ = std::fs::write(listen_state(dir), body.to_string());
}

/// Cut the songs the buffer has finished carrying into the music library.
///
/// Runs on the live listener's own thread: every poll it reads the timeline,
/// turns the CLOSED songs (a song runs until the next one is announced) into
/// track rows and cuts them out of the buffer, then forgets them. `finishing`
/// accepts the song that is still playing — the listener asked to stop.
/// Returns how many songs were added.
#[allow(clippy::too_many_arguments)]
fn cut_closed_songs(
    store: &Arc<Store>,
    dir: &Path,
    root: &Path,
    station: &str,
    timeline: &Path,
    started_ms: i64,
    finishing: bool,
) -> usize {
    let mut cut_until_ms = read_cut_until(dir);
    let events = read_events(timeline);
    if events.is_empty() {
        return 0;
    }
    let segments_on_disk = read_buffer_segments(dir);
    if segments_on_disk.is_empty() {
        return 0;
    }
    // The window ENDS at the newest segment's close, which the filesystem
    // records for us — the audio edge, not the wall clock (ffmpeg can be a
    // segment behind). Nothing beyond it may be cut.
    let newest = segments_on_disk.last().map(|s| s.path.clone());
    let window_end_ms = newest.as_deref().map(modified_ms).unwrap_or(0);
    if window_end_ms <= 0 {
        return 0;
    }
    let buffered_ms: f64 = segments_on_disk.iter().map(|s| s.seconds).sum::<f64>() * 1000.0;
    let window_start_ms = window_end_ms - buffered_ms as i64;
    let now_rel = (window_end_ms - started_ms).max(0);
    let rel: Vec<MarkEvent> = events
        .iter()
        .map(|e| MarkEvent {
            at_ms: (e.at_ms - started_ms).max(0),
            field: e.field.clone(),
            value: e.value.clone(),
        })
        .collect();
    // `segments` closes every song at the NEXT announcement, so the final
    // entry is always the one still playing (`end_ms` = the live edge). It
    // must never be cut here: a song cut every poll would be filed at
    // whatever length it had when it first passed the floor — the bench's
    // first run stored 46 s "songs" that way and then re-counted each one on
    // every pass.
    let mut all = segments(&rel, now_rel, 0);
    let pending = all.len() > 1
        && all[..all.len() - 1]
            .iter()
            .any(|s| started_ms + s.end_ms > cut_until_ms);
    if pending {
        let scan = dir.join("silence-scan.txt");
        let body: String = segments_on_disk
            .iter()
            .map(|s| format!("file '{}'\n", s.path.to_string_lossy().replace('\'', "'\\''")))
            .collect();
        if std::fs::write(&scan, body).is_ok() {
            let silences: Vec<(i64, i64)> = detect_silences(&[
                std::ffi::OsStr::new("-f"),
                std::ffi::OsStr::new("concat"),
                std::ffi::OsStr::new("-safe"),
                std::ffi::OsStr::new("0"),
                std::ffi::OsStr::new("-i"),
                scan.as_os_str(),
            ])
            .into_iter()
            // Buffer offsets -> the timeline's clock.
            .map(|(s, e)| {
                let shift = window_start_ms - started_ms;
                (s + shift, e + shift)
            })
            .collect();
            let _ = std::fs::remove_file(&scan);
            snap_segments(&mut all, &silences);
        }
    }
    let Some((playing, closed)) = all.split_last() else {
        return 0;
    };
    let mut added = 0;
    for segment in closed {
        let end_wall = started_ms + segment.end_ms;
        if end_wall <= cut_until_ms {
            continue; // handled on an earlier pass
        }
        if end_wall > window_end_ms {
            // The announcement is ahead of the newest segment (the muxer is a
            // moment behind): leave the watermark alone so the next pass can
            // cut it once the buffer has caught up.
            continue;
        }
        cut_until_ms = end_wall;
        write_cut_until(dir, cut_until_ms);
        if broadcast_ad_tag(&segment.title)
            || segment.artist.as_deref().is_some_and(broadcast_ad_tag)
        {
            continue; // the station's own ad marker, not a song
        }
        let letters = segment.title.chars().filter(|c| c.is_alphanumeric()).count();
        if segment.seconds() < MIN_TRACK_SECONDS || letters < 2 {
            continue; // jingle, advert or a flickering title
        }
        let start_wall = started_ms + segment.start_ms;
        let Some(plan) = plan_cut(&segments_on_disk, window_start_ms, start_wall, end_wall) else {
            continue; // its head already rolled out of the window
        };
        added += save_cut(
            store,
            root,
            station,
            started_ms,
            segment,
            &segments_on_disk,
            &plan,
            timeline,
        );
    }
    // Stopping mid-song: keep what the buffer already holds, so a listener who
    // stops during a song does not lose it. Nothing else may cut `playing`.
    // A last announcement the station never replaced IS a finished song (the
    // watermark already passed it) — re-cutting it would bump `heard_count`
    // for a song nobody heard again, which is why the start has to be at or
    // after the watermark.
    if finishing
        && playing.seconds() >= MIN_TRACK_SECONDS
        && !broadcast_ad_tag(&playing.title)
        && !playing.artist.as_deref().is_some_and(broadcast_ad_tag)
    {
        let letters = playing.title.chars().filter(|c| c.is_alphanumeric()).count();
        let start_wall = started_ms + playing.start_ms;
        if letters >= 2 && start_wall >= cut_until_ms {
            if let Some(plan) = plan_cut(&segments_on_disk, window_start_ms, start_wall, window_end_ms) {
                added += save_cut(
                    store,
                    root,
                    station,
                    started_ms,
                    playing,
                    &segments_on_disk,
                    &plan,
                    timeline,
                );
            }
        }
        // Nothing after this point can be cut: the buffer is about to go.
        write_cut_until(dir, window_end_ms);
    }
    added
}

/// Cut one planned song and index it (a duplicate is counted on its row
/// instead of stored twice).
#[allow(clippy::too_many_arguments)]
fn save_cut(
    store: &Arc<Store>,
    root: &Path,
    station: &str,
    started_ms: i64,
    segment: &TrackSegment,
    segments_on_disk: &[BufferSegment],
    plan: &CutPlan,
    timeline: &Path,
) -> usize {
    let artist = segment
        .artist
        .clone()
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let id = track_id(&artist, &segment.title);
    let heard_ms = started_ms + segment.start_ms;
    if let Ok(Some(_)) = store.music_track_get(&id) {
        let _ = store.music_track_heard(&id, heard_ms);
        return 0;
    }
    let target = target_path(root, &artist, &segment.title);
    let list = timeline.with_file_name("song-cut.txt");
    let station = Some(station).filter(|s| !s.trim().is_empty());
    if cut_from_buffer(segments_on_disk, plan, &list, &target, &segment.title, &artist, station).is_err() {
        return 0;
    }
    let track = MusicTrack {
        id,
        title: segment.title.clone(),
        artist,
        album: None,
        artwork_url: None,
        station: station.map(|s| s.to_string()),
        file_path: target.to_string_lossy().into_owned(),
        duration_seconds: segment.seconds(),
        // A live listen leaves no capture behind: the buffer it was cut from
        // is the pause/rewind window and is removed with the session.
        source_capture: None,
        first_heard_ms: heard_ms,
        last_heard_ms: heard_ms,
        heard_count: 1,
    };
    match store.music_track_add(&track) {
        Ok(true) => 1,
        _ => {
            let _ = std::fs::remove_file(&target);
            0
        }
    }
}

/// Give a streaming-radio listen a music library, with nothing left behind.
///
/// `dir` is the listener's session directory (the rolling HLS window) and
/// `started_ms` the instant its audio began. ICY metadata is polled on the
/// same cadence as a capture's, written to a timeline beside the buffer, and
/// every song that closes is cut into `Music/` immediately — so a listener who
/// never presses Record still keeps the songs they heard, and the buffer (and
/// the timeline) go away with the session as before.
pub fn spawn_listen_songs(
    store: Arc<Store>,
    dir: PathBuf,
    session_id: String,
    stream_url: String,
    station: String,
    started_ms: i64,
) {
    if std::env::var("THEDOREY_MUSIC_LIBRARY").as_deref() == Ok("0") {
        return;
    }
    let url = stream_url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("radio-listen-songs".into())
        .spawn(move || {
            let timeline = listen_timeline(&dir);
            write_anchor_to(&timeline, started_ms);
            let Some(root) = dir.parent().map(music_root) else {
                return;
            };
            // Titles arrive on their own connection, stamped as they come in;
            // this thread only cuts what they have closed.
            {
                let timeline = timeline.clone();
                let session_id = session_id.clone();
                let _ = std::thread::Builder::new()
                    .name("radio-listen-icy".into())
                    .spawn(move || {
                        let mut last_title = String::new();
                        watch_icy_titles(
                            &url,
                            &|| crate::media::session_active(&session_id),
                            &mut |title| {
                                if title == last_title {
                                    return;
                                }
                                let (artist, song) = split_stream_title(&title);
                                let at = now_ms();
                                append_event(&timeline, at, "song", &song);
                                if let Some(artist) = artist {
                                    append_event(&timeline, at, "artist", &artist);
                                }
                                last_title = title;
                            },
                        );
                    });
            }
            // Let the buffer write its first segments before reading them.
            std::thread::sleep(Duration::from_secs(5));
            loop {
                let alive = crate::media::session_active(&session_id);
                let added = cut_closed_songs(
                    &store,
                    &dir,
                    &root,
                    &station,
                    &timeline,
                    started_ms,
                    !alive,
                );
                if added > 0 {
                    eprintln!("[music] {added} song(s) cut from the {station} listen");
                }
                if !alive {
                    return; // the buffer (and its timeline) is torn down with it
                }
                std::thread::sleep(Duration::from_millis(ICY_POLL_MS));
            }
        });
}

/// Finish a listen the instant it is stopped, before its buffer is deleted.
///
/// The worker notice `session_active` only after the session has left the
/// registry, which is the moment `media::stop` starts removing the directory —
/// so the song that was playing would lose the race. `stop` calls this first.
/// The anchor comes from the timeline itself: the session's own start stamp is
/// recorded AFTER its readiness check, seconds later than the buffer's t=0.
pub fn finalize_listen(store: &Arc<Store>, dir: &Path, station: &str) {
    let timeline = listen_timeline(dir);
    let Some(root) = dir.parent().map(music_root) else {
        return;
    };
    let events = read_events(&timeline);
    if events.is_empty() {
        return;
    }
    let started_ms = capture_base_ms(&events, &dir.join("listen"));
    let added = cut_closed_songs(store, dir, &root, station, &timeline, started_ms, true);
    if added > 0 {
        eprintln!("[music] {added} song(s) kept from the {station} listen's last song");
    }
}

// ---------------------------------------------------------------------
// Organize: drop commercials, merge duplicates
// ---------------------------------------------------------------------

/// A clip shorter than this is a sting, not a song (the cutter already drops
/// anything under 40 s; this catches rows from older builds).
const ORGANIZE_MIN_SECONDS: i64 = 45;
/// Nothing a radio station plays as one "song" runs this long — it is a talk
/// segment, a mix or an ad block the metadata never changed during.
const ORGANIZE_MAX_SECONDS: i64 = 15 * 60;

/// Words that mark a broadcast's non-music entries. Matched on whole words of
/// the normalized artist/title, so "Traffic" the band is spared only when it
/// carries a real song title (see `is_commercial`).
const AD_WORDS: &[&str] = &[
    "commercial",
    "commercials",
    "advertisement",
    "advertising",
    "sponsor",
    "sponsored",
    "promo",
    "promos",
    "jingle",
    "spot",
    "psa",
];

/// Whole-string non-music labels stations put in the now-playing field.
const AD_LABELS: &[&str] = &[
    "ad break",
    "adbreak",
    "ad",
    "ads",
    "station id",
    "station identification",
    "stationid",
    "sweeper",
    "liner",
    "traffic",
    "weather",
    "news",
    "traffic and weather",
    "weather and traffic",
    "newscast",
    "talk",
    "unknown",
    "advert",
    "adverts",
    "break",
    "live",
];

/// Broadcast automation writes an ad break into the now-playing field as an
/// INTERNAL TAG rather than a title: `ADWTAG_120000` is the marker a station's
/// playout software emits for a two-minute break (the number is its length in
/// milliseconds). Nothing of that shape names a song, so it is never described
/// and the page says what it is instead of reading a commercial as lyrics.
fn broadcast_ad_tag(value: &str) -> bool {
    let compact: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    const PREFIXES: [&str; 4] = ["adwtag", "adxtag", "adstag", "adtag"];
    PREFIXES.iter().any(|prefix| match compact.strip_prefix(prefix) {
        // A bare marker is still a marker; anything after it is its length.
        Some(rest) => rest.chars().all(|c| c.is_ascii_digit()),
        None => false,
    })
}

/// Why this row must never be read as a song, or None.
///
/// Deliberately narrower than `is_commercial`: that one also prices durations
/// and station IDs because it exists to DELETE files, and a 42-second interlude
/// or a cut whose artist field repeats the station is still music. A broadcast
/// ad tag is the one shape that is not music by its own name.
pub fn ad_tag_reason(track: &MusicTrack) -> Option<String> {
    for label in [&track.title, &track.artist] {
        if broadcast_ad_tag(label) {
            return Some(format!("“{label}” is a broadcast ad tag, not a song"));
        }
    }
    None
}

/// Record "there is nothing here to describe" for a row that is not a song.
///
/// The row has to be WRITTEN: `music_lyrics_pending` only skips a track once it
/// has an answer, so a skipped-but-unmarked row would take the worker's one
/// track per pass for ever and starve the songs behind it.
fn store_not_a_song(
    store: &Store,
    track: &MusicTrack,
    reason: &str,
) -> Option<crate::store::MusicLyrics> {
    let row = crate::store::MusicLyrics {
        track_id: track.id.clone(),
        state: "none".into(),
        lyrics: String::new(),
        summary: String::new(),
        model: None,
        error: Some(reason.to_string()),
        updated_ms: now_ms(),
    };
    match store.music_lyrics_put(&row) {
        Ok(()) => Some(row),
        Err(e) => {
            eprintln!("[music] could not mark {} as not-a-song: {e}", track.id);
            None
        }
    }
}

/// Why a library row is not music, or None when it looks like a song.
pub fn is_commercial(track: &MusicTrack) -> Option<String> {
    let title = track_key(&track.title);
    let artist = track_key(&track.artist);
    if track.duration_seconds > 0 && track.duration_seconds < ORGANIZE_MIN_SECONDS {
        return Some(format!("only {} s long", track.duration_seconds));
    }
    if track.duration_seconds > ORGANIZE_MAX_SECONDS {
        return Some(format!(
            "{} min long — a talk or ad block, not a song",
            track.duration_seconds / 60
        ));
    }
    for label in [&track.title, &track.artist] {
        if broadcast_ad_tag(label) {
            return Some(format!("a broadcast ad tag (\"{label}\"), not a song"));
        }
    }
    if AD_LABELS.contains(&title.as_str()) {
        return Some(format!("title \"{}\" is a broadcast label", track.title));
    }
    for word in title.split(' ').chain(artist.split(' ')) {
        if AD_WORDS.contains(&word) {
            return Some(format!("names itself an ad (\"{word}\")"));
        }
    }
    // A station relaying its own name as artist and title is an ID, not a song.
    if !artist.is_empty() && artist == title {
        return Some("artist and title are the same string".to_string());
    }
    if let Some(station) = track.station.as_deref() {
        let s = track_key(station);
        if s.len() >= 4 && (artist == s || title == s) {
            return Some(format!("names the station \"{station}\""));
        }
    }
    None
}

/// Identity for merging: the base title with any bracketed suffix
/// ("(Remastered 2011)", "[Live]") and a "feat." tail removed, plus the lead
/// artist. Stricter than `track_id` on purpose NOT being: this merges only
/// near-identical names, never different songs.
pub fn duplicate_key(artist: &str, title: &str) -> String {
    fn strip(value: &str) -> String {
        let mut out = String::new();
        let mut depth = 0;
        for c in value.chars() {
            match c {
                '(' | '[' => depth += 1,
                ')' | ']' if depth > 0 => depth -= 1,
                _ if depth == 0 => out.push(c),
                _ => {}
            }
        }
        out
    }
    fn lead(value: &str) -> String {
        let lower = value.to_lowercase();
        let mut cut = lower.len();
        for sep in [
            " feat.", " feat ", " ft.", " ft ", " featuring ", " with ", " & ", " and ", ", ",
            " x ",
        ] {
            if let Some(i) = lower.find(sep) {
                cut = cut.min(i);
            }
        }
        lower[..cut].to_string()
    }
    let t = lead(&strip(title));
    // "Song - Remastered" style tails
    let t = t.split(" - ").next().unwrap_or(&t).to_string();
    let a = lead(&strip(artist));
    format!("{}\u{1f}{}", track_key(&a), track_key(&t))
}

#[derive(Debug, Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeItem {
    pub id: String,
    pub artist: String,
    pub title: String,
    pub reason: String,
}

#[derive(Debug, Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeReport {
    pub dry_run: bool,
    pub scanned: usize,
    pub commercials: Vec<OrganizeItem>,
    pub duplicates: Vec<OrganizeItem>,
    pub missing: Vec<OrganizeItem>,
    pub bytes_freed: u64,
    pub removed: usize,
}

fn remove_track_file(path: &str, music_root: &Path) -> u64 {
    let p = Path::new(path);
    let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    if std::fs::remove_file(p).is_err() {
        return 0;
    }
    // Drop the artist folder once it is empty, never the library root.
    if let Some(dir) = p.parent() {
        if dir != music_root {
            let _ = std::fs::remove_dir(dir);
        }
    }
    size
}

/// Survey (and, when `dry_run` is false, clean) the music library:
/// 1. rows whose file is gone are dropped;
/// 2. commercials / station IDs / talk blocks are deleted;
/// 3. duplicates (same lead artist + base title) collapse into the best row,
///    keeping the longest file and adding up how often each was heard.
pub fn organize(store: &Arc<Store>, root: &Path, dry_run: bool) -> OrganizeReport {
    let mut report = OrganizeReport {
        dry_run,
        ..Default::default()
    };
    let tracks = store.music_tracks_list().unwrap_or_default();
    report.scanned = tracks.len();
    let item = |t: &MusicTrack, reason: String| OrganizeItem {
        id: t.id.clone(),
        artist: t.artist.clone(),
        title: t.title.clone(),
        reason,
    };

    let mut live: Vec<MusicTrack> = Vec::new();
    for t in tracks {
        if !Path::new(&t.file_path).is_file() {
            report.missing.push(item(&t, "file is gone".into()));
            if !dry_run {
                let _ = store.music_track_delete(&t.id);
                report.removed += 1;
            }
            continue;
        }
        if let Some(reason) = is_commercial(&t) {
            report.commercials.push(item(&t, reason));
            if !dry_run {
                report.bytes_freed += remove_track_file(&t.file_path, root);
                let _ = store.music_track_delete(&t.id);
                report.removed += 1;
            }
            continue;
        }
        live.push(t);
    }

    let mut groups: std::collections::BTreeMap<String, Vec<MusicTrack>> = Default::default();
    for t in live {
        groups
            .entry(duplicate_key(&t.artist, &t.title))
            .or_default()
            .push(t);
    }
    for (_, mut group) in groups {
        if group.len() < 2 {
            continue;
        }
        // Longest file wins (a full cut beats a clipped one), then the most heard.
        group.sort_by(|a, b| {
            b.duration_seconds
                .cmp(&a.duration_seconds)
                .then(b.heard_count.cmp(&a.heard_count))
                .then(a.first_heard_ms.cmp(&b.first_heard_ms))
        });
        let keep = group.remove(0);
        for dup in group {
            report.duplicates.push(item(
                &dup,
                format!("same song as \"{} — {}\"", keep.artist, keep.title),
            ));
            if !dry_run {
                let _ = store.music_track_absorb(
                    &keep.id,
                    dup.heard_count,
                    dup.first_heard_ms,
                    dup.last_heard_ms,
                );
                if dup.file_path != keep.file_path {
                    report.bytes_freed += remove_track_file(&dup.file_path, root);
                }
                let _ = store.music_track_delete(&dup.id);
                report.removed += 1;
            }
        }
    }
    report
}

// ---------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn track(artist: &str, title: &str, secs: i64) -> MusicTrack {
        MusicTrack {
            id: track_id(artist, title),
            title: title.into(),
            artist: artist.into(),
            album: None,
            artwork_url: None,
            station: Some("KLVK".into()),
            file_path: String::new(),
            duration_seconds: secs,
            source_capture: None,
            first_heard_ms: 1,
            last_heard_ms: 2,
            heard_count: 1,
        }
    }

    #[test]
    fn a_boundary_snaps_to_the_nearest_quiet_gap_or_stays() {
        let gaps = [(100_000, 101_000), (130_000, 131_000)];
        assert_eq!(snap_boundary(105_000, &gaps, SNAP_WINDOW_MS), 100_500);
        assert_eq!(snap_boundary(160_000, &gaps, SNAP_WINDOW_MS), 160_000);
        assert_eq!(snap_boundary(5, &[], SNAP_WINDOW_MS), 5);
    }

    #[test]
    fn snapped_segments_share_one_boundary_and_stay_ordered() {
        let mut segs = vec![
            TrackSegment { artist: Some("A".into()), title: "x".into(), start_ms: 0, end_ms: 100_000 },
            TrackSegment { artist: Some("B".into()), title: "y".into(), start_ms: 100_000, end_ms: 200_000 },
        ];
        snap_segments(&mut segs, &[(108_000, 110_000)]);
        assert_eq!(segs[0].end_ms, 109_000);
        assert_eq!(segs[1].start_ms, 109_000);
    }

    #[test]
    fn silencedetect_output_is_parsed() {
        let text = "[silencedetect @ 0x1] silence_start: 12.5\n[silencedetect @ 0x1] silence_end: 13.25 | silence_duration: 0.75\n";
        assert_eq!(parse_silences(text), vec![(12_500, 13_250)]);
    }

    #[test]
    fn commercials_are_told_from_songs() {
        assert!(is_commercial(&track("Acme", "Commercial Break", 120)).is_some());
        assert!(is_commercial(&track("KLVK", "Station ID", 60)).is_some());
        assert!(is_commercial(&track("Band", "Song", 20)).is_some());
        assert!(is_commercial(&track("Host", "Morning Show", 3600)).is_some());
        assert!(is_commercial(&track("KLVK", "Anything Real", 200)).is_some());
        // A playout tag is an ad break, not a song with an odd name.
        assert!(is_commercial(&track("", "ADWTAG_120000", 120)).is_some());
        assert!(is_commercial(&track("Traffic", "Dear Mr. Fantasy", 240)).is_none());
        assert!(is_commercial(&track("Queen", "Bohemian Rhapsody", 355)).is_none());
    }

    #[test]
    fn the_scheduled_pass_drops_ad_tags_and_keeps_the_songs() {
        let root = std::env::temp_dir().join(format!("music-ads-{}", now_ms()));
        let store = Arc::new(Store::open(&root.join("ads.db")).unwrap());
        let music = root.join("Music");
        std::fs::create_dir_all(&music).unwrap();
        let mut files = Vec::new();
        for (artist, title) in [("", "ADWTAG_120000"), ("Queen", "Under Pressure")] {
            let mut t = track(artist, title, 200);
            t.file_path = music
                .join(format!("{}.m4a", t.id))
                .to_string_lossy()
                .into_owned();
            std::fs::write(&t.file_path, b"x").unwrap();
            store.music_track_add(&t).unwrap();
            files.push(t.file_path.clone());
        }
        // A playlist holds the ad tag too: the sweep must take the membership
        // with the row rather than leave an id behind that counts as a song.
        let tag_id = track_id("", "ADWTAG_120000");
        store.music_playlist_create("pl-ads", "Road trip", 1).unwrap();
        store.music_playlist_track_set("pl-ads", &tag_id, true, 2).unwrap();

        // A survey changes nothing, and names the ONE row that is not music.
        let planned = sweep_ad_tags(&store, &root, true);
        assert_eq!(planned.len(), 1);
        assert_eq!(store.music_tracks_list().unwrap().len(), 2);

        let dropped = sweep_ad_tags(&store, &root, false);
        assert_eq!(dropped.len(), 1);
        let left = store.music_tracks_list().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].title, "Under Pressure");
        let lists = store.music_playlists_list().unwrap();
        let list = lists.iter().find(|l| l.id == "pl-ads").unwrap();
        assert!(list.track_ids.is_empty(), "a swept song left a dangling playlist id");
        // The row and its file go together; the song and its file stay.
        assert!(!std::path::Path::new(&files[0]).exists());
        assert!(std::path::Path::new(&files[1]).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_broadcast_ad_tag_is_never_read_as_a_song() {
        assert!(ad_tag_reason(&track("", "ADWTAG_120000", 120)).is_some());
        assert!(ad_tag_reason(&track("ADWTAG_120000", "", 120)).is_some());
        // The rule is the TAG SHAPE, not the letters: a real title that merely
        // starts the same way keeps its description.
        assert!(ad_tag_reason(&track("Band", "Adtag Song", 200)).is_none());
        assert!(ad_tag_reason(&track("Queen", "Under Pressure", 245)).is_none());
    }

    #[test]
    fn near_identical_names_share_a_duplicate_key() {
        assert_eq!(
            duplicate_key("Queen", "Under Pressure (Remastered 2011)"),
            duplicate_key("Queen", "Under Pressure")
        );
        assert_eq!(
            duplicate_key("Queen feat. David Bowie", "Under Pressure - Live"),
            duplicate_key("Queen", "Under Pressure")
        );
        assert_ne!(
            duplicate_key("Queen", "Under Pressure"),
            duplicate_key("Queen", "Somebody to Love")
        );
    }

    #[test]
    fn organize_removes_ads_and_merges_duplicates() {
        let root = std::env::temp_dir().join(format!("music-org-{}", now_ms()));
        std::fs::create_dir_all(&root).unwrap();
        let store = Arc::new(Store::open(&root.join("o.db")).unwrap());
        let mk = |artist: &str, title: &str, secs: i64, heard: i64| {
            let dir = root.join(artist);
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("{title}.m4a"));
            std::fs::write(&file, b"x").unwrap();
            let mut t = track(artist, title, secs);
            t.file_path = file.to_string_lossy().into();
            t.heard_count = heard;
            store.music_track_add(&t).unwrap();
        };
        mk("Queen", "Under Pressure", 240, 2);
        mk("Queen", "Under Pressure (Remastered)", 200, 3);
        mk("Acme", "Commercial Break", 90, 1);
        mk("Queen", "Radio Ga Ga", 300, 1);

        let dry = organize(&store, &root, true);
        assert_eq!(dry.commercials.len(), 1);
        assert_eq!(dry.duplicates.len(), 1);
        assert_eq!(store.music_tracks_list().unwrap().len(), 4, "dry run keeps all");

        let done = organize(&store, &root, false);
        assert_eq!(done.removed, 2);
        let left = store.music_tracks_list().unwrap();
        assert_eq!(left.len(), 2);
        let kept = left.iter().find(|t| t.title == "Under Pressure").unwrap();
        assert_eq!(kept.heard_count, 5, "history is summed");
        assert!(!root.join("Acme").exists(), "empty artist folder removed");
        let _ = std::fs::remove_dir_all(&root);
    }

    fn ev(at_s: i64, field: &str, value: &str) -> MarkEvent {
        MarkEvent {
            at_ms: at_s * 1000,
            field: field.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn title_then_artist_becomes_one_tagged_song() {
        let events = vec![
            ev(10, "song", "Bohemian Rhapsody"),
            ev(12, "artist", "Queen"),
            ev(370, "song", "Under Pressure"),
            ev(372, "artist", "Queen"),
        ];
        let segs = segments(&events, 600_000, 40);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].title, "Bohemian Rhapsody");
        assert_eq!(segs[0].artist.as_deref(), Some("Queen"));
        assert_eq!(segs[0].start_ms, 10_000);
        // The song runs until the NEXT one starts, not until its own echo.
        assert_eq!(segs[0].end_ms, 370_000);
        assert_eq!(segs[1].start_ms, 370_000);
        assert_eq!(segs[1].end_ms, 600_000);
    }

    #[test]
    fn repeated_announcements_do_not_split_a_song() {
        let events = vec![
            ev(0, "song", "One"),
            ev(30, "song", "One"),
            ev(60, "song", "One"),
            ev(180, "song", "Two"),
        ];
        let segs = segments(&events, 300_000, 40);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].end_ms, 180_000);
    }

    #[test]
    fn jingles_and_ad_breaks_are_dropped() {
        let events = vec![
            ev(0, "song", "A real song"),
            ev(200, "song", "Station jingle"),
            ev(215, "song", "Another real song"),
        ];
        let segs = segments(&events, 500_000, 40);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].title, "A real song");
        assert_eq!(segs[1].title, "Another real song");
        assert_eq!(segs[1].start_ms, 215_000);
    }

    #[test]
    fn an_artist_announced_before_its_song_tags_the_next_one() {
        let events = vec![
            ev(0, "artist", "The Cure"),
            ev(5, "song", "Friday I'm in Love"),
        ];
        let segs = segments(&events, 200_000, 40);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].artist.as_deref(), Some("The Cure"));
    }

    #[test]
    fn short_or_tinny_titles_are_not_songs() {
        let events = vec![ev(0, "song", "x"), ev(100, "song", "Real Song")];
        let segs = segments(&events, 400_000, 40);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].title, "Real Song");
    }

    #[test]
    fn stream_titles_split_on_the_usual_separators() {
        assert_eq!(
            split_stream_title("Daft Punk - One More Time"),
            (Some("Daft Punk".to_string()), "One More Time".to_string())
        );
        assert_eq!(
            split_stream_title("Sigur Rós – Hoppípolla"),
            (Some("Sigur Rós".to_string()), "Hoppípolla".to_string())
        );
        // No separator: the title is all we know.
        assert_eq!(
            split_stream_title("Just A Title"),
            (None, "Just A Title".to_string())
        );
        assert_eq!(split_stream_title("  "), (None, String::new()));
    }

    #[test]
    fn one_song_recorded_twice_has_one_id() {
        assert_eq!(
            track_id("Queen", "Don't Stop Me Now"),
            track_id("queen", "Dont Stop Me Now")
        );
        assert_ne!(track_id("Queen", "One"), track_id("Queen", "Two"));
    }

    #[test]
    fn names_are_filesystem_safe_and_never_empty() {
        assert_eq!(safe_name("AC/DC", "Unknown Artist"), "AC_DC");
        assert_eq!(safe_name("  ...  ", "Unknown Artist"), "Unknown Artist");
        assert_eq!(safe_name("Sigur Rós", "x"), "Sigur Rós");
    }

    #[test]
    fn the_target_never_overwrites_an_existing_song() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-music-target-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(dir.join("Queen")).unwrap();
        std::fs::write(dir.join("Queen").join("One.m4a"), b"x").unwrap();
        let next = target_path(&dir, "Queen", "One");
        assert_eq!(next.file_name().unwrap(), "One (2).m4a");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_timeline_dedupes_repeats_and_skips_non_music_fields() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-music-timeline-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let timeline = dir.join("cap.mp4.nowplaying.jsonl");
        append_event(&timeline, 1, "song", "Song A");
        append_event(&timeline, 2, "song", "Song A"); // repeat
        append_event(&timeline, 3, "name", "KUPD"); // SIS identity
        append_event(&timeline, 4, "artist", "Band");
        let events = read_events(&timeline);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].field, "song");
        assert_eq!(events[1].value, "Band");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The ICY protocol over a REAL socket: ask for metadata, skip
    /// `icy-metaint` audio bytes, read the length byte (in 16-byte units) and
    /// the `StreamTitle` block. An off-by-one here silently loses every
    /// internet station's songs, so it is exercised against a local server
    /// rather than trusted.
    #[test]
    fn icy_stream_title_is_read_from_a_live_socket() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let Ok((mut sock, _)) = listener.accept() else {
                return;
            };
            let mut request = [0u8; 1024];
            let _ = sock.read(&mut request);
            sock.write_all(
                b"HTTP/1.0 200 OK\r\nicy-metaint: 16\r\nContent-Type: audio/mpeg\r\n\r\n",
            )
            .unwrap();
            sock.write_all(&[0u8; 16]).unwrap(); // the audio the block follows
            let mut block = b"StreamTitle='Daft Punk - One More Time';".to_vec();
            let units = block.len().div_ceil(16);
            block.resize(units * 16, 0); // ICY pads the block to 16-byte units
            sock.write_all(&[units as u8]).unwrap();
            sock.write_all(&block).unwrap();
            let _ = sock.flush();
            std::thread::sleep(Duration::from_millis(300));
        });
        let title = fetch_icy_title(&format!("http://{addr}/stream"));
        assert_eq!(title.as_deref(), Some("Daft Punk - One More Time"));
    }

    /// End-to-end over a REAL capture file: the timeline cuts it into
    /// separate tagged m4a files with the audio intact and the library rows
    /// pointing at them. Skipped when ffmpeg is not installed.
    #[test]
    fn a_real_capture_is_cut_into_tagged_songs() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-music-extract-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        // Real captures are named `<title>_<epochMs>`; the timeline anchor
        // carries the same instant.
        let start = now_ms();
        let capture = recordings.join(format!("KUPD_{start}.mp4"));
        // 90 s of two tones, AAC — the shape a radio capture has.
        let made = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:duration=90"])
            .args(["-c:a", "aac", "-b:a", "128k"])
            .arg(&capture)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !made || !capture.is_file() {
            eprintln!("ffmpeg unavailable — skipping the extraction test");
            return;
        }
        let timeline = capture_timeline(&capture);
        write_anchor(&capture, start);
        append_event(&timeline, start, "song", "First Song");
        append_event(&timeline, start + 1_000, "artist", "The Band");
        append_event(&timeline, start + 50_000, "song", "Second Song");
        append_event(&timeline, start + 51_000, "artist", "The Band");

        let store = std::sync::Arc::new(Store::open(&dir.join("t.db")).unwrap());
        // The capture's library row is where the station and the real length
        // come from (the watcher writes both when a recording ends).
        store
            .recordings_upsert(
                &capture.to_string_lossy(),
                "radio",
                Some("KUPD"),
                Some("FM 101.1"),
                "2026-10-25T12:00:00Z",
                90,
                std::fs::metadata(&capture)
                    .map(|m| m.len() as i64)
                    .unwrap_or(0),
                "mp4",
            )
            .unwrap();
        let outcome = extract_capture(&store, &capture, &music_root(&recordings));
        assert!(
            outcome.error.is_none(),
            "extract error: {:?}",
            outcome.error
        );
        assert_eq!(outcome.tracks, 2, "two songs");

        let tracks = store.music_tracks_list().unwrap();
        assert_eq!(tracks.len(), 2);
        let first = tracks.iter().find(|t| t.title == "First Song").unwrap();
        assert_eq!(first.artist, "The Band");
        assert_eq!(first.station.as_deref(), Some("FM 101.1"));
        assert!(Path::new(&first.file_path).is_file());
        assert_eq!(first.duration_seconds, 50, "first song runs until the next");
        let second = tracks.iter().find(|t| t.title == "Second Song").unwrap();
        assert_eq!(
            second.duration_seconds, 40,
            "last song runs to the end of the file"
        );
        // The tags ride the FILE, not just the row: a song copied out of the
        // library still says what it is (read back with ffprobe, the same
        // tool the app uses everywhere).
        if let Ok(out) = std::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "format_tags=title,artist,comment",
                "-of",
                "default=nw=1",
                &first.file_path,
            ])
            .output()
        {
            let tags = String::from_utf8_lossy(&out.stdout).to_string();
            assert!(tags.contains("First Song"), "title tag missing: {tags}");
            assert!(tags.contains("The Band"), "artist tag missing: {tags}");
            assert!(tags.contains("FM 101.1"), "provenance tag missing: {tags}");
        }

        // Two directory levels so the retention sweeper can never see it.
        let rel = Path::new(&first.file_path)
            .strip_prefix(&recordings)
            .unwrap()
            .to_path_buf();
        assert_eq!(rel.iter().count(), 3, "{rel:?}");

        // Second pass: nothing new, no duplicate files.
        let marker = read_marker(&capture);
        assert!(marker.is_some());
        let again = sweep(&store, &recordings);
        assert_eq!(again.tracks, 0);
        assert_eq!(store.music_tracks_list().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn buffer(names: &[(&str, f64)]) -> Vec<BufferSegment> {
        names
            .iter()
            .map(|(name, seconds)| BufferSegment {
                path: PathBuf::from(name),
                seconds: *seconds,
            })
            .collect()
    }

    #[test]
    fn a_song_is_mapped_onto_the_segments_that_still_hold_it() {
        // 11 x 2 s segments starting at t=0; the song runs 10.5 s → 20.5 s.
        let segs = buffer(&(0..11).map(|_| ("seg.ts", 2.0)).collect::<Vec<_>>());
        let plan = plan_cut(&segs, 0, 10_500, 20_500).expect("a plan");
        // Segments 5..=10 hold it (5 starts at 10.0, 10 starts at 20.0).
        assert_eq!(plan.segments.first(), Some(&5));
        assert_eq!(plan.segments.last(), Some(&10));
        assert!((plan.skip_seconds - 0.5).abs() < 0.001, "{plan:?}");
        assert!((plan.length_seconds - 10.0).abs() < 0.001, "{plan:?}");
    }

    #[test]
    fn a_song_whose_head_rolled_out_of_the_window_is_not_half_cut() {
        // The window now starts at t=30 s; the song began at 10 s.
        let segs = buffer(&(0..10).map(|_| ("seg.ts", 2.0)).collect::<Vec<_>>());
        assert!(plan_cut(&segs, 30_000, 10_000, 45_000).is_none());
        // A song running past the live edge is cut to what exists.
        let plan = plan_cut(&segs, 0, 15_000, 60_000).expect("a plan");
        assert!((plan.length_seconds - 5.0).abs() < 0.001, "{plan:?}");
        // Nothing in the window at all.
        assert!(plan_cut(&segs, 0, 90_000, 120_000).is_none());
    }

    #[test]
    fn the_live_playlist_is_read_in_play_order() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-music-buffer-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["seg007.ts", "seg008.ts", "seg009.ts"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        // Shaped like ffmpeg's output: headers, media sequence (the window
        // rolls, so the first segment is NOT seg000) and a deleted one.
        std::fs::write(
            dir.join("live.m3u8"),
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n\
             #EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2.002,\nseg007.ts\n\
             #EXTINF:2.000,\nseg008.ts\n#EXTINF:1.998,\nseg009.ts\n\
             #EXTINF:2.000,\nseg010.ts\n",
        )
        .unwrap();
        let segs = read_buffer_segments(&dir);
        // seg010.ts is still being written (not on disk yet) — skipped, not a
        // hole in the timeline.
        assert_eq!(segs.len(), 3, "{segs:?}");
        assert!(segs[0].path.ends_with("seg007.ts"));
        assert!(segs[2].path.ends_with("seg009.ts"));
        assert!((segs[1].seconds - 2.0).abs() < 0.001);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The whole live path over a REAL buffer: ffmpeg writes a rolling HLS
    /// window like the listen buffer, the station's metadata sits on the
    /// timeline, and the songs are cut out of the segments with nothing but
    /// the song files left behind. Skipped when ffmpeg is missing.
    #[test]
    fn a_live_listen_is_cut_into_songs_with_no_capture_left() {
        let root = std::env::temp_dir().join(format!(
            "thedorey-music-live-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let dir = root.join("radio-ts-test");
        std::fs::create_dir_all(&dir).unwrap();
        let made = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(["-f", "lavfi", "-i", "sine=frequency=330:duration=120"])
            .args(["-c:a", "aac", "-b:a", "128k"])
            .args(["-f", "hls", "-hls_time", "2", "-hls_list_size", "0"])
            .arg("-hls_segment_filename")
            .arg(dir.join("seg%03d.ts"))
            .arg(dir.join("live.m3u8"))
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !made || read_buffer_segments(&dir).is_empty() {
            eprintln!("ffmpeg unavailable — skipping the live extraction test");
            return;
        }
        let segments_on_disk = read_buffer_segments(&dir);
        let buffered_ms: f64 = segments_on_disk.iter().map(|s| s.seconds).sum::<f64>() * 1000.0;
        let started = now_ms() - buffered_ms as i64 - 500;
        let timeline = listen_timeline(&dir);
        write_anchor_to(&timeline, started);
        // The first announcement lands a second into the buffer (a listener
        // arrives mid-song); the second one closes it.
        append_event(&timeline, started + 1_000, "song", "First Live Song");
        append_event(&timeline, started + 1_500, "artist", "Live Band");
        append_event(
            &timeline,
            started + 61_000,
            "song",
            "Second Live Song",
        );
        append_event(&timeline, started + 61_500, "artist", "Live Band");

        let store = std::sync::Arc::new(Store::open(&root.join("live.db")).unwrap());
        let music = music_root(&root);
        // While the listen is running only the CLOSED song is cut. The second
        // one is still playing, and cutting it here would file a fragment and
        // then re-count it on every poll.
        let added = cut_closed_songs(
            &store,
            &dir,
            &music,
            "America's Country",
            &timeline,
            started,
            false,
        );
        assert_eq!(added, 1, "one closed song: {:?}", store.music_tracks_list());
        let first = store
            .music_tracks_list()
            .unwrap()
            .into_iter()
            .find(|t| t.title == "First Live Song")
            .expect("the closed song is stored");
        assert_eq!(first.artist, "Live Band");
        assert_eq!(first.station.as_deref(), Some("America's Country"));
        assert!(first.source_capture.is_none(), "a listen leaves no capture");
        assert!(Path::new(&first.file_path).is_file());
        assert!(
            first.duration_seconds >= 58 && first.duration_seconds <= 62,
            "the whole song, not a fragment: {}",
            first.duration_seconds
        );
        assert_eq!(first.heard_count, 1);
        // The buffer and its timeline are the ONLY other files — no capture.
        assert!(dir.join("live.m3u8").is_file());
        assert!(!dir.join("listen.mp4").exists());

        // A later poll while the song still plays must not touch it at all.
        let added = cut_closed_songs(
            &store,
            &dir,
            &music,
            "America's Country",
            &timeline,
            started,
            false,
        );
        assert_eq!(added, 0);
        let tracks = store.music_tracks_list().unwrap();
        assert_eq!(tracks.len(), 1, "nothing new while the song plays");
        assert_eq!(
            tracks[0].heard_count, 1,
            "the playing song is not re-cut on every poll"
        );

        // Stopping keeps the song that was playing: `media::stop` calls this
        // before it deletes the buffer, and the anchor comes from the timeline
        // (the session's own start stamp is recorded seconds later).
        finalize_listen(&store, &dir, "America's Country");
        let added = cut_closed_songs(
            &store,
            &dir,
            &music,
            "America's Country",
            &timeline,
            started,
            true,
        );
        assert_eq!(added, 0, "the stop pass already kept it");
        let tracks = store.music_tracks_list().unwrap();
        assert_eq!(tracks.len(), 2, "no duplicate rows");
        assert!(tracks.iter().any(|t| t.title == "Second Live Song"));
        // The station never announced a third song, so the LAST announcement
        // is a finished song, not one still playing: a second stop must not
        // count it as heard again.
        finalize_listen(&store, &dir, "America's Country");
        let heard: Vec<(String, i64)> = store
            .music_tracks_list()
            .unwrap()
            .into_iter()
            .map(|t| (t.title, t.heard_count))
            .collect();
        assert!(
            heard.iter().all(|(_, count)| *count == 1),
            "a re-finalize re-heard songs: {heard:?}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
