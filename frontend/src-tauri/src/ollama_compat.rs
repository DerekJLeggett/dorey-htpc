//! OpenAI-compatible wire for the local-AI client.
//!
//! Everything above `ollama.rs` is written against Ollama's own API, and that
//! stays the default backend. A `llama-server` (llama.cpp) does not serve it:
//! measured on b1-186eab1 (bench 2026-11-05), EVERY `/api/*` route answers 404 —
//! `/api/version`, `/api/tags`, `/api/ps`, `/api/show`, `/api/embed` and
//! `/api/chat` — while `/v1/chat/completions`, `/v1/models` and
//! `/v1/embeddings` work. About's "Ollama host" may point at one (a GPU box, or
//! the bench's own llama.cpp build), so this module translates both directions:
//! the request is built from the Ollama body the caller already composes, and
//! the answer is reshaped into the `/api/chat` response every caller parses.
//!
//! Detection is one cached probe of `/api/version`: 404 means an OpenAI-shaped
//! server. Anything else — including a connection error — keeps Ollama
//! behaviour, so a stopped server is still reported as unreachable instead of
//! silently changing wire format. `THEDOREY_OLLAMA_API=openai|ollama` pins it,
//! and a base URL ending in `/v1` is taken as the same statement.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiKind {
    Ollama,
    OpenAi,
}

/// `THEDOREY_OLLAMA_API` as a kind (`None` = learn it from the host).
pub fn parse_api_kind(raw: Option<&str>) -> Option<ApiKind> {
    match raw.map(|value| value.trim().to_ascii_lowercase()).as_deref() {
        Some("openai") | Some("llama.cpp") | Some("llamacpp") | Some("v1") => Some(ApiKind::OpenAi),
        Some("ollama") => Some(ApiKind::Ollama),
        _ => None,
    }
}

fn forced_api_kind() -> Option<ApiKind> {
    parse_api_kind(std::env::var("THEDOREY_OLLAMA_API").ok().as_deref())
}

fn kind_cache() -> &'static Mutex<BTreeMap<String, ApiKind>> {
    static SLOT: OnceLock<Mutex<BTreeMap<String, ApiKind>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// The wire already known for `base`: pinned by the env var or a `/v1` base,
/// else learned from an earlier 404. `None` means "try Ollama first" — the
/// default backend, and the case that must cost nothing extra.
pub fn known_kind_for(base: &str) -> Option<ApiKind> {
    if let Some(kind) = forced_api_kind() {
        return Some(kind);
    }
    let base = base.trim_end_matches('/');
    if base.ends_with("/v1") {
        return Some(ApiKind::OpenAi);
    }
    kind_cache()
        .lock()
        .ok()
        .and_then(|map| map.get(base).copied())
}

/// Learn a host's wire for the rest of the process. Called from the 404 path,
/// so the cost is one wasted request per host rather than a probe before every
/// call — a real Ollama sees exactly the requests it always did.
pub fn remember_kind(base: &str, kind: ApiKind) {
    let base = base.trim_end_matches('/').to_string();
    if let Ok(mut map) = kind_cache().lock() {
        map.insert(base, kind);
    }
}

pub fn is_openai(base: &str) -> bool {
    known_kind_for(base) == Some(ApiKind::OpenAi)
}

/// Does this error say the host has no Ollama API at all?
///
/// llama.cpp answers `{"error":{"message":"File not found"}}` with a 404 for
/// every `/api/*` route; a Go/nginx 404 is plain `404 page not found`. A 404
/// that says something else (a model name, say) is NOT this and is left alone.
pub fn missing_api_error(error: &str) -> bool {
    let lowered = error.to_ascii_lowercase();
    if !lowered.contains("http 404") {
        return false;
    }
    // "model 'x' not found" is a MISSING MODEL on a host that does speak the
    // Ollama API — the retry ladder's own case, never a different wire.
    if lowered.contains("model") {
        return false;
    }
    lowered.contains("not found") || lowered.contains("404 page") || lowered.contains("no route")
}

/// The base a `/v1/...` path hangs off, whether or not the user typed `/v1`.
pub fn openai_base(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    let trimmed = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    trimmed.trim_end_matches('/').to_string()
}

/// Byte offsets stay valid because `to_ascii_lowercase` never changes a byte
/// length (non-ASCII passes through untouched), so the search below can index
/// the original string.
fn find_ci(haystack: &str, needle: &str) -> Option<usize> {
    haystack
        .to_ascii_lowercase()
        .find(&needle.to_ascii_lowercase())
}

