//! What happens after a capture fails, with nobody asking.
//!
//! A failed recording is not something the user should have to triage. The
//! shell already writes a post-mortem beside every failure
//! (`failure_analysis`) and can file one as a defect (`failure_report`); this
//! module puts the whole sequence on a timer:
//!
//! ```text
//! failed capture → diagnose → does the app owe a defect? → file it
//!                → clear the dead capture → reschedule the next airing
//! missed airing  → reschedule the next airing (nothing to diagnose)
//! ```
//!
//! A window that is gone is not always a *failure*. The DVR marks an airing
//! `missed` when it never started — a tuner the engine could not claim, a
//! night of three shows and two dongles — and that row has no library entry
//! at all, so the failed-capture path cannot see it. Those are rebooked here
//! from their own row (its stream URL, channel and series rule are the
//! blueprint) and never deleted.
//!
//! Rules that keep it from being a machine that deletes things:
//!
//! * **A defect is a judgement, not a reflex.** [`signature_verdict`] answers
//!   from the capture log when the log names a recorder-side cause (an
//!   AAC-only filter forced onto AC-3 audio, an HLS option that rejects a
//!   provider's segment names). Otherwise only a REPEAT counts: the same show
//!   on the same channel failing again is systematic even when no signature
//!   matched, and one CDN reset is not.
//! * **Only a worthless file is deleted.** A `failed` row can still hold hours
//!   of playable media (the stream died mid-programme); those stay, and the
//!   outcome says so. Anything under 1 MiB never got past a header, so it is
//!   removed along with its sidecars and its row.
//! * **Rescheduling invents nothing.** The next airing must already be in the
//!   locally collected guide, on the station that failed, under the same show
//!   title, and it reuses that airing's own schedule row (its stream URL and
//!   series rule). No guide row, no schedule — the outcome says why.
//!
//! Every capture is handled once and the outcome is remembered in
//! `<app-data>/recovery/handled.json`; the record is also what an operator
//! reads later to see what the app did on its own.
//!
//! `THEDOREY_CAPTURE_RECOVERY=0` turns the worker off (the command still runs).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use crate::library_organize::{
    capture_path, normalize_key, parse_iso_ms, remove_capture, SETTLE_MS,
};

/// A delete is priced the same way here and in the organizer's `delete_failed`
/// (the constant lives there so the two cannot drift).
pub use crate::library_organize::MIN_KEPT_BYTES;
use crate::store::{now_ms, DvrSchedule, LibraryRecording, Store};

/// Statuses that mean "this airing never happened". The engine writes both:
/// `missed` for a window that closed while the row waited, `interrupted` when
/// the row was recording and the app went away.
const MISSED_STATUSES: [&str; 2] = ["missed", "interrupted"];

/// Most missed airings one pass puts back on the schedule. An over-subscribed
/// night can leave dozens of rows `missed`; minting them all in one tick would
/// be a burst of bookings nobody sees happen.
const MAX_MISSED_PER_PASS: usize = 25;

/// `THEDOREY_CAPTURE_RECOVERY=0` stops the background worker.
pub const ENV_OFF: &str = "THEDOREY_CAPTURE_RECOVERY";

/// How far back a failure is still worth acting on. An upgrade must not file a
/// month of old issues on its first pass.
pub const HORIZON_MS: i64 = 30 * 86_400_000;

/// Window in which two failures of one show on one channel are "a repeat".
pub const REPEAT_WINDOW_MS: i64 = 14 * 86_400_000;

/// How often the worker looks, and how long it waits after launch first (the
/// startup pass owns the disk and the model for a while).
const TICK_SECS: u64 = 300;
const FIRST_PASS_SECS: u64 = 120;

const INDEX_FILE: &str = "handled.json";
const MAX_ROWS: i64 = 5_000;

// ---------------------------------------------------------------------------
// The defect decision
// ---------------------------------------------------------------------------

/// Whether this failure is a bug the app owes a fix for, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub needed: bool,
    pub reason: String,
}

fn is_failed(row: &LibraryRecording) -> bool {
    row.status
        .as_deref()
        .map(|status| status.eq_ignore_ascii_case("failed"))
        .unwrap_or(false)
}

/// Earlier failures of the same show on the same channel inside the window.
/// Only failures that STARTED before this one count — the comparison is
/// against history, not against the row itself.
fn repeat_failures(history: &[LibraryRecording], row: &LibraryRecording) -> usize {
    let Some(started) = parse_iso_ms(&row.started_at) else {
        return 0;
    };
    let title = normalize_key(row.title.as_deref().unwrap_or(""));
    let channel = normalize_key(row.channel.as_deref().unwrap_or(""));
    history
        .iter()
        .filter(|other| {
            other.file_path != row.file_path
                && is_failed(other)
                && !title.is_empty()
                && normalize_key(other.title.as_deref().unwrap_or("")) == title
                && normalize_key(other.channel.as_deref().unwrap_or("")) == channel
                && parse_iso_ms(&other.started_at)
                    .map(|ms| ms <= started && started - ms <= REPEAT_WINDOW_MS)
                    .unwrap_or(false)
        })
        .count()
}

/// The judgement. Deterministic and pure so it is testable without a model:
/// the signature table decides when it recognises the failure, and history
/// decides the rest.
pub fn decision(
    row: &LibraryRecording,
    history: &[LibraryRecording],
    log: Option<&str>,
) -> Decision {
    let repeats = repeat_failures(history, row);
    let days = REPEAT_WINDOW_MS / 86_400_000;
    let systematic = || {
        Decision {
        needed: true,
        reason: format!(
            "this show has failed {} times on this channel in {days} days — a repeat is systematic, not a one-off",
            repeats + 1
        ),
    }
    };
    match crate::failure_analysis::signature_verdict(row.error.as_deref(), log) {
        Some(true) => Decision {
            needed: true,
            reason: "the capture log names a recorder-side cause, so only a code change prevents the next one"
                .to_string(),
        },
        Some(false) if repeats > 0 => systematic(),
        Some(false) => Decision {
            needed: false,
            reason: "the capture log names an external cause (source, network or disk) — a retry is the fix, not a patch"
                .to_string(),
        },
        None if repeats > 0 => systematic(),
        None => Decision {
            needed: false,
            reason: "no known failure signature and this is the first failure of this show on this channel; nothing yet points at the app"
                .to_string(),
        },
    }
}

// ---------------------------------------------------------------------------
// Rescheduling
// ---------------------------------------------------------------------------

/// Mint the schedule row for a show's next airing, using the row that already
/// carries the station, stream URL, channel and series rule as the blueprint.
///
/// The id is the same shape the web scheduler mints (`station:program:start`),
/// so a later guide-driven sweep recognises this row instead of doubling it,
/// and the store's own guard (one row per station+programme+start) refuses a
/// second booking of the same airing.
fn next_airing_plan(
    store: &Store,
    blueprint: &DvrSchedule,
    now: i64,
) -> Result<DvrSchedule, String> {
    let airing = store
        .epg_next_airing(
            &blueprint.station_id,
            &blueprint.show_title,
            now + 60_000,
        )?
        .ok_or_else(|| {
            format!(
                "the guide has no further airing of “{}” on {} — the guide keeps about a day, so this clears once it refreshes",
                blueprint.show_title, blueprint.channel_name
            )
        })?;
    Ok(DvrSchedule {
        id: format!(
            "{}:{}:{}",
            airing.station_id, blueprint.program_id, airing.start_ms
        ),
        station_id: airing.station_id.clone(),
        program_id: blueprint.program_id,
        show_title: airing.title.clone(),
        episode_title: airing.episode_title.clone(),
        description: airing.description.clone(),
        channel_name: blueprint.channel_name.clone(),
        stream_url: blueprint.stream_url.clone(),
        start_time_ms: airing.start_ms,
        end_time_ms: airing.end_ms,
        created_at_ms: now,
        status: "scheduled".to_string(),
        series_key: blueprint.series_key.clone(),
        file_path: None,
        size_bytes: None,
        error: None,
    })
}

/// Book a plan (or report why booking it is unnecessary).
fn book(store: &Store, plan: &DvrSchedule, dry_run: bool) -> Value {
    let mut value = json!({
        "scheduled": true,
        "dryRun": dry_run,
        "id": plan.id,
        "title": plan.show_title,
        "channel": plan.channel_name,
        "startMs": plan.start_time_ms,
        "endMs": plan.end_time_ms,
        "seriesKey": plan.series_key,
    });
    if dry_run {
        return value;
    }
    match store.dvr_schedule(plan) {
        Ok(true) => value["created"] = json!(true),
        // The store refuses a second row for one airing: that is a successful
        // outcome (the airing is covered), not an error.
        Ok(false) => {
            value["created"] = json!(false);
            value["alreadyScheduled"] = json!(true);
        }
        Err(error) => {
            value["scheduled"] = json!(false);
            value["reason"] = json!(error);
        }
    }
    value
}

/// Put a failed capture's show back on the schedule at its next airing.
///
/// The failed capture's OWN schedule row is the blueprint: it carries the
/// stream URL, the channel name and the series rule that made the recording
/// happen. Without it there is nothing honest to reschedule from, so the
/// outcome explains that instead.
///
/// Also used by the organizer's `recover` action: a partial recording is
/// rebooked the same way, and sharing this is what keeps the two from
/// inventing different rows for one airing (the store refuses a duplicate
/// either way, but the id and the reason text stay identical).
pub(crate) fn reschedule(
    store: &Store,
    row: &LibraryRecording,
    now: i64,
    dry_run: bool,
) -> Value {
    let started = parse_iso_ms(&row.started_at).unwrap_or(now);
    let blueprint = match store.dvr_for_capture(&row.file_path, row.title.as_deref(), started) {
        Ok(Some(schedule)) => schedule,
        Ok(None) => {
            return json!({
                "scheduled": false,
                "reason": "this capture has no schedule row (it was recorded ad hoc), so there is no station or stream to repeat — pick the show in the guide",
            })
        }
        Err(error) => return json!({ "scheduled": false, "reason": error }),
    };
    match next_airing_plan(store, &blueprint, now) {
        Ok(plan) => book(store, &plan, dry_run),
        Err(reason) => json!({ "scheduled": false, "reason": reason }),
    }
}

// ---------------------------------------------------------------------------
// One capture
// ---------------------------------------------------------------------------

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// The capture's own log, if any survived (a restart or a cleanup can leave
/// only the diagnosis's excerpt).
fn capture_log(media: &Path) -> Option<String> {
    for candidate in crate::failure_analysis::capture_log_candidates(media) {
        if let Some(text) = crate::failure_analysis::read_tail(&candidate, 64 * 1024) {
            return Some(text);
        }
    }
    None
}

