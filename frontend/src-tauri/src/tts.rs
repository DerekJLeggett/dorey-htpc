// On-box spoken answers for the voice assistant.
//
// `window.speechSynthesis` is absent or unusable in the Linux shell
// (WebKitGTK), so an assistant that can act but never answer aloud is half a
// feature. Every target OS ships a synthesiser — SAPI on Windows, `say` on
// macOS, speech-dispatcher/espeak on Linux — and none of them needs a model
// download, so the voice stays self-contained.
//
// The spoken text is model output, i.e. untrusted for shell purposes: it is
// capped, passed as an argument (macOS/Linux) or through an environment
// variable (Windows PowerShell has no argv-safe path once quoting enters),
// and never interpolated into a command string. The voice NAME is the user's
// choice, not model output, but it rides the same env-var path on Windows for
// the same reason.
//
// Voice names are OS-specific and human-facing ("Microsoft Zira Desktop"),
// so the picker lists what the OS reports and passes the name straight back;
// an unknown/removed voice falls back to the OS default rather than failing
// the answer.
//
// QUALITY lives in two places here, and neither is a different engine: the
// words handed over (`speech_text` — a synthesizer reads `**bold**` and a URL
// literally, which is the loudest thing wrong with the answers) and the pace
// they are read at (`THEDOREY_TTS_RATE`, because espeak's default is brisk for
// a voice coming from across a room).

use std::path::Path;
use std::process::Command;

use serde::Serialize;

/// A spoken answer is one or two sentences; anything longer is a transcript
/// read aloud, which is not what this is for (and would block the speaker).
const MAX_SPOKEN_CHARS: usize = 600;

/// A narrated briefing is a minute of news, not a chat reply, so it gets its
/// own (larger) cap. About four minutes of speech — far beyond the three-odd
/// sentences a briefing summary holds.
const MAX_NARRATION_CHARS: usize = 4000;

/// One installed synthesiser voice, as the OS names it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsVoice {
    /// What the picker shows ("Microsoft Zira Desktop", "English (America)").
    pub name: String,
    /// What goes back to the engine's command line — usually the name.
    ///
    /// espeak is the exception: its `--voices` table is whitespace-separated,
    /// so a name with a space in it is PRINTED with an underscore
    /// (`English_(America)`) and `-v` rejects exactly that spelling, while
    /// espeak-ng rejects legacy espeak's names and vice versa. The language
    /// code in the table's Language column (`en-us`) is accepted by both
    /// engines, so for espeak the id is the code, not the label.
    pub id: String,
    /// `en_US` / `en` when the engine reports one.
    pub locale: Option<String>,
}

/// Words per minute the synthesiser is asked for.
///
/// espeak's own default is 175, which is brisk for a voice coming from across a
/// room; the assistant's answers are often one sentence carrying a name, and a
/// slower reading is where a synthetic voice gets its clarity.
/// `THEDOREY_TTS_RATE` moves it. The bound is clamped because a rate outside it
/// is either unintelligible or still talking tomorrow.
const DEFAULT_RATE_WPM: u32 = 160;
const MIN_RATE_WPM: u32 = 80;
const MAX_RATE_WPM: u32 = 260;

/// Clamp an arbitrary words-per-minute figure into the range a voice stays
/// intelligible in.
fn clamp_rate(wpm: u32) -> u32 {
    wpm.clamp(MIN_RATE_WPM, MAX_RATE_WPM)
}

/// About's choice, applied for the life of the process (`0` = none, so a
/// deployment's `THEDOREY_TTS_RATE` still applies; About wins where it speaks).
static RATE_CHOICE: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn rate_wpm() -> u32 {
    let chosen = RATE_CHOICE.load(std::sync::atomic::Ordering::Relaxed);
    if chosen != 0 {
        return chosen;
    }
    std::env::var("THEDOREY_TTS_RATE")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .map(clamp_rate)
        .unwrap_or(DEFAULT_RATE_WPM)
}

