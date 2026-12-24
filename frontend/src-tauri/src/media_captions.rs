//! Pure caption text helpers split out of `media.rs`: WebVTT/SRT parsing and
//! CEA-608 residue cleanup. They use only the standard library and are pinned
//! by the caption tests in `media.rs`.

/// Minimal WebVTT reader for ffmpeg's own output (`HH:MM:SS.mmm --> ...`).
/// `pub(crate)` for live caption translation, which re-times nothing and
/// needs exactly this parse.
pub(crate) fn webvtt_cues(text: &str) -> Vec<(String, String, String)> {
    let mut cues = Vec::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let Some((start, rest)) = line.split_once(" --> ") else {
            continue;
        };
        let start = start.trim();
        let end = rest.split_whitespace().next().unwrap_or("").trim();
        if !start.contains(':') || !end.contains(':') {
            continue; // cue settings/header noise
        }
        let mut body = String::new();
        while let Some(next) = lines.peek() {
            if next.trim().is_empty() {
                lines.next();
                break;
            }
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str(next.trim());
            lines.next();
        }
        let body = strip_vtt_tags(&body);
        if !body.is_empty() {
            cues.push((start.to_string(), end.to_string(), body));
        }
    }
    cues
}

/// Strip `<c>`, `<font ...>` and similar inline tags ffmpeg may emit.
pub(crate) fn strip_vtt_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_string()
}

/// Convert an SRT text (ccextractor shape: "1\n00:00:01,000 --> ...\n lines")
/// into WebVTT (start, end, text) tuples, formatted MM:SS.mmm. Mirrors
/// scripts/captions.py's srt_to_vtt (ignores numeric cue indices, drops
/// component-timestamp-shaped text lines).
pub(crate) fn srt_to_webvtt_cues(srt: &str) -> Vec<(String, String, String)> {
    let mut cues: Vec<(String, String, String)> = Vec::new();
    let mut cur: Option<(f64, f64, Vec<String>)> = None;
    let ts = |s: &str| -> Option<(f64, f64)> {
        let mut parts = s.split("-->");
        let a = parts.next()?.trim();
        let b = parts.next()?.trim();
        let parse = |t: &str| -> Option<f64> {
            let t = t.trim();
            // SRT milliseconds use a COMMA (00:00:01,000); WebVTT uses a dot.
            let (hms, ms) = t.split_once(',').or_else(|| t.split_once('.'))?;
            let mut it = hms.split(':').flat_map(|p| p.parse::<f64>().ok());
            let h = it.next()?;
            let m = it.next()?;
            let s = it.next()?;
            Some(h * 3600.0 + m * 60.0 + s + ms.parse::<f64>().ok().unwrap_or(0.0) / 1000.0)
        };
        Some((parse(a)?, parse(b)?))
    };
    let fmt = |secs: f64| -> String {
        let h = (secs / 3600.0).floor();
        let m = ((secs - h * 3600.0) / 60.0).floor();
        let s = (secs - h * 3600.0 - m * 60.0).floor();
        let ms = ((secs - secs.floor()) * 1000.0 + 0.5) as u64;
        if h > 0.0 {
            format!("{:02}:{:02}:{:02}.{:03}", h, m, s, ms)
        } else {
            format!("{:02}:{:02}.{:03}", h * 60.0 + m, s, ms)
        }
    };
    for line in srt.lines() {
        let line = line.trim_end();
        if let Some((a, b)) = ts(line) {
            if let Some(c) = cur.take() {
                cues.push((fmt(c.0), fmt(c.1), c.2.join("\n")));
            }
            cur = Some((a, b, Vec::new()));
        } else if let Some(c) = cur.as_mut() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if t.chars().all(|c| c.is_ascii_digit()) {
                continue;
            } // cue index
              // ccextractor pads with caption-position ASCII art — keep text
              // as-is otherwise.
            c.2.push(t.to_string());
        }
    }
    if let Some(c) = cur.take() {
        cues.push((fmt(c.0), fmt(c.1), c.2.join("\n")));
    }
    cues
}

