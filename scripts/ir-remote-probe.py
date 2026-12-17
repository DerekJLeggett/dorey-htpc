#!/usr/bin/env python3
"""Watch what an IR remote actually sends, so the app's key handling can be
checked against the real remote instead of the keys we wished it sent.

A TV tuner with a built-in IR receiver exposes the remote as an ordinary evdev
device (the Hauppauge WinTV-dualHD on the bench: `/sys/class/rc/rc0` →
`/dev/input/event15`, "Hauppauge WinTV-dualHD 01595 ATSC/QAM"). The compositor
turns those events into key presses, and the webview sees them as plain
`keydown` events — which is why an unmodified app can be driven by a remote.

What the app understands (frontend/src/app/app.ts, TV remote keys):
    arrows      move the D-pad focus
    Enter/OK    activates the focused control
    Back        Escape / BrowserBack / GoBack (never Backspace inside a field)
    Play/Pause  MediaPlayPause, MediaStop

So the questions a real remote raises are: which KEY_* codes do its buttons
send, and do those codes reach the page as the key names above? This script
answers the first; press the buttons and read the names.

Usage:
    python3 scripts/ir-remote-probe.py --list          # what can be watched
    python3 scripts/ir-remote-probe.py                 # auto: the IR receiver
    python3 scripts/ir-remote-probe.py --device all    # every input device
    python3 scripts/ir-remote-probe.py --scancode      # /dev/lirc0 scancodes
    python3 scripts/ir-remote-probe.py --seconds 30

Needs read access to /dev/input/event*: the `input` group, or root.
`sudo usermod -aG input $USER` then log back in on a box without it.

`--scancode` is the layer BELOW the keymap: it reads /dev/lirc0's own
(protocol, scancode, keycode) records, so you can see what the receiver
decoded even before any remap (`ir-keytable -t` shows the same, but this needs
no package). Note this receiver is SCANCODE-only: raw pulse/space mode is
refused, so a protocol the kernel cannot decode produces NOTHING — silence
while pressing means "wrong protocol, or no IR at all".

IF A BUTTON DOES NOTHING IN THE APP, it is almost always the KEY CODE, not the
app: rc-core remotes send KEY_OK (not KEY_ENTER), KEY_EXIT/KEY_BACK (not
KEY_ESC) and KEY_HOMEPAGE, and whether those reach the page as Enter/Escape/
BrowserBack depends on the compositor's keymap. The supported fix is the
kernel's rc keymap (ir-keytable), not an app change:

    sudo apt install ir-keytable
    sudo ir-keytable -s rc0 -t                 # same feed as this script
    sudo ir-keytable -s rc0 -p nec,rc-5,rc-6   # enable the remote's protocol
    sudo ir-keytable -s rc0 -w /etc/rc_keymaps/<remote>.toml

A keymap entry like `KEY_OK = KEY_ENTER` (or `KEY_EXIT = KEY_ESC`) makes the
button arrive as the key the app already handles.
"""

import argparse
import glob
import os
import struct
import sys
import time

# `struct input_event` is a timeval + type + code + value. The timeval is two
# longs, so the record is 24 bytes on 64-bit and 16 on a 32-bit box.
EVENT_LONG = struct.Struct("llHHi" if struct.calcsize("l") == 8 else "iiHHi")
EV_KEY = 0x01

