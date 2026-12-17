#!/usr/bin/env python3
"""Parse ATSC PSIP (A/65) tables from a full-mux TS capture → now/next metadata.

The CLI twin of the desktop app's epg.rs (+ native_tuner.rs's TVCT parser):
same field layouts, same on-air traps, fed by `dvbv5-zap -P` instead of the
kernel demux. Used by tune-and-serve.sh to surface "what am I watching" in
the browser player:

    python3 psip_meta.py --program 3 --out meta.json capture.ts
    # optional: --start-epoch <unix>  (wall-clock anchor for event times)

Tables used: STT (time anchor), MGT (EIT/ETT PID map), TVCT (channel name /
virtual channel / source_id), EIT-k (events), ETT-k (descriptions).

`--streams` (stations mode) additionally ffprobes each TVCT service from the
same capture (no extra tuner time) and stamps the video codec + geometry
into the rows — the channel drawer's codec/quality chip, parity with the
app's stream_metadata probe columns.

Everything is CRC-checked before parsing (sections ride the wire with a
CRC32; broadcast TS reliably carries corrupt fragments) and every parser is
length-defensive — junk "sections" are dropped, never fatal.

On-air traps carried over from the Rust parsers (see epg.rs module docs):
  - MGT table_type and tables_defined are 12-bit, not 16.
  - EIT title_length is 8 bits; duration is 20 bits spanning b6's low
    nibble + b7 + b8 (not the DVB 16-bit form).
  - Event ETTs join on ext_id (source_id << 2) | etm_location — the
    textbook 0x8000|event_id matched 0/355 events on air.
  - ETT_message starts after encoder-private prefix bytes: locate the
    multiple-string-structure by exact-consumption scan.
  - Stations can broadcast a dead STT clock (Phoenix: 2006-09-17); event
    times are then only meaningful relative to the anchor, so the anchor
    falls back to the parser host's wall clock.
"""

from __future__ import annotations

import argparse
import json
import struct
import subprocess
import sys
import time

# ---------------------------------------------------------------------------
# MPEG CRC32 (the one the PSIP section CRC32 trailer uses), table-driven.
# Standard poly 0x04C11DB7, MSB-first, init 0xFFFFFFFF, no final xor.
# ---------------------------------------------------------------------------

def _make_crc_table() -> list[int]:
    table = []
    for i in range(256):
        c = i << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x104C11DB7 if c & 0x8000_0000 else c << 1) & 0xFFFF_FFFF
        table.append(c)
    return table

_CRC_TABLE = _make_crc_table()

def crc32_mpeg(data: bytes) -> int:
    crc = 0xFFFF_FFFF
    for b in data:
        crc = ((crc << 8) & 0xFFFF_FFFF) ^ _CRC_TABLE[((crc >> 24) ^ b) & 0xFF]
    return crc

# Table ids that carry a CRC32 trailer. Parsed only after CRC passes.
CRC_TABLE_IDS = {0xC7, 0xC8, 0xCB, 0xCC, 0xCD}

GPS_EPOCH_UNIX = 315_964_800 - 15  # 1980-01-06 UTC minus 13 leap seconds

def _mss_consumed(b: bytes) -> int:
    """Bytes a well-formed A/65 §6.8 multiple-string-structure occupies (0
    when malformed/truncated). Mirrors epg.rs mss_consumed."""
    if not b:
        return 0
    nstrings = b[0]
    if nstrings == 0 or nstrings > 8:
        return 0
    i = 1
    for _ in range(nstrings):
        if i + 4 > len(b):
            return 0
        i += 3  # ISO-639 language code
        nsegments = b[i]
        i += 1
        if nsegments == 0 or nsegments > 16:
            return 0
        for _ in range(nsegments):
            if i + 3 > len(b):
                return 0
            n = b[i + 2]  # number_bytes: 8-bit (the 16-bit read was the
            i += 3 + n    # root cause of every "empty title on air" decode)
            if i > len(b):
                return 0
    return i

