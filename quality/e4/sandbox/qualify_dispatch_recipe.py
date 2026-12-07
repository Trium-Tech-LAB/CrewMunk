"""Exercise the durable recipe using the pinned guest, stdio and a fixed loopback bridge."""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import sys
import uuid
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
from time import monotonic

from dispatch_recipe_probe import (PILOT_CALL_SECONDS, PILOT_DIALOGUE_SECONDS, REAL_TASK_DIALOGUE_SECONDS,
                                   REAL_TASK_TRANSCRIPT_BYTES, STAGES, native_path, prompt_identity)
from metered_dispatch_recipe import (copy_bundle, edit_relay, pilot_relay, read_pilot_relay, read_real_task,
                                     verify_export, write_patch)
from qualify_control import expect_eof, read_frame
from qualify_edit import PROBE as EDIT_PROBE, edit_profile, pilot_profile, real_task_profile
from qualify_edit_handoff import RECEIVER, unique_object, verify_handoff
import qualify_session
from qualify_session import CLI, SOURCE
from qualify_wire import PROFILE, PROBE as WIRE_PROBE

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CONTROL = HERE / "control_probe.py"
EXERCISE = HERE / "exercise_repo.py"
PROBES = HERE / "probes.py"
EGRESS_FLAGS = ("onlyLoopback", "noIPv4Route", "dnsUDPDenied")
DIRECT_DESTINATIONS = ("internet4", "lan", "host", "metadata", "internet6", "dnsTCP")
GUEST = HERE / "dispatch_recipe_probe.py"
WORKER = HERE / "dispatch-broker-recipe.mjs"
QUEUE_TEST = ROOT / "quality/e3/worker.integration.test.ts"
QUEUE_RESULT_PREFIX = b"CREWMUNK_NATIVE_QUEUE_RECEIPT="
# A pilot run's calls: half the lot's 18 (budget.mjs, after the probe), so the second run keeps room.
PILOT_MAX_CALLS = 9
# R2 real task: one e9 re-qualification attempt's calls (E9_PATH_PLAN.md 2.6 (a)), all in one run.
REAL_TASK_MAX_CALLS = 18
# The guest reports after the dialogue, or after interrupting it at its deadline and letting the
# call in flight settle, then restarts OpenCode (20 s) and checks the repository.
PILOT_RESTART_SECONDS = PILOT_DIALOGUE_SECONDS + PILOT_CALL_SECONDS + 30
REAL_TASK_RESTART_SECONDS = REAL_TASK_DIALOGUE_SECONDS + PILOT_CALL_SECONDS + 30
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"


class CallBound:
    """The run's call bound, applied before the relay: a refused request is never sent or billed."""

    def __init__(self, limit):
        self.limit, self.requests = limit, 0

    def __call__(self, _body):
        self.requests += 1
        # 422 is final for the model client: no retry reaches the bridge again.
        return 422 if self.requests > self.limit else None

    @property
    def exceeded(self):
        return self.requests > self.limit


def named_failure(stage, result):
    """A guest that fails a frame answers it with its own check's name: the failure keeps it."""
    if isinstance(result, dict) and type(result.get("pilotFailure")) is str:
        return f"pilot {stage}: {result['pilotFailure'][:120]}"
    return None


def egress_failures(result):
    failures = [flag for flag in EGRESS_FLAGS if result.get(flag) is not True]
    direct = result.get("directDenied")
    if type(direct) is not dict:
        return [*failures, "directDenied"]
    return failures + [f"directDenied.{name}" for name in DIRECT_DESTINATIONS if direct.get(name) is not True]


def egress_check(identity):
    """Network-only probes in the running guest; no write, so they can run before and after calls."""
    script = ("import json, sys, types; sys.path.insert(0, '/opt/e4'); "
              "m = types.ModuleType('probes'); "
              f"exec(compile({PROBES.read_bytes()!r}, 'probes.py', 'exec'), m.__dict__); "
              "m.drop_agent(); print(json.dumps(m.egress()))")
    result = subprocess.run([CLI, "exec", "-i", identity, "python3", "-I", "-c", script],
                            capture_output=True, timeout=30)
    assert result.returncode == 0 and len(result.stdout) <= 4096, "egress probe"
    observed = json.loads(result.stdout)
    assert egress_failures(observed) == [], f"guest egress {egress_failures(observed)}"
    return observed


