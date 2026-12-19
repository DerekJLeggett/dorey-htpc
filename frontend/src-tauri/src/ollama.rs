// Local Ollama client — the LLM layer on top of the whisper transcript.
//
// Ollama has no speech-to-text API, so faster-whisper still produces the
// captions; this module feeds that text to a locally running Ollama for
// real-time features (live summary first). The endpoint defaults to 127.0.0.1
// (never `localhost` — see AGENTS notes on IPv6 resolution); About's "Ollama
// host" field points every call at another machine (a headless box can use the
// desktop GPU's server), and THEDOREY_OLLAMA_URL is the deployment override.
// Precedence is About choice > THEDOREY_OLLAMA_URL > the built-in default.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const DEFAULT_URL: &str = "http://127.0.0.1:11434";
const DEFAULT_MODEL: &str = "qwen3.5";
/// Transcript tail handed to the model — keeps prompts small and fast.
const MAX_TRANSCRIPT_CHARS: usize = 6000;

static BASE_URL: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn base_url_slot() -> &'static RwLock<Option<String>> {
    BASE_URL.get_or_init(|| RwLock::new(None))
}

/// The About-screen endpoint, already normalized, when one is chosen.
pub fn preferred_base_url() -> Option<String> {
    base_url_slot().read().ok().and_then(|slot| slot.clone())
}

/// The deployment override (`THEDOREY_OLLAMA_URL`), normalized.
pub fn env_base_url() -> Option<String> {
    env_choice("THEDOREY_OLLAMA_URL").map(|url| normalize_url(Some(&url)))
}

pub fn default_base_url() -> &'static str {
    DEFAULT_URL
}

/// Replace the About-screen endpoint. Blank/None clears it (env/default apply).
/// Validated here, not at request time: a typo must fail in the field the user
/// typed it into, and every AI call afterwards uses whatever passed.
pub fn set_base_url(url: Option<&str>) -> Result<Option<String>, String> {
    let cleaned = match url.map(str::trim).filter(|u| !u.is_empty()) {
        Some(raw) => Some(validate_base_url(raw)?),
        None => None,
    };
    if let Ok(mut slot) = base_url_slot().write() {
        *slot = cleaned.clone();
    }
    Ok(cleaned)
}

pub fn base_url() -> String {
    resolve_base_url(preferred_base_url(), env_base_url())
}

/// Precedence in one pure place (About choice > env > default).
fn resolve_base_url(preferred: Option<String>, env: Option<String>) -> String {
    preferred.or(env).unwrap_or_else(|| DEFAULT_URL.to_string())
}

/// Normalize what a user typed into an Ollama endpoint. A bare `host:port`
/// gets `http://` (people paste either form), a trailing `/` or `/api` is
/// dropped — `ollama serve` documents the base as `host:11434`, and everyone
/// who copies the API path from a curl example would otherwise request
/// `/api/api/tags`. A path PREFIX is kept, because Ollama is often behind a
/// reverse proxy.
pub fn validate_base_url(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("an Ollama host is required".into());
    }
    let candidate = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let parsed =
        reqwest::Url::parse(&candidate).map_err(|e| format!("'{raw}' is not a URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("'{raw}' must be http:// or https://"));
    }
    if parsed.host_str().is_none() {
        return Err(format!("'{raw}' has no host"));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(format!("'{raw}' must not carry a query or fragment"));
    }
    let mut url = candidate.trim_end_matches('/').to_string();
    if let Some(stripped) = url.strip_suffix("/api") {
        url = stripped.trim_end_matches('/').to_string();
    }
    Ok(url)
}

// ---------------------------------------------------------------------------
// Model choice (About screen) + registry pulls
// ---------------------------------------------------------------------------
//
// Precedence: the model picked in About > THEDOREY_OLLAMA_MODEL > the built-in
// default. The About choice is persisted by the command layer (prefs key
// `ollama_model`) and restored into this process-global slot at startup, so
// every task — chat, embeddings, vision, tool calls, briefings — follows one
// answer. An explicit click beats a deployment env var, and the About screen
// always shows which model is actually in force.

static PREFERRED_MODEL: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn preferred_slot() -> &'static RwLock<Option<String>> {
    PREFERRED_MODEL.get_or_init(|| RwLock::new(None))
}

/// Replace the app-wide model choice. Blank clears it (env/default apply).
pub fn set_preferred_model(model: Option<&str>) {
    let cleaned = model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string);
    if let Ok(mut slot) = preferred_slot().write() {
        *slot = cleaned;
    }
}

/// The About-screen choice, when one is set.
pub fn preferred_model() -> Option<String> {
    preferred_slot().read().ok().and_then(|slot| slot.clone())
}

/// A non-blank environment choice (`THEDOREY_OLLAMA_*`), if any.
fn env_choice(var: &str) -> Option<String> {
    std::env::var(var)
        .ok()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
}

fn env_model() -> Option<String> {
    env_choice("THEDOREY_OLLAMA_MODEL")
}

pub fn default_model() -> String {
    preferred_model()
        .or_else(env_model)
        .unwrap_or_else(|| DEFAULT_MODEL.to_string())
}

// ---------------------------------------------------------------------------
// Per-task model pins (About's routing rows)
// ---------------------------------------------------------------------------
//
// The app-wide choice is one answer for every job; a per-task pin is the
// narrowest instruction the user can give ("summaries on the big model, voice
// on the fast one") without changing anything else. Persisted by the command
// layer as one JSON prefs blob and restored at startup.

static TASK_PINS: OnceLock<RwLock<BTreeMap<String, String>>> = OnceLock::new();

fn task_pins_slot() -> &'static RwLock<BTreeMap<String, String>> {
    TASK_PINS.get_or_init(|| RwLock::new(BTreeMap::new()))
}

/// Pin one task to a model. Blank clears the pin (the app-wide choice applies).
pub fn set_task_pin(task: &str, model: Option<&str>) {
    let Ok(mut pins) = task_pins_slot().write() else {
        return;
    };
    match model.map(str::trim).filter(|m| !m.is_empty()) {
        Some(model) => {
            pins.insert(task.to_string(), model.to_string());
        }
        None => {
            pins.remove(task);
        }
    }
}

/// Replace every pin (startup restore from the persisted prefs blob).
pub fn set_task_pins(pins: BTreeMap<String, String>) {
    let cleaned = pins
        .into_iter()
        .map(|(task, model)| (task.trim().to_string(), model.trim().to_string()))
        .filter(|(task, model)| !task.is_empty() && !model.is_empty())
        .collect();
    if let Ok(mut slot) = task_pins_slot().write() {
        *slot = cleaned;
    }
}

/// The pinned model for one task, when the user pinned one.
pub fn task_pin(task: &str) -> Option<String> {
    task_pins_slot()
        .read()
        .ok()
        .and_then(|pins| pins.get(task).cloned())
}

/// Pure precedence for one task, so the routing is testable without Ollama.
///
/// 1. the task's own pin (About's per-row picker) when it can do the job;
/// 2. the app-wide choice (About pick or env) when it can serve the task;
/// 3. the fit report's pick for the task;
/// 4. the app-wide choice anyway (the report did not know — Ollama down, or a
///    model it cannot describe), then `fallback`.
///
/// The returned token is the `TaskRouting.source` the About screen shows.
fn resolve_task_model(
    task_pin: Option<String>,
    task_pin_serves: bool,
    choice: Option<String>,
    choice_serves: bool,
    task_pick: Option<String>,
    fallback: &str,
) -> (String, &'static str) {
    if let (Some(model), true) = (&task_pin, task_pin_serves) {
        return (model.clone(), "task");
    }
    if let (Some(model), true) = (&choice, choice_serves) {
        return (model.clone(), "choice");
    }
    if let Some(pick) = task_pick {
        return (pick, "fit");
    }
    if let Some(model) = choice {
        return (model, "choice");
    }
    (fallback.to_string(), "default")
}

/// Resolve one task's model: the task's own capability contract decides, not
/// one global answer.
///
/// Prose summaries need a completion model that fits the 16k chat context,
/// chapters need the same plus room for the transcript digest, tool calls need
/// a tools-capable model, vision needs an image model and search needs an
/// embedding model — so forcing one name on all of them either spills VRAM or
/// silently asks the wrong model to do the job. The fit report is cached (10
/// min) and prefers an already-loaded model on near-ties, because every switch
/// is a fresh llama-server load.
fn task_model(task: &str, task_env: Option<String>, fallback: &str) -> String {
    // A task-specific env pin (`THEDOREY_OLLAMA_EMBED_MODEL`, …) is narrower
    // than the app-wide choice, so it stands in for the choice here.
    let choice = task_env.or_else(|| preferred_model().or_else(env_model));
    let pin = task_pin(task);
    // `serves` folds in the timeout history: a model that just timed out on
    // this machine is not a serving choice, so the router moves to the fit
    // pick instead of paying the same timeout on every call.
    let pin_serves = pin
        .as_deref()
        .map(|model| serves(task, model))
        .unwrap_or(false);
    let choice_serves = choice
        .as_deref()
        .map(|model| serves(task, model))
        .unwrap_or(false);
    let mut pick = crate::ollama_fit::recommended_model(task);
    if let Some(model) = pick.clone() {
        // The fit pick is the FIRST answer, not the only one: once it has
        // outlived a whole budget it must not be handed the next job again, or
        // every turn pays the same timeout while a smaller installed model sits
        // idle (bench 2026-11-04: `analysis` timed out on a 4.7 GB coder model
        // 24/7 and the entity index never grew). The mark expires after an
        // hour, so a box that got faster returns to its own pick.
        if is_too_slow(&model) {
            pick = Some(
                crate::ollama_fit::fallback_model(task, &model).unwrap_or(model),
            );
        }
    }
    if pick.is_none() && !pin_serves {
        // Nothing usable installed: start the recommended download in the
        // background instead of blocking this request on it.
        crate::ollama_fit::ensure_task_model(task);
    }
    resolve_task_model(pin, pin_serves, choice, choice_serves, pick, fallback).0
}

/// Best model for one `ollama_fit` task (`analysis`, `chapters`, `tools`,
/// `live`, …): the task's own pin, then the explicit choice wherever it can do
/// the job, then the best fitting model for that job.
pub fn model_for(task: &str) -> String {
    task_model(task, None, DEFAULT_MODEL)
}

/// One task's resolved model, for the About screen: what will actually run
/// when that job comes up, and why (explicit choice / best fit / default).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRouting {
    pub task: String,
    pub label: String,
    pub model: String,
    /// `task` | `choice` | `fit` | `default`.
    pub source: String,
    /// The model pinned to this task in About, if any. It differs from `model`
    /// when the pin cannot do this job on this machine.
    pub pinned: Option<String>,
    /// Ollama's own measurement of the last load this machine paid for `model`,
    /// so a row can price the switch. `None` = this box never loaded that tag
    /// (the row says nothing rather than inventing a duration).
    pub last_load_ms: Option<u64>,
    pub last_load_at_ms: Option<u64>,
}

/// Resolved routing for every task. A READ: unlike `model_for` it never starts
/// a download, because opening About must not pull multi-GB models.
pub fn routing() -> Vec<TaskRouting> {
    let choice = preferred_model().or_else(env_model);
    let fallback = default_model();
    crate::ollama_fit::tasks()
        .into_iter()
        .map(|(task, label)| {
            let pin = task_pin(task);
            let pin_serves = pin
                .as_deref()
                .map(|model| crate::ollama_fit::model_can_task(task, model))
                .unwrap_or(false);
            let choice_serves = choice
                .as_deref()
                .map(|model| crate::ollama_fit::model_can_task(task, model))
                .unwrap_or(false);
            let pick = crate::ollama_fit::recommended_model(task);
            let (model, source) = resolve_task_model(
                pin.clone(),
                pin_serves,
                choice.clone(),
                choice_serves,
                pick,
                &fallback,
            );
            let (last_load_ms, last_load_at_ms) = crate::ollama::routing_load(&model);
            TaskRouting {
                model,
                task: task.to_string(),
                label: label.to_string(),
                source: source.to_string(),
                pinned: pin,
                last_load_ms,
                last_load_at_ms,
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Keeping the text model resident
// ---------------------------------------------------------------------------
//
// Ollama unloads an idle model after ~5 minutes, and a box with
// `OLLAMA_MAX_LOADED_MODELS=1` cannot hold two — so on this machine a model
// LOAD is the wait a person hears: 12 s for gemma3:4b, 26-32 s for
// llama3.2:3b and 299 s for qwen3:4b, every one of them paid inside a 180 s
// interactive budget (bench 2026-11-18, media-box). A warm boot — and a re-warm
// after a vision turn took the slot — turns the first question into a
// generation instead of a load.

const WARM_FIRST: Duration = Duration::from_secs(75);
const WARM_EVERY: Duration = Duration::from_secs(600);
const WARM_TIMEOUT: Duration = Duration::from_secs(240);

/// A switch a deployment can turn off: ABSENT is ON, only a stored `0` says
/// no, so an upgrade never silently stops warming a box that never asked
/// either way.
fn warm_enabled(value: Option<&str>) -> bool {
    !matches!(value.map(str::trim), Some("0"))
}

/// The request that loads a model and then PINS it: one token of output and
/// `keep_alive: -1`, because the point is the load, not the answer.
fn warm_body(model: &str) -> serde_json::Value {
    serde_json::json!({
        "model": model,
        "messages": [{ "role": "user", "content": "ok" }],
        "stream": false,
        "keep_alive": -1,
        "options": { "num_predict": 1, "temperature": 0.0 },
    })
}

/// Warm the model the INTERACTIVE jobs use (voice, MCP tool chat), through the
/// same retry ladder and host fallback every other turn rides.
fn warm_text_model() -> Result<String, String> {
    let model = model_for("tools");
    // Through the gate like any other turn: Ollama serves one request at a
    // time, so a warm-up that ran beside a real turn would just be the second
    // request in its queue — and the least useful one on the machine.
    let _turn = take_turn(false);
    post_chat_at(&base_url(), &warm_body(&model), &model, WARM_TIMEOUT).map(|_| model)
}

/// Keep the box's text model resident, from boot. It never queues in front of
/// a person: `interactive_busy` means somebody is already waiting, and a
/// warm-up is the least important turn on the machine.
pub fn spawn_warmup() {
    std::thread::spawn(|| {
        std::thread::sleep(WARM_FIRST);
        let mut last_error: Option<std::time::Instant> = None;
        loop {
            let on = warm_enabled(std::env::var("THEDOREY_OLLAMA_WARM").ok().as_deref());
            if on && !interactive_busy() {
                match warm_text_model() {
                    Ok(model) => {
                        if last_error.take().is_some() {
                            eprintln!("[ollama] {model} is resident again");
                        }
                    }
                    Err(e) => {
                        // A host that is down is not news on every tick.
                        let fresh = last_error
                            .map(|at| at.elapsed() > Duration::from_secs(1800))
                            .unwrap_or(true);
                        if fresh {
                            eprintln!("[ollama] could not keep the text model resident: {e}");
                            last_error = Some(std::time::Instant::now());
                        }
                    }
                }
            }
            std::thread::sleep(WARM_EVERY);
        }
    });
}

#[cfg(test)]
mod warm_tests {
    use super::*;

    #[test]
    fn a_warm_up_pins_the_model_and_asks_for_one_token() {
        let body = warm_body("llama3.2:3b");
        assert_eq!(body["model"], "llama3.2:3b");
        assert_eq!(body["keep_alive"], -1);
        assert_eq!(body["stream"], false);
        assert_eq!(body["options"]["num_predict"], 1);
        assert_eq!(body["messages"].as_array().map(|m| m.len()), Some(1));
    }

    #[test]
    fn warming_is_on_unless_somebody_stored_off() {
        assert!(warm_enabled(None));
        assert!(warm_enabled(Some("1")));
        assert!(!warm_enabled(Some("0")));
        assert!(!warm_enabled(Some(" 0 ")));
    }
}

#[cfg(test)]
mod turn_gate_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    /// Ollama serves one request per model, so a second turn of ours must wait
    /// for the first instead of queueing inside its own budget — and a person's
    /// turn must be the one that gets the model next.
    ///
    /// Both halves are ONE test on purpose: the gate is process-wide, so two
    /// test functions would contend with each other and the ordering below
    /// would be a race between the tests rather than a property of the gate.
    /// A background turn used to hold the only model slot for its whole budget,
    /// and a person's turn could only order itself ahead of turns that had not
    /// started — so a spoken command waited minutes. This drives the real
    /// streaming read against a stub that keeps generating, with a person
    /// arriving 200 ms in, and requires the turn to hand the slot back at once.
    #[test]
    fn a_background_turn_hands_the_model_back_the_moment_a_person_waits() {
        use std::io::{Read as _, Write as _};
        use std::time::{Duration, Instant};
        let _lock = super::model_state_lock();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub host");
        let address = listener.local_addr().expect("the stub's address");
        std::thread::spawn(move || {
            let Ok((mut socket, _)) = listener.accept() else {
                return;
            };
            let mut request = [0u8; 2048];
            let _ = socket.read(&mut request);
            let _ = socket.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n",
            );
            for _ in 0..80 {
                if socket
                    .write_all(b"{\"message\":{\"content\":\"x\"},\"done\":false}\n")
                    .is_err()
                {
                    return;
                }
                let _ = socket.flush();
                std::thread::sleep(Duration::from_millis(25));
            }
        });

        let person = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(200));
            let _waiting = super::InteractiveGuard::take();
            std::thread::sleep(Duration::from_millis(400));
        });

        let started = Instant::now();
        let outcome = super::post_chat_yielding_at(
            &format!("http://{address}"),
            &serde_json::json!({ "model": "stub", "messages": [] }),
            "stub",
            Duration::from_secs(10),
        );
        let waited = started.elapsed();
        person.join().expect("the person's thread");

        assert!(
            matches!(outcome, Err(super::Yielded::ForPerson)),
            "the turn did not hand the slot back: {outcome:?}"
        );
        assert!(
            waited < Duration::from_secs(2),
            "handing the slot back took {waited:?}"
        );
    }

    /// The prefill case, which the streaming reader could not cover: a stub
    /// sends its headers and then NOTHING (what a 2,254-word prefill sounds
    /// like) while a person arrives. The turn must give the box back in about
    /// a read timeout, not after 123 s of silence.
    #[test]
    fn a_background_turn_stops_during_a_silent_prefill() {
        use std::io::{Read as _, Write as _};
        use std::time::{Duration, Instant};
        let _lock = super::model_state_lock();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub host");
        let address = listener.local_addr().expect("the stub's address");
        std::thread::spawn(move || {
            let Ok((mut socket, _)) = listener.accept() else {
                return;
            };
            let mut request = [0u8; 2048];
            let _ = socket.read(&mut request);
            let _ = socket.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            );
            // Silence: this is the prefill.
            std::thread::sleep(Duration::from_secs(3));
            let _ = socket.write_all(b"0\r\n\r\n");
        });

        let person = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(150));
            let _waiting = super::InteractiveGuard::take();
            std::thread::sleep(Duration::from_millis(600));
        });
        let started = Instant::now();
        let outcome = super::post_chat_abortable(
            &format!("http://{address}"),
            &serde_json::json!({ "model": "stub", "messages": [] }),
            "stub",
            Duration::from_secs(10),
        );
        let waited = started.elapsed();
        person.join().expect("the person's thread");
        assert!(
            matches!(outcome, Err(super::Yielded::ForPerson)),
            "a silent prefill was not interrupted: {outcome:?}"
        );
        assert!(
            waited < Duration::from_secs(2),
            "the person waited {waited:?} for a prefill that had not sent a byte"
        );
    }

    #[test]
    fn one_turn_at_a_time_and_a_persons_turn_first() {
        // A: our own passes never overlap.
        let active = std::sync::Arc::new(AtomicUsize::new(0));
        let peak = std::sync::Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::new();
        for _ in 0..4 {
            let active = active.clone();
            let peak = peak.clone();
            workers.push(std::thread::spawn(move || {
                let _turn = take_turn(false);
                peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(10));
                active.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(
            peak.load(Ordering::SeqCst),
            1,
            "two turns held the model at once"
        );

        // B: a person does NOT queue behind a background pass, and a second
        // background pass does not start beside the first.
        let order = std::sync::Arc::new(Mutex::new(Vec::new()));
        let held = take_turn(false);
        let (done, waited) = mpsc::channel();
        let interactive = {
            let order = order.clone();
            std::thread::spawn(move || {
                let _turn = take_turn(true);
                order.lock().unwrap().push("interactive");
                done.send(()).ok();
            })
        };
        waited.recv_timeout(Duration::from_secs(5)).expect(
            "a person's turn must not wait for a background pass: prefill is already sent, so \
             queueing behind it is what made a spoken command take minutes",
        );
        interactive.join().unwrap();
        let background = {
            let order = order.clone();
            std::thread::spawn(move || {
                let _turn = take_turn(false);
                order.lock().unwrap().push("background");
            })
        };
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(
            *order.lock().unwrap(),
            vec!["interactive"],
            "a second background pass started beside the one already running"
        );
        drop(held);
        background.join().unwrap();
        assert_eq!(*order.lock().unwrap(), vec!["interactive", "background"]);
    }

    /// A pin only the warm-up sends does not survive the next turn: every
    /// request carries its own keep-alive, and Ollama's default is five
    /// minutes, so an ordinary analysis REPLACED the `-1` the warm-up stored
    /// and the model unloaded between passes.
    #[test]
    fn every_turn_carries_the_keep_alive_so_the_pin_survives_it() {
        assert_eq!(
            keep_alive_secs(None),
            -1,
            "resident unless the box says otherwise"
        );
        assert_eq!(keep_alive_secs(Some("600")), 600);
        assert_eq!(keep_alive_secs(Some(" 0 ")), 0);
        assert_eq!(
            keep_alive_secs(Some("forever")),
            -1,
            "junk falls back to resident"
        );
        let body = chat_request_body("sys", "user", "llama3.2:3b", None, &[]);
        assert_eq!(body["keep_alive"], keep_alive_value());
        assert_eq!(warm_body("llama3.2:3b")["keep_alive"], body["keep_alive"]);
    }

    /// Only a vision turn takes the slot away from the text model: a text turn
    /// must not arm a re-warm of the model it is already using.
    #[test]
    fn only_a_vision_turn_hands_the_slot_back() {
        assert!(rearms_text_model("vision"));
        for task in ["analysis", "chapters", "tools", "live", "embedding"] {
            assert!(!rearms_text_model(task), "{task} keeps the text model");
        }
    }

    /// Live probe — needs Ollama on this box:
    /// `cargo test --lib ollama::turn_gate_tests::live_text_model_stays_resident
    /// -- --ignored --nocapture`
    ///
    /// The warm-up's whole point, measured ACROSS the turn that used to undo it:
    /// every request carries Ollama's keep-alive (default five minutes) and it
    /// REPLACES the stored one, so before 2026-11-18 a pinned model expired five
    /// minutes after an ordinary analysis and the next turn paid the load.
    #[test]
    #[ignore]
    fn live_text_model_stays_resident() {
        // The app's task pins live in its own store, which a bare test binary
        // never restores, so the model is NAMED: `THEDOREY_PROBE_MODEL`, else
        // the route this box serves text work from. A probe that asked for the
        // fit pick instead warmed `qwen3:4b` — a tag the app does not use here —
        // and spent four minutes failing to load it on a busy box.
        let model = std::env::var("THEDOREY_PROBE_MODEL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| model_for("tools"));
        {
            let _turn = take_turn(false);
            if let Err(e) = post_chat_at(&base_url(), &warm_body(&model), &model, WARM_TIMEOUT)
            {
                // A box whose only slot is busy with another model cannot load
                // this one inside the warm-up bound. That is a fact about the
                // BOX, not about the pin, and reporting it as a pin failure
                // would be a lie — so say what happened and stop.
                println!(
                    "[live] SKIPPED — could not measure: {model} did not load in {WARM_TIMEOUT:?} ({e})"
                );
                return;
            }
        }
        // A model that is ALREADY gone was taken by another turn between the
        // warm-up and this read — that is the box, not the pin, and this probe
        // cannot measure a model that is not there.
        let Some((size, until)) = residency(&model) else {
            println!(
                "[live] SKIPPED — could not measure: {model} was not resident after the warm-up \
                 (another turn took the slot)"
            );
            return;
        };
        println!("[live] {model} resident: {size} bytes, pinned until {until}");
        assert!(
            until.as_str() > "2100",
            "a keep_alive of -1 must pin the model far into the future, got {until}"
        );

        // An ordinary turn on the SAME model, through the same body builder
        // every background job uses: this is the turn that used to reset it.
        let answer = chat_with("Reply with the single word: ok", "ok", Some(model.as_str()), None, &[], "analysis")
            .expect("the turn must answer");
        println!("[live] turn answered: {:?}", answer.lines().next());
        let Some((after_size, after_until)) = residency(&model) else {
            println!(
                "[live] SKIPPED — could not measure: {model} left the slot during the turn \
                 (a vision turn or another job took it)"
            );
            return;
        };
        assert_eq!(after_size, size, "the same loaded model, not a reload");
        assert!(
            after_until >= until,
            "the turn moved the pin backwards ({until} -> {after_until}) — it reset \
             keep_alive to Ollama's five-minute default instead of carrying the pin"
        );
        println!("[live] still resident after a turn, pinned until {after_until}");
    }

    /// A busy box is not a slow model: the turn that timed out at 21:11 under
    /// load ~10 hopped a tool call onto `qwen3:4b`, evicting the resident text
    /// model. Under this rule nothing is parked until the box is quieter.
    #[test]
    fn a_busy_box_does_not_park_a_good_model() {
        assert!(!box_is_busy(Some(1.0), 6));
        assert!(!box_is_busy(Some(7.4), 6));
        assert!(box_is_busy(Some(7.5), 6));
        assert!(box_is_busy(Some(10.2), 6));
        assert!(
            !box_is_busy(None, 6),
            "an unreadable load average is not evidence of a busy box"
        );
        assert!(
            !box_is_busy(Some(99.0), 0),
            "a box with no core count is unknown, not saturated"
        );
        let message = busy_message("llama3.2:3b", "tools", Duration::from_secs(180), 10.2);
        assert!(message.contains("busy"), "{message}");
        assert!(message.contains("nothing is parked"), "{message}");
        assert!(
            !message.contains("too slow"),
            "the model must not be blamed: {message}"
        );
    }

    /// `(size, expires_at)` for one model from `/api/ps` — the same read the
    /// probe asserts against.
    fn residency(model: &str) -> Option<(u64, String)> {
        let body = client(Duration::from_secs(5))
            .ok()?
            .get(format!("{}/api/ps", base_url()))
            .send()
            .ok()?
            .text()
            .ok()?;
        let doc: serde_json::Value = serde_json::from_str(&body).ok()?;
        let want = model.trim_end_matches(":latest");
        doc.get("models")?
            .as_array()?
            .iter()
            .find(|row| {
                row.get("name")
                    .and_then(|name| name.as_str())
                    .map(|name| name.trim_end_matches(":latest") == want)
                    .unwrap_or(false)
            })
            .map(|row| {
                (
                    row.get("size").and_then(|s| s.as_u64()).unwrap_or(0),
                    row.get("expires_at")
                        .and_then(|e| e.as_str())
                        .unwrap_or("")
                        .to_string(),
                )
            })
    }
}

/// The About rows that keep a model of their OWN once `model` is the app-wide
/// choice: the jobs it cannot serve (an embedding job stays on its own
/// specialist; a prose model cannot embed).
///
/// This is the list a "use one model everywhere" press has to report, because
/// every job still on another model is another llama-server load — Ollama
/// evicts the one the next turn needs, and the load IS the timeout on a small
/// card (bench 2026-11-04: three loads in 41 s, one of them 433 s). Pure, so
/// the notice is testable without Ollama.
pub fn tasks_outside(routing: &[TaskRouting], model: &str) -> Vec<String> {
    let norm = |s: &str| s.trim().trim_end_matches(":latest").to_ascii_lowercase();
    let want = norm(model);
    routing
        .iter()
        .filter(|row| norm(&row.model) != want)
        .map(|row| row.label.clone())
        .collect()
}

#[cfg(test)]
mod too_slow_file_tests {
    use super::*;

    /// A mark written by a previous run is still a mark; one older than the TTL
    /// is not, and clearing writes through so the next launch cannot undo it.
    #[test]
    fn a_too_slow_mark_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("thedorey-too-slow-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("ollama-too-slow.json");
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        std::fs::write(
            &file,
            format!(
                "{{\"probe-live:1b\":{},\"probe-stale:1b\":{}}}",
                now.saturating_sub(600_000),
                now.saturating_sub(7_200_000)
            ),
        )
        .expect("write the record");

        set_too_slow_file(file.clone());
        assert!(is_too_slow("probe-live:1b"), "a mark inside the hour survives a restart");
        assert!(!is_too_slow("probe-stale:1b"), "a mark older than the hour is dropped");

        clear_too_slow("probe-live:1b");
        let stored: BTreeMap<String, u64> = serde_json::from_str(
            &std::fs::read_to_string(&file).unwrap_or_default(),
        )
        .unwrap_or_default();
        assert!(!stored.contains_key("probe-live:1b"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod unify_tests {
    use super::*;

    fn row(label: &str, model: &str) -> TaskRouting {
        TaskRouting {
            task: label.to_ascii_lowercase(),
            label: label.into(),
            model: model.into(),
            source: "choice".into(),
            pinned: None,
            last_load_ms: None,
            last_load_at_ms: None,
        }
    }

    /// The notice must name exactly the jobs that will still load a second
    /// model; naming every row, or none, makes the press look useless.
    #[test]
    fn names_only_the_jobs_the_chosen_model_cannot_serve() {
        let routing = vec![
            row("Recording summary", "llama3.2:3b"),
            row("Thumbnail pick & caption", "llama3.2:3b"),
            row("Transcript semantic search", "nomic-embed-text"),
        ];
        assert_eq!(
            tasks_outside(&routing, "llama3.2:3b"),
            vec!["Transcript semantic search".to_string()]
        );

        // A `:latest` tag is the same model, not a second resident copy.
        let tagged = vec![row("Recording summary", "ornith:latest")];
        assert!(tasks_outside(&tagged, "ornith").is_empty());
    }
}

/// Pulls in flight, so a task asked twice does not download twice.
fn pulling_set() -> &'static Mutex<BTreeSet<String>> {
    static PULLING: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    PULLING.get_or_init(|| Mutex::new(BTreeSet::new()))
}

/// A pull that failed (or a model the registry does not have) is not retried
/// on every request: one attempt per hour is plenty for a multi-GB download.
const PULL_RETRY_AFTER: Duration = Duration::from_secs(60 * 60);

fn pull_failures() -> &'static Mutex<BTreeMap<String, (Instant, String)>> {
    static FAILURES: OnceLock<Mutex<BTreeMap<String, (Instant, String)>>> = OnceLock::new();
    FAILURES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// Models currently being downloaded from the registry.
pub fn pulling() -> Vec<String> {
    pulling_set()
        .lock()
        .map(|set| set.iter().cloned().collect())
        .unwrap_or_default()
}

/// Download one model from the registry (`POST /api/pull`).
///
/// Non-streaming on purpose: the call returns when the last layer is on disk,
/// so "done" cannot be confused with "started", and the caller has one result
/// to report. The timeout is generous — a 40 GB model on a slow line — while
/// chat calls keep their 3-minute bound.
pub fn pull_model(model: &str) -> Result<String, String> {
    let model = model.trim();
    if model.is_empty() {
        return Err("no model name to pull".into());
    }
    if crate::ollama_compat::is_openai(&base_url()) {
        return Err(format!(
            "{} is an OpenAI-compatible server (llama.cpp, vLLM, LM Studio), not an Ollama host: it has no model registry to pull from",
            base_url()
        ));
    }
    let body = serde_json::json!({ "model": model, "stream": false });
    let resp = client(Duration::from_secs(60 * 60))?
        .post(format!("{}/api/pull", base_url()))
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .map_err(|e| format!("ollama unreachable: {e}"))?;
    let status = resp.status();
    let text = resp.text().map_err(|e| format!("ollama read: {e}"))?;
    if !status.is_success() {
        let err = http_error_text_for(status.as_u16(), &text, Some(model));
        record_pull_failure(model, &err);
        return Err(err);
    }
    let status_text = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("status").and_then(|s| s.as_str()).map(str::to_string))
        .unwrap_or_else(|| "success".to_string());
    if let Ok(mut failures) = pull_failures().lock() {
        failures.remove(model);
    }
    Ok(status_text)
}

fn record_pull_failure(model: &str, error: &str) {
    if let Ok(mut failures) = pull_failures().lock() {
        failures.insert(model.to_string(), (Instant::now(), error.to_string()));
    }
}

fn pull_recently_failed(model: &str) -> Option<String> {
    let failures = pull_failures().lock().ok()?;
    let (at, error) = failures.get(model)?;
    (at.elapsed() < PULL_RETRY_AFTER).then(|| error.clone())
}

/// Start a registry download in the background unless one is already running
/// (or a recent attempt failed). Returns true when a new pull was started.
/// Used by "this task has no installed model" — the download must never block
/// the request that noticed the gap.
pub fn pull_in_background(model: &str) -> bool {
    let model = model.trim();
    if model.is_empty() || pull_recently_failed(model).is_some() {
        return false;
    }
    match pulling_set().lock() {
        Ok(mut set) => {
            if !set.insert(model.to_string()) {
                return false; // already downloading
            }
        }
        Err(_) => return false,
    }
    let owned = model.to_string();
    let spawned = std::thread::Builder::new()
        .name("ollama-pull".into())
        .spawn(move || {
            match pull_model(&owned) {
                Ok(status) => eprintln!("[ollama] pulled {owned}: {status}"),
                Err(e) => {
                    eprintln!("[ollama] pull {owned} failed: {e}");
                    record_pull_failure(&owned, &e);
                }
            }
            if let Ok(mut set) = pulling_set().lock() {
                set.remove(&owned);
            }
            // A newly installed model changes the fit report; drop the cache
            // so the next recommendation (and the About drawer) sees it.
            crate::ollama_fit::invalidate_cache();
        })
        .is_ok();
    if !spawned {
        if let Ok(mut set) = pulling_set().lock() {
            set.remove(model);
        }
    }
    spawned
}

fn normalize_url(raw: Option<&str>) -> String {
    let url = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_URL);
    url.trim_end_matches('/').to_string()
}

/// Context window pinned on every chat request. Without it Ollama inherits
/// whatever the model advertises (these GGUF builds claim 262144 tokens) or a
/// machine-wide `OLLAMA_CONTEXT_LENGTH`; on a 16 GB box that KV-cache
/// allocation fails and `/api/chat` answers 500 ("llama-server reported
/// out-of-memory during startup", or a llama-server crash 0xc0000409 on some
/// Q2 quants) instead of a completion. Our prompts are a few thousand tokens
/// at most (transcript tail 6000 chars, tool results capped at 8000 chars), so
/// a bounded window keeps the model loadable on any box.
const CHAT_NUM_CTX: u32 = 16_384;

fn num_ctx() -> u32 {
    std::env::var("THEDOREY_OLLAMA_NUM_CTX")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|v| *v >= 512)
        .unwrap_or(CHAT_NUM_CTX)
}

/// Ollama request options shared by every chat call.
fn chat_options(deterministic: bool) -> serde_json::Value {
    let mut options = serde_json::json!({ "num_ctx": num_ctx() });
    if deterministic {
        // Same transcript must not get a different tag list on every run.
        options["temperature"] = serde_json::json!(0);
    }
    options
}

/// Ollama's llama-server died while loading the model — the CUDA
/// flash-attention MMA kernel failed to reserve its dynamic shared memory on
/// Blackwell (sm_120, RTX 50-series) under the cuda_v13 backend. It reads
/// like OOM but is not: the memory fit succeeds and the process crashes in
/// warmup. Windows adds a 0xc0000409 STATUS_STACK_BUFFER_OVERRUN line that is
/// pure noise, which is why the raw body is unreadable in the UI.
fn is_llama_server_crash(text: &str) -> bool {
    text.contains("shared object initialization failed")
        || text.contains("llama-server process has terminated")
        || text.contains("0xc0000409")
}

/// Ollama's install is incomplete: the runner it spawns for every model
/// (`llama-server.exe` beside ollama.exe, or in `lib/ollama`) is gone. A
/// partial upgrade or an interrupted install leaves the server healthy —
/// `/api/version` answers, models list fine — while every load fails, and the
/// raw body is a wall of five candidate paths plus a cmake line that only
/// means something to someone building Ollama from source (bench 2026-10-21:
/// 0.40.7 install whose `lib/ollama` held only cublasLt64_13.dll).
fn is_missing_runner_binary(text: &str) -> bool {
    text.contains("llama-server binary not found")
}

/// The model is not pulled locally (`{"error":"model 'x' not found, try
/// pulling it first"}`, HTTP 404). Distinct from the two install defects
/// above: this one the app can fix itself with a registry pull.
fn is_model_missing(text: &str) -> bool {
    text.contains("try pulling it first") || text.contains("model not found")
}

/// What the user can actually do about a missing runner: nothing in the app
/// can restore it, so name the reinstall instead of printing search paths.
fn missing_runner_binary_text() -> &'static str {
    "ollama's llama-server runner binary is missing from the Ollama install \
(the server answers, but it cannot start any model). Reinstall or update \
Ollama — the install is incomplete."
}

/// Actionable replacement for that crash: the failure is state-dependent, so
/// a fresh process usually loads the same model fine — say that, then name
/// the durable workaround. Never quote the NTSTATUS wall.
fn llama_server_crash_text(model: Option<&str>) -> String {
    let what = match model {
        Some(m) => format!("ollama's llama-server crashed loading '{m}'"),
        None => "ollama's llama-server crashed loading the model".to_string(),
    };
    format!(
        "{what}: CUDA flash-attention kernel init failed (shared object \
initialization failed) — an Ollama bug on RTX 50 / Blackwell GPUs, not an \
out-of-memory. Retrying usually works. If it keeps happening: quit Ollama, \
set OLLAMA_FLASH_ATTENTION=0, and start it again."
    )
}

/// The error text Ollama actually sent. A bare `error_for_status()` hides it
/// ("HTTP status server error (500 Internal Server Error)"), yet the body is
/// what says why (out of memory, model not found, context overflow) — except
/// for the flash-attention crash above, which is replaced by the hint.
fn http_error_text_for(status: u16, body: &str, model: Option<&str>) -> String {
    let detail = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .unwrap_or_else(|| body.trim().to_string());
    if is_missing_runner_binary(&detail) {
        return format!(
            "ollama error: HTTP {status}: {}",
            missing_runner_binary_text()
        );
    }
    if is_llama_server_crash(&detail) {
        return format!(
            "ollama error: HTTP {status}: {}",
            llama_server_crash_text(model)
        );
    }
    let detail = cap_chars(detail.trim(), 400);
    if detail.is_empty() {
        format!("ollama error: HTTP {status}")
    } else {
        format!("ollama error: HTTP {status}: {detail}")
    }
}

/// How long a model stays loaded after a turn.
///
/// The warm-up pins the text model with `keep_alive: -1`, and that pin used to
/// survive exactly until the next turn: every request carries its OWN
/// keep-alive (Ollama's default is five minutes) and it REPLACES the stored
/// one, so `/api/ps` showed a model warmed with `-1` expiring five minutes
/// after an ordinary analysis — and the following turn paid the load again
/// (bench 2026-11-18, media-box: 26-32 s for `llama3.2:3b`, and 750 s while a
/// bigger model was loading in the same slot). Sending the same value on every
/// turn is what makes the pin hold between passes.
fn keep_alive_secs(raw: Option<&str>) -> i64 {
    raw.and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(-1)
}

fn keep_alive_value() -> serde_json::Value {
    serde_json::json!(keep_alive_secs(
        std::env::var("THEDOREY_OLLAMA_KEEP_ALIVE").ok().as_deref()
    ))
}

/// Body of a non-streaming chat turn; split out so the request shape (bounded
/// `num_ctx`) is testable without a server.
fn chat_request_body(
    system: &str,
    user: &str,
    model: &str,
    format: Option<&str>,
    images: &[String],
) -> serde_json::Value {
    let mut message = serde_json::json!({ "role": "user", "content": user });
    if !images.is_empty() {
        message["images"] = serde_json::json!(images);
    }
    let mut body = serde_json::json!({
        "model": model,
        "stream": false,
        "think": false,
        "keep_alive": keep_alive_value(),
        "messages": [
            { "role": "system", "content": system },
            message,
        ],
        "options": chat_options(format.is_some()),
    });
    if let Some(format) = format {
        body["format"] = serde_json::json!(format);
    }
    body
}

// ---------------------------------------------------------------------------
// What a load costs here: Ollama's own measurement, per model
// ---------------------------------------------------------------------------
//
// "Switching to this model costs a load" is only useful advice if it says how
// long that takes, and it is not a guess: every `/api/chat` response carries
// `load_duration` (ns), Ollama's measurement of the load it paid for THIS
// turn — 0 when the model was already resident. It is kept per model because
// the question is asked per model on About's shelf, and it outlives the
// process for the reason the too-slow marks do: a deploy restarts the app,
// and the first question after it is exactly what a switch costs here.
//
// The number describes a REAL switch (the model was not resident when the turn
// arrived), which is why it varies so much: a load measured while another
// generation holds the GPU is minutes rather than seconds.

/// One model's last measured load: Ollama's `load_duration`, and when.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTime {
    pub model: String,
    pub ms: u64,
    pub at_ms: u64,
}

const LOAD_TIMES_MAX: usize = 40;
/// A measurement older than this describes a different Ollama (or a different
/// GPU): the shelf says nothing rather than a number nobody should trust.
const LOAD_TIMES_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;

static LOAD_TIMES: OnceLock<Mutex<Vec<LoadTime>>> = OnceLock::new();
static LOAD_TIMES_FILE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn load_times_slot() -> &'static Mutex<Vec<LoadTime>> {
    LOAD_TIMES.get_or_init(|| Mutex::new(Vec::new()))
}

