"""Host recipe for one Pi guest run in the no-network VM. Never builds; the image must exist.

  python3 -B quality/pi-go/qualify_pi_go.py --smoke --runtime <staging>
      Offline smoke: a synthetic loopback upstream on the host stands in for the relay.
  python3 -B quality/pi-go/qualify_pi_go.py --relay --runtime <staging>
      Pi-on-Go run: one stdin line {baseUrl, capability, attemptId} from the host relay.
  python3 -B quality/pi-go/qualify_pi_go.py --relay --real-task --runtime <staging>
      R2 real task: also the brief, the exercise bundle and base, and the patch path, from the
      environment (metered_dispatch_recipe.read_real_task); writes candidate-<runId>.patch.

<staging> comes from `node quality/pi-go/pi-go-host.mjs --stage` or runPiGoQualification. It is
mounted read-only at /opt/pi; the guest re-checks both pins inside the VM.
"""
import hashlib
import http.server
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "e4/sandbox")]
from build_pi_image import EVIDENCE, IMAGE  # noqa: E402
from metered_dispatch_recipe import (copy_bundle, pilot_relay, read_pilot_relay, read_real_task,  # noqa: E402
                                     verify_export, write_patch)
from pi_guest import AFTER, REAL_TASK_TOOLS, TARGET, TOOLS, WORK  # noqa: E402
from qualify import CLI, native  # noqa: E402
from qualify_dispatch_recipe import egress_check  # noqa: E402
from qualify_session import cleanup  # noqa: E402

LABEL = "crewmunk.pi-go.probe"
GUEST = HERE / "pi_guest.py"
EXERCISE = HERE.parent / "e4/sandbox/exercise_repo.py"
# The guest's one result line; a real task's carries its patch, at most 64 KiB, as base64.
MAX_GUEST_OUTPUT = 128 * 1024
# Same pins as PI_RUNTIME in quality/pi-go/pi-go-host.mjs.
PI_RUNTIME = {"bundleTreeSha256": "acecd45a5f0a02417e004b76a231712c62dc47093b4bafeb56253a150cc17127",
              "packageJsonSha256": "1b53052f582c9ce50fa7cc4869c1cd96efb6dcd3e311b8af43f49da54003a191"}
# The pinned task lives in pi_guest.py (instruction, seed, target); both modes run it.
CALL = "call_crewmunk_edit_witness"
# The adapter's --tools read,edit, as Pi declares them to the model.
PINNED_TOOLS = list(TOOLS)
WATCH_SECONDS = {"smoke": 15, "relay": 15}
DEADLINE_SECONDS = {"smoke": 120, "relay": 480}
MODEL = "deepseek-v4.1-flash"


def sse(value):
    return b"data: " + json.dumps(value, separators=(",", ":")).encode() + b"\n\n"


def chunk(choices, **extra):
    return {"id": "smoke-1", "object": "chat.completion.chunk", "created": 0, "model": MODEL,
            "choices": choices, **extra}


# The smoke's scripted turns: Pi's edit tool on the witness, then a final stop once the tool
# result comes back. Arguments follow Pi 1.6.1's edit schema (path, edits[oldText, newText]).
EDIT_ARGUMENTS = {"path": f"{WORK}/{TARGET}", "edits": [{"oldText": "    return 17", "newText": "    return 23"}]}
SMOKE_STREAMS = (
    b"".join([
        sse(chunk([{"index": 0, "delta": {"role": "assistant", "tool_calls": [{
            "index": 0, "id": CALL, "type": "function",
            "function": {"name": "edit", "arguments": json.dumps(EDIT_ARGUMENTS)}}]}, "finish_reason": None}])),
        sse(chunk([{"index": 0, "delta": {}, "finish_reason": "tool_calls"}])),
        sse(chunk([], usage={"prompt_tokens": 40, "completion_tokens": 20, "total_tokens": 60})),
        b"data: [DONE]\n\n",
    ]),
    b"".join([
        sse(chunk([{"index": 0, "delta": {"role": "assistant", "content": "done"}, "finish_reason": None}])),
        sse(chunk([{"index": 0, "delta": {}, "finish_reason": "stop"}])),
        sse(chunk([], usage={"prompt_tokens": 70, "completion_tokens": 1, "total_tokens": 71})),
        b"data: [DONE]\n\n",
    ]),
)