/// Diagnose (when the shell has not already), judge, file, clear, reschedule.
fn handle(
    store: &Store,
    recordings: &Path,
    app_data: &Path,
    row: &LibraryRecording,
    history: &[LibraryRecording],
    dry_run: bool,
) -> Result<Value, String> {
    let media = capture_path(recordings, &row.file_path);
    let size = std::fs::metadata(&media).map(|m| m.len()).unwrap_or(0);
    let exists = std::fs::metadata(&media).is_ok();
    let mut diagnosis = crate::failure_analysis::load(&media);

    // 1. Diagnose. A dry run must not spend a model load (or write a sidecar),
    //    so it reports the stored answer only.
    let mut diagnosis_error = None;
    if diagnosis.is_none() && exists && !dry_run {
        let input = crate::ollama::DiagnoseInput {
            kind: Some("capture".to_string()),
            title: row.title.clone(),
            channel: row.channel.clone(),
            file_path: Some(media.to_string_lossy().into_owned()),
            error: row.error.clone(),
            ..Default::default()
        };
        let model = crate::ollama::model_for("analysis");
        match crate::failure_analysis::diagnose_and_store(input, Some(&model)) {
            Ok(record) => diagnosis = Some(record),
            // A dead model costs the diagnosis, never the recovery.
            Err(error) => diagnosis_error = Some(error),
        }
    }
    let log =
        capture_log(&media).or_else(|| diagnosis.as_ref().and_then(|d| d.log_excerpt.clone()));

    // 2. Does the app owe a defect?
    let verdict = decision(row, history, log.as_deref());

    // 3. File it (still before the delete: the report quotes the capture).
    let defect = if !verdict.needed {
        json!({ "needed": false, "reason": verdict.reason })
    } else {
        match file_defect(
            store,
            recordings,
            app_data,
            row,
            &media,
            &verdict.reason,
            dry_run,
        ) {
            Ok(filed) => {
                let mut value = filed;
                value["needed"] = json!(true);
                value["reason"] = json!(verdict.reason);
                value
            }
            Err(error) => json!({
                "needed": true,
                "reason": verdict.reason,
                "error": error,
            }),
        }
    };

    // 4. Clear the dead capture — but never media a person might still watch.
    let deleted = if exists && size >= MIN_KEPT_BYTES {
        json!({
            "deleted": false,
            "kept": true,
            "mib": (size as f64 / 1_048_576.0 * 10.0).round() / 10.0,
            "reason": "the capture holds real media, so it stays in the library; only the schedule is repeated",
        })
    } else if dry_run {
        json!({ "deleted": false, "wouldDelete": true, "bytes": size })
    } else {
        match remove_capture(store, &media, &row.file_path) {
            Ok(freed) => json!({ "deleted": true, "bytes": freed }),
            Err(error) => json!({ "deleted": false, "error": error }),
        }
    };

    // 5. Put the show back on the schedule.
    let scheduled = reschedule(store, row, now_ms(), dry_run);

    Ok(json!({
        "file": file_name(&media),
        "path": row.file_path,
        "title": row.title,
        "channel": row.channel,
        "startedAt": row.started_at,
        "error": row.error,
        "diagnosis": match &diagnosis {
            Some(record) => json!({
                "kind": record.kind,
                "model": record.model,
                "generatedMs": record.generated_ms,
                "likelyCause": first_cause_line(&record.diagnosis),
            }),
            None => json!({
                "kind": Value::Null,
                "model": Value::Null,
                "generatedMs": Value::Null,
                "likelyCause": Value::Null,
            }),
        },
        "diagnosisError": diagnosis_error,
        "defect": defect,
        "capture": deleted,
        "rescheduled": scheduled,
    }))
}

/// The "Likely cause: …" line of a diagnosis, so a result list stays readable
/// without carrying several hundred characters per capture.
pub(crate) fn first_cause_line(diagnosis: &str) -> Option<String> {
    diagnosis
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(240).collect())
}

fn file_defect(
    store: &Store,
    recordings: &Path,
    app_data: &Path,
    row: &LibraryRecording,
    media: &Path,
    reason: &str,
    dry_run: bool,
) -> Result<Value, String> {
    let request = crate::failure_report::Request {
        file: Some(file_name(media)),
        limit: 1,
        note: Some(reason.to_string()),
        dry_run,
    };
    let answer = tauri::async_runtime::block_on(crate::failure_report::submit(
        store, recordings, app_data, &request,
    ))?;
    let value: Value = serde_json::from_str(&answer).unwrap_or_else(|_| json!({}));
    let mut defect = value
        .get("filed")
        .and_then(|filed| filed.get(0))
        .cloned()
        .unwrap_or_else(|| json!({ "note": value.get("note").cloned().unwrap_or(Value::Null) }));
    if defect.get("file").and_then(Value::as_str) != Some(file_name(media).as_str()) {
        // `submit` matched something else (or nothing): say so rather than
        // claim a report for this capture.
        defect["note"] = json!(value
            .get("note")
            .and_then(Value::as_str)
            .unwrap_or("the defect report did not select this capture"));
    }
    let _ = row;
    Ok(defect)
}

// ---------------------------------------------------------------------------
// A pass over the library
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Index {
    handled: BTreeMap<String, Value>,
}

fn index_path(app_data: &Path) -> PathBuf {
    app_data.join("recovery").join(INDEX_FILE)
}

fn load_index(app_data: &Path) -> Index {
    std::fs::read_to_string(index_path(app_data))
        .ok()
        .and_then(|raw| serde_json::from_str::<Index>(&raw).ok())
        .unwrap_or_default()
}

fn save_index(app_data: &Path, index: &Index) -> Result<(), String> {
    let path = index_path(app_data);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    let body = serde_json::to_vec_pretty(index).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.part");
    std::fs::write(&temp, body).map_err(|e| format!("write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("write {}: {e}", path.display()))
}

/// One capture, one key — derived from what failed, so a re-recording of the
/// same show is a new capture and gets its own pass.
fn handle_key(row: &LibraryRecording) -> String {
    let mut hasher = Sha1::new();
    hasher.update(row.file_path.as_bytes());
    hasher.update(b"\n");
    hasher.update(row.started_at.as_bytes());
    hasher.update(b"\n");
    hasher.update(row.error.as_deref().unwrap_or("").as_bytes());
    format!("{:x}", hasher.finalize())
}

/// One missed AIRING, one key — the row's own id is `station:programme:start`,
/// which is exactly the identity of the window that was lost.
fn missed_key(row: &DvrSchedule) -> String {
    format!("missed:{}", row.id)
}

/// Put missed airings back on the schedule.
///
/// Only a SUCCESS is remembered. The guide is re-collected on demand and may
/// not carry the show's next airing yet, so a miss that could not be rebooked
/// is looked at again on the next pass instead of being written off forever.
/// Returns (outcomes, rescheduled, skipped).
fn run_missed(
    store: &Store,
    rows: &[DvrSchedule],
    index: &mut Index,
    dry_run: bool,
) -> (Vec<Value>, usize, usize) {
    let now = now_ms();
    let mut outcomes = Vec::new();
    let mut rescheduled = 0usize;
    let mut skipped = 0usize;
    for row in rows
        .iter()
        .filter(|row| MISSED_STATUSES.contains(&row.status.as_str()))
    {
        if outcomes.len() >= MAX_MISSED_PER_PASS {
            break;
        }
        // Old history is not a queue item: an upgrade must not rebook last
        // month's missed windows.
        if now - row.start_time_ms > HORIZON_MS {
            skipped += 1;
            continue;
        }
        let key = missed_key(row);
        if index.handled.contains_key(&key) {
            skipped += 1;
            continue;
        }
        let outcome = match next_airing_plan(store, row, now) {
            Ok(plan) => {
                let value = book(store, &plan, dry_run);
                if value["scheduled"] == json!(true) {
                    rescheduled += 1;
                    if !dry_run {
                        index.handled.insert(key, value.clone());
                    }
                }
                value
            }
            Err(reason) => json!({
                "id": row.id,
                "title": row.show_title,
                "channel": row.channel_name,
                "startMs": row.start_time_ms,
                "error": row.error,
                "scheduled": false,
                "reason": reason,
            }),
        };
        outcomes.push(outcome);
    }
    (outcomes, rescheduled, skipped)
}

/// Mark the library's PARTIAL captures failed, so the pass below handles them
/// like any other failure.
///
/// The gap this closes: a capture whose feed simply ended makes ffmpeg exit 0,
/// so the watcher writes 'completed' for a file holding a fraction of the
/// airing, and no failure path ever looks at it. `library_organize` can prove it
/// from the schedule row's window, so the rows are marked here and the normal
/// sequence runs: diagnose → does the app owe a defect? → clear → rebook.
///
/// **The delete rule here is the worker's own, not the organizer press's**: only
/// a capture that never wrote real media goes (`MIN_KEPT_BYTES`). A playable
/// partial stays in the library, because this runs with nobody watching —
/// `organize_recordings action=recover` is a deliberate press that may clear it.
///
/// One capture this pass judged partial: what to name it in the header chip and
/// in About's repair log, and the sentence it was marked with.
struct MarkedPartial {
    title: String,
    file: String,
    note: String,
    /// The signature table's sentence for this note, when it recognises it.
    ///
    /// The note says what happened to the FILE ("21 min of video for a 60 min
    /// window"); this says what that means, and it is the rules' answer rather
    /// than a post-mortem's — the repair runs with nobody watching, and the row
    /// it just marked carries no diagnosis until a model gets to it.
    cause: Option<String>,
}

/// Returns what was found (marked, unless `dry_run`) — by NAME, because the
/// pass reports the names too: the header chip that says a repair happened
/// would otherwise have to borrow the ordinary failures' titles from `handled`
/// and name shows that were never partial.
fn mark_partials(store: &Store, recordings: &Path, dry_run: bool) -> Vec<MarkedPartial> {
    let found = crate::library_organize::detect_partials(store, recordings, now_ms());
    let names = |row: &LibraryRecording, note: &str| MarkedPartial {
        title: row
            .title
            .clone()
            .unwrap_or_else(|| row.file_path.clone()),
        file: row.file_path.clone(),
        note: note.to_string(),
        cause: crate::failure_analysis::known_cause_sentence(Some(note)),
    };
    // A capture the app itself stopped (the stall reaper, a deploy, the OOM
    // killer) is short for a reason the note would otherwise hide — "21 min of
    // video for a 60 min window" reads like a dead feed. The row's error still
    // holds the exit note, and the signature table already knows what a signal
    // death means, so the sentence says it: the same one the library row and
    // the MCP repair log use.
    // The phrase is a shared constant: the signature table recognises it, so a
    // note written here is never re-guessed by a model later.
    let with_cause = |row: &LibraryRecording, note: &str| {
        if crate::failure_analysis::stopped_from_outside(row.error.as_deref()) {
            format!(
                "{note} — {} (a deploy or restart, the stall reaper, or the OOM killer)",
                crate::failure_analysis::OUTSIDE_STOP_MARK
            )
        } else {
            note.to_string()
        }
    };
    if dry_run {
        return found
            .iter()
            .map(|(row, note)| names(row, &with_cause(row, note)))
            .collect();
    }
    let mut marked: Vec<MarkedPartial> = Vec::new();
    for (row, note) in found {
        let note = with_cause(&row, &note);
        match store.recordings_mark_status(&row.file_path, "failed", Some(&note)) {
            Ok(()) => {
                eprintln!(
                    "[recovery] partial capture “{}” ({}) — {note}",
                    row.title.as_deref().unwrap_or(&row.file_path),
                    row.channel.as_deref().unwrap_or("?")
                );
                marked.push(names(&row, &note));
            }
            Err(error) => eprintln!(
                "[recovery] could not mark partial capture {} failed: {error}",
                row.file_path
            ),
        }
    }
    marked
}

/// How many stored post-mortems one pass rewrites.
///
/// The repair is RULES ONLY (`failure_analysis::refresh_external_kill` and
/// `refresh_guessed_partial`), so it costs no model turn and the bound is about
/// the disk, not a budget — a library that failed fifty captures to a deploy is
/// fixed over a few ticks.
const MAX_REDIAGNOSES_PER_PASS: usize = 20;

/// The rules' better answer for a stored post-mortem, and the sentence the log
/// carries for it. `None` when the record is already the best one (a rules
/// answer for the same text, or a text nothing can explain).
fn reanswer(media: &std::path::Path, error: &str) -> Option<&'static str> {
    if crate::failure_analysis::refresh_external_kill(media, Some(error)).is_some() {
        return Some("the recorder was stopped from outside, not by the stream");
    }
    if crate::failure_analysis::refresh_guessed_partial(media, Some(error)).is_some() {
        return Some("it is a partial of its airing, not a broken stream");
    }
    None
}

/// Rewrite the post-mortems of captures the app (or the OS) stopped from
/// outside, where the stored answer predates the rules knowing what that means.
///
/// A signal death leaves no stderr, so a model asked about one invented a
/// mechanism (bench 2026-11-03: a frozen Pluto playlist reported as a demuxer
/// duration limit, four times on one airing). The record is on disk and the
/// library shows it, so nothing else would ever correct it. Idempotent — a
/// rules-written record for the same error is left alone — and quiet about
/// anything that is not a signal death.
fn refresh_kill_diagnoses(recordings: &Path, rows: &[LibraryRecording]) -> usize {
    let mut rewritten = 0usize;
    for row in rows.iter().filter(|row| is_failed(row)) {
        if rewritten >= MAX_REDIAGNOSES_PER_PASS {
            break;
        }
        let Some(error) = row.error.as_deref() else {
            continue;
        };
        let media = capture_path(recordings, &row.file_path);
        if !media.is_file() {
            continue;
        }
        if let Some(why) = reanswer(&media, error) {
            eprintln!(
                "[recovery] rewrote the post-mortem of “{}” — {why}",
                row.title.as_deref().unwrap_or(&row.file_path)
            );
            rewritten += 1;
        }
    }
    // The ROW is not the only place an old answer hides: an airing whose parts
    // were joined keeps one row whose error became "capture ended early", while
    // the kept part still carries the sidecar written when it was killed — and
    // a capture dropped from the index keeps its file. The stored error is the
    // evidence there, so the sweep reads the sidecars the rows did not reach.
    rewritten += refresh_kill_diagnoses_on_disk(
        recordings,
        MAX_REDIAGNOSES_PER_PASS.saturating_sub(rewritten),
    );
    rewritten
}

/// The same repair, driven by the sidecars on disk instead of the index.
///
/// Walks the recordings root and one level down — the shape `retention` sweeps,
/// so a show folder is covered and a library three deep is not invented here.
fn refresh_kill_diagnoses_on_disk(recordings: &Path, budget: usize) -> usize {
    if budget == 0 {
        return 0;
    }
    let mut dirs = vec![recordings.to_path_buf()];
    if let Ok(entries) = std::fs::read_dir(recordings) {
        dirs.extend(entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()));
    }
    let mut rewritten = 0usize;
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if rewritten >= budget {
                return rewritten;
            }
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            // `<capture>.<ext>.diagnosis.json` → the media beside it.
            let Some(media_name) = name.strip_suffix(".diagnosis.json") else {
                continue;
            };
            let media = dir.join(media_name);
            if !media.is_file() {
                continue;
            }
            let Some(stored) = crate::failure_analysis::load(&media) else {
                continue;
            };
            let Some(error) = stored.error.as_deref() else {
                continue;
            };
            if let Some(why) = reanswer(&media, error) {
                eprintln!("[recovery] rewrote the post-mortem of {media_name} — {why}");
                rewritten += 1;
            }
        }
    }
    rewritten
}

