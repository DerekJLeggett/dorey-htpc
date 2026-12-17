//! PSIP (ATSC A/65) EPG parsing for the desktop shell — the EPG twin of
//! `native_tuner`'s PAT/PMT/TVCT path.
//!
//! Tables ride MPEG sections; MGT/STT (and TVCT) arrive on the base PID
//! 0x1FFB, EIT/ETT PIDs are declared by the MGT. Every section this module
//! decodes comes from the kernel demux with DMX_CHECK_CRC (read_table), so
//! no CRC re-verification happens here.
//!
//! Verified against on-air Phoenix captures (2026-09-25, NESDR v5):
//!
//!   MGT  — both stations carry it at 0x1FFB. table_type is a 12-bit id
//!          ((b<<8)|c — a 16-bit read mislabels EIT-4..7 as 0x0Exx) and
//!          tables_defined is 12-bit too. RF 31 declares EIT-0..7 @
//!          0x1D00–0x1D07 + ETT-0..7 @ 0x1E00–0x1E07; RF 33 declares
//!          EIT-0..3 @ 0x1388–0x138B + ETT-0..3 @ 0x1408–0x140B. The ETT
//!          table types are 0x0200+k on both encoders, 1:1 with EIT-k.
//!   EIT  — event() is bit-exact per libdvbpsi's atsc_eit decoder:
//!          event_id 14 bits, start_time 32, etm_location 2, duration 20
//!          (b6 lo nibble — NOT the DVB 16-bit form), title_length 8 bits,
//!          title MSS, then 12-bit descriptors_length. Reading title_length
//!          as 12 bits is the canonical wrong parse: it swallows the
//!          descriptor-length bytes and yields "empty titles on air"
//!          (scratch-decoder trap — the titles were always there).
//!   ETT  — event-ETT sections are keyed by ext_id
//!          `(source_id << 2) | etm_location`: 355/355 events join across
//!          both muxes with that rule (the textbook 0x8000|event_id matched
//!          0/355 on air). Channel ETTs (CETT) share the same PIDs; their
//!          ext_ids are small source ids and simply never match an event.
//!          ETT_message also does not start at a fixed offset here (3–4
//!          encoder-private prefix bytes before the MSS) — parse_ett
//!          locates it by exact-consumption scan.
//!   STT  — GPS anchor. Both Phoenix stations broadcast a dead encoder
//!          clock (2006-09-17, −7314 days): event times are only ever
//!          displayed relative to the STT anchor, never raw-converted.
//!   EAS  — zero CRC-valid DCCTs on either mux in 70 s of capture: this
//!          market broadcasts no EAS data; nothing to parse (recorded so
//!          the absence isn't re-investigated later).
//!
//! Sections too small for their table's header are rejected up front —
//! real streams carry fragmented junk "sections" (a 4-byte 0xCB fragment
//! crashed the scratch decoder; the kernel CRC filter alone doesn't
//! exclude it).

/// Parse the Master Guide Table (table_id 0xC7) → declared PSIP tables.
pub fn parse_mgt(section: &[u8]) -> Vec<MgtTable> {
    // Header: tid(1)+len(2)+ext(2)+ver(1)+sec(1)+last(1)+protocol(1) = 9
    // bytes, then tables_defined is a 12-bit field spanning bytes 9–10.
    if section.len() < 13 || section[0] != 0xC7 {
        return Vec::new();
    }
    let table_count = (((section[9] & 0x0F) as u16) << 8) | section[10] as u16;
    let mut out = Vec::new();
    let mut i = 11;
    for _ in 0..table_count {
        if i + 11 > section.len() {
            break;
        }
        out.push(MgtTable {
            table_type: ((section[i] as u16) << 8) | section[i + 1] as u16,
            pid: (((section[i + 2] & 0x1F) as u16) << 8) | section[i + 3] as u16,
        });
        i += 11;
    }
    out
}

/// One MGT-declared table: the A/65 table_type and its PID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MgtTable {
    pub table_type: u16,
    pub pid: u16,
}

impl MgtTable {
    /// EIT-k (k = 0..127): table_type 0x0100 + k.
    pub fn is_eit(&self) -> bool {
        (0x0100..=0x017F).contains(&self.table_type)
    }
    /// ETT-k (k = 0..127): table_type 0x0200 + k (both captured encoders
    /// declare ETTs this way, 1:1 with their EIT count).
    pub fn is_ett(&self) -> bool {
        (0x0200..=0x027F).contains(&self.table_type)
    }
    /// The k in EIT-k / ETT-k.
    pub fn eit_index(&self) -> u16 {
        self.table_type & 0xFF
    }
}

