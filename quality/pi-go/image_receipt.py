"""Build-time receipt of the Pi guest image: Node and every installed apk version.

Runs once inside the image build (Dockerfile RUN). It writes /opt/pi-go/image-receipt.json and
prints the same bytes after a marker, so the host build log carries them too.
"""
import hashlib
import json
import os
import subprocess

FORMAT = "crewmunk-pi-image-receipt-v1"
MARKER = "CREWMUNK_PI_IMAGE_RECEIPT "
PINNED = {"nodeVersion": "v22.23.5", "apk": ("python3-3.12.16-r0", "git-2.49.1-r0", "nodejs-22.23.5-r0")}


def receipt(node="/usr/bin/node", run=subprocess.run):
    version = run([node, "--version"], capture_output=True, check=True, text=True).stdout.strip()
    packages = sorted(run(["apk", "info", "-v"], capture_output=True, check=True, text=True).stdout.split())
    real = os.path.realpath(node)
    with open(real, "rb") as binary:
        digest = hashlib.sha256(binary.read()).hexdigest()
    value = {"format": FORMAT, "nodeVersion": version, "nodePath": real, "nodeSha256": digest,
             "apk": packages}
    # A build that resolved other versions must fail here, not at the first run.
    if version != PINNED["nodeVersion"] or not set(PINNED["apk"]) <= set(packages):
        raise SystemExit("pinned Pi image packages not installed")
    return value


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


if __name__ == "__main__":
    text = encode(receipt())
    with open("/opt/pi-go/image-receipt.json", "x") as out:
        out.write(text + "\n")
    print(MARKER + text, flush=True)
