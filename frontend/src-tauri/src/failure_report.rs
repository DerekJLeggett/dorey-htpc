//! Filing a capture failure as a defect.
//!
//! The app already stores a post-mortem beside every failed capture
//! (`<capture>.diagnosis.json`) and keeps the capture's own `<stem>.err.log`.
//! This module turns that evidence into something a human can act on later: a
//! Markdown report under `<app-data>/defects/`, posted as a GitHub issue when
//! a token is configured.
//!
//! Two rules:
//!
//! * **Nothing is filed twice.** The report id hashes the capture's identity
//!   and its failure text; a repeat call returns the issue already filed for
//!   it instead of opening another one (`defects/index.json` remembers).
//! * **The local file is written first.** A GitHub outage (or a misconfigured
//!   token) costs the issue, never the evidence.
//!
//! Configuration (both env vars, read at call time so a restart is the only
//! thing needed to change them):
//!
//!   THEDOREY_GITHUB_REPO   owner/repo that receives the issues
//!   THEDOREY_GITHUB_TOKEN  a token with `issues: write` on that repo

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use crate::failure_analysis::AutoDiagnosis;
use crate::store::{LibraryRecording, Store};

pub const ENV_REPO: &str = "THEDOREY_GITHUB_REPO";
pub const ENV_TOKEN: &str = "THEDOREY_GITHUB_TOKEN";

/// Log tail included in the report (a stalled source repeats one error for
/// hours; the tail is what explains the failure).
const LOG_TAIL_BYTES: u64 = 8 * 1024;
/// GitHub rejects issue bodies over 65536 chars.
const MAX_BODY_CHARS: usize = 60_000;
const INDEX_FILE: &str = "index.json";

#[derive(Debug, Clone, Default)]
pub struct Request {
    /// File name or path fragment. Default: the newest failed capture.
    pub file: Option<String>,
    pub limit: usize,
    /// Free text the caller adds (what they saw, what to look at).
    pub note: Option<String>,
    pub dry_run: bool,
}

/// One filed defect, as remembered in `defects/index.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Filed {
    file: String,
    local_path: String,
    issue_url: Option<String>,
    issue_number: Option<u64>,
    at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Index {
    reports: BTreeMap<String, Filed>,
}

/// File the requested failures and answer with where each report went.
pub async fn submit(
    store: &Store,
    recordings: &Path,
    app_data: &Path,
    req: &Request,
) -> Result<String, String> {
    let rows = store.recordings_list(5_000)?;
    let picked = select(rows, req);
    if picked.is_empty() {
        return Ok(serde_json::to_string_pretty(&json!({
            "filed": [],
            "note": if req.file.is_some() {
                "No library row matches that file. `list_recordings` shows the exact names."
            } else {
                "No capture is marked failed. A capture the watcher marked interrupted is a playable file, not a failure; name it with `file` to report it anyway."
            },
        }))
        .unwrap_or_default());
    }

    let target = github_target();
    let mut index = load_index(app_data);
    let mut filed = Vec::new();
    for row in &picked {
        let path = resolve(recordings, &row.file_path);
        let diagnosis = crate::failure_analysis::load(&path);
        let log = capture_log(&path);
        let body = defect_body(
            row,
            &path,
            diagnosis.as_ref(),
            log.as_ref(),
            req.note.as_deref(),
        );
        let id = defect_id(row, diagnosis.as_ref());
        let title = defect_title(row, &path);

        let mut entry = index.reports.get(&id).cloned().unwrap_or_default();
        entry.file = file_name(&path);
        entry.at_ms = crate::store::now_ms();

        let local_path = if req.dry_run {
            None
        } else {
            Some(write_report(app_data, &id, &title, &body)?)
        };
        if let Some(path) = &local_path {
            entry.local_path = path.to_string_lossy().into_owned();
        }

        let mut issue_url = entry.issue_url.clone();
        let mut issue_number = entry.issue_number;
        let duplicate = issue_url.is_some();
        let mut error: Option<String> = None;

        if !req.dry_run {
            match &target {
                Ok((repo, token)) if !duplicate => {
                    match post_issue(repo, token, &title, &body).await {
                        Ok((url, number)) => {
                            issue_url = Some(url.clone());
                            issue_number = Some(number);
                            entry.issue_url = Some(url);
                            entry.issue_number = Some(number);
                        }
                        Err(message) => error = Some(message),
                    }
                }
                Ok(_) => {}
                Err(message) => error = Some(message.clone()),
            }
        }

        if !req.dry_run {
            index.reports.insert(id.clone(), entry);
        }

        filed.push(json!({
            "id": &id[..12.min(id.len())],
            "file": file_name(&path),
            "title": title,
            "report": local_path.map(|p| p.to_string_lossy().into_owned()),
            "issue": issue_url,
            "issueNumber": issue_number,
            "alreadyFiled": duplicate,
            "githubError": error,
            "bodyChars": body.chars().count(),
        }));
    }

    if !req.dry_run {
        save_index(app_data, &index)?;
    }

    let posted = filed
        .iter()
        .filter(|entry| entry["issue"].as_str().is_some())
        .count();
    let note = if req.dry_run {
        format!(
            "Dry run: {} report(s) assembled, nothing written or posted. Call again with dryRun:false to file them.",
            filed.len()
        )
    } else if let Err(message) = &target {
        format!(
            "{} report(s) written to {}. No issue was posted: {message}",
            filed.len(),
            defects_dir(app_data).display()
        )
    } else if posted == 0 {
        format!(
            "{} report(s) written to {}; no new issue was needed.",
            filed.len(),
            defects_dir(app_data).display()
        )
    } else {
        format!(
            "Filed {posted} issue(s) on GitHub; every report is also under {}.",
            defects_dir(app_data).display()
        )
    };

    Ok(serde_json::to_string_pretty(&json!({
        "filed": filed,
        "githubRepo": target.as_ref().ok().map(|(repo, _)| repo.clone()),
        "note": note,
    }))
    .unwrap_or_default())
}

