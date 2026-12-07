"""Pi guest host recipe, offline: container arguments, the synthetic upstream behind the real
bridge pair, and the pass checks. No container, VM or provider."""
import hashlib
import http.client
import json
import sys
import tempfile
import unittest
from pathlib import Path

import qualify_pi_go as recipe
from metered_dispatch_recipe import pilot_relay

HERE = Path(__file__).resolve().parent
ATTEMPT = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59"
CAPABILITY = "B" * 43
PASSING_GUEST = {**recipe.GUEST_PASS, "files": recipe.FILES_PASS}
def tools(*names):
    return [{"type": "function", "function": {"name": name, "parameters": {}}} for name in names]


TOOLS = tools("read", "edit")
PINNED = ["read", "edit"]
TURN_1 = [{"role": "user", "content": "PUBLIC_FIXTURE"}]
TURN_2 = TURN_1 + [{"role": "assistant", "content": "", "tool_calls": [{"id": recipe.CALL}]},
                   {"role": "tool", "tool_call_id": recipe.CALL, "content": "edited"}]


def pi_call(port, messages, auth="Bearer crewmunk-relay-placeholder", declared=TOOLS):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        body = json.dumps({"model": recipe.MODEL, "max_tokens": 512, "stream": True, "messages": messages,
                           "tools": declared})
        client.request("POST", "/v1/chat/completions", body,
                       {"Content-Type": "application/json", "Authorization": auth})
        response = client.getresponse()
        return response.status, response.read()
    finally:
        client.close()


class Arguments(unittest.TestCase):
    def test_the_pi_guest_has_no_network_and_a_read_only_runtime_mount(self):
        args = recipe.create_args("crewmunk-pi-go-abc", "/private/tmp/runtime")
        self.assertEqual(args[-1], "crewmunk-pi-go-sandbox:20261127")
        for flag in (["--network", "none"], ["--no-dns"], ["--read-only"],
                     ["--label", "crewmunk.pi-go.probe=crewmunk-pi-go-abc"],
                     ["--mount", "type=volume,source=crewmunk-pi-go-abc,target=/state"],
                     ["--mount", "type=bind,source=/private/tmp/runtime,target=/opt/pi,readonly"]):
            self.assertTrue(any(args[i:i + len(flag)] == flag for i in range(len(args))), flag)
        self.assertNotIn("crewmunk-e4-sandbox:probe-20261117", args)

    def test_the_runtime_pins_match_the_host_driver(self):
        source = (HERE / "pi-go-host.mjs").read_text()
        for digest in recipe.PI_RUNTIME.values():
            self.assertIn(f'"{digest}"', source)

    def test_the_guest_script_carries_its_config_and_no_capability(self):
        config = recipe.guest_config("relay", ATTEMPT, "c" * 64)
        namespace = {"__name__": "not-main"}
        exec(compile(recipe.guest_script(config), "pi_guest.py", "exec"), namespace)
        self.assertEqual(namespace["CONFIG"], config)
        self.assertNotIn(CAPABILITY, json.dumps(config))
        # The instruction is pinned in the guest, not chosen per run.
        self.assertEqual(set(config), {"mode", "attemptId", "deadlineSeconds", "watchSeconds",
                                       "imageReceiptPath", "imageReceiptSha256",
                                       "bundleTreeSha256", "packageJsonSha256"})

    def test_the_scripted_edit_follows_pi_edit_schema_on_the_pinned_target(self):
        first = recipe.SMOKE_STREAMS[0].split(b"\n\n")[0].removeprefix(b"data: ")
        call = json.loads(first)["choices"][0]["delta"]["tool_calls"][0]
        self.assertEqual((call["id"], call["function"]["name"]), (recipe.CALL, "edit"))
        self.assertEqual(recipe.PINNED_TOOLS, ["read", "edit"])
        self.assertEqual(json.loads(call["function"]["arguments"]), {
            "path": "/state/work/witness.py", "edits": [{"oldText": "    return 17", "newText": "    return 23"}]})
        self.assertEqual(recipe.FILES_PASS["targetSha256"],
                         hashlib.sha256(b"def witness():\n    return 23\n").hexdigest())

    def test_bad_arguments_stop_before_any_container_command(self):
        for argv in ([], ["--smoke"], ["--smoke", "--runtime", "relative"], ["--other", "--runtime", "/"]):
            with self.assertRaises(SystemExit):
                recipe.main(argv, None)


