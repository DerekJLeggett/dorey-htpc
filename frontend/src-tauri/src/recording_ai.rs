//! Automatic post-processing for finished captures.
//!
//! Every native recording gets its transcript, AI catalogue metadata
//! (tags/topics/people/ads), long summary, structured analysis and — for
//! video — a thumbnail without anyone pressing a button: the library only
//! DISPLAYS those results. Same shape as the podcast pipeline and the
//! automatic failure post-mortem: one app-wide lock, one capture at a time,
//! bounded work per pass, so an existing library drains in the background
//! instead of pinning the GPU in one go.
//!
//! Every stage is idempotent and file-driven, so a crash, a restart or a
//! capture that arrives mid-pass costs nothing:
//!
//! | stage     | "already done" evidence                        |
//! |-----------|------------------------------------------------|
//! | transcript| `<stem>.vtt` (+ `.txt`) beside the capture      |
//! | tags      | `<capture>.ai.json` with topics/tags/people     |
//! | summary   | `transcriptSummary` in the same document        |
//! | analysis  | `analysis` in the same document                 |
//! | thumbnail | `<capture>.ai.thumb.json` + `<stem>.thumb.jpg`   |
//!
//! `THEDOREY_RECORDING_AI=0` disables the whole pipeline (a zero-CPU or
//! no-model deployment keeps the library it had), and the documented
//! `THEDOREY_RADIO_STT=0` switch still silences the automatic transcription
//! this pipeline is built on.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::store::Store;

/// The shell is still reconciling rows (and, on an update, tidying caption
/// transcripts) right after launch, so the first pass waits.
const FIRST_PASS_DELAY: Duration = Duration::from_secs(120);
/// A capture finished within this window may still be recording.
const SETTLED_AFTER: Duration = Duration::from_secs(120);
/// Between passes: a finished capture is picked up within this window.
const PASS_INTERVAL: Duration = Duration::from_secs(180);
/// Rows looked at per pass, newest first.
const ROW_BUDGET: usize = 40;
/// Whisper batches per pass — each one can run for tens of minutes.
const STT_BUDGET: usize = 1;
/// Model runs per pass (tags, summary, analysis, thumbnail all count).
const MODEL_BUDGET: usize = 6;
/// A capture whisper cannot read (an unfinalized legacy mp4, an audio-less
/// stream) is not retried on every pass: it would eat the one batch each pass
/// has to spend, and the backlog behind it would never drain.
const STT_RETRY: Duration = Duration::from_secs(6 * 3600);
/// A wedged decode must not own the pipeline forever.
const STT_TIMEOUT: Duration = Duration::from_secs(120 * 60);
/// One pass at a time, app-wide.
static ENGINE: Mutex<()> = Mutex::new(());
/// Captures whose whisper pass failed, and when to try again.
static STT_COOLDOWN: Mutex<Vec<(PathBuf, std::time::Instant)>> = Mutex::new(Vec::new());

fn stt_cooling(media: &Path) -> bool {
    let Ok(mut entries) = STT_COOLDOWN.lock() else {
        return false;
    };
    let now = std::time::Instant::now();
    entries.retain(|(_, until)| *until > now);
    entries.iter().any(|(path, _)| path == media)
}

fn note_stt_failure(media: &Path) {
    if let Ok(mut entries) = STT_COOLDOWN.lock() {
        let until = std::time::Instant::now() + STT_RETRY;
        entries.retain(|(path, _)| path != media);
        entries.push((media.to_path_buf(), until));
    }
}

fn ai_wanted_for(setting: Option<&str>) -> bool {
    !matches!(setting, Some(v) if v == "0" || v.eq_ignore_ascii_case("false"))
}

pub fn ai_wanted() -> bool {
    ai_wanted_for(std::env::var("THEDOREY_RECORDING_AI").ok().as_deref())
}

/// Start the background pass loop. Called once from `setup`.
pub fn spawn_engine(store: Arc<Store>, dir: PathBuf, app: crate::AppHandle) {
    let _ = std::thread::Builder::new()
        .name("recording-ai".into())
        .spawn(move || {
            std::thread::sleep(FIRST_PASS_DELAY);
            loop {
                // Transcripts, summaries and thumbnails are the classic "do it
                // later" work: a pass that starts while a capture records, or
                // while somebody is waiting on the model, spends cores the
                // person in front of the TV can hear. The pass resumes on the
                // next tick, and every stage is idempotent.
                if crate::schedule::idle(&store) {
                    run_pass(&store, &dir, Some(&app));
                }
                std::thread::sleep(PASS_INTERVAL);
            }
        });
}