fn is_failed(row: &LibraryRecording) -> bool {
    row.status
        .as_deref()
        .map(|status| status.eq_ignore_ascii_case("failed"))
        .unwrap_or(false)
}

/// Rows to report: exactly the named file when one is given (an explicitly
/// named capture is reported whatever its status), else the newest failures.
fn select(rows: Vec<LibraryRecording>, req: &Request) -> Vec<LibraryRecording> {
    let wanted = req
        .file
        .as_deref()
        .map(|f| f.trim().to_ascii_lowercase())
        .filter(|f| !f.is_empty());
    let limit = req.limit.clamp(1, 10);
    let mut out = Vec::new();
    for row in rows {
        if out.len() >= limit {
            break;
        }
        match &wanted {
            Some(wanted) => {
                let name = file_name(Path::new(&row.file_path)).to_ascii_lowercase();
                if !name.contains(wanted) && !row.file_path.to_ascii_lowercase().contains(wanted) {
                    continue;
                }
            }
            None => {
                if !is_failed(&row) {
                    continue;
                }
            }
        }
        out.push(row);
    }
    out
}

fn resolve(recordings: &Path, file_path: &str) -> PathBuf {
    let path = Path::new(file_path);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        recordings.join(path)
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// The best capture log and its name, via the shared diagnosis evidence path
/// (the per-capture `<stem>.err.log` wins over the legacy session-dir logs).
fn capture_log(path: &Path) -> Option<(String, String)> {
    for candidate in crate::failure_analysis::capture_log_candidates(path) {
        if let Some(text) = crate::failure_analysis::read_tail(&candidate, LOG_TAIL_BYTES) {
            let name = candidate
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| candidate.to_string_lossy().into_owned());
            return Some((name, text));
        }
    }
    None
}

fn defect_title(row: &LibraryRecording, path: &Path) -> String {
    let show = row
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| file_name(path));
    match row
        .channel
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        Some(channel) => format!("[recording failure] {show} on {channel}"),
        None => format!("[recording failure] {show}"),
    }
}

/// Same capture, same failure → same id: that is what stops a second issue.
fn defect_id(row: &LibraryRecording, diagnosis: Option<&AutoDiagnosis>) -> String {
    let mut hasher = Sha1::new();
    hasher.update(file_name(Path::new(&row.file_path)).as_bytes());
    hasher.update(b"\n");
    hasher.update(row.started_at.as_bytes());
    hasher.update(b"\n");
    hasher.update(row.error.as_deref().unwrap_or("").as_bytes());
    hasher.update(b"\n");
    if let Some(diagnosis) = diagnosis {
        hasher.update(diagnosis.kind.as_bytes());
        hasher.update(b"\n");
        hasher.update(diagnosis.diagnosis.as_bytes());
    }
    format!("{:x}", hasher.finalize())
}

