//! Recording library retention — keep captures from filling the disk.
//!
//! Policy comes from the prefs table (both optional, missing ⇒ default,
//! "0" ⇒ unlimited):
//!   recording_retention_days — delete captures older than N days (default 30)
//!   recording_max_gb         — keep the newest captures under N GB (default 100)
//!
//! Sweeps only capture FILES (mp4/m4a/ts/mkv/aac/mp3) in the recordings
//! directory, top level + immediate subdirectories (CLI captures land in
//! `radio/`). Session work directories (names containing "-media-", e.g.
//! `live-media-…`, `radio-hd-media-…`) hold live-HLS scratch data — playlists
//! and in-progress segments, not finished captures — and are never touched,
//! as are the output files of still-running captures. Evicted files are also
//! removed from the recordings index, and rows whose file vanished another
//! way are pruned so the library stays honest.

use crate::store::Store;
use std::path::{Path, PathBuf};

pub const PREF_RETENTION_DAYS: &str = "recording_retention_days";
pub const PREF_MAX_GB: &str = "recording_max_gb";

const DEFAULT_RETENTION_DAYS: u64 = 30;
const DEFAULT_MAX_GB: u64 = 100;
const GB: u64 = 1024 * 1024 * 1024;
const CAPTURE_EXTS: [&str; 6] = ["mp4", "m4a", "ts", "mkv", "aac", "mp3"];
/// Session work dirs ("live-media-…", "radio-hd-media-…") hold live-HLS
/// scratch data, never finished captures.
const WORK_DIR_MARKER: &str = "-media-";

// ------------------------------------------------------------------
// Policy
// ------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RetentionPolicy {
    /// Delete captures modified longer ago than this. None = unlimited.
    pub max_age_ms: Option<i64>,
    /// Keep the newest captures until the total fits this budget.
    /// None = unlimited.
    pub max_total_bytes: Option<u64>,
}

impl RetentionPolicy {
    pub fn from_prefs(store: &Store) -> RetentionPolicy {
        let days = pref_u64(store, PREF_RETENTION_DAYS);
        let gb = pref_u64(store, PREF_MAX_GB);
        RetentionPolicy {
            max_age_ms: match days.unwrap_or(DEFAULT_RETENTION_DAYS) {
                0 => None,
                d => Some((d as i64) * 24 * 3600 * 1000),
            },
            max_total_bytes: match gb.unwrap_or(DEFAULT_MAX_GB) {
                0 => None,
                g => Some(g.saturating_mul(GB)),
            },
        }
    }
}

fn pref_u64(store: &Store, key: &str) -> Option<u64> {
    store
        .pref_get(key)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

// ------------------------------------------------------------------
// Planning (pure — unit tested)
// ------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct CaptureFile {
    pub path: PathBuf,
    pub size_bytes: u64,
    pub modified_ms: i64,
}

/// Files to delete under the policy, oldest first. Age evictions come first
/// (anything past the cutoff), then size evictions (oldest surviving captures
/// until the total fits the budget).
pub fn plan_deletions(
    mut files: Vec<CaptureFile>,
    policy: RetentionPolicy,
    now_ms: i64,
) -> Vec<PathBuf> {
    files.sort_by_key(|f| f.modified_ms);
    let mut doomed: Vec<PathBuf> = Vec::new();
    let mut freed: u64 = 0;

    for f in &files {
        if let Some(age) = policy.max_age_ms {
            if now_ms - f.modified_ms > age {
                doomed.push(f.path.clone());
                freed += f.size_bytes;
            }
        }
    }

    if let Some(cap) = policy.max_total_bytes {
        let total: u64 = files.iter().map(|f| f.size_bytes).sum();
        for f in &files {
            if total - freed <= cap {
                break;
            }
            if doomed.contains(&f.path) {
                continue;
            }
            doomed.push(f.path.clone());
            freed += f.size_bytes;
        }
    }

    doomed
}

// ------------------------------------------------------------------
// Scanning
// ------------------------------------------------------------------

/// Capture files in `dir`: top level plus one subdirectory level, skipping
/// dotfiles, non-capture extensions, and session work directories.
pub fn scan_captures(dir: &Path) -> Vec<CaptureFile> {
    let mut out = Vec::new();
    let Ok(top) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in top.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if ft.is_dir() {
            if name.contains(WORK_DIR_MARKER) {
                continue;
            }
            if let Ok(sub) = std::fs::read_dir(&path) {
                for e in sub.flatten() {
                    push_if_capture(e.path(), &mut out);
                }
            }
        } else {
            push_if_capture(path, &mut out);
        }
    }
    out
}

