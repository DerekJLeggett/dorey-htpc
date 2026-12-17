//! Podcast episode capture: download → whisper transcript → Ollama summary.
//!
//! Subscribed shows are discovered from their own feed (no central API), the
//! newest few episodes of each show are downloaded into
//! `<app-data>/podcast-cache/`, the embedded faster-whisper batch transcribes
//! them, and the local model writes a per-episode summary. The subscribed
//! podcasts page renders the summary under each episode it belongs to.
//!
//! Cost control is the whole design:
//! * only the newest N episodes per show are downloaded and KEPT, where N is
//!   About's choice (1-20, default 3) or `THEDOREY_PODCAST_EPISODES`; every
//!   older capture is deleted with its files on the next pass. What it added
//!   to the knowledge index (entity mentions, analyses) is its own table and
//!   stays, so retention never unlearns a source;
//! * downloads are capped (`THEDOREY_PODCAST_MAX_MB`, default 600) and
//!   video-only episodes are skipped — whisper needs the audio, not the MP4;
//! * ONE episode moves through each stage per scheduler tick (5 min), so a
//!   backlog drains in the background without pinning the machine;
//! * failed downloads/transcripts retry after 6 h, not every tick;
//! * the same transcript also yields TIMELINE CHAPTERS (high-level topics with
//!   the transcript time they start at), so the player can show where in the
//!   episode each subject is discussed.
//!
//! Everything is a row state, so quitting the app mid-transcription resumes
//! cleanly on the next launch (a `running` transcript is retried).

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use sha1::{Digest, Sha1};

use crate::feed_briefing::{
    parse_date_ms, parse_feed, plain_text, ParsedEnclosure, ParsedFeed, ParsedItem,
};
use crate::store::{PodcastChapter, PodcastEpisode, Store};

const TICK: Duration = Duration::from_secs(5 * 60);
const FIRST_PASS_DELAY: Duration = Duration::from_secs(150);
const FEED_TIMEOUT: Duration = Duration::from_secs(25);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// A requested video episode is streamed through ffmpeg (a 2 h 1080p MP4 is
/// ~3 GB); the bound is wall-clock, not bytes, because only the audio track
/// is written locally.
const VIDEO_EXTRACT_TIMEOUT: Duration = Duration::from_secs(60 * 60);
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
pub const DEFAULT_KEEP: usize = 3;
const KEEP_MAX: i64 = 20;
const DEFAULT_MAX_MB: u64 = 600;
const RETRY_FAILED_MS: i64 = 6 * 60 * 60 * 1000;

/// Chapter digest: one line per this many seconds of speech, so the model
/// sees structure without a 40k-word transcript (and every line carries a real
/// transcript timestamp the answer can be snapped back onto).
const CHAPTER_BLOCK_SECONDS: i64 = 60;
const CHAPTER_BLOCK_CHARS: usize = 280;
const CHAPTER_DIGEST_MAX_CHARS: usize = 12_000;
/// A proposed boundary is pulled onto the nearest real cue within this window;
/// a timestamp further away is a model invention and is dropped.
const CHAPTER_SNAP_SECONDS: i64 = 90;
/// Two markers closer than this are the same topic twice.
const CHAPTER_MIN_GAP_SECONDS: i64 = 30;
const CHAPTER_MAX: usize = 14;
/// Fewer than this is not a timeline — the row is marked attempted anyway.
const CHAPTER_MIN: usize = 2;

pub const DOWNLOAD_PENDING: &str = "pending";
pub const DOWNLOAD_DOWNLOADING: &str = "downloading";
pub const DOWNLOAD_DONE: &str = "downloaded";
pub const DOWNLOAD_FAILED: &str = "failed";

pub const TRANSCRIPT_PENDING: &str = "pending";
/// Row note (transcript_error, state stays pending) shown under the episode
/// while faster-whisper is not installed.
pub const STT_MISSING: &str = "speech-to-text is not installed — install it from About";
pub const TRANSCRIPT_RUNNING: &str = "running";
pub const TRANSCRIPT_DONE: &str = "done";
pub const TRANSCRIPT_FAILED: &str = "failed";

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PodcastAiReport {
    /// Shows whose feed was read successfully.
    pub feeds: usize,
    /// Episodes recorded from those feeds.
    pub episodes: usize,
    pub downloaded: usize,
    pub transcribed: usize,
    /// Captures deleted because they fell outside the retained window.
    pub pruned: usize,
    pub summarized: usize,
    /// Episodes that gained timeline chapter markers this pass.
    pub chapters: usize,
    pub errors: Vec<String>,
}

/// One capture run at a time, app-wide: the scheduler and a manual
/// "Summarize now" must not transcribe two episodes through the same CPU/GPU.
fn pipeline_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

// ---------------------------------------------------------------------------
// Live capture progress (in-memory, per episode)
// ---------------------------------------------------------------------------
//
// A requested VIDEO episode streams a 1-3 GB MP4 through ffmpeg for up to an
// hour, while the page only re-reads rows every 45 s — so the row sat on
// "Downloading…" with no sign of movement (and looked hung). These entries
// live only while the shell is working on that episode: the HTTP download loop
// and ffmpeg's own `-progress` stream update them every few hundred kB, and the
// page polls `podcast_ai_progress` while it is open.

/// One in-flight capture, shaped for the page.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureProgress {
    pub episode_id: String,
    pub feed_url: String,
    /// `downloading` (HTTP audio) | `extracting` (audio from a video).
    pub stage: String,
    /// 0..100 when the total is known (content length, or the feed's duration).
    pub percent: Option<f64>,
    /// Bytes on disk so far.
    pub bytes: Option<u64>,
    /// Media seconds processed (video extraction only).
    pub seconds: Option<f64>,
}

/// A pass that panicked never clears its own entry; a progress row must not
/// outlive the work it describes, so reads drop anything this old.
const PROGRESS_MAX_AGE: Duration = Duration::from_secs(3 * 60 * 60);

type ProgressEntries = std::collections::BTreeMap<String, (std::time::Instant, CaptureProgress)>;

fn progress_map() -> &'static Mutex<ProgressEntries> {
    static M: OnceLock<Mutex<ProgressEntries>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(ProgressEntries::new()))
}

/// Every capture the shell is working on right now (empty when idle).
pub fn capture_progress() -> Vec<CaptureProgress> {
    let Ok(mut map) = progress_map().lock() else {
        return Vec::new();
    };
    map.retain(|_, (at, _)| at.elapsed() < PROGRESS_MAX_AGE);
    map.values().map(|(_, p)| p.clone()).collect()
}

/// Writes one episode's progress and clears it when the capture ends. Clearing
/// on Drop means a failed download, an ffmpeg timeout or an early return leaves
/// nothing behind for the page to poll forever.
struct ProgressHandle {
    key: String,
    episode_id: String,
    feed_url: String,
}

/// Write one entry. Free, because the ffmpeg reader thread publishes while it
/// works but must NOT clear the entry when it ends — the owner handle does
/// that (a second handle's Drop would delete progress the caller still expects).
fn publish(
    key: &str,
    episode_id: &str,
    feed_url: &str,
    stage: &str,
    percent: Option<f64>,
    bytes: Option<u64>,
    seconds: Option<f64>,
) {
    let entry = CaptureProgress {
        episode_id: episode_id.to_string(),
        feed_url: feed_url.to_string(),
        stage: stage.to_string(),
        percent: percent.map(|p| p.clamp(0.0, 100.0)),
        bytes,
        seconds,
    };
    if let Ok(mut map) = progress_map().lock() {
        map.insert(key.to_string(), (std::time::Instant::now(), entry));
    }
}

impl ProgressHandle {
    /// A handle for tests that exercise the extraction without an episode row
    /// (the progress map is process-local and simply records an entry).
    #[cfg(test)]
    fn for_test() -> Self {
        Self {
            key: "test|episode".into(),
            episode_id: "episode".into(),
            feed_url: "test".into(),
        }
    }

    fn new(episode: &PodcastEpisode) -> Self {
        Self {
            // Rows are keyed by (profile, episode_id); the page matches on the
            // feed as well, so two profiles cannot see each other's capture.
            key: format!("{}|{}", episode.feed_url, episode.episode_id),
            episode_id: episode.episode_id.clone(),
            feed_url: episode.feed_url.clone(),
        }
    }

    fn report(&self, stage: &str, percent: Option<f64>, bytes: Option<u64>, seconds: Option<f64>) {
        publish(
            &self.key,
            &self.episode_id,
            &self.feed_url,
            stage,
            percent,
            bytes,
            seconds,
        );
    }
}

impl Drop for ProgressHandle {
    fn drop(&mut self) {
        if let Ok(mut map) = progress_map().lock() {
            map.remove(&self.key);
        }
    }
}

fn env_i64(name: &str, default: i64, min: i64, max: i64) -> i64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// About's setting: how many of each show's newest episodes are downloaded
/// and kept. A global choice, like the caption language.
pub const KEEP_PREF: &str = "podcast_keep_episodes";

/// The deployment default when About has no choice.
pub fn env_keep_episodes() -> usize {
    env_i64("THEDOREY_PODCAST_EPISODES", DEFAULT_KEEP as i64, 1, KEEP_MAX) as usize
}

/// About's choice wins over the env var; an unusable value falls back to it.
pub fn keep_episodes(store: &Store) -> usize {
    let chosen = store.pref_get(KEEP_PREF).ok().flatten();
    keep_episodes_with(chosen.as_deref())
}

fn keep_episodes_with(chosen: Option<&str>) -> usize {
    chosen
        .and_then(|v| v.trim().parse::<i64>().ok())
        .map(|v| v.clamp(1, KEEP_MAX))
        .unwrap_or_else(|| env_keep_episodes() as i64) as usize
}

/// Shows that keep a different number of episodes than the global count, as a
/// JSON object keyed by feed URL (`{"https://feed": 5}`). Most shows have no
/// entry, so this stays empty on a library nobody has given a window to.
pub const OVERRIDES_PREF: &str = "podcast_keep_overrides";

/// Every show's own window, clamped to the same 1..=KEEP_MAX range the global
/// setting uses. A corrupt file reads as no overrides at all: the global count
/// is always a usable answer.
pub fn keep_overrides(
    store: &Store,
) -> std::collections::BTreeMap<String, usize> {
    let raw = store.pref_get(OVERRIDES_PREF).ok().flatten().unwrap_or_default();
    serde_json::from_str::<std::collections::BTreeMap<String, i64>>(&raw)
        .map(|map| {
            map.into_iter()
                .filter(|(key, _)| !key.trim().is_empty())
                .map(|(key, value)| (key, value.clamp(1, KEEP_MAX) as usize))
                .collect()
        })
        .unwrap_or_default()
}

/// The window THIS show is kept at: its own number, else About's.
pub fn keep_for(store: &Store, feed_url: &str) -> usize {
    keep_overrides(store)
        .get(feed_url.trim())
        .copied()
        .unwrap_or_else(|| keep_episodes(store))
}

/// Give one show its own window, or clear it (`None`) so the global count
/// applies again. Answers what is enforced for that show afterwards.
pub fn set_keep_for(
    store: &Store,
    feed_url: &str,
    count: Option<usize>,
) -> Result<usize, String> {
    let key = feed_url.trim();
    if key.is_empty() {
        return Err("a show's feed URL is required".into());
    }
    let mut map = keep_overrides(store);
    match count {
        Some(n) if !(1..=KEEP_MAX as usize).contains(&n) => {
            return Err(format!("pick a whole number between 1 and {KEEP_MAX}"))
        }
        Some(n) => {
            map.insert(key.to_string(), n);
        }
        None => {
            map.remove(key);
        }
    }
    let json = serde_json::to_string(&map).map_err(|e| e.to_string())?;
    store.pref_set(OVERRIDES_PREF, &json)?;
    Ok(keep_for(store, key))
}

/// Sweep every show down to its newest `keep` episodes: rows, audio and whisper
/// sidecars for the rest. Returns how many captures went.
///
/// The entity mentions of a swept capture are deliberately NOT touched — a
/// dossier is the knowledge index's own row, so lowering this setting must not
/// unlearn what the episode said.
pub fn trim(store: &Store, profile_id: i64, cache: &Path) -> usize {
    // Per feed, because a show can carry its own window: one number for the
    // whole library would trim a show somebody widened, or leave one alone
    // that they narrowed.
    let feeds: Vec<String> = store
        .podcast_episodes_list(profile_id)
        .map(|rows| {
            rows.into_iter()
                .map(|row| row.feed_url)
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect()
        })
        .unwrap_or_default();
    let mut removed = 0;
    for feed_url in feeds {
        removed += trim_feed(store, profile_id, cache, &feed_url);
    }
    removed
}

