"""Capture tool, not a recipe: qualify_edit.py (allow or deny), whose guest also returns OpenCode's
raw message list, so the real OpenCode v2.3.0 answers against the loopback fixture model and its
`GET /api/session/{id}/message?order=asc&limit=20` body lands in
quality/harness-corpus/.cache/opencode-<mode>-<sessionId>.json. Synthetic model replies only.

The probe source is patched in memory on one line; nothing under quality/e4/sandbox changes, so the
E4 profile (its git tree) does not. Needs Apple Container with the pinned E4 image and the lock:
`python3 -B quality/harness-corpus/capture_opencode.py --allow|--deny`.
"""
import functools
import json
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "e4/sandbox"))
import qualify_edit  # noqa: E402
import qualify_wire as wire  # noqa: E402

HOOK = b'receipt["transcript"] = project_transcript(messages, prompt_id, target)'
TEE = b'; receipt.update(corpusMessages=messages, corpusPromptId=prompt_id, corpusSessionId=session_id)'


def main(argv):
    if argv not in (["--allow"], ["--deny"]):
        raise SystemExit(__doc__)
    mode = argv[0][2:]
    source = qualify_edit.PROBE.read_bytes()
    assert source.count(HOOK) == 1, "qualify_edit_probe.py transcript line changed"
    with tempfile.TemporaryDirectory() as scratch:
        probe = Path(scratch) / qualify_edit.PROBE.name
        probe.write_bytes(source.replace(HOOK, HOOK + TEE))
        with patch.object(qualify_edit, "PROBE", probe), \
                patch.object(qualify_edit, "bounded_call",
                             functools.partial(qualify_edit.bounded_call, max_bytes=1 << 20)), \
                patch.object(wire, "probe", lambda identity, digest, case: qualify_edit.probe(identity, digest, case)):
            receipt = wire.local_probe(mode)
    messages = receipt.pop("corpusMessages", None)
    assert type(messages) is list, f"no transcript captured: {receipt.get('failure')}"
    out = HERE / ".cache"
    out.mkdir(exist_ok=True)
    file = out / f"opencode-{mode}-{receipt['corpusSessionId']}.json"
    file.write_text(json.dumps({"promptId": receipt.pop("corpusPromptId"), "sessionId": receipt.pop("corpusSessionId"),
                                "messages": messages}, indent=1) + "\n")
    print(json.dumps({"file": str(file.relative_to(HERE)), "status": receipt.get("status"),
                      "transcript": receipt.get("transcript"), "failure": receipt.get("failure")}))


if __name__ == "__main__":
    main(sys.argv[1:])
