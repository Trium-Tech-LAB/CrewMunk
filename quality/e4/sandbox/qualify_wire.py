"""Runs the OpenCode wire witness using only the already validated local image."""
import hashlib
import io
import json
import subprocess
import sys
import uuid
from contextlib import redirect_stdout
from pathlib import Path

import qualify_session

HERE = Path(__file__).resolve().parent
PROBE = HERE / "qualify_wire_probe.py"
PROFILE = HERE / "opencode-relay.recipe.json"
PROFILE_SHA256 = "f50763f53774b1f45b51db480a203952276c0d9d54f3da816442c59a9993f9c2"
MODES = {(): "baseline", ("--compare-two",): "compare-two", ("--wide-context",): "wide-context",
         ("--session-without-tools",): "session-without-tools",
         ("--interrupt-active",): "interrupt-active"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def probe(identity, binary_sha256, mode="baseline"):
    helper = qualify_session.SOURCE.read_bytes()
    source = PROBE.read_bytes()
    profile = PROFILE.read_bytes()
    assert sha(profile) == PROFILE_SHA256
    applied = profile
    if mode in ("wide-context", "session-without-tools", "interrupt-active"):
        required = b'"context": 4096'
        assert profile.count(required) == 1
        applied = profile.replace(required, b'"context": 32768')
    preamble = (
        "import sys, types; sys.path.insert(0, '/opt/e4')\n"
        "helper = types.ModuleType('session_probe'); sys.modules['session_probe'] = helper\n"
        f"exec(compile({helper!r}, 'session_probe.py', 'exec'), helper.__dict__)\n"
        f"EXPECTED_SHA256 = {binary_sha256!r}; RECIPE_PROFILE = {applied.decode()!r}\n"
        f"RECIPE_MODE = {mode!r}\n"
    ).encode()
    result = subprocess.run(
        [qualify_session.CLI, "exec", "-i", identity, "python3", "-I", "-"],
        input=preamble + source, capture_output=True, timeout=100,
    )
    if result.returncode or len(result.stdout) > 8192:
        return {"status": "FAIL", "phase": "guest-witness", "failure": "guest process refused"}
    report = json.loads(result.stdout)
    assert report["status"] in ("PASS", "FAIL")
    return dict(report, appliedRecipeProfileSha256=sha(applied), sourceSha256={
        PROBE.name: sha(source), qualify_session.SOURCE.name: sha(helper),
        PROFILE.name: sha(profile), Path(__file__).name: sha(Path(__file__).read_bytes()),
        Path(qualify_session.__file__).name: sha(Path(qualify_session.__file__).read_bytes()),
    })


def local_probe(mode="baseline"):
    expected = json.loads((qualify_session.OUT / "QUALIFICATION_RESULT.json").read_text())
    index = expected["guestImageIndexDigest"]
    alias = f"127.0.0.1:0/crewmunk-e4-wire-{uuid.uuid4().hex}:local"
    image = qualify_session.IMAGE
    native = qualify_session.native

    def digest(reference):
        images = json.loads(native(["image", "list", "--format", "json"]))
        return next((item["descriptor"]["digest"] for item in images
                     if item["reference"] == reference), None)

    assert digest(image) == index, "pinned image unavailable"
    assert digest(alias) is None
    buffer = io.StringIO()
    try:
        # A cache miss can reference only this non-routable loopback registry, never a remote tag.
        native(["image", "tag", image, alias])
        assert digest(alias) == index
        qualify_session.IMAGE = alias
        with redirect_stdout(buffer):
            qualify_session.main(lambda identity, digest: probe(identity, digest, mode))
    finally:
        qualify_session.IMAGE = image
        observed = digest(alias)
        if observed is not None:
            assert observed == index, "alias ownership mismatch"
            native(["image", "delete", alias])
        assert digest(alias) is None and digest(image) == index, "cache cleanup"
    return dict(json.loads(buffer.getvalue()), localImageAliasRemoved=True)


if __name__ == "__main__":
    mode = MODES.get(tuple(sys.argv[1:]))
    if not mode or not __debug__:
        raise SystemExit("Usage: python3 -B qualify_wire.py [--compare-two|--wide-context|--session-without-tools|--interrupt-active]")
    control = {"baseline": "E4-OPENCODE-NATIVE-WIRE-01",
               "compare-two": "E4-OPENCODE-NATIVE-WIRE-02-DIAGNOSTIC",
               "wide-context": "E4-OPENCODE-NATIVE-WIRE-02-CONTEXT",
               "session-without-tools": "E4-OPENCODE-NATIVE-WIRE-02-NO-TOOLS",
               "interrupt-active": "E4-OPENCODE-INTERRUPT-ACTIVE-01"}[mode]
    try:
        receipt = local_probe(mode)
    except (AssertionError, KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        receipt = {"status": "FAIL", "phase": "host-lifecycle",
                   "failure": str(error) if type(error) in (AssertionError, RuntimeError) else type(error).__name__}
    print(json.dumps({"control": control, **receipt}, indent=2))
    raise SystemExit(0 if receipt["status"] == "PASS" else 1)