/// Apply (or clear) About's rate for this process.
pub fn set_rate(rate: Option<u32>) {
    RATE_CHOICE.store(
        rate.map(clamp_rate).unwrap_or(0),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// Pref key holding About's spoken-word rate — per MACHINE, like the voice: the
/// narration runs with no webview open and the assistant answers on this box.
pub const RATE_PREF: &str = "tts_rate";

/// The stored rate, `None` when this machine has no choice of its own.
pub fn stored_rate(store: &crate::store::Store) -> Option<u32> {
    store
        .pref_get(RATE_PREF)
        .ok()
        .flatten()
        .and_then(|raw| raw.trim().parse::<u32>().ok())
        .map(clamp_rate)
}

/// What About shows: the stored choice, and the words a minute actually in
/// force (choice > `THEDOREY_TTS_RATE` > this app's default).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsRate {
    pub stored: Option<u32>,
    pub wpm: u32,
}

pub fn rate_state(store: &crate::store::Store) -> TtsRate {
    TtsRate {
        stored: stored_rate(store),
        wpm: rate_wpm(),
    }
}

/// Persist About's rate (blank clears it) and apply it at once, so the next
/// sentence speaks at the new pace without a restart.
pub fn store_rate(store: &crate::store::Store, rate: Option<u32>) -> Result<(), String> {
    let rate = rate.map(clamp_rate);
    store.pref_set(
        RATE_PREF,
        rate.map(|v| v.to_string()).unwrap_or_default().as_str(),
    )?;
    set_rate(rate);
    Ok(())
}

/// SAPI's `Rate` is an ordinal (-10..10, positive is FASTER), not words per
/// minute, so the chosen rate is mapped around this app's default: 160 wpm is
/// 0, every 40 wpm slower is one step.
#[cfg(any(windows, test))]
fn sapi_rate(wpm: u32) -> i32 {
    ((DEFAULT_RATE_WPM as i32 - wpm as i32) / 40).clamp(-10, 10)
}

/// A word nobody wants to hear read out: a URL.
fn is_url(word: &str) -> bool {
    let word = word.trim_matches(|c: char| !c.is_alphanumeric() && c != ':' && c != '/' && c != '.');
    word.starts_with("http://") || word.starts_with("https://") || word.starts_with("www.")
}

/// The words, with the reading markup taken out.
///
/// Everything this app speaks was written to be READ: a model answers in
/// Markdown (`**bold**`, headings, bullets, `code`), a briefing links its
/// sources, and the shapes of those differences all arrive at the synthesiser.
/// It reads them literally — "asterisk asterisk bull" — and that is the loudest
/// thing wrong with a synthetic voice, before any question of which voice it
/// is. The rules below are the shapes this app really produces, not a Markdown
/// implementation.
pub fn speech_text(text: &str) -> String {
    // URLs first: they are whole tokens, and one of them can be longer than the
    // sentence it sits in.
    let without_urls = text
        .split_whitespace()
        .filter(|word| !is_url(word))
        .collect::<Vec<_>>()
        .join(" ");

    let mut plain = String::with_capacity(without_urls.len());
    let mut chars = without_urls.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            // Emphasis, inline code and strikethrough markers.
            '*' | '_' | '`' | '~' => {}
            // A link keeps its words and drops its target.
            '[' => {
                let mut words = String::new();
                let mut closed = false;
                for c in chars.by_ref() {
                    if c == ']' {
                        closed = true;
                        break;
                    }
                    words.push(c);
                }
                if closed && chars.peek() == Some(&'(') {
                    chars.next();
                    for c in chars.by_ref() {
                        if c == ')' {
                            break;
                        }
                    }
                    plain.push_str(&words);
                } else {
                    plain.push('[');
                    plain.push_str(&words);
                    if closed {
                        plain.push(']');
                    }
                }
            }
            // A heading or quote marker is punctuation to a reader, noise to an
            // engine.
            '#' | '>' if matches!(plain.chars().last(), None | Some(' ')) => {}
            '#' if chars.peek().is_some_and(|c| c.is_ascii_digit()) => {
                plain.push_str(" number ")
            }
            '&' => plain.push_str(" and "),
            '%' => plain.push_str(" percent"),
            '|' => plain.push_str(", "),
            '—' | '–' => plain.push_str(", "),
            '…' => plain.push_str(". "),
            '‘' | '’' => plain.push('\''),
            '“' | '”' => plain.push('"'),
            // Emoji and box drawing are marks, not words.
            c if !c.is_ascii() && !c.is_alphanumeric() && !c.is_whitespace() => {}
            c => plain.push(c),
        }
    }

    // One space between words: a line break in a briefing is not a paragraph
    // break to a voice, and the doubled spaces a stripped marker leaves behind
    // are read as a pause.
    let mut out = String::with_capacity(plain.len());
    let mut pending_space = false;
    for c in plain.chars() {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(c);
    }
    out.trim().to_string()
}