def multiple_string_structure(b: bytes) -> str:
    """Decode an A/65 §6.8 MSS → display text. Handles the two on-air
    segment encodings: mode 0x00 (ASCII with 0x10-escape triplets for
    extended chars, 0x8A → em dash) and 0x3F (UTF-16BE). Compressed
    segments (compression_type != 0) are skipped: not text."""
    if not b:
        return ""
    nstrings = b[0]
    if nstrings > 8:
        return ""
    out: list[str] = []
    i = 1
    for _ in range(nstrings):
        if i + 4 > len(b):
            break
        i += 3  # language code
        if i >= len(b):
            break
        nsegments = b[i]
        i += 1
        for _ in range(nsegments):
            if i + 4 > len(b):
                return "".join(out).strip()
            compression, mode = b[i], b[i + 1]
            n = min(b[i + 2], max(0, len(b) - i - 3))
            raw = b[i + 3 : i + 3 + n]
            if compression == 0 and mode == 0x3F:
                for k in range(0, len(raw) - 1, 2):
                    cp = (raw[k] << 8) | raw[k + 1]
                    out.append(chr(cp) if cp >= 0x20 else "\ufffd")
            elif compression == 0 and mode == 0x00:
                k = 0
                while k < len(raw):
                    if raw[k] == 0x10 and k + 2 < len(raw):
                        out.append(chr((raw[k + 1] << 8) | raw[k + 2]))
                        k += 3
                        continue
                    c = raw[k]
                    if c == 0x8A:
                        out.append("—")
                    elif 0x00 <= c <= 0x1F or c == 0x7F:
                        pass
                    else:
                        out.append(chr(c))
                    k += 1
            i += 4 + n
    return "".join(out).strip()

# ---------------------------------------------------------------------------
# TS demux: PIDs → reassembled, CRC-checked PSI sections.
# ---------------------------------------------------------------------------

def extract_sections(ts: bytes) -> dict[int, list[bytes]]:
    """Reassemble PSI sections per PID from a TS capture. Single-section
    packets and the first fragments of longer ones are handled; anything
    that fails its CRC (for the table ids that carry one) is dropped —
    broadcast captures reliably carry corrupt fragments."""
    sections: dict[int, list[bytes]] = {}
    buf: dict[int, bytearray] = {}
    expect: dict[int, bool] = {}
    packet_size = 188
    off = ts.find(b"\x47")
    while off + packet_size <= len(ts):
        pkt = ts[off : off + packet_size]
        if pkt[0] != 0x47 or (pkt[1] & 0x80):  # TEI set → corrupt
            off += 1  # resync
            continue
        pid = ((pkt[1] & 0x1F) << 8) | pkt[2]
        pusi = bool(pkt[1] & 0x40)
        afc = (pkt[3] >> 4) & 0x3
        idx = 4
        if afc & 0x2:
            idx += 1 + pkt[4]  # adaptation field
        if not (afc & 0x1) or idx >= packet_size:
            off += packet_size
            continue
        payload = pkt[idx:]
        if pusi:
            ptr = payload[0]
            start = 1 + ptr
            # Flush the section accumulated so far on this PID.
            if pid in buf and buf[pid]:
                _finish_section(pid, bytes(buf[pid]), sections)
            buf[pid] = bytearray()
            expect[pid] = True
            payload = payload[start:]
        elif not expect.get(pid):
            off += packet_size
            continue  # middle of a section we never saw start
        if pid in buf:
            buf[pid].extend(payload)
        off += packet_size
    for pid, data in buf.items():
        if data:
            _finish_section(pid, bytes(data), sections)
    return sections

