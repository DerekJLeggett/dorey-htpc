//! Live PSIP now/next from a running OTA TV session.
//!
//! `epg.rs` can only read PSIP by RE-TUNING the mux through the kernel demux,
//! which is impossible while the live session owns the tuner — so the TV player
//! had no broadcast metadata at all. Two sources:
//!
//!   * Windows: `psip-capture.ts`, TSDuck's pass-through tee of the
//!     service-filtered mux — `snapshot_from_capture` reassembles sections
//!     from its file tail.
//!   * Linux: the session's own frontend (`snapshot_from_tuner`). Its
//!     `cc-capture.ts` is an ffmpeg remux of ONE program and can NEVER carry
//!     PSIP (bench 2026-10-24, RF 33: PIDs 0/17/256/257/258/4096, zero on
//!     0x1FFB), so section filters on the already-tuned frontend are the only
//!     honest source — the kernel hands a second demux fd STT/MGT/TVCT/EIT
//!     from the same locked transport stream, no retune needed.
//!
//! Only the tail (12 MB ≈ several seconds of ATSC) is scanned: PSIP repeats
//! every second or two, so a suffix is enough and keeps a long session cheap.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::SystemTime;

use serde::Serialize;

use crate::epg::{parse_eit_with_source, parse_ett, parse_mgt, parse_stt_gps_seconds, EitEvent};

/// ATSC base PID: STT, MGT, and (usually) TVCT/EIT/ETT.
const BASE_PID: u16 = 0x1FFB;
const PACKET: usize = 188;
const MAX_TAIL_BYTES: u64 = 12 * 1024 * 1024;

/// One on-air program: now or next.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePsipProgram {
    pub title: String,
    pub description: Option<String>,
    pub rating: Option<String>,
    /// Seconds relative to "now": <= 0 means already running.
    pub starts_in_seconds: i64,
    pub duration_seconds: i64,
}

/// One virtual channel's now/next.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePsipChannel {
    /// "33.1"
    pub vchannel: Option<String>,
    /// Broadcast callsign, e.g. "KTVW-DT".
    pub short_name: Option<String>,
    pub program_number: Option<u16>,
    pub now: Option<LivePsipProgram>,
    pub next: Option<LivePsipProgram>,
}

/// The whole snapshot returned to the webview.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePsipSnapshot {
    pub channels: Vec<LivePsipChannel>,
    /// Age of the capture file when it was read (seconds).
    pub capture_age_seconds: i64,
}

/// Reassemble sections from an MPEG-TS suffix, for the given PIDs only.
/// Restricting PIDs matters: PES payloads (video/audio) are NOT sections and
/// would otherwise accumulate unbounded garbage in the assemblers.
fn sections_from_ts(data: &[u8], pids: &HashSet<u16>) -> Vec<(u16, Vec<u8>)> {
    // The tail slice can start mid-packet: find a sync byte whose next packet
    // also syncs (one 0x47 in a payload would otherwise fake an alignment).
    let mut offset = 0usize;
    while offset < PACKET && offset + PACKET <= data.len() {
        if data[offset] == 0x47 && (offset + PACKET >= data.len() || data[offset + PACKET] == 0x47)
        {
            break;
        }
        offset += 1;
    }

    let mut assemblers: HashMap<u16, SectionAssembler> = HashMap::new();
    let mut seen: HashSet<(u16, Vec<u8>)> = HashSet::new();
    let mut out: Vec<(u16, Vec<u8>)> = Vec::new();
    for packet in data[offset..].chunks_exact(PACKET) {
        if packet[0] != 0x47 || packet[1] & 0x80 != 0 {
            continue; // lost sync / transport-error packet
        }
        let pid = (((packet[1] & 0x1F) as u16) << 8) | packet[2] as u16;
        if !pids.contains(&pid) {
            continue;
        }
        let pusi = packet[1] & 0x40 != 0;
        let afc = (packet[3] >> 4) & 0x3;
        if afc & 0x1 == 0 {
            continue; // adaptation-only packet
        }
        let payload_at = if afc & 0x2 != 0 {
            5 + packet[4] as usize
        } else {
            4usize
        };
        if payload_at >= PACKET {
            continue;
        }
        let payload = &packet[payload_at..];
        let assembler = assemblers.entry(pid).or_default();
        for section in assembler.push(payload, pusi) {
            if seen.insert((pid, section.clone())) {
                out.push((pid, section));
            }
        }
    }
    out
}