/// Parse a System Time Table (table_id 0xCD) → station GPS seconds.
/// The upper bit of a GPS second is reserved and stations set it; mask it.
pub fn parse_stt_gps_seconds(section: &[u8]) -> Option<u32> {
    if section.len() < 14 || section[0] != 0xCD {
        return None;
    }
    Some(u32::from_be_bytes([section[9], section[10], section[11], section[12]]) & 0x7FFF_FFFF)
}

/// A/65 §6.8 multiple string structure → display text. Handles the two
/// segment encodings seen on air: mode 0x00 (ASCII with 0x10-escape
/// triplets for extended chars, 0x8A → em dash) and 0x3F (UTF-16BE — the
/// TVCT short_name encoding). Compressed segments (Huffman/Gzip,
/// compression_type != 0) are skipped: those payloads are not text.
pub fn multiple_string_structure(b: &[u8]) -> String {
    let mut out = String::new();
    if b.is_empty() {
        return out;
    }
    let nstrings = b[0] as usize;
    if nstrings > 8 {
        return out; // implausible — protects against junk payloads
    }
    let mut i = 1;
    for _ in 0..nstrings {
        if i + 4 > b.len() {
            break;
        }
        i += 3; // ISO-639 language code
        if i >= b.len() {
            break;
        }
        let nsegments = b[i] as usize;
        i += 1;
        for _ in 0..nsegments {
            if i + 4 > b.len() {
                return out;
            }
            let compression = b[i];
            let mode = b[i + 1];
            // number_bytes is an 8-bit field (capture-verified: the working
            // TVCT parser in native_tuner reads p[7] as one byte, and the
            // EIT titles only decode when the length is 8 bits — a 16-bit
            // read was the root cause of every "empty title on air" decode).
            let n = (b[i + 2] as usize).min(b.len().saturating_sub(i + 3));
            let raw = &b[i + 3..i + 3 + n];
            if compression == 0 && mode == 0x3F {
                out.extend(raw.chunks_exact(2).map(|p| {
                    char::from_u32(u16::from_be_bytes([p[0], p[1]]) as u32).unwrap_or('\u{FFFD}')
                }));
            } else if compression == 0 && mode == 0x00 {
                let mut k = 0;
                while k < raw.len() {
                    if raw[k] == 0x10 && k + 2 < raw.len() {
                        // A/65 §6.8: 0x10 + 16-bit code → Unicode char.
                        let u = ((raw[k + 1] as u32) << 8) | raw[k + 2] as u32;
                        out.push(char::from_u32(u).unwrap_or('\u{FFFD}'));
                        k += 3;
                        continue;
                    }
                    match raw[k] {
                        0x8A => out.push('—'),   // em dash (on-air long names)
                        0x00..=0x1F | 0x7F => {} // skip control bytes
                        c => out.push(c as char),
                    }
                    k += 1;
                }
            }
            i += 4 + n;
        }
    }
    out.trim().to_string()
}

/// One EIT event row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EitEvent {
    pub event_id: u16,
    /// GPS seconds in the station's clock (see parse_stt_gps_seconds).
    pub start_gps: u32,
    pub duration_seconds: u32,
    /// A/65 etm_location — the low 2 bits of the ETT join key.
    pub etm_location: u8,
    /// Decoded multiple-string-structure title ("Scorpion", "I, Robot").
    pub title: String,
    /// On-air rating text ("TV-PG", "TV-14") when the section carries a
    /// Content Advisory descriptor; None otherwise. See advisory_rating.
    pub rating: Option<String>,
}

