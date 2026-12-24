use super::*;

/// The measured split: one show, three spellings, one title going forward.
#[test]
fn one_show_writes_one_title() {
    let n = Store::normalize_capture_title;
    // The hint the web scheduler mints when the channel IS the show.
    assert_eq!(n("Duck Dynasty__Duck Dynasty"), "Duck Dynasty");
    // The file-name path (single underscores, no channel field).
    assert_eq!(n("Duck_Dynasty"), "Duck Dynasty");
    assert_eq!(n("  Duck   Dynasty  "), "Duck Dynasty");
    // Structure survives: show / episode / channel are still three fields.
    assert_eq!(
        n("Deadly_60_S7__Ep_8__BBC_Earth"),
        "Deadly 60 S7__Ep 8__BBC Earth"
    );
    // A channel that merely STARTS with the show's name is two real fields.
    assert_eq!(
        n("The Rifleman__The Rifleman Grit Xtra"),
        "The Rifleman__The Rifleman Grit Xtra"
    );
    // A show title that itself names its channel word-for-word (case and
    // punctuation aside) is still a repeat.
    assert_eq!(n("Bull__BULL"), "Bull");
    assert_eq!(n("Blue Bloods__Blue Bloods__ION Plus"), "Blue Bloods__ION Plus");
    // Nothing to normalize, and nothing to lose.
    assert_eq!(n("Bull ION Plus"), "Bull ION Plus");
    assert_eq!(n("KTVU"), "KTVU");
    assert_eq!(n(""), "");
}

#[test]
fn a_written_row_carries_the_normalized_title() {
    let dir = test_dir("title-convention");
    let store = Store::open(&dir.join("thedorey.db")).unwrap();
    store
        .recordings_upsert(
            "/tmp/Duck_Dynasty_1791429916470.mp4",
            "iptv",
            Some("Duck_Dynasty"),
            Some("Duck Dynasty"),
            "2026-10-20T12:00:00Z",
            60,
            1,
            "mp4",
        )
        .unwrap();
    store
        .recordings_upsert(
            "/tmp/Duck_Dynasty_two_1791429916471.mp4",
            "iptv",
            Some("Duck Dynasty__Duck Dynasty"),
            Some("Duck Dynasty"),
            "2026-10-20T12:00:00Z",
            60,
            1,
            "mp4",
        )
        .unwrap();
    let titles: Vec<String> = store
        .recordings_list(10)
        .unwrap()
        .into_iter()
        .map(|r| r.title.unwrap_or_default())
        .collect();
    assert_eq!(titles, vec!["Duck Dynasty", "Duck Dynasty"]);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Unique per-process/per-test temp dir so parallel test binaries and
/// repeated runs never share a store file.
fn test_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "thedorey-store-test-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn test_store(tag: &str) -> (std::path::PathBuf, Store) {
    let dir = test_dir(tag);
    let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
    (dir, store)
}

/// A library indexed before the pipeline wrote its own title convention
/// keeps its split — bench 2026-11-10 had three `Duck Dynasty` groups —
/// because `normalize_capture_title` only guards NEW writes. Opening the
/// store re-titles what is already there, ONCE: the normalizer is a fixed
/// point, so the second open rewrites nothing.
#[test]
fn an_older_library_is_re_titled_once_when_it_opens() {
    let (dir, store) = test_store("title-backfill");
    {
        let conn = store.conn.lock().unwrap();
        for (path, title) in [
            ("/r/a.mp4", "Duck Dynasty__Duck Dynasty"),
            ("/r/b.mp4", "Duck_Dynasty"),
            ("/r/c.mp4", "The_Rifleman__The Rifleman Grit Xtra"),
            ("/r/d.mp4", "Bull__ION Plus"),
        ] {
            conn.execute(
                "INSERT INTO recordings (file_path, kind, title, started_at) \
                 VALUES (?1, 'live', ?2, '2026-11-10T00:00:00Z')",
                rusqlite::params![path, title],
            )
            .unwrap();
        }
    }
    drop(store);
    let reopened = Store::open(&dir.join("test.sqlite")).expect("reopen");
    {
        let conn = reopened.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT title FROM recordings ORDER BY file_path")
            .unwrap();
        let titles = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            titles,
            vec![
                "Duck Dynasty",
                "Duck Dynasty",
                "The Rifleman__The Rifleman Grit Xtra",
                "Bull__ION Plus",
            ],
            "an old library must group one show into one title, and leave \
             real fields (`Grit Xtra`) alone"
        );
    }
    drop(reopened);
    let again = Store::open(&dir.join("test.sqlite")).expect("reopen twice");
    let conn = again.conn.lock().unwrap();
    assert_eq!(
        normalize_stored_titles(&conn).expect("second sweep"),
        0,
        "a second sweep must rewrite nothing"
    );
}

