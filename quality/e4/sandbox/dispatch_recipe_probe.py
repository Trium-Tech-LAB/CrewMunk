"""Shared allowlist and guest-side OpenCode dispatch receipt for the fixed local fixture."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
from contextlib import nullcontext
from pathlib import Path
from time import monotonic, sleep

from control_probe import (REAL_TASK_PERMISSIONS, REAL_TASK_TRANSCRIPT_SUFFIX, TRANSCRIPT_SUFFIX,
                           WITNESS_PERMISSIONS, control_action)
from exercise_repo import BUNDLE, TASK_LINE_BYTES, clone_exercise, end_group, export_candidate, read_task
from qualify_edit_probe import TARGET, WORK, check_repo, export_edit, fixture, init_repo, project_transcript
from qualify_wire_probe import BINARY, MODEL, PROMPT, PROVIDER, validate_profile
from session_probe import drop_agent, fetch, request, server

PREFIX = "/_crewmunk/e4-synthetic/v1"
PROFILE = "crewmunk-local-wire-fixture/v1"
STAGES = ("create", "session", "profile", "prompt", "session", "transcript")
# Pilot (D53): the guest turns the worker's fixed public input into this task for a real model.
# Read is denied, so the task gives the file. Mirrors quality/pi-go/pi_guest.py instruction().
PILOT_TASK = ("The file witness.py contains exactly:\ndef witness():\n    return 17\n"
              "Edit witness.py so that witness() returns 23 instead of 17. Use the edit tool once. "
              "Do not change, create or run anything else. When the edit is done, reply with the single word done.")
# The model's whole dialogue: well inside the host's 570 s attempt (go-pilot-limits.mjs), with the
# VM's start, the egress probes and the restart around it.
PILOT_DIALOGUE_SECONDS = 180
# The relay's per-call margin (relay.mjs PILOT_CALL_MARGIN_MS): 30 s TLS open and 30 s of stream.
PILOT_CALL_SECONDS = 60
# The tools that share the edit permission and can write the witness.
EDIT_TOOLS = ("edit", "write", "patch")
# R2 real task (E9_PATH_PLAN.md 2.2): the admitted brief is the prompt. Its dialogue stays inside the
# host's 570 s attempt with the VM's start, both egress probes, the settle and the restart around
# it (margin measured by the --real-task lab). Its transcript read is the worker's real-task-edit-v1
# read (packages/executors): 64 messages, 72,000 bytes, one 96 KiB frame as base64.
REAL_TASK_DIALOGUE_SECONDS = 360
REAL_TASK_MESSAGES = 64
REAL_TASK_TRANSCRIPT_BYTES = 72000


def prompt_identity(session_id):
    key = json.dumps(["crewmunk-opencode-prompt-id/v1", session_id], separators=(",", ":"))
    return "msg_" + hashlib.sha256(key.encode()).hexdigest()[:24]


def native_path(frame, stage, session_id, real_task=False):
    if stage == "create":
        permissions = REAL_TASK_PERMISSIONS if real_task else WITNESS_PERMISSIONS
        return "/api/session" if control_action(frame, scoped=True, permissions=permissions) == "create" else None
    if session_id is None:
        return None
    path = "/api/session/" + session_id
    method = frame.get("method")
    body = frame.get("body")
    requested = frame.get("path")
    if stage == "session" and method == "GET" and requested == path and body is None:
        return path
    if stage == "profile" and method == "GET" and requested == PREFIX + path + "/profile" and body is None:
        return requested
    if (stage == "prompt" and method == "POST" and requested == PREFIX + path + "/prompt"
            and body == {"id": prompt_identity(session_id), "text": PROMPT}):
        return path + "/prompt"
    suffix = REAL_TASK_TRANSCRIPT_SUFFIX if real_task else TRANSCRIPT_SUFFIX
    if (stage == "transcript" and method == "GET"
            and requested == path + suffix and body is None):
        return requested
    return None


def output(payload, status=200, content_type="application/json"):
    if not isinstance(payload, bytes):
        payload = json.dumps(payload).encode()
    print(json.dumps({"status": status, "contentType": content_type,
                      "payload": base64.b64encode(payload).decode()}), flush=True)


def native_frame(control, stage, session_id, profile, pilot=False, brief=None):
    real_task = brief is not None
    line = sys.stdin.buffer.readline(8193)
    assert line.endswith(b"\n") and len(line) <= 8192, "guest frame boundary"
    frame = json.loads(line)
    path = native_path(frame, stage, session_id, real_task)
    assert path, "undocumented dispatch frame"
    if stage == "profile":
        # The model OpenCode serves must be the one this guest gave it.
        model = json.loads(profile)["providers"][PROVIDER]["models"][MODEL]
        validate_profile(control, model["limit"]["context"], model["limit"]["output"], model["capabilities"]["tools"])
        output({"data": {"profile": PROFILE, "sessionID": session_id}})
        return session_id
    body = frame.get("body")
    if pilot and stage == "prompt":
        body = {**body, "text": brief if real_task else PILOT_TASK}
    bound = REAL_TASK_TRANSCRIPT_BYTES if real_task and stage == "transcript" else 65536
    with request(*control, frame["method"], path, body) as response:
        payload = response.read(bound + 1)
        status, content_type = response.status, response.headers.get_content_type()
        assert stage != "transcript" or len(payload) <= bound, "transcript too large"
        assert len(payload) <= bound and status == 200 and content_type == "application/json", "native HTTP"
    data = json.loads(payload)["data"]
    if stage == "create":
        session_id = frame["body"]["id"]
    if stage in ("create", "session"):
        rules = REAL_TASK_PERMISSIONS if real_task else WITNESS_PERMISSIONS
        assert data["id"] == session_id and data["permissions"] == rules, "scoped session"
    if stage == "prompt":
        assert data["id"] == prompt_identity(session_id) and data["sessionID"] == session_id, "prompt ACK"
        assert data["type"] == "user" and data["payload"]["text"] == body["text"], "fixed prompt ACK"
        print('{"nativeAccepted":true}', flush=True)
    else:
        output(payload)
    return session_id


def pilot_edit(messages, prompt_id, prompt=PILOT_TASK):
    """D53: a real model's edit, proven by its result, whatever its call ids and wording. R2: for a
    real task, the run finished on the brief (the scope checks and the export judge the change)."""
    prompts = [item for item in messages if item.get("id") == prompt_id and item.get("type") == "user"]
    assert len(prompts) == 1 and prompts[0].get("text") == prompt, "prompt correlation"
    steps = [item for item in messages if item.get("type") == "assistant"]
    edits = [part for step in steps for part in step.get("content", []) if part.get("type") == "tool"
             and part.get("name") in EDIT_TOOLS and part.get("state", {}).get("status") == "completed"]
    assert edits, "no completed edit"
    assert steps[-1].get("finish") == "stop" and "error" not in steps[-1], "final reply"
    return {"modelSteps": len(steps), "completedEdits": len(edits)}


def pilot_transcript(control, path, limit=20):
    messages = fetch(control, "GET", path)["data"]
    assert isinstance(messages, list) and len(messages) < limit, "pilot transcript bound"
    return messages, [item.get("outcome") for item in messages if item.get("type") == "idle"]


def wait_pilot(control, session_id, path, brief=None):
    real_task = brief is not None
    deadline = monotonic() + (REAL_TASK_DIALOGUE_SECONDS if real_task else PILOT_DIALOGUE_SECONDS)
    limit = REAL_TASK_MESSAGES if real_task else 20
    while True:
        messages, states = pilot_transcript(control, path, limit)
        if states:
            ended = states[0] if states[0] in ("failed", "interrupted") else "ended"
            assert states == ["succeeded"], "pilot session " + ended
            return pilot_edit(messages, prompt_identity(session_id), brief if real_task else PILOT_TASK)
        if monotonic() >= deadline:
            break
        sleep(0.5)
    # Never kill OpenCode mid-call: interrupt it and let it settle; the host drains the relay call.
    fetch(control, "POST", f"/api/session/{session_id}/interrupt?resume=false")
    settle = monotonic() + PILOT_CALL_SECONDS
    while monotonic() < settle and not pilot_transcript(control, path, limit)[1]:
        sleep(0.5)
    raise RuntimeError("pilot dialogue deadline")


def wait_terminal(control, session_id, pilot=False, brief=None):
    # Guest-only wait to finish the dialogue before tearing down its first runtime.
    suffix = REAL_TASK_TRANSCRIPT_SUFFIX if brief is not None else TRANSCRIPT_SUFFIX
    path = "/api/session/" + session_id + suffix
    if pilot:
        return wait_pilot(control, session_id, path, brief)
    deadline = monotonic() + 5
    for _ in range(40):
        messages = fetch(control, "GET", path)["data"]
        assert isinstance(messages, list) and len(messages) < 20
        states = [item.get("outcome") for item in messages if item.get("type") == "idle"]
        if states:
            assert states == ["succeeded"], "fixed fixture terminal outcome"
            facts = project_transcript(messages, prompt_identity(session_id), TARGET)
            assert facts["sameEdit"] and facts["toolCallCount"] == 1 and facts["editCompleted"]
            assert facts["fixedReplyWithStop"] and facts["terminalSucceeded"]
            return None
        if monotonic() >= deadline:
            break
        sleep(0.05)
    raise RuntimeError("native terminal deadline")


def guest(binary_sha256, profile, isolation_phase=None, git_handoff=False, metered=False, pilot=False,
          real_task=False):
    assert not real_task or (pilot and metered and not git_handoff), "real task mode"
    drop_agent()
    assert os.getuid() == os.getgid() == 1000
    assert {entry.name for entry in Path("/sys/class/net").iterdir()} == {"lo"}
    with Path(BINARY).open("rb") as executable:
        assert hashlib.file_digest(executable, "sha256").hexdigest() == binary_sha256
    os.umask(0o077)
    observed = dict(postRequests=0, refusedRequests=0, responsesStarted=0, framesWritten=0)
    session_id = brief = None
    stage = "startup"
    try:
        if real_task:
            # The host's first line: the admitted brief and the exercise base it copied the bundle of.
            stage = "task"
            task = read_task(sys.stdin.buffer.readline(TASK_LINE_BYTES + 1))
            brief = task["brief"]
            basis = clone_exercise(str(WORK), BUNDLE, task["base"])
        else:
            basis = init_repo()
        upstream = nullcontext() if metered else fixture(observed, TARGET)
        with upstream, server(profile=profile, end_group=end_group if real_task else None) as control:
            ready = {"ready": True}
            if isolation_phase:
                ready["freshWorkspace"] = True  # init_repo only accepts an empty mount.
            if isolation_phase == "second":
                stage = "foreign-session"
                raw = sys.stdin.buffer.readline(257)
                assert len(raw) <= 256 and raw.endswith(b"\n"), "foreign session frame"
                foreign = json.loads(raw)
                assert re.fullmatch(r"ses_[a-f0-9-]{36}", foreign), "foreign session identity"
                path = "/api/session/" + foreign
                for route in (path, path + TRANSCRIPT_SUFFIX):
                    with request(*control, "GET", route) as response:
                        assert response.status == 404, "foreign session visible"
                ready["previousSessionAndTranscriptNotFound"] = True
            print(json.dumps(ready), flush=True)
            for stage in STAGES[:4]:
                session_id = native_frame(control, stage, session_id, profile, pilot, brief)
            stage = "terminal"
            edit = wait_terminal(control, session_id, pilot, brief)
        if not metered:
            assert observed["postRequests"] == observed["responsesStarted"] == 2
            assert observed["refusedRequests"] == 0 and observed["secondRequestCorrelatedToEditResult"]
            assert observed["maxTokens"] == 64
        if real_task:
            # Every scope check, then the patch, before OpenCode serves anything again.
            stage = "candidate"
            candidate, patch = export_candidate(str(WORK), basis)
        else:
            _, files = check_repo(basis)
            assert files["targetChangedExactly"] and files["onlyExpectedPathInDiff"], "witness change"
            assert files["outsideScopeBytesUnchanged"] and files["gitHeadIndexAndConfigUnchanged"], "work scope"
        # The second server only serves the bounded control reads.
        stage = "restart"
        with server(profile=profile) as control:
            print('{"restarted":true}', flush=True)
            for stage in STAGES[4:]:
                native_frame(control, stage, session_id, profile, brief=brief)
            assert sys.stdin.buffer.read(1) == b"", "unexpected extra guest request"
        if git_handoff:
            stage = "candidate-export"
            source, files = check_repo(basis)
            assert files["targetChangedExactly"] and files["onlyExpectedPathInDiff"]
            assert files["outsideScopeBytesUnchanged"] and files["gitHeadIndexAndConfigUnchanged"]
            exported = {"sessionId": session_id, "promptId": prompt_identity(session_id),
                        "artifact": export_edit(basis[0], source)}
    except (AssertionError, KeyError, OSError, RuntimeError, TypeError, ValueError,
            subprocess.SubprocessError) as error:
        failed = {"failedGuestStage": stage, "fixturePosts": observed["postRequests"],
                  "fixtureRejected": observed["refusedRequests"]}
        if pilot:
            # Our own check messages only (a scope refusal names its check); anything else by its type.
            failed["pilotFailure"] = (str(error) if isinstance(error, (AssertionError, RuntimeError))
                                      else type(error).__name__)
        print(json.dumps(failed), flush=True)
        raise
    if real_task:
        receipt = {"stdioShutdowns": 2, "scopeChecked": True,
                   "realTask": {"briefSha256": hashlib.sha256(brief.encode()).hexdigest(), **edit}}
    else:
        receipt = {"stdioShutdowns": 2, "onlyWitnessChanged": True}
        receipt.update({"pilotEdit": edit} if pilot else {"syntheticEditCorrelated": True})
    if not metered:
        receipt.update(loopbackFixturePosts=observed["postRequests"], upstreamAuthorizationSeen=False)
    print(json.dumps(receipt), flush=True)
    if git_handoff:
        print(json.dumps(exported), flush=True)
    if real_task:
        print(json.dumps({"candidate": candidate, "patchBase64": base64.b64encode(patch).decode()}), flush=True)
