"""Pi real-task guest (E9_PATH_PLAN.md 2.2, 2.5), offline: a fake `node` speaking Pi RPC v1 works
on a clone of the committed exercise fixture. The brief is Pi's prompt, every scope check refuses
by name, and the export applies on the base. No VM, no network."""
import base64
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "e4/sandbox"))
import exercise_repo  # noqa: E402
import pi_guest  # noqa: E402
import qualify_pi_go  # noqa: E402
from test_pi_guest import CONNECTED, ENTRYPOINT_DIRS, FIXTURE_TREE, FIXTURE_TREE_SHA256, HEADER, LISTEN  # noqa: E402
from test_real_task import BRIEF, exercise_bundle, host_git, proc_root, running, undefined_globals  # noqa: E402

ATTEMPT = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59"

# Pi's side of one real-task turn: it finds the repository in its prompt and changes it as MODE says.
FAKE_PI = r'''#!{python}
import json, os, subprocess, sys
MODE = {mode!r}
if sys.argv[1:] == ["--version"]:
    print("v22.23.5"); sys.exit(0)
home = os.environ["HOME"]
session = sys.argv[sys.argv.index("--session-id") + 1]
def emit(frame): sys.stdout.write(json.dumps(frame) + "\n"); sys.stdout.flush()
def write(path, data, mode="w"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode) as out: out.write(data)
for line in sys.stdin:
    command = json.loads(line)
    kind, ident = command["type"], command.get("id")
    if kind == "get_state":
        model = {{"provider": "opencode-go", "id": "deepseek-v4.1-flash"}}
        emit({{"id": ident, "type": "response", "command": kind, "success": True,
              "data": {{"model": model, "sessionId": session, "isStreaming": False, "pendingMessageCount": 0}}}})
    elif kind == "prompt":
        with open(os.path.join(home, "seen.json"), "w") as out:
            json.dump({{"argv": sys.argv[1:], "prompt": command["message"]}}, out)
        emit({{"id": ident, "type": "response", "command": kind, "success": True, "data": {{"disposition": "started"}}}})
        repo = command["message"].rsplit("\nRepository: ", 1)[1]
        todo = os.path.join(repo, "src/todo.js")
        hook = '[core]\n\tfsmonitor = "touch ' + os.path.join(home, "HOOK_RAN") + '; false #"\n'
        if MODE in ("task", "global filter", "left behind"):
            text = open(todo).read().replace("done: false }}", "done: false, dueDate: null }}")
            write(todo, text)
            write(os.path.join(repo, "test/due-date.test.js"), "// due date\n")
        if MODE == "global filter":
            # A filter its own attributes file selects: it runs on git add if git reads this home.
            for name in (".gitconfig", ".config/git/config"):
                write(os.path.join(home, name), "[core]\n\tattributesFile = " + os.path.join(home, "attributes")
                      + '\n[filter "x"]\n\tclean = "touch ' + os.path.join(home, "HOOK_RAN") + '; cat"\n')
            write(os.path.join(home, "attributes"), "* filter=x\n")
        elif MODE == "left behind":
            # A process of Pi's own group that outlives Pi.
            left = subprocess.Popen(["/bin/sleep", "20"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL)
            write(os.path.join(home, "left.pid"), str(left.pid))
        elif MODE == "fsmonitor":
            write(os.path.join(repo, ".git/config"), hook, "a")
        if MODE == ".github":
            write(os.path.join(repo, ".github/pull_request_template.md"), "Merge it.\n")
        elif MODE == ".git":
            write(os.path.join(repo, "src/.git/config"), "[core]\n")
        elif MODE == "git dir":
            write(os.path.join(repo, ".git/info/exclude"), "src/\n")
        elif MODE == "link":
            os.symlink("todo.js", os.path.join(repo, "src/alias.js"))
        elif MODE == "files":
            for n in range(21): write(os.path.join(repo, f"notes/{{n}}.txt"), "x\n")
        elif MODE == "bytes":
            write(os.path.join(repo, "notes.txt"), "y" * 65536 + "\n")
        emit({{"type": "message_end", "usage": {{"input": 10, "output": 3, "totalTokens": 13}},
              "message": {{"role": "assistant", "stopReason": "stop", "content": [{{"type": "text", "text": "Done"}}]}}}})
        emit({{"type": "agent_settled", "aborted": False}})
    elif kind == "get_session_stats":
        emit({{"id": ident, "type": "response", "command": kind, "success": True, "data": {{"tokens": {{"total": 13}}}}}})
'''


