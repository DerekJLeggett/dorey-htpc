//! THE PHOTO A LISTING CHOSE, on this machine.
//!
//! A used-car listing carries one picture — usually the front three-quarter
//! — and it is the only evidence the app has that is not a number the seller
//! typed. Keeping it locally is what makes the rest possible: the model can be
//! asked what it actually sees (`car_vision`), the page can draw the car it is
//! describing, and neither needs the dealer's CDN to be up.
//!
//! Two rules, both about trust:
//!
//! * **Only an https URL is followed**, and only a body that IS an image is
//!   kept — the magic bytes are checked, not the Content-Type. A CDN that
//!   answers 200 with an HTML error page must not become `<VIN>.jpg`, because
//!   the vision turn would then describe a web page.
//! * **The URL comes from the listing**, so nothing here is an address the app
//!   made up; the file name is the VIN (checked, upper-cased), so a payload
//!   cannot steer a write out of the cache directory.
//!
//! Photos cost no lookup anywhere: Auto.dev already returned the URL in the
//! search that stored the car.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::car_shopper::CarListing;

const TIMEOUT: Duration = Duration::from_secs(30);
/// A listing photo is a few hundred KB. This is the ceiling for keeping one at
/// all, so a mislabelled video or a full-resolution original is skipped rather
/// than filling the disk for a thumbnail the page will not draw at that size.
const MAX_BYTES: usize = 12 * 1024 * 1024;
const UA: &str = "Mozilla/5.0 (X11, Linux) thedorey";

/// One car's picture, as this machine holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarPhoto {
    pub vin: String,
    /// Which of the seller's pictures this is (0 is the one the listing chose).
    /// `default` because a record written before a car could have more than one
    /// has no index, and the primary picture is index 0.
    #[serde(default)]
    pub index: u32,
    pub url: String,
    pub fetched_ms: i64,
    pub bytes: usize,
    pub mime: String,
    /// The file on disk, when the body really was an image.
    pub file: Option<String>,
    /// One sentence either way — the picture is kept, or why it is not.
    pub note: Option<String>,
}

/// The image type a body really is, from its magic bytes. `None` is "this is
/// not an image", which is the only safe reading of an unknown body.
pub fn sniff(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(("image/png", "png"));
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(("image/gif", "gif"));
    }
    None
}

/// A VIN becomes a file name here, so it is checked and nothing else survives.
fn vin_slug(vin: &str) -> Result<String, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a listing photo needs the car's 17-character VIN".into());
    }
    Ok(vin)
}

pub fn dir(app_data: &Path) -> PathBuf {
    app_data.join("car-photos")
}

/// How many of a listing's pictures are kept. A dealer gallery is a dozen
/// shots of the same car; six is enough to show both sides, the interior and
/// the dash, and each one is another image a vision turn has to carry.
pub const MAX_IMAGES: usize = 6;

fn images_path(app_data: &Path, vin: &str) -> PathBuf {
    dir(app_data).join(format!("{vin}.images.json"))
}

/// Every picture this machine holds for a car, primary first. A car with only
/// the older single record answers that one refusal-and-all, so a page and the
/// vision turn read one list.
pub fn stored_all(app_data: &Path, vin: &str) -> Vec<CarPhoto> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return Vec::new();
    }
    let mut list: Vec<CarPhoto> = std::fs::read(images_path(app_data, &vin))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<CarPhoto>>(&bytes).ok())
        .unwrap_or_default();
    if list.is_empty() {
        if let Some(one) = stored(app_data, &vin) {
            list.push(one);
        }
    }
    list.retain(|row| row.file.is_some());
    list.sort_by_key(|row| row.index);
    list
}

/// The bytes of every kept picture, base64, primary first — what a vision turn
/// carries when a car has a whole gallery.
pub fn data_all(app_data: &Path, vin: &str) -> Vec<String> {
    use base64::Engine as _;
    stored_all(app_data, vin)
        .into_iter()
        .filter_map(|row| row.file)
        .filter_map(|file| std::fs::read(file).ok())
        .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
        .collect()
}