fn load_times_path() -> &'static Mutex<Option<PathBuf>> {
    LOAD_TIMES_FILE.get_or_init(|| Mutex::new(None))
}

/// Ollama's `load_duration` (ns) as milliseconds. Absent, zero, unparsable:
/// `None` — a resident model reports 0, which measured no load at all.
pub fn parse_load_duration(body: &str) -> Option<u64> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let ns = v.get("load_duration")?.as_u64()?;
    (ns > 0).then(|| (ns + 500_000) / 1_000_000)
}

/// Record what THIS turn paid to load `model`, and write it through. Called on
/// every successful chat response; a resident model adds nothing.
pub fn note_load_duration(model: &str, body: &str) {
    let Some(ms) = parse_load_duration(body) else {
        return;
    };
    let at_ms = unix_ms();
    let rows = {
        let Ok(mut slot) = load_times_slot().lock() else {
            return;
        };
        slot.retain(|row| row.model != model);
        slot.insert(
            0,
            LoadTime {
                model: model.to_string(),
                ms,
                at_ms,
            },
        );
        slot.truncate(LOAD_TIMES_MAX);
        slot.clone()
    };
    save_load_times(&rows);
    eprintln!("[ollama] {model} took {ms} ms to load (Ollama's own measurement)");
}

/// Every measured load, newest first.
pub fn load_times() -> Vec<LoadTime> {
    load_times_slot()
        .lock()
        .map(|slot| slot.clone())
        .unwrap_or_default()
}

/// The last measured load of one model, if this machine has loaded it.
pub fn last_load(model: &str) -> Option<LoadTime> {
    load_times().into_iter().find(|row| row.model == model)
}

/// The same measurement in the shape a routing row carries: `(ms, at_ms)`, or
/// `(None, None)` for a tag this machine has never loaded.
pub fn routing_load(model: &str) -> (Option<u64>, Option<u64>) {
    match last_load(model) {
        Some(row) => (Some(row.ms), Some(row.at_ms)),
        None => (None, None),
    }
}

#[cfg(test)]
mod routing_load_tests {
    use super::*;

    /// A routing row can only say what a tag has COST to load here: a tag this
    /// machine never loaded has no number (not a zero), and a resident model's
    /// turn reports no load at all.
    #[test]
    fn only_a_paid_load_answers_for_a_routing_row() {
        assert_eq!(routing_load("probe-routing-never:1b"), (None, None));

        note_load_duration("probe-routing:1b", r#"{"load_duration":2300000000}"#);
        let (ms, at) = routing_load("probe-routing:1b");
        assert_eq!(ms, Some(2300), "2.3 s of load_duration, in milliseconds");
        assert!(at.unwrap_or(0) > 0, "and when it happened");

        // Resident: Ollama reports 0 ns, so the turn measured no load and the
        // earlier measurement still describes the last load this box paid.
        note_load_duration("probe-routing:1b", r#"{"load_duration":0}"#);
        assert_eq!(routing_load("probe-routing:1b").0, Some(2300));
    }
}

/// Point the record at a file and restore what is in it. Missing or corrupt
/// reads as empty; stamps past the TTL are dropped.
pub fn set_load_times_file(path: PathBuf) {
    if let Ok(mut slot) = load_times_path().lock() {
        *slot = Some(path.clone());
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(rows) = serde_json::from_str::<Vec<LoadTime>>(&text) else {
        return;
    };
    let now = unix_ms();
    let mut kept: Vec<LoadTime> = rows
        .into_iter()
        .filter(|row| now.saturating_sub(row.at_ms) < LOAD_TIMES_TTL_MS)
        .collect();
    kept.sort_by(|a, b| b.at_ms.cmp(&a.at_ms));
    kept.truncate(LOAD_TIMES_MAX);
    if let Ok(mut slot) = load_times_slot().lock() {
        *slot = kept;
    }
}

fn save_load_times(rows: &[LoadTime]) {
    let path = load_times_path().lock().ok().and_then(|slot| slot.clone());
    let Some(path) = path else {
        return;
    };
    let Ok(text) = serde_json::to_string_pretty(rows) else {
        return;
    };
    // `.tmp` + rename, like every other record here: a crash mid-write must
    // not leave half a document that reads as no measurements at all.
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn chat_response_text_for(
    resp: reqwest::blocking::Response,
    model: Option<&str>,
) -> Result<String, String> {
    let status = resp.status();
    let body = resp.text().map_err(|e| format!("ollama read: {e}"))?;
    if status.is_success() {
        if let Some(model) = model {
            note_load_duration(model, &body);
        }
        return Ok(body);
    }
    Err(http_error_text_for(status.as_u16(), &body, model))
}

fn client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Installed models as Ollama's `/api/tags` document, whichever wire the host
/// speaks. `ollama_fit` and About's status both read through here, so
/// "installed" cannot mean two different things on the two backends.
pub fn tags_json() -> Result<String, String> {
    let base = base_url();
    if crate::ollama_compat::is_openai(&base) {
        return crate::ollama_compat::models_as_tags(&base);
    }
    let response = client(Duration::from_secs(5))?
        .get(format!("{base}/api/tags"))
        .send()
        .map_err(|e| e.to_string())?;
    if response.status().as_u16() == 404 {
        // No Ollama API there: learn the wire and answer from `/v1/models`.
        crate::ollama_compat::remember_kind(&base, crate::ollama_compat::ApiKind::OpenAi);
        return crate::ollama_compat::models_as_tags(&base);
    }
    response
        .error_for_status()
        .map_err(|e| e.to_string())?
        .text()
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub reachable: bool,
    pub url: String,
    pub model: String,
    /// The configured model is pulled locally.
    pub model_installed: bool,
    pub models: Vec<String>,
    pub error: Option<String>,
}

pub fn status() -> OllamaStatus {
    let url = base_url();
    let model = default_model();
    let mut out = OllamaStatus {
        reachable: false,
        url: url.clone(),
        model: model.clone(),
        model_installed: false,
        models: Vec::new(),
        error: None,
    };
    let result = tags_json();
    match result {
        Ok(body) => {
            out.reachable = true;
            out.models = parse_model_names(&body);
            out.model_installed = model_installed(&out.models, &model);
        }
        Err(e) => out.error = Some(e),
    }
    out
}

// ---------------------------------------------------------------------------
// Crash history — the About drawer's answer to "why did the AI stop"
// ---------------------------------------------------------------------------

/// One model LOAD that Ollama's own server gave up on. Read from Ollama's
/// server log rather than recorded in-process: the interesting crashes happen
/// between app actions (a model evicted mid-churn), and the log is what
/// support asks for anyway.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OllamaCrash {
    /// `YYYY-MM-DD HH:MM:SS` from the log line (local time, as logged).
    pub at: String,
    /// Resolved from the blob digest through the local manifests; the bare
    /// blob id when nothing matches (a model removed since the crash).
    pub model: String,
    pub reason: String,
    /// The Blackwell flash-attention kernel signature, so the drawer can show
    /// the OLLAMA_FLASH_ATTENTION=0 remedy only where it applies.
    pub flash_attention: bool,
}

const MAX_CRASHES: usize = 10;

/// How many rotated logs to look through, newest rotation first. Ollama
/// rotates `server.log` → `server-1.log` on EVERY start, so the crash you are
/// chasing is usually one restart old — reading only the live file showed an
/// empty drawer right after the remedy everyone applies (restart Ollama).
const LOG_ROTATIONS: usize = 4;

/// Ollama's log directory: `%LOCALAPPDATA%\Ollama` on Windows,
/// `~/.ollama/logs` elsewhere (absent on systemd installs, which journal the
/// same lines — then the drawer simply has nothing to show).
fn ollama_log_dir() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("THEDOREY_OLLAMA_LOG") {
        return Some(PathBuf::from(p));
    }
    #[cfg(windows)]
    {
        return std::env::var_os("LOCALAPPDATA").map(|base| PathBuf::from(base).join("Ollama"));
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").ok()?;
        Some(PathBuf::from(home).join(".ollama").join("logs"))
    }
}

/// Candidate log files, OLDEST first so appending their `Load failed` lines
/// keeps chronological order. A `THEDOREY_OLLAMA_LOG` that points at a FILE
/// is taken as the live log (no rotation guessing).
fn ollama_log_paths() -> Vec<PathBuf> {
    if let Some(p) = std::env::var_os("THEDOREY_OLLAMA_LOG") {
        return vec![PathBuf::from(p)];
    }
    let Some(dir) = ollama_log_dir() else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = (1..=LOG_ROTATIONS)
        .rev()
        .map(|n| dir.join(format!("server-{n}.log")))
        .filter(|p| p.exists())
        .collect();
    paths.push(dir.join("server.log"));
    paths
}

fn ollama_models_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("OLLAMA_MODELS") {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var("HOME")
        .ok()
        .or_else(|| std::env::var("USERPROFILE").ok())?;
    Some(PathBuf::from(home).join(".ollama").join("models"))
}

/// digest (no `sha256:` prefix) → `name:tag`, from the manifest tree
/// (`manifests/<registry>/<namespace>/<model>/<tag>`). A handful of small
/// JSON files, read only when the drawer opens.
fn blob_names() -> BTreeMap<String, String> {
    let Some(dir) = ollama_models_dir().map(|d| d.join("manifests")) else {
        return BTreeMap::new();
    };
    let mut files = Vec::new();
    collect_manifest_files(&dir, &mut files, 0);
    let mut names = BTreeMap::new();
    for file in files {
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let name = manifest_label(&dir, &file);
        let Some(layers) = json.get("layers").and_then(|l| l.as_array()) else {
            continue;
        };
        for layer in layers {
            let is_model = layer
                .get("mediaType")
                .and_then(|m| m.as_str())
                .map(|m| m.ends_with(".model"))
                .unwrap_or(false);
            if !is_model {
                continue;
            }
            if let Some(digest) = layer
                .get("digest")
                .and_then(|d| d.as_str())
                .and_then(|d| d.strip_prefix("sha256:"))
            {
                names.insert(digest.to_string(), name.clone());
            }
        }
    }
    names
}

fn collect_manifest_files(dir: &Path, out: &mut Vec<PathBuf>, depth: usize) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_manifest_files(&path, out, depth + 1);
        } else {
            out.push(path);
        }
    }
}

/// `registry.ollama.ai/library/qwen3.5/latest` → `qwen3.5:latest`.
fn manifest_label(root: &Path, file: &Path) -> String {
    let rel = file.strip_prefix(root).unwrap_or(file);
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    match parts.as_slice() {
        // <registry>/<namespace>/<model>/<tag>
        [_, _, model, tag, ..] => format!("{model}:{tag}"),
        [_, model, tag, ..] => format!("{model}:{tag}"),
        other => other.join("/"),
    }
}

/// The last few load-failure lines, newest first. Ollama logs one per failed
/// model start with the model and the full error, which is exactly the pair
/// this drawer needs. Two separate sched.go call sites log them: `Load failed`
/// when the runner exits mid-load, and `failed to create server` when it never
/// launches at all (a missing llama-server.exe, a bad runner flag) — a broken
/// load writes exactly one of the two.
fn parse_crash_log(text: &str, names: &BTreeMap<String, String>, max: usize) -> Vec<OllamaCrash> {
    let mut out: Vec<OllamaCrash> = Vec::new();
    for line in text.lines() {
        if !line.contains("msg=\"Load failed\"")
            && !line.contains("msg=\"failed to create server\"")
        {
            continue;
        }
        let at = field(line, "time=")
            .map(|t| t.chars().take(19).collect::<String>().replace('T', " "))
            .unwrap_or_default();
        let raw_model = field(line, " model=").map(|m| m.trim_matches('"'));
        let model = match raw_model {
            // `Load failed` names the blob file; resolve it through the
            // manifests so the drawer shows `qwen3.5:latest`, not a hash.
            Some(raw) if raw.contains("sha256-") => {
                let blob = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
                let digest = blob.strip_prefix("sha256-").unwrap_or(blob).to_string();
                names.get(&digest).cloned().unwrap_or_else(|| {
                    if digest.is_empty() {
                        "unknown model".to_string()
                    } else {
                        // Digest hex is ASCII, so a byte slice is safe here (and
                        // has no ellipsis to confuse a copy-pasted id).
                        format!("blob {}", &digest[..digest.len().min(12)])
                    }
                })
            }
            // `failed to create server` logs the requested tag, not a blob.
            Some(raw) if !raw.is_empty() => raw.to_string(),
            _ => "unknown model".to_string(),
        };
        let error = field(line, " error=").unwrap_or_default();
        let error = error.trim_matches('"');
        let flash_attention = is_llama_server_crash(error);
        // Ollama logs multi-line errors with literal `\n` escapes; a drawer
        // row is one line, so flatten before capping.
        let reason = if flash_attention {
            "llama-server crashed in the CUDA flash-attention kernel (shared object initialization failed)"
                .to_string()
        } else if is_missing_runner_binary(error) {
            "llama-server runner binary missing — the Ollama install is incomplete (reinstall Ollama)"
                .to_string()
        } else {
            let flat = error
                .replace("\\n", " ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            cap_chars(&flat, 200)
        };
        out.push(OllamaCrash {
            at,
            model,
            reason,
            flash_attention,
        });
    }
    // Newest first, capped: the drawer is a glance, not an archive.
    out.reverse();
    out.truncate(max);
    out
}

/// The value of `key` (e.g. `time=`) on a logfmt line: unquoted to the next
/// space, quoted to the closing quote.
fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let start = line.find(key)? + key.len();
    let rest = &line[start..];
    if let Some(inner) = rest.strip_prefix('"') {
        return inner.find('"').map(|end| &inner[..end]);
    }
    rest.find(' ').map(|end| &rest[..end]).or(Some(rest))
}

/// What the About drawer lists: local Ollama's failed model loads, newest
/// first. Never an error — a missing log (systemd, remote Ollama, first run)
/// is simply an empty list.
pub fn crash_log() -> Vec<OllamaCrash> {
    // Oldest → newest across the rotation, parsed as one stream so the cap
    // always keeps the most recent failures.
    let text: String = ollama_log_paths()
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .collect::<Vec<_>>()
        .join("\n");
    if text.is_empty() {
        return Vec::new();
    }
    parse_crash_log(&text, &blob_names(), MAX_CRASHES)
}

fn parse_model_names(body: &str) -> Vec<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("models").and_then(|m| m.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(String::from))
                    .collect()
            })
        })
        .unwrap_or_default()
}

/// "qwen3.5" matches "qwen3.5:latest"; an explicit tag must match exactly.
fn model_installed(models: &[String], want: &str) -> bool {
    models
        .iter()
        .any(|m| m == want || (!want.contains(':') && m.strip_suffix(":latest") == Some(want)))
}

/// One non-streaming chat completion. `system` frames the task, `user` is
/// the payload; returns the assistant text.
pub fn chat(system: &str, user: &str, model: Option<&str>) -> Result<String, String> {
    chat_with(system, user, model, None, &[], "analysis")
}

/// One chat completion in JSON mode (`format: "json"`), for callers that
/// parse the answer (the briefing topic classifier). JSON mode is what keeps
/// a small model from wrapping the array in prose; the parser is lenient
/// anyway, because `format: json` is a request, not a guarantee.
pub fn chat_json(system: &str, user: &str, model: Option<&str>) -> Result<String, String> {
    chat_with(system, user, model, Some("json"), &[], "analysis")
}

/// One chat completion a PERSON is waiting on, on the interactive budget.
///
/// The `tools` task is not a background job, so this turn takes
/// `chat_timeout()` (180 s) and an `InteractiveGuard`: a spoken question or a
/// press on `/drive`'s coach must not queue behind a 900 s analysis, and a
/// background pass must step aside for it. Used by the battle coach, which is
/// press-driven only.
///
/// No explicit model resolves through `model_for("tools")`, so the battle
/// coach follows the same About host (`base_url()`), per-task pin and fit pick
/// as the app's other interactive Ollama turns instead of bypassing them with
/// `default_model()`.
pub fn chat_interactive(system: &str, user: &str, model: Option<&str>) -> Result<String, String> {
    let resolved = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("tools"));
    chat_with(system, user, Some(&resolved), None, &[], "tools")
}

/// Chat completion with optional JSON mode (`format: "json"`) and images
/// (base64, for the vision model). Deterministic when `format` is set: the
/// same recording must not get a different tag list on every run. `task` is
/// the `ollama_fit` job this turn belongs to, so a timeout knows which fit
/// pick to fall back to.
fn chat_with(
    system: &str,
    user: &str,
    model: Option<&str>,
    format: Option<&str>,
    images: &[String],
    task: &str,
) -> Result<String, String> {
    let model = model.map(str::to_string).unwrap_or_else(default_model);
    let body = chat_request_body(system, user, &model, format, images);
    let text = post_chat_for_task(&body, &model, task)?;
    parse_chat_content(&text)
}