/// Cut to `cap` characters without landing mid-word, preferring a full stop.
///
/// A spoken answer that stops in the middle of a word reads as a broken engine;
/// one that stops after a sentence reads as a short answer.
fn capped_at_boundary(text: &str, cap: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= cap {
        return text.to_string();
    }
    let head: String = text.chars().take(cap).collect();
    let floor = head.len() * 2 / 3;
    let cut = match head.rfind(|c: char| matches!(c, '.' | '!' | '?')) {
        Some(at) if at >= floor => at + 1,
        _ => head.rfind(' ').unwrap_or(head.len()),
    };
    head[..cut].trim_end().to_string()
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let out = crate::media::no_console(Command::new(program))
        .args(args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn spawn_detached(mut cmd: Command, what: &str) -> Result<(), String> {
    let mut child = crate::media::no_console(cmd)
        .spawn()
        .map_err(|e| format!("{what} unavailable: {e}"))?;
    // An engine that refuses its arguments (an unknown voice name) exits
    // almost at once, and a detached spawn cannot see that — the answer just
    // never sounds. Give the child a moment to make that failure visible; a
    // clip that really is this short exits 0, which is still a success. The
    // caller then retries with a safer voice instead of going silent.
    std::thread::sleep(std::time::Duration::from_millis(150));
    if let Ok(Some(status)) = child.try_wait() {
        if !status.success() {
            return Err(format!("{what} failed: {status}"));
        }
        return Ok(());
    }
    // Speak asynchronously: the command must return while the sentence is
    // still being read, and the child must still be reaped.
    let pid = child.id();
    // A new reading replaces the previous one rather than talking over it.
    stop();
    *SPEAKING_PID.lock().unwrap_or_else(|e| e.into_inner()) = Some(pid);
    std::thread::spawn(move || {
        let _ = child.wait();
        let mut slot = SPEAKING_PID.lock().unwrap_or_else(|e| e.into_inner());
        if *slot == Some(pid) {
            *slot = None;
        }
    });
    Ok(())
}

/// Pid of the synthesiser process currently reading aloud, if any.
static SPEAKING_PID: std::sync::Mutex<Option<u32>> = std::sync::Mutex::new(None);

/// Stop the reading started by `speak`. Returns whether one was running.
pub fn stop() -> bool {
    let pid = SPEAKING_PID
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let Some(pid) = pid else { return false };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("kill");
        c.arg(pid.to_string());
        c
    };
    cmd.stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    crate::media::no_console(cmd).status().is_ok()
}

/// `Name|locale` lines from the Windows SAPI probe.
fn parse_pipe_voices(text: &str) -> Vec<TtsVoice> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                return None;
            }
            let (name, locale) = line.split_once('|').unwrap_or((line, ""));
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            Some(TtsVoice {
                name: name.to_string(),
                id: name.to_string(),
                locale: (!locale.trim().is_empty()).then(|| locale.trim().to_string()),
            })
        })
        .collect()
}

/// `say -v ?` pads the name, then prints `en_US`, then `# comment`.
fn is_locale(token: &str) -> bool {
    let b = token.as_bytes();
    b.len() == 5
        && b[0].is_ascii_lowercase()
        && b[1].is_ascii_lowercase()
        && b[2] == b'_'
        && b[3].is_ascii_uppercase()
        && b[4].is_ascii_uppercase()
}

fn parse_say_voices(text: &str) -> Vec<TtsVoice> {
    text.lines()
        .filter_map(|line| {
            let tokens: Vec<&str> = line.split_whitespace().collect();
            let idx = tokens.iter().position(|t| is_locale(t))?;
            let name = tokens[..idx].join(" ");
            if name.is_empty() {
                return None;
            }
            Some(TtsVoice {
                id: name.clone(),
                name,
                locale: Some(tokens[idx].to_string()),
            })
        })
        .collect()
}

/// `espeak-ng --voices`: `Pty Language Age/Gender VoiceName File …`.
///
/// The VoiceName column is a LABEL, not an argument: espeak writes spaces as
/// underscores there, and `-v English_(America)` fails while the label's real
/// form is only understood by espeak-ng. The Language column is the id (see
/// [`TtsVoice::id`]); rows sharing a language (legacy espeak ships `fa` twice,
/// espeak-ng `yue` twice) collapse to the first, since two options with one id
/// would select the same voice.
fn parse_espeak_voices(text: &str) -> Vec<TtsVoice> {
    let mut out: Vec<TtsVoice> = Vec::new();
    for line in text.lines() {
        if line.starts_with("Pty") {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 4 {
            continue;
        }
        let (id, label) = (tokens[1], tokens[3].replace('_', " "));
        if id.is_empty() || label.is_empty() || out.iter().any(|v| v.id == id) {
            continue;
        }
        out.push(TtsVoice {
            name: label,
            id: id.to_string(),
            locale: None,
        });
    }
    out
}

/// Voice arguments to try for one chosen voice, most specific first.
///
/// A stored voice can be stale, or have been picked while the other engine was
/// the one listing voices — the two tables disagree (`english-us` vs
/// `English_(America)` for the same voice). So the name is tried as given,
/// then with the table's underscores turned back into spaces, and finally with
/// NO voice: a briefing read in the default voice beats one that never plays.
fn voice_args(voice: Option<&str>) -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = Vec::new();
    if let Some(voice) = voice {
        out.push(Some(voice.to_string()));
        if voice.contains('_') {
            out.push(Some(voice.replace('_', " ")));
        }
    }
    out.push(None);
    out
}