class SmokePair(unittest.TestCase):
    def run_pair(self, turns, declared=TOOLS):
        upstream = recipe.SyntheticUpstream(CAPABILITY)
        relay = {"baseUrl": upstream.base_url, "capability": CAPABILITY, "attemptId": ATTEMPT}
        with tempfile.TemporaryDirectory() as directory:
            port_file = Path(directory) / "port"
            guest = [sys.executable, "-B", "-c", (
                "import http.server; from bridge import Bridge; "
                "Bridge.progressive = Bridge.uncredentialed = Bridge.pilot = Bridge.placeholder = True; "
                "Bridge.protocol_version = 'HTTP/1.1'; "
                "server = http.server.HTTPServer(('127.0.0.1', 0), Bridge); "
                f"open({str(port_file)!r}, 'w').write(str(server.server_port)); "
                "print('{\"event\":\"bridge-ready\"}', flush=True); server.serve_forever()")]
            try:
                screen = recipe.ToolScreen()
                with pilot_relay("unused", relay, guest_command=guest, cwd=HERE.parent / "e4/sandbox",
                                 placeholder=True, screen=screen) as finish:
                    port = int(port_file.read_text())
                    responses = [pi_call(port, messages, declared=declared) for messages in turns]
                    bridge = finish()
            finally:
                upstream.close()
        self.declared = screen.first
        return responses, bridge, upstream.seen

    def test_the_edit_call_then_its_tool_result_turn_pass(self):
        responses, bridge, seen = self.run_pair([TURN_1, TURN_2])
        self.assertEqual(responses, [(200, stream) for stream in recipe.SMOKE_STREAMS])
        self.assertEqual(recipe.checks("smoke", PASSING_GUEST, bridge, ATTEMPT, PINNED, seen), [])
        self.assertNotIn("PUBLIC_FIXTURE", json.dumps(seen))

    def test_the_first_request_declares_only_read_and_edit(self):
        self.run_pair([TURN_1, TURN_2])
        self.assertEqual(self.declared, PINNED)

    def test_any_other_declared_tool_list_is_refused_before_the_upstream(self):
        for declared in (tools("read", "bash", "edit", "write"), tools("edit", "read"), tools("read", "edit", "write")):
            responses, bridge, seen = self.run_pair([TURN_1], declared=declared)
            self.assertEqual(responses[0][0], 403)
            self.assertEqual(seen, [])
            self.assertEqual(self.declared, [t["function"]["name"] for t in declared])
            self.assertIn("declaredTools", recipe.checks("smoke", PASSING_GUEST, bridge, ATTEMPT, self.declared, seen))
        self.assertIn("declaredTools", recipe.checks("relay", PASSING_GUEST, {
            "guestBridgeRequests": 1, "hostBridgeReceipts": 1, "allDelivered": True}, ATTEMPT, None))

    def test_a_missing_tool_result_or_an_extra_call_fails_the_smoke(self):
        _, bridge, seen = self.run_pair([TURN_1, TURN_1])
        self.assertEqual(recipe.checks("smoke", PASSING_GUEST, bridge, ATTEMPT, PINNED, seen), ["upstream"])
        responses, bridge, seen = self.run_pair([TURN_1, TURN_2, TURN_2])
        self.assertEqual(responses[2][0], 401)
        self.assertIn("upstream", recipe.checks("smoke", PASSING_GUEST, bridge, ATTEMPT, PINNED, seen))


class Checks(unittest.TestCase):
    def test_each_guest_finding_fails_the_run(self):
        bridge = {"guestBridgeRequests": 1, "hostBridgeReceipts": 1, "allDelivered": True}
        for change, failure in (({"framesAfterSettle": 1}, "guest.framesAfterSettle"),
                                ({"cacheWarmEntries": 1}, "guest.cacheWarmEntries"),
                                ({"moduleNotFound": True}, "guest.moduleNotFound"),
                                ({"nonBridgeSockets": [["udp", "x", "y", "07"]]}, "guest.nonBridgeSockets"),
                                ({"exitCode": None}, "guest.exitCode"),
                                ({"files": {**recipe.FILES_PASS, "targetChangedExactly": False}},
                                 "files.targetChangedExactly"),
                                ({"files": {**recipe.FILES_PASS, "outsideScopeBytesUnchanged": False}},
                                 "files.outsideScopeBytesUnchanged")):
            self.assertIn(failure, recipe.checks("relay", {**PASSING_GUEST, **change}, bridge, ATTEMPT, PINNED), change)
        self.assertEqual(recipe.checks("relay", {**PASSING_GUEST, "failure": "deadline"}, bridge, ATTEMPT, PINNED),
                         ["guest.failure:deadline"])
        self.assertEqual(recipe.checks("relay", PASSING_GUEST, {**bridge, "hostBridgeReceipts": 0}, ATTEMPT, PINNED),
                         ["bridge"])


if __name__ == "__main__":
    unittest.main()
