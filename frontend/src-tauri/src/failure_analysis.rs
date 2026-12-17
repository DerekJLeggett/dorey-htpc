//! Automatic Ollama post-mortems for failed recordings.
//!
//! The library's "Diagnose failure" button asks the local model why one capture
//! went wrong. That is exactly the moment the user is already annoyed, so the
//! shell now runs the same analysis itself as soon as a capture or its
//! transcription fails, and persists the answer next to the media file
//! (`<capture>.diagnosis.json` — the same append-to-the-path convention as
//! `.ai.json` and `.err.log`). The recordings list reads the sidecar and shows
//! the diagnosis without a click; the manual command shares this module's
//! evidence gathering so both paths reason over the same facts.
//!
//! Every failure kind is a candidate, but only one analysis runs at a time:
//! a burst of dead feeds must not queue twenty model loads, and a diagnosis is
//! never allowed to fail the capture row it describes.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::ollama::DiagnoseInput;

/// Persisted answer for one failed capture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoDiagnosis {
    pub diagnosis: String,
    pub log_excerpt: Option<String>,
    pub log_source: Option<String>,
    /// Model that wrote it (None when the shell had to use no model at all).
    pub model: Option<String>,
    pub generated_ms: i64,
    /// What failed: `capture`, `transcription`, ...
    pub kind: String,
    /// The error the library row carried when the analysis ran.
    pub error: Option<String>,
}

/// One analysis at a time, app-wide. `try_lock` means a second failure is
/// skipped rather than queued behind a model load it does not need to wait for.
static ANALYSIS: Mutex<()> = Mutex::new(());

/// `<capture>.diagnosis.json` beside the media file.
pub fn sidecar_path(media: &Path) -> PathBuf {
    PathBuf::from(format!("{}.diagnosis.json", media.display()))
}

/// The stored analysis, when one exists and parses.
pub fn load(media: &Path) -> Option<AutoDiagnosis> {
    let raw = std::fs::read_to_string(sidecar_path(media)).ok()?;
    serde_json::from_str::<AutoDiagnosis>(&raw).ok()
}

fn write(media: &Path, diagnosis: &AutoDiagnosis) -> Result<(), String> {
    let path = sidecar_path(media);
    let body = serde_json::to_string_pretty(diagnosis).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write {}: {e}", path.display()))
}

/// Last `max_bytes` of a file. Capture logs can repeat one error for hours
/// (a stalled source retrying); only the tail explains the failure.
pub(crate) fn read_tail(path: &Path, max_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len > max_bytes {
        file.seek(SeekFrom::End(-(max_bytes as i64))).ok()?;
    }
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// Evidence locations for a failed capture, newest shape first: the
/// per-capture `<stem>.err.log` this build writes, then the legacy
/// session-dir logs the tuner pipelines keep.
pub(crate) fn capture_log_candidates(file: &Path) -> Vec<PathBuf> {
    let mut out = vec![crate::media::capture_err_log_path(file)];
    if let Some(dir) = file.parent() {
        for name in ["ffmpeg.err.log", "zap.err.log", "tsp.err.log"] {
            out.push(dir.join(name));
        }
    }
    out
}

/// Fill in the facts only the filesystem knows (real size, missing file) and
/// return the best capture log plus its name. Shared by the automatic and the
/// manual diagnosis paths so they cannot drift.
pub(crate) fn gather_evidence(input: &mut DiagnoseInput) -> (Option<String>, Option<String>) {
    let Some(file_path) = input
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
    else {
        return (None, None);
    };
    // Same guard as the transcript reader: rows are absolute paths this app
    // wrote, but never honor relative/`..` input.
    let safe = file_path.is_absolute()
        && !file_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir));
    if !safe {
        return (None, None);
    }
    match std::fs::metadata(&file_path) {
        Ok(meta) => {
            // The DB row's size can be stale (or 0 while the file is a
            // partial capture) — trust the disk.
            input.size_bytes = Some(meta.len() as i64);
            input.file_missing = Some(false);
        }
        Err(_) => {
            // A deleted capture is "missing", not "0 bytes" or a stale size.
            input.size_bytes = None;
            input.file_missing = Some(true);
        }
    }
    for candidate in capture_log_candidates(&file_path) {
        if let Some(text) = read_tail(&candidate, 256 * 1024) {
            let source = candidate
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| candidate.to_string_lossy().into_owned());
            return (Some(text), Some(source));
        }
    }
    (None, None)
}

// ---------------------------------------------------------------------------
// Known failure signatures
// ---------------------------------------------------------------------------
//
// A small model reading an ffmpeg log mostly recognises nothing and falls back
// on stock advice: every stored post-mortem in the library ended with "check
// the source URL / free disk space / re-run the tuner", including the ones
// whose log named the exact mechanism (an AC-3 track refused by an AAC-only
// bitstream filter, an AMAGI segment URL with no extension). The signatures
// below are deterministic: when one matches, the answer is the truth and no
// model is consulted. The model still handles everything unlisted, with a
// prompt that forbids advice its own evidence does not support.

/// A named failure: one sentence, the log line that proves it, and steps that
/// follow from it. Rendered in the same three-section shape as a model answer
/// so the library shows either one identically.
pub(crate) struct KnownCause {
    cause: String,
    evidence: Option<String>,
    steps: Vec<String>,
    /// True when the app's OWN capture arguments caused the failure — the
    /// population that owes a code defect, as opposed to a dead feed, a full
    /// disk or a CDN reset, which no patch can prevent.
    ours: bool,
    /// True when the recorder was stopped from OUTSIDE rather than failing on
    /// the stream. A surface that has only the error text (a schedule row, a
    /// repaired partial) cannot tell that from a broken feed by itself, and the
    /// raw sentence it does have ("SIGKILL — no stderr at all") reads as a
    /// crash; this is the flag the wording hangs on.
    outside_stop: bool,
}

impl KnownCause {
    fn new(cause: &str, evidence: Option<&str>, steps: &[&str]) -> Self {
        Self {
            cause: cause.split_whitespace().collect::<Vec<_>>().join(" "),
            evidence: evidence.map(str::to_string),
            steps: steps.iter().map(|s| (*s).to_string()).collect(),
            ours: false,
            outside_stop: false,
        }
    }

    /// This one is a bug in the recorder, not in the world.
    fn blaming_the_app(mut self) -> Self {
        self.ours = true;
        self
    }

    /// The app (or the OS, or a frozen provider) ended the capture — nothing
    /// in the stream was wrong, which is why there is nothing to fix here.
    fn stopped_outside(mut self) -> Self {
        self.outside_stop = true;
        self
    }

    pub(crate) fn render(&self) -> String {
        let mut out = format!("Likely cause: {}\n\nEvidence:\n", self.cause);
        match &self.evidence {
            Some(line) => out.push_str(&format!("```\n{line}\n```\n")),
            None => out.push_str("no capture log\n"),
        }
        out.push_str("\nNext steps:\n");
        for step in &self.steps {
            out.push_str(&format!("- {step}\n"));
        }
        out.trim_end().to_string()
    }
}