/// How many repairs the log keeps. A bench box repaired eight captures in one
/// pass (6.47 GB), and the file answers "what did the app do on its own lately"
/// — it is not an archive.
const REPAIR_LOG_MAX: usize = 50;

fn repair_log_path(app_data: &Path) -> PathBuf {
    app_data.join("recovery").join("repairs.json")
}

/// The repairs the pass has made, newest first (About → Connection & Storage).
/// Missing or unreadable is an EMPTY list, never an error: a corrupt log must
/// not break the page that shows it.
#[must_use]
pub fn read_repair_log(app_data: &Path) -> Vec<Value> {
    let Ok(raw) = std::fs::read_to_string(repair_log_path(app_data)) else {
        return Vec::new();
    };
    let mut entries: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
    entries.truncate(REPAIR_LOG_MAX);
    entries
}

/// The systemd unit this process runs under, when one can be read.
///
/// A repair is read DAYS later, and by then a deploy has restarted the process
/// that made it: `/proc/self/cgroup` is the only place the app can name the unit
/// it was started as, so an entry that says `thedorey-headless.service` agrees
/// with the deploy line instead of asking a reader to remember which box was
/// which. `None` on Windows and in a container with no unit.
#[cfg(target_os = "linux")]
fn unit_name() -> Option<String> {
    let raw = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    unit_from_cgroup(&raw)
}

#[cfg(not(target_os = "linux"))]
fn unit_name() -> Option<String> {
    None
}

/// The unit in a cgroup table: v2's `0::/user.slice/…/a.service` and v1's
/// `1:name=systemd:/user.slice/…/a.service` both end in the unit's own path
/// segment. Pure, so both shapes are testable without a systemd box — and a
/// session scope (a desktop login, a container) is deliberately NOT a unit.
fn unit_from_cgroup(raw: &str) -> Option<String> {
    raw.lines()
        .filter_map(|line| line.rsplit('/').next())
        .map(str::trim)
        .find(|segment| segment.ends_with(".service") && segment.len() > ".service".len())
        .map(str::to_string)
}

/// Append this pass's repairs (newest first), keeping the newest
/// `REPAIR_LOG_MAX`. Written to a `.tmp` and renamed, so a crash mid-write
/// cannot leave half a JSON document for the next read.
fn append_repair_log(app_data: &Path, marked: &[MarkedPartial], at_ms: i64) {
    let mut entries = read_repair_log(app_data);
    let fresh: Vec<Value> = marked
        .iter()
        .map(|m| {
            json!({
                "atMs": at_ms,
                "title": m.title,
                "file": m.file,
                "note": m.note,
                "cause": m.cause,
                // WHICH BUILD repaired it. This process is restarted by every
                // deploy, so without this a repair from last night cannot be
                // dated against the build running now — and a repair made by a
                // bug that has since been fixed looks like one made by this one.
                "version": env!("CARGO_PKG_VERSION"),
                // And the unit, because a kiosk and a headless server share one
                // file when the box has been both.
                "unit": unit_name(),
            })
        })
        .collect();
    entries.splice(0..0, fresh);
    entries.truncate(REPAIR_LOG_MAX);

    let path = repair_log_path(app_data);
    if let Some(dir) = path.parent() {
        if let Err(error) = std::fs::create_dir_all(dir) {
            eprintln!("[recovery] could not create {}: {error}", dir.display());
            return;
        }
    }
    let tmp = path.with_extension("json.tmp");
    let Ok(bytes) = serde_json::to_vec_pretty(&entries) else {
        eprintln!("[recovery] could not encode the repair log");
        return;
    };
    if let Err(error) = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &path)) {
        eprintln!("[recovery] could not write {}: {error}", path.display());
        let _ = std::fs::remove_file(&tmp);
    }
}

// ---------------------------------------------------------------------------
// What a DEPLOY interrupted (`deploy-cuts.json`)
// ---------------------------------------------------------------------------
//
// Replacing the binary stops the unit (dpkg's own maintainer script, or the
// deploy's restart), and a capture in flight is cut. The app picks the airing
// back up at startup and joins the parts, so the library shows ONE continuous
// capture and no surface ever names the interruption — the deploy script is the
// only thing that knows, and it writes this record once the deploy is proven
// live (`<app-data>/deploy-cuts.json`).
//
// Every deploy writes an entry, including one that found nothing in flight: an
// empty file therefore means no deploy has run here since the record existed,
// which is a different answer from "the last deploy cut nothing".

/// How many deploys the record keeps. A deploy is a rare event, and this is a
/// recent-history file rather than an archive.
pub const DEPLOY_CUT_LOG_MAX: usize = 20;

/// One deploy's record. Field names are the FILE's (`camelCase`) because the
/// deploy script writes it; unknown keys are ignored so a newer script can add
/// fields without breaking an older build.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployCut {
    /// Epoch ms of the deploy that wrote this entry (the install's restart).
    #[serde(default)]
    pub at_ms: i64,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub unit: String,
    /// `cut` (a recording was interrupted), `waited` (the deploy waited for one
    /// to finish), `none` (nothing was in flight) or `unknown` (the deploy
    /// could not ask the app what was recording).
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub waited_secs: u64,
    /// One line per recording as the app's `dvr_schedules_list` named it.
    #[serde(default)]
    pub recordings: Vec<String>,
}

/// The deploy record, newest first (About → Media health → Deploy record, and
/// the MCP tool `deploy_cuts`). A missing or corrupt file is an EMPTY record,
/// never an error: a deploy that could not write it must not make the question
/// unanswerable.
#[must_use]
pub fn read_deploy_cuts(app_data: &Path) -> Vec<DeployCut> {
    let Ok(raw) = std::fs::read_to_string(app_data.join("deploy-cuts.json")) else {
        return Vec::new();
    };
    let mut entries: Vec<DeployCut> = serde_json::from_str(&raw).unwrap_or_default();
    // Newest first is a property of the READER: the script inserts at the front,
    // but a hand-edited or reordered file must still read newest first.
    entries.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    entries.truncate(DEPLOY_CUT_LOG_MAX);
    for entry in &mut entries {
        // The rows travel through a shell query, so a Windows checkout's CR can
        // be on the end of one; an empty line is not a capture either.
        entry.recordings = entry
            .recordings
            .drain(..)
            .map(|row| row.trim().to_string())
            .filter(|row| !row.is_empty())
            .collect();
    }
    entries
}

/// How many versions the box's deploy ledger keeps. The script caps the file
/// at 40 lines and this reader uses the same bound, so a hand-edited file
/// cannot make the drawer unbounded.
pub const DEPLOY_VERSION_LOG_MAX: usize = 40;

/// One line of \`<app-data>/deploy-versions.txt\`, written by
/// \`scripts/deploy-headless.sh\` once a deploy is PROVEN live (and read by the
/// next run to refuse a repeat).
///
/// The cut record beside it says what a deploy DID to a recording; this says
/// which builds the box has actually RUN, which is the question a version in a
/// support conversation asks — and the only trace a deploy that cut nothing
/// leaves behind.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployVersion {
    #[serde(default)]
    pub version: String,
    /// The short commit the build came from; \`-\` for the seed line, which only
    /// knows the version the package was already at.
    #[serde(default)]
    pub commit: String,
    /// Epoch ms. The script writes \`date +%s\`, so a stamp that is clearly in
    /// seconds is scaled — a 1970 deploy is not a fact worth keeping.
    #[serde(default)]
    pub at_ms: i64,
}

/// The versions this box has run, newest first (About → Media health → Deploy
/// versions). A missing file is an EMPTY ledger, never an error: a box no
/// deploy has touched yet simply has no history to show.
#[must_use]
pub fn read_deploy_versions(app_data: &Path) -> Vec<DeployVersion> {
    let Ok(raw) = std::fs::read_to_string(app_data.join("deploy-versions.txt")) else {
        return Vec::new();
    };
    let mut entries: Vec<DeployVersion> = raw.lines().filter_map(parse_deploy_version).collect();
    // Newest first is the READER's property: the script appends, and a
    // hand-edited file must still read newest first.
    entries.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    entries.truncate(DEPLOY_VERSION_LOG_MAX);
    entries
}

