//! Recording what the app thinks the user would have asked for.
//!
//! The DVR only records what somebody scheduled. This module reads what the
//! user actually watches — their recordings, their library genres and the
//! shows they asked to follow — and looks for the SAME kind of thing in the
//! locally collected guide, so a show they like can turn up without having
//! been booked by hand.
//!
//! Three rules, all of them about not being a machine that fills a disk:
//!
//! * **The candidate list is deterministic.** Guide airings are filtered and
//!   scored by the user's own history before a model is asked anything. The
//!   model ranks THAT list (it may not invent a title, and an unknown index is
//!   dropped) — the "rules first, model second" posture the failure diagnoser
//!   uses, for the same reason: a model asked open-endedly invents programmes.
//! * **Off by default, and two levels of it.** `off` does nothing; `suggest`
//!   writes a list a person confirms with one press; `auto` books the
//!   strongest few itself. Both working modes are opt-in.
//! * **Nothing is booked twice, and a dismissal is forever.** An airing with a
//!   non-cancelled schedule row is never offered again, and a dismissed airing
//!   is remembered until it has passed.
//!
//! A station is a candidate when this process knows how to record it: an IPTV
//! station's stream URL comes from the bundled catalog, and a broadcast
//! (Schedules Direct) station's from the `station_mappings` row its tuner
//! channel was saved under — the same resolution the web player does
//! (`resolvePlayableStreamUrl` → `normalizeBroadcastChannelUrl`). An OTA station
//! with no mapping has nothing to tune, so it is skipped rather than guessed at.
//! The engine still owns the OTA budget: a booked airing that loses the tuner
//! race is deferred with its reason, exactly as a hand-scheduled one is.
//!
//! `THEDOREY_AUTO_RECORD=0` disables the worker.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::iptv_catalog::Catalog;
use crate::library_organize::genre_components;
use crate::store::{DvrSchedule, EpgProgramRow, LibraryRecording, SeriesRule, Store};

/// `THEDOREY_AUTO_RECORD=0` stops the background worker.
pub const WORKER_ENV_OFF: &str = "THEDOREY_AUTO_RECORD";

/// How the app is allowed to act on its own suggestions.
pub const MODE_PREF: &str = "auto_record";

/// Score an airing needs before `auto` books it without being asked. A show
/// the user has recorded at least once clears this; a genre-only guess does
/// not (those are suggestions to confirm, never bookings to discover later).
const AUTO_BOOK_MIN_SCORE: u32 = 55;

/// Most airings one pass will book by itself. A pass must not spend a whole
/// night's tuners on its own reading of the user's taste.
const MAX_AUTO_BOOKINGS: usize = 2;

/// Airings offered per pass, and how many of them the model is asked about
/// (a longer list does not make a better ranking, and every extra row is
/// prompt the model has to read).
const MAX_CANDIDATES: usize = 12;

/// Slots reserved for titles the library does NOT already have, and they lead
/// the offered list.
///
/// Scores are not comparable across rules — a series rule is 70 and a library
/// title 55–65 while a "new show in a genre you watch" is 30 — so ranking a
/// whole window by score alone offers nothing but repeats. Measured on a real
/// library (bench 2026-10-27): one day's window scored 24 series-rule and 32
/// library airings against 6 genre matches, and all twelve offered slots went
/// to the repeats. The panel exists to answer "what should I watch that I am
/// not already recording", so half the list is theirs.
const FRESH_SHARE: usize = MAX_CANDIDATES / 2;

/// How far ahead a pass looks. The stored guide keeps about a day, so asking
/// for more only makes the pass slower.
const HORIZON_MS: i64 = 24 * 3_600_000;

/// Rows read out of the guide for one pass.
const EPG_ROWS: i64 = 2_000;

/// Where the queue lives, and the files beside it.
const SUGGESTIONS_FILE: &str = "suggestions.json";
const DISMISSED_FILE: &str = "dismissed.json";
/// Dismissals are remembered for this long past the airing's start.
const DISMISSED_KEEP_MS: i64 = 3 * 86_400_000;

const TICK_SECS: u64 = 3 * 3600;
const FIRST_PASS_SECS: u64 = 240;

// ---------------------------------------------------------------------------
// What the user watches
// ---------------------------------------------------------------------------

/// The taste signal, built from rows the app already stores.
#[derive(Debug, Clone, Default)]
pub struct Taste {
    /// Normalized show title → how many captures the library holds.
    shows: BTreeMap<String, u32>,
    /// A show's display spelling, so a suggestion reads like the library does.
    labels: BTreeMap<String, String>,
    /// Titles the user asked to record every episode of (series rules).
    series: BTreeSet<String>,
    /// Normalized genre → captures, resolved by the organizer (or read from
    /// the row's own column where a genre pass wrote one).
    genres: BTreeMap<String, u32>,
    /// A genre's display spelling, so the panel reads "Drama" like the guide
    /// does instead of the normalized key the counts are filed under.
    genre_labels: BTreeMap<String, String>,
}

impl Taste {
    pub fn build(
        library: &[LibraryRecording],
        rules: &[SeriesRule],
        scheduled: &[DvrSchedule],
    ) -> Taste {
        Taste::build_with_genres(library, rules, scheduled, &BTreeMap::new())
    }

    /// The taste signal, with genres resolved for rows that carry none of
    /// their own.
    ///
    /// `genres` maps a capture's `file_path` to the genre the organizer
    /// resolves for it and WHERE it came from (`library_organize::
    /// genres_for_rows`) — the column is only written under the genre layout,
    /// so most libraries have NULL there and the genre half of the signal was
    /// dead in production until the live probe caught it (2026-10-27).
    pub fn build_with_genres(
        library: &[LibraryRecording],
        rules: &[SeriesRule],
        scheduled: &[DvrSchedule],
        genres: &BTreeMap<String, (String, &'static str)>,
    ) -> Taste {
        let mut taste = Taste::default();
        for row in library
            .iter()
            .cloned()
            .chain(scheduled.iter().map(library_row_of))
        {
            // A failure is not a taste: nobody watched what broke.
            if row
                .status
                .as_deref()
                .map(|s| s.eq_ignore_ascii_case("failed"))
                .unwrap_or(false)
            {
                continue;
            }
            if let Some(title) = row.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                *taste.shows.entry(normalize(title)).or_insert(0) += 1;
                taste
                    .labels
                    .entry(normalize(title))
                    .or_insert_with(|| title.to_string());
            }
            let genre = row
                .genre
                .as_deref()
                .map(str::trim)
                .filter(|g| !g.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    // The show's own guide row (or a genre a past genre-layout
                    // pass wrote) — not the resolver's last-resort AI tag. An
                    // `ai` answer is already vetted against the guide's
                    // vocabulary, but it is a tag on ONE old capture rather
                    // than a claim about the show, and the show-title path
                    // already carries those shows.
                    genres
                        .get(&row.file_path)
                        .filter(|(_, source)| *source != "ai")
                        .map(|(genre, _)| genre.clone())
                });
            for component in genre.as_deref().map(genre_components).unwrap_or_default() {
                let key = normalize(component);
                if key.is_empty() {
                    continue;
                }
                *taste.genres.entry(key.clone()).or_insert(0) += 1;
                taste
                    .genre_labels
                    .entry(key)
                    .or_insert_with(|| component.to_string());
            }
        }
        for rule in rules.iter().filter(|rule| rule.enabled) {
            taste
                .series
                .insert(normalize(rule.show_title.trim()));
        }
        taste
    }

    /// The genres the user records most, strongest first — this is what a
    /// "new show in a genre you watch" suggestion is allowed to use.
    pub fn top_genres(&self, limit: usize) -> Vec<(String, u32)> {
        let mut genres: Vec<(String, u32)> = self
            .genres
            .iter()
            .map(|(key, count)| {
                (
                    self.genre_labels
                        .get(key)
                        .cloned()
                        .unwrap_or_else(|| key.clone()),
                    *count,
                )
            })
            .collect();
        genres.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        genres.truncate(limit);
        genres
    }

    /// The shows the user watches, strongest first (for the panel and the
    /// prompt's context).
    pub fn top_shows(&self, limit: usize) -> Vec<(String, u32)> {
        let mut shows: Vec<(String, u32)> = self
            .shows
            .iter()
            .map(|(key, count)| (self.labels.get(key).cloned().unwrap_or_else(|| key.clone()), *count))
            .collect();
        shows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        shows.truncate(limit);
        shows
    }

    fn show_count(&self, title: &str) -> u32 {
        self.shows.get(&normalize(title)).copied().unwrap_or(0)
    }

    fn is_series(&self, title: &str) -> bool {
        self.series.contains(&normalize(title))
    }

    /// The genre this AIRING shares with the library, in the panel's
    /// spelling, and how much of the library carries it.
    ///
    /// Matched component by component, never as one string: an airing carries
    /// a single category while the guide files a programme under a LIST
    /// ("Crime drama, Mystery, Thriller, Series"), so looking the joined
    /// string up in the genre map matched almost nothing — bench 2026-10-27:
    /// 6 of 1,435 airings in a day's window scored by genre, which is why
    /// every offered slot was a show the library already had. This is the
    /// matching side of the split `genre_components` already does for the
    /// library side. The strongest shared component is the one reported.
    fn genre_match(&self, category: Option<&str>) -> Option<(String, u32)> {
        let mut best: Option<(String, u32)> = None;
        for component in category.map(genre_components).unwrap_or_default() {
            let key = normalize(component);
            let Some(count) = self.genres.get(&key).copied().filter(|count| *count > 0) else {
                continue;
            };
            if best
                .as_ref()
                .map(|(_, best_count)| *best_count >= count)
                .unwrap_or(false)
            {
                continue;
            }
            best = Some((
                self.genre_labels
                    .get(&key)
                    .cloned()
                    .unwrap_or_else(|| component.to_string()),
                count,
            ));
        }
        best
    }
}

