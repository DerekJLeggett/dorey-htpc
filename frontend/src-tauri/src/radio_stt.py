#!/usr/bin/env python3
'''Radio speech-to-text: faster-whisper captions for OTA radio sessions.

Embedded in the Rust binary (include_str!) and written into the session dir
at spawn — no packaging/resources changes. Two modes:

  --dir DIR          LIVE mode: watch DIR's segNNN.ts HLS stream (the 2 s
                     AAC segments the radio live remux writes) and append
                     cues to DIR/st.vtt as the broadcast grows. Exits when
                     DIR disappears (teardown removes it).
  --transcribe FILE  BATCH mode: transcribe one finished recording
                     (mp4/m4a) into FILE's stem as .vtt (cued) + .txt.
  --serve            RESIDENT mode: load the model once and answer one
                     JSON request per stdin line, so the voice assistant
                     does not pay a Python start + model load per utterance
                     (see run_serve for the protocol).

Language / translation (caption dialect), from --lang or the
THEDOREY_RADIO_STT_LANG env (arg wins; unset = "en"):

  en / unset   English-only model (small.en), captions verbatim English.
               The cheapest path — zero behavior change for the default.
  translate    Multilingual model (small): language auto-detected per
               window and every caption comes out ENGLISH (Whisper only
               translates X → en). Spanish/Polish stations become readable.
  auto         Multilingual model, auto-detect, captions verbatim in the
               spoken language (record Spanish stations in Spanish text).
  ISO-639 code (e.g. "es")  Multilingual model pinned to that language,
               captions verbatim — for stations whose scripts flip between
               languages and auto-detect wobbles.

Model: faster-whisper small, CPU int8 by default, CUDA float16 when the box
can actually run it. Measured on the bench (RTX 5050 laptop, 60 s clip,
small.en, warm pass): CPU int8 13.3 s, CUDA float16 2.9 s — 4.6x faster.
"Can actually run it" is PROBED, not assumed: ctranslate2 reports a CUDA
device on machines where `cublas64_12.dll` cannot be loaded, so the model
is built on CUDA and then made to transcribe one second of silence; any
failure (missing/mismatched cuBLAS or cuDNN) falls back to CPU int8 with a
stderr note instead of losing the captions. On Windows the CUDA DLLs are
borrowed from the Ollama install that ships them
(`lib/ollama/cuda_v1*`, already required for this app's AI features) when
the venv has no `nvidia-cublas-cu12` wheels — verified working with
ctranslate2 4.8 / cuBLAS 12.3. An explicit `THEDOREY_STT_DEVICE=cpu|cuda`
(or `auto`, the default) pins it, and `THEDOREY_STT_MODEL` swaps the
checkpoint (e.g. `base.en` for speed, `distil-large-v3` for accuracy).

Live cadence: tick 10 s, transcribe all *closed* segments since the cursor
(skipping the newest, which ffmpeg is still writing). Cue timestamps are
absolute session time (segment index * hls_time), so cue streams survive
the sliding window.

Remote captions (`--remote URL`, "Speech-to-text host" in About): each window
is POSTed to an OpenAI-compatible server instead of the local model — the
window is ~12 s of 16 kHz mono, and a GPU host answers in about 3 s. The
tick is 10 s, so `--remote-timeout` (default 8 s, THEDOREY_STT_REMOTE_TIMEOUT)
is a hard bound: a LAN round trip that would MISS the tick is abandoned and
that window is transcribed locally instead. Three consecutive misses turn the
remote off for the rest of the session (paying a timeout every tick is worse
than losing the GPU), and the local model stays loaded as the fallback. On a
box with no whisper at all, remote-only running still works: a failed window
is skipped rather than fatal.

Every failure is silent for the PLAYER: no st.vtt written means the UI
simply offers no captions. faster-whisper not importable → exit 0 quietly
(the whisper-less deployment trades, same as ccextractor for TV).

Usage: radio_stt.py [--lang LANG] (--dir DIR | --transcribe FILE)
'''
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time