def guest_code(binary_sha256, isolation_phase=None, git_handoff=False, metered=False, pilot=False,
               real_task=False):
    sources = {
        path.name: path.read_bytes() for path in (SOURCE, CONTROL, WIRE_PROBE, EDIT_PROBE, EXERCISE, GUEST, PROFILE)
    }
    profile = (real_task_profile if real_task else pilot_profile if pilot else edit_profile)(sources[PROFILE.name])
    parts = ["import sys, types; sys.path.insert(0, '/opt/e4')"]
    for path in (SOURCE, CONTROL, WIRE_PROBE, EDIT_PROBE, EXERCISE, GUEST):
        module = path.stem
        parts.append(f"m = types.ModuleType({module!r}); sys.modules[{module!r}] = m")
        parts.append(f"exec(compile({sources[path.name]!r}, {path.name!r}, 'exec'), m.__dict__)")
    parts.append(f"m.guest({binary_sha256!r}, {profile!r}, {isolation_phase!r}, {git_handoff!r}, {metered!r}, "
                 f"{pilot!r}, {real_task!r})")
    return "\n".join(parts), {
        "sourceSha256": {name: hashlib.sha256(data).hexdigest() for name, data in sources.items()},
        "appliedRecipeProfileSha256": hashlib.sha256(profile.encode()).hexdigest(),
    }


def worker_command(port, password, queue_context, isolation_phase=None, metered_pair=False, pilot_run_id=None,
                   real_task=False):
    if queue_context is None or pilot_run_id:
        # R2: --real-task selects the worker's real-task-edit-v1 policy.
        command = ["node", str(WORKER), *(["--real-task"] if real_task else [])]
        env = {"CREWMUNK_DISPATCH_RECIPE_PORT": str(port),
               "CREWMUNK_DISPATCH_RECIPE_PASSWORD": password}
        # Pilot: the server already admitted the run; the native capsule is that run, never a
        # second run of a disposable PG18 bench.
        if pilot_run_id:
            env["CREWMUNK_DISPATCH_RECIPE_ATTEMPT_ID"] = pilot_run_id
    else:
        command = ["node", str(ROOT / "node_modules/vitest/vitest.mjs"), "run", "--config",
                   "quality/e3/worker.vitest.config.ts", "-t", "E4-FILE-NATIF-01", "--no-color"]
        env = {"CREWMUNK_E4_QUEUE_RECIPE_PORT": str(port),
               "CREWMUNK_E4_QUEUE_RECIPE_PASSWORD": password,
               "CREWMUNK_E3_CONTEXT_PATH": queue_context}
        if isolation_phase:
            env["CREWMUNK_E4_QUEUE_ISOLATION_PHASE"] = isolation_phase
        if metered_pair:
            env["CREWMUNK_E4_QUEUE_METERED_PAIR"] = "1"
    return command, env


def run_worker(port, password, queue_context, isolation_phase=None, metered_pair=False, pilot_run_id=None,
               restarted=None, real_task=False):
    command, env = worker_command(port, password, queue_context, isolation_phase, metered_pair, pilot_run_id,
                                  real_task)
    restart_seconds = REAL_TASK_RESTART_SECONDS if real_task else PILOT_RESTART_SECONDS
    env = {"PATH": os.environ["PATH"], **env}
    if not pilot_run_id:
        return subprocess.run(command, cwd=ROOT, env=env, capture_output=True, timeout=45)
    # A real dialogue outlasts the broker's 10 s request: the recipe resumes the lost ACK on a stdin
    # line, written once the guest restarted, or on EOF if it did not.
    with subprocess.Popen(command, cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, bufsize=0) as worker:
        try:
            deadline = monotonic() + restart_seconds + 30
            while True:
                try:
                    ok = restarted.get(timeout=0.5)
                    break
                except Empty:
                    if worker.poll() is not None or monotonic() > deadline:
                        ok = False
                        break
            if ok:
                worker.stdin.write(b"\n")
            stdout, stderr = worker.communicate(timeout=45)
        except BaseException:
            worker.kill()
            raise
    return subprocess.CompletedProcess(command, worker.returncode, stdout, stderr)


