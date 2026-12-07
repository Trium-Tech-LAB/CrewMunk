"""Host-owned loopback relay for the isolated, synthetic edit dialogue."""
import base64
import hashlib
import http.client
import io
import json
import os
import re
import stat
import subprocess
import uuid
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic
from types import SimpleNamespace

from dispatch_recipe_probe import PILOT_CALL_SECONDS
from exercise_repo import BRIEF_BYTES, BUNDLE, MAX_FILES, MAX_PATCH_BYTES, applied_changes, check_changes, git
from host_bridge import forward_frames
from qualify_control import expect_eof, read_frame
from qualify_edit_probe import TARGET, fixture
from qualify_session import CLI
from qualify_wire_probe import MODEL, PROMPT

HERE = Path(__file__).resolve().parent
BRIDGE = HERE / "bridge.py"
RELAY = HERE / "relay-recipe.mjs"
AUTHORIZATION = "Bearer recipe-public-synthetic-no-provider"
RECIPE_RESERVATION = 100000
SHARED_RECIPE_RESERVATION = 1250000
PIPE = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
USAGE = {
    "model": "deepseek-v4.1-flash", "promptTokens": 4, "completionTokens": 2,
    "costUsd": 0, "listCostUsd": 0.002, "allowanceUsd": 0.003, "billingSource": "go",
}


def stop_child(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=5)


def check_ledger(ledger, attempt_id, forwarded, fingerprints, *, previous=None,
                 reservation=RECIPE_RESERVATION):
    assert [(r["id"], r["status"], r.get("delivery")) for r in forwarded] == [
        (1, 200, "complete"), (2, 200, "complete"),
    ], "metered bridge delivery"
    assert len(set(fingerprints)) == 2, "metered request fingerprints"
    attempts, calls = ledger["attempts"], ledger["calls"]
    prior_attempts = previous["attempts"] if previous else []
    prior_calls = previous["calls"] if previous else []
    prior_reserved = previous["reservedMicros"] if previous else 0
    assert ledger["format"] == "e4-qualification-budget-v2"
    assert ledger["reservedMicros"] == prior_reserved + 2 * reservation
    assert attempts[:-1] == prior_attempts
    assert attempts[-1]["id"] == attempt_id and attempts[-1]["status"] == "finished"
    assert calls[:-2] == prior_calls, "metered history changed"
    current = calls[-2:]
    assert [c["requestKey"] for c in current] == [
        str(uuid.uuid5(uuid.UUID(attempt_id), str(i))) for i in (1, 2)
    ], "metered call identity"
    assert [c["fingerprint"] for c in current] == fingerprints
    assert all(c["attemptId"] == attempt_id and c["reservedMicros"] == reservation
               and c["status"] == "completed" and c["goUsage"] == USAGE for c in current)
    return {"scope": "native-session", "requestSha256": fingerprints, "calls": 2,
            "reservedRecipeMicros": 2 * reservation, "syntheticUsage": [c["goUsage"] for c in current]}


def read_private(file, maximum):
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as private:
        meta = os.fstat(private.fileno())
        assert (stat.S_ISREG(meta.st_mode) and stat.S_IMODE(meta.st_mode) == 0o600
                and meta.st_uid == os.getuid() and meta.st_nlink == 1 and meta.st_size <= maximum)
        raw = private.read(maximum + 1)
    assert len(raw) <= maximum
    return raw


def check_refusal(attempt, capability, expected_status, expected_code):
    body = json.dumps({"model": MODEL, "stream": True, "stream_options": {"include_usage": True},
                       "max_tokens": 64, "messages": [{"role": "user", "content": PROMPT}]}).encode()
    frame = json.dumps({"id": 3, "body": base64.b64encode(body).decode()}).encode() + b"\n"
    pipe = SimpleNamespace(stdout=io.BytesIO(frame), stdin=io.BytesIO())
    forwarded = []
    forward_frames(pipe, attempt["baseUrl"], capability, attempt["id"], forwarded)
    assert len(forwarded) == 1 and forwarded[0]["status"] == expected_status, "metered refusal status"
    response = json.loads(pipe.stdin.getvalue())
    assert json.loads(base64.b64decode(response["body"], validate=True)) == {
        "error": {"code": expected_code},
    }, "metered refusal code"


