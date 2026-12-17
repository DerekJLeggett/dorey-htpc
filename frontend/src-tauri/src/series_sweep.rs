//! Enabled series rules book their airings, whether or not the IPTV viewer is
//! open.
//!
//! A series rule ("record every new episode of <show> on <station>") used to be
//! expanded only by the IPTV viewer: `syncSeries` builds candidates from the
//! timeline that page happens to have loaded, so a rule swept only while
//! somebody was looking at that channel's guide. That is a rule that exists and
//! does nothing — the same silent class of failure the entity index had.
//!
//! The sweep reads the guide window this app already builds for `/upcoming`
//! (`upcoming_guide::airings_for`), so it costs no extra scan, and it resolves
//! each stream the same way the page does (a saved OTA mapping's `atsc://`
//! channel, or a catalog stream under the same name/country). Every airing it
//! books is an ordinary `dvr_schedules` row with the app's own airing identity
//! (`station:start:start`), so the store refuses a second row for the same
//! airing and a pass that runs twice books nothing twice.
//!
//! Two rules on the same evening still have to share a tuner, and a series
//! sweep used to queue both and let the engine's capacity budget defer one at
//! START time — which means the user finds out afterwards, in a "needs
//! attention" row, that the sweep booked a clash it could see coming. A pass
//! therefore prices each candidate against the airings it has already accepted
//! in this pass AND against the rows already in the queue, and a candidate
//! whose slot is taken is **DEFERRED, not dropped**: it goes into
//! `series_sweep_deferred` and a 90 s tick retries it against the live queue, so
//! a tuner that frees up (a live view ending, a cancelled row) books the airing
//! that was waiting instead of losing it until the next 2 h pass — which for a
//! same-evening clash is after the airing has already started. The engine keeps
//! the final say; the sweep only stops manufacturing a conflict for it.
//!
//! Every pass writes its own report to the `series_sweep_state` pref, with one
//! row per RULE (what it wanted, booked, skipped and is still waiting for), so
//! the library page and `/upcoming` can say what the sweep did for a specific
//! show without running one — running one books rows.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::store::{DvrSchedule, SeriesRule, Store};
use crate::upcoming_guide::UpcomingAiring;

/// How far ahead a rule books. Two weeks is deeper than any guide refresh
/// cadence needs, and short enough that a daily show does not queue a year.
const SWEEP_DAYS: u32 = 14;
/// Rows one rule may book per pass — a channel running a show back to back has
/// hundreds of airings, and a sweep that mints them all is a surprise.
const MAX_PER_RULE: usize = 24;
/// Rows the whole pass may book, so a dozen rules cannot flood the queue.
const MAX_PER_PASS: usize = 80;
const FIRST_PASS_SECS: u64 = 240;
const PASS_INTERVAL_SECS: u64 = 7_200;
/// How often the worker looks at airings that lost their slot. A tuner frees up
/// in minutes, not hours, and a deferred airing has until its own end to be
/// booked — a 2 h wait is usually after the programme has started.
const RETRY_TICK_SECS: u64 = 90;
/// The pref the last pass leaves behind, so the library page can say what the
/// sweep did without running one (running one books rows).
const STATE_PREF: &str = "series_sweep_state";
/// Airings waiting for a free slot, with the airing they are for.
const DEFERRED_PREF: &str = "series_sweep_deferred";
/// Airing pairs named in the journal — enough to see the shape of a clash
/// without one line per skipped airing.
const MAX_CLASH_NOTES: usize = 5;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SweepReport {
    /// Enabled rules the pass looked at.
    pub rules: usize,
    /// Airings those rules cover inside the horizon.
    pub wanted: usize,
    /// Rows this pass created.
    pub booked: usize,
    /// Airings already on the books.
    pub already: usize,
    /// Airings whose channel this shell cannot start.
    pub unresolved: usize,
    /// Airings left alone because their slot was already taken. They are
    /// retried by the tick, not forgotten.
    pub clashes: usize,
    /// Airings past this pass's per-rule / per-pass caps.
    pub capped: usize,
    /// Airings STILL waiting for a slot when the pass ended.
    pub deferred: usize,
}