def summary(parsed):
    """What the smoke checks of one request; never the prompt or messages themselves."""
    if type(parsed) is not dict:
        return {}
    messages = parsed.get("messages") if type(parsed.get("messages")) is list else []
    tools = parsed.get("tools") if type(parsed.get("tools")) is list else []
    return {"model": parsed.get("model"), "maxTokens": parsed.get("max_tokens"), "stream": parsed.get("stream"),
            "offersEdit": any(type(t) is dict and (t.get("function") or {}).get("name") == "edit" for t in tools),
            "toolResults": [m.get("tool_call_id") for m in messages if type(m) is dict and m.get("role") == "tool"]}


def declared_tools(body):
    try:
        parsed = json.loads(body)
        return [t["function"]["name"] for t in parsed["tools"]]
    except (ValueError, KeyError, TypeError):
        return None


class ToolScreen:
    """Host-bridge screen: records the tools the first request declares, and refuses (403) any
    request declaring other tools before it reaches the relay, so a drift costs no metered call."""

    def __init__(self, tools=TOOLS):
        self.seen = False
        self.first = None
        self.pinned = list(tools)

    def __call__(self, body):
        tools = declared_tools(body)
        if not self.seen:
            self.seen, self.first = True, tools
        return None if tools == self.pinned else 403


class SyntheticUpstream:
    """The smoke's stand-in for the host relay, on host loopback: records and answers each call."""

    def __init__(self, capability):
        seen = self.seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def do_POST(self):
                size = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(min(size, 65536))
                try:
                    parsed = json.loads(body)
                except ValueError:
                    parsed = None
                seen.append({"path": self.path, "authorized": self.headers.get("Authorization") == f"Bearer {capability}",
                             "callId": self.headers.get("x-crewmunk-call-id"), **summary(parsed)})
                if not seen[-1]["authorized"] or self.path != "/v1/chat/completions" or len(seen) > 2:
                    self.send_response(401)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                stream = SMOKE_STREAMS[len(seen) - 1]
                self.wfile.write(b"%x\r\n" % len(stream) + stream + b"\r\n0\r\n\r\n")
                self.close_connection = True

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def create_args(identity, runtime):
    return ["create", "--name", identity, "--label", f"{LABEL}={identity}", "--network", "none",
            "--no-dns", "--read-only", "--cpus", "2", "--memory", "2G",
            "--mount", f"type=volume,source={identity},target=/state",
            "--mount", f"type=bind,source={runtime},target=/opt/pi,readonly", IMAGE]


def guest_config(mode, attempt_id, image_receipt_sha256, task=None):
    return {"mode": mode, "attemptId": attempt_id, "deadlineSeconds": DEADLINE_SECONDS[mode], "watchSeconds": WATCH_SECONDS[mode],
            "imageReceiptPath": "/opt/pi-go/image-receipt.json",
            "imageReceiptSha256": image_receipt_sha256, **PI_RUNTIME, **({"task": task} if task else {})}


def guest_script(config):
    script = f"import json\nCONFIG = json.loads({json.dumps(config)!r})\n"
    if "task" in config:
        # The exercise clone, scope checks and export the E4 guest uses, as a module of this script.
        script += ("import sys, types\nexercise_module = types.ModuleType('exercise_repo')\n"
                   "sys.modules['exercise_repo'] = exercise_module\n"
                   f"exec(compile({EXERCISE.read_bytes()!r}, 'exercise_repo.py', 'exec'), exercise_module.__dict__)\n")
    return script.encode() + GUEST.read_bytes()


