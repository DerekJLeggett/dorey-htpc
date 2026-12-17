//! Outlet profiles: the local model's editorial read of one news outlet or
//! podcast, rated over that outlet's OWN analysed sources (never one article),
//! and only once enough of them exist. It is inference and is labelled so: the
//! answer carries a confidence, the sample size and the headlines it rests on,
//! and evidence the sample does not contain is dropped.
//! `THEDOREY_OUTLETS=0` disables the worker.

use crate::store::{OutletProfile, SourceAnalysis, Store};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;

pub const MIN_SAMPLES: i64 = 5;
const MAX_SAMPLES: i64 = 25;
const STALE_MS: i64 = 7 * 24 * 3600 * 1000;
const LOW_CONFIDENCE_BELOW: i64 = 10;

const SYSTEM: &str = "You assess the editorial character of one news outlet or podcast from \
summaries of several of its pieces. Answer with JSON only:\n\
{\"lean\": \"left | center-left | center | center-right | right | mixed | unclear\",\n\
 \"sensationalism\": \"low | moderate | high\",\n\
 \"sourcing\": \"strong | mixed | weak | unclear (do the pieces attribute claims to named sources?)\",\n\
 \"confidence\": \"low | medium | high\",\n\
 \"rationale\": \"2-3 sentences naming the patterns that justify the ratings\",\n\
 \"evidence\": [\"titles copied exactly from the list that best support the ratings, at most 5\"]}\n\
Rules: judge the outlet's pattern, not any single piece. Political lean is about framing and \
emphasis, not whether you agree. Answer unclear when the pieces are not political. Use only the \
list given; never rely on what you know about the outlet's reputation.";

fn text(v: &serde_json::Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").trim().to_string()
}

fn pick(v: &serde_json::Value, key: &str, allowed: &[&str], default: &str) -> String {
    let got = text(v, key).to_lowercase();
    if allowed.contains(&got.as_str()) { got } else { default.to_string() }
}

