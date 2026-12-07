"""Non-inferencing integration of two explicitly registered owned spaces. Never builds."""
import hashlib
import json
import os
import pathlib
import signal
import stat
import subprocess
import threading
import time
from harness import project_native
from host_bridge import forward_frames

ROOT = pathlib.Path(__file__).resolve().parents[3]
OUT = ROOT / "implementation/evidence/e4-local/sandbox"
CLI = "/usr/local/bin/container"

def native(args, timeout=30):
    p = subprocess.run([CLI, *args], capture_output=True, timeout=timeout)
    if len(p.stdout) > 262144 or len(p.stderr) > 32768:
        raise RuntimeError("native output bound")
    if p.returncode:
        raise RuntimeError("native command refused: " + args[0])
    return p.stdout

def rpc(child, command):
    child.stdin.write(json.dumps(command).encode() + b"\n")
    child.stdin.flush()
    value = json.loads(child.stdout.readline(2049))
    if value.get("ok") is not True:
        raise RuntimeError("recipe command refused")
    return value

def validate_container(reg, index):
    cid, volume = reg["ownedContainerIds"][index], reg["ownedVolumeNames"][index]
    c = json.loads(native(["inspect", cid]))[0]["configuration"]
    assert c["id"] == cid and c["labels"].get("crewmunk.e4.probe") == cid
    assert c["readOnly"] and not c["networks"] and not c["ssh"] and not c["virtualization"]
    assert c["resources"] == {"cpus": 2, "memoryInBytes": 2147483648}
    assert c["image"]["descriptor"]["digest"] == reg["imageIndexDigest"]
    assert len(c["mounts"]) == 1 and c["mounts"][0]["type"]["volume"]["name"] == volume
    assert c["initProcess"]["arguments"] == ["/opt/e4/entrypoint.py"]

def ensure_space(reg, index):
    volume, cid = reg["ownedVolumeNames"][index], reg["ownedContainerIds"][index]
    names = {x["id"] for x in project_native(json.loads(native(["volume", "list", "--format", "json"])), "volumes")}
    if volume not in names:
        native(["volume", "create", "--label", "crewmunk.e4.probe=" + cid, "-s", "512M", volume])
    v = json.loads(native(["volume", "inspect", volume]))[0]
    disk = pathlib.Path(v["source"])
    assert v["name"] == volume and v["labels"].get("crewmunk.e4.probe") == cid and v["sizeInBytes"] == 536870912
    assert disk.name == "volume.img" and disk.parent.name == volume and disk.resolve() == disk
    assert not disk.is_symlink() and not disk.parent.is_symlink() and disk.is_file()
    assert disk.stat().st_uid == os.getuid() == disk.parent.stat().st_uid
    os.chmod(disk, 0o600)
    os.chmod(disk.parent, 0o700)
    reg.setdefault("volumeHostFiles", {})[volume] = str(disk)
    (OUT / "RESOURCE_REGISTER.json").write_text(json.dumps(reg, indent=2) + "\n")
    ids = {x["id"]: x["status"] for x in project_native(json.loads(native(["list", "--all", "--format", "json"])), "containers")}
    if cid not in ids:
        native(["create", "--name", cid, "--label", "crewmunk.e4.probe=" + cid,
            "--network", "none", "--no-dns", "--read-only", "--cpus", "2", "--memory", "2G",
            "--mount", "type=volume,source=" + volume + ",target=/state", reg["imageTag"]], 60)
    validate_container(reg, index)
    if ids.get(cid) == "running":
        raise RuntimeError("space already active")
    native(["start", cid], 30)
    return cid

def main():
    reg = json.loads((OUT / "RESOURCE_REGISTER.json").read_text())
    state = pathlib.Path(reg["stateRoot"])
    assert state.name.startswith("crewmunk-e4-sandbox-") and state.stat().st_uid == os.getuid()
    assert stat.S_IMODE(state.stat().st_mode) == 0o700
    relay_state = state.resolve() / "relay-state"
    relay_state.mkdir(mode=0o700, exist_ok=True)
    initial = project_native(json.loads(native(["list", "--all", "--format", "json"])), "containers")
    assert not any(x["status"] == "running" for x in initial)
    hashes = {n: hashlib.sha256((ROOT / "quality/e4" / n).read_bytes()).hexdigest() for n in ["relay.mjs", "budget.mjs"]}
    child = subprocess.Popen(["node", str(ROOT / "quality/e4/sandbox/relay-recipe.mjs"), str(relay_state)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    results = {"inferenceCalls": 0, "realSpendEUR": 0, "relaySources": hashes, "spaces": []}
    active = None
    try:
        assert json.loads(child.stdout.readline(2049)) == {"ready": True}
        for i in range(2):
            active = ensure_space(reg, i)
            started = time.monotonic()
            signal.signal(signal.SIGALRM, lambda *_: (_ for _ in ()).throw(TimeoutError("native window")))
            signal.alarm(300)
            attempt_id = active.removeprefix("crewmunk-e4-sandbox-")
            attempt = rpc(child, {"op": "begin", "id": attempt_id})["attempt"]
            bridge = subprocess.Popen([CLI, "exec", "-i", active, "python3", "/opt/e4/bridge.py"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            receipts, errors = [], []
            worker = None
            record = {"id": active}
            results["spaces"].append(record)
            try:
                assert json.loads(bridge.stdout.readline(2049)) == {"event": "bridge-ready"}
                def forward():
                    try:
                        forward_frames(bridge, attempt["baseUrl"], attempt["capability"], attempt_id, receipts)
                    except Exception as e:
                        errors.append(type(e).__name__)
                worker = threading.Thread(target=forward, daemon=True)
                worker.start()
                script = (ROOT / "quality/e4/sandbox/client_probe.py").read_text()
                observed = json.loads(native(["exec", active, "python3", "-c", script, str(i)], 45))
                record.update({"observed": observed, "frames": receipts})
                assert all(observed.values()) and not errors
                native(["exec", "--detach", active, "python3", "-c",
                    "import sys,time;sys.path.insert(0,'/opt/e4');from agent import drop_agent;drop_agent();time.sleep(240)"])
                record["activeSeconds"] = round(time.monotonic() - started, 3)
            finally:
                bridge.terminate()
                try: bridge.wait(timeout=5)
                except subprocess.TimeoutExpired: bridge.kill(); bridge.wait(timeout=5)
                if worker: worker.join(timeout=2)
                rpc(child, {"op": "finish", "id": attempt_id})
                native(["stop", "--time", "2", active], 20)
                after = project_native(json.loads(native(["list", "--all", "--format", "json"])), "containers")
                assert next(x for x in after if x["id"] == active)["status"] == "stopped"
                record["stoppedWithDescendant"] = True
                active = None
                signal.alarm(0)
        results["upstreamRecipeForwards"] = rpc(child, {"op": "snapshot"})["forwarded"]
        assert results["upstreamRecipeForwards"] == 2
        results["status"] = "AUTHOR_PASS_NON_INFERENCING"
    finally:
        if active:
            native(["stop", "--time", "2", active], 20)
        signal.alarm(0)
        if child.poll() is None:
            try: rpc(child, {"op": "close"})
            finally: child.terminate()
        child.wait(timeout=10)
        (OUT / "BRIDGE_NATIVE_RESULT.json").write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps({"status": results["status"], "spaces": len(results["spaces"]), "upstreamRecipeForwards": 2}))

if __name__ == "__main__":
    main()