/// The line containing `needle`, trimmed and capped so one pathological log
/// line cannot fill the sidecar.
fn matched_line<'a>(text: &'a str, needle: &str) -> Option<&'a str> {
    text.lines()
        .find(|line| line.contains(needle))
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| &line[..line.len().min(240)])
}

/// Text inside the first pair of single quotes after `after`.
fn quoted_after<'a>(line: &'a str, after: &str) -> Option<&'a str> {
    let rest = line.split_once(after)?.1;
    let start = rest.find('\'')? + 1;
    let end = rest[start..].find('\'')? + start;
    Some(&rest[start..end])
}

/// Explain one failure from the text itself, when it is a signature this app
/// has already met in the wild. Pure, so the table is testable without ffmpeg
/// or a model. First match wins: the specific causes sit above the generic
/// "output had no stream" tail they all produce.
pub(crate) fn known_cause(error: Option<&str>, log: Option<&str>) -> Option<KnownCause> {
    // (The signature table, in priority order — a specific cause above beats the
    // signal death that FOLLOWED it: an AC-3 refusal is the mechanism, the kill
    // is just how the recorder went down.)
    let text = format!("{}\n{}", error.unwrap_or_default(), log.unwrap_or_default());
    audio_filter_cause(&text)
        .or_else(|| hls_extension_cause(&text))
        .or_else(|| stall_cause(&text))
        .or_else(|| disk_cause(&text))
        .or_else(|| network_cause(&text))
        .or_else(|| unreachable_feed_cause(&text))
        .or_else(|| corrupt_transport_cause(&text))
        .or_else(|| http_status_cause(&text))
        .or_else(|| marked_outside_cause(&text))
        .or_else(|| interrupted_cause(&text))
        .or_else(|| partial_note_cause(&text))
        .or_else(|| killed_cause(&text))
        .or_else(|| empty_output_cause(&text))
}

/// The one sentence this app writes for a capture it ended from outside, and
/// the phrase the repair pass puts on a partial it marked. Both are evidence in
/// their own right: a model asked about one re-guessed the mechanism, which is
/// how a repaired partial ended up with two explanations on two surfaces.
pub(crate) const OUTSIDE_STOP_MARK: &str = "the app had stopped this capture from outside";

/// The library's own sentence for a PARTIAL capture (see
/// `library_organize::partial_reason`). It names both possibilities on purpose —
/// a source drop and the app going away look identical from the file.
pub(crate) const PARTIAL_NOTE_MARK: &str = "capture ended early —";

/// The app's own sentences for a capture IT ended, written when the process
/// went away mid-airing or the page that was recording closed.
pub(crate) const APP_EXIT_MARK: &str = "interrupted (app exited during recording)";
const PAGE_CLOSED_MARK: &str = "interrupted (page reloaded or browser closed)";
const UNCONFIRMED_MARK: &str = "native capture ended without confirmation";

const OUTSIDE_STOP_STEPS: [&str; 3] = [
    "If the app was updated or restarted, nothing is lost that a setting could recover: the airing goes back in the queue at startup and the parts are joined into one recording.",
    "Free services serve a limited number of plays per address at once, and two captures from one of them starve each other — record one at a time from that service.",
    "If neither happened, watch memory while a capture runs: the OOM killer looks exactly like this.",
];

fn outside_stop_cause(cause: &str, evidence: Option<&str>) -> KnownCause {
    KnownCause::new(cause, evidence, &OUTSIDE_STOP_STEPS).stopped_outside()
}

/// The recorder was stopped from OUTSIDE — a signal death, which leaves no
/// stderr at all.
///
/// The row said only "SIGKILL — an external kill (an app restart or the OOM
/// killer)", and a model reading that silence invented a mechanism (bench
/// 2026-11-03: a frozen Pluto playlist reported as a demuxer duration limit).
/// The exit summary already names the signal; this says what it means and what
/// to do, and it is the rule the ONE-TIME repair (`refresh_external_kill`) uses
/// on records written before the app knew why it had stopped a capture.
fn killed_cause(text: &str) -> Option<KnownCause> {
    let signal = ["SIGKILL", "SIGTERM", "killed by signal"]
        .into_iter()
        .find(|needle| text.contains(needle))?;
    Some(outside_stop_cause(OUTSIDE_STOP_CAUSE, matched_line(text, signal)))
}

const OUTSIDE_STOP_CAUSE: &str = "The recorder was stopped from outside — ffmpeg did not fail on \
    the stream, which is why there is no stderr to read. That is this app's stall reaper (a provider \
    that stopped advancing the playlist), an app restart or deploy, or the OOM killer; the exit \
    status alone cannot say which.";

/// The app already said it ended this capture. That is an answer, and it is the
/// app's, not a model's — asking one about it produced a second story beside the
/// app's own sentence (bench 2026-11-03, media-box).
fn interrupted_cause(text: &str) -> Option<KnownCause> {
    let (needle, cause) = if text.contains(APP_EXIT_MARK) {
        (
            APP_EXIT_MARK,
            "The app exited while this capture was running, so the recorder stopped with it — a \
             deploy, an update, a crash or the OOM killer. Nothing in the stream failed.",
        )
    } else if text.contains(PAGE_CLOSED_MARK) {
        (
            PAGE_CLOSED_MARK,
            "The page that was recording this airing closed (a reload or a crashed tab), so the \
             capture stopped with it. The stream was never at fault.",
        )
    } else if text.contains(UNCONFIRMED_MARK) {
        (
            UNCONFIRMED_MARK,
            "The capture was never confirmed as started: the host never reported one for this \
             airing, which is the recording being stopped from outside rather than a stream that \
             refused to play.",
        )
    } else {
        return None;
    };
    Some(outside_stop_cause(cause, matched_line(text, needle)))
}

/// The library's own PARTIAL sentence, answered by the rules instead of a model.
///
/// The note says "(source drop or app exit)" because the file cannot tell them
/// apart, and a model asked about that picked ONE and dressed it as a mechanism
/// ("the demuxer failed to reference a short buffer … resulting in a source
/// drop", twice on the bench). The honest answer is the ambiguity itself.
fn partial_note_cause(text: &str) -> Option<KnownCause> {
    let line = matched_line(text, PARTIAL_NOTE_MARK)?;
    Some(KnownCause::new(
        "This capture is a PARTIAL of its airing: the recorder stopped before the window closed, so \
         the file holds the minutes it managed. The library cannot tell a source drop from the app \
         being stopped — both end the recorder and leave a short file — so no mechanism is claimed.",
        Some(line),
        &[
            "Play what landed: the partial is watchable, and the airing was rebooked for its next showing.",
            "If every airing of one channel goes short, suspect the feed; free services serve a limited number of plays per address at once.",
            "If it happens across channels at odd moments, the app was probably restarted (a deploy or update) or the box ran out of memory.",
        ],
    ))
}

