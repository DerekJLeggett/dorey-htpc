// Which Ollama model should do a job on THIS machine.
//
// The recommendation is not limited to what is already pulled: a bundled
// catalogue of registry models (CANDIDATES) is scored with the same hardware
// budget, so a box that has no model for a task gets a named, pullable
// suggestion instead of "pull one yourself". Nothing pulls during a report;
// `ensure_task_model` starts at most one background download when a task has
// no installed model, and the About page can download a pick explicitly.
//
// Until the About screen (or `THEDOREY_OLLAMA_MODEL`) says otherwise, the
// app-wide model comes from `ollama::default_model()`.
//
// The spine is Ollama's own metadata, never a model-name table:
//   /api/tags   size, parameter_size, quantization_level, context_length and
//               capabilities (completion | tools | vision | embedding | ...)
//   /api/ps     size_vram for whatever is already loaded — the real footprint
//   /api/show   GGUF geometry (block_count, head_count_kv, embedding_length)
//               for a KV-cache estimate on models that are not loaded
//
// Hardware comes from the OS (nvidia-smi, amdgpu sysfs, sysctl/WMI). A model
// "fits" when `weights x 1.15 + KV(ctx)` stays inside the GPU's VRAM minus a
// desktop reserve: spilling into shared memory is what makes a load slow, and
// a churning model load is exactly what the Blackwell flash-attention crash
// follows (see AGENTS.md).

use std::time::Duration;

use serde::Serialize;

/// A desktop compositor + driver + browser tab still needs VRAM. Strict fit
/// (default) means a model that would spill is never recommended.
const DESKTOP_RESERVE_MB: u64 = 1024;

/// Runtime buffers (compute graph, logits, scratch) on top of the weights.
/// Measured conservatively: Ollama reports more than the file size once a
/// model is loaded.
const RUNTIME_OVERHEAD: f64 = 1.15;

/// Below this many parameters a "fast" pick is not worth its error rate.
const MIN_USEFUL_PARAMS: f32 = 3.0;

/// A CPU has no VRAM to hide a model in: decode speed follows the weights, and
/// the app's own whisper/ffmpeg work shares the same cores, so a model that
/// merely fits in RAM can still be unusable. Measured on the 6-core bench box
/// (no GPU, 16 GB): llama3.1:8b decoded 15 tokens in 48 s (0.3 tok/s) while a
/// capture and a transcript ran, where qwen3:4b stays interactive. ~0.75B per
/// core is the cap that keeps a pick inside real time there and still allows
/// a 12B on a 16-core server.
const CPU_PARAMS_PER_CORE: f32 = 0.75;

/// Ollama's CPU inference does not just mmap the weights: it REPACKS most of
/// them into an anonymous buffer, which cannot be paged out. Measured on
/// `qwen3:30b` Q4 (19.0 GB) on the 16 GB bench box, 2026-11-10:
/// `CPU model buffer size = 4258.84 MiB` and `CPU_REPACK model buffer size =
/// 13432.50 MiB` — 17.7 GiB resident — and the load then died
/// (`POST /api/chat 500` after 5m30s, twice, with 0.14 GiB free). So on a
/// CPU-only machine the budget is what fits in RAM, and a model over it fails
/// to LOAD instead of running slowly.
const CPU_REPACK_SHARE: f64 = 0.75;

/// The family a tag belongs to (`qwen3:30b` -> `qwen3`, `lfm2.5-8b-a1b` ->
/// `lfm2.5`), so the report can name the smaller model of the SAME family an
/// over-budget pick would need.
///
/// A size in the NAME is part of the VARIANT, not the family: media-box's own shelf
/// holds `lfm2.5-8b-a1b`, `lfm2.5-8b-nothink` and `lfm2.5-1.2b`, and reading the
/// prefix up to the colon made each variant a family of its own — so the note
/// told the box no smaller model was installed while its 1.2B sibling sat right
/// there (bench 2026-11-10). The `-<n>b` token and the variant marker after it
/// are therefore cut off, while a context tag is untouched (`qwen2.5-coder-8k`
/// is not a parameter count).
fn family(name: &str) -> &str {
    let base = name.split([':', '/']).next().unwrap_or(name);
    let bytes = base.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'-' && bytes[i + 1].is_ascii_digit() {
            let mut end = i + 1;
            while end < bytes.len() && (bytes[end].is_ascii_digit() || bytes[end] == b'.') {
                end += 1;
            }
            let size_suffix = end < bytes.len()
                && (bytes[end] == b'b' || bytes[end] == b'B')
                && (end + 1 == bytes.len() || bytes[end + 1] == b'-');
            if size_suffix {
                return &base[..i];
            }
        }
        i += 1;
    }
    base
}

/// How much of a CPU-resident model Ollama must hold repacked (and therefore
/// unpaged). Only used for wording: `estimate_mb` already counts the whole
/// footprint, and this says which part of it cannot be swapped out.
fn repack_mb(model: &FitModel) -> u64 {
    (model.size_mb as f64 * CPU_REPACK_SHARE).round() as u64
}

/// The largest SMALLER model of the same family that this machine can serve.
///
/// "Pull something smaller" is useless unnamed: the catalogue may hold a 4B
/// sibling of a 30B that cannot load here (bench 2026-11-10), and that sibling
/// is the one the user can actually adopt. A sibling that is itself over budget
/// never qualifies — pointing at a model that also fails to load is not an
/// answer. `cap` is the CPU speed budget the refusal was about: when a pick is
/// rejected for being too big to decode in time, the sibling offered has to be
/// one this machine can actually keep up with, or the advice repeats the
/// problem one size down.
fn smaller_sibling<'a>(
    model: &FitModel,
    models: &'a [FitModel],
    budget_mb: u64,
    ctx: u32,
    cap: Option<f32>,
) -> Option<&'a FitModel> {
    models
        .iter()
        .filter(|m| m.name != model.name)
        .filter(|m| family(&m.name) == family(&model.name))
        .filter(|m| m.size_mb < model.size_mb)
        .filter(|m| estimate_mb(m, ctx) <= budget_mb)
        .filter(|m| match (cap, m.params_b) {
            (Some(limit), Some(params)) => params <= limit + 0.001,
            _ => true,
        })
        .max_by_key(|m| m.size_mb)
}

/// What to ADOPT instead of a model this machine is too slow for: the largest
/// smaller model of the same family, else the largest smaller model that can do
/// the same JOB. The bool says which answer this is (same family or not), so
/// the caller can word the two differently.
///
/// A family with nothing smaller is not a dead end. media-box's shelf holds
/// `llava:7b` as its only vision model, and "No smaller llava model is
/// installed" left a thumbnail job that a smaller IMAGE model elsewhere on the
/// shelf could serve perfectly well (2026-11-10). The fallback compares
/// CAPABILITIES, never names: a text-only model is not an alternative for the
/// vision job, which is the same reason this report picks a model per task at
/// all.
fn smaller_alternative<'a>(
    model: &FitModel,
    models: &'a [FitModel],
    budget_mb: u64,
    ctx: u32,
    cap: Option<f32>,
) -> Option<(&'a FitModel, bool)> {
    if let Some(sibling) = smaller_sibling(model, models, budget_mb, ctx, cap) {
        return Some((sibling, true));
    }
    models
        .iter()
        .filter(|m| m.name != model.name)
        .filter(|m| family(&m.name) != family(&model.name))
        .filter(|m| m.size_mb < model.size_mb)
        .filter(|m| estimate_mb(m, ctx) <= budget_mb)
        .filter(|m| match (cap, m.params_b) {
            (Some(limit), Some(params)) => params <= limit + 0.001,
            _ => true,
        })
        .filter(|m| {
            model
                .capabilities
                .iter()
                .all(|wanted| m.capabilities.iter().any(|has| has == wanted))
        })
        .max_by_key(|m| m.size_mb)
        .map(|m| (m, false))
}

/// Decode speed is cores x clock, and a box whose firmware caps the clock is
/// slower than its core count suggests: the headless server reports
/// `cpuinfo_max_freq` 800 MHz for an i5-9500T (2.2 GHz base), and a 4B model
/// there answered at 0.2 tok/s — far under the 180 s request timeout for even
/// a short summary. The cap therefore scales with the clock too, referenced to
/// a normal 2.5 GHz desktop part.
const CPU_REFERENCE_MHZ: f32 = 2500.0;

/// Largest model a CPU-only box should be *recommended*, by core count and
/// clock. `None` for an unknown clock keeps the core-only behaviour.
fn cpu_param_cap(cores: usize, max_mhz: Option<u32>) -> f32 {
    let clock = max_mhz
        .map(|mhz| (mhz as f32 / CPU_REFERENCE_MHZ).clamp(0.25, 1.0))
        .unwrap_or(1.0);
    (cores as f32 * CPU_PARAMS_PER_CORE * clock).max(MIN_USEFUL_PARAMS)
}

const HTTP_TIMEOUT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// Wire types (camelCase for the About page)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    pub vram_mb: u64,
    /// Apple Silicon (and other shared-memory parts) draw VRAM from RAM.
    pub unified: bool,
    /// What told us: `nvidia-smi`, `amdgpu`, `system_profiler`, `hw.memsize`.
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hardware {
    pub gpus: Vec<Gpu>,
    pub ram_mb: Option<u64>,
    /// `cuda` | `rocm` | `metal` | `cpu`.
    pub backend: String,
    /// Logical cores: a CPU-only box is capped by what it can decode, not just
    /// by what fits in RAM (see `cpu_param_cap`).
    pub cores: usize,
    /// The clock the firmware advertises (`cpuinfo_max_freq` on Linux,
    /// `MaxClockSpeed` on Windows). A capped box — a low-power profile, a
    /// fanless mini PC, a bad BIOS default — decodes far slower than its core
    /// count implies, and this is what says so.
    pub max_mhz: Option<u32>,
}