fn push_if_capture(path: PathBuf, out: &mut Vec<CaptureFile>) {
    let Ok(meta) = std::fs::metadata(&path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.starts_with('.') {
        return;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    let Some(ext) = ext else { return };
    if !CAPTURE_EXTS.contains(&ext.as_str()) {
        return;
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    out.push(CaptureFile {
        path,
        size_bytes: meta.len(),
        modified_ms,
    });
}

// ------------------------------------------------------------------
// Sweep
// ------------------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SweepReport {
    pub deleted: usize,
    pub freed_bytes: u64,
    pub pruned_rows: usize,
}

/// One retention pass over `dir`. `active` holds the output paths of
/// running captures and is never deleted. Also prunes index rows whose
/// file has already vanished (CLI cleanups, manual deletes).
pub fn sweep(
    store: &Store,
    dir: &Path,
    active: &[PathBuf],
    now_ms: i64,
) -> Result<SweepReport, String> {
    let policy = RetentionPolicy::from_prefs(store);
    let files: Vec<CaptureFile> = scan_captures(dir)
        .into_iter()
        .filter(|f| !active.contains(&f.path))
        .collect();

    let mut report = SweepReport::default();
    for path in plan_deletions(files, policy, now_ms) {
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        match std::fs::remove_file(&path) {
            Ok(()) => {
                report.deleted += 1;
                report.freed_bytes += size;
                let _ = store.recordings_delete(&path.to_string_lossy());
                println!("[retention] deleted {} ({size} bytes)", path.display());
            }
            Err(e) => println!("[retention] failed to delete {}: {e}", path.display()),
        }
    }

    if let Ok(rows) = store.recordings_list(200) {
        for r in rows {
            if !Path::new(&r.file_path).exists() {
                let _ = store.recordings_delete(&r.file_path);
                report.pruned_rows += 1;
            }
        }
    }

    Ok(report)
}

/// Background sweeper: first pass ~2 min after startup (letting sessions
/// settle), then every 6 h. Best-effort — never panics the app.
pub fn spawn_background_sweeper(store: std::sync::Arc<Store>, dir: PathBuf) {
    let spawned = std::thread::Builder::new()
        .name("retention".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(120));
            let active = crate::media::sessions().active_output_paths();
            match sweep(&store, &dir, &active, crate::store::now_ms()) {
                Ok(r) if r.deleted > 0 || r.pruned_rows > 0 => println!(
                    "[retention] sweep: {} deleted, {} index rows pruned, {} bytes freed",
                    r.deleted, r.pruned_rows, r.freed_bytes
                ),
                Ok(_) => {}
                Err(e) => println!("[retention] sweep failed: {e}"),
            }
            std::thread::sleep(std::time::Duration::from_secs(6 * 3600));
        });
    if let Err(e) = spawned {
        println!("[retention] background sweeper unavailable: {e}");
    }
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("thedorey-retention-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Create a capture file with a given (logical) size. `set_len` is sparse on
    /// Unix (ext4/APFS), so the GB-scale sizes in the tests below cost nothing
    /// there — but NTFS ALLOCATES, so on Windows a 50 GB file simply fails with
    /// ERROR_DISK_FULL (112) and the 10 GB ones really consume disk. Hence the
    /// `#[cfg(unix)]` gate on the tests that use those sizes.
    fn make_file(dir: &Path, name: &str, size: u64) -> PathBuf {
        let p = dir.join(name);
        let f = std::fs::File::create(&p).unwrap();
        f.set_len(size).unwrap();
        p
    }

    /// Backdate a file's mtime by `days`.
    fn backdate(path: &Path, days: u64) {
        let f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        let mtime = UNIX_EPOCH
            + Duration::from_secs(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_secs()
                    .saturating_sub(days * 24 * 3600),
            );
        f.set_times(std::fs::FileTimes::new().set_modified(mtime))
            .unwrap();
    }

    fn cap(path: &Path) -> CaptureFile {
        scan_captures(path.parent().unwrap())
            .into_iter()
            .find(|f| f.path == path)
            .unwrap_or_else(|| panic!("{} not scanned", path.display()))
    }

    #[test]
    fn plan_deletes_only_files_past_the_age_cutoff() {
        let dir = temp_dir("age");
        let old = make_file(&dir, "old.mp4", 100);
        let new = make_file(&dir, "new.mp4", 100);
        let now = crate::store::now_ms();
        let policy = RetentionPolicy {
            max_age_ms: Some(30 * 24 * 3600 * 1000),
            max_total_bytes: None,
        };
        let doomed = plan_deletions(vec![cap(&old), cap(&new)], policy, now);
        // Both files are fresh (no backdating) — nothing is evicted.
        assert!(doomed.is_empty(), "fresh files must survive: {doomed:?}");

        // Backdate one past the cutoff and re-plan.
        backdate(&old, 40);
        let doomed = plan_deletions(vec![cap(&old), cap(&new)], policy, now);
        assert_eq!(doomed, vec![old.clone()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn plan_enforces_total_budget_oldest_first() {
        let dir = temp_dir("budget");
        let a = make_file(&dir, "a.mp4", 10 * GB);
        let b = make_file(&dir, "b.mp4", 10 * GB);
        let c = make_file(&dir, "c.mp4", 10 * GB);
        // Distinct mtimes: a oldest, c newest.
        backdate(&a, 3);
        backdate(&b, 2);
        backdate(&c, 1);
        let policy = RetentionPolicy {
            max_age_ms: None,
            max_total_bytes: Some(15 * GB),
        };
        let doomed = plan_deletions(vec![cap(&a), cap(&b), cap(&c)], policy, 0);
        assert_eq!(doomed, vec![a.clone(), b.clone()], "oldest-first eviction");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn plan_without_limits_deletes_nothing() {
        let dir = temp_dir("nolimit");
        let a = make_file(&dir, "a.mp4", 50 * GB);
        let policy = RetentionPolicy::default();
        let doomed = plan_deletions(vec![cap(&a)], policy, 0);
        assert!(doomed.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_skips_work_dirs_dots_and_non_captures() {
        let dir = temp_dir("scan");
        make_file(&dir, "show.mp4", 10);
        std::fs::create_dir_all(dir.join("radio")).unwrap();
        make_file(&dir, "radio/clip.m4a", 10);
        std::fs::create_dir_all(dir.join("live-media-123-1")).unwrap();
        make_file(&dir, "live-media-123-1/seg0.ts", 10);
        std::fs::create_dir_all(dir.join("radio-hd-media-456-2")).unwrap();
        make_file(&dir, "radio-hd-media-456-2/seg1.ts", 10);
        make_file(&dir, ".hidden.mp4", 10);
        make_file(&dir, "notes.txt", 10);

        let found = scan_captures(&dir);
        let names: Vec<String> = found
            .iter()
            .map(|f| f.path.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 2, "only real captures: {names:?}");
        assert!(names.contains(&"show.mp4".to_string()));
        assert!(names.contains(&"clip.m4a".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn sweep_evicts_runs_and_keeps_the_index_honest() {
        let dir = temp_dir("sweep");
        let store_path = dir.join("store.sqlite");
        let store = std::sync::Arc::new(Store::open(&store_path).expect("open store"));

        let old = make_file(&dir, "old.mp4", 10 * GB);
        let fresh = make_file(&dir, "fresh.mp4", 10 * GB);
        backdate(&old, 40);
        for p in [&old, &fresh] {
            store
                .recordings_upsert(
                    &p.to_string_lossy(),
                    "iptv",
                    Some("Show"),
                    Some("CH"),
                    "2026-01-01T00:00:00Z",
                    60,
                    10 * GB as i64,
                    "mp4",
                )
                .unwrap();
        }

        // Default policy: 30 days age, 100 GB total → the 40-day-old file
        // goes, the fresh one stays.
        let active: Vec<PathBuf> = vec![];
        let report = sweep(&store, &dir, &active, crate::store::now_ms()).unwrap();
        assert_eq!(report.deleted, 1, "report: {report:?}");
        assert_eq!(report.freed_bytes, 10 * GB);
        assert!(!old.exists(), "old capture must be gone");
        assert!(fresh.exists(), "fresh capture must survive");
        let rows = store.recordings_list(200).unwrap();
        assert_eq!(rows.len(), 1, "index row for the deleted file pruned");
        assert_eq!(rows[0].file_path, fresh.to_string_lossy());

        // A running capture's output is protected even under a tight budget.
        store.pref_set(PREF_MAX_GB, "15").unwrap(); // 15 GB cap, 20 GB on disk
        let report = sweep(&store, &dir, &[fresh.clone()], crate::store::now_ms()).unwrap();
        assert_eq!(report.deleted, 0, "active capture must be protected");
        assert!(fresh.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefs_zero_means_unlimited() {
        let dir = temp_dir("prefs");
        let store = Store::open(&dir.join("store.sqlite")).unwrap();
        store.pref_set(PREF_RETENTION_DAYS, "0").unwrap();
        store.pref_set(PREF_MAX_GB, "0").unwrap();
        let policy = RetentionPolicy::from_prefs(&store);
        assert_eq!(policy, RetentionPolicy::default(), "both unlimited");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
