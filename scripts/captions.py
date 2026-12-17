#!/usr/bin/env python3
"""Caption daemon for tune-and-serve: emits captions.vtt for the player page.

Two sources, CC-wins priority (the broadcast's own captions are correct —
timing, speaker labels, [music] cues; whisper only fills the no-CC case and
is always marked "auto" so the page can label it):

  1. CEA-608/708 closed captions — ccextractor over the whole-mux PSIP
     capture ($WORK/psip.ts, all-PIDs so every program's captions exist;
     -cc2 cues per program are approximated by cue density per program
     stream, which is WHY this is whole-file: -select isn't reliable with
     rolling captures). Re-extracted ~once per capture generation.
  2. Whisper speech-to-text — faster-whisper small.en (int8, CPU) over the
     same capture, ONLY when CC produced nothing. ~1.9× realtime on this
     6-core i5: a 15 s capture costs ~9 s.

Mode selection (tune-and-serve.sh passes one):
  --mode cc       closed captions only (no whisper economics)
  --mode auto     CC first; whisper fallback when the capture carries none
  --mode off      daemon exits immediately (flag parse contract)

Output:
  $WORK/captions.vtt     the WebVTT the page's <track> loads (no-store)
  $WORK/captions.meta    "cc" | "auto"  (what produced the current vtt)

Behavioral notes:
  * SRT → VTT conversion handles the CRLF + fixed-position padding lines
    ccextractor emits (center-of-screen captions arrive as 2-3 padded
    lines; we strip leading/trailing spaces per line).
  * The daemon exits when $WORK disappears (script teardown).
  * Every failure is non-fatal for the PLAYER: no captions.vtt written →
    the page just has no <track> cues. The daemon retries on its loop.
  * The whisper model loads once (~400 MB RAM as int8) and stays resident;
    per-run the segment loop is incremental (capture grows → re-STT from
    ~the last 30 s, ignoring the previous segment boundary drift).

Usage: captions.py --work DIR --psip PSIP_TS --mode (cc|auto)
                      [--venv /home/user/git/rss/.venv-whisper]
"""
from __future__ import annotations

import argparse
import itertools
import json
import os
import re
import subprocess
import sys
import time

VTT_HEADER = "WEBVTT\n"

SRT_TIME = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)")


def ts_to_seconds(h, m, s, ms):
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


def fmt_ts(seconds: float) -> str:
    """WebVTT timestamp, MM:SS.mmm (or HH:MM:SS.mmm if >1h — not expected here)."""
    seconds = max(0.0, seconds)
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}".replace(".", ".")


def srt_to_vtt(srt_path: str) -> list[tuple[float, float, str]]:
    """Parse an SRT (ccextractor-shape) into [(start_s, end_s, text)].
    Timestamp detection is done per-BLOCK with the timing line dropped from
    the text by position (m.start()), NOT per-line-index guessing — text
    itself may contain a timestamp-shaped string and ccextractor cues carry
    fixed-position padding that must be trimmed."""
    if not os.path.exists(srt_path):
        return []
    try:
        raw = open(srt_path, encoding="utf-8", errors="replace").read()
    except OSError:
        return []
    # Normalize newlines and strip ^M remnants.
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n\n+", raw)
    cues = []
    for block in blocks:
        m = SRT_TIME.search(block)
        if not m:
            continue
        g = m.groups()
        start = ts_to_seconds(g[0], g[1], g[2], g[3])
        end = ts_to_seconds(g[4], g[5], g[6], g[7])
        # Text = every line AFTER the timing line (index line sits before it;
        # both are dropped positionally). Trim screen-padding whitespace but
        # keep internal line structure (speaker labels span their own lines).
        tail = block[m.end():]
        text = "\n".join(t.strip() for t in tail.split("\n") if t.strip())
        if not text:
            continue
        cues.append((start, max(end, start + 0.5), text))
    return cues


def write_vtt(path: str, cues: list[tuple[float, float, str]]) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(VTT_HEADER + "\n")
        for start, end, text in cues:
            f.write(f"{fmt_ts(start)} --> {fmt_ts(end)}\n{text}\n\n")
    os.replace(tmp, path)


