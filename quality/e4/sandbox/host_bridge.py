"""Fixed HTTP relay boundary; frames cannot supply URLs, headers or commands."""
import base64
import hashlib
import http.client
import json
import urllib.error
import urllib.parse
import urllib.request
import uuid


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


# A read waits at most the attempt deadline; the relay itself bounds the 30 s TLS open and expiry.
PILOT_READ_TIMEOUT = 600


def decode_frame(line):
    if len(line) > 90000:
        raise ValueError("oversize frame")
    f = json.loads(line)
    if (not isinstance(f, dict) or set(f) not in ({"id", "body"}, {"id", "body", "stream"})
            or ("stream" in f and f["stream"] is not True)
            or type(f["id"]) is not int or not 1 <= f["id"] <= 1000):
        raise ValueError("invalid frame")
    try:
        body = base64.b64decode(f["body"], validate=True)
    except Exception:
        raise ValueError("invalid body") from None
    if len(body) > 65536:
        raise ValueError("oversize body")
    return f["id"], body, f.get("stream", False)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        raise ValueError("relay redirect refused")


def forward_frames(proc, base_url, capability, attempt_id, receipts, *, fingerprints=None, pilot=False,
                   screen=None, idle=None):
    # idle (an Event) is clear while a request is between its frame and its receipt.
    u = urllib.parse.urlsplit(base_url)
    if u.scheme != "http" or u.hostname != "127.0.0.1" or not u.port or u.path != "/v1" or u.query or u.fragment or u.username:
        raise ValueError("invalid fixed relay")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    namespace = uuid.UUID(attempt_id)
    total = 0

    def emit(frame):
        proc.stdin.write(json.dumps(frame).encode() + b"\n")
        proc.stdin.flush()

    while True:
        line = proc.stdout.readline(90001)
        if not line:
            return
        ident, body, stream = decode_frame(line)
        if idle is not None:
            idle.clear()  # Before the screen, so a closing screen sees every later request.
        total += len(line)
        if total > 2 * 1024 * 1024:
            raise ValueError("attempt transport quota")
        if fingerprints is not None:
            fingerprints.append(hashlib.sha256(body).hexdigest())
        # screen(body) may refuse a request with an HTTP status before it reaches the relay.
        refusal = screen(body) if screen else None
        if refusal is not None:
            emit({"id": ident, "status": refusal, "body": "", "contentType": "application/json"})
            receipts.append({"id": ident, "status": refusal, "requestBytes": len(body), "responseBytes": 0,
                             "screened": True})
            if idle is not None:
                idle.set()
            continue
        req = urllib.request.Request(base_url + "/chat/completions", data=body,
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + capability,
                "x-crewmunk-call-id": str(uuid.uuid5(namespace, str(ident)))}, method="POST")
        try:
            response = opener.open(req, timeout=PILOT_READ_TIMEOUT if pilot else 15)
        except urllib.error.HTTPError as e:
            response = e
        limit = pilot_stream_limit(body) if pilot else 32768
        with response:
            kind = "text/event-stream" if response.headers.get_content_type() == "text/event-stream" else "application/json"
            if stream and kind == "text/event-stream" and response.status == 200:
                if not response.chunked:
                    raise ValueError("stream requires framed HTTP")
                emit({"id": ident, "stream": "start"})
                sent = 0
                while True:
                    try:
                        chunk = response.read1(min(4096, limit + 1 - sent))
                    except (OSError, http.client.HTTPException):
                        outcome = "abort"
                        break
                    if not chunk:
                        outcome = "end"
                        break
                    if sent + len(chunk) > limit:
                        outcome = "abort"
                        break
                    emit({"id": ident, "stream": "chunk", "body": base64.b64encode(chunk).decode()})
                    sent += len(chunk)
                emit({"id": ident, "stream": outcome})
                receipts.append({"id": ident, "status": 200, "requestBytes": len(body),
                    "responseBytes": sent, "delivery": "complete" if outcome == "end" else "interrupted"})
                if idle is not None:
                    idle.set()
                continue
            payload = response.read(32769)
            if len(payload) > 32768:
                raise ValueError("oversize relay response")
            frame = {"id": ident, "status": response.status, "body": base64.b64encode(payload).decode(), "contentType": kind}
            emit(frame)
            receipts.append({"id": ident, "status": response.status, "requestBytes": len(body), "responseBytes": len(payload)})
            if idle is not None:
                idle.set()
