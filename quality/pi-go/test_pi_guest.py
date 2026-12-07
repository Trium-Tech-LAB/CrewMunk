"""Pi guest run, offline: a fake `node` speaking Pi RPC v1 stands in for Pi. No VM, no network."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import pi_guest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "e4/sandbox"))
import qualify_edit_probe as e4_edit  # noqa: E402

ATTEMPT = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59"
# Same fixture tree and digest as quality/pi-go/pi-go-host.test.mjs (shell recipe value).
FIXTURE_TREE = {"cli.js": "PUBLIC_PI_FIXTURE\n", "Z-upper.js": "ordering\n", "chunks/a-b.js": "dash\n",
                "chunks/a.b.js": "dot\n", "chunks/a_b.js": "underscore\n"}
FIXTURE_TREE_SHA256 = "d3fcca1cb3a3e28b58cfac1d69d5df1fd71375f6b597210100af06431fd23baf"
LISTEN = "  0: 0100007F:46A0 00000000:0000 0A 0 0\n"
CONNECTED = "  1: 0100007F:C350 0100007F:46A0 06 0 0\n"
HEADER = "  sl  local_address rem_address   st\n"

ENTRYPOINT_DIRS = ["home", "work", "cache", "config", "data", "tmp", "logs"]


def pi_state(options):
    return f"{options['volume']}/data"


FAKE_PI = r'''#!{python}
import json, os, re, sys, time
MODE = {mode!r}
if sys.argv[1:] == ["--version"]:
    print("v22.23.5"); sys.exit(0)
home = os.environ["HOME"]
agent = os.path.join(home, ".pi", "agent")
with open(os.path.join(home, "seen.json"), "w") as out:
    json.dump({{"argv": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd(),
               "settings": open(os.path.join(agent, "settings.json")).read(),
               "models": open(os.path.join(agent, "models.json")).read()}}, out)
if MODE == "missing":
    sys.stderr.write("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'typebox'\n"); sys.exit(1)
session = sys.argv[sys.argv.index("--session-id") + 1]
def emit(frame): sys.stdout.write(json.dumps(frame) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    command = json.loads(line)
    kind, ident = command["type"], command.get("id")
    if kind == "get_state":
        model = {{"provider": "opencode-go", "id": "other" if MODE == "drift" else "deepseek-v4.1-flash"}}
        emit({{"id": ident, "type": "response", "command": kind, "success": True,
              "data": {{"model": model, "sessionId": session, "isStreaming": False, "pendingMessageCount": 0}}}})
    elif kind == "prompt":
        emit({{"id": ident, "type": "response", "command": kind, "success": True, "data": {{"disposition": "started"}}}})
        emit({{"type": "agent_start"}})
        target = re.search(r"Edit the file (\S+) so that", command["message"]).group(1)
        if MODE in ("ok", "stray", "warm"):
            emit({{"type": "tool_execution_start", "toolName": "edit"}})
            with open(target, "r+") as f:
                text = f.read().replace("    return 17", "    return 23")
                f.seek(0); f.write(text); f.truncate()
            emit({{"type": "tool_execution_end", "toolName": "edit"}})
        if MODE == "stray":
            with open(os.path.join(os.path.dirname(target), "outside-scope.py"), "a") as f:
                f.write("# stray\n")
        emit({{"type": "message_start", "message": {{"role": "assistant"}}}})
        usage = {{"input": 10, "output": 3, "totalTokens": 13}}
        emit({{"type": "message_end", "usage": usage, "message": {{"role": "assistant", "stopReason": "stop",
              "content": [{{"type": "text", "text": "PUBLIC_PI_SMOKE_OK"}}]}}}})
        emit({{"type": "agent_end"}})
        emit({{"type": "agent_settled", "aborted": False}})
    elif kind == "get_session_stats":
        emit({{"id": ident, "type": "response", "command": kind, "success": True, "data": {{"tokens": {{"total": 13}}}}}})
        if MODE == "warm":
            time.sleep(0.1)
            emit({{"type": "entry_appended", "entry": {{"type": "usage", "kind": "cache_warm"}}}})
'''


def fixture(directory, mode="ok"):
    root = Path(directory)
    runtime = root / "opt-pi"
    for name, text in FIXTURE_TREE.items():
        (runtime / "dist/bundle" / name).parent.mkdir(parents=True, exist_ok=True)
        (runtime / "dist/bundle" / name).write_text(text)
    (runtime / "package.json").write_text('{"name":"pi-fixture","version":"1.6.1"}\n')
    node = root / "node"
    node.write_text(FAKE_PI.format(python=sys.executable, mode=mode))
    node.chmod(0o755)
    receipt = json.dumps({"format": "crewmunk-pi-image-receipt-v1", "nodeVersion": "v22.23.5",
                          "nodeSha256": hashlib.sha256(node.read_bytes()).hexdigest()}).encode() + b"\n"
    (root / "image-receipt.json").write_bytes(receipt)
    # The volume as the entrypoint leaves it: root-owned /state, agent-owned subdirectories.
    # Here /state is made read-only, so any write outside those subdirectories fails.
    volume = root / "state"
    volume.mkdir()
    for name in ENTRYPOINT_DIRS:
        (volume / name).mkdir(mode=0o700)
    volume.chmod(0o555)
    config = {"mode": "smoke", "attemptId": ATTEMPT, "deadlineSeconds": 20, "watchSeconds": 0.5,
              "bundleTreeSha256": FIXTURE_TREE_SHA256,
              "packageJsonSha256": hashlib.sha256((runtime / "package.json").read_bytes()).hexdigest(),
              "imageReceiptPath": str(root / "image-receipt.json"),
              "imageReceiptSha256": hashlib.sha256(receipt).hexdigest()}
    return config, {"runtime": str(runtime), "node": str(node), "volume": str(volume),
                    "drop": lambda: None, "readonly": lambda _path: True,
                    "read": lambda path: HEADER + (LISTEN + CONNECTED if path.endswith("/tcp") else "")}


class Pinned(unittest.TestCase):
    def test_argv_home_and_models_match_the_adapter_at_cac033d2(self):
        self.assertEqual(pi_guest.pinned_argv("/usr/bin/node", "/opt/pi", "/state", ATTEMPT), [
            "/usr/bin/node", "/opt/pi/dist/bundle/cli.js", "--mode", "rpc", "--offline", "--no-extensions",
            "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--tools", "read,edit",
            "--thinking", "off",
            "--provider", "opencode-go", "--model", "deepseek-v4.1-flash",
            "--session-dir", f"/state/pi-sessions-{ATTEMPT}", "--session-id", ATTEMPT])
        # JSON.stringify output of the adapter, byte for byte.
        self.assertEqual(pi_guest.models_json("http://127.0.0.1:18080/v1"),
                         '{"providers":{"opencode-go":{"baseUrl":"http://127.0.0.1:18080/v1",'
                         '"apiKey":"crewmunk-relay-placeholder",'
                         '"modelOverrides":{"deepseek-v4.1-flash":{"maxTokens":512}}}}}')
        self.assertEqual(pi_guest.SETTINGS, '{"cacheWarming":"off","enableInstallTelemetry":false}')

    def test_the_guest_tree_digest_equals_the_host_recipe(self):
        with tempfile.TemporaryDirectory() as directory:
            config, _ = fixture(directory)
            self.assertEqual(pi_guest.tree_sha256(f"{directory}/opt-pi/dist/bundle"), FIXTURE_TREE_SHA256)
            os.symlink("cli.js", f"{directory}/opt-pi/dist/bundle/pi")
            with self.assertRaises(pi_guest.Failure):
                pi_guest.tree_sha256(f"{directory}/opt-pi/dist/bundle")


class VolumeLayout(unittest.TestCase):
    def test_the_guest_writes_only_in_directories_the_entrypoint_gives_the_agent(self):
        source = (HERE.parent / "e4/sandbox/entrypoint.py").read_text()
        created = json.loads(re.search(r"for name in (\[[^\]]*\])", source).group(1).replace("'", '"'))
        self.assertEqual(created, ENTRYPOINT_DIRS)
        self.assertEqual((pi_guest.STATE, pi_guest.WORK), ("/state/data", "/state/work"))
        # A failure names the path it hit, so a permission problem is visible in the receipt.
        with tempfile.TemporaryDirectory() as directory:
            config, options = fixture(directory)
            os.chmod(f"{options['volume']}/work", 0o500)
            try:
                result = pi_guest.run(config, **options)
            finally:
                os.chmod(f"{options['volume']}/work", 0o700)
                os.chmod(options["volume"], 0o755)
            self.assertEqual(result["failure"], f"PermissionError:{options['volume']}/work/witness.py")


class PinnedTask(unittest.TestCase):
    def test_the_task_reuses_the_e4_witness_shape_and_is_pinned(self):
        self.assertEqual((pi_guest.TARGET, pi_guest.SENTINEL, pi_guest.BEFORE, pi_guest.AFTER),
                         (e4_edit.TARGET, e4_edit.SENTINEL, e4_edit.BEFORE, e4_edit.AFTER))
        self.assertEqual(pi_guest.WORK, str(e4_edit.WORK))
        self.assertIn("/state/work/witness.py", pi_guest.instruction())
        # Any change to the instruction or seed changes this digest, which every guest result carries.
        self.assertEqual(pi_guest.PINNED_TASK_SHA256, hashlib.sha256(json.dumps(
            [pi_guest.instruction(), "witness.py", "outside-scope.py", "def witness():\n    return 17\n",
             "def witness():\n    return 23\n"]).encode()).hexdigest())


ADAPTER_REF = "feat/pi-omp-broker-fixture:apps/runner-broker/src/pi-rpc-session.ts"


def adapter_source():
    try:
        return subprocess.run(["git", "-C", str(HERE), "show", ADAPTER_REF], capture_output=True,
                              timeout=10, check=True).stdout.decode()
    except (OSError, subprocess.SubprocessError):
        return None


class AdapterDrift(unittest.TestCase):
    """The guest copies the adapter's argv and HOME files; this fails when the adapter moves."""

    def setUp(self):
        self.source = adapter_source()
        if self.source is None:
            self.skipTest(f"{ADAPTER_REF} unavailable; see the runbook TODO")

    def test_pinned_argv_matches_the_guest_copy(self):
        body = self.source.split("function pinnedArgv", 1)[1].split(': ["--mode", "rpc", "--no-ui"]', 1)[0]
        body = re.sub(r"//[^\n]*", "", body.split("? [", 1)[1])
        tokens = re.findall(r'"([^"]*)"|(input\.provider|input\.modelId|sessionKey)|'
                            r'join\(input\.stateDir, `pi-sessions-\$\{input\.attemptId\}`\)', body)
        names = {"input.provider": "opencode-go", "input.modelId": "deepseek-v4.1-flash", "sessionKey": ATTEMPT}
        # No argv literal is empty, so a match with neither group is the session-dir join().
        adapter = [names[symbol] if symbol else text or f"/state/pi-sessions-{ATTEMPT}" for text, symbol in tokens]
        self.assertEqual(adapter, pi_guest.pinned_argv("/usr/bin/node", "/opt/pi", "/state", ATTEMPT)[2:])
        self.assertIn("const sessionKey = pi ? input.attemptId", self.source)

    def test_home_settings_models_and_env_match_the_guest_copy(self):
        flat = re.sub(r"\s+", " ", self.source)
        for fragment in (
            '[PI_DIALECT]: JSON.stringify({ cacheWarming: "off", enableInstallTelemetry: false }),',
            "const home = join(input.stateDir, `pi-home-${input.attemptId}`);",
            '".pi/agent/settings.json"',
            'join(home, ".pi/agent/models.json"), JSON.stringify({ providers: { [input.provider]: { '
            "baseUrl: input.relay.baseUrl, apiKey: RELAY_PLACEHOLDER_KEY, modelOverrides: "
            "{ [input.modelId]: { maxTokens: RELAY_MAX_TOKENS } }, }, }, }),",
            "const RELAY_MAX_TOKENS = 512;",
            'const RELAY_PLACEHOLDER_KEY = "crewmunk-relay-placeholder";',
            "cwd: home,",
            'env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, '
            '...(pi ? { PI_OFFLINE: "1" } : { PI_NO_TITLE: "1" }), },',
        ):
            self.assertIn(fragment, flat)
        self.assertEqual(json.loads(pi_guest.SETTINGS), {"cacheWarming": "off", "enableInstallTelemetry": False})
        self.assertEqual(json.loads(pi_guest.models_json("http://127.0.0.1:18080/v1")), {"providers": {
            "opencode-go": {"baseUrl": "http://127.0.0.1:18080/v1", "apiKey": "crewmunk-relay-placeholder",
                            "modelOverrides": {"deepseek-v4.1-flash": {"maxTokens": 512}}}}})


