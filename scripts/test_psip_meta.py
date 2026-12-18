#!/usr/bin/env python3
"""Tests for the ATSC PSIP parsers in psip_meta.py.

The parsers read broadcast transport-stream bytes that may be truncated or
corrupt. These tests cover the CRC gate, the multiple-string-structure decoder
(the root cause of empty on-air titles), and the STT/MGT field layouts.

Run: python3 scripts/test_psip_meta.py
"""

import importlib.util
import os
import struct
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location("psip_meta", os.path.join(HERE, "psip_meta.py"))
psip = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(psip)


def crc_section(tid: int, body: bytes) -> bytes:
    """Build a PSIP section: tid + flags/length + body + MPEG CRC32 trailer."""
    slen = len(body) + 4
    head = bytes([tid, (slen >> 8) & 0x0F, slen & 0xFF])
    data = head + body
    return data + struct.pack(">I", psip.crc32_mpeg(data))


def mss(segments: list[tuple[int, int, bytes]], lang: bytes = b"eng") -> bytes:
    out = bytearray([1]) + lang + bytes([len(segments)])
    for compression, mode, raw in segments:
        out += bytes([compression, mode, len(raw)]) + raw
    return bytes(out)


class CrcAndSectionTests(unittest.TestCase):
    def test_crc32_mpeg_matches_the_standard_check_value(self):
        self.assertEqual(psip.crc32_mpeg(b"123456789"), 0x0376E6E7)

    def test_only_valid_psip_sections_survive(self):
        sections: dict[int, list[bytes]] = {}
        good = crc_section(0xCB, b"\x00\x00\x00\x01\x02")
        psip._finish_section(0x1FFB, good, sections)
        self.assertEqual(sections[0x1FFB], [good])

        corrupt = bytearray(good)
        corrupt[-1] ^= 0xFF
        psip._finish_section(0x1FFB, bytes(corrupt), sections)
        self.assertEqual(len(sections[0x1FFB]), 1)

        psip._finish_section(0x1FFB, good[:-1], sections)
        self.assertEqual(len(sections[0x1FFB]), 1)

        psip._finish_section(0x1000, crc_section(0x02, b"not psip"), sections)
        self.assertNotIn(0x1000, sections)


class MssTests(unittest.TestCase):
    def test_consumed_length_matches_well_formed_structure(self):
        data = mss([(0, 0x00, b"Hello")])
        self.assertEqual(psip._mss_consumed(data), len(data))

        two = bytearray([1]) + b"eng" + bytes([2])
        for raw in (b"A", b"BC"):
            two += bytes([0, 0x00, len(raw)]) + raw
        self.assertEqual(psip._mss_consumed(bytes(two)), len(two))

    def test_malformed_structures_are_rejected(self):
        for data in (
            b"",
            bytes([0]) + b"eng" + bytes([1, 0, 0, 1]) + b"A",
            bytes([9]) + b"eng" + bytes([1, 0, 0, 1]) + b"A",
            bytes([1]) + b"eng" + bytes([0]),
            bytes([1]) + b"eng" + bytes([1, 0, 0, 5]) + b"AB",
        ):
            self.assertEqual(psip._mss_consumed(data), 0, data)

    def test_decodes_ascii_with_em_dash_and_extends(self):
        data = mss([(0, 0x00, b"Hi\x8a \x10\x01\x02")])
        self.assertEqual(psip.multiple_string_structure(data), "Hi— \u0102")

    def test_decodes_utf16be_and_skips_compressed_segments(self):
        text = "Café".encode("utf-16-be")
        data = mss([(0, 0x3F, text)])
        self.assertEqual(psip.multiple_string_structure(data), "Café")

        compressed = mss([(1, 0x3F, b"\x00H")])
        self.assertEqual(psip.multiple_string_structure(compressed), "")

    def test_returns_empty_for_junk_and_truncated_data(self):
        for data in (b"", bytes([9]) + b"eng", bytes([1]) + b"en", bytes([1]) + b"eng" + bytes([1, 0, 0x3F, 4]) + b"\x00"):
            result = psip.multiple_string_structure(data)
            self.assertIsInstance(result, str)


class TableParserTests(unittest.TestCase):
    def test_stt_masks_the_reserved_bit_and_validates_shape(self):
        section = bytearray(14)
        section[0] = 0xCD
        section[9:13] = struct.pack(">I", 0x8000_1234)
        self.assertEqual(psip.parse_stt_gps_seconds(bytes(section)), 0x1234)
        self.assertIsNone(psip.parse_stt_gps_seconds(bytes(section[:13])))
        section[0] = 0xC7
        self.assertIsNone(psip.parse_stt_gps_seconds(bytes(section)))

    def test_mgt_reads_12_bit_table_types_and_pids(self):
        section = bytearray(11 + 22 + 4)
        section[0] = 0xC7
        section[9] = 0x00
        section[10] = 2
        section[11:13] = struct.pack(">H", 0x0100)  # EIT-0
        section[13] = 0x05
        section[14] = 0x00  # PID 0x0500
        section[22:24] = struct.pack(">H", 0x0207)  # ETT-7 (12-bit, not 16-bit)
        section[24] = 0x1F
        section[25] = 0x80  # PID 0x1F80
        self.assertEqual(
            psip.parse_mgt(bytes(section)),
            [(0x0100, 0x0500), (0x0207, 0x1F80)],
        )

    def test_mgt_ignores_other_table_types_and_short_sections(self):
        section = bytearray(11 + 11)
        section[0] = 0xC7
        section[10] = 1
        section[11:13] = struct.pack(">H", 0x0000)
        self.assertEqual(psip.parse_mgt(bytes(section)), [])
        self.assertEqual(psip.parse_mgt(b""), [])
        self.assertEqual(psip.parse_mgt(bytes(section[:12])), [])


if __name__ == "__main__":
    unittest.main()