/// The quote backfill's queue is filtered by MEDIA TYPE, so a kind the user
/// switched off in About must not be returned — the whole point of the
/// filter is that the worker never spends a model turn on it.
#[test]
fn the_quote_queue_only_names_the_kinds_it_was_given() {
    let (dir, store) = test_store("quote-kinds");
    let now = 1_800_000_000_000i64;
    for (kind, id) in [("article", "a1"), ("episode", "e1")] {
        let a = SourceAnalysis {
            source_kind: kind.into(),
            source_id: id.into(),
            state: "done".into(),
            published_ms: now,
            ..Default::default()
        };
        let m = EntityMention {
            entity_key: "jane doe".into(),
            name: "Jane Doe".into(),
            kind: "person".into(),
            relation: "mentioned".into(),
            quote: String::new(),
            source_kind: kind.into(),
            source_id: id.into(),
            published_ms: now,
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[m]).unwrap();
    }

    let all = store
        .entity_sources_missing_quote(1, &["episode", "article"], now - 1, 0, 10)
        .unwrap();
    let mut kinds = all.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>();
    kinds.sort();
    assert_eq!(kinds, vec!["article", "episode"]);

    // One kind off: the other one is the only thing that may be asked.
    assert_eq!(
        store
            .entity_sources_missing_quote(1, &["episode"], now - 1, 0, 10)
            .unwrap(),
        vec![("episode".to_string(), "e1".to_string())]
    );

    // A failed attempt and a fresh one are the same as far as the stamp is
    // concerned: only an attempt OLDER than the retry window comes back.
    store.entity_quote_attempt_set(1, "episode", "e1", now).unwrap();
    assert!(store
        .entity_sources_missing_quote(1, &["episode"], now - 1, now - 1, 10)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .entity_sources_missing_quote(1, &["episode"], now - 1, now + 1, 10)
            .unwrap()
            .len(),
        1
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// The entity list reports how many of an entity's mentions have no quote,
/// which is how the page can say a dossier is waiting on the backfill
/// instead of showing an unexplained synopsis.
#[test]
fn the_entity_list_counts_the_mentions_with_no_quote() {
    let (dir, store) = test_store("entity-unquoted");
    let now = 1_800_000_000_000i64;
    for (id, quote) in [("a1", "The bridge reopens in March."), ("a2", "")] {
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            published_ms: now,
            ..Default::default()
        };
        let m = EntityMention {
            entity_key: "mayor".into(),
            name: "Mayor".into(),
            kind: "person".into(),
            relation: "mentioned".into(),
            quote: quote.into(),
            source_kind: "article".into(),
            source_id: id.into(),
            published_ms: now,
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[m]).unwrap();
    }

    let rows = store.entities_list(1, "", 10).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].mentions, 2);
    assert_eq!(rows[0].sources, 2);
    assert_eq!(rows[0].unquoted, 1);

    // A library that is fully quoted reports zero, not a null or a count.
    let clean = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "a3".into(),
        state: "done".into(),
        published_ms: now,
        ..Default::default()
    };
    let quoted = EntityMention {
        entity_key: "governor".into(),
        name: "Governor".into(),
        kind: "person".into(),
        relation: "said".into(),
        quote: "I never said that.".into(),
        source_kind: "article".into(),
        source_id: "a3".into(),
        published_ms: now,
        ..Default::default()
    };
    store.source_analysis_put(1, &clean, &[quoted]).unwrap();
    let rows = store.entities_list(1, "governor", 10).unwrap();
    assert_eq!(rows[0].unquoted, 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A bare number stored by an older build is swept once at open: the ingest
/// rule only guards NEW material, and `entities_list` aggregates mentions,
/// so a dossier for `2027` survives every restart otherwise.
#[test]
fn opening_the_store_drops_a_number_stored_as_an_entity() {
    let (dir, store) = test_store("entity-numeric");
    let now = 1_800_000_000_000i64;
    for name in ["2027", "Porsche 911"] {
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: format!("a-{name}"),
            state: "done".into(),
            published_ms: now,
            ..Default::default()
        };
        let m = EntityMention {
            entity_key: name.to_lowercase(),
            name: name.into(),
            kind: "thing".into(),
            relation: "mentioned".into(),
            quote: "A sentence about it.".into(),
            source_kind: "article".into(),
            source_id: format!("a-{name}"),
            published_ms: now,
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[m]).unwrap();
    }
    assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);

    // Re-open the same file: the migration runs, the year goes, the car stays.
    drop(store);
    let db = dir.join("test.sqlite");
    let reopened = Store::open(&db).unwrap();
    let rows = reopened.entities_list(1, "", 10).unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].name, "Porsche 911");

    // Idempotent: a second open finds nothing to drop.
    drop(reopened);
    assert_eq!(Store::open(&db).unwrap().entities_list(1, "", 10).unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// "Rising" is a COMPARISON, not a ranking: a name that dominated last month
/// and one that just started appearing read identically inside one window.
#[test]
fn entity_movers_compare_this_window_with_the_one_before() {
    let (dir, store) = test_store("entity-movers");
    let now = 1_800_000_000_000i64;
    let week = 7 * 24 * 3600 * 1000i64;
    let mut put = |id: &str, key: &str, name: &str, published: i64| {
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            published_ms: published,
            ..Default::default()
        };
        let m = EntityMention {
            entity_key: key.into(),
            name: name.into(),
            kind: "thing".into(),
            relation: "mentioned".into(),
            source_kind: "article".into(),
            source_id: id.into(),
            published_ms: published,
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[m]).unwrap();
    };
    // Honda: three sources now against one before — the biggest gain.
    put("h1", "honda", "Honda Passport", now);
    put("h2", "honda", "Honda Passport", now - 3_600_000);
    put("h3", "honda", "Honda Passport", now - 7_200_000);
    put("h4", "honda", "Honda Passport", now - 8 * 24 * 3600 * 1000);
    // One more source this week, with a stance the card shows.
    store
        .source_analysis_put(
            1,
            &SourceAnalysis {
                source_kind: "article".into(),
                source_id: "h5".into(),
                state: "done".into(),
                published_ms: now,
                ..Default::default()
            },
            &[EntityMention {
                entity_key: "honda".into(),
                name: "Honda Passport".into(),
                kind: "thing".into(),
                relation: "mentioned".into(),
                stance: "positive".into(),
                source_kind: "article".into(),
                source_id: "h5".into(),
                published_ms: now,
                ..Default::default()
            }],
        )
        .unwrap();
    // Acme: new this week, with a smaller reach than Honda's.
    put("a1", "acme", "Acme Corp", now);
    put("a2", "acme", "Acme Corp", now - 3_600_000);
    // Civic: falling, so it is not a riser at all.
    put("c1", "civic", "Honda Civic", now);
    put("c2", "civic", "Honda Civic", now - 8 * 24 * 3600 * 1000);
    put("c3", "civic", "Honda Civic", now - 9 * 24 * 3600 * 1000);
    put("c4", "civic", "Honda Civic", now - 10 * 24 * 3600 * 1000);
    // Another profile's attention is not this profile's.
    store
        .source_analysis_put(
            2,
            &SourceAnalysis {
                source_kind: "article".into(),
                source_id: "p2".into(),
                state: "done".into(),
                published_ms: now,
                ..Default::default()
            },
            &[EntityMention {
                entity_key: "other".into(),
                name: "Other".into(),
                kind: "thing".into(),
                relation: "mentioned".into(),
                source_kind: "article".into(),
                source_id: "p2".into(),
                published_ms: now,
                ..Default::default()
            }],
        )
        .unwrap();

    let movers = store.entity_movers(1, week, now, 10).unwrap();
    assert_eq!(
        movers
            .iter()
            .map(|m| (m.key.as_str(), m.recent, m.previous, m.positive))
            .collect::<Vec<_>>(),
        vec![("honda", 4, 1, 1), ("acme", 2, 0, 0)]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// About says how much quote backfill is left, and the `asked` count only
/// covers sources that still HAVE a mention with no quote — an attempt on a
/// source the window no longer holds would otherwise read as progress.
#[test]
fn the_quote_progress_counts_only_sources_still_waiting() {
    let (dir, store) = test_store("entity-quote-progress");
    let now = 1_800_000_000_000i64;
    let mut put = |id: &str, published: i64| {
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            published_ms: published,
            ..Default::default()
        };
        let m = EntityMention {
            entity_key: "mayor".into(),
            name: "Mayor".into(),
            kind: "person".into(),
            relation: "mentioned".into(),
            quote: String::new(),
            source_kind: "article".into(),
            source_id: id.into(),
            published_ms: published,
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[m]).unwrap();
    };
    put("a1", now);
    put("a2", now);
    put("old", now - 40 * 24 * 3600 * 1000);

    let window = now - 30 * 24 * 3600 * 1000;
    let before = store.entity_quote_progress(1, window).unwrap();
    assert_eq!((before.missing, before.sources, before.asked), (2, 2, 0));

    // One asked (in the window), one asked long ago and outside it.
    store.entity_quote_attempt_set(1, "article", "a1", now).unwrap();
    store.entity_quote_attempt_set(1, "article", "old", now).unwrap();
    let after = store.entity_quote_progress(1, window).unwrap();
    assert_eq!((after.missing, after.sources, after.asked), (2, 2, 1));
    assert_eq!(after.last_ms, now);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A pill's count opens into the claims and citations behind it, and only
/// that verdict's rows come back.
#[test]
fn claim_verdict_list_returns_the_citations_behind_a_pill() {
    let (dir, store) = test_store("claim-list");
    store
        .source_analysis_put(
            1,
            &SourceAnalysis {
                source_kind: "article".into(),
                source_id: "a1".into(),
                state: "done".into(),
                title: "First drive".into(),
                outlet: "Car and Driver".into(),
                claims: vec!["The Passport is roomy.".into()],
                ..Default::default()
            },
            &[],
        )
        .unwrap();
    for (verdict, claim, snippet) in [
        ("corroborated", "The Passport is roomy.", "roomy cabin"),
        ("contradicted", "It seats four.", "seats seven"),
    ] {
        store
            .claim_check_put(
                1,
                "article",
                "a1",
                &ClaimCheck {
                    claim: claim.into(),
                    verdict: verdict.into(),
                    rationale: format!("{verdict} by another source"),
                    citations: vec![ClaimCitation {
                        source_kind: "article".into(),
                        source_id: "a2".into(),
                        title: "Second drive".into(),
                        outlet: "Motor Trend".into(),
                        snippet: snippet.into(),
                        url: None,
                    }],
                    generated_ms: 5,
                    ..Default::default()
                },
            )
            .unwrap();
    }

    // Both sides of the drill-down have a page to open: the checked story
    // and the story that backed the verdict.
    for (id, link) in [
        ("a1", "https://example.test/first"),
        ("a2", "https://example.test/second"),
    ] {
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO feed_articles (profile_id, article_id, feed_url, provider,
                   category, title, link, published_ms, fetched_ms)
                 VALUES (1, ?1, 'https://feed.test/rss', 'Feed', 'News', 'Story', ?2, 1, 1)",
                rusqlite::params![id, link],
            )
            .unwrap();
    }

    let rows = store.claim_checks_list(1, "corroborated", 10).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].claim, "The Passport is roomy.");
    assert_eq!(rows[0].source_title, "First drive");
    assert_eq!(rows[0].outlet, "Car and Driver");
    assert_eq!(rows[0].citations[0].outlet, "Motor Trend");
    assert_eq!(rows[0].citations[0].snippet, "roomy cabin");
    assert_eq!(rows[0].source_url.as_deref(), Some("https://example.test/first"));
    assert_eq!(
        rows[0].citations[0].url.as_deref(),
        Some("https://example.test/second")
    );
    assert!(store.claim_checks_list(1, "unverified", 10).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The scoreboard's per-outlet list rates each outlet on its OWN checks,
/// groups spellings case-insensitively, and leaves unnamed sources out.
#[test]
fn claim_outlet_summary_rates_each_outlet() {
    let (dir, store) = test_store("claim-outlets");
    let put = |id: &str, outlet: &str, checks: &[(&str, &str)]| {
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: id.into(),
                    state: "done".into(),
                    title: format!("{outlet} story"),
                    outlet: outlet.into(),
                    ..Default::default()
                },
                &[],
            )
            .unwrap();
        for (claim, verdict) in checks {
            store
                .claim_check_put(
                    1,
                    "article",
                    id,
                    &ClaimCheck {
                        claim: claim.to_string(),
                        verdict: verdict.to_string(),
                        generated_ms: 5,
                        ..Default::default()
                    },
                )
                .unwrap();
        }
    };
    put("d1", "Daily", &[("a", "corroborated"), ("b", "unverified")]);
    // The same outlet under another spelling is one row, not two.
    put("d2", "daily", &[("c", "contradicted")]);
    put("w1", "Weekly", &[("d", "corroborated")]);
    // A source nothing names cannot be rated.
    put("anon", "", &[("e", "corroborated")]);

    let rows = store.claim_outlet_summary(1, 8).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].outlet, "Daily");
    assert_eq!(
        (rows[0].corroborated, rows[0].contradicted, rows[0].unverified),
        (1, 1, 1)
    );
    assert_eq!(
        (rows[1].outlet.as_str(), rows[1].corroborated, rows[1].contradicted),
        ("Weekly", 1, 0)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// The dashboard's claims scoreboard counts verdicts and names the sources
/// nothing has checked yet — "unverified" is an answer, not a failure.
#[test]
fn claim_summary_counts_verdicts_and_unchecked_sources() {
    let (dir, store) = test_store("claim-summary");
    let now = 1_794_000_000_000i64;
    let with_claims = |id: &str, claims: &[&str]| SourceAnalysis {
        source_kind: "article".into(),
        source_id: id.into(),
        state: "done".into(),
        claims: claims.iter().map(|c| c.to_string()).collect(),
        ..Default::default()
    };
    store
        .source_analysis_put(1, &with_claims("a1", &["one", "two"]), &[])
        .unwrap();
    store
        .source_analysis_put(1, &with_claims("a2", &["three"]), &[])
        .unwrap();
    // A source with no claims is not "pending": there is nothing to check.
    store
        .source_analysis_put(
            1,
            &SourceAnalysis {
                source_kind: "article".into(),
                source_id: "a3".into(),
                state: "done".into(),
                ..Default::default()
            },
            &[],
        )
        .unwrap();
    for (claim, verdict) in [("one", "corroborated"), ("two", "unverified")] {
        store
            .claim_check_put(
                1,
                "article",
                "a1",
                &ClaimCheck {
                    claim: claim.into(),
                    verdict: verdict.into(),
                    generated_ms: now,
                    ..Default::default()
                },
            )
            .unwrap();
    }

    let summary = store.claim_check_summary(1).unwrap();
    assert_eq!(
        (summary.corroborated, summary.contradicted, summary.unverified),
        (1, 0, 1)
    );
    assert_eq!(summary.checked_sources, 1);
    assert_eq!(summary.pending_sources, 1);
    // Another profile has neither checks nor a queue of its own.
    assert_eq!(store.claim_check_summary(2).unwrap().pending_sources, 0);
    // The trend zero-fills every day and files today's checks in the last.
    let trend = store.claim_check_trend(1, now).unwrap();
    assert_eq!(trend.len(), 7);
    assert_eq!(trend[6].corroborated, 1);
    assert_eq!(trend[6].unverified, 1);
    assert_eq!(trend[0].corroborated, 0);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The page lists the outlets BELOW the profiling threshold too: three
/// profiles beside a library of hundreds of sources read as "three sources
/// processed" until the count each profile is measured against was visible.
#[test]
fn outlet_coverage_counts_every_outlet_and_flags_the_profiled_ones() {
    let (dir, store) = test_store("outlet-coverage");
    let article = |id: &str, outlet: &str| SourceAnalysis {
        source_kind: "article".into(),
        source_id: id.into(),
        state: "done".into(),
        title: format!("Story {id}"),
        outlet: outlet.into(),
        ..Default::default()
    };
    for i in 0..7 {
        store
            .source_analysis_put(1, &article(&format!("a{i}"), "Daily"), &[])
            .unwrap();
    }
    for i in 0..2 {
        store
            .source_analysis_put(1, &article(&format!("b{i}"), "Weekly"), &[])
            .unwrap();
    }
    for i in 0..3 {
        store
            .source_analysis_put(1, &article(&format!("c{i}"), "Monthly"), &[])
            .unwrap();
    }
    // Another profile's analyses are not this profile's coverage.
    store
        .source_analysis_put(2, &article("p2", "Other"), &[])
        .unwrap();
    store
        .outlet_profile_put(
            1,
            &OutletProfile {
                outlet: "Daily".into(),
                lean: "center".into(),
                sensationalism: "low".into(),
                sourcing: "strong".into(),
                confidence: "low".into(),
                rationale: "Plain reporting.".into(),
                evidence: vec!["Story a0".into()],
                sample_size: 7,
                model: Some("m".into()),
                generated_ms: 1,
            },
        )
        .unwrap();

    let rows = store.outlet_coverage(1).unwrap();
    let got: Vec<(&str, i64, bool)> = rows
        .iter()
        .map(|(outlet, n, profiled)| (outlet.as_str(), *n, *profiled))
        .collect();
    assert_eq!(
        got,
        vec![("Daily", 7, true), ("Monthly", 3, false), ("Weekly", 2, false)]
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// A bar is a count; the drill-down names what the count is made of, and
/// how much of the index each piece actually added. A failed analysis, a
/// piece of another outlet and another profile's rows are all absent.
#[test]
fn outlet_sources_names_the_pieces_behind_a_bar() {
    let (dir, store) = test_store("outlet-sources");
    let article = |id: &str, outlet: &str, published: i64| SourceAnalysis {
        source_kind: "article".into(),
        source_id: id.into(),
        state: "done".into(),
        title: format!("Story {id}"),
        outlet: outlet.into(),
        published_ms: published,
        ..Default::default()
    };
    let mention = |id: &str, name: &str| EntityMention {
        entity_key: name.to_lowercase(),
        name: name.into(),
        kind: "person".into(),
        relation: "mentioned".into(),
        source_kind: "article".into(),
        source_id: id.into(),
        ..Default::default()
    };
    store
        .source_analysis_put(
            1,
            &article("a1", "Daily", 2_000),
            &[mention("a1", "Jane Doe"), mention("a1", "John Roe")],
        )
        .unwrap();
    store
        .source_analysis_put(1, &article("a2", "Daily", 3_000), &[])
        .unwrap();
    store
        .source_analysis_put(1, &article("b1", "Weekly", 4_000), &[])
        .unwrap();
    // A FAILED analysis of that outlet is not a piece it contributed.
    let mut failed = article("bad", "Daily", 5_000);
    failed.state = "failed".into();
    store.source_analysis_put(1, &failed, &[]).unwrap();
    // Another profile's piece is not this profile's outlet.
    store
        .source_analysis_put(2, &article("p2", "Daily", 6_000), &[])
        .unwrap();

    let rows = store.outlet_sources(1, "Daily", 10).unwrap();
    let got: Vec<(&str, i64)> = rows
        .iter()
        .map(|r| (r.source_id.as_str(), r.entities))
        .collect();
    // Newest first, with the entities each piece added.
    assert_eq!(got, vec![("a2", 0), ("a1", 2)]);
    // The limit keeps the NEWEST pieces, and another outlet is its own list.
    assert_eq!(store.outlet_sources(1, "Daily", 1).unwrap()[0].source_id, "a2");
    assert!(store.outlet_sources(1, "Monthly", 10).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn outlet_profiles_round_trip_and_pending_honours_samples_and_staleness() {
    let (dir, store) = test_store("outlet-profiles");
    for i in 0..5 {
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: format!("a{i}"),
            state: "done".into(),
            outlet: "Daily".into(),
            title: format!("Story {i}"),
            ..Default::default()
        };
        store.source_analysis_put(1, &a, &[]).unwrap();
    }
    let few = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "b0".into(),
        state: "done".into(),
        outlet: "Tiny".into(),
        ..Default::default()
    };
    store.source_analysis_put(1, &few, &[]).unwrap();

    assert_eq!(store.outlets_pending_rating(1, 5, 0, 10).unwrap(), vec!["Daily".to_string()]);
    assert_eq!(store.outlet_samples(1, "Daily", 3).unwrap().len(), 3);

    let p = OutletProfile {
        outlet: "Daily".into(),
        lean: "center".into(),
        sensationalism: "low".into(),
        sourcing: "well-sourced".into(),
        confidence: "low".into(),
        rationale: "r".into(),
        evidence: vec!["Story 1".into()],
        sample_size: 5,
        model: Some("m".into()),
        generated_ms: 1000,
    };
    store.outlet_profile_put(1, &p).unwrap();
    let list = store.outlet_profiles_list(1).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].evidence, vec!["Story 1".to_string()]);

    assert!(store.outlets_pending_rating(1, 5, 500, 10).unwrap().is_empty());
    assert_eq!(store.outlets_pending_rating(1, 5, 2000, 10).unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn confirmed_aliases_merge_dossiers_and_never_chain() {
    let (dir, store) = test_store("entity-aliases");
    let a = |id: &str| SourceAnalysis {
        source_kind: "article".into(),
        source_id: id.into(),
        state: "done".into(),
        ..Default::default()
    };
    let m = |key: &str, name: &str| EntityMention {
        entity_key: key.into(),
        name: name.into(),
        kind: "org".into(),
        relation: "about".into(),
        ..Default::default()
    };
    store.source_analysis_put(1, &a("1"), &[m("fed", "Fed")]).unwrap();
    store
        .source_analysis_put(1, &a("2"), &[m("federal reserve", "Federal Reserve")])
        .unwrap();
    assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);

    store.entity_alias_set(1, "fed", "federal reserve").unwrap();
    let list = store.entities_list(1, "", 10).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].key, "federal reserve");
    assert_eq!(list[0].sources, 2);
    assert_eq!(store.entity_mentions_for(1, "federal reserve", 10).unwrap().len(), 2);

    assert!(store.entity_alias_set(1, "fed", "fed").is_err());
    store.entity_alias_set(1, "the fed", "fed").unwrap();
    assert!(store
        .entity_aliases_list(1)
        .unwrap()
        .contains(&("the fed".into(), "federal reserve".into())));

    store.entity_alias_remove(1, "fed").unwrap();
    assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);
    drop(dir);
}