/// Remove a model's thinking block from an answer.
///
/// LFM2.5 wraps its reasoning in `<Think>…</Think>`, and a budgeted or
/// pre-closed block still arrives with the tags in `content` (measured
/// 2026-11-05: with `--reasoning-budget 0` a valid JSON answer came back
/// prefixed by a literal `<Think>`, which is enough to fail `jq -e .title`).
/// The app feeds these answers to JSON parsers and to the speakers, so the tags
/// and the reasoning are noise. An unterminated block is treated as the whole
/// tail: nothing usable follows it.
pub fn strip_think(text: &str) -> String {
    // Spelled in pieces on purpose: the needles are LFM2.5's `<Think>` and
    // `</Think>`, and a whole-literal copy has been silently rewritten once.
    const OPEN: &str = concat!("<", "Think>");
    const CLOSE: &str = concat!("</", "Think>");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = find_ci(rest, OPEN) {
        out.push_str(&rest[..start]);
        let after = &rest[start + OPEN.len()..];
        match find_ci(after, CLOSE) {
            Some(end) => rest = &after[end + CLOSE.len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// One message in Ollama's shape → OpenAI's. Base64 `images` become
/// `image_url` data URIs, which is how an OpenAI-compatible vision server takes
/// an inline picture; the tool loop's assistant call is re-emitted with its
/// arguments as the JSON STRING this wire wants.
fn openai_message(message: &Value) -> Value {
    let role = message
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("user");
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("");
    let images: Vec<&str> = message
        .get("images")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut out = if images.is_empty() {
        json!({ "role": role, "content": content })
    } else {
        let mut parts = vec![json!({ "type": "text", "text": content })];
        for image in images {
            parts.push(json!({
                "type": "image_url",
                "image_url": { "url": format!("data:image/png;base64,{image}") }
            }));
        }
        json!({ "role": role, "content": parts })
    };
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        let mapped: Vec<Value> = calls
            .iter()
            .filter_map(|call| {
                let function = call.get("function")?;
                let name = function.get("name")?.as_str()?;
                let arguments = match function.get("arguments") {
                    Some(Value::String(raw)) => raw.clone(),
                    Some(other) => other.to_string(),
                    None => "{}".to_string(),
                };
                // The id is preserved from the answer that produced the call,
                // so a server can match the tool result back to its call.
                let id = call.get("id").and_then(Value::as_str).unwrap_or("call_0");
                Some(json!({
                    "id": id,
                    "type": "function",
                    "function": { "name": name, "arguments": arguments },
                }))
            })
            .collect();
        if !mapped.is_empty() {
            out["tool_calls"] = json!(mapped);
        }
    }
    if role == "tool" {
        if let Some(id) = message.get("tool_call_id").and_then(Value::as_str) {
            out["tool_call_id"] = json!(id);
        }
    }
    out
}

/// The Ollama request body a caller composed → this wire's body.
///
/// `num_ctx` is deliberately not forwarded: on this wire it is a SERVER flag
/// (`llama-server -c`), not a request field. Everything else maps one-to-one,
/// and `think: false` becomes the chat-template switch, which is the
/// request-level equivalent of `--reasoning-budget 0`.
pub fn chat_body(body: &Value) -> Value {
    let messages: Vec<Value> = body
        .get("messages")
        .and_then(Value::as_array)
        .map(|list| list.iter().map(openai_message).collect())
        .unwrap_or_default();
    let mut out = json!({
        "model": body.get("model").cloned().unwrap_or_else(|| json!("")),
        "messages": messages,
        "stream": false,
    });
    let options = body.get("options").cloned().unwrap_or_else(|| json!({}));
    for (from, to) in [
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("seed", "seed"),
    ] {
        if let Some(value) = options.get(from) {
            out[to] = value.clone();
        }
    }
    if let Some(value) = options.get("num_predict") {
        out["max_tokens"] = value.clone();
    }
    if let Some(value) = options.get("stop") {
        out["stop"] = value.clone();
    }
    match body.get("format") {
        Some(Value::String(kind)) if kind == "json" => {
            out["response_format"] = json!({ "type": "json_object" });
        }
        Some(schema @ Value::Object(_)) => {
            out["response_format"] = json!({ "type": "json_schema", "json_schema": schema });
        }
        _ => {}
    }
    if let Some(tools) = body.get("tools") {
        out["tools"] = tools.clone();
        out["tool_choice"] = json!("auto");
    }
    // MEASURED on llama.cpp b1-186eab1: `chat_template_kwargs.enable_thinking=
    // false` answers directly, while `reasoning_effort: "none"` still spent the
    // whole budget thinking and returned EMPTY content. Servers that do not
    // know the field ignore it.
    if body.get("think").and_then(Value::as_bool) == Some(false) {
        out["chat_template_kwargs"] = json!({ "enable_thinking": false });
    }
    out
}

/// This wire's answer → the `/api/chat` document `parse_chat_content` and
/// `parse_tool_turn` already read.
pub fn chat_response(body: &str) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(body).map_err(|e| format!("openai response not JSON: {e}"))?;
    if let Some(error) = value.get("error") {
        let detail = error
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| error.as_str())
            .unwrap_or("no detail");
        return Err(format!("ollama error: {detail}"));
    }
    let Some(choice) = value.pointer("/choices/0") else {
        return Err("openai response has no choices".into());
    };
    let message = choice
        .get("message")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let content = match message.get("content") {
        Some(Value::String(text)) => strip_think(text),
        Some(Value::Array(parts)) => {
            let joined: String = parts
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("");
            strip_think(&joined)
        }
        _ => String::new(),
    };
    let mut out_message = json!({ "role": "assistant", "content": content });
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        let mapped: Vec<Value> = calls
            .iter()
            .filter_map(|call| {
                let function = call.get("function")?;
                let name = function.get("name")?.as_str()?;
                // This wire sends the arguments as a JSON string; the Ollama
                // shape — and every caller in this crate — wants an object.
                let arguments = match function.get("arguments") {
                    Some(Value::String(raw)) => serde_json::from_str::<Value>(&strip_think(raw))
                        .unwrap_or_else(|_| Value::String(strip_think(raw))),
                    Some(other) => other.clone(),
                    None => json!({}),
                };
                let mut mapped_call = json!({
                    "function": { "name": name, "arguments": arguments }
                });
                if let Some(id) = call.get("id").and_then(Value::as_str) {
                    mapped_call["id"] = json!(id);
                }
                Some(mapped_call)
            })
            .collect();
        if !mapped.is_empty() {
            out_message["tool_calls"] = json!(mapped);
        }
    }
    let thinking = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
        .map(strip_think)
        .filter(|text| !text.is_empty());
    if let Some(thinking) = thinking {
        out_message["thinking"] = json!(thinking);
    }
    Ok(json!({
        "message": out_message,
        "done": true,
        "prompt_eval_count": value.pointer("/usage/prompt_tokens").and_then(Value::as_u64),
        "eval_count": value.pointer("/usage/completion_tokens").and_then(Value::as_u64),
    })
    .to_string())
}

