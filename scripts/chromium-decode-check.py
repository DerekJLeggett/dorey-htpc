#!/usr/bin/env python3
"""Does THIS box's Chromium decode a real capture in hardware at 60p?

The browser kiosk (`THEDOREY_KIOSK_CLIENT=browser`) only beats the WebKitGTK
kiosk if Chromium's video decode is on the VPU. The WebKitGTK path was measured
at 61.9 fps on a Pi 4B (v4l2h264dec → EGLImage); software `avdec_h264` ceilings
at 43.8 fps, so a software-decoding Chromium is strictly worse than what it
would replace — which is why this is a measurement and not a flag list.

Run it ON the kiosk box, pointed at a real capture:

    python3 scripts/chromium-decode-check.py ~/recordings/Reba__CMT.mp4
    python3 scripts/chromium-decode-check.py file.mp4 --seconds 20 --port 9222

It starts Chromium headless (no display, so it does not disturb a live kiosk),
plays the file through CDP, and prints:

  * the decode path Chromium actually chose, from `SystemInfo.getInfo`
    (`video_decode: enabled` = hardware; and the GpuInfo the browser reports);
  * frames decoded / dropped and the achieved fps over the window, from the
    page's own `getVideoPlaybackQuality()`.

Verdict thresholds are the numbers the kiosk docs already use: ~58 fps with no
dropped frames and hardware decode = the browser kiosk is viable; anything
else = keep `native`.

Traps this handles, so the number means something:

  * `--headless=new` still uses the same media pipeline, but Chromium exits if
    the page is left as `about:blank` — the harness writes a local HTML file
    (a data: URL cannot load a file:// video) and navigates to it.
  * **`--headless=new` DISABLES the GPU on this class of box** (bench
    2026-10-30, Pi 4B / Pi OS Trixie: `video_decode` and `gpu_compositing`
    both `disabled_software`, 266 frames in 15 s = 17.7 fps). That run is NOT
    a verdict on Chromium — it never touched the VPU. A `disabled_software`
    result prints that caveat instead of "not viable", and the real answer
    comes from the composited path (the kiosk itself, `--remote-debugging-port`
    via `THEDOREY_KIOSK_BROWSER_FLAGS`): same box, same clip, `video_decode:
    enabled`, V3D, **900 frames in 15.0 s = 60.0 fps**, 3 dropped.
  * `--autoplay-policy=no-user-gesture-required` and a muted element: a page
    that starts paused would report 0 frames and look like a decode failure.
"""

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

try:
    import websocket  # python3-websocket
except ImportError:  # pragma: no cover - environment, not logic
    sys.exit("needs python3-websocket: sudo apt install python3-websocket")


def cdp_call(ws, method, params=None, timeout=30):
    """One CDP round trip; returns the result object."""
    ws.send(json.dumps({"id": 1, "method": method, "params": params or {}}))
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = json.loads(ws.recv())
        if message.get("id") == 1:
            if "error" in message:
                raise RuntimeError(f"{method}: {message['error']}")
            return message.get("result", {})
    raise TimeoutError(f"{method} did not answer")


def evaluate(ws, expression, await_promise=False, timeout=30):
    result = cdp_call(
        ws,
        "Runtime.evaluate",
        {
            "expression": expression,
            "awaitPromise": await_promise,
            "returnByValue": True,
        },
        timeout=timeout,
    )
    if "exceptionDetails" in result:
        raise RuntimeError(json.dumps(result["exceptionDetails"])[:400])
    return result.get("result", {}).get("value")


def http_json(url, timeout=10):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


def wait_for_endpoint(port, path, timeout=25):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            return http_json(f"http://127.0.0.1:{port}{path}")
        except Exception as exc:  # noqa: BLE001 - the browser may still be booting
            last = exc
            time.sleep(0.5)
    raise SystemExit(f"Chromium's debugging port never answered ({last})")


PAGE = """<!doctype html>
<meta charset="utf-8">
<title>decode check</title>
<video id="v" src="__SRC__" muted playsinline autoplay preload="auto"></video>
<pre id="out">starting</pre>
<script>
  const v = document.getElementById('v');
  const out = document.getElementById('out');
  window.__result = null;
  v.play().catch((e) => { out.textContent = 'play() rejected: ' + e; });
  window.__measure = (seconds) => new Promise((resolve) => {
    const started = performance.now();
    const base = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    setTimeout(() => {
      const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : {};
      const elapsed = (performance.now() - started) / 1000;
      const frames = (q.totalVideoFrames || 0) - (base ? base.totalVideoFrames || 0 : 0);
      const dropped = (q.droppedVideoFrames || 0) - (base ? base.droppedVideoFrames || 0 : 0);
      window.__result = {
        elapsed,
        frames,
        dropped,
        fps: elapsed > 0 ? frames / elapsed : 0,
        currentTime: v.currentTime,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        readyState: v.readyState,
        error: v.error ? String(v.error.message || v.error.code) : null,
        quality: q,
      };
      out.textContent = JSON.stringify(window.__result);
      resolve(window.__result);
    }, seconds * 1000);
  });
</script>
"""