/// One sweep over the library. Every stage is resumable, so a pass that stops
/// early (budget, Ollama down, shutdown) simply continues next time.
pub fn run_pass(store: &Store, dir: &Path, app: Option<&crate::AppHandle>) {
    if !ai_wanted() || !crate::media::radio_stt_wanted() {
        return;
    }
    let Ok(_guard) = ENGINE.try_lock() else {
        return; // a pass is already running
    };
    let Ok(rows) = store.recordings_list(200) else {
        return;
    };
    let dir_str = dir.to_string_lossy();
    let mut budget = Budget {
        stt: STT_BUDGET,
        model: MODEL_BUDGET,
        ollama_down: false,
    };
    let mut touched = 0usize;
    for row in rows.iter().take(ROW_BUDGET) {
        // Only this install's own recordings: a library can point elsewhere
        // and those captures are not ours to write beside.
        if !row.file_path.starts_with(&*dir_str) {
            continue;
        }
        if row.size_bytes.unwrap_or(0) <= 0 {
            continue; // a failed capture wrote no media
        }
        let media = PathBuf::from(&row.file_path);
        if !media.is_file() || still_recording(&media) {
            continue;
        }
        if process_capture(
            &media,
            !row.kind.to_lowercase().starts_with("radio"),
            &mut budget,
        ) {
            touched += 1;
            emit(app, &media);
        }
        if budget.spent() {
            break;
        }
    }
    if touched > 0 {
        eprintln!("[recording_ai] {touched} capture(s) updated");
    }
}

struct Budget {
    stt: usize,
    model: usize,
    /// Ollama refused a connection this pass: stop asking (the next pass
    /// retries), instead of logging four failures per capture.
    ollama_down: bool,
}

impl Budget {
    fn spent(&self) -> bool {
        self.stt == 0 && self.model == 0
    }
}

fn still_recording(media: &Path) -> bool {
    std::fs::metadata(media)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .map(|age| age < SETTLED_AFTER)
        .unwrap_or(false)
}

/// Bring ONE capture up to date. Returns whether anything new was written
/// (the library only needs an event when it changed).
fn process_capture(media: &Path, is_video: bool, budget: &mut Budget) -> bool {
    let mut changed = ensure_transcript(media, budget);
    let text = transcript_text(media);
    if let Some(text) = text.filter(|t| !t.trim().is_empty()) {
        changed |= ensure_ai_document(media, &text, budget);
    }
    if is_video && budget.model > 0 && !budget.ollama_down {
        // Thumbnails are the one stage that needs a vision model; `ensure`
        // answers from the cache without touching Ollama once it exists.
        if crate::commands::load_thumbnail(media).is_none() {
            budget.model -= 1;
            match crate::commands::ensure_thumbnail(media, None) {
                Ok(_) => changed = true,
                Err(e) => note_model_error(budget, &e),
            }
        }
    }
    changed
}

/// Ensure `<stem>.vtt` + `<stem>.txt`, preferring the programme's own captions
/// (no model, no Python). A caption transcript in a language nobody asked for
/// is rebuilt under the current preference rather than kept: the library has
/// no button for that any more.
fn ensure_transcript(media: &Path, budget: &mut Budget) -> bool {
    if media.with_extension("vtt").is_file() {
        if !caption_language_drift(media) {
            return false;
        }
        eprintln!(
            "[recording_ai] {}: captions are not in the preferred language — rebuilding",
            media.display()
        );
        let _ = std::fs::remove_file(media.with_extension("vtt"));
        let _ = std::fs::remove_file(media.with_extension("txt"));
    }
    if crate::media::transcript_from_captions(media) {
        return true;
    }
    if budget.stt == 0 || !crate::media::stt_ready() || stt_cooling(media) {
        return false;
    }
    budget.stt -= 1;
    match crate::media::transcribe_media_now(media, STT_TIMEOUT) {
        Ok(text) if !text.trim().is_empty() => {
            eprintln!("[recording_ai] {}: transcribed", media.display());
            true
        }
        Ok(_) => {
            eprintln!(
                "[recording_ai] {}: whisper produced no text",
                media.display()
            );
            note_stt_failure(media);
            false
        }
        Err(e) => {
            eprintln!("[recording_ai] {}: {e}", media.display());
            note_stt_failure(media);
            false
        }
    }
}

