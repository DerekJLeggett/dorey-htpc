#!/usr/bin/env python3
"""Speech-to-text over HTTP: faster-whisper behind an OpenAI-compatible API.

The desktop app can transcribe on its own machine (embedded `radio_stt.py`),
but a headless box like media-box has no GPU and a two-hour capture costs half
an hour of CPU there. This server is the other end of "point speech-to-text
at the box with the GPU" (About -> Connection & Storage -> Speech-to-text
host): it takes the same 16 kHz mono audio the app would have decoded
locally and answers with timed segments, which the app writes into the same
`.vtt`/`.txt` sidecars it always has.

Self-contained on purpose — copy it to any machine with Python 3.9+,
`pip install faster-whisper`, and run it. Nothing here imports the app.

    python stt-server.py --port 8021                 # small.en, CUDA if it works
    python stt-server.py --model distil-large-v3     # accuracy over speed
    python stt-server.py --host 127.0.0.1            # this box only

Endpoints (only what the app needs, plus the usual health probe):

    GET  /health                     -> {"status":"ok","model":...,"device":...}
    GET  /v1/models                  -> {"data":[{"id": "<model>"}]}
    POST /v1/audio/transcriptions    multipart: file, model?, language?,
                                     task?=transcribe|translate,
                                     response_format?=verbose_json|json|text

`response_format=verbose_json` (the default) returns
`{"task","language","duration","text","segments":[{"id","start","end","text"}]}`;
the segments are load-bearing for the app (playback captions and podcast
chapters are placed by them), so a client must not collapse them to text.

Device: CUDA float16 when it really runs, else CPU int8. "There is a CUDA
device" is not "CUDA can run" — ctranslate2 reports one where cuBLAS fails
to load and only fails at the first encoder pass — so the model is built and
then made to transcribe one second of silence; any failure falls back. On
Windows the cuBLAS/cuDNN DLLs are borrowed from an Ollama install when the
venv has no `nvidia-*-cu12` wheels (same rule as the app's own whisper path).

Concurrency: one model, one transcription at a time (ctranslate2 does not
share a model across threads for this workload), but the HTTP server is
threaded so /health keeps answering while a long job runs.
"""
from __future__ import annotations

import argparse
import email.parser
import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ── device selection ────────────────────────────────────────────────────

_DLL_HANDLES: list = []


def _dll_dirs() -> list[str]:
    """Directories carrying cuBLAS/cuDNN for ctranslate2, best first."""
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
        base = os.environ.get("LOCALAPPDATA")
        if base:
            lib = os.path.join(base, "Programs", "Ollama", "lib", "ollama")
            for cuda in ("cuda_v12", "cuda_v13"):
                dirs.append(os.path.join(lib, cuda))
        toolkit = os.environ.get("CUDA_PATH")
        if toolkit:
            dirs.append(os.path.join(toolkit, "bin"))
    return [d for d in dirs if os.path.isdir(d)]


def _enable_cuda_dlls() -> int:
    if os.name != "nt":
        return 0
    for d in _dll_dirs():
        try:
            _DLL_HANDLES.append(os.add_dll_directory(d))
        except Exception:  # noqa: BLE001
            continue
    return len(_DLL_HANDLES)


def build_model(model_name: str):
    """(model, device, compute) — CUDA when it really runs, else CPU int8."""
    from faster_whisper import WhisperModel  # noqa: PLC0415

    want = os.environ.get("THEDOREY_STT_DEVICE", "auto").strip().lower()
    # Same knob name the app's local whisper uses, so one env pins both. On a
    # card where ctranslate2 has no kernels for the architecture, int8 runs
    # faster than float16 (measure; the default stays float16).
    compute = os.environ.get("THEDOREY_STT_COMPUTE", "").strip() or "float16"
    if want in ("", "auto", "cuda", "gpu"):
        if os.name == "nt":
            _enable_cuda_dlls()
        try:
            model = WhisperModel(model_name, device="cuda", compute_type=compute)
            import numpy as np  # noqa: PLC0415

            list(model.transcribe(np.zeros(16000, dtype=np.float32), vad_filter=False)[0])
            return model, "cuda", compute
        except Exception as exc:  # noqa: BLE001
            print(f"stt-server: cuda unavailable ({exc}); using cpu int8", file=sys.stderr, flush=True)
    return WhisperModel(model_name, device="cpu", compute_type="int8"), "cpu", "int8"