/// One show's window, applied on demand (the subscribed card's own button).
/// The same rule as `trim`, scoped to a feed, and it leaves the knowledge
/// index alone exactly as the sweep does.
pub fn trim_feed(store: &Store, profile_id: i64, cache: &Path, feed_url: &str) -> usize {
    let keep = keep_for(store, feed_url) as i64;
    let Ok(files) = store.podcast_episodes_trim_feed(profile_id, feed_url, keep) else {
        return 0;
    };
    for file in &files {
        remove_episode_files(Path::new(file), cache);
    }
    files.len()
}

fn max_download_bytes() -> u64 {
    (env_i64("THEDOREY_PODCAST_MAX_MB", DEFAULT_MAX_MB as i64, 1, 10_000) as u64) * 1024 * 1024
}

/// `<app-data>/podcast-cache` — downloaded audio + whisper sidecars.
pub fn cache_dir(app: &crate::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?
        .join("podcast-cache");
    std::fs::create_dir_all(&dir).map_err(|e| format!("podcast cache dir: {e}"))?;
    Ok(dir)
}

fn feed_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(FEED_TIMEOUT)
        .user_agent(format!(
            "Mozilla/5.0 (X11; Linux) thedorey/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

fn download_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(DOWNLOAD_TIMEOUT)
        .user_agent(format!(
            "Mozilla/5.0 (X11; Linux) thedorey/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

fn fetch_feed(http: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not an http(s) feed URL".into());
    }
    let resp = http
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
        )
        .send()
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/// Re-read every subscribed show's feed and record its newest episodes.
/// Per-feed failures are reported, never fatal.
pub fn discover(
    store: &Store,
    profile_id: i64,
    cache: &Path,
    now_ms: i64,
) -> Result<PodcastAiReport, String> {
    let subs = store.podcasts_list(profile_id)?;
    let mut report = PodcastAiReport::default();
    if subs.is_empty() {
        return Ok(report);
    }
    let http = feed_client()?;

    for sub in &subs {
        let feed_url = sub.feed_url.trim();
        // This show's own window, else the global count.
        let limit = keep_for(store, feed_url);
        match fetch_feed(&http, feed_url).and_then(|xml| parse_feed(&xml)) {
            Ok(feed) => {
                let mut episodes = episodes_from_feed(feed_url, &sub.title, &feed, now_ms);
                if episodes.is_empty() {
                    report
                        .errors
                        .push(format!("{}: no audio episodes", sub.title));
                    continue;
                }
                episodes.sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
                episodes.truncate(limit);
                let wanted: Vec<String> = episodes.iter().map(|e| e.episode_id.clone()).collect();
                report.episodes += store.podcast_episodes_upsert(profile_id, &episodes)?;
                store.podcast_episodes_mark_wanted(profile_id, feed_url, &wanted)?;
                report.feeds += 1;
            }
            Err(e) => report.errors.push(format!("{}: {e}", sub.title)),
        }
    }

    // Retention: only the newest `keep` episodes of each show stay. A capture
    // that falls out loses its row, audio and whisper sidecars — never its
    // entity mentions, which belong to the knowledge index, not this table.
    report.pruned = trim(store, profile_id, cache);
    Ok(report)
}

fn remove_episode_files(audio: &Path, cache: &Path) {
    // Only touch files this module owns (a hand-moved cache entry is not ours).
    if !audio.starts_with(cache) {
        return;
    }
    let _ = std::fs::remove_file(audio);
    let _ = std::fs::remove_file(audio.with_extension("txt"));
    let _ = std::fs::remove_file(audio.with_extension("vtt"));
    // The video's caption track outlives its usefulness once the transcript
    // exists, and an unsubscribed show must not leave it in the cache.
    let _ = std::fs::remove_file(caption_track_path(audio));
}

fn episodes_from_feed(
    feed_url: &str,
    podcast_title: &str,
    feed: &ParsedFeed,
    now_ms: i64,
) -> Vec<PodcastEpisode> {
    feed.items
        .iter()
        .filter_map(|item| episode_from_item(feed_url, podcast_title, item, now_ms))
        .collect()
}

/// Discovery only captures AUDIO episodes (see `audio_enclosure`); a video
/// episode becomes a row when the user asks for its summary.
fn episode_from_item(
    feed_url: &str,
    podcast_title: &str,
    item: &ParsedItem,
    now_ms: i64,
) -> Option<PodcastEpisode> {
    let audio_url = audio_enclosure(item)?;
    episode_from_media(feed_url, podcast_title, item, &audio_url, now_ms)
}

fn episode_from_media(
    feed_url: &str,
    podcast_title: &str,
    item: &ParsedItem,
    media_url: &str,
    now_ms: i64,
) -> Option<PodcastEpisode> {
    let title = plain_text(&item.title);
    if title.is_empty() {
        return None;
    }
    let guid = item.guid.trim();
    let identity = if !guid.is_empty() { guid } else { media_url };
    let published = item.published.trim().to_string();
    let link = item.link.trim();
    Some(PodcastEpisode {
        episode_id: format!("{feed_url}#{}", truncate(identity, 300)),
        feed_url: feed_url.to_string(),
        podcast_title: podcast_title.trim().to_string(),
        // Filed on the first briefing pass that reads it.
        topic: String::new(),
        title,
        link: (!link.is_empty()).then(|| link.to_string()),
        audio_url: Some(media_url.to_string()),
        published: (!published.is_empty()).then_some(published),
        published_ms: parse_date_ms(&item.published).unwrap_or(now_ms),
        duration_seconds: parse_duration(&item.duration),
        file_path: None,
        download_state: DOWNLOAD_PENDING.into(),
        download_error: None,
        bytes: None,
        transcript_state: TRANSCRIPT_PENDING.into(),
        transcript_error: None,
        transcript_chars: None,
        summary: None,
        summary_model: None,
        summarized_ms: None,
        chapters: None,
        chapters_ms: None,
        wanted: true,
        requested: false,
        updated_ms: now_ms,
    })
}

/// An episode's playable enclosure. Audio wins when a feed publishes both; a
/// video enclosure is returned only when there is no audio alternative, and
/// its soundtrack is extracted before transcription.
fn media_enclosure(item: &ParsedItem) -> Option<MediaEnclosure> {
    let usable = |e: &&ParsedEnclosure| {
        let url = e.url.trim();
        !url.is_empty() && (url.starts_with("http://") || url.starts_with("https://"))
    };
    let audio = item.enclosures.iter().filter(usable).find(|e| {
        e.mime.to_ascii_lowercase().starts_with("audio/") || looks_like_audio_url(e.url.trim())
    });
    let video = item.enclosures.iter().filter(usable).find(|e| {
        e.mime.to_ascii_lowercase().starts_with("video/") || looks_like_video_url(e.url.trim())
    });
    audio
        .map(|e| MediaEnclosure::audio(e.url.trim()))
        .or_else(|| video.map(|e| MediaEnclosure::video(e.url.trim())))
}

/// Discovery's view: audio only. Video-only feeds are skipped so a 3 GB MP4
/// never arrives unasked; the episode still gets a row (and an "AI summary"
/// button) when the user requests it.
fn audio_enclosure(item: &ParsedItem) -> Option<String> {
    media_enclosure(item)
        .filter(|media| !media.video)
        .map(|media| media.url)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MediaEnclosure {
    url: String,
    /// The URL is the video itself (its audio track is extracted first).
    video: bool,
}

impl MediaEnclosure {
    fn audio(url: &str) -> Self {
        Self {
            url: url.to_string(),
            video: false,
        }
    }

    fn video(url: &str) -> Self {
        Self {
            url: url.to_string(),
            video: true,
        }
    }
}

fn looks_like_video_url(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    [".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

fn looks_like_audio_url(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    [
        ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".wav", ".flac", ".mpga",
    ]
    .iter()
    .any(|ext| path.ends_with(ext))
}

/// `<itunes:duration>` is seconds ("3600") or a clock ("1:00:00").
fn parse_duration(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(seconds) = raw.parse::<i64>() {
        return (seconds > 0).then_some(seconds);
    }
    let mut total = 0i64;
    let mut parts = 0;
    for piece in raw.split(':') {
        let value = piece.trim().parse::<i64>().ok()?;
        if value < 0 {
            return None;
        }
        total = total * 60 + value;
        parts += 1;
    }
    (parts >= 2 && total > 0).then_some(total)
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/// Move at most one episode through each stage. Returns what happened; errors
/// are per-episode and never stop the other stages.
pub fn process(store: &Store, profile_id: i64, cache: &Path, now_ms: i64) -> PodcastAiReport {
    let mut report = PodcastAiReport::default();
    // Retention runs on EVERY pass, not only after a feed re-read: lowering
    // the setting in About has to take effect within minutes, not when the
    // next hourly sync happens to run.
    report.pruned = trim(store, profile_id, cache);
    let Ok(rows) = store.podcast_episodes_list(profile_id) else {
        return report;
    };
    if rows.is_empty() {
        return report;
    }
    // try_lock: a manual request already running is not a reason to queue a
    // second whisper/Ollama call. A poisoned lock (a worker panicked mid-run)
    // is recovered instead of parking the pipeline until the app restarts.
    let _guard = match pipeline_lock().try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            eprintln!("[podcast_ai] pipeline busy — skipping this pass");
            return report;
        }
    };

    if std::env::var_os("THEDOREY_PODCAST_DEBUG").is_some() {
        eprintln!(
            "[podcast_ai] debug: {} row(s); download={:?}; transcript={:?}",
            rows.len(),
            download_candidate(&rows, now_ms).map(|e| (e.title.clone(), e.download_state.clone())),
            transcript_candidate(&rows, now_ms)
                .map(|e| (e.title.clone(), e.transcript_state.clone())),
        );
    }

    // ---- download -----------------------------------------------------
    if let Some(episode) = download_candidate(&rows, now_ms) {
        let url = episode.audio_url.clone().unwrap_or_default();
        let dest = cache.join(episode_file_name(episode));
        let _ = store.podcast_episode_download(
            profile_id,
            &episode.episode_id,
            DOWNLOAD_DOWNLOADING,
            None,
            None,
            None,
        );
        if dest.is_file() {
            // A previous run wrote the file but died before recording it.
            let bytes = std::fs::metadata(&dest).map(|m| m.len() as i64).ok();
            let _ = store.podcast_episode_download(
                profile_id,
                &episode.episode_id,
                DOWNLOAD_DONE,
                Some(&dest.to_string_lossy()),
                bytes,
                None,
            );
            report.downloaded += 1;
        } else {
            let progress = ProgressHandle::new(&episode);
            let duration = episode.duration_seconds.map(|s| s as f64);
            match download_episode(&url, &dest, max_download_bytes(), duration, &progress) {
                Ok(bytes) => {
                    let _ = store.podcast_episode_download(
                        profile_id,
                        &episode.episode_id,
                        DOWNLOAD_DONE,
                        Some(&dest.to_string_lossy()),
                        Some(bytes as i64),
                        None,
                    );
                    report.downloaded += 1;
                }
                Err(e) => {
                    let _ = std::fs::remove_file(dest.with_extension("part"));
                    let _ = store.podcast_episode_download(
                        profile_id,
                        &episode.episode_id,
                        DOWNLOAD_FAILED,
                        None,
                        None,
                        Some(&e),
                    );
                    report.errors.push(format!("{}: {e}", episode.title));
                }
            }
        }
    }

    // ---- transcribe ---------------------------------------------------
    let rows = store.podcast_episodes_list(profile_id).unwrap_or_default();
    if let Some(episode) = transcript_candidate(&rows, now_ms) {
        // A previous run (or a crashed one) may have already written the
        // sidecar. Reuse it instead of burning the whole episode through
        // whisper again; this is also how a "failed" row recovers when the
        // write landed but the read raced it.
        if let Some(text) = transcript_sidecar_text(episode) {
            match store.podcast_episode_transcript(
                profile_id,
                &episode.episode_id,
                TRANSCRIPT_DONE,
                Some(text.chars().count() as i64),
                None,
            ) {
                Ok(()) => report.transcribed += 1,
                // A lost write leaves the row failed forever; say so instead
                // of reporting work that never landed.
                Err(e) => report
                    .errors
                    .push(format!("{}: transcript save failed: {e}", episode.title)),
            }
        } else if let Some(text) = caption_transcript(episode) {
            // The video's own caption track: no whisper, no model, and it
            // works on a machine with no speech-to-text installed at all.
            match store.podcast_episode_transcript(
                profile_id,
                &episode.episode_id,
                TRANSCRIPT_DONE,
                Some(text.chars().count() as i64),
                None,
            ) {
                Ok(()) => report.transcribed += 1,
                Err(e) => report
                    .errors
                    .push(format!("{}: transcript save failed: {e}", episode.title)),
            }
        } else if !crate::media::stt_ready() {
            // Not an episode failure: whisper can be installed later and the
            // download stays until it is. The ROW still records why nothing
            // is happening, otherwise every episode sits on "Transcribing…"
            // forever (the library-poll trap AGENTS.md warns about).
            let _ = store.podcast_episode_transcript(
                profile_id,
                &episode.episode_id,
                TRANSCRIPT_PENDING,
                None,
                Some(STT_MISSING),
            );
            report.errors.push(STT_MISSING.into());
        } else {
            let path = PathBuf::from(episode.file_path.clone().unwrap_or_default());
            let _ = store.podcast_episode_transcript(
                profile_id,
                &episode.episode_id,
                TRANSCRIPT_RUNNING,
                None,
                None,
            );
            match crate::media::transcribe_media_now(&path, TRANSCRIBE_TIMEOUT) {
                Ok(text) => {
                    let _ = store.podcast_episode_transcript(
                        profile_id,
                        &episode.episode_id,
                        TRANSCRIPT_DONE,
                        Some(text.chars().count() as i64),
                        None,
                    );
                    // the summary pass reads the .txt sidecar from the same
                    // file, so a successful run needs no extra hand-off
                    report.transcribed += 1;
                }
                Err(e) => {
                    let _ = store.podcast_episode_transcript(
                        profile_id,
                        &episode.episode_id,
                        TRANSCRIPT_FAILED,
                        None,
                        Some(&e),
                    );
                    report.errors.push(format!("{}: {e}", episode.title));
                    // The sidecar can land after the read gave up: record the
                    // failure, but keep the row eligible for the next pass by
                    // noting whether the transcript is already on disk.
                    if has_transcript_sidecar(episode) {
                        report.errors.push(format!(
                            "{}: transcript is on disk (will be picked up next pass)",
                            episode.title
                        ));
                    }
                }
            }
        }
    }

    // ---- summarize ----------------------------------------------------
    let rows = store.podcast_episodes_list(profile_id).unwrap_or_default();
    if let Some(episode) = summary_candidate(&rows) {
        let path = PathBuf::from(episode.file_path.clone().unwrap_or_default());
        let sidecar = path.with_extension("txt");
        match std::fs::read_to_string(&sidecar) {
            Ok(text) if !text.trim().is_empty() => {
                match crate::ollama::podcast_episode_summary(&text, None) {
                    Ok(summary) => {
                        let model = crate::ollama::default_model();
                        let _ = store.podcast_episode_summary(
                            profile_id,
                            &episode.episode_id,
                            &summary,
                            Some(&model),
                        );
                        report.summarized += 1;
                    }
                    Err(e) => report.errors.push(format!("{}: {e}", episode.title)),
                }
            }
            _ => {
                // The sidecar is the pipeline's hand-off; missing means the
                // transcription must run again (it will overwrite both).
                let _ = store.podcast_episode_transcript(
                    profile_id,
                    &episode.episode_id,
                    TRANSCRIPT_PENDING,
                    None,
                    Some("transcript sidecar missing"),
                );
                report
                    .errors
                    .push(format!("{}: transcript sidecar missing", episode.title));
            }
        }
    }

    // ---- timeline chapters -------------------------------------------
    // Runs after the summary (same transcript, same warm model) and is the
    // cheapest step to skip: a failure only costs an empty timeline.
    let rows = store.podcast_episodes_list(profile_id).unwrap_or_default();
    if let Some(episode) = chapters_candidate(&rows, now_ms) {
        let path = PathBuf::from(episode.file_path.clone().unwrap_or_default());
        match chapters_for_transcript(&path, episode.duration_seconds) {
            Ok(Some(chapters)) => {
                let _ = store.podcast_episode_chapters(
                    profile_id,
                    &episode.episode_id,
                    Some(&chapters),
                );
                report.chapters += 1;
            }
            // The model answered, it just found no timeline (a very short
            // episode): store the empty answer so this is not re-asked.
            Ok(None) => {
                let _ = store.podcast_episode_chapters(profile_id, &episode.episode_id, Some(&[]));
            }
            Err(e) => {
                // Mark the attempt even though nothing was stored: otherwise a
                // model that cannot answer is re-asked on EVERY 5 min tick
                // (llama-server crashes follow model churn, not steady use).
                let _ = store.podcast_episode_chapters(profile_id, &episode.episode_id, None);
                report.errors.push(format!("{}: {e}", episode.title));
            }
        }
    }

    report
}

fn download_candidate<'a>(rows: &'a [PodcastEpisode], now_ms: i64) -> Option<&'a PodcastEpisode> {
    rows.iter()
        .filter(|e| (e.wanted || e.requested) && e.audio_url.is_some())
        .filter(|e| match e.download_state.as_str() {
            DOWNLOAD_PENDING => true,
            DOWNLOAD_DOWNLOADING => true, // interrupted run: resume
            DOWNLOAD_FAILED => now_ms - e.updated_ms >= RETRY_FAILED_MS,
            _ => false,
        })
        // A file that already exists (a run that died before recording the
        // state) is reconciled by `process`, not skipped here.
        .max_by_key(|e| e.published_ms)
}

fn transcript_candidate<'a>(rows: &'a [PodcastEpisode], now_ms: i64) -> Option<&'a PodcastEpisode> {
    rows.iter()
        .filter(|e| e.wanted || e.requested)
        .filter(|e| e.download_state == DOWNLOAD_DONE)
        .filter(|e| {
            e.file_path
                .as_deref()
                .map(|p| Path::new(p).is_file())
                .unwrap_or(false)
        })
        .filter(|e| match e.transcript_state.as_str() {
            TRANSCRIPT_PENDING => true,
            TRANSCRIPT_RUNNING => true, // interrupted run: resume
            // A failed row whose transcript is already on disk is complete,
            // not failed (the read raced the write) — reconcile it now.
            TRANSCRIPT_FAILED => {
                has_transcript_sidecar(e) || now_ms - e.updated_ms >= RETRY_FAILED_MS
            }
            _ => false,
        })
        .max_by_key(|e| e.published_ms)
}

/// The transcript a video episode already carries as captions, converted into
/// the pipeline's standard sidecars. `None` when there is no caption track (or
/// it did not cover the episode), so the caller falls through to whisper.
fn caption_transcript(episode: &PodcastEpisode) -> Option<String> {
    let audio = PathBuf::from(episode.file_path.as_deref()?);
    if !crate::media::transcript_from_subtitle_file(&audio, &caption_track_path(&audio)) {
        return None;
    }
    let text = std::fs::read_to_string(audio.with_extension("txt")).ok()?;
    (!text.trim().is_empty()).then_some(text)
}

/// Non-empty `<stem>.txt` beside the audio, if a previous run wrote one.
fn transcript_sidecar_text(episode: &PodcastEpisode) -> Option<String> {
    let path = PathBuf::from(episode.file_path.as_deref()?);
    let raw = std::fs::read_to_string(path.with_extension("txt")).ok()?;
    let text = raw.trim().to_string();
    (text.chars().count() >= 20).then_some(text)
}

fn has_transcript_sidecar(episode: &PodcastEpisode) -> bool {
    transcript_sidecar_text(episode).is_some()
}

fn summary_candidate(rows: &[PodcastEpisode]) -> Option<&PodcastEpisode> {
    rows.iter()
        .filter(|e| e.wanted || e.requested)
        .filter(|e| e.transcript_state == TRANSCRIPT_DONE && e.summary.is_none())
        .max_by_key(|e| e.published_ms)
}

/// Episodes whose transcript is done but that have no timeline yet. An empty
/// `chapters` array means "asked, found nothing usable" and is left alone
/// until the row is pruned; a `None` with a recent `chapters_ms` is backing off
/// after a failed attempt.
fn chapters_candidate<'a>(rows: &'a [PodcastEpisode], now_ms: i64) -> Option<&'a PodcastEpisode> {
    rows.iter()
        .filter(|e| e.wanted || e.requested)
        .filter(|e| e.transcript_state == TRANSCRIPT_DONE)
        .filter(|e| e.chapters.is_none())
        .filter(|e| {
            e.file_path
                .as_deref()
                .map(|p| Path::new(p).is_file())
                .unwrap_or(false)
        })
        .filter(|e| match e.chapters_ms {
            Some(ms) => now_ms - ms >= RETRY_FAILED_MS,
            None => true,
        })
        .max_by_key(|e| e.published_ms)
}

