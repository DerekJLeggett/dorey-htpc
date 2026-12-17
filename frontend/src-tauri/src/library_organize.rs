//! Organizing the recordings library: one folder per show/season (or per genre), one
//! title per show, the removal of captures the app itself wrote off as failed,
//! and the repair of PARTIAL captures the app did not notice.
//!
//! Reached through the built-in MCP server's `organize_recordings` tool. Two
//! invariants shape everything here:
//!
//! * **One directory level.** `retention::scan_captures` sweeps the top level
//!   and its immediate subdirectories, so show/season folders remain age/size
//!   evicted while nested season folders would silently outlive the policy.
//! * **A capture still being written is never touched.** This runs in the MCP
//!   child process, which cannot see the app's live sessions, so a file
//!   modified in the last [`SETTLE_MS`] is skipped by both actions.
//!
//! Every move is a `rename` inside the recordings directory followed by an
//! index update, and the filesystem half is undone if the index update fails:
//! a half-moved library is worse than a messy one.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::iptv_catalog::Catalog;
use crate::store::{DvrSchedule, LibraryRecording, Store};

/// Youngest capture (by mtime) the organizer will move or delete.
pub const SETTLE_MS: i64 = 5 * 60_000;
/// How many library rows one call looks at (the whole library, in practice).
const MAX_ROWS: i64 = 5_000;
/// Entries listed per result before the answer says how many are left. Kept
/// small on purpose: the MCP host truncates a tool result at 12k chars, and a
/// truncated JSON object is unreadable, so the shape must fit by design.
const LIST_CAP: usize = 25;
/// Failure entries carry an error line, so fewer of them fit the budget.
const FAILED_CAP: usize = 12;
/// Repeated filesystem failures end a run instead of repeating one error.
const MAX_ERRORS: usize = 3;
/// A failed capture smaller than this never wrote real media: ffmpeg died at
/// header time, or the stream answered nothing. Bigger than this is content a
/// user may still want to watch, so the organizer keeps it. (The capture
/// recovery worker prices a delete the same way and re-exports this.)
pub const MIN_KEPT_BYTES: u64 = 1_048_576;
/// Most post-mortems one SURVEY writes. A diagnosis is a model turn, so a
/// library with a dozen dead feeds must not spend a dozen of them on the
/// press that only asked what happened; the rest are examined on later
/// surveys (and the recovery worker gets there within minutes anyway).
const MAX_DIAGNOSES_PER_REPORT: usize = 2;
/// How many library rows one pass looks for partial captures in. Rows come
/// newest first, and an airing older than this is past the point where
/// rebooking its next showing is useful, so scanning the whole archive would
/// pay a schedule lookup per row for answers nobody acts on.
const PARTIAL_SCAN_ROWS: usize = 400;
/// A capture and its airing must be at least this long to be judged at all:
/// a five-minute window that produced four minutes proves nothing.
pub const PARTIAL_MIN_WINDOW_MS: i64 = 120_000;
/// How much of the window a capture must hold to count as complete. The same
/// 20 % tolerance the startup recovery uses: the DVR's slack, a late tuner
/// lock and the container's own rounding must never make a normal capture
/// look truncated.
pub const PARTIAL_KEEP_PCT: i64 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Report,
    Consolidate,
    DeleteFailed,
    /// Partial recordings: a capture whose airing was not filled but whose row
    /// still claims it completed (the recorder exited 0 when a stream ended).
    Recover,
    /// Library rows whose capture is no longer on disk. A join consumes the
    /// parts it merged, so a repaired airing leaves the segments' rows behind
    /// pointing at files that no longer exist — they are tiles that cannot
    /// play, and nothing else clears them.
    PruneStale,
    /// Several captures of ONE airing that belong in one file: join them with
    /// a stream copy and delete the fragments the join has consumed.
    MergeSegments,
}

impl Action {
    pub fn parse(raw: &str) -> Result<Action, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "report" | "survey" => Ok(Action::Report),
            "consolidate" | "organize" | "folder" => Ok(Action::Consolidate),
            "delete_failed" | "delete-failed" | "prune_failed" => Ok(Action::DeleteFailed),
            "recover" | "recover_partial" | "recover-partial" | "repair" | "partials" => {
                Ok(Action::Recover)
            }
            "prune_stale" | "prune-stale" | "stale" | "missing" => Ok(Action::PruneStale),
            "merge_segments" | "merge-segments" | "merge" | "join" | "segments" => {
                Ok(Action::MergeSegments)
            }
            other => Err(format!(
                "unknown action '{other}' — use report, consolidate, delete_failed, recover, prune_stale or merge_segments"
            )),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Action::Report => "report",
            Action::Consolidate => "consolidate",
            Action::DeleteFailed => "delete_failed",
            Action::Recover => "recover",
            Action::PruneStale => "prune_stale",
            Action::MergeSegments => "merge_segments",
        }
    }
}

/// What the captures are grouped into: the show folder is the default, the
/// genre folder is the optional coarse layout. Known series seasons are
/// nested into flat season folders under either layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupBy {
    Show,
    Genre,
}

impl GroupBy {
    pub fn parse(raw: &str) -> Result<GroupBy, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "show" | "shows" => Ok(GroupBy::Show),
            "genre" | "genres" | "category" => Ok(GroupBy::Genre),
            other => Err(format!("unknown groupBy '{other}' — use show or genre")),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            GroupBy::Show => "show",
            GroupBy::Genre => "genre",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Request {
    pub action: Action,
    pub dry_run: bool,
    pub group_by: GroupBy,
    /// `radio` | `iptv` | `atsc` (prefix match, like `list_recordings`).
    pub kind: Option<String>,
    /// Only captures started at least this many days ago.
    pub older_than_days: Option<u32>,
    /// Most captures one call moves or deletes.
    pub limit: usize,
    /// `report` may write the post-mortem of a failed capture that has none.
    /// Off by default: the background survey (and a model caller) must not
    /// spend model turns nobody asked for.
    pub diagnose: bool,
    /// `delete_failed` may only remove captures that never wrote real media,
    /// keeping a `failed` row whose file still holds a playable partial. In
    /// `recover` the same flag keeps a partial capture's media while still
    /// marking, explaining and rebooking it (the library page's own press
    /// clears them, because a partial is what the user asked to be rid of).
    pub worthless_only: bool,
}

impl Default for Request {
    fn default() -> Self {
        Request {
            action: Action::Report,
            dry_run: true,
            group_by: GroupBy::Show,
            kind: None,
            older_than_days: None,
            limit: 500,
            diagnose: false,
            worthless_only: false,
        }
    }
}

/// Run one action and return the JSON the model reads.
pub fn run(
    store: &Store,
    recordings: &Path,
    catalog: &Catalog,
    req: &Request,
) -> Result<Value, String> {
    let rows = select_rows(store, req)?;
    let entries = entries(&rows, recordings);
    match req.action {
        Action::Report => {
            let mut value = report(store, catalog, &entries, req);
            // The merge candidates are part of the survey: "these airings are
            // spread over several files" is information a person can act on
            // (or ignore), and the same scan is what the apply uses.
            let candidates = merge_candidates(store, &entries);
            let groups: Vec<Value> = candidates
                .iter()
                .take(LIST_CAP)
                .map(merge_group_json)
                .collect();
            value["merges"] = json!(candidates.len());
            value["mergeGroups"] = json!(groups);
            Ok(value)
        }
        Action::Consolidate => Ok(consolidate(store, catalog, recordings, &entries, req)),
        Action::DeleteFailed => Ok(delete_failed(store, &entries, req)),
        Action::Recover => Ok(recover(store, &entries, req)),
        Action::PruneStale => Ok(prune_stale(store, &entries, req)),
        Action::MergeSegments => Ok(merge_segments(store, &entries, req)),
    }
}

/// Library rows in scope: kind prefix and capture age, newest first (the
/// order the store returns).
fn select_rows(store: &Store, req: &Request) -> Result<Vec<LibraryRecording>, String> {
    let mut rows = store.recordings_list(MAX_ROWS)?;
    let kind = req
        .kind
        .as_deref()
        .map(|k| k.trim().to_ascii_lowercase())
        .filter(|k| !k.is_empty());
    if let Some(kind) = kind {
        rows.retain(|row| row.kind.to_ascii_lowercase().starts_with(&kind));
    }
    if let Some(days) = req.older_than_days {
        let cutoff = crate::store::now_ms() - (days as i64) * 86_400_000;
        // A row whose date cannot be read is never "proven old enough" for a
        // destructive action.
        rows.retain(|row| {
            parse_iso_ms(&row.started_at)
                .map(|ms| ms <= cutoff)
                .unwrap_or(false)
        });
    }
    Ok(rows)
}

/// Resolve a row's media path. Rows are absolute in practice, but a relative
/// one is taken against the recordings directory (sidecars live beside it).
pub fn capture_path(root: &Path, file_path: &str) -> PathBuf {
    let path = Path::new(file_path);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    }
}

struct Entry<'a> {
    row: &'a LibraryRecording,
    path: PathBuf,
    /// Consolidated show title: what the folder and the library tile use.
    show: String,
    /// Season found in the recording's persisted SD metadata, if available.
    season: Option<u32>,
    exists: bool,
    /// False while the app may still be writing the file.
    settled: bool,
    /// Already inside a folder below the recordings directory.
    organized: bool,
}

fn entries<'a>(rows: &'a [LibraryRecording], root: &Path) -> Vec<Entry<'a>> {
    let now = crate::store::now_ms();
    rows.iter()
        .map(|row| {
            let path = capture_path(root, &row.file_path);
            let show = show_title(row, root, &path);
            let season = season_number(&path);
            let exists = path.is_file();
            let settled = if exists {
                modified_ms(&path)
                    .map(|modified| now - modified >= SETTLE_MS)
                    .unwrap_or(false)
            } else {
                false
            };
            let organized = path.parent().map(|parent| parent != root).unwrap_or(false);
            Entry {
                row,
                path,
                show,
                season,
                exists,
                settled,
                organized,
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Titles and folder names
// ---------------------------------------------------------------------------

/// The show a capture belongs to: its title with a trailing copy of its own
/// channel name removed.
///
/// The library groups by this string, so a capture the guide titled
/// "Bull ION Plus" (the show plus the network it aired on) and one titled
/// "Bull" are otherwise two tiles — two folders — for one show. Only the
/// capture's OWN channel is stripped, and only when something is left.
pub fn show_title(row: &LibraryRecording, root: &Path, path: &Path) -> String {
    let raw = row
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback_title(root, path));
    let channel = row.channel.as_deref().unwrap_or("");
    let pretty = pretty_title(&raw);
    let merged = strip_channel_suffix(&pretty, channel).unwrap_or(pretty);
    let title = pretty_title(&merged);
    if title.is_empty() {
        "Unknown".to_string()
    } else {
        title
    }
}

/// A display title, from a capture-pipeline title.
///
/// The pipelines write file-name-shaped titles — `Blue_Bloods__Blue_Bloods`
/// (channel `__` show), `Bull__` (a trailing separator the channel strip left
/// behind). Those underscores are an artifact of the folder name, never part
/// of a show's name: the library's own rows already render them as spaces, so
/// an organizer that kept them would (a) create `Blue_Bloods/` folders and
/// (b) fail to merge the same show recorded under both shapes.
fn pretty_title(raw: &str) -> String {
    let spaced = raw.replace('_', " ");
    let collapsed = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
    trim_separators(collapsed.trim()).trim().to_string()
}

fn season_number(media: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(format!("{}.sd.json", media.display())).ok()?;
    let meta: Value = serde_json::from_str(&raw).ok()?;
    let episode_title = meta.get("episodeTitle").and_then(Value::as_str);
    crate::sd_epg::episode_numbers_from_details(&meta, episode_title).0
}

fn show_season_folder(show: &str, season: Option<u32>) -> String {
    match season {
        Some(season) => folder_name(&format!("{show} - Season {season:02}")),
        None => folder_name(show),
    }
}

/// Name a capture whose row carries no title: the folder it already sits in,
/// else its file stem without the channel prefix and capture timestamp.
fn fallback_title(root: &Path, path: &Path) -> String {
    if let Some(parent) = path.parent() {
        if parent != root {
            if let Some(name) = parent.file_name() {
                let name = name.to_string_lossy().trim().to_string();
                if !name.is_empty() {
                    return name;
                }
            }
        }
    }
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    // `<CHANNEL>_<Show>_<20261023T120000Z>` is what the capture pipelines
    // write; the timestamp is not part of the show.
    let mut parts: Vec<&str> = stem.split('_').filter(|p| !p.is_empty()).collect();
    if parts
        .last()
        .map(|last| is_capture_stamp(last))
        .unwrap_or(false)
    {
        parts.pop();
    }
    if parts.len() > 1 {
        parts.remove(0);
    }
    let joined = parts.join(" ").trim().to_string();
    if joined.is_empty() {
        "Unknown".to_string()
    } else {
        joined
    }
}

fn is_capture_stamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 16
        && bytes.len() <= 17
        && bytes[0..8].iter().all(u8::is_ascii_digit)
        && bytes[8] == b'T'
}

/// `"Bull ION Plus"` + channel `"ION Plus"` -> `Some("Bull")`.
///
/// The station's own name is tried first, then the name without its trailing
/// qualifier ("ION Plus USA" → "ION Plus"): a provider suffix the guide title
/// never carried must not stop the merge.
pub fn strip_channel_suffix(title: &str, channel: &str) -> Option<String> {
    strip_exact_suffix(title, channel).or_else(|| {
        let base = channel_base(channel);
        (base != channel.trim())
            .then(|| strip_exact_suffix(title, &base))
            .flatten()
    })
}

fn strip_exact_suffix(title: &str, channel: &str) -> Option<String> {
    let channel_key = normalize_key(channel);
    let channel_chars = channel_key.chars().count();
    // "HD", "TV", "ION"-length brands are too ordinary to strip safely.
    if channel_chars < 4 {
        return None;
    }
    let title_key = normalize_key(title);
    if title_key.chars().count() <= channel_chars || !title_key.ends_with(&channel_key) {
        return None;
    }
    // Walk back over the ORIGINAL string, consuming the channel's characters
    // (ignoring spaces and punctuation) so the cut lands after "Bull " and not
    // in the middle of a word.
    let mut needed = channel_chars;
    let mut cut = None;
    for (idx, ch) in title.char_indices().rev() {
        if ch.is_alphanumeric() {
            needed -= 1;
            if needed == 0 {
                cut = Some(idx);
                break;
            }
        }
    }
    let head = trim_separators(title[..cut?].trim());
    if head.chars().filter(|c| c.is_alphanumeric()).count() < 2 {
        return None;
    }
    Some(head.to_string())
}

/// Provider/region/quality qualifiers a station name carries and a guide's
/// show title does not: `"ION Plus USA"`, `"PBS HD"`, `"BBC One East"`.
const CHANNEL_QUALIFIERS: [&str; 11] = [
    "usa", "us", "uk", "ca", "au", "hd", "uhd", "4k", "east", "west", "feed",
];

fn channel_base(channel: &str) -> String {
    let mut words: Vec<&str> = channel.split_whitespace().collect();
    while words.len() > 1
        && words
            .last()
            .map(|word| {
                CHANNEL_QUALIFIERS.contains(
                    &word
                        .trim_matches(|c: char| !c.is_alphanumeric())
                        .to_ascii_lowercase()
                        .as_str(),
                )
            })
            .unwrap_or(false)
    {
        words.pop();
    }
    words.join(" ")
}

fn trim_separators(value: &str) -> &str {
    value.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, ':' | '-' | '–' | '—' | '|' | '/' | '(' | ',' | '.' | '_')
    })
}