/// The recovery pass already said the app ended this capture, on a partial it
/// marked. Asking a model about that note is how a repaired partial carried a
/// guess ("the demuxer failed to reference a short buffer") beside the app's own
/// sentence (bench 2026-11-03, media-box: three of them in one report).
fn marked_outside_cause(text: &str) -> Option<KnownCause> {
    matched_line(text, OUTSIDE_STOP_MARK)
        .map(|line| outside_stop_cause(OUTSIDE_STOP_CAUSE, Some(line)))
}

/// Does this error name a signal death (the exit summary from
/// `media::exit_summary`), or carry the repair pass's own sentence for one?
fn is_external_kill(error: &str) -> bool {
    [
        "SIGKILL",
        "SIGTERM",
        "killed by signal",
        OUTSIDE_STOP_MARK,
        APP_EXIT_MARK,
        PAGE_CLOSED_MARK,
        UNCONFIRMED_MARK,
    ]
    .iter()
    .any(|needle| error.contains(needle))
}

/// The signature table's one-sentence answer for a row's text, when it has one.
///
/// For surfaces that hold only the row (an MCP tool, a log line): a spoken
/// question about a short capture must get the rules' sentence — "it is a
/// PARTIAL of its airing" — not the raw exit note or a model's guess.
pub(crate) fn known_cause_sentence(error: Option<&str>) -> Option<String> {
    known_cause(error, None).map(|cause| cause.cause.clone())
}

/// Was this capture stopped from OUTSIDE — a signal death with no cooking
/// failure of its own?
///
/// The single answer for every surface that has only the row's error text: a
/// DVR schedule row, a partial the recovery pass repaired, a library row whose
/// post-mortem has not been written yet. It reuses the signature table, so the
/// precedence is the rules' own — an AC-3 refusal that ended in a kill is still
/// AC-3, which a bare `contains("SIGKILL")` would mislabel as an outside stop
/// (the library row's error embeds the exit note in BOTH cases).
pub(crate) fn stopped_from_outside(error: Option<&str>) -> bool {
    known_cause(error, None).is_some_and(|cause| cause.outside_stop)
}

/// The app's own stall reaper took the capture down, and it says so in the
/// capture's log (`media::DVR_STALL_MS`).
///
/// Without that line the row reads `SIGKILL — no stderr at all: an external
/// kill`, which names nothing: the diagnosis model then invented a demuxer
/// duration limit for a Pluto playlist that had simply frozen (bench
/// 2026-11-03, Duck Dynasty — four continuations in one airing). The stall is
/// the PROVIDER's, so this cause must not blame the app, but the app is the
/// reason the capture stopped, and the answer has to say both.
fn stall_cause(text: &str) -> Option<KnownCause> {
    let line = matched_line(text, "stopped advancing the stream")?;
    Some(
        KnownCause::new(
            "The provider stopped advancing the playlist: ffmpeg had nothing left to read, so the \
             capture went silent while the row still looked healthy.",
            Some(line),
            &[
                "Nothing was lost that could be recovered by changing settings — the app restarted the capture so the rest of the airing records, and the parts are joined into one file.",
                "Free services serve a limited number of plays per address at once, and two captures from the same provider starve each other; record one at a time from that service.",
            ],
        )
        .stopped_outside(),
    )
}

/// `Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'`.
/// The filter is AAC-only and refuses every other codec at header init, so the
/// capture died before writing a byte (AC-3 premium channels, MP3 stations).
fn audio_filter_cause(text: &str) -> Option<KnownCause> {
    let line = matched_line(text, "is not supported by the bitstream filter")?;
    let codec = quoted_after(line, "Codec ").unwrap_or("non-AAC");
    let filter = quoted_after(line, "bitstream filter ").unwrap_or("aac_adtstoasc");
    Some(
        KnownCause::new(
            &format!(
                "The capture forced the AAC-only {filter} filter onto {codec} audio, and ffmpeg \
                 refuses every other codec at header init — so the output file was never written."
            ),
            Some(line),
            &[
                "Re-record this programme: current builds re-encode the audio to stereo AAC instead of forcing that filter.",
                "Nothing was wrong with the channel, the tuner or the disk — this was an argument bug in the recorder.",
            ],
        )
        .blaming_the_app(),
    )
}

/// `URL …/1920x1080_5058864?… is not in allowed_segment_extensions` — the HLS
/// demuxer rejects an extension-less segment before fetching it (AMAGI ad
/// breaks on ION Plus / MovieSphere / Ion Mystery).
fn hls_extension_cause(text: &str) -> Option<KnownCause> {
    let line = matched_line(text, "is not in allowed_segment_extensions")?;
    Some(
        KnownCause::new(
            "The HLS playlist pointed at a segment whose URL carries no media extension, and ffmpeg's \
             HLS demuxer rejects that before it fetches anything — the capture never got a stream to write.",
            Some(line),
            &[
                "Re-record: current builds accept extension-less segment names (AMAGI ad beacons).",
                "If it still fails, the provider changed its segment naming — this log line names the new URL.",
            ],
        )
        .blaming_the_app(),
    )
}

fn disk_cause(text: &str) -> Option<KnownCause> {
    if let Some(line) = matched_line(text, "No space left on device") {
        return Some(KnownCause::new(
            "The recordings drive filled up, so ffmpeg could not keep writing.",
            Some(line),
            &[
                "Free space on the recordings drive.",
                "Lower capture retention so old recordings do not fill the disk again.",
            ],
        ));
    }
    let line = matched_line(text, "Permission denied")?;
    Some(KnownCause::new(
        "The capture could not write its file: the recordings folder or the target file was denied by \
         the OS.",
        Some(line),
        &[
            "Check that the recordings folder is writable by this user (another program may hold the file).",
            "If a virus scanner is quarantining captures, exclude the recordings folder.",
        ],
    ))
}

/// Socket-level resets. Nothing local prevents these; retrying usually works.
fn network_cause(text: &str) -> Option<KnownCause> {
    const NEEDLES: [&str; 4] = [
        "Error number -10054",
        "Connection reset by peer",
        "WSAECONNRESET",
        "Error reading HTTP response: End of file",
    ];
    let line = NEEDLES
        .iter()
        .find_map(|needle| matched_line(text, needle))?;
    Some(KnownCause::new(
        "The stream's CDN dropped the connection mid-record — a TCP reset on the source side, not a \
         local error.",
        Some(line),
        &[
            "Record it again — these resets are intermittent and often succeed on a retry.",
            "If it repeats on one station only, that feed is unstable; another feed of the same channel will record.",
        ],
    ))
}

