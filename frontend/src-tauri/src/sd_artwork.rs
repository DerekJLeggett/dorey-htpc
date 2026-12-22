//! Show artwork for the Coming up grid, fetched in-app from Schedules Direct.
//!
//! The grid's posters come from the sidecar tree `~/.xmltv/SD-artwork/<id>/`
//! (`index.json` + image bytes). That tree used to be filled by the external
//! `scripts/sd-fetch-artwork.py` cron, but the guide capture itself moved into
//! the app (`sd_client.rs`), and no cron runs on the media box any more — so
//! the tree stayed empty and the grid showed fallback glyphs. This worker runs
//! on the same in-app schedule as the grab: when the Coming up window is built
//! and no pass has run for a day, it asks SD for one poster per programme in
//! that window, nearest airing first, and writes the same sidecar format the
//! reader (`sd_epg::sd_epg_program_detail`) already consumes.
//!
//! Scope is the built window (`upcoming_guide::artwork_program_ids`), not the
//! whole capture: a month of streaming lineups holds ~200k programmes, while
//! the grid shows ~2 000 distinct programme ids. Each run is resumable —
//! programmes with an `index.json` already on disk are skipped — and stops
//! when SD answers its daily image limit (`MAX_IMAGE_DOWNLOADS`, code 5002),
//! recording that in `.status.json` so the page can say what happened.

use crate::sd_client::{
    api_call, http_client, open_db, series_program_id, session_token, REST_URL,
};
use crate::sd_epg::{default_artwork_dir, is_image_bytes};
use reqwest::blocking::Client;
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Let the guide warmer build the window and the launch grab settle first.
const START_DELAY_SECS: u64 = 60;
/// How often the worker checks whether a pass is due.
const CHECK_SECS: u64 = 5 * 60;
/// Programme ids per `/metadata/programs` request (SD accepts up to 500).
const METADATA_BATCH: usize = 100;
const METADATA_PAUSE_MS: u64 = 300;
const IMAGE_PAUSE_MS: u64 = 120;
/// A hard ceiling per pass, even when SD's counter allows more: the worker
/// shares the account with the guide grab and the rest of the app.
const MAX_IMAGES_PER_RUN: usize = 3000;
/// A completed pass is repeated after a day; a failed or limited one sooner.
const DONE_WAIT_SECS: i64 = 24 * 3_600;
const RETRY_WAIT_SECS: i64 = 6 * 3_600;
const RUNNING_STALE_SECS: i64 = 30 * 60;

const STATUS_FILE: &str = ".status.json";

static RUNNING: AtomicBool = AtomicBool::new(false);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// True when the sidecar has no pass, or the last pass is old enough to run
/// again. A `running` record left by a killed process goes stale after 30 min;
/// a `done` pass that covered fewer programmes than the built window needs
/// (e.g. a small manual/script pass) runs again at once.
fn artwork_due(root: &Path, now: i64, wanted_programs: usize) -> bool {
    let Ok(text) = std::fs::read_to_string(root.join(STATUS_FILE)) else {
        return true;
    };
    let Ok(record) = serde_json::from_str::<Json>(&text) else {
        return true;
    };
    let at = record.get("atMs").and_then(|v| v.as_i64()).unwrap_or(0);
    let state = record.get("state").and_then(|v| v.as_str()).unwrap_or("");
    let covered = record.get("programs").and_then(|v| v.as_i64()).unwrap_or(0);
    let age_secs = now.saturating_sub(at) / 1000;
    match state {
        "running" => age_secs >= RUNNING_STALE_SECS,
        "aborted" => age_secs >= RETRY_WAIT_SECS,
        "done" => {
            age_secs >= DONE_WAIT_SECS
                || (wanted_programs > 0 && covered < wanted_programs as i64)
        }
        _ => age_secs >= RETRY_WAIT_SECS,
    }
}

fn write_status(root: &Path, state: &str, images: i64, programs: i64, reason: Option<&str>) {
    let _ = std::fs::create_dir_all(root);
    let body = json!({
        "atMs": now_ms(),
        "state": state,
        "images": images,
        "programs": programs,
        "reason": reason,
    });
    if let Ok(text) = serde_json::to_string_pretty(&body) {
        let _ = write_atomic(&root.join(STATUS_FILE), &text);
    }
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let part = path.with_extension("part");
    std::fs::write(&part, text).map_err(|e| format!("write {}: {e}", part.display()))?;
    if std::fs::rename(&part, path).is_err() {
        // Windows will not rename over an existing file.
        let _ = std::fs::remove_file(path);
        if std::fs::rename(&part, path).is_err() {
            let _ = std::fs::remove_file(&part);
            return Err(format!("rename {}", path.display()));
        }
    }
    Ok(())
}