def _finish_section(pid: int, data: bytes, sections: dict[int, list[bytes]]) -> None:
    if len(data) < 4:
        return
    tid = data[0]
    if tid not in CRC_TABLE_IDS:
        return  # we only speak PSIP
    if len(data) < 12:
        return
    slen = ((data[1] & 0x0F) << 8) | data[2]
    full_len = 3 + slen
    if len(data) < full_len:
        return  # truncated by capture end — next capture gets it
    body, crc_trailer = data[: full_len - 4], data[full_len - 4 : full_len]
    if crc32_mpeg(body) != struct.unpack(">I", crc_trailer)[0]:
        return  # corrupt — dropped, like the kernel DMX_CHECK_CRC path
    sections.setdefault(pid, []).append(data[:full_len])

# ---------------------------------------------------------------------------
# Table parsers (ports of epg.rs / native_tuner.rs — same byte layouts).
# ---------------------------------------------------------------------------

def parse_stt_gps_seconds(section: bytes) -> int | None:
    """STT (0xCD) → station GPS seconds; upper bit reserved, stations set it."""
    if len(section) < 14 or section[0] != 0xCD:
        return None
    return (struct.unpack(">I", section[9:13])[0]) & 0x7FFF_FFFF

def parse_mgt(section: bytes) -> list[tuple[int, int]]:
    """MGT (0xC7) → [(table_type, pid)]. 12-bit fields (16-bit reads
    mislabel EIT-4..7 as 0x0Exx)."""
    if len(section) < 13 or section[0] != 0xC7:
        return []
    count = ((section[9] & 0x0F) << 8) | section[10]
    out = []
    i = 11
    for _ in range(count):
        if i + 11 > len(section):
            break
        ttype = (section[i] << 8) | section[i + 1]
        pid = ((section[i + 2] & 0x1F) << 8) | section[i + 3]
        if 0x0100 <= ttype <= 0x027F:  # EIT-k (0x01xx) / ETT-k (0x02xx)
            out.append((ttype, pid))
        i += 11
    return out

def parse_tvct(section: bytes) -> list[dict]:
    """TVCT (0xC8) → virtual channel rows. Byte layout decoded from an
    on-air RF 33 capture (see native_tuner.rs parse_tvct): body[0..2] TSID,
    [2] version, [3] section, [4] last, [5] protocol, [6] num_channels;
    each record: short_name 7×2 UTF-16BE, reserved(4)+major(10)+minor(10),
    modulation(1), freq(4), TSID(2), program_number(2), bitfield(4)
    reserved(6)+service_type(6)+source_id(16), descriptors_length(10),
    descriptors."""
    if len(section) < 11 or section[0] != 0xC8:
        return []
    body = section[3:-4]
    if len(body) < 7:
        return []
    count = body[6]
    rows = []
    i = 7
    for _ in range(count):
        if i + 32 > len(body):
            break
        short_name = (
            body[i : i + 14].decode("utf-16-be", "replace").split("\x00")[0].strip()
        )
        major = ((body[i + 14] & 0x0F) << 6) | (body[i + 15] >> 2)
        minor = ((body[i + 15] & 0x03) << 8) | body[i + 16]
        program_number = struct.unpack(">H", body[i + 24 : i + 26])[0]
        service_type = body[i + 27] & 0x3F
        source_id = struct.unpack(">H", body[i + 28 : i + 30])[0]
        dlen = struct.unpack(">H", body[i + 30 : i + 32])[0] & 0x03FF
        dend = i + 32 + dlen
        if dend > len(body):
            break
        long_name = None
        j = i + 32
        while j + 2 <= dend:
            tag, ln = body[j], body[j + 1]
            end = min(j + 2 + ln, dend)
            if tag == 0xA0 and long_name is None:
                p = body[j + 2 : end]
                # p[0] #strings, p[1..4] iso639, p[4] #segments, p[5]
                # compression, p[6] mode, p[7] #bytes, p[8..] the text.
                if len(p) >= 8 and p[5] == 0 and p[6] == 0:
                    nbytes = min(p[7], len(p) - 8)
                    name = p[8 : 8 + nbytes].decode("utf-8", "replace").strip()
                    if name:
                        long_name = name
            j = end
        rows.append(
            {
                "short_name": short_name,
                "vchannel": f"{major}.{minor}",
                "program_number": program_number,
                "service_type": service_type,
                "source_id": source_id,
                "long_name": long_name,
            }
        )
        i = dend
    return rows

