use super::*;

/// Weak signal and network weather are retried while the airing runs.
#[test]
fn transient_start_failures_are_retried_inside_the_window() {
    let hour = 3_600_000;
    assert!(retry_delay(
        "tuner produced no playable data for KTVW (rf 33, program 11) — the antenna signal may be weak",
        hour,
        1
    )
    .is_some());
    assert!(retry_delay("adapter1: no lock on 545000000 Hz within 3000 ms", hour, 1).is_some());
    assert!(retry_delay("Server returned 503 Service Unavailable", hour, 1).is_some());
    assert!(retry_delay("Connection reset by peer (os error 104)", hour, 1).is_some());
    assert!(retry_delay("HTTP request timed out after 30s", hour, 1).is_some());
}

/// A wrong mapping or an exhausted tuner count is an answer, not weather.
#[test]
fn permanent_start_failures_are_not_retried() {
    let hour = 3_600_000;
    assert!(retry_delay("all 2 tuner(s) are in use (Show A)", hour, 1).is_none());
    assert!(retry_delay(
        "rf 33 carries no program 11 (stale mapping after a channel repack?)",
        hour,
        1
    )
    .is_none());
    assert!(retry_delay(
        "failed to start ffmpeg HLS remux: No such file or directory",
        hour,
        1
    )
    .is_none());
}

/// The policy is bounded on BOTH axes: attempts and remaining airing.
#[test]
fn retries_stop_at_the_attempt_cap_and_near_the_window_end() {
    assert!(retry_delay("no lock", 3_600_000, DVR_RETRY_MAX_ATTEMPTS).is_none());
    assert!(retry_delay("no lock", 3_600_000, DVR_RETRY_MAX_ATTEMPTS - 1).is_some());
    assert!(retry_delay("no lock", 30_000, 1).is_none());
    // Exactly the guard: enough left for the backoff plus a usable slice.
    assert!(
        retry_delay("no lock", DVR_RETRY_MIN_WINDOW_MS + DVR_RETRY_BACKOFF_MS, 1).is_some()
    );
    assert!(retry_delay(
        "no lock",
        DVR_RETRY_MIN_WINDOW_MS + DVR_RETRY_BACKOFF_MS - 1,
        1
    )
    .is_none());
}

/// A capture that dies with most of its airing still ahead is CONTINUED,
/// not finalized as a stub — the case the start-retry loop cannot cover
/// A stall death is the provider's, so the continuation WAITS: restarting
/// into the same frozen slot spends an airing's continuations in minutes
/// (bench 2026-11-03, Duck Dynasty — 4 parts, 15 of 26 minutes recorded).
#[test]
fn a_stalled_airing_waits_before_continuing_and_a_dead_feed_does_not() {
    let now = 1_800_000_000_000i64;
    // The reaper just killed it: the whole backoff is still ahead.
    assert_eq!(stall_backoff_ms(Some(now), now), DVR_STALL_BACKOFF_MS);
    assert_eq!(stall_backoff_ms(Some(now - 60_000), now), DVR_STALL_BACKOFF_MS - 60_000);
    // Already waited (a slow exit path): no further delay.
    assert_eq!(stall_backoff_ms(Some(now - DVR_STALL_BACKOFF_MS), now), 0);
    assert_eq!(stall_backoff_ms(Some(now - 10 * 60_000), now), 0);
    // A death nobody noted (a dropped feed, a CDN reset) continues at once.
    assert_eq!(stall_backoff_ms(None, now), 0);
}

/// (the tuner locked, data flowed, then the feed went away).
#[test]
fn a_capture_that_dies_mid_airing_is_continued_for_the_rest() {
    let hour = 3_600_000;
    let start = 1_000_000_000_000;
    // 10 min into a 2 h airing, a playable file on disk → continue.
    assert!(dvr_should_continue(
        start,
        start + 2 * hour,
        start + 10 * 60_000,
        40_000_000,
        0
    ));
    // The same death on the FIRST segment of a continuation → continue.
    assert!(dvr_should_continue(
        start,
        start + 2 * hour,
        start + 10 * 60_000,
        40_000_000,
        1
    ));
}

/// …but only while it is worth it and only a bounded number of times.
#[test]
fn continuation_stops_on_a_short_window_a_cap_and_an_empty_capture() {
    let hour = 3_600_000;
    let start = 1_000_000_000_000;
    // Nothing usable to continue from (the engine's start-failure path).
    assert!(!dvr_should_continue(
        start,
        start + 2 * hour,
        start + 60_000,
        0,
        0
    ));
    // The airing is effectively over.
    assert!(!dvr_should_continue(
        start,
        start + 2 * hour,
        start + 2 * hour - 30_000,
        40_000_000,
        0
    ));
    // Third death on one airing: a dead feed, not weather.
    assert!(!dvr_should_continue(
        start,
        start + 2 * hour,
        start + 60_000,
        40_000_000,
        DVR_RESUME_MAX_PARTS
    ));
    // Legacy rows carry no window start — nothing to judge against.
    assert!(!dvr_should_continue(
        0,
        start + 2 * hour,
        start + 60_000,
        40_000_000,
        0
    ));
}

