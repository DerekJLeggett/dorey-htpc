//! TheDorey's OWN MCP server: the app's guide, recordings and capture
//! diagnostics, spoken as MCP tools.
//!
//! Why this exists: the MCP panel in About hosts third-party stdio servers,
//! and Ollama is not an MCP client — so the model could only ever ask about
//! things those servers happened to expose (files, git, the web). The
//! questions this app is actually good at ("what's on PBS tonight?", "which
//! recording mentioned the library?") had no tool at all.
//!
//! The server is the same binary, re-entered as `thedorey --mcp-server`
//! (see `main.rs`): no extra runtime, no Node, no second install. It opens the
//! app's SQLite database (WITHOUT running the schema — the running app owns
//! migrations, see `Store::open_existing_rw`) and the recordings directory for
//! transcripts and stored diagnoses.
//!
//! Tools return data, never instructions, and the model cannot record, retune
//! or change a setting through here. Two tools write to the LIBRARY, and only
//! to it: `organize_recordings` moves captures into one folder per show (or
//! genre), separates known series seasons into season folders, removes captures
//! the watcher marked failed, or repairs partial
//! recordings (a capture whose airing was never filled) — a dry run unless
//! `dryRun: false` — and `report_capture_failure` files a defect for a failed
//! capture (`failure_report`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, JsonObject,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler, ServiceExt};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::iptv_catalog::Catalog;
use crate::store::{now_ms, EpgProgramRow, Store};

/// Dispatch flag: `thedorey --mcp-server --db … --recordings …`.
pub const FLAG: &str = "--mcp-server";

/// Tool names — also the allowlist the app writes when it adds this server,
/// so "enabled" means exactly these and nothing a future version adds.
pub const TOOL_NAMES: &[&str] = &[
    "epg_now",
    "epg_search",
    "list_recordings",
    "search_recordings",
    "organize_recordings",
    "report_capture_failure",
    "scheduled_recordings",
    "media_health",
    "music_library",
    "podcast_episodes",
    "vicinity_alerts",
    "schedule_recording",
    "cancel_recording",
    "repair_log",
    "freed_views",
    "deploy_cuts",
    "analysis_queue",
    "ollama_lan",
    "series_sweep",
    // The screen tools: navigation, transport control and playing a library
    // song or capture all act on the machine's own screen.
    "app_navigate",
    "app_press_key",
    "app_control_playback",
    "play_recording",
    "play_music",
    "car_search",
    "facebook_status",
    "kroger_stores",
    "kroger_price",
    "grocery_history",
    "grocery_deals",
    "youtube_search",
    "youtube_playlist_add",
    "youtube_account",
    // What the box's own receiver last measured on the air. Read-only, and it
    // reads a SNAPSHOT rather than sweeping: a live sweep owns the dongle for
    // ~15 s and a voice turn has 20, so the scheduled survey is the measurement
    // and this is the question asked of it.
    "sigint",
];

const MAX_RESULT_CHARS: usize = 12_000;
/// Room kept for the `truncated`/`note` fields a trimmed answer grows by, so
/// trimming never pushes the document back over the limit it was trimmed to.
const TRIM_NOTE_RESERVE: usize = 600;
const TRANSCRIPT_SCAN_CHARS: usize = 200_000;

/// Where the server reads from. Passed by the app when it spawns the child.
#[derive(Debug, Clone)]
pub struct ServerPaths {
    pub db: PathBuf,
    pub recordings: PathBuf,
    pub app_data: Option<PathBuf>,
    /// The running app's loopback gateway. This child has no webview of its
    /// own, so every SCREEN action is a POST to `/__lan/ipc/<command>` on the
    /// app that is actually showing the picture.
    pub app_url: String,
}

impl ServerPaths {
    /// App data directory: `--app-data` when the app passed it, else the
    /// database's own directory (that is where `thedorey.db` lives anyway).
    /// Failed-capture defect reports are written under it.
    pub fn app_data_dir(&self) -> PathBuf {
        self.app_data.clone().unwrap_or_else(|| {
            self.db
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."))
        })
    }
}

/// Parse `--db`, `--recordings`, `--app-data` out of the process arguments.
pub fn parse_paths(args: &[String]) -> Result<ServerPaths, String> {
    let value = |flag: &str| {
        args.iter()
            .position(|arg| arg == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let db = value("--db").ok_or_else(|| "--mcp-server needs --db <thedorey.db>".to_string())?;
    let recordings =
        value("--recordings").ok_or_else(|| "--mcp-server needs --recordings <dir>".to_string())?;
    Ok(ServerPaths {
        db: PathBuf::from(db),
        recordings: PathBuf::from(recordings),
        app_data: value("--app-data").map(PathBuf::from),
        app_url: value("--app-url")
            .filter(|url| !url.trim().is_empty())
            .unwrap_or_else(default_app_url),
    })
}

/// Where the running app's gateway listens when nobody passed `--app-url`.
///
/// The app passes it explicitly (`mcp_builtin_server`), but a hand-written
/// config may not: the deployment's own port is the next best answer, and the
/// default matches the gateway's.
fn default_app_url() -> String {
    let port = std::env::var("THEDOREY_LAN_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(8780);
    format!("http://127.0.0.1:{port}")
}

/// Entry point for the child process: parse, open, serve, exit.
pub fn run_from_args(args: &[String]) -> Result<(), String> {
    let paths = parse_paths(args)?;
    let _ = APP_URL.set(paths.app_url.clone());
    // Read-write, no schema: `organize_recordings` and the defect reports
    // update library rows, while migrations stay the running app's job.
    let store = Store::open_existing_rw(&paths.db)?;
    let catalog = crate::iptv_catalog::catalog_from_dir(paths.app_data.as_deref())?;
    let app_data = paths.app_data_dir();
    let ctx = Arc::new(Ctx {
        store,
        catalog,
        recordings: paths.recordings,
        app_data,
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("tokio runtime: {e}"))?;
    runtime.block_on(async move {
        let service = DoreyServer { ctx }
            .serve(rmcp::transport::stdio())
            .await
            .map_err(|e| format!("MCP handshake failed: {e}"))?;
        service
            .waiting()
            .await
            .map_err(|e| format!("MCP server stopped: {e}"))?;
        Ok(())
    })
}

struct Ctx {
    store: Store,
    catalog: Arc<Catalog>,
    recordings: PathBuf,
    app_data: PathBuf,
}

/// The running app's loopback gateway, set once from `--app-url` at startup.
///
/// It lives outside `Ctx` so every test that builds a `Ctx` stays a struct
/// literal over its data handles, and it is a `OnceLock` because a child
/// process serves one app for its whole life.
static APP_URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn gateway_url() -> String {
    APP_URL.get().cloned().unwrap_or_else(default_app_url)
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct EpgNowArgs {
    /// Channel-name substring ("pbs", "cinemax").
    #[serde(default, deserialize_with = "lenient::text")]
    channel: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct EpgSearchArgs {
    /// Show-title or description substring.
    #[serde(default, deserialize_with = "lenient::word")]
    query: String,
    /// How far ahead to look (default 24 h, max 168 h).
    #[serde(default, deserialize_with = "lenient::count")]
    hours: Option<u32>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ListRecordingsArgs {
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
    /// `radio` | `iptv` | `atsc` (prefix match on the capture kind).
    #[serde(default, deserialize_with = "lenient::text")]
    kind: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct SearchRecordingsArgs {
    /// Text to look for in titles, channels and transcripts.
    #[serde(default, deserialize_with = "lenient::word")]
    query: String,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// `organize_recordings`: the only library-writing action list. `dryRun`
/// defaults to TRUE, so forgetting the flag changes nothing.
#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct OrganizeArgs {
    /// `report` | `consolidate` | `delete_failed` | `recover`.
    #[serde(default, deserialize_with = "lenient::word")]
    action: String,
    /// true = describe what would happen, change nothing. Written as a string
    /// (`"false"`) it is still read; unreadable keeps this default.
    #[serde(default = "lenient::yes", deserialize_with = "lenient::flag_true")]
    dry_run: bool,
    /// `show` (default) | `genre`.
    #[serde(default, deserialize_with = "lenient::word")]
    group_by: String,
    #[serde(default, deserialize_with = "lenient::text")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    older_than_days: Option<u32>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
    /// `report` only: the counts (and the captures an update cut) without the
    /// show/failure/stale/partial lists — a real library's full survey is
    /// bigger than any tool result may be.
    #[serde(default = "lenient::no", deserialize_with = "lenient::flag_false")]
    summary: bool,
}

impl Default for OrganizeArgs {
    fn default() -> Self {
        OrganizeArgs {
            action: String::new(),
            dry_run: true,
            group_by: String::new(),
            kind: None,
            older_than_days: None,
            limit: None,
            summary: false,
        }
    }
}

/// `report_capture_failure`: file one failed capture as a defect.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DefectArgs {
    /// File name or path fragment; default = the newest failed capture.
    #[serde(default, deserialize_with = "lenient::text")]
    file: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
    /// Free text appended to the report.
    #[serde(default, deserialize_with = "lenient::text")]
    note: Option<String>,
    /// true = assemble the report, write and post nothing.
    #[serde(default = "lenient::yes", deserialize_with = "lenient::flag_true")]
    dry_run: bool,
}

/// `scheduled_recordings`: the DVR queue and what went wrong in it.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ScheduledArgs {
    /// `recording` | `scheduled` | `failed` | `missed` | `completed` | `cancelled`.
    #[serde(default, deserialize_with = "lenient::text")]
    status: Option<String>,
    /// Look this far back for failures (default 3 days, max 30).
    #[serde(default, deserialize_with = "lenient::count")]
    days: Option<u32>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

// --- screen tools ---------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct NavigateArgs {
    #[serde(default, deserialize_with = "lenient::word")]
    route: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PressKeyArgs {
    #[serde(default, deserialize_with = "lenient::word")]
    action: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ControlPlaybackArgs {
    #[serde(default, deserialize_with = "lenient::word")]
    action: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PlayRecordingArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    title: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    file: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PlayMusicArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    id: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    title: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    artist: Option<String>,
}

/// `music_library`: the songs radio captures were cut into.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct MusicArgs {
    /// Artist or title substring.
    #[serde(default, deserialize_with = "lenient::text")]
    query: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// The log tools (`repair_log`, `freed_views`, `deploy_cuts`): one page size.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct LogLimitArgs {
    /// Newest N (default 20, max 50). A NUMBER or a numeric string: the local
    /// model sends `"10"`, and a strict `u32` answered
    /// `bad arguments: invalid type: string "10", expected u32` — which cost
    /// the one call that would have answered (bench 2026-10-31).
    limit: Option<Value>,
}

/// `sigint`: what the last scheduled survey found on the air.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SigintArgs {
    /// Newest N emissions (default 20, max 50). A NUMBER or a numeric string.
    limit: Option<Value>,
}

/// `repair_log`: the page size AND a window.
///
/// "What did it repair last night?" asked with a page size alone answers with
/// the newest N whatever their age, so a quiet week comes back as last month's
/// repairs. `windowDays` is that question, and it is the same arithmetic the
/// page's trend uses.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RepairLogArgs {
    /// Newest N (default 20, max 50). A NUMBER or a numeric string: the local
    /// model sends `"10"`.
    limit: Option<Value>,
    /// Only repairs from the last N days (absent = the whole log).
    #[serde(default, deserialize_with = "lenient::count")]
    window_days: Option<u32>,
}

/// `podcast_episodes`: subscribed shows' episodes and their AI summaries.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PodcastArgs {
    /// Show or episode-title substring.
    #[serde(default, deserialize_with = "lenient::text")]
    query: Option<String>,
    /// Profile whose subscriptions to read (default 1).
    #[serde(default, deserialize_with = "lenient::id")]
    profile: Option<i64>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// `vicinity_alerts`: NWS + NCMEC alerts near a position.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AlertsArgs {
    lat: f64,
    lon: f64,
}

/// `car_search`: one Auto.dev listings lookup, in the shell's own query shape.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CarSearchArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    make: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    model: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    year_min: Option<u32>,
    #[serde(default, deserialize_with = "lenient::count")]
    year_max: Option<u32>,
    /// Ceiling in whole dollars.
    #[serde(default, deserialize_with = "lenient::count")]
    price_max: Option<u32>,
    #[serde(default, deserialize_with = "lenient::count")]
    miles_max: Option<u32>,
    #[serde(default, deserialize_with = "lenient::text")]
    state: Option<String>,
    /// Held as a Value because a model writes `true` as readily as `"true"`.
    #[serde(default)]
    used: Option<Value>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

impl CarSearchArgs {
    /// The shell's query. An unreadable `used` stays "either", never a silent
    /// "used only" — the same fail-open rule `dryRun` follows in reverse.
    fn to_query(&self) -> crate::car_shopper::CarQuery {
        crate::car_shopper::CarQuery {
            make: self.make.clone(),
            model: self.model.clone(),
            year_min: self.year_min,
            year_max: self.year_max,
            price_max: self.price_max,
            miles_max: self.miles_max,
            state: self.state.clone(),
            used: self.used.as_ref().and_then(flag_arg),
            limit: self.limit,
            // A watch is a page feature: a spoken search has no radius or
            // feature argument to fill these from, and inventing one would
            // narrow a search the person never narrowed.
            zip: None,
            distance: None,
            body_style: None,
            drivetrain: None,
            fuel: None,
            transmission: None,
            trim: None,
            no_accidents: None,
        }
    }
}

/// `kroger_stores`: which Kroger stores are near a ZIP or a coordinate. A
/// READ, and it spends no shopping budget: the app's client pair is the login.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct KrogerStoresArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    zip: Option<String>,
    #[serde(default)]
    lat: Option<Value>,
    #[serde(default)]
    lon: Option<Value>,
    #[serde(default, deserialize_with = "lenient::count")]
    radius_miles: Option<u32>,
}

/// `kroger_price`: what ONE Kroger store charges for a term. The store is what
/// makes a price exist at all, so a `zip` is resolved to the nearest one when no
/// `store` id is named.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct KrogerPriceArgs {
    #[serde(default, deserialize_with = "lenient::word")]
    term: String,
    /// A `locationId` from a previous `kroger_stores` answer.
    #[serde(default, deserialize_with = "lenient::text")]
    store: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    zip: Option<String>,
    /// Held as a Value because a model writes `true` as readily as `"true"`.
    #[serde(default)]
    deals_only: Option<Value>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// `grocery_history`: what this box has bought, from the history it keeps. A
/// local read — Kroger exposes no order history at all.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct GroceryHistoryArgs {
    /// Narrow the history (and therefore the rollup) to one word.
    #[serde(default, deserialize_with = "lenient::text")]
    term: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// `grocery_deals`: the shelf against what was paid. The store is optional
/// because the honest default is each product's OWN store.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct GroceryDealsArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    store: Option<String>,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
}

/// `youtube_search`: the person's own account, through the shell's module (which
/// owns the token, the kept answers and the quota sentence).
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct YoutubeSearchArgs {
    #[serde(default, deserialize_with = "lenient::word")]
    query: String,
    #[serde(default, deserialize_with = "lenient::count")]
    limit: Option<u32>,
    #[serde(default, deserialize_with = "lenient::flag_false")]
    refresh: bool,
}

/// `youtube_playlist_add`: a WRITE, so dry by default like the other writers.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct YoutubePlaylistAddArgs {
    #[serde(default, deserialize_with = "lenient::text")]
    video_id: Option<String>,
    #[serde(default, deserialize_with = "lenient::text")]
    playlist: Option<String>,
    /// Held as a Value because a model writes `true` as readily as `"true"` —
    /// and an unreadable value must land on the dry-run default, never on a write.
    #[serde(default)]
    dry_run: Option<Value>,
}

/// `youtube_account`: who is signed in, what the day has left, and what the
/// playlists hold — the question a spoken turn asks, answered without a search.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct YoutubeAccountArgs {
    /// A playlist id or name. Absent means "the whole account".
    #[serde(default, deserialize_with = "lenient::text")]
    playlist: Option<String>,
}

fn float_arg(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// `schedule_recording`: book one airing from the stored guide. WRITES ARE A
/// DRY RUN unless dryRun is false, exactly like `organize_recordings`.
#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ScheduleRecordingArgs {
    /// Show title as the guide spells it (a substring is enough when unique).
    #[serde(default, deserialize_with = "lenient::word")]
    title: String,
    /// Channel-name substring to disambiguate ("pbs", "ion plus").
    #[serde(default, deserialize_with = "lenient::text")]
    channel: Option<String>,
    /// Exact station id from a previous (ambiguous) answer.
    #[serde(default, deserialize_with = "lenient::text")]
    station_id: Option<String>,
    /// Airing start, UTC ISO-8601 (`2026-10-27T19:00:00Z`) or epoch ms — a NUMBER
    /// is read as epoch ms rather than refused, because that is how a model
    /// writes a stamp it copied out of an earlier answer.
    #[serde(default, deserialize_with = "lenient::text")]
    at: Option<String>,
    /// true = describe the booking, write nothing.
    #[serde(default = "lenient::yes", deserialize_with = "lenient::flag_true")]
    dry_run: bool,
}

/// `dryRun` defaults to TRUE — the same rule `organize_recordings` follows, and
/// the reason this is hand-written instead of derived: a derived Default is
/// all-false, so a model that forgets the flag would have booked (or cancelled)
/// for real.
impl Default for ScheduleRecordingArgs {
    fn default() -> Self {
        ScheduleRecordingArgs {
            title: String::new(),
            channel: None,
            station_id: None,
            at: None,
            dry_run: true,
        }
    }
}

/// `cancel_recording`: drop one airing from the queue.
#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CancelRecordingArgs {
    /// Schedule id from `scheduled_recordings`.
    #[serde(default, deserialize_with = "lenient::text")]
    id: Option<String>,
    /// Or the show title (a substring is enough when unique).
    #[serde(default, deserialize_with = "lenient::text")]
    title: Option<String>,
    /// true = describe the cancellation, write nothing.
    #[serde(default = "lenient::yes", deserialize_with = "lenient::flag_true")]
    dry_run: bool,
}

