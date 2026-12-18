#!/usr/bin/env python3
"""Drift test for the generated webview-free command dispatcher.

`scripts/gen-command-dispatch.py` writes `src/commands_dispatch.rs` from
`src/commands.rs`. A command signature edited without rerunning the generator
leaves the headless LAN server with stale argument names or types. This test
runs the generator into a temporary tree and compares the result with the
checked-in file.

Run: python3 scripts/test_command_dispatch.py
"""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
GENERATOR = HERE / "gen-command-dispatch.py"
TAURI = ROOT / "frontend" / "src-tauri"
COMMANDS = TAURI / "src" / "commands.rs"
DISPATCH = TAURI / "src" / "commands_dispatch.rs"


class CommandDispatchGeneratorTests(unittest.TestCase):
    def test_checked_in_dispatch_matches_the_generator(self):
        if not (COMMANDS.is_file() and DISPATCH.is_file()):
            self.skipTest("Tauri sources are not present")
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "src"
            src.mkdir()
            shutil.copyfile(COMMANDS, src / "commands.rs")
            result = subprocess.run(
                [sys.executable, str(GENERATOR), tmp],
                text=True,
                capture_output=True,
                timeout=60,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            generated = (src / "commands_dispatch.rs").read_text(encoding="utf-8")
        checked_in = DISPATCH.read_text(encoding="utf-8")
        self.assertEqual(
            generated,
            checked_in,
            "commands_dispatch.rs is stale: run python3 scripts/gen-command-dispatch.py frontend/src-tauri",
        )

    def test_generated_file_lists_the_commands_it_dispatches(self):
        text = DISPATCH.read_text(encoding="utf-8")
        if not text:
            self.skipTest("commands_dispatch.rs is empty")
        self.assertIn("pub const DISPATCHED", text)
        self.assertIn('"media_health",', text)
        self.assertNotIn("@NAMES@", text)
        self.assertNotIn("@SHARD_FNS@", text)


if __name__ == "__main__":
    unittest.main()