/// Is a stored caption transcript in a language other than the preference?
/// Whisper transcripts are never rebuilt (they are what the audio says), and
/// `any` accepts whatever the channel sends.
fn caption_language_drift(media: &Path) -> bool {
    if crate::media::transcript_source_for(media) != Some("captions") {
        return false;
    }
    let pref = crate::media::caption_language();
    if pref == "any" || pref.is_empty() {
        return false;
    }
    match crate::media::transcript_language_for(media) {
        Some(lang) => !lang.eq_ignore_ascii_case(&pref),
        None => false,
    }
}

fn transcript_text(media: &Path) -> Option<String> {
    std::fs::read_to_string(media.with_extension("txt"))
        .ok()
        .filter(|t| !t.trim().is_empty())
}

/// Fill in the AI document's missing parts, one model run at a time. Each
/// result is written immediately, so a long capture interrupted between the
/// summary and the analysis keeps the summary.
fn ensure_ai_document(media: &Path, text: &str, budget: &mut Budget) -> bool {
    if budget.ollama_down {
        return false;
    }
    let existing = crate::commands::read_ai_meta(media);
    let mut doc = existing.clone().unwrap_or_default();
    let mut changed = false;

    // Tags/topics/people: the metadata prompt, skipped once it has produced
    // anything (a weak capture can legitimately yield an empty document, and
    // re-asking every pass is exactly the model churn that crashes
    // llama-server — the same rule the podcast chapters follow).
    let has_tags = !doc.topics.is_empty()
        || !doc.tags.is_empty()
        || !doc.people.is_empty()
        || doc.summary.is_some();
    if !has_tags && budget.model > 0 {
        budget.model -= 1;
        match crate::ollama::recording_metadata(text, None) {
            Ok(meta) => match crate::commands::write_ai_meta(media, meta) {
                Ok(saved) => {
                    doc = saved;
                    changed = true;
                }
                Err(e) => eprintln!("[recording_ai] {}: {e}", media.display()),
            },
            Err(e) => note_model_error(budget, &e),
        }
    }
    if doc.transcript_summary.is_none() && budget.model > 0 && !budget.ollama_down {
        budget.model -= 1;
        match crate::ollama::summarize_recording(text, None) {
            Ok(summary) => {
                doc.transcript_summary = Some(summary);
                changed |= persist(media, &doc);
            }
            Err(e) => note_model_error(budget, &e),
        }
    }
    if doc.analysis.is_none() && budget.model > 0 && !budget.ollama_down {
        budget.model -= 1;
        match crate::ollama::recording_task("analysis", text, None) {
            Ok(analysis) => {
                doc.analysis = Some(analysis);
                changed |= persist(media, &doc);
            }
            Err(e) => note_model_error(budget, &e),
        }
    }
    changed
}

fn persist(media: &Path, doc: &crate::ollama::RecordingAiMeta) -> bool {
    match crate::commands::write_ai_meta(media, doc.clone()) {
        Ok(_) => true,
        Err(e) => {
            eprintln!("[recording_ai] {}: {e}", media.display());
            false
        }
    }
}

/// A missing model or a stopped server is not a per-capture problem: note it
/// once and stop spending this pass's budget on it.
fn note_model_error(budget: &mut Budget, error: &str) {
    let lower = error.to_ascii_lowercase();
    if lower.contains("connect")
        || lower.contains("refused")
        || lower.contains("not running")
        || lower.contains("not reachable")
    {
        budget.ollama_down = true;
        eprintln!("[recording_ai] local AI unreachable — retrying next pass ({error})");
    } else {
        eprintln!("[recording_ai] model run failed: {error}");
    }
}