SEG_RE = re.compile(r"^seg(\w+)\.ts$")  # analog+HD both write seg%03d.ts
HLS_TIME = 2.0  # seconds per segment (both radio live ffmpeg shapes)
TICK_S = 10.0
MAX_BATCH_SEGS = 6  # transcribe at most ~12 s per window (CPU budget)
STARTUP_GRACE_S = 120.0  # wait this long for the first playlist (below)
REMOTE_TIMEOUT_S = 8.0  # the tick is 10 s: a slower answer is a miss
REMOTE_MAX_MISSES = 3  # consecutive misses before local-only for the session

# ── Caption language / translation config ──────────────────────────────
# One table shared by --lang and the env flip. The Rust side passes the
# per-station setting as --lang when the station defines one; deployments
# without a station setting use the env (both default to "en"). Whisper
# translates from any language ENGLISHWARD only; "auto" and ISO codes
# caption verbatim in the detected/pinned language.

def caption_mode(lang: str | None) -> str:
    """Normalize the lang setting to a mode: en | translate | verbatim | auto."""
    if lang is None or lang == '':
        lang = os.environ.get('THEDOREY_RADIO_STT_LANG', 'en').strip().lower()
    else:
        lang = lang.strip().lower()
    if lang in ('', 'en', 'english'):
        return 'en'
    if lang == 'translate':
        return 'translate'
    if lang == 'auto':
        return 'auto'
    if re.fullmatch(r'[a-z]{2}', lang):
        return 'verbatim'
    return 'en'  # unknown value → the safe default

def caption_lang(lang: str | None) -> str:
    """The effective language setting (normalized lower-case string)."""
    if lang is None or lang == '':
        lang = os.environ.get('THEDOREY_RADIO_STT_LANG', 'en').strip().lower()
    else:
        lang = lang.strip().lower()
    return lang

def transcribe_kwargs(lang: str | None) -> dict:
    """faster_whisper.transcribe() kwargs for the configured mode."""
    mode = caption_mode(lang)
    if mode == 'en':
        return {'language': 'en'}
    if mode == 'translate':
        return {'task': 'translate'}  # auto-detect + translate X → English
    if mode == 'verbatim':
        return {'language': caption_lang(lang)}  # pinned ISO-639 code
    return {'language': None}  # 'auto': free detection


# ── Device selection ──────────────────────────────────────────────
#
# GPU whisper is ~4.6x faster than CPU int8 HERE, but "there is a CUDA
# device" is not "CUDA can run": ctranslate2 reports device 0 on a box whose
# cublas64_12.dll cannot be loaded, and that only surfaces at the first
# encoder run. So the CUDA model is built AND probed with one second of
# silence; any failure drops to CPU int8 instead of losing the captions.

_DLL_HANDLES: list = []  # os.add_dll_directory handles must outlive the call


def _dll_dirs() -> list[str]:
    """Directories that carry cuBLAS/cuDNN for ctranslate2, best first."""
    dirs: list[str] = []
    try:
        import sysconfig

        site = sysconfig.get_paths().get("purelib")
    except Exception:  # noqa: BLE001
        site = None
    if site:
        for pkg in ("cublas", "cudnn"):
            for sub in ("bin", "lib"):
                dirs.append(os.path.join(site, "nvidia", pkg, sub))
    if os.name == "nt":
        # Ollama bundles a CUDA runtime (cublas64_12 + cudart64_12) for its
        # own backend; borrowing it means GPU captions with no 700 MB of
        # nvidia-*-cu12 wheels. Absent/half-updated Ollama just fails the
        # probe and the CPU fallback takes over.
        base = os.environ.get("LOCALAPPDATA")
        if base:
            lib = os.path.join(base, "Programs", "Ollama", "lib", "ollama")
            for cuda in ("cuda_v12", "cuda_v13"):
                dirs.append(os.path.join(lib, cuda))
        toolkit = os.environ.get("CUDA_PATH")
        if toolkit:
            dirs.append(os.path.join(toolkit, "bin"))
    return [d for d in dirs if os.path.isdir(d)]