#[test]
fn entity_analysis_round_trips_and_groups_by_key() {
    let (dir, store) = test_store("entities");
    let a = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "a1".into(),
        state: "done".into(),
        title: "Plan".into(),
        outlet: "Daily".into(),
        published_ms: 1000,
        synopsis: "About a plan.".into(),
        conclusions: vec!["Funding unclear".into()],
        intent: "inform".into(),
        tone: "neutral".into(),
        claims: vec![],
        model: Some("m".into()),
        error: None,
        updated_ms: 2000,
    };
    let m = |relation: &str, quote: &str| EntityMention {
        entity_key: "jane doe".into(),
        name: "Jane Doe".into(),
        kind: "person".into(),
        relation: relation.into(),
        quote: quote.into(),
        stance: "neutral".into(),
        ..Default::default()
    };
    store
        .source_analysis_put(1, &a, &[m("said", "We build."), m("about", "")])
        .unwrap();
    let got = store.source_analysis_get(1, "article", "a1").unwrap().unwrap();
    assert_eq!(got.synopsis, "About a plan.");
    assert_eq!(got.conclusions, vec!["Funding unclear".to_string()]);
    assert!(store.source_analysis_get(1, "article", "zz").unwrap().is_none());
    assert!(store.source_analysis_get(2, "article", "a1").unwrap().is_none());

    let list = store.entities_list(1, "", 10).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].mentions, 2);
    assert_eq!(list[0].sources, 1);
    assert_eq!(store.entities_list(1, "nobody", 10).unwrap().len(), 0);
    assert_eq!(store.entity_mentions_for(1, "jane doe", 10).unwrap().len(), 2);

    // Re-analysis replaces the mentions rather than appending.
    store.source_analysis_put(1, &a, &[m("said", "Again.")]).unwrap();
    assert_eq!(store.entity_mentions_for(1, "jane doe", 10).unwrap().len(), 1);
    assert!(store.articles_pending_analysis(1, 0, 0, 10).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// The backlog is the analyser's own pick list, COUNTED: an article in the
/// window with no analysis, plus one whose failure is old enough to be
/// retried — and never one outside the window, because no pass will ever walk
/// it and pricing it would make About's estimate a lie.
#[test]
fn the_backlog_counts_exactly_what_the_analyser_would_pick_up() {
    let (dir, store) = test_store("entity-analysis-backlog");
    let now = now_ms();
    let window = now - 30 * 24 * 3_600_000;
    let retry = now - 6 * 3_600_000;
    store
        .feed_articles_upsert(
            1,
            &[
                article("a", "News", "npr", now),
                article("b", "News", "bbc", now),
                article("old", "News", "verge", window - 1),
            ],
        )
        .unwrap();
    // Two in the window are unread; the third sits outside the analyser's own
    // window, so it is not work anyone can pick up.
    assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 2);

    let put = |id: &str, state: &str, at: i64| {
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: id.into(),
                    state: state.into(),
                    title: "News".into(),
                    outlet: "NPR".into(),
                    published_ms: at,
                    synopsis: "A story.".into(),
                    conclusions: vec![],
                    intent: String::new(),
                    tone: String::new(),
                    claims: vec![],
                    model: None,
                    error: None,
                    updated_ms: at,
                },
                &[],
            )
            .unwrap();
    };
    put("a", "done", now);
    assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 1);
    // A FRESH failure is parked, not queued: the picker will not ask again for
    // six hours, so neither does the backlog.
    put("b", "failed", now);
    assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 0);
    // Past the retry window it counts again, exactly as the picker re-picks it.
    put("b", "failed", retry - 1);
    assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 1);
    // Another profile has read nothing and owes nothing.
    assert_eq!(store.entity_analysis_backlog(2, window, retry).unwrap(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

/// The About sparkline reads `source_analysis` itself, so a seeded week of
/// finished analyses has to come back as one bar a DAY — oldest first, and a
/// day with nothing absent rather than a zero the caller cannot tell from a
/// day nobody looked at. Nothing else stores a rate, so this query IS the
/// trend.
#[test]
fn a_seeded_week_of_analyses_reads_back_one_bar_a_day() {
    let (dir, store) = test_store("entity-analysis-daily");
    let now = now_ms();
    let day = 86_400_000i64;
    let today = now / day * day;
    store
        .feed_articles_upsert(
            1,
            &[
                article("a", "News", "npr", now),
                article("b", "News", "bbc", now),
                article("c", "News", "verge", now),
            ],
        )
        .unwrap();
    for (id, at) in [("a", today + 60_000), ("b", today - day), ("c", today - day)] {
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: id.into(),
                    state: "done".into(),
                    title: "News".into(),
                    outlet: "NPR".into(),
                    published_ms: at,
                    synopsis: "A story.".into(),
                    conclusions: vec![],
                    intent: String::new(),
                    tone: String::new(),
                    claims: vec![],
                    model: Some("m".into()),
                    error: None,
                    updated_ms: at,
                },
                &[],
            )
            .unwrap();
    }
    let bars = store.entity_analysis_daily(1, 7, now).unwrap();
    assert_eq!(bars.len(), 2, "a day with nothing is absent: {bars:?}");
    assert_eq!(bars.iter().map(|(_, n)| *n).sum::<i64>(), 3);
    assert_eq!(bars.first().unwrap().1, 2, "oldest first: {bars:?}");
    assert_eq!(bars.last().unwrap().1, 1, "today's bar: {bars:?}");
    let _ = std::fs::remove_dir_all(dir);
}