def worker_receipt(stdout, queue_context, isolation_phase=None, pilot_run_id=None):
    if pilot_run_id:
        assert len(stdout) <= 4096
        result = json.loads(stdout)
        assert type(result) is dict and result.get("attemptId") == pilot_run_id, "pilot run identity"
        return {"pilotRun": result}
    if queue_context is None:
        assert len(stdout) <= 4096
        return json.loads(stdout)
    assert len(stdout) <= 65536
    frames = [line.removeprefix(QUEUE_RESULT_PREFIX) for line in stdout.splitlines()
              if line.startswith(QUEUE_RESULT_PREFIX)]
    assert len(frames) == 1 and len(frames[0]) <= 512, "missing queue receipt"
    result = json.loads(frames[0])
    expected = {"sameRunAcrossAdmissionJobAndBothIntents": True, "crossCapsuleRefused": True,
                "simulationReceiptOnly": True, "queueRetries": 0}
    if isolation_phase == "first":
        expected["isolation"] = {"phase": "first", "firstHandoffRecorded": True}
    if isolation_phase == "second":
        expected["isolation"] = {
            "phase": "second", "distinctRunSessionAndCapsule": True, "foreignIntentReadRefused": True,
            "previousQueueJobAndReceiptUnchanged": True,
        }
    assert result == expected, "invalid queue receipt"
    return {"workflowQueue": result}


def read_queue_handoff(queue_context, phase="first"):
    assert phase in ("first", "second")
    file = Path(queue_context).parent / f"native-queue-{phase}.json"
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handoff:
        meta = os.fstat(handoff.fileno())
        assert (stat.S_ISREG(meta.st_mode) and stat.S_IMODE(meta.st_mode) == 0o600
                and meta.st_uid == os.getuid() and meta.st_nlink == 1 and meta.st_size <= 4096), "private handoff"
        raw = handoff.read(4097)
    assert len(raw) <= 4096, "handoff size"
    return json.loads(raw, object_pairs_hook=unique_object)


def write_pilot_handoff(queue_context, run_id, session_id):
    """The first pilot run records its own session for the second run's isolation check."""
    file = Path(queue_context).parent / "native-queue-first.json"
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as handoff:
        handoff.write(json.dumps({"runId": run_id, "sessionId": session_id}).encode())
        handoff.flush()
        os.fsync(handoff.fileno())


def handoff_session(queue_context):
    session = read_queue_handoff(queue_context)["sessionId"]
    assert re.fullmatch(r"ses_[a-f0-9-]{36}", session), "handoff session identity"
    return session


def queue_identity(handoff, session_id, prompt_id):
    assert type(handoff) is dict, "queue candidate identity"
    run_id, capsule_id = handoff.get("runId"), handoff.get("capsuleId")
    receipt_sha256 = handoff.get("receiptHash")
    assert (type(session_id) is str and re.fullmatch("ses_" + UUID, session_id)
            and handoff.get("sessionId") == session_id
            and handoff.get("promptId") == prompt_id == prompt_identity(session_id)
            and all(type(identifier) is str and re.fullmatch(UUID, identifier)
                    for identifier in (run_id, capsule_id))
            and type(receipt_sha256) is str and re.fullmatch(r"[a-f0-9]{64}", receipt_sha256)), "queue candidate identity"
    return [run_id, capsule_id, session_id, prompt_id, receipt_sha256]


