"""Runs one owned guest with the preexisting sandbox image and no networking."""
import hashlib
import json
import os
import subprocess
import uuid
from pathlib import Path

from qualify import CLI, OUT, native, validate_container

IMAGE = "crewmunk-e4-sandbox:probe-20261117"
SOURCE = Path(__file__).with_name("session_probe.py")


def owned_resource(identity, command, key, label="crewmunk.e4.probe"):
    records = json.loads(native(command))
    record = next((item for item in records if key(item)["id"] == identity), None)
    if record is not None and key(record)["labels"].get(label) != identity:
        raise RuntimeError("resource ownership mismatch")
    return record


def cleanup(identity, container_requested, volume_requested, label="crewmunk.e4.probe"):
    def container():
        return owned_resource(identity, ["list", "--all", "--format", "json"],
                              lambda item: item["configuration"], label)

    def volume():
        return owned_resource(identity, ["volume", "list", "--format", "json"],
                              lambda item: {**item, "id": item["name"]}, label)

    failures = []
    for requested, inspect, delete in (
        (container_requested, container, ["delete", "--force", identity]),
        (volume_requested, volume, ["volume", "delete", identity]),
    ):
        if requested:
            try:
                if inspect() is not None:
                    native(delete)
            except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                failures.append(delete[0])
            try:
                if inspect() is not None:
                    failures.append("residual " + delete[0])
            except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                failures.append("unverifiable " + delete[0])
    if failures:
        raise RuntimeError(f"cleanup requires review ({identity}): {', '.join(failures)}")


def probe_session(identity, binary_sha256):
    source = SOURCE.read_bytes()
    profile = SOURCE.with_name("opencode-relay.recipe.json").read_text()
    preamble = (
        f"import sys; sys.path.insert(0, '/opt/e4'); EXPECTED_SHA256 = {binary_sha256!r}\n"
        f"RECIPE_PROFILE = {profile!r}\n"
    )
    execution = subprocess.run([CLI, "exec", "-i", identity, "python3", "-I", "-"],
                               input=preamble.encode() + source, capture_output=True, timeout=105)
    if execution.returncode:
        message = execution.stderr.decode(errors="replace").splitlines()
        if len(message) == 1 and message[0].startswith("session smoke test failed: "):
            raise RuntimeError(message[0])
        raise RuntimeError("guest command refused")
    assert len(execution.stdout) <= 4096
    result = json.loads(execution.stdout)
    return dict(result, guestSourceSha256=hashlib.sha256(source).hexdigest(),
                recipeProfileSha256=hashlib.sha256(profile.encode()).hexdigest(),
                hostSourceSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())


def main(probe=probe_session):
    if not __debug__:
        raise RuntimeError("run without Python optimization")
    baseline = json.loads((OUT / "QUALIFICATION_RESULT.json").read_text())
    index = baseline["guestImageIndexDigest"]
    binary_sha256 = baseline["pins"]["opencode"]["binarySha256"]
    images = json.loads(native(["image", "list", "--format", "json"]))
    assert any(i["reference"] == IMAGE and i["descriptor"]["digest"] == index for i in images)
    identity = "crewmunk-e4-session-" + uuid.uuid4().hex[:12]
    label = "crewmunk.e4.probe=" + identity
    volume_requested = container_requested = False
    try:
        volume_requested = True
        native(["volume", "create", "--label", label, "-s", "512M", identity])
        volume = json.loads(native(["volume", "inspect", identity]))[0]
        assert volume["name"] == identity and volume["labels"]["crewmunk.e4.probe"] == identity
        assert volume["sizeInBytes"] == 536870912
        disk = Path(volume["source"])
        assert disk.name == "volume.img" and disk.parent.name == identity and disk.resolve() == disk
        assert disk.is_file() and disk.stat().st_uid == disk.parent.stat().st_uid == os.getuid()
        disk.chmod(0o600)
        disk.parent.chmod(0o700)
        container_requested = True
        native([
            "create", "--name", identity, "--label", label, "--network", "none", "--no-dns",
            "--read-only", "--cpus", "2", "--memory", "2G",
            "--mount", f"type=volume,source={identity},target=/state", IMAGE,
        ], timeout=45)
        validate_container({"ownedContainerIds": [identity], "ownedVolumeNames": [identity],
                            "imageIndexDigest": index}, 0)
        config = json.loads(native(["inspect", identity]))[0]["configuration"]
        assert config["mounts"][0]["destination"] == "/state"
        assert not config["publishedPorts"] and not config["publishedSockets"]
        native(["start", identity])
        active = json.loads(native(["inspect", identity]))[0]
        assert active["status"] == "running" and not active["networks"]
        result = probe(identity, binary_sha256)
        result.update(imageIndexDigest=index, network="none", publishedPorts=0,
                      rootReadOnly=True, volumeBytes=536870912)
    finally:
        cleanup(identity, container_requested, volume_requested)
    print(json.dumps({**result, "ownedResourcesRemoved": True}, indent=2))


if __name__ == "__main__":
    main()
