"""Guest-side part of the E4 adapter smoke test, loaded beside session_probe.py."""
import base64
import re
import sys

SESSION_PATH = re.compile(r"/api/session/ses_[A-Za-z0-9_-]{1,124}")
TRANSCRIPT_SUFFIX = "/message?order=asc&limit=20"
WITNESS_PERMISSIONS = [
    {"action": "*", "resource": "*", "effect": "deny"},
    {"action": "edit", "resource": "witness.py", "effect": "allow"},
]
# R2: packages/executors OPENCODE_REAL_TASK_EDIT_POLICY and its 64-message read.
REAL_TASK_PERMISSIONS = [
    {"action": "*", "resource": "*", "effect": "deny"},
    {"action": "read", "resource": "**", "effect": "allow"},
    {"action": "edit", "resource": "**", "effect": "allow"},
    {"action": "edit", "resource": ".git/**", "effect": "deny"},
    {"action": "edit", "resource": ".github/**", "effect": "deny"},
]
REAL_TASK_TRANSCRIPT_SUFFIX = "/message?order=asc&limit=64"




def control_action(frame, scoped=False, observing=False, permissions=WITNESS_PERMISSIONS):
    method, path, body = frame.get("method"), frame.get("path"), frame.get("body")
    if not isinstance(path, str):
        return None
    if method == "GET" and SESSION_PATH.fullmatch(path) and body is None:
        return "read"
    if (scoped and observing and method == "GET" and body is None
            and path.endswith(TRANSCRIPT_SUFFIX)
            and SESSION_PATH.fullmatch(path.removesuffix(TRANSCRIPT_SUFFIX))):
        return "transcript"
    if method == "POST" and path == "/api/session" and isinstance(body, dict):
        identifier = body.get("id")
        keys = {"id", "title", "location"}
        if scoped:
            keys.add("permissions")
        if (set(body) == keys and isinstance(identifier, str)
                and SESSION_PATH.fullmatch(path + "/" + identifier)
                and body["title"] == "Crewmunk transport witness"
                and body["location"] == {"directory": "/state/work"}
                and (not scoped or body["permissions"] == permissions)):
            return "create"
    suffix = "/interrupt?resume=false"
    if (method == "POST" and path.endswith(suffix) and body is None
            and SESSION_PATH.fullmatch(path.removesuffix(suffix))):
        return "interruption"
    return None


def exchange_frames(details, pause_after_creation=False, scoped=False, observing=False):
    for _ in range(8):
        line = sys.stdin.buffer.readline(8193)
        if not line:
            return False
        assert len(line) <= 8192 and line.endswith(b"\n")
        frame = json.loads(line)
        action = control_action(frame, scoped=scoped, observing=observing)
        assert action and (action != "create" or pause_after_creation)
        with request(*details, frame["method"], frame["path"], frame.get("body")) as response:
            payload = response.read(65537)
            assert len(payload) <= 65536
            print(json.dumps({
                "status": response.status,
                "contentType": response.headers["Content-Type"],
                "payload": base64.b64encode(payload).decode(),
            }), flush=True)
        if action == "create":
            return True
    raise RuntimeError("control fixture request limit")


def control_probe(expected_sha256, scoped=False, observing=False):
    drop_agent()
    assert os.getuid() == os.getgid() == 1000
    with Path(BINARY).open("rb") as binary:
        assert hashlib.file_digest(binary, "sha256").hexdigest() == expected_sha256
    with server() as first:
        print('{"ready":true}', flush=True)
        assert exchange_frames(first, pause_after_creation=True, scoped=scoped), "missing native create"
    with server() as second:
        print('{"restarted":true}', flush=True)
        assert not exchange_frames(second, scoped=scoped, observing=observing)
    print('{"stdioShutdowns":2}', flush=True)
