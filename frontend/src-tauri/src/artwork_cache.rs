//! Persistent on-disk cache for third-party artwork — TV and radio station
//! logos, podcast show art, episode/movie posters, feed favicons.
//!
//! Every `[proxiedArtwork]` load used to be a fresh network fetch, and the
//! resolved object URLs lived only for one webview session: a restart
//! re-downloaded every logo in the guide, and a LAN browser re-downloaded the
//! same station logo for every page load. Artwork is immutable enough to keep
//! — a logo or a poster rarely changes, URLs are usually content-addressed,
//! and a stale image is better than none.
//!
//! Two consumers share one directory (`<app-data>/artwork-cache`):
//! * `artwork_cache_get` gives the desktop webview a local file (loaded over
//!   the asset protocol), so a cached image costs no network at all;
//! * the LAN gateway's `/__lan/proxy` serves images out of it, so the machine
//!   downloads a given logo once for every client.
//!
//! Bounds are deliberate: `THEDOREY_ARTWORK_TTL_DAYS` (30) before an entry is
//! re-fetched, `THEDOREY_ARTWORK_MAX_MB` (400) for the whole cache (oldest
//! entries are evicted first), and a per-image cap so a wrong URL can never
//! eat the disk. A stale entry is still served when the network fails.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use sha1::{Digest, Sha1};

/// One image is never worth more than this; a redirect to a video or an HTML
/// error page must not land in the cache.
pub const MAX_FILE_BYTES: u64 = 12 * 1024 * 1024;

const DEFAULT_TTL_DAYS: u64 = 30;
const DEFAULT_MAX_MB: u64 = 400;

fn env_u64(name: &str, default: u64, min: u64, max: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(min, max))
        .unwrap_or(default)
}

/// The deployment overrides, named once for About and for the restore.
pub const TTL_ENV: &str = "THEDOREY_ARTWORK_TTL_DAYS";
pub const MB_ENV: &str = "THEDOREY_ARTWORK_MAX_MB";
const MIN_MB: u64 = 16;
const MAX_MB: u64 = 50_000;
const MAX_TTL_DAYS: u64 = 3650;

/// About's choice; `NO_CHOICE` rather than 0 because 0 TTL days is a legal
/// answer ("always re-fetch") while 0 MB is not.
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

/// What a row calls "the default".
pub fn default_ttl_days() -> u64 {
    DEFAULT_TTL_DAYS
}

pub fn default_max_mb() -> u64 {
    DEFAULT_MAX_MB
}

/// Apply About's bounds (or clear them). Process-wide because the cache is
/// written from the gateway, the artwork warmer and the webview's own reads.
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

/// Days before an entry is re-fetched: About's choice > env > 30.
pub fn ttl_days() -> u64 {
    ttl_days_choice().unwrap_or_else(|| env_u64(TTL_ENV, DEFAULT_TTL_DAYS, 0, MAX_TTL_DAYS))
}

/// The whole cache's bound in MB: About's choice > env > 400.
pub fn max_mb() -> u64 {
    max_mb_choice().unwrap_or_else(|| env_u64(MB_ENV, DEFAULT_MAX_MB, MIN_MB, MAX_MB))
}

/// About's saved pair, for a row that has to render what is stored.
pub fn chosen_limits() -> (Option<u64>, Option<u64>) {
    (max_mb_choice(), ttl_days_choice())
}

/// Whether the deployment pinned either bound (the row says so rather than
/// presenting an env value as if the app had chosen it).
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

/// `<app-data>/artwork-cache`, created on demand.
pub fn dir(app: &crate::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?
        .join("artwork-cache");
    std::fs::create_dir_all(&dir).map_err(|e| format!("artwork cache dir: {e}"))?;
    Ok(dir)
}

/// Let `<img src="asset://…">` read cached files (idempotent; called at
/// startup and again by the command, like the recordings scope).
pub fn scope_asset(app: &crate::AppHandle, dir: &Path) {
    use tauri::Manager;
    use tauri_plugin_fs::FsExt;
    if let Err(e) = app.asset_protocol_scope().allow_directory(dir, true) {
        eprintln!("could not scope artwork cache {}: {e}", dir.display());
    }
}

