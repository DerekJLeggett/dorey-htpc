#!/usr/bin/env bash
# One-command health check for a DEPLOYED TheDorey shell over SSH — the
# Raspberry Pi / arm64 box, or any machine running the desktop deb.
#
# Almost every probe goes through the LAN gateway's IPC bridge, so each check
# exercises the code path a browser or a remote desktop would use rather than a
# parallel copy of it: the app answers, not the distro.
#
#   scripts/smoke-arm64.sh                  # default host: raspberrypi
#   scripts/smoke-arm64.sh pi@10.0.0.5      # any ssh target
#   THEDOREY_LAN_PORT=8780 scripts/smoke-arm64.sh
#   scripts/smoke-arm64.sh raspberrypi --live 29/5    # + tune a real channel
#
# --live RF/PROGRAM goes further than the static probes: it tunes a channel
# through the app, waits for the session's HLS playlist AND its caption track,
# then tears the session down and asserts nothing was left behind. It owns the
# dongle for a minute or two, so it is opt-in and it SKIPS (warn) rather than
# interfering when a session is already running. --caption-timeout SECONDS
# overrides the 90 s caption wait.
#
# Exit status is the number of FAILED checks (0 = healthy), so a deploy script
# can gate on it. Legitimately optional pieces (ccextractor, espeak-ng, a box
# with no dongle) warn, never fail. This is the cheap gate that mirrors the
# bench verification recorded in AGENTS.md → "What a deb install runs on a
# Pi 4B".
set -uo pipefail

usage() {
  # Every leading comment line after the shebang, de-hashed.
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

HOST="${THEDOREY_SMOKE_HOST:-raspberrypi}"
PORT="${THEDOREY_LAN_PORT:-8780}"
LIVE=""
CAPTION_TIMEOUT="${THEDOREY_SMOKE_CAPTION_TIMEOUT:-90}"
while [ $# -gt 0 ]; do
  case "$1" in
    --live)
      LIVE="${2:-}"
      if [ -z "$LIVE" ]; then echo "--live needs RF/PROGRAM (e.g. --live 29/5)" >&2; exit 2; fi
      shift 2
      ;;
    --live=*) LIVE="${1#*=}"; shift ;;
    --caption-timeout)
      CAPTION_TIMEOUT="${2:-90}"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) HOST="$1"; shift ;;
  esac
done

if ! ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" true 2>/dev/null; then
  echo "FAIL  cannot ssh to '$HOST' (pass a target: scripts/smoke-arm64.sh user@host)" >&2
  exit 1
fi
if ! ssh -o BatchMode=yes "$HOST" 'command -v python3 >/dev/null' 2>/dev/null; then
  echo "FAIL  no python3 on '$HOST' — the check itself runs in python3 (stdlib only)" >&2
  exit 1
fi

echo "TheDorey smoke check — $HOST, gateway :$PORT"
# The probe's arguments ride as ONE quoted command string: ssh joins its argv
# with spaces and DROPS the empty ones, so `python3 - 8780 "" 90` reaches the
# host as `python3 - 8780 90` — without --live, $LIVE is empty, the probe read
# 90 as RF/program and died with IndexError on the missing sys.argv[3] before
# checking anything (bench 2026-10-27). Quoting keeps the slot.
ssh -o BatchMode=yes "$HOST" "python3 - '$PORT' '$LIVE' '$CAPTION_TIMEOUT'" <<'PY'
"""Probe the RUNNING shell on the machine it runs on. Stdlib only (urllib,
shutil, subprocess), so whatever python3 the box has is enough — the app's own
STT venv needs no involvement."""
import json
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PORT = int(sys.argv[1])
BASE = f"http://127.0.0.1:{PORT}"
LIVE = sys.argv[2] if len(sys.argv) > 2 else ""
CAPTION_TIMEOUT = int(sys.argv[3] or 90)

fails = 0
warns = 0


def ok(msg):
    print(f"  ok    {msg}", flush=True)


def warn(msg):
    global warns
    warns += 1
    print(f"  warn  {msg}", flush=True)


def bad(msg):
    global fails
    fails += 1
    print(f"  FAIL  {msg}", flush=True)


def sec(msg):
    print(f"\n{msg}", flush=True)


