"""Pilot mode of the dispatch harness, offline: the relay input pipe, the bridge pair and the
reconciliation of request counts. No container, VM or provider."""
import http.client
import http.server
import io
import json
import queue
import sys
import tempfile
import threading
import unittest
import uuid
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import bridge
import dispatch_recipe_probe as probe
import metered_dispatch_recipe as metered
import qualify_wire_probe
from qualify_dispatch_recipe import (
    PILOT_MAX_CALLS,
    CallBound,
    egress_failures,
    handoff_session,
    run_worker,
    worker_command,
    worker_receipt,
    write_pilot_handoff,
)
from qualify_edit import edit_profile, pilot_profile
from qualify_wire import PROFILE
from session_probe import LOCATION_QUERY

ATTEMPT = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59"
CAPABILITY = "A" * 43
STREAM = b'data: {"model":"deepseek-v4.1-flash","choices":[]}\n\ndata: [DONE]\n\n'


def relay_input(**overrides):
    value = {"baseUrl": "http://127.0.0.1:43123/v1", "capability": CAPABILITY, "attemptId": ATTEMPT}
    return io.BytesIO(json.dumps({**value, **overrides}).encode() + b"\n")


class PilotInput(unittest.TestCase):
    def test_the_relay_url_capability_and_attempt_come_from_one_bounded_pipe_line(self):
        self.assertEqual(metered.read_pilot_relay(relay_input()), {
            "baseUrl": "http://127.0.0.1:43123/v1", "capability": CAPABILITY, "attemptId": ATTEMPT,
        })
        for bad in (relay_input(baseUrl="http://10.0.0.1:43123/v1"),
                    relay_input(baseUrl="https://127.0.0.1:43123/v1"),
                    relay_input(capability="short"),
                    relay_input(attemptId=ATTEMPT.upper()),
                    relay_input(extra=True),
                    io.BytesIO(b"{}\n"),
                    io.BytesIO(json.dumps({"baseUrl": "x" * 600}).encode() + b"\n"),
                    io.BytesIO(json.dumps({"baseUrl": "http://127.0.0.1:1/v1", "capability": CAPABILITY,
                                           "attemptId": ATTEMPT}).encode())):
            with self.assertRaises(ValueError):
                metered.read_pilot_relay(bad)


class PilotReconciliation(unittest.TestCase):
    def test_guest_assigned_ids_must_match_the_host_receipts(self):
        complete = [{"id": i, "status": 200, "delivery": "complete"} for i in (1, 2)]
        self.assertEqual(metered.pilot_reconciliation(complete), {
            "guestBridgeRequests": 2, "hostBridgeReceipts": 2, "allDelivered": True,
        })
        gap = [{"id": 1, "status": 200, "delivery": "complete"}, {"id": 3, "status": 200, "delivery": "complete"}]
        self.assertEqual(metered.pilot_reconciliation(gap)["guestBridgeRequests"], 3)
        self.assertEqual(metered.pilot_reconciliation(gap)["hostBridgeReceipts"], 2)
        cut = complete[:1] + [{"id": 2, "status": 200, "delivery": "interrupted"}]
        self.assertFalse(metered.pilot_reconciliation(cut)["allDelivered"])
        self.assertEqual(metered.pilot_reconciliation([]), {
            "guestBridgeRequests": 0, "hostBridgeReceipts": 0, "allDelivered": True,
        })


