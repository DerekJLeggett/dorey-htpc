//! Speech-to-text on ANOTHER machine.
//!
//! The app can always transcribe locally with the embedded `radio_stt.py` +
//! faster-whisper, but a headless box (media-box: i5-9500T, no GPU) spends ~30
//! minutes of CPU on a two-hour capture. A GPU box on the LAN does the same
//! work in ~7 minutes, so About -> Connection & Storage -> Speech-to-text host
//! can point the BATCH path (recordings, podcast episodes) at it.
//!
//! The endpoint is the OpenAI transcription shape, which the bundled
//! `scripts/stt-server.py` implements (faster-whisper behind HTTP) and which
//! also covers `speaches` and other compatible servers:
//!
//!   GET  /health                      readiness probe (falls back to /v1/models)
//!   POST /v1/audio/transcriptions     multipart: file, language, task, response_format
//!
//! What goes on the wire is EXTRACTED AUDIO, never the capture: a 2 h film is
//! 4.1 GB of MP4 and 264 MB of 16 kHz mono FLAC, and every second of the MP4
//! would be upload the model never reads.
//!
//! `verbose_json` segments are REQUIRED, not a nicety: playback captions read
//! `<stem>.vtt` cue times and podcast chapters snap model boundaries onto real
//! cues. A text-only answer is an error here, never a transcript with one
//! giant cue — silently losing timings is worse than falling back to local
//! whisper.
//!
//! Live radio captions may ride the host too (`--remote` to `radio_stt.py`,
//! see `live_wanted`): a 12 s window is a few hundred KB and a GPU answers in
//! ~3 s, inside the 10 s tick. The daemon itself polices the budget — a round
//! trip slower than the tick is abandoned and that window is transcribed
//! locally, three misses in a row turn the remote off for the session — so a
//! busy or half-asleep host cannot stall the caption strip.
//!
//! The voice assistant deliberately stays local: the wake word transcribes
//! every dormant utterance and throws it away, and that is the room's audio,
//! not a file the user asked about.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Precedence slot for the About choice (env is read as the fallback).
static BASE_URL: Mutex<Option<String>> = Mutex::new(None);
/// One cached probe per URL: (url, at, result).
static PROBE: Mutex<Option<(String, Instant, Status)>> = Mutex::new(None);
/// How long a probe answer is trusted. Long enough that a 3-minute capture
/// pass does not re-probe every row, short enough that starting the server
/// shows up while the user is still on the About page.
const PROBE_TTL: Duration = Duration::from_secs(20);
/// Health check budget; a LAN box answers in milliseconds.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// What About shows and what `stt_ready` consults.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub url: String,
    pub ready: bool,
    /// Model the server reports (its choice, not ours).
    pub model: Option<String>,
    pub device: Option<String>,
    pub error: Option<String>,
}

impl Status {
    fn unreachable(url: &str, error: impl Into<String>) -> Status {
        Status {
            url: url.to_string(),
            ready: false,
            model: None,
            device: None,
            error: Some(error.into()),
        }
    }
}

/// The About choice, if one was saved this session/launch.
pub fn preferred_url() -> Option<String> {
    BASE_URL.lock().ok().and_then(|v| v.clone())
}

/// The deployment override (`THEDOREY_STT_URL`), normalized.
pub fn env_url() -> Option<String> {
    std::env::var("THEDOREY_STT_URL")
        .ok()
        .map(|raw| normalize_url(&raw))
        .transpose()
        .ok()
        .flatten()
}

/// Where transcription requests go right now (About choice > env > none).
pub fn url() -> Option<String> {
    preferred_url().or_else(env_url)
}

/// May LIVE radio captions use the host? Yes whenever one is configured,
/// unless `THEDOREY_STT_REMOTE_LIVE=0` keeps the caption strip on this
/// machine's own model (a swap, not a removal: the fallback is the local one).
pub fn live_wanted() -> bool {
    std::env::var("THEDOREY_STT_REMOTE_LIVE")
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        })
        .unwrap_or(true)
}

/// Save (or clear) the About choice. Persisting it is the caller's job — the
/// command layer writes the `stt_host` pref and calls this.
pub fn set_url(raw: Option<&str>) -> Result<Option<String>, String> {
    let next = match raw.map(str::trim).filter(|v| !v.is_empty()) {
        Some(value) => Some(normalize_url(value)?),
        None => None,
    };
    if let Ok(mut slot) = BASE_URL.lock() {
        *slot = next.clone();
    }
    // A different server has a different model/device: do not answer About
    // from the previous one's probe.
    if let Ok(mut probe) = PROBE.lock() {
        *probe = None;
    }
    Ok(next)
}

