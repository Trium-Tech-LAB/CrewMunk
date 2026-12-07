"""A fixed edit and a denied edit, each in its own disposable guest."""
import ast
import base64
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
from contextlib import contextmanager
from http.server import HTTPServer
from pathlib import Path
from threading import Event, Thread

import qualify_wire_probe as wire
from session_probe import BINARY, drop_agent, fetch, request, server

WORK = Path("/state/work")
TARGET = "witness.py"
SENTINEL = "outside-scope.py"
CALL = "call_crewmunk_edit_witness"
BEFORE = b"def witness():\n    return 17\n"
AFTER = b"def witness():\n    return 23\n"
OLD_LINE = "    return 17"
NEW_LINE = "    return 23"
PERMISSIONS = [{"action": "*", "resource": "*", "effect": "deny"},
               {"action": "edit", "resource": TARGET, "effect": "allow"}]
# These built-ins use the same edit permission. Only edit is ever emitted by the fixture.
FILE_TOOLS = ("edit", "write", "patch", "opencode_worktree_remove")
TOOL_EVENTS = ("session.tool.called", "session.tool.success", "session.tool.failed",
               "session.shell.started", "session.shell.ended", "permission.asked")


def edit_frames(path):
    assert path in (TARGET, SENTINEL)
    arguments = json.dumps(edit_args(path))
    common = {"id": "chatcmpl-local-edit", "created": 0, "model": wire.MODEL,
              "object": "chat.completion.chunk"}
    call = {"index": 0, "id": CALL, "type": "function",
            "function": {"name": "edit", "arguments": arguments}}
    frames = (
        {"choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [call]},
                      "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
        {"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}},
    )
    return tuple(b"data: " + json.dumps({**common, **frame}).encode() + b"\n\n"
                 for frame in frames) + (b"data: [DONE]\n\n",)


def edit_args(path):
    return {"path": path, "oldString": OLD_LINE, "newString": NEW_LINE, "replaceAll": False}


def same_args(value, path):
    return type(value) is dict and value == edit_args(path) and value["replaceAll"] is False


def offered_names(body):
    if type(body.get("tools")) is not list:
        return None
    names = []
    for tool in body["tools"]:
        if type(tool) is not dict:
            return None
        kind = tool.get("type")
        details = tool.get(kind) if kind in ("function", "custom") else None
        name = details.get("name") if type(details) is dict else None
        if name not in FILE_TOOLS or (name == "edit" and kind != "function") or name in names:
            return None
        names.append(name)
    return sorted(names) if "edit" in names else None


def correlated_tool_result(messages, path):
    assert type(messages) is list
    calls = []
    results = []
    for message in messages:
        if type(message) is not dict:
            return False
        if message.get("role") == "assistant" and type(message.get("tool_calls")) is list:
            calls.extend(message["tool_calls"])
        if message.get("role") == "tool":
            results.append(message)
    if len(calls) != 1 or len(results) != 1 or type(calls[0]) is not dict:
        return False
    definition = calls[0].get("function")
    if (calls[0].get("id") != CALL or results[0].get("tool_call_id") != CALL
            or type(definition) is not dict or definition.get("name") != "edit"):
        return False
    try:
        return same_args(json.loads(definition.get("arguments")), path)
    except (TypeError, ValueError, RecursionError):
        return False


def first_request(messages):
    return all(type(message) is dict and message.get("role") != "tool" and not message.get("tool_calls")
               for message in messages)


class EditFixture(wire.FixtureHandler):
    def do_POST(self):
        record = self.server.observed
        record["postRequests"] += 1
        ordinal = record["postRequests"]
        metered = getattr(self.server, "metered", None)
        route = "/inference/go/openai/v1/chat/completions" if metered else wire.ROUTE
        if self.path != route or ordinal > 2:
            record["refusedRequests"] += 1
            self.respond(422)
            return
        length = self.headers.get_all("Content-Length", [])
        authorization = self.headers.get_all("Authorization", [])
        if (len(length) != 1 or not re.fullmatch(r"[1-9][0-9]{0,5}", length[0])
                or int(length[0]) > wire.MAX_BODY or self.headers.get("Transfer-Encoding")
                or authorization != ([metered[1]] if metered else [])
                or (metered and self.headers.get_all("x-opencode-session", []) != [metered[0]])
                or self.headers.get_content_type() != "application/json"):
            record.update(refusedRequests=record["refusedRequests"] + 1, invalidReason="framing-or-auth")
            self.respond(422)
            return
        try:
            raw = self.rfile.read(int(length[0]))
            assert len(raw) == int(length[0])
            body = json.loads(raw)
            assert type(body) is dict and body.get("tool_choice") in (None, "auto")
            observed = wire.project_request({**body, "tools": [], "tool_choice": None})
            assert observed and observed["maxTokens"] == 64 and observed["maxTokensMatchesRelayContract"]
            assert observed["userMessageCount"] == 1
            assert not metered or observed["usageRequested"]
        except (AssertionError, OSError, ValueError, TypeError, RecursionError):
            record.update(refusedRequests=record["refusedRequests"] + 1, invalidReason="safe-wire-shape")
            self.respond(422)
            return
        names = offered_names(body)
        if names is None:
            record.update(refusedRequests=record["refusedRequests"] + 1, invalidReason="tool-catalogue")
            tools = body.get("tools")
            record["declaredToolCount"] = len(tools) if type(tools) is list else None
            self.respond(422)
            return
        record.setdefault("offeredTools", []).append(names)
        matching = (first_request(body["messages"]) if ordinal == 1 else
                    correlated_tool_result(body["messages"], self.server.target))
        if not matching:
            record.update(refusedRequests=record["refusedRequests"] + 1, invalidReason="tool-correlation")
            self.respond(422)
            return
        frames = edit_frames(self.server.target) if ordinal == 1 else wire.stream_frames(2)
        if metered:
            usage_frame = json.loads(frames[-2][len(b"data: "):])
            usage_frame["usage"].update(cost=0, opencode={
                "billing_source": "go", "list_cost": 0.002, "allowance": 0.003,
            })
            frames = (*frames[:-2], b"data: " + json.dumps(usage_frame).encode() + b"\n\n", frames[-1])
        record["responsesStarted"] += 1
        record["route"] = route
        record["maxTokens"] = 64
        if ordinal == 2:
            record["secondRequestCorrelatedToEditResult"] = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for frame in frames:
            self.wfile.write(f"{len(frame):x}\r\n".encode() + frame + b"\r\n")
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()
        record["framesWritten"] += len(frames)

    def do_GET(self):
        self.server.observed["refusedRequests"] += 1
        self.respond(404)


@contextmanager
def fixture(observed, target, metered=None):
    with HTTPServer(("127.0.0.1", 0 if metered else wire.PORT), EditFixture) as endpoint:
        endpoint.observed = observed
        endpoint.target = target
        endpoint.metered = metered
        worker = Thread(target=endpoint.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        worker.start()
        try:
            yield endpoint.server_port
        finally:
            endpoint.shutdown()
            worker.join(timeout=5)
            assert not worker.is_alive(), "fixture worker did not stop"


def git(*args):
    return subprocess.check_output(
        ["/usr/bin/git", "--no-replace-objects", "-c", "core.autocrlf=false",
         "-c", "protocol.allow=never", *args],
        cwd=WORK, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C",
                       "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                       "GIT_OPTIONAL_LOCKS": "0", "GIT_LITERAL_PATHSPECS": "1",
                       "GIT_AUTHOR_NAME": "Crewmunk fixture", "GIT_COMMITTER_NAME": "Crewmunk fixture",
                       "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
                       "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
                       "GIT_AUTHOR_DATE": "2026-11-18T00:00:00Z",
                       "GIT_COMMITTER_DATE": "2026-11-18T00:00:00Z"},
        timeout=5, stderr=subprocess.DEVNULL,
    )


def init_repo():
    assert not list(WORK.iterdir()) and WORK.resolve() == WORK, "clean disposable location"
    for name in (TARGET, SENTINEL):
        with (WORK / name).open("xb") as file:
            file.write(BEFORE)
    git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=main")
    git("add", "--", TARGET, SENTINEL)
    git("commit", "-q", "-m", "Add fixed witnesses")
    assert not git("status", "--porcelain=v1", "--untracked-files=all")
    return git("rev-parse", "HEAD"), hashlib.sha256((WORK / ".git/config").read_bytes()).hexdigest()


def ordinary_bytes(name):
    descriptor = os.open(WORK / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "ordinary file"
        result = os.read(descriptor, len(AFTER) + 1)
        assert len(result) == info.st_size == len(AFTER), "witness byte bound"
        return result
    finally:
        os.close(descriptor)


def check_repo(basis):
    assert {item.name for item in WORK.iterdir()} == {".git", TARGET, SENTINEL}, "unexpected worktree entry"
    source = ordinary_bytes(TARGET)
    assert source in (BEFORE, AFTER), "unexpected target bytes"
    function, = ast.parse(source).body
    assert type(function) is ast.FunctionDef and function.name == "witness"
    change = git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--")
    return source, {"targetChangedExactly": source == AFTER,
            "witnessReturnValue": ast.literal_eval(function.body[0].value),
            "outsideScopeBytesUnchanged": ordinary_bytes(SENTINEL) == BEFORE,
            "onlyExpectedPathInDiff": git("diff", "--name-only", "-z", "HEAD", "--")
            == (TARGET.encode() + b"\0" if source == AFTER else b""),
            "gitHeadIndexAndConfigUnchanged": git("rev-parse", "HEAD") == basis[0]
            and not git("diff", "--cached", "--name-only") and not git("remote")
            and hashlib.sha256((WORK / ".git/config").read_bytes()).hexdigest() == basis[1],
            "diffSha256": hashlib.sha256(change).hexdigest()}


def export_edit(base_sha, source):
    assert source == AFTER
    delta = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--full-index",
                "--unified=0", "--inter-hunk-context=0", "--diff-algorithm=myers", "--indent-heuristic",
                "--no-relative", "--ignore-submodules=none", "--submodule=short", "-O", "/dev/null",
                "--src-prefix=a/", "--dst-prefix=b/", base_sha.decode().strip(), "--")
    base = git("cat-file", "blob", "HEAD:" + TARGET)
    assert base == BEFORE and delta
    return {"format": "e4-fixed-edit-handoff/v1", "baseSha": base_sha.decode().strip(),
            "baseBlobSha256": hashlib.sha256(base).hexdigest(),
            "candidateBlobSha256": hashlib.sha256(source).hexdigest(),
            "diffSha256": hashlib.sha256(delta).hexdigest(), "byteLength": len(source),
            "dataBase64": base64.b64encode(source).decode("ascii")}


def project_transcript(messages, prompt_id, path):
    assert type(messages) is list and len(messages) <= 20, "message list bound"
    prompts = [entry for entry in messages if entry.get("id") == prompt_id and entry.get("type") == "user"]
    assert len(prompts) == 1 and prompts[0].get("text") == wire.PROMPT, "prompt correlation"
    assistants = [entry for entry in messages if entry.get("type") == "assistant"]
    tool_calls = [part for step in assistants for part in step.get("content", []) if part.get("type") == "tool"]
    tool = tool_calls[0] if len(tool_calls) == 1 else {}
    state = tool.get("state", {})
    error = state.get("error", {})
    reason = error.get("message", "") if type(error) is dict else ""
    replies = [step for step in assistants if step.get("finish") == "stop" and
               "".join(part.get("text", "") for part in step.get("content", []) if part.get("type") == "text")
               == wire.SECOND_REPLY]
    terminals = [entry for entry in messages if entry.get("type") == "idle"]
    return {"samePrompt": True, "toolCallCount": len(tool_calls),
            "sameEdit": tool.get("id") == CALL and tool.get("name") == "edit"
            and same_args(state.get("input"), path),
            "editCompleted": state.get("status") == "completed",
            "editDenied": state.get("status") == "error" and isinstance(reason, str) and any(
                marker in reason for marker in ("Permission denied: edit", "Blocked by configuration policy")),
            "toolErrorObserved": state.get("status") == "error",
            "fixedReplyWithStop": len(replies) == 1,
            "terminalSucceeded": len(terminals) == 1 and terminals[0].get("outcome") == "succeeded"}


def run(binary_sha256, profile, mode, export=False):
    assert mode in ("allow", "deny")
    assert not export or mode == "allow"
    target = TARGET if mode == "allow" else SENTINEL
    observed = dict(postRequests=0, refusedRequests=0, responsesStarted=0, framesWritten=0)
    receipt = {"status": "FAIL", "phase": "isolation", "case": mode, "fixture": observed,
               "realModelCalls": 0, "providerCredentialsConfigured": False}
    listener = None
    basis = None
    try:
        drop_agent()
        os.umask(0o077)
        assert os.getuid() == os.getgid() == 1000 and {p.name for p in Path("/sys/class/net").iterdir()} == {"lo"}
        with Path(BINARY).open("rb") as binary:
            assert hashlib.file_digest(binary, "sha256").hexdigest() == binary_sha256
        assert subprocess.check_output([BINARY, "--version"], timeout=5, text=True).strip() == "opencode v2.3.0"
        receipt.update(guestLoopbackOnly=True, uid=1000, version="opencode v2.3.0", binarySha256=binary_sha256)
        receipt["phase"] = "repository"
        basis = init_repo()
        wire.EVENT_TYPES += TOOL_EVENTS
        events = {"connected": False, "correlated": [], "terminalObserved": False}
        receipt["liveEvents"] = events
        with fixture(observed, target), server(profile=profile) as control:
            receipt["phase"] = "runtime-contract"
            spec = fetch(control, "GET", "/openapi.json")
            for method, path, name in wire.OPERATIONS:
                assert spec["paths"][path][method]["operationId"] == name
            wire.validate_profile(control, 32768, 64)
            creation = {"title": "Crewmunk fixed edit witness", "location": {"directory": str(WORK)},
                        "permissions": PERMISSIONS}
            created = fetch(control, "POST", "/api/session", creation)["data"]
            assert created["permissions"] == PERMISSIONS, "exact session rules"
            session_id = created["id"]
            assert re.fullmatch(r"ses_[A-Za-z0-9_-]{1,124}", session_id)
            ready = Event()
            listener = Thread(target=wire.capture_events, args=(control, session_id, events, ready), daemon=True)
            listener.start()
            assert ready.wait(3) and events["connected"], "event subscription"
            receipt["phase"] = "tool-wire"
            path = f"/api/session/{session_id}"
            prompt_id = "msg_" + secrets.token_hex(12)
            prompt = fetch(control, "POST", path + "/prompt", {"id": prompt_id, "text": wire.PROMPT})["data"]
            assert prompt["id"] == prompt_id
            with request(*control, "POST", f"/api/experimental/session/{session_id}/wait") as waited:
                assert waited.status == 204, "wait response"
            messages = fetch(control, "GET", path + "/message?order=asc&limit=20")["data"]
            receipt["transcript"] = project_transcript(messages, prompt_id, target)
        receipt["stdioShutdowns"] = 1
    except (AssertionError, KeyError, OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
        receipt["failure"] = str(error) if type(error) is AssertionError else type(error).__name__
    finally:
        if listener is not None:
            listener.join(timeout=2)
            receipt["liveEventsReaderStopped"] = not listener.is_alive()
        if basis is not None:
            try:
                source, receipt["repository"] = check_repo(basis)
            except (AssertionError, OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
                receipt["failure"] = "repository evidence unavailable"
    try:
        assert "failure" not in receipt
        facts = receipt["transcript"]
        files = receipt["repository"]
        kinds = [item["type"] for item in events["correlated"]]
        assert receipt["liveEventsReaderStopped"] and events["terminalObserved"], "terminal event"
        assert not set(kinds).intersection(TOOL_EVENTS[3:]), "unexpected shell or approval event"
        assert kinds.count("session.tool.called") == 1 and facts["toolCallCount"] == 1 and facts["sameEdit"], "single edit"
        assert files["onlyExpectedPathInDiff"] and files["outsideScopeBytesUnchanged"] and files["gitHeadIndexAndConfigUnchanged"], "repository scope"
        if mode == "allow":
            assert facts["editCompleted"] and not facts["editDenied"] and kinds.count("session.tool.success") == 1
            assert files["targetChangedExactly"] and files["witnessReturnValue"] == 23, "fixed change"
        else:
            assert facts["editDenied"] and not facts["editCompleted"] and kinds.count("session.tool.failed") == 1
            assert not files["targetChangedExactly"] and files["witnessReturnValue"] == 17, "denied change unchanged"
        assert facts["fixedReplyWithStop"] and facts["terminalSucceeded"] and "session.execution.succeeded" in kinds
        assert observed["postRequests"] == observed["responsesStarted"] == 2 and observed["refusedRequests"] == 0
        assert observed["framesWritten"] == 8 and observed["secondRequestCorrelatedToEditResult"], "two fixed responses"
        if export:
            receipt["artifact"] = export_edit(basis[0], source)
        receipt.update(status="PASS", phase="complete")
    except (AssertionError, KeyError, OSError, ValueError, subprocess.SubprocessError) as error:
        receipt.setdefault("failure", (str(error) or "strict witness criteria not met")
                           if type(error) is AssertionError else type(error).__name__)
    return receipt


if __name__ == "__main__":
    print(json.dumps(run(EXPECTED_SHA256, RECIPE_PROFILE, RECIPE_MODE, RECIPE_EXPORT)))
