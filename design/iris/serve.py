from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class IrisServer(ThreadingHTTPServer):
    # The browser opens concurrent connections for stylesheets and modules.
    request_queue_size = 64


if __name__ == "__main__":
    assets = Path(__file__).resolve().parent / "prototype"
    handler = partial(SimpleHTTPRequestHandler, directory=assets)
    with IrisServer(("127.0.0.1", 8789), handler) as server:
        print("Crewmunk Iris sur http://127.0.0.1:8789/impeccable.html", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
