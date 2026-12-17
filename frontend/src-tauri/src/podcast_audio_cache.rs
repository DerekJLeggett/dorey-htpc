//! Playback cache for podcast episode audio (`<app-data>/podcast-audio`).
//!
//! The AI capture pipeline already downloads the newest N episodes, but merely
//! *listening* an older one fetched it from the feed again on every play — and
//! failed entirely offline. This cache keeps the audio of whatever was played,
//! keyed by the enclosure URL, so re-listening costs nothing and works with no
//! network. It is deliberately separate from `podcast-cache/` (transcripts and
//! summaries own their rows and retention): this is playback-only and its rows
//! outlive a capture row being pruned.
//!
//! Bounds: `THEDOREY_PODCAST_AUDIO_TTL_DAYS` (60) before a re-download,
//! `THEDOREY_PODCAST_AUDIO_MB` (4096) for the whole cache (oldest evicted
//! first), and the same 600 MB per-episode cap the capture pipeline uses.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use sha1::{Digest, Sha1};

const DEFAULT_TTL_DAYS: u64 = 60;
const DEFAULT_MAX_MB: u64 = 4096;
/// Matches `THEDOREY_PODCAST_MAX_MB`: one episode never exceeds this.
pub const MAX_FILE_BYTES: u64 = 600 * 1024 * 1024;

fn env_u64(name: &str, default: u64, min: u64, max: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// The deployment overrides, named once for About and for the restore.
pub const TTL_ENV: &str = "THEDOREY_PODCAST_AUDIO_TTL_DAYS";
pub const MB_ENV: &str = "THEDOREY_PODCAST_AUDIO_MB";
const MIN_MB: u64 = 64;
const MAX_MB: u64 = 100_000;
const MAX_TTL_DAYS: u64 = 3650;

/// About's choice; `NO_CHOICE` rather than 0 because 0 TTL days is legal.
const NO_CHOICE: u64 = u64::MAX;
static TTL_DAYS_CHOICE: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(NO_CHOICE);
static MAX_MB_CHOICE: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(NO_CHOICE);

fn ttl_days_choice() -> Option<u64> {
    match TTL_DAYS_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        NO_CHOICE => None,
        value => Some(value),
    }
}

fn max_mb_choice() -> Option<u64> {
    match MAX_MB_CHOICE.load(std::sync::atomic::Ordering::Relaxed) {
        NO_CHOICE => None,
        value => Some(value),
    }
}

pub fn default_ttl_days() -> u64 {
    DEFAULT_TTL_DAYS
}

pub fn default_max_mb() -> u64 {
    DEFAULT_MAX_MB
}

