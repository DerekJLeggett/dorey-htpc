#!/usr/bin/env python3
"""Unit tests for ir-remote-selftest.py — no receiver, no root, no hardware.

The script is the box-side answer to "my remote does nothing", and every branch
it decides is a different fix: an unreadable keymap is a group problem, an empty
table is the cleared-driver trap, a missing binding is a remap, a refused driver
is a different receiver. The fixtures below hold those apart, plus the boot unit,
its ExecStart and the installed helper's staleness, so a wording change cannot
silently send somebody to the wrong command.

Run: python3 scripts/test_ir_remote_selftest.py   (or via .githooks/pre-push)
"""

import contextlib
import importlib.util
import io
import os
import tempfile
import unittest
import unittest.mock

try:
    import fcntl  # noqa: F401  (POSIX-only; the script it loads needs it too)
except ImportError:  # pragma: no cover - the script cannot run on Windows either
    # SkipTest only reads as a SKIP under a unittest loader. Run as a plain
    # script (which is how .githooks/pre-push runs every scripts/test_*.py) it
    # is an uncaught exception and exit 1, so a Windows dev box pushed a green
    # tree into a red gate on a suite that cannot exist there at all (bench
    # 2026-11-30). Report the skip and exit 0: not measurable here is not a
    # failure.
    _REASON = "ir-remote-selftest.py is POSIX-only (evdev/uinput)"
    if __name__ == "__main__":
        print(f"SKIP: {_REASON} - nothing to measure on this platform")
        raise SystemExit(0)
    raise unittest.SkipTest(_REASON)

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "ir-remote-selftest.py")

_SPEC = importlib.util.spec_from_file_location("ir_remote_selftest", SCRIPT)
ir = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(ir)


def receiver(**over):
    """A summary() answer, shaped as the script builds one."""
    base = {
        "device": "rc0",
        "state": {
            "name": "WinTV-dualHD",
            "driver": "em28xx",
            "protocols": "[rc-5] nec rc-6",
            "enabled": ["rc-5"],
            "input": "input26",
        },
        "by_key": {"KEY_UP": ["0x1c20"]},
        "missing": [],
        "keymap_read": True,
        "verdict": None,
    }
    base.update(over)
    return base


class BootStateTests(unittest.TestCase):
    def test_an_absent_unit_is_false_not_unknown(self):
        self.assertIs(ir.boot_state("/nonexistent/thedorey-ir-keymap.service"), False)

    def test_only_enabled_counts(self):
        with tempfile.NamedTemporaryFile("w", suffix=".service") as unit:
            for word, expected in (
                ("enabled", True),
                ("enabled-runtime", True),
                ("disabled", False),
                ("static", False),
                ("masked", False),
            ):
                run = unittest.mock.Mock(stdout=word + "\n")
                with unittest.mock.patch("subprocess.run", return_value=run):
                    self.assertIs(ir.boot_state(unit.name), expected, word)

    def test_no_systemd_is_none_and_never_absent(self):
        with tempfile.NamedTemporaryFile("w", suffix=".service") as unit, \
                unittest.mock.patch("subprocess.run", side_effect=OSError("no systemctl")):
            self.assertIsNone(ir.boot_state(unit.name))


