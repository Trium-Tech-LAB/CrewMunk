"""Exercise the built Node adapter against one real, no-network Linux guest."""
import base64
import hashlib
import hmac
import json
import os
import secrets
import select
import socket
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from time import monotonic

from control_probe import TRANSCRIPT_SUFFIX, WITNESS_PERMISSIONS, control_action

from qualify_session import CLI, SOURCE, main

HERE = Path(__file__).resolve().parent
GUEST = HERE / "control_probe.py"
CLIENT = HERE / "control-client-recipe.mjs"
BROKER = HERE / "control-broker-recipe.mjs"
MAX_PAYLOAD = 96 * 1024


def read_frame(child, buffered, timeout=15, *, max_payload=MAX_PAYLOAD, object_pairs_hook=None):
    deadline = monotonic() + timeout
    while b"\n" not in buffered:
        if len(buffered) >= max_payload:
            raise RuntimeError("guest control frame exceeded its limit")
        remaining = deadline - monotonic()
        if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
            raise RuntimeError("guest control frame timed out")
        chunk = os.read(child.stdout.fileno(), min(8192, max_payload - len(buffered)))
        if not chunk:
            raise RuntimeError("guest control channel closed")
        buffered.extend(chunk)
    end = buffered.index(b"\n")
    if end >= max_payload:
        raise RuntimeError("guest control frame exceeded its limit")
    line = bytes(buffered[:end])
    del buffered[:end + 1]
    return json.loads(line, object_pairs_hook=object_pairs_hook)



def expect_eof(stream, buffered, timeout=5):
    if buffered:
        raise RuntimeError("unexpected bytes after guest frame")
    if not select.select([stream], [], [], timeout)[0]:
        raise RuntimeError("guest control EOF timed out")
    if os.read(stream.fileno(), 1):
        raise RuntimeError("unexpected bytes after guest frame")