fn defect_body(
    row: &LibraryRecording,
    path: &Path,
    diagnosis: Option<&AutoDiagnosis>,
    log: Option<&(String, String)>,
    note: Option<&str>,
) -> String {
    let size = row
        .size_bytes
        .map(|b| format!("{:.1} MiB", b as f64 / 1_048_576.0))
        .unwrap_or_else(|| "unknown size".to_string());
    let duration = row
        .duration_seconds
        .map(|s| format!("{s} s"))
        .unwrap_or_else(|| "unknown length".to_string());

    // The signature table reads the same log tail the report attaches, so a
    // defect can open with WHAT broke instead of making the reader do the
    // forensic pass. It costs no model, and it is the section that decides
    // whether the failure is even ours.
    let known = crate::failure_analysis::known_cause(
        row.error.as_deref(),
        log.map(|(_, text)| text.as_str()),
    );

    let mut body = String::new();
    body.push_str(&format!(
        "# Recording failure: {}\n\n",
        row.title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or(&file_name(path))
    ));
    body.push_str(&format!(
        "- **capture**: `{}` ({} capture, {duration}, {size})\n",
        file_name(path),
        row.container.as_deref().unwrap_or("unknown")
    ));
    body.push_str(&format!(
        "- **channel**: {}\n",
        row.channel.as_deref().unwrap_or("unknown")
    ));
    body.push_str(&format!("- **started**: {}\n", row.started_at));
    body.push_str(&format!(
        "- **status**: {} — {}\n",
        row.status.as_deref().unwrap_or("unknown"),
        row.error.as_deref().unwrap_or("no captured error")
    ));
    body.push_str(&format!(
        "- **app**: thedorey {} on {}-{}\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    if !path.exists() {
        body.push_str("- **media file**: no longer on disk\n");
    }

    if let Some(cause) = &known {
        body.push_str("\n## Known cause (this app's rules)\n\n");
        body.push_str(&cause.render());
        body.push('\n');
    }

    if let Some(diagnosis) = diagnosis {
        // A record written with NO model IS the rules' own sentence (the same
        // text, the same evidence, the same steps), so printing it again reads
        // as two independent findings that agree by luck.
        let same_as_rules = diagnosis.model.is_none() && known.is_some();
        if !same_as_rules {
            body.push_str("\n## Stored diagnosis\n\n");
            body.push_str(diagnosis.diagnosis.trim());
            body.push_str(&format!(
                "\n\n<sub>kind `{}`, model `{}`, written {} ms since the epoch</sub>\n",
                diagnosis.kind,
                diagnosis.model.as_deref().unwrap_or("none"),
                diagnosis.generated_ms
            ));
        }
    }

    match log {
        Some((name, text)) => {
            body.push_str(&format!("\n## Capture log (`{name}`, tail)\n\n```text\n"));
            body.push_str(text.trim_end());
            body.push_str("\n```\n");
        }
        None => body.push_str("\n## Capture log\n\nnone kept for this capture\n"),
    }

    if let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) {
        body.push_str("\n## Reporter's note\n\n");
        body.push_str(note);
        body.push('\n');
    }

    body.push_str("\n---\nFiled by TheDorey's built-in MCP server (`report_capture_failure`).\n");
    if body.chars().count() > MAX_BODY_CHARS {
        let cut: String = body.chars().take(MAX_BODY_CHARS).collect();
        body = format!("{cut}\n…[report truncated]");
    }
    body
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/// `(repo, token)` when both are configured and the repo looks like
/// `owner/name`.
fn github_target() -> Result<(String, String), String> {
    let repo = std::env::var(ENV_REPO)
        .unwrap_or_default()
        .trim()
        .to_string();
    let token = std::env::var(ENV_TOKEN)
        .unwrap_or_default()
        .trim()
        .to_string();
    if repo.is_empty() || token.is_empty() {
        return Err(format!(
            "GitHub filing is off — set {ENV_REPO}=owner/repo and {ENV_TOKEN} (issues: write) to post issues"
        ));
    }
    let mut parts = repo.splitn(2, '/');
    let owner = parts.next().unwrap_or("").trim();
    let name = parts.next().unwrap_or("").trim();
    if owner.is_empty() || name.is_empty() || !repo.contains('/') {
        return Err(format!("\"{repo}\" is not owner/repo ({ENV_REPO})"));
    }
    Ok((repo, token))
}

async fn post_issue(
    repo: &str,
    token: &str,
    title: &str,
    body: &str,
) -> Result<(String, u64), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))?;
    let response = client
        .post(format!("https://api.github.com/repos/{repo}/issues"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(
            "User-Agent",
            format!("thedorey/{}", env!("CARGO_PKG_VERSION")),
        )
        .header("Content-Type", "application/json")
        // `.json()` needs reqwest's `json` feature; serde_json is already here.
        .body(
            serde_json::to_string(&json!({ "title": title, "body": body }))
                .map_err(|e| format!("serialize issue: {e}"))?,
        )
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {e}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = text.chars().take(400).collect();
        return Err(format!("GitHub {}: {snippet}", status.as_u16()));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("GitHub answered something that is not JSON: {e}"))?;
    let url = value
        .get("html_url")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub answer carried no html_url".to_string())?;
    let number = value.get("number").and_then(Value::as_u64).unwrap_or(0);
    Ok((url.to_string(), number))
}