/// A failed analysis is parked for the retry window and contributes nothing
/// to the index meanwhile, so the page needs it NAMED — otherwise a stalled
/// analyser and a library with no new stories look identical.
#[test]
fn the_index_reports_the_analyses_it_could_not_finish() {
    let (dir, store) = test_store("entity-analysis-health");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let failed = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "a1".into(),
        state: "failed".into(),
        title: "A story".into(),
        model: Some("qwen2.5-coder-8k:latest".into()),
        error: Some("did not answer within 900 s of analysis work".into()),
        updated_ms: now,
        ..Default::default()
    };
    store.source_analysis_put(1, &failed, &[]).unwrap();

    let window = now - 6 * 3600 * 1000;
    let health = store.entity_analysis_health(1, window).unwrap();
    assert_eq!(health.failed, 1);
    assert_eq!(health.last_ms, now);
    assert_eq!(health.model, "qwen2.5-coder-8k:latest");
    assert!(health.last_error.contains("did not answer"));

    // A failure older than the retry window is no longer blocking anything.
    let stale = SourceAnalysis {
        updated_ms: now - 7 * 3600 * 1000,
        ..failed.clone()
    };
    store.source_analysis_put(1, &stale, &[]).unwrap();
    let health = store.entity_analysis_health(1, window).unwrap();
    assert_eq!(health.failed, 0);
    assert_eq!(health.last_ms, 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn the_briefing_lists_what_the_window_names_with_one_point_per_source() {
    let (dir, store) = test_store("entity-briefing");
    let now = now_ms();
    let day = 24 * 3600 * 1000;
    let article = |id: &str, published: i64, synopsis: &str| SourceAnalysis {
        source_kind: "article".into(),
        source_id: id.into(),
        state: "done".into(),
        title: format!("Story {id}"),
        outlet: "Daily".into(),
        published_ms: published,
        synopsis: synopsis.into(),
        ..Default::default()
    };
    let m = |key: &str, name: &str, relation: &str, quote: &str| EntityMention {
        entity_key: key.into(),
        name: name.into(),
        kind: "person".into(),
        relation: relation.into(),
        quote: quote.into(),
        ..Default::default()
    };
    // Two sources today name Jane Doe (one of them twice), one names a
    // shop with no quotable sentence, and one named an old name a month ago.
    store
        .source_analysis_put(
            1,
            &article("t1", now - 1_000, "A budget deal."),
            &[
                m("jane doe", "Jane Doe", "said", "We build the bridge."),
                m("jane doe", "Jane Doe", "about", ""),
            ],
        )
        .unwrap();
    store
        .source_analysis_put(
            1,
            &article("t2", now - 2_000, "A vote is coming."),
            &[m("jane doe", "Jane Doe", "said", "The vote is Tuesday.")],
        )
        .unwrap();
    store
        .source_analysis_put(
            1,
            &article("t3", now - 3_000, "A shop opens. It sells tools."),
            &[m("tool shop", "Tool Shop", "mentioned", "")],
        )
        .unwrap();
    store
        .source_analysis_put(
            1,
            &article("old", now - 30 * day, "An old story."),
            &[m("old name", "Old Name", "said", "Long ago.")],
        )
        .unwrap();

    let briefing = store.entity_briefing(1, 7, 10, 2).unwrap();
    assert_eq!(briefing.window_days, 7);
    let names: Vec<&str> = briefing.entities.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["Jane Doe", "Tool Shop"], "the window drops last month's name");

    let jane = &briefing.entities[0];
    assert_eq!(jane.mentions, 3, "window counts include the second mention in t1");
    assert_eq!(jane.sources, 2);
    assert_eq!(jane.points.len(), 2, "one point per source, newest first");
    assert_eq!(jane.points[0].quote, "We build the bridge.");
    assert_eq!(jane.points[0].source_title, "Story t1");
    assert_eq!(jane.points[1].quote, "The vote is Tuesday.");
    assert!(jane.points.iter().all(|p| p.synopsis.is_empty()), "a quote needs no stand-in");

    let shop = &briefing.entities[1];
    assert_eq!(shop.points.len(), 1);
    assert!(shop.points[0].quote.is_empty());
    assert_eq!(
        shop.points[0].synopsis, "A shop opens.",
        "a mention with no quote says what its source is about"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn an_unfiled_entity_is_asked_once_and_a_refusal_is_remembered() {
    let (dir, store) = test_store("entity-category");
    let a = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "a1".into(),
        state: "done".into(),
        title: "Passport reviewed".into(),
        outlet: "Daily".into(),
        published_ms: 1000,
        synopsis: "About a car.".into(),
        ..Default::default()
    };
    let m = |key: &str, name: &str, category: &str| EntityMention {
        entity_key: key.into(),
        name: name.into(),
        kind: "thing".into(),
        category: category.into(),
        quote: "The Honda Passport is easy to live with.".into(),
        ..Default::default()
    };
    store
        .source_analysis_put(
            1,
            &a,
            &[m("honda passport", "Honda Passport", "Automobile")],
        )
        .unwrap();

    // A fresh analysis already filed its entities: nothing to ask.
    assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
    assert_eq!(
        store.entities_list(1, "honda", 10).unwrap()[0].category.as_deref(),
        Some("Automobile")
    );

    // A mention stored BEFORE categories existed reads NULL — "never asked".
    store
        .conn
        .lock()
        .unwrap()
        .execute("UPDATE entity_mentions SET category=NULL", [])
        .unwrap();
    let missing = store.entities_missing_category(1, 10).unwrap();
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].0, "honda passport");
    assert_eq!(missing[0].1, "thing");
    assert!(missing[0].3.contains("Honda Passport"), "a quote gives the question context");

    // Filing with NO label records that the question was asked, so a model
    // that cannot place an entity is never asked about it again.
    assert_eq!(
        store
            .entity_category_set(1, "honda passport", "thing", "")
            .unwrap(),
        1
    );
    assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_legacy_mention_is_unfiled_until_the_backfill_answers() {
    // A real upgrade path: the table existed for months before `category`
    // did, and the additive ALTER must leave those rows asking to be filed
    // (NULL) rather than looking answered.
    let dir = test_dir("entity-category-legacy");
    let db_path = dir.join("test.sqlite");
    let legacy = Connection::open(&db_path).expect("create legacy database");
    legacy
        .execute_batch(
            "CREATE TABLE entity_mentions (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               profile_id INTEGER NOT NULL DEFAULT 1,
               source_kind TEXT NOT NULL,
               source_id TEXT NOT NULL,
               entity_key TEXT NOT NULL,
               name TEXT NOT NULL,
               kind TEXT NOT NULL,
               relation TEXT NOT NULL,
               by_whom TEXT NOT NULL DEFAULT '',
               quote TEXT NOT NULL DEFAULT '',
               stance TEXT NOT NULL DEFAULT '',
               published_ms INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO entity_mentions
               (source_kind, source_id, entity_key, name, kind, relation, quote)
             VALUES ('article','a1','honda passport','Honda Passport','thing','mentioned',
                     'The Honda Passport is easy to live with.');",
        )
        .unwrap();
    drop(legacy);
    {
        let store = Store::open(&db_path).expect("open the migrated store");
        let missing = store.entities_missing_category(1, 10).unwrap();
        assert_eq!(missing.len(), 1, "an old mention is NULL: never asked");
        assert_eq!(missing[0].0, "honda passport");
        assert_eq!(
            store
                .entity_category_set(1, "honda passport", "thing", "Automobile")
                .unwrap(),
            1
        );
        assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
        assert_eq!(
            store.entities_list(1, "honda", 10).unwrap()[0].category.as_deref(),
            Some("Automobile")
        );
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn music_album_and_artwork_metadata_survive_reopen() {
    let dir = test_dir("music-metadata");
    let db_path = dir.join("test.sqlite");
    let legacy = Connection::open(&db_path).expect("create legacy database");
    legacy
        .execute_batch(
            "CREATE TABLE music_tracks (
               id TEXT PRIMARY KEY,
               title TEXT NOT NULL,
               artist TEXT NOT NULL DEFAULT '',
               album TEXT,
               station TEXT,
               file_path TEXT NOT NULL,
               duration_seconds INTEGER NOT NULL DEFAULT 0,
               source_capture TEXT,
               first_heard_ms INTEGER NOT NULL,
               last_heard_ms INTEGER NOT NULL,
               heard_count INTEGER NOT NULL DEFAULT 1
             )",
        )
        .unwrap();
    drop(legacy);
    {
        let store = Store::open(&db_path).expect("open test store");
        let track = MusicTrack {
            id: "queen-under-pressure".into(),
            title: "Under Pressure".into(),
            artist: "Queen".into(),
            album: None,
            artwork_url: None,
            station: Some("KBAQ".into()),
            file_path: "/music/Queen/Under Pressure.m4a".into(),
            duration_seconds: 245,
            source_capture: None,
            first_heard_ms: 1,
            last_heard_ms: 1,
            heard_count: 1,
        };
        assert!(store.music_track_add(&track).unwrap());
        store
            .music_track_metadata_set(
                &track.id,
                Some("Hot Space"),
                Some("https://artwork.example/cover.jpg"),
            )
            .unwrap();
    }

    let store = Store::open(&db_path).expect("reopen test store");
    let track = store
        .music_track_get("queen-under-pressure")
        .unwrap()
        .expect("stored song");
    assert_eq!(track.album.as_deref(), Some("Hot Space"));
    assert_eq!(
        track.artwork_url.as_deref(),
        Some("https://artwork.example/cover.jpg")
    );
}

#[test]
fn playlists_span_artists_persist_and_prune_with_tracks() {
    let dir = test_dir("music-playlists");
    let db_path = dir.join("test.sqlite");
    let mk = |id: &str, artist: &str| MusicTrack {
        id: id.into(),
        title: id.into(),
        artist: artist.into(),
        album: None,
        artwork_url: None,
        station: None,
        file_path: format!("/music/{id}.m4a"),
        duration_seconds: 1,
        source_capture: None,
        first_heard_ms: 1,
        last_heard_ms: 1,
        heard_count: 1,
    };
    {
        let store = Store::open(&db_path).unwrap();
        store.music_track_add(&mk("a", "Queen")).unwrap();
        store.music_track_add(&mk("b", "ABBA")).unwrap();
        store.music_playlist_create("pl-1", "Road trip", 10).unwrap();
        store.music_playlist_track_set("pl-1", "a", true, 11).unwrap();
        store.music_playlist_track_set("pl-1", "b", true, 12).unwrap();
        store.music_playlist_track_set("pl-1", "b", true, 13).unwrap();
        store.music_playlist_track_set("favorites", "a", true, 14).unwrap();
        assert!(store.music_playlist_track_set("nope", "a", true, 15).is_err());
        assert!(store.music_playlist_delete("favorites").is_err());
    }
    let store = Store::open(&db_path).unwrap();
    let lists = store.music_playlists_list().unwrap();
    assert_eq!(lists[0].id, "favorites");
    assert_eq!(lists[0].track_ids, vec!["a"]);
    assert_eq!(lists[1].track_ids, vec!["a", "b"]);
    store.music_track_delete("a").unwrap();
    let lists = store.music_playlists_list().unwrap();
    assert!(lists[0].track_ids.is_empty());
    assert_eq!(lists[1].track_ids, vec!["b"]);
    store.music_playlist_track_set("pl-1", "b", false, 16).unwrap();
    store.music_playlist_delete("pl-1").unwrap();
    assert_eq!(store.music_playlists_list().unwrap().len(), 1);
}

fn dvr_row(id: &str, program_id: i64, start: i64) -> DvrSchedule {
    DvrSchedule {
        id: id.into(),
        station_id: "CMT.us".into(),
        program_id,
        show_title: "Reba".into(),
        episode_title: None,
        description: None,
        channel_name: "CMT".into(),
        stream_url: "http://example.invalid/reba.m3u8".into(),
        start_time_ms: start,
        end_time_ms: start + 30 * 60_000,
        created_at_ms: start - 60_000,
        status: "scheduled".into(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    }
}

/// One airing is one row, whatever id shape booked it. The stored guide
/// has no program id, so auto-record and the MCP tool mint the airing's
/// own start as `program_id` while the web scheduler keeps the guide's —
/// keying the duplicate check on it let a single airing exist twice, and
/// both rows then recorded the same minutes into two parts (bench
/// 2026-10-30: two continuations of one Reba airing, 51 MB each, written
/// at the same instant).
#[test]
fn one_airing_is_one_row_whatever_booked_it() {
    let (_dir, store) = test_store("dvr-airing-identity");
    let start = 1_793_382_900_000_i64;
    // The web scheduler's id shape and the start-stamp shape side by side.
    assert!(store
        .dvr_schedule(&dvr_row("CMT.us:1234:1793382900000", 1234, start))
        .unwrap());
    assert!(
        !store
            .dvr_schedule(&dvr_row("CMT.us:1793382900000:1793382900000", start, start))
            .unwrap(),
        "the same airing is already covered"
    );
    assert_eq!(store.dvr_list().unwrap().len(), 1);
    // Re-putting the SAME id is still a status transition, not a refusal.
    let mut same = dvr_row("CMT.us:1234:1793382900000", 1234, start);
    same.status = "recording".into();
    assert!(store.dvr_schedule(&same).unwrap());
    // A cancelled row covers nothing, and a different start is another
    // airing of the same show.
    store
        .dvr_set_status("CMT.us:1234:1793382900000", "cancelled", None)
        .unwrap();
    assert!(store
        .dvr_schedule(&dvr_row("CMT.us:1793382900000:1793382900000", start, start))
        .unwrap());
    assert!(store
        .dvr_schedule(&dvr_row("CMT.us:9999:1793411700000", 9999, start + 86_400_000))
        .unwrap());
    assert_eq!(store.dvr_list().unwrap().len(), 3);
}

/// The UI list keeps every live row however old it is, and caps the
/// finished history — the scheduler re-reads it every 5 s and the whole
/// table cost 1.1 MB per read on the bench.
#[test]
fn the_ui_schedule_list_keeps_live_rows_and_caps_history() {
    let (_dir, store) = test_store("dvr-ui-list");
    let now = 1_793_382_900_000_i64;
    // Live but ancient: the cap must not hide an airing that will record.
    let mut live = dvr_row("OLD.us:1:1000", 1, now - 400 * 86_400_000);
    live.status = "scheduled".into();
    assert!(store.dvr_schedule(&live).unwrap());
    for i in 0..(Store::DVR_UI_HISTORY_ROWS + 5) {
        let mut row = dvr_row(&format!("HIST.us:{i}:{i}"), i, now - i * 3_600_000);
        row.status = "completed".into();
        assert!(store.dvr_schedule(&row).unwrap());
    }
    assert_eq!(
        store.dvr_list().unwrap().len(),
        Store::DVR_UI_HISTORY_ROWS as usize + 6,
        "the engine still sees every row"
    );
    let ui = store.dvr_list_for_ui().unwrap();
    assert_eq!(
        ui.len(),
        Store::DVR_UI_HISTORY_ROWS as usize + 1,
        "the cap, plus the live row no cap may drop"
    );
    assert!(
        ui.iter().any(|r| r.id == "OLD.us:1:1000"),
        "a live row older than the whole history is still listed"
    );
    assert!(!ui.iter().any(|r| r.id == format!(
        "HIST.us:{}:{}",
        Store::DVR_UI_HISTORY_ROWS + 4,
        Store::DVR_UI_HISTORY_ROWS + 4
    )), "the oldest finished row is past the cap");
}

/// Cancelling a series cancels the airings it booked — and only those.
///
/// Turning a rule off used to stop it booking NEW airings while the
/// episodes already in the queue still recorded, so "cancel this series"
/// left recordings the user thought they had cancelled.
#[test]
fn turning_a_series_off_cancels_its_booked_airings() {
    let (_dir, store) = test_store("dvr-series-cancel");
    let now = 1_793_382_900_000_i64;
    let mut first = dvr_row("CMT.us:1:1000", 1, now + 3_600_000);
    first.series_key = Some("CMT.us::Reba".into());
    assert!(store.dvr_schedule(&first).unwrap());
    let mut second = dvr_row("CMT.us:2:2000", 2, now + 7_200_000);
    second.series_key = Some("CMT.us::Reba".into());
    assert!(store.dvr_schedule(&second).unwrap());
    // Another rule's airing, a hand-scheduled airing, and a capture already
    // running are none of this press's business.
    let mut other = dvr_row("CMT.us:3:3000", 3, now + 10_800_000);
    other.series_key = Some("CMT.us::FBI".into());
    assert!(store.dvr_schedule(&other).unwrap());
    assert!(store
        .dvr_schedule(&dvr_row("CMT.us:4:4000", 4, now + 14_400_000))
        .unwrap());
    let mut live = dvr_row("CMT.us:5:5000", 5, now + 1_800_000);
    live.series_key = Some("CMT.us::Reba".into());
    live.status = "recording".into();
    assert!(store.dvr_schedule(&live).unwrap());

    assert_eq!(store.dvr_cancel_series("CMT.us::Reba").unwrap(), 2);
    let rows = store.dvr_list().unwrap();
    let status = |id: &str| {
        rows.iter()
            .find(|r| r.id == id)
            .map(|r| r.status.clone())
            .unwrap_or_default()
    };
    assert_eq!(status("CMT.us:1:1000"), "cancelled");
    assert_eq!(status("CMT.us:2:2000"), "cancelled");
    assert_eq!(status("CMT.us:3:3000"), "scheduled", "another series keeps its airings");
    assert_eq!(status("CMT.us:4:4000"), "scheduled", "a hand-booked airing has no series key");
    assert_eq!(
        status("CMT.us:5:5000"),
        "recording",
        "a capture in flight is stopped from its own row, not by a series press"
    );
    // A second press is a real answer: nothing left to cancel.
    assert_eq!(store.dvr_cancel_series("CMT.us::Reba").unwrap(), 0);
}

/// A starred BROADCAST station is its own namespace. The IPTV page stars
/// broadcast and internet channels in one grid, so `@SD` mints used to be
/// written as kind `iptv` beside catalog ids — a query for "my internet
/// channels" then answered with ids the catalog cannot resolve (bench
/// 2026-10-28: 71 of 244 `iptv` rows), and the guide-coverage panel
/// counted them as matches that failed.
#[test]
fn broadcast_station_ids_move_out_of_the_iptv_namespace() {
    let dir = test_dir("favorites-broadcast");
    let path = dir.join("test.sqlite");
    {
        let store = Store::open(&path).expect("open");
        // A broadcast mint, a catalog station, a Canadian mint, and one
        // station a re-star left in BOTH kinds.
        for (kind, id) in [
            ("iptv", "KNXVDT.us@SD"),
            ("iptv", "CNN.us"),
            ("iptv", "KTVWDT.ca@SD"),
            ("iptv", "KASWDT3.us@SD"),
            ("broadcast", "KASWDT3.us@SD"),
        ] {
            store.favorite_set(1, kind, id, None, true).unwrap();
        }
    }
    // Re-opening runs the migrations, exactly as a relaunch does.
    let store = Store::open(&path).expect("reopen");
    let iptv: Vec<String> = store
        .favorites_list(1, "iptv")
        .unwrap()
        .into_iter()
        .map(|f| f.station_id)
        .collect();
    let mut broadcast: Vec<String> = store
        .favorites_list(1, "broadcast")
        .unwrap()
        .into_iter()
        .map(|f| f.station_id)
        .collect();
    assert_eq!(
        iptv,
        vec!["CNN.us".to_string()],
        "only the catalog station stays an internet channel"
    );
    broadcast.sort();
    assert_eq!(
        broadcast,
        vec![
            "KASWDT3.us@SD".to_string(),
            "KNXVDT.us@SD".to_string(),
            "KTVWDT.ca@SD".to_string(),
        ],
        "every capture-station id lands in the broadcast namespace, once"
    );
    // Idempotent: the next launch must not move anything again.
    drop(store);
    let store = Store::open(&path).expect("reopen again");
    assert_eq!(store.favorites_list(1, "broadcast").unwrap().len(), 3);
    assert_eq!(store.favorites_list(1, "iptv").unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Wikimedia lookups round-trip through the per-profile cache, the TTL
/// is honoured on read (an expired row is dropped, never served), and
/// one profile's cache is invisible to another.
#[test]
fn wiki_cache_round_trip_ttl_and_profile_isolation() {
    let (_dir, store) = test_store("wiki-cache");
    let day = 24 * 60 * 60 * 1000_i64;

    assert!(store
        .wiki_cache_get(1, "station:radio:kjzz", day)
        .unwrap()
        .is_none());
    store
        .wiki_cache_put(1, "station:radio:kjzz", r#"{"title":"KJZZ (FM)"}"#)
        .unwrap();
    assert_eq!(
        store
            .wiki_cache_get(1, "station:radio:kjzz", day)
            .unwrap()
            .as_deref(),
        Some(r#"{"title":"KJZZ (FM)"}"#)
    );
    // Another profile must not see it.
    assert!(store
        .wiki_cache_get(2, "station:radio:kjzz", day)
        .unwrap()
        .is_none());

    // Age the row past the TTL: the read deletes it and reports a miss.
    {
        let conn = store.conn.lock().unwrap();
        conn.execute(
            "UPDATE wiki_cache SET fetched_at_ms = ?1 WHERE profile_id = 1",
            rusqlite::params![now_ms() - 2 * day],
        )
        .unwrap();
    }
    assert!(store
        .wiki_cache_get(1, "station:radio:kjzz", day)
        .unwrap()
        .is_none());
    {
        let conn = store.conn.lock().unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM wiki_cache", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "an expired row is deleted on read");
    }

    // A fresh write replaces the payload (upsert, not a second row).
    store
        .wiki_cache_put(1, "station:radio:kjzz", "one")
        .unwrap();
    store
        .wiki_cache_put(1, "station:radio:kjzz", "two")
        .unwrap();
    assert_eq!(
        store
            .wiki_cache_get(1, "station:radio:kjzz", day)
            .unwrap()
            .as_deref(),
        Some("two")
    );
}

/// A capture's outcome survives the index upsert (reconcile/finalize
/// re-insert the same path), and the if-unset variant never overwrites a
/// verdict a live session already recorded.
#[test]
fn recording_status_round_trip_and_if_unset() {
    let (_dir, store) = test_store("recording-status");
    store
        .recordings_upsert(
            "/rec/Show_1.mp4",
            "iptv",
            Some("Show"),
            Some("CH"),
            "2026-10-20T12:00:00Z",
            599,
            58_910_673,
            "mp4",
        )
        .expect("upsert");

    // A fresh row has no verdict until a session records one.
    let rows = store.recordings_list(10).expect("list");
    assert_eq!(rows.len(), 1);
    assert!(rows[0].status.is_none());
    assert!(rows[0].error.is_none());

    store
        .recordings_mark_status(
            "/rec/Show_1.mp4",
            "failed",
            Some("Failed to resolve hostname"),
        )
        .expect("mark failed");

    // Re-indexing the file must not clear the verdict.
    store
        .recordings_upsert(
            "/rec/Show_1.mp4",
            "iptv",
            None,
            None,
            "2026-10-20T12:00:00Z",
            599,
            58_910_673,
            "mp4",
        )
        .expect("re-upsert");
    let rows = store.recordings_list(10).expect("list after re-upsert");
    assert_eq!(rows[0].status.as_deref(), Some("failed"));
    assert_eq!(rows[0].error.as_deref(), Some("Failed to resolve hostname"));

    // The startup backfill must not overrule the session's verdict.
    store
        .recordings_mark_status_if_unset("/rec/Show_1.mp4", "interrupted", Some("ended early"))
        .expect("if-unset on a decided row");
    let rows = store.recordings_list(10).expect("list after if-unset");
    assert_eq!(rows[0].status.as_deref(), Some("failed"));

    // …but it does speak for a row nobody indexed the outcome of.
    store
        .recordings_upsert(
            "/rec/Show_2.mp4",
            "iptv",
            None,
            None,
            "2026-10-20T13:00:00Z",
            30,
            1024,
            "mp4",
        )
        .expect("upsert 2");
    store
        .recordings_mark_status_if_unset("/rec/Show_2.mp4", "interrupted", Some("ended early"))
        .expect("if-unset on a fresh row");
    let rows = store.recordings_list(10).expect("list 2");
    let stub = rows
        .iter()
        .find(|r| r.file_path == "/rec/Show_2.mp4")
        .expect("row 2");
    assert_eq!(stub.status.as_deref(), Some("interrupted"));
}

/// End-to-end round trip of the About tab's station-mapping workflow:
/// save → list → re-save (upsert) → delete by station id.
#[test]
fn station_mapping_round_trip() {
    let (_dir, store) = test_store("mapping-round-trip");

    // Save with an explicit channel name; list returns it intact.
    store
        .station_mapping_put(
            "rf8-program3",
            "PBS.us",
            "http://127.0.0.1:8081/client-api/iptv/atsc/8/3",
            Some("AZ PBS"),
            "manual",
        )
        .expect("put mapping");
    store
        .station_mapping_put(
            "rf31-program3",
            "IONTV.us",
            "http://127.0.0.1:8081/client-api/iptv/atsc/31/3",
            None,
            "manual",
        )
        .expect("put mapping");

    let mappings = store.station_mappings_list().expect("list mappings");
    assert_eq!(mappings.len(), 2);
    // Oldest first, matching the old jar's listing order.
    assert_eq!(mappings[0].scanned_channel_id, "rf8-program3");
    assert_eq!(mappings[0].station_id, "PBS.us");
    assert_eq!(mappings[0].channel_name.as_deref(), Some("AZ PBS"));
    assert_eq!(mappings[0].confidence, "manual");
    assert_eq!(mappings[1].station_id, "IONTV.us");
    assert!(mappings[1].channel_name.is_none());
    assert!(mappings[0].created_at_ms > 0);

    // Re-saving the same scanned channel updates in place (upsert),
    // keeping one row per channel rather than appending a duplicate.
    store
        .station_mapping_put(
            "rf8-program3",
            "KPHZ-DT.us",
            "http://127.0.0.1:8081/client-api/iptv/atsc/8/3",
            None,
            "manual",
        )
        .expect("re-put mapping");
    let after_upsert = store.station_mappings_list().expect("list after upsert");
    assert_eq!(after_upsert.len(), 2);
    let pbs = after_upsert
        .iter()
        .find(|m| m.scanned_channel_id == "rf8-program3")
        .expect("upserted row still present");
    assert_eq!(pbs.station_id, "KPHZ-DT.us");
    // channel_name was not provided on the update → cleared (excluded.*).
    assert!(pbs.channel_name.is_none());

    // Delete removes every mapping for the station id and leaves the
    // other station untouched.
    store.station_mapping_delete("KPHZ-DT.us").expect("delete");
    let after_delete = store.station_mappings_list().expect("list after delete");
    assert_eq!(after_delete.len(), 1);
    assert_eq!(after_delete[0].station_id, "IONTV.us");

    // Deleting an unknown station id is a no-op, not an error.
    store
        .station_mapping_delete("no-such-station")
        .expect("delete unknown");
    assert_eq!(store.station_mappings_list().unwrap().len(), 1);
}

/// Rows survive an app restart (WAL journal + IF NOT EXISTS schema),
/// which is what makes the mapping table a real local database.
#[test]
fn station_mapping_persists_across_reopen() {
    let dir = test_dir("mapping-reopen");
    {
        let store = Store::open(&dir.join("test.sqlite")).expect("open");
        store
            .station_mapping_put(
                "rf33-program4",
                "Nosey.us",
                "http://127.0.0.1:8081/client-api/iptv/atsc/33/4",
                None,
                "manual",
            )
            .expect("put");
    }
    let store = Store::open(&dir.join("test.sqlite")).expect("reopen");
    let mappings = store.station_mappings_list().expect("list after reopen");
    assert_eq!(mappings.len(), 1);
    assert_eq!(mappings[0].station_id, "Nosey.us");
}

/// End-to-end round trip of the OTA radio scan workflow: scan finds
/// stations → upsert → rename → re-scan preserves the rename → delete.
#[test]
fn ota_radio_stations_round_trip() {
    let (_dir, store) = test_store("ota-radio-round-trip");

    store
        .ota_radio_stations_upsert(&[
            OtaRadioStation {
                frequency_khz: 101_100,
                name: None,
                rds_ps: Some("KUPDFM".into()),
                signal_score: 62,
                hd: false,
                lang: None,
                band: "fm".into(),
                created_at_ms: 1,
                last_seen_at_ms: 1,
            },
            OtaRadioStation {
                frequency_khz: 89_500,
                name: None,
                rds_ps: None,
                signal_score: 40,
                hd: false,
                lang: Some("translate".into()),
                band: "fm".into(),
                created_at_ms: 1,
                last_seen_at_ms: 1,
            },
        ])
        .expect("upsert stations");

    // Strongest first, then frequency.
    let listed = store.ota_radio_stations_list().expect("list");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].frequency_khz, 101_100);
    assert_eq!(listed[0].rds_ps.as_deref(), Some("KUPDFM"));
    assert_eq!(listed[1].lang.as_deref(), Some("translate"));

    // Manual rename sticks, even though the name started as RDS.
    assert!(store
        .ota_radio_station_rename(101_100, "KUPD 101.1")
        .expect("rename"));

    // Re-scan at the same frequency: upsert refreshes signal/RDS but the
    // manual name wins (scan only fills name when it IS NULL).
    store
        .ota_radio_stations_upsert(&[OtaRadioStation {
            frequency_khz: 101_100,
            name: Some("KUPDFM".into()),
            rds_ps: Some("KUPDFM".into()),
            signal_score: 70,
            hd: false,
            lang: None,
            band: "fm".into(),
            created_at_ms: 2,
            last_seen_at_ms: 2,
        }])
        .expect("re-upsert");
    let after_rescan = store.ota_radio_stations_list().expect("list after rescan");
    assert_eq!(after_rescan.len(), 2, "re-scan must not duplicate");
    let kup = after_rescan
        .iter()
        .find(|s| s.frequency_khz == 101_100)
        .expect("station still present");
    assert_eq!(kup.name.as_deref(), Some("KUPD 101.1"), "rename preserved");
    assert_eq!(kup.signal_score, 70, "signal refreshed");

    // Renaming an unknown frequency reports false; deleting one is a
    // clean no-op.
    assert!(!store
        .ota_radio_station_rename(999_999, "ghost")
        .expect("rename ghost"));
    store.ota_radio_station_delete(89_500).expect("delete");
    assert_eq!(store.ota_radio_stations_list().unwrap().len(), 1);
}

/// A scan may refresh a name it owns (last scan's RDS string) with the
/// fresher digital SIS name, but never a name the user typed.
#[test]
fn ota_radio_scan_refreshes_its_own_name_but_not_a_rename() {
    let (_dir, store) = test_store("ota-radio-name-refresh");
    let row = |name: &str, rds: &str| OtaRadioStation {
        frequency_khz: 94_500,
        name: Some(name.into()),
        rds_ps: Some(rds.into()),
        signal_score: 80,
        hd: true,
        lang: None,
        band: "fm".into(),
        created_at_ms: 1,
        last_seen_at_ms: 1,
    };
    // First scan: only analog RDS is known.
    store
        .ota_radio_stations_upsert(&[row("KOOL", "KOOL")])
        .unwrap();
    // Later scan: the mux's SIS branding wins.
    store
        .ota_radio_stations_upsert(&[row("BIG 94.5", "KOOL")])
        .unwrap();
    let st = store.ota_radio_stations_list().unwrap().remove(0);
    assert_eq!(st.name.as_deref(), Some("BIG 94.5"));

    // A user rename is not scan-derived, so no later scan overwrites it.
    assert!(store
        .ota_radio_station_rename(94_500, "The Big One")
        .unwrap());
    store
        .ota_radio_stations_upsert(&[row("BIG 94.5", "KOOL")])
        .unwrap();
    let st = store.ota_radio_stations_list().unwrap().remove(0);
    assert_eq!(st.name.as_deref(), Some("The Big One"));
}

/// HD subchannels replace wholesale per frequency (a re-scan that finds
/// fewer programs must not leave ghosts) and go away with their station.
#[test]
fn ota_radio_hd_subchannels_replace_and_delete() {
    let (_dir, store) = test_store("ota-radio-hd-subs");
    store
        .ota_radio_stations_upsert(&[OtaRadioStation {
            frequency_khz: 94_500,
            name: Some("BIG 94.5".into()),
            rds_ps: Some("KOOL".into()),
            signal_score: 80,
            hd: true,
            lang: None,
            band: "fm".into(),
            created_at_ms: 1,
            last_seen_at_ms: 1,
        }])
        .expect("upsert station");
    store
        .ota_radio_hd_programs_replace(
            94_500,
            &[
                (1, Some("Rock".to_string())),
                (2, Some("Foreign Language".to_string())),
                // A program whose SIS type is unspecified stores NULL and
                // still lists (the row label just omits the parentheses).
                (3, None),
            ],
        )
        .expect("replace subchannels");
    let subs = store
        .ota_radio_hd_programs_list()
        .expect("list subchannels");
    assert_eq!(subs.len(), 3);
    assert_eq!(subs[0].frequency_khz, 94_500);
    assert_eq!(subs[0].program, 1);
    assert_eq!(subs[0].format.as_deref(), Some("Rock"));
    assert_eq!(subs[1].program, 2);
    assert_eq!(subs[2].format, None);

    // Re-scan sees only HD2: HD3's row must vanish.
    store
        .ota_radio_hd_programs_replace(94_500, &[(1, Some("Rock".to_string()))])
        .expect("re-replace");
    let subs = store.ota_radio_hd_programs_list().expect("list again");
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].program, 1);

    // Deleting the station takes its subchannels with it.
    store.ota_radio_station_delete(94_500).expect("delete");
    assert!(store.ota_radio_hd_programs_list().unwrap().is_empty());
}

/// The Radio page renders subchannels in list order and joins them onto
/// their carrier, so the query must sort by frequency then program no
/// matter how the scan inserted them (a sweep finds carriers in frequency
/// order, but nrsc5 prints a mux's programs in whatever order it likes).
#[test]
fn ota_radio_hd_subchannels_list_orders_by_carrier_then_program() {
    let (_dir, store) = test_store("ota-radio-hd-order");
    store
        .ota_radio_hd_programs_replace(
            99_900,
            &[
                (3, None),
                (1, Some("Adult Hits".into())),
                (2, Some("Sports".into())),
            ],
        )
        .expect("99.9 lineup");
    store
        .ota_radio_hd_programs_replace(88_300, &[(1, Some("Religious Music".into()))])
        .expect("88.3 lineup");
    let subs = store.ota_radio_hd_programs_list().expect("list");
    let keys: Vec<(i64, u32)> = subs.iter().map(|s| (s.frequency_khz, s.program)).collect();
    assert_eq!(
        keys,
        vec![(88_300, 1), (99_900, 1), (99_900, 2), (99_900, 3)],
        "carrier first, then program"
    );
    assert_eq!(subs[0].format.as_deref(), Some("Religious Music"));
    assert_eq!(subs[1].format.as_deref(), Some("Adult Hits"));
    assert_eq!(subs[3].format, None, "an unspecified SIS type stays NULL");
}

/// Manual logos round-trip and survive an upsert (scan refreshes must
/// not clobber a user-picked logo).
#[test]
fn ota_radio_logos_kv_round_trip() {
    let (_dir, store) = test_store("ota-radio-logos-kv");
    store.ota_radio_logos_all().unwrap();
    store
        .ota_radio_logo_set(94500, "/tmp/khz-94500.png")
        .unwrap();
    store
        .ota_radio_logo_set(94501, "/tmp/khz-94501.jpg")
        .unwrap();
    let mut got = store.ota_radio_logos_all().unwrap();
    got.sort();
    assert_eq!(
        got,
        vec![
            (94500i64, "/tmp/khz-94500.png".into()),
            (94501i64, "/tmp/khz-94501.jpg".into())
        ]
    );
    // Replace works.
    store
        .ota_radio_logo_set(94500, "/tmp/khz-94500-v2.png")
        .unwrap();
    let mut got = store.ota_radio_logos_all().unwrap();
    got.sort();
    assert_eq!(got[0].1, "/tmp/khz-94500-v2.png");
}

#[test]
fn ota_radio_stations_persist_across_reopen() {
    let dir = test_dir("ota-radio-reopen");
    {
        let store = Store::open(&dir.join("test.sqlite")).expect("open");
        store
            .ota_radio_stations_upsert(&[OtaRadioStation {
                frequency_khz: 96_900,
                name: None,
                rds_ps: Some("KDKB".into()),
                signal_score: 55,
                hd: false,
                lang: Some("es".into()),
                band: "fm".into(),
                created_at_ms: 1,
                last_seen_at_ms: 1,
            }])
            .expect("upsert");
    }
    let store = Store::open(&dir.join("test.sqlite")).expect("reopen");
    let listed = store.ota_radio_stations_list().expect("list after reopen");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].rds_ps.as_deref(), Some("KDKB"));
    // The caption language survives the reopen too (new column).
    assert_eq!(listed[0].lang.as_deref(), Some("es"));
}

