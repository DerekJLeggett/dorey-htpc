// ---- The SPOKEN episode: its own audio -> a transcript -> the local model ---
//
// The analysis next door reads the creator's DESCRIPTION, and that is the
// honest ceiling of what YouTube's API publishes: `captions.download` is
// owner-only (403 for anybody else), so a box that only speaks the Data API has
// no words to read. What it CAN have is the episode's own sound track, and the
// two halves that turn sound into an answer already exist in this app:
// `media::transcribe_media_now` (the remote STT host first, then the embedded
// whisper — the same call the podcast pipeline makes) and `ollama::chat_json`
// (the same analysis model every other summary uses).
//
// The download is deliberately NOT part of this app. It ships no
// stream-extraction path and never fetches YouTube media bytes for playback —
// that is a terms question and a signature race this codebase stays out of. So
// the fetch goes through an EXTERNAL `yt-dlp` the OPERATOR installs (or points
// at with `THEDOREY_YTDLP`), and with none present the page says exactly that
// and the description-based analysis still works. One consequence worth naming:
// this is the app's only permitted path to those bytes, it is a press rather
// than something a worker does on its own, and nothing about playback changes.
//
// What lands on disk, and why each piece is where it is:
//  * `<app-data>/youtube-audio/<videoId>.<ext>` — the audio, capped at
//    `AUDIO_MAX_BYTES` (a two-hour episode is ~120 MB), removed by nobody but
//    the operator: re-analysing an episode must not pay the download twice.
//  * `<app-data>/youtube-audio/<videoId>.txt` + `.vtt` — whisper's own
//    sidecars, written by `transcribe_media_now` beside the audio, so a second
//    press is free and the cue list survives a restart.
//  * the analysis record (`youtube-analysis/<id>.json`, next door) carries the
//    SOURCE and the size of what the model read, so a summary can never pretend
//    it heard an episode whose transcript was never made.
const AUDIO_DIR: &str = "youtube-audio";
/// 600 MB, the same ceiling the podcast cache uses for one episode.
const AUDIO_MAX_BYTES: u64 = 600 * 1024 * 1024;
/// A stalled CDN must not wedge a press for ever.
const DOWNLOAD_TIMEOUT_SECS: u64 = 1_200;
/// A two-hour episode on a CPU box transcribes in well under this; the timeout
/// exists so a wedged child is killed rather than held.
const TRANSCRIBE_TIMEOUT_SECS: u64 = 2_700;
/// How much speech one model turn is handed. The transcript is not truncated
/// blindly: `speech_excerpt` keeps the opening AND the close, because the
/// ending of a video is where the conclusion is.
const MAX_SPEECH_CHARS: usize = 24_000;
const EXCERPT_CHARS: usize = 280;
/// `/usr/bin/yt-dlp` by default; an operator who keeps it elsewhere names it.
const YTDLP_ENV: &str = "THEDOREY_YTDLP";

/// What this box knows about one episode's spoken words. Small on purpose: the
/// transcript itself is a file, and what a page draws is how much of it there is.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeTranscript {
    pub video_id: String,
    /// `audio` — the words came out of the episode's own sound track. A string
    /// rather than a flag because a second source later (a pasted transcript)
    /// has to be nameable without changing the record's shape.
    pub source: String,
    pub chars: u32,
    pub words: u32,
    /// The opening of the transcript, for a page that wants to show what was
    /// read without carrying a two-hour document over the IPC bridge.
    pub excerpt: String,
    pub at_ms: i64,
    pub note: Option<String>,
}

fn audio_dir(app_data: &Path) -> PathBuf {
    app_data.join(AUDIO_DIR)
}

/// whisper's sidecar base for a video, whatever extension its audio landed
/// with: `Path::with_extension` is what `transcribe_media_now` uses, so both
/// sides must name the same file.
fn transcript_text_path(app_data: &Path, video_id: &str) -> PathBuf {
    audio_dir(app_data).join(format!("{video_id}.txt"))
}

fn episode_watch_url(video_id: &str) -> String {
    format!("https://www.youtube.com/watch?v={video_id}")
}

/// The external downloader, or why there is none.
///
/// `THEDOREY_YTDLP` is the deployment's own path; otherwise `yt-dlp` is looked
/// for on PATH by running it, because a present-but-broken shim must not read
/// as working. `--version` is the cheapest question that proves it runs.
fn ytdlp_binary() -> Result<String, String> {
    if let Some(path) = std::env::var(YTDLP_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return Ok(path);
    }
    let ran = std::process::Command::new("yt-dlp")
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    if ran {
        return Ok("yt-dlp".to_string());
    }
    Err(format!(
        "transcribing an episode needs `yt-dlp` on this box to fetch its audio — install it, or \
         set {YTDLP_ENV} to its path. The description-based analysis needs nothing."
    ))
}