// `genre_components` lives with the organizer (`library_organize`), the module
// that owns the genre vocabulary and the folders: the taste signal keys every
// component of a resolved list while a FOLDER takes the first one
// (`primary_genre`), and one shared split is what keeps those two readings of
// the same string honest.

/// A DVR row as a library-shaped row, so one loop can read both.
fn library_row_of(row: &DvrSchedule) -> LibraryRecording {
    LibraryRecording {
        file_path: row.file_path.clone().unwrap_or_default(),
        kind: "dvr".into(),
        title: Some(row.show_title.clone()),
        channel: Some(row.channel_name.clone()),
        started_at: crate::feed_briefing::iso_from_ms(row.start_time_ms),
        duration_seconds: Some((row.end_time_ms - row.start_time_ms) / 1_000),
        size_bytes: row.size_bytes,
        container: None,
        status: Some(row.status.clone()),
        error: row.error.clone(),
        genre: None,
    }
}

// ---------------------------------------------------------------------------
// Scoring (pure — testable with no model and no guide)
// ---------------------------------------------------------------------------

/// One airing the app thinks is worth recording, and why.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub station_id: String,
    pub channel: String,
    pub title: String,
    pub episode_title: Option<String>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub stream_url: String,
    /// The guide's category, for the prompt and the panel.
    pub category: Option<String>,
    pub score: u32,
    pub reason: String,
    /// `series` | `show` | `genre` — what put it on the list.
    pub basis: &'static str,
}

impl Candidate {
    /// What the panel and the dismissal list key on: one airing, one key.
    pub fn key(&self) -> String {
        format!("{}@{}", self.station_id, self.start_ms)
    }

    fn to_json(&self) -> Value {
        json!({
            "key": self.key(),
            "stationId": self.station_id,
            "channel": self.channel,
            "title": self.title,
            "episodeTitle": self.episode_title,
            "start": crate::feed_briefing::iso_from_ms(self.start_ms),
            "end": crate::feed_briefing::iso_from_ms(self.end_ms),
            "at": self.start_ms,
            "category": self.category,
            "score": self.score,
            "reason": self.reason,
            "basis": self.basis,
        })
    }
}

/// Score one guide airing against the user's history, or skip it.
///
/// A show the user follows outranks one they merely watched; a title nobody
/// has recorded is only interesting when the guide files it under a genre the
/// library is full of.
fn score_airing(row: &EpgProgramRow, taste: &Taste) -> Option<(u32, String, &'static str)> {
    let title = row.title.trim();
    if title.is_empty() {
        return None;
    }
    if taste.is_series(title) {
        return Some((
            70,
            format!("you record every episode of “{title}”"),
            "series",
        ));
    }
    let watched = taste.show_count(title);
    if watched >= 3 {
        return Some((
            65,
            format!("“{title}” is in your library {watched} times"),
            "show",
        ));
    }
    if watched > 0 {
        return Some((
            55,
            format!("you have recorded “{title}” before"),
            "show",
        ));
    }
    // Nothing in the library carries this title, so a genre it shares with the
    // library is the whole reason it is on the list — say WHICH genre and how
    // much of the library stands behind it.
    let (genre, in_genre) = taste.genre_match(row.category.as_deref())?;
    Some((
        30,
        format!("new to you — it shares {genre} with {in_genre} capture(s) in your library"),
        "genre",
    ))
}

/// Build the deterministic candidate list: airings in the window that score,
/// minus anything already booked (at that start, on that station) or already
/// dismissed by the user.
pub fn build_candidates(
    rows: &[EpgProgramRow],
    taste: &Taste,
    streams: &BTreeMap<String, String>,
    channels: &BTreeMap<String, String>,
    taken: &BTreeSet<String>,
    dismissed: &BTreeSet<String>,
    now: i64,
) -> Vec<Candidate> {
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut out: Vec<Candidate> = Vec::new();
    for row in rows {
        if row.start_ms <= now || row.start_ms >= now + HORIZON_MS {
            continue;
        }
        let Some(stream_url) = streams.get(&row.station_id) else {
            // OTA/rail channels have no stream to record here; the note says so.
            continue;
        };
        let key = format!("{}@{}", row.station_id, row.start_ms);
        if taken.contains(&key) || dismissed.contains(&key) || !seen.insert(key.clone()) {
            continue;
        }
        let Some((score, reason, basis)) = score_airing(row, taste) else {
            continue;
        };
        out.push(Candidate {
            station_id: row.station_id.clone(),
            channel: channels
                .get(&row.station_id)
                .cloned()
                .unwrap_or_else(|| row.station_id.clone()),
            title: row.title.trim().to_string(),
            episode_title: row.episode_title.clone(),
            start_ms: row.start_ms,
            end_ms: row.end_ms,
            stream_url: stream_url.clone(),
            category: row.category.clone(),
            score,
            reason,
            basis,
        });
    }
    // Strongest first, then soonest — the order a person would want to read.
    out.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.start_ms.cmp(&b.start_ms))
    });
    // Half the slots belong to titles the library does not already have, and
    // they keep the lead: each half is strongest-first, and the two halves are
    // deliberately not ranked against each other (see `FRESH_SHARE`).
    let (mut fresh, mut known): (Vec<Candidate>, Vec<Candidate>) = out
        .into_iter()
        .partition(|candidate| candidate.basis == "genre");
    let take_fresh = fresh.len().min(FRESH_SHARE);
    let take_known = known.len().min(MAX_CANDIDATES - take_fresh);
    // A window with nothing unfamiliar is not a SHORT list: whichever half ran
    // out has its slots filled with more of the other one.
    let spare = MAX_CANDIDATES - take_fresh - take_known;
    let extra_fresh = (fresh.len() - take_fresh).min(spare);
    let mut offered: Vec<Candidate> = Vec::new();
    offered.extend(fresh.drain(..take_fresh + extra_fresh));
    offered.extend(known.drain(..take_known));
    offered
}

/// Whether `auto` mode may book this airing without being asked.
///
/// A genre-only guess NEVER is, whatever score the model gave it: "there is a
/// drama on" is a suggestion to confirm, never a recording the user discovers
/// later. Everything weaker than a show the user actually records is likewise
/// a suggestion.
fn auto_bookable(candidate: &Candidate) -> bool {
    candidate.basis != "genre" && candidate.score >= AUTO_BOOK_MIN_SCORE
}

