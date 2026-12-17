//! Live closed-caption TRANSLATION for a running OTA TV session.
//!
//! The shell already decodes the station's own CEA-608/708 into
//! `<session>/cc.vtt` every few seconds (`media::spawn_caption_recorder`).
//! This module turns that track into a second WebVTT in a language the
//! viewer reads, using the local model — no cloud, no upload of the
//! programme.
//!
//! Three properties matter and are each deliberate:
//!
//!  * **Only new lines cost a model call.** The recorder REWRITES cc.vtt as
//!    the broadcast grows, so translating the file every poll would re-read
//!    the whole programme every 10 s. Cue texts live in a process-wide cache
//!    keyed by (target language, source text) and only unseen lines are sent,
//!    capped per call so one poll cannot turn into a minutes-long job.
//!  * **Cue times are the broadcast's own.** The output keeps cc.vtt's start/
//!    end stamps verbatim, so the translated track is frame-aligned with the
//!    video it is attached to. Sync is the PLAYER's job: it rides the HLS a
//!    few segments behind the live edge, which is the head start the caption
//!    recorder's tick plus the model's turn need. Nothing here ever pauses or
//!    buffers audio/video — they stay one stream, in step with each other.
//!  * **A cue is either translated or absent.** A half-translated track that
//!    silently shows the original language teaches the viewer nothing about
//!    whether translation is on, so the output carries only cues the model
//!    has actually answered.
//!
//! Language detection is not attempted: the prompt tells the model to copy a
//! line that is already in the target language unchanged, which is exactly
//! "translate if the programme is in a different language" without a
//! classifier that cannot see the audio.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

/// Languages the viewer can ask for: ISO-639-1 code → name used in prompts
/// (and in the `<track srclang>` the webview sets).
const LANGS: &[(&str, &str)] = &[
    ("en", "English"),
    ("es", "Spanish"),
    ("fr", "French"),
    ("de", "German"),
    ("pt", "Portuguese"),
    ("it", "Italian"),
    ("vi", "Vietnamese"),
    ("ar", "Arabic"),
    ("zh", "Chinese"),
    ("ko", "Korean"),
    ("ja", "Japanese"),
    ("ru", "Russian"),
    ("tl", "Tagalog"),
];

/// Cue lines per model call. A live tick adds a handful; this only matters
/// when translation was just switched on (the whole file is new) or after a
/// gap. Kept small on purpose: the first batch is what the viewer is about to
/// see, so it must land fast even on a slow box.
const BATCH_MAX: usize = 8;
/// …and bounded by CHARACTERS too, because caption lines are not equal: a
/// Spanish talk show emits 120-character roll-up cues, and eight of those are
/// several times the model output of eight short ones. Bench 2026-10-24: a
/// 4-line batch is ~3 s of inference on a 4B GPU model once the model is
/// loaded, so this budget is a couple of seconds of work, not a wall of text.
const BATCH_CHARS: usize = 520;

/// Remembered translations before the cache is cleared. A long broadcast
/// session produces a new line every few seconds, so this is ~2-3 hours of
/// programming; past it, forgetting everything costs one re-translation pass
/// instead of unbounded growth.
const CACHE_MAX: usize = 4000;

fn cache() -> &'static Mutex<HashMap<(String, String), String>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// One translation at a time. Two overlapping polls would both miss the
/// cache and pay for the same lines twice (and queue two model turns).
static BUSY: AtomicBool = AtomicBool::new(false);

/// Per-output-file fingerprints, so an unchanged cc.vtt is a no-op even when
/// the cache was cleared underneath it.
fn stamps() -> &'static Mutex<HashMap<String, (u64, u64)>> {
    static STAMPS: OnceLock<Mutex<HashMap<String, (u64, u64)>>> = OnceLock::new();
    STAMPS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Normalise a requested language to a supported ISO-639-1 code. An unknown