// ---------------------------------------------------------------------------
//
// KEEP EVERY PICTURE, with no model turn at all.
//
// A watch pass keeps a slice per pass (`AUTO_PHOTOS`) and the vision drain
// keeps AND reads each one, which spends a model turn per car — minutes on a
// CPU box, for a question the page may not be asking yet. This is the third
// thing: walk every stored car whose listing names a picture and which holds no
// copy, fetch it, move on. It is bandwidth only (the URL came back with the
// search that stored the car, so it spends no lookup), so a whole column fills
// as fast as the dealers' CDNs answer.

/// What a picture sweep is doing, and what the page draws while it does.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub running: bool,
    pub done: u32,
    pub total: u32,
    /// How many of `done` were really kept. A dealer that refuses is counted as
    /// done and not as kept: it was asked once, and the record says why.
    pub kept: u32,
    pub at_ms: i64,
    /// The car being fetched, so a slow CDN still shows movement.
    pub title: Option<String>,
}

static SWEEP: Mutex<Progress> = Mutex::new(Progress {
    running: false,
    done: 0,
    total: 0,
    kept: 0,
    at_ms: 0,
    title: None,
});

fn set_progress(change: impl FnOnce(&mut Progress)) -> Progress {
    let mut guard = SWEEP.lock().unwrap_or_else(|error| error.into_inner());
    change(&mut guard);
    guard.clone()
}