/// How long one chat turn may run before the model is judged too slow for
/// this machine. Overridable for very slow boxes and the timeout tests.
fn chat_timeout() -> Duration {
    let secs = std::env::var("THEDOREY_OLLAMA_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|secs| *secs >= 1)
        .unwrap_or(180);
    Duration::from_secs(secs)
}

/// Tasks that run on the app's own schedule instead of in front of a user.
/// Recordings, podcasts and thumbnails are processed in the background, so a
/// slow box may legitimately take many minutes with nobody waiting; giving
/// them the interactive budget made a CPU-only machine report
/// "too slow for this machine" on work that would simply have finished while
/// the user was away. Overridable separately for slower boxes.
fn background_timeout() -> Duration {
    let secs = std::env::var("THEDOREY_OLLAMA_BACKGROUND_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|secs| *secs >= 1)
        .unwrap_or(900);
    Duration::from_secs(secs)
}

/// The budget for one chat turn: background jobs may take as long as they
/// need, interactive ones (live captions, voice, tool chat) stay snappy so a
/// dead or far-too-slow model is reported while somebody is still watching.
/// The ceiling on ONE spoken turn (`THEDOREY_VOICE_TIMEOUT_SECS`, default 60).
fn voice_timeout() -> Duration {
    let secs = std::env::var("THEDOREY_VOICE_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|secs| *secs >= 1)
        .unwrap_or(60);
    Duration::from_secs(secs)
}

fn task_timeout(task: &str) -> Duration {
    task_timeout_for(task, current_leash(task))
}

/// The budget for one task, with the machine's contention decided by the caller
/// so the arithmetic is testable without a socket table.
///
/// Another device streaming turns to this Ollama means a queued background turn
/// waits behind it: spending the whole 900 s budget there parks the source for
/// six hours AND keeps the other client waiting, for a turn that was never going
/// to answer (bench 2026-11-04: a one-word prompt did not come back in 400 s
/// while five sockets from one device were open). A contended box fails fast and
/// retries on the next pass instead.
fn task_timeout_with(task: &str, contended: bool) -> Duration {
    task_timeout_for(
        task,
        if contended {
            Leash::Contended
        } else {
            Leash::None
        },
    )
}

/// The budget for one task under a known leash. Pure: no socket table, no
/// clock, no environment beyond the two budget env vars.
fn task_timeout_for(task: &str, leash: Leash) -> Duration {
    // A spoken command gets its own, shorter ceiling: it is a person waiting,
    // and a plan that has not arrived in a minute is not going to be the plan
    // they wanted. The next thing they say starts a fresh one.
    if task == "voice" {
        return voice_timeout();
    }
    if !is_background_task(task) {
        return chat_timeout();
    }
    let budget = background_timeout();
    match leash {
        Leash::None => budget,
        Leash::Contended | Leash::Interactive => budget.min(CONTENDED_BUDGET),
    }
}

/// Why a background turn is on a short leash, if it is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Leash {
    None,
    /// Another device is streaming turns to this Ollama (see `ollama_lan`).
    Contended,
    /// A person is using the model, or just did.
    Interactive,
}

/// A person used the model this recently: a background turn keeps to the short
/// budget for that long, so one person's request never queues behind a
/// nine-hundred-second analysis.
const INTERACTIVE_QUIET: Duration = Duration::from_secs(120);

static INTERACTIVE_LAST: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();
static INTERACTIVE_IN_FLIGHT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

fn interactive_last_slot() -> &'static Mutex<Option<std::time::Instant>> {
    INTERACTIVE_LAST.get_or_init(|| Mutex::new(None))
}

fn note_interactive() {
    if let Ok(mut slot) = interactive_last_slot().lock() {
        *slot = Some(std::time::Instant::now());
    }
}

/// Held for the length of a person's turn, so a background pass can see it.
struct InteractiveGuard;

impl InteractiveGuard {
    fn take() -> Self {
        use std::sync::atomic::Ordering::SeqCst;
        INTERACTIVE_IN_FLIGHT.fetch_add(1, SeqCst);
        note_interactive();
        Self
    }
}

impl Drop for InteractiveGuard {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering::SeqCst;
        INTERACTIVE_IN_FLIGHT.fetch_sub(1, SeqCst);
        note_interactive();
    }
}

/// Is somebody waiting on the model right now? A background pass asks this
/// before it starts: one queued behind a person is a turn nobody wanted, and a
/// pass that YIELDS must not record a failure (a failed analysis is parked six
/// hours).
pub fn interactive_busy() -> bool {
    INTERACTIVE_IN_FLIGHT.load(std::sync::atomic::Ordering::SeqCst) > 0
}

fn interactive_recent() -> bool {
    interactive_last_slot()
        .lock()
        .ok()
        .and_then(|slot| *slot)
        .map(|at| at.elapsed() < INTERACTIVE_QUIET)
        .unwrap_or(false)
}

/// A box that would rather wait than retry sets this to 0.
fn interactive_yields() -> bool {
    std::env::var("THEDOREY_OLLAMA_YIELD").as_deref() != Ok("0")
}

fn is_background_task(task: &str) -> bool {
    matches!(task, "analysis" | "chapters" | "vision")
}

fn current_leash(task: &str) -> Leash {
    if !is_background_task(task) {
        return Leash::None;
    }
    if crate::ollama_lan::contended() {
        return Leash::Contended;
    }
    if interactive_yields() && (interactive_busy() || interactive_recent()) {
        return Leash::Interactive;
    }
    Leash::None
}

/// One lock for the process-wide model state — the endpoint env vars, the
/// interactive marker and the turn gate — shared by every test that mutates or
/// measures it. Tests run on parallel threads against ONE process, so a test
/// that takes an `InteractiveGuard` would otherwise make every background turn
/// in a sibling test step aside for the 120 s quiet window.
#[cfg(test)]
pub(crate) fn model_state_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
fn reset_interactive() {
    use std::sync::atomic::Ordering::SeqCst;
    INTERACTIVE_IN_FLIGHT.store(0, SeqCst);
    if let Ok(mut slot) = interactive_last_slot().lock() {
        *slot = None;
    }
}

#[cfg(test)]
mod leash_tests {
    use super::*;

    /// A person's request must never queue behind a nine-hundred-second
    /// analysis, and a background pass must never be starved by a box that
    /// merely had one person use it: the short budget covers exactly the window
    /// in which somebody is waiting.
    #[test]
    fn a_background_turn_is_bounded_while_a_person_uses_the_model() {
        let free = task_timeout_for("analysis", Leash::None);
        let contended = task_timeout_for("analysis", Leash::Contended);
        let person = task_timeout_for("analysis", Leash::Interactive);
        assert_eq!(person, contended, "both leashes spend the same short budget");
        assert!(person <= free, "a person never gets less than an idle box");
        assert_eq!(person, CONTENDED_BUDGET.min(free));
        // Interactive work keeps its own budget whatever the leash says.
        for task in ["live", "tools", "embedding"] {
            assert_eq!(task_timeout_for(task, Leash::Contended), chat_timeout());
            assert_eq!(task_timeout_for(task, Leash::Interactive), chat_timeout());
        }
        // `task_timeout_with` still maps a bool onto the same two cases, which
        // is what the socket-table-free tests assert against.
        assert_eq!(task_timeout_with("vision", true), contended);
        assert_eq!(task_timeout_with("vision", false), free);
        assert_eq!(task_timeout_with("chapters", false), free);
    }

    /// The marker a background pass reads. A pass that yields must not leave the
    /// model looking busy forever, and a turn that just ended must still keep
    /// background work away from it for the quiet window.
    #[test]
    fn an_interactive_turn_is_visible_while_it_runs_and_not_after() {
        let _lock = super::model_state_lock();
        reset_interactive();
        assert!(!interactive_busy());
        {
            let _person = InteractiveGuard::take();
            assert!(interactive_busy());
            assert!(interactive_recent(), "a turn in flight is recent");
            assert!(is_background_task("analysis"));
            assert!(!is_background_task("live"));
        }
        assert!(!interactive_busy());
        assert!(interactive_recent(), "the quiet window outlives the turn");
        reset_interactive();
        assert!(!interactive_recent());
    }

    /// A gateway in front of Ollama is a HOST failure; a slow or unhappy model
    /// is not. Falling back on the latter would spend the same budget twice on
    /// the same answer, which is why the 500/404/timeout legs stay local.
    #[test]
    fn only_a_dead_host_falls_back() {
        assert!(is_connect_error(
            "ollama unreachable: error sending request for url (http://192.0.2.177:11434/api/chat)"
        ));
        assert!(is_connect_error(
            "ollama error: HTTP 503 Service Unavailable: model is loading"
        ));
        assert!(is_connect_error("ollama error: HTTP 502 Bad Gateway"));
        assert!(is_connect_error("ollama error: HTTP 504 Gateway Timeout"));
        assert!(!is_connect_error("ollama timeout: operation timed out"));
        assert!(!is_connect_error("ollama error: HTTP 500: internal error"));
        assert!(!is_connect_error(
            "ollama error: HTTP 404 Not Found: model 'x' not found, try pulling it first"
        ));
    }

    /// Live probe — needs Ollama on this box:
    /// `cargo test --lib ollama::leash_tests::live_interactive_leash -- --ignored --nocapture`
    ///
    /// The unit tests pin the arithmetic; this pins that the arithmetic is what
    /// a REAL background turn gets while somebody is waiting, that the person's
    /// own turn still answers, and it prints the box's own readings so the
    /// numbers in the report are measured rather than assumed.
    #[test]
    #[ignore]
    fn live_interactive_leash() {
        let contended = crate::ollama_lan::contended();
        let idle = current_leash("analysis");
        let idle_budget = task_timeout_for("analysis", idle);
        println!(
            "[live] ollama base={} fallback={:?} lan_contends={contended}",
            base_url(),
            fallback_url()
        );
        println!("[live] an idle box gives an analysis {idle:?} / {idle_budget:?}");
        {
            let _person = InteractiveGuard::take();
            assert!(interactive_busy(), "the marker a background pass reads");
            let leash = current_leash("analysis");
            assert_ne!(leash, Leash::None, "a person's turn must bound background work");
            assert_eq!(task_timeout_for("analysis", leash), CONTENDED_BUDGET);
            assert_eq!(task_timeout_for("live", leash), chat_timeout());
            println!(
                "[live] under a person: analysis {leash:?} / {:?}, live stays {:?}",
                task_timeout_for("analysis", leash),
                task_timeout_for("live", leash)
            );
            // A person's own turn keeps the interactive budget AND still answers
            // while the marker is up.
            let started = std::time::Instant::now();
            let answer = transcript_task(
                "summary",
                "The council approved the budget on Tuesday after a short debate.",
                None,
                None,
            )
            .unwrap_or_else(|e| panic!("interactive turn failed: {e}"));
            println!(
                "[live] interactive summary in {:.1}s: {}",
                started.elapsed().as_secs_f64(),
                answer.replace('\n', " ")
            );
        }
        assert!(!interactive_busy(), "the marker clears when the turn ends");
        assert!(interactive_recent(), "the quiet window outlives the turn");
        println!("[live] quiet window holds after the turn");
    }

    /// A pasted host is normalised like the primary one, and an empty value
    /// clears it (the About field's Reset).
    #[test]
    fn a_fallback_host_is_validated_and_cleared() {
        assert_eq!(
            set_fallback_url(Some(" 192.0.2.237:11434 "))
                .unwrap()
                .as_deref(),
            Some("http://192.0.2.237:11434")
        );
        assert_eq!(fallback_url().as_deref(), Some("http://192.0.2.237:11434"));
        assert_eq!(set_fallback_url(Some("")).unwrap(), None);
        assert_eq!(fallback_url(), None);
        // A scheme nobody speaks is refused before anything is stored.
        assert!(set_fallback_url(Some("ftp://nope")).is_err());
        assert_eq!(fallback_url(), None);
    }
}

/// A second Ollama the app may fall back to.
///
/// Two boxes in this house: one whose Ollama is contended by another device,
/// and one whose primary host is a desktop that sleeps. A request that cannot
/// even CONNECT is retried once here, so a dead primary costs one refused
/// socket instead of a whole pipeline waiting out its budget.
fn fallback_slot() -> &'static RwLock<Option<String>> {
    static SLOT: OnceLock<RwLock<Option<String>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

pub fn fallback_url() -> Option<String> {
    fallback_slot().read().ok().and_then(|slot| slot.clone())
}

pub fn set_fallback_url(url: Option<&str>) -> Result<Option<String>, String> {
    let clean = match url.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(validate_base_url(raw)?),
        None => None,
    };
    let mut slot = fallback_slot().write().map_err(|e| e.to_string())?;
    *slot = clean.clone();
    Ok(clean)
}

/// How long a background turn gets while another device holds the GPU.
const CONTENDED_BUDGET: Duration = Duration::from_secs(120);

/// Whether the failure is about the HOST rather than about this request: a
/// refused socket, or a gateway in front of Ollama that cannot reach it
/// (502/503/504). A slow model, a bad model name and a refused prompt are NOT
/// host failures — falling back on those would spend the budget twice on the
/// same answer.
///
/// Ollama's own 503 says "model is loading", and it is included on purpose: the
/// local load keeps going after the client gives up, so trying the fallback
/// ONCE beats queueing behind a load that may never finish (the reason this
/// exists is a box where five sockets from another device held the GPU).
fn is_connect_error(error: &str) -> bool {
    error.starts_with("ollama unreachable:")
        || ["HTTP 502", "HTTP 503", "HTTP 504"]
            .iter()
            .any(|code| error.contains(code))
}

/// The sentence for a turn that was cut short by somebody else's work, and the
/// one place the two leashes are allowed to differ.
fn leash_message(task: &str, leash: Leash, budget: Duration) -> String {
    match leash {
        Leash::Interactive => format!(
            "a request of yours had the model, so {task} work was held to {} s and dropped — it is retried on the next pass, when nothing is waiting.",
            budget.as_secs()
        ),
        _ => contended_message(task, budget),
    }
}

/// A timeout that was NOT the model's fault.
fn contended_message(task: &str, budget: Duration) -> String {
    format!(
        "another device was using this machine's Ollama, so {task} work waited {} s and was dropped — it is retried on the next pass, when the GPU is free.",
        budget.as_secs()
    )
}

/// A model tag as the registry spells it, for comparisons.
fn model_key(model: &str) -> String {
    model
        .trim()
        .trim_end_matches(":latest")
        .to_ascii_lowercase()
}

fn same_model(a: &str, b: &str) -> bool {
    model_key(a) == model_key(b)
}

/// Models whose LAST request outlived the chat timeout.
///
/// A model this box cannot answer with must not be handed every job: each
/// attempt pins several cores for the whole timeout and every caller retries,
/// which turned one slow model into a machine-wide "ollama unreachable" loop
/// (bench 2026-10-22: llama3.1:8b decoded 0.3 tok/s on 6 cores). The mark is
/// cleared by the next successful answer with that model and expires on its
/// own so a box that got faster (or a model that was merely cold) is retried.
const TOO_SLOW_TTL: Duration = Duration::from_secs(3600);

static TOO_SLOW: OnceLock<Mutex<BTreeMap<String, SystemTime>>> = OnceLock::new();
static TOO_SLOW_FILE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn too_slow_slot() -> &'static Mutex<BTreeMap<String, SystemTime>> {
    TOO_SLOW.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn too_slow_path() -> &'static Mutex<Option<PathBuf>> {
    TOO_SLOW_FILE.get_or_init(|| Mutex::new(None))
}

fn since(at: SystemTime) -> Duration {
    SystemTime::now().duration_since(at).unwrap_or_default()
}

/// Where the marks are remembered, restoring what a previous run left.
///
/// The in-memory mark dies with the process, and this app restarts for every
/// deploy — so the first analysis after a launch paid the WHOLE budget on the
/// model the previous run had already proved too slow (measured 900 s, bench
/// 2026-11-04). Restoring it means one bad model costs one timeout per machine,
/// not one per launch. Missing or corrupt file reads as "nothing marked".
pub fn set_too_slow_file(path: PathBuf) {
    if let Ok(mut slot) = too_slow_path().lock() {
        *slot = Some(path.clone());
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(marks) = serde_json::from_str::<BTreeMap<String, u64>>(&text) else {
        return;
    };
    let Ok(mut slot) = too_slow_slot().lock() else {
        return;
    };
    for (model, at_ms) in marks {
        let Some(at) = UNIX_EPOCH.checked_add(Duration::from_millis(at_ms)) else {
            continue;
        };
        if since(at) < TOO_SLOW_TTL {
            slot.insert(model, at);
        }
    }
}

fn save_too_slow(slot: &BTreeMap<String, SystemTime>) {
    let Ok(path) = too_slow_path().lock().map(|slot| slot.clone()) else {
        return;
    };
    let Some(path) = path else {
        return;
    };
    let live: BTreeMap<String, u64> = slot
        .iter()
        .filter(|(_, at)| since(**at) < TOO_SLOW_TTL)
        .map(|(model, at)| {
            let ms = at
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            (model.clone(), ms)
        })
        .collect();
    let Ok(text) = serde_json::to_string(&live) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

pub fn mark_too_slow(model: &str) {
    if let Ok(mut slot) = too_slow_slot().lock() {
        slot.insert(model_key(model), SystemTime::now());
        save_too_slow(&slot);
    }
}

pub fn clear_too_slow(model: &str) {
    if let Ok(mut slot) = too_slow_slot().lock() {
        slot.remove(&model_key(model));
        save_too_slow(&slot);
    }
}

pub fn is_too_slow(model: &str) -> bool {
    too_slow_slot()
        .lock()
        .ok()
        .and_then(|slot| slot.get(&model_key(model)).copied())
        // A stamp in the FUTURE is a clock that moved, not a fresh mark; it
        // counts as fresh so a wrong clock cannot make a model permanently
        // usable instead.
        .map(|at| SystemTime::now().duration_since(at).map(|age| age < TOO_SLOW_TTL).unwrap_or(true))
        .unwrap_or(false)
}

/// Can this model be asked to do `task` right now? The fit contract AND the
/// timeout history: a model that just timed out serves nothing until it
/// either answers again or the mark expires.
fn serves(task: &str, model: &str) -> bool {
    !is_too_slow(model) && crate::ollama_fit::model_can_task(task, model)
}

fn is_timeout_error(error: &str) -> bool {
    error.starts_with("ollama timeout:") || error.contains("operation timed out")
}

/// The model to answer with after `model` outlived its budget.
///
/// Two questions, in order: the task's recommended fit pick (the answer a
/// CPU-only box needs instead of the big explicit choice), and then any OTHER
/// installed model that can do the job. The second half is load-bearing — when
/// the model that timed out IS the fit pick, the first question returns that
/// same name, so filtering it out left no retry at all and the failure said
/// "no smaller model is installed" over a pulled, idle llama3.2:3b (bench
/// 2026-11-04).
fn timeout_fallback(task: &str, model: &str) -> Option<String> {
    crate::ollama_fit::recommended_model(task)
        .filter(|pick| !same_model(pick, model))
        .filter(|pick| !is_too_slow(pick))
        .or_else(|| {
            crate::ollama_fit::fallback_model(task, model).filter(|pick| !is_too_slow(pick))
        })
}

/// The honest replacement for "ollama unreachable" on a timeout: the model
/// answered too slowly to be useful here, and which model would not.
fn timeout_message(model: &str, task: &str, pick: Option<&str>, budget: Duration) -> String {
    let advice = match pick {
        Some(pick) => format!("the fit pick for {task} on this machine is {pick}"),
        None => "no other installed model can do this job, so pick one in About".to_string(),
    };
    format!(
        "{model} did not answer within {} s of {task} work — it is too slow for this machine ({advice}). Pick a smaller model in About or set THEDOREY_OLLAMA_MODEL.",
        budget.as_secs()
    )
}

// ---------------------------------------------------------------------------
// One turn at a time: waiting is not slow
// ---------------------------------------------------------------------------
//
// Ollama answers ONE request per model, and this app runs a dozen workers
// against that model (the entity index, the quote backfill, outlets, fact
// checks, podcasts, the recording pipeline, briefings) plus the vision turn
// that takes the same single slot. So a second turn launched beside the first
// waits in Ollama's queue — and that wait used to be charged to the turn's own
// budget. Bench 2026-11-18, media-box: four analyses timed out together at
// 19:11-19:13 on a box whose model was answering, each was marked "too slow",
// and the router then hopped `analysis` to a SECOND model, which evicted the
// resident one and cost a 750 s reload of `llama3.2:3b` (`/api/ps` showed it
// "Stopping..." while a `gemma3:4b` vision turn held the slot at 531 % CPU).
//
// So the queue is OURS to control: a turn takes this gate before its clock
// starts, which makes a timeout mean what it says — the model was slow — and
// keeps a good model from being parked for an hour over our own concurrency.
//
// A person's turn goes to the front: a parked interactive turn makes
// background turns wait, which is what `interactive_busy` always promised and
// the queue never enforced.
//
// And a person does NOT queue behind a background pass. Ollama serves one
// request per slot, the box runs two (`OLLAMA_NUM_PARALLEL=2`), and serializing
// a spoken command behind an analysis was the whole of "the voice assistant
// takes minutes": a background prompt on this CPU-only box took **123 s** to
// reach its first byte (bench 2026-11-19, a 2,254-word prompt), and prefill is
// already sent by the time a person arrives, so no amount of yielding can
// interrupt it. Background passes still never overlap each other, and they
// still stand aside for anyone waiting.

static TURN_GATE: OnceLock<(Mutex<GateState>, Condvar)> = OnceLock::new();

#[derive(Default)]
struct GateState {
    /// A person's turn is using the model.
    interactive: bool,
    /// A background pass is using the model. At most one: a second would only
    /// queue inside its own budget.
    background: bool,
    /// Turns from a person that are waiting for the model right now.
    pending_interactive: usize,
}

/// What one turn holds. A person's lease and a background pass's lease are
/// separate, which is what lets them run beside each other.
struct TurnLease {
    interactive: bool,
}

fn turn_gate() -> &'static (Mutex<GateState>, Condvar) {
    TURN_GATE.get_or_init(|| (Mutex::new(GateState::default()), Condvar::new()))
}

fn take_turn(interactive: bool) -> TurnLease {
    let (lock, ready) = turn_gate();
    let mut state = lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if interactive {
        state.pending_interactive += 1;
    }
    while if interactive {
        // Only another PERSON is ahead of a person. On a host with one slot
        // Ollama queues this request exactly as the gate would have, and the
        // background turn's own yield frees the slot at its next readable
        // chunk — so waiting here would only add the gate's delay to the same
        // queue.
        state.interactive
    } else {
        state.interactive || state.background || state.pending_interactive > 0
    } {
        state = ready
            .wait(state)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
    if interactive {
        state.pending_interactive -= 1;
        state.interactive = true;
    } else {
        state.background = true;
    }
    TurnLease { interactive }
}

impl Drop for TurnLease {
    fn drop(&mut self) {
        let (lock, ready) = turn_gate();
        let mut state = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.interactive {
            state.interactive = false;
        } else {
            state.background = false;
        }
        ready.notify_all();
    }
}

// ---------------------------------------------------------------------------
// A vision turn takes the ONLY slot, so hand it back afterwards
// ---------------------------------------------------------------------------
//
// On a box with `OLLAMA_MAX_LOADED_MODELS=1` (this one: 15 GB, and a 6.7 GB
// vision model beside a 3.1 GB text model does not fit) a vision turn EVICTS
// the text model, so the next analysis pays that load inside its own budget —
// measured 2026-11-18 on media-box: a `gemma3:4b` turn held the slot at 531 % CPU
// and 7.4 GB, and `llama3.2:3b` afterwards took 750 s to load while the queue
// backed up behind it. The plain 10-minute warm-up tick was FAR too late: the
// turn that needed the model had already timed out and been marked too slow.
//
// So a vision turn arms a re-warm for shortly after the vision WORK finishes,
// not immediately: a batch of thumbnails is one stretch of vision turns and
// must not thrash the slot between each one, so a generation counter lets the
// newest turn's arm be the only one that runs.

const VISION_REARM_DELAY: Duration = Duration::from_secs(45);

static VISION_TURNS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Did this turn take the text model's slot away?
fn rearms_text_model(task: &str) -> bool {
    task == "vision"
}

/// Bring the text model back once the vision work is really done.
fn note_vision_turn() {
    use std::sync::atomic::Ordering::SeqCst;
    let generation = VISION_TURNS.fetch_add(1, SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(VISION_REARM_DELAY);
        // Another vision turn arrived after this one: ITS arm owns the slot
        // now, and re-warming here would evict a model being loaded.
        if VISION_TURNS.load(SeqCst) != generation || interactive_busy() {
            return;
        }
        let _turn = take_turn(false);
        let model = model_for("tools");
        if let Err(e) = post_chat_at(&base_url(), &warm_body(&model), &model, WARM_TIMEOUT) {
            eprintln!("[ollama] could not bring {model} back after a vision turn: {e}");
        }
    });
}

// ---------------------------------------------------------------------------
// A busy BOX is not a slow model
// ---------------------------------------------------------------------------
//
// `ollama_lan::contended()` is the same question about another device's turns;
// this is the local twin. On a six-core box recording a capture, running whisper
// and feeding a dozen workers, a 180 s turn can spend its whole budget waiting
// for cores — and that used to be read as "this model is too slow", which parks
// it for an hour and hops the job to the next capable model. Bench 2026-11-18:
// a `tools` turn timed out at 21:11 under load ~10 and the router moved to
// `qwen3:4b`, a model 2.5x bigger, which evicted the resident `llama3.2:3b` and
// then sat pinned in its place. Parking a good model because the box was busy
// with a RECORDING is a self-inflicted outage.
const BUSY_LOAD_FACTOR: f64 = 1.25;

/// Is a box with this load average on this many cores too busy to judge a model?
/// Unknown load (not Linux, unreadable file) and an unknown core count are NOT
/// evidence of a busy box: the model keeps the blame it would have had.
/// The one, five and fifteen minute load averages. Read for DISPLAY only (the
/// header's status chip): cheap, uncached, and `None` on a host without
/// `/proc/loadavg`, where the chip simply shows no load.
pub(crate) fn loads_now() -> (Option<f64>, Option<f64>, Option<f64>) {
    #[cfg(target_os = "linux")]
    {
        let Ok(text) = std::fs::read_to_string("/proc/loadavg") else {
            return (None, None, None);
        };
        let mut parts = text.split_whitespace();
        let one = parts.next().and_then(|v| v.parse::<f64>().ok());
        let five = parts.next().and_then(|v| v.parse::<f64>().ok());
        let fifteen = parts.next().and_then(|v| v.parse::<f64>().ok());
        (one, five, fifteen)
    }
    #[cfg(not(target_os = "linux"))]
    {
        (None, None, None)
    }
}

/// Is this box saturated right now? The one threshold the whole app uses:
/// `ollama`'s own timeout branch and the background scheduler ask the same
/// question, and two different numbers for "busy" is how one worker runs
/// beside a recording while another waits. An unreadable load is NOT evidence,
/// so an unknown box is never called busy.
pub(crate) fn load_busy_now() -> bool {
    box_is_busy(load_average(), core_count())
}

fn box_is_busy(load: Option<f64>, cores: usize) -> bool {
    match load {
        Some(load) if cores > 0 => load >= cores as f64 * BUSY_LOAD_FACTOR,
        _ => false,
    }
}

fn core_count() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
}

/// The load average, cached for 30 s: every timed-out turn reads it, and a
/// minute-stale number is the same number for this decision.
fn load_average() -> Option<f64> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<f64>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut slot = cache.lock().ok()?;
    if let Some((at, value)) = *slot {
        if at.elapsed() < Duration::from_secs(30) {
            return value;
        }
    }
    let value = std::fs::read_to_string("/proc/loadavg")
        .ok()
        .and_then(|text| {
            text.split_whitespace()
                .next()
                .and_then(|first| first.parse::<f64>().ok())
        });
    *slot = Some((Instant::now(), value));
    value
}

/// The honest answer on a saturated box: nothing is parked, and the next pass
/// tries again. Says the load, because "the model is too slow" would be a lie.
fn busy_message(model: &str, task: &str, budget: Duration, load: f64) -> String {
    format!(
        "{model} did not answer within {} s of {task} work while this machine was busy \
         (load {load:.1} on {} core(s)) — the box was the problem, not the model, so \
         nothing is parked and the turn is retried on the next pass.",
        budget.as_secs(),
        core_count()
    )
}

/// POST one chat turn for a named task.
///
/// Two failures are recoverable, each with exactly one retry: llama-server
/// crashing mid-load (a fresh load answers), and a request timeout (the task's
/// recommended pick answers instead of the too-big model, and that model is
/// skipped from then on). Nothing else is retried: an OOM or a missing model
/// fails the same way twice.
fn post_chat_for_task(body: &serde_json::Value, model: &str, task: &str) -> Result<String, String> {
    let interactive = !is_background_task(task);
    // A person's turn is marked for as long as it runs, so a background pass
    // can see it and step aside instead of queueing behind it.
    let _person = if interactive {
        Some(InteractiveGuard::take())
    } else {
        None
    };
    let leash = current_leash(task);
    let budget = task_timeout_for(task, leash);
    // A person's turn waits for another PERSON before its clock starts
    // (queueing behind one of those is not the model being slow — see
    // TURN_GATE), never behind a background pass, and then holds its own lease
    // for the whole ladder. A BACKGROUND turn takes its lease per attempt
    // instead, so it can hand the slot straight back.
    let _turn = if interactive {
        Some(take_turn(true))
    } else {
        None
    };
    let attempt = if interactive {
        post_chat_once(body, model, budget)
    } else {
        post_chat_background(body, model, task, budget)
    };
    match attempt {
        Ok(text) => {
            clear_too_slow(model);
            if rearms_text_model(task) {
                note_vision_turn();
            }
            Ok(text)
        }
        Err(e) if is_timeout_error(&e) && leash != Leash::None => {
            // Somebody else's turns had the GPU, or a person's request did.
            // Parking this model for an hour would take a good model out of
            // service for their load, and a retry would only queue behind it.
            Err(leash_message(task, leash, budget))
        }
        Err(e) if is_timeout_error(&e) => {
            // A turn that ran out while the machine was saturated says nothing
            // about the model, and moving it to a bigger one on that evidence
            // evicts the model the next pass needs (see `box_is_busy`).
            if let Some(load) = load_average() {
                if box_is_busy(Some(load), core_count()) {
                    return Err(busy_message(model, task, budget, load));
                }
            }
            mark_too_slow(model);
            let pick = timeout_fallback(task, model);
            let Some(pick) = pick else {
                return Err(timeout_message(model, task, None, budget));
            };
            eprintln!("[ollama] {model} timed out on {task}; retrying with {pick}");
            let mut retry = body.clone();
            retry["model"] = serde_json::json!(pick);
            match post_chat_once(&retry, &pick, budget) {
                Ok(text) => {
                    clear_too_slow(&pick);
                    // The router already skips `model` for an hour, so the next
                    // call goes straight to `pick` instead of paying this
                    // timeout again.
                    eprintln!("[ollama] {task} answered on {pick}");
                    Ok(text)
                }
                Err(e) if is_timeout_error(&e) => {
                    mark_too_slow(&pick);
                    Err(timeout_message(&pick, task, None, budget))
                }
                Err(e) => Err(e),
            }
        }
        Err(e) if is_connect_error(&e) => match fallback_url() {
            // One retry against a second host, and only when the primary could
            // not even answer a socket: a slow model is not a dead one.
            Some(fallback) if fallback != base_url() => {
                eprintln!(
                    "[ollama] {} did not answer for {task}; using the fallback host {fallback}",
                    base_url()
                );
                post_chat_at(&fallback, body, model, budget)
            }
            _ => Err(e),
        },
        Err(e) => Err(e),
    }
}