/// Does the engine exist at all? Only asked on the failure path, to tell a
/// missing package from a refused voice.
#[cfg(all(unix, not(target_os = "macos")))]
fn engine_present(program: &str) -> bool {
    crate::media::no_console(Command::new(program))
        .arg("--version")
        .output()
        .is_ok()
}

/// Voices the OS reports, deduplicated by name. Empty when the engine cannot
/// list them (spd-say, a headless box) — the picker then hides.
pub fn voices() -> Vec<TtsVoice> {
    #[cfg(windows)]
    {
        const SCRIPT: &str = "Add-Type -AssemblyName System.Speech; \
$v = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
$v.GetInstalledVoices() | ForEach-Object { \"$($_.VoiceInfo.Name)|$($_.VoiceInfo.Culture.Name)\" }";
        let Some(out) = command_output(
            "powershell",
            &["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
        ) else {
            return Vec::new();
        };
        return parse_pipe_voices(&out);
    }

    #[cfg(target_os = "macos")]
    {
        return command_output("say", &["-v", "?"])
            .map(|out| parse_say_voices(&out))
            .unwrap_or_default();
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for program in ["espeak-ng", "espeak"] {
            if let Some(out) = command_output(program, &["--voices"]) {
                let voices = parse_espeak_voices(&out);
                if !voices.is_empty() {
                    return voices;
                }
            }
        }
        return Vec::new();
    }

    #[cfg(not(any(windows, unix)))]
    {
        Vec::new()
    }
}

/// Pref key holding the chosen synthesiser voice. It is per MACHINE, not per
/// profile (a voice describes the box), and the shell keeps a copy so work it
/// does without a webview — the briefing narration — speaks with the same
/// voice the assistant answers in.
pub const VOICE_PREF: &str = "tts_voice";

/// The stored voice, `None` for the OS default.
pub fn stored_voice(store: &crate::store::Store) -> Option<String> {
    store
        .pref_get(VOICE_PREF)
        .ok()
        .flatten()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Persist the About "Spoken voice" choice (blank clears it).
pub fn store_voice(store: &crate::store::Store, voice: Option<&str>) -> Result<(), String> {
    store.pref_set(VOICE_PREF, voice.map(str::trim).unwrap_or(""))
}

/// Optional NEURAL voice: `THEDOREY_PIPER_VOICE` is a piper `.onnx` model and
/// `THEDOREY_PIPER` (default `piper` on PATH) the binary that speaks through
/// it. Unset means the OS synthesiser, which is what every install already has.
/// `None` for an unset or blank model.
fn piper_model_from(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn piper_model() -> Option<String> {
    piper_model_from(std::env::var("THEDOREY_PIPER_VOICE").ok().as_deref())
}

fn piper_program() -> String {
    std::env::var("THEDOREY_PIPER")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "piper".to_string())
}

/// The piper argv for one clip: text arrives on stdin, WAV lands at `path`.
fn piper_args(model: &str, path: &Path) -> Vec<String> {
    vec![
        "--model".to_string(),
        model.to_string(),
        "--output_file".to_string(),
        path.to_string_lossy().to_string(),
    ]
}

/// Speak `text` into `path` with piper, waiting for the clip to be written.
///
/// The file is checked like `run_writer`'s: a 44-byte RIFF header is an empty
/// clip, not a narration, and the caller must fall back rather than serve it.
fn piper_to_file(text: &str, model: &str, path: &Path) -> Result<(), String> {
    use std::io::Write;
    let mut child = crate::media::no_console(Command::new(piper_program()))
        .args(piper_args(model, path))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("piper unavailable: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("piper stdin: {e}"))?;
    }
    let out = child.wait_with_output().map_err(|e| format!("piper: {e}"))?;
    if !out.status.success() {
        let mut detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
        detail.truncate(300);
        return Err(if detail.is_empty() {
            "piper failed".to_string()
        } else {
            format!("piper failed: {detail}")
        });
    }
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size <= 44 {
        return Err("piper wrote no audio".into());
    }
    Ok(())
}

/// A fresh temp clip path for one spoken answer.
#[cfg(all(unix, not(target_os = "macos")))]
fn temp_clip_path() -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU32, Ordering};
    static SEQ: AtomicU32 = AtomicU32::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("thedorey-tts-{}-{n}.wav", std::process::id()))
}

