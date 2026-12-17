//! DOCUMENTS a person attaches to a car: the CARFAX report, the window sticker,
//! the brochure, a walk-round photo.
//!
//! The listing API answers a dozen fields. The report a person downloads from
//! carfax.com says the car's own body style ("Crew Pickup"), its engine, its
//! drivetrain and how many owners it really had; the Monroney label says every
//! factory option and the paint; a brochure says what a trim includes. None of
//! that is in the search result, and ALL of it is text a local model can read —
//! which is why this module exists and why it extracts the text rather than
//! just filing the bytes.
//!
//! Two ways in, because the Downloads folder is where these files really live:
//! a person uploads one through the page (`attach`), or points the shell at a
//! folder it reads itself (`import_folder`). The second is the one that matters
//! on the bench: fifteen CARFAX PDFs named
//! `CARFAX Vehicle History Report for this 2023 RAM 1500 BIG HORN_ 1C6SRFFT3PN554625.pdf`
//! are already on disk, and the VIN is in the name AND in the text.
//!
//! The VIN a document belongs to is read from its own text first and its file
//! name second — a renamed file still lands on the right car, and a file whose
//! name carries no VIN is not guessed at. A document that matches no VIN is a
//! SKIP with a reason, never a file dropped onto the wrong car.
//!
//! Text comes from `pdf-extract` (pure Rust: no poppler, no ghostscript, so the
//! same code runs on Windows, the Pi and the headless server). An image has no
//! text and is not pretended to: it is kept for the vision turn, and its VIN has
//! to come from its name.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// A report PDF is a megabyte or two; this is the ceiling for keeping one at
/// all, and it is deliberately generous because a brochure runs larger than a
/// report.
pub const MAX_DOC_BYTES: usize = 40 * 1024 * 1024;
/// How much of one document's text is kept (and sent to the model). A CARFAX
/// report is ~13 000 characters; a brochure can be far longer, and the prompt
/// has a budget.
pub const MAX_DOC_TEXT: usize = 20_000;
/// How much of the whole set reaches the model in one prompt.
pub const MAX_PROMPT_TEXT: usize = 14_000;

/// One document, as this machine holds it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarDoc {
    /// Stable id: the file name's slug. Two uploads of one name is one entry.
    pub id: String,
    /// The name the person's file had.
    pub name: String,
    /// `pdf` or `image` — what the bytes really are.
    pub kind: String,
    pub bytes: usize,
    /// The file on disk, when the bytes were kept.
    pub file: Option<String>,
    /// The car this document is filed against.
    ///
    /// A drop can carry files for SEVERAL cars at once, so the answer has to say
    /// which one each file landed on — otherwise a page that dropped fifteen
    /// reports can only say "filed 15" and not which car each went to.
    pub vin: String,
    pub added_ms: i64,
    /// Where it came from: `upload`, `folder`, or `sticker` (the factory label
    /// the shell fetched itself).
    pub source: String,
    /// The text extracted from it (empty for an image, and for a PDF whose text
    /// could not be read — `note` says which).
    pub text: String,
    /// This document's own text names the car it is filed under.
    pub vin_in_text: bool,
    pub note: Option<String>,
}

/// Everything filed under one VIN, plus the text a model is handed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarDocs {
    pub vin: String,
    pub docs: Vec<CarDoc>,
    /// The joined text of every readable document, capped for a prompt.
    pub text: String,
    /// Readable documents, which is what makes a model turn worth spending.
    pub readable: u32,
    pub note: Option<String>,
}

/// What a folder scan did, so a person can see the one file it could not place
/// instead of wondering why only fourteen of fifteen landed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CarImport {
    pub dir: String,
    pub scanned: u32,
    pub imported: Vec<CarDoc>,
    /// `{ name, reason }` for every file that was not filed.
    pub skipped: Vec<Skipped>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Skipped {
    pub name: String,
    pub reason: String,
}

pub fn dir(app_data: &Path) -> PathBuf {
    app_data.join("car-docs")
}

fn index_path(app_data: &Path, vin: &str) -> PathBuf {
    dir(app_data).join(format!("{vin}.json"))
}

/// A VIN becomes part of a file name here, so it is checked and nothing else
/// survives.
pub fn vin_slug(vin: &str) -> Result<String, String> {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.len() != 17 || !vin.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err("a document is filed against the car's 17-character VIN".into());
    }
    Ok(vin)
}

