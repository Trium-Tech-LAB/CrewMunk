"""Pi guest image recipe and build receipt, offline: no build, no container."""
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import build_pi_image
import image_receipt

HERE = Path(__file__).resolve().parent
APK = ["musl-1.2.5-r10", "nodejs-22.23.5-r0", "git-2.49.1-r0", "python3-3.12.16-r0"]


def fake_run(version="v22.23.5", packages=APK):
    def run(argv, **_kwargs):
        out = version + "\n" if argv[1:] == ["--version"] else "\n".join(packages) + "\n"
        return subprocess.CompletedProcess(argv, 0, stdout=out)
    return run


class Receipt(unittest.TestCase):
    def test_build_receipt_names_node_and_every_apk_version(self):
        with tempfile.TemporaryDirectory() as directory:
            node = Path(directory) / "node"
            node.write_bytes(b"PUBLIC_NODE_FIXTURE")
            value = image_receipt.receipt(str(node), fake_run())
            self.assertEqual(value, {
                "format": "crewmunk-pi-image-receipt-v1", "nodeVersion": "v22.23.5",
                "nodePath": str(node.resolve()), "nodeSha256": hashlib.sha256(b"PUBLIC_NODE_FIXTURE").hexdigest(),
                "apk": sorted(APK),
            })
            for run in (fake_run(version="v22.23.4"), fake_run(packages=APK[:2])):
                with self.assertRaises(SystemExit):
                    image_receipt.receipt(str(node), run)

    def test_the_build_log_carries_exactly_one_pinned_receipt(self):
        built = {"format": "crewmunk-pi-image-receipt-v1", "nodeVersion": "v22.23.5",
                 "nodePath": "/usr/bin/node", "nodeSha256": "a" * 64, "apk": sorted(APK)}
        line = f"#9 0.412 {image_receipt.MARKER}{image_receipt.encode(built)}"
        self.assertEqual(build_pi_image.built_receipt(f"#8 DONE\n{line}\n#9 DONE 0.5s\n"), built)
        for log in ("", f"{line}\n{line}\n",
                    line.replace("v22.23.5", "v22.23.4"),
                    line.replace("nodejs-22.23.5-r0", "nodejs-22.23.4-r0")):
            with self.assertRaises(ValueError):
                build_pi_image.built_receipt(log)

    def test_the_receipt_binds_the_image_digest_and_the_in_image_bytes(self):
        listing = [{"reference": "crewmunk-e4-sandbox:probe-20261117", "descriptor": {"digest": "sha256:e4"}},
                   {"reference": build_pi_image.IMAGE, "descriptor": {"digest": "sha256:pi"}}]
        self.assertEqual(build_pi_image.image_digest(listing), "sha256:pi")
        with self.assertRaises(ValueError):
            build_pi_image.image_digest(listing[:1])
        built = {"format": "crewmunk-pi-image-receipt-v1", "nodeVersion": "v22.23.5",
                 "nodePath": "/usr/bin/node", "nodeSha256": "a" * 64, "apk": sorted(APK)}
        value = build_pi_image.compose(built, "sha256:pi")
        self.assertEqual(value["imageIndexDigest"], "sha256:pi")
        self.assertEqual(value["imageReceiptSha256"],
                         hashlib.sha256((image_receipt.encode(built) + "\n").encode()).hexdigest())
        self.assertEqual(set(value["contextSha256"]), set(build_pi_image.CONTEXT))
        json.dumps(value)


class Dockerfile(unittest.TestCase):
    def test_the_pi_image_is_separate_and_shares_only_the_pinned_base(self):
        pi = (HERE / "Dockerfile").read_text()
        e4 = (HERE.parent / "e4/sandbox/Dockerfile").read_text()
        base = next(line for line in e4.splitlines() if line.startswith("FROM "))
        self.assertIn(base + "\n", pi)
        self.assertIn(build_pi_image.BASE, base)
        self.assertIn("apk add --no-cache python3=3.12.16-r0 git=2.49.1-r0 nodejs=22.23.5-r0", pi)
        # The E4 OpenCode image never gains Node or Pi, and the Pi image never gains OpenCode.
        self.assertNotIn("nodejs", e4)
        self.assertNotIn("COPY opencode", pi)
        # The Pi runtime comes in through the checked read-only mount, never baked in.
        self.assertNotIn("dist/bundle", pi)
        for name in build_pi_image.CONTEXT[2:]:
            self.assertIn(name, pi)


if __name__ == "__main__":
    unittest.main()