def enable_cuda_dlls() -> int:
    """Add those dirs to the Windows DLL search path; returns how many."""
    if os.name != "nt":
        return 0
    for d in _dll_dirs():
        try:
            _DLL_HANDLES.append(os.add_dll_directory(d))
        except Exception:  # noqa: BLE001 - a bad dir must not kill captions
            continue
    return len(_DLL_HANDLES)


def stt_model_name(default: str) -> str:
    """THEDOREY_STT_MODEL swaps the checkpoint (blank-safe)."""
    override = os.environ.get("THEDOREY_STT_MODEL", "").strip()
    return override or default


def _probe(model) -> None:
    """One second of silence through the encoder — proves cuBLAS/cuDNN load."""
    import numpy as np

    segments, _info = model.transcribe(
        np.zeros(16000, dtype=np.float32), vad_filter=False
    )
    list(segments)


def cpu_thread_cap() -> int:
    """Thread cap for an UNATTENDED batch (0 = let ctranslate2 decide).

    faster-whisper sizes its pool from the machine, and on a 4-core Pi 4B one
    background batch held ~2.8 cores of `top` while the kiosk's own UI starved
    (bench 2026-10-29). `nice` decides who wins a contested core; this decides
    how many cores are contested at all. media.rs sets THEDOREY_STT_THREADS to
    half the machine for the spawns nobody is waiting on (capture-end
    transcript, the podcast batch, the caption backfill). Live captions and
    push-to-talk have a deadline, so they keep every core.
    """
    raw = os.environ.get("THEDOREY_STT_THREADS", "").strip()
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 0


def build_model(model_name: str):
    """WhisperModel on CUDA when it can really run, else CPU int8."""
    from faster_whisper import WhisperModel  # noqa: PLC0415

    want = os.environ.get("THEDOREY_STT_DEVICE", "auto").strip().lower()
    if want in ("", "auto", "cuda", "gpu"):
        if os.name == "nt":
            enable_cuda_dlls()
        try:
            model = WhisperModel(model_name, device="cuda", compute_type="float16")
            _probe(model)
            print(f"stt: cuda/float16 {model_name}", file=sys.stderr)
            return model
        except Exception as exc:  # noqa: BLE001
            print(
                f"stt: cuda unavailable ({exc}); falling back to cpu int8",
                file=sys.stderr,
            )
    threads = cpu_thread_cap()
    if threads:
        return WhisperModel(
            model_name, device="cpu", compute_type="int8", cpu_threads=threads
        )
    return WhisperModel(model_name, device="cpu", compute_type="int8")


def parse_ts(ts: str) -> float:
    h, m, rest = ts.split(":")
    s, ms = rest.split(".")
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0


def fmt_ts(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000.0)))
    parts, rem = divmod(ms_total, 3600_000)
    minutes = rem // 60_000
    rem = rem % 60_000
    sec = rem // 1000
    ms = rem % 1000
    if parts > 0:
        return f"{parts:02d}:{minutes:02d}:{sec:02d}.{ms:03d}"
    return f"{minutes:02d}:{sec:02d}.{ms:03d}"


class CueBook:
    """The transcript produced so far, held whole and rewritten atomically."""

    def __init__(self, path: str):
        self.path = path
        self.cues: list[tuple[float, float, str]] = []

    def append(self, cues: list[tuple[float, float, str]]):
        self.cues.extend(cues)
        body = "WEBVTT\n\n"
        for start, end, text in self.cues:
            body += f"{fmt_ts(start)} --> {fmt_ts(end)}\n{text}\n\n"
        tmp = self.path + ".tmp"
        # Write-then-rename must CLOSE the handle first: os.open's fd stayed
        # open, and Windows refuses to replace a file with a live handle
        # (WinError 32), so every window failed and st.vtt never appeared —
        # the whole live transcript was lost on Windows.
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(body)
        os.replace(tmp, self.path)