def bridge_control(identity, binary_sha256, mode="client"):
    private_process = mode != "client"
    observing = mode == "worker-observe"
    scoped = mode in ("worker-scoped", "worker-observe")
    recipe = BROKER if private_process else CLIENT
    recipe_args = ["--worker", "--scoped"] if scoped else ["--worker"] if mode == "worker" else []
    if observing:
        recipe_args.append("--observe")
    expected_counts = {
        "create": 1, "read": 1 if private_process else 2, "interruption": 0 if private_process else 1,
    }
    if observing:
        expected_counts["transcript"] = 1
    password = secrets.token_hex(24)
    expected = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
    # Load the shared guest helper in the same namespace without executing its CLI.
    code = (
        "import sys; sys.path.insert(0, '/opt/e4')\n"
        f"namespace = {{'__name__': 'fixture'}}; exec({SOURCE.read_text()!r}, namespace)\n"
        f"exec({GUEST.read_text()!r}, namespace)\n"
        f"namespace['control_probe']({binary_sha256!r}, {scoped!r}, {observing!r})\n"
    )
    counts = {"create": 0, "read": 0, "interruption": 0}
    if observing:
        counts["transcript"] = 0
    session_path = None
    failures = []
    buffered = bytearray()
    with subprocess.Popen(
        [CLI, "exec", "-i", identity, "python3", "-I", "-c", code],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0,
    ) as child:
        try:
            assert read_frame(child, buffered) == {"ready": True}

            class FixtureBridge(BaseHTTPRequestHandler):
                def setup(self):
                    super().setup()
                    self.connection.settimeout(5)

                def log_message(self, *_):
                    pass

                def handle_control(self):
                    nonlocal session_path
                    action = None
                    try:
                        if not hmac.compare_digest(self.headers.get("Authorization", ""), expected):
                            self.send_error(401)
                            return
                        method, path = self.command, self.path
                        frame = {"method": method, "path": path}
                        lengths = self.headers.get_all("Content-Length", [])
                        if "Transfer-Encoding" in self.headers or len(lengths) > 1:
                            self.send_error(400)
                            return
                        declared = lengths[0] if lengths else "0"
                        if len(declared) > 4 or not declared.isascii() or not declared.isdigit():
                            self.send_error(400)
                            return
                        size = int(declared)
                        if method == "POST" and path == "/api/session":
                            assert 0 < size <= 1024
                            raw = self.rfile.read(size)
                            assert len(raw) == size
                            frame["body"] = json.loads(raw)
                        elif size:
                            self.send_error(400)
                            return
                        action = control_action(frame, scoped=scoped, observing=observing)
                        if action is None:
                            self.send_error(404)
                            return
                        if observing and action != "create":
                            assert session_path is not None and (
                                (action == "read" and path == session_path)
                                or (action == "transcript" and path == session_path + TRANSCRIPT_SUFFIX)
                            ), "unexpected read in observation recipe"
                        counts[action] += 1
                        assert action != "create" or counts[action] == 1
                        child.stdin.write(json.dumps(frame).encode() + b"\n")
                        observed = read_frame(child, buffered)
                        payload = base64.b64decode(observed["payload"], validate=True)
                        content_type = observed["contentType"]
                        assert content_type in ("application/json", "application/json; charset=utf-8")
                        if action == "create":
                            if observed["status"] != 200:
                                raise RuntimeError(f"create HTTP {int(observed['status'])}")
                            if scoped:
                                session = json.loads(payload)["data"]
                                assert session["id"] == frame["body"]["id"]
                                assert session["permissions"] == WITNESS_PERMISSIONS
                                session_path = "/api/session/" + session["id"]
                            assert read_frame(child, buffered) == {"restarted": True}
                            self.connection.shutdown(socket.SHUT_RDWR)
                            return
                        if action == "transcript":
                            decoded = json.loads(payload)
                            if observed["status"] != 200 or decoded != {
                                "data": [], "cursor": {"previous": None, "next": None},
                            }:
                                data = decoded.get("data") if isinstance(decoded, dict) else None
                                cursor = decoded.get("cursor") if isinstance(decoded, dict) else None
                                raise RuntimeError(
                                    f"native transcript HTTP {int(observed['status'])}, "
                                    f"dataCount={len(data) if isinstance(data, list) else 'unknown'}, "
                                    f"cursorType={type(cursor).__name__}, "
                                    f"previousType={type(cursor.get('previous')).__name__ if isinstance(cursor, dict) else 'unknown'}, "
                                    f"nextType={type(cursor.get('next')).__name__ if isinstance(cursor, dict) else 'unknown'}"
                                )
                        self.send_response(observed["status"])
                        self.send_header("Content-Type", content_type)
                        self.send_header("Content-Length", str(len(payload)))
                        self.end_headers()
                        self.wfile.write(payload)
                    except RuntimeError as error:
                        failures.append(str(error))
                        self.close_connection = True
                    except (AssertionError, KeyError, ValueError, OSError, TypeError) as error:
                        failures.append(f"native exchange refused ({self.command}, {action}, {type(error).__name__})")
                        self.close_connection = True

                do_GET = handle_control
                do_POST = handle_control

            with HTTPServer(("127.0.0.1", 0), FixtureBridge) as http:
                service = Thread(target=http.serve_forever, daemon=True)
                service.start()
                try:
                    result = subprocess.run(
                        ["node", str(recipe), *recipe_args],
                        env={"PATH": os.environ["PATH"],
                             "CREWMUNK_CONTROL_RECIPE_ORIGIN": f"http://127.0.0.1:{http.server_port}",
                             "CREWMUNK_CONTROL_RECIPE_PASSWORD": password},
                        capture_output=True, timeout=40,
                    )
                    assert not failures, failures[0]
                    assert result.returncode == 0, f"adapter assertions failed after {counts}"
                finally:
                    http.shutdown()
                    service.join(timeout=2)
            assert counts == expected_counts
            child.stdin.close()
            assert read_frame(child, buffered) == {"stdioShutdowns": 2}
            assert child.wait(timeout=5) == 0
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
    assert len(result.stdout) <= 1024
    return dict(json.loads(result.stdout), nativeRequests=counts, stdioShutdowns=2,
                **({"nativeCreatePermissionsMatched": True} if scoped else {}),
                **({"nativeEmptyTranscriptWithNoPrompt": True} if observing else {}),
                binarySha256=binary_sha256,
                recipeSourcesSha256={p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                                     for p in (SOURCE, GUEST, recipe, Path(__file__))})


if __name__ == "__main__":
    args = sys.argv[1:]
    if args not in ([], ["--broker"], ["--worker"], ["--worker-scoped"], ["--worker-observe"]):
        raise SystemExit("Usage: qualify_control.py [--broker|--worker|--worker-scoped|--worker-observe]")
    mode = args[0][2:] if args else "client"
    main(lambda identity, binary_sha256: bridge_control(identity, binary_sha256, mode=mode))
