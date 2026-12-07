import os
from types import SimpleNamespace
import unittest

import qualify_control

from control_probe import WITNESS_PERMISSIONS, control_action
from qualify_control import read_frame
from qualify_edit_handoff import unique_object


class ControlFrames(unittest.TestCase):
    def test_fragment_wait_ends_at_the_deadline(self):
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb", buffering=0) as incoming, os.fdopen(write_fd, "wb", buffering=0) as outgoing:
            outgoing.write(b'{"part":')
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                read_frame(SimpleNamespace(stdout=incoming), bytearray(), timeout=0.02)

    def test_next_frame_is_preserved_and_only_control_paths_are_allowed(self):
        read_fd, write_fd = os.pipe()
        buffered = bytearray()
        with os.fdopen(read_fd, "rb", buffering=0) as incoming, os.fdopen(write_fd, "wb", buffering=0) as outgoing:
            outgoing.write(b'{"one":true}\n{"two":true}\n')
            child = SimpleNamespace(stdout=incoming)
            self.assertEqual(read_frame(child, buffered), {"one": True})
            self.assertEqual(read_frame(child, buffered), {"two": True})
        self.assertIsNone(control_action({"method": "POST", "path": "/api/session/ses_witness/prompt"}))
        self.assertIsNone(control_action({"method": "POST", "path": "/api/session/ses_witness/interrupt?resume=true"}))
        self.assertEqual(control_action({"method": "POST", "path": "/api/session/ses_witness/interrupt?resume=false"}), "interruption")

    def test_artifact_frame_rejects_duplicate_nested_keys_and_overflow(self):
        for frame, error in (
            (b'{"artifact":{"base":"a","base":"b"}}\n', ValueError),
            (b'{"artifact":"' + b'x' * 50 + b'"}\n', RuntimeError),
        ):
            read_fd, write_fd = os.pipe()
            with (os.fdopen(read_fd, "rb", buffering=0) as incoming,
                  os.fdopen(write_fd, "wb", buffering=0) as outgoing):
                outgoing.write(frame)
                with self.assertRaises(error):
                    read_frame(SimpleNamespace(stdout=incoming), bytearray(),
                               max_payload=48, object_pairs_hook=unique_object)

    def test_artifact_frame_requires_eof_without_trailing_bytes(self):
        expect_eof = getattr(qualify_control, "expect_eof", None)
        self.assertTrue(callable(expect_eof), "artifact transport accepts trailing data")
        for buffered, trailing, open_writer, error in (
            (b"{}\n", b"", False, "unexpected bytes after guest frame"),
            (b"", b"x", False, "unexpected bytes after guest frame"),
            (b"", b"", True, "guest control EOF timed out"),
            (b"", b"", False, None),
        ):
            read_fd, write_fd = os.pipe()
            with (os.fdopen(read_fd, "rb", buffering=0) as incoming,
                  os.fdopen(write_fd, "wb", buffering=0) as outgoing):
                outgoing.write(trailing)
                if not open_writer:
                    outgoing.close()
                with self.subTest(buffered=buffered, trailing=trailing, open_writer=open_writer):
                    if error:
                        with self.assertRaisesRegex(RuntimeError, error):
                            expect_eof(incoming, bytearray(buffered), timeout=0.02)
                    else:
                        expect_eof(incoming, bytearray(buffered), timeout=0.02)

    def test_fixture_never_expands_the_fixed_creation_scope(self):
        legacy = {"id": "ses_witness", "title": "Crewmunk transport witness",
                  "location": {"directory": "/state/work"}}
        frame = {"method": "POST", "path": "/api/session", "body": legacy}
        self.assertEqual(control_action(frame), "create")
        self.assertIsNone(control_action(frame, scoped=True))
        scoped = dict(frame, body=dict(legacy, permissions=WITNESS_PERMISSIONS))
        self.assertEqual(control_action(scoped, scoped=True), "create")
        self.assertIsNone(control_action(scoped))
        altered = [WITNESS_PERMISSIONS[0], {**WITNESS_PERMISSIONS[1], "resource": "*"}]
        self.assertIsNone(control_action(dict(frame, body=dict(legacy, permissions=altered)), scoped=True))

    def test_transcript_path_is_bounded_and_only_exposed_in_the_read_only_phase(self):
        path = "/api/session/ses_witness/message?order=asc&limit=20"
        frame = {"method": "GET", "path": path}
        self.assertIsNone(control_action(frame))
        self.assertIsNone(control_action(frame, scoped=True))
        self.assertEqual(control_action(frame, scoped=True, observing=True), "transcript")
        for rejected in (
            dict(frame, body={}),
            dict(frame, method="POST"),
            dict(frame, path="/api/session/ses_witness/prompt", method="POST"),
            dict(frame, path=path.replace("limit=20", "limit=200")),
            dict(frame, path=path.replace("order=asc", "order=desc")),
        ):
            with self.subTest(rejected=rejected):
                self.assertIsNone(control_action(rejected, scoped=True, observing=True))
