"""Guest loopback HTTP only. One fixed request/response at a time over stdio."""
import base64
import http.server
import json
import sys

from agent import drop_agent


# Pilot bounds mirror quality/e4/relay.mjs: metered streams carry at most 16 KiB plus 1 KiB per
# max_tokens (512 at most); anything else keeps the recipe's 32 KiB.
def PILOT_STREAM_BYTES(max_tokens):
    return 16384 + 1024 * max_tokens


def pilot_stream_limit(body):
    try:
        max_tokens = json.loads(body).get("max_tokens")
    except (ValueError, AttributeError):
        return 32768
    if type(max_tokens) is not int or not 1 <= max_tokens <= 512:
        return 32768
    return PILOT_STREAM_BYTES(max_tokens)


# Pi refuses to call without an API key: its guest gets this fixed placeholder, never the
# capability, which the host bridge adds. Headers are never forwarded to the host.
RELAY_PLACEHOLDER = "crewmunk-relay-placeholder"


def relay_frame(ident):
    line = sys.stdin.buffer.readline(50001)
    if len(line) > 50000 or not line.endswith(b"\n"):
        raise ValueError("invalid response frame")
    frame = json.loads(line)
    if not isinstance(frame, dict) or type(frame.get("id")) is not int or frame["id"] != ident:
        raise ValueError("invalid response identity")
    return frame


class Bridge(http.server.BaseHTTPRequestHandler):
    counter = 0
    usable = True
    progressive = False
    uncredentialed = False
    pilot = False
    placeholder = False

    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.send_error(405)

    def stream(self, ident, limit=32768):
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        sent = 0
        connected = True
        while True:
            frame = relay_frame(ident)
            kind = frame.get("stream")
            if set(frame) == {"id", "stream"} and kind in ("end", "abort"):
                if connected and kind == "end":
                    try:
                        self.wfile.write(b"0\r\n\r\n")
                    except OSError:
                        pass
                return
            if set(frame) != {"id", "stream", "body"} or kind != "chunk":
                raise ValueError("invalid stream frame")
            payload = base64.b64decode(frame["body"], validate=True)
            sent += len(payload)
            if not 1 <= len(payload) <= 4096 or sent > limit:
                raise ValueError("stream size limit")
            if connected:
                try:
                    self.wfile.write(b"%x\r\n" % len(payload) + payload + b"\r\n")
                except OSError:
                    # Consume the bounded response before another request can use the pipe.
                    connected = False

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        if Bridge.uncredentialed and "Authorization" in self.headers and not (
                Bridge.placeholder
                and self.headers.get_all("Authorization") == [f"Bearer {RELAY_PLACEHOLDER}"]):
            self.send_error(422)
            return
        if not Bridge.usable:
            self.send_error(502)
            return
        self.close_connection = True
        started = False
        emitted = False
        try:
            size = int(self.headers.get("Content-Length", "-1"))
            if not 0 <= size <= 65536:
                self.send_error(413)
                return
            body = self.rfile.read(size)
            if len(body) != size:
                raise ValueError("short body")
            Bridge.counter += 1
            ident = Bridge.counter
            request = {"id": ident, "body": base64.b64encode(body).decode()}
            if self.progressive:
                request["stream"] = True
            print(json.dumps(request), flush=True)
            emitted = True
            f = relay_frame(ident)
            if self.progressive and set(f) == {"id", "stream"} and f["stream"] == "start":
                started = True
                self.stream(ident, pilot_stream_limit(body) if Bridge.pilot else 32768)
                return
            if set(f) != {"id", "status", "body", "contentType"}:
                raise ValueError("invalid response frame")
            payload = base64.b64decode(f["body"], validate=True)
            if len(payload) > 32768 or type(f["status"]) is not int or not 100 <= f["status"] <= 599 or f["contentType"] not in {"application/json", "text/event-stream"}:
                raise ValueError("invalid response")
            started = True
            self.send_response(f["status"])
            self.send_header("Content-Type", f["contentType"])
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)
        except Exception:
            if emitted:
                Bridge.usable = False
            if not started:
                self.send_error(502)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args not in ([], ["--stream"], ["--stream", "--uncredentialed"],
                    ["--stream", "--uncredentialed", "--pilot"],
                    ["--stream", "--uncredentialed", "--pilot", "--placeholder-auth"]):
        raise SystemExit("usage: bridge.py [--stream [--uncredentialed [--pilot [--placeholder-auth]]]]")
    if args:
        Bridge.progressive = True
        Bridge.protocol_version = "HTTP/1.1"
    Bridge.uncredentialed = "--uncredentialed" in args
    Bridge.pilot = "--pilot" in args
    Bridge.placeholder = "--placeholder-auth" in args
    drop_agent()
    server = http.server.HTTPServer(("127.0.0.1", 18080), Bridge)
    print('{"event":"bridge-ready"}', flush=True)
    server.serve_forever()