# ── state ───────────────────────────────────────────────────────────────


class State:
    def __init__(self) -> None:
        self.model = None
        self.model_name = "small.en"
        self.device = "cpu"
        self.compute = "int8"
        self.lock = threading.Lock()  # one transcription at a time
        self.busy = False
        self.started = time.time()
        self.jobs = 0


STATE = State()


# ── HTTP ────────────────────────────────────────────────────────────────


def parse_multipart(content_type: str, body: bytes) -> tuple[dict[str, str], dict[str, tuple[str, bytes]]]:
    """(fields, files) from a multipart/form-data body.

    `email` is the stdlib's multipart parser (cgi was removed in 3.13); it
    needs the Content-Type header prepended to the body, which is what this
    does. Returns file payloads in memory — the app uploads extracted
    16 kHz mono audio (~260 MB for two hours), not the capture.
    """
    msg = email.parser.BytesParser().parsebytes(
        b"Content-Type: " + content_type.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
    )
    fields: dict[str, str] = {}
    files: dict[str, tuple[str, bytes]] = {}
    if not msg.is_multipart():
        return fields, files
    for part in msg.walk():
        if part.get_content_maintype() == "multipart":
            continue
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        filename = part.get_filename()
        if filename:
            files[name] = (filename, payload)
        else:
            fields[name] = payload.decode("utf-8", "replace").strip()
    return fields, files


def transcribe_kwargs(fields: dict[str, str]) -> dict:
    """OpenAI request fields -> faster_whisper.transcribe() kwargs.

    `language` absent means auto-detect; `task=translate` translates into
    English (whisper only translates X → en). The app pins `language` for
    its default "en" mode precisely so a multilingual model cannot flip a
    station's captions between languages.
    """
    kwargs: dict = {}
    language = fields.get("language", "").strip().lower()
    if language and language not in ("auto", "any"):
        kwargs["language"] = language
    task = fields.get("task", "").strip().lower()
    if task == "translate":
        kwargs["task"] = "translate"
    return kwargs