class PilotBridgePair(unittest.TestCase):
    def run_pair(self, header_sets, placeholder=False, screen=None):
        """Sends one guest request per header set; returns guest statuses, relay hits, counts."""
        seen, statuses = [], []

        class Relay(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                seen.append({"path": self.path, "auth": self.headers["Authorization"],
                             "call": self.headers["x-crewmunk-call-id"], "body": json.loads(body)})
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.wfile.write(b"%x\r\n" % len(STREAM) + STREAM + b"\r\n0\r\n\r\n")
                self.close_connection = True

        relay = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Relay)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory() as directory:
            port_file = Path(directory) / "port"
            # Stand-in for `container exec`: the real guest bridge class on an ephemeral loopback port.
            guest = [sys.executable, "-B", "-c", (
                "import http.server, sys; from bridge import Bridge; "
                "Bridge.progressive = True; Bridge.uncredentialed = True; Bridge.pilot = True; "
                f"Bridge.placeholder = {placeholder}; "
                "Bridge.protocol_version = 'HTTP/1.1'; "
                "server = http.server.HTTPServer(('127.0.0.1', 0), Bridge); "
                f"open({str(port_file)!r}, 'w').write(str(server.server_port)); "
                "print('{\"event\":\"bridge-ready\"}', flush=True); server.serve_forever()"
            )]
            target = {"baseUrl": f"http://127.0.0.1:{relay.server_port}/v1", "capability": CAPABILITY,
                      "attemptId": ATTEMPT}
            try:
                with metered.pilot_relay("unused-identity", target, guest_command=guest,
                                         cwd=Path(__file__).parent, screen=screen) as finish:
                    port = int(port_file.read_text())
                    for index, headers in enumerate(header_sets):
                        client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                        try:
                            client.putrequest("POST", "/v1/chat/completions")
                            body = json.dumps({"stream": True, "max_tokens": 512, "n": index}).encode()
                            for name, value in [("Content-Type", "application/json"),
                                                ("Content-Length", str(len(body))), *headers]:
                                client.putheader(name, value)
                            client.endheaders(body)
                            response = client.getresponse()
                            statuses.append((response.status, response.read()))
                        finally:
                            client.close()
                    result = finish()
            finally:
                relay.shutdown()
                relay.server_close()
        return statuses, seen, result

    def test_pilot_relay_carries_guest_calls_to_the_host_relay_and_counts_them(self):
        statuses, seen, result = self.run_pair([[], [], [("Authorization", "Bearer guest-key")]])
        self.assertEqual(statuses[:2], [(200, STREAM)] * 2)
        self.assertEqual(statuses[2][0], 422)
        self.assertEqual(result, {"guestBridgeRequests": 2, "hostBridgeReceipts": 2, "allDelivered": True})
        self.assertEqual([s["auth"] for s in seen], [f"Bearer {CAPABILITY}"] * 2)
        namespace = uuid.UUID(ATTEMPT)
        self.assertEqual([s["call"] for s in seen], [str(uuid.uuid5(namespace, str(i))) for i in (1, 2)])
        self.assertEqual([s["body"]["n"] for s in seen], [0, 1])


class PilotDrain(unittest.TestCase):
    def test_ending_the_run_lets_a_relay_call_in_flight_complete(self):
        """Stopping the bridge mid-stream would cut the relay call, which the lot records as unknown."""
        received, completed = threading.Event(), []

        class SlowRelay(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                head, tail = STREAM[:20], STREAM[20:]
                self.wfile.write(b"%x\r\n" % len(head) + head + b"\r\n")
                self.wfile.flush()
                received.set()
                threading.Event().wait(1.5)
                try:
                    self.wfile.write(b"%x\r\n" % len(tail) + tail + b"\r\n0\r\n\r\n")
                    self.wfile.flush()
                    completed.append(True)
                except OSError:
                    completed.append(False)
                self.close_connection = True

        relay = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlowRelay)
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                port_file = Path(directory) / "port"
                guest = [sys.executable, "-B", "-c", (
                    "import http.server; from bridge import Bridge; "
                    "Bridge.progressive = Bridge.uncredentialed = Bridge.pilot = True; "
                    "Bridge.protocol_version = 'HTTP/1.1'; "
                    "server = http.server.HTTPServer(('127.0.0.1', 0), Bridge); "
                    f"open({str(port_file)!r}, 'w').write(str(server.server_port)); "
                    "print('{\"event\":\"bridge-ready\"}', flush=True); server.serve_forever()")]
                target = {"baseUrl": f"http://127.0.0.1:{relay.server_port}/v1", "capability": CAPABILITY,
                          "attemptId": ATTEMPT}
                with metered.pilot_relay("unused-identity", target, guest_command=guest,
                                         cwd=Path(__file__).parent) as finish:
                    client = http.client.HTTPConnection("127.0.0.1", int(port_file.read_text()), timeout=5)
                    body = json.dumps({"stream": True, "max_tokens": 512}).encode()
                    sending = threading.Thread(target=lambda: client.request(
                        "POST", "/v1/chat/completions", body, {"Content-Type": "application/json"}), daemon=True)
                    sending.start()
                    self.assertTrue(received.wait(5))
                    result = finish()
                    client.close()
        finally:
            relay.shutdown()
            relay.server_close()
        self.assertEqual(completed, [True])
        self.assertEqual(result, {"guestBridgeRequests": 1, "hostBridgeReceipts": 1, "allDelivered": True})


