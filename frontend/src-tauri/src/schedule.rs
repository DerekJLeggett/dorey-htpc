//! When background work may run.
//!
//! The app has two kinds of work and they must not compete. A person talking to
//! the assistant (or an MCP tool turn) is waiting on the model RIGHT NOW, and a
//! capture is writing to disk with an encoder already on the box; a transcript,
//! a song cut, a thumbnail or an entity analysis behind either of them is work
//! nobody asked for at that moment. Every heavy worker therefore asks this
//! module before it starts, instead of each carrying its own idea of "busy".
//!
//! Three answers, one per lane:
//!
//! * [`idle`] — the box is not in use: nobody is waiting on the model, the load
//!   is below the box's own capacity, and no capture or live view is running.
//!   CPU/model work (post-processing, music, thumbnails, the knowledge index)
//!   waits for this.
//! * [`daily_due`] / [`mark_daily`] — a once-a-day stamp for work that is not
//!   urgent (a feed re-read, a podcast discovery pass). It is stored as a pref,
//!   so a deploy or a crash does not make the night run twice, and it survives
//!   the restart that every deploy causes.
//! * [`nightly_ready`] — the two together: due today AND the box is quiet. That
//!   is what "nightly" means here, and it is deliberately not a clock time: the
//!   shell has no timezone database (UTC only), and a box that records a 19:00
//!   film has no quiet hour at 19:00 anyway. The stamp is claimed when the
//!   attempt is MADE, so a feed that fails costs one try a night rather than one
//!   every tick.
//!
//! The load rule is `ollama`'s own (`BUSY_LOAD_FACTOR`, unreadable = not
//! evidence), not a second threshold — the app's rule for "this box is
//! saturated" must be one number.
//!
//! A gate that never opens is invisible, which is the failure this module also
//! records: [`note_waiting`] stamps the FIRST time a due job found the box busy,
//! [`status`] answers whether the box is idle now and how much of the last day
//! it was, and [`spawn_watchdog`] rings the bell once a job has waited a whole
//! day. Without that, "the feed summaries have not moved since Tuesday" has no
//! answer on any surface — the job is doing exactly what it was told.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::store::Store;

/// The UTC day index. `now_ms` is the store's clock and the rest of this app
/// already reasons in UTC days (the stall notice, the briefing stamp).
fn today() -> i64 {
    crate::store::now_ms() / 86_400_000
}

/// Is a daily job due? No stamp has ever been written, or the last one is
/// older than today. A stamp in the FUTURE (a clock that moved) is not a reason
/// to run twice, so it counts as done.
fn due(last: Option<i64>, day: i64) -> bool {
    last.map(|last| last < day).unwrap_or(true)
}

/// The pure form of [`idle`], so the policy is testable without a box.
fn quiet(interactive: bool, busy: bool, in_use: bool) -> bool {
    !interactive && !busy && !in_use
}

/// Is a capture recording, or is somebody watching a live stream? A live view
/// holds a transcoder and the tuner, so it counts as the box being in use —
/// chewing cores beside a channel somebody is watching is the same mistake as
/// chewing them beside a recording.
pub fn in_use(store: &Store) -> bool {
    if !store.dvr_airings_in_flight().unwrap_or_default().is_empty() {
        return true;
    }
    !crate::media::sessions().active_output_paths().is_empty()
}

/// Nobody is waiting on the model, the box is not saturated, and nothing is
/// recording or playing. The one question every heavy worker asks.
pub fn idle(store: &Store) -> bool {
    quiet(
        crate::ollama::interactive_busy(),
        crate::ollama::load_busy_now(),
        in_use(store),
    )
}