def _advisory_rating_text(payload: bytes) -> str | None:
    """Content Advisory (0x87) payload: region/dimension bytes then an MSS
    with the rating text. Try every offset for an MSS that consumes the
    payload exactly (byte 0 as count fails: 0xC1 → 193 strings)."""
    if len(payload) < 8:
        return None
    for start in range(0, max(1, len(payload) - 8)):
        tail = payload[start:]
        if len(tail) >= 8 and _mss_consumed(tail) == len(tail):
            text = multiple_string_structure(tail)
            if text:
                return text
    return None

def parse_eit(section: bytes) -> tuple[int, list[dict]]:
    """EIT (0xCB) → (source_id, events). event(): title is an 8-bit length,
    duration is 20 bits spanning b6's low nibble + b7 + b8."""
    if len(section) < 14 or section[0] != 0xCB:
        return 0, []
    source_id = struct.unpack(">H", section[3:5])[0]
    num_events = section[9]
    end = len(section) - 4
    events = []
    j = 10
    for _ in range(num_events):
        if j + 10 > end:
            break
        event_id = ((section[j] & 0x3F) << 8) | section[j + 1]
        start_gps = struct.unpack(">I", section[j + 2 : j + 6])[0]
        etm_location = (section[j + 6] & 0x30) >> 4
        duration_seconds = (
            ((section[j + 6] & 0x0F) << 16) | (section[j + 7] << 8) | section[j + 8]
        )
        title_len = section[j + 9]
        dlen_at = j + 10 + title_len
        if dlen_at + 2 > end:
            break
        title = multiple_string_structure(section[j + 10 : dlen_at])
        dlen = ((section[dlen_at] & 0x0F) << 8) | section[dlen_at + 1]
        desc_end = min(dlen_at + 2 + dlen, end)
        desc = section[dlen_at + 2 : desc_end]
        rating = None
        k = 0
        while k + 2 <= len(desc):
            ln = desc[k + 1]
            dend = min(k + 2 + ln, len(desc))
            if desc[k] == 0x87 and rating is None:
                rating = _advisory_rating_text(desc[k + 2 : dend])
            k = dend
        events.append(
            {
                "event_id": event_id,
                "start_gps": start_gps,
                "duration_seconds": duration_seconds,
                "etm_location": etm_location,
                "title": title,
                "rating": rating,
            }
        )
        j = dlen_at + 2 + dlen
    return source_id, events

def parse_ett(section: bytes) -> tuple[int, str] | None:
    """ETT (0xCC) → (ext_id, text). Event ETTs join on
    (source_id << 2) | etm_location; the MSS is located by
    exact-consumption scan (encoder-private prefix bytes precede it)."""
    if len(section) < 14 or section[0] != 0xCC:
        return None
    ext_id = struct.unpack(">H", section[3:5])[0]
    payload = section[9:-4]
    for start in range(len(payload)):
        tail = payload[start:]
        if len(tail) >= 8 and _mss_consumed(tail) == len(tail):
            text = multiple_string_structure(tail)
            if text:
                return ext_id, text
    return ext_id, multiple_string_structure(payload)

# ---------------------------------------------------------------------------
# Assembly: one capture → one program's now/next.
# ---------------------------------------------------------------------------