// ---------------------------------------------------------------------------
// Embedded broadcast captions → transcript sidecars
// ---------------------------------------------------------------------------
//
// A programme that already publishes CEA-608/708 captions has published its
// transcript: no model, no GPU, ~30x realtime, and proper nouns spelled the
// way the show spells them (bench 2026-10-22: a 9-minute IPTV capture yielded
// 212 clean cues in 17 s; whisper on the same audio would have taken minutes
// and mangled the names). The capture advertises NO subtitle stream to
// ffprobe — the captions ride the H.264 bitstream as A53 SEI, which either
// ccextractor parses straight out of the container (preferred: no video
// decode) or the `subcc` bridge in `movie` recovers by decoding every frame.
// Every consumer downstream already reads
// `<stem>.vtt` (player captions, Transcript panel) and `<stem>.txt` (search,
// every Ollama summary/analysis/tag), so residue here needs no UI work.

/// The letters ffmpeg's `eia_608` decoder renders when it meets a control byte
/// it does not act on: the second field (CC3/CC4) carries the network's
/// packets in with the text, so its cues come back with a tail like `MMXE` or
/// `C@` glued to the last word. These are the only characters ever seen in
/// those tails (bench 2026-10-22, a Cinemax film's Spanish track).
const CEA608_ARTIFACT_CHARS: &str = "MXECP@";
/// The same residue also renders the odd `A` / uppercase letter between
/// control pairs (`MMXEC@…PA`), so the "this cue is nothing but residue" test
/// needs the wider set. It never applies to text that has a third character
/// outside it, so real speech is untouched.
const CEA608_NOISE_CHARS: &str = "MXECPA@";

/// Strip CEA-608 control-byte residue from a cue.
///
/// Field 2 decodes were unusable as transcripts without this: 118 of 214 cues
/// ended in a run like `…y medio.MM` / `…las fotos.C@`, and 30 cues were
/// nothing BUT the residue (`MMXEC@MMXEMMXEMMXEC@PA`), which the roll-up
/// dedupe cannot collapse because each repeat has a different length. The same
/// programme's English track (field 1) had zero — this only ever bites the
/// secondary service.
///
/// A run of two or more of these letters at the very end is a tail; a single
/// one is a real word ending (`PAM`, `AXE`). Legitimate text is left alone —
/// the English track's 215 cues come through byte-identical.
pub(crate) fn strip_cea608_artifacts(text: &str) -> String {
    let mut out = text.trim_end().to_string();
    loop {
        let stripped = out.trim_end_matches(|c: char| CEA608_ARTIFACT_CHARS.contains(c));
        if out.len() - stripped.len() < 2 {
            break;
        }
        out = stripped.trim_end().to_string();
    }
    // A cue made ONLY of the residue has no tail to find (`…C@PA` ends on a
    // letter that is not in the artifact pair set): drop it rather than emit
    // noise as dialogue.
    if out.chars().count() >= 3
        && out
            .chars()
            .all(|c| c.is_whitespace() || CEA608_NOISE_CHARS.contains(c))
    {
        return String::new();
    }
    out
}

/// CEA-608 arrives as literal `\h` padding, plus `<...>` styling spans, `♪`
/// markers, a leading speaker-change dash and rolled-up repeats. None of it
/// means anything to a summary or to the transcript search box.
pub(crate) fn caption_cue_text(raw: &str) -> String {
    let text = strip_vtt_tags(raw).replace("\\h", " ");
    // Collapse newlines/indent runs: a caption's line breaks are layout, and
    // whisper's cues are single lines.
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        out.push(ch);
    }
    out = strip_cea608_artifacts(&out);
    // `♪` / `>>` alone is a music bed or a scene marker, not speech.
    if !out.chars().any(|c| c.is_alphanumeric()) {
        return String::new();
    }
    // A 608 speaker change is a leading dash; without names it is noise.
    if let Some(rest) = out.strip_prefix('-') {
        let trimmed = rest.trim_start();
        if !trimmed.is_empty() {
            out = trimmed.to_string();
        }
    }
    out
}

/// Normalize decoded captions into transcript cues, dropping what is not
/// speech and the roll-up repeats (a roll-up caption re-emits the previous
/// line with each new word).
pub(crate) fn caption_transcript_cues(cues: &[(String, String, String)]) -> Vec<(String, String, String)> {
    let mut out: Vec<(String, String, String)> = Vec::new();
    for (start, end, body) in cues {
        let text = caption_cue_text(body);
        if text.is_empty() || out.last().map(|c| c.2 == text).unwrap_or(false) {
            continue;
        }
        out.push((start.clone(), end.clone(), text));
    }
    out
}