/// What one rule's airings came to in the last pass.
///
/// The page shows a tile per TITLE, and a title is covered by one rule per
/// channel it airs on, so "booked 3, 1 waiting" has to be attributable per rule
/// rather than per pass: the same show can be booked on one station and waiting
/// on another.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RuleStat {
    /// The rule's key (`station::show`), as the store spells it.
    pub key: String,
    pub station_id: String,
    pub show_title: String,
    /// Airings the guide holds for this rule inside the horizon.
    pub wanted: usize,
    /// Rows this rule has booked, across passes.
    pub booked: usize,
    /// Airings of this rule already on the books.
    pub already: usize,
    /// Airings of this rule whose channel cannot be started.
    pub unresolved: usize,
    /// Airings of this rule skipped for a taken slot.
    pub clashes: usize,
    pub capped: usize,
    /// Airings of this rule still waiting for a slot.
    pub deferred: usize,
}

/// The last pass, dated. `null` from the command means no sweep has run here
/// since this record existed — which is a different answer from a quiet sweep.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SweepState {
    pub at_ms: i64,
    pub report: SweepReport,
    /// One row per enabled rule, in the order the store lists them.
    pub rules: Vec<RuleStat>,
    /// Airings the queue is still HOLDING for a free slot.
    ///
    /// Not part of the report pref — the deferred queue has its own — so
    /// `state()` attaches it on the way out. Empty on a pass that deferred
    /// nothing, which is also how a record written before this field existed
    /// reads: "waiting for nothing", never padding.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deferred_airings: Vec<DeferredAiring>,
}

impl Default for SweepState {
    fn default() -> Self {
        Self {
            at_ms: 0,
            report: SweepReport::default(),
            rules: Vec::new(),
            deferred_airings: Vec::new(),
        }
    }
}

/// One airing one rule wants, before it is priced against the rest. The same
/// shape goes into the deferred queue, so a retry prices exactly what the pass
/// deferred.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlannedAiring {
    rule_key: String,
    show_title: String,
    station_id: String,
    channel_name: String,
    stream_url: String,
    start_ms: i64,
    end_ms: i64,
}

/// What the host can carry at once. 0 = unknown, which never bounds a pass.
#[derive(Debug, Clone, Copy, Default)]
struct Slots {
    /// HD-equivalent OTA encode units (`media_health.otaUnits`).
    ota: usize,
    /// Concurrent network captures (`media_health.iptvCapacity`).
    streams: usize,
}

fn slots_now() -> Slots {
    Slots {
        ota: crate::media::ota_capture_units(),
        streams: crate::media::network_capture_capacity(crate::media::installed_threads()),
    }
}

#[derive(Debug, Default)]
struct Pass {
    rows: Vec<DvrSchedule>,
    /// Airings that lost their slot: booked by a later tick if one frees.
    deferred: Vec<PlannedAiring>,
    already: HashMap<String, usize>,
    clashes: HashMap<String, usize>,
    capped: HashMap<String, usize>,
    /// Why airings are waiting, for the journal (bounded).
    notes: Vec<String>,
}

impl Pass {
    fn total(map: &HashMap<String, usize>) -> usize {
        map.values().sum()
    }
}

/// The deferred queue as it sits on disk.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DeferredQueue {
    at_ms: i64,
    rows: Vec<PlannedAiring>,
}

/// One airing a pass deferred because its slot was taken.
///
/// Public because the pages draw it: a deferred airing is not a `dvr_schedules`
/// row (nothing is booked yet), so `trouble` — which cancels rows — cannot show
/// it, and an airing that silently disappears until its window closes is
/// exactly the failure the retry tick exists to prevent.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeferredAiring {
    pub rule_key: String,
    pub show_title: String,
    pub station_id: String,
    pub channel_name: String,
    pub stream_url: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

impl From<PlannedAiring> for DeferredAiring {
    fn from(row: PlannedAiring) -> Self {
        Self {
            rule_key: row.rule_key,
            show_title: row.show_title,
            station_id: row.station_id,
            channel_name: row.channel_name,
            stream_url: row.stream_url,
            start_ms: row.start_ms,
            end_ms: row.end_ms,
        }
    }
}