def build_metadata(ts: bytes, program: int, start_epoch: int | None) -> dict | None:
    sections = extract_sections(ts)
    if not sections:
        return None

    # STT anchor: stations can broadcast a dead encoder clock (Phoenix:
    # 2006-09-17) — when the on-air GPS is implausible vs our wall clock,
    # anchor events to the capture host's time instead (relative display
    # stays correct; see epg.rs module docs).
    anchor_gps = None
    for sec in [s for psecs in sections.values() for s in psecs]:
        gps = parse_stt_gps_seconds(sec)
        if gps is not None:
            anchor_gps = gps
            break
    wall_epoch = start_epoch if start_epoch is not None else int(time.time())
    anchor_epoch = wall_epoch
    gps_clock = False
    if anchor_gps is not None:
        stt_epoch = anchor_gps + GPS_EPOCH_UNIX
        if abs(stt_epoch - wall_epoch) <= 2 * 86400:
            anchor_epoch = stt_epoch
            gps_clock = True

    all_secs = [s for psecs in sections.values() for s in psecs]

    # MGT: which PIDs carry EIT-k/ETT-k. Absent → assume the base-PID
    # layout (rare, but non-fatal — same fallback the app uses).
    eit_pids: dict[int, int] = {}  # pid -> k
    ett_pids: set[int] = set()
    for sec in all_secs:
        for ttype, pid in parse_mgt(sec):
            if 0x0100 <= ttype <= 0x017F:
                eit_pids[pid] = ttype & 0xFF
            elif 0x0200 <= ttype <= 0x027F:
                ett_pids.add(pid)
    if not eit_pids:
        eit_pids = {0x1FFB: 0}

    # TVCT: pick our program's row (source_id keys the EIT join).
    row = next((r for r in (
        rr for sec in all_secs if sec[0] == 0xC8 for rr in parse_tvct(sec)
    ) if r["program_number"] == program), None)
    if row is None:
        tvct_rows = [rr for sec in all_secs if sec[0] == 0xC8 for rr in parse_tvct(sec)]
        if len(tvct_rows) == 1:
            row = tvct_rows[0]  # single-service mux — the only row is ours
    if row is None:
        row = {"short_name": "", "vchannel": "", "long_name": None,
               "source_id": program, "program_number": program,
               "service_type": 0}

    # EIT events for our source_id, merged across table versions.
    events: dict[tuple[int, int], dict] = {}
    for pid in eit_pids:
        for sec in sections.get(pid, []):
            src, evs = parse_eit(sec)
            if src != row["source_id"]:
                continue
            for ev in evs:
                if not ev["title"]:
                    continue
                key = (ev["event_id"], ev["etm_location"])
                cur = events.get(key)
                if cur is None or ev["start_gps"] > cur["start_gps"]:
                    events[key] = ev
    merged = list(events.values())

    # ETT descriptions: join on (source_id << 2) | etm_location (the
    # textbook 0x8000|event_id matched 0/355 events on air).
    for pid in ett_pids:
        for sec in sections.get(pid, []):
            got = parse_ett(sec)
            if not got:
                continue
            ext_id, text = got
            for ev in merged:
                if (row["source_id"] << 2) | ev["etm_location"] == ext_id:
                    ev["description"] = text

    def to_epoch(ev: dict) -> int:
        # Convert from the station's clock domain to ours: with a live GPS
        # clock, GPS+epoch-offset is the time; with a dead/stale clock,
        # anchor the OFFSET between station and wall time at capture start.
        if gps_clock:
            return ev["start_gps"] + GPS_EPOCH_UNIX
        return ev["start_gps"] + (anchor_epoch - (anchor_gps or 0))

    def fmt(ev: dict, start_epoch: int) -> dict:
        out = {
            "title": ev["title"],
            "start_epoch": start_epoch,
            "duration_seconds": ev["duration_seconds"],
            "rating": ev.get("rating"),
        }
        if ev.get("description"):
            out["description"] = ev["description"]
        return out

    # Select now/next in OUR clock domain (never compare raw station-clock
    # values against wall time — Phoenix's dead 2006 clocks are 20 years off
    # and would never select).
    timed = [(to_epoch(e), e) for e in sorted(merged, key=lambda e: e["start_gps"])]
    now_ev = next((e for s, e in timed
                   if s <= wall_epoch and s + e["duration_seconds"] > wall_epoch), None)
    next_ev = next((e for s, e in timed if s > wall_epoch), None)

    return {
        "program_number": row["program_number"],
        "source_id": row["source_id"],
        "service_name": row["short_name"],
        "channel_name": row["long_name"] or row["short_name"] or f"program {program}",
        "vchannel": row["vchannel"],
        "anchor": {"gps_clock": gps_clock, "epoch": anchor_epoch},
        "now": fmt(now_ev, to_epoch(now_ev)) if now_ev else None,
        "next": fmt(next_ev, to_epoch(next_ev)) if next_ev else None,
    }

