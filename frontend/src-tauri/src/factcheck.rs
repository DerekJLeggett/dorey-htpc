//! Retrieval-based claim checking. The claims a source makes are compared
//! only with OTHER analysed sources that share an entity with it (different
//! outlet, nearby in time). The verdict is corroborated, contradicted or
//! unverified - never "false": absence of evidence here is only absence in the
//! library. A corroborated/contradicted verdict must cite a snippet that
//! really appears in a retrieved source, otherwise it is downgraded.
//! `THEDOREY_FACTCHECK=0` disables the worker.

use crate::store::{ClaimCheck, ClaimCitation, SourceAnalysis, Store};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;

const WINDOW_MS: i64 = 14 * 24 * 3600 * 1000;
const MAX_EVIDENCE: i64 = 8;
const MAX_CLAIMS: usize = 6;

const SYSTEM: &str = "You compare claims made in one source with passages from other sources. \
Answer with JSON only:\n\
{\"checks\": [{\"claim\": <claim number>, \"verdict\": \"corroborated | contradicted | unverified\",\n\
 \"rationale\": \"one sentence\",\n\
 \"citations\": [{\"source\": <evidence number>, \"snippet\": \"text copied exactly from that evidence\"}]}]}\n\
Rules: use ONLY the evidence given. corroborated = an evidence passage states the same thing; \
contradicted = an evidence passage states something incompatible; otherwise unverified. Evidence \
that is merely related is unverified. Every corroborated or contradicted verdict needs a citation \
with an exact snippet. Never say a claim is false, and never rely on outside knowledge.";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn evidence_text(a: &SourceAnalysis) -> String {
    let mut t = format!("{}\n{}", a.title, a.synopsis);
    for c in a.conclusions.iter().chain(a.claims.iter()) {
        t.push('\n');
        t.push_str(c);
    }
    t
}

fn unverified(claim: &str, why: &str) -> ClaimCheck {
    ClaimCheck {
        claim: claim.to_string(),
        verdict: "unverified".into(),
        rationale: why.to_string(),
        ..Default::default()
    }
}

/// Turn the model's answer into one check per claim. Snippets must be
/// verbatim from the cited evidence; a verdict without one is unverified.
pub fn parse_checks(raw: &str, claims: &[String], evidence: &[SourceAnalysis]) -> Vec<ClaimCheck> {
    let mut out: Vec<ClaimCheck> =
        claims.iter().map(|c| unverified(c, "No other source in the library addresses this.")).collect();
    let (Some(s), Some(e)) = (raw.find('{'), raw.rfind('}')) else { return out };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw[s..=e]) else { return out };
    for item in v.get("checks").and_then(|x| x.as_array()).into_iter().flatten() {
        let Some(n) = item.get("claim").and_then(|x| x.as_u64()) else { continue };
        let Some(slot) = (n as usize).checked_sub(1).and_then(|i| out.get_mut(i)) else { continue };
        let verdict = item.get("verdict").and_then(|x| x.as_str()).unwrap_or("").trim().to_lowercase();
        let mut citations: Vec<ClaimCitation> = Vec::new();
        for c in item.get("citations").and_then(|x| x.as_array()).into_iter().flatten() {
            let Some(si) = c.get("source").and_then(|x| x.as_u64()) else { continue };
            let Some(src) = (si as usize).checked_sub(1).and_then(|i| evidence.get(i)) else { continue };
            let snippet = c.get("snippet").and_then(|x| x.as_str()).unwrap_or("").trim();
            if snippet.len() < 12 || !norm(&evidence_text(src)).contains(&norm(snippet)) {
                continue;
            }
            citations.push(ClaimCitation {
                source_kind: src.source_kind.clone(),
                source_id: src.source_id.clone(),
                title: src.title.clone(),
                outlet: src.outlet.clone(),
                snippet: snippet.to_string(),
                url: None,
            });
        }
        let rationale = item.get("rationale").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if (verdict == "corroborated" || verdict == "contradicted") && !citations.is_empty() {
            slot.verdict = verdict;
            slot.rationale = rationale;
            slot.citations = citations;
        } else if !rationale.is_empty() && verdict == "unverified" {
            slot.rationale = rationale;
        }
    }
    out
}

fn prompt_for(claims: &[String], evidence: &[SourceAnalysis]) -> String {
    let mut p = String::from("Claims:\n");
    for (i, c) in claims.iter().enumerate() {
        p.push_str(&format!("{}. {}\n", i + 1, c));
    }
    p.push_str("\nEvidence:\n");
    for (i, a) in evidence.iter().enumerate() {
        let body: String = evidence_text(a).chars().take(1200).collect();
        p.push_str(&format!("{}. [{}] {}\n", i + 1, a.outlet, body));
    }
    p
}