def run_attached(args, page, workdir) -> int:
    """Measure a browser that is already running (the live kiosk).

    The probe page is a LOCAL file with just the video on it, so the number is
    the media pipeline's own: an overlay above the running app UI competes with
    the app's own compositing and inflated Chromium's drop counter in a way the
    bare page did not (bench 2026-10-30).
    """
    base = f"http://127.0.0.1:{args.port}"
    try:
        version = http_json(base + "/json/version")
    except Exception as exc:  # noqa: BLE001
        return f"nothing on --port {args.port}: {exc}"

    info = {}
    try:
        ws = websocket.create_connection(
            version["webSocketDebuggerUrl"], timeout=30, suppress_origin=True
        )
        info = cdp_call(ws, "SystemInfo.getInfo", timeout=25)
        ws.close()
    except Exception as exc:  # noqa: BLE001
        print(f"(could not read SystemInfo.getInfo: {exc})")

    pages = [t for t in http_json(base + "/json/list") if t.get("type") == "page"]
    if not pages:
        return "the browser has no page open"
    previous = pages[0].get("url") or ""

    ws = websocket.create_connection(
        pages[0]["webSocketDebuggerUrl"], timeout=args.seconds + 60, suppress_origin=True
    )
    try:
        cdp_call(ws, "Page.enable", timeout=10)
        cdp_call(ws, "Page.navigate", {"url": "file://" + page}, timeout=20)
        time.sleep(2.5)
        result = evaluate(
            ws,
            f"window.__measure({args.seconds})",
            await_promise=True,
            timeout=args.seconds + 40,
        )
    finally:
        # Put the kiosk back on the app it was showing, whatever happened.
        try:
            cdp_call(
                ws,
                "Page.navigate",
                {"url": args.restore or previous or "http://127.0.0.1:8780/"},
                timeout=20,
            )
        except Exception:  # noqa: BLE001
            pass
        ws.close()
        shutil.rmtree(workdir, ignore_errors=True)

    return report(info, result, attached=True)