def remote_fields(lang: str | None) -> dict[str, str]:
    """Language/task fields for a remote request — mirrors transcribe_kwargs."""
    mode = caption_mode(lang)
    if mode == 'translate':
        return {'task': 'translate'}
    if mode == 'verbatim':
        return {'language': caption_lang(lang)}
    if mode == 'auto':
        return {}  # the server auto-detects, same as {'language': None}
    return {'language': 'en'}


def transcribe_remote(base: str, wav: str, lang: str | None, timeout: float):
    """Transcribe one window on the configured host; raises on any failure.

    The response must carry timed segments (`verbose_json`): live cues are
    placed on session time, and a text-only answer cannot be placed at all.
    """
    import json
    import urllib.request

    with open(wav, 'rb') as f:
        audio = f.read()
    boundary = 'thedorey' + os.urandom(8).hex()
    fields = {'response_format': 'verbose_json', **remote_fields(lang)}
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"'
                f'\r\n\r\n{value}\r\n'
            ).encode()
        )
    parts.append(
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
            'filename="window.wav"\r\nContent-Type: audio/wav\r\n\r\n'
        ).encode()
        + audio
        + b'\r\n'
    )
    parts.append(f'--{boundary}--\r\n'.encode())
    req = urllib.request.Request(
        base.rstrip('/') + '/v1/audio/transcriptions',
        data=b''.join(parts),
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}'},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read().decode('utf-8', 'replace'))
    cues = []
    for seg in payload.get('segments') or []:
        text = (seg.get('text') or '').strip()
        if len(text) < 2:
            continue
        start = float(seg.get('start') or 0.0)
        end = float(seg.get('end') or start)
        cues.append((start, max(end, start + 0.3), text))
    if not cues and (payload.get('text') or '').strip():
        raise ValueError('server answered without segment times')
    return cues


def closed_segments(directory: str) -> list[tuple[int, str]]:
    """Closed (i.e. not the newest) segNNN.ts files, oldest first."""
    segs = []
    for name in os.listdir(directory):
        m = SEG_RE.match(name)
        if m:
            segs.append((int(m.group(1)), name))
    segs.sort()
    return segs[:-1] if len(segs) > 1 else []


def decode_window(directory: str, segs: list[tuple[int, str]]) -> str | None:
    """Concat the run of segments into one 16 kHz mono wav (whisper input)."""
    wav = os.path.join(directory, "stt-window.wav")
    lst = os.path.join(directory, "stt-list.txt")
    with open(lst, "w") as f:
        for _, name in segs:
            f.write(f"file '{name}'\n")
    proc = subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", lst,
            "-ar", "16000", "-ac", "1", "-vn", "-f", "wav", wav,
        ],
        capture_output=True,
    )
    os.remove(lst)
    if proc.returncode != 0 or not os.path.exists(wav):
        return None
    return wav


