//! The background workers a box may switch off — as ONE setting.
//!
//! Every worker already had a documented kill switch (`THEDOREY_CAPTURE_RECOVERY=0`,
//! `THEDOREY_LIBRARY_ORGANIZE=0`, …). They were env-only because a headless box
//! has no UI, but on the bench the reason somebody reaches for one is a Pi whose
//! screen stutters while four workers share four cores — which is a decision
//! made while looking at the screen.
//!
//! So this module owns a single pref (`workers_off`, a JSON array of ids) and
//! WRITES the corresponding variables into the process, which keeps every
//! existing check unchanged: each module still asks
//! `std::env::var(ITS_ENV) == "0"`, and the answer is now the same one About
//! shows. Clearing a switch restores whatever the deployment had set, because
//! a unit drop-in is the operator's, not the app's to delete.
//!
//! Honestly: a worker that reads its switch once at launch (the ones spawned
//! from `lib.rs`) keeps running until the next start. Every worker here re-reads
//! it at the top of a pass or not at all, so the row says "from the next pass,
//! or the next restart" rather than promising either.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

/// One worker About can turn off. `note` is what it costs to keep it on,
/// because "off" without a consequence is a checkbox nobody can judge.
pub struct Worker {
    pub id: &'static str,
    pub label: &'static str,
    pub env: &'static str,
    pub note: &'static str,
}

/// The list, in the order About draws it. Ids are stable (they are the pref's
/// vocabulary); labels are what a person reads.
pub const WORKERS: &[Worker] = &[
    Worker {
        id: "capture_recovery",
        label: "Capture recovery",
        env: "THEDOREY_CAPTURE_RECOVERY",
        note: "Repairs a partial capture, files a defect and rebooks the next airing",
    },
    Worker {
        id: "library_organize",
        label: "Library organizer",
        env: "THEDOREY_LIBRARY_ORGANIZE",
        note: "Surveys the library every six hours and merges cut segments",
    },
    Worker {
        id: "auto_record",
        label: "Auto-record suggestions",
        env: "THEDOREY_AUTO_RECORD",
        note: "Scores the next 24 h of guide airings against what you watch",
    },
    Worker {
        id: "factcheck",
        label: "Claim checks",
        env: "THEDOREY_FACTCHECK",
        note: "Checks the claims in stored articles against the library",
    },
    Worker {
        id: "entities",
        label: "Knowledge graph",
        env: "THEDOREY_ENTITIES",
        note: "Extracts entities, quotes and categories from articles and episodes",
    },
    Worker {
        id: "music_library",
        label: "Songs from radio",
        env: "THEDOREY_MUSIC_LIBRARY",
        note: "Cuts the songs a station announced out of radio captures",
    },
    Worker {
        id: "music_lyrics",
        label: "Song lyrics",
        env: "THEDOREY_MUSIC_LYRICS",
        note: "Transcribes lyrics with whisper (needs speech-to-text installed)",
    },
    Worker {
        id: "car_watch",
        label: "Car watches",
        env: "THEDOREY_CAR_WATCH",
        note: "Keeps looking for the cars a saved search is watching",
    },
    Worker {
        id: "car_analysis",
        label: "Car listing analysis",
        env: "THEDOREY_CAR_ANALYSIS",
        note: "Has the local model read new listings",
    },
    Worker {
        id: "stream_codecs",
        label: "Channel codec probe",
        env: "THEDOREY_STREAM_CODECS",
        note: "Probes your starred channels so the guide can badge what needs a transcode",
    },
];

pub const PREF: &str = "workers_off";

static OFF: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
/// Each variable's value from BEFORE this app ever wrote it.
static ORIGINALS: OnceLock<HashMap<&'static str, Option<String>>> = OnceLock::new();

fn store() -> &'static Mutex<HashSet<String>> {
    OFF.get_or_init(|| Mutex::new(HashSet::new()))
}

fn worker(id: &str) -> Option<&'static Worker> {
    WORKERS.iter().find(|worker| worker.id == id)
}

/// Is this worker switched off by ABOUT (not by the deployment)?
pub fn chosen_off(id: &str) -> bool {
    store()
        .lock()
        .map(|set| set.contains(id))
        .unwrap_or(false)
}