/// A fresh install (and every migrated legacy install) always has the
/// Default profile — it is where pre-profile data lives.
#[test]
fn default_profile_exists_on_fresh_store() {
    let (_dir, store) = test_store("profiles-default");
    let profiles = store.profiles_list().expect("list profiles");
    assert_eq!(profiles.len(), 1);
    assert_eq!(profiles[0].id, crate::store::DEFAULT_PROFILE_ID);
    assert_eq!(profiles[0].name, "Default");
    assert_eq!(profiles[0].icon, "person");
}

/// Create → list → duplicate-name rejection → update → delete.
#[test]
fn profile_crud_round_trip() {
    let (_dir, store) = test_store("profiles-crud");

    let alex = store.profile_create("  Alex ", "fox").expect("create");
    assert_eq!(alex.name, "Alex"); // trimmed
    assert_eq!(alex.icon, "fox");

    // Case-insensitive uniqueness: "ALEX" collides with "Alex".
    let dup = store.profile_create("ALEX", "bear");
    assert!(dup.is_err());

    // Empty names are rejected.
    assert!(store.profile_create("   ", "fox").is_err());

    store
        .profile_update(alex.id, "Alexandra", "bear")
        .expect("update");
    let listed = store.profiles_list().unwrap();
    let updated = listed.iter().find(|p| p.id == alex.id).unwrap();
    assert_eq!(updated.name, "Alexandra");
    assert_eq!(updated.icon, "bear");

    // A profile's stored articles + briefings belong to it.
    store
        .feed_articles_upsert(alex.id, &[article("x", "News", "npr", now_ms())])
        .unwrap();
    store
        .feed_digest_put(
            alex.id,
            &FeedDigest {
                category: "News".into(),
                summary: "summary".into(),
                providers: vec!["npr".into()],
                article_count: 1,
                episode_count: 0,
                model: None,
                window_hours: 24,
                generated_ms: now_ms(),
                sources: Vec::new(),
            },
        )
        .unwrap();

    // The Default profile is protected; a normal profile deletes fine.
    assert!(store
        .profile_delete(crate::store::DEFAULT_PROFILE_ID)
        .is_err());
    store
        .profile_delete(alex.id)
        .expect("delete created profile");
    assert!(store.profile_delete(alex.id).is_err()); // gone
    assert_eq!(store.profiles_list().unwrap().len(), 1);
    assert_eq!(store.feed_articles_count(alex.id, 0).unwrap(), 0);
    assert!(store.feed_digests_list(alex.id).unwrap().is_empty());
    assert!(store.podcast_episodes_list(alex.id).unwrap().is_empty());
}

