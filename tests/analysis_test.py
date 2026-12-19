import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import analysis


class Ranking(unittest.TestCase):
    def test_allocations(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(analysis, "HASH_MIN", 4096),
            patch.object(analysis, "MIN", 4096),
        ):
            root = Path(directory)
            a = root / "a\nfile.zip"
            a.write_bytes(b"x" * 8192)
            (root / "b.zip").write_bytes(a.read_bytes())
            (root / "other.zip").write_bytes(b"y" * 8192)
            (root / "linked").write_bytes(b"a" * 16384)
            os.link(root / "linked", root / "second")
            (root / "alias").symlink_to(a)
            modules = root / "node_modules"
            modules.mkdir()
            (modules / "small").write_bytes(b"hi")
            report = analysis.report(root, root, False)
            self.assertEqual(report["curve"], [[4, 40960]])
            self.assertEqual(report["top"][0]["links"], 2)
            self.assertEqual(report["extra"], 8192)
            self.assertEqual(report["duplicateCount"], 1)
            self.assertEqual(report["groups"]["圧縮ファイル"], 24576)
            self.assertEqual(report["groups"]["node_modules"], 4096)

    def test_no_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertEqual(analysis.report(root, root, False)["top"], [])


if __name__ == "__main__":
    unittest.main()
