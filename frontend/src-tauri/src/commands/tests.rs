/// A page a person (or a model) names, folded onto the route the app
/// actually declares — and an unknown word refused rather than guessed at.
#[test]
fn a_route_is_what_the_app_declares() {
    assert_eq!(super::canonical_route("IPTV"), Some("/iptv"));
    assert_eq!(super::canonical_route("/iptv/"), Some("/iptv"));
    assert_eq!(
        super::canonical_route("my recordings"),
        Some("/iptv/recordings")
    );
    assert_eq!(
        super::canonical_route("https://box:8780/youtube?x=1"),
        Some("/youtube")
    );
    assert_eq!(super::canonical_route("home"), Some("/"));
    assert_eq!(super::canonical_route("nowhere at all"), None);
    assert_eq!(super::canonical_route("  "), None);
}

#[test]
fn a_playback_action_folds_onto_the_one_the_player_obeys() {
    assert_eq!(super::canonical_playback_action("PLAY"), Some("resume"));
    assert_eq!(super::canonical_playback_action(" pause "), Some("pause"));
    assert_eq!(super::canonical_playback_action("unmute"), Some("unmute"));
    assert_eq!(
        super::canonical_playback_action("volume up"),
        Some("volume_up")
    );
    assert_eq!(super::canonical_playback_action("skip"), None);
}

#[test]
fn a_split_text_model_pin_set_collapses_to_the_one_choice_about_offers() {
    use std::collections::BTreeMap;
    let pins = |pairs: &[(&str, &str)]| {
        pairs
            .iter()
            .map(|(task, model)| (task.to_string(), model.to_string()))
            .collect::<BTreeMap<String, String>>()
    };

    // The same model on all four IS the one choice: kept, with nothing
    // else touched.
    let agreed = pins(&[
        ("live", "a"),
        ("analysis", "a"),
        ("chapters", "a"),
        ("tools", "a"),
        ("vision", "v"),
    ]);
    let (kept, dropped) = super::collapse_text_pins(&agreed);
    assert_eq!(dropped, 0);
    assert_eq!(kept, agreed);

    // A split, or a pin covering only some of the jobs, is not a choice
    // the panel can show: all four follow the app-wide model again.
    let split = pins(&[("analysis", "a"), ("chapters", "b"), ("vision", "v")]);
    let (collapsed, dropped) = super::collapse_text_pins(&split);
    assert_eq!(dropped, 2);
    assert_eq!(collapsed.get("vision").map(String::as_str), Some("v"));
    assert_eq!(collapsed.get("analysis"), None);
    assert_eq!(collapsed.get("chapters"), None);

    // One job pinned alone is still a split (the other three would use
    // another model).
    let single = pins(&[("tools", "a")]);
    assert_eq!(super::collapse_text_pins(&single).1, 1);

    // Nothing pinned at all is a no-op.
    assert_eq!(super::collapse_text_pins(&BTreeMap::new()).1, 0);
}

use super::{
    ai_meta_sidecar, asset_encode, asset_playback_url, asset_url_shape, embed_with_cache,
    extract_thumb_frames, parse_app_window_url, parse_external_link, parse_vtt_cues,
    is_remote_action, poster_sweep_candidate, pref_flag, radio_scan_status_json, rank_similar,
    read_ai_meta, recording_path, resolve_capture_in, semantic_search_in, similar_text,
    similarity_in, split_transcript_cue, thumb_path_for, transcript_chunks, tuner_setup,
    write_ai_meta,
};

/// A cleared switch is ABSENT, not off. The shell wrote `""` for "automatic"
/// once and read it back as a deliberate NO: About showed the Live TV
/// transcode off while the box was transcoding to H.264, and the startup
/// restore pinned it off for the next launch (bench 2026-11-14, 0.2.617).
#[test]
fn a_cleared_switch_is_not_an_off_one() {
    assert_eq!(pref_flag(None), None);
    assert_eq!(pref_flag(Some(String::new())), None);
    assert_eq!(pref_flag(Some("  ".into())), None);
    assert_eq!(pref_flag(Some("1".into())), Some(true));
    assert_eq!(pref_flag(Some("on".into())), Some(true));
    assert_eq!(pref_flag(Some("0".into())), Some(false));
    // Anything else somebody wrote is an explicit off, never silence.
    assert_eq!(pref_flag(Some("maybe".into())), Some(false));
}