/// The feed stopped answering: a stalled or refused connection, a TLS session
/// the server invalidated, or a name that no longer resolves.
///
/// Deliberately separate from [`network_cause`], and not merely a bug in its
/// needle list: a reset is "the CDN dropped the connection mid-record", while
/// these cover a stream that never OPENED either, and the two want different
/// sentences in the library. It sat unmatched for a week of real failures —
/// bench 2026-10-27, media-box: 37 of 39 failed/interrupted captures matched no
/// rule at all, and the commonest evidence among those that had any (`Error in
/// the pull function` + `IO error: Connection timed out`, `Connection refused`,
/// the HBO feed's `Connection timed out`) was this shape — it takes 4 of the
/// 39 to 6. Every one that reached the diagnosis path bought a model call
/// instead, and the answers name a "demuxer rule for the Blue Bloods channel"
/// — a mechanism this app does not have.
fn unreachable_feed_cause(text: &str) -> Option<KnownCause> {
    const NEEDLES: [&str; 8] = [
        "Error in the pull function",
        "IO error: Connection timed out",
        "Connection timed out",
        "Connection refused",
        "Failed to resolve hostname",
        "The specified session has been invalidated",
        "Stream ends prematurely",
        "Network is unreachable",
    ];
    let line = NEEDLES.iter().find_map(|needle| matched_line(text, needle))?;
    Some(KnownCause::new(
        "The provider's stream stopped answering — the connection timed out, was refused, or its \
         TLS session was dropped. Nothing local causes this: the feed either never opened or went \
         away mid-record.",
        Some(line),
        &[
            "Record it again — these feeds are intermittent and the next attempt usually opens.",
            "If it repeats on one channel only, that feed is unstable; another feed of the same channel will record.",
        ],
    ))
}

/// The provider's transport stream is damaged: malformed packets the demuxer
/// cannot resynchronise from.
///
/// The two captures in the bench library whose logs hold NOTHING else are
/// exactly this line, repeated (`Tag b1 length violation new length 89 bytes
/// remaining 27`, thirteen times) — a broken mux at the source, not a local
/// failure. Deliberately last among the "the world did this" rules: a feed
/// that timed out or reset also drags malformed packets behind it, and the
/// earlier rules describe those better.
fn corrupt_transport_cause(text: &str) -> Option<KnownCause> {
    const NEEDLES: [&str; 4] = [
        "Tag b1 length violation",
        "Continuity check failed",
        "Packet corrupt",
        "Invalid NAL unit size",
    ];
    let line = NEEDLES.iter().find_map(|needle| matched_line(text, needle))?;
    Some(KnownCause::new(
        "The provider's transport stream was damaged — its own packets were malformed and ffmpeg \
         could not resynchronise. Nothing local causes this, and whatever was written before the \
         damage is still on disk.",
        Some(line),
        &[
            "Watch the partial capture before re-recording: the damage is usually a few seconds of it.",
            "A station whose mux is damaged may clean up on a later airing; another feed of the same channel records independently.",
        ],
    ))
}

fn http_status_cause(text: &str) -> Option<KnownCause> {
    if let Some(line) = matched_line(text, "Server returned 404") {
        return Some(KnownCause::new(
            "The stream URL answered 404: the feed moved, ended, or the guide pointed at an address the \
             provider no longer serves.",
            Some(line),
            &[
                "Open the channel once in the viewer; a working live stream means only the guide URL needs refreshing.",
                "Re-record after re-selecting the channel, so the capture uses the URL the player just proved.",
            ],
        ));
    }
    if let Some(line) = matched_line(text, "Server returned 403") {
        return Some(KnownCause::new(
            "The stream refused the request (403) — typically geo-blocking, an expired token, or a \
             required referer the recorder cannot send.",
            Some(line),
            &[
                "Check whether the channel still plays in the viewer; if it does, re-record from that session.",
                "A station that only plays behind a browser session cannot be recorded server-side.",
            ],
        ));
    }
    None
}

/// Whether this failure's own evidence puts the blame on the app.
///
/// `Some(true)`  — a recognised signature that names the recorder's own
///                 arguments (an AAC-only filter forced onto AC-3, an HLS
///                 demuxer option that rejects a provider's segment names).
///                 That is a code defect: it will recur on every capture of
///                 the same kind until it is fixed.
/// `Some(false)` — a recognised signature with an external cause (dead feed,
///                 403/404, full disk, CDN reset). Worth a retry, not an
///                 issue.
/// `None`        — nothing recognised; only the failure's HISTORY can decide.
///
/// Deliberately separate from [`known_cause`]: the rendered answer and the
/// defect decision are different questions, and the recovery worker must not
/// have to parse prose back out of a stored diagnosis.
pub fn signature_verdict(error: Option<&str>, log: Option<&str>) -> Option<bool> {
    known_cause(error, log).map(|cause| cause.ours)
}

/// The generic tail every header-time failure leaves behind, and the "the URL
/// answered with HTML" signature. Deliberately last.
fn empty_output_cause(text: &str) -> Option<KnownCause> {
    if let Some(line) = matched_line(text, "Invalid data found when processing input") {
        return Some(KnownCause::new(
            "The URL answered with something that is not a media stream (an HTML error page, a login \
             redirect, or a playlist that had already ended).",
            Some(line),
            &[
                "Try the channel live in the viewer to see what the URL returns now.",
                "Re-record once the live stream plays; a dead feed cannot be captured.",
            ],
        ));
    }
    let line = matched_line(text, "Output file does not contain any stream")?;
    Some(KnownCause::new(
        "ffmpeg found no audio/video stream to write — the input closed or answered before the first \
         packet, so the output file stayed empty.",
        Some(line),
        &[
            "Read the lines ABOVE this one: they name what the input actually returned.",
            "Re-record if the live stream plays now.",
        ],
    ))
}

/// Run the model over one failure and persist the answer. `media` is the
/// capture the sidecar belongs to (None for a failure with no file on disk).
fn analyse(
    media: Option<&Path>,
    mut input: DiagnoseInput,
    kind: &str,
    model: Option<&str>,
) -> Result<AutoDiagnosis, String> {
    let (log, log_source) = gather_evidence(&mut input);
    // A recognised signature is the answer; asking a model to restate it is
    // how every post-mortem ended up recommending disk space.
    let (diagnosis, used) = match known_cause(input.error.as_deref(), log.as_deref()) {
        Some(known) => {
            let mut text = known.render();
            // A file WITH bytes means media was written: the matched line is then
            // an event during the recording, not the reason nothing recorded —
            // saying "record it again" over a 300 MB capture is a lie.
            if let Some(size) = input.size_bytes.filter(|size| *size > 0) {
                if input.file_missing != Some(true) {
                    text.push_str(&format!(
                        "\n\nNote: the capture file is on disk with {size} bytes, so media WAS written — \
                         the evidence above is a source-side event during it."
                    ));
                }
            }
            (text, None)
        }
        None => {
            let used = model.map(str::to_string);
            let answer = crate::ollama::diagnose_capture(
                &input,
                log.as_deref(),
                log_source.as_deref(),
                used.as_deref(),
            )?;
            (answer, used)
        }
    };
    let record = AutoDiagnosis {
        diagnosis,
        log_excerpt: log
            .as_deref()
            .map(|text| crate::ollama::tail_chars(text, 1500).to_string()),
        log_source,
        // None means "the shell answered from its own rules, no model read it".
        model: used,
        generated_ms: crate::ollama::now_ms(),
        kind: kind.to_string(),
        error: input.error.clone(),
    };
    if let Some(media) = media {
        let _ = write(media, &record);
    }
    Ok(record)
}