/// Joining two captured segments must produce ONE playable file: the
/// recovery's second part is a recording detail, not a library entry.
/// Runs ffmpeg for real (a few hundred KB of generated video).
#[test]
fn join_continuation_produces_one_playable_file() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-join-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let make = |name: &str, secs: u32| {
        let path = dir.join(name);
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=160x120:rate=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100",
            ])
            .args([
                "-t",
                &secs.to_string(),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
            ])
            .args(["-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
            .arg(&path)
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            return None;
        }
        Some(path)
    };
    let Some(first) = make("Show_Channel_1.mp4", 2) else {
        eprintln!("ffmpeg unavailable — skipping the join check");
        return;
    };
    let second = make("Show_Channel_2.mp4", 2).expect("second segment");
    let before = std::fs::metadata(&first).map(|m| m.len()).unwrap_or(0);
    let size = join_identical_streams(&[first.clone(), second.clone()]).expect("join succeeds");
    // The original path now holds the joined file, longer than one part.
    assert_eq!(size, std::fs::metadata(&first).unwrap().len());
    assert!(
        size > before,
        "joined file {size} should exceed one part {before}"
    );
    // The join leaves the continuation alone: deleting it is the
    // watcher's job, and only after the join succeeded.
    assert!(second.exists());
    // Both segments' video is in the joined file (~4 s of 2 s parts).
    let secs = probe_duration_secs(&first);
    assert!(secs >= 3, "joined duration was {secs}s");
    // The temp artefacts are gone.
    let leftovers = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.ends_with(".joined.mp4") || n.ends_with(".concat.txt")
        })
        .count();
    assert_eq!(leftovers, 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// One airing has one writer: the family of a capture's file name is what
/// the duplicate-writer reaper matches on, and it must not be so broad
/// that a different show, or the app itself, fits it.
#[test]
fn only_an_untracked_ffmpeg_writing_this_capture_family_is_a_duplicate() {
    let family = capture_family(Path::new(
        "/rec/Man_Down__Cinemax_Hits_1793209680010.mp4",
    ))
    .expect("a stamped capture has a family");
    assert_eq!(family, "Man_Down__Cinemax_Hits");
    assert!(capture_family(Path::new("/rec/hand_renamed.mp4")).is_none());

    let args: Vec<String> = [
        "ffmpeg",
        "-i",
        "/rec/live-media-1/live.m3u8",
        "-c",
        "copy",
        "/rec/Man_Down__Cinemax_Hits_1793209680010.mp4",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    assert!(is_duplicate_capture_writer("ffmpeg", &args, &family));
    // The app's own process, and a capture of ANOTHER show, are not it.
    assert!(!is_duplicate_capture_writer("/usr/bin/thedorey", &args, &family));
    assert!(!is_duplicate_capture_writer(
        "ffmpeg",
        &args,
        "Joker__Cinemax"
    ));
    // A live VIEW of the same channel writes a `live-media-…` playlist,
    // never the capture family, so watching while recording is safe.
    let view: Vec<String> = ["ffmpeg", "-f", "mpegts", "pipe:1", "/rec/live-media-1/live.m3u8"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert!(!is_duplicate_capture_writer("ffmpeg", &view, &family));
}

/// A part that starts inside the span its predecessor already covers is
/// an overlap, not more of the film: the join trims it (and drops a part
/// that is wholly contained). Bench 2026-10-28 — one 91-minute airing
/// joined into 237 minutes because every continuation overlapped the
/// capture it was continuing.
#[test]
fn overlapping_parts_are_joined_without_repeating_the_airing() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-overlap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let make = |name: &str, secs: u32| -> Option<PathBuf> {
        let path = dir.join(name);
        let status = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10"])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"])
            .args(["-t", &secs.to_string(), "-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .args(["-c:a", "aac", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
            .arg(&path)
            .status();
        matches!(status, Ok(s) if s.success()).then_some(path)
    };
    let start = 1_793_209_680_000_i64;
    let Some(first) = make(&format!("Show__Chan_{start}.mp4"), 4) else {
        eprintln!("ffmpeg unavailable — skipping the overlap join check");
        return;
    };
    // Two seconds into the first part (2 s of it are a repeat), a part
    // wholly inside the covered span, then one after it: 4 + 2 + 4 s.
    let overlapping = make(&format!("Show__Chan_{}.mp4", start + 2_000), 4).expect("overlap");
    let contained = make(&format!("Show__Chan_{}.mp4", start + 1_000), 2).expect("contained");
    let later = make(&format!("Show__Chan_{}.mp4", start + 6_000), 4).expect("later part");
    join_identical_streams(&[first.clone(), overlapping, contained, later])
        .expect("join succeeds");
    let secs = probe_duration_secs(&first);
    assert!(
        (9..=11).contains(&secs),
        "the overlap is spliced once (~10 s), not three times — got {secs}s"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

fn scheduled_row(id: &str, start: i64, end: i64) -> crate::store::DvrSchedule {
    crate::store::DvrSchedule {
        id: id.into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: "Show".into(),
        episode_title: None,
        description: None,
        channel_name: "Chan".into(),
        stream_url: "http://example.invalid/x.m3u8".into(),
        start_time_ms: start,
        end_time_ms: end,
        created_at_ms: start,
        status: "recording".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    }
}

/// One airing that kept dying — nine restarts on the bench wrote nine
/// capture files — must end up as ONE recording: the join walks every part
/// the row remembers, not just the last continuation, and the extra parts
/// (media and sidecars) stop being recordings.
#[test]
fn an_airing_joined_from_many_parts_is_one_recording() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-parts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = std::sync::Arc::new(Store::open(&dir.join("parts.db")).unwrap());
    let start = 1_793_209_680_000_i64;
    let id = "st:1:1793209680000";
    assert!(store.dvr_schedule(&scheduled_row(id, start, start + 600_000)).unwrap());
    let make = |stamp: i64| -> Option<PathBuf> {
        let path = dir.join(format!("Show__Chan_{stamp}.mp4"));
        let status = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y"])
            .args(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10"])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"])
            .args(["-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"])
            .args(["-movflags", "+frag_keyframe+empty_moov+default_base_moof"])
            .arg(&path)
            .status();
        matches!(status, Ok(s) if s.success()).then_some(path)
    };
    let Some(first) = make(start + 1_000) else {
        eprintln!("ffmpeg unavailable — skipping the parts join check");
        return;
    };
    let second = make(start + 300_000).expect("second part");
    let third = make(start + 480_000).expect("third part");
    // Each capture noted its own file as it started, in order.
    for part in [&first, &second, &third] {
        store
            .dvr_note_capture_started(id, &part.to_string_lossy())
            .unwrap();
    }
    // Every part indexed its own sidecars; the joined file keeps the
    // first part's and the extras' go with them.
    for part in [&first, &second, &third] {
        std::fs::write(part.with_extension("txt"), b"transcript").unwrap();
    }
    let joined = finish_airing_parts(&store, id).expect("the parts join");
    assert_eq!(joined.parts, 3);
    assert_eq!(Path::new(&joined.path), first.as_path());
    assert!(first.exists(), "the first part IS the joined recording");
    assert!(!second.exists(), "the second part is not a recording");
    assert!(!third.exists(), "the third part is not a recording");
    assert!(
        !second.with_extension("txt").exists(),
        "a joined part's sidecars go with it"
    );
    assert!(first.with_extension("txt").exists(), "the joined one keeps its transcript");
    assert!(
        joined.duration_seconds >= 5,
        "the joined file is longer than one part: {}s",
        joined.duration_seconds
    );
    // Nothing left to join — a second pass must not re-concat.
    assert!(finish_airing_parts(&store, id).is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A row from a build that predates the parts list still has its parts on
/// disk. They are adopted by file NAME, and only the ones that belong to
/// THIS airing: another show, another channel, or a stamp outside the
/// window must never be spliced into someone else's recording.
#[test]
fn legacy_parts_adopt_only_the_files_of_this_airing() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-legacy-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let start = 1_000_000_i64;
    let end = start + 100_000; // a 100 s airing
    for name in [
        "Show__Chan_1000000.mp4",  // the row's own first part
        "Show__Chan_1050000.mp4",  // a continuation of the same airing
        "Show__Chan_1400000.mp4",  // a LATER airing of the show
        "Other__Chan_1050000.mp4", // a different show
        "Show__Other_1050000.mp4", // a different channel, same show
        "Show__Chan_1050000.txt",  // a sidecar, not media
    ] {
        std::fs::write(dir.join(name), b"x").unwrap();
    }
    let parts = legacy_parts(&dir.join("Show__Chan_1000000.mp4"), start, end);
    assert_eq!(
        parts,
        vec![
            dir.join("Show__Chan_1000000.mp4").to_string_lossy().into_owned(),
            dir.join("Show__Chan_1050000.mp4").to_string_lossy().into_owned(),
        ]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// The row's part list: every capture of the airing, in order, and the
/// first one stays `file_path` (it is what the join concatenates onto).
#[test]
fn a_schedule_row_remembers_every_part_in_order() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-noteparts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("note.db")).unwrap();
    let id = "st:1:1793209680000";
    assert!(store.dvr_schedule(&scheduled_row(id, 1_000, 2_000)).unwrap());
    assert_eq!(store.dvr_parts(id).unwrap(), Vec::<String>::new());
    store
        .dvr_note_capture_started(id, "/captures/Show__C_1.mp4")
        .unwrap();
    store
        .dvr_note_capture_started(id, "/captures/Show__C_2.mp4")
        .unwrap();
    // A watcher retrying the same start must not duplicate the part.
    store
        .dvr_note_capture_started(id, "/captures/Show__C_2.mp4")
        .unwrap();
    assert_eq!(
        store.dvr_parts(id).unwrap(),
        vec![
            "/captures/Show__C_1.mp4".to_string(),
            "/captures/Show__C_2.mp4".to_string(),
        ]
    );
    assert_eq!(
        store.dvr_get(id).unwrap().unwrap().file_path.as_deref(),
        Some("/captures/Show__C_1.mp4"),
        "the first part is the join target"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