/// The first VIN-looking token in a text.
///
/// A VIN has 17 characters, never I, O or Q (they would be read as 1, 0 and 0),
/// and always at least one digit and one letter. Reading it out of a report's
/// own words is what files a renamed file correctly: the CARFAX bench PDFs say
/// `VIN: 1C6SRFFT3PN554625` twenty times, and the window sticker prints it
/// beside the barcode.
pub fn find_vin(haystack: &str) -> Option<String> {
    let upper = haystack.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let ok = |ch: u8| ch.is_ascii_alphanumeric();
    let mut start = 0usize;
    while start + 17 <= bytes.len() {
        if !ok(bytes[start]) {
            start += 1;
            continue;
        }
        let window = &bytes[start..start + 17];
        let next_ok = bytes.get(start + 17).map(|c| ok(*c)).unwrap_or(false);
        let prev_ok = start
            .checked_sub(1)
            .and_then(|index| bytes.get(index))
            .map(|c| ok(*c))
            .unwrap_or(false);
        if !next_ok && !prev_ok && window.iter().all(|ch| ok(*ch)) {
            let text = std::str::from_utf8(window).ok()?;
            let banned = text.contains('I') || text.contains('O') || text.contains('Q');
            let digits = text.chars().any(|ch| ch.is_ascii_digit());
            let letters = text.chars().any(|ch| ch.is_ascii_alphabetic());
            if !banned && digits && letters {
                return Some(text.to_string());
            }
        }
        start += 1;
    }
    None
}

/// The text inside a PDF. Pure Rust (`pdf-extract`), so the same code runs on
/// every platform this app ships on — the shell has no poppler to lean on.
pub fn pdf_text(bytes: &[u8]) -> Result<String, String> {
    let raw = pdf_extract::extract_text_from_mem(bytes)
        .map_err(|e| format!("the PDF's text could not be read: {e}"))?;
    Ok(clean_text(&raw))
}