/// The argument list, pure so its shape is pinned without a network.
///
/// `-o <dir>/<id>.%(ext)s` and then `find_downloaded` looks the result up: the
/// audio format a page serves is not always the one asked for (`--audio-format`
/// is a conversion, not a promise), and a fixed `.m4a` name would silently miss
/// a build that answered `.webm`.
fn download_args(dir: &Path, video_id: &str) -> Vec<String> {
    vec![
        "--no-playlist".into(),
        "--no-warnings".into(),
        "--no-progress".into(),
        "--force-overwrites".into(),
        "-f".into(),
        "bestaudio/best".into(),
        "-x".into(),
        "--audio-format".into(),
        "m4a".into(),
        "-o".into(),
        dir.join(format!("{video_id}.%(ext)s"))
            .to_string_lossy()
            .into_owned(),
        episode_watch_url(video_id),
    ]
}

/// What a downloader's own words MEAN, when the cause is its age rather than
/// this app.
///
/// YouTube's bot wall arrives as "The page needs to be reloaded" and an empty
/// format list as "Requested format is not available" — both are a stale
/// `yt-dlp`, and a press that shows only that reads as a defect in this feature
/// (bench 2026-11-18: the box's `/usr/bin/yt-dlp` was 2025.04.30 and refused
/// every current video while this app's own half was working). Pure, so the
/// sentences are pinned without a network.
fn download_failure_hint(tail: &str) -> Option<&'static str> {
    let lower = tail.to_ascii_lowercase();
    if lower.contains("page needs to be reloaded") || lower.contains("sign in to confirm") {
        Some(
            " — that is the downloader being out of date rather than this app: upgrade yt-dlp \
             (pipx upgrade yt-dlp, or set THEDOREY_YTDLP to a current one) and press again",
        )
    } else if lower.contains("requested format is not available") {
        Some(
            " — YouTube offered no audio-only format this downloader understands; a current \
             yt-dlp is the usual fix",
        )
    } else {
        None
    }
}

/// An audio file a downloader could have written.
fn audio_extension(name: &str) -> bool {
    matches!(
        name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str(),
        "m4a" | "mp3" | "opus" | "webm" | "mka" | "aac" | "flac" | "wav" | "ogg" | "mp4"
    )
}

/// Run the downloader with a deadline. Its stdout is discarded and its stderr
/// kept for the failure sentence: "yt-dlp exited 1" alone cannot tell a private
/// video from a missing ffmpeg.
fn download_audio(binary: &str, dir: &Path, video_id: &str) -> Result<PathBuf, String> {
    if std::fs::create_dir_all(dir).is_err() {
        return Err("could not create the audio directory".to_string());
    }
    let mut child = std::process::Command::new(binary)
        .args(download_args(dir, video_id))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| format!("could not run {binary}: {error}"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(DOWNLOAD_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    let mut tail = String::new();
                    if let Some(mut stderr) = child.stderr.take() {
                        let _ = std::io::Read::read_to_string(&mut stderr, &mut tail);
                    }
                    let tail: String = tail
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .collect::<Vec<_>>()
                        .join(" | ");
                    let hint = download_failure_hint(&tail).unwrap_or("");
                    return Err(if tail.is_empty() {
                        format!("{binary} could not fetch this episode's audio ({status}){hint}")
                    } else {
                        format!(
                            "{binary} could not fetch this episode's audio ({status}): {}{hint}",
                            tail.chars().take(300).collect::<String>()
                        )
                    });
                }
                break;
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(300));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "the audio download did not finish within {} min",
                    DOWNLOAD_TIMEOUT_SECS / 60
                ));
            }
        }
    }
    let audio = find_downloaded_by_dir(dir, video_id)
        .ok_or_else(|| format!("{binary} finished without writing an audio file"))?;
    let size = std::fs::metadata(&audio).map(|meta| meta.len()).unwrap_or(0);
    if size == 0 {
        return Err("the downloaded audio is empty".to_string());
    }
    if size > AUDIO_MAX_BYTES {
        let _ = std::fs::remove_file(&audio);
        return Err(format!(
            "this episode's audio is {} MB, over the {} MB limit — a live stream or an \
             extremely long episode; nothing was kept",
            size / (1024 * 1024),
            AUDIO_MAX_BYTES / (1024 * 1024)
        ));
    }
    Ok(audio)
}