/// code falls back to English rather than producing a track whose label lies
/// about its contents.
pub fn normalize_language(code: &str) -> String {
    let base = code
        .trim()
        .to_ascii_lowercase()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_string();
    if LANGS.iter().any(|(c, _)| *c == base) {
        base
    } else {
        "en".to_string()
    }
}

fn language_name(code: &str) -> &'static str {
    LANGS
        .iter()
        .find(|(c, _)| *c == code)
        .map(|(_, name)| *name)
        .unwrap_or("English")
}

/// Source lines still needing the model, NEWEST FIRST.
///
/// The order is the point. cc.vtt is the whole session so far, and the video
/// rides a few segments behind the LIVE EDGE — so the cues that will be on
/// screen next are the last ones in the file, not the first. Translating
/// forward would spend the first turns on dialogue that already aired and
/// leave the viewer's current minute untranslated; going backwards fills the
/// track where playback actually is. (On a fresh session the two orders are
/// the same thing.) Duplicates collapse: one line is one translation however
/// many times the caption roll-up repeats it.
fn pending_texts(cues: &[(String, String, String)], lang: &str) -> Vec<String> {
    let guard = cache().lock().unwrap();
    let mut seen: Vec<String> = Vec::new();
    let mut chars = 0usize;
    for (_, _, text) in cues.iter().rev() {
        let key = (lang.to_string(), text.clone());
        if guard.contains_key(&key) || seen.iter().any(|t| t == text) {
            continue;
        }
        // Always take the first line (the newest cue must not be starved by a
        // long one before it), then respect both budgets.
        if !seen.is_empty() && (seen.len() >= BATCH_MAX || chars + text.len() > BATCH_CHARS) {
            break;
        }
        chars += text.len();
        seen.push(text.clone());
    }
    seen
}

/// Parse the model's JSON answer into line-for-line translations. Accepts
/// `{"t":[…]}` (the asked-for shape) and a bare array; missing entries come
/// back empty so the caller can leave those cues out rather than show the
/// wrong language.
fn parse_translations(raw: &str, want: usize) -> Vec<String> {
    let value = serde_json::from_str::<serde_json::Value>(raw.trim()).ok();
    let list = value.and_then(|v| {
        if let Some(arr) = v.as_array() {
            return Some(arr.clone());
        }
        ["t", "translations", "lines"]
            .iter()
            .find_map(|k| v.get(*k).and_then(|a| a.as_array().cloned()))
    });
    let mut out = vec![String::new(); want];
    for (i, item) in list.unwrap_or_default().iter().take(want).enumerate() {
        out[i] = match item {
            serde_json::Value::String(s) => s.trim().to_string(),
            other => other.as_str().unwrap_or("").trim().to_string(),
        };
    }
    out
}

fn remember(lang: &str, source: &str, translated: &str) {
    if translated.trim().is_empty() {
        return;
    }
    let mut guard = cache().lock().unwrap();
    if guard.len() >= CACHE_MAX {
        guard.clear();
    }
    guard.insert(
        (lang.to_string(), source.to_string()),
        translated.to_string(),
    );
}

/// Ask the model for `texts` in `lang`. One JSON turn, in order.
fn translate_batch(texts: &[String], lang: &str) -> Result<Vec<String>, String> {
    let target = language_name(lang);
    let system = format!(
        "You translate live TV closed captions into {target}. \
         Reply with JSON only: {{\"t\":[\"…\"]}} — exactly one line per input line, in order, \
         no commentary and no numbering. Translate meaning, not word for word; keep it short \
         enough to read on screen. Names, numbers and channel brands stay as they are. \
         A line that is already {target} is copied unchanged."
    );
    let user = serde_json::to_string(texts).map_err(|e| e.to_string())?;
    let model = crate::ollama::model_for("live");
    // Name the dependency in the error: the viewer's UI says "needs the local
    // model" rather than relaying an HTTP body, and the model's name is the
    // one thing that tells a stuck install from an offline one.
    let raw = crate::ollama::chat_json(&system, &user, Some(&model))
        .map_err(|e| format!("caption translation needs the local model ({model}): {e}"))?;
    let out = parse_translations(&raw, texts.len());
    if out.iter().all(|t| t.trim().is_empty()) {
        return Err("the local model returned no translations".into());
    }
    Ok(out)
}