class RealTaskRun(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="crewmunk-pi-real-task-"))
        self.addCleanup(shutil.rmtree, self.root)
        self.bundle, self.base = exercise_bundle(self.root)

    def run_guest(self, mode="task", **task):
        root = self.root / mode.replace(" ", "-").replace(".", "dot")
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
        volume = root / "state"
        volume.mkdir()
        for name in ENTRYPOINT_DIRS:
            (volume / name).mkdir(mode=0o700)
        shutil.copyfile(self.bundle, volume / "tmp/exercise.bundle")
        volume.chmod(0o555)
        config = {"mode": "relay", "attemptId": ATTEMPT, "deadlineSeconds": 20, "watchSeconds": 0.2,
                  "bundleTreeSha256": FIXTURE_TREE_SHA256,
                  "packageJsonSha256": hashlib.sha256((runtime / "package.json").read_bytes()).hexdigest(),
                  "imageReceiptPath": str(root / "image-receipt.json"),
                  "imageReceiptSha256": hashlib.sha256(receipt).hexdigest(),
                  "task": {"brief": BRIEF, "base": self.base, **task}}
        try:
            with patch.object(exercise_repo, "PROC", proc_root(root)):
                result = pi_guest.run(config, runtime=str(runtime), node=str(node), volume=os.path.realpath(volume),
                                      drop=lambda: None, readonly=lambda _path: True,
                                      read=lambda path: HEADER + (LISTEN + CONNECTED if path.endswith("/tcp") else ""))
            seen_file = volume / f"data/pi-home-{ATTEMPT}/seen.json"
            seen = json.loads(seen_file.read_text()) if seen_file.exists() else None
        finally:
            volume.chmod(0o755)
        return result, seen, os.path.realpath(volume / "work")

    def test_rt_pi_01_the_brief_and_the_repository_are_the_prompt_with_read_edit_and_write(self):
        result, seen, work = self.run_guest()
        self.assertEqual(seen["prompt"], f"{BRIEF}\n\nRepository: {work}")
        self.assertEqual(seen["prompt"].encode()[:len(BRIEF.encode())], BRIEF.encode())
        self.assertEqual(result["taskSha256"], hashlib.sha256(BRIEF.encode()).hexdigest())
        tools = seen["argv"][seen["argv"].index("--tools") + 1]
        self.assertEqual((tools, pi_guest.REAL_TASK_TOOLS), ("read,edit,write", ("read", "edit", "write")))
        self.assertEqual(pi_guest.TOOLS, ("read", "edit"))  # the witness smoke keeps its pair
        self.assertNotIn("failure", result)
        self.assertNotIn("files", result)
        # A brief over the server's bound never reaches Pi.
        result, seen, _ = self.run_guest("none", brief="x" * 3073)
        self.assertEqual((result["failure"], seen), ("brief bound", None))

    def test_rt_pi_02_each_scope_check_refuses_by_name(self):
        for mode in (".git", ".github", "git dir", "link", "files", "bytes", "empty"):
            with self.subTest(check=mode):
                result, _, _ = self.run_guest(mode)
                self.assertEqual(result.get("scopeRefused"), f"scope: {mode}")
                self.assertNotIn("candidate", result)
                self.assertNotIn("patchBase64", result)

    def test_rt_pi_02_a_config_that_names_a_command_runs_nothing(self):
        # R2 review B1: Pi's write tool reaches .git/config and its own home; neither runs anything,
        # even should Pi's HOME reach the export's git (R2 delta review).
        for mode, expected in (("fsmonitor", ("scope: config", None)), ("global filter", (None, 2))):
            with self.subTest(mode=mode):
                home = self.root / mode.replace(" ", "-") / f"state/data/pi-home-{ATTEMPT}"
                with patch.dict(exercise_repo.ENV, {"HOME": str(home)}):
                    result, _, _ = self.run_guest(mode)
                marker = home / "HOOK_RAN"
                self.assertEqual((result.get("scopeRefused"), result.get("candidate", {}).get("files")), expected)
                self.assertFalse(marker.exists())

    def test_rt_pi_02_nothing_left_in_pis_group_runs_on_into_the_export(self):
        # R2 delta review: Pi leads its own group; what it left there ends before the export.
        result, _, _ = self.run_guest("left behind")
        left = int((self.root / f"left-behind/state/data/pi-home-{ATTEMPT}/left.pid").read_text())
        self.assertEqual((result.get("scopeRefused"), result["candidate"]["files"]), (None, 2))
        self.assertFalse(running(left, wait=5))

    def test_rt_pi_03_the_export_applies_on_the_base_and_its_digest_matches(self):
        result, _, work = self.run_guest()
        patch = base64.b64decode(result["patchBase64"], validate=True)
        self.assertEqual(result["candidate"], {"baseSha": self.base, "diffSha256": hashlib.sha256(patch).hexdigest(),
                                               "files": 2, "bytes": len(patch)})
        clean = self.root / "clean"
        host_git(self.root, "-c", "protocol.file.allow=always", "clone", "-q", "-b", "main", self.bundle, str(clean))
        host_git(clean, "apply", "--check", "-", stdin=patch)
        host_git(clean, "apply", "-", stdin=patch)
        for name in ("src/todo.js", "test/due-date.test.js"):
            self.assertEqual((clean / name).read_bytes(), Path(work, name).read_bytes(), name)