/// One POST, plus the crash retry. The timeout is mapped to its own error so
/// the caller can tell "too slow" from "not running".
fn post_chat_once(
    body: &serde_json::Value,
    model: &str,
    timeout: Duration,
) -> Result<String, String> {
    post_chat_at(&base_url(), body, model, timeout)
}

/// Why a yielding turn stopped early.
#[derive(Debug)]
enum Yielded {
    /// Somebody started waiting on the model while this turn was generating.
    ForPerson,
    /// The request itself failed, or ran out of its budget.
    Failed(String),
}

/// How many times one background turn may hand the model back in a single
/// attempt before it gives up for this pass. A person who keeps talking is not
/// a reason to spin.
const YIELD_ROUNDS: usize = 4;

/// POST one turn as a STREAM, stopping the instant a person starts waiting.
///
/// Ollama serves ONE request per model, and the turn gate can only order a
/// person ahead of turns that have not STARTED — so a background analysis that
/// is already generating holds the slot for its whole budget. That is exactly
/// what made the voice assistant unusable on this box: every turn in
/// `<app-data>/voice-log.json` cost 180-360 s and two died at the 180 s cap
/// while a recording pass generated, on a machine where a short prompt answers
/// in about 2 s once it has the slot (bench 2026-11-19, load 7-11 on 6 cores).
/// Closing OUR request stops llama.cpp within a token, which is the only way to
/// give the slot back.
///
/// The answer is rebuilt into the SAME `{"message":{"content":…}}` document a
/// non-streaming call returns, so every parser upstream is unchanged.
fn post_chat_yielding_at(
    base: &str,
    body: &serde_json::Value,
    model: &str,
    timeout: Duration,
) -> Result<String, Yielded> {
    // A host on the OpenAI wire answers through its own module and is not an
    // Ollama slot this process can hand over; those turns keep the plain path.
    if crate::ollama_compat::is_openai(base) {
        return crate::ollama_compat::post_chat(base, body, timeout).map_err(Yielded::Failed);
    }
    let mut stream_body = body.clone();
    stream_body["stream"] = serde_json::json!(true);
    let mut resp = client(timeout)
        .map_err(Yielded::Failed)?
        .post(format!("{base}/api/chat"))
        .header("Content-Type", "application/json")
        .body(stream_body.to_string())
        .send()
        .map_err(|e| {
            Yielded::Failed(if e.is_timeout() {
                format!("ollama timeout: {e}")
            } else {
                format!("ollama unreachable: {e}")
            })
        })?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(Yielded::Failed(http_error_text_for(
            status.as_u16(),
            &text,
            Some(model),
        )));
    }
    let mut buffered = String::new();
    let mut content = String::new();
    let mut chunk = [0u8; 4096];
    loop {
        if interactive_busy() {
            // Dropping `resp` closes the connection, and llama.cpp stops
            // generating: the slot is the person's within a token.
            return Err(Yielded::ForPerson);
        }
        let read = std::io::Read::read(&mut resp, &mut chunk)
            .map_err(|e| Yielded::Failed(format!("ollama read: {e}")))?;
        if read == 0 {
            break;
        }
        buffered.push_str(&String::from_utf8_lossy(&chunk[..read]));
        while let Some(at) = buffered.find('\n') {
            let line: String = buffered.drain(..=at).collect();
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            if let Some(part) = value.pointer("/message/content").and_then(|c| c.as_str()) {
                content.push_str(part);
            }
            if value.get("done").and_then(|d| d.as_bool()) == Some(true) {
                // The final line carries the timings the load report reads.
                note_load_duration(model, line);
            }
        }
    }
    // A host that answered with ONE whole JSON document — no newline, no
    // streaming — keeps its content in the undrained tail. Ollama's own
    // non-streaming shape is exactly that, and a proxy in front of it can strip
    // the stream, so the tail is read the same way a line is.
    let tail = buffered.trim();
    if !tail.is_empty() {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(tail) {
            if let Some(part) = value.pointer("/message/content").and_then(|c| c.as_str()) {
                content.push_str(part);
            }
            note_load_duration(model, tail);
        }
    }
    if content.trim().is_empty() {
        return Err(Yielded::Failed("ollama returned no content".into()));
    }
    Ok(serde_json::json!({ "message": { "content": content } }).to_string())
}

/// A background turn over a PLAIN SOCKET, so it can be killed mid-prefill.
///
/// reqwest's blocking reader cannot be interrupted — a read blocks until the
/// model sends something, and llama.cpp sends nothing during prefill (measured
/// here: 123 s of silence for a 2,254-word prompt). With a second slot the
/// person's turn is then interleaved INTO that prefill batch and still took
/// 36 s beside it, and 180 s under this box's load (bench 2026-11-19: the
/// planner hit its cap while a background analysis prefilled). A socket with a
/// 250 ms read timeout wakes constantly, and when somebody starts waiting it
/// shuts the connection down: llama.cpp stops within a batch, the cores are the
/// person's, and the pass is simply retried later.
///
/// Only plain `http://` hosts take this path (how Ollama runs here); an https
/// or OpenAI-wire host keeps the reqwest reader, which yields between chunks —
/// no worse than before.
fn post_chat_abortable(
    base: &str,
    body: &serde_json::Value,
    model: &str,
    timeout: Duration,
) -> Result<String, Yielded> {
    use std::io::{Read as _, Write as _};
    let Some(authority) = base.strip_prefix("http://") else {
        return post_chat_yielding_at(base, body, model, timeout);
    };
    let authority = authority.trim_end_matches('/');
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) => {
            (h.to_string(), p.parse::<u16>().unwrap_or(80))
        }
        _ => (authority.to_string(), 80),
    };
    let mut stream = std::net::TcpStream::connect((host.as_str(), port))
        .map_err(|e| Yielded::Failed(format!("ollama unreachable: {e}")))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut stream_body = body.clone();
    stream_body["stream"] = serde_json::json!(true);
    let payload = stream_body.to_string();
    let request = format!(
        "POST /api/chat HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| Yielded::Failed(format!("ollama write: {e}")))?;
    let deadline = std::time::Instant::now() + timeout;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        if interactive_busy() {
            // Closing the socket is what stops llama.cpp: it notices between
            // batches, so the person's prefill is not waiting on this one.
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return Err(Yielded::ForPerson);
        }
        if std::time::Instant::now() >= deadline {
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return Err(Yielded::Failed(format!(
                "ollama timeout: no complete answer in {}s",
                timeout.as_secs()
            )));
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                // The final NDJSON line ends the answer; without this a
                // keep-alive host would hold the read open until the budget.
                let seen = String::from_utf8_lossy(&raw);
                if seen.contains("\"done\":true") || seen.contains("\"done\": true") {
                    break;
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue
            }
            Err(e) => return Err(Yielded::Failed(format!("ollama read: {e}"))),
        }
    }
    let Some(head_len) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(Yielded::Failed("ollama closed before answering".into()));
    };
    let head = String::from_utf8_lossy(&raw[..head_len]).to_string();
    let status: u16 = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    let chunked = head.to_ascii_lowercase().contains("transfer-encoding: chunked");
    let rest = &raw[head_len + 4..];
    let body_bytes = if chunked {
        dechunk(rest)
    } else {
        rest.to_vec()
    };
    let text = String::from_utf8_lossy(&body_bytes).to_string();
    if status != 200 {
        return Err(Yielded::Failed(http_error_text_for(
            status,
            &text,
            Some(model),
        )));
    }
    let mut content = String::new();
    let mut last_line = String::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if let Some(part) = value.pointer("/message/content").and_then(|c| c.as_str()) {
            content.push_str(part);
        }
        if value.get("done").and_then(|d| d.as_bool()) == Some(true) {
            last_line = line.to_string();
        }
    }
    if !last_line.is_empty() {
        note_load_duration(model, &last_line);
    }
    if content.trim().is_empty() {
        return Err(Yielded::Failed("ollama returned no content".into()));
    }
    Ok(serde_json::json!({ "message": { "content": content } }).to_string())
}

/// Decode a chunked HTTP body (Ollama streams with this framing).
fn dechunk(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < raw.len() {
        let Some(offset) = raw[at..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let line_end = at + offset;
        let size_text = String::from_utf8_lossy(&raw[at..line_end]).to_string();
        let size = u64::from_str_radix(
            size_text.trim().split(';').next().unwrap_or("").trim(),
            16,
        )
        .unwrap_or(0) as usize;
        if size == 0 {
            break;
        }
        let start = line_end + 2;
        let end = (start + size).min(raw.len());
        out.extend_from_slice(&raw[start..end]);
        at = end + 2;
    }
    out
}

/// One background attempt ladder: take the gate, stream, hand the slot back.
///
/// The gate inside the loop is what makes the yield real: `take_turn(false)`
/// blocks while a person's turn is pending or running, so a background pass
/// resumes only after the person it stepped aside for has finished.
fn post_chat_background(
    body: &serde_json::Value,
    model: &str,
    task: &str,
    budget: Duration,
) -> Result<String, String> {
    // The assistant answering IS somebody at the box. A pass that starts in
    // the next two minutes takes the slot they just used, and on this box the
    // kiosk hears the room, so that is most of an evening — wait the quiet
    // window out (bounded: past it the socket abort below is the backstop).
    let quiet_until = std::time::Instant::now() + INTERACTIVE_QUIET;
    while interactive_recent()
        && interactive_yields()
        && std::time::Instant::now() < quiet_until
    {
        std::thread::sleep(Duration::from_millis(500));
    }
    let gave_back = || {
        format!(
            "{model} handed the model back to a person {YIELD_ROUNDS} times while working on \
             {task} — this pass stepped aside instead of holding the slot, and the work is \
             picked up again on the next one"
        )
    };
    // The plain path's ladder, spent from the SAME round budget: a crashed load
    // is retried once, a host without the Ollama API switches wire, and a model
    // that is not on disk starts its pull. Every retry streams too, so a person
    // arriving during one is still the turn that gets the model.
    let mut crash_retried = false;
    let mut wire_retried = false;
    for round in 0..YIELD_ROUNDS {
        let outcome = {
            let _turn = take_turn(false);
            post_chat_abortable(&base_url(), body, model, budget)
        };
        match outcome {
            Ok(text) => return Ok(text),
            Err(Yielded::Failed(e)) if is_llama_server_crash(&e) && !crash_retried => {
                crash_retried = true;
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(Yielded::Failed(e))
                if crate::ollama_compat::missing_api_error(&e) && !wire_retried =>
            {
                wire_retried = true;
                crate::ollama_compat::remember_kind(
                    &base_url(),
                    crate::ollama_compat::ApiKind::OpenAi,
                );
            }
            Err(Yielded::Failed(e)) if is_model_missing(&e) => {
                pull_in_background(model);
                return Err(format!(
                    "{e} — {model} is downloading now; try again when the pull finishes"
                ));
            }
            Err(Yielded::Failed(e)) => return Err(e),
            Err(Yielded::ForPerson) if round + 1 < YIELD_ROUNDS => {
                // Only to stop a tight spin; the gate does the waiting.
                std::thread::sleep(Duration::from_millis(300));
            }
            Err(Yielded::ForPerson) => return Err(gave_back()),
        }
    }
    Err(gave_back())
}

/// One POST against a named host, so the fallback can reuse the whole retry
/// ladder (crash, missing model) instead of a stripped-down copy of it.
fn post_chat_at(
    base: &str,
    body: &serde_json::Value,
    model: &str,
    timeout: Duration,
) -> Result<String, String> {
    // A host that speaks the OpenAI wire (llama.cpp, vLLM) has no /api/chat at
    // all — `ollama_compat` translates the same body and answer back into this
    // module's shape, so the retry ladder above stays exactly the same. The
    // kind is learned from the first 404 (below), so an Ollama host is never
    // asked anything extra.
    if crate::ollama_compat::is_openai(base) {
        return crate::ollama_compat::post_chat(base, body, timeout);
    }
    let post = || {
        let resp = client(timeout)?
            .post(format!("{base}/api/chat"))
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .map_err(|e| {
                if e.is_timeout() {
                    format!("ollama timeout: {e}")
                } else {
                    format!("ollama unreachable: {e}")
                }
            })?;
        chat_response_text_for(resp, Some(model))
    };
    match post() {
        Ok(text) => Ok(text),
        Err(e) if is_llama_server_crash(&e) => {
            std::thread::sleep(Duration::from_millis(500));
            post().map_err(|e| format!("{e}\n(retried once; the second load crashed too)"))
        }
        Err(e) if crate::ollama_compat::missing_api_error(&e) => {
            crate::ollama_compat::remember_kind(base, crate::ollama_compat::ApiKind::OpenAi);
            crate::ollama_compat::post_chat(base, body, timeout)
        }
        Err(e) if is_model_missing(&e) => {
            // A model this app asked for by name is not on disk: start the
            // registry download in the background (deduped, one attempt per
            // hour on failure) and tell the user why this call had no model.
            pull_in_background(model);
            Err(format!(
                "{e} — {model} is downloading now; try again when the pull finishes"
            ))
        }
        Err(e) => Err(e),
    }
}

fn parse_chat_content(body: &str) -> Result<String, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("ollama json: {e}"))?;
    v.pointer("/message/content")
        .and_then(|c| c.as_str())
        .map(crate::ollama_compat::strip_think)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "ollama returned no content".to_string())
}

/// Last `max` chars of `text`, cut on a char boundary.
pub(crate) fn tail_chars(text: &str, max: usize) -> &str {
    let count = text.chars().count();
    if count <= max {
        return text;
    }
    let skip = count - max;
    let idx = text.char_indices().nth(skip).map(|(i, _)| i).unwrap_or(0);
    &text[idx..]
}

const PREAMBLE: &str = "The input is a live radio transcript from speech-to-text, so expect \
errors, fragments and repeated lines. Never invent facts that are not in it. No preamble.";

/// Build the system prompt for a transcript task. `arg` is the target
/// language (translate) or the question (ask); other kinds ignore it.
fn task_prompt(kind: &str, arg: Option<&str>) -> Result<String, String> {
    let arg = arg.map(str::trim).filter(|s| !s.is_empty());
    let body = match kind {
        "summary" => "Reply with 2-3 short plain sentences on what is being discussed right now. \
Say if it is music, an ad, news, or unintelligible."
            .to_string(),
        "classify" => "Classify the current segment. Reply with exactly one label from: \
news, weather, traffic, ad, music, talk, sports, emergency, unintelligible - then a dash \
and a brief reason (max 12 words)."
            .to_string(),
        "keypoints" => "List the key points as 3-5 short bullet lines starting with '- '. \
Include names, numbers, places and times mentioned."
            .to_string(),
        "translate" => format!(
            "Translate the transcript into {}. Output only the translation.",
            arg.ok_or("choose a target language")?
        ),
        "ask" => format!(
            "Answer this question using only the transcript: {}\nIf the transcript does not \
say, answer that it was not mentioned. Keep it to 1-3 sentences.",
            arg.ok_or("type a question first")?
        ),
        other => return Err(format!("unknown AI task: {other}")),
    };
    Ok(format!("{PREAMBLE} {body}"))
}

/// Run one transcript task (summary | classify | keypoints | translate | ask).
pub fn transcript_task(
    kind: &str,
    text: &str,
    arg: Option<&str>,
    model: Option<&str>,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("no caption text yet".into());
    }
    let system = task_prompt(kind, arg)?;
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("live"));
    chat(
        &system,
        tail_chars(text, MAX_TRANSCRIPT_CHARS),
        Some(&model),
    )
}

/// Page context cap for the "Ask AI" panel: one page's visible facts, not a
/// transcript, so a small window is enough and keeps the prompt fast.
const ASSISTANT_CONTEXT_CHARS: usize = 6000;

/// System prompt for a page-level answer. Grounded on purpose: the panel is
/// shown beside TV guide, Coming up, Gaming and signal survey facts, and the
/// model must not add facts those pages do not carry.
const ASSISTANT_SYSTEM: &str = "You are the AI assistant built into a home \
entertainment center. Answer the user's question using only the CONTEXT provided. \
Never invent facts that are not in the context; if the answer is not there, say so \
briefly. Reply in plain text, 2 to 4 short sentences, no preamble.";

/// The user prompt for one page question: the page's own facts plus the
/// question. Split out so the bounded shape is testable without a model.
fn assistant_prompt(context: &str, question: &str) -> String {
    format!(
        "CONTEXT:\n{}\n\nQUESTION:\n{}",
        cap_chars(context.trim(), ASSISTANT_CONTEXT_CHARS),
        question.trim()
    )
}

/// Answer a question about what is on the current page (TV guide show, Coming
/// up lineup, Gaming follows, signal survey) with the local model, on the
/// interactive `tools` budget so a press never queues behind background work.
/// Blank context or question is a user error, reported before any model call.
pub fn ask_context(context: &str, question: &str) -> Result<String, String> {
    let question = question.trim();
    if question.is_empty() {
        return Err("type a question first".into());
    }
    if context.trim().is_empty() {
        return Err("there is nothing on this page to ask about yet".into());
    }
    let user = assistant_prompt(context, question);
    chat_interactive(ASSISTANT_SYSTEM, &user, None)
}

#[cfg(test)]
mod ask_context_tests {
    use super::*;

    #[test]
    fn a_blank_question_or_context_is_refused_before_any_model_call() {
        assert!(ask_context("Title: News", "   ").is_err());
        assert!(ask_context("   ", "What is on now?").is_err());
    }

    #[test]
    fn page_context_is_capped_and_carries_the_question() {
        let long = "x".repeat(ASSISTANT_CONTEXT_CHARS + 500);
        let prompt = assistant_prompt(&long, " What should I watch? ");
        assert!(prompt.contains("QUESTION:\nWhat should I watch?"));
        assert!(
            prompt.len() < ASSISTANT_CONTEXT_CHARS + 200,
            "page context must stay bounded: {}",
            prompt.len()
        );
    }
}

/// Chunk size for recording summaries and the cap on chunks per run (long
/// captures are sampled evenly so a multi-hour recording stays bounded).
const CHUNK_CHARS: usize = 6000;
const MAX_CHUNKS: usize = 12;
/// Metadata is one JSON object, so fewer (but wider) samples beat 12 calls.
const METADATA_CHUNKS: usize = 6;

/// Split into <= `size`-char pieces on whitespace-ish boundaries.
fn chunk_text(text: &str, size: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for word in text.split_whitespace() {
        if !cur.is_empty() && cur.chars().count() + word.chars().count() + 1 > size {
            out.push(std::mem::take(&mut cur));
        }
        if !cur.is_empty() {
            cur.push(' ');
        }
        cur.push_str(word);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Evenly pick at most `max` items, always keeping first and last.
fn sample_evenly<T: Clone>(items: &[T], max: usize) -> Vec<T> {
    if items.len() <= max || max < 2 {
        return items.to_vec();
    }
    (0..max)
        .map(|i| items[i * (items.len() - 1) / (max - 1)].clone())
        .collect()
}

/// Post-recording analyses over a finished transcript. `summary` is the
/// legacy map-reduce summariser; the others trade the narrative for
/// structure:
///   analysis  — overview, topics, ads/music, notable moments (timestamps)
///   keypoints — 3-8 bullets with names, numbers, places and times
///   ads       — ad/sponsor/music segments, timestamped when the cues carry it
pub const RECORDING_TASKS: &[&str] = &["summary", "analysis", "keypoints", "ads"];

/// Recordings are finished audio, not a live radio strip — the prompt must
/// not claim otherwise (and must still forbid invented facts).
const RECORDING_PREAMBLE: &str = "The input is a speech-to-text transcript of a recorded \
broadcast, so expect errors, fragments and repeated lines. Timestamps in [brackets] are the \
capture clock. Never invent facts that are not in it. No preamble.";

/// One-chunk prompt for each task.
fn single_recording_system(kind: &str) -> Result<&'static str, String> {
    let body = match kind {
        "summary" => "Summarize this recorded broadcast: one overview sentence, then 3-6 bullet \
lines starting with '- ' for the main topics, in order. Skip ads and music unless that is all there is.",
        "analysis" => "Analyse this recorded broadcast transcript: one overview sentence; then a \
'Topics:' section with 3-6 '- ' bullets; then an 'Ads & music:' section with '- ' bullets (or \
'- none detected'); then a 'Notable moments:' section with up to 3 '- ' bullets, each quoting the \
[timestamp] where it happens. Keep names, numbers, places and times.",
        "keypoints" => "List the key points of this recorded broadcast as 3-8 lines starting \
with '- '. Keep the names, numbers, places and times that were said.",
        "ads" => "List every advertisement, sponsor mention and music segment in this recorded \
broadcast as '- ' bullets, each starting with its [timestamp] when the transcript has one. If \
there are none, reply exactly '- none detected'.",
        other => return Err(format!("unknown recording analysis: {other}")),
    };
    Ok(body)
}

/// Map step for a long transcript: what to extract from one sampled chunk.
fn part_recording_system(kind: &str) -> Result<&'static str, String> {
    let body = match kind {
        "summary" => {
            "Summarize this part of a recorded broadcast in 2-3 sentences, keeping \
names, numbers, places and times. Say if it is music or an ad."
        }
        "analysis" => {
            "Note for a later merge: the topics of this part of a recorded broadcast, \
the names/numbers/places/times said, any ad or music break, and up to two notable moments with \
their [timestamp]."
        }
        "keypoints" => {
            "List the key points in this part as '- ' bullets, keeping names, \
numbers, places and times."
        }
        "ads" => {
            "List every ad, sponsor mention and music segment in this part with its \
[timestamp] when present (one '- ' bullet each); say '- none detected' if there are none."
        }
        other => return Err(format!("unknown recording analysis: {other}")),
    };
    Ok(body)
}

/// Reduce step: merge the ordered part extracts into the final answer.
fn final_recording_system(kind: &str) -> Result<&'static str, String> {
    let body = match kind {
        "summary" => {
            "You are given ordered summaries of consecutive parts of one recorded \
broadcast. Write a final summary: one overview sentence, then 3-6 bullet lines starting with '- ' \
for the main topics, in order. Skip ads and music unless that is all there is."
        }
        "analysis" => {
            "You are given ordered notes on consecutive parts of one recorded \
broadcast. Write the final analysis: one overview sentence; then 'Topics:' with 3-6 '- ' bullets; \
then 'Ads & music:' with '- ' bullets (or '- none detected'); then 'Notable moments:' with up to \
3 '- ' bullets quoting the [timestamp] of each."
        }
        "keypoints" => {
            "Merge these notes on one recorded broadcast into 3-8 '- ' bullets, keeping \
the names, numbers, places and times. Drop repetition."
        }
        "ads" => {
            "Merge these notes into one list of the broadcast's ads, sponsor mentions and \
music segments as '- ' bullets with their [timestamps], in order. If there were none, reply \
exactly '- none detected'."
        }
        other => return Err(format!("unknown recording analysis: {other}")),
    };
    Ok(body)
}

/// Run one post-recording task. Long transcripts are sampled evenly and
/// mapped part-by-part, so multi-hour captures stay within the context
/// window and the cost stays bounded (MAX_CHUNKS).
pub fn recording_task(kind: &str, text: &str, model: Option<&str>) -> Result<String, String> {
    // Validate the task before the text: a typo must not read as "no text".
    let single = single_recording_system(kind)?;
    if text.trim().is_empty() {
        return Err("no transcript text".into());
    }
    // One model for the whole map-reduce (parts and final share it): the
    // analysis contract, resolved once so a mid-run hardware re-probe cannot
    // switch models between the parts and the merge.
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("analysis"));
    let chunks = chunk_text(text, CHUNK_CHARS);
    if chunks.len() == 1 {
        let system = format!("{RECORDING_PREAMBLE} {single}");
        return chat(&system, &chunks[0], Some(&model));
    }
    let part = part_recording_system(kind)?;
    let final_system = final_recording_system(kind)?;
    let picked = sample_evenly(&chunks, MAX_CHUNKS);
    let mut parts = Vec::with_capacity(picked.len());
    for (i, chunk) in picked.iter().enumerate() {
        let system = format!("{RECORDING_PREAMBLE} {part}");
        let s = chat(&system, chunk, Some(&model))?;
        parts.push(format!("Part {}: {s}", i + 1));
    }
    let system = format!("{RECORDING_PREAMBLE} {final_system}");
    chat(&system, &parts.join("\n\n"), Some(&model))
}

/// Summarize a whole finished recording's transcript (the original entry
/// point; now one task among RECORDING_TASKS).
pub fn summarize_recording(text: &str, model: Option<&str>) -> Result<String, String> {
    recording_task("summary", text, model)
}

// ---------------------------------------------------------------------------
// Podcast episode summaries
// ---------------------------------------------------------------------------
//
// A podcast episode is a different document from a broadcast capture: the
// listener picks episodes by topic/guest, and sponsor reads are expected —
// the prompt asks for exactly that instead of reusing the radio wording.

const PODCAST_PREAMBLE: &str = "The input is a speech-to-text transcript of a podcast \
episode, so expect transcription errors, ads and sponsor reads. Never invent facts that are \
not in it. No preamble.";

const PODCAST_SUMMARY_SINGLE: &str = "Summarize this podcast episode for someone deciding \
whether to listen: one or two sentences on what the episode covers, then 3-6 bullet lines \
starting with '- ' with the main points, names, numbers and conclusions. Name the guest and \
their role when it is said. Skip ads and sponsor reads.";

const PODCAST_SUMMARY_PART: &str = "Summarize this part of a podcast episode in 2-3 \
sentences for a later merge, keeping names, numbers and conclusions. Say if it is an ad or a \
sponsor read.";

const PODCAST_SUMMARY_FINAL: &str = "You are given ordered summaries of consecutive parts \
of one podcast episode. Write the final episode summary: one or two sentences on what the \
episode covers, then 3-6 '- ' bullets with the main points, names, numbers and conclusions. \
Skip ads and sponsor reads. Drop repetition.";

/// Summarize one podcast episode from its whisper transcript. Long episodes
/// are sampled and map-reduced (the same bound as `recording_task`) so a
/// three-hour interview stays inside the context window.
pub fn podcast_episode_summary(text: &str, model: Option<&str>) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("no transcript text".into());
    }
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("analysis"));
    let chunks = chunk_text(text, CHUNK_CHARS);
    if chunks.len() == 1 {
        let system = format!("{PODCAST_PREAMBLE} {PODCAST_SUMMARY_SINGLE}");
        return chat(&system, &chunks[0], Some(&model));
    }
    let picked = sample_evenly(&chunks, MAX_CHUNKS);
    let mut parts = Vec::with_capacity(picked.len());
    for (index, chunk) in picked.iter().enumerate() {
        let system = format!("{PODCAST_PREAMBLE} {PODCAST_SUMMARY_PART}");
        let part = chat(&system, chunk, Some(&model))?;
        parts.push(format!("Part {}: {part}", index + 1));
    }
    let system = format!("{PODCAST_PREAMBLE} {PODCAST_SUMMARY_FINAL}");
    chat(&system, &parts.join("\n\n"), Some(&model))
}

// ---------------------------------------------------------------------------
// Podcast episode chapter markers
// ---------------------------------------------------------------------------
//
// The timeline rail needs WHERE a topic starts, not just what the episode is
// about: the model is handed a timestamped digest of the transcript (one line
// per minute of speech) and answers with boundaries that exist in it.
// `podcast_ai::sanitize_chapters` snaps the answer back onto real transcript
// cues, so a model that invents "12:00" can never produce a dead marker.

const PODCAST_CHAPTERS: &str = "Split this podcast episode into its high-level topics for \
playback chapters. Every input line starts with the time it was spoken, like [12:34]. Return \
between 3 and 12 topics in playback order and use ONLY timestamps that appear in the input. \
Titles: 2-6 words, no numbering, no quotes; name the actual subject, person or segment — not \
\"introduction\" or \"conclusion\" unless it really is one. Skip ads, sponsor reads and \
housekeeping. Reply with JSON only: {\"chapters\":[{\"start\":\"MM:SS\",\"title\":\"...\"}]}";

/// One model-proposed chapter boundary. `start_seconds` is not trusted yet —
/// the caller snaps it onto the transcript digest it sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChapterHint {
    pub start_seconds: i64,
    pub title: String,
}

/// Ask the local model for topic boundaries from a timestamped transcript
/// digest. JSON mode keeps the answer parseable; a model that answers prose
/// still gets one extraction attempt.
pub fn podcast_chapters(digest: &str, model: Option<&str>) -> Result<Vec<ChapterHint>, String> {
    if digest.trim().is_empty() {
        return Err("no transcript digest".into());
    }
    let system = format!("{PODCAST_PREAMBLE} {PODCAST_CHAPTERS}");
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("chapters"));
    let raw = chat_with(&system, digest, Some(&model), Some("json"), &[], "chapters")?;
    parse_chapter_hints(&raw)
}