def run_live(directory: str, model, lang: str | None, remote=None):
    """Caption a live session dir.

    `model` is the local fallback and may be None (remote-only box, no
    faster-whisper); `remote` is (base_url, timeout_s) or None.
    """
    vtt = os.path.join(directory, "st.vtt")
    book = CueBook(vtt)
    cursor = 0  # next segment index not yet transcribed
    misses = 0  # consecutive remote misses (timeouts/errors)
    started = time.time()
    while True:
        if not os.path.isdir(directory):
            return  # session teardown removed the dir
        # live.m3u8 appears only after the remuxer's FIRST segment, while
        # this daemon spawns right after the session dir is created — a
        # slow first segment (station lock, nrsc5 startup) made the daemon
        # exit here as silently as a teardown would, costing captions for
        # the whole session. Wait out a grace window instead; a dir that
        # truly went away is detected by the isdir check above.
        if not os.path.exists(os.path.join(directory, "live.m3u8")):
            if time.time() - started < STARTUP_GRACE_S:
                time.sleep(TICK_S)
                continue
            return  # no playlist ever landed — give up quietly
        segs = [s for s in closed_segments(directory) if s[0] >= cursor]
        if not segs:
            time.sleep(TICK_S)
            continue
        run = segs[:MAX_BATCH_SEGS]
        wav = decode_window(directory, run)
        if wav is None:
            cursor = run[-1][0] + 1  # skip undecodable segment run
            time.sleep(1.0)
            continue
        t0 = run[0][0] * HLS_TIME
        found = None
        # Remote first (a GPU host keeps this box free), bounded by the tick:
        # an answer that would land after it is a miss, and the local model
        # takes that window instead.
        if remote is not None and misses < REMOTE_MAX_MISSES:
            url, timeout = remote
            try:
                found = [
                    (t0 + start, t0 + end, text)
                    for start, end, text in transcribe_remote(url, wav, lang, timeout)
                ]
                misses = 0
            except Exception as exc:  # noqa: BLE001 — never kill the daemon
                misses += 1
                print(
                    f"remote window missed the tick ({exc}); "
                    f"{misses}/{REMOTE_MAX_MISSES}",
                    file=sys.stderr,
                )
                if misses >= REMOTE_MAX_MISSES:
                    print(
                        "remote captions off for this session; local whisper takes over",
                        file=sys.stderr,
                    )
                found = None
        if found is None and model is not None:
            try:
                segments, _ = model.transcribe(wav, vad_filter=True, **transcribe_kwargs(lang))
                found = []
                for seg in segments:
                    text = (seg.text or "").strip()
                    if len(text) < 2:
                        continue
                    found.append(
                        (t0 + seg.start, t0 + max(seg.end, seg.start + 0.3), text)
                    )
            except Exception as exc:  # noqa: BLE001 — never kill the daemon
                print(f"whisper window failed: {exc}", file=sys.stderr)
                try:
                    os.remove(wav)
                except OSError:
                    pass
                cursor = run[-1][0] + 1
                time.sleep(1.0)
                continue
        if found:
            book.append(found)
        try:
            os.remove(wav)
        except OSError:
            pass
        cursor = run[-1][0] + 1
        time.sleep(TICK_S)


def run_batch(source: str, model, lang: str | None):
    """Transcribe a finished capture next to itself: <stem>.vtt + <stem>.txt."""
    if not os.path.exists(source):
        return 1
    stem = os.path.splitext(source)[0]
    try:
        segments, _ = model.transcribe(
            source, vad_filter=True, condition_on_previous_text=False,
            **transcribe_kwargs(lang),
        )
        vtt = stem + ".vtt"
        txt = stem + ".txt"
        vtt_body = "WEBVTT\n\n"
        txt_lines = []
        for seg in segments:
            text = (seg.text or "").strip()
            if len(text) < 2:
                continue
            vtt_body += (
                f"{fmt_ts(seg.start)} --> {fmt_ts(max(seg.end, seg.start + 0.3))}\n"
                f"{text}\n\n"
            )
            txt_lines.append(f"[{fmt_ts(seg.start)}] {text}")
        tmp = vtt + ".tmp"
        with open(tmp, "w") as f:
            f.write(vtt_body)
        os.replace(tmp, vtt)
        with open(txt, "w") as f:
            f.write("\n".join(txt_lines) + "\n")
        return 0
    except Exception as exc:  # noqa: BLE001
        print(f"whisper batch failed: {exc}", file=sys.stderr)
        return 1