/// `http://gpu-box:8021/` -> `http://gpu-box:8021`. Rejects anything that is not
/// an http(s) base URL: this value ends up in an outbound request, so a typo
/// must fail at save time rather than at 3 a.m. during a capture.
pub fn normalize_url(raw: &str) -> Result<String, String> {
    let value = raw.trim().trim_end_matches('/');
    if value.is_empty() {
        return Err("enter the speech-to-text host, e.g. http://gpu-box:8021".into());
    }
    let lowered = value.to_ascii_lowercase();
    if !(lowered.starts_with("http://") || lowered.starts_with("https://")) {
        return Err(format!("\"{raw}\" needs http:// or https://"));
    }
    let rest = &value[value.find("://").unwrap() + 3..];
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() {
        return Err(format!("\"{raw}\" has no host"));
    }
    if host.contains(' ') {
        return Err(format!("\"{raw}\" contains a space"));
    }
    // A path is allowed (a reverse proxy may mount it), but the API routes are
    // appended to it, so a query/fragment would be nonsense.
    if rest.contains('?') || rest.contains('#') {
        return Err(format!(
            "\"{raw}\" must be a base URL (no ?query or #fragment)"
        ));
    }
    Ok(value.to_string())
}

/// Is a remote backend configured AND answering? Feeds `media::stt_ready`, so
/// it is the gate the podcast/recording pipelines consult.
pub fn ready() -> bool {
    status().ready
}

/// Cached probe of the configured host (no URL means "not configured").
pub fn status() -> Status {
    let Some(url) = url() else {
        return Status::default();
    };
    if let Ok(cache) = PROBE.lock() {
        if let Some((cached_url, at, status)) = cache.as_ref() {
            if *cached_url == url && at.elapsed() < PROBE_TTL {
                return status.clone();
            }
        }
    }
    let probed = probe(&url);
    if let Ok(mut cache) = PROBE.lock() {
        *cache = Some((url, Instant::now(), probed.clone()));
    }
    probed
}

fn probe(url: &str) -> Status {
    let client = match reqwest::blocking::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(e) => return Status::unreachable(url, format!("http client: {e}")),
    };
    // /health is the bundled server's own route; /v1/models is what every
    // OpenAI-compatible server (speaches, whisper.cpp, …) has.
    for route in ["/health", "/v1/models"] {
        match client.get(format!("{url}{route}")).send() {
            Ok(resp) if resp.status().is_success() => {
                let body = resp.text().unwrap_or_default();
                let json: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                return Status {
                    url: url.to_string(),
                    ready: true,
                    model: json
                        .get("model")
                        .or_else(|| {
                            // /v1/models: {"data":[{"id": "..."}]}
                            json.get("data")
                                .and_then(|d| d.get(0))
                                .and_then(|m| m.get("id"))
                        })
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    device: json
                        .get("device")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    error: None,
                };
            }
            Ok(_) if route == "/health" => continue, // try /v1/models
            Ok(resp) => {
                return Status::unreachable(
                    url,
                    format!("{route} answered HTTP {}", resp.status()),
                );
            }
            Err(e) => return Status::unreachable(url, short_error(&e)),
        }
    }
    Status::unreachable(url, "no /health and no /v1/models route")
}

fn short_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "timed out".to_string();
    }
    if err.is_connect() {
        return "connection refused".to_string();
    }
    err.to_string()
}