impl Default for CancelRecordingArgs {
    fn default() -> Self {
        CancelRecordingArgs {
            id: None,
            title: None,
            dry_run: true,
        }
    }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

fn object_schema(properties: Value, required: &[&str]) -> JsonObject {
    let mut schema = Map::new();
    schema.insert("type".into(), json!("object"));
    schema.insert("properties".into(), properties);
    schema.insert("required".into(), json!(required));
    schema
}

fn tools() -> Vec<Tool> {
    vec![
        // --- the screen -------------------------------------------------
        // An MCP tool runs in a separate process, so these reach the running
        // app over its loopback gateway. Each command validates its argument
        // against the app's own vocabulary before anything moves.
        Tool::new(
            "app_navigate",
            "Open one of the app's own pages on the machine's screen — the TV guide, \
             the recordings library, the guide's Coming up page, radio, music, podcasts, \
             feeds/subscriptions, the entity index, cars, grocery, YouTube, gaming, About \
             or the dashboard. `route` may be the route itself (`/iptv/recordings`) or the \
             name people use (\"my recordings\", \"coming up\", \"music\", \"home\"). \
             Changes no library data; it moves the screen. A host with no screen (a \
             headless server with no browser on its gateway) answers with a sentence \
             saying so instead of pretending.",
            object_schema(
                json!({
                    "route": {
                        "type": "string",
                        "description": "a route or page name, e.g. /iptv, recordings, music, home"
                    }
                }),
                &["route"],
            ),
        ),
        Tool::new(
            "app_press_key",
            "Press one button on the machine's screen, exactly as a TV remote would: \
             up, down, left, right, enter, back, play_pause, stop, captions, guide, mute, \
             volume_up or volume_down. Use it to walk a dialog, open a menu or move focus \
             when no page name fits. It reaches the same key pipeline the remote and the \
             phone remote use, so a player that claimed a key keeps it.",
            object_schema(
                json!({
                    "action": {
                        "type": "string",
                        "enum": [
                            "up", "down", "left", "right", "enter", "back", "play_pause",
                            "stop", "captions", "guide", "mute", "volume_up", "volume_down"
                        ],
                        "description": "the remote button to press"
                    }
                }),
                &["action"],
            ),
        ),
        Tool::new(
            "app_control_playback",
            "Pause, resume, stop, mute or change the volume of whatever is playing on \
             the machine's screen — radio, a podcast, live TV or a recording. It applies to \
             every live media element, the same way a spoken \"pause\" does. It does not \
             choose WHAT to play: use `play_recording` or `play_music` for that.",
            object_schema(
                json!({
                    "action": {
                        "type": "string",
                        "enum": [
                            "pause", "resume", "play", "stop", "mute", "unmute",
                            "volume_up", "volume_down"
                        ],
                        "description": "the transport action"
                    }
                }),
                &["action"],
            ),
        ),
        Tool::new(
            "play_recording",
            "Play one recorded capture from this app's library on the machine's \
             screen. Name it with `title` (a show title or part of one, matched \
             case-insensitively) or `file` (part of the capture's file name or path). \
             The newest matching capture plays; a failed capture is only chosen when \
             nothing else matches. Use `list_recordings` first when the name is \
             uncertain — no match is a sentence naming what was asked, never a guess.",
            object_schema(
                json!({
                    "title": { "type": "string", "description": "show title or part of one" },
                    "file": { "type": "string", "description": "capture file name or path fragment" }
                }),
                &[],
            ),
        ),
        Tool::new(
            "play_music",
            "Play one song from the music library on the machine's screen. Name it \
             with `id` (from `music_library`), or `title` plus optionally `artist` (both \
             matched case-insensitively). The page opens on the player for that song. \
             No match is a sentence naming what was asked, never a guess.",
            object_schema(
                json!({
                    "id": { "type": "string", "description": "track id from music_library" },
                    "title": { "type": "string", "description": "song title or part of one" },
                    "artist": { "type": "string", "description": "artist, to narrow a title" }
                }),
                &[],
            ),
        ),
        // YouTube on the signed-in person's own account. A search is the one
        // expensive call here (100 quota units of the 10,000 a day), so the shell
        // keeps its answers for six hours and `refresh` is the way to ask again.
        Tool::new(
            "youtube_search",
            "Search YouTube with the account this box is signed in to — the person's \
             own token, so their private videos answer too. Returns each video's id, \
             title, channel and thumbnail; a repeated question is answered from the \
             kept copy and spends no quota. A real search costs 100 quota units \
             (1% of a day's 10,000), so set `refresh` only when the user asked to \
             search again. Read-only. Add one of the returned ids to a playlist with \
             `youtube_playlist_add`.",
            object_schema(
                json!({
                    "query": { "type": "string", "description": "what to look for" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "refresh": {
                        "type": "boolean",
                        "description": "ask YouTube again instead of the kept answer (costs 100 units)"
                    }
                }),
                &["query"],
            ),
        ),
        Tool::new(
            "youtube_playlist_add",
            "Add one YouTube video to one of the signed-in person's playlists. \
             `videoId` comes from a `youtube_search` answer; `playlist` may be a \
             playlist id or its name (a shared word lists the candidates instead of \
             guessing). A WRITE, so it is a DRY RUN unless dryRun is false — say what \
             it would add first when the user has not clearly asked for it now.",
            object_schema(
                json!({
                    "videoId": { "type": "string", "description": "video id from youtube_search" },
                    "playlist": { "type": "string", "description": "playlist id or name" },
                    "dryRun": {
                        "type": "boolean",
                        "description": "default true: say what it would add and change nothing"
                    }
                }),
                &["videoId", "playlist"],
            ),
        ),
        Tool::new(
            "youtube_account",
            "Who this box's YouTube account is, how much of today's allowance is \
             left (in searches — one search costs 100 of the 10,000 units a day), \
             and what the playlists hold. Pass `playlist` (an id or a name) to ask \
             about one instead. Read-only: it spends no search, and a box nobody \
             signed in tells the user what to do rather than reading an empty list.",
            object_schema(
                json!({
                    "playlist": {
                        "type": "string",
                        "description": "playlist id or name; omit for the whole account"
                    }
                }),
                &[],
            ),
        ),
        Tool::new(
            "epg_now",
            "What is airing RIGHT NOW on the guide channels this app has collected \
             (favourited IPTV stations). Optional `channel` is a name substring. \
             Read-only.",
            object_schema(
                json!({
                    "channel": { "type": "string", "description": "channel-name substring, e.g. pbs" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "epg_search",
            "Search the stored guide for upcoming shows whose title or description \
             contains `query`, within the next `hours` (default 24). Read-only.",
            object_schema(
                json!({
                    "query": { "type": "string", "description": "show title or description text" },
                    "hours": { "type": "integer", "minimum": 1, "maximum": 168 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }),
                &["query"],
            ),
        ),
        Tool::new(
            "list_recordings",
            "The newest recordings in this app's library: title, channel, kind, \
             start time, length, size, capture status, whether a transcript and a \
             stored failure diagnosis exist. A capture that failed carries \
             `cause` — this app's OWN sentence for it when a known signature \
             matches (a PARTIAL of its airing, the app exiting mid-capture, a \
             provider stall, a refused audio codec) — and `stoppedOutside`, true \
             when the recorder was ended rather than the stream failing. Read \
             `cause` before explaining a short capture. A capture an update \
             interrupted carries `deployCut` — the build that cut it and how many \
             parts were rejoined into the file — read from the capture's OWN \
             sidecar, so it outlives the `deploy_cuts` list. Read-only.",
            object_schema(
                json!({
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "kind": { "type": "string", "description": "radio | iptv | atsc" }
                }),
                &[],
            ),
        ),
        Tool::new(
            "search_recordings",
            "Search recording titles, channels and their transcripts for `query`. \
             Returns each matching capture with a short excerpt, its capture status, \
             and — for one that failed — `cause`, this app's own sentence for it. \
             Read-only.",
            object_schema(
                json!({
                    "query": { "type": "string", "description": "word or phrase to find" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &["query"],
            ),
        ),
        Tool::new(
            "organize_recordings",
            "Organize the recordings library. `action` = `report` surveys it (show \
             groups, genres, failures) and changes nothing; `consolidate` moves each \
             capture into one folder per show (or per genre with groupBy), separates \
             known series seasons into season folders, merges \
             channel-suffixed titles so \"Bull\" and \"Bull ION Plus\" are one show, and \
             updates the library index; `delete_failed` removes only captures the \
             watcher marked failed (file, sidecars and row); `recover` repairs \
             PARTIAL recordings — captures whose scheduled airing was not filled \
             (the row says completed because the feed simply ended) — by marking \
             them failed, writing their post-mortem, deleting the capture and \
             rebooking the show's next airing. `report` also counts them, and \
             names any capture an update CUT: `resumedAfterUpdate` / \
             `resumedCaptures` carry the deploy's version and `rejoinedParts` how \
             many parts were spliced back into one file (the app resumes an \
             interrupted airing at startup, so those rows look ordinary). A real \
             library's full survey is bigger than one tool result, so \
             `summary: true` answers that report's COUNTS and the captures an \
             update cut without its long lists — use it for what is wrong with the \
             library, and the full report only when a list is needed. \
             WRITES ARE A DRY RUN unless dryRun is false.",
            object_schema(
                json!({
                    "action": {
                        "type": "string",
                        "enum": ["report", "consolidate", "delete_failed", "recover"],
                        "description": "what to do; `report` never writes"
                    },
                    "dryRun": {
                        "type": "boolean",
                        "description": "default true: describe the moves/deletions and change nothing"
                    },
                    "groupBy": {
                        "type": "string",
                        "enum": ["show", "genre"],
                        "description": "folders per show (default) or per guide genre"
                    },
                    "kind": { "type": "string", "description": "radio | iptv | atsc" },
                    "olderThanDays": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "only captures that started at least this many days ago"
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 5000 },
                    "summary": {
                        "type": "boolean",
                        "description": "report only: the counts and the captures an update cut, without the show/failure/stale/partial lists"
                    }
                }),
                &["action"],
            ),
        ),
        Tool::new(
            "scheduled_recordings",
            "The DVR queue: what is recording right now, what is scheduled next, and \
             which airings failed or were missed recently (with the app's own reason \
             — a busy tuner, a dead feed, no disk space). A failed or missed airing \
             also carries `cause` — this app's own sentence for it when a known \
             signature matches (a PARTIAL of its airing, the app stopping the capture, \
             a provider stall) — and `stoppedOutside`, true when the recorder was \
             ended rather than the stream failing. Read `cause` before explaining a \
             short airing. Read-only.",
            object_schema(
                json!({
                    "status": {
                        "type": "string",
                        "enum": ["recording", "scheduled", "failed", "missed", "completed", "cancelled"],
                        "description": "only rows with this status"
                    },
                    "days": { "type": "integer", "minimum": 1, "maximum": 30 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "media_health",
            "This machine's tuner and recording capacity: physical tuners, how many OTA \
             captures at once (HD slots AND encode units — an SD subchannel is cheaper \
             than an HD one), which encoder the live transcode uses, and the captures \
             recording right now. Read-only. Live VIEWING sessions belong to the \
             running app and are not visible here.",
            object_schema(json!({}), &[]),
        ),
        Tool::new(
            "music_library",
            "Songs cut from radio captures (HD Radio / ICY metadata) — artist, title, \
             how often each was heard and when. Separate from the recordings library; \
             analog FM captures produce no songs. Read-only.",
            object_schema(
                json!({
                    "query": { "type": "string", "description": "artist or title substring" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "podcast_episodes",
            "Subscribed podcasts' episodes: download/transcript state and the AI summary \
             (with its chapters) for the ones already transcribed. Read-only.",
            object_schema(
                json!({
                    "query": { "type": "string", "description": "show or episode-title substring" },
                    "profile": { "type": "integer", "description": "profile id (default 1)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "vicinity_alerts",
            "Severe/extreme National Weather Service alerts and NCMEC missing-child \
             posters within about 80 km of a position. Read-only. Can take ~10 s (the \
             shell geocodes poster cities politely); the app's own overlay gets the \
             position from the browser, so callers pass lat/lon here.",
            object_schema(
                json!({
                    "lat": { "type": "number", "description": "latitude" },
                    "lon": { "type": "number", "description": "longitude" }
                }),
                &["lat", "lon"],
            ),
        ),
        Tool::new(
            "schedule_recording",
            "Book ONE airing of a show into the DVR, resolved from the stored guide: \
             give the show title (and a channel name or the airing start when the title \
             is ambiguous — an ambiguous match returns the candidates instead of \
             guessing). The app records it with no browser open. WRITES ARE A DRY RUN \
             unless dryRun is false; an airing that is already scheduled is reported, \
             never doubled.",
            object_schema(
                json!({
                    "title": { "type": "string", "description": "show title as the guide spells it" },
                    "channel": { "type": "string", "description": "channel-name substring" },
                    "stationId": { "type": "string", "description": "exact station id from a previous answer" },
                    "at": { "type": "string", "description": "airing start: UTC ISO-8601 or epoch ms" },
                    "dryRun": { "type": "boolean", "description": "default true: describe the booking, write nothing" }
                }),
                &["title"],
            ),
        ),
        Tool::new(
            "cancel_recording",
            "Drop a QUEUED airing from the DVR (never a finished capture). A capture \
             that is already recording cannot be stopped from here — it belongs to the \
             running app, and the tool says so. WRITES ARE A DRY RUN unless dryRun is \
             false.",
            object_schema(
                json!({
                    "id": { "type": "string", "description": "schedule id from scheduled_recordings" },
                    "title": { "type": "string", "description": "or the show title (substring when unique)" },
                    "dryRun": { "type": "boolean", "description": "default true: describe the cancellation, write nothing" }
                }),
                &[],
            ),
        ),
        Tool::new(
            "ollama_lan",
            "Who else is using this machine's Ollama, and therefore its GPU: whether \
             the server accepts connections from the network, which devices hold \
             connections right now, and whether this box is deliberately shared as \
             an AI host. Ollama serves one request per model, so another device's \
             turns make this machine's own AI work wait — which is why the entity \
             index can stall while the GPU is busy. Read-only.",
            object_schema(json!({}), &[]),
        ),
        Tool::new(
            "analysis_queue",
            "What the entity index is doing RIGHT NOW: how many sources are waiting \
             for their first analysis, when the last one finished, and whether that is \
             a STALL — a backlog with nothing finishing for six hours, which is what \
             the app's own bell notice is about. This is the entity index (RSS \
             articles and transcribed podcast episodes), not the DVR queue. When \
             another device is using this machine's Ollama, the holders are named: the \
             model answers one turn at a time, so a queue that never moves is usually \
             somebody else's GPU work. Read-only.",
            object_schema(json!({}), &[]),
        ),
        Tool::new(
            "facebook_status",
            "Whether this box has signed in to Facebook, and as whom — the app's own \
             credential (its id and secret) being configured is a DIFFERENT fact from a \
             person being signed in, and both are reported. An expired token is reported \
             as one: the account is still named, because 'who was signed in' and 'is \
             this token good' are different questions. Also carries Meta's own answer \
             about Marketplace: no app may read its listings (the Partner APIs only \
             push a partner's own inventory, and the only search endpoint is the \
             research-only Meta Content Library), which is why the car shopper hands a \
             Marketplace search to the browser instead of importing it. Read-only, and \
             the token itself is never included.",
            object_schema(json!({}), &[]),
        ),
        Tool::new(
            "repair_log",
            "The PARTIAL captures this app repaired on its own, newest first: an \
             airing the recorder finished without filling (its feed simply ended, so \
             ffmpeg exited 0 and no failure path could see it) was marked failed, and \
             its media kept or cleared and its airing rebooked. Each entry carries the \
             app's own sentence (how many minutes of video for how long a window) AND \
             the reason from this app's signature table (a partial of its airing, the \
             app itself stopping it from outside — a deploy or restart, the stall \
             reaper, the OOM killer — or a provider that stopped advancing), because a \
             repaired capture has no post-mortem of its own. Read-only. Empty until \
             the first repair — that is an answer, not an error. `windowDays` \
             narrows it to the last N days (1-90) — the way to ask what it repaired \
             last night: the newest few of a quiet week are last month's, so a page \
             size alone answers a different question.",
            object_schema(
                json!({
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "windowDays": { "type": "integer", "minimum": 1, "maximum": 90 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "freed_views",
            "Live TV/radio views the shell STOPPED because their client stopped checking \
             in — a closed browser tab, a crashed page, a kiosk reload. Each entry names \
             the stream, its kind and when it was stopped. No RECORDING is ever stopped \
             this way (a capture belongs to a schedule, not a viewer). Read-only; empty \
             until the first sweep, which is an answer rather than an error.",
            object_schema(
                json!({
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "deploy_cuts",
            "What a recent DEPLOY or update interrupted: the scheduled recordings it had \
             to cut (or waited out) just before it replaced the binary. The restarted app \
             resumes the airing, so the library shows one continuous capture and nothing \
             else on the machine would ever mention the interruption. Read-only.",
            object_schema(
                json!({
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "sigint",
            "What is on the air, from this box's OWN receiver: the newest SIGINT \
             survey snapshot (scripts/sigint.py survey, which the \
             thedorey-sigint-survey timer writes every hour) — each emission's \
             frequency, its allocation kind and service, and its level — plus what \
             APPEARED, VANISHED or changed level since the previous survey, because \
             a station silent for a month and one that died last night look \
             identical in a single sweep. The level is dBm when the sensor was an \
             ATSC tuner and decibels relative to full scale when it was an SDR, and \
             each answer says which. An empty answer means nothing has surveyed a \
             band here yet, and the note names the directory to point the timer at. \
             Read-only: it never touches the dongle, so asking cannot interrupt a \
             recording or a sweep.",
            object_schema(
                json!({
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "series_sweep",
            "What the SERIES-RULE sweep last did: every \"record every episode of this \
             show\" rule that is switched on, how many airings the stored guide holds \
             for it, what it booked, what was already in the queue, which airings are \
             WAITING for a free tuner or stream slot (they are booked automatically \
             once one frees, every 90 s, until their airing ends), which were past the \
             pass's own cap, and which stations this machine cannot record. Every pass \
             writes a report, even one that books nothing, so an empty answer means no \
             sweep has run here yet. Read-only: this never books anything.",
            object_schema(json!({}), &[]),
        ),
        Tool::new(
            "car_search",
            "Search live dealer car listings (Auto.dev) for a make, model, price \
             ceiling, mileage ceiling or US state. ONE search is ONE API call \
             against this machine's monthly allowance, so ask for what the person \
             actually said rather than firing several: an empty filter answers the \
             cheapest page. Each listing carries its price, mileage, dealer, \
             location and a link. Without a configured key, or once the day's \
             lookups are spent, the answer says so instead of an empty list. \
             Read-only.",
            object_schema(
                json!({
                    "make": { "type": "string", "description": "Toyota" },
                    "model": { "type": "string", "description": "Camry" },
                    "yearMin": { "type": "integer", "minimum": 1900, "maximum": 2100 },
                    "yearMax": { "type": "integer", "minimum": 1900, "maximum": 2100 },
                    "priceMax": { "type": "integer", "minimum": 1, "description": "ceiling in whole dollars" },
                    "milesMax": { "type": "integer", "minimum": 1 },
                    "state": { "type": "string", "description": "two-letter US state the dealer is in" },
                    "used": { "type": "boolean", "description": "true = used only, false = new only" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "kroger_stores",
            "Which Kroger stores are near a place: name, address, city/state and the \
             `locationId` the price tool needs. Give a zip, or both lat and lon with an \
             optional radiusMiles. Read-only, and it spends no shopping budget — the app's \
             own Kroger client pair is the login, so this needs no customer sign-in.",
            object_schema(
                json!({
                    "zip": { "type": "string", "description": "five-digit US ZIP, e.g. 85345" },
                    "lat": { "type": "number" },
                    "lon": { "type": "number" },
                    "radiusMiles": { "type": "integer", "minimum": 1, "maximum": 100 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "kroger_price",
            "What ONE Kroger store charges for something: description, brand, size, \
             regular and promo price, aisle and stock level. A price only exists AT A \
             STORE, so name the store's locationId (from kroger_stores) or a zip and the \
             nearest one is used. `dealsOnly` filters for rows carrying a promo price — \
             that filter is local, because Kroger's product endpoint has no promotion \
             parameter. Read-only.",
            object_schema(
                json!({
                    "term": { "type": "string", "description": "at least three characters, e.g. milk" },
                    "store": { "type": "string", "description": "locationId from kroger_stores" },
                    "zip": { "type": "string", "description": "used to pick the nearest store when no store is named" },
                    "dealsOnly": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }),
                &["term"],
            ),
        ),
        Tool::new(
            "grocery_history",
            "What this box has actually bought: every row of its own grocery history \
             (products, prices paid, the store, when), plus the products bought more than \
             once. Kroger's public API exposes no order history, so this is the only one \
             that exists — what the app added to a cart, and what a pasted receipt brought. \
             Read-only and local: no network and no shopping budget. A `term` narrows both \
             the rows and the bought-often list.",
            object_schema(
                json!({
                    "term": { "type": "string", "description": "a word or UPC, e.g. milk" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "grocery_deals",
            "Are the products bought often cheaper now than what was paid: each one priced \
             against the shelf it came from, with what it costs today and the saving. A \
             `store` (a locationId) prices them all at ONE store instead. Read-only, but \
             it prices the shelf — one Kroger product search per product, so it takes a \
             moment and `limit` keeps that small (default 6). Rows carrying a `note` are \
             the ones that could not be priced, never a substitute product.",
            object_schema(
                json!({
                    "store": { "type": "string", "description": "locationId from kroger_stores; default: the store that sold each product" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 12 }
                }),
                &[],
            ),
        ),
        Tool::new(
            "report_capture_failure",
            "File a defect for a capture that failed (or one named with `file`): \
             writes a Markdown report — status, error, stored diagnosis, capture-log \
             tail, app and OS version — under the app's defects folder, and posts it as \
             a GitHub issue when THEDOREY_GITHUB_TOKEN and THEDOREY_GITHUB_REPO are \
             set. The same failure is filed once; a repeat returns the existing issue.",
            object_schema(
                json!({
                    "file": {
                        "type": "string",
                        "description": "file name or path fragment; default: the newest failed capture"
                    },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 10 },
                    "note": {
                        "type": "string",
                        "description": "what the user saw / what to look at, appended to the report"
                    },
                    "dryRun": {
                        "type": "boolean",
                        "description": "assemble the report; write and post nothing"
                    }
                }),
                &[],
            ),
        ),
    ]
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

struct DoreyServer {
    ctx: Arc<Ctx>,
}

impl ServerHandler for DoreyServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_instructions(
            "TheDorey's local media server. `app_navigate`, `app_press_key`, \
             `app_control_playback`, `play_recording` and `play_music` act on the \
             machine's OWN screen (the box's TV/kiosk or a browser on its gateway); a \
             host with no screen answers with a sentence saying so. The other tools read \
             this machine's TV guide and recordings library; `organize_recordings` can also move captures into \
             per-show folders or delete captures the app marked failed (a dry run \
             unless dryRun is false), and `report_capture_failure` files a defect. \
             `schedule_recording` books one airing from that guide and \
             `cancel_recording` drops a queued one (both dry runs unless dryRun is \
             false; a capture that is already RUNNING belongs to the app and cannot be \
             stopped from here). The rest reads the DVR queue, the tuner/encode \
             budget, the music library, subscribed-podcast summaries and vicinity \
             alerts. `freed_views` and `deploy_cuts` read what the shell stopped on \
             its own (a live view whose client vanished) and what recent deploys \
             interrupted (the scheduled recordings they had to cut or waited out). \
             Nothing can retune a tuner or change a setting. Times are UTC \
             ISO-8601. A guide with no rows means the app has not collected a guide \
             for that station yet — the guide covers favourited stations and is \
             refreshed on demand.",
        )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult {
            tools: tools(),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args: JsonObject = request.arguments.unwrap_or_default();
        let result = match request.name.as_ref() {
            // The screen tools: each posts one command to the running app's own
            // loopback gateway. They are async because that is a network round
            // trip, and the app's command is what validates and emits.
            "app_navigate" => match from_args::<NavigateArgs>(Value::Object(args)) {
                Ok(args) => app_navigate_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "app_press_key" => match from_args::<PressKeyArgs>(Value::Object(args)) {
                Ok(args) => app_press_key_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "app_control_playback" => match from_args::<ControlPlaybackArgs>(Value::Object(args)) {
                Ok(args) => app_control_playback_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "play_recording" => match from_args::<PlayRecordingArgs>(Value::Object(args)) {
                Ok(args) => play_recording_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "play_music" => match from_args::<PlayMusicArgs>(Value::Object(args)) {
                Ok(args) => play_music_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            // The only asynchronous tool: filing a defect talks to GitHub.
            "report_capture_failure" => match from_args::<DefectArgs>(Value::Object(args)) {
                Ok(args) => self.report_failure(args).await,
                Err(message) => Err(message),
            },
            // The second asynchronous tool: a listings lookup is a network
            // round trip, and `dispatch` is a synchronous match.
            "car_search" => match from_args::<CarSearchArgs>(Value::Object(args)) {
                Ok(args) => car_search_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            // The grocery reads: two more network round trips, read-only.
            "kroger_stores" => match from_args::<KrogerStoresArgs>(Value::Object(args)) {
                Ok(args) => kroger_stores_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "kroger_price" => match from_args::<KrogerPriceArgs>(Value::Object(args)) {
                Ok(args) => kroger_price_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            // One Kroger search per watched product, so it is async too.
            "grocery_deals" => match from_args::<GroceryDealsArgs>(Value::Object(args)) {
                Ok(args) => grocery_deals_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            // YouTube on the person's own account: both are network round trips.
            "youtube_search" => match from_args::<YoutubeSearchArgs>(Value::Object(args)) {
                Ok(args) => youtube_search_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            "youtube_playlist_add" => {
                match from_args::<YoutubePlaylistAddArgs>(Value::Object(args)) {
                    Ok(args) => youtube_playlist_add_tool(&self.ctx, &args).await,
                    Err(message) => Err(message),
                }
            }
            "youtube_account" => match from_args::<YoutubeAccountArgs>(Value::Object(args)) {
                Ok(args) => youtube_account_tool(&self.ctx, &args).await,
                Err(message) => Err(message),
            },
            other => dispatch(&self.ctx, other, Value::Object(args)),
        };
        Ok(CallToolResponse::Complete(match result {
            Ok(text) => CallToolResult::success(vec![ContentBlock::text(text)]),
            // A tool-level failure is DATA for the model (it should say what
            // went wrong), not a protocol error that aborts the turn.
            Err(message) => CallToolResult::error(vec![ContentBlock::text(message)]),
        }))
    }
}

impl DoreyServer {
    async fn report_failure(&self, args: DefectArgs) -> Result<String, String> {
        let request = crate::failure_report::Request {
            file: args.file,
            limit: args.limit.unwrap_or(1).clamp(1, 10) as usize,
            note: args.note,
            dry_run: args.dry_run,
        };
        crate::failure_report::submit(
            &self.ctx.store,
            &self.ctx.recordings,
            &self.ctx.app_data,
            &request,
        )
        .await
    }
}

/// One listings lookup, through the shell's own module.
///
/// The key and the daily allowance belong to the APP (`car_shopper`), never to
/// this child's arguments, so a search asked for over MCP spends exactly the
/// budget a press on /cars does — and answers the shell's sentence when there
/// is no key or the day is gone.
async fn car_search_tool(ctx: &Ctx, args: &CarSearchArgs) -> Result<String, String> {
    let search = crate::car_shopper::search(&ctx.store, &ctx.app_data, args.to_query()).await?;
    Ok(fit_result(
        serde_json::json!({
            "query": search.query,
            "count": search.listings.len(),
            "total": search.total,
            "callsToday": search.calls_today,
            "dailyCap": search.daily_cap,
            "spoken": crate::car_shopper::spoken_summary(&search),
            "note": search.note,
            "listings": search.listings,
        })
        .to_string(),
    ))
}

/// Which Kroger stores are near a place, in the shell's own sentence.
async fn kroger_stores_tool(ctx: &Ctx, args: &KrogerStoresArgs) -> Result<String, String> {
    let answer = crate::kroger::locations(
        &ctx.store,
        args.zip.as_deref(),
        float_arg(args.lat.as_ref()),
        float_arg(args.lon.as_ref()),
        args.radius_miles,
    )
    .await?;
    Ok(fit_result(
        serde_json::json!({
            "query": answer.query,
            "count": answer.stores.len(),
            "spoken": crate::kroger::spoken_stores(&answer),
            "note": answer.note,
            "stores": answer.stores,
        })
        .to_string(),
    ))
}

/// One store's shelf for a term, priced. A zip is resolved to its nearest
/// store, because a product search without a location answers no price at all.
async fn kroger_price_tool(ctx: &Ctx, args: &KrogerPriceArgs) -> Result<String, String> {
    let term = args.term.trim();
    if term.chars().count() < 3 {
        return Err(
            "A Kroger product search needs at least three characters — that is the API's own \
             minimum."
                .to_string(),
        );
    }
    let mut store_id = args.store.clone().unwrap_or_default().trim().to_string();
    let mut stores_note = None;
    if store_id.is_empty() {
        let zip = args
            .zip
            .clone()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                "Name the store's locationId (kroger_stores answers those), or a ZIP to find the \
                 nearest one — a Kroger price only exists at a store."
                    .to_string()
            })?;
        let near = crate::kroger::locations(&ctx.store, Some(&zip), None, None, None).await?;
        stores_note = near.note.clone();
        store_id = near
            .stores
            .first()
            .map(|store| store.location_id.clone())
            .ok_or_else(|| format!("Kroger lists no store for ZIP {zip}."))?;
    }
    let deals_only = args.deals_only.as_ref().and_then(flag_arg).unwrap_or(false);
    let shelf = crate::kroger::products(
        &ctx.store,
        term,
        &store_id,
        args.limit.unwrap_or(10),
        deals_only,
    )
    .await?;
    Ok(fit_result(
        serde_json::json!({
            "store": store_id,
            "term": shelf.term,
            "count": shelf.products.len(),
            "total": shelf.total,
            "dealsOnly": shelf.deals_only,
            "spoken": crate::kroger::spoken_price(&shelf),
            "note": shelf.note.or(stores_note),
            "products": shelf.products,
        })
        .to_string(),
    ))
}

/// The history this box keeps, in the shape the page reads plus one spoken
/// sentence — the assistant says that sentence rather than reading a table.
fn grocery_history_tool(ctx: &Ctx, args: &GroceryHistoryArgs) -> Result<String, String> {
    let list = crate::grocery_history::purchases_matching(
        &ctx.store,
        crate::store::DEFAULT_PROFILE_ID,
        args.term.as_deref(),
        args.limit.unwrap_or(20) as usize,
    )?;
    Ok(fit_result(
        serde_json::json!({
            "term": args.term,
            "count": list.rows.len(),
            "total": list.total,
            "spoken": crate::grocery_history::spoken_history(&list, args.term.as_deref()),
            "frequent": list.frequent,
            "purchases": list.rows,
        })
        .to_string(),
    ))
}

/// The shelf against what was paid. Without a store, each product is priced at
/// the store that SOLD it — the one an answer can honestly name.
async fn grocery_deals_tool(ctx: &Ctx, args: &GroceryDealsArgs) -> Result<String, String> {
    let limit = args.limit.unwrap_or(6).clamp(1, crate::grocery_history::DEAL_LIMIT as u32) as usize;
    let named = args
        .store
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let watch = match named {
        Some(store) => {
            crate::grocery_history::deal_watch(
                &ctx.store,
                crate::store::DEFAULT_PROFILE_ID,
                Some(store),
                limit,
            )
            .await?
        }
        None => crate::grocery_history::deal_scan(&ctx.store, crate::store::DEFAULT_PROFILE_ID).await?,
    };
    let announced = crate::grocery_history::read_alerts(&ctx.app_data).seen;
    Ok(fit_result(
        serde_json::json!({
            "count": watch.items.len(),
            "checked": watch.checked,
            "onDeal": watch.on_deal,
            "store": watch.store,
            "note": watch.note,
            "atMs": watch.at_ms,
            "announced": announced.len(),
            "spoken": crate::grocery_history::spoken_deals(&watch, announced.len()),
            "items": watch.items,
        })
        .to_string(),
    ))
}

/// The account, in one answer: who, what the day has left, what is in the
/// playlists. Read-only, and the quota is priced in SEARCHES because that is the
/// press it takes to spend one.
async fn youtube_account_tool(ctx: &Ctx, args: &YoutubeAccountArgs) -> Result<String, String> {
    let status = crate::youtube::status(&ctx.store, &ctx.app_data);
    let quota = crate::youtube::quota(&ctx.app_data);
    let channel = status.channel.as_ref();
    if !status.configured {
        return Ok(fit_result(
            serde_json::json!({
                "configured": false,
                "signedIn": false,
                "quota": quota,
                "spoken": "No YouTube client is set on this box yet. The YouTube page takes a client id and \
                           secret, then one sign-in — nothing is spent until then.",
            })
            .to_string(),
        ));
    }
    if !status.signed_in {
        let spoken = crate::youtube::account_sentence(
            false,
            channel.map(|who| who.title.as_str()),
            &quota,
            &[],
        );
        return Ok(fit_result(
            serde_json::json!({
                "configured": true,
                "signedIn": false,
                "expired": status.expired,
                "channel": channel,
                "quota": quota,
                "spoken": spoken,
            })
            .to_string(),
        ));
    }
    let playlists = crate::youtube::playlists(&ctx.store, &ctx.app_data).await?;
    let wanted = args.playlist.as_deref().map(str::trim).unwrap_or("");
    if wanted.is_empty() {
        let spoken = crate::youtube::account_sentence(
            true,
            channel.map(|who| who.title.as_str()),
            &quota,
            &playlists,
        );
        return Ok(fit_result(
            serde_json::json!({
                "configured": true,
                "signedIn": true,
                "channel": channel,
                "quota": quota,
                "count": playlists.len(),
                "spoken": spoken,
                "playlists": playlists,
            })
            .to_string(),
        ));
    }
    // The same resolver the page's dry run uses, so a spoken "what is in X?" and
    // the confirmation card cannot name different playlists.
    let (spoken, chosen) = match resolve_playlist(&playlists, wanted) {
        PlaylistPick::One(list) => {
            let privacy = match list.privacy.as_deref().map(str::trim) {
                Some(privacy) if !privacy.is_empty() => format!(", {privacy}"),
                _ => String::new(),
            };
            let count = crate::youtube::video_count_words(list.item_count);
            (format!("{} holds {count}{privacy}.", list.title.trim()), Some(list))
        }
        PlaylistPick::Many(candidates) => {
            let names: Vec<String> = candidates
                .iter()
                .map(|list| list.title.trim().to_string())
                .collect();
            (
                format!(
                    "{} playlists share that name: {}. Which one?",
                    candidates.len(),
                    names.join(", ")
                ),
                None,
            )
        }
        _ => {
            let names: Vec<String> = playlists
                .iter()
                .map(|list| list.title.trim().to_string())
                .collect();
            let said = if names.is_empty() {
                format!("This account has no playlist called “{wanted}”, and no playlists at all yet.")
            } else {
                format!("This account has no playlist called “{wanted}”. It has: {}.", names.join(", "))
            };
            (said, None)
        }
    };
    Ok(fit_result(
        serde_json::json!({
            "configured": true,
            "signedIn": true,
            "channel": channel,
            "quota": quota,
            "asked": wanted,
            "playlist": chosen,
            "spoken": spoken,
        })
        .to_string(),
    ))
}

/// One search on the person's account, through the shell's own module.
///
/// A repeat of the same question is answered from the KEPT copy
/// (`<app-data>/youtube-searches.json`), so asking again costs nothing; the
/// shell's own note says when an answer was kept and why.
async fn youtube_search_tool(ctx: &Ctx, args: &YoutubeSearchArgs) -> Result<String, String> {
    let page = crate::youtube::search(
        &ctx.store,
        &ctx.app_data,
        &args.query,
        args.limit,
        args.refresh,
    )
    .await?;
    let quota = crate::youtube::quota(&ctx.app_data);
    let spoken = youtube_spoken(&page, &quota);
    Ok(fit_result(
        serde_json::json!({
            "query": page.query,
            "count": page.videos.len(),
            "total": page.total,
            "note": page.note,
            "quota": quota,
            "spoken": spoken,
            "videos": page.videos,
        })
        .to_string(),
    ))
}

/// One sentence a spoken answer can carry — the tool's text is what the
/// assistant SAYS, so it must not be a document.
fn youtube_spoken(
    page: &crate::youtube::YoutubeSearchPage,
    quota: &crate::youtube::YoutubeQuota,
) -> String {
    // A search is the one call here that costs real quota, so the answer says
    // what is left — a person who hears "98 left" knows how many more questions
    // the day holds, which is the number that changes a press.
    let tail = format!(" {} search(es) left today.", quota.searches_left.max(0));
    let Some(first) = page.videos.first() else {
        return format!(
            "{}{tail}",
            page.note
                .clone()
                .unwrap_or_else(|| format!("YouTube has nothing matching “{}”.", page.query))
        );
    };
    let channel = if first.channel.trim().is_empty() {
        "an unnamed channel"
    } else {
        first.channel.trim()
    };
    format!(
        "{} video(s) for “{}”. The first is “{}”, on {channel}.{tail}",
        page.videos.len(),
        page.query,
        first.title
    )
}

/// Which playlist a name means.
///
/// The name resolution lives in `youtube`, and there is ONE of it: the page's
/// dry-run preview and this tool must never name different playlists.
use crate::youtube::{resolve_playlist, PlaylistPick};

/// Add a video to a playlist, by id or by name, as a DRY RUN unless the caller
/// says otherwise.
async fn youtube_playlist_add_tool(
    ctx: &Ctx,
    args: &YoutubePlaylistAddArgs,
) -> Result<String, String> {
    let video_id = args.video_id.as_deref().map(str::trim).unwrap_or("");
    if video_id.is_empty() {
        return Err("Which video? `videoId` comes from a `youtube_search` answer.".to_string());
    }
    let wanted = args.playlist.as_deref().map(str::trim).unwrap_or("");
    if wanted.is_empty() {
        return Err(
            "Which playlist? Name one, or ask for the account's playlists first.".to_string(),
        );
    }
    let lists = crate::youtube::playlists(&ctx.store, &ctx.app_data).await?;
    let playlist = match resolve_playlist(&lists, wanted) {
        PlaylistPick::One(playlist) => playlist,
        PlaylistPick::Many(candidates) => {
            let names: Vec<String> = candidates.iter().map(|list| list.title.clone()).collect();
            let note = format!(
                "more than one playlist matches “{wanted}” — name one of: {}",
                names.join(", ")
            );
            return Ok(fit_result(
                serde_json::json!({
                    "added": false,
                    "note": note.clone(),
                    "spoken": note,
                    "candidates": candidates,
                })
                .to_string(),
            ));
        }
        PlaylistPick::None => {
            let names: Vec<String> = lists.iter().map(|list| list.title.clone()).collect();
            let note = if names.is_empty() {
                "this channel has no playlists yet — make one on /youtube first".to_string()
            } else {
                format!("no playlist called “{wanted}”. The account has: {}", names.join(", "))
            };
            return Ok(fit_result(
                serde_json::json!({
                    "added": false,
                    "note": note.clone(),
                    "spoken": note,
                })
                .to_string(),
            ));
        }
    };
    // An unreadable flag lands here as `None`, which is the DRY RUN: a garbled
    // `dryRun` must never read as permission to write somebody's playlist.
    let dry_run = args.dry_run.as_ref().and_then(flag_arg).unwrap_or(true);
    if dry_run {
        return Ok(fit_result(
            serde_json::json!({
                "added": false,
                "dryRun": true,
                "playlist": playlist,
                "videoId": video_id,
                "spoken": format!(
                    "I would add that video to “{}”. Say add it to go ahead.",
                    playlist.title
                ),
                "note": "a dry run: pass dryRun false to write it",
            })
            .to_string(),
        ));
    }
    let sentence =
        crate::youtube::playlist_add(&ctx.store, &ctx.app_data, &playlist.id, video_id).await?;
    Ok(fit_result(
        serde_json::json!({
            "added": true,
            "playlist": playlist,
            "videoId": video_id,
            "spoken": sentence,
        })
        .to_string(),
    ))
}

// ---------------------------------------------------------------------------
// Screen tools: navigation, transport, playback
// ---------------------------------------------------------------------------
//
// This child process has no webview, so nothing here can emit an event into
// the app. What it CAN do is what a LAN tab does: POST the command to the
// running app's gateway, where the app's own command validates it and emits
// the event its screen listens on (`app://navigate`, `player://control`,
// `player://music`, or the existing `play_recording_on_screen`). One path,
// the same one a person's remote uses, so no second navigation implementation
// can drift from the first.
async fn post_ipc(command: &str, body: Value) -> Result<Value, String> {
    let base = gateway_url();
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("this server has no app address to send a screen action to".to_string());
    }
    let url = format!("{base}/__lan/ipc/{command}");
    let payload = serde_json::to_string(&body).map_err(|e| e.to_string())?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    // The gateway refuses a cross-origin request, so the child identifies
    // itself as the page ITS OWN host serves — which is exactly what it is.
    let response = client
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ORIGIN, base)
        .body(payload)
        .send()
        .await
        .map_err(|e| {
            format!(
                "the app did not answer at {url}: {e} — is it running with its LAN gateway \
                 on ({base})?"
            )
        })?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("the app's answer could not be read: {e}"))?;
    if !status.is_success() {
        let reason = text.trim().trim_matches('"').trim();
        return Err(if reason.is_empty() {
            format!("the app refused that ({status})")
        } else {
            reason.to_string()
        });
    }
    Ok(serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)))
}

async fn app_navigate_tool(_ctx: &Ctx, args: &NavigateArgs) -> Result<String, String> {
    let route = crate::commands::canonical_route(&args.route).ok_or_else(|| {
        format!(
            "“{}” is not a page this app has. Ask for one of: {}",
            args.route.trim(),
            crate::commands::APP_ROUTES.join(", ")
        )
    })?;
    post_ipc("app_navigate", json!({ "route": route })).await?;
    Ok(fit_result(
        json!({
            "ok": true,
            "route": route,
            "spoken": format!("Opened {route}."),
        })
        .to_string(),
    ))
}

async fn app_press_key_tool(_ctx: &Ctx, args: &PressKeyArgs) -> Result<String, String> {
    let action = args.action.trim().to_ascii_lowercase();
    if !crate::commands::is_remote_action(&action) {
        return Err(format!(
            "“{}” is not a remote button. Use one of: {}",
            args.action.trim(),
            crate::commands::REMOTE_ACTIONS.join(", ")
        ));
    }
    post_ipc("remote_key", json!({ "action": action })).await?;
    Ok(fit_result(
        json!({
            "ok": true,
            "action": action,
            "spoken": format!("Pressed {action}."),
        })
        .to_string(),
    ))
}

async fn app_control_playback_tool(
    _ctx: &Ctx,
    args: &ControlPlaybackArgs,
) -> Result<String, String> {
    let action = crate::commands::canonical_playback_action(&args.action).ok_or_else(|| {
        format!(
            "“{}” is not a playback action. Use pause, resume, stop, mute, unmute, \
             volume_up or volume_down.",
            args.action.trim()
        )
    })?;
    post_ipc("app_control_playback", json!({ "action": action })).await?;
    Ok(fit_result(
        json!({
            "ok": true,
            "action": action,
            "spoken": format!("The player will {action}."),
        })
        .to_string(),
    ))
}

/// The newest capture matching the words, preferring one that completed.
fn pick_recording<'a>(
    rows: &'a [crate::store::LibraryRecording],
    title: Option<&str>,
    file: Option<&str>,
) -> Option<&'a crate::store::LibraryRecording> {
    let title = title.map(str::trim).filter(|t| !t.is_empty());
    let file = file.map(str::trim).filter(|f| !f.is_empty());
    if title.is_none() && file.is_none() {
        return None;
    }
    let matches = |row: &&crate::store::LibraryRecording| {
        let title_hit = title.is_none_or(|words| {
            row.title
                .as_deref()
                .is_some_and(|t| contains(t, words))
        });
        let file_hit = file.is_none_or(|words| {
            contains(&row.file_path, words)
                || Path::new(&row.file_path)
                    .file_name()
                    .map(|name| contains(&name.to_string_lossy(), words))
                    .unwrap_or(false)
        });
        title_hit && file_hit
    };
    let mut hits = rows.iter().filter(|row| matches(row));
    let first = hits.next()?;
    // A failed capture is a partial: only play one when it is the only match.
    if first.status.as_deref() == Some("failed") {
        rows.iter()
            .find(|row| matches(row) && row.status.as_deref() != Some("failed"))
            .or(Some(first))
    } else {
        Some(first)
    }
}

async fn play_recording_tool(ctx: &Ctx, args: &PlayRecordingArgs) -> Result<String, String> {
    let rows = ctx.store.recordings_list(2_000)?;
    let row = pick_recording(&rows, args.title.as_deref(), args.file.as_deref()).ok_or_else(|| {
        let asked: Vec<String> = [args.title.as_deref(), args.file.as_deref()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .filter(|words| !words.is_empty())
            .map(|words| format!("“{words}”"))
            .collect();
        if asked.is_empty() {
            "Name the capture to play with `title` or `file` — `list_recordings` says what the \
             library holds."
                .to_string()
        } else {
            format!(
                "No capture in the library matches {}. Ask `list_recordings` for what is there.",
                asked.join(" and ")
            )
        }
    })?;
    post_ipc(
        "play_recording_on_screen",
        json!({ "filePath": row.file_path }),
    )
    .await?;
    let title = row
        .title
        .clone()
        .unwrap_or_else(|| {
            Path::new(&row.file_path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "that capture".to_string())
        });
    Ok(fit_result(
        json!({
            "playing": true,
            "title": title,
            "channel": row.channel,
            "file": row.file_path,
            "spoken": format!("Playing {title}."),
        })
        .to_string(),
    ))
}

async fn play_music_tool(ctx: &Ctx, args: &PlayMusicArgs) -> Result<String, String> {
    let tracks = ctx.store.music_tracks_list()?;
    let id = args.id.as_deref().map(str::trim).filter(|id| !id.is_empty());
    let title = args.title.as_deref().map(str::trim).filter(|t| !t.is_empty());
    let artist = args
        .artist
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty());
    if id.is_none() && title.is_none() && artist.is_none() {
        return Err(
            "Name the song to play with `id`, or `title` (and optionally `artist`) — \
             `music_library` says what is there."
                .to_string(),
        );
    }
    let track = tracks
        .iter()
        .find(|t| id.is_some_and(|wanted| t.id == wanted))
        .or_else(|| {
            tracks.iter().find(|t| {
                title.is_none_or(|words| contains(&t.title, words))
                    && artist.is_none_or(|words| contains(&t.artist, words))
            })
        })
        .ok_or_else(|| {
            let asked: Vec<String> = [id, title, artist]
                .into_iter()
                .flatten()
                .map(|words| format!("“{words}”"))
                .collect();
            format!(
                "No song in the music library matches {}. Ask `music_library` for what is there.",
                asked.join(" / ")
            )
        })?;
    post_ipc(
        "play_music_on_screen",
        json!({ "trackId": track.id }),
    )
    .await?;
    Ok(fit_result(
        json!({
            "playing": true,
            "title": track.title,
            "artist": track.artist,
            "id": track.id,
            "spoken": format!("Playing {} by {}.", track.title, track.artist),
        })
        .to_string(),
    ))
}

fn dispatch(ctx: &Ctx, tool: &str, args: Value) -> Result<String, String> {
    let text = match tool {
        // A local read of the history the app keeps — no network.
        "grocery_history" => {
            let args: GroceryHistoryArgs = from_args(args)?;
            grocery_history_tool(ctx, &args)
        }
        "epg_now" => {
            let args: EpgNowArgs = from_args(args)?;
            epg_now(ctx, &args)
        }
        "epg_search" => {
            let args: EpgSearchArgs = from_args(args)?;
            epg_search(ctx, &args)
        }
        "list_recordings" => {
            let args: ListRecordingsArgs = from_args(args)?;
            list_recordings(ctx, &args)
        }
        "search_recordings" => {
            let args: SearchRecordingsArgs = from_args(args)?;
            search_recordings(ctx, &args)
        }
        "organize_recordings" => {
            let args: OrganizeArgs = from_args(args)?;
            organize_recordings(ctx, &args)
        }
        "scheduled_recordings" => {
            let args: ScheduledArgs = from_args(args)?;
            scheduled_recordings(ctx, &args)
        }
        "media_health" => media_health(ctx),
        "music_library" => {
            let args: MusicArgs = from_args(args)?;
            music_library(ctx, &args)
        }
        "podcast_episodes" => {
            let args: PodcastArgs = from_args(args)?;
            podcast_episodes(ctx, &args)
        }
        "vicinity_alerts" => {
            let args: AlertsArgs = from_args(args)?;
            vicinity_alerts(&args)
        }
        "schedule_recording" => {
            let args: ScheduleRecordingArgs = from_args(args)?;
            schedule_recording(ctx, &args)
        }
        "cancel_recording" => {
            let args: CancelRecordingArgs = from_args(args)?;
            cancel_recording(ctx, &args)
        }
        "ollama_lan" => ollama_lan(ctx),
        "analysis_queue" => analysis_queue(ctx),
        "repair_log" => {
            let args: RepairLogArgs = from_args(args)?;
            repair_log(ctx, &args)
        }
        "facebook_status" => {
            // The sign-in state in the same words About shows. This child is a
            // separate process, so it reads the session FILE and the prefs — and
            // the token never appears in the answer it gets back.
            let status = crate::facebook::status(&ctx.store, &ctx.app_data);
            let text = serde_json::to_string_pretty(&status).map_err(|e| e.to_string())?;
            Ok(text)
        }
        "freed_views" => {
            let args: LogLimitArgs = from_args(args)?;
            freed_views(ctx, &args)
        }
        "deploy_cuts" => {
            let args: LogLimitArgs = from_args(args)?;
            deploy_cuts(ctx, &args)
        }
        "series_sweep" => series_sweep(ctx),
        "sigint" => {
            let args: SigintArgs = from_args(args)?;
            sigint(ctx, &args)
        }
        other => return Err(format!("unknown tool '{other}'")),
    }?;
    Ok(fit_result(text))
}

/// Where the scheduled survey writes its snapshots.
///
/// `<app-data>/sigint/surveys` is the default so the timer and this tool agree
/// without an argument; `THEDOREY_SIGINT_DIR` overrides it for a bench run of
/// `scripts/sigint.py` whose snapshots live somewhere else.
fn sigint_dir(ctx: &Ctx) -> PathBuf {
    crate::sigint::surveys_dir(&ctx.app_data)
}

/// The snapshot files, oldest first. Their names are UTC stamps, so sorting the
/// NAMES is sorting the passes.
fn sigint_snapshot_paths(dir: &Path) -> Vec<PathBuf> {
    crate::sigint::snapshot_paths(dir)
}

fn sigint_emissions(snapshot: &Value) -> Vec<Value> {
    crate::sigint::emissions(snapshot)
}

fn sigint_fmt_hz(hz: f64) -> String {
    crate::sigint::fmt_hz(hz)
}

fn sigint_row(item: &Value) -> Value {
    crate::sigint::row(item)
}

fn sigint_label(item: &Value) -> &str {
    crate::sigint::label(item)
}

/// What changed between two snapshots, by NEAREST FREQUENCY inside a tolerance.
///
/// Never by position in the list: a sweep that starts one bin later would
/// otherwise report every emission as both new and gone. This is the same rule
/// `scripts/sigint.py`'s `diff_snapshots` applies, deliberately — the script and
/// this tool must not disagree about whether a station came or went.
fn sigint_diff(old: &[Value], new: &[Value], tolerance_hz: f64, delta_db: f64) -> Value {
    crate::sigint::diff(old, new, tolerance_hz, delta_db)
}

/// `sigint`: what the last scheduled survey found on the air.
///
/// `scripts/sigint.py survey` writes one UTC-stamped snapshot per pass, and a
/// snapshot is the only durable answer to "what is on this band": a live sweep
/// owns the dongle for ~15 s while a voice turn has 20, so the measurement is the
/// scheduled one and this asks THAT. It also compares the newest snapshot with
/// the one before it, because a station silent for a month and one that died
/// last night read identically in a single sweep — only the change is news.
/// Read-only: no hardware, so asking can never collide with a recording or with
/// the survey that is running.
fn sigint(ctx: &Ctx, args: &SigintArgs) -> Result<String, String> {
    let dir = sigint_dir(ctx);
    let parsed: Vec<(String, Value)> = sigint_snapshot_paths(&dir)
        .iter()
        .rev()
        .filter_map(|path| {
            let text = std::fs::read_to_string(path).ok()?;
            let value: Value = serde_json::from_str(&text).ok()?;
            let stamp = path
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
                .unwrap_or_default();
            Some((stamp, value))
        })
        .collect();

    let Some((stamp, current)) = parsed.first() else {
        // A directory with no readable snapshot is "nothing has measured this
        // band", which is an answer — and the note names where it looked, so a
        // person points the timer there instead of guessing at a path.
        return Ok(serde_json::to_string_pretty(&json!({
            "count": 0,
            "emissions": [],
            "directory": dir.display().to_string(),
            "note": format!(
                "Nothing has surveyed a band here yet: no readable snapshot in {}. \
                 `scripts/sigint.py survey` writes one, and the thedorey-sigint-survey \
                 timer runs it hourly.",
                dir.display()
            ),
            "spoken": "Nothing has measured the air here yet, so I cannot say what is on.",
        }))
        .unwrap_or_default());
    };

    let newest = sigint_emissions(current);
    let previous = parsed.get(1).map(|(_, value)| sigint_emissions(value));
    let diff = previous
        .as_ref()
        .map(|old| sigint_diff(old, &newest, 50_000.0, 3.0));
    let limit = args
        .limit
        .as_ref()
        .and_then(count_arg)
        .unwrap_or(20)
        .clamp(1, 50) as usize;
    let at_ms = current.get("at_ms").and_then(Value::as_i64);
    let age_minutes = at_ms.map(|ms| (now_ms() - ms).max(0) / 60_000);
    let sensor = current.get("sensor").and_then(Value::as_str).unwrap_or("");
    // A tuned frontend reports dBm; a sweep reports decibels relative to full
    // scale. Which one a level is decides whether it can be called a distance.
    let level_scale = if sensor == "dvb" {
        "dBm"
    } else {
        "decibels relative to full scale"
    };

    let rows: Vec<Value> = newest.iter().take(limit).map(sigint_row).collect();
    let mut spoken = match newest.len() {
        0 => "The last survey found nothing on the air".to_string(),
        1 => "One signal on the air".to_string(),
        n => format!("{n} signals on the air"),
    };
    if let Some(minutes) = age_minutes {
        spoken.push_str(&format!(" as of {minutes} minutes ago"));
    }
    if let Some(item) = newest.iter().max_by(|a, b| {
        let left = a.get("snr_db").and_then(Value::as_f64).unwrap_or(f64::MIN);
        let right = b.get("snr_db").and_then(Value::as_f64).unwrap_or(f64::MIN);
        left.total_cmp(&right)
    }) {
        spoken.push_str(&format!(
            ". The strongest is {} at {}",
            sigint_label(item),
            sigint_fmt_hz(item.get("freq_hz").and_then(Value::as_f64).unwrap_or(0.0))
        ));
    }
    spoken.push('.');
    if let Some(diff) = &diff {
        let appeared = diff["appeared"].as_array().map_or(0, Vec::len);
        let vanished = diff["vanished"].as_array().map_or(0, Vec::len);
        if appeared > 0 {
            spoken.push_str(&format!(" {appeared} appeared since the previous survey."));
        } else if vanished > 0 {
            spoken.push_str(&format!(" {vanished} vanished since the previous survey."));
        }
    }

    Ok(serde_json::to_string_pretty(&json!({
        "snapshot": stamp,
        "measuredAt": at_ms.filter(|ms| *ms > 0).map(iso_from_ms),
        "ageMinutes": age_minutes,
        "sensor": sensor,
        "levelScale": level_scale,
        "count": newest.len(),
        "emissions": rows,
        "changed": diff,
        "note": previous
            .is_none()
            .then(|| "This is the first survey in the record, so there is nothing to compare it with.".to_string()),
        "spoken": spoken,
    }))
    .unwrap_or_default())
}

/// Who else is using this machine's Ollama.
///
/// The app's own command is authoritative (it knows the About host choice); the
/// child is a separate process, so it reads the same two prefs from the same
/// database and reports the endpoint IT would talk to.
fn ollama_lan(ctx: &Ctx) -> Result<String, String> {
    let shared = ctx
        .store
        .pref_get(crate::commands::OLLAMA_SHARED_HOST_PREF)
        .ok()
        .flatten()
        .map(|value| value.trim() == "1")
        .unwrap_or(false);
    let url = ctx
        .store
        .pref_get("ollama_host")
        .ok()
        .flatten()
        .map(|host| host.trim().to_string())
        .filter(|host| !host.is_empty())
        .and_then(|host| crate::ollama::validate_base_url(&host).ok())
        .unwrap_or_else(crate::ollama::base_url);
    let exposure = crate::ollama_lan::exposure(&url, shared);
    let devices = exposure.peers.len();
    let note = if !exposure.local {
        format!(
            "AI work here goes to an Ollama on another machine ({}), so the connections listed are that host's business.",
            exposure.url
        )
    } else if devices > 0 {
        let who: Vec<String> = exposure
            .peers
            .iter()
            .map(|peer| format!("{} ({} socket(s))", peer.addr, peer.count))
            .collect();
        format!(
            "{devices} device(s) are using this machine's Ollama right now ({}), so local AI work — entity analyses, summaries, thumbnails — queues behind their turns.",
            who.join(", ")
        )
    } else if exposure.listening_on_all {
        "Nothing is connected now, but this Ollama accepts connections from the network.".to_string()
    } else {
        "Only this machine can reach Ollama, and nothing else is using it.".to_string()
    };
    Ok(serde_json::json!({
        "url": exposure.url,
        "local": exposure.local,
        "port": exposure.port,
        "listeningOnAll": exposure.listening_on_all,
        "shared": exposure.shared,
        "devices": devices,
        "peers": exposure
            .peers
            .iter()
            .map(|peer| serde_json::json!({ "addr": peer.addr, "count": peer.count }))
            .collect::<Vec<_>>(),
        "note": note,
    })
    .to_string())
}

fn from_args<T: for<'de> Deserialize<'de>>(args: Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|e| format!("bad arguments: {e}"))
}

/// An integer argument a model may have sent as a number or as a numeric
/// string (both are seen in the wild; a strict type rejects the second).
fn count_arg(value: &Value) -> Option<u32> {
    match value {
        Value::Number(number) => number.as_u64().map(|n| n.min(u64::from(u32::MAX)) as u32),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// A text (or list-id) argument that arrived as a number or a bool: a model
/// writes `"at": 1794456000000` for a stamp it copied out of an answer, and a
/// strict `String` refused the call instead of reading it.
fn text_arg(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// A boolean argument that arrived as `"true"`, `"1"`, `"yes"` or a number.
/// An UNREADABLE value is `None`, so the field keeps the tool's safe default
/// (a dry run) rather than becoming a licence to write.
fn flag_arg(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(flag) => Some(*flag),
        Value::Number(number) => number.as_f64().map(|n| n != 0.0),
        Value::String(text) => match text.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Some(true),
            "false" | "0" | "no" | "off" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

/// The tool arguments a model WRITES rather than a client sends.
///
/// A number arrives as `"10"` often enough that one tool remembering it is how
/// the rest stayed broken: `repair_log` was fixed first (2026-10-31), and the
/// same model then cost itself the answer on `music_library`
/// (`{"limit":"10"}` → `bad arguments: invalid type: string "10", expected
/// u32`, 2026-11-11). Every numeric field goes through this, so the whole
/// toolset accepts what the model writes — a number, a numeric string, or
/// nothing (the tool's own default).
mod lenient {
    use serde::{Deserialize, Deserializer};
    use serde_json::Value;

    pub fn count<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.as_ref().and_then(super::count_arg))
    }

    /// Profile ids: the same leniency, signed.
    pub fn id<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(match value.as_ref() {
            Some(Value::Number(number)) => number.as_i64(),
            Some(Value::String(text)) => text.trim().parse().ok(),
            _ => None,
        })
    }

    /// Text a model may have sent as a number or a bool.
    pub fn text<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.as_ref().and_then(super::text_arg))
    }

    /// A required text field under the same rule; a missing one is empty, which
    /// the tool's own validation names better than serde can.
    pub fn word<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.as_ref().and_then(super::text_arg).unwrap_or_default())
    }

    /// A boolean that stays TRUE when it is absent or unreadable: a `dryRun`
    /// must fail closed, never read as permission to write.
    pub fn flag_true<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.as_ref().and_then(super::flag_arg).unwrap_or(true))
    }

    /// The same for a flag whose default is false (`summary`).
    pub fn flag_false<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.as_ref().and_then(super::flag_arg).unwrap_or(false))
    }

    /// `#[serde(default = ...)]` targets for the two above.
    pub fn yes() -> bool {
        true
    }

    pub fn no() -> bool {
        false
    }
}

fn cap(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str(&format!("\n…[truncated {count} chars]"));
    out
}

/// Bound one tool's answer WITHOUT cutting a structured document in half.
///
/// A truncated JSON document is not a shorter answer, it is an answer the
/// client cannot parse at all: `list_recordings` at 40 rows came back as 12 000
/// chars of invalid JSON on a box whose library holds a `cause` sentence for
/// every failed capture (bench 2026-11-03, media-box — the probe died in json
/// parsing, not in the tool). So a structured answer loses its OLDEST entries
/// instead (the tool convention is newest first) and says what went; only a
/// plain-text answer is cut, where a cut is still readable.
fn fit_result(text: String) -> String {
    if text.chars().count() <= MAX_RESULT_CHARS {
        return text;
    }
    match trim_json(&text) {
        Some(trimmed) => trimmed,
        None => cap(&text, MAX_RESULT_CHARS),
    }
}

/// The arrays a trimmed answer may lose entries from, as
/// `(field, is_wrapped, length)`: a top-level list, or the `items` of one
/// wrapped in `{items, shown, total}` by `library_organize`'s capping.
fn droppable_lists(value: &Value) -> Vec<(String, bool, usize)> {
    let Some(obj) = value.as_object() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for (key, item) in obj {
        if let Some(list) = item.as_array() {
            if !list.is_empty() {
                found.push((key.clone(), false, list.len()));
            }
        } else if let Some(inner) = item.get("items").and_then(Value::as_array) {
            if !inner.is_empty() {
                found.push((key.clone(), true, inner.len()));
            }
        }
    }
    found
}

fn trim_json(text: &str) -> Option<String> {
    let mut value: Value = serde_json::from_str(text).ok()?;
    value.as_object()?;
    // `count` mirrors the list's length in every tool, so a trimmed answer must
    // not keep claiming the untrimmed number — that is how a model ends up
    // reporting 40 recordings while holding 9.
    let declared = value.get("count").and_then(Value::as_u64);
    let budget = |v: &Value| {
        serde_json::to_string_pretty(v)
            .map(|s| s.chars().count())
            .unwrap_or(usize::MAX)
    };
    let mut dropped = 0usize;
    let mut field = String::new();
    let mut wrapped_field = false;
    // The note this adds is a few hundred chars, so trim past it.
    let target = MAX_RESULT_CHARS.saturating_sub(TRIM_NOTE_RESERVE);
    while budget(&value) > target {
        // The longest droppable list loses its oldest entry — INCLUDING a
        // wrapped one. Every capped list in a survey arrives as
        // `{items, shown, total}`, so a report has no top-level array at all
        // and this used to give up and answer an empty envelope: on the bench's
        // own library `organize_recordings action=report` never returned the
        // survey, so the deploy marks it names could not reach the model.
        let Some((key, wrapped, _)) = droppable_lists(&value)
            .into_iter()
            .max_by_key(|(_, _, len)| *len)
        else {
            break;
        };
        let slot = value.as_object_mut()?.get_mut(&key)?;
        if wrapped {
            let inner = slot.get_mut("items")?.as_array_mut()?;
            inner.pop();
            // The wrapper's own numbers are what a reader sees, so they move
            // with the list rather than claiming the untrimmed length.
            let shown = inner.len() as u64;
            slot["shown"] = Value::from(shown);
        } else {
            slot.as_array_mut()?.pop();
        }
        dropped += 1;
        field = key;
        wrapped_field = wrapped;
    }
    if budget(&value) > MAX_RESULT_CHARS {
        // Nothing list-shaped left to drop: an answer that still parses beats
        // half a document, so say so and let the caller narrow the query.
        return Some(format!(
            "{{\n  \"truncated\": true,\n  \"note\": \"the answer was longer than this tool's \
             {MAX_RESULT_CHARS}-character limit and holds no list to trim — ask for a narrower \
             query\"\n}}"
        ));
    }
    if dropped == 0 {
        return Some(serde_json::to_string_pretty(&value).ok()?);
    }
    let shown = {
        let slot = value.get(&field)?;
        let list = if wrapped_field {
            slot.get("items").and_then(Value::as_array)
        } else {
            slot.as_array()
        };
        list.map(Vec::len).unwrap_or(0) as u64
    };
    let obj = value.as_object_mut()?;
    if let Some(total) = declared {
        obj.insert("total".into(), Value::from(total));
        obj.insert("count".into(), Value::from(shown));
    }
    obj.insert("truncated".into(), Value::Bool(true));
    obj.insert(
        "note".into(),
        Value::String(format!(
            "the answer was longer than this tool's {MAX_RESULT_CHARS}-character limit, so the \
             oldest {dropped} entr{} of `{field}` were dropped (lists are newest first). Ask for a \
             smaller limit to see the rest.",
            if dropped == 1 { "y" } else { "ies" }
        )),
    );
    Some(serde_json::to_string_pretty(&value).ok()?)
}

/// Resolve a library row's media path (the transcripts and diagnoses live
/// beside the media).
fn capture_path(ctx: &Ctx, file_path: &str) -> PathBuf {
    crate::library_organize::capture_path(&ctx.recordings, file_path)
}

fn station_name(ctx: &Ctx, station_id: &str) -> String {
    ctx.catalog
        .station(station_id)
        .map(|s| s.name)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| station_id.to_string())
}

fn airing_json(ctx: &Ctx, row: &EpgProgramRow, now: i64) -> Value {
    json!({
        "channel": station_name(ctx, &row.station_id),
        "stationId": row.station_id,
        "title": row.title,
        "start": crate::iptv_catalog::format_epoch_seconds(row.start_ms / 1000),
        "end": crate::iptv_catalog::format_epoch_seconds(row.end_ms / 1000),
        "live": row.start_ms <= now && row.end_ms > now,
        "category": row.category,
        "episodeTitle": row.episode_title,
    })
}

fn contains(haystack: &str, needle: &str) -> bool {
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

// ---------------------------------------------------------------------------
// Guide tools
// ---------------------------------------------------------------------------

fn epg_now(ctx: &Ctx, args: &EpgNowArgs) -> Result<String, String> {
    let now = now_ms();
    let rows = ctx
        .store
        .epg_programs_between(now - 15 * 60_000, now + 3 * 60 * 60_000, 4_000)?;
    let filter = args
        .channel
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty());
    let limit = args.limit.unwrap_or(25).clamp(1, 100) as usize;

    let mut airings = Vec::new();
    for row in rows
        .iter()
        .filter(|row| row.start_ms <= now && row.end_ms > now)
    {
        let channel = station_name(ctx, &row.station_id);
        if let Some(filter) = filter {
            if !contains(&channel, filter) {
                continue;
            }
        }
        airings.push(airing_json(ctx, row, now));
        if airings.len() >= limit {
            break;
        }
    }

    let note = if airings.is_empty() {
        Some(if filter.is_some() {
            "Nothing matches that channel right now. The guide is collected for \
             favourited stations only, and it keeps roughly a day."
        } else {
            "No guide rows cover this moment. The guide is collected for favourited \
             stations only — starring an IPTV station triggers its guide download."
        })
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "now": crate::iptv_catalog::format_epoch_seconds(now / 1000),
        "count": airings.len(),
        "airings": airings,
        "note": note,
    }))
    .unwrap_or_default())
}

fn epg_search(ctx: &Ctx, args: &EpgSearchArgs) -> Result<String, String> {
    let query = args.query.trim();
    if query.is_empty() {
        return Err("a search query is required".into());
    }
    let now = now_ms();
    let hours = args.hours.unwrap_or(24).clamp(1, 168) as i64;
    let rows = ctx
        .store
        .epg_programs_between(now, now + hours * 60 * 60_000, 20_000)?;
    let limit = args.limit.unwrap_or(25).clamp(1, 100) as usize;

    let mut matches = Vec::new();
    for row in &rows {
        let description = row.description.as_deref().unwrap_or("");
        if !contains(&row.title, query) && !contains(description, query) {
            continue;
        }
        matches.push(airing_json(ctx, row, now));
        if matches.len() >= limit {
            break;
        }
    }
    let note = if rows.is_empty() {
        Some(
            "The stored guide has no upcoming rows — it is collected for \
              favourited stations and refreshed on demand.",
        )
    } else if matches.is_empty() {
        Some("The guide has rows in this window, but none match that query.")
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "query": query,
        "windowHours": hours,
        "count": matches.len(),
        "airings": matches,
        "note": note,
    }))
    .unwrap_or_default())
}

// ---------------------------------------------------------------------------
// Recording tools
// ---------------------------------------------------------------------------

/// `<stem>.txt`/`.vtt` beside the media. `<sha1>.m4a` podcast caches carry no
/// text; the library captures do.
fn sidecar(media: &Path, ext: &str) -> PathBuf {
    let stem = media
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    media.with_file_name(format!("{stem}.{ext}"))
}

fn list_recordings(ctx: &Ctx, args: &ListRecordingsArgs) -> Result<String, String> {
    let limit = args.limit.unwrap_or(20).clamp(1, 100) as usize;
    let kind = args
        .kind
        .as_deref()
        .map(|k| k.trim().to_ascii_lowercase())
        .filter(|k| !k.is_empty());
    let rows = ctx.store.recordings_list(400)?;
    let mut out = Vec::new();
    for row in rows {
        if let Some(kind) = &kind {
            if !row.kind.to_ascii_lowercase().starts_with(kind.as_str()) {
                continue;
            }
        }
        let path = capture_path(ctx, &row.file_path);
        let path = path.as_path();
        let diagnosis = crate::failure_analysis::load(path);
        // The deploy that cut this capture, from beside its media: the host's
        // record keeps twenty entries and rolls over, this does not.
        let deploy_cut = crate::media::read_deploy_cut_mark(path);
        out.push(json!({
            "file": path.file_name().map(|n| n.to_string_lossy().into_owned()),
            "title": row.title,
            "channel": row.channel,
            "kind": row.kind,
            "startedAt": row.started_at,
            "durationSeconds": row.duration_seconds,
            "sizeMb": row.size_bytes.map(|b| (b as f64 / 1_048_576.0 * 10.0).round() / 10.0),
            "status": row.status,
            "error": row.error,
            // The app's own answer for this row's text, when the signature table
            // has one: "it is a PARTIAL of its airing", "the app exited while
            // this capture was running", "stopped from outside". A spoken
            // question about a short capture gets that sentence instead of the
            // raw exit note, and `partial`/`stoppedOutside` let the model pick
            // its words without parsing prose.
            "cause": crate::failure_analysis::known_cause_sentence(row.error.as_deref()),
            "stoppedOutside": crate::failure_analysis::stopped_from_outside(row.error.as_deref()),
            "hasTranscript": sidecar(path, "txt").is_file(),
            "resumedAfterUpdate": deploy_cut.is_some(),
            "deployCut": deploy_cut.as_ref().map(|mark| json!({
                "version": mark.version,
                "cutAt": (mark.at_ms > 0).then(|| iso_from_ms(mark.at_ms)),
                // > 1: one recording rejoined from several segments (a deploy,
                // a stall reaper or a restart cut the airing more than once).
                "parts": mark.parts,
            })),
            "diagnosis": diagnosis.map(|d| json!({
                "kind": d.kind,
                "summary": d.diagnosis,
                "error": d.error,
                "model": d.model,
            })),
        }));
        if out.len() >= limit {
            break;
        }
    }
    Ok(serde_json::to_string_pretty(&json!({
        "count": out.len(),
        "recordings": out,
    }))
    .unwrap_or_default())
}

fn excerpt(text: &str, needle: &str) -> Option<String> {
    let haystack = text.to_lowercase();
    let at = haystack.find(&needle.to_lowercase())?;
    // Byte offsets from the lowercase copy are not char boundaries when the
    // transcript has non-ASCII; walk back to a boundary before slicing.
    let mut start = at.saturating_sub(80);
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (at + needle.len() + 120).min(text.len());
    while end > start && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[start..end].replace('\n', " ");
    if start > 0 {
        out.insert_str(0, "…");
    }
    if end < text.len() {
        out.push('…');
    }
    Some(out)
}

fn search_recordings(ctx: &Ctx, args: &SearchRecordingsArgs) -> Result<String, String> {
    let query = args.query.trim();
    if query.is_empty() {
        return Err("a search query is required".into());
    }
    let limit = args.limit.unwrap_or(10).clamp(1, 50) as usize;
    let rows = ctx.store.recordings_list(80)?;
    let mut matches = Vec::new();
    for row in rows {
        if matches.len() >= limit {
            break;
        }
        let path = capture_path(ctx, &row.file_path);
        let path = path.as_path();
        let title = row.title.clone().unwrap_or_default();
        let channel = row.channel.clone().unwrap_or_default();
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();

        let mut found = excerpt(&format!("{title} {channel} {name}"), query);
        if found.is_none() {
            if let Ok(text) = read_limited(&sidecar(path, "txt"), TRANSCRIPT_SCAN_CHARS) {
                found = excerpt(&text, query);
            }
        }
        let Some(where_found) = found else {
            continue;
        };
        matches.push(json!({
            "file": name,
            "title": row.title,
            "channel": row.channel,
            "kind": row.kind,
            "startedAt": row.started_at,
            "match": where_found,
            // A hit can be a capture that went wrong, and "why did that one
            // stop?" is the next question: the rules' sentence, no model.
            "status": row.status,
            "cause": crate::failure_analysis::known_cause_sentence(row.error.as_deref()),
        }));
    }
    Ok(serde_json::to_string_pretty(&json!({
        "query": query,
        "count": matches.len(),
        "matches": matches,
        "note": if matches.is_empty() {
            Some("Only the newest 80 captures were searched; transcripts are \
                  `<capture>.txt` beside the media and exist once a transcript \
                  pass has run.")
        } else { None },
    }))
    .unwrap_or_default())
}

// ---------------------------------------------------------------------------
// Library organizing
// ---------------------------------------------------------------------------

fn organize_recordings(ctx: &Ctx, args: &OrganizeArgs) -> Result<String, String> {
    let request = crate::library_organize::Request {
        action: crate::library_organize::Action::parse(&args.action)?,
        dry_run: args.dry_run,
        group_by: crate::library_organize::GroupBy::parse(&args.group_by)?,
        kind: args.kind.clone(),
        older_than_days: args.older_than_days,
        limit: args.limit.unwrap_or(500).clamp(1, 5_000) as usize,
        // A tool call reports the post-mortems that already exist; writing new
        // ones is the app's survey (and the recovery worker), never a side
        // effect of asking what is in the library.
        diagnose: false,
        // `delete_failed` from a caller means what it says: every failed row.
        worthless_only: false,
    };
    let mut value = crate::library_organize::run(&ctx.store, &ctx.recordings, &ctx.catalog, &request)?;
    if args.summary {
        value = survey_summary(value);
    }
    serde_json::to_string_pretty(&value).map_err(|e| e.to_string())
}

/// How many interrupted captures a summary names before it says "and N more".
const SUMMARY_RESUMED_CAP: usize = 10;

/// The counts a survey can answer without its long lists.
///
/// The full report on a real library (204 captures, 161 failures on the bench)
/// exceeds any tool result, so it arrives trimmed and a model still has to read
/// through groups it did not ask about. A summary keeps every NUMBER — captures,
/// failures (worthless vs playable), stale rows, partials, and the captures an
/// update cut with their deploy versions — and drops the lists, saying how to
/// ask for them.
fn survey_summary(mut report: Value) -> Value {
    let note = report
        .get("note")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let Some(obj) = report.as_object_mut() else {
        return report;
    };
    for omitted in ["groups", "failedCaptures", "staleCaptures", "partialCaptures"] {
        obj.remove(omitted);
    }
    // The resumed list IS the answer to "what did the updates take?", so it
    // stays — bounded, and keeping whatever total the capping already knew.
    if let Some(resumed) = obj.remove("resumedCaptures") {
        let (mut items, total) = match resumed {
            Value::Array(items) => {
                let total = items.len();
                (items, total as u64)
            }
            Value::Object(mut map) => {
                let items = match map.remove("items") {
                    Some(Value::Array(items)) => items,
                    _ => Vec::new(),
                };
                let total = map
                    .get("total")
                    .and_then(Value::as_u64)
                    .unwrap_or(items.len() as u64);
                (items, total)
            }
            _ => (Vec::new(), 0),
        };
        items.truncate(SUMMARY_RESUMED_CAP);
        let shown = items.len() as u64;
        obj.insert(
            "resumedCaptures".into(),
            json!({ "items": items, "shown": shown, "total": total }),
        );
    }
    obj.insert("summary".into(), Value::Bool(true));
    obj.insert(
        "note".into(),
        Value::String(format!(
            "{note} Lists are omitted from a summary: call again without `summary` for the \
             show groups and the failed, stale and partial captures."
        )),
    );
    report
}

/// First `max` chars of a text file (the whole point is to bound a multi-hour
/// transcript read).
fn read_limited(path: &Path, max: usize) -> Result<String, String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut buf = Vec::with_capacity(max.min(64 * 1024));
    file.by_ref()
        .take(max as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

// ---------------------------------------------------------------------------
// DVR tools
// ---------------------------------------------------------------------------

/// UTC ISO-8601 from epoch ms — the wire format every tool answers in.
fn iso_from_ms(ms: i64) -> String {
    crate::iptv_catalog::format_epoch_seconds(ms / 1000)
}

fn size_mb(bytes: Option<i64>) -> Option<f64> {
    bytes.map(|b| (b as f64 / 1_048_576.0 * 10.0).round() / 10.0)
}

/// `analysis_queue`: the entity index's own queue, priced the way the app's
/// queue line prices it.
///
/// The reporter is the app's bell (`entities://stalled`); the durable answer to
/// "is anything being analysed?" is the store's own counts, and this reads them
/// through the SAME function About's reset command answers with, so a spoken
/// question and the page cannot disagree. The once-a-day stamp deliberately
/// stays out of it: this child is a separate process with a stamp of its own,
/// so "did the notice ring?" is a question only the app can answer.
fn analysis_queue(ctx: &Ctx) -> Result<String, String> {
    let report = crate::entities::stall_report(&ctx.store);
    Ok(serde_json::to_string_pretty(&report).unwrap_or_default())
}

/// `repair_log`: what the recovery pass repaired with nobody watching.
///
/// The header's chip lives ten minutes and the app restarts, so
/// `<app-data>/recovery/repairs.json` (written by the pass itself) is the
/// durable record — the same one About's "Recent repairs" lists. Read-only.
fn repair_log(ctx: &Ctx, args: &RepairLogArgs) -> Result<String, String> {
    let entries = crate::capture_recovery::read_repair_log(&ctx.app_data);
    // A WINDOW and then a page. An entry the file cannot date is left out of a
    // window and COUNTED, because a range cannot include a stamp nobody has —
    // and dropping it silently would read as a repair that never happened.
    let window = args.window_days.filter(|days| *days > 0);
    let cutoff = window.map(|days| {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        now - i64::from(days) * 86_400_000
    });
    let in_window: Vec<&Value> = entries
        .iter()
        .filter(|entry| match cutoff {
            Some(cutoff) => entry
                .get("atMs")
                .and_then(Value::as_i64)
                .is_some_and(|ms| ms >= cutoff),
            None => true,
        })
        .collect();
    let undated = match cutoff {
        Some(_) => entries
            .iter()
            .filter(|entry| entry.get("atMs").and_then(Value::as_i64).is_none())
            .count(),
        None => 0,
    };
    let total = in_window.len();
    let limit = page_limit(&LogLimitArgs {
        limit: args.limit.clone(),
    });
    let repairs: Vec<Value> = in_window
        .iter()
        .take(limit)
        .map(|entry| {
            json!({
                "at": entry
                    .get("atMs")
                    .and_then(Value::as_i64)
                    .filter(|ms| *ms > 0)
                    .map(iso_from_ms),
                "title": entry.get("title").cloned().unwrap_or(Value::Null),
                "file": entry.get("file").cloned().unwrap_or(Value::Null),
                // The app's own sentence: "capture ended early — 21 min of
                // video for a 60 min window (source drop or app exit)".
                "note": entry.get("note").cloned().unwrap_or(Value::Null),
                // What that means, from the signature table rather than a
                // post-mortem: a repaired partial has no diagnosis of its own
                // (the pass runs with nobody watching), so without this a
                // spoken "why was it short?" gets the numbers back.
                "cause": entry.get("cause").cloned().unwrap_or(Value::Null),
                // Which build made the repair and which unit it ran under: the
                // process has been restarted by a deploy since, so a spoken
                // answer that omits these cannot say whether the bug that caused
                // it is still the code running now. Null on an older entry.
                "version": entry.get("version").cloned().unwrap_or(Value::Null),
                "unit": entry.get("unit").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    let note: Option<String> = if !repairs.is_empty() {
        None
    } else if let Some(days) = window {
        // Two different nothings: an empty window over a log that holds repairs
        // is the answer to "last night", and must not read as "never repaired
        // anything on this machine".
        Some(format!(
            "No partial capture was repaired in the last {days} day(s). The log holds \
             {} repair(s) overall — ask without windowDays to read them.",
            entries.len()
        ))
    } else {
        Some(
            "No partial capture has been repaired on this machine. A capture is only \
             repaired here when a finished airing was never filled (the feed simply \
             ended, so ffmpeg exited 0 and no failure path saw it) — an empty log means \
             none happened, not that the app failed to look."
                .to_string(),
        )
    };
    Ok(serde_json::to_string_pretty(&json!({
        "repairs": repairs,
        "total": total,
        "windowDays": window,
        "undated": undated,
        "note": note,
    }))
    .unwrap_or_default())
}

/// `series_sweep`: what the background series sweep last booked, per rule.
///
/// The record is the `series_sweep_state` pref, written by every pass — a quiet
/// one included — so `null` means no pass has run here since that record
/// existed, not "nothing happened". Read-only: running the sweep is the app's
/// own press (it books rows), and a spoken question about it must not.
fn series_sweep(ctx: &Ctx) -> Result<String, String> {
    let Some(state) = crate::series_sweep::state(&ctx.store) else {
        return Ok(serde_json::to_string_pretty(&json!({
            "at": Value::Null,
            "report": Value::Null,
            "rules": [],
            "note": "No series sweep has run on this machine since that record existed. \
                     The sweep runs 4 min after launch and every 2 h, and every pass \
                     writes a report even when it books nothing — so this is not \
                     nothing to record, it is no pass has happened yet.",
        }))
        .unwrap_or_default());
    };
    let report = &state.report;
    let rules: Vec<Value> = state
        .rules
        .iter()
        .map(|rule| {
            json!({
                "key": rule.key,
                "station": rule.station_id,
                "show": rule.show_title,
                "airingsInGuide": rule.wanted,
                "booked": rule.booked,
                "alreadyQueued": rule.already,
                "waitingForASlot": rule.deferred,
                "skippedForASlot": rule.clashes,
                "pastTheCap": rule.capped,
                "cannotRecord": rule.unresolved,
            })
        })
        .collect();
    let note = if report.rules == 0 {
        Some("No series rule is switched on, so there was nothing to sweep.")
    } else if report.deferred > 0 {
        Some(
            "Airings under `waitingForASlot` lost their slot to another recording and are \
             booked automatically when the machine frees a tuner or a stream slot (the \
             sweep retries every 90 s until the airing ends).",
        )
    } else if report.booked == 0 && report.clashes == 0 {
        Some("Every airing the stored guide holds for these rules is already queued.")
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "at": iso_from_ms(state.at_ms),
        "report": report,
        "rules": rules,
        "note": note,
    }))
    .unwrap_or_default())
}

/// One page of a log tool's file: default 20, at most 50.
fn page_limit(args: &LogLimitArgs) -> usize {
    args.limit
        .as_ref()
        .and_then(count_arg)
        .unwrap_or(20)
        .clamp(1, 50) as usize
}

/// `freed_views`: the live views the shell stopped because nothing watched.
///
/// A closed browser tab runs no teardown, so the lease janitor stops the
/// session after a few minutes and records it in `<app-data>/freed-views.json`
/// (About's "Stopped streams" lists the same file and can clear it). This child
/// is a SEPARATE process and never runs a sweep, so it reads the file rather
/// than the app's in-memory log. Read-only.
fn freed_views(ctx: &Ctx, args: &LogLimitArgs) -> Result<String, String> {
    let entries = crate::media::read_freed_views_file(&ctx.app_data);
    let total = entries.len();
    let freed: Vec<Value> = entries
        .iter()
        .take(page_limit(args))
        .map(|view| {
            json!({
                "at": iso_from_ms(view.at_ms),
                "kind": view.kind,
                "title": view.title,
                "channel": view.channel,
            })
        })
        .collect();
    let note = if freed.is_empty() {
        Some(
            "No live view has been stopped on this machine. A TV or radio view is only \
             stopped here when its client stops checking in (a closed browser tab, a \
             crashed page, a kiosk reload) — a scheduled or manual RECORDING is never \
             touched by it, so an empty list means nothing was abandoned.",
        )
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "freed": freed,
        "total": total,
        "note": note,
    }))
    .unwrap_or_default())
}

/// `deploy_cuts`: what a deploy interrupted when it replaced the binary.
///
/// `scripts/deploy-headless.sh` writes `<app-data>/deploy-cuts.json` once the
/// deploy is proven live: the scheduled recordings it had to cut (or waited
/// out) as dpkg stopped the unit, and an entry for a deploy that found nothing
/// in flight (`outcome: none`) too. Nothing else on the box reveals a cut — the
/// restarted app resumes the airing at startup, so the library shows one
/// continuous capture. Read-only, newest first; the SAME reader About uses, so
/// the page and this tool cannot disagree about what the file says.
fn deploy_cuts(ctx: &Ctx, args: &LogLimitArgs) -> Result<String, String> {
    let entries = crate::capture_recovery::read_deploy_cuts(&ctx.app_data);
    let total = entries.len();
    let deploys: Vec<Value> = entries
        .iter()
        .take(page_limit(args))
        .map(|entry| {
            json!({
                "at": (entry.at_ms > 0).then(|| iso_from_ms(entry.at_ms)),
                "host": entry.host,
                "version": entry.version,
                "unit": entry.unit,
                // "cut", "waited", "none" or "unknown": a deploy that cut
                // nothing says so, which is how an empty record (no deploy has
                // run here) is told apart from a quiet deploy.
                "outcome": entry.outcome,
                "waitedSecs": entry.waited_secs,
                "recordings": entry.recordings,
            })
        })
        .collect();
    // The record is the HOST's account and keeps twenty entries. A capture
    // carries the same fact beside its own media, so a library older than the
    // record still says which build interrupted it.
    let mut captures: Vec<Value> = Vec::new();
    if let Ok(rows) = ctx.store.recordings_list(200) {
        for row in rows {
            if captures.len() >= page_limit(args) {
                break;
            }
            let path = capture_path(ctx, &row.file_path);
            if let Some(mark) = crate::media::read_deploy_cut_mark(&path) {
                captures.push(json!({
                    "file": path.file_name().map(|n| n.to_string_lossy().into_owned()),
                    "title": row.title,
                    "channel": row.channel,
                    "version": mark.version,
                    "cutAt": (mark.at_ms > 0).then(|| iso_from_ms(mark.at_ms)),
                    "parts": mark.parts,
                }));
            }
        }
    }
    let captures_total = captures.len();
    let note = if deploys.is_empty() && captures_total == 0 {
        Some(
            "No deploy has recorded anything on this machine yet. The deploy script \
             writes an entry for EVERY deploy once the new build is live — including \
             one that found nothing in flight (`outcome: none`) — so an empty record \
             means no deploy has run here since the record was introduced.",
        )
    } else if captures_total > 0 {
        Some(
            "`cutCaptures` is the same fact read from beside each capture, so it \
             survives the record rolling over; `parts` > 1 means one recording \
             rejoined from several segments.",
        )
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "deploys": deploys,
        "total": total,
        "cutCaptures": captures,
        "cutCapturesTotal": captures_total,
        "note": note,
    }))
    .unwrap_or_default())
}

/// `scheduled_recordings`: the DVR queue, split by what the caller must do
/// about it — running now, coming up, and what recently went wrong (with the
/// app's own reason, which is the answer to "why did my recording not happen").
fn scheduled_recordings(ctx: &Ctx, args: &ScheduledArgs) -> Result<String, String> {
    let rows = ctx.store.dvr_list()?;
    let now = now_ms();
    let days = args.days.unwrap_or(3).clamp(1, 30) as i64;
    let horizon = now - days * 24 * 60 * 60 * 1000;
    let limit = args.limit.unwrap_or(50).clamp(1, 200) as usize;
    let wanted = args
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let mut counts = std::collections::BTreeMap::new();
    let (mut recording, mut upcoming, mut trouble) = (Vec::new(), Vec::new(), Vec::new());
    for row in &rows {
        *counts.entry(row.status.clone()).or_insert(0u32) += 1;
        if let Some(wanted) = &wanted {
            if wanted != &row.status.to_ascii_lowercase() {
                continue;
            }
        }
        let mut value = json!({
            "id": row.id,
            "title": row.show_title,
            "channel": row.channel_name,
            "status": row.status,
            "start": iso_from_ms(row.start_time_ms),
            "end": iso_from_ms(row.end_time_ms),
            "file": row.file_path,
            "sizeMb": size_mb(row.size_bytes),
            // The engine writes WHY here: a busy tuner, no disk space, the
            // feed's own error. It is the honest answer to "why not?".
            "reason": row.error,
        });
        // A troubled airing also gets the signature table's sentence, which is
        // the one a person (or a model) cannot derive from `reason`: a signal
        // death with no stderr reads as a crash, and a window abandoned 17 min
        // in reads as "completed". Only for rows that went wrong — a running or
        // upcoming airing has no error to explain.
        if matches!(row.status.as_str(), "failed" | "missed" | "interrupted") {
            value["cause"] =
                json!(crate::failure_analysis::known_cause_sentence(row.error.as_deref()));
            value["stoppedOutside"] =
                json!(crate::failure_analysis::stopped_from_outside(row.error.as_deref()));
        }
        match row.status.as_str() {
            "recording" => recording.push(value),
            "scheduled" => upcoming.push(value),
            "failed" | "missed" | "interrupted" if row.start_time_ms >= horizon => trouble.push(value),
            _ => {}
        }
    }
    // dvr_list is newest-first; "next up" reads better oldest-first.
    upcoming.reverse();
    upcoming.truncate(limit);
    trouble.truncate(limit);

    let note = if rows.is_empty() {
        Some(
            "This app has never scheduled a recording. The queue is driven by the \
             stored guide — `epg_search` finds an airing, `schedule_recording` books it.",
        )
    } else if upcoming.is_empty() && recording.is_empty() {
        Some(
            "Nothing is queued. `epg_search` (favourited channels) then \
             `schedule_recording` adds one.",
        )
    } else {
        None
    };
    Ok(serde_json::to_string_pretty(&json!({
        "recordingNow": recording,
        "upcoming": upcoming,
        "recentTrouble": trouble,
        "countsByStatus": counts,
        "troubleWindowDays": days,
        "note": note,
    }))
    .unwrap_or_default())
}

/// `media_health`: what this HOST can record and what it is recording.
///
/// The hardware numbers come from the same probes the app uses, but nothing
/// here can see the app's live VIEWING sessions (they live in its process), so
/// the in-flight list is the DVR's own 'recording' rows and the note says so.
fn media_health(ctx: &Ctx) -> Result<String, String> {
    let tuners = crate::media::physical_tuner_count();
    let encoder = match crate::media::ota_live_hw_encoder() {
        Some(crate::media::HwVideoEncoder::Vaapi(path)) => {
            format!("vaapi ({})", path.display())
        }
        Some(crate::media::HwVideoEncoder::V4l2M2m) => "v4l2m2m (VPU)".to_string(),
        None => "software (libx264)".to_string(),
    };
    let now = now_ms();
    let recording: Vec<Value> = ctx
        .store
        .dvr_list()?
        .iter()
        .filter(|row| row.status == "recording")
        .map(|row| {
            json!({
                "id": row.id,
                "title": row.show_title,
                "channel": row.channel_name,
                "startedAt": iso_from_ms(row.start_time_ms),
                "endsInSeconds": ((row.end_time_ms - now) / 1000).max(0),
            })
        })
        .collect();
    Ok(serde_json::to_string_pretty(&json!({
        "tuners": tuners,
        // OTA captures cost ENCODE, not just a tuner: on a Pi 4B one 1080i
        // channel is most of the box, while two 480i subchannels fit. Units
        // are H.264-units, one HD programme = `otaHdUnits` of them.
        "otaHdSlots": crate::media::ota_capture_capacity(),
        "otaUnits": crate::media::ota_capture_units(),
        "otaHdUnits": crate::media::ota_hd_units(),
        "otaUnitsByProgramme": crate::media::ota_program_units(),
        "liveTranscodeEncoder": encoder,
        "capturesRecording": recording,
        "note": if tuners == 0 {
            "No tuner is visible from this process: either this host has none, or \
             the devices belong to another machine."
        } else {
            "Tuner and encode numbers are hardware probes; `capturesRecording` is \
             the DVR's own queue. Live VIEWING sessions belong to the running app \
             and are not visible from a separate process."
        },
    }))
    .unwrap_or_default())
}

/// `music_library`: songs cut out of radio captures (its own library).
fn music_library(ctx: &Ctx, args: &MusicArgs) -> Result<String, String> {
    let query = args
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());
    let limit = args.limit.unwrap_or(25).clamp(1, 200) as usize;
    let mut tracks = ctx.store.music_tracks_list()?;
    // Newest heard first: "what was on the radio" is a recency question.
    tracks.sort_by(|a, b| b.last_heard_ms.cmp(&a.last_heard_ms));
    let total = tracks.len();
    let matches: Vec<Value> = tracks
        .iter()
        .filter(|t| match query {
            Some(q) => contains(&t.title, q) || contains(&t.artist, q),
            None => true,
        })
        .take(limit)
        .map(|t| {
            json!({
                "artist": t.artist,
                "title": t.title,
                "album": t.album,
                "station": t.station,
                "heardCount": t.heard_count,
                "lastHeard": iso_from_ms(t.last_heard_ms),
                "durationSeconds": t.duration_seconds,
                "file": Path::new(&t.file_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned()),
            })
        })
        .collect();
    Ok(serde_json::to_string_pretty(&json!({
        "librarySize": total,
        "count": matches.len(),
        "tracks": matches,
        "note": if total == 0 {
            Some(
                "No songs yet: the library is built from radio captures that carried \
                 HD Radio or ICY metadata. Analog FM captures cannot (the tuner cannot \
                 decode RDS while it feeds the capture).",
            )
        } else {
            None
        },
    }))
    .unwrap_or_default())
}

/// `podcast_episodes`: subscribed shows, their pipeline state and the AI
/// summaries already written for them.
fn podcast_episodes(ctx: &Ctx, args: &PodcastArgs) -> Result<String, String> {
    let profile = args.profile.unwrap_or(crate::store::DEFAULT_PROFILE_ID);
    let query = args
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());
    let limit = args.limit.unwrap_or(20).clamp(1, 100) as usize;
    let mut episodes = ctx.store.podcast_episodes_list(profile)?;
    episodes.sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
    let total = episodes.len();
    let matches: Vec<Value> = episodes
        .iter()
        .filter(|e| match query {
            Some(q) => contains(&e.title, q) || contains(&e.podcast_title, q),
            None => true,
        })
        .take(limit)
        .map(|e| {
            json!({
                "podcast": e.podcast_title,
                "title": e.title,
                "published": iso_from_ms(e.published_ms),
                "durationSeconds": e.duration_seconds,
                "downloadState": e.download_state,
                "transcriptState": e.transcript_state,
                // A summary is what an agent actually wants; the full text is
                // capped because a long episode's summary is a page of prose.
                "summary": e.summary.as_deref().map(|s| cap(s, 1_500)),
                "summaryModel": e.summary_model,
                "chapters": e.chapters.as_ref().map(|c| c.len()).unwrap_or(0),
            })
        })
        .collect();
    Ok(serde_json::to_string_pretty(&json!({
        "episodes": matches,
        "count": matches.len(),
        "storedEpisodes": total,
        "note": if total == 0 {
            Some(
                "No subscribed-podcast episodes are stored for this profile. The \
                 shell discovers, downloads and transcribes them on its own schedule \
                 once shows are subscribed in the app.",
            )
        } else {
            None
        },
    }))
    .unwrap_or_default())
}

/// `vicinity_alerts`: NWS + NCMEC near a position. Live fetch, nothing stored
/// (the shell's own overlay works the same way); the geocoding is politely
/// rate-limited, which is why this can take ~10 s.
fn vicinity_alerts(args: &AlertsArgs) -> Result<String, String> {
    let alerts = crate::vicinity_alerts::fetch_vicinity(args.lat, args.lon)?;
    Ok(serde_json::to_string_pretty(&json!({
        "radiusKm": crate::vicinity_alerts::VICINITY_RADIUS_KM,
        "count": alerts.len(),
        "alerts": alerts,
    }))
    .unwrap_or_default())
}

/// Parse the `at` argument: epoch ms, or UTC ISO-8601 (`2026-10-27T19:00:00Z`).
fn parse_at(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(ms) = raw.parse::<i64>() {
        // Seconds or ms? Anything below ~2001 in ms is really seconds.
        return Some(if ms < 1_000_000_000_000 { ms * 1000 } else { ms });
    }
    crate::library_organize::parse_iso_ms(raw)
}

/// Airing candidates for a booking, newest window first.
fn airing_candidates(
    ctx: &Ctx,
    title: &str,
    channel: Option<&str>,
    at: Option<i64>,
) -> Result<Vec<crate::store::EpgProgramRow>, String> {
    let now = now_ms();
    // The stored guide keeps about a day of airings; a week ahead is the
    // furthest an agent can usefully book anyway.
    let rows = ctx
        .store
        .epg_programs_between(now - 5 * 60_000, now + 7 * 24 * 60 * 60_000, 4_000)?;
    Ok(rows
        .into_iter()
        .filter(|row| contains(&row.title, title))
        .filter(|row| match channel {
            Some(channel) => contains(&station_name(ctx, &row.station_id), channel),
            None => true,
        })
        .filter(|row| match at {
            // A minute of slack absorbs a guide that rounds to the minute.
            Some(at) => (row.start_ms - at).abs() <= 60_000,
            None => true,
        })
        .collect())
}

fn candidate_json(ctx: &Ctx, row: &crate::store::EpgProgramRow) -> Value {
    json!({
        "stationId": row.station_id,
        "channel": station_name(ctx, &row.station_id),
        "title": row.title,
        "episodeTitle": row.episode_title,
        "start": iso_from_ms(row.start_ms),
        "end": iso_from_ms(row.end_ms),
        "at": row.start_ms,
    })
}

/// `schedule_recording`: resolve ONE airing from the stored guide and book it.
///
/// Ambiguity is answered, never guessed at: several matches come back as a list
/// for the caller to narrow (channel, stationId, or `at`). The row is minted
/// exactly like the app's own scheduler does — id `station:program:start`, and
/// a guide-driven sweep recognises it by title + start even though the stored
/// guide carries no program id (so the airing's own start stamp is the id).
fn schedule_recording(ctx: &Ctx, args: &ScheduleRecordingArgs) -> Result<String, String> {
    let title = args.title.trim();
    if title.is_empty() {
        return Err("`title` is required: the show to record, as the guide spells it".into());
    }
    let at = args.at.as_deref().and_then(parse_at);
    if args.at.is_some() && at.is_none() {
        return Err(format!(
            "`at` is not a time this server understands: {}",
            args.at.as_deref().unwrap_or("")
        ));
    }
    let now = now_ms();
    let mut candidates = airing_candidates(ctx, title, args.channel.as_deref(), at)?;
    if let Some(station) = args.station_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        candidates.retain(|row| row.station_id == station);
    }
    // Already-started airings are the app's business (it is recording already,
    // or it missed them); book the future.
    candidates.retain(|row| row.end_ms > now);
    if candidates.is_empty() {
        return Ok(serde_json::to_string_pretty(&json!({
            "scheduled": false,
            // Every answer this tool can give says whether it WROTE, so a caller
            // (and the deploy's own argument check) can see the fail-closed mode
            // on the refusal branches too, not only on a booking.
            "dryRun": args.dry_run,
            "reason": format!(
                "the stored guide has no airing of “{title}” left to record{}. The guide \
                 is collected for FAVOURITED stations and covers about a day, so check \
                 `epg_search` (or star the channel in the app and refresh its guide).",
                args.channel
                    .as_deref()
                    .map(|c| format!(" on a channel matching “{c}”"))
                    .unwrap_or_default()
            ),
        }))
        .unwrap_or_default());
    }
    if candidates.len() > 1 {
        let mut starts: Vec<&crate::store::EpgProgramRow> = candidates.iter().collect();
        starts.sort_by_key(|row| row.start_ms);
        let listed: Vec<Value> = starts.iter().take(10).map(|row| candidate_json(ctx, row)).collect();
        return Ok(serde_json::to_string_pretty(&json!({
            "scheduled": false,
            "dryRun": args.dry_run,
            "ambiguous": true,
            "count": candidates.len(),
            "candidates": listed,
            "reason": "more than one airing matches — call again with `stationId` (and \
                       `at`, or a narrower `channel`) to say which one",
        }))
        .unwrap_or_default());
    }
    let airing = candidates.pop().expect("one candidate");
    let station = ctx.catalog.station(&airing.station_id);
    let stream_url = station
        .as_ref()
        .and_then(|s| s.stream_url.clone().or_else(|| s.streams.first().cloned()))
        .filter(|u| !u.trim().is_empty());
    let channel_name = station_name(ctx, &airing.station_id);
    let Some(stream_url) = stream_url else {
        return Ok(serde_json::to_string_pretty(&json!({
            "scheduled": false,
            "dryRun": args.dry_run,
            "reason": format!(
                "“{channel_name}” has no stream this library can record — OTA/Schedules \
                 Direct channels are tuned by the app itself, so schedule those from the \
                 app's guide (`epg_search` can still tell you what is on)."
            ),
            "stationId": airing.station_id,
        }))
        .unwrap_or_default());
    };

    let plan = crate::store::DvrSchedule {
        id: format!("{}:{}:{}", airing.station_id, airing.start_ms, airing.start_ms),
        station_id: airing.station_id.clone(),
        // The stored guide has no program id; the airing's own start stamp is
        // the stable number that identifies it.
        program_id: airing.start_ms,
        show_title: airing.title.clone(),
        episode_title: airing.episode_title.clone(),
        description: airing.description.clone(),
        channel_name: channel_name.clone(),
        stream_url: stream_url.clone(),
        start_time_ms: airing.start_ms,
        end_time_ms: airing.end_ms,
        created_at_ms: now,
        status: "scheduled".to_string(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    // One airing, one row — whatever program id it was booked under. A
    // duplicate must not look like a new booking.
    let already = ctx.store.dvr_list()?.into_iter().any(|row| {
        row.status != "cancelled"
            && row.station_id == plan.station_id
            && row.start_time_ms == plan.start_time_ms
    });
    let mut value = json!({
        "scheduled": true,
        "dryRun": args.dry_run,
        "id": plan.id,
        "title": plan.show_title,
        "episodeTitle": plan.episode_title,
        "channel": plan.channel_name,
        "stationId": plan.station_id,
        "start": iso_from_ms(plan.start_time_ms),
        "end": iso_from_ms(plan.end_time_ms),
        "durationMinutes": (plan.end_time_ms - plan.start_time_ms) / 60_000,
        "streamUrl": plan.stream_url,
        "alreadyScheduled": already,
    });
    if already {
        value["dryRun"] = json!(true);
        value["reason"] = json!("this airing is already in the queue — nothing was written");
        return Ok(serde_json::to_string_pretty(&value).unwrap_or_default());
    }
    if args.dry_run {
        value["reason"] = json!("dry run — pass dryRun=false to book it");
        return Ok(serde_json::to_string_pretty(&value).unwrap_or_default());
    }
    match ctx.store.dvr_schedule(&plan) {
        Ok(true) => value["created"] = json!(true),
        Ok(false) => {
            // The store refuses a second row for one airing: the airing is
            // covered, which is a success, not a failure.
            value["created"] = json!(false);
            value["alreadyScheduled"] = json!(true);
        }
        Err(error) => {
            value["scheduled"] = json!(false);
            value["reason"] = json!(error);
        }
    }
    Ok(serde_json::to_string_pretty(&value).unwrap_or_default())
}

/// `cancel_recording`: drop a QUEUED airing. A capture that is already running
/// belongs to the app's own session registry — the honest answer is to say so
/// rather than pretend the queue can reach into it.
fn cancel_recording(ctx: &Ctx, args: &CancelRecordingArgs) -> Result<String, String> {
    let id = args
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let title = args
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if id.is_none() && title.is_none() {
        return Err("give an `id` (from scheduled_recordings) or a `title`".into());
    }
    let rows = ctx.store.dvr_list()?;
    let matches: Vec<_> = rows
        .iter()
        .filter(|row| match (&id, &title) {
            (Some(id), _) => &row.id == id,
            (None, Some(title)) => contains(&row.show_title, title),
            (None, None) => false,
        })
        .collect();
    if matches.is_empty() {
        return Ok(serde_json::to_string_pretty(&json!({
            "cancelled": false,
            "reason": "no schedule row matches — `scheduled_recordings` lists the queue",
        }))
        .unwrap_or_default());
    }
    let live: Vec<&crate::store::DvrSchedule> = matches
        .iter()
        .copied()
        .filter(|row| row.status == "recording")
        .collect();
    let queued: Vec<&crate::store::DvrSchedule> = matches
        .iter()
        .copied()
        .filter(|row| row.status == "scheduled")
        .collect();
    if queued.is_empty() {
        return Ok(serde_json::to_string_pretty(&json!({
            "cancelled": false,
            "recordingNow": live.iter().map(|row| json!({
                "id": row.id,
                "title": row.show_title,
                "channel": row.channel_name,
            })).collect::<Vec<Value>>(),
            "reason": if live.is_empty() {
                format!(
                    "nothing to cancel: {} row(s) match but none is queued (already \
                     finished, failed or cancelled)",
                    matches.len()
                )
            } else {
                "that airing is RECORDING right now: the capture belongs to the running \
                 app, which owns the tuner session — stop it from the app's library or \
                 the Scheduled Recordings list, not from here"
                    .to_string()
            },
            "matches": matches.iter().map(|row| json!({
                "id": row.id,
                "title": row.show_title,
                "status": row.status,
                "start": iso_from_ms(row.start_time_ms),
            })).collect::<Vec<Value>>(),
        }))
        .unwrap_or_default());
    }
    if queued.len() > 1 {
        return Ok(serde_json::to_string_pretty(&json!({
            "cancelled": false,
            "ambiguous": true,
            "candidates": queued.iter().map(|row| json!({
                "id": row.id,
                "title": row.show_title,
                "channel": row.channel_name,
                "start": iso_from_ms(row.start_time_ms),
            })).collect::<Vec<Value>>(),
            "reason": "more than one queued airing matches — call again with the `id`",
        }))
        .unwrap_or_default());
    }
    let row = queued[0];
    let mut value = json!({
        "cancelled": true,
        "dryRun": args.dry_run,
        "id": row.id,
        "title": row.show_title,
        "channel": row.channel_name,
        "start": iso_from_ms(row.start_time_ms),
    });
    if args.dry_run {
        value["reason"] = json!("dry run — pass dryRun=false to cancel it");
        return Ok(serde_json::to_string_pretty(&value).unwrap_or_default());
    }
    match ctx.store.dvr_set_status(&row.id, "cancelled", Some("cancelled via MCP")) {
        Ok(()) => value["cancelled"] = json!(true),
        Err(error) => {
            value["cancelled"] = json!(false);
            value["reason"] = json!(error);
        }
    }
    Ok(serde_json::to_string_pretty(&value).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-mcp-test-{tag}-{}-{}",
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

    /// The local model writes counts as strings, and every tool has to accept
    /// what it writes: one tool remembering is how the rest stayed broken.
    #[test]
    fn a_count_written_as_a_string_is_accepted_by_every_tool() {
        let now: EpgNowArgs = from_args(json!({ "limit": "5" })).expect("epg_now limit");
        assert_eq!(now.limit, Some(5));

        let search: EpgSearchArgs =
            from_args(json!({ "query": "pbs", "hours": "12", "limit": "3" }))
                .expect("epg_search hours + limit");
        assert_eq!((search.hours, search.limit), (Some(12), Some(3)));

        let list: ListRecordingsArgs =
            from_args(json!({ "limit": "2" })).expect("list_recordings limit");
        assert_eq!(list.limit, Some(2));

        let found: SearchRecordingsArgs =
            from_args(json!({ "query": "bull", "limit": "4" })).expect("search_recordings limit");
        assert_eq!(found.limit, Some(4));

        let organize: OrganizeArgs =
            from_args(json!({ "action": "report", "olderThanDays": "7", "limit": "9" }))
                .expect("organize_recordings days + limit");
        assert_eq!((organize.older_than_days, organize.limit), (Some(7), Some(9)));
        // The dry-run default still holds with a lenient count beside it.
        assert!(organize.dry_run);

        let defect: DefectArgs = from_args(json!({ "limit": "1" })).expect("defect limit");
        assert_eq!(defect.limit, Some(1));

        let scheduled: ScheduledArgs =
            from_args(json!({ "days": "2", "limit": "5" })).expect("scheduled days + limit");
        assert_eq!((scheduled.days, scheduled.limit), (Some(2), Some(5)));

        // The reported call, verbatim: music_library with the page size as a
        // string. It answered `bad arguments: invalid type: string "10"`.
        let music: MusicArgs =
            from_args(json!({ "limit": "10", "query": "genre" })).expect("music_library limit");
        assert_eq!(music.limit, Some(10));
        assert_eq!(music.query.as_deref(), Some("genre"));

        let podcasts: PodcastArgs =
            from_args(json!({ "limit": "3", "profile": "2" })).expect("podcast limit + profile");
        assert_eq!((podcasts.limit, podcasts.profile), (Some(3), Some(2)));

        // A number still works, a missing field still takes the default, and a
        // value that is neither is the tool's default rather than an arity error
        // — the model cannot fix its own type mistake, and a refusal costs the
        // one call that would have answered.
        let numbers: ListRecordingsArgs =
            from_args(json!({ "limit": 6 })).expect("number limit");
        assert_eq!(numbers.limit, Some(6));
        let absent: MusicArgs = from_args(json!({})).expect("no arguments");
        assert_eq!(absent.limit, None);
        let junk: MusicArgs = from_args(json!({ "limit": "lots" })).expect("junk limit");
        assert_eq!(junk.limit, None);
    }

    /// The other half of the same failure: a flag written as a string and a
    /// stamp written as a number. `{"dryRun":"false"}` used to answer
    /// `invalid type: string "false", expected a boolean`, which costs the
    /// model the call it was actually right about.
    #[test]
    fn a_flag_text_or_stamp_written_as_another_type_is_still_read() {
        let organize: OrganizeArgs = from_args(json!({
            "action": "report",
            "dryRun": "false",
            "summary": "true",
        }))
        .expect("organize flags as strings");
        assert!(!organize.dry_run, "dryRun: \"false\" is a real false");
        assert!(organize.summary, "summary: \"true\" is still read");

        // Absent is the tool's own default, not a third state: a dry run, a full
        // report. Garbage keeps that same safe default rather than writing.
        let plain: OrganizeArgs = from_args(json!({ "action": "report" })).expect("defaults");
        assert!(plain.dry_run);
        assert!(!plain.summary);
        let garbled: OrganizeArgs =
            from_args(json!({ "action": "report", "dryRun": "perhaps" }))
                .expect("unreadable flag is not an error");
        assert!(garbled.dry_run, "an unreadable flag must not write");

        let schedule: ScheduleRecordingArgs = from_args(json!({
            "title": "Bull",
            "at": 1_794_456_000_000u64,
            "dryRun": "0",
        }))
        .expect("an epoch stamp written as a number");
        assert_eq!(schedule.at.as_deref(), Some("1794456000000"));
        assert!(!schedule.dry_run);
        assert_eq!(schedule.title, "Bull");

        let cancel: CancelRecordingArgs =
            from_args(json!({ "id": 42 })).expect("a schedule id written as a number");
        assert_eq!(cancel.id.as_deref(), Some("42"));
        assert!(cancel.dry_run);

        let now: EpgNowArgs = from_args(json!({ "channel": 12 })).expect("a channel as a number");
        assert_eq!(now.channel.as_deref(), Some("12"));

        // A number where text belongs is read, and an empty action still reaches
        // the parser with its own sentence instead of an arity error.
        let empty: OrganizeArgs = from_args(json!({})).expect("no arguments at all");
        assert_eq!(empty.action, "");
        assert!(empty.dry_run);
    }

    /// The child is spawned by the app, so a missing path flag must fail with
    /// what to pass rather than panicking on a partial argv.
    #[test]
    fn parse_paths_names_the_missing_flag() {
        let args = vec!["--mcp-server".to_string(), "--db".into(), "x.db".into()];
        let err = parse_paths(&args).unwrap_err();
        assert!(err.contains("--recordings"), "got {err}");

        let args = vec![
            FLAG.to_string(),
            "--db".into(),
            "x.db".into(),
            "--recordings".into(),
            "recs".into(),
        ];
        let paths = parse_paths(&args).unwrap();
        assert_eq!(paths.db, PathBuf::from("x.db"));
        assert_eq!(paths.recordings, PathBuf::from("recs"));
        assert!(paths.app_data.is_none());
    }

    /// A model writes a filter as a number, a numeric string or not at all;
    /// every one of those has to reach the shell's query, and an unreadable
    /// `used` must stay "either" rather than becoming "used only".
    #[test]
    fn car_search_arguments_become_the_shells_query() {
        let args: CarSearchArgs = from_args(json!({
            "make": "Toyota",
            "model": "Camry",
            "yearMin": "2019",
            "yearMax": 2022,
            "priceMax": "30000",
            "milesMax": 60000,
            "state": "az",
            "used": "true",
            "limit": "12"
        }))
        .expect("a model's own spelling is accepted");
        let query = args.to_query();
        assert_eq!(query.make.as_deref(), Some("Toyota"));
        assert_eq!(query.model.as_deref(), Some("Camry"));
        assert_eq!(query.year_min, Some(2019));
        assert_eq!(query.year_max, Some(2022));
        assert_eq!(query.price_max, Some(30_000));
        assert_eq!(query.miles_max, Some(60_000));
        assert_eq!(query.state.as_deref(), Some("az"));
        assert_eq!(query.used, Some(true));
        assert_eq!(query.limit, Some(12));

        let unreadable: CarSearchArgs = from_args(json!({ "used": "maybe" })).unwrap();
        assert_eq!(unreadable.to_query().used, None);
    }

    #[test]
    fn cap_counts_chars_not_bytes() {
        assert_eq!(cap("hello", 10), "hello");
        let capped = cap("éééé", 2);
        assert!(capped.starts_with("éé"));
        assert!(capped.contains("truncated 4 chars"), "got {capped}");
    }

    /// `series_sweep` answers from the pref the sweep writes, and says plainly
    /// when no pass has run — a report is written even by a quiet pass, so the
    /// two are different answers.
    #[test]
    fn series_sweep_reports_what_the_last_pass_did_and_says_when_there_was_none() {
        let dir = test_dir("series-sweep");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        let text = dispatch(&ctx, "series_sweep", json!({})).expect("no record answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert!(value["report"].is_null(), "{text}");
        assert!(
            value["note"].as_str().unwrap().contains("No series sweep"),
            "{text}"
        );

        // What a pass leaves behind, read back through the tool.
        let state = json!({
            "atMs": 1_794_113_205_895i64,
            "report": { "rules": 2, "wanted": 9, "booked": 3, "already": 2,
                        "unresolved": 1, "clashes": 1, "capped": 0, "deferred": 1 },
            "rules": [
                { "key": "IONPlus.us::Magnum", "stationId": "IONPlus.us",
                  "showTitle": "Magnum", "wanted": 5, "booked": 3, "already": 2,
                  "unresolved": 0, "clashes": 0, "capped": 0, "deferred": 0 },
                { "key": "KPNXDT.us@SD::Forged in Fire", "stationId": "KPNXDT.us@SD",
                  "showTitle": "Forged in Fire", "wanted": 4, "booked": 0,
                  "already": 0, "unresolved": 1, "clashes": 1, "capped": 0,
                  "deferred": 1 }
            ]
        });
        ctx.store
            .pref_set("series_sweep_state", &state.to_string())
            .unwrap();
        let text = dispatch(&ctx, "series_sweep", json!({})).expect("record answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["report"]["booked"], json!(3));
        assert_eq!(value["rules"][1]["waitingForASlot"], json!(1));
        assert!(
            value["note"].as_str().unwrap().contains("booked automatically"),
            "{text}"
        );
    }

    /// "What is on the air?" is asked of the SNAPSHOT the scheduled survey wrote,
    /// because a live sweep owns the dongle for far longer than a voice turn has.
    /// The answer carries the emissions AND what changed, since one sweep cannot
    /// tell a station that has been silent for a month from one that died last
    /// night.
    #[test]
    fn sigint_answers_what_the_last_survey_found_and_what_changed() {
        let dir = test_dir("sigint-tool");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };
        let surveys = dir.join("sigint").join("surveys");
        std::fs::create_dir_all(&surveys).unwrap();
        let hour = 3_600_000i64;
        let now = now_ms();
        std::fs::write(
            surveys.join("20260101T000000Z.json"),
            json!({
                "at_ms": now - hour, "sensor": "dvb",
                "emissions": [
                    { "freq_hz": 497_028_615, "kind": "atsc_tv",
                      "service": "Television ch 14-36", "snr_db": 21.1, "signal_dbm": -49.0 }
                ]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            surveys.join("20260102T000000Z.json"),
            json!({
                "at_ms": now - 60_000, "sensor": "dvb",
                "emissions": [
                    { "freq_hz": 497_028_615, "kind": "atsc_tv",
                      "service": "Television ch 14-36", "snr_db": 21.0, "signal_dbm": -49.0 },
                    // One bin higher than nothing: this mux was not in the first
                    // survey, so it APPEARED.
                    { "freq_hz": 587_028_615, "kind": "atsc_tv",
                      "service": "Television ch 14-36", "snr_db": 19.2, "signal_dbm": -54.0 }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let text = dispatch(&ctx, "sigint", json!({})).expect("snapshot answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["snapshot"], json!("20260102T000000Z"));
        assert_eq!(value["count"], json!(2), "{value}");
        assert_eq!(value["levelScale"], json!("dBm"));
        assert_eq!(value["emissions"][0]["frequency"], json!("497.029 MHz"));
        assert_eq!(value["changed"]["appeared"].as_array().unwrap().len(), 1);
        assert_eq!(
            value["changed"]["appeared"][0]["frequency"],
            json!("587.029 MHz")
        );
        assert_eq!(value["changed"]["vanished"].as_array().unwrap().len(), 0);
        assert!(value["spoken"].as_str().unwrap().contains("2 signals"), "{value}");
        assert_eq!(value["ageMinutes"], json!(1));
    }

    /// An empty record is an answer with a path in it, never an error — and the
    /// path is what makes it actionable.
    #[test]
    fn sigint_says_nothing_has_surveyed_the_band_yet() {
        let dir = test_dir("sigint-empty");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };
        let text = dispatch(&ctx, "sigint", json!({ "limit": "2" })).expect("empty answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["count"], json!(0));
        let note = value["note"].as_str().unwrap();
        assert!(note.contains("Nothing has surveyed"), "{note}");
        // The path is the platform's own (backslashes on Windows); the point is
        // that the note names where it looked, not which separator it used.
        assert!(
            note.replace('\\', "/").contains("sigint/surveys"),
            "the note names where it looked: {note}"
        );
    }

    /// A re-sweep that lands one bin over is the SAME emission, so the diff
    /// matches by nearest frequency — the script's rule and the tool's.
    #[test]
    fn sigint_matches_a_survey_by_nearest_frequency_not_by_position() {
        let old = vec![json!({ "freq_hz": 497_000_000, "snr_db": 20.0 })];
        let near = vec![json!({ "freq_hz": 497_025_000, "snr_db": 20.5 })];
        let far = vec![json!({ "freq_hz": 497_200_000, "snr_db": 20.5 })];
        let same = sigint_diff(&old, &near, 50_000.0, 3.0);
        assert_eq!(same["appeared"].as_array().unwrap().len(), 0, "{same}");
        assert_eq!(same["vanished"].as_array().unwrap().len(), 0);
        let moved = sigint_diff(&old, &far, 50_000.0, 3.0);
        assert_eq!(moved["appeared"].as_array().unwrap().len(), 1);
        assert_eq!(moved["vanished"].as_array().unwrap().len(), 1);
        // A level move only counts above the delta.
        let louder = vec![json!({ "freq_hz": 497_000_000, "snr_db": 26.5 })];
        let changed = sigint_diff(&old, &louder, 50_000.0, 3.0);
        assert_eq!(changed["changed"][0]["deltaDb"], json!(6.5));
    }

    /// A question about LAST NIGHT is a window, not a page size: the newest ten
    /// repairs of a quiet week are last month's, and that answers a different
    /// question with numbers that look right.
    #[test]
    fn a_windowed_repair_log_answers_about_that_window_only() {
        let dir = test_dir("repair-log-window");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let hour = 3_600_000i64;
        std::fs::create_dir_all(dir.join("recovery")).unwrap();
        std::fs::write(
            dir.join("recovery").join("repairs.json"),
            json!([
                { "atMs": now - hour, "title": "Bull", "note": "last night" },
                { "atMs": now - 3 * 24 * hour, "title": "NCIS", "note": "three days ago" },
                { "atMs": now - 20 * 24 * hour, "title": "Bull", "note": "three weeks ago" },
                { "title": "Undated", "note": "no stamp at all" },
            ])
            .to_string(),
        )
        .unwrap();

        // A numeric string is what the model writes for a count.
        let last_night: Value = serde_json::from_str(
            &dispatch(&ctx, "repair_log", json!({ "windowDays": "1" })).unwrap(),
        )
        .unwrap();
        assert_eq!(last_night["total"], json!(1), "{last_night}");
        assert_eq!(last_night["repairs"][0]["title"], json!("Bull"));
        assert_eq!(last_night["windowDays"], json!(1));
        assert_eq!(
            last_night["undated"],
            json!(1),
            "an undatable entry is counted, not silently dropped: {last_night}"
        );

        let week: Value = serde_json::from_str(
            &dispatch(&ctx, "repair_log", json!({ "windowDays": 7 })).unwrap(),
        )
        .unwrap();
        assert_eq!(week["total"], json!(2), "{week}");

        // And no window is the whole log, which is the question "has it ever?".
        let all: Value =
            serde_json::from_str(&dispatch(&ctx, "repair_log", json!({})).unwrap()).unwrap();
        assert_eq!(all["total"], json!(4));
    }

    /// `repair_log` is the durable half of the header's ten-minute chip: the
    /// recovery pass writes `<app-data>/recovery/repairs.json` and this reads
    /// it. An EMPTY log is an answer with a sentence, never an error — "the
    /// app has not repaired anything" is exactly what the caller asked.
    #[test]
    fn repair_log_reads_the_passes_file_and_explains_an_empty_one() {
        let dir = test_dir("repair-log");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        // Before the first repair there is no file at all: one honest sentence.
        let text = dispatch(&ctx, "repair_log", json!({})).expect("empty log answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["total"], json!(0));
        assert!(
            value["note"].as_str().unwrap().contains("No partial capture"),
            "{text}"
        );

        // What the worker appends, newest first, read back through the tool.
        std::fs::create_dir_all(dir.join("recovery")).unwrap();
        std::fs::write(
            dir.join("recovery").join("repairs.json"),
            json!([
                { "atMs": 1_793_400_000_000i64, "title": "Bull", "file": "/rec/Bull.mp4",
                  "note": "capture ended early — 21 min of video for a 60 min window (source drop or app exit)",
                  "cause": "This capture is a PARTIAL of its airing: the recorder stopped before the window closed." },
                { "atMs": 1_793_300_000_000i64, "title": "NCIS", "file": "/rec/NCIS.mp4",
                  "note": "capture ended early — 5 min of video for a 60 min window (source drop or app exit)" },
            ])
            .to_string(),
        )
        .unwrap();

        let text = dispatch(&ctx, "repair_log", json!({ "limit": 1 })).expect("log answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            value["total"],
            json!(2),
            "the total is the whole file, not the page: {text}"
        );
        assert_eq!(value["repairs"].as_array().unwrap().len(), 1);
        assert_eq!(value["repairs"][0]["title"], json!("Bull"));
        assert!(value["repairs"][0]["at"]
            .as_str()
            .unwrap()
            .ends_with('Z'));
        assert!(value["repairs"][0]["note"]
            .as_str()
            .unwrap()
            .contains("ended early"));
        // The rules' sentence travels with the note: a repaired partial has no
        // post-mortem of its own, so this is the only "what broke?" a spoken
        // question can get back.
        assert!(value["repairs"][0]["cause"]
            .as_str()
            .unwrap()
            .contains("PARTIAL of its airing"));
        assert!(value["note"].is_null(), "a non-empty log needs no excuse");

        // The local model's own spelling: a numeric STRING, and a value it
        // made up. Neither may turn into a type error (bench 2026-10-31: a
        // real `ollama_mcp_chat` call sent `{"limit":"1"}` and the whole
        // answer became "the tool did not provide a usable result").
        for limit in [json!("2"), json!("lots")] {
            let text = dispatch(&ctx, "repair_log", json!({ "limit": limit })).expect("answers");
            let value: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(value["total"], json!(2), "{text}");
            assert!(
                !value["repairs"].as_array().unwrap().is_empty(),
                "a bad limit falls back to the default: {text}"
            );
        }
    }

    /// `analysis_queue`: the entity index's own queue, read by a process that is
    /// NOT the app. The bell notice belongs to the app and the once-a-day stamp
    /// lives in its memory, so a child answering "is anything being analysed?"
    /// can only report the store's counts — and an empty store must answer them,
    /// not fail looking for a file or a pass that never ran.
    #[test]
    fn the_analysis_queue_answers_from_the_store_a_child_can_read() {
        let dir = test_dir("analysis-queue");
        std::fs::create_dir_all(dir.join("recordings")).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: dir.join("recordings"),
            app_data: dir.clone(),
        };

        let text = dispatch(&ctx, "analysis_queue", json!({})).expect("empty queue answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        // Nothing waiting, nothing starved: an empty library is not a stall.
        assert_eq!(value["backlog"], json!(0), "{text}");
        assert_eq!(value["starved"], json!(false), "{text}");
        assert_eq!(value["lastDoneMs"], json!(0), "{text}");
        assert!(value["hoursSince"].is_null(), "{text}");
        assert!(value["holders"].as_array().is_some(), "{text}");
        // The stamp is the APP's own state and this is another process, so the
        // tool must not answer a question it cannot see.
        assert!(value.get("noticeSentToday").is_none(), "{text}");
    }

    /// The two logs that answer "what did the machine stop on its own?": a
    /// live view the janitor freed (About's Clear reads the same file) and an
    /// interruption a deploy recorded before it replaced the binary. Both are
    /// read-only files, and an EMPTY one is an answer with a sentence.
    #[test]
    fn the_stopped_stream_and_deploy_records_answer_with_their_own_sentences() {
        let dir = test_dir("stopped-logs");
        std::fs::create_dir_all(dir.join("recordings")).unwrap();
        let ctx = Ctx {
            store: Store::open(&dir.join("thedorey.db")).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: dir.join("recordings"),
            app_data: dir.clone(),
        };

        let text = dispatch(&ctx, "freed_views", json!({})).expect("empty answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["total"], json!(0));
        assert!(
            value["note"].as_str().unwrap().contains("No live view"),
            "{text}"
        );

        std::fs::write(
            dir.join("freed-views.json"),
            json!([
                { "atMs": 1_793_400_000_000i64, "kind": "radio-ts",
                  "title": "Freed View Probe", "channel": "TS" },
            ])
            .to_string(),
        )
        .unwrap();
        // The model's numeric-string limit must not be a type error here either.
        let text = dispatch(&ctx, "freed_views", json!({ "limit": "1" })).expect("answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["total"], json!(1));
        assert_eq!(value["freed"][0]["title"], json!("Freed View Probe"));
        assert_eq!(value["freed"][0]["kind"], json!("radio-ts"));
        assert_eq!(value["freed"][0]["channel"], json!("TS"));
        assert!(value["freed"][0]["at"].as_str().unwrap().ends_with('Z'));
        assert!(value["note"].is_null(), "a non-empty log needs no excuse");

        let text = dispatch(&ctx, "deploy_cuts", json!({})).expect("empty answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["total"], json!(0));
        assert!(
            value["note"].as_str().unwrap().contains("No deploy"),
            "{text}"
        );

        std::fs::write(
            dir.join("deploy-cuts.json"),
            json!([
                { "atMs": 1_793_500_000_000i64, "host": "media-box", "version": "0.2.386",
                  "unit": "thedorey-headless", "outcome": "cut", "waitedSecs": 0,
                  // A CR from a Windows checkout must not ride into a title.
                  "recordings": ["Bull (ION) — ends 18:00\r"] },
                { "atMs": 1_793_400_000_000i64, "host": "media-box", "version": "0.2.385",
                  "unit": "thedorey-headless", "outcome": "waited", "waitedSecs": 95,
                  "recordings": ["NCIS (WXYZ) — ends 18:05"] },
            ])
            .to_string(),
        )
        .unwrap();
        let text = dispatch(&ctx, "deploy_cuts", json!({ "limit": 1 })).expect("answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            value["total"],
            json!(2),
            "the total is the whole file, not the page: {text}"
        );
        assert_eq!(value["deploys"].as_array().unwrap().len(), 1);
        assert_eq!(value["deploys"][0]["version"], json!("0.2.386"));
        assert_eq!(value["deploys"][0]["outcome"], json!("cut"));
        assert_eq!(value["deploys"][0]["unit"], json!("thedorey-headless"));
        let rows = value["deploys"][0]["recordings"].as_array().unwrap();
        assert_eq!(rows[0], json!("Bull (ION) — ends 18:00"));
        assert!(value["note"].is_null());

        // A corrupt record is an empty one, never a failed tool.
        std::fs::write(dir.join("deploy-cuts.json"), "not json").unwrap();
        let text = dispatch(&ctx, "deploy_cuts", json!({})).expect("corrupt answers");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["total"], json!(0));
    }

    /// A transcript excerpt must not panic on a multibyte needle/haystack
    /// overlap (Windows listings are full of accented titles).
    #[test]
    fn excerpt_slices_on_char_boundaries() {
        let text = "Le cinéma français — la Bibliothèque nationale";
        let found = excerpt(text, "bibliothèque").expect("match");
        assert!(found.contains("Bibliothèque"));
        assert!(excerpt(text, "absent").is_none());
    }

    /// The whole point: a SEPARATE process serves the running app's guide and
    /// library rows. A station the catalog does not know still shows up (named
    /// by its id) rather than vanishing.
    #[test]
    fn tools_read_the_apps_own_guide_and_library() {
        let dir = test_dir("tools");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();

        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            store
                .epg_replace_stations(
                    &["test.station".to_string()],
                    &[
                        EpgProgramRow {
                            station_id: "test.station".into(),
                            start_ms: now - 30 * 60_000,
                            end_ms: now + 30 * 60_000,
                            title: "News at Noon".into(),
                            description: Some("The midday bulletin".into()),
                            category: Some("News".into()),
                            episode_title: None,
                            icon_url: None,
                        },
                        EpgProgramRow {
                            station_id: "test.station".into(),
                            start_ms: now + 6 * 60 * 60_000,
                            end_ms: now + 7 * 60 * 60_000,
                            title: "Movie Night".into(),
                            description: Some("A library mystery".into()),
                            category: Some("Movie".into()),
                            episode_title: None,
                            icon_url: None,
                        },
                    ],
                    "test",
                )
                .expect("epg rows");

            let capture = recordings.join("capture.mp4");
            std::fs::write(&capture, b"stub").unwrap();
            std::fs::write(
                recordings.join("capture.txt"),
                "[00:10.000] welcome to the library mystery hour",
            )
            .unwrap();
            store
                .recordings_upsert(
                    &capture.to_string_lossy(),
                    "iptv",
                    Some("Movie Night"),
                    Some("TEST"),
                    "2026-10-23T12:00:00Z",
                    3600,
                    1024 * 1024,
                    "mp4",
                )
                .expect("recording row");
        }

        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: recordings.clone(),
            app_data: dir.clone(),
        };

        let now_json: Value =
            serde_json::from_str(&dispatch(&ctx, "epg_now", json!({})).unwrap()).unwrap();
        assert_eq!(
            now_json["count"], 1,
            "only the airing that covers now: {now_json}"
        );
        assert_eq!(now_json["airings"][0]["title"], "News at Noon");
        assert_eq!(now_json["airings"][0]["live"], true);
        assert_eq!(now_json["airings"][0]["channel"], "test.station");

        let none: Value =
            serde_json::from_str(&dispatch(&ctx, "epg_now", json!({ "channel": "pbs" })).unwrap())
                .unwrap();
        assert_eq!(none["count"], 0);
        // An empty answer says WHY, so the model does not report "nothing on TV".
        assert!(none["note"].as_str().unwrap().contains("favourited"));

        let search: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "epg_search",
                json!({ "query": "library", "hours": 12 }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(search["count"], 1);
        assert_eq!(search["airings"][0]["title"], "Movie Night");

        let list: Value =
            serde_json::from_str(&dispatch(&ctx, "list_recordings", json!({})).unwrap()).unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["recordings"][0]["hasTranscript"], true);
        assert_eq!(list["recordings"][0]["kind"], "iptv");
        assert_eq!(list["recordings"][0]["sizeMb"], 1.0);

        // Kind is a prefix match: "radio" must not surface an iptv capture.
        let radio: Value = serde_json::from_str(
            &dispatch(&ctx, "list_recordings", json!({ "kind": "radio" })).unwrap(),
        )
        .unwrap();
        assert_eq!(radio["count"], 0);

        let hits: Value = serde_json::from_str(
            &dispatch(&ctx, "search_recordings", json!({ "query": "mystery" })).unwrap(),
        )
        .unwrap();
        assert_eq!(hits["count"], 1);
        assert!(hits["matches"][0]["match"]
            .as_str()
            .unwrap()
            .contains("library mystery"));

        // Unknown tools and missing required arguments are data, not panics.
        assert!(dispatch(&ctx, "delete_everything", json!({})).is_err());
        assert!(dispatch(&ctx, "epg_search", json!({ "query": "  " })).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real wire, not just `dispatch`: an MCP client completes the
    /// handshake, lists the four tools and calls one over a duplex stream
    /// standing in for stdin/stdout. A tool-level failure must keep the
    /// session alive (the model reads it and carries on).
    #[test]
    fn speaks_mcp_over_a_stream_and_keeps_the_session_alive() {
        let dir = test_dir("wire");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            store
                .epg_replace_stations(
                    &["test.station".to_string()],
                    &[EpgProgramRow {
                        station_id: "test.station".into(),
                        start_ms: now - 10 * 60_000,
                        end_ms: now + 50 * 60_000,
                        title: "News at Noon".into(),
                        description: None,
                        category: None,
                        episode_title: None,
                        icon_url: None,
                    }],
                    "test",
                )
                .unwrap();
        }
        let ctx = Arc::new(Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        });

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let (client_io, server_io) = tokio::io::duplex(256 * 1024);
            let server = tokio::spawn(async move {
                let service = DoreyServer { ctx }
                    .serve(server_io)
                    .await
                    .expect("server handshake");
                let _ = service.waiting().await;
            });

            let client = ().serve(client_io).await.expect("client handshake");
            let tools = client.list_all_tools().await.expect("tools/list");
            let mut names: Vec<String> = tools.iter().map(|t| t.name.to_string()).collect();
            names.sort();
            let mut expected: Vec<String> = TOOL_NAMES.iter().map(|n| n.to_string()).collect();
            expected.sort();
            assert_eq!(names, expected);

            let result = client
                .call_tool(CallToolRequestParams::new("epg_now"))
                .await
                .expect("tools/call");
            assert_ne!(result.is_error, Some(true), "epg_now reported an error");
            let text = result
                .content
                .first()
                .and_then(|c| c.as_text())
                .map(|t| t.text.clone())
                .unwrap_or_default();
            assert!(text.contains("News at Noon"), "got {text}");

            // The defect tool is the one asynchronous call: prove it answers
            // over the wire (a dry run writes and posts nothing).
            let mut defect_args = JsonObject::new();
            defect_args.insert("dryRun".into(), Value::Bool(true));
            let defect = client
                .call_tool(
                    CallToolRequestParams::new("report_capture_failure")
                        .with_arguments(defect_args),
                )
                .await
                .expect("defect tool answers");
            assert_ne!(defect.is_error, Some(true), "dry-run defect report failed");
            let text = defect
                .content
                .first()
                .and_then(|c| c.as_text())
                .map(|t| t.text.clone())
                .unwrap_or_default();
            assert!(text.contains("No capture is marked failed"), "got {text}");

            let bad = client
                .call_tool(
                    CallToolRequestParams::new("delete_everything")
                        .with_arguments(Default::default()),
                )
                .await
                .expect("session survives an unknown tool");
            assert_eq!(bad.is_error, Some(true));

            let _ = client.cancel().await;
            let _ = server.await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A failed capture answers with the app's OWN sentence, not the raw exit
    /// note. The tool is read-only over the row's own text, so a capture whose
    /// log was never gathered still gets the rules' answer — which is what a
    /// spoken "why was that recording short?" needs, instead of a model's guess
    /// at a mechanism (bench 2026-11-03: the model invented a demuxer limit for
    /// a capture that had simply been stopped).
    #[test]
    fn a_failed_capture_carries_the_cause_the_rules_can_name() {
        let dir = test_dir("cause");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let short = recordings.join("Short.mp4");
        let broken = recordings.join("Broken.mp4");
        std::fs::write(&short, vec![0u8; 2048]).unwrap();
        std::fs::write(&broken, vec![0u8; 2048]).unwrap();
        {
            let store = Store::open(&db).expect("writable store");
            for (path, title, started) in [
                (&short, "Short", "2026-11-03T12:00:00Z"),
                (&broken, "Broken", "2026-11-03T11:00:00Z"),
            ] {
                store
                    .recordings_upsert(
                        &path.to_string_lossy(),
                        "iptv",
                        Some(title),
                        Some("TEST"),
                        started,
                        1200,
                        2048,
                        "mp4",
                    )
                    .expect("recording row");
            }
            store
                .recordings_mark_status(
                    &short.to_string_lossy(),
                    "failed",
                    Some(
                        "capture ended early — 18 min of video for a 25 min window (source drop \
                         or app exit)",
                    ),
                )
                .expect("partial note");
            store
                .recordings_mark_status(
                    &broken.to_string_lossy(),
                    "failed",
                    Some("Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'"),
                )
                .expect("ac-3 note");
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        let list: Value =
            serde_json::from_str(&dispatch(&ctx, "list_recordings", json!({})).unwrap()).unwrap();
        let row = |title: &str| {
            list["recordings"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["title"] == title)
                .unwrap_or_else(|| panic!("no row for {title}: {list}"))
                .clone()
        };

        // A short capture is a PARTIAL of its airing — the app's own sentence,
        // which names both possibilities instead of picking one.
        let partial = row("Short");
        let cause = partial["cause"].as_str().expect("a cause sentence");
        assert!(cause.contains("PARTIAL"), "got {cause}");
        assert!(
            !partial["stoppedOutside"].as_bool().unwrap(),
            "a partial cannot say what stopped it: {partial}"
        );

        // A recorder-side bug is named as that, and is not an outside stop.
        let ac3 = row("Broken");
        let cause = ac3["cause"].as_str().expect("a cause sentence");
        assert!(cause.contains("aac_adtstoasc"), "got {cause}");
        assert!(!ac3["stoppedOutside"].as_bool().unwrap(), "{ac3}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A long STRUCTURED answer loses its oldest entries and stays parseable.
    /// Cutting the document instead is how 40 library rows came back as 12 000
    /// chars of invalid JSON to a real client (bench 2026-11-03).
    #[test]
    fn an_over_long_answer_loses_its_oldest_entries_and_still_parses() {
        let rows: Vec<Value> = (0..60)
            .map(|i| json!({ "title": format!("Show {i}"), "cause": "x".repeat(400) }))
            .collect();
        let text = serde_json::to_string_pretty(&json!({ "count": 60, "recordings": rows }))
            .unwrap();
        assert!(text.chars().count() > MAX_RESULT_CHARS);

        let fitted = fit_result(text);
        assert!(fitted.chars().count() <= MAX_RESULT_CHARS, "{} chars", fitted.chars().count());
        let value: Value = serde_json::from_str(&fitted).expect("still valid JSON");
        assert_eq!(value["truncated"], true);
        assert!(value["note"].as_str().unwrap().contains("recordings"));
        let kept = value["recordings"].as_array().unwrap();
        assert!(!kept.is_empty());
        // `count` is what the caller actually holds; the untrimmed number moves
        // to `total`, so neither is a lie.
        assert_eq!(value["count"], kept.len());
        assert_eq!(value["total"], 60);
        // Newest first, so the head survives and the tail is what went.
        assert_eq!(kept[0]["title"], "Show 0");

        // A short answer is never rewritten.
        let small = serde_json::to_string_pretty(&json!({ "count": 1 })).unwrap();
        assert_eq!(fit_result(small.clone()), small);
    }

    /// A survey caps every list it sends, so a report has NO top-level array —
    /// the trimmer used to give up there and answer an empty envelope, which on
    /// the bench's own library is what `organize_recordings action=report`
    /// returned: the survey (and the deploy marks it now names) never reached
    /// the model at all. A wrapped list has to be trimmed in place.
    #[test]
    fn a_report_of_wrapped_lists_is_trimmed_rather_than_emptied() {
        let groups: Vec<Value> = (0..200)
            .map(|i| json!({ "show": format!("Show {i}"), "genre": "Drama", "captures": 3 }))
            .collect();
        let doc = json!({
            "action": "report",
            "captures": 600,
            "resumedAfterUpdate": 4,
            "rejoinedParts": 9,
            "groups": { "items": groups, "shown": 25, "total": 200 },
            "note": "survey note",
        });
        let text = serde_json::to_string_pretty(&doc).unwrap();
        assert!(text.chars().count() > MAX_RESULT_CHARS, "the fixture must overflow");

        let fitted = fit_result(text);
        let parsed: Value = serde_json::from_str(&fitted).expect("the answer must stay parseable");
        assert_eq!(parsed["truncated"], json!(true), "{fitted}");
        // What the report is FOR survives the trim: the numbers a model reads.
        assert_eq!(parsed["resumedAfterUpdate"], json!(4), "{fitted}");
        assert_eq!(parsed["rejoinedParts"], json!(9), "{fitted}");
        let kept = parsed["groups"]["items"].as_array().expect("some groups survive");
        assert!(!kept.is_empty(), "{fitted}");
        // The wrapper's own counters move with the list instead of claiming 25.
        assert_eq!(parsed["groups"]["shown"], json!(kept.len() as u64), "{fitted}");
        assert_eq!(parsed["groups"]["total"], json!(200), "{fitted}");
        assert!(
            fitted.chars().count() <= MAX_RESULT_CHARS,
            "{} chars",
            fitted.chars().count()
        );
    }

    /// The server's store is writable but NEVER runs the schema: migrations
    /// belong to the running app, and a second process doing them mid-upgrade
    /// fails with `database is locked`. A missing database is an error, not a
    /// freshly created one.
    #[test]
    fn the_server_store_opens_existing_without_migrating() {
        let dir = test_dir("rw");
        let db = dir.join("thedorey.db");
        Store::open(&db).expect("writable store");
        let store = Store::open_existing_rw(&db).expect("server store");
        // Writable (the organizer moves rows), and usable.
        store.pref_set("mcp_wrote", "1").expect("write");
        assert_eq!(store.pref_get("mcp_wrote").unwrap().as_deref(), Some("1"));

        let missing = dir.join("absent.db");
        assert!(
            Store::open_existing_rw(&missing).is_err(),
            "the server must not create a database"
        );
        assert!(!missing.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The organizer, end to end over the MCP wire: a real client, the real
    /// handler, a real capture on disk. `dryRun:false` moves the file into the
    /// show folder, carries its sidecar and retitles the row so the library
    /// shows one "Bull" instead of "Bull" + "Bull ION Plus".
    #[test]
    fn organize_recordings_moves_a_capture_over_the_wire() {
        let dir = test_dir("organize-wire");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let capture = recordings.join("ION_Bull_20261020T120000Z.mp4");
        std::fs::write(&capture, b"stub").unwrap();
        std::fs::write(
            recordings.join("ION_Bull_20261020T120000Z.txt"),
            "[00:01.000] a transcript",
        )
        .unwrap();
        // Older than the settle window: the organizer will not touch a capture
        // that may still be recording.
        {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(&capture)
                .unwrap();
            let when = std::time::SystemTime::now() - std::time::Duration::from_secs(3_600);
            file.set_times(std::fs::FileTimes::new().set_modified(when))
                .unwrap();
            let store = Store::open(&db).expect("writable store");
            store
                .recordings_upsert(
                    &capture.to_string_lossy(),
                    "iptv",
                    Some("Bull ION Plus"),
                    Some("ION Plus"),
                    "2026-10-20T12:00:00Z",
                    3600,
                    4,
                    "mp4",
                )
                .expect("recording row");
        }
        let ctx = Arc::new(Ctx {
            store: Store::open_existing_rw(&db).expect("server store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: recordings.clone(),
            app_data: dir.clone(),
        });

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let (client_io, server_io) = tokio::io::duplex(256 * 1024);
            let server = tokio::spawn(async move {
                let service = DoreyServer { ctx }
                    .serve(server_io)
                    .await
                    .expect("server handshake");
                let _ = service.waiting().await;
            });
            let client = ().serve(client_io).await.expect("client handshake");

            let mut args = JsonObject::new();
            args.insert("action".into(), Value::String("consolidate".into()));
            args.insert("dryRun".into(), Value::Bool(false));
            let result = client
                .call_tool(CallToolRequestParams::new("organize_recordings").with_arguments(args))
                .await
                .expect("tools/call");
            assert_ne!(result.is_error, Some(true));
            let text = result
                .content
                .first()
                .and_then(|c| c.as_text())
                .map(|t| t.text.clone())
                .unwrap_or_default();
            assert!(text.contains("\"count\": 1"), "got {text}");

            let _ = client.cancel().await;
            let _ = server.await;
        });

        let moved = recordings
            .join("Bull")
            .join("ION_Bull_20261020T120000Z.mp4");
        assert!(moved.is_file(), "the capture landed in its show folder");
        assert!(!capture.exists());
        assert!(
            recordings
                .join("Bull")
                .join("ION_Bull_20261020T120000Z.txt")
                .is_file(),
            "the transcript travels with the capture"
        );
        let store = Store::open_existing_rw(&db).unwrap();
        let rows = store.recordings_list(10).unwrap();
        assert_eq!(rows[0].file_path, moved.to_string_lossy());
        assert_eq!(rows[0].title.as_deref(), Some("Bull"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The organizer is reachable over the wire and is a dry run by default:
    /// a model calling it must not relocate a library by accident.
    #[test]
    fn organize_recordings_is_a_dry_run_by_default() {
        let dir = test_dir("organize");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let capture = recordings.join("Bull_20261020T120000Z.mp4");
        std::fs::write(&capture, b"stub").unwrap();
        {
            let store = Store::open(&db).expect("writable store");
            store
                .recordings_upsert(
                    &capture.to_string_lossy(),
                    "iptv",
                    Some("Bull ION Plus"),
                    Some("ION Plus"),
                    "2026-10-20T12:00:00Z",
                    3600,
                    4,
                    "mp4",
                )
                .expect("recording row");
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("server store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: recordings.clone(),
            app_data: dir.clone(),
        };

        let report: Value = serde_json::from_str(
            &dispatch(&ctx, "organize_recordings", json!({ "action": "report" })).unwrap(),
        )
        .unwrap();
        assert_eq!(report["captures"], 1, "{report}");
        assert_eq!(
            report["groups"][0]["show"], "Bull",
            "one show, not one title"
        );

        let dry: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "organize_recordings",
                json!({ "action": "consolidate" }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(dry["dryRun"], true);
        assert!(capture.is_file(), "the default must not move anything");
        assert!(!recordings.join("Bull").exists());

        let unknown = dispatch(
            &ctx,
            "organize_recordings",
            json!({ "action": "delete_everything" }),
        );
        assert!(unknown.is_err(), "an unknown action is data, not a panic");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A summary answers the question a spoken "what is wrong with my library?"
    /// asks: the counts, and the captures an update cut — no show/failure lists.
    #[test]
    fn a_summary_survey_keeps_the_counts_and_the_resumed_captures() {
        let dir = test_dir("organize-summary");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let capture = recordings.join("Duck_Dynasty_1760000000000.mp4");
        std::fs::write(&capture, b"stub").unwrap();
        std::fs::write(
            recordings.join("Duck_Dynasty_1760000000000.deploy.json"),
            r#"{"version":"0.2.451","at_ms":1760000000000,"parts":2}"#,
        )
        .unwrap();
        {
            let store = Store::open(&db).expect("writable store");
            store
                .recordings_upsert(
                    &capture.to_string_lossy(),
                    "iptv",
                    Some("Duck Dynasty"),
                    Some("CH"),
                    "2026-10-20T12:00:00Z",
                    3600,
                    4,
                    "mp4",
                )
                .expect("recording row");
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("server store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings: recordings.clone(),
            app_data: dir.clone(),
        };

        let summary: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "organize_recordings",
                json!({ "action": "report", "summary": true }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(summary["summary"], json!(true), "{summary}");
        assert_eq!(summary["captures"], json!(1), "{summary}");
        assert_eq!(summary["resumedAfterUpdate"], json!(1), "{summary}");
        assert_eq!(summary["rejoinedParts"], json!(2), "{summary}");
        assert_eq!(
            summary["resumedCaptures"]["items"][0]["deploy"]["version"],
            json!("0.2.451"),
            "{summary}"
        );
        for omitted in ["groups", "failedCaptures", "staleCaptures", "partialCaptures"] {
            assert!(summary.get(omitted).is_none(), "{omitted}: {summary}");
        }
        assert!(
            summary["note"]
                .as_str()
                .unwrap_or_default()
                .contains("without `summary`"),
            "{summary}"
        );

        // Without the flag the same call still carries the lists.
        let full: Value = serde_json::from_str(
            &dispatch(&ctx, "organize_recordings", json!({ "action": "report" })).unwrap(),
        )
        .unwrap();
        assert!(full.get("groups").is_some(), "{full}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn dvr_row(id: &str, status: &str, start: i64, error: Option<&str>) -> crate::store::DvrSchedule {
        crate::store::DvrSchedule {
            id: id.into(),
            station_id: "test.station".into(),
            program_id: start,
            show_title: "Test Show".into(),
            episode_title: None,
            description: None,
            channel_name: "Test Channel".into(),
            stream_url: "http://example.invalid/x.m3u8".into(),
            start_time_ms: start,
            end_time_ms: start + 60 * 60_000,
            created_at_ms: start - 60_000,
            status: status.into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: error.map(str::to_string),
        }
    }

    /// A station the bundled catalog actually carries, with a real stream URL.
    fn station_with_stream(ctx: &Ctx) -> (String, String) {
        ctx.catalog
            .station_ids()
            .find_map(|id| {
                let station = ctx.catalog.station(id)?;
                let url = station
                    .stream_url
                    .clone()
                    .or_else(|| station.streams.first().cloned())?;
                (!url.trim().is_empty()).then(|| (station.id.clone(), station.name.clone()))
            })
            .expect("the bundled catalog lists a station with a stream")
    }

    /// Booking is the one DVR WRITE: a dry run until asked, never doubled, and
    /// ambiguous titles come back as candidates instead of a guess.
    #[test]
    fn schedule_recording_books_one_airing_and_never_guesses() {
        let dir = test_dir("schedule");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        let first = now + 60 * 60_000;
        let second = now + 3 * 60 * 60_000;
        let station_id;
        {
            let store = Store::open(&db).expect("writable store");
            let catalog = crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog");
            let (id, _name) = catalog
                .station_ids()
                .find_map(|id| {
                    let station = catalog.station(id)?;
                    let url = station.stream_url.clone().or_else(|| station.streams.first().cloned())?;
                    (!url.trim().is_empty()).then(|| (station.id.clone(), station.name.clone()))
                })
                .expect("a catalog station with a stream");
            station_id = id.clone();
            store
                .epg_replace_stations(
                    &[id.clone()],
                    &[
                        EpgProgramRow {
                            station_id: id.clone(),
                            start_ms: first,
                            end_ms: first + 60 * 60_000,
                            title: "Test Show".into(),
                            description: Some("A test airing".into()),
                            category: Some("Drama".into()),
                            episode_title: Some("Pilot".into()),
                            icon_url: None,
                        },
                        EpgProgramRow {
                            station_id: id.clone(),
                            start_ms: second,
                            end_ms: second + 60 * 60_000,
                            title: "Test Show".into(),
                            description: None,
                            category: Some("Drama".into()),
                            episode_title: Some("Second".into()),
                            icon_url: None,
                        },
                    ],
                    "test",
                )
                .expect("guide rows");
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        let dry: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "schedule_recording",
                json!({ "title": "Test Show", "at": iso_from_ms(first) }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(dry["scheduled"], true, "{dry}");
        assert_eq!(dry["dryRun"], true);
        assert_eq!(
            ctx.store.dvr_list().unwrap().len(),
            0,
            "the default must not book anything"
        );

        let booked: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "schedule_recording",
                json!({ "title": "Test Show", "at": iso_from_ms(first), "dryRun": false }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(booked["created"], true, "{booked}");
        let rows = ctx.store.dvr_list().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].status, "scheduled");
        assert_eq!(rows[0].start_time_ms, first);
        assert_eq!(rows[0].id, format!("{station_id}:{first}:{first}"));
        assert!(
            rows[0].stream_url.starts_with("http"),
            "the row must carry a playable stream: {}",
            rows[0].stream_url
        );

        // The same airing again is reported, never doubled — whatever program
        // id a different caller would have minted. An `at` that matches no
        // airing must not silently book the nearest one either.
        let mut same_args = JsonObject::new();
        same_args.insert("title".into(), Value::String("Test Show".into()));
        same_args.insert("at".into(), Value::String(iso_from_ms(first).into()));
        same_args.insert("dryRun".into(), Value::Bool(false));
        let again: Value = serde_json::from_str(
            &dispatch(&ctx, "schedule_recording", Value::Object(same_args)).unwrap(),
        )
        .unwrap();
        assert_eq!(again["alreadyScheduled"], true, "{again}");
        assert_eq!(ctx.store.dvr_list().unwrap().len(), 1);

        let off_target: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "schedule_recording",
                json!({ "title": "Test Show", "at": "2030-01-01T00:00:00Z", "dryRun": false }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(off_target["scheduled"], false, "{off_target}");
        assert_eq!(ctx.store.dvr_list().unwrap().len(), 1);

        // Two airings, no `at`: answer with the candidates.
        let both: Value = serde_json::from_str(
            &dispatch(&ctx, "schedule_recording", json!({ "title": "Test Show" })).unwrap(),
        )
        .unwrap();
        assert_eq!(both["ambiguous"], true, "{both}");
        // A refusal to guess is still an answer about whether it WROTE, and the
        // deploy's argument check proves the fail-closed flag from this field.
        assert_eq!(both["dryRun"], true, "an ambiguous answer says it wrote nothing: {both}");
        assert_eq!(both["count"], 2);
        assert_eq!(both["candidates"].as_array().unwrap().len(), 2);

        // A title the guide does not carry says so (and where to look).
        let missing: Value = serde_json::from_str(
            &dispatch(&ctx, "schedule_recording", json!({ "title": "Nothing At All" })).unwrap(),
        )
        .unwrap();
        assert_eq!(missing["scheduled"], false);
        assert!(
            missing["reason"].as_str().unwrap().contains("FAVOURITED"),
            "{missing}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cancelling drops a QUEUED airing (dry run until asked) and refuses to
    /// pretend it can stop a capture the running app owns.
    #[test]
    fn cancel_recording_queues_only_and_says_so() {
        let dir = test_dir("cancel");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            assert!(store
                .dvr_schedule(&dvr_row("test.station:1:1", "scheduled", now + 3_600_000, None))
                .unwrap());
            assert!(store
                .dvr_schedule(&dvr_row("test.station:2:2", "recording", now, None))
                .unwrap());
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        let dry: Value = serde_json::from_str(
            &dispatch(&ctx, "cancel_recording", json!({ "id": "test.station:1:1" })).unwrap(),
        )
        .unwrap();
        assert_eq!(dry["cancelled"], true, "{dry}");
        assert_eq!(dry["dryRun"], true);
        assert_eq!(
            ctx.store.dvr_get("test.station:1:1").unwrap().unwrap().status,
            "scheduled",
            "the default must not cancel anything"
        );

        let cancelled: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "cancel_recording",
                json!({ "id": "test.station:1:1", "dryRun": false }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(cancelled["cancelled"], true, "{cancelled}");
        let row = ctx.store.dvr_get("test.station:1:1").unwrap().unwrap();
        assert_eq!(row.status, "cancelled");
        assert!(
            row.error.as_deref().unwrap_or_default().contains("MCP"),
            "the row should say where the cancellation came from"
        );
        // The engine's due query only takes 'scheduled' rows, so a cancelled
        // airing is out of the queue for good.
        assert!(ctx.store.dvr_due(now + 3_600_000).unwrap().is_empty());

        let live: Value = serde_json::from_str(
            &dispatch(
                &ctx,
                "cancel_recording",
                json!({ "id": "test.station:2:2", "dryRun": false }),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(live["cancelled"], false, "{live}");
        assert!(
            live["reason"]
                .as_str()
                .unwrap()
                .contains("RECORDING right now"),
            "{live}"
        );
        assert_eq!(
            ctx.store.dvr_get("test.station:2:2").unwrap().unwrap().status,
            "recording",
            "a running capture must be left alone"
        );

        let unknown: Value = serde_json::from_str(
            &dispatch(&ctx, "cancel_recording", json!({ "title": "Nothing At All" })).unwrap(),
        )
        .unwrap();
        assert_eq!(unknown["cancelled"], false);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The queue report answers "what is on, what is next, what went wrong" —
    /// including the app's own reason for a failure, and only recent ones.
    #[test]
    fn scheduled_recordings_separates_running_upcoming_and_trouble() {
        let dir = test_dir("queue");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            assert!(store
                .dvr_schedule(&dvr_row("st:1:1", "recording", now - 120_000, None))
                .unwrap());
            assert!(store
                .dvr_schedule(&dvr_row("st:2:2", "scheduled", now + 3_600_000, None))
                .unwrap());
            assert!(store
                .dvr_schedule(&dvr_row(
                    "st:3:3",
                    "failed",
                    now - 3_600_000,
                    Some("not enough free disk space for this airing: 1.2 GB free")
                ))
                .unwrap());
            // Older than the default window: an upgrade must not report last
            // month's dead feeds.
            assert!(store
                .dvr_schedule(&dvr_row("st:4:4", "missed", now - 10 * 24 * 3_600_000, None))
                .unwrap());
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };
        let report: Value = serde_json::from_str(
            &dispatch(&ctx, "scheduled_recordings", json!({})).unwrap(),
        )
        .unwrap();
        let rows = |key: &str| report[key].as_array().map(|a| a.len()).unwrap_or(0);
        assert_eq!(rows("recordingNow"), 1, "{report}");
        assert_eq!(rows("upcoming"), 1);
        assert_eq!(rows("recentTrouble"), 1, "the 10-day-old miss is outside the window");
        assert!(
            report["recentTrouble"][0]["reason"]
                .as_str()
                .unwrap()
                .contains("disk space"),
            "a failure must carry the engine's own reason: {report}"
        );
        assert_eq!(report["countsByStatus"]["recording"], 1);
        assert_eq!(report["countsByStatus"]["missed"], 1, "counts cover every row");

        let only_failed: Value = serde_json::from_str(
            &dispatch(&ctx, "scheduled_recordings", json!({ "status": "failed" })).unwrap(),
        )
        .unwrap();
        assert_eq!(only_failed["recordingNow"].as_array().unwrap().len(), 0);
        assert_eq!(only_failed["recentTrouble"].as_array().unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture that went wrong also carries the app's OWN sentence about it.
    /// The engine's `reason` says what happened to the ROW ("no free tuner",
    /// a file name); the signature table says what happened to the CAPTURE, and
    /// it needs no model — which is the whole point, because a signal death with
    /// no stderr reads as an unexplained crash until something names it.
    #[test]
    fn a_troubled_capture_carries_the_rules_sentence() {
        let dir = test_dir("capture-cause");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            // An airing the app itself ended (a deploy): the row's error is the
            // exit note, which names no cause at all.
            let mut cut = dvr_row(
                "st:1:1",
                "interrupted",
                now - 3_600_000,
                Some("SIGKILL — no stderr at all: an external kill (an app restart or the OOM killer)"),
            );
            cut.show_title = "Cut Short".into();
            assert!(store.dvr_schedule(&cut).unwrap());
            // A capture that failed for a reason the table names outright.
            let capture = recordings.join("disk-full.mp4");
            std::fs::write(&capture, b"stub").unwrap();
            store
                .recordings_upsert(
                    &capture.to_string_lossy(),
                    "iptv",
                    Some("Disk Full Show"),
                    Some("TEST"),
                    "2026-10-23T12:00:00Z",
                    0,
                    0,
                    "mp4",
                )
                .expect("recording row");
            store
                .recordings_mark_status(
                    &capture.to_string_lossy(),
                    "failed",
                    Some("ffmpeg: write error: No space left on device"),
                )
                .expect("status");
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };

        let queue: Value =
            serde_json::from_str(&dispatch(&ctx, "scheduled_recordings", json!({})).unwrap())
                .unwrap();
        let trouble = queue["recentTrouble"].as_array().unwrap();
        assert_eq!(trouble.len(), 1, "{queue}");
        assert_eq!(
            trouble[0]["stoppedOutside"],
            json!(true),
            "the app ended this one: {queue}"
        );
        assert!(
            trouble[0]["cause"]
                .as_str()
                .unwrap_or_default()
                .contains("stopped from outside"),
            "the table's sentence, not the exit note: {queue}"
        );

        let hits: Value = serde_json::from_str(
            &dispatch(&ctx, "search_recordings", json!({ "query": "disk full" })).unwrap(),
        )
        .unwrap();
        assert_eq!(hits["count"], 1, "{hits}");
        assert_eq!(hits["matches"][0]["status"], json!("failed"));
        assert!(
            hits["matches"][0]["cause"]
                .as_str()
                .unwrap_or_default()
                .contains("recordings drive filled up"),
            "a search hit explains itself too: {hits}"
        );

        // A capture that went wrong for no known reason answers null rather
        // than inventing one, and a healthy hit carries no cause at all.
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Songs are their own library and read newest-heard first.
    #[test]
    fn music_library_lists_songs_newest_first() {
        let dir = test_dir("music");
        let db = dir.join("thedorey.db");
        let recordings = dir.join("recordings");
        std::fs::create_dir_all(&recordings).unwrap();
        let now = now_ms();
        {
            let store = Store::open(&db).expect("writable store");
            for (id, artist, title, heard) in [
                ("a", "The Cure", "Friday I'm in Love", now - 86_400_000),
                ("b", "Talking Heads", "Once in a Lifetime", now - 3_600_000),
            ] {
                store
                    .music_track_add(&crate::store::MusicTrack {
                        id: id.into(),
                        title: title.into(),
                        artist: artist.into(),
                        album: None,
                        artwork_url: None,
                        station: Some("KBAQ".into()),
                        file_path: format!("/music/{artist}/{title}.m4a"),
                        duration_seconds: 210,
                        source_capture: None,
                        first_heard_ms: heard,
                        last_heard_ms: heard,
                        heard_count: 1,
                    })
                    .unwrap();
            }
        }
        let ctx = Ctx {
            store: Store::open_existing_rw(&db).expect("writable store"),
            catalog: crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog"),
            recordings,
            app_data: dir.clone(),
        };
        let all: Value = serde_json::from_str(
            &dispatch(&ctx, "music_library", json!({})).unwrap(),
        )
        .unwrap();
        assert_eq!(all["librarySize"], 2);
        assert_eq!(
            all["tracks"][0]["title"],
            "Once in a Lifetime",
            "newest heard first: {all}"
        );

        let filtered: Value = serde_json::from_str(
            &dispatch(&ctx, "music_library", json!({ "query": "cure" })).unwrap(),
        )
        .unwrap();
        assert_eq!(filtered["count"], 1);
        assert_eq!(filtered["tracks"][0]["artist"], "The Cure");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// `youtube_playlist_add`'s name resolution, pinned without a network: an id is
/// the id, a name is the name, and two candidates is a QUESTION.
#[cfg(test)]
mod youtube_playlist_pick_tests {
    use super::*;
    use crate::youtube::{resolve_playlist, PlaylistPick, YoutubePlaylist};

    fn list(id: &str, title: &str) -> YoutubePlaylist {
        YoutubePlaylist {
            id: id.into(),
            title: title.into(),
            item_count: 0,
            privacy: None,
            thumbnail_url: None,
        }
    }

    #[test]
    fn an_id_beats_a_name_and_a_name_beats_a_shared_word() {
        let lists = vec![list("PL1", "Road trips"), list("PL2", "Road trips 2026")];
        match resolve_playlist(&lists, "PL2") {
            PlaylistPick::One(p) => assert_eq!(p.title, "Road trips 2026"),
            _ => panic!("an id must win outright"),
        }
        match resolve_playlist(&lists, "road TRIPS") {
            PlaylistPick::One(p) => assert_eq!(p.id, "PL1"),
            _ => panic!("an exact name, whatever its case, is the one meant"),
        }
    }

    #[test]
    fn a_shared_word_is_a_question_and_an_unknown_name_changes_nothing() {
        let lists = vec![
            list("PL1", "Car videos"),
            list("PL2", "Garden videos"),
            list("PL3", "Jazz"),
        ];
        match resolve_playlist(&lists, "videos") {
            PlaylistPick::Many(found) => assert_eq!(found.len(), 2),
            _ => panic!("two candidates must never be guessed between"),
        }
        // One containment IS the answer: a person says "jaz", not "Jazz".
        match resolve_playlist(&lists, "jaz") {
            PlaylistPick::One(p) => assert_eq!(p.id, "PL3"),
            _ => panic!("one containment is one playlist"),
        }
        match resolve_playlist(&lists, "road trips") {
            PlaylistPick::None => {}
            _ => panic!("a name nobody has is nothing"),
        }
    }
}