fn emit(app: Option<&crate::AppHandle>, media: &Path) {
    let Some(app) = app else {
        return;
    };
    use tauri::Emitter;
    let payload = serde_json::json!({ "filePath": media.to_string_lossy() });
    if let Err(e) = app.emit("recording://ai", payload) {
        eprintln!("[recording_ai] emit failed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-recording-ai-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// The pipeline's own switch is a plain env contract, like every other
    /// `THEDOREY_*` knob in this app (an unset variable means on).
    #[test]
    fn the_pipeline_can_be_switched_off() {
        assert!(ai_wanted_for(None));
        assert!(ai_wanted_for(Some("1")));
        assert!(!ai_wanted_for(Some("0")));
        assert!(!ai_wanted_for(Some("false")));
        assert!(!ai_wanted_for(Some("FALSE")));
    }

    /// A capture finished seconds ago is still being written; one from an
    /// hour ago is fair game.
    #[test]
    fn recently_written_captures_are_left_alone() {
        let dir = scratch("settled");
        let fresh = dir.join("Fresh.mp4");
        std::fs::write(&fresh, b"x").expect("write");
        assert!(still_recording(&fresh), "a just-written capture is skipped");

        let old = dir.join("Old.mp4");
        std::fs::write(&old, b"x").expect("write");
        let long_ago = std::time::SystemTime::now() - Duration::from_secs(3_600);
        let handle = std::fs::OpenOptions::new()
            .write(true)
            .open(&old)
            .expect("open");
        handle.set_modified(long_ago).expect("mtime");
        drop(handle);
        assert!(!still_recording(&old), "an hour-old capture is processed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only caption transcripts can drift out of the preference: a whisper
    /// transcript IS what the audio said, so it is never rebuilt.
    #[test]
    fn caption_language_drift_only_applies_to_captions() {
        let dir = scratch("drift");
        let media = dir.join("Show.mp4");
        std::fs::write(&media, b"x").expect("media");
        std::fs::write(
            media.with_extension("vtt"),
            "WEBVTT\n\n00:01.000 --> 00:02.000\nHola.\n\n",
        )
        .expect("vtt");

        crate::media::set_caption_language("en");
        // Whisper transcript (no source note): never a candidate.
        assert!(!caption_language_drift(&media));
        // Captions stamped Spanish, preference English → rebuild.
        std::fs::write(
            media.with_extension("vtt"),
            "WEBVTT\n\nNOTE thedorey-source: broadcast-captions\nNOTE thedorey-language: es\n\n\
             00:01.000 --> 00:02.000\nHola.\n\n",
        )
        .expect("vtt");
        assert!(caption_language_drift(&media));
        // The same file with the preference set to Spanish is fine, and `any`
        // accepts anything the channel broadcasts.
        crate::media::set_caption_language("es");
        assert!(!caption_language_drift(&media));
        crate::media::set_caption_language("any");
        assert!(!caption_language_drift(&media));
        crate::media::set_caption_language("en");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture whisper cannot read is put on a long cooldown instead of
    /// consuming the one batch every pass has — an unfinalized legacy mp4
    /// would otherwise block the backlog behind it forever.
    #[test]
    fn a_failed_whisper_pass_cools_down() {
        let dir = scratch("cooldown");
        let bad = dir.join("Unfinalized.mp4");
        std::fs::write(&bad, b"x").expect("media");
        let other = dir.join("Fine.mp4");
        std::fs::write(&other, b"x").expect("media");

        assert!(!stt_cooling(&bad));
        note_stt_failure(&bad);
        assert!(stt_cooling(&bad));
        assert!(
            !stt_cooling(&other),
            "one bad capture does not stall the rest"
        );
        // Recording the same failure again does not stack a second entry.
        note_stt_failure(&bad);
        let entries = STT_COOLDOWN.lock().unwrap();
        assert_eq!(entries.iter().filter(|(p, _)| p == &bad).count(), 1);
        drop(entries);
        if let Ok(mut entries) = STT_COOLDOWN.lock() {
            entries.clear(); // shared static: leave the next test a clean slate
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A connection failure ends the pass's model work; a model-specific
    /// failure (an uninstalled vision model) does not.
    #[test]
    fn a_dead_server_stops_the_pass_but_a_missing_model_does_not() {
        let mut budget = Budget {
            stt: 1,
            model: 2,
            ollama_down: false,
        };
        note_model_error(&mut budget, "vision model 'x' is not installed yet");
        assert!(!budget.ollama_down);
        note_model_error(
            &mut budget,
            "error sending request: tcp connect error: Connection refused",
        );
        assert!(budget.ollama_down);
    }
}
