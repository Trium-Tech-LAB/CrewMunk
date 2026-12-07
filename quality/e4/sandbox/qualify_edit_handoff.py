"""Host-only transport and verification for the fixed edit witness."""
import json
import os
import selectors
import signal
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

RECEIVER = Path(__file__).with_name("edit-handoff-recipe.mjs")
MAX_REPORT_BYTES = 8192


def bounded_call(argv, payload, *, max_bytes=MAX_REPORT_BYTES, timeout=110, env=None):
    deadline = monotonic() + timeout
    received = bytearray()
    pending = memoryview(payload)
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, bufsize=0, env=env,
                          start_new_session=True) as child, selectors.DefaultSelector() as io:
        try:
            os.set_blocking(child.stdout.fileno(), False)
            os.set_blocking(child.stdin.fileno(), False)
            io.register(child.stdout, selectors.EVENT_READ)
            if pending:
                io.register(child.stdin, selectors.EVENT_WRITE)
            else:
                child.stdin.close()
            while io.get_map():
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise RuntimeError("handoff pipe deadline")
                for key, mask in io.select(remaining):
                    if mask == selectors.EVENT_WRITE:
                        pending = pending[os.write(key.fd, pending[:4096]):]
                        if not pending:
                            io.unregister(key.fileobj)
                            key.fileobj.close()
                        continue
                    chunk = os.read(key.fd, min(4096, max_bytes + 1 - len(received)))
                    if not chunk:
                        io.unregister(key.fileobj)
                        continue
                    received.extend(chunk)
                    if len(received) > max_bytes:
                        raise RuntimeError("handoff pipe limit")
            if child.wait(timeout=max(0, deadline - monotonic())):
                raise RuntimeError("handoff subprocess refused")
        except BaseException:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            child.wait()
            raise
    return bytes(received)


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field in handoff report")
    return result


def read_guest_report(payload):
    if not payload.endswith(b"\n") or payload.count(b"\n") != 1:
        raise ValueError("expected one handoff frame")

    def reject_constant(_):
        raise ValueError("invalid number in handoff report")

    return json.loads(payload, object_pairs_hook=unique_object, parse_constant=reject_constant)


def verify_handoff(artifact):
    payload = json.dumps(artifact, separators=(",", ":"), allow_nan=False).encode("ascii") + b"\n"
    with TemporaryDirectory(prefix="crewmunk-e4-handoff-host-") as scratch:
        env = {"PATH": os.environ["PATH"], "TMPDIR": scratch, "LC_ALL": "C"}
        result = bounded_call(["node", str(RECEIVER)], payload, max_bytes=2048, timeout=20, env=env)
    result = json.loads(result)
    if type(result) is not dict or result.get("status") != "PASS":
        raise RuntimeError("host artifact validation refused")
    return result