/// One installed model, with everything needed to place it on this box.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FitModel {
    pub name: String,
    pub size_mb: u64,
    pub params_b: Option<f32>,
    pub quant: String,
    pub context: u32,
    pub capabilities: Vec<String>,
    /// Already pulled on this machine. `false` for a registry candidate: the
    /// estimate is then a documented approximation (see CANDIDATES), and the
    /// UI offers a download.
    pub installed: bool,
    /// Ollama has it resident right now (switching to something else costs a
    /// fresh llama-server load).
    pub loaded: bool,
    /// Ollama's own measurement for a loaded model.
    pub loaded_vram_mb: Option<u64>,
    /// KV-cache bytes per token from the GGUF geometry. `None` when the
    /// model has no `/api/show` (custom import, very old Ollama).
    pub kv_bytes_per_token: Option<u64>,
    /// The CPU-cap sentence for THIS model: set only when it is installed, fits
    /// in RAM and is still too big to decode in time here. It rides the model
    /// rather than the report's flat `notes` so About can print the advice
    /// under the tag it is about — advice to switch tags belongs on the shelf
    /// (2026-11-10).
    pub cap_note: Option<String>,
    /// How long Ollama spent LOADING this tag the last time it did — its own
    /// `load_duration`, measured by a real turn. `None` until this machine has
    /// loaded it once: a switch to an unmeasured tag is simply unknown.
    pub last_load_ms: Option<u64>,
    /// When that measurement was taken (unix ms), so a stale number can be
    /// aged in words rather than presented as today.
    pub last_load_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPick {
    pub task: String,
    pub label: String,
    /// `None` when no model at all (installed or in the catalogue) can do it.
    pub model: Option<String>,
    /// The picked model is already pulled; `false` means it needs a download
    /// (About's Download button, or the background pull when the task runs).
    pub installed: bool,
    pub fits: bool,
    pub estimate_mb: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub hardware: Hardware,
    /// What a model may occupy for the largest fitting context.
    pub budget_mb: u64,
    /// The GPU's (or shared memory's) total, before the reserve.
    pub total_mb: u64,
    /// Model the app currently uses when no task overrides it.
    pub configured: String,
    pub models: Vec<FitModel>,
    pub picks: Vec<TaskPick>,
    /// Machine-level findings worth reading before changing a model.
    pub notes: Vec<String>,
}

// ---------------------------------------------------------------------------
// Tasks: a capability contract, not a model name
// ---------------------------------------------------------------------------

struct TaskSpec {
    task: &'static str,
    label: &'static str,
    caps: &'static [&'static str],
    /// Context we budget the KV cache for (the app pins 16384 on chat).
    ctx: u32,
    /// Below this the model cannot hold the prompt at all.
    min_ctx: u32,
    /// Latency matters more than the last few points of quality.
    latency: bool,
}

const TASKS: &[TaskSpec] = &[
    TaskSpec {
        task: "live",
        label: "Live caption summary / classify / ask",
        caps: &["completion"],
        ctx: 8_192,
        min_ctx: 4_096,
        latency: true,
    },
    TaskSpec {
        task: "analysis",
        label: "Recording summary, tags, briefings, capture diagnosis",
        caps: &["completion"],
        ctx: 16_384,
        min_ctx: 4_096,
        latency: false,
    },
    TaskSpec {
        task: "chapters",
        label: "Podcast chapters (JSON over a transcript digest)",
        caps: &["completion"],
        ctx: 16_384,
        min_ctx: 8_192,
        latency: false,
    },
    TaskSpec {
        task: "tools",
        label: "MCP tool chat",
        caps: &["tools"],
        ctx: 16_384,
        min_ctx: 8_192,
        latency: false,
    },
    TaskSpec {
        task: "vision",
        label: "Thumbnail pick & caption",
        caps: &["vision"],
        ctx: 16_384,
        min_ctx: 4_096,
        latency: false,
    },
    TaskSpec {
        task: "embedding",
        label: "Transcript semantic search",
        caps: &["embedding"],
        ctx: 2_048,
        min_ctx: 512,
        latency: false,
    },
];

// ---------------------------------------------------------------------------
// Registry candidates (models this machine does NOT have yet)
// ---------------------------------------------------------------------------
//
// A recommendation limited to what is already pulled cannot answer "this box
// has no vision model" without telling the user to go shopping. These are
// well-known library models with their published shape, scored by the same
// budget. Sizes are the Q4/F16 payloads the registry serves; KV bytes per
// token is an architecture estimate (dense GQA models sit near 256-300 KiB
// per token; hybrid/SSM models like qwen3.5 are far cheaper), so a candidate
// estimate is honest but approximate — `installed` is false and the reason
// text says "estimate".

struct Candidate {
    name: &'static str,
    size_mb: u64,
    params_b: f32,
    quant: &'static str,
    context: u32,
    caps: &'static [&'static str],
    kv_bytes_per_token: u64,
}

const CANDIDATES: &[Candidate] = &[
    Candidate {
        name: "qwen3:1.7b",
        size_mb: 1_400,
        params_b: 1.7,
        quant: "Q4_K_M",
        context: 32_768,
        caps: &["completion", "tools", "thinking"],
        kv_bytes_per_token: 147_456,
    },
    Candidate {
        name: "qwen3:4b",
        size_mb: 2_600,
        params_b: 4.0,
        quant: "Q4_K_M",
        context: 40_960,
        caps: &["completion", "tools", "thinking"],
        kv_bytes_per_token: 294_912,
    },
    Candidate {
        name: "qwen3:8b",
        size_mb: 5_200,
        params_b: 8.2,
        quant: "Q4_K_M",
        context: 40_960,
        caps: &["completion", "tools", "thinking"],
        kv_bytes_per_token: 294_912,
    },
    Candidate {
        name: "llama3.2:3b",
        size_mb: 2_000,
        params_b: 3.2,
        quant: "Q4_K_M",
        context: 131_072,
        caps: &["completion", "tools"],
        kv_bytes_per_token: 131_072,
    },
    Candidate {
        name: "llama3.1:8b",
        size_mb: 4_900,
        params_b: 8.0,
        quant: "Q4_K_M",
        context: 131_072,
        caps: &["completion", "tools"],
        kv_bytes_per_token: 262_144,
    },
    Candidate {
        name: "gemma3:4b",
        size_mb: 3_300,
        params_b: 4.3,
        quant: "Q4_K_M",
        context: 131_072,
        caps: &["completion", "vision"],
        kv_bytes_per_token: 196_608,
    },
    Candidate {
        name: "qwen2.5vl:7b",
        size_mb: 6_000,
        params_b: 7.6,
        quant: "Q4_K_M",
        context: 32_768,
        caps: &["completion", "vision"],
        kv_bytes_per_token: 229_376,
    },
    Candidate {
        name: "llava:7b",
        size_mb: 4_700,
        params_b: 7.0,
        quant: "Q4_0",
        context: 4_096,
        caps: &["completion", "vision"],
        kv_bytes_per_token: 229_376,
    },
    Candidate {
        name: "nomic-embed-text:v1.5",
        size_mb: 274,
        params_b: 0.137,
        quant: "F16",
        context: 8_192,
        caps: &["embedding"],
        kv_bytes_per_token: 4_096,
    },
    Candidate {
        name: "mxbai-embed-large",
        size_mb: 670,
        params_b: 0.334,
        quant: "F16",
        context: 512,
        caps: &["embedding"],
        kv_bytes_per_token: 4_096,
    },
];