/// Remove piper's spent clips: a player may still hold the last one, so only
/// clips older than a minute go.
#[cfg(all(unix, not(target_os = "macos")))]
fn sweep_tts_temp() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("thedorey-tts-") {
            continue;
        }
        let fresh = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|at| now.duration_since(at).ok())
            .is_some_and(|age| age.as_secs() < 60);
        if !fresh {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Play a WAV clip with whatever player this box has, detached like the
/// synthesisers are so the caller returns while it is read.
#[cfg(all(unix, not(target_os = "macos")))]
fn play_file(path: &Path) -> Result<(), String> {
    let mut last = String::from("no audio player found");
    for program in ["ffplay", "paplay", "aplay"] {
        let mut cmd = Command::new(program);
        if program == "ffplay" {
            cmd.args(["-nodisp", "-autoexit", "-loglevel", "quiet"]);
        }
        cmd.arg(path);
        match spawn_detached(cmd, program) {
            Ok(()) => return Ok(()),
            Err(e) => {
                // A player that EXISTS and refused the clip is not something
                // another player fixes.
                if !e.contains(" unavailable: ") {
                    return Err(e);
                }
                last = e;
            }
        }
    }
    Err(last)
}

/// Write `text` spoken in `voice` to `path` as RIFF/WAVE, blocking until the
/// synthesiser has finished and closed the file.
///
/// This is the off-line sibling of `speak`: same engines, but the audio has to
/// land on disk for a `<audio>` element to play it, so the child is awaited
/// and its exit status is checked (a failed run must never leave a file that
/// the UI treats as ready).
pub fn synthesize_to_file(text: &str, voice: Option<&str>, path: &Path) -> Result<(), String> {
    let text = capped_at_boundary(&speech_text(text), MAX_NARRATION_CHARS);
    let wpm = rate_wpm().to_string();
    if text.is_empty() {
        return Err("nothing to narrate".into());
    }
    let voice = voice.map(str::trim).filter(|v| !v.is_empty());
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("narration dir: {e}"))?;
    }

    // A neural voice, when one is installed, for the long readings where the
    // difference is worth an extra process: piper writes the WAV the webview
    // plays, so this path needs no player and no shell.
    if let Some(model) = piper_model() {
        match piper_to_file(&text, &model, path) {
            Ok(()) => {
                eprintln!("[tts] narrated with piper ({model})");
                return Ok(());
            }
            // A configured piper that cannot run is not a reason to be silent.
            Err(e) => eprintln!("[tts] piper: {e} — using the OS voice"),
        }
    }

    #[cfg(windows)]
    {
        // SAPI through PowerShell, text AND path in the ENVIRONMENT for the
        // same reason `speak` does it: model output in a `-Command "..."`
        // string is command injection. `SetOutputToWaveFile` writes a PCM WAV
        // regardless of the extension; `Dispose` flushes and closes it.
        const SCRIPT: &str = "Add-Type -AssemblyName System.Speech; \
$v = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
if ($env:THEDOREY_TTS_VOICE) { try { $v.SelectVoice($env:THEDOREY_TTS_VOICE) } catch {} }; \
if ($env:THEDOREY_TTS_RATE) { $v.Rate = [int]$env:THEDOREY_TTS_RATE }; \
$v.SetOutputToWaveFile($env:THEDOREY_TTS_PATH); \
try { $v.Speak($env:THEDOREY_TTS_TEXT) } finally { $v.Dispose() }";
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
            .env("THEDOREY_TTS_TEXT", &text)
            .env("THEDOREY_TTS_RATE", sapi_rate(rate_wpm()).to_string())
            .env("THEDOREY_TTS_PATH", path.as_os_str());
        if let Some(voice) = voice {
            cmd.env("THEDOREY_TTS_VOICE", voice);
        }
        return run_writer(cmd, path, "Windows speech synthesis");
    }

    #[cfg(target_os = "macos")]
    {
        // `say` writes AIFF unless told otherwise; WAVE + 22 kHz mono 16-bit
        // is what every browser's audio element can decode.
        let mut cmd = Command::new("say");
        if let Some(voice) = voice {
            cmd.arg("-v").arg(voice);
        }
        cmd.arg("-r").arg(&wpm);
        cmd.arg("--file-format=WAVE")
            .arg("--data-format=LEI16@22050")
            .arg("-o")
            .arg(path)
            .arg(&text);
        return run_writer(cmd, path, "say");
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // speech-dispatcher cannot write a file, so file synthesis needs
        // espeak. `-w` writes RIFF/WAVE at the voice's native rate.
        let mut last = String::from("no speech synthesiser found");
        for arg in voice_args(voice) {
            for program in ["espeak-ng", "espeak"] {
                let mut cmd = Command::new(program);
                if let Some(voice) = &arg {
                    cmd.arg("-v").arg(voice);
                }
                cmd.arg("-s").arg(&wpm);
                cmd.arg("-w").arg(path).arg(&text);
                match run_writer(cmd, path, program) {
                    Ok(()) => return Ok(()),
                    Err(e) => last = e,
                }
            }
        }
        // Only a MISSING engine earns the install hint: an engine that ran and
        // refused a voice must not send the user to apt (it did, 2026-10-23 —
        // the voice name, not the package, was the problem).
        if ["espeak-ng", "espeak"].iter().any(|p| engine_present(p)) {
            return Err(last);
        }
        return Err(format!(
            "{last} — install espeak-ng to hear the briefing read aloud"
        ));
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (voice, path);
        Err("speech synthesis is not supported on this platform".into())
    }
}