/// Book the future airings of every enabled series rule.
pub fn sweep(app: &crate::AppHandle, store: &Store) -> Result<SweepReport, String> {
    let rules: Vec<SeriesRule> = store
        .series_list()?
        .into_iter()
        .filter(|rule| rule.enabled)
        .collect();
    let now = now_ms();
    let mut report = SweepReport {
        rules: rules.len(),
        ..Default::default()
    };
    if rules.is_empty() {
        write_deferred(store, &[], now);
        write_state(store, &report, &[], now);
        return Ok(report);
    }
    let catalog = crate::iptv_catalog::catalog(app).ok();
    let mappings = store.station_mappings_list().unwrap_or_default();
    // The sweeper reads the SAME window the page does, so it needs the same
    // lineup: a rule's station is on it (the rule was made from a tile), and a
    // window narrowed to the lineup keeps an unresolvable airing out of both.
    let lineup = crate::upcoming_guide::followed_streams(store, catalog.as_deref());
    let mut candidates: Vec<PlannedAiring> = Vec::new();
    let mut stats: Vec<RuleStat> = Vec::with_capacity(rules.len());
    for rule in &rules {
        let airings = crate::upcoming_guide::airings_for(
            SWEEP_DAYS,
            &rule.station_id,
            &rule.show_title,
            &mappings,
            catalog.as_deref(),
            &lineup,
        )?;
        let unresolved = airings
            .iter()
            .filter(|airing| !airing.recordable || airing.stream_url.is_none())
            .count();
        report.wanted += airings.len();
        report.unresolved += unresolved;
        candidates.extend(candidates_for(rule, &airings, now));
        stats.push(RuleStat {
            key: rule.key.clone(),
            station_id: rule.station_id.clone(),
            show_title: rule.show_title.clone(),
            wanted: airings.len(),
            unresolved,
            ..Default::default()
        });
    }
    let existing = store.dvr_list().unwrap_or_default();
    let pass = plan_pass(candidates, &existing, slots_now(), now);
    // `plan_pass` already refused the airings the queue holds; a store refusal
    // is the same fact arriving late (another writer won the race), so both are
    // counted as "already queued" and attributed to their rule.
    let mut booked_by_rule: HashMap<String, usize> = HashMap::new();
    let mut already_by_rule = pass.already.clone();
    for row in &pass.rows {
        let key = row.series_key.clone().unwrap_or_default();
        match store.dvr_schedule(row) {
            Ok(true) => {
                report.booked += 1;
                *booked_by_rule.entry(key).or_insert(0) += 1;
            }
            Ok(false) | Err(_) => {
                *already_by_rule.entry(key).or_insert(0) += 1;
            }
        }
    }
    report.already = Pass::total(&already_by_rule);
    report.clashes = Pass::total(&pass.clashes);
    report.capped = Pass::total(&pass.capped);
    report.deferred = pass.deferred.len();
    for stat in stats.iter_mut() {
        let key = stat.key.clone();
        stat.booked = booked_by_rule.get(&key).copied().unwrap_or(0);
        stat.already += already_by_rule.get(&key).copied().unwrap_or(0);
        stat.clashes = pass.clashes.get(&key).copied().unwrap_or(0);
        stat.capped = pass.capped.get(&key).copied().unwrap_or(0);
        stat.deferred = pass
            .deferred
            .iter()
            .filter(|airing| airing.rule_key == key)
            .count();
    }
    write_deferred(store, &pass.deferred, now);
    write_state(store, &report, &stats, now);
    if !pass.notes.is_empty() {
        eprintln!("[series] waiting: {}", pass.notes.join("; "));
    }
    Ok(report)
}

/// Book whatever was waiting for a slot, now that the queue may have moved.
///
/// Returns how many rows this tick created. A deferred airing whose window has
/// closed is dropped (nothing left to record), and the ones that still clash go
/// back into the queue unchanged, so the tick is idempotent.
pub fn retry_deferred(store: &Store) -> Result<usize, String> {
    let Some(queue) = read_deferred(store) else {
        return Ok(0);
    };
    let now = now_ms();
    let live = retryable(&queue.rows, &enabled_rule_keys(store), now);
    if live.is_empty() {
        if !queue.rows.is_empty() {
            write_deferred(store, &[], now);
        }
        return Ok(0);
    }
    let existing = store.dvr_list().unwrap_or_default();
    let pass = plan_pass(live, &existing, slots_now(), now);
    let mut booked = 0usize;
    let mut per_rule: HashMap<String, usize> = HashMap::new();
    for row in &pass.rows {
        if matches!(store.dvr_schedule(row), Ok(true)) {
            booked += 1;
            if let Some(key) = row.series_key.clone() {
                *per_rule.entry(key).or_insert(0) += 1;
            }
        }
    }
    write_deferred(store, &pass.deferred, now);
    if booked > 0 {
        note_retry(store, &per_rule, pass.deferred.len());
    }
    Ok(booked)
}