class PilotCallBound(unittest.TestCase):
    def test_requests_past_the_bound_are_refused_before_the_relay(self):
        bound = CallBound(3)
        self.assertEqual([bound(b"{}") for _ in range(5)], [None, None, None, 422, 422])
        self.assertTrue(bound.exceeded)
        self.assertFalse(CallBound(3).exceeded)
        self.assertEqual(PILOT_MAX_CALLS, 9)


class PilotDialogueDeadline(unittest.TestCase):
    def test_the_guest_interrupts_the_session_at_its_deadline_instead_of_killing_it(self):
        session = f"ses_{ATTEMPT}"
        prompt = {"id": probe.prompt_identity(session), "type": "user", "text": probe.PILOT_TASK}
        busy = {"type": "assistant", "content": []}
        sent = []

        def fetch(_control, method, path, body=None):
            sent.append((method, path))
            if path.endswith("/interrupt?resume=false"):
                return {"interrupted": True}
            interrupted = any(path.endswith("/interrupt?resume=false") for _, path in sent)
            tail = [{"type": "idle", "outcome": "interrupted"}] if interrupted else []
            return {"data": [prompt, busy, *tail]}

        with patch.object(probe, "fetch", fetch), patch.object(probe, "PILOT_DIALOGUE_SECONDS", 0.3):
            with self.assertRaisesRegex(RuntimeError, "pilot dialogue deadline"):
                probe.wait_terminal((1, "Basic fixture"), session, pilot=True)
        self.assertIn(("POST", f"/api/session/{session}/interrupt?resume=false"), sent)
        self.assertEqual(sent[-1][0], "GET")


class PilotEgress(unittest.TestCase):
    def test_any_reachable_destination_fails_the_run(self):
        denied = {"onlyLoopback": True, "noIPv4Route": True, "dnsUDPDenied": True,
                  "directDenied": {"internet4": True, "lan": True, "host": True, "metadata": True,
                                   "internet6": True, "dnsTCP": True}}
        self.assertEqual(egress_failures(denied), [])
        self.assertEqual(egress_failures({**denied, "directDenied": {**denied["directDenied"], "host": False}}),
                         ["directDenied.host"])
        self.assertEqual(egress_failures({**denied, "onlyLoopback": False}), ["onlyLoopback"])
        self.assertEqual(egress_failures({}), ["onlyLoopback", "noIPv4Route", "dnsUDPDenied", "directDenied"])




class PilotScreen(unittest.TestCase):
    def test_a_screened_request_is_refused_by_the_host_bridge_and_never_reaches_the_relay(self):
        screened = []

        def screen(body):
            screened.append(json.loads(body)["n"])
            return 403 if json.loads(body)["n"] == 0 else None

        statuses, seen, result = PilotBridgePair.run_pair(self, [[], []], screen=screen)
        self.assertEqual(statuses[0][0], 403)
        self.assertEqual(statuses[1], (200, STREAM))
        self.assertEqual(screened, [0, 1])
        self.assertEqual([s["body"]["n"] for s in seen], [1])
        # Both requests got a host-bridge receipt; the refused one was never delivered.
        self.assertEqual(result, {"guestBridgeRequests": 2, "hostBridgeReceipts": 2, "allDelivered": False})


