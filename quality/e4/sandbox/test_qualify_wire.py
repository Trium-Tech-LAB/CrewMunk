import http.client
import io
import json
import unittest
from contextlib import closing
from http.server import HTTPServer
from threading import Event, Thread
from time import monotonic, sleep
from unittest.mock import patch

from qualify_wire_probe import (FixtureHandler, MODEL, PROMPT, REPLY, ROUTE, SECOND_REPLY,
                                capture_events, project_request, stream_frames, transcript)


def request_body(**fields):
    return {"model": MODEL, "stream": True, "max_tokens": 64,
            "messages": [{"role": "user", "content": [{"type": "text", "text": PROMPT}]}],
            **fields}


class NativeWireContract(unittest.TestCase):
    def test_validates_only_the_witness_without_hiding_token_drift(self):
        self.assertTrue(project_request(request_body())["maxTokensMatchesRelayContract"])
        wrapped = request_body(messages=[{"role": "user", "content": f"<input>{PROMPT}</input>"}])
        self.assertEqual(project_request(wrapped)["userWitnessShape"], "plain-wrapped")
        for fields in ({"max_tokens": 65}, {"max_tokens": True}, {"max_completion_tokens": 64}):
            result = project_request(request_body(**fields))
            self.assertFalse(result["maxTokensMatchesRelayContract"])
        for fields in ({"model": "outside"}, {"stream": False}, {"tools": [{}]},
                       {"tool_choice": "required"}, {"messages": [{"role": "system", "content": PROMPT}]},
                       {"messages": [{"role": "user", "content": PROMPT + PROMPT}]}):
            self.assertIsNone(project_request(request_body(**fields)))

    def assert_fixture_respects_limit(self, limit):
        with HTTPServer(("127.0.0.1", 0), FixtureHandler) as fixture:
            fixture.observed = dict(postRequests=0, unexpectedRequests=0, invalidRequests=0,
                                    responseFramesSent=0, matchingWitnessPostsAfterFirst=0,
                                    fixtureResponseLimit=limit)
            worker = Thread(target=fixture.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            worker.start()

            def post(path, body, headers=None):
                with closing(http.client.HTTPConnection("127.0.0.1", fixture.server_port, timeout=2)) as connection:
                    connection.request("POST", path, json.dumps(body),
                                       {"Content-Type": "application/json", **(headers or {})})
                    with connection.getresponse() as response:
                        return response.status, response.read()

            try:
                self.assertEqual(post(ROUTE + "?other=1", request_body())[0], 404)
                self.assertEqual(post(ROUTE, request_body(tools=[{}]))[0], 422)
                self.assertEqual(post(ROUTE, request_body(), {"Authorization": "Bearer synthetic"})[0], 401)
                status, raw = post(ROUTE, request_body())
                self.assertEqual(status, 200)
                if limit == 2:
                    second_status, second = post(ROUTE, request_body())
                    self.assertEqual(second_status, 200)
                    self.assertIn(SECOND_REPLY.encode(), second)
                    self.assertNotIn(REPLY.encode(), second)
                self.assertEqual(post(ROUTE, request_body())[0], 422)
            finally:
                fixture.shutdown()
                worker.join(timeout=3)
            self.assertFalse(worker.is_alive())
            frames = raw.decode().split("\n\n")
            self.assertEqual(len(frames), 5)
            delta, stop, usage = (json.loads(frame[6:]) for frame in frames[:3])
            self.assertEqual(delta["choices"][0]["delta"]["content"], REPLY)
            self.assertEqual(stop["choices"][0]["finish_reason"], "stop")
            self.assertEqual(usage["usage"]["total_tokens"], 6)
            self.assertEqual(frames[-2], "data: [DONE]")
            self.assertEqual(fixture.observed["postRequests"], 4 + limit)
            self.assertEqual(fixture.observed["responsesStarted"], limit)
            self.assertEqual(fixture.observed["responseFramesSent"], 4 * limit)
            self.assertEqual(fixture.observed["matchingWitnessPostsAfterFirst"], limit)
            self.assertTrue(fixture.observed["allMatchingPostsHadSameBody"])

    def test_serves_only_the_allowed_number_of_fixed_responses(self):
        for limit in (1, 2):
            with self.subTest(limit=limit):
                self.assert_fixture_respects_limit(limit)

    def test_held_fixture_sends_only_data_and_observes_peer_closure(self):
        with HTTPServer(("127.0.0.1", 0), FixtureHandler) as fixture:
            fixture.hold_after_first_frame = True
            fixture.observed = dict(postRequests=0, unexpectedRequests=0, invalidRequests=0,
                                    responseFramesSent=0, matchingWitnessPostsAfterFirst=0,
                                    fixtureResponseLimit=1)
            worker = Thread(target=fixture.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            worker.start()
            try:
                with closing(http.client.HTTPConnection("127.0.0.1", fixture.server_port, timeout=2)) as connection:
                    connection.request("POST", ROUTE, json.dumps(request_body()), {"Content-Type": "application/json"})
                    with connection.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        frame = stream_frames()[0]
                        self.assertEqual(response.read(len(frame)), frame)
                deadline = monotonic() + 2
                while "upstreamClosedByClient" not in fixture.observed and monotonic() < deadline:
                    sleep(0.02)
                self.assertEqual(fixture.observed["responseFramesSent"], 1)
                self.assertTrue(fixture.observed["upstreamClosedByClient"])
            finally:
                fixture.shutdown()
                worker.join(timeout=3)
            self.assertFalse(worker.is_alive())

    def test_live_evidence_omits_content_and_ignores_another_session(self):
        records = [
            {"type": "server.connected", "data": {}},
            {"type": "session.retry.scheduled", "data": {"sessionID": "ses_other", "attempt": 1}},
            {"type": "session.text.ended", "data": {"sessionID": "ses_own", "text": SECOND_REPLY}},
            {"type": "session.usage.recorded", "data": {"sessionID": "ses_own", "source": "compaction"}},
            {"type": "session.execution.succeeded", "data": {"sessionID": "ses_own", "extra": "private witness"}},
        ]
        stream = io.BytesIO(b"".join(b"data: " + json.dumps(value).encode() + b"\n\n" for value in records))
        stream.status = 200
        stream.headers = http.client.HTTPMessage()
        stream.headers["content-type"] = "text/event-stream"
        projection = {"connected": False, "correlated": [], "terminalObserved": False}
        ready = Event()
        with patch("qualify_wire_probe.request", return_value=stream):
            capture_events((1234, "synthetic-test-control"), "ses_own", projection, ready)
        self.assertTrue(ready.is_set())
        self.assertEqual(projection, {"connected": True, "terminalObserved": True, "ended": "closed",
                                      "correlated": [
                                          {"type": "session.text.ended", "fixtureReplyOrdinal": 2},
                                          {"type": "session.usage.recorded", "source": "compaction"},
                                          {"type": "session.execution.succeeded"},
                                      ]})

    def test_transcript_is_correlated_and_distinguishes_terminal_failure(self):
        prompt_id = "msg_fixture"
        messages = [
            {"type": "user", "id": prompt_id, "text": PROMPT},
            {"type": "assistant", "content": [{"type": "text", "text": REPLY}],
             "time": {"completed": "2026-01-01T00:00:00Z"}, "finish": "stop", "tokens": {"input": 4, "output": 2}},
            {"type": "idle", "outcome": "succeeded"},
        ]
        result = transcript(messages, prompt_id)
        self.assertTrue(result["fixtureTextObserved"] and result["stopObserved"])
        self.assertTrue(result["fixtureUsageMatches"])
        self.assertEqual(result["fixtureReplyOrdinal"], 1)
        self.assertEqual(result["terminalOutcome"], "succeeded")
        messages[-1]["outcome"] = "failed"
        self.assertEqual(transcript(messages, prompt_id)["terminalOutcome"], "failed")
        with self.assertRaisesRegex(AssertionError, "prompt correlation"):
            transcript(messages, "msg_other")