GUEST_PASS = {"stateMatched": True, "settled": True, "stopReason": "stop", "framesAfterSettle": 0,
              "cacheWarmEntries": 0, "moduleNotFound": False, "nonBridgeSockets": [], "exitCode": 0}
FILES_PASS = {"worktreeEntriesUnchanged": True, "targetChangedExactly": True, "outsideScopeBytesUnchanged": True,
              "onlyExpectedPathInDiff": True, "gitHeadIndexAndConfigUnchanged": True,
              "targetSha256": hashlib.sha256(AFTER).hexdigest()}


def checks(mode, guest, bridge, attempt_id, declared, upstream=None, real_task=False):
    """Every reason the run does not pass; empty means it passed."""
    failures = [f"guest.{key}" for key, value in GUEST_PASS.items() if guest.get(key) != value]
    if declared != list(REAL_TASK_TOOLS if real_task else TOOLS):
        failures.append("declaredTools")
    if "failure" in guest:
        failures.append(f"guest.failure:{guest['failure']}")
    if not (bridge["allDelivered"] and bridge["guestBridgeRequests"] == bridge["hostBridgeReceipts"]):
        failures.append("bridge")
    if real_task:
        # The scope checks named their refusal; the host re-checks the export itself (main).
        failures += [f"guest.{guest[key]}" for key in ("scopeRefused", "exportFailure") if key in guest]
        if type(guest.get("candidate")) is not dict:
            failures.append("candidate")
        return failures
    files = guest.get("files") if type(guest.get("files")) is dict else {}
    failures += [f"files.{key}" for key, value in FILES_PASS.items() if files.get(key) != value]
    if mode == "smoke":
        call = lambda n, results: {"path": "/v1/chat/completions", "authorized": True,  # noqa: E731
                                   "callId": str(uuid.uuid5(uuid.UUID(attempt_id), str(n))), "model": MODEL,
                                   "maxTokens": 512, "stream": True, "offersEdit": True, "toolResults": results}
        # The edit call, then the turn carrying its tool result: any other call is a retry or a warm.
        if upstream != [call(1, []), call(2, [CALL])] or bridge["guestBridgeRequests"] != 2:
            failures.append("upstream")
    return failures


def space(identity, runtime, image_digest):
    label = f"{LABEL}={identity}"
    native(["volume", "create", "--label", label, "-s", "512M", identity])
    volume = json.loads(native(["volume", "inspect", identity]))[0]
    assert volume["name"] == identity and volume["labels"][LABEL] == identity
    disk = Path(volume["source"])
    assert disk.name == "volume.img" and disk.parent.name == identity and disk.resolve() == disk
    assert disk.is_file() and disk.stat().st_uid == disk.parent.stat().st_uid == os.getuid()
    disk.chmod(0o600)
    disk.parent.chmod(0o700)
    native(create_args(identity, runtime), timeout=45)
    config = json.loads(native(["inspect", identity]))[0]["configuration"]
    assert config["labels"].get(LABEL) == identity and config["readOnly"] and not config["networks"]
    assert config["image"]["descriptor"]["digest"] == image_digest
    assert config["initProcess"]["arguments"] == ["/opt/e4/entrypoint.py"]
    assert sorted(m["destination"] for m in config["mounts"]) == ["/opt/pi", "/state"]
    assert not config["publishedPorts"] and not config["publishedSockets"]
    native(["start", identity])
    active = json.loads(native(["inspect", identity]))[0]
    assert active["status"] == "running" and not active["networks"]
    return [m for m in config["mounts"] if m["destination"] == "/opt/pi"][0]