class PilotPlaceholderAuth(unittest.TestCase):
    def test_only_the_fixed_placeholder_passes_and_the_host_adds_the_capability(self):
        placeholder = ("Authorization", f"Bearer {bridge.RELAY_PLACEHOLDER}")
        statuses, seen, result = PilotBridgePair.run_pair(self, [
            [placeholder],
            [],
            [("Authorization", f"Bearer {CAPABILITY}")],
            [placeholder, placeholder],
            [("Authorization", "Bearer crewmunk-relay-placeholderX")],
        ], placeholder=True)
        self.assertEqual(statuses[:2], [(200, STREAM)] * 2)
        self.assertEqual([status for status, _ in statuses[2:]], [422] * 3)
        self.assertEqual(result, {"guestBridgeRequests": 2, "hostBridgeReceipts": 2, "allDelivered": True})
        self.assertEqual([s["auth"] for s in seen], [f"Bearer {CAPABILITY}"] * 2)

    def test_without_placeholder_mode_the_placeholder_is_refused(self):
        statuses, seen, _ = PilotBridgePair.run_pair(
            self, [[("Authorization", f"Bearer {bridge.RELAY_PLACEHOLDER}")]])
        self.assertEqual(statuses[0][0], 422)
        self.assertEqual(seen, [])

    def test_pi_relay_command_selects_placeholder_mode(self):
        argv = "sys.argv = ['bridge.py', '--stream', '--uncredentialed', '--pilot'"
        self.assertIn(argv + ", '--placeholder-auth']; ", metered.pilot_bridge_script(placeholder=True))
        self.assertIn(argv + "]; ", metered.pilot_bridge_script())


def served(profile):
    """What OpenCode serves for a profile: its one model and its provider."""
    provider = json.loads(profile)["providers"]["crewmunk-recipe"]
    model = provider["models"]["deepseek-v4.1-flash"]
    replies = {
        "/api/model/default" + LOCATION_QUERY: {"data": {
            "providerID": "crewmunk-recipe", "modelID": "deepseek-v4.1-flash", "enabled": True, **model}},
        "/api/provider/crewmunk-recipe" + LOCATION_QUERY: {"data": {
            "id": "crewmunk-recipe", "settings": provider["settings"]}},
    }
    return lambda _control, method, path, body=None: replies[path]


class PilotProfileStep(unittest.TestCase):
    """The guest's profile step checks the model OpenCode serves against the profile it was given."""

    session = f"ses_{ATTEMPT}"

    def step(self, given, served_profile):
        frame = {"method": "GET", "path": f"{probe.PREFIX}/api/session/{self.session}/profile"}
        stdin = SimpleNamespace(buffer=io.BytesIO(json.dumps(frame).encode() + b"\n"))
        with (patch.object(qualify_wire_probe, "fetch", served(served_profile)), patch.object(sys, "stdin", stdin),
              redirect_stdout(io.StringIO()) as out):
            probe.native_frame((1, "Basic fixture"), "profile", self.session, given)
        return json.loads(out.getvalue())

    def test_the_pilot_profile_passes_with_its_own_output_limit_and_tools(self):
        baseline = PROFILE.read_bytes()
        pilot, fake = pilot_profile(baseline), edit_profile(baseline)
        self.assertEqual(self.step(pilot, pilot)["status"], 200)
        self.assertEqual(self.step(fake, fake)["status"], 200)
        # The fake-model qualification keeps its exact 64-token, tool-less model.
        with self.assertRaisesRegex(AssertionError, "model limit"):
            self.step(fake, pilot)
        with self.assertRaisesRegex(AssertionError, "model limit"):
            self.step(pilot, fake)


