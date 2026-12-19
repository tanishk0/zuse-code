"""Exercise runtime cache recovery without npm, network or Docker."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from zuse_harbor import runtime


class RuntimeCache(unittest.TestCase):
    def setUp(self):
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(runtime, "CACHE", self.cache))

    def test_rebuilds_only_incomplete_or_corrupt_entries(self):
        def build(staging, archive, inputs, fingerprint):
            archive.write_bytes(b"complete")
            archive.with_suffix(".json").write_text(json.dumps({
                "sha256": runtime.sha256(archive), "inputs_sha256": fingerprint,
            }), encoding="utf-8")

        with patch.object(runtime, "build_runtime", side_effect=build) as builder:
            archive = runtime.prepare_runtime()
            metadata = archive.with_suffix(".json")
            self.assertEqual(runtime.prepare_runtime(), archive)
            builder.assert_called_once()
            metadata.unlink()
            runtime.prepare_runtime()
            metadata.write_text("{", encoding="utf-8")
            runtime.prepare_runtime()
            archive.write_bytes(b"truncated")
            runtime.prepare_runtime()
            self.assertEqual(archive.read_bytes(), b"complete")
            self.assertEqual(builder.call_count, 4)

    def test_interruption_does_not_publish_partial_archive(self):
        def interrupted(staging, archive, inputs, fingerprint):
            archive.write_bytes(b"incomplete")
            raise KeyboardInterrupt

        with patch.object(runtime, "build_runtime", side_effect=interrupted):
            with self.assertRaises(KeyboardInterrupt):
                runtime.prepare_runtime()
        self.assertFalse(list(self.cache.rglob("*.tar.*")))

    def test_corrupt_download_is_replaced_only_after_verification(self):
        cached = self.cache / "node.tar.xz"
        cached.write_bytes(b"broken")
        staging = self.cache / "staging"
        staging.mkdir()
        url = "https://example.invalid/node.tar.xz"
        (staging / cached.name).write_bytes(b"ok")
        checksum = runtime.sha256(staging / cached.name)
        with patch.object(runtime.urllib.request, "urlretrieve") as download:
            download.side_effect = lambda url, path: path.write_bytes(b"partial")
            with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
                runtime.download_verified(url, checksum, staging)
            self.assertEqual(cached.read_bytes(), b"broken")
            download.side_effect = lambda url, path: path.write_bytes(b"ok")
            self.assertEqual(runtime.download_verified(url, checksum, staging), cached)
            self.assertEqual(cached.read_bytes(), b"ok")
            runtime.download_verified(url, checksum, staging)
            self.assertEqual(download.call_count, 2)
