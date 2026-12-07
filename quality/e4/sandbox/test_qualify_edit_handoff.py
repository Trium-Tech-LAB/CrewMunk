import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import qualify_edit_probe as guest
from qualify_edit_handoff import bounded_call, read_guest_report


class EditHandoffPipe(unittest.TestCase):
    def test_pipe_limits_at_read_and_closes_on_deadline(self):
        # Enough input to exercise simultaneous reading/writing, even on small pipes.
        script = "import sys; data = sys.stdin.buffer.read(); sys.stdout.buffer.write(data[-4:])"
        self.assertEqual(bounded_call([sys.executable, "-c", script], b"a" * 100000 + b"done",
                                      max_bytes=4, timeout=3), b"done")
        with self.assertRaisesRegex(RuntimeError, "handoff pipe limit"):
            bounded_call([sys.executable, "-c", "print('x' * 100000)"], b"", max_bytes=64, timeout=3)
        with self.assertRaisesRegex(RuntimeError, "handoff pipe deadline"):
            bounded_call([sys.executable, "-c", "import time; time.sleep(3)"], b"", timeout=0.05)

    def test_requires_one_report_with_unique_keys(self):
        self.assertEqual(read_guest_report(b'{"state":true}\n'), {"state": True})
        for invalid in (b'{"a":1,"a":2}\n', b'{}\n{}\n', b'{}', b'{"a":NaN}\n'):
            with self.subTest(payload=invalid), self.assertRaises(ValueError):
                read_guest_report(invalid)

    def test_export_uses_checked_bytes_and_refuses_symlink(self):
        with TemporaryDirectory() as temp, patch.object(guest, "WORK", Path(temp).resolve()):
            basis = guest.init_repo()
            target = guest.WORK / guest.TARGET
            target.write_bytes(guest.AFTER)
            observed, files = guest.check_repo(basis)
            wire = guest.export_edit(basis[0], observed)
            self.assertTrue(files["onlyExpectedPathInDiff"] and files["outsideScopeBytesUnchanged"])
            self.assertEqual(observed, guest.AFTER)
            self.assertEqual(len(observed), wire["byteLength"])
            self.assertNotIn("path", wire)
            target.unlink()
            target.symlink_to(guest.SENTINEL)
            with self.assertRaises(OSError):
                guest.check_repo(basis)