// ---------------------------------------------------------------------------
// Timeline chapters
// ---------------------------------------------------------------------------

/// One whisper cue from the batch writer's `.txt` sidecar
/// (`[MM:SS.mmm] text`, or `[HH:MM:SS.mmm]` past the hour).
#[derive(Debug, Clone, PartialEq, Eq)]
struct TranscriptCue {
    at_seconds: i64,
    text: String,
}

/// Read the episode's timed transcript text beside its audio.
fn transcript_cues(audio: &Path) -> Result<Vec<TranscriptCue>, String> {
    let sidecar = audio.with_extension("txt");
    let raw = std::fs::read_to_string(&sidecar).map_err(|e| {
        format!(
            "transcript {} unreadable: {e}",
            sidecar
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("sidecar")
        )
    })?;
    let cues = parse_transcript_cues(&raw);
    if cues.is_empty() {
        return Err("transcript has no timestamps to anchor chapters".into());
    }
    Ok(cues)
}

fn parse_transcript_cues(raw: &str) -> Vec<TranscriptCue> {
    raw.lines()
        .filter_map(|line| {
            let rest = line.trim_start().strip_prefix('[')?;
            let end = rest.find(']')?;
            let at_seconds = parse_cue_time(&rest[..end])?;
            let text = rest[end + 1..].trim();
            (!text.is_empty()).then(|| TranscriptCue {
                at_seconds,
                text: text.to_string(),
            })
        })
        .collect()
}

/// `MM:SS.mmm` or `HH:MM:SS.mmm` (fractions optional) → whole seconds. The
/// fraction is truncated, not rounded: the cue's second is where it starts.
fn parse_cue_time(raw: &str) -> Option<i64> {
    let mut total = 0i64;
    let mut parts = 0;
    for piece in raw.trim().split(':') {
        let value = piece.trim().parse::<f64>().ok()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
        total = total * 60 + value as i64;
        parts += 1;
    }
    (parts >= 2).then_some(total)
}

/// The episode's timed transcript as a bounded digest — one `[MM:SS] text`
/// line per minute, evenly sampled when the whole episode would blow past the
/// prompt budget. This is the whole-episode sample a briefing falls back to
/// when nothing narrows the episode down to a subject. `None` when there is no
/// sidecar yet (episode not transcribed).
pub fn transcript_sample_for(audio: &Path, max_chars: usize) -> Option<String> {
    let cues = transcript_cues(audio).ok()?;
    if cues.is_empty() {
        return None;
    }
    Some(transcript_digest_capped(&cues, max_chars))
}

/// An episode's transcript cut down to the minutes that discuss its subject.
/// `text` is the `[MM:SS] text` material for a prompt; `spans` is the same
/// selection expressed as clock ranges, which is what the home page's
/// briefing card shows ("⏱ 12:30–18:00") so the reader can see which part of
/// an hour-long episode a summary actually read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicalExcerpt {
    pub text: String,
    /// Merged, sorted `(start, end)` seconds the text covers.
    pub spans: Vec<(i64, i64)>,
    /// True when the episode's CHAPTER titles picked the passages because its
    /// own title named no subject ("Episode 412", "Sunday, October 25").
    pub from_chapters: bool,
}

/// The minutes where what the episode is ABOUT actually comes up — "Lunar
/// dust, ISS leaks and a new rover" yields the minutes that say dust, leaks or
/// rover, not a sample of the whole hour. A dozen fragments taken from random
/// points of a 70-minute conversation had no through-line, so the briefing
/// written from them had none either.
///
/// The title is the first answer to "what is this about". When it names
/// nothing usable — or nothing the transcript ever says — the episode's own
/// chapter titles are: they are generated from the transcript, so they name
/// subjects the title did not (a show title like "TWiT 1103" says nothing,
/// its chapters say "OpenAI's Security Fiasco").
///
/// `None` when neither names anything the transcript ever says, or when the
/// sidecar is not there yet; the caller then falls back to the whole-episode
/// sample rather than summarizing nothing.
pub fn transcript_excerpt_for(
    audio: &Path,
    title: &str,
    chapter_titles: &[String],
    max_chars: usize,
) -> Option<TopicalExcerpt> {
    let cues = transcript_cues(audio).ok()?;
    if cues.is_empty() {
        return None;
    }
    let blocks = episode_blocks(&cues);
    // The title first; when it names nothing usable ("TWiT 1103") or names
    // something the transcript never says, the chapters answer for it.
    let mut from_chapters = false;
    let mut picked = topical_blocks(&blocks, &title_topics(title), max_chars);
    if picked.is_none() {
        picked = topical_blocks(&blocks, &chapter_topics(chapter_titles), max_chars);
        from_chapters = picked.is_some();
    }
    let picked = picked?;
    let total = cues.last().map(|cue| cue.at_seconds).unwrap_or(0);
    Some(TopicalExcerpt {
        text: render_selected(&blocks, &picked),
        spans: spans_of(&blocks, &picked, total),
        from_chapters,
    })
}