/// Section reassembly for one PID: pointer fields on PUSI, length-prefixed
/// sections across packets. PSIP tables are single-section (≤ 1021 bytes).
#[derive(Default)]
struct SectionAssembler {
    buf: Vec<u8>,
}

impl SectionAssembler {
    fn push(&mut self, payload: &[u8], pusi: bool) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        if pusi {
            let ptr = payload.first().copied().unwrap_or(0) as usize;
            let split = (1 + ptr).min(payload.len());
            // Bytes before the next section start finish the previous one.
            self.feed(&payload[1..split], &mut out);
            // Anything still partial here is a truncated/garbage section.
            self.buf.clear();
            self.feed(&payload[split..], &mut out);
        } else {
            self.feed(payload, &mut out);
        }
        out
    }

    fn feed(&mut self, data: &[u8], out: &mut Vec<Vec<u8>>) {
        let mut data = data;
        if self.buf.is_empty() {
            while let Some((&first, rest)) = data.split_first() {
                if first == 0xFF {
                    data = rest; // stuffing
                } else {
                    break;
                }
            }
        }
        self.buf.extend_from_slice(data);
        loop {
            if self.buf.len() < 3 {
                break;
            }
            let section_length = (((self.buf[1] & 0x0F) as usize) << 8) | self.buf[2] as usize;
            if self.buf[0] == 0xFF || section_length < 4 || section_length > 4093 {
                self.buf.remove(0); // resync on a stray byte
                continue;
            }
            let total = 3 + section_length;
            if self.buf.len() < total {
                break;
            }
            out.push(self.buf.drain(..total).collect());
        }
        if self.buf.len() > 64 * 1024 {
            self.buf.clear(); // not a section stream — never grow without bound
        }
    }
}

/// Decode a snapshot from already-reassembled sections. `now_gps` is the
/// station's current GPS second (STT + capture age).
pub fn snapshot_from_sections(sections: &[(u16, Vec<u8>)], now_gps: u32) -> LivePsipSnapshot {
    snapshot_with_stt_age(sections, now_gps, 0)
}