/// `play_recording_on_screen` presses a button in the library; it must not
/// become "open any path on this host", so the folder is the fence — and a
/// `..` (or a symlink) that resolves outside is refused, not normalised.
#[test]
fn a_play_request_cannot_leave_the_recordings_folder() {
    let dir = std::env::temp_dir().join(format!("thedorey-play-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("Bull")).unwrap();
    let capture = dir.join("Bull").join("Bull_ep1.mp4");
    std::fs::write(&capture, b"x").unwrap();
    let outside = std::env::temp_dir()
        .join(format!("thedorey-play-outside-{}.mp4", std::process::id()));
    std::fs::write(&outside, b"x").unwrap();

    // A capture the library holds, by its absolute path (what the shell
    // and the web layer both carry).
    assert_eq!(
        resolve_capture_in(&dir, capture.to_str().unwrap()).unwrap(),
        capture.canonicalize().unwrap()
    );

    // A `..` out of the folder, and a file that does not exist.
    let escape = dir.join("..").join(outside.file_name().unwrap());
    let err = resolve_capture_in(&dir, escape.to_str().unwrap()).unwrap_err();
    assert!(err.contains("outside the recordings folder"), "{err}");
    assert!(resolve_capture_in(&dir, dir.join("nope.mp4").to_str().unwrap()).is_err());
    assert!(resolve_capture_in(&dir, "   ").is_err());

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&outside);
}

/// A LAN client may press buttons, never type. The allowlist is the whole
/// guard on `remote_key`, so pin both sides of it: every action the phone
/// page offers, and a refusal for everything a keyboard could send.
#[test]
fn the_phone_remote_only_presses_buttons_a_remote_has() {
    for action in [
        "up", "down", "left", "right", "enter", "back", "home", "play_pause", "stop",
        "captions", "guide", "mute", "volume_up", "volume_down",
    ] {
        assert!(is_remote_action(action), "{action} is a remote button");
    }
    // Anything that would let a LAN client type into the app.
    for action in ["a", "F2", "ArrowUp", "Escape", "toString", ""] {
        assert!(!is_remote_action(action), "{action} must be refused");
    }
}

/// The radio scan poll payload is the UI's progress source (seconds of the
/// sweep budget while sweeping, candidate count while naming, plus the
/// zero-carrier notice). Pin every key the TS interface reads.
#[test]
fn radio_scan_status_wire_keys_match_the_ui() {
    let job = crate::radio_ota::RadioScanJob {
        phase: "sweeping".into(),
        current_khz: 0,
        done: 12,
        total: 90,
        found: 2,
        reaped: 1,
        notice: Some("Scan stopped — nothing was saved.".into()),
        error: None,
    };
    let json = radio_scan_status_json(Some(job)).expect("a job yields a payload");
    for key in [
        "phase",
        "currentKhz",
        "total",
        "done",
        "found",
        "reaped",
        "notice",
        "error",
    ] {
        assert!(json.get(key).is_some(), "missing wire key '{key}': {json}");
    }
    assert!(
        json.get("current_khz").is_none(),
        "no snake_case at the wire: {json}"
    );
    assert!(radio_scan_status_json(None).is_none(), "no job, no payload");
}

#[test]
fn tuner_setup_lists_the_inventory_consistently() {
    let rows = tuner_setup();
    let names: Vec<&str> = rows.iter().map(|r| r.tool.as_str()).collect();
    assert_eq!(
        names,
        ["tsp", "rtl_test", "rtl_fm", "rtl_power", "nrsc5", "redsea"]
    );
    for row in &rows {
        assert_eq!(
            row.found,
            crate::win_tuner::resolve_tool(&row.tool).is_some(),
            "{} must self-match the tool probe",
            row.tool
        );
    }
}

#[test]
fn asset_url_matches_the_platform_scheme() {
    // The whole point: WebView2 cannot fetch `asset://` at all, so the
    // Windows shape must be the http asset host (wry's twin handler),
    // while the other webviews keep the custom scheme. A path with both
    // a drive colon and backslashes must stay fully encoded either way.
    let encoded = asset_encode(r"C:\Users\derek\Music\live\live.m3u8");
    assert_eq!(encoded, "C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8");
    assert_eq!(
        asset_url_shape(true, &encoded),
        "http://asset.localhost/C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8"
    );
    assert_eq!(
        asset_url_shape(false, &encoded),
        "asset://localhost/C%3A%5CUsers%5Cderek%5CMusic%5Clive%5Clive.m3u8"
    );
    // The live shape follows the host's own webview.
    let live = asset_playback_url(std::path::Path::new("/tmp/live/live.m3u8"));
    if cfg!(windows) {
        assert!(live.starts_with("http://asset.localhost/"), "{live}");
    } else {
        assert!(live.starts_with("asset://localhost/"), "{live}");
    }
}

#[test]
fn app_window_accepts_allow_listed_https() {
    assert_eq!(
        parse_app_window_url("https://www.netflix.com").unwrap(),
        "https://www.netflix.com/"
    );
    assert!(parse_app_window_url("https://pluto.tv/tv").is_ok());
    assert!(parse_app_window_url("https://www.peacocktv.com/").is_ok());
    assert!(parse_app_window_url("https://watch.paramountplus.com/show").is_ok());
    assert!(parse_app_window_url("https://www.hulu.com/").is_ok());
    assert!(parse_app_window_url("https://www.disneyplus.com/").is_ok());
    assert!(parse_app_window_url("https://www.primevideo.com/").is_ok());
    assert!(parse_app_window_url("https://www.max.com/").is_ok());
    assert!(parse_app_window_url("https://tv.apple.com/").is_ok());
}

#[test]
fn a_remote_drives_an_open_browser_window_and_home_closes_it() {
    assert_eq!(super::in_app_browser_action("up"), Some("scroll-up"));
    assert_eq!(super::in_app_browser_action("back"), Some("back-or-close"));
    assert_eq!(super::in_app_browser_action("home"), Some("close"));
    assert_eq!(super::in_app_browser_action("captions"), None);
}

#[test]
fn app_window_rejects_non_https() {
    assert!(parse_app_window_url("http://www.netflix.com").is_err());
    assert!(parse_app_window_url("file:///etc/passwd").is_err());
}

#[test]
fn app_window_rejects_non_allow_listed_hosts() {
    // exact host not on the list
    assert!(parse_app_window_url("https://www.youtube.com/").is_err());
    // lookalikes: prefix and suffix tricks
    assert!(parse_app_window_url("https://evil-netflix.com/").is_err());
    assert!(parse_app_window_url("https://netflix.com.evil.io/").is_err());
    // subdomain OF an allowed host is fine
    assert!(parse_app_window_url("https://watch.pluto.tv/x").is_ok());
}

#[test]
fn app_window_rejects_garbage() {
    assert!(parse_app_window_url("not a url").is_err());
    assert!(parse_app_window_url("").is_err());
}

#[test]
fn external_links_accept_web_and_mail_schemes() {
    assert_eq!(
        parse_external_link("https://example.com/article?id=1").unwrap(),
        "https://example.com/article?id=1"
    );
    assert!(parse_external_link("http://127.0.0.1:8081/").is_ok());
    assert!(parse_external_link("  https://example.com/  ").is_ok());
    assert!(parse_external_link("mailto:news@example.com").is_ok());
}

#[test]
fn external_links_reject_non_web_schemes() {
    // Feed HTML is untrusted: never hand the OS a local file, inline data
    // or a script/custom scheme to execute.
    for bad in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "ms-settings:",
        "not a url",
        "",
    ] {
        assert!(parse_external_link(bad).is_err(), "{bad} must be refused");
    }
}