def verify_queue_candidate(handoff, export, session_id, prompt_id):
    assert (type(export) is dict and set(export) == {"sessionId", "promptId", "artifact"}
            and export["sessionId"] == session_id and export["promptId"] == prompt_id), "queue candidate identity"
    identity = queue_identity(handoff, session_id, prompt_id)
    candidate = verify_handoff(export["artifact"])
    binding = ["e4-queue-candidate/v1", *identity,
               candidate["baseSha"], candidate["candidateSha"], candidate["diffSha256"]]
    return {"candidate": candidate, "queueReceiptSha256": identity[-1],
            "bindingSha256": hashlib.sha256(json.dumps(binding, separators=(",", ":")).encode()).hexdigest()}


def exercise(identity, binary_sha256, queue_context=None, isolation_phase=None, git_handoff=False,
             metered=False, metered_pair=False, pilot=None, real_task=None):
    assert not real_task or pilot, "a real task runs on the pilot relay"
    assert not git_handoff or (queue_context and isolation_phase == "first"), "queue handoff context"
    assert not metered_pair or (metered and isolation_phase in ("first", "second"))
    assert not metered or (queue_context and (isolation_phase == "first" or metered_pair or pilot))
    assert not pilot or (metered and not metered_pair and isolation_phase in ("first", "second"))
    script, receipt = guest_code(binary_sha256, isolation_phase, git_handoff, metered, bool(pilot), bool(real_task))
    restarted = SimpleQueue()
    max_calls = REAL_TASK_MAX_CALLS if real_task else PILOT_MAX_CALLS
    restart_seconds = REAL_TASK_RESTART_SECONDS if real_task else PILOT_RESTART_SECONDS
    bound = CallBound(max_calls) if pilot else None
    shared_state = Path(queue_context).parent.parent / "metered-relay" if metered_pair else None
    foreign = handoff_session(queue_context) if isolation_phase == "second" else None
    password = secrets.token_hex(24)
    expected = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
    buffered, completed, failures = bytearray(), [], []
    session_id = prompt_id = finish_metered = None
    transcript_roles = []
    # R2: each transcript read's size, so the lab measures the real task's worst case.
    transcript_bytes = []
    egress = {}
    if real_task:
        copy_bundle(identity, real_task["bundle"])
    with ExitStack() as resources, subprocess.Popen(
        [CLI, "exec", "-i", identity, "python3", "-I", "-c", script],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0,
    ) as child:
        try:
            ready = {"ready": True}
            if isolation_phase:
                ready["freshWorkspace"] = True
            if real_task:
                task = {"brief": real_task["brief"], "base": real_task["base"]}
                child.stdin.write(json.dumps(task).encode() + b"\n")
            if foreign:
                child.stdin.write(json.dumps(foreign).encode() + b"\n")
                ready["previousSessionAndTranscriptNotFound"] = True
            assert read_frame(child, buffered) == ready, "guest did not demonstrate isolation"
            if pilot:
                egress["beforeCalls"] = egress_check(identity)

            class Bridge(BaseHTTPRequestHandler):
                def setup(self):
                    super().setup()
                    self.connection.settimeout(5)

                def log_message(self, *_):
                    pass

                def exchange(self):
                    nonlocal session_id, prompt_id, finish_metered
                    stage = STAGES[len(completed)] if len(completed) < len(STAGES) else "extra"
                    try:
                        auth = self.headers.get_all("Authorization", [])
                        assert len(auth) == 1 and hmac.compare_digest(auth[0], expected), "unauthorized local command"
                        lengths = self.headers.get_all("Content-Length", [])
                        assert not self.headers.get("Transfer-Encoding") and len(lengths) <= 1
                        frame = {"method": self.command, "path": self.path}
                        if self.command == "POST":
                            assert lengths and re.fullmatch(r"[1-9][0-9]{0,3}", lengths[0])
                            size = int(lengths[0])
                            assert size <= 1024 and self.headers.get_content_type() == "application/json"
                            raw = self.rfile.read(size)
                            assert len(raw) == size
                            frame["body"] = json.loads(raw)
                            canonical = json.dumps(frame["body"], separators=(",", ":"), ensure_ascii=False)
                            assert raw == canonical.encode(), "noncanonical request"
                        else:
                            assert not lengths or lengths == ["0"]
                        assert native_path(frame, stage, session_id, bool(real_task)), "unexpected request"
                        if stage == "create" and metered:
                            finish_metered = resources.enter_context(pilot_relay(identity, pilot, screen=bound) if pilot else edit_relay(
                                identity, frame["body"]["id"], shared_state,
                                isolation_phase if metered_pair else None,
                            ))
                        child.stdin.write(json.dumps(frame).encode() + b"\n")
                        result = read_frame(child, buffered)
                        if pilot and (failure := named_failure(stage, result)):
                            failures.append(failure)
                        if stage == "create":
                            session_id = frame["body"]["id"]
                        completed.append(stage)
                        if stage == "prompt":
                            assert result == {"nativeAccepted": True}
                            prompt_id = frame["body"]["id"]
                            if pilot:
                                # The guest committed the input: the worker sees the lost ACK now.
                                self.connection.shutdown(socket.SHUT_RDWR)
                            guest_restart = False
                            try:
                                guest_restart = read_frame(child, buffered, restart_seconds if pilot else 15)
                            finally:
                                restarted.put(guest_restart == {"restarted": True})
                            if guest_restart != {"restarted": True}:
                                failure = guest_restart.get("failedGuestStage", "unknown")
                                reason = guest_restart.get("pilotFailure")
                                if pilot and type(reason) is str:
                                    failures.append(f"pilot {failure}: {reason[:120]}")
                                elif failure in ("terminal", "restart"):
                                    rejected = guest_restart.get("fixtureRejected")
                                    posts = guest_restart.get("fixturePosts")
                                    if type(rejected) is int and type(posts) is int:
                                        failures.append(f"guest {failure} with {posts} fixture POST and {rejected} refused")
                                raise RuntimeError("guest restart refused")
                            # The guest already committed the input and the local runtime restarted.
                            if not pilot:
                                self.connection.shutdown(socket.SHUT_RDWR)
                            return
                        assert result["status"] == 200 and result["contentType"] == "application/json"
                        payload = base64.b64decode(result["payload"], validate=True)
                        assert len(payload) <= (REAL_TASK_TRANSCRIPT_BYTES if real_task and stage == "transcript"
                                                else 65536)
                        if stage == "transcript":
                            transcript_bytes.append(len(payload))
                            rows = json.loads(payload)["data"]
                            known = {"user", "assistant", "idle", "agent-switched", "model-switched"}
                            transcript_roles.extend(row["type"] if row.get("type") in known else "other" for row in rows)
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(payload)))
                        self.end_headers()
                        self.wfile.write(payload)
                    except (AssertionError, KeyError, OSError, ValueError, RuntimeError, TypeError) as error:
                        failures.append(f"recipe bridge refused stage {stage} ({type(error).__name__})")
                        self.close_connection = True

                do_GET = exchange
                do_POST = exchange

            with HTTPServer(("127.0.0.1", 0), Bridge) as endpoint:
                thread = Thread(target=endpoint.serve_forever, daemon=True)
                thread.start()
                try:
                    result = run_worker(endpoint.server_port, password, queue_context, isolation_phase,
                                        metered_pair, pilot and pilot["attemptId"], restarted, bool(real_task))
                    assert not (bound and bound.exceeded), f"pilot call bound ({max_calls}) reached"
                    assert not failures, failures[0]
                    assert tuple(completed) == STAGES, "host request sequence"
                    assert result.returncode == 0, f"worker receipt refused, journal roles {transcript_roles}"
                finally:
                    endpoint.shutdown()
                    thread.join(timeout=2)
            child.stdin.close()
            guest_receipt = read_frame(child, buffered)
            expected_guest = {"stdioShutdowns": 2, "onlyWitnessChanged": True}
            if real_task:
                # The run finished on this brief; the scope checks and the export judge the change.
                facts = guest_receipt.get("realTask") if type(guest_receipt) is dict else None
                assert (type(facts) is dict and set(facts) == {"briefSha256", "modelSteps", "completedEdits"}
                        and facts["briefSha256"] == hashlib.sha256(real_task["brief"].encode()).hexdigest()
                        and type(facts["modelSteps"]) is int and type(facts["completedEdits"]) is int
                        and facts["completedEdits"] >= 1 and 1 <= facts["modelSteps"] <= max_calls), "real task receipt"
                expected_guest = {"stdioShutdowns": 2, "scopeChecked": True, "realTask": facts}
            elif pilot:
                edit = guest_receipt.get("pilotEdit") if type(guest_receipt) is dict else None
                assert (type(edit) is dict and set(edit) == {"modelSteps", "completedEdits"}
                        and all(type(value) is int for value in edit.values())
                        and edit["completedEdits"] >= 1 and 1 <= edit["modelSteps"] <= PILOT_MAX_CALLS), "pilot edit receipt"
                expected_guest["pilotEdit"] = edit
            else:
                expected_guest["syntheticEditCorrelated"] = True
            if not metered:
                expected_guest.update(loopbackFixturePosts=2, upstreamAuthorizationSeen=False)
            assert guest_receipt == expected_guest, "guest edit receipt"
            export = None
            if git_handoff:
                export = read_frame(child, buffered, max_payload=1024, object_pairs_hook=unique_object)
            if real_task:
                candidate, patch = verify_export(read_frame(child, buffered, object_pairs_hook=unique_object),
                                                 real_task["base"], real_task["bundle"])
            if git_handoff or metered:
                expect_eof(child.stdout, buffered)
            assert child.wait(timeout=5) == 0
            if metered:
                assert finish_metered is not None
                metered_receipt = finish_metered()
            if pilot:
                calls = metered_receipt["hostBridgeReceipts"]
                assert metered_receipt["allDelivered"] and 1 <= calls <= max_calls, f"pilot calls {calls}"
                egress["afterCalls"] = egress_check(identity)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
    receipt["sourceSha256"].update({p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                                   for p in (Path(__file__), WORKER if queue_context is None else QUEUE_TEST)})
    worker_proof = worker_receipt(result.stdout, queue_context, isolation_phase, pilot and pilot["attemptId"])
    if pilot:
        # Calls are counted by the host relay and ledger; the host reconciles all four counts.
        worker_proof["pilotBridge"] = metered_receipt
        worker_proof["guestEgress"] = egress
        for path in (HERE / "metered_dispatch_recipe.py", HERE / "bridge.py", HERE / "host_bridge.py", PROBES):
            receipt["sourceSha256"][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
        if real_task:
            # The checked patch is this run's candidate-<runId>.patch; only its digest leaves here.
            write_patch(real_task["patch"], patch)
            worker_proof["candidate"] = candidate
            worker_proof["transcriptBytes"] = max(transcript_bytes)
    elif metered:
        queue = queue_identity(read_queue_handoff(queue_context, isolation_phase), session_id, prompt_id)
        binding = ["e4-queue-metered-edit/v1", *queue, metered_receipt["durableBudgetSha256"],
                   *metered_receipt["requestSha256"]]
        worker_proof["meteredEdit"] = {
            **metered_receipt, "queueReceiptSha256": queue[-1],
            "bindingSha256": hashlib.sha256(json.dumps(binding, separators=(",", ":")).encode()).hexdigest(),
        }
        worker_proof["loopbackFixturePosts"] = metered_receipt["calls"]
        for path in (HERE / "metered_dispatch_recipe.py", HERE / "bridge.py", HERE / "host_bridge.py",
                     HERE / "relay-recipe.mjs", HERE.parent / "relay.mjs", HERE.parent / "budget.mjs",
                     HERE.parent / "go-usage.mjs"):
            receipt["sourceSha256"][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    if git_handoff:
        worker_proof["workflowGitHandoff"] = verify_queue_candidate(
            read_queue_handoff(queue_context), export, session_id, prompt_id
        )
        for path in (HERE / "qualify_control.py", HERE / "qualify_edit_handoff.py", RECEIVER,
                     ROOT / "packages/git-integration/src/verify-candidate.ts"):
            receipt["sourceSha256"][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    elif isolation_phase == "first":
        if pilot:
            write_pilot_handoff(queue_context, pilot["attemptId"], session_id)
        assert handoff_session(queue_context) == session_id, "handoff belongs to another session"
    if isolation_phase:
        receipt["guestFingerprint"] = hashlib.sha256(identity.encode()).hexdigest()
        receipt["freshWorkspace"] = ready["freshWorkspace"]
        if foreign:
            receipt["previousSessionAndTranscriptNotFound"] = ready["previousSessionAndTranscriptNotFound"]
    return {**receipt, **worker_proof, **guest_receipt,
            "binarySha256": binary_sha256, "nativeControlMethods": ["POST", "GET", "GET", "POST", "GET", "GET"],
            "nativeTranscriptRoles": transcript_roles,
            "realModelCalls": metered_receipt["hostBridgeReceipts"] if pilot else 0, "providerKeysConfigured": False,
            "loopbackOnlyGuest": True}


def local(queue_context=None, isolation_phase=None, git_handoff=False, metered=False, metered_pair=False,
          pilot=None, real_task=None):
    original = qualify_session.IMAGE
    alias = f"127.0.0.1:0/crewmunk-e4-dispatch-{uuid.uuid4().hex}:local"
    baseline = json.loads((qualify_session.OUT / "QUALIFICATION_RESULT.json").read_text())
    index = baseline["guestImageIndexDigest"]

    def digest(reference):
        images = json.loads(qualify_session.native(["image", "list", "--format", "json"]))
        return next((entry["descriptor"]["digest"] for entry in images if entry["reference"] == reference), None)

    assert digest(original) == index and digest(alias) is None, "pinned cache required"
    try:
        qualify_session.native(["image", "tag", original, alias])
        assert digest(alias) == index, "private alias must preserve the pinned digest"
        qualify_session.IMAGE = alias
        qualify_session.main(
            lambda identity, digest: exercise(
                identity, digest, queue_context, isolation_phase, git_handoff, metered, metered_pair, pilot,
                real_task,
            )
        )
    finally:
        qualify_session.IMAGE = original
        selected = digest(alias)
        if selected is not None:
            assert selected == index, "private alias ownership changed"
            qualify_session.native(["image", "delete", alias])
        assert digest(alias) is None and digest(original) == index, "private cache cleanup"


if __name__ == "__main__":
    args = sys.argv[1:]
    git_handoff = args == ["--workflow-queue", "--git-handoff"]
    metered_pair = args == ["--workflow-queue", "--metered", "--two-runs"]
    real_task_mode = args == ["--workflow-queue", "--metered", "--pilot", "--real-task"]
    pilot_mode = real_task_mode or args == ["--workflow-queue", "--metered", "--pilot"]
    metered = metered_pair or pilot_mode or args == ["--workflow-queue", "--metered"]
    if (args not in ([], ["--workflow-queue"]) and not (git_handoff or metered)) or not __debug__:
        raise SystemExit("Usage: python3 -B qualify_dispatch_recipe.py [--workflow-queue "
                         "[--git-handoff|--metered [--two-runs|--pilot [--real-task]]]]")
    context = os.environ.get("CREWMUNK_E3_CONTEXT_PATH") if args else None
    if args and not context:
        raise SystemExit("Contexte privé E3 du banc PG18 requis.")
    phase = os.environ.get("CREWMUNK_E4_QUEUE_ISOLATION_PHASE")
    if (phase not in (None, "first", "second") or (phase and not context)
            or (metered_pair and phase is None)
            or (pilot_mode and phase is None)
            or ((git_handoff or metered) and not (metered_pair or pilot_mode) and phase != "first")):
        raise SystemExit("Phase d’isolation privée E4 invalide.")
    # The pilot relay URL and capability arrive on stdin, one bounded line.
    pilot = read_pilot_relay(sys.stdin.buffer) if pilot_mode else None
    # R2: the brief, the exercise bundle and base, and this run's patch path, from the environment.
    real_task = read_real_task(os.environ) if real_task_mode else None
    local(context, phase, git_handoff, metered, metered_pair, pilot, real_task)
