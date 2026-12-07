import http.client
import json
import unittest
from contextlib import closing
from http.server import HTTPServer
from threading import Thread

import qualify_wire as launcher
import qualify_wire_probe as wire
from pathlib import Path

from qualify_edit import edit_profile, pilot_profile
from qualify_edit_probe import (CALL, SENTINEL, TARGET, EditFixture, correlated_tool_result,
                                edit_args, edit_frames, offered_names, project_transcript)


def witness_messages():
    return [{"role": "user", "content": wire.PROMPT}]


def result_messages(path=TARGET, identity=CALL):
    return witness_messages() + [
        {"role": "assistant", "tool_calls": [{"id": CALL, "type": "function",
                                               "function": {"name": "edit", "arguments": json.dumps(edit_args(path))}}]},
        {"role": "tool", "tool_call_id": identity, "content": "Synthetic tool result"},
    ]


def payload(messages):
    return {"model": wire.MODEL, "stream": True, "max_tokens": 64, "messages": messages,
            "tools": [{"type": "function", "function": {"name": "edit"}}]}


EVIDENCE = Path(__file__).resolve().parents[3] / "implementation/evidence/e4-local/review"


class PilotProfile(unittest.TestCase):
    def test_pilot_profile_is_the_edit_profile_with_the_relay_output_bound_tools_and_low_effort(self):
        baseline = launcher.PROFILE.read_bytes()
        actual = json.loads(pilot_profile(baseline))
        expected = json.loads(edit_profile(baseline))
        model = expected["providers"][wire.PROVIDER]["models"][wire.MODEL]
        model["limit"]["output"] = 512
        model["capabilities"]["tools"] = True
        # OpenCode 2.3.0 sends it as reasoning_effort, the only effort the relay accepts (D53).
        model["settings"] = {"reasoningEffort": "low"}
        self.assertEqual(actual, expected)
        self.assertEqual(list(actual["providers"]), [wire.PROVIDER])
        self.assertEqual(actual["providers"][wire.PROVIDER]["settings"],
                         {"baseURL": "http://127.0.0.1:18080/v1"})
        self.assertEqual(actual["providers"][wire.PROVIDER]["models"][wire.MODEL]["limit"],
                         {"context": 32768, "output": 512})
        tools = [p for p in actual["policies"] if p["action"] == "tool.use"]
        self.assertEqual(tools, [{"action": "tool.use", "resource": "*", "effect": "deny"},
                                 {"action": "tool.use", "resource": f"edit:{TARGET}", "effect": "allow"}])

    def test_recorded_opencode_sessions_show_no_title_summary_or_compaction_call_at_32k(self):
        variants = json.loads((EVIDENCE / "OPENCODE_NATIVE_WIRE_VARIANTS_RESULT.json").read_text())["variants"]
        extra = ("session.compaction.started", "session.compaction.ended", "session.compaction.failed",
                 "session.renamed")

        def extra_calls(name):
            return [e for e in variants[name]["liveEvents"]["correlated"]
                    if e["type"] in extra or e.get("source") in ("title", "generate", "compaction")]

        # Compaction appears only when the context is too small for the session.
        self.assertTrue(extra_calls("context4096"))
        for name in ("context32768", "sessionWithoutTools"):
            self.assertEqual(extra_calls(name), [], name)
        self.assertEqual(variants["sessionWithoutTools"]["fixture"]["postRequests"], 1)
        # An edit session at 32k: one call per model turn, the second answering the edit result.
        edit = json.loads((EVIDENCE / "OPENCODE_NATIVE_EDIT_RESULT.json").read_text())["variants"]
        self.assertEqual(edit["authorizedPath"]["fixture"]["postRequests"], 2)
        self.assertTrue(edit["authorizedPath"]["fixture"]["secondRequestCorrelatedToEditResult"])