// ---------------------------------------------------------------------------
// Index (url hash → file) — one directory scan per process, then memory
// ---------------------------------------------------------------------------

struct Entry {
    path: PathBuf,
    size: u64,
    /// When the bytes were fetched (file mtime), which is what the TTL ages.
    fetched: SystemTime,
}

/// One map per cache directory: the app has exactly one, but tests (and any
/// future second cache) must not stomp each other's index, which would look
/// like every file vanishing and reappearing.
type Entries = HashMap<String, Entry>;

fn index_slot() -> &'static Mutex<HashMap<PathBuf, Entries>> {
    static INDEX: OnceLock<Mutex<HashMap<PathBuf, Entries>>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Run `f` against `dir`'s entries, scanning that directory once per process.
fn with_index<T>(dir: &Path, f: impl FnOnce(&mut Entries) -> T) -> T {
    let mut slot = index_slot().lock().expect("artwork cache index poisoned");
    let entries = slot.entry(dir.to_path_buf()).or_insert_with(|| scan(dir));
    f(entries)
}

fn scan(dir: &Path) -> Entries {
    let mut entries = HashMap::new();
    if let Ok(list) = std::fs::read_dir(dir) {
        for file in list.flatten() {
            let path = file.path();
            // `<sha1>.<ext>`; a `.part` is an interrupted write.
            let name = file.file_name().to_string_lossy().to_string();
            if name.ends_with(".part") {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            let Some((hash, _)) = name.split_once('.') else {
                continue;
            };
            if hash.len() != 40 {
                continue;
            }
            let Ok(meta) = file.metadata() else {
                continue;
            };
            entries.insert(
                hash.to_string(),
                Entry {
                    path,
                    size: meta.len(),
                    fetched: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                },
            );
        }
    }
    entries
}

fn hash_of(url: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(url.trim().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn fresh_within(entry: &Entry, window: Duration) -> bool {
    entry
        .fetched
        .elapsed()
        .map(|age| age < window)
        .unwrap_or(false)
}

fn fresh(entry: &Entry) -> bool {
    fresh_within(entry, ttl())
}

/// MIME type for a cached image, from its stored extension.
pub fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn extension_for(content_type: &str) -> &'static str {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        _ => "img",
    }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/// A fresh cached copy of `url`: `(path, mime)`.
pub fn cached(dir: &Path, url: &str) -> Option<(PathBuf, &'static str)> {
    let hash = hash_of(url);
    with_index(dir, |index| {
        let entry = index.get(&hash)?;
        if !fresh(entry) || !entry.path.is_file() {
            return None;
        }
        Some((entry.path.clone(), mime_for(&entry.path)))
    })
}

/// How much the cache holds right now, for About.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub entries: usize,
    pub bytes: u64,
    /// The bound eviction enforces (`THEDOREY_ARTWORK_MAX_MB`).
    pub limit_bytes: u64,
    pub ttl_days: u64,
}

/// Current size, recomputed from the index; files removed outside the app are
/// dropped from the count instead of being reported as cached.
pub fn stats(dir: &Path) -> CacheStats {
    let (entries, bytes) = with_index(dir, |index| {
        index.retain(|_, entry| entry.path.is_file());
        (index.len(), index.values().map(|e| e.size).sum())
    });
    CacheStats {
        entries,
        bytes,
        limit_bytes: max_cache_bytes(),
        ttl_days: ttl().as_secs() / 86_400,
    }
}

/// Delete every cached file (About's Clear button). Returns the empty cache.
pub fn clear(dir: &Path) -> CacheStats {
    with_index(dir, |index| {
        for entry in index.values() {
            let _ = std::fs::remove_file(&entry.path);
        }
        index.clear();
    });
    stats(dir)
}

/// A cached copy regardless of age — served when the network fails, so a
/// stale logo beats a broken image.
pub fn any_version(dir: &Path, url: &str) -> Option<PathBuf> {
    let hash = hash_of(url);
    with_index(dir, |index| {
        let entry = index.get(&hash)?;
        entry.path.is_file().then(|| entry.path.clone())
    })
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/// The extension a body really is, from its magic bytes. A provider that
/// serves a PNG as `application/octet-stream` (bench 2026-10-28: a DISTROTV
/// channel logo) is still an image — refusing it meant the cache could never
/// store that logo, so every page load re-fetched it and got a 500. An HTML
/// error page smells like nothing, which is the part that must stay refused.
pub fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some("avif");
        }
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        return Some("bmp");
    }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some("ico");
    }
    // SVG is text, so it can only be recognised by its head.
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)])
        .trim_start()
        .to_ascii_lowercase();
    if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
        return Some("svg");
    }
    None
}