/// Apply About's bounds (or clear them).
pub fn set_limits(max_mb: Option<u64>, ttl_days: Option<u64>) {
    TTL_DAYS_CHOICE.store(
        ttl_days.map(|v| v.min(MAX_TTL_DAYS)).unwrap_or(NO_CHOICE),
        std::sync::atomic::Ordering::Relaxed,
    );
    MAX_MB_CHOICE.store(
        max_mb
            .map(|v| v.clamp(MIN_MB, MAX_MB))
            .unwrap_or(NO_CHOICE),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// Days before a kept episode is re-downloaded: About > env > 60.
pub fn ttl_days() -> u64 {
    ttl_days_choice().unwrap_or_else(|| env_u64(TTL_ENV, DEFAULT_TTL_DAYS, 0, MAX_TTL_DAYS))
}

/// The whole cache's bound in MB: About > env > 4096.
pub fn max_mb() -> u64 {
    max_mb_choice().unwrap_or_else(|| env_u64(MB_ENV, DEFAULT_MAX_MB, MIN_MB, MAX_MB))
}

/// About's saved pair, for a row that has to render what is stored.
pub fn chosen_limits() -> (Option<u64>, Option<u64>) {
    (max_mb_choice(), ttl_days_choice())
}

pub fn env_set() -> bool {
    std::env::var(MB_ENV).is_ok() || std::env::var(TTL_ENV).is_ok()
}

pub const RANGE_MB: std::ops::RangeInclusive<u64> = MIN_MB..=MAX_MB;

fn ttl() -> Duration {
    Duration::from_secs(ttl_days() * 86_400)
}

fn max_cache_bytes() -> u64 {
    max_mb() * 1024 * 1024
}

/// `<app-data>/podcast-audio`, created on demand.
pub fn dir(app: &crate::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?
        .join("podcast-audio");
    std::fs::create_dir_all(&dir).map_err(|e| format!("podcast audio dir: {e}"))?;
    Ok(dir)
}

/// Let `<audio src="asset://…">` read cached episodes.
pub fn scope_asset(app: &crate::AppHandle, dir: &Path) {
    use tauri::Manager;
    use tauri_plugin_fs::FsExt;
    if let Err(e) = app.asset_protocol_scope().allow_directory(dir, true) {
        eprintln!("could not scope podcast audio {}: {e}", dir.display());
    }
}

fn hash_of(url: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(url.trim().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn extension_for(content_type: &str, url: &str) -> &'static str {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "audio/mpeg" | "audio/mp3" => return "mp3",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => return "m4a",
        "audio/aac" | "audio/aacp" => return "aac",
        "audio/ogg" => return "ogg",
        "audio/opus" => return "opus",
        "audio/wav" | "audio/x-wav" => return "wav",
        "audio/flac" | "audio/x-flac" => return "flac",
        _ => {}
    }
    // A feed URL usually ends in the real container even when the server only
    // says `application/octet-stream`.
    let path = url.split('?').next().unwrap_or(url);
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => "mp3",
        "m4a" | "mp4" => "m4a",
        "aac" => "aac",
        "ogg" | "oga" => "ogg",
        "opus" => "opus",
        "wav" => "wav",
        "flac" => "flac",
        _ => "audio",
    }
}

/// The cached file for `url`, whatever its age (a stale episode still plays
/// offline). Matches `<sha1>.<ext>`; the extension is not known up front, so
/// the lookup is by prefix.
fn any_version(dir: &Path, url: &str) -> Option<PathBuf> {
    let hash = hash_of(url);
    let list = std::fs::read_dir(dir).ok()?;
    for file in list.flatten() {
        let name = file.file_name().to_string_lossy().to_string();
        if name.ends_with(".part") {
            continue;
        }
        if name.starts_with(&hash) && name.as_bytes().get(hash.len()) == Some(&b'.') {
            let path = file.path();
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn is_fresh(path: &Path) -> bool {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .map(|age| age < ttl())
        .unwrap_or(false)
}

/// A fresh cached copy of `url` (null when missing or past its TTL).
pub fn cached(dir: &Path, url: &str) -> Option<PathBuf> {
    any_version(dir, url).filter(|path| is_fresh(path))
}

/// Keep the cache under its bound: oldest files first.
fn evict(dir: &Path) {
    evict_to(dir, max_cache_bytes());
}

fn evict_to(dir: &Path, cap: u64) {
    let Ok(list) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = list
        .flatten()
        .filter_map(|f| {
            let meta = f.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((
                f.path(),
                meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                meta.len(),
            ))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
    if total <= cap {
        return;
    }
    files.sort_by_key(|(_, mtime, _)| *mtime);
    for (path, _, size) in files {
        if total <= cap / 10 * 9 {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30 * 60))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new())
}

/// The local file for `url`, downloading it once. A network failure falls back
/// to an older copy so an already-heard episode still plays offline.
pub fn ensure(dir: &Path, url: &str) -> Result<PathBuf, String> {
    let url = url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not an http(s) audio URL".into());
    }
    if let Some(path) = cached(dir, url) {
        return Ok(path);
    }
    let mut resp = match client()
        .get(url)
        .header(
            "User-Agent",
            format!(
                "Mozilla/5.0 (X11; Linux) thedorey/{}",
                env!("CARGO_PKG_VERSION")
            ),
        )
        .send()
    {
        Ok(resp) => resp,
        Err(e) => {
            return any_version(dir, url).ok_or_else(|| format!("episode download failed: {e}"))
        }
    };
    if !resp.status().is_success() {
        return any_version(dir, url).ok_or_else(|| format!("episode HTTP {}", resp.status()));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let lower = content_type.to_ascii_lowercase();
    if lower.starts_with("video/") {
        return any_version(dir, url).ok_or_else(|| "that episode is a video file".to_string());
    }
    if resp.content_length().unwrap_or(0) > MAX_FILE_BYTES {
        return any_version(dir, url).ok_or_else(|| "episode is too large to cache".to_string());
    }
    let target = dir.join(format!(
        "{}.{}",
        hash_of(url),
        extension_for(&content_type, url)
    ));
    let part = target.with_extension(format!(
        "{}.part",
        target
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("audio")
    ));
    let mut file = match std::fs::File::create(&part) {
        Ok(file) => file,
        Err(e) => return Err(format!("cache write failed: {e}")),
    };
    // A lying content-length cannot fill the disk: stop one byte past the cap.
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = match resp.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                let _ = std::fs::remove_file(&part);
                return any_version(dir, url).ok_or_else(|| format!("download interrupted: {e}"));
            }
        };
        if read == 0 {
            break;
        }
        total += read as u64;
        if total > MAX_FILE_BYTES {
            let _ = std::fs::remove_file(&part);
            return Err("episode exceeded the cache size limit".into());
        }
        if let Err(e) = std::io::Write::write_all(&mut file, &buf[..read]) {
            let _ = std::fs::remove_file(&part);
            return Err(format!("cache write failed: {e}"));
        }
    }
    drop(file);
    if total == 0 {
        let _ = std::fs::remove_file(&part);
        return Err("episode download was empty".into());
    }
    // A previous copy under another extension (content-type changed) must not
    // linger beside the new one.
    if let Some(old) = any_version(dir, url) {
        if old != target {
            let _ = std::fs::remove_file(&old);
        }
    }
    std::fs::rename(&part, &target).map_err(|e| format!("cache rename: {e}"))?;
    evict(dir);
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-podcast-audio-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn extension_follows_the_content_type_then_the_url() {
        assert_eq!(extension_for("audio/mpeg", "https://cdn.test/ep"), "mp3");
        assert_eq!(
            extension_for(
                "application/octet-stream",
                "https://cdn.test/ep.m4a?token=1"
            ),
            "m4a"
        );
        assert_eq!(extension_for("", "https://cdn.test/ep.flac"), "flac");
        assert_eq!(extension_for("", "https://cdn.test/stream"), "audio");
    }

    #[test]
    fn a_cached_episode_is_found_by_url_and_ages_out() {
        let dir = temp_dir("lookup");
        let url = "https://cdn.test/episode.mp3";
        // Simulate a completed download exactly as `ensure` writes it.
        let target = dir.join(format!("{}.mp3", hash_of(url)));
        std::fs::write(&target, b"audio-bytes").unwrap();
        assert_eq!(cached(&dir, url).as_deref(), Some(target.as_path()));
        assert!(cached(&dir, "https://cdn.test/other.mp3").is_none());

        // An aged file is stale for a fetch but still plays offline.
        let old = SystemTime::now() - Duration::from_secs(90 * 86_400);
        let file = std::fs::File::options().write(true).open(&target).unwrap();
        file.set_modified(old).unwrap();
        assert!(cached(&dir, url).is_none());
        assert_eq!(any_version(&dir, url).as_deref(), Some(target.as_path()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn eviction_drops_the_oldest_episodes_first() {
        let dir = temp_dir("evict");
        let chunk = vec![0u8; 1024];
        for i in 0..3 {
            let path = dir.join(format!(
                "{}.mp3",
                hash_of(&format!("https://cdn.test/{i}.mp3"))
            ));
            std::fs::write(&path, &chunk).unwrap();
            // Distinct ages so "oldest" is deterministic.
            let old = SystemTime::now() - Duration::from_secs(60 * (3 - i));
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        // 3 KB against a 2 KB cap: evict down to the 90 % low-water mark.
        evict_to(&dir, 2048);
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "kept the newest"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