/// A programme already has a poster on disk: its `index.json` names at least
/// one file that exists.
fn has_cached_poster(root: &Path, program_id: &str) -> bool {
    let dir = root.join(program_id);
    let Ok(raw) = std::fs::read_to_string(dir.join("index.json")) else {
        return false;
    };
    let Ok(rows) = serde_json::from_str::<Json>(&raw) else {
        return false;
    };
    let Some(items) = rows.as_array() else {
        return false;
    };
    items.iter().any(|item| {
        item.get("file")
            .and_then(|f| f.as_str())
            .map(|f| !f.is_empty() && dir.join(f).is_file())
            .unwrap_or(false)
    })
}

/// The file name for an image URI: SD URIs end in a content-named file, and
/// the sidecar reader decides the mime type from its extension.
fn image_file_name(uri: &str) -> String {
    let tail = uri
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("");
    let cleaned: String = tail
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "poster.jpg".into()
    } else {
        cleaned
    }
}

/// How good an image is as the grid's poster: a poster category beats a 2:3
/// image beats anything else, then `primary`/iconic, then size. Mirrors the
/// reader's `pickPoster` preference so the one saved is the one shown.
fn poster_score(image: &Json) -> i64 {
    let category = image
        .get("category")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let aspect = image
        .get("aspect")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace(' ', "");
    let mut score = 0i64;
    if category.contains("poster") {
        score += 10_000;
    }
    if aspect.contains("2x3") {
        score += 1_000;
    }
    let primary = image
        .get("primary")
        .map(|v| v.as_bool().unwrap_or_else(|| v.as_str() == Some("true")))
        .unwrap_or(false);
    if primary {
        score += 200;
    }
    if category.contains("iconic") {
        score += 100;
    }
    if category.contains("banner") {
        score += 20;
    }
    let w = image
        .get("width")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .max(0);
    let h = image
        .get("height")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .max(0);
    score + w.min(h).min(2_000)
}

fn select_poster(images: &[Json]) -> Option<&Json> {
    images
        .iter()
        .filter(|img| {
            img.get("uri")
                .and_then(|u| u.as_str())
                .map(|u| !u.trim().is_empty())
                .unwrap_or(false)
        })
        .max_by_key(|img| poster_score(img))
}

/// `POST /metadata/programs/` → programme id → image elements.
fn metadata_indexes(
    http: &Client,
    token: &str,
    ids: &[String],
) -> Result<HashMap<String, Vec<Json>>, String> {
    let body: Vec<Json> = ids.iter().map(|id| json!(id)).collect();
    let reply = api_call(
        http,
        token,
        reqwest::Method::POST,
        &format!("{REST_URL}/metadata/programs/"),
        Some(Json::Array(body)),
    )?;
    let mut out = HashMap::new();
    if let Some(items) = reply.as_array() {
        for item in items {
            let Some(pid) = item.get("programID").and_then(|v| v.as_str()) else {
                continue;
            };
            if let Some(data) = item.get("data").and_then(|v| v.as_array()) {
                out.insert(pid.to_string(), data.clone());
            }
        }
    }
    Ok(out)
}

enum ImageFetch {
    /// SD's daily image counter is spent — stop the whole pass.
    Limit(String),
    /// One image failed; keep going with the next programme.
    Failed(String),
}

/// SD answers an exhausted image counter with a JSON envelope, sometimes with
/// HTTP 200 instead of an image.
fn image_limit_reason(body: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(body).ok()?.trim();
    if !text.starts_with('{') {
        return None;
    }
    let parsed: Json = serde_json::from_str(text).ok()?;
    let code = parsed.get("code").and_then(|c| c.as_i64());
    let response = parsed.get("response").and_then(|r| r.as_str()).unwrap_or("");
    if code != Some(5002) && response != "MAX_IMAGE_DOWNLOADS" {
        return None;
    }
    let message = parsed
        .get("message")
        .and_then(|m| m.as_str())
        .filter(|m| !m.trim().is_empty())
        .unwrap_or("Maximum image downloads reached.");
    Some(message.to_string())
}

fn fetch_image(http: &Client, token: &str, uri: &str) -> Result<Vec<u8>, ImageFetch> {
    let url = format!("{REST_URL}/image/{}", uri.trim_start_matches('/'));
    let resp = http
        .get(&url)
        .header("Token", token)
        .send()
        .map_err(|e| ImageFetch::Failed(format!("SD image {uri}: {e}")))?;
    let code = resp.status().as_u16();
    let bytes = resp
        .bytes()
        .map_err(|e| ImageFetch::Failed(format!("SD image read {uri}: {e}")))?
        .to_vec();
    if code == 200 && is_image_bytes(&bytes) {
        return Ok(bytes);
    }
    if let Some(reason) = image_limit_reason(&bytes) {
        return Err(ImageFetch::Limit(reason));
    }
    Err(ImageFetch::Failed(format!("SD image {uri}: HTTP {code}")))
}