/// Store `bytes` for `url` (atomic: temp file then rename), evicting the
/// oldest entries when the cache is over its bound. Returns the file path.
pub fn store(dir: &Path, url: &str, content_type: &str, bytes: &[u8]) -> Option<PathBuf> {
    store_as(dir, url, extension_for(content_type), bytes)
}

/// `store` with the extension already decided (by content type or by sniffed
/// bytes), so a mislabelled image lands under its real type.
pub fn store_as(dir: &Path, url: &str, ext: &str, bytes: &[u8]) -> Option<PathBuf> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_FILE_BYTES {
        return None;
    }
    let hash = hash_of(url);
    let ext = ext.to_string();
    let target = dir.join(format!("{hash}.{ext}"));
    let part = dir.join(format!("{hash}.{ext}.part"));
    if let Err(e) = std::fs::write(&part, bytes) {
        eprintln!("[artwork] cache write {}: {e}", part.display());
        let _ = std::fs::remove_file(&part);
        return None;
    }
    if let Err(e) = std::fs::rename(&part, &target) {
        eprintln!("[artwork] cache rename {}: {e}", target.display());
        let _ = std::fs::remove_file(&part);
        return None;
    }
    let fetched = SystemTime::now();
    let size = bytes.len() as u64;
    with_index(dir, |index| {
        // A content-type change re-stores under a new extension; the old file
        // must not linger next to it.
        if let Some(old) = index.get(&hash) {
            if old.path != target {
                let _ = std::fs::remove_file(&old.path);
            }
        }
        index.insert(
            hash,
            Entry {
                path: target.clone(),
                size,
                fetched,
            },
        );
        evict(index);
    });
    Some(target)
}

/// Keep the cache under its bound: oldest fetch time first, down to the
/// low-water mark so the next writes do not evict again immediately.
fn evict(index: &mut Entries) {
    evict_to(index, max_cache_bytes());
}

fn evict_to(index: &mut Entries, cap: u64) {
    let total: u64 = index.values().map(|e| e.size).sum();
    if total <= cap {
        return;
    }
    let mut by_age: Vec<(String, SystemTime, u64)> = index
        .iter()
        .map(|(hash, e)| (hash.clone(), e.fetched, e.size))
        .collect();
    by_age.sort_by_key(|(_, fetched, _)| *fetched);
    let mut remaining = total;
    for (hash, _, size) in by_age {
        if remaining <= cap / 10 * 9 {
            break;
        }
        if let Some(entry) = index.remove(&hash) {
            let _ = std::fs::remove_file(&entry.path);
            remaining = remaining.saturating_sub(size);
        }
    }
}

// ---------------------------------------------------------------------------
// Fetch (desktop command)
// ---------------------------------------------------------------------------

fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new())
}

/// Fetch a batch of artwork URLs, skipping anything already cached. Returns
/// how many were actually downloaded. Used by the startup warm-up so the
/// first visit to the guide or the podcast page costs no network wait.
pub fn warm(dir: &Path, urls: &[String], limit: usize) -> usize {
    let mut fetched = 0;
    for url in urls.iter().take(limit) {
        if cached(dir, url).is_some() {
            continue;
        }
        if ensure(dir, url).is_ok() {
            fetched += 1;
        }
    }
    fetched
}

