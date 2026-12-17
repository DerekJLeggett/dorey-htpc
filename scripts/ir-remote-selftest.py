#!/usr/bin/env python3
"""Self-test the TV tuner's IR remote path, without a remote in your hand.

Two layers, because "the remote does nothing" has two very different causes:

  kernel   the receiver must have the protocol the remote speaks enabled, and
           every button the app needs must be decoded to the key it acts on.
           `--check` (the default) reads /sys/class/rc and the driver keymap
           and says exactly which buttons would arrive as what — and, when it
           can read dmesg, whether the driver disabled the receiver outright.
  delivery evdev -> compositor -> webview. `--inject` creates a virtual
           keyboard (/dev/uinput, needs root) and taps the SAME keys the remap
           produces, so you can see the app react. If injection works but the
           real remote does not, the remote is the problem (batteries, aim,
           protocol) — not the keymap or the app.

Usage:
    python3 scripts/ir-remote-selftest.py                 # keymap/protocol check
    python3 scripts/ir-remote-selftest.py --list          # every receiver on the box
    python3 scripts/ir-remote-selftest.py --inject        # also press the keys
    sudo python3 scripts/ir-remote-selftest.py --inject
    python3 scripts/ir-remote-selftest.py --device rc1    # a USB dongle, say

--list is the one to run after plugging in a USB IR receiver: it reports each
receiver separately, so a card whose driver refuses its own IR (media-box's
WinTV-dualHD, "Remote control support is not available for this card") can sit
beside a working dongle without either one hiding the other.

Exit status: 0 when every binding the app needs is present (and, with
--inject, every synthetic press was delivered), 1 otherwise, 2 on a setup
problem (no receiver, no ir-keytable). With --list, 0 when ANY receiver on the
box is usable.

The device is the one the app talks to only through the compositor, so nothing
here can drive the app from outside — `--inject` is the closest an unattended
run gets: it proves the keys land on the seat. What the app DOES with them is
pinned by the unit tests (frontend/src/app/app.tv-navigation.spec.ts).
"""

import argparse
import fcntl
import os
import re
import shutil
import struct
import sys
import time

SYS_RC = "/sys/class/rc"

# What the app needs, and what it does with it. The scancode is unknown on
# purpose: a remote is identified by the KEY it decodes to, not by its code.
BINDINGS = [
    ("KEY_UP", "D-pad up (the remote's CH+ after the remap)"),
    ("KEY_DOWN", "D-pad down (CH-)"),
    ("KEY_LEFT", "Left / seek back (REW)"),
    ("KEY_RIGHT", "Right / seek forward (FF)"),
    ("KEY_ENTER", "OK"),
    ("KEY_ESC", "Back"),
    ("KEY_PLAYPAUSE", "Play/Pause"),
    ("KEY_F2", "CC: captions on/off"),
    ("KEY_F3", "List: open the guide"),
]

# The evdev codes those keys have, for the synthetic presses.
EVDEV_CODES = {
    "KEY_UP": 103, "KEY_DOWN": 108, "KEY_LEFT": 105, "KEY_RIGHT": 106,
    "KEY_ENTER": 28, "KEY_ESC": 1, "KEY_PLAYPAUSE": 164, "KEY_F2": 60,
    "KEY_F3": 61,
}

EV_KEY = 0x01
EV_SYN = 0x00
SYN_REPORT = 0x00

# uinput ioctls (include/uapi/linux/uinput.h)
UI_SET_EVBIT = 0x40045564  # _IOW('U', 100, int)
UI_SET_KEYBIT = 0x40045565  # _IOW('U', 101, int)
UI_DEV_SETUP = 0x405c5503  # _IOW('U', 3, struct uinput_setup)
UI_DEV_CREATE = 0x5501  # _IO('U', 1)
UI_DEV_DESTROY = 0x5502  # _IO('U', 2)
# struct uinput_setup { struct input_id id; char name[80]; __u32 ff_effects_max; }
# The legacy "write the name bytes, then UI_DEV_CREATE" path is gone: that
# write answers EINVAL on a current kernel, and create then fails too.
UINPUT_SETUP = struct.Struct("@4H80sI")