/// Read the model's ranking out of its answer.
///
/// The shape asked for is `{"picks":[{"i":<index>,"score":<0-100>,"why":"…"}]}`;
/// anything else (prose, a fenced block, an index that is not on the list) is
/// simply not applied, leaving the deterministic score in place.
pub fn parse_ranking(text: &str, len: usize) -> Vec<(usize, u32, Option<String>)> {
    let Some(start) = text.find('{') else {
        return Vec::new();
    };
    let Some(end) = text.rfind('}') else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text[start..=end]) else {
        return Vec::new();
    };
    let picks = value
        .get("picks")
        .or_else(|| value.get("ranking"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for pick in picks {
        let Some(index) = pick
            .get("i")
            .or_else(|| pick.get("index"))
            .and_then(Value::as_i64)
            .map(|i| i as usize)
        else {
            continue;
        };
        if index >= len {
            continue;
        }
        let score = pick
            .get("score")
            .and_then(Value::as_i64)
            .map(|s| s.clamp(0, 100) as u32)
            .unwrap_or(0);
        let why = pick
            .get("why")
            .or_else(|| pick.get("reason"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(160).collect());
        out.push((index, score, why));
    }
    out
}

/// Ask the model to rank the candidate list. A dead model costs nothing: the
/// deterministic scores stand and the status says `model: null`.
fn apply_model(candidates: &mut [Candidate], taste: &Taste) -> Option<String> {
    let model = crate::ollama::model_for("analysis");
    let mut list = String::new();
    for (i, candidate) in candidates.iter().enumerate() {
        // The deterministic reason rides along: it is what tells the model
        // which airings the viewer ALREADY has (a repeat) and which are
        // unfamiliar titles matched on a genre — the distinction the ranking
        // exists to weigh.
        list.push_str(&format!(
            "{i}. {}{} — {} on {} ({}) — {}\n",
            candidate.title,
            candidate
                .episode_title
                .as_deref()
                .map(|e| format!(" ({e})"))
                .unwrap_or_default(),
            crate::feed_briefing::iso_from_ms(candidate.start_ms),
            candidate.channel,
            candidate.category.as_deref().unwrap_or("no category"),
            candidate.reason,
        ));
    }
    let watched = taste
        .top_shows(12)
        .iter()
        .map(|(title, count)| format!("{title} ({count})"))
        .collect::<Vec<_>>()
        .join(", ");
    let genres = taste
        .top_genres(6)
        .iter()
        .map(|(genre, count)| format!("{genre} ({count})"))
        .collect::<Vec<_>>()
        .join(", ");
    let system = "You rank TV airings for one viewer. You are given their \
                  viewing history and a numbered list of upcoming airings. Each \
                  line says why it is on the list: it is either a show the \
                  viewer ALREADY records (a repeat, already in their library) or \
                  a title they do NOT have that shares a genre with it. The list \
                  exists to find something to watch that they are not already \
                  recording, so an unfamiliar title matching a genre they record \
                  is worth more than one more airing of a show they already \
                  have. \
                  Answer with JSON only: {\"picks\":[{\"i\":<index>,\"score\":<0-100>,\
                  \"why\":\"<at most 12 words, why THIS viewer would want it>\"}]}. \
                  Use only indexes from the list. Be conservative: a low score \
                  is a fine answer, and inventing a reason the history does not \
                  support is worse than a low score.";
    let user = format!(
        "Shows I watch (times in my library): {watched}\n\
         Genres my library is full of: {genres}\n\n\
         Upcoming airings:\n{list}\n\
         Rank every airing I would plausibly want recorded — a new title in one \
         of my genres over another airing of something I already have. JSON only."
    );
    let answer = crate::ollama::chat_json(system, &user, Some(&model)).ok()?;
    let ranking = parse_ranking(&answer, candidates.len());
    if ranking.is_empty() {
        return None;
    }
    for (index, score, why) in ranking {
        let candidate = &mut candidates[index];
        candidate.score = score;
        if let Some(why) = why {
            candidate.reason = why;
        }
    }
    Some(model)
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

fn dir(app_data: &Path) -> PathBuf {
    app_data.join("auto-record")
}

pub fn status_path(app_data: &Path) -> PathBuf {
    dir(app_data).join(SUGGESTIONS_FILE)
}

fn dismissed_path(app_data: &Path) -> PathBuf {
    dir(app_data).join(DISMISSED_FILE)
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let body = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.part");
    std::fs::write(&temp, body).map_err(|e| format!("write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, path).map_err(|e| format!("write {}: {e}", path.display()))
}

fn read_json(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
}

pub fn load_status(app_data: &Path) -> Option<Value> {
    read_json(&status_path(app_data))
}

pub fn save_status(app_data: &Path, status: &Value) -> Result<(), String> {
    write_json(&status_path(app_data), status)
}

/// Dismissed airings, forgetting the ones that have already passed.
fn load_dismissed(app_data: &Path, now: i64) -> BTreeSet<String> {
    let stored = read_json(&dismissed_path(app_data))
        .and_then(|value| value.get("keys").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    stored
        .into_iter()
        .filter_map(|key| key.as_str().map(str::to_string))
        // `station@startMs`: an entry whose airing started long ago says
        // nothing about what to offer now.
        .filter(|key| {
            key.rsplit('@')
                .next()
                .and_then(|ms| ms.parse::<i64>().ok())
                .map(|start| now - start < DISMISSED_KEEP_MS)
                .unwrap_or(false)
        })
        .collect()
}

fn save_dismissed(app_data: &Path, keys: &BTreeSet<String>) -> Result<(), String> {
    write_json(
        &dismissed_path(app_data),
        &json!({ "keys": keys.iter().cloned().collect::<Vec<_>>() }),
    )
}

/// The mode the user chose (`off`, `suggest`, `auto`).
pub fn mode(store: &Store) -> String {
    match store
        .pref_get(MODE_PREF)
        .ok()
        .flatten()
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("suggest") | Some("1") | Some("on") | Some("true") => "suggest".to_string(),
        Some("auto") | Some("automatic") | Some("book") => "auto".to_string(),
        _ => "off".to_string(),
    }
}

/// Is the worker worth waking up for at all?
fn active(store: &Store) -> bool {
    mode(store) != "off"
}

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------

/// Book one airing. Minted exactly like the app's own scheduler does for a
/// guide-only airing: the airing's start stamp is the programme number (the
/// stored guide carries no Schedules Direct id), and one row per airing.
fn book(store: &Store, candidate: &Candidate, now: i64) -> Result<Value, String> {
    let plan = DvrSchedule {
        id: format!(
            "{}:{}:{}",
            candidate.station_id, candidate.start_ms, candidate.start_ms
        ),
        station_id: candidate.station_id.clone(),
        program_id: candidate.start_ms,
        show_title: candidate.title.clone(),
        episode_title: candidate.episode_title.clone(),
        description: None,
        channel_name: candidate.channel.clone(),
        stream_url: candidate.stream_url.clone(),
        start_time_ms: candidate.start_ms,
        end_time_ms: candidate.end_ms,
        created_at_ms: now,
        status: "scheduled".to_string(),
        series_key: None,
        file_path: None,
        size_bytes: None,
        error: None,
    };
    // One airing, one row — checked by (station, start) rather than by id, so
    // pressing a suggestion twice (or after a series rule already booked the
    // same airing) is idempotent instead of rewriting the row.
    let already = store.dvr_list()?.into_iter().any(|row| {
        row.status != "cancelled"
            && row.station_id == plan.station_id
            && row.start_time_ms == plan.start_time_ms
    });
    if already {
        return Ok(json!({
            "key": candidate.key(),
            "booked": false,
            "alreadyScheduled": true,
            "reason": "that airing is already in the queue — nothing was written",
            "title": candidate.title,
            "channel": candidate.channel,
            "start": crate::feed_briefing::iso_from_ms(candidate.start_ms),
        }));
    }
    let created = store.dvr_schedule(&plan)?;
    Ok(json!({
        "key": candidate.key(),
        "booked": created,
        // The store refuses a second row for one airing: the airing is
        // covered, which is a success, not a failure.
        "alreadyScheduled": !created,
        "title": candidate.title,
        "channel": candidate.channel,
        "start": crate::feed_briefing::iso_from_ms(candidate.start_ms),
        "score": candidate.score,
        "basis": candidate.basis,
    }))
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

/// Survey the guide, rank what fits the user's history, and (in `auto` mode)
/// book the strongest few. Returns the status document it stored.
pub fn run_pass(
    store: &Store,
    catalog: &Catalog,
    recordings: &Path,
    app_data: &Path,
) -> Result<Value, String> {
    let now = crate::store::now_ms();
    let mode = mode(store);
    let library = store.recordings_list(5_000)?;
    let rules = store.series_list()?;
    let schedules = store.dvr_list()?;
    // Genres come from the organizer's resolver, not the `recordings.genre`
    // column, which is NULL until a genre-layout pass has run.
    let genres = crate::library_organize::genres_for_rows(store, catalog, recordings, &library);
    let taste = Taste::build_with_genres(&library, &rules, &schedules, &genres);

    // Airings already covered (any non-cancelled row), and stations this
    // process can actually record from (see the module note about OTA).
    let taken: BTreeSet<String> = schedules
        .iter()
        .filter(|row| row.status != "cancelled")
        .map(|row| format!("{}@{}", row.station_id, row.start_time_ms))
        .collect();
    let dismissed = load_dismissed(app_data, now);

    let rows = store.epg_programs_between(now, now + HORIZON_MS, EPG_ROWS)?;
    let mut streams: BTreeMap<String, String> = BTreeMap::new();
    let mut channels: BTreeMap<String, String> = BTreeMap::new();
    for station_id in rows.iter().map(|row| row.station_id.as_str()) {
        if streams.contains_key(station_id) {
            continue;
        }
        if let Some(station) = catalog.station(station_id) {
            channels.insert(station_id.to_string(), station.name.clone());
            let url = station
                .stream_url
                .clone()
                .or_else(|| station.streams.first().cloned())
                .filter(|u| !u.trim().is_empty());
            if let Some(url) = url {
                streams.insert(station_id.to_string(), url);
            }
        }
    }
    // Broadcast stations: the catalog does not carry them, the tuner channel
    // saved in the station mapping does. This is what makes an OTA show
    // (Schedules Direct guide, `atsc://rf=N;program=P`) suggestable and
    // bookable — the same rows the web player resolves when it tunes.
    for mapping in store.station_mappings_list()? {
        let station_id = mapping.station_id.trim();
        if station_id.is_empty() || streams.contains_key(station_id) {
            continue;
        }
        let Some(url) = broadcast_url(&mapping.channel_url) else {
            continue;
        };
        streams.insert(station_id.to_string(), url);
        let label = mapping
            .channel_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| station_label(station_id));
        channels.insert(station_id.to_string(), label);
    }

    let mut candidates = build_candidates(
        &rows, &taste, &streams, &channels, &taken, &dismissed, now,
    );

    let mut model = None;
    if !candidates.is_empty() && mode != "off" {
        model = apply_model(&mut candidates, &taste);
    }

    let mut booked: Vec<Value> = Vec::new();
    if mode == "auto" {
        for candidate in candidates
            .iter()
            .filter(|candidate| auto_bookable(candidate))
            .take(MAX_AUTO_BOOKINGS)
        {
            let record = book(store, candidate, now)?;
            if record["booked"] == json!(true) {
                booked.push(record);
            }
        }
    }
    let booked_keys: BTreeSet<String> = booked
        .iter()
        .filter_map(|record| record.get("key").and_then(Value::as_str).map(str::to_string))
        .collect();

    let offered: Vec<Value> = candidates
        .iter()
        .map(|candidate| {
            let mut value = candidate.to_json();
            value["booked"] = json!(booked_keys.contains(&candidate.key()));
            // `auto` mode already acted on the strong ones; say which.
            value
        })
        .collect();

    let status = json!({
        "generatedMs": now,
        "mode": mode,
        "model": model,
        "windowEndMs": now + HORIZON_MS,
        "tasteShows": taste
            .top_shows(10)
            .into_iter()
            .map(|(title, count)| json!({ "title": title, "count": count }))
            .collect::<Vec<_>>(),
        "genres": taste
            .top_genres(6)
            .into_iter()
            .map(|(genre, count)| json!({ "genre": genre, "count": count }))
            .collect::<Vec<_>>(),
        "candidates": offered,
        "booked": booked,
        "note": note_for(mode.as_str(), &candidates, &booked, rows.is_empty()),
    });
    save_status(app_data, &status)?;
    Ok(status)
}

fn note_for(mode: &str, candidates: &[Candidate], booked: &[Value], guide_empty: bool) -> String {
    if guide_empty {
        return "The stored guide is empty, so there is nothing to suggest. The guide is \
                collected for the channels you have starred and refreshed on demand."
            .to_string();
    }
    match mode {
        "off" => "Suggestions are off. This is what the app would offer; turn them on to keep \
                  them (and to have `auto` record the strongest few)."
            .to_string(),
        "auto" => {
            if booked.is_empty() {
                format!(
                    "Nothing cleared the bar to record automatically ({} suggestion(s) are \
                     waiting for a press).",
                    candidates.len()
                )
            } else {
                format!(
                    "Recorded {} airing(s) for you; {} more suggestion(s) are waiting.",
                    booked.len(),
                    candidates.len().saturating_sub(booked.len())
                )
            }
        }
        _ => {
            if candidates.is_empty() {
                "No airing in the next day matches what this library watches.".to_string()
            } else {
                format!(
                    "{} airing(s) in the next day match your library — record one with a press.",
                    candidates.len()
                )
            }
        }
    }
}

/// The worker: a first pass four minutes after launch, then every three
/// hours. `off` costs nothing (no guide read, no model load).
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
        .name("auto-record".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(FIRST_PASS_SECS));
            loop {
                if active(&store) {
                    match crate::iptv_catalog::catalog(&app)
                        .and_then(|catalog| run_pass(&store, &catalog, &recordings, &app_data))
                    {
                        Ok(status) => {
                            let booked = status
                                .get("booked")
                                .and_then(Value::as_array)
                                .map(|rows| rows.len())
                                .unwrap_or(0);
                            if booked > 0 {
                                eprintln!("[auto-record] booked {booked} airing(s)");
                            }
                            use tauri::Emitter;
                            if let Err(e) = app.emit("auto-record://suggestions", status) {
                                eprintln!("[auto-record] emit failed: {e}");
                            }
                        }
                        Err(error) => eprintln!("[auto-record] {error}"),
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs(TICK_SECS));
            }
        })
        .ok();
}

// ---------------------------------------------------------------------------
// Accept / dismiss from the panel
// ---------------------------------------------------------------------------

/// Book one stored suggestion, by the airing it names. The guide is checked
/// again rather than trusted: a suggestion may have aged out of the guide
/// since it was written.
pub fn accept(store: &Store, catalog: &Catalog, app_data: &Path, key: &str) -> Result<Value, String> {
    let status = load_status(app_data).ok_or("there are no stored suggestions")?;
    let entry = status
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .find(|row| row.get("key").and_then(Value::as_str) == Some(key))
        })
        .cloned()
        .ok_or_else(|| format!("suggestion `{key}` is no longer offered"))?;
    // Whatever happens next, this row has been answered: it must not keep
    // offering itself in the panel. If the booking fails the airing is still
    // uncovered, and the next pass finds it again.
    drop_candidate(app_data, key)?;
    let station_id = entry
        .get("stationId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = entry.get("title").and_then(Value::as_str).unwrap_or_default();
    let start = entry.get("at").and_then(Value::as_i64).unwrap_or_default();
    let now = crate::store::now_ms();

    // Re-resolve in the guide: same station, same start, same title.
    let airing = store
        .epg_programs_between(now - 60_000, now + HORIZON_MS, EPG_ROWS)?
        .into_iter()
        .find(|row| {
            row.station_id == station_id
                && row.start_ms == start
                && normalize(&row.title) == normalize(title)
        });
    let Some(airing) = airing else {
        return Ok(json!({
            "booked": false,
            "reason": "that airing is no longer in the stored guide — the guide keeps about a day",
        }));
    };
    let stream_url = catalog
        .station(station_id)
        .and_then(|station| {
            station
                .stream_url
                .clone()
                .or_else(|| station.streams.first().cloned())
        })
        .filter(|u| !u.trim().is_empty())
        .ok_or("that channel has no stream this app can record")?;
    let candidate = Candidate {
        station_id: airing.station_id.clone(),
        channel: entry
            .get("channel")
            .and_then(Value::as_str)
            .unwrap_or(&airing.station_id)
            .to_string(),
        title: airing.title.clone(),
        episode_title: airing.episode_title.clone(),
        start_ms: airing.start_ms,
        end_ms: airing.end_ms,
        stream_url,
        category: airing.category.clone(),
        score: entry.get("score").and_then(Value::as_u64).unwrap_or(0) as u32,
        reason: String::new(),
        basis: "show",
    };
    book(store, &candidate, now)
}

/// Remove one row from the stored queue (an accepted or dismissed suggestion
/// must not keep offering itself).
fn drop_candidate(app_data: &Path, key: &str) -> Result<(), String> {
    if let Some(mut status) = load_status(app_data) {
        if let Some(rows) = status.get_mut("candidates").and_then(Value::as_array_mut) {
            rows.retain(|row| row.get("key").and_then(Value::as_str) != Some(key));
        }
        save_status(app_data, &status)?;
    }
    Ok(())
}

/// Forget one suggestion until the airing has passed, and drop it from the
/// stored list so an open panel updates on the spot.
pub fn dismiss(app_data: &Path, key: &str) -> Result<Value, String> {
    let now = crate::store::now_ms();
    let mut dismissed = load_dismissed(app_data, now);
    let added = dismissed.insert(key.to_string());
    save_dismissed(app_data, &dismissed)?;
    drop_candidate(app_data, key)?;
    Ok(json!({ "dismissed": added, "key": key }))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// The `atsc://rf=N;program=P` a station mapping stands for, or None when it is
/// not a tuner channel at all.
///
/// Mirrors the web layer's `normalizeBroadcastChannelUrl`: mappings saved by
/// the retired thedoreyclient jar stored a dead
/// `http://127.0.0.1:8081/client-api/iptv/atsc/15/1` URL, and leaving that alone
/// would try to stream from a dead localhost. A genuine http CDN stream is NOT
/// a tuner channel and must not be rewritten (None here; the catalog owns it).
pub(crate) fn broadcast_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.to_ascii_lowercase().starts_with("atsc://") {
        return Some(trimmed.to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let marker = lower
        .find("/client-api/iptv/atsc/")
        .map(|i| i + "/client-api/iptv/atsc/".len())
        .or_else(|| lower.find("/api/iptv/atsc/").map(|i| i + "/api/iptv/atsc/".len()))?;
    let rest = trimmed.get(marker..)?.trim_end_matches('/');
    let mut parts = rest.split('/');
    let rf = parts.next()?.trim();
    let program = parts.next()?.trim();
    let digits = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    if !digits(rf) || !digits(program) {
        return None;
    }
    Some(format!("atsc://rf={rf};program={program}"))
}

/// A presentable channel name for a station the catalog does not carry: a
/// Schedules Direct id is `<CALLSIGN>.us@SD`, so the callsign leads it.
fn station_label(station_id: &str) -> String {
    station_id
        .split(['.', '@'])
        .next()
        .filter(|part| !part.is_empty())
        .unwrap_or(station_id)
        .to_string()
}

/// Lowercase alphanumerics: "Bull  ION-Plus" and "bull ion plus" are one show.
fn normalize(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::EpgProgramRow;

    fn airing(station: &str, title: &str, start_ms: i64, category: Option<&str>) -> EpgProgramRow {
        EpgProgramRow {
            station_id: station.into(),
            start_ms,
            end_ms: start_ms + 3_600_000,
            title: title.into(),
            description: None,
            category: category.map(str::to_string),
            episode_title: Some("S1 E2".into()),
            icon_url: None,
        }
    }

    fn library_row(title: &str, genre: Option<&str>) -> LibraryRecording {
        LibraryRecording {
            file_path: format!("/recordings/{title}.mp4"),
            kind: "iptv".into(),
            title: Some(title.into()),
            channel: Some("ION Plus".into()),
            started_at: "2026-10-20T12:00:00Z".into(),
            duration_seconds: Some(3600),
            size_bytes: Some(1),
            container: Some("mp4".into()),
            status: Some("completed".into()),
            error: None,
            genre: genre.map(str::to_string),
        }
    }

    fn rule(title: &str) -> SeriesRule {
        SeriesRule {
            key: format!("IONTV.us::{title}"),
            station_id: "IONTV.us".into(),
            show_title: title.into(),
            enabled: true,
            created_at_ms: 0,
        }
    }

    fn maps(ids: &[(&str, &str, &str)]) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
        let mut streams = BTreeMap::new();
        let mut channels = BTreeMap::new();
        for (id, name, url) in ids {
            streams.insert((*id).to_string(), (*url).to_string());
            channels.insert((*id).to_string(), (*name).to_string());
        }
        (streams, channels)
    }

    /// A show the user follows outranks one they watched, and a genre-only
    /// guess is the weakest — and is never booked unattended.
    #[test]
    fn scoring_follows_the_users_own_history() {
        let taste = Taste::build(
            &[
                library_row("Bull", Some("Drama")),
                library_row("Bull", Some("Drama")),
                library_row("Bull", Some("Drama")),
                library_row("Blue Bloods", Some("Drama")),
            ],
            &[rule("The Rookie")],
            &[],
        );
        let (series, _, basis) = score_airing(
            &airing("IONTV.us", "The Rookie", 1_000, Some("Drama")),
            &taste,
        )
        .expect("a followed show scores");
        let (watched, _, _) = score_airing(&airing("IONTV.us", "Bull", 1_000, None), &taste)
            .expect("a watched show scores");
        let (genre, _, basis_genre) =
            score_airing(&airing("IONTV.us", "Some New Drama", 1_000, Some("Drama")), &taste)
                .expect("a genre match scores");
        assert_eq!(basis, "series");
        assert!(series > watched, "{series} vs {watched}");
        assert_eq!(basis_genre, "genre");
        assert!(
            genre < AUTO_BOOK_MIN_SCORE,
            "a genre guess ({genre}) is never booked without a press"
        );
        assert!(
            watched >= AUTO_BOOK_MIN_SCORE,
            "a show the user rewatches is bookable"
        );

        // A failed capture is not a taste: nobody watched what broke.
        let mut broken = library_row("Broken Show", Some("Drama"));
        broken.status = Some("failed".into());
        let taste = Taste::build(&[broken], &[], &[]);
        assert!(
            score_airing(&airing("IONTV.us", "Broken Show", 1_000, None), &taste).is_none(),
            "a show whose every capture failed is not a preference"
        );
        assert!(
            score_airing(&airing("IONTV.us", "Unknown", 1_000, Some("News")), &taste).is_none(),
            "no history, no genre, no suggestion"
        );
    }

    /// Candidates: in-window only, real streams only, never a taken airing and
    /// never something the user dismissed.
    #[test]
    fn candidates_skip_taken_dismissed_and_unrecordable_airings() {
        let taste = Taste::build(&[library_row("Bull", Some("Drama"))], &[], &[]);
        let (streams, channels) = maps(&[("IONTV.us", "ION Plus", "https://cdn.test/ion.m3u8")]);
        let now = 1_000_000_000_000;
        let rows = vec![
            airing("IONTV.us", "Bull", now + 3_600_000, Some("Drama")),
            // Already booked at that start.
            airing("IONTV.us", "Bull", now + 7_200_000, Some("Drama")),
            // Started in the past.
            airing("IONTV.us", "Bull", now - 60_000, Some("Drama")),
            // Beyond the window.
            airing("IONTV.us", "Bull", now + HORIZON_MS + 1, Some("Drama")),
            // No stream this process can record (an OTA/rail station).
            airing("KPNX.us", "Bull", now + 3_600_000, Some("Drama")),
            // Nothing to do with the library.
            airing("IONTV.us", "Golf Highlights", now + 3_600_000, Some("Sports")),
            // Dismissed by the user.
            airing("IONTV.us", "Bull", now + 10_800_000, Some("Drama")),
        ];
        let taken: BTreeSet<String> = [format!("IONTV.us@{}", now + 7_200_000)]
            .into_iter()
            .collect();
        let dismissed: BTreeSet<String> = [format!("IONTV.us@{}", now + 10_800_000)]
            .into_iter()
            .collect();
        let out = build_candidates(
            &rows, &taste, &streams, &channels, &taken, &dismissed, now,
        );
        assert_eq!(out.len(), 1, "{out:?}");
        assert_eq!(out[0].start_ms, now + 3_600_000);
        assert_eq!(out[0].channel, "ION Plus");
        assert_eq!(out[0].stream_url, "https://cdn.test/ion.m3u8");
        assert_eq!(out[0].key(), format!("IONTV.us@{}", now + 3_600_000));
    }

    /// An airing carries ONE category while the guide files a programme under
    /// a LIST of them, so the airing's category is matched component by
    /// component. Comparing the joined strings is what left the genre half of
    /// the signal nearly dead (bench 2026-10-27: 6 of 1,435 airings scored by
    /// genre), and with it every offered slot went to a show the library
    /// already had. The strongest shared component is the one named.
    #[test]
    fn an_airing_matches_the_genre_components_the_library_knows() {
        let mut blue = library_row("Blue Bloods", None);
        blue.file_path = "/recordings/blue-1.mp4".into();
        let mut again = library_row("Blue Bloods", None);
        again.file_path = "/recordings/blue-2.mp4".into();
        let mut drama = library_row("Only Drama", None);
        drama.file_path = "/recordings/drama.mp4".into();
        let listed = ("Crime drama, Mystery, Thriller, Series".to_string(), "guide");
        let genres = BTreeMap::from([
            ("/recordings/blue-1.mp4".to_string(), listed.clone()),
            ("/recordings/blue-2.mp4".to_string(), listed),
            (
                "/recordings/drama.mp4".to_string(),
                ("Drama".to_string(), "guide"),
            ),
        ]);
        let taste = Taste::build_with_genres(&[blue, again, drama], &[], &[], &genres);

        // The airing carries a list too (a provider feed joins them), and the
        // component the library knows best is the one reported: Mystery (2)
        // over Drama (1).
        let (score, reason, basis) = score_airing(
            &airing("IONTV.us", "Some New Mystery", 1_000, Some("Drama, Mystery")),
            &taste,
        )
        .expect("a shared component is a genre match");
        assert_eq!(basis, "genre");
        assert!(score < AUTO_BOOK_MIN_SCORE, "still a suggestion to confirm");
        assert!(reason.contains("new to you"), "{reason}");
        assert!(reason.contains("Mystery with 2 capture(s)"), "{reason}");

        // A joined list on the airing side matches at all (the bug), and a
        // single format word or an unrelated genre is not a match.
        assert!(
            score_airing(
                &airing("IONTV.us", "Some New Crime", 1_000, Some("Crime drama, Mystery")),
                &taste
            )
            .is_some(),
            "a joined category is not a lookup that can never match"
        );
        assert!(
            score_airing(&airing("IONTV.us", "Anything", 1_000, Some("Series")), &taste).is_none(),
            "format is not taste"
        );
        assert!(
            score_airing(&airing("IONTV.us", "Anything", 1_000, Some("Sports")), &taste).is_none(),
            "no shared genre, no suggestion"
        );
    }

    /// A window full of shows the library already has must not fill the queue:
    /// half the slots belong to titles the user does NOT have and they lead the
    /// list, while a window with nothing unfamiliar is still a full list.
    #[test]
    fn the_queue_reserves_half_its_slots_for_shows_the_library_does_not_have() {
        let taste = Taste::build(
            &[library_row("Bull", Some("Drama"))],
            &[rule("The Rookie")],
            &[],
        );
        let (streams, channels) = maps(&[("IONTV.us", "ION Plus", "https://cdn.test/ion.m3u8")]);
        let now = 1_000_000_000_000;
        // Twenty airings of the two shows the library knows: a series rule and
        // a title recorded before.
        let repeats: Vec<EpgProgramRow> = (0..20usize)
            .map(|i| {
                let title = if i % 2 == 0 { "Bull" } else { "The Rookie" };
                airing("IONTV.us", title, now + 3_600_000 + i as i64 * 60_000, Some("Drama"))
            })
            .collect();
        let fresh: Vec<EpgProgramRow> = ["Some New Drama", "Another New Drama", "Third New Drama"]
            .iter()
            .enumerate()
            .map(|(i, title)| {
                airing("IONTV.us", title, now + 7_200_000 + i as i64 * 60_000, Some("Drama"))
            })
            .collect();
        let build = |rows: &[EpgProgramRow]| {
            build_candidates(
                rows,
                &taste,
                &streams,
                &channels,
                &BTreeSet::new(),
                &BTreeSet::new(),
                now,
            )
        };

        let mut rows = repeats.clone();
        rows.extend(fresh.iter().cloned());
        let out = build(&rows);
        assert_eq!(out.len(), MAX_CANDIDATES, "{out:?}");
        let new_titles = out.iter().filter(|c| c.basis == "genre").count();
        assert_eq!(new_titles, 3, "every unfamiliar airing is offered: {out:?}");
        assert!(
            out.iter().take(new_titles).all(|c| c.basis == "genre"),
            "the new ones lead the list: {out:?}"
        );

        // Nothing unfamiliar: the repeats take all twelve slots.
        let out = build(&repeats);
        assert_eq!(out.len(), MAX_CANDIDATES, "{out:?}");
        assert!(out.iter().all(|c| c.basis != "genre"));

        // Nothing but unfamiliar airings: they fill the list rather than
        // stopping at the reserved half.
        let only_fresh: Vec<EpgProgramRow> = (0..20i64)
            .map(|i| {
                airing(
                    "IONTV.us",
                    &format!("Fresh {i}"),
                    now + 3_600_000 + i * 60_000,
                    Some("Drama"),
                )
            })
            .collect();
        let out = build(&only_fresh);
        assert_eq!(out.len(), MAX_CANDIDATES, "not a short list: {out:?}");
        assert!(out.iter().all(|c| c.basis == "genre"));
    }

    /// The model ranks a closed list; prose, a fenced block or an index that
    /// is not on the list changes nothing.
    #[test]
    fn a_ranking_is_applied_only_for_real_indexes() {
        let parsed = parse_ranking(
            r#"{"picks":[{"i":0,"score":88,"why":"you rewatch it"},{"i":7,"score":99}]}"#,
            3,
        );
        assert_eq!(parsed.len(), 1, "index 7 is not on a 3-item list");
        assert_eq!(parsed[0].0, 0);
        assert_eq!(parsed[0].1, 88);
        assert_eq!(parsed[0].2.as_deref(), Some("you rewatch it"));

        assert!(parse_ranking("Sure! The best is number 1.", 3).is_empty());
        assert!(parse_ranking("", 3).is_empty());
        // A code fence is not a reason to fail: the JSON inside is read.
        let fenced = parse_ranking("```json\n{\"picks\":[{\"i\":1,\"score\":40}]}\n```", 3);
        assert_eq!(fenced.len(), 1);
        assert_eq!(fenced[0].0, 1);
        // Scores are clamped, so a wild answer cannot outrank everything.
        let wild = parse_ranking(r#"{"picks":[{"i":0,"score":9999}]}"#, 3);
        assert_eq!(wild[0].1, 100);
    }

    /// The switch is a switch: off unless asked, and `auto` is not `suggest`.
    #[test]
    fn the_mode_is_off_until_the_user_opts_in() {
        let dir = std::env::temp_dir().join(format!("thedorey-auto-pref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        assert_eq!(mode(&store), "off", "off by default");
        store.pref_set(MODE_PREF, "suggest").unwrap();
        assert_eq!(mode(&store), "suggest");
        store.pref_set(MODE_PREF, "auto").unwrap();
        assert_eq!(mode(&store), "auto");
        store.pref_set(MODE_PREF, "nonsense").unwrap();
        assert_eq!(mode(&store), "off", "an unknown value is off, never auto");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Dismissals age out with the airing they name.
    #[test]
    fn a_dismissal_is_remembered_until_its_airing_has_passed() {
        let dir = std::env::temp_dir().join(format!("thedorey-auto-dismiss-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let now = 1_000_000_000_000i64;
        let mut keys = BTreeSet::new();
        keys.insert(format!("IONTV.us@{}", now + 3_600_000));
        keys.insert(format!("IONTV.us@{}", now - DISMISSED_KEEP_MS - 1));
        save_dismissed(&dir, &keys).unwrap();
        let loaded = load_dismissed(&dir, now);
        assert_eq!(loaded.len(), 1, "{loaded:?}");
        assert!(loaded.contains(&format!("IONTV.us@{}", now + 3_600_000)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_store(tag: &str) -> (PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-auto-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        (dir, store)
    }

    fn suggestion(start_ms: i64) -> Candidate {
        Candidate {
            station_id: "IONTV.us".into(),
            channel: "ION Plus".into(),
            title: "Bull".into(),
            episode_title: Some("S6 E4".into()),
            start_ms,
            end_ms: start_ms + 3_600_000,
            stream_url: "https://cdn.test/ion.m3u8".into(),
            category: Some("Drama".into()),
            score: 65,
            reason: "you rewatch it".into(),
            basis: "show",
        }
    }

    /// A booked suggestion is a normal DVR row in the app's own shape, and the
    /// same airing is never booked twice.
    #[test]
    fn booking_a_suggestion_mints_one_row_per_airing() {
        let (dir, store) = temp_store("book");
        let now = crate::store::now_ms();
        let candidate = suggestion(now + 3_600_000);
        let first = book(&store, &candidate, now).unwrap();
        assert_eq!(first["booked"], json!(true), "{first}");

        let rows = store.dvr_list().unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].status, "scheduled");
        assert_eq!(rows[0].stream_url, "https://cdn.test/ion.m3u8");
        assert_eq!(
            rows[0].id,
            format!("IONTV.us:{}:{}", candidate.start_ms, candidate.start_ms),
            "the app's own row shape for a guide-only airing"
        );

        // The store refuses a second row for one airing: that is a success
        // (`alreadyScheduled`), not a failure.
        let again = book(&store, &candidate, now).unwrap();
        assert_eq!(again["booked"], json!(false), "{again}");
        assert_eq!(again["alreadyScheduled"], json!(true));
        assert_eq!(store.dvr_list().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A suggestion ages out of the guide: accepting it says so instead of
    /// booking a row that would record nothing.
    #[test]
    fn accepting_a_suggestion_the_guide_forgot_books_nothing() {
        let (dir, store) = temp_store("stale");
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let app_data = dir.join("app-data");
        let now = crate::store::now_ms();
        let stale = suggestion(now + 3_600_000);
        save_status(
            &app_data,
            &json!({ "candidates": [stale.to_json()], "note": "one suggestion" }),
        )
        .unwrap();

        let answer = accept(&store, &catalog, &app_data, &stale.key()).unwrap();
        assert_eq!(answer["booked"], json!(false), "{answer}");
        assert!(
            answer["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("no longer in the stored guide"),
            "{answer}"
        );
        assert!(store.dvr_list().unwrap().is_empty(), "nothing was booked");

        // An unknown key is an error, never an empty success.
        assert!(accept(&store, &catalog, &app_data, "IONTV.us@not-a-key").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The mapping's tuner channel, in both shapes a real install has.
    #[test]
    fn a_mapping_is_read_as_a_tuner_channel_and_nothing_else() {
        assert_eq!(
            broadcast_url("atsc://rf=18;program=1").as_deref(),
            Some("atsc://rf=18;program=1")
        );
        assert_eq!(
            broadcast_url("http://127.0.0.1:8081/client-api/iptv/atsc/15/1").as_deref(),
            Some("atsc://rf=15;program=1"),
            "the retired jar's URL names the same tuner channel"
        );
        assert_eq!(
            broadcast_url("/api/iptv/atsc/33/2").as_deref(),
            Some("atsc://rf=33;program=2")
        );
        assert_eq!(
            broadcast_url("https://cdn.example/live.m3u8"),
            None,
            "a CDN stream is the catalog's job, not a tuner channel"
        );
        assert_eq!(broadcast_url("  "), None);
        assert_eq!(
            broadcast_url("atsc://rf=18").as_deref(),
            Some("atsc://rf=18"),
            "a keyless atsc URL is still a tuner URL"
        );
        assert_eq!(station_label("KAETDT.us@SD"), "KAETDT");
        assert_eq!(station_label("IONTV.us"), "IONTV");
    }

    /// `auto` books a show the user records, never a genre-only guess — even
    /// when the model scores that guess highly.
    #[test]
    fn auto_booking_needs_more_than_a_genre_match() {
        let mut watched = suggestion(1_000);
        watched.basis = "show";
        watched.score = 65;
        assert!(auto_bookable(&watched));

        let mut guess = suggestion(1_000);
        guess.basis = "genre";
        guess.score = 95;
        assert!(
            !auto_bookable(&guess),
            "a confident genre guess still waits for a press"
        );

        let mut weak = suggestion(1_000);
        weak.basis = "show";
        weak.score = AUTO_BOOK_MIN_SCORE - 1;
        assert!(!auto_bookable(&weak));
    }

    /// An OTA airing is suggested through the station mapping — the tuner
    /// channel this process has no catalog entry for. The pass runs in `off`
    /// mode here, so the deterministic scores are what a survey shows and no
    /// model is asked anything.
    #[test]
    fn an_ota_airing_is_suggested_through_its_station_mapping() {
        let (dir, store) = temp_store("ota");
        let app_data = dir.join("app-data");
        let catalog = crate::iptv_catalog::catalog_from_dir(None).unwrap();
        let now = crate::store::now_ms();

        store
            .recordings_upsert(
                &dir.join("recordings/Abbott_Elementary.mp4").to_string_lossy(),
                "atsc",
                Some("Abbott Elementary"),
                Some("KAETDT"),
                &crate::feed_briefing::iso_from_ms(now - 3_600_000),
                1_800,
                1,
                "mp4",
            )
            .unwrap();
        store
            .epg_replace_stations(
                &["KAETDT.us@SD".to_string()],
                &[airing(
                    "KAETDT.us@SD",
                    "Abbott Elementary",
                    now + 3_600_000,
                    Some("Comedy"),
                )],
                "test",
            )
            .unwrap();
        // The mapping is the only thing that knows the tuner channel.
        store
            .station_mapping_put("sc1", "KAETDT.us@SD", "atsc://rf=18;program=1", None, "manual")
            .unwrap();
        store.pref_set(MODE_PREF, "off").unwrap();

        let status = run_pass(&store, &catalog, &dir, &app_data).unwrap();
        let candidates = status["candidates"].as_array().expect("a queue");
        assert_eq!(candidates.len(), 1, "{status}");
        assert_eq!(candidates[0]["title"], "Abbott Elementary");
        assert_eq!(candidates[0]["channel"], "KAETDT", "the callsign, not the raw id");
        assert_eq!(candidates[0]["basis"], "show");

        // The stored queue is what the panel reads.
        let stored = load_status(&app_data).expect("a stored queue");
        assert_eq!(stored["candidates"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Live probe on real data: point THEDOREY_LIVE_DB at a COPY of the app
    /// database, then
    ///
    ///   cargo test --lib auto_record::tests::live_suggestions -- --ignored --nocapture
    ///
    /// It builds the taste signal from the real library and ranks the real
    /// stored guide against it — the same `run_pass` the worker calls, in
    /// `off` mode so nothing is booked and no model is loaded. With
    /// THEDOREY_LIVE_BOOK=1 it runs in `auto` mode instead, so the booking
    /// path is exercised too (rows land in the COPY, never the live DB).
    #[test]
    #[ignore = "live: reads a copy of the app DB and the bundled catalog"]
    fn live_suggestions() {
        let Ok(db) = std::env::var("THEDOREY_LIVE_DB") else {
            eprintln!("set THEDOREY_LIVE_DB to run this");
            return;
        };
        let store = Store::open(Path::new(&db)).expect("open the database copy");
        let catalog = crate::iptv_catalog::catalog_from_dir(None).expect("bundled catalog");
        let app_data = std::env::temp_dir().join(format!("thedorey-live-auto-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&app_data);

        // The recordings root the pass resolves sidecars and genres against.
        let recordings = std::env::var("THEDOREY_LIVE_RECORDINGS")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("thedorey-live-recordings"));

        let book = std::env::var("THEDOREY_LIVE_BOOK").map(|v| v == "1").unwrap_or(false);
        store
            .pref_set(MODE_PREF, if book { "auto" } else { "off" })
            .unwrap();

        let library = store.recordings_list(5_000).unwrap();
        let rules = store.series_list().unwrap();
        let schedules = store.dvr_list().unwrap();
        let resolved = crate::library_organize::genres_for_rows(&store, &catalog, &recordings, &library);
        let taste = Taste::build_with_genres(&library, &rules, &schedules, &resolved);
        eprintln!("library rows: {}", library.len());
        // What the taste signal makes of them: the guide categories split into
        // components (the AI subjects the panel must not call genres are not
        // counted at all).
        eprintln!("resolved: {} capture(s) — {:?}", resolved.len(), {
            let mut counts: BTreeMap<&str, u32> = BTreeMap::new();
            let mut sources: BTreeMap<&str, u32> = BTreeMap::new();
            for (genre, source) in resolved.values() {
                *sources.entry(source).or_insert(0) += 1;
                if *source == "ai" {
                    continue;
                }
                for component in genre_components(genre) {
                    *counts.entry(component).or_insert(0) += 1;
                }
            }
            let mut rows: Vec<(String, u32)> = counts
                .into_iter()
                .map(|(genre, count)| (genre.to_string(), count))
                .collect();
            rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            rows.truncate(8);
            (rows, sources)
        });
        eprintln!("taste — shows: {:?}", taste.top_shows(8));
        eprintln!("taste — genres: {:?}", taste.top_genres(6));

        let status = run_pass(&store, &catalog, &recordings, &app_data).expect("one pass");
        let candidates = status["candidates"].as_array().cloned().unwrap_or_default();
        eprintln!("candidates: {}", candidates.len());
        for row in &candidates {
            eprintln!(
                "  {} [{} score {}] {} — {}",
                row["start"].as_str().unwrap_or("?"),
                row["basis"].as_str().unwrap_or("?"),
                row["score"],
                row["title"].as_str().unwrap_or("?"),
                row["reason"].as_str().unwrap_or("?"),
            );
        }
        // How the offered list splits: the twelve slots are the panel the
        // user reads, so a signal that matches something but never reaches
        // them (all twelve repeats) looks exactly like one that works.
        let new_titles = candidates
            .iter()
            .filter(|row| row["basis"] == json!("genre"))
            .count();
        eprintln!(
            "offered: {new_titles} new-to-you / {} already in the library",
            candidates.len().saturating_sub(new_titles)
        );
        eprintln!("booked: {}", status["booked"]);
        eprintln!("note: {}", status["note"].as_str().unwrap_or(""));

        // A real library that records anything has taste, so the ranking has
        // a bar to clear. An empty guide (nothing starred yet) is the one
        // honest "nothing to say" answer.
        let guide_rows = store
            .epg_programs_between(
                crate::store::now_ms(),
                crate::store::now_ms() + HORIZON_MS,
                EPG_ROWS,
            )
            .unwrap();
        if guide_rows.is_empty() {
            eprintln!("the copy has no stored guide in the next day — nothing to rank");
            return;
        }

        // What the WHOLE window scores, before the panel's cap — series rules
        // fill the twelve offered slots here, so a genre signal that matched
        // nothing would otherwise look exactly like a working one.
        let mut by_basis: BTreeMap<&str, u32> = BTreeMap::new();
        let mut skipped = 0u32;
        for row in &guide_rows {
            match score_airing(row, &taste) {
                Some((_, _, basis)) => *by_basis.entry(basis).or_insert(0) += 1,
                None => skipped += 1,
            }
        }
        eprintln!(
            "guide window: {} airing(s) — {:?}, {skipped} not interesting",
            guide_rows.len(),
            by_basis
        );
        assert!(
            by_basis.keys().len() >= 2,
            "the window should score by more than one rule: {by_basis:?}"
        );
        assert!(
            !taste.top_shows(1).is_empty(),
            "a live library with guide rows and no taste signal means the taste builder is broken"
        );
        // Genres come from the organizer's resolver, so whatever it named has
        // to be the genre signal the taste and the panel carry — the drift
        // that left this feature's genre half dead on a real library.
        if !resolved.is_empty() {
            assert!(
                !taste.top_genres(1).is_empty(),
                "the organizer resolved {} genre(s) the taste signal dropped",
                resolved.len()
            );
            assert!(
                !status["genres"].as_array().unwrap().is_empty(),
                "the stored queue has no genres although {} capture(s) resolved one",
                resolved.len()
            );
        }
        let _ = std::fs::remove_dir_all(&app_data);
    }

    /// A genre the organizer RESOLVED counts even when the row carries none of
    /// its own — the common case, because `recordings.genre` is only written
    /// under the genre layout. The live probe found a real library whose
    /// survey resolved genres for thirteen show groups while the taste signal
    /// reported none at all.
    #[test]
    fn resolved_genres_feed_the_taste_signal() {
        let row = library_row("Bull", None);
        let genres = BTreeMap::from([(row.file_path.clone(), ("Drama".to_string(), "guide"))]);
        let taste = Taste::build_with_genres(&[row], &[], &[], &genres);
        assert_eq!(
            taste.top_genres(2),
            vec![("Drama".to_string(), 1)],
            "a genre only the organizer knows is still taste"
        );
        let (genre, _, basis) = score_airing(
            &airing("IONTV.us", "Some New Drama", 1_000, Some("Drama")),
            &taste,
        )
        .expect("a resolved genre makes an unrecorded show suggestable");
        assert_eq!(basis, "genre");
        assert!(genre < AUTO_BOOK_MIN_SCORE, "still a suggestion to confirm");

        // A guide files one programme under a LIST of categories while an
        // airing carries one of them, so each component is counted on its own
        // — and the format words are not genres.
        let listy = library_row("Blue Bloods", None);
        let genres = BTreeMap::from([(
            listy.file_path.clone(),
            ("Crime drama, Mystery, Thriller, Series".to_string(), "guide"),
        )]);
        let taste = Taste::build_with_genres(&[listy], &[], &[], &genres);
        assert_eq!(
            taste.top_genres(8),
            vec![
                ("Crime drama".to_string(), 1),
                ("Mystery".to_string(), 1),
                ("Thriller".to_string(), 1),
            ],
            "the list is split and the format token dropped"
        );
        let (_, _, basis) = score_airing(
            &airing("IONTV.us", "Some New Mystery", 1_000, Some("Mystery")),
            &taste,
        )
        .expect("an airing filed under one of the components scores");
        assert_eq!(basis, "genre");
        assert!(
            score_airing(&airing("IONTV.us", "Anything", 1_000, Some("Series")), &taste)
                .is_none(),
            "format is not taste"
        );

        // A genre written on the row itself (a library consolidated by genre)
        // is what it already was — the resolver prefers it too, so the two
        // agree where both exist.
        let mut stored = library_row("Bull", Some("Crime"));
        stored.file_path = "/recordings/other.mp4".to_string();
        let taste = Taste::build_with_genres(
            &[stored],
            &[],
            &[],
            &BTreeMap::from([("/recordings/other.mp4".to_string(), ("Drama".to_string(), "guide"))]),
        );
        assert_eq!(taste.top_genres(2), vec![("Crime".to_string(), 1)], "the row's own spelling is what the panel reads");

        // A last-resort AI tag is not a claim about the show: the taste signal
        // counts the show's own guide row (or a stored genre) instead.
        let mut topic = library_row("Truck Tech", None);
        topic.file_path = "/recordings/truck.mp4".to_string();
        let taste = Taste::build_with_genres(
            &[topic],
            &[],
            &[],
            &BTreeMap::from([(
                "/recordings/truck.mp4".to_string(),
                ("car maintenance".to_string(), "ai"),
            )]),
        );
        assert!(taste.top_genres(1).is_empty(), "an AI topic is not a genre");
    }

    /// Dismissing drops the row from the stored list as well as remembering it.
    #[test]
    fn dismissing_drops_the_row_from_the_stored_list() {
        let (dir, _store) = temp_store("dismiss-list");
        let app_data = dir.join("app-data");
        let now = crate::store::now_ms();
        let keep = suggestion(now + 3_600_000);
        let mut drop = suggestion(now + 7_200_000);
        drop.start_ms = now + 7_200_000;
        drop.end_ms = drop.start_ms + 3_600_000;
        save_status(
            &app_data,
            &json!({ "candidates": [keep.to_json(), drop.to_json()] }),
        )
        .unwrap();

        let answer = dismiss(&app_data, &drop.key()).unwrap();
        assert_eq!(answer["dismissed"], json!(true), "{answer}");
        let stored = load_status(&app_data).unwrap();
        let keys: Vec<&str> = stored["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|row| row.get("key").and_then(Value::as_str))
            .collect();
        assert_eq!(keys, vec![keep.key().as_str()], "only the kept row is left");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