/// One cue from the server's verbose_json segments.
#[derive(Clone, Debug, PartialEq)]
pub struct Cue {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// Language/task request fields, from the SAME dialect `radio_stt.py` uses
/// (`THEDOREY_RADIO_STT_LANG`, default `en`): `en`, `translate` (any language
/// into English), `auto` (whatever is spoken), or an ISO-639 code (pinned).
/// The default is pinned English on purpose — a multilingual model left to
/// auto-detect flips a station's captions between languages mid-programme.
pub fn request_fields() -> Vec<(&'static str, String)> {
    let raw = std::env::var("THEDOREY_RADIO_STT_LANG")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut fields: Vec<(&'static str, String)> = vec![("response_format", "verbose_json".into())];
    match raw.as_str() {
        "" | "en" | "english" => {
            fields.push(("language", "en".into()));
            fields.push(("task", "transcribe".into()));
        }
        "translate" => {
            // No language: the server auto-detects and translates into English
            // (whisper only translates X -> en).
            fields.push(("task", "translate".into()));
        }
        "auto" | "any" => {}
        code if code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic()) => {
            fields.push(("language", code.to_string()));
        }
        _ => {
            fields.push(("language", "en".into()));
            fields.push(("task", "transcribe".into()));
        }
    }
    // A server that requires `model` (speaches, OpenAI) needs it named; the
    // bundled server ignores it and reports its own.
    if let Ok(model) = std::env::var("THEDOREY_STT_REMOTE_MODEL") {
        let model = model.trim();
        if !model.is_empty() {
            fields.push(("model", model.to_string()));
        }
    }
    fields
}

/// `83.4` -> `"01:23.400"` — the timestamp dialect in `radio_stt.py`'s `.txt`
/// sidecar and every `.vtt` cue the app already reads.
pub fn cue_ts(seconds: f64) -> String {
    let ms_total = (seconds.max(0.0) * 1000.0).round().max(0.0) as u64;
    let (hours, rem) = (ms_total / 3_600_000, ms_total % 3_600_000);
    let (minutes, rem) = (rem / 60_000, rem % 60_000);
    let (sec, ms) = (rem / 1000, rem % 1000);
    if hours > 0 {
        format!("{hours:02}:{minutes:02}:{sec:02}.{ms:03}")
    } else {
        format!("{minutes:02}:{sec:02}.{ms:03}")
    }
}

/// Server segments -> the cue list the sidecar writer wants.
///
/// Filters mirror `radio_stt.py`'s batch writer exactly (drop text shorter
/// than 2 chars, give every cue at least 0.3 s) so a remote transcript is not
/// subtly different from a local one.
pub fn cues_from_segments(segments: &[Cue]) -> Vec<Cue> {
    segments
        .iter()
        .filter_map(|seg| {
            let text = seg.text.trim().to_string();
            if text.chars().count() < 2 {
                return None;
            }
            Some(Cue {
                start: seg.start.max(0.0),
                end: seg.end.max(seg.start.max(0.0) + 0.3),
                text,
            })
        })
        .collect()
}

#[derive(serde::Deserialize)]
struct SegmentBody {
    #[serde(default)]
    start: f64,
    #[serde(default)]
    end: f64,
    #[serde(default)]
    text: String,
}

#[derive(serde::Deserialize)]
struct TranscriptBody {
    #[serde(default)]
    segments: Vec<SegmentBody>,
    #[serde(default)]
    text: String,
}

/// Parse a verbose_json transcription answer into cues. Text-only answers are
/// an ERROR: without segment times the `.vtt` cannot drive captions or
/// chapters, and a single cue spanning the whole recording is a lie.
fn parse_transcript(body: &str) -> Result<Vec<Cue>, String> {
    let parsed: TranscriptBody = serde_json::from_str(body)
        .map_err(|e| format!("speech-to-text host sent invalid JSON: {e}"))?;
    let raw: Vec<Cue> = parsed
        .segments
        .iter()
        .map(|s| Cue {
            start: s.start,
            end: s.end,
            text: s.text.clone(),
        })
        .collect();
    let cues = cues_from_segments(&raw);
    if cues.is_empty() {
        if !parsed.text.trim().is_empty() {
            return Err(
                "speech-to-text host returned text without timed segments (ask for verbose_json)"
                    .to_string(),
            );
        }
        return Err("speech-to-text host heard no speech".to_string());
    }
    Ok(cues)
}

/// Extract the audio the model needs: 16 kHz mono FLAC. Returns the temp file
/// (caller removes it) — ffmpeg runs for video captures too, so this is the
/// same "decode the media once" cost a local transcription pays.
fn extract_audio(media: &Path) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let out = std::env::temp_dir().join(format!("thedorey-stt-{stamp}.flac"));
    let output = crate::media::tool_command("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
        .arg(media)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac"])
        .arg(&out)
        .output()
        .map_err(|e| format!("could not run ffmpeg: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&out);
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "could not extract audio ({}): {}",
            output.status,
            detail.lines().last().unwrap_or("ffmpeg failed")
        ));
    }
    Ok(out)
}