def extract_stations(ts: bytes) -> list[dict]:
    """All TVCT channels in the capture → station-picker rows (program,
    name, virtual channel, now/next guide), sorted by vchannel. Feeds the
    tune-and-serve channel sidebars: one full-mux capture names EVERY
    service on the mux AND its whole EIT lineup in a single pass — no
    per-channel tuning needed."""
    sections = extract_sections(ts)
    all_secs = [s for psecs in sections.values() for s in psecs]
    rows = [row for sec in all_secs if sec[0] == 0xC8 for row in parse_tvct(sec)]

    def sort_key(r: dict) -> tuple[int, int]:
        try:
            major, minor = r["vchannel"].split(".")
            return (int(major), int(minor))
        except Exception:
            return (9999, 0)

    stations: dict[int, dict] = {}  # by program — the mux repeats its TVCT
    for r in rows:                  # every ~1 s; one row per service wins
        if r["program_number"] not in stations:
            stations[r["program_number"]] = {
                "program": r["program_number"],
                "name": r["long_name"] or r["short_name"]
                        or f"program {r['program_number']}",
                "vchannel": r["vchannel"],
            }

    # One EIT pass over the mux → now/next for every source_id at once
    # (the sidebar's per-row now/next tooltip). Same two-phase approach as
    # build_metadata's earlier draft: first the latest event start per
    # (source, etm), then a second pass picking now/next per source.
    wall = int(time.time())
    anchor_gps = None
    for sec in all_secs:
        gps = parse_stt_gps_seconds(sec)
        if gps is not None:
            anchor_gps = gps
            break
    gps_clock = bool(
        anchor_gps is not None
        and abs(anchor_gps + GPS_EPOCH_UNIX - wall) <= 2 * 86400
    )
    anchor_gps = anchor_gps or 0
    offset = 0 if gps_clock else wall - anchor_gps

    def to_epoch(ev: dict) -> int:
        if gps_clock:
            return ev["start_gps"] + GPS_EPOCH_UNIX
        return ev["start_gps"] + offset

    # Dedup by (source, event_id, etm) — the mux repeats each event in its
    # EIT-k cycle, and keying on (source, etm) alone would collapse a whole
    # day's schedule into its furthest-future event (now never matched).
    latest: dict[tuple[int, int, int], dict] = {}
    for sec in all_secs:
        if sec[0] != 0xCB:
            continue
        src, evs = parse_eit(sec)
        for ev in evs:
            if not ev["title"]:
                continue
            key = (src, ev["event_id"], ev["etm_location"])
            cur = latest.get(key)
            if cur is None or ev["start_gps"] > cur["start_gps"]:
                latest[key] = ev
    per_source: dict[int, list[dict]] = {}
    for (src, _eid, _etm), ev in latest.items():
        per_source.setdefault(src, []).append(ev)

    for prog, st in stations.items():
        evs = sorted(per_source.get(prog, []), key=lambda e: e["start_gps"])
        now_ev = next(
            (e for e in evs
             if to_epoch(e) <= wall < to_epoch(e) + e["duration_seconds"]),
            None,
        )
        next_ev = next((e for e in evs if to_epoch(e) > wall), None)

        def brief(ev: dict) -> dict | None:
            if ev is None:
                return None
            return {
                "title": ev["title"],
                "start_epoch": to_epoch(ev),
                "duration_seconds": ev["duration_seconds"],
                "rating": ev.get("rating"),
            }

        st["now"] = brief(now_ev)
        st["next"] = brief(next_ev)

    return sorted(stations.values(), key=sort_key)