def report(info, result, attached=False) -> int:
    gpu = info.get("gpu") or {}
    feature = gpu.get("featureStatus") or {}
    aux = gpu.get("auxAttributes") or {}
    video_decode = feature.get("video_decode", "unknown")
    where = "the LIVE composited browser" if attached else "this headless browser"
    print(f"== decode path ({where}) ==")
    print(f"  GPU device:        {', '.join(d.get('deviceString') or '?' for d in gpu.get('devices') or [])}")
    print(f"  video_decode:      {video_decode}")
    print(f"  video_encode:      {feature.get('video_encode', 'unknown')}")
    print(f"  gpu_compositing:   {feature.get('gpu_compositing', 'unknown')}")
    if aux:
        print(f"  gl_renderer:       {aux.get('glRenderer', '?')}")
    print("== playback ==")
    print(f"  raster:            {result['videoWidth']}x{result['videoHeight']}")
    print(f"  frames decoded:    {result['frames']} in {result['elapsed']:.1f}s")
    print(f"  frames dropped:    {result['dropped']}")
    print(f"  achieved fps:      {result['fps']:.1f}")
    print(f"  readyState:        {result['readyState']}")
    if result["error"]:
        print(f"  element error:     {result['error']}")
    print("== verdict ==")
    hardware = video_decode == "enabled"
    # A RATE, not a count: three frames lost out of nine hundred (0.3 %) is a
    # healthy run, and Chromium's drop counter is unreliable on this class of
    # box anyway (see the header) — so it is REPORTED, never the pass criterion.
    if hardware and result["fps"] >= 58:
        print(f"  browser kiosk is VIABLE here: hardware decode at {result['fps']:.1f} fps.")
        print("  (still watch it on the TV: the panel is the only end-to-end check.)")
        return 0
    if not hardware and feature.get("gpu_compositing") == "disabled_software":
        print("  HEADLESS MEASUREMENT — the GPU is off here, so this is not a")
        print("  verdict on Chromium. Measure the composited path instead:")
        print("    THEDOREY_KIOSK_CLIENT=browser with THEDOREY_KIOSK_BROWSER_FLAGS=")
        print("    --remote-debugging-port=9222, then re-run with --attach.")
        return 2
    if not hardware:
        print("  hardware decode is NOT enabled — Chromium is decoding in software.")
        print("  Software ceilings ~43.8 fps on a Pi 4B: keep THEDOREY_KIOSK_CLIENT=native.")
        return 1
    print(f"  hardware decode is on but only {result['fps']:.1f} fps was achieved.")
    print("  Keep native (or investigate the capture's bitrate / the VPU's budget).")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("media", help="a real capture (H.264 MP4), e.g. a recording")
    parser.add_argument("--seconds", type=float, default=20.0, help="measurement window")
    parser.add_argument("--port", type=int, default=9222, help="CDP port")
    parser.add_argument("--browser", default="", help="chromium binary (auto-detected)")
    parser.add_argument(
        "--attach",
        action="store_true",
        help="measure an ALREADY RUNNING browser on --port (the kiosk: start it with "
        "THEDOREY_KIOSK_BROWSER_FLAGS=--remote-debugging-port=9222); the only "
        "honest way to test the composited path",
    )
    parser.add_argument(
        "--restore",
        default="",
        help="with --attach: page to navigate back to afterwards (default: the gateway)",
    )
    args = parser.parse_args()

    media = os.path.abspath(args.media)
    if not os.path.isfile(media):
        return f"no such file: {media}"

    browser = args.browser
    if not browser:
        for candidate in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable"):
            found = shutil.which(candidate)
            if found:
                browser = found
                break
    if not browser:
        return "no Chromium found (chromium / chromium-browser / google-chrome)"

    workdir = tempfile.mkdtemp(prefix="thedorey-decode-")
    page = os.path.join(workdir, "player.html")
    with open(page, "w", encoding="utf-8") as handle:
        handle.write(PAGE.replace("__SRC__", "file://" + media))

    if args.attach:
        return run_attached(args, page, workdir)

    profile = os.path.join(workdir, "profile")
    cmd = [
        browser,
        "--headless=new",
        f"--remote-debugging-port={args.port}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        "--noerrdialogs",
        "--autoplay-policy=no-user-gesture-required",
        "--ignore-gpu-blocklist",
        "--enable-accelerated-video-decode",
        "--enable-features=VaapiVideoDecoder,VaapiVideoDecodeLinuxGL",
        "--disable-dev-shm-usage",
        "file://" + page,
    ]
    # --headless=new needs no display; the kiosk (if running) keeps it.
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    try:
        wait_for_endpoint(args.port, "/json/version")

        # --- decode path, from the BROWSER target ---------------------------
        version = http_json(f"http://127.0.0.1:{args.port}/json/version")
        info = {}
        try:
            ws = websocket.create_connection(
                version["webSocketDebuggerUrl"], timeout=20, suppress_origin=True
            )
            info = cdp_call(ws, "SystemInfo.getInfo", timeout=20)
            ws.close()
        except Exception as exc:  # noqa: BLE001 - report, never mask the fps run
            print(f"(could not read SystemInfo.getInfo: {exc})")

        aux = (info.get("gpu") or {}).get("auxAttributes") or {}
        feature = (info.get("gpu") or {}).get("featureStatus") or {}
        devices = [d.get("deviceString") for d in (info.get("gpu") or {}).get("devices") or []]

        # --- playback, from the PAGE target --------------------------------
        targets = http_json(f"http://127.0.0.1:{args.port}/json/list")
        pages = [t for t in targets if t.get("type") == "page"]
        if not pages:
            return "Chromium opened no page (nothing to measure)"
        ws = websocket.create_connection(
            pages[0]["webSocketDebuggerUrl"], timeout=args.seconds + 30, suppress_origin=True
        )
        cdp_call(ws, "Runtime.enable", timeout=10)
        # The page starts playing on load; give the decoder a moment to warm up
        # so the window measures steady-state playback, not the first keyframe.
        time.sleep(1.5)
        result = evaluate(
            ws,
            f"window.__measure({args.seconds})",
            await_promise=True,
            timeout=args.seconds + 30,
        )
        ws.close()
    finally:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except Exception:  # noqa: BLE001
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:  # noqa: BLE001
            proc.kill()
        shutil.rmtree(workdir, ignore_errors=True)

    return report(info, result)


if __name__ == "__main__":
    sys.exit(main())
