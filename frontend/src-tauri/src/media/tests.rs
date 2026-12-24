use super::*;
use crate::media_captions::{caption_cue_text, strip_cea608_artifacts, strip_vtt_tags};

/// A scratch dir that cleans itself up, so the transcription guards can be
/// exercised without whisper installed (both branches return before the
/// interpreter probe).
fn scratch_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("thedorey-stt-test-{}-{tag}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir
}

/// Podcast summaries consume the flat text, not cues: the batch sidecar's
/// `[MM:SS.mmm] ` prefixes must never leak into an episode summary prompt.
#[test]
fn transcript_sidecar_flattens_into_prose() {
    let raw = "[00:00.000] Welcome to the show.\n\n[00:02.500] Today we talk about\n[00:04.000] bread.\n";
    assert_eq!(
        cue_text_lines(raw),
        "Welcome to the show. Today we talk about bread."
    );
    assert_eq!(cue_text_lines("\n\n"), "");
}

/// The library's "Transcribe now" must say WHY it could not start — a
/// deleted row silently doing nothing is the bug this guard prevents.
#[test]
fn requested_transcription_reports_a_missing_capture() {
    let dir = scratch_dir("missing");
    let err = spawn_recording_transcribe_now(&dir.join("gone.mp4")).unwrap_err();
    assert!(err.contains("recording missing"), "{err}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A capture that already has its `<stem>.vtt` is a no-op, never a second
/// whisper run (and this branch is reached before the interpreter probe).
#[test]
fn requested_transcription_skips_an_existing_transcript() {
    let dir = scratch_dir("existing");
    let capture = dir.join("Show_1.mp4");
    std::fs::write(&capture, b"not really an mp4").expect("capture");
    std::fs::write(dir.join("Show_1.vtt"), "WEBVTT\n").expect("vtt");
    assert!(
        !spawn_recording_transcribe_now(&capture).expect("existing transcript is not an error"),
        "nothing should be queued"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Broadcast captions carry padding (`\h`), styling spans, music-only cues,
/// a leading speaker dash and roll-up repeats. The transcript keeps the
/// words and nothing else.
#[test]
fn caption_cues_become_transcript_prose() {
    let raw = "WEBVTT\n\n\
         00:00.500 --> 00:02.169\n-Sorry.\n\n\
         00:02.202 --> 00:03.437\n\\h\\h\\hDo I detect a little PMS?\n\n\
         00:03.503 --> 00:05.539\nI didn't think that\nwas till next week.\n\n\
         00:05.572 --> 00:06.907\n♪\n\n\
         00:06.940 --> 00:08.508\n<v Ann>You carry a gun.</v>\n\n\
         00:08.542 --> 00:10.711\nYou carry a gun.\n\n";
    let cues = caption_transcript_cues(&webvtt_cues(raw));
    let texts: Vec<&str> = cues.iter().map(|c| c.2.as_str()).collect();
    assert_eq!(
        texts,
        vec![
            "Sorry.",
            "Do I detect a little PMS?",
            // A caption's line break is layout, not meaning: one line here.
            "I didn't think that was till next week.",
            // Styling stripped, and the roll-up repeat of the same line
            // (608 re-emits the previous cue with each new word) dropped.
            "You carry a gun.",
        ]
    );
    assert_eq!(cues[0].0, "00:00.500", "cue timing survives normalization");
}

/// Sparse captions are not a transcript: a channel that captioned one
/// advert on an hour-long capture must still hand the audio to whisper.
#[test]
fn caption_transcript_needs_programme_coverage() {
    assert!(!caption_text_is_enough(&[]));
    let cue = |i: usize, text: &str| {
        (
            format!("00:{i:02}.000"),
            format!("00:{i:02}.500"),
            text.to_string(),
        )
    };
    let sparse: Vec<_> = (1..=3).map(|i| cue(i, "Brought to you by.")).collect();
    assert!(
        !caption_text_is_enough(&sparse),
        "3 cues is an advert, not a transcript"
    );
    let covered: Vec<_> = (1..=8)
        .map(|i| cue(i, "Orville's trailer is coming up now."))
        .collect();
    assert!(caption_text_is_enough(&covered));
}

/// `<stem>.vtt` + `<stem>.txt` in exactly the whisper batch's shape, so the
/// Transcript panel, transcript search and every Ollama analysis pick
/// captions up with no frontend change.
#[test]
fn caption_sidecars_use_the_whisper_sidecar_shape() {
    let dir = scratch_dir("caption-sidecars");
    let capture = dir.join("Show_7.mp4");
    std::fs::write(&capture, b"x").expect("capture");
    let cues = vec![
        (
            "00:01.500".to_string(),
            "00:03.000".to_string(),
            "Do I detect a little PMS?".to_string(),
        ),
        (
            "00:04.000".to_string(),
            "00:05.500".to_string(),
            "You carry a gun.".to_string(),
        ),
    ];
    assert!(write_transcript_sidecars(&capture, &cues, Some("en")));
    let vtt = std::fs::read_to_string(dir.join("Show_7.vtt")).expect("vtt");
    assert!(vtt.starts_with("WEBVTT\n\n"));
    assert!(
        vtt.contains("00:01.500 --> 00:03.000\nDo I detect a little PMS?\n"),
        "{vtt}"
    );
    let txt = std::fs::read_to_string(dir.join("Show_7.txt")).expect("txt");
    assert_eq!(
        txt,
        "[00:01.500] Do I detect a little PMS?\n[00:04.000] You carry a gun.\n"
    );
    // The flat sidecar keeps the `[MM:SS.mmm] ` prefix `cue_text` strips, so
    // every summary/search reader sees plain speech.
    assert_eq!(
        cue_text_lines(&txt),
        "Do I detect a little PMS? You carry a gun."
    );
    // No stale temp file survives the write.
    assert!(!dir.join("Show_7.vtt.tmp").exists());
    assert_eq!(transcript_language_for(&capture).as_deref(), Some("en"));
    assert!(!write_transcript_sidecars(&capture, &[], Some("en")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Field 2 (CC3/CC4) decodes come back with CEA-608 control-byte residue
/// glued to the dialogue. These exact strings are from the bench capture
/// (a Cinemax film's Spanish track, 2026-10-22).
#[test]
fn caption_cues_drop_cea608_control_residue() {
    // Tail glued to a real word, both shapes seen in the file.
    assert_eq!(
        caption_cue_text("vendido en un d\u{ed}a.MM"),
        "vendido en un d\u{ed}a."
    );
    assert_eq!(
        caption_cue_text("Ahora ya solo miran las fotos.C@"),
        "Ahora ya solo miran las fotos."
    );
    assert_eq!(caption_cue_text("(SUSPIRA)MM"), "(SUSPIRA)");
    // A cue that is ONLY the residue is noise, not dialogue.
    assert_eq!(caption_cue_text("MMXEC@MMXEMMXEMMXEC@PA"), "");
    assert_eq!(caption_cue_text("MM"), "");
    // Real text survives untouched, including words ending in a single
    // artifact letter and ordinary words that merely contain them.
    assert_eq!(
        caption_cue_text("A SEP retirement account."),
        "A SEP retirement account."
    );
    assert_eq!(
        caption_cue_text("PAM, hold the line."),
        "PAM, hold the line."
    );
    assert_eq!(
        caption_cue_text("Were you talking to me?"),
        "Were you talking to me?"
    );
}

/// The residue must not survive the whole caption path: a Spanish field 2
/// decode goes in, clean cues come out (and the noise cues do not inflate
/// the transcript, nor starve the language guess).
#[test]
fn field2_captions_are_transcribed_without_residue() {
    let raw = "WEBVTT\n\n\
        00:00.500 --> 00:02.000\nMMXEC@MMXE\n\n\
        00:02.000 --> 00:04.000\nNARRADOR: Roma, hace tres a\u{f1}os\ny medio.MM\n\n\
        00:04.000 --> 00:06.000\nHueles rico.C@\n\n\
        00:06.000 --> 00:08.000\n\u{bf}Qu\u{e9} tal tu d\u{ed}a?MM\n\n\
        00:08.000 --> 00:10.000\nDesastroso.XE\n\n";
    let cues = caption_transcript_cues(&webvtt_cues(raw));
    assert_eq!(cues.len(), 4, "{cues:?}");
    assert_eq!(cues[0].2, "NARRADOR: Roma, hace tres a\u{f1}os y medio.");
    assert_eq!(cues[1].2, "Hueles rico.");
    let spoken = cues
        .iter()
        .map(|c| c.2.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(!spoken.contains("MM"), "{spoken}");
    assert!(!spoken.contains('@'), "{spoken}");
}

fn live_cue(n: usize, text: &str) -> Vec<(String, String, String)> {
    (0..n)
        .map(|i| {
            (
                format!("00:{i:02}.000"),
                format!("00:{i:02}.500"),
                text.to_string(),
            )
        })
        .collect()
}

const LIVE_EN: &str = "Were you talking about me? I don't know what you mean, \
    and the trailer is coming up now. Just tell me the truth because I can't \
    do this with you anymore.";
const LIVE_ES: &str = "¿Qué tal tu día? Desastroso. Tengo un Thunderbird que \
    hace un año habría vendido en un día, y ahora ya solo miran las fotos. \
    Hueles rico. ¿Y qué tal tu día? Fantástico.";

/// Live TV captions follow the language preference: field 1 is decoded
/// first, a wrong-language field pays for the second decode, and the answer
/// is remembered so the 30 s ffmpeg pass does not decode twice forever.
#[test]
fn live_captions_choose_the_field_in_the_preferred_language() {
    let mut calls = 0;
    let mut chosen = None;
    let en_only = |field: &'static str| {
        calls += 1;
        match field {
            "first" => Some(live_cue(6, LIVE_EN)),
            _ => None,
        }
    };
    let cues = choose_live_cues("en", &mut chosen, en_only).expect("cues");
    assert!(cues[0].2.contains("talking about me"));
    assert_eq!(calls, 1, "a matching field 1 must not cost a second decode");
    assert_eq!(chosen, Some("first"));

    // Ocean's Twelve shape: field 1 is Spanish, field 2 English, pref en.
    let mut calls = 0;
    let mut chosen = None;
    let split = |field: &'static str| {
        calls += 1;
        match field {
            "first" => Some(live_cue(6, LIVE_ES)),
            _ => Some(live_cue(6, LIVE_EN)),
        }
    };
    let cues = choose_live_cues("en", &mut chosen, split).expect("cues");
    assert!(cues[0].2.contains("talking about me"), "{cues:?}");
    assert_eq!(calls, 2);
    assert_eq!(chosen, Some("second"));

    // Remembered: the next tick decodes ONLY that field.
    let mut calls = 0;
    let remembered = |field: &'static str| {
        calls += 1;
        (field == "second").then(|| live_cue(6, LIVE_EN))
    };
    let cues = choose_live_cues("en", &mut chosen, remembered).expect("cues");
    assert!(cues[0].2.contains("talking about me"));
    assert_eq!(calls, 1, "a settled field must be the only decode");

    // Spanish preferred, both fields Spanish: keep field 1, no blank screen.
    let mut chosen = None;
    let both_es = |_field: &'static str| Some(live_cue(6, LIVE_ES));
    let cues = choose_live_cues("es", &mut chosen, both_es).expect("cues");
    assert!(cues[0].2.contains("Desastroso"));
    assert_eq!(chosen, Some("first"));

    // `any` takes whatever field 1 sends without a probe.
    let mut calls = 0;
    let mut chosen = None;
    let any = |field: &'static str| {
        calls += 1;
        (field == "first").then(|| live_cue(6, LIVE_ES))
    };
    assert!(choose_live_cues("any", &mut chosen, any).is_some());
    assert_eq!((calls, chosen), (1, Some("first")));
}

/// A tick too sparse to classify must NOT settle on field 1: that is the
/// state in which both fields look alike, and locking it is how the wrong
/// track gets picked for the rest of a session.
#[test]
fn live_captions_do_not_lock_a_field_they_cannot_classify() {
    let mut chosen = None;
    let sparse = |_field: &'static str| Some(live_cue(1, "Hi."));
    assert!(choose_live_cues("es", &mut chosen, sparse).is_some());
    assert_eq!(chosen, None, "an unclassifiable tick settles nothing");
    // A field that stops producing cues is re-probed instead of stuck.
    let mut chosen = Some("second");
    let mut calls = 0;
    let died = |field: &'static str| {
        calls += 1;
        (field == "first").then(|| live_cue(6, LIVE_EN))
    };
    let cues = choose_live_cues("en", &mut chosen, died).expect("cues");
    assert!(cues[0].2.contains("talking about me"));
    assert_eq!(calls, 2, "dead field, then field 1");
    assert_eq!(chosen, Some("first"));
}

/// Transcripts already on disk get tidied without any decode: only
/// caption-sourced sidecars are touched, and a clean one is left alone.
#[test]
fn startup_pass_cleans_tainted_caption_transcripts() {
    let dir = scratch_dir("caption-clean");
    let dir = dir.join("recordings");
    std::fs::create_dir_all(&dir).expect("dir");

    // Tainted caption transcript (field 2, pre-fix).
    let tainted = dir.join("Tainted_Show.mp4");
    std::fs::write(&tainted, b"x").expect("media");
    std::fs::write(
        dir.join("Tainted_Show.vtt"),
        "WEBVTT\n\nNOTE thedorey-source: broadcast-captions\nNOTE thedorey-language: es\n\n\
         00:01.000 --> 00:02.000\nNARRADOR: Hola.MM\n\n\
         00:02.000 --> 00:03.000\n¿Qué tal tu día?MM\n\n\
         00:03.000 --> 00:04.000\nMMXEC@MMXEMMXEMMXEC@PA\n\n",
    )
    .expect("vtt");
    std::fs::write(
        dir.join("Tainted_Show.txt"),
        "[00:01.000] NARRADOR: Hola.MM\n[00:02.000] ¿Qué tal tu día?MM\n",
    )
    .expect("txt");

    // A clean caption transcript: byte-identical afterwards.
    let clean = dir.join("Clean_Show.mp4");
    std::fs::write(&clean, b"x").expect("media");
    let clean_vtt =
        "WEBVTT\n\nNOTE thedorey-source: broadcast-captions\nNOTE thedorey-language: en\n\n\
         00:01.000 --> 00:02.000\nWere you talking about me?\n\n";
    std::fs::write(dir.join("Clean_Show.vtt"), clean_vtt).expect("vtt");

    // A whisper transcript: not ours to rewrite (no source note).
    let whisper = dir.join("Whisper_Show.mp4");
    std::fs::write(&whisper, b"x").expect("media");
    let whisper_vtt = "WEBVTT\n\n00:01.000 --> 00:02.000\nHmm, MM stuff.\n\n";
    std::fs::write(dir.join("Whisper_Show.vtt"), whisper_vtt).expect("vtt");

    assert_eq!(clean_caption_transcripts(&dir), 1);

    let fixed = std::fs::read_to_string(dir.join("Tainted_Show.vtt")).expect("vtt");
    assert!(!fixed.contains("MM"), "{fixed}");
    assert!(fixed.contains("NARRADOR: Hola.\n"), "{fixed}");
    assert!(fixed.contains("¿Qué tal tu día?\n"), "{fixed}");
    assert!(fixed.contains("NOTE thedorey-language: es"), "{fixed}");
    let fixed_txt = std::fs::read_to_string(dir.join("Tainted_Show.txt")).expect("txt");
    assert_eq!(
        fixed_txt,
        "[00:01.000] NARRADOR: Hola.\n[00:02.000] ¿Qué tal tu día?\n"
    );

    assert_eq!(
        std::fs::read_to_string(dir.join("Clean_Show.vtt")).expect("vtt"),
        clean_vtt,
        "a clean transcript must not be rewritten"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("Whisper_Show.vtt")).expect("vtt"),
        whisper_vtt,
        "whisper's transcript is not a caption transcript"
    );
    // Idempotent: a second launch finds nothing left to clean.
    assert_eq!(clean_caption_transcripts(&dir), 0);
    let _ = std::fs::remove_dir_all(dir.parent().unwrap());
}

/// The Ocean's Twelve case: a Spanish caption track must not become the
/// transcript of an English programme. The field choice is driven by this
/// guess, so it has to be right on real caption dialogue.
#[test]
fn caption_language_is_guessed_from_dialogue() {
    let spanish = "NARRADOR: Roma, hace tres años y medio. Hola. ¿Qué tal tu día? \
        Desastroso. Tengo un Thunderbird que hace un año habría vendido en un día. \
        Ahora ya solo miran las fotos. Hueles rico. ¿Y qué tal tu día? Fantástico.";
    assert_eq!(guess_language(spanish), Some("es"));

    let english = "Were you talking about me? I don't know what you mean. \
        The trailer is coming up, and we have to be there. Just tell me the truth, \
        because I can't do this with you anymore. Are you with me or not?";
    assert_eq!(guess_language(english), Some("en"));

    // Too little text to tell: unknown. Unknown is ACCEPTED by the caller —
    // discarding every unclassified caption track would pay for whisper.
    assert_eq!(guess_language("Hi."), None);
    assert!(caption_language_matches("en", None));
}

#[test]
fn caption_language_preference_rejects_the_wrong_language_only() {
    assert!(caption_language_matches("en", Some("en")));
    assert!(!caption_language_matches("en", Some("es")));
    // "any" keeps whatever service the programme offers.
    assert!(caption_language_matches("any", Some("es")));
    // The process-wide preference the extractor reads (default en).
    set_caption_language("es");
    assert_eq!(caption_language(), "es");
    set_caption_language(""); // ignored, not an empty language
    assert_eq!(caption_language(), "es");
    set_caption_language("en");
    assert_eq!(caption_language(), "en");
}

/// Provenance travels IN the vtt (a NOTE line every parser skips), so a
/// transcript never loses where it came from — and the library can label a
/// caption transcript differently from a machine guess.
#[test]
fn transcript_source_travels_with_the_sidecar() {
    let dir = scratch_dir("transcript-source");
    let capture = dir.join("Show_9.mp4");
    std::fs::write(&capture, b"x").expect("capture");
    assert_eq!(
        transcript_source_for(&capture),
        None,
        "no sidecar, no source"
    );
    // What whisper's batch writes: a bare header.
    std::fs::write(
        dir.join("Show_9.vtt"),
        "WEBVTT\n\n00:01.000 --> 00:02.000\nhi there\n",
    )
    .unwrap();
    assert_eq!(transcript_source_for(&capture), Some("whisper"));
    let cues = vec![(
        "00:01.500".to_string(),
        "00:03.000".to_string(),
        "Do I detect a little PMS?".to_string(),
    )];
    assert!(write_transcript_sidecars(&capture, &cues, Some("es")));
    assert_eq!(transcript_source_for(&capture), Some("captions"));
    assert_eq!(
        transcript_language_for(&capture).as_deref(),
        Some("es"),
        "the language travels with the transcript"
    );
    // The note is a WebVTT comment, not a cue: the parsers still read
    // exactly the cues written.
    let vtt = std::fs::read_to_string(dir.join("Show_9.vtt")).unwrap();
    assert_eq!(caption_transcript_cues(&webvtt_cues(&vtt)).len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A caption file that shipped beside the media (a video podcast's track)
/// becomes the standard sidecars — and a thin one is refused so whisper
/// still does the job.
#[test]
fn subtitle_files_become_transcripts_only_when_they_cover_the_media() {
    let dir = scratch_dir("subtitle-file");
    let media = dir.join("abc123.m4a");
    std::fs::write(&media, b"x").expect("media");
    let cc = dir.join("abc123.cc.vtt");
    std::fs::write(
        &cc,
        "WEBVTT\n\n00:00.500 --> 00:02.000\nWelcome to \nthe show.\n\n",
    )
    .unwrap();
    assert!(
        !transcript_from_subtitle_file(&media, &cc),
        "one cue is not a transcript"
    );
    let mut body = String::from("WEBVTT\n\n");
    for i in 0..8 {
        // Distinct lines: consecutive identical cues are the 608 roll-up
        // repeat `caption_transcript_cues` deliberately collapses.
        body.push_str(&format!(
            "00:{i:02}.000 --> 00:{i:02}.500\nAnd now, part {i} of the show.\n\n"
        ));
    }
    std::fs::write(&cc, body).unwrap();
    assert!(transcript_from_subtitle_file(&media, &cc));
    let txt = std::fs::read_to_string(dir.join("abc123.txt")).expect("txt");
    assert!(
        txt.starts_with("[00:00.000] And now, part 0 of the show."),
        "{txt}"
    );
    assert_eq!(transcript_source_for(&media), Some("captions"));
    // Never a second pass over a finished transcript.
    assert!(!transcript_from_subtitle_file(&media, &cc));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Radio rows (and internet-radio sessions) cannot carry captions; only a
/// video capture is worth a decode pass at startup.
#[test]
fn only_video_captures_can_carry_captions() {
    assert!(is_video_capture_kind("iptv"));
    assert!(is_video_capture_kind("tv"));
    assert!(!is_video_capture_kind("radio"));
    assert!(!is_video_capture_kind("radio-ts"));
    assert!(!is_video_capture_kind("radio-live"));
}

/// The startup backfill only ever hands the decoder a video capture that
/// has no transcript yet; an audio row or a finished capture would be
/// wasted work (and the old file is the user's to re-transcribe).
#[test]
fn caption_backfill_skips_audio_rows_and_finished_captures() {
    let dir = scratch_dir("caption-backfill");
    let video = dir.join("Old_Show.mp4");
    std::fs::write(&video, b"x").expect("video");
    assert!(caption_backfill_wanted("iptv", &video));
    std::fs::write(dir.join("Old_Show.vtt"), "WEBVTT\n").expect("vtt");
    assert!(
        !caption_backfill_wanted("iptv", &video),
        "already transcribed"
    );
    std::fs::remove_file(dir.join("Old_Show.vtt")).expect("remove vtt");
    assert!(
        !caption_backfill_wanted("radio", &video),
        "audio has no captions"
    );
    assert!(
        !caption_backfill_wanted("iptv", &dir.join("gone.mp4")),
        "a deleted capture is not a candidate"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A capture title can carry filtergraph metacharacters; a colon would be
/// read as an option separator, which is why the pass runs with the
/// capture's parent as cwd and passes only the basename.
#[test]
fn caption_filter_names_are_escaped_for_the_filtergraph() {
    assert_eq!(caption_filter_name("Show_7.mp4"), "Show_7.mp4");
    assert_eq!(
        caption_filter_name("Live at 5:30 [HD], part 2; .mp4"),
        "Live at 5\\:30 \\[HD\\]\\, part 2\\; .mp4"
    );
}

/// OTA recordings copy the live HLS, so the transcode must carry the
/// programme's A53 captions — that bitstream IS the recording's transcript.
/// With a working VAAPI node the same session encodes on the iGPU; its CC
/// export is unconditional, so `-a53cc` (a libx264-only option) must NOT
/// be emitted for it — ffmpeg warns and discards an unknown/private
/// option, and the warning is what started the "VAAPI drops captions"
/// rumour.
#[test]
fn ota_transcode_uses_vaapi_when_a_device_is_available() {
    let args = ota_live_video_args_for_hw(
        None,
        Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
    );
    let joined = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(
        joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128"),
        "the render node must be opened: {joined}"
    );
    assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
    assert!(!joined.contains("libx264"), "never both encoders: {joined}");
    // Software deinterlace then hwupload: VAAPI decode measured slower
    // than software on this driver, so only the encode moves.
    assert!(
        joined.contains("-vf yadif=0:-1:1,format=nv12,hwupload"),
        "{joined}"
    );
    assert!(!joined.contains("-crf"), "VAAPI here is CQP-only: {joined}");
    assert!(
        joined.contains("-qp 26"),
        "QP 26 is bitrate-matched to libx264 CRF 23: {joined}"
    );
    assert!(
        !joined.contains("-a53cc"),
        "h264_vaapi has no a53cc option — emitting it only logs a warning: {joined}"
    );
    assert!(
        joined.contains("-ac 2"),
        "the ADTS pin is encoder-independent: {joined}"
    );

    // The software chain keeps the explicit A53 pin.
    let software = ota_live_video_args_for_hw(None, None);
    let software = software
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(software.contains("-c:v libx264"), "{software}");
    assert!(software.contains("-a53cc 1"), "{software}");

    // The zero-CPU copy path stays a copy, device or not.
    let copy = ota_live_video_args_for_hw(
        Some("0"),
        Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
    );
    assert_eq!(copy.len(), 2);
    assert_eq!(copy[1], std::ffi::OsString::from("copy"));
}

/// The IPTV timeshift buffer exists because a browser cannot decode some
/// of what a CDN sends. Audio is ALWAYS stereo AAC; video stays a copy
/// unless the caller flagged an undecodable source codec, in which case a
/// browser-playable H.264 encode is the whole point of the session.
#[test]
fn iptv_stream_copies_video_but_always_reencodes_audio() {
    let joined = iptv_stream_codec_args(true, false, None).join(" ");
    assert!(joined.contains("-c:v copy"), "{joined}");
    assert!(joined.contains("-c:a aac"), "{joined}");
    assert!(joined.contains("-ac 2"), "{joined}");
    assert!(!joined.contains("libx264"), "{joined}");
    // Both streams are mapped optionally: an audio-only or video-only
    // feed must not turn the session into an ffmpeg error.
    assert!(joined.contains("-map 0:v:0?"), "{joined}");
    assert!(joined.contains("-map 0:a:0?"), "{joined}");
}

#[test]
fn iptv_stream_transcodes_an_unplayable_video_codec() {
    let joined = iptv_stream_codec_args(true, true, None).join(" ");
    assert!(joined.contains("-c:v libx264"), "{joined}");
    assert!(!joined.contains("-c:v copy"), "{joined}");
    assert!(joined.contains("-vf yadif=0:-1:1"), "{joined}");
    assert!(joined.contains("-force_key_frames"), "{joined}");
    // The audio contract is the same one that gave AC-3 channels sound.
    assert!(joined.contains("-c:a aac"), "{joined}");
    assert!(joined.contains("-ac 2"), "{joined}");
}

#[test]
fn iptv_stream_video_transcode_uses_the_igpu_when_available() {
    let joined = iptv_stream_codec_args(
        true,
        true,
        Some(&HwVideoEncoder::Vaapi(std::path::PathBuf::from(
            "/dev/dri/renderD128",
        ))),
    )
    .join(" ");
    assert!(
        joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128"),
        "{joined}"
    );
    assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
    assert!(!joined.contains("libx264"), "never both encoders: {joined}");
    assert!(joined.contains("hwupload"), "{joined}");
}

#[test]
fn iptv_radio_buffer_is_audio_only() {
    let joined = iptv_stream_codec_args(false, false, None).join(" ");
    assert!(joined.contains("-vn"), "{joined}");
    assert!(!joined.contains("-c:v"), "{joined}");
}

#[test]
fn ota_transcode_carries_a53_captions() {
    let args = ota_live_video_args_for(None);
    let pos = args
        .iter()
        .position(|a| *a == std::ffi::OsString::from("-a53cc"))
        .expect("a53cc must ride the transcode");
    assert_eq!(args[pos + 1], std::ffi::OsString::from("1"));
    // The legacy zero-CPU path copies the original bitstream, captions and
    // all, so it needs no encoder option.
    assert!(!ota_live_video_args_for(Some("0"))
        .iter()
        .any(|a| *a == std::ffi::OsString::from("-a53cc")));
}

/// Live proof of the STARTUP BACKFILL (ffmpeg + a captioned capture):
/// `THEDOREY_CC_FIXTURE=<capture.mp4> cargo test --lib \
///  caption_backfill_transcribes_an_old_capture -- --ignored --nocapture`.
/// Takes ~100 s: the queue deliberately waits 90 s after launch.
#[test]
#[ignore]
fn caption_backfill_transcribes_an_old_capture() {
    let Some(fixture) = std::env::var_os("THEDOREY_CC_FIXTURE").map(PathBuf::from) else {
        eprintln!("THEDOREY_CC_FIXTURE not set — nothing to decode");
        return;
    };
    let dir = scratch_dir("caption-backfill-live");
    let capture = dir.join(fixture.file_name().expect("fixture name"));
    std::fs::copy(&fixture, &capture).expect("copy fixture");
    // An old capture: the backfill skips anything written in the last
    // 2 min (the capture watcher owns those).
    let old = std::time::SystemTime::now() - Duration::from_secs(3600);
    std::fs::OpenOptions::new()
        .append(true)
        .open(&capture)
        .expect("open capture")
        .set_modified(old)
        .expect("age the capture");
    let store = Arc::new(Store::open(&dir.join("test.db")).expect("temp store"));
    let capture_str = capture.to_string_lossy().into_owned();
    store
        .recordings_upsert(
            &capture_str,
            "iptv",
            Some("Old Show"),
            None,
            "2026-10-01T00:00:00Z",
            600,
            1,
            "mp4",
        )
        .expect("index the capture");

    backfill_caption_transcripts(&store, &dir);
    let deadline = std::time::Instant::now() + Duration::from_secs(180);
    while std::time::Instant::now() < deadline && !capture.with_extension("vtt").is_file() {
        std::thread::sleep(Duration::from_millis(500));
    }
    assert!(
        capture.with_extension("vtt").is_file(),
        "the backfill must land the transcript"
    );
    assert_eq!(transcript_source_for(&capture), Some("captions"));
    let txt = std::fs::read_to_string(capture.with_extension("txt")).expect("txt");
    eprintln!(
        "backfill produced {} transcript line(s)",
        txt.lines().count()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Live proof on a real broadcast capture (ffmpeg + a captioned programme):
/// `THEDOREY_CC_FIXTURE=<capture.mp4> cargo test --lib \
///  caption_transcript_from_a_real_capture -- --ignored --nocapture`.
#[test]
#[ignore]
fn caption_transcript_from_a_real_capture() {
    let Some(fixture) = std::env::var_os("THEDOREY_CC_FIXTURE").map(PathBuf::from) else {
        eprintln!("THEDOREY_CC_FIXTURE not set — nothing to decode");
        return;
    };
    let dir = scratch_dir("cc-live");
    let capture = dir.join(fixture.file_name().expect("fixture name"));
    std::fs::copy(&fixture, &capture).expect("copy fixture");
    // Through the real "Transcribe now" command: captions answer it
    // synchronously, without Python or whisper.
    assert!(
        !spawn_recording_transcribe_now(&capture).expect("captions are not an error"),
        "captions must not queue a whisper batch"
    );
    let txt = std::fs::read_to_string(capture.with_extension("txt")).expect("txt");
    assert!(txt.lines().count() >= CAPTION_MIN_CUES, "{txt}");
    eprintln!(
        "{} caption cues decoded from {}",
        txt.lines().count(),
        fixture.display()
    );
    for line in txt.lines().take(3) {
        eprintln!("  {line}");
    }
    assert!(
        !txt.contains("\\h"),
        "608 position padding must never reach the transcript"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A capture's stderr log is keyed by the capture file, so a failed
/// recording's cause survives the NEXT recording (the old shared
/// `ffmpeg.err.log` was truncated by every capture in the dir).
#[test]
fn capture_err_log_sits_beside_the_capture() {
    assert_eq!(
        capture_err_log_path(Path::new("/rec/Show_123.mp4")),
        PathBuf::from("/rec/Show_123.err.log")
    );
    assert_eq!(
        capture_err_log_path(Path::new("/rec/Show_123.ts")),
        PathBuf::from("/rec/Show_123.err.log")
    );
    assert_eq!(
        capture_err_log_path(Path::new("/rec/Show_123")),
        PathBuf::from("/rec/Show_123.err.log")
    );
}

#[test]
fn about_choice_beats_the_default_and_clearing_restores_it() {
    assert_eq!(recommended_network_capture_capacity(4), 2);
    assert_eq!(recommended_network_capture_capacity(6), 5);
    assert_eq!(recommended_network_capture_capacity(32), 8);
    set_iptv_capture_cap_override(Some(5));
    assert_eq!(network_capture_capacity(6), 5);
    set_iptv_capture_cap_override(Some(0));
    assert_eq!(network_capture_capacity(6), 0);
    set_iptv_capture_cap_override(None);
    if std::env::var(IPTV_CAPTURE_CAP_ENV).is_err() {
        assert_eq!(network_capture_capacity(6), 3);
    }
}

/// The provider bound is a setting, not a constant: About's choice wins,
/// clearing it returns to the deployment's env var or the default, and `0`
/// is the deliberate "no bound" for a provider that really serves many.
#[test]
fn a_provider_cap_is_settable_and_clearing_restores_the_default() {
    assert_eq!(default_host_capture_capacity(), 2);
    set_host_capture_cap_override(Some(1));
    assert_eq!(per_host_capture_capacity(), 1);
    set_host_capture_cap_override(Some(0));
    assert_eq!(per_host_capture_capacity(), 0);
    set_host_capture_cap_override(None);
    if std::env::var(IPTV_HOST_CAP_ENV).is_err() {
        assert_eq!(per_host_capture_capacity(), 2);
    }
}

/// The rewind window is one number in MINUTES, and the HLS list size is
/// derived from it — 30 two-second entries per minute. Clearing the choice
/// must put the whole derivation back, not leave a stale list size.
/// The lease and whisper settings are process-wide (an atomic plus, for the
/// device, the process environment the python side reads), so this restores
/// what it found. Nothing else in this module reads those variables, which
/// is why the environment write here cannot race a sibling test.
#[test]
fn the_lease_and_whisper_settings_resolve_then_clear() {
    let old_lease = std::env::var(LEASE_ENV).ok();
    let old_threads = std::env::var(STT_THREADS_ENV).ok();
    let old_device = std::env::var(STT_DEVICE_ENV).ok();
    std::env::remove_var(LEASE_ENV);
    std::env::remove_var(STT_THREADS_ENV);

    set_lease_secs(Some(45));
    assert_eq!(lease_secs(), 45);
    assert_eq!(live_lease_timeout_ms(), 45_000);
    set_lease_secs(Some(0));
    assert_eq!(lease_secs(), 0, "0 is never, not automatic");
    set_lease_secs(None);
    assert_eq!(lease_secs(), default_lease_secs());
    std::env::set_var(LEASE_ENV, "90");
    assert_eq!(lease_secs(), 90, "the env var still answers with no choice");
    std::env::remove_var(LEASE_ENV);

    set_stt_settings(Some("CPU".into()), Some(3)).unwrap();
    assert_eq!(stt_device(), "cpu");
    assert_eq!(stt_threads(), 3);
    assert_eq!(std::env::var(STT_DEVICE_ENV).unwrap(), "cpu");
    assert!(
        set_stt_settings(Some("vulkan".into()), None).is_err(),
        "a device this app never tried is refused, not pinned"
    );
    assert!(set_stt_settings(None, Some(-1)).is_err());

    set_stt_settings(None, None).unwrap();
    assert_eq!(
        stt_device(),
        std::env::var(STT_DEVICE_ENV).unwrap_or_else(|_| "auto".into())
    );
    assert_eq!(stt_threads(), default_stt_threads());

    for (key, value) in [(LEASE_ENV, old_lease), (STT_THREADS_ENV, old_threads)] {
        match value {
            Some(v) => std::env::set_var(key, v),
            None => std::env::remove_var(key),
        }
    }
    match old_device {
        Some(v) => std::env::set_var(STT_DEVICE_ENV, v),
        None => std::env::remove_var(STT_DEVICE_ENV),
    }
}

#[test]
fn the_radio_rewind_window_is_a_setting_and_clearing_restores_the_default() {
    assert_eq!(default_radio_buffer_min(), 30);
    set_radio_buffer_min(Some(90));
    assert_eq!(radio_buffer_min(), 90);
    assert_eq!(radio_buffer_list_size(), 90 * 30);
    set_radio_buffer_min(None);
    if std::env::var(RADIO_BUFFER_ENV).is_err() {
        assert_eq!(radio_buffer_min(), 30);
        assert_eq!(radio_buffer_list_size(), 30 * 30);
    }
}

/// Network captures carry retry/timeouts; local (and tuner pseudo-URL)
/// captures must not — those read fast local files, and the HLS demuxer
/// option would only warn on the others. Bench 2026-10-20: without these
/// a flaky CDN turned a 2 h window into a 10 min file.
#[test]
fn network_captures_carry_retry_and_timeout_options() {
    let hls = network_input_args("http://tvsen7.aynascope.net/hbo2/index.m3u8");
    for expected in [
        "-reconnect",
        "-reconnect_streamed",
        "-reconnect_on_network_error",
        "-reconnect_delay_max",
        "-rw_timeout",
        "-seg_max_retry",
    ] {
        assert!(hls.contains(&expected), "HLS capture must pass {expected}");
    }
    assert_eq!(
        hls[hls.iter().position(|a| *a == "-seg_max_retry").unwrap() + 1],
        "3",
        "segments are retried, not abandoned"
    );

    // https radio/video streams get the protocol options, but a non-HLS
    // demuxer must not be handed its private option.
    let direct = network_input_args("https://example.test/live.mp3");
    assert!(direct.contains(&"-reconnect"));
    assert!(!direct.contains(&"-seg_max_retry"));
    assert!(!direct.contains(&"-allowed_extensions"));

    // Extension-less HLS segments (AMAGI ad beacons) must be fetchable:
    // the demuxer list is lifted on every ffmpeg that knows the option.
    assert!(
        hls.contains(&"-allowed_extensions")
            && hls[hls
                .iter()
                .position(|a| *a == "-allowed_extensions")
                .unwrap()
                + 1]
                == "ALL",
        "HLS capture must allow extension-less segment names: {hls:?}"
    );

    for local in [
        "/rec/session/playlist.m3u8",
        "C:\\rec\\Show.mp4",
        "atsc://rf=31;program=3",
        "",
    ] {
        assert!(
            network_input_args(local).is_empty(),
            "{local} is not a network input"
        );
    }
}

/// The extension tolerance is version-gated: ffmpeg 7.1 added the generic
/// `-extension_picky` veto (which blocks an extension-less segment even
/// after the demuxer list is lifted), and older builds reject the option
/// outright — passing it to Bookworm's 5.1 would break EVERY HLS capture.
#[test]
fn hls_extension_args_match_the_ffmpeg_version() {
    assert_eq!(
        parse_ffmpeg_version("ffmpeg version 8.1-full_build-www.gyan.dev Copyright"),
        Some((8, 1))
    );
    assert_eq!(
        parse_ffmpeg_version("ffmpeg version 7.0.2 Copyright (c) 2000-2024"),
        Some((7, 0))
    );
    assert_eq!(
        parse_ffmpeg_version("ffmpeg version 5.1.7-0+deb12u1"),
        Some((5, 1))
    );
    // A git snapshot (`n6.1`) or noise is not a version we can gate on.
    assert_eq!(parse_ffmpeg_version("ffmpeg version n6.1 Copyright"), None);
    assert_eq!(parse_ffmpeg_version("no version here"), None);

    // 7.1+: both the demuxer list and the probe veto are lifted.
    let modern = hls_extension_args_for(Some((8, 1)));
    assert!(
        modern.windows(2).any(|w| w == ["-extension_picky", "0"]),
        "{modern:?}"
    );
    assert!(
        modern
            .windows(2)
            .any(|w| w == ["-allowed_extensions", "ALL"]),
        "{modern:?}"
    );
    let just_new_enough = hls_extension_args_for(Some((7, 1)));
    assert!(just_new_enough.contains(&"-extension_picky"));

    // Older/unknown builds only get the option they have always had — an
    // unknown flag makes ffmpeg refuse to start at all.
    for old in [Some((7, 0)), Some((5, 1)), None] {
        let args = hls_extension_args_for(old);
        assert!(
            args.windows(2).any(|w| w == ["-allowed_extensions", "ALL"]),
            "{old:?}: {args:?}"
        );
        assert!(
            !args.contains(&"-extension_picky"),
            "{old:?} must not get a 7.1 flag"
        );
    }
}

/// The capture args that failed in the wild must stay fixed: no forced
/// `aac_adtstoasc` (it rejects AC-3 and MP3 at init), video still copied,
/// audio pinned to stereo AAC.
#[test]
fn capture_args_reencode_audio_instead_of_forcing_the_adts_filter() {
    for args in [
        MediaRegistry::iptv_capture_args(),
        MediaRegistry::radio_capture_args(),
    ] {
        let joined = args.join(" ");
        assert!(
            !args.iter().any(|a| a.contains("aac_adtstoasc")),
            "a forced ADTS filter kills AC-3/MP3 sources: {joined}"
        );
        assert!(joined.contains("-c:v copy"), "video stays copy: {joined}");
        assert!(joined.contains("-c:a aac"), "audio becomes AAC: {joined}");
        assert!(
            joined.contains("-ac 2"),
            "a concrete layout is pinned: {joined}"
        );
        assert!(
            joined.contains("frag_keyframe"),
            "live-playable fragments: {joined}"
        );
    }
}

#[test]
fn recovered_capture_note_flags_a_stub_and_spares_a_full_capture() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-recover-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let started_ms = now_ms() - 600_000; // spawned 10 min ago
    let name = format!("Show_HBO_Hits_{started_ms}.mp4");
    let path = dir.join(&name);
    std::fs::write(&path, b"not a real mp4").unwrap();

    assert_eq!(capture_started_ms_from_name(&name), Some(started_ms));
    assert_eq!(capture_started_ms_from_name("Show_HBO_Hits.mp4"), None);

    // 1 min of video in a 10 min window = the Housemaid shape.
    let note = recovered_capture_note(&path, &name, 60).expect("stub must be flagged");
    assert!(note.contains("ended early"), "unexpected note: {note}");
    // 9.5 min of video in the same window is a normal capture.
    assert_eq!(recovered_capture_note(&path, &name, 570), None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
/// The stall reaper's own sentence is what the row shows, so a capture this
/// app stopped reads as the provider's freeze rather than "an external
/// kill" (bench 2026-11-03: Duck Dynasty, four continuations in one airing,
/// each row naming no cause and the post-mortem inventing one).
#[test]
fn a_stalled_capture_records_why_the_app_stopped_it() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-stall-note-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let capture = dir.join("Show_123.mp4");
    std::fs::write(&capture, b"x").unwrap();
    std::fs::write(
        capture_err_log_path(&capture),
        "[hls @ 1] Opening 'seg12.ts' for reading\n",
    )
    .unwrap();
    crate::media::note_stall(&capture, DVR_STALL_MS);
    let excerpt = capture_error_excerpt(&capture).expect("the note is the tail");
    assert!(
        excerpt.contains("provider stopped advancing the stream"),
        "{excerpt}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn capture_error_excerpt_reads_the_tail_and_dedupes() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-excerpt-test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let capture = dir.join("Show_123.mp4");
    std::fs::write(&capture, b"x").unwrap();
    assert_eq!(capture_error_excerpt(&capture), None, "no log, no note");

    std::fs::write(
        capture_err_log_path(&capture),
        "[http @ 1] Error reading HTTP response: End of file\r\n\
         [http @ 2] Error reading HTTP response: End of file\r\n\
         [tcp @ 3] Failed to resolve hostname tvsen7.aynascope.net\r\n",
    )
    .unwrap();
    let excerpt = capture_error_excerpt(&capture).expect("log tail becomes the note");
    assert!(excerpt.contains("Failed to resolve hostname"), "{excerpt}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sanitize_strips_unsafe_chars() {
    assert_eq!(sanitize("Walker, Texas Ranger"), "Walker__Texas_Ranger");
    assert_eq!(sanitize(""), "media");
    assert_eq!(sanitize("../evil"), "evil");
}

#[test]
fn iso_formats_epoch() {
    assert_eq!(iso_from_ms(0), "1970-01-01T00:00:00Z");
    assert_eq!(iso_from_ms(1_000_000_000_000), "2001-09-09T01:46:40Z");
}

#[test]
fn radio_meta_line_parses_nrsc5_stderr_shapes() {
    // SIS station name (once per tune) and PSD track fields — the
    // real shapes seen on the bench, timestamps and all.
    let name = parse_radio_meta_line("10:22:03 Station name: BIG 94.5")
        .expect("SIS name line must parse");
    assert_eq!(name.field, "name");
    assert_eq!(name.value, "BIG 94.5");

    let song = parse_radio_meta_line("10:22:09 Title: Bohemian Rhapsody")
        .expect("PSD title line must parse");
    assert_eq!(song.field, "song");
    assert_eq!(song.value, "Bohemian Rhapsody");

    let artist =
        parse_radio_meta_line("10:22:09 Artist: Queen").expect("PSD artist line must parse");
    assert_eq!(artist.field, "artist");
    assert_eq!(artist.value, "Queen");

    // Sync chatter / unrelated lines: None (never emitted as meta).
    assert!(parse_radio_meta_line("10:22:01 Synchronized").is_none());
    assert!(parse_radio_meta_line("10:22:02 Audio program 1: und").is_none());
}

/// Windows nrsc5 stderr is CRLF-terminated. BufRead::lines() strips the
/// terminator, but the parser must also survive a raw CRLF line: a
/// trailing `\r` would ride into the now-playing title verbatim.
/// ffmpeg's `subcc` output is WebVTT; the recorder converts it to the
/// same (start, end, text) tuples as the ccextractor path, stripping the
/// inline style tags ffmpeg emits for CEA-608 colours.
#[test]
fn ffmpeg_webvtt_cues_parse_and_strip_tags() {
    let vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.500\n<c.yellow>Hello</c> there\n\n00:00:04.000 --> 00:00:05.000\nSecond line\nkept\n";
    let cues = webvtt_cues(vtt);
    assert_eq!(cues.len(), 2, "{cues:?}");
    assert_eq!(cues[0].0, "00:00:01.000");
    assert_eq!(cues[0].1, "00:00:03.500");
    assert_eq!(cues[0].2, "Hello there");
    assert_eq!(cues[1].2, "Second line\nkept");
    assert!(webvtt_cues("WEBVTT\n\n").is_empty());
    assert_eq!(strip_vtt_tags("<font color=\"red\">x</font>"), "x");
}

/// Push-to-talk clips become a canonical 44-byte-header WAV that whisper
/// decodes without any codec/probing (the webview sends raw PCM).
#[test]
fn ptt_wav_header_is_canonical_pcm16_mono() {
    let pcm = vec![1u8, 0, 2, 0, 3, 0];
    let wav = wav_pcm16(&pcm, 16_000);
    assert_eq!(wav.len(), 44 + pcm.len());
    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(&wav[8..16], b"WAVEfmt ");
    assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1, "PCM");
    assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1, "mono");
    assert_eq!(
        u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
        16_000
    );
    assert_eq!(
        u32::from_le_bytes([wav[28], wav[29], wav[30], wav[31]]),
        32_000
    );
    assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16, "16-bit");
    assert_eq!(&wav[36..40], b"data");
    assert_eq!(u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]), 6);
    assert_eq!(&wav[44..], &pcm[..]);
}

/// Batch transcripts are cued (`[00:01.200] text`); the voice parsers
/// must see the bare sentence, and lines without a cue stay untouched.
#[test]
fn ptt_strips_cue_prefixes_only_when_present() {
    assert_eq!(cue_text("[00:01.200] play npr news"), "play npr news");
    assert_eq!(cue_text("play jazz"), "play jazz");
    assert_eq!(cue_text("[unterminated text"), "[unterminated text");
}

#[test]
fn radio_meta_line_strips_crlf_and_surrounding_space() {
    let meta = parse_radio_meta_line("10:22:09 Title: Bohemian Rhapsody\r").expect("CRLF line");
    assert_eq!(meta.field, "song");
    assert_eq!(meta.value, "Bohemian Rhapsody");
    let name = parse_radio_meta_line("10:22:03 Station name: BIG 94.5\r").expect("CRLF name");
    assert_eq!(name.field, "name");
    assert_eq!(name.value, "BIG 94.5");
}

/// The Windows reaper's matching rule: tasklist rows carry the image name
/// quoted with a `.exe`, a dev sidecar keeps its target-triple suffix, and
/// nothing else in the process list may be killed (an over-broad prefix
/// match would kill a user's own rtl_fm_probe).
#[cfg(windows)]
#[test]
fn tasklist_rows_match_only_the_reap_targets() {
    // Verbatim tasklist /FO CSV /NH shape (the memory column has a comma
    // inside its quotes — the "\",\"" split keeps it intact).
    let (stem, pid) =
        tasklist_row_stem_pid("\"rtl_fm.exe\",\"12345\",\"Console\",\"1\",\"14,036 K\"")
            .expect("row parses");
    assert_eq!(stem, "rtl_fm");
    assert_eq!(pid, 12345);
    assert!(reaper_stem_matches(&stem, &["rtl_fm"]));

    let (stem, _) = tasklist_row_stem_pid(
        "\"rtl_fm-x86_64-pc-windows-msvc.exe\",\"777\",\"Console\",\"1\",\"9,000 K\"",
    )
    .expect("dev sidecar row parses");
    assert!(
        reaper_stem_matches(&stem, &["rtl_fm"]),
        "the dev sidecar's target triple must still match: {stem}"
    );

    for line in [
        "\"ffmpeg.exe\",\"4\",\"Console\",\"1\",\"1,000 K\"",
        "\"rtl_fm_probe.exe\",\"5\",\"Console\",\"1\",\"1,000 K\"",
        "INFO: No tasks are running which match the specified criteria.",
    ] {
        let matched = tasklist_row_stem_pid(line)
            .is_some_and(|(stem, _)| reaper_stem_matches(&stem, &["rtl_fm"]));
        assert!(!matched, "must not reap: {line}");
    }
    // The Windows TV scan reaps tsscan with its own stem list.
    assert!(reaper_stem_matches("tsscan", &["tsscan"]));
    assert!(!reaper_stem_matches("tsscan", &["rtl_fm"]));
}

#[test]
fn ota_record_routes_atsc_urls_through_the_tuner_pipeline() {
    // start_timeshift must dispatch atsc:// to the tuner pipeline, NOT
    // to plain ffmpeg (which cannot open the pseudo-URL — the old
    // behavior made every OTA recording fail). An unresolvable rf fails
    // in frequency resolution BEFORE any hardware is touched, so this
    // asserts the routing without needing the dongle.
    let dir = std::env::temp_dir().join(format!("thedorey-ota-dvr-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let err = sessions()
        .start_ota_record(
            &store,
            &dir,
            None,
            "atsc://rf=999;program=1",
            "Test Channel",
            None,
            None,
        )
        .expect_err("rf 999 cannot resolve — must fail at frequency resolution");
    assert!(
        err.contains("cannot resolve ATSC frequency"),
        "unexpected error: {err}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn watcher_reaps_exited_or_long_frozen_sessions() {
    // Child exited → always reap, regardless of staleness/ticks.
    assert!(watcher_should_reap(true, false, 0));
    assert!(watcher_should_reap(true, true, 999));
    // Frozen output: wait out the full 6 s of ticks before reaping —
    // a slow first segment must not look wedged.
    assert!(!watcher_should_reap(false, true, 0));
    assert!(!watcher_should_reap(false, true, 11));
    assert!(watcher_should_reap(false, true, 12));
    // Healthy producing session: never.
    assert!(!watcher_should_reap(false, false, 0));
    assert!(!watcher_should_reap(false, false, 100));
}

#[test]
fn ota_live_video_args_default_transcodes_to_h264() {
    // The LAN gateway serves tuner sessions to browsers that cannot
    // decode MPEG-2 (the 2026-10-05 "live TV never plays" report) — so
    // the default must be an H.264 transcode, not -c:v copy.
    let args = ota_live_video_args_for(None);
    let joined = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(
        joined.contains("libx264"),
        "default must transcode: {joined}"
    );
    assert!(
        !joined.contains("copy"),
        "no copy in transcode args: {joined}"
    );
    assert!(
        joined.contains("aresample=async=1"),
        "audio-gap guard must ride along: {joined}"
    );
    assert!(
        joined.contains("maxrate 4000k"),
        "bitrate ceiling must be set: {joined}"
    );
    assert!(
        joined.contains("-ac 2"),
        "stereo downmix must pin the ADTS channel config (corrupt 5.1 \
         AC-3 otherwise yields ch=0 frames every player rejects): {joined}"
    );
}

#[test]
fn ota_live_video_args_zero_restores_legacy_copy_and_one_transcodes() {
    // =0 restores the zero-CPU desktop copy path…
    let args = ota_live_video_args_for(Some("0"));
    assert_eq!(args.len(), 2);
    assert_eq!(args[0], std::ffi::OsString::from("-c:v"));
    assert_eq!(args[1], std::ffi::OsString::from("copy"));
    // …and =1 keeps meaning "transcode" for existing deployments.
    assert!(ota_live_video_args_for(Some("1"))
        .iter()
        .any(|a| *a == std::ffi::OsString::from("libx264")));
}

/// `THEDOREY_HW_VIDEO` parsing. A typo must not pick an encoder the user
/// did not ask for — an unknown value pins SOFTWARE — and the device
/// paths stay interchangeable with the names for each encoder family.
#[test]
fn the_hardware_video_env_names_its_encoder_or_nothing() {
    assert_eq!(hw_choice(None), HwChoice::Auto);
    assert_eq!(hw_choice(Some("  ")), HwChoice::Auto);
    assert_eq!(hw_choice(Some("vaapi")), HwChoice::Only(HwVideoKind::Vaapi));
    assert_eq!(
        hw_choice(Some("/dev/dri/renderD129")),
        HwChoice::Only(HwVideoKind::Vaapi)
    );
    assert_eq!(hw_choice(Some("v4l2m2m")), HwChoice::Only(HwVideoKind::V4l2M2m));
    assert_eq!(hw_choice(Some("V4L2M2M")), HwChoice::Only(HwVideoKind::V4l2M2m));
    assert_eq!(
        hw_choice(Some("/dev/video11")),
        HwChoice::Only(HwVideoKind::V4l2M2m)
    );
    assert_eq!(hw_choice(Some("0")), HwChoice::Off);
    assert_eq!(hw_choice(Some("false")), HwChoice::Off);
    assert_eq!(hw_choice(Some("software")), HwChoice::Off);
    assert_eq!(hw_choice(Some("nvidia")), HwChoice::Off);
}

/// The VPU branch: sysmem frames in, H.264 out of the mem2mem encoder.
/// The knobs it does not have must not be emitted — an unknown option is
/// a warning, and an inert rate control is a lie about the ceiling.
#[test]
fn ota_transcode_uses_the_vpu_encoder_when_that_is_the_hardware() {
    let args = ota_live_video_args_for_hw(None, Some(&HwVideoEncoder::V4l2M2m));
    let joined = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(joined.contains("-c:v h264_v4l2m2m"), "{joined}");
    assert!(
        joined.contains("-b:v 3500k"),
        "`-b:v` is the VPU's only rate control: {joined}"
    );
    assert!(
        joined.contains("-vf yadif=0:-1:1,format=yuv420p"),
        "the VPU takes planar YUV straight from system memory: {joined}"
    );
    assert!(!joined.contains("hwupload"), "no upload step exists: {joined}");
    assert!(!joined.contains("-crf"), "the VPU has no CRF knob: {joined}");
    assert!(
        !joined.contains("-maxrate"),
        "a ceiling would only log \"not used\": {joined}"
    );
    assert!(
        !joined.contains("-a53cc"),
        "-a53cc is a libx264 option, not a h264_v4l2m2m one: {joined}"
    );
    assert!(
        joined.contains("-ac 2"),
        "the ADTS pin is encoder-independent: {joined}"
    );
}

/// The VPU needs TWO processes: ffmpeg's HLS muxer writes segments from
/// codec parameters it snapshotted before the encoder produced anything,
/// dropping the VPU's in-band parameter sets, so every segment came out
/// undecodable. The encoder therefore writes MPEG-TS to a pipe and a
/// second ffmpeg `-c copy` remuxes it into self-contained segments.
#[test]
fn the_vpu_shape_splits_encoding_from_hls_muxing() {
    let dir = Path::new("/tmp/live-two-process");
    let playlist = dir.join("live.m3u8");
    let join = |args: &[std::ffi::OsString]| {
        args.iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let split = ota_live_args(std::ffi::OsStr::new("-"), dir, &playlist, true, true, false);
    let encode = join(&split.encode);
    let mux = join(split.mux.as_ref().expect("the VPU shape has a muxer"));
    assert!(encode.contains("-f mpegts pipe:1"), "{encode}");
    assert!(
        !encode.contains("-hls_time"),
        "the encoder must not mux HLS at all: {encode}"
    );
    assert!(
        encode.contains("cc-capture.ts"),
        "captions ride the encoder — only it sees the raw tuner TS: {encode}"
    );
    assert!(mux.contains("-i pipe:0"), "{mux}");
    assert!(mux.contains("-c copy"), "the muxer must not re-encode: {mux}");
    assert!(mux.contains("-hls_time 4"), "{mux}");
    assert!(
        !mux.contains("cc-capture.ts"),
        "the muxer has no raw TS to copy: {mux}"
    );
    // Single-process boxes (iGPU VAAPI / software) keep ONE command line.
    let single = ota_live_args(std::ffi::OsStr::new("-"), dir, &playlist, true, false, false);
    assert!(single.mux.is_none());
    let single = join(&single.encode);
    assert!(single.contains("-hls_time 4"), "{single}");
    assert!(!single.contains("pipe:1"), "{single}");
}

#[test]
fn ota_live_hls_args_is_the_one_live_tail_shape() {
    // Every OTA spawn site (Linux start + Linux respawn + the Windows
    // TSDuck plan) must end with this exact tail: 4 s segments, a
    // 10-segment window (ffmpeg's default 5 halves it), the rolling-flag
    // trio, and the explicit AAC encode.
    let dir = Path::new("/tmp/live-shape");
    let playlist = dir.join("live.m3u8");
    let args: Vec<String> = ota_live_hls_args(dir, &playlist)
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    // Expected segment/playlist paths are BUILT, not spelled: `join`
    // yields backslashes on Windows and the literal would not match.
    let expected: Vec<String> = [
        "-c:a",
        "aac",
        "-f",
        "hls",
        "-hls_time",
        "4",
        "-hls_list_size",
        "10",
        "-hls_flags",
        "delete_segments+append_list+omit_endlist",
        "-hls_segment_filename",
    ]
    .iter()
    .map(|s| s.to_string())
    .chain([
        dir.join("seg%03d.ts").to_string_lossy().into_owned(),
        playlist.to_string_lossy().into_owned(),
    ])
    .collect();
    assert_eq!(args, expected);
}

#[test]
fn adaptive_live_rule_defaults_on_only_for_vaapi_and_respects_env() {
    let vaapi = HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"));
    let vpu = HwVideoEncoder::V4l2M2m;
    // Default: iGPU boxes get the ladder, software boxes keep one stream
    // (1080i x264 already cannot keep realtime), VPU has only one encoder.
    assert!(ota_live_adaptive_enabled_for(true, Some(&vaapi), false, None));
    assert!(!ota_live_adaptive_enabled_for(true, None, false, None));
    assert!(!ota_live_adaptive_enabled_for(true, Some(&vpu), true, None));
    // Copy mode has no encoder at all.
    assert!(!ota_live_adaptive_enabled_for(false, Some(&vaapi), false, Some("1")));
    // Explicit switches: 0/false off (even VAAPI), 1/true on for software,
    // but never for the two-process VPU shape.
    assert!(!ota_live_adaptive_enabled_for(true, Some(&vaapi), false, Some("0")));
    assert!(!ota_live_adaptive_enabled_for(true, Some(&vaapi), false, Some("false")));
    assert!(ota_live_adaptive_enabled_for(true, None, false, Some("1")));
    assert!(!ota_live_adaptive_enabled_for(true, Some(&vpu), true, Some("1")));
}

#[test]
fn adaptive_live_args_vaapi_makes_three_rungs_with_one_encode_process() {
    let dir = Path::new("/tmp/live-adaptive");
    let args = ota_live_adaptive_args_for(
        std::ffi::OsStr::new("-"),
        dir,
        true,
        Some(&HwVideoEncoder::Vaapi(PathBuf::from("/dev/dri/renderD128"))),
    );
    let joined = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(
        joined.contains("-init_hw_device vaapi=va:/dev/dri/renderD128 -filter_hw_device va"),
        "{joined}"
    );
    assert!(joined.contains("-c:v h264_vaapi"), "{joined}");
    assert!(
        joined.contains("-qp:v:0 26 -qp:v:1 28 -qp:v:2 30"),
        "one CQP quantiser per rung (i965 has no CRF): {joined}"
    );
    assert!(
        joined.contains("-b:v:0 4000k -b:v:1 2000k -b:v:2 1000k"),
        "each rung declares its bitrate cap so master.m3u8 BANDWIDTH ranks them: {joined}"
    );
    assert!(
        joined.contains("yadif=0:-1:1,split=3"),
        "one deinterlace feeds every rung: {joined}"
    );
    assert!(
        joined.contains("scale=w='min(1280,iw)':h=-2,format=nv12,hwupload[v_mid]"),
        "720p rung caps width, never upscales: {joined}"
    );
    assert!(
        joined.contains("scale=w='min(854,iw)':h=-2,format=nv12,hwupload[v_lo]"),
        "480p rung caps width, never upscales: {joined}"
    );
    assert!(joined.contains("[v0]format=nv12,hwupload[v_live]"), "{joined}");
    assert!(
        joined.contains("[0:a:0]aresample=async=1,asplit=3"),
        "audio-gap guard rides every rung: {joined}"
    );
    assert!(
        joined.contains("-map [v_live] -map [a_live] -map [v_mid] -map [a_mid] -map [v_lo] -map [a_lo]"),
        "{joined}"
    );
    assert!(joined.contains("-master_pl_name master.m3u8"), "{joined}");
    assert!(
        joined.contains("-var_stream_map v:0,a:0,name:live v:1,a:1,name:mid v:2,a:2,name:lo"),
        "{joined}"
    );
    assert!(
        joined.contains(&format!("-hls_segment_filename {}", dir.join("%v_seg%03d.ts").display())),
        "{joined}"
    );
    assert!(
        joined.contains(&format!("{}", dir.join("%v.m3u8").display())),
        "{joined}"
    );
    assert!(joined.contains("independent_segments"), "{joined}");
    assert!(joined.contains("-hls_time 4"), "{joined}");
    assert!(joined.contains("-hls_list_size 10"), "{joined}");
    assert!(joined.contains("cc-capture.ts"), "captions ride the encoder: {joined}");
    assert!(!joined.contains("pipe:1"), "single process, no muxer pipe: {joined}");
    assert!(
        !joined.contains("-c:v copy"),
        "the VPU copy branch must not leak in: {joined}"
    );
}

#[test]
fn adaptive_live_args_software_caps_width_and_bitrate() {
    let dir = Path::new("/tmp/live-adaptive-sw");
    let args = ota_live_adaptive_args_for(std::ffi::OsStr::new("-"), dir, false, None);
    let joined = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(joined.contains("-c:v libx264"), "{joined}");
    assert!(joined.contains("-preset veryfast"), "{joined}");
    assert!(joined.contains("-a53cc 1"), "{joined}");
    assert!(
        joined.contains("-crf:v:0 23 -maxrate:v:0 4000k -bufsize:v:0 8000k"),
        "{joined}"
    );
    assert!(
        joined.contains("-crf:v:1 25 -maxrate:v:1 2000k -bufsize:v:1 4000k"),
        "{joined}"
    );
    assert!(
        joined.contains("-crf:v:2 27 -maxrate:v:2 1000k -bufsize:v:2 2000k"),
        "{joined}"
    );
    assert!(
        joined.contains("scale=w='min(1280,iw)':h=-2,format=yuv420p[v_mid]"),
        "{joined}"
    );
    assert!(
        joined.contains("scale=w='min(854,iw)':h=-2,format=yuv420p[v_lo]"),
        "{joined}"
    );
    assert!(!joined.contains("hwupload"), "software path: {joined}");
    assert!(!joined.contains("h264_vaapi"), "software path: {joined}");
    assert!(!joined.contains("cc-capture.ts"), "captions off: {joined}");
    assert!(
        joined.contains("-force_key_frames:v:0 expr:gte(t,n_forced*4) -force_key_frames:v:1 expr:gte(t,n_forced*4) -force_key_frames:v:2 expr:gte(t,n_forced*4)"),
        "every rung gets the same 4 s keyframe grid: {joined}"
    );
}

#[test]
fn adaptive_master_playlist_wins_only_when_it_has_bytes() {
    let dir = std::env::temp_dir().join(format!("thedorey-preferred-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let live = dir.join("live.m3u8");
    std::fs::write(&live, "#EXTM3U").unwrap();
    assert_eq!(MediaRegistry::preferred_playlist(&live), live);
    let master = dir.join("master.m3u8");
    // An empty file is ffmpeg mid-create, not a playable master.
    std::fs::write(&master, "").unwrap();
    assert_eq!(MediaRegistry::preferred_playlist(&live), live);
    std::fs::write(&master, "#EXTM3U").unwrap();
    assert_eq!(MediaRegistry::preferred_playlist(&live), master);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The Windows reaper, against a real leftover: spawn an untracked
/// `rtl_fm` (the shape that holds the dongle after a crash) and require
/// reap_orphaned_media_processes to leave nothing behind. Ignored because
/// it needs the rtl-sdr userland (PATH or THEDOREY_TOOLS_DIR) —
/// `cargo test --lib -- --ignored windows_reaper_kills`.
#[test]
#[ignore = "spawns a real rtl_fm (needs the tool on PATH/THEDOREY_TOOLS_DIR)"]
fn windows_reaper_kills_untracked_rtl_fm() {
    if crate::win_tuner::resolve_tool("rtl_fm").is_none() {
        eprintln!("skipped: rtl_fm not on PATH (set THEDOREY_TOOLS_DIR)");
        return;
    }
    // Long-running, device-opening shape; the dongle itself doesn't
    // matter — the reaper works off the image name.
    let mut stray = tool_command("rtl_fm")
        .args(["-f", "94500k", "-M", "wbfm", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn stray rtl_fm");
    assert!(
        stray.try_wait().expect("try_wait").is_none(),
        "the stray must still be running before the reap"
    );
    let killed = MediaRegistry::reap_orphaned_media_processes();
    assert!(killed >= 1, "the untracked rtl_fm must be reaped");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if stray.try_wait().expect("try_wait").is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = stray.kill();
    panic!("the reaper reported {killed} kill(s) but the stray lived on");
}

#[test]
fn stt_worker_wire_shape_round_trips() {
    let line = stt_request_line(&[1, 0, 2, 0], 16_000);
    let value: serde_json::Value = serde_json::from_str(&line).expect("request is JSON");
    assert_eq!(value["rate"], 16_000);
    assert_eq!(value["pcm"], "AQACAA=="); // 16-bit LE, base64

    // The handshake is skipped, text is returned, and a worker-side error
    // is a clip failure rather than a dead worker.
    assert_eq!(
        parse_stt_reply(r#"{"ready":true,"model":"small.en"}"#),
        Ok(None)
    );
    assert_eq!(
        parse_stt_reply(r#"{"text":"play jazz"}"#),
        Ok(Some("play jazz".to_string()))
    );
    assert_eq!(parse_stt_reply(r#"{"text":""}"#), Ok(Some(String::new())));
    assert_eq!(
        parse_stt_reply(r#"{"error":"bad rate"}"#),
        Err("bad rate".to_string())
    );
    assert!(parse_stt_reply("not json").is_err());
}

#[test]
fn radio_stt_env_flip_matches_the_ota_cc_convention() {
    // THEDOREY_RADIO_STT: unset → on (captions ride by default);
    // 0/false → off (same vocabulary as THEDOREY_OTA_TRANSCODE).
    assert!(radio_stt_wanted_for(None));
    assert!(radio_stt_wanted_for(Some("1")));
    assert!(radio_stt_wanted_for(Some("true")));
    assert!(!radio_stt_wanted_for(Some("FALSE"))); // case-insensitive off
    assert!(!radio_stt_wanted_for(Some("0")));
    assert!(!radio_stt_wanted_for(Some("false")));
}

#[test]
fn srt_to_webvtt_cues_parses_ccextractor_shape() {
    // Exact ccextractor SRT shape: numeric cue index, comma ms separator,
    // multi-line cue text (center-of-screen padded lines ride along).
    let srt = "1\n00:00:01,000 --> 00:00:03,500\nHELLO WORLD\n\n2\n00:00:04,250 --> 00:01:05,000\nSECOND CUE\nLINE TWO\n\n";
    let cues = srt_to_webvtt_cues(srt);
    assert_eq!(cues.len(), 2, "both cues parsed: {cues:?}");
    assert_eq!(cues[0].0, "00:01.000");
    assert_eq!(cues[0].1, "00:03.500");
    assert_eq!(cues[0].2, "HELLO WORLD");
    // >1h boundary not expected on TV, but minutes/hours carry: 00:00:05
    assert_eq!(cues[1].0, "00:04.250");
    assert_eq!(cues[1].1, "01:05.000");
    assert_eq!(cues[1].2, "SECOND CUE\nLINE TWO");
}

#[test]
fn ccextractor_answers_are_final_where_it_can() {
    // 0 + a real SRT: the cues, converted from ccextractor's comma shape.
    match classify_ccextractor(
        Some(0),
        Some("1\n00:00:02,169 --> 00:00:04,403\n  to make everything\n\n".into()),
    ) {
        CcPass::Cues(cues) => {
            assert_eq!(cues.len(), 1);
            assert_eq!(cues[0].2, "to make everything", "SRT padding trimmed");
        }
        _ => panic!("exit 0 with output must classify as Cues"),
    }
    // 10 is ccextractor's "No captions were found in input" (bench
    // 2026-10-30: a caption-less mp4 exits 10 and writes a 0-byte SRT).
    // It is an ANSWER — re-asking it with a video decode is the bug.
    assert!(matches!(classify_ccextractor(Some(10), None), CcPass::Empty));
    assert!(matches!(
        classify_ccextractor(Some(10), Some(String::new())),
        CcPass::Empty
    ));
    // No binary (127), a crash, a signal: only a fallback can tell.
    assert!(matches!(classify_ccextractor(Some(127), None), CcPass::Unavailable));
    assert!(matches!(classify_ccextractor(None, None), CcPass::Unavailable));
    assert!(matches!(classify_ccextractor(Some(1), None), CcPass::Unavailable));
}

#[test]
fn srt_to_webvtt_cues_skips_garbage_and_pads() {
    // Position-padded / component-shaped lines must not crash the VTT
    // writer, and empty input yields no cues (no empty .vtt is written).
    assert!(srt_to_webvtt_cues("").is_empty());
    let weird = "1\n00:00:00,000 --> 00:00:01,000\n   [     ]\n\n";
    let cues = srt_to_webvtt_cues(weird);
    assert_eq!(cues.len(), 1);
    assert!(cues[0].2.contains('['));
}

#[test]
fn playlist_freshness_by_mtime() {
    // Fresh playlist (just rewritten by ffmpeg) → producing.
    let fresh = std::env::temp_dir().join(format!("ota-fresh-{}.m3u8", std::process::id()));
    std::fs::write(&fresh, b"#EXTM3U").unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    assert!(playlist_fresh(&fresh, now - 60_000, now));
    // Missing file: fresh only during the startup grace window.
    let ghost = std::env::temp_dir().join(format!("ota-ghost-{}.m3u8", std::process::id()));
    let _ = std::fs::remove_file(&ghost);
    assert!(playlist_fresh(&ghost, now - 3_000, now), "startup grace");
    assert!(!playlist_fresh(&ghost, now - 60_000, now), "stale ghost");
    // Stale mtime (frozen playlist) → not producing.
    let stale_path =
        std::env::temp_dir().join(format!("ota-stale-{}.m3u8", std::process::id()));
    std::fs::write(&stale_path, b"#EXTM3U").unwrap();
    let old = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        - 60_000;
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(&stale_path)
        .unwrap();
    f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(old as u64))
        .unwrap();
    assert!(
        !playlist_fresh(&stale_path, now - 60_000, now),
        "frozen playlist"
    );
    let _ = std::fs::remove_file(&fresh);
    let _ = std::fs::remove_file(&stale_path);
}

#[test]
fn capture_title_prefers_hint_and_falls_back() {
    assert_eq!(
        resolve_capture_title(Some("Morning News__KTVU"), "KTVU"),
        "Morning News__KTVU"
    );
    assert_eq!(resolve_capture_title(Some("   "), "KTVU"), "KTVU");
    assert_eq!(resolve_capture_title(None, "KTVU"), "KTVU");
    assert_eq!(resolve_capture_title(Some("  Hint  "), "KTVU"), "Hint");
}

#[test]
fn parse_capture_file_name_splits_title_channel_stamp() {
    // Show__Channel__Episode_Title + epoch-ms stamp (spawn_session shape)
    let (title, channel, ms) =
        parse_capture_file_name("Deadly_60_S7__Ep_8__BBC_Earth_1791429916470").unwrap();
    assert_eq!(title, "Deadly_60_S7__Ep_8");
    assert_eq!(channel.as_deref(), Some("BBC_Earth"));
    assert_eq!(ms, 1791429916470);
    // Station-only (radio) name: title, no channel
    let (title, channel, ms) = parse_capture_file_name("KTVU_1791429916470").unwrap();
    assert_eq!(title, "KTVU");
    assert_eq!(channel, None);
    assert_eq!(ms, 1791429916470);
    // No epoch-ms stamp (date-style or bare names) → None (mtime fallback)
    assert!(parse_capture_file_name("Show__Channel_20260913_1430").is_none());
    assert!(parse_capture_file_name("iptv-1791429916470").is_none());
}

#[test]
fn classify_mp4_detects_shapes() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-classify-{}-{}",
        std::process::id(),
        now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let bx = |t: &[u8; 4], n: u32| {
        let mut v = (n + 8).to_be_bytes().to_vec();
        v.extend_from_slice(t);
        v.extend(std::iter::repeat(0u8).take(n as usize));
        v
    };
    let mut open_mdat = bx(b"ftyp", 8);
    open_mdat.extend_from_slice(&[0, 0, 0, 0, b'm', b'd', b'a', b't', 1, 2, 3]);
    let p = dir.join("legacy.mp4");
    std::fs::write(&p, open_mdat).unwrap();
    assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Unrecoverable);

    let mut frag = bx(b"ftyp", 8);
    frag.extend(bx(b"moov", 4));
    frag.extend(bx(b"moof", 4));
    std::fs::write(&p, &frag).unwrap();
    assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Fragmented);

    let mut whole = bx(b"ftyp", 8);
    whole.extend(bx(b"mdat", 4));
    whole.extend(bx(b"moov", 4));
    std::fs::write(&p, &whole).unwrap();
    assert_eq!(classify_mp4(&p).unwrap(), Mp4Shape::Complete);
}

#[test]
fn reconcile_recordings_indexes_files_missing_from_library() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-reconcile-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // Indexed mp4 (must be skipped), unindexed m4a (added), non-media (skipped).
    let indexed = dir.join("Show__Chan_1791429916470.mp4");
    std::fs::write(&indexed, b"x").unwrap();
    let orphan = dir.join("Orphan_Show__Chan2_1791429916000.m4a");
    std::fs::write(&orphan, b"y").unwrap();
    std::fs::write(dir.join("notes.txt"), b"skip").unwrap();

    let store = Store::open(&dir.join("store.db")).unwrap();
    store
        .recordings_upsert(
            &indexed.to_string_lossy(),
            "iptv",
            Some("Show"),
            Some("Chan"),
            "2026-10-07T00:00:00Z",
            10,
            1,
            "mp4",
        )
        .unwrap();

    let added = reconcile_recordings(&store, &dir).unwrap();
    assert_eq!(added, 1, "only the un-indexed .m4a is added");

    // Idempotent: a second pass adds nothing.
    assert_eq!(reconcile_recordings(&store, &dir).unwrap(), 0);

    let rows = store.recordings_list(200).unwrap();
    assert_eq!(rows.len(), 2);
    let radio = rows
        .iter()
        .find(|r| r.kind == "radio")
        .expect("reconciled row is radio (.m4a)");
    // The reconciled title goes through the library's ONE convention
    // (`Store::normalize_capture_title`): a file-name underscore is the
    // space it replaced, so a re-indexed capture groups with its siblings
    // instead of opening a tile of its own.
    assert_eq!(radio.title.as_deref(), Some("Orphan Show"));
    assert_eq!(radio.channel.as_deref(), Some("Chan2"));
    assert_eq!(radio.size_bytes, Some(1));
    // started_at came from the epoch-ms stamp in the file name
    assert!(
        radio.started_at.starts_with("2026-"),
        "{}",
        radio.started_at
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// Live OTA radio playback through the REAL session API (rtl_fm → ffmpeg
/// HLS): the session's live.m3u8 must appear, keep being rewritten
/// (liveness = output freshness), and its first segment must decode as
/// AAC. Ignored by default:
///   cargo test --lib media_radio_live -- --ignored --test-threads=1
#[test]
#[ignore = "live: needs the NESDR dongle + ffmpeg on PATH"]
fn media_radio_live_serves_playable_hls() {
    let dir = std::env::temp_dir().join(format!("thedorey-radio-live-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("live.sqlite")).expect("open store"));
    let reg = sessions();
    // 94.5 MHz carries a solid analog carrier on the bench (KOOL/BIG 94.5).
    let id = reg
        .start_radio_ota_live(&dir, 94_500, "LIVE-TEST", None)
        .expect("radio live session must start on a real carrier");
    let playlist = reg.tuner_playlist_path(&id).expect("playlist path");
    let extinf = |path: &Path| {
        std::fs::read_to_string(path)
            .map(|t| t.lines().filter(|l| l.starts_with("#EXTINF")).count())
            .unwrap_or(0)
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline && extinf(&playlist) < 2 {
        std::thread::sleep(Duration::from_millis(500));
    }
    assert!(
        extinf(&playlist) >= 2,
        "no HLS segments after 30 s: {}",
        playlist.display()
    );
    // A rolling playlist keeps being rewritten; a file frozen at its first
    // snapshot starves every player (the WebKitGTK asset-cache lesson).
    let before = std::fs::metadata(&playlist)
        .and_then(|m| m.modified())
        .unwrap();
    std::thread::sleep(Duration::from_secs(6));
    let after = std::fs::metadata(&playlist)
        .and_then(|m| m.modified())
        .unwrap();
    assert!(after > before, "the live playlist must keep advancing");
    // The first segment a player fetches must demux AND decode.
    let text = std::fs::read_to_string(&playlist).unwrap();
    let name = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .expect("playlist lists a segment");
    let segment = playlist.parent().unwrap().join(name);
    let probe = std::process::Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_name,codec_type",
            "-of",
            "default=nw=1",
        ])
        .arg(&segment)
        .output()
        .expect("ffprobe runs");
    let codecs = String::from_utf8_lossy(&probe.stdout).into_owned();
    assert!(codecs.contains("aac"), "AAC audio expected: {codecs}");
    let decode = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(&segment)
        .args(["-t", "4", "-f", "null", "-"])
        .output()
        .expect("ffmpeg runs");
    assert!(
        decode.status.success() && decode.stderr.is_empty(),
        "segment failed to decode: {}",
        String::from_utf8_lossy(&decode.stderr)
    );
    assert!(
        reg.stop(&store, None, &id).unwrap_or(false),
        "stop must find it"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Live Windows OTA TV through the SAME path the viewer clicks:
/// `tuner_live_start` → `sessions().start_tuner_live`. Pins the phase-2
/// wiring (a Windows session used to die in the DVB branch with "no DVB
/// tuners found under /dev/dvb"), the clicked-service selection
/// (`-P zap`), and teardown. Ignored by default:
///   cargo test --lib win_tv_session_api -- --ignored --test-threads=1
#[cfg(windows)]
#[test]
#[ignore = "live: needs a BDA ATSC tuner with signal + tsp + ffmpeg"]
fn win_tv_session_api_plays_the_clicked_service() {
    let dir = std::env::temp_dir().join(format!("thedorey-win-tv-api-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("live.sqlite")).expect("open store"));
    let reg = sessions();
    // RF 15 program 3 = LAFF TV (15.3) on the bench; program 1 is ABC15,
    // so a missing zap stage would transcode the WRONG subchannel.
    let id = reg
        .start_tuner_live(&store, &dir, "atsc://rf=15;program=3", "LAFF TV")
        .expect("the viewer's tuner_live_start path must tune on Windows");
    let playlist = reg
        .tuner_playlist_path(&id)
        .expect("tuner_playlist_url must resolve the Windows session");
    let deadline = std::time::Instant::now() + Duration::from_secs(40);
    let extinf = |path: &Path| {
        std::fs::read_to_string(path)
            .map(|t| t.lines().filter(|l| l.starts_with("#EXTINF")).count())
            .unwrap_or(0)
    };
    while std::time::Instant::now() < deadline && extinf(&playlist) < 2 {
        std::thread::sleep(Duration::from_millis(500));
    }
    assert!(
        extinf(&playlist) >= 2,
        "no HLS segments: the Windows session never started"
    );
    let text = std::fs::read_to_string(&playlist).unwrap();
    let name = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .expect("playlist lists a segment");
    let segment = playlist.parent().unwrap().join(name);
    // Codecs only: ffmpeg's mpegts muxer renumbers its output program to
    // 1, so the segment cannot prove WHICH service was zapped. The
    // service selection is pinned separately — the plan test asserts
    // `-P zap <id>`, and a manual TSDuck capture on this mux shows the
    // zapped PAT carrying program 3 alone.
    let probe = std::process::Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=nw=1",
        ])
        .arg(&segment)
        .output()
        .expect("ffprobe runs");
    let report = String::from_utf8_lossy(&probe.stdout).into_owned();
    assert!(report.contains("h264"), "H.264 video expected: {report}");
    assert!(report.contains("aac"), "AAC audio expected: {report}");
    assert!(
        reg.stop(&store, None, &id).unwrap_or(false),
        "stop must find it"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Live exercise of a real ffmpeg capture session via the hermetic
/// spawn_session seam: start a timeshift capture on a local synthetic
/// h264+aac source, stop it, and verify the library row carries the
/// hinted title. Ignored by default — run with ffmpeg on PATH via:
///   cargo test --lib -- --ignored media_timeshift
#[test]
#[ignore = "live: requires ffmpeg on PATH"]
fn media_timeshift_captures_indexes_with_hinted_title() {
    let dir = std::env::temp_dir().join(format!("thedorey-media-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // 60s of synthetic h264+aac — long enough that ffmpeg is still
    // copying when the test stops the session.
    let input = dir.join("input.mp4");
    let prep = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=60:size=320x240:rate=15",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=60",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(&input)
        .output()
        .expect("run prep ffmpeg");
    assert_eq!(
        prep.status.code(),
        Some(0),
        "prep encode failed: {}",
        String::from_utf8_lossy(&prep.stderr)
    );

    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let capture_dir = dir.join("recordings");
    let session = sessions()
        .spawn_session(
            &store,
            capture_dir,
            None, // no AppHandle in a bare test binary → skip the webview emit
            "iptv",
            "Morning News__KTVU",
            "KTVU",
            &input.to_string_lossy(),
            "mp4",
            vec![
                "-c".into(),
                "copy".into(),
                "-movflags".into(),
                "+faststart".into(),
            ],
            None,
        )
        .expect("timeshift session started");

    // Give ffmpeg a moment to write, then stop and verify.
    // NB: `-c copy` on a local file copies at max speed, so the source
    // may be exhausted (and the watcher thread may already have reaped
    // + indexed the session) before this stop — stop() then legitimately
    // reports false. Real live streams never end early; both endings
    // converge on the same indexed library row, which is what we assert.
    std::thread::sleep(Duration::from_secs(2));
    let _ = sessions().stop(&store, None, &session);

    // The capture file must be indexed under the hinted title.
    let mut library: Vec<crate::store::LibraryRecording> = Vec::new();
    for _ in 0..10 {
        library = store.recordings_list(200).expect("list recordings");
        if library
            .iter()
            .any(|r| r.title.as_deref() == Some("Morning News__KTVU"))
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    let row = library
        .iter()
        .find(|r| r.title.as_deref() == Some("Morning News__KTVU"))
        .unwrap_or_else(|| panic!("capture indexed with hinted title; rows: {:?}", library));
    assert_eq!(row.kind, "iptv");
    assert!(row.size_bytes.unwrap_or(0) > 0, "capture produced bytes");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Watcher path: a capture that ends ON ITS OWN (finite source) is
/// indexed by the watcher thread without any webview involvement.
#[test]
#[ignore = "live: requires ffmpeg on PATH"]
fn media_watcher_indexes_self_terminated_capture() {
    let dir = std::env::temp_dir().join(format!("thedorey-media-w-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let input = dir.join("input.mp4");
    let prep = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=3:size=320x240:rate=15",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
        ])
        .arg(&input)
        .output()
        .expect("run prep ffmpeg");
    assert_eq!(prep.status.code(), Some(0));

    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let session = sessions()
        .spawn_session(
            &store,
            dir.join("recordings"),
            None,
            "radio",
            "Jazz Overnight",
            "KCSM",
            &input.to_string_lossy(),
            "mp4",
            vec!["-c".into(), "copy".into()],
            None,
        )
        .expect("radio session started");
    let _ = session;

    // The 3s source ends on its own; the watcher polls every 500ms.
    let mut indexed = false;
    for _ in 0..30 {
        std::thread::sleep(Duration::from_millis(500));
        if let Ok(rows) = store.recordings_list(200) {
            if rows
                .iter()
                .any(|r| r.title.as_deref() == Some("Jazz Overnight"))
            {
                indexed = true;
                break;
            }
        }
    }
    assert!(indexed, "watcher indexed the self-terminated capture");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn atsc_url_parses_rf_and_program() {
    let (rf, program, adapter) = parse_atsc_url_for_tuning("atsc://rf=33;program=2").unwrap();
    assert_eq!(rf, "33");
    assert_eq!(program.as_deref(), Some("2"));
    assert_eq!(adapter, None);
}

#[test]
fn atsc_url_is_case_and_space_insensitive() {
    let (rf, program, _) = parse_atsc_url_for_tuning("atsc:// RF = 33 ; PROGRAM = 7 ").unwrap();
    assert_eq!(rf, "33");
    assert_eq!(program.as_deref(), Some("7"));
}

#[test]
fn atsc_url_allows_keyless_channel() {
    let (rf, program, _) = parse_atsc_url_for_tuning("atsc://7.1").unwrap();
    assert_eq!(rf, "7.1");
    assert_eq!(program, None);
}

#[test]
fn atsc_url_without_rf_fails() {
    assert!(parse_atsc_url_for_tuning("atsc://program=2").is_none());
    assert!(parse_atsc_url_for_tuning("atsc://").is_none());
    assert!(parse_atsc_url_for_tuning("http://example.com").is_none());
}

#[test]
fn atsc_url_ignores_unknown_keys() {
    let (rf, program, _) =
        parse_atsc_url_for_tuning("atsc://rf=21;freq=573000;program=3").unwrap();
    assert_eq!(rf, "21");
    assert_eq!(program.as_deref(), Some("3"));
}

#[test]
fn atsc_url_accepts_jar_aliases() {
    let (rf, _, adapter) =
        parse_atsc_url_for_tuning("atsc://frequency=573000000;tuner=1;program=3").unwrap();
    assert_eq!(rf, "573000000");
    assert_eq!(adapter, Some(1));
}

#[test]
fn frequency_resolution_channel_numbers() {
    assert_eq!(resolve_atsc_frequency_hz("33"), Some(587_000_000));
    assert_eq!(resolve_atsc_frequency_hz("7"), Some(177_000_000));
    assert_eq!(resolve_atsc_frequency_hz("2"), Some(57_000_000));
    assert_eq!(resolve_atsc_frequency_hz("14"), Some(473_000_000));
    assert_eq!(resolve_atsc_frequency_hz("70"), None);
}

#[test]
fn frequency_resolution_prefixed_and_bands() {
    assert_eq!(resolve_atsc_frequency_hz("RF-33"), Some(587_000_000));
    assert_eq!(resolve_atsc_frequency_hz("UHF-14"), Some(473_000_000));
    assert_eq!(resolve_atsc_frequency_hz("VHF-7"), Some(177_000_000));
    assert_eq!(resolve_atsc_frequency_hz("UHF-5"), None);
}

#[test]
fn frequency_resolution_raw_hz_snaps_to_center() {
    // 1 MHz above channel 33's center snaps back within the 3.5 MHz slack.
    assert_eq!(resolve_atsc_frequency_hz("588000000"), Some(587_000_000));
    // 900 MHz is far outside the ATSC bands (top center is 803 MHz).
    assert_eq!(resolve_atsc_frequency_hz("900000000"), None);
}

#[test]
fn service_name_matches_program_exactly() {
    let dir = std::env::temp_dir().join(format!("thedorey-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let conf = dir.join("channels-test.conf");
    std::fs::write(
        &conf,
        "[KTVW-DT  ]\nVCHANNEL = 33.1\nSERVICE_ID = 1\nVIDEO_PID = 49\n\n[KFPH-HD]\nVCHANNEL = 33.2\nSERVICE_ID = 2\nVIDEO_PID = 65\n",
    )
    .unwrap();
    // Raw, space-padded name (zap matches byte-for-byte).
    assert_eq!(
        service_name_for_program(&conf, 1).as_deref(),
        Some("KTVW-DT  ")
    );
    assert_eq!(
        service_name_for_program(&conf, 2).as_deref(),
        Some("KFPH-HD")
    );
    assert_eq!(service_name_for_program(&conf, 9), None);
    let _ = std::fs::remove_dir_all(&dir);
}

/// End-to-end hardware exercise of the REAL session registry: tune a
/// channel, wait for the HLS playlist, then stop and verify cleanup.
/// Ignored by default — run on a machine with a locked tuner via:
///   THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>' \
///     cargo test --lib -- --ignored tuner_live
///
/// THEDOREY_HW_TEST_ATSC is required: receivable channels vary entirely
/// by antenna and location, so there is no sensible default. The value
/// must also exist in the tuner cache (run a scan in the app first) or
/// have the channel name overridden via THEDOREY_HW_TEST_NAME.
#[test]
#[ignore = "requires a real ATSC tuner with antenna signal"]
fn tuner_live_hardware_end_to_end() {
    let atsc = std::env::var("THEDOREY_HW_TEST_ATSC").expect(
        "set THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>' to a receivable channel",
    );
    let channel_name =
        std::env::var("THEDOREY_HW_TEST_NAME").unwrap_or_else(|_| "HW-TEST".into());

    let store = std::sync::Arc::new(
        crate::store::Store::open(&std::env::temp_dir().join("thedorey-hwtest.sqlite"))
            .unwrap(),
    );
    let root = std::env::temp_dir().join("thedorey-hwtest");
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();

    // No AppHandle in a bare test binary: stop(None, …) skips the
    // best-effort webview emit and exercises everything else.
    let id = sessions()
        .start_tuner_live(&store, &root, &atsc, &channel_name)
        .expect("tuner live session started (check antenna signal + tuner cache)");

    // The command only returns after the tuner produces data, so the
    // playlist must exist and be registered.
    let playlist = sessions()
        .tuner_playlist_path(&id)
        .expect("session tracked");
    assert!(playlist.exists(), "HLS playlist exists at {:?}", playlist);
    assert!(playlist.to_string_lossy().contains("live-"));

    // Let a segment or two land, then verify the watchdog REBUILDS a
    // dead ffmpeg (dvr0 hiccups must not silently end the watch — the
    // original bug report). The test module can reach the registry's
    // child handle to kill it out from under the session.
    std::thread::sleep(Duration::from_secs(8));
    let ffmpeg_pid = sessions()
        .sessions
        .lock()
        .unwrap()
        .get(&id)
        .expect("session tracked")
        .child
        .id();
    let _ = Command::new("kill")
        .args(["-KILL", &ffmpeg_pid.to_string()])
        .status();
    // Watchdog polls at 500 ms; give the rebuild a moment, then the HLS
    // writer a moment more (fresh mtime = the new ffmpeg is producing).
    std::thread::sleep(Duration::from_secs(3));
    assert!(
        sessions().tuner_playlist_path(&id).is_some(),
        "watchdog dropped the session instead of rebuilding ffmpeg"
    );
    assert!(
        playlist.exists(),
        "rebuild did not continue the HLS playlist"
    );

    // Stop and verify teardown.
    assert!(sessions().stop(&store, None, &id).unwrap());
    assert!(
        sessions().tuner_playlist_path(&id).is_none(),
        "session gone"
    );
    let session_dir = playlist.parent().unwrap();
    assert!(!session_dir.exists(), "session dir removed");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_file(std::env::temp_dir().join("thedorey-hwtest.sqlite"));
}

/// STABILITY PROBE (ignored; hardware): the production shape — pump
/// (enlarged dvr ring) → ffmpeg stdin → HLS — must hold for a continuous
/// minute with the child alive and the ring never overflowing. This is
/// the shape that fixed the mid-watch EOVERFLOW deaths (ffmpeg reading
/// dvr0 directly exited cleanly after ~5 s; bench-observed).
#[test]
#[cfg(target_os = "linux")]
#[ignore = "requires a real ATSC tuner with antenna signal"]
fn ffmpeg_survives_60s_on_native_dvr0() {
    let session =
        crate::native_tuner::start_atsc_session(&[0], 587_000_000, 1, Duration::from_secs(4))
            .expect("native session should start");
    let dir = std::env::temp_dir().join("thedorey-ffmpeg-stability");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let out = std::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "info",
            "-y",
            "-i",
            "-",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-f",
            "hls",
            "-hls_time",
            "4",
            "-hls_list_size",
            "10",
            "-hls_flags",
            "delete_segments+append_list+omit_endlist",
            "-hls_segment_filename",
            dir.join("seg%03d.ts").to_str().unwrap(),
            dir.join("live.m3u8").to_str().unwrap(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("ffmpeg spawn");
    let mut child = out;
    let stdin = child.stdin.take().expect("piped stdin");
    let pump = crate::native_tuner::spawn_dvr_pump(session.adapter, stdin)
        .expect("dvr pump should start");
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    while std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(500));
        if let Some(status) = child.try_wait().expect("try_wait") {
            let output = child.wait_with_output().expect("wait_with_output");
            let stderr = String::from_utf8_lossy(&output.stderr);
            let tail = stderr
                .lines()
                .rev()
                .take(15)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n");
            let overruns = pump.overruns();
            pump.stop();
            panic!(
                "ffmpeg exited early after <60s with {status} (pump overruns: {overruns}); stderr tail:\n{tail}"
            );
        }
    }
    let segments = std::fs::read_dir(&dir).unwrap().count();
    let overruns = pump.overruns();
    let adapter = session.adapter;
    pump.stop();
    let _ = child.kill();
    let _ = child.wait();
    drop(session);
    println!(
        "pumped 60 s on native dvr0 (adapter{adapter}, {segments} files in output dir, {overruns} ring overruns)"
    );
    assert!(overruns == 0, "dvr ring overflowed {overruns} times");
    let _ = std::fs::remove_dir_all(&dir);
}

/// SOAK TEST (ignored; hardware): a full registry-driven live session
/// watched for 10 minutes — playlist freshness sampled every 2 s and a
/// PID/mtime timeline printed whenever the playlist goes stale, so a
/// wedged or reaped muxer shows exactly when (and with which ffmpeg PID)
/// it happened. Mirrors what the app's About drawer (media_health)
/// reports, offline from the webview.
#[test]
#[ignore = "requires a real ATSC tuner with antenna signal"]
fn tuner_live_soaks_10_minutes() {
    let atsc = std::env::var("THEDOREY_HW_TEST_ATSC")
        .expect("set THEDOREY_HW_TEST_ATSC='atsc://rf=<ch>;program=<sid>'");
    let channel_name =
        std::env::var("THEDOREY_HW_TEST_NAME").unwrap_or_else(|_| "HW-SOAK".into());
    let store = std::sync::Arc::new(
        crate::store::Store::open(&std::env::temp_dir().join("thedorey-soak.sqlite")).unwrap(),
    );
    let root = std::env::temp_dir().join("thedorey-soak");
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();

    let id = sessions()
        .start_tuner_live(&store, &root, &atsc, &channel_name)
        .expect("live session started");
    let playlist = sessions()
        .tuner_playlist_path(&id)
        .expect("session tracked");
    let dir = playlist.parent().unwrap().to_path_buf();

    let deadline = std::time::Instant::now() + Duration::from_secs(600);
    let mut stale_since: Option<std::time::Instant> = None;
    let mut samples = 0usize;
    let mut stale_events = 0usize;
    while std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_secs(2));
        samples += 1;
        let fresh = playlist_fresh(&playlist, now_ms(), now_ms());
        if fresh {
            stale_since = None;
            continue;
        }
        let since = *stale_since.get_or_insert_with(std::time::Instant::now);
        if since.elapsed() < Duration::from_secs(7) {
            continue; // tolerate one skipped playlist update
        }
        stale_events += 1;
        let pid = sessions()
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|s| s.child.id())
            .unwrap_or(0);
        let mtime = std::fs::metadata(&playlist)
            .and_then(|m| m.modified())
            .map(|t| t.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs())
            .unwrap_or(0);
        println!(
            "STALE #{stale_events}: pid {pid}, playlist mtime {mtime} ({} s old), errlog {} bytes, segments {}",
            since.elapsed().as_secs(),
            std::fs::metadata(dir.join("ffmpeg.err.log"))
                .map(|m| m.len())
                .unwrap_or(0),
            std::fs::read_dir(&dir).map(|d| d.count()).unwrap_or(0)
        );
        stale_since = None;
        // Give the watchdog's own 6 s grace + rebuild a chance to act.
        std::thread::sleep(Duration::from_secs(10));
        assert!(
            sessions().tuner_playlist_path(&id).is_some(),
            "watchdog dropped the session (reaped, not rebuilt) after staleness"
        );
    }
    assert!(
        sessions().stop(&store, None, &id).unwrap(),
        "session vanished before the soak ended"
    );
    println!("soak: {samples} samples, {stale_events} stale events over 10 min");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_file(std::env::temp_dir().join("thedorey-soak.sqlite"));
}

#[test]
fn live_caption_daemon_gets_the_host_only_when_one_is_configured() {
    let dir = Path::new("/tmp/session");
    let plain = radio_stt_args(dir, None, None);
    assert!(plain.iter().any(|a| a == "-u"), "python unbuffered");
    assert!(plain
        .windows(2)
        .any(|w| w[0] == "--dir" && w[1] == "/tmp/session"));
    assert!(!plain.iter().any(|a| a == "--remote"), "no host configured");
    assert!(!plain.iter().any(|a| a == "--lang"), "station default");

    let full = radio_stt_args(dir, Some("es"), Some("http://gpu-box:8021"));
    assert!(full.windows(2).any(|w| w[0] == "--lang" && w[1] == "es"));
    assert!(full
        .windows(2)
        .any(|w| w[0] == "--remote" && w[1] == "http://gpu-box:8021"));
}

#[test]
fn only_a_leased_view_nobody_depends_on_is_swept() {
    let t = 60_000;
    // A quiet viewer of a plain live view: swept.
    assert!(is_idle_view(true, false, false, false, 0, t, 30_000));
    // Still beating (or exactly at the timeout): kept.
    assert!(!is_idle_view(true, false, false, false, 40_000, t, 30_000));
    assert!(!is_idle_view(true, false, false, false, 30_000, t, 30_000));
    // A capture is not a view: a DVR row, an OTA capture's tuner session
    // and a record-while-listening rider all outlive their viewer.
    assert!(!is_idle_view(true, true, false, false, 0, t, 30_000));
    assert!(!is_idle_view(true, false, true, false, 0, t, 30_000));
    assert!(!is_idle_view(true, false, false, true, 0, t, 30_000));
    // A kind the janitor does not know (an indexed capture) is never a view.
    assert!(!is_idle_view(false, false, false, false, 0, t, 30_000));
}

#[test]
fn a_freed_view_is_reported_newest_first_and_the_log_stays_bounded() {
    // The report is what answers "what did it take down?" after the
    // session is gone from `sessions`, so the newest entry must be first
    // and a kiosk that frees views all week must not grow it.
    note_freed_view("radio-ts", "First", "SomaFM");
    note_freed_view("live", "Second", "KPNX");
    let views = recent_freed_views();
    assert_eq!(views[0].title, "Second");
    assert_eq!(views[0].kind, "live");
    assert_eq!(views[1].title, "First");
    assert!(views[0].at_ms >= views[1].at_ms);

    for i in 0..(FREED_VIEW_LOG_MAX + 5) {
        note_freed_view("radio-live", &format!("Later {i}"), "KUPD");
    }
    let views = recent_freed_views();
    assert_eq!(views.len(), FREED_VIEW_LOG_MAX);
    assert_eq!(views[0].title, format!("Later {}", FREED_VIEW_LOG_MAX + 4));
    // The oldest entries (including the two above) were dropped, not the
    // newest — a bounded log must forget from the front.
    assert!(views.iter().all(|v| v.title != "First"));
}

/// The file's own reader is what the MCP child answers from, and the `[]`
/// a clear leaves behind reads as "nothing was stopped", never as a broken
/// record.
#[test]
fn the_freed_view_file_reads_back_and_a_clear_empties_it() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-freed-clear-{}-{}",
        std::process::id(),
        now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = freed_views_path(&dir);
    assert!(read_freed_views_file(&dir).is_empty(), "no file is empty");

    let mut log: VecDeque<FreedView> = VecDeque::new();
    log.push_front(FreedView {
        at_ms: 1_793_400_000_000,
        kind: "radio-ts".into(),
        title: "Freed View Probe".into(),
        channel: "TS".into(),
    });
    write_freed_views(&path, &log);
    let read = read_freed_views_file(&dir);
    assert_eq!(read.len(), 1);
    assert_eq!(read[0].title, "Freed View Probe");

    // What `clear_freed_views` writes (it empties the deque and writes the
    // same file): an empty array, which reads as no views at all.
    write_freed_views(&path, &VecDeque::new());
    assert!(read_freed_views_file(&dir).is_empty());
    assert!(std::fs::read_to_string(&path).unwrap().contains("[]"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_freed_view_log_survives_a_restart() {
    // A kiosk reload frees the view and then restarts the shell, so the
    // report has to outlive the process that wrote it. The file is the
    // same shape as the in-memory log (newest first), and a corrupt one
    // is an empty log rather than a startup failure.
    let dir = std::env::temp_dir().join(format!("thedorey-freed-views-{}", now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = freed_views_path(&dir);
    let mut log: VecDeque<FreedView> = VecDeque::new();
    log.push_back(FreedView {
        at_ms: 2,
        kind: "live".into(),
        title: "Newer".into(),
        channel: "CBS 5".into(),
    });
    log.push_back(FreedView {
        at_ms: 1,
        kind: "radio-ts".into(),
        title: "Older".into(),
        channel: "SomaFM".into(),
    });
    write_freed_views(&path, &log);

    let read = read_freed_views(&path);
    assert_eq!(read.len(), 2);
    assert_eq!(read[0].title, "Newer", "newest first, on disk too");
    assert_eq!(read[1].title, "Older");
    assert_eq!(read[0].kind, "live");

    std::fs::write(&path, b"not json").unwrap();
    assert!(read_freed_views(&path).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn only_our_own_scratch_dir_names_yield_a_session_id() {
    assert_eq!(
        session_id_from_dir_name("live-media-1793651745173-6").as_deref(),
        Some("media-1793651745173-6")
    );
    assert_eq!(
        session_id_from_dir_name("radio-ts-media-1793650879869-6").as_deref(),
        Some("media-1793650879869-6")
    );
    assert_eq!(
        session_id_from_dir_name("radio-live-media-1-2").as_deref(),
        Some("media-1-2")
    );
    // A viewer's own folder that merely looks similar is not ours.
    assert_eq!(session_id_from_dir_name("live-media-notes"), None);
    assert_eq!(session_id_from_dir_name("live-media-1793-6-extra"), None);
    assert_eq!(session_id_from_dir_name("Bull"), None);
    assert_eq!(session_id_from_dir_name("radio-stt-media--6"), None);
}

#[test]
fn a_leftover_session_dir_is_swept_but_a_live_or_fresh_one_is_not() {
    let root = std::env::temp_dir().join(format!(
        "thedorey-sweep-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    for name in [
        "live-media-1793651745173-6",   // leftover, old: removed
        "radio-ts-media-1793651745173-7", // live right now: kept
        "radio-stt-media-1793651745173-8", // fresh (being written): kept
        "Bull__ION_TV_1793651745173.mp4", // a capture file, not a dir
    ] {
        let path = root.join(name);
        std::fs::create_dir_all(&path).expect("dir");
    }
    // A leftover capture FILE and a folder that is not a session scratch.
    let _ = std::fs::write(root.join("Bull__ION_TV_1793651745173.mp4"), b"x");
    std::fs::create_dir_all(root.join("Blue Bloods")).expect("show folder");
    // The leftover and the live session both hold a SEGMENT from an hour
    // ago (that is what the age check reads); the third one is empty, so
    // its dir mtime is now — exactly the shape of a session still being
    // written to.
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3_600);
    for name in ["live-media-1793651745173-6", "radio-ts-media-1793651745173-7"] {
        let seg = root.join(name).join("seg001.ts");
        std::fs::write(&seg, b"ts").expect("segment");
        set_mtime(&seg, old);
    }
    let live: std::collections::HashSet<String> =
        ["media-1793651745173-7".to_string()].into_iter().collect();
    let removed = sweep_session_dirs_at(
        &root,
        &live,
        std::time::Duration::from_secs(600),
        std::time::SystemTime::now(),
    );
    assert_eq!(removed, vec!["live-media-1793651745173-6".to_string()]);
    assert!(!root.join("live-media-1793651745173-6").exists());
    assert!(root.join("radio-ts-media-1793651745173-7").exists(), "live session kept");
    assert!(root.join("radio-stt-media-1793651745173-8").exists(), "fresh write kept");
    assert!(root.join("Blue Bloods").exists(), "not ours");
    assert!(root.join("Bull__ION_TV_1793651745173.mp4").exists(), "a capture");
    let _ = std::fs::remove_dir_all(&root);
}

/// Backdate a file's mtime (the sweep's age check reads it).
fn set_mtime(path: &Path, when: std::time::SystemTime) {
    let _ = std::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|f| f.set_modified(when));
}