/// Check one source's claims now. Stores and returns the checks.
pub fn check_source(store: &Store, profile: i64, kind: &str, id: &str) -> Result<Vec<ClaimCheck>, String> {
    let a = store
        .source_analysis_get(profile, kind, id)?
        .filter(|a| a.state == "done")
        .ok_or("that source has no finished analysis")?;
    let claims: Vec<String> = a.claims.iter().take(MAX_CLAIMS).cloned().collect();
    if claims.is_empty() {
        return Err("that source made no checkable claims".into());
    }
    let mut evidence = store.factcheck_evidence(profile, kind, id, WINDOW_MS, MAX_EVIDENCE)?;
    evidence.truncate(MAX_EVIDENCE as usize);
    let mut checks = if evidence.is_empty() {
        claims.iter().map(|c| unverified(c, "No other source in the library addresses this.")).collect()
    } else {
        let model = crate::ollama::model_for("analysis");
        let raw = crate::ollama::chat_json(SYSTEM, &prompt_for(&claims, &evidence), Some(model.as_str()))?;
        let mut c = parse_checks(&raw, &claims, &evidence);
        for x in &mut c {
            x.model = Some(model.clone());
        }
        c
    };
    let now = now_ms();
    for c in &mut checks {
        c.generated_ms = now;
        store.claim_check_put(profile, kind, id, c)?;
    }
    Ok(checks)
}

fn pass(store: &Store) -> bool {
    let Ok(profiles) = store.profiles_list() else { return false };
    for p in profiles {
        let Ok(pending) = store.sources_pending_factcheck(p.id, 1) else { continue };
        if let Some((kind, id)) = pending.first() {
            if let Err(e) = check_source(store, p.id, kind, id) {
                eprintln!("[factcheck] {kind}/{id}: {e}");
                return false;
            }
            return true;
        }
    }
    false
}

/// First pass 12 min after launch (after entities and outlets), one source at
/// a time; idle or failing sleeps 30 min.
pub fn spawn_worker(store: Arc<Store>, app: crate::AppHandle) {
    if std::env::var("THEDOREY_FACTCHECK").as_deref() == Ok("0") {
        return;
    }
    let _ = std::thread::Builder::new().name("factcheck".into()).spawn(move || {
        std::thread::sleep(Duration::from_secs(720));
        loop {
            // Claim checks are model work with no deadline: they wait for an
            // idle box instead of queueing behind a recording or a person.
            if !crate::schedule::idle(&store) {
                std::thread::sleep(Duration::from_secs(1800));
                continue;
            }
            if pass(&store) {
                let _ = app.emit("factcheck://updated", ());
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

    fn ev(title: &str, synopsis: &str) -> SourceAnalysis {
        SourceAnalysis {
            source_kind: "article".into(),
            source_id: "e1".into(),
            title: title.into(),
            outlet: "Other".into(),
            synopsis: synopsis.into(),
            state: "done".into(),
            ..Default::default()
        }
    }
    fn claims() -> Vec<String> {
        vec!["The plant closes in May.".into(), "Costs rose 4%.".into()]
    }

    #[test]
    fn a_verbatim_snippet_supports_a_verdict() {
        let e = vec![ev("Plant news", "The factory will close in May, officials said.")];
        let raw = r#"{"checks":[{"claim":1,"verdict":"corroborated","rationale":"Same date.",
          "citations":[{"source":1,"snippet":"the factory will close in  May"}]}]}"#;
        let c = parse_checks(raw, &claims(), &e);
        assert_eq!(c[0].verdict, "corroborated");
        assert_eq!(c[0].citations.len(), 1);
        assert_eq!(c[1].verdict, "unverified");
    }

    #[test]
    fn an_invented_snippet_downgrades_to_unverified() {
        let e = vec![ev("Plant news", "The factory will close in May.")];
        let raw = r#"{"checks":[{"claim":1,"verdict":"contradicted","rationale":"r",
          "citations":[{"source":1,"snippet":"the factory will stay open all year"}]}]}"#;
        let c = parse_checks(raw, &claims(), &e);
        assert_eq!(c[0].verdict, "unverified");
        assert!(c[0].citations.is_empty());
    }

    #[test]
    fn never_false_and_junk_is_ignored() {
        let e = vec![ev("t", "some synopsis text here")];
        let raw = r#"{"checks":[{"claim":9,"verdict":"corroborated"},{"claim":1,"verdict":"false"}]}"#;
        let c = parse_checks(raw, &claims(), &e);
        assert!(c.iter().all(|x| x.verdict == "unverified"));
        assert_eq!(parse_checks("nonsense", &claims(), &e).len(), 2);
    }

    #[test]
    fn checks_round_trip_through_the_store() {
        let dir = std::env::temp_dir().join(format!("thedorey-fc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.sqlite")).unwrap();
        let c = ClaimCheck { claim: "x".into(), verdict: "unverified".into(), generated_ms: 1, ..Default::default() };
        store.claim_check_put(1, "article", "a", &c).unwrap();
        assert_eq!(store.claim_checks_for(1, "article", "a").unwrap(), vec![c]);
        assert!(check_source(&store, 1, "article", "missing").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