/// The airings still worth retrying: their rule is still ON, and their window
/// has not closed.
///
/// The rule filter is what keeps a pause a pause. Turning a series off cancels
/// the airings it had booked (`dvr_series_set_enabled`), so an airing still
/// sitting in this queue would be booked straight back by the next 90 s tick —
/// the press would look like it did nothing, and the sweep would be undoing the
/// user's own instruction. A deleted rule is gone from the list, so its airings
/// drop out the same way.
fn retryable(rows: &[PlannedAiring], enabled: &[String], now: i64) -> Vec<PlannedAiring> {
    let mut out: Vec<PlannedAiring> = rows
        .iter()
        .filter(|airing| airing.end_ms > now + 60_000)
        .filter(|airing| enabled.iter().any(|key| key == &airing.rule_key))
        .cloned()
        .collect();
    out.sort_by_key(|airing| airing.start_ms);
    out
}

/// The rule keys a retry may book for. A store that cannot be read answers
/// none, so an unanswerable read defers work instead of booking for a rule
/// nobody can vouch for.
fn enabled_rule_keys(store: &Store) -> Vec<String> {
    store
        .series_list()
        .unwrap_or_default()
        .into_iter()
        .filter(|rule| rule.enabled)
        .map(|rule| rule.key)
        .collect()
}

/// The last pass this store ran, if one ever has.
pub fn state(store: &Store) -> Option<SweepState> {
    let raw = store.pref_get(STATE_PREF).ok().flatten()?;
    let mut state: SweepState = serde_json::from_str(&raw).ok()?;
    // The queue is a SEPARATE pref, so it is attached here rather than stored
    // in the report: one read answers both halves of the question — what the
    // last pass did, and what it is still waiting to book. A queue this build
    // cannot parse is "nothing waiting", never a failed read of the report.
    state.deferred_airings = read_deferred(store)
        .map(|queue| queue.rows.into_iter().map(DeferredAiring::from).collect())
        .unwrap_or_default();
    Some(state)
}

/// A corrupt or missing record reads as "never ran", never as a zeroed pass.
fn write_state(store: &Store, report: &SweepReport, rules: &[RuleStat], at_ms: i64) {
    let state = SweepState {
        at_ms,
        report: report.clone(),
        rules: rules.to_vec(),
        // The report pref never carries the queue; `state()` joins them.
        deferred_airings: Vec::new(),
    };
    if let Ok(raw) = serde_json::to_string(&state) {
        let _ = store.pref_set(STATE_PREF, &raw);
    }
}

fn read_deferred(store: &Store) -> Option<DeferredQueue> {
    let raw = store.pref_get(DEFERRED_PREF).ok().flatten()?;
    serde_json::from_str(&raw).ok()
}

fn write_deferred(store: &Store, rows: &[PlannedAiring], at_ms: i64) {
    if rows.is_empty() {
        // An empty queue is written, not deleted: "nothing is waiting" and
        // "this build never queued anything" are the same answer here, and a
        // stale empty string is cheaper to reason about than a missing key.
        let _ = store.pref_set(DEFERRED_PREF, "{\"atMs\":0,\"rows\":[]}");
        return;
    }
    let queue = DeferredQueue {
        at_ms,
        rows: rows.to_vec(),
    };
    if let Ok(raw) = serde_json::to_string(&queue) {
        let _ = store.pref_set(DEFERRED_PREF, &raw);
    }
}

/// A retry booked rows: fold them into the report the pages already show, and
/// re-count what is still waiting. The pass's own age is left alone — it dates
/// the last FULL sweep, which is what "checked 12 min ago" means.
fn note_retry(store: &Store, booked: &HashMap<String, usize>, deferred_left: usize) {
    let Some(mut state) = state(store) else {
        return;
    };
    state.report.deferred = deferred_left;
    for (key, count) in booked {
        state.report.booked += count;
        if let Some(stat) = state.rules.iter_mut().find(|stat| &stat.key == key) {
            stat.booked += count;
        }
    }
    let queue = read_deferred(store);
    for stat in state.rules.iter_mut() {
        stat.deferred = queue
            .as_ref()
            .map(|queue| {
                queue
                    .rows
                    .iter()
                    .filter(|airing| airing.rule_key == stat.key)
                    .count()
            })
            .unwrap_or(0);
    }
    write_state(store, &state.report, &state.rules, state.at_ms);
}