/// What this machine is doing right now, at no cost.
pub fn progress() -> Progress {
    SWEEP
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

/// Start a sweep's bookkeeping. `running` is false for a list with nothing
/// left, which is a real answer ("every picture is here") and not a failure.
pub fn begin(total: u32) -> Progress {
    set_progress(|slot| {
        *slot = Progress {
            running: total > 0,
            done: 0,
            total,
            kept: 0,
            at_ms: crate::store::now_ms(),
            title: None,
        }
    })
}

/// Mark a sweep over, keeping the counts it reached: a page that polls once
/// more must see how many were kept, not a reset.
pub fn stop() -> Progress {
    set_progress(|slot| {
        slot.running = false;
        slot.title = None;
        slot.at_ms = crate::store::now_ms();
    })
}

/// A car a sweep would touch: its listing names a picture and no copy is kept.
/// A refusal is a record with no file, so it is asked ONCE rather than on every
/// press — the same rule the pass applies.
pub fn needs_picture(app_data: &Path, listing: &CarListing) -> bool {
    listing.photo_url.is_some()
        && stored(app_data, &listing.vin)
            .and_then(|shot| shot.file)
            .is_none()
}

/// Every stored car whose picture is not on this machine, one entry per VIN.
///
/// The whole stored list is read, not one watch: a car a shallow pass no longer
/// reaches is still a row somebody can see, and a picture costs nothing to keep.
/// A shell older than the sweeper's own columns simply answers fewer rows.
pub fn missing(
    store: &crate::store::Store,
    app_data: &Path,
) -> Result<Vec<CarListing>, String> {
    let rows = store.car_watch_listings_all(400)?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<CarListing> = Vec::new();
    for row in rows {
        if !seen.insert(row.vin.clone()) {
            continue;
        }
        let Ok(listing) = serde_json::from_str::<CarListing>(&row.payload) else {
            continue;
        };
        if needs_picture(app_data, &listing) {
            out.push(listing);
        }
    }
    Ok(out)
}

/// How many cars a sweep would fetch a picture for.
pub fn pending(store: &crate::store::Store, app_data: &Path) -> Result<u32, String> {
    Ok(missing(store, app_data)?.len() as u32)
}

/// Keep every missing picture, one at a time. BLOCKING: the caller owns a
/// thread. A failure is logged and the sweep continues — one dead dealer CDN
/// must not cost the other sixty cars their picture.
pub fn drain(store: &crate::store::Store, app_data: &Path) -> Result<Progress, String> {
    let targets = missing(store, app_data)?;
    let total = targets.len() as u32;
    begin(total);
    let mut done = 0u32;
    let mut kept = 0u32;
    for listing in targets {
        set_progress(|slot| slot.title = Some(listing.title.clone()));
        if let Some(url) = listing.photo_url.as_deref() {
            match tauri::async_runtime::block_on(fetch(app_data, &listing.vin, url)) {
                Ok(shot) => {
                    if shot.file.is_some() {
                        kept += 1;
                    } else {
                        eprintln!(
                            "[car-photos] \"{}\": {}",
                            listing.title,
                            shot.note
                                .unwrap_or_else(|| "the picture was not kept".into())
                        );
                    }
                }
                Err(error) => eprintln!("[car-photos] \"{}\": {error}", listing.title),
            }
        }
        done += 1;
        set_progress(|slot| {
            slot.done = done;
            slot.kept = kept;
        });
    }
    Ok(stop())
}

fn write_images(app_data: &Path, vin: &str, list: &[CarPhoto]) {
    let path = images_path(app_data, vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(list) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// Keep ONE body as picture `index` of a car. Index 0 also becomes the primary
/// record, which is the picture the row, the thumbnail and the first vision
/// turn have always used.
pub fn record_at(app_data: &Path, vin: &str, index: u32, url: &str, body: &[u8]) -> CarPhoto {
    let Ok(vin) = vin_slug(vin) else {
        return CarPhoto {
            vin: vin.to_string(),
            index,
            url: url.to_string(),
            fetched_ms: crate::store::now_ms(),
            bytes: 0,
            mime: String::new(),
            file: None,
            note: Some("a listing photo needs the car's 17-character VIN".into()),
        };
    };
    if index == 0 {
        let mut primary = record(app_data, &vin, url, body);
        primary.index = 0;
        return primary;
    }
    let mut photo = CarPhoto {
        vin: vin.clone(),
        index,
        url: url.to_string(),
        fetched_ms: crate::store::now_ms(),
        bytes: body.len(),
        mime: String::new(),
        file: None,
        note: None,
    };
    if body.len() > MAX_BYTES {
        photo.note = Some(format!(
            "the picture is {} MB — too large to keep",
            body.len() / (1024 * 1024)
        ));
        return photo;
    }
    let Some((mime, ext)) = sniff(body) else {
        photo.note = Some("that picture URL did not return an image".into());
        return photo;
    };
    photo.mime = mime.to_string();
    let path = dir(app_data).join(format!("{vin}-{index}.{ext}"));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension(format!("{ext}.part"));
    if std::fs::write(&tmp, body).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
        photo.file = Some(path.to_string_lossy().into_owned());
        photo.note = Some(format!(
            "picture {index} is on this machine ({} KB)",
            (body.len() / 1024).max(1)
        ));
    } else {
        photo.note = Some("the picture came back but could not be written".into());
    }
    photo
}

/// Keep EVERY picture a listing carries, not just the one it chose for the
/// grid.
///
/// The seller's gallery is where the other side, the interior and the dash are,
/// and the vision turn can only judge what it is given. The URLs come from the
/// listing itself (never an address this app made up), each body is sniffed,
/// and one failure does not stop the rest: a 404 on picture 4 must not cost
/// pictures 5 and 6.
pub async fn fetch_all(app_data: &Path, vin: &str, urls: &[String]) -> Result<Vec<CarPhoto>, String> {
    let vin = vin_slug(vin)?;
    let mut wanted: Vec<String> = Vec::new();
    for url in urls {
        let url = url.trim();
        if url.starts_with("https://") && !wanted.iter().any(|seen| seen == url) {
            wanted.push(url.to_string());
        }
        if wanted.len() >= MAX_IMAGES {
            break;
        }
    }
    if wanted.is_empty() {
        return Err("this listing names no https picture to keep".into());
    }
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("the request could not be built: {e}"))?;
    let mut kept: Vec<CarPhoto> = Vec::new();
    for (index, url) in wanted.iter().enumerate() {
        let index = index as u32;
        let answer = client
            .get(url)
            .header("User-Agent", UA)
            .header("Accept", "image/*")
            .send()
            .await;
        let photo = match answer {
            Ok(response) if response.status().is_success() => match response.bytes().await {
                Ok(body) => record_at(app_data, &vin, index, url, &body),
                Err(error) => CarPhoto {
                    vin: vin.clone(),
                    index,
                    url: url.clone(),
                    fetched_ms: crate::store::now_ms(),
                    bytes: 0,
                    mime: String::new(),
                    file: None,
                    note: Some(format!("the picture could not be read: {error}")),
                },
            },
            Ok(response) => CarPhoto {
                vin: vin.clone(),
                index,
                url: url.clone(),
                fetched_ms: crate::store::now_ms(),
                bytes: 0,
                mime: String::new(),
                file: None,
                note: Some(format!("the picture server answered {}", response.status())),
            },
            Err(error) => CarPhoto {
                vin: vin.clone(),
                index,
                url: url.clone(),
                fetched_ms: crate::store::now_ms(),
                bytes: 0,
                mime: String::new(),
                file: None,
                note: Some(format!("the dealer's picture server did not answer: {error}")),
            },
        };
        if photo.file.is_some() {
            kept.push(photo);
        }
    }
    if kept.is_empty() {
        return Err("none of this listing's pictures could be kept".into());
    }
    write_images(app_data, &vin, &kept);
    Ok(kept)
}

/// Scope the picture directory to the asset protocol, so a row can draw the
/// seller's own photo as a thumbnail. Without this the `<img>` is refused and a
/// car with a perfectly good picture looks like one with none.
pub fn scope_asset(app: &crate::AppHandle, dir: &Path) {
    use tauri::Manager;
    use tauri_plugin_fs::FsExt;
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("could not create the car photo dir {}: {e}", dir.display());
    }
    if let Err(e) = app.asset_protocol_scope().allow_directory(dir, true) {
        eprintln!("could not scope car photos {}: {e}", dir.display());
    }
}