class PilotEditResult(unittest.TestCase):
    """D53: the guest proves the real model's edit by its result, not by fixed ids or replies."""

    prompt = probe.prompt_identity(f"ses_{ATTEMPT}")

    def transcript(self, *steps):
        return [{"id": self.prompt, "type": "user", "text": probe.PILOT_TASK}, *steps,
                {"type": "idle", "outcome": "succeeded"}]

    @staticmethod
    def tool(name="edit", status="completed", call="call_00_any_id"):
        return {"type": "assistant", "finish": "tool-calls",
                "content": [{"type": "tool", "id": call, "name": name, "state": {"status": status}}]}

    reply = {"type": "assistant", "finish": "stop", "content": [{"type": "text", "text": "done"}]}

    def test_any_call_id_and_wording_pass_when_an_edit_completed_and_the_model_stopped(self):
        self.assertEqual(probe.pilot_edit(self.transcript(self.tool(), self.reply), self.prompt),
                         {"modelSteps": 2, "completedEdits": 1})
        retried = self.transcript(self.tool("read", "error"), self.tool("write", call="w"), self.reply)
        self.assertEqual(probe.pilot_edit(retried, self.prompt), {"modelSteps": 3, "completedEdits": 1})

    def test_no_completed_edit_no_final_stop_or_another_prompt_fail(self):
        for messages, reason in (
            (self.transcript(self.reply), "no completed edit"),
            (self.transcript(self.tool(status="error"), self.reply), "no completed edit"),
            (self.transcript(self.tool("opencode_worktree_remove"), self.reply), "no completed edit"),
            (self.transcript(self.tool()), "final reply"),
            (self.transcript(self.tool(), {**self.reply, "error": {"name": "x"}}), "final reply"),
            ([{**self.transcript()[0], "text": probe.PROMPT}, self.tool(), self.reply], "prompt correlation"),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(AssertionError, reason):
                probe.pilot_edit(messages, self.prompt)


class PilotWorkerResume(unittest.TestCase):
    def run_with(self, restarted, script="import sys; print(repr(sys.stdin.read()))"):
        recipe = [sys.executable, "-c", script]
        with patch("qualify_dispatch_recipe.worker_command", lambda *_args: (recipe, {})):
            return run_worker(1, "f" * 48, "/ctx", "first", False, ATTEMPT, restarted)

    def test_the_recipe_gets_its_resume_line_only_after_the_guest_restarted(self):
        for ok, seen in ((True, b"'\\n'\n"), (False, b"''\n")):
            restarted = queue.SimpleQueue()
            restarted.put(ok)
            result = self.run_with(restarted)
            self.assertEqual((result.returncode, result.stdout), (0, seen))

    def test_a_recipe_that_exits_before_the_prompt_is_not_waited_for(self):
        result = self.run_with(queue.SimpleQueue(), "raise SystemExit(3)")
        self.assertEqual(result.returncode, 3)


class PilotRunIdentity(unittest.TestCase):
    """An admitted pilot run already exists on the server: the frame's attempt ID is its run ID."""

    def test_the_pilot_worker_runs_the_frame_run_without_a_second_bench_run(self):
        command, env = worker_command(43123, "f" * 48, "/private/ctx/context.json", "first", False, ATTEMPT)
        self.assertTrue(command[-1].endswith("dispatch-broker-recipe.mjs"))
        self.assertNotIn("vitest", " ".join(command))
        self.assertEqual(env["CREWMUNK_DISPATCH_RECIPE_ATTEMPT_ID"], ATTEMPT)
        self.assertNotIn("CREWMUNK_E3_CONTEXT_PATH", env)
        bench, bench_env = worker_command(43123, "f" * 48, "/private/ctx/context.json", "first")
        self.assertIn("E4-FILE-NATIF-01", bench)
        self.assertNotIn("CREWMUNK_DISPATCH_RECIPE_ATTEMPT_ID", bench_env)

    def test_the_pilot_worker_receipt_must_name_the_frame_run(self):
        ok = json.dumps({"attemptId": ATTEMPT, "nativeTerminalSucceededAfterRestart": True}).encode()
        self.assertEqual(worker_receipt(ok, "/ctx", "first", ATTEMPT), {
            "pilotRun": {"attemptId": ATTEMPT, "nativeTerminalSucceededAfterRestart": True},
        })
        for other in ({"attemptId": str(uuid.uuid4())}, {}):
            with self.assertRaises(AssertionError):
                worker_receipt(json.dumps(other).encode(), "/ctx", "first", ATTEMPT)

    def test_the_first_pilot_run_records_its_session_for_the_second(self):
        with tempfile.TemporaryDirectory() as root:
            context = str(Path(root) / "context.json")
            session = f"ses_{uuid.uuid4()}"
            write_pilot_handoff(context, ATTEMPT, session)
            self.assertEqual(handoff_session(context), session)
            self.assertEqual((Path(root) / "native-queue-first.json").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                write_pilot_handoff(context, ATTEMPT, session)


if __name__ == "__main__":
    unittest.main()