/// Catalogue rows as `FitModel`s flagged `installed: false`.
pub fn candidate_models() -> Vec<FitModel> {
    CANDIDATES
        .iter()
        .map(|c| FitModel {
            name: c.name.to_string(),
            size_mb: c.size_mb,
            params_b: Some(c.params_b),
            quant: c.quant.to_string(),
            context: c.context,
            capabilities: c.caps.iter().map(|c| (*c).to_string()).collect(),
            installed: false,
            loaded: false,
            loaded_vram_mb: None,
            cap_note: None,
            last_load_ms: None,
            last_load_at_ms: None,
            kv_bytes_per_token: Some(c.kv_bytes_per_token),
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/// Probe the machine, ask Ollama what is installed, and rank every task.
pub fn report() -> Result<Report, String> {
    let hardware = probe_hardware();
    let tags = http_get("/api/tags").map_err(|e| format!("ollama unreachable: {e}"))?;
    // `/api/tags` is a few kilobytes and `/api/show` is one small call per
    // model: cheap on an explicit About-page open, far too much per chat.
    let loaded = http_get("/api/ps")
        .map(|body| parse_ps(&body))
        .unwrap_or_default();
    let mut models = parse_tags(&tags, &loaded);
    // Capabilities are on /api/tags in current Ollama; older servers only
    // expose them from /api/show (which is also where the geometry lives).
    for model in &mut models {
        let Ok(show) = http_post("/api/show", &serde_json::json!({ "model": model.name })) else {
            continue;
        };
        if let Some(kv) = parse_show_kv(&show) {
            model.kv_bytes_per_token = Some(kv);
        }
        if model.capabilities.is_empty() {
            model.capabilities = parse_show_capabilities(&show);
        }
    }
    // Registry candidates ride the same list, flagged `installed: false`, so
    // a task with no local model still gets a named, pullable suggestion.
    models.extend(candidate_models());
    let mut report = build_report(hardware, models, crate::ollama::default_model());
    fill_load_times(&mut report, &crate::ollama::load_times());
    Ok(report)
}

/// Attach what a SWITCH to each tag has cost here, from Ollama's own
/// `load_duration` measurements (`ollama::note_load_duration`).
///
/// Pure, and deliberately not a default: a tag this machine has never loaded
/// keeps `None`, because "switching costs a load of unknown length" is a
/// different answer from an invented eight seconds.
pub fn fill_load_times(report: &mut Report, rows: &[crate::ollama::LoadTime]) {
    for model in &mut report.models {
        if let Some(row) = rows.iter().find(|row| row.model == model.name) {
            model.last_load_ms = Some(row.ms);
            model.last_load_at_ms = Some(row.at_ms);
        }
    }
}

/// Best fitting model for one task, cached.
///
/// The voice assistant asks this on every utterance, and a full report probes
/// `nvidia-smi` plus one `/api/show` per model. Ten minutes is short enough
/// to notice an install/uninstall and long enough to never pay twice in a
/// row. `None` (Ollama unreachable, nothing fits, no such task) means the
/// caller should keep its own default.
pub fn recommended_model(task: &str) -> Option<String> {
    let report = cached_report()?;
    report
        .picks
        .iter()
        .find(|pick| pick.task == task && pick.fits && pick.installed && pick.model.is_some())
        .and_then(|pick| pick.model.clone())
}

/// The best INSTALLED model that can serve `task`, other than `exclude`.
///
/// `recommended_model` answers "which model should this task use", so once that
/// model is the one that just timed out the same question returns the same
/// name — the timeout path filtered it out and reported "no smaller model is
/// installed" while a fast general model sat pulled beside it (bench
/// 2026-11-04: a 4.7 GB coder model picked for `analysis` missed every budget
/// while llama3.2:3b was installed and idle). This is the SECOND choice,
/// ranked by the same score, preferring a model Ollama already has resident
/// and skipping anything that would spill.
///
/// The pick is the CHEAPEST capable model, not the best one: this answers a
/// turn that already spent its whole budget, and on this app a switch costs a
/// fresh llama-server load (measured 2026-11-04: 433 s to load llama3.2:3b while
/// another generation held the GPU — the load IS the timeout). So a model
/// Ollama already has resident wins outright; otherwise the smallest footprint
/// that can do the job.
///
/// `None` when nothing else installed can do the job — the caller then has no
/// retry to offer, which is the honest answer.
pub fn fallback_model(task: &str, exclude: &str) -> Option<String> {
    let spec = TASKS.iter().find(|spec| spec.task == task)?;
    let report = cached_report()?;
    let norm = |s: &str| s.trim().trim_end_matches(":latest").to_ascii_lowercase();
    let exclude = norm(exclude);
    let eligible: Vec<&FitModel> = report
        .models
        .iter()
        .filter(|m| m.installed && norm(&m.name) != exclude)
        .filter(|m| {
            spec.caps
                .iter()
                .all(|need| m.capabilities.iter().any(|have| have == need))
                && (m.context == 0 || m.context >= spec.min_ctx)
        })
        .filter(|m| estimate_mb(m, spec.ctx) <= report.budget_mb)
        .collect();
    // Resident first (a switch costs a whole model load), then the smallest
    // footprint, then the better score.
    let chosen = eligible
        .into_iter()
        .min_by(|a, b| {
            b.loaded
                .cmp(&a.loaded)
                .then(estimate_mb(a, spec.ctx).cmp(&estimate_mb(b, spec.ctx)))
                .then(
                    score(*b, spec)
                        .partial_cmp(&score(*a, spec))
                        .unwrap_or(std::cmp::Ordering::Equal),
                )
        })?;
    Some(chosen.name.clone())
}

/// `(task, label)` for every task the router knows, in the order the About
/// screen lists them.
pub fn tasks() -> Vec<(&'static str, &'static str)> {
    TASKS.iter().map(|spec| (spec.task, spec.label)).collect()
}

/// Can `model` serve `task` on this machine? The same contract the picks use:
/// every capability, the minimum context, and the strict VRAM budget.
///
/// Unknown models and an unreachable Ollama answer `true` — an explicit choice
/// (About or env) is trusted unless this report positively knows otherwise.
/// Comparison ignores a `:latest` tag, which `/api/tags` sometimes adds.
pub fn model_can_task(task: &str, model: &str) -> bool {
    let Some(spec) = TASKS.iter().find(|spec| spec.task == task) else {
        return true;
    };
    let Some(report) = cached_report() else {
        return true;
    };
    let same = |a: &str, b: &str| {
        let norm = |s: &str| s.trim().trim_end_matches(":latest").to_ascii_lowercase();
        norm(a) == norm(b)
    };
    let Some(row) = report
        .models
        .iter()
        .find(|m| m.installed && same(&m.name, model))
    else {
        return true;
    };
    spec.caps
        .iter()
        .all(|need| row.capabilities.iter().any(|have| have == need))
        && (row.context == 0 || row.context >= spec.min_ctx)
        && estimate_mb(row, spec.ctx) <= report.budget_mb
}

/// The shared report cache. A `OnceLock` so `invalidate_cache` can reach the
/// same slot the reader uses.
static CACHE_SLOT: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, Report)>>> =
    std::sync::OnceLock::new();

fn cache_slot() -> &'static std::sync::Mutex<Option<(std::time::Instant, Report)>> {
    CACHE_SLOT.get_or_init(|| std::sync::Mutex::new(None))
}

fn cached_report() -> Option<Report> {
    let mut guard = cache_slot().lock().ok()?;
    let stale = guard
        .as_ref()
        .map(|(at, _)| at.elapsed() > Duration::from_secs(600))
        .unwrap_or(true);
    if stale {
        match report() {
            Ok(fresh) => *guard = Some((std::time::Instant::now(), fresh)),
            Err(_) => return None,
        }
    }
    guard.as_ref().map(|(_, report)| report.clone())
}

/// A model just landed (or was removed): the next recommendation must see it.
pub fn invalidate_cache() {
    if let Ok(mut guard) = cache_slot().lock() {
        *guard = None;
    }
}

/// Guarantee a usable model for `task`: return the installed pick, or start a
/// background registry pull of the recommended candidate and return `None`
/// for now. Never blocks a request on a multi-GB download.
pub fn ensure_task_model(task: &str) -> Option<String> {
    let report = cached_report()?;
    let pick = report.picks.iter().find(|pick| pick.task == task)?;
    if pick.installed && pick.fits {
        return pick.model.clone();
    }
    if let Some(model) = pick.model.as_deref() {
        crate::ollama::pull_in_background(model);
    }
    None
}

/// A task some INSTALLED model can attempt, even if that model is over the
/// CPU cap. The cap is advice about speed; a multi-GB pull is a cost, so an
/// over-cap model that works is not "no model for this task" (a 4.5B cap on a
/// 6-core box would otherwise re-download a vision model that is already
/// there in 7B form).
fn installed_can_serve(task: &str, models: &[FitModel]) -> bool {
    let Some(spec) = TASKS.iter().find(|spec| spec.task == task) else {
        return false;
    };
    models.iter().any(|m| {
        m.installed
            && spec
                .caps
                .iter()
                .all(|need| m.capabilities.iter().any(|have| have == need))
            && (m.context == 0 || m.context >= spec.min_ctx)
    })
}

/// Startup backfill: a box with no model for a task gets the recommended one
/// downloaded without anyone opening About. At most two pulls per launch (one
/// at a time), and only models the report says fit — a download that would
/// spill is not worth starting unasked.
pub fn spawn_bootstrap() {
    std::thread::Builder::new()
        .name("ollama-model-bootstrap".into())
        .spawn(|| {
            // Startup owns the disk for a while (reconcile, schedulers).
            std::thread::sleep(Duration::from_secs(120));
            let mut started = 0usize;
            for task in ["tools", "analysis", "embedding", "vision", "chapters"] {
                if started >= 2 {
                    break;
                }
                let Some(report) = cached_report() else {
                    return; // Ollama unreachable — nothing to plan against
                };
                let Some(pick) = report.picks.iter().find(|p| p.task == task) else {
                    continue;
                };
                if pick.installed || !pick.fits || installed_can_serve(task, &report.models) {
                    continue;
                }
                let Some(model) = pick.model.clone() else {
                    continue;
                };
                if !crate::ollama::pull_in_background(&model) {
                    continue;
                }
                started += 1;
                // One download at a time: the next decision waits for this
                // one to land so the following report sees it as installed.
                for _ in 0..720 {
                    if crate::ollama::pulling().is_empty() {
                        break;
                    }
                    std::thread::sleep(Duration::from_secs(10));
                }
                invalidate_cache();
            }
        })
        .ok();
}

fn http_get(path: &str) -> Result<String, String> {
    // The configured host may be an OpenAI-compatible server (llama.cpp,
    // vLLM): it has `/v1/models` but no `/api/tags`, and no residency report
    // at all. Translating here keeps every reader of this file on one shape.
    if path == "/api/tags" {
        return crate::ollama::tags_json();
    }
    if path == "/api/ps" && crate::ollama_compat::is_openai(&crate::ollama::base_url()) {
        // "Nothing is known to be loaded" — never a 404 that kills the whole
        // report on a host that simply has no such concept.
        return Ok("{\"models\":[]}".to_string());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let resp = client
        .get(format!("{}{path}", crate::ollama::base_url()))
        .send()
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    resp.text().map_err(|e| e.to_string())
}

fn http_post(path: &str, body: &serde_json::Value) -> Result<String, String> {
    if crate::ollama_compat::is_openai(&crate::ollama::base_url()) {
        // No GGUF geometry to read: the caller already degrades (no KV figure,
        // capabilities from /v1/models), and 404 here would abort the report.
        return Err(format!("this host has no {path} (OpenAI-compatible server)"));
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let resp = client
        .post(format!("{}{path}", crate::ollama::base_url()))
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    resp.text().map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Ollama JSON
// ---------------------------------------------------------------------------

fn bytes_to_mb(bytes: u64) -> u64 {
    bytes / 1_048_576
}

/// `9.7B` → 9.7, `334M` → 0.334, `70B` → 70.0. Ollama writes these as
/// human strings, and they are the only size signal before a model is loaded.
fn parse_param_size(raw: &str) -> Option<f32> {
    let raw = raw.trim();
    let (value, scale) = match raw.chars().last()? {
        'B' | 'b' => (&raw[..raw.len() - 1], 1.0_f32),
        'M' | 'm' => (&raw[..raw.len() - 1], 0.001_f32),
        'K' | 'k' => (&raw[..raw.len() - 1], 0.000_001_f32),
        _ => (raw, 1.0_f32),
    };
    let value: f32 = value.trim().parse().ok()?;
    // 334M x 0.001 is 0.33400002 in f32; the wire value should read clean.
    ((value > 0.0).then(|| ((value * scale) * 1000.0).round() / 1000.0))
}

/// `/api/ps`: names of resident models → their measured VRAM footprint.
fn parse_ps(body: &str) -> Vec<(String, u64)> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    value
        .get("models")
        .and_then(|m| m.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let name = row.get("name")?.as_str()?.to_string();
                    let vram = row.get("size_vram").and_then(|v| v.as_u64()).unwrap_or(0);
                    Some((name, bytes_to_mb(vram)))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `/api/tags`: installed models with their declared capabilities.
pub fn parse_tags(body: &str, loaded: &[(String, u64)]) -> Vec<FitModel> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(rows) = value.get("models").and_then(|m| m.as_array()) else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|row| {
            let name = row.get("name").and_then(|v| v.as_str())?.to_string();
            let details = row.get("details");
            let size_mb = bytes_to_mb(row.get("size").and_then(|v| v.as_u64()).unwrap_or(0));
            let params_b = details
                .and_then(|d| d.get("parameter_size"))
                .and_then(|v| v.as_str())
                .and_then(parse_param_size);
            let quant = details
                .and_then(|d| d.get("quantization_level"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let context = details
                .and_then(|d| d.get("context_length"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let capabilities = row
                .get("capabilities")
                .and_then(|v| v.as_array())
                .map(|caps| {
                    caps.iter()
                        .filter_map(|c| c.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            // Both sides carry `:latest`; match on the exact name first, then
            // on the bare form, because Ollama tags and ps agree on the field.
            let loaded_vram_mb = loaded
                .iter()
                .find(|(n, _)| {
                    *n == name || n.trim_end_matches(":latest") == name.trim_end_matches(":latest")
                })
                .map(|(_, mb)| *mb);
            Some(FitModel {
                name,
                size_mb,
                params_b,
                quant,
                context,
                capabilities,
                installed: true,
                loaded: loaded_vram_mb.is_some(),
                loaded_vram_mb,
                cap_note: None,
                last_load_ms: None,
                last_load_at_ms: None,
                kv_bytes_per_token: None,
            })
        })
        .collect()
}

/// KV-cache bytes per token from the text tower's geometry.
///
/// `head_count_kv` is a number for most models and a per-layer array for
/// hybrids (qwen3.5 interleaves attention and SSM blocks, so most entries are
/// 0). Summing the array is the right total; multiplying block_count by one
/// entry would overstate a hybrid by 4x. Vision-tower keys are skipped — they
/// carry their own `embedding_length` and would win a last-one-wins scan.
fn parse_show_kv(body: &str) -> Option<u64> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let info = value.get("model_info")?.as_object()?;
    let mut block_count = None;
    let mut embedding_length = None;
    let mut head_count = None;
    let mut key_length = None;
    let mut kv_heads: Option<&serde_json::Value> = None;
    for (key, val) in info {
        if key.contains(".vision.") {
            continue;
        }
        if key.ends_with(".block_count") {
            block_count = val.as_u64();
        } else if key.ends_with(".embedding_length") {
            embedding_length = val.as_u64();
        } else if key.ends_with(".attention.key_length") {
            key_length = val.as_u64();
        } else if key.ends_with(".attention.head_count") {
            head_count = val.as_u64();
        } else if key.ends_with(".attention.head_count_kv") {
            kv_heads = Some(val);
        }
    }
    let kv_heads = kv_heads?;
    let head_dim = key_length.or_else(|| {
        let heads = head_count.filter(|h| *h > 0)?;
        Some(embedding_length? / heads)
    })?;
    if head_dim == 0 {
        return None;
    }
    // K and V, f16 each.
    let bytes_per_head = head_dim * 2 * 2;
    let total_heads: u64 = match kv_heads {
        serde_json::Value::Number(n) => n.as_u64()?.checked_mul(block_count?)?,
        serde_json::Value::Array(per_layer) => per_layer.iter().filter_map(|v| v.as_u64()).sum(),
        _ => return None,
    };
    let bytes = total_heads.checked_mul(bytes_per_head)?;
    // A bogus GGUF must not poison the budget.
    (bytes > 0 && bytes <= 8 * 1_048_576).then_some(bytes)
}

fn parse_show_capabilities(body: &str) -> Vec<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v.get("capabilities")
                .and_then(|c| c.as_array())
                .map(|caps| {
                    caps.iter()
                        .filter_map(|c| c.as_str().map(str::to_string))
                        .collect()
                })
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Fit + ranking (pure: the tests drive this without an Ollama server)
// ---------------------------------------------------------------------------

/// VRAM available to a model, and the machine's total for the same budget.
fn budget_for(hardware: &Hardware) -> (u64, u64) {
    if let Some(gpu) = hardware.gpus.iter().max_by_key(|g| g.vram_mb) {
        if gpu.unified {
            // Shared with the OS: leave more room than a discrete card needs.
            return (gpu.vram_mb.saturating_mul(7) / 10, gpu.vram_mb);
        }
        return (gpu.vram_mb.saturating_sub(DESKTOP_RESERVE_MB), gpu.vram_mb);
    }
    let ram = hardware.ram_mb.unwrap_or(0);
    (ram.saturating_mul(6) / 10, ram)
}

/// The parameter cap for a report, or `None` when a GPU does the decoding.
///
/// This is advice about what the machine can *serve*, not just what it can
/// load: an 8B fills half of a 16 GB CPU box and still decodes slower than
/// real time once the app's own capture/transcription work shares the cores.
fn param_cap(hardware: &Hardware) -> Option<f32> {
    (hardware.backend == "cpu").then(|| cpu_param_cap(hardware.cores, hardware.max_mhz))
}

fn kv_mb(model: &FitModel, ctx: u32) -> u64 {
    let Some(bytes_per_token) = model.kv_bytes_per_token else {
        return 0;
    };
    let ctx = if model.context > 0 {
        ctx.min(model.context)
    } else {
        ctx
    };
    bytes_to_mb(bytes_per_token.saturating_mul(ctx as u64))
}

fn estimate_mb(model: &FitModel, ctx: u32) -> u64 {
    let weights = model.size_mb as f64 * RUNTIME_OVERHEAD;
    (weights.round() as u64) + kv_mb(model, ctx)
}

/// Quality proxy: parameter count, discounted by quantization. Q2 is not
/// "free" to a summarizer, and a Q2 9B should not beat a Q4 7B on quality.
fn quant_factor(quant: &str) -> f64 {
    let q = quant.to_ascii_uppercase();
    if q.contains("F32") || q.contains("F16") || q.contains("BF16") {
        1.0
    } else if q.contains("Q8") {
        0.98
    } else if q.contains("Q6") {
        0.96
    } else if q.contains("Q5") {
        0.93
    } else if q.contains("Q4") {
        0.90
    } else if q.contains("Q3") {
        0.78
    } else if q.contains("Q2") {
        0.62
    } else if q.contains("Q1") {
        0.42
    } else {
        0.85
    }
}

fn quality(model: &FitModel) -> f64 {
    let params = model.params_b.unwrap_or(MIN_USEFUL_PARAMS).max(0.05) as f64;
    params * quant_factor(&model.quant)
}

/// Latency tasks trade quality for size: tokens/second follows the weights,
/// so the score is quality per square-root-GB.
fn score(model: &FitModel, spec: &TaskSpec) -> f64 {
    if !spec.latency {
        return quality(model);
    }
    let gb = (model.size_mb as f64 / 1024.0).max(0.25).sqrt();
    quality(model) / gb
}

fn describe(model: &FitModel) -> String {
    let mut bits: Vec<String> = Vec::new();
    if let Some(params) = model.params_b {
        bits.push(describe_params(params));
    }
    if !model.quant.is_empty() {
        bits.push(model.quant.clone());
    }
    if !model.capabilities.is_empty() {
        bits.push(model.capabilities.join(", "));
    }
    bits.join(" · ")
}

fn trim_float(value: f32) -> String {
    let text = format!("{value:.1}");
    text.trim_end_matches(".0").to_string()
}

/// `9.7B` reads better than `0.3B` for a 334M embedding model.
fn describe_params(params: f32) -> String {
    if params >= 1.0 {
        format!("{}B", trim_float(params))
    } else {
        format!("{}M", (params * 1000.0).round() as i64)
    }
}

fn gb(mb: u64) -> String {
    format!("{:.1} GB", mb as f64 / 1024.0)
}

/// Highest score first (stable for equal scores).
fn ranked_for<'a>(spec: &TaskSpec, mut list: Vec<&'a FitModel>) -> Vec<&'a FitModel> {
    list.sort_by(|a, b| {
        score(b, spec)
            .partial_cmp(&score(a, spec))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    list
}

/// Best model for one task under `budget_mb`.
///
/// Order of preference: a fitting INSTALLED model (no download), then a
/// fitting registry CANDIDATE (the caller can pull it), then the least-bad
/// over-budget installed model, and only then an over-budget candidate. Strict
/// fit: a model whose estimate exceeds the budget is never labelled as a fit.
fn pick_for(spec: &TaskSpec, models: &[FitModel], budget_mb: u64, cap: Option<f32>) -> TaskPick {
    let eligible: Vec<&FitModel> = models
        .iter()
        .filter(|m| {
            spec.caps
                .iter()
                .all(|need| m.capabilities.iter().any(|have| have == need))
                && (m.context == 0 || m.context >= spec.min_ctx)
        })
        .collect();

    if eligible.is_empty() {
        return TaskPick {
            task: spec.task.to_string(),
            label: spec.label.to_string(),
            model: None,
            installed: false,
            fits: false,
            estimate_mb: 0,
            reason: format!(
                "no model (installed or in the catalogue) reports the {} capability",
                spec.caps.join("+")
            ),
        };
    }

    let installed = ranked_for(
        spec,
        eligible.iter().copied().filter(|m| m.installed).collect(),
    );
    let candidates = ranked_for(
        spec,
        eligible.iter().copied().filter(|m| !m.installed).collect(),
    );
    // "Fits" is two questions: does it fit in memory, and can this machine
    // serve it? On a CPU-only box a model that only passes the first is a
    // suggestion that runs at 0.3 tok/s while a capture encodes.
    let fits_ram = |m: &FitModel| estimate_mb(m, spec.ctx) <= budget_mb;
    let under_cap = |m: &FitModel| match (cap, m.params_b) {
        (Some(limit), Some(params)) => params <= limit + 0.001,
        _ => true,
    };
    let fits = |m: &FitModel| under_cap(m) && fits_ram(m);
    let fitting_installed: Vec<&FitModel> = installed.iter().copied().filter(|m| fits(m)).collect();
    let fitting_candidates: Vec<&FitModel> =
        candidates.iter().copied().filter(|m| fits(m)).collect();

    let (chosen, was_installed, fits_budget) = if let Some(best) = fitting_installed.first() {
        let mut chosen = (*best).clone();
        // A near-tie on quality should not cost a model load.
        let best_score = score(&chosen, spec);
        if let Some(loaded) = fitting_installed
            .iter()
            .copied()
            .filter(|m| m.loaded && score(m, spec) >= best_score * 0.95)
            .max_by(|a, b| {
                score(a, spec)
                    .partial_cmp(&score(b, spec))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
        {
            chosen = loaded.clone();
        }
        (chosen, true, true)
    } else if let Some(best) = fitting_candidates.first() {
        ((*best).clone(), false, true)
    } else if let Some(best) = installed.first() {
        ((*best).clone(), true, false)
    } else {
        (candidates[0].clone(), false, false)
    };

    let estimate = estimate_mb(&chosen, spec.ctx);
    let mut reason = describe(&chosen);
    if fits_budget {
        if was_installed {
            reason = format!(
                "{reason} — {} of {} budget at {}k context",
                gb(estimate),
                gb(budget_mb),
                spec.ctx / 1024
            );
            if chosen.loaded {
                reason.push_str(", already loaded");
            }
        } else {
            reason = format!(
                "{reason} — not installed: {} download, {} of {} budget at {}k context (estimate)",
                gb(chosen.size_mb),
                gb(estimate),
                gb(budget_mb),
                spec.ctx / 1024
            );
        }
    } else {
        let over = gb(estimate.saturating_sub(budget_mb));
        let oversize = cap
            .zip(chosen.params_b)
            .filter(|&(limit, params)| params > limit);
        reason = if let (Some((limit, params)), true) = (oversize, fits_ram(&chosen)) {
            format!(
                "{reason} — {}B is over this machine's {}B CPU cap: it fits in RAM, but with captures and transcription sharing the cores it decodes far slower than real time",
                trim_float(params),
                trim_float(limit)
            )
        } else if was_installed {
            format!(
                "{reason} — {} is {} over the {} budget at {}k context (the weights and Ollama's repacked copy must both be resident, so it cannot be loaded)",
                gb(estimate),
                over,
                gb(budget_mb),
                spec.ctx / 1024
            )
        } else {
            format!(
                "{reason} — no installed model fits: {} would still be {} over the {} budget at {}k context (estimate)",
                gb(estimate),
                over,
                gb(budget_mb),
                spec.ctx / 1024
            )
        };
    }
    TaskPick {
        task: spec.task.to_string(),
        label: spec.label.to_string(),
        model: Some(chosen.name),
        installed: was_installed,
        fits: fits_budget,
        estimate_mb: estimate,
        reason,
    }
}

fn build_report(hardware: Hardware, mut models: Vec<FitModel>, configured: String) -> Report {
    let (budget_mb, total_mb) = budget_for(&hardware);
    let cap = param_cap(&hardware);
    let picks: Vec<TaskPick> = TASKS
        .iter()
        .map(|spec| pick_for(spec, &models, budget_mb, cap))
        .collect();
    let mut notes = Vec::new();

    if !models.iter().any(|m| m.installed) {
        notes.push(
            "No models are pulled yet. The recommendations below name registry models the app can download for you."
                .to_string(),
        );
    }
    if hardware.gpus.is_empty() {
        let mut note = format!(
            "No GPU detected: estimates use 60% of system RAM ({}), so the model runs on the CPU.",
            hardware
                .ram_mb
                .map(gb)
                .unwrap_or_else(|| "unknown RAM".to_string())
        );
        if let Some(limit) = cap {
            let clock = match hardware.max_mhz {
                Some(mhz) => format!(" at {:.1} GHz", mhz as f32 / 1000.0),
                None => String::new(),
            };
            note.push_str(&format!(
                " Picks are capped at {}B for {} CPU cores{}: a bigger model can fit in RAM and still decode far slower than real time once captures and transcription share the cores.",
                trim_float(limit),
                hardware.cores,
                clock
            ));
            if hardware.max_mhz.is_some_and(|mhz| mhz < 1_500) {
                note.push_str(
                    " This machine's firmware advertises a low maximum clock, so even the cap assumes a slow decoder — check a low-power BIOS profile or power adapter before expecting more.",
                );
            }
        }
        notes.push(note);
    }
    for model in &models {
        let Some(vram) = model.loaded_vram_mb else {
            continue;
        };
        if vram > total_mb && total_mb > 0 {
            notes.push(format!(
                "{} is loaded with {} in VRAM on a {} card — it is already running partly in shared memory. That is slow, and the load is the step the Blackwell flash-attention crash follows.",
                model.name,
                gb(vram),
                gb(total_mb)
            ));
        }
        // The estimate is weights x 1.15 + KV. When a loaded model measures
        // well above that, say so: on this box every estimate is low by the
        // same gap, which is exactly what makes a "fits" pick spill.
        let estimate = estimate_mb(model, 16_384);
        if vram > estimate + estimate / 10 {
            notes.push(format!(
                "{} measures {} loaded against a {} estimate — this box's runtime buffers run {} above the formula, so treat borderline fits as over budget.",
                model.name,
                gb(vram),
                gb(estimate),
                gb(vram.saturating_sub(estimate))
            ));
        }
    }

    // "Over budget" is not the same as "cannot be held": a GPU box with the RAM
    // for it merely spills, which is slow and already has its own note. The load
    // only FAILS when the model fits NOWHERE — over the VRAM budget AND over
    // physical RAM — because then Ollama has to repack the weights into memory
    // it cannot page out (see CPU_REPACK_SHARE). Say that, and name the sibling
    // that WOULD run: an over-budget row that only says "over budget" leaves the
    // reader guessing which of a dozen tags is the right smaller one.
    let analysis_ctx = TASKS
        .iter()
        .find(|spec| spec.task == "analysis")
        .map(|spec| spec.ctx)
        .unwrap_or(16_384);
    if let Some(ram_mb) = hardware.ram_mb {
        for model in models.iter().filter(|m| m.installed) {
            let estimate = estimate_mb(model, analysis_ctx);
            if estimate <= budget_mb || estimate <= ram_mb {
                continue;
            }
            let alternative = match smaller_sibling(model, &models, budget_mb, analysis_ctx, None) {
                Some(small) => format!(
                    "The largest {} model this machine can run is {} ({}).",
                    family(&model.name),
                    small.name,
                    gb(estimate_mb(small, analysis_ctx))
                ),
                None => format!(
                    "No smaller {} model is available, so this machine cannot run that family at all.",
                    family(&model.name)
                ),
            };
            notes.push(format!(
                "{} needs about {} of RAM at {}k context ({} of it repacked into memory that cannot be paged out) on a {} machine — Ollama fails that load instead of running it slowly. {}",
                model.name,
                gb(estimate),
                analysis_ctx / 1024,
                gb(repack_mb(model)),
                gb(ram_mb),
                alternative
            ));
        }
    }

    // A CPU cap is a SPEED refusal, not a memory one: the model fits in RAM and
    // every request still outlives the timeout, so the load never fails and
    // nothing in the log says why it is slow. Saying only "over the cap" leaves
    // the reader to work out which of a dozen tags is the one to use, so name the
    // largest smaller model of the SAME family this machine can serve — the same
    // sentence the refused-load note gives (2026-11-10). A model that also fits
    // NOWHERE is the repack note's business, not this one's.
    if let Some(limit) = cap {
        let mut cap_notes: Vec<(String, String)> = Vec::new();
        for model in models.iter().filter(|m| m.installed) {
            let Some(params) = model.params_b else {
                continue;
            };
            if params <= limit + 0.001 || estimate_mb(model, analysis_ctx) > budget_mb {
                continue;
            }
            let alternative = match smaller_alternative(
                model,
                &models,
                budget_mb,
                analysis_ctx,
                Some(limit),
            ) {
                Some((small, true)) => format!(
                    "The largest {} model this machine can run is {} ({}).",
                    family(&model.name),
                    small.name,
                    gb(estimate_mb(small, analysis_ctx))
                ),
                Some((small, false)) => format!(
                    "Nothing smaller in {} is installed, but {} ({}B, {}) can do the same job inside that budget.",
                    family(&model.name),
                    small.name,
                    small.params_b.map(trim_float).unwrap_or_else(|| "?".to_string()),
                    gb(estimate_mb(small, analysis_ctx))
                ),
                None => "No smaller model here can do that job inside the budget, so nothing on this shelf serves it."
                    .to_string(),
            };
            cap_notes.push((
                model.name.clone(),
                format!(
                    "{} is {}B — over this machine's {}B CPU cap, so it fits in RAM and still decodes far slower than real time while captures and transcription share the cores. {}",
                    model.name,
                    trim_float(params),
                    trim_float(limit),
                    alternative
                ),
            ));
        }
        // The sentence goes ON the model it is about, not into the flat list:
        // About draws one row per tag, and an over-cap tag's remedy belongs
        // under that row.
        for (name, sentence) in cap_notes {
            if let Some(slot) = models.iter_mut().find(|m| m.name == name) {
                slot.cap_note = Some(sentence);
            }
        }
    }

    // The configured model is what every task actually uses today. If the
    // recommender disagrees, say so as an env-var suggestion: nothing here
    // switches models on its own.
    if let Some(current) = models
        .iter()
        .filter(|m| m.installed)
        .find(|m| m.name == configured || m.name == format!("{configured}:latest"))
    {
        let (spec, pick) = TASKS
            .iter()
            .zip(picks.iter())
            .find(|(spec, _)| spec.task == "analysis")
            .expect("the analysis task is ranked");
        let estimate = estimate_mb(current, spec.ctx);
        let recommended = pick.model.clone().unwrap_or_default();
        let over_cap = cap
            .zip(current.params_b)
            .filter(|&(limit, params)| params > limit);
        // A model the CPU cannot decode in time is as unusable as one that
        // does not fit: every request outlives ollama.rs's 180 s timeout and
        // the pipelines report "ollama unreachable" (bench 2026-10-22: 15
        // tokens in 48 s, so a 300-token summary could never finish).
        let why = if estimate > budget_mb {
            Some(format!(
                "needs {} at {}k context — over the {} budget",
                gb(estimate),
                spec.ctx / 1024,
                gb(budget_mb)
            ))
        } else if let Some((limit, params)) = over_cap {
            Some(format!(
                "is {}B, over this machine's {}B CPU cap — it fits in RAM but cannot answer inside the request timeout once captures and transcription share the cores",
                trim_float(params),
                trim_float(limit)
            ))
        } else {
            None
        };
        if let Some(why) = why {
            if !recommended.is_empty() && recommended != current.name {
                notes.push(format!(
                    "The configured model ({}) {}. The recommender would use {} instead. Nothing switches automatically: set `THEDOREY_OLLAMA_MODEL={}` to adopt it.",
                    current.name,
                    why,
                    recommended,
                    recommended.trim_end_matches(":latest")
                ));
            }
        }
    }

    Report {
        hardware,
        budget_mb,
        total_mb,
        configured,
        models,
        picks,
        notes,
    }
}

// ---------------------------------------------------------------------------
// Hardware probe
// ---------------------------------------------------------------------------

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(program)
        .args(args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`
/// prints `NVIDIA GeForce RTX 5050 Laptop GPU, 8151` per card. Works on
/// Windows and Linux, and is the only place a discrete NVIDIA card's VRAM is
/// reported identically on both.
fn nvidia_gpus() -> Vec<Gpu> {
    let Some(out) = command_output(
        "nvidia-smi",
        &[
            "--query-gpu=name,memory.total",
            "--format=csv,noheader,nounits",
        ],
    ) else {
        return Vec::new();
    };
    out.lines()
        .filter_map(|line| {
            // Split from the right: card names contain no comma today, but
            // vendor strings sometimes do.
            let mut parts = line.rsplitn(2, ',');
            let mb = parts.next()?.trim().parse::<u64>().ok()?;
            let name = parts.next()?.trim().to_string();
            (mb > 0).then_some(Gpu {
                name,
                vram_mb: mb,
                unified: false,
                source: "nvidia-smi".to_string(),
            })
        })
        .collect()
}

/// amdgpu exposes the carve-out in sysfs; there is no portable CLI (rocm-smi
/// only ships with ROCm, which an Ollama box need not have).
#[cfg(target_os = "linux")]
fn amd_gpus() -> Vec<Gpu> {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path().join("device");
        let Ok(total) = std::fs::read_to_string(dir.join("mem_info_vram_total")) else {
            continue;
        };
        let Ok(bytes) = total.trim().parse::<u64>() else {
            continue;
        };
        if bytes == 0 {
            continue;
        }
        let name = std::fs::read_to_string(dir.join("product_name"))
            .ok()
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "AMD GPU".to_string());
        out.push(Gpu {
            name,
            vram_mb: bytes_to_mb(bytes),
            unified: false,
            source: "amdgpu".to_string(),
        });
    }
    out
}

#[cfg(not(target_os = "linux"))]
fn amd_gpus() -> Vec<Gpu> {
    Vec::new()
}

#[cfg(target_os = "macos")]
fn mac_gpus(ram_mb: Option<u64>) -> Vec<Gpu> {
    // Apple Silicon has no discrete VRAM: the GPU draws from unified memory.
    if std::env::consts::ARCH == "aarch64" {
        return ram_mb
            .map(|mb| {
                vec![Gpu {
                    name: "Apple Silicon (unified memory)".to_string(),
                    vram_mb: mb,
                    unified: true,
                    source: "hw.memsize".to_string(),
                }]
            })
            .unwrap_or_default();
    }
    // Intel Macs still report VRAM in system_profiler's text output.
    let Some(out) = command_output("system_profiler", &["SPDisplaysDataType"]) else {
        return Vec::new();
    };
    let mut out_gpus = Vec::new();
    let mut current: Option<String> = None;
    for line in out.lines() {
        let trimmed = line.trim();
        if let Some(name) = trimmed.strip_prefix("Chipset Model:") {
            current = Some(name.trim().to_string());
        }
        if let Some(vram) = trimmed.strip_prefix("VRAM (Total):") {
            let vram = vram.trim();
            let number: f64 = vram
                .split_whitespace()
                .next()
                .and_then(|n| n.parse().ok())
                .unwrap_or(0.0);
            let mb = if vram.contains("GB") {
                (number * 1024.0) as u64
            } else {
                number as u64
            };
            if mb > 0 {
                out_gpus.push(Gpu {
                    name: current.clone().unwrap_or_else(|| "GPU".to_string()),
                    vram_mb: mb,
                    unified: false,
                    source: "system_profiler".to_string(),
                });
            }
        }
    }
    out_gpus
}

#[cfg(not(target_os = "macos"))]
fn mac_gpus(_ram_mb: Option<u64>) -> Vec<Gpu> {
    Vec::new()
}

/// Total physical RAM. Best-effort: a box where the probe fails still gets a
/// GPU-budgeted report.
fn total_ram_mb() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let text = std::fs::read_to_string("/proc/meminfo").ok()?;
        let kb: u64 = text
            .lines()
            .find_map(|l| l.strip_prefix("MemTotal:"))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()?;
        return Some(kb / 1024);
    }
    #[cfg(target_os = "macos")]
    {
        let out = command_output("sysctl", &["-n", "hw.memsize"])?;
        return out.trim().parse::<u64>().ok().map(bytes_to_mb);
    }
    #[cfg(windows)]
    {
        // wmic is gone from Windows 11 24H2; CIM through PowerShell is the
        // replacement. Both are a one-off read behind an explicit UI action.
        if let Some(out) = command_output(
            "wmic",
            &["ComputerSystem", "get", "TotalPhysicalMemory", "/value"],
        ) {
            if let Some(bytes) = out
                .lines()
                .find_map(|l| l.trim().strip_prefix("TotalPhysicalMemory="))
                .and_then(|v| v.trim().parse::<u64>().ok())
            {
                return Some(bytes_to_mb(bytes));
            }
        }
        let out = command_output(
            "powershell",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory",
            ],
        )?;
        return out.trim().parse::<u64>().ok().map(bytes_to_mb);
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

/// The clock the firmware advertises, in MHz.
///
/// Linux exposes it per CPU policy; a VM or a kernel without cpufreq has no
/// file and the answer is `None` (the core count alone decides the cap). The
/// CURRENT frequency is deliberately not used: a powersave governor would
/// read as a slow machine and permanently shrink the recommendations.
fn cpu_max_mhz() -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        let raw = std::fs::read_to_string("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq")
            .ok()?;
        let khz: u32 = raw.trim().parse().ok()?;
        return (khz > 0).then(|| khz / 1000);
    }
    #[cfg(target_os = "macos")]
    {
        let out = command_output("sysctl", &["-n", "hw.cpufrequency_max"])?;
        let hz: u64 = out.trim().parse().ok()?;
        return (hz > 0).then(|| (hz / 1_000_000) as u32);
    }
    #[cfg(windows)]
    {
        if let Some(out) = command_output("wmic", &["cpu", "get", "MaxClockSpeed", "/value"]) {
            if let Some(mhz) = out
                .lines()
                .find_map(|l| l.trim().strip_prefix("MaxClockSpeed="))
                .and_then(|v| v.trim().parse::<u32>().ok())
            {
                return (mhz > 0).then_some(mhz);
            }
        }
        let out = command_output(
            "powershell",
            &[
                "-NoProfile",
                "-Command",
                "(Get-CimInstance Win32_Processor).MaxClockSpeed",
            ],
        )?;
        let mhz: u32 = out.trim().parse().ok()?;
        return (mhz > 0).then_some(mhz);
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

/// What this machine can give a model right now.
pub fn probe_hardware() -> Hardware {
    let ram_mb = total_ram_mb();
    let mut gpus = nvidia_gpus();
    gpus.extend(amd_gpus());
    gpus.extend(mac_gpus(ram_mb));
    let backend = if gpus.iter().any(|g| g.source == "nvidia-smi") {
        "cuda"
    } else if gpus.iter().any(|g| g.source == "amdgpu") {
        "rocm"
    } else if gpus.iter().any(|g| g.unified) {
        "metal"
    } else {
        "cpu"
    };
    Hardware {
        gpus,
        ram_mb,
        backend: backend.to_string(),
        cores: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1),
        max_mhz: cpu_max_mhz(),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const TAGS: &str = r#"{"models":[
      {"name":"bonsai-2:latest","size":3180880170,"details":{"parameter_size":"9.0B","quantization_level":"Q2_0","context_length":262144},"capabilities":["completion","vision","tools","thinking"]},
      {"name":"ornith:latest","size":5629110568,"details":{"parameter_size":"9.0B","quantization_level":"Q4_K_M","context_length":262144},"capabilities":["completion","tools","thinking"]},
      {"name":"qwen2.5-coder-8k:latest","size":4683087242,"details":{"parameter_size":"7.6B","quantization_level":"Q4_K_M","context_length":32768},"capabilities":["completion","tools","insert"]},
      {"name":"mxbai-embed-large:latest","size":669615493,"details":{"parameter_size":"334M","quantization_level":"F16","context_length":512},"capabilities":["embedding"]},
      {"name":"qwen3.5:latest","size":6600000000,"details":{"parameter_size":"9.7B","quantization_level":"Q4_K_M","context_length":262144},"capabilities":["completion","vision","tools","thinking"]}
    ]}"#;

    /// The CPU-only bench box: 15.31 GiB of RAM, six cores, no GPU. `qwen3:30b`
    /// (19.0 GB) cannot load there at all — measured 2026-11-10 — while
    /// `llama3.2:3b` answers a capture summary in 51 s.
    fn cpu_only_hardware() -> Hardware {
        Hardware {
            gpus: Vec::new(),
            ram_mb: Some(15_677),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: Some(3_700),
        }
    }

    fn cpu_only_models() -> Vec<FitModel> {
        let mut models = candidate_models();
        for model in &mut models {
            if model.name == "llama3.2:3b" {
                model.installed = true;
            }
        }
        models.push(FitModel {
            name: "qwen3:30b".into(),
            size_mb: 19_046,
            params_b: Some(30.0),
            quant: "Q4_K_M".into(),
            context: 40_960,
            capabilities: vec!["completion".into(), "tools".into(), "thinking".into()],
            installed: true,
            loaded: false,
            loaded_vram_mb: None,
            cap_note: None,
            last_load_ms: None,
            last_load_at_ms: None,
            kv_bytes_per_token: Some(294_912),
        });
        models
    }

    #[test]
    fn only_a_measured_load_is_attached_to_a_model() {
        let mut report = build_report(
            Hardware {
                gpus: vec![],
                ram_mb: Some(8_192),
                backend: "cpu".into(),
                cores: 4,
                max_mhz: None,
            },
            vec![
                test_model("measured:1b", 1_000, 1.0, &["completion"]),
                test_model("quiet:1b", 1_000, 1.0, &["completion"]),
            ],
            "measured:1b".into(),
        );
        fill_load_times(
            &mut report,
            &[crate::ollama::LoadTime {
                model: "measured:1b".into(),
                ms: 2_500,
                at_ms: 1_700_000_000_000,
            }],
        );
        let by = |name: &str| {
            report
                .models
                .iter()
                .find(|m| m.name == name)
                .cloned()
                .unwrap()
        };
        assert_eq!(by("measured:1b").last_load_ms, Some(2_500));
        assert_eq!(by("measured:1b").last_load_at_ms, Some(1_700_000_000_000));
        // Never loaded here: unknown is not zero.
        assert_eq!(by("quiet:1b").last_load_ms, None);
        assert_eq!(by("quiet:1b").last_load_at_ms, None);
    }

    #[test]
    fn a_model_that_cannot_load_names_the_repack_and_the_sibling_that_can() {
        let report = build_report(
            cpu_only_hardware(),
            cpu_only_models(),
            "qwen3:30b".to_string(),
        );
        let note = report
            .notes
            .iter()
            .find(|n| n.contains("qwen3:30b") && n.contains("repacked"))
            .unwrap_or_else(|| panic!("no repack note: {:?}", report.notes));
        // The measured failure mode is a REFUSED LOAD, not a slow answer, and
        // "shared memory" describes a card this box does not have.
        assert!(note.contains("fails that load"), "{note}");
        assert!(!note.contains("shared memory"), "{note}");
        // ...and it names the smaller model of the same family that fits.
        assert!(note.contains("qwen3:4b"), "{note}");
        // The analysis job itself stays on a model this machine can run.
        let analysis = pick(&report, "analysis");
        assert_eq!(analysis.model.as_deref(), Some("llama3.2:3b"));
        assert!(analysis.fits, "{}", analysis.reason);
        // The over-budget row no longer blames shared memory either.
        assert!(!analysis.reason.contains("spill into shared memory"));
    }

    /// A card too small for the model is not the same failure: when the box has
    /// the RAM, Ollama spills and answers slowly (its own note), which is not the
    /// refused load this wording is for.
    #[test]
    fn no_repack_note_when_the_ram_can_hold_the_model() {
        let hardware = Hardware {
            gpus: vec![Gpu {
                name: "NVIDIA GeForce RTX 5050 Laptop GPU".into(),
                vram_mb: 8_151,
                unified: false,
                source: "nvidia-smi".into(),
            }],
            ram_mb: Some(65_536),
            backend: "cuda".into(),
            cores: 16,
            max_mhz: Some(3_000),
        };
        let report = build_report(hardware, cpu_only_models(), "qwen3:30b".to_string());
        assert!(
            !report.notes.iter().any(|n| n.contains("repacked")),
            "a model the RAM can hold is not a refused load: {:?}",
            report.notes
        );
    }

    #[test]
    fn a_sibling_that_cannot_load_is_never_offered() {
        let big = cpu_only_models()
            .into_iter()
            .find(|m| m.name == "qwen3:30b")
            .expect("the 30B is in the fixture");
        let models = candidate_models();
        // A 1 GB budget fits no sibling at all, and an offered one would be a
        // model that cannot load either.
        assert!(smaller_sibling(&big, &models, 1_024, 16_384, None).is_none());
        // With this box's real budget the 4B is the largest that fits.
        let sibling =
            smaller_sibling(&big, &models, 9_406, 16_384, None).expect("a 4B sibling fits");
        assert_eq!(sibling.name, "qwen3:4b");
        // A sibling under the RAM budget can still be over the CPU cap, and
        // then it is not an answer either.
        assert!(smaller_sibling(&big, &models, 9_406, 16_384, Some(1.0)).is_none());
    }

    /// The CPU-cap sentence a report attached to a named model — the advice
    /// rides the model so About can draw it under that tag's row.
    fn cap_note_for<'a>(report: &'a Report, name: &str) -> Option<&'a str> {
        report
            .models
            .iter()
            .find(|m| m.name == name)
            .and_then(|m| m.cap_note.as_deref())
    }

    /// A size in a tag's NAME is a variant, not a family: reading the prefix up
    /// to the colon made `lfm2.5-8b-a1b` its own family, and the live note then
    /// denied a sibling the box already had (bench 2026-11-10).
    #[test]
    fn a_size_in_the_tag_is_a_variant_not_a_family() {
        assert_eq!(family("lfm2.5-8b-a1b:latest"), "lfm2.5");
        assert_eq!(family("lfm2.5-8b-nothink:latest"), "lfm2.5");
        assert_eq!(family("qwen3:30b"), "qwen3");
        // A context tag is not a parameter count, so it is never cut.
        assert_eq!(family("qwen2.5-coder-8k:latest"), "qwen2.5-coder-8k");

        let hardware = || Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: Some(3_700),
        };
        let models = vec![
            test_model("lfm2.5-8b-a1b:latest", 5_100, 8.5, &["completion"]),
            test_model("lfm2.5-1.2b:latest", 1_100, 1.2, &["completion"]),
        ];
        let report = build_report(
            hardware(),
            models,
            "lfm2.5-8b-a1b:latest".to_string(),
        );
        let note = cap_note_for(&report, "lfm2.5-8b-a1b:latest")
            .unwrap_or_else(|| panic!("no cap note: {:?}", report.notes));
        assert!(
            note.contains("The largest lfm2.5 model this machine can run is lfm2.5-1.2b"),
            "{note}"
        );
    }

    /// The CPU-cap refusal is about SPEED, so it names the model that keeps up —
    /// otherwise "over the cap" only tells a user their model is too big.
    #[test]
    fn an_over_cap_model_names_the_sibling_that_can_keep_up() {
        let hardware = || Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: Some(4_000),
        };
        let models = vec![
            test_model("qwen3:8b", 4_700, 8.0, &["completion"]),
            test_model("qwen3:4b", 2_400, 4.0, &["completion"]),
            test_model("llava:7b", 4_600, 7.0, &["completion", "vision"]),
        ];
        let report = build_report(hardware(), models, "qwen3:8b".to_string());
        let note = cap_note_for(&report, "qwen3:8b")
            .unwrap_or_else(|| panic!("no cap note for qwen3:8b: {:?}", report.notes));
        assert!(note.contains("qwen3:4b"), "the note names the sibling: {note}");
        // The smallest answer here is none at all: llava is the only model with
        // eyes on this shelf, and a text-only sibling is not an alternative for
        // the vision job.
        let llava = cap_note_for(&report, "llava:7b").expect("llava is over the cap");
        assert!(
            llava.contains("No smaller model here can do that job"),
            "{llava}"
        );
        // The cap stays advice: the picks never leave the budget.
        let analysis = pick(&report, "analysis");
        assert!(analysis.fits, "{}", analysis.reason);
    }

    /// A family with nothing smaller installed still names a model that can do
    /// the same JOB: an over-cap vision model is not a dead end on a shelf that
    /// holds a smaller image model, and a text-only one is not an answer.
    #[test]
    fn a_family_with_nothing_smaller_names_another_family_that_can_do_the_job() {
        let hardware = || Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: Some(4_000),
        };
        let models = vec![
            test_model("llava:7b", 4_600, 7.0, &["completion", "vision"]),
            test_model("gemma3:4b", 3_300, 4.0, &["completion", "vision"]),
            test_model("qwen3:4b", 2_400, 4.0, &["completion"]),
        ];
        let report = build_report(hardware(), models, String::new());
        let note = cap_note_for(&report, "llava:7b").expect("llava is over the cap");
        assert!(
            note.contains("Nothing smaller in llava is installed"),
            "{note}"
        );
        assert!(
            note.contains("gemma3:4b"),
            "the alternative can see too: {note}"
        );
        assert!(
            !note.contains("qwen3:4b"),
            "a text-only model cannot do the vision job: {note}"
        );
    }

    /// The bench box: one 8 GB RTX 5050, qwen3.5 loaded and already spilling.
    fn bench_models() -> Vec<FitModel> {
        let loaded = vec![("qwen3.5:latest".to_string(), 9713)];
        let mut models = parse_tags(TAGS, &loaded);
        for model in &mut models {
            if model.name.starts_with("qwen3.5") {
                model.kv_bytes_per_token = Some(32_768);
            }
        }
        models
    }

    fn bench_hardware() -> Hardware {
        Hardware {
            gpus: vec![Gpu {
                name: "NVIDIA GeForce RTX 5050 Laptop GPU".into(),
                vram_mb: 8151,
                unified: false,
                source: "nvidia-smi".into(),
            }],
            ram_mb: Some(16 * 1024),
            backend: "cuda".into(),
            cores: 8,
            max_mhz: Some(2_300),
        }
    }

    fn pick<'a>(report: &'a Report, task: &str) -> &'a TaskPick {
        report
            .picks
            .iter()
            .find(|p| p.task == task)
            .expect("task is ranked")
    }

    #[test]
    fn parameter_sizes_parse_across_units() {
        assert_eq!(parse_param_size("9.7B"), Some(9.7));
        // f32 multiplication by 0.001 is not exact; compare within tolerance.
        let millions = parse_param_size("334M").expect("334M parses");
        assert!((millions - 0.334).abs() < 1e-6, "got {millions}");
        assert_eq!(parse_param_size("70B"), Some(70.0));
        assert_eq!(parse_param_size(""), None);
        assert_eq!(parse_param_size("nine"), None);
    }

    #[test]
    fn kv_cache_sums_per_layer_kv_heads_and_skips_the_vision_tower() {
        // Real geometry from qwen3.5: 32 blocks, 8 attention layers with 4 KV
        // heads each, 16 query heads over a 4096-wide embedding (dim 256).
        // Vision keys must not be mistaken for the text tower.
        let mut kv_heads = vec![0, 0, 0, 4];
        kv_heads.extend_from_slice(&[0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4]);
        let kv_heads = kv_heads.repeat(2);
        let show = serde_json::json!({
            "model_info": {
                "general.parameter_count": 9653104368u64,
                "qwen35.block_count": 32,
                "qwen35.attention.head_count": 16,
                "qwen35.attention.head_count_kv": kv_heads,
                "qwen35.embedding_length": 4096,
                "qwen35.vision.block_count": 27,
                "qwen35.vision.embedding_length": 1152,
                "qwen35.context_length": 262144u64
            }
        });
        // 32 KV heads total x 256 dim x 2 (K,V) x 2 bytes.
        assert_eq!(parse_show_kv(&show.to_string()), Some(32_768));
    }

    #[test]
    fn parameter_sizes_render_in_the_larger_unit() {
        assert_eq!(describe_params(9.7), "9.7B");
        assert_eq!(describe_params(9.0), "9B");
        assert_eq!(describe_params(0.334), "334M");
        assert_eq!(describe_params(0.137), "137M");
    }

    #[test]
    fn observed_footprint_above_the_estimate_is_called_out() {
        // qwen3.5 measures 9.5 GB loaded while the formula says ~7.6 GB: a
        // "fits" pick on this box can still spill, so the report says so.
        let report = build_report(bench_hardware(), bench_models(), "qwen3.5".to_string());
        assert!(
            report
                .notes
                .iter()
                .any(|n| n.contains("measures") && n.contains("estimate")),
            "notes: {:?}",
            report.notes
        );
    }

    #[test]
    fn a_model_that_would_spill_is_not_recommended() {
        let report = build_report(bench_hardware(), bench_models(), "qwen3.5".to_string());
        // 8151 MB card minus the 1 GB desktop reserve.
        assert_eq!(report.budget_mb, 8151 - DESKTOP_RESERVE_MB);
        let analysis = pick(&report, "analysis");
        assert_eq!(analysis.model.as_deref(), Some("ornith:latest"));
        assert!(analysis.fits, "ornith fits in 7.0 GB");
        // qwen3.5's weights alone are over budget: it must appear as a note.
        let note = report
            .notes
            .iter()
            .find(|n| n.contains("THEDOREY_OLLAMA_MODEL=ornith"))
            .expect("an over-budget configured model is called out");
        assert!(note.contains("qwen3.5"));
        // ...and the spilling load is reported from Ollama's own measurement.
        assert!(report
            .notes
            .iter()
            .any(|n| n.contains("shared memory") && n.contains("qwen3.5")));
    }

    #[test]
    fn vision_and_embedding_picks_require_their_capability() {
        let report = build_report(bench_hardware(), bench_models(), "qwen3.5".to_string());
        // qwen3.5 has vision but is over budget; bonsai-2 is the only fit.
        assert_eq!(
            pick(&report, "vision").model.as_deref(),
            Some("bonsai-2:latest")
        );
        // mxbai-embed-large beats nomic-class models on parameters.
        assert_eq!(
            pick(&report, "embedding").model.as_deref(),
            Some("mxbai-embed-large:latest")
        );
        assert!(pick(&report, "tools").model.is_some());
        assert!(
            !pick(&report, "tools")
                .model
                .as_deref()
                .unwrap()
                .contains("mxbai"),
            "an embedding model is never a chat model"
        );
    }

    #[test]
    fn latency_tasks_trade_parameters_for_speed_but_not_sanity() {
        let report = build_report(bench_hardware(), bench_models(), "qwen3.5".to_string());
        let live = pick(&report, "live");
        // Both ornith and a 3 GB Q2 model fit; the Q2 discount must not let a
        // tiny model win by being small.
        let chosen = report
            .models
            .iter()
            .find(|m| Some(m.name.as_str()) == live.model.as_deref())
            .expect("live pick exists");
        assert!(
            chosen.params_b.unwrap_or(0.0) >= MIN_USEFUL_PARAMS,
            "live pick {} is too small to be useful",
            chosen.name
        );
    }

    #[test]
    fn a_task_nothing_can_do_explains_itself() {
        let models = parse_tags(TAGS, &[]);
        let chat_only: Vec<FitModel> = models
            .into_iter()
            .filter(|m| !m.capabilities.iter().any(|c| c == "embedding"))
            .collect();
        let report = build_report(bench_hardware(), chat_only, "qwen3.5".to_string());
        let embedding = pick(&report, "embedding");
        assert_eq!(embedding.model, None);
        assert!(!embedding.fits);
        assert!(embedding.reason.contains("embedding"));
    }

    #[test]
    fn a_cpu_only_box_budgets_from_system_ram() {
        let hardware = Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 16,
            max_mhz: None,
        };
        let (budget, total) = budget_for(&hardware);
        assert_eq!(total, 16 * 1024);
        assert_eq!(budget, (16 * 1024 * 6) / 10);
        let report = build_report(hardware, bench_models(), "qwen3.5".to_string());
        assert!(report.notes.iter().any(|n| n.contains("No GPU detected")));
    }

    fn test_model(name: &str, size_mb: u64, params_b: f32, caps: &[&str]) -> FitModel {
        FitModel {
            name: name.to_string(),
            size_mb,
            params_b: Some(params_b),
            quant: "Q4_K_M".to_string(),
            context: 32_768,
            capabilities: caps.iter().map(|c| (*c).to_string()).collect(),
            installed: true,
            loaded: false,
            loaded_vram_mb: None,
            cap_note: None,
            last_load_ms: None,
            last_load_at_ms: None,
            kv_bytes_per_token: Some(32_768),
        }
    }

    /// A CPU-only box is capped by what it can DECODE, not just by what fits
    /// in RAM: llama3.1:8b on the 6-core bench managed 0.3 tok/s while a
    /// capture and a transcript ran, so an 8B is not a suggestion there even
    /// though the RAM budget has room for it. (This is the normal-clock case;
    /// `a_capped_clock_shrinks_the_cpu_cap` covers firmware-capped boxes.)
    #[test]
    fn a_cpu_only_box_keeps_picks_inside_what_its_cores_can_decode() {
        let cpu_hardware = || Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: Some(4_000),
        };
        let models = vec![
            test_model("big:8b", 4_700, 8.0, &["completion"]),
            test_model("small:4b", 2_400, 4.0, &["completion"]),
            test_model("embed", 670, 0.334, &["embedding"]),
        ];
        let report = build_report(cpu_hardware(), models, "big:8b".to_string());
        let analysis = pick(&report, "analysis");
        assert_eq!(analysis.model.as_deref(), Some("small:4b"));
        assert!(analysis.fits, "{}", analysis.reason);
        assert!(
            report.notes.iter().any(|n| n.contains("capped at 4.5B")),
            "the cap must be explained: {:?}",
            report.notes
        );
        assert!(
            report
                .notes
                .iter()
                .any(|n| n.contains("THEDOREY_OLLAMA_MODEL=small:4b")),
            "an over-cap configured model must be called out: {:?}",
            report.notes
        );

        // Nothing small is installed: the 8B is still named (it is all this
        // box has) but never labelled as a fit.
        let only_big = vec![test_model("big:8b", 4_700, 8.0, &["completion"])];
        let report = build_report(cpu_hardware(), only_big, "big:8b".to_string());
        let analysis = pick(&report, "analysis");
        assert_eq!(analysis.model.as_deref(), Some("big:8b"));
        assert!(!analysis.fits, "{}", analysis.reason);
        assert!(analysis.reason.contains("CPU cap"), "{}", analysis.reason);
    }

    /// Decode speed is cores x clock: a firmware-capped box must not be told a
    /// 4B model fits just because it has six cores. The headless server
    /// advertises 800 MHz for an i5-9500T (2.2 GHz base) and answered a 4B
    /// model at 0.2 tok/s there.
    #[test]
    fn a_capped_clock_shrinks_the_cpu_cap() {
        let hardware = |mhz| Hardware {
            gpus: Vec::new(),
            ram_mb: Some(16 * 1024),
            backend: "cpu".into(),
            cores: 6,
            max_mhz: mhz,
        };
        // Six cores at a normal clock keep the 4.5B cap.
        assert!((param_cap(&hardware(Some(2_500))).unwrap() - 4.5).abs() < 0.01);
        // The same cores at 800 MHz are not 4.5B worth of decode, and the
        // floor still leaves something that can answer at all.
        let capped = param_cap(&hardware(Some(800))).unwrap();
        assert!((capped - 3.0).abs() < 0.01, "got {capped}");

        let models = vec![test_model("chat:4b", 2_400, 4.0, &["completion"])];
        let report = build_report(hardware(Some(800)), models, "chat:4b".to_string());
        let analysis = pick(&report, "analysis");
        assert!(!analysis.fits, "{}", analysis.reason);
        assert!(
            report.notes.iter().any(|n| n.contains("0.8 GHz")),
            "the cap names the clock: {:?}",
            report.notes
        );
        assert!(
            report.notes.iter().any(|n| n.contains("low maximum clock")),
            "a capped box gets the firmware hint: {:?}",
            report.notes
        );
    }

    /// An installed (if over-cap) model means the task does not lack one, so
    /// the startup bootstrap must not pull a replacement unasked.
    #[test]
    fn an_over_cap_installed_model_counts_as_serving_the_task() {
        let models = vec![
            test_model("llava:7b", 4_600, 7.0, &["completion", "vision"]),
            test_model("chat:4b", 2_400, 4.0, &["completion"]),
        ];
        assert!(installed_can_serve("vision", &models));
        assert!(installed_can_serve("analysis", &models));
        assert!(!installed_can_serve("embedding", &models));
    }

    /// The cap is a CPU rule only: a GPU box still takes the bigger model.
    #[test]
    fn a_gpu_box_is_not_core_capped() {
        let models = vec![
            test_model("big:8b", 4_700, 8.0, &["completion"]),
            test_model("small:4b", 2_400, 4.0, &["completion"]),
        ];
        let report = build_report(bench_hardware(), models, "big:8b".to_string());
        let analysis = pick(&report, "analysis");
        assert_eq!(analysis.model.as_deref(), Some("big:8b"));
        assert!(analysis.fits, "{}", analysis.reason);
    }

    #[test]
    fn shared_memory_apple_budget_is_not_desktop_reserved() {
        let hardware = Hardware {
            gpus: vec![Gpu {
                name: "Apple Silicon (unified memory)".into(),
                vram_mb: 16 * 1024,
                unified: true,
                source: "hw.memsize".into(),
            }],
            ram_mb: Some(16 * 1024),
            backend: "metal".into(),
            cores: 10,
            max_mhz: None,
        };
        let (budget, total) = budget_for(&hardware);
        assert_eq!(total, 16 * 1024);
        assert_eq!(budget, (16 * 1024 * 7) / 10);
    }

    /// A box with nothing pulled still gets a named, pullable recommendation
    /// per task — and it is never labelled as an installed fit.
    #[test]
    fn candidates_are_recommended_when_nothing_is_installed() {
        let report = build_report(bench_hardware(), candidate_models(), "qwen3.5".to_string());
        let analysis = pick(&report, "analysis");
        assert!(!analysis.installed, "a candidate is a download");
        assert!(
            analysis.fits,
            "the pick must fit the budget: {}",
            analysis.reason
        );
        assert!(
            analysis.reason.contains("not installed"),
            "{}",
            analysis.reason
        );
        // Dense 8B candidates blow the KV budget at 16k, so the pick is a
        // smaller one — never a model the reason itself calls over budget.
        assert!(analysis.estimate_mb <= report.budget_mb);
        assert!(
            analysis.model.as_deref() != Some("qwen3:8b"),
            "{}",
            analysis.reason
        );

        let embedding = pick(&report, "embedding");
        assert!(!embedding.installed);
        assert_eq!(embedding.model.as_deref(), Some("mxbai-embed-large"));
        assert!(
            report
                .notes
                .iter()
                .any(|n| n.contains("No models are pulled")),
            "notes: {:?}",
            report.notes
        );
        // An installed model always beats a download when it fits.
        let mut mixed_models = bench_models();
        mixed_models.extend(candidate_models());
        let mixed = build_report(bench_hardware(), mixed_models, "qwen3.5".to_string());
        assert!(pick(&mixed, "analysis").installed);
    }

    #[test]
    fn loads_are_matched_across_the_latest_suffix() {
        let loaded = vec![("ornith:latest".to_string(), 6000)];
        let models = parse_tags(TAGS, &loaded);
        let ornith = models
            .iter()
            .find(|m| m.name == "ornith:latest")
            .expect("row");
        assert!(ornith.loaded);
        assert_eq!(ornith.loaded_vram_mb, Some(6000));
        assert!(
            !models
                .iter()
                .find(|m| m.name == "mxbai-embed-large:latest")
                .unwrap()
                .loaded
        );
    }
}