/// Normalise extracted text so a model (and a reader) is not handed ragged
/// whitespace: runs of spaces collapse, a form feed becomes a blank line, and
/// the trailing pad of a report is trimmed.
fn clean_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut blank_run = 0usize;
    for line in raw.replace('\r', "\n").split('\n') {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.is_empty() {
            blank_run += 1;
            if blank_run > 1 {
                continue;
            }
            out.push('\n');
        } else {
            blank_run = 0;
            out.push_str(&collapsed);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

fn slug_of(name: &str) -> String {
    let stem = std::path::Path::new(name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(name);
    let mut out: String = stem
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    let out = out.trim_matches('-').to_string();
    out.chars().take(60).collect()
}

/// What kind of file the bytes are: a PDF, or one of the image types this app
/// already knows how to sniff.
pub fn kind_of(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF") {
        return Some("pdf");
    }
    crate::car_photos::sniff(bytes).map(|(_, _)| "image")
}

fn write_index(app_data: &Path, vin: &str, docs: &[CarDoc]) {
    let path = index_path(app_data, vin);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string(docs) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn read_index(app_data: &Path, vin: &str) -> Vec<CarDoc> {
    std::fs::read(index_path(app_data, vin))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<CarDoc>>(&bytes).ok())
        .unwrap_or_default()
}

/// File one document under a VIN, replacing any earlier file of the same name.
///
/// The VIN is checked first (it becomes part of the file name), the bytes are
/// sniffed next (a `.pdf` full of HTML is refused), and the text is extracted
/// BEFORE the record is written so a caller can see what the model will get.
pub fn attach(
    app_data: &Path,
    vin: &str,
    name: &str,
    bytes: &[u8],
    source: &str,
) -> Result<CarDoc, String> {
    let vin = vin_slug(vin)?;
    if bytes.is_empty() {
        return Err("that file is empty".into());
    }
    if bytes.len() > MAX_DOC_BYTES {
        return Err(format!(
            "that file is {} MB — too large to keep (the limit is {} MB)",
            bytes.len() / (1024 * 1024),
            MAX_DOC_BYTES / (1024 * 1024)
        ));
    }
    let Some(kind) = kind_of(bytes) else {
        return Err("that file is neither a PDF nor an image".into());
    };
    let mut doc = CarDoc {
        id: slug_of(name),
        name: name.trim().to_string(),
        kind: kind.to_string(),
        bytes: bytes.len(),
        file: None,
        vin: vin.clone(),
        added_ms: crate::store::now_ms(),
        source: source.to_string(),
        text: String::new(),
        vin_in_text: false,
        note: None,
    };
    if kind == "pdf" {
        match pdf_text(bytes) {
            Ok(text) => {
                if text.trim().is_empty() {
                    doc.note = Some(
                        "the PDF was kept, but it carries no text layer (a scan) — the model \
                         can only read its images, and this one has none"
                            .into(),
                    );
                }
                doc.vin_in_text = find_vin(&text).as_deref() == Some(vin.as_str());
                let mut text = text;
                if text.chars().count() > MAX_DOC_TEXT {
                    text = text.chars().take(MAX_DOC_TEXT).collect();
                }
                doc.text = text;
            }
            Err(error) => {
                doc.note = Some(format!("the file is kept, but {error}"));
            }
        }
    } else {
        doc.note = Some("an image — kept for the vision turn".into());
    }
    let ext = if kind == "pdf" {
        "pdf".to_string()
    } else {
        crate::car_photos::sniff(bytes)
            .map(|(_, ext)| ext.to_string())
            .unwrap_or_else(|| "img".into())
    };
    let path = dir(app_data).join(format!("{vin}-{}.{ext}", doc.id));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension(format!("{ext}.part"));
    if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, &path).is_ok() {
        doc.file = Some(path.to_string_lossy().into_owned());
    } else {
        return Err("the file could not be written to this machine".into());
    }
    let mut docs = read_index(app_data, &vin);
    docs.retain(|row| row.id != doc.id);
    docs.push(doc.clone());
    docs.sort_by(|a, b| a.added_ms.cmp(&b.added_ms));
    write_index(app_data, &vin, &docs);
    Ok(doc)
}

/// Forget one document, file and all. `false` is a page holding an id that is
/// already gone, which is an answer and not a failure — and the factory label
/// is not in this index at all, so it cannot be deleted here.
pub fn delete(app_data: &Path, vin: &str, id: &str) -> Result<bool, String> {
    let vin = vin_slug(vin)?;
    let mut docs = read_index(app_data, &vin);
    let before = docs.len();
    if let Some(found) = docs.iter().find(|row| row.id == id) {
        if let Some(file) = found.file.clone() {
            let _ = std::fs::remove_file(file);
        }
    }
    docs.retain(|row| row.id != id);
    if docs.len() != before {
        write_index(app_data, &vin, &docs);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// The factory label the shell fetched, as a document of its own.
///
/// The sticker module keeps `<app-data>/car-sticker/<VIN>.pdf`; this reads its
/// text on demand (memoised beside the index, keyed by the PDF's own size and
/// mtime) so a car page can show what the label says instead of only that one
/// exists. Nothing is copied: the PDF stays where the sticker module put it.
fn sticker_doc(app_data: &Path, vin: &str) -> Option<CarDoc> {
    let pdf = app_data.join("car-sticker").join(format!("{vin}.pdf"));
    let meta = std::fs::metadata(&pdf).ok()?;
    let stamp = format!("{}:{}", meta.len(), mtime_ms(&meta));
    let cache = dir(app_data).join(format!("{vin}.sticker.text"));
    let mut text = String::new();
    if let Ok(cached) = std::fs::read(&cache) {
        // The cache's first line is the stamp it was written for.
        if let Some((head, body)) = String::from_utf8_lossy(&cached).split_once('\n') {
            if head.trim() == stamp {
                text = body.to_string();
            }
        }
    }
    if text.is_empty() {
        let bytes = std::fs::read(&pdf).ok()?;
        text = pdf_text(&bytes).unwrap_or_default();
        if text.chars().count() > MAX_DOC_TEXT {
            text = text.chars().take(MAX_DOC_TEXT).collect();
        }
        let mut payload = stamp.clone();
        payload.push('\n');
        payload.push_str(&text);
        if let Some(parent) = cache.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&cache, payload);
    }
    Some(CarDoc {
        id: "window-sticker".into(),
        name: format!("{vin}.pdf"),
        kind: "pdf".into(),
        bytes: meta.len() as usize,
        file: Some(pdf.to_string_lossy().into_owned()),
        vin: vin.to_string(),
        added_ms: mtime_ms(&meta),
        source: "sticker".into(),
        vin_in_text: find_vin(&text).as_deref() == Some(vin),
        note: if text.is_empty() {
            Some("the factory label is saved, but its text could not be read".into())
        } else {
            Some("the manufacturer's own window sticker".into())
        },
        text,
    })
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// Everything filed under a VIN, plus the text a prompt gets.
pub fn docs(app_data: &Path, vin: &str) -> CarDocs {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return CarDocs::default();
    }
    let mut docs = read_index(app_data, &vin);
    if let Some(sticker) = sticker_doc(app_data, &vin) {
        docs.retain(|row| row.source != "sticker" && row.id != sticker.id);
        docs.push(sticker);
    }
    docs.sort_by(|a, b| a.added_ms.cmp(&b.added_ms));
    let readable = docs
        .iter()
        .filter(|row| !row.text.trim().is_empty())
        .count() as u32;
    let text = prompt_text(&docs, MAX_PROMPT_TEXT);
    let note = if docs.is_empty() {
        Some(
            "no documents yet — upload the CARFAX report, the window sticker or a brochure, \
             or import a folder of them"
                .into(),
        )
    } else if readable == 0 {
        Some(
            "the files are here but none of them carries readable text, so a model has nothing \
             to read from them"
                .into(),
        )
    } else {
        None
    };
    CarDocs {
        vin,
        docs,
        text,
        readable,
        note,
    }
}

/// How a car's documents break down, for a row that has to say whether the
/// report is here WITHOUT opening the panel (and without carrying the text).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DocSummary {
    /// Files a person filed against this car (the factory label is not one).
    pub docs: u32,
    /// How many of them are a vehicle-history REPORT — the CARFAX or AutoCheck
    /// download that says the body style, the owners and the title brand.
    pub reports: u32,
    /// How many carry readable text, which is what makes a model turn worth it.
    pub readable: u32,
}

/// A document is a REPORT when its own words name a vehicle-history provider.
///
/// The name is checked first (it is what a person sees), then the head of the
/// text, because a file renamed to `report.pdf` still says CARFAX inside — and
/// a brochure or a window sticker is a document, never a history.
fn is_report(doc: &CarDoc) -> bool {
    let name = doc.name.to_ascii_lowercase();
    let head: String = doc
        .text
        .chars()
        .take(4_000)
        .collect::<String>()
        .to_ascii_lowercase();
    ["carfax", "autocheck", "vehicle history"]
        .iter()
        .any(|needle| name.contains(needle) || head.contains(needle))
}

/// What is filed under one car, counted. A cheap read beside `docs()`: the
/// watch table asks it for every row, so it keeps no text.
pub fn summary(app_data: &Path, vin: &str) -> DocSummary {
    let vin = vin.trim().to_ascii_uppercase();
    if vin.is_empty() {
        return DocSummary::default();
    }
    let docs = read_index(app_data, &vin);
    DocSummary {
        docs: docs.len() as u32,
        reports: docs
            .iter()
            .filter(|doc| doc.source != "sticker" && is_report(doc))
            .count() as u32,
        readable: docs
            .iter()
            .filter(|doc| !doc.text.trim().is_empty())
            .count() as u32,
    }
}

/// The documents' text, joined under their own names and capped.
///
/// The cap is SHARED between the readable documents rather than spent
/// first-come: a 20 000-character report would otherwise crowd out the brochure
/// that says what the trim includes, which is the very fact a listing cannot
/// carry. Each document gets an equal share (never less than 400 characters),
/// so every source is represented in the prompt and the total stays inside the
/// budget.
pub fn prompt_text(docs: &[CarDoc], cap: usize) -> String {
    let readable: Vec<&CarDoc> = docs
        .iter()
        .filter(|doc| !doc.text.trim().is_empty())
        .collect();
    if readable.is_empty() || cap == 0 {
        return String::new();
    }
    let share = (cap / readable.len()).max(400);
    let mut out = String::new();
    for doc in readable {
        let header = format!("=== {} ({})\n", doc.name, doc.source);
        let room = cap.saturating_sub(out.chars().count() + header.chars().count());
        if room < 40 {
            break;
        }
        out.push_str(&header);
        let slice: String = doc.text.trim().chars().take(share.min(room)).collect();
        out.push_str(&slice);
        out.push('\n');
    }
    out.trim().to_string()
}

fn findings(bytes: &[u8]) -> Option<String> {
    let kind = kind_of(bytes)?;
    if kind == "pdf" {
        pdf_text(bytes).ok().and_then(|text| find_vin(&text))
    } else {
        None
    }
}

/// File one named file under the VIN its own TEXT names, then its name, then the
/// car whose panel it was dropped on — in that order.
///
/// The order is the whole rule. A CARFAX report says which car it is about, so a
/// renamed file still lands correctly; a Monroney's name carries the VIN; and a
/// photo shot on a phone names nothing, which is the one case where the car the
/// person dropped it on is the right answer. `fallback_vin` is only ever used
/// last, so a drop onto one row can never file another car's report against it.
pub fn file_one(
    app_data: &Path,
    name: &str,
    bytes: &[u8],
    source: &str,
    fallback_vin: Option<&str>,
) -> Result<CarDoc, String> {
    let vin = findings(bytes)
        .or_else(|| find_vin(name))
        .or_else(|| {
            fallback_vin
                .map(|vin| vin.trim().to_ascii_uppercase())
                .filter(|vin| !vin.is_empty())
        })
        .ok_or_else(|| "neither its text nor its name carries a 17-character VIN".to_string())?;
    attach(app_data, &vin, name, bytes, source)
}

/// File a SET of files handed over in one gesture, each by its own identity.
///
/// A folder of downloads is not one car: fifteen reports name fifteen VINs. So
/// every file is filed where its own text (or name) says, `fallback_vin` only
/// answers for a file that names nothing, and a file that cannot be placed is a
/// SKIP with its reason instead of a file dropped onto the wrong car. `attach`
/// re-reads a PDF, so this shares the one extraction path a single upload uses.
pub fn file_batch(
    app_data: &Path,
    files: &[(String, Vec<u8>)],
    fallback_vin: Option<&str>,
) -> CarImport {
    let mut report = CarImport {
        dir: "dropped files".to_string(),
        ..CarImport::default()
    };
    for (name, bytes) in files {
        report.scanned += 1;
        match file_one(app_data, name, bytes, "upload", fallback_vin) {
            Ok(doc) => report.imported.push(doc),
            Err(reason) => report.skipped.push(Skipped {
                name: name.clone(),
                reason,
            }),
        }
    }
    report.note = Some(match (report.imported.len(), report.skipped.len()) {
        (0, _) => "none of those files named a VIN — a report's own text or its file name has to \
                   carry one"
            .to_string(),
        (filed, 0) => format!("filed {filed} file(s) under the VIN each one names"),
        (filed, skipped) => format!("filed {filed} file(s); {skipped} could not be placed"),
    });
    report
}

/// Read a folder and file every document in it under the VIN its text or its
/// name names.
///
/// This is the path that matters on a real machine: a person downloads fifteen
/// CARFAX reports into `Downloads` and should not upload them one at a time.
/// Files that name no VIN are SKIPPED with the reason (dropping them onto a
/// guessed car would put another car's history on this one), and a file whose
/// text names a VIN beats its name, because a report says which car it is about.
pub fn import_folder(app_data: &Path, folder: &str) -> Result<CarImport, String> {
    let folder = folder.trim();
    if folder.is_empty() {
        return Err("give the folder that holds the documents".into());
    }
    let root = Path::new(folder);
    if !root.is_dir() {
        return Err(format!("{folder} is not a folder this machine can read"));
    }
    let mut report = CarImport {
        dir: folder.to_string(),
        ..CarImport::default()
    };
    let mut entries: Vec<PathBuf> = std::fs::read_dir(root)
        .map_err(|e| format!("{folder} could not be read: {e}"))?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.is_file())
        .collect();
    entries.sort();
    for path in entries {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        let interesting = lower.ends_with(".pdf")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg")
            || lower.ends_with(".png")
            || lower.ends_with(".webp");
        if !interesting {
            continue;
        }
        report.scanned += 1;
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                report.skipped.push(Skipped {
                    name: name.to_string(),
                    reason: format!("the file could not be read: {error}"),
                });
                continue;
            }
        };
        match file_one(app_data, name, &bytes, "folder", None) {
            Ok(doc) => report.imported.push(doc),
            Err(reason) => report.skipped.push(Skipped {
                name: name.to_string(),
                reason,
            }),
        }
    }
    report.note = Some(if report.imported.is_empty() {
        format!(
            "nothing in {folder} named a VIN — a report's own text or its file name has to carry one"
        )
    } else {
        format!(
            "filed {} document(s) from {folder} under their own VINs",
            report.imported.len()
        )
    });
    Ok(report)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const VIN: &str = "1C6SRFFT3PN554625";

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("car-docs-{tag}-{}", crate::store::now_ms()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A VIN is read out of the words around it, and the three rules that make
    /// a 17-character string a VIN — no I/O/Q, digits AND letters — keep a part
    /// number from being filed as a car.
    #[test]
    fn a_vin_is_found_in_the_text_and_only_a_real_one() {
        assert_eq!(
            find_vin("2023 Ram 1500 Big Horn 73,501 mi | VIN: 1C6SRFFT3PN554625 Crew Pickup")
                .as_deref(),
            Some(VIN)
        );
        // The sticker writes it with punctuation around it.
        assert_eq!(find_vin("VIN\n1C4PJMBX2LD643556\n").as_deref(), Some("1C4PJMBX2LD643556"));
        assert_eq!(find_vin("12345678901234567").is_none(), true, "no letter");
        assert_eq!(find_vin("1C6SRFFT3PN55462I").is_none(), true, "I is never in a VIN");
        assert_eq!(find_vin("1C6SRFFT3PN5546251").is_none(), true, "18 chars is not a VIN");
        assert!(find_vin("no vehicle here").is_none());
    }

    /// A file is filed under the VIN its own text names, its text is extracted
    /// at attach time, and a PDF that is not a PDF is refused.
    #[test]
    fn a_pdf_is_filed_under_the_vin_its_text_names() {
        let base = temp("attach");
        let pdf = pdf_with_text(&format!("CARFAX Vehicle History Report VIN: {VIN} Crew Pickup 5.7L V8"));
        let doc = attach(&base, VIN, "Report.pdf", &pdf, "upload").unwrap();
        assert_eq!(doc.kind, "pdf");
        assert!(doc.vin_in_text, "the report names its own car");
        assert!(doc.text.contains("Crew Pickup"), "the text is the point: {}", doc.text);
        let file = doc.file.clone().unwrap();
        assert!(file.ends_with(&format!("{VIN}-report.pdf")));

        let all = docs(&base, VIN);
        assert_eq!(all.docs.len(), 1);
        assert_eq!(all.readable, 1);
        assert!(all.text.contains("Crew Pickup"));
        assert!(all.note.is_none());

        // A second upload of the same name replaces the first.
        let again = attach(&base, VIN, "Report.pdf", &pdf, "upload").unwrap();
        assert_eq!(again.id, doc.id);
        assert_eq!(docs(&base, VIN).docs.len(), 1);

        // Bytes that are neither a PDF nor an image are refused outright.
        assert!(attach(&base, VIN, "notes.txt", b"%not a pdf", "upload").is_err());
        assert!(attach(&base, VIN, "empty.pdf", b"", "upload").is_err());
        assert!(attach(&base, "not-a-vin", "Report.pdf", &pdf, "upload").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The factory label the sticker module already saved is a document of its
    /// own, with its own text — which is what makes "a label exists" into "here
    /// is what the label says".
    #[test]
    fn a_saved_window_sticker_is_read_as_a_document() {
        let base = temp("sticker");
        let pdf = pdf_with_text(&format!("CHEROKEE TRAILHAWK 4X4 VIN {VIN} Base Price: $34,755"));
        let sticker_dir = base.join("car-sticker");
        std::fs::create_dir_all(&sticker_dir).unwrap();
        std::fs::write(sticker_dir.join(format!("{VIN}.pdf")), &pdf).unwrap();

        let all = docs(&base, VIN);
        assert_eq!(all.docs.len(), 1);
        let doc = &all.docs[0];
        assert_eq!(doc.source, "sticker");
        assert!(doc.text.contains("TRAILHAWK"), "{}", doc.text);
        assert!(doc.text.contains("$34,755"));
        // Read twice: the text is memoised against the PDF's own size and mtime,
        // so opening a car page does not re-extract a megabyte every time.
        let cache = dir(&base).join(format!("{VIN}.sticker.text"));
        assert!(cache.exists());
        assert!(docs(&base, VIN).text.contains("TRAILHAWK"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A folder is filed by VIN, and what it cannot place it names: the file
    /// whose text and name both lack a VIN is the one a person has to see.
    #[test]
    fn a_folder_is_filed_by_vin_and_names_what_it_could_not_place() {
        let base = temp("folder");
        let source = base.join("incoming");
        std::fs::create_dir_all(&source).unwrap();
        let report = pdf_with_text(&format!("Vehicle History Report VIN: {VIN} 4X4 Crew Cab"));
        std::fs::write(
            source.join(format!("CARFAX Vehicle History Report for this 2023 RAM_ {VIN}.pdf")),
            &report,
        )
        .unwrap();
        // A renamed report still lands: the TEXT names the car.
        std::fs::write(source.join("renamed-report.pdf"), &report).unwrap();
        // A brochure that names nothing and whose name names nothing is skipped.
        std::fs::write(source.join("BighornBrochure.pdf"), pdf_with_text("Bighorn brochure 2023"))
            .unwrap();
        std::fs::write(source.join("desktop.ini"), b"[.ShellClassInfo]").unwrap();
        std::fs::write(source.join("photo.jpg"), b"\xff\xd8\xff\xe0jpeg").unwrap();

        let out = import_folder(&base, source.to_str().unwrap()).unwrap();
        assert_eq!(out.scanned, 4, "the ini is not a document");
        assert_eq!(out.imported.len(), 2, "the same report under two names is one doc each");
        assert!(out.imported.iter().all(|doc| doc.text.contains("Crew Cab") || !doc.text.is_empty()));
        let files: Vec<&str> = out.skipped.iter().map(|row| row.name.as_str()).collect();
        assert!(files.contains(&"BighornBrochure.pdf"), "{files:?}");
        assert!(files.contains(&"photo.jpg"), "an image with no VIN in its name is not guessed at");
        assert!(out.note.unwrap().contains("filed 2"));
        assert_eq!(docs(&base, VIN).docs.len(), 2);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A drop is filed by EACH file's own VIN, not by the car it was dropped on.
    ///
    /// A folder of downloads is not one car, so a batch that filed everything
    /// against the panel it was dropped on would put another car's history on
    /// this one. The fallback answers only for a file that names nothing (a
    /// photo), and a file that cannot be placed is a skip with its reason.
    #[test]
    fn a_batch_is_filed_by_each_files_own_vin() {
        let base = temp("batch");
        let other = "1C4PJMBX2LD643556";
        let mine = pdf_with_text(&format!("Vehicle History Report VIN: {VIN} Crew Cab"));
        let theirs = pdf_with_text(&format!("Window sticker VIN {other} 4X4"));
        let nameless = pdf_with_text("no vehicle named anywhere in this brochure");
        let report = file_batch(
            &base,
            &[
                ("CARFAX report.pdf".to_string(), mine),
                (format!("sticker-{other}.pdf"), theirs),
                ("phone-photo.jpg".to_string(), b"\xff\xd8\xff\xe0jpeg".to_vec()),
                ("brochure.pdf".to_string(), nameless),
            ],
            Some(VIN),
        );
        assert_eq!(report.scanned, 4);
        // Every file lands somewhere: the brochure names no car, so it falls back
        // to the car it was dropped on — which is what the fallback is for, and
        // why nothing is skipped when one is given.
        assert_eq!(report.imported.len(), 4, "{:?}", report.skipped);
        assert!(report.skipped.is_empty(), "{:?}", report.skipped);
        let filed: Vec<(&str, &str)> = report
            .imported
            .iter()
            .map(|doc| (doc.name.as_str(), doc.vin.as_str()))
            .collect();
        assert!(filed.contains(&("CARFAX report.pdf", VIN)), "{filed:?}");
        // The other car's sticker lands on the OTHER car, whatever panel it was
        // dropped on — that is the whole point of the batch.
        assert!(filed.iter().any(|(name, vin)| name.starts_with("sticker-") && *vin == other));
        // A file that names no VIN at all falls back to the car it was dropped on.
        assert!(filed.contains(&("phone-photo.jpg", VIN)), "{filed:?}");
        assert!(filed.contains(&("brochure.pdf", VIN)), "{filed:?}");
        assert_eq!(docs(&base, VIN).docs.len(), 3);
        assert_eq!(docs(&base, other).docs.len(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The text a prompt gets is capped and names the document it came from, so
    /// the model can say which file a fact is from.
    #[test]
    fn the_prompt_text_names_each_document_and_stays_within_its_budget() {
        let long = "x".repeat(MAX_DOC_TEXT + 500);
        let docs = vec![
            CarDoc {
                id: "a".into(),
                name: "CARFAX.pdf".into(),
                kind: "pdf".into(),
                text: format!("VIN: {VIN} Crew Pickup {long}"),
                source: "upload".into(),
                ..CarDoc::default()
            },
            CarDoc {
                id: "b".into(),
                name: "Brochure.pdf".into(),
                kind: "pdf".into(),
                text: "Big Horn adds a 12-inch screen".into(),
                source: "folder".into(),
                ..CarDoc::default()
            },
        ];
        let text = prompt_text(&docs, 600);
        assert!(text.starts_with("=== CARFAX.pdf (upload)"));
        assert!(text.chars().count() <= 600, "the budget is the budget");
        // The cap is SHARED, so an oversized report cannot crowd the brochure
        // out of the prompt — which is where a feature only the brochure names
        // would be lost.
        assert!(text.contains("=== Brochure.pdf (folder)"), "{text}");
        assert!(text.contains("12-inch screen"));

        let full = prompt_text(&docs, MAX_PROMPT_TEXT);
        assert!(full.contains("=== Brochure.pdf (folder)"));
        assert!(full.contains("12-inch screen"));
        assert!(full.chars().count() <= MAX_PROMPT_TEXT);
    }

    /// The bench folder of REAL documents: fifteen CARFAX reports, a window
    /// sticker, a couple of brochures and a handful of pictures. Every report is
    /// filed under the VIN its own text names, its text is extracted, and what a
    /// listing cannot say (crew cab, 4X4, the sticker's options) is in there.
    ///
    /// Ignored because it reads a folder this machine may not have:
    /// `THEDOREY_CAR_DOCS_DIR=~/Downloads cargo test --lib
    /// car_docs::tests::live_folder_import_reads_real_reports -- --ignored
    /// --nocapture`.
    #[test]
    #[ignore = "reads a real folder; set THEDOREY_CAR_DOCS_DIR"]
    fn live_folder_import_reads_real_reports() {
        let Ok(folder) = std::env::var("THEDOREY_CAR_DOCS_DIR") else {
            eprintln!("THEDOREY_CAR_DOCS_DIR is not set");
            return;
        };
        let base = temp("live");
        let report = import_folder(&base, &folder).unwrap();
        println!(
            "scanned {} · filed {} · skipped {}",
            report.scanned,
            report.imported.len(),
            report.skipped.len()
        );
        for row in &report.skipped {
            println!("  skipped {}: {}", row.name, row.reason);
        }
        for doc in &report.imported {
            println!(
                "  {} [{}] {} chars, vin_in_text={}",
                doc.name,
                doc.kind,
                doc.text.chars().count(),
                doc.vin_in_text
            );
        }
        assert!(!report.imported.is_empty(), "a folder of documents filed nothing");
        let carfax = report
            .imported
            .iter()
            .find(|doc| doc.name.to_ascii_lowercase().starts_with("carfax"))
            .expect("the folder carries CARFAX reports");
        assert!(carfax.vin_in_text, "a report names its own car");
        assert!(carfax.text.chars().count() > 2_000, "a report is more than a header");
        let vin = find_vin(&carfax.text).unwrap();
        println!("  report VIN {vin}, first line: {}", carfax.text.lines().next().unwrap_or(""));
        let filed = docs(&base, &vin);
        assert!(filed.readable >= 1);
        assert!(filed.text.to_ascii_lowercase().contains("vin"), "{}", filed.text);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A minimal PDF whose page draws one line of text — enough for the real
    /// extractor to read, and the shape a test needs without shipping a
    /// megabyte of report.
    pub(crate) fn pdf_with_text(text: &str) -> Vec<u8> {
        let escaped = text.replace('(', "\\(").replace(')', "\\)");
        let content = format!("BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET");
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out: Vec<u8> = b"%PDF-1.4\n".to_vec();
        let mut offsets: Vec<usize> = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
        }
        let xref_at = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }
}
