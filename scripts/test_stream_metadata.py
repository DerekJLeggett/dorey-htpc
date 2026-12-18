#!/usr/bin/env python3
"""Tests for the stream/fetch-body parsers in stream_metadata.py.

`parse_hls_master` picks the highest-bandwidth variant for the IPTV channel
chip; `parse_feed_channel` reads channel-level facts from a partial RSS/Atom
body. Both handle untrusted network text, so malformed and truncated inputs
must return safe empty/default values.

Run: python3 scripts/test_stream_metadata.py
"""

import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location("stream_metadata", os.path.join(HERE, "stream_metadata.py"))
sm = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(sm)


class HlsMasterTests(unittest.TestCase):
    def test_picks_the_highest_bandwidth_variant(self):
        body = """#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
mid.m3u8
"""
        result = sm.parse_hls_master(body)
        self.assertEqual(result["codec"], "avc1.640028")
        self.assertEqual(result["bandwidth"], 5000000)
        self.assertEqual(result["resolution"], "1920x1080")

    def test_accepts_bytes_and_missing_optional_attributes(self):
        body = b'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=not-a-number\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=854x480\nmid.m3u8\n'
        result = sm.parse_hls_master(body)
        self.assertEqual(result, {"bandwidth": 500000, "resolution": "854x480"})

        only_resolution = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=854x480\nmid.m3u8\n'
        self.assertEqual(sm.parse_hls_master(only_resolution), {"resolution": "854x480"})

    def test_returns_empty_for_media_playlists_and_garbage(self):
        for body in (
            None,
            "",
            "#EXTM3U\n#EXTINF:10,\nseg.ts\n",
            "#EXT-X-STREAM-INF:BANDWIDTH=10\n",
            "not a playlist",
        ):
            self.assertEqual(sm.parse_hls_master(body), {})

    def test_invalid_bandwidth_is_dropped(self):
        body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=abc,CODECS="avc1"\nlow.m3u8\n'
        self.assertEqual(sm.parse_hls_master(body), {"codec": "avc1"})


class FeedChannelTests(unittest.TestCase):
    def test_reads_rss_language_generator_and_item_floor(self):
        body = """<?xml version="1.0"?>
<rss version="2.0"><channel>
<language>EN-us</language>
<generator>WordPress</generator>
<item><title>One</title></item>
<item><title>Two</title></item>
<item/>
</channel></rss>
"""
        result = sm.parse_feed_channel(body)
        self.assertEqual(result["language"], "en-us")
        self.assertEqual(result["generator"], "WordPress")
        self.assertEqual(result["item_count"], 3)

    def test_reads_atom_xml_lang_and_entries(self):
        body = """<feed xml:lang="fr">
<entry><title>Un</title></entry>
<entry><title>Deux</title></entry>
</feed>
"""
        result = sm.parse_feed_channel(body)
        self.assertEqual(result["language"], "fr")
        self.assertEqual(result["item_count"], 2)
        self.assertNotIn("generator", result)

    def test_returns_empty_for_non_feed_bodies(self):
        self.assertEqual(sm.parse_feed_channel(None), {})
        self.assertEqual(sm.parse_feed_channel("plain text"), {})
        self.assertEqual(sm.parse_feed_channel(b"<html></html>"), {})


if __name__ == "__main__":
    unittest.main()