class FixedEditFixture(unittest.TestCase):
    def test_profile_changes_only_the_fixture_context_and_single_path_policy(self):
        baseline = launcher.PROFILE.read_bytes()
        actual = json.loads(edit_profile(baseline))
        expected = json.loads(baseline)
        expected["providers"][wire.PROVIDER]["models"][wire.MODEL]["limit"]["context"] = 32768
        expected["policies"] += [
            {"action": "tool.use", "resource": f"edit:{TARGET}", "effect": "allow"},
            {"action": "skill.use", "resource": "*", "effect": "deny"},
            {"action": "websearch.use", "resource": "*", "effect": "deny"},
        ]
        expected.update(formatter=False, snapshots=False)
        self.assertEqual(actual, expected)
        with self.assertRaises(AssertionError):
            edit_profile(baseline + b"\n")

    def test_tool_delta_has_one_fixed_call_and_result_must_match_its_arguments(self):
        frames = edit_frames(TARGET)
        delta = json.loads(frames[0][len(b"data: "):])["choices"][0]["delta"]["tool_calls"]
        self.assertEqual(len(delta), 1)
        self.assertEqual(delta[0]["id"], CALL)
        self.assertEqual(delta[0]["function"]["name"], "edit")
        self.assertEqual(json.loads(delta[0]["function"]["arguments"]), edit_args(TARGET))
        self.assertTrue(correlated_tool_result(result_messages(), TARGET))
        self.assertFalse(correlated_tool_result(result_messages(SENTINEL), TARGET))
        self.assertFalse(correlated_tool_result(result_messages(identity="call_other"), TARGET))
        with self.assertRaises(AssertionError):
            edit_frames("unrelated.py")
        valid = payload(witness_messages())
        self.assertEqual(offered_names(valid), ["edit"])
        for name in ("shell", "execute", "read", "webfetch", "mcp_server_tool"):
            extra = {"type": "function", "function": {"name": name}}
            self.assertIsNone(offered_names({**valid, "tools": [*valid["tools"], extra]}))

    def test_loopback_responses_are_bounded_and_never_replay_edit(self):
        def run(second, statuses):
            with HTTPServer(("127.0.0.1", 0), EditFixture) as fixture:
                fixture.observed = dict(postRequests=0, refusedRequests=0, responsesStarted=0, framesWritten=0)
                fixture.target = TARGET
                thread = Thread(target=fixture.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
                thread.start()
                try:
                    for messages, status in zip((witness_messages(), second, result_messages()), statuses, strict=True):
                        with closing(http.client.HTTPConnection("127.0.0.1", fixture.server_port, timeout=2)) as peer:
                            peer.request("POST", wire.ROUTE, json.dumps(payload(messages)),
                                         {"Content-Type": "application/json"})
                            with peer.getresponse() as reply:
                                self.assertEqual(reply.status, status)
                                reply.read()
                finally:
                    fixture.shutdown()
                    thread.join(timeout=3)
                self.assertFalse(thread.is_alive())
                self.assertEqual(fixture.observed["postRequests"], 3)
                self.assertEqual(fixture.observed["responsesStarted"], statuses.count(200))
                self.assertEqual(fixture.observed["framesWritten"], 4 * statuses.count(200))

        run(result_messages(), [200, 200, 422])
        run(result_messages(SENTINEL), [200, 422, 422])

    def test_transcript_distinguishes_permission_denial_from_other_errors(self):
        id_ = "msg_fixture"
        state = {"status": "error", "input": edit_args(SENTINEL),
                 "error": {"message": "Unable to edit: Permission denied: edit"}}
        messages = [
            {"type": "user", "text": wire.PROMPT, "id": id_},
            {"type": "assistant", "content": [{"type": "tool", "id": CALL, "name": "edit", "state": state}]},
            {"type": "idle", "outcome": "succeeded"},
        ]
        denied = project_transcript(messages, id_, SENTINEL)
        self.assertTrue(denied["editDenied"] and denied["sameEdit"])
        state["error"]["message"] = "Missing old text"
        self.assertFalse(project_transcript(messages, id_, SENTINEL)["editDenied"])