/// One recording in the library that a deploy cut, read from the CAPTURE's own
/// sidecar (`<stem>.deploy.json`) rather than from the host's record.
///
/// The host's record keeps twenty entries and rolls over; the mark beside the
/// media survives it and is updated when the parts are joined. Joining the two
/// is what lets the drawer point at the file a cut became — otherwise "it cut
/// two recordings" and the library's one continuous capture never meet.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CutCapture {
    /// The build that cut it, as the mark recorded at the time.
    pub version: String,
    /// Epoch ms of that cut (the mark's stamp, not the capture's start).
    pub at_ms: i64,
    pub file_path: String,
    pub title: String,
    /// > 1 means the airing's parts were joined into this ONE file.
    pub parts: usize,
    pub started_at: String,
}

/// Every library row whose own sidecar says a deploy cut it, newest cut first.
///
/// A row with no mark is an ordinary capture and never appears; a relative path
/// (a legacy row) is skipped rather than resolved against a root this function
/// does not have.
#[must_use]
pub fn cut_captures(rows: &[LibraryRecording]) -> Vec<CutCapture> {
    let mut out: Vec<CutCapture> = rows
        .iter()
        .filter_map(|row| {
            let path = std::path::Path::new(row.file_path.trim());
            if !path.is_absolute() {
                return None;
            }
            let mark = crate::media::read_deploy_cut_mark(path)?;
            if mark.version.trim().is_empty() {
                return None;
            }
            Some(CutCapture {
                version: mark.version,
                at_ms: mark.at_ms,
                file_path: row.file_path.clone(),
                title: row.title.clone().unwrap_or_default(),
                parts: mark.parts,
                started_at: row.started_at.clone(),
            })
        })
        .collect();
    out.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    out
}


/// \`version commit atMs\` — anything else (a half-written line, a stray blank)
/// is not an entry.
fn parse_deploy_version(line: &str) -> Option<DeployVersion> {
    let mut fields = line.split_whitespace();
    let version = fields.next()?.to_string();
    let commit = fields.next()?.to_string();
    let stamp: i64 = fields.next()?.parse().ok()?;
    let at_ms = if stamp > 0 && stamp < 1_000_000_000_000 {
        stamp * 1000
    } else {
        stamp
    };
    Some(DeployVersion { version, commit, at_ms })
}

/// How near a capture's start a recorded deploy must be to have cut it.
const DEPLOY_MARK_WINDOW_MS: i64 = 15 * 60_000;
/// A resumed capture starts AT the deploy — seconds — so a stamp this close is
/// evidence on its own. Wider than that the deploy must also have NAMED the
/// show, or an unrelated capture that happened to begin nearby would wear it.
const DEPLOY_MARK_EXACT_MS: i64 = 120_000;
/// Bounded like every other pass: a library of unmarked rows is not worth a
/// burst of writes on the launch that also owns the disk.
const MAX_MARKS_PER_PASS: usize = 20;

/// Give a capture the mark of the deploy that cut it.
///
/// Per-capture marks (`<stem>.deploy.json`) arrived with the resume path, so a
/// capture recorded before that has no account of its own interruption: the
/// library could only fall back to the nearest stamp in the host's deploy
/// record, and that record rolls over after twenty deploys. The row's own start
/// is the evidence — a resumed airing begins at the deploy — so this pass writes
/// the mark those rows should have carried. `dry_run` counts what it would write
/// and touches nothing.
#[must_use]
pub fn backfill_deploy_marks(
    app_data: &Path,
    recordings: &Path,
    rows: &[LibraryRecording],
    dry_run: bool,
) -> usize {
    let cuts: Vec<DeployCut> = read_deploy_cuts(app_data)
        .into_iter()
        .filter(|cut| cut.outcome == "cut" && !cut.version.trim().is_empty())
        .collect();
    if cuts.is_empty() {
        return 0;
    }
    let mut written = 0usize;
    for row in rows {
        if written >= MAX_MARKS_PER_PASS {
            break;
        }
        let media = capture_path(recordings, &row.file_path);
        if !media.is_file() || crate::media::read_deploy_cut_mark(&media).is_some() {
            continue;
        }
        let Some(started) = parse_iso_ms(&row.started_at) else {
            continue;
        };
        let title = normalize_name(row.title.as_deref().unwrap_or(""));
        let hit = cuts.iter().find(|cut| {
            let delta = (cut.at_ms - started).abs();
            delta <= DEPLOY_MARK_EXACT_MS
                || (delta <= DEPLOY_MARK_WINDOW_MS
                    && !title.is_empty()
                    && cut
                        .recordings
                        .iter()
                        .any(|named| normalize_name(named).starts_with(&title)))
        });
        let Some(cut) = hit else {
            continue;
        };
        if dry_run {
            written += 1;
            continue;
        }
        if crate::media::seed_deploy_cut_mark(&media, cut.version.trim(), cut.at_ms) {
            written += 1;
        }
    }
    written
}

/// Lowercase alphanumerics only: the record's rows are prose ("Duck Dynasty
/// (ION Plus) — ends 18:00") while the library holds the pipeline's own title.
fn normalize_name(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Run one pass. Pure with respect to the app handle (no events), so it is the
/// same code the worker, the command and the tests exercise.
pub fn run(
    store: &Store,
    recordings: &Path,
    app_data: &Path,
    dry_run: bool,
) -> Result<Value, String> {
    let now = now_ms();
    // Partial captures first: they are not failures the watcher could see (a
    // feed that ends makes ffmpeg exit 0), and once their rows say failed the
    // rest of this pass handles them like any other dead capture.
    let marked = mark_partials(store, recordings, dry_run);
    let partials_marked = marked.len();
    // Durable before anything else: the header's chip lives for ten minutes and
    // this process may restart, so About's "recent repairs" reads THIS file.
    if !dry_run && !marked.is_empty() {
        append_repair_log(app_data, &marked, now);
    }
    let partials: Vec<Value> = marked
        .iter()
        .map(|m| json!({ "title": m.title, "file": m.file }))
        .collect();
    let rows = store.recordings_list(MAX_ROWS)?;
    // A captured killed from OUTSIDE carries a post-mortem written before the
    // rules could name that death, so it gets rewritten here — rules only, no
    // model. A dry run changes nothing, so it reports nothing.
    let rediagnosed = if dry_run {
        0
    } else {
        refresh_kill_diagnoses(recordings, &rows)
    };
    let mut index = load_index(app_data);
    let mut handled: Vec<Value> = Vec::new();
    let mut skipped = 0usize;

    for row in rows.iter().filter(|row| is_failed(row)) {
        let key = handle_key(row);
        if index.handled.contains_key(&key) {
            skipped += 1;
            continue;
        }
        let media = capture_path(recordings, &row.file_path);
        // An old failure is history: a fresh install must not open issues
        // about last month's dead feeds.
        match parse_iso_ms(&row.started_at) {
            Some(started) if now - started > HORIZON_MS => {
                skipped += 1;
                continue;
            }
            None => {
                skipped += 1;
                continue;
            }
            _ => {}
        }
        let settled = std::fs::metadata(&media)
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| now - d.as_millis() as i64 > SETTLE_MS)
            // No file at all is settled by definition.
            .unwrap_or(true);
        if !settled {
            skipped += 1;
            continue;
        }

        let outcome = handle(store, recordings, app_data, row, &rows, dry_run)?;
        if !dry_run {
            index.handled.insert(key, outcome.clone());
        }
        handled.push(outcome);
    }

    // Airings that never happened. They have no library row and nothing to
    // diagnose, so the schedule row the engine closed out is both the evidence
    // and the blueprint for the next airing.
    let schedule_rows = store.dvr_list()?;
    let (missed, missed_rescheduled, missed_skipped) =
        run_missed(store, &schedule_rows, &mut index, dry_run);

    if !dry_run {
        save_index(app_data, &index)?;
    }

    let deleted = handled
        .iter()
        .filter(|outcome| {
            outcome["capture"]["deleted"] == json!(true)
                || outcome["capture"]["wouldDelete"] == json!(true)
        })
        .count();
    let kept = handled
        .iter()
        .filter(|outcome| outcome["capture"]["kept"] == json!(true))
        .count();
    let scheduled = handled
        .iter()
        .filter(|outcome| outcome["rescheduled"]["scheduled"] == json!(true))
        .count();
    let defects = handled
        .iter()
        .filter(|outcome| outcome["defect"]["needed"] == json!(true))
        .count();
    let total = handled.len();

    let note = if total == 0 && missed_rescheduled == 0 {
        let waiting = skipped + missed_skipped;
        if waiting > 0 {
            format!("Nothing to do: {waiting} failed capture(s) or missed airing(s) were already handled, already rebooked, or outside the recovery window.")
        } else {
            "No failed capture and no missed airing needs recovery.".to_string()
        }
    } else if dry_run {
        if total == 0 {
            format!(
                "Dry run: {missed_rescheduled} missed airing(s) would be put back on the schedule. Nothing was changed."
            )
        } else {
            format!(
                "Dry run: {total} failed capture(s) would be diagnosed, {defects} filed as defects, {deleted} cleared and {scheduled} rescheduled; {missed_rescheduled} missed airing(s) would be put back on the schedule. Nothing was changed."
            )
        }
    } else if total == 0 {
        format!("Put {missed_rescheduled} missed airing(s) back on the schedule.")
    } else {
        format!(
            "Handled {total} failed capture(s): {defects} defect(s) filed, {deleted} cleared, {kept} kept (real media), {scheduled} rescheduled; {missed_rescheduled} missed airing(s) rescheduled."
        )
    };

    // A partial marked a moment ago is the same work as a failure the watcher
    // caught, so it belongs in the sentence rather than in a second one.
    let note = match (partials_marked, dry_run) {
        (0, _) => note,
        (n, true) => format!(
            "{note} Dry run: {n} capture(s) look PARTIAL (their airing was never filled) and would be marked failed first."
        ),
        (n, false) => format!(
            "{note} {n} capture(s) looked PARTIAL and were marked failed first."
        ),
    };

    // Captures cut before per-capture marks existed: the host's deploy record
    // still knows which build interrupted them, so the library can say so.
    let marks_backfilled = if dry_run {
        0
    } else {
        backfill_deploy_marks(app_data, recordings, &rows, dry_run)
    };

    Ok(json!({
        "dryRun": dry_run,
        "captures": total,
        // Partial captures this pass identified from their schedule window —
        // captures whose feed simply ended, which no failure path could see.
        "partialsMarked": partials_marked,
        // …by name, so the header's "repaired" chip does not have to guess
        // which of the pass's `handled` rows it is talking about.
        "partialCaptures": partials,
        // Post-mortems corrected because their capture was killed from outside
        // rather than failing on the stream (see refresh_kill_diagnoses).
        "rediagnosed": rediagnosed,
        // Captures that had no per-capture mark and now carry the deploy that
        // cut them, read off the host's record (see backfill_deploy_marks).
        "marksBackfilled": marks_backfilled,
        "defects": defects,
        "deleted": deleted,
        "kept": kept,
        "rescheduled": scheduled,
        "missed": missed_rescheduled,
        "missedHandled": missed,
        // Failed captures and missed airings alike: what was looked at and
        // left alone (already handled, already rebooked, or too old).
        "skipped": skipped + missed_skipped,
        "handled": handled,
        "note": note,
    }))
}

// ---------------------------------------------------------------------------
// Background worker
// ---------------------------------------------------------------------------