/// WHY the box is not free, in words About can print. `None` means it IS free.
/// The three reasons are the three lanes of [`quiet`], in the same order a
/// person would check them: someone waiting on the model is a real person, a
/// loaded box is the machine, and a capture is the box doing its job.
pub fn busy_reason(store: &Store) -> Option<String> {
    if crate::ollama::interactive_busy() {
        return Some("someone is waiting on the model".to_string());
    }
    if crate::ollama::load_busy_now() {
        let load = crate::ollama::loads_now().0.unwrap_or_default();
        let cores = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(0);
        return Some(format!(
            "the box is loaded ({load:.2} on {cores} core{})",
            if cores == 1 { "" } else { "s" }
        ));
    }
    if in_use(store) {
        return Some("a capture or a live view is running".to_string());
    }
    None
}

/// Has this key's daily job not run yet today? A pref read that fails answers
/// "due": a broken stamp must not silence a nightly job for ever, and the work
/// it enables is bounded by [`nightly_ready`] anyway.
pub fn daily_due(store: &Store, key: &str) -> bool {
    let last = store
        .pref_get(&format!("sched:{key}"))
        .ok()
        .flatten()
        .and_then(|value| value.parse::<i64>().ok());
    due(last, today())
}

/// Claim today's slot for `key`. Called when the attempt is made, not when it
/// succeeds: a dead feed should be tried once a night, not every five minutes.
/// The wait record is cleared here and nowhere else, so "waiting since" always
/// means "has not been attempted since".
pub fn mark_daily(store: &Store, key: &str) {
    let _ = store.pref_set(&format!("sched:{key}"), &today().to_string());
    clear_waiting(store, key);
    record_known(store, key);
}

// --- what a waiting job looks like -----------------------------------------

/// The first notice a job ever wrote: `sched_wait:<key>` = ms. Recorded ONCE,
/// not refreshed, or a job that has waited all day would read like one that
/// just started.
const WAIT_PREFIX: &str = "sched_wait:";
/// Every key this box runs (`sched_keys`, a JSON array). `mark_daily` and
/// `note_waiting` both write it, so a job appears here the first time it runs
/// OR the first time it is turned away.
const KEYS_KEY: &str = "sched_keys";
const SAMPLES_KEY: &str = "sched_idle_samples";
const NOTICE_KEY: &str = "sched_starved_notice";

