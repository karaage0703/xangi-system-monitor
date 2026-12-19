import hashlib
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import disk


class CleanupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=disk.ROOT / "tmp")
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.enterContext(patch.object(disk, "STATE", self.base / "state"))
        self.a = self.base / "a"
        self.b = self.base / "b"
        entries = []
        for p in (self.a, self.b):
            p.write_bytes(b"sample")
            entries.append(
                {
                    "kind": "file",
                    "name": str(p),
                    "sha256": hashlib.sha256(b"sample").hexdigest(),
                    "summary": "仮",
                    "risk": "テスト",
                    "restore": "再作成",
                }
            )
        self.key = disk.prepare(
            {"sizes": {}, "errors": [], "measured": time.time()},
            {"groups": [], "items": entries},
        )

    def test_only_selected_once(self):
        disk.apply(self.key, ["D1"])
        self.assertTrue(self.a.exists())
        disk.apply(self.key, ["D1"], True)
        self.assertFalse(self.a.exists())
        self.assertTrue(self.b.exists())
        with self.assertRaises(ValueError):
            disk.apply(self.key, ["D2"], True)

    def test_changed(self):
        self.b.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            disk.apply(self.key, ["D1", "D2"], True)
        self.assertTrue(self.a.exists())

    def test_ids_and_symlinks(self):
        for ids in ([], ["D3"], ["D2", "D2"]):
            with self.assertRaises(ValueError):
                disk.apply(self.key, ids, True)
        self.a.unlink()
        self.a.symlink_to(self.b)
        with self.assertRaises(ValueError):
            disk.apply(self.key, ["D1"], True)
        self.assertTrue(self.b.exists())

    def test_in_use(self):
        with (
            patch.object(
                disk,
                "run",
                side_effect=[
                    '[{"RepoTags":["repo:tag"],"RepoDigests":["digest"],"Id":"id"}]',
                    "container",
                ],
            ),
            self.assertRaises(ValueError),
        ):
            disk.image("repo:tag")