/// Favorites are isolated per profile: the same station can be starred by
/// two profiles, un-starring hits only one, and deleting a profile
/// cascades its favorites.
#[test]
fn favorites_are_scoped_per_profile() {
    let (_dir, store) = test_store("profiles-favorites");
    let partner = store.profile_create("Partner", "owl").expect("create");

    store
        .favorite_set(
            crate::store::DEFAULT_PROFILE_ID,
            "radio_ota",
            "101100",
            Some("KUPD"),
            true,
        )
        .expect("default star");
    store
        .favorite_set(partner.id, "radio_ota", "101100", None, true)
        .expect("partner star");

    let mine = store
        .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
        .unwrap();
    let theirs = store.favorites_list(partner.id, "radio_ota").unwrap();
    assert_eq!(mine.len(), 1);
    assert_eq!(theirs.len(), 1);
    assert_eq!(mine[0].name.as_deref(), Some("KUPD"));
    assert!(theirs[0].name.is_none());

    // Un-starring for one profile leaves the other untouched.
    store
        .favorite_set(
            crate::store::DEFAULT_PROFILE_ID,
            "radio_ota",
            "101100",
            None,
            false,
        )
        .expect("unstar default");
    assert!(store
        .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
        .unwrap()
        .is_empty());
    assert_eq!(
        store.favorites_list(partner.id, "radio_ota").unwrap().len(),
        1
    );

    // Deleting the partner profile cascades its favorites.
    store.profile_delete(partner.id).expect("delete partner");
    assert!(store
        .favorites_list(partner.id, "radio_ota")
        .unwrap()
        .is_empty());
}

#[test]
fn bulk_favorite_changes_are_idempotent_and_scoped() {
    let (_dir, store) = test_store("bulk-favorites");
    let partner = store.profile_create("Partner", "owl").expect("create");
    store
        .favorite_set(
            crate::store::DEFAULT_PROFILE_ID,
            "radio",
            "station-radio",
            None,
            true,
        )
        .unwrap();
    store
        .favorite_set(partner.id, "iptv", "station-partner", None, true)
        .unwrap();

    let ids = vec![
        "station-a".to_string(),
        " station-b ".to_string(),
        "station-a".to_string(),
        String::new(),
    ];
    store
        .favorites_set_many(crate::store::DEFAULT_PROFILE_ID, "iptv", &ids, true)
        .unwrap();
    store
        .favorites_set_many(crate::store::DEFAULT_PROFILE_ID, "iptv", &ids, true)
        .unwrap();
    let own = store
        .favorites_list(crate::store::DEFAULT_PROFILE_ID, "iptv")
        .unwrap();
    assert_eq!(
        own.iter().map(|favorite| favorite.station_id.as_str()).collect::<Vec<_>>(),
        vec!["station-a", "station-b"],
    );
    assert_eq!(
        store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio")
            .unwrap()
            .len(),
        1,
    );
    assert_eq!(
        store.favorites_list(partner.id, "iptv").unwrap()[0].station_id,
        "station-partner",
    );

    store
        .favorites_set_many(
            crate::store::DEFAULT_PROFILE_ID,
            "iptv",
            &["station-a".to_string()],
            false,
        )
        .unwrap();
    let remaining = store
        .favorites_list(crate::store::DEFAULT_PROFILE_ID, "iptv")
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].station_id, "station-b");
}

/// Internet-radio subscriptions keep the full directory record locally,
/// per profile, in subscribe order. Re-saving refreshes the payload but
/// must not reorder the lineup; unknown/malformed records are rejected.
#[test]
fn radio_subscriptions_round_trip_per_profile() {
    let (_dir, store) = test_store("radio-subscriptions");
    let partner = store.profile_create("Partner", "owl").expect("create");
    let default = crate::store::DEFAULT_PROFILE_ID;

    let a = serde_json::json!({
        "stationUuid": "uuid-a", "name": "Alpha", "url": "http://a",
        "tags": "news,jazz", "votes": 10
    });
    let b = serde_json::json!({
        "stationUuid": "uuid-b", "name": "Beta", "url": "http://b"
    });
    store.radio_subscription_save(default, &a).unwrap();
    store.radio_subscription_save(default, &b).unwrap();

    let rows = store.radio_subscriptions_list(default).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["stationUuid"], "uuid-a");
    assert_eq!(rows[0]["tags"], "news,jazz");
    assert_eq!(rows[1]["name"], "Beta");

    // A fresh payload (e.g. renamed/votes changed) stays in place.
    let a2 = serde_json::json!({
        "stationUuid": "uuid-a", "name": "Alpha HD", "url": "http://a2"
    });
    store.radio_subscription_save(default, &a2).unwrap();
    let rows = store.radio_subscriptions_list(default).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["name"], "Alpha HD");
    assert_eq!(rows[0]["url"], "http://a2");

    // Profiles stay isolated; deleting one drops its subscriptions.
    assert!(store
        .radio_subscriptions_list(partner.id)
        .unwrap()
        .is_empty());
    store.radio_subscription_save(partner.id, &b).unwrap();
    assert_eq!(store.radio_subscriptions_list(partner.id).unwrap().len(), 1);
    store.profile_delete(partner.id).unwrap();
    assert!(store
        .radio_subscriptions_list(partner.id)
        .unwrap()
        .is_empty());

    // Malformed records never land.
    assert!(store
        .radio_subscription_save(default, &serde_json::json!({ "name": "No id" }))
        .is_err());
    assert!(store
        .radio_subscription_save(default, &serde_json::json!({ "stationUuid": "  " }))
        .is_err());

    store.radio_subscription_remove(default, "uuid-a").unwrap();
    let rows = store.radio_subscriptions_list(default).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["stationUuid"], "uuid-b");
}

