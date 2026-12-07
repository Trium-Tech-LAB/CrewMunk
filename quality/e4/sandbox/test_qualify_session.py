import json
import subprocess
import unittest
from unittest.mock import patch

from qualify_session import IMAGE, OUT, cleanup, main


class SessionCleanup(unittest.TestCase):
    def test_create_timeout_reconciles_resources_by_owned_label(self):
        identity = "crewmunk-e4-session-" + "a" * 12
        volume = [{"name": identity, "labels": {"crewmunk.e4.probe": identity}}]
        baseline = json.loads((OUT / "QUALIFICATION_RESULT.json").read_text())
        image = {"reference": IMAGE, "descriptor": {"digest": baseline["guestImageIndexDigest"]}}

        def native(command, timeout=None):
            if command[:2] == ["image", "list"]:
                return json.dumps([image])
            if command[:2] == ["volume", "create"]:
                raise subprocess.TimeoutExpired(command, timeout)
            if command[:2] == ["volume", "list"]:
                return json.dumps(volume)
            if command[:2] == ["volume", "delete"]:
                self.assertEqual(command[2], identity)
                volume.clear()
                return b""
            self.fail(command)

        with patch("qualify_session.native", side_effect=native), patch(
            "qualify_session.uuid.uuid4"
        ) as generated:
            generated.return_value.hex = "a" * 32
            with self.assertRaises(subprocess.TimeoutExpired):
                main()
        self.assertEqual(volume, [])

    def test_foreign_label_never_deleted_and_both_cleanup_checks_run(self):
        commands = []

        def native(command):
            commands.append(command[:2])
            if command[0] == "list":
                return json.dumps([{"configuration": {"id": "owned", "labels": {}}}])
            if command[:2] == ["volume", "list"]:
                return "[]"
            self.fail(command)

        with patch("qualify_session.native", side_effect=native):
            with self.assertRaisesRegex(RuntimeError, "cleanup requires review"):
                cleanup("owned", True, True)
        self.assertEqual(commands, [["list", "--all"], ["list", "--all"],
                                    ["volume", "list"], ["volume", "list"]])

    def test_cleanup_deletes_only_under_the_label_it_is_given(self):
        """The Pi guest has its own label: an E4 cleanup never deletes it, and the reverse."""
        volumes = [{"name": "pi", "labels": {"crewmunk.pi-go.probe": "pi"}}]

        def native(command):
            if command[0] == "list":
                return "[]"
            if command[:2] == ["volume", "list"]:
                return json.dumps(volumes)
            if command[:2] == ["volume", "delete"]:
                volumes.clear()
                return b""
            self.fail(command)

        with patch("qualify_session.native", side_effect=native):
            with self.assertRaisesRegex(RuntimeError, "cleanup requires review"):
                cleanup("pi", True, True)
            self.assertEqual(len(volumes), 1)
            cleanup("pi", True, True, label="crewmunk.pi-go.probe")
        self.assertEqual(volumes, [])


if __name__ == "__main__":
    unittest.main()
