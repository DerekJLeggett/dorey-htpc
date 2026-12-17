//! PSIP (ATSC A/65) table parsing, shared by the Linux guide fetch and the
//! live-session now/next reader.
//!
//! Pure byte parsing — no tuner, no platform APIs. It lived in `native_tuner`
//! (Linux-only) until the Windows live pipeline needed TVCT decoding too;
//! Windows tunes through TSDuck/BDA but the broadcast tables are identical.

/// MPEG-2 CRC-32 (poly 0x04C11DB7, init/final 0xFFFFFFFF) — sections are
/// only trusted when this matches their trailing 4 bytes.
pub(crate) fn mpeg_crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= (b as u32) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// Section body of a full MPEG section (tag + 2-byte length prefix):
/// validates the length field and the trailing CRC, returns the payload
/// the parsers index into (everything between the prefix and the CRC).
pub(crate) fn section_body(section: &[u8]) -> Option<&[u8]> {
    if section.len() < 3 + 4 {
        return None;
    }
    let section_len = (u16::from_be_bytes([section[1], section[2]]) & 0x0FFF) as usize;
    let total = 3 + section_len;
    if total != section.len() {
        return None;
    }
    let crc = u32::from_be_bytes([
        section[total - 4],
        section[total - 3],
        section[total - 2],
        section[total - 1],
    ]);
    // MPEG-2 CRC-32 covers the WHOLE section — 3-byte prefix plus payload —
    // not just the body (bench-caught: body-only hashing rejected every
    // real section while self-consistent fixtures kept the tests green).
    if mpeg_crc32(&section[..total - 4]) != crc {
        return None;
    }
    Some(&section[3..total - 4])
}

/// One service described by the Terrestrial Virtual Channel Table (TVCT).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VctEntry {
    /// Broadcast call sign, e.g. "KTVW-DT" (UTF-16BE, NUL-padded).
    pub short_name: String,
    /// Virtual channel "major.minor", e.g. "33.1" (ATSC A/65 bit layout).
    pub vchannel: String,
    /// MPEG program_number — ties this row to the PAT/PMT.
    pub program_number: u16,
    /// 0x02 = ATSC digital TV, 0x03 = audio (A/65 §6.3.1); the scan keeps
    /// services whose PMT carries decodable video/audio regardless of this.
    pub service_type: u8,
    /// The VCT source_id — the key EIT tables use to associate events with
    /// this channel (EIT source_id, not the MPEG program_number). PSIP.
    pub source_id: u16,
    /// Expanded name from the 0xA0 extended-channel-name descriptor.
    pub long_name: Option<String>,
}

/// Parse a full TVCT section (table_id 0xC8) → virtual channel rows.
///
/// Byte layout decoded from an on-air RF 33 capture (579 bytes, 7 channels
/// — the record walk fills the section exactly, byte for byte):
/// body[0..2] TSID, [2] version/current_next, [3] section, [4] last_section,
/// [5] protocol_version, [6] num_channels (ONE byte); each record:
/// short_name 7×2 (UTF-16BE, NUL-padded), reserved(4)+major(10)+minor(10)
/// bit-packed, modulation(1), zeroed carrier freq(4), TSID(2),
/// program_number(2), then the 16-bit bitfield reserved(6)+service_type(6)
/// +source_id(16), descriptors_length(10 bits), descriptors.
pub fn parse_tvct(section: &[u8]) -> Vec<VctEntry> {
    let Some(body) = section_body(section) else {
        return Vec::new();
    };
    if body.len() < 7 {
        return Vec::new();
    }
    let count = body[6] as usize;
    let u16_at = |i: usize| -> u16 { u16::from_be_bytes([body[i], body[i + 1]]) };
    let mut out = Vec::with_capacity(count);
    let mut i = 7usize;
    for _ in 0..count {
        if i + 32 > body.len() {
            break; // truncated record — keep what parsed
        }
        let short_name: String = body[i..i + 14]
            .chunks_exact(2)
            .map(|p| u16::from_be_bytes([p[0], p[1]]))
            .take_while(|&u| u != 0)
            .filter_map(|u| char::from_u32(u as u32))
            .collect();
        // A/65 band field, 24 bits: reserved(4)+major(10)+minor(10).
        // Capture: f0 84 01 → 33.1; the 4-bit major high nibble matters
        // for channels ≥ 64 (RF 64–69).
        let major = (((body[i + 14] & 0x0F) as u16) << 6) | (body[i + 15] >> 2) as u16;
        let minor = (((body[i + 15] & 0x03) as u16) << 8) | body[i + 16] as u16;
        let program_number = u16_at(i + 24);
        // service_type = low 6 bits of its byte (capture: 0xc2 → 0x02).
        let service_type = body[i + 27] & 0x3F;
        let dlen = (u16_at(i + 30) & 0x03FF) as usize;
        let dend = i + 32 + dlen;
        if dend > body.len() {
            break; // malformed descriptor run — keep what parsed
        }

        let mut long_name = None;
        let mut j = i + 32;
        while j + 2 <= dend {
            let (tag, len) = (body[j], body[j + 1] as usize);
            let end = (j + 2 + len).min(dend);
            if tag == 0xA0 && long_name.is_none() {
                let p = &body[j + 2..end];
                // Capture-verified: p[0] #strings, p[1..4] iso639,
                // p[4] #segments, p[5] compression, p[6] mode, p[7]
                // #bytes, p[8..8+#bytes] the ASCII text.
                if p.len() >= 8 && p[5] == 0 && p[6] == 0 {
                    let nbytes = (p[7] as usize).min(p.len() - 8);
                    let name: String = String::from_utf8_lossy(&p[8..8 + nbytes]).trim_end().into();
                    if !name.is_empty() {
                        long_name = Some(name);
                    }
                }
            }
            j = end;
        }

        out.push(VctEntry {
            short_name,
            vchannel: format!("{major}.{minor}"),
            program_number,
            service_type,
            // source_id: the 16-bit field two bytes before the final
            // bitfield (A/65 §6.3.1: reserved(6)+source_id(16) precedes
            // descriptors_length). Capture-verified on RF 33: identity
            // source_id == program_number for every row.
            source_id: u16_at(i + 28),
            long_name,
        });
        i = dend;
    }
    out
}