/// Podcast and RSS subscriptions are per-profile: the same feed URL can
/// be subscribed by two profiles (the old feed_url-only PK would have
/// collapsed them), and unsubscribing is scoped.
#[test]
fn podcast_and_feed_subscriptions_are_scoped_per_profile() {
    let (_dir, store) = test_store("profiles-subscriptions");
    let partner = store.profile_create("Partner", "owl").expect("create");

    let podcast = PodcastSubscription {
        feed_url: "https://example.test/show.xml".into(),
        podcast_id: 7,
        title: "The Show".into(),
        author: None,
        image: None,
        description: None,
        subscribed_at: "2026-10-05T00:00:00Z".into(),
    };
    store
        .podcast_sub(crate::store::DEFAULT_PROFILE_ID, &podcast)
        .expect("default podcast sub");
    store
        .podcast_sub(partner.id, &podcast)
        .expect("partner podcast sub");

    let feed = FeedSubscription {
        feed_url: "https://example.test/news.xml".into(),
        title: "News".into(),
        site_url: None,
        logo_url: None,
        description: None,
        subscribed_at: "2026-10-05T00:00:00Z".into(),
        last_fetched_at: None,
        latest_item_date: None,
        last_read_at: None,
    };
    store
        .feed_sub(crate::store::DEFAULT_PROFILE_ID, &feed)
        .expect("default feed sub");
    store.feed_sub(partner.id, &feed).expect("partner feed sub");

    assert_eq!(
        store
            .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(store.podcasts_list(partner.id).unwrap().len(), 1);
    assert_eq!(store.feeds_list(partner.id).unwrap().len(), 1);

    // Unsubscribing only removes the caller's row.
    store
        .podcast_unsub(
            crate::store::DEFAULT_PROFILE_ID,
            "https://example.test/show.xml",
        )
        .expect("default podcast unsub");
    assert!(store
        .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
        .unwrap()
        .is_empty());
    assert_eq!(store.podcasts_list(partner.id).unwrap().len(), 1);

    // Deleting a profile cascades its subscriptions.
    store.profile_delete(partner.id).expect("delete partner");
    assert!(store.feeds_list(partner.id).unwrap().is_empty());
}

/// The topic columns arrived after articles were already stored. An
/// existing database must open — and that is why the topic INDEX is not in
/// the schema batch: `CREATE TABLE IF NOT EXISTS` is a no-op there, so an
/// index over a not-yet-added column aborts schema init before the ALTERs
/// can run (the real app crashed exactly that way once).
#[test]
fn an_existing_articles_table_gains_the_topic_columns() {
    let dir = test_dir("topic-migration");
    let db_path = dir.join("test.sqlite");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE feed_articles (
               profile_id INTEGER NOT NULL DEFAULT 1,
               article_id TEXT NOT NULL,
               feed_url TEXT NOT NULL,
               provider TEXT NOT NULL,
               category TEXT NOT NULL,
               title TEXT NOT NULL,
               link TEXT,
               published TEXT,
               published_ms INTEGER NOT NULL,
               excerpt TEXT,
               fetched_ms INTEGER NOT NULL,
               PRIMARY KEY (profile_id, article_id)
             );
             INSERT INTO feed_articles VALUES
               (1, 'a', 'https://npr.test/rss', 'NPR', 'News', 'Old story', NULL, NULL, 5, NULL, 5);",
        )
        .unwrap();
    }
    let store = Store::open(&db_path).expect("migrate a store that predates topics");
    let pending = store
        .feed_articles_untopiced(1, 0, 10)
        .expect("read pending articles");
    assert_eq!(pending.len(), 1, "the old row starts unfiled");
    store
        .feed_article_topics_set(
            1,
            &[(
                "a".to_string(),
                "Technology".to_string(),
                Some("Historia vieja".to_string()),
            )],
        )
        .expect("file the old row");
    let filed = store
        .feed_articles_for_topic(1, "Technology", 0, 10)
        .expect("read by topic");
    assert_eq!(filed.len(), 1);
    assert_eq!(filed[0].title, "Old story");
    assert_eq!(filed[0].title_local.as_deref(), Some("Historia vieja"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A pre-profiles database (old table shapes with existing rows) migrates
/// on open: rows land in the Default profile and reopening is idempotent.
#[test]
fn legacy_tables_migrate_into_default_profile() {
    let dir = test_dir("profiles-migration");
    let db_path = dir.join("test.sqlite");
    {
        // Legacy shapes exactly as they existed before profiles.
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE favorites (
               kind TEXT NOT NULL,
               station_id TEXT NOT NULL,
               name TEXT,
               added_at_ms INTEGER NOT NULL,
               PRIMARY KEY (kind, station_id)
             );
             CREATE TABLE podcast_subscriptions (
               feed_url TEXT PRIMARY KEY,
               podcast_id INTEGER NOT NULL,
               title TEXT NOT NULL,
               author TEXT,
               image TEXT,
               description TEXT,
               subscribed_at TEXT NOT NULL
             );
             CREATE TABLE feed_subscriptions (
               feed_url TEXT PRIMARY KEY,
               title TEXT NOT NULL,
               site_url TEXT,
               logo_url TEXT,
               description TEXT,
               subscribed_at TEXT NOT NULL,
               last_fetched_at TEXT,
               latest_item_date TEXT,
               last_read_at TEXT
             );
             INSERT INTO favorites VALUES ('radio_ota', '101100', 'KUPD 101.1', 42);
             INSERT INTO podcast_subscriptions VALUES
               ('https://example.test/show.xml', 7, 'The Show', NULL, NULL, NULL, '2026-09-01T00:00:00Z');
             INSERT INTO feed_subscriptions VALUES
               ('https://example.test/news.xml', 'News', NULL, NULL, NULL, '2026-09-01T00:00:00Z', NULL, NULL, NULL);",
        )
        .unwrap();
    }
    let store = Store::open(&db_path).expect("migrate legacy store");

    let favorites = store
        .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
        .unwrap();
    assert_eq!(favorites.len(), 1);
    assert_eq!(favorites[0].station_id, "101100");
    assert_eq!(favorites[0].name.as_deref(), Some("KUPD 101.1"));
    assert_eq!(
        store
            .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .feeds_list(crate::store::DEFAULT_PROFILE_ID)
            .unwrap()
            .len(),
        1
    );

    // Reopening a migrated DB must not duplicate or lose rows.
    let reopened = Store::open(&db_path).expect("reopen migrated store");
    assert_eq!(
        reopened
            .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(reopened.profiles_list().unwrap().len(), 1);
}

fn article(id: &str, category: &str, provider: &str, published_ms: i64) -> FeedArticle {
    FeedArticle {
        article_id: id.into(),
        feed_url: format!("https://{provider}.test/rss"),
        provider: provider.into(),
        category: category.into(),
        topic: String::new(),
        title_local: None,
        title: format!("Story {id}"),
        link: Some(format!("https://{provider}.test/{id}")),
        published: None,
        published_ms,
        excerpt: Some("Excerpt".into()),
        content_html: None,
        fetched_ms: published_ms,
        image_url: None,
        author: None,
        tags: String::new(),
    }
}

/// Stored articles round-trip per profile/category, a re-fetch updates in
/// place (never duplicates), and retention prunes old rows only.
#[test]
fn feed_articles_round_trip_upsert_and_prune() {
    let (_dir, store) = test_store("feed-articles");
    let now = now_ms();
    let rows = vec![
        article("a", "News", "npr", now),
        article("b", "News", "bbc", now - 1000),
        article("c", "Tech", "verge", now - 2000),
    ];
    assert_eq!(store.feed_articles_upsert(1, &rows).unwrap(), 3);
    assert_eq!(store.feed_articles_count(1, now - 10_000).unwrap(), 3);

    let news = store
        .feed_articles_for_category(1, "News", now - 10_000, 10)
        .unwrap();
    assert_eq!(news.len(), 2);
    assert_eq!(news[0].article_id, "a", "newest first");
    assert_eq!(news[0].provider, "npr");
    assert_eq!(
        store.feed_article_categories(1, now - 10_000).unwrap(),
        vec!["News".to_string(), "Tech".to_string()]
    );

    // Same id again: one row, updated title, no duplicate.
    let mut updated = article("a", "News", "npr", now);
    updated.title = "Story a (updated)".into();
    store.feed_articles_upsert(1, &[updated]).unwrap();
    let news = store
        .feed_articles_for_category(1, "News", now - 10_000, 10)
        .unwrap();
    assert_eq!(news.len(), 2);
    assert_eq!(news[0].title, "Story a (updated)");

    // Another profile sees nothing.
    assert_eq!(store.feed_articles_count(2, 0).unwrap(), 0);

    // Retention keeps the window.
    assert_eq!(store.feed_articles_prune(1, now - 1500).unwrap(), 1);
    assert_eq!(store.feed_articles_count(1, 0).unwrap(), 2);
}

/// An undated re-fetch carries the fetch time; it must not make the
/// article look newer than the date the feed originally gave it.
#[test]
fn undated_refetch_never_bumps_published_ms() {
    let (_dir, store) = test_store("feed-articles-undated");
    let dated = article("a", "News", "npr", 1_000);
    store.feed_articles_upsert(1, &[dated]).unwrap();
    store
        .feed_articles_upsert(1, &[article("a", "News", "npr", 9_000)])
        .unwrap();
    let rows = store.feed_articles_since(1, 0, 10).unwrap();
    assert_eq!(rows[0].published_ms, 9_000);

    // A genuinely older value never rewinds a stored newer one.
    store
        .feed_articles_upsert(1, &[article("a", "News", "npr", 500)])
        .unwrap();
    let rows = store.feed_articles_since(1, 0, 10).unwrap();
    assert_eq!(rows[0].published_ms, 9_000);
}

fn podcast_episode(id: &str, published_ms: i64) -> PodcastEpisode {
    PodcastEpisode {
        episode_id: id.into(),
        feed_url: "https://show.test/rss".into(),
        podcast_title: "The Show".into(),
        title: format!("Episode {id}"),
        link: Some(format!("https://show.test/{id}")),
        audio_url: Some(format!("https://cdn.test/{id}.mp3")),
        published: None,
        published_ms,
        duration_seconds: Some(1800),
        file_path: None,
        download_state: "pending".into(),
        download_error: None,
        bytes: None,
        transcript_state: "pending".into(),
        transcript_error: None,
        transcript_chars: None,
        summary: None,
        summary_model: None,
        summarized_ms: None,
        chapters: None,
        chapters_ms: None,
        wanted: true,
        requested: false,
        updated_ms: published_ms,
        topic: String::new(),
    }
}

/// Episode metadata re-upserts without wiping pipeline state, the wanted
/// flag follows the newest set, and retention only prunes unwanted rows.
#[test]
fn podcast_episodes_state_survives_rediscovery_and_prunes() {
    let (_dir, store) = test_store("podcast-episodes");
    let now = now_ms();
    store
        .podcast_episodes_upsert(
            1,
            &[
                podcast_episode("a", now),
                podcast_episode("b", now - 1000),
                podcast_episode("c", now - 2000),
            ],
        )
        .unwrap();
    assert_eq!(store.podcast_episodes_list(1).unwrap().len(), 3);

    // Finish episode "a" through the pipeline.
    store
        .podcast_episode_download(
            1,
            "a",
            "downloaded",
            Some("C:/cache/a.mp3"),
            Some(1234),
            None,
        )
        .unwrap();
    store
        .podcast_episode_transcript(1, "a", "done", Some(5000), None)
        .unwrap();
    store
        .podcast_episode_summary(1, "a", "A fine episode.", Some("qwen3.5"))
        .unwrap();

    // Re-discovery (same URL, new title) must keep all of that.
    let mut again = podcast_episode("a", now);
    again.title = "Episode a (renamed)".into();
    store.podcast_episodes_upsert(1, &[again]).unwrap();
    let a = store
        .podcast_episodes_list(1)
        .unwrap()
        .into_iter()
        .find(|e| e.episode_id == "a")
        .unwrap();
    assert_eq!(a.title, "Episode a (renamed)");
    assert_eq!(a.download_state, "downloaded");
    assert_eq!(a.file_path.as_deref(), Some("C:/cache/a.mp3"));
    assert_eq!(a.transcript_state, "done");
    assert_eq!(a.summary.as_deref(), Some("A fine episode."));

    // Timeline chapters round-trip as JSON and survive re-discovery too.
    assert!(a.chapters.is_none());
    let chapters = vec![
        PodcastChapter {
            start_seconds: 0,
            title: "Cold open".into(),
        },
        PodcastChapter {
            start_seconds: 754,
            title: "Interview: Ada Lovelace".into(),
        },
    ];
    store
        .podcast_episode_chapters(1, "a", Some(&chapters))
        .unwrap();
    store
        .podcast_episodes_upsert(1, &[podcast_episode("a", now)])
        .unwrap();
    let a = store
        .podcast_episodes_list(1)
        .unwrap()
        .into_iter()
        .find(|e| e.episode_id == "a")
        .unwrap();
    assert_eq!(a.chapters.as_deref(), Some(chapters.as_slice()));
    assert!(a.chapters_ms.unwrap_or(0) > 0);
    // The webview reads the camelCase JSON straight off the command.
    let json = serde_json::to_value(&a).unwrap();
    assert_eq!(json["chapters"][1]["startSeconds"], serde_json::json!(754));
    assert_eq!(
        json["chapters"][1]["title"],
        serde_json::json!("Interview: Ada Lovelace")
    );

    // Show has three episodes but only the newest is wanted now.
    store
        .podcast_episodes_mark_wanted(1, "https://show.test/rss", &["a".into()])
        .unwrap();
    let listed = store.podcast_episodes_list(1).unwrap();
    assert_eq!(listed.iter().filter(|e| e.wanted).count(), 1);

    // Only the newest episode survives the retained window; untagged from
    // the wanted set or not, everything past it goes.
    let files = store.podcast_episodes_trim(1, 1).unwrap();
    assert!(files.is_empty(), "only rows with a file return paths");
    let left = store.podcast_episodes_list(1).unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].episode_id, "a");

    // Unsubscribe cleanup returns the local files and removes the rows.
    let files = store
        .podcast_episodes_forget_feed(1, "https://show.test/rss")
        .unwrap();
    assert_eq!(files, vec!["C:/cache/a.mp3".to_string()]);
    assert!(store.podcast_episodes_list(1).unwrap().is_empty());
}