// ---------------------------------------------------------------------------
// Local bundle
// ---------------------------------------------------------------------------

fn defects_dir(app_data: &Path) -> PathBuf {
    app_data.join("defects")
}

fn load_index(app_data: &Path) -> Index {
    std::fs::read_to_string(defects_dir(app_data).join(INDEX_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<Index>(&raw).ok())
        .unwrap_or_default()
}

fn save_index(app_data: &Path, index: &Index) -> Result<(), String> {
    let dir = defects_dir(app_data);
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let body = serde_json::to_vec_pretty(index).map_err(|e| e.to_string())?;
    let path = dir.join(INDEX_FILE);
    let temp = dir.join(format!("{INDEX_FILE}.part"));
    std::fs::write(&temp, body).map_err(|e| format!("write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("write {}: {e}", path.display()))
}

fn write_report(app_data: &Path, id: &str, title: &str, body: &str) -> Result<PathBuf, String> {
    let dir = defects_dir(app_data);
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let short: String = id.chars().take(12).collect();
    let slug: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(50)
        .collect();
    let slug = slug.trim_matches('-').to_string();
    let path = dir.join(format!("{short}-{slug}.md"));
    std::fs::write(&path, body).map_err(|e| format!("write {}: {e}", path.display()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, status: Option<&str>) -> LibraryRecording {
        LibraryRecording {
            file_path: format!("/recordings/{name}"),
            kind: "iptv".into(),
            title: Some("Bull".into()),
            channel: Some("ION Plus".into()),
            started_at: "2026-10-20T12:00:00Z".into(),
            duration_seconds: Some(3600),
            size_bytes: Some(2 * 1_048_576),
            container: Some("mp4".into()),
            status: status.map(str::to_string),
            error: Some("no signal".into()),
            genre: None,
        }
    }

    #[test]
    fn only_failures_are_picked_unless_a_file_is_named() {
        let rows = || {
            vec![
                row("Good_1.mp4", Some("completed")),
                row("Cut_2.mp4", Some("interrupted")),
                row("Broken_3.mp4", Some("failed")),
            ]
        };
        let picked = select(rows(), &Request::default());
        assert_eq!(picked.len(), 1);
        assert!(picked[0].file_path.ends_with("Broken_3.mp4"));

        // A named file is reported whatever the watcher said about it.
        let picked = select(
            rows(),
            &Request {
                file: Some("cut_2".into()),
                ..Default::default()
            },
        );
        assert_eq!(picked.len(), 1);
        assert!(picked[0].file_path.ends_with("Cut_2.mp4"));
    }

    #[test]
    fn the_id_is_stable_per_capture_and_failure() {
        let capture = row("Broken_3.mp4", Some("failed"));
        let first = defect_id(&capture, None);
        let second = defect_id(&capture, None);
        assert_eq!(first, second, "same capture, same failure, same issue");

        let mut other = row("Broken_3.mp4", Some("failed"));
        other.error = Some("disk full".into());
        assert_ne!(
            defect_id(&other, None),
            first,
            "a different cause is a different defect"
        );
    }

    #[test]
    fn the_body_carries_the_facts_a_fix_needs() {
        let capture = row("Broken_3.mp4", Some("failed"));
        let body = defect_body(
            &capture,
            Path::new("/recordings/Broken_3.mp4"),
            None,
            Some(&("Broken_3.err.log".into(), "Immediate exit requested".into())),
            Some("happens every time on this station"),
        );
        assert!(body.contains("Broken_3.err.log"), "{body}");
        assert!(body.contains("Immediate exit requested"), "{body}");
        assert!(body.contains("2026-10-20T12:00:00Z"), "when it aired");
        assert!(body.contains(env!("CARGO_PKG_VERSION")), "app version");
        assert!(body.contains("happens every time"), "the reporter's note");
    }

    /// A defect states what broke before it shows the evidence, and the same
    /// finding is never printed twice: a post-mortem written with no model is
    /// the rules' own sentence, which the section above already carries.
    #[test]
    fn the_body_states_the_known_cause_once_and_before_the_log() {
        let mut capture = row("Broken_3.mp4", Some("failed"));
        capture.error = Some("Output file does not contain any stream".into());
        let log = (
            "Broken_3.err.log".to_string(),
            "Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'".to_string(),
        );
        let rules_only = AutoDiagnosis {
            diagnosis: "Likely cause: The capture forced the AAC-only aac_adtstoasc filter onto\n'ac3' audio.".into(),
            log_excerpt: None,
            log_source: None,
            model: None,
            generated_ms: 1,
            kind: "capture".into(),
            error: capture.error.clone(),
        };

        let body = defect_body(
            &capture,
            Path::new("/recordings/Broken_3.mp4"),
            Some(&rules_only),
            Some(&log),
            None,
        );
        let cause_at = body.find("## Known cause").expect("the rules' section");
        let log_at = body.find("## Capture log").expect("the log section");
        assert!(cause_at < log_at, "the cause answers before the evidence:\n{body}");
        assert!(body.contains("AAC-only"), "the mechanism, not just the row: {body}");
        assert!(body.contains("argument bug in the recorder"), "whose fault: {body}");
        assert!(
            !body.contains("## Stored diagnosis"),
            "a model-less record is the same finding, not a second one:\n{body}"
        );

        // A MODEL's own reading is added — it may have found something the
        // table could not name.
        let mut model = rules_only.clone();
        model.model = Some("ornith:latest".into());
        model.diagnosis = "Likely cause: the feed rotated its token.".into();
        let body = defect_body(
            &capture,
            Path::new("/recordings/Broken_3.mp4"),
            Some(&model),
            Some(&log),
            None,
        );
        assert!(body.contains("## Stored diagnosis"), "{body}");
        assert!(body.contains("the feed rotated its token"), "{body}");

        // Nothing recognised, nothing stored: no empty section is invented.
        let body = defect_body(
            &row("Quiet_4.mp4", Some("failed")),
            Path::new("/recordings/Quiet_4.mp4"),
            None,
            None,
            None,
        );
        assert!(!body.contains("## Known cause"), "{body}");
    }

    #[test]
    fn a_report_is_written_once_and_the_index_remembers_the_issue() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-defects-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let id = "abcdef0123456789";
        let path = write_report(&dir, id, "[recording failure] Bull on ION Plus", "body").unwrap();
        assert!(path.is_file());
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("abcdef012345-"));

        let mut index = Index::default();
        index.reports.insert(
            id.to_string(),
            Filed {
                file: "Broken_3.mp4".into(),
                local_path: path.to_string_lossy().into_owned(),
                issue_url: Some("https://github.com/o/r/issues/7".into()),
                issue_number: Some(7),
                at_ms: 1,
            },
        );
        save_index(&dir, &index).unwrap();
        let restored = load_index(&dir);
        assert_eq!(
            restored.reports[id].issue_url.as_deref(),
            Some("https://github.com/o/r/issues/7")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_repo_that_is_not_owner_slash_name_is_refused() {
        // The environment is process-wide: set, check, restore.
        let old_repo = std::env::var(ENV_REPO).ok();
        let old_token = std::env::var(ENV_TOKEN).ok();
        std::env::set_var(ENV_REPO, "just-a-name");
        std::env::set_var(ENV_TOKEN, "t");
        let err = github_target().unwrap_err();
        assert!(err.contains("owner/repo"), "{err}");
        std::env::set_var(ENV_REPO, "derek/thedorey");
        assert_eq!(github_target().unwrap().0, "derek/thedorey");
        match old_repo {
            Some(value) => std::env::set_var(ENV_REPO, value),
            None => std::env::remove_var(ENV_REPO),
        }
        match old_token {
            Some(value) => std::env::set_var(ENV_TOKEN, value),
            None => std::env::remove_var(ENV_TOKEN),
        }
    }
}