def fmt_ts(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000.0)))
    hours, rem = divmod(ms_total, 3600_000)
    minutes = rem // 60_000
    rem = rem % 60_000
    sec = rem // 1000
    ms = rem % 1000
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{sec:02d}.{ms:03d}"
    return f"{minutes:02d}:{sec:02d}.{ms:03d}"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "thedorey-stt/1"

    # -- helpers --
    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _text(self, code: int, body: str) -> None:
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003 - stdlib shape
        print(f"[stt-server] {self.address_string()} {fmt % args}", file=sys.stderr, flush=True)

    # -- routes --
    def do_GET(self) -> None:  # noqa: N802 - stdlib shape
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path in ("/health", "/healthz"):
            self._json(
                200,
                {
                    "status": "ok",
                    "model": STATE.model_name,
                    "device": STATE.device,
                    "compute": STATE.compute,
                    "busy": STATE.busy,
                    "uptime_s": int(time.time() - STATE.started),
                    "jobs": STATE.jobs,
                },
            )
            return
        if path == "/v1/models":
            self._json(200, {"object": "list", "data": [{"id": STATE.model_name, "object": "model"}]})
            return
        self._json(404, {"error": {"message": f"no route {path}"}})

    def do_POST(self) -> None:  # noqa: N802 - stdlib shape
        path = self.path.split("?", 1)[0].rstrip("/")
        if path != "/v1/audio/transcriptions":
            self._json(404, {"error": {"message": f"no route {path}"}})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self._json(400, {"error": {"message": "empty body"}})
            return
        # 2 GB: a two-hour 16 kHz mono FLAC is ~260 MB; anything near the cap
        # is a client that uploaded the capture instead of its audio.
        if length > 2 * 1024 * 1024 * 1024:
            self._json(
                413,
                {"error": {"message": "audio too large — send extracted 16 kHz mono audio, not the capture"}},
            )
            return
        body = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in ctype:
            self._json(400, {"error": {"message": "expected multipart/form-data with a 'file' part"}})
            return
        fields, files = parse_multipart(ctype, body)
        if "file" not in files:
            self._json(400, {"error": {"message": "no 'file' part"}})
            return
        filename, payload = files["file"]
        if not payload:
            self._json(400, {"error": {"message": "empty 'file' part"}})
            return

        suffix = os.path.splitext(filename)[1] or ".flac"
        handle, temp_path = tempfile.mkstemp(prefix="stt-upload-", suffix=suffix)
        try:
            with os.fdopen(handle, "wb") as f:
                f.write(payload)
            payload = b""  # the temp file owns it now; free the copy
            result = self._run(temp_path, fields)
        except Exception as exc:  # noqa: BLE001
            self._json(500, {"error": {"message": str(exc)}})
            return
        finally:
            try:
                os.remove(temp_path)
            except OSError:
                pass

        want = fields.get("response_format", "verbose_json").strip().lower()
        if want == "text":
            self._text(200, result["text"] + "\n")
        elif want == "json":
            self._json(200, {"text": result["text"]})
        else:
            self._json(200, result)

    def _run(self, path: str, fields: dict[str, str]) -> dict:
        with STATE.lock:
            if STATE.model is None:  # --no-warm: the first job pays the load
                model, device, compute = build_model(STATE.model_name)
                STATE.model, STATE.device, STATE.compute = model, device, compute
                print(
                    f"[stt-server] model ready: {STATE.model_name} on {device}/{compute}",
                    file=sys.stderr,
                    flush=True,
                )
            STATE.busy = True
            try:
                started = time.time()
                segments, info = STATE.model.transcribe(
                    path,
                    vad_filter=True,
                    condition_on_previous_text=False,
                    **transcribe_kwargs(fields),
                )
                cues = []
                texts = []
                for seg in segments:
                    text = (seg.text or "").strip()
                    if len(text) < 2:
                        continue
                    start = float(seg.start)
                    end = float(max(seg.end, start + 0.3))
                    cues.append({"id": len(cues), "start": round(start, 3), "end": round(end, 3), "text": text})
                    texts.append(text)
                duration = round(float(getattr(info, "duration", 0.0) or 0.0), 3)
                elapsed = time.time() - started
                STATE.jobs += 1
                print(
                    f"[stt-server] {duration:.1f}s audio in {elapsed:.1f}s "
                    f"({duration / elapsed if elapsed else 0:.2f}x), {len(cues)} cues",
                    file=sys.stderr,
                    flush=True,
                )
                return {
                    "task": "translate" if transcribe_kwargs(fields).get("task") == "translate" else "transcribe",
                    "language": getattr(info, "language", None),
                    "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
                    "duration": duration,
                    "text": " ".join(texts).strip(),
                    "segments": cues,
                }
            finally:
                STATE.busy = False


class SttServer(ThreadingHTTPServer):
    daemon_threads = True
    # Windows treats SO_REUSEADDR as "bind the port anyway": a stale instance
    # keeps answering while the new one shadows it, so two models serve random
    # requests (bench 2026-10-24 — a killed wrapper left the real server up).
    # Refuse to start there instead of half-working.
    allow_reuse_address = os.name != "nt"


def main() -> int:
    ap = argparse.ArgumentParser(description="faster-whisper transcription server (OpenAI-compatible)")
    ap.add_argument("--host", default="0.0.0.0", help="bind address (default: all interfaces)")
    ap.add_argument("--port", type=int, default=8021, help="port (default: 8021)")
    ap.add_argument(
        "--model",
        default=os.environ.get("THEDOREY_STT_MODEL", "").strip() or "small.en",
        help="faster-whisper checkpoint (default: $THEDOREY_STT_MODEL or small.en)",
    )
    ap.add_argument("--no-warm", action="store_true", help="load the model on the first request instead of at startup")
    args = ap.parse_args()

    STATE.model_name = args.model
    try:
        server = SttServer((args.host, args.port), Handler)
    except OSError as exc:
        # A second instance must fail LOUDLY: two servers on one port answer
        # at random (one may be an old build or an old model).
        print(f"[stt-server] cannot listen on {args.host}:{args.port}: {exc}", file=sys.stderr, flush=True)
        return 2
    print(
        f"[stt-server] listening on http://{args.host}:{args.port} (model {args.model})",
        file=sys.stderr,
        flush=True,
    )
    if not args.no_warm:
        model, device, compute = build_model(args.model)
        STATE.model, STATE.device, STATE.compute = model, device, compute
        print(f"[stt-server] model ready: {args.model} on {device}/{compute}", file=sys.stderr, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