def ipc(cmd, payload=None, timeout=30):
    """POST /__lan/ipc/<cmd> the way the webview's shim does."""
    body = json.dumps({} if payload is None else payload).encode()
    req = urllib.request.Request(
        f"{BASE}/__lan/ipc/{cmd}",
        data=body,
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode()
    except Exception as err:  # noqa: BLE001  # any transport failure is a check failure
        return None, str(err)


def http(path, method="GET", timeout=20):
    req = urllib.request.Request(f"{BASE}{path}", method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode()
    except Exception as err:  # noqa: BLE001
        return None, str(err)


def call(cmd, payload=None, timeout=30):
    """ipc() + JSON decode: (status, parsed | None, raw)."""
    status, raw = ipc(cmd, payload, timeout)
    try:
        return status, json.loads(raw), raw
    except Exception:  # noqa: BLE001
        return status, None, raw


# --- the app ---------------------------------------------------------------
sec("app")
# Two binaries can be the app: `thedorey` (the shell — desktop, or the kiosk's
# own window) and `thedorey-server` (the headless service: same backend, no
# webview, no display). At most one runs, behind the single-instance guard.
running = []
for name in ("thedorey-server", "thedorey"):
    try:
        pids = subprocess.run(["pgrep", "-x", name], capture_output=True, text=True).stdout.split()
    except Exception:  # noqa: BLE001
        pids = []
    if pids:
        running.append((name, pids))
if running:
    for name, pids in running:
        extra = f" +{len(pids) - 1} more" if len(pids) > 1 else ""
        ok(f"{name} running (pid {pids[0]}{extra})")
else:
    # Name the unit that actually owns the app on THIS box: a kiosk machine runs
    # the system unit (cage on tty1) with the headless user unit masked, so the
    # old hint pointed at a unit that is not even loaded there.
    kiosk = (
        subprocess.run(
            ["systemctl", "cat", "thedorey-kiosk.service"], capture_output=True
        ).returncode
        == 0
    )
    hint = (
        "systemctl status thedorey-kiosk; journalctl -u thedorey-kiosk"
        if kiosk
        else "systemctl --user status thedorey-headless"
    )
    bad(f"thedorey is NOT running — {hint}")

# --- the LAN gateway and its IPC boundary ----------------------------------
sec(f"gateway :{PORT}")
status, _ = http("/")
if status == 200:
    ok("UI served (HTTP 200)")
else:
    bad(f"UI not served (HTTP {status}) — is the gateway on {PORT}?")

status, cands, raw = call("lan_candidates")
if status == 200 and isinstance(cands, list):
    ok(f"IPC bridge answers ({len(cands)} LAN candidate URL(s))")
else:
    bad(f"IPC lan_candidates failed (HTTP {status}): {raw[:120]}")

status, _ = http("/__lan/ipc/lan_candidates")
if status == 405:
    ok("IPC is POST-only (405 on GET)")
else:
    warn(f"GET /__lan/ipc/... returned {status}, expected 405")

status, _ = ipc("open_external_url", {"url": "https://example.com/"})
if status == 403:
    ok("host-only commands refused over the LAN (403)")
elif status is None:
    bad("open_external_url unreachable (gateway down) — the LAN refusal is UNPROVEN")
else:
    bad(f"open_external_url was NOT refused (HTTP {status}) — a LAN tab must never open links on the host")

# --- tuner tools, as the APP resolves them ---------------------------------
sec("tuner tools (app-side resolve_tool, not PATH)")
status, tools, raw = call("tuner_setup")
if not isinstance(tools, list):
    bad(f"tuner_setup failed (HTTP {status}): {raw[:120]}")
else:
    found = {t.get("tool"): t.get("found") for t in tools if isinstance(t, dict)}
    for tool in ("rtl_test", "rtl_fm", "rtl_power"):
        if found.get(tool):
            ok(f"{tool} found")
        else:
            bad(f"{tool} missing — the radio paths need the rtl-sdr package")
    for tool, feature in (("nrsc5", "HD Radio"), ("redsea", "RDS station names")):
        if found.get(tool):
            ok(f"{tool} found")
        else:
            warn(f"{tool} missing — {feature} unavailable (optional helper)")
    if "tsp" in found and not found["tsp"]:
        ok("tsp absent (only Windows OTA TV needs TSDuck)")

status, available, raw = call("tuner_available")
if available is True:
    ok("tuner_available(): true")
else:
    bad(f"tuner_available(): {available!r} — the tuner modules are not usable here")

# --- host binaries the feature set needs -----------------------------------
sec("host tools")
for binary, needed, hint in (
    ("ffmpeg", True, "apt install ffmpeg — every capture, transcode and poster needs it"),
    ("ffprobe", True, "apt install ffmpeg"),
    ("python3", False, "song ID and the whisper install need it"),
    # The headless unit's binary, not a helper: it is what makes a box serve the
    # app with no webview, no display and no Xvfb at all.
    ("thedorey-server", False, "reinstall the deb — systemd/thedorey-headless.service runs it"),
    ("espeak-ng", False, "apt install espeak-ng — narrated briefings and spoken answers"),
    ("ccextractor", False, "source build — ffmpeg decodes captions without it, just slower"),
):
    path = shutil.which(binary)
    if path:
        ok(f"{binary}: {path}")
    elif needed:
        bad(f"{binary} missing ({hint})")
    else:
        warn(f"{binary} missing ({hint})")

# --- speech-to-text: what the recording/podcast pipelines gate on ----------
sec("speech-to-text")
status, stt, raw = call("stt_status", timeout=60)
if not isinstance(stt, dict):
    bad(f"stt_status failed (HTTP {status}): {raw[:120]}")
elif stt.get("whisperOk"):
    ok(f"faster-whisper usable ({stt.get('interpreter')})")
elif (stt.get("remote") or {}).get("ready"):
    ok(f"transcription delegated to host {stt['remote'].get('url')}")
else:
    warn("no transcription: install faster-whisper (About → Connection & Storage) or point STT at a host")

# --- tuners visible to the shell -------------------------------------------
sec("tuners")
status, tuners, raw = call("tuner_list")
if not isinstance(tuners, dict):
    bad(f"tuner_list failed (HTTP {status}): {raw[:120]}")
else:
    rows = tuners.get("tuners") or []
    if rows:
        shown = ", ".join(rows[:4]) + (" …" if len(rows) > 4 else "")
        ok(f"{len(rows)} tuner(s): {shown}")
    else:
        warn(f"no tuner found — {tuners.get('hint') or 'attach a dongle'}")

# --- hardware / encoder path ----------------------------------------------
sec("hardware")
status, hw, raw = call("hardware_status", timeout=90)
if not isinstance(hw, dict) or not isinstance(hw.get("video"), dict):
    warn(f"hardware_status unavailable (HTTP {status}): {raw[:120]}")
else:
    video = hw["video"]
    cpu = hw.get("cpu") or {}
    device = f" on {video['device']}" if video.get("device") else ""
    ok(f"video encode: {video.get('encode')}{device}")
    if cpu.get("model"):
        ok(f"cpu: {cpu['model']} × {cpu.get('threads')}")

    # The tuner's remote is an evdev keyboard, and the two ways it goes silent
    # (wrong rc protocol enabled / a keymap that cannot produce the app's keys)
    # are exactly what About's Hardware card reports. A bound keymap is NOT
    # proof the receiver delivers — some tuners register rc0 and never decode
    # anything — so the driver's own verdict is checked too.
    ir = hw.get("ir")
    if isinstance(ir, dict):
        label = ir.get("name") or ir.get("device")
        if not ir.get("keymapRead"):
            # `keymapRead: false` is two different problems and `keymapTool`
            # tells them apart: a missing tool is an install, a tool that is
            # present means this shell's user is outside `input`. Telling
            # somebody to install ir-keytable on a box that has it is the
            # conflation the self-test stopped making (bench 2026-11-23: this
            # box answers keymapTool true, keymapRead false).
            if ir.get("keymapTool"):
                warn(f"IR receiver {label}: protocols {ir.get('protocols')} "
                     "(this user is not in the `input` group — "
                     "sudo scripts/setup-tuner-firmware.sh --install)")
            else:
                warn(f"IR receiver {label}: protocols {ir.get('protocols')} "
                     "(install ir-keytable to read the keymap)")
        elif ir.get("missing"):
            missing = ", ".join(ir["missing"])
            warn(f"IR receiver {label}: {len(ir['missing'])} key(s) not decoded "
                 f"({missing}) — scripts/ir-remote-keymap.sh remaps them")
        else:
            ok(f"IR receiver {label}: "
               f"{', '.join(ir.get('enabled') or []) or 'no protocol'} · keymap bound")
        try:
            out = subprocess.run(
                ["sudo", "-n", "dmesg"], capture_output=True, text=True, timeout=10
            )
            if out.returncode == 0 and "Remote control support is not available" in out.stdout:
                warn("the driver disabled this receiver (\"Remote control support "
                     "is not available for this card\") — no keymap can make it work")
        except Exception:  # noqa: BLE001  # no passwordless sudo: skip the verdict
            pass

    # A remap is DRIVER state, so a reboot restores the stock table. The
    # oneshot unit is what makes `keymap bound` survive one. This is checked
    # for EVERY box rather than only when a receiver is reported (surviving a
    # reboot is a fact about the machine), and it asks the APP first: the
    # shell's own `keymapBoot` is the same field About draws, so the gate and
    # the page cannot hold two opinions. systemctl is only the fallback for a
    # shell that predates the field. A box with no receiver and no unit says
    # nothing — there is no remote for a boot to lose.
    boot = hw.get("keymapBoot")
    if not isinstance(boot, bool):
        try:
            unit = subprocess.run(
                ["systemctl", "is-enabled", "thedorey-ir-keymap.service"],
                capture_output=True, text=True, timeout=10,
            ).stdout.strip()
            boot = unit.startswith("enabled") if unit else None
        except Exception:  # noqa: BLE001  # no systemctl: unmeasurable, not absent
            boot = None
    if boot is True:
        ok("IR keymap: re-applied at boot (thedorey-ir-keymap.service)")
    elif isinstance(ir, dict) and boot is False:
        warn("IR keymap: not re-applied at boot — "
             "sudo scripts/ir-remote-keymap.sh --apply --install")
    elif isinstance(ir, dict) and boot is None:
        warn("IR keymap: cannot tell whether the remap survives a boot (the "
             "shell answered no keymapBoot and systemctl gave nothing)")

# --- stored stations (the scan's own output) -------------------------------
sec("radio stations")
status, stations, raw = call("radio_ota_stations_list", timeout=60)
if isinstance(stations, list):
    if stations:
        hd = [s for s in stations if isinstance(s, dict) and s.get("hd")]
        ok(f"{len(stations)} stored station(s), {len(hd)} HD-capable")
    else:
        warn("no stations stored yet — run a scan from the radio page")
else:
    warn(f"radio_ota_stations_list failed (HTTP {status}): {raw[:120]}")

# --- optional live tune (--live RF/PROGRAM) --------------------------------
if LIVE:
    sec(f"live tune {LIVE}")
    if "/" not in LIVE:
        bad(f"--live expects RF/PROGRAM, got {LIVE!r}")
    else:
        rf, _, program = LIVE.partition("/")
        status, health, raw = call("media_health", timeout=30)
        running = []
        if isinstance(health, dict):
            running = [s for s in (health.get("sessions") or []) if isinstance(s, dict)]
            ok(f"{health.get('tuners')} tuner(s), {len(running)} session(s) before the check")
        if running:
            warn("a session is already running — skipping the live check rather than stomping it")
        else:
            session = None
            try:
                status, sid, raw = call(
                    "tuner_live_start",
                    {
                        "atscUrl": f"atsc://rf={rf};program={program}",
                        "channelName": f"smoke rf{rf}.{program}",
                    },
                    timeout=180,
                )
                if status == 200 and isinstance(sid, str) and sid:
                    session = sid
                    ok(f"tuned (session {sid})")
                else:
                    bad(f"tuner_live_start failed (HTTP {status}): {str(raw)[:160]}")

                playlist = None
                if session:
                    deadline = time.time() + 60
                    while not playlist and time.time() < deadline:
                        _, playlist, _ = call("tuner_playlist_url", {"id": session}, timeout=30)
                        if not playlist:
                            time.sleep(3)
                    if playlist:
                        ok(f"playlist live after ~{60 - int(deadline - time.time())}s")
                    else:
                        bad("no playlist after 60 s — the tuner produced no segments")

                if playlist:
                    captions = None
                    deadline = time.time() + CAPTION_TIMEOUT
                    while not captions and time.time() < deadline:
                        _, captions, _ = call("tuner_caption_url", {"id": session}, timeout=30)
                        if not captions:
                            time.sleep(5)
                    if captions:
                        ok(f"live captions after ~{CAPTION_TIMEOUT - int(deadline - time.time())}s")
                    else:
                        ccext = "present" if shutil.which("ccextractor") else "MISSING (ffmpeg fallback re-runs every 30 s)"
                        warn(f"no caption track within {CAPTION_TIMEOUT}s — this channel may carry none; ccextractor {ccext}")
            finally:
                if session:
                    status, stopped, raw = call("media_stop", {"id": session}, timeout=90)
                    if stopped is True:
                        ok("session stopped")
                    else:
                        bad(f"media_stop failed (HTTP {status}): {str(raw)[:120]}")
                    _, health, _ = call("media_health", timeout=30)
                    left = health.get("sessions") if isinstance(health, dict) else None
                    if isinstance(left, list) and not left:
                        ok("no sessions tracked after teardown")
                    else:
                        bad(f"sessions still tracked after teardown: {left}")
                    leaked = subprocess.run(
                        ["pgrep", "-af", "tsp|dvbv5-zap|rtl_fm"], capture_output=True, text=True
                    ).stdout.strip()
                    if leaked:
                        warn("tuner processes still alive after teardown:\n        " + leaked.replace("\n", "\n        "))
                    else:
                        ok("no tuner process left behind")

print()
print(f"{fails} failed, {warns} warning(s)")
sys.exit(0 if fails == 0 else min(fails, 120))
PY
status=$?
echo
if [ "$status" -eq 0 ]; then
  echo "PASS — $HOST looks healthy"
else
  echo "FAILED — $status check(s) failed on $HOST"
fi
exit "$status"