fn save_poster(
    root: &Path,
    program_id: &str,
    image: &Json,
    bytes: &[u8],
) -> Result<(), String> {
    let dir = root.join(program_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("artwork dir {}: {e}", dir.display()))?;
    let file = image_file_name(image.get("uri").and_then(|u| u.as_str()).unwrap_or(""));
    std::fs::write(dir.join(&file), bytes).map_err(|e| format!("artwork write {file}: {e}"))?;
    let row = json!({
        "file": file,
        "aspect": image.get("aspect").cloned().unwrap_or(Json::Null),
        "width": image.get("width").cloned().unwrap_or(Json::Null),
        "height": image.get("height").cloned().unwrap_or(Json::Null),
        "category": image.get("category").cloned().unwrap_or(Json::Null),
        "tier": image.get("tier").cloned().unwrap_or(Json::Null),
    });
    let body = serde_json::to_string_pretty(&vec![row]).map_err(|e| e.to_string())?;
    write_atomic(&dir.join("index.json"), &body)
}

/// One pass over the built window's programme ids.
fn fetch_pending(root: &Path) -> Result<(), String> {
    let ids = crate::upcoming_guide::artwork_program_ids();
    if ids.is_empty() {
        return Ok(());
    }
    let total = ids.len() as i64;
    let pending: Vec<String> = ids
        .into_iter()
        .filter(|id| !has_cached_poster(root, id))
        .collect();
    if pending.is_empty() {
        write_status(root, "done", 0, total, None);
        return Ok(());
    }
    let db = crate::sd_epg::default_db_path();
    if !db.exists() {
        return Ok(());
    }
    if !root.is_dir() {
        std::fs::create_dir_all(root)
            .map_err(|e| format!("artwork root {}: {e}", root.display()))?;
    }
    write_status(root, "running", 0, total, None);

    let con = open_db(&db)?;
    let http = http_client();
    let token = session_token(&con, &http)?;
    let mut images = 0i64;

    let outcome: Result<(), String> = (|| {
        let mut at = 0usize;
        while at < pending.len() {
            if images as usize >= MAX_IMAGES_PER_RUN {
                write_status(
                    root,
                    "aborted",
                    images,
                    total,
                    Some("Maximum image downloads reached."),
                );
                return Ok(());
            }
            let chunk = &pending[at..(at + METADATA_BATCH).min(pending.len())];
            at += chunk.len();
            // Each programme plus the series fallback an episode maps to.
            let mut query: Vec<String> = Vec::with_capacity(chunk.len() * 2);
            for id in chunk {
                query.push(id.clone());
                if let Some(series) = series_program_id(id) {
                    query.push(series);
                }
            }
            query.sort();
            query.dedup();
            let indexes = metadata_indexes(&http, &token, &query)?;
            for id in chunk {
                if has_cached_poster(root, id) {
                    continue;
                }
                let mut images_for: &[Json] = indexes
                    .get(id)
                    .map(|rows| rows.as_slice())
                    .unwrap_or(&[]);
                if images_for.is_empty() {
                    if let Some(series) = series_program_id(id) {
                        if let Some(rows) = indexes.get(&series) {
                            images_for = rows.as_slice();
                        }
                    }
                }
                let Some(image) = select_poster(images_for) else {
                    continue;
                };
                let uri = image
                    .get("uri")
                    .and_then(|u| u.as_str())
                    .unwrap_or("");
                match fetch_image(&http, &token, uri) {
                    Ok(bytes) => {
                        match save_poster(root, id, image, &bytes) {
                            Ok(()) => images += 1,
                            Err(e) => eprintln!("[artwork] {id}: {e}"),
                        }
                        std::thread::sleep(Duration::from_millis(IMAGE_PAUSE_MS));
                    }
                    Err(ImageFetch::Limit(reason)) => {
                        write_status(root, "aborted", images, total, Some(&reason));
                        return Ok(());
                    }
                    Err(ImageFetch::Failed(e)) => eprintln!("[artwork] {e}"),
                }
            }
            std::thread::sleep(Duration::from_millis(METADATA_PAUSE_MS));
        }
        write_status(root, "done", images, total, None);
        eprintln!(
            "[artwork] fetched {images} poster(s) for {total} programme(s) in the guide window"
        );
        Ok(())
    })();

    if let Err(e) = &outcome {
        eprintln!("[artwork] pass failed: {e}");
        write_status(root, "error", images, total, Some(e));
    }
    outcome
}

fn run_once(root: &Path) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = fetch_pending(root);
    RUNNING.store(false, Ordering::SeqCst);
}