/// The translated WebVTT body: broadcast times, translated lines only.
fn render_vtt(cues: &[(String, String, String)], lang: &str) -> String {
    let guard = cache().lock().unwrap();
    let mut out = String::from("WEBVTT\n\n");
    for (start, end, text) in cues {
        let Some(translated) = guard.get(&(lang.to_string(), text.clone())) else {
            continue; // not answered yet — better absent than in the wrong language
        };
        out.push_str(&format!("{start} --> {end}\n{translated}\n\n"));
    }
    out
}

/// Translate a live caption track into `out`. Returns whether the file was
/// (re)written. Cheap when nothing changed: the source's size+mtime is
/// fingerprinted per output file, so the poll that follows a finished
/// translation is a stat() and a comparison.
pub fn translate_track(source: &Path, out: &Path, lang: &str) -> Result<bool, String> {
    let meta = std::fs::metadata(source).map_err(|e| format!("no caption track yet: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let stamp = (meta.len(), mtime);
    let key = out.to_string_lossy().into_owned();
    {
        let guard = stamps().lock().unwrap();
        if out.is_file() && guard.get(&key) == Some(&stamp) {
            return Ok(false);
        }
    }
    let raw = std::fs::read_to_string(source).map_err(|e| e.to_string())?;
    let cues = crate::media::webvtt_cues(&raw);
    if cues.is_empty() {
        return Ok(false);
    }
    let pending = pending_texts(&cues, lang);
    if !pending.is_empty() {
        if BUSY.swap(true, Ordering::SeqCst) {
            return Ok(false); // a translation is already running; serve what we have
        }
        let answered = translate_batch(&pending, lang);
        BUSY.store(false, Ordering::SeqCst);
        let answered = answered?;
        for (text, translated) in pending.iter().zip(answered.iter()) {
            remember(lang, text, translated);
        }
    }
    let body = render_vtt(&cues, lang);
    if body.trim() == "WEBVTT" {
        return Ok(false); // nothing translated yet — leave any existing track alone
    }
    // Atomic rewrite: the webview polls this file and WebKitGTK would serve a
    // half-written body as an empty track.
    let tmp = out.with_extension("vtt.tmp");
    std::fs::write(&tmp, body.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, out).map_err(|e| e.to_string())?;
    stamps().lock().unwrap().insert(key, stamp);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cue(start: &str, text: &str) -> (String, String, String) {
        (
            start.to_string(),
            "00:00:09.000".to_string(),
            text.to_string(),
        )
    }

    /// Rewriting the whole track every poll must not re-translate the lines
    /// already answered — that is the difference between a caption tick and a
    /// model turn per cue.
    #[test]
    fn only_lines_never_translated_go_to_the_model() {
        remember("en", "Buenos días", "Good morning");
        let cues = vec![
            cue("00:00:01.000", "Buenos días"),
            cue("00:00:03.000", "¿Cómo estás?"),
            cue("00:00:05.000", "¿Cómo estás?"),
            cue("00:00:07.000", "Hasta luego"),
        ];
        let pending = pending_texts(&cues, "en");
        // Seen line skipped, the repeat collapsed, NEWEST first (the player
        // rides behind the live edge, so the tail is what it needs next).
        assert_eq!(
            pending,
            vec!["Hasta luego".to_string(), "¿Cómo estás?".to_string()]
        );
        // A different target language is a different job (the repeat is still
        // collapsed — it is one line to translate, shown twice).
        assert_eq!(pending_texts(&cues, "fr").len(), 3);
    }

    #[test]
    fn parse_translations_accepts_the_asked_shape_and_a_bare_array() {
        assert_eq!(
            parse_translations("{\"t\":[\"Hello\",\"How are you?\"]}", 2),
            vec!["Hello".to_string(), "How are you?".to_string()]
        );
        assert_eq!(
            parse_translations("[\"One\",\"Two\"]", 2),
            vec!["One".to_string(), "Two".to_string()]
        );
        // Short answer → the missing lines stay empty (omitted, not guessed).
        assert_eq!(
            parse_translations("{\"t\":[\"Only one\"]}", 2),
            vec!["Only one".to_string(), String::new()]
        );
        assert_eq!(parse_translations("nonsense", 1), vec![String::new()]);
    }

    /// The translated track keeps the BROADCAST's cue times (that is what
    /// keeps captions on the right frame) and carries only answered lines.
    #[test]
    fn rendered_track_keeps_broadcast_times_and_drops_untranslated_cues() {
        remember("es", "Good evening", "Buenas noches");
        let cues = vec![
            cue("00:00:01.000", "Good evening"),
            cue("00:00:04.000", "Not answered yet"),
        ];
        let vtt = render_vtt(&cues, "es");
        assert!(vtt.contains("00:00:01.000 --> 00:00:09.000\nBuenas noches"));
        assert!(!vtt.contains("Not answered yet"));
        assert!(!vtt.contains("00:00:04.000"));
    }

    /// LIVE check (ignored): translate a REAL caption track with the REAL
    /// local model. On the bench:
    ///   THEDOREY_LIVE_VTT=/path/to/<capture>.vtt THEDOREY_LIVE_LANG=es \
    ///   cargo test --lib live_translate -- --ignored --nocapture
    /// Prints the first translated cues and the wall-clock cost, which is the
    /// number that decides whether live translation keeps up.
    #[test]
    #[ignore = "needs a real caption track and a running Ollama"]
    fn live_translation_of_a_real_track() {
        let Ok(vtt) = std::env::var("THEDOREY_LIVE_VTT") else {
            return;
        };
        let lang = std::env::var("THEDOREY_LIVE_LANG").unwrap_or_else(|_| "es".into());
        let source = std::path::PathBuf::from(vtt);
        let out = source.with_file_name(format!("cc-live-{lang}.vtt"));
        let started = std::time::Instant::now();
        let wrote = translate_track(&source, &out, &lang).expect("translate");
        let body = std::fs::read_to_string(&out).unwrap_or_default();
        let cues = crate::media::webvtt_cues(&body);
        println!(
            "wrote={wrote} cues={} in {:?}",
            cues.len(),
            started.elapsed()
        );
        for (start, _end, text) in cues.iter().take(5) {
            println!("  {start}  {text}");
        }
        assert!(wrote, "nothing was written");
        assert!(!cues.is_empty(), "no translated cues came out");

        // STEADY STATE (the number that decides live usability): grow the
        // track by two cues — a caption tick — and translate again. The model
        // is loaded and every earlier line is cached, so this is what each
        // poll costs on air.
        let mut grown = std::fs::read_to_string(&source).unwrap_or_default();
        grown.push_str("\n01:00:00.000 --> 01:00:04.000\nSloane, here we go.\n\n");
        grown.push_str("01:00:04.000 --> 01:00:07.000\nTodo el mundo esta listo.\n");
        std::fs::write(&source, grown).expect("grow the track");
        let tick = std::time::Instant::now();
        let wrote_again = translate_track(&source, &out, &lang).expect("translate tick");
        let after = std::fs::read_to_string(&out).unwrap_or_default();
        println!(
            "tick wrote={wrote_again} in {:?} ({} cues before)",
            tick.elapsed(),
            cues.len()
        );
        assert!(wrote_again, "the tick added nothing");
        assert!(crate::media::webvtt_cues(&after).len() >= cues.len() + 2);
    }

    #[test]
    fn language_codes_normalise_and_unknown_codes_fall_back_to_english() {
        assert_eq!(normalize_language("ES"), "es");
        assert_eq!(normalize_language("pt-BR"), "pt");
        assert_eq!(normalize_language(" klingon "), "en");
        assert_eq!(language_name("vi"), "Vietnamese");
    }
}