class UnitFileTests(unittest.TestCase):
    def test_exec_start_is_the_units_own_command_line(self):
        with tempfile.NamedTemporaryFile("w", suffix=".service") as unit:
            unit.write(
                "[Unit]\nDescription=x\n[Service]\n"
                "ExecStart=/bin/sh -c '/usr/local/sbin/thedorey-ir-keymap --apply "
                "--device=rc3 --protocols=nec || true'\n"
            )
            unit.flush()
            self.assertEqual(
                ir.boot_exec_start(unit.name),
                "/bin/sh -c '/usr/local/sbin/thedorey-ir-keymap --apply "
                "--device=rc3 --protocols=nec || true'",
            )

    def test_a_unit_without_exec_start_names_nothing(self):
        with tempfile.NamedTemporaryFile("w", suffix=".service") as unit:
            unit.write("[Unit]\nDescription=x\n")
            unit.flush()
            self.assertEqual(ir.boot_exec_start(unit.name), "")

    def test_the_installed_helper_is_compared_with_this_checkout(self):
        with tempfile.NamedTemporaryFile("wb") as here, \
                tempfile.NamedTemporaryFile("wb") as installed:
            here.write(b"#!/bin/sh\necho new\n")
            here.flush()
            installed.write(b"#!/bin/sh\necho new\n")
            installed.flush()
            self.assertIs(ir.helper_is_stale(installed.name, here.name), False)
            installed.write(b"#!/bin/sh\necho old\n")
            installed.flush()
            self.assertIs(ir.helper_is_stale(installed.name, here.name), True)

    def test_a_missing_helper_is_none(self):
        self.assertIsNone(ir.helper_is_stale("/nonexistent/thedorey-ir-keymap"))


class PrintBootUnitTests(unittest.TestCase):
    def render(self, boot, exec_start="", stale=None):
        with unittest.mock.patch.object(ir, "boot_state", return_value=boot), \
                unittest.mock.patch.object(ir.os.path, "exists", return_value=True), \
                unittest.mock.patch.object(ir, "boot_exec_start", return_value=exec_start), \
                unittest.mock.patch.object(ir, "helper_is_stale", return_value=stale), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            ir.print_boot_unit()
        return out.getvalue()

    def test_an_enabled_unit_names_its_command_line(self):
        text = self.render(True, "sh -c 'helper --apply --device=rc0'", False)
        self.assertIn("re-applied at boot", text)
        self.assertIn("ExecStart: sh -c 'helper --apply --device=rc0'", text)
        # Up to date is silence: an ordinary line is not news.
        self.assertNotIn("differs from this checkout", text)

    def test_a_stale_helper_is_the_one_staleness_a_keymap_cannot_show(self):
        text = self.render(True, "sh -c helper", True)
        self.assertIn("differs from this checkout", text)
        self.assertIn("re-run --install", text)

    def test_a_missing_helper_says_the_unit_can_only_fail(self):
        text = self.render(True, "sh -c helper", None)
        self.assertIn("is missing", text)

    def test_an_absent_unit_names_the_install_command(self):
        text = self.render(False)
        self.assertIn("lasts until a reboot", text)
        self.assertIn("ir-remote-keymap.sh --apply --install", text)


class KeymapTests(unittest.TestCase):
    def test_no_tool_is_an_install_problem(self):
        with unittest.mock.patch.object(ir.shutil, "which", return_value=None), \
                contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertIsNone(ir.keymap("rc0"))
        self.assertIn("apt install ir-keytable", err.getvalue())

    def test_a_refused_read_names_the_group_not_the_keys(self):
        run = unittest.mock.Mock(returncode=255, stdout="")
        with unittest.mock.patch.object(ir.shutil, "which", return_value="/usr/bin/ir-keytable"), \
                unittest.mock.patch("subprocess.run", return_value=run), \
                contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertIsNone(ir.keymap("rc0"))
        self.assertIn("exit 255", err.getvalue())
        self.assertIn("`input` group", err.getvalue())
        self.assertIn("setup-tuner-firmware.sh", err.getvalue())

    def test_a_read_table_maps_scancode_to_key(self):
        run = unittest.mock.Mock(
            returncode=0,
            stdout="scancode 0x1c20 = KEY_UP\nscancode 0x1c25 = KEY_ENTER\n",
        )
        with unittest.mock.patch.object(ir.shutil, "which", return_value="/usr/bin/ir-keytable"), \
                unittest.mock.patch("subprocess.run", return_value=run):
            self.assertEqual(
                ir.keymap("rc0"), {"0x1c20": "KEY_UP", "0x1c25": "KEY_ENTER"}
            )