fn error_text(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value.get("error").and_then(|error| {
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| error.as_str().map(str::to_string))
            })
        })
        .unwrap_or_else(|| body.trim().to_string());
    let detail: String = detail.trim().chars().take(400).collect();
    if detail.is_empty() {
        format!("ollama error: HTTP {status}")
    } else {
        format!("ollama error: HTTP {status}: {detail}")
    }
}

fn http_client(timeout: Duration) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// One non-streaming chat turn against an OpenAI-compatible host.
pub fn post_chat(base: &str, body: &Value, timeout: Duration) -> Result<String, String> {
    let resp = http_client(timeout)?
        .post(format!("{}/v1/chat/completions", openai_base(base)))
        .header("Content-Type", "application/json")
        .body(chat_body(body).to_string())
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                format!("ollama timeout: {e}")
            } else {
                format!("ollama unreachable: {e}")
            }
        })?;
    let status = resp.status();
    let text = resp.text().map_err(|e| format!("ollama read: {e}"))?;
    if !status.is_success() {
        return Err(error_text(status.as_u16(), &text));
    }
    chat_response(&text)
}

/// `/v1/models` as Ollama's `/api/tags` document.
///
/// An OpenAI-compatible server publishes no capability list, and this app's
/// routing is capability-driven. `completion` is certain; `tools` is what every
/// server this app targets (llama.cpp `--jinja`, vLLM, LM Studio) serves, and
/// declaring it keeps the voice/MCP jobs from being routed to a different model
/// that is not on this host at all. `vision` and `embedding` stay out: those
/// need an explicit pin, and a wrong claim there fails at the request rather
/// than at the routing.
pub fn models_as_tags(base: &str) -> Result<String, String> {
    let resp = http_client(Duration::from_secs(5))?
        .get(format!("{}/v1/models", openai_base(base)))
        .send()
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    let body = resp.text().map_err(|e| e.to_string())?;
    let value: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let rows: Vec<Value> = value
        .get("data")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let id = row.get("id").and_then(Value::as_str)?;
                    Some(json!({
                        "name": id,
                        "model": id,
                        "size": 0,
                        "details": {
                            "family": "",
                            "parameter_size": "",
                            "quantization_level": "",
                            "context_length": 0
                        },
                        "capabilities": ["completion", "tools"]
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "models": rows }).to_string())
}

