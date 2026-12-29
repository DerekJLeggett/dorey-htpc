use super::*;

/// A capture carries its own account of the deploy that cut it: written once
/// (the nearest deploy began the row, a later cut of the continuation did
/// not), updated when the airing's parts are joined into one file, and read
/// back from nothing when there is no mark or the file is unreadable.
#[test]
fn a_capture_carries_the_deploy_that_cut_it() {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-deploy-mark-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let media = dir.join("Duck_Dynasty__Duck_Dynasty_1793900000000.mp4");
    std::fs::write(&media, b"not really video").unwrap();

    // No deploy has cut it yet.
    assert!(read_deploy_cut_mark(&media).is_none());

    let first = note_deploy_cut(&media).expect("the mark is written");
    assert_eq!(first.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(first.parts, 0);
    // Nothing to join yet.
    note_joined_parts(&media, std::slice::from_ref(&media));
    assert_eq!(read_deploy_cut_mark(&media).unwrap().parts, 1);

    // A second cut of the continuation does not rename the row: the file
    // began at the FIRST one.
    assert_eq!(note_deploy_cut(&media).unwrap().at_ms, first.at_ms);

    // A join ADOPTS a mark from any part: a deploy can cut a continuation
    // rather than the segment the row began with, so the surviving file
    // must carry what the others knew about it.
    let second = dir.join("Duck_Dynasty__Duck_Dynasty_1793903000000.mp4");
    std::fs::write(&second, b"second part").unwrap();
    note_deploy_cut(&second).expect("a mark on the second part");
    note_joined_parts(&media, &[media.clone(), second.clone()]);
    let joined = read_deploy_cut_mark(&media).expect("still readable");
    assert_eq!(joined.parts, 2);
    assert_eq!(joined.version, first.version);

    // An airing no deploy cut never gains a marker.
    let unmarked = dir.join("Plain__Plain_1793904000000.mp4");
    std::fs::write(&unmarked, b"part").unwrap();
    note_joined_parts(&unmarked, std::slice::from_ref(&unmarked));
    assert!(read_deploy_cut_mark(&unmarked).is_none());

    // A corrupt mark is no mark, and a capture without one reads as none.
    let plain = dir.join("Other__Other_1793900000000.mp4");
    std::fs::write(&plain, b"x").unwrap();
    std::fs::write(dir.join("Other__Other_1793900000000.deploy.json"), b"{ not json").unwrap();
    assert!(read_deploy_cut_mark(&plain).is_none());

    let _ = std::fs::remove_dir_all(&dir);
}

/// A completed DVR capture finalizes its schedule row: the watcher
/// calls dvr_complete with the file; the row must read completed/failed
/// with the file, and the recordings library must list it. Uses a real
/// temporary store — the engine's finalization contract end to end.
#[test]
fn dvr_watcher_finalize_marks_schedule_from_store() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-fin-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let rec = crate::store::DvrSchedule {
        id: "st:1:1000".into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: "Supermotocross".into(),
        episode_title: None,
        description: None,
        channel_name: "Fuse".into(),
        stream_url: "http://example.invalid/x.m3u8".into(),
        start_time_ms: 1000,
        end_time_ms: 2000,
        created_at_ms: 500,
        status: "recording".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    assert!(store.dvr_schedule(&rec).unwrap());
    // Watcher finalize — the exact call the watcher makes.
    store
        .dvr_complete(
            &rec.id,
            "completed",
            None,
            "/tmp/fake.mp4",
            12345,
            "mp4",
            "2026-10-11T00:00:00Z",
            60,
            "Supermotocross__Fuse",
            "Fuse",
        )
        .unwrap();
    let row = store.dvr_get(&rec.id).unwrap().unwrap();
    assert_eq!(row.status, "completed");
    assert_eq!(row.file_path.as_deref(), Some("/tmp/fake.mp4"));
    assert_eq!(row.size_bytes, Some(12345));
    // The recordings library lists it (indexed by dvr_complete).
    let rows = store.recordings_list(10).unwrap();
    assert!(
        rows.iter().any(|r| r.file_path == "/tmp/fake.mp4"),
        "library must list the captured file"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A continuation that cannot START leaves the row queued for the engine's
/// next due pass while the airing still has time — not finalized as a stub.
/// A row the user stopped/cancelled must stay out of the queue.
#[test]
fn failed_continuation_requeues_only_a_live_recording() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-req-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("req.db")).expect("open store");
    let start = 1_793_209_680_000_i64;
    let end = start + 600_000;
    let id = "st:1:1793209680000";
    let row = crate::store::DvrSchedule {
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
    };
    assert!(store.dvr_schedule(&row).unwrap());
    // The watcher noted the capture started: the row is 'recording'.
    store
        .dvr_note_capture_started(id, "/captures/Show__Chan_1.mp4")
        .unwrap();
    // Continuation fails mid-window: back to 'scheduled' with the reason,
    // and the engine's due pass sees it again.
    assert!(requeue_after_continuation_failure(&store, id, "tuner busy"));
    let row = store.dvr_get(id).unwrap().unwrap();
    assert_eq!(row.status, "scheduled");
    let why = row.error.unwrap_or_default();
    assert!(why.contains("could not continue after an early end"), "{why}");
    assert!(why.contains("tuner busy"), "{why}");
    let due = store.dvr_due(start + 120_000).unwrap();
    assert!(due.iter().any(|r| r.id == id), "requeued row is due again");
    // A user cancel is never requeued, even if the continuation failed.
    store.dvr_set_status(id, "cancelled", Some("stopped")).unwrap();
    assert!(!requeue_after_continuation_failure(&store, id, "gone"));
    assert_eq!(store.dvr_get(id).unwrap().unwrap().status, "cancelled");
    // A row already completed, and a row that no longer exists, stay put.
    store.dvr_set_status(id, "completed", None).unwrap();
    assert!(!requeue_after_continuation_failure(&store, id, "gone"));
    assert!(!requeue_after_continuation_failure(&store, "st:9:0", "gone"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Two overlapping OTA airings must BOTH be due in the same pass. The
/// engine used to take `due.first()` and sleep while that capture ran,
/// so on a two-tuner box the second show started only after the first
/// ended — and was marked 'missed' if its window had closed by then.
#[test]
fn overlapping_airings_are_due_together() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-par-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let base = now_ms();
    for (i, (id, rf)) in [("st:1:0", 24u32), ("st:2:0", 33u32)].into_iter().enumerate() {
        let rec = crate::store::DvrSchedule {
            id: id.into(),
            station_id: "st".into(),
            program_id: i as i64 + 1,
            show_title: format!("Show {i}"),
            episode_title: None,
            description: None,
            channel_name: format!("RF {rf}"),
            stream_url: format!("atsc://rf={rf};program=1"),
            // Both windows opened in the past and still run: two airings
            // on air together, the case the serial loop could not run.
            start_time_ms: base - 30_000 - (i as i64) * 60_000,
            end_time_ms: base + 3_570_000,
            created_at_ms: base,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        assert!(store.dvr_schedule(&rec).unwrap());
    }
    let due = store.dvr_due(base).unwrap();
    assert_eq!(due.len(), 2, "both overlapping airings are due at once");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Concurrent engine captures are bounded by the host's tuners — never
/// by "one engine-wide", and never past the physical count (or the encode
/// budget: `allows` checks both).
#[test]
fn dvr_parallelism_is_bounded_by_the_tuner_count() {
    // Room for many HD captures; only the tuners can refuse here.
    let wide = |used_tuners: usize, resuming: usize| DvrBudget {
        units: 3 * HD_UNITS,
        tuners: 2,
        used_units: 0,
        used_tuners,
        resuming,
        streams: 0,
        streams_running: 0,
    };
    assert!(wide(0, 0).allows(0, HD_UNITS, 0), "two free tuners: first capture");
    assert!(wide(1, 0).allows(0, HD_UNITS, 0), "one used: second capture fits");
    assert!(!wide(2, 0).allows(0, HD_UNITS, 0), "two tuners, two captures: full");
    // A continuation being spawned still claims the tuner it is about to
    // take (its dead segment already left the session map).
    assert!(!wide(1, 1).allows(0, HD_UNITS, 0));
    // No tuner enumerated = unknown, NOT zero capacity: the tuner
    // pipeline gives the honest answer there (and `dvr_budget_now` then
    // claims no CPU limit either — there is nothing to record with).
    let unknown = DvrBudget {
        units: NO_CLAIM_UNITS,
        tuners: 0,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    assert!(unknown.allows(0, HD_UNITS, 0));
    assert!(unknown.allows(0, HD_UNITS, 9));
    // The encode budget refuses on its own — a free dongle is not a free CPU.
    let one_shot = DvrBudget {
        units: HD_UNITS,
        tuners: 4,
        used_units: HD_UNITS,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    assert!(!one_shot.allows(HD_UNITS, HD_UNITS, 0));
    assert!(one_shot.allows(SD_UNITS, SD_UNITS, 0), "2 of 3 units: SD fits");
}

/// The tuner count is a dongle limit, not a CPU budget: an OTA capture
/// rides a live transcode, so the ceiling is min(tuners, what the CPU can
/// carry). Calibrated against the Pi 4B measurement (4 threads + VPU: one
/// 1080i session is ~2.8 of the 4 cores, so one slot — the per-capture
/// budget assumes HD, since a channel's resolution is unknown pre-tune).
#[test]
fn ota_capacity_is_capped_by_the_encode_path() {
    let hw = HwVideoEncoder::V4l2M2m;
    // Pi 4B: two dongles, hardware encode, 4 threads → ONE at a time.
    assert_eq!(dvr_ota_capacity(2, Some(&hw), 4), 1);
    // Same two dongles on a machine with cores to spare: both record.
    assert_eq!(dvr_ota_capacity(2, Some(&hw), 8), 2);
    assert_eq!(dvr_ota_capacity(4, Some(&hw), 16), 3);
    // Software x264 needs more cores for the same stream.
    assert_eq!(dvr_ota_capacity(2, None, 4), 1);
    assert_eq!(dvr_ota_capacity(2, None, 8), 2);
    assert_eq!(dvr_ota_capacity(4, None, 16), 3);
    // Never more than the dongles, however fast the box is.
    assert_eq!(dvr_ota_capacity(1, Some(&hw), 32), 1);
    // Unknown tuner count stays unknown — no invented limit.
    assert_eq!(dvr_ota_capacity(0, Some(&hw), 4), 0);
}

/// The size estimate follows the capture KIND: an OTA row is the app's own
/// pinned transcode, a network row is the stream's own (unknown) bitrate.
#[test]
fn capture_size_estimate_follows_the_capture_kind() {
    // One hour of the pinned 3500k video + 128k audio ≈ 1.6 GB.
    let ota = capture_estimate_bytes("atsc://rf=29;program=5", 3_600_000);
    assert!((1_600_000_000..1_700_000_000).contains(&ota), "{ota}");
    // A copied stream is never assumed CHEAPER than the transcode.
    let net = capture_estimate_bytes("https://cdn.test/a.m3u8", 3_600_000);
    assert!(net > ota, "{net} vs {ota}");
    // A zero/negative window is zero bytes, not a panic.
    assert_eq!(capture_estimate_bytes("atsc://rf=29;program=1", 0), 0);
    assert_eq!(capture_estimate_bytes("atsc://rf=29;program=1", -5_000), 0);
    // An absurd window saturates instead of overflowing.
    assert_eq!(
        capture_estimate_bytes("atsc://rf=29;program=1", i64::MAX),
        u64::MAX
    );
}

/// The disk floor is read from the real volume: an airing larger than the
/// filesystem is refused, a short one is not, and an unreadable path
/// yields no verdict at all (never blocks a recording).
#[cfg(target_os = "linux")]
#[test]
fn the_disk_floor_refuses_an_airing_that_cannot_fit() {
    let dir = std::env::temp_dir();
    let short = dvr_disk_shortfall(&dir, "atsc://rf=29;program=1", i64::MAX / 4);
    assert!(short.is_some(), "an impossible airing is refused");
    assert!(
        dvr_disk_shortfall(&dir, "atsc://rf=29;program=1", 60_000).is_none(),
        "a minute of TV is not a disk emergency"
    );
}

/// What ONE engine pass starts. Two overlapping OTA airings on a
/// two-tuner box must both be picked (two full-length files), a single
/// tuner picks one, and network rows are never held back by a tuner.
#[test]
fn a_pass_starts_one_airing_per_free_tuner() {
    let sched = |id: &str, url: &str| crate::store::DvrSchedule {
        id: id.into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: format!("Show {id}"),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: url.into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    let ids = |v: Vec<&crate::store::DvrSchedule>| {
        v.into_iter().map(|r| r.id.clone()).collect::<Vec<_>>()
    };
    let startable = |plan: PassPlan| ids(plan.startable);
    // A host with `units`/`tuners` of headroom, nothing running.
    let budget = |units: usize, tuners: usize| DvrBudget {
        units,
        tuners,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    let due = [
        sched("a", "atsc://rf=24;program=1"),
        sched("b", "atsc://rf=33;program=1"),
    ];

    // Two tuners and two HD slots, none in use: BOTH records. This is the
    // case the serial engine turned into one file plus a 'missed' row.
    assert_eq!(
        startable(select_startable(&due, &[], budget(6, 2), &ProviderLoad::default())),
        vec!["a", "b"]
    );
    // One tuner already claimed by a live view (HD, so 3 units): only the
    // first fits, and the second stays 'scheduled' for a later pass — and
    // is reported as WAITING, so the pass can write down why.
    let busy = select_startable(
        &due,
        &[],
        DvrBudget {
            units: 6,
            tuners: 2,
            used_units: 3,
            used_tuners: 1,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        },
        &ProviderLoad::default(),
    );
    assert_eq!(ids(busy.startable), vec!["a"]);
    assert_eq!(ids(busy.waiting), vec!["b"]);
    // A one-tuner host — or one HD slot because the ENCODER is the limit
    // rather than the dongles (a Pi 4B with two tuners): same answer.
    let one = select_startable(&due, &[], budget(3, 2), &ProviderLoad::default());
    assert_eq!(ids(one.startable), vec!["a"]);
    assert_eq!(ids(one.waiting), vec!["b"]);
    // A continuation being spawned still claims its tuner.
    let resuming = select_startable(
        &due,
        &[],
        DvrBudget {
            units: 6,
            tuners: 2,
            used_units: 0,
            used_tuners: 0,
            resuming: 1,
            streams: 0,
            streams_running: 0,
        },
        &ProviderLoad::default(),
    );
    assert_eq!(ids(resuming.startable), vec!["a"]);
    assert_eq!(ids(resuming.waiting), vec!["b"]);
    // Never start a row a continuation/the watcher already owns — and a
    // row that is already being recorded is not "waiting" either (that
    // row's capture is the reason the other one waits).
    let owned = select_startable(&due, &["a".to_string()], budget(6, 2), &ProviderLoad::default());
    assert_eq!(ids(owned.startable), vec!["b"]);
    assert!(owned.waiting.is_empty());
    // Unknown tuner count: no claim at all, the pipeline gives the answer.
    let unknown = select_startable(&due, &[], budget(NO_CLAIM_UNITS, 0), &ProviderLoad::default());
    assert_eq!(ids(unknown.startable), vec!["a", "b"]);
    assert!(unknown.waiting.is_empty());

    // IPTV rows claim no tuner: they start with every dongle busy and the
    // ENCODE budget exhausted (an IPTV-only host has neither to spare), and
    // never fill the OTA waiting list.
    let stream = [
        sched("c", "https://cdn.test/c.m3u8"),
        sched("d", "https://cdn.test/d.m3u8"),
    ];
    let net = select_startable(
        &stream,
        &[],
        DvrBudget {
            units: 3,
            tuners: 1,
            used_units: 3,
            used_tuners: 1,
            resuming: 0,
            // No stream bound claimed at all.
            streams: 0,
            streams_running: 0,
        },
        &ProviderLoad::default(),
    );
    assert_eq!(ids(net.startable), vec!["c", "d"]);
    assert!(net.waiting.is_empty());

    // …but the stream slots are a bound OF THEIR OWN, spent per pass: with
    // two slots and one capture already running, one more starts and the
    // rest wait — the "twelve IPTV captures stacked on one box" report
    // (bench 2026-10-27). Note the budget: no tuners, no encode units, and
    // the streams still hold.
    let capped = select_startable(
        &stream,
        &[],
        DvrBudget {
            units: NO_CLAIM_UNITS,
            tuners: 0,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 2,
            streams_running: 1,
        },
        &ProviderLoad::default(),
    );
    assert_eq!(ids(capped.startable), vec!["c"]);
    assert_eq!(ids(capped.waiting), vec!["d"]);

    // The reason the losers carry names the real limit, not the dongles —
    // one sentence per kind of row, because an OTA airing waiting on the
    // encode path and an IPTV airing waiting on a stream slot are the same
    // outcome from different limits.
    let full = DvrBudget {
        units: NO_CLAIM_UNITS,
        tuners: 0,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 2,
        streams_running: 1,
    };
    assert!(
        dvr_waiting_reason(&full, true)
            .contains("records at most 2 network recordings at a time"),
        "{}",
        dvr_waiting_reason(&full, true)
    );
    // The count is the real one: bench 2026-10-27 wrote "and one is
    // already running" onto a 4th IPTV airing while THREE were.
    assert!(
        dvr_waiting_reason(&full, true).contains("and 1 is already running"),
        "{}",
        dvr_waiting_reason(&full, true)
    );
    let three = DvrBudget {
        streams: 3,
        streams_running: 3,
        ..full
    };
    assert!(
        dvr_waiting_reason(&three, true).contains("and 3 are already running"),
        "{}",
        dvr_waiting_reason(&three, true)
    );
    assert!(
        !tuner_capacity_failure(&dvr_waiting_reason(&full, true)),
        "a waiting stream is not a start refusal"
    );
    assert!(dvr_waiting_reason(&budget(3, 2), false).contains("records at most 1 OTA show at a time"));
    assert!(dvr_waiting_reason(&budget(6, 2), false).contains("records at most 2 OTA shows at a time"));
}

/// A mux with two video streams answers TWO `w,h` lines: parsing the whole
/// output finds no size at all and prices every programme HD, which is what
/// refused a second 480i capture on a Pi 4B (bench 2026-10-26).
#[test]
fn ffprobe_size_reads_the_first_stream_line() {
    assert_eq!(parse_ffprobe_size("720,480\n"), Some((720, 480)));
    assert_eq!(parse_ffprobe_size("720,480\n\n720,480\n"), Some((720, 480)));
    assert_eq!(parse_ffprobe_size("\n\n  1280,720  \n"), Some((1280, 720)));
    assert_eq!(parse_ffprobe_size(""), None);
    assert_eq!(parse_ffprobe_size("N/A,N/A"), None);
    // The raster decides SD vs HD: 480i is a third of an HD capture.
    assert_eq!(capture_units(parse_ffprobe_size("720,480\n\n720,480")), SD_UNITS);
    assert_eq!(capture_units(parse_ffprobe_size("1920,1080")), HD_UNITS);
}

/// A continuation must be able to claim the dongle it reserved: on a
/// two-tuner box with one SD capture running, the picker's budget reserves
/// the free dongle, and the continuation asking for it counted ITS OWN
/// reservation — refusing itself and finalizing a partial recording while a
/// dongle sat idle (Pi 4B bench, 2026-10-26).
#[test]
fn a_continuations_own_claim_is_not_blocked_by_its_reservation() {
    let held = DvrBudget {
        units: 3,
        tuners: 2,
        used_units: 1,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    // The claim gate: 1 dongle held, 1 free, 2 units left → the SD
    // continuation fits.
    assert!(ota_capacity_refusal(&held, SD_UNITS, &["Crime".into()]).is_none());
    // The picker, one continuation later: the free dongle is spoken for, so
    // a THIRD start is refused (that is what the reservation is for).
    let picker = DvrBudget {
        resuming: 1,
        ..held
    };
    assert!(ota_capacity_refusal(&picker, SD_UNITS, &["Crime".into()]).is_some());
    // ...and the picker's row list reflects it: the row waits, not fails.
    let due = [crate::store::DvrSchedule {
        id: "sd3".into(),
        station_id: "st".into(),
        program_id: 3,
        show_title: "Third SD show".into(),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: "atsc://rf=8;program=4".into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    }];
    remember_ota_resolution("rf=8;program=4", 704, 480);
    let plan = select_startable(&due, &[], picker, &ProviderLoad::default());
    assert!(plan.startable.is_empty());
    assert_eq!(plan.waiting.len(), 1);
}

/// Three airings from ONE provider do not start together: they starve each
/// other (bench 2026-11-12 - three Pluto captures lost 76%, 27% and 30% of
/// their windows to the same frozen slot, one of them 1,800 s for 34 s,
/// while the OTA capture beside them lost 60 s of 7,380). Another provider's
/// airing still starts beside them.
#[test]
fn a_second_capture_from_one_provider_waits_and_another_provider_starts() {
    let sched = |id: &str, url: &str| crate::store::DvrSchedule {
        id: id.into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: format!("Show {id}"),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: url.into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    let due = [
        sched("a1", "http://jmp2.uk/a.m3u8"),
        // The same provider spelled three ways: another scheme, a `www.`
        // and an explicit default port are ONE host.
        sched("a2", "https://www.jmp2.uk/b.m3u8"),
        sched("a3", "https://jmp2.uk:443/c.m3u8"),
        sched("b1", "http://other.example/x.m3u8"),
    ];
    let budget = DvrBudget {
        units: 3,
        tuners: 0,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 6,
        streams_running: 0,
    };
    let providers = ProviderLoad {
        cap: 2,
        running: Vec::new(),
    };
    let plan = select_startable(&due, &[], budget, &providers);
    let ids: Vec<&str> = plan.startable.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec!["a1", "a2", "b1"], "{ids:?}");
    assert_eq!(plan.waiting.len(), 1);
    assert_eq!(plan.waiting[0].id, "a3");
}

/// A provider already serving its cap holds the next airing back even with
/// stream slots to spare - which is the whole point of the bound - and a cap
/// of 0 is no bound at all.
#[test]
fn a_provider_already_at_its_cap_holds_the_next_airing_back() {
    let due = [crate::store::DvrSchedule {
        id: "a3".into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: "Third from one provider".into(),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: "https://jmp2.uk/c.m3u8".into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    }];
    let budget = DvrBudget {
        units: 3,
        tuners: 0,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 6,
        streams_running: 2,
    };
    let capped = ProviderLoad {
        cap: 2,
        running: vec![("jmp2.uk".to_string(), 2)],
    };
    let plan = select_startable(&due, &[], budget, &capped);
    assert!(plan.startable.is_empty());
    assert_eq!(plan.waiting.len(), 1);
    let reason = dvr_host_waiting_reason("jmp2.uk", 2, 2);
    assert!(reason.contains("jmp2.uk"), "{reason}");
    assert!(reason.contains("at most 2"), "{reason}");
    assert!(reason.contains("already serving 2"), "{reason}");
    let unbounded = ProviderLoad {
        cap: 0,
        running: vec![("jmp2.uk".to_string(), 2)],
    };
    let plan = select_startable(&due, &[], budget, &unbounded);
    assert_eq!(plan.startable.len(), 1, "0 is no bound");
}

/// A provider is named from the URL the app really stores, and a tuner
/// channel has none.
#[test]
fn a_stream_url_names_its_provider() {
    assert_eq!(
        stream_host("https://www.jmp2.uk/pluto/x.m3u8").as_deref(),
        Some("jmp2.uk")
    );
    assert_eq!(
        stream_host("http://jmp2.uk:8080/x").as_deref(),
        Some("jmp2.uk:8080")
    );
    assert_eq!(
        stream_host("https://jmp2.uk:443/x").as_deref(),
        Some("jmp2.uk")
    );
    assert_eq!(
        stream_host("http://user:pw@Host.Example.:80/x").as_deref(),
        Some("host.example")
    );
    assert_eq!(stream_host("atsc://rf=33;program=7"), None);
    assert_eq!(stream_host("not a url"), None);
}

/// A starved airing SAYS so on its row while it is still recording, and the
/// count survives the stamp the continuation consumes (so the sentence names
/// the real number of restarts).
#[test]
fn a_starved_capture_says_so_while_it_is_still_airing() {
    let id = "starved:test:1";
    assert_eq!(note_stall_kill(id), 1);
    assert!(take_stall_kill(id).is_some());
    assert_eq!(note_stall_kill(id), 2);
    assert!(take_stall_kill(id).is_some());
    // A stamp that was consumed must not make an unrelated death wait.
    assert_eq!(stall_backoff_ms(take_stall_kill(id), now_ms()), 0);
    assert_eq!(stall_kill_count(id), 2);
    let note = starved_capture_note(stall_kill_count(id));
    assert!(note.contains("restarted 2 times"), "{note}");
    assert!(note.contains("3.5 minutes"), "{note}");
    if let Ok(mut k) = STALL_KILLS.lock() {
        k.remove(id);
    }
}

/// A starved airing's sentence survives the continuation's own claim, which
/// is what clears a WAITING reason (live 2026-11-12: the note was written at
/// 10:13:29 and the row read blank a minute later).
#[test]
fn a_starved_note_survives_the_continuation_claim() {
    let dir = std::env::temp_dir().join(format!("thedorey-starved-{}", now_ms()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("t.sqlite")).expect("open store");
    let id = "st:9:1000";
    let row = crate::store::DvrSchedule {
        id: id.into(),
        station_id: "st".into(),
        program_id: 9,
        show_title: "Starved".into(),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: "https://jmp2.uk/x.m3u8".into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    assert!(store.dvr_schedule(&row).unwrap());
    // A reason for WAITING is cleared when the airing finally starts...
    store
        .dvr_set_status(id, "scheduled", Some("waiting for a free stream slot"))
        .unwrap();
    store.dvr_note_capture_started(id, "/tmp/part-one.mp4").unwrap();
    assert!(store.dvr_get(id).unwrap().unwrap().error.is_none());
    // ...but a starved airing's own sentence is not: it is written right
    // after the claim and must still be there when the next part starts.
    let note = starved_capture_note(2);
    store.dvr_set_status(id, "recording", Some(&note)).unwrap();
    store.dvr_note_capture_started(id, "/tmp/part-one.mp4").unwrap();
    assert_eq!(
        store.dvr_get(id).unwrap().unwrap().error.as_deref(),
        Some(note.as_str()),
        "the starved sentence outlives the continuation claim"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A CLIENT must price a programme exactly as the engine does: measured SD
/// is a third, everything else HD. When these disagree the client refuses a
/// start the shell would happily run (a Pi 4B's second 480i subchannel).
#[test]
fn clients_price_measured_programmes_like_the_engine() {
    assert_eq!(ota_hd_units(), HD_UNITS);
    let sd = "rf=997;program=1";
    assert_eq!(
        ota_program_units().get(sd).copied(),
        None,
        "never probed: absent from the map, so a client prices it HD"
    );
    remember_ota_resolution(sd, 704, 480);
    assert_eq!(ota_program_units().get(sd).copied(), Some(SD_UNITS));
    assert_eq!(expected_units_for_key(sd), SD_UNITS);

    let hd = "rf=997;program=2";
    remember_ota_resolution(hd, 1920, 1080);
    assert_eq!(ota_program_units().get(hd).copied(), Some(HD_UNITS));

    // The same budget the engine spends, in units: a host that cannot see
    // its tuners claims nothing at all.
    let (total, used) = ota_units_now();
    if physical_tuner_count() == 0 {
        assert_eq!((total, used), (0, 0));
    } else {
        assert_eq!(total, ota_capture_units());
        assert!(used <= total);
    }
}

/// The SD relaxation: an SD capture costs a third of an HD one, so two
/// measured 480i subchannels share a box whose CPU carries only one HD
/// stream — while an unmeasured (HD-priced) programme still waits, and an
/// SD + HD pair does not fit. This is the trade that used to defer a second
/// SD subchannel a Pi 4B could physically record.
#[test]
fn two_sd_subchannels_share_a_one_hd_slot_host() {
    let sched = |id: &str, url: &str| crate::store::DvrSchedule {
        id: id.into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: format!("Show {id}"),
        episode_title: None,
        description: None,
        channel_name: "C".into(),
        stream_url: url.into(),
        start_time_ms: 1_000,
        end_time_ms: 2_000,
        created_at_ms: 0,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    let ids = |v: Vec<&crate::store::DvrSchedule>| {
        v.into_iter().map(|r| r.id.clone()).collect::<Vec<_>>()
    };
    // One HD slot, two tuners, nothing running (the Pi 4B row of the table).
    let one_hd_slot = DvrBudget {
        units: HD_UNITS,
        tuners: 2,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    let sd = [
        sched("sd1", "atsc://rf=8;program=4"),
        sched("sd2", "atsc://rf=8;program=5"),
    ];

    // Unmeasured: priced as HD, so only one starts.
    let cold = select_startable(&sd, &[], one_hd_slot, &ProviderLoad::default());
    assert_eq!(ids(cold.startable), vec!["sd1"]);
    assert_eq!(ids(cold.waiting), vec!["sd2"]);

    // Now that both programmes have been measured as 480i, BOTH start.
    remember_ota_resolution("rf=8;program=4", 704, 480);
    remember_ota_resolution("rf=8;program=5", 704, 480);
    let warm = select_startable(&sd, &[], one_hd_slot, &ProviderLoad::default());
    assert_eq!(ids(warm.startable), vec!["sd1", "sd2"]);
    assert!(warm.waiting.is_empty());

    // The budget is UNITS, not slots: three measured 480i captures fit in
    // the same one-HD-slot budget (1+1+1 = 3) — given the dongles for them.
    let many_tuners = DvrBudget {
        units: HD_UNITS,
        tuners: 4,
        used_units: 0,
        used_tuners: 0,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    let three = [
        sched("sd1", "atsc://rf=8;program=4"),
        sched("sd2", "atsc://rf=8;program=5"),
        sched("sd3", "atsc://rf=8;program=6"),
    ];
    remember_ota_resolution("rf=8;program=6", 704, 480);
    let all_three = select_startable(&three, &[], many_tuners, &ProviderLoad::default());
    assert_eq!(ids(all_three.startable), vec!["sd1", "sd2", "sd3"]);
    // …but not a fourth: 4 SD units > 3.
    let mut four = three.to_vec();
    four.push(sched("sd4", "atsc://rf=8;program=7"));
    remember_ota_resolution("rf=8;program=7", 704, 480);
    let capped = select_startable(&four, &[], many_tuners, &ProviderLoad::default());
    assert_eq!(ids(capped.startable), vec!["sd1", "sd2", "sd3"]);
    assert_eq!(ids(capped.waiting), vec!["sd4"]);
    // …and the two-tuner host still refuses the third: a free CPU is not a
    // free dongle either.
    let two_dongles = select_startable(&three, &[], one_hd_slot, &ProviderLoad::default());
    assert_eq!(ids(two_dongles.startable), vec!["sd1", "sd2"]);
    assert_eq!(ids(two_dongles.waiting), vec!["sd3"]);

    // An SD programme alongside an HD one does not fit the same slot, and
    // a running SD capture only frees two thirds of it — not a whole one.
    let mixed = [
        sched("hd", "atsc://rf=15;program=1"),
        sched("sd5", "atsc://rf=8;program=4"),
    ];
    remember_ota_resolution("rf=15;program=1", 1920, 1080);
    let with_hd = select_startable(&mixed, &[], one_hd_slot, &ProviderLoad::default());
    assert_eq!(ids(with_hd.startable), vec!["hd"]);
    assert_eq!(ids(with_hd.waiting), vec!["sd5"]);
    let after_sd = select_startable(
        &mixed,
        &[],
        DvrBudget {
            used_units: SD_UNITS,
            used_tuners: 1,
            ..one_hd_slot
        },
        &ProviderLoad::default(),
    );
    assert_eq!(ids(after_sd.startable), vec!["sd5"]);
    assert_eq!(ids(after_sd.waiting), vec!["hd"]);

    // Prices: unmeasured is HD, 480i/576i is SD, 720p is not.
    assert_eq!(capture_units(None), HD_UNITS);
    assert_eq!(capture_units(Some((704, 480))), SD_UNITS);
    assert_eq!(capture_units(Some((720, 576))), SD_UNITS);
    assert_eq!(capture_units(Some((1280, 720))), HD_UNITS);
    assert_eq!(capture_units(Some((1920, 1080))), HD_UNITS);
    // The memory is keyed by tuned programme, not by the whole URL.
    assert_eq!(
        ota_program_key("ATSC://RF=8;PROGRAM=4").as_deref(),
        Some("rf=8;program=4")
    );
    assert_eq!(ota_program_key("https://cdn.test/a.m3u8"), None);
    assert_eq!(expected_capture_units("atsc://rf=8;program=4"), SD_UNITS);
    assert_eq!(expected_capture_units("atsc://rf=99;program=9"), HD_UNITS);
    // Tier table unchanged where it mattered: a Pi 4B keeps ONE HD slot.
    assert_eq!(dvr_encode_units(Some(&HwVideoEncoder::V4l2M2m), 4), HD_UNITS);
    assert_eq!(dvr_ota_capacity(2, Some(&HwVideoEncoder::V4l2M2m), 4), 1);
}

/// A refused start on a busy tuner is capacity, not a broken airing: the
/// row keeps its 'scheduled' status for the next pass instead of being
/// finalized as failed.
#[test]
fn a_busy_tuner_is_capacity_not_a_start_failure() {
    assert!(tuner_capacity_failure(
        "all 1 tuner(s) are in use (Show__RF 24): concurrent recordings are limited to the number of available tuners — stop one before starting another"
    ));
    // The encode-path answer is capacity too: a free dongle does not make
    // the refusal a broken airing.
    assert!(tuner_capacity_failure(
        "this machine can carry 1 OTA capture at a time (2 tuners, but each one is a full HD transcode and the CPU cannot take another) — in use now: CBS 5; stop one before starting another"
    ));
    assert!(!tuner_capacity_failure("no lock on rf 24 after 90s"));
    assert!(!tuner_capacity_failure("connection reset by peer"));
}

/// A free dongle is not a free CPU: the encode-path gate refuses the
/// session that would spill, names what holds the slots, and claims no
/// limit at all where the host's tuners are unknown.
#[test]
fn the_encode_path_refuses_before_the_cpu_spills() {
    let busy = vec!["CBS 5 (live view)".to_string()];
    // A Pi 4B: two tuners, one safe concurrent HD capture, one held.
    let pi = DvrBudget {
        units: HD_UNITS,
        tuners: 2,
        used_units: HD_UNITS,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    let msg = ota_capacity_refusal(&pi, HD_UNITS, &busy).expect("one slot, one held");
    assert!(msg.contains("can carry 1 OTA capture at a time"), "{msg}");
    assert!(msg.contains("2 tuners"), "{msg}");
    assert!(msg.contains("CBS 5 (live view)"), "{msg}");
    assert!(tuner_capacity_failure(&msg));
    // The relaxation is only real if this gate prices what the engine
    // picks with: an SD subchannel fits while the running capture is SD
    // (1 + 1 of the 3 units), where a second HD one would not — and an HD
    // capture already running leaves no room for anything.
    assert!(ota_capacity_refusal(&pi, SD_UNITS, &busy).is_some());
    let sd_running = DvrBudget {
        units: HD_UNITS,
        tuners: 2,
        used_units: SD_UNITS,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    assert!(ota_capacity_refusal(&sd_running, SD_UNITS, &busy).is_none());
    assert!(ota_capacity_refusal(&sd_running, HD_UNITS, &busy).is_some());
    // A free slot is not a refusal, and an empty host is never one.
    let free = DvrBudget {
        units: 2 * HD_UNITS,
        tuners: 2,
        used_units: HD_UNITS,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    assert!(ota_capacity_refusal(&free, HD_UNITS, &busy).is_none());
    assert!(ota_capacity_refusal(
        &DvrBudget {
            units: HD_UNITS,
            tuners: 2,
            used_units: 0,
            used_tuners: 0,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        },
        HD_UNITS,
        &[]
    )
    .is_none());
    // Unknown tuner count invents no limit (there is nothing to record
    // with, and the pipeline refuses honestly).
    let unknown = DvrBudget {
        units: NO_CLAIM_UNITS,
        tuners: 0,
        used_units: HD_UNITS,
        used_tuners: 1,
        resuming: 0,
        streams: 0,
        streams_running: 0,
    };
    assert!(ota_capacity_refusal(&unknown, HD_UNITS, &busy).is_none());
    // Plural wording, and an unnamed holder still reads.
    let many = ota_capacity_refusal(
        &DvrBudget {
            units: 3 * HD_UNITS,
            tuners: 4,
            used_units: 3 * HD_UNITS,
            used_tuners: 3,
            resuming: 0,
            streams: 0,
            streams_running: 0,
        },
        HD_UNITS,
        &[],
    )
    .expect("three slots, three held");
    assert!(many.contains("can carry 3 OTA captures at a time"), "{many}");
    assert!(many.contains("another session"), "{many}");
}

/// Crash recovery: an airing that was recording when the app stopped is
/// RESUMED when its partial is playable and its window is still open — and
/// finalized as interrupted otherwise. Windows that passed while idle
/// become 'missed' at engine start.
#[test]
fn dvr_engine_recovery_resumes_a_live_airing() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-rec-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open(&dir.join("test.sqlite")).expect("open store"));
    let base = now_ms();
    // The partial a killed capture leaves: real bytes under the airing's name.
    let partial = dir.join("T__C_1792000000000.mp4");
    std::fs::write(&partial, b"ftyp-moof-partial").unwrap();
    for (i, (id, status, start, end, path)) in [
        // Still airing, partial on disk → resume.
        (
            "st:1:1c",
            "recording",
            base - 60_000,
            base + 60_000,
            Some(partial.clone()),
        ),
        // Still airing, but no file was noted → nothing to continue.
        ("st:2:2c", "recording", base - 60_000, base + 60_000, None),
        // A window that passed while the app was down.
        ("st:3:3c", "scheduled", base - 60_000, base - 30_000, None),
        ("st:4:4c", "scheduled", base + 60_000, base + 120_000, None),
        // Still 'recording' but its airing is over → close it out.
        (
            "st:5:5c",
            "recording",
            base - 7_200_000,
            base - 3_600_000,
            Some(partial.clone()),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let rec = crate::store::DvrSchedule {
            id: id.into(),
            // One station each: two rows on one station at one start is
            // the same airing booked twice, which the store now refuses
            // (that is what wrote two parts of one Reba airing).
            station_id: format!("st{i}"),
            program_id: i as i64 + 1,
            show_title: "T".into(),
            episode_title: None,
            description: None,
            channel_name: "C".into(),
            stream_url: "http://example.invalid/x.m3u8".into(),
            start_time_ms: start,
            end_time_ms: end,
            created_at_ms: base,
            status: status.into(),
            series_key: None,
            file_path: path.map(|p| p.to_string_lossy().into_owned()),
            size_bytes: None,
            error: None,
        };
        assert!(store.dvr_schedule(&rec).unwrap());
    }
    assert_eq!(
        recover_interrupted_captures(&store, base),
        (1, 2),
        "one airing resumes, two are closed out"
    );
    let live = store.dvr_get("st:1:1c").unwrap().unwrap();
    assert_eq!(live.status, "scheduled", "back in the engine's queue");
    assert_eq!(
        live.file_path.as_deref(),
        Some(partial.to_string_lossy().as_ref()),
        "the partial is kept: it is what the continuation joins onto"
    );
    assert_eq!(store.dvr_get("st:2:2c").unwrap().unwrap().status, "failed");
    assert_eq!(store.dvr_get("st:5:5c").unwrap().unwrap().status, "failed");
    store
        .dvr_mark_missed(base, "window passed while the app was closed")
        .unwrap();
    assert_eq!(store.dvr_get("st:3:3c").unwrap().unwrap().status, "missed");
    assert_eq!(
        store.dvr_get("st:4:4c").unwrap().unwrap().status,
        "scheduled"
    );
    // The resumed airing keeps its open window: the missed sweep must not
    // claim the row it was just put back in the queue for.
    assert_eq!(
        store.dvr_get("st:1:1c").unwrap().unwrap().status,
        "scheduled"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Only a partial that is really on disk is continued; a noted path whose
/// file is gone would otherwise start a capture that joins to nothing.
#[test]
fn a_resumed_airing_continues_only_a_partial_that_exists() {
    let dir = std::env::temp_dir().join(format!("thedorey-dvr-part-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("Show__Chan_1.mp4");
    std::fs::write(&file, b"x").unwrap();
    let path = file.to_string_lossy().into_owned();
    assert_eq!(dvr_resume_part(Some(&path)), Some(path.clone()));
    assert_eq!(dvr_resume_part(Some("   ")), None, "blank path");
    assert_eq!(dvr_resume_part(None), None, "nothing noted");
    assert_eq!(
        dvr_resume_part(Some("/nonexistent/Show__Chan_1.mp4")),
        None,
        "the file is gone: a fresh recording is NOT a continuation"
    );
    std::fs::remove_file(&file).unwrap();
    assert_eq!(dvr_resume_part(Some(&path)), None);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The one failure the watcher used to be blind to: ffmpeg alive, nothing
/// written. The row kept claiming to record while the airing drained away
/// (bench 2026-10-27: three resumed Pluto captures, zero bytes for the rest
/// of the hour).
#[test]
fn a_capture_that_stops_writing_is_treated_as_wedged() {
    let now = 1_000_000_000_i64;
    // Writing now → healthy, however long it has been recording.
    assert!(!capture_stalled(now - 600_000, Some(now), now));
    assert!(!capture_stalled(now - 600_000, Some(now - 30_000), now));
    // Silent across the threshold → wedged.
    assert!(capture_stalled(now - 600_000, Some(now - DVR_STALL_MS), now));
    assert!(capture_stalled(now - 600_000, Some(now - 900_000), now));
    // No file yet: judged from the capture's own start, so a slow first
    // segment is grace, while a capture that never wrote a byte is a
    // stall like any other.
    assert!(!capture_stalled(now - 30_000, None, now), "startup grace");
    assert!(capture_stalled(now - DVR_STALL_MS - 1, None, now));
    // …and the watcher's input is the real mtime of the capture file.
    let dir = std::env::temp_dir().join(format!("thedorey-stall-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("Show__Chan_1.mp4");
    assert_eq!(capture_mtime_ms(&file), None, "no file yet");
    std::fs::write(&file, b"x").unwrap();
    let mt = capture_mtime_ms(&file).expect("mtime of a written capture");
    let fresh_now = now_ms();
    assert!((mt - fresh_now).abs() < 60_000, "mtime is wall clock");
    assert!(!capture_stalled(fresh_now - 600_000, Some(mt), fresh_now));
    assert!(capture_stalled(
        fresh_now - 600_000,
        Some(mt - DVR_STALL_MS),
        fresh_now
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dvr_atomic_move_and_stale_claim() {
    let store = Store::open(std::path::Path::new(":memory:")).unwrap();
    let mut rec = crate::store::DvrSchedule {
        id: "st:1:1000".into(),
        station_id: "st".into(),
        program_id: 1,
        show_title: "Supermotocross".into(),
        episode_title: None,
        description: None,
        channel_name: "Fuse".into(),
        stream_url: "http://example.invalid/x.m3u8".into(),
        start_time_ms: 1000,
        end_time_ms: 2000,
        created_at_ms: 500,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    rec.start_time_ms = crate::store::now_ms() + 600_000;
    rec.end_time_ms = rec.start_time_ms + 120_000;
    store.dvr_schedule(&rec).unwrap();
    let mut next = rec.clone();
    next.start_time_ms += 600_000;
    next.end_time_ms += 600_000;
    next.id = format!("st:0:{}", next.start_time_ms);
    store.dvr_schedule(&next).unwrap();
    assert!(store.dvr_move_airing(&rec.id, &next).is_err());
    assert_eq!(store.dvr_get(&rec.id).unwrap().unwrap().status, "scheduled");
    store.dvr_set_status(&next.id, "cancelled", None).unwrap();
    store.dvr_move_airing(&rec.id, &next).unwrap();
    assert!(!store.dvr_transition(&rec.id, "scheduled", "recording", None).unwrap());
    assert!(store.dvr_transition(&next.id, "scheduled", "recording", None).unwrap());
    assert!(store.dvr_move_airing(&next.id, &rec).is_err());
    assert_eq!(store.dvr_get(&next.id).unwrap().unwrap().status, "recording");
}

#[test]
fn dvr_tuner_fallback_skips_busy_and_duplicate_adapters() {
    let free = free_tuner_candidates(vec![1, 0, 1, 2, 3, 0, 2], &[0], |a| a != 3);
    assert_eq!(free, vec![1, 2]);
    assert!(transient_start_failure(&no_service_error("15", &free)));
    assert!(!transient_start_failure("rf 15 carries no program 1"));
}