/// The ids About has switched off, in the list's order.
pub fn off_list() -> Vec<String> {
    WORKERS
        .iter()
        .filter(|worker| chosen_off(worker.id))
        .map(|worker| worker.id.to_string())
        .collect()
}

/// Every worker's switch as one document: what it is, whether it is on, and
/// whether the DEPLOYMENT also has an opinion.
pub fn status() -> Vec<serde_json::Value> {
    WORKERS
        .iter()
        .map(|worker| {
            serde_json::json!({
                "id": worker.id,
                "label": worker.label,
                "env": worker.env,
                "note": worker.note,
                "on": is_on(worker.id),
                // The deployment's own `=0` is not the app's to clear.
                "envOff": env_off(worker.id),
                "chosenOff": chosen_off(worker.id),
            })
        })
        .collect()
}

pub fn env_off(id: &str) -> bool {
    worker(id)
        .map(|worker| {
            std::env::var(worker.env)
                .map(|value| value.trim() == "0")
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

/// Is the worker running? False when About switched it off or the deployment
/// set its variable to 0.
pub fn is_on(id: &str) -> bool {
    !chosen_off(id) && !env_off(id)
}

/// Apply a set of ids: validate, remember them, and write the variables.
pub fn set_off(ids: &[String]) -> Result<(), String> {
    let mut next = HashSet::new();
    for raw in ids {
        let id = raw.trim();
        let Some(worker) = worker(id) else {
            return Err(format!(
                "unknown worker '{id}' — use one of: {}",
                WORKERS
                    .iter()
                    .map(|w| w.id)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        };
        next.insert(worker.id.to_string());
    }
    if let Ok(mut set) = store().lock() {
        *set = next.clone();
    }
    apply(&next);
    Ok(())
}

/// Write the variables for a chosen set. Captures the deployment's own values
/// the first time it runs, so turning a worker back on restores them.
fn apply(off: &HashSet<String>) {
    let originals = ORIGINALS.get_or_init(|| {
        WORKERS
            .iter()
            .map(|worker| (worker.env, std::env::var(worker.env).ok()))
            .collect()
    });
    for worker in WORKERS {
        if off.contains(worker.id) {
            std::env::set_var(worker.env, "0");
        } else {
            match originals.get(worker.env).and_then(|value| value.as_ref()) {
                Some(value) => std::env::set_var(worker.env, value),
                None => std::env::remove_var(worker.env),
            }
        }
    }
}

/// Startup restore: the pref is the app's record, and it is applied before any
/// worker is spawned (a launch-time switch check then sees the right answer).
pub fn restore(json: Option<&str>) {
    let ids: Vec<String> = json
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default();
    let _ = set_off(&ids);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_a_worker_off_writes_its_variable_and_clearing_restores_it() {
        let original = std::env::var("THEDOREY_FACTCHECK").ok();
        std::env::remove_var("THEDOREY_FACTCHECK");

        set_off(&["factcheck".to_string()]).unwrap();
        assert!(!is_on("factcheck"), "About's switch is the answer");
        assert_eq!(std::env::var("THEDOREY_FACTCHECK").unwrap(), "0");
        assert!(is_on("capture_recovery"), "the others are untouched");

        set_off(&[]).unwrap();
        assert!(is_on("factcheck"));
        // Clearing restores what this process had before the app ever wrote the
        // variable; it is never deleted by the app on a box that set it.
        assert_ne!(
            std::env::var("THEDOREY_FACTCHECK").ok().as_deref(),
            Some("0"),
            "a cleared switch is not an off switch"
        );

        match original {
            Some(value) => std::env::set_var("THEDOREY_FACTCHECK", value),
            None => std::env::remove_var("THEDOREY_FACTCHECK"),
        }
        set_off(&[]).unwrap();
    }

    #[test]
    fn an_unknown_worker_is_refused_rather_than_stored() {
        let error = set_off(&["nonsense".to_string()]).unwrap_err();
        assert!(error.contains("unknown worker"), "{error}");
        assert!(
            error.contains("capture_recovery"),
            "the refusal names the ids a caller may use: {error}"
        );
        assert!(!chosen_off("nonsense"), "nothing unknown is stored");
    }
}