/// Structural words that appear in almost every episode title and name no
/// subject at all ("The Daily: Part 2", "Episode 41 — Hour One"). Number words
/// are here because "one" in a title otherwise matches the transcript's first
/// minute, which is exactly the generic sample this is replacing.
const TITLE_STOPWORDS: &[&str] = &[
    "the",
    "and",
    "but",
    "for",
    "nor",
    "not",
    "yet",
    "you",
    "your",
    "our",
    "us",
    "its",
    "his",
    "her",
    "their",
    "them",
    "they",
    "this",
    "that",
    "these",
    "those",
    "with",
    "from",
    "into",
    "about",
    "over",
    "under",
    "after",
    "before",
    "when",
    "where",
    "what",
    "who",
    "whom",
    "why",
    "how",
    "are",
    "was",
    "were",
    "has",
    "have",
    "had",
    "been",
    "being",
    "does",
    "did",
    "can",
    "could",
    "will",
    "would",
    "should",
    "may",
    "might",
    "must",
    "all",
    "any",
    "some",
    "more",
    "most",
    "much",
    "very",
    "just",
    "also",
    "new",
    "now",
    "out",
    "off",
    "get",
    "episode",
    "episodes",
    "ep",
    "part",
    "parts",
    "hour",
    "hours",
    "minute",
    "min",
    "show",
    "podcast",
    "series",
    "season",
    "special",
    "interview",
    "live",
    "today",
    "tonight",
    "news",
    "edition",
    "segment",
    "vol",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
];

/// The words of an episode title that name its subject, lower-cased and
/// de-duplicated. Anything shorter than three letters survives only as an
/// acronym (AI, TV), and titles that reduce to nothing but structure words
/// return an empty list so the caller can fall back.
fn title_topics(title: &str) -> Vec<String> {
    let mut topics: Vec<String> = Vec::new();
    for token in title.split(|c: char| !c.is_alphanumeric()) {
        if token.is_empty() || !token.chars().any(|c| c.is_alphabetic()) {
            continue;
        }
        let lower = token.to_lowercase();
        let acronym = token.chars().count() == 2 && token.chars().all(|c| c.is_uppercase());
        if lower.chars().count() < 3 && !acronym {
            continue;
        }
        if TITLE_STOPWORDS.contains(&lower.as_str()) {
            continue;
        }
        if !topics.contains(&lower) {
            topics.push(lower);
        }
    }
    topics
}

/// Structural chapter titles, which name a part of the show rather than a
/// subject: "Cold open", "Sponsor reads", "Listener questions". Filtering
/// them keeps the fallback focused on what the chapters say.
const CHAPTER_STRUCTURE_WORDS: &[&str] = &[
    "intro",
    "introduction",
    "outro",
    "opening",
    "closing",
    "wrap",
    "wrapup",
    "recap",
    "summary",
    "sponsor",
    "sponsors",
    "advert",
    "ads",
    "break",
    "segment",
    "housekeeping",
    "credits",
    "listener",
    "listeners",
    "questions",
    "housekeeping",
    "cold",
    "open",
];

/// The subject words of an episode's chapter titles, de-duplicated. Chapters
/// are model output over the transcript, so they name what is talked about
/// even when the feed's title is just a show number.
fn chapter_topics(titles: &[String]) -> Vec<String> {
    let mut topics: Vec<String> = Vec::new();
    for title in titles {
        for topic in title_topics(title) {
            if CHAPTER_STRUCTURE_WORDS.contains(&topic.as_str()) {
                continue;
            }
            if !topics.contains(&topic) {
                topics.push(topic);
            }
        }
    }
    topics
}

/// `shorter` plus an inflection a transcript actually says. A plain prefix is
/// not enough: "openai" would otherwise match "open" and drag the first
/// minutes of every show into a discussion of a company.
fn inflected(longer: &str, shorter: &str) -> bool {
    longer.strip_prefix(shorter).is_some_and(|suffix| {
        matches!(
            suffix,
            "s" | "es" | "ed" | "d" | "ing" | "er" | "ers" | "ly"
        )
    })
}

/// Whole-word match, tolerant of the inflection a transcript actually says
/// (title "leaks" ↔ "leak", "rovers" ↔ "rover"). The inflection rules only
/// run from a 4+ letter word, so "art" cannot swallow "start".
fn topic_hit(word: &str, topic: &str) -> bool {
    word == topic
        || (topic.chars().count() >= 4 && inflected(word, topic))
        || (word.chars().count() >= 4 && inflected(topic, word))
}

fn words_of(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| w.to_lowercase())
        .collect()
}

/// The indices of the blocks where the topics are actually discussed, plus one
/// block of context either side of each run (that is where a subject is
/// introduced and where it is wrapped up). Highest-scoring runs win the
/// character budget, then everything is put back in transcript order.
///
/// `None` when the topics' words never appear — there is nothing to focus on.
fn topical_blocks(
    blocks: &[(i64, String)],
    topics: &[String],
    max_chars: usize,
) -> Option<Vec<usize>> {
    if blocks.is_empty() || topics.is_empty() {
        return None;
    }
    let scores: Vec<usize> = blocks
        .iter()
        .map(|(_, text)| {
            let words = words_of(text);
            topics
                .iter()
                .filter(|topic| words.iter().any(|w| topic_hit(w, topic)))
                .count()
        })
        .collect();
    if scores.iter().all(|score| *score == 0) {
        return None;
    }

    let mut keep = vec![false; blocks.len()];
    for (i, score) in scores.iter().enumerate() {
        if *score == 0 {
            continue;
        }
        keep[i] = true;
        if i > 0 {
            keep[i - 1] = true;
        }
        if i + 1 < blocks.len() {
            keep[i + 1] = true;
        }
    }

    let mut runs: Vec<(usize, usize, usize)> = Vec::new(); // (score, first, last)
    let mut start: Option<usize> = None;
    for i in 0..blocks.len() {
        match (keep[i], start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                runs.push((scores[s..i].iter().sum(), s, i - 1));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        runs.push((scores[s..].iter().sum(), s, blocks.len() - 1));
    }

    // The run that names the most of the title is the discussion; a passing
    // mention of one word is not.
    runs.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    // Round-robin across the runs, each one's best block first. The strongest
    // discussion leads, but a second discussion gets a block before the
    // strongest takes a third — otherwise a three-hour episode was briefed
    // entirely from the first four minutes, where the title is read out.
    let mut queues: Vec<Vec<usize>> = runs
        .iter()
        .map(|(_, first, last)| {
            let mut indexes: Vec<usize> = (*first..=*last).collect();
            indexes.sort_by(|a, b| scores[*b].cmp(&scores[*a]).then(a.cmp(b)));
            indexes
        })
        .collect();
    let mut picked: Vec<usize> = Vec::new();
    let mut used = 0usize;
    'fill: loop {
        let mut added = false;
        for queue in &mut queues {
            let Some(index) = queue.first().copied() else {
                continue;
            };
            let cost = blocks[index].1.chars().count() + 10;
            if used + cost > max_chars {
                break 'fill;
            }
            queue.remove(0);
            used += cost;
            picked.push(index);
            added = true;
        }
        if !added {
            break;
        }
    }
    if picked.is_empty() {
        return None;
    }
    picked.sort_unstable();
    picked.dedup();
    Some(picked)
}

/// Turn the selected block indices into clock ranges, merging neighbours (a
/// run of two adjacent minutes is one span) and clamping the last block to the
/// end of the transcript.
fn spans_of(blocks: &[(i64, String)], picked: &[usize], total_seconds: i64) -> Vec<(i64, i64)> {
    let mut spans: Vec<(i64, i64)> = Vec::new();
    for &index in picked {
        let start = blocks[index].0;
        let end = (start + CHAPTER_BLOCK_SECONDS).min(total_seconds.max(start + 1));
        match spans.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => spans.push((start, end)),
        }
    }
    spans
}