/// A whole day without a window is the point at which silence stops being
/// patience: the work is not urgent, but nobody would ever find out either.
const STARVE_AFTER_MS: i64 = 24 * 3_600_000;
/// One sample every five minutes, a rolling day of them.
const SAMPLE_MS: i64 = 5 * 60_000;
const SAMPLE_SLOTS: usize = 288;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IdleSample {
    pub at_ms: i64,
    pub idle: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NightlyJobStatus {
    pub key: String,
    pub label: String,
    /// Not attempted today yet.
    pub due: bool,
    /// When it first found the box busy and started waiting.
    pub waiting_since_ms: Option<i64>,
    /// The UTC day it last ran (`sched:<key>`), `None` if it never has.
    pub last_day: Option<i64>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleStatus {
    pub idle_now: bool,
    pub busy_reason: Option<String>,
    /// Oldest first, at most a day of them; empty on a box no watchdog has
    /// sampled yet (an older build, or the first minutes after a start).
    pub samples: Vec<IdleSample>,
    /// Share of the sampled day the box was free, `None` when unsampled —
    /// never 0 %, which would read as "the box never rests".
    pub idle_pct: Option<f64>,
    pub jobs: Vec<NightlyJobStatus>,
}

/// The words About and the bell use for a key: the KIND of work, then whose
/// profile it belongs to. The key itself is an implementation detail.
pub fn job_label(key: &str) -> String {
    let (stem, suffix) = key.split_once(':').unwrap_or((key, ""));
    let name = match stem {
        "podcast_sync" => "Podcast discovery".to_string(),
        "feed_sync" => "RSS feed sync".to_string(),
        other => other.replace('_', " "),
    };
    if suffix.is_empty() {
        name
    } else {
        format!("{name} (profile {suffix})")
    }
}

fn record_known(store: &Store, key: &str) {
    let mut keys = known_keys(store);
    if keys.iter().any(|known| known == key) {
        return;
    }
    keys.push(key.to_string());
    if let Ok(json) = serde_json::to_string(&keys) {
        let _ = store.pref_set(KEYS_KEY, &json);
    }
}

pub fn known_keys(store: &Store) -> Vec<String> {
    store
        .pref_get(KEYS_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
}

/// The job is due and the box is not free. Only the FIRST wait is kept.
pub fn note_waiting(store: &Store, key: &str) {
    record_known(store, key);
    if waiting_since(store, key).is_none() {
        let _ = store.pref_set(
            &format!("{WAIT_PREFIX}{key}"),
            &crate::store::now_ms().to_string(),
        );
    }
}

pub fn clear_waiting(store: &Store, key: &str) {
    let _ = store.pref_delete(&format!("{WAIT_PREFIX}{key}"));
}

pub fn waiting_since(store: &Store, key: &str) -> Option<i64> {
    store
        .pref_get(&format!("{WAIT_PREFIX}{key}"))
        .ok()
        .flatten()
        .and_then(|value| value.parse::<i64>().ok())
}

/// The nightly gate: due today AND the box is quiet right now. A box that stays
/// busy all evening simply runs the job when it next goes quiet — the stamp is
/// not claimed until the attempt happens, and the wait is recorded so a box
/// that never opens the gate can say so.
pub fn nightly_ready(store: &Store, key: &str) -> bool {
    if !daily_due(store, key) {
        return false;
    }
    if idle(store) {
        return true;
    }
    note_waiting(store, key);
    false
}

// --- the record About reads -------------------------------------------------

fn read_samples(store: &Store) -> Vec<IdleSample> {
    store
        .pref_get(SAMPLES_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Vec<IdleSample>>(&raw).ok())
        .unwrap_or_default()
}

/// Append one sample, dropping anything older than a day. A pref rather than a
/// file on purpose: every command here already reads the store, and About asks
/// for the record over the LAN like any other read.
pub fn record_sample(store: &Store, now: i64, idle_now: bool) {
    let mut samples: Vec<IdleSample> = read_samples(store)
        .into_iter()
        .filter(|sample| sample.at_ms > now - SAMPLE_SLOTS as i64 * SAMPLE_MS)
        .collect();
    samples.push(IdleSample {
        at_ms: now,
        idle: idle_now,
    });
    if samples.len() > SAMPLE_SLOTS {
        let drop = samples.len() - SAMPLE_SLOTS;
        samples.drain(0..drop);
    }
    if let Ok(json) = serde_json::to_string(&samples) {
        let _ = store.pref_set(SAMPLES_KEY, &json);
    }
}

pub fn status(store: &Store) -> ScheduleStatus {
    let samples = read_samples(store);
    let busy = busy_reason(store);
    let idle_pct = if samples.is_empty() {
        None
    } else {
        Some(
            samples.iter().filter(|sample| sample.idle).count() as f64 * 100.0
                / samples.len() as f64,
        )
    };
    let mut jobs: Vec<NightlyJobStatus> = known_keys(store)
        .into_iter()
        .map(|key| {
            let last_day = store
                .pref_get(&format!("sched:{key}"))
                .ok()
                .flatten()
                .and_then(|value| value.parse::<i64>().ok());
            NightlyJobStatus {
                due: daily_due(store, &key),
                label: job_label(&key),
                waiting_since_ms: waiting_since(store, &key),
                last_day,
                key,
            }
        })
        .collect();
    jobs.sort_by(|a, b| a.label.cmp(&b.label));
    ScheduleStatus {
        idle_now: busy.is_none(),
        busy_reason: busy,
        samples,
        idle_pct,
        jobs,
    }
}

/// The jobs that have waited a whole day for a window, worst first.
fn starved_jobs(store: &Store, now: i64) -> Vec<NightlyJobStatus> {
    let mut jobs: Vec<NightlyJobStatus> = status(store)
        .jobs
        .into_iter()
        .filter(|job| {
            job.due
                && job
                    .waiting_since_ms
                    .map(|since| now - since >= STARVE_AFTER_MS)
                    .unwrap_or(false)
        })
        .collect();
    jobs.sort_by_key(|job| job.waiting_since_ms);
    jobs
}

/// One notice a day, like the entity index's stall: the watchdog wakes every
/// five minutes, and a bell listing the same wait 288 times is a bell nobody
/// reads.
fn notice_due(store: &Store, now: i64) -> bool {
    store
        .pref_get(NOTICE_KEY)
        .ok()
        .flatten()
        .and_then(|value| value.parse::<i64>().ok())
        .map(|day| day < now / 86_400_000)
        .unwrap_or(true)
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StarvedJob {
    key: String,
    label: String,
    waiting_since_ms: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StarvedNotice {
    after_hours: i64,
    jobs: Vec<StarvedJob>,
}

/// Sample the box and ring the bell for work that has waited a day. Cheap: one
/// idle check and (at most) one pref write every five minutes.
pub fn spawn_watchdog(app: crate::AppHandle, store: Arc<Store>) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(20));
        loop {
            let now = crate::store::now_ms();
            record_sample(&store, now, idle(&store));
            let waiting = starved_jobs(&store, now);
            if !waiting.is_empty() && notice_due(&store, now) {
                use tauri::Emitter;
                let notice = StarvedNotice {
                    after_hours: STARVE_AFTER_MS / 3_600_000,
                    jobs: waiting
                        .iter()
                        .map(|job| StarvedJob {
                            key: job.key.clone(),
                            label: job.label.clone(),
                            waiting_since_ms: job.waiting_since_ms.unwrap_or(now),
                        })
                        .collect(),
                };
                let _ = app.emit("schedule://starved", notice);
                let _ = store.pref_set(NOTICE_KEY, &(now / 86_400_000).to_string());
                eprintln!(
                    "[schedule] nightly work has waited {} h for an idle box: {}",
                    STARVE_AFTER_MS / 3_600_000,
                    waiting
                        .iter()
                        .map(|job| job.label.clone())
                        .collect::<Vec<_>>()
                        .join(", ")
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(SAMPLE_MS as u64));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(tag: &str) -> (Store, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-schedule-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("s.sqlite")).unwrap();
        (store, dir)
    }

    #[test]
    fn a_daily_stamp_makes_a_job_due_once_a_day() {
        assert!(due(None, 100), "a job nothing has ever run is due");
        assert!(due(Some(99), 100), "yesterday's stamp is due again");
        assert!(!due(Some(100), 100), "today's stamp is not due again");
        assert!(
            !due(Some(101), 100),
            "a stamp in the future (a clock that moved) must not run twice"
        );
    }

    #[test]
    fn a_busy_box_is_never_idle() {
        assert!(quiet(false, false, false));
        assert!(!quiet(true, false, false), "a person is waiting on the model");
        assert!(!quiet(false, true, false), "the box is saturated");
        assert!(!quiet(false, false, true), "a capture or a live view is running");
    }

    #[test]
    fn the_stamp_outlives_a_restart_and_expires_the_next_day() {
        let (store, dir) = temp_store("stamp");
        assert!(daily_due(&store, "probe"));
        mark_daily(&store, "probe");
        assert!(!daily_due(&store, "probe"));
        // A pref is what survives the process, and yesterday's is due again.
        let yesterday = (today() - 1).to_string();
        store.pref_set("sched:probe", &yesterday).unwrap();
        assert!(daily_due(&store, "probe"), "yesterday's stamp is due again");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The first wait is the fact, and a run is its end. Overwriting the stamp
    /// on every tick would make a job that has waited all day read like one
    /// that just found the box busy, which is exactly the report that never
    /// arrives.
    #[test]
    fn a_waiting_job_keeps_its_first_wait_and_a_run_clears_it() {
        let (store, dir) = temp_store("wait");
        note_waiting(&store, "feed_sync:2");
        let first = waiting_since(&store, "feed_sync:2").expect("a wait is recorded");
        std::thread::sleep(std::time::Duration::from_millis(5));
        note_waiting(&store, "feed_sync:2");
        assert_eq!(
            waiting_since(&store, "feed_sync:2"),
            Some(first),
            "the wait is when it STARTED, not when it was last checked"
        );
        assert!(known_keys(&store).contains(&"feed_sync:2".to_string()));

        mark_daily(&store, "feed_sync:2");
        assert!(waiting_since(&store, "feed_sync:2").is_none(), "a run ends the wait");
        assert!(!daily_due(&store, "feed_sync:2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A day of no window is the notice; a first wait is not. The boundary is
    /// the same 24 h the watchdog uses.
    #[test]
    fn only_a_whole_day_of_waiting_is_reported() {
        let (store, dir) = temp_store("starved");
        let now = crate::store::now_ms();
        // A real wait first, so the key is on the box's own list — the status
        // only names jobs it has seen run or be turned away.
        note_waiting(&store, "podcast_sync:1");
        store
            .pref_set("sched:podcast_sync:1", &(today() - 1).to_string())
            .unwrap();
        store
            .pref_set(&format!("{WAIT_PREFIX}podcast_sync:1"), &(now - STARVE_AFTER_MS + 60_000).to_string())
            .unwrap();
        assert!(starved_jobs(&store, now).is_empty(), "an hour short is patience");

        store
            .pref_set(&format!("{WAIT_PREFIX}podcast_sync:1"), &(now - STARVE_AFTER_MS).to_string())
            .unwrap();
        let starved = starved_jobs(&store, now);
        assert_eq!(starved.len(), 1, "a whole day is news");
        assert_eq!(starved[0].label, "Podcast discovery (profile 1)");

        // A job that already ran today is not waiting for anything, whatever a
        // stale stamp says.
        mark_daily(&store, "podcast_sync:1");
        assert!(starved_jobs(&store, now).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The share is over the samples that exist, and no samples is `None` — a
    /// zero would read as a box that never rests, on a box nobody has looked at.
    #[test]
    fn the_idle_record_answers_a_share_only_for_the_day_it_sampled() {
        let (store, dir) = temp_store("samples");
        let now = crate::store::now_ms();
        assert!(status(&store).idle_pct.is_none());

        record_sample(&store, now - 30 * 3_600_000, false);
        record_sample(&store, now - 10 * 60_000, true);
        record_sample(&store, now, true);
        let answer = status(&store);
        assert_eq!(answer.samples.len(), 2, "an older day falls off");
        assert_eq!(answer.idle_pct, Some(100.0));
        assert_eq!(answer.samples.last().map(|s| s.idle), Some(true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_status_names_the_jobs_this_box_runs_in_words() {
        let (store, dir) = temp_store("jobs");
        mark_daily(&store, "podcast_sync:1");
        note_waiting(&store, "feed_sync:2");
        let answer = status(&store);
        let labels: Vec<&str> = answer.jobs.iter().map(|job| job.label.as_str()).collect();
        assert_eq!(labels, vec!["Podcast discovery (profile 1)", "RSS feed sync (profile 2)"]);
        let feeds = answer
            .jobs
            .iter()
            .find(|job| job.key == "feed_sync:2")
            .unwrap();
        assert!(feeds.due, "it has not run today");
        assert!(feeds.last_day.is_none());
        let podcasts = answer
            .jobs
            .iter()
            .find(|job| job.key == "podcast_sync:1")
            .unwrap();
        assert!(!podcasts.due);
        assert_eq!(podcasts.last_day, Some(today()));
        assert_eq!(job_label("mystery_job"), "mystery job");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