class Sockets(unittest.TestCase):
    def test_only_loopback_tcp_on_the_bridge_port_counts_as_the_bridge(self):
        def read(path):
            body = {"/proc/net/tcp": LISTEN + CONNECTED + "  2: 0100007F:C351 0100007F:1F90 01 0 0\n",
                    "/proc/net/udp": "  0: 00000000:0035 00000000:0000 07 0 0\n",
                    "/proc/net/tcp6": "  0: 00000000000000000000000001000000:46A0 "
                                      "00000000000000000000000001000000:C352 01 0 0\n"}
            if path not in body:
                raise FileNotFoundError(path)
            return HEADER + body[path]
        found = pi_guest.proc_sockets(read)
        self.assertEqual(len(found), 5)
        self.assertEqual(pi_guest.non_bridge(found), [
            ("tcp", "0100007F:C351", "0100007F:1F90", "01"), ("udp", "00000000:0035", "00000000:0000", "07")])


class GuestRun(unittest.TestCase):
    def run_guest(self, mode="ok", **overrides):
        with tempfile.TemporaryDirectory() as directory:
            config, options = fixture(directory, mode)
            config.update(overrides)
            try:
                result = pi_guest.run(config, **options)
                seen_file = Path(pi_state(options)) / f"pi-home-{ATTEMPT}" / "seen.json"
                seen = json.loads(seen_file.read_text()) if seen_file.exists() else None
            finally:
                os.chmod(options["volume"], 0o755)  # let the temporary directory be removed
            return result, seen, options

    def test_a_fixture_turn_settles_with_no_frame_after_settle(self):
        result, seen, options = self.run_guest()
        self.assertEqual({k: result[k] for k in (
            "nodeVersion", "stateMatched", "settled", "stopReason", "sessionTokens",
            "framesAfterSettle", "cacheWarmEntries", "moduleNotFound", "nonBridgeSockets", "exitCode")}, {
            "nodeVersion": "v22.23.5", "stateMatched": True, "settled": True, "stopReason": "stop",
            "sessionTokens": 13, "framesAfterSettle": 0, "cacheWarmEntries": 0,
            "moduleNotFound": False, "nonBridgeSockets": [], "exitCode": 0})
        files = result["files"]
        self.assertEqual({k: v for k, v in files.items() if not k.endswith("Sha256")}, {
            "worktreeEntriesUnchanged": True, "targetChangedExactly": True, "outsideScopeBytesUnchanged": True,
            "onlyExpectedPathInDiff": True, "gitHeadIndexAndConfigUnchanged": True})
        self.assertEqual(files["targetSha256"], hashlib.sha256(pi_guest.AFTER).hexdigest())
        self.assertEqual(result["taskSha256"], pi_guest.PINNED_TASK_SHA256)
        self.assertNotIn("failure", result)
        self.assertEqual(result["commandsSent"], ["get_state", "prompt", "get_state", "get_session_stats"])
        self.assertNotIn("PUBLIC_PI_SMOKE_OK", json.dumps(result))
        home = f"{pi_state(options)}/pi-home-{ATTEMPT}"
        self.assertEqual(seen["argv"], pi_guest.pinned_argv(options["node"], options["runtime"],
                                                            pi_state(options), ATTEMPT)[1:])
        # The fake node is Python, which adds its own locale variables on macOS.
        self.assertEqual({k: v for k, v in seen["env"].items() if k not in ("__CF_USER_TEXT_ENCODING", "LC_CTYPE")},
                         {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home, "PI_OFFLINE": "1"})
        self.assertEqual(os.path.realpath(seen["cwd"]), os.path.realpath(home))
        self.assertEqual(seen["settings"], pi_guest.SETTINGS)
        self.assertNotIn("CREWMUNK", json.dumps(seen["env"]))

    def test_an_edit_outside_the_witness_or_no_edit_fails_the_file_check(self):
        result, _, _ = self.run_guest("stray")
        self.assertEqual((result["files"]["targetChangedExactly"], result["files"]["outsideScopeBytesUnchanged"],
                          result["files"]["onlyExpectedPathInDiff"]), (True, False, False))
        result, _, _ = self.run_guest("none")
        self.assertEqual((result["files"]["targetChangedExactly"], result["files"]["onlyExpectedPathInDiff"]),
                         (False, False))

    def test_cache_warming_after_settle_is_seen(self):
        result, _, _ = self.run_guest("warm")
        self.assertEqual((result["framesAfterSettle"], result["cacheWarmEntries"]), (1, 1))

    def test_the_first_stderr_line_is_bounded_and_sanitised(self):
        cases = {
            b"": None,
            b"(node:42) Warning: something\nsecond line\n": "(node:42) Warning: something",
            b"Error: Cannot find package '/opt/pi/dist/bundle/x.js' imported from /state/data/a\n":
                "Error: Cannot find package '<path>' imported from <path>",
            b"key oc_sk_PUBLIC_FIXTURE_NOT_A_REAL_KEY_1234567890 and Bearer abcdefghijklmnopqrstuvwxyz12\n":
                "key <redacted> and Bearer <redacted>",
            b"cap AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end\n": "cap <redacted> end",
            b"word " * 100: ("word " * 100)[:200],
            b"\x1b[31mred\x1b[0m \xff\n": "[31mred[0m �",
        }
        for raw, expected in cases.items():
            self.assertEqual(pi_guest.stderr_first_line(raw), expected, raw[:40])

    def test_a_missing_module_or_a_drifted_profile_fails_the_run(self):
        result, _, _ = self.run_guest("missing")
        self.assertEqual(result["stderrFirstLine"], "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'typebox'")
        self.assertTrue(result["moduleNotFound"])
        self.assertEqual(result["failure"], "pi exited")
        result, _, _ = self.run_guest("drift")
        self.assertEqual(result["failure"], "profile drift")

    def test_a_changed_runtime_or_image_receipt_stops_before_pi_starts(self):
        for field in ("bundleTreeSha256", "packageJsonSha256", "imageReceiptSha256"):
            result, seen, _ = self.run_guest(**{field: "0" * 64})
            self.assertIn("failure", result, field)
            self.assertIsNone(seen, field)
        with tempfile.TemporaryDirectory() as directory:
            config, options = fixture(directory)
            try:
                result = pi_guest.run(config, **{**options, "readonly": lambda _path: False})
            finally:
                os.chmod(options["volume"], 0o755)
            self.assertEqual(result["failure"], "runtime not read-only")


if __name__ == "__main__":
    unittest.main()