fn render_selected(blocks: &[(i64, String)], picked: &[usize]) -> String {
    picked
        .iter()
        .map(|&index| format!("[{}] {}", clock(blocks[index].0), blocks[index].1))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Compress the cues into a bounded, timestamped digest: one `[MM:SS] text`
/// line per minute of speech (capped per line), evenly sampled when the whole
/// episode would blow past the prompt budget. The timestamps are REAL
/// transcript times, which is what lets the answer be validated instead of
/// trusted.
fn transcript_digest(cues: &[TranscriptCue]) -> String {
    transcript_digest_capped(cues, CHAPTER_DIGEST_MAX_CHARS)
}

/// One `(start, text)` per `CHAPTER_BLOCK_SECONDS` of speech, the text clipped
/// to `CHAPTER_BLOCK_CHARS`. Both the chapter digest and the topical excerpt
/// are selections of these.
fn episode_blocks(cues: &[TranscriptCue]) -> Vec<(i64, String)> {
    let mut blocks: Vec<(i64, String)> = Vec::new();
    let mut current_bucket: Option<i64> = None;
    for cue in cues {
        let bucket = cue.at_seconds / CHAPTER_BLOCK_SECONDS;
        if current_bucket == Some(bucket) {
            let text = &mut blocks.last_mut().expect("bucket has a block").1;
            text.push(' ');
            text.push_str(&cue.text);
        } else {
            current_bucket = Some(bucket);
            blocks.push((cue.at_seconds, cue.text.clone()));
        }
    }
    blocks
        .into_iter()
        .map(|(start, text)| (start, clip_chars(&text, CHAPTER_BLOCK_CHARS)))
        .collect()
}

fn render_blocks(blocks: &[(i64, String)]) -> String {
    blocks
        .iter()
        .map(|(start, text)| format!("[{}] {}", clock(*start), text))
        .collect::<Vec<_>>()
        .join("\n")
}

fn transcript_digest_capped(cues: &[TranscriptCue], max_chars: usize) -> String {
    let mut lines = episode_blocks(cues);
    let total: usize = lines
        .iter()
        .map(|(_, text)| text.chars().count() + 10)
        .sum();
    if total > max_chars {
        let keep = (max_chars / (CHAPTER_BLOCK_CHARS + 10)).max(2);
        if lines.len() > keep {
            let step = lines.len() as f64 / keep as f64;
            let mut picked: Vec<(i64, String)> = (0..keep)
                .map(|i| lines[(i as f64 * step) as usize].clone())
                .collect();
            // Always show how the episode ends; the last sampled block is not
            // necessarily the finale.
            if let Some(last) = lines.last().cloned() {
                if picked.last().map(|(at, _)| *at) != Some(last.0) {
                    picked.push(last);
                }
            }
            lines = picked;
        }
    }
    render_blocks(&lines)
}

/// `12:34` / `1:02:03` — the form the chapter prompt asks for, and the form a
/// briefing card shows its episode minutes in.
pub fn clock(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let (h, m, s) = (seconds / 3600, (seconds % 3600) / 60, seconds % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

fn clip_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// Turn model hints into markers the player can seek to.
///
/// Every hint is snapped onto the nearest real cue (never further than
/// `CHAPTER_SNAP_SECONDS`), out-of-order/duplicate boundaries collapse, and
/// markers outside the episode are dropped. A timestamp the model invented is
/// therefore never clickable.
fn sanitize_chapters(
    hints: &[crate::ollama::ChapterHint],
    cues: &[TranscriptCue],
    duration_seconds: i64,
) -> Vec<PodcastChapter> {
    let mut starts: Vec<i64> = cues.iter().map(|c| c.at_seconds).collect();
    starts.sort_unstable();
    starts.dedup();
    if starts.is_empty() {
        return Vec::new();
    }
    let limit = if duration_seconds > 5 {
        duration_seconds - 2
    } else {
        *starts.last().unwrap_or(&0)
    };
    let mut snapped: Vec<PodcastChapter> = Vec::new();
    for hint in hints {
        let title = clip_chars(hint.title.trim().trim_matches(['"', '\'', '“', '”']), 80)
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let Some(nearest) = nearest_cue(&starts, hint.start_seconds) else {
            continue;
        };
        if nearest > limit {
            continue;
        }
        match snapped.last_mut() {
            // Duplicates and near-identical boundaries are the same topic.
            Some(last) if nearest < last.start_seconds + CHAPTER_MIN_GAP_SECONDS => {
                if last.start_seconds > nearest {
                    *last = PodcastChapter {
                        start_seconds: nearest,
                        title,
                    };
                }
            }
            _ => snapped.push(PodcastChapter {
                start_seconds: nearest,
                title,
            }),
        }
        if snapped.len() >= CHAPTER_MAX {
            break;
        }
    }
    snapped.sort_by_key(|c| c.start_seconds);
    // Out-of-order hints can still leave two markers seconds apart once
    // sorted; the rail treats those as one topic.
    let mut cleaned: Vec<PodcastChapter> = Vec::with_capacity(snapped.len());
    for chapter in snapped {
        match cleaned.last() {
            Some(last) if chapter.start_seconds < last.start_seconds + CHAPTER_MIN_GAP_SECONDS => {}
            _ => cleaned.push(chapter),
        }
    }
    cleaned
}

/// Closest real transcript time to a proposed one, only within the snap window.
fn nearest_cue(starts: &[i64], proposed: i64) -> Option<i64> {
    let index = starts.partition_point(|&at| at < proposed);
    let candidates = [
        index.checked_sub(1).and_then(|i| starts.get(i)).copied(),
        starts.get(index).copied(),
    ];
    candidates
        .into_iter()
        .flatten()
        .min_by_key(|&at| (at - proposed).abs())
        .filter(|&at| (at - proposed).abs() <= CHAPTER_SNAP_SECONDS)
}

/// Timeline topics for one captured episode: timed transcript → digest →
/// model boundaries → validated markers.
///
/// `Ok(None)` means the model answered but produced no usable timeline (a
/// 90-second episode has one topic, not a timeline) — the caller stores that
/// so it is not asked again. `Err` is a real failure (Ollama down, no timed
/// sidecar); the caller records the attempt and retries on the 6 h backoff.
fn chapters_for_transcript(
    audio: &Path,
    duration_seconds: Option<i64>,
) -> Result<Option<Vec<PodcastChapter>>, String> {
    let cues = transcript_cues(audio)?;
    let digest = transcript_digest(&cues);
    let hints = crate::ollama::podcast_chapters(&digest, None)?;
    let duration = duration_seconds
        .filter(|d| *d > 0)
        .or_else(|| cues.last().map(|c| c.at_seconds))
        .unwrap_or(0);
    let chapters = sanitize_chapters(&hints, &cues, duration);
    if chapters.len() < CHAPTER_MIN {
        return Ok(None);
    }
    Ok(Some(chapters))
}

fn episode_file_name(episode: &PodcastEpisode) -> String {
    let mut hasher = Sha1::new();
    hasher.update(episode.feed_url.as_bytes());
    hasher.update(b"\n");
    hasher.update(episode.episode_id.as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    let url = episode.audio_url.as_deref().unwrap_or_default();
    // A video enclosure is transcoded to a mono AAC track before whisper sees
    // it, so the cache file is .m4a regardless of the source container.
    if looks_like_video_url(url) {
        return format!("{}.m4a", &hash[..16]);
    }
    let ext = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .filter(|ext| {
            ext.len() <= 5
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
                && [
                    "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac", "mpga",
                ]
                .contains(&ext.as_str())
        })
        .unwrap_or_else(|| "mp3".to_string());
    format!("{}.{ext}", &hash[..16])
}

fn download_episode(
    url: &str,
    dest: &Path,
    cap: u64,
    duration_seconds: Option<f64>,
    progress: &ProgressHandle,
) -> Result<u64, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not an http(s) media URL".into());
    }
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cache dir: {e}"))?;
    }
    let http = download_client()?;
    let mut resp = http
        .get(url)
        .send()
        .map_err(|e| format!("download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download HTTP {}", resp.status()));
    }
    // A video episode: whisper only needs the soundtrack, and a 3 GB MP4 in
    // the cache is not a podcast. ffmpeg reads the URL and writes just the
    // transcoded audio, so the byte cap does not apply.
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.starts_with("video/") || looks_like_video_url(url) {
        drop(resp);
        return extract_audio_from_video(url, dest, duration_seconds, progress);
    }
    if let Some(length) = resp.content_length() {
        if length > cap {
            return Err(format!(
                "episode is {} MB (limit {} MB)",
                length / 1_000_000,
                cap / 1_000_000
            ));
        }
    }
    let part = dest.with_extension("part");
    let mut file = std::fs::File::create(&part).map_err(|e| format!("cache write: {e}"))?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    // Progress is reported in ~0.5 MB steps, not per 64 kB read: the page polls
    // every few seconds, and a lock per chunk would slow the download down.
    let mut reported = 0u64;
    let length = resp.content_length();
    progress.report("downloading", Some(0.0), Some(0), None);
    loop {
        let read = resp.read(&mut buf).map_err(|e| {
            let _ = std::fs::remove_file(&part);
            format!("download interrupted: {e}")
        })?;
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > cap {
            let _ = std::fs::remove_file(&part);
            return Err(format!("episode exceeded the {} MB limit", cap / 1_000_000));
        }
        file.write_all(&buf[..read])
            .map_err(|e| format!("cache write: {e}"))?;
        if total - reported >= 512 * 1024 {
            reported = total;
            let percent = length.map(|l| (total as f64 / l.max(1) as f64) * 100.0);
            progress.report("downloading", percent, Some(total), None);
        }
    }
    file.flush().map_err(|e| format!("cache flush: {e}"))?;
    drop(file);
    std::fs::rename(&part, dest).map_err(|e| format!("cache rename: {e}"))?;
    Ok(total)
}

/// Where a video episode's caption track lands while its audio is extracted:
/// `<sha1>.cc.vtt` beside `<sha1>.m4a`. Deliberately NOT `<sha1>.vtt` — that
/// name is the FINISHED transcript, which the pipeline's sidecar reconcile
/// treats as "transcription done" before it has been converted.
fn caption_track_path(audio: &Path) -> PathBuf {
    audio.with_extension("cc.vtt")
}

/// Which subtitle stream to use, from ffprobe's `index,language` lines.
/// `pref` is a language code (`en`, `es`, …) or `any`; a stream tagged with it
/// wins, else the FIRST stream (an untagged track is still the episode's
/// captions, and the transcript records the language it actually detected).
fn pick_caption_stream(probe: &str, pref: &str) -> Option<usize> {
    let mut first = None;
    for line in probe.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let (index, language) = line.split_once(',').unwrap_or((line, ""));
        let Ok(index) = index.trim().trim_matches('"').parse::<usize>() else {
            continue;
        };
        first.get_or_insert(index);
        // Tags arrive as ISO 639-2 (`eng`, `spa`) or 639-1 (`en`): the first
        // two letters identify both.
        let code: String = language
            .trim()
            .trim_matches('"')
            .chars()
            .take(2)
            .collect::<String>()
            .to_ascii_lowercase();
        if pref != "any" && code == pref {
            return Some(index);
        }
    }
    first
}

/// ffprobe a video URL's subtitle streams (bounded: a stalled CDN must not hold
/// the pipeline). None when there are none, no ffprobe, or it timed out.
fn caption_stream_for(url: &str, pref: &str) -> Option<usize> {
    let mut child = crate::media::no_console(std::process::Command::new("ffprobe"))
        .args([
            "-v",
            "error",
            "-select_streams",
            "s",
            "-show_entries",
            "stream=index:stream_tags=language",
            "-of",
            "csv=p=0",
            url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                break;
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    pick_caption_stream(&out, pref)
}

/// Does this video URL expose captions, and can ffmpeg turn them into WebVTT?
/// A short conversion of the opening minute answers both: the big extraction
/// pass below then never fails because of a caption stream (that would lose
/// the episode's AUDIO too). Demux only (`-vn -an`) — no video decode.
fn has_convertible_captions(url: &str, stream: usize) -> bool {
    let probe = std::env::temp_dir().join(format!(
        "thedorey-podcast-cc-probe-{}.vtt",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&probe);
    let Ok(mut child) = crate::media::no_console(std::process::Command::new("ffmpeg"))
        .args([
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-y",
            "-i",
            url,
            "-t",
            "60",
            "-vn",
            "-an",
            "-map",
            &format!("0:s:{stream}"),
            "-c:s",
            "webvtt",
            "-f",
            "webvtt",
            &probe.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false; // no ffmpeg: the extraction would fail anyway
    };
    // A stalled CDN must not hold the pipeline: 45 s is generous for reading
    // the header plus a minute of demuxed subtitle packets.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    // A bare `WEBVTT` header is 7 bytes: a stream that exists but produced no
    // text in the first minute is not worth carrying into the big pass.
    let usable = ok
        && std::fs::metadata(&probe)
            .map(|m| m.len() > 64)
            .unwrap_or(false);
    let _ = std::fs::remove_file(&probe);
    usable
}

/// Extract a video's audio track to a small mono AAC file (`dest`, `.m4a`).
/// Reads the URL directly, so a long HD episode costs bandwidth but no cache
/// space beyond the ~50 MB it produces. When the video carries captions, the
/// same pass writes them to `caption_track_path(dest)` — the episode's
/// transcript, without whisper.
fn extract_audio_from_video(
    url: &str,
    dest: &Path,
    duration_seconds: Option<f64>,
    progress: &ProgressHandle,
) -> Result<u64, String> {
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cache dir: {e}"))?;
    }
    // `<stem>.part.m4a` keeps ffmpeg's muxer choice (it reads the extension).
    let part = dest.with_extension("part.m4a");
    let _ = std::fs::remove_file(&part);
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("thedorey-podcast-ffmpeg.log"))
        .ok();
    let stderr = match log.as_mut() {
        Some(file) => Stdio::from(file.try_clone().map_err(|e| e.to_string())?),
        None => Stdio::null(),
    };
    // The caption track is optional: probed first, so a video WITHOUT
    // captions pays only a failed subtitle map — never the audio. Which stream
    // is the caption language preference (a multi-language video ships one
    // track per language; taking stream 0 blindly is how a Spanish track
    // became an English episode's transcript).
    let cc = caption_track_path(dest);
    let caption_stream = caption_stream_for(url, &crate::media::caption_language())
        .filter(|stream| has_convertible_captions(url, *stream));
    let _ = std::fs::remove_file(&cc);
    let mut cmd = crate::media::no_console(std::process::Command::new("ffmpeg"));
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "warning",
        "-nostdin",
        "-y",
        "-i",
        url,
        // Machine-readable progress on stdout (`out_time_us=` lines, ~2/s).
        // Without it the only signal that a 3 GB episode is moving was the
        // growing .part file, which the page cannot see.
        "-nostats",
        "-progress",
        "pipe:1",
        // Audio only: a hard `-map` (no `?`) makes a silent video a reported
        // failure instead of a header-only m4a.
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "aac",
        "-b:a",
        "48k",
    ])
    .arg(&part);
    if let Some(stream) = caption_stream {
        // Second output, same input: the subtitle packets are already being
        // demuxed, so the caption track costs no extra bandwidth.
        cmd.arg("-map")
            .arg(format!("0:s:{stream}"))
            .args(["-c:s", "webvtt", "-f", "webvtt"])
            .arg(&cc);
    }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
        .map_err(|e| format!("ffmpeg is required to summarise video episodes: {e}"))?;
    progress.report("extracting", Some(0.0), Some(0), Some(0.0));
    // The reader thread owns stdout: join it after the wait loop so the last
    // progress line lands before the handle clears the entry.
    let reader = child.stdout.take().map(|stdout| {
        let part = part.clone();
        let duration = duration_seconds.filter(|d| *d > 1.0);
        let key = progress.key.clone();
        let episode_id = progress.episode_id.clone();
        let feed_url = progress.feed_url.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            for line in std::io::BufReader::new(stdout)
                .lines()
                .map_while(Result::ok)
            {
                let Some(raw) = line.trim().strip_prefix("out_time_us=") else {
                    continue;
                };
                let Ok(us) = raw.parse::<i64>() else {
                    continue;
                };
                if us < 0 {
                    continue;
                }
                let seconds = us as f64 / 1_000_000.0;
                let percent = duration.map(|d| (seconds / d) * 100.0);
                let bytes = std::fs::metadata(&part).ok().map(|m| m.len());
                publish(
                    &key,
                    &episode_id,
                    &feed_url,
                    "extracting",
                    percent,
                    bytes,
                    Some(seconds),
                );
            }
        })
    });
    let deadline = std::time::Instant::now() + VIDEO_EXTRACT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    let _ = std::fs::remove_file(&part);
                    // A half-written caption track is worse than none: the
                    // next pass would build a transcript from it.
                    let _ = std::fs::remove_file(&cc);
                    return Err(
                        "could not extract the audio track from that video (see the ffmpeg log)"
                            .into(),
                    );
                }
                break;
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(250));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&part);
                let _ = std::fs::remove_file(&cc);
                return Err(format!(
                    "audio extraction timed out after {} min",
                    VIDEO_EXTRACT_TIMEOUT.as_secs() / 60
                ));
            }
        }
    }
    // Join before touching `.part` again: the reader reads its size, and the
    // rename below would make that path disappear mid-flight.
    if let Some(reader) = reader {
        let _ = reader.join();
    }
    let bytes = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if bytes == 0 {
        let _ = std::fs::remove_file(&part);
        return Err("that video had no audio track".into());
    }
    std::fs::rename(&part, dest).map_err(|e| format!("cache rename: {e}"))?;
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Explicit "summarize this episode"
// ---------------------------------------------------------------------------

