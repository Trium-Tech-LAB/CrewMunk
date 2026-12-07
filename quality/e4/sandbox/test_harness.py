import hashlib
import unittest

from harness import project_native, stop_owned, verify_pin


class Boundaries(unittest.TestCase):
    def test_network_status_object_is_discarded_for_state(self):
        self.assertEqual(project_native([{"id": "default", "state": "running",
            "status": {"environment": "PUBLIC_SENTINEL"}}], "networks"),
            [{"id": "default", "status": "running"}])

    def test_native_environment_and_unknown_fields_never_survive_projection(self):
        native = [{"configuration": {"id": "existing-owned-by-user", "initProcess": {
            "environment": ["PUBLIC_SENTINEL=value"]}}, "status": "stopped", "other": "PRIVATE"}]
        self.assertEqual(project_native(native, "containers"), [
            {"id": "existing-owned-by-user", "status": "stopped"}])

    def test_unrecognized_native_shape_fails_closed_without_echo(self):
        with self.assertRaisesRegex(ValueError, "unsupported native shape"):
            project_native({"environment": ["PUBLIC_SENTINEL=value"]}, "containers")

    def test_foreign_resource_is_refused_before_any_command(self):
        called = []
        with self.assertRaisesRegex(ValueError, "unowned resource"):
            stop_owned("foreign", {"e4-probe-123"}, called.append)
        self.assertEqual(called, [])

    def test_owned_resource_only_is_forwarded(self):
        called = []
        stop_owned("e4-probe-123", {"e4-probe-123"}, called.append)
        self.assertEqual(called, ["e4-probe-123"])

    def test_mismatched_download_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "pin mismatch"):
            verify_pin(b"tampered", hashlib.sha256(b"official").hexdigest())


if __name__ == "__main__":
    unittest.main()