/// Run a synthesiser that writes a file, then insist the file really holds
/// audio (a 44-byte RIFF header is an empty clip, not a narration).
#[cfg(any(windows, unix))]
fn run_writer(cmd: Command, path: &Path, what: &str) -> Result<(), String> {
    let out = crate::media::no_console(cmd)
        .output()
        .map_err(|e| format!("{what} unavailable: {e}"))?;
    if !out.status.success() {
        let mut detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
        detail.truncate(300);
        return Err(if detail.is_empty() {
            format!("{what} failed while writing the narration")
        } else {
            format!("{what} failed: {detail}")
        });
    }
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size <= 44 {
        return Err(format!("{what} wrote no audio"));
    }
    Ok(())
}

/// Speak `text` with the OS synthesiser, optionally in `voice`.
/// Returns as soon as the engine is running (not when the sentence ends).
pub fn speak(text: &str, voice: Option<&str>) -> Result<(), String> {
    let text = capped_at_boundary(&speech_text(text), MAX_SPOKEN_CHARS);
    if text.is_empty() {
        return Err("nothing to say".into());
    }
    let voice = voice.map(str::trim).filter(|v| !v.is_empty());
    let wpm = rate_wpm().to_string();

    #[cfg(windows)]
    {
        // SAPI through PowerShell. Text AND voice travel in the ENVIRONMENT:
        // a model answer can contain quotes, backticks or `$`, and building a
        // `-Command "..."` string with it is how command injection lands.
        // SelectVoice throws for an uninstalled voice — caught so the answer
        // still speaks in the default voice.
        const SCRIPT: &str = "Add-Type -AssemblyName System.Speech; \
$v = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
if ($env:THEDOREY_TTS_VOICE) { try { $v.SelectVoice($env:THEDOREY_TTS_VOICE) } catch {} }; \
if ($env:THEDOREY_TTS_RATE) { $v.Rate = [int]$env:THEDOREY_TTS_RATE }; \
$v.Speak($env:THEDOREY_TTS_TEXT)";
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
            .env("THEDOREY_TTS_TEXT", &text)
            .env("THEDOREY_TTS_RATE", sapi_rate(rate_wpm()).to_string());
        if let Some(voice) = voice {
            cmd.env("THEDOREY_TTS_VOICE", voice);
        }
        return spawn_detached(cmd, "Windows speech synthesis");
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("say");
        if let Some(voice) = voice {
            cmd.arg("-v").arg(voice);
        }
        cmd.arg("-r").arg(&wpm);
        cmd.arg(&text);
        return spawn_detached(cmd, "say");
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // A neural voice, when one is installed: piper writes a clip and a
        // player reads it, which is the only route from synthetic to
        // near-human on this platform (SAPI and `say` are already good).
        if let Some(model) = piper_model() {
            sweep_tts_temp();
            let path = temp_clip_path();
            match piper_to_file(&text, &model, &path) {
                Ok(()) => match play_file(&path) {
                    Ok(()) => {
                        eprintln!("[tts] spoke with piper ({model})");
                        return Ok(());
                    }
                    Err(e) => eprintln!("[tts] piper clip: {e} — using the OS voice"),
                },
                Err(e) => eprintln!("[tts] piper: {e} — using the OS voice"),
            }
        }
        // speech-dispatcher is the desktop norm but cannot pick a voice
        // here, so a chosen voice moves to espeak; with no voice (or one both
        // engines refuse), the dispatcher keeps the user's system-wide
        // settings.
        let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
        for arg in voice_args(voice) {
            if arg.is_none() {
                candidates.push(("spd-say".to_string(), vec![text.clone()]));
            }
            for program in ["espeak-ng", "espeak"] {
                let mut args: Vec<String> = Vec::new();
                if let Some(voice) = &arg {
                    args.push("-v".to_string());
                    args.push(voice.clone());
                }
                args.push("-s".to_string());
                args.push(wpm.clone());
                args.push(text.clone());
                candidates.push((program.to_string(), args));
            }
        }
        let mut last = String::from("no speech synthesiser found");
        let mut started = false;
        for (program, args) in candidates {
            let mut cmd = Command::new(&program);
            cmd.args(&args);
            match spawn_detached(cmd, &program) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    started |= !e.contains(" unavailable: ");
                    last = e;
                }
            }
        }
        if started {
            return Err(last);
        }
        return Err(format!(
            "{last} — install espeak-ng or speech-dispatcher for spoken answers"
        ));
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = voice;
        Err("speech synthesis is not supported on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spoken_text_drops_the_reading_markup_and_keeps_the_words() {
        // A model's answer, dressed for the page: heading, emphasis, a link, a
        // bare URL, a percentage, `code` and an emoji.
        let spoken = speech_text(
            "## Tonight\n**Bull** is *on* at 8 — see [the guide](https://example.com/guide) \
             or https://example.com/x. It is 90% ours & theirs 🎬 `code`",
        );
        for wanted in ["Tonight", "Bull", " is on", "the guide", "90 percent", "ours and theirs", "code"] {
            assert!(spoken.contains(wanted), "{wanted:?} missing from {spoken:?}");
        }
        for unwanted in ['*', '#', '`', '~', '🎬', '|'] {
            assert!(!spoken.contains(unwanted), "{unwanted:?} left in {spoken:?}");
        }
        // The URL is gone entirely — the words around it carry the meaning.
        assert!(!spoken.contains("example.com"), "{spoken:?}");
        // One space between words: a stripped marker must not leave a gap the
        // engine reads as a pause.
        assert!(!spoken.contains("  "), "{spoken:?}");
    }

    #[test]
    fn plain_words_are_spoken_unchanged() {
        assert_eq!(
            speech_text("Play the jazz station."),
            "Play the jazz station."
        );
        assert_eq!(speech_text("  Spaced   out\n\nlines  "), "Spaced out lines");
        assert_eq!(speech_text(""), "");
    }

    #[test]
    fn a_long_answer_is_cut_at_a_word_or_sentence_boundary() {
        // Cap counts CHARACTERS, not bytes: a multi-byte reply must not split a
        // code point (that would panic on the slice boundary).
        let long = "word ".repeat(400);
        let spoken = capped_at_boundary(&speech_text(&long), MAX_SPOKEN_CHARS);
        assert!(spoken.chars().count() <= MAX_SPOKEN_CHARS);
        assert!(spoken.ends_with("word"), "{spoken:?}");
        // A full stop inside the cap is preferred over a raw cut.
        let sentences = format!("{}. {}", "a".repeat(MAX_SPOKEN_CHARS - 20), "b".repeat(200));
        let cut = capped_at_boundary(&speech_text(&sentences), MAX_SPOKEN_CHARS);
        assert!(cut.ends_with('.'), "{cut:?}");
        // And the emoji-only text (which the markup rules remove) is empty
        // rather than a broken multi-byte slice.
        assert_eq!(
            capped_at_boundary(&speech_text(&"🎙".repeat(10)), MAX_SPOKEN_CHARS),
            ""
        );
    }

    #[test]
    fn the_voice_rate_is_mapped_onto_sapis_ordinal() {
        assert_eq!(sapi_rate(DEFAULT_RATE_WPM), 0);
        // Slower is a POSITIVE SAPI rate; faster is negative.
        assert_eq!(sapi_rate(120), 1);
        assert_eq!(sapi_rate(200), -1);
        assert_eq!(sapi_rate(40), 3);
        assert_eq!(sapi_rate(0), 4);
    }

    #[test]
    fn the_about_choice_speaks_and_clearing_it_returns_to_the_default() {
        // A rate outside the audible band is clamped, not obeyed.
        assert_eq!(clamp_rate(10), MIN_RATE_WPM);
        assert_eq!(clamp_rate(9_000), MAX_RATE_WPM);
        assert_eq!(clamp_rate(150), 150);
        // No `THEDOREY_TTS_RATE` in the test environment, so clearing the About
        // choice lands on this app's default — which is the precedence the
        // narration worker relies on.
        set_rate(Some(120));
        assert_eq!(rate_wpm(), 120);
        set_rate(Some(9_000));
        assert_eq!(rate_wpm(), MAX_RATE_WPM);
        set_rate(None);
        assert_eq!(rate_wpm(), DEFAULT_RATE_WPM);
    }

    #[test]
    fn piper_is_off_until_a_model_is_named() {
        assert_eq!(piper_model_from(None), None);
        assert_eq!(piper_model_from(Some("   ")), None);
        assert_eq!(
            piper_model_from(Some(" /models/en_US-amy.onnx ")),
            Some("/models/en_US-amy.onnx".to_string())
        );
        assert_eq!(
            piper_args("/models/amy.onnx", Path::new("/tmp/clip.wav")),
            vec![
                "--model".to_string(),
                "/models/amy.onnx".to_string(),
                "--output_file".to_string(),
                "/tmp/clip.wav".to_string(),
            ]
        );
    }

    #[test]
    fn sapi_voice_lines_parse_with_their_locale() {
        let voices =
            parse_pipe_voices("Microsoft Zira Desktop|en-US\n\nMicrosoft David Desktop|en-US\n");
        assert_eq!(voices.len(), 2);
        assert_eq!(voices[0].name, "Microsoft Zira Desktop");
        assert_eq!(voices[0].locale.as_deref(), Some("en-US"));
    }

    #[test]
    fn say_voice_listing_keeps_multi_word_names() {
        let listing = "Alex                en_US    # Most people recognize me by my voice.\n\
Alice               it_IT    # Salve, mi chiamo Alice.\n\
Samantha (Enhanced) en_US    # Hello, my name is Samantha.\n";
        let voices = parse_say_voices(listing);
        assert_eq!(voices.len(), 3);
        assert_eq!(voices[0].name, "Alex");
        assert_eq!(voices[1].locale.as_deref(), Some("it_IT"));
        assert_eq!(voices[2].name, "Samantha (Enhanced)");
    }

    /// Live check of the file writer (a real OS synthesiser, so not in the
    /// default run): `cargo test --lib tts::tests::writes_a_wav -- --ignored`.
    /// `THEDOREY_TTS_TEST_VOICE` exercises a chosen voice — including one the
    /// installed engine does not know, which must still produce audio.
    #[test]
    #[ignore]
    fn writes_a_wav_the_audio_element_can_play() {
        let dir = std::env::temp_dir().join(format!("thedorey-tts-{}", std::process::id()));
        let path = dir.join("briefing.wav");
        let _ = std::fs::remove_dir_all(&dir);
        let voice = std::env::var("THEDOREY_TTS_TEST_VOICE").ok();
        synthesize_to_file(
            // Markup on purpose: the file must still hold speech after the
            // normalization, and its size is the proof that something spoke.
            "In the **latest** technology news, a test — see [the blog](https://example.com).",
            voice.as_deref(),
            &path,
        )
        .expect("synthesize");
        let bytes = std::fs::read(&path).expect("read wav");
        assert!(bytes.len() > 1000, "{} bytes", bytes.len());
        assert_eq!(&bytes[0..4], b"RIFF", "RIFF header");
        assert_eq!(&bytes[8..12], b"WAVE", "WAVE form");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real thing, copied off media-box 2026-10-23: espeak-ng prints display
    /// labels with underscores, which `-v` rejects, so the id must be the
    /// language code. Every row here is `en-*`, i.e. one language repeated —
    /// collapsing by label would have merged them all.
    #[test]
    fn espeak_voice_table_ids_are_language_codes_not_labels() {
        let table = "Pty Language       Age/Gender VoiceName          File                 Other Languages\n\
  2  en-gb          --/M      English_(Great_Britain) gmw/en               (en 2)\n\
  2  en-us          --/M      English_(America)  gmw/en-US            (en 3)\n\
  5  en-us-nyc      --/M      English_(America,_New_York_City) gmw/en-US-nyc        \n\
  5  fa             --/M      Persian            gmw/fa                \n\
  5  fa             --/M      Persian_2          gmw/fa                \n";
        let voices = parse_espeak_voices(table);
        assert_eq!(voices.len(), 4, "the duplicate `fa` collapses");
        assert_eq!(voices[1].id, "en-us");
        // Readable label, underscores restored to the spaces they stand for.
        assert_eq!(voices[1].name, "English (America)");
        assert_eq!(voices[2].name, "English (America, New York City)");
        assert_eq!(voices[3].id, "fa");
        // The label is not an argument; the id is what synthesiser gets.
        for voice in &voices {
            assert!(!voice.id.contains(' '));
        }
    }

    #[test]
    fn a_refused_voice_falls_back_to_the_default_one() {
        assert_eq!(voice_args(Some("en-us")), vec![Some("en-us".into()), None]);
        // A name stored before espeak's table was understood: the underscore
        // spelling first (it is what was stored), then the spaced form both
        // engines' voice FILES use, then no voice at all.
        assert_eq!(
            voice_args(Some("English_(America)")),
            vec![
                Some("English_(America)".into()),
                Some("English (America)".into()),
                None
            ]
        );
        assert_eq!(voice_args(None), vec![None]);
    }
}