/// The local file for `url`, downloading it once when the cache is missing or
/// stale. Network failures fall back to any older copy.
pub fn ensure(dir: &Path, url: &str) -> Result<PathBuf, String> {
    let url = url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not an http(s) image URL".into());
    }
    if let Some((path, _)) = cached(dir, url) {
        return Ok(path);
    }
    let resp = match client()
        .get(url)
        // Static UA, like the LAN proxy: providers see the app, never a person.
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
            return any_version(dir, url).ok_or_else(|| format!("artwork fetch failed: {e}"));
        }
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        return any_version(dir, url).ok_or_else(|| format!("artwork fetch HTTP {status}"));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if resp.content_length().unwrap_or(0) > MAX_FILE_BYTES {
        return any_version(dir, url).ok_or_else(|| "artwork is too large".to_string());
    }
    let mut bytes = Vec::new();
    // `take(cap + 1)` stops a lying content-length from filling the disk.
    if let Err(e) = resp
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())
    {
        return any_version(dir, url).ok_or_else(|| format!("artwork read failed: {e}"));
    }
    // Trust a concrete `image/*` type; otherwise ask the bytes. An unknown
    // `image/*` subtype (stored as `.img`) is sniffed the same way.
    let ext = match extension_for(&content_type) {
        known if !known.eq("img") => known,
        _ => match sniff_image(&bytes) {
            Some(ext) => ext,
            None => {
                return any_version(dir, url)
                    .ok_or_else(|| format!("artwork URL is not an image ({content_type})"))
            }
        },
    };
    store_as(dir, url, ext, &bytes)
        .or_else(|| any_version(dir, url))
        .ok_or_else(|| "artwork could not be cached".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("thedorey-artwork-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn stores_by_url_hash_and_reports_the_real_mime() {
        let dir = temp_dir("store");
        // Distinct URLs never share a file, and the same URL always maps to the
        // same name (the cache is looked up by URL alone).
        assert_eq!(
            hash_of("https://cdn.test/logo.png"),
            hash_of(" https://cdn.test/logo.png ")
        );
        assert_ne!(
            hash_of("https://cdn.test/a.png"),
            hash_of("https://cdn.test/b.png")
        );

        let path = store(&dir, "https://cdn.test/logo.png", "image/png", b"png-bytes").unwrap();
        assert!(path.is_file());
        assert_eq!(mime_for(&path), "image/png");

        let hit = cached(&dir, "https://cdn.test/logo.png").expect("fresh hit");
        assert_eq!(hit.0, path);
        assert_eq!(hit.1, "image/png");
        // No `.part` file is left behind by an atomic write.
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .all(|f| !f.file_name().to_string_lossy().ends_with(".part")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_changed_content_type_replaces_the_old_file() {
        let dir = temp_dir("replace");
        let old = store(&dir, "https://cdn.test/x", "image/png", b"one").unwrap();
        // Same URL, now served as SVG: the jpg/svg file replaces the png.
        let new = store(&dir, "https://cdn.test/x", "image/svg+xml", b"<svg/>").unwrap();
        assert_ne!(old, new);
        assert!(!old.exists(), "the superseded file is removed");
        assert_eq!(mime_for(&new), "image/svg+xml");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_non_images_and_oversized_bodies() {
        let dir = temp_dir("refuse");
        assert!(store(
            &dir,
            "https://cdn.test/big",
            "image/png",
            &vec![0u8; (MAX_FILE_BYTES as usize) + 1]
        )
        .is_none());
        assert!(store(&dir, "https://cdn.test/empty", "image/png", b"").is_none());
        assert!(cached(&dir, "https://cdn.test/big").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_logo_served_as_octet_stream_is_cached_under_its_real_type() {
        let dir = temp_dir("sniff");
        // A PNG body behind `application/octet-stream` (bench 2026-10-28, a
        // DISTROTV channel logo): the bytes decide the type, so the cache keeps
        // it and the next page load is a disk hit instead of a re-fetch.
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(b"body");
        assert_eq!(sniff_image(&png), Some("png"));
        let path = store_as(&dir, "https://cdn.test/logo", "png", &png).unwrap();
        assert_eq!(mime_for(&path), "image/png");
        assert_eq!(
            cached(&dir, "https://cdn.test/logo").map(|(_, mime)| mime),
            Some("image/png")
        );
        // The other shapes a logo really comes in.
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(b"WEBPVP8 ");
        assert_eq!(sniff_image(&webp), Some("webp"));
        assert_eq!(sniff_image(b"<?xml version=\"1.0\"?><svg/>"), Some("svg"));
        // An HTML error page smells like nothing, whatever the host claimed.
        assert_eq!(sniff_image(b"<!doctype html><html>404</html>"), None);
        assert_eq!(sniff_image(b""), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_expired_entry_is_stale_but_still_usable_offline() {
        let dir = temp_dir("stale");
        let path = store(&dir, "https://cdn.test/old.png", "image/png", b"old").unwrap();
        // Age the entry past its TTL: a read must not call it fresh, but the
        // file stays usable when the network is gone.
        with_index(&dir, |index| {
            let hash = hash_of("https://cdn.test/old.png");
            index.get_mut(&hash).unwrap().fetched =
                SystemTime::now() - Duration::from_secs(40 * 86_400);
        });
        assert!(cached(&dir, "https://cdn.test/old.png").is_none());
        assert_eq!(
            any_version(&dir, "https://cdn.test/old.png").as_deref(),
            Some(path.as_path())
        );
        // The TTL boundary itself is pure: 31 days old is stale at 30 days.
        let entry = Entry {
            path: path.clone(),
            size: 3,
            fetched: SystemTime::now() - Duration::from_secs(31 * 86_400),
        };
        assert!(!fresh_within(&entry, Duration::from_secs(30 * 86_400)));
        assert!(fresh_within(&entry, Duration::from_secs(60 * 86_400)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stats_count_what_is_cached_and_clear_empties_it() {
        let dir = temp_dir("stats");
        store(&dir, "https://cdn.test/a.png", "image/png", &[1u8; 1000]).unwrap();
        store(&dir, "https://cdn.test/b.jpg", "image/jpeg", &[2u8; 2000]).unwrap();

        let before = stats(&dir);
        assert_eq!(before.entries, 2);
        assert_eq!(before.bytes, 3000);
        assert!(
            before.limit_bytes >= 16 * 1024 * 1024,
            "the bound is reported"
        );

        // A file deleted behind the app's back stops being counted.
        std::fs::remove_file(dir.join(format!("{}.png", hash_of("https://cdn.test/a.png"))))
            .unwrap();
        assert_eq!(stats(&dir).entries, 1);

        let cleared = clear(&dir);
        assert_eq!((cleared.entries, cleared.bytes), (0, 0));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            0,
            "files are gone"
        );
        assert!(cached(&dir, "https://cdn.test/b.jpg").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn eviction_drops_the_oldest_images_down_to_the_low_water_mark() {
        let dir = temp_dir("evict");
        let chunk = vec![7u8; 4 * 1024 * 1024];
        for name in ["a", "b", "c", "d", "e"] {
            store(
                &dir,
                &format!("https://cdn.test/{name}.png"),
                "image/png",
                &chunk,
            )
            .unwrap();
        }
        let cap = 16 * 1024 * 1024;
        assert!(
            with_index(&dir, |index| index.len()) == 5,
            "nothing evicted yet"
        );
        with_index(&dir, |index| evict_to(index, cap));

        let (files, total) = with_index(&dir, |index| {
            (index.len(), index.values().map(|e| e.size).sum::<u64>())
        });
        assert!(
            total <= cap,
            "cache kept {total} bytes over a {cap} byte cap"
        );
        // 20 MB against a 16 MB cap: two of the five 4 MB images go.
        assert_eq!(files, 3, "eviction stops at the low-water mark");
        let on_disk = std::fs::read_dir(&dir).unwrap().flatten().count();
        assert_eq!(on_disk, 3, "evicted files are deleted, not just forgotten");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