/// A/65 event(): title is an 8-bit length, duration is 20 bits spanning
/// b6's low nibble + b7 + b8 — both fields were mis-parsed (12-bit title,
/// 16-bit DVB duration) before the on-air fixtures pinned them.
pub fn parse_eit_with_source(section: &[u8]) -> (u16, Vec<EitEvent>) {
    let mut events = Vec::new();
    if section.len() < 14 || section[0] != 0xCB {
        return (0, events);
    }
    let source_id = u16::from_be_bytes([section[3], section[4]]);
    let num_events = section[9] as usize;
    let end = section.len() - 4; // trailing CRC32
    let mut j = 10;
    for _ in 0..num_events {
        if j + 10 > end {
            break;
        }
        let event_id = (((section[j] & 0x3F) as u16) << 8) | section[j + 1] as u16;
        let start_gps = u32::from_be_bytes([
            section[j + 2],
            section[j + 3],
            section[j + 4],
            section[j + 5],
        ]);
        let etm_location = (section[j + 6] & 0x30) >> 4;
        let duration_seconds = (((section[j + 6] & 0x0F) as u32) << 16)
            | ((section[j + 7] as u32) << 8)
            | section[j + 8] as u32;
        let title_len = section[j + 9] as usize;
        let dlen_at = j + 10 + title_len;
        if dlen_at + 2 > end {
            break;
        }
        let title = multiple_string_structure(&section[j + 10..dlen_at]);
        let dlen = (((section[dlen_at] & 0x0F) as u16) << 8) | section[dlen_at + 1] as u16;
        let desc_end = (dlen_at + 2 + dlen as usize).min(end);
        let desc = &section[dlen_at + 2..desc_end];

        // Content Advisory descriptor (tag 0x87 on these muxes): the
        // human-readable rating rides as an MSS inside the payload.
        // Walk descriptors defensively (lengths are station-authored).
        let mut rating = None;
        let mut k = 0;
        while k + 2 <= desc.len() {
            let len = desc[k + 1] as usize;
            let dend = (k + 2 + len).min(desc.len());
            if desc[k] == 0x87 && rating.is_none() {
                rating = advisory_rating_text(&desc[k + 2..dend]);
            }
            k = dend;
        }
        events.push(EitEvent {
            event_id,
            start_gps,
            duration_seconds,
            etm_location,
            title,
            rating,
        });
        j = dlen_at + 2 + dlen as usize;
    }
    (source_id, events)
}

/// The on-air Content Advisory payload is `region_count/region/dims`
/// bytes followed by an MSS with the rating text ("TV-PG"). Rather than
/// decode station-specific dimensions from memory, try every offset for
/// an MSS that consumes the payload exactly and yields text — unique in
/// all captured advisories (byte 0 as count fails: 0xC1 → 193 strings).
fn advisory_rating_text(payload: &[u8]) -> Option<String> {
    if payload.len() < 8 {
        return None;
    }
    for start in 0..payload.len().saturating_sub(8) {
        let text = multiple_string_structure(&payload[start..]);
        if !text.is_empty() && text.len() + 2 <= payload.len() - start {
            // Exact-consumption check: the MSS must be the payload tail.
            let consumed = mss_consumed(&payload[start..]);
            if consumed == payload.len() - start {
                return Some(text);
            }
        }
    }
    None
}

/// Bytes a well-formed MSS occupies (0 when malformed / truncated).
fn mss_consumed(b: &[u8]) -> usize {
    if b.is_empty() {
        return 0;
    }
    let nstrings = b[0] as usize;
    if nstrings == 0 || nstrings > 8 {
        return 0;
    }
    let mut i = 1;
    for _ in 0..nstrings {
        if i + 4 > b.len() {
            return 0;
        }
        i += 3;
        let nsegments = b[i] as usize;
        i += 1;
        if nsegments == 0 || nsegments > 16 {
            return 0;
        }
        for _ in 0..nsegments {
            if i + 3 > b.len() {
                return 0;
            }
            let n = b[i + 2] as usize; // number_bytes: 8-bit (see mss doc)
            i += 3 + n;
            if i > b.len() {
                return 0;
            }
        }
    }
    i
}

/// Parse one ETT section (table_id 0xCC) → (ext_id, text). Event ETTs are
/// keyed `(source_id << 2) | etm_location` (355/355 on-air join); see the
/// module docs for the CETT caveat.
///
/// ETT_message does not start at a fixed offset on these encoders: after
/// protocol_version, RF 31 carries 4 prefix bytes (00 08 03 92) and RF 33
/// carries 3 (02 4e aa) where A/65 puts the MSS directly. Real-world ETTs
/// add encoder-private padding of varying width, so the MSS is located by
/// exact-consumption scan — a well-formed MSS fills its payload exactly.
pub fn parse_ett(section: &[u8]) -> Option<(u16, String)> {
    if section.len() < 14 || section[0] != 0xCC {
        return None;
    }
    let ext_id = u16::from_be_bytes([section[3], section[4]]);
    let payload = &section[9..section.len() - 4];
    for start in 0..payload.len() {
        let tail = &payload[start..];
        if tail.len() >= 8 && mss_consumed(tail) == tail.len() {
            let text = multiple_string_structure(tail);
            if !text.is_empty() {
                return Some((ext_id, text));
            }
        }
    }
    Some((ext_id, multiple_string_structure(payload)))
}