/// Analyze a failed capture in the background and store the answer beside it.
///
/// Called from the capture watchers, so it must be cheap to call and invisible
/// when it cannot run (no file, no Ollama, a diagnosis already newer than the
/// capture). `app` receives `failure://diagnosis` so an open library refreshes.
pub fn spawn_capture_failure(
    file_path: PathBuf,
    kind: &'static str,
    title: String,
    channel: Option<String>,
    error: Option<String>,
    app: Option<crate::AppHandle>,
) {
    std::thread::Builder::new()
        .name("failure-analysis".into())
        .spawn(move || {
            // A stored answer that is newer than the media is still valid: the
            // capture has not changed since it was written.
            if let Ok(meta) = std::fs::metadata(&file_path) {
                let media_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if let Some(existing) = load(&file_path) {
                    if existing.generated_ms >= media_ms {
                        return;
                    }
                }
            }
            let Ok(_guard) = ANALYSIS.try_lock() else {
                return; // one post-mortem at a time
            };
            let input = DiagnoseInput {
                kind: Some(kind.to_string()),
                title: Some(title),
                channel,
                file_path: Some(file_path.to_string_lossy().into_owned()),
                ..Default::default()
            };
            let input = DiagnoseInput { error, ..input };
            let model = crate::ollama::model_for("analysis");
            match analyse(Some(&file_path), input, kind, Some(&model)) {
                Ok(record) => emit(&app, &file_path, &record),
                Err(e) => eprintln!("[failure_analysis] {}: {e}", file_path.display()),
            }
        })
        .ok();
}

/// A finished capture whose whisper pass produced no transcript. The error
/// text is the only evidence (there is no capture stderr for this), which is
/// exactly what the diagnosis prompt expects when a log is absent.
pub fn spawn_transcription_failure(file_path: PathBuf, reason: String) {
    std::thread::Builder::new()
        .name("failure-analysis-stt".into())
        .spawn(move || {
            if let Some(existing) = load(&file_path) {
                // A capture failure was already explained; a missing
                // transcript is a consequence, not a second story.
                if existing.kind == "capture" {
                    return;
                }
            }
            let Ok(_guard) = ANALYSIS.try_lock() else {
                return;
            };
            let input = DiagnoseInput {
                kind: Some("transcription".to_string()),
                title: file_path
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned()),
                file_path: Some(file_path.to_string_lossy().into_owned()),
                error: Some(reason),
                ..Default::default()
            };
            let model = crate::ollama::model_for("analysis");
            if let Err(e) = analyse(Some(&file_path), input, "transcription", Some(&model)) {
                eprintln!(
                    "[failure_analysis] transcription {}: {e}",
                    file_path.display()
                );
            }
        })
        .ok();
}

fn emit(app: &Option<crate::AppHandle>, file_path: &Path, record: &AutoDiagnosis) {
    let Some(app) = app else {
        return;
    };
    use tauri::Emitter;
    let payload = serde_json::json!({
        "filePath": file_path.to_string_lossy(),
        "diagnosis": record,
    });
    if let Err(e) = app.emit("failure://diagnosis", payload) {
        eprintln!("[failure_analysis] emit failed: {e}");
    }
}

/// Rewrite the stored post-mortem of a capture that was killed from outside,
/// when the record predates the rules knowing what that means.
///
/// Records written before 2026-11-03 could only see "SIGKILL — no stderr", so
/// the model filled the silence with a mechanism of its own — a frozen Pluto
/// playlist came back as a demuxer duration limit, and the bench library's
/// Duck Dynasty airing carried four of those. The rules answer the same
/// question without a model, so the repair is free to run in the background,
/// and it is deliberately LIMITED to a signal death: a stored answer about
/// anything else is somebody's evidence, not this rule's to overwrite. Returns
/// the new record when it rewrote one.
pub fn refresh_external_kill(media: &Path, error: Option<&str>) -> Option<AutoDiagnosis> {
    let error_text = error?.trim().to_string();
    if !is_external_kill(&error_text) {
        return None;
    }
    // A rules-written record for this EXACT error is already the best answer
    // (model None is what marks one), so a pass does not rewrite it every tick
    // and the library is not asked to repaint.
    if let Some(existing) = load(media) {
        if existing.model.is_none() && existing.error.as_deref() == Some(error_text.as_str()) {
            return None;
        }
    }
    let input = DiagnoseInput {
        file_path: Some(media.display().to_string()),
        error: Some(error_text),
        ..Default::default()
    };
    // Only when a RULE can answer: `analyse` would otherwise reach for the
    // model, and a background repair must not spend a turn nobody asked for.
    let mut probe = input.clone();
    let (log, _) = gather_evidence(&mut probe);
    known_cause(probe.error.as_deref(), log.as_deref())?;
    analyse(Some(media), input, "capture", None).ok()
}

/// Rewrite a stored post-mortem that GUESSED at a partial note or at one of the
/// app's own interruption sentences.
///
/// `refresh_external_kill` covers a row whose text names a signal; these rows
/// name the app instead ("interrupted (app exited during recording)") or say the
/// cause is unknowable ("capture ended early — … (source drop or app exit)"),
/// and a model asked about either told a story: a demuxer buffer fault, a codec
/// mismatch, "likely a source drop" (bench 2026-11-03, media-box: four rows). The
/// rules now answer both, so the repair is free — but it is deliberately narrow:
/// only a record a MODEL wrote, for that exact row text, is replaced. A rules
/// answer is already the best one and a record about another error is evidence.
pub fn refresh_guessed_partial(media: &Path, error: Option<&str>) -> Option<AutoDiagnosis> {
    let error_text = error?.trim().to_string();
    let existing = load(media)?;
    if existing.model.is_none() || existing.error.as_deref() != Some(error_text.as_str()) {
        return None;
    }
    let input = DiagnoseInput {
        file_path: Some(media.display().to_string()),
        error: Some(error_text),
        ..Default::default()
    };
    // Only when a RULE can answer: `analyse` would otherwise reach for the
    // model, and a background repair must not spend a turn nobody asked for.
    let mut probe = input.clone();
    let (log, _) = gather_evidence(&mut probe);
    known_cause(probe.error.as_deref(), log.as_deref())?;
    analyse(Some(media), input, "capture", None).ok()
}