INPUT_EVENT = struct.Struct("llHHi" if struct.calcsize("l") == 8 else "iiHHi")


def read(path, default=""):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return default


BOOT_UNIT = "thedorey-ir-keymap.service"
BOOT_UNIT_FILE = "/etc/systemd/system/" + BOOT_UNIT
HELPER = "/usr/local/sbin/thedorey-ir-keymap"


def boot_state(unit_file=BOOT_UNIT_FILE):
    """Does the remap survive a reboot? True / False / None (cannot be asked).

    A remap lives in the DRIVER, so a reboot or a replug restores the stock
    table; the oneshot unit `ir-remote-keymap.sh --install` writes is the only
    thing that makes a bound keymap durable. A file that is present but not
    enabled (or `static`, which has no [Install]) re-applies nothing, so the
    unit's own reported state is what is read — never the file's existence.
    """
    import subprocess

    if not os.path.exists(unit_file):
        return False
    try:
        out = subprocess.run(
            ["systemctl", "is-enabled", BOOT_UNIT],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() in ("enabled", "enabled-runtime")


def boot_exec_start(unit_file=BOOT_UNIT_FILE):
    """The unit's own command line, or "" when it has none.

    `--install` bakes the device and any protocol pin into this line, so a unit
    written against an older checkout keeps re-applying THAT choice at every
    boot — naming it is how a stale install becomes visible without opening the
    file by hand.
    """
    for line in read(unit_file).splitlines():
        if line.startswith("ExecStart="):
            return line.split("=", 1)[1].strip()
    return ""


def _digest(path):
    import hashlib

    sha = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            sha.update(chunk)
    return sha.digest()


def helper_is_stale(helper=HELPER, here=None):
    """Is the INSTALLED helper a different copy of this script? True/False/None.

    `--install` copies this file to /usr/local/sbin, so the two differing means
    the checkout moved on while the unit is still running the OLD behaviour
    every boot — the one staleness no keymap reading can show. None = there is
    no helper to compare.
    """
    if not os.path.exists(helper):
        return None
    source = here or os.path.abspath(__file__)
    try:
        return _digest(source) != _digest(helper)
    except OSError:
        return None


def print_boot_unit():
    """The unit, its command line, and whether the helper it runs is stale.

    A keymap that dies at the next reboot is a different problem from one that
    never worked, and one flag fixes it; a STALE helper is the third state —
    the unit re-applies the old behaviour faithfully at every boot.
    """
    boot = boot_state()
    if boot is None:
        print(f"boot unit: {BOOT_UNIT} — systemd could not be asked")
    elif boot:
        print(f"boot unit: {BOOT_UNIT} is enabled — the remap is re-applied at boot")
    else:
        print("boot unit: not installed — this remap lasts until a reboot")
        print("  Fix with: sudo scripts/ir-remote-keymap.sh --apply --install")
    if os.path.exists(BOOT_UNIT_FILE):
        start = boot_exec_start()
        if start:
            print(f"  ExecStart: {start}")
        stale = helper_is_stale()
        if stale is True:
            print(f"  helper: {HELPER} differs from this checkout — re-run --install")
        elif stale is None:
            print(f"  helper: {HELPER} is missing — the unit can only fail at boot")


def receiver_state(device):
    root = os.path.join(SYS_RC, device)
    if not os.path.isdir(root):
        return None
    # "[rc-5] nec rc-6" — brackets mark the one actually enabled.
    raw = read(os.path.join(root, "protocols"))
    enabled = [p for p in raw.replace("[", " [").split() if p.startswith("[")]
    # The human name hangs off the rc device's INPUT node (`rc0/input26/name`),
    # and the driver is a symlink two levels up — neither is plain `rc0/name`.
    input_dir = next(
        (n for n in os.listdir(root) if re.fullmatch(r"input\d+", n)), None
    )
    return {
        "name": read(os.path.join(root, input_dir, "name"), "?") if input_dir else "?",
        "driver": os.path.basename(
            os.path.realpath(os.path.join(root, "device", "driver"))
        ),
        "protocols": raw,
        "enabled": [p.strip("[]") for p in enabled],
        "input": input_dir,
    }


def keymap(device):
    """scancode -> KEY_* from the driver, via ir-keytable (it needs no root).

    None means the table could not be READ at all, which is not the same answer
    as a table holding the wrong keys: no `ir-keytable`, or a user outside the
    `input` group (the tool exits non-zero and prints nothing). Reading both as
    "every binding MISSING" sent a reader to the remap for a group problem —
    the same conflation About's card separates with `keymapTool`.
    """
    import subprocess

    if shutil.which("ir-keytable") is None:
        print("ir-keytable is not installed: sudo apt install ir-keytable", file=sys.stderr)
        return None
    try:
        run = subprocess.run(
            ["ir-keytable", "-s", device, "-r"],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError) as err:
        print(f"cannot read the keymap: {err}", file=sys.stderr)
        return None
    if run.returncode != 0:
        print(
            f"ir-keytable could not read {device} (exit {run.returncode}) — is "
            "this user in the `input` group? "
            "sudo scripts/setup-tuner-firmware.sh --install",
            file=sys.stderr,
        )
        return None
    table = {}
    for line in run.stdout.splitlines():
        m = re.match(r"^scancode (0x[0-9a-fA-F]+) = (KEY_[A-Z0-9_]+)", line)
        if m:
            table[m.group(1)] = m.group(2)
    return table


def summary(device):
    """Everything that decides whether this receiver can drive the app."""
    state = receiver_state(device)
    if state is None:
        return None
    table = keymap(device)
    by_key = {}
    for scan, key in (table or {}).items():
        by_key.setdefault(key, []).append(scan)
    missing = [(key, label) for key, label in BINDINGS if not by_key.get(key)]
    return {
        "device": device,
        "state": state,
        "by_key": by_key,
        "missing": missing,
        "keymap_read": table is not None,
        "verdict": driver_verdict(state["driver"]),
    }


def usable(entry):
    """A receiver drives the app only if it decodes every key AND its driver
    actually services it — a bound keymap on a refused card is still silence."""
    return entry is not None and not entry["missing"] and entry["verdict"] is None


def print_entry(entry):
    state = entry["state"]
    print(f"receiver: {state['name']}  driver: {state['driver'] or '?'}")
    print(f"protocols: {state['protocols']}   enabled: {', '.join(state['enabled']) or 'none'}")

    for key, label in BINDINGS:
        scans = entry["by_key"].get(key, [])
        if scans:
            print(f"  ✓ {key:14} {label}   [{', '.join(sorted(scans)[:3])}]")
        else:
            print(f"  ✗ {key:14} {label}   MISSING")


def check(device):
    entry = summary(device)
    if entry is None:
        print(f"no receiver at {SYS_RC}/{device} — is the tuner plugged in?", file=sys.stderr)
        return 2
    if not entry["keymap_read"]:
        print(
            f"{device}: the keymap could not be read — is ir-keytable installed "
            "and this user in the `input` group?\n"
            "  sudo scripts/setup-tuner-firmware.sh --install",
            file=sys.stderr,
        )
        # Whether the remap survives a reboot is a fact about the BOX, not about
        # what this user could read — and a reader who cannot see the table is
        # exactly the one who needs to know it dies at the next boot.
        print_boot_unit()
        return 2
    if not entry["by_key"]:
        # A readable table with NOTHING in it is the cleared-driver case (there
        # is no "restore defaults"): the remap cannot write a table either, so
        # name the stock keymap first. Bench trap, 2026-10-29.
        print(
            f"{device} has no scancode table — the driver's table was cleared.\n"
            "  Write the stock keymap back first, e.g.\n"
            "  sudo ir-keytable -s rc0 -w /lib/udev/rc_keymaps/hauppauge.toml",
            file=sys.stderr,
        )
        print_boot_unit()
        return 2

    print_entry(entry)
    print_boot_unit()

    # A bound keymap proves nothing about the RECEIVER: the em28xx driver for
    # the WinTV-dualHD registers rc0 (with rc-hauppauge) and then says the card
    # has no remote support, so no IR data ever reaches rc-core — every button
    # is silent at every layer, forever, and no keymap can change that. The
    # driver's own verdict is the only place that shows up.
    verdict = entry["verdict"]
    if verdict is None and entry["missing"]:
        print()
        print("Fix with: sudo ./scripts/ir-remote-keymap.sh --apply --protocols=nec --install")
        print("(a button whose protocol is not enabled never becomes a key at all —")
        print(" this receiver decodes ONE protocol at a time)")
        return 1

    if verdict:
        print()
        print(f"⚠ the driver says: {verdict}")
        print("  The keymap is bound, but this receiver delivers no events.")
        print("  Nothing about a remote on this card can work until the kernel")
        print("  supports the receiver; a USB IR receiver (MCE/RC-6) is the fix.")
        print("  Plug one in and run `scripts/ir-remote-selftest.py --list`.")
        return 1

    print("\nkernel layer: every key the app needs is decoded.")
    return 0


def list_receivers():
    """Every rc device on the box, one line each.

    Which matters because a box can hold two: media-box's tuner ships an IR
    receiver its driver refuses, and a USB dongle would appear beside it as a
    separate rc device. Naming them together is the whole check after plugging
    one in.
    """
    root = SYS_RC
    if not os.path.isdir(root):
        print(f"no IR receivers at all ({root} is missing)", file=sys.stderr)
        return 2
    devices = sorted(
        (name for name in os.listdir(root) if re.fullmatch(r"rc\d+", name)),
        key=lambda n: int(n[2:]),
    )
    if not devices:
        print("no IR receivers on this box (nothing under /sys/class/rc)", file=sys.stderr)
        return 2

    entries = [summary(device) for device in devices]
    any_usable = False
    any_readable = False
    for entry in entries:
        if entry is None:
            continue
        state = entry["state"]
        enabled = ", ".join(state["enabled"]) or "no protocol enabled"
        if entry["verdict"]:
            verdict = "refused by its driver — delivers no events"
        elif not entry["keymap_read"]:
            verdict = "keymap unreadable (no ir-keytable, or this user is not in input)"
        elif entry["missing"]:
            verdict = f"{len(entry['missing'])} key(s) missing from the keymap"
        else:
            verdict = "usable"
            any_usable = True
        if entry["keymap_read"]:
            any_readable = True
        print(f"{entry['device']}  {state['name']}")
        print(f"      driver {state['driver'] or '?'}  ·  {enabled}  ·  {verdict}")
        if entry["verdict"]:
            print(f"      the driver says: {entry['verdict']}")

    print_boot_unit()
    print()
    if any_usable:
        print("At least one receiver is usable. Press a button and run")
        print("  scripts/ir-remote-probe.py --scancode")
        print("to see what it decoded (or `sudo ir-keytable -s <dev> -t`).")
        return 0
    if not any_readable:
        # Nothing could be READ, so this is the setup layer, not the remote: the
        # tool is missing or the user is outside `input`. Sending somebody after
        # a USB receiver for a group problem is the same mistake `keymapTool`
        # exists to prevent on About's card.
        print("No receiver's keymap could be read here — that is a setup problem,")
        print("not a dead remote: install ir-keytable and add this user to `input`.")
        print("  sudo scripts/setup-tuner-firmware.sh --install")
        return 2
    print("No receiver here can drive the app. A refused card cannot be fixed from")
    print("the keymap: plug in a USB IR receiver (MCE/RC-6) and run this again.")
    return 1


def driver_verdict(driver=""):
    """The kernel's own answer when it disables a CARD's IR, or None.

    Attributed to the device's driver on purpose: a box can hold two receivers
    (a refused tuner plus a USB dongle), and reporting the tuner's refusal
    against a working dongle would send someone chasing a bug that is not
    there. A driver we cannot attribute is left unblamed.

    Needs to read the ring buffer (root, or a relaxed dmesg_restrict); an
    unreadable dmesg just skips the check rather than guessing.
    """
    import subprocess

    try:
        out = subprocess.run(["dmesg"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    marker = "Remote control support is not available"
    for line in out.stdout.splitlines():
        if marker not in line:
            continue
        prefix = line.split(marker, 1)[0]
        if not driver or driver in prefix:
            return line.split("]", 1)[-1].strip()
    return None


class VirtualKeyboard:
    """A throwaway uinput keyboard: the same keys a remapped remote sends."""

    def __init__(self, name="thedorey-remote-selftest"):
        self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
        for code in set(EVDEV_CODES.values()):
            fcntl.ioctl(self.fd, UI_SET_KEYBIT, code)
        setup = UINPUT_SETUP.pack(0x03, 0x1209, 0x0001, 1, name.encode()[:79], 0)
        fcntl.ioctl(self.fd, UI_DEV_SETUP, setup)
        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        time.sleep(0.4)  # let the compositor pick it up

    def tap(self, code, hold=0.05):
        now = time.time()
        for kind, value in ((EV_KEY, 1), (EV_KEY, 0)):
            sec = int(now)
            usec = int((now - sec) * 1_000_000)
            os.write(self.fd, INPUT_EVENT.pack(sec, usec, kind, code, value))
            os.write(self.fd, INPUT_EVENT.pack(sec, usec, EV_SYN, SYN_REPORT, 0))
            time.sleep(hold)

    def close(self):
        try:
            fcntl.ioctl(self.fd, UI_DEV_DESTROY)
        finally:
            os.close(self.fd)


def inject(delay):
    if not os.path.exists("/dev/uinput"):
        print("/dev/uinput is missing: load the uinput module (sudo modprobe uinput)")
        return 2
    try:
        keyboard = VirtualKeyboard()
    except OSError as err:
        print(f"cannot create a virtual keyboard: {err}", file=sys.stderr)
        print("run it with sudo (… --inject)", file=sys.stderr)
        return 2

    print("\ntapping the remapped keys on a virtual keyboard.")
    print("watch the app: each line says what it should do.\n")
    try:
        for key, label in BINDINGS:
            print(f"  {key:14} … {label}", flush=True)
            keyboard.tap(EVDEV_CODES[key])
            time.sleep(delay)
    finally:
        keyboard.close()

    print("\ndelivery layer: every key was sent to the seat.")
    print("Nothing reacted? The app is not focused, or the key is not the one this"
          " build listens for — the unit tests pin which keys it listens for.")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--device", default="rc0", help="rc device (default rc0)")
    parser.add_argument("--list", action="store_true",
                        help="report every receiver on the box (do this after "
                             "plugging in a USB IR receiver)")
    parser.add_argument("--inject", action="store_true",
                        help="also tap the keys on a virtual keyboard (/dev/uinput)")
    parser.add_argument("--delay", type=float, default=0.8,
                        help="seconds between synthetic presses (default 0.8)")
    args = parser.parse_args()

    if args.list:
        return list_receivers()

    status = check(args.device)
    if args.inject and status == 0:
        status = inject(args.delay)
    return status


if __name__ == "__main__":
    sys.exit(main())
