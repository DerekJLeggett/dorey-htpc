#!/usr/bin/env python3
"""Unit tests for release-update-manifest.mjs — no GitHub, no build.

The updater reads the generated latest.json at
releases/latest/download/latest.json, so a wrong platform key, URL or signature
is a broken auto-update (or a silent one). These fixtures assemble a fake
release directory and read the manifest back.

Run: python3 scripts/test_release_update_manifest.py
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "release-update-manifest.mjs")
NODE = shutil.which("node")


class ReleaseUpdateManifestTests(unittest.TestCase):
    def setUp(self):
        if not NODE:
            self.skipTest("node is needed to run release-update-manifest.mjs")
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.addCleanup(self.tmp.cleanup)

    def write(self, name, text=""):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as handle:
            handle.write(text)

    def run_manifest(self, *args):
        return subprocess.run(
            [NODE, SCRIPT, *args],
            text=True,
            capture_output=True,
            timeout=30,
        )

    def test_only_platforms_with_artifacts_get_entries(self):
        deb = "TheDorey_0.2.1030_amd64.deb"
        self.write(deb)
        self.write(deb + ".sig", "  deb-signature  \n")
        exe = "TheDorey_0.2.1030_x64-setup.exe"
        self.write(exe)
        self.write("notes.txt", "not an installer")
        self.write("latest.json", "stale")

        result = self.run_manifest("v0.2.1030", self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("2 platform(s)", result.stdout)
        self.assertIn("1 unsigned", result.stdout)

        with open(os.path.join(self.dir, "latest.json"), encoding="utf-8") as handle:
            manifest = json.load(handle)
        self.assertEqual(manifest["version"], "0.2.1030")
        self.assertRegex(manifest["pub_date"], r"^\d{4}-\d{2}-\d{2}T")
        self.assertEqual(
            set(manifest["platforms"]),
            {"linux-x86_64", "windows-x86_64"},
        )
        base = "https://github.com/DerekJLeggett/dorey-htpc/releases/download/v0.2.1030"
        self.assertEqual(
            manifest["platforms"]["linux-x86_64"],
            {"signature": "deb-signature", "url": f"{base}/{deb}"},
        )
        self.assertEqual(
            manifest["platforms"]["windows-x86_64"],
            {"signature": "", "url": f"{base}/{exe}"},
        )

    def test_arm64_and_macos_archives_are_mapped(self):
        names = [
            "TheDorey_0.2.1030_arm64.deb",
            "TheDorey_0.2.1030_aarch64.app.tar.gz",
            "TheDorey_0.2.1030_x64.app.tar.gz",
        ]
        for name in names:
            self.write(name)
            self.write(name + ".sig", "sig:" + name)
        result = self.run_manifest("0.2.1030", self.dir)
        self.assertEqual(result.returncode, 0, result.stderr)
        with open(os.path.join(self.dir, "latest.json"), encoding="utf-8") as handle:
            platforms = json.load(handle)["platforms"]
        self.assertEqual(
            set(platforms),
            {"linux-aarch64", "darwin-aarch64", "darwin-x86_64"},
        )
        self.assertEqual(
            platforms["linux-aarch64"]["url"],
            "https://github.com/DerekJLeggett/dorey-htpc/releases/download/0.2.1030/"
            "TheDorey_0.2.1030_arm64.deb",
        )

    def test_no_artifacts_is_an_error_and_writes_nothing(self):
        self.write("readme.txt", "empty release")
        result = self.run_manifest("v0.2.1030", self.dir)
        self.assertEqual(result.returncode, 1)
        self.assertIn("No updater installer artifacts", result.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.dir, "latest.json")))

    def test_missing_arguments_exit_two(self):
        result = self.run_manifest("v0.2.1030")
        self.assertEqual(result.returncode, 2)
        self.assertIn("usage:", result.stderr)


if __name__ == "__main__":
    unittest.main()