/// The airings one rule should consider, soonest first.
///
/// Only a future airing a channel can actually start is a candidate, and the
/// airing identity is (station, start) — the same identity the store's
/// duplicate check uses.
fn candidates_for(rule: &SeriesRule, airings: &[UpcomingAiring], now: i64) -> Vec<PlannedAiring> {
    let mut out: Vec<PlannedAiring> = Vec::new();
    let mut seen: Vec<(String, i64)> = Vec::new();
    for airing in airings {
        if airing.end_ms <= now + 60_000 || !airing.recordable {
            continue;
        }
        let Some(stream_url) = airing
            .stream_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
        else {
            continue;
        };
        let identity = (airing.station_id.clone(), airing.start_ms);
        if seen.contains(&identity) {
            continue;
        }
        seen.push(identity);
        out.push(PlannedAiring {
            rule_key: rule.key.clone(),
            show_title: rule.show_title.clone(),
            station_id: airing.station_id.clone(),
            channel_name: airing.channel_name.clone(),
            stream_url: stream_url.to_string(),
            start_ms: airing.start_ms,
            end_ms: airing.end_ms,
        });
    }
    out.sort_by_key(|candidate| candidate.start_ms);
    out
}

/// Decide which candidates this pass books, and which wait for a slot.
///
/// The engine's own currency is used: an OTA capture is priced at
/// `HD_CAPTURE_UNITS` (its raster is unknowable before tuning, and the engine
/// relaxes a measured 480i later), a network capture at one stream slot. A
/// candidate that would push its slot past what the host carries is DEFERRED —
/// booking it would only make the engine defer it at start time, and dropping it
/// would lose the airing for a slot that may free up within minutes.
fn plan_pass(
    candidates: Vec<PlannedAiring>,
    existing: &[DvrSchedule],
    slots: Slots,
    now: i64,
) -> Pass {
    let mut pass = Pass::default();
    let mut per_rule: HashMap<String, usize> = HashMap::new();
    let mut seen: Vec<(String, i64)> = Vec::new();
    let mut ordered = candidates;
    ordered.sort_by_key(|candidate| candidate.start_ms);
    for candidate in ordered {
        let identity = (candidate.station_id.clone(), candidate.start_ms);
        if seen.contains(&identity) {
            continue;
        }
        seen.push(identity);
        if existing.iter().any(|row| {
            row.status != "cancelled"
                && row.station_id == candidate.station_id
                && row.start_time_ms == candidate.start_ms
        }) {
            *pass.already.entry(candidate.rule_key.clone()).or_insert(0) += 1;
            continue;
        }
        let booked_for_rule = per_rule.get(&candidate.rule_key).copied().unwrap_or(0);
        if booked_for_rule >= MAX_PER_RULE || pass.rows.len() >= MAX_PER_PASS {
            *pass.capped.entry(candidate.rule_key.clone()).or_insert(0) += 1;
            continue;
        }
        let ota = is_ota(&candidate.stream_url);
        let (ota_units, streams) = held_overlaps(&pass.rows, existing, &candidate, now);
        if ota {
            let price = crate::media::HD_CAPTURE_UNITS;
            if slots.ota > 0 && ota_units + price > slots.ota {
                *pass.clashes.entry(candidate.rule_key.clone()).or_insert(0) += 1;
                if pass.notes.len() < MAX_CLASH_NOTES {
                    pass.notes.push(format!(
                        "{} on {} at {} needs {} more encode unit(s) than the {} this machine has",
                        candidate.show_title,
                        candidate.channel_name,
                        candidate.start_ms,
                        price,
                        slots.ota
                    ));
                }
                pass.deferred.push(candidate);
                continue;
            }
        } else if slots.streams > 0 && streams + 1 > slots.streams {
            *pass.clashes.entry(candidate.rule_key.clone()).or_insert(0) += 1;
            if pass.notes.len() < MAX_CLASH_NOTES {
                pass.notes.push(format!(
                    "{} on {} at {} needs a stream slot, and all {} are taken",
                    candidate.show_title, candidate.channel_name, candidate.start_ms, slots.streams
                ));
            }
            pass.deferred.push(candidate);
            continue;
        }
        pass.rows.push(plan_row(&candidate, now));
        per_rule.insert(candidate.rule_key.clone(), booked_for_rule + 1);
    }
    pass
}

/// Encode units and stream slots already spoken for inside this airing's window.
fn held_overlaps(
    accepted: &[DvrSchedule],
    existing: &[DvrSchedule],
    candidate: &PlannedAiring,
    now: i64,
) -> (usize, usize) {
    let overlaps = |row: &DvrSchedule| {
        row.start_time_ms < candidate.end_ms && candidate.start_ms < row.end_time_ms
    };
    let live = existing
        .iter()
        .filter(|row| row.status != "cancelled" && row.end_time_ms > now);
    let mut ota_units = 0usize;
    let mut streams = 0usize;
    for row in accepted.iter().chain(live) {
        if !overlaps(row) {
            continue;
        }
        if is_ota(&row.stream_url) {
            ota_units += crate::media::HD_CAPTURE_UNITS;
        } else {
            streams += 1;
        }
    }
    (ota_units, streams)
}