/// Launch catch-up plus a check every few minutes: a pass runs when the guide
/// capture is linked and no pass has finished in the last day (or the last one
/// stopped at SD's daily image limit and enough time has passed to resume).
/// `THEDOREY_SD_ARTWORK=0` disables the worker.
pub fn spawn_scheduler() {
    if std::env::var("THEDOREY_SD_ARTWORK").as_deref() == Ok("0") {
        return;
    }
    let root = default_artwork_dir();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(START_DELAY_SECS));
        loop {
            let db = crate::sd_epg::default_db_path();
            let wanted = crate::upcoming_guide::artwork_program_ids().len();
            if db.exists()
                && crate::sd_client::linked(&db).unwrap_or(false)
                && artwork_due(&root, now_ms(), wanted)
            {
                run_once(&root);
            }
            std::thread::sleep(Duration::from_secs(CHECK_SECS));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_poster_choice_prefers_poster_then_portrait_then_size() {
        let images = vec![
            json!({"uri": "u/banner.jpg", "category": "Banner", "aspect": "16x9", "width": 1920, "height": 1080}),
            json!({"uri": "u/portrait.jpg", "category": "Scene", "aspect": "2x3", "width": 600, "height": 900}),
            json!({"uri": "u/poster.jpg", "category": "Poster Art", "aspect": "2x3", "width": 400, "height": 600}),
            json!({"uri": "", "category": "Poster", "aspect": "2x3"}),
        ];
        let picked = select_poster(&images).expect("a poster is chosen");
        assert_eq!(picked["uri"], "u/poster.jpg");
        // Without a poster category the portrait image wins, then the largest.
        let without = vec![
            json!({"uri": "u/banner.jpg", "category": "Banner", "aspect": "16x9", "width": 1920, "height": 1080}),
            json!({"uri": "u/portrait.jpg", "category": "Scene", "aspect": "2x3", "width": 600, "height": 900}),
        ];
        assert_eq!(select_poster(&without).unwrap()["uri"], "u/portrait.jpg");
        let two = vec![
            json!({"uri": "u/small.jpg", "width": 300, "height": 300}),
            json!({"uri": "u/big.jpg", "width": 900, "height": 900}),
        ];
        assert_eq!(select_poster(&two).unwrap()["uri"], "u/big.jpg");
    }

    #[test]
    fn image_file_names_are_flat_and_safe() {
        assert_eq!(image_file_name("https://example/x/abc123.jpg"), "abc123.jpg");
        assert_eq!(image_file_name("abc123.jpg?token=x"), "abc123.jpg");
        assert_eq!(image_file_name("../../evil.jpg"), "evil.jpg");
        assert_eq!(image_file_name(""), "poster.jpg");
        assert_eq!(image_file_name(".."), "poster.jpg");
    }

    #[test]
    fn the_daily_limit_envelope_is_recognised_and_other_bytes_are_not() {
        assert!(image_limit_reason(
            br#"{"response":"MAX_IMAGE_DOWNLOADS","code":5002,"message":"Maximum image downloads reached."}"#
        )
        .is_some());
        assert!(image_limit_reason(b"\xff\xd8\xff\xe0real jpeg bytes").is_none());
        assert!(image_limit_reason(br#"{"code":4005,"message":"disabled"}"#).is_none());
    }

    #[test]
    fn a_pass_is_due_after_a_day_and_sooner_after_a_limit_stop() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-artwork-due-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let now = 1_800_000_000_000i64;
        // No record: due.
        assert!(artwork_due(&dir, now, 10));
        std::fs::create_dir_all(&dir).unwrap();
        // A finished pass holds for a day while it covered the window.
        std::fs::write(
            dir.join(STATUS_FILE),
            format!(r#"{{"atMs": {now},"state":"done","images":1,"programs":10}}"#),
        )
        .unwrap();
        assert!(!artwork_due(&dir, now + DONE_WAIT_SECS * 1000 - 1, 10));
        assert!(artwork_due(&dir, now + DONE_WAIT_SECS * 1000, 10));
        // A pass that covered fewer programmes than the window needs runs again.
        assert!(artwork_due(&dir, now + 1_000, 11));
        // An aborted pass retries after the shorter wait.
        std::fs::write(
            dir.join(STATUS_FILE),
            format!(
                r#"{{"atMs": {now},"state":"aborted","images":1,"programs":10,"reason":"limit"}}"#
            ),
        )
        .unwrap();
        assert!(!artwork_due(&dir, now + RETRY_WAIT_SECS * 1000 - 1, 10));
        assert!(artwork_due(&dir, now + RETRY_WAIT_SECS * 1000, 10));
        // A `running` record left by a killed process goes stale in 30 min.
        std::fs::write(
            dir.join(STATUS_FILE),
            format!(r#"{{"atMs": {now},"state":"running","programs":10}}"#),
        )
        .unwrap();
        assert!(!artwork_due(&dir, now + 1_000, 10));
        assert!(artwork_due(&dir, now + RUNNING_STALE_SECS * 1000, 10));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