PILOT_BASE_URL = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1")


def read_pilot_relay(stream):
    """The host hands over the pilot relay on a pipe, never in argv, the environment or a file."""
    raw = stream.readline(513)
    if len(raw) > 512 or not raw.endswith(b"\n"):
        raise ValueError("pilot relay frame")
    value = json.loads(raw)
    port = type(value) is dict and type(value.get("baseUrl")) is str and PILOT_BASE_URL.fullmatch(value["baseUrl"])
    if (not port or int(port[1]) > 65535 or set(value) != {"baseUrl", "capability", "attemptId"}
            or type(value["capability"]) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value["capability"])
            or type(value["attemptId"]) is not str
            or not re.fullmatch(r"[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}", value["attemptId"])):
        raise ValueError("pilot relay frame")
    return value


# R2 real task (E9_PATH_PLAN.md 2.2): the drive names the admitted brief, the exercise bundle and
# base, and the patch file of this run in the recipe's environment; the relay stays on the pipe.
REAL_TASK_ENV = ("CREWMUNK_TASK_BRIEF", "CREWMUNK_EXERCISE_BUNDLE", "CREWMUNK_EXERCISE_BASE",
                 "CREWMUNK_CANDIDATE_PATCH")
MAX_BUNDLE_BYTES = 64 * 1024 * 1024
CANDIDATE_KEYS = {"baseSha", "diffSha256", "files", "bytes"}
# Run in the guest as the agent: the bundle lands once in its own volume, never on a mount.
BUNDLE_COPY = ("import os, sys; sys.path.insert(0, '/opt/e4'); from agent import drop_agent; drop_agent(); "
               f"data = sys.stdin.buffer.read({MAX_BUNDLE_BYTES + 1}); assert len(data) <= {MAX_BUNDLE_BYTES}; "
               f"fd = os.open({BUNDLE!r}, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600); "
               "out = os.fdopen(fd, 'wb'); out.write(data); out.flush(); os.fsync(fd); out.close()")