/// Playback captions come from the whisper sidecar: cue ids, settings and
/// styling must not leak into the words on screen.
#[test]
fn vtt_cues_carry_times_and_plain_text() {
    let vtt = "WEBVTT\n\nNOTE generated by whisper\n\n\
        1\n00:00:01.500 --> 00:00:04.000 align:start position:0%\n\
        <c>Hello</c> there &amp; welcome\n\n\
        00:01:02.250 --> 00:01:05.000\nSecond cue speaks\n";
    let cues = parse_vtt_cues(vtt);
    assert_eq!(cues.len(), 2, "{cues:?}");
    assert_eq!(cues[0].start_ms, 1500);
    assert_eq!(cues[0].end_ms, 4000);
    assert_eq!(cues[0].text, "Hello there & welcome");
    assert_eq!(cues[1].start_ms, 62_250);
    assert_eq!(cues[1].text, "Second cue speaks");
    assert!(parse_vtt_cues("WEBVTT\n").is_empty());
}

/// Whisper cues group into fixed-size chunks; each chunk carries the cue
/// of its first line so a semantic hit points at a playable moment.
#[test]
fn transcript_chunks_keep_the_first_cue_time() {
    let lines: Vec<String> = (0..8)
        .map(|i| format!("[00:{:02}:00.000] line {i}", i))
        .collect();
    let chunks = transcript_chunks(&lines.join("\n\n")); // blank lines ignored
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0].0, "00:00:00.000");
    assert_eq!(chunks[0].1, "line 0 line 1 line 2 line 3 line 4 line 5");
    assert_eq!(chunks[1].0, "00:06:00.000");
    assert_eq!(split_transcript_cue("[01:02] hi").0, "01:02");
    assert_eq!(split_transcript_cue("no cue").1, "no cue");
    assert!(transcript_chunks("  \n \n").is_empty());
}

