"""Run only an allowed or denied edit with the pinned, air-gapped E4 image."""
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import qualify_session
import qualify_wire as wire
from qualify_edit_handoff import RECEIVER, bounded_call, read_guest_report, verify_handoff
from qualify_edit_probe import TARGET

HERE = Path(__file__).resolve().parent
PROBE = HERE / "qualify_edit_probe.py"


def edit_profile(baseline):
    assert wire.sha(baseline) == wire.PROFILE_SHA256, "pinned recipe profile"
    profile = json.loads(baseline)
    provider = profile["providers"]["crewmunk-recipe"]
    assert provider["settings"] == {"baseURL": "http://127.0.0.1:18080/v1"}
    provider["models"]["deepseek-v4.1-flash"]["limit"]["context"] = 32768
    profile["policies"] += [
        {"action": "tool.use", "resource": f"edit:{TARGET}", "effect": "allow"},
        {"action": "skill.use", "resource": "*", "effect": "deny"},
        {"action": "websearch.use", "resource": "*", "effect": "deny"},
    ]
    profile.update(formatter=False, snapshots=False)
    return json.dumps(profile)


def pilot_profile(baseline):
    # The relay's output bound (go-usage.mjs GO_RELAY_LIMITS.completion). The 32 768 context keeps
    # the recorded sessions free of compaction; any title or compaction call would be counted.
    # A real model makes the edit itself (D53), so the model declares tool calling. OpenCode 2.3.0
    # sends settings.reasoningEffort as reasoning_effort: "low", the only effort the relay accepts.
    profile = json.loads(edit_profile(baseline))
    model = profile["providers"]["crewmunk-recipe"]["models"]["deepseek-v4.1-flash"]
    model["limit"]["output"] = 512
    model["capabilities"]["tools"] = True
    model["settings"] = {"reasoningEffort": "low"}
    return json.dumps(profile)


def real_task_profile(baseline):
    """R2 real task: the pilot profile with read and edit on the exercise repository in place of the
    one witness edit, never under .git or .github; the session rules say the same (control_probe)."""
    profile = json.loads(pilot_profile(baseline))
    witness = profile["policies"].index({"action": "tool.use", "resource": f"edit:{TARGET}", "effect": "allow"})
    profile["policies"][witness:witness + 1] = [
        {"action": "tool.use", "resource": "read:**", "effect": "allow"},
        {"action": "tool.use", "resource": "edit:**", "effect": "allow"},
        {"action": "tool.use", "resource": "edit:.git/**", "effect": "deny"},
        {"action": "tool.use", "resource": "edit:.github/**", "effect": "deny"},
    ]
    return json.dumps(profile)


def probe(identity, binary_sha256, mode, export=False):
    assert mode in ("allow", "deny")
    baseline = wire.PROFILE.read_bytes()
    profile = edit_profile(baseline)
    source = PROBE.read_bytes()
    helpers = {"session_probe": qualify_session.SOURCE.read_bytes(),
               "qualify_wire_probe": wire.PROBE.read_bytes()}
    sources = {p.name: wire.sha(p.read_bytes()) for p in
               (Path(__file__), Path(wire.__file__), Path(qualify_session.__file__))}
    sources.update({PROBE.name: wire.sha(source), wire.PROFILE.name: wire.sha(baseline),
                    **{module + ".py": wire.sha(data) for module, data in helpers.items()}})
    if export:
        for file in (HERE / "qualify_edit_handoff.py", RECEIVER,
                     HERE.parents[2] / "packages/git-integration/src/verify-candidate.ts"):
            sources[file.name] = wire.sha(file.read_bytes())
    script = ["import sys, types; sys.path.insert(0, '/opt/e4')"]
    for module, data in helpers.items():
        script.append(f"helper = types.ModuleType({module!r}); sys.modules[{module!r}] = helper")
        script.append(f"exec(compile({data!r}, {module + '.py'!r}, 'exec'), helper.__dict__)")
    script.append(f"EXPECTED_SHA256 = {binary_sha256!r}; RECIPE_PROFILE = {profile!r}; RECIPE_MODE = {mode!r}")
    script.append(f"RECIPE_EXPORT = {export!r}")
    output = bounded_call(
        [qualify_session.CLI, "exec", "-i", identity, "python3", "-I", "-"],
        ("\n".join(script) + "\n").encode() + source,
    )
    report = read_guest_report(output)
    assert type(report) is dict and report["status"] in ("PASS", "FAIL") and report["case"] == mode
    assert "artifactHandoff" not in report, "host result field is reserved"
    if export and report["status"] == "PASS":
        try:
            report["artifactHandoff"] = verify_handoff(report.pop("artifact"))
        except (KeyError, ValueError, OSError, RuntimeError, subprocess.SubprocessError):
            report.update(status="FAIL", phase="artifact-handoff", failure="host artifact validation refused")
    else:
        assert "artifact" not in report, "unexpected artifact"
    return dict(report, appliedRecipeProfileSha256=wire.sha(profile.encode()), sourceSha256=sources)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args not in ([], ["--deny"], ["--handoff"]) or not __debug__:
        raise SystemExit("Usage: python3 -B qualify_edit.py [--deny|--handoff]")
    mode = "deny" if args == ["--deny"] else "allow"
    export = args == ["--handoff"]
    try:
        with patch.object(wire, "probe", lambda identity, digest, case: probe(identity, digest, case, export)):
            receipt = wire.local_probe(mode)
    except (AssertionError, KeyError, ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        receipt = {"status": "FAIL", "phase": "host-lifecycle",
                   "failure": str(error) if type(error) in (AssertionError, RuntimeError) else type(error).__name__}
    control = "E4-E5-EDIT-HANDOFF-01" if export else "E4-OPENCODE-EDIT-FIXTURE-01"
    print(json.dumps({"control": control, "case": mode, **receipt}, indent=2))
    raise SystemExit(0 if receipt["status"] == "PASS" else 1)