/// Record one episode the user asked about (even when it is older than the
/// newest-N window). The feed is re-read so the audio URL came from the show
/// itself, not from an arbitrary webview string.
pub fn request_episode(
    store: &Store,
    profile_id: i64,
    feed_url: &str,
    audio_url: &str,
    now_ms: i64,
) -> Result<Option<PodcastEpisode>, String> {
    let feed_url = feed_url.trim();
    let audio_url = audio_url.trim();
    let Some(subscription) = store
        .podcasts_list(profile_id)?
        .into_iter()
        .find(|p| p.feed_url == feed_url)
    else {
        return Err("that podcast is not subscribed".into());
    };
    let http = feed_client()?;
    let feed = parse_feed(&fetch_feed(&http, feed_url)?)?;
    let mut found = None;
    for item in &feed.items {
        // A video enclosure is accepted here (unlike discovery): the user
        // asked for THIS episode, and the pipeline extracts its soundtrack.
        let Some(media) = media_enclosure(item) else {
            continue;
        };
        if media.url != audio_url {
            continue;
        }
        if let Some(mut episode) =
            episode_from_media(feed_url, &subscription.title, item, &media.url, now_ms)
        {
            episode.wanted = false;
            episode.requested = true;
            store.podcast_episodes_upsert(profile_id, std::slice::from_ref(&episode))?;
            found = Some(episode);
        }
        break;
    }
    Ok(found)
}

/// Drop a show's captured episodes (unsubscribe): rows first, then the audio
/// and whisper sidecars this module owns.
pub fn forget_feed(
    store: &Store,
    profile_id: i64,
    feed_url: &str,
    cache: &Path,
) -> Result<(), String> {
    let files = store.podcast_episodes_forget_feed(profile_id, feed_url)?;
    for file in files {
        remove_episode_files(Path::new(&file), cache);
    }
    Ok(())
}

/// Run one pipeline pass on a worker thread (a manual "Summarize now" must
/// not block the command while whisper decodes an hour of audio).
pub fn spawn_worker(store: Arc<Store>, app: crate::AppHandle, profile_id: i64) {
    let _ = std::thread::Builder::new()
        .name("podcast-ai-worker".into())
        .spawn(move || {
            let Ok(cache) = cache_dir(&app) else { return };
            let now = crate::store::now_ms();
            let report = process(&store, profile_id, &cache, now);
            if !report.errors.is_empty() {
                eprintln!(
                    "[podcast_ai] profile {profile_id}: {}",
                    report.errors.join("; ")
                );
            }
        });
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

/// Background capture loop: first pass ~2.5 min after startup (the shell is
/// busy reconciling recordings before that), then every 5 min. Feed discovery
/// is a NIGHTLY job per profile (once a day, in a quiet hour), while the
/// pipeline itself (download/transcribe/summarize/chapters) processes one
/// episode per stage per tick but only on an idle box.
pub fn spawn_scheduler(store: Arc<Store>, app: crate::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_PASS_DELAY);
        loop {
            run_due(&store, &app);
            std::thread::sleep(TICK);
        }
    });
}