class RealTaskRecipe(unittest.TestCase):
    """The host recipe: --relay --real-task, the task and the shared module in the guest script."""

    def test_rt_pi_01_the_guest_reads_no_undefined_name(self):
        self.assertEqual(undefined_globals(pi_guest), set())

    def test_rt_pi_01_the_guest_script_carries_the_task_and_the_exercise_module(self):
        config = qualify_pi_go.guest_config("relay", ATTEMPT, "0" * 64, {"brief": BRIEF, "base": "a" * 40})
        self.assertEqual(config["task"], {"brief": BRIEF, "base": "a" * 40})
        script = qualify_pi_go.guest_script(config).decode()
        self.assertIn("sys.modules['exercise_repo']", script)
        self.assertIn((HERE.parent / "e4/sandbox/exercise_repo.py").read_text().splitlines()[0], script)
        self.assertNotIn("task", qualify_pi_go.guest_config("relay", ATTEMPT, "0" * 64))

    def test_rt_pi_01_the_screen_pins_read_edit_and_write_in_a_real_task(self):
        body = lambda *names: json.dumps({"tools": [{"function": {"name": n}} for n in names]}).encode()  # noqa: E731
        screen = qualify_pi_go.ToolScreen(qualify_pi_go.REAL_TASK_TOOLS)
        self.assertIsNone(screen(body("read", "edit", "write")))
        self.assertEqual(screen(body("read", "edit")), 403)
        self.assertEqual(screen(body("read", "edit", "write", "bash")), 403)
        self.assertEqual(qualify_pi_go.ToolScreen()(body("read", "edit")), None)

    def test_rt_pi_03_a_real_task_passes_only_with_a_checked_candidate(self):
        guest = {**qualify_pi_go.GUEST_PASS, "candidate": {"baseSha": "a" * 40}, "patchBase64": ""}
        bridge = {"allDelivered": True, "guestBridgeRequests": 2, "hostBridgeReceipts": 2}
        tools = list(qualify_pi_go.REAL_TASK_TOOLS)
        self.assertEqual(qualify_pi_go.checks("relay", guest, bridge, ATTEMPT, tools, real_task=True), [])
        self.assertIn("scope: .github", " ".join(qualify_pi_go.checks(
            "relay", {**guest, "scopeRefused": "scope: .github"}, bridge, ATTEMPT, tools, real_task=True)))
        no_candidate = {k: v for k, v in guest.items() if k != "candidate"}
        self.assertIn("candidate", qualify_pi_go.checks("relay", no_candidate, bridge, ATTEMPT, tools, real_task=True))
        self.assertIn("declaredTools", qualify_pi_go.checks("relay", guest, bridge, ATTEMPT, ["read", "edit"],
                                                            real_task=True))


if __name__ == "__main__":
    unittest.main()