/// Parse `{"chapters":[{start,title}]}` (or a bare array, or `topics`/`items`)
/// into hints. Unusable entries are dropped, not fatal: one malformed row must
/// not lose the rest of the timeline.
fn parse_chapter_hints(raw: &str) -> Result<Vec<ChapterHint>, String> {
    // Try the wrapper object first (`{"chapters":[...]}`), then a bare array:
    // an array of `{"start","title"}` items makes the object extractor return
    // its FIRST ITEM, which has no chapter list — hence two candidates.
    let mut saw_json = false;
    let mut list: Option<Vec<serde_json::Value>> = None;
    for candidate in [extract_json_object(raw), extract_json_array(raw)]
        .into_iter()
        .flatten()
    {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&candidate) else {
            continue;
        };
        saw_json = true;
        if value.is_array() {
            list = value.as_array().cloned();
            break;
        }
        if let Some(items) = ["chapters", "topics", "items"]
            .iter()
            .find_map(|key| value.get(*key).and_then(|v| v.as_array()).cloned())
        {
            list = Some(items);
            break;
        }
    }
    let Some(list) = list else {
        return Err(if saw_json {
            "model JSON has no chapters array".to_string()
        } else {
            "model did not return JSON chapters".to_string()
        });
    };
    Ok(list
        .iter()
        .filter_map(|entry| {
            let start = ["start", "startSeconds", "time", "at", "timestamp"]
                .iter()
                .find_map(|key| entry.get(*key).and_then(parse_hint_time))?;
            let title = ["title", "topic", "label", "name"]
                .iter()
                .find_map(|key| entry.get(*key).and_then(|v| v.as_str()))
                .map(|t| {
                    t.trim()
                        .trim_matches(['"', '\'', '“', '”'])
                        .trim()
                        .to_string()
                })
                .filter(|t| !t.is_empty())?;
            Some(ChapterHint {
                start_seconds: start,
                title,
            })
        })
        .collect())
}

/// A chapter time as seconds: a JSON number, or a clock string ("12:34",
/// "1:02:03", "12:34.5") which is what models actually emit.
fn parse_hint_time(value: &serde_json::Value) -> Option<i64> {
    if let Some(seconds) = value.as_i64() {
        return (seconds >= 0).then_some(seconds);
    }
    if let Some(seconds) = value.as_f64() {
        return (seconds.is_finite() && seconds >= 0.0).then_some(seconds.round() as i64);
    }
    let raw = value.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(seconds) = raw.parse::<f64>() {
        return (seconds.is_finite() && seconds >= 0.0).then_some(seconds.round() as i64);
    }
    let mut total = 0i64;
    let mut parts = 0;
    for piece in raw.split(':') {
        let piece = piece.trim();
        let seconds = piece.parse::<f64>().ok()?;
        if !seconds.is_finite() || seconds < 0.0 {
            return None;
        }
        total = total * 60 + seconds.round() as i64;
        parts += 1;
    }
    (parts >= 2).then_some(total)
}

/// First balanced `[...]` group in model output (same tolerance as
/// `extract_json_object`: fences and prose happen despite JSON mode).
fn extract_json_array(raw: &str) -> Option<String> {
    let start = raw.find('[')?;
    let bytes = raw.as_bytes();
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    for i in start..bytes.len() {
        let c = bytes[i] as char;
        if in_string {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(raw[start..=i].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Capture failure diagnosis
// ---------------------------------------------------------------------------

/// Metadata the UI knows about a failed capture. `filePath` is optional: a
/// DVR row that never started has only its error text, and a capture that
/// produced no bytes still has a size/metadata story to tell.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnoseInput {
    pub kind: Option<String>,
    pub title: Option<String>,
    pub channel: Option<String>,
    pub file_path: Option<String>,
    pub size_bytes: Option<i64>,
    pub duration_seconds: Option<i64>,
    /// The error the library/scheduler recorded (may be empty).
    pub error: Option<String>,
    /// Filled in by the shell after stat()ing `file_path` — true when the
    /// row exists but its media file was deleted/never written. Not sent by
    /// the UI (serde default).
    pub file_missing: Option<bool>,
}

/// What the diagnosis command returns: the model's answer plus the evidence
/// it was given, so the UI can show the log instead of hiding it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailureDiagnosis {
    pub diagnosis: String,
    pub log_excerpt: Option<String>,
    pub log_source: Option<String>,
}

const DIAGNOSE_MAX_ERROR_CHARS: usize = 1200;
const DIAGNOSE_MAX_LOG_CHARS: usize = 4000;

const DIAGNOSE_SYSTEM: &str = "You diagnose failed media recordings in a local media app. \
Use ONLY the metadata and the capture log you are given: never invent log lines, exit codes, \
URLs, causes or fixes. Answer with exactly these three sections, in order:\n\
Likely cause: one sentence naming the mechanism the log actually shows.\n\
Evidence: quote at most two lines from the log, or say 'no capture log'.\n\
Next steps: 2-3 '- ' bullets, each following from the lines you quoted.\n\
Rules:\n\
- Never recommend checking the source URL, freeing disk space, re-running the tuner, or \
reducing retention unless your own quoted evidence names that problem. Those are not causes; \
they are guesses, and they are wrong whenever the log already names a codec, a filter, a URL \
rule or an HTTP status.\n\
- Name WHAT ffmpeg refused and WHY (a filter that only accepts one codec, a demuxer rule that \
rejected a URL, a missing stream) rather than restating that the output file could not be \
opened.\n\
- An error that arrives AFTER the capture started (a connection reset, one 4xx segment, a decoder \
warning) did not necessarily stop the recording: if the file has a size, say media was written \
and place the error in time.\n\
- If the evidence is inconclusive, say so and list the most plausible causes in order of \
likelihood, marking each as unproven.";

/// The user message for a diagnosis, or None when there is nothing to go on.
fn diagnose_user_prompt(
    input: &DiagnoseInput,
    log: Option<&str>,
    log_source: Option<&str>,
) -> Option<String> {
    let field = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let mut lines = Vec::new();
    if let Some(kind) = field(&input.kind) {
        lines.push(format!("Kind: {kind}"));
    }
    if let Some(title) = field(&input.title) {
        lines.push(format!("Title: {title}"));
    }
    if let Some(channel) = field(&input.channel) {
        lines.push(format!("Channel: {channel}"));
    }
    if let Some(path) = field(&input.file_path) {
        lines.push(match input.file_missing {
            Some(true) => format!("Capture file: {path} (MISSING from disk)"),
            _ => format!("Capture file: {path}"),
        });
    }
    if input.file_missing == Some(true) && input.size_bytes.is_none() {
        lines.push("File size: unknown (file missing)".into());
    }
    if let Some(size) = input.size_bytes {
        lines.push(format!(
            "File size: {size} bytes{}",
            if size == 0 {
                " (empty capture — no media was written)"
            } else {
                ""
            }
        ));
    }
    if let Some(duration) = input.duration_seconds {
        lines.push(format!("Recorded duration: {duration} s"));
    }
    let error = field(&input.error);
    if let Some(error) = &error {
        lines.push(format!(
            "Reported error: {}",
            tail_chars(error, DIAGNOSE_MAX_ERROR_CHARS)
        ));
    }
    let log = log.map(str::trim).filter(|s| !s.is_empty());
    match log {
        Some(log) => lines.push(format!(
            "Capture log ({}):\n{}",
            log_source.unwrap_or("unknown"),
            tail_chars(log, DIAGNOSE_MAX_LOG_CHARS)
        )),
        None => lines.push("Capture log: none available".into()),
    }
    // Nothing beyond the constant "no log" line: refusing is the only
    // honest answer — a model with no evidence invents one.
    if error.is_none() && log.is_none() && input.file_path.is_none() && input.size_bytes.is_none() {
        return None;
    }
    Some(lines.join("\n"))
}

/// Explain one failed capture from its metadata and stderr tail.
pub fn diagnose_capture(
    input: &DiagnoseInput,
    log: Option<&str>,
    log_source: Option<&str>,
    model: Option<&str>,
) -> Result<String, String> {
    let user = diagnose_user_prompt(input, log, log_source)
        .ok_or_else(|| "nothing to diagnose — no error text and no capture log".to_string())?;
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("analysis"));
    chat(DIAGNOSE_SYSTEM, &user, Some(&model))
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Structured metadata (sidecar JSON)
// ---------------------------------------------------------------------------

/// A timestamped note inside the metadata (an ad break, a music segment).
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiMoment {
    /// Capture-clock cue such as `12:40`, when the transcript had one.
    pub at: Option<String>,
    pub note: String,
}

/// Catalogue metadata extracted from a recording's own transcript. Every
/// field is optional/empty when the transcript did not support it — the
/// model is told to omit rather than guess, and this type has no field for
/// "rating" or "review": audience opinion is not in the audio.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordingAiMeta {
    /// A better title only when the transcript names the show/song; else None.
    pub title: Option<String>,
    pub summary: Option<String>,
    /// Long-form summary of the whole transcript (the "AI summary" block).
    /// Written by the automatic pipeline, not by the metadata prompt, so it
    /// survives a metadata regeneration — see `commands::write_ai_meta`.
    #[serde(default)]
    pub transcript_summary: Option<String>,
    /// Structured analysis: overview, topics, ad/music breaks, notable
    /// moments. Same persistence rules as `transcript_summary`.
    #[serde(default)]
    pub analysis: Option<String>,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub people: Vec<String>,
    pub places: Vec<String>,
    pub organizations: Vec<String>,
    /// BCP-47-ish language of the speech, e.g. "en".
    pub language: Option<String>,
    pub ads: Vec<AiMoment>,
    pub music: Vec<AiMoment>,
    /// Provenance: which model wrote this and when (ms since epoch).
    pub model: Option<String>,
    #[serde(rename = "generatedAtMs")]
    pub generated_at_ms: Option<i64>,
}

impl RecordingAiMeta {
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.summary.is_none()
            && self.transcript_summary.is_none()
            && self.analysis.is_none()
            && self.topics.is_empty()
            && self.tags.is_empty()
            && self.people.is_empty()
            && self.places.is_empty()
            && self.organizations.is_empty()
            && self.language.is_none()
            && self.ads.is_empty()
            && self.music.is_empty()
    }

    /// Topic/tag/name chips for the library row (bounded, de-duplicated).
    pub fn facets(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for item in self.topics.iter().chain(self.tags.iter()) {
            if !out.iter().any(|s| s.eq_ignore_ascii_case(item)) {
                out.push(item.clone());
            }
            if out.len() == 6 {
                break;
            }
        }
        out
    }
}

const META_SYSTEM: &str = "You catalogue recorded radio and TV broadcasts from their \
speech-to-text transcript. The transcript has errors, fragments and possibly ads. Use ONLY what \
the transcript says: omit a field rather than guess, and never invent names, places, sponsors, \
ratings or opinions. Keep every list short and deduplicated. Reply with ONE JSON object and \
nothing else, with exactly these keys (all optional):
\
{\"title\": \"show or segment name only if stated\", \"summary\": \"2-3 plain sentences\", \
\"topics\": [\"topic\"], \"tags\": [\"lowercase keyword\"], \"people\": [\"full name\"], \
\"places\": [\"place\"], \"organizations\": [\"organization\"], \"language\": \"en\", \
\"ads\": [{\"at\": \"[timestamp] or empty\", \"note\": \"sponsor/product\"}], \
\"music\": [{\"at\": \"[timestamp] or empty\", \"note\": \"artist/title if stated\"}]}";

fn trimmed(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn cap_chars(value: &str, max: usize) -> String {
    let mut out: String = value.chars().take(max).collect();
    if value.chars().count() > max {
        out.push('…');
    }
    out
}

/// Accepts a string, or an array of strings/objects with a name-like key.
fn string_list(value: Option<&serde_json::Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |item: &str| {
        if let Some(item) = trimmed(item) {
            if !out.iter().any(|s: &String| s.eq_ignore_ascii_case(&item)) {
                out.push(cap_chars(&item, 80));
            }
        }
    };
    match value {
        Some(serde_json::Value::String(s)) => push(s),
        Some(serde_json::Value::Array(items)) => {
            for item in items {
                match item {
                    serde_json::Value::String(s) => push(s),
                    serde_json::Value::Object(o) => {
                        for key in ["name", "label", "text", "topic", "tag"] {
                            if let Some(s) = o.get(key).and_then(serde_json::Value::as_str) {
                                push(s);
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    out
}

fn moments(value: Option<&serde_json::Value>) -> Vec<AiMoment> {
    let mut out: Vec<AiMoment> = Vec::new();
    let Some(items) = value.and_then(serde_json::Value::as_array) else {
        return out;
    };
    for item in items {
        let moment = match item {
            serde_json::Value::String(s) => trimmed(s).map(|note| AiMoment {
                at: None,
                note: cap_chars(&note, 160),
            }),
            serde_json::Value::Object(o) => {
                let note = ["note", "text", "description", "title"]
                    .iter()
                    .find_map(|k| o.get(*k).and_then(serde_json::Value::as_str))
                    .and_then(trimmed)
                    .or_else(|| {
                        o.get("name")
                            .and_then(serde_json::Value::as_str)
                            .and_then(trimmed)
                    });
                note.map(|note| AiMoment {
                    at: ["at", "timestamp", "time"]
                        .iter()
                        .find_map(|k| o.get(*k).and_then(serde_json::Value::as_str))
                        .map(|s| cap_chars(s.trim(), 16))
                        .filter(|s| !s.is_empty()),
                    note: cap_chars(&note, 160),
                })
            }
            _ => None,
        };
        if let Some(moment) = moment {
            out.push(moment);
        }
    }
    out
}

/// Coerce the model's JSON into the struct, tolerating loose shapes (lists
/// of plain strings, extra keys, a single string where a list was asked for).
fn value_to_meta(value: &serde_json::Value) -> RecordingAiMeta {
    let text = |key: &str, max: usize| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .and_then(trimmed)
            .map(|s| cap_chars(&s, max))
    };
    let mut topics = string_list(value.get("topics"));
    topics.truncate(8);
    let mut tags = string_list(value.get("tags"));
    tags.truncate(12);
    let mut people = string_list(value.get("people"));
    people.truncate(12);
    let mut places = string_list(value.get("places"));
    places.truncate(8);
    let mut organizations = string_list(value.get("organizations"));
    organizations.truncate(8);
    let mut ads = moments(value.get("ads"));
    ads.truncate(12);
    let mut music = moments(value.get("music"));
    music.truncate(12);
    // Some models answer "language" with "English"; normalize the common
    // names to a tag-length code, anything else is kept as-is.
    let language = text("language", 24).map(|s| match s.to_ascii_lowercase().as_str() {
        "english" => "en".into(),
        "spanish" => "es".into(),
        "french" => "fr".into(),
        "german" => "de".into(),
        _ => s,
    });
    RecordingAiMeta {
        title: text("title", 120),
        summary: text("summary", 600),
        // Written by the automatic pipeline, never by the metadata prompt:
        // `write_ai_meta` carries the stored values across a re-tag.
        transcript_summary: None,
        analysis: None,
        topics,
        tags,
        people,
        places,
        organizations,
        language,
        ads,
        music,
        model: None,
        generated_at_ms: None,
    }
}

// ---------------------------------------------------------------------------
// Tool calling (MCP host loop)
// ---------------------------------------------------------------------------

/// One function call requested by the model, in Ollama's wire shape.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallFunction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub function: ToolCallFunction,
}

/// One assistant turn from a tool-enabled chat: either content, tool calls,
/// or both. `raw_message` is appended verbatim to the next request (Ollama
/// expects its own assistant message, including `tool_calls`, back).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ToolTurn {
    pub content: String,
    pub raw_message: serde_json::Value,
    pub tool_calls: Vec<ToolCall>,
    pub thinking: Option<String>,
}

fn parse_tool_call(value: &serde_json::Value) -> Option<ToolCall> {
    let function = value.get("function")?;
    let name = function
        .get("name")
        .and_then(serde_json::Value::as_str)?
        .trim();
    if name.is_empty() {
        return None;
    }
    // Some models emit arguments as a JSON string even when asked for an
    // object; accept either shape so the loop can still run the tool.
    let arguments = function.get("arguments").map(|args| match args {
        serde_json::Value::String(raw) => {
            serde_json::from_str(raw).unwrap_or_else(|_| args.clone())
        }
        other => other.clone(),
    });
    Some(ToolCall {
        function: ToolCallFunction {
            index: function.get("index").and_then(serde_json::Value::as_i64),
            name: name.to_string(),
            arguments,
        },
    })
}

pub fn parse_tool_turn(body: &str) -> Result<ToolTurn, String> {
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("ollama response not JSON: {e}"))?;
    let message = value
        .get("message")
        .ok_or_else(|| "ollama response has no message".to_string())?;
    let content = message
        .get("content")
        .and_then(serde_json::Value::as_str)
        .map(crate::ollama_compat::strip_think)
        .unwrap_or_default();
    let tool_calls: Vec<ToolCall> = message
        .get("tool_calls")
        .and_then(serde_json::Value::as_array)
        .map(|calls| calls.iter().filter_map(parse_tool_call).collect())
        .unwrap_or_default();
    if content.is_empty() && tool_calls.is_empty() {
        return Err("ollama returned an empty response".into());
    }
    Ok(ToolTurn {
        content,
        raw_message: message.clone(),
        tool_calls,
        thinking: message
            .get("thinking")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    })
}

/// One non-streaming chat turn with optional tools (the MCP host loop's
/// model call). Bounded like the rest of the Ollama surface.
pub fn chat_with_tools(
    messages: &[serde_json::Value],
    tools: Option<&[serde_json::Value]>,
    model: Option<&str>,
) -> Result<ToolTurn, String> {
    chat_with_tools_as(messages, tools, model, "tools")
}

/// The same turn under a NAMED task, so the voice planner can carry its own
/// (shorter) budget.
///
/// A spoken command must not sit on the 180 s a tool-chat turn is allowed: this
/// box's kiosk hears the room, so one ambient turn holding the slot for three
/// minutes is the next real command's whole wait (bench 2026-11-19: three
/// phrases transcribed from noise cost 277 s, 162 s and 191 s).
fn chat_with_tools_as(
    messages: &[serde_json::Value],
    tools: Option<&[serde_json::Value]>,
    model: Option<&str>,
    task: &str,
) -> Result<ToolTurn, String> {
    if messages.is_empty() {
        return Err("no messages".into());
    }
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("tools"));
    let mut body = serde_json::json!({
        "model": model,
        "stream": false,
        "think": false,
        "keep_alive": keep_alive_value(),
        "messages": messages,
        "options": chat_options(false),
    });
    if let Some(payload) = tools_payload(tools.unwrap_or(&[])) {
        body["tools"] = payload;
    }
    let text = post_chat_for_task(&body, &model, task)?;
    parse_tool_turn(&text)
}

/// The `tools` field exactly as Ollama wants it: an array of tool OBJECTS.
/// Wrapping that array in a slice produces `[[{...}]]`, and Ollama answers
/// HTTP 400 ("cannot unmarshal array into ... api.Tool") — which is how every
/// local voice request failed before this was split out.
fn tools_payload(tools: &[serde_json::Value]) -> Option<serde_json::Value> {
    (!tools.is_empty()).then(|| serde_json::json!(tools))
}

// ---------------------------------------------------------------------------
// Voice intent — local planning for the mic assistant
// ---------------------------------------------------------------------------

/// One action the voice assistant plans. The webview executes it through the
/// same event contracts the deterministic parser already uses
/// (`voice-radio-command`, `voice-play-media-show`, router navigation).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceToolCall {
    pub tool: String,
    pub args: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VoicePlan {
    pub matched: bool,
    pub tool_calls: Vec<VoiceToolCall>,
    /// The model's own words when it answered instead of (or alongside) a
    /// tool — surfaced in the voice status pill, never spoken.
    pub reason: Option<String>,
    /// A clarifying question the assistant ASKS instead of acting. The app
    /// holds the turn open and the next utterance answers it, which is what
    /// makes "find me a Camry" -> "under thirty thousand?" -> "yeah" one
    /// request rather than two unrelated commands.
    pub ask: Option<String>,
}

const VOICE_SYSTEM: &str = "You are TheDorey's local voice assistant. The user speaks a short \
command and you may speak ONE short sentence back. Choose AT MOST ONE action tool that performs it. Rules:\n\
- 'play me a country station' means play_radio with tag='country' (country MUSIC), not country='country'.\n\
- A named station goes in play_radio.station; a genre/mood in .tag; an origin country in .country; a spoken language in .language.\n\
- 'find/search radio for X' is search_radio (it filters the list without starting playback).\n\
- The CURRENT SCREEN decides 'play X': on /radio it is a station or genre; on /iptv/recordings or /media it is a recording (play_recording). A spoken show title is NEVER search_radio.\n\
- 'open/go to <screen>' is navigate, and route must be EXACTLY one of /radio, /iptv, /iptv/recordings, /podcasts, /feeds, /media, /about, / - never a sentence or a path made out of one.\n\
- 'pause', 'resume', 'turn it up/down', 'mute' are control_playback with ONE action.\n\
- Questions about the machine or the library ('what is on now', 'is anything recording', 'what did you fix', 'what is scheduled') are answered by CALLING the matching tool, not by guessing; never say 'nothing' without asking one.\n\
- 'how much is milk', 'what does bread cost', 'is coffee on offer' are kroger_price with the item as `term` — the store is the one already picked on the Grocery page, and if none is picked say so instead of guessing a shop.\n\
- 'thank you', 'never mind', 'that is all' is small talk: call answer with one friendly sentence. Never navigate, search or start playback for it.\n\
- Your answer is SPOKEN aloud: one short sentence, no lists, no JSON, no markdown.\n\
- Never invent station or show names. If the request is unclear or unsupported, call answer with one short sentence.\n\
- The conversation may carry EARLIER TURNS: 'the other one', 'yes', 'louder', 'the cheaper option' refer to what you just did or asked, so resolve them from that history instead of asking again.\n\
- A MISSING DETAIL: for a car search, call car_search with every detail already given AND ask with ONE short question — the app holds those details and does NOT search yet. For any other request, call ask with ONE short question and no other tool. Never guess and never ask about anything else.\n\
- An earlier turn answered with `ask` means the request it was about is in the history: carry ALL of that request's details into the tool call, not only the one you asked about.\n\
- 'search youtube for X' / 'find X on youtube' is youtube_search with the words as `query` — it opens the YouTube page on those results and spends one of the day's searches.\n- 'follow this channel' / 'follow X on youtube' is youtube_follow, with the channel's LINK or UC… id as `query` when the person gave one (that costs nothing); an @handle or a name is allowed and the app says what it spent. A follow is LOCAL to this box — nothing is written to a Google account, and nobody has to be signed in.\n\
- 'find X on twitch' / 'twitch videos of X' is twitch_search with the words as `query` — Twitch's API searches CHANNELS and GAMES, not video titles, so the words are a channel or a game name. It opens the Twitch page on those results and costs nothing (the app's own token).\n\
- 'check the trip to Tucson' / 'any cameras on the way to Flagstaff' is check_trip with the saved trip's name as `name` — the trips live on this box's map, and the tool says how many cameras are on one. A name that matches none of them is answered by the tool, so never invent a trip.\n- 'compare the Tucson and Flagstaff trips' / 'which route has fewer cameras' is compare_trips with BOTH saved trip names as `names`, separated by a comma or 'and' — it measures each and says which carries fewer cameras. Never invent a trip name.
- Do not explain your choice when calling an action tool.";

/// Tool schema handed to Ollama. Kept deliberately small: five flat tools
/// plan reliably on 3B-class models, and every argument maps onto an event
/// the app already handles.
fn voice_tools() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "play_radio",
                "description": "Start playing a radio station, genre or the first match for a country/language.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "station": { "type": "string", "description": "Exact station name the user said, if any" },
                        "tag": { "type": "string", "description": "Genre or topic, e.g. country, jazz, news, talk" },
                        "country": { "type": "string", "description": "Country the stations should come from" },
                        "language": { "type": "string", "description": "Broadcast language" }
                    },
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_radio",
                "description": "Filter the radio directory by a search phrase without starting playback.",
                "parameters": {
                    "type": "object",
                    "properties": { "query": { "type": "string" } },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "youtube_search",
                "description": "Search YouTube on this box's signed-in account and show the results on the YouTube page. Costs one of the day's searches.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "what to search for" }
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "twitch_search",
                "description": "Search Twitch (public data — a channel or a game, not a video title) and show the videos on the Twitch page.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "a channel name or a game name" }
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "play_recording",
                "description": "Play a show from the recordings library.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "description": "Show title as the user said it" },
                        "episode": { "type": "integer", "description": "Episode number when spoken" }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "car_search",
                "description": "Search live car listings (Auto.dev) for a make, model, year, price, mileage or state. One API call per search. If a needed detail is missing, put the details you DO have in this call and the question in `ask` — the app keeps them and does not search until the answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "make": { "type": "string", "description": "e.g. Toyota" },
                        "model": { "type": "string", "description": "e.g. Camry" },
                        "yearMin": { "type": "integer", "description": "earliest model year the user will accept, e.g. 2019" },
                        "yearMax": { "type": "integer", "description": "latest model year the user will accept" },
                        "priceMax": { "type": "number", "description": "most the user will pay, in whole dollars" },
                        "milesMax": { "type": "number", "description": "most miles they will accept" },
                        "state": { "type": "string", "description": "two-letter US state" },
                        "used": { "type": "boolean", "description": "false only when the user asked for NEW" }
                    },
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "kroger_price",
                "description": "What a grocery store charges for something, from Kroger's own catalogue. A price only exists at ONE store, so this uses the store the person picked on the Grocery page; if none is picked, say so with answer instead of guessing.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "term": { "type": "string", "description": "what to price, e.g. milk, bread, coffee" }
                    },
                    "required": ["term"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "check_trip",
                "description": "Check the traffic cameras along a TRIP saved on this box's map: how many cameras are within its corridor and how long the route is. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "the saved trip's name, when the person said one" }
                    },
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "compare_trips",
                "description": "Compare TWO trips saved on this box's map by how many traffic cameras their corridors carry, and say which is the quieter drive. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "names": { "type": "string", "description": "the two saved trips, separated by a comma or 'and'" }
                    },
                    "required": ["names"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "navigate",
                "description": "Open an app screen.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "route": {
                            "type": "string",
                            "enum": ["/", "/radio", "/iptv", "/iptv/recordings", "/podcasts", "/feeds", "/media", "/cars", "/about"]
                        }
                    },
                    "required": ["route"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_playback",
                "description": "Control whatever is playing right now: pause, resume, stop, volume, mute.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["pause", "resume", "stop", "volume_up", "volume_down", "mute", "unmute"]
                        }
                    },
                    "required": ["action"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "ask",
                "description": "Ask ONE short question when the request needs a detail you cannot guess (a city, a budget, which one). The person's next words answer it.",
                "parameters": {
                    "type": "object",
                    "properties": { "question": { "type": "string" } },
                    "required": ["question"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "answer",
                "description": "Say a short sentence when no app action fits.",
                "parameters": {
                    "type": "object",
                    "properties": { "text": { "type": "string" } },
                    "required": ["text"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "youtube_follow",
                "description": "Follow a YouTube channel on THIS box: it watches the channel's public uploads feed and the bell says when something new arrives. Local only — nothing is written to a Google account and no sign-in is needed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "the channel's link or UC… id when given (free); otherwise its @handle or name" }
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        }
    ])
}

/// Plan one spoken command with the LOCAL model. `route` lets the model use
/// the current screen ("play this station" on /radio) without guessing.
/// Returns the tool calls the webview should execute; the model never touches
/// playback state itself.
pub fn voice_intent(
    transcript: &str,
    route: Option<&str>,
    model: Option<&str>,
) -> Result<VoicePlan, String> {
    voice_intent_with(transcript, route, model, &[], &[], &[])
}

/// The same planner, with extra tools the caller owns.
///
/// `commands::ollama_voice_intent` passes the user's configured MCP servers
/// here: their tools are offered to the model, and a call of one of them is
/// executed by the caller (a voice turn is one shot — there is no follow-up
/// question, so the tool's own answer becomes what the assistant says).
/// `extra_names` is the allowlist of those aliases: a name outside it never
/// reaches an executor, exactly like the built-in list.
pub fn voice_intent_with(
    transcript: &str,
    route: Option<&str>,
    model: Option<&str>,
    history: &[VoiceExchange],
    extra_tools: &[serde_json::Value],
    extra_names: &[String],
) -> Result<VoicePlan, String> {
    let heard = transcript.trim();
    if heard.is_empty() {
        return Err("no speech was heard".into());
    }
    let heard: String = heard.chars().take(500).collect();
    let route = route
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .unwrap_or("/");
    let messages = vec![
        serde_json::json!({ "role": "system", "content": VOICE_SYSTEM }),
        serde_json::json!({
            "role": "user",
            "content": voice_prompt(route, history, &heard)
        }),
    ];
    // Tool calling is its own job (capability-gated, VRAM-fitted, cached);
    // `model_for` also starts the recommended download when none is installed
    // and keeps an explicit About choice when it can call tools itself.
    let chosen = match model.map(str::to_string) {
        Some(model) => model,
        None => model_for("tools"),
    };
    // One slice entry per tool: `voice_tools()` already returns the array,
    // and anything the caller owns is appended (MCP servers, when configured).
    let mut tools: Vec<serde_json::Value> =
        voice_tools().as_array().cloned().unwrap_or_default();
    tools.extend(extra_tools.iter().cloned());
    let turn = chat_with_tools_as(&messages, Some(&tools), Some(&chosen), "voice")?;
    Ok(voice_plan_from_turn_with(&turn, extra_names))
}

/// One earlier turn of the conversation, as the webview remembers it.
///
/// A spoken turn used to arrive with NO context: "the other one", "louder"
/// and "no, the jazz station" had nothing to refer to, so every follow-up was
/// a brand new request. The webview now sends the last few exchanges and the
/// prompt renders them, which is the whole of "conversational" for a planner
/// this small.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoiceExchange {
    /// What the person said.
    pub heard: String,
    /// What the assistant did or asked back (a tool with its arguments, or
    /// the question it asked).
    pub said: String,
}