fn is_ota(stream_url: &str) -> bool {
    stream_url.trim().to_ascii_lowercase().starts_with("atsc://")
}

fn plan_row(candidate: &PlannedAiring, now: i64) -> DvrSchedule {
    DvrSchedule {
        id: format!(
            "{}:{}:{}",
            candidate.station_id, candidate.start_ms, candidate.start_ms
        ),
        station_id: candidate.station_id.clone(),
        // The stored guide carries no program id; the airing's own start stamp
        // is the stable number that identifies it (the same mint the MCP
        // scheduling tool uses).
        program_id: candidate.start_ms,
        show_title: candidate.show_title.clone(),
        episode_title: None,
        description: None,
        channel_name: candidate.channel_name.clone(),
        stream_url: candidate.stream_url.clone(),
        start_time_ms: candidate.start_ms,
        end_time_ms: candidate.end_ms,
        created_at_ms: now,
        status: "scheduled".to_string(),
        series_key: Some(candidate.rule_key.clone()),
        file_path: None,
        size_bytes: None,
        error: None,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Keep every enabled rule's queue filled: 4 min after launch, then every 2 h.
///
/// The delay lets the guide grab and the DVR engine's own startup work go
/// first, and the interval matches how often the stored guide can gain airings
/// (the SD grab is gated on the capture being 24 h old). Between full passes the
/// worker retries the airings that lost their slot every `RETRY_TICK_SECS`, so a
/// tuner that frees up mid-evening books what was waiting while the airing is
/// still on. `THEDOREY_SERIES_SWEEP=0` disables it on a box that would rather do
/// it by hand.
pub fn spawn_worker(app: crate::AppHandle, store: std::sync::Arc<Store>) {
    if std::env::var("THEDOREY_SERIES_SWEEP").as_deref() == Ok("0") {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(FIRST_PASS_SECS));
        let mut last_full: Option<std::time::Instant> = None;
        loop {
            let full_due = last_full
                .map(|at| at.elapsed().as_secs() >= PASS_INTERVAL_SECS)
                .unwrap_or(true);
            if full_due {
                match sweep(&app, &store) {
                    Ok(report) if report.rules > 0 => eprintln!(
                        "[series] {} rule(s): {} airing(s) in the next {SWEEP_DAYS} days, booked {} ({} already queued, {} waiting for a slot, {} would not fit, {} unresolvable)",
                        report.rules,
                        report.wanted,
                        report.booked,
                        report.already,
                        report.deferred,
                        report.clashes,
                        report.unresolved,
                    ),
                    Ok(_) => {}
                    Err(e) => eprintln!("[series] sweep failed: {e}"),
                }
                last_full = Some(std::time::Instant::now());
            } else {
                match retry_deferred(&store) {
                    Ok(0) => {}
                    Ok(booked) => eprintln!(
                        "[series] booked {booked} airing(s) that were waiting for a free slot"
                    ),
                    Err(e) => eprintln!("[series] deferred retry failed: {e}"),
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(RETRY_TICK_SECS));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(key: &str, station: &str, show: &str) -> SeriesRule {
        SeriesRule {
            key: format!("{station}::{show}"),
            station_id: station.into(),
            show_title: show.into(),
            enabled: true,
            created_at_ms: 0,
        }
    }

    fn airing(start: i64, end: i64, url: Option<&str>) -> UpcomingAiring {
        UpcomingAiring {
            station_id: "KPNX.us@SD".into(),
            channel_name: "KPNX".into(),
            start_ms: start,
            end_ms: end,
            recordable: url.is_some(),
            stream_url: url.map(str::to_string),
        }
    }

    fn candidate(rule_key: &str, station: &str, start: i64, end: i64, url: &str) -> PlannedAiring {
        let show = rule_key.split("::").nth(1).unwrap_or("Bull").to_string();
        PlannedAiring {
            rule_key: rule_key.into(),
            show_title: show,
            station_id: station.into(),
            channel_name: station.into(),
            stream_url: url.into(),
            start_ms: start,
            end_ms: end,
        }
    }

    fn unlimited() -> Slots {
        Slots { ota: 0, streams: 0 }
    }

    #[test]
    fn a_rule_books_future_airings_it_can_start_and_nothing_else() {
        let now = 1_000_000;
        let bull = rule("k", "KPNX.us@SD", "Bull");
        let airings = vec![
            airing(
                now + 3_600_000,
                now + 7_200_000,
                Some("atsc://rf=18;program=3"),
            ),
            // Already over: the past is the engine's business.
            airing(now - 3_600_000, now - 60_000, Some("atsc://rf=18;program=3")),
            // No stream: listed on the page, not recordable.
            airing(now + 10_000_000, now + 13_000_000, None),
        ];
        let candidates = candidates_for(&bull, &airings, now);
        assert_eq!(candidates.len(), 1);
        let pass = plan_pass(candidates, &[], unlimited(), now);
        assert_eq!(pass.rows.len(), 1);
        let row = &pass.rows[0];
        assert_eq!(row.station_id, "KPNX.us@SD");
        assert_eq!(row.series_key.as_deref(), Some("KPNX.us@SD::Bull"));
        assert_eq!(row.show_title, "Bull");
        assert_eq!(row.status, "scheduled");
        assert_eq!(row.stream_url, "atsc://rf=18;program=3");
        assert_eq!(
            row.id,
            format!("KPNX.us@SD:{}:{}", now + 3_600_000, now + 3_600_000)
        );
        assert!(pass.deferred.is_empty());
    }

    #[test]
    fn the_same_airing_listed_twice_is_one_row() {
        let now = 1_000_000;
        let bull = rule("k", "KPNX.us@SD", "Bull");
        let one = airing(
            now + 3_600_000,
            now + 7_200_000,
            Some("http://example.test/y.m3u8"),
        );
        let candidates = candidates_for(&bull, &[one.clone(), one], now);
        let pass = plan_pass(candidates, &[], unlimited(), now);
        assert_eq!(pass.rows.len(), 1);
    }

    #[test]
    fn a_second_show_in_the_same_slot_waits_for_a_unit_instead_of_being_booked() {
        let now = 1_000_000;
        let start = now + 3_600_000;
        let end = start + 3_600_000;
        let first = candidate(
            "KPNX.us@SD::Bull",
            "KPNX.us@SD",
            start,
            end,
            "atsc://rf=18;program=3",
        );
        let second = candidate(
            "KNXV.us@SD::FBI",
            "KNXV.us@SD",
            start,
            end,
            "atsc://rf=19;program=1",
        );
        // One HD slot: the first airing books, the second WAITS.
        let pass = plan_pass(
            vec![first.clone(), second.clone()],
            &[],
            Slots {
                ota: crate::media::HD_CAPTURE_UNITS,
                streams: 0,
            },
            now,
        );
        assert_eq!(pass.rows.len(), 1);
        assert_eq!(pass.clashes.get("KNXV.us@SD::FBI").copied(), Some(1));
        assert_eq!(pass.deferred.len(), 1);
        assert_eq!(pass.deferred[0].rule_key, "KNXV.us@SD::FBI");
        assert_eq!(pass.notes.len(), 1);
        assert!(pass.notes[0].contains("FBI"));
        // Two dongles' worth of room (6 units): both fit, nothing waits.
        let pass = plan_pass(
            vec![first, second],
            &[],
            Slots {
                ota: 2 * crate::media::HD_CAPTURE_UNITS,
                streams: 0,
            },
            now,
        );
        assert_eq!(pass.rows.len(), 2);
        assert_eq!(pass.clashes.len(), 0);
        assert!(pass.deferred.is_empty());
    }

    #[test]
    fn a_waiting_airing_is_booked_once_the_slot_frees_up() {
        let now = 1_000_000;
        let start = now + 3_600_000;
        let end = start + 3_600_000;
        let first = candidate(
            "KPNX.us@SD::Bull",
            "KPNX.us@SD",
            start,
            end,
            "atsc://rf=18;program=3",
        );
        let second = candidate(
            "KNXV.us@SD::FBI",
            "KNXV.us@SD",
            start,
            end,
            "atsc://rf=19;program=1",
        );
        let pass = plan_pass(
            vec![first, second],
            &[],
            Slots {
                ota: crate::media::HD_CAPTURE_UNITS,
                streams: 0,
            },
            now,
        );
        assert_eq!(pass.deferred.len(), 1);
        // What the retry tick does: the deferred airing is priced again. With
        // the first row cancelled (a free tuner), it books.
        let cancelled = DvrSchedule {
            status: "cancelled".into(),
            ..pass.rows[0].clone()
        };
        let retry = plan_pass(
            retryable(&pass.deferred, &["KNXV.us@SD::FBI".to_string()], start + 1),
            &[cancelled],
            Slots {
                ota: crate::media::HD_CAPTURE_UNITS,
                streams: 0,
            },
            start + 1,
        );
        assert_eq!(retry.rows.len(), 1);
        assert_eq!(retry.rows[0].series_key.as_deref(), Some("KNXV.us@SD::FBI"));
        assert!(retry.deferred.is_empty());
    }

    #[test]
    fn an_airing_that_already_ended_is_not_retried() {
        let now = 1_000_000;
        let waiting = vec![
            candidate("a::Bull", "a", now - 3_600_000, now - 60_000, "atsc://rf=1;program=1"),
            candidate("a::Bull", "a", now, now + 3_600_000, "atsc://rf=1;program=1"),
        ];
        let live = retryable(&waiting, &["a::Bull".to_string()], now);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].start_ms, now);
    }

    /// Turning a series off cancels the airings it booked, so an airing still
    /// waiting in the retry queue must not book itself back — otherwise pausing
    /// a rule undoes itself on the next 90 s tick.
    #[test]
    fn a_paused_rule_does_not_book_the_airing_it_was_waiting_on() {
        let now = 1_000_000;
        let waiting = vec![
            candidate(
                "a::Bull",
                "a",
                now + 1,
                now + 3_600_000,
                "atsc://rf=1;program=1",
            ),
            candidate(
                "b::FBI",
                "b",
                now + 1,
                now + 3_600_000,
                "atsc://rf=2;program=1",
            ),
        ];
        // Only the rule that is still on is retried.
        let live = retryable(&waiting, &["b::FBI".to_string()], now);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].rule_key, "b::FBI");
        // No rule is on at all: the queue empties rather than holding airings
        // for a series nobody asked for.
        assert!(retryable(&waiting, &[], now).is_empty());
    }

    #[test]
    fn a_stream_clash_is_priced_in_stream_slots_and_not_in_tuners() {
        let now = 1_000_000;
        let start = now + 3_600_000;
        let end = start + 3_600_000;
        let a = candidate("IONPlus.us::MacGyver", "IONPlus.us", start, end, "http://example.test/a.m3u8");
        let b = candidate("IONTV.us::FBI", "IONTV.us", start, end, "http://example.test/b.m3u8");
        // One stream slot: the second pull waits.
        let pass = plan_pass(
            vec![a.clone(), b.clone()],
            &[],
            Slots {
                ota: 0,
                streams: 1,
            },
            now,
        );
        assert_eq!(pass.rows.len(), 1);
        assert_eq!(pass.deferred.len(), 1);
        // Two slots: both are network captures, so the OTA budget is irrelevant.
        let pass = plan_pass(
            vec![a, b],
            &[],
            Slots {
                ota: 0,
                streams: 2,
            },
            now,
        );
        assert_eq!(pass.rows.len(), 2);
    }

    #[test]
    fn an_airing_already_in_the_queue_is_not_booked_again() {
        let now = 1_000_000;
        let start = now + 3_600_000;
        let bull = rule("k", "KPNX.us@SD", "Bull");
        let candidates = candidates_for(
            &bull,
            &[airing(start, start + 3_600_000, Some("atsc://rf=18;program=3"))],
            now,
        );
        let held = plan_row(&candidates[0], 0);
        let pass = plan_pass(candidates, &[held], unlimited(), now);
        assert_eq!(pass.rows.len(), 0);
        assert_eq!(pass.already.get("KPNX.us@SD::Bull").copied(), Some(1));
    }

    #[test]
    fn each_rule_is_counted_on_its_own() {
        let now = 1_000_000;
        let start = now + 3_600_000;
        let end = start + 3_600_000;
        let pass = plan_pass(
            vec![
                candidate("a::Bull", "a", start, end, "atsc://rf=1;program=1"),
                candidate("b::FBI", "b", start, end, "atsc://rf=2;program=1"),
                candidate("b::FBI", "b", end + 60_000, end + 3_600_000, ""),
            ],
            &[],
            Slots {
                ota: crate::media::HD_CAPTURE_UNITS,
                streams: 0,
            },
            now,
        );
        // Empty URL is not OTA and takes a stream slot, which is unbounded
        // here — so the second FBI airing books while the two shows clash.
        assert_eq!(pass.rows.len(), 2);
        assert_eq!(pass.clashes.get("b::FBI").copied(), Some(1));
        assert_eq!(pass.clashes.get("a::Bull").copied(), None);
    }
}