/// Same decode, with the STT's own clock advanced by `stt_age_seconds`.
///
/// An STT is a point sample: it says what the station's clock was when the
/// TABLE was transmitted. A capture is read seconds (or minutes) later and
/// the live reader spends a few seconds collecting tables, so "now" has to
/// move on with it — otherwise the programme that was on air when the table
/// arrived stays "now" for the whole session.
pub fn snapshot_with_stt_age(
    sections: &[(u16, Vec<u8>)],
    now_gps: u32,
    stt_age_seconds: i64,
) -> LivePsipSnapshot {
    let mut stt_gps: Option<u32> = None;
    let mut vcts: Vec<Vec<u8>> = Vec::new();
    let mut eits: Vec<Vec<u8>> = Vec::new();
    let mut etts: Vec<Vec<u8>> = Vec::new();
    for (_, section) in sections {
        match section.first().copied() {
            Some(0xCD) if stt_gps.is_none() => stt_gps = parse_stt_gps_seconds(section),
            Some(0xC8) => vcts.push(section.clone()),
            Some(0xCB) => eits.push(section.clone()),
            Some(0xCC) => etts.push(section.clone()),
            _ => {}
        }
    }
    let now_gps = match stt_gps {
        Some(gps) => (gps as i64 + stt_age_seconds).clamp(0, u32::MAX as i64) as u32,
        None => now_gps,
    };

    let mut events_by_source: HashMap<u16, Vec<EitEvent>> = HashMap::new();
    for section in &eits {
        let (source, events) = parse_eit_with_source(section);
        if source != 0 {
            events_by_source.entry(source).or_default().extend(events);
        }
    }
    let mut ett_text: HashMap<u16, String> = HashMap::new();
    for section in &etts {
        if let Some((id, text)) = parse_ett(section) {
            ett_text.insert(id, text);
        }
    }

    let entries: Vec<crate::psip::VctEntry> = vcts
        .iter()
        .flat_map(|section| crate::psip::parse_tvct(section))
        .collect();

    let mut channels: Vec<LivePsipChannel> = Vec::new();
    if entries.is_empty() {
        // No TVCT in the tail: still report events, keyed only by source.
        for (source, events) in events_by_source {
            channels.push(build_channel(None, source, events, now_gps, &ett_text));
        }
    } else {
        for entry in entries {
            // A TVCT record with no EIT events is still real PSIP: the station
            // names its channel yet broadcasts no now/next (Univision's RF 33
            // mux ships eight empty EIT-0 sections, bench 2026-10-24). Keep
            // the row so the player can say WHO is on air without inventing a
            // programme; dropping it made the overlay vanish instead.
            let events = events_by_source
                .remove(&entry.source_id)
                .unwrap_or_default();
            channels.push(build_channel(
                Some(&entry),
                entry.source_id,
                events,
                now_gps,
                &ett_text,
            ));
        }
    }
    // Air order, not hash order.
    channels.sort_by(|a, b| {
        a.vchannel
            .cmp(&b.vchannel)
            .then(a.short_name.cmp(&b.short_name))
    });
    LivePsipSnapshot {
        channels,
        capture_age_seconds: 0,
    }
}

fn build_channel(
    entry: Option<&crate::psip::VctEntry>,
    source_id: u16,
    mut events: Vec<EitEvent>,
    now_gps: u32,
    ett_text: &HashMap<u16, String>,
) -> LivePsipChannel {
    events.sort_by_key(|e| e.start_gps);
    events.dedup_by_key(|e| (e.start_gps, e.event_id));
    let now_index = events.iter().position(|e| {
        e.start_gps <= now_gps && (e.start_gps as u64 + e.duration_seconds as u64) > now_gps as u64
    });
    let next_index = events
        .iter()
        .position(|e| e.start_gps > now_gps)
        .or_else(|| now_index.map(|i| i + 1))
        .filter(|i| *i < events.len());
    let program = |event: &EitEvent| {
        let key = ((source_id as u16) << 2) | event.etm_location as u16;
        LivePsipProgram {
            title: event.title.clone(),
            description: ett_text.get(&key).cloned(),
            rating: event.rating.clone(),
            starts_in_seconds: event.start_gps as i64 - now_gps as i64,
            duration_seconds: event.duration_seconds as i64,
        }
    };
    LivePsipChannel {
        vchannel: entry.map(|e| e.vchannel.clone()),
        short_name: entry.map(|e| e.short_name.trim().to_string()),
        program_number: entry.map(|e| e.program_number),
        now: now_index.map(|i| program(&events[i])),
        next: next_index.map(|i| program(&events[i])),
    }
}

/// Read the sections out of a live session's mux capture (its tail).
pub fn read_sections(path: &Path) -> Vec<(u16, Vec<u8>)> {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(len) = std::fs::metadata(path).map(|m| m.len()) else {
        return Vec::new();
    };
    let start = len.saturating_sub(MAX_TAIL_BYTES);
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut data = Vec::new();
    if file.read_to_end(&mut data).is_err() {
        return Vec::new();
    }

    // Pass 1: the base PID carries STT + MGT (and often TVCT/EIT). The MGT
    // declares which PIDs carry the rest on non-standard muxes (RF 33 puts
    // TVCT on 0x1388 and EITs on 0x1400+).
    let base: HashSet<u16> = HashSet::from([BASE_PID]);
    let first = sections_from_ts(&data, &base);
    let mut wanted = base;
    for (_, section) in &first {
        if section.first() == Some(&0xC7) {
            for table in parse_mgt(section) {
                wanted.insert(table.pid);
            }
        }
    }
    if wanted.len() == 1 {
        return first;
    }
    sections_from_ts(&data, &wanted)
}

