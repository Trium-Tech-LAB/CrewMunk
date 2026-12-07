"""Guest-only OpenCode transport witness. It runs no inference."""
import hashlib
import json
import os
import re
import secrets
import socket
import subprocess
from collections import Counter
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Event, Thread
from time import monotonic, sleep

from session_probe import BINARY, LOCATION_QUERY, drop_agent, fetch, request, server

MODEL = "deepseek-v4.1-flash"
PROVIDER = "crewmunk-recipe"
PORT = 18080
ORIGIN = "http://127.0.0.1:18080/v1"
ROUTE = "/v1/chat/completions"
PROMPT = "CREWMUNK_WIRE_PUBLIC_INPUT"
REPLY = "CREWMUNK_WIRE_FIXED_RESPONSE"
SECOND_REPLY = "CREWMUNK_WIRE_SECOND_RESPONSE"
MAX_BODY = 65536
TOKEN_FIELDS = ("max_tokens", "max_completion_tokens", "max_output_tokens")
ROLES = ("system", "developer", "user", "assistant", "tool", "function")
DIAGNOSTIC_FIELDS = ("messages", "metadata", "max_tokens", "response_format", "seed", "stop",
                     "stream_options", "temperature", "tool_choice", "tools", "top_p")
TERMINAL_EVENTS = ("session.execution.succeeded", "session.execution.failed",
                   "session.execution.interrupted")
EVENT_TYPES = (*TERMINAL_EVENTS, "session.execution.started", "session.retry.scheduled",
               "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
               "session.text.started", "session.text.ended", "session.step.started",
               "session.step.first-token", "session.step.streamed", "session.step.ended",
               "session.step.failed", "session.renamed", "session.usage.recorded")
OPERATIONS = (
    ("post", "/api/session/{sessionID}/prompt", "session.prompt"),
    ("post", "/api/experimental/session/{sessionID}/wait", "experimental.session.wait"),
    ("get", "/api/session/{sessionID}/message", "session.message.list"),
    ("get", "/api/event", "event.subscribe"),
)