def exercise(identity, mode, relay, image_receipt_sha256, real_task=None):
    egress = {"beforeCalls": egress_check(identity)}
    if real_task:
        copy_bundle(identity, real_task["bundle"])
    task = real_task and {"brief": real_task["brief"], "base": real_task["base"]}
    config = guest_config(mode, relay["attemptId"], image_receipt_sha256, task)
    screen = ToolScreen(REAL_TASK_TOOLS if real_task else TOOLS)
    with pilot_relay(identity, relay, placeholder=True, screen=screen) as finish:
        run = subprocess.run([CLI, "exec", "-i", identity, "python3", "-I", "-"], input=guest_script(config),
                             capture_output=True, timeout=config["deadlineSeconds"] + 60)
        assert run.returncode == 0 and len(run.stdout) <= MAX_GUEST_OUTPUT, "guest command refused"
        guest = json.loads(run.stdout)
        bridge = finish()
    egress["afterCalls"] = egress_check(identity)
    return guest, bridge, egress, screen.first


def main(argv, stdin):
    real_task_mode = argv[:2] == ["--relay", "--real-task"]
    if real_task_mode:
        argv = [argv[0], *argv[2:]]
    if len(argv) != 3 or argv[0] not in ("--smoke", "--relay") or argv[1] != "--runtime" or not __debug__:
        raise SystemExit(__doc__)
    mode, runtime = argv[0][2:], argv[2]
    if not os.path.isabs(runtime) or not os.path.isdir(runtime) or os.path.realpath(runtime) != runtime:
        raise SystemExit("runtime staging must be an absolute real directory")
    receipt = json.loads(EVIDENCE.read_text())
    images = json.loads(native(["image", "list", "--format", "json"]))
    assert any(i["reference"] == IMAGE and i["descriptor"]["digest"] == receipt["imageIndexDigest"]
               for i in images), "Pi image differs from its build receipt"
    upstream = None
    if mode == "smoke":
        capability = secrets.token_urlsafe(32)
        upstream = SyntheticUpstream(capability)
        relay = {"baseUrl": upstream.base_url, "capability": capability, "attemptId": str(uuid.uuid4())}
    else:
        relay = read_pilot_relay(stdin)
    real_task = read_real_task(os.environ) if real_task_mode else None
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", relay["capability"])
    identity = "crewmunk-pi-go-" + uuid.uuid4().hex[:12]
    created = False
    try:
        created = True
        mount = space(identity, runtime, receipt["imageIndexDigest"])
        guest, bridge, egress, declared = exercise(identity, mode, relay, receipt["imageReceiptSha256"], real_task)
    finally:
        if upstream:
            upstream.close()
        cleanup(identity, created, created, label=LABEL)
    failures = checks(mode, guest, bridge, relay["attemptId"], declared, upstream.seen if upstream else None,
                      bool(real_task))
    # The patch never reaches stdout: checked here, it becomes this run's candidate-<runId>.patch.
    export = {key: guest.pop(key) for key in ("candidate", "patchBase64") if key in guest}
    candidate = None
    if real_task and not failures:
        try:
            candidate, patch = verify_export(export, real_task["base"], real_task["bundle"])
            write_patch(real_task["patch"], patch)
        except (AssertionError, OSError):
            failures.append("candidate export")
            candidate = None
    result = {
        "format": "crewmunk-pi-go-run-v1", "mode": mode, "countsTowardE4": False,
        "imageIndexDigest": receipt["imageIndexDigest"], "runtime": PI_RUNTIME, "runtimeMount": mount,
        "guest": guest, "guestEgress": egress, "declaredTools": declared,
        "guestBridgeRequests": bridge["guestBridgeRequests"], "hostBridgeReceipts": bridge["hostBridgeReceipts"],
        "upstreamCalls": len(upstream.seen) if upstream else None,
        "sourceSha256": {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in (
            Path(__file__), GUEST, HERE.parent / "e4/sandbox/bridge.py", HERE.parent / "e4/sandbox/host_bridge.py",
            EXERCISE)},
        "failures": failures, "passed": not failures, "ownedResourcesRemoved": True,
        **({"realTask": True, "candidate": candidate} if real_task else {}),
    }
    print(json.dumps(result), flush=True)
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin.buffer))