/// Decode now/next from a live session's `cc-capture.ts`.
pub fn snapshot_from_capture(path: &Path) -> Result<LivePsipSnapshot, String> {
    let sections = read_sections(path);
    if sections.is_empty() {
        return Err("no PSIP sections in the live capture yet".into());
    }
    let Some(stt) = sections.iter().find_map(|(_, s)| parse_stt_gps_seconds(s)) else {
        return Err("the mux carries no PSIP STT — no now/next data".into());
    };
    let age = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
        .max(0);
    let now_gps = (stt as i64 + age).clamp(0, u32::MAX as i64) as u32;
    // The STT arrived in this file, so the file's own age is the STT's age.
    let mut snapshot = snapshot_with_stt_age(&sections, now_gps, age);
    snapshot.capture_age_seconds = age;
    Ok(snapshot)
}

/// The EIT-0 / ETT-0 PIDs a mux declares for tables that are NOT already on
/// the base PID.
///
/// Both indices are needed: EIT-0 is the present/following slice now/next
/// comes from, ETT-0 carries that slice's descriptions. A mux that keeps them
/// on the base PID (`0x1FFB`) delivered them in the first window already —
/// re-collecting its own base PID would just burn a poll.
fn extra_psip_pids(base: &[Vec<u8>]) -> (Vec<u16>, Vec<u16>) {
    let mut eit: Vec<u16> = Vec::new();
    let mut ett: Vec<u16> = Vec::new();
    if base.iter().any(|section| section.first() == Some(&0xCB))
        && base.iter().any(|section| section.first() == Some(&0xCC))
    {
        return (eit, ett);
    }
    for mgt in base.iter().filter(|section| section.first() == Some(&0xC7)) {
        for table in parse_mgt(mgt) {
            if table.pid == BASE_PID {
                continue; // already collected in the base window
            }
            let target = if table.is_eit() && table.eit_index() == 0 {
                &mut eit
            } else if table.is_ett() && table.eit_index() == 0 {
                &mut ett
            } else {
                continue;
            };
            if !target.contains(&table.pid) {
                target.push(table.pid);
            }
        }
    }
    (eit, ett)
}