fn record_path(app_data: &Path, vin: &str) -> PathBuf {
    dir(app_data).join(format!("{vin}.json"))
}

fn photo_path(app_data: &Path, vin: &str, ext: &str) -> PathBuf {
    dir(app_data).join(format!("{vin}.{ext}"))
}

fn write_record(app_data: &Path, photo: &CarPhoto) {
    let path = record_path(app_data, &photo.vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(photo) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// What this machine already holds about a VIN's picture — no request.
pub fn stored(app_data: &Path, vin: &str) -> Option<CarPhoto> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return None;
    }
    let text = std::fs::read_to_string(record_path(app_data, &vin)).ok()?;
    serde_json::from_str::<CarPhoto>(&text).ok()
}

/// The picture's bytes, base64, for a vision turn. `None` when there is no
/// saved copy (never an error: a car without a photo is an ordinary car).
pub fn data_base64(app_data: &Path, vin: &str) -> Option<String> {
    use base64::Engine as _;
    let photo = stored(app_data, vin)?;
    let file = photo.file?;
    let bytes = std::fs::read(file).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The picture as a data URL.
///
/// A row cannot be handed the file path: the gateway's asset route answered
/// `/__lan/asset/…` with **403** for a stored car photo on the bench (the same
/// answer a recording in the library got at that moment), so an `<img>` built
/// from the path draws a broken image rather than the car. A listing photo is a
/// few hundred KB, the page resolves each one once while a watch is open, and
/// bytes travel the same way in both shapes of the app.
pub fn data_url(app_data: &Path, vin: &str) -> Option<String> {
    let photo = stored(app_data, vin)?;
    let mime: &str = if photo.mime.is_empty() {
        "image/jpeg"
    } else {
        &photo.mime
    };
    let data = data_base64(app_data, vin)?;
    Some(format!("data:{mime};base64,{data}"))
}

/// Keep one body as this car's picture, or say why not. Pure of the network, so
/// the sniffing and the note are pinned without a fetch.
pub fn record(app_data: &Path, vin: &str, url: &str, body: &[u8]) -> CarPhoto {
    let mut photo = CarPhoto {
        vin: vin.to_string(),
        index: 0,
        url: url.to_string(),
        fetched_ms: crate::store::now_ms(),
        bytes: body.len(),
        mime: String::new(),
        file: None,
        note: None,
    };
    if body.len() > MAX_BYTES {
        photo.note = Some(format!(
            "the picture is {} MB — too large to keep",
            body.len() / (1024 * 1024)
        ));
        write_record(app_data, &photo);
        return photo;
    }
    let Some((mime, ext)) = sniff(body) else {
        photo.note = Some("the listing's picture URL did not return an image".into());
        write_record(app_data, &photo);
        return photo;
    };
    photo.mime = mime.to_string();
    let path = photo_path(app_data, vin, ext);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension(format!("{ext}.part"));
    if std::fs::write(&tmp, body).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
        photo.file = Some(path.to_string_lossy().into_owned());
        photo.note = Some(format!(
            "the seller's picture is on this machine ({} KB)",
            (body.len() / 1024).max(1)
        ));
    } else {
        photo.note = Some("the picture came back but could not be written".into());
    }
    write_record(app_data, &photo);
    photo
}