// ---- Live fetch (adapter + demux; bench box / desktop app only) ----------
//
// The parsers above compile everywhere (the fixture tests run on any host);
// this half talks to /dev/dvb and exists only where native_tuner does.
// EpgGuide, EpgProgress & co. are always compiled: commands.rs's non-Linux
// tuner_epg_fetch stub returns its error as a value of these types.

/// One stage of a live EPG fetch, surfaced to the webview by polling
/// `tuner_epg_status` (same pattern as the scan jobs). The fetch promise
/// only resolves at the very end, so without this the UI would show a
/// featureless "~20 s" spinner through the whole mux read.
#[derive(Debug, Clone, Serialize)]
pub struct EpgProgress {
    /// "tuning" | "tables" | "eit" | "ett" | "done".
    pub stage: String,
    /// Steps completed within the stage (PIDs collected so far).
    pub done: usize,
    /// Total steps in the stage (0 when the stage isn't step-shaped).
    pub total: usize,
}

use serde::Serialize;
#[cfg(all(target_os = "linux", not(mobile)))]
use std::collections::{BTreeMap, HashMap, HashSet};
#[cfg(all(target_os = "linux", not(mobile)))]
use std::sync::Mutex;
#[cfg(all(target_os = "linux", not(mobile)))]
use std::time::{Duration, Instant};

/// Latest EPG-fetch stage (`tuner_epg_status` reads it). Only the most
/// recent fetch reports; adapter arbitration already prevents two fetches
/// from running at once, so a single slot is enough.
#[cfg(all(target_os = "linux", not(mobile)))]
static EPG_PROGRESS: Mutex<Option<EpgProgress>> = Mutex::new(None);

/// Record a stage transition (best-effort — a poisoned lock must never
/// take down a fetch that is holding the tuner).
#[cfg(all(target_os = "linux", not(mobile)))]
fn set_progress(stage: &str, done: usize, total: usize) {
    if let Ok(mut guard) = EPG_PROGRESS.lock() {
        *guard = Some(EpgProgress {
            stage: stage.into(),
            done,
            total,
        });
    }
}

/// Progress poll for commands.rs (None until the first fetch this session).
#[cfg(all(target_os = "linux", not(mobile)))]
pub fn epg_progress() -> Option<EpgProgress> {
    EPG_PROGRESS.lock().ok().and_then(|g| g.clone())
}

/// EPG rows for one virtual channel (events sorted by start).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgChannelGuide {
    pub vchannel: String,
    pub short_name: String,
    pub source_id: u16,
    pub program_number: u16,
    pub events: Vec<EpgEventRow>,
}

/// One guide row. `start_offset_seconds` is relative to the STT anchor
/// (negative = already running) — stations with dead encoder clocks (both
/// Phoenix muxes, −7314 days) still produce correct on-air schedules.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgEventRow {
    pub event_id: u16,
    pub start_offset_seconds: i64,
    pub duration_seconds: u32,
    pub title: String,
    pub description: Option<String>,
    pub rating: Option<String>,
}

/// The whole mux's guide as delivered to the webview.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgGuide {
    pub rf: u8,
    /// Station GPS seconds at the STT read — the "now" all offsets hang
    /// from.
    pub station_gps_seconds: u32,
    /// Station clock minus real clock, in days (−7314 in Phoenix: the UI
    /// shows absolute times from this anchor at its own risk).
    pub station_clock_age_days: i64,
    pub channels: Vec<EpgChannelGuide>,
}

/// Per-PID section collection: read_table until the deadline, dedup by
/// section bytes, stop early when nothing new arrives for ~1.6 s. One PSIP
/// PID interleaves several subtables (per-source sections share a PID).
#[cfg(all(target_os = "linux", not(mobile)))]
fn collect_sections(adapter: u32, pid: u16, table_id: u8, budget: Duration) -> Vec<Vec<u8>> {
    let deadline = Instant::now() + budget;
    let mut seen: HashSet<Vec<u8>> = HashSet::new();
    let mut last_new = Instant::now();
    while Instant::now() < deadline && last_new.elapsed() < Duration::from_millis(1600) {
        match crate::native_tuner::read_table(adapter, pid, table_id, 0, Duration::from_millis(700))
        {
            Ok(sec) => {
                if seen.insert(sec) {
                    last_new = Instant::now();
                }
            }
            // No section in this poll window — keep trying until the
            // staleness check exits the loop (sections repeat every ~1–2 s
            // on a healthy mux; one missed window must not truncate).
            Err(_) => {}
        }
    }
    seen.into_iter().collect()
}

