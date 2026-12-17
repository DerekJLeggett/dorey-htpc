#!/usr/bin/env python3
"""Blank the kiosk screen on the remote's POWER button — never stop recording.

A TV remote's power button arrives as KEY_POWER, and systemd-logind's default
`HandlePowerKey=poweroff` turns the whole box off with it: recordings stop, the
guide stops refreshing, and a scheduled airing that was about to start is lost.
The kiosk's power button therefore has to mean "screen off", not "machine off".

This is the "screen off" half. `setup-kiosk.sh` installs the logind drop-in that
makes the key a no-op for the POWER-SUPPLY side (`HandlePowerKey=ignore`, plus
the suspend/hibernate keys, so nothing this box cannot survive can be pressed
by accident); this watcher reads the input devices directly and turns the
OUTPUT off through the compositor, which leaves the app, the tuner and every
recording running. Any other key press brings the picture back.

Why read /dev/input instead of the app: a blanked screen is the one state where
the app cannot be trusted to answer (it is not being drawn), and logind acts on
KEY_POWER before any client sees it. The raw evdev read is also independent of
which device the key came from — the IR receiver (rc-core), the USB keyboard and
any future remote all land here.

Usage (setup-kiosk.sh installs this as a system unit):
    sudo ./scripts/thedorey-kiosk-blank.py           # run it (needs the session env)
    THEDOREY_KIOSK_BLANK_KEYS=116 sudo ...           # override the key codes
"""
import glob
import os
import select
import struct
import subprocess
import sys
import time

# KEY_POWER, KEY_SLEEP, KEY_WAKEUP. A remote sends whichever its map has; the
# Hauppauge WinTV-dualHD sends KEY_POWER, and ir-remote-keymap.sh does not
# remap it.
DEFAULT_KEYS = "116,142,143"

EV_KEY = 0x01
# struct input_event on a 64-bit kernel: two `long`s (16 bytes), then
# type/code/value. No padding between the longs and the shorts on aarch64.
EVENT_SIZE = struct.calcsize("llHHi")

STATE_FILE = os.environ.get("THEDOREY_KIOSK_BLANK_STATE", "/run/thedorey-kiosk-blank")


def log(message):
    sys.stderr.write(f"[blank] {message}\n")
    sys.stderr.flush()


_cached_output = None


def output_name():
    """The output to talk to: the one driving a current mode, else the first.

    The fallback matters: once the output is DISABLED a blanked screen reports
    no current mode at all, so a lookup that insisted on "current" found
    nothing and the second power press could not wake the picture (bench
    2026-10-30 — blanking worked, waking silently did nothing). The name is also
    cached for the same reason.
    """
    global _cached_output
    try:
        listing = subprocess.run(
            ["wlr-randr"], capture_output=True, text=True, timeout=10
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return _cached_output
    first = None
    name = None
    for line in listing.splitlines():
        if line and not line[0].isspace():
            name = line.split()[0]
            if first is None:
                first = name
        elif "current" in line and name:
            _cached_output = name
            return name
    if first:
        _cached_output = first
    return _cached_output


def kiosk_mode():
    return os.environ.get("THEDOREY_KIOSK_MODE", "1920x1080")


def set_blank(on):
    """Turn the output off (screen off) or bring it back at the kiosk mode.

    Off/on rather than a black overlay: the panel really powers down (no burn-in
    on a TV left on the same page for hours), and nothing in the app has to know
    it happened. Waking re-sets the mode before enabling the output — the order
    the session wrapper uses, because a sink must not be given a mode while it
    is already latched to another one.
    """
    output = output_name()
    if not output:
        log("no compositor output found — not blanking")
        return False
    args = ["wlr-randr", "--output", output]
    if on:
        steps = [[*args, "--off"]]
    else:
        steps = [[*args, "--mode", kiosk_mode()], [*args, "--on"]]
    for step in steps:
        try:
            subprocess.run(step, capture_output=True, timeout=10, check=False)
        except (OSError, subprocess.SubprocessError) as exc:
            log(f"{' '.join(step)} failed: {exc}")
            return False
        time.sleep(0.3)
    try:
        with open(STATE_FILE, "w", encoding="utf-8") as handle:
            handle.write("blanked\n" if on else "awake\n")
    except OSError:
        pass  # /run is not writable — the unit still works, it just forgets
    log(f"screen {'off' if on else 'on'} ({output} @ {kiosk_mode()})")
    return True


def open_devices():
    devices = {}
    for path in sorted(glob.glob("/dev/input/event*")):
        try:
            devices[os.open(path, os.O_RDONLY | os.O_NONBLOCK)] = path
        except OSError:
            continue
    return devices


def main():
    keys = {
        int(code)
        for code in os.environ.get("THEDOREY_KIOSK_BLANK_KEYS", DEFAULT_KEYS).split(",")
        if code.strip().isdigit()
    }
    devices = open_devices()
    if not devices:
        log("no readable /dev/input/event* — run as a user in the `input` group")
        return 1
    log(f"watching {len(devices)} input device(s) for key(s) {sorted(keys)}")
    blanked = False
    while True:
        try:
            # A SHORT timeout, because the tick is also the device re-scan: a
            # receiver that appears after this process started (a USB replug, or
            # the box's own remote being enumerated late) has to be picked up in
            # seconds, not in half a minute — pressing power in that window did
            # nothing at all (bench 2026-10-30).
            ready, _, _ = select.select(list(devices), [], [], 2)
        except InterruptedError:
            continue
        if not ready:
            # Drop fds whose device went away, then add any new ones.
            for fd, _path in list(devices.items()):
                try:
                    os.fstat(fd)
                except OSError:
                    devices.pop(fd, None)
            for fd, path in open_devices().items():
                devices.setdefault(fd, path)
            continue
        for fd in ready:
            try:
                data = os.read(fd, EVENT_SIZE * 64)
            except OSError:
                data = b""
            if not data:
                # A destroyed or unplugged device reports ready forever and
                # reads EOF. Keeping that fd made select spin on it and the
                # re-scan below never ran, so a remote that arrived later was
                # invisible (bench 2026-10-30: the second press of a test device
                # logged nothing at all). Drop it and pick the replacement up on
                # the next tick.
                devices.pop(fd, None)
                try:
                    os.close(fd)
                except OSError:
                    pass
                continue
            for offset in range(0, len(data) - EVENT_SIZE + 1, EVENT_SIZE):
                _sec, _usec, kind, code, value = struct.unpack(
                    "llHHi", data[offset:offset + EVENT_SIZE]
                )
                if kind != EV_KEY:
                    continue
                # value 0 = key up, 1 = press, 2 = autorepeat. Only presses act,
                # and a repeat must not toggle the screen on and off.
                if value != 1:
                    continue
                if code in keys:
                    # Toggle: power again wakes the screen.
                    if blanked:
                        blanked = not set_blank(False)
                    else:
                        blanked = set_blank(True)
                elif blanked:
                    # Any other press is someone asking for the picture back.
                    blanked = not set_blank(False)


if __name__ == "__main__":
    sys.exit(main())
