"""Builds the Pi guest image and records its receipt. The only Pi step that needs network.

Usage: python3 -B quality/pi-go/build_pi_image.py
Writes implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json once; an existing receipt is never
overwritten, so a rebuild needs that file removed on purpose.
"""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
QUALITY = HERE.parent
ROOT = QUALITY.parent
sys.path.insert(0, str(HERE))
from image_receipt import FORMAT, MARKER, PINNED, encode  # noqa: E402

CLI = "/usr/local/bin/container"
IMAGE = "crewmunk-pi-go-sandbox:20261127"
BASE = "sha256:24bb3511a0db7b5114a4aee033c65a8a4148f39b7b80a398e548546db967a36f"
EVIDENCE = ROOT / "implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json"
# Everything the build copies, so the receipt names the exact sources.
CONTEXT = ("pi-go/Dockerfile", "pi-go/image_receipt.py", "e4/sandbox/entrypoint.py",
           "e4/sandbox/agent.py", "e4/sandbox/bridge.py", "e4/sandbox/probes.py")
BUILD = [CLI, "build", "--platform", "linux/arm64", "--no-cache", "--progress", "plain",
         "-f", str(HERE / "Dockerfile"), "-t", IMAGE, str(QUALITY)]


def built_receipt(log):
    """The one receipt line the image build printed, checked against the pins."""
    found = [line.split(MARKER, 1)[1] for line in log.splitlines() if MARKER in line]
    if len(found) != 1:
        raise ValueError("image receipt line")
    value = json.loads(found[0])
    if (type(value) is not dict or set(value) != {"format", "nodeVersion", "nodePath", "nodeSha256", "apk"}
            or value["format"] != FORMAT or value["nodeVersion"] != PINNED["nodeVersion"]
            or type(value["apk"]) is not list or not set(PINNED["apk"]) <= set(value["apk"])
            or type(value["nodeSha256"]) is not str or len(value["nodeSha256"]) != 64):
        raise ValueError("image receipt")
    return value


def image_digest(listing, reference=IMAGE):
    matches = [i["descriptor"]["digest"] for i in listing if i.get("reference") == reference]
    if len(matches) != 1:
        raise ValueError("image reference")
    return matches[0]


def compose(built, digest):
    return {
        "format": "crewmunk-pi-image-build-v1",
        "reference": IMAGE,
        "imageIndexDigest": digest,
        "baseDigest": BASE,
        "contextSha256": {name: hashlib.sha256((QUALITY / name).read_bytes()).hexdigest() for name in CONTEXT},
        # The in-image file holds these exact bytes; each run compares its SHA-256.
        "imageReceiptSha256": hashlib.sha256((encode(built) + "\n").encode()).hexdigest(),
        "built": built,
    }


def main():
    if EVIDENCE.exists():
        raise SystemExit("PI_IMAGE_RECEIPT.json exists; remove it on purpose before a rebuild")
    build = subprocess.run(BUILD, capture_output=True, timeout=1800)
    log = (build.stdout + build.stderr).decode(errors="replace")
    if build.returncode:
        raise SystemExit("image build failed")
    listing = subprocess.run([CLI, "image", "list", "--format", "json"], capture_output=True,
                             timeout=60, check=True).stdout
    value = compose(built_receipt(log), image_digest(json.loads(listing)))
    EVIDENCE.parent.mkdir(parents=True, exist_ok=True)
    with open(EVIDENCE, "x") as out:
        out.write(json.dumps(value, indent=2) + "\n")
    os.chmod(EVIDENCE, 0o644)
    print(json.dumps({"reference": IMAGE, "imageIndexDigest": value["imageIndexDigest"],
                      "nodeVersion": value["built"]["nodeVersion"]}))


if __name__ == "__main__":
    main()