/// How many past turns the prompt keeps. Three resolves "the other one" and
/// is short enough that a 3B model does not start recounting the evening.
pub const VOICE_HISTORY_TURNS: usize = 3;
const VOICE_HISTORY_CHARS: usize = 160;

fn clip_chars(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    let cut: String = trimmed.chars().take(max).collect();
    format!("{cut}…")
}

/// The ONE user message the planner sees. Pure, so the context rules are
/// pinned without a model — a test proves the last thing said reaches it.
pub fn voice_prompt(route: &str, history: &[VoiceExchange], heard: &str) -> String {
    let mut prompt = format!("Current screen: {route}");
    let recent: Vec<&VoiceExchange> = history
        .iter()
        .filter(|turn| !turn.heard.trim().is_empty())
        .rev()
        .take(VOICE_HISTORY_TURNS)
        .collect();
    if !recent.is_empty() {
        prompt.push_str("\nEarlier in this conversation (oldest first):");
        for turn in recent.into_iter().rev() {
            prompt.push_str(&format!(
                "\n- Heard: \"{}\" — you: \"{}\"",
                clip_chars(&turn.heard, VOICE_HISTORY_CHARS),
                clip_chars(&turn.said, VOICE_HISTORY_CHARS),
            ));
        }
    }
    prompt.push_str(&format!("\nHeard: {heard}"));
    prompt
}

/// Tools the webview executor implements. A name outside this list (a
/// hallucinated tool, or a model inventing one) must never reach it.
const VOICE_TOOLS: &[&str] = &[
    "play_radio",
    "search_radio",
    "youtube_search",
    "youtube_follow",
    "twitch_search",
    "play_recording",
    "car_search",
    "kroger_price",
    "check_trip",
    "compare_trips",
    "navigate",
    "control_playback",
    "ask",
    // The webview executor has handled these since the LAN planner, but
    // the local schema never offered them — keep them legal so a model
    // that answers with one is not silently dropped.
    "open_url",
    "wait",
    "answer",
];

/// Some models answer a tool request as TEXT (`{"name":"play_radio",
/// "arguments":{...}}`) instead of Ollama's `tool_calls` field — qwen2.5-coder
/// does exactly that on this box, and the plan would otherwise become an
/// `answer` that speaks JSON out loud. Accept the two shapes models use, but
/// only for tools the executor knows.
fn voice_call_from_content(content: &str, extra_names: &[String]) -> Option<VoiceToolCall> {
    let json = extract_json_object(content)?;
    let value: serde_json::Value = serde_json::from_str(&json).ok()?;
    let name = ["name", "tool"]
        .iter()
        .find_map(|key| value.get(*key).and_then(|v| v.as_str()))?
        .trim();
    // An MCP tool is OFFERED as `<server>__<tool>`; a model copying a name out
    // of that schema sometimes drops the server half
    // (`{"name":"repair_log"}` — bench 2026-10-31, a spoken "which partial
    // recordings did you repair?"). The bare name is the SAME tool when
    // exactly one registered alias ends with it, and the alternative is an
    // `answer` that reads the JSON out loud; two matching aliases stay
    // unresolved rather than guessing which server.
    let tool = if voice_tool_allowed(name, extra_names) {
        name.to_string()
    } else {
        let suffix = format!("__{name}");
        let mut matches = extra_names.iter().filter(|alias| alias.ends_with(&suffix));
        match (matches.next(), matches.next()) {
            (Some(only), None) => only.clone(),
            _ => return None,
        }
    };
    let args = ["arguments", "args", "parameters"]
        .iter()
        .find_map(|key| value.get(*key))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    Some(VoiceToolCall { tool, args })
}

/// Keep only known tools with object arguments, cap the plan, and fall back
/// to an `answer` tool when the model replied in prose only. Pure, so the
/// planner rules stay testable without a running Ollama.
fn voice_plan_from_turn(turn: &ToolTurn) -> VoicePlan {
    voice_plan_from_turn_with(turn, &[])
}

/// A tool the executor can actually run: a built-in, or one the caller
/// registered (an MCP server's alias, which the caller executes itself).
fn voice_tool_allowed(name: &str, extra_names: &[String]) -> bool {
    VOICE_TOOLS.contains(&name) || extra_names.iter().any(|extra| extra == name)
}

/// A number the model wrote, however it spelled it: `20000`, `"20000"`,
/// `"$20,000"` or the `{"$":"20000"}` wrapper measured on media-box. Anything
/// that is not a positive number is nothing.
fn voice_number(value: Option<&serde_json::Value>) -> Option<f64> {
    match value? {
        serde_json::Value::Number(number) => number.as_f64().filter(|v| *v > 0.0),
        serde_json::Value::String(text) => {
            let digits: String = text
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            digits.parse::<f64>().ok().filter(|v| *v > 0.0)
        }
        serde_json::Value::Object(map) => ["$", "value", "amount", "number"]
            .iter()
            .find_map(|key| voice_number(map.get(*key))),
        _ => None,
    }
}

/// A `car_search` that names nothing is the QUESTION, not a search.
///
/// The bench's model answered "find me a car" with every field blank
/// (`""` / `"0"` / `"null"`), which the webview would have sent to Auto.dev as
/// "any car" — one of the day's lookups spent on a guess (media-box 2026-11-12).
/// The rule lives here, at the one place a model's turn becomes a plan, so
/// every caller (the shell, the LAN gateway) is covered and the live spec can
/// assert the question.
pub fn empty_car_search(args: &serde_json::Value) -> bool {
    let named = |key: &str| {
        args.get(key)
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|text| {
                !text.is_empty()
                    && !text.eq_ignore_ascii_case("null")
                    && !text.eq_ignore_ascii_case("none")
            })
            .is_some()
    };
    let number = |keys: [&str; 2]| {
        keys.iter()
            .any(|key| voice_number(args.get(*key)).is_some())
    };
    !(named("make")
        || named("model")
        || named("state")
        || number(["yearMin", "year_min"])
        || number(["yearMax", "year_max"])
        || number(["priceMax", "price_max"])
        || number(["milesMax", "miles_max"]))
}

/// The question a car request with no details is answered with.
pub const CAR_DETAILS_QUESTION: &str =
    "What kind of car are you looking for, and what is your budget?";

fn voice_plan_from_turn_with(turn: &ToolTurn, extra_names: &[String]) -> VoicePlan {
    let mut tool_calls = Vec::new();
    let mut ask: Option<String> = None;
    for call in &turn.tool_calls {
        let name = call.function.name.trim();
        if !voice_tool_allowed(name, extra_names) {
            continue; // a hallucinated tool must never reach the executor
        }
        let mut args = call
            .function
            .arguments
            .clone()
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(|| serde_json::json!({}));
        // A clarifying question is not an action: it is what the assistant
        // SAYS, and the app holds the turn open for the answer.
        if name == "ask" {
            if let Some(question) = args.get("question").and_then(|value| value.as_str()) {
                ask = Some(spoken_answer(question));
            }
            continue;
        }
        // An answer is READ ALOUD, so it is one sentence: a model that drafts
        // a paragraph gets the cap, not the whole essay.
        if name == "answer" {
            if let Some(text) = args.get("text").and_then(|value| value.as_str()) {
                args["text"] = serde_json::Value::String(spoken_answer(text));
            }
        }
        tool_calls.push(VoiceToolCall {
            tool: name.to_string(),
            args,
        });
        if tool_calls.len() == 2 {
            break; // one action + one answer is plenty for a voice turn
        }
    }
    let content = turn.content.trim();
    let mut reason = (!content.is_empty()).then(|| content.to_string());
    if tool_calls.is_empty() && !content.is_empty() {
        match voice_call_from_content(content, extra_names) {
            Some(call) => {
                // A question answered as JSON is still a question, never an
                // action: an `ask` in `tool_calls` would reach no executor.
                if call.tool == "ask" {
                    if let Some(q) = call.args.get("question").and_then(|v| v.as_str()) {
                        ask = Some(spoken_answer(q));
                    }
                } else {
                    tool_calls.push(call);
                }
                // The JSON was the call, not something to read aloud.
                reason = None;
            }
            None => tool_calls.push(VoiceToolCall {
                tool: "answer".into(),
                args: serde_json::json!({ "text": spoken_answer(content) }),
            }),
        }
    }
    // A car request that names nothing is the question the model should have
    // asked. Asking it here spends no lookup and holds the turn, so the answer
    // refines the request instead of searching the whole country.
    if ask.is_none() {
        if let Some(index) = tool_calls
            .iter()
            .position(|call| call.tool == "car_search" && empty_car_search(&call.args))
        {
            tool_calls.remove(index);
            ask = Some(CAR_DETAILS_QUESTION.to_string());
        }
    }

    VoicePlan {
        // A question IS an answer: without this the webview would treat it as
        // "I did not catch an action there" and the turn would be lost.
        matched: !tool_calls.is_empty() || ask.is_some(),
        tool_calls,
        reason,
        ask,
    }
}

/// The longest sentence the assistant says in one turn.
const MAX_SPOKEN_CHARS: usize = 220;

/// What the assistant SAYS for an answer: one short, speakable sentence.
///
/// A tool's answer is a JSON document, and the voice path used to speak it
/// verbatim — bench 2026-11-12 on media-box: "what is on TV right now" read out
/// `{"airings": [{"category": "Cooking", "channel": "Tastemade", ...`, and
/// "is anything recording" read out `countsByStatus`. A voice turn has no
/// screen to point at, so the document becomes the one sentence it holds: the
/// first rows of its first list ("X on Y, ..."), else its non-zero counts
/// ("5 recording, 62 scheduled"), else an honest "too long to read out".
/// Prose answers are cut at a sentence boundary and never exceed
/// `MAX_SPOKEN_CHARS`. Pure, so every shape is pinned without a model.
pub fn spoken_answer(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "The answer came back empty.".into();
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if let Some(sentence) = speakable_from_json(&value) {
                return sentence;
            }
        }
        return "I have the answer on screen - it is too long to read out.".into();
    }
    truncate_spoken(trimmed)
}

/// The first list of objects anywhere near the top of a tool's answer.
fn first_object_array(value: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
    match value {
        serde_json::Value::Array(items) => {
            if items.first().map(|item| item.is_object()).unwrap_or(false) {
                return Some(items);
            }
            items.iter().find_map(first_object_array)
        }
        serde_json::Value::Object(map) => map.values().find_map(first_object_array),
        _ => None,
    }
}

/// `recording: 5, recordingNow: 2` -> `["5 recording", "2 recording now"]`.
///
/// A JSON object has no order worth speaking (serde keeps its keys sorted), and
/// "198 failed" first answers "is anything recording" with the one count nobody
/// asked about — so the counts are ranked: what is happening now, then what is
/// queued, then what went wrong.
fn count_phrases(value: &serde_json::Value) -> Vec<String> {
    fn rank(key: &str) -> u8 {
        let lower = key.to_ascii_lowercase();
        if lower.starts_with("recording") {
            0
        } else if lower.starts_with("scheduled") || lower.starts_with("upcoming") {
            1
        } else if lower.starts_with("missed")
            || lower.starts_with("failed")
            || lower.starts_with("cancelled")
        {
            2
        } else {
            3
        }
    }
    fn human(key: &str) -> String {
        let mut words = String::new();
        for (index, ch) in key.chars().enumerate() {
            if ch.is_ascii_uppercase() && index > 0 {
                words.push(' ');
            }
            words.push(ch.to_ascii_lowercase());
        }
        words.replace('_', " ")
    }
    let mut pairs: Vec<(u8, String)> = Vec::new();
    if let serde_json::Value::Object(map) = value {
        let mut add = |key: &str, count: i64, pairs: &mut Vec<(u8, String)>| {
            if count > 0 {
                pairs.push((rank(key), format!("{count} {}", human(key))));
            }
        };
        for (key, item) in map {
            if let Some(count) = item.as_i64() {
                add(key, count, &mut pairs);
            }
        }
        // The counts usually sit one level down (`countsByStatus`).
        for item in map.values() {
            if let serde_json::Value::Object(inner) = item {
                for (key, count) in inner {
                    if let Some(count) = count.as_i64() {
                        add(key, count, &mut pairs);
                    }
                }
            }
        }
    }
    pairs.sort();
    pairs.truncate(4);
    pairs.into_iter().map(|(_, phrase)| phrase).collect()
}

fn speakable_from_json(value: &serde_json::Value) -> Option<String> {
    // A tool CALL is not an answer. The model writes one out as text when the
    // tool it wants is not granted (bench 2026-11-12: "what is on TV right now"
    // came back as `{"name":"thedorey__iptv_now","parameters":{}}`), and the
    // planner drops it by design — so the assistant must say it did not check,
    // not that the answer is on a screen that never received one.
    if let serde_json::Value::Object(map) = value {
        let names_a_tool = map
            .get("name")
            .or_else(|| map.get("tool"))
            .and_then(|v| v.as_str())
            .is_some()
            && (map.contains_key("parameters") || map.contains_key("arguments"));
        if names_a_tool {
            return Some("I could not check that just now.".into());
        }
    }
    if let Some(rows) = first_object_array(value) {
        let named: Vec<String> = rows
            .iter()
            .filter_map(|row| {
                let object = row.as_object()?;
                let name = ["title", "name", "showTitle", "label"]
                    .iter()
                    .find_map(|key| object.get(*key).and_then(|v| v.as_str()))
                    .map(str::trim)
                    .filter(|text| !text.is_empty())?;
                let place = ["channel", "channelName", "station", "where"]
                    .iter()
                    .find_map(|key| object.get(*key).and_then(|v| v.as_str()))
                    .map(str::trim)
                    .filter(|text| !text.is_empty());
                Some(match place {
                    Some(place) => format!("{name} on {place}"),
                    None => name.to_string(),
                })
            })
            .take(3)
            .collect();
        if !named.is_empty() {
            return Some(format!("Here is what I found: {}.", named.join(", ")));
        }
    }
    let counts = count_phrases(value);
    if !counts.is_empty() {
        return Some(format!("Here is where it stands: {}.", counts.join(", ")));
    }
    None
}

/// One sentence, no markdown, cut where a sentence ends.
fn truncate_spoken(text: &str) -> String {
    let cleaned = text
        .lines()
        .map(|line| {
            line.trim()
                .trim_start_matches(|c: char| matches!(c, '#' | '-' | '*' | '>' | ' '))
        })
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = cleaned.replace("**", "").replace('`', "");
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.chars().count() <= MAX_SPOKEN_CHARS {
        return cleaned;
    }
    let head: String = cleaned.chars().take(MAX_SPOKEN_CHARS).collect();
    match head.rfind(|c: char| matches!(c, '.' | '!' | '?')) {
        Some(at) => head[..=at].to_string(),
        None => format!("{}...", head.trim_end()),
    }
}

/// How many spoken turns the voice log keeps.
pub const VOICE_LOG_MAX: usize = 100;

/// Newest first, capped — the ONE rule `voice-log.json` follows.
///
/// "Review the voice logs" was impossible before this existed: the assistant
/// recorded nothing it heard or answered (bench 2026-11-12: zero `[voice]`
/// lines in ten days of journal), so a bad answer left no trace. A bounded ring
/// is enough to see a pattern and small enough to read.
pub fn voice_log_ring(
    mut entries: Vec<serde_json::Value>,
    entry: serde_json::Value,
) -> Vec<serde_json::Value> {
    entries.insert(0, entry);
    entries.truncate(VOICE_LOG_MAX);
    entries
}

/// One line of that log: what was heard, what it did, and how long it took.
pub fn voice_log_entry(
    heard: &str,
    route: Option<&str>,
    plan: Result<&VoicePlan, &str>,
    elapsed_ms: i64,
) -> serde_json::Value {
    let (ok, tools, reason, error) = match plan {
        Ok(plan) => (
            plan.matched,
            serde_json::Value::Array(
                plan.tool_calls
                    .iter()
                    .map(|call| serde_json::json!({ "tool": call.tool, "args": call.args }))
                    .collect(),
            ),
            plan.reason
                .clone()
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
            serde_json::Value::Null,
        ),
        Err(err) => (
            false,
            serde_json::Value::Array(Vec::new()),
            serde_json::Value::Null,
            serde_json::Value::String(err.to_string()),
        ),
    };
    serde_json::json!({
        "atMs": now_ms(),
        "heard": heard.trim(),
        "route": route.unwrap_or("/"),
        "ok": ok,
        "tools": tools,
        "reason": reason,
        "error": error,
        "ms": elapsed_ms,
    })
}

/// Pull the first balanced `{...}` object out of model output (models still
/// wrap JSON in prose or fences despite `format: "json"`).
fn extract_json_object(raw: &str) -> Option<String> {
    let start = raw.find('{')?;
    let bytes = raw.as_bytes();
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    for i in start..bytes.len() {
        let c = bytes[i] as char;
        if in_string {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(raw[start..=i].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

/// Parse model JSON into metadata. Errors only when there is no JSON object
/// or it is not an object at all.
pub fn parse_ai_meta(raw: &str) -> Result<RecordingAiMeta, String> {
    let json =
        extract_json_object(raw).ok_or_else(|| "model did not return a JSON object".to_string())?;
    let value: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("model returned invalid JSON: {e}"))?;
    if !value.is_object() {
        return Err("model returned JSON that is not an object".into());
    }
    let meta = value_to_meta(&value);
    if meta.is_empty() {
        return Err("model returned no usable metadata".into());
    }
    Ok(meta)
}

/// One catalogue pass over a recording transcript. Long transcripts sampled
/// to a bounded number of chunks, same as the analysis tasks.
pub fn recording_metadata(text: &str, model: Option<&str>) -> Result<RecordingAiMeta, String> {
    if text.trim().is_empty() {
        return Err("no transcript text".into());
    }
    let chunks = chunk_text(text, CHUNK_CHARS);
    let picked = sample_evenly(&chunks, METADATA_CHUNKS);
    let body = picked.join("\n\n[...]\n\n");
    let used = model
        .map(str::to_string)
        .unwrap_or_else(|| model_for("analysis"));
    let raw = chat_with(
        META_SYSTEM,
        &body,
        Some(&used),
        Some("json"),
        &[],
        "analysis",
    )?;
    let mut meta = parse_ai_meta(&raw)?;
    meta.model = Some(used);
    meta.generated_at_ms = Some(now_ms());
    Ok(meta)
}

// ---------------------------------------------------------------------------
// Embeddings (semantic transcript search)
// ---------------------------------------------------------------------------

/// Small embedding models answer `/api/embed` much faster than chat models
/// on this class of machine; override with THEDOREY_OLLAMA_EMBED_MODEL.
pub fn embed_model() -> String {
    // An embedding model is its own contract: never the app's prose choice.
    task_model(
        "embedding",
        env_choice("THEDOREY_OLLAMA_EMBED_MODEL"),
        "nomic-embed-text",
    )
}

fn parse_embeddings(body: &str, expected: usize) -> Result<Vec<Vec<f32>>, String> {
    #[derive(Deserialize)]
    struct Response {
        embeddings: Vec<Vec<f32>>,
    }
    let parsed: Response =
        serde_json::from_str(body).map_err(|e| format!("embedding response not JSON: {e}"))?;
    if parsed.embeddings.len() != expected {
        return Err(format!(
            "embedding count mismatch: asked {expected}, got {}",
            parsed.embeddings.len()
        ));
    }
    if parsed.embeddings.iter().any(|v| v.is_empty()) {
        return Err("embedding model returned an empty vector".into());
    }
    Ok(parsed.embeddings)
}

/// Embed a batch of texts with the configured embedding model. The whole
/// batch goes in one request so a query and its chunks share a model.
pub fn embed(texts: &[String], model: Option<&str>) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let model = model.map(str::to_string).unwrap_or_else(embed_model);
    let body = serde_json::json!({ "model": model, "input": texts });
    if crate::ollama_compat::is_openai(&base_url()) {
        return crate::ollama_compat::embed(texts, &model);
    }
    let resp = client(Duration::from_secs(180))?
        .post(format!("{}/api/embed", base_url()))
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .map_err(|e| format!("ollama unreachable: {e}"))?;
    let status = resp.status();
    let text = resp.text().map_err(|e| format!("ollama read: {e}"))?;
    if status.as_u16() == 404
        && crate::ollama_compat::missing_api_error(&http_error_text_for(
            status.as_u16(),
            &text,
            Some(&model),
        ))
    {
        crate::ollama_compat::remember_kind(&base_url(), crate::ollama_compat::ApiKind::OpenAi);
        return crate::ollama_compat::embed(texts, &model);
    }
    if !status.is_success() {
        let err = http_error_text_for(status.as_u16(), &text, Some(&model));
        if is_model_missing(&err) {
            pull_in_background(&model);
            return Err(format!(
                "embedding model '{model}' is downloading now; semantic search works when the pull finishes"
            ));
        }
        return Err(format!("embedding model '{model}' unavailable: {err}"));
    }
    parse_embeddings(&text, texts.len())
}

/// Cosine similarity in [-1, 1]; 0 for empty or mismatched vectors.
pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let (x, y) = (*x as f64, *y as f64);
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    (dot / (na.sqrt() * nb.sqrt())) as f32
}

// ---------------------------------------------------------------------------
// Vision (thumbnail pick + caption from sampled frames)
// ---------------------------------------------------------------------------

/// A representative frame chosen by the vision model: zero-based index into
/// the frames that were sent, plus a caption written from the grid.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameChoice {
    pub index: usize,
    pub caption: String,
}

const VISION_SYSTEM: &str = "You pick a representative thumbnail for a recorded TV \
program from a few frames sampled across it. Choose the frame that best shows what the \
program is (a presenter, a subject, the setting) rather than an ident card, black frame, \
advert or credits. Describe ONLY what is visible: no guesses about the plot, no invented \
names. Reply with ONE JSON object: {\"index\": <1-based frame number>, \"caption\": \"one \
short sentence\"}.";

/// Parse the choice, falling back to the first digit in the reply when the
/// model ignores the schema. Rejects out-of-range indexes.
fn parse_frame_choice(raw: &str, count: usize) -> Result<FrameChoice, String> {
    if count == 0 {
        return Err("no frames to choose from".into());
    }
    if let Some(json) = extract_json_object(raw) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) {
            let index = ["index", "frame", "choice"]
                .iter()
                .find_map(|k| value.get(*k).and_then(serde_json::Value::as_i64));
            let caption = ["caption", "description", "alt"]
                .iter()
                .find_map(|k| value.get(*k).and_then(serde_json::Value::as_str))
                .and_then(trimmed);
            if let Some(index) = index.filter(|i| *i >= 1 && *i as usize <= count) {
                return Ok(FrameChoice {
                    index: index as usize - 1,
                    caption: caption.map(|c| cap_chars(&c, 200)).unwrap_or_default(),
                });
            }
        }
    }
    let digit = raw
        .chars()
        .filter(char::is_ascii_digit)
        .find_map(|c| c.to_digit(10))
        .map(|d| d as usize);
    if let Some(index) = digit.filter(|i| *i >= 1 && *i <= count) {
        return Ok(FrameChoice {
            index: index - 1,
            caption: cap_chars(raw.trim(), 200),
        });
    }
    Err("model returned no usable frame choice".into())
}

/// Local vision model for thumbnail choice/captions. THEDOREY_OLLAMA_VISION_MODEL
/// lets a box with a different vision model switch without a rebuild.
pub fn vision_model() -> String {
    // Same rule as embeddings: an image model, not the prose default.
    task_model(
        "vision",
        env_choice("THEDOREY_OLLAMA_VISION_MODEL"),
        "bonsai-2",
    )
}

/// Ask the vision model which sampled frame should represent the recording.
/// `frames` are base64 JPEG/PNG payloads in capture order.
pub fn choose_thumbnail_frame(
    frames: &[String],
    model: Option<&str>,
) -> Result<FrameChoice, String> {
    if frames.is_empty() {
        return Err("no frames to choose from".into());
    }
    let model = model.map(str::to_string).unwrap_or_else(vision_model);
    let user = format!(
        "Frames sampled in order from one recording: {} frame(s), numbered 1 to {}. \
Pick the best thumbnail and caption it.",
        frames.len(),
        frames.len()
    );
    let raw = chat_with(
        VISION_SYSTEM,
        &user,
        Some(&model),
        Some("json"),
        frames,
        "vision",
    )?;
    parse_frame_choice(&raw, frames.len())
}

/// One vision turn: the system prompt, the question, and the images (base64)
/// the question is about.
///
/// The car shopper asks the same shape `choose_thumbnail_frame` does — JSON
/// mode, the `vision` task's own model — but with a caller-supplied prompt, so
/// "what does this photo of a used car show" is not smuggled through a
/// thumbnail picker. An empty image list is refused here rather than sent as a
/// text question a vision model would answer from its imagination.
pub fn chat_vision(
    system: &str,
    user: &str,
    images: &[String],
    model: Option<&str>,
) -> Result<String, String> {
    if images.is_empty() {
        return Err("a vision turn needs at least one image".into());
    }
    let model = model.map(str::to_string).unwrap_or_else(vision_model);
    chat_with(system, user, Some(&model), Some("json"), images, "vision")
}

