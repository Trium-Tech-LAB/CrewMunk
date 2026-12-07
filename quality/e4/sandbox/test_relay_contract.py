"""OpenCode 2.3.0 wire fixture through the real bridge and the local recipe relay."""
import base64
import http.client
import io
import json
import select
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

from host_bridge import forward_frames
import metered_dispatch_recipe
from metered_dispatch_recipe import check_ledger
from qualify_edit_probe import CALL, TARGET, edit_args, fixture
from qualify_wire_probe import MODEL, PROMPT, SECOND_REPLY

DIRECTORY = Path(__file__).resolve().parent
ATTEMPT_ID = "00000000-0000-4000-8000-000000000001"
BRIDGE = """
import json
from http.server import HTTPServer
from bridge import Bridge

with HTTPServer(("127.0.0.1", 0), Bridge) as server:
    print(json.dumps({"port": server.server_port}), flush=True)
    server.serve_forever()
"""


@contextmanager
def child(argv):
    with subprocess.Popen(argv, cwd=DIRECTORY, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def read_message(process):
    if not select.select([process.stdout], [], [], 5)[0]:
        raise TimeoutError("recipe subprocess did not answer")
    return json.loads(process.stdout.readline(2049))


def control(process, operation, **fields):
    process.stdin.write(json.dumps({"op": operation, **fields}).encode() + b"\n")
    process.stdin.flush()
    reply = read_message(process)
    if reply.get("ok") is not True:
        raise RuntimeError("recipe control request refused")
    return reply


def request(port, path, body):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("POST", path, body, {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            return response.status, response.headers["Content-Type"], response.read(32769)
    finally:
        connection.close()


def edit_dialogue(attempt):
    call = {"id": CALL, "type": "function", "function": {
        "name": "edit", "arguments": json.dumps(edit_args(TARGET)),
    }}
    messages = [{"role": "user", "content": PROMPT}]
    continued = [*messages, {"role": "assistant", "tool_calls": [call]},
                 {"role": "tool", "tool_call_id": CALL, "content": "édité"}]
    body = {"model": MODEL, "stream": True, "stream_options": {"include_usage": True},
            "max_tokens": 64, "tools": [{"type": "function", "function": {"name": "edit"}}]}
    request_frames = b"".join(json.dumps({"id": i, "stream": True, "body":
        base64.b64encode(json.dumps({**body, "messages": prompt}).encode()).decode()
    }).encode() + b"\n" for i, prompt in enumerate((messages, continued), 1))
    bridge = SimpleNamespace(stdout=io.BytesIO(request_frames), stdin=io.BytesIO())
    delivered, fingerprints = [], []
    forward_frames(bridge, attempt["baseUrl"], attempt["capability"], attempt["id"],
                   delivered, fingerprints=fingerprints)
    return bridge, delivered, fingerprints


class RelayContract(unittest.TestCase):
    def test_native_profile_declares_one_bounded_recipe_destination(self):
        config = json.loads((DIRECTORY / "opencode-relay.recipe.json").read_bytes())
        self.assertEqual(config["model"], "crewmunk-recipe/deepseek-v4.1-flash")
        self.assertEqual(list(config["providers"]), ["crewmunk-recipe"])
        provider = config["providers"]["crewmunk-recipe"]
        self.assertEqual(provider["package"], "@opencode/ai/providers/openai-compatible")
        self.assertEqual(provider["settings"], {"baseURL": "http://127.0.0.1:18080/v1"})
        self.assertEqual(list(provider["models"]), ["deepseek-v4.1-flash"])
        model = provider["models"]["deepseek-v4.1-flash"]
        self.assertEqual(model["compatibility"]["maxTokensField"], "max_tokens")
        self.assertEqual(model["limit"]["output"], 64)
        self.assertFalse(model["capabilities"]["tools"])
        self.assertFalse(config["warming"])
        self.assertEqual(config["share"], "disabled")
        self.assertEqual(config["update"], "disable")
        self.assertEqual(config["policies"], [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            {"action": "provider.use", "resource": "crewmunk-recipe", "effect": "allow"},
            {"action": "plugin.use", "resource": "*", "effect": "deny"},
            {"action": "mcp.use", "resource": "*", "effect": "deny"},
            {"action": "tool.use", "resource": "*", "effect": "deny"},
        ])

    def test_metered_edit_roundtrip_preserves_the_two_usage_receipts(self):
        observed = dict(postRequests=0, refusedRequests=0, responsesStarted=0, framesWritten=0)
        authorization = "Bearer recipe-public-synthetic-no-provider"
        with tempfile.TemporaryDirectory(prefix="crewmunk-e4-metered-test-") as directory:
            state = Path(directory).resolve()
            with fixture(observed, TARGET, metered=(ATTEMPT_ID, authorization)) as port:
                with child(["node", "relay-recipe.mjs", str(state), "--edit-upstream", str(port)]) as relay:
                    self.assertEqual(read_message(relay), {"ready": True})
                    attempt = control(relay, "begin", id=ATTEMPT_ID)["attempt"]
                    bridge, delivered, fingerprints = edit_dialogue(attempt)
                    control(relay, "finish", id=ATTEMPT_ID)
                    control(relay, "close")
                    relay.stdin.close()
                    self.assertEqual(relay.wait(timeout=5), 0)
            ledger = json.loads((state / "budget.json").read_bytes())
        rendered = b"".join(base64.b64decode(value["body"]) for value in
            map(json.loads, bridge.stdin.getvalue().splitlines()) if value.get("stream") == "chunk")
        self.assertIn(CALL.encode(), rendered)
        self.assertIn(SECOND_REPLY.encode(), rendered)
        self.assertEqual([r["delivery"] for r in delivered], ["complete", "complete"])
        self.assertEqual(observed["postRequests"], 2)
        self.assertTrue(observed["secondRequestCorrelatedToEditResult"])
        self.assertEqual(ledger["reservedMicros"], 200000)
        self.assertEqual([c["fingerprint"] for c in ledger["calls"]], fingerprints)
        self.assertEqual([c["status"] for c in ledger["calls"]], ["completed", "completed"])
        proof = check_ledger(ledger, ATTEMPT_ID, delivered, fingerprints)
        self.assertEqual([usage["costUsd"] for usage in proof["syntheticUsage"]], [0, 0])
        with self.assertRaises(AssertionError):
            check_ledger(ledger, ATTEMPT_ID, delivered, fingerprints[::-1])

    def test_reopened_edit_relay_preserves_metered_calls_and_refuses_the_fifth(self):
        metered_session = getattr(metered_dispatch_recipe, "metered_session", None)
        self.assertTrue(callable(metered_session), "missing reopened metered relay")
        second_id = "00000000-0000-4000-8000-000000000002"
        with tempfile.TemporaryDirectory(prefix="crewmunk-e4-shared-metered-test-") as directory:
            state = Path(directory).resolve()
            with metered_session(state, ATTEMPT_ID, "first") as (first, finish):
                _, delivered, fingerprints = edit_dialogue(first)
                first_proof = finish(delivered, fingerprints)
            first_ledger = json.loads((state / "budget.json").read_bytes())
            with metered_session(state, second_id, "second") as (second, finish):
                self.assertNotEqual(first["capability"], second["capability"])
                _, delivered, fingerprints = edit_dialogue(second)
                second_proof = finish(delivered, fingerprints)
            second_ledger = json.loads((state / "budget.json").read_bytes())
            self.assertFalse((state / "previous-recipe-capability").exists())
            self.assertEqual(second_ledger["attempts"][:1], first_ledger["attempts"])
            self.assertEqual(second_ledger["calls"][:2], first_ledger["calls"])
            self.assertEqual(len(second_ledger["calls"]), 4)
            self.assertEqual(second_ledger["reservedMicros"], 5000000)
            self.assertEqual(second_proof["previousBudgetSha256"], first_proof["durableBudgetSha256"])
            self.assertTrue(second_proof["previousCapabilityRejected"])
            self.assertTrue(second_proof["budgetLimitRefusedBeforeUpstream"])
            self.assertNotIn(second["capability"], json.dumps(second_proof))
            self.assertNotIn(first["capability"], json.dumps(second_proof))

    def test_bridge_routes_one_complete_stream_and_rejects_before_reservation(self):
        body = {
            "model": "deepseek-v4.1-flash",
            "messages": [{"role": "user", "content": "PUBLIC_INERT_RECIPE"}],
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        accepted = json.dumps({**body, "max_tokens": 64}).encode()
        rejected = json.dumps({**body, "max_completion_tokens": 64}).encode()

        with tempfile.TemporaryDirectory(prefix="crewmunk-e4-wire-") as directory:
            state = Path(directory).resolve() / "state"
            state.mkdir(mode=0o700)
            ledger = state / "budget.json"
            with child(["node", "relay-recipe.mjs", str(state)]) as relay:
                self.assertEqual(read_message(relay), {"ready": True})
                attempt = control(relay, "begin", id=ATTEMPT_ID)["attempt"]
                original_ledger = ledger.read_bytes()
                receipts = []
                with child([sys.executable, "-B", "-c", BRIDGE]) as bridge:
                    port = read_message(bridge)["port"]
                    forwarder = threading.Thread(
                        target=forward_frames,
                        args=(bridge, attempt["baseUrl"], attempt["capability"], ATTEMPT_ID, receipts),
                        daemon=True,
                    )
                    forwarder.start()
                    try:
                        self.assertEqual(request(port, "/v1/models", accepted)[0], 404)
                        relay_port = urlsplit(attempt["baseUrl"]).port
                        self.assertEqual(request(relay_port, "/v1/models", accepted)[0], 404)
                        self.assertEqual(request(relay_port, "/v1/chat/completions", accepted)[0], 401)
                        self.assertEqual(request(port, "/v1/chat/completions", rejected)[0], 422)
                        self.assertEqual(control(relay, "snapshot")["forwarded"], 0)
                        self.assertEqual(ledger.read_bytes(), original_ledger)
                        status, content_type, stream = request(port, "/v1/chat/completions", accepted)
                        self.assertEqual((status, content_type), (200, "text/event-stream"))
                    finally:
                        bridge.terminate()
                        forwarder.join(timeout=5)
                self.assertFalse(forwarder.is_alive())
                self.assertEqual([(r["id"], r["status"]) for r in receipts], [(1, 422), (2, 200)])

                parts = stream.decode().split("\n\n")
                self.assertEqual(len(parts), 5)
                self.assertEqual(parts[-2:], ["data: [DONE]", ""])
                self.assertTrue(all(part.startswith("data: ") for part in parts[:-2]))
                delta, stop, usage = (json.loads(part[6:]) for part in parts[:-2])
                self.assertEqual(delta["choices"][0]["delta"]["content"], "PUBLIC_RECIPE_RESPONSE")
                self.assertEqual(stop["choices"][0]["finish_reason"], "stop")
                self.assertEqual(usage["choices"], [])
                self.assertEqual(usage["usage"], {
                    "prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6, "cost": 0,
                    "opencode": {"billing_source": "go", "list_cost": 0.002, "allowance": 0.003},
                })

                saved = json.loads(ledger.read_bytes())
                self.assertEqual(saved["reservedMicros"], 100000)
                self.assertEqual(saved["calls"][0]["goUsage"], {
                    "model": "deepseek-v4.1-flash", "promptTokens": 4, "completionTokens": 2,
                    "costUsd": 0, "listCostUsd": 0.002, "allowanceUsd": 0.003, "billingSource": "go",
                })
                self.assertEqual(len(saved["calls"]), 1)
                self.assertEqual(saved["calls"][0]["status"], "completed")
                self.assertEqual(saved["calls"][0]["requestKey"], str(uuid.uuid5(uuid.UUID(ATTEMPT_ID), "2")))
                self.assertEqual(control(relay, "snapshot")["forwarded"], 1)

                replay = json.dumps({"id": 2, "body": base64.b64encode(accepted).decode()}).encode()
                transport = SimpleNamespace(stdout=io.BytesIO(replay + b"\n"), stdin=io.BytesIO())
                forward_frames(transport, attempt["baseUrl"], attempt["capability"], ATTEMPT_ID, [])
                self.assertEqual(json.loads(transport.stdin.getvalue())["status"], 409)
                self.assertEqual(control(relay, "snapshot")["forwarded"], 1)
                self.assertEqual(json.loads(ledger.read_bytes()), saved)
                control(relay, "finish", id=ATTEMPT_ID)
                control(relay, "close")
                relay.stdin.close()
                self.assertEqual(relay.wait(timeout=5), 0)


if __name__ == "__main__":
    unittest.main()