/// `/v1/embeddings` → the vector list `ollama::embed` returns.
pub fn parse_embeddings(body: &str, expected: usize) -> Result<Vec<Vec<f32>>, String> {
    #[derive(serde::Deserialize)]
    struct Row {
        embedding: Vec<f32>,
    }
    #[derive(serde::Deserialize)]
    struct Response {
        data: Vec<Row>,
    }
    let parsed: Response =
        serde_json::from_str(body).map_err(|e| format!("embedding response not JSON: {e}"))?;
    if parsed.data.len() != expected {
        return Err(format!(
            "embedding count mismatch: asked {expected}, got {}",
            parsed.data.len()
        ));
    }
    let vectors: Vec<Vec<f32>> = parsed.data.into_iter().map(|row| row.embedding).collect();
    if vectors.iter().any(|v| v.is_empty()) {
        return Err("embedding model returned an empty vector".into());
    }
    Ok(vectors)
}

pub fn embed(texts: &[String], model: &str) -> Result<Vec<Vec<f32>>, String> {
    let body = json!({ "model": model, "input": texts });
    let resp = http_client(Duration::from_secs(180))?
        .post(format!(
            "{}/v1/embeddings",
            openai_base(&crate::ollama::base_url())
        ))
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .map_err(|e| format!("ollama unreachable: {e}"))?;
    let status = resp.status();
    let text = resp.text().map_err(|e| format!("ollama read: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "embedding model '{model}' unavailable: {}",
            error_text(status.as_u16(), &text)
        ));
    }
    parse_embeddings(&text, texts.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Captured verbatim from llama-server b1-186eab1, 2026-11-05.
    const TOOL_REPLY: &str = r#"{"choices":[{"finish_reason":"tool_calls","index":0,"message":{"role":"assistant","content":"","reasoning_content":"The user wants to play a country music station.\n","tool_calls":[{"type":"function","function":{"name":"play_radio","arguments":"{\"tag\":\"country\"}"},"id":"cHSGML46bY3RueiogqMOswajJEPMXZ8R"}]}}],"usage":{"completion_tokens":41,"prompt_tokens":165,"total_tokens":206}}"#;

    #[test]
    fn think_blocks_are_stripped_from_an_answer() {
        assert_eq!(
            strip_think("<Think>\nreasoning here\n</Think>\n{\"a\":1}"),
            "{\"a\":1}"
        );
        assert_eq!(strip_think("plain answer"), "plain answer");
        assert_eq!(strip_think("<Think>cut off mid-sentence"), "");
        assert_eq!(strip_think("<THINK>hidden</Think> done"), "done");
    }

    #[test]
    fn an_openai_tool_call_becomes_the_ollama_message_the_loop_parses() {
        let ollama = chat_response(TOOL_REPLY).unwrap();
        let turn = crate::ollama::parse_tool_turn(&ollama).unwrap();
        assert_eq!(turn.tool_calls.len(), 1);
        assert_eq!(turn.tool_calls[0].function.name, "play_radio");
        assert_eq!(
            turn.tool_calls[0]
                .function
                .arguments
                .as_ref()
                .and_then(|args| args.get("tag"))
                .and_then(Value::as_str),
            Some("country")
        );
        // Thinking travels beside the answer, never inside it.
        assert_eq!(turn.content, "");
        assert_eq!(
            turn.thinking.as_deref(),
            Some("The user wants to play a country music station.")
        );
        // The call's id survives, so the tool result can be matched to it.
        let replay = chat_body(&json!({
            "model": "m",
            "messages": [turn.raw_message.clone(), { "role": "tool", "content": "ok", "tool_call_id": "cHSGML46bY3RueiogqMOswajJEPMXZ8R" }]
        }));
        assert_eq!(replay["messages"][0]["tool_calls"][0]["id"], "cHSGML46bY3RueiogqMOswajJEPMXZ8R");
        assert_eq!(
            replay["messages"][0]["tool_calls"][0]["function"]["arguments"],
            "{\"tag\":\"country\"}"
        );
        assert_eq!(
            replay["messages"][1]["tool_call_id"],
            "cHSGML46bY3RueiogqMOswajJEPMXZ8R"
        );
    }

    #[test]
    fn the_request_body_maps_options_json_mode_and_tools() {
        let ollama = json!({
            "model": "lfm2.5-8b-a1b",
            "stream": false,
            "think": false,
            "messages": [
                { "role": "system", "content": "system" },
                { "role": "user", "content": "user" }
            ],
            "options": { "num_ctx": 8192, "temperature": 0, "num_predict": 250 },
            "format": "json",
            "tools": [{ "type": "function", "function": { "name": "navigate" } }]
        });
        let openai = chat_body(&ollama);
        assert_eq!(openai["model"], "lfm2.5-8b-a1b");
        assert_eq!(openai["messages"][0]["role"], "system");
        assert_eq!(openai["response_format"]["type"], "json_object");
        assert_eq!(openai["temperature"].as_f64(), Some(0.0));
        assert_eq!(openai["max_tokens"], 250);
        assert_eq!(openai["stream"], false);
        assert_eq!(openai["tool_choice"], "auto");
        assert_eq!(openai["tools"][0]["function"]["name"], "navigate");
        // `num_ctx` is a server flag on this wire, never a request field.
        assert!(openai.get("num_ctx").is_none());
        assert_eq!(openai["chat_template_kwargs"]["enable_thinking"], false);
    }

    #[test]
    fn images_become_image_url_parts() {
        let mapped = openai_message(&json!({
            "role": "user",
            "content": "what is this",
            "images": ["QUJD"]
        }));
        assert_eq!(mapped["content"][0]["type"], "text");
        assert_eq!(
            mapped["content"][1]["image_url"]["url"],
            "data:image/png;base64,QUJD"
        );
    }

    #[test]
    fn a_plain_answer_with_no_choices_is_an_error() {
        assert!(chat_response(r#"{"error":{"message":"model 'x' not found"}}"#)
            .unwrap_err()
            .contains("not found"));
        assert!(chat_response("{}").is_err());
    }

    #[test]
    fn openai_vectors_and_models_read_back_as_ollama_documents() {
        let vectors =
            parse_embeddings(r#"{"data":[{"embedding":[0.1,0.2]},{"embedding":[0.3,0.4]}]}"#, 2)
                .unwrap();
        assert_eq!(vectors.len(), 2);
        assert!((vectors[1][0] - 0.3).abs() < 1e-6);
        assert!(parse_embeddings(r#"{"data":[{"embedding":[0.1]}]}"#, 2).is_err());

        let tags = r#"{"models":[{"name":"lfm2.5-8b-a1b","model":"lfm2.5-8b-a1b","size":0,"details":{"family":"","parameter_size":"","quantization_level":"","context_length":0},"capabilities":["completion","tools"]}]}"#;
        let parsed = crate::ollama_fit::parse_tags(tags, &[]);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "lfm2.5-8b-a1b");
        assert!(parsed[0].installed);
        assert!(parsed[0].capabilities.iter().any(|cap| cap == "tools"));
    }

    #[test]
    fn the_api_kind_is_pinned_by_name_and_by_a_v1_suffix() {
        assert_eq!(parse_api_kind(Some("openai")), Some(ApiKind::OpenAi));
        assert_eq!(parse_api_kind(Some(" Llama.cpp ")), Some(ApiKind::OpenAi));
        assert_eq!(parse_api_kind(Some("ollama")), Some(ApiKind::Ollama));
        assert_eq!(parse_api_kind(None), None);
        assert_eq!(parse_api_kind(Some("something-else")), None);
        assert!(missing_api_error(
            "ollama error: HTTP 404: {\"error\":{\"message\":\"File not found\"}}"
        ));
        assert!(missing_api_error("ollama error: HTTP 404: 404 page not found"));
        assert!(!missing_api_error("ollama error: HTTP 500: boom"));
        assert!(!missing_api_error("ollama error: HTTP 404: model 'x' not found"));
        assert_eq!(openai_base("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080");
        assert_eq!(openai_base("http://box:11434"), "http://box:11434");
    }
}