/// Fetch the mux's EPG: STT anchor → MGT (EIT/ETT PIDs; standard-PID
/// fallback) → TVCT channel map → EIT-0..3 (12 h) + ETT descriptions.
/// Holds the adapter for the whole read (~10–25 s on air). Stage
/// transitions land in EPG_PROGRESS for the webview's status poll.
#[cfg(all(target_os = "linux", not(mobile)))]
pub fn fetch_epg(adapter: u32, rf: u8) -> Result<EpgGuide, String> {
    let freq = crate::tuner::atsc_center_frequency_hz(rf as i32)
        .ok_or_else(|| format!("rf {rf} is not a valid ATSC channel (14–69)"))?;
    crate::native_tuner::claim_adapter(adapter)?;
    set_progress("tuning", 0, 0);
    let outcome = fetch_epg_on_adapter(adapter, rf, freq);
    crate::native_tuner::release_adapter(adapter);
    outcome
}

#[cfg(all(target_os = "linux", not(mobile)))]
fn fetch_epg_on_adapter(adapter: u32, rf: u8, freq: i64) -> Result<EpgGuide, String> {
    let _frontend =
        crate::native_tuner::TunedFrontend::tune(adapter, freq, Duration::from_secs(4))?;
    set_progress("tables", 0, 0);

    // STT: the clock anchor. Without it there is no guide (times would be
    // unanchored).
    let stt = crate::native_tuner::read_table(adapter, 0x1FFB, 0xCD, 0, Duration::from_secs(3))
        .map_err(|_| "no PSIP STT on this mux — no guide data".to_string())?;
    let station_gps = parse_stt_gps_seconds(&stt).ok_or("STT undecodable")?;

    // MGT: which PIDs carry the EITs/ETTs. Absent → assume the standard
    // layout (EIT-0..3 on the base PID — rare, but non-fatal).
    let mgt_tables =
        crate::native_tuner::read_table(adapter, 0x1FFB, 0xC7, 0, Duration::from_secs(3))
            .map(|s| parse_mgt(&s))
            .unwrap_or_default();
    let mut eit_pids: Vec<u16> = mgt_tables
        .iter()
        .filter(|t| t.is_eit() && t.eit_index() < 4)
        .map(|t| t.pid)
        .collect();
    eit_pids.sort_unstable();
    eit_pids.dedup();
    if eit_pids.is_empty() {
        eit_pids = vec![0x1FFB];
    }
    let mut ett_pids: Vec<u16> = mgt_tables
        .iter()
        .filter(|t| t.is_ett() && t.eit_index() < 2)
        .map(|t| t.pid)
        .collect();
    ett_pids.sort_unstable();
    ett_pids.dedup();
    if ett_pids.is_empty() {
        ett_pids = eit_pids.clone();
    }

    // TVCT: source_id → channel identity.
    let vct = crate::native_tuner::read_table(adapter, 0x1FFB, 0xC8, 0, Duration::from_secs(3))
        .ok()
        .map(|s| crate::native_tuner::parse_tvct(&s))
        .unwrap_or_default();

    // EIT-0..3 = the A/65 minimum 12-hour window. 4 s per PID: subtables
    // cycle every few seconds and a shorter budget measurably misses
    // EIT-1..3 on a busy mux (observed on air — a sweep read that caught
    // only EIT-0 produced a guide with now/next only). The staleness
    // early-exit keeps healthy muxes well under the budget.
    let mut events_by_source: BTreeMap<u16, Vec<EitEvent>> = BTreeMap::new();
    set_progress("eit", 0, eit_pids.len());
    for (idx, pid) in eit_pids.iter().enumerate() {
        for sec in collect_sections(adapter, *pid, 0xCB, Duration::from_millis(4000)) {
            let (src, evs) = parse_eit_with_source(&sec);
            if src != 0 {
                events_by_source.entry(src).or_default().extend(evs);
            }
        }
        set_progress("eit", idx + 1, eit_pids.len());
    }

    // ETTs: event descriptions keyed (source_id << 2) | etm_location.
    let mut ett_text: HashMap<u16, String> = HashMap::new();
    set_progress("ett", 0, ett_pids.len());
    for (idx, pid) in ett_pids.iter().enumerate() {
        for sec in collect_sections(adapter, *pid, 0xCC, Duration::from_millis(4000)) {
            if let Some((id, text)) = parse_ett(&sec) {
                ett_text.insert(id, text);
            }
        }
        set_progress("ett", idx + 1, ett_pids.len());
    }
    set_progress("done", 0, 0);

    // Assemble: per channel, sorted events → rows with ETT descriptions.
    let now_gps = station_gps as i64;
    let real_gps = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64 + 315_964_800)
        .unwrap_or(now_gps);
    let mut channels = Vec::new();
    for entry in &vct {
        let Some(evs) = events_by_source.get_mut(&entry.source_id) else {
            continue;
        };
        evs.sort_by_key(|e| e.start_gps);
        evs.dedup_by_key(|e| (e.start_gps, e.event_id));
        let rows = evs
            .iter()
            .map(|e| {
                let key = ((entry.source_id as u16) << 2) | e.etm_location as u16;
                EpgEventRow {
                    event_id: e.event_id,
                    start_offset_seconds: e.start_gps as i64 - now_gps,
                    duration_seconds: e.duration_seconds,
                    title: if e.title.is_empty() {
                        ett_text.get(&key).cloned().unwrap_or_default()
                    } else {
                        e.title.clone()
                    },
                    description: ett_text.get(&key).cloned(),
                    rating: e.rating.clone(),
                }
            })
            .collect();
        channels.push(EpgChannelGuide {
            vchannel: entry.vchannel.clone(),
            short_name: entry.short_name.trim().to_string(),
            source_id: entry.source_id,
            program_number: entry.program_number,
            events: rows,
        });
    }
    channels.sort_by(|a, b| a.vchannel.cmp(&b.vchannel));

    Ok(EpgGuide {
        rf,
        station_gps_seconds: station_gps,
        station_clock_age_days: (real_gps - now_gps) / 86_400,
        channels,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- On-air fixtures (Phoenix, 2026-09-25; CRC-valid sections) ----

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn rf33_mgt() -> Vec<u8> {
        hex("c7f0710000f700000000090000fffbe100000243f0000100f388fb0000058ef0000101f389fb00000691f0000102f38afb000007c0f0000103f38bfb00000715f0000200f408fb00000716f0000201f409fb00000a69f0000202f40afb00000cd4f0000203f40bfb00000c64f000f000616a564e")
    }
    fn rf31_mgt() -> Vec<u8> {
        hex("c7f0d40000eb00000000120000fffbe30000019ef0000100fd00f5000009e4f0000101fd01f500000ae4f0000102fd02f500000c43f0000103fd03f500000c73f0000104fd04f500000a4ef0000105fd05f50000094ef0000106fd06f500000836f0000107fd07f50000088df0000200fe00f500001138f0000201fe01f50000122af0000202fe02f500001172f0000203fe03f5000015f8f0000204fe04f50000101bf0000205fe05f500000e93f0000206fe06f500000f87f0000207fe07f500001155f0000301fffbe0000003d3f000f000c735f9e1")
    }
    fn rf33_eit0() -> Vec<u8> {
        hex("cbf09b0006f700000003d3a357e1f7c2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e67d3a457e205d2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e67d3a557e213e2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e6715ea04a0")
    }
    fn rf33_eit1() -> Vec<u8> {
        hex("cbf0a20007f700000002d39a57e1e2aad01c201201656e670100000a526564656d7074696f6ef01d870fc1010107f50901656e670100000152810ae82805ff0f01bf656e67d39b57e1fecad023281201656e670100000a4b6e69766573204f7574f03e8727c1010500f401f102f104f107f41901656e670100001154562d31343b443b4c3b563b50472d31338607e1656e67c13fff810ae82805ff0f01bf656e67be45e118")
    }
    fn rf31_eit0() -> Vec<u8> {
        hex("cbf09d0006eb00000002c09f57e1f0bad023282301656e670100001b47756e666967687420617420746865204f2e4b2e20436f7272616cf0218713c1010100f30d01656e670100000554562d5047810a082005ff1f01bf656e67c0a057e213e2d01c201601656e670100000e5468652054616c6c20546578616ef0208712c1010100f20c01656e670100000454562d47810a082005ff1f01bf656e6774280564")
    }
    fn rf31_ett0() -> Vec<u8> {
        hex("ccf03e00e4eb0000000008039201656e6701000028486f6c69646179207472696d2c20746f79732026206d6f72652061742053616c6520507269636573e0441024")
    }
    fn rf33_ett0() -> Vec<u8> {
        hex("ccf0290003f700000000024eaa01656e670100001354ed74756c6f20706f7220616e756e636961725db45d6b")
    }
    fn rf33_stt() -> Vec<u8> {
        hex("cdf0110000c100000057e1fbab1260003e738ad0")
    }

    // ---- MGT ----

    #[test]
    fn mgt_declares_eit_and_ett_pids() {
        let tables = parse_mgt(&rf31_mgt());
        let eits: Vec<(u16, u16)> = tables
            .iter()
            .filter(|t| t.is_eit())
            .map(|t| (t.eit_index(), t.pid))
            .collect();
        assert_eq!(
            eits,
            vec![
                (0, 0x1D00),
                (1, 0x1D01),
                (2, 0x1D02),
                (3, 0x1D03),
                (4, 0x1D04),
                (5, 0x1D05),
                (6, 0x1D06),
                (7, 0x1D07)
            ]
        );
        let etts: Vec<(u16, u16)> = tables
            .iter()
            .filter(|t| t.is_ett())
            .map(|t| (t.eit_index(), t.pid))
            .collect();
        assert_eq!(
            etts,
            vec![
                (0, 0x1E00),
                (1, 0x1E01),
                (2, 0x1E02),
                (3, 0x1E03),
                (4, 0x1E04),
                (5, 0x1E05),
                (6, 0x1E06),
                (7, 0x1E07)
            ]
        );
    }

    #[test]
    fn mgt_rf33_pids_and_base_tables() {
        let tables = parse_mgt(&rf33_mgt());
        assert_eq!(tables.len(), 9); // TVCT + 4 EIT + 4 ETT
        assert_eq!(
            tables.iter().find(|t| t.table_type == 0x0100).unwrap().pid,
            0x1388
        );
        assert_eq!(
            tables.iter().find(|t| t.table_type == 0x0000).unwrap().pid,
            0x1FFB
        );
        assert_eq!(
            tables.iter().find(|t| t.table_type == 0x0200).unwrap().pid,
            0x1408
        );
    }

    #[test]
    fn mgt_rejects_junk() {
        assert!(parse_mgt(&[]).is_empty());
        assert!(parse_mgt(&[0xc7, 0xf0, 0x00]).is_empty());
        assert!(parse_mgt(&[0xCB; 40]).is_empty());
    }

    // ---- STT ----

    #[test]
    fn stt_reads_station_clock() {
        // Station clock 2006-09-17T03:16:59Z — the dead-encoder anchor.
        assert_eq!(
            parse_stt_gps_seconds(&rf33_stt()),
            Some(0x57E1FBAB & 0x7FFF_FFFF)
        );
    }

    #[test]
    fn stt_rejects_junk() {
        assert_eq!(parse_stt_gps_seconds(&[]), None);
        assert_eq!(parse_stt_gps_seconds(&[0xCD; 13]), None);
    }

    // ---- EIT ----

    #[test]
    fn eit_titles_decode_on_both_muxes() {
        let (src, events) = parse_eit_with_source(&rf33_eit0());
        // Capture bytes 3–4 are literally 00 06 → source_id 6 (HSN) per
        // A/65 §6.2.2; the draft's "3" predated the on-air fixture. The
        // CRC check pins the bytes, so the expectation moves, not the
        // parser.
        assert_eq!(src, 6);
        assert_eq!(events.len(), 3);
        // title_length 16 — "Better Tomorrows" with the trailing s.
        assert_eq!(events[0].title, "Better Tomorrows");
        assert_eq!(events[0].duration_seconds, 3600);
        assert_eq!(events[0].etm_location, 0);
        let (_, ion) = parse_eit_with_source(&rf31_eit0());
        assert_eq!(ion.len(), 2);
        assert_eq!(ion[0].title, "Gunfight at the O.K. Corral");
        assert_eq!(ion[0].duration_seconds, 9000);
    }

    #[test]
    fn eit_etm_location_is_two_bits() {
        // RF 33 EIT-1, source 7: etm_location 1. The earlier misparse read
        // bytes 6..8 as a 16-bit duration and got 3 here.
        let (_, evs) = parse_eit_with_source(&rf33_eit1());
        assert_eq!(evs[0].etm_location, 1);
        assert_eq!(evs[0].title, "Redemption");
        assert_eq!(evs[1].title, "Knives Out");
    }

    #[test]
    fn eit_rating_text_from_advisory_descriptor() {
        // RF 31 EIT-0 event 0 carries the US rating "TV-PG" in an MSS
        // inside descriptor 0x87.
        let (_, evs) = parse_eit_with_source(&rf31_eit0());
        assert_eq!(evs[0].rating.as_deref(), Some("TV-PG"));
    }

    #[test]
    fn eit_rejects_junk() {
        assert_eq!(parse_eit_with_source(&[]), (0, vec![]));
        assert_eq!(parse_eit_with_source(&[0xCB; 13]), (0, vec![]));
        // Real fragmentation artifact that crashed the scratch decoder:
        assert_eq!(
            parse_eit_with_source(&[0xcb, 0xf0, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
            (0, vec![])
        );
    }

    // ---- ETT ----

    #[test]
    fn ett_ext_ids_and_text() {
        // Event ETT: ext_id 0x00E4 = (source 57 << 2) | 0 — ION source 57,
        // etm_location 0. 355/355 events join with (src<<2)|loc on air.
        // The MSS sits 4 prefix bytes into the payload on this encoder.
        let (id, text) = parse_ett(&rf31_ett0()).unwrap();
        assert_eq!(id, 0x00E4);
        assert_eq!(text, "Holiday trim, toys & more at Sale Prices");
        // RF 33's ETT carries a 3-byte prefix — the scan must find it too.
        // Small ext_ids are channel ETTs (CETT) — 0x0003 addresses source 3
        // (HSN) directly, not (source<<2)|loc. They never match an event.
        let (id33, text33) = parse_ett(&rf33_ett0()).unwrap();
        assert_eq!(id33, 0x0003);
        assert!(text33.contains("por anunciar"), "got: {text33}");
    }

    // ---- Multiple string structure ----

    #[test]
    fn mss_ascii_utf16_and_escapes() {
        // Well-formed MSS: count(1) lang(3) nseg(1) comp(1) mode(1)
        // len(1) data — number_bytes is 8-bit (A/65 §6.8; the 16-bit
        // read was the root cause of every "empty title on air").
        // ASCII segment with a 0x10-escape: 0x20AC = €.
        let mut b = vec![1, b'e', b'n', b'g', 1, 0x00, 0x00, 0x05];
        b.extend_from_slice(b"A\x10\x20\xACB"); // 5 data bytes
        assert_eq!(multiple_string_structure(&b), "A€B");
        // UTF-16BE segment (mode 0x3F) — the TVCT short_name form.
        let mut b = vec![1, b'e', b'n', b'g', 1, 0x00, 0x3F, 0x04];
        b.extend_from_slice(&[0, 0x41, 0, 0x42]); // "AB"
        assert_eq!(multiple_string_structure(&b), "AB");
        // Junk payload (count byte implausible) → empty, no panic.
        assert_eq!(multiple_string_structure(&[0xFF; 30]), "");
        assert_eq!(multiple_string_structure(&[]), "");
    }

    #[test]
    fn mss_consumed_pins_exact_length() {
        // "TV-PG" advisory MSS: count(1)+lang(3)+nseg(1)+comp(1)+mode(1)
        // +len(1)+text(5) = 13 bytes (8-bit number_bytes — see mss doc).
        let mss = b"\x01eng\x01\x00\x00\x05TV-PG";
        assert_eq!(mss.len(), 13);
        assert_eq!(mss_consumed(mss), 13);
        // Truncated inside the length field → 0.
        assert_eq!(mss_consumed(&mss[..7]), 0);
        assert_eq!(mss_consumed(&[]), 0);
    }

    // ---- Live fetch (hardware; bench box only, app must be idle) ----

    #[test]
    #[cfg(all(target_os = "linux", not(mobile)))]
    #[ignore = "requires the ATSC tuner with on-air signal (~25 s)"]
    fn live_epg_fetch_decodes_the_mux() {
        // RF 33: the capture fixture mux (TVCT + EIT-0..3 + ETT-0..3).
        let guide = fetch_epg(0, 33).expect("live EPG fetch");
        assert_eq!(guide.rf, 33);
        assert!(!guide.channels.is_empty(), "TVCT parsed but no EIT joined");
        // Titles are the whole point — an empty-title fetch means the
        // 8-bit MSS layout regressed (the original on-air bug).
        assert!(
            guide
                .channels
                .iter()
                .any(|c| c.events.iter().any(|e| !e.title.is_empty())),
            "no titled event decoded"
        );
    }
}