/// Read the live mux's PSIP off the already-tuned frontend (Linux).
///
/// The session taps only the clicked program's PAT/PMT/PES PIDs into dvr0,
/// so its `cc-capture.ts` never contains a PSIP packet — the Windows tee has
/// no Linux equivalent. Section filters need no retune: the session holds the
/// frontend, and any extra demux fd gets the same transport stream's
/// STT/MGT/TVCT/EIT tables.
#[cfg(all(target_os = "linux", not(mobile)))]
pub fn snapshot_from_tuner(adapter: u32) -> Result<LivePsipSnapshot, String> {
    use std::time::{Duration, Instant};

    let started = Instant::now();
    // Base PID: STT + MGT + TVCT — plus EIT/ETT on the muxes that keep them
    // there (the standard layout).
    let base = crate::native_tuner::collect_sections(
        adapter,
        BASE_PID,
        Duration::from_millis(1600),
        Duration::from_millis(700),
    );
    if base.is_empty() {
        return Err("the live mux has delivered no PSIP sections yet".into());
    }
    let mut sections: Vec<(u16, Vec<u8>)> = base
        .iter()
        .map(|section| (BASE_PID, section.clone()))
        .collect();

    // EIT/ETT PIDs are MGT-declared (RF 33 puts EIT-0 on 0x1388, ETT-0 on
    // 0x1408; RF 31 uses 0x1D00/0x1E00). Only the index-0 tables are read:
    // the later indices cost a poll window each and say nothing the player
    // shows.
    let (eit_pids, ett_pids) = extra_psip_pids(&base);
    for pid in eit_pids
        .into_iter()
        .take(4)
        .chain(ett_pids.into_iter().take(2))
    {
        for section in crate::native_tuner::collect_sections(
            adapter,
            pid,
            Duration::from_millis(1400),
            Duration::from_millis(600),
        ) {
            sections.push((pid, section));
        }
    }

    // Without the station clock the EIT times are unanchored — "now" would be
    // an invention, so report nothing rather than the wrong programme.
    if sections
        .iter()
        .all(|(_, section)| parse_stt_gps_seconds(section).is_none())
    {
        return Err("the mux carries no PSIP STT — no now/next data".into());
    }

    // The STT landed at the start of the read; age it by the collection time
    // so "now" is when the player asked, not when the table arrived.
    let age = started.elapsed().as_secs() as i64;
    let mut snapshot = snapshot_with_stt_age(&sections, 0, age);
    snapshot.capture_age_seconds = age;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The on-air RF 33 fixtures from epg.rs (station clock 2006-09-17,
    /// source 6 = "Better Tomorrows" at 0x57E1F7C2 for one hour).
    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn stt() -> Vec<u8> {
        hex("cdf0110000c100000057e1fbab1260003e738ad0")
    }

    fn eit0() -> Vec<u8> {
        hex("cbf09b0006f700000003d3a357e1f7c2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e67d3a457e205d2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e67d3a557e213e2c00e101801656e670100001042657474657220546f6d6f72726f7773f00c810ae82805ff0f01bf656e6715ea04a0")
    }

    /// Minimal TVCT: one KTVW-DT 33.1 record, source 6, program 1.
    fn tvct() -> Vec<u8> {
        let mut body: Vec<u8> = Vec::new();
        body.extend_from_slice(&[0x00, 0xc7, 0xe3, 0x00, 0x00, 0x00, 0x01]);
        body.extend_from_slice(&[
            0x00, 0x4b, 0x00, 0x54, 0x00, 0x56, 0x00, 0x57, 0x00, 0x2d, 0x00, 0x44, 0x00, 0x54,
            0xf0, 0x84, 0x01, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc7, 0x00, 0x01, 0x0d, 0xc2,
            0x00, 0x06, 0xfc, 0x00,
        ]);
        let section_len = body.len() + 4;
        let mut section = vec![
            0xc8,
            0xF0 | ((section_len >> 8) as u8 & 0x0F),
            (section_len & 0xFF) as u8,
        ];
        section.extend_from_slice(&body);
        let crc = crate::psip::mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        section
    }

    /// Wrap sections into 188-byte TS packets for one PID (PUSI + pointer 0),
    /// exactly the shape the session capture writes.
    fn ts_from_sections(pid: u16, sections: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        for section in sections {
            let mut bytes = vec![0u8]; // pointer field
            bytes.extend_from_slice(section);
            let mut first = true;
            for chunk in bytes.chunks(PACKET - 4) {
                let mut packet = [0xFFu8; PACKET];
                packet[0] = 0x47;
                packet[1] = ((pid >> 8) as u8 & 0x1F) | if first { 0x40 } else { 0x00 };
                packet[2] = (pid & 0xFF) as u8;
                packet[3] = 0x10; // payload only
                packet[4..4 + chunk.len()].copy_from_slice(chunk);
                out.extend_from_slice(&packet);
                first = false;
            }
        }
        out
    }

    fn base_sections(ts: &[u8]) -> Vec<(u16, Vec<u8>)> {
        sections_from_ts(ts, &HashSet::from([0x1FFB]))
    }

    #[test]
    fn reassembles_and_decodes_now_next_from_a_transport_stream() {
        let ts = ts_from_sections(0x1FFB, &[stt(), tvct(), eit0()]);
        let sections = base_sections(&ts);
        assert_eq!(sections.len(), 3, "one section per table");

        // Station clock 0x57E1FBAB sits 1001 s into the first event.
        let snapshot = snapshot_from_sections(&sections, 0x57E1FBAB & 0x7FFF_FFFF);
        assert_eq!(snapshot.channels.len(), 1);
        let channel = &snapshot.channels[0];
        assert_eq!(channel.vchannel.as_deref(), Some("33.1"));
        assert_eq!(channel.short_name.as_deref(), Some("KTVW-DT"));
        assert_eq!(channel.program_number, Some(1));

        let now = channel.now.as_ref().expect("on-air event");
        assert_eq!(now.title, "Better Tomorrows");
        assert_eq!(now.duration_seconds, 3600);
        assert!(now.starts_in_seconds <= 0, "{now:?}");
        let next = channel.next.as_ref().expect("next event");
        assert!(next.starts_in_seconds > 0, "{next:?}");
    }

    /// A station can name its channel yet broadcast NO now/next: Univision's
    /// Phoenix mux (RF 33) ships eight empty EIT-0 sections, so the EIT parse
    /// yields events for no source. The TVCT row must survive that — the
    /// player then says who is on air instead of showing nothing at all.
    #[test]
    fn a_tvct_row_with_no_eit_events_still_names_the_station() {
        let sections = [(0x1FFBu16, stt()), (0x1FFB, tvct())];
        let snapshot = snapshot_from_sections(&sections, 0x57E1FBAB & 0x7FFF_FFFF);
        assert_eq!(snapshot.channels.len(), 1);
        let channel = &snapshot.channels[0];
        assert_eq!(channel.vchannel.as_deref(), Some("33.1"));
        assert_eq!(channel.short_name.as_deref(), Some("KTVW-DT"));
        assert!(channel.now.is_none(), "{:?}", channel.now);
        assert!(channel.next.is_none(), "{:?}", channel.next);

        // The same holds for the on-air shape: a 14-byte EIT-0 with source 6
        // and ZERO events (num_events = section[9]).
        let mut empty_eit = vec![0xCB, 0xF0, 0x0B, 0x00, 0x06, 0xC1, 0x00, 0x00, 0x00, 0x00];
        let crc = crate::psip::mpeg_crc32(&empty_eit);
        empty_eit.extend_from_slice(&crc.to_be_bytes());
        assert_eq!(empty_eit.len(), 14);
        let sections = [(0x1FFBu16, stt()), (0x1FFB, tvct()), (0x1388, empty_eit)];
        let snapshot = snapshot_from_sections(&sections, 0x57E1FBAB & 0x7FFF_FFFF);
        assert_eq!(snapshot.channels.len(), 1);
        assert_eq!(snapshot.channels[0].short_name.as_deref(), Some("KTVW-DT"));
        assert!(snapshot.channels[0].now.is_none());
    }

    /// An STT is a point sample: a capture read seconds later, or a live read
    /// that spent seconds collecting tables, must age it or the programme that
    /// was on air when the table arrived stays "now" forever.
    #[test]
    fn stt_age_moves_now_forward() {
        let sections = [(0x1FFBu16, stt()), (0x1FFB, tvct()), (0x1FFB, eit0())];
        let fresh = snapshot_from_sections(&sections, 0);
        let now = fresh.channels[0].now.as_ref().expect("on-air event");
        assert_eq!(now.starts_in_seconds, -1001);

        let aged = snapshot_with_stt_age(&sections, 0, 600);
        let now = aged.channels[0].now.as_ref().expect("still on air");
        assert_eq!(now.starts_in_seconds, -1601);
        assert_eq!(now.duration_seconds, 3600);

        // Past the last event's end nothing is on air — "now" must not
        // freeze (the fixture carries three consecutive hourly events).
        let rolled = snapshot_with_stt_age(&sections, 0, 3 * 3600 + 1001);
        assert!(
            rolled.channels[0].now.is_none(),
            "{:?}",
            rolled.channels[0].now
        );
    }

    /// File path + station-clock anchoring: the capture's own mtime ages the
    /// STT so "now" tracks the broadcast, not the file's creation.
    #[test]
    fn snapshot_from_capture_reads_the_session_file() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-psip-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cc-capture.ts");
        std::fs::write(&path, ts_from_sections(0x1FFB, &[stt(), tvct(), eit0()])).unwrap();

        let snapshot = snapshot_from_capture(&path).expect("capture decodes");
        assert_eq!(snapshot.channels.len(), 1);
        assert_eq!(snapshot.channels[0].short_name.as_deref(), Some("KTVW-DT"));
        assert!(
            snapshot.capture_age_seconds < 5,
            "{}s",
            snapshot.capture_age_seconds
        );

        // A file with no PSIP is an error the command turns into None.
        let empty = dir.join("empty.ts");
        std::fs::write(&empty, b"not a transport stream").unwrap();
        assert!(snapshot_from_capture(&empty).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Minimal MGT declaring `(table_type, pid)` pairs — enough for
    /// parse_mgt, which only reads the type and the PID.
    fn mgt_section(tables: &[(u16, u16)]) -> Vec<u8> {
        let mut body = vec![0x00, 0x00, 0xC1, 0x00, 0x00, 0x00];
        body.push(0x0F);
        body.push(tables.len() as u8);
        for (table_type, pid) in tables {
            body.push((table_type >> 8) as u8);
            body.push(*table_type as u8);
            body.push(0xE0 | ((pid >> 8) as u8 & 0x1F));
            body.push(*pid as u8);
            body.extend_from_slice(&[0xC1, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        }
        let section_len = body.len() + 4;
        let mut section = vec![
            0xC7,
            0xF0 | ((section_len >> 8) as u8 & 0x0F),
            (section_len & 0xFF) as u8,
        ];
        section.extend_from_slice(&body);
        let crc = crate::psip::mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        section
    }

    /// Event ETT (ext_id `(source << 2) | etm_location`) carrying one MSS.
    fn ett_section(source: u16, etm: u8, text: &str) -> Vec<u8> {
        let mut mss = vec![0x01, b'e', b'n', b'g', 0x01, 0x00, 0x00, text.len() as u8];
        mss.extend_from_slice(text.as_bytes());
        let mut body = ((source << 2) | etm as u16).to_be_bytes().to_vec();
        body.extend_from_slice(&[0xC1, 0x00, 0x00, 0x00]);
        body.extend_from_slice(&mss);
        let section_len = body.len() + 4;
        let mut section = vec![
            0xCC,
            0xF0 | ((section_len >> 8) as u8 & 0x0F),
            (section_len & 0xFF) as u8,
        ];
        section.extend_from_slice(&body);
        let crc = crate::psip::mpeg_crc32(&section);
        section.extend_from_slice(&crc.to_be_bytes());
        section
    }

    /// The live reader asks for EIT-0 and ETT-0 exactly: EIT-1..3 would cost
    /// a poll window each, and a base PID that already carried the tables is
    /// never re-collected.
    #[test]
    fn only_the_now_next_tables_get_their_own_window() {
        let mgt = mgt_section(&[(0x0100, 0x1388), (0x0101, 0x1389), (0x0200, 0x1408)]);
        assert_eq!(
            extra_psip_pids(&[mgt.clone()]),
            (vec![0x1388], vec![0x1408])
        );

        // EIT/ETT on the base PID arrived in the first window already.
        let base = vec![mgt, eit0(), ett_section(6, 0, "on the base PID")];
        assert_eq!(extra_psip_pids(&base), (Vec::new(), Vec::new()));
    }

    /// ETT-0 descriptions join the event they belong to — that is what puts
    /// a sentence under "Now:" on the player card.
    #[test]
    fn ett_description_joins_the_on_air_event() {
        let sections = [
            (0x1FFBu16, stt()),
            (0x1FFB, tvct()),
            (0x1FFB, eit0()),
            (0x1408, ett_section(6, 0, "A quiet street, and a deadline")),
        ];
        let snapshot = snapshot_from_sections(&sections, 0);
        let now = snapshot.channels[0].now.as_ref().expect("on-air event");
        assert_eq!(now.title, "Better Tomorrows");
        assert_eq!(
            now.description.as_deref(),
            Some("A quiet street, and a deadline")
        );
    }

    /// LIVE-HARDWARE GATE (ignored by default — CI has no tuner):
    ///   cargo test --lib live_psip -- --ignored --test-threads=1
    /// Tunes the mux itself and reads PSIP off the frontend exactly the way
    /// `tuner_live_psip` does while a session plays — the path a capture file
    /// can never prove (Linux sessions carry no PSIP in `cc-capture.ts`).
    /// RF 33 (587 MHz, the bench antenna) unless THEDOREY_PSIP_RF says
    /// otherwise; THEDOREY_PSIP_ADAPTER picks the adapter.
    #[test]
    #[cfg(all(target_os = "linux", not(mobile)))]
    #[ignore = "requires the ATSC tuner with on-air signal (~6 s)"]
    fn live_psip_from_the_tuned_frontend() {
        let adapter: u32 = std::env::var("THEDOREY_PSIP_ADAPTER")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if !Path::new(&format!("/dev/dvb/adapter{adapter}/frontend0")).exists() {
            eprintln!("no /dev/dvb/adapter{adapter}/frontend0 — skipping");
            return;
        }
        let rf: i32 = std::env::var("THEDOREY_PSIP_RF")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(33);
        let freq = crate::tuner::atsc_center_frequency_hz(rf).expect("valid ATSC rf");
        let _frontend = crate::native_tuner::TunedFrontend::tune(
            adapter,
            freq,
            std::time::Duration::from_secs(6),
        )
        .expect("frontend lock");

        let snapshot = snapshot_from_tuner(adapter).expect("live PSIP decodes");
        assert!(
            !snapshot.channels.is_empty(),
            "TVCT produced no channels — no PSIP reached the reader"
        );
        assert!(
            snapshot.channels.iter().any(|c| c.vchannel.is_some()),
            "no virtual channel number decoded: {:?}",
            snapshot.channels
        );
        // A blank title is the MSS-parse trap (8-bit vs 12-bit title_length):
        // it renders as "Now:" with nothing behind it.
        for program in snapshot
            .channels
            .iter()
            .flat_map(|c| [c.now.as_ref(), c.next.as_ref()])
            .flatten()
        {
            assert!(!program.title.trim().is_empty(), "{program:?}");
        }
        for channel in &snapshot.channels {
            eprintln!(
                "{} {} now={:?} next={:?} desc={}",
                channel.vchannel.as_deref().unwrap_or("?"),
                channel.short_name.as_deref().unwrap_or("?"),
                channel.now.as_ref().map(|p| p.title.as_str()),
                channel.next.as_ref().map(|p| p.title.as_str()),
                channel
                    .now
                    .as_ref()
                    .and_then(|p| p.description.as_deref())
                    .is_some(),
            );
        }
    }

    #[test]
    fn empty_and_garbage_inputs_degrade_to_empty() {
        assert!(base_sections(&[]).is_empty());
        assert!(base_sections(&[0x47; 400]).is_empty());
        let snapshot = snapshot_from_sections(&[], 0);
        assert!(snapshot.channels.is_empty());
    }

    #[test]
    fn torn_tail_is_ignored() {
        let mut ts = ts_from_sections(0x1FFB, &[stt(), eit0(), tvct()]);
        ts.drain(..10); // start mid-packet, like a byte-offset tail read
        ts.truncate(ts.len() - 40); // and end mid-packet
        let sections = base_sections(&ts);
        // The partial first packet (STT) and the truncated last packet
        // (TVCT) are gone; the complete EIT in the middle still decodes.
        assert_eq!(sections.len(), 1, "{sections:?}");
        let (_, section) = &sections[0];
        assert_eq!(section.first(), Some(&0xCB));
        let (source, events) = parse_eit_with_source(section);
        assert_eq!(source, 6);
        assert_eq!(events.len(), 3);
    }
}
