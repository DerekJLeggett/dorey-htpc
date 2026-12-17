#!/usr/bin/env python3
"""
Stream/fetch-body metadata parsers shared by the CORS probe scripts.

These extract STATION-LEVEL (channel/factory) facts from the response body
the CORS probe already downloads — never per-program data:

  parse_hls_master(body) — IPTV: for a master (.m3u8) playlist return the
      CODECS / BANDWIDTH / RESOLUTION of the highest-bandwidth variant.
      Media playlists and non-manifest bodies return {}.
  parse_feed_channel(body) — RSS/Atom: channel-level language, generator and
      a floor item/entry count from the probe's 64KB body slice.
"""

import re

# --- HLS -------------------------------------------------------------------

_STREAM_INF = re.compile(r'^#EXT-X-STREAM-INF:(.*)$', re.MULTILINE)
_ATTR = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]+)')


def _parse_attrs(line):
    return {m.group(1): m.group(2).strip('"') for m in _ATTR.finditer(line)}


def parse_hls_master(body):
    """Highest-bandwidth variant's codec/bandwidth/resolution from a master
    playlist body (str or bytes). {} when the body is not a master playlist
    (media playlist, direct .ts/.mp4, garbage)."""
    if body is None:
        return {}
    if isinstance(body, bytes):
        try:
            body = body.decode('utf-8', errors='ignore')
        except Exception:
            return {}
    if '#EXTM3U' not in body or '#EXT-X-STREAM-INF' not in body:
        return {}

    best = {}
    best_bw = -1
    for m in _STREAM_INF.finditer(body):
        attrs = _parse_attrs(m.group(1))
        try:
            bw = int(attrs.get('BANDWIDTH', '0'))
        except ValueError:
            bw = 0
        if bw > best_bw:
            best_bw = bw
            best = attrs

    if not best:
        return {}
    out = {}
    if best.get('CODECS'):
        # first codec is the video (or only) codec
        out['codec'] = best['CODECS'].split(',')[0].strip()[:100]
    if best.get('BANDWIDTH'):
        try:
            out['bandwidth'] = int(best['BANDWIDTH'])
        except ValueError:
            pass
    if best.get('RESOLUTION'):
        out['resolution'] = best['RESOLUTION'].strip()[:20]
    return out


# --- RSS / Atom channel-level facts -----------------------------------------

_ITEM_RE = re.compile(r'<(item|entry)[\s>/]', re.IGNORECASE)  # includes <entry/> self-closed
_LANG_RE = re.compile(
    r'<language[^>]*>([^<]+)</language>|<feed[^>]*xml:lang="([^"]+)"', re.IGNORECASE)
_GENERATOR_RE = re.compile(r'<generator[^>]*>([^<]+)</generator>', re.IGNORECASE)


def parse_feed_channel(body):
    """Channel-level facts from an RSS/Atom body slice:
    {language, generator, item_count}. Item count is a FLOOR — it counts
    occurrences in the slice the probe downloaded (first 64KB)."""
    if body is None:
        return {}
    if isinstance(body, bytes):
        try:
            body = body.decode('utf-8', errors='ignore')
        except Exception:
            return {}
    if '<rss' not in body.lower() and '<feed' not in body.lower():
        return {}

    out = {}
    m = _LANG_RE.search(body)
    if m:
        lang = (m.group(1) or m.group(2) or '').strip().lower()
        if lang:
            out['language'] = lang[:20]
    m = _GENERATOR_RE.search(body)
    if m:
        gen = re.sub(r'<[^>]+>', '', m.group(1)).strip()
        if gen:
            out['generator'] = gen[:255]
    out['item_count'] = len(_ITEM_RE.findall(body))
    return out