def run_serve(model, lang: str | None, model_name: str) -> int:
    """Answer transcription requests on stdin until stdin closes.

    One JSON object per line, both ways (the shell owns the pipe):

      {"pcm": "<base64 int16 little-endian mono>", "rate": 16000}
        -> {"text": "..."}            ("" when nothing intelligible)
        -> {"error": "..."}           (the worker stays up)
      {"bye": true}                  -> exits 0

    The model is loaded once, before the ready line. A malformed request
    must never kill the worker: a voice assistant that dies on one bad line
    stops answering until the app restarts.
    """
    import base64
    import json

    import numpy as np

    print(json.dumps({"ready": True, "model": model_name}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:  # noqa: BLE001
            print(json.dumps({"error": "request is not JSON"}), flush=True)
            continue
        if req.get("bye"):
            return 0
        try:
            rate = int(req.get("rate") or 16000)
            if rate != 16000:
                raise ValueError(f"whisper wants 16000 Hz PCM, got {rate}")
            raw = base64.b64decode(req.get("pcm") or "")
            audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            if audio.size < 1600:  # < 100 ms
                print(json.dumps({"text": ""}), flush=True)
                continue
            # beam_size=1: commands are short and latency is the point.
            segments, _info = model.transcribe(
                audio,
                vad_filter=True,
                condition_on_previous_text=False,
                beam_size=1,
                **transcribe_kwargs(lang),
            )
            text = " ".join((seg.text or "").strip() for seg in segments).strip()
            print(json.dumps({"text": text}), flush=True)
        except Exception as exc:  # noqa: BLE001 — stay up
            print(json.dumps({"error": str(exc)}), flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dir", help="live session dir to caption")
    g.add_argument("--transcribe", help="finished recording to transcribe")
    g.add_argument("--serve", action="store_true", help="resident stdin/stdout worker")
    ap.add_argument(
        "--lang",
        help="caption language/translation mode (en|translate|auto|ISO-639); "
        "default: THEDOREY_RADIO_STT_LANG or en",
    )
    ap.add_argument(
        "--remote",
        help="live mode: transcribe windows on a speech-to-text host "
        "(http://host:port) instead of the local model",
    )
    ap.add_argument(
        "--remote-timeout",
        type=float,
        help=f"seconds a remote window may take before it counts as a miss "
        f"(default {REMOTE_TIMEOUT_S:g}, THEDOREY_STT_REMOTE_TIMEOUT)",
    )
    args = ap.parse_args()
    remote = None
    if args.dir and args.remote:
        timeout = args.remote_timeout or os.environ.get("THEDOREY_STT_REMOTE_TIMEOUT")
        try:
            timeout = float(timeout or REMOTE_TIMEOUT_S)
        except ValueError:
            timeout = REMOTE_TIMEOUT_S
        remote = (args.remote, max(1.0, min(float(timeout), TICK_S - 1.0)))
    try:
        import faster_whisper  # noqa: F401, PLC0415 (lazy import)
        have_whisper = True
    except Exception:
        have_whisper = False
    if not have_whisper and not remote:
        return 0  # whisper-less deployment: silent no-op, UI just has no ST
    # English-only `small.en` is the cheapest checkpoint and covers the
    # default; every mode that must HEAR another language (translate, auto,
    # pinned ISO code) needs the multilingual `small` instead (same size).
    model_name = stt_model_name("small.en" if caption_mode(args.lang) == "en" else "small")
    model = None
    if have_whisper:
        try:
            model = build_model(model_name)
        except Exception as exc:  # noqa: BLE001
            print(f"whisper model load failed: {exc}", file=sys.stderr)
            if not remote:
                return 1
            # Remote-only: a missed window is skipped, never fatal.
            print("remote captions only — no local fallback", file=sys.stderr)
    if args.dir:
        run_live(args.dir, model, args.lang, remote)
        return 0
    if args.serve:
        return run_serve(model, args.lang, model_name)
    return run_batch(args.transcribe, model, args.lang)


if __name__ == "__main__":
    sys.exit(main())