def write_meta(path: str, value: str) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(value)
    os.replace(tmp, path)


def extract_cc(psip_path: str, srt_path: str) -> bool:
    """Run ccextractor over the capture; True if cues came out."""
    if not (os.path.exists(psip_path) and os.path.getsize(psip_path) > 0):
        return False
    for stale in (srt_path, srt_path + ".tmp"):
        try:
            os.unlink(stale)
        except OSError:
            pass
    try:
        r = subprocess.run(
            ["ccextractor", "-out=srt", "-quiet", "-o", srt_path, psip_path],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    if r.returncode != 0:
        return False
    cues = srt_to_vtt(srt_path)
    return len(cues) > 0


def whisper_transcribe(psip_path: str, model) -> list[tuple[float, float, str]]:
    """Segment the capture's audio; returns whisper-shaped cues."""
    try:
        segments, _info = model.transcribe(psip_path, language="en", vad_filter=True)
        cues = []
        for s in segments:
            text = (s.text or "").strip()
            if text:
                cues.append((max(0.0, s.start), max(s.end, s.start + 0.5), text))
        return cues
    except Exception as e:
        print(f"whisper failed: {e}", file=sys.stderr)
        return []


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--work", required=True, help="tune-and-serve workdir")
    ap.add_argument("--psip", required=True, help="PSIP all-PID capture path")
    ap.add_argument("--mode", choices=["cc", "stt", "auto", "off"], default="cc",
                    help="cc: closed captions only; stt: whisper only; "
                         "auto: CC when present, whisper otherwise")
    ap.add_argument("--venv", default="/home/user/git/rss/.venv-whisper",
                    help="faster-whisper venv root (auto mode only)")
    ap.add_argument("--poll", type=float, default=30.0,
                    help="seconds between re-extraction passes")
    args = ap.parse_args()

    if args.mode == "off":
        return 0

    have_ccx = subprocess.run(["which", "ccextractor"], capture_output=True).returncode == 0
    if not have_ccx:
        print("ccextractor not installed — CC branch disabled", file=sys.stderr)
        if args.mode == "cc":
            return 0  # nothing to do; player just gets no track

    model = None
    if args.mode in ("stt", "auto"):
        try:
            sys.path.insert(0, os.path.join(args.venv, "lib", "python3.13", "site-packages"))
            from faster_whisper import WhisperModel
            model = WhisperModel("small.en", device="cpu", compute_type="int8")
            print("whisper small.en (int8) loaded")
        except Exception as e:
            print(f"whisper unavailable ({e}) — auto mode degrades to CC-only", file=sys.stderr)

    vtt_path = os.path.join(args.work, "captions.vtt")
    meta_path = os.path.join(args.work, "captions.meta")
    last_size = -1

    while os.path.isdir(args.work):
        try:
            size = os.path.getsize(args.psip) if os.path.exists(args.psip) else 0
            if size != last_size:
                last_size = size
                produced = False
                want_cc = have_ccx and args.mode != "stt"
                if want_cc:
                    produced = extract_cc(args.psip, vtt_path.replace(".vtt", ".srt"))
                    if produced:
                        cues = srt_to_vtt(vtt_path.replace(".vtt", ".srt"))
                        write_vtt(vtt_path, cues)
                        write_meta(meta_path, "cc")
                        print(f"cc: {len(cues)} cues")
                if not produced and model is not None:
                    cues = whisper_transcribe(args.psip, model)
                    if cues:
                        write_vtt(vtt_path, cues)
                        write_meta(meta_path, "auto")
                        print(f"whisper: {len(cues)} auto cues")
                if not produced and model is None:
                    # Neither source produced anything — clear the vtt so the
                    # player doesn't show a stale cue list from a previous gen.
                    try:
                        os.unlink(vtt_path)
                    except OSError:
                        pass
        except Exception as e:
            print(f"captions pass error: {e}", file=sys.stderr)
        time.sleep(args.poll)
    return 0


if __name__ == "__main__":
    sys.exit(main())
