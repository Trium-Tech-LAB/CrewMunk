import base64
import json
import io
import http.client
import http.server
from pathlib import Path
import subprocess
import sys
import threading
import unittest
from types import SimpleNamespace

from host_bridge import (PILOT_READ_TIMEOUT, PILOT_STREAM_BYTES, decode_frame, forward_frames,
                         pilot_stream_limit)


class Frames(unittest.TestCase):
    def test_stream_reaches_the_guest_before_relay_end_and_preserves_abrupt_closure(self):
        first = b'data: {"choices":[]}\n\n'
        terminal = b"data: [DONE]\n\n"
        for abort in (False, True):
            with self.subTest(abort=abort):
                release = threading.Event()

                class Recipe(http.server.BaseHTTPRequestHandler):
                    protocol_version = "HTTP/1.1"

                    def log_message(self, *_args):
                        pass

                    def do_POST(self):
                        self.rfile.read(int(self.headers["Content-Length"]))
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        self.wfile.write(b"%x\r\n" % len(first) + first + b"\r\n")
                        self.wfile.flush()
                        if release.wait(5) and not abort:
                            self.wfile.write(b"%x\r\n" % len(terminal) + terminal + b"\r\n0\r\n\r\n")
                        self.close_connection = True

                source = http.server.HTTPServer(("127.0.0.1", 0), Recipe)
                source.timeout = 5
                producer = threading.Thread(target=source.handle_request)
                producer.start()
                command = (
                    "import http.server; from bridge import Bridge; "
                    "Bridge.progressive = True; Bridge.protocol_version = 'HTTP/1.1'; "
                    "server = http.server.HTTPServer(('127.0.0.1', 0), Bridge); "
                    "print(server.server_port, flush=True); server.handle_request()"
                )
                receipts = []
                with subprocess.Popen([sys.executable, "-B", "-c", command],
                                      cwd=Path(__file__).parent, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE) as guest:
                    port = int(guest.stdout.readline(32))
                    pump = threading.Thread(target=forward_frames, args=(
                        guest, f"http://127.0.0.1:{source.server_port}/v1", "PUBLIC_RECIPE_CAPABILITY",
                        "00000000-0000-4000-8000-000000000001", receipts))
                    pump.start()
                    client = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        client.request("POST", "/v1/chat/completions", b'{"stream":true}')
                        response = client.getresponse()
                        self.assertEqual(response.status, 200)
                        self.assertEqual(response.read(len(first)), first)
                        self.assertFalse(release.is_set())
                        release.set()
                        if abort:
                            with self.assertRaises(http.client.IncompleteRead):
                                response.read()
                        else:
                            self.assertEqual(response.read(), terminal)
                        self.assertEqual(guest.wait(timeout=2), 0)
                    finally:
                        release.set()
                        client.close()
                        if guest.poll() is None:
                            guest.terminate()
                        producer.join(timeout=6)
                        source.server_close()
                        pump.join(timeout=6)
                self.assertFalse(pump.is_alive())
                self.assertEqual(receipts, [{
                    "id": 1,
                    "status": 200,
                    "requestBytes": len(b'{"stream":true}'),
                    "responseBytes": len(first if abort else first + terminal),
                    "delivery": "interrupted" if abort else "complete",
                }])

    def pilot_stream(self, stream, max_tokens):
        """Serve one chunked stream and carry it through the pilot bridge pair."""
        class Recipe(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for start in range(0, len(stream), 4000):
                    part = stream[start:start + 4000]
                    self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
                self.close_connection = True

        source = http.server.HTTPServer(("127.0.0.1", 0), Recipe)
        source.timeout = 5
        producer = threading.Thread(target=source.handle_request)
        producer.start()
        command = (
            "import http.server; from bridge import Bridge; "
            "Bridge.progressive = True; Bridge.pilot = True; Bridge.protocol_version = 'HTTP/1.1'; "
            "server = http.server.HTTPServer(('127.0.0.1', 0), Bridge); "
            "print(server.server_port, flush=True); server.handle_request()"
        )
        receipts = []
        body = json.dumps({"stream": True, "max_tokens": max_tokens}).encode()
        with subprocess.Popen([sys.executable, "-B", "-c", command], cwd=Path(__file__).parent,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as guest:
            port = int(guest.stdout.readline(32))
            pump = threading.Thread(target=forward_frames, args=(
                guest, f"http://127.0.0.1:{source.server_port}/v1", "PUBLIC_RECIPE_CAPABILITY",
                "00000000-0000-4000-8000-000000000001", receipts), kwargs={"pilot": True})
            pump.start()
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                client.request("POST", "/v1/chat/completions", body)
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                try:
                    received = response.read()
                except http.client.IncompleteRead as error:
                    received = error.partial
                self.assertEqual(guest.wait(timeout=5), 0)
            finally:
                client.close()
                if guest.poll() is None:
                    guest.terminate()
                producer.join(timeout=6)
                source.server_close()
                pump.join(timeout=6)
        self.assertFalse(pump.is_alive())
        return received, receipts

    def test_pilot_pair_carries_a_full_reasoning_stream_and_cuts_an_oversize_one(self):
        # The 512-token reasoning stream of relay-pilot.test.mjs: about 270 bytes per token frame.
        frame = lambda delta: b"data: " + json.dumps({
            "id": "chatcmpl-0123456789abcdef0123456789", "object": "chat.completion.chunk",
            "created": 1764240000, "model": "deepseek-v4.1-flash", "system_fingerprint": "fp_0123456789",
            "choices": [{"index": 0, "delta": delta, "logprobs": None, "finish_reason": None}],
        }).encode() + b"\n\n"
        stream = (frame({"reasoning_content": " think"}) * 312 + frame({"content": " tok"}) * 200
                  + b"data: [DONE]\n\n")
        self.assertGreater(len(stream), 32768)
        received, receipts = self.pilot_stream(stream, 512)
        self.assertEqual(received, stream)
        self.assertEqual(receipts[0]["delivery"], "complete")
        # One byte above the relay's bound for this max_tokens is cut, by both bridges.
        bound = PILOT_STREAM_BYTES(64)
        self.assertEqual(bound, 16384 + 1024 * 64)
        received, receipts = self.pilot_stream(b"x" * (bound + 1), 64)
        self.assertLessEqual(len(received), bound)
        self.assertEqual(receipts[0]["delivery"], "interrupted")

    def test_both_bridges_share_the_relay_pilot_bounds(self):
        import bridge
        for max_tokens in (1, 64, 512):
            body = json.dumps({"max_tokens": max_tokens}).encode()
            self.assertEqual(bridge.pilot_stream_limit(body), pilot_stream_limit(body))
            self.assertEqual(pilot_stream_limit(body), PILOT_STREAM_BYTES(max_tokens))
        for body in (b"{}", b"not json", json.dumps({"max_tokens": 513}).encode()):
            self.assertEqual(pilot_stream_limit(body), 32768)
            self.assertEqual(bridge.pilot_stream_limit(body), 32768)
        self.assertEqual(PILOT_READ_TIMEOUT, 600)

    def test_transport_stops_at_total_bound_before_next_http_forward(self):
        seen = []

        class Recipe(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                seen.append(self.headers["x-crewmunk-call-id"])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

        server = http.server.HTTPServer(("127.0.0.1", 0), Recipe)
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        body = base64.b64encode(b"a" * 65536).decode()
        frames = b"".join(json.dumps({"id": i, "body": body}).encode() + b"\n" for i in range(1, 26))
        proc = SimpleNamespace(stdout=io.BytesIO(frames), stdin=io.BytesIO())
        try:
            with self.assertRaisesRegex(ValueError, "transport quota"):
                forward_frames(proc, "http://127.0.0.1:" + str(server.server_port) + "/v1",
                    "PUBLIC_RECIPE_CAPABILITY", "00000000-0000-4000-8000-000000000001", [])
            self.assertEqual(len(seen), 23)
            self.assertEqual(len(set(seen)), 23)
        finally:
            server.shutdown()
            server.server_close()
            worker.join()

    def test_valid_frame_preserves_only_bounded_body(self):
        frame = json.dumps({"id": 1, "body": "e30="}).encode()
        self.assertEqual(decode_frame(frame), (1, b"{}", False))

    def test_frame_cannot_select_a_host_destination(self):
        frame = json.dumps({"id": 1, "body": "e30=", "url": "http://127.0.0.1:3203"}).encode()
        with self.assertRaises(ValueError):
            decode_frame(frame)

    def test_invalid_base64_and_oversize_bodies_are_refused(self):
        for body in ["!!!!", base64.b64encode(b"a" * 65537).decode()]:
            with self.assertRaises(ValueError):
                decode_frame(json.dumps({"id": 1, "body": body}).encode())


if __name__ == "__main__":
    unittest.main()