/// Ranking is by the injected embedder, not by keywords: the query
/// "highway slowdowns" must find the traffic capture, while the weather
/// capture (zero similarity) is filtered rather than shown at score 0.
#[test]
fn semantic_search_ranks_by_embedding_and_survives_bad_input() {
    let dir = std::env::temp_dir().join(format!("thedorey-sem-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let write = |stem: &str, body: &str| {
        std::fs::write(dir.join(format!("{stem}.txt")), body).unwrap();
        std::fs::write(dir.join(format!("{stem}.mp4")), b"").unwrap();
    };
    write(
        "A_weather",
        "[00:00:05.000] Sunny and warm all week.\n[00:00:20.000] Highs near ninety.",
    );
    write(
        "B_traffic",
        "[00:01:00.000] Traffic is heavy on Interstate 10.\n[00:01:20.000] Expect delays.",
    );
    write(
        "C_orphan",
        "[00:00:01.000] orphan transcript with no capture",
    );
    std::fs::remove_file(dir.join("C_orphan.mp4")).unwrap();

    let fake = |texts: &[String]| {
        Ok(texts
            .iter()
            .map(|t| {
                let t = t.to_lowercase();
                if t.contains("traffic") || t.contains("highway") || t.contains("interstate") {
                    vec![0.0, 1.0]
                } else if t.contains("sunny") || t.contains("weather") {
                    vec![1.0, 0.0]
                } else {
                    vec![0.5, 0.5]
                }
            })
            .collect())
    };
    let hits = semantic_search_in(&dir, "highway slowdowns", fake, 10).unwrap();
    assert_eq!(
        hits.len(),
        1,
        "weather must score below the floor: {hits:?}"
    );
    assert_eq!(hits[0].file_name, "B_traffic.mp4");
    assert_eq!(hits[0].ts, "00:01:00.000");
    assert!(hits[0].text.contains("Interstate 10"));
    assert!(hits[0].score > 0.99);
    assert!(hits[0].file_path.ends_with("B_traffic.mp4"));

    // Empty query never calls the model; a broken embedder is surfaced.
    let never = |_: &[String]| -> Result<Vec<Vec<f32>>, String> {
        panic!("empty query must not embed")
    };
    assert!(semantic_search_in(&dir, "   ", never, 10)
        .unwrap()
        .is_empty());
    let broken = |_: &[String]| Err("model not pulled".to_string());
    let err = semantic_search_in(&dir, "traffic", broken, 10).unwrap_err();
    assert!(err.contains("model not pulled"), "{err}");
    // Limit is clamped, not trusted.
    let hits = semantic_search_in(&dir, "traffic", fake, 0).unwrap();
    assert_eq!(hits.len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Two writers share `<capture>.ai.json` (the metadata prompt and the
/// automatic pipeline). A document that carries no summary must not erase
/// the one the library is already displaying — but a document that DOES
/// carry one (a deliberate re-run) wins.
#[test]
fn an_ai_document_rewrite_keeps_the_pipeline_summary() {
    let dir = std::env::temp_dir().join(format!("thedorey-ai-merge-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let media = dir.join("Show.mp4");
    std::fs::write(&media, b"x").unwrap();

    let mut pipeline = crate::ollama::RecordingAiMeta::default();
    pipeline.transcript_summary = Some("The council funded a library.".into());
    pipeline.analysis = Some("Topics:\n- library".into());
    write_ai_meta(&media, pipeline).unwrap();

    // A re-tag carries tags only: the summary and analysis survive.
    let mut retag = crate::ollama::RecordingAiMeta::default();
    retag.topics = vec!["library".into()];
    let saved = write_ai_meta(&media, retag).unwrap();
    assert_eq!(
        saved.transcript_summary.as_deref(),
        Some("The council funded a library.")
    );
    assert_eq!(saved.analysis.as_deref(), Some("Topics:\n- library"));
    assert_eq!(saved.topics, vec!["library".to_string()]);
    // ... and it is on disk, not just in the answer.
    let on_disk = read_ai_meta(&media).expect("sidecar");
    assert_eq!(on_disk.analysis.as_deref(), Some("Topics:\n- library"));

    let mut rerun = crate::ollama::RecordingAiMeta::default();
    rerun.transcript_summary = Some("A fresh summary.".into());
    assert_eq!(
        write_ai_meta(&media, rerun)
            .unwrap()
            .transcript_summary
            .as_deref(),
        Some("A fresh summary.")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Real Ollama: the metadata command writes `<capture>.ai.json`, the
/// loader reads it back, and a second call is served from the sidecar
/// (cached, no second model run).
///   cargo test --lib metadata_sidecar -- --ignored --test-threads=1
#[test]
#[ignore = "needs a local Ollama with a chat model"]
fn live_metadata_sidecar_roundtrip() {
    let dir = std::env::temp_dir().join(format!("thedorey-ai-sidecar-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let media = dir.join("Morning_Show_1792420980115.mp4");
    std::fs::write(&media, b"not really media").unwrap();
    let path = media.to_string_lossy().into_owned();
    let transcript = "[00:00:05.000] The council voted to fund the new library.\n\
[00:00:20.000] Traffic is heavy on Interstate 10.\n\
[00:00:35.000] This break is brought to you by Bob's Auto Parts.";

    let first = tauri::async_runtime::block_on(super::ollama_recording_metadata(
        path.clone(),
        Some(transcript.to_string()),
        None,
        Some(false),
    ))
    .expect("metadata command");
    assert!(!first.cached);
    assert!(!first.meta.is_empty());
    let sidecar = std::path::Path::new(&first.sidecar_path);
    assert!(
        sidecar.is_file(),
        "sidecar must be on disk: {}",
        first.sidecar_path
    );
    assert!(
        first.sidecar_path.ends_with(".mp4.ai.json"),
        "{}",
        first.sidecar_path
    );

    let loaded = tauri::async_runtime::block_on(super::recording_ai_meta_load(path.clone()))
        .expect("load command")
        .expect("sidecar parses");
    assert_eq!(loaded.summary, first.meta.summary);
    assert_eq!(loaded.topics, first.meta.topics);

    let second = tauri::async_runtime::block_on(super::ollama_recording_metadata(
        path,
        None,
        None,
        Some(false),
    ))
    .expect("cached metadata command");
    assert!(second.cached, "second call must reuse the sidecar");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Real ffmpeg + the installed vision model: sample frames from a
/// generated 10 s clip, let the model pick/caption one, and prove an
/// audio-only capture fails with an honest message instead of a blank
/// "thumbnail".
///   cargo test --lib thumbnail -- --ignored --test-threads=1
#[test]
#[ignore = "needs ffmpeg and a vision model in local Ollama"]
fn live_thumbnail_samples_a_real_video() {
    use base64::Engine as _;
    let dir = std::env::temp_dir().join(format!("thedorey-thumb-live-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let video = dir.join("sample.mp4");
    let made = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
        .arg("testsrc=size=320x240:rate=10:duration=10")
        .args(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
        .arg(&video)
        .status();
    let Ok(status) = made else {
        eprintln!("skipped: ffmpeg not available");
        return;
    };
    assert!(status.success(), "could not synthesize the test clip");

    let frames = extract_thumb_frames(&video, &dir).expect("frames from a video");
    assert_eq!(frames.len(), 5, "one frame per sample point: {frames:?}");
    for frame in &frames {
        assert!(
            frame.metadata().unwrap().len() > 1000,
            "{} is empty",
            frame.display()
        );
    }
    let payloads: Vec<String> = frames
        .iter()
        .map(|f| base64::engine::general_purpose::STANDARD.encode(std::fs::read(f).unwrap()))
        .collect();
    let choice = crate::ollama::choose_thumbnail_frame(&payloads, None)
        .expect("vision model must choose a frame");
    assert!(choice.index < frames.len());
    assert!(
        !choice.caption.trim().is_empty(),
        "caption must describe the frame"
    );

    // Audio-only: no video stream, so the action must explain itself.
    let audio = dir.join("audio.mp4");
    let made = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=3"])
        .args(["-c:a", "aac"])
        .arg(&audio)
        .status();
    if let Ok(status) = made {
        if status.success() {
            let err = extract_thumb_frames(&audio, &dir).unwrap_err();
            assert!(err.contains("audio-only"), "{err}");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A second search embeds only the texts it has not seen, and assembles
/// results in request order (chunk↔score alignment is the ranking).
#[test]
fn embedding_cache_reembeds_only_new_text() {
    use std::sync::Mutex;
    let batches: Mutex<Vec<Vec<String>>> = Mutex::new(Vec::new());
    let fake = |texts: &[String], _model: Option<&str>| {
        batches.lock().unwrap().push(texts.to_vec());
        Ok(texts
            .iter()
            .map(|t| vec![t.chars().count() as f32, 1.0])
            .collect())
    };
    let model = format!("test-embed-{}", std::process::id());
    let first =
        embed_with_cache(&["alpha".to_string(), "beta".to_string()], &model, fake).unwrap();
    assert_eq!(first.len(), 2);

    // beta is cached: only gamma goes to the model, and the returned
    // vectors stay in [beta, gamma] order.
    let second =
        embed_with_cache(&["beta".to_string(), "gamma".to_string()], &model, fake).unwrap();
    assert_eq!(second.len(), 2);
    assert_eq!(second[0], first[1]);
    assert_eq!(second[1], vec![5.0, 1.0]);
    let batches = batches.into_inner().unwrap();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[1], vec!["gamma".to_string()]);
}

/// "More like this" embeds the model's catalogue text (not the
/// filename), and an untagged capture still contributes its stem.
#[test]
fn similar_text_prefers_catalogue_over_filename() {
    let meta = crate::ollama::RecordingAiMeta {
        title: Some("Morning News".into()),
        summary: Some("Weather and a council vote.".into()),
        topics: vec!["traffic".into()],
        tags: vec!["local".into()],
        people: vec!["Ana Ruiz".into()],
        places: vec!["Phoenix".into()],
        organizations: vec!["City Council".into()],
        ..Default::default()
    };
    let text = similar_text(Some(&meta), "2026-10-18_07-00_KNXV.mp4");
    for needle in [
        "Morning News",
        "council vote",
        "traffic",
        "local",
        "Ana Ruiz",
        "Phoenix",
        "City Council",
    ] {
        assert!(text.contains(needle), "missing {needle}: {text}");
    }
    assert!(
        !text.contains("2026-10-18"),
        "filename must not leak in: {text}"
    );

    assert_eq!(similar_text(None, "Rock_Show-42"), "Rock Show 42");
    assert_eq!(
        similar_text(Some(&Default::default()), "Rock_Show"),
        "Rock Show"
    );
}

/// Ranking is score-descending, deterministic on ties, and truncates.
#[test]
fn similar_ranking_is_ordered_and_bounded() {
    assert_eq!(
        rank_similar(&[0.2, 0.9, 0.9, 0.5], 2),
        vec![(1, 0.9), (2, 0.9)]
    );
    assert_eq!(rank_similar(&[0.2, 0.9], 5), vec![(1, 0.9), (0, 0.2)]);
    assert!(rank_similar(&[], 3).is_empty());
}

/// End-to-end over a temp library: only sidecar'd siblings are ranked,
/// the target is excluded, and an injected embedder keeps it offline.
#[test]
fn similar_ranks_tagged_siblings_and_honours_limit() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-similar-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let write = |name: &str, meta: serde_json::Value| {
        std::fs::write(dir.join(name), b"x").unwrap();
        std::fs::write(dir.join(format!("{name}.ai.json")), meta.to_string()).unwrap();
    };
    write(
        "news-a.mp4",
        serde_json::json!({ "title": "Morning News", "topics": ["news", "traffic"] }),
    );
    write(
        "news-b.mp4",
        serde_json::json!({ "title": "Evening News", "topics": ["news", "weather"] }),
    );
    write(
        "music-c.mp4",
        serde_json::json!({ "title": "Late Night Jazz", "topics": ["music"] }),
    );
    // Untagged capture: no sidecar, so it cannot be compared.
    std::fs::write(dir.join("untagged-d.mp4"), b"x").unwrap();
    // Corrupt sidecar: reads as absent rather than ranking garbage.
    std::fs::write(dir.join("broken-e.mp4"), b"x").unwrap();
    std::fs::write(dir.join("broken-e.mp4.ai.json"), b"not json").unwrap();

    let embed = |texts: &[String]| {
        Ok(texts
            .iter()
            .map(|t| {
                let t = t.to_lowercase();
                if t.contains("news") {
                    vec![1.0, 0.0]
                } else if t.contains("music") || t.contains("jazz") {
                    vec![0.0, 1.0]
                } else {
                    vec![0.5, 0.5]
                }
            })
            .collect())
    };

    let target = dir.join("news-a.mp4");
    let hits = similarity_in(&dir, &target, 6, embed).unwrap();
    assert_eq!(hits.len(), 2, "untagged/corrupt/target excluded: {hits:?}");
    assert_eq!(hits[0].file_name, "news-b.mp4");
    assert!(
        hits[0].score > 0.99,
        "same topic must win: {}",
        hits[0].score
    );
    assert_eq!(hits[1].file_name, "music-c.mp4");
    assert!(
        hits[1].score < 0.01,
        "unrelated must score ~0: {}",
        hits[1].score
    );

    let limited = similarity_in(&dir, &target, 1, embed).unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].file_name, "news-b.mp4");

    let _ = std::fs::remove_dir_all(&dir);
}

/// Sidecars sit next to the capture and paths are absolute-only, the
/// same guard the transcript reader uses (no relative or `..` input).
#[test]
fn ai_sidecars_are_adjacent_and_paths_are_guarded() {
    let media = std::env::temp_dir().join("Show_123.mp4");
    assert!(ai_meta_sidecar(&media)
        .to_string_lossy()
        .ends_with("Show_123.mp4.ai.json"));
    assert!(thumb_path_for(&media)
        .to_string_lossy()
        .ends_with("Show_123.thumb.jpg"));

    assert!(recording_path("   ").is_err());
    assert!(recording_path("relative/Show.mp4").is_err());
    assert!(recording_path("C:\\rec\\..\\Windows\\x.mp4").is_err());
    let absolute = media.to_string_lossy().into_owned();
    assert_eq!(recording_path(&absolute).unwrap(), media);
}

/// The sweeper's rule: only a finished VIDEO capture that has neither a
/// frame nor an AI thumbnail is worth an ffmpeg seek.
#[test]
fn only_video_captures_without_any_image_get_a_poster_frame() {
    fn row(path: &str, kind: &str, status: Option<&str>) -> crate::store::LibraryRecording {
        crate::store::LibraryRecording {
            file_path: path.into(),
            kind: kind.into(),
            title: Some("Movie Night".into()),
            channel: Some("WXYZ".into()),
            started_at: "2026-10-01T12:00:00Z".into(),
            duration_seconds: Some(1800),
            size_bytes: Some(1000),
            container: Some("mkv".into()),
            status: status.map(str::to_string),
            error: None,
            genre: None,
        }
    }

    let dir =
        std::env::temp_dir().join(format!("thedorey-poster-sweep-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let media = dir.join("Show.mkv");
    std::fs::write(&media, b"fake").unwrap();
    let path = media.to_string_lossy().to_string();

    assert!(poster_sweep_candidate(&row(&path, "tv", Some("completed"))));
    // An existing frame (or the AI's chosen thumbnail) is the answer.
    std::fs::write(dir.join("Show.poster.jpg"), b"jpg").unwrap();
    assert!(!poster_sweep_candidate(&row(
        &path,
        "tv",
        Some("completed")
    )));
    std::fs::remove_file(dir.join("Show.poster.jpg")).unwrap();
    std::fs::write(dir.join("Show.thumb.jpg"), b"jpg").unwrap();
    assert!(!poster_sweep_candidate(&row(
        &path,
        "tv",
        Some("completed")
    )));
    std::fs::remove_file(dir.join("Show.thumb.jpg")).unwrap();

    // Audio has no frame, a failed capture has nothing to show, and a
    // path that is gone must not even be probed.
    assert!(!poster_sweep_candidate(&row(
        &path,
        "radio-ts",
        Some("completed")
    )));
    assert!(!poster_sweep_candidate(&row(&path, "tv", Some("failed"))));
    assert!(!poster_sweep_candidate(&row(
        &dir.join("gone.mkv").to_string_lossy(),
        "tv",
        Some("completed"),
    )));
    let _ = std::fs::remove_dir_all(&dir);
}