def stream_frames(ordinal=1):
    reply = REPLY if ordinal == 1 else SECOND_REPLY
    base = {"id": f"chatcmpl-local-witness-{ordinal}", "created": 0, "model": MODEL,
            "object": "chat.completion.chunk"}
    frames = (
        {"choices": [{"index": 0, "delta": {"role": "assistant", "content": reply},
                      "finish_reason": None}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
        {"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}},
    )
    return tuple(b"data: " + json.dumps({**base, **frame}).encode() + b"\n\n"
                 for frame in frames) + (b"data: [DONE]\n\n",)


def request_shape(body):
    categories = Counter()
    for item in body["messages"]:
        role = item.get("role") if type(item) is dict else None
        role = role if role in ROLES else "other"
        content = item.get("content") if type(item) is dict else None
        kind = "text" if type(content) is str else "parts" if type(content) is list else "other"
        categories[f"{role}:{kind}"] += 1
    return {"messageKinds": dict(categories), "knownFieldTypes": {
        key: type(body[key]).__name__ for key in DIAGNOSTIC_FIELDS if key in body
    }, "fieldCount": len(body)}


def project_request(body, rejected=None):
    def refuse(reason):
        if rejected is not None:
            rejected["invalidReason"] = reason
        return None

    if type(body) is not dict:
        return refuse("json-object")
    if body.get("model") != MODEL or body.get("stream") is not True:
        return refuse("model-or-stream")
    messages = body.get("messages")
    if type(messages) is not list:
        return refuse("message-list")
    tools = body.get("tools")
    if tools not in (None, []):
        if rejected is not None:
            rejected["requestShape"] = request_shape(body)
            rejected["declaredToolCount"] = len(tools) if type(tools) is list else None
        return refuse("tools")
    if body.get("tool_choice") not in (None, "none"):
        return refuse("tool-choice")
    user_messages = 0
    candidates = []
    for message in messages:
        if type(message) is not dict or message.get("role") != "user":
            continue
        user_messages += 1
        content = message.get("content")
        if isinstance(content, str):
            candidates.append(("plain", content))
        if type(content) is list:
            candidates.extend(("part", part["text"]) for part in content if type(part) is dict
                              and part.get("type") == "text" and isinstance(part.get("text"), str))
    fields = [field for field in TOKEN_FIELDS if field in body]
    limit = body.get("max_tokens")
    stream_options = body.get("stream_options")
    shape = {"route": ROUTE, "model": MODEL, "stream": True, "toolsPresent": False,
            "tokenFields": fields, "maxTokens": limit if type(limit) is int and 0 < limit < 10**9 else None,
            "maxTokensMatchesRelayContract": fields == ["max_tokens"] and type(limit) is int
            and 0 < limit <= 64, "userMessageCount": user_messages,
            "usageRequested": type(stream_options) is dict and stream_options.get("include_usage") is True}
    matches = [(kind, text == PROMPT) for kind, text in candidates for _ in range(text.count(PROMPT))]
    if len(matches) != 1:
        if rejected is not None:
            rejected["requestShape"] = {**shape, "textSegments": len(candidates),
                                        "witnessOccurrences": len(matches)}
        return refuse("user-witness")
    kind, exact = matches[0]
    return {**shape, "userWitnessMatched": True,
            "userWitnessShape": kind + ("-exact" if exact else "-wrapped")}


class FixtureHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def setup(self):
        self.request.settimeout(4)
        super().setup()

    def respond(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    def do_POST(self):
        self.server.observed["postRequests"] += 1
        if self.path != ROUTE:
            self.server.observed["unexpectedRequests"] += 1
            self.respond(404)
            return
        self.server.observed["matchingRoute"] = True
        authorization = self.headers.get_all("Authorization", [])
        if any(value.strip().lower() not in ("", "bearer") for value in authorization):
            self.server.observed["invalidRequests"] += 1
            self.server.observed["invalidReason"] = "unexpected-authorization"
            self.respond(401)
            return
        raw_length = self.headers.get_all("Content-Length", [])
        if (len(raw_length) != 1 or not re.fullmatch(r"[1-9][0-9]{0,5}", raw_length[0])
                or int(raw_length[0]) > MAX_BODY or self.headers.get("Transfer-Encoding")
                or self.headers.get_content_type() != "application/json"):
            self.server.observed["invalidRequests"] += 1
            self.server.observed["invalidReason"] = "body-framing"
            self.respond(400)
            return
        size = int(raw_length[0])
        try:
            raw = self.rfile.read(size)
            if len(raw) != size:
                raise ValueError()
            body = json.loads(raw)
            observation = project_request(body, self.server.observed)
        except (TimeoutError, UnicodeError, ValueError, RecursionError):
            observation = None
            self.server.observed["invalidReason"] = "body-read"
        if observation is None:
            self.server.observed["invalidRequests"] += 1
            self.respond(422)
            return
        recorded = self.server.observed
        observation["sentAuthorizationHeader"] = bool(authorization)
        observation["shape"] = request_shape(body)
        if "request" in recorded:
            self.server.observed["matchingWitnessPostsAfterFirst"] += 1
            recorded["allMatchingPostsHadSameBody"] = (
                recorded.get("allMatchingPostsHadSameBody", True)
                and hashlib.sha256(raw).digest() == self.server.first_body
            )
            recorded.setdefault("secondRequest", observation)
        else:
            self.server.first_body = hashlib.sha256(raw).digest()
            recorded["request"] = observation
        ordinal = recorded.get("responsesStarted", 0) + 1
        if ordinal > recorded.get("fixtureResponseLimit", 1):
            recorded["unexpectedRequests"] += 1
            self.respond(422)
            return
        recorded["responsesStarted"] = ordinal
        held = getattr(self.server, "hold_after_first_frame", False)
        frames = stream_frames(ordinal)
        if held:
            frames = frames[:1]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for frame in frames:
            self.wfile.write(f"{len(frame):x}\r\n".encode() + frame + b"\r\n")
            self.wfile.flush()
        if held:
            recorded["responseFramesSent"] += 1
            self.close_connection = True
            self.connection.settimeout(8)
            try:
                recorded["upstreamClosedByClient"] = self.connection.recv(1, socket.MSG_PEEK) == b""
            except (TimeoutError, OSError):
                recorded["upstreamClosedByClient"] = False
            return
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()
        recorded["responseFramesSent"] += len(frames)

    def do_GET(self):
        self.server.observed["unexpectedRequests"] += 1
        self.respond(404)


@contextmanager
def fixture(observed, hold_after_first_frame=False):
    with HTTPServer(("127.0.0.1", PORT), FixtureHandler) as endpoint:
        endpoint.observed = observed
        endpoint.hold_after_first_frame = hold_after_first_frame
        worker = Thread(target=endpoint.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        worker.start()
        try:
            yield
        finally:
            endpoint.shutdown()
            worker.join(timeout=5)
            assert not worker.is_alive(), "fixture worker stopped"


def validate_profile(control, context_limit, output_limit, tools=False):
    for _ in range(20):
        model = fetch(control, "GET", "/api/model/default" + LOCATION_QUERY)["data"]
        if model is not None:
            break
        sleep(0.1)
    assert model and model["providerID"] == PROVIDER and model["modelID"] == MODEL, "model"
    assert model["enabled"] is True and model["limit"]["output"] == output_limit, "model limit"
    assert model["limit"]["context"] == context_limit, "model context limit"
    assert model["compatibility"]["maxTokensField"] == "max_tokens", "token field"
    assert model["capabilities"]["tools"] is tools, "tool capability"
    provider = fetch(control, "GET", f"/api/provider/{PROVIDER}" + LOCATION_QUERY)["data"]
    assert provider["id"] == PROVIDER and provider["settings"]["baseURL"] == ORIGIN, "origin"


def transcript(messages, prompt_id):
    assert type(messages) is list and len(messages) <= 20, "message list bound"
    issued = [item for item in messages if item.get("id") == prompt_id]
    assert len(issued) == 1 and issued[0]["type"] == "user" and issued[0]["text"] == PROMPT, "prompt correlation"
    assistants = [item for item in messages if item.get("type") == "assistant"]
    terminals = [item for item in messages if item.get("type") == "idle"]
    observation = {"samePromptFound": True, "assistantCount": len(assistants),
                   "terminalCount": len(terminals)}
    if len(assistants) == 1:
        message = assistants[0]
        content = message.get("content", [])
        plain = "".join(part.get("text", "") for part in content if part.get("type") == "text")
        ordinal = {REPLY: 1, SECOND_REPLY: 2}.get(plain)
        observation.update(
            fixtureTextObserved=ordinal is not None and all(part.get("type") == "text" for part in content),
            fixtureReplyOrdinal=ordinal,
            stopObserved=message.get("finish") == "stop" and bool(message.get("time", {}).get("completed")),
            errorObserved="error" in message,
            usageProjectionObserved="tokens" in message,
            fixtureUsageMatches=isinstance(message.get("tokens"), dict)
            and message["tokens"].get("input") == 4 and message["tokens"].get("output") == 2,
        )
    if len(terminals) == 1:
        terminal = terminals[0]
        observation["terminalKind"] = "idle"
        observation["terminalOutcome"] = terminal.get("outcome") if terminal.get("outcome") in (
            "succeeded", "failed", "interrupted") else "unknown"
        error = terminal.get("error")
        if type(error) is dict:
            status = error.get("status")
            observation["terminalHttpStatus"] = status if type(status) is int and 100 <= status <= 599 else None
    return observation


def capture_events(control, session_id, events, ready):
    try:
        with request(*control, "GET", "/api/event") as stream:
            assert stream.status == 200 and stream.headers.get_content_type() == "text/event-stream"
            for _ in range(160):
                line = stream.readline(16385)
                if not line:
                    events["ended"] = "closed"
                    return
                assert len(line) <= 16384
                if not line.startswith(b"data:"):
                    continue
                event = json.loads(line[5:])
                kind = event.get("type")
                if kind == "server.connected":
                    events["connected"] = True
                    ready.set()
                    continue
                data = event.get("data")
                if kind not in EVENT_TYPES or type(data) is not dict or data.get("sessionID") != session_id:
                    continue
                projected = {"type": kind}
                if kind == "session.usage.recorded" and data.get("source") in ("title", "generate", "compaction"):
                    projected["source"] = data["source"]
                if kind in ("session.text.ended", "session.renamed"):
                    text = data.get("text" if kind == "session.text.ended" else "title")
                    projected["fixtureReplyOrdinal"] = 1 if text == REPLY else 2 if text == SECOND_REPLY else None
                if kind == "session.retry.scheduled" and type(data.get("attempt")) is int:
                    projected["attempt"] = data["attempt"]
                if kind.startswith("session.compaction.") and data.get("reason") in ("auto", "manual"):
                    projected["reason"] = data["reason"]
                events["correlated"].append(projected)
                if kind in TERMINAL_EVENTS:
                    events["terminalObserved"] = True
                    # The stream is closed by the caller's owned stdio process.
            events["ended"] = "line-limit"
    except (AssertionError, OSError, ValueError, KeyError, TypeError):
        events["ended"] = "read-incomplete"
    finally:
        ready.set()


def run(binary_sha256, profile, mode):
    assert mode in ("baseline", "compare-two", "wide-context", "session-without-tools", "interrupt-active")
    interrupt = mode == "interrupt-active"
    no_tools = mode in ("session-without-tools", "interrupt-active")
    response_limit = 1 if mode == "baseline" or interrupt else 2
    context_limit = 32768 if mode == "wide-context" or no_tools else 4096
    observed = {"postRequests": 0, "unexpectedRequests": 0, "invalidRequests": 0,
                "matchingWitnessPostsAfterFirst": 0, "responseFramesSent": 0,
                "fixtureResponseLimit": response_limit}
    receipt = {"status": "FAIL", "phase": "isolation", "fixture": observed,
               "realModelCalls": 0, "providerCredentialsConfigured": False}
    listener = None
    try:
        drop_agent()
        assert os.getuid() == os.getgid() == 1000, "guest identity"
        assert {path.name for path in Path("/sys/class/net").iterdir()} == {"lo"}, "loopback only"
        with Path(BINARY).open("rb") as handle:
            digest = hashlib.file_digest(handle, "sha256").hexdigest()
        assert digest == binary_sha256, "binary digest"
        version = subprocess.check_output([BINARY, "--version"], timeout=5, text=True).strip()
        assert version == "opencode v2.3.0", "binary version"
        receipt.update(version=version, binarySha256=digest, guestLoopbackOnly=True, uid=os.getuid())
        receipt["phase"] = "runtime-contract"
        with fixture(observed, hold_after_first_frame=interrupt), server(profile=profile) as control:
            spec = fetch(control, "GET", "/openapi.json")
            operations = OPERATIONS + ((("post", "/api/session/{sessionID}/interrupt", "session.interrupt"),)
                                       if interrupt else ())
            for method, path, name in operations:
                assert spec["paths"][path][method]["operationId"] == name, "runtime OpenAPI"
            validate_profile(control, context_limit, 64)
            receipt["recipeModelContextTokens"] = context_limit
            receipt["recipeMaximumOutputTokens"] = 64
            receipt["operations"] = [name for _, _, name in operations]
            receipt["phase"] = "prompt"
            creation = {"title": "Crewmunk local wire witness", "location": {"directory": "/state/work"}}
            if no_tools:
                creation["permissions"] = [{"action": "*", "resource": "*", "effect": "deny"}]
            created = fetch(control, "POST", "/api/session", creation)["data"]
            if no_tools:
                assert created["permissions"] == creation["permissions"], "session permission"
                receipt["sessionWideLocalPermissionDenied"] = True
            session_id = created["id"]
            assert re.fullmatch(r"ses_[A-Za-z0-9_-]{1,124}", session_id), "session identity"
            path = f"/api/session/{session_id}"
            if mode != "baseline":
                events = {"connected": False, "correlated": [], "terminalObserved": False}
                receipt["liveEvents"] = events
                ready = Event()
                listener = Thread(target=capture_events, args=(control, session_id, events, ready), daemon=True)
                listener.start()
                assert ready.wait(3) and events["connected"], "event subscription not ready"
            prompt_id = "msg_" + secrets.token_hex(12)
            admitted = fetch(control, "POST", path + "/prompt", {"id": prompt_id, "text": PROMPT})["data"]
            assert admitted["id"] == prompt_id, "prompt identity"
            if interrupt:
                receipt["phase"] = "interrupt-active"
                first_token = {"type": "session.step.first-token"}
                deadline = monotonic() + 4
                while first_token not in events["correlated"] and monotonic() < deadline:
                    sleep(0.025)
                assert first_token in events["correlated"], "native first token before interrupt"
                assert observed["responseFramesSent"] == 1 and not events["terminalObserved"], "held stream active"
                assert "upstreamClosedByClient" not in observed, "peer closed before interrupt"
                cancelled = fetch(control, "POST", path + "/interrupt?resume=false")
                assert cancelled == {"interrupted": True}, "native active interrupt"
                receipt["activeInterruptAcknowledged"] = True
            receipt["phase"] = "wait"
            try:
                with request(*control, "POST", f"/api/experimental/session/{session_id}/wait") as ready:
                    receipt["waitHttpStatus"] = ready.status
            except TimeoutError:
                receipt["waitTimedOut"] = True
            receipt["phase"] = "transcript"
            messages = fetch(control, "GET", path + "/message?order=asc&limit=20")["data"]
            final = transcript(messages, prompt_id)
            receipt["transcript"] = final
            if mode != "baseline":
                saved = fetch(control, "GET", path)["data"]
                assert saved["id"] == session_id, "session identity after wait"
                if interrupt:
                    receipt["sameSessionAfterInterrupt"] = True
                    idle = fetch(control, "POST", path + "/interrupt?resume=false")
                    assert idle == {"interrupted": False}, "idle repeat does not restart"
                    receipt["idleRepetitionAcknowledged"] = True
                    # Ending stdio also kills the client. The closure must precede that shutdown.
                    deadline = monotonic() + 1.5
                    while "upstreamClosedByClient" not in observed and monotonic() < deadline:
                        sleep(0.025)
                    receipt["upstreamClosedBeforeRuntimeShutdown"] = observed.get("upstreamClosedByClient") is True
                    receipt["upstreamObservationAfterIdleMs"] = 1500
                else:
                    receipt["titleFixtureReplyOrdinal"] = {REPLY: 1, SECOND_REPLY: 2}.get(saved["title"])
        receipt["stdioShutdowns"] = 1
        assert receipt.get("waitHttpStatus") == 204, "wait outcome"
        receipt["phase"] = "fixture-count"
        posts = observed["postRequests"]
        assert 1 <= posts <= response_limit and observed["unexpectedRequests"] == observed["invalidRequests"] == 0, "request count"
        if interrupt:
            assert posts == 1 and observed["responseFramesSent"] == 1, "one incomplete response"
            listener.join(timeout=2)
            assert not listener.is_alive(), "live reader did not stop"
            kinds = [record["type"] for record in events["correlated"]]
            assert kinds.count("session.execution.interrupted") == 1 and not any(
                kind in kinds for kind in ("session.execution.succeeded", "session.retry.scheduled")
            ), "interrupt event"
            assert final.get("terminalOutcome") == "interrupted" and final["assistantCount"] <= 1 \
                and not final.get("stopObserved"), "interrupted idle record"
            assert observed["request"]["maxTokensMatchesRelayContract"], "bounded request"
            receipt["sessionInterruptionObserved"] = True
            receipt["phase"] = "upstream-release"
            assert receipt["upstreamClosedBeforeRuntimeShutdown"], "provider connection not closed by interrupt"
        else:
            assert final.get("fixtureTextObserved") and final.get("stopObserved"), "fixed reply not observed"
            assert final.get("terminalOutcome") == "succeeded", "successful idle record"
            assert observed["responseFramesSent"] == 4 * posts, "response frames"
        if mode == "session-without-tools":
            listener.join(timeout=2)
            assert not listener.is_alive(), "live reader did not stop"
            outbound = observed["request"]
            assert posts == 1 and outbound["maxTokens"] == 64 and outbound["maxTokensMatchesRelayContract"], "one bounded request"
            assert outbound["usageRequested"] and not final["errorObserved"], "reply completed with usage requested"
            assert events["terminalObserved"] and {"type": "session.execution.succeeded"} in events["correlated"]
            assert {"type": "session.text.ended", "fixtureReplyOrdinal": 1} in events["correlated"]
            assert final["fixtureReplyOrdinal"] == 1 and final["fixtureUsageMatches"], "first fixture reply and usage"
        receipt.update(status="PASS", phase="complete")
    except (AssertionError, KeyError, OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
        receipt["failure"] = str(error) if type(error) is AssertionError else type(error).__name__
    finally:
        if listener is not None:
            listener.join(timeout=2)
            receipt["liveEventsReaderStopped"] = not listener.is_alive()
            if listener.is_alive():
                receipt.update(status="FAIL", phase="event-cleanup", failure="live reader did not stop")
    return receipt


if __name__ == "__main__":
    print(json.dumps(run(EXPECTED_SHA256, RECIPE_PROFILE, RECIPE_MODE)))