/// Build the multipart body by hand (no reqwest `multipart` feature, and the
/// file is streamed into the buffer once): a boundary, one `file` part, then
/// the form fields.
fn multipart_body(
    file: &Path,
    fields: &[(&'static str, String)],
) -> Result<(Vec<u8>, String), String> {
    let boundary = format!(
        "thedorey-stt-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.flac\"\r\nContent-Type: audio/flac\r\n\r\n"
        )
        .as_bytes(),
    );
    let mut handle =
        std::fs::File::open(file).map_err(|e| format!("could not read extracted audio: {e}"))?;
    std::io::copy(&mut handle, &mut body)
        .map_err(|e| format!("could not read extracted audio: {e}"))?;
    for (name, value) in fields {
        body.extend_from_slice(
            format!("\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}")
                .as_bytes(),
        );
    }
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    Ok((body, format!("multipart/form-data; boundary={boundary}")))
}

/// Transcribe one media file on the configured host and write the SAME sidecar
/// pair a local run writes (`<stem>.vtt` + `<stem>.txt`), stamped with where
/// it came from. Returns how many cues landed.
pub fn transcribe_to_sidecars(media: &Path, timeout: Duration) -> Result<usize, String> {
    let url = url().ok_or_else(|| "no speech-to-text host is configured".to_string())?;
    if !media.is_file() {
        return Err(format!("media missing at {}", media.display()));
    }
    let audio = extract_audio(media)?;
    let result = upload_and_parse(&url, &audio, timeout);
    let _ = std::fs::remove_file(&audio);
    let (cues, detail) = result?;
    let pairs: Vec<(String, String, String)> = cues
        .iter()
        .map(|c| (cue_ts(c.start), cue_ts(c.end), c.text.clone()))
        .collect();
    let note = format!("NOTE thedorey-stt: remote {url}");
    if !crate::media::write_stt_sidecars(media, &pairs, Some(&note), None) {
        return Err("could not write the transcript sidecars".to_string());
    }
    eprintln!(
        "[stt] {} cues from {} ({})",
        pairs.len(),
        url,
        detail.unwrap_or_default()
    );
    Ok(pairs.len())
}

fn upload_and_parse(
    url: &str,
    audio: &Path,
    timeout: Duration,
) -> Result<(Vec<Cue>, Option<String>), String> {
    let fields = request_fields();
    let (body, content_type) = multipart_body(audio, &fields)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let resp = client
        .post(format!("{url}/v1/audio/transcriptions"))
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body)
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                format!("speech-to-text host timed out ({url})")
            } else if e.is_connect() {
                format!("could not reach speech-to-text host ({url})")
            } else {
                format!("speech-to-text request failed: {e}")
            }
        })?;
    let status = resp.status();
    let text = resp.text().unwrap_or_default();
    if !status.is_success() {
        // The server's own message is far more useful than "HTTP 400"
        // (missing model, unsupported audio), so surface it trimmed.
        let body = text.trim();
        let detail = serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .or_else(|| v.get("error"))
                    .and_then(|e| e.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| body.chars().take(200).collect());
        return Err(format!(
            "speech-to-text host answered HTTP {status}: {detail}"
        ));
    }
    let cues = parse_transcript(&text)?;
    let language = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| {
            v.get("language")
                .and_then(|l| l.as_str())
                .map(str::to_string)
        });
    Ok((cues, language))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_urls_and_rejects_typos() {
        assert_eq!(
            normalize_url(" http://gpu-box:8021/ ").unwrap(),
            "http://gpu-box:8021"
        );
        assert_eq!(
            normalize_url("https://stt.local/base").unwrap(),
            "https://stt.local/base"
        );
        assert!(normalize_url("gpu-box:8021").is_err(), "scheme is required");
        assert!(normalize_url("ftp://gpu-box").is_err());
        assert!(normalize_url("http://").is_err());
        assert!(normalize_url("http://gpu-box:8021/?x=1").is_err());
        assert!(normalize_url("   ").is_err());
    }

    #[test]
    fn cues_come_from_segments_not_text() {
        let body = r#"{
            "task": "transcribe", "language": "en",
            "text": "hello there friend",
            "segments": [
                {"id": 0, "start": 1.0, "end": 2.5, "text": "hello there"},
                {"id": 1, "start": 2.5, "end": 2.6, "text": " "},
                {"id": 2, "start": 3.0, "end": 3.0, "text": "friend"}
            ]
        }"#;
        let cues = parse_transcript(body).expect("segments");
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].text, "hello there");
        // Short cues get the same 0.3 s floor radio_stt.py gives them.
        assert!((cues[1].end - 3.3).abs() < 1e-9);
    }

    #[test]
    fn text_without_segments_is_an_error_not_a_transcript() {
        let err = parse_transcript(r#"{"text": "no timings here"}"#).unwrap_err();
        assert!(err.contains("timed segments"), "{err}");
        assert!(parse_transcript(r#"{"segments": []}"#).is_err());
        assert!(parse_transcript("not json").is_err());
    }

    #[test]
    fn cue_timestamps_match_the_sidecar_dialect() {
        assert_eq!(cue_ts(0.0), "00:00.000");
        assert_eq!(cue_ts(83.4), "01:23.400");
        assert_eq!(cue_ts(3725.5), "01:02:05.500");
        assert_eq!(cue_ts(-4.0), "00:00.000");
    }

    #[test]
    fn request_fields_pin_english_and_honor_translate() {
        // The process-wide env is read per call; other tests must not race it.
        let lock = std::sync::Mutex::new(());
        let _guard = lock.lock().unwrap();
        std::env::remove_var("THEDOREY_RADIO_STT_LANG");
        std::env::remove_var("THEDOREY_STT_REMOTE_MODEL");
        let fields = request_fields();
        assert!(fields.contains(&("language", "en".to_string())));
        assert!(fields.contains(&("task", "transcribe".to_string())));
        assert!(fields.contains(&("response_format", "verbose_json".to_string())));

        std::env::set_var("THEDOREY_RADIO_STT_LANG", "translate");
        let fields = request_fields();
        assert!(
            !fields.iter().any(|(k, _)| *k == "language"),
            "translate auto-detects"
        );
        assert!(fields.contains(&("task", "translate".to_string())));

        std::env::set_var("THEDOREY_RADIO_STT_LANG", "es");
        assert!(request_fields().contains(&("language", "es".to_string())));

        std::env::set_var("THEDOREY_RADIO_STT_LANG", "nonsense");
        assert!(request_fields().contains(&("language", "en".to_string())));

        std::env::remove_var("THEDOREY_RADIO_STT_LANG");
    }

    #[test]
    fn the_about_choice_beats_the_env_and_clears() {
        std::env::set_var("THEDOREY_STT_URL", "http://env-box:8021");
        assert_eq!(url().as_deref(), Some("http://env-box:8021"));
        set_url(Some("http://gpu-box:8021/")).unwrap();
        assert_eq!(url().as_deref(), Some("http://gpu-box:8021"));
        set_url(None).unwrap();
        assert_eq!(url().as_deref(), Some("http://env-box:8021"));
        std::env::remove_var("THEDOREY_STT_URL");
        assert_eq!(url(), None);
    }

    /// Live proof against a real host (the bundled `scripts/stt-server.py`),
    /// because everything interesting here is a wire contract — probe,
    /// multipart upload, verbose_json segments, sidecar provenance:
    ///
    ///   THEDOREY_LIVE_STT_URL=http://127.0.0.1:8021 THEDOREY_LIVE_MEDIA=/tmp/clip.flac \
    ///     cargo test --lib stt_remote::tests::live_transcribe -- --ignored --nocapture
    #[test]
    #[ignore = "live: needs a running speech-to-text host and a media file"]
    fn live_transcribe_through_a_host() {
        let url = std::env::var("THEDOREY_LIVE_STT_URL").expect("THEDOREY_LIVE_STT_URL");
        let media = std::path::PathBuf::from(
            std::env::var("THEDOREY_LIVE_MEDIA").expect("THEDOREY_LIVE_MEDIA"),
        );
        set_url(Some(&url)).unwrap();
        let status = status();
        assert!(
            status.ready,
            "host at {url} must answer: {:?}",
            status.error
        );
        eprintln!("probe: {status:?}");

        let cues = transcribe_to_sidecars(&media, Duration::from_secs(900)).expect("transcribe");
        assert!(cues > 0, "a spoken clip must produce cues");

        let vtt = std::fs::read_to_string(media.with_extension("vtt")).expect("vtt");
        assert!(vtt.starts_with("WEBVTT\n\n"), "{vtt:.120}");
        assert!(
            vtt.contains("NOTE thedorey-stt: remote"),
            "provenance note missing"
        );
        let txt = std::fs::read_to_string(media.with_extension("txt")).expect("txt");
        // The `.txt` line format the Ollama analyses and transcript search read.
        assert!(txt.starts_with('['), "{txt:.80}");
        eprintln!(
            "\n{cues} cues, first lines:\n{}",
            txt.lines().take(3).collect::<Vec<_>>().join("\n")
        );
    }

    #[test]
    fn a_multipart_upload_carries_the_file_and_the_asked_fields() {
        let dir = std::env::temp_dir().join(format!("stt-multipart-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.flac");
        std::fs::write(&file, b"fLaC-fake").unwrap();
        let fields = vec![
            ("language", "en".to_string()),
            ("task", "transcribe".to_string()),
        ];
        let (body, ctype) = multipart_body(&file, &fields).unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(ctype.starts_with("multipart/form-data; boundary="));
        assert!(text.contains("name=\"file\"; filename=\"audio.flac\""));
        assert!(text.contains("fLaC-fake"));
        assert!(text.contains("name=\"language\"\r\n\r\nen"));
        assert!(text.trim_end().ends_with("--"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