fn run_due(store: &Store, app: &crate::AppHandle) {
    let Ok(cache) = cache_dir(app) else {
        eprintln!("[podcast_ai] podcast cache dir unavailable");
        return;
    };
    let profiles = store.profiles_list().unwrap_or_default();
    for profile in profiles {
        let subs = store.podcasts_list(profile.id).unwrap_or_default();
        if subs.is_empty() {
            continue;
        }
        let now = crate::store::now_ms();
        // Discovery is a NIGHTLY job: a feed re-read is cheap, but the model
        // work it unlocks is not, and a box that records in the evening should
        // not be pulling every subscribed show's feed on the hour. The stamp is
        // claimed when the attempt is made, so a dead feed costs one try a
        // night instead of one every five minutes.
        let key = format!("podcast_sync:{}", profile.id);
        if crate::schedule::nightly_ready(store, &key) {
            crate::schedule::mark_daily(store, &key);
            match discover(store, profile.id, &cache, now) {
                Ok(report) => {
                    if !report.errors.is_empty() {
                        eprintln!(
                            "[podcast_ai] profile {}: {} episode(s), {} error(s): {}",
                            profile.id,
                            report.episodes,
                            report.errors.len(),
                            report.errors.join("; ")
                        );
                    }
                }
                Err(e) => eprintln!("[podcast_ai] discovery failed: {e}"),
            }
        }
        // Retention is cheap (row and file deletes) and rides every tick, for
        // the same reason it always did: lowering the setting in About has to
        // take effect on the next pass, not only when a feed is re-read. The
        // audio work waits for an idle box.
        let report = if crate::schedule::idle(store) {
            process(store, profile.id, &cache, now)
        } else {
            let pruned = trim(store, profile.id, &cache);
            PodcastAiReport {
                pruned,
                ..PodcastAiReport::default()
            }
        };
        if report.downloaded + report.transcribed + report.summarized + report.chapters > 0 {
            eprintln!(
                "[podcast_ai] profile {}: downloaded {}, transcribed {}, summarized {}, chapters {}",
                profile.id, report.downloaded, report.transcribed, report.summarized, report.chapters
            );
        }
        if !report.errors.is_empty() {
            eprintln!(
                "[podcast_ai] profile {}: {}",
                profile.id,
                report.errors.join("; ")
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed_briefing::ParsedEnclosure;
    use crate::ollama::ChapterHint;

    /// Live proof of the video-podcast caption path (ffmpeg, no network, no
    /// model): build a video WITH a real subtitle track, run the same
    /// extraction the download pipeline runs, and let the caption track become
    /// the transcript instead of whisper.
    #[test]
    #[ignore]
    fn video_captions_become_the_transcript() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-cc-{}-live", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let mut srt = String::new();
        for (i, line) in [
            "Welcome back to the show.",
            "Today we are talking about bread.",
            "The starter needs a full day to wake up.",
            "Salt goes in last, never first.",
            "And that is the whole trick.",
            "Thanks for listening, see you next week.",
        ]
        .iter()
        .enumerate()
        {
            let start = i * 2;
            srt.push_str(&format!(
                "{}\n00:00:{start:02},000 --> 00:00:{:02},800\n{line}\n\n",
                i + 1,
                start + 1
            ));
        }
        let srt_path = dir.join("ep.srt");
        std::fs::write(&srt_path, srt).expect("srt");
        let video = dir.join("ep.mp4");
        let built = crate::media::no_console(std::process::Command::new("ffmpeg"))
            .args(["-hide_banner", "-nostdin", "-loglevel", "error", "-y"])
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=320x240:rate=10:duration=13",
            ])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:duration=13"])
            .arg("-i")
            .arg(&srt_path)
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
            // `-t`, not `-shortest`: with a subtitle input `-shortest` waits
            // for a subtitle "end" that never comes and the build hangs.
            .args(["-c:s", "mov_text", "-t", "13"])
            .arg(&video)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(built, "ffmpeg must be able to build the fixture");

        let dest = dir.join("abc123.m4a");
        let bytes = extract_audio_from_video(
            &video.to_string_lossy(),
            &dest,
            Some(13.0),
            &ProgressHandle::for_test(),
        )
        .expect("audio extraction");
        assert!(bytes > 0, "audio track extracted");
        let cc = caption_track_path(&dest);
        assert!(cc.is_file(), "the same pass must write the caption track");

        assert!(
            crate::media::transcript_from_subtitle_file(&dest, &cc),
            "captions become the transcript"
        );
        let txt = std::fs::read_to_string(dest.with_extension("txt")).expect("txt");
        assert!(txt.contains("Salt goes in last, never first."), "{txt}");
        eprintln!("{} transcript line(s) from captions", txt.lines().count());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A multi-language video ships one subtitle stream per language: the
    /// preference picks the stream, and only an unmatched preference falls back
    /// to the first track (`any` is exactly that fallback).
    #[test]
    fn caption_stream_follows_the_language_preference() {
        // ffprobe `index,language` (ISO 639-2 tags from MP4/HLS).
        let probe = "2,spa\n3,eng\n";
        assert_eq!(
            pick_caption_stream(probe, "en"),
            Some(3),
            "the English track"
        );
        assert_eq!(
            pick_caption_stream(probe, "es"),
            Some(2),
            "the Spanish track"
        );
        // 639-1 tags work too — the first two letters identify both forms.
        assert_eq!(pick_caption_stream("0,es\n1,en\n", "en"), Some(1));
        // No match: the first stream, not nothing (it is still the captions;
        // the transcript records the language it actually detected).
        assert_eq!(pick_caption_stream(probe, "fr"), Some(2));
        assert_eq!(pick_caption_stream(probe, "any"), Some(2));
        // Untagged tracks and empty probes.
        assert_eq!(pick_caption_stream("4,\n", "en"), Some(4));
        assert_eq!(pick_caption_stream("", "en"), None);
        assert_eq!(pick_caption_stream("not-a-stream", "en"), None);
    }

    /// The caption track rides its own name (`<sha1>.cc.vtt`): `<sha1>.vtt`
    /// means "transcript finished" to the sidecar reconcile, and a raw
    /// download must never fake that.
    #[test]
    fn video_caption_tracks_are_kept_beside_the_extracted_audio() {
        assert_eq!(
            caption_track_path(std::path::Path::new("/cache/abc123.m4a")),
            PathBuf::from("/cache/abc123.cc.vtt")
        );
        assert_eq!(
            caption_track_path(std::path::Path::new("/cache/abc123")),
            PathBuf::from("/cache/abc123.cc.vtt")
        );
    }

    fn item(title: &str, guid: &str, enclosure: &str, mime: &str) -> ParsedItem {
        ParsedItem {
            guid: guid.into(),
            title: title.into(),
            link: format!("https://show.test/{guid}"),
            published: "Wed, 21 Oct 2026 12:00:00 GMT".into(),
            enclosures: vec![ParsedEnclosure {
                url: enclosure.into(),
                mime: mime.into(),
                length: None,
            }],
            ..ParsedItem::default()
        }
    }

    #[test]
    fn audio_only_episodes_are_captured_with_provider_and_duration() {
        let ep = episode_from_item(
            "https://show.test/rss",
            "The Show",
            &item(
                "Episode 1",
                "guid-1",
                "https://cdn.test/1.mp3",
                "audio/mpeg",
            ),
            1_700_000_000_000,
        )
        .expect("episode");
        assert_eq!(ep.title, "Episode 1");
        assert_eq!(ep.podcast_title, "The Show");
        assert_eq!(ep.audio_url.as_deref(), Some("https://cdn.test/1.mp3"));
        assert_eq!(ep.download_state, DOWNLOAD_PENDING);
        assert_eq!(ep.transcript_state, TRANSCRIPT_PENDING);
        assert_eq!(ep.published_ms, 1_792_584_000_000);
        assert!(ep.episode_id.starts_with("https://show.test/rss#guid-1"));

        // Re-discovery keeps the identity stable.
        let again = episode_from_item(
            "https://show.test/rss",
            "The Show",
            &item(
                "Episode 1 (renamed)",
                "guid-1",
                "https://cdn.test/1.mp3",
                "audio/mpeg",
            ),
            1_700_000_000_100,
        )
        .unwrap();
        assert_eq!(again.episode_id, ep.episode_id);
    }

    #[test]
    fn video_only_enclosures_are_skipped_by_discovery() {
        let video = item("Episode 2", "guid-2", "https://cdn.test/2.mp4", "video/mp4");
        // Discovery never auto-downloads a 3 GB MP4...
        assert!(episode_from_item("https://show.test/rss", "Show", &video, 0).is_none());
        // ...but a user request can still name the video enclosure.
        let media = media_enclosure(&video).expect("video enclosure");
        assert_eq!(media.url, "https://cdn.test/2.mp4");
        assert!(media.video);

        // A feed that publishes BOTH takes the audio track.
        let mut both = video;
        both.enclosures.push(ParsedEnclosure {
            url: "https://cdn.test/2.m4a".into(),
            mime: String::new(),
            length: None,
        });
        let ep = episode_from_item("https://show.test/rss", "Show", &both, 0).unwrap();
        assert_eq!(ep.audio_url.as_deref(), Some("https://cdn.test/2.m4a"));
        let media = media_enclosure(&both).unwrap();
        assert_eq!(media.url, "https://cdn.test/2.m4a");
        assert!(!media.video, "audio must win when the feed has both");
    }

    #[test]
    fn video_urls_are_recognised_and_named_as_extracted_audio() {
        assert!(looks_like_video_url("https://cdn.test/ep.mp4"));
        assert!(looks_like_video_url("https://cdn.test/ep.MP4?sig=1"));
        assert!(looks_like_video_url("https://cdn.test/ep.webm#t=1"));
        assert!(!looks_like_video_url("https://cdn.test/ep.mp3"));
        assert!(!looks_like_video_url("https://cdn.test/play?id=7"));

        let ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/ep.mp3", "audio/mpeg"),
            0,
        )
        .unwrap();
        let mut video = ep.clone();
        video.audio_url = Some("https://cdn.test/ep.mp4".into());
        assert!(episode_file_name(&video).ends_with(".m4a"));
        assert!(episode_file_name(&ep).ends_with(".mp3"));
    }

    /// The video path end to end up to whisper: a generated MP4 is streamed
    /// through ffmpeg and leaves a valid audio-only `.m4a` behind.
    ///
    ///   cargo test --lib podcast_ai::tests::live_video_audio -- --ignored --nocapture
    #[test]
    #[ignore = "live: runs ffmpeg over a generated video"]
    fn live_video_audio_extraction_produces_an_audio_only_file() {
        let dir = std::env::temp_dir().join(format!("thedorey-podcast-vid-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("clip.mp4");
        let made = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=160x120:d=3",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-shortest",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                &video.to_string_lossy(),
            ])
            .status()
            .expect("ffmpeg available");
        assert!(made.success());

        let dest = dir.join("clip.m4a");
        let progress = progress_handle("live-video");
        let bytes = extract_audio_from_video(&video.to_string_lossy(), &dest, Some(3.0), &progress)
            .expect("extract");
        assert!(bytes > 0);
        assert!(dest.is_file());
        // ffmpeg's own progress stream reached the page-facing entry.
        let reported = capture_progress()
            .into_iter()
            .find(|p| p.episode_id == "live-video")
            .expect("progress reported while extracting");
        assert_eq!(reported.stage, "extracting");
        assert!(reported.seconds.unwrap_or(0.0) > 0.0);
        // Decoding it back proves it is a real audio stream (not a header).
        let decoded = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                &dest.to_string_lossy(),
                "-f",
                "null",
                "-",
            ])
            .status()
            .expect("ffmpeg decode");
        assert!(decoded.success());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn progress_handle(episode_id: &str) -> ProgressHandle {
        ProgressHandle {
            key: format!("https://show.test/rss|{episode_id}"),
            episode_id: episode_id.to_string(),
            feed_url: "https://show.test/rss".into(),
        }
    }

    /// Live progress exists exactly as long as the capture does: the page reads
    /// it while a long video episode is being extracted, and nothing is left to
    /// poll once it ends (success or failure).
    #[test]
    fn progress_is_published_while_capturing_and_cleared_after() {
        let handle = progress_handle("progress-episode");
        handle.report("extracting", Some(42.4), Some(1024), Some(12.5));
        let row = capture_progress()
            .into_iter()
            .find(|p| p.episode_id == "progress-episode")
            .expect("reported while running");
        assert_eq!(row.stage, "extracting");
        assert_eq!(row.percent, Some(42.4));
        assert_eq!(row.bytes, Some(1024));
        assert_eq!(row.seconds, Some(12.5));
        assert_eq!(row.feed_url, "https://show.test/rss");

        // Download percent never exceeds 100 even if the server lies.
        handle.report("downloading", Some(160.0), None, None);
        let row = capture_progress()
            .into_iter()
            .find(|p| p.episode_id == "progress-episode")
            .unwrap();
        assert_eq!(row.percent, Some(100.0));

        drop(handle);
        assert!(
            capture_progress()
                .iter()
                .all(|p| p.episode_id != "progress-episode"),
            "a finished capture leaves no progress row behind"
        );
    }

    #[test]
    fn durations_parse_seconds_and_clock_forms() {
        assert_eq!(parse_duration("3600"), Some(3600));
        assert_eq!(parse_duration("1:00:00"), Some(3600));
        assert_eq!(parse_duration("59:30"), Some(3570));
        assert_eq!(parse_duration("0"), None);
        assert_eq!(parse_duration(""), None);
        assert_eq!(parse_duration("n/a"), None);
    }

    #[test]
    fn candidates_move_through_the_pipeline_and_respect_retries() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-cand-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("e.mp3");
        std::fs::write(&audio, b"not really audio").unwrap();

        let mut ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/e.mp3", "audio/mpeg"),
            0,
        )
        .unwrap();
        ep.episode_id = "e".into();
        ep.file_path = Some(audio.to_string_lossy().into_owned());

        // Download first, newest wanted episode wins.
        let rows = vec![ep.clone()];
        assert_eq!(
            download_candidate(&rows, 0).map(|e| e.episode_id.as_str()),
            Some("e")
        );

        // Failed downloads wait out the retry window.
        let mut failed = ep.clone();
        failed.download_state = DOWNLOAD_FAILED.into();
        failed.updated_ms = 1_000;
        assert!(download_candidate(&[failed.clone()], 1_000 + RETRY_FAILED_MS - 1).is_none());
        assert!(download_candidate(&[failed], 1_000 + RETRY_FAILED_MS).is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn requested_episodes_are_processed_even_outside_the_newest_window() {
        let dir = std::env::temp_dir().join(format!("thedorey-podcast-req-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("e.mp3");
        std::fs::write(&audio, b"not really audio").unwrap();
        let mut ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/e.mp3", "audio/mpeg"),
            0,
        )
        .unwrap();
        ep.file_path = Some(audio.to_string_lossy().into_owned());

        // A requested episode is processed even when it is not wanted.
        let mut requested = ep.clone();
        requested.wanted = false;
        requested.requested = true;
        requested.download_state = DOWNLOAD_DONE.into();
        assert!(transcript_candidate(&[requested], 0).is_some());

        // Summaries wait until a transcript exists.
        let mut done = ep;
        done.download_state = DOWNLOAD_DONE.into();
        done.transcript_state = TRANSCRIPT_DONE.into();
        assert!(summary_candidate(&[done]).is_some());
        assert!(summary_candidate(&[]).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cue_timestamps_parse_minutes_and_hours() {
        assert_eq!(parse_cue_time("00:12.340"), Some(12));
        assert_eq!(parse_cue_time("12:34"), Some(754));
        assert_eq!(parse_cue_time("1:02:03.500"), Some(3723));
        assert_eq!(parse_cue_time("0:07.9"), Some(7));
        assert_eq!(
            parse_cue_time("12"),
            None,
            "bare seconds are not the writer's form"
        );
        assert_eq!(parse_cue_time("abc"), None);

        let cues = parse_transcript_cues(
            "[00:05.000] Hello there.\n\n[01:05.250] Second line.\nnot a cue\n[00:09.000] \n",
        );
        assert_eq!(
            cues,
            vec![
                TranscriptCue {
                    at_seconds: 5,
                    text: "Hello there.".into()
                },
                TranscriptCue {
                    at_seconds: 65,
                    text: "Second line.".into()
                },
            ]
        );
    }

    #[test]
    fn digest_groups_by_minute_and_stays_bounded() {
        let cues = vec![
            TranscriptCue {
                at_seconds: 5,
                text: "Hello".into(),
            },
            TranscriptCue {
                at_seconds: 20,
                text: "world".into(),
            },
            TranscriptCue {
                at_seconds: 65,
                text: "Next topic".into(),
            },
            TranscriptCue {
                at_seconds: 130,
                text: "Later".into(),
            },
        ];
        assert_eq!(
            transcript_digest(&cues),
            "[0:05] Hello world\n[1:05] Next topic\n[2:10] Later"
        );

        // A three-hour episode must not become a 100k-char prompt: blocks are
        // clipped, then evenly sampled, and the finale is always present.
        let long: Vec<TranscriptCue> = (0..180)
            .map(|i| TranscriptCue {
                at_seconds: i * 60,
                text: "word ".repeat(80),
            })
            .collect();
        let digest = transcript_digest(&long);
        assert!(digest.chars().count() < CHAPTER_DIGEST_MAX_CHARS + 1_000);
        assert!(
            digest
                .lines()
                .last()
                .unwrap_or("")
                .starts_with(&format!("[{}]", clock(179 * 60))),
            "the last block is dropped: {}",
            digest.lines().last().unwrap_or("")
        );
    }

    #[test]
    fn the_title_focuses_the_digest_on_the_minutes_that_discuss_it() {
        let mut cues: Vec<TranscriptCue> = (0..20)
            .map(|i| TranscriptCue {
                at_seconds: i * 60,
                text: format!("Minute {i}: the weather, the traffic, the coffee."),
            })
            .collect();
        cues[12].text = "The rover dug into dust beside the crater.".into();

        let topics = title_topics("Lunar dust, ISS leaks and a new rover");
        assert_eq!(topics, vec!["lunar", "dust", "iss", "leaks", "rover"]);

        let blocks = episode_blocks(&cues);
        let picked = topical_blocks(&blocks, &topics, 1_200).expect("the rover minute");
        let minutes: Vec<i64> = picked.iter().map(|&index| blocks[index].0 / 60).collect();
        assert_eq!(
            minutes,
            vec![11, 12, 13],
            "the discussion plus one minute of context either side"
        );
        assert!(
            picked
                .iter()
                .any(|&index| blocks[index].1.contains("rover dug into dust")),
            "the passage itself is missing"
        );

        // A title that names no subject has nothing to focus on, and a title
        // whose words never come up is the same case: both fall back.
        assert!(title_topics("Episode 412").is_empty());
        assert!(topical_blocks(&blocks, &title_topics("Episode 412"), 1_200).is_none());
        assert!(topical_blocks(&blocks, &title_topics("Deep sea volcanoes"), 1_200).is_none());

        // Inflection is what the transcript actually says.
        assert!(topic_hit("leaks", "leak"));
        assert!(topic_hit("rover", "rovers"));
        assert!(
            !topic_hit("start", "art"),
            "a 3-letter topic must not match mid-word"
        );
        assert!(!topic_hit("open", "openai"), "only real inflections match");

        // A word the title names said every minute still cannot blow the
        // prompt budget.
        let noisy: Vec<TranscriptCue> = (0..200)
            .map(|i| TranscriptCue {
                at_seconds: i * 60,
                text: "dust ".repeat(80),
            })
            .collect();
        let noisy_blocks = episode_blocks(&noisy);
        let picked = topical_blocks(&noisy_blocks, &title_topics("Dust storms"), 1_200)
            .expect("dust everywhere");
        let chars: usize = picked
            .iter()
            .map(|&index| noisy_blocks[index].1.chars().count() + 10)
            .sum();
        assert!(chars <= 1_200, "topical excerpt grew to {chars} chars");
    }

    /// A show-number title names no subject, so the episode's own chapters
    /// decide which minutes are read — and the selection reports its clock
    /// spans, which is what the briefing card prints.
    #[test]
    fn chapter_topics_take_over_when_the_title_names_no_subject() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-chapter-focus-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("cache dir");
        let audio = dir.join("episode.mp3");
        std::fs::write(&audio, b"not really audio").expect("audio file");
        std::fs::write(
            audio.with_extension("txt"),
            "[00:00.000] We open with the weather and the traffic.\n\
             [01:00.000] Still the weather.\n\
             [02:00.000] More weather talk.\n\
             [03:00.000] Weather again.\n\
             [04:00.000] Changing the subject now.\n\
             [05:00.000] The security fiasco is spreading.\n\
             [06:00.000] OpenAI answered today.\n\
             [07:00.000] And on to something else.\n\
             [08:00.000] The weather returns.\n",
        )
        .expect("transcript sidecar");

        let chapters = vec![
            "OpenAI's Security Fiasco".to_string(),
            "Sponsor Reads and Housekeeping".to_string(),
        ];
        let excerpt = transcript_excerpt_for(&audio, "TWiT 1103", &chapters, 1_200)
            .expect("the chapters name a subject");
        assert!(excerpt.from_chapters);
        assert!(
            excerpt.text.contains("[5:00] The security fiasco"),
            "{}",
            excerpt.text
        );
        assert!(
            excerpt.text.contains("[6:00] OpenAI answered today."),
            "{}",
            excerpt.text
        );
        // The unrelated minutes stay out, and the span is the run itself.
        assert!(
            !excerpt.text.contains("The weather returns"),
            "{}",
            excerpt.text
        );
        // Minutes 4-7: the two matching blocks plus one of context each side.
        assert_eq!(excerpt.spans, vec![(240, 480)]);

        // A title that DOES name the subject keeps the title's answer: the
        // chapter name is not allowed to widen it.
        let titled = transcript_excerpt_for(&audio, "The weather, again", &chapters, 1_200)
            .expect("weather everywhere");
        assert!(!titled.from_chapters);
        assert!(
            titled.text.contains("[8:00] The weather returns."),
            "{}",
            titled.text
        );

        // Chapters that only name parts of the show have nothing to focus on.
        let structural = vec!["Cold open".to_string(), "Housekeeping".to_string()];
        assert!(chapter_topics(&structural).is_empty());
        assert!(transcript_excerpt_for(&audio, "TWiT 1103", &structural, 1_200).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chapters_snap_to_real_cues_and_drop_invented_times() {
        let cues: Vec<TranscriptCue> = (0..=20)
            .map(|i| TranscriptCue {
                at_seconds: i * 30,
                text: format!("minute {i}"),
            })
            .collect();
        let hints = vec![
            ChapterHint {
                start_seconds: 0,
                title: " Cold open ".into(),
            },
            // 61 s is not a cue; it snaps onto the 60 s one.
            ChapterHint {
                start_seconds: 61,
                title: "Second topic".into(),
            },
            // Same bucket: the earlier boundary wins, no duplicate marker.
            ChapterHint {
                start_seconds: 63,
                title: "Duplicate".into(),
            },
            ChapterHint {
                start_seconds: 300,
                title: "\"Third topic\"".into(),
            },
            // Beyond the last cue by more than the snap window: invented.
            ChapterHint {
                start_seconds: 900,
                title: "Interview".into(),
            },
        ];
        let chapters = sanitize_chapters(&hints, &cues, 600);
        assert_eq!(
            chapters,
            vec![
                PodcastChapter {
                    start_seconds: 0,
                    title: "Cold open".into()
                },
                PodcastChapter {
                    start_seconds: 60,
                    title: "Second topic".into()
                },
                PodcastChapter {
                    start_seconds: 300,
                    title: "Third topic".into()
                },
            ]
        );

        // Markers at/after the known duration are dropped.
        let late = vec![ChapterHint {
            start_seconds: 600,
            title: "Finale".into(),
        }];
        assert!(sanitize_chapters(&late, &cues, 600).is_empty());
        assert!(sanitize_chapters(&[], &cues, 600).is_empty());
    }

    #[test]
    fn a_failed_transcript_with_its_sidecar_on_disk_is_reconciled() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-sidecar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("e.mp3");
        std::fs::write(&audio, b"not really audio").unwrap();

        let mut ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/e.mp3", "audio/mpeg"),
            0,
        )
        .unwrap();
        ep.file_path = Some(audio.to_string_lossy().into_owned());
        ep.download_state = DOWNLOAD_DONE.into();
        ep.transcript_state = TRANSCRIPT_FAILED.into();
        ep.updated_ms = 1_000;

        // Failed, no sidecar, inside the retry window: left alone.
        assert!(transcript_candidate(&[ep.clone()], 1_000).is_none());

        // The write landed but the read raced it: the sidecar proves the
        // transcript is complete, so the row is reconciled immediately.
        std::fs::write(
            audio.with_extension("txt"),
            "[00:01.000] this episode is long enough to count\n",
        )
        .unwrap();
        assert_eq!(
            transcript_sidecar_text(&ep).as_deref(),
            Some("[00:01.000] this episode is long enough to count")
        );
        let rows = [ep.clone()];
        let picked = transcript_candidate(&rows, 1_000).expect("reconcile candidate");
        assert_eq!(picked.episode_id, ep.episode_id);

        // An empty/placeholder sidecar is not a transcript.
        std::fs::write(audio.with_extension("txt"), "short\n").unwrap();
        assert!(transcript_sidecar_text(&ep).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chapters_candidate_waits_for_a_transcript_and_backs_off_failures() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-chap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("e.mp3");
        std::fs::write(&audio, b"not really audio").unwrap();

        let mut ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/e.mp3", "audio/mpeg"),
            0,
        )
        .unwrap();
        ep.file_path = Some(audio.to_string_lossy().into_owned());

        // Downloaded but not transcribed: no chapter request yet.
        ep.download_state = DOWNLOAD_DONE.into();
        assert!(chapters_candidate(&[ep.clone()], 0).is_none());

        ep.transcript_state = TRANSCRIPT_DONE.into();
        assert!(chapters_candidate(&[ep.clone()], 0).is_some());

        // "Asked, nothing usable" is left alone.
        let mut empty = ep.clone();
        empty.chapters = Some(Vec::new());
        assert!(chapters_candidate(&[empty], 0).is_none());

        // A failed attempt backs off like every other pipeline stage.
        let mut failed = ep;
        failed.chapters_ms = Some(1_000);
        assert!(chapters_candidate(&[failed.clone()], 1_000 + RETRY_FAILED_MS - 1).is_none());
        assert!(chapters_candidate(&[failed], 1_000 + RETRY_FAILED_MS).is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Chapters only, on an already-transcribed episode: point
    /// THEDOREY_LIVE_AUDIO at a cached audio file whose `.txt` sidecar exists,
    /// then
    ///
    ///   cargo test --lib podcast_ai::tests::live_chapters -- --ignored --nocapture
    ///
    /// No download and no whisper run, so a long episode is checked in seconds.
    #[test]
    #[ignore = "live: asks Ollama for chapters from a real transcript"]
    fn live_chapters_from_a_cached_transcript() {
        let Ok(audio) = std::env::var("THEDOREY_LIVE_AUDIO") else {
            eprintln!("set THEDOREY_LIVE_AUDIO to a transcribed cache file");
            return;
        };
        let audio = PathBuf::from(audio);
        let cues = transcript_cues(&audio).expect("timed transcript");
        eprintln!(
            "{} cues, first {} / last {}",
            cues.len(),
            clock(cues[0].at_seconds),
            clock(cues.last().unwrap().at_seconds)
        );
        let chapters = chapters_for_transcript(&audio, None)
            .expect("chapters")
            .expect("usable timeline");
        for chapter in &chapters {
            eprintln!("  {} — {}", clock(chapter.start_seconds), chapter.title);
        }
        assert!(
            chapters.len() >= CHAPTER_MIN,
            "too few chapters: {chapters:?}"
        );
        assert!(chapters
            .windows(2)
            .all(|w| w[0].start_seconds < w[1].start_seconds));
        assert!(chapters.iter().all(|c| !c.title.trim().is_empty()));
        let last_cue = cues.last().unwrap().at_seconds;
        assert!(chapters.iter().all(|c| c.start_seconds <= last_cue));
    }

    /// Live end-to-end run on real data: point THEDOREY_LIVE_DB at a copy of
    /// the app DB and THEDOREY_LIVE_CACHE at an empty directory, then
    ///
    ///   cargo test --lib podcast_ai::tests::live_capture -- --ignored --nocapture
    ///
    /// It downloads real audio, runs faster-whisper and asks Ollama for a
    /// summary. Only the summary text proves the three stages are wired
    /// together, so that is what this asserts.
    #[test]
    #[ignore = "live: downloads a real episode, runs whisper and Ollama"]
    fn live_capture_downloads_transcribes_and_summarizes() {
        let (Ok(db), Ok(cache)) = (
            std::env::var("THEDOREY_LIVE_DB"),
            std::env::var("THEDOREY_LIVE_CACHE"),
        ) else {
            eprintln!("set THEDOREY_LIVE_DB + THEDOREY_LIVE_CACHE to run this");
            return;
        };
        let cache = PathBuf::from(cache);
        std::fs::create_dir_all(&cache).unwrap();
        let store = Store::open(Path::new(&db)).unwrap();
        let profile = crate::store::DEFAULT_PROFILE_ID;
        let feed = std::env::var("THEDOREY_LIVE_FEED")
            .unwrap_or_else(|_| "https://podcasts.whro.org/innovationnow/podcast.xml".into());

        let now = crate::store::now_ms();
        let report = discover(&store, profile, &cache, now).unwrap();
        eprintln!("discover: {report:?}");
        assert!(report.feeds >= 1, "no feed read: {report:?}");
        assert!(report.episodes >= 1, "no episodes recorded: {report:?}");

        let mut summarized = false;
        for pass in 0..8 {
            let report = process(&store, profile, &cache, crate::store::now_ms());
            eprintln!(
                "pass {pass}: downloaded {}, transcribed {}, summarized {}, chapters {}, errors {:?}",
                report.downloaded, report.transcribed, report.summarized, report.chapters, report.errors
            );
            let rows = store.podcast_episodes_list(profile).unwrap();
            let target = rows
                .iter()
                .filter(|e| e.feed_url == feed && e.wanted)
                .max_by_key(|e| e.published_ms);
            if let Some(ep) = target {
                if let Some(summary) = &ep.summary {
                    eprintln!("summary ({}): {summary}", ep.title);
                    assert!(
                        ep.download_state == DOWNLOAD_DONE,
                        "{:?}",
                        ep.download_state
                    );
                    assert!(ep
                        .file_path
                        .as_deref()
                        .map(Path::new)
                        .map(|p| p.is_file())
                        .unwrap_or(false));
                    assert!(ep.transcript_chars.unwrap_or(0) > 0);
                    assert!(
                        summary.split_whitespace().count() >= 10,
                        "too short: {summary}"
                    );
                    assert!(!ep.summary_model.clone().unwrap_or_default().is_empty());
                    summarized = true;
                    break;
                }
            }
        }

        // Video-only shows must not produce audio downloads at all.
        let rows = store.podcast_episodes_list(profile).unwrap();
        assert!(
            !rows.iter().any(|e| e.feed_url.contains("twit_video")),
            "a video-only feed was captured"
        );
        assert!(summarized, "no summary after 8 passes");

        // Chapters are generated from the same transcript on a later pass. A
        // short episode (the WHRO show is ~90 s) legitimately has no timeline,
        // so a long-enough transcribed episode is what must gain markers; the
        // isolated `live_chapters` test exercises the stage on its own.
        let mut checked: Option<(String, Vec<PodcastChapter>)> = None;
        for pass in 0..4 {
            let report = process(&store, profile, &cache, crate::store::now_ms());
            eprintln!(
                "chapter pass {pass}: chapters {} errors {:?}",
                report.chapters, report.errors
            );
            let rows = store.podcast_episodes_list(profile).unwrap();
            checked = rows
                .iter()
                .filter(|e| e.transcript_state == TRANSCRIPT_DONE)
                .filter(|e| e.duration_seconds.unwrap_or(0) >= 300)
                .find_map(|e| {
                    e.chapters
                        .as_ref()
                        .filter(|chapters| !chapters.is_empty())
                        .map(|chapters| (e.title.clone(), chapters.clone()))
                });
            if checked.is_some() {
                break;
            }
        }
        match checked {
            Some((title, chapters)) => {
                eprintln!("chapters for {title}:");
                for c in &chapters {
                    eprintln!("  {} — {}", clock(c.start_seconds), c.title);
                }
                assert!(chapters.len() >= CHAPTER_MIN, "too few chapters: {chapters:?}");
                assert!(
                    chapters.windows(2).all(|w| w[0].start_seconds < w[1].start_seconds),
                    "chapters are out of order: {chapters:?}"
                );
                assert!(chapters.iter().all(|c| !c.title.trim().is_empty()));
            }
            None => eprintln!(
                "no long episode gained chapters — run podcast_ai::tests::live_chapters on a cached transcript"
            ),
        }
    }

    #[test]
    fn abouts_keep_count_wins_and_is_clamped() {
        // A stored choice is what the pipeline uses...
        assert_eq!(keep_episodes_with(Some("5")), 5);
        // ...clamped to something a box can hold...
        assert_eq!(keep_episodes_with(Some("0")), 1);
        assert_eq!(keep_episodes_with(Some("999")), 20);
        // ...and an unusable value (or none) is the deployment default, never
        // zero episodes.
        assert_eq!(keep_episodes_with(Some("lots")), env_keep_episodes());
        assert_eq!(keep_episodes_with(None), env_keep_episodes());
        assert!(keep_episodes_with(None) >= 1);
    }

    #[test]
    fn cache_file_names_are_stable_and_audio_only() {
        let ep = episode_from_item(
            "https://show.test/rss",
            "Show",
            &item("E", "g", "https://cdn.test/track.m4a?token=1", "audio/mp4"),
            0,
        )
        .unwrap();
        let name = episode_file_name(&ep);
        assert!(name.ends_with(".m4a"), "{name}");
        assert_eq!(name, episode_file_name(&ep));

        // An unknown/non-audio extension falls back to .mp3 (av decodes by
        // content; the extension only feeds the sidecar/player naming).
        let mut weird = ep;
        weird.audio_url = Some("https://cdn.test/file.exe".into());
        assert!(episode_file_name(&weird).ends_with(".mp3"));
    }
}