/// The audio this box holds for a video, newest last. The `.txt`/`.vtt` beside
/// it share the stem, so the extension is what separates them from it.
fn find_downloaded_by_dir(dir: &Path, video_id: &str) -> Option<PathBuf> {
    find_in(dir, video_id).map(|(_, path)| path)
}

fn find_in(dir: &Path, video_id: &str) -> Option<(i64, PathBuf)> {
    let mut found: Vec<(i64, PathBuf)> = Vec::new();
    for entry in std::fs::read_dir(dir).ok()? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.file_stem().and_then(|s| s.to_str()) != Some(video_id) || !audio_extension(name) {
            continue;
        }
        let at = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|delta| delta.as_millis() as i64)
            .unwrap_or(0);
        found.push((at, path));
    }
    found.sort_by_key(|(at, _)| *at);
    found.pop()
}

/// whisper's sidecar is one cue per line with a `[MM:SS.mmm]` prefix.
///
/// Everything downstream wants PROSE: the cue clock is the transcriber's own
/// clock rather than the video's, and reading the stamps broke two things at
/// once — the model was handed a column of times as part of the text, and the
/// same episode reported a different size depending on which half answered
/// (bench 2026-11-18: 185 words from the press, 197 from the analysis, both of
/// the same transcript). One normaliser, used by both.
fn spoken_text(raw: &str) -> String {
    raw.lines()
        .map(|line| {
            let line = line.trim();
            match line.find(']') {
                Some(end) if line.starts_with('[') => line[end + 1..].trim(),
                _ => line,
            }
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The transcript's own words, if this box has one.
pub fn transcript_text(app_data: &Path, video_id: &str) -> Option<String> {
    if !valid_video_id(video_id) {
        return None;
    }
    let raw = std::fs::read_to_string(transcript_text_path(app_data, video_id)).ok()?;
    let text = spoken_text(&raw);
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

/// The record the page draws, rebuilt from the sidecar on disk (its mtime is
/// when it was written, which is what "transcribed …" means).
pub fn stored_transcript(app_data: &Path, video_id: &str) -> Option<YoutubeTranscript> {
    let text = transcript_text(app_data, video_id)?;
    let at_ms = std::fs::metadata(transcript_text_path(app_data, video_id))
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|delta| delta.as_millis() as i64)
        .unwrap_or(0);
    Some(transcript_record(video_id, &text, at_ms, None))
}

fn transcript_record(
    video_id: &str,
    text: &str,
    at_ms: i64,
    note: Option<String>,
) -> YoutubeTranscript {
    let words = text.split_whitespace().count() as u32;
    let excerpt: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(EXCERPT_CHARS)
        .collect();
    YoutubeTranscript {
        video_id: video_id.to_string(),
        source: "audio".to_string(),
        chars: text.chars().count() as u32,
        words,
        excerpt,
        at_ms,
        note,
    }
}

/// Exactly `max` characters at most, keeping the OPENING and the CLOSE.
///
/// A blind `take(max)` spends the whole budget on the first ten minutes, which
/// for a talk is the sponsor read — and the ending of a video is where the
/// conclusion is. Both halves are cut on a word boundary so the model is not
/// handed half a word, and the join is marked so it cannot read as one
/// continuous sentence.
pub fn speech_excerpt(text: &str, max: usize) -> String {
    let clean: Vec<&str> = text.split_whitespace().collect();
    let joined = clean.join(" ");
    if joined.chars().count() <= max {
        return joined;
    }
    let head_budget = (max as f64 * 0.6) as usize;
    let tail_budget = max.saturating_sub(head_budget + 3);
    let head: String = joined.chars().take(head_budget).collect();
    let head = head.rsplit_once(' ').map(|(kept, _)| kept).unwrap_or(&head).trim().to_string();
    let tail: String = joined
        .chars()
        .rev()
        .take(tail_budget)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let tail = tail.split_once(' ').map(|(_, kept)| kept).unwrap_or(&tail).trim().to_string();
    format!("{head} … {tail}")
}

/// Fetch (if needed), transcribe (if needed), and answer what this box holds.
///
/// `force` re-does BOTH halves: a press that asks again after a bad transcript
/// must not hand back the same file, which is why the audio is removed first
/// rather than reused.
pub fn transcribe_episode(
    app_data: &Path,
    video_id: &str,
    force: bool,
) -> Result<YoutubeTranscript, String> {
    let video_id = video_id.trim();
    if !valid_video_id(video_id) {
        return Err("That is not a YouTube video id.".to_string());
    }
    if !force {
        if let Some(kept) = stored_transcript(app_data, video_id) {
            return Ok(kept);
        }
    }
    let dir = audio_dir(app_data);
    if force {
        if let Some(previous) = find_in(&dir, video_id) {
            let _ = std::fs::remove_file(previous.1);
        }
        let _ = std::fs::remove_file(transcript_text_path(app_data, video_id));
        let _ = std::fs::remove_file(audio_dir(app_data).join(format!("{video_id}.vtt")));
    }
    let audio = match find_downloaded_by_dir(&dir, video_id) {
        Some(path) if !force => path,
        _ => {
            let binary = ytdlp_binary()?;
            download_audio(&binary, &dir, video_id)?
        }
    };
    if !crate::media::stt_ready() {
        return Err(
            "the audio is here, but speech-to-text is not installed — install it from About → \
             Speech-to-text, then press Transcribe again"
                .to_string(),
        );
    }
    eprintln!(
        "[youtube] transcribing {video_id} from {}",
        audio.display()
    );
    let raw = crate::media::transcribe_media_now(
        &audio,
        Duration::from_secs(TRANSCRIBE_TIMEOUT_SECS),
    )?;
    // The batch path already strips the stamps; this makes the two readers one
    // rule rather than two that happen to agree today.
    let text = spoken_text(&raw);
    if text.trim().is_empty() {
        return Err("this episode's audio carried no speech".to_string());
    }
    Ok(transcript_record(
        video_id,
        &text,
        now_ms(),
        Some(
            "Read from the episode's own audio on this machine: the sound track was fetched with \
             the external downloader, then transcribed here (the remote speech host when one is \
             configured, otherwise the embedded whisper)."
                .to_string(),
        ),
    ))
}

const TRANSCRIPT_SYSTEM: &str =
    "You are reading a speech-to-text transcript of a YouTube episode's own audio, so expect \
errors, fragments and repeated lines. Timestamps, when present, are the video's clock. Never \
invent facts, guests, numbers or scenes that are not in the transcript — it is the only thing you \
have. No preamble.\n\
Answer with ONE JSON object and nothing else, in this shape: {\"summary\": \"...\", \"topics\": \
[\"...\"]}.\n\
Rules: the summary is one short paragraph (three to five sentences) saying what the episode is \
about and the points it makes, in order. Topics are short noun phrases (two to five words), at \
most eight, no duplicates, no numbering, and only ones the transcript really discusses.";

/// The prompt a transcript is analysed with: the episode's identity, the fact
/// that these are SPOKEN words, and the excerpt.
fn transcript_prompt(episode: &YoutubeEpisode, channel: &str, transcript: &str) -> String {
    format!(
        "Title: {}\nChannel: {}\n\nTranscript of the episode's audio:\n{}",
        episode.title,
        if channel.trim().is_empty() {
            "unknown"
        } else {
            channel.trim()
        },
        speech_excerpt(transcript, MAX_SPEECH_CHARS)
    )
}

#[cfg(test)]
mod audio_tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("yt-audio-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_download_asks_for_audio_only_and_names_the_file_by_its_id() {
        let dir = std::env::temp_dir().join("audio");
        let args = download_args(&dir, "abc123XYZ");
        let joined = args.join(" ");
        assert!(joined.contains("--no-playlist"), "a watch URL is one video: {joined}");
        assert!(joined.contains("-x") && joined.contains("--audio-format m4a"), "{joined}");
        assert!(joined.contains("-f bestaudio/best"), "{joined}");
        // The output template keeps the ID as the stem, which is what the
        // transcript sidecar and the analysis record are keyed by. The
        // separator is the platform's, so build the expectation the same way.
        let template = dir.join("abc123XYZ.%(ext)s");
        assert!(
            joined.contains(&template.display().to_string()),
            "{joined}"
        );
        assert!(args.last().unwrap().ends_with("/watch?v=abc123XYZ"), "{joined}");
    }

    #[test]
    fn only_an_audio_file_counts_as_the_download() {
        let dir = temp_dir("find");
        std::fs::write(dir.join("abc123XYZ.txt"), "words").unwrap();
        std::fs::write(dir.join("abc123XYZ.vtt"), "WEBVTT").unwrap();
        assert!(
            find_downloaded_by_dir(&dir, "abc123XYZ").is_none(),
            "the sidecars share the stem and must never be transcribed as audio"
        );
        std::fs::write(dir.join("abc123XYZ.webm"), "bytes").unwrap();
        let found = find_downloaded_by_dir(&dir, "abc123XYZ").expect("the audio is found");
        assert_eq!(found.extension().and_then(|e| e.to_str()), Some("webm"));
        // Another video's audio is not this one's.
        assert!(find_downloaded_by_dir(&dir, "def456UVW").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_excerpt_keeps_both_ends_and_stays_inside_its_budget() {
        let text = (0..400).map(|n| format!("word{n}")).collect::<Vec<_>>().join(" ");
        let excerpt = speech_excerpt(&text, 120);
        assert!(excerpt.chars().count() <= 120 + 8, "bounded: {}", excerpt.chars().count());
        assert!(excerpt.contains("word0"), "the opening is read: {excerpt}");
        assert!(excerpt.contains("word399"), "the close is read: {excerpt}");
        assert!(excerpt.contains('…'), "the join is marked: {excerpt}");
        // Short text is untouched, so a two-minute clip is not altered at all.
        assert_eq!(speech_excerpt("just a few words", 120), "just a few words");
        // Whitespace is normalised, because a transcript is one line per cue.
        assert_eq!(speech_excerpt("a\nb   c", 120), "a b c");
    }

    #[test]
    fn a_transcript_is_counted_from_the_sidecar_it_was_written_to() {
        let dir = temp_dir("record");
        // The sidecars live beside the audio, in `youtube-audio/` under app data.
        std::fs::create_dir_all(audio_dir(&dir)).unwrap();
        let text = "One two three four.\nFive six.\n";
        std::fs::write(transcript_text_path(&dir, "abc123XYZ"), text).unwrap();
        let record = stored_transcript(&dir, "abc123XYZ").expect("the sidecar reads back");
        assert_eq!(record.source, "audio");
        assert_eq!(record.words, 6);
        // The record describes the PROSE both readers use, not the sidecar's
        // line breaks and cue clocks.
        assert_eq!(record.chars, spoken_text(text).chars().count() as u32);
        assert!(record.excerpt.starts_with("One two three"));
        // An empty sidecar is not a transcript, and a bad id never reaches one.
        std::fs::write(transcript_text_path(&dir, "def456UVW"), "   \n").unwrap();
        assert!(stored_transcript(&dir, "def456UVW").is_none());
        assert!(transcript_text(&dir, "../escape").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_transcript_is_prose_and_both_readers_count_the_same_words() {
        // whisper's real sidecar shape: one cue per line, each with a clock.
        let sidecar = "[00:00.000] Saturn's rings are disappearing.\n\
                       [00:04.120] They are much younger than the planet.\n";
        let text = spoken_text(sidecar);
        assert!(!text.contains('['), "no cue clock reaches the model: {text}");
        assert!(text.starts_with("Saturn's rings"), "{text}");
        let record = transcript_record("abc123XYZ", &text, 0, None);
        // The press and the analysis are the same document, so they are the
        // same count — the bug that cost a round was 185 against 197.
        let from_sidecar = stored_transcript_from(&sidecar);
        assert_eq!(record.words, from_sidecar);
        assert_eq!(spoken_text("  \n\n"), "");
    }

    /// Words as the analysis half would count them for a written sidecar.
    fn stored_transcript_from(sidecar: &str) -> u32 {
        spoken_text(sidecar).split_whitespace().count() as u32
    }

    #[test]
    fn a_stale_downloader_says_so_instead_of_looking_like_our_bug() {
        let bot = download_failure_hint("ERROR: [youtube] x: The page needs to be reloaded.")
            .expect("the bot wall is named");
        assert!(bot.contains("upgrade yt-dlp"), "{bot}");
        assert!(download_failure_hint("ERROR: Requested format is not available").is_some());
        // A private video is the video's fault and gets no advice.
        assert!(download_failure_hint("ERROR: Private video. Sign in if you've been granted").is_none());
        assert!(download_failure_hint("").is_none());
    }

    #[test]
    fn a_transcribe_press_refuses_an_id_that_could_walk_out_of_the_directory() {
        let dir = temp_dir("id");
        let err = transcribe_episode(&dir, "../../etc/passwd", false).unwrap_err();
        assert!(err.contains("video id"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