/// Is a vision-capable model installed? Used to fail the UI action with a
/// clear message instead of a 404 from Ollama.
pub fn has_vision_model(model: Option<&str>) -> Result<bool, String> {
    let model = model.map(str::to_string).unwrap_or_else(vision_model);
    let status = status();
    if !status.reachable {
        return Err(status
            .error
            .unwrap_or_else(|| "ollama unreachable".to_string()));
    }
    Ok(model_installed(&status.models, &model))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_load_duration_is_measured_and_zero_is_not() {
        assert_eq!(
            parse_load_duration(r#"{"load_duration":433000000000}"#),
            Some(433_000)
        );
        // A resident model reports 0: that turn paid no load at all.
        assert_eq!(parse_load_duration(r#"{"load_duration":0}"#), None);
        assert_eq!(parse_load_duration(r#"{"message":{"content":"hi"}}"#), None);
        assert_eq!(parse_load_duration("not json"), None);
    }

    #[test]
    fn the_load_record_keeps_one_measurement_per_model() {
        let model = "loadtime-probe:1b";
        note_load_duration(model, r#"{"load_duration":2000000000}"#);
        assert_eq!(last_load(model).map(|row| row.ms), Some(2_000));
        note_load_duration(model, r#"{"load_duration":7000000000}"#);
        assert_eq!(
            load_times().iter().filter(|row| row.model == model).count(),
            1
        );
        assert_eq!(last_load(model).map(|row| row.ms), Some(7_000));
    }

    #[test]
    fn chunking_and_sampling_are_bounded() {
        let text = "word ".repeat(5000);
        let chunks = chunk_text(&text, 1000);
        assert!(chunks.iter().all(|c| c.chars().count() <= 1000));
        assert!(chunks.len() > 20);
        let picked = sample_evenly(&chunks, 12);
        assert_eq!(picked.len(), 12);
        assert_eq!(picked[0], chunks[0]);
        assert_eq!(picked[11], *chunks.last().unwrap());
        assert_eq!(sample_evenly(&[1, 2, 3], 12), vec![1, 2, 3]);
        assert!(summarize_recording("  ", None).is_err());
    }

    #[test]
    fn chapter_hints_parse_clock_numbers_and_prose_wrapping() {
        let hints = parse_chapter_hints(
            r#"Here you go:
```json
{"chapters":[{"start":"00:00","title":"Cold open"},
{"start":"12:34","title":"Interview with Ada Lovelace"},
{"start":"1:02:03","title":"Listener questions"},
{"start":754,"title":"Sponsor read"},
{"start":"n/a","title":"Dropped: no time"},
{"start":"-5","title":"Dropped: negative"},
{"start":"20:00"}]}
```
"#,
        )
        .expect("parse");
        assert_eq!(
            hints,
            vec![
                ChapterHint {
                    start_seconds: 0,
                    title: "Cold open".into(),
                },
                ChapterHint {
                    start_seconds: 754,
                    title: "Interview with Ada Lovelace".into(),
                },
                ChapterHint {
                    start_seconds: 3723,
                    title: "Listener questions".into(),
                },
                ChapterHint {
                    start_seconds: 754,
                    title: "Sponsor read".into(),
                },
            ]
        );

        // A bare array and the `topics` key are both accepted; quoted titles
        // lose their quotes.
        assert_eq!(
            parse_chapter_hints(r#"[{"time":"7:05","topic":"\"Budget vote\""}]"#).unwrap(),
            vec![ChapterHint {
                start_seconds: 425,
                title: "Budget vote".into(),
            }]
        );
        assert_eq!(
            parse_chapter_hints(r#"{"topics":[{"at":"90","name":"Weather"}]}"#).unwrap(),
            vec![ChapterHint {
                start_seconds: 90,
                title: "Weather".into(),
            }]
        );

        // No JSON at all, or JSON without a chapter list, is a reported error
        // (the caller then leaves the timeline empty and backs off).
        assert!(parse_chapter_hints("I could not do that.").is_err());
        assert!(parse_chapter_hints(r#"{"summary":"no chapters here"}"#).is_err());
        assert_eq!(parse_chapter_hints(r#"{"chapters":[]}"#).unwrap(), vec![]);
    }

    #[test]
    fn task_prompts_validate_arguments() {
        assert!(task_prompt("summary", None).is_ok());
        assert!(task_prompt("classify", None).unwrap().contains("news"));
        assert!(task_prompt("translate", Some("Spanish"))
            .unwrap()
            .contains("Spanish"));
        assert!(task_prompt("translate", Some("  ")).is_err());
        assert!(task_prompt("ask", None).is_err());
        assert!(task_prompt("ask", Some("who won?"))
            .unwrap()
            .contains("who won?"));
        assert!(task_prompt("bogus", None).is_err());
        assert!(transcript_task("summary", "  ", None, None).is_err());
    }

    #[test]
    fn url_defaults_and_trims() {
        assert_eq!(normalize_url(None), DEFAULT_URL);
        assert_eq!(normalize_url(Some("  ")), DEFAULT_URL);
        assert_eq!(
            normalize_url(Some("http://10.0.0.5:11434/")),
            "http://10.0.0.5:11434"
        );
    }

    /// About's host field accepts what people actually paste: a bare
    /// `host:port`, a trailing slash, or the `/api` path copied from a curl
    /// example. Every one of those must resolve to the same base URL, or the
    /// first AI call after saving 404s on `/api/api/tags`.
    #[test]
    fn a_pasted_ollama_host_normalizes_to_a_base_url() {
        assert_eq!(
            validate_base_url("192.0.2.20:11434").unwrap(),
            "http://192.0.2.20:11434"
        );
        assert_eq!(
            validate_base_url("  http://gpu-box:11434/  ").unwrap(),
            "http://gpu-box:11434"
        );
        assert_eq!(
            validate_base_url("http://192.0.2.20:11434/api").unwrap(),
            "http://192.0.2.20:11434"
        );
        // A reverse-proxy path prefix is a real deployment shape: keep it.
        assert_eq!(
            validate_base_url("https://llm.example.com/ollama").unwrap(),
            "https://llm.example.com/ollama"
        );
        assert!(validate_base_url("").is_err());
        assert!(validate_base_url("ftp://gpu-box:11434").is_err());
        assert!(validate_base_url("http://").is_err());
        assert!(validate_base_url("http://gpu-box:11434/?x=1").is_err());
    }

    #[test]
    fn the_about_host_wins_over_the_env_var_and_the_default() {
        assert_eq!(
            resolve_base_url(
                Some("http://gpu-box:11434".into()),
                Some("http://env:1".into())
            ),
            "http://gpu-box:11434"
        );
        assert_eq!(
            resolve_base_url(None, Some("http://env:1".into())),
            "http://env:1"
        );
        assert_eq!(resolve_base_url(None, None), DEFAULT_URL);
    }

    #[test]
    fn chat_requests_pin_a_bounded_context_window() {
        // A machine-wide OLLAMA_CONTEXT_LENGTH (256000 on the bench) makes
        // Ollama size the KV cache from the model's advertised 262144 tokens;
        // the allocation fails and /api/chat answers 500. Every chat request
        // must therefore carry an explicit, small num_ctx.
        let body = chat_request_body("sys", "user", "m", None, &[]);
        assert_eq!(body["options"]["num_ctx"], serde_json::json!(num_ctx()));
        assert!(num_ctx() <= 32_768, "context window must stay bounded");
        assert!(body["options"].get("temperature").is_none());

        // Deterministic JSON mode keeps temperature 0 AND the bounded window
        // (the old code replaced the whole options object).
        let json = chat_request_body("sys", "user", "m", Some("json"), &[]);
        assert_eq!(json["options"]["num_ctx"], serde_json::json!(num_ctx()));
        assert_eq!(json["options"]["temperature"], serde_json::json!(0));
        assert_eq!(json["format"], serde_json::json!("json"));

        // Images ride the user message, and the window is still pinned.
        let vision = chat_request_body("sys", "user", "m", Some("json"), &["AAA".into()]);
        assert_eq!(vision["messages"][1]["images"][0], "AAA");
        assert_eq!(vision["options"]["num_ctx"], serde_json::json!(num_ctx()));
    }

    #[test]
    fn server_errors_surface_the_ollama_message() {
        // The bench's 500 body, verbatim shape.
        let body = r#"{"error":"llama-server reported out-of-memory during startup: failed to allocate buffer"}"#;
        let text = http_error_text_for(500, body, None);
        assert_eq!(
            text,
            "ollama error: HTTP 500: llama-server reported out-of-memory during startup: failed to allocate buffer"
        );
        assert_eq!(http_error_text_for(404, "", None), "ollama error: HTTP 404");
        assert!(http_error_text_for(500, "plain text", None).ends_with("plain text"));
        // Long bodies stay bounded.
        let huge = "x".repeat(5_000);
        assert!(http_error_text_for(500, &huge, None).chars().count() < 500);
    }

    #[test]
    fn flash_attention_crash_is_explained_not_quoted() {
        // The bench's 500 body, verbatim (Ollama 0.40.6, RTX 5050, sm_120).
        let body = r#"{"error":"llama-server process has terminated: exit status 0xc0000409: The system detected an overrun of a stack-based buffer in this application. This overrun could potentially allow a malicious user to gain control of this application.: CUDA error: shared object initialization failed"}"#;
        let text = http_error_text_for(500, body, Some("qwen3.5"));
        assert!(text.contains("'qwen3.5'"), "names the model: {text}");
        assert!(
            text.contains("OLLAMA_FLASH_ATTENTION=0"),
            "names the fix: {text}"
        );
        assert!(
            !text.contains("stack-based buffer"),
            "drops the NTSTATUS noise"
        );
        assert!(text.chars().count() < 500);
        // The retry gate keys off the same signature, and only that one.
        assert!(is_llama_server_crash(&text));
        assert!(is_llama_server_crash(
            "CUDA error: shared object initialization failed"
        ));
        assert!(!is_llama_server_crash(
            "llama-server reported out-of-memory during startup: failed to allocate buffer"
        ));
        assert!(!is_llama_server_crash("model 'nope' not found"));
    }

    /// Ollama 0.40.7 whose install lost `lib/ollama/llama-server.exe`: the
    /// server answers `/api/version` and lists models, but every load 500s with
    /// five candidate paths and a cmake line meant for Ollama developers (bench
    /// 2026-10-21). The UI gets the reinstall instruction instead.
    #[test]
    fn missing_runner_binary_is_explained_not_quoted() {
        let body = r#"{"error":"error starting llama-server: llama-server binary not found (checked: C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\lib\\ollama\\llama-server.exe, C:\\Users\\user\\AppData\\Local\\Programs\\lib\\ollama\\llama-server.exe, C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\build\\lib\\ollama\\llama-server.exe, C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\dist\\windows-amd64\\lib\\ollama\\llama-server.exe, C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\dist\\windows_amd64\\lib\\ollama\\llama-server.exe). Run 'cmake -S llama/server --preset cpu && cmake --build --preset cpu' first "}"#;
        let text = http_error_text_for(500, body, Some("qwen3.5"));
        assert!(text.starts_with("ollama error: HTTP 500:"), "{text}");
        assert!(text.contains("Reinstall or update Ollama"), "{text}");
        assert!(!text.contains("cmake"), "drops the dev-build hint: {text}");
        assert!(!text.contains("AppData"), "drops the path wall: {text}");
        assert!(text.chars().count() < 500);
        // A retry cannot conjure a missing file, so this must not look like the
        // flash-attention crash (whose retry gate keys off this same helper).
        assert!(!is_llama_server_crash(&text));
    }

    /// The About drawer's crash list: Ollama's own `Load failed` lines, model
    /// names resolved through the manifests, newest first, crash vs OOM told
    /// apart. Excerpts are the bench log verbatim.
    #[test]
    fn crash_log_parses_ollama_load_failures() {
        let log = concat!(
            r#"time=2026-10-20T07:59:26.604-07:00 level=INFO source=sched.go:692 msg="Load failed" model=C:\Users\derek\.ollama\models\blobs\sha256-af63361d2ac3ba2cb454f440842e345b926a50fe89cbdbe6a55160f32fc28e93 error="llama-server reported out-of-memory during startup: failed to allocate buffer of size 6442450944\nggml_backend_buft_alloc_buffer_n_default: failed to allocate CPU buffer""#,
            "\n",
            r#"time=2026-10-20T18:57:05.949-07:00 level=INFO source=sched.go:692 msg="Load failed" model=C:\Users\derek\.ollama\models\blobs\sha256-dec52a44569a2a25341c4e4d3fee25846eed4f6f0b936278e3a3c900bb99d37c error="llama-server process has terminated: exit status 0xc0000409: CUDA error: shared object initialization failed""#,
            "\n",
            // Not a failure: the launch line mentions --model too.
            r#"time=2026-10-20T19:00:55.231-07:00 level=INFO source=llama_server.go:457 msg="starting llama-server" cmd="llama-server.exe --model C:\m\sha256-dec52a""#,
            "\n",
            // The runner never launched at all: a DIFFERENT sched.go line, and
            // the model is the requested tag rather than a blob path.
            r#"time=2026-10-21T07:00:56.106-07:00 level=INFO source=sched.go:636 msg="failed to create server" model=qwen3.5 error="error starting llama-server: llama-server binary not found (checked: C:\Users\derek\AppData\Local\Programs\Ollama\lib\ollama\llama-server.exe). Run 'cmake -S llama/server --preset cpu && cmake --build --preset cpu' first ""#,
            "\n",
        );
        let mut names = BTreeMap::new();
        names.insert(
            "dec52a44569a2a25341c4e4d3fee25846eed4f6f0b936278e3a3c900bb99d37c".to_string(),
            "qwen3.5:latest".to_string(),
        );
        names.insert(
            "af63361d2ac3ba2cb454f440842e345b926a50fe89cbdbe6a55160f32fc28e93".to_string(),
            "ornith:latest".to_string(),
        );

        let crashes = parse_crash_log(log, &names, MAX_CRASHES);
        assert_eq!(crashes.len(), 3, "only failure lines: {crashes:?}");

        // Newest first: the missing runner, labelled by the requested tag and
        // explained instead of quoting five search paths.
        assert_eq!(crashes[0].model, "qwen3.5");
        assert_eq!(crashes[0].at, "2026-10-21 07:00:56");
        assert!(!crashes[0].flash_attention);
        assert!(
            crashes[0].reason.contains("reinstall Ollama"),
            "{}",
            crashes[0].reason
        );
        assert!(
            !crashes[0].reason.contains("cmake"),
            "{}",
            crashes[0].reason
        );

        // Then the flash-attention crash, with the resolved name.
        assert_eq!(crashes[1].model, "qwen3.5:latest");
        assert_eq!(crashes[1].at, "2026-10-20 18:57:05");
        assert!(crashes[1].flash_attention);
        assert!(crashes[1].reason.contains("flash-attention"));
        assert!(
            !crashes[1].reason.contains("stack-based"),
            "no NTSTATUS noise"
        );

        // An OOM keeps its own message and is NOT tagged as the FA crash.
        assert_eq!(crashes[2].model, "ornith:latest");
        assert!(!crashes[2].flash_attention);
        assert!(crashes[2].reason.contains("out-of-memory"));
        assert!(
            !crashes[2].reason.contains("\\n"),
            "escaped newlines flattened"
        );

        // Capped, newest kept.
        let capped = parse_crash_log(log, &names, 1);
        assert_eq!(capped.len(), 1);
        assert_eq!(capped[0].model, "qwen3.5");
        // An uninstalled model falls back to its blob id.
        let unknown = parse_crash_log(log, &BTreeMap::new(), MAX_CRASHES);
        assert_eq!(unknown[1].model, "blob dec52a44569a");
    }

    #[test]
    fn manifest_paths_become_model_names() {
        let root = Path::new("/home/u/.ollama/models/manifests");
        assert_eq!(
            manifest_label(
                root,
                &root.join("registry.ollama.ai/library/qwen3.5/latest")
            ),
            "qwen3.5:latest"
        );
        assert_eq!(
            manifest_label(root, &root.join("example.com/acme/clef/v2")),
            "clef:v2"
        );
    }

    /// `THEDOREY_OLLAMA_URL` is process-global: the stub tests must not rewrite
    /// each other's endpoint while a request is in flight.
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        model_state_lock()
    }

    /// Read a request until its declared body has arrived, so answering cannot
    /// race the client's own write. A single 8 KB read is enough for a probe
    /// and not for a vision turn (base64 frames): the stub replied and closed
    /// while the body was still on the wire, and reqwest reported
    /// `error sending request for url (…/api/chat)` — which reads as a broken
    /// retry but is this stub under parallel test load (bench 2026-11-06).
    fn read_http_request(sock: &mut std::net::TcpStream) {
        use std::io::Read;
        let _ = sock.set_read_timeout(Some(std::time::Duration::from_secs(10)));
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            let Ok(n) = sock.read(&mut chunk) else { return };
            if n == 0 {
                return;
            }
            buf.extend_from_slice(&chunk[..n]);
            let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                continue;
            };
            let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
            let len = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if buf.len() >= end + 4 + len {
                return;
            }
            // A stub, not a server: a body this large is a bad test, not a
            // request worth waiting for.
            if buf.len() > 64 * 1024 * 1024 {
                return;
            }
        }
    }

    /// A stub Ollama that answers the Blackwell flash-attention crash on the
    /// FIRST request and `second` on every later one, so the retry can be
    /// proved without a GPU crashing on cue. Returns (base url, hits, stop,
    /// thread): the loop keeps answering until `stop` is set, because the FULL
    /// suite shares global caches and the turn gate, so a path can legitimately
    /// make one more request than a two-answer script allowed — and the stub
    /// then closed, which surfaced as "Connection refused" on a test that
    /// passes alone (bench 2026-11-23). `stop` + a non-blocking accept is what
    /// lets the test join immediately instead of waiting out a deadline.
    fn crash_then_ok_stub(
        second: &'static str,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::sync::Arc<std::sync::atomic::AtomicBool>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::Write;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&hits);
        let done = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                let Ok((mut sock, _)) = listener.accept() else {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    continue;
                };
                let _ = sock.set_nonblocking(false);
                read_http_request(&mut sock);
                let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
                let (status, body) = if n == 1 {
                    (
                        "500 Internal Server Error",
                        r#"{"error":"llama-server process has terminated: exit status 0xc0000409: The system detected an overrun of a stack-based buffer in this application.: CUDA error: shared object initialization failed"}"#,
                    )
                } else {
                    ("200 OK", second)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}"), hits, stop, handle)
    }

    /// The crash costs one failed load; the retry runs on a fresh llama-server
    /// and succeeds.
    #[test]
    fn a_crashed_load_is_retried_once_without_the_user_asking() {
        use std::sync::atomic::Ordering;
        let _guard = env_lock();
        let (url, hits, stop, stub) =
            crash_then_ok_stub(r#"{"message":{"role":"assistant","content":"hi"}}"#);

        std::env::set_var("THEDOREY_OLLAMA_URL", &url);
        let out = chat("sys", "user", Some("stub-model"));
        std::env::remove_var("THEDOREY_OLLAMA_URL");
        stop.store(true, Ordering::SeqCst);
        stub.join().unwrap();

        assert!(
            hits.load(Ordering::SeqCst) >= 2,
            "the crash is retried, and the retry answers"
        );
        assert_eq!(out.unwrap(), "hi", "the retry answers instead of failing");
    }

    /// Background work (recordings, podcasts, thumbnails) gets a budget a slow
    /// box can actually use, since nobody is waiting on it; interactive turns
    /// keep the short one so a dead or crawling model is reported while the
    /// user is still looking at the screen.
    /// A voice turn is capped well below the interactive ceiling, and the box
    /// can move it: a spoken plan that takes three minutes belongs to nobody.
    #[test]
    fn a_voice_turn_gets_its_own_shorter_budget() {
        let _guard = env_lock();
        std::env::remove_var("THEDOREY_VOICE_TIMEOUT_SECS");
        assert_eq!(task_timeout_for("voice", Leash::None), Duration::from_secs(60));
        assert!(task_timeout_for("voice", Leash::None) < task_timeout("tools"));
        std::env::set_var("THEDOREY_VOICE_TIMEOUT_SECS", "25");
        assert_eq!(task_timeout_for("voice", Leash::None), Duration::from_secs(25));
        std::env::remove_var("THEDOREY_VOICE_TIMEOUT_SECS");
    }

    #[test]
    fn background_work_gets_a_longer_timeout_than_interactive_work() {
        let _guard = env_lock();
        std::env::remove_var("THEDOREY_OLLAMA_TIMEOUT_SECS");
        std::env::remove_var("THEDOREY_OLLAMA_BACKGROUND_TIMEOUT_SECS");

        // `Leash::None` on purpose: `current_leash` shortens a background
        // budget to 120 s while somebody used the model in the last two
        // minutes, and the test process is full of turns — so a raw
        // `task_timeout` here answered 120 s under a parallel run and read as
        // the env var being ignored. The leash's own arithmetic is pinned by
        // `a_contended_box_fails_fast_instead_of_waiting_out_the_budget`.
        assert_eq!(task_timeout_for("analysis", Leash::None), Duration::from_secs(900));
        assert_eq!(task_timeout_for("chapters", Leash::None), Duration::from_secs(900));
        assert_eq!(task_timeout_for("vision", Leash::None), Duration::from_secs(900));
        assert_eq!(task_timeout("live"), Duration::from_secs(180));
        assert_eq!(task_timeout("tools"), Duration::from_secs(180));

        // A very slow box can widen either budget on its own.
        std::env::set_var("THEDOREY_OLLAMA_BACKGROUND_TIMEOUT_SECS", "1200");
        assert_eq!(task_timeout_for("analysis", Leash::None), Duration::from_secs(1200));
        std::env::set_var("THEDOREY_OLLAMA_TIMEOUT_SECS", "30");
        assert_eq!(task_timeout("live"), Duration::from_secs(30));
        std::env::remove_var("THEDOREY_OLLAMA_BACKGROUND_TIMEOUT_SECS");
        std::env::remove_var("THEDOREY_OLLAMA_TIMEOUT_SECS");
    }

    /// A stub host that answers `script` in order, one request each. After ten
    /// seconds without the next request it gives up and reports, so a
    /// mispredicted count fails the test instead of hanging the suite.
    fn scripted_stub(
        script: Vec<(&'static str, &'static str)>,
    ) -> (String, std::thread::JoinHandle<usize>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            // The deadline exists only so a mispredicted script fails the test
            // instead of hanging the suite. It used to be 10 s, and the FULL
            // suite queues a turn behind other model tests (`TURN_GATE`) for
            // longer than that: the stub then exited, the real request hit a
            // closed port, and two tests failed as "Connection refused" while
            // passing alone (bench 2026-11-23).
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
            let mut hits = 0usize;
            for (status, body) in script {
                loop {
                    match listener.accept() {
                        Ok((mut sock, _)) => {
                            // Windows inherits the listener's non-blocking mode.
                            let _ = sock.set_nonblocking(false);
                            read_http_request(&mut sock);
                            let resp = format!(
                                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = sock.write_all(resp.as_bytes());
                            hits += 1;
                            break;
                        }
                        Err(_) if std::time::Instant::now() < deadline => {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                        Err(_) => return hits,
                    }
                }
            }
            hits
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    /// A gateway in front of Ollama is not a model failure: it costs ONE local
    /// request, and the configured fallback host answers instead. This is the
    /// leg that used to sit on the whole budget for a machine that was simply
    /// asleep (bench 2026-11-04).
    #[test]
    fn a_gateway_503_falls_back_to_the_second_host() {
        let _guard = env_lock();
        let (dead, dead_hits) = scripted_stub(vec![(
            "503 Service Unavailable",
            r#"{"error":"model is loading"}"#,
        )]);
        let (live, live_hits) = scripted_stub(vec![(
            "200 OK",
            r#"{"message":{"role":"assistant","content":"from the fallback"}}"#,
        )]);

        std::env::set_var("THEDOREY_OLLAMA_URL", &dead);
        set_fallback_url(Some(&live)).unwrap();
        let out = chat("sys", "user", Some("stub-model"));
        std::env::remove_var("THEDOREY_OLLAMA_URL");
        set_fallback_url(None).unwrap();

        assert_eq!(dead_hits.join().unwrap(), 1, "the dead primary is tried once");
        assert_eq!(live_hits.join().unwrap(), 1, "and the fallback answers");
        assert_eq!(out.unwrap(), "from the fallback");
    }

    /// A contended box must not sit on the whole background budget behind
    /// another device's turn: it fails fast and retries next pass.
    #[test]
    fn a_contended_box_fails_fast_instead_of_waiting_out_the_budget() {
        let _guard = env_lock();
        std::env::remove_var("THEDOREY_OLLAMA_BACKGROUND_TIMEOUT_SECS");
        assert_eq!(task_timeout_with("analysis", false), Duration::from_secs(900));
        assert_eq!(task_timeout_with("analysis", true), CONTENDED_BUDGET);
        // Interactive work is already shorter than the contended budget, so a
        // busy GPU must not change it.
        assert_eq!(
            task_timeout_with("live", true),
            task_timeout_with("live", false)
        );
    }

    /// The vision/thumbnail path is where the crash actually bit (thumbnails
    /// are the only routine image-bearing chat): a crashed load there must
    /// still return a usable frame choice, not an error wall.
    #[test]
    fn a_crashed_vision_load_still_returns_a_frame_choice() {
        use std::sync::atomic::Ordering;
        let _guard = env_lock();
        // A sibling test may have left a person's turn behind; this test is
        // about the crash retry, not about yielding, so start from an idle box.
        reset_interactive();
        let (url, hits, stop, stub) = crash_then_ok_stub(
            r#"{"message":{"role":"assistant","content":"{\"index\":2,\"caption\":\"A presenter at a desk.\"}"}}"#,
        );

        std::env::set_var("THEDOREY_OLLAMA_URL", &url);
        let choice = choose_thumbnail_frame(&["AAA".into(), "BBB".into()], Some("stub-vision"));
        std::env::remove_var("THEDOREY_OLLAMA_URL");
        stop.store(true, Ordering::SeqCst);
        stub.join().unwrap();

        assert!(
            hits.load(Ordering::SeqCst) >= 2,
            "the image turn is retried too"
        );
        let choice = choice.expect("the retry must return a frame choice");
        assert_eq!(choice.index, 1, "frame 2 becomes index 1");
        assert!(
            choice.caption.contains("desk"),
            "caption: {:?}",
            choice.caption
        );
    }

    /// A slow answer is a TIMEOUT, not "Ollama unreachable": that distinction
    /// is what lets the caller fall back to a smaller model instead of
    /// reporting the service down.
    #[test]
    fn a_slow_answer_is_classified_as_a_timeout() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let _ = sock.read(&mut buf);
            // Answer, but not inside the 1 s timeout the test sets.
            std::thread::sleep(Duration::from_millis(1500));
            let body = r#"{"message":{"role":"assistant","content":"late"}}"#;
            let _ = sock.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        });

        let _guard = env_lock();
        std::env::set_var("THEDOREY_OLLAMA_URL", format!("http://127.0.0.1:{port}"));
        std::env::set_var("THEDOREY_OLLAMA_TIMEOUT_SECS", "1");
        let body = chat_request_body("sys", "user", "slow-model", None, &[]);
        let out = post_chat_once(&body, "slow-model", chat_timeout());
        std::env::remove_var("THEDOREY_OLLAMA_TIMEOUT_SECS");
        std::env::remove_var("THEDOREY_OLLAMA_URL");
        let _ = server.join();

        let err = out.expect_err("the 1 s timeout must not wait for the 1.5 s answer");
        assert!(is_timeout_error(&err), "want a timeout, got: {err}");
        assert!(
            !err.contains("unreachable"),
            "a slow box is not an unreachable one: {err}"
        );
    }

    /// The mark is what moves a job off a too-slow model: `model_can_task`
    /// alone keeps choosing it, because it is installed and fits in RAM.
    #[test]
    fn a_timed_out_model_stops_serving_its_task() {
        let _guard = env_lock();
        std::env::set_var("THEDOREY_OLLAMA_URL", "http://127.0.0.1:9");
        clear_too_slow("big-model");
        assert!(serves("analysis", "big-model"));

        mark_too_slow("big-model:latest");
        assert!(is_too_slow("big-model"), "the tag form marks the bare name");
        assert!(
            !serves("analysis", "big-model"),
            "a model that just timed out must not be routed to again"
        );

        clear_too_slow("big-model");
        std::env::remove_var("THEDOREY_OLLAMA_URL");
        assert!(!is_too_slow("big-model"));
    }

    #[test]
    fn a_timeout_names_the_fit_pick_instead_of_blaming_ollama() {
        let budget = Duration::from_secs(900);
        let with_pick = timeout_message("llama3.1:8b", "analysis", Some("qwen3:4b"), budget);
        assert!(with_pick.contains("llama3.1:8b"), "{with_pick}");
        assert!(with_pick.contains("qwen3:4b"), "the message names the pick");
        assert!(!with_pick.contains("unreachable"), "{with_pick}");

        let without = timeout_message("llama3.1:8b", "analysis", None, budget);
        assert!(
            without.contains("About"),
            "with no pick, point at the picker: {without}"
        );
    }

    /// The About choice wins over the deployment env var, and clearing it
    /// restores the env/default chain every task already followed.
    #[test]
    fn the_about_choice_beats_the_env_var_and_can_be_cleared() {
        let _guard = env_lock();
        std::env::set_var("THEDOREY_OLLAMA_MODEL", "env-model");
        set_preferred_model(Some("  picked-model  "));
        assert_eq!(preferred_model().as_deref(), Some("picked-model"));
        assert_eq!(default_model(), "picked-model");
        set_preferred_model(Some("   "));
        assert_eq!(preferred_model(), None, "blank clears the choice");
        assert_eq!(default_model(), "env-model");
        std::env::remove_var("THEDOREY_OLLAMA_MODEL");
    }

    /// Per-task routing: the explicit choice is honoured wherever it can do
    /// the job, a task that needs a different capability gets its specialist
    /// pick, and nothing usable falls back to the choice and then the default.
    #[test]
    fn task_routing_prefers_the_choice_then_the_specialist_pick() {
        assert_eq!(
            resolve_task_model(
                None,
                false,
                Some("qwen3.5".into()),
                true,
                Some("llama3.3:70b".into()),
                DEFAULT_MODEL
            ),
            ("qwen3.5".to_string(), "choice"),
            "a choice that can serve the task is not overridden for quality"
        );
        assert_eq!(
            resolve_task_model(
                None,
                false,
                Some("qwen3.5".into()),
                false,
                Some("nomic-embed-text".into()),
                DEFAULT_MODEL
            ),
            ("nomic-embed-text".to_string(), "fit"),
            "a prose model is not asked to embed"
        );
        assert_eq!(
            resolve_task_model(
                None,
                false,
                Some("qwen3.5".into()),
                false,
                None,
                DEFAULT_MODEL
            ),
            ("qwen3.5".to_string(), "choice"),
            "Ollama could not be asked: keep the explicit choice"
        );
        assert_eq!(
            resolve_task_model(None, false, None, false, None, DEFAULT_MODEL),
            (DEFAULT_MODEL.to_string(), "default")
        );
    }

    /// A per-task pin is narrower than the app-wide choice, so it wins — but a
    /// pin that cannot do that job falls through instead of breaking it.
    #[test]
    fn a_task_pin_beats_the_app_wide_choice_and_yields_when_it_cannot_serve() {
        assert_eq!(
            resolve_task_model(
                Some("llama3.3:70b".into()),
                true,
                Some("qwen2.5-coder-8k".into()),
                true,
                Some("mistral".into()),
                DEFAULT_MODEL
            ),
            ("llama3.3:70b".to_string(), "task"),
            "summaries pinned to the big model keep it whatever the app-wide choice is"
        );
        assert_eq!(
            resolve_task_model(
                Some("nomic-embed-text".into()),
                false,
                Some("qwen2.5-coder-8k".into()),
                true,
                Some("mistral".into()),
                DEFAULT_MODEL
            ),
            ("qwen2.5-coder-8k".to_string(), "choice"),
            "an embedding model pinned for prose is ignored, not used anyway"
        );
        // Pins round-trip in the process-global slot and a blank clears one.
        set_task_pin("analysis", Some("bonsai-2"));
        assert_eq!(task_pin("analysis").as_deref(), Some("bonsai-2"));
        set_task_pin("analysis", Some("   "));
        assert_eq!(task_pin("analysis"), None, "blank clears the pin");
    }

    /// A model the user picked but never pulled is a download, not a defect:
    /// that is the one failure a registry pull can fix, so it must be told
    /// apart from the crash and missing-runner signatures.
    #[test]
    fn an_unpulled_model_is_recognised_so_it_can_be_downloaded() {
        assert!(is_model_missing(
            "ollama error: HTTP 404: model 'qwen3:8b' not found, try pulling it first"
        ));
        assert!(!is_model_missing(
            "llama-server process has terminated: exit status 0xc0000409"
        ));
        assert!(!is_model_missing(
            "error starting llama-server: llama-server binary not found"
        ));
    }

    #[test]
    fn model_matching_handles_latest_tag() {
        let models = vec!["qwen3.5:latest".to_string(), "llama3:8b".to_string()];
        assert!(model_installed(&models, "qwen3.5"));
        assert!(model_installed(&models, "llama3:8b"));
        assert!(!model_installed(&models, "llama3"));
        assert!(!model_installed(&models, "qwen3.5:7b"));
    }

    #[test]
    fn parses_tags_and_chat_bodies() {
        let tags = r#"{"models":[{"name":"a:latest"},{"name":"b"}]}"#;
        assert_eq!(parse_model_names(tags), vec!["a:latest", "b"]);
        assert!(parse_model_names("nope").is_empty());
        let ok = r#"{"message":{"role":"assistant","content":" hi \n"}}"#;
        assert_eq!(parse_chat_content(ok).unwrap(), "hi");
        assert!(parse_chat_content(r#"{"message":{"content":""}}"#).is_err());
    }

    #[test]
    fn tail_respects_char_boundaries() {
        assert_eq!(tail_chars("héllo wörld", 5), "wörld");
        assert_eq!(tail_chars("abc", 10), "abc");
    }

    /// Every post-recording task has all three prompts (single chunk, map,
    /// reduce), and an unknown task fails before touching the transcript.
    #[test]
    fn recording_tasks_validate_and_frame_the_job() {
        assert!(single_recording_system("analysis")
            .unwrap()
            .contains("Notable moments"));
        assert!(single_recording_system("keypoints")
            .unwrap()
            .contains("'- '"));
        assert!(single_recording_system("ads")
            .unwrap()
            .contains("none detected"));
        for kind in RECORDING_TASKS {
            assert!(part_recording_system(kind).is_ok(), "{kind} map prompt");
            assert!(final_recording_system(kind).is_ok(), "{kind} reduce prompt");
        }
        assert!(single_recording_system("bogus").is_err());
        assert!(recording_task("bogus", "some words", None).is_err());
        assert!(recording_task("analysis", "   ", None).is_err());
        // Recordings are finished audio — the live-strip framing must not
        // leak in (it was written for the now-playing tasks).
        assert!(!RECORDING_PREAMBLE.contains("live radio"));
    }

    /// The diagnosis prompt carries exactly the evidence the UI passed —
    /// and refuses to run when that evidence is empty, because a model with
    /// no log invents a cause.
    #[test]
    fn diagnosis_builds_evidence_or_refuses() {
        let input = DiagnoseInput {
            kind: Some("radio".into()),
            title: Some("BIG 94.5".into()),
            channel: Some("94.5 FM".into()),
            file_path: Some("/rec/a.mp4".into()),
            size_bytes: Some(0),
            duration_seconds: Some(12),
            error: Some("ffmpeg exited with code 1".into()),
            file_missing: None,
        };
        let log = "line one\nline two: No space left on device";
        let prompt = diagnose_user_prompt(&input, Some(log), Some("a.err.log")).expect("prompt");
        assert!(prompt.contains("Kind: radio"));
        assert!(prompt.contains("BIG 94.5"));
        assert!(prompt.contains("94.5 FM"));
        assert!(prompt.contains("/rec/a.mp4"));
        assert!(prompt.contains("empty capture"));
        assert!(prompt.contains("Recorded duration: 12 s"));
        assert!(prompt.contains("ffmpeg exited with code 1"));
        assert!(prompt.contains("No space left on device"));
        assert!(prompt.contains("a.err.log"));
        assert!(DIAGNOSE_SYSTEM.contains("never invent"));

        // No context at all → refuse; a log alone is enough; blank is not.
        assert!(diagnose_user_prompt(&DiagnoseInput::default(), None, None).is_none());
        assert!(diagnose_capture(&DiagnoseInput::default(), None, None, None).is_err());
        assert!(diagnose_capture(&DiagnoseInput::default(), Some("   "), None, None).is_err());
        assert!(diagnose_user_prompt(&DiagnoseInput::default(), Some("boom"), None).is_some());

        // A deleted capture is named as such, not as a zero-byte file.
        let missing = DiagnoseInput {
            file_path: Some("/rec/gone.mp4".into()),
            file_missing: Some(true),
            ..Default::default()
        };
        let prompt = diagnose_user_prompt(&missing, None, None).unwrap();
        assert!(prompt.contains("MISSING from disk"), "{prompt}");

        // A huge log is tail-trimmed, not shipped whole.
        let huge = "x".repeat(DIAGNOSE_MAX_LOG_CHARS * 3);
        let prompt = diagnose_user_prompt(&DiagnoseInput::default(), Some(&huge), None).unwrap();
        assert!(
            prompt.chars().filter(|c| *c == 'x').count() <= DIAGNOSE_MAX_LOG_CHARS,
            "log tail must be capped"
        );
    }

    #[test]
    fn tool_turns_parse_calls_arguments_and_content() {
        let body = serde_json::json!({
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    { "type": "function", "function": {
                        "index": 0, "name": "epg__lookup", "arguments": { "q": "news" }
                    }},
                    // Some models send arguments as a JSON string.
                    { "type": "function", "function": {
                        "name": "echo", "arguments": "{\"text\":\"hi\"}"
                    }}
                ]
            }
        })
        .to_string();
        let turn = parse_tool_turn(&body).unwrap();
        assert_eq!(turn.tool_calls.len(), 2);
        assert_eq!(turn.tool_calls[0].function.name, "epg__lookup");
        assert_eq!(
            turn.tool_calls[0].function.arguments.as_ref().unwrap()["q"],
            "news"
        );
        assert_eq!(
            turn.tool_calls[1].function.arguments.as_ref().unwrap()["text"],
            "hi"
        );
        assert_eq!(turn.raw_message["role"], "assistant");

        let turn =
            parse_tool_turn(r#"{"message":{"role":"assistant","content":"  hello  "}}"#).unwrap();
        assert_eq!(turn.content, "hello");
        assert!(turn.tool_calls.is_empty());

        assert!(parse_tool_turn(r#"{}"#).is_err());
        assert!(parse_tool_turn(r#"{"message":{"content":""}}"#).is_err());
        assert!(chat_with_tools(&[], None, None).is_err());
    }

    #[test]
    fn tool_payload_is_flat_objects_not_a_nested_array() {
        let tools = voice_tools();
        let rows: Vec<serde_json::Value> = tools.as_array().cloned().unwrap_or_default();
        assert!(
            rows.len() >= 6,
            "expected the voice tool set, got {}",
            rows.len()
        );
        let payload = tools_payload(&rows).expect("payload");
        let sent = payload.as_array().expect("array of tools");
        assert_eq!(sent.len(), rows.len());
        for tool in sent {
            assert!(
                tool.get("function").and_then(|f| f.get("name")).is_some(),
                "not a tool object: {tool}"
            );
        }
        // The shape that made every local voice request fail with HTTP 400:
        // the whole array wrapped in a one-element slice.
        let nested = tools_payload(&[tools]).expect("payload");
        assert_ne!(nested, payload);
        assert!(tools_payload(&[]).is_none());
    }

    /// Voice plans: known tools only, object args, one action, prose-only
    /// replies become an `answer`. The executor must never see a fabricated
    /// tool name or a stringly-typed argument bag.
    #[test]
    fn a_tool_document_is_spoken_as_the_one_sentence_it_holds() {
        // Bench 2026-11-12: this answer used to be read out as raw JSON.
        let epg = r#"{ "airings": [ { "title": "Jamie Oliver's Money-Saving Meals", "channel": "Tastemade" }, { "title": "Glory Kickboxing", "channel": "Glory Kickboxing" }, { "title": "The Rifleman", "channel": "The Rifleman" }, { "title": "Fourth", "channel": "X" } ] }"#;
        assert_eq!(
            spoken_answer(epg),
            "Here is what I found: Jamie Oliver's Money-Saving Meals on Tastemade, Glory Kickboxing on Glory Kickboxing, The Rifleman on The Rifleman."
        );

        let counts =
            r#"{ "countsByStatus": { "recording": 5, "scheduled": 62, "missed": 0, "failed": 198 } }"#;
        assert_eq!(
            spoken_answer(counts),
            "Here is where it stands: 5 recording, 62 scheduled, 198 failed."
        );

        // A tool call written out as text is not an answer.
        assert_eq!(
            spoken_answer(r#"{"name":"thedorey__iptv_now","parameters":{}}"#),
            "I could not check that just now."
        );

        // Nothing speakable in it: say so instead of reading the document.
        assert_eq!(
            spoken_answer(r#"{ "stderr": "no", "path": "/x" }"#),
            "I have the answer on screen - it is too long to read out."
        );
    }

    #[test]
    fn a_prose_answer_is_one_sentence_and_one_line() {
        assert_eq!(
            spoken_answer("Sure, playing jazz now."),
            "Sure, playing jazz now."
        );
        // Markdown and line breaks are not spoken.
        assert_eq!(
            spoken_answer("- **Playing** jazz\n- second point"),
            "Playing jazz second point"
        );
        let long = "word ".repeat(200);
        let cut = spoken_answer(&long);
        assert!(cut.chars().count() <= MAX_SPOKEN_CHARS + 3);
        assert!(cut.ends_with("..."));
    }

    #[test]
    fn the_voice_log_keeps_the_newest_hundred_turns() {
        let mut entries = Vec::new();
        for index in 0..VOICE_LOG_MAX + 25 {
            entries = voice_log_ring(entries, serde_json::json!({ "n": index }));
        }
        assert_eq!(entries.len(), VOICE_LOG_MAX);
        assert_eq!(entries[0]["n"], (VOICE_LOG_MAX + 24) as i64);
    }

    /// The point of the history field: a follow-up arrives with what it refers
    /// to, so "under thirty thousand" is an answer and not a new request.
    #[test]
    fn the_planner_is_told_what_was_just_said() {
        let history = vec![
            VoiceExchange {
                heard: "find me a camry".into(),
                said: "asked: which city?".into(),
            },
            VoiceExchange {
                heard: "phoenix".into(),
                said: "car_search {\"model\":\"Camry\"}".into(),
            },
        ];
        let prompt = voice_prompt("/cars", &history, "under thirty thousand");
        assert!(prompt.starts_with("Current screen: /cars"));
        assert!(prompt.contains("asked: which city?"), "{prompt}");
        assert!(prompt.contains("car_search"), "{prompt}");
        assert!(
            prompt.trim_end().ends_with("Heard: under thirty thousand"),
            "the new words come last: {prompt}"
        );
        // Oldest first: the most recent turn sits nearest the question.
        assert!(prompt.find("find me a camry").unwrap() < prompt.find("phoenix").unwrap());
    }

    #[test]
    fn only_the_last_few_turns_are_sent() {
        let history: Vec<VoiceExchange> = (0..6)
            .map(|i| VoiceExchange {
                heard: format!("turn {i}"),
                said: "did it".into(),
            })
            .collect();
        let prompt = voice_prompt("/radio", &history, "again");
        assert!(prompt.contains("turn 5") && prompt.contains("turn 3"), "{prompt}");
        assert!(!prompt.contains("turn 2"), "history is capped: {prompt}");
    }

    #[test]
    fn an_ask_tool_is_a_question_and_not_an_action() {
        let asked = ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![ToolCall {
                function: ToolCallFunction {
                    index: None,
                    name: "ask".into(),
                    arguments: Some(serde_json::json!({ "question": "Which city?" })),
                },
            }],
        };
        let plan = voice_plan_from_turn(&asked);
        assert_eq!(plan.ask.as_deref(), Some("Which city?"));
        assert!(
            plan.tool_calls.is_empty(),
            "a question must never reach an executor: {plan:?}"
        );
        assert!(
            plan.matched,
            "a question is the assistant's answer, so the turn is not dropped"
        );
    }

    /// A question may HOLD the request it is asking about: the car details
    /// ride beside the question so the answer can refine them instead of
    /// starting a new search that forgot the car (bench 2026-11-12).
    #[test]
    fn an_ask_holds_the_car_request_it_is_asking_about() {
        let turn = ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![
                ToolCall {
                    function: ToolCallFunction {
                        index: None,
                        name: "car_search".into(),
                        arguments: Some(serde_json::json!({
                            "make": "Toyota",
                            "model": "Camry",
                            "yearMin": 2019
                        })),
                    },
                },
                ToolCall {
                    function: ToolCallFunction {
                        index: None,
                        name: "ask".into(),
                        arguments: Some(serde_json::json!({ "question": "What is your budget?" })),
                    },
                },
            ],
        };
        let plan = voice_plan_from_turn(&turn);
        assert_eq!(plan.ask.as_deref(), Some("What is your budget?"));
        assert!(plan.matched);
        assert_eq!(plan.tool_calls.len(), 1, "the held request survives: {plan:?}");
        assert_eq!(plan.tool_calls[0].tool, "car_search");
        assert_eq!(plan.tool_calls[0].args["yearMin"], 2019);
    }

    #[test]
    fn a_car_search_that_names_nothing_becomes_the_question() {
        let turn = |args: serde_json::Value| ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![ToolCall {
                function: ToolCallFunction {
                    index: None,
                    name: "car_search".into(),
                    arguments: Some(args),
                },
            }],
        };

        // The bench's answer to "find me a car": every field blank.
        let plan = voice_plan_from_turn(&turn(serde_json::json!({
            "make": "",
            "model": "",
            "state": "null",
            "yearMin": "0",
            "yearMax": 0,
            "priceMax": "",
        })));
        assert!(plan.tool_calls.is_empty(), "nothing to search: {plan:?}");
        assert_eq!(plan.ask.as_deref(), Some(CAR_DETAILS_QUESTION));
        assert!(plan.matched, "a question is the assistant's answer");

        // A real request is still a search — including a budget the model
        // wrote in its wrapper shape.
        for args in [
            serde_json::json!({ "make": "Toyota" }),
            serde_json::json!({ "priceMax": { "$": "20000" } }),
            serde_json::json!({ "state": "AZ" }),
            serde_json::json!({ "milesMax": "60000" }),
        ] {
            let plan = voice_plan_from_turn(&turn(args.clone()));
            assert_eq!(plan.tool_calls.len(), 1, "named something: {args}");
            assert_eq!(plan.ask, None, "no question when there is a request: {args}");
        }
    }

    #[test]
    fn a_logged_turn_names_what_it_heard_and_what_it_did() {
        let plan = VoicePlan {
            matched: true,
            tool_calls: vec![VoiceToolCall {
                tool: "play_radio".into(),
                args: serde_json::json!({ "tag": "jazz" }),
            }],
            reason: None,
            ask: None,
        };
        let entry = voice_log_entry("play some jazz", Some("/radio"), Ok(&plan), 5900);
        assert_eq!(entry["heard"], "play some jazz");
        assert_eq!(entry["route"], "/radio");
        assert_eq!(entry["ok"], true);
        assert_eq!(entry["tools"][0]["tool"], "play_radio");
        assert_eq!(entry["tools"][0]["args"]["tag"], "jazz");
        assert_eq!(entry["ms"], 5900);
        assert!(entry["error"].is_null());

        let failed = voice_log_entry("hello there", None, Err("ollama unreachable"), 12);
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["error"], "ollama unreachable");
        assert_eq!(failed["route"], "/");
    }

    #[test]
    /// "search YouTube for X" is an ACTION the local planner owns, so it works
    /// with no MCP server configured and no allowlist to refresh. A box whose
    /// only YouTube reach was the MCP tool answered "I cannot" to a spoken
    /// search until somebody enabled one.
    fn the_planner_can_search_youtube_without_an_mcp_server() {
        let offered: Vec<String> = voice_tools()
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|tool| {
                tool.get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|name| name.as_str())
                    .map(str::to_string)
            })
            .collect();
        assert!(
            offered.iter().any(|name| name == "youtube_search"),
            "the planner never hears about it: {offered:?}"
        );
        assert!(VOICE_TOOLS.contains(&"youtube_search"));
        assert!(
            offered.iter().any(|name| name == "twitch_search"),
            "the planner never hears about Twitch: {offered:?}"
        );
        assert!(VOICE_TOOLS.contains(&"twitch_search"));

        let turn = ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![ToolCall {
                function: ToolCallFunction {
                    index: None,
                    name: "youtube_search".into(),
                    arguments: Some(serde_json::json!({ "query": "cats" })),
                },
            }],
        };
        let plan = voice_plan_from_turn(&turn);
        assert!(plan.matched);
        assert_eq!(plan.tool_calls.len(), 1);
        assert_eq!(plan.tool_calls[0].tool, "youtube_search");
        assert_eq!(plan.tool_calls[0].args["query"], "cats");
    }

    #[test]
    fn voice_plan_keeps_only_known_tools_and_falls_back_to_answer() {
        let turn = ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![
                ToolCall {
                    function: ToolCallFunction {
                        index: None,
                        name: "play_radio".into(),
                        arguments: Some(serde_json::json!({ "tag": "country" })),
                    },
                },
                ToolCall {
                    function: ToolCallFunction {
                        index: None,
                        name: "delete_everything".into(),
                        arguments: Some(serde_json::json!({})),
                    },
                },
                ToolCall {
                    function: ToolCallFunction {
                        index: None,
                        name: "navigate".into(),
                        // A string argument bag is not a call — drop its args.
                        arguments: Some(serde_json::json!("/radio")),
                    },
                },
            ],
        };
        let plan = voice_plan_from_turn(&turn);
        assert!(plan.matched);
        assert_eq!(plan.tool_calls.len(), 2);
        assert_eq!(plan.tool_calls[0].tool, "play_radio");
        assert_eq!(plan.tool_calls[0].args["tag"], "country");
        assert_eq!(plan.tool_calls[1].tool, "navigate");
        assert!(plan.tool_calls[1].args.is_object());

        let prose = ToolTurn {
            content: "  I can't do that.  ".into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&prose);
        assert!(plan.matched);
        assert_eq!(plan.tool_calls[0].tool, "answer");
        assert_eq!(plan.tool_calls[0].args["text"], "I can't do that.");

        let empty = ToolTurn {
            content: String::new(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        assert!(!voice_plan_from_turn(&empty).matched);
    }

    /// A tool request answered as TEXT (qwen2.5-coder's shape) must become
    /// the action, not an `answer` that reads JSON aloud.
    #[test]
    fn a_tool_call_written_as_text_becomes_the_action() {
        let written = ToolTurn {
            content: r#"{"name": "play_radio", "arguments": {"tag": "jazz"}}"#.into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&written);
        assert!(plan.matched);
        assert_eq!(plan.tool_calls.len(), 1);
        assert_eq!(plan.tool_calls[0].tool, "play_radio");
        assert_eq!(plan.tool_calls[0].args["tag"], "jazz");
        assert_eq!(plan.reason, None, "the JSON is the call, not an answer");

        // Unknown names and prose containing braces stay answers.
        let unknown = ToolTurn {
            content: r#"{"name": "delete_everything", "arguments": {}}"#.into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&unknown);
        assert_eq!(plan.tool_calls[0].tool, "answer");
    }

    /// A model that writes an MCP tool's BARE name as text (dropping the
    /// `<server>__` prefix it was offered) is still asking for that tool — and
    /// an ambiguous bare name is left alone rather than pointed at whichever
    /// server was listed first.
    #[test]
    fn a_bare_mcp_tool_name_resolves_to_the_one_alias_that_ends_with_it() {
        let turn = |content: &str| ToolTurn {
            content: content.into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        // The bench's exact answer (2026-10-31), including the string number
        // the model put in `parameters` and the `parameters` spelling other
        // models use for `arguments`.
        let aliases = vec![
            "thedorey__repair_log".to_string(),
            "thedorey__list_recordings".to_string(),
        ];
        let plan = voice_plan_from_turn_with(
            &turn(r#"{"name": "repair_log", "parameters": {"limit": "10"}}"#),
            &aliases,
        );
        assert_eq!(plan.tool_calls.len(), 1);
        assert_eq!(plan.tool_calls[0].tool, "thedorey__repair_log");
        assert_eq!(plan.tool_calls[0].args["limit"], "10");
        assert_eq!(plan.reason, None, "the JSON is the call, not an answer");

        // Two servers expose a tool of that name: nothing to execute.
        let ambiguous = vec![
            "one__repair_log".to_string(),
            "two__repair_log".to_string(),
        ];
        let plan = voice_plan_from_turn_with(
            &turn(r#"{"name": "repair_log", "arguments": {}}"#),
            &ambiguous,
        );
        assert_eq!(plan.tool_calls[0].tool, "answer", "{plan:?}");
    }

    #[test]
    fn json_extraction_survives_fences_and_braces() {
        let raw = "Here you go:\n```json\n{\"a\": {\"b\": \"}\"}}\n```";
        assert_eq!(extract_json_object(raw).unwrap(), "{\"a\": {\"b\": \"}\"}}");
        assert!(extract_json_object("no json here").is_none());
        assert!(extract_json_object("{\"unterminated\": 1").is_none());
    }

    /// A spoken "follow this channel" must reach the executor: the tool is
    /// OFFERED to the model, and a plan that names it survives instead of being
    /// dropped as a hallucination or read out loud as an answer.
    #[test]
    fn a_spoken_follow_is_offered_and_reaches_the_executor() {
        let offered = voice_tools();
        let names: Vec<&str> = offered
            .as_array()
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|tool| tool.get("function"))
                    .filter_map(|function| function.get("name"))
                    .filter_map(|name| name.as_str())
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            names.contains(&"youtube_follow"),
            "the planner must offer the follow, or no model can plan it: {names:?}"
        );
        assert!(
            VOICE_TOOLS.contains(&"youtube_follow"),
            "and the executor must be allowed it"
        );

        let turn = ToolTurn {
            content: r#"{"name": "youtube_follow", "arguments": {"query": "https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa"}}"#
                .into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&turn);
        assert!(plan.matched, "{plan:?}");
        assert_eq!(plan.tool_calls.len(), 1, "{plan:?}");
        assert_eq!(plan.tool_calls[0].tool, "youtube_follow");
        assert_eq!(
            plan.tool_calls[0].args["query"],
            "https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa"
        );
    }

    /// A spoken trip check must reach the executor: the map's saved trips are a
    /// LOCAL record, so "check the trip to Tucson" is a tool call and never a
    /// navigation the model invented.
    #[test]
    fn a_spoken_trip_check_is_offered_and_reaches_the_executor() {
        let names: Vec<String> = voice_tools()
            .as_array()
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|tool| tool.get("function"))
                    .filter_map(|function| function.get("name"))
                    .filter_map(|name| name.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            names.iter().any(|name| name == "check_trip"),
            "the planner must offer the trip check: {names:?}"
        );
        assert!(
            VOICE_TOOLS.contains(&"check_trip"),
            "and the executor must be allowed it"
        );

        let turn = ToolTurn {
            content: r#"{"name": "check_trip", "arguments": {"name": "Phoenix to Tucson"}}"#
                .into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&turn);
        assert!(plan.matched, "{plan:?}");
        assert_eq!(plan.tool_calls.len(), 1, "{plan:?}");
        assert_eq!(plan.tool_calls[0].tool, "check_trip");
        assert_eq!(plan.tool_calls[0].args["name"], "Phoenix to Tucson");
    }

    /// A spoken COMPARISON must reach the executor, with both names in ONE
    /// argument: the planner cannot measure anything itself, and a name it
    /// invented would measure a drive nobody saved.
    #[test]
    fn a_spoken_trip_comparison_is_offered_and_reaches_the_executor() {
        let names: Vec<String> = voice_tools()
            .as_array()
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|tool| tool.get("function"))
                    .filter_map(|function| function.get("name"))
                    .filter_map(|name| name.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            names.iter().any(|name| name == "compare_trips"),
            "the planner must offer the trip comparison: {names:?}"
        );
        assert!(
            VOICE_TOOLS.contains(&"compare_trips"),
            "and the executor must be allowed it"
        );

        let turn = ToolTurn {
            content: r#"{"name": "compare_trips", "arguments": {"names": "Phoenix to Tucson, Flagstaff"}}"#
                .into(),
            raw_message: serde_json::json!({}),
            thinking: None,
            tool_calls: vec![],
        };
        let plan = voice_plan_from_turn(&turn);
        assert!(plan.matched, "{plan:?}");
        assert_eq!(plan.tool_calls.len(), 1, "{plan:?}");
        assert_eq!(plan.tool_calls[0].tool, "compare_trips");
        assert_eq!(
            plan.tool_calls[0].args["names"],
            "Phoenix to Tucson, Flagstaff"
        );
    }

    /// Loose model output still yields usable, bounded, de-duplicated
    /// metadata — and an empty answer is an error, not an empty sidecar.
    #[test]
    fn metadata_parsing_is_loose_and_bounded() {
        let raw = r#"```json
{"title":"  Morning News  ","summary":"Weather and a council vote.","topics":"bus routes",
"tags":["Traffic","traffic","weather"],
"people":[{"name":"Ana Ruiz"},""] ,"places":["Phoenix"],
"organizations":["City Council"],"language":"English",
"ads":["brought to you by Bob's Auto Parts",{"timestamp":"01:02","text":"Sponsor Y"}],
"music":[{"at":"00:30","note":"The Beatles - Help"}],"extra":true}
```"#;
        let meta = parse_ai_meta(raw).unwrap();
        assert_eq!(meta.title.as_deref(), Some("Morning News"));
        assert_eq!(meta.summary.as_deref(), Some("Weather and a council vote."));
        assert_eq!(meta.topics, vec!["bus routes"]);
        assert_eq!(
            meta.tags,
            vec!["Traffic", "weather"],
            "case-insensitive dedupe"
        );
        assert_eq!(meta.people, vec!["Ana Ruiz"]);
        assert_eq!(meta.language.as_deref(), Some("en"));
        assert_eq!(meta.ads.len(), 2);
        assert_eq!(meta.ads[1].at.as_deref(), Some("01:02"));
        assert_eq!(meta.music[0].note, "The Beatles - Help");
        assert!(!meta.is_empty());

        // Caps: a chatty model cannot grow the sidecar without bound.
        let many = serde_json::json!({
            "topics": (0..40).map(|i| format!("topic {i}")).collect::<Vec<_>>(),
            "ads": (0..40).map(|i| format!("ad {i}")).collect::<Vec<_>>(),
        });
        let meta = value_to_meta(&many);
        assert_eq!(meta.topics.len(), 8);
        assert_eq!(meta.ads.len(), 12);

        // No JSON / empty object → refused.
        assert!(parse_ai_meta("I could not find anything.").is_err());
        assert!(parse_ai_meta("{}").is_err());
        assert!(recording_metadata("   ", None).is_err());

        // Facets are the row's chips: topics first, tags fill in, no dupes.
        let mut meta = RecordingAiMeta::default();
        meta.topics = vec!["weather".into()];
        meta.tags = vec!["Weather".into(), "traffic".into()];
        assert_eq!(meta.facets(), vec!["weather", "traffic"]);
    }

    #[test]
    fn frame_choice_parsing_and_fallbacks() {
        let two = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let choice =
            parse_frame_choice("{\"index\": 2, \"caption\": \"A news desk.\"}", 3).unwrap();
        assert_eq!(choice.index, 1, "1-based model index → 0-based pick");
        assert_eq!(choice.caption, "A news desk.");

        // Bare prose with a number still works, caption falls back to the text.
        let choice = parse_frame_choice("Frame 3 shows the presenter.", 3).unwrap();
        assert_eq!(choice.index, 2);
        assert_eq!(choice.caption, "Frame 3 shows the presenter.");

        // Out of range is a failure, not a silently clamped index.
        assert!(parse_frame_choice("{\"index\": 9, \"caption\": \"x\"}", 3).is_err());
        assert!(parse_frame_choice("no idea", 3).is_err());
        assert!(parse_frame_choice("1", 0).is_err());
        assert!(choose_thumbnail_frame(&[], None).is_err());
        assert!(VISION_SYSTEM.contains("ONLY what is visible"));
        assert!(!two.is_empty());
    }

    #[test]
    fn embeddings_parse_and_compare() {
        let body = r#"{"embeddings":[[1.0,0.0],[0.0,2.0]]}"#;
        let vectors = parse_embeddings(body, 2).unwrap();
        assert_eq!(vectors.len(), 2);
        assert!(
            parse_embeddings(body, 1).is_err(),
            "count mismatch must fail"
        );
        assert!(parse_embeddings(r#"{"embeddings":[[]]}"#, 1).is_err());
        assert!(parse_embeddings("nope", 0).is_err());
        assert!(embed(&[], None).unwrap().is_empty());

        assert!((cosine(&[1.0, 0.0], &[2.0, 0.0]) - 1.0).abs() < 1e-6);
        assert_eq!(cosine(&[1.0, 0.0], &[0.0, 1.0]), 0.0);
        assert_eq!(cosine(&[1.0], &[1.0, 2.0]), 0.0, "dimension mismatch");
        assert_eq!(cosine(&[0.0, 0.0], &[1.0, 1.0]), 0.0);
        assert!(META_SYSTEM.contains("never invent"));
    }

    /// Live check of the whole prompt pipeline against a real local Ollama
    /// (skips cleanly when none is running / no model is pulled).
    ///   cargo test --lib live_ollama -- --ignored --test-threads=1
    #[test]
    #[ignore = "needs a local Ollama with at least one model"]
    fn live_ollama_answers_a_recording_task() {
        let status = status();
        if !status.reachable || status.models.is_empty() {
            eprintln!("skipped: no Ollama / no models at {}", status.url);
            return;
        }
        let model = if status.model_installed {
            status.model.clone()
        } else {
            status.models[0].clone()
        };
        let transcript = "[00:00:05.000] The council voted to fund the new library.\n\
[00:00:20.000] Traffic is heavy on Interstate 10 near downtown.\n\
[00:00:35.000] This break is brought to you by Bob's Auto Parts.";
        let out = recording_task("analysis", transcript, Some(&model))
            .expect("recording analysis must run");
        assert!(out.trim().len() > 20, "empty analysis: {out:?}");

        let diag = diagnose_capture(
            &DiagnoseInput {
                kind: Some("radio".into()),
                title: Some("Test capture".into()),
                channel: None,
                file_path: Some("/rec/x.mp4".into()),
                size_bytes: Some(0),
                duration_seconds: Some(0),
                error: Some("ffmpeg exited with code 1".into()),
                file_missing: None,
            },
            Some("av_interleaved_write_frame(): No space left on device"),
            Some("x.err.log"),
            Some(&model),
        )
        .expect("diagnosis must run");
        assert!(diag.trim().len() > 20, "empty diagnosis: {diag:?}");

        // Structured metadata: valid JSON, at least one facet, and the ad
        // break the transcript states must be found (no invented ratings).
        let meta = recording_metadata(transcript, Some(&model)).expect("metadata must run");
        assert!(!meta.is_empty(), "empty metadata");
        assert!(!meta.facets().is_empty(), "no topics/tags: {meta:?}");
        assert_eq!(meta.model.as_deref(), Some(model.as_str()));
        assert!(meta.generated_at_ms.unwrap_or(0) > 0);
        assert!(
            !meta.ads.is_empty() || !meta.music.is_empty(),
            "the stated ad break must be detected: {meta:?}"
        );

        // Embeddings: one batch, same dimension, a self-similarity of 1.
        let embed_model = embed_model();
        if status
            .models
            .iter()
            .any(|m| m == &embed_model || m.starts_with(&format!("{embed_model}:")))
        {
            let vectors = embed(
                &[
                    "city council vote".to_string(),
                    "highway traffic".to_string(),
                ],
                Some(&embed_model),
            )
            .expect("embedding must run");
            assert_eq!(vectors.len(), 2);
            assert_eq!(vectors[0].len(), vectors[1].len());
            assert!((cosine(&vectors[0], &vectors[0]) - 1.0).abs() < 1e-5);
        } else {
            eprintln!("skipped embeddings: {embed_model} not pulled");
        }
    }
}