/// Turn the model's answer into a profile. Evidence must be a title from the
/// sample; confidence is capped by sample size and by missing evidence.
pub fn parse_profile(raw: &str, samples: &[SourceAnalysis]) -> Result<OutletProfile, String> {
    let (Some(s), Some(e)) = (raw.find('{'), raw.rfind('}')) else {
        return Err("the model did not answer with JSON".into());
    };
    let v: serde_json::Value =
        serde_json::from_str(&raw[s..=e]).map_err(|e| format!("unreadable JSON: {e}"))?;
    let rationale = text(&v, "rationale");
    if rationale.is_empty() {
        return Err("the model gave no rationale".into());
    }
    let mut evidence: Vec<String> = Vec::new();
    for item in v.get("evidence").and_then(|x| x.as_array()).into_iter().flatten() {
        let Some(t) = item.as_str().map(str::trim) else { continue };
        let known = samples.iter().find(|a| a.title.trim().eq_ignore_ascii_case(t));
        if let Some(a) = known {
            if !evidence.contains(&a.title) && evidence.len() < 5 {
                evidence.push(a.title.clone());
            }
        }
    }
    let sample_size = samples.len() as i64;
    let mut confidence = pick(&v, "confidence", &["low", "medium", "high"], "low");
    if evidence.is_empty() || sample_size < LOW_CONFIDENCE_BELOW {
        confidence = "low".into();
    }
    Ok(OutletProfile {
        outlet: String::new(),
        lean: pick(
            &v,
            "lean",
            &["left", "center-left", "center", "center-right", "right", "mixed", "unclear"],
            "unclear",
        ),
        sensationalism: pick(&v, "sensationalism", &["low", "moderate", "high"], ""),
        sourcing: pick(&v, "sourcing", &["strong", "mixed", "weak", "unclear"], "unclear"),
        confidence,
        rationale,
        evidence,
        sample_size,
        model: None,
        generated_ms: 0,
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn prompt_for(outlet: &str, samples: &[SourceAnalysis]) -> String {
    let mut out = format!("Outlet: {outlet}\n\nPieces:\n");
    for (i, a) in samples.iter().enumerate() {
        out.push_str(&format!(
            "{}. Title: {}\n   Synopsis: {}\n   Intent: {}; tone: {}\n",
            i + 1,
            a.title,
            a.synopsis.chars().take(300).collect::<String>(),
            a.intent,
            a.tone
        ));
    }
    out
}

/// Rate one outlet now. Errors when the outlet has too few analysed sources.
pub fn rate(store: &Store, profile: i64, outlet: &str) -> Result<OutletProfile, String> {
    let samples = store.outlet_samples(profile, outlet, MAX_SAMPLES)?;
    if (samples.len() as i64) < MIN_SAMPLES {
        return Err(format!(
            "{outlet} has {} analysed source(s); at least {MIN_SAMPLES} are needed",
            samples.len()
        ));
    }
    let model = crate::ollama::model_for("analysis");
    let raw = crate::ollama::chat_json(SYSTEM, &prompt_for(outlet, &samples), Some(model.as_str()))?;
    let mut p = parse_profile(&raw, &samples)?;
    p.outlet = outlet.to_string();
    p.model = Some(model);
    p.generated_ms = now_ms();
    store.outlet_profile_put(profile, &p)?;
    Ok(p)
}

fn pass(store: &Store) -> bool {
    let now = now_ms();
    let Ok(profiles) = store.profiles_list() else { return false };
    for p in profiles {
        let Ok(pending) = store.outlets_pending_rating(p.id, MIN_SAMPLES, now - STALE_MS, 1) else {
            continue;
        };
        if let Some(outlet) = pending.first() {
            if let Err(e) = rate(store, p.id, outlet) {
                eprintln!("[outlets] could not rate {outlet}: {e}");
                // Stamp a failure-free placeholder would hide it; back off instead.
                return false;
            }
            return true;
        }
    }
    false
}

/// First pass 8 min after launch (after the entity worker has had a head
/// start), then one outlet at a time; idle sleeps 30 min.
pub fn spawn_worker(store: Arc<Store>, app: crate::AppHandle) {
    if std::env::var("THEDOREY_OUTLETS").as_deref() == Ok("0") {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("outlets".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(480));
            loop {
                // Outlet profiles are model work with no deadline: idle only.
                if !crate::schedule::idle(&store) {
                    std::thread::sleep(Duration::from_secs(1800));
                    continue;
                }
                if pass(&store) {
                    let _ = app.emit("outlets://updated", ());
                    std::thread::sleep(Duration::from_secs(5));
                } else {
                    std::thread::sleep(Duration::from_secs(1800));
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(title: &str) -> SourceAnalysis {
        SourceAnalysis { title: title.into(), state: "done".into(), ..Default::default() }
    }
    fn samples(n: usize) -> Vec<SourceAnalysis> {
        (0..n).map(|i| sample(&format!("Headline {i}"))).collect()
    }

    #[test]
    fn evidence_must_be_a_real_headline() {
        let raw = r#"{"lean":"center","sensationalism":"low","sourcing":"strong","confidence":"high",
          "rationale":"Plain reporting.","evidence":["headline 1","An invented headline"]}"#;
        let p = parse_profile(raw, &samples(12)).unwrap();
        assert_eq!(p.evidence, vec!["Headline 1".to_string()]);
        assert_eq!(p.confidence, "high");
    }

    #[test]
    fn a_small_sample_or_no_evidence_caps_confidence() {
        let raw = r#"{"lean":"left","confidence":"high","rationale":"r","evidence":["Headline 1"]}"#;
        assert_eq!(parse_profile(raw, &samples(6)).unwrap().confidence, "low");
        let none = r#"{"lean":"left","confidence":"high","rationale":"r","evidence":[]}"#;
        assert_eq!(parse_profile(none, &samples(12)).unwrap().confidence, "low");
    }

    #[test]
    fn unknown_labels_fall_back_to_unclear() {
        let raw = r#"{"lean":"radical","sourcing":"great","rationale":"r"}"#;
        let p = parse_profile(raw, &samples(12)).unwrap();
        assert_eq!(p.lean, "unclear");
        assert_eq!(p.sourcing, "unclear");
        assert!(parse_profile("{\"lean\":\"left\"}", &samples(12)).is_err());
    }

    #[test]
    fn too_few_sources_are_refused() {
        let dir = std::env::temp_dir().join(format!("thedorey-outlets-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.sqlite")).unwrap();
        assert!(rate(&store, 1, "Nobody").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