/// Lowercase alphanumerics only: guide titles, channel brands and capture
/// titles disagree about punctuation ("ION Plus", "IONPlus", "ION-Plus").
pub fn normalize_key(value: &str) -> String {
    value
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// A directory name the filesystem (and the retention sweeper) accepts.
pub fn folder_name(show: &str) -> String {
    let mut out = String::with_capacity(show.len());
    for ch in show.chars() {
        match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => out.push('-'),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    let trimmed = out.trim().trim_end_matches('.').trim();
    let name: String = trimmed.chars().take(120).collect();
    let name = name.trim().to_string();
    if name.is_empty() {
        return "Unknown".to_string();
    }
    avoid_work_dir_marker(&name)
}

/// `retention::scan_captures` treats any directory whose name contains
/// `-media-` as live-HLS scratch and never sweeps it, so a show folder must not
/// look like one ("Live-media-Cast" would freeze those captures for good).
fn avoid_work_dir_marker(name: &str) -> String {
    if !name.is_ascii() || !name.to_ascii_lowercase().contains("-media-") {
        return name.to_string();
    }
    let mut out = String::new();
    let mut rest = name;
    while let Some(at) = rest.to_ascii_lowercase().find("-media-") {
        out.push_str(&rest[..at]);
        out.push_str("-show-");
        rest = &rest[at + "-media-".len()..];
    }
    out.push_str(rest);
    out
}

/// The existing entry whose name matches case-insensitively, so a library
/// organized on Windows and read on Linux (or the reverse) does not end up
/// with both `Bull` and `BULL`.
fn existing_dir_ci(root: &Path, name: &str) -> Option<PathBuf> {
    let wanted = name.to_lowercase();
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let candidate = entry.file_name().to_string_lossy().into_owned();
        if candidate.to_lowercase() == wanted {
            return Some(entry.path());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Genres
// ---------------------------------------------------------------------------

struct GuideRow {
    title: String,
    station: String,
    start_ms: i64,
    end_ms: i64,
    category: String,
}

/// Tokens a guide category carries that describe FORMAT rather than subject.
///
/// Dropped wherever a category is read as genres, so nothing counts "Series"
/// as something the user watches — every series in a library files under one of
/// these. It also keeps a folder from being named after the format: "Movie,
/// Action" files under Action.
pub(crate) const STRUCTURAL_GENRES: [&str; 4] = ["series", "movie", "movies", "special"];

/// The genres inside one resolved category string.
///
/// A guide files a programme under a comma-joined list ("Crime drama, Mystery,
/// Thriller, Series") while an AIRING carries one category ("Drama"), so every
/// reader that matches or counts genres splits the list first. Shared from this
/// module because it owns the genre vocabulary: Auto-record's taste signal keys
/// each component, and the folder layout takes the first (see `primary_genre`).
pub(crate) fn genre_components(genre: &str) -> Vec<&str> {
    genre
        .split(|c: char| c == ',' || c == '&' || c == '/')
        .map(str::trim)
        .filter(|token| token.chars().any(|c| c.is_alphanumeric()))
        .filter(|token| !STRUCTURAL_GENRES.contains(&token.to_ascii_lowercase().as_str()))
        .collect()
}

/// The genre a capture is FILED under: the first real component of the
/// resolver's category.
///
/// The resolver answers with the guide's own list, which is right for MATCHING
/// (an airing says "Drama" and the library says "Crime drama, Mystery, …") but
/// wrong for a folder: two airings of one film come back as "Action, Movie" and
/// "Action, Thriller, Movie", and naming a folder after each put the same film
/// in two places (bench 2026-10-27). The guide leads every variant of a
/// programme with the same genre, so the first component is the stable name —
/// and it is what the folder, the stored column and the survey all call the
/// capture. Nothing but format words left → "Unsorted", the folder the library
/// already shows for a capture it cannot place.
pub(crate) fn primary_genre(genre: &str) -> &str {
    genre_components(genre).first().copied().unwrap_or("Unsorted")
}

/// Guide category per show, resolved once for the whole library.
///
/// The stored guide keeps roughly a day, so a capture from last week has no
/// row of its own; the category is therefore resolved per SHOW from any
/// episode the guide still covers. That keeps a series in one genre folder
/// instead of splitting it between "Drama" and "Unsorted" by capture date. No
/// guide row and no usable AI topic leaves the show `Unsorted` — an honest
/// answer, never a guess from the file name.
struct GenreIndex {
    by_show: HashMap<String, (String, &'static str)>,
}

/// The genres the stored guide itself uses, by normalized text, carrying the
/// guide's spelling.
///
/// A guide files a programme under a comma-joined list ("Crime drama,
/// Mystery, Thriller, Series"), so each component is a genre name in its own
/// right — that is the word an AI topic has to match to be usable as one.
fn guide_vocabulary(guide: &[GuideRow]) -> HashMap<String, String> {
    let mut vocab = HashMap::new();
    for row in guide {
        for part in row.category.split(|c: char| c == ',' || c == '&' || c == '/') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            vocab
                .entry(normalize_key(part))
                .or_insert_with(|| part.to_string());
        }
    }
    vocab
}

impl GenreIndex {
    fn build(store: &Store, catalog: &Catalog, entries: &[Entry]) -> GenreIndex {
        let mut per_show: HashMap<String, Vec<&Entry>> = HashMap::new();
        for entry in entries {
            per_show
                .entry(normalize_key(&entry.show))
                .or_default()
                .push(entry);
        }
        let guide = guide_rows(store, catalog);
        let vocabulary = guide_vocabulary(&guide);
        let mut by_show = HashMap::new();
        for (key, group) in per_show {
            // A genre already written on the row wins: the guide keeps about
            // a day, so the second pass over a library organized last week
            // would otherwise move everything into "Unsorted" — the very
            // churn storing it prevents.
            if let Some(genre) = group.iter().find_map(|entry| stored_genre(entry.row)) {
                by_show.insert(key, (genre, "stored"));
                continue;
            }
            let from_guide = group
                .iter()
                .find_map(|entry| guide_genre(&guide, &entry.show, entry.row));
            if let Some(genre) = from_guide {
                by_show.insert(key, (genre, "guide"));
                continue;
            }
            // The metadata pass never invents a genre, but its first topic is
            // the most durable signal a capture the guide no longer covers has
            // — USABLE ONLY WHERE THE GUIDE CALLS THAT WORD A GENRE. The live
            // library's AI topics are subjects: "Matthew Perry", "HIV",
            // "4.2L engine", "car maintenance", "meeting", "video
            // conclusion". Naming a folder after a person is a wrong answer
            // dressed as an organization, so a topic the guide has never used
            // as a category leaves the show `Unsorted` — which is what the
            // library shows for a show it cannot place.
            if let Some(topic) = group.iter().find_map(|entry| ai_topic(&entry.path)) {
                if let Some(known) = vocabulary.get(&normalize_key(&topic)) {
                    by_show.insert(key, (known.clone(), "ai"));
                }
            }
        }
        GenreIndex { by_show }
    }

    fn genre_for(&self, show: &str) -> (&str, &'static str) {
        match self.by_show.get(&normalize_key(show)) {
            Some((genre, source)) => (genre.as_str(), source),
            None => ("Unsorted", "none"),
        }
    }

    /// What the captures are FILED as — the folder name and the stored
    /// column. One folder per primary genre, not one per category-string
    /// variant (see `primary_genre`).
    fn folder_genre(&self, show: &str) -> &str {
        primary_genre(self.genre_for(show).0)
    }
}

/// Genre per capture, resolved with the organizer's own rules.
///
/// `recordings.genre` is only written when the library is consolidated BY
/// genre, so a show-grouped library — the default, and every library that has
/// never had a genre pass — carries NULL in that column. Reading the column
/// alone left Auto-record's genre signal empty against a real 200-capture
/// library while the same rows resolved fine in the survey (live probe,
/// 2026-10-27): thirteen genre counts in the report, zero in the taste signal.
/// This answers with what the genre folders WOULD say (stored genre, else the
/// show's guide category, else the capture's AI topic), keyed by `file_path`
/// and listing only rows that resolve to something. The source travels with
/// the genre (`stored` / `guide` / `ai`) because the caller decides what it is
/// willing to base a preference on — a folder may be named after one old
/// capture's AI tag, a thing the user "watches" may not.
pub fn genres_for_rows(
    store: &Store,
    catalog: &Catalog,
    root: &Path,
    rows: &[LibraryRecording],
) -> BTreeMap<String, (String, &'static str)> {
    let entries = entries(rows, root);
    let index = GenreIndex::build(store, catalog, &entries);
    let mut out = BTreeMap::new();
    for entry in &entries {
        let (genre, source) = index.genre_for(&entry.show);
        if source != "none" {
            out.insert(entry.row.file_path.clone(), (genre.to_string(), source));
        }
    }
    out
}

fn guide_rows(store: &Store, catalog: &Catalog) -> Vec<GuideRow> {
    let now = crate::store::now_ms();
    let rows = store
        .epg_programs_between(now - 3 * 86_400_000, now + 86_400_000, 50_000)
        .unwrap_or_default();
    let mut out = Vec::new();
    for row in rows {
        let Some(category) = row
            .category
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
        else {
            continue;
        };
        let station = catalog
            .station(&row.station_id)
            .map(|s| s.name)
            .unwrap_or_else(|| row.station_id.clone());
        out.push(GuideRow {
            title: normalize_key(&row.title),
            station: normalize_key(&station),
            start_ms: row.start_ms,
            end_ms: row.end_ms,
            category: category.to_string(),
        });
    }
    out
}

fn guide_genre(guide: &[GuideRow], show: &str, row: &LibraryRecording) -> Option<String> {
    if guide.is_empty() {
        return None;
    }
    let title = normalize_key(show);
    let station = row
        .channel
        .as_deref()
        .map(normalize_key)
        .unwrap_or_default();
    let started = parse_iso_ms(&row.started_at);
    let same_station =
        |candidate: &GuideRow| !station.is_empty() && station_matches(&station, &candidate.station);
    let covers = |candidate: &GuideRow| matches!(started, Some(at) if candidate.start_ms <= at && candidate.end_ms > at);

    let mut best: Option<(&GuideRow, u8)> = None;
    for candidate in guide {
        let score = if candidate.title == title {
            // Same show, ideally the same feed, ideally the airing recorded.
            4 + u8::from(same_station(candidate)) + u8::from(covers(candidate))
        } else if covers(candidate) && same_station(candidate) {
            // Fall back to whatever aired on that station at that moment.
            1
        } else {
            continue;
        };
        if best.map(|(_, current)| score > current).unwrap_or(true) {
            best = Some((candidate, score));
        }
    }
    best.map(|(candidate, _)| candidate.category.clone())
}

/// A genre already resolved and stored on the capture's row.
fn stored_genre(row: &LibraryRecording) -> Option<String> {
    row.genre
        .as_deref()
        .map(str::trim)
        .filter(|genre| !genre.is_empty() && !genre.eq_ignore_ascii_case("unsorted"))
        .map(str::to_string)
}

fn station_matches(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    let (shorter, longer) = if left.len() <= right.len() {
        (left, right)
    } else {
        (right, left)
    };
    shorter.chars().count() >= 4 && longer.contains(shorter)
}

/// First AI topic (else first tag) from `<capture>.ai.json`.
fn ai_topic(media: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(format!("{}.ai.json", media.display())).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    ["topics", "tags"].iter().find_map(|field| {
        value
            .get(field)
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(40).collect::<String>())
    })
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ShowSummary {
    show: String,
    genre: String,
    source: &'static str,
    captures: usize,
    failed: usize,
    organized: usize,
    bytes: i64,
}

/// Write a capture's post-mortem through the shared analysis path (same
/// evidence gathering, same one-analysis-at-a-time lock, same sidecar as the
/// library's own diagnosis and the recovery worker).
fn diagnose_capture(
    entry: &Entry,
    error: Option<&str>,
) -> Result<crate::failure_analysis::AutoDiagnosis, String> {
    let input = crate::ollama::DiagnoseInput {
        kind: Some("capture".to_string()),
        title: entry.row.title.clone(),
        channel: entry.row.channel.clone(),
        file_path: Some(entry.path.to_string_lossy().into_owned()),
        error: error.map(str::to_string),
        ..Default::default()
    };
    let model = crate::ollama::model_for("analysis");
    crate::failure_analysis::diagnose_and_store(input, Some(&model))
}

fn report(store: &Store, catalog: &Catalog, entries: &[Entry], req: &Request) -> Value {
    let genres = GenreIndex::build(store, catalog, entries);
    // Partial recordings are identified here too, read-only: the survey is
    // what a person reads before deciding to repair them, and a count nobody
    // shows is a repair nobody asks for.
    let partials = partial_candidates(store, entries, crate::store::now_ms());
    let partial_rows: Vec<Value> = partials
        .iter()
        .map(|partial| {
            let entry = partial.entry;
            let bytes = std::fs::metadata(&entry.path)
                .map(|meta| meta.len())
                .unwrap_or(0);
            json!({
                "file": file_name(&entry.path),
                "title": entry.row.title,
                "channel": entry.row.channel,
                "startedAt": entry.row.started_at,
                "mib": round1(bytes as f64 / 1_048_576.0),
                "note": partial.note,
            })
        })
        .collect();
    let partial_total = partial_rows.len();
    let mut groups: HashMap<String, ShowSummary> = HashMap::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut missing = 0usize;
    let mut stale_rows: Vec<Value> = Vec::new();
    // Captures whose own sidecar says an update cut their airing, and how many
    // parts were rejoined into one file across them.
    let mut resumed: Vec<Value> = Vec::new();
    let mut rejoined_parts = 0usize;
    let mut organized = 0usize;
    /// Failed captures the delete may remove (no file, or never past a header).
    let mut worthless = 0usize;
    /// Failed captures that still hold media a person could watch.
    let mut playable = 0usize;
    let mut undiagnosed = 0usize;
    let mut diagnosed = 0usize;
    let mut written = 0usize;
    let mut budget = if req.diagnose {
        MAX_DIAGNOSES_PER_REPORT
    } else {
        0
    };

    for entry in entries {
        if entry.organized {
            organized += 1;
        }
        if !entry.exists {
            missing += 1;
            // A join merges an airing's parts into the first file and deletes
            // the rest, so the segments' rows outlive their media: tiles that
            // cannot play, which only `prune_stale` clears.
            stale_rows.push(stale_json(entry));
        }
        // The capture's own sidecar is the one account of an update that lasts
        // as long as the media (`deploy-cuts.json` keeps twenty entries and the
        // bell's notice is dismissed), so the survey counts them: "which of my
        // captures did an update cut?" is a question about the library, and a
        // row that begins mid-programme looks ordinary everywhere else.
        if entry.exists {
            if let Some(mark) = crate::media::read_deploy_cut_mark(&entry.path) {
                if mark.parts > 1 {
                    rejoined_parts += mark.parts;
                }
                resumed.push(json!({
                    "file": file_name(&entry.path),
                    "title": entry.row.title,
                    "channel": entry.row.channel,
                    "startedAt": entry.row.started_at,
                    "deploy": {
                        "version": mark.version,
                        "atMs": mark.at_ms,
                        "parts": mark.parts,
                    },
                }));
            }
        }
        let is_failed = row_failed(entry.row);
        if is_failed {
            let bytes = if entry.exists {
                std::fs::metadata(&entry.path).map(|m| m.len()).unwrap_or(0)
            } else {
                0
            };
            let playable_media = entry.exists && bytes >= MIN_KEPT_BYTES;
            if playable_media {
                playable += 1;
            } else {
                worthless += 1;
            }
            // A survey is also where a failure gets EXPLAINED: a capture with
            // no stored post-mortem is diagnosed here (bounded — a diagnosis
            // is a model turn). A dead model costs the explanation, never the
            // survey.
            let mut record = crate::failure_analysis::load(&entry.path);
            let mut diagnosis_error: Option<String> = None;
            if record.is_none() && entry.exists && budget > 0 {
                budget -= 1;
                match diagnose_capture(entry, entry.row.error.as_deref()) {
                    Ok(stored) => {
                        record = Some(stored);
                        written += 1;
                    }
                    Err(error) => diagnosis_error = Some(error),
                }
            }
            if record.is_some() {
                diagnosed += 1;
            } else {
                undiagnosed += 1;
            }
            failed.push(json!({
                "file": file_name(&entry.path),
                "title": entry.row.title,
                "channel": entry.row.channel,
                "startedAt": entry.row.started_at,
                "error": entry.row.error,
                "mib": round1(bytes as f64 / 1_048_576.0),
                // Whether delete_failed may remove it: a row that still holds
                // real media is a partial a person may want to watch.
                "playable": playable_media,
                // Only the presence + a first cause line: a model-written
                // diagnosis can be hundreds of chars and this list must stay
                // inside the result budget. `report_capture_failure` carries
                // the full text, and the library row shows it.
                "diagnosisKind": record.as_ref().map(|d| d.kind.clone()),
                "likelyCause": record
                    .as_ref()
                    .and_then(|d| crate::capture_recovery::first_cause_line(&d.diagnosis)),
                "diagnosisError": diagnosis_error,
            }));
        }
        let (genre, source) = genres.genre_for(&entry.show);
        let summary = groups
            .entry(normalize_key(&entry.show))
            .or_insert_with(|| ShowSummary {
                show: entry.show.clone(),
                // The folder this show's captures belong in, not the guide's
                // full category list: the survey is read next to the folders.
                genre: primary_genre(genre).to_string(),
                source,
                ..Default::default()
            });
        summary.captures += 1;
        if is_failed {
            summary.failed += 1;
        }
        if entry.organized {
            summary.organized += 1;
        }
        if let Some(size) = entry.row.size_bytes {
            summary.bytes += size;
        }
    }

    let mut shows: Vec<ShowSummary> = groups.into_values().collect();
    shows.sort_by(|a, b| {
        b.captures
            .cmp(&a.captures)
            .then_with(|| a.show.cmp(&b.show))
    });
    let total_shows = shows.len();
    let groups_json: Vec<Value> = shows
        .iter()
        .map(|summary| {
            json!({
                "show": summary.show,
                "genre": summary.genre,
                "genreSource": summary.source,
                "folder": folder_name(&summary.show),
                "captures": summary.captures,
                "failed": summary.failed,
                "organized": summary.organized,
                "mib": round1(summary.bytes as f64 / 1_048_576.0),
            })
        })
        .collect();
    let failed_total = failed.len();

    let failure_note = if failed_total == 0 {
        String::new()
    } else {
        format!(
            " {failed_total} capture(s) failed: {worthless} never wrote media (delete_failed removes those) and {playable} hold a playable partial (kept)."
        )
    };
    let diagnosis_note = if failed_total == 0 || !req.diagnose {
        String::new()
    } else if undiagnosed == 0 {
        " Every failure has a stored diagnosis.".to_string()
    } else {
        format!(
            " {undiagnosed} failure(s) still have no diagnosis ({written} written now; at most {MAX_DIAGNOSES_PER_REPORT} per survey, so the next one continues)."
        )
    };
    let stale_total = stale_rows.len();
    let stale_note = if stale_total == 0 {
        String::new()
    } else {
        format!(
            " {stale_total} library row(s) point at a capture that is no longer on disk — `prune_stale` clears those rows (only the rows: there is no media left to delete)."
        )
    };
    let partial_note = if partial_total == 0 {
        String::new()
    } else {
        format!(
            " {partial_total} capture(s) look like PARTIAL recordings — the airing they were scheduled for was not filled, but their row still says completed. `recover` marks them failed, explains them, rebooks the next airing and clears the worthless ones."
        )
    };
    let resumed_total = resumed.len();
    let resumed_note = if resumed_total == 0 {
        String::new()
    } else if rejoined_parts == 0 {
        format!(
            " {resumed_total} capture(s) began when an update cut their airing — the app resumed those recordings at startup, which is why they start mid-programme."
        )
    } else {
        format!(
            " {resumed_total} capture(s) began when an update cut their airing, and {rejoined_parts} part(s) were rejoined into one file where the airing was continued after the restart."
        )
    };

    json!({
        "action": Action::Report.name(),
        "captures": entries.len(),
        "shows": total_shows,
        "failed": failed_total,
        "failedWorthless": worthless,
        "failedPlayable": playable,
        "diagnosed": diagnosed,
        "undiagnosed": undiagnosed,
        "missingFiles": missing,
        "organized": organized,
        "stale": stale_total,
        "staleCaptures": listed(stale_rows, stale_total),
        "partials": partial_total,
        "partialCaptures": listed(partial_rows, partial_total),
        // An interrupted airing is resumed at startup, so the row EXISTS and
        // looks like any other capture; only these two fields say an update cut
        // it, and `rejoinedParts` says the file covers more than its start.
        "resumedAfterUpdate": resumed_total,
        "resumedCaptures": listed(resumed, resumed_total),
        "rejoinedParts": rejoined_parts,
        "groups": listed(groups_json, total_shows),
        "failedCaptures": listed_max(failed, failed_total, FAILED_CAP),
        "note": if entries.is_empty() {
            "The library has no rows in scope. Captures appear once a recording has finished (or `recordings_reconcile` indexed it).".to_string()
        } else {
            format!(
                "`organized` counts captures already inside a folder. Consolidate moves the rest into one folder per show/season (or per genre); delete_failed removes only captures the watcher marked failed, and report_capture_failure files one as a defect.{failure_note}{diagnosis_note}{partial_note}{stale_note}{resumed_note}"
            )
        },
    })
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// Cap a list for the model: a couple of dozen rows read fine, hundreds do
/// not (and the host truncates the whole result at 12k chars).
/// One library row whose capture is gone, with the deploy that left it when
/// the capture carried its own mark (a part a join consumed does).
fn stale_json(entry: &Entry) -> Value {
    let mark = crate::media::read_deploy_cut_mark(&entry.path);
    let note = match &mark {
        Some(m) if m.version.is_empty() => {
            "the capture is gone — an update cut this airing".to_string()
        }
        Some(m) => format!("the capture is gone — {} cut this airing", m.version),
        None => "the capture is no longer on disk".to_string(),
    };
    json!({
        "file": file_name(&entry.path),
        "title": entry.row.title,
        "channel": entry.row.channel,
        "startedAt": entry.row.started_at,
        "status": entry.row.status,
        "deploy": mark.as_ref().map(|m| json!({
            "version": m.version,
            "atMs": m.at_ms,
            "parts": m.parts,
        })),
        "note": note,
    })
}

/// Whether a prune may run at all.
///
/// A drive that is not mounted makes EVERY row look stale, so a scope with no
/// capture on disk is evidence about the volume, never about the library.
fn prune_refusal(total: usize, on_disk: usize) -> Option<String> {
    if total > 0 && on_disk == 0 {
        Some(format!(
            "none of the {total} capture(s) in scope is on disk — the recordings folder is probably not mounted, so nothing was pruned"
        ))
    } else {
        None
    }
}

/// Clear library rows whose capture is gone from disk.
///
/// Only ROWS go: there is no media to delete, plus whatever sidecars were left
/// beside the missing file. A row that is still being written is skipped — the
/// watcher records its path before the muxer's first byte.
fn prune_stale(store: &Store, entries: &[Entry], req: &Request) -> Value {
    let on_disk = entries.iter().filter(|entry| entry.exists).count();
    if let Some(reason) = prune_refusal(entries.len(), on_disk) {
        return json!({
            "action": Action::PruneStale.name(),
            "dryRun": req.dry_run,
            "count": 0,
            "found": 0,
            "refused": reason,
            "note": reason,
        });
    }
    let mut rows: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut freed: i64 = 0;
    for entry in entries.iter().filter(|entry| !entry.exists) {
        if rows.len() >= req.limit.max(1) {
            break;
        }
        let live = entry
            .row
            .status
            .as_deref()
            .map(|status| {
                let status = status.to_ascii_lowercase();
                status == "recording" || status == "scheduled"
            })
            .unwrap_or(false);
        if live {
            skipped.push(json!({
                "file": file_name(&entry.path),
                "reason": "still being captured",
            }));
            continue;
        }
        // Read the mark BEFORE the delete: the sidecar goes with the row.
        let row = stale_json(entry);
        if req.dry_run {
            rows.push(row);
            continue;
        }
        match remove_capture(store, &entry.path, &entry.row.file_path) {
            Ok(bytes) => {
                freed += bytes;
                rows.push(row);
            }
            Err(error) => skipped.push(json!({
                "file": file_name(&entry.path),
                "reason": error,
            })),
        }
    }
    let count = rows.len();
    let note = match (req.dry_run, count) {
        (true, 0) => "No library row is missing its capture.".to_string(),
        (true, _) => format!(
            "Dry run: {count} library row(s) point at a capture that is no longer on disk (a joined airing leaves its parts' rows behind). Call again with dryRun:false to clear them — only the rows go, no media exists to delete."
        ),
        (false, 0) => "No library row was missing its capture.".to_string(),
        (false, _) => format!(
            "Cleared {count} library row(s) whose capture is no longer on disk ({:.1} MiB of leftover sidecars freed).",
            freed as f64 / 1_048_576.0
        ),
    };
    json!({
        "action": Action::PruneStale.name(),
        "dryRun": req.dry_run,
        "count": count,
        "freedMib": round1(freed as f64 / 1_048_576.0),
        "removed": listed(rows, count),
        "skipped": listed(skipped.clone(), skipped.len()),
        "note": note,
    })
}

fn listed(items: Vec<Value>, total: usize) -> Value {
    listed_max(items, total, LIST_CAP)
}

fn listed_max(mut items: Vec<Value>, total: usize, max: usize) -> Value {
    if items.len() <= max {
        return json!(items);
    }
    items.truncate(max);
    json!({
        "items": items,
        "shown": max,
        "total": total,
    })
}

// ---------------------------------------------------------------------------
// Consolidate
// ---------------------------------------------------------------------------

struct Move {
    /// The row's stored path (absolute or relative), for the index update.
    row_path: String,
    /// The recordings directory: never removed, however empty it gets.
    root: PathBuf,
    from: PathBuf,
    target_dir: PathBuf,
    to: PathBuf,
    folder: String,
    show: String,
}

fn consolidate(
    store: &Store,
    catalog: &Catalog,
    root: &Path,
    entries: &[Entry],
    req: &Request,
) -> Value {
    let genres = match req.group_by {
        GroupBy::Show => None,
        GroupBy::Genre => Some(GenreIndex::build(store, catalog, entries)),
    };
    let mut planned: Vec<Move> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();

    // Titles first, and independently of the moves: a library already in
    // per-show folders still shows "Bull" and "Bull ION Plus" as two groups
    // until the row titles are merged (the library groups by the row title).
    let mut retitled: Vec<Value> = Vec::new();
    for entry in entries.iter().take(req.limit.max(1)) {
        let Some(current) = entry.row.title.as_deref().map(str::trim) else {
            continue;
        };
        if current.is_empty() || current == entry.show {
            continue;
        }
        if !req.dry_run {
            if let Err(error) = store.recordings_set_title(&entry.row.file_path, &entry.show) {
                skipped.push(json!({
                    "file": file_name(&entry.path),
                    "reason": format!("could not merge the title: {error}"),
                }));
                continue;
            }
        }
        retitled.push(json!({
            "file": file_name(&entry.path),
            "from": current,
            "to": entry.show,
        }));
    }

    // Genres are stored BEFORE the moves: a move rewrites the row's path, and
    // the resolved genre is a property of the capture, not of its folder.
    let mut genred: Vec<Value> = Vec::new();
    if let Some(genres) = &genres {
        for entry in entries.iter().take(req.limit.max(1)) {
            let (resolved, source) = genres.genre_for(&entry.show);
            let genre = primary_genre(resolved);
            // The stored value is the FOLDER's word, so the column and the
            // layout agree (and the next pass reads back what it wrote).
            if source == "none" || genre == "Unsorted" || entry.row.genre.as_deref() == Some(genre)
            {
                continue;
            }
            if !req.dry_run {
                if let Err(error) = store.recordings_set_genre(&entry.row.file_path, genre) {
                    skipped.push(json!({
                        "file": file_name(&entry.path),
                        "reason": format!("could not store the genre: {error}"),
                    }));
                    continue;
                }
            }
            genred.push(json!({
                "file": file_name(&entry.path),
                "show": entry.show,
                "genre": genre,
                "source": source,
            }));
        }
    }

    for entry in entries {
        if planned.len() >= req.limit.max(1) {
            break;
        }
        if !entry.exists {
            skipped.push(skip_json(entry, "the media file is missing"));
            continue;
        }
        if !entry.settled {
            skipped.push(skip_json(
                entry,
                "written in the last five minutes — possibly still recording",
            ));
            continue;
        }
        // An internet-radio capture's indexed "file" is the live playlist
        // (`live.m3u8`), whose segments stay in the session directory. Moving
        // the playlist alone would leave a capture that cannot play, and two
        // sessions share the name. Leave it where the pipeline wrote it.
        if is_playlist(&entry.path) {
            skipped.push(skip_json(
                entry,
                "a live playlist is not a self-contained capture — its segments live beside it",
            ));
            continue;
        }
        let folder = match &genres {
            Some(genres) => folder_name(genres.folder_genre(&entry.show)),
            None => show_season_folder(&entry.show, entry.season),
        };
        let target_dir = existing_dir_ci(root, &folder).unwrap_or_else(|| root.join(&folder));
        let Some(name) = entry.path.file_name() else {
            skipped.push(skip_json(entry, "the file has no name"));
            continue;
        };
        let to = target_dir.join(name);
        if to == entry.path {
            skipped.push(skip_json(entry, "already organized"));
            continue;
        }
        if to.exists() {
            skipped.push(json!({
                "file": file_name(&entry.path),
                "reason": format!("{folder} already holds a capture with that name"),
            }));
            continue;
        }
        planned.push(Move {
            row_path: entry.row.file_path.clone(),
            root: root.to_path_buf(),
            from: entry.path.clone(),
            target_dir,
            to,
            folder,
            show: entry.show.clone(),
        });
    }

    let mut done: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    if !req.dry_run {
        for planned_move in &planned {
            match apply_move(store, planned_move) {
                Ok(()) => done.push(moved_json(planned_move)),
                Err(error) => {
                    errors.push(json!({
                        "file": file_name(&planned_move.from),
                        "error": error,
                    }));
                    if errors.len() >= MAX_ERRORS {
                        break;
                    }
                }
            }
        }
    }

    let performed = !req.dry_run;
    let total = if performed { done.len() } else { planned.len() };
    let merged = retitled.len();
    let note = if !performed {
        if total == 0 && merged == 0 {
            "Nothing to do: every capture in scope is already in its folder under one title."
                .to_string()
        } else {
            format!(
                "Dry run: nothing changed. Call again with dryRun:false to merge {merged} title(s) and move {total} capture(s) into their {} folders (known series seasons are separated).",
                req.group_by.name()
            )
        }
    } else if errors.is_empty() {
        format!(
            "Merged {merged} show title(s) and moved {total} capture(s) into {} folders. Series with a known season are separated into season folders; otherwise captures stay in the show folder.",
            req.group_by.name()
        )
    } else {
        format!(
            "Merged {merged} title(s) and moved {total} capture(s); {} could not be moved (see `errors`). Each failed move was rolled back.",
            errors.len()
        )
    };
    let moved: Vec<Value> = if performed {
        done
    } else {
        planned.iter().map(moved_json).collect()
    };
    let moved_total = moved.len();
    let retitled_total = merged;
    let genred_total = genred.len();

    json!({
        "action": Action::Consolidate.name(),
        "dryRun": req.dry_run,
        "groupBy": req.group_by.name(),
        "count": total,
        "retitledCount": merged,
        "genreCount": genred_total,
        "moved": listed(moved, moved_total),
        "retitled": listed(retitled, retitled_total),
        "genres": listed(genred, genred_total),
        "skipped": listed(skipped.clone(), skipped.len()),
        "errors": listed(errors.clone(), errors.len()),
        "note": note,
    })
}

fn skip_json(entry: &Entry<'_>, reason: &str) -> Value {
    json!({
        "file": file_name(&entry.path),
        "title": entry.row.title,
        "reason": reason,
    })
}

fn moved_json(mv: &Move) -> Value {
    json!({
        "file": file_name(&mv.from),
        "folder": mv.folder,
        "show": mv.show,
    })
}

fn apply_move(store: &Store, mv: &Move) -> Result<(), String> {
    std::fs::create_dir_all(&mv.target_dir)
        .map_err(|e| format!("create {}: {e}", mv.target_dir.display()))?;
    let sidecars = sidecars(&mv.from);
    std::fs::rename(&mv.from, &mv.to).map_err(|e| format!("move {}: {e}", mv.from.display()))?;

    let mut carried: Vec<(PathBuf, PathBuf)> = Vec::new();
    for sidecar in &sidecars {
        let Some(name) = sidecar.file_name() else {
            continue;
        };
        let to = mv.target_dir.join(name);
        match std::fs::rename(sidecar, &to) {
            Ok(()) => carried.push((sidecar.clone(), to)),
            Err(error) => {
                undo(&carried);
                let _ = std::fs::rename(&mv.to, &mv.from);
                return Err(format!("move {}: {error}", sidecar.display()));
            }
        }
    }

    let to_path = mv.to.to_string_lossy().into_owned();
    let size = std::fs::metadata(&mv.to)
        .map(|m| m.len() as i64)
        .unwrap_or_else(|_| mv.from.metadata().map(|m| m.len() as i64).unwrap_or(0));
    if let Err(error) = store.recordings_move(&mv.row_path, &to_path, size) {
        // The file already moved: put it (and its sidecars) back rather than
        // leave an index row pointing at a path that no longer exists.
        undo(&carried);
        let _ = std::fs::rename(&mv.to, &mv.from);
        return Err(error);
    }
    // The capture came out of an old show folder ("Bull ION Plus"): an empty
    // leftover would keep the library looking like two folders for one show.
    // `remove_dir` refuses a non-empty directory, so this is safe.
    if let Some(parent) = mv.from.parent() {
        let name = parent
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let keep =
            parent == mv.root || name.is_empty() || name == "radio" || name.contains("-media-");
        if !keep {
            let _ = std::fs::remove_dir(parent);
        }
    }
    Ok(())
}

/// Put carried sidecars back where they were.
fn undo(carried: &[(PathBuf, PathBuf)]) {
    for (from, to) in carried.iter().rev() {
        let _ = std::fs::rename(to, from);
    }
}

/// Delete one capture for good: the media file, every `<stem>.*` sidecar and
/// the library row. Shared by the organizer's `delete_failed` action and the
/// failure-recovery worker, so a dead capture leaves nothing behind either
/// way. Returns the bytes freed (0 when the file was already gone — the row is
/// still a ghost worth clearing).
pub fn remove_capture(store: &Store, media: &Path, row_path: &str) -> Result<i64, String> {
    let freed = match std::fs::metadata(media) {
        Ok(meta) => {
            std::fs::remove_file(media).map_err(|e| format!("delete {}: {e}", media.display()))?;
            meta.len() as i64
        }
        Err(_) => 0,
    };
    for sidecar in sidecars(media) {
        let _ = std::fs::remove_file(sidecar);
    }
    store.recordings_delete(row_path)?;
    Ok(freed)
}

/// `<stem>.*` files beside a capture: `<capture>.txt`, `.vtt`, `.err.log`,
/// `.ai.json`, `.ai.thumb.json`, `.diagnosis.json`, `.thumb.jpg`,
/// `.poster.jpg`, `.cc.vtt` — whatever this build has written next to it.
fn sidecars(media: &Path) -> Vec<PathBuf> {
    let Some(stem) = media.file_stem().map(|s| s.to_string_lossy().into_owned()) else {
        return Vec::new();
    };
    let Some(dir) = media.parent() else {
        return Vec::new();
    };
    let prefix = format!("{stem}.");
    let media_name = media
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == media_name || !name.starts_with(&prefix) {
            continue;
        }
        // symlink_metadata: a link beside a capture is not this capture's data.
        match std::fs::symlink_metadata(entry.path()) {
            Ok(meta) if meta.file_type().is_file() => out.push(entry.path()),
            _ => {}
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Failed captures
// ---------------------------------------------------------------------------

/// `.m3u8`/`.m3u` — an HLS playlist, not media (`is_playlist`).
fn is_playlist(path: &Path) -> bool {
    path.extension()
        .map(|ext| {
            let ext = ext.to_string_lossy().to_ascii_lowercase();
            ext == "m3u8" || ext == "m3u"
        })
        .unwrap_or(false)
}

fn row_failed(row: &LibraryRecording) -> bool {
    row.status
        .as_deref()
        .map(|status| status.eq_ignore_ascii_case("failed"))
        .unwrap_or(false)
}

fn delete_failed(store: &Store, entries: &[Entry], req: &Request) -> Value {
    let mut doomed: Vec<&Entry> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut kept_playable = 0usize;
    for entry in entries.iter().filter(|entry| row_failed(entry.row)) {
        if doomed.len() >= req.limit.max(1) {
            break;
        }
        if entry.exists && !entry.settled {
            skipped.push(skip_json(
                entry,
                "written in the last five minutes — possibly still recording",
            ));
            continue;
        }
        if req.worthless_only {
            let size = if entry.exists {
                std::fs::metadata(&entry.path).map(|m| m.len()).unwrap_or(0)
            } else {
                0
            };
            if size >= MIN_KEPT_BYTES {
                kept_playable += 1;
                skipped.push(skip_json(
                    entry,
                    "holds real media — a playable partial, so it stays in the library",
                ));
                continue;
            }
        }
        doomed.push(entry);
    }

    let mut removed: Vec<Value> = Vec::new();
    let mut freed: i64 = 0;
    for entry in &doomed {
        let size = if entry.exists {
            std::fs::metadata(&entry.path).map(|m| m.len() as i64).ok()
        } else {
            None
        };
        let mut failure = None;
        if !req.dry_run {
            match remove_capture(store, &entry.path, &entry.row.file_path) {
                Ok(bytes) => freed += bytes,
                Err(error) => failure = Some(error),
            }
        }
        removed.push(json!({
            "file": file_name(&entry.path),
            "title": entry.row.title,
            "channel": entry.row.channel,
            "startedAt": entry.row.started_at,
            "error": entry.row.error,
            "mib": size.map(|b| round1(b as f64 / 1_048_576.0)),
            "failed": failure,
        }));
    }

    let total = doomed.len();
    let note = if req.dry_run {
        if total == 0 {
            "No failed captures in scope.".to_string()
        } else {
            format!(
                "Dry run: {total} failed capture(s) would be deleted. Call again with dryRun:false to remove the files, their sidecars and the library rows."
            )
        }
    } else if total == 0 {
        "No failed captures in scope.".to_string()
    } else {
        format!(
            "Deleted {total} failed capture(s) and freed {:.1} MiB.",
            freed as f64 / 1_048_576.0
        )
    };
    let note = if kept_playable > 0 {
        format!(
            "{note} {kept_playable} failed capture(s) hold real media and were kept."
        )
    } else {
        note
    };
    let removed_total = removed.len();

    json!({
        "action": Action::DeleteFailed.name(),
        "dryRun": req.dry_run,
        "worthlessOnly": req.worthless_only,
        "count": total,
        "keptPlayable": kept_playable,
        "freedMib": round1(freed as f64 / 1_048_576.0),
        "removed": listed(removed, removed_total),
        "skipped": listed(skipped.clone(), skipped.len()),
        "note": note,
    })
}

// ---------------------------------------------------------------------------
// Partial recordings
// ---------------------------------------------------------------------------
//
// A capture can be short without anything calling it failed. The interesting
// case is an airing that stopped delivering: a network feed ends, the CDN
// closes the stream, a channel goes off air — and ffmpeg exits 0, so the
// watcher writes 'completed' for a file that holds a fraction of the window.
// Nothing in that looks like an error, so nothing on the app's failure paths
// ever sees it.
//
// The organizer can, from facts it already has: the schedule row says how long
// the airing was, and the row's indexed duration (or the file's own last
// write) says how much of it landed. A capture holding less than
// [`PARTIAL_KEEP_PCT`] of the window it was asked for is a partial — and it
// then gets the same treatment any other failed capture gets: the row is
// corrected, a post-mortem is written, the next airing is booked, and the
// capture itself is cleared.

/// The airing a capture was asked to record, from its own schedule row.
#[derive(Debug, Clone)]
pub struct Window {
    pub start_ms: i64,
    pub end_ms: i64,
    /// The schedule row's status ('completed', 'cancelled', 'recording', …).
    pub status: String,
}

/// Is this capture a partial of the airing it was scheduled for? `Some(note)`
/// is the sentence the library row then carries; `None` means "judge nothing"
/// or "this one filled its window".
///
/// Pure on purpose (no clock, no store), so the rules are testable and so the
/// survey and the repair can never disagree about what a partial is.
///
/// Only a window the RECORDER closed out as finished can prove a capture
/// stopped early. 'cancelled' is a person stopping it on purpose,
/// 'recording' may still be writing, and 'failed'/'missed' are already-known
/// failures the recovery worker owns — calling any of those a new partial
/// would either lie about a deliberate stop or fight the other worker.
///
/// `duration_secs` is the indexed length (None/0 when the library never
/// learned it, which is normal for a fragmented MP4 cut short); the file's own
/// last-write time is the fallback evidence, and it is the strong one — a
/// capture still being written is excluded upstream by the settle window, so a
/// file whose last byte landed ten minutes into a sixty-minute window is
/// proof.
pub fn partial_reason(
    window: &Window,
    duration_secs: Option<i64>,
    last_write_ms: Option<i64>,
    now_ms: i64,
) -> Option<String> {
    if !window.status.eq_ignore_ascii_case("completed") {
        return None;
    }
    let span = window.end_ms - window.start_ms;
    // An airing that has not finished yet cannot be short: the recorder is
    // still inside its window (and may be mid-continuation).
    if span < PARTIAL_MIN_WINDOW_MS || now_ms < window.end_ms {
        return None;
    }
    let floor = span * PARTIAL_KEEP_PCT / 100;
    let minutes = |ms: i64| (ms / 60_000).max(1);
    let span_min = minutes(span);
    if let Some(secs) = duration_secs.filter(|secs| *secs > 0) {
        let got = secs * 1000;
        if got >= floor {
            return None;
        }
        return Some(format!(
            "capture ended early — {} min of video for a {} min window (source drop or app exit)",
            minutes(got),
            span_min
        ));
    }
    let written = last_write_ms?;
    let got = (written - window.start_ms).max(0);
    if got >= floor {
        return None;
    }
    Some(format!(
        "capture ended early — it stopped writing {} min into a {} min window (source drop or app exit)",
        minutes(got),
        span_min
    ))
}

/// One capture that looks like a partial of its airing.
struct Partial<'e, 'a> {
    entry: &'e Entry<'a>,
    /// The airing that asked for it: the blueprint a rebooking is built from.
    window: DvrSchedule,
    note: String,
}

/// Every capture in scope that looks partial. Read-only — the survey and the
/// repair both start here, so the count a user is shown is the count acted on.
fn partial_candidates<'e, 'a>(
    store: &Store,
    entries: &'e [Entry<'a>],
    now: i64,
) -> Vec<Partial<'e, 'a>> {
    let mut out = Vec::new();
    // An airing with a part in flight is off limits: the DVR continues a dead
    // capture into a second file and joins the parts when the airing ends, and
    // the earlier part is `completed` while that happens (the recorder exited
    // 0). Judging it here would delete media that join is about to consume.
    //
    // The test is per AIRING, not per show: a channel running a programme
    // back-to-back for hours always has a capture being written, and a per-show
    // rule would mean its parts were never judged at all. A continuation starts
    // while ≥60 s of the airing is left, so it lands inside the window — that is
    // what makes it a sibling, while next hour's capture does not.
    let writing: Vec<(String, i64)> = entries
        .iter()
        .filter(|entry| entry.exists && !entry.settled)
        .map(|entry| {
            (
                normalize_key(&entry.show),
                parse_iso_ms(&entry.row.started_at).unwrap_or(0),
            )
        })
        .collect();
    for entry in entries.iter().take(PARTIAL_SCAN_ROWS) {
        let status = entry
            .row
            .status
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        // Failed and interrupted rows are already known to be short (their
        // post-mortem and recovery belong to the other worker); a row the app
        // is still filling is not judged; and a live playlist is not media.
        if status == "failed" || status == "interrupted" || status == "recording" {
            continue;
        }
        if !status.is_empty() && status != "completed" {
            continue;
        }
        if !entry.exists || !entry.settled || is_playlist(&entry.path) {
            continue;
        }
        let started = parse_iso_ms(&entry.row.started_at).unwrap_or(0);
        let Ok(Some(schedule)) = store.dvr_for_capture(
            &entry.row.file_path,
            entry.row.title.as_deref(),
            started,
        ) else {
            // No schedule row: an ad-hoc capture (a person recording a
            // channel for as long as they felt like it). There is no window
            // to be short of, so nothing is claimed.
            continue;
        };
        let window = Window {
            start_ms: schedule.start_time_ms,
            end_ms: schedule.end_time_ms,
            status: schedule.status.clone(),
        };
        let show_key = normalize_key(&entry.show);
        let contested = writing.iter().any(|(show, started)| {
            *show == show_key
                && *started >= window.start_ms - 60_000
                && *started < window.end_ms - 60_000
        });
        if contested {
            continue;
        }
        let last_write = modified_ms(&entry.path);
        if let Some(note) = partial_reason(&window, entry.row.duration_seconds, last_write, now) {
            // The app's own record of a CUT: an airing that was continued has
            // more than one part, which can only mean the recorder was stopped
            // mid-airing — a deploy, a restart, the stall reaper or the OOM
            // killer. Without this, a joined airing that still came out short
            // reads like a source drop, and nothing on the row says otherwise.
            let cuts = store
                .dvr_parts(&schedule.id)
                .map(|parts| parts.len())
                .unwrap_or(1)
                .saturating_sub(1);
            let note = if cuts > 0 {
                format!(
                    "{note} — the airing was cut and continued {cuts} time(s) mid-airing \
                     (a deploy or restart, a stall, or the OOM killer)"
                )
            } else {
                note
            };
            out.push(Partial {
                entry,
                window: schedule,
                note,
            });
        }
    }
    out
}

/// The partial captures in the library, as (row, note).
///
/// The entry point for callers that have only a store and a recordings root —
/// `capture_recovery`'s worker marks these failed before its own pass, so a box
/// nobody presses "Organize" on still notices them. Read-only: it only says
/// what it found, and the caller decides what to do about it.
pub fn detect_partials(
    store: &Store,
    recordings: &Path,
    now: i64,
) -> Vec<(LibraryRecording, String)> {
    let Ok(rows) = store.recordings_list(MAX_ROWS) else {
        return Vec::new();
    };
    let entries = entries(&rows, recordings);
    partial_candidates(store, &entries, now)
        .into_iter()
        .map(|partial| (partial.entry.row.clone(), partial.note))
        .collect()
}

/// Repair the partial recordings: mark failed → diagnose → reschedule → clear.
///
/// Same sequence, and the same order, as the failure-recovery worker's own
/// pass (`capture_recovery::handle`) — it is the same problem, just one the
/// app had no reason to suspect. Two differences, both deliberate:
///
/// * The capture is deleted unless the caller asked to keep the media
///   (`worthlessOnly`), because a partial is what the user asked to be rid of.
///   With the flag set, only a capture that never wrote real media goes and
///   the rest stay in the library carrying their new row text.
/// * No defect is filed here. Whether the app OWES a fix is
///   `capture_recovery`'s judgement; this pass only makes the library honest,
///   and the worker sees the row on its next pass (with the post-mortem
///   already written, so it costs no second model turn).
fn recover(store: &Store, entries: &[Entry], req: &Request) -> Value {
    let now = crate::store::now_ms();
    let candidates = partial_candidates(store, entries, now);
    let found = candidates.len();
    // A diagnosis is a model turn and a dry run must not spend one.
    let mut budget = if req.diagnose && !req.dry_run {
        MAX_DIAGNOSES_PER_REPORT
    } else {
        0
    };
    let (mut marked, mut diagnosed, mut deleted, mut kept, mut rescheduled) = (0, 0, 0, 0, 0);
    let mut already_scheduled = 0usize;
    let mut would_delete = 0usize;
    let mut freed: i64 = 0;
    let mut partials: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();

    for partial in candidates.iter().take(req.limit.max(1)) {
        let entry = partial.entry;
        let size = std::fs::metadata(&entry.path)
            .map(|meta| meta.len())
            .unwrap_or(0);

        // 1. Correct the row. Everything after this reads a row that finally
        //    says what happened, so the library is honest even if the rest of
        //    the pass fails.
        if !req.dry_run {
            match store.recordings_mark_status(
                &entry.row.file_path,
                "failed",
                Some(&partial.note),
            ) {
                Ok(()) => marked += 1,
                Err(error) => {
                    skipped.push(json!({
                        "file": file_name(&entry.path),
                        "reason": format!("could not mark it failed: {error}"),
                    }));
                    continue;
                }
            }
        } else {
            marked += 1;
        }

        // 2. Explain it, through the shared analysis path (same evidence, same
        //    one-analysis-at-a-time lock, same `.diagnosis.json` sidecar). The
        //    partial's own sentence is the question the model gets when the row
        //    carried no error text — otherwise it would be asked "why did this
        //    succeed?".
        let mut diagnosis = crate::failure_analysis::load(&entry.path);
        let mut diagnosis_error: Option<String> = None;
        if diagnosis.is_none() && budget > 0 {
            budget -= 1;
            let question = entry
                .row
                .error
                .as_deref()
                .unwrap_or(partial.note.as_str());
            match diagnose_capture(entry, Some(question)) {
                Ok(record) => {
                    diagnosis = Some(record);
                    diagnosed += 1;
                }
                Err(error) => diagnosis_error = Some(error),
            }
        }

        // 3. Book the next airing of the show, from the window that was
        //    missed. Before the delete, which removes the row it reads.
        // A dry run has no `created` key (nothing was minted), so being
        // bookable is what it counts; an APPLY only counts a row it really
        // created — "already on the schedule" means the airing is covered, and
        // claiming it as a new booking would overstate what the pass did.
        let scheduled = crate::capture_recovery::reschedule(store, entry.row, now, req.dry_run);
        if scheduled["scheduled"] == json!(true) {
            if req.dry_run || scheduled["created"] == json!(true) {
                rescheduled += 1;
            } else if scheduled["alreadyScheduled"] == json!(true) {
                already_scheduled += 1;
            }
        }

        // 4. Clear it — unless the caller asked to keep the media.
        let keep_media = req.worthless_only && size >= MIN_KEPT_BYTES;
        let capture = if keep_media {
            kept += 1;
            json!({
                "deleted": false,
                "kept": true,
                "mib": round1(size as f64 / 1_048_576.0),
                "reason": "kept because worthlessOnly was set — the row is corrected and the airing rebooked, the media stays",
            })
        } else if req.dry_run {
            would_delete += 1;
            json!({ "deleted": false, "wouldDelete": true, "bytes": size })
        } else {
            match remove_capture(store, &entry.path, &entry.row.file_path) {
                Ok(bytes) => {
                    deleted += 1;
                    freed += bytes;
                    json!({ "deleted": true, "bytes": bytes })
                }
                Err(error) => json!({ "deleted": false, "error": error }),
            }
        };

        partials.push(json!({
            "file": file_name(&entry.path),
            "title": entry.row.title,
            "channel": entry.row.channel,
            "startedAt": entry.row.started_at,
            "windowStartMs": partial.window.start_time_ms,
            "windowEndMs": partial.window.end_time_ms,
            "mib": round1(size as f64 / 1_048_576.0),
            "note": partial.note,
            "diagnosisKind": diagnosis.as_ref().map(|d| d.kind.clone()),
            "likelyCause": diagnosis
                .as_ref()
                .and_then(|d| crate::capture_recovery::first_cause_line(&d.diagnosis)),
            "diagnosisError": diagnosis_error,
            "capture": capture,
            "rescheduled": scheduled,
        }));
    }

    let total = partials.len();
    let deletable = if req.dry_run { would_delete } else { deleted };
    let note = if total == 0 {
        if req.dry_run {
            "No partial recording found: every capture inside the scanned window holds at least 80% of the airing it was scheduled for.".to_string()
        } else {
            "No partial recording needed repair.".to_string()
        }
    } else if req.dry_run {
        format!(
            "Dry run: {total} partial recording(s) — each would be marked failed and explained, {deletable} deleted and {rescheduled} rebooked at the next airing. Call again with dryRun:false to apply it."
        )
    } else {
        let explained = if diagnosed == 0 {
            String::new()
        } else {
            format!(", {diagnosed} explained")
        };
        // A deleted capture takes its sidecar with it, so a post-mortem is
        // only worth promising for one that stays in the library — and only
        // the recovery worker will ask for it (this pass explains at most a
        // couple, and only when the caller allowed a model turn).
        let later = if kept > 0 && total > diagnosed {
            format!(
                " The {} kept capture(s) without a post-mortem are explained by the recovery worker's own pass.",
                kept.min(total - diagnosed)
            )
        } else {
            String::new()
        };
        let covered = if already_scheduled > 0 {
            format!(" ({already_scheduled} more had a next airing already on the schedule)")
        } else {
            String::new()
        };
        format!(
            "Repaired {total} partial recording(s): {marked} marked failed{explained}, {deletable} deleted ({:.1} MiB), {rescheduled} rebooked{covered}.{later}",
            freed as f64 / 1_048_576.0
        )
    };
    let note = if req.dry_run || kept == 0 {
        note
    } else {
        format!("{note} {kept} kept their media (worthlessOnly).")
    };

    json!({
        "action": Action::Recover.name(),
        "dryRun": req.dry_run,
        "worthlessOnly": req.worthless_only,
        "count": total,
        "found": found,
        "markedFailed": marked,
        "diagnosed": diagnosed,
        "deleted": deletable,
        "keptPlayable": kept,
        "rescheduled": rescheduled,
        // The airing is covered by a row that already existed: not a new
        // booking, and saying otherwise would inflate the pass's own report.
        "alreadyScheduled": already_scheduled,
        "freedMib": round1(freed as f64 / 1_048_576.0),
        // The same key the survey uses, so one shape describes a partial
        // whether it was found or repaired (`partials` is the COUNT there).
        "partialCaptures": listed(partials, total),
        "skipped": listed(skipped.clone(), skipped.len()),
        "note": note,
    })
}

// ---------------------------------------------------------------------------
// Merging the segments of one airing
// ---------------------------------------------------------------------------
//
// A capture can end up as several files even though the recorder finished the
// airing: every restart writes a NEW segment (a deploy, a stall the reaper
// kills, the OOM killer), and the join that should consume them only runs for
// the airing the DVR engine still owns. An airing finalized by a build that
// died mid-window leaves its parts as separate library tiles, each one short,
// and the film is spread over three of them.
//
// The facts needed to repair that are already on disk: a segment's start is its
// file name's stamp (`<Show__Channel>_<epochMs>.mp4`), its length is the row's
// indexed duration (else ffprobe), and the join is `-c copy`. Two rules keep it
// conservative:
//
//  * a segment joins a run only if it starts within `MERGE_GAP_MS` of the
//    previous one's END — the parts of an airing are contiguous, while the same
//    show next week is hours away;
//  * the run must be nearly WHOLE: its holes must total less than
//    `MERGE_MAX_GAP_PCT` of its span. Three fragments of a 60-minute film with
//    40 minutes missing are not "a recording made of parts", they are three
//    fragments, and joining them would present one file that still cannot be
//    watched while deleting the pieces somebody could have watched.

/// How late a segment may start after the previous one ended and still be the
/// same airing.
const MERGE_GAP_MS: i64 = 10 * 60_000;
/// The most files one airing can be spread over: the capture itself plus
/// `DVR_RESUME_MAX_PARTS` (2) continuations. A longer run is not one airing,
/// whatever the files are called.
pub const MERGE_MAX_PARTS: usize = 3;
/// A run shorter than this is a fragment, not a recording.
pub const MERGE_MIN_SPAN_MS: i64 = 3 * 60_000;
/// Holes inside a run must total less than this share of its span.
pub const MERGE_MAX_GAP_PCT: i64 = 10;

/// One capture's place on the airing's timeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    pub start_ms: i64,
    pub duration_ms: i64,
}

impl Segment {
    fn end_ms(&self) -> i64 {
        self.start_ms + self.duration_ms
    }
}

/// What joining a run would produce. Pure, so the rules are tested with no
/// library, model or ffmpeg.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MergePlan {
    pub parts: usize,
    /// First start → last end: the airing this run covers.
    pub span_ms: i64,
    /// Time actually present in the parts (the span minus its holes).
    pub covered_ms: i64,
}

impl MergePlan {
    pub fn coverage_pct(&self) -> i64 {
        if self.span_ms <= 0 {
            0
        } else {
            self.covered_ms * 100 / self.span_ms
        }
    }
}

/// The plan for one run, or `None` when the parts are not worth joining.
///
/// Overlap is not a hole: the join trims it (a stalled feed's part and its
/// continuation can both cover the same minute), so coverage is the UNION of
/// the parts, and two identical recordings of one airing join to one file
/// rather than being refused for having no gaps.
pub fn merge_plan(segments: &[Segment]) -> Option<MergePlan> {
    let mut sorted: Vec<Segment> = segments
        .iter()
        .filter(|segment| segment.duration_ms > 0)
        .cloned()
        .collect();
    if sorted.len() < 2 {
        return None;
    }
    sorted.sort_by_key(|segment| segment.start_ms);
    let span = sorted.last()?.end_ms() - sorted.first()?.start_ms;
    if span < MERGE_MIN_SPAN_MS {
        return None;
    }
    let mut covered = 0i64;
    let mut reach = i64::MIN;
    for segment in &sorted {
        let from = segment.start_ms.max(reach);
        if segment.end_ms() > from {
            covered += segment.end_ms() - from;
        }
        reach = reach.max(segment.end_ms());
    }
    if (span - covered) * 100 > span * MERGE_MAX_GAP_PCT {
        return None;
    }
    Some(MergePlan {
        parts: sorted.len(),
        span_ms: span,
        covered_ms: covered,
    })
}

/// One airing's worth of captures, ready to join.
struct MergeCandidate<'e, 'a> {
    entries: Vec<&'e Entry<'a>>,
    plan: MergePlan,
}

impl MergeCandidate<'_, '_> {
    fn label(&self) -> String {
        self.entries
            .first()
            .map(|entry| entry.show.clone())
            .unwrap_or_default()
    }
}

fn merge_group_json(candidate: &MergeCandidate) -> Value {
    json!({
        "show": candidate.label(),
        "parts": candidate.plan.parts,
        "files": candidate
            .entries
            .iter()
            .map(|entry| file_name(&entry.path))
            .collect::<Vec<_>>(),
        "spanMinutes": candidate.plan.span_ms / 60_000,
        "coveredMinutes": candidate.plan.covered_ms / 60_000,
        "coveragePct": candidate.plan.coverage_pct(),
    })
}

/// A capture's start from its own file name, which is the recorder's stamp.
fn capture_start_ms(path: &Path) -> Option<i64> {
    path.file_stem()?
        .to_string_lossy()
        .rsplit_once('_')?
        .1
        .parse::<i64>()
        .ok()
        .filter(|ms| *ms > 1_000_000_000_000)
}

fn mergeable_row(row_status: Option<&str>) -> bool {
    let status = row_status.unwrap_or("").trim().to_ascii_lowercase();
    // A capture still being written is not a segment yet, and an airing the
    // engine never started has no media to join.
    !matches!(status.as_str(), "recording" | "scheduled" | "missed")
}

/// Every run of captures that could be joined, newest airing first.
///
/// The grouping key is the DVR row that wrote the capture, NEVER the file
/// name. A channel that airs a show back-to-back produces contiguous captures
/// of one `<Show__Channel>` family, and proximity in time cannot tell the
/// marathon's next episode from the continuation of the last one: bench
/// 2026-11-14 on media-box's library, the family rule offered an 8-part, 8-hour
/// "airing" of The Librarians and a 2-part Hudson & Rex — every one of them a
/// complete episode, which joining would have spliced into one unwatchable
/// file and deleted six good recordings to do it. A schedule row's `parts` is
/// the recorder's own statement that these files are one airing, so a capture
/// no row names is never joined: being named alike is not evidence.
fn merge_candidates<'e, 'a>(store: &Store, entries: &'e [Entry<'a>]) -> Vec<MergeCandidate<'e, 'a>> {
    let owners = store.dvr_capture_owners().unwrap_or_default();
    // An airing the engine is capturing owns its own join: its parts are still
    // being written, and `finish_airing_parts` joins them when the window
    // closes. The library row of a capture in flight cannot say so (it reads
    // `completed` while the DVR is writing it), so the schedule row decides.
    let in_flight: std::collections::HashSet<String> = store
        .dvr_airings_in_flight()
        .unwrap_or_default()
        .into_iter()
        .collect();
    let mut airings: HashMap<String, Vec<(Segment, &'e Entry<'a>)>> = HashMap::new();
    for entry in entries.iter().take(PARTIAL_SCAN_ROWS) {
        if !entry.exists || !entry.settled || is_playlist(&entry.path) {
            continue;
        }
        if !mergeable_row(entry.row.status.as_deref()) {
            continue;
        }
        let Some(owner) = entry
            .path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .and_then(|name| owners.get(&name).cloned())
        else {
            continue;
        };
        if in_flight.contains(&owner) {
            continue;
        }
        let Some(start_ms) = capture_start_ms(&entry.path) else {
            continue;
        };
        let duration_ms = crate::media::segment_duration_secs(entry.row.duration_seconds, &entry.path)
            * 1000;
        if duration_ms <= 0 {
            continue;
        }
        airings
            .entry(owner)
            .or_default()
            .push((Segment { start_ms, duration_ms }, entry));
    }
    let mut out = Vec::new();
    for (_, mut items) in airings {
        items.sort_by_key(|(segment, _)| segment.start_ms);
        let mut runs: Vec<Vec<(Segment, &'e Entry<'a>)>> = Vec::new();
        for item in items {
            match runs.last_mut() {
                Some(run)
                    if run.len() < MERGE_MAX_PARTS
                        && item.0.start_ms
                            <= run.last().map(|(s, _)| s.end_ms()).unwrap_or(0) + MERGE_GAP_MS =>
                {
                    run.push(item)
                }
                _ => runs.push(vec![item]),
            }
        }
        for run in runs {
            if run.len() < 2 {
                continue;
            }
            let segments: Vec<Segment> = run.iter().map(|(segment, _)| segment.clone()).collect();
            if let Some(plan) = merge_plan(&segments) {
                out.push(MergeCandidate {
                    entries: run.into_iter().map(|(_, entry)| entry).collect(),
                    plan,
                });
            }
        }
    }
    out.sort_by(|left, right| right.plan.span_ms.cmp(&left.plan.span_ms));
    out
}

/// Join the segments of each candidate airing into its FIRST file and delete
/// the fragments the join consumed.
///
/// Order matters: the join writes `<first>.joined.mp4` and renames it over the
/// first part, so until it succeeds the first part is still a playable
/// recording. Only then are the extra parts removed (media, sidecars and rows),
/// and a part the join skipped as wholly covered is removed with them — it adds
/// nothing to the file that now exists.
fn merge_segments(store: &Store, entries: &[Entry], req: &Request) -> Value {
    let candidates = merge_candidates(store, entries);
    let groups = candidates.len();
    let mut merged = 0usize;
    let mut joined_parts = 0usize;
    let mut deleted = 0usize;
    let mut freed: i64 = 0;
    let mut done: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    if !req.dry_run {
        for candidate in candidates.iter().take(req.limit.max(1)) {
            let paths: Vec<PathBuf> = candidate.entries.iter().map(|e| e.path.clone()).collect();
            match crate::media::join_segment_parts(&paths) {
                Ok(size) => {
                    let first = candidate.entries[0];
                    // The joined file replaces the first part, so the row has
                    // to stop claiming the length of the first fragment.
                    let duration = crate::media::segment_duration_secs(None, &first.path);
                    let container = first
                        .path
                        .extension()
                        .map(|ext| ext.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    if let Err(error) = store.recordings_upsert(
                        &first.row.file_path,
                        &first.row.kind,
                        first.row.title.as_deref(),
                        first.row.channel.as_deref(),
                        &first.row.started_at,
                        duration,
                        size as i64,
                        &container,
                    ) {
                        eprintln!("[organize] merged {} but could not re-index it: {error}", first.row.file_path);
                    }
                    for extra in &candidate.entries[1..] {
                        let bytes = std::fs::metadata(&extra.path)
                            .map(|meta| meta.len() as i64)
                            .unwrap_or(0);
                        match remove_capture(store, &extra.path, &extra.row.file_path) {
                            Ok(_) => {
                                deleted += 1;
                                freed += bytes;
                            }
                            Err(error) => skipped.push(json!({
                                "file": file_name(&extra.path),
                                "reason": format!("merged, but the fragment could not be removed: {error}"),
                            })),
                        }
                    }
                    eprintln!(
                        "[organize] joined {} parts of \u{201c}{}\u{201d} into one {}s recording",
                        candidate.entries.len(),
                        first.show,
                        duration
                    );
                    joined_parts += candidate.entries.len();
                    merged += 1;
                    let mut entry = merge_group_json(candidate);
                    entry["file"] = json!(file_name(&first.path));
                    entry["minutes"] = json!(duration / 60);
                    entry["freedMb"] = json!(freed / 1_048_576);
                    done.push(entry);
                }
                Err(error) => skipped.push(json!({
                    "file": file_name(&paths[0]),
                    "reason": format!("could not join {} parts: {error}", paths.len()),
                })),
            }
        }
    }
    json!({
        "action": "merge_segments",
        "dryRun": req.dry_run,
        "groups": groups,
        "merged": merged,
        "parts": joined_parts,
        "fragmentsDeleted": deleted,
        "freedMb": freed / 1_048_576,
        "candidates": candidates.iter().take(LIST_CAP).map(merge_group_json).collect::<Vec<_>>(),
        "mergedGroups": done,
        "skipped": listed(skipped, 0),
    })
}

// ---------------------------------------------------------------------------
// The background pass
// ---------------------------------------------------------------------------

/// `THEDOREY_LIBRARY_ORGANIZE=0` stops the background worker.
pub const WORKER_ENV_OFF: &str = "THEDOREY_LIBRARY_ORGANIZE";

/// Whether the automatic pass may MOVE anything. Off by default: rearranging a
/// library nobody asked to have rearranged is a surprise, while a report that
/// says what it would do is information. Kept in the store (not a file) so a
/// LAN client and the desktop read the same answer.
pub const AUTO_PREF: &str = "library_organize_auto";

/// Where the last pass's report is kept for the UI to read.
const STATUS_FILE: &str = "last-report.json";
/// How often the pass runs, and the delay after launch (the startup pass owns
/// the disk for a while).
const WORKER_TICK_SECS: u64 = 6 * 3600;
const WORKER_FIRST_PASS_SECS: u64 = 300;

fn status_path(app_data: &Path) -> PathBuf {
    app_data.join("library-organize").join(STATUS_FILE)
}

/// The last survey/applied pair, as the panel reads it (None before the first
/// pass ever ran).
pub fn load_status(app_data: &Path) -> Option<Value> {
    std::fs::read_to_string(status_path(app_data))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
}

fn save_status(app_data: &Path, status: &Value) -> Result<(), String> {
    let path = status_path(app_data);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    let body = serde_json::to_vec_pretty(status).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.part");
    std::fs::write(&temp, body).map_err(|e| format!("write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("write {}: {e}", path.display()))
}

/// Is the automatic pass allowed to consolidate?
pub fn auto_enabled(store: &Store) -> bool {
    matches!(
        store.pref_get(AUTO_PREF).ok().flatten().map(|v| {
            let v = v.trim().to_ascii_lowercase();
            v == "1" || v == "on" || v == "true" || v == "consolidate"
        }),
        Some(true)
    )
}

/// One background pass: ALWAYS survey (read-only), consolidate only when the
/// user opted in. Returns the status document it stored.
pub fn auto_pass(
    store: &Store,
    recordings: &Path,
    catalog: &Catalog,
    app_data: &Path,
) -> Result<Value, String> {
    let enabled = auto_enabled(store);
    let mut survey = run(
        store,
        recordings,
        catalog,
        &Request {
            action: Action::Report,
            // A background survey is where a failure should get explained:
            // nobody is waiting on it, and the library page can then read the
            // causes from the stored report instead of spending model turns
            // on the press that asked "what happened?". Bounded like any
            // other survey (a couple per pass), so a library of dead feeds
            // drains over a few passes rather than pinning the model.
            diagnose: true,
            ..Default::default()
        },
    )?;
    // A row whose capture a join consumed can never play, and nothing else ever
    // clears it — so the pass that runs on its own schedule does. Only ROWS go
    // (there is no media left to delete), and `prune_refusal` keeps an unmounted
    // folder from reading as a library of dead captures. Deliberately not gated
    // on the consolidate opt-in: that pref is about rearranging files, while this
    // repairs a pointer nobody can use.
    let pruned = if survey.get("stale").and_then(Value::as_u64).unwrap_or(0) == 0 {
        None
    } else {
        Some(run(
            store,
            recordings,
            catalog,
            &Request {
                action: Action::PruneStale,
                dry_run: false,
                ..Default::default()
            },
        )?)
    };
    // The survey was written before the prune, so the rows it has just cleared
    // must not stay in the stored report — the panel would list captures that
    // are already gone from the index.
    if let Some(result) = &pruned {
        let gone: std::collections::HashSet<&str> = result
            .get("removed")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| row.get("file").and_then(Value::as_str))
                    .collect()
            })
            .unwrap_or_default();
        if !gone.is_empty() {
            if let Some(list) = survey.get_mut("staleCaptures").and_then(Value::as_array_mut) {
                list.retain(|row| {
                    !gone.contains(row.get("file").and_then(Value::as_str).unwrap_or(""))
                });
            }
            let left = survey
                .get("staleCaptures")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            survey["stale"] = json!(left);
        }
    }
    // Segments of one airing are joined BEFORE the consolidation, so the file
    // that moves into its show folder is the whole recording rather than one
    // of three fragments. The opt-in is the same one that grants the moves:
    // joining deletes the fragments it consumed, and a box nobody asked to be
    // tidied up should not lose a file without a press.
    let merged = if enabled {
        Some(run(
            store,
            recordings,
            catalog,
            &Request {
                action: Action::MergeSegments,
                dry_run: false,
                // Each join is an ffmpeg stream copy over a whole airing; a
                // library that accumulated twenty of them drains over a few
                // passes instead of pinning the disk for an hour.
                limit: 6,
                ..Default::default()
            },
        )?)
    } else {
        None
    };
    let applied = if enabled {
        Some(run(
            store,
            recordings,
            catalog,
            &Request {
                action: Action::Consolidate,
                dry_run: false,
                ..Default::default()
            },
        )?)
    } else {
        None
    };
    let status = json!({
        "generatedMs": crate::store::now_ms(),
        "enabled": enabled,
        "report": survey,
        "pruned": pruned,
        "merged": merged,
        "applied": applied,
    });
    save_status(app_data, &status)?;
    Ok(status)
}

/// Survey the library in the background — and consolidate it, but only when
/// the user has opted in. A first pass five minutes after launch, then every
/// six hours; `library://organize` tells an open page a pass that actually
/// moved something has landed.
pub fn spawn_worker(
    store: Arc<Store>,
    recordings: PathBuf,
    app_data: PathBuf,
    app: crate::AppHandle,
) {
    if std::env::var(WORKER_ENV_OFF)
        .map(|value| value.trim() == "0")
        .unwrap_or(false)
    {
        return;
    }
    std::thread::Builder::new()
        .name("library-organize".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(WORKER_FIRST_PASS_SECS));
            loop {
                match crate::iptv_catalog::catalog(&app)
                    .and_then(|catalog| auto_pass(&store, &recordings, &catalog, &app_data))
                {
                    Ok(status) => {
                        let moved = status
                            .get("applied")
                            .and_then(|applied| applied.get("count"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let cleared = status
                            .get("pruned")
                            .and_then(|pruned| pruned.get("count"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let joined = status
                            .get("merged")
                            .and_then(|merged| merged.get("merged"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        if cleared > 0 {
                            eprintln!("[organize] cleared {cleared} row(s) whose capture is gone");
                        }
                        if joined > 0 {
                            let parts = status
                                .get("merged")
                                .and_then(|merged| merged.get("parts"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            eprintln!(
                                "[organize] joined {parts} segment(s) into {joined} recording(s)"
                            );
                        }
                        if moved > 0 || cleared > 0 || joined > 0 {
                            use tauri::Emitter;
                            if let Err(e) = app.emit("library://organize", status) {
                                eprintln!("[organize] emit failed: {e}");
                            }
                        }
                    }
                    Err(error) => eprintln!("[organize] {error}"),
                }
                std::thread::sleep(std::time::Duration::from_secs(WORKER_TICK_SECS));
            }
        })
        .ok();
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

fn modified_ms(path: &Path) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// `YYYY-MM-DDTHH:MM:SS…` (the shape every capture row is written with) to
/// milliseconds since the epoch. Offsets are ignored: these values are UTC.
pub fn parse_iso_ms(value: &str) -> Option<i64> {
    if value.len() < 19 {
        return None;
    }
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let slice = value.get(range)?;
        if !slice.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        slice.parse::<i64>().ok()
    };
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let days = days_from_civil(year, month as u32, day as u32);
    Some((days * 86_400 + hour * 3600 + minute * 60 + second) * 1000)
}

/// Howard Hinnant's civil-days algorithm; the parenthesised era division is
/// load-bearing (Rust would otherwise divide only the `else` branch).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = (if year >= 0 { year } else { year - 399 }) / 400;
    let year_of_era = year - era * 400;
    let shifted = (month as i64 + 9) % 12;
    let day_of_year = (153 * shifted + 2) / 5 + day as i64 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A drive that is not mounted makes every row look stale, so a scope with
    /// nothing on disk is evidence about the volume and nothing may be pruned.
    #[test]
    fn a_library_with_nothing_on_disk_is_never_pruned() {
        assert!(prune_refusal(0, 0).is_none(), "an empty library is not a refusal");
        assert!(prune_refusal(10, 3).is_none(), "some captures on disk: the missing rows are stale");
        let refusal = prune_refusal(10, 0).expect("nothing on disk is a refusal");
        assert!(refusal.contains("not mounted"), "{refusal}");
    }

    #[test]
    fn stale_is_a_prune_action_and_a_typo_is_not() {
        assert_eq!(Action::parse("prune_stale").unwrap(), Action::PruneStale);
        assert_eq!(Action::parse("stale").unwrap(), Action::PruneStale);
        assert!(Action::parse("prun_stale").is_err());
    }

    fn row(title: &str, channel: &str, status: Option<&str>) -> LibraryRecording {
        LibraryRecording {
            file_path: String::new(),
            kind: "iptv".into(),
            title: Some(title.into()),
            channel: Some(channel.into()),
            started_at: "2026-10-20T12:00:00Z".into(),
            duration_seconds: Some(3600),
            size_bytes: Some(1_048_576),
            container: Some("mp4".into()),
            status: status.map(str::to_string),
            error: None,
            genre: None,
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-organize-{tag}-{}-{}",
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

    /// Make a capture look finished: the organizer refuses files written in
    /// the last five minutes (it cannot see the app's live sessions).
    fn backdate(path: &Path) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        let when = std::time::SystemTime::now() - std::time::Duration::from_secs(3_600);
        file.set_times(std::fs::FileTimes::new().set_modified(when))
            .unwrap();
    }

    #[test]
    fn a_channel_suffix_is_what_splits_one_show_into_two_tiles() {
        assert_eq!(
            strip_channel_suffix("Bull ION Plus", "ION Plus").as_deref(),
            Some("Bull")
        );
        assert_eq!(
            strip_channel_suffix("Bull  IONPlus", "ION Plus").as_deref(),
            Some("Bull")
        );
        assert_eq!(
            strip_channel_suffix("Bull: ION Plus", "ION Plus").as_deref(),
            Some("Bull")
        );
        assert_eq!(
            strip_channel_suffix("Bull ION Plus", "ION Plus USA").as_deref(),
            Some("Bull"),
            "the station's provider suffix is not part of the show title"
        );
        assert_eq!(
            strip_channel_suffix("Ocean's Twelve", "Cinemax"),
            None,
            "an unrelated title keeps its name"
        );
        assert_eq!(
            strip_channel_suffix("Modern Comedy", "Comedy Central"),
            None,
            "a brand that is also an ordinary word is never half-matched"
        );
        assert_eq!(
            strip_channel_suffix("ION Plus", "ION Plus"),
            None,
            "a title that IS the channel is not emptied"
        );
        assert_eq!(
            strip_channel_suffix("Bull", "ION"),
            None,
            "a three-letter brand is too ambiguous to strip"
        );
    }

    /// The capture pipelines write file-name titles (`Blue_Bloods__Blue
    /// Bloods`, `Bull__`). Underscores are the folder artifact, so keeping them
    /// both mangles the tile and splits one show recorded under two shapes
    /// (bench 2026-10-25: 12 rows titled `Blue_Bloods`, 2 titled `Blue Bloods__
    /// Blue Bloods`).
    #[test]
    fn file_name_titles_become_display_titles() {
        let dir = temp_dir("pretty");
        let path = dir.join("Blue_Bloods__Blue_Bloods_1792882046105.mp4");
        let mut rec = row("Blue_Bloods__Blue_Bloods", "Blue Bloods", None);
        rec.file_path = path.to_string_lossy().into_owned();
        assert_eq!(show_title(&rec, &dir, &path), "Blue Bloods");

        // Both shapes must land on the same title, or the library keeps two
        // tiles for one show no matter what the folders do.
        let mut other = row("Blue_Bloods", "Blue Bloods", None);
        other.file_path = path.to_string_lossy().into_owned();
        assert_eq!(show_title(&other, &dir, &path), "Blue Bloods");

        let mut bull = row("Bull__", "ION Plus", None);
        bull.file_path = dir
            .join("Bull__ION_Plus_1.mp4")
            .to_string_lossy()
            .into_owned();
        assert_eq!(show_title(&bull, &dir, &Path::new(&bull.file_path)), "Bull");
    }

    #[test]
    fn the_show_title_uses_the_channels_own_name() {
        let dir = temp_dir("title");
        let path = dir.join("ION_Bull_20261020T120000Z.mp4");
        let mut rec = row("Bull ION Plus", "ION Plus", None);
        rec.file_path = path.to_string_lossy().into_owned();
        assert_eq!(show_title(&rec, &dir, &path), "Bull");
        // A titleless row falls back to the file name without the channel
        // prefix and the capture stamp.
        let mut bare = row("", "ION Plus", None);
        bare.title = None;
        bare.file_path = path.to_string_lossy().into_owned();
        assert_eq!(show_title(&bare, &dir, &path), "Bull");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A join consumes a part's media and leaves its row behind, so the library
    /// keeps offering a capture that cannot play. `prune_stale` clears those rows
    /// - and refuses when NOTHING in scope is on disk, because an unmounted drive
    /// looks exactly like a library of stale rows and would be emptied.
    #[test]
    fn stale_rows_are_pruned_but_a_library_with_nothing_on_disk_is_kept() {
        let dir = temp_dir("stale");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let live = root.join("Live_Show_20261020T120000Z.mp4");
        std::fs::write(&live, b"video").unwrap();
        backdate(&live);
        // The path a join deleted: the row exists and the media does not.
        let gone = root.join("Duck_Dynasty__Duck_Dynasty_1793906520022.mp4");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        for (path, title) in [(&live, "Live Show"), (&gone, "Duck Dynasty")] {
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some("CH"),
                    "2026-10-20T12:00:00Z",
                    60,
                    1,
                    "mp4",
                )
                .unwrap();
        }
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        // Two rows, one of them on disk: the scope is not a missing volume.
        let out = prune_stale(
            &store,
            &entries,
            &Request {
                action: Action::PruneStale,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 1, "only the swallowed part goes: {out}");
        let left: Vec<String> = store
            .recordings_list(10)
            .unwrap()
            .into_iter()
            .map(|r| r.file_path)
            .collect();
        assert_eq!(left, vec![live.to_string_lossy().into_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_library_with_no_media_at_all_is_never_emptied() {
        let dir = temp_dir("unmounted");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let absent = root.join("Only_Row_20261020T120000Z.mp4");
        store
            .recordings_upsert(
                &absent.to_string_lossy(),
                "iptv",
                Some("Only Row"),
                Some("CH"),
                "2026-10-20T12:00:00Z",
                60,
                1,
                "mp4",
            )
            .unwrap();
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let out = prune_stale(
            &store,
            &entries,
            &Request {
                action: Action::PruneStale,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 0, "nothing is on disk, so nothing is judged: {out}");
        assert!(out["note"].as_str().unwrap_or("").contains("on disk"));
        assert_eq!(store.recordings_list(10).unwrap().len(), 1, "the row stays");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn folder_names_stay_legal_and_sweepable() {
        assert_eq!(folder_name("Law & Order: SVU"), "Law & Order- SVU");
        assert_eq!(folder_name("  ..  "), "Unknown");
        assert_eq!(
            show_season_folder("Blue Bloods", Some(2)),
            "Blue Bloods - Season 02"
        );
        assert_eq!(show_season_folder("Blue Bloods", None), "Blue Bloods");
        // `-media-` marks live-HLS scratch for retention: a show folder must
        // never look like one or its captures are never swept.
        assert_eq!(folder_name("Live-media-Cast"), "Live-show-Cast");
    }

    #[test]
    fn season_folders_use_persisted_sd_episode_metadata() {
        let dir = temp_dir("season");
        let media = dir.join("The_Terror.mp4");
        std::fs::write(
            format!("{}.sd.json", media.display()),
            r#"{"seasonNumber":2,"episodeNumber":7,"episodeTitle":"A Number in the System"}"#,
        )
        .unwrap();

        assert_eq!(season_number(&media), Some(2));
        assert_eq!(
            show_season_folder("The Terror", season_number(&media)),
            "The Terror - Season 02"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn iso_times_round_trip_through_parse() {
        assert_eq!(
            parse_iso_ms("2026-10-20T12:00:00Z"),
            Some(1_792_497_600_000)
        );
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso_ms("not a date"), None);
    }

    #[test]
    fn consolidation_moves_the_capture_and_its_sidecars_then_retitles() {
        let dir = temp_dir("move");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let media = root.join("Bull_ION_Plus_20261020T120000Z.mp4");
        std::fs::write(&media, b"video").unwrap();
        std::fs::write(root.join("Bull_ION_Plus_20261020T120000Z.txt"), "hello").unwrap();
        std::fs::write(
            root.join("Bull_ION_Plus_20261020T120000Z.diagnosis.json"),
            "{}",
        )
        .unwrap();
        std::fs::write(
            root.join("Bull_ION_Plus_20261020T120000Z.mp4.sd.json"),
            r#"{"seasonNumber":3,"episodeNumber":4,"episodeTitle":"The Example"}"#,
        )
        .unwrap();
        // A file for another capture that merely shares a prefix must not go
        // along: `Bull_ION_Plus_20261020T120001Z.txt` is not this capture's.
        std::fs::write(root.join("Bull_ION_Plus_20261020T120001Z.txt"), "other").unwrap();
        backdate(&media);

        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull ION Plus"),
                Some("ION Plus"),
                "2026-10-20T12:00:00Z",
                3600,
                5,
                "mp4",
            )
            .unwrap();
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        assert!(entries[0].settled, "the test capture looks finished");

        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let req = Request {
            action: Action::Consolidate,
            dry_run: false,
            ..Default::default()
        };
        let out = run(&store, &root, &catalog, &req).unwrap();
        assert_eq!(out["count"], 1, "{out}");

        let moved = root
            .join("Bull - Season 03")
            .join("Bull_ION_Plus_20261020T120000Z.mp4");
        assert!(moved.is_file(), "media moved into its season folder");
        assert!(!media.exists());
        for sidecar in [".txt", ".diagnosis.json", ".mp4.sd.json"] {
            assert!(
                moved
                    .with_file_name(format!("Bull_ION_Plus_20261020T120000Z{sidecar}"))
                    .is_file(),
                "{sidecar} travels with the media"
            );
        }
        assert!(
            root.join("Bull_ION_Plus_20261020T120001Z.txt").is_file(),
            "another capture's sidecar stays put"
        );

        let rows = store.recordings_list(10).unwrap();
        assert_eq!(rows[0].file_path, moved.to_string_lossy());
        assert_eq!(rows[0].title.as_deref(), Some("Bull"), "one title per show");

        // Second run: nothing left to do.
        let out = run(&store, &root, &catalog, &req).unwrap();
        assert_eq!(out["count"], 0, "{out}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The AI metadata's first topic is a SUBJECT as often as a genre: the
    /// live library resolved "Matthew Perry", "HIV", "4.2L engine", "car
    /// maintenance", "meeting" and "video conclusion" (bench 2026-10-27). A
    /// folder named after a person is a wrong answer dressed as an
    /// organization, so a topic is only usable where the guide itself calls
    /// that word a genre.
    #[test]
    fn an_ai_topic_names_a_folder_only_where_the_guide_uses_it() {
        let dir = temp_dir("vocab");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let at = "2026-10-20T12:00:00Z";
        for (file, title, topics) in [
            ("Person_20261020T120000Z.mp4", "Person", "[\"Matthew Perry\"]"),
            ("Genre_20261020T120000Z.mp4", "Genre", "[\"Crime drama\"]"),
        ] {
            let media = root.join(file);
            std::fs::write(&media, b"video").unwrap();
            backdate(&media);
            std::fs::write(
                format!("{}.ai.json", media.display()),
                format!("{{\"topics\":{topics},\"tags\":[]}}"),
            )
            .unwrap();
            store
                .recordings_upsert(
                    &media.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some("CH"),
                    at,
                    3600,
                    1,
                    "mp4",
                )
                .unwrap();
        }
        // A guide that uses "Crime drama" as a genre — on another station and
        // at another time, so neither capture can be resolved from it
        // directly (and inside the window `guide_rows` reads, or it is not
        // part of the vocabulary at all). Only its VOCABULARY matters here.
        let now = crate::store::now_ms();
        store
            .epg_replace_stations(
                &["OTHER.us".to_string()],
                &[crate::store::EpgProgramRow {
                    station_id: "OTHER.us".into(),
                    start_ms: now,
                    end_ms: now + 3_600_000,
                    title: "Some Other Programme".into(),
                    description: None,
                    category: Some("Crime drama, Mystery, Thriller, Series".into()),
                    episode_title: None,
                    icon_url: None,
                }],
                "test",
            )
            .unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let rows = store.recordings_list(10).unwrap();
        let genres = genres_for_rows(&store, &catalog, &root, &rows);

        let by_title = |title: &str| {
            rows.iter()
                .find(|row| row.title.as_deref() == Some(title))
                .and_then(|row| genres.get(&row.file_path).cloned())
        };
        assert_eq!(
            by_title("Person"),
            None,
            "a subject the guide never calls a genre leaves the show Unsorted"
        );
        assert_eq!(
            by_title("Genre"),
            Some(("Crime drama".to_string(), "ai")),
            "a guide genre is usable even when the capture is not in the guide"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The genre a capture is FILED under is its primary one, whatever else
    /// the guide's list says — that is what stops one genre from becoming
    /// several folders.
    #[test]
    fn a_folder_is_named_after_the_primary_genre_only() {
        assert_eq!(primary_genre("Action, Movie"), "Action");
        assert_eq!(
            primary_genre("Action, Thriller, Movie"),
            "Action",
            "the two lists that split one genre in two (bench 2026-10-27)"
        );
        assert_eq!(primary_genre("Movie, Action"), "Action", "format first");
        assert_eq!(primary_genre("Crime drama, Mystery, Thriller, Series"), "Crime drama");
        assert_eq!(primary_genre("Series, Movie"), "Unsorted", "format is not a genre");
        assert_eq!(primary_genre(""), "Unsorted");
        assert_eq!(primary_genre("Action"), "Action", "already canonical");
    }

    /// Two films the guide files under different category lists still share
    /// ONE genre folder: naming folders after the list put them in `Action,
    /// Movie/` and `Action, Thriller, Movie/`.
    #[test]
    fn two_airings_of_one_genre_share_one_folder() {
        let dir = temp_dir("genre-primary-move");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let station = "MOVIES.us@SD";
        let now = crate::store::now_ms();
        let mut rows: Vec<crate::store::EpgProgramRow> = Vec::new();
        for (index, (title, category)) in [
            ("Gone in 60 Seconds", "Action, Movie"),
            ("The Rock", "Action, Thriller, Movie"),
        ]
        .iter()
        .enumerate()
        {
            let started = now - (3 - index as i64) * 3_600_000;
            let media = root.join(format!("Capture_{index}.mp4"));
            std::fs::write(&media, b"video").unwrap();
            backdate(&media);
            store
                .recordings_upsert(
                    &media.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some(station),
                    &crate::feed_briefing::iso_from_ms(started),
                    5_400,
                    1,
                    "mp4",
                )
                .unwrap();
            rows.push(crate::store::EpgProgramRow {
                station_id: station.into(),
                start_ms: started,
                end_ms: started + 5_400_000,
                title: (*title).into(),
                description: None,
                category: Some((*category).into()),
                episode_title: None,
                icon_url: None,
            });
        }
        store
            .epg_replace_stations(&[station.to_string()], &rows, "test")
            .unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let listed = store.recordings_list(10).unwrap();
        let scope = entries(&listed, &root);

        let out = consolidate(
            &store,
            &catalog,
            &root,
            &scope,
            &Request {
                action: Action::Consolidate,
                group_by: GroupBy::Genre,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 2, "both captures moved: {out}");
        let action = root.join("Action");
        let folders: Vec<String> = std::fs::read_dir(&root)
            .unwrap()
            .filter_map(|item| item.ok())
            .filter(|item| item.path().is_dir())
            .map(|item| item.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(folders, vec!["Action".to_string()], "one genre, one folder");
        assert_eq!(
            std::fs::read_dir(&action).unwrap().count(),
            2,
            "both films are in it"
        );
        let moved = store.recordings_list(10).unwrap();
        assert!(
            moved
                .iter()
                .all(|row| row.genre.as_deref() == Some("Action")),
            "the stored genre is the folder's word, so the next pass reads it back: {moved:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_dry_run_moves_nothing() {
        let dir = temp_dir("dry");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let media = root.join("Show_20261020T120000Z.mp4");
        std::fs::write(&media, b"video").unwrap();
        backdate(&media);
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Show"),
                Some("CH"),
                "2026-10-20T12:00:00Z",
                60,
                5,
                "mp4",
            )
            .unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Consolidate,
                dry_run: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["count"], 1, "{out}");
        assert_eq!(out["dryRun"], true);
        assert!(media.is_file(), "dry run must not touch the disk");
        assert_eq!(
            store.recordings_list(10).unwrap()[0].file_path,
            media.to_string_lossy()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_watcher_marked_failures_are_deleted() {
        let dir = temp_dir("failed");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let failed = root.join("Broken_20261020T120000Z.mp4");
        let completed = root.join("Good_20261020T120000Z.mp4");
        let interrupted = root.join("Cut_20261020T120000Z.mp4");
        for path in [&failed, &completed, &interrupted] {
            std::fs::write(path, b"x").unwrap();
            backdate(path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some("Show"),
                    Some("CH"),
                    "2026-10-20T12:00:00Z",
                    60,
                    1,
                    "mp4",
                )
                .unwrap();
        }
        store
            .recordings_mark_status(&failed.to_string_lossy(), "failed", Some("no signal"))
            .unwrap();
        store
            .recordings_mark_status(&completed.to_string_lossy(), "completed", None)
            .unwrap();
        store
            .recordings_mark_status(&interrupted.to_string_lossy(), "interrupted", None)
            .unwrap();

        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let out = delete_failed(
            &store,
            &entries,
            &Request {
                action: Action::DeleteFailed,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 1, "{out}");
        assert!(!failed.exists(), "the failed capture is gone");
        assert!(completed.exists(), "a completed capture is never touched");
        assert!(
            interrupted.exists(),
            "an interrupted capture is a playable file, not a failure"
        );
        let rows = store.recordings_list(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|row| row.file_path != failed.to_string_lossy()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A `failed` row can still hold hours of playable media (the stream died
    /// mid-programme). The library flow deletes only what never got past a
    /// header; a partial stays until someone deletes it on purpose.
    #[test]
    fn worthless_only_keeps_a_failed_capture_that_still_plays() {
        let dir = temp_dir("worthless");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let partial = root.join("Bull_20261020T120000Z.mp4");
        let dead = root.join("Kojak_20261020T130000Z.mp4");
        std::fs::write(&partial, vec![0u8; (MIN_KEPT_BYTES + 4096) as usize]).unwrap();
        std::fs::write(&dead, b"x").unwrap();
        for (path, channel) in [(&partial, "ION Plus"), (&dead, "COZI")] {
            backdate(path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some("Show"),
                    Some(channel),
                    "2026-10-20T12:00:00Z",
                    3600,
                    1,
                    "mp4",
                )
                .unwrap();
            store
                .recordings_mark_status(&path.to_string_lossy(), "failed", Some("no signal"))
                .unwrap();
        }
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let out = delete_failed(
            &store,
            &entries,
            &Request {
                action: Action::DeleteFailed,
                dry_run: false,
                worthless_only: true,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 1, "only the header-death capture goes: {out}");
        assert_eq!(out["keptPlayable"], 1, "{out}");
        assert!(partial.exists(), "a playable partial is kept");
        assert!(!dead.exists(), "a capture that never wrote media is removed");
        assert_eq!(
            store.recordings_list(10).unwrap().len(),
            1,
            "the kept partial keeps its library row"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The survey is where a failure is IDENTIFIED and EXPLAINED: each failed
    /// capture is priced (playable partial vs never wrote media) and a stored
    /// post-mortem is quoted, so the page can show the cause without a second
    /// read. A survey without `diagnose` writes nothing.
    #[test]
    fn a_report_prices_each_failure_and_names_its_cause() {
        let dir = temp_dir("report-failed");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let partial = root.join("Bull_20261020T120000Z.mp4");
        let dead = root.join("Kojak_20261020T130000Z.mp4");
        std::fs::write(&partial, vec![0u8; (MIN_KEPT_BYTES + 4096) as usize]).unwrap();
        std::fs::write(&dead, b"x").unwrap();
        for (path, channel) in [(&partial, "ION Plus"), (&dead, "COZI")] {
            backdate(path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some("Show"),
                    Some(channel),
                    "2026-10-20T12:00:00Z",
                    3600,
                    1,
                    "mp4",
                )
                .unwrap();
            store
                .recordings_mark_status(
                    &path.to_string_lossy(),
                    "failed",
                    Some("the source stopped answering after 12 minutes"),
                )
                .unwrap();
        }
        let diagnosis = crate::failure_analysis::AutoDiagnosis {
            diagnosis: "Likely cause: the stream reset mid-programme.\nNext steps: re-record."
                .to_string(),
            log_excerpt: None,
            log_source: None,
            model: Some("test:1b".into()),
            generated_ms: 1,
            kind: "capture".into(),
            error: Some("the source stopped answering after 12 minutes".into()),
        };
        std::fs::write(
            crate::failure_analysis::sidecar_path(&partial),
            serde_json::to_string(&diagnosis).unwrap(),
        )
        .unwrap();

        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = report(&store, &catalog, &entries, &Request::default());
        assert_eq!(out["failed"], 2, "{out}");
        assert_eq!(out["failedPlayable"], 1, "{out}");
        assert_eq!(out["failedWorthless"], 1, "{out}");
        assert_eq!(out["diagnosed"], 1, "{out}");
        assert_eq!(
            out["undiagnosed"], 1,
            "a survey without `diagnose` never spends a model turn: {out}"
        );
        let list = out["failedCaptures"].as_array().expect("a short list is an array");
        let found = |name: &str| {
            list.iter()
                .find(|entry| entry["file"].as_str().unwrap_or_default() == name)
                .unwrap_or_else(|| panic!("{name} missing from {out}"))
                .clone()
        };
        let kept = found("Bull_20261020T120000Z.mp4");
        assert_eq!(kept["playable"], true, "{kept}");
        assert!(
            kept["likelyCause"]
                .as_str()
                .unwrap_or_default()
                .starts_with("Likely cause:"),
            "the stored post-mortem is quoted: {kept}"
        );
        let gone = found("Kojak_20261020T130000Z.mp4");
        assert_eq!(gone["playable"], false, "{gone}");
        assert!(gone["likelyCause"].is_null(), "nothing was written: {gone}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An internet-radio row's media is the session's `live.m3u8`; its
    /// segments stay in the session directory, so a move would leave a
    /// capture that cannot play (and every session uses the same name).
    #[test]
    fn a_live_playlist_is_left_where_the_pipeline_wrote_it() {
        let dir = temp_dir("playlist");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let media = root.join("live.m3u8");
        std::fs::write(&media, "#EXTM3U\n").unwrap();
        backdate(&media);

        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "radio-ts",
                Some("BBC World Service"),
                Some("BBC World Service"),
                "2026-10-20T12:00:00Z",
                600,
                9,
                "m3u8",
            )
            .unwrap();

        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = consolidate(
            &store,
            &catalog,
            &root,
            &entries,
            &Request {
                action: Action::Consolidate,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 0, "nothing moves: {out}");
        assert!(media.exists(), "the playlist stays put");
        assert_eq!(rows[0].file_path, media.to_string_lossy());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_capture_still_being_written_is_skipped() {
        let dir = temp_dir("fresh");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let media = root.join("Fresh_20261020T120000Z.mp4");
        std::fs::write(&media, b"x").unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Show"),
                Some("CH"),
                "2026-10-20T12:00:00Z",
                60,
                1,
                "mp4",
            )
            .unwrap();
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        assert!(!entries[0].settled, "a just-written file is not settled");
        let out = delete_failed(
            &store,
            &entries,
            &Request {
                action: Action::DeleteFailed,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 0, "{out}");
        assert!(media.is_file(), "a live capture is never deleted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture already foldered under the old name moves into the merged
    /// folder, and the emptied folder goes — otherwise "one folder for Bull and
    /// another for Bull ION Plus" survives as an empty shell. The library root
    /// itself is never removed.
    #[test]
    fn an_emptied_old_show_folder_goes_but_never_the_library_root() {
        let dir = temp_dir("empties");
        let root = dir.join("recordings");
        let old = root.join("Bull ION Plus");
        std::fs::create_dir_all(&old).unwrap();
        let media = old.join("ION_Bull_20261020T120000Z.mp4");
        std::fs::write(&media, b"x").unwrap();
        backdate(&media);
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull ION Plus"),
                Some("ION Plus"),
                "2026-10-20T12:00:00Z",
                60,
                1,
                "mp4",
            )
            .unwrap();

        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = consolidate(
            &store,
            &catalog,
            &root,
            &entries,
            &Request {
                action: Action::Consolidate,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 1, "{out}");
        assert!(root
            .join("Bull")
            .join("ION_Bull_20261020T120000Z.mp4")
            .is_file());
        assert!(!old.exists(), "the emptied old folder is gone");
        assert!(root.is_dir(), "the library root always stays");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The user's actual complaint: two folders/tiles for one show, already on
    /// disk under an existing folder. The titles still have to merge, because
    /// the library groups by the row title — a move alone would change nothing.
    #[test]
    fn two_titles_for_one_show_merge_even_when_already_foldered() {
        let dir = temp_dir("merge");
        let root = dir.join("recordings");
        let show_dir = root.join("Bull");
        std::fs::create_dir_all(&show_dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        for (name, title) in [("Bull_1.mp4", "Bull"), ("Bull_2.mp4", "Bull ION Plus")] {
            let path = show_dir.join(name);
            std::fs::write(&path, b"x").unwrap();
            backdate(&path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some("ION Plus"),
                    "2026-10-20T12:00:00Z",
                    60,
                    1,
                    "mp4",
                )
                .unwrap();
        }

        let rows = store.recordings_list(10).unwrap();
        let before_entries = entries(&rows, &root);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let before = report(&store, &catalog, &before_entries, &Request::default());
        assert_eq!(
            before["shows"], 1,
            "the title is already normalized for the report: {before}"
        );

        let out = consolidate(
            &store,
            &catalog,
            &root,
            &before_entries,
            &Request {
                action: Action::Consolidate,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 0, "nothing to move: {out}");
        assert_eq!(out["retitledCount"], 1, "one title was merged: {out}");

        let rows = store.recordings_list(10).unwrap();
        assert!(
            rows.iter().all(|row| row.title.as_deref() == Some("Bull")),
            "{rows:?}"
        );
        let merged_entries = entries(&rows, &root);
        let after = report(&store, &catalog, &merged_entries, &Request::default());
        assert_eq!(after["shows"], 1);
        assert_eq!(after["groups"][0]["captures"], 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The MCP host truncates a tool result at 12k chars, and half a JSON
    /// object is useless to a model: a big library must still fit.
    #[test]
    fn a_big_library_report_fits_the_mcp_result_budget() {
        let dir = temp_dir("budget");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        for index in 0..120 {
            let show = format!("A Fairly Long Show Title Number {}", index % 40);
            let path = root.join(format!("Capture_{index:03}.mp4"));
            std::fs::write(&path, b"x").unwrap();
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some(&show),
                    Some("A Channel Brand With A Long Name"),
                    "2026-10-20T12:00:00Z",
                    3600,
                    1_000_000,
                    "mp4",
                )
                .unwrap();
            if index % 2 == 0 {
                store
                    .recordings_mark_status(
                        &path.to_string_lossy(),
                        "failed",
                        Some("the source stopped answering after 12 minutes and ffmpeg exited 1"),
                    )
                    .unwrap();
            }
        }
        let rows = store.recordings_list(MAX_ROWS).unwrap();
        let entries = entries(&rows, &root);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = report(&store, &catalog, &entries, &Request::default());
        let text = serde_json::to_string(&out).unwrap();
        assert!(
            text.chars().count() < 11_000,
            "report is {} chars — the host truncates at 12k: {text}",
            text.chars().count()
        );
        assert!(
            out["groups"].get("total").is_some(),
            "lists say how many exist"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_row_whose_file_is_gone_is_pruned() {
        let dir = temp_dir("ghost");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let ghost = root.join("Gone_20261020T120000Z.mp4");
        store
            .recordings_upsert(
                &ghost.to_string_lossy(),
                "iptv",
                Some("Show"),
                Some("CH"),
                "2026-10-20T12:00:00Z",
                60,
                0,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(&ghost.to_string_lossy(), "failed", Some("no signal"))
            .unwrap();
        let rows = store.recordings_list(10).unwrap();
        let entries = entries(&rows, &root);
        let out = delete_failed(
            &store,
            &entries,
            &Request {
                action: Action::DeleteFailed,
                dry_run: false,
                ..Default::default()
            },
        );
        assert_eq!(out["count"], 1, "{out}");
        assert!(
            store.recordings_list(10).unwrap().is_empty(),
            "ghost row pruned"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live probe on real data: point THEDOREY_LIVE_DB at a COPY of the app
    /// database, then
    ///
    ///   cargo test --lib library_organize::tests::live_survey -- --ignored --nocapture
    ///
    /// It runs the background pass against the real library and prints the
    /// survey plus the top show groups. The probe FORCES the pref off first,
    /// so a live run can never move a file — the row it writes is in the
    /// copy, and the moves it would make are only counted.
    #[test]
    #[ignore = "live: reads a copy of the app DB (surveys, moves nothing)"]
    fn live_survey() {
        let Ok(db) = std::env::var("THEDOREY_LIVE_DB") else {
            eprintln!("set THEDOREY_LIVE_DB to run this");
            return;
        };
        let store = Store::open(Path::new(&db)).expect("open the database copy");
        // Consent off, always: this probe must never rearrange a real library.
        store.pref_set(AUTO_PREF, "0").unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog");
        let app_data = crate::store::now_ms();
        let app_data = std::env::temp_dir().join(format!("thedorey-live-organize-{app_data}"));
        let _ = std::fs::remove_dir_all(&app_data);
        let recordings = std::env::var("THEDOREY_LIVE_RECORDINGS")
            .ok()
            .map(PathBuf::from)
            .or_else(|| {
                store
                    .recordings_list(1)
                    .ok()
                    .and_then(|rows| rows.first().cloned())
                    .and_then(|row| PathBuf::from(row.file_path).parent().map(Path::to_path_buf))
            })
            .unwrap_or_else(std::env::temp_dir);

        let status = auto_pass(&store, &recordings, &catalog, &app_data).expect("one pass");
        eprintln!("enabled: {} · recordings dir: {}", status["enabled"], recordings.display());
        eprintln!("survey: {}", status["report"]);
        eprintln!("applied: {}", status["applied"]);
        assert_eq!(status["enabled"], serde_json::json!(false), "{status}");
        assert!(
            status["applied"].is_null(),
            "with the pref off nothing may be applied: {status}"
        );
        assert!(
            load_status(&app_data).is_some(),
            "the survey is stored for the panel to read back"
        );
        let _ = std::fs::remove_dir_all(&app_data);
    }

    /// The background pass surveys always, and moves files only once the user
    /// has opted in — the whole reason the pref exists.
    #[test]
    fn the_background_pass_surveys_always_and_consolidates_only_when_enabled() {
        let dir = temp_dir("auto");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let media = root.join("Bull_ION_Plus_20261020T120000Z.mp4");
        std::fs::write(&media, b"video").unwrap();
        backdate(&media);
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull ION Plus"),
                Some("ION Plus"),
                "2026-10-20T12:00:00Z",
                3600,
                5,
                "mp4",
            )
            .unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        // Off by default: the pass writes a report and touches nothing.
        assert!(!auto_enabled(&store), "organizing is opt-in");
        let status = auto_pass(&store, &root, &catalog, &app_data).unwrap();
        assert_eq!(status["enabled"], json!(false), "{status}");
        assert_eq!(status["report"]["captures"], json!(1), "{status}");
        assert_eq!(status["applied"], Value::Null, "{status}");
        assert!(media.is_file(), "nothing moved without the pref");

        // The report is on disk for the panel to read back.
        let stored = load_status(&app_data).expect("the pass stores its report");
        assert_eq!(stored["report"]["captures"], json!(1));

        // Opted in: the same pass now consolidates.
        store.pref_set(AUTO_PREF, "1").unwrap();
        assert!(auto_enabled(&store));
        let status = auto_pass(&store, &root, &catalog, &app_data).unwrap();
        assert_eq!(status["enabled"], json!(true), "{status}");
        assert_eq!(status["applied"]["count"], json!(1), "{status}");
        assert!(
            root.join("Bull")
                .join("Bull_ION_Plus_20261020T120000Z.mp4")
                .is_file(),
            "the capture is now in its show folder"
        );

        // "0" is off again — the pref is a switch, not a one-way door.
        store.pref_set(AUTO_PREF, "0").unwrap();
        assert!(!auto_enabled(&store));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A row whose capture a join consumed can never play, and nothing else
    /// ever clears it — so the background pass does, without being asked. It
    /// deletes ROWS only, and an unmounted folder still refuses (prune_refusal).
    #[test]
    fn the_background_pass_clears_the_rows_a_join_orphaned() {
        let dir = temp_dir("auto-stale");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let live = root.join("Live_Show_20261020T120000Z.mp4");
        std::fs::write(&live, b"video").unwrap();
        backdate(&live);
        let gone = root.join("Duck_Dynasty__Duck_Dynasty_1793906520022.mp4");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        for (path, title) in [(&live, "Live Show"), (&gone, "Duck Dynasty")] {
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some("CH"),
                    "2026-10-20T12:00:00Z",
                    60,
                    1,
                    "mp4",
                )
                .unwrap();
        }
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        let status = auto_pass(&store, &root, &catalog, &app_data).unwrap();
        assert_eq!(status["pruned"]["count"], json!(1), "{status}");
        assert_eq!(
            status["report"]["stale"],
            json!(0),
            "the stored report must not list a row it just cleared: {status}"
        );
        let left: Vec<String> = store
            .recordings_list(10)
            .unwrap()
            .into_iter()
            .map(|r| r.file_path)
            .collect();
        assert_eq!(left, vec![live.to_string_lossy().into_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An interrupted airing is RESUMED at startup, so its row exists and looks
    /// like any other capture — the capture's own sidecar is the only account
    /// that says an update cut it, and the survey is where a library-wide
    /// question ("what did that update take?") gets answered without a page.
    #[test]
    fn the_survey_names_the_captures_a_deploy_cut_and_their_rejoined_parts() {
        let dir = temp_dir("survey-resumed");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let cut = root.join("Duck_Dynasty__Duck_Dynasty_1760000000000.mp4");
        std::fs::write(&cut, b"video").unwrap();
        backdate(&cut);
        std::fs::write(
            root.join("Duck_Dynasty__Duck_Dynasty_1760000000000.deploy.json"),
            r#"{"version":"0.2.449","at_ms":1760000000000,"parts":3}"#,
        )
        .unwrap();
        let plain = root.join("Bull__ION_1760003600000.mp4");
        std::fs::write(&plain, b"video").unwrap();
        backdate(&plain);
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        for (path, title) in [(&cut, "Duck Dynasty"), (&plain, "Bull")] {
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some(title),
                    Some("CH"),
                    "2026-10-09T08:00:00Z",
                    3600,
                    1,
                    "mp4",
                )
                .unwrap();
        }
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(survey["resumedAfterUpdate"], json!(1), "{survey}");
        // THREE parts went into the file, so the row covers more of the airing
        // than its start suggests.
        assert_eq!(survey["rejoinedParts"], json!(3), "{survey}");
        let row = &survey["resumedCaptures"][0];
        assert_eq!(row["title"], json!("Duck Dynasty"), "{survey}");
        assert_eq!(row["deploy"]["version"], json!("0.2.449"), "{survey}");
        assert_eq!(row["deploy"]["parts"], json!(3), "{survey}");
        // The capture nothing cut is not on the list, and the note says the
        // rejoined parts out loud.
        assert_eq!(
            survey["resumedCaptures"].as_array().unwrap().len(),
            1,
            "{survey}"
        );
        assert!(
            survey["note"]
                .as_str()
                .unwrap_or_default()
                .contains("rejoined into one file"),
            "{survey}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The BACKGROUND survey is where a failure gets explained: the library
    /// page then reads causes out of the stored report instead of spending its
    /// own model turns on the press that asked "what happened?". A signature
    /// this app already knows is answered by its own rules, so this test runs
    /// the real path without a model.
    #[test]
    fn the_background_survey_explains_a_failure_it_recognises() {
        let dir = temp_dir("auto-diagnose");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let app_data = dir.join("app-data");
        let media = root.join("Cinemax_20261020T120000Z.mp4");
        std::fs::write(&media, b"x").unwrap();
        backdate(&media);
        std::fs::write(
            crate::media::capture_err_log_path(&media),
            "Codec 'ac3' is not supported by the bitstream filter 'aac_adtstoasc'\n\
             Output file does not contain any stream\n",
        )
        .unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("A Film"),
                Some("Cinemax"),
                "2026-10-20T12:00:00Z",
                3600,
                1,
                "mp4",
            )
            .unwrap();
        store
            .recordings_mark_status(
                &media.to_string_lossy(),
                "failed",
                Some("Error opening output file"),
            )
            .unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        let status = auto_pass(&store, &root, &catalog, &app_data).unwrap();
        let report = &status["report"];
        assert_eq!(report["failed"], json!(1), "{status}");
        assert_eq!(
            report["diagnosed"],
            json!(1),
            "the background survey must explain a failure: {status}"
        );
        assert_eq!(report["undiagnosed"], json!(0), "{status}");
        let cause = report["failedCaptures"][0]["likelyCause"]
            .as_str()
            .unwrap_or_default();
        assert!(
            cause.contains("AAC-only"),
            "the report carries the rule's own sentence: {status}"
        );
        let stored = crate::failure_analysis::load(&media)
            .expect("the post-mortem is stored beside the capture");
        assert_eq!(stored.kind, "capture");
        assert_eq!(stored.model, None, "a known signature needs no model");
        // The page's own survey then finds the cause already written and does
        // not ask the model again.
        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                diagnose: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(survey["diagnosed"], json!(1), "{survey}");
        assert!(
            survey["note"]
                .as_str()
                .unwrap_or_default()
                .contains("Every failure has a stored diagnosis"),
            "{survey}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------------
    // Partial recordings
    // ------------------------------------------------------------------

    /// The judgement is pure, so the rules that decide "partial" are pinned
    /// here without a store, a guide or a model.
    #[test]
    fn segments_of_one_airing_join_only_when_the_airing_is_nearly_whole() {
        let minute = 60_000;
        // Three contiguous parts of a 60-minute airing, one of them cut a
        // minute early so the parts overlap slightly.
        let parts = vec![
            Segment {
                start_ms: 0,
                duration_ms: 20 * minute,
            },
            Segment {
                start_ms: 19 * minute,
                duration_ms: 21 * minute,
            },
            Segment {
                start_ms: 40 * minute,
                duration_ms: 20 * minute,
            },
        ];
        let plan = merge_plan(&parts).expect("a whole airing joins");
        assert_eq!(plan.parts, 3);
        assert_eq!(plan.span_ms, 60 * minute);
        assert_eq!(
            plan.coverage_pct(),
            100,
            "an overlap is trimmed by the join, not read as a hole"
        );

        // Three fragments with most of the film missing are three fragments:
        // joining them would present one file that still cannot be watched.
        let gappy = vec![
            Segment {
                start_ms: 0,
                duration_ms: 5 * minute,
            },
            Segment {
                start_ms: 30 * minute,
                duration_ms: 5 * minute,
            },
            Segment {
                start_ms: 55 * minute,
                duration_ms: 5 * minute,
            },
        ];
        assert!(merge_plan(&gappy).is_none());

        // Seconds are not a recording, and one file is the normal case.
        assert!(merge_plan(&[
            Segment {
                start_ms: 0,
                duration_ms: 30_000,
            },
            Segment {
                start_ms: 30_000,
                duration_ms: 30_000,
            },
        ])
        .is_none());
        assert!(merge_plan(&[Segment {
            start_ms: 0,
            duration_ms: 60 * minute,
        }])
        .is_none());

        // Two recordings of the same airing (an orphaned ffmpeg that kept
        // going beside its continuation) are one airing, not a hole.
        let twins = vec![
            Segment {
                start_ms: 0,
                duration_ms: 30 * minute,
            },
            Segment {
                start_ms: 0,
                duration_ms: 30 * minute,
            },
        ];
        assert_eq!(merge_plan(&twins).unwrap().parts, 2);
    }

    /// The parts of ONE airing are the files its schedule row names, never the
    /// files that merely share a name: a channel that airs a show back-to-back
    /// leaves contiguous captures of one `<Show__Channel>` family, and joining
    /// those would splice complete episodes into one file and delete the rest.
    /// Bench 2026-11-14 on media-box (0.2.617): grouping by family offered an
    /// 8-part, 8-hour "airing" of The Librarians and a 2-part Hudson & Rex,
    /// every one of them a complete episode. This is the rule that replaced it.
    #[test]
    fn only_the_parts_a_schedule_row_names_are_one_airing() {
        let dir = temp_dir("merge-owner");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let start = 1_793_209_680_010i64;
        // Two half-hours of the same show, back to back: contiguous, same
        // family, and two separate airings.
        let first = root.join(format!("Duck_Dynasty__Duck_Dynasty_{start}.mp4"));
        let second = root.join(format!(
            "Duck_Dynasty__Duck_Dynasty_{}.mp4",
            start + 660_000
        ));
        for path in [&first, &second] {
            std::fs::write(path, vec![0u8; 64 * 1024]).unwrap();
            backdate(path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some("Duck Dynasty"),
                    Some("Duck Dynasty"),
                    &crate::feed_briefing::iso_from_ms(start),
                    600,
                    64 * 1024,
                    "mp4",
                )
                .unwrap();
            store
                .recordings_mark_status(&path.to_string_lossy(), "completed", None)
                .unwrap();
        }
        let airing = |id: &str, begin: i64| DvrSchedule {
            id: id.into(),
            station_id: "DUCK.us".into(),
            program_id: 0,
            show_title: "Duck Dynasty".into(),
            episode_title: None,
            description: None,
            channel_name: "Duck Dynasty".into(),
            stream_url: "https://cdn.test/duck.m3u8".into(),
            start_time_ms: begin,
            end_time_ms: begin + 1_800_000,
            created_at_ms: begin - 600_000,
            status: "completed".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        };
        let survey = |req: Request| run(&store, &root, &catalog, &req).unwrap();

        // Two consecutive EPISODES: two rows, one capture each. Contiguous in
        // time and identical in name, and not one recording.
        assert!(store.dvr_schedule(&airing("DUCK.us:1:1", start)).unwrap());
        assert!(store
            .dvr_schedule(&airing("DUCK.us:2:1", start + 1_800_000))
            .unwrap());
        store
            .dvr_note_capture_started("DUCK.us:1:1", &first.to_string_lossy())
            .unwrap();
        store
            .dvr_note_capture_started("DUCK.us:2:1", &second.to_string_lossy())
            .unwrap();
        let report = survey(Request {
            action: Action::Report,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(report["merges"], json!(0), "{report}");

        // The same two files, named by ONE airing's parts list: that is the
        // recorder saying the airing was cut and continued, so they join.
        store.dvr_delete("DUCK.us:1:1").unwrap();
        store.dvr_delete("DUCK.us:2:1").unwrap();
        assert!(store
            .dvr_schedule(&airing("DUCK.us:1:9", start))
            .unwrap());
        for path in [&first, &second] {
            store
                .dvr_note_capture_started("DUCK.us:1:9", &path.to_string_lossy())
                .unwrap();
        }
        // Noting a capture marks the row `recording` (it IS being written); the
        // window closing is what makes it a finished airing, and only then are
        // its parts a run worth joining.
        store
            .dvr_set_status("DUCK.us:1:9", "completed", None)
            .unwrap();
        let report = survey(Request {
            action: Action::Report,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(report["merges"], json!(1), "{report}");
        assert_eq!(report["mergeGroups"][0]["parts"], json!(2), "{report}");
        assert_eq!(report["mergeGroups"][0]["coveragePct"], json!(95), "{report}");

        // A preview joins nothing, however sure it is.
        let preview = survey(Request {
            action: Action::MergeSegments,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(preview["merged"], json!(0), "{preview}");
        assert!(first.exists() && second.exists(), "a dry run keeps both parts");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_airing_still_recording_keeps_its_own_join() {
        let dir = temp_dir("merge-live");
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let start = 1_793_209_680_010i64;
        let first = root.join(format!("Duck_Dynasty__Duck_Dynasty_{start}.mp4"));
        let second = root.join(format!(
            "Duck_Dynasty__Duck_Dynasty_{}.mp4",
            start + 660_000
        ));
        for path in [&first, &second] {
            std::fs::write(path, vec![0u8; 64 * 1024]).unwrap();
            backdate(path);
            store
                .recordings_upsert(
                    &path.to_string_lossy(),
                    "iptv",
                    Some("Duck Dynasty"),
                    Some("Duck Dynasty"),
                    &crate::feed_briefing::iso_from_ms(start),
                    600,
                    64 * 1024,
                    "mp4",
                )
                .unwrap();
            // The LIBRARY row of a capture in flight reads `completed`: only
            // the DVR row knows the airing is still being written.
            store
                .recordings_mark_status(&path.to_string_lossy(), "completed", None)
                .unwrap();
        }
        assert!(store
            .dvr_schedule(&DvrSchedule {
                id: "DUCK.us:1:7".into(),
                station_id: "DUCK.us".into(),
                program_id: 0,
                show_title: "Duck Dynasty".into(),
                episode_title: None,
                description: None,
                channel_name: "Duck Dynasty".into(),
                stream_url: "https://cdn.test/duck.m3u8".into(),
                start_time_ms: start,
                end_time_ms: start + 1_800_000,
                created_at_ms: start - 600_000,
                status: "recording".into(),
                series_key: None,
                file_path: None,
                size_bytes: None,
                error: None,
            })
            .unwrap());
        for path in [&first, &second] {
            store
                .dvr_note_capture_started("DUCK.us:1:7", &path.to_string_lossy())
                .unwrap();
        }
        let survey = |req: Request| run(&store, &root, &catalog, &req).unwrap();
        let report = survey(Request {
            action: Action::Report,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(
            report["merges"],
            json!(0),
            "a live airing's parts are not a finished run: {report}"
        );
        let applied = survey(Request {
            action: Action::MergeSegments,
            dry_run: false,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(applied["merged"], json!(0), "{applied}");
        assert!(
            first.exists() && second.exists(),
            "an airing the engine is still capturing keeps every part"
        );

        // The same airing once it has stopped: the run is a candidate again.
        store
            .recordings_mark_status(&first.to_string_lossy(), "completed", None)
            .unwrap();
        store
            .recordings_mark_status(&second.to_string_lossy(), "completed", None)
            .unwrap();
        store
            .dvr_set_status("DUCK.us:1:7", "completed", None)
            .unwrap();
        let report = survey(Request {
            action: Action::Report,
            limit: 50,
            ..Default::default()
        });
        assert_eq!(report["merges"], json!(1), "{report}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_captures_start_comes_from_its_own_name() {
        let path = Path::new("/x/Duck_Dynasty__Duck_Dynasty_1793209680010.mp4");
        assert_eq!(capture_start_ms(path), Some(1_793_209_680_010));
        // A hand-renamed file never carries a start, so nothing guesses one.
        assert!(capture_start_ms(Path::new("/x/Duck Dynasty.mp4")).is_none());
    }

    #[test]
    fn only_a_window_the_recorder_finished_can_prove_a_capture_is_partial() {
        let start = 1_700_000_000_000i64;
        let hour = 3_600_000i64;
        let window = |end: i64, status: &str| Window {
            start_ms: start,
            end_ms: end,
            status: status.to_string(),
        };
        let now = start + 4 * hour;
        let airing = window(start + hour, "completed");

        // A filled window, and one the DVR's own slack shortened, are complete.
        assert!(partial_reason(&airing, Some(3_600), Some(start + hour), now).is_none());
        assert!(
            partial_reason(&airing, Some(3_100), Some(start + hour), now).is_none(),
            "86% of the window is a normal capture (late lock, segment slack), not a truncation"
        );

        let note = partial_reason(&airing, Some(600), Some(start + 600_000), now)
            .expect("ten minutes of a one-hour airing is a partial");
        assert!(note.starts_with("capture ended early"), "{note}");
        assert!(
            note.contains("10 min of video for a 60 min window"),
            "the note says how short, in the library's own words: {note}"
        );

        // A capture the library never measured (a fragmented MP4 cut short)
        // falls back to when its last byte landed.
        let note = partial_reason(&airing, None, Some(start + 600_000), now)
            .expect("a file that stopped writing 10 minutes in is a partial");
        assert!(note.contains("stopped writing 10 min"), "{note}");
        assert!(
            partial_reason(&airing, None, Some(start + hour), now).is_none(),
            "a file written to the window's end filled it"
        );
        assert!(
            partial_reason(&airing, None, None, now).is_none(),
            "no evidence is not a failure"
        );

        // Windows the recorder did not close out as finished prove nothing:
        // a cancelled airing is a person stopping it, a running one may still
        // be filling, and failed/missed are the other worker's rows.
        for status in ["cancelled", "recording", "failed", "missed"] {
            assert!(
                partial_reason(&window(start + hour, status), Some(60), Some(start + 60_000), now)
                    .is_none(),
                "{status} must never be called a new partial"
            );
        }
        // An airing that is still running, and one too short to judge.
        assert!(partial_reason(&airing, Some(60), Some(start + 60_000), start + hour / 2).is_none());
        assert!(
            partial_reason(&window(start + 90_000, "completed"), Some(10), Some(start + 10_000), now)
                .is_none(),
            "an airing under two minutes cannot be judged"
        );
    }

    /// A capture that says it completed while holding ten minutes of a one-hour
    /// airing, plus the schedule row that asked for it and the guide's next
    /// airing — the fixture both repair tests start from.
    fn partial_fixture(dir: &Path) -> (PathBuf, PathBuf, Store) {
        let root = dir.join("recordings");
        std::fs::create_dir_all(&root).unwrap();
        let now = crate::store::now_ms();
        let media = root.join("Bull_ION_Plus_20261020T120000Z.mp4");
        std::fs::write(&media, vec![0u8; 2_000_000]).unwrap();
        backdate(&media);
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let airing_start = now - 3 * 3_600_000;
        store
            .recordings_upsert(
                &media.to_string_lossy(),
                "iptv",
                Some("Bull"),
                Some("ION Plus"),
                &crate::feed_briefing::iso_from_ms(airing_start),
                600,
                2_000_000,
                "mp4",
            )
            .unwrap();
        // The recorder saw ffmpeg exit 0 and called it a finished recording.
        store
            .recordings_mark_status(&media.to_string_lossy(), "completed", None)
            .unwrap();
        let row = DvrSchedule {
            id: format!("IONTV.us:0:{airing_start}"),
            station_id: "IONTV.us".into(),
            program_id: 0,
            show_title: "Bull".into(),
            episode_title: None,
            description: None,
            channel_name: "ION Plus".into(),
            stream_url: "https://cdn.test/ion.m3u8".into(),
            start_time_ms: airing_start,
            end_time_ms: airing_start + 3_600_000,
            created_at_ms: airing_start - 600_000,
            status: "completed".into(),
            series_key: Some("IONTV.us::Bull".into()),
            file_path: Some(media.to_string_lossy().into_owned()),
            size_bytes: Some(2_000_000),
            error: None,
        };
        assert!(store.dvr_schedule(&row).unwrap());
        let next = now + 3_600_000;
        store
            .epg_replace_stations(
                &["IONTV.us".to_string()],
                &[crate::store::EpgProgramRow {
                    station_id: "IONTV.us".into(),
                    start_ms: next,
                    end_ms: next + 1_800_000,
                    title: "Bull".into(),
                    description: None,
                    category: Some("Drama".into()),
                    episode_title: None,
                    icon_url: None,
                }],
                "test",
            )
            .unwrap();
        (media, root, store)
    }

    /// The app records a CUT on the airing itself: a continued airing has more
    /// than one part, and that is proof the recorder was stopped mid-airing.
    /// A joined airing that still came out short must say so instead of reading
    /// like a source drop — the deploy record is a script's file, this one is
    /// the engine's own bookkeeping.
    #[test]
    fn a_continued_airing_says_it_was_cut() {
        let dir = temp_dir("partial-cuts");
        let (media, root, store) = partial_fixture(&dir);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let schedule = store.dvr_list().unwrap()[0].clone();

        // One part: the airing simply went short.
        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                ..Default::default()
            },
        )
        .unwrap();
        let note = survey["partialCaptures"][0]["note"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(note.contains("ended early"), "{note}");
        assert!(!note.contains("cut and continued"), "{note}");

        // Two parts: the recorder was stopped and continued once.
        store
            .dvr_note_capture_started(&schedule.id, &media.to_string_lossy())
            .unwrap();
        store
            .dvr_note_capture_started(&schedule.id, "/rec/Bull_part2.mp4")
            .unwrap();
        // The note is written onto the row by the engine's bookkeeping; the
        // window must still read as closed out for the rule to judge it.
        store.dvr_set_status(&schedule.id, "completed", None).unwrap();
        assert_eq!(store.dvr_parts(&schedule.id).unwrap().len(), 2);

        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                ..Default::default()
            },
        )
        .unwrap();
        let note = survey["partialCaptures"][0]["note"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            note.contains("cut and continued 1 time(s) mid-airing"),
            "the airing says what happened to it: {note}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The whole sequence the request names: identify → mark failed → diagnose
    /// → book the next airing → clear. A partial is a capture that says it
    /// succeeded, so nothing else in the app would ever look at it.
    #[test]
    fn recover_marks_deletes_and_rebooks_a_partial_capture() {
        let dir = temp_dir("recover");
        let (media, root, store) = partial_fixture(&dir);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        // What the guide says the show's next airing is: the booking must be
        // that window, not one this pass invented.
        let next = store
            .epg_next_airing("IONTV.us", "Bull", crate::store::now_ms())
            .unwrap()
            .expect("the fixture's next airing")
            .start_ms;

        // The survey sees it first, read-only, so a person is told before
        // anything is cleared.
        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(survey["partials"], json!(1), "{survey}");
        assert_eq!(
            survey["partialCaptures"][0]["note"],
            json!("capture ended early — 10 min of video for a 60 min window (source drop or app exit)"),
            "{survey}"
        );
        assert!(media.is_file(), "a survey changes nothing");

        let dry = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Recover,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(dry["count"], json!(1), "{dry}");
        assert_eq!(dry["markedFailed"], json!(1), "{dry}");
        assert_eq!(dry["deleted"], json!(1), "{dry}");
        assert_eq!(dry["rescheduled"], json!(1), "{dry}");
        assert!(dry["note"].as_str().unwrap().starts_with("Dry run:"), "{dry}");
        assert!(media.is_file(), "a dry run deletes nothing");
        assert_eq!(
            store.recordings_list(10).unwrap()[0].status.as_deref(),
            Some("completed"),
            "a dry run marks nothing"
        );
        assert_eq!(store.dvr_list().unwrap().len(), 1, "a dry run books nothing");

        let out = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Recover,
                dry_run: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["markedFailed"], json!(1), "{out}");
        assert_eq!(out["deleted"], json!(1), "{out}");
        assert_eq!(out["rescheduled"], json!(1), "{out}");
        assert!(!media.exists(), "the partial's media is cleared");
        assert!(store.recordings_list(10).unwrap().is_empty(), "and its row with it");
        let schedules = store.dvr_list().unwrap();
        let booked = schedules
            .iter()
            .find(|row| row.status == "scheduled")
            .expect("the next airing is booked");
        assert_eq!(booked.start_time_ms, next);
        assert_eq!(
            booked.stream_url, "https://cdn.test/ion.m3u8",
            "the feed that was missed, not an invented one"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A capture written next to this one, for the same show, starting at
    /// `started_ms` — the shape of a DVR continuation.
    fn add_live_capture(root: &Path, store: &Store, started_ms: i64) {
        let live = root.join(format!("Bull_ION_Plus_{started_ms}.mp4"));
        std::fs::write(&live, vec![0u8; 1024]).unwrap();
        store
            .recordings_upsert(
                &live.to_string_lossy(),
                "iptv",
                Some("Bull"),
                Some("ION Plus"),
                &crate::feed_briefing::iso_from_ms(started_ms),
                0,
                1024,
                "mp4",
            )
            .unwrap();
    }

    /// A part of the SAME airing still being written is off limits: the DVR
    /// continues a dead capture into a second file and joins the parts when the
    /// airing ends, so the earlier part is legitimately short and about to be
    /// consumed by that join. Deleting it here would break the recording.
    #[test]
    fn a_part_with_a_continuation_in_flight_is_never_judged_partial() {
        let dir = temp_dir("recover-inflight");
        let (media, root, store) = partial_fixture(&dir);
        // The continuation began inside the airing (a join cannot happen
        // without time left in the window) and is still being written.
        let airing_start = crate::store::now_ms() - 3 * 3_600_000;
        add_live_capture(&root, &store, airing_start + 30 * 60_000);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        let survey = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Report,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(survey["partials"], json!(0), "{survey}");

        let out = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Recover,
                dry_run: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["count"], json!(0), "{out}");
        assert!(media.is_file(), "the first part is kept for the join");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ...but a LATER capture of the same show is not a continuation of this
    /// airing. A channel running one programme back-to-back for hours always has
    /// a capture being written, and protecting every part of it would mean the
    /// last hour's truncation was never judged.
    #[test]
    fn the_next_hour_of_a_marathon_does_not_protect_the_last_hour() {
        let dir = temp_dir("recover-marathon");
        let (media, root, store) = partial_fixture(&dir);
        // An hour after the fixture's airing ended — the next showing.
        add_live_capture(&root, &store, crate::store::now_ms() - 60_000);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();

        let out = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Recover,
                dry_run: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["count"], json!(1), "{out}");
        assert!(!media.exists(), "the truncated part is cleared");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `worthlessOnly` is the one way to keep the media: the row is still
    /// corrected and the airing still rebooked, but nothing is deleted.
    #[test]
    fn a_partial_keeps_its_media_when_the_caller_asks_to_keep_it() {
        let dir = temp_dir("recover-keep");
        let (media, root, store) = partial_fixture(&dir);
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let out = run(
            &store,
            &root,
            &catalog,
            &Request {
                action: Action::Recover,
                dry_run: false,
                worthless_only: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["keptPlayable"], json!(1), "{out}");
        assert_eq!(out["deleted"], json!(0), "{out}");
        assert!(media.is_file(), "the media stays when the caller asked");
        let row = &store.recordings_list(10).unwrap()[0];
        assert_eq!(
            row.status.as_deref(),
            Some("failed"),
            "the row is honest about what happened"
        );
        assert!(
            row.error.as_deref().unwrap_or_default().contains("ended early"),
            "and carries the reason: {row:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