# The codes a remote (or a keyboard, which is how you can self-test) sends.
# Names match <linux/input-event-codes.h>; anything else prints as KEY_<n>.
KEY_NAMES = {
    1: "KEY_ESC", 2: "KEY_1", 3: "KEY_2", 4: "KEY_3", 5: "KEY_4", 6: "KEY_5",
    7: "KEY_6", 8: "KEY_7", 9: "KEY_8", 10: "KEY_9", 11: "KEY_0",
    14: "KEY_BACKSPACE", 15: "KEY_TAB", 16: "KEY_Q", 17: "KEY_W", 18: "KEY_E",
    19: "KEY_R", 20: "KEY_T", 21: "KEY_Y", 22: "KEY_U", 23: "KEY_I", 24: "KEY_O",
    25: "KEY_P", 28: "KEY_ENTER", 29: "KEY_LEFTCTRL", 30: "KEY_A", 31: "KEY_S",
    32: "KEY_D", 33: "KEY_F", 34: "KEY_G", 35: "KEY_H", 36: "KEY_J", 37: "KEY_K",
    38: "KEY_L", 44: "KEY_Z", 45: "KEY_X", 46: "KEY_C", 47: "KEY_V", 48: "KEY_B",
    49: "KEY_N", 50: "KEY_M", 57: "KEY_SPACE", 58: "KEY_CAPSLOCK",
    63: "KEY_F2", 64: "KEY_F3", 65: "KEY_F4", 66: "KEY_F5", 67: "KEY_F6",
    68: "KEY_F7", 69: "KEY_F8", 70: "KEY_F9", 71: "KEY_F10", 87: "KEY_F11",
    88: "KEY_F12", 96: "KEY_KPENTER", 102: "KEY_HOME", 103: "KEY_UP",
    104: "KEY_PAGEUP", 105: "KEY_LEFT", 106: "KEY_RIGHT", 107: "KEY_END",
    108: "KEY_DOWN", 109: "KEY_PAGEDOWN", 110: "KEY_INSERT", 111: "KEY_DELETE",
    113: "KEY_MUTE", 114: "KEY_VOLUMEDOWN", 115: "KEY_VOLUMEUP", 116: "KEY_POWER",
    119: "KEY_PAUSE", 121: "KEY_KPCOMMA", 122: "KEY_HANGEUL", 123: "KEY_HANJA",
    124: "KEY_YEN", 127: "KEY_COMPOSE", 128: "KEY_STOP", 138: "KEY_HELP",
    139: "KEY_MENU", 140: "KEY_CALC", 142: "KEY_SLEEP", 152: "KEY_COFFEE",
    158: "KEY_BACK", 159: "KEY_FORWARD", 160: "KEY_CLOSECD", 161: "KEY_EJECTCD",
    163: "KEY_NEXTSONG", 164: "KEY_PLAYPAUSE", 165: "KEY_PREVIOUSSONG",
    166: "KEY_STOPCD", 167: "KEY_RECORD", 168: "KEY_REWIND",
    172: "KEY_HOMEPAGE", 173: "KEY_REFRESH", 174: "KEY_EXIT", 176: "KEY_SCROLLUP",
    177: "KEY_SCROLLDOWN", 183: "KEY_F13", 184: "KEY_F14", 185: "KEY_F15",
    186: "KEY_F16", 189: "KEY_F20", 190: "KEY_F21", 191: "KEY_F22",
    192: "KEY_F23", 193: "KEY_F24", 198: "KEY_ZOOMOUT", 207: "KEY_PLAY",
    208: "KEY_FASTFORWARD", 212: "KEY_CAMERA", 217: "KEY_SEARCH",
    223: "KEY_CANCEL", 224: "KEY_BRIGHTNESSDOWN", 225: "KEY_BRIGHTNESSUP",
    226: "KEY_MEDIA", 227: "KEY_SWITCHVIDEOMODE", 240: "KEY_UNKNOWN",
    352: "KEY_OK", 353: "KEY_SELECT", 354: "KEY_GOTO", 356: "KEY_INFO",
    358: "KEY_PROGRAM", 362: "KEY_PLAYER", 364: "KEY_FAVORITES", 365: "KEY_EPG",
    366: "KEY_PVR", 367: "KEY_MHP", 368: "KEY_LANGUAGE", 369: "KEY_TITLE",
    370: "KEY_SUBTITLE", 371: "KEY_ANGLE", 372: "KEY_FULL_SCREEN",
    373: "KEY_MODE", 374: "KEY_KEYBOARD", 375: "KEY_ASPECT_RATIO",
    376: "KEY_PC", 377: "KEY_TV", 378: "KEY_TV2", 379: "KEY_VCR", 380: "KEY_VCR2",
    386: "KEY_BOOKMARKS", 387: "KEY_MACRO", 388: "KEY_TEXT", 392: "KEY_AUDIO",
    393: "KEY_VIDEO", 394: "KEY_DIRECTORY", 395: "KEY_LIST", 396: "KEY_MEMO",
    397: "KEY_CALENDAR", 398: "KEY_RED", 399: "KEY_GREEN", 400: "KEY_YELLOW",
    401: "KEY_BLUE", 402: "KEY_CHANNELUP", 403: "KEY_CHANNELDOWN",
    404: "KEY_FIRST", 405: "KEY_LAST", 407: "KEY_NEXT", 412: "KEY_PREVIOUS",
    413: "KEY_STOP_RECORDING", 418: "KEY_ZOOMIN", 419: "KEY_ZOOMOUT",
    425: "KEY_EDIT", 431: "KEY_SHUFFLE", 434: "KEY_VIDEO_NEXT",
    447: "KEY_MICMUTE", 512: "KEY_NUMERIC_0", 513: "KEY_NUMERIC_1",
    514: "KEY_NUMERIC_2", 515: "KEY_NUMERIC_3", 516: "KEY_NUMERIC_4",
    517: "KEY_NUMERIC_5", 518: "KEY_NUMERIC_6", 519: "KEY_NUMERIC_7",
    520: "KEY_NUMERIC_8", 521: "KEY_NUMERIC_9", 522: "KEY_NUMERIC_STAR",
    523: "KEY_NUMERIC_POUND",
    528: "KEY_KBDILLUMTOGGLE", 529: "KEY_KBDILLUMLED", 530: "KEY_FN",
}
# Gamepad-ish buttons (an Xbox-style controller works on this UI too).
KEY_NAMES.update({
    0x130: "BTN_SOUTH(A)", 0x131: "BTN_EAST(B)", 0x132: "BTN_C",
    0x133: "BTN_NORTH(X)", 0x134: "BTN_Z", 0x135: "BTN_TL", 0x136: "BTN_TR",
    0x137: "BTN_TL2", 0x138: "BTN_TR2", 0x139: "BTN_SELECT", 0x13A: "BTN_START",
    0x13B: "BTN_MODE", 0x13C: "BTN_THUMBL", 0x13D: "BTN_THUMBR",
})