/// Manual "Diagnose failure" runs share the automatic record: the answer is
/// persisted so the library (or a LAN client with the same folder) sees it,
/// and a later automatic pass does not re-ask the model.
pub fn diagnose_and_store(
    input: DiagnoseInput,
    model: Option<&str>,
) -> Result<AutoDiagnosis, String> {
    let media = input
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    let _guard = ANALYSIS.lock().map_err(|e| e.to_string())?;
    let kind = input.kind.clone().unwrap_or_else(|| "capture".to_string());
    analyse(media.as_deref(), input, &kind, model)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-failure-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sidecar_round_trips_beside_the_capture() {
        let dir = temp_dir("roundtrip");
        let capture = dir.join("Show_1.mp4");
        std::fs::write(&capture, b"x").unwrap();
        assert!(load(&capture).is_none());
        let record = AutoDiagnosis {
            diagnosis:
                "Likely cause: disk full.\nEvidence: no capture log.\nNext steps: free space."
                    .to_string(),
            log_excerpt: None,
            log_source: None,
            model: Some("test:1b".into()),
            generated_ms: 42,
            kind: "capture".into(),
            error: Some("ffmpeg exited with an error".into()),
        };
        write(&capture, &record).unwrap();
        assert_eq!(load(&capture), Some(record));
        // The sidecar is an append-to-path name, not a replacement extension,
        // so it cannot collide with the capture or its .err.log.
        assert!(sidecar_path(&capture).ends_with("Show_1.mp4.diagnosis.json"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only the tail of a large log is read/returned; a missing or empty log
    /// is no evidence (None), never an empty "cause".
    #[test]
    fn read_tail_returns_only_the_end_of_a_large_log() {
        let dir = temp_dir("tail");
        let path = dir.join("a.err.log");
        std::fs::write(&path, format!("{}TAIL-MARKER", "noise ".repeat(2000))).unwrap();
        let tail = read_tail(&path, 64).expect("tail");
        assert!(tail.ends_with("TAIL-MARKER"), "{tail}");
        assert!(tail.len() <= 64, "byte cap honored: {}", tail.len());
        assert!(read_tail(&dir.join("missing.log"), 64).is_none());
        std::fs::write(dir.join("empty.log"), b"").unwrap();
        assert!(read_tail(&dir.join("empty.log"), 64).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Evidence is per capture, then the legacy session-dir logs (tuner
    /// pipelines) — a capture must never borrow another's log.
    #[test]
    fn capture_logs_are_per_recording_then_legacy_session_logs() {
        let candidates = capture_log_candidates(Path::new("/rec/Show_123.mp4"));
        assert_eq!(
            candidates[0],
            Path::new("/rec/Show_123.err.log"),
            "own log wins"
        );
        for legacy in ["ffmpeg.err.log", "zap.err.log", "tsp.err.log"] {
            assert!(
                candidates.iter().any(|p| p.ends_with(legacy)),
                "missing legacy candidate {legacy}: {candidates:?}"
            );
        }
    }

    /// A frozen provider playlist is the world's fault, not the recorder's —
    /// but the app is why the capture stopped, and the answer has to say so
    /// instead of "an external kill" (which the model then guessed about).
    #[test]
    fn a_stalled_capture_is_the_providers_freeze_and_not_a_recorder_bug() {
        let log = "[dvr] the provider stopped advancing the stream for 90s — the app took this \
                   capture down so the airing could continue";
        let cause = known_cause(
            Some("SIGKILL — no stderr at all: an external kill (an app restart or the OOM killer), not an ffmpeg error"),
            Some(log),
        )
        .expect("the stall signature");
        assert!(cause.cause.contains("stopped advancing"), "{}", cause.cause);
        assert!(!cause.ours, "a frozen stream is not ours to fix");
        let rendered = cause.render();
        assert!(rendered.contains("provider stopped advancing the stream"), "{rendered}");
        assert!(rendered.contains("restarted the capture"), "{rendered}");
    }

    /// Signatures the library has already seen are answered by the rules, with
    /// the offending line quoted — no model, so no "free disk space" fallback.
    /// A signal death explains itself, and a real ffmpeg error in the same
    /// text still wins: the kill is what happened last, not what went wrong.
    #[test]
    fn a_killed_capture_is_explained_as_an_outside_stop() {
        let kill = "SIGKILL — no stderr at all: an external kill (an app restart or the \
                    OOM killer), not an ffmpeg error (killed by signal 9)";
        let cause = known_cause(Some(kill), None).expect("the kill signature");
        assert!(cause.cause.contains("stopped from outside"), "{}", cause.cause);
        assert!(!cause.ours, "an outside stop is not a recorder bug");
        let rendered = cause.render();
        assert!(rendered.contains("no stderr"), "{rendered}");
        assert!(rendered.contains("OOM killer"), "{rendered}");

        // A capture that recorded fine and was then killed at teardown is not a
        // failure the model should guess about either.
        assert!(known_cause(Some("SIGTERM — an orderly stop"), None).is_some());
        // The exact sentence the library row carries (it wraps the exit note).
        let stored = "ffmpeg exited with an error (SIGKILL — no stderr at all: an external \
                      kill (an app restart or the OOM killer), not an ffmpeg error) (killed by \
                      signal 9)";
        assert!(
            known_cause(Some(stored), None).is_some(),
            "the row's own sentence must match"
        );
        // Ordering: the AC-3 refusal is the mechanism, the kill came after.
        let ac3 = "Codec 'ac3' (86019) is not supported by the bitstream filter 'aac_adtstoasc'
SIGKILL — an external kill";
        let cause = known_cause(Some(ac3), None).expect("ac3 still wins");
        assert!(cause.cause.contains("ac3"), "{}", cause.cause);
    }

    /// Every surface that has only a row's error text (a schedule row, a
    /// repaired partial) asks this one question, and the answer must follow the
    /// signature table's precedence: an AC-3 refusal that ended in a kill is
    /// the filter's fault, not an outside stop, and calling it one would hide
    /// the bug the defect report exists for.
    #[test]
    fn an_outside_stop_is_a_signal_with_nothing_else_behind_it() {
        let kill = "ffmpeg exited with an error (SIGKILL — no stderr at all: an external kill \
                    (an app restart or the OOM killer), not an ffmpeg error) (killed by signal 9)";
        assert!(stopped_from_outside(Some(kill)));
        assert!(stopped_from_outside(Some("SIGTERM — an orderly stop")));

        let ac3 = "Codec 'ac3' (86019) is not supported by the bitstream filter 'aac_adtstoasc' \
                   (killed by signal 9)";
        assert!(!stopped_from_outside(Some(ac3)), "the mechanism wins over the kill");
        assert!(!stopped_from_outside(Some("Error reading HTTP response: End of file")));
        assert!(!stopped_from_outside(Some("")));
        assert!(!stopped_from_outside(None));

        // The repair pass's own note says it, and that note is a signature in
        // its own right — otherwise a repaired partial gets a second, model-
        // invented explanation beside the app's sentence (bench 2026-11-03).
        let marked = "capture ended early — 15 min of video for a 60 min window — \
                      the app had stopped this capture from outside (a deploy or restart, the \
                      stall reaper, or the OOM killer)";
        assert!(stopped_from_outside(Some(marked)));
        let cause = known_cause(Some(marked), None).expect("the note is its own signature");
        assert!(cause.cause.contains("stopped from outside"), "{}", cause.cause);
        assert!(cause.evidence.unwrap_or_default().contains(OUTSIDE_STOP_MARK));
        // The plain note (a feed that simply ended) is not claimed as one.
        assert!(!stopped_from_outside(Some(
            "capture ended early — 15 min of video for a 60 min window"
        )));
    }

    /// The app writes these two sentences itself, and both used to reach a
    /// model: "interrupted (app exited during recording)" was read as a stream
    /// failure, and the partial note's "(source drop or app exit)" was answered
    /// by picking one and inventing a mechanism (bench 2026-11-03, media-box).
    #[test]
    fn the_apps_own_sentences_are_answers_not_questions() {
        let exited = "interrupted (app exited during recording) — joined from 2 part(s)";
        let cause = known_cause(Some(exited), None).expect("the app exit signature");
        assert!(cause.cause.contains("The app exited"), "{}", cause.cause);
        assert!(!cause.ours, "the app going away is not a recorder bug");
        assert!(stopped_from_outside(Some(exited)), "the app ended it");

        let closed = "interrupted (page reloaded or browser closed)";
        let cause = known_cause(Some(closed), None).expect("the page-close signature");
        assert!(cause.cause.contains("page that was recording"), "{}", cause.cause);
        assert!(stopped_from_outside(Some(closed)));

        // The partial note names BOTH possibilities, so the answer is the
        // ambiguity — and it must not claim the app ended it.
        let partial = "capture ended early — 18 min of video for a 25 min window (source drop or app exit)";
        let cause = known_cause(Some(partial), None).expect("the partial signature");
        assert!(cause.cause.contains("PARTIAL"), "{}", cause.cause);
        assert!(
            cause.cause.contains("cannot tell a source drop"),
            "the honest half: {}",
            cause.cause
        );
        assert!(!stopped_from_outside(Some(partial)), "the app cannot say which");
        // The other wording (a file that stopped writing) is the same note.
        assert!(known_cause(
            Some("capture ended early — it stopped writing 9 min into a 30 min window (source drop or app exit)"),
            None
        )
        .is_some());
    }

    /// A guessed post-mortem about one of those sentences is replaced by the
    /// rules' answer — and only a GUESS: a rules record for the same text is
    /// left alone, and so is a record about a different error.
    #[test]
    fn a_guess_about_a_partial_is_replaced_by_the_rules() {
        let dir = temp_dir("partial-repair");
        let note = "capture ended early — 18 min of video for a 25 min window (source drop or app exit)";
        let capture = dir.join("Duck_Dynasty.mp4");
        std::fs::write(&capture, vec![0u8; 4096]).unwrap();
        let guessed = AutoDiagnosis {
            diagnosis: "Likely cause: The demuxer failed to reference a short buffer.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("llama3.2:3b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some(note.into()),
        };
        write(&capture, &guessed).unwrap();

        let fresh = refresh_guessed_partial(&capture, Some(note)).expect("a guess is replaced");
        assert!(fresh.diagnosis.contains("PARTIAL"), "{}", fresh.diagnosis);
        assert_eq!(fresh.model, None, "no model wrote this one");
        // Idempotent: the rules' record for the same note is left alone.
        assert!(refresh_guessed_partial(&capture, Some(note)).is_none());

        // A rules record about the SAME note but for another error is not
        // this rule's business (the guess covers a different row text).
        let other = dir.join("Bull.mp4");
        std::fs::write(&other, vec![0u8; 32]).unwrap();
        let ac3 = AutoDiagnosis {
            diagnosis: "Likely cause: the AAC-only filter refused AC-3.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("llama3.2:3b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some("exit status 1".into()),
        };
        write(&other, &ac3).unwrap();
        assert!(refresh_guessed_partial(&other, Some(note)).is_none());
        assert_eq!(load(&other).unwrap(), ac3);
        // A capture with no stored record at all has nothing to repair.
        let bare = dir.join("Fed.mp4");
        std::fs::write(&bare, vec![0u8; 32]).unwrap();
        assert!(refresh_guessed_partial(&bare, Some(note)).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Records written before the rules knew about signal deaths carry a
    /// model's guess; the repair replaces them WITHOUT a model turn, and does
    /// not touch anything that is not a signal death.
    #[test]
    fn the_external_kill_repair_rewrites_only_a_killed_capture() {
        let dir = temp_dir("kill-repair");
        let capture = dir.join("Show_1.mp4");
        std::fs::write(&capture, vec![0u8; 2048]).unwrap();
        let guessed = AutoDiagnosis {
            diagnosis: "Likely cause: the demuxer hit a duration limit.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: Some("test:1b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some("SIGKILL — no stderr at all".into()),
        };
        write(&capture, &guessed).unwrap();

        let fresh = refresh_external_kill(&capture, Some("SIGKILL — no stderr at all"))
            .expect("the rules replace a guess about a kill");
        assert!(fresh.diagnosis.contains("stopped from outside"), "{}", fresh.diagnosis);
        assert_eq!(fresh.model, None, "no model wrote this one");
        assert!(load(&capture).unwrap().diagnosis.contains("stopped from outside"));

        // Idempotent: a rules answer for the same error is left alone.
        assert!(refresh_external_kill(&capture, Some("SIGKILL — no stderr at all")).is_none());

        // A capture that failed for its own reason is not this rule's business.
        let other = dir.join("Show_2.mp4");
        std::fs::write(&other, vec![0u8; 32]).unwrap();
        let ac3 = AutoDiagnosis {
            diagnosis: "Likely cause: the AAC-only filter refused AC-3.\n".into(),
            log_excerpt: None,
            log_source: None,
            model: None,
            generated_ms: 1,
            kind: "capture".into(),
            error: Some("exit status 1".into()),
        };
        write(&other, &ac3).unwrap();
        assert!(refresh_external_kill(&other, Some("exit status 1")).is_none());
        assert_eq!(load(&other).unwrap(), ac3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn known_causes_name_the_mechanism_from_the_log() {
        let ac3 =
            "[aac_adtstoasc @ 0x1] Codec 'ac3' (86019) is not supported by the bitstream filter \
                    'aac_adtstoasc'. Supported codecs are: aac (86018)\n\
                    [out#0/mp4] Output file does not contain any stream";
        let cause = known_cause(None, Some(ac3)).expect("ac3 signature");
        assert!(cause.cause.contains("ac3"), "{}", cause.cause);
        assert!(cause.cause.contains("aac_adtstoasc"), "{}", cause.cause);
        let rendered = cause.render();
        assert!(rendered.starts_with("Likely cause: "), "{rendered}");
        assert!(rendered.contains("onto ac3 audio"), "{rendered}");
        assert!(rendered.contains("Next steps:\n- "), "{rendered}");

        let segments = "[hls @ 0x2] URL https://x.test/beacon/ab/1920x1080_5058864?a=1 \
                        is not in allowed_segment_extensions";
        let cause = known_cause(None, Some(segments)).expect("segment signature");
        assert!(
            cause.cause.contains("no media extension"),
            "{}",
            cause.cause
        );
        assert!(cause
            .evidence
            .unwrap()
            .contains("allowed_segment_extensions"));

        let disk = "av_interleaved_write_frame(): No space left on device";
        assert!(known_cause(None, Some(disk))
            .unwrap()
            .cause
            .contains("filled up"));

        let reset = "[tls @ 0x3] IO error: Error number -10054 occurred";
        let cause = known_cause(None, Some(reset)).expect("reset signature");
        assert!(cause.cause.contains("CDN"), "{}", cause.cause);

        // A feed that stops answering: the commonest real signature in the
        // bench library and, until now, one the table did not know at all.
        let timeout = "[tls @ 0x5] Error in the pull function.\n\
                       [tls @ 0x5] IO error: Connection timed out";
        let cause = known_cause(
            Some("[tls @ 0x5] IO error: Connection timed out"),
            Some(timeout),
        )
        .expect("timeout signature");
        assert!(
            cause.cause.contains("stopped answering"),
            "{}",
            cause.cause
        );
        // The quote is the FIRST matching needle line, so a pull-function
        // failure quotes the pull-function line (the pair reads as one event).
        assert!(cause.evidence.unwrap().contains("Error in the pull function"));

        // …and the same class from the other direction: a refused connection,
        // the HBO feed that never opened, and a dead name.
        for dead_feed in [
            "[tcp @ 0x6] Connection to tcp://41.205.93.154:80 failed: Connection refused",
            "[in#0 @ 0x7] Error opening input: Connection timed out",
            "[tcp @ 0x8] Failed to resolve hostname tvsen7.aynascope.net",
            "[https @ 0x9] Stream ends prematurely at 281872, should be 1547248",
        ] {
            assert!(
                known_cause(Some(dead_feed), None).is_some(),
                "unreachable feed not recognised: {dead_feed}"
            );
        }

        // A damaged mux at the source: verbatim the only two lines in the
        // bench captures whose logs hold nothing else.
        let damaged = "[mpegts @ 0x564ef225c2c0] Tag b1 length violation new length 89 bytes remaining 27\n\
                       \x20\x20\x20\x20Last message repeated 12 times";
        let cause = known_cause(None, Some(damaged)).expect("damaged-mux signature");
        assert!(
            cause.cause.contains("transport stream was damaged"),
            "{}",
            cause.cause
        );
        assert!(cause
            .evidence
            .unwrap()
            .contains("Tag b1 length violation"));

        // A feed that also reset still gets the reset answer: the rules that
        // describe a dropped connection outrank the damage it leaves behind.
        let both = format!("{damaged}\n[tls @ 0x5] IO error: Connection reset by peer");
        assert!(
            known_cause(None, Some(&both))
                .unwrap()
                .cause
                .contains("CDN"),
            "a reset outranks the damaged packets"
        );

        let missing = "[https @ 0x4] Server returned 404 Not Found";
        assert!(known_cause(None, Some(missing))
            .unwrap()
            .cause
            .contains("404"));

        // The generic tail is a cause of last resort, and an error string is
        // searched just like a log.
        let empty = known_cause(
            Some("Error opening output file"),
            Some("Output file does not contain any stream"),
        );
        assert!(empty.unwrap().cause.contains("no audio/video stream"));
    }

    /// The defect decision reads the same table but answers a different
    /// question: a recorder argument bug is ours, a dead feed is not, and an
    /// unknown failure has no verdict at all.
    #[test]
    fn the_signature_says_whose_fault_it_was() {
        let ac3 =
            "[aac_adtstoasc @ 0x1] Codec 'ac3' (86019) is not supported by the bitstream filter \
                   'aac_adtstoasc'";
        assert_eq!(
            signature_verdict(None, Some(ac3)),
            Some(true),
            "our arguments"
        );
        let segments = "[hls @ 0x2] URL https://x.test/a/1920x1080_1?a=1 is not in \
                        allowed_segment_extensions";
        assert_eq!(signature_verdict(None, Some(segments)), Some(true));

        assert_eq!(
            signature_verdict(
                None,
                Some("av_interleaved_write_frame(): No space left on device")
            ),
            Some(false),
            "a full disk is not a code defect"
        );
        assert_eq!(
            signature_verdict(None, Some("[https @ 0x4] Server returned 404 Not Found")),
            Some(false)
        );
        assert_eq!(
            signature_verdict(Some("Error number -10054 occurred"), None),
            Some(false),
            "the error column counts too"
        );
        assert_eq!(
            signature_verdict(
                Some("[tls @ 0x5] Error in the pull function. | [tls @ 0x5] IO error: Connection timed out"),
                None
            ),
            Some(false),
            "a feed that stopped answering is not a code defect"
        );
        assert_eq!(
            signature_verdict(
                None,
                Some("[mpegts @ 0x6] Tag b1 length violation new length 89 bytes remaining 27")
            ),
            Some(false),
            "a damaged mux at the source is not a code defect"
        );

        assert_eq!(
            signature_verdict(Some("ffmpeg exited with code 1"), None),
            None
        );
    }

    /// Anything the rules do not recognise stays with the model — the table is
    /// an accelerator, not a gate that drops evidence.
    #[test]
    fn an_unrecognised_failure_is_left_to_the_model() {
        assert!(known_cause(
            Some("ffmpeg exited with code 1"),
            Some("[mov @ 0x1] moov atom not found")
        )
        .is_none());
        assert!(known_cause(None, None).is_none());
    }

    #[test]
    fn evidence_marks_a_deleted_capture_missing_and_reads_the_log_tail() {
        let dir = temp_dir("evidence");
        let capture = dir.join("Gone_2.mp4");
        let mut input = DiagnoseInput {
            file_path: Some(capture.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let (log, source) = gather_evidence(&mut input);
        assert!(log.is_none() && source.is_none());
        assert_eq!(input.file_missing, Some(true));
        assert_eq!(input.size_bytes, None);

        std::fs::write(&capture, b"0123456789").unwrap();
        std::fs::write(
            crate::media::capture_err_log_path(&capture),
            "line one: No space left on device\n",
        )
        .unwrap();
        let mut input = DiagnoseInput {
            file_path: Some(capture.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let (log, source) = gather_evidence(&mut input);
        assert!(log.unwrap().contains("No space left"));
        assert_eq!(source.as_deref(), Some("Gone_2.err.log"));
        assert_eq!(input.file_missing, Some(false));
        assert_eq!(input.size_bytes, Some(10));

        // Relative paths are never honored.
        let mut weird = DiagnoseInput {
            file_path: Some("../etc/passwd".into()),
            ..Default::default()
        };
        assert_eq!(gather_evidence(&mut weird), (None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