def probe_stream_shape(program: int, capture_path: str) -> dict:
    """One program's codec/geometry from the capture, via ffprobe's
    p:<program> program selector (same invocation shape tune-and-serve's
    source-probe uses). {} when ffprobe is missing or the program has no
    decodable streams — the caller's rows then show no chip, never a wrong
    one. Returns {"codec": "MPEG-2"|"H.264"|…, "w": int, "h": int}."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "quiet", "-select_streams", f"p:{program}",
             "-print_format", "json",
             "-show_entries", "stream=codec_name,codec_type,width,height",
             capture_path],
            capture_output=True, timeout=20, check=False,
        ).stdout
    except (OSError, subprocess.TimeoutExpired):
        return {}
    try:
        streams = json.loads(out or b"{}").get("streams", [])
    except ValueError:
        return {}
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video is None:
        return {}
    codec = str(video.get("codec_name") or "").strip()
    pretty = {"mpeg2video": "MPEG-2", "h264": "H.264", "hevc": "H.265"}.get(
        codec.lower(), codec.upper() or None)
    if not pretty:
        return {}
    try:
        w = int(video.get("width") or 0)
        h = int(video.get("height") or 0)
    except (TypeError, ValueError):
        w = h = 0
    return {"codec": pretty, "w": w, "h": h}


def probe_mux_streams(capture_path: str, programs: list[int]) -> dict[int, dict]:
    """{program: shape} for every TVCT service on the mux. One ffprobe
    subprocess per program from the SAME capture the PSIP tables already
    came from — no extra tuner time; the capture sits on disk."""
    out: dict[int, dict] = {}
    for prog in programs:
        shape = probe_stream_shape(prog, capture_path)
        if shape:
            out[prog] = shape
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("capture", help="full-mux TS capture (dvbv5-zap -P -o …)")
    ap.add_argument("--program", type=int, default=None, help="service id")
    ap.add_argument("--out", help="write metadata JSON here (default: stdout)")
    ap.add_argument("--stations", metavar="OUT",
                    help="write a stations.json (all TVCT channels) here")
    ap.add_argument("--streams", action="store_true",
                    help="probe each station's video codec+geometry (ffprobe "
                         "per program) and stamp {codec,res,w,h} into the "
                         "stations rows — needs --stations")
    ap.add_argument("--start-epoch", type=int, default=None,
                    help="wall-clock anchor (defaults to now)")
    args = ap.parse_args()
    if args.program is None and not args.stations:
        ap.error("--program is required (unless only --stations is given)")
    if args.streams and not args.stations:
        ap.error("--streams needs --stations")

    import os
    cap = os.path.abspath(args.capture)
    with open(args.capture, "rb") as f:
        ts = f.read()

    wrote = False
    if args.stations:
        stations = extract_stations(ts)
        if args.streams:
            shapes = probe_mux_streams(cap, [s["program"] for s in stations])
            for st in stations:
                shape = shapes.get(st["program"])
                if shape:
                    st["codec"] = shape["codec"]
                    st["res"] = shape["h"]  # '720' / '1080' / '480' — display tier
                    st["res_w"] = shape["w"]
            probed = len(shapes)
            print(f"streams: {probed}/{len(stations)} program(s) probed",
                  file=sys.stderr)
        with open(args.stations, "w") as f:
            json.dump(stations, f, indent=1)
            f.write("\n")
        wrote = True
    if args.out:
        if args.program is None:
            ap.error("--out needs --program")
        meta = build_metadata(ts, args.program, args.start_epoch)
        if meta is None:
            print("no PSIP tables found in capture", file=sys.stderr)
            return 1
        payload = json.dumps(meta, indent=1)
        with open(args.out, "w") as f:
            f.write(payload + "\n")
        wrote = True
    return 0 if wrote else 1

if __name__ == "__main__":
    sys.exit(main())
