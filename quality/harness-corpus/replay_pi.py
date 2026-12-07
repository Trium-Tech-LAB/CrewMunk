"""Plays a captured Pi 1.6.1 RPC stdout back to pi_guest.drive(), as `node cli.js --mode rpc` would.

argv: <frames.jsonl> [--exit]. Lines go out byte for byte in their captured order. The first
`response` for each id waits for the guest's next command and must answer it (same command type,
else exit 3); a repeated id goes out at once. After the last line it waits for the guest to close
stdin, as Pi does, or with --exit dies there, as a Pi that crashed mid-stream.
"""
import json
import sys


def main(path, exits=False):
    sent = set()
    for line in open(path, "rb").read().splitlines(keepends=True):
        try:
            frame = json.loads(line)
        except ValueError:
            frame = None
        if type(frame) is dict and frame.get("type") == "response" and frame.get("id") not in sent:
            sent.add(frame.get("id"))
            command = sys.stdin.buffer.readline()
            if not command or json.loads(command).get("type") != frame.get("command"):
                return 3
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    if not exits:
        sys.stdin.buffer.read()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:] == ["--exit"]))