class CheckTests(unittest.TestCase):
    def run_check(self, entry):
        with unittest.mock.patch.object(ir, "summary", return_value=entry), \
                unittest.mock.patch.object(ir, "print_boot_unit"), \
                contextlib.redirect_stdout(io.StringIO()) as out, \
                contextlib.redirect_stderr(io.StringIO()) as err:
            status = ir.check("rc0")
        return status, out.getvalue(), err.getvalue()

    def test_an_unreadable_keymap_is_a_setup_problem_not_nine_missing_keys(self):
        entry = receiver(keymap_read=False, by_key={}, missing=list(ir.BINDINGS))
        status, out, err = self.run_check(entry)
        self.assertEqual(status, 2)
        self.assertIn("`input` group", err)
        self.assertIn("setup-tuner-firmware.sh", err)
        self.assertNotIn("MISSING", out)

    def test_the_boot_unit_is_named_even_when_the_keymap_cannot_be_read(self):
        # The boot half is a fact about the box, and the reader who cannot see
        # the table is the one who most needs to know the remap dies at reboot.
        entry = receiver(keymap_read=False, by_key={}, missing=list(ir.BINDINGS))
        with unittest.mock.patch.object(ir, "summary", return_value=entry), \
                unittest.mock.patch.object(ir, "print_boot_unit") as boot, \
                contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            status = ir.check("rc0")
        self.assertEqual(status, 2)
        boot.assert_called_once()

    def test_a_cleared_table_still_names_the_boot_unit(self):
        entry = receiver(by_key={})
        with unittest.mock.patch.object(ir, "summary", return_value=entry), \
                unittest.mock.patch.object(ir, "print_boot_unit") as boot, \
                contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            status = ir.check("rc0")
        self.assertEqual(status, 2)
        boot.assert_called_once()

    def test_a_cleared_table_names_the_stock_keymap_first(self):
        entry = receiver(by_key={})
        status, out, err = self.run_check(entry)
        self.assertEqual(status, 2)
        self.assertIn("no scancode table", err)
        self.assertIn("hauppauge.toml", err)

    def test_missing_bindings_are_the_remap(self):
        entry = receiver(missing=[("KEY_ENTER", "OK")])
        status, out, err = self.run_check(entry)
        self.assertEqual(status, 1)
        self.assertIn("MISSING", out)
        self.assertIn("ir-remote-keymap.sh", out)

    def test_a_fully_bound_remote_is_the_kernel_layer_done(self):
        entry = receiver(by_key={key: ["0x1"] for key, _ in ir.BINDINGS})
        status, out, err = self.run_check(entry)
        self.assertEqual(status, 0)
        self.assertIn("every key the app needs is decoded", out)


class ListTests(unittest.TestCase):
    def run_list(self, entry):
        with unittest.mock.patch.object(ir.os.path, "isdir", return_value=True), \
                unittest.mock.patch.object(ir.os, "listdir", return_value=["rc0"]), \
                unittest.mock.patch.object(ir, "summary", return_value=entry), \
                unittest.mock.patch.object(ir, "print_boot_unit"), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            status = ir.list_receivers()
        return status, out.getvalue()

    def test_nothing_readable_is_a_setup_problem(self):
        status, text = self.run_list(receiver(keymap_read=False, by_key={}))
        self.assertEqual(status, 2)
        self.assertIn("setup problem", text)
        self.assertIn("`input`", text)
        self.assertNotIn("plug in a USB IR receiver", text)

    def test_a_usable_receiver_is_the_answer(self):
        status, text = self.run_list(receiver())
        self.assertEqual(status, 0)
        self.assertIn("At least one receiver is usable", text)

    def test_a_readable_but_refused_card_is_still_a_dead_receiver(self):
        status, text = self.run_list(
            receiver(verdict="em28xx: Remote control support is not available for this card.")
        )
        self.assertEqual(status, 1)
        self.assertIn("No receiver here can drive the app", text)


if __name__ == "__main__":
    unittest.main()
