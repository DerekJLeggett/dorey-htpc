//! SQLite storage for the Tauri desktop app (`thedorey.db` under app-data).
//!
//! Owns the full desktop schema via rusqlite (a real bundled SQLite — no
//! sqlx compile-time checks, no plugin connection to fight over). Tables:
//!
//!   recordings              — finished media library (files on disk)
//!   dvr_schedules           — one row per EPG airing the user scheduled
//!   series_rules            — "record all new episodes of <show>" rules
//!   profiles                — user profiles (name + icon)
//!   favorites               — IPTV/radio favorite stations per profile
//!   podcast_subscriptions   — subscribed podcasts (per profile, feed URL key)
//!   feed_subscriptions      — subscribed RSS feeds (per profile, feed URL key)
//!   prefs                   — simple key/value user preferences
//!
//! One connection per thread-free usage pattern: the app is single-webview,
//! scheduler and commands share a `Mutex<Connection>`. WAL keeps reads cheap
//! while a recording finalizes a big write.

use rusqlite::{Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

/// The parts an airing's captures have written (one path per line).
fn parse_parts(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("")
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

/// A scheduled DVR recording (EPG airing).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DvrSchedule {
    pub id: String,
    pub station_id: String,
    pub program_id: i64,
    pub show_title: String,
    pub episode_title: Option<String>,
    pub description: Option<String>,
    pub channel_name: String,
    pub stream_url: String,
    /// Epoch milliseconds (UTC).
    pub start_time_ms: i64,
    pub end_time_ms: i64,
    pub created_at_ms: i64,
    /// scheduled | recording | completed | failed | missed | cancelled
    pub status: String,
    /// `${station_id}::${show_title}` when created by a series rule.
    pub series_key: Option<String>,
    /// Absolute file path once a recording produced bytes.
    pub file_path: Option<String>,
    pub size_bytes: Option<i64>,
    pub error: Option<String>,
}

/// "Record every episode of this show on this station" rule.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SeriesRule {
    pub key: String,
    pub station_id: String,
    pub show_title: String,
    pub enabled: bool,
    pub created_at_ms: i64,
}

/// A favorite station (IPTV or radio).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Favorite {
    pub kind: String,
    pub station_id: String,
    pub name: Option<String>,
    pub added_at_ms: i64,
}

/// One locally collected IPTV guide airing (favorites only).
#[derive(Debug, Clone)]
pub struct EpgProgramRow {
    pub station_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub title: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub episode_title: Option<String>,
    pub icon_url: Option<String>,
}

/// A guide channel the user assigned to a favorite by hand (`iptv_epg_map`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgStationMap {
    /// Catalog station id (the favorite).
    pub station_id: String,
    /// Schedules Direct station key inside the capture.
    pub sd_station: String,
    /// The lineup that key belongs to.
    pub lineup: String,
    /// What the user picked, for the panel ("ION Network HD · 2582").
    pub label: Option<String>,
}

/// Subscribed podcast.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PodcastSubscription {
    pub feed_url: String,
    pub podcast_id: i64,
    pub title: String,
    pub author: Option<String>,
    pub image: Option<String>,
    pub description: Option<String>,
    pub subscribed_at: String,
}

/// Subscribed RSS feed.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct FeedSubscription {
    pub feed_url: String,
    pub title: String,
    pub site_url: Option<String>,
    pub logo_url: Option<String>,
    pub description: Option<String>,
    pub subscribed_at: String,
    pub last_fetched_at: Option<String>,
    pub latest_item_date: Option<String>,
    pub last_read_at: Option<String>,
}

/// One locally stored feed article (per profile).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedArticle {
    /// Stable local key: feed URL + the item's guid/link/title.
    pub article_id: String,
    /// Subscribed feed URL (the provider's identity).
    pub feed_url: String,
    /// Human provider name (the subscription title).
    pub provider: String,
    /// The provider's own category (catalog category, else the feed's
    /// `<category>`). Kept for the reader view; briefings group by `topic`.
    pub category: String,
    pub title: String,
    /// The home page's high-level topic (Technology, National, Local, …),
    /// assigned by the classifier from the story itself. Empty until then.
    pub topic: String,
    /// The headline in the user's language, when the story was not already in
    /// it. `title` keeps the outlet's original wording.
    pub title_local: Option<String>,
    pub link: Option<String>,
    /// Raw feed date string (as published).
    pub published: Option<String>,
    /// Sortable/filterable publication time (fetch time when undated).
    pub published_ms: i64,
    /// Plain-text excerpt (HTML stripped, bounded).
    pub excerpt: Option<String>,
    /// The story's HTML body, as the feed carried it (bounded).
    #[serde(default)]
    pub content_html: Option<String>,
    pub fetched_ms: i64,
    /// Lead image URL from the feed (shown through the artwork proxy).
    #[serde(default)]
    pub image_url: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    /// The feed's own categories/tags, comma-joined.
    #[serde(default)]
    pub tags: String,
}

/// A clock range of one episode's transcript that a briefing actually read.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingSpan {
    pub start_seconds: i64,
    pub end_seconds: i64,
}

/// One episode's contribution to a briefing: which minutes of its transcript
/// were in the prompt. Stored on the digest because the prompt is gone by the
/// time the card renders, and the card says what it read.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingEpisodeSource {
    pub episode_id: String,
    pub spans: Vec<BriefingSpan>,
}

/// One AI briefing over a category's recent material.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedDigest {
    pub category: String,
    pub summary: String,
    /// Provider (outlet) names whose articles fed the summary.
    pub providers: Vec<String>,
    /// Stored articles the summary covered.
    pub article_count: i64,
    /// Transcribed podcast episodes the summary covered.
    pub episode_count: i64,
    pub model: Option<String>,
    /// Look-back window the summary covers (hours).
    pub window_hours: i64,
    pub generated_ms: i64,
    /// Per episode, the transcript minutes the prompt was built from. Empty
    /// for a digest written before this existed (or when only the whole-
    /// episode sample was read); the card then shows no minutes.
    #[serde(default)]
    pub sources: Vec<BriefingEpisodeSource>,
}

/// One subscribed feed's AI summary: what this publication is reporting now.
///
/// The RSS reader shows it above that feed's articles, so it is keyed by the
/// feed URL and written from that feed's own stories — never a topic shared
/// with other outlets (two papers in one topic report different things).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedSummary {
    pub feed_url: String,
    /// The subscription's own title, so a summary outlives a rename in the UI.
    pub provider: String,
    pub summary: String,
    /// Stored articles the prompt read.
    pub article_count: i64,
    pub model: Option<String>,
    pub generated_ms: i64,
    /// Newest article the prompt read — the staleness stamp.
    pub newest_ms: i64,
}

/// One AI chapter marker: where a high-level topic starts in the episode.
/// `start_seconds` is always a real transcript timestamp (see
/// `podcast_ai::sanitize_chapters`), so seeking to it can never land on a
/// hallucinated offset.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastChapter {
    pub start_seconds: i64,
    pub title: String,
}

/// One podcast episode's local capture state (downloaded file → transcript →
/// AI summary). Mirrors `podcast_episodes`; the state columns are strings so
/// an older build can add a phase without a schema migration.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastEpisode {
    pub episode_id: String,
    pub feed_url: String,
    pub podcast_title: String,
    pub title: String,
    pub link: Option<String>,
    /// Audio enclosure URL (the file that is downloaded).
    pub audio_url: Option<String>,
    pub published: Option<String>,
    pub published_ms: i64,
    pub duration_seconds: Option<i64>,
    pub file_path: Option<String>,
    /// pending | downloading | downloaded | failed
    pub download_state: String,
    pub download_error: Option<String>,
    pub bytes: Option<i64>,
    /// pending | running | done | failed
    pub transcript_state: String,
    pub transcript_error: Option<String>,
    pub transcript_chars: Option<i64>,
    pub summary: Option<String>,
    pub summary_model: Option<String>,
    pub summarized_ms: Option<i64>,
    /// Topic markers for the playback timeline (null = not generated yet,
    /// empty = the model found nothing usable).
    pub chapters: Option<Vec<PodcastChapter>>,
    /// When chapters were last attempted. A failed attempt must not retry on
    /// every scheduler tick — model churn is what crashes llama-server.
    pub chapters_ms: Option<i64>,
    /// 1 = among the newest episodes of its show (auto-processed).
    pub wanted: bool,
    /// 1 = the user asked for this episode explicitly.
    pub requested: bool,
    /// Home-page topic (Technology, National …); empty until classified.
    pub topic: String,
    pub updated_ms: i64,
}

/// A user profile. Favorites and podcast/RSS subscriptions are scoped per
/// profile; the recording library stays shared across all profiles.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Profile {
    pub id: i64,
    pub name: String,
    /// Icon key from the frontend's built-in avatar set (e.g. "person").
    pub icon: String,
    pub created_at_ms: i64,
}

pub struct Store {
    conn: Mutex<Connection>,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL,
  title TEXT,
  channel TEXT,
  started_at TEXT NOT NULL,
  duration_seconds INTEGER,
  size_bytes INTEGER,
  container TEXT,
  -- 'completed' | 'failed' | 'interrupted' (NULL = legacy/unknown row).
  -- A capture that lost most of its window to a flaky source is still a
  -- playable file, so size alone cannot tell the library it went wrong.
  status TEXT,
  -- Short human-readable reason (tail of the capture's own .err.log).
  error TEXT,
  -- Guide genre resolved once (the organizer's genre layout). Stored, not
  -- derived: the guide only keeps about a day, so a capture from last week
  -- has no `<category>` left to read.
  genre TEXT
);
CREATE INDEX IF NOT EXISTS idx_recordings_started ON recordings(started_at DESC);

CREATE TABLE IF NOT EXISTS dvr_schedules (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL,
  program_id INTEGER NOT NULL,
  show_title TEXT NOT NULL,
  episode_title TEXT,
  description TEXT,
  channel_name TEXT NOT NULL,
  stream_url TEXT NOT NULL,
  start_time_ms INTEGER NOT NULL,
  end_time_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  series_key TEXT,
  file_path TEXT,
  -- Every capture file this airing wrote, one absolute path per line (a
  -- capture that dies mid-window is continued into a NEW file, and the
  -- parts are joined into the first when the airing ends).
  parts TEXT,
  size_bytes INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_dvr_status_start ON dvr_schedules(status, start_time_ms);

CREATE TABLE IF NOT EXISTS series_rules (
  key TEXT PRIMARY KEY,
  station_id TEXT NOT NULL,
  show_title TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE,
  icon TEXT NOT NULL DEFAULT 'person',
  created_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_name ON profiles(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS favorites (
  profile_id INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  station_id TEXT NOT NULL,
  name TEXT,
  added_at_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, kind, station_id)
);

-- Internet-radio subscriptions (per profile). The payload is the whole
-- directory record so My Lineup renders and plays without the directory.
CREATE TABLE IF NOT EXISTS radio_subscriptions (
  profile_id INTEGER NOT NULL DEFAULT 1,
  station_uuid TEXT NOT NULL,
  payload TEXT NOT NULL,
  subscribed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, station_uuid)
);

-- YouTube channels followed on THIS box (per profile). A follow is local: it
-- writes nothing to anybody's Google account and needs no sign-in. The channel
-- id, title and picture are copied in, so the list renders with no network.
CREATE TABLE IF NOT EXISTS youtube_subscriptions (
  profile_id INTEGER NOT NULL DEFAULT 1,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  thumbnail_url TEXT,
  added_ms INTEGER NOT NULL,
  last_poll_ms INTEGER,
  last_error TEXT,
  PRIMARY KEY (profile_id, channel_id)
);

-- The uploads a followed channel carried, as its own public RSS feed lists them.
-- `seen_ms` is when a person last opened that channel HERE, which is what makes
-- the N-new badge a per-person fact rather than a fetch counter.
CREATE TABLE IF NOT EXISTS youtube_channel_videos (
  profile_id INTEGER NOT NULL DEFAULT 1,
  channel_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL,
  published_ms INTEGER NOT NULL,
  seen_ms INTEGER,
  PRIMARY KEY (profile_id, video_id)
);
CREATE INDEX IF NOT EXISTS idx_youtube_videos_channel
  ON youtube_channel_videos(profile_id, channel_id, published_ms DESC);

-- Twitch channels followed on THIS box (per profile). A follow is local: it
-- writes nothing to Twitch and needs no client credential. The login, name and
-- picture are copied in, so the list renders with no network at all.
CREATE TABLE IF NOT EXISTS twitch_follows (
  profile_id INTEGER NOT NULL DEFAULT 1,
  channel_id TEXT NOT NULL,
  login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  thumbnail_url TEXT,
  added_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, channel_id)
);

CREATE TABLE IF NOT EXISTS podcast_subscriptions (
  profile_id INTEGER NOT NULL DEFAULT 1,
  feed_url TEXT NOT NULL,
  podcast_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  image TEXT,
  description TEXT,
  subscribed_at TEXT NOT NULL,
  PRIMARY KEY (profile_id, feed_url)
);

CREATE TABLE IF NOT EXISTS feed_subscriptions (
  profile_id INTEGER NOT NULL DEFAULT 1,
  feed_url TEXT NOT NULL,
  title TEXT NOT NULL,
  site_url TEXT,
  logo_url TEXT,
  description TEXT,
  subscribed_at TEXT NOT NULL,
  last_fetched_at TEXT,
  latest_item_date TEXT,
  last_read_at TEXT,
  PRIMARY KEY (profile_id, feed_url)
);

-- Locally captured articles of subscribed RSS feeds (per profile). One row
-- per feed item, keyed by a stable id built from the feed URL + guid/link,
-- so a re-fetch updates a row instead of duplicating it. `category` is the
-- PROVIDER's category (the catalog category; the feed's own <category> when
-- it is not in the catalog) — the home page groups AI briefings by it.
CREATE TABLE IF NOT EXISTS feed_articles (
  profile_id INTEGER NOT NULL DEFAULT 1,
  article_id TEXT NOT NULL,
  feed_url TEXT NOT NULL,
  provider TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  link TEXT,
  published TEXT,
  published_ms INTEGER NOT NULL,
  excerpt TEXT,
  content_html TEXT,
  fetched_ms INTEGER NOT NULL,
  -- High-level topic the home page files this story under ('' until the
  -- classifier has read it). NOT the provider's category above: an Nvidia
  -- story stays Technology whatever feed carried it.
  topic TEXT NOT NULL DEFAULT '',
  -- The headline translated into the user's language (NULL when the story
  -- arrived in it already) — the card shows this, the link keeps `title`.
  title_local TEXT,
  PRIMARY KEY (profile_id, article_id)
);
CREATE INDEX IF NOT EXISTS idx_feed_articles_category
  ON feed_articles(profile_id, category, published_ms DESC);
-- idx_feed_articles_topic is created by the migration below, NOT here: on an
-- existing database CREATE TABLE IF NOT EXISTS is a no-op, so a topic index in
-- this batch would run before the column exists and abort schema init.

-- One Ollama briefing per (profile, category): a rolling summary of what the
-- category has — stored RSS articles AND transcribed podcast episodes, one
-- card per topic however the material arrived — replaced when newer material
-- lands.
CREATE TABLE IF NOT EXISTS feed_digests (
  profile_id INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  providers TEXT NOT NULL,
  article_count INTEGER NOT NULL,
  episode_count INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  window_hours INTEGER NOT NULL,
  generated_ms INTEGER NOT NULL,
  -- JSON [{episodeId,spans:[{startSeconds,endSeconds}]}]: the transcript
  -- minutes each episode contributed to the prompt.
  sources TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (profile_id, category)
);

-- One summary per SUBSCRIBED FEED: what this publication is reporting now.
-- Keyed by the feed URL (the subscription's identity), not by category: two
-- outlets in one topic have different stories, and the reader page shows the
-- summary beside THAT feed's articles. `newest_ms` is the newest article the
-- prompt read, so staleness is one comparison and a feed that dates a story in
-- the future cannot make the summary regenerate forever.
CREATE TABLE IF NOT EXISTS feed_summaries (
  profile_id INTEGER NOT NULL DEFAULT 1,
  feed_url TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  article_count INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  generated_ms INTEGER NOT NULL,
  newest_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, feed_url)
);

-- Subscribed podcasts: locally captured episodes (per profile). The row
-- carries the whole pipeline state so a restart resumes where it stopped:
-- download → whisper transcript → Ollama summary. `wanted` marks the newest
-- episodes of a show (those are the ones downloaded/transcribed).
CREATE TABLE IF NOT EXISTS podcast_episodes (
  profile_id INTEGER NOT NULL DEFAULT 1,
  episode_id TEXT NOT NULL,
  feed_url TEXT NOT NULL,
  podcast_title TEXT NOT NULL,
  title TEXT NOT NULL,
  link TEXT,
  audio_url TEXT,
  published TEXT,
  published_ms INTEGER NOT NULL,
  duration_seconds INTEGER,
  file_path TEXT,
  download_state TEXT NOT NULL DEFAULT 'pending',
  download_error TEXT,
  bytes INTEGER,
  transcript_state TEXT NOT NULL DEFAULT 'pending',
  transcript_error TEXT,
  transcript_chars INTEGER,
  summary TEXT,
  summary_model TEXT,
  summarized_ms INTEGER,
  -- JSON array of {startSeconds,title} topic markers for the timeline.
  chapters TEXT,
  -- Last chapter attempt (success or failure): retries are rate-limited.
  chapters_ms INTEGER,
  wanted INTEGER NOT NULL DEFAULT 1,
  -- 1 = an explicit summarize-this-episode request (survives discovery's
  -- newest-N pass, so an older requested episode still gets processed).
  requested INTEGER NOT NULL DEFAULT 0,
  updated_ms INTEGER NOT NULL,
  -- Home-page topic of the episode (same key space as feed_articles.topic).
  topic TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (profile_id, episode_id)
);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_feed
  ON podcast_episodes(profile_id, feed_url, published_ms DESC);

CREATE TABLE IF NOT EXISTS prefs (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS station_mappings (
  scanned_channel_id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL,
  channel_url TEXT NOT NULL,
  channel_name TEXT,
  confidence TEXT NOT NULL DEFAULT 'manual',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scanned_channels (
  id TEXT PRIMARY KEY,
  rf_channel INTEGER NOT NULL,
  frequency_hz INTEGER NOT NULL,
  service_id INTEGER NOT NULL,
  vchannel TEXT,
  service_name TEXT,
  adapter TEXT NOT NULL,
  scanned_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ota_radio_stations (
  frequency_khz INTEGER PRIMARY KEY,
  name TEXT,
  rds_ps TEXT,
  signal_score INTEGER NOT NULL DEFAULT 0,
  band TEXT NOT NULL DEFAULT 'fm',
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
);

-- HD Radio subchannels of a scanned FM carrier (HD2+; the station row itself
-- is HD1). `program` is nrsc5's own numbering (1 = HD2 … 3 = HD4) and
-- `format` is the SIS program type the single 9 s probe reported (Rock,
-- Foreign Language) — the only per-subchannel identity the mux carries.
CREATE TABLE IF NOT EXISTS ota_radio_hd_programs (
  frequency_khz INTEGER NOT NULL,
  program INTEGER NOT NULL,
  format TEXT,
  PRIMARY KEY (frequency_khz, program)
);

-- IPTV EPG collected locally for FAVORITED stations only (the catalog itself
-- ships in the app; guides are fetched on demand and filtered to favorites).
CREATE TABLE IF NOT EXISTS iptv_epg_programs (
  station_id TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT,
  episode_title TEXT,
  icon_url TEXT,
  PRIMARY KEY (station_id, start_ms, title)
);
CREATE INDEX IF NOT EXISTS idx_iptv_epg_station_start ON iptv_epg_programs(station_id, start_ms);

CREATE TABLE IF NOT EXISTS iptv_epg_meta (
  station_id TEXT PRIMARY KEY,
  refreshed_at_ms INTEGER NOT NULL,
  program_count INTEGER NOT NULL DEFAULT 0,
  source TEXT
);

-- A guide channel the USER picked for a favorite the name bridge cannot place
-- (a FAST brand only some lineup carries, or a channel whose guide name is
-- nothing like the catalog's). Wins over the automatic match forever after.
CREATE TABLE IF NOT EXISTS iptv_epg_map (
  station_id TEXT PRIMARY KEY,
  sd_station TEXT NOT NULL,
  lineup TEXT NOT NULL,
  label TEXT,
  created_at_ms INTEGER NOT NULL
);

-- The MUSIC LIBRARY: one row per song cut out of a radio capture at a
-- broadcast-metadata change (HD Radio PSD, ICY StreamTitle). Deliberately
-- its own table, not `recordings`: a song is a library item you play and
-- re-hear, while a recording is a capture of one airing. `id` is derived
-- from artist+title, so the same song recorded off two stations is ONE row
-- (`heard_count` counts the airings) and only the first file is kept.
CREATE TABLE IF NOT EXISTS music_tracks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  album TEXT,
  artwork_url TEXT,
  station TEXT,
  file_path TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  -- The capture this song was cut from (its `.nowplaying.jsonl` source).
  source_capture TEXT,
  first_heard_ms INTEGER NOT NULL,
  last_heard_ms INTEGER NOT NULL,
  heard_count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_music_tracks_artist ON music_tracks(artist, title);

-- Machine-transcribed lyrics + a model-written summary, one row per song.
-- state: done | none (instrumental or unusable transcript) | failed.
CREATE TABLE IF NOT EXISTS music_lyrics (
  track_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  lyrics TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  model TEXT,
  error TEXT,
  updated_ms INTEGER NOT NULL
);

-- Entity index: one analysis per article/episode (synopsis, what can be
-- concluded, intent, tone, checkable claims) and the entities it names.
-- Entities are not a table of their own: a dossier is every mention that
-- shares a normalized key, so nothing is merged that was not named alike.
CREATE TABLE IF NOT EXISTS source_analysis (
  profile_id INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  outlet TEXT NOT NULL DEFAULT '',
  published_ms INTEGER NOT NULL DEFAULT 0,
  synopsis TEXT NOT NULL DEFAULT '',
  conclusions TEXT NOT NULL DEFAULT '[]',
  intent TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT '',
  claims TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  error TEXT,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, source_kind, source_id)
);
CREATE TABLE IF NOT EXISTS entity_mentions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  -- The child category the model filed it under (Automobile for a Honda
  -- Passport), folded onto entities::CATEGORIES. NULL = never asked (every
  -- mention stored before categories existed, backfilled in the background);
  -- an empty string = asked and no label fit, so it groups under its kind and
  -- is never asked again.
  category TEXT,
  -- said | about | mentioned
  relation TEXT NOT NULL,
  by_whom TEXT NOT NULL DEFAULT '',
  quote TEXT NOT NULL DEFAULT '',
  stance TEXT NOT NULL DEFAULT '',
  published_ms INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS entity_aliases (
  profile_id INTEGER NOT NULL DEFAULT 1,
  alias_key TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  PRIMARY KEY (profile_id, alias_key)
);
-- Which sources the quote backfill has already asked about. ONE row is the
-- answer (no single sentence names this one included), so a source analysed
-- before the prompt asked for a `mentioned` quote is asked once instead of on
-- every pass. A failed model call writes nothing: the source stays queued.
CREATE TABLE IF NOT EXISTS entity_quote_attempts (
  profile_id INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  attempted_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, source_kind, source_id)
);
-- Model-inferred editorial profile per outlet, rated over its own analysed
-- sources. Never per article, and only past a minimum sample.
CREATE TABLE IF NOT EXISTS outlet_profile (
  profile_id INTEGER NOT NULL DEFAULT 1,
  outlet TEXT NOT NULL,
  lean TEXT NOT NULL DEFAULT '',
  sensationalism TEXT NOT NULL DEFAULT '',
  sourcing TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  rationale TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '[]',
  sample_size INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  generated_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, outlet)
);
-- Retrieval-based check of one claim against OTHER analysed sources. The
-- verdict is corroborated, contradicted or unverified (never a ruling).
CREATE TABLE IF NOT EXISTS claim_check (
  profile_id INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  claim TEXT NOT NULL,
  verdict TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  citations TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  generated_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, source_kind, source_id, claim)
);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_key
  ON entity_mentions(profile_id, entity_key);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_source
  ON entity_mentions(profile_id, source_kind, source_id);

-- User playlists over music_tracks. The built-in 'favorites' playlist is a
-- row like any other (created on first use) so one code path serves both.
CREATE TABLE IF NOT EXISTS music_playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS music_playlist_tracks (
  playlist_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  added_ms INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);

-- Read-through cache for Wikimedia lookups (station/artist articles, logos).
-- Profile-scoped because a household profile may browse different stations.
-- The TTL is enforced by the reader (wiki_cache_get); writes prune month-old
-- rows, so this table is a cache and never a record.
CREATE TABLE IF NOT EXISTS wiki_cache (
  profile_id INTEGER NOT NULL,
  cache_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  fetched_at_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, cache_key)
);

-- Car shopper: one search and the cars it answered with, kept so a person can
-- come back to what they were considering without spending another Auto.dev
-- call. Both halves are DOCUMENTS on purpose — a kept search is a snapshot of
-- an afternoon, not a live query, and nothing reshapes it later.
CREATE TABLE IF NOT EXISTS car_saved_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL DEFAULT 1,
  label TEXT NOT NULL,
  query TEXT NOT NULL,
  listings TEXT NOT NULL,
  saved_ms INTEGER NOT NULL
);

-- Grocery history: what this app added to a Kroger cart, and what a person
-- pasted from an old receipt export. Kroger's public cart cannot be read back
-- and no order history is exposed, so this table IS the history — the deal
-- watch is a query over it.
CREATE TABLE IF NOT EXISTS grocery_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL DEFAULT 1,
  upc TEXT NOT NULL,
  description TEXT NOT NULL,
  brand TEXT,
  size TEXT,
  price REAL,
  regular REAL,
  promo REAL,
  location_id TEXT NOT NULL DEFAULT '',
  store_name TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'app',
  at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS grocery_purchases_by_profile
  ON grocery_purchases (profile_id, at_ms DESC);

-- Car shopper: a search that KEEPS LOOKING. A watch is the query plus the
-- listings it has seen, updated in place on every pass, so what is new since
-- yesterday is a column rather than a diff of two API answers.
CREATE TABLE IF NOT EXISTS car_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL DEFAULT 1,
  label TEXT NOT NULL,
  query TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_ms INTEGER NOT NULL
);

-- One row per listing per watch. `payload` is the whole CarListing JSON (the
-- page renders it and the price/miles columns are for ordering); first/last
-- seen and the notify stamp are what make a pass incremental, and gone_ms
-- keeps a car that vanished out of the new list without forgetting it.
CREATE TABLE IF NOT EXISTS car_watch_listings (
  watch_id INTEGER NOT NULL,
  vin TEXT NOT NULL,
  title TEXT NOT NULL,
  price INTEGER,
  miles INTEGER,
  year INTEGER,
  payload TEXT NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  price_changed_ms INTEGER,
  notified_ms INTEGER,
  gone_ms INTEGER,
  -- Which PAGE of the price-sorted list found it. A pass only marks a car gone
  -- when it read that deep, or a shallow pass would declare page 3 vanished.
  found_page INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (watch_id, vin)
);

-- A star on a CAR, not on a watch. The listings row above is rewritten by every
-- pass and holds no user state at all, so a favourite is its own table keyed by
-- (profile, VIN): the same car found by a second watch — or by a search nobody
-- kept — is still the car the person starred.
CREATE TABLE IF NOT EXISTS car_favorites (
  profile_id INTEGER NOT NULL,
  vin TEXT NOT NULL,
  saved_ms INTEGER NOT NULL,
  PRIMARY KEY (profile_id, vin)
);
";

/// Default profile id, reserved at schema creation. Legacy favorites and
/// subscriptions (pre-profile rows) are backfilled into it.
pub const DEFAULT_PROFILE_ID: i64 = 1;

/// Hard retention for cached Wikimedia rows (writes prune beyond this).
/// Readers still apply their own TTL; this only stops the table growing.
pub const WIKI_CACHE_PRUNE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// How many kept car searches one profile holds. Past this the OLDEST go: a
/// list nobody scrolls is not a shortlist.
pub const CAR_SAVED_KEEP: i64 = 40;

/// One saved car search as STORED: the query and the listings are JSON text,
/// read whole by `car_shopper::saved`.
#[derive(Debug, Clone, PartialEq)]
pub struct CarSavedRow {
    pub id: i64,
    pub label: String,
    pub query: String,
    pub listings: String,
    pub saved_ms: i64,
}

/// One car watch as STORED. The query is JSON text, read by `car_watch`.
#[derive(Debug, Clone, PartialEq)]
pub struct CarWatchRow {
    pub id: i64,
    pub profile_id: i64,
    pub label: String,
    pub query: String,
    pub enabled: bool,
    pub last_run_ms: i64,
    pub last_error: Option<String>,
    pub created_ms: i64,
}

/// One listing a watch has seen. `payload` is the whole `CarListing` JSON.
#[derive(Debug, Clone, PartialEq)]
pub struct CarWatchListingRow {
    pub vin: String,
    pub title: String,
    pub price: Option<i64>,
    pub miles: Option<i64>,
    pub year: Option<i64>,
    pub payload: String,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub price_changed_ms: Option<i64>,
    pub notified_ms: Option<i64>,
    pub gone_ms: Option<i64>,
}

/// A starred car joined to the watch row that can draw it, so the favourites
/// list is ONE query rather than one per watch.
#[derive(Debug, Clone, PartialEq)]
pub struct FavoriteListing {
    pub saved_ms: i64,
    pub watch_id: i64,
    pub watch_label: String,
    pub row: CarWatchListingRow,
}

/// Delete every entity row whose NAME is a bare number.
///
/// The analysis prompt refuses one now (`entities::is_numeric_name`), but that
/// only guards NEW material: every stored mention of `2027` / `1979` / `1921`
/// predates the rule, and `entities_list` aggregates mentions, so the dossier
/// a person sees only goes away by rewriting the rows. An alias pointing at a
/// number goes with it — merging into `2027` names nothing either. Idempotent:
/// a second open matches nothing.
/// Re-title the rows an older build wrote with the file-name convention, so a
/// library that predates `normalize_capture_title` groups one show into one
/// tile without the web layer repairing it on every read.
///
/// Idempotent by construction: the normalizer is a fixed point (a segment with
/// no `_` and no repeat collapses to itself), so the second open rewrites
/// nothing. Only rows that actually change are written.
fn normalize_stored_titles(conn: &Connection) -> Result<usize, String> {
    let mut stmt = conn
        .prepare("SELECT file_path, title FROM recordings WHERE title IS NOT NULL AND title <> ''")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    let mut changed = 0usize;
    for (file_path, title) in rows {
        let fixed = Store::normalize_capture_title(&title);
        if fixed == title {
            continue;
        }
        changed += conn
            .execute(
                "UPDATE recordings SET title = ?2 WHERE file_path = ?1",
                rusqlite::params![file_path, fixed],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(changed)
}

fn drop_numeric_entities(conn: &Connection) -> Result<usize, String> {
    let mut stmt = conn
        .prepare("SELECT DISTINCT entity_key, name FROM entity_mentions")
        .map_err(|e| e.to_string())?;
    let keys = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    let numeric = keys
        .into_iter()
        .filter(|(_, name)| crate::entities::is_numeric_name(name))
        .map(|(key, _)| key)
        .collect::<Vec<_>>();
    let mut dropped = 0usize;
    for key in numeric {
        dropped += conn
            .execute("DELETE FROM entity_mentions WHERE entity_key = ?1", [&key])
            .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM entity_aliases WHERE alias_key = ?1 OR canonical_key = ?1",
            [&key],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(dropped)
}

/// Rebuild a legacy table so `profile_id` joins its primary key, backfilling
/// every existing row into the Default profile. SQLite cannot widen a
/// primary key in place, so this is the standard rename/create/copy/drop.
fn rebuild_with_profile_id(conn: &Connection, table: &str) -> Result<(), String> {
    let (create, cols) = match table {
        "favorites" => (
            "CREATE TABLE favorites (
               profile_id INTEGER NOT NULL DEFAULT 1,
               kind TEXT NOT NULL,
               station_id TEXT NOT NULL,
               name TEXT,
               added_at_ms INTEGER NOT NULL,
               PRIMARY KEY (profile_id, kind, station_id)
             )",
            "kind, station_id, name, added_at_ms",
        ),
        "podcast_subscriptions" => (
            "CREATE TABLE podcast_subscriptions (
               profile_id INTEGER NOT NULL DEFAULT 1,
               feed_url TEXT NOT NULL,
               podcast_id INTEGER NOT NULL,
               title TEXT NOT NULL,
               author TEXT,
               image TEXT,
               description TEXT,
               subscribed_at TEXT NOT NULL,
               PRIMARY KEY (profile_id, feed_url)
             )",
            "feed_url, podcast_id, title, author, image, description, subscribed_at",
        ),
        "feed_subscriptions" => (
            "CREATE TABLE feed_subscriptions (
               profile_id INTEGER NOT NULL DEFAULT 1,
               feed_url TEXT NOT NULL,
               title TEXT NOT NULL,
               site_url TEXT,
               logo_url TEXT,
               description TEXT,
               subscribed_at TEXT NOT NULL,
               last_fetched_at TEXT,
               latest_item_date TEXT,
               last_read_at TEXT,
               PRIMARY KEY (profile_id, feed_url)
             )",
            "feed_url, title, site_url, logo_url, description, subscribed_at, last_fetched_at, latest_item_date, last_read_at",
        ),
        other => return Err(format!("no profile migration defined for table {other}")),
    };
    let old = format!("{table}_pre_profiles");
    let sql = format!(
        "ALTER TABLE {table} RENAME TO {old};
         {create};
         INSERT INTO {table} (profile_id, {cols}) SELECT 1, {cols} FROM {old};
         DROP TABLE {old};"
    );
    conn.execute_batch(&sql)
        .map_err(|e| format!("{table} profile migration failed: {e}"))
}

impl Store {
    /// Open an EXISTING database read-only: no schema, no migrations, no
    /// writes. Used by inspections of a database this process does not own
    /// (the built-in MCP server moved to `open_existing_rw` when its library
    /// tools started moving captures).
    pub fn open_read_only(db_path: &Path) -> Result<Self, String> {
        if !db_path.is_file() {
            return Err(format!("database not found: {}", db_path.display()));
        }
        let conn = Connection::open_with_flags(
            db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("cannot open {}: {e}", db_path.display()))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Open an EXISTING database read-write, deliberately WITHOUT the schema
    /// and the migrations `open()` runs.
    ///
    /// The built-in MCP server's library tools move captures and index rows
    /// while the running app owns the same file. Running the schema from a
    /// second process is a write transaction that can fail mid-upgrade with
    /// `database is locked`, so only the narrow write surface those tools need
    /// (`recordings_move`, `recordings_set_title`, `recordings_delete`) is
    /// reachable from here.
    pub fn open_existing_rw(db_path: &Path) -> Result<Self, String> {
        if !db_path.is_file() {
            return Err(format!("database not found: {}", db_path.display()));
        }
        let conn = Connection::open_with_flags(
            db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("cannot open {}: {e}", db_path.display()))?;
        // The app holds the WAL writer; wait for it instead of failing the
        // move with "database is locked".
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("busy_timeout failed: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Open (creating dirs + schema as needed). Safe to call again on an
    /// existing DB — the schema uses IF NOT EXISTS so upgrades are additive.
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(dir) = db_path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("cannot create app-data dir {}: {e}", dir.display()))?;
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("cannot open {}: {e}", db_path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("WAL failed: {e}"))?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(|e| format!("synchronous failed: {e}"))?;
        conn.execute_batch(SCHEMA)
            .map_err(|e| format!("schema init failed: {e}"))?;
        // Additive column migrations: SCHEMA's IF NOT EXISTS only helps new
        // DBs, so existing installs need an explicit ALTER for columns added
        // after first release. Cheap PRAGMA check, no migration framework.
        let has_hd: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('ota_radio_stations') WHERE name = 'hd'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_hd {
            conn.execute_batch(
                "ALTER TABLE ota_radio_stations ADD COLUMN hd INTEGER NOT NULL DEFAULT 0",
            )
            .map_err(|e| format!("hd column migration failed: {e}"))?;
        }
        // Capture outcome columns: legacy recording rows predate them, and
        // the frontend selects them for the library's failure notice. `genre`
        // arrived later still, with the genre folder layout.
        for (column, decl) in [("status", "TEXT"), ("error", "TEXT"), ("genre", "TEXT")] {
            let has_column: bool = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM pragma_table_info('recordings') WHERE name = '{column}'"
                    ),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)
                .unwrap_or(false);
            if !has_column {
                conn.execute_batch(&format!(
                    "ALTER TABLE recordings ADD COLUMN {column} {decl}"
                ))
                .map_err(|e| format!("recordings {column} column migration failed: {e}"))?;
            }
        }
        // One airing can write several capture files — a capture that dies
        // mid-window is continued into a new one — so the schedule row
        // remembers every part and the airing's end joins them into one.
        let has_dvr_parts: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('dvr_schedules') WHERE name = 'parts'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_dvr_parts {
            conn.execute_batch("ALTER TABLE dvr_schedules ADD COLUMN parts TEXT")
                .map_err(|e| format!("dvr_schedules parts column migration failed: {e}"))?;
        }
        let has_music_artwork: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('music_tracks') WHERE name = 'artwork_url'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_music_artwork {
            conn.execute_batch("ALTER TABLE music_tracks ADD COLUMN artwork_url TEXT")
                .map_err(|e| format!("music_tracks artwork_url migration failed: {e}"))?;
        }
        // A watch pages now, so a stored car remembers which PAGE found it: a
        // pass only marks a car gone when it read that deep, or a one-page pass
        // would declare everything page 2 ever found vanished.
        let has_found_page: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('car_watch_listings') WHERE name = 'found_page'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_found_page {
            conn.execute_batch(
                "ALTER TABLE car_watch_listings ADD COLUMN found_page INTEGER NOT NULL DEFAULT 1",
            )
            .map_err(|e| format!("car_watch_listings found_page migration failed: {e}"))?;
        }
        // Category briefings were once written from RSS articles only; the
        // podcast count is how a card knows it also has episodes behind it.
        let has_episode_count: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('feed_digests') WHERE name = 'episode_count'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_episode_count {
            conn.execute_batch(
                "ALTER TABLE feed_digests ADD COLUMN episode_count INTEGER NOT NULL DEFAULT 0",
            )
            .map_err(|e| format!("feed_digests episode_count migration failed: {e}"))?;
        }
        // Briefings moved from the provider's category to a high-level topic
        // (Technology, National, Local …): the article's own topic and the
        // headline translated into the user's language were added with it.
        for (table, column, decl) in [
            ("feed_articles", "topic", "TEXT NOT NULL DEFAULT ''"),
            ("feed_articles", "title_local", "TEXT"),
            ("feed_articles", "image_url", "TEXT"),
            ("feed_articles", "author", "TEXT"),
            ("feed_articles", "tags", "TEXT NOT NULL DEFAULT ''"),
            ("feed_articles", "content_html", "TEXT"),
            ("podcast_episodes", "topic", "TEXT NOT NULL DEFAULT ''"),
            // NULL on purpose: an older install's mentions are "not asked" and
            // the entities worker files them; a stored answer is '' when no
            // label fitted, which must not be re-asked.
            ("entity_mentions", "category", "TEXT"),
        ] {
            let has_column: bool = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = '{column}'"
                    ),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)
                .unwrap_or(false);
            if !has_column {
                conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))
                    .map_err(|e| format!("{table} {column} column migration failed: {e}"))?;
            }
        }
        // The index needs the column, so it can only exist once the ALTERs
        // above have run on an older database.
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_feed_articles_topic
               ON feed_articles(profile_id, topic, published_ms DESC)",
        )
        .map_err(|e| format!("feed_articles topic index failed: {e}"))?;
        // Caption language for the whisper ST daemon (null = the env/deployment
        // default; 'translate', 'auto' or an ISO-639 code — see radio_stt.py).
        // Per-station, not global: Phoenix's band mixes English AND Spanish
        // (Univision) stations, and each wants its own caption dialect.
        let has_lang: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('ota_radio_stations') WHERE name = 'lang'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_lang {
            conn.execute_batch("ALTER TABLE ota_radio_stations ADD COLUMN lang TEXT")
                .map_err(|e| format!("lang column migration failed: {e}"))?;
        }
        // Briefing source spans arrived after digests shipped. A stored digest
        // from an older build has none, so its card shows no minutes until the
        // category is next rewritten.
        let has_sources: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('feed_digests') WHERE name = 'sources'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n > 0)
            .unwrap_or(false);
        if !has_sources {
            conn.execute_batch(
                "ALTER TABLE feed_digests ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'",
            )
            .map_err(|e| format!("feed_digests sources column migration failed: {e}"))?;
        }
        // Podcast chapter markers arrived after the capture pipeline shipped;
        // rows summarized by an older build get backfilled on the next tick
        // (chapters_ms starts NULL, so the first attempt is immediate).
        for (column, decl) in [("chapters", "TEXT"), ("chapters_ms", "INTEGER")] {
            let has_column: bool = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM pragma_table_info('podcast_episodes') WHERE name = '{column}'"
                    ),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)
                .unwrap_or(false);
            if !has_column {
                conn.execute_batch(&format!(
                    "ALTER TABLE podcast_episodes ADD COLUMN {column} {decl}"
                ))
                .map_err(|e| format!("podcast_episodes {column} column migration failed: {e}"))?;
            }
        }
        // Profile scoping: legacy favorites/subscriptions predate profiles and
        // belong to the Default profile (id 1). New DBs are created with
        // profile_id and skip the rebuild entirely.
        for table in ["favorites", "podcast_subscriptions", "feed_subscriptions"] {
            let has_profile_id: bool = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = 'profile_id'"
                    ),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .map(|n| n > 0)
                .unwrap_or(false);
            if !has_profile_id {
                rebuild_with_profile_id(&conn, table)?;
            }
        }
        // The Default profile must always exist: legacy rows land there and a
        // fresh install needs somewhere to live before any profile is created.
        let profile_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM profiles", [], |r| r.get(0))
            .map_err(|e| format!("profile count failed: {e}"))?;
        if profile_count == 0 {
            conn.execute(
                "INSERT INTO profiles (id, name, icon, created_at_ms) VALUES (1, 'Default', 'person', ?1)",
                [now_ms()],
            )
            .map_err(|e| format!("default profile insert failed: {e}"))?;
        }
        // A starred BROADCAST station is not an internet channel. The IPTV
        // page stars both kinds in one grid, so its broadcast picks (the OTA
        // stations the capture knows, ids minted `<CALLSIGN>.<cc>@SD`) were
        // written as kind `iptv` alongside catalog ids like `CNN.us` — and a
        // query for "my internet channels" then returned rows the bundled
        // catalog cannot resolve (bench 2026-10-28: 71 of 244 `iptv` rows were
        // `@SD` mints, and the guide-coverage panel counted every one of them
        // as a matching failure). The broadcast guide for those comes from
        // the capture's OTA lineup, not from the streaming one, so they are
        // their own namespace. `favorites` already keys on
        // (profile, kind, station_id), so this is a RENAME: OR REPLACE folds a
        // duplicate that a re-star left in both kinds, and a second run
        // matches nothing.
        conn.execute_batch(
            "UPDATE OR REPLACE favorites SET kind = 'broadcast'
               WHERE kind = 'iptv' AND lower(station_id) LIKE '%@sd'",
        )
        .map_err(|e| format!("favorites broadcast migration failed: {e}"))?;
        // The capture pipeline's title convention (`normalize_capture_title`)
        // only reaches rows written AFTER it existed, so a library indexed by
        // an older build keeps the split it was written with — bench 2026-11-10:
        // 45 `Duck Dynasty__Duck Dynasty` + 8 `Duck_Dynasty` + 45 plain
        // `Duck Dynasty`, i.e. three groups the web layer had to repair on
        // every read. Re-titled here instead: the function is a fixed point, so
        // a second launch matches nothing and the sweep costs one SELECT.
        normalize_stored_titles(&conn)?;
        // A bare number is not an entity (`entities::is_numeric_name`), so the
        // rows an older build stored for model years (`2027`, `1979`, `1921`)
        // go once, here — the analysis prompt no longer accepts them, and an
        // index that keeps showing them is not a prompt bug a restart can fix.
        drop_numeric_entities(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Cheap liveness probe for media_health: the store answers a trivial
    /// query (a wedged SQLite lock surfaces here instead of everywhere).
    pub fn health_check(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row("SELECT 1", [], |_| Ok(()))
            .map_err(|e| format!("store unreachable: {e}"))
    }

    // ------------------------------------------------------------------
    // DVR schedules
    // ------------------------------------------------------------------

    /// Create or update a schedule. The id is the client-minted primary key
    /// (`station:program:start`), so re-putting a row (a status transition:
    /// scheduled → recording → completed/cancelled/failed) UPDATES the
    /// existing row instead of being swallowed as a duplicate. Returns false
    /// only when a *different* id already covers the same airing
    /// (station+start, not cancelled) — a genuine re-schedule. The web
    /// scheduler falls back to its local store on false.
    ///
    /// The airing's identity is the STATION and the START, never the program
    /// id: the stored guide carries no program id, so a booking path that
    /// resolves one (auto-record, the MCP tool, a recovery re-booking) mints
    /// the airing's own start stamp as `program_id` while the web scheduler
    /// keeps the guide's, and keying the duplicate check on it let one airing
    /// exist twice. Both rows then recorded the same minutes into two parts
    /// (bench 2026-10-30: two continuations of one Reba airing, 51 MB each,
    /// written at the same instant).
    pub fn dvr_schedule(&self, s: &DvrSchedule) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM dvr_schedules
                 WHERE station_id = ?1 AND start_time_ms = ?2
                   AND id != ?3 AND status != 'cancelled'",
                rusqlite::params![s.station_id, s.start_time_ms, s.id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if dup > 0 {
            return Ok(false);
        }
        conn.execute(
            "INSERT INTO dvr_schedules
               (id, station_id, program_id, show_title, episode_title, description,
                channel_name, stream_url, start_time_ms, end_time_ms, created_at_ms,
                status, series_key, file_path, size_bytes, error)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
             ON CONFLICT(id) DO UPDATE SET
               show_title = excluded.show_title,
               episode_title = excluded.episode_title,
               description = excluded.description,
               channel_name = excluded.channel_name,
               stream_url = excluded.stream_url,
               end_time_ms = excluded.end_time_ms,
               status = excluded.status,
               series_key = excluded.series_key,
               file_path = excluded.file_path,
               size_bytes = excluded.size_bytes,
               error = excluded.error",
            rusqlite::params![
                s.id,
                s.station_id,
                s.program_id,
                s.show_title,
                s.episode_title,
                s.description,
                s.channel_name,
                s.stream_url,
                s.start_time_ms,
                s.end_time_ms,
                s.created_at_ms,
                s.status,
                s.series_key,
                s.file_path,
                s.size_bytes,
                s.error,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    fn row_to_schedule(r: &rusqlite::Row) -> rusqlite::Result<DvrSchedule> {
        Ok(DvrSchedule {
            id: r.get("id")?,
            station_id: r.get("station_id")?,
            program_id: r.get("program_id")?,
            show_title: r.get("show_title")?,
            episode_title: r.get("episode_title")?,
            description: r.get("description")?,
            channel_name: r.get("channel_name")?,
            stream_url: r.get("stream_url")?,
            start_time_ms: r.get("start_time_ms")?,
            end_time_ms: r.get("end_time_ms")?,
            created_at_ms: r.get("created_at_ms")?,
            status: r.get("status")?,
            series_key: r.get("series_key")?,
            file_path: r.get("file_path")?,
            size_bytes: r.get("size_bytes")?,
            error: r.get("error")?,
        })
    }

    pub fn dvr_list(&self) -> Result<Vec<DvrSchedule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM dvr_schedules ORDER BY start_time_ms DESC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_schedule)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// How many finished rows the UI's schedule list keeps, newest first.
    ///
    /// `dvr_list` is the ENGINE's view: recovery, the series sweep and the
    /// booking checks all need every row. A screen never does, and the
    /// scheduler re-reads the list every 5 s — on the bench that was 1,693
    /// rows and 1.1 MB re-serialised 17k times a day for a diff of statuses.
    pub const DVR_UI_HISTORY_ROWS: i64 = 300;

    /// The schedule list a UI reads: every row that is still live
    /// (`scheduled`/`recording`/`interrupted`, however old) plus the newest
    /// `DVR_UI_HISTORY_ROWS` finished ones.
    ///
    /// A finished airing older than that window is still the LIBRARY's (its
    /// capture has its own row), so the schedule modal loses nothing a user
    /// can act on.
    pub fn dvr_list_for_ui(&self) -> Result<Vec<DvrSchedule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "WITH recent AS (\n                     SELECT id FROM dvr_schedules\n                     ORDER BY start_time_ms DESC LIMIT ?1\n                 )\n                 SELECT * FROM dvr_schedules\n                 WHERE status IN ('scheduled', 'recording', 'interrupted')\n                    OR id IN (SELECT id FROM recent)\n                 ORDER BY start_time_ms DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([Self::DVR_UI_HISTORY_ROWS], Self::row_to_schedule)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn dvr_get(&self, id: &str) -> Result<Option<DvrSchedule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM dvr_schedules WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map([id], Self::row_to_schedule)
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    /// Schedules due right now: scheduled, start passed, window still open.
    /// (A 3s minimum-remaining guard lives in the engine, not here.)
    pub fn dvr_due(&self, now_ms: i64) -> Result<Vec<DvrSchedule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM dvr_schedules
                 WHERE status = 'scheduled' AND start_time_ms <= ?1 AND end_time_ms > ?1
                 ORDER BY start_time_ms ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([now_ms], Self::row_to_schedule)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Earliest future start among scheduled rows (None when nothing is
    /// scheduled) — the engine's sleep deadline.
    pub fn dvr_next_start(&self, now_ms: i64) -> Result<Option<i64>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let next: Option<i64> = conn
            .query_row(
                "SELECT MIN(start_time_ms) FROM dvr_schedules
                 WHERE status = 'scheduled' AND start_time_ms > ?1",
                [now_ms],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(next)
    }

    /// Which airing wrote each capture file: `<file name>` → schedule id.
    ///
    /// The captures of ONE airing are the files that share a schedule row, and
    /// that is the only identity that can tell them from a channel airing the
    /// same show back-to-back: a marathon's next episode starts where the last
    /// one ended, so proximity in time cannot separate the two (bench
    /// 2026-11-14 — grouping by file-name family offered an 8-part, 8-hour
    /// "airing" of The Librarians and a 2-part Hudson & Rex, every one of them
    /// a complete episode).
    ///
    /// One query, keyed by file NAME: the same capture can be named by an
    /// absolute path in `file_path` and by the same path in `parts`, and the
    /// join and the library both speak of it by name.
    pub fn dvr_capture_owners(&self) -> Result<std::collections::HashMap<String, String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, file_path, parts FROM dvr_schedules")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let id: String = r.get(0)?;
                let file: Option<String> = r.get(1)?;
                let parts: Option<String> = r.get(2)?;
                Ok((id, file, parts))
            })
            .map_err(|e| e.to_string())?;
        let mut out = std::collections::HashMap::new();
        for row in rows {
            let (id, file, parts) = row.map_err(|e| e.to_string())?;
            for path in parse_parts(parts.as_deref()).into_iter().chain(file) {
                if let Some(name) = std::path::Path::new(&path)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                {
                    out.insert(name, id.clone());
                }
            }
        }
        Ok(out)
    }

    /// The airings the engine is capturing right now.
    ///
    /// The merge survey must never touch one of these: its files are still
    /// being written, and the DVR joins its OWN parts when the window closes
    /// (`finish_airing_parts`), so joining them early is work on moving media
    /// that the engine then has to join again. The LIBRARY row of a capture in
    /// flight says `completed` or nothing at all, which is exactly why the
    /// authoritative status is the schedule row's (bench 2026-11-14: an apply
    /// merged two parts of a Duck Dynasty airing that was still recording).
    pub fn dvr_airings_in_flight(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id FROM dvr_schedules WHERE status = 'recording'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<String>, _>>()
            .map_err(|e| e.to_string())
    }

    /// The parts this airing has written, in capture order.
    ///
    /// One path per line: no path can contain a newline, so the list needs no
    /// escaping. A legacy row (captured before the column existed) answers
    /// empty, which is why media.rs also adopts parts by file name at startup.
    pub fn dvr_parts(&self, id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let raw: Option<String> = conn
            .query_row("SELECT parts FROM dvr_schedules WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        Ok(parse_parts(raw.as_deref()))
    }

    /// Note the file a just-started capture is writing on its schedule row.    ///
    /// The path is written ONCE per airing (a continuation must never
    /// overwrite it): it is the file a restart resumes INTO, and the one the
    /// final join concatenates onto. Before this existed, nothing recorded
    /// what an in-flight capture was writing, so the only thing a restart
    /// could do with its partial was mark the airing failed and stop
    /// (media.rs `recover_interrupted_captures`). The status/error write is
    /// the same claim `start_due` makes when it claims the row.
    pub fn dvr_note_capture_started(&self, id: &str, file_path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dvr_schedules
                SET status = 'recording',
                    -- A starved airing's own sentence outlives the claim: this
                    -- write is what clears a WAITING reason, but the continuation
                    -- that follows a provider freeze lands here AFTER the note
                    -- (bench 2026-11-12: it was written at 10:13:29 and the row
                    -- was blank a minute later).
                    error = CASE
                        WHEN error LIKE 'the provider keeps freezing%' THEN error
                        ELSE NULL
                    END,
                    file_path = CASE
                        WHEN file_path IS NULL OR file_path = '' THEN ?2
                        ELSE file_path
                    END
              WHERE id = ?1",
            rusqlite::params![id, file_path],
        )
        .map_err(|e| e.to_string())?;
        // Remember EVERY part this airing writes — a continuation writes its
        // own file, and the airing's end joins them into the first one. A
        // repeated note for the same path (the watcher retrying, a resumed
        // capture) must not duplicate it: the list is what the join walks.
        let raw: Option<String> = conn
            .query_row("SELECT parts FROM dvr_schedules WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        let mut parts = parse_parts(raw.as_deref());
        if !parts.iter().any(|p| p == file_path) {
            parts.push(file_path.to_string());
            conn.execute(
                "UPDATE dvr_schedules SET parts = ?2 WHERE id = ?1",
                rusqlite::params![id, parts.join("\n")],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Windows that passed entirely while idle → 'missed'.
    pub fn dvr_mark_missed(&self, now_ms: i64, reason: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dvr_schedules
             SET status = 'missed', error = ?2
             WHERE status = 'scheduled' AND end_time_ms <= ?1",
            rusqlite::params![now_ms, reason],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn dvr_set_status(
        &self,
        id: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dvr_schedules SET status = ?2, error = ?3 WHERE id = ?1",
            rusqlite::params![id, status, error],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Cancel every airing a series rule has booked and not yet started.
    ///
    /// Turning a series off (or deleting it) used to leave its queued airings
    /// alone: the rule stopped booking NEW ones while the episodes already on
    /// the books still recorded, which is not what "cancel this series" means
    /// to the person who pressed it. Only `scheduled` rows move — a capture
    /// that is `recording` is stopped through the session registry
    /// (`dvr_schedule_stop_capture`), and `missed`/`failed`/`completed` is
    /// history rather than a booking. Returns how many rows it cancelled.
    pub fn dvr_cancel_series(&self, key: &str) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let cancelled = conn
            .execute(
                "UPDATE dvr_schedules SET status = 'cancelled'\n                 WHERE series_key = ?1 AND status = 'scheduled'",
                [key],
            )
            .map_err(|e| e.to_string())?;
        Ok(cancelled)
    }

    /// The schedule row a library capture came from.
    ///
    /// `file_path` is written when the capture produced bytes, so it is the
    /// exact answer; a capture that never wrote a file (the interesting case —
    /// it is the one that failed) only has its show title and start time to go
    /// on, which is why the fallback is scoped to a day either side.
    pub fn dvr_for_capture(
        &self,
        file_path: &str,
        show_title: Option<&str>,
        around_ms: i64,
    ) -> Result<Option<DvrSchedule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let name = Path::new(file_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_path.to_string());
        let mut stmt = conn
            .prepare(
                "SELECT * FROM dvr_schedules
                 WHERE file_path = ?1 OR file_path LIKE '%' || ?2
                 ORDER BY start_time_ms DESC LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(rusqlite::params![file_path, name], Self::row_to_schedule)
            .map_err(|e| e.to_string())?;
        if let Some(row) = rows.next() {
            return Ok(Some(row.map_err(|e| e.to_string())?));
        }
        let Some(title) = show_title.map(str::trim).filter(|t| !t.is_empty()) else {
            return Ok(None);
        };
        let mut stmt = conn
            .prepare(
                "SELECT * FROM dvr_schedules
                 WHERE lower(show_title) = lower(?1)
                   AND start_time_ms BETWEEN ?2 AND ?3
                 ORDER BY start_time_ms DESC LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let day: i64 = 86_400_000;
        let mut rows = stmt
            .query_map(
                rusqlite::params![title, around_ms - day, around_ms + day],
                Self::row_to_schedule,
            )
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    /// The next future airing of `title` on one station, in the locally
    /// collected guide. Titles compare case-insensitively on the whole string:
    /// a partial match would reschedule the wrong programme ("Bull" also
    /// matches "Bullrun" in a substring search).
    pub fn epg_next_airing(
        &self,
        station_id: &str,
        title: &str,
        after_ms: i64,
    ) -> Result<Option<EpgProgramRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT station_id, start_ms, end_ms, title, description, category, episode_title, icon_url
                 FROM iptv_epg_programs
                 WHERE station_id = ?1 AND lower(title) = lower(?2) AND start_ms > ?3
                 ORDER BY start_ms ASC LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(rusqlite::params![station_id, title.trim(), after_ms], |r| {
                Ok(EpgProgramRow {
                    station_id: r.get("station_id")?,
                    start_ms: r.get("start_ms")?,
                    end_ms: r.get("end_ms")?,
                    title: r.get("title")?,
                    description: r.get("description")?,
                    category: r.get("category")?,
                    episode_title: r.get("episode_title")?,
                    icon_url: r.get("icon_url")?,
                })
            })
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    /// One title convention for the library, applied on WRITE so no surface has
    /// to repair a show's name.
    ///
    /// The `recordings.title` column is filled from three unrelated sources —
    /// the webview's `Show__Channel` hint, a capture FILE name parsed back by
    /// `media::parse_capture_file_name`, and the joined continuation — and only
    /// the first is already a display name. Measured 2026-11-10 on 200 live
    /// rows: one show reached the library as `Duck Dynasty__Duck Dynasty` (45
    /// rows) and `Duck_Dynasty` (8), so the grid drew two tiles for it and each
    /// tile's count covered half the episodes.
    ///
    /// Three rules, all about the app's OWN separators:
    /// - `__` separates fields (`show__channel`, `show__episode__channel`), so
    ///   the segment structure is kept;
    /// - inside a segment `_` is the space the file-name path substituted, so it
    ///   becomes a space again (and runs of whitespace collapse);
    /// - a trailing segment that repeats the one before it is a channel that IS
    ///   the show's name (`Duck Dynasty__Duck Dynasty`), not information, so it
    ///   is dropped — only an EXACT repeat, never a prefix, because
    ///   `The Rifleman__The Rifleman Grit Xtra` is two real fields.
    ///
    /// An empty result falls back to the trimmed input: a row always carries the
    /// name it was written with rather than nothing.
    pub fn normalize_capture_title(raw: &str) -> String {
        let collapse = |segment: &str| {
            segment
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let mut segments: Vec<String> = raw
            .split("__")
            .map(|segment| collapse(&segment.replace('_', " ")))
            .filter(|segment| !segment.is_empty())
            .collect();
        let same = |a: &str, b: &str| {
            let key = |s: &str| -> String {
                s.chars()
                    .filter(|c| c.is_alphanumeric())
                    .flat_map(char::to_lowercase)
                    .collect()
            };
            key(a) == key(b)
        };
        let mut deduped: Vec<String> = Vec::new();
        for segment in segments.drain(..) {
            if deduped.last().is_some_and(|prev| same(prev, &segment)) {
                continue;
            }
            deduped.push(segment);
        }
        let out = deduped.join("__");
        if out.is_empty() {
            raw.trim().to_string()
        } else {
            out
        }
    }

    /// Remove a schedule row entirely (cleanup of old missed/failed rows).
    pub fn dvr_delete(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dvr_schedules WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Mark a schedule finished with its output file; also indexes the
    /// recording so the library list is one query. `status` is normally
    /// 'completed', but a usable *partial* file (user cancel, app shutdown)
    /// is still indexed while the schedule row honestly reports 'failed' —
    /// the library lists what exists on disk, the schedule list says whether
    /// the full window was captured.
    pub fn dvr_complete(
        &self,
        id: &str,
        status: &str,
        error: Option<&str>,
        file_path: &str,
        size_bytes: i64,
        container: &str,
        started_at_iso: &str,
        duration_seconds: i64,
        title: &str,
        channel: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dvr_schedules SET status = ?2, file_path = ?3,
               size_bytes = ?4, error = ?5 WHERE id = ?1",
            rusqlite::params![id, status, file_path, size_bytes, error],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO recordings
               (file_path, kind, title, channel, started_at, duration_seconds, size_bytes, container)
             VALUES (?1, 'iptv', ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(file_path) DO UPDATE SET
               size_bytes = excluded.size_bytes,
               duration_seconds = excluded.duration_seconds",
            rusqlite::params![
                file_path,
                Self::normalize_capture_title(title),
                channel,
                started_at_iso,
                duration_seconds,
                size_bytes,
                container
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Series rules
    // ------------------------------------------------------------------

    pub fn series_enable(
        &self,
        key: &str,
        station_id: &str,
        show_title: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO series_rules (key, station_id, show_title, enabled, created_at_ms)
             VALUES (?1, ?2, ?3, 1, ?4)
             ON CONFLICT(key) DO UPDATE SET enabled = 1",
            rusqlite::params![key, station_id, show_title, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn series_set_enabled(&self, key: &str, enabled: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE series_rules SET enabled = ?2 WHERE key = ?1",
            rusqlite::params![key, enabled as i64],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn series_delete(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM series_rules WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn series_list(&self) -> Result<Vec<SeriesRule>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM series_rules ORDER BY created_at_ms ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(SeriesRule {
                    key: r.get("key")?,
                    station_id: r.get("station_id")?,
                    show_title: r.get("show_title")?,
                    enabled: r.get::<_, i64>("enabled")? != 0,
                    created_at_ms: r.get("created_at_ms")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    // ------------------------------------------------------------------
    // Profiles
    // ------------------------------------------------------------------

    pub fn profiles_list(&self) -> Result<Vec<Profile>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, name, icon, created_at_ms FROM profiles ORDER BY id ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Profile {
                    id: r.get("id")?,
                    name: r.get("name")?,
                    icon: r.get("icon")?,
                    created_at_ms: r.get("created_at_ms")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Create a profile. Names are unique case-insensitively so two people
    /// cannot end up as indistinguishable rows.
    pub fn profile_create(&self, name: &str, icon: &str) -> Result<Profile, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("profile name cannot be empty".into());
        }
        if name.chars().count() > 40 {
            return Err("profile name is too long (max 40 characters)".into());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let created_at_ms = now_ms();
        conn.execute(
            "INSERT INTO profiles (name, icon, created_at_ms) VALUES (?1, ?2, ?3)",
            rusqlite::params![name, icon, created_at_ms],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                format!("a profile named \"{name}\" already exists")
            } else {
                e.to_string()
            }
        })?;
        Ok(Profile {
            id: conn.last_insert_rowid(),
            name: name.to_string(),
            icon: icon.to_string(),
            created_at_ms,
        })
    }

    /// Rename and/or re-icon a profile.
    pub fn profile_update(&self, id: i64, name: &str, icon: &str) -> Result<(), String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("profile name cannot be empty".into());
        }
        if name.chars().count() > 40 {
            return Err("profile name is too long (max 40 characters)".into());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE profiles SET name = ?2, icon = ?3 WHERE id = ?1",
                rusqlite::params![id, name, icon],
            )
            .map_err(|e| {
                if e.to_string().contains("UNIQUE") {
                    format!("a profile named \"{name}\" already exists")
                } else {
                    e.to_string()
                }
            })?;
        if changed == 0 {
            return Err("profile not found".into());
        }
        Ok(())
    }

    /// Delete a profile and everything scoped to it (favorites + podcast/RSS
    /// subscriptions). The Default profile (id 1) is never deletable.
    pub fn profile_delete(&self, id: i64) -> Result<(), String> {
        if id == DEFAULT_PROFILE_ID {
            return Err("the Default profile cannot be deleted".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM favorites WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM podcast_subscriptions WHERE profile_id = ?1",
            [id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM feed_subscriptions WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM radio_subscriptions WHERE profile_id = ?1",
            [id],
        )
        .map_err(|e| e.to_string())?;
        // Locally stored articles + their AI briefings belong to the profile.
        tx.execute("DELETE FROM feed_articles WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM feed_digests WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM podcast_episodes WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        let deleted = tx
            .execute("DELETE FROM profiles WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        if deleted == 0 {
            return Err("profile not found".into());
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Favorites
    // ------------------------------------------------------------------

    pub fn favorites_list(&self, profile_id: i64, kind: &str) -> Result<Vec<Favorite>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM favorites WHERE profile_id = ?1 AND kind = ?2 ORDER BY added_at_ms ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, kind], |r| {
                Ok(Favorite {
                    kind: r.get("kind")?,
                    station_id: r.get("station_id")?,
                    name: r.get("name")?,
                    added_at_ms: r.get("added_at_ms")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn favorite_set(
        &self,
        profile_id: i64,
        kind: &str,
        station_id: &str,
        name: Option<&str>,
        on: bool,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if on {
            conn.execute(
                "INSERT INTO favorites (profile_id, kind, station_id, name, added_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(profile_id, kind, station_id) DO UPDATE SET name = COALESCE(excluded.name, name)",
                rusqlite::params![profile_id, kind, station_id, name, now_ms()],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "DELETE FROM favorites WHERE profile_id = ?1 AND kind = ?2 AND station_id = ?3",
                rusqlite::params![profile_id, kind, station_id],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn favorites_set_many(
        &self,
        profile_id: i64,
        kind: &str,
        station_ids: &[String],
        on: bool,
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut seen = HashSet::new();
        for raw_id in station_ids {
            let station_id = raw_id.trim();
            if station_id.is_empty() || !seen.insert(station_id) {
                continue;
            }
            if on {
                tx.execute(
                    "INSERT INTO favorites (profile_id, kind, station_id, name, added_at_ms)
                     VALUES (?1, ?2, ?3, NULL, ?4)
                     ON CONFLICT(profile_id, kind, station_id) DO NOTHING",
                    rusqlite::params![profile_id, kind, station_id, now_ms()],
                )
                .map_err(|e| e.to_string())?;
            } else {
                tx.execute(
                    "DELETE FROM favorites WHERE profile_id = ?1 AND kind = ?2 AND station_id = ?3",
                    rusqlite::params![profile_id, kind, station_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    // ------------------------------------------------------------------
    // IPTV EPG (local, favorites only)
    // ------------------------------------------------------------------


    /// Replace the stored guide for the given stations in one transaction.
    /// Programs are already filtered to favorited ids by the collector.
    pub fn epg_replace_stations(
        &self,
        station_ids: &[String],
        programs: &[EpgProgramRow],
        source: &str,
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for id in station_ids {
            tx.execute("DELETE FROM iptv_epg_programs WHERE station_id = ?1", [id])
                .map_err(|e| e.to_string())?;
        }
        let mut inserted = 0usize;
        for p in programs {
            let n = tx
                .execute(
                    "INSERT OR REPLACE INTO iptv_epg_programs
                     (station_id, start_ms, end_ms, title, description, category, episode_title, icon_url)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    rusqlite::params![
                        p.station_id, p.start_ms, p.end_ms, p.title, p.description,
                        p.category, p.episode_title, p.icon_url
                    ],
                )
                .map_err(|e| e.to_string())?;
            inserted += n;
        }
        let now = now_ms();
        for id in station_ids {
            let count = programs.iter().filter(|p| &p.station_id == id).count() as i64;
            tx.execute(
                "INSERT INTO iptv_epg_meta (station_id, refreshed_at_ms, program_count, source)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(station_id) DO UPDATE SET
                   refreshed_at_ms = excluded.refreshed_at_ms,
                   program_count = excluded.program_count,
                   source = excluded.source",
                rusqlite::params![id, now, count, source],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(inserted)
    }

    /// Programs overlapping `[start_ms, end_ms)` for the given stations.
    /// Every stored airing overlapping `[start_ms, end_ms)`, across all
    /// stations. Backs the built-in MCP server's guide tools, which ask
    /// "what's on now" without knowing the station ids up front.
    pub fn epg_programs_between(
        &self,
        start_ms: i64,
        end_ms: i64,
        limit: i64,
    ) -> Result<Vec<EpgProgramRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT station_id, start_ms, end_ms, title, description, category, episode_title, icon_url
                 FROM iptv_epg_programs
                 WHERE end_ms > ?1 AND start_ms < ?2
                 ORDER BY start_ms
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![start_ms, end_ms, limit], |r| {
                Ok(EpgProgramRow {
                    station_id: r.get("station_id")?,
                    start_ms: r.get("start_ms")?,
                    end_ms: r.get("end_ms")?,
                    title: r.get("title")?,
                    description: r.get("description")?,
                    category: r.get("category")?,
                    episode_title: r.get("episode_title")?,
                    icon_url: r.get("icon_url")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn epg_window(
        &self,
        station_ids: &[String],
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<EpgProgramRow>, String> {
        if station_ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // ?1/?2 are the window bounds; station ids start at ?3.
        let placeholders = (0..station_ids.len())
            .map(|i| format!("?{}", i + 3))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT station_id, start_ms, end_ms, title, description, category, episode_title, icon_url
             FROM iptv_epg_programs
             WHERE station_id IN ({placeholders}) AND end_ms > ?1 AND start_ms < ?2
             ORDER BY station_id, start_ms"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
        params.push(Box::new(start_ms));
        params.push(Box::new(end_ms));
        for id in station_ids {
            params.push(Box::new(id.clone()));
        }
        let rows = stmt
            .query_map(
                rusqlite::params_from_iter(params.iter().map(|p| p.as_ref())),
                |r| {
                    Ok(EpgProgramRow {
                        station_id: r.get("station_id")?,
                        start_ms: r.get("start_ms")?,
                        end_ms: r.get("end_ms")?,
                        title: r.get("title")?,
                        description: r.get("description")?,
                        category: r.get("category")?,
                        episode_title: r.get("episode_title")?,
                        icon_url: r.get("icon_url")?,
                    })
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every stored airing that carries an icon.
    ///
    /// Backs the recording library's show-art lookup: the guide's
    /// `<programme><icon>` is the SHOW's poster, which the grid prefers over
    /// the channel's network logo. Rows without an icon cannot answer, so they
    /// are filtered out here instead of every caller re-checking.
    pub fn epg_icons(&self) -> Result<Vec<EpgProgramRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT station_id, start_ms, end_ms, title, description, category, episode_title, icon_url
                 FROM iptv_epg_programs
                 WHERE icon_url IS NOT NULL AND icon_url <> ''
                 ORDER BY station_id, start_ms",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(EpgProgramRow {
                    station_id: r.get("station_id")?,
                    start_ms: r.get("start_ms")?,
                    end_ms: r.get("end_ms")?,
                    title: r.get("title")?,
                    description: r.get("description")?,
                    category: r.get("category")?,
                    episode_title: r.get("episode_title")?,
                    icon_url: r.get("icon_url")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Drop guide rows + metadata for stations that are no longer favorites.
    pub fn epg_forget(&self, station_ids: &[String]) -> Result<(), String> {
        if station_ids.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for id in station_ids {
            tx.execute("DELETE FROM iptv_epg_programs WHERE station_id = ?1", [id])
                .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM iptv_epg_meta WHERE station_id = ?1", [id])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Oldest refresh stamp across the stations (None if any has never run).
    pub fn epg_oldest_refresh(&self, station_ids: &[String]) -> Result<Option<i64>, String> {
        if station_ids.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut oldest: Option<i64> = None;
        for id in station_ids {
            let stamp: Option<i64> = conn
                .query_row(
                    "SELECT refreshed_at_ms FROM iptv_epg_meta WHERE station_id = ?1",
                    [id],
                    |r| r.get(0),
                )
                .ok();
            match stamp {
                None => return Ok(None),
                Some(ms) => oldest = Some(oldest.map_or(ms, |o| o.min(ms))),
            }
        }
        Ok(oldest)
    }

    /// Per-station guide provenance: `station_id → (source, stored rows)`.
    ///
    /// `source` is what the collector wrote (`schedulesdirect:<lineup>`, or
    /// `none` for a station no streaming lineup carries), so the viewer can
    /// say where a channel's guide came from — or why it has none.
    pub fn epg_sources(
        &self,
        station_ids: &[String],
    ) -> Result<HashMap<String, (String, i64)>, String> {
        if station_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut out: HashMap<String, (String, i64)> = HashMap::new();
        for id in station_ids {
            if let Ok(row) = conn.query_row(
                "SELECT COALESCE(source, ''), COALESCE(program_count, 0) \
                 FROM iptv_epg_meta WHERE station_id = ?1",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            ) {
                out.insert(id.clone(), row);
            }
        }
        Ok(out)
    }

    /// Per-station end of the stored guide (`MAX(end_ms)`).
    ///
    /// A row whose stored airings all fall BEFORE the rendered window has a
    /// guide, just none inside the window — which is what a capture that has
    /// not been re-downloaded looks like. Without the stamp the grid can only
    /// say "no guide data", the same words it uses for a channel no lineup
    /// carries.
    pub fn epg_last_end(&self, station_ids: &[String]) -> Result<HashMap<String, i64>, String> {
        if station_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let placeholders = (0..station_ids.len())
            .map(|i| format!("?{}", i + 1))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT station_id, MAX(end_ms) FROM iptv_epg_programs \
             WHERE station_id IN ({placeholders}) GROUP BY station_id"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params: Vec<Box<dyn rusqlite::ToSql>> = station_ids
            .iter()
            .map(|id| Box::new(id.clone()) as Box<dyn rusqlite::ToSql>)
            .collect();
        let rows = stmt
            .query_map(
                rusqlite::params_from_iter(params.iter().map(|p| p.as_ref())),
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<HashMap<_, _>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every guide channel the user picked by hand (`iptv_epg_map`).
    pub fn epg_maps(&self) -> Result<Vec<EpgStationMap>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT station_id, sd_station, lineup, label FROM iptv_epg_map \
                 ORDER BY created_at_ms ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(EpgStationMap {
                    station_id: r.get(0)?,
                    sd_station: r.get(1)?,
                    lineup: r.get(2)?,
                    label: r.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// Point a favorite at a hand-picked guide channel (replaces an earlier
    /// choice for the same station).
    pub fn epg_map_set(
        &self,
        station_id: &str,
        sd_station: &str,
        lineup: &str,
        label: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO iptv_epg_map (station_id, sd_station, lineup, label, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(station_id) DO UPDATE SET
               sd_station = excluded.sd_station,
               lineup = excluded.lineup,
               label = excluded.label,
               created_at_ms = excluded.created_at_ms",
            rusqlite::params![station_id, sd_station, lineup, label, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop a hand-picked guide channel, returning the station to the
    /// automatic bridge.
    pub fn epg_map_delete(&self, station_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM iptv_epg_map WHERE station_id = ?1", [station_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Replace a profile+kind's whole favorite set (full-set push semantics,
    /// matching the cloud-sync parity in the browser PWA).
    pub fn favorites_replace(
        &self,
        profile_id: i64,
        kind: &str,
        all: &[Favorite],
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM favorites WHERE profile_id = ?1 AND kind = ?2",
            rusqlite::params![profile_id, kind],
        )
        .map_err(|e| e.to_string())?;
        for f in all {
            tx.execute(
                "INSERT OR IGNORE INTO favorites (profile_id, kind, station_id, name, added_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![profile_id, kind, f.station_id, f.name, now_ms()],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Wikimedia lookup cache (per profile, TTL enforced here)
    // ------------------------------------------------------------------

    /// One cached Wikimedia payload, or None when absent/older than
    /// `max_age_ms`. Expired rows are deleted on read so a stale answer can
    /// never come back later with a fresh-looking row.
    pub fn wiki_cache_get(
        &self,
        profile_id: i64,
        key: &str,
        max_age_ms: i64,
    ) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT payload, fetched_at_ms FROM wiki_cache
                 WHERE profile_id = ?1 AND cache_key = ?2",
                rusqlite::params![profile_id, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((payload, fetched_at_ms)) = row else {
            return Ok(None);
        };
        if now_ms().saturating_sub(fetched_at_ms) > max_age_ms.max(0) {
            let _ = conn.execute(
                "DELETE FROM wiki_cache WHERE profile_id = ?1 AND cache_key = ?2",
                rusqlite::params![profile_id, key],
            );
            return Ok(None);
        }
        Ok(Some(payload))
    }

    /// Upsert one cached payload, then drop this profile's month-old rows.
    pub fn wiki_cache_put(&self, profile_id: i64, key: &str, payload: &str) -> Result<(), String> {
        let now = now_ms();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO wiki_cache (profile_id, cache_key, payload, fetched_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(profile_id, cache_key)
             DO UPDATE SET payload = excluded.payload, fetched_at_ms = excluded.fetched_at_ms",
            rusqlite::params![profile_id, key, payload, now],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM wiki_cache WHERE profile_id = ?1 AND fetched_at_ms < ?2",
            rusqlite::params![profile_id, now - WIKI_CACHE_PRUNE_MS],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Internet-radio subscriptions (local, full station records)
    // ------------------------------------------------------------------

    /// Subscribed stations in subscribe order, as the directory payloads the
    /// app saved (camelCase RadioStation objects).
    pub fn radio_subscriptions_list(
        &self,
        profile_id: i64,
    ) -> Result<Vec<serde_json::Value>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT payload FROM radio_subscriptions WHERE profile_id = ?1
                 ORDER BY subscribed_at_ms ASC, station_uuid ASC",
            )
            .map_err(|e| e.to_string())?;
        let payloads = stmt
            .query_map([profile_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        payloads
            .into_iter()
            .map(|payload| {
                serde_json::from_str(&payload)
                    .map_err(|e| format!("stored radio subscription is not JSON: {e}"))
            })
            .collect()
    }

    /// Save/refresh one subscription. Updating keeps the original position in
    /// the lineup (only the payload changes).
    pub fn radio_subscription_save(
        &self,
        profile_id: i64,
        station: &serde_json::Value,
    ) -> Result<(), String> {
        const MAX_PAYLOAD: usize = 64 * 1024;
        let station_uuid = station
            .get("stationUuid")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "radio subscription needs a stationUuid".to_string())?;
        let payload = serde_json::to_string(station).map_err(|e| e.to_string())?;
        if payload.len() > MAX_PAYLOAD {
            return Err(format!(
                "radio subscription payload too large ({} bytes)",
                payload.len()
            ));
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO radio_subscriptions
               (profile_id, station_uuid, payload, subscribed_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(profile_id, station_uuid) DO UPDATE SET payload = excluded.payload",
            rusqlite::params![profile_id, station_uuid, payload, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop one subscription (unsubscribe).
    pub fn radio_subscription_remove(
        &self,
        profile_id: i64,
        station_uuid: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM radio_subscriptions WHERE profile_id = ?1 AND station_uuid = ?2",
            rusqlite::params![profile_id, station_uuid],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // YouTube channels followed on this box (local, per profile)
    // ------------------------------------------------------------------

    /// The channels a profile follows, in the order they were added.
    pub fn youtube_subscriptions(
        &self,
        profile_id: i64,
    ) -> Result<Vec<crate::youtube_subs::YoutubeSubRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, title, thumbnail_url, added_ms, last_poll_ms, last_error
                 FROM youtube_subscriptions WHERE profile_id = ?1
                 ORDER BY added_ms ASC, channel_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(crate::youtube_subs::YoutubeSubRow {
                    channel_id: r.get(0)?,
                    title: r.get(1)?,
                    thumbnail_url: r.get(2)?,
                    added_ms: r.get(3)?,
                    last_poll_ms: r.get(4)?,
                    last_error: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Follow one channel. A second follow of the same channel keeps its place
    /// in the list (only the copied title/picture are refreshed), so the order a
    /// person added them in is not rewritten by a poll.
    pub fn youtube_subscription_save(
        &self,
        profile_id: i64,
        channel_id: &str,
        title: &str,
        thumbnail_url: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO youtube_subscriptions
               (profile_id, channel_id, title, thumbnail_url, added_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(profile_id, channel_id) DO UPDATE SET
               title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE title END,
               thumbnail_url = COALESCE(excluded.thumbnail_url, thumbnail_url)",
            rusqlite::params![profile_id, channel_id, title, thumbnail_url, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Unfollow. The stored uploads go with it — a channel nobody follows is not
    /// a record this box keeps.
    pub fn youtube_subscription_remove(
        &self,
        profile_id: i64,
        channel_id: &str,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let gone = conn
            .execute(
                "DELETE FROM youtube_subscriptions WHERE profile_id = ?1 AND channel_id = ?2",
                rusqlite::params![profile_id, channel_id],
            )
            .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM youtube_channel_videos WHERE profile_id = ?1 AND channel_id = ?2",
            rusqlite::params![profile_id, channel_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(gone > 0)
    }

    /// What the last poll of one channel did — and why it could not, when it
    /// could not. A feed that answers nothing is a sentence, not a silent list.
    pub fn youtube_subscription_polled(
        &self,
        profile_id: i64,
        channel_id: &str,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE youtube_subscriptions SET last_poll_ms = ?3, last_error = ?4
             WHERE profile_id = ?1 AND channel_id = ?2",
            rusqlite::params![profile_id, channel_id, now_ms(), error],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Twitch channels followed on this box (local, per profile)
    // ------------------------------------------------------------------

    /// The channels a profile follows, in the order they were added.
    pub fn twitch_follows(
        &self,
        profile_id: i64,
    ) -> Result<Vec<crate::twitch::TwitchFollowRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, login, display_name, thumbnail_url, added_ms
                 FROM twitch_follows WHERE profile_id = ?1
                 ORDER BY added_ms ASC, channel_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(crate::twitch::TwitchFollowRow {
                    channel_id: r.get(0)?,
                    login: r.get(1)?,
                    display_name: r.get(2)?,
                    thumbnail_url: r.get(3)?,
                    added_ms: r.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Follow one channel. A second follow refreshes the copied name and picture
    /// but keeps its place, so the order a person added them in is not rewritten.
    pub fn twitch_follow_save(
        &self,
        profile_id: i64,
        channel_id: &str,
        login: &str,
        display_name: &str,
        thumbnail_url: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO twitch_follows
               (profile_id, channel_id, login, display_name, thumbnail_url, added_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(profile_id, channel_id) DO UPDATE SET
               login = excluded.login,
               display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE display_name END,
               thumbnail_url = COALESCE(excluded.thumbnail_url, thumbnail_url)",
            rusqlite::params![profile_id, channel_id, login, display_name, thumbnail_url, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Unfollow. The row is the whole record — there are no stored videos to
    /// sweep, because Twitch's videos are read live.
    pub fn twitch_follow_remove(&self, profile_id: i64, channel_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let gone = conn
            .execute(
                "DELETE FROM twitch_follows WHERE profile_id = ?1 AND channel_id = ?2",
                rusqlite::params![profile_id, channel_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(gone > 0)
    }

    /// The uploads stored for one channel, newest first.
    pub fn youtube_channel_videos(
        &self,
        profile_id: i64,
        channel_id: &str,
        limit: u32,
    ) -> Result<Vec<crate::youtube_subs::YoutubeChannelVideo>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, video_id, title, published_ms, seen_ms
                 FROM youtube_channel_videos WHERE profile_id = ?1 AND channel_id = ?2
                 ORDER BY published_ms DESC, video_id DESC LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, channel_id, limit], |r| {
                let seen: Option<i64> = r.get(4)?;
                Ok(crate::youtube_subs::YoutubeChannelVideo {
                    channel_id: r.get(0)?,
                    video_id: r.get(1)?,
                    title: r.get(2)?,
                    published_ms: r.get(3)?,
                    seen: seen.is_some(),
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Which of these ids this box already holds for that channel.
    pub fn youtube_known_video_ids(
        &self,
        profile_id: i64,
        channel_id: &str,
    ) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT video_id FROM youtube_channel_videos
                 WHERE profile_id = ?1 AND channel_id = ?2",
            )
            .map_err(|e| e.to_string())?;
        let ids = stmt
            .query_map(rusqlite::params![profile_id, channel_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(ids)
    }

    /// Store uploads, then trim the channel to its newest `keep`. A row that is
    /// already stored keeps its `seen_ms` — a re-poll is not a person reading.
    pub fn youtube_videos_save(
        &self,
        profile_id: i64,
        channel_id: &str,
        videos: &[(String, String, i64)],
        keep: u32,
    ) -> Result<(), String> {
        if videos.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for (video_id, title, published_ms) in videos {
            tx.execute(
                "INSERT INTO youtube_channel_videos
                   (profile_id, channel_id, video_id, title, published_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(profile_id, video_id) DO UPDATE SET
                   title = excluded.title,
                   published_ms = excluded.published_ms",
                rusqlite::params![profile_id, channel_id, video_id, title, published_ms],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "DELETE FROM youtube_channel_videos
              WHERE profile_id = ?1 AND channel_id = ?2 AND video_id NOT IN (
                SELECT video_id FROM youtube_channel_videos
                 WHERE profile_id = ?1 AND channel_id = ?2
                 ORDER BY published_ms DESC, video_id DESC LIMIT ?3)",
            rusqlite::params![profile_id, channel_id, keep],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// A person opened this channel here: everything stored so far is READ, and
    /// the "N new" badge goes with it.
    pub fn youtube_videos_mark_seen(
        &self,
        profile_id: i64,
        channel_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE youtube_channel_videos SET seen_ms = ?3
              WHERE profile_id = ?1 AND channel_id = ?2 AND seen_ms IS NULL",
            rusqlite::params![profile_id, channel_id, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// `(channel_id, stored, unseen)` for every channel this profile holds
    /// uploads for — one query for the whole list.
    pub fn youtube_video_counts(
        &self,
        profile_id: i64,
    ) -> Result<Vec<(String, u32, u32)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, COUNT(*),
                        SUM(CASE WHEN seen_ms IS NULL THEN 1 ELSE 0 END)
                 FROM youtube_channel_videos WHERE profile_id = ?1 GROUP BY channel_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? as u32,
                    r.get::<_, i64>(2)? as u32,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// The newest stored upload per channel for this profile, one row each.
    pub fn youtube_latest_videos(
        &self,
        profile_id: i64,
    ) -> Result<Vec<crate::youtube_subs::YoutubeChannelVideo>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, video_id, title, published_ms, seen_ms
                 FROM youtube_channel_videos WHERE profile_id = ?1
                 ORDER BY published_ms DESC, video_id DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                let seen: Option<i64> = r.get(4)?;
                Ok(crate::youtube_subs::YoutubeChannelVideo {
                    channel_id: r.get(0)?,
                    video_id: r.get(1)?,
                    title: r.get(2)?,
                    published_ms: r.get(3)?,
                    seen: seen.is_some(),
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        // Newest first, so the first row of each channel is its latest.
        let mut out: Vec<crate::youtube_subs::YoutubeChannelVideo> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for row in rows {
            if seen.insert(row.channel_id.clone()) {
                out.push(row);
            }
        }
        Ok(out)
    }

    /// Every profile that follows at least one channel, with its name (the
    /// worker polls all of them; a notice names whose channel posted).
    pub fn youtube_subscribed_profiles(&self) -> Result<Vec<(i64, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.profile_id, COALESCE(p.name, '')
                   FROM youtube_subscriptions s
                   LEFT JOIN profiles p ON p.id = s.profile_id
                  GROUP BY s.profile_id ORDER BY s.profile_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    // ------------------------------------------------------------------
    // Car shopper: kept searches
    // ------------------------------------------------------------------

    /// Keep one search. A second keep of the same search is a second row on
    /// purpose — "Camry under 30k" in March and in April are two afternoons —
    /// and the oldest rows go past CAR_SAVED_KEEP in the same statement, so
    /// the list cannot grow without bound.
    pub fn car_saved_insert(
        &self,
        profile_id: i64,
        label: &str,
        query: &str,
        listings: &str,
    ) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO car_saved_searches (profile_id, label, query, listings, saved_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![profile_id, label, query, listings, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        let id = conn.last_insert_rowid();
        conn.execute(
            &format!(
                "DELETE FROM car_saved_searches
                  WHERE profile_id = ?1 AND id NOT IN (
                    SELECT id FROM car_saved_searches
                     WHERE profile_id = ?1
                     ORDER BY saved_ms DESC, id DESC
                     LIMIT {CAR_SAVED_KEEP})"
            ),
            rusqlite::params![profile_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    /// One grocery purchase. `source` separates what THIS app added from a
    /// line a person imported, because the two are different evidence.
    pub fn grocery_purchase_add(
        &self,
        profile_id: i64,
        row: &crate::grocery_history::GroceryPurchase,
    ) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO grocery_purchases
               (profile_id, upc, description, brand, size, price, regular, promo,
                location_id, store_name, quantity, source, at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            rusqlite::params![
                profile_id,
                row.upc,
                row.description,
                row.brand,
                row.size,
                row.price,
                row.regular,
                row.promo,
                row.location_id,
                row.store_name,
                row.quantity,
                row.source,
                row.at_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid())
    }

    /// Rename every row for one code. A receipt can print the product's name and
    /// its code on separate lines, and a row filed under the code's column
    /// header is the same product on every visit — so the fix belongs to the
    /// CODE, not to one row.
    pub fn grocery_purchase_set_description(
        &self,
        profile_id: i64,
        upc: &str,
        description: &str,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE grocery_purchases SET description = ?3 WHERE profile_id = ?1 AND upc = ?2",
            rusqlite::params![profile_id, upc, description],
        )
        .map_err(|e| e.to_string())
    }

    /// Give the rows that name NO store one.
    ///
    /// A receipt prints the shop's name and not Kroger's `locationId`, so an
    /// imported history has rows no shelf check can price. Only storeless rows
    /// are touched: a row that already names a store keeps it, because that is
    /// the shelf its price came from.
    pub fn grocery_purchase_set_store(
        &self,
        profile_id: i64,
        location_id: &str,
        store_name: Option<&str>,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE grocery_purchases
                SET location_id = ?2,
                    store_name = COALESCE(?3, store_name)
              WHERE profile_id = ?1 AND TRIM(location_id) = ''",
            rusqlite::params![profile_id, location_id, store_name],
        )
        .map_err(|e| e.to_string())
    }

    /// Remove every row for one code. Only a line that was never a purchase is
    /// dropped this way — the store's phone number parsed as a code — because a
    /// real purchase keeps its row whatever its name looks like.
    pub fn grocery_purchase_delete_upc(&self, profile_id: i64, upc: &str) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM grocery_purchases WHERE profile_id = ?1 AND upc = ?2",
            rusqlite::params![profile_id, upc],
        )
        .map_err(|e| e.to_string())
    }

    /// Newest first: the order a person reads a history in, and the order the
    /// rollup depends on for "the newest row owns the price".
    pub fn grocery_purchases(
        &self,
        profile_id: i64,
        limit: usize,
    ) -> Result<Vec<crate::grocery_history::GroceryPurchase>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, upc, description, brand, size, price, regular, promo,
                        location_id, store_name, quantity, source, at_ms
                   FROM grocery_purchases
                  WHERE profile_id = ?1
                  ORDER BY at_ms DESC, id DESC
                  LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, limit as i64], |r| {
                Ok(crate::grocery_history::GroceryPurchase {
                    id: r.get(0)?,
                    upc: r.get(1)?,
                    description: r.get(2)?,
                    brand: r.get(3)?,
                    size: r.get(4)?,
                    price: r.get(5)?,
                    regular: r.get(6)?,
                    promo: r.get(7)?,
                    location_id: r.get(8)?,
                    store_name: r.get(9)?,
                    quantity: r.get::<_, i64>(10)?.max(1) as u32,
                    source: r.get(11)?,
                    at_ms: r.get(12)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// How many rows the history holds, so a page can say "200 of 1,142".
    pub fn grocery_purchase_count(&self, profile_id: i64) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM grocery_purchases WHERE profile_id = ?1",
                rusqlite::params![profile_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count.max(0) as usize)
    }

    /// Newest first, which is the order the page draws them in.
    pub fn car_saved_rows(&self, profile_id: i64) -> Result<Vec<CarSavedRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, label, query, listings, saved_ms FROM car_saved_searches
                  WHERE profile_id = ?1
                  ORDER BY saved_ms DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(CarSavedRow {
                    id: r.get(0)?,
                    label: r.get(1)?,
                    query: r.get(2)?,
                    listings: r.get(3)?,
                    saved_ms: r.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Forget one. `false` = no row had that id.
    pub fn car_saved_delete(&self, id: i64) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let removed = conn
            .execute(
                "DELETE FROM car_saved_searches WHERE id = ?1",
                rusqlite::params![id],
            )
            .map_err(|e| e.to_string())?;
        Ok(removed > 0)
    }

    // ------------------------------------------------------------------
    // Car shopper: watches (a search that keeps looking)
    // ------------------------------------------------------------------

    /// Create a watch. Its listings start empty; the first pass fills them.
    pub fn car_watch_insert(
        &self,
        profile_id: i64,
        label: &str,
        query: &str,
        enabled: bool,
    ) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO car_watches (profile_id, label, query, enabled, created_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![profile_id, label, query, enabled as i64, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid())
    }

    /// Edit one in place. `false` = no row had that id.
    pub fn car_watch_update(
        &self,
        id: i64,
        label: &str,
        query: &str,
        enabled: bool,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let touched = conn
            .execute(
                "UPDATE car_watches SET label = ?2, query = ?3, enabled = ?4 WHERE id = ?1",
                rusqlite::params![id, label, query, enabled as i64],
            )
            .map_err(|e| e.to_string())?;
        Ok(touched > 0)
    }

    /// Forget a watch AND what it had seen (a listing nobody watches has no
    /// reader, and the pair is one decision).
    pub fn car_watch_delete(&self, id: i64) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM car_watch_listings WHERE watch_id = ?1",
            rusqlite::params![id],
        )
        .map_err(|e| e.to_string())?;
        let removed = conn
            .execute("DELETE FROM car_watches WHERE id = ?1", rusqlite::params![id])
            .map_err(|e| e.to_string())?;
        Ok(removed > 0)
    }

    /// Star or un-star one car for a profile, and answer what is stored.
    ///
    /// A favourite is a decision about the CAR: the listings row a pass rewrites
    /// is not the place for it, so this is its own table keyed by (profile,
    /// VIN). Starring twice is the same star, and un-starring a car nobody
    /// starred is an answer rather than an error.
    pub fn car_favorite_set(&self, profile_id: i64, vin: &str, on: bool) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if on {
            conn.execute(
                "INSERT INTO car_favorites (profile_id, vin, saved_ms) VALUES (?1, ?2, ?3)
                 ON CONFLICT(profile_id, vin) DO NOTHING",
                rusqlite::params![profile_id, vin, now_ms()],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "DELETE FROM car_favorites WHERE profile_id = ?1 AND vin = ?2",
                rusqlite::params![profile_id, vin],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(on)
    }

    /// Every VIN this profile has starred, so a table of ninety-eight cars is
    /// ONE read rather than ninety-eight.
    pub fn car_favorites(&self, profile_id: i64) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT vin FROM car_favorites WHERE profile_id = ?1 ORDER BY saved_ms ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every starred car this profile can DRAW, newest star first: the favourite
    /// joined to the freshest listing row that carries it. A VIN two watches
    /// both found is ONE row (the watch that saw it last), because a shortlist
    /// is cars and not sightings.
    ///
    /// A star kept from a search nobody watched has no listing row, so it is
    /// absent here rather than half-drawn: the star still stands, and it
    /// appears the moment a watch finds that car again.
    pub fn car_favorite_listings(
        &self,
        profile_id: i64,
    ) -> Result<Vec<FavoriteListing>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT f.saved_ms, l.watch_id, w.label, l.vin, l.title, l.price, l.miles,
                        l.year, l.payload, l.first_seen_ms, l.last_seen_ms,
                        l.price_changed_ms, l.notified_ms, l.gone_ms
                   FROM car_favorites f
                   JOIN car_watch_listings l ON l.vin = f.vin
                   JOIN car_watches w ON w.id = l.watch_id AND w.profile_id = f.profile_id                   WHERE f.profile_id = ?1
                     -- A star whose listing has LEFT the market is not drawn:
                     -- the shortlist is cars to look at, and a car nobody can
                     -- buy is not one. The star itself stands, so a relisting
                     -- arrives starred.
                     AND l.gone_ms IS NULL
                   ORDER BY f.saved_ms DESC, l.last_seen_ms DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(FavoriteListing {
                    saved_ms: r.get(0)?,
                    watch_id: r.get(1)?,
                    watch_label: r.get(2)?,
                    row: CarWatchListingRow {
                        vin: r.get(3)?,
                        title: r.get(4)?,
                        price: r.get(5)?,
                        miles: r.get(6)?,
                        year: r.get(7)?,
                        payload: r.get(8)?,
                        first_seen_ms: r.get(9)?,
                        last_seen_ms: r.get(10)?,
                        price_changed_ms: r.get(11)?,
                        notified_ms: r.get(12)?,
                        gone_ms: r.get(13)?,
                    },
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for row in rows {
            if !seen.insert(row.row.vin.clone()) {
                continue;
            }
            out.push(row);
        }
        Ok(out)
    }

    /// Newest first, which is the order the page draws them in.
    pub fn car_watch_rows(&self, profile_id: i64) -> Result<Vec<CarWatchRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, profile_id, label, query, enabled, last_run_ms, last_error, created_ms
                   FROM car_watches WHERE profile_id = ?1
                  ORDER BY created_ms DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(CarWatchRow {
                    id: r.get(0)?,
                    profile_id: r.get(1)?,
                    label: r.get(2)?,
                    query: r.get(3)?,
                    enabled: r.get::<_, i64>(4)? != 0,
                    last_run_ms: r.get(5)?,
                    last_error: r.get(6)?,
                    created_ms: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// One watch by id — the pass and a press both start here.
    pub fn car_watch_row(&self, id: i64) -> Result<Option<CarWatchRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match conn.query_row(
            "SELECT id, profile_id, label, query, enabled, last_run_ms, last_error, created_ms
               FROM car_watches WHERE id = ?1",
            [id],
            |r| {
                Ok(CarWatchRow {
                    id: r.get(0)?,
                    profile_id: r.get(1)?,
                    label: r.get(2)?,
                    query: r.get(3)?,
                    enabled: r.get::<_, i64>(4)? != 0,
                    last_run_ms: r.get(5)?,
                    last_error: r.get(6)?,
                    created_ms: r.get(7)?,
                })
            },
        ) {
            Ok(row) => Ok(Some(row)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Every watch on the machine, for the worker (watches are per profile, but
    /// the box's API allowance and its clock are not).
    pub fn car_watch_all(&self) -> Result<Vec<CarWatchRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, profile_id, label, query, enabled, last_run_ms, last_error, created_ms
                   FROM car_watches ORDER BY id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(CarWatchRow {
                    id: r.get(0)?,
                    profile_id: r.get(1)?,
                    label: r.get(2)?,
                    query: r.get(3)?,
                    enabled: r.get::<_, i64>(4)? != 0,
                    last_run_ms: r.get(5)?,
                    last_error: r.get(6)?,
                    created_ms: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Record a pass: when it happened and what it answered (a failure is kept
    /// on the row so the page can say why the list stopped moving).
    pub fn car_watch_note_run(
        &self,
        id: i64,
        at_ms: i64,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE car_watches SET last_run_ms = ?2, last_error = ?3 WHERE id = ?1",
            rusqlite::params![id, at_ms, error],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// One listing a pass just saw: insert it (true = NEW, so it can be
    /// announced) or update what was already known. A price that MOVED is
    /// stamped, because "the same car, cheaper" is the other thing a watcher is
    /// for, and it is not a new listing.
    pub fn car_watch_touch_listing(
        &self,
        watch_id: i64,
        vin: &str,
        title: &str,
        price: Option<i64>,
        miles: Option<i64>,
        year: Option<i64>,
        payload: &str,
        at_ms: i64,
        found_page: i64,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing: Option<Option<i64>> = match conn.query_row(
            "SELECT price FROM car_watch_listings WHERE watch_id = ?1 AND vin = ?2",
            rusqlite::params![watch_id, vin],
            |r| r.get::<_, Option<i64>>(0),
        ) {
            Ok(price) => Some(price),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(e.to_string()),
        };
        match existing {
            None => {
                conn.execute(
                    "INSERT INTO car_watch_listings
                       (watch_id, vin, title, price, miles, year, payload,
                        first_seen_ms, last_seen_ms, found_page)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)",
                    rusqlite::params![
                        watch_id,
                        vin,
                        title,
                        price,
                        miles,
                        year,
                        payload,
                        at_ms,
                        found_page
                    ],
                )
                .map_err(|e| e.to_string())?;
                Ok(true)
            }
            Some(before) => {
                let moved = before != price;
                conn.execute(
                    "UPDATE car_watch_listings
                        SET title = ?3, price = ?4, miles = ?5, year = ?6, payload = ?7,
                            last_seen_ms = ?8, gone_ms = NULL, found_page = ?10,
                            price_changed_ms = CASE WHEN ?9 THEN ?8 ELSE price_changed_ms END
                      WHERE watch_id = ?1 AND vin = ?2",
                    rusqlite::params![
                        watch_id, vin, title, price, miles, year, payload, at_ms, moved, found_page
                    ],
                )
                .map_err(|e| e.to_string())?;
                Ok(false)
            }
        }
    }

    /// A listing the pass did not see is GONE, not forgotten: the row stays and
    /// the page can say what left. Only rows that were seen before this pass
    /// are marked, so a fresh insert is never swept by its own run — and only
    /// rows this pass could REACH are marked, because a page is 20 listings and
    /// a shallow pass cannot say a car found on page 3 has left the market.
    pub fn car_watch_mark_gone(
        &self,
        watch_id: i64,
        seen_at_ms: i64,
        read_pages: u32,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let marked = conn
            .execute(
                "UPDATE car_watch_listings SET gone_ms = ?2
                  WHERE watch_id = ?1 AND gone_ms IS NULL AND last_seen_ms < ?2
                    AND found_page <= ?3",
                rusqlite::params![watch_id, seen_at_ms, read_pages as i64],
            )
            .map_err(|e| e.to_string())?;
        Ok(marked)
    }

    /// Drop stored listings a criterion no longer accepts. A pruned row is not
    /// "gone" — it is a car the watch should never have kept — so the row is
    /// removed rather than stamped, and the caller says how many.
    pub fn car_watch_delete_listings(
        &self,
        watch_id: i64,
        vins: &[String],
    ) -> Result<usize, String> {
        if vins.is_empty() {
            return Ok(0);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut removed = 0usize;
        for vin in vins {
            removed += conn
                .execute(
                    "DELETE FROM car_watch_listings WHERE watch_id = ?1 AND vin = ?2",
                    rusqlite::params![watch_id, vin],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(removed)
    }

    /// What a watch has seen, newest first. A gone listing is kept unless the
    /// caller asks for the live list only.
    pub fn car_watch_listings(
        &self,
        watch_id: i64,
        include_gone: bool,
        limit: i64,
    ) -> Result<Vec<CarWatchListingRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = if include_gone {
            "SELECT vin, title, price, miles, year, payload, first_seen_ms, last_seen_ms,
                    price_changed_ms, notified_ms, gone_ms
               FROM car_watch_listings WHERE watch_id = ?1
              ORDER BY first_seen_ms DESC, price ASC LIMIT ?2"
        } else {
            "SELECT vin, title, price, miles, year, payload, first_seen_ms, last_seen_ms,
                    price_changed_ms, notified_ms, gone_ms
               FROM car_watch_listings WHERE watch_id = ?1 AND gone_ms IS NULL
              ORDER BY first_seen_ms DESC, price ASC LIMIT ?2"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![watch_id, limit.max(1)], |r| {
                Ok(CarWatchListingRow {
                    vin: r.get(0)?,
                    title: r.get(1)?,
                    price: r.get(2)?,
                    miles: r.get(3)?,
                    year: r.get(4)?,
                    payload: r.get(5)?,
                    first_seen_ms: r.get(6)?,
                    last_seen_ms: r.get(7)?,
                    price_changed_ms: r.get(8)?,
                    notified_ms: r.get(9)?,
                    gone_ms: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every listing EVERY watch holds, newest first.
    ///
    /// The free spec drain and the model that writes a car's profile both walk
    /// the whole library rather than one watch, so neither pays a query per
    /// watch on a box with several saved searches.
    pub fn car_watch_listings_all(&self, limit: i64) -> Result<Vec<CarWatchListingRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT vin, title, price, miles, year, payload, first_seen_ms, last_seen_ms,
                        price_changed_ms, notified_ms, gone_ms
                   FROM car_watch_listings
                  ORDER BY first_seen_ms DESC, price ASC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![limit.max(1)], |r| {
                Ok(CarWatchListingRow {
                    vin: r.get(0)?,
                    title: r.get(1)?,
                    price: r.get(2)?,
                    miles: r.get(3)?,
                    year: r.get(4)?,
                    payload: r.get(5)?,
                    first_seen_ms: r.get(6)?,
                    last_seen_ms: r.get(7)?,
                    price_changed_ms: r.get(8)?,
                    notified_ms: r.get(9)?,
                    gone_ms: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// The one stored listing with this VIN — what a press on a car reads when
    /// the page knows the car and not which watch found it.
    pub fn car_watch_listing_by_vin(
        &self,
        vin: &str,
    ) -> Result<Option<CarWatchListingRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT vin, title, price, miles, year, payload, first_seen_ms, last_seen_ms,
                        price_changed_ms, notified_ms, gone_ms
                   FROM car_watch_listings WHERE vin = ?1
                  ORDER BY last_seen_ms DESC LIMIT 1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(rusqlite::params![vin], |r| {
                Ok(CarWatchListingRow {
                    vin: r.get(0)?,
                    title: r.get(1)?,
                    price: r.get(2)?,
                    miles: r.get(3)?,
                    year: r.get(4)?,
                    payload: r.get(5)?,
                    first_seen_ms: r.get(6)?,
                    last_seen_ms: r.get(7)?,
                    price_changed_ms: r.get(8)?,
                    notified_ms: r.get(9)?,
                    gone_ms: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.next().transpose().map_err(|e| e.to_string())
    }

    /// How many listings a watch has never announced (`None` = every watch).
    pub fn car_watch_new_count(&self, watch_id: Option<i64>) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = match watch_id {
            Some(_) => "SELECT COUNT(*) FROM car_watch_listings
                         WHERE watch_id = ?1 AND notified_ms IS NULL AND gone_ms IS NULL",
            None => "SELECT COUNT(*) FROM car_watch_listings
                      WHERE notified_ms IS NULL AND gone_ms IS NULL",
        };
        let count: i64 = match watch_id {
            Some(id) => conn.query_row(sql, [id], |r| r.get(0)),
            None => conn.query_row(sql, [], |r| r.get(0)),
        }
        .map_err(|e| e.to_string())?;
        Ok(count)
    }

    /// Mark a watch's new listings as announced, so a bell rings once per car.
    pub fn car_watch_ack(&self, watch_id: Option<i64>, at_ms: i64) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let done = match watch_id {
            Some(id) => conn.execute(
                "UPDATE car_watch_listings SET notified_ms = ?2
                  WHERE watch_id = ?1 AND notified_ms IS NULL",
                rusqlite::params![id, at_ms],
            ),
            None => conn.execute(
                "UPDATE car_watch_listings SET notified_ms = ?1 WHERE notified_ms IS NULL",
                rusqlite::params![at_ms],
            ),
        }
        .map_err(|e| e.to_string())?;
        Ok(done)
    }

    // ------------------------------------------------------------------
    // Podcast subscriptions
    // ------------------------------------------------------------------

    pub fn podcasts_list(&self, profile_id: i64) -> Result<Vec<PodcastSubscription>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM podcast_subscriptions WHERE profile_id = ?1 ORDER BY title COLLATE NOCASE ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(PodcastSubscription {
                    feed_url: r.get("feed_url")?,
                    podcast_id: r.get("podcast_id")?,
                    title: r.get("title")?,
                    author: r.get("author")?,
                    image: r.get("image")?,
                    description: r.get("description")?,
                    subscribed_at: r.get("subscribed_at")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn podcast_sub(&self, profile_id: i64, p: &PodcastSubscription) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO podcast_subscriptions
               (profile_id, feed_url, podcast_id, title, author, image, description, subscribed_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(profile_id, feed_url) DO UPDATE SET
               title = excluded.title, author = excluded.author,
               image = excluded.image, description = excluded.description",
            rusqlite::params![
                profile_id,
                p.feed_url,
                p.podcast_id,
                p.title,
                p.author,
                p.image,
                p.description,
                p.subscribed_at
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn podcast_unsub(&self, profile_id: i64, feed_url: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM podcast_subscriptions WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Feed (RSS) subscriptions
    // ------------------------------------------------------------------

    pub fn feeds_list(&self, profile_id: i64) -> Result<Vec<FeedSubscription>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM feed_subscriptions WHERE profile_id = ?1 ORDER BY title COLLATE NOCASE ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(FeedSubscription {
                    feed_url: r.get("feed_url")?,
                    title: r.get("title")?,
                    site_url: r.get("site_url")?,
                    logo_url: r.get("logo_url")?,
                    description: r.get("description")?,
                    subscribed_at: r.get("subscribed_at")?,
                    last_fetched_at: r.get("last_fetched_at")?,
                    latest_item_date: r.get("latest_item_date")?,
                    last_read_at: r.get("last_read_at")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn feed_sub(&self, profile_id: i64, f: &FeedSubscription) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO feed_subscriptions
               (profile_id, feed_url, title, site_url, logo_url, description, subscribed_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(profile_id, feed_url) DO UPDATE SET
               title = excluded.title, site_url = excluded.site_url,
               logo_url = excluded.logo_url, description = excluded.description",
            rusqlite::params![
                profile_id,
                f.feed_url,
                f.title,
                f.site_url,
                f.logo_url,
                f.description,
                f.subscribed_at
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn feed_unsub(&self, profile_id: i64, feed_url: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM feed_subscriptions WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn feed_mark_read(
        &self,
        profile_id: i64,
        feed_url: &str,
        read_at: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE feed_subscriptions SET last_read_at = ?3 WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url, read_at],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn feed_record_latest(
        &self,
        profile_id: i64,
        feed_url: &str,
        latest_item_date: Option<&str>,
        fetched_at: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE feed_subscriptions
             SET last_fetched_at = ?3,
                 latest_item_date = COALESCE(?4, latest_item_date)
             WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url, fetched_at, latest_item_date],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // Podcast episode capture (download → transcript → AI summary)
    // ------------------------------------------------------------------

    /// Insert/refresh episode metadata. Pipeline state (download/transcript/
    /// summary) is PRESERVED on conflict: a re-discovery must not re-download
    /// or re-transcribe a finished episode.
    pub fn podcast_episodes_upsert(
        &self,
        profile_id: i64,
        rows: &[PodcastEpisode],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut written = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO podcast_episodes
                       (profile_id, episode_id, feed_url, podcast_title, title, link,
                        audio_url, published, published_ms, duration_seconds, wanted, requested,
                        updated_ms)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
                     ON CONFLICT(profile_id, episode_id) DO UPDATE SET
                       podcast_title = excluded.podcast_title,
                       title = excluded.title,
                       link = COALESCE(excluded.link, podcast_episodes.link),
                       audio_url = COALESCE(excluded.audio_url, podcast_episodes.audio_url),
                       published = COALESCE(excluded.published, podcast_episodes.published),
                       published_ms = podcast_episodes.published_ms,
                       duration_seconds = COALESCE(excluded.duration_seconds, podcast_episodes.duration_seconds),
                       wanted = MAX(podcast_episodes.wanted, excluded.wanted),
                       requested = MAX(podcast_episodes.requested, excluded.requested),
                       updated_ms = excluded.updated_ms",
                )
                .map_err(|e| e.to_string())?;
            for row in rows {
                stmt.execute(rusqlite::params![
                    profile_id,
                    row.episode_id,
                    row.feed_url,
                    row.podcast_title,
                    row.title,
                    row.link,
                    row.audio_url,
                    row.published,
                    row.published_ms,
                    row.duration_seconds,
                    row.wanted as i64,
                    row.requested as i64,
                    row.updated_ms,
                ])
                .map_err(|e| e.to_string())?;
                written += 1;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(written)
    }

    /// Every captured episode of a profile, newest first.
    pub fn podcast_episodes_list(&self, profile_id: i64) -> Result<Vec<PodcastEpisode>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM podcast_episodes WHERE profile_id = ?1
                 ORDER BY published_ms DESC, title COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], podcast_episode_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Flag one show's episodes: the newest set is `wanted`, the rest are not
    /// (their files/summaries stay until the retention sweep).
    pub fn podcast_episodes_mark_wanted(
        &self,
        profile_id: i64,
        feed_url: &str,
        wanted_ids: &[String],
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE podcast_episodes SET wanted = 0
             WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url],
        )
        .map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "UPDATE podcast_episodes SET wanted = 1
                 WHERE profile_id = ?1 AND feed_url = ?2 AND episode_id = ?3",
            )
            .map_err(|e| e.to_string())?;
        for id in wanted_ids {
            stmt.execute(rusqlite::params![profile_id, feed_url, id])
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Download-phase state update.
    pub fn podcast_episode_download(
        &self,
        profile_id: i64,
        episode_id: &str,
        state: &str,
        file_path: Option<&str>,
        bytes: Option<i64>,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE podcast_episodes SET
               download_state = ?3,
               file_path = COALESCE(?4, file_path),
               bytes = COALESCE(?5, bytes),
               download_error = ?6,
               updated_ms = ?7
             WHERE profile_id = ?1 AND episode_id = ?2",
            rusqlite::params![
                profile_id,
                episode_id,
                state,
                file_path,
                bytes,
                error,
                now_ms(),
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Transcript-phase state update.
    pub fn podcast_episode_transcript(
        &self,
        profile_id: i64,
        episode_id: &str,
        state: &str,
        chars: Option<i64>,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE podcast_episodes SET
               transcript_state = ?3,
               transcript_chars = COALESCE(?4, transcript_chars),
               transcript_error = ?5,
               updated_ms = ?6
             WHERE profile_id = ?1 AND episode_id = ?2",
            rusqlite::params![profile_id, episode_id, state, chars, error, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Store an episode's AI summary (or clear it with an empty summary).
    pub fn podcast_episode_summary(
        &self,
        profile_id: i64,
        episode_id: &str,
        summary: &str,
        model: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE podcast_episodes SET
               summary = ?3, summary_model = ?4, summarized_ms = ?5, updated_ms = ?5
             WHERE profile_id = ?1 AND episode_id = ?2",
            rusqlite::params![profile_id, episode_id, summary, model, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Record an episode's timeline topics (`None` = the attempt found
    /// nothing usable). Either way `chapters_ms` moves, so a model failure is
    /// retried on the normal 6 h backoff instead of every scheduler tick.
    pub fn podcast_episode_chapters(
        &self,
        profile_id: i64,
        episode_id: &str,
        chapters: Option<&[PodcastChapter]>,
    ) -> Result<(), String> {
        let json = match chapters {
            Some(list) => Some(serde_json::to_string(list).map_err(|e| e.to_string())?),
            None => None,
        };
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE podcast_episodes SET
               chapters = ?3, chapters_ms = ?4, updated_ms = ?4
             WHERE profile_id = ?1 AND episode_id = ?2",
            rusqlite::params![profile_id, episode_id, json, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Delete episodes that fell out of the wanted set and are past retention;
    /// returns the local files to unlink.
    ///
    /// An episode the user explicitly ASKED about (`requested`) is never
    /// pruned: its row is the only record of the download, the transcript and
    /// the summary, and asking for a video episode is the only way one ever
    /// gets captured. Pruning it deleted the audio and made the next request
    /// download the whole episode again — the "same video podcast downloads
    /// for every analysis" loop.
    /// Sweep every show down to its newest `keep` episodes: the rows (and the
    /// file paths, for the caller to delete) past that window.
    ///
    /// Retention is a COUNT per show, not an age: a show that stopped
    /// publishing keeps its newest few, and a busy one stops growing. An
    /// episode the user ASKED for is never counted nor swept — it is the only
    /// way a video podcast is captured, and deleting it made every later
    /// analysis fetch the same episode again.
    ///
    /// `entity_mentions` /`source_analysis` are different tables: what a swept
    /// episode added to the knowledge index stays readable.
    pub fn podcast_episodes_trim(&self, profile_id: i64, keep: i64) -> Result<Vec<String>, String> {
        self.podcast_episodes_trim_scope(profile_id, keep, None)
    }

    /// ONE show's window — the subscribed card's own button, so a person can
    /// apply the count without waiting for the pipeline's next pass. Same rule,
    /// same guarantees: a requested episode is never counted nor swept, and the
    /// knowledge index keeps what a swept capture added.
    pub fn podcast_episodes_trim_feed(
        &self,
        profile_id: i64,
        feed_url: &str,
        keep: i64,
    ) -> Result<Vec<String>, String> {
        self.podcast_episodes_trim_scope(profile_id, keep, Some(feed_url))
    }

    fn podcast_episodes_trim_scope(
        &self,
        profile_id: i64,
        keep: i64,
        feed_url: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let keep = keep.max(1);
        // A row falls outside the window when at least `keep` automatic
        // captures of its show are newer. Ties break on episode_id so the
        // order is total (two episodes published in the same second cannot
        // both survive or both go on alternate runs).
        const NEWER: &str = "SELECT COUNT(*) FROM podcast_episodes n
             WHERE n.profile_id = p.profile_id AND n.feed_url = p.feed_url
               AND n.requested = 0
               AND (n.published_ms > p.published_ms
                    OR (n.published_ms = p.published_ms AND n.episode_id > p.episode_id))";
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        // The prepared statement borrows the transaction, so it must be gone
        // before the DELETE below.
        let files: Vec<String> = {
            let mut stmt = tx
                .prepare(&format!(
                    "SELECT p.file_path FROM podcast_episodes p
                     WHERE p.profile_id = ?1 AND p.requested = 0
                       AND p.file_path IS NOT NULL
                       AND (?3 IS NULL OR p.feed_url = ?3)
                       AND ({NEWER}) >= ?2"
                ))
                .map_err(|e| e.to_string())?;
            let rows = stmt                    .query_map(rusqlite::params![profile_id, keep, feed_url], |r| {
                        r.get::<_, String>(0)
                    })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        };
        // SQLite refuses an alias on the DELETE target (only the SELECT above
        // has one), so the same predicate names the table instead.
        const NEWER_ON_TARGET: &str = "SELECT COUNT(*) FROM podcast_episodes n
             WHERE n.profile_id = podcast_episodes.profile_id
               AND n.feed_url = podcast_episodes.feed_url
               AND n.requested = 0
               AND (n.published_ms > podcast_episodes.published_ms
                    OR (n.published_ms = podcast_episodes.published_ms
                        AND n.episode_id > podcast_episodes.episode_id))";
        tx.execute(
            &format!(
                "DELETE FROM podcast_episodes
                 WHERE profile_id = ?1 AND requested = 0
                   AND (?3 IS NULL OR feed_url = ?3)
                   AND ({NEWER_ON_TARGET}) >= ?2"
            ),
            rusqlite::params![profile_id, keep, feed_url],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(files)
    }

    /// Every captured episode of one show (unsubscribe cleanup + retention).
    pub fn podcast_episodes_forget_feed(
        &self,
        profile_id: i64,
        feed_url: &str,
    ) -> Result<Vec<String>, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let files: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT file_path FROM podcast_episodes
                     WHERE profile_id = ?1 AND feed_url = ?2 AND file_path IS NOT NULL",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params![profile_id, feed_url], |r| {
                    r.get::<_, String>(0)
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            rows
        };
        tx.execute(
            "DELETE FROM podcast_episodes WHERE profile_id = ?1 AND feed_url = ?2",
            rusqlite::params![profile_id, feed_url],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(files)
    }

    // ------------------------------------------------------------------
    // Stored feed articles + AI category briefings
    // ------------------------------------------------------------------

    /// Insert or refresh stored articles. Returns the number of rows written.
    pub fn feed_articles_upsert(
        &self,
        profile_id: i64,
        rows: &[FeedArticle],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut written = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO feed_articles
                       (profile_id, article_id, feed_url, provider, category, title,
                        link, published, published_ms, excerpt, content_html, fetched_ms,
                        image_url, author, tags)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
                     ON CONFLICT(profile_id, article_id) DO UPDATE SET
                       provider = excluded.provider,
                       category = excluded.category,
                       title = excluded.title,
                       link = COALESCE(excluded.link, feed_articles.link),
                       published = COALESCE(excluded.published, feed_articles.published),
                       -- Never let an undated re-fetch (published_ms = now)
                       -- make an article look newer than it really is.
                       published_ms = MAX(feed_articles.published_ms, excluded.published_ms),
                       excerpt = COALESCE(excluded.excerpt, feed_articles.excerpt),
                       content_html = COALESCE(excluded.content_html, feed_articles.content_html),
                       fetched_ms = excluded.fetched_ms,
                       image_url = COALESCE(excluded.image_url, feed_articles.image_url),
                       author = COALESCE(excluded.author, feed_articles.author),
                       tags = CASE WHEN excluded.tags = '' THEN feed_articles.tags
                                   ELSE excluded.tags END",
                )
                .map_err(|e| e.to_string())?;
            for row in rows {
                stmt.execute(rusqlite::params![
                    profile_id,
                    row.article_id,
                    row.feed_url,
                    row.provider,
                    row.category,
                    row.title,
                    row.link,
                    row.published,
                    row.published_ms,
                    row.excerpt,
                    row.content_html,
                    row.fetched_ms,
                    row.image_url,
                    row.author,
                    row.tags,
                ])
                .map_err(|e| e.to_string())?;
                written += 1;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(written)
    }

    /// Newest stored articles in one category, newest first.
    pub fn feed_articles_for_category(
        &self,
        profile_id: i64,
        category: &str,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles
                 WHERE profile_id = ?1 AND category = ?2 AND published_ms >= ?3
                 ORDER BY published_ms DESC, title COLLATE NOCASE ASC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, category, since_ms, limit],
                article_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Newest stored articles of ONE subscribed feed, newest first.
    ///
    /// The feed summary is written from these: one publication's own stories,
    /// never a topic shared with other outlets.
    pub fn feed_articles_for_feed(
        &self,
        profile_id: i64,
        feed_url: &str,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles
                 WHERE profile_id = ?1 AND feed_url = ?2 AND published_ms >= ?3
                 ORDER BY published_ms DESC, title COLLATE NOCASE ASC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, feed_url, since_ms, limit],
                article_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// One stored article by its local id — the quote backfill needs the text
    /// the analysis read.
    pub fn feed_article_get(
        &self,
        profile_id: i64,
        article_id: &str,
    ) -> Result<Option<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT * FROM feed_articles WHERE profile_id = ?1 AND article_id = ?2",
            rusqlite::params![profile_id, article_id],
            article_row,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// Newest stored articles of one topic, newest first (card headlines).
    pub fn feed_articles_for_topic(
        &self,
        profile_id: i64,
        topic: &str,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles
                 WHERE profile_id = ?1 AND topic = ?2 AND published_ms >= ?3
                 ORDER BY published_ms DESC, title COLLATE NOCASE ASC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, topic, since_ms, limit],
                article_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Articles the classifier has not filed yet (topic still empty).
    pub fn feed_articles_untopiced(
        &self,
        profile_id: i64,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles
                 WHERE profile_id = ?1 AND topic = '' AND published_ms >= ?2
                 ORDER BY published_ms DESC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, since_ms, limit], article_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// File articles under a topic, optionally with a translated headline.
    pub fn feed_article_topics_set(
        &self,
        profile_id: i64,
        topics: &[(String, String, Option<String>)],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut written = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "UPDATE feed_articles SET topic = ?3, title_local = ?4
                     WHERE profile_id = ?1 AND article_id = ?2",
                )
                .map_err(|e| e.to_string())?;
            for (article_id, topic, title_local) in topics {
                written += stmt
                    .execute(rusqlite::params![
                        profile_id,
                        article_id,
                        topic,
                        title_local
                    ])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(written)
    }

    /// Topics that have articles in the window, busiest first.
    pub fn feed_article_topics(
        &self,
        profile_id: i64,
        since_ms: i64,
    ) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT topic, COUNT(*) AS n FROM feed_articles
                 WHERE profile_id = ?1 AND published_ms >= ?2 AND topic <> ''
                 GROUP BY topic
                 ORDER BY n DESC, topic COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, since_ms], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Transcribed episodes the classifier has not filed yet.
    pub fn podcast_episodes_untopiced(
        &self,
        profile_id: i64,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<PodcastEpisode>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM podcast_episodes
                 WHERE profile_id = ?1 AND topic = '' AND published_ms >= ?2
                 ORDER BY published_ms DESC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, since_ms, limit],
                podcast_episode_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// File episodes under a topic.
    pub fn podcast_episode_topics_set(
        &self,
        profile_id: i64,
        topics: &[(String, String)],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut written = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "UPDATE podcast_episodes SET topic = ?3
                     WHERE profile_id = ?1 AND episode_id = ?2",
                )
                .map_err(|e| e.to_string())?;
            for (episode_id, topic) in topics {
                written += stmt
                    .execute(rusqlite::params![profile_id, episode_id, topic])
                    .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(written)
    }

    /// Every stored article newer than `since_ms`, newest first.
    pub fn feed_articles_since(
        &self,
        profile_id: i64,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles
                 WHERE profile_id = ?1 AND published_ms >= ?2
                 ORDER BY published_ms DESC, title COLLATE NOCASE ASC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, since_ms, limit], article_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Categories that have articles in the window, busiest first.
    pub fn feed_article_categories(
        &self,
        profile_id: i64,
        since_ms: i64,
    ) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT category, COUNT(*) AS n FROM feed_articles
                 WHERE profile_id = ?1 AND published_ms >= ?2
                 GROUP BY category
                 ORDER BY n DESC, category COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, since_ms], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Number of stored articles in the window.
    pub fn feed_articles_count(&self, profile_id: i64, since_ms: i64) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT COUNT(*) FROM feed_articles WHERE profile_id = ?1 AND published_ms >= ?2",
            rusqlite::params![profile_id, since_ms],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())
    }

    /// Drop stored articles older than `older_than_ms` (retention).
    pub fn feed_articles_prune(
        &self,
        profile_id: i64,
        older_than_ms: i64,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM feed_articles WHERE profile_id = ?1 AND published_ms < ?2",
            rusqlite::params![profile_id, older_than_ms],
        )
        .map_err(|e| e.to_string())
    }

    /// Written briefings, newest first.
    pub fn feed_digests_list(&self, profile_id: i64) -> Result<Vec<FeedDigest>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT category, summary, providers, article_count, episode_count, model, window_hours, generated_ms, sources
                 FROM feed_digests WHERE profile_id = ?1
                 ORDER BY generated_ms DESC, category COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                let providers: String = r.get("providers")?;
                let sources: String = r.get("sources")?;
                Ok(FeedDigest {
                    category: r.get("category")?,
                    summary: r.get("summary")?,
                    providers: serde_json::from_str(&providers).unwrap_or_default(),
                    article_count: r.get("article_count")?,
                    episode_count: r.get("episode_count")?,
                    model: r.get("model")?,
                    window_hours: r.get("window_hours")?,
                    generated_ms: r.get("generated_ms")?,
                    sources: serde_json::from_str(&sources).unwrap_or_default(),
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Insert/replace one category briefing.
    pub fn feed_digest_put(&self, profile_id: i64, digest: &FeedDigest) -> Result<(), String> {
        let providers = serde_json::to_string(&digest.providers).map_err(|e| e.to_string())?;
        let sources = serde_json::to_string(&digest.sources).map_err(|e| e.to_string())?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO feed_digests
               (profile_id, category, summary, providers, article_count, episode_count, model, window_hours, generated_ms, sources)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
             ON CONFLICT(profile_id, category) DO UPDATE SET
               summary = excluded.summary,
               providers = excluded.providers,
               article_count = excluded.article_count,
               episode_count = excluded.episode_count,
               model = excluded.model,
               window_hours = excluded.window_hours,
               generated_ms = excluded.generated_ms,
               sources = excluded.sources",
            rusqlite::params![
                profile_id,
                digest.category,
                digest.summary,
                providers,
                digest.article_count,
                digest.episode_count,
                digest.model,
                digest.window_hours,
                digest.generated_ms,
                sources,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop briefings for categories no longer present (every feed in them was
    /// unsubscribed) so the home page never shows a stale topic.
    pub fn feed_digests_prune_missing(
        &self,
        profile_id: i64,
        keep: &[String],
    ) -> Result<usize, String> {
        let existing = self.feed_digests_list(profile_id)?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut removed = 0usize;
        for digest in existing {
            if !keep.iter().any(|c| c == &digest.category) {
                conn.execute(
                    "DELETE FROM feed_digests WHERE profile_id = ?1 AND category = ?2",
                    rusqlite::params![profile_id, digest.category],
                )
                .map_err(|e| e.to_string())?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// Written feed summaries, newest first.
    pub fn feed_summaries_list(&self, profile_id: i64) -> Result<Vec<FeedSummary>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT feed_url, provider, summary, article_count, model, generated_ms, newest_ms
                 FROM feed_summaries WHERE profile_id = ?1
                 ORDER BY generated_ms DESC, provider COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(FeedSummary {
                    feed_url: r.get("feed_url")?,
                    provider: r.get("provider")?,
                    summary: r.get("summary")?,
                    article_count: r.get("article_count")?,
                    model: r.get("model")?,
                    generated_ms: r.get("generated_ms")?,
                    newest_ms: r.get("newest_ms")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Insert/replace one feed's summary.
    pub fn feed_summary_put(&self, profile_id: i64, s: &FeedSummary) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO feed_summaries
               (profile_id, feed_url, provider, summary, article_count, model, generated_ms, newest_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(profile_id, feed_url) DO UPDATE SET
               provider = excluded.provider,
               summary = excluded.summary,
               article_count = excluded.article_count,
               model = excluded.model,
               generated_ms = excluded.generated_ms,
               newest_ms = excluded.newest_ms",
            rusqlite::params![
                profile_id,
                s.feed_url,
                s.provider,
                s.summary,
                s.article_count,
                s.model,
                s.generated_ms,
                s.newest_ms,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop summaries of feeds that are no longer subscribed.
    pub fn feed_summaries_prune_missing(
        &self,
        profile_id: i64,
        keep: &[String],
    ) -> Result<usize, String> {
        let existing = self.feed_summaries_list(profile_id)?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut removed = 0usize;
        for summary in existing {
            if !keep.iter().any(|url| url == &summary.feed_url) {
                conn.execute(
                    "DELETE FROM feed_summaries WHERE profile_id = ?1 AND feed_url = ?2",
                    rusqlite::params![profile_id, summary.feed_url],
                )
                .map_err(|e| e.to_string())?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    // ------------------------------------------------------------------
    // Recording library + prefs
    // ------------------------------------------------------------------

    pub fn recordings_list(&self, limit: i64) -> Result<Vec<LibraryRecording>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM recordings ORDER BY started_at DESC LIMIT ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([limit], |r| {
                Ok(LibraryRecording {
                    file_path: r.get("file_path")?,
                    kind: r.get("kind")?,
                    title: r.get("title")?,
                    channel: r.get("channel")?,
                    started_at: r.get("started_at")?,
                    duration_seconds: r.get("duration_seconds")?,
                    size_bytes: r.get("size_bytes")?,
                    container: r.get("container")?,
                    status: r.get("status")?,
                    error: r.get("error")?,
                    genre: r.get("genre")?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// One capture row by its absolute file path (None when it is not in the
    /// index — the music library falls back to the file name for a station).
    pub fn recording_by_path(&self, file_path: &str) -> Result<Option<LibraryRecording>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM recordings WHERE file_path = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map([file_path], |r| {
                Ok(LibraryRecording {
                    file_path: r.get("file_path")?,
                    kind: r.get("kind")?,
                    title: r.get("title")?,
                    channel: r.get("channel")?,
                    started_at: r.get("started_at")?,
                    duration_seconds: r.get("duration_seconds")?,
                    size_bytes: r.get("size_bytes")?,
                    container: r.get("container")?,
                    status: r.get("status")?,
                    error: r.get("error")?,
                    genre: r.get("genre")?,
                })
            })
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    // ------------------------------------------------------------------
    // Music library (songs cut from radio captures)
    // ------------------------------------------------------------------

    /// Every song, artist-then-title. The Music page renders this directly;
    /// it is a different library from `recordings` on purpose.
    pub fn music_tracks_list(&self) -> Result<Vec<MusicTrack>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM music_tracks
                 ORDER BY artist COLLATE NOCASE ASC, title COLLATE NOCASE ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::row_to_music_track)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn music_track_get(&self, id: &str) -> Result<Option<MusicTrack>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT * FROM music_tracks WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map([id], Self::row_to_music_track)
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(row) => Ok(Some(row.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    pub fn music_lyrics_get(&self, track_id: &str) -> Result<Option<MusicLyrics>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT track_id, state, lyrics, summary, model, error, updated_ms
             FROM music_lyrics WHERE track_id = ?1",
            [track_id],
            |r| {
                Ok(MusicLyrics {
                    track_id: r.get(0)?,
                    state: r.get(1)?,
                    lyrics: r.get(2)?,
                    summary: r.get(3)?,
                    model: r.get(4)?,
                    error: r.get(5)?,
                    updated_ms: r.get(6)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// Replace one source's analysis and its mentions in a single transaction.
    pub fn source_analysis_put(
        &self,
        profile_id: i64,
        a: &SourceAnalysis,
        mentions: &[EntityMention],
    ) -> Result<(), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO source_analysis (profile_id, source_kind, source_id, state, title, outlet,
               published_ms, synopsis, conclusions, intent, tone, claims, model, error, updated_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
             ON CONFLICT(profile_id, source_kind, source_id) DO UPDATE SET
               state=excluded.state, title=excluded.title, outlet=excluded.outlet,
               published_ms=excluded.published_ms, synopsis=excluded.synopsis,
               conclusions=excluded.conclusions, intent=excluded.intent, tone=excluded.tone,
               claims=excluded.claims, model=excluded.model, error=excluded.error,
               updated_ms=excluded.updated_ms",
            rusqlite::params![
                profile_id,
                a.source_kind,
                a.source_id,
                a.state,
                a.title,
                a.outlet,
                a.published_ms,
                a.synopsis,
                serde_json::to_string(&a.conclusions).unwrap_or_else(|_| "[]".into()),
                a.intent,
                a.tone,
                serde_json::to_string(&a.claims).unwrap_or_else(|_| "[]".into()),
                a.model,
                a.error,
                a.updated_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM entity_mentions WHERE profile_id=?1 AND source_kind=?2 AND source_id=?3",
            rusqlite::params![profile_id, a.source_kind, a.source_id],
        )
        .map_err(|e| e.to_string())?;
        for m in mentions {
            tx.execute(
                "INSERT INTO entity_mentions (profile_id, source_kind, source_id, entity_key, name,
                   kind, category, relation, by_whom, quote, stance, published_ms)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                rusqlite::params![
                    profile_id,
                    a.source_kind,
                    a.source_id,
                    m.entity_key,
                    m.name,
                    m.kind,
                    m.category,
                    m.relation,
                    m.by_whom,
                    m.quote,
                    m.stance,
                    a.published_ms
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// The analysis of a stored article, found by its link (the one handle a
    /// feed view's items share with the store).
    pub fn source_analysis_by_link(
        &self,
        profile_id: i64,
        link: &str,
    ) -> Result<Option<SourceAnalysis>, String> {
        let id: Option<String> = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT article_id FROM feed_articles
                 WHERE profile_id=?1 AND link=?2 ORDER BY published_ms DESC LIMIT 1",
                rusqlite::params![profile_id, link],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
        };
        match id {
            Some(id) => self.source_analysis_get(profile_id, "article", &id),
            None => Ok(None),
        }
    }

    pub fn source_analysis_get(
        &self,
        profile_id: i64,
        kind: &str,
        id: &str,
    ) -> Result<Option<SourceAnalysis>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT source_kind, source_id, state, title, outlet, published_ms, synopsis,
                    conclusions, intent, tone, claims, model, error, updated_ms
             FROM source_analysis WHERE profile_id=?1 AND source_kind=?2 AND source_id=?3",
            rusqlite::params![profile_id, kind, id],
            |r| {
                let list = |s: String| serde_json::from_str::<Vec<String>>(&s).unwrap_or_default();
                Ok(SourceAnalysis {
                    source_kind: r.get(0)?,
                    source_id: r.get(1)?,
                    state: r.get(2)?,
                    title: r.get(3)?,
                    outlet: r.get(4)?,
                    published_ms: r.get(5)?,
                    synopsis: r.get(6)?,
                    conclusions: list(r.get(7)?),
                    intent: r.get(8)?,
                    tone: r.get(9)?,
                    claims: list(r.get(10)?),
                    model: r.get(11)?,
                    error: r.get(12)?,
                    updated_ms: r.get(13)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// Articles with no analysis yet (or a failure older than `retry_before_ms`).
    pub fn articles_pending_analysis(
        &self,
        profile_id: i64,
        since_ms: i64,
        retry_before_ms: i64,
        limit: i64,
    ) -> Result<Vec<FeedArticle>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM feed_articles a
                 WHERE a.profile_id=?1 AND a.published_ms>=?2
                   AND NOT EXISTS (SELECT 1 FROM source_analysis s
                     WHERE s.profile_id=a.profile_id AND s.source_kind='article'
                       AND s.source_id=a.article_id
                       AND (s.state<>'failed' OR s.updated_ms>?3))
                 ORDER BY a.published_ms DESC LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, since_ms, retry_before_ms, limit],
                article_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Transcribed episodes with no analysis yet (or an old failure).
    pub fn episodes_pending_analysis(
        &self,
        profile_id: i64,
        retry_before_ms: i64,
        limit: i64,
    ) -> Result<Vec<PodcastEpisode>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT * FROM podcast_episodes e
                 WHERE e.profile_id=?1 AND e.transcript_state='done'
                   AND NOT EXISTS (SELECT 1 FROM source_analysis s
                     WHERE s.profile_id=e.profile_id AND s.source_kind='episode'
                       AND s.source_id=e.episode_id
                       AND (s.state<>'failed' OR s.updated_ms>?2))
                 ORDER BY e.published_ms DESC LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, retry_before_ms, limit],
                podcast_episode_row,
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// How many sources are still waiting for their first analysis.
    ///
    /// The same two predicates the analyser picks from, COUNTED instead of
    /// read: an article with no `source_analysis` row, and a transcribed
    /// episode with none — a failure older than `retry_before_ms` counts again,
    /// exactly as the picker re-picks it. `since_ms = 0` means "everything
    /// retained", which the store bounds by its own 30-day article prune.
    pub fn entity_analysis_backlog(
        &self,
        profile_id: i64,
        since_ms: i64,
        retry_before_ms: i64,
    ) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT
               (SELECT COUNT(*) FROM feed_articles a
                 WHERE a.profile_id=?1 AND a.published_ms>=?2
                   AND NOT EXISTS (SELECT 1 FROM source_analysis s
                     WHERE s.profile_id=a.profile_id AND s.source_kind='article'
                       AND s.source_id=a.article_id
                       AND (s.state<>'failed' OR s.updated_ms>?3)))
             + (SELECT COUNT(*) FROM podcast_episodes e
                 WHERE e.profile_id=?1 AND e.transcript_state='done'
                   AND NOT EXISTS (SELECT 1 FROM source_analysis s
                     WHERE s.profile_id=e.profile_id AND s.source_kind='episode'
                       AND s.source_id=e.episode_id
                       AND (s.state<>'failed' OR s.updated_ms>?3)))",
            rusqlite::params![profile_id, since_ms, retry_before_ms],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())
    }

    /// Entities ranked by how many sources name them; `query` filters by name.
    pub fn entities_list(
        &self,
        profile_id: i64,
        query: &str,
        limit: i64,
    ) -> Result<Vec<EntitySummary>, String> {
        self.entity_summaries(
            profile_id,
            &format!("%{}%", query.trim().to_lowercase()),
            0,
            limit,
        )
    }

    /// The one query behind both the entity index and the home page's briefing.
    ///
    /// `like` matches the key, and `since_ms` bounds the mentions by publication
    /// time (0 = the whole library), so "the entities in this window" and "every
    /// entity I have" cannot drift into two different rankings.
    fn entity_summaries(
        &self,
        profile_id: i64,
        like: &str,
        since_ms: i64,
        limit: i64,
    ) -> Result<Vec<EntitySummary>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                // The category is three states on the page, not two: a label, ''
                // (asked, nothing fitted — groups under its kind) and NULL (never
                // asked). COALESCE would report the last two as the same answer,
                // so the picker could not show what a person chose.
                "SELECT COALESCE(a.canonical_key, m.entity_key), MIN(m.name), MIN(m.kind), COUNT(*),
                        COUNT(DISTINCT m.source_kind || ':' || m.source_id), MAX(m.published_ms),
                        CASE WHEN MAX(NULLIF(m.category,'')) IS NOT NULL
                             THEN MAX(NULLIF(m.category,''))
                             WHEN SUM(m.category IS NULL) > 0 THEN NULL
                             ELSE '' END,
                        SUM(TRIM(m.quote) = '')
                 FROM entity_mentions m
                 LEFT JOIN entity_aliases a ON a.profile_id=m.profile_id AND a.alias_key=m.entity_key
                 WHERE m.profile_id=?1 AND COALESCE(a.canonical_key, m.entity_key) LIKE ?2
                   AND m.published_ms >= ?3
                 GROUP BY COALESCE(a.canonical_key, m.entity_key)
                 ORDER BY COUNT(DISTINCT m.source_kind || ':' || m.source_id) DESC, MAX(m.published_ms) DESC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, like, since_ms, limit], |r| {
                Ok(EntitySummary {
                    key: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    mentions: r.get(3)?,
                    sources: r.get(4)?,
                    last_ms: r.get(5)?,
                    category: r.get(6)?,
                    unquoted: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// The home page's briefing: the entities named most inside a window, each
    /// with the newest mention per source.
    ///
    /// "Current" is the WINDOW, not the whole library: a name that dominated the
    /// news three weeks ago is not what today's briefing is about. The ranking is
    /// the index's own — distinct sources first, then recency — so one outlet
    /// repeating a name ten times cannot outrank five outlets naming it once.
    ///
    /// One point per source, because two sentences from the same article say the
    /// same thing twice. Quoted mentions lead an entity's points and a mention
    /// with no verbatim quote falls back to the source's own synopsis line (the
    /// model was never allowed to invent a quote, so a `mentioned` row analysed
    /// before the prompt asked for one really does carry none). Names with no
    /// letters ('2027') are left to the index: a card cannot say anything about
    /// them.
    pub fn entity_briefing(
        &self,
        profile_id: i64,
        window_days: i64,
        limit: i64,
        points: i64,
    ) -> Result<EntityBriefing, String> {
        let window_days = window_days.clamp(1, 90);
        let now = now_ms();
        let cutoff = now - window_days * 24 * 3600 * 1000;
        let per_entity = points.clamp(1, 6);
        let summaries = self.entity_summaries(profile_id, "%", cutoff, limit.clamp(1, 40))?;
        let mut entities = Vec::with_capacity(summaries.len());
        for summary in summaries {
            // A bare number or an empty name ("2027") is not something the
            // briefing can say anything about: the index can keep it, the card
            // skips it.
            if !summary.name.chars().any(|c| c.is_alphabetic()) {
                continue;
            }
            // Ask for more rows than points: the per-source dedupe below throws
            // away repeats, and an entity named twice in one article is common.
            let rows = self.entity_mentions_for(profile_id, &summary.key, per_entity * 4)?;
            let mut seen = std::collections::HashSet::new();
            let mut candidates: Vec<EntityMention> = Vec::new();
            for m in rows {
                let source = format!("{}:{}", m.source_kind, m.source_id);
                if seen.insert(source) {
                    candidates.push(m);
                }
            }
            // A QUOTE is the point of the card, so quoted mentions lead it; a
            // mention with no quotable sentence still belongs (it is the
            // newest thing the source says about the entity) and falls back to
            // its source's synopsis. Newest first inside each half.
            candidates.sort_by(|a, b| {
                let quoted = !a.quote.trim().is_empty();
                let other = !b.quote.trim().is_empty();
                other.cmp(&quoted).then(b.published_ms.cmp(&a.published_ms))
            });
            candidates.truncate(per_entity.max(1) as usize);
            let mut kept: Vec<BriefingPoint> = Vec::new();
            for m in candidates {
                let synopsis = if m.quote.trim().is_empty() {
                    self.source_analysis_get(profile_id, &m.source_kind, &m.source_id)?
                        .map(|a| first_sentence(&a.synopsis))
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                kept.push(BriefingPoint {
                    relation: m.relation,
                    by_whom: m.by_whom,
                    quote: m.quote,
                    stance: m.stance,
                    source_kind: m.source_kind,
                    source_id: m.source_id,
                    source_title: m.source_title,
                    outlet: m.outlet,
                    published_ms: m.published_ms,
                    synopsis,
                });
            }
            entities.push(BriefingEntity {
                key: summary.key,
                name: summary.name,
                kind: summary.kind,
                category: summary.category,
                mentions: summary.mentions,
                sources: summary.sources,
                last_ms: summary.last_ms,
                points: kept,
            });
        }
        Ok(EntityBriefing { window_days, generated_ms: now, entities })
    }

    /// Entities gaining attention: distinct sources naming each one in the last
    /// `window_ms`, against the same-length window before it.
    ///
    /// The briefing ranks ONE window, so a name that has just started appearing
    /// and one that has dominated for a month read identically there. This is
    /// the comparison that answers "what changed", and it counts SOURCES for
    /// the same reason the briefing does: one outlet repeating a name ten times
    /// is one voice, not ten.
    ///
    /// Only risers come back (`recent > previous`), biggest gain first, then by
    /// this window's reach. A name that is flat or falling is not news.
    pub fn entity_movers(
        &self,
        profile_id: i64,
        window_ms: i64,
        now_ms: i64,
        limit: i64,
    ) -> Result<Vec<EntityMover>, String> {
        let window_ms = window_ms.max(86_400_000);
        let cutoff = now_ms - window_ms;
        let since = cutoff - window_ms;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT entity_key, name, kind, category, recent, previous, positive, negative,
                        neutral, disputed, last_ms FROM (
                   SELECT COALESCE(a.canonical_key, m.entity_key) AS entity_key,
                          MIN(m.name) AS name, MIN(m.kind) AS kind,
                          CASE WHEN MAX(NULLIF(m.category,'')) IS NOT NULL
                               THEN MAX(NULLIF(m.category,''))
                               WHEN SUM(m.category IS NULL) > 0 THEN NULL
                               ELSE '' END AS category,
                          COUNT(DISTINCT CASE WHEN m.published_ms >= ?2
                                THEN m.source_kind || ':' || m.source_id END) AS recent,
                          COUNT(DISTINCT CASE WHEN m.published_ms < ?2
                                THEN m.source_kind || ':' || m.source_id END) AS previous,
                          COUNT(DISTINCT CASE WHEN m.published_ms >= ?2 AND LOWER(m.stance)='positive'
                                THEN m.source_kind || ':' || m.source_id END) AS positive,
                          COUNT(DISTINCT CASE WHEN m.published_ms >= ?2 AND LOWER(m.stance)='negative'
                                THEN m.source_kind || ':' || m.source_id END) AS negative,
                          COUNT(DISTINCT CASE WHEN m.published_ms >= ?2 AND LOWER(m.stance)='neutral'
                                THEN m.source_kind || ':' || m.source_id END) AS neutral,
                          COUNT(DISTINCT CASE WHEN m.published_ms >= ?2 AND LOWER(m.stance)='disputed'
                                THEN m.source_kind || ':' || m.source_id END) AS disputed,
                          MAX(m.published_ms) AS last_ms
                     FROM entity_mentions m
                     LEFT JOIN entity_aliases a
                       ON a.profile_id = m.profile_id AND a.alias_key = m.entity_key
                    WHERE m.profile_id = ?1 AND m.published_ms >= ?3
                    GROUP BY COALESCE(a.canonical_key, m.entity_key)
                 )
                 WHERE recent > previous AND recent > 0
                 ORDER BY (recent - previous) DESC, recent DESC, last_ms DESC
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, cutoff, since, limit], |r| {
                Ok(EntityMover {
                    key: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    category: r.get(3)?,
                    recent: r.get(4)?,
                    previous: r.get(5)?,
                    positive: r.get(6)?,
                    negative: r.get(7)?,
                    neutral: r.get(8)?,
                    disputed: r.get(9)?,
                    last_ms: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        // A bare year is not a name a card can say anything about: the index
        // drops them at parse time now, an old row can still be here.
        Ok(rows
            .into_iter()
            .filter(|row| row.name.chars().any(|c| c.is_alphabetic()))
            .collect())
    }

    /// Records that `alias_key` is the same entity as `canonical_key`. Only an
    /// explicit user decision calls this; nothing is merged on a guess.
    pub fn entity_alias_set(
        &self,
        profile_id: i64,
        alias_key: &str,
        canonical_key: &str,
    ) -> Result<(), String> {
        let (alias, canon) = (alias_key.trim().to_lowercase(), canonical_key.trim().to_lowercase());
        if alias.is_empty() || canon.is_empty() || alias == canon {
            return Err("an alias needs two different names".into());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Follow the target's own alias so chains never form.
        let canon: String = conn
            .query_row(
                "SELECT canonical_key FROM entity_aliases WHERE profile_id=?1 AND alias_key=?2",
                rusqlite::params![profile_id, canon],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(canon);
        if canon == alias {
            return Err("that would make an entity its own alias".into());
        }
        conn.execute(
            "INSERT INTO entity_aliases (profile_id, alias_key, canonical_key) VALUES (?1,?2,?3)
             ON CONFLICT(profile_id, alias_key) DO UPDATE SET canonical_key = excluded.canonical_key",
            rusqlite::params![profile_id, alias, canon],
        )
        .map_err(|e| e.to_string())?;
        // Anything already pointing at the alias now points at the canonical.
        conn.execute(
            "UPDATE entity_aliases SET canonical_key=?3 WHERE profile_id=?1 AND canonical_key=?2",
            rusqlite::params![profile_id, alias, canon],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn entity_alias_remove(&self, profile_id: i64, alias_key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM entity_aliases WHERE profile_id=?1 AND alias_key=?2",
            rusqlite::params![profile_id, alias_key.trim().to_lowercase()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Outlets with at least `min_samples` finished analyses and no rating
    /// newer than `stale_before_ms`, most-sampled first.
    pub fn outlets_pending_rating(
        &self,
        profile_id: i64,
        min_samples: i64,
        stale_before_ms: i64,
        limit: i64,
    ) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.outlet FROM source_analysis s
                 WHERE s.profile_id=?1 AND s.state='done' AND s.outlet<>''
                 GROUP BY s.outlet HAVING COUNT(*)>=?2
                   AND NOT EXISTS (SELECT 1 FROM outlet_profile o
                     WHERE o.profile_id=?1 AND o.outlet=s.outlet AND o.generated_ms>?3)
                 ORDER BY COUNT(*) DESC LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, min_samples, stale_before_ms, limit], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<String>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every outlet with at least one finished analysis in this profile: how
    /// many pieces, and whether the outlet has a profile.
    ///
    /// `outlets_pending_rating` only answers "who is due", so the page could
    /// show the profiled outlets and nothing else — three rows beside a library
    /// of hundreds of sources, which reads as three sources processed (bench
    /// 2026-11-05). This names the outlets BELOW the threshold too, with the
    /// count the threshold is measured against, so the rule is visible instead
    /// of the gap looking like a failure.
    pub fn outlet_coverage(&self, profile_id: i64) -> Result<Vec<(String, i64, bool)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.outlet, COUNT(*) AS n,
                        EXISTS (SELECT 1 FROM outlet_profile o
                                 WHERE o.profile_id = s.profile_id AND o.outlet = s.outlet)
                 FROM source_analysis s
                 WHERE s.profile_id=?1 AND s.state='done' AND s.outlet<>''
                 GROUP BY s.outlet
                 ORDER BY n DESC, s.outlet",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)? != 0))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// The pieces one outlet actually contributed, for the chart's drill-down.
    ///
    /// The chart counts analysed pieces per outlet, and a count with no way to
    /// see the pieces is a number a person has to take on trust: "one feed
    /// carried 214 of 234 sources" is a fact about WHICH stories the index
    /// holds, and the only honest answer is the list. It reads the same rows
    /// `outlet_coverage` counts, newest first, with the number of distinct
    /// entities each piece put in the index — so "it filled the index" and "it
    /// filled it with the same few names" stay different answers.
    pub fn outlet_sources(
        &self,
        profile_id: i64,
        outlet: &str,
        limit: i64,
    ) -> Result<Vec<OutletSource>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.source_kind, s.source_id, s.title, s.published_ms, s.updated_ms,
                        (SELECT COUNT(DISTINCT m.entity_key) FROM entity_mentions m
                          WHERE m.profile_id = s.profile_id AND m.source_kind = s.source_kind
                            AND m.source_id = s.source_id)
                 FROM source_analysis s
                 WHERE s.profile_id=?1 AND s.outlet=?2 AND s.state='done'
                 ORDER BY s.published_ms DESC, s.title
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, outlet, limit], |r| {
                Ok(OutletSource {
                    source_kind: r.get(0)?,
                    source_id: r.get(1)?,
                    title: r.get(2)?,
                    published_ms: r.get(3)?,
                    analysed_ms: r.get(4)?,
                    entities: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// The newest finished analyses of one outlet.
    pub fn outlet_samples(
        &self,
        profile_id: i64,
        outlet: &str,
        limit: i64,
    ) -> Result<Vec<SourceAnalysis>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT title, synopsis, intent, tone, claims FROM source_analysis
                 WHERE profile_id=?1 AND outlet=?2 AND state='done'
                 ORDER BY published_ms DESC LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, outlet, limit], |r| {
                Ok(SourceAnalysis {
                    title: r.get(0)?,
                    synopsis: r.get(1)?,
                    intent: r.get(2)?,
                    tone: r.get(3)?,
                    claims: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                    outlet: outlet.to_string(),
                    state: "done".into(),
                    ..Default::default()
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn outlet_profile_put(&self, profile_id: i64, p: &OutletProfile) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO outlet_profile (profile_id, outlet, lean, sensationalism, sourcing,
               confidence, rationale, evidence, sample_size, model, generated_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
             ON CONFLICT(profile_id, outlet) DO UPDATE SET
               lean=excluded.lean, sensationalism=excluded.sensationalism,
               sourcing=excluded.sourcing, confidence=excluded.confidence,
               rationale=excluded.rationale, evidence=excluded.evidence,
               sample_size=excluded.sample_size, model=excluded.model,
               generated_ms=excluded.generated_ms",
            rusqlite::params![
                profile_id,
                p.outlet,
                p.lean,
                p.sensationalism,
                p.sourcing,
                p.confidence,
                p.rationale,
                serde_json::to_string(&p.evidence).unwrap_or_else(|_| "[]".into()),
                p.sample_size,
                p.model,
                p.generated_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn outlet_profiles_list(&self, profile_id: i64) -> Result<Vec<OutletProfile>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT outlet, lean, sensationalism, sourcing, confidence, rationale, evidence,
                        sample_size, model, generated_ms
                 FROM outlet_profile WHERE profile_id=?1 ORDER BY sample_size DESC, outlet",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| {
                Ok(OutletProfile {
                    outlet: r.get(0)?,
                    lean: r.get(1)?,
                    sensationalism: r.get(2)?,
                    sourcing: r.get(3)?,
                    confidence: r.get(4)?,
                    rationale: r.get(5)?,
                    evidence: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                    sample_size: r.get(7)?,
                    model: r.get(8)?,
                    generated_ms: r.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every confirmed alias as `(alias_key, canonical_key)`.
    pub fn entity_aliases_list(&self, profile_id: i64) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT alias_key, canonical_key FROM entity_aliases WHERE profile_id=?1 ORDER BY canonical_key, alias_key")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([profile_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Every mention of one entity with the source it came from, newest first.
    pub fn entity_mentions_for(
        &self,
        profile_id: i64,
        key: &str,
        limit: i64,
    ) -> Result<Vec<EntityMention>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.entity_key, m.name, m.kind, COALESCE(m.category,''), m.relation,
                        m.by_whom, m.quote, m.stance,
                        m.source_kind, m.source_id, COALESCE(s.title,''), COALESCE(s.outlet,''),
                        m.published_ms
                 FROM entity_mentions m
                 LEFT JOIN entity_aliases a ON a.profile_id=m.profile_id AND a.alias_key=m.entity_key
                 LEFT JOIN source_analysis s ON s.profile_id=m.profile_id
                   AND s.source_kind=m.source_kind AND s.source_id=m.source_id
                 WHERE m.profile_id=?1 AND COALESCE(a.canonical_key, m.entity_key)=?2
                 ORDER BY m.published_ms DESC LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, key, limit], |r| {
                Ok(EntityMention {
                    entity_key: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    category: r.get(3)?,
                    relation: r.get(4)?,
                    by_whom: r.get(5)?,
                    quote: r.get(6)?,
                    stance: r.get(7)?,
                    source_kind: r.get(8)?,
                    source_id: r.get(9)?,
                    source_title: r.get(10)?,
                    outlet: r.get(11)?,
                    published_ms: r.get(12)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Sources with mentions that carry NO quote, newest first, for the quote
    /// backfill: `(source_kind, source_id)`.
    ///
    /// A source the backfill has already asked about is skipped until
    /// `retry_before_ms` — an answer of "no single sentence names that one" is
    /// still an answer, and this is what stops a library analysed before the
    /// prompt asked for a `mentioned` quote from being re-asked forever.
    pub fn entity_sources_missing_quote(
        &self,
        profile_id: i64,
        kinds: &[&str],
        since_ms: i64,
        retry_before_ms: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, String> {
        // `kinds` is the caller's answer to "which media types may the entity
        // worker spend a model turn on" — empty means the user turned them all
        // off, and querying anyway would only find work it must not do.
        if kinds.is_empty() {
            return Ok(Vec::new());
        }
        let marks = (0..kinds.len())
            .map(|i| format!("?{}", i + 5))
            .collect::<Vec<_>>()
            .join(",");
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT m.source_kind, m.source_id
                 FROM entity_mentions m
                 LEFT JOIN entity_quote_attempts q ON q.profile_id = m.profile_id
                   AND q.source_kind = m.source_kind AND q.source_id = m.source_id
                 WHERE m.profile_id = ?1 AND TRIM(m.quote) = '' AND m.published_ms >= ?2
                   AND (q.attempted_ms IS NULL OR q.attempted_ms < ?3)
                   AND m.source_kind IN ({marks})
                 GROUP BY m.source_kind, m.source_id
                 ORDER BY MAX(m.published_ms) DESC
                 LIMIT ?4",
            ))
            .map_err(|e| e.to_string())?;
        let mut params: Vec<rusqlite::types::Value> = vec![
            profile_id.into(),
            since_ms.into(),
            retry_before_ms.into(),
            limit.into(),
        ];
        params.extend(
            kinds
                .iter()
                .map(|k| rusqlite::types::Value::Text((*k).to_string())),
        );
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params), |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// How much of the quote backfill is left, for one PROFILE's index.
    ///
    /// `missing`/`sources` are bounded by the same window the backfill reads
    /// (`since_ms`), so the number a person sees is a count it can really
    /// reach; `asked` is how many of those sources have had their one model
    /// turn, and `last_ms` dates the newest. A queue that has stopped draining
    /// shows `asked` equal to `sources` and `last_ms` going stale, which is the
    /// answer a bare "N missing" cannot give.
    ///
    /// Scoped by profile like every other index read: the backfill only ever
    /// repairs the profile it runs for, and an unscoped count showed another
    /// profile's queue beside this one's entity list (bench 2026-11-05).
    pub fn entity_quote_progress(
        &self,
        profile_id: i64,
        since_ms: i64,
    ) -> Result<EntityQuoteProgress, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT COUNT(*),
                        COUNT(DISTINCT m.source_kind || ':' || m.source_id),
                        (SELECT COUNT(DISTINCT q.source_kind || ':' || q.source_id)
                           FROM entity_quote_attempts q
                          WHERE q.profile_id = ?1
                            AND EXISTS (SELECT 1 FROM entity_mentions m2
                                         WHERE m2.profile_id = q.profile_id
                                           AND m2.source_kind = q.source_kind
                                           AND m2.source_id = q.source_id
                                           AND TRIM(m2.quote) = ''
                                           AND m2.published_ms >= ?2)),
                        (SELECT COALESCE(MAX(attempted_ms), 0) FROM entity_quote_attempts
                          WHERE profile_id = ?1)
                 FROM entity_mentions m
                 WHERE m.profile_id = ?1 AND TRIM(m.quote) = '' AND m.published_ms >= ?2",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row(rusqlite::params![profile_id, since_ms], |r| {
            Ok(EntityQuoteProgress {
                missing: r.get(0)?,
                sources: r.get(1)?,
                asked: r.get(2)?,
                last_ms: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())
    }

    /// The analyses the index could not finish, for the entities page.
    ///
    /// `since_ms` is the caller's retry window, so what comes back is the
    /// trouble blocking the index NOW rather than every failure ever stored;
    /// the newest row's own `error` is the sentence a person needs, because the
    /// engine's reason (a timeout, a missing transcript) is otherwise only in a
    /// table nobody opens.
    pub fn entity_analysis_health(
        &self,
        profile_id: i64,
        since_ms: i64,
    ) -> Result<EntityAnalysisHealth, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let failed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM source_analysis
                 WHERE profile_id=?1 AND state='failed' AND updated_ms>=?2",
                rusqlite::params![profile_id, since_ms],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let (last_ms, last_error, model) = conn
            .query_row(
                "SELECT updated_ms, COALESCE(error,''), COALESCE(model,'')
                 FROM source_analysis
                 WHERE profile_id=?1 AND state='failed' AND updated_ms>=?2
                 ORDER BY updated_ms DESC LIMIT 1",
                rusqlite::params![profile_id, since_ms],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or((0, String::new(), String::new()));
        let (analysed, last_done_ms) = conn
            .query_row(
                "SELECT
                   (SELECT COUNT(*) FROM source_analysis
                     WHERE profile_id=?1 AND state='done' AND updated_ms>=?2),
                   (SELECT COALESCE(MAX(updated_ms),0) FROM source_analysis
                     WHERE profile_id=?1 AND state='done')",
                rusqlite::params![profile_id, since_ms],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        Ok(EntityAnalysisHealth {
            failed,
            last_ms,
            last_error,
            model,
            analysed,
            last_done_ms,
        })
    }

    /// Finished analyses per hour over a window, for About's index-growth line.
    pub fn entity_analysis_throughput(
        &self,
        profile_id: i64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<EntityAnalysisThroughput, String> {
        let window_ms = window_ms.max(3_600_000);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let analysed: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM source_analysis
                 WHERE profile_id=?1 AND state='done' AND updated_ms>=?2",
                rusqlite::params![profile_id, now_ms - window_ms],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let hours = window_ms as f64 / 3_600_000.0;
        let round1 = |v: f64| (v * 10.0).round() / 10.0;
        Ok(EntityAnalysisThroughput {
            analysed,
            hours: round1(hours),
            per_hour: round1(analysed as f64 / hours),
        })
    }

    /// Finished analyses per UTC day over the last `days`, oldest first, as
    /// `(day_start_ms, analysed)`.
    ///
    /// No extra table: `source_analysis` already holds one `done` row per
    /// source, so a rate that is climbing and one that has been flat for a
    /// week are the same rows the throughput line counts. Days with nothing
    /// are simply absent, and the caller fills them in as zero bars.
    pub fn entity_analysis_daily(
        &self,
        profile_id: i64,
        days: i64,
        now_ms: i64,
    ) -> Result<Vec<(i64, i64)>, String> {
        const DAY: i64 = 86_400_000;
        let days = days.clamp(1, 30);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT updated_ms / ?2 * ?2 AS day, COUNT(*) FROM source_analysis
                 WHERE profile_id=?1 AND state='done' AND updated_ms>=?3
                 GROUP BY day ORDER BY day",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, DAY, now_ms - days * DAY], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// `(key, name)` of the mentions of ONE source that have no quote yet.
    pub fn entity_names_missing_quote(
        &self,
        profile_id: i64,
        source_kind: &str,
        source_id: &str,
        limit: i64,
    ) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT entity_key, MIN(name) FROM entity_mentions
                 WHERE profile_id = ?1 AND source_kind = ?2 AND source_id = ?3
                   AND TRIM(quote) = ''
                 GROUP BY entity_key
                 ORDER BY MIN(published_ms) DESC, entity_key
                 LIMIT ?4",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                rusqlite::params![profile_id, source_kind, source_id, limit],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Fill in a quote the backfill validated against the source. The relation
    /// is untouched: a sentence naming an entity is still `mentioned`.
    pub fn entity_mention_quote_set(
        &self,
        profile_id: i64,
        source_kind: &str,
        source_id: &str,
        key: &str,
        quote: &str,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE entity_mentions SET quote = ?5
             WHERE profile_id = ?1 AND source_kind = ?2 AND source_id = ?3
               AND entity_key = ?4 AND TRIM(quote) = ''",
            rusqlite::params![profile_id, source_kind, source_id, key, quote],
        )
        .map_err(|e| e.to_string())
    }

    /// Remember that the quote backfill asked about a source (any answer).
    pub fn entity_quote_attempt_set(
        &self,
        profile_id: i64,
        source_kind: &str,
        source_id: &str,
        attempted_ms: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO entity_quote_attempts (profile_id, source_kind, source_id, attempted_ms)
             VALUES (?1,?2,?3,?4)
             ON CONFLICT(profile_id, source_kind, source_id) DO UPDATE SET
               attempted_ms = excluded.attempted_ms",
            rusqlite::params![profile_id, source_kind, source_id, attempted_ms],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Entities (per KIND) whose child category the model has never been asked
    /// about, most-mentioned first: `(key, kind, name, a quote for context)`.
    ///
    /// NULL is "never asked" — every mention stored before categories existed —
    /// while a stored `''` is "asked, no label fitted", so a backfill pass can
    /// run forever without re-asking the same entity. The KIND is part of the
    /// key: the same name is sometimes analysed as an org in one source and a
    /// thing in another, and a label only means something for the kind it was
    /// chosen for ("Company" is not a category of a thing).
    pub fn entities_missing_category(
        &self,
        profile_id: i64,
        limit: i64,
    ) -> Result<Vec<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.entity_key, m.kind, MIN(m.name),
                        COALESCE(MAX(NULLIF(m.quote,'')), '')
                 FROM entity_mentions m
                 WHERE m.profile_id=?1 AND m.category IS NULL
                 GROUP BY m.entity_key, m.kind
                 ORDER BY COUNT(*) DESC
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, limit], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// File every still-unfiled mention of one entity KIND under `category`
    /// ('' when no label fitted). Returns how many rows were written: a mention
    /// stored after the answer keeps its own, so this never overwrites a fresh
    /// one, and a name analysed as two kinds is filed under each kind's own
    /// answer.
    pub fn entity_category_set(
        &self,
        profile_id: i64,
        key: &str,
        kind: &str,
        category: &str,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE entity_mentions SET category=?2
             WHERE profile_id=?1 AND entity_key=?3 AND kind=?4 AND category IS NULL",
            rusqlite::params![profile_id, category, key, kind],
        )
        .map_err(|e| e.to_string())
    }

    /// The kind an entity is MOSTLY filed under (a junk name sometimes appears
    /// as an org in one source and a thing in another). The anchor a person's
    /// own category is checked against, and the kind the picker offers.
    pub fn entity_kind_of(&self, profile_id: i64, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT m.kind FROM entity_mentions m
             LEFT JOIN entity_aliases a ON a.profile_id=m.profile_id AND a.alias_key=m.entity_key
             WHERE m.profile_id=?1 AND COALESCE(a.canonical_key, m.entity_key)=?2
             GROUP BY m.kind ORDER BY COUNT(*) DESC LIMIT 1",
            rusqlite::params![profile_id, key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// A PERSON's answer replaces the model's for every mention of one entity
    /// (merged names included, so a merged entity is one decision and not one
    /// per alias). `Some(label)` files it, `Some("")` says the answer is "none
    /// of the categories", and `None` hands it back to the model — the NULL
    /// state `entities_missing_category` reads, so the background pass asks
    /// again instead of leaving a wrong answer in place.
    pub fn entity_category_override(
        &self,
        profile_id: i64,
        key: &str,
        category: Option<&str>,
    ) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE entity_mentions SET category=?2
             WHERE profile_id=?1 AND COALESCE(
               (SELECT a.canonical_key FROM entity_aliases a
                 WHERE a.profile_id=?1 AND a.alias_key=entity_mentions.entity_key),
               entity_key)=?3",
            rusqlite::params![profile_id, category, key],
        )
        .map_err(|e| e.to_string())
    }

    pub fn claim_check_put(
        &self,
        profile_id: i64,
        kind: &str,
        id: &str,
        c: &ClaimCheck,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO claim_check (profile_id, source_kind, source_id, claim, verdict,
               rationale, citations, model, generated_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(profile_id, source_kind, source_id, claim) DO UPDATE SET
               verdict=excluded.verdict, rationale=excluded.rationale,
               citations=excluded.citations, model=excluded.model,
               generated_ms=excluded.generated_ms",
            rusqlite::params![
                profile_id,
                kind,
                id,
                c.claim,
                c.verdict,
                c.rationale,
                serde_json::to_string(&c.citations).unwrap_or_else(|_| "[]".into()),
                c.model,
                c.generated_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn claim_checks_for(
        &self,
        profile_id: i64,
        kind: &str,
        id: &str,
    ) -> Result<Vec<ClaimCheck>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT claim, verdict, rationale, citations, model, generated_ms
                 FROM claim_check WHERE profile_id=?1 AND source_kind=?2 AND source_id=?3
                 ORDER BY rowid",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, kind, id], |r| {
                Ok(ClaimCheck {
                    claim: r.get(0)?,
                    verdict: r.get(1)?,
                    rationale: r.get(2)?,
                    citations: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
                    model: r.get(4)?,
                    generated_ms: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Where a stored source can be opened: an article's own link, or the
    /// podcast episode's page. Display data only, so a source that is gone (or
    /// a kind this app does not link) simply answers `None` and the citation
    /// stays plain text rather than failing the read.
    fn source_link(
        conn: &rusqlite::Connection,
        profile_id: i64,
        kind: &str,
        id: &str,
    ) -> Result<Option<String>, String> {
        let sql = match kind {
            "article" => "SELECT link FROM feed_articles WHERE profile_id=?1 AND article_id=?2",
            "episode" => "SELECT link FROM podcast_episodes WHERE profile_id=?1 AND episode_id=?2",
            _ => return Ok(None),
        };
        let link: Option<Option<String>> = conn
            .query_row(sql, rusqlite::params![profile_id, id], |r| {
                r.get::<_, Option<String>>(0)
            })
            .ok();
        Ok(link
            .flatten()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty()))
    }

    /// The claims behind one verdict, newest first — what a pill opens.
    pub fn claim_checks_list(
        &self,
        profile_id: i64,
        verdict: &str,
        limit: i64,
    ) -> Result<Vec<ClaimVerdictRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT c.claim, c.verdict, c.rationale, c.citations, c.source_kind, c.source_id,
                        COALESCE(s.title, ''), COALESCE(s.outlet, ''), c.generated_ms
                   FROM claim_check c
                   LEFT JOIN source_analysis s
                     ON s.profile_id = c.profile_id AND s.source_kind = c.source_kind
                    AND s.source_id = c.source_id
                  WHERE c.profile_id = ?1 AND LOWER(c.verdict) = LOWER(?2)
                  ORDER BY c.generated_ms DESC, c.claim
                  LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, verdict, limit.max(1)], |r| {
                Ok(ClaimVerdictRow {
                    claim: r.get(0)?,
                    verdict: r.get(1)?,
                    rationale: r.get(2)?,
                    citations: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
                    source_kind: r.get(4)?,
                    source_id: r.get(5)?,
                    source_title: r.get(6)?,
                    outlet: r.get(7)?,
                    // Resolved below, once the row's own link is known.
                    source_url: None,
                    generated_ms: r.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        // Resolve each source's own page, so a claim and every citation can be
        // opened where it was said instead of only naming the outlet.
        let mut rows = rows;
        for row in &mut rows {
            row.source_url =
                Self::source_link(&conn, profile_id, &row.source_kind, &row.source_id)?;
            for cite in &mut row.citations {
                cite.url =
                    Self::source_link(&conn, profile_id, &cite.source_kind, &cite.source_id)?;
            }
        }
        Ok(rows)
    }

    /// Verdict counts per UTC day for the last seven days, oldest first, with
    /// empty days in place — a gap is a day nothing was checked, which is a
    /// shape the card has to draw.
    pub fn claim_check_trend(&self, profile_id: i64, now_ms: i64) -> Result<Vec<ClaimDay>, String> {
        const DAY: i64 = 86_400_000;
        let start = now_ms - now_ms.rem_euclid(DAY) - 6 * DAY;
        let mut days: Vec<ClaimDay> = (0..7)
            .map(|i| ClaimDay {
                day_ms: start + i * DAY,
                ..Default::default()
            })
            .collect();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT (generated_ms - ?2) / 86400000 AS bucket,
                        COALESCE(SUM(CASE WHEN LOWER(verdict)='corroborated' THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN LOWER(verdict)='contradicted' THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN LOWER(verdict)='unverified' THEN 1 ELSE 0 END), 0)
                   FROM claim_check
                  WHERE profile_id = ?1 AND generated_ms >= ?2
                    AND generated_ms < ?2 + 604800000
                  GROUP BY bucket",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, start], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (bucket, corroborated, contradicted, unverified) =
                row.map_err(|e| e.to_string())?;
            if let Some(day) = usize::try_from(bucket).ok().and_then(|i| days.get_mut(i)) {
                day.corroborated = corroborated;
                day.contradicted = contradicted;
                day.unverified = unverified;
            }
        }
        Ok(days)
    }

    /// The claims scoreboard: verdict counts and the sources still unchecked.
    ///
    /// The pending half mirrors `sources_pending_factcheck`'s predicate on
    /// purpose — a card that counted "unchecked" differently from the queue
    /// the worker drains would disagree with itself.
    pub fn claim_check_summary(&self, profile_id: i64) -> Result<ClaimCheckSummary, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT
               COALESCE(SUM(CASE WHEN LOWER(verdict)='corroborated' THEN 1 ELSE 0 END), 0),
               COALESCE(SUM(CASE WHEN LOWER(verdict)='contradicted' THEN 1 ELSE 0 END), 0),
               COALESCE(SUM(CASE WHEN LOWER(verdict)='unverified' THEN 1 ELSE 0 END), 0),
               COUNT(DISTINCT source_kind || ':' || source_id),
               (SELECT COUNT(*) FROM source_analysis s
                 WHERE s.profile_id = ?1 AND s.state = 'done'
                   AND s.claims <> '[]' AND s.claims <> ''
                   AND NOT EXISTS (SELECT 1 FROM claim_check c
                     WHERE c.profile_id = s.profile_id
                       AND c.source_kind = s.source_kind
                       AND c.source_id = s.source_id))
             FROM claim_check WHERE profile_id = ?1",
            [profile_id],
            |r| {
                Ok(ClaimCheckSummary {
                    corroborated: r.get(0)?,
                    contradicted: r.get(1)?,
                    unverified: r.get(2)?,
                    checked_sources: r.get(3)?,
                    pending_sources: r.get(4)?,
                    // The command composes the trend from `claim_check_trend`
                    // and the per-outlet rates from `claim_outlet_summary`.
                    trend: Vec::new(),
                    outlets: Vec::new(),
                })
            },
        )
        .map_err(|e| e.to_string())
    }

    /// Corroboration per outlet: how many of the checks made BY each outlet's
    /// stories held up, were contradicted, or found nothing here. Grouped
    /// case-insensitively and attributed only where an outlet is named — a
    /// rate over "unknown" would be a number about nobody.
    pub fn claim_outlet_summary(
        &self,
        profile_id: i64,
        limit: i64,
    ) -> Result<Vec<ClaimOutletRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT MIN(TRIM(s.outlet)) AS outlet,
                        COALESCE(SUM(CASE WHEN LOWER(c.verdict)='corroborated' THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN LOWER(c.verdict)='contradicted' THEN 1 ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN LOWER(c.verdict)='unverified' THEN 1 ELSE 0 END), 0)
                   FROM claim_check c
                   JOIN source_analysis s
                     ON s.profile_id = c.profile_id AND s.source_kind = c.source_kind
                    AND s.source_id = c.source_id
                  WHERE c.profile_id = ?1 AND TRIM(s.outlet) <> ''
                  GROUP BY LOWER(TRIM(s.outlet))
                  ORDER BY COUNT(*) DESC, outlet
                  LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, limit.clamp(1, 50)], |r| {
                Ok(ClaimOutletRow {
                    outlet: r.get(0)?,
                    corroborated: r.get(1)?,
                    contradicted: r.get(2)?,
                    unverified: r.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Finished analyses that carry claims and have never been checked,
    /// newest first.
    pub fn sources_pending_factcheck(
        &self,
        profile_id: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.source_kind, s.source_id FROM source_analysis s
                 WHERE s.profile_id=?1 AND s.state='done' AND s.claims<>'[]' AND s.claims<>''
                   AND NOT EXISTS (SELECT 1 FROM claim_check c WHERE c.profile_id=s.profile_id
                     AND c.source_kind=s.source_kind AND c.source_id=s.source_id)
                 ORDER BY s.published_ms DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, limit], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Finished analyses of OTHER sources that share an entity with this one
    /// and were published within `window_ms` of it, newest first.
    pub fn factcheck_evidence(
        &self,
        profile_id: i64,
        kind: &str,
        id: &str,
        window_ms: i64,
        limit: i64,
    ) -> Result<Vec<SourceAnalysis>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT s.source_kind, s.source_id, s.title, s.outlet, s.published_ms,
                        s.synopsis, s.conclusions, s.claims
                 FROM source_analysis me
                 JOIN entity_mentions m1 ON m1.profile_id=me.profile_id
                   AND m1.source_kind=me.source_kind AND m1.source_id=me.source_id
                 JOIN entity_mentions m2 ON m2.profile_id=m1.profile_id
                   AND m2.entity_key=m1.entity_key
                   AND NOT (m2.source_kind=m1.source_kind AND m2.source_id=m1.source_id)
                 JOIN source_analysis s ON s.profile_id=m2.profile_id
                   AND s.source_kind=m2.source_kind AND s.source_id=m2.source_id
                 WHERE me.profile_id=?1 AND me.source_kind=?2 AND me.source_id=?3
                   AND s.state='done'
                   AND (s.outlet='' OR s.outlet<>me.outlet)
                   AND ABS(s.published_ms - me.published_ms) <= ?4
                 ORDER BY s.published_ms DESC LIMIT ?5",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![profile_id, kind, id, window_ms, limit], |r| {
                let list = |s: String| serde_json::from_str::<Vec<String>>(&s).unwrap_or_default();
                Ok(SourceAnalysis {
                    source_kind: r.get(0)?,
                    source_id: r.get(1)?,
                    title: r.get(2)?,
                    outlet: r.get(3)?,
                    published_ms: r.get(4)?,
                    synopsis: r.get(5)?,
                    conclusions: list(r.get(6)?),
                    claims: list(r.get(7)?),
                    state: "done".into(),
                    ..Default::default()
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn music_lyrics_put(&self, l: &MusicLyrics) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO music_lyrics (track_id, state, lyrics, summary, model, error, updated_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(track_id) DO UPDATE SET
               state = excluded.state, lyrics = excluded.lyrics,
               summary = excluded.summary, model = excluded.model,
               error = excluded.error, updated_ms = excluded.updated_ms",
            rusqlite::params![
                l.track_id, l.state, l.lyrics, l.summary, l.model, l.error, l.updated_ms
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Songs still owed a transcript: no row yet, or a failure older than
    /// `retry_before_ms`. Newest-heard first.
    pub fn music_lyrics_pending(
        &self,
        retry_before_ms: i64,
        limit: i64,
    ) -> Result<Vec<MusicTrack>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT t.* FROM music_tracks t
                 LEFT JOIN music_lyrics l ON l.track_id = t.id
                 WHERE l.track_id IS NULL
                    OR (l.state = 'failed' AND l.updated_ms < ?1)
                 ORDER BY t.last_heard_ms DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![retry_before_ms, limit], Self::row_to_music_track)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    fn row_to_music_track(r: &rusqlite::Row) -> rusqlite::Result<MusicTrack> {
        Ok(MusicTrack {
            id: r.get("id")?,
            title: r.get("title")?,
            artist: r.get("artist")?,
            album: r.get("album")?,
            artwork_url: r.get("artwork_url")?,
            station: r.get("station")?,
            file_path: r.get("file_path")?,
            duration_seconds: r.get("duration_seconds")?,
            source_capture: r.get("source_capture")?,
            first_heard_ms: r.get("first_heard_ms")?,
            last_heard_ms: r.get("last_heard_ms")?,
            heard_count: r.get("heard_count")?,
        })
    }

    /// Insert a song, or fold a re-hearing (the same artist+title off any
    /// station) into the row that already owns it. Returns true when a NEW
    /// row was written; false means the song was already in the library, so
    /// the caller deletes the duplicate file it just cut.
    pub fn music_track_add(&self, t: &MusicTrack) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing: Option<String> = conn
            .query_row("SELECT id FROM music_tracks WHERE id = ?1", [&t.id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if existing.is_some() {
            conn.execute(
                "UPDATE music_tracks
                 SET last_heard_ms = MAX(last_heard_ms, ?2),
                     heard_count = heard_count + 1,
                     duration_seconds = CASE WHEN duration_seconds > 0
                                             THEN duration_seconds
                                             ELSE ?3 END
                 WHERE id = ?1",
                rusqlite::params![t.id, t.last_heard_ms, t.duration_seconds],
            )
            .map_err(|e| e.to_string())?;
            return Ok(false);
        }
        conn.execute(
            "INSERT INTO music_tracks
               (id, title, artist, album, artwork_url, station, file_path, duration_seconds,
                source_capture, first_heard_ms, last_heard_ms, heard_count)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            rusqlite::params![
                t.id,
                t.title,
                t.artist,
                t.album,
                t.artwork_url,
                t.station,
                t.file_path,
                t.duration_seconds,
                t.source_capture,
                t.first_heard_ms,
                t.last_heard_ms,
                t.heard_count,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Persist catalog enrichment so album grouping and cover URLs survive a restart.
    pub fn music_track_metadata_set(
        &self,
        id: &str,
        album: Option<&str>,
        artwork_url: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE music_tracks
             SET album = COALESCE(NULLIF(?2, ''), album),
                 artwork_url = COALESCE(NULLIF(?3, ''), artwork_url)
             WHERE id = ?1",
            rusqlite::params![id, album, artwork_url],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn music_track_delete(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM music_tracks WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM music_lyrics WHERE track_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM music_playlist_tracks WHERE track_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Playlists with their songs in the order they were added. Favorites is
    /// always listed first, even before the first heart.
    pub fn music_playlists_list(&self) -> Result<Vec<MusicPlaylist>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut out = vec![MusicPlaylist {
            id: FAVORITES_PLAYLIST.into(),
            name: "Favorites".into(),
            track_ids: vec![],
        }];
        let mut stmt = conn
            .prepare("SELECT id, name FROM music_playlists WHERE id <> ?1 ORDER BY created_ms, name")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([FAVORITES_PLAYLIST], |r| {
                Ok(MusicPlaylist { id: r.get(0)?, name: r.get(1)?, track_ids: vec![] })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        let mut stmt = conn
            .prepare(
                "SELECT playlist_id, track_id FROM music_playlist_tracks
                 WHERE track_id IN (SELECT id FROM music_tracks)
                 ORDER BY added_ms, rowid",
            )
            .map_err(|e| e.to_string())?;
        let links = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for link in links {
            let (pid, tid) = link.map_err(|e| e.to_string())?;
            if let Some(p) = out.iter_mut().find(|p| p.id == pid) {
                p.track_ids.push(tid);
            }
        }
        Ok(out)
    }

    pub fn music_playlist_create(&self, id: &str, name: &str, now_ms: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO music_playlists (id, name, created_ms) VALUES (?1, ?2, ?3)",
            rusqlite::params![id, name, now_ms],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Removes a playlist (never its songs). Favorites cannot be deleted.
    pub fn music_playlist_delete(&self, id: &str) -> Result<(), String> {
        if id == FAVORITES_PLAYLIST {
            return Err("Favorites cannot be deleted".into());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM music_playlist_tracks WHERE playlist_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM music_playlists WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Add (`on`) or remove one song; idempotent either way.
    pub fn music_playlist_track_set(
        &self,
        playlist_id: &str,
        track_id: &str,
        on: bool,
        now_ms: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if on {
            if playlist_id != FAVORITES_PLAYLIST {
                let exists: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM music_playlists WHERE id = ?1",
                        [playlist_id],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if exists == 0 {
                    return Err("playlist not found".into());
                }
            }
            conn.execute(
                "INSERT OR IGNORE INTO music_playlist_tracks (playlist_id, track_id, added_ms)
                 SELECT ?1, id, ?3 FROM music_tracks WHERE id = ?2",
                rusqlite::params![playlist_id, track_id, now_ms],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "DELETE FROM music_playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
                rusqlite::params![playlist_id, track_id],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Fold a removed duplicate's history into the row that is kept.
    pub fn music_track_absorb(
        &self,
        id: &str,
        heard_count: i64,
        first_heard_ms: i64,
        last_heard_ms: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE music_tracks
             SET heard_count = heard_count + ?2,
                 first_heard_ms = MIN(first_heard_ms, ?3),
                 last_heard_ms = MAX(last_heard_ms, ?4)
             WHERE id = ?1",
            rusqlite::params![id, heard_count, first_heard_ms, last_heard_ms],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Count one more airing of a song already in the library (the second
    /// time it is recorded). Never touches the file or the first-heard stamp.
    pub fn music_track_heard(&self, id: &str, heard_ms: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE music_tracks
             SET last_heard_ms = MAX(last_heard_ms, ?2), heard_count = heard_count + 1
             WHERE id = ?1",
            rusqlite::params![id, heard_ms],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Remember a capture's guide genre. Written once by the organizer, which
    /// is the only thing that resolves it, so a later pass (after the guide's
    /// ~1-day retention dropped the airing) still groups the capture.
    pub fn recordings_set_genre(&self, file_path: &str, genre: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE recordings SET genre = ?2 WHERE file_path = ?1",
            rusqlite::params![file_path, genre],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Stamp a capture's outcome. Separate from `recordings_upsert` because
    /// most call sites (reconcile, finalize, startup backfill) genuinely do
    /// not know the outcome and must not clobber a status the watcher set.
    pub fn recordings_mark_status(
        &self,
        file_path: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE recordings SET status = ?1, error = ?2 WHERE file_path = ?3",
            rusqlite::params![status, error, file_path],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Same, but never overrides an outcome already recorded: the startup
    /// backfill only speaks for captures whose session never indexed them.
    pub fn recordings_mark_status_if_unset(
        &self,
        file_path: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE recordings SET status = ?1, error = ?2
             WHERE file_path = ?3 AND (status IS NULL OR status = '')",
            rusqlite::params![status, error, file_path],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Point an existing row at its capture's new path. Everything else on
    /// the row — title, status, error — is preserved, which is why the
    /// organizer relocates rows instead of deleting and re-inserting them
    /// (`recordings_upsert` has no status/error arguments).
    pub fn recordings_move(&self, from: &str, to: &str, size_bytes: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE recordings SET file_path = ?2, size_bytes = ?3 WHERE file_path = ?1",
                rusqlite::params![from, to, size_bytes],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err(format!("no library row for {from}"));
        }
        Ok(())
    }

    /// Replace a row's show title (the library groups by it, so this is how
    /// two titles for one show — "Bull" and "Bull ION Plus" — become one
    /// tile).
    pub fn recordings_set_title(&self, file_path: &str, title: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE recordings SET title = ?2 WHERE file_path = ?1",
            rusqlite::params![file_path, title],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn recordings_delete(&self, file_path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM recordings WHERE file_path = ?1", [file_path])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn pref_get(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT value FROM prefs WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map([key], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        match rows.next() {
            Some(v) => Ok(Some(v.map_err(|e| e.to_string())?)),
            None => Ok(None),
        }
    }

    pub fn pref_set(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO prefs (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, value],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Remove a pref, so the deployment's value (or the shipped default) is the
    /// only answer left.
    ///
    /// A cleared setting must be ABSENT, not stored as `""`: a reader that
    /// treats a stored value as a choice would read the empty string as a
    /// deliberate answer, and `""` is not `"0"` to anything that compares text
    /// (bench 2026-11-14: clearing About's Live TV transcode switch left
    /// `chosenTranscode: false` behind, so the row said OFF while the box was
    /// transcoding, and the startup restore then pinned it off).
    pub fn pref_delete(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM prefs WHERE key = ?1", rusqlite::params![key])
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Map one `podcast_episodes` row (SELECT * column order).
fn podcast_episode_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PodcastEpisode> {
    Ok(PodcastEpisode {
        episode_id: r.get("episode_id")?,
        feed_url: r.get("feed_url")?,
        podcast_title: r.get("podcast_title")?,
        title: r.get("title")?,
        link: r.get("link")?,
        audio_url: r.get("audio_url")?,
        published: r.get("published")?,
        published_ms: r.get("published_ms")?,
        duration_seconds: r.get("duration_seconds")?,
        file_path: r.get("file_path")?,
        download_state: r.get("download_state")?,
        download_error: r.get("download_error")?,
        bytes: r.get("bytes")?,
        transcript_state: r.get("transcript_state")?,
        transcript_error: r.get("transcript_error")?,
        transcript_chars: r.get("transcript_chars")?,
        summary: r.get("summary")?,
        summary_model: r.get("summary_model")?,
        summarized_ms: r.get("summarized_ms")?,
        chapters: r
            .get::<_, Option<String>>("chapters")?
            .and_then(|raw| serde_json::from_str(&raw).ok()),
        chapters_ms: r.get("chapters_ms")?,
        wanted: r.get::<_, i64>("wanted")? != 0,
        requested: r.get::<_, i64>("requested")? != 0,
        updated_ms: r.get("updated_ms")?,
        topic: r.get("topic")?,
    })
}

/// Map one `feed_articles` row (SELECT * column order).
fn article_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeedArticle> {
    Ok(FeedArticle {
        article_id: r.get("article_id")?,
        feed_url: r.get("feed_url")?,
        provider: r.get("provider")?,
        category: r.get("category")?,
        title: r.get("title")?,
        topic: r.get("topic")?,
        title_local: r.get("title_local")?,
        link: r.get("link")?,
        published: r.get("published")?,
        published_ms: r.get("published_ms")?,
        excerpt: r.get("excerpt")?,
        content_html: r.get("content_html")?,
        fetched_ms: r.get("fetched_ms")?,
        image_url: r.get("image_url")?,
        author: r.get("author")?,
        tags: r.get("tags")?,
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct LibraryRecording {
    pub file_path: String,
    pub kind: String,
    pub title: Option<String>,
    pub channel: Option<String>,
    pub started_at: String,
    pub duration_seconds: Option<i64>,
    pub size_bytes: Option<i64>,
    pub container: Option<String>,
    /// 'completed' | 'failed' | 'interrupted'; None on legacy rows.
    pub status: Option<String>,
    /// Why a capture was marked failed/interrupted (short, human-readable).
    pub error: Option<String>,
    /// Guide genre resolved while the guide still had this airing.
    pub genre: Option<String>,
}

/// Id of the built-in playlist the heart button writes to.
pub const FAVORITES_PLAYLIST: &str = "favorites";

/// A named list of songs that may span any artists and albums.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicPlaylist {
    pub id: String,
    pub name: String,
    pub track_ids: Vec<String>,
}

/// The model's reading of one article or episode: what it is about, what can
/// be concluded from it (inference), intent, tone and checkable claims.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceAnalysis {
    pub source_kind: String,
    pub source_id: String,
    pub state: String,
    pub title: String,
    pub outlet: String,
    pub published_ms: i64,
    pub synopsis: String,
    pub conclusions: Vec<String>,
    pub intent: String,
    pub tone: String,
    pub claims: Vec<String>,
    pub model: Option<String>,
    pub error: Option<String>,
    pub updated_ms: i64,
}

/// The model's editorial read of one outlet. Inference, not fact: it carries
/// its own confidence, sample size and the headlines it rests on.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutletProfile {
    pub outlet: String,
    pub lean: String,
    pub sensationalism: String,
    pub sourcing: String,
    pub confidence: String,
    pub rationale: String,
    pub evidence: Vec<String>,
    pub sample_size: i64,
    pub model: Option<String>,
    pub generated_ms: i64,
}

/// One source an outlet contributed to the index (the outlet chart's
/// drill-down): what it was, when it ran, and how many distinct entities it
/// added. A bar is a count; this is what the count is made of.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutletSource {
    /// `article` (a subscribed RSS story) or `episode` (a transcribed podcast).
    pub source_kind: String,
    pub source_id: String,
    pub title: String,
    pub published_ms: i64,
    /// When the shell finished analysing it.
    pub analysed_ms: i64,
    /// Distinct entities this ONE piece put in the index.
    pub entities: i64,
}

/// A passage from another source that a verdict rests on.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCitation {
    pub source_kind: String,
    pub source_id: String,
    pub title: String,
    pub outlet: String,
    pub snippet: String,
    /// The article's own URL, or the podcast episode's page, resolved when the
    /// claim is read. `None` when the source is gone or carries no link.
    #[serde(default)]
    pub url: Option<String>,
}

/// The library's claim checks in one read, for the dashboard's scoreboard.
///
/// `unverified` is an ANSWER (nothing in this library addresses the claim),
/// not a failure, which is why it is counted beside the other two rather than
/// hidden. `pending_sources` is the other half: claims nothing has looked at
/// yet, which is work rather than a verdict.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCheckSummary {
    pub corroborated: i64,
    pub contradicted: i64,
    pub unverified: i64,
    /// Sources with at least one stored check.
    pub checked_sources: i64,
    /// Sources holding claims that no check has looked at yet.
    pub pending_sources: i64,
    /// Verdicts per UTC day for the last seven days, oldest first. Filled by
    /// `claim_check_trend` (the command composes the two reads).
    #[serde(default)]
    pub trend: Vec<ClaimDay>,
    /// Corroboration rate per outlet, filled by `claim_outlet_summary` (the
    /// command composes the reads, so the card costs one IPC).
    #[serde(default)]
    pub outlets: Vec<ClaimOutletRow>,
}

/// One day of the claims scoreboard's trend. An empty day is a real answer
/// (nothing was checked), so the chart draws a gap rather than a missing bar.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimDay {
    /// UTC midnight of the day, in ms.
    pub day_ms: i64,
    pub corroborated: i64,
    pub contradicted: i64,
    pub unverified: i64,
}

/// One outlet's checks, for the scoreboard's "which outlet held up?" list.
/// The rate is read off these three counts rather than stored: a percentage
/// whose denominator is not shown is a number nobody can check.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimOutletRow {
    pub outlet: String,
    pub corroborated: i64,
    pub contradicted: i64,
    pub unverified: i64,
}

/// One claim checked against the other sources the app holds.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimCheck {
    pub claim: String,
    pub verdict: String,
    pub rationale: String,
    pub citations: Vec<ClaimCitation>,
    pub model: Option<String>,
    pub generated_ms: i64,
}

/// One stored check with the source it came from, for the dashboard's verdict
/// drill-down: a pill's count opens into the claims and the citations that
/// produced it.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimVerdictRow {
    pub claim: String,
    pub verdict: String,
    pub rationale: String,
    pub citations: Vec<ClaimCitation>,
    pub source_kind: String,
    pub source_id: String,
    /// The checked source's own title/outlet (empty when the row is gone).
    pub source_title: String,
    pub outlet: String,
    /// Where that story can be opened (article link / episode page), so the
    /// claim's own origin is a link too, not only its citations.
    #[serde(default)]
    pub source_url: Option<String>,
    pub generated_ms: i64,
}

/// One appearance of an entity in a source.
#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityMention {
    pub entity_key: String,
    pub name: String,
    pub kind: String,
    /// Child category (`Automobile`), folded onto `entities::CATEGORIES`;
    /// empty when no label fitted (the entity groups under its kind).
    #[serde(default)]
    pub category: String,
    pub relation: String,
    pub by_whom: String,
    pub quote: String,
    pub stance: String,
    #[serde(default)]
    pub source_kind: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub source_title: String,
    #[serde(default)]
    pub outlet: String,
    #[serde(default)]
    pub published_ms: i64,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySummary {
    pub key: String,
    pub name: String,
    pub kind: String,
    /// Child category (`Automobile`); `''` when it was asked and no label
    /// fitted, `None` when nobody has asked yet (the backfill still will).
    #[serde(default)]
    pub category: Option<String>,
    pub mentions: i64,
    pub sources: i64,
    pub last_ms: i64,
    /// Mentions of this entity with no quote yet — the sentence the index
    /// shows. It is 0 for everything analysed since the prompt asked for one
    /// and non-zero for the library that predates it, which the quote backfill
    /// repairs a source at a time. The page shows it so a gap that is being
    /// worked through looks like one instead of looking like an empty dossier.
    #[serde(default)]
    pub unquoted: i64,
}

/// An entity gaining attention: distinct sources naming it in the recent
/// window, against the same-length window before it (home page's "rising
/// names").
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityMover {
    pub key: String,
    pub name: String,
    pub kind: String,
    /// Same three states as `EntitySummary::category`.
    #[serde(default)]
    pub category: Option<String>,
    /// Distinct sources naming it in the recent window.
    pub recent: i64,
    /// Distinct sources naming it in the window before that.
    pub previous: i64,
    /// Distinct sources naming it with each stance in the recent window. A
    /// source that carried no stance for the entity is not counted at all,
    /// so these do not have to sum to `recent`.
    #[serde(default)]
    pub positive: i64,
    #[serde(default)]
    pub negative: i64,
    #[serde(default)]
    pub neutral: i64,
    #[serde(default)]
    pub disputed: i64,
    pub last_ms: i64,
}

/// How much quote backfill is left (About → entities).
///
/// `missing` mentions sit in `sources` sources; `asked` of those have already
/// had their one model turn (`entity_quote_attempts`), and `last_ms` dates the
/// newest. A queue that is draining shows `asked` climbing; one the model
/// refuses shows `asked` stuck, which is the answer a bare "N missing" cannot
/// give.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityQuoteProgress {
    #[serde(default)]
    pub missing: i64,
    #[serde(default)]
    pub sources: i64,
    #[serde(default)]
    pub asked: i64,
    #[serde(default)]
    pub last_ms: i64,
}

/// Analyses the entity index could not finish (entities page).
///
/// A failed analysis is stored so its retry is not paid twice, and the source is
/// excluded from the index until the retry window passes — which is why a
/// stalled analyser reads as "an index with nothing new" instead of as an error
/// (bench 2026-11-04: the index sat at two sources for days while every turn
/// timed out on a model that was too slow). `failed` is how many sources are
/// parked RIGHT NOW, and the newest one's own `error` is what says why.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityAnalysisHealth {
    #[serde(default)]
    pub failed: i64,
    #[serde(default)]
    pub last_ms: i64,
    #[serde(default)]
    pub last_error: String,
    #[serde(default)]
    pub model: String,
    /// Sources the analyser FINISHED inside the same window — the other half of
    /// "has the queue moved at all?".
    #[serde(default)]
    pub analysed: i64,
    /// The newest finished analysis, EVER: a stalled analyser and a library with
    /// nothing new are indistinguishable without it.
    #[serde(default)]
    pub last_done_ms: i64,
}

/// How fast the entity index is growing, as a RATE.
///
/// A count says how much is indexed and a failure count says what is parked;
/// neither separates "the model is busy" from "there is nothing new to read".
/// Analyses finished per hour does, and it is the number that answers "is the
/// worker alive?" on a box where everything looks healthy (bench 2026-11-04).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityAnalysisThroughput {
    #[serde(default)]
    pub analysed: i64,
    /// The window, in hours (the caller's, rounded to one decimal).
    #[serde(default)]
    pub hours: f64,
    #[serde(default)]
    pub per_hour: f64,
}

/// The home page's entity briefing: what the library is talking about NOW.
///
/// The counts cover the WINDOW only, so "12 mentions · 5 sources" is a claim
/// about this week and not the whole library — the entity index is where the
/// lifetime numbers live.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityBriefing {
    pub window_days: i64,
    pub generated_ms: i64,
    pub entities: Vec<BriefingEntity>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingEntity {
    pub key: String,
    pub name: String,
    pub kind: String,
    /// Same three states as `EntitySummary::category`.
    pub category: Option<String>,
    pub mentions: i64,
    pub sources: i64,
    pub last_ms: i64,
    /// The newest mention of it per source, at most a handful.
    pub points: Vec<BriefingPoint>,
}

/// One thing that was said about (or by) an entity, from one source.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingPoint {
    /// `said` (the entity spoke), `about` (by somebody) or `mentioned`.
    pub relation: String,
    pub by_whom: String,
    /// Verbatim, or empty when the source carried no quotable sentence.
    pub quote: String,
    pub stance: String,
    pub source_kind: String,
    pub source_id: String,
    pub source_title: String,
    pub outlet: String,
    pub published_ms: i64,
    /// What the source itself is about — the stand-in for a missing quote.
    pub synopsis: String,
}

/// The first sentence of a synopsis, whitespace collapsed and length-capped:
/// a card line, not a paragraph.
pub fn first_sentence(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return flat;
    }
    let end = [". ", "? ", "! "]
        .iter()
        .filter_map(|p| flat.find(p).map(|i| i + 1))
        .min()
        .unwrap_or(flat.len());
    let sentence: String = flat.chars().take(end).collect();
    if sentence.chars().count() > 240 {
        return format!("{}…", sentence.chars().take(239).collect::<String>());
    }
    sentence
}

/// Machine-transcribed lyrics and the model's summary of one song.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicLyrics {
    pub track_id: String,
    /// `done`, `none` (instrumental / unusable) or `failed`.
    pub state: String,
    pub lyrics: String,
    pub summary: String,
    pub model: Option<String>,
    pub error: Option<String>,
    pub updated_ms: i64,
}

/// One song in the music library (radio capture → tagged song file).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicTrack {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    /// Persistent album-cover URL from catalog enrichment.
    pub artwork_url: Option<String>,
    /// Station the song was heard on (the capture's channel).
    pub station: Option<String>,
    pub file_path: String,
    pub duration_seconds: i64,
    pub source_capture: Option<String>,
    pub first_heard_ms: i64,
    pub last_heard_ms: i64,
    pub heard_count: i64,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ------------------------------------------------------------------
// Scanned channels (raw dvbv5-scan output — the tuner database the
// station-mapping workflow maps stations onto)
// ------------------------------------------------------------------

/// One service found by a dvbv5-scan. `id` is deterministic per
/// (rf channel, service id) so re-scans upsert instead of duplicating.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ScannedChannelRow {
    pub id: String,
    pub rf_channel: i32,
    pub frequency_hz: i64,
    pub service_id: i64,
    pub vchannel: Option<String>,
    pub service_name: Option<String>,
    pub adapter: String,
    pub scanned_at_ms: i64,
}

impl Store {
    /// Insert or update scanned channel rows (append mode).
    pub fn scanned_channels_upsert(&self, rows: &[ScannedChannelRow]) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for r in rows {
            conn.execute(
                "INSERT INTO scanned_channels
                   (id, rf_channel, frequency_hz, service_id, vchannel, service_name, adapter, scanned_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   rf_channel = excluded.rf_channel,
                   frequency_hz = excluded.frequency_hz,
                   service_id = excluded.service_id,
                   vchannel = excluded.vchannel,
                   service_name = excluded.service_name,
                   adapter = excluded.adapter,
                   scanned_at_ms = excluded.scanned_at_ms",
                rusqlite::params![
                    r.id, r.rf_channel, r.frequency_hz, r.service_id,
                    r.vchannel, r.service_name, r.adapter, r.scanned_at_ms
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(rows.len())
    }

    /// Wipe and insert (replace mode).
    pub fn scanned_channels_replace(&self, rows: &[ScannedChannelRow]) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM scanned_channels", [])
            .map_err(|e| e.to_string())?;
        for r in rows {
            conn.execute(
                "INSERT INTO scanned_channels
                   (id, rf_channel, frequency_hz, service_id, vchannel, service_name, adapter, scanned_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    r.id, r.rf_channel, r.frequency_hz, r.service_id,
                    r.vchannel, r.service_name, r.adapter, r.scanned_at_ms
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(rows.len())
    }

    /// All scanned channels, rf order.
    pub fn scanned_channels_list(&self) -> Result<Vec<ScannedChannelRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, rf_channel, frequency_hz, service_id, vchannel, service_name, adapter, scanned_at_ms
                 FROM scanned_channels ORDER BY rf_channel, service_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ScannedChannelRow {
                    id: r.get(0)?,
                    rf_channel: r.get(1)?,
                    frequency_hz: r.get(2)?,
                    service_id: r.get(3)?,
                    vchannel: r.get(4)?,
                    service_name: r.get(5)?,
                    adapter: r.get(6)?,
                    scanned_at_ms: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, rusqlite::Error>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }
}

// ------------------------------------------------------------------
// Station mappings (broadcast/OTA channel → station + play URL)
// ------------------------------------------------------------------

/// One broadcast channel mapping, previously served by thedoreyclient's
/// tuner database. Merged into the EPG flow so starred broadcast stations
/// resolve play URLs exactly as before.
#[derive(Debug, Clone, serde::Serialize)]
pub struct StationMapping {
    pub scanned_channel_id: String,
    pub station_id: String,
    pub channel_url: String,
    pub channel_name: Option<String>,
    pub confidence: String,
    pub created_at_ms: i64,
}

/// One OTA radio station found by an RTL-SDR sweep (the radio twin of
/// `ScannedChannelRow`). Keyed by frequency — a frequency IS the station.
/// One HD Radio subchannel of a scanned carrier (HD2+, mirroring
/// `ota_radio_hd_programs`). Same camelCase wire contract as
/// `OtaRadioStation`: the UI joins these onto their parent row by frequency.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HdSubchannel {
    /// Carrier frequency in kHz — joins the parent `OtaRadioStation`.
    pub frequency_khz: i64,
    /// nrsc5 program number: 1 = HD2, 2 = HD3, 3 = HD4.
    pub program: u32,
    /// SIS program type the probe reported ("Rock", "Foreign Language").
    pub format: Option<String>,
}

/// camelCase at the wire to match the radio feature's TS contract
/// (OtaRadioStation in native-media.service.ts) and the hand-mapped camel
/// scan-status payload — without this the UI read `frequencyKhz: undefined`
/// and rendered NaN for every station.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaRadioStation {
    /// Channel frequency in kHz (e.g. 101100 = 101.1 MHz FM). Integer key:
    /// 10 kHz steps cover every FM assignment with no float keys.
    pub frequency_khz: i64,
    /// Display name: manual rename, else first RDS PS, else null.
    pub name: Option<String>,
    /// Last RDS Program Service string read (8 chars on real stations).
    pub rds_ps: Option<String>,
    /// 0–100-ish quality score from the scan; list ordering + viability.
    pub signal_score: i64,
    /// Station broadcasts an HD Radio (IBOC) digital signal — probed with
    /// nrsc5 during the scan; enables digital tuning in the UI.
    pub hd: bool,
    /// Caption language for this station's speech-to-text: None/'en' = the
    /// deployment default (verbatim English, English-only model);
    /// 'translate' = auto-detect and translate into English captions;
    /// 'auto' = verbatim captions in whichever language is spoken; or a
    /// pinned ISO-639 code. Passed straight to radio_stt.py's --lang.
    pub lang: Option<String>,
    /// 'fm' for now; AM would add a second demod path.
    pub band: String,
    pub created_at_ms: i64,
    pub last_seen_at_ms: i64,
}

impl Store {
    /// Insert or update a mapping for a scanned channel.
    pub fn station_mapping_put(
        &self,
        scanned_channel_id: &str,
        station_id: &str,
        channel_url: &str,
        channel_name: Option<&str>,
        confidence: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO station_mappings
               (scanned_channel_id, station_id, channel_url, channel_name, confidence, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(scanned_channel_id) DO UPDATE SET
               station_id = excluded.station_id,
               channel_url = excluded.channel_url,
               channel_name = excluded.channel_name,
               confidence = excluded.confidence",
            rusqlite::params![
                scanned_channel_id,
                station_id,
                channel_url,
                channel_name,
                confidence,
                now_ms()
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// All mappings, oldest first (matches the old jar's listing order).
    pub fn station_mappings_list(&self) -> Result<Vec<StationMapping>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT scanned_channel_id, station_id, channel_url, channel_name,
                        confidence, created_at_ms
                 FROM station_mappings ORDER BY created_at_ms ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(StationMapping {
                    scanned_channel_id: r.get(0)?,
                    station_id: r.get(1)?,
                    channel_url: r.get(2)?,
                    channel_name: r.get(3)?,
                    confidence: r.get(4)?,
                    created_at_ms: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    pub fn station_mapping_delete(&self, station_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM station_mappings WHERE station_id = ?1",
            [station_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --------------------------------------------------------------
    // OTA radio stations (RTL-SDR scan results — the radio twin of
    // scanned_channels/station_mappings for broadcast TV)
    // --------------------------------------------------------------

    /// Insert or update OTA radio stations found by a scan. Upsert keyed by
    /// frequency so re-scans refresh signal/RDS data instead of duplicating;
    /// a manual `name` is preserved (scan writes only when name IS NULL).
    pub fn ota_radio_stations_upsert(&self, rows: &[OtaRadioStation]) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for r in rows {
            conn.execute(
                "INSERT INTO ota_radio_stations
                   (frequency_khz, name, rds_ps, signal_score, band, created_at_ms, last_seen_at_ms, hd, lang)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(frequency_khz) DO UPDATE SET
                   rds_ps = COALESCE(excluded.rds_ps, rds_ps),
                   -- Manual renames win; a name that is merely last scan's
                   -- RDS string yields to the new one (a digital SIS name is
                   -- often fresher: 94.5's RDS still said KOOL after it
                   -- became BIG 94.5).
                   name = CASE
                     WHEN ota_radio_stations.name IS NULL THEN excluded.name
                     WHEN ota_radio_stations.name = ota_radio_stations.rds_ps
                       THEN COALESCE(excluded.name, ota_radio_stations.name)
                     ELSE ota_radio_stations.name END,
                   signal_score = excluded.signal_score,
                   hd = excluded.hd,
                   lang = COALESCE(ota_radio_stations.lang, excluded.lang),
                   last_seen_at_ms = excluded.last_seen_at_ms",
                rusqlite::params![
                    r.frequency_khz, r.name, r.rds_ps, r.signal_score,
                    r.band, r.created_at_ms, r.last_seen_at_ms, r.hd as i64, r.lang
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(rows.len())
    }

    /// All saved OTA radio stations, strongest first.
    pub fn ota_radio_stations_list(&self) -> Result<Vec<OtaRadioStation>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT frequency_khz, name, rds_ps, signal_score, band,
                        created_at_ms, last_seen_at_ms, hd, lang
                 FROM ota_radio_stations ORDER BY signal_score DESC, frequency_khz ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(OtaRadioStation {
                    frequency_khz: r.get(0)?,
                    name: r.get(1)?,
                    rds_ps: r.get(2)?,
                    signal_score: r.get(3)?,
                    band: r.get(4)?,
                    created_at_ms: r.get(5)?,
                    last_seen_at_ms: r.get(6)?,
                    hd: r.get::<_, i64>(7).unwrap_or(0) != 0,
                    lang: r.get(8).ok().flatten(),
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Replace a carrier's HD subchannel rows (HD2+) wholesale: a scan is the
    /// authority on what the mux carries, so a re-scan that finds fewer
    /// programs must drop the stale ones instead of leaving ghosts.
    pub fn ota_radio_hd_programs_replace(
        &self,
        frequency_khz: i64,
        programs: &[(u32, Option<String>)],
    ) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM ota_radio_hd_programs WHERE frequency_khz = ?1",
            [frequency_khz],
        )
        .map_err(|e| e.to_string())?;
        for (program, format) in programs {
            tx.execute(
                "INSERT INTO ota_radio_hd_programs (frequency_khz, program, format)
                 VALUES (?1, ?2, ?3)",
                rusqlite::params![frequency_khz, *program as i64, format],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(programs.len())
    }

    /// Every stored HD subchannel, stations grouped by frequency then program.
    pub fn ota_radio_hd_programs_list(&self) -> Result<Vec<HdSubchannel>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT frequency_khz, program, format FROM ota_radio_hd_programs
                 ORDER BY frequency_khz ASC, program ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(HdSubchannel {
                    frequency_khz: r.get(0)?,
                    program: r.get::<_, i64>(1)? as u32,
                    format: r.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Set (or clear — None resets to the deployment default) a station's
    /// caption language. Returns false when the frequency is not in the table.
    pub fn ota_radio_station_lang_set(
        &self,
        frequency_khz: i64,
        lang: Option<&str>,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE ota_radio_stations SET lang = ?2 WHERE frequency_khz = ?1",
                rusqlite::params![frequency_khz, lang],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    /// Rename a station (manual label wins over future RDS reads).
    /// Returns false when the frequency is not in the table.
    pub fn ota_radio_station_rename(&self, frequency_khz: i64, name: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE ota_radio_stations SET name = ?2 WHERE frequency_khz = ?1",
                rusqlite::params![frequency_khz, name],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    pub fn ota_radio_station_delete(&self, frequency_khz: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM ota_radio_stations WHERE frequency_khz = ?1",
            [frequency_khz],
        )
        .map_err(|e| e.to_string())?;
        // The subchannel rows have no life of their own (no station → no
        // tuning target), so they go with it.
        conn.execute(
            "DELETE FROM ota_radio_hd_programs WHERE frequency_khz = ?1",
            [frequency_khz],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Manual station logos (a right-clicked now-playing artwork the user
    /// promoted to "the station's logo"). Stored in the prefs KV as
    /// `radio_ota_logo:<khz>` → absolute image path, so a scan upsert can
    /// never clobber them via the stations table.
    fn ota_radio_logo_key(frequency_khz: i64) -> String {
        format!("radio_ota_logo:{frequency_khz}")
    }

    /// Every manual logo, as (frequency khz, absolute image path) pairs.
    pub fn ota_radio_logos_all(&self) -> Result<Vec<(i64, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM prefs WHERE key LIKE 'radio_ota_logo:%'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let key: String = r.get(0)?;
                let path: String = r.get(1)?;
                let khz = key
                    .rsplit(':')
                    .next()
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0);
                Ok((khz, path))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows.into_iter().filter(|(k, _)| *k > 0).collect())
    }

    /// Pin (or replace) a station's manual logo.
    pub fn ota_radio_logo_set(&self, frequency_khz: i64, path: &str) -> Result<(), String> {
        self.pref_set(&Self::ota_radio_logo_key(frequency_khz), path)
    }

    /// Index a finished media file from outside the DVR engine (radio /
    /// timeshift / live-session captures). Same insert the dvr_complete path
    /// uses, keyed by absolute file path.
    #[allow(clippy::too_many_arguments)]
    /// Set of indexed recording file paths — reconcile's membership check
    /// (which capture files exist on disk but have no library row).
    pub fn recordings_paths(&self) -> Result<std::collections::HashSet<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT file_path FROM recordings")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn recordings_upsert(
        &self,
        file_path: &str,
        kind: &str,
        title: Option<&str>,
        channel: Option<&str>,
        started_at: &str,
        duration_seconds: i64,
        size_bytes: i64,
        container: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO recordings
               (file_path, kind, title, channel, started_at, duration_seconds, size_bytes, container)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(file_path) DO UPDATE SET
               size_bytes = excluded.size_bytes,
               duration_seconds = excluded.duration_seconds",
            rusqlite::params![
                file_path,
                kind,
                title.map(Self::normalize_capture_title),
                channel,
                started_at,
                duration_seconds,
                size_bytes,
                container
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The measured split: one show, three spellings, one title going forward.
    #[test]
    fn one_show_writes_one_title() {
        let n = Store::normalize_capture_title;
        // The hint the web scheduler mints when the channel IS the show.
        assert_eq!(n("Duck Dynasty__Duck Dynasty"), "Duck Dynasty");
        // The file-name path (single underscores, no channel field).
        assert_eq!(n("Duck_Dynasty"), "Duck Dynasty");
        assert_eq!(n("  Duck   Dynasty  "), "Duck Dynasty");
        // Structure survives: show / episode / channel are still three fields.
        assert_eq!(
            n("Deadly_60_S7__Ep_8__BBC_Earth"),
            "Deadly 60 S7__Ep 8__BBC Earth"
        );
        // A channel that merely STARTS with the show's name is two real fields.
        assert_eq!(
            n("The Rifleman__The Rifleman Grit Xtra"),
            "The Rifleman__The Rifleman Grit Xtra"
        );
        // A show title that itself names its channel word-for-word (case and
        // punctuation aside) is still a repeat.
        assert_eq!(n("Bull__BULL"), "Bull");
        assert_eq!(n("Blue Bloods__Blue Bloods__ION Plus"), "Blue Bloods__ION Plus");
        // Nothing to normalize, and nothing to lose.
        assert_eq!(n("Bull ION Plus"), "Bull ION Plus");
        assert_eq!(n("KTVU"), "KTVU");
        assert_eq!(n(""), "");
    }

    #[test]
    fn a_written_row_carries_the_normalized_title() {
        let dir = test_dir("title-convention");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        store
            .recordings_upsert(
                "/tmp/Duck_Dynasty_1791429916470.mp4",
                "iptv",
                Some("Duck_Dynasty"),
                Some("Duck Dynasty"),
                "2026-10-20T12:00:00Z",
                60,
                1,
                "mp4",
            )
            .unwrap();
        store
            .recordings_upsert(
                "/tmp/Duck_Dynasty_two_1791429916471.mp4",
                "iptv",
                Some("Duck Dynasty__Duck Dynasty"),
                Some("Duck Dynasty"),
                "2026-10-20T12:00:00Z",
                60,
                1,
                "mp4",
            )
            .unwrap();
        let titles: Vec<String> = store
            .recordings_list(10)
            .unwrap()
            .into_iter()
            .map(|r| r.title.unwrap_or_default())
            .collect();
        assert_eq!(titles, vec!["Duck Dynasty", "Duck Dynasty"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Unique per-process/per-test temp dir so parallel test binaries and
    /// repeated runs never share a store file.
    fn test_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-store-test-{tag}-{}-{}",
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

    fn test_store(tag: &str) -> (std::path::PathBuf, Store) {
        let dir = test_dir(tag);
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
        (dir, store)
    }

    /// A library indexed before the pipeline wrote its own title convention
    /// keeps its split — bench 2026-11-10 had three `Duck Dynasty` groups —
    /// because `normalize_capture_title` only guards NEW writes. Opening the
    /// store re-titles what is already there, ONCE: the normalizer is a fixed
    /// point, so the second open rewrites nothing.
    #[test]
    fn an_older_library_is_re_titled_once_when_it_opens() {
        let (dir, store) = test_store("title-backfill");
        {
            let conn = store.conn.lock().unwrap();
            for (path, title) in [
                ("/r/a.mp4", "Duck Dynasty__Duck Dynasty"),
                ("/r/b.mp4", "Duck_Dynasty"),
                ("/r/c.mp4", "The_Rifleman__The Rifleman Grit Xtra"),
                ("/r/d.mp4", "Bull__ION Plus"),
            ] {
                conn.execute(
                    "INSERT INTO recordings (file_path, kind, title, started_at) \
                     VALUES (?1, 'live', ?2, '2026-11-10T00:00:00Z')",
                    rusqlite::params![path, title],
                )
                .unwrap();
            }
        }
        drop(store);
        let reopened = Store::open(&dir.join("test.sqlite")).expect("reopen");
        {
            let conn = reopened.conn.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT title FROM recordings ORDER BY file_path")
                .unwrap();
            let titles = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert_eq!(
                titles,
                vec![
                    "Duck Dynasty",
                    "Duck Dynasty",
                    "The Rifleman__The Rifleman Grit Xtra",
                    "Bull__ION Plus",
                ],
                "an old library must group one show into one title, and leave \
                 real fields (`Grit Xtra`) alone"
            );
        }
        drop(reopened);
        let again = Store::open(&dir.join("test.sqlite")).expect("reopen twice");
        let conn = again.conn.lock().unwrap();
        assert_eq!(
            normalize_stored_titles(&conn).expect("second sweep"),
            0,
            "a second sweep must rewrite nothing"
        );
    }

    /// The quote backfill's queue is filtered by MEDIA TYPE, so a kind the user
    /// switched off in About must not be returned — the whole point of the
    /// filter is that the worker never spends a model turn on it.
    #[test]
    fn the_quote_queue_only_names_the_kinds_it_was_given() {
        let (dir, store) = test_store("quote-kinds");
        let now = 1_800_000_000_000i64;
        for (kind, id) in [("article", "a1"), ("episode", "e1")] {
            let a = SourceAnalysis {
                source_kind: kind.into(),
                source_id: id.into(),
                state: "done".into(),
                published_ms: now,
                ..Default::default()
            };
            let m = EntityMention {
                entity_key: "jane doe".into(),
                name: "Jane Doe".into(),
                kind: "person".into(),
                relation: "mentioned".into(),
                quote: String::new(),
                source_kind: kind.into(),
                source_id: id.into(),
                published_ms: now,
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[m]).unwrap();
        }

        let all = store
            .entity_sources_missing_quote(1, &["episode", "article"], now - 1, 0, 10)
            .unwrap();
        let mut kinds = all.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>();
        kinds.sort();
        assert_eq!(kinds, vec!["article", "episode"]);

        // One kind off: the other one is the only thing that may be asked.
        assert_eq!(
            store
                .entity_sources_missing_quote(1, &["episode"], now - 1, 0, 10)
                .unwrap(),
            vec![("episode".to_string(), "e1".to_string())]
        );

        // A failed attempt and a fresh one are the same as far as the stamp is
        // concerned: only an attempt OLDER than the retry window comes back.
        store.entity_quote_attempt_set(1, "episode", "e1", now).unwrap();
        assert!(store
            .entity_sources_missing_quote(1, &["episode"], now - 1, now - 1, 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .entity_sources_missing_quote(1, &["episode"], now - 1, now + 1, 10)
                .unwrap()
                .len(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The entity list reports how many of an entity's mentions have no quote,
    /// which is how the page can say a dossier is waiting on the backfill
    /// instead of showing an unexplained synopsis.
    #[test]
    fn the_entity_list_counts_the_mentions_with_no_quote() {
        let (dir, store) = test_store("entity-unquoted");
        let now = 1_800_000_000_000i64;
        for (id, quote) in [("a1", "The bridge reopens in March."), ("a2", "")] {
            let a = SourceAnalysis {
                source_kind: "article".into(),
                source_id: id.into(),
                state: "done".into(),
                published_ms: now,
                ..Default::default()
            };
            let m = EntityMention {
                entity_key: "mayor".into(),
                name: "Mayor".into(),
                kind: "person".into(),
                relation: "mentioned".into(),
                quote: quote.into(),
                source_kind: "article".into(),
                source_id: id.into(),
                published_ms: now,
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[m]).unwrap();
        }

        let rows = store.entities_list(1, "", 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].mentions, 2);
        assert_eq!(rows[0].sources, 2);
        assert_eq!(rows[0].unquoted, 1);

        // A library that is fully quoted reports zero, not a null or a count.
        let clean = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "a3".into(),
            state: "done".into(),
            published_ms: now,
            ..Default::default()
        };
        let quoted = EntityMention {
            entity_key: "governor".into(),
            name: "Governor".into(),
            kind: "person".into(),
            relation: "said".into(),
            quote: "I never said that.".into(),
            source_kind: "article".into(),
            source_id: "a3".into(),
            published_ms: now,
            ..Default::default()
        };
        store.source_analysis_put(1, &clean, &[quoted]).unwrap();
        let rows = store.entities_list(1, "governor", 10).unwrap();
        assert_eq!(rows[0].unquoted, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A bare number stored by an older build is swept once at open: the ingest
    /// rule only guards NEW material, and `entities_list` aggregates mentions,
    /// so a dossier for `2027` survives every restart otherwise.
    #[test]
    fn opening_the_store_drops_a_number_stored_as_an_entity() {
        let (dir, store) = test_store("entity-numeric");
        let now = 1_800_000_000_000i64;
        for name in ["2027", "Porsche 911"] {
            let a = SourceAnalysis {
                source_kind: "article".into(),
                source_id: format!("a-{name}"),
                state: "done".into(),
                published_ms: now,
                ..Default::default()
            };
            let m = EntityMention {
                entity_key: name.to_lowercase(),
                name: name.into(),
                kind: "thing".into(),
                relation: "mentioned".into(),
                quote: "A sentence about it.".into(),
                source_kind: "article".into(),
                source_id: format!("a-{name}"),
                published_ms: now,
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[m]).unwrap();
        }
        assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);

        // Re-open the same file: the migration runs, the year goes, the car stays.
        drop(store);
        let db = dir.join("test.sqlite");
        let reopened = Store::open(&db).unwrap();
        let rows = reopened.entities_list(1, "", 10).unwrap();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].name, "Porsche 911");

        // Idempotent: a second open finds nothing to drop.
        drop(reopened);
        assert_eq!(Store::open(&db).unwrap().entities_list(1, "", 10).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// "Rising" is a COMPARISON, not a ranking: a name that dominated last month
    /// and one that just started appearing read identically inside one window.
    #[test]
    fn entity_movers_compare_this_window_with_the_one_before() {
        let (dir, store) = test_store("entity-movers");
        let now = 1_800_000_000_000i64;
        let week = 7 * 24 * 3600 * 1000i64;
        let mut put = |id: &str, key: &str, name: &str, published: i64| {
            let a = SourceAnalysis {
                source_kind: "article".into(),
                source_id: id.into(),
                state: "done".into(),
                published_ms: published,
                ..Default::default()
            };
            let m = EntityMention {
                entity_key: key.into(),
                name: name.into(),
                kind: "thing".into(),
                relation: "mentioned".into(),
                source_kind: "article".into(),
                source_id: id.into(),
                published_ms: published,
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[m]).unwrap();
        };
        // Honda: three sources now against one before — the biggest gain.
        put("h1", "honda", "Honda Passport", now);
        put("h2", "honda", "Honda Passport", now - 3_600_000);
        put("h3", "honda", "Honda Passport", now - 7_200_000);
        put("h4", "honda", "Honda Passport", now - 8 * 24 * 3600 * 1000);
        // One more source this week, with a stance the card shows.
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: "h5".into(),
                    state: "done".into(),
                    published_ms: now,
                    ..Default::default()
                },
                &[EntityMention {
                    entity_key: "honda".into(),
                    name: "Honda Passport".into(),
                    kind: "thing".into(),
                    relation: "mentioned".into(),
                    stance: "positive".into(),
                    source_kind: "article".into(),
                    source_id: "h5".into(),
                    published_ms: now,
                    ..Default::default()
                }],
            )
            .unwrap();
        // Acme: new this week, with a smaller reach than Honda's.
        put("a1", "acme", "Acme Corp", now);
        put("a2", "acme", "Acme Corp", now - 3_600_000);
        // Civic: falling, so it is not a riser at all.
        put("c1", "civic", "Honda Civic", now);
        put("c2", "civic", "Honda Civic", now - 8 * 24 * 3600 * 1000);
        put("c3", "civic", "Honda Civic", now - 9 * 24 * 3600 * 1000);
        put("c4", "civic", "Honda Civic", now - 10 * 24 * 3600 * 1000);
        // Another profile's attention is not this profile's.
        store
            .source_analysis_put(
                2,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: "p2".into(),
                    state: "done".into(),
                    published_ms: now,
                    ..Default::default()
                },
                &[EntityMention {
                    entity_key: "other".into(),
                    name: "Other".into(),
                    kind: "thing".into(),
                    relation: "mentioned".into(),
                    source_kind: "article".into(),
                    source_id: "p2".into(),
                    published_ms: now,
                    ..Default::default()
                }],
            )
            .unwrap();

        let movers = store.entity_movers(1, week, now, 10).unwrap();
        assert_eq!(
            movers
                .iter()
                .map(|m| (m.key.as_str(), m.recent, m.previous, m.positive))
                .collect::<Vec<_>>(),
            vec![("honda", 4, 1, 1), ("acme", 2, 0, 0)]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// About says how much quote backfill is left, and the `asked` count only
    /// covers sources that still HAVE a mention with no quote — an attempt on a
    /// source the window no longer holds would otherwise read as progress.
    #[test]
    fn the_quote_progress_counts_only_sources_still_waiting() {
        let (dir, store) = test_store("entity-quote-progress");
        let now = 1_800_000_000_000i64;
        let mut put = |id: &str, published: i64| {
            let a = SourceAnalysis {
                source_kind: "article".into(),
                source_id: id.into(),
                state: "done".into(),
                published_ms: published,
                ..Default::default()
            };
            let m = EntityMention {
                entity_key: "mayor".into(),
                name: "Mayor".into(),
                kind: "person".into(),
                relation: "mentioned".into(),
                quote: String::new(),
                source_kind: "article".into(),
                source_id: id.into(),
                published_ms: published,
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[m]).unwrap();
        };
        put("a1", now);
        put("a2", now);
        put("old", now - 40 * 24 * 3600 * 1000);

        let window = now - 30 * 24 * 3600 * 1000;
        let before = store.entity_quote_progress(1, window).unwrap();
        assert_eq!((before.missing, before.sources, before.asked), (2, 2, 0));

        // One asked (in the window), one asked long ago and outside it.
        store.entity_quote_attempt_set(1, "article", "a1", now).unwrap();
        store.entity_quote_attempt_set(1, "article", "old", now).unwrap();
        let after = store.entity_quote_progress(1, window).unwrap();
        assert_eq!((after.missing, after.sources, after.asked), (2, 2, 1));
        assert_eq!(after.last_ms, now);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pill's count opens into the claims and citations behind it, and only
    /// that verdict's rows come back.
    #[test]
    fn claim_verdict_list_returns_the_citations_behind_a_pill() {
        let (dir, store) = test_store("claim-list");
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: "a1".into(),
                    state: "done".into(),
                    title: "First drive".into(),
                    outlet: "Car and Driver".into(),
                    claims: vec!["The Passport is roomy.".into()],
                    ..Default::default()
                },
                &[],
            )
            .unwrap();
        for (verdict, claim, snippet) in [
            ("corroborated", "The Passport is roomy.", "roomy cabin"),
            ("contradicted", "It seats four.", "seats seven"),
        ] {
            store
                .claim_check_put(
                    1,
                    "article",
                    "a1",
                    &ClaimCheck {
                        claim: claim.into(),
                        verdict: verdict.into(),
                        rationale: format!("{verdict} by another source"),
                        citations: vec![ClaimCitation {
                            source_kind: "article".into(),
                            source_id: "a2".into(),
                            title: "Second drive".into(),
                            outlet: "Motor Trend".into(),
                            snippet: snippet.into(),
                            url: None,
                        }],
                        generated_ms: 5,
                        ..Default::default()
                    },
                )
                .unwrap();
        }

        // Both sides of the drill-down have a page to open: the checked story
        // and the story that backed the verdict.
        for (id, link) in [
            ("a1", "https://example.test/first"),
            ("a2", "https://example.test/second"),
        ] {
            store
                .conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO feed_articles (profile_id, article_id, feed_url, provider,
                       category, title, link, published_ms, fetched_ms)
                     VALUES (1, ?1, 'https://feed.test/rss', 'Feed', 'News', 'Story', ?2, 1, 1)",
                    rusqlite::params![id, link],
                )
                .unwrap();
        }

        let rows = store.claim_checks_list(1, "corroborated", 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].claim, "The Passport is roomy.");
        assert_eq!(rows[0].source_title, "First drive");
        assert_eq!(rows[0].outlet, "Car and Driver");
        assert_eq!(rows[0].citations[0].outlet, "Motor Trend");
        assert_eq!(rows[0].citations[0].snippet, "roomy cabin");
        assert_eq!(rows[0].source_url.as_deref(), Some("https://example.test/first"));
        assert_eq!(
            rows[0].citations[0].url.as_deref(),
            Some("https://example.test/second")
        );
        assert!(store.claim_checks_list(1, "unverified", 10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The scoreboard's per-outlet list rates each outlet on its OWN checks,
    /// groups spellings case-insensitively, and leaves unnamed sources out.
    #[test]
    fn claim_outlet_summary_rates_each_outlet() {
        let (dir, store) = test_store("claim-outlets");
        let put = |id: &str, outlet: &str, checks: &[(&str, &str)]| {
            store
                .source_analysis_put(
                    1,
                    &SourceAnalysis {
                        source_kind: "article".into(),
                        source_id: id.into(),
                        state: "done".into(),
                        title: format!("{outlet} story"),
                        outlet: outlet.into(),
                        ..Default::default()
                    },
                    &[],
                )
                .unwrap();
            for (claim, verdict) in checks {
                store
                    .claim_check_put(
                        1,
                        "article",
                        id,
                        &ClaimCheck {
                            claim: claim.to_string(),
                            verdict: verdict.to_string(),
                            generated_ms: 5,
                            ..Default::default()
                        },
                    )
                    .unwrap();
            }
        };
        put("d1", "Daily", &[("a", "corroborated"), ("b", "unverified")]);
        // The same outlet under another spelling is one row, not two.
        put("d2", "daily", &[("c", "contradicted")]);
        put("w1", "Weekly", &[("d", "corroborated")]);
        // A source nothing names cannot be rated.
        put("anon", "", &[("e", "corroborated")]);

        let rows = store.claim_outlet_summary(1, 8).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].outlet, "Daily");
        assert_eq!(
            (rows[0].corroborated, rows[0].contradicted, rows[0].unverified),
            (1, 1, 1)
        );
        assert_eq!(
            (rows[1].outlet.as_str(), rows[1].corroborated, rows[1].contradicted),
            ("Weekly", 1, 0)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The dashboard's claims scoreboard counts verdicts and names the sources
    /// nothing has checked yet — "unverified" is an answer, not a failure.
    #[test]
    fn claim_summary_counts_verdicts_and_unchecked_sources() {
        let (dir, store) = test_store("claim-summary");
        let now = 1_794_000_000_000i64;
        let with_claims = |id: &str, claims: &[&str]| SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            claims: claims.iter().map(|c| c.to_string()).collect(),
            ..Default::default()
        };
        store
            .source_analysis_put(1, &with_claims("a1", &["one", "two"]), &[])
            .unwrap();
        store
            .source_analysis_put(1, &with_claims("a2", &["three"]), &[])
            .unwrap();
        // A source with no claims is not "pending": there is nothing to check.
        store
            .source_analysis_put(
                1,
                &SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: "a3".into(),
                    state: "done".into(),
                    ..Default::default()
                },
                &[],
            )
            .unwrap();
        for (claim, verdict) in [("one", "corroborated"), ("two", "unverified")] {
            store
                .claim_check_put(
                    1,
                    "article",
                    "a1",
                    &ClaimCheck {
                        claim: claim.into(),
                        verdict: verdict.into(),
                        generated_ms: now,
                        ..Default::default()
                    },
                )
                .unwrap();
        }

        let summary = store.claim_check_summary(1).unwrap();
        assert_eq!(
            (summary.corroborated, summary.contradicted, summary.unverified),
            (1, 0, 1)
        );
        assert_eq!(summary.checked_sources, 1);
        assert_eq!(summary.pending_sources, 1);
        // Another profile has neither checks nor a queue of its own.
        assert_eq!(store.claim_check_summary(2).unwrap().pending_sources, 0);
        // The trend zero-fills every day and files today's checks in the last.
        let trend = store.claim_check_trend(1, now).unwrap();
        assert_eq!(trend.len(), 7);
        assert_eq!(trend[6].corroborated, 1);
        assert_eq!(trend[6].unverified, 1);
        assert_eq!(trend[0].corroborated, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The page lists the outlets BELOW the profiling threshold too: three
    /// profiles beside a library of hundreds of sources read as "three sources
    /// processed" until the count each profile is measured against was visible.
    #[test]
    fn outlet_coverage_counts_every_outlet_and_flags_the_profiled_ones() {
        let (dir, store) = test_store("outlet-coverage");
        let article = |id: &str, outlet: &str| SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            title: format!("Story {id}"),
            outlet: outlet.into(),
            ..Default::default()
        };
        for i in 0..7 {
            store
                .source_analysis_put(1, &article(&format!("a{i}"), "Daily"), &[])
                .unwrap();
        }
        for i in 0..2 {
            store
                .source_analysis_put(1, &article(&format!("b{i}"), "Weekly"), &[])
                .unwrap();
        }
        for i in 0..3 {
            store
                .source_analysis_put(1, &article(&format!("c{i}"), "Monthly"), &[])
                .unwrap();
        }
        // Another profile's analyses are not this profile's coverage.
        store
            .source_analysis_put(2, &article("p2", "Other"), &[])
            .unwrap();
        store
            .outlet_profile_put(
                1,
                &OutletProfile {
                    outlet: "Daily".into(),
                    lean: "center".into(),
                    sensationalism: "low".into(),
                    sourcing: "strong".into(),
                    confidence: "low".into(),
                    rationale: "Plain reporting.".into(),
                    evidence: vec!["Story a0".into()],
                    sample_size: 7,
                    model: Some("m".into()),
                    generated_ms: 1,
                },
            )
            .unwrap();

        let rows = store.outlet_coverage(1).unwrap();
        let got: Vec<(&str, i64, bool)> = rows
            .iter()
            .map(|(outlet, n, profiled)| (outlet.as_str(), *n, *profiled))
            .collect();
        assert_eq!(
            got,
            vec![("Daily", 7, true), ("Monthly", 3, false), ("Weekly", 2, false)]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A bar is a count; the drill-down names what the count is made of, and
    /// how much of the index each piece actually added. A failed analysis, a
    /// piece of another outlet and another profile's rows are all absent.
    #[test]
    fn outlet_sources_names_the_pieces_behind_a_bar() {
        let (dir, store) = test_store("outlet-sources");
        let article = |id: &str, outlet: &str, published: i64| SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            title: format!("Story {id}"),
            outlet: outlet.into(),
            published_ms: published,
            ..Default::default()
        };
        let mention = |id: &str, name: &str| EntityMention {
            entity_key: name.to_lowercase(),
            name: name.into(),
            kind: "person".into(),
            relation: "mentioned".into(),
            source_kind: "article".into(),
            source_id: id.into(),
            ..Default::default()
        };
        store
            .source_analysis_put(
                1,
                &article("a1", "Daily", 2_000),
                &[mention("a1", "Jane Doe"), mention("a1", "John Roe")],
            )
            .unwrap();
        store
            .source_analysis_put(1, &article("a2", "Daily", 3_000), &[])
            .unwrap();
        store
            .source_analysis_put(1, &article("b1", "Weekly", 4_000), &[])
            .unwrap();
        // A FAILED analysis of that outlet is not a piece it contributed.
        let mut failed = article("bad", "Daily", 5_000);
        failed.state = "failed".into();
        store.source_analysis_put(1, &failed, &[]).unwrap();
        // Another profile's piece is not this profile's outlet.
        store
            .source_analysis_put(2, &article("p2", "Daily", 6_000), &[])
            .unwrap();

        let rows = store.outlet_sources(1, "Daily", 10).unwrap();
        let got: Vec<(&str, i64)> = rows
            .iter()
            .map(|r| (r.source_id.as_str(), r.entities))
            .collect();
        // Newest first, with the entities each piece added.
        assert_eq!(got, vec![("a2", 0), ("a1", 2)]);
        // The limit keeps the NEWEST pieces, and another outlet is its own list.
        assert_eq!(store.outlet_sources(1, "Daily", 1).unwrap()[0].source_id, "a2");
        assert!(store.outlet_sources(1, "Monthly", 10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn outlet_profiles_round_trip_and_pending_honours_samples_and_staleness() {
        let (dir, store) = test_store("outlet-profiles");
        for i in 0..5 {
            let a = SourceAnalysis {
                source_kind: "article".into(),
                source_id: format!("a{i}"),
                state: "done".into(),
                outlet: "Daily".into(),
                title: format!("Story {i}"),
                ..Default::default()
            };
            store.source_analysis_put(1, &a, &[]).unwrap();
        }
        let few = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "b0".into(),
            state: "done".into(),
            outlet: "Tiny".into(),
            ..Default::default()
        };
        store.source_analysis_put(1, &few, &[]).unwrap();

        assert_eq!(store.outlets_pending_rating(1, 5, 0, 10).unwrap(), vec!["Daily".to_string()]);
        assert_eq!(store.outlet_samples(1, "Daily", 3).unwrap().len(), 3);

        let p = OutletProfile {
            outlet: "Daily".into(),
            lean: "center".into(),
            sensationalism: "low".into(),
            sourcing: "well-sourced".into(),
            confidence: "low".into(),
            rationale: "r".into(),
            evidence: vec!["Story 1".into()],
            sample_size: 5,
            model: Some("m".into()),
            generated_ms: 1000,
        };
        store.outlet_profile_put(1, &p).unwrap();
        let list = store.outlet_profiles_list(1).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].evidence, vec!["Story 1".to_string()]);

        assert!(store.outlets_pending_rating(1, 5, 500, 10).unwrap().is_empty());
        assert_eq!(store.outlets_pending_rating(1, 5, 2000, 10).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn confirmed_aliases_merge_dossiers_and_never_chain() {
        let (dir, store) = test_store("entity-aliases");
        let a = |id: &str| SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            ..Default::default()
        };
        let m = |key: &str, name: &str| EntityMention {
            entity_key: key.into(),
            name: name.into(),
            kind: "org".into(),
            relation: "about".into(),
            ..Default::default()
        };
        store.source_analysis_put(1, &a("1"), &[m("fed", "Fed")]).unwrap();
        store
            .source_analysis_put(1, &a("2"), &[m("federal reserve", "Federal Reserve")])
            .unwrap();
        assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);

        store.entity_alias_set(1, "fed", "federal reserve").unwrap();
        let list = store.entities_list(1, "", 10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "federal reserve");
        assert_eq!(list[0].sources, 2);
        assert_eq!(store.entity_mentions_for(1, "federal reserve", 10).unwrap().len(), 2);

        assert!(store.entity_alias_set(1, "fed", "fed").is_err());
        store.entity_alias_set(1, "the fed", "fed").unwrap();
        assert!(store
            .entity_aliases_list(1)
            .unwrap()
            .contains(&("the fed".into(), "federal reserve".into())));

        store.entity_alias_remove(1, "fed").unwrap();
        assert_eq!(store.entities_list(1, "", 10).unwrap().len(), 2);
        drop(dir);
    }

    #[test]
    fn entity_analysis_round_trips_and_groups_by_key() {
        let (dir, store) = test_store("entities");
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "a1".into(),
            state: "done".into(),
            title: "Plan".into(),
            outlet: "Daily".into(),
            published_ms: 1000,
            synopsis: "About a plan.".into(),
            conclusions: vec!["Funding unclear".into()],
            intent: "inform".into(),
            tone: "neutral".into(),
            claims: vec![],
            model: Some("m".into()),
            error: None,
            updated_ms: 2000,
        };
        let m = |relation: &str, quote: &str| EntityMention {
            entity_key: "jane doe".into(),
            name: "Jane Doe".into(),
            kind: "person".into(),
            relation: relation.into(),
            quote: quote.into(),
            stance: "neutral".into(),
            ..Default::default()
        };
        store
            .source_analysis_put(1, &a, &[m("said", "We build."), m("about", "")])
            .unwrap();
        let got = store.source_analysis_get(1, "article", "a1").unwrap().unwrap();
        assert_eq!(got.synopsis, "About a plan.");
        assert_eq!(got.conclusions, vec!["Funding unclear".to_string()]);
        assert!(store.source_analysis_get(1, "article", "zz").unwrap().is_none());
        assert!(store.source_analysis_get(2, "article", "a1").unwrap().is_none());

        let list = store.entities_list(1, "", 10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].mentions, 2);
        assert_eq!(list[0].sources, 1);
        assert_eq!(store.entities_list(1, "nobody", 10).unwrap().len(), 0);
        assert_eq!(store.entity_mentions_for(1, "jane doe", 10).unwrap().len(), 2);

        // Re-analysis replaces the mentions rather than appending.
        store.source_analysis_put(1, &a, &[m("said", "Again.")]).unwrap();
        assert_eq!(store.entity_mentions_for(1, "jane doe", 10).unwrap().len(), 1);
        assert!(store.articles_pending_analysis(1, 0, 0, 10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The backlog is the analyser's own pick list, COUNTED: an article in the
    /// window with no analysis, plus one whose failure is old enough to be
    /// retried — and never one outside the window, because no pass will ever walk
    /// it and pricing it would make About's estimate a lie.
    #[test]
    fn the_backlog_counts_exactly_what_the_analyser_would_pick_up() {
        let (dir, store) = test_store("entity-analysis-backlog");
        let now = now_ms();
        let window = now - 30 * 24 * 3_600_000;
        let retry = now - 6 * 3_600_000;
        store
            .feed_articles_upsert(
                1,
                &[
                    article("a", "News", "npr", now),
                    article("b", "News", "bbc", now),
                    article("old", "News", "verge", window - 1),
                ],
            )
            .unwrap();
        // Two in the window are unread; the third sits outside the analyser's own
        // window, so it is not work anyone can pick up.
        assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 2);

        let put = |id: &str, state: &str, at: i64| {
            store
                .source_analysis_put(
                    1,
                    &SourceAnalysis {
                        source_kind: "article".into(),
                        source_id: id.into(),
                        state: state.into(),
                        title: "News".into(),
                        outlet: "NPR".into(),
                        published_ms: at,
                        synopsis: "A story.".into(),
                        conclusions: vec![],
                        intent: String::new(),
                        tone: String::new(),
                        claims: vec![],
                        model: None,
                        error: None,
                        updated_ms: at,
                    },
                    &[],
                )
                .unwrap();
        };
        put("a", "done", now);
        assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 1);
        // A FRESH failure is parked, not queued: the picker will not ask again for
        // six hours, so neither does the backlog.
        put("b", "failed", now);
        assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 0);
        // Past the retry window it counts again, exactly as the picker re-picks it.
        put("b", "failed", retry - 1);
        assert_eq!(store.entity_analysis_backlog(1, window, retry).unwrap(), 1);
        // Another profile has read nothing and owes nothing.
        assert_eq!(store.entity_analysis_backlog(2, window, retry).unwrap(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The About sparkline reads `source_analysis` itself, so a seeded week of
    /// finished analyses has to come back as one bar a DAY — oldest first, and a
    /// day with nothing absent rather than a zero the caller cannot tell from a
    /// day nobody looked at. Nothing else stores a rate, so this query IS the
    /// trend.
    #[test]
    fn a_seeded_week_of_analyses_reads_back_one_bar_a_day() {
        let (dir, store) = test_store("entity-analysis-daily");
        let now = now_ms();
        let day = 86_400_000i64;
        let today = now / day * day;
        store
            .feed_articles_upsert(
                1,
                &[
                    article("a", "News", "npr", now),
                    article("b", "News", "bbc", now),
                    article("c", "News", "verge", now),
                ],
            )
            .unwrap();
        for (id, at) in [("a", today + 60_000), ("b", today - day), ("c", today - day)] {
            store
                .source_analysis_put(
                    1,
                    &SourceAnalysis {
                        source_kind: "article".into(),
                        source_id: id.into(),
                        state: "done".into(),
                        title: "News".into(),
                        outlet: "NPR".into(),
                        published_ms: at,
                        synopsis: "A story.".into(),
                        conclusions: vec![],
                        intent: String::new(),
                        tone: String::new(),
                        claims: vec![],
                        model: Some("m".into()),
                        error: None,
                        updated_ms: at,
                    },
                    &[],
                )
                .unwrap();
        }
        let bars = store.entity_analysis_daily(1, 7, now).unwrap();
        assert_eq!(bars.len(), 2, "a day with nothing is absent: {bars:?}");
        assert_eq!(bars.iter().map(|(_, n)| *n).sum::<i64>(), 3);
        assert_eq!(bars.first().unwrap().1, 2, "oldest first: {bars:?}");
        assert_eq!(bars.last().unwrap().1, 1, "today's bar: {bars:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A failed analysis is parked for the retry window and contributes nothing
    /// to the index meanwhile, so the page needs it NAMED — otherwise a stalled
    /// analyser and a library with no new stories look identical.
    #[test]
    fn the_index_reports_the_analyses_it_could_not_finish() {
        let (dir, store) = test_store("entity-analysis-health");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let failed = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "a1".into(),
            state: "failed".into(),
            title: "A story".into(),
            model: Some("qwen2.5-coder-8k:latest".into()),
            error: Some("did not answer within 900 s of analysis work".into()),
            updated_ms: now,
            ..Default::default()
        };
        store.source_analysis_put(1, &failed, &[]).unwrap();

        let window = now - 6 * 3600 * 1000;
        let health = store.entity_analysis_health(1, window).unwrap();
        assert_eq!(health.failed, 1);
        assert_eq!(health.last_ms, now);
        assert_eq!(health.model, "qwen2.5-coder-8k:latest");
        assert!(health.last_error.contains("did not answer"));

        // A failure older than the retry window is no longer blocking anything.
        let stale = SourceAnalysis {
            updated_ms: now - 7 * 3600 * 1000,
            ..failed.clone()
        };
        store.source_analysis_put(1, &stale, &[]).unwrap();
        let health = store.entity_analysis_health(1, window).unwrap();
        assert_eq!(health.failed, 0);
        assert_eq!(health.last_ms, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_briefing_lists_what_the_window_names_with_one_point_per_source() {
        let (dir, store) = test_store("entity-briefing");
        let now = now_ms();
        let day = 24 * 3600 * 1000;
        let article = |id: &str, published: i64, synopsis: &str| SourceAnalysis {
            source_kind: "article".into(),
            source_id: id.into(),
            state: "done".into(),
            title: format!("Story {id}"),
            outlet: "Daily".into(),
            published_ms: published,
            synopsis: synopsis.into(),
            ..Default::default()
        };
        let m = |key: &str, name: &str, relation: &str, quote: &str| EntityMention {
            entity_key: key.into(),
            name: name.into(),
            kind: "person".into(),
            relation: relation.into(),
            quote: quote.into(),
            ..Default::default()
        };
        // Two sources today name Jane Doe (one of them twice), one names a
        // shop with no quotable sentence, and one named an old name a month ago.
        store
            .source_analysis_put(
                1,
                &article("t1", now - 1_000, "A budget deal."),
                &[
                    m("jane doe", "Jane Doe", "said", "We build the bridge."),
                    m("jane doe", "Jane Doe", "about", ""),
                ],
            )
            .unwrap();
        store
            .source_analysis_put(
                1,
                &article("t2", now - 2_000, "A vote is coming."),
                &[m("jane doe", "Jane Doe", "said", "The vote is Tuesday.")],
            )
            .unwrap();
        store
            .source_analysis_put(
                1,
                &article("t3", now - 3_000, "A shop opens. It sells tools."),
                &[m("tool shop", "Tool Shop", "mentioned", "")],
            )
            .unwrap();
        store
            .source_analysis_put(
                1,
                &article("old", now - 30 * day, "An old story."),
                &[m("old name", "Old Name", "said", "Long ago.")],
            )
            .unwrap();

        let briefing = store.entity_briefing(1, 7, 10, 2).unwrap();
        assert_eq!(briefing.window_days, 7);
        let names: Vec<&str> = briefing.entities.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["Jane Doe", "Tool Shop"], "the window drops last month's name");

        let jane = &briefing.entities[0];
        assert_eq!(jane.mentions, 3, "window counts include the second mention in t1");
        assert_eq!(jane.sources, 2);
        assert_eq!(jane.points.len(), 2, "one point per source, newest first");
        assert_eq!(jane.points[0].quote, "We build the bridge.");
        assert_eq!(jane.points[0].source_title, "Story t1");
        assert_eq!(jane.points[1].quote, "The vote is Tuesday.");
        assert!(jane.points.iter().all(|p| p.synopsis.is_empty()), "a quote needs no stand-in");

        let shop = &briefing.entities[1];
        assert_eq!(shop.points.len(), 1);
        assert!(shop.points[0].quote.is_empty());
        assert_eq!(
            shop.points[0].synopsis, "A shop opens.",
            "a mention with no quote says what its source is about"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_unfiled_entity_is_asked_once_and_a_refusal_is_remembered() {
        let (dir, store) = test_store("entity-category");
        let a = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "a1".into(),
            state: "done".into(),
            title: "Passport reviewed".into(),
            outlet: "Daily".into(),
            published_ms: 1000,
            synopsis: "About a car.".into(),
            ..Default::default()
        };
        let m = |key: &str, name: &str, category: &str| EntityMention {
            entity_key: key.into(),
            name: name.into(),
            kind: "thing".into(),
            category: category.into(),
            quote: "The Honda Passport is easy to live with.".into(),
            ..Default::default()
        };
        store
            .source_analysis_put(
                1,
                &a,
                &[m("honda passport", "Honda Passport", "Automobile")],
            )
            .unwrap();

        // A fresh analysis already filed its entities: nothing to ask.
        assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
        assert_eq!(
            store.entities_list(1, "honda", 10).unwrap()[0].category.as_deref(),
            Some("Automobile")
        );

        // A mention stored BEFORE categories existed reads NULL — "never asked".
        store
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE entity_mentions SET category=NULL", [])
            .unwrap();
        let missing = store.entities_missing_category(1, 10).unwrap();
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].0, "honda passport");
        assert_eq!(missing[0].1, "thing");
        assert!(missing[0].3.contains("Honda Passport"), "a quote gives the question context");

        // Filing with NO label records that the question was asked, so a model
        // that cannot place an entity is never asked about it again.
        assert_eq!(
            store
                .entity_category_set(1, "honda passport", "thing", "")
                .unwrap(),
            1
        );
        assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_legacy_mention_is_unfiled_until_the_backfill_answers() {
        // A real upgrade path: the table existed for months before `category`
        // did, and the additive ALTER must leave those rows asking to be filed
        // (NULL) rather than looking answered.
        let dir = test_dir("entity-category-legacy");
        let db_path = dir.join("test.sqlite");
        let legacy = Connection::open(&db_path).expect("create legacy database");
        legacy
            .execute_batch(
                "CREATE TABLE entity_mentions (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   profile_id INTEGER NOT NULL DEFAULT 1,
                   source_kind TEXT NOT NULL,
                   source_id TEXT NOT NULL,
                   entity_key TEXT NOT NULL,
                   name TEXT NOT NULL,
                   kind TEXT NOT NULL,
                   relation TEXT NOT NULL,
                   by_whom TEXT NOT NULL DEFAULT '',
                   quote TEXT NOT NULL DEFAULT '',
                   stance TEXT NOT NULL DEFAULT '',
                   published_ms INTEGER NOT NULL DEFAULT 0
                 );
                 INSERT INTO entity_mentions
                   (source_kind, source_id, entity_key, name, kind, relation, quote)
                 VALUES ('article','a1','honda passport','Honda Passport','thing','mentioned',
                         'The Honda Passport is easy to live with.');",
            )
            .unwrap();
        drop(legacy);
        {
            let store = Store::open(&db_path).expect("open the migrated store");
            let missing = store.entities_missing_category(1, 10).unwrap();
            assert_eq!(missing.len(), 1, "an old mention is NULL: never asked");
            assert_eq!(missing[0].0, "honda passport");
            assert_eq!(
                store
                    .entity_category_set(1, "honda passport", "thing", "Automobile")
                    .unwrap(),
                1
            );
            assert!(store.entities_missing_category(1, 10).unwrap().is_empty());
            assert_eq!(
                store.entities_list(1, "honda", 10).unwrap()[0].category.as_deref(),
                Some("Automobile")
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn music_album_and_artwork_metadata_survive_reopen() {
        let dir = test_dir("music-metadata");
        let db_path = dir.join("test.sqlite");
        let legacy = Connection::open(&db_path).expect("create legacy database");
        legacy
            .execute_batch(
                "CREATE TABLE music_tracks (
                   id TEXT PRIMARY KEY,
                   title TEXT NOT NULL,
                   artist TEXT NOT NULL DEFAULT '',
                   album TEXT,
                   station TEXT,
                   file_path TEXT NOT NULL,
                   duration_seconds INTEGER NOT NULL DEFAULT 0,
                   source_capture TEXT,
                   first_heard_ms INTEGER NOT NULL,
                   last_heard_ms INTEGER NOT NULL,
                   heard_count INTEGER NOT NULL DEFAULT 1
                 )",
            )
            .unwrap();
        drop(legacy);
        {
            let store = Store::open(&db_path).expect("open test store");
            let track = MusicTrack {
                id: "queen-under-pressure".into(),
                title: "Under Pressure".into(),
                artist: "Queen".into(),
                album: None,
                artwork_url: None,
                station: Some("KBAQ".into()),
                file_path: "/music/Queen/Under Pressure.m4a".into(),
                duration_seconds: 245,
                source_capture: None,
                first_heard_ms: 1,
                last_heard_ms: 1,
                heard_count: 1,
            };
            assert!(store.music_track_add(&track).unwrap());
            store
                .music_track_metadata_set(
                    &track.id,
                    Some("Hot Space"),
                    Some("https://artwork.example/cover.jpg"),
                )
                .unwrap();
        }

        let store = Store::open(&db_path).expect("reopen test store");
        let track = store
            .music_track_get("queen-under-pressure")
            .unwrap()
            .expect("stored song");
        assert_eq!(track.album.as_deref(), Some("Hot Space"));
        assert_eq!(
            track.artwork_url.as_deref(),
            Some("https://artwork.example/cover.jpg")
        );
    }

    #[test]
    fn playlists_span_artists_persist_and_prune_with_tracks() {
        let dir = test_dir("music-playlists");
        let db_path = dir.join("test.sqlite");
        let mk = |id: &str, artist: &str| MusicTrack {
            id: id.into(),
            title: id.into(),
            artist: artist.into(),
            album: None,
            artwork_url: None,
            station: None,
            file_path: format!("/music/{id}.m4a"),
            duration_seconds: 1,
            source_capture: None,
            first_heard_ms: 1,
            last_heard_ms: 1,
            heard_count: 1,
        };
        {
            let store = Store::open(&db_path).unwrap();
            store.music_track_add(&mk("a", "Queen")).unwrap();
            store.music_track_add(&mk("b", "ABBA")).unwrap();
            store.music_playlist_create("pl-1", "Road trip", 10).unwrap();
            store.music_playlist_track_set("pl-1", "a", true, 11).unwrap();
            store.music_playlist_track_set("pl-1", "b", true, 12).unwrap();
            store.music_playlist_track_set("pl-1", "b", true, 13).unwrap();
            store.music_playlist_track_set("favorites", "a", true, 14).unwrap();
            assert!(store.music_playlist_track_set("nope", "a", true, 15).is_err());
            assert!(store.music_playlist_delete("favorites").is_err());
        }
        let store = Store::open(&db_path).unwrap();
        let lists = store.music_playlists_list().unwrap();
        assert_eq!(lists[0].id, "favorites");
        assert_eq!(lists[0].track_ids, vec!["a"]);
        assert_eq!(lists[1].track_ids, vec!["a", "b"]);
        store.music_track_delete("a").unwrap();
        let lists = store.music_playlists_list().unwrap();
        assert!(lists[0].track_ids.is_empty());
        assert_eq!(lists[1].track_ids, vec!["b"]);
        store.music_playlist_track_set("pl-1", "b", false, 16).unwrap();
        store.music_playlist_delete("pl-1").unwrap();
        assert_eq!(store.music_playlists_list().unwrap().len(), 1);
    }

    fn dvr_row(id: &str, program_id: i64, start: i64) -> DvrSchedule {
        DvrSchedule {
            id: id.into(),
            station_id: "CMT.us".into(),
            program_id,
            show_title: "Reba".into(),
            episode_title: None,
            description: None,
            channel_name: "CMT".into(),
            stream_url: "http://example.invalid/reba.m3u8".into(),
            start_time_ms: start,
            end_time_ms: start + 30 * 60_000,
            created_at_ms: start - 60_000,
            status: "scheduled".into(),
            series_key: None,
            file_path: None,
            size_bytes: None,
            error: None,
        }
    }

    /// One airing is one row, whatever id shape booked it. The stored guide
    /// has no program id, so auto-record and the MCP tool mint the airing's
    /// own start as `program_id` while the web scheduler keeps the guide's —
    /// keying the duplicate check on it let a single airing exist twice, and
    /// both rows then recorded the same minutes into two parts (bench
    /// 2026-10-30: two continuations of one Reba airing, 51 MB each, written
    /// at the same instant).
    #[test]
    fn one_airing_is_one_row_whatever_booked_it() {
        let (_dir, store) = test_store("dvr-airing-identity");
        let start = 1_793_382_900_000_i64;
        // The web scheduler's id shape and the start-stamp shape side by side.
        assert!(store
            .dvr_schedule(&dvr_row("CMT.us:1234:1793382900000", 1234, start))
            .unwrap());
        assert!(
            !store
                .dvr_schedule(&dvr_row("CMT.us:1793382900000:1793382900000", start, start))
                .unwrap(),
            "the same airing is already covered"
        );
        assert_eq!(store.dvr_list().unwrap().len(), 1);
        // Re-putting the SAME id is still a status transition, not a refusal.
        let mut same = dvr_row("CMT.us:1234:1793382900000", 1234, start);
        same.status = "recording".into();
        assert!(store.dvr_schedule(&same).unwrap());
        // A cancelled row covers nothing, and a different start is another
        // airing of the same show.
        store
            .dvr_set_status("CMT.us:1234:1793382900000", "cancelled", None)
            .unwrap();
        assert!(store
            .dvr_schedule(&dvr_row("CMT.us:1793382900000:1793382900000", start, start))
            .unwrap());
        assert!(store
            .dvr_schedule(&dvr_row("CMT.us:9999:1793411700000", 9999, start + 86_400_000))
            .unwrap());
        assert_eq!(store.dvr_list().unwrap().len(), 3);
    }

    /// The UI list keeps every live row however old it is, and caps the
    /// finished history — the scheduler re-reads it every 5 s and the whole
    /// table cost 1.1 MB per read on the bench.
    #[test]
    fn the_ui_schedule_list_keeps_live_rows_and_caps_history() {
        let (_dir, store) = test_store("dvr-ui-list");
        let now = 1_793_382_900_000_i64;
        // Live but ancient: the cap must not hide an airing that will record.
        let mut live = dvr_row("OLD.us:1:1000", 1, now - 400 * 86_400_000);
        live.status = "scheduled".into();
        assert!(store.dvr_schedule(&live).unwrap());
        for i in 0..(Store::DVR_UI_HISTORY_ROWS + 5) {
            let mut row = dvr_row(&format!("HIST.us:{i}:{i}"), i, now - i * 3_600_000);
            row.status = "completed".into();
            assert!(store.dvr_schedule(&row).unwrap());
        }
        assert_eq!(
            store.dvr_list().unwrap().len(),
            Store::DVR_UI_HISTORY_ROWS as usize + 6,
            "the engine still sees every row"
        );
        let ui = store.dvr_list_for_ui().unwrap();
        assert_eq!(
            ui.len(),
            Store::DVR_UI_HISTORY_ROWS as usize + 1,
            "the cap, plus the live row no cap may drop"
        );
        assert!(
            ui.iter().any(|r| r.id == "OLD.us:1:1000"),
            "a live row older than the whole history is still listed"
        );
        assert!(!ui.iter().any(|r| r.id == format!(
            "HIST.us:{}:{}",
            Store::DVR_UI_HISTORY_ROWS + 4,
            Store::DVR_UI_HISTORY_ROWS + 4
        )), "the oldest finished row is past the cap");
    }

    /// Cancelling a series cancels the airings it booked — and only those.
    ///
    /// Turning a rule off used to stop it booking NEW airings while the
    /// episodes already in the queue still recorded, so "cancel this series"
    /// left recordings the user thought they had cancelled.
    #[test]
    fn turning_a_series_off_cancels_its_booked_airings() {
        let (_dir, store) = test_store("dvr-series-cancel");
        let now = 1_793_382_900_000_i64;
        let mut first = dvr_row("CMT.us:1:1000", 1, now + 3_600_000);
        first.series_key = Some("CMT.us::Reba".into());
        assert!(store.dvr_schedule(&first).unwrap());
        let mut second = dvr_row("CMT.us:2:2000", 2, now + 7_200_000);
        second.series_key = Some("CMT.us::Reba".into());
        assert!(store.dvr_schedule(&second).unwrap());
        // Another rule's airing, a hand-scheduled airing, and a capture already
        // running are none of this press's business.
        let mut other = dvr_row("CMT.us:3:3000", 3, now + 10_800_000);
        other.series_key = Some("CMT.us::FBI".into());
        assert!(store.dvr_schedule(&other).unwrap());
        assert!(store
            .dvr_schedule(&dvr_row("CMT.us:4:4000", 4, now + 14_400_000))
            .unwrap());
        let mut live = dvr_row("CMT.us:5:5000", 5, now + 1_800_000);
        live.series_key = Some("CMT.us::Reba".into());
        live.status = "recording".into();
        assert!(store.dvr_schedule(&live).unwrap());

        assert_eq!(store.dvr_cancel_series("CMT.us::Reba").unwrap(), 2);
        let rows = store.dvr_list().unwrap();
        let status = |id: &str| {
            rows.iter()
                .find(|r| r.id == id)
                .map(|r| r.status.clone())
                .unwrap_or_default()
        };
        assert_eq!(status("CMT.us:1:1000"), "cancelled");
        assert_eq!(status("CMT.us:2:2000"), "cancelled");
        assert_eq!(status("CMT.us:3:3000"), "scheduled", "another series keeps its airings");
        assert_eq!(status("CMT.us:4:4000"), "scheduled", "a hand-booked airing has no series key");
        assert_eq!(
            status("CMT.us:5:5000"),
            "recording",
            "a capture in flight is stopped from its own row, not by a series press"
        );
        // A second press is a real answer: nothing left to cancel.
        assert_eq!(store.dvr_cancel_series("CMT.us::Reba").unwrap(), 0);
    }

    /// A starred BROADCAST station is its own namespace. The IPTV page stars
    /// broadcast and internet channels in one grid, so `@SD` mints used to be
    /// written as kind `iptv` beside catalog ids — a query for "my internet
    /// channels" then answered with ids the catalog cannot resolve (bench
    /// 2026-10-28: 71 of 244 `iptv` rows), and the guide-coverage panel
    /// counted them as matches that failed.
    #[test]
    fn broadcast_station_ids_move_out_of_the_iptv_namespace() {
        let dir = test_dir("favorites-broadcast");
        let path = dir.join("test.sqlite");
        {
            let store = Store::open(&path).expect("open");
            // A broadcast mint, a catalog station, a Canadian mint, and one
            // station a re-star left in BOTH kinds.
            for (kind, id) in [
                ("iptv", "KNXVDT.us@SD"),
                ("iptv", "CNN.us"),
                ("iptv", "KTVWDT.ca@SD"),
                ("iptv", "KASWDT3.us@SD"),
                ("broadcast", "KASWDT3.us@SD"),
            ] {
                store.favorite_set(1, kind, id, None, true).unwrap();
            }
        }
        // Re-opening runs the migrations, exactly as a relaunch does.
        let store = Store::open(&path).expect("reopen");
        let iptv: Vec<String> = store
            .favorites_list(1, "iptv")
            .unwrap()
            .into_iter()
            .map(|f| f.station_id)
            .collect();
        let mut broadcast: Vec<String> = store
            .favorites_list(1, "broadcast")
            .unwrap()
            .into_iter()
            .map(|f| f.station_id)
            .collect();
        assert_eq!(
            iptv,
            vec!["CNN.us".to_string()],
            "only the catalog station stays an internet channel"
        );
        broadcast.sort();
        assert_eq!(
            broadcast,
            vec![
                "KASWDT3.us@SD".to_string(),
                "KNXVDT.us@SD".to_string(),
                "KTVWDT.ca@SD".to_string(),
            ],
            "every capture-station id lands in the broadcast namespace, once"
        );
        // Idempotent: the next launch must not move anything again.
        drop(store);
        let store = Store::open(&path).expect("reopen again");
        assert_eq!(store.favorites_list(1, "broadcast").unwrap().len(), 3);
        assert_eq!(store.favorites_list(1, "iptv").unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Wikimedia lookups round-trip through the per-profile cache, the TTL
    /// is honoured on read (an expired row is dropped, never served), and
    /// one profile's cache is invisible to another.
    #[test]
    fn wiki_cache_round_trip_ttl_and_profile_isolation() {
        let (_dir, store) = test_store("wiki-cache");
        let day = 24 * 60 * 60 * 1000_i64;

        assert!(store
            .wiki_cache_get(1, "station:radio:kjzz", day)
            .unwrap()
            .is_none());
        store
            .wiki_cache_put(1, "station:radio:kjzz", r#"{"title":"KJZZ (FM)"}"#)
            .unwrap();
        assert_eq!(
            store
                .wiki_cache_get(1, "station:radio:kjzz", day)
                .unwrap()
                .as_deref(),
            Some(r#"{"title":"KJZZ (FM)"}"#)
        );
        // Another profile must not see it.
        assert!(store
            .wiki_cache_get(2, "station:radio:kjzz", day)
            .unwrap()
            .is_none());

        // Age the row past the TTL: the read deletes it and reports a miss.
        {
            let conn = store.conn.lock().unwrap();
            conn.execute(
                "UPDATE wiki_cache SET fetched_at_ms = ?1 WHERE profile_id = 1",
                rusqlite::params![now_ms() - 2 * day],
            )
            .unwrap();
        }
        assert!(store
            .wiki_cache_get(1, "station:radio:kjzz", day)
            .unwrap()
            .is_none());
        {
            let conn = store.conn.lock().unwrap();
            let left: i64 = conn
                .query_row("SELECT COUNT(*) FROM wiki_cache", [], |r| r.get(0))
                .unwrap();
            assert_eq!(left, 0, "an expired row is deleted on read");
        }

        // A fresh write replaces the payload (upsert, not a second row).
        store
            .wiki_cache_put(1, "station:radio:kjzz", "one")
            .unwrap();
        store
            .wiki_cache_put(1, "station:radio:kjzz", "two")
            .unwrap();
        assert_eq!(
            store
                .wiki_cache_get(1, "station:radio:kjzz", day)
                .unwrap()
                .as_deref(),
            Some("two")
        );
    }

    /// A capture's outcome survives the index upsert (reconcile/finalize
    /// re-insert the same path), and the if-unset variant never overwrites a
    /// verdict a live session already recorded.
    #[test]
    fn recording_status_round_trip_and_if_unset() {
        let (_dir, store) = test_store("recording-status");
        store
            .recordings_upsert(
                "/rec/Show_1.mp4",
                "iptv",
                Some("Show"),
                Some("CH"),
                "2026-10-20T12:00:00Z",
                599,
                58_910_673,
                "mp4",
            )
            .expect("upsert");

        // A fresh row has no verdict until a session records one.
        let rows = store.recordings_list(10).expect("list");
        assert_eq!(rows.len(), 1);
        assert!(rows[0].status.is_none());
        assert!(rows[0].error.is_none());

        store
            .recordings_mark_status(
                "/rec/Show_1.mp4",
                "failed",
                Some("Failed to resolve hostname"),
            )
            .expect("mark failed");

        // Re-indexing the file must not clear the verdict.
        store
            .recordings_upsert(
                "/rec/Show_1.mp4",
                "iptv",
                None,
                None,
                "2026-10-20T12:00:00Z",
                599,
                58_910_673,
                "mp4",
            )
            .expect("re-upsert");
        let rows = store.recordings_list(10).expect("list after re-upsert");
        assert_eq!(rows[0].status.as_deref(), Some("failed"));
        assert_eq!(rows[0].error.as_deref(), Some("Failed to resolve hostname"));

        // The startup backfill must not overrule the session's verdict.
        store
            .recordings_mark_status_if_unset("/rec/Show_1.mp4", "interrupted", Some("ended early"))
            .expect("if-unset on a decided row");
        let rows = store.recordings_list(10).expect("list after if-unset");
        assert_eq!(rows[0].status.as_deref(), Some("failed"));

        // …but it does speak for a row nobody indexed the outcome of.
        store
            .recordings_upsert(
                "/rec/Show_2.mp4",
                "iptv",
                None,
                None,
                "2026-10-20T13:00:00Z",
                30,
                1024,
                "mp4",
            )
            .expect("upsert 2");
        store
            .recordings_mark_status_if_unset("/rec/Show_2.mp4", "interrupted", Some("ended early"))
            .expect("if-unset on a fresh row");
        let rows = store.recordings_list(10).expect("list 2");
        let stub = rows
            .iter()
            .find(|r| r.file_path == "/rec/Show_2.mp4")
            .expect("row 2");
        assert_eq!(stub.status.as_deref(), Some("interrupted"));
    }

    /// End-to-end round trip of the About tab's station-mapping workflow:
    /// save → list → re-save (upsert) → delete by station id.
    #[test]
    fn station_mapping_round_trip() {
        let (_dir, store) = test_store("mapping-round-trip");

        // Save with an explicit channel name; list returns it intact.
        store
            .station_mapping_put(
                "rf8-program3",
                "PBS.us",
                "http://127.0.0.1:8081/client-api/iptv/atsc/8/3",
                Some("AZ PBS"),
                "manual",
            )
            .expect("put mapping");
        store
            .station_mapping_put(
                "rf31-program3",
                "IONTV.us",
                "http://127.0.0.1:8081/client-api/iptv/atsc/31/3",
                None,
                "manual",
            )
            .expect("put mapping");

        let mappings = store.station_mappings_list().expect("list mappings");
        assert_eq!(mappings.len(), 2);
        // Oldest first, matching the old jar's listing order.
        assert_eq!(mappings[0].scanned_channel_id, "rf8-program3");
        assert_eq!(mappings[0].station_id, "PBS.us");
        assert_eq!(mappings[0].channel_name.as_deref(), Some("AZ PBS"));
        assert_eq!(mappings[0].confidence, "manual");
        assert_eq!(mappings[1].station_id, "IONTV.us");
        assert!(mappings[1].channel_name.is_none());
        assert!(mappings[0].created_at_ms > 0);

        // Re-saving the same scanned channel updates in place (upsert),
        // keeping one row per channel rather than appending a duplicate.
        store
            .station_mapping_put(
                "rf8-program3",
                "KPHZ-DT.us",
                "http://127.0.0.1:8081/client-api/iptv/atsc/8/3",
                None,
                "manual",
            )
            .expect("re-put mapping");
        let after_upsert = store.station_mappings_list().expect("list after upsert");
        assert_eq!(after_upsert.len(), 2);
        let pbs = after_upsert
            .iter()
            .find(|m| m.scanned_channel_id == "rf8-program3")
            .expect("upserted row still present");
        assert_eq!(pbs.station_id, "KPHZ-DT.us");
        // channel_name was not provided on the update → cleared (excluded.*).
        assert!(pbs.channel_name.is_none());

        // Delete removes every mapping for the station id and leaves the
        // other station untouched.
        store.station_mapping_delete("KPHZ-DT.us").expect("delete");
        let after_delete = store.station_mappings_list().expect("list after delete");
        assert_eq!(after_delete.len(), 1);
        assert_eq!(after_delete[0].station_id, "IONTV.us");

        // Deleting an unknown station id is a no-op, not an error.
        store
            .station_mapping_delete("no-such-station")
            .expect("delete unknown");
        assert_eq!(store.station_mappings_list().unwrap().len(), 1);
    }

    /// Rows survive an app restart (WAL journal + IF NOT EXISTS schema),
    /// which is what makes the mapping table a real local database.
    #[test]
    fn station_mapping_persists_across_reopen() {
        let dir = test_dir("mapping-reopen");
        {
            let store = Store::open(&dir.join("test.sqlite")).expect("open");
            store
                .station_mapping_put(
                    "rf33-program4",
                    "Nosey.us",
                    "http://127.0.0.1:8081/client-api/iptv/atsc/33/4",
                    None,
                    "manual",
                )
                .expect("put");
        }
        let store = Store::open(&dir.join("test.sqlite")).expect("reopen");
        let mappings = store.station_mappings_list().expect("list after reopen");
        assert_eq!(mappings.len(), 1);
        assert_eq!(mappings[0].station_id, "Nosey.us");
    }

    /// End-to-end round trip of the OTA radio scan workflow: scan finds
    /// stations → upsert → rename → re-scan preserves the rename → delete.
    #[test]
    fn ota_radio_stations_round_trip() {
        let (_dir, store) = test_store("ota-radio-round-trip");

        store
            .ota_radio_stations_upsert(&[
                OtaRadioStation {
                    frequency_khz: 101_100,
                    name: None,
                    rds_ps: Some("KUPDFM".into()),
                    signal_score: 62,
                    hd: false,
                    lang: None,
                    band: "fm".into(),
                    created_at_ms: 1,
                    last_seen_at_ms: 1,
                },
                OtaRadioStation {
                    frequency_khz: 89_500,
                    name: None,
                    rds_ps: None,
                    signal_score: 40,
                    hd: false,
                    lang: Some("translate".into()),
                    band: "fm".into(),
                    created_at_ms: 1,
                    last_seen_at_ms: 1,
                },
            ])
            .expect("upsert stations");

        // Strongest first, then frequency.
        let listed = store.ota_radio_stations_list().expect("list");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].frequency_khz, 101_100);
        assert_eq!(listed[0].rds_ps.as_deref(), Some("KUPDFM"));
        assert_eq!(listed[1].lang.as_deref(), Some("translate"));

        // Manual rename sticks, even though the name started as RDS.
        assert!(store
            .ota_radio_station_rename(101_100, "KUPD 101.1")
            .expect("rename"));

        // Re-scan at the same frequency: upsert refreshes signal/RDS but the
        // manual name wins (scan only fills name when it IS NULL).
        store
            .ota_radio_stations_upsert(&[OtaRadioStation {
                frequency_khz: 101_100,
                name: Some("KUPDFM".into()),
                rds_ps: Some("KUPDFM".into()),
                signal_score: 70,
                hd: false,
                lang: None,
                band: "fm".into(),
                created_at_ms: 2,
                last_seen_at_ms: 2,
            }])
            .expect("re-upsert");
        let after_rescan = store.ota_radio_stations_list().expect("list after rescan");
        assert_eq!(after_rescan.len(), 2, "re-scan must not duplicate");
        let kup = after_rescan
            .iter()
            .find(|s| s.frequency_khz == 101_100)
            .expect("station still present");
        assert_eq!(kup.name.as_deref(), Some("KUPD 101.1"), "rename preserved");
        assert_eq!(kup.signal_score, 70, "signal refreshed");

        // Renaming an unknown frequency reports false; deleting one is a
        // clean no-op.
        assert!(!store
            .ota_radio_station_rename(999_999, "ghost")
            .expect("rename ghost"));
        store.ota_radio_station_delete(89_500).expect("delete");
        assert_eq!(store.ota_radio_stations_list().unwrap().len(), 1);
    }

    /// A scan may refresh a name it owns (last scan's RDS string) with the
    /// fresher digital SIS name, but never a name the user typed.
    #[test]
    fn ota_radio_scan_refreshes_its_own_name_but_not_a_rename() {
        let (_dir, store) = test_store("ota-radio-name-refresh");
        let row = |name: &str, rds: &str| OtaRadioStation {
            frequency_khz: 94_500,
            name: Some(name.into()),
            rds_ps: Some(rds.into()),
            signal_score: 80,
            hd: true,
            lang: None,
            band: "fm".into(),
            created_at_ms: 1,
            last_seen_at_ms: 1,
        };
        // First scan: only analog RDS is known.
        store
            .ota_radio_stations_upsert(&[row("KOOL", "KOOL")])
            .unwrap();
        // Later scan: the mux's SIS branding wins.
        store
            .ota_radio_stations_upsert(&[row("BIG 94.5", "KOOL")])
            .unwrap();
        let st = store.ota_radio_stations_list().unwrap().remove(0);
        assert_eq!(st.name.as_deref(), Some("BIG 94.5"));

        // A user rename is not scan-derived, so no later scan overwrites it.
        assert!(store
            .ota_radio_station_rename(94_500, "The Big One")
            .unwrap());
        store
            .ota_radio_stations_upsert(&[row("BIG 94.5", "KOOL")])
            .unwrap();
        let st = store.ota_radio_stations_list().unwrap().remove(0);
        assert_eq!(st.name.as_deref(), Some("The Big One"));
    }

    /// HD subchannels replace wholesale per frequency (a re-scan that finds
    /// fewer programs must not leave ghosts) and go away with their station.
    #[test]
    fn ota_radio_hd_subchannels_replace_and_delete() {
        let (_dir, store) = test_store("ota-radio-hd-subs");
        store
            .ota_radio_stations_upsert(&[OtaRadioStation {
                frequency_khz: 94_500,
                name: Some("BIG 94.5".into()),
                rds_ps: Some("KOOL".into()),
                signal_score: 80,
                hd: true,
                lang: None,
                band: "fm".into(),
                created_at_ms: 1,
                last_seen_at_ms: 1,
            }])
            .expect("upsert station");
        store
            .ota_radio_hd_programs_replace(
                94_500,
                &[
                    (1, Some("Rock".to_string())),
                    (2, Some("Foreign Language".to_string())),
                    // A program whose SIS type is unspecified stores NULL and
                    // still lists (the row label just omits the parentheses).
                    (3, None),
                ],
            )
            .expect("replace subchannels");
        let subs = store
            .ota_radio_hd_programs_list()
            .expect("list subchannels");
        assert_eq!(subs.len(), 3);
        assert_eq!(subs[0].frequency_khz, 94_500);
        assert_eq!(subs[0].program, 1);
        assert_eq!(subs[0].format.as_deref(), Some("Rock"));
        assert_eq!(subs[1].program, 2);
        assert_eq!(subs[2].format, None);

        // Re-scan sees only HD2: HD3's row must vanish.
        store
            .ota_radio_hd_programs_replace(94_500, &[(1, Some("Rock".to_string()))])
            .expect("re-replace");
        let subs = store.ota_radio_hd_programs_list().expect("list again");
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].program, 1);

        // Deleting the station takes its subchannels with it.
        store.ota_radio_station_delete(94_500).expect("delete");
        assert!(store.ota_radio_hd_programs_list().unwrap().is_empty());
    }

    /// The Radio page renders subchannels in list order and joins them onto
    /// their carrier, so the query must sort by frequency then program no
    /// matter how the scan inserted them (a sweep finds carriers in frequency
    /// order, but nrsc5 prints a mux's programs in whatever order it likes).
    #[test]
    fn ota_radio_hd_subchannels_list_orders_by_carrier_then_program() {
        let (_dir, store) = test_store("ota-radio-hd-order");
        store
            .ota_radio_hd_programs_replace(
                99_900,
                &[
                    (3, None),
                    (1, Some("Adult Hits".into())),
                    (2, Some("Sports".into())),
                ],
            )
            .expect("99.9 lineup");
        store
            .ota_radio_hd_programs_replace(88_300, &[(1, Some("Religious Music".into()))])
            .expect("88.3 lineup");
        let subs = store.ota_radio_hd_programs_list().expect("list");
        let keys: Vec<(i64, u32)> = subs.iter().map(|s| (s.frequency_khz, s.program)).collect();
        assert_eq!(
            keys,
            vec![(88_300, 1), (99_900, 1), (99_900, 2), (99_900, 3)],
            "carrier first, then program"
        );
        assert_eq!(subs[0].format.as_deref(), Some("Religious Music"));
        assert_eq!(subs[1].format.as_deref(), Some("Adult Hits"));
        assert_eq!(subs[3].format, None, "an unspecified SIS type stays NULL");
    }

    /// Manual logos round-trip and survive an upsert (scan refreshes must
    /// not clobber a user-picked logo).
    #[test]
    fn ota_radio_logos_kv_round_trip() {
        let (_dir, store) = test_store("ota-radio-logos-kv");
        store.ota_radio_logos_all().unwrap();
        store
            .ota_radio_logo_set(94500, "/tmp/khz-94500.png")
            .unwrap();
        store
            .ota_radio_logo_set(94501, "/tmp/khz-94501.jpg")
            .unwrap();
        let mut got = store.ota_radio_logos_all().unwrap();
        got.sort();
        assert_eq!(
            got,
            vec![
                (94500i64, "/tmp/khz-94500.png".into()),
                (94501i64, "/tmp/khz-94501.jpg".into())
            ]
        );
        // Replace works.
        store
            .ota_radio_logo_set(94500, "/tmp/khz-94500-v2.png")
            .unwrap();
        let mut got = store.ota_radio_logos_all().unwrap();
        got.sort();
        assert_eq!(got[0].1, "/tmp/khz-94500-v2.png");
    }

    #[test]
    fn ota_radio_stations_persist_across_reopen() {
        let dir = test_dir("ota-radio-reopen");
        {
            let store = Store::open(&dir.join("test.sqlite")).expect("open");
            store
                .ota_radio_stations_upsert(&[OtaRadioStation {
                    frequency_khz: 96_900,
                    name: None,
                    rds_ps: Some("KDKB".into()),
                    signal_score: 55,
                    hd: false,
                    lang: Some("es".into()),
                    band: "fm".into(),
                    created_at_ms: 1,
                    last_seen_at_ms: 1,
                }])
                .expect("upsert");
        }
        let store = Store::open(&dir.join("test.sqlite")).expect("reopen");
        let listed = store.ota_radio_stations_list().expect("list after reopen");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].rds_ps.as_deref(), Some("KDKB"));
        // The caption language survives the reopen too (new column).
        assert_eq!(listed[0].lang.as_deref(), Some("es"));
    }

    /// A fresh install (and every migrated legacy install) always has the
    /// Default profile — it is where pre-profile data lives.
    #[test]
    fn default_profile_exists_on_fresh_store() {
        let (_dir, store) = test_store("profiles-default");
        let profiles = store.profiles_list().expect("list profiles");
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].id, crate::store::DEFAULT_PROFILE_ID);
        assert_eq!(profiles[0].name, "Default");
        assert_eq!(profiles[0].icon, "person");
    }

    /// Create → list → duplicate-name rejection → update → delete.
    #[test]
    fn profile_crud_round_trip() {
        let (_dir, store) = test_store("profiles-crud");

        let alex = store.profile_create("  Alex ", "fox").expect("create");
        assert_eq!(alex.name, "Alex"); // trimmed
        assert_eq!(alex.icon, "fox");

        // Case-insensitive uniqueness: "ALEX" collides with "Alex".
        let dup = store.profile_create("ALEX", "bear");
        assert!(dup.is_err());

        // Empty names are rejected.
        assert!(store.profile_create("   ", "fox").is_err());

        store
            .profile_update(alex.id, "Alexandra", "bear")
            .expect("update");
        let listed = store.profiles_list().unwrap();
        let updated = listed.iter().find(|p| p.id == alex.id).unwrap();
        assert_eq!(updated.name, "Alexandra");
        assert_eq!(updated.icon, "bear");

        // A profile's stored articles + briefings belong to it.
        store
            .feed_articles_upsert(alex.id, &[article("x", "News", "npr", now_ms())])
            .unwrap();
        store
            .feed_digest_put(
                alex.id,
                &FeedDigest {
                    category: "News".into(),
                    summary: "summary".into(),
                    providers: vec!["npr".into()],
                    article_count: 1,
                    episode_count: 0,
                    model: None,
                    window_hours: 24,
                    generated_ms: now_ms(),
                    sources: Vec::new(),
                },
            )
            .unwrap();

        // The Default profile is protected; a normal profile deletes fine.
        assert!(store
            .profile_delete(crate::store::DEFAULT_PROFILE_ID)
            .is_err());
        store
            .profile_delete(alex.id)
            .expect("delete created profile");
        assert!(store.profile_delete(alex.id).is_err()); // gone
        assert_eq!(store.profiles_list().unwrap().len(), 1);
        assert_eq!(store.feed_articles_count(alex.id, 0).unwrap(), 0);
        assert!(store.feed_digests_list(alex.id).unwrap().is_empty());
        assert!(store.podcast_episodes_list(alex.id).unwrap().is_empty());
    }

    /// Favorites are isolated per profile: the same station can be starred by
    /// two profiles, un-starring hits only one, and deleting a profile
    /// cascades its favorites.
    #[test]
    fn favorites_are_scoped_per_profile() {
        let (_dir, store) = test_store("profiles-favorites");
        let partner = store.profile_create("Partner", "owl").expect("create");

        store
            .favorite_set(
                crate::store::DEFAULT_PROFILE_ID,
                "radio_ota",
                "101100",
                Some("KUPD"),
                true,
            )
            .expect("default star");
        store
            .favorite_set(partner.id, "radio_ota", "101100", None, true)
            .expect("partner star");

        let mine = store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
            .unwrap();
        let theirs = store.favorites_list(partner.id, "radio_ota").unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(theirs.len(), 1);
        assert_eq!(mine[0].name.as_deref(), Some("KUPD"));
        assert!(theirs[0].name.is_none());

        // Un-starring for one profile leaves the other untouched.
        store
            .favorite_set(
                crate::store::DEFAULT_PROFILE_ID,
                "radio_ota",
                "101100",
                None,
                false,
            )
            .expect("unstar default");
        assert!(store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
            .unwrap()
            .is_empty());
        assert_eq!(
            store.favorites_list(partner.id, "radio_ota").unwrap().len(),
            1
        );

        // Deleting the partner profile cascades its favorites.
        store.profile_delete(partner.id).expect("delete partner");
        assert!(store
            .favorites_list(partner.id, "radio_ota")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn bulk_favorite_changes_are_idempotent_and_scoped() {
        let (_dir, store) = test_store("bulk-favorites");
        let partner = store.profile_create("Partner", "owl").expect("create");
        store
            .favorite_set(
                crate::store::DEFAULT_PROFILE_ID,
                "radio",
                "station-radio",
                None,
                true,
            )
            .unwrap();
        store
            .favorite_set(partner.id, "iptv", "station-partner", None, true)
            .unwrap();

        let ids = vec![
            "station-a".to_string(),
            " station-b ".to_string(),
            "station-a".to_string(),
            String::new(),
        ];
        store
            .favorites_set_many(crate::store::DEFAULT_PROFILE_ID, "iptv", &ids, true)
            .unwrap();
        store
            .favorites_set_many(crate::store::DEFAULT_PROFILE_ID, "iptv", &ids, true)
            .unwrap();
        let own = store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "iptv")
            .unwrap();
        assert_eq!(
            own.iter().map(|favorite| favorite.station_id.as_str()).collect::<Vec<_>>(),
            vec!["station-a", "station-b"],
        );
        assert_eq!(
            store
                .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio")
                .unwrap()
                .len(),
            1,
        );
        assert_eq!(
            store.favorites_list(partner.id, "iptv").unwrap()[0].station_id,
            "station-partner",
        );

        store
            .favorites_set_many(
                crate::store::DEFAULT_PROFILE_ID,
                "iptv",
                &["station-a".to_string()],
                false,
            )
            .unwrap();
        let remaining = store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "iptv")
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].station_id, "station-b");
    }

    /// Internet-radio subscriptions keep the full directory record locally,
    /// per profile, in subscribe order. Re-saving refreshes the payload but
    /// must not reorder the lineup; unknown/malformed records are rejected.
    #[test]
    fn radio_subscriptions_round_trip_per_profile() {
        let (_dir, store) = test_store("radio-subscriptions");
        let partner = store.profile_create("Partner", "owl").expect("create");
        let default = crate::store::DEFAULT_PROFILE_ID;

        let a = serde_json::json!({
            "stationUuid": "uuid-a", "name": "Alpha", "url": "http://a",
            "tags": "news,jazz", "votes": 10
        });
        let b = serde_json::json!({
            "stationUuid": "uuid-b", "name": "Beta", "url": "http://b"
        });
        store.radio_subscription_save(default, &a).unwrap();
        store.radio_subscription_save(default, &b).unwrap();

        let rows = store.radio_subscriptions_list(default).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["stationUuid"], "uuid-a");
        assert_eq!(rows[0]["tags"], "news,jazz");
        assert_eq!(rows[1]["name"], "Beta");

        // A fresh payload (e.g. renamed/votes changed) stays in place.
        let a2 = serde_json::json!({
            "stationUuid": "uuid-a", "name": "Alpha HD", "url": "http://a2"
        });
        store.radio_subscription_save(default, &a2).unwrap();
        let rows = store.radio_subscriptions_list(default).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["name"], "Alpha HD");
        assert_eq!(rows[0]["url"], "http://a2");

        // Profiles stay isolated; deleting one drops its subscriptions.
        assert!(store
            .radio_subscriptions_list(partner.id)
            .unwrap()
            .is_empty());
        store.radio_subscription_save(partner.id, &b).unwrap();
        assert_eq!(store.radio_subscriptions_list(partner.id).unwrap().len(), 1);
        store.profile_delete(partner.id).unwrap();
        assert!(store
            .radio_subscriptions_list(partner.id)
            .unwrap()
            .is_empty());

        // Malformed records never land.
        assert!(store
            .radio_subscription_save(default, &serde_json::json!({ "name": "No id" }))
            .is_err());
        assert!(store
            .radio_subscription_save(default, &serde_json::json!({ "stationUuid": "  " }))
            .is_err());

        store.radio_subscription_remove(default, "uuid-a").unwrap();
        let rows = store.radio_subscriptions_list(default).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["stationUuid"], "uuid-b");
    }

    /// Podcast and RSS subscriptions are per-profile: the same feed URL can
    /// be subscribed by two profiles (the old feed_url-only PK would have
    /// collapsed them), and unsubscribing is scoped.
    #[test]
    fn podcast_and_feed_subscriptions_are_scoped_per_profile() {
        let (_dir, store) = test_store("profiles-subscriptions");
        let partner = store.profile_create("Partner", "owl").expect("create");

        let podcast = PodcastSubscription {
            feed_url: "https://example.test/show.xml".into(),
            podcast_id: 7,
            title: "The Show".into(),
            author: None,
            image: None,
            description: None,
            subscribed_at: "2026-10-05T00:00:00Z".into(),
        };
        store
            .podcast_sub(crate::store::DEFAULT_PROFILE_ID, &podcast)
            .expect("default podcast sub");
        store
            .podcast_sub(partner.id, &podcast)
            .expect("partner podcast sub");

        let feed = FeedSubscription {
            feed_url: "https://example.test/news.xml".into(),
            title: "News".into(),
            site_url: None,
            logo_url: None,
            description: None,
            subscribed_at: "2026-10-05T00:00:00Z".into(),
            last_fetched_at: None,
            latest_item_date: None,
            last_read_at: None,
        };
        store
            .feed_sub(crate::store::DEFAULT_PROFILE_ID, &feed)
            .expect("default feed sub");
        store.feed_sub(partner.id, &feed).expect("partner feed sub");

        assert_eq!(
            store
                .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(store.podcasts_list(partner.id).unwrap().len(), 1);
        assert_eq!(store.feeds_list(partner.id).unwrap().len(), 1);

        // Unsubscribing only removes the caller's row.
        store
            .podcast_unsub(
                crate::store::DEFAULT_PROFILE_ID,
                "https://example.test/show.xml",
            )
            .expect("default podcast unsub");
        assert!(store
            .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
            .unwrap()
            .is_empty());
        assert_eq!(store.podcasts_list(partner.id).unwrap().len(), 1);

        // Deleting a profile cascades its subscriptions.
        store.profile_delete(partner.id).expect("delete partner");
        assert!(store.feeds_list(partner.id).unwrap().is_empty());
    }

    /// The topic columns arrived after articles were already stored. An
    /// existing database must open — and that is why the topic INDEX is not in
    /// the schema batch: `CREATE TABLE IF NOT EXISTS` is a no-op there, so an
    /// index over a not-yet-added column aborts schema init before the ALTERs
    /// can run (the real app crashed exactly that way once).
    #[test]
    fn an_existing_articles_table_gains_the_topic_columns() {
        let dir = test_dir("topic-migration");
        let db_path = dir.join("test.sqlite");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE feed_articles (
                   profile_id INTEGER NOT NULL DEFAULT 1,
                   article_id TEXT NOT NULL,
                   feed_url TEXT NOT NULL,
                   provider TEXT NOT NULL,
                   category TEXT NOT NULL,
                   title TEXT NOT NULL,
                   link TEXT,
                   published TEXT,
                   published_ms INTEGER NOT NULL,
                   excerpt TEXT,
                   fetched_ms INTEGER NOT NULL,
                   PRIMARY KEY (profile_id, article_id)
                 );
                 INSERT INTO feed_articles VALUES
                   (1, 'a', 'https://npr.test/rss', 'NPR', 'News', 'Old story', NULL, NULL, 5, NULL, 5);",
            )
            .unwrap();
        }
        let store = Store::open(&db_path).expect("migrate a store that predates topics");
        let pending = store
            .feed_articles_untopiced(1, 0, 10)
            .expect("read pending articles");
        assert_eq!(pending.len(), 1, "the old row starts unfiled");
        store
            .feed_article_topics_set(
                1,
                &[(
                    "a".to_string(),
                    "Technology".to_string(),
                    Some("Historia vieja".to_string()),
                )],
            )
            .expect("file the old row");
        let filed = store
            .feed_articles_for_topic(1, "Technology", 0, 10)
            .expect("read by topic");
        assert_eq!(filed.len(), 1);
        assert_eq!(filed[0].title, "Old story");
        assert_eq!(filed[0].title_local.as_deref(), Some("Historia vieja"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pre-profiles database (old table shapes with existing rows) migrates
    /// on open: rows land in the Default profile and reopening is idempotent.
    #[test]
    fn legacy_tables_migrate_into_default_profile() {
        let dir = test_dir("profiles-migration");
        let db_path = dir.join("test.sqlite");
        {
            // Legacy shapes exactly as they existed before profiles.
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE favorites (
                   kind TEXT NOT NULL,
                   station_id TEXT NOT NULL,
                   name TEXT,
                   added_at_ms INTEGER NOT NULL,
                   PRIMARY KEY (kind, station_id)
                 );
                 CREATE TABLE podcast_subscriptions (
                   feed_url TEXT PRIMARY KEY,
                   podcast_id INTEGER NOT NULL,
                   title TEXT NOT NULL,
                   author TEXT,
                   image TEXT,
                   description TEXT,
                   subscribed_at TEXT NOT NULL
                 );
                 CREATE TABLE feed_subscriptions (
                   feed_url TEXT PRIMARY KEY,
                   title TEXT NOT NULL,
                   site_url TEXT,
                   logo_url TEXT,
                   description TEXT,
                   subscribed_at TEXT NOT NULL,
                   last_fetched_at TEXT,
                   latest_item_date TEXT,
                   last_read_at TEXT
                 );
                 INSERT INTO favorites VALUES ('radio_ota', '101100', 'KUPD 101.1', 42);
                 INSERT INTO podcast_subscriptions VALUES
                   ('https://example.test/show.xml', 7, 'The Show', NULL, NULL, NULL, '2026-09-01T00:00:00Z');
                 INSERT INTO feed_subscriptions VALUES
                   ('https://example.test/news.xml', 'News', NULL, NULL, NULL, '2026-09-01T00:00:00Z', NULL, NULL, NULL);",
            )
            .unwrap();
        }
        let store = Store::open(&db_path).expect("migrate legacy store");

        let favorites = store
            .favorites_list(crate::store::DEFAULT_PROFILE_ID, "radio_ota")
            .unwrap();
        assert_eq!(favorites.len(), 1);
        assert_eq!(favorites[0].station_id, "101100");
        assert_eq!(favorites[0].name.as_deref(), Some("KUPD 101.1"));
        assert_eq!(
            store
                .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .feeds_list(crate::store::DEFAULT_PROFILE_ID)
                .unwrap()
                .len(),
            1
        );

        // Reopening a migrated DB must not duplicate or lose rows.
        let reopened = Store::open(&db_path).expect("reopen migrated store");
        assert_eq!(
            reopened
                .podcasts_list(crate::store::DEFAULT_PROFILE_ID)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(reopened.profiles_list().unwrap().len(), 1);
    }

    fn article(id: &str, category: &str, provider: &str, published_ms: i64) -> FeedArticle {
        FeedArticle {
            article_id: id.into(),
            feed_url: format!("https://{provider}.test/rss"),
            provider: provider.into(),
            category: category.into(),
            topic: String::new(),
            title_local: None,
            title: format!("Story {id}"),
            link: Some(format!("https://{provider}.test/{id}")),
            published: None,
            published_ms,
            excerpt: Some("Excerpt".into()),
            content_html: None,
            fetched_ms: published_ms,
            image_url: None,
            author: None,
            tags: String::new(),
        }
    }

    /// Stored articles round-trip per profile/category, a re-fetch updates in
    /// place (never duplicates), and retention prunes old rows only.
    #[test]
    fn feed_articles_round_trip_upsert_and_prune() {
        let (_dir, store) = test_store("feed-articles");
        let now = now_ms();
        let rows = vec![
            article("a", "News", "npr", now),
            article("b", "News", "bbc", now - 1000),
            article("c", "Tech", "verge", now - 2000),
        ];
        assert_eq!(store.feed_articles_upsert(1, &rows).unwrap(), 3);
        assert_eq!(store.feed_articles_count(1, now - 10_000).unwrap(), 3);

        let news = store
            .feed_articles_for_category(1, "News", now - 10_000, 10)
            .unwrap();
        assert_eq!(news.len(), 2);
        assert_eq!(news[0].article_id, "a", "newest first");
        assert_eq!(news[0].provider, "npr");
        assert_eq!(
            store.feed_article_categories(1, now - 10_000).unwrap(),
            vec!["News".to_string(), "Tech".to_string()]
        );

        // Same id again: one row, updated title, no duplicate.
        let mut updated = article("a", "News", "npr", now);
        updated.title = "Story a (updated)".into();
        store.feed_articles_upsert(1, &[updated]).unwrap();
        let news = store
            .feed_articles_for_category(1, "News", now - 10_000, 10)
            .unwrap();
        assert_eq!(news.len(), 2);
        assert_eq!(news[0].title, "Story a (updated)");

        // Another profile sees nothing.
        assert_eq!(store.feed_articles_count(2, 0).unwrap(), 0);

        // Retention keeps the window.
        assert_eq!(store.feed_articles_prune(1, now - 1500).unwrap(), 1);
        assert_eq!(store.feed_articles_count(1, 0).unwrap(), 2);
    }

    /// An undated re-fetch carries the fetch time; it must not make the
    /// article look newer than the date the feed originally gave it.
    #[test]
    fn undated_refetch_never_bumps_published_ms() {
        let (_dir, store) = test_store("feed-articles-undated");
        let dated = article("a", "News", "npr", 1_000);
        store.feed_articles_upsert(1, &[dated]).unwrap();
        store
            .feed_articles_upsert(1, &[article("a", "News", "npr", 9_000)])
            .unwrap();
        let rows = store.feed_articles_since(1, 0, 10).unwrap();
        assert_eq!(rows[0].published_ms, 9_000);

        // A genuinely older value never rewinds a stored newer one.
        store
            .feed_articles_upsert(1, &[article("a", "News", "npr", 500)])
            .unwrap();
        let rows = store.feed_articles_since(1, 0, 10).unwrap();
        assert_eq!(rows[0].published_ms, 9_000);
    }

    fn podcast_episode(id: &str, published_ms: i64) -> PodcastEpisode {
        PodcastEpisode {
            episode_id: id.into(),
            feed_url: "https://show.test/rss".into(),
            podcast_title: "The Show".into(),
            title: format!("Episode {id}"),
            link: Some(format!("https://show.test/{id}")),
            audio_url: Some(format!("https://cdn.test/{id}.mp3")),
            published: None,
            published_ms,
            duration_seconds: Some(1800),
            file_path: None,
            download_state: "pending".into(),
            download_error: None,
            bytes: None,
            transcript_state: "pending".into(),
            transcript_error: None,
            transcript_chars: None,
            summary: None,
            summary_model: None,
            summarized_ms: None,
            chapters: None,
            chapters_ms: None,
            wanted: true,
            requested: false,
            updated_ms: published_ms,
            topic: String::new(),
        }
    }

    /// Episode metadata re-upserts without wiping pipeline state, the wanted
    /// flag follows the newest set, and retention only prunes unwanted rows.
    #[test]
    fn podcast_episodes_state_survives_rediscovery_and_prunes() {
        let (_dir, store) = test_store("podcast-episodes");
        let now = now_ms();
        store
            .podcast_episodes_upsert(
                1,
                &[
                    podcast_episode("a", now),
                    podcast_episode("b", now - 1000),
                    podcast_episode("c", now - 2000),
                ],
            )
            .unwrap();
        assert_eq!(store.podcast_episodes_list(1).unwrap().len(), 3);

        // Finish episode "a" through the pipeline.
        store
            .podcast_episode_download(
                1,
                "a",
                "downloaded",
                Some("C:/cache/a.mp3"),
                Some(1234),
                None,
            )
            .unwrap();
        store
            .podcast_episode_transcript(1, "a", "done", Some(5000), None)
            .unwrap();
        store
            .podcast_episode_summary(1, "a", "A fine episode.", Some("qwen3.5"))
            .unwrap();

        // Re-discovery (same URL, new title) must keep all of that.
        let mut again = podcast_episode("a", now);
        again.title = "Episode a (renamed)".into();
        store.podcast_episodes_upsert(1, &[again]).unwrap();
        let a = store
            .podcast_episodes_list(1)
            .unwrap()
            .into_iter()
            .find(|e| e.episode_id == "a")
            .unwrap();
        assert_eq!(a.title, "Episode a (renamed)");
        assert_eq!(a.download_state, "downloaded");
        assert_eq!(a.file_path.as_deref(), Some("C:/cache/a.mp3"));
        assert_eq!(a.transcript_state, "done");
        assert_eq!(a.summary.as_deref(), Some("A fine episode."));

        // Timeline chapters round-trip as JSON and survive re-discovery too.
        assert!(a.chapters.is_none());
        let chapters = vec![
            PodcastChapter {
                start_seconds: 0,
                title: "Cold open".into(),
            },
            PodcastChapter {
                start_seconds: 754,
                title: "Interview: Ada Lovelace".into(),
            },
        ];
        store
            .podcast_episode_chapters(1, "a", Some(&chapters))
            .unwrap();
        store
            .podcast_episodes_upsert(1, &[podcast_episode("a", now)])
            .unwrap();
        let a = store
            .podcast_episodes_list(1)
            .unwrap()
            .into_iter()
            .find(|e| e.episode_id == "a")
            .unwrap();
        assert_eq!(a.chapters.as_deref(), Some(chapters.as_slice()));
        assert!(a.chapters_ms.unwrap_or(0) > 0);
        // The webview reads the camelCase JSON straight off the command.
        let json = serde_json::to_value(&a).unwrap();
        assert_eq!(json["chapters"][1]["startSeconds"], serde_json::json!(754));
        assert_eq!(
            json["chapters"][1]["title"],
            serde_json::json!("Interview: Ada Lovelace")
        );

        // Show has three episodes but only the newest is wanted now.
        store
            .podcast_episodes_mark_wanted(1, "https://show.test/rss", &["a".into()])
            .unwrap();
        let listed = store.podcast_episodes_list(1).unwrap();
        assert_eq!(listed.iter().filter(|e| e.wanted).count(), 1);

        // Only the newest episode survives the retained window; untagged from
        // the wanted set or not, everything past it goes.
        let files = store.podcast_episodes_trim(1, 1).unwrap();
        assert!(files.is_empty(), "only rows with a file return paths");
        let left = store.podcast_episodes_list(1).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].episode_id, "a");

        // Unsubscribe cleanup returns the local files and removes the rows.
        let files = store
            .podcast_episodes_forget_feed(1, "https://show.test/rss")
            .unwrap();
        assert_eq!(files, vec!["C:/cache/a.mp3".to_string()]);
        assert!(store.podcast_episodes_list(1).unwrap().is_empty());
    }

    /// A requested episode is the user's own ask — the only way a VIDEO
    /// podcast is ever captured — and must survive retention. Pruning it
    /// deleted the downloaded audio and made every later analysis fetch the
    /// same episode again.
    #[test]
    fn requested_podcast_episodes_are_never_pruned() {
        let (_dir, store) = test_store("podcast-requested-retention");
        let now = now_ms();
        let month_ago = now - 30 * 24 * 60 * 60 * 1000;
        let mut asked = podcast_episode("video-old", month_ago);
        asked.wanted = false;
        asked.requested = true;
        let mut auto_old = podcast_episode("auto-old", month_ago);
        auto_old.wanted = false;
        store
            .podcast_episodes_upsert(1, &[asked, auto_old, podcast_episode("auto-new", now)])
            .unwrap();
        for (id, path) in [
            ("video-old", "C:/cache/video.m4a"),
            ("auto-old", "C:/cache/auto.mp3"),
            ("auto-new", "C:/cache/new.mp3"),
        ] {
            store
                .podcast_episode_download(1, id, "downloaded", Some(path), Some(10), None)
                .unwrap();
        }

        // Keep one: the newest automatic capture. The month-old automatic one
        // is outside the window, the user's own ask never is.
        let files = store.podcast_episodes_trim(1, 1).unwrap();
        assert_eq!(
            files,
            vec!["C:/cache/auto.mp3".to_string()],
            "only the automatic capture is swept"
        );
        let left = store.podcast_episodes_list(1).unwrap();
        let ids: Vec<&str> = left.iter().map(|e| e.episode_id.as_str()).collect();
        assert_eq!(ids, vec!["auto-new", "video-old"]);
        let asked_left = left.iter().find(|e| e.episode_id == "video-old").unwrap();
        assert_eq!(asked_left.download_state, "downloaded");
        assert_eq!(asked_left.file_path.as_deref(), Some("C:/cache/video.m4a"));
    }

    /// Retention is a count per show, and what a swept capture added to the
    /// knowledge index is NOT part of that table: dropping the episode must
    /// not unlearn the source.
    #[test]
    fn podcast_retention_keeps_the_newest_few_per_show() {
        let (_dir, store) = test_store("podcast-retention-window");
        let now = now_ms();
        let rows = vec![
            podcast_episode("new", now),
            podcast_episode("mid", now - 60_000),
            podcast_episode("old", now - 120_000),
        ];
        store.podcast_episodes_upsert(1, &rows).unwrap();
        for row in &rows {
            store
                .podcast_episode_download(
                    1,
                    &row.episode_id,
                    "downloaded",
                    Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                    Some(10),
                    None,
                )
                .unwrap();
        }

        let files = store.podcast_episodes_trim(1, 2).unwrap();
        assert_eq!(files, vec!["C:/cache/old.mp3".to_string()]);
        let ids: Vec<String> = store
            .podcast_episodes_list(1)
            .unwrap()
            .into_iter()
            .map(|e| e.episode_id)
            .collect();
        assert_eq!(ids, vec!["new".to_string(), "mid".to_string()]);
        // Raising the number keeps what is left (nothing to un-delete, no
        // rows invented), and a second sweep of the same window is a no-op.
        assert!(store.podcast_episodes_trim(1, 5).unwrap().is_empty());
        assert_eq!(store.podcast_episodes_list(1).unwrap().len(), 2);
    }

    /// The card's own trim applies the same window to ONE show: the other
    /// subscriptions keep their captures, and a requested episode stays put (it
    /// is never counted against the window nor swept).
    #[test]
    fn podcast_trim_feed_leaves_other_shows_alone() {
        let (_dir, store) = test_store("podcast-trim-feed");
        let now = now_ms();
        let mut rows = vec![
            podcast_episode("new", now),
            podcast_episode("mid", now - 60_000),
            podcast_episode("old", now - 120_000),
        ];
        let mut other = vec![
            podcast_episode("other-new", now),
            podcast_episode("other-old", now - 60_000),
        ];
        for row in other.iter_mut() {
            row.feed_url = "https://other.test/rss".into();
        }
        rows.append(&mut other);
        store.podcast_episodes_upsert(1, &rows).unwrap();
        for row in &rows {
            store
                .podcast_episode_download(
                    1,
                    &row.episode_id,
                    "downloaded",
                    Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                    Some(10),
                    None,
                )
                .unwrap();
        }

        let files = store
            .podcast_episodes_trim_feed(1, "https://show.test/rss", 2)
            .unwrap();
        assert_eq!(files, vec!["C:/cache/old.mp3".to_string()]);

        let left: Vec<String> = store
            .podcast_episodes_list(1)
            .unwrap()
            .into_iter()
            .map(|e| e.episode_id)
            .collect();
        assert_eq!(left.len(), 4);
        assert!(left.contains(&"new".to_string()));
        assert!(left.contains(&"mid".to_string()));
        assert!(left.contains(&"other-new".to_string()));
        assert!(left.contains(&"other-old".to_string()));
        assert!(!left.contains(&"old".to_string()));
    }

    /// A show can carry its own window, and every sweep uses it: the global
    /// count still governs its siblings, clearing the override puts the global
    /// count back, and a number outside the range is refused rather than
    /// silently clamped (a typed 0 must not become 1 behind the user's back).
    #[test]
    fn a_show_can_keep_its_own_number_of_episodes() {
        let (_dir, store) = test_store("podcast-keep-override");
        let now = now_ms();
        let mut rows = vec![
            podcast_episode("show-new", now),
            podcast_episode("show-mid", now - 60_000),
            podcast_episode("show-old", now - 120_000),
        ];
        let mut other = vec![
            podcast_episode("other-new", now),
            podcast_episode("other-old", now - 60_000),
        ];
        for row in other.iter_mut() {
            row.feed_url = "https://other.test/rss".into();
        }
        rows.append(&mut other);
        store.podcast_episodes_upsert(1, &rows).unwrap();
        for row in &rows {
            store
                .podcast_episode_download(
                    1,
                    &row.episode_id,
                    "downloaded",
                    Some(&format!("C:/cache/{}.mp3", row.episode_id)),
                    Some(10),
                    None,
                )
                .unwrap();
        }

        store.pref_set(crate::podcast_ai::KEEP_PREF, "1").unwrap();
        assert_eq!(
            crate::podcast_ai::keep_for(&store, "https://show.test/rss"),
            1
        );
        assert_eq!(
            crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", Some(2)).unwrap(),
            2
        );
        assert_eq!(
            crate::podcast_ai::keep_for(&store, "https://other.test/rss"),
            1,
            "a sibling keeps the global count"
        );
        assert!(crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", Some(0)).is_err());

        // One sweep reads every show's own number: this one sheds one episode,
        // its sibling sheds one of two.
        let removed = crate::podcast_ai::trim(&store, 1, std::path::Path::new("C:/cache"));
        assert_eq!(
            removed, 2,
            "one outside this show's window, one outside the sibling's"
        );
        let left: Vec<String> = store
            .podcast_episodes_list(1)
            .unwrap()
            .into_iter()
            .map(|e| e.episode_id)
            .collect();
        assert_eq!(left.len(), 3);
        assert!(left.contains(&"other-new".to_string()));
        assert!(!left.contains(&"show-old".to_string()));

        // Clearing it puts the global count back for this show.
        assert_eq!(
            crate::podcast_ai::set_keep_for(&store, "https://show.test/rss", None).unwrap(),
            1
        );
        assert!(crate::podcast_ai::keep_overrides(&store).is_empty());
    }

    /// Briefings are one row per (profile, category), listed newest first.
    #[test]
    fn feed_digests_round_trip_and_prune() {
        let (_dir, store) = test_store("feed-digests");
        let digest = |category: &str, generated_ms: i64| FeedDigest {
            category: category.into(),
            summary: format!("{category} summary"),
            providers: vec!["npr".into(), "bbc".into()],
            article_count: 4,
            episode_count: 2,
            model: Some("qwen3.5".into()),
            window_hours: 24,
            generated_ms,
            sources: Vec::new(),
        };
        store.feed_digest_put(1, &digest("News", 200)).unwrap();
        store.feed_digest_put(1, &digest("Tech", 100)).unwrap();
        // Replacing the same category updates in place.
        let mut replaced = digest("News", 300);
        replaced.summary = "newer".into();
        // The minutes the prompt read travel with the digest, so the card can
        // print them without re-reading the transcript.
        replaced.sources = vec![BriefingEpisodeSource {
            episode_id: "ep-1".into(),
            spans: vec![BriefingSpan {
                start_seconds: 240,
                end_seconds: 420,
            }],
        }];
        store.feed_digest_put(1, &replaced).unwrap();

        let list = store.feed_digests_list(1).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].category, "News");
        assert_eq!(list[0].summary, "newer");
        assert_eq!(
            list[0].providers,
            vec!["npr".to_string(), "bbc".to_string()]
        );
        assert_eq!(list[0].sources, replaced.sources);
        // Both sources ride one row: a category's articles and episodes.
        assert_eq!(list[0].article_count, 4);
        assert_eq!(list[0].episode_count, 2);
        assert!(store.feed_digests_list(2).unwrap().is_empty());

        assert_eq!(
            store
                .feed_digests_prune_missing(1, &["News".to_string()])
                .unwrap(),
            1
        );
        assert_eq!(store.feed_digests_list(1).unwrap().len(), 1);
    }

    /// A person's own category answer wins over the model's, and the page can
    /// tell the three states apart: a label, `''` (asked, nothing fitted) and
    /// NULL (never asked, so the background pass still will).
    ///
    /// The three states are the picker's whole reason for existing — with the
    /// last two collapsed into `''` a hand-picked "no category" would render as
    /// "automatic" and a hand-picked label would vanish on the next listing.
    #[test]
    fn a_hand_picked_category_wins_and_can_be_handed_back_to_the_model() {
        let (dir, store) = test_store("entity-category-override");
        let mention = |key: &str, kind: &str, category: &str| EntityMention {
            entity_key: key.into(),
            name: key.into(),
            kind: kind.into(),
            category: category.into(),
            relation: "mentioned".into(),
            ..Default::default()
        };
        let analysis = SourceAnalysis {
            source_kind: "article".into(),
            source_id: "a1".into(),
            state: "done".into(),
            published_ms: 10,
            ..Default::default()
        };
        store
            .source_analysis_put(
                1,
                &analysis,
                &[
                    mention("the bear", "thing", "Animal"),
                    mention("honda", "org", ""),
                    // A name the model was never asked about (a row from before
                    // categories existed has NULL here, not '').
                    mention("passport", "thing", ""),
                ],
            )
            .unwrap();
        let category = |key: &str| {
            store
                .entities_list(1, key, 10)
                .unwrap()
                .into_iter()
                .find(|e| e.key == key)
                .unwrap()
                .category
        };
        assert_eq!(category("the bear"), Some("Animal".to_string()));
        assert_eq!(category("honda"), Some(String::new()));
        assert_eq!(store.entity_kind_of(1, "the bear").unwrap().as_deref(), Some("thing"));

        // The person's answer replaces the model's.
        assert_eq!(
            store
                .entity_category_override(1, "the bear", Some("Television series"))
                .unwrap(),
            1
        );
        assert_eq!(category("the bear"), Some("Television series".to_string()));

        // "None of them" is an answer the model must not be asked again.
        store.entity_category_override(1, "the bear", Some("")).unwrap();
        assert_eq!(category("the bear"), Some(String::new()));
        let missing: Vec<String> = store
            .entities_missing_category(1, 10)
            .unwrap()
            .into_iter()
            .map(|(key, ..)| key)
            .collect();
        assert!(!missing.contains(&"the bear".to_string()));

        // Back to automatic: NULL, which the backfill reads as "ask again" and
        // the page renders as the automatic state rather than a chosen blank.
        store.entity_category_override(1, "the bear", None).unwrap();
        assert_eq!(category("the bear"), None);
        assert!(store
            .entities_missing_category(1, 10)
            .unwrap()
            .iter()
            .any(|(key, ..)| key == "the bear"));

        // One decision per entity, merged or not: the alias's rows follow.
        store.entity_alias_set(1, "bear", "the bear").unwrap();
        let second = SourceAnalysis {
            source_id: "a2".into(),
            ..analysis.clone()
        };
        store
            .source_analysis_put(1, &second, &[mention("bear", "thing", "")])
            .unwrap();
        assert_eq!(
            store
                .entity_category_override(1, "the bear", Some("Film"))
                .unwrap(),
            2
        );
        assert_eq!(category("the bear"), Some("Film".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