/// Fetch one listing's picture and keep it. An https URL from the listing is
/// the only address this will ask, and a body that is not an image is recorded
/// as a refusal rather than kept.
pub async fn fetch(app_data: &Path, vin: &str, url: &str) -> Result<CarPhoto, String> {
    let vin = vin_slug(vin)?;
    let url = url.trim();
    if !url.starts_with("https://") {
        return Err("the listing's picture is not an https address, so it was not fetched".into());
    }
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| format!("the request could not be built: {e}"))?;
    let response = client
        .get(url)
        .header("User-Agent", UA)
        .header("Accept", "image/*")
        .send()
        .await
        .map_err(|_| "the dealer's picture server did not answer — check this box's network".to_string())?;
    let status = response.status().as_u16();
    if !(200..=299).contains(&status) {
        // A refusal is worth keeping once: the next pass will not ask again,
        // and the row says the dealer's own server would not serve it.
        let photo = CarPhoto {
            vin: vin.clone(),
            index: 0,
            url: url.to_string(),
            fetched_ms: crate::store::now_ms(),
            bytes: 0,
            mime: String::new(),
            file: None,
            note: Some(format!("the picture server answered {status}")),
        };
        write_record(app_data, &photo);
        return Ok(photo);
    }
    let body = response
        .bytes()
        .await
        .map_err(|e| format!("the picture could not be read: {e}"))?;
    Ok(record(app_data, &vin, url, &body))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIN: &str = "1FT7W2BT5EEB12345";
    const JPEG: &[u8] = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00some bytes";

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-photos-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The body's own bytes decide what it is: a JPEG is kept, an HTML error
    /// page served as `image/jpeg` is not, and a name cannot leave the cache.
    #[test]
    fn only_a_real_image_is_kept() {
        let dir = temp("sniff");
        let photo = record(&dir, VIN, "https://cdn.example/a.jpg", JPEG);
        assert_eq!(photo.mime, "image/jpeg");
        let file = photo.file.clone().unwrap();
        assert!(file.ends_with(&format!("{VIN}.jpg")));
        assert_eq!(std::fs::read(&file).unwrap(), JPEG);
        assert!(photo.note.unwrap().contains("on this machine"));
        assert_eq!(stored(&dir, VIN).unwrap().bytes, JPEG.len());
        assert!(!data_base64(&dir, VIN).unwrap().is_empty());
        // A page gets the BYTES: the gateway refuses an app-data path, so a
        // thumbnail cannot be an asset URL.
        assert!(data_url(&dir, VIN).unwrap().starts_with("data:image/jpeg;base64,"));
        assert!(data_url(&dir, "notavin").is_none());

        let html = record(&dir, VIN, "https://cdn.example/a.jpg", b"<html>not found</html>");
        assert!(html.file.is_none(), "an error page is not a picture");
        assert!(html.note.unwrap().contains("did not return an image"));
        // The record is overwritten with the truth, and the vision turn then
        // has no image to read rather than a web page.
        assert!(data_base64(&dir, VIN).is_none());
        assert!(stored(&dir, "notavin").is_none());

        assert_eq!(sniff(b"\x89PNG\r\n\x1a\nxx").unwrap().1, "png");
        assert_eq!(sniff(b"RIFF\x00\x00\x00\x00WEBPVP8 ").unwrap().1, "webp");
        assert!(sniff(b"not an image").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A picture URL is a stranger's address, so only https is followed — and a
    /// VIN that is not one is refused before it becomes a file name.
    #[test]
    fn only_an_https_picture_is_followed() {
        let dir = temp("scheme");
        assert!(tauri::async_runtime::block_on(fetch(&dir, VIN, "http://cdn.example/a.jpg")).is_err());
        assert!(tauri::async_runtime::block_on(fetch(&dir, VIN, "/relative.jpg")).is_err());
        assert!(tauri::async_runtime::block_on(fetch(&dir, "../../etc/passwd", "https://x/y.jpg"))
            .is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