def read_real_task(environ):
    """The real-task inputs, each checked: a bounded brief, a 40-hex base, the private bundle's
    bytes and a patch path that does not exist yet. Anything else is a ValueError."""
    try:
        brief, bundle, base, patch = (environ[name] for name in REAL_TASK_ENV)
        assert brief.strip() and len(brief.encode()) <= BRIEF_BYTES
        assert re.fullmatch(r"[0-9a-f]{40}", base)
        assert os.path.isabs(bundle) and os.path.isabs(patch)
        assert os.path.isdir(os.path.dirname(patch)) and not os.path.lexists(patch)
        with os.fdopen(os.open(bundle, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as private:
            meta = os.fstat(private.fileno())
            assert (stat.S_ISREG(meta.st_mode) and stat.S_IMODE(meta.st_mode) in (0o600, 0o400)
                    and meta.st_uid == os.getuid() and meta.st_nlink == 1 and meta.st_size <= MAX_BUNDLE_BYTES)
            data = private.read(MAX_BUNDLE_BYTES + 1)
        assert 0 < len(data) <= MAX_BUNDLE_BYTES
    except (KeyError, AssertionError, OSError, UnicodeError) as error:
        raise ValueError("real task inputs") from error
    return {"brief": brief, "base": base, "bundle": data, "patch": patch}


def copy_bundle(identity, data):
    """The exercise bundle into the running guest's volume, written once by the agent."""
    result = subprocess.run([CLI, "exec", "-i", identity, "python3", "-I", "-c", BUNDLE_COPY], input=data,
                            capture_output=True, timeout=60)
    assert result.returncode == 0 and not result.stdout, "exercise bundle copy"


def verify_export(line, base, bundle):
    """The guest's export line, re-checked on the host: the patch's own digest, size and file
    count, on the base this run was given, and what git makes of it on that base, in the
    exercise bundle's objects, under the guest's scope rules (R2 review S1). Returns
    (candidate, patch)."""
    candidate = line.get("candidate") if type(line) is dict else None
    try:
        assert set(line) == {"candidate", "patchBase64"} and type(candidate) is dict
        assert set(candidate) == CANDIDATE_KEYS and candidate["baseSha"] == base
        patch = base64.b64decode(line["patchBase64"], validate=True)
        assert 1 <= len(patch) <= MAX_PATCH_BYTES and candidate["bytes"] == len(patch)
        assert candidate["diffSha256"] == hashlib.sha256(patch).hexdigest()
        files = len(re.findall(rb"^diff --git ", patch, re.MULTILINE))
        assert 1 <= files <= MAX_FILES and candidate["files"] == files
        with TemporaryDirectory(prefix="crewmunk-verify-") as directory:
            repo = os.path.join(directory, "repo.git")
            os.mkdir(repo, 0o700)
            Path(directory, "exercise.bundle").write_bytes(bundle)
            git(repo, "init", "-q", "--bare", "--template=", ".")
            git(repo, "bundle", "unbundle", os.path.join(directory, "exercise.bundle"))
            check_changes(applied_changes(repo, os.path.join(repo, "objects"), base, patch))
    except (AssertionError, TypeError, ValueError, OSError, subprocess.SubprocessError) as error:
        raise AssertionError("candidate export") from error
    return candidate, patch


def write_patch(path, patch):
    """candidate-<runId>.patch: written once, private, synced."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as out:
        out.write(patch)
        out.flush()
        os.fsync(fd)


def pilot_reconciliation(receipts):
    # The guest bridge numbers its requests: a gap is a request without a host-bridge receipt.
    return {"guestBridgeRequests": max((r["id"] for r in receipts), default=0),
            "hostBridgeReceipts": len(receipts),
            "allDelivered": all(r["status"] == 200 and r.get("delivery") == "complete" for r in receipts)}


def pilot_bridge_script(placeholder=False):
    # Placeholder mode is for Pi (the Pi-on-Go lot); OpenCode sends no Authorization header.
    argv = ["bridge.py", "--stream", "--uncredentialed", "--pilot", *(["--placeholder-auth"] if placeholder else [])]
    return ("import sys; sys.path.insert(0, '/opt/e4'); "
            f"sys.argv = {argv!r}; "
            f"exec(compile({BRIDGE.read_bytes()!r}, 'bridge.py', 'exec'))")


@contextmanager
def pilot_relay(identity, relay, guest_command=None, cwd=None, placeholder=False, screen=None):
    """Pilot: the host's goPilot relay replaces relay-recipe.mjs and the synthetic upstream."""
    receipts, errors = [], []
    idle, closing = Event(), Event()
    idle.set()
    script = pilot_bridge_script(placeholder)
    command = guest_command or [CLI, "exec", "-i", identity, "python3", "-I", "-c", script]

    def gate(body):
        # Once the run ends no request starts; a refused one never reaches the relay.
        return 422 if closing.is_set() else screen(body) if screen else None

    def drain():
        # A relay call cut mid-stream is recorded unknown and closes the lot: let it complete first.
        closing.set()
        deadline = monotonic() + PILOT_CALL_SECONDS
        while worker is not None and worker.is_alive() and not idle.wait(0.5) and monotonic() < deadline:
            pass

    with subprocess.Popen(command, cwd=cwd, **PIPE) as bridge:
        worker = None
        try:
            greeting = bytearray()
            assert read_frame(bridge, greeting, timeout=5, max_payload=2048) == {
                "event": "bridge-ready",
            } and not greeting, "pilot bridge readiness"

            def forward():
                try:
                    forward_frames(bridge, relay["baseUrl"], relay["capability"], relay["attemptId"],
                                   receipts, pilot=True, screen=gate, idle=idle)
                except (OSError, ValueError, RuntimeError, http.client.HTTPException) as error:
                    errors.append(type(error).__name__)

            worker = Thread(target=forward, daemon=True)
            worker.start()

            def finish():
                drain()
                stop_child(bridge)
                worker.join(timeout=5)
                assert not worker.is_alive() and not errors, "pilot bridge failed"
                return pilot_reconciliation(receipts)

            yield finish
        finally:
            drain()
            stop_child(bridge)
            if worker is not None:
                worker.join(timeout=5)


@contextmanager
def metered_session(state, attempt_id, phase=None):
    assert phase in (None, "first", "second")
    meta = state.lstat()
    assert (state.resolve() == state and stat.S_ISDIR(meta.st_mode) and
            stat.S_IMODE(meta.st_mode) == 0o700 and meta.st_uid == os.getuid()), "private relay root"
    budget_path = state / "budget.json"
    capability_path = state / "previous-recipe-capability"
    previous_raw = previous = previous_key = None
    if phase == "second":
        previous_raw = read_private(budget_path, 32768)
        previous = json.loads(previous_raw)
        assert previous.get("probeMarkerSha256") is None
        assert previous["reservedMicros"] == 2 * SHARED_RECIPE_RESERVATION
        assert len(previous["attempts"]) == 1 and len(previous["calls"]) == 2
        old_attempt = previous["attempts"][0]
        assert old_attempt["status"] == "finished" and old_attempt["id"] != attempt_id
        previous_key = read_private(capability_path, 43).decode("ascii")
        assert re.fullmatch(r"[A-Za-z0-9_-]{43}", previous_key)
        capability_path.unlink()
    elif phase == "first":
        assert not budget_path.exists() and not capability_path.exists(), "shared budget already started"
    reservation = SHARED_RECIPE_RESERVATION if phase else RECIPE_RESERVATION
    observed = dict(postRequests=0, refusedRequests=0, responsesStarted=0, framesWritten=0)
    mode = "--shared-edit-upstream" if phase else "--edit-upstream"
    with fixture(observed, TARGET, metered=(attempt_id, AUTHORIZATION)) as port:
        with subprocess.Popen(["node", str(RELAY), str(state), mode, str(port)],
                              env={"PATH": os.environ["PATH"]}, **PIPE) as relay:
            buffered = bytearray()

            def command(operation):
                relay.stdin.write(json.dumps({"op": operation, "id": attempt_id}).encode() + b"\n")
                answer = read_frame(relay, buffered, timeout=5, max_payload=2048)
                assert answer.get("ok") is True, "metered relay control refused"
                return answer

            try:
                assert read_frame(relay, buffered, timeout=5, max_payload=2048) == {"ready": True}
                attempt = command("begin")["attempt"]
                assert attempt["id"] == attempt_id
                if previous_key is not None:
                    opened_raw = read_private(budget_path, 32768)
                    opened = json.loads(opened_raw)
                    assert opened["attempts"][:-1] == previous["attempts"] and opened["calls"] == previous["calls"]
                    assert opened["reservedMicros"] == previous["reservedMicros"], "metered reopening"
                    assert attempt["capability"] != previous_key, "metered capability did not rotate"
                    check_refusal(attempt, previous_key, 401, "UNAUTHORIZED")
                    assert observed["postRequests"] == 0 and read_private(budget_path, 32768) == opened_raw

                def finish(forwarded, fingerprints):
                    assert observed["postRequests"] == observed["responsesStarted"] == 2
                    assert observed["refusedRequests"] == 0 and observed["maxTokens"] == 64
                    assert observed["secondRequestCorrelatedToEditResult"]
                    if phase == "second":
                        before_refusal = read_private(budget_path, 32768)
                        check_refusal(attempt, attempt["capability"], 429, "BUDGET_LIMIT")
                        assert observed["postRequests"] == 2, "budget overflow reached fixture"
                        assert read_private(budget_path, 32768) == before_refusal, "refusal changed budget"
                    command("finish")
                    command("close")
                    relay.stdin.close()
                    assert relay.wait(timeout=5) == 0, "metered relay shutdown"
                    expect_eof(relay.stdout, buffered)
                    raw = read_private(budget_path, 32768)
                    ledger = json.loads(raw)
                    proof = check_ledger(ledger, attempt_id, forwarded, fingerprints,
                                         previous=previous, reservation=reservation)
                    if phase == "first":
                        # A synthetic relay capability survives only until the second local process reads it.
                        with os.fdopen(os.open(capability_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                              0o600), "wb") as private:
                            private.write(attempt["capability"].encode("ascii"))
                    if phase:
                        assert ledger.get("probeMarkerSha256") is None
                        proof.update(cumulativeCalls=len(ledger["calls"]),
                                     cumulativeReservedRecipeMicros=ledger["reservedMicros"],
                                     probeCounted=False)
                    if phase == "second":
                        proof.update(previousBudgetSha256=hashlib.sha256(previous_raw).hexdigest(),
                                     previousCapabilityRejected=True, previousUsagePreserved=True,
                                     budgetLimitRefusedBeforeUpstream=True)
                    return {
                        **proof, "durableBudgetSha256": hashlib.sha256(raw).hexdigest(),
                        "upstreamEditResultCorrelated": True, "fixtureLocation": "host-loopback",
                    }

                yield attempt, finish
            finally:
                stop_child(relay)


@contextmanager
def edit_relay(identity, session_id, shared_state=None, phase=None):
    attempt_id = session_id.removeprefix("ses_")
    assert session_id == f"ses_{uuid.UUID(attempt_id)}", "invalid metered session"
    assert (shared_state is None) == (phase is None)
    receipts, fingerprints, errors = [], [], []
    @contextmanager
    def state_root():
        if shared_state is not None:
            yield shared_state
        else:
            with TemporaryDirectory(prefix="crewmunk-e4-edit-relay-") as root:
                yield Path(root).resolve()

    with state_root() as root, metered_session(root, attempt_id, phase) as (attempt, verify):
        script = ("import sys; sys.path.insert(0, '/opt/e4'); "
                  "sys.argv = ['bridge.py', '--stream', '--uncredentialed']; "
                  f"exec(compile({BRIDGE.read_bytes()!r}, 'bridge.py', 'exec'))")
        with subprocess.Popen([CLI, "exec", "-i", identity, "python3", "-I", "-c", script], **PIPE) as bridge:
            worker = None
            try:
                greeting = bytearray()
                assert read_frame(bridge, greeting, timeout=5, max_payload=2048) == {
                    "event": "bridge-ready",
                } and not greeting, "metered bridge readiness"

                def forward():
                    try:
                        forward_frames(
                            bridge, attempt["baseUrl"], attempt["capability"], attempt_id,
                            receipts, fingerprints=fingerprints,
                        )
                    except (OSError, ValueError, RuntimeError, http.client.HTTPException) as error:
                        errors.append(type(error).__name__)

                worker = Thread(target=forward, daemon=True)
                worker.start()

                def finish():
                    stop_child(bridge)
                    worker.join(timeout=5)
                    assert not worker.is_alive() and not errors, "metered bridge failed"
                    return {**verify(receipts, fingerprints), "guestRequestsUncredentialed": True}

                yield finish
            finally:
                stop_child(bridge)
                if worker is not None:
                    worker.join(timeout=5)