/// Recover from failed captures in the background: a first pass two minutes
/// after launch, then every five. Missed airings are rebooked here too, so a
/// night lost to busy tuners is repaired without the user asking. The library
/// refreshes on `recovery://capture` when anything was handled.
pub fn spawn_worker(
    store: Arc<Store>,
    recordings: PathBuf,
    app_data: PathBuf,
    app: crate::AppHandle,
) {
    if std::env::var(ENV_OFF)
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    std::thread::Builder::new()
        .name("capture-recovery".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(FIRST_PASS_SECS));
            loop {
                match run(&store, &recordings, &app_data, false) {
                    Ok(value) => {
                        let handled = value.get("captures").and_then(Value::as_u64).unwrap_or(0)
                            + value.get("missed").and_then(Value::as_u64).unwrap_or(0);
                        if handled > 0 {
                            eprintln!("[recovery] {handled} capture(s)/missed airing(s) handled");
                            use tauri::Emitter;
                            if let Err(e) = app.emit("recovery://capture", value) {
                                eprintln!("[recovery] emit failed: {e}");
                            }
                        }
                    }
                    Err(error) => eprintln!("[recovery] {error}"),
                }
                std::thread::sleep(std::time::Duration::from_secs(TICK_SECS));
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Per-capture marks came after the resume path, so a capture cut before
    /// them had no account of its own interruption; the host's deploy record
    /// still knows which build cut it.
    #[test]
    fn a_capture_cut_before_marks_existed_gets_the_deploy_that_cut_it() {
        let dir = temp_dir("backfill");
        let media = dir.join("Duck_Dynasty__Duck_Dynasty_1793906520022.mp4");
        std::fs::write(&media, b"video").unwrap();
        let started = "2026-11-05T20:15:24Z";
        let cut_at = parse_iso_ms(started).unwrap() - 6_000;
        std::fs::write(
            dir.join("deploy-cuts.json"),
            serde_json::to_vec_pretty(&json!([{
                "atMs": cut_at,
                "host": "media-box",
                "version": "0.2.442",
                "unit": "thedorey-headless",
                "outcome": "cut",
                "recordings": ["Duck Dynasty (Duck Dynasty) — ends 21:00"],
            }]))
            .unwrap(),
        )
        .unwrap();
        let mut rec = row("Duck Dynasty", "", started);
        rec.file_path = media.to_string_lossy().into_owned();

        assert_eq!(
            backfill_deploy_marks(&dir, &dir, std::slice::from_ref(&rec), false),
            1
        );
        let mark = crate::media::read_deploy_cut_mark(&media)
            .expect("the capture carries the deploy that cut it");
        assert_eq!(mark.version, "0.2.442");
        assert_eq!(mark.at_ms, cut_at);
        // Idempotent: a mark already written is better evidence than a stamp.
        assert_eq!(
            backfill_deploy_marks(&dir, &dir, std::slice::from_ref(&rec), false),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_capture_no_deploy_cut_keeps_no_mark() {
        let dir = temp_dir("backfill-none");
        let media = dir.join("Shetland_20261105T150000Z.mp4");
        std::fs::write(&media, b"video").unwrap();
        std::fs::write(
            dir.join("deploy-cuts.json"),
            serde_json::to_vec_pretty(&json!([{
                "atMs": parse_iso_ms("2026-11-05T20:15:18Z").unwrap(),
                "version": "0.2.442",
                "outcome": "cut",
                "recordings": ["Duck Dynasty (Duck Dynasty) — ends 21:00"],
            }]))
            .unwrap(),
        )
        .unwrap();
        let mut rec = row("Shetland", "", "2026-11-05T15:00:00Z");
        rec.file_path = media.to_string_lossy().into_owned();
        assert_eq!(
            backfill_deploy_marks(&dir, &dir, std::slice::from_ref(&rec), false),
            0
        );
        assert!(crate::media::read_deploy_cut_mark(&media).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_version_ledger_reads_newest_first_and_keeps_only_real_lines() {
        let dir = temp_dir("deploy-versions");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("deploy-versions.txt"),
            "0.2.500 - 1794000000\n0.2.502 a67182d 1794355762\nbogus\n0.2.503 783e166 1794357129\n",
        )
        .unwrap();
        let versions = read_deploy_versions(&dir);
        // A line without a stamp is not a version; the seed line (no commit)
        // still is.
        assert_eq!(versions.len(), 3);
        assert_eq!(versions[0].version, "0.2.503");
        assert_eq!(versions[0].commit, "783e166");
        // Seconds become ms: the script writes \`date +%s\`.
        assert_eq!(versions[0].at_ms, 1_794_357_129_000);
        assert_eq!(versions[2].version, "0.2.500");
        assert_eq!(versions[2].commit, "-");
        std::fs::remove_dir_all(&dir).ok();
        // A box no deploy has touched has no file, which is an empty ledger.
        assert!(read_deploy_versions(&dir.join("missing")).is_empty());
    }

    #[test]
    fn the_library_names_the_file_a_deploy_cut_became() {
        let dir = temp_dir("cut-captures");
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("Bull__ION_1789000000001.mp4");
        std::fs::write(&media, b"media").unwrap();
        std::fs::write(
            dir.join("Bull__ION_1789000000001.deploy.json"),
            r#"{"version":"0.2.505","at_ms":1794363355000,"parts":3}"#,
        )
        .unwrap();
        let plain = dir.join("Ordinary__ION_1789000000002.mp4");
        std::fs::write(&plain, b"media").unwrap();

        let row = |path: &Path, title: &str| LibraryRecording {
            file_path: path.to_string_lossy().into_owned(),
            kind: "iptv".into(),
            title: Some(title.to_string()),
            channel: Some("ION".into()),
            started_at: "2026-11-10 17:00".into(),
            duration_seconds: Some(3600),
            size_bytes: Some(1024),
            container: Some("mp4".into()),
            status: Some("completed".into()),
            error: None,
            genre: None,
        };
        let cuts = cut_captures(&[row(&media, "Bull"), row(&plain, "Ordinary")]);
        // Only the marked capture is a deploy cut, and the join is visible.
        assert_eq!(cuts.len(), 1);
        assert_eq!(cuts[0].version, "0.2.505");
        assert_eq!(cuts[0].title, "Bull");
        assert_eq!(cuts[0].parts, 3);
        assert_eq!(cuts[0].at_ms, 1_794_363_355_000);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_repair_entry_names_the_build_and_the_unit_that_made_it() {
        // Read a week later, the process that wrote the entry has been restarted
        // by a deploy: the build is the only thing that dates the pass, and the
        // unit says which role the box was running when it happened.
        let app_data = temp_dir("repair-log-build");
        let marked = vec![MarkedPartial {
            title: "Bull".into(),
            file: "/rec/Bull.mp4".into(),
            note: "capture ended early — 21 min of video for a 60 min window".into(),
            cause: None,
        }];
        append_repair_log(&app_data, &marked, 7_000);
        let log = read_repair_log(&app_data);
        assert_eq!(log.len(), 1);
        assert_eq!(log[0]["version"], env!("CARGO_PKG_VERSION"));
        // The unit is whatever this process really runs under, or absent — never
        // an invented name.
        assert!(log[0]["unit"].is_null() || log[0]["unit"].as_str().is_some());
    }

    #[test]
    fn a_cgroup_table_names_a_unit_and_never_a_session_scope() {
        // v2 (this box) and v1 (the older layout) both end in the unit's own
        // path segment.
        assert_eq!(
            unit_from_cgroup(
                "0::/user.slice/user-1000.slice/user@1000.service/app.slice/thedorey-headless.service\n"
            )
            .as_deref(),
            Some("thedorey-headless.service")
        );
        // A session scope is not a unit: a desktop login says nothing about which
        // role the box was playing, so it is reported as nothing at all.
        assert_eq!(
            unit_from_cgroup("1:name=systemd:/user.slice/user-1000.slice/session-3.scope\n"),
            None
        );
        assert_eq!(unit_from_cgroup(""), None);
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-recovery-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn row(name: &str, error: &str, started_at: &str) -> LibraryRecording {
        LibraryRecording {
            file_path: format!("/recordings/{name}"),
            kind: "iptv".into(),
            title: Some("Bull".into()),
            channel: Some("ION Plus".into()),
            started_at: started_at.to_string(),
            duration_seconds: Some(3600),
            size_bytes: Some(0),
            container: Some("mp4".into()),
            status: Some("failed".into()),
            error: Some(error.into()),
            genre: None,
        }
    }

    fn backdate(path: &Path) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        let when = std::time::SystemTime::now() - std::time::Duration::from_secs(3_600);
        file.set_times(std::fs::FileTimes::new().set_modified(when))
            .unwrap();
    }

    /// A stored diagnosis, so a pass never needs a model.
    fn store_diagnosis(media: &Path, excerpt: Option<&str>) {
        let body = json!({
            "diagnosis": "Likely cause: the stream ended.\nEvidence:\n```\nnone\n```\nNext steps:\n- retry",
            "logExcerpt": excerpt,
            "logSource": null,
            "model": null,
            "generatedMs": 1,
            "kind": "capture",
            "error": "ffmpeg exited with an error",
        });
        std::fs::write(
            format!("{}.diagnosis.json", media.display()),
            body.to_string(),
        )
        .unwrap();
    }

    #[test]
    fn a_recorder_side_signature_is_a_defect_and_a_dead_feed_is_not() {
        let failed = row(
            "Bull_1.mp4",
            "ffmpeg exited with an error",
            "2026-10-20T12:00:00Z",
        );
        let ac3 = "Codec 'ac3' (86019) is not supported by the bitstream filter 'aac_adtstoasc'";
        let verdict = decision(&failed, &[failed.clone()], Some(ac3));
        assert!(verdict.needed, "our own arguments: {}", verdict.reason);
        assert!(
            verdict.reason.contains("recorder-side"),
            "{}",
            verdict.reason
        );

        let reset = row("Bull_2.mp4", "Error number -10054", "2026-10-20T12:00:00Z");
        let verdict = decision(&reset, &[reset.clone()], None);
        assert!(
            !verdict.needed,
            "one CDN reset is not a defect: {}",
            verdict.reason
        );
        assert!(
            verdict.reason.contains("external cause"),
            "{}",
            verdict.reason
        );
    }

    /// A repeat is systematic even when the log names a source-side cause —
    /// and only a repeat of the SAME show on the SAME channel counts.
    #[test]
    fn a_repeat_failure_owes_a_defect_even_without_a_signature() {
        let mut first = row(
            "Bull_1.mp4",
            "capture produced no data",
            "2026-10-19T12:00:00Z",
        );
        let mut other_show = row(
            "Nosey_1.mp4",
            "capture produced no data",
            "2026-10-19T13:00:00Z",
        );
        other_show.title = Some("Nosey".into());
        // Same show, different channel: not the same problem.
        let mut other_channel = row(
            "Bull_9.mp4",
            "capture produced no data",
            "2026-10-19T14:00:00Z",
        );
        other_channel.channel = Some("ION Mystery".into());
        let history = vec![first.clone(), other_show, other_channel];

        let failed = row(
            "Bull_2.mp4",
            "capture produced no data",
            "2026-10-20T12:00:00Z",
        );
        let verdict = decision(&failed, &history, None);
        assert!(verdict.needed, "{}", verdict.reason);
        assert!(verdict.reason.contains("2 times"), "{}", verdict.reason);

        // A failure that started BEFORE this one is history; the earliest of
        // the pair has nothing behind it and is not a defect.
        let earliest = decision(&first, &history, None);
        assert!(
            !earliest.needed,
            "the first failure of the pair: {}",
            earliest.reason
        );
    }

    /// The gap this pass now closes without anyone pressing anything: a feed
    /// that simply ended makes ffmpeg exit 0, so the row says `completed` and no
    /// failure path ever sees it. The worker marks it failed from its schedule
    /// window, then handles it like any other failure — and KEEPS the media,
    /// because this runs unattended (only the organizer's deliberate press
    /// clears a playable partial).
    #[test]
    fn the_worker_marks_and_recovers_a_partial_capture_nobody_reported() {
        let dir = temp_dir("partial");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let airing_start = now - 3 * 3_600_000;
        let media = root.join("Bull_ION_Plus_1793400000000.mp4");
        std::fs::write(&media, vec![9u8; (MIN_KEPT_BYTES + 1024) as usize]).unwrap();
        backdate(&media);
        // A stored post-mortem, so the pass needs no model (and no accident
        // that would make this test depend on Ollama being up).
        store_diagnosis(&media, None);
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull"),
                Some("ION Plus"),
                &crate::feed_briefing::iso_from_ms(airing_start),
                900, // 15 minutes of a one-hour airing
                (MIN_KEPT_BYTES + 1024) as i64,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(&media.to_string_lossy(), "completed", None)
            .unwrap();
        let scheduled = DvrSchedule {
            id: format!("IONTV.us:0:{airing_start}"),
            station_id: "IONTV.us".into(),
            program_id: 0,
            show_title: "Bull".into(),
            episode_title: None,
            description: None,
            channel_name: "ION Plus".into(),
            stream_url: "https://cdn.test/ion.m3u8".into(),
            start_time_ms: airing_start,
            end_time_ms: airing_start + 3_600_000,
            created_at_ms: airing_start - 600_000,
            status: "completed".into(),
            series_key: Some("IONTV.us::Bull".into()),
            file_path: Some(media.to_string_lossy().into_owned()),
            size_bytes: Some((MIN_KEPT_BYTES + 1024) as i64),
            error: None,
        };
        assert!(store.dvr_schedule(&scheduled).unwrap());

        // A dry run reports it and changes nothing.
        let dry = run(&store, &root, &app_data, true).unwrap();
        assert_eq!(dry["partialsMarked"], json!(1), "{dry}");
        // …by NAME: the chip that announces the repair reads these, not the
        // pass's ordinary failures.
        assert_eq!(dry["partialCaptures"][0]["title"], json!("Bull"), "{dry}");
        assert_eq!(
            store.recordings_list(10).unwrap()[0].status.as_deref(),
            Some("completed"),
            "a dry run marks nothing"
        );

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["partialsMarked"], json!(1), "{report}");
        assert_eq!(report["partialCaptures"][0]["title"], json!("Bull"), "{report}");
        assert_eq!(report["captures"], json!(1), "handled as a failure: {report}");
        assert_eq!(report["kept"], json!(1), "unattended, real media stays: {report}");
        assert_eq!(report["deleted"], json!(0), "{report}");
        assert!(media.is_file());
        let row = &store.recordings_list(10).unwrap()[0];
        assert_eq!(row.status.as_deref(), Some("failed"));
        assert!(
            row.error.as_deref().unwrap_or_default().contains("ended early"),
            "the row says what the recorder got wrong: {row:?}"
        );
        assert!(
            report["note"].as_str().unwrap_or_default().contains("looked PARTIAL"),
            "{report}"
        );
        // The repair outlives the header's ten-minute chip: About reads this.
        let log = read_repair_log(&app_data);
        assert_eq!(log.len(), 1, "one repair logged: {log:?}");
        assert_eq!(log[0]["title"], json!("Bull"));
        assert_eq!(log[0]["file"], json!(media.to_string_lossy()));
        assert!(
            log[0]["note"].as_str().unwrap_or_default().contains("ended early"),
            "the log carries the sentence the row got: {log:?}"
        );
        assert!(log[0]["atMs"].as_i64().unwrap_or(0) > 0, "{log:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A partial that was cut short because the APP stopped it says so in the
    /// repair log, in the same words the library row and the MCP tool use —
    /// "15 min of video for a 60 min window" alone reads like a dead feed.
    /// A capture that simply ended early keeps the bare sentence.
    #[test]
    fn a_repair_names_the_app_as_the_reason_when_it_cut_the_capture() {
        let dir = temp_dir("partial-outside");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let airing_start = now - 3 * 3_600_000;
        let kill = "capture produced no data (SIGKILL — no stderr at all: an external kill \
                    (an app restart or the OOM killer), not an ffmpeg error) (killed by signal 9)";
        let ended = root.join("Bull_ION_Plus_1793400000001.mp4");
        let killed = root.join("Bull_ION_Plus_1793400000002.mp4");
        for (i, (media, error)) in [
            (&ended, None),
            (&killed, Some(kill)),
        ]
        .into_iter()
        .enumerate()
        {
            // Two separate airings: the store dedupes a schedule on
            // (station, programme, start), so one night's rows must not look
            // alike.
            let start = airing_start + i as i64 * 3_600_000;
            std::fs::write(media, vec![9u8; (MIN_KEPT_BYTES + 1024) as usize]).unwrap();
            backdate(media);
            store_diagnosis(media, None);
            store
                .recordings_upsert(
                    &media.to_string_lossy(),
                    "iptv",
                    // Two shows, so both are judged (a show with a capture in
                    // flight is skipped, and a per-airing test would hide one).
                    Some(if error.is_some() { "Bull" } else { "NCIS" }),
                    Some("ION Plus"),
                    &crate::feed_briefing::iso_from_ms(start),
                    900,
                    (MIN_KEPT_BYTES + 1024) as i64,
                    "mp4",
                )
                .unwrap();
            // The recorder's own verdict, still 'completed' (ffmpeg exited 0) —
            // only the error note says the process was ended by a signal.
            store
                .recordings_mark_status(&media.to_string_lossy(), "completed", error)
                .unwrap();
            assert!(store
                .dvr_schedule(&DvrSchedule {
                    id: format!("IONTV.us:{i}:{start}"),
                    station_id: "IONTV.us".into(),
                    // Distinct programme ids: the store dedupes on
                    // (station, programme, start), and two airings of one night
                    // that looked identical would insert once.
                    program_id: i as i64,
                    show_title: if error.is_some() { "Bull" } else { "NCIS" }.into(),
                    episode_title: None,
                    description: None,
                    channel_name: "ION Plus".into(),
                    stream_url: "https://cdn.test/ion.m3u8".into(),
                    start_time_ms: start,
                    end_time_ms: start + 3_600_000,
                    created_at_ms: start - 600_000,
                    status: "completed".into(),
                    series_key: None,
                    file_path: Some(media.to_string_lossy().into_owned()),
                    size_bytes: Some((MIN_KEPT_BYTES + 1024) as i64),
                    error: None,
                })
                .unwrap());
        }

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["partialsMarked"], json!(2), "{report}");
        let log = read_repair_log(&app_data);
        let note = |title: &str| {
            log.iter()
                .find(|entry| entry["title"] == json!(title))
                .and_then(|entry| entry["note"].as_str().map(str::to_string))
                .unwrap_or_default()
        };
        let stopped = note("Bull");
        assert!(stopped.contains("ended early"), "{stopped}");
        assert!(
            stopped.contains("the app had stopped this capture from outside"),
            "the log names the app as the reason: {stopped}"
        );
        // The row carries the same sentence, so the library explains itself too.
        let row = store
            .recordings_list(10)
            .unwrap()
            .into_iter()
            .find(|row| row.title.as_deref() == Some("Bull"))
            .expect("the killed partial is still indexed");
        assert!(
            row.error.as_deref().unwrap_or_default().contains("from outside"),
            "{row:?}"
        );

        // A capture that merely ended early is not blamed on the app.
        let plain = note("NCIS");
        assert!(plain.contains("ended early"), "{plain}");
        assert!(!plain.contains("from outside"), "{plain}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The sidecar sweep reaches a capture the INDEX no longer describes:
    /// a joined airing keeps one row (whose error became "capture ended
    /// early") while the kept part still carries the sidecar written when it
    /// was killed. Without the disk half, that post-mortem keeps its guess
    /// forever.
    #[test]
    fn a_killed_captures_post_mortem_is_rewritten_even_without_a_row() {
        let dir = temp_dir("kill-sweep");
        let root = dir.join("recordings");
        let show = root.join("The Walking Dead");
        std::fs::create_dir_all(&show).unwrap();
        let media = show.join("Show_ep.mp4");
        std::fs::write(&media, vec![0u8; 4096]).unwrap();
        let killed = "ffmpeg exited with an error (SIGKILL — no stderr at all: an external kill \
                      (an app restart or the OOM killer), not an ffmpeg error)";
        // The stored record is a guess about a KILL (model-written), even though
        // no library row says so.
        let guessed = crate::failure_analysis::AutoDiagnosis {
            diagnosis: "Likely cause: a demuxer duration limit.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("llama3.2:3b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some(killed.into()),
        };
        std::fs::write(
            crate::failure_analysis::sidecar_path(&media),
            serde_json::to_string(&guessed).unwrap(),
        )
        .unwrap();

        assert_eq!(refresh_kill_diagnoses_on_disk(&root, MAX_REDIAGNOSES_PER_PASS), 1);
        let fixed = crate::failure_analysis::load(&media).expect("still readable");
        assert!(fixed.diagnosis.contains("stopped from outside"), "{}", fixed.diagnosis);
        assert_eq!(fixed.model, None);

        // Idempotent, and a rule-derived record is never rewritten again.
        assert_eq!(refresh_kill_diagnoses_on_disk(&root, MAX_REDIAGNOSES_PER_PASS), 0);

        // A capture that failed for its own reason is left as it was.
        let other = root.join("Other.mp4");
        std::fs::write(&other, vec![0u8; 64]).unwrap();
        let ac3 = crate::failure_analysis::AutoDiagnosis {
            diagnosis: "Likely cause: the AAC-only filter refused AC-3.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("llama3.2:3b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some("exit status 1".into()),
        };
        std::fs::write(
            crate::failure_analysis::sidecar_path(&other),
            serde_json::to_string(&ac3).unwrap(),
        )
        .unwrap();
        assert_eq!(refresh_kill_diagnoses_on_disk(&root, MAX_REDIAGNOSES_PER_PASS), 0);
        let untouched = crate::failure_analysis::load(&other).unwrap();
        assert_eq!(untouched.diagnosis, ac3.diagnosis);

        // The other family the sweep owns: a repair note or the library's
        // partial sentence, which a model answered with a story of its own
        // ("the demuxer failed to reference a short buffer"). A partial is not
        // a signal death, so this is the SECOND answer the sweep tries.
        let partial = show.join("Duck_Dynasty.mp4");
        std::fs::write(&partial, vec![0u8; 8192]).unwrap();
        let note = "capture ended early — 18 min of video for a 25 min window (source drop or app exit)";
        let guessed = crate::failure_analysis::AutoDiagnosis {
            diagnosis: "Likely cause: the demuxer failed to reference a short buffer.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("llama3.2:3b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some(note.into()),
        };
        std::fs::write(
            crate::failure_analysis::sidecar_path(&partial),
            serde_json::to_string(&guessed).unwrap(),
        )
        .unwrap();
        assert_eq!(refresh_kill_diagnoses_on_disk(&root, MAX_REDIAGNOSES_PER_PASS), 1);
        let fixed = crate::failure_analysis::load(&partial).unwrap();
        assert!(fixed.diagnosis.contains("PARTIAL"), "{}", fixed.diagnosis);
        assert_eq!(fixed.model, None, "the rules wrote this one");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The log is newest-first, capped, and a dry run writes nothing.
    #[test]
    fn the_repair_log_keeps_the_newest_and_ignores_a_dry_run() {
        let dir = temp_dir("repair-log");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");

        // A corrupt or absent file is an empty list, never a panic.
        assert!(read_repair_log(&app_data).is_empty());
        std::fs::create_dir_all(app_data.join("recovery")).unwrap();
        std::fs::write(app_data.join("recovery").join("repairs.json"), b"not json").unwrap();
        assert!(read_repair_log(&app_data).is_empty());

        // Fill it past the cap, then add one: the oldest fall off the end.
        let seeded: Vec<Value> = (0..REPAIR_LOG_MAX)
            .map(|i| json!({ "atMs": i as i64, "title": format!("Old {i}"), "file": "x.mp4", "note": "old" }))
            .collect();
        std::fs::write(
            app_data.join("recovery").join("repairs.json"),
            serde_json::to_vec(&seeded).unwrap(),
        )
        .unwrap();
        let marked = [MarkedPartial {
            title: "Bull".into(),
            file: "Bull.mp4".into(),
            note: "capture ended early — 21 min of video for a 60 min window".into(),
            cause: crate::failure_analysis::known_cause_sentence(Some(
                "capture ended early — 21 min of video for a 60 min window",
            )),
        }];
        append_repair_log(&app_data, &marked, 9_000);

        let log = read_repair_log(&app_data);
        assert_eq!(log.len(), REPAIR_LOG_MAX, "capped at {REPAIR_LOG_MAX}");
        assert_eq!(log[0]["title"], json!("Bull"), "newest first");
        assert_eq!(log[0]["atMs"], json!(9_000));
        // The entry answers "what broke?" without a post-mortem: a partial's
        // note is a signature the rules already know.
        assert!(
            log[0]["cause"]
                .as_str()
                .unwrap_or_default()
                .contains("PARTIAL of its airing"),
            "{}",
            log[0]
        );
        assert_eq!(log[REPAIR_LOG_MAX - 1]["title"], json!("Old 48"), "the tail is what fell off");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The deploy record is read newest-first whatever order the file is in,
    /// capped, and a corrupt one is empty — the same guarantees as the repair
    /// log, because it is read by a page (About) and by a separate process
    /// (the MCP child) that cannot see each other's memory.
    #[test]
    fn the_deploy_record_reads_newest_first_and_survives_a_corrupt_file() {
        let dir = temp_dir("deploy-cuts");
        std::fs::create_dir_all(&dir).unwrap();
        // Absent and corrupt are both an EMPTY record, never an error: a deploy
        // that could not write it must not make the question unanswerable.
        assert!(read_deploy_cuts(&dir).is_empty());
        std::fs::write(dir.join("deploy-cuts.json"), b"not json").unwrap();
        assert!(read_deploy_cuts(&dir).is_empty());

        // Out of order on purpose, with a CR on one row and an empty one, and
        // an unknown key from a newer script that an older build must ignore.
        std::fs::write(
            dir.join("deploy-cuts.json"),
            json!([
                { "atMs": 2_000, "host": "media-box", "version": "0.2.385",
                  "unit": "thedorey-headless", "outcome": "waited", "waitedSecs": 95,
                  "recordings": ["NCIS (WXYZ) — ends 18:05", "  "] },
                { "atMs": 9_000, "host": "media-box", "version": "0.2.387",
                  "unit": "thedorey-headless", "outcome": "cut", "waitedSecs": 0,
                  "recordings": ["Bull (ION) — ends 18:00\r"], "futureField": true },
                { "atMs": 6_000, "host": "media-box", "version": "0.2.386",
                  "unit": "thedorey-headless", "outcome": "none", "waitedSecs": 0,
                  "recordings": [] },
            ])
            .to_string(),
        )
        .unwrap();
        let cuts = read_deploy_cuts(&dir);
        assert_eq!(cuts.len(), 3);
        assert_eq!(cuts[0].version, "0.2.387", "newest first, whatever the file says");
        assert_eq!(cuts[1].outcome, "none", "a deploy that cut nothing is an entry too");
        assert_eq!(cuts[2].version, "0.2.385");
        // Rows are cleaned once, here, so About and the MCP tool agree.
        assert_eq!(cuts[0].recordings, vec!["Bull (ION) — ends 18:00".to_string()]);
        assert_eq!(cuts[2].recordings.len(), 1, "a blank row is not a capture");

        let seeded: Vec<Value> = (0..(DEPLOY_CUT_LOG_MAX + 4))
            .map(|i| json!({ "atMs": i as i64, "version": format!("0.2.{i}"),
                             "outcome": "none", "recordings": [] }))
            .collect();
        std::fs::write(
            dir.join("deploy-cuts.json"),
            serde_json::to_vec(&seeded).unwrap(),
        )
        .unwrap();
        let cuts = read_deploy_cuts(&dir);
        assert_eq!(cuts.len(), DEPLOY_CUT_LOG_MAX, "capped at {DEPLOY_CUT_LOG_MAX}");
        assert_eq!(cuts[0].version, format!("0.2.{}", DEPLOY_CUT_LOG_MAX + 3));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_content_bearing_failure_is_kept_while_an_empty_one_is_cleared() {
        let dir = temp_dir("clear");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let started = crate::feed_briefing::iso_from_ms(now - 3_600_000);

        // Two failed captures: one that never wrote a byte, one that wrote
        // half an hour of an hour-long programme.
        let empty = root.join("Bull_empty.mp4");
        std::fs::write(&empty, b"").unwrap();
        backdate(&empty);
        store_diagnosis(&empty, Some("Output file does not contain any stream"));
        let part = root.join("Bull_part.mp4");
        std::fs::write(&part, vec![7u8; (MIN_KEPT_BYTES + 1024) as usize]).unwrap();
        backdate(&part);
        store_diagnosis(&part, None);

        for media in [&empty, &part] {
            store
                .recordings_upsert(
                    &media.to_string_lossy(),
                    "iptv",
                    Some("Bull"),
                    Some("ION Plus"),
                    &started,
                    3600,
                    std::fs::metadata(media).unwrap().len() as i64,
                    "mp4",
                )
                .unwrap();
            store
                .recordings_mark_status(
                    &media.to_string_lossy(),
                    "failed",
                    Some("output file does not contain any stream"),
                )
                .unwrap();
        }

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["captures"], 2, "{report}");
        assert_eq!(report["kept"], 1, "{report}");
        assert_eq!(report["deleted"], 1, "{report}");

        let rows = store.recordings_list(10).unwrap();
        assert_eq!(rows.len(), 1, "the empty capture's row is gone: {rows:?}");
        assert!(rows[0].file_path.ends_with("Bull_part.mp4"));
        assert!(!empty.exists(), "the empty capture is deleted");
        assert!(
            part.exists(),
            "a 1 MiB+ capture is a recording, not a corpse"
        );
        assert!(
            !crate::failure_analysis::sidecar_path(&empty).exists(),
            "its diagnosis sidecar went with it"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The whole point: the next airing is scheduled again, and a second pass
    /// does not book it twice.
    #[test]
    fn the_next_airing_of_the_show_is_scheduled_again() {
        let dir = temp_dir("reschedule");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let started = crate::feed_briefing::iso_from_ms(now - 3_600_000);

        let media = root.join("Bull_failed.mp4");
        std::fs::write(&media, b"").unwrap();
        backdate(&media);
        store_diagnosis(&media, None);
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull"),
                Some("ION Plus"),
                &started,
                3600,
                0,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(
                &media.to_string_lossy(),
                "failed",
                Some("capture produced no data"),
            )
            .unwrap();

        // The schedule row that produced it, and the guide's next airing
        // (tomorrow, same station, same show).
        let original = DvrSchedule {
            id: format!("IONTV.us:0:{}", now - 3_600_000),
            station_id: "IONTV.us".into(),
            program_id: 0,
            show_title: "Bull".into(),
            episode_title: Some("Ep 4".into()),
            description: None,
            channel_name: "ION Plus".into(),
            stream_url: "https://cdn.test/ion.m3u8".into(),
            start_time_ms: now - 3_600_000,
            end_time_ms: now + 1_800_000,
            created_at_ms: now - 7_200_000,
            status: "failed".into(),
            series_key: Some("IONTV.us::Bull".into()),
            file_path: Some(media.to_string_lossy().into_owned()),
            size_bytes: Some(0),
            error: Some("capture produced no data".into()),
        };
        assert!(store.dvr_schedule(&original).unwrap());
        let next = now + 3_600_000;
        // "Bullrun" proves the lookup is an exact title match, not a prefix.
        let programs: Vec<crate::store::EpgProgramRow> = [
            ("Bull", next),
            ("Bullrun", next + 600_000),
            ("News", next + 1_800_000),
        ]
        .into_iter()
        .map(|(title, offset)| crate::store::EpgProgramRow {
            station_id: "IONTV.us".into(),
            start_ms: offset,
            end_ms: offset + 1_800_000,
            title: title.into(),
            description: None,
            category: Some("Drama".into()),
            episode_title: None,
            icon_url: None,
        })
        .collect();
        store
            .epg_replace_stations(&["IONTV.us".to_string()], &programs, "test")
            .unwrap();

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["rescheduled"], 1, "{report}");
        let scheduled = &report["handled"][0]["rescheduled"];
        assert_eq!(
            scheduled["title"], "Bull",
            "the exact title, not Bullrun: {scheduled}"
        );
        assert_eq!(scheduled["startMs"], next);

        let schedules = store.dvr_list().unwrap();
        assert_eq!(schedules.len(), 2, "{schedules:?}");
        let created = schedules
            .iter()
            .find(|row| row.status == "scheduled")
            .expect("the replacement row");
        assert_eq!(created.start_time_ms, next);
        assert_eq!(
            created.stream_url, "https://cdn.test/ion.m3u8",
            "the failed feed's own URL"
        );
        assert_eq!(created.series_key.as_deref(), Some("IONTV.us::Bull"));

        // Second pass: the capture is remembered, so nothing is booked twice.
        let again = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(again["captures"], 0, "{again}");
        assert_eq!(store.dvr_list().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A dry run touches neither the library nor the schedule.
    #[test]
    fn a_dry_run_changes_nothing() {
        let dir = temp_dir("dry");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let media = root.join("Bull_dry.mp4");
        std::fs::write(&media, b"").unwrap();
        backdate(&media);
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull"),
                Some("ION Plus"),
                &crate::feed_briefing::iso_from_ms(now - 3_600_000),
                3600,
                0,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(
                &media.to_string_lossy(),
                "failed",
                Some("capture produced no data"),
            )
            .unwrap();

        let report = run(&store, &root, &app_data, true).unwrap();
        assert_eq!(report["captures"], 1, "{report}");
        assert_eq!(
            report["handled"][0]["capture"]["wouldDelete"],
            json!(true),
            "{report}"
        );
        assert_eq!(report["deleted"], 1, "{report}");
        assert!(media.exists(), "a dry run keeps the file");
        assert_eq!(store.recordings_list(10).unwrap().len(), 1);
        assert!(!index_path(&app_data).exists(), "nothing remembered either");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A missed airing that has no library row yet — the row the engine closed
    /// out is its own blueprint.
    fn missed_row(now: i64, status: &str) -> DvrSchedule {
        DvrSchedule {
            id: format!("IONTV.us:0:{}", now - 3_600_000),
            station_id: "IONTV.us".into(),
            program_id: 0,
            show_title: "Bull".into(),
            episode_title: Some("Ep 4".into()),
            description: None,
            channel_name: "ION Plus".into(),
            stream_url: "https://cdn.test/ion.m3u8".into(),
            start_time_ms: now - 3_600_000,
            end_time_ms: now,
            created_at_ms: now - 7_200_000,
            status: status.into(),
            series_key: Some("IONTV.us::Bull".into()),
            file_path: None,
            size_bytes: None,
            error: Some("all 1 tuner(s) were in use".into()),
        }
    }

    fn airing(station: &str, title: &str, start_ms: i64) -> crate::store::EpgProgramRow {
        crate::store::EpgProgramRow {
            station_id: station.into(),
            start_ms,
            end_ms: start_ms + 3_600_000,
            title: title.into(),
            description: None,
            category: Some("Drama".into()),
            episode_title: Some("S6 E4".into()),
            icon_url: None,
        }
    }

    /// The case a failed-capture pass cannot see: a window that never started,
    /// so there is no library row, nothing to diagnose — and the show is still
    /// put back on the schedule.
    #[test]
    fn a_missed_airing_is_put_back_on_the_schedule() {
        let dir = temp_dir("missed");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();

        assert!(store.dvr_schedule(&missed_row(now, "missed")).unwrap());
        let next = now + 86_400_000;
        store
            .epg_replace_stations(
                &["IONTV.us".to_string()],
                &[airing("IONTV.us", "Bull", next)],
                "test",
            )
            .unwrap();

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["captures"], 0, "nothing failed to record");
        assert_eq!(report["missed"], 1, "{report}");

        let rows = store.dvr_list().unwrap();
        assert_eq!(rows.len(), 2, "{rows:?}");
        let booked = rows
            .iter()
            .find(|row| row.status == "scheduled")
            .expect("the next airing is booked");
        assert_eq!(booked.show_title, "Bull");
        assert_eq!(booked.start_time_ms, next);
        assert_eq!(
            booked.stream_url, "https://cdn.test/ion.m3u8",
            "the missed row's own stream is the blueprint"
        );
        assert_eq!(booked.series_key.as_deref(), Some("IONTV.us::Bull"));
        assert_eq!(
            booked.id,
            format!("IONTV.us:0:{next}"),
            "the web scheduler's own row shape"
        );

        // Second pass: remembered, so the same show is not booked twice.
        let again = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(again["missed"], 0, "{again}");
        assert_eq!(store.dvr_list().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The guide is re-collected on demand and may not carry the next airing
    /// yet: that must NOT write the miss off for good.
    #[test]
    fn a_missed_airing_with_no_guide_row_is_retried_on_a_later_pass() {
        let dir = temp_dir("missed-late-guide");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        assert!(store.dvr_schedule(&missed_row(now, "interrupted")).unwrap());

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["missed"], 0, "{report}");
        assert_eq!(
            report["missedHandled"][0]["scheduled"],
            json!(false),
            "the reason is reported, not hidden: {report}"
        );
        assert_eq!(report["skipped"], 0, "not skipped — waiting on the guide");

        // The guide arrives; the next pass books it without being asked again.
        let next = now + 3_600_000;
        store
            .epg_replace_stations(
                &["IONTV.us".to_string()],
                &[airing("IONTV.us", "Bull", next)],
                "test",
            )
            .unwrap();
        let again = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(again["missed"], 1, "{again}");
        assert_eq!(
            store
                .dvr_list()
                .unwrap()
                .iter()
                .filter(|row| row.status == "scheduled")
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live probe on real data: point THEDOREY_LIVE_DB at a COPY of the app
    /// database, then
    ///
    ///   cargo test --lib capture_recovery::tests::live_missed_rebooking -- --ignored --nocapture
    ///
    /// It runs a DRY pass over the real schedule rows and prints what each
    /// missed airing would do — the one thing a unit test cannot show is how
    /// the app's own guide and the app's own history line up. Writes nothing:
    /// a dry run neither diagnoses (no model), nor books, nor remembers.
    #[test]
    #[ignore = "live: reads a copy of the app DB (dry run, writes nothing)"]
    fn live_missed_rebooking() {
        let Ok(db) = std::env::var("THEDOREY_LIVE_DB") else {
            eprintln!("set THEDOREY_LIVE_DB to run this");
            return;
        };
        let store = Store::open(Path::new(&db)).expect("open the database copy");
        let app_data = std::env::temp_dir().join(format!("thedorey-live-recovery-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&app_data);
        // Any directory will do: a dry pass only looks at file mtimes, and
        // `recordings` is where the real captures live. Derive it from the
        // library rows themselves when the env var is not set.
        let recordings = std::env::var("THEDOREY_LIVE_RECORDINGS")
            .ok()
            .map(PathBuf::from)
            .or_else(|| {
                store
                    .recordings_list(1)
                    .ok()
                    .and_then(|rows| rows.first().cloned())
                    .and_then(|row| PathBuf::from(row.file_path).parent().map(Path::to_path_buf))
            })
            .unwrap_or_else(std::env::temp_dir);

        let report = run(&store, &recordings, &app_data, true).expect("a dry pass");
        eprintln!(
            "failed captures handled: {} · missed rebooked: {} · skipped: {}",
            report["captures"], report["missed"], report["skipped"]
        );
        let missed = report["missedHandled"].as_array().cloned().unwrap_or_default();
        eprintln!("missed airings considered: {}", missed.len());
        for row in &missed {
            eprintln!(
                "  {} on {} ({}) → scheduled={} {}",
                row["title"].as_str().unwrap_or("?"),
                row["channel"].as_str().unwrap_or("?"),
                crate::feed_briefing::iso_from_ms(row["startMs"].as_i64().unwrap_or(0)),
                row["scheduled"],
                row["reason"].as_str().unwrap_or("")
            );
        }
        assert!(
            !app_data.join("recovery").exists(),
            "a dry run must not write the handled index"
        );
        let _ = std::fs::remove_dir_all(&app_data);
    }

    /// Live probe on demand: fabricate a throwaway PARTIAL capture, run the real
    /// pass over it, and prove the repair log it writes is the one the app
    /// READS. Unlike the dry-run probe above nothing here reads the app DB —
    /// the library is a temp directory — so the only thing that can be "live"
    /// about it is the app-data directory:
    ///
    ///   THEDOREY_LIVE_APP_DATA=~/.local/share/com.thedorey.desktop \
    ///     cargo test --lib capture_recovery::tests::live_repair_log_round_trip \
    ///       -- --ignored --nocapture
    ///
    /// Without it the entry lands in a temp directory (a full, harmless check
    /// of the same code). With it the entry lands in the REAL
    /// `recovery/repairs.json`, so `recovery_repair_log` over the LAN, the MCP
    /// `repair_log` tool and About's "Recent repairs" all answer with it — the
    /// read path is what a unit test cannot exercise on the deployed box. The
    /// probe says which entry it added; delete that entry afterwards (it is
    /// evidence, not history, and the app would otherwise show a repair of a
    /// show that never existed).
    #[test]
    #[ignore = "live probe: fabricates a partial and writes its repair entry (THEDOREY_LIVE_APP_DATA targets the real log)"]
    fn live_repair_log_round_trip() {
        let dir = temp_dir("live-log");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let window_start = now - 3 * 3_600_000;
        let title = "Live Probe Partial";

        // A ONE-HOUR airing the recorder abandoned 21 minutes in: real bytes,
        // settled, and its own last write is the evidence (a duration of 0 is
        // what the library has for a fragmented MP4 cut short).
        let media = root.join("Live_Probe_Partial.mp4");
        std::fs::write(&media, vec![7u8; (MIN_KEPT_BYTES + 1024) as usize]).unwrap();
        let wrote_at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(
            (window_start + 21 * 60_000) as u64,
        );
        std::fs::OpenOptions::new()
            .write(true)
            .open(&media)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(wrote_at))
            .unwrap();
        store_diagnosis(&media, None);
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some(title),
                Some("PROBE"),
                &crate::feed_briefing::iso_from_ms(window_start),
                0,
                (MIN_KEPT_BYTES + 1024) as i64,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(&media.to_string_lossy(), "completed", None)
            .unwrap();
        assert!(store
            .dvr_schedule(&DvrSchedule {
                id: format!("probe.station:0:{window_start}"),
                station_id: "probe.station".into(),
                program_id: 0,
                show_title: title.into(),
                episode_title: None,
                description: None,
                channel_name: "PROBE".into(),
                stream_url: "https://cdn.test/probe.m3u8".into(),
                start_time_ms: window_start,
                end_time_ms: window_start + 3_600_000,
                created_at_ms: window_start - 600_000,
                status: "completed".into(),
                series_key: None,
                file_path: Some(media.to_string_lossy().into_owned()),
                size_bytes: Some((MIN_KEPT_BYTES + 1024) as i64),
                error: None,
            })
            .unwrap());

        let report = run(&store, &root, &app_data, false).expect("the pass runs");
        eprintln!(
            "partials marked: {} · captures handled: {} · rescheduled: {}",
            report["partialsMarked"], report["captures"], report["rescheduled"]
        );
        assert_eq!(report["partialsMarked"], json!(1), "{report}");
        assert_eq!(
            report["partialCaptures"][0]["title"],
            json!(title),
            "{report}"
        );
        let row = store
            .recordings_list(10)
            .unwrap()
            .into_iter()
            .find(|row| row.title.as_deref() == Some(title))
            .expect("the fabricated capture is in the library");
        assert_eq!(row.status.as_deref(), Some("failed"), "{row:?}");
        assert!(
            row.error.as_deref().unwrap_or_default().contains("ended early"),
            "the row carries the app's sentence: {row:?}"
        );

        let entry = read_repair_log(&app_data)
            .into_iter()
            .next()
            .expect("the pass logged its repair");
        eprintln!(
            "repair entry: {}",
            serde_json::to_string(&entry).unwrap_or_default()
        );
        assert_eq!(entry["title"], json!(title));
        assert!(entry["atMs"].as_i64().unwrap_or(0) > 0, "{entry}");

        // Optionally make it visible to the RUNNING app's own surfaces, which
        // is the half a unit test cannot reach: the command, About and the MCP
        // tool all read this one file.
        if let Ok(target) = std::env::var("THEDOREY_LIVE_APP_DATA") {
            let live = Path::new(target.trim());
            if !target.trim().is_empty() {
                let note = entry["note"].as_str().unwrap_or_default().to_string();
                let written = [MarkedPartial {
                    title: entry["title"].as_str().unwrap_or_default().to_string(),
                    file: entry["file"].as_str().unwrap_or_default().to_string(),
                    cause: crate::failure_analysis::known_cause_sentence(Some(&note)),
                    note,
                }];
                append_repair_log(live, &written, entry["atMs"].as_i64().unwrap_or_else(now_ms));
                let head = read_repair_log(live).into_iter().next().unwrap_or_default();
                assert_eq!(head["title"], json!(title), "the live log must lead with it");
                eprintln!(
                    "wrote the entry into the LIVE log at {}\n\
                     query it now (About → Connection & Storage → Recent repairs, or MCP `repair_log`), then delete this entry.",
                    repair_log_path(live).display()
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Last month's missed windows are history, not a queue.
    #[test]
    fn an_ancient_missed_airing_is_left_alone() {
        let dir = temp_dir("missed-old");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let now = now_ms();
        let old = now - 40 * 86_400_000;
        let mut row = missed_row(now, "missed");
        row.id = format!("IONTV.us:0:{old}");
        row.start_time_ms = old;
        row.end_time_ms = old + 3_600_000;
        assert!(store.dvr_schedule(&row).unwrap());
        store
            .epg_replace_stations(
                &["IONTV.us".to_string()],
                &[airing("IONTV.us", "Bull", now + 3_600_000)],
                "test",
            )
            .unwrap();

        let report = run(&store, &root, &app_data, false).unwrap();
        assert_eq!(report["missed"], 0, "{report}");
        assert_eq!(report["skipped"], 1, "{report}");
        assert_eq!(
            store.dvr_list().unwrap().len(),
            1,
            "nothing was booked for it"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