/// A requested episode is the user's own ask — the only way a VIDEO
/// podcast is ever captured — and must survive retention. Pruning it
/// deleted the downloaded audio and made every later analysis fetch the
/// same episode again.
#[test]
fn requested_podcast_episodes_are_never_pruned() {
    let (_dir, store) = test_store("podcast-requested-retention");
    let now = now_ms();
    let month_ago = now - 30 * 24 * 60 * 60 * 1000;
    let mut asked = podcast_episode("video-old", month_ago);
    asked.wanted = false;
    asked.requested = true;
    let mut auto_old = podcast_episode("auto-old", month_ago);
    auto_old.wanted = false;
    store
        .podcast_episodes_upsert(1, &[asked, auto_old, podcast_episode("auto-new", now)])
        .unwrap();
    for (id, path) in [
        ("video-old", "C:/cache/video.m4a"),
        ("auto-old", "C:/cache/auto.mp3"),
        ("auto-new", "C:/cache/new.mp3"),
    ] {
        store
            .podcast_episode_download(1, id, "downloaded", Some(path), Some(10), None)
            .unwrap();
    }

    // Keep one: the newest automatic capture. The month-old automatic one
    // is outside the window, the user's own ask never is.
    let files = store.podcast_episodes_trim(1, 1).unwrap();
    assert_eq!(
        files,
        vec!["C:/cache/auto.mp3".to_string()],
        "only the automatic capture is swept"
    );
    let left = store.podcast_episodes_list(1).unwrap();
    let ids: Vec<&str> = left.iter().map(|e| e.episode_id.as_str()).collect();
    assert_eq!(ids, vec!["auto-new", "video-old"]);
    let asked_left = left.iter().find(|e| e.episode_id == "video-old").unwrap();
    assert_eq!(asked_left.download_state, "downloaded");
    assert_eq!(asked_left.file_path.as_deref(), Some("C:/cache/video.m4a"));
}

/// Retention is a count per show, and what a swept capture added to the
/// knowledge index is NOT part of that table: dropping the episode must
/// not unlearn the source.
#[test]
fn podcast_retention_keeps_the_newest_few_per_show() {
    let (_dir, store) = test_store("podcast-retention-window");
    let now = now_ms();
    let rows = vec![
        podcast_episode("new", now),
        podcast_episode("mid", now - 60_000),
        podcast_episode("old", now - 120_000),
    ];
    store.podcast_episodes_upsert(1, &rows).unwrap();
    for row in &rows {
        store
            .podcast_episode_download(
                1,
                &row.episode_id,
                "downloaded",
                Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                Some(10),
                None,
            )
            .unwrap();
    }

    let files = store.podcast_episodes_trim(1, 2).unwrap();
    assert_eq!(files, vec!["C:/cache/old.mp3".to_string()]);
    let ids: Vec<String> = store
        .podcast_episodes_list(1)
        .unwrap()
        .into_iter()
        .map(|e| e.episode_id)
        .collect();
    assert_eq!(ids, vec!["new".to_string(), "mid".to_string()]);
    // Raising the number keeps what is left (nothing to un-delete, no
    // rows invented), and a second sweep of the same window is a no-op.
    assert!(store.podcast_episodes_trim(1, 5).unwrap().is_empty());
    assert_eq!(store.podcast_episodes_list(1).unwrap().len(), 2);
}

/// The card's own trim applies the same window to ONE show: the other
/// subscriptions keep their captures, and a requested episode stays put (it
/// is never counted against the window nor swept).
#[test]
fn podcast_trim_feed_leaves_other_shows_alone() {
    let (_dir, store) = test_store("podcast-trim-feed");
    let now = now_ms();
    let mut rows = vec![
        podcast_episode("new", now),
        podcast_episode("mid", now - 60_000),
        podcast_episode("old", now - 120_000),
    ];
    let mut other = vec![
        podcast_episode("other-new", now),
        podcast_episode("other-old", now - 60_000),
    ];
    for row in other.iter_mut() {
        row.feed_url = "https://other.test/rss".into();
    }
    rows.append(&mut other);
    store.podcast_episodes_upsert(1, &rows).unwrap();
    for row in &rows {
        store
            .podcast_episode_download(
                1,
                &row.episode_id,
                "downloaded",
                Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                Some(10),
                None,
            )
            .unwrap();
    }

    let files = store
        .podcast_episodes_trim_feed(1, "https://show.test/rss", 2)
        .unwrap();
    assert_eq!(files, vec!["C:/cache/old.mp3".to_string()]);

    let left: Vec<String> = store
        .podcast_episodes_list(1)
        .unwrap()
        .into_iter()
        .map(|e| e.episode_id)
        .collect();
    assert_eq!(left.len(), 4);
    assert!(left.contains(&"new".to_string()));
    assert!(left.contains(&"mid".to_string()));
    assert!(left.contains(&"other-new".to_string()));
    assert!(left.contains(&"other-old".to_string()));
    assert!(!left.contains(&"old".to_string()));
}

/// A show can carry its own window, and every sweep uses it: the global
/// count still governs its siblings, clearing the override puts the global
/// count back, and a number outside the range is refused rather than
/// silently clamped (a typed 0 must not become 1 behind the user's back).
#[test]
fn a_show_can_keep_its_own_number_of_episodes() {
    let (_dir, store) = test_store("podcast-keep-override");
    let now = now_ms();
    let mut rows = vec![
        podcast_episode("show-new", now),
        podcast_episode("show-mid", now - 60_000),
        podcast_episode("show-old", now - 120_000),
    ];
    let mut other = vec![
        podcast_episode("other-new", now),
        podcast_episode("other-old", now - 60_000),
    ];
    for row in other.iter_mut() {
        row.feed_url = "https://other.test/rss".into();
    }
    rows.append(&mut other);
    store.podcast_episodes_upsert(1, &rows).unwrap();
    for row in &rows {
        store
            .podcast_episode_download(
                1,
                &row.episode_id,
                "downloaded",
                Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                Some(10),
                None,
            )
            .unwrap();
    }

    store.pref_set(crate::podcast_ai::KEEP_PREF, "1").unwrap();
    assert_eq!(
        crate::podcast_ai::keep_for(&store, "https://show.test/rss"),
        1
    );
    assert_eq!(
        crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", Some(2)).unwrap(),
        2
    );
    assert_eq!(
        crate::podcast_ai::keep_for(&store, "https://other.test/rss"),
        1,
        "a sibling keeps the global count"
    );
    assert!(crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", Some(0)).is_err());

    // One sweep reads every show's own number: this one sheds one episode,
    // its sibling sheds one of two.
    let removed = crate::podcast_ai::trim(&store, 1, std::path::Path::new("C:/cache"));
    assert_eq!(
        removed, 2,
        "one outside this show's window, one outside the sibling's"
    );
    let left: Vec<String> = store
        .podcast_episodes_list(1)
        .unwrap()
        .into_iter()
        .map(|e| e.episode_id)
        .collect();
    assert_eq!(left.len(), 3);
    assert!(left.contains(&"other-new".to_string()));
    assert!(!left.contains(&"show-old".to_string()));

    // Clearing it puts the global count back for this show.
    assert_eq!(
        crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", None).unwrap(),
        1
    );
    assert!(crate::podcast_ai::keep_overrides(&store).is_empty());
}

/// Briefings are one row per (profile, category), listed newest first.
#[test]
fn feed_digests_round_trip_and_prune() {
    let (_dir, store) = test_store("feed-digests");
    let digest = |category: &str, generated_ms: i64| FeedDigest {
        category: category.into(),
        summary: format!("{category} summary"),
        providers: vec!["npr".into(), "bbc".into()],
        article_count: 4,
        episode_count: 2,
        model: Some("qwen3.5".into()),
        window_hours: 24,
        generated_ms,
        sources: Vec::new(),
    };
    store.feed_digest_put(1, &digest("News", 200)).unwrap();
    store.feed_digest_put(1, &digest("Tech", 100)).unwrap();
    // Replacing the same category updates in place.
    let mut replaced = digest("News", 300);
    replaced.summary = "newer".into();
    // The minutes the prompt read travel with the digest, so the card can
    // print them without re-reading the transcript.
    replaced.sources = vec![BriefingEpisodeSource {
        episode_id: "ep-1".into(),
        spans: vec![BriefingSpan {
            start_seconds: 240,
            end_seconds: 420,
        }],
    }];
    store.feed_digest_put(1, &replaced).unwrap();

    let list = store.feed_digests_list(1).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].category, "News");
    assert_eq!(list[0].summary, "newer");
    assert_eq!(
        list[0].providers,
        vec!["npr".to_string(), "bbc".to_string()]
    );
    assert_eq!(list[0].sources, replaced.sources);
    // Both sources ride one row: a category's articles and episodes.
    assert_eq!(list[0].article_count, 4);
    assert_eq!(list[0].episode_count, 2);
    assert!(store.feed_digests_list(2).unwrap().is_empty());

    assert_eq!(
        store
            .feed_digests_prune_missing(1, &["News".to_string()])
            .unwrap(),
        1
    );
    assert_eq!(store.feed_digests_list(1).unwrap().len(), 1);
}

/// A person's own category answer wins over the model's, and the page can
/// tell the three states apart: a label, `''` (asked, nothing fitted) and
/// NULL (never asked, so the background pass still will).
///
/// The three states are the picker's whole reason for existing — with the
/// last two collapsed into `''` a hand-picked "no category" would render as
/// "automatic" and a hand-picked label would vanish on the next listing.
#[test]
fn a_hand_picked_category_wins_and_can_be_handed_back_to_the_model() {
    let (dir, store) = test_store("entity-category-override");
    let mention = |key: &str, kind: &str, category: &str| EntityMention {
        entity_key: key.into(),
        name: key.into(),
        kind: kind.into(),
        category: category.into(),
        relation: "mentioned".into(),
        ..Default::default()
    };
    let analysis = SourceAnalysis {
        source_kind: "article".into(),
        source_id: "a1".into(),
        state: "done".into(),
        published_ms: 10,
        ..Default::default()
    };
    store
        .source_analysis_put(
            1,
            &analysis,
            &[
                mention("the bear", "thing", "Animal"),
                mention("honda", "org", ""),
                // A name the model was never asked about (a row from before
                // categories existed has NULL here, not '').
                mention("passport", "thing", ""),
            ],
        )
        .unwrap();
    let category = |key: &str| {
        store
            .entities_list(1, key, 10)
            .unwrap()
            .into_iter()
            .find(|e| e.key == key)
            .unwrap()
            .category
    };
    assert_eq!(category("the bear"), Some("Animal".to_string()));
    assert_eq!(category("honda"), Some(String::new()));
    assert_eq!(store.entity_kind_of(1, "the bear").unwrap().as_deref(), Some("thing"));

    // The person's answer replaces the model's.
    assert_eq!(
        store
            .entity_category_override(1, "the bear", Some("Television series"))
            .unwrap(),
        1
    );
    assert_eq!(category("the bear"), Some("Television series".to_string()));

    // "None of them" is an answer the model must not be asked again.
    store.entity_category_override(1, "the bear", Some("")).unwrap();
    assert_eq!(category("the bear"), Some(String::new()));
    let missing: Vec<String> = store
        .entities_missing_category(1, 10)
        .unwrap()
        .into_iter()
        .map(|(key, ..)| key)
        .collect();
    assert!(!missing.contains(&"the bear".to_string()));

    // Back to automatic: NULL, which the backfill reads as "ask again" and
    // the page renders as the automatic state rather than a chosen blank.
    store.entity_category_override(1, "the bear", None).unwrap();
    assert_eq!(category("the bear"), None);
    assert!(store
        .entities_missing_category(1, 10)
        .unwrap()
        .iter()
        .any(|(key, ..)| key == "the bear"));

    // One decision per entity, merged or not: the alias's rows follow.
    store.entity_alias_set(1, "bear", "the bear").unwrap();
    let second = SourceAnalysis {
        source_id: "a2".into(),
        ..analysis.clone()
    };
    store
        .source_analysis_put(1, &second, &[mention("bear", "thing", "")])
        .unwrap();
    assert_eq!(
        store
            .entity_category_override(1, "the bear", Some("Film"))
            .unwrap(),
        2
    );
    assert_eq!(category("the bear"), Some("Film".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}