# What the probe considers "a remote" when no device is named. Deliberately
# no short fragments: "rc" matches "Wi**rc**eless Mouse" and "ir" matches
# "**Vir**tual", which is how an auto-run once watched a Logitech mouse and a
# virtual device while ignoring the actual IR receiver (`is_rc` decides first).
REMOTE_HINTS = ("remote", "hauppauge", "win tv", "wintv", "avermedia",
                "pinnacle", "elgato", "media center", "mce")


def key_name(code: int) -> str:
    return KEY_NAMES.get(code, f"KEY_{code}")


def device_name(path: str) -> str:
    base = os.path.basename(path)
    try:
        with open(f"/sys/class/input/{base}/device/name", encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return "?"


def is_rc(path: str) -> bool:
    """Is this event node an rc-core (IR) receiver's input device?

    The link is not where it looks: `/sys/class/input/event15/device` resolves
    THROUGH the rc device to
    `/sys/devices/.../usb1/1-6/1-6:1.0/rc/rc0/input26`, so there is no `rc`
    entry inside that directory to glob for (looking for one reported the
    Hauppauge receiver as a plain keyboard). Compare real paths against
    `/sys/class/rc/rc*/input*` instead, with the resolved-path check as the
    fallback for a kernel that names it differently.
    """
    base = os.path.basename(path)
    dev = os.path.realpath(f"/sys/class/input/{base}/device")
    if "/rc/rc" in dev:
        return True
    return dev in {os.path.realpath(link) for link in glob.glob("/sys/class/rc/rc*/input*")}


def devices() -> list[tuple[str, str, bool]]:
    """(path, name, is_rc) for every readable evdev node."""
    found = []
    for path in sorted(glob.glob("/dev/input/event*"), key=lambda p: int(p.rsplit("event", 1)[1])):
        if not os.access(path, os.R_OK):
            continue
        found.append((path, device_name(path), is_rc(path)))
    return found


def pick(wanted: str, all_devices: list[tuple[str, str, bool]]) -> list[tuple[str, str, bool]]:
    if wanted == "all":
        return all_devices
    if wanted:
        needle = wanted.lower()
        return [d for d in all_devices if needle in d[1].lower() or d[0].endswith(wanted)]
    # Auto: an rc-backed device (the IR receiver), else any name that sounds
    # remote-ish, else everything (a keyboard self-test still works).
    rc = [d for d in all_devices if d[2]]
    if rc:
        return rc
    hinted = [d for d in all_devices if any(h in d[1].lower() for h in REMOTE_HINTS)]
    return hinted or all_devices


# /dev/lirc0 in SCANCODE mode: the kernel's own decoded (protocol, scancode,
# keycode) records. `ir-keytable -t` shows the same thing, but this needs no
# package and no root on a box where the user is in `video`.
LIRC_SET_REC_MODE = 0x40046912  # _IOW('i', 18, __u32)
LIRC_MODE_SCANCODE = 0x00000008
# struct lirc_scancode { u64 timestamp; u16 flags; u16 rc_proto; u32 keycode;
#                        u64 scancode; }
LIRC_SCANCODE = struct.Struct("<QHHIQ")
RC_PROTO_NAMES = {0: "unknown", 1: "other", 2: "rc-5", 4: "rc-5-sz", 5: "jvc",
                  6: "sony", 17: "nec", 18: "nec-32", 22: "rc-6"}


def scancode_watch(seconds: float) -> int:
    """Read /dev/lirc0 in SCANCODE mode: the hardware layer under the keymap.

    NOTE: this receiver (em28xx) refuses LIRC_MODE_MODE2 (the pulse/space `mode2`
    stream) — only SCANCODE is accepted, so there is no way to see raw infrared;
    a protocol the kernel cannot decode produces NOTHING here. A silent scan
    therefore means "no IR was received (or none decoded)", which is why the
    protocol has to be right (see scripts/ir-remote-keymap.sh).
    """
    import fcntl

    try:
        fd = os.open("/dev/lirc0", os.O_RDONLY | os.O_NONBLOCK)
    except OSError as err:
        print(f"cannot open /dev/lirc0: {err}", file=sys.stderr)
        print("join the video group (or run with sudo) to read it", file=sys.stderr)
        return 2
    try:
        # _IOW wants a POINTER to the __u32 (a bare int is EFAULT: "Bad address").
        fcntl.ioctl(fd, LIRC_SET_REC_MODE, struct.pack("@I", LIRC_MODE_SCANCODE))
    except OSError as err:
        print(f"cannot put /dev/lirc0 into scancode mode: {err}", file=sys.stderr)
        os.close(fd)
        return 2

    print(f"scancodes on /dev/lirc0 for {seconds:.0f}s — press buttons on the remote…\n")
    seen = 0
    deadline = time.monotonic() + seconds
    try:
        while time.monotonic() < deadline:
            try:
                data = os.read(fd, LIRC_SCANCODE.size * 64)
            except BlockingIOError:
                time.sleep(0.02)
                continue
            except OSError as err:
                print(f"read failed: {err}", file=sys.stderr)
                break
            for offset in range(0, len(data) - LIRC_SCANCODE.size + 1, LIRC_SCANCODE.size):
                _ts, _flags, proto, keycode, scancode = LIRC_SCANCODE.unpack_from(data, offset)
                # Every event is reported; repeats are the same scancode again.
                seen += 1
                print(f"  proto {RC_PROTO_NAMES.get(proto, proto):8} "
                      f"scancode 0x{scancode:04x}  keycode {key_name(keycode)}", flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        os.close(fd)

    print("\n--- summary")
    if not seen:
        print("no scancode arrived: either nothing was pressed, or the receiver's")
        print("enabled protocol is not the one the remote speaks — try")
        print("  echo nec | sudo tee /sys/class/rc/rc0/protocols")
        return 1
    print(f"  {seen} event(s) — map them with scripts/ir-remote-keymap.sh")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--list", action="store_true", help="list readable input devices and exit")
    parser.add_argument("--device", default="", help="device name fragment, path suffix, or 'all'")
    parser.add_argument("--seconds", type=float, default=60.0, help="how long to watch (default 60)")
    parser.add_argument("--all", action="store_true", help="also print key releases and repeats")
    parser.add_argument("--scancode", action="store_true",
                        help="read /dev/lirc0 scancodes (no ir-keytable needed)")
    args = parser.parse_args()

    if args.scancode:
        return scancode_watch(args.seconds)

    all_devices = devices()
    if not all_devices:
        print("no readable /dev/input/event* devices.", file=sys.stderr)
        print("add yourself to the input group: sudo usermod -aG input $USER", file=sys.stderr)
        return 2

    if args.list:
        print(f"{'device':22} {'rc':3} name")
        for path, name, rc in all_devices:
            print(f"{path:22} {'yes' if rc else ' - ':3} {name}")
        return 0

    watched = pick(args.device, all_devices)
    if not watched:
        print(f"no input device matched {args.device!r}", file=sys.stderr)
        return 2
    for path, name, rc in watched:
        print(f"watching {path} — {name}{' (rc / IR receiver)' if rc else ''}")
    print(f"\npress buttons on the remote; watching {args.seconds:.0f}s…\n")

    handles = []
    for path, name, _rc in watched:
        try:
            handles.append((name, os.open(path, os.O_RDONLY | os.O_NONBLOCK)))
        except OSError as err:
            print(f"cannot open {path}: {err}", file=sys.stderr)

    seen: dict[str, int] = {}
    deadline = time.monotonic() + args.seconds
    try:
        while time.monotonic() < deadline:
            for name, fd in handles:
                try:
                    data = os.read(fd, EVENT_LONG.size * 64)
                except BlockingIOError:
                    continue
                except OSError:
                    continue
                for offset in range(0, len(data) - EVENT_LONG.size + 1, EVENT_LONG.size):
                    _sec, _usec, kind, code, value = EVENT_LONG.unpack_from(data, offset)
                    if kind != EV_KEY:
                        continue
                    if value == 0 and not args.all:
                        continue  # release
                    if value == 2 and not args.all:
                        continue  # auto-repeat
                    label = key_name(code)
                    seen[label] = seen.get(label, 0) + 1
                    print(f"  {name[:28]:28} {label:16} code={code:4} value={value}", flush=True)
            time.sleep(0.02)
    except KeyboardInterrupt:
        pass
    finally:
        for _name, fd in handles:
            os.close(fd)

    print("\n--- summary")
    if not seen:
        print("nothing arrived. Is the remote's protocol enabled on the receiver?")
        print("   cat /sys/class/rc/rc0/protocols   (then: sudo ir-keytable -s rc0 -p nec,rc-5,rc-6)")
        return 1
    for label, count in sorted(seen.items(), key=lambda kv: -kv[1]):
        print(f"  {label:16} × {count}")
    print("\nWhat the app handles: arrows move focus, Enter/KEY_OK activates,")
    print("Escape/KEY_BACK/KEY_EXIT goes back, KEY_PLAYPAUSE/KEY_STOP plays and stops.")
    print("A button that does nothing here is a keymap question — see the header.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
