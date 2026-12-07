"""Real-task guest (E9_PATH_PLAN.md 2.2, 2.5), offline with the host's git: the brief is the prompt
byte for byte, every scope check refuses by name, and the export applies on the base. No VM."""
import base64
import builtins
import dis
import hashlib
import http.client
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import types
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import control_probe
import dispatch_recipe_probe as probe
import exercise_repo as repo
import metered_dispatch_recipe as metered
import qualify_dispatch_recipe as recipe
import session_probe
from qualify_edit import pilot_profile, real_task_profile
from qualify_wire import PROFILE
from qualify_wire_probe import PROMPT

HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parent / "exercise-fixture"
ATTEMPT = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59"
SESSION = f"ses_{ATTEMPT}"
# As the server writes it (canonical JSON, sorted keys), with what JSON escapes and non-ASCII text.
BRIEF = json.dumps({"criteria": ["One new test covers the \"due\" date", "Les tests existants passent"],
                    "deliverable": "Add an optional due date to to-do items, with one test"},
                   separators=(",", ":"), ensure_ascii=False, sort_keys=True)
AUTHOR = {"GIT_AUTHOR_NAME": "Crewmunk fixture", "GIT_COMMITTER_NAME": "Crewmunk fixture",
          "GIT_AUTHOR_EMAIL": "fixture@example.invalid", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
          "GIT_AUTHOR_DATE": "2026-12-04T00:00:00Z", "GIT_COMMITTER_DATE": "2026-12-04T00:00:00Z"}


def host_git(cwd, *args, stdin=None):
    return subprocess.run(["/usr/bin/git", *args], cwd=cwd, env={**repo.ENV, **AUTHOR}, input=stdin,
                          capture_output=True, check=True).stdout


def exercise_bundle(root):
    """The committed fixture as the labs bundle it: one commit at a fixed date on main."""
    source = Path(root) / "exercise-source"
    shutil.copytree(FIXTURE, source)
    host_git(source, "init", "-q", "--template=", "--initial-branch=main")
    host_git(source, "add", "-A")
    host_git(source, "commit", "-q", "-m", "Exercise fixture")
    bundle = Path(root) / "exercise.bundle"
    host_git(source, "bundle", "create", str(bundle), "main")
    return str(bundle), host_git(source, "rev-parse", "HEAD").decode().strip()


def proc_root(root):
    """The host's /proc, or on macOS an empty one: there the kill is checked by its effect alone."""
    if os.path.isdir("/proc/self"):
        return "/proc"
    path = os.path.join(root, "proc")
    os.mkdir(path)
    return path


def running(pid, wait=0):
    """Whether pid still runs after up to wait seconds; a zombie (Z in Linux's /proc) runs nothing."""
    deadline = time.monotonic() + wait
    while True:
        try:
            os.kill(pid, 0)
            stat = Path(f"/proc/{pid}/stat")
            alive = not stat.exists() or stat.read_bytes().rsplit(b")", 1)[1].split()[0] != b"Z"
        except (ProcessLookupError, FileNotFoundError):
            alive = False
        if not alive or time.monotonic() > deadline:
            return alive
        time.sleep(0.05)


# OpenCode's side of a server run: it leaves a process in its group and exits on stdin's end.
FAKE_OPENCODE = r'''#!{python} -I
import json, subprocess, sys
left = subprocess.Popen(["/bin/sleep", "20"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL)
with open({left!r}, "w") as out:
    out.write(str(left.pid))
print(json.dumps({{"url": "http://127.0.0.1:4096/"}}), flush=True)
sys.stdin.read()
'''


def undefined_globals(module):
    """The names a module's functions read as globals that it neither defines nor imports: a guest
    module runs only in the VM, where such a name fails the run before its first frame."""
    def codes(code):
        yield code
        for const in code.co_consts:
            if isinstance(const, types.CodeType):
                yield from codes(const)

    values = [*vars(module).values(), *(v for c in vars(module).values() if isinstance(c, type) for v in vars(c).values())]
    functions = [getattr(value, "__wrapped__", value) for value in values if callable(value)]
    functions = [f for f in functions if isinstance(f, types.FunctionType) and f.__code__.co_filename == module.__file__]
    return {instruction.argval for function in functions for code in codes(function.__code__)
            for instruction in dis.get_instructions(code)
            if instruction.opname == "LOAD_GLOBAL"} - set(vars(module)) - set(vars(builtins))


class Exercise(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="crewmunk-real-task-")
        self.addCleanup(shutil.rmtree, self.root)
        self.bundle, self.base = exercise_bundle(self.root)

    def clone(self, name="work"):
        work = os.path.realpath(os.path.join(self.root, name))
        os.mkdir(work)
        return work, repo.clone_exercise(work, self.bundle, self.base)


class RealTaskPrompt(unittest.TestCase):
    """RT-GUEST-01: the admitted brief is what OpenCode gets, and what the finished run is checked on."""

    def test_rt_guest_01_the_brief_reaches_opencode_as_the_prompt_byte_for_byte(self):
        prompt_id = probe.prompt_identity(SESSION)
        worker = {"method": "POST", "path": f"{probe.PREFIX}/api/session/{SESSION}/prompt",
                  "body": {"id": prompt_id, "text": PROMPT}}
        sent = []

        class Reply:
            status = 200
            headers = SimpleNamespace(get_content_type=lambda: "application/json")

            def __init__(self, body):
                self.raw = json.dumps({"data": {"id": prompt_id, "sessionID": SESSION, "type": "user",
                                                "payload": {"text": body["text"]}}}).encode()

            def read(self, size):
                return self.raw[:size]

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        def request(_port, _authorization, method, path, body=None):
            sent.append((method, path, json.dumps(body, ensure_ascii=False).encode()))
            return Reply(body)

        stdin = SimpleNamespace(buffer=io.BytesIO(json.dumps(worker).encode() + b"\n"))
        with (patch.object(probe, "request", request), patch.object(sys, "stdin", stdin),
              redirect_stdout(io.StringIO()) as out):
            probe.native_frame((1, "Basic fixture"), "prompt", SESSION, "{}", pilot=True, brief=BRIEF)
        method, path, body = sent[0]
        self.assertEqual((method, path), ("POST", f"/api/session/{SESSION}/prompt"))
        self.assertEqual(json.loads(body), {"id": prompt_id, "text": BRIEF})
        self.assertIn(json.dumps(BRIEF, ensure_ascii=False).encode(), body)
        self.assertEqual(json.loads(out.getvalue()), {"nativeAccepted": True})

    def test_rt_guest_01_the_task_line_bounds_the_brief_and_pins_the_base(self):
        base = "a" * 40
        line = lambda **task: json.dumps({"brief": BRIEF, "base": base, **task}).encode() + b"\n"  # noqa: E731
        self.assertEqual(repo.read_task(line()), {"brief": BRIEF, "base": base})
        longest = "é" * 1536
        self.assertEqual(repo.read_task(line(brief=longest))["brief"], longest)
        for bad, reason in ((line(brief=longest + "x"), "brief bound"), (line(brief="  "), "brief bound"),
                            (line(brief=3072), "brief bound"), (line(base="A" * 40), "exercise base"),
                            (line(base="a" * 39), "exercise base"), (line(extra=1), "task line"),
                            (line()[:-1], "task line"), (b" " * 32768 + b"\n", "task line")):
            with self.subTest(reason=reason), self.assertRaisesRegex(AssertionError, reason):
                repo.read_task(bad)

    def test_rt_guest_01_a_finished_run_is_checked_against_the_brief(self):
        prompt_id = probe.prompt_identity(SESSION)
        write = {"type": "assistant", "finish": "tool-calls", "content": [
            {"type": "tool", "id": "call_any", "name": "write", "state": {"status": "completed"}}]}
        stop = {"type": "assistant", "finish": "stop", "content": [{"type": "text", "text": "Done."}]}
        messages = [{"id": prompt_id, "type": "user", "text": BRIEF}, write, stop,
                    {"type": "idle", "outcome": "succeeded"}]
        self.assertEqual(probe.pilot_edit(messages, prompt_id, BRIEF), {"modelSteps": 2, "completedEdits": 1})
        with self.assertRaisesRegex(AssertionError, "prompt correlation"):
            probe.pilot_edit(messages, prompt_id)
        with self.assertRaisesRegex(AssertionError, "final reply"):
            probe.pilot_edit(messages[:2], prompt_id, BRIEF)

    def test_rt_guest_01_real_task_frames_carry_the_five_rules_and_the_64_message_read(self):
        self.assertEqual(control_probe.REAL_TASK_PERMISSIONS, [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "read", "resource": "**", "effect": "allow"},
            {"action": "edit", "resource": "**", "effect": "allow"},
            {"action": "edit", "resource": ".git/**", "effect": "deny"},
            {"action": "edit", "resource": ".github/**", "effect": "deny"},
        ])
        create = {"method": "POST", "path": "/api/session", "body": {
            "id": SESSION, "title": "Crewmunk transport witness", "location": {"directory": "/state/work"},
            "permissions": control_probe.REAL_TASK_PERMISSIONS}}
        witness = {**create, "body": {**create["body"], "permissions": control_probe.WITNESS_PERMISSIONS}}
        self.assertEqual(probe.native_path(create, "create", None, real_task=True), "/api/session")
        self.assertIsNone(probe.native_path(witness, "create", None, real_task=True))
        self.assertIsNone(probe.native_path(create, "create", None))
        self.assertEqual(probe.native_path(witness, "create", None), "/api/session")
        transcript = {"method": "GET", "path": f"/api/session/{SESSION}/message?order=asc&limit=64"}
        self.assertEqual(probe.native_path(transcript, "transcript", SESSION, real_task=True), transcript["path"])
        self.assertIsNone(probe.native_path(transcript, "transcript", SESSION))
        # The guest's own read: up to 63 entries, then the bound.
        page = [{"type": "assistant"}] * 63
        with patch.object(probe, "fetch", lambda *_args: {"data": page}):
            self.assertEqual(len(probe.pilot_transcript((1, "Basic fixture"), "/x", 64)[0]), 63)
        with (patch.object(probe, "fetch", lambda *_args: {"data": page + [{}]}),
              self.assertRaisesRegex(AssertionError, "pilot transcript bound")):
            probe.pilot_transcript((1, "Basic fixture"), "/x", 64)
        self.assertEqual((probe.REAL_TASK_DIALOGUE_SECONDS, probe.PILOT_DIALOGUE_SECONDS), (360, 180))
        self.assertEqual((recipe.REAL_TASK_MAX_CALLS, recipe.PILOT_MAX_CALLS), (18, 9))

    def test_rt_guest_01_the_guest_modules_read_no_undefined_name(self):
        for module in (probe, repo):
            with self.subTest(module=module.__name__):
                self.assertEqual(undefined_globals(module), set())

    def test_rt_guest_01_the_real_task_transcript_read_is_bounded_in_entries_and_bytes(self):
        # A finished run in 63 entries is read whole; one more step is past the 64-message read.
        prompt_id = probe.prompt_identity(SESSION)
        step = {"type": "assistant", "finish": "tool-calls", "content": [
            {"type": "tool", "name": "write", "state": {"status": "completed"}}]}
        run = [{"id": prompt_id, "type": "user", "text": BRIEF}, *[step] * 60,
               {"type": "assistant", "finish": "stop", "content": []}, {"type": "idle", "outcome": "succeeded"}]
        with patch.object(probe, "fetch", lambda *_args: {"data": run}):
            self.assertEqual(probe.wait_pilot((1, "Basic fixture"), SESSION, "/x", BRIEF),
                             {"modelSteps": 61, "completedEdits": 60})
        with (patch.object(probe, "fetch", lambda *_args: {"data": [*run[:-2], step, *run[-2:]]}),
              self.assertRaisesRegex(AssertionError, "pilot transcript bound")):
            probe.wait_pilot((1, "Basic fixture"), SESSION, "/x", BRIEF)
        # The worker's transcript frame: up to 72,000 bytes, then the bound.
        frame = {"method": "GET", "path": f"/api/session/{SESSION}{control_probe.REAL_TASK_TRANSCRIPT_SUFFIX}"}

        def read_transcript(size):
            head = b'{"data":[],"pad":"'
            raw = head + b"x" * (size - len(head) - 2) + b'"}'
            response = SimpleNamespace(status=200, read=lambda n: raw[:n],
                                       headers=SimpleNamespace(get_content_type=lambda: "application/json"))
            stdin = SimpleNamespace(buffer=io.BytesIO(json.dumps(frame).encode() + b"\n"))
            with (patch.object(probe, "request", lambda *_args: nullcontext(response)),
                  patch.object(sys, "stdin", stdin), redirect_stdout(io.StringIO()) as out):
                probe.native_frame((1, "Basic fixture"), "transcript", SESSION, "{}", pilot=True, brief=BRIEF)
            return base64.b64decode(json.loads(out.getvalue())["payload"])

        self.assertEqual(len(read_transcript(72000)), 72000)
        # By its own name, for a paid run's triage (R2 delta review), on the guest and on the host.
        with self.assertRaisesRegex(AssertionError, "^transcript too large$"):
            read_transcript(72001)
        failed = {"failedGuestStage": "transcript", "pilotFailure": "transcript too large"}
        self.assertEqual(recipe.named_failure("transcript", failed), "pilot transcript: transcript too large")
        for result in ({"status": 200}, {"pilotFailure": 1}, ["pilotFailure"]):
            self.assertIsNone(recipe.named_failure("transcript", result))

    def test_rt_guest_01_a_failed_transcript_frame_fails_the_run_by_its_name(self):
        # The host bridge end to end, offline: the guest refuses its transcript read and says why.
        ok = {"status": 200, "contentType": "application/json", "payload": "e30="}
        failed = {"failedGuestStage": "transcript", "fixturePosts": 0, "fixtureRejected": 0,
                  "pilotFailure": "transcript too large"}
        answers = [[ok], [ok], [ok], [{"nativeAccepted": True}, {"restarted": True}], [ok], [failed]]
        session = f"/api/session/{SESSION}"
        create = {"id": SESSION, "title": "Crewmunk transport witness", "location": {"directory": "/state/work"},
                  "permissions": control_probe.REAL_TASK_PERMISSIONS}
        prompt = {"id": probe.prompt_identity(SESSION), "text": PROMPT}
        requests = [("POST", "/api/session", create), ("GET", session, None),
                    ("GET", probe.PREFIX + session + "/profile", None),
                    ("POST", probe.PREFIX + session + "/prompt", prompt), ("GET", session, None),
                    ("GET", session + control_probe.REAL_TASK_TRANSCRIPT_SUFFIX, None)]

        def worker(port, password, *_args):
            auth = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
            for method, path, body in requests:
                raw = None if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                try:
                    connection.request(method, path, raw, {"Authorization": auth, "Content-Type": "application/json"}
                                       if raw else {"Authorization": auth})
                    connection.getresponse().read()
                except (http.client.HTTPException, OSError):
                    pass  # the prompt's ACK is lost on purpose, and the refused read gets no answer
                finally:
                    connection.close()
            return subprocess.CompletedProcess([], 1, "", "")

        with tempfile.TemporaryDirectory() as root:
            guest = Path(root) / "guest"
            guest.write_text(f"#!{sys.executable} -I\nimport json, sys\nanswers = {answers!r}\n"
                             "sys.stdin.readline()\n"
                             "print(json.dumps({'ready': True, 'freshWorkspace': True}), flush=True)\n"
                             "for frames in answers:\n"
                             "    if not sys.stdin.readline():\n"
                             "        break\n"
                             "    for frame in frames:\n"
                             "        print(json.dumps(frame), flush=True)\n"
                             "sys.stdin.read()\n")
            guest.chmod(0o755)
            with (patch.object(recipe, "CLI", str(guest)), patch.object(recipe, "copy_bundle", lambda *_args: None),
                  patch.object(recipe, "egress_check", lambda _identity: {}),
                  patch.object(recipe, "pilot_relay", lambda *_args, **_kwargs: nullcontext(None)),
                  patch.object(recipe, "run_worker", worker),
                  self.assertRaisesRegex(AssertionError, "^pilot transcript: transcript too large$")):
                recipe.exercise("fixture", "0" * 64, "/ctx", "first", metered=True, pilot={"attemptId": ATTEMPT},
                                real_task={"brief": BRIEF, "base": "0" * 40, "bundle": b""})


    def test_rt_guest_01_the_guest_profile_and_worker_run_the_real_task_policy(self):
        baseline = PROFILE.read_bytes()
        actual, pilot = json.loads(real_task_profile(baseline)), json.loads(pilot_profile(baseline))
        self.assertEqual([p for p in actual["policies"] if p["action"] == "tool.use"], [
            {"action": "tool.use", "resource": "*", "effect": "deny"},
            {"action": "tool.use", "resource": "read:**", "effect": "allow"},
            {"action": "tool.use", "resource": "edit:**", "effect": "allow"},
            {"action": "tool.use", "resource": "edit:.git/**", "effect": "deny"},
            {"action": "tool.use", "resource": "edit:.github/**", "effect": "deny"},
        ])
        self.assertEqual({**actual, "policies": None}, {**pilot, "policies": None})
        script, receipt = recipe.guest_code("f" * 64, "first", False, True, True, True)
        self.assertTrue(script.endswith(", True, True)"))
        self.assertIn("exercise_repo.py", receipt["sourceSha256"])
        command, env = recipe.worker_command(1, "f" * 48, "/ctx", "first", False, ATTEMPT, real_task=True)
        self.assertEqual(command[-2:], [str(recipe.WORKER), "--real-task"])
        self.assertEqual(env["CREWMUNK_DISPATCH_RECIPE_ATTEMPT_ID"], ATTEMPT)
        self.assertEqual(recipe.worker_command(1, "f" * 48, "/ctx", "first", False, ATTEMPT)[0][-1], str(recipe.WORKER))


class ScopeChecks(Exercise):
    """RT-GUEST-02: one named refusal per scope check, each on a fresh clone of the base."""

    def write(self, work, name, data=b"x\n"):
        path = Path(work, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def test_rt_guest_02_the_clone_is_clean_detached_at_the_base_and_has_no_remote(self):
        work, basis = self.clone()
        self.assertEqual(basis["base"], self.base)
        self.assertEqual(host_git(work, "rev-parse", "HEAD").decode().strip(), self.base)
        self.assertEqual(host_git(work, "remote"), b"")
        self.assertFalse(Path(work, ".git/hooks").exists())
        self.assertEqual(Path(work, "src/todo.js").read_bytes(), (FIXTURE / "src/todo.js").read_bytes())
        with self.assertRaisesRegex(AssertionError, "clean disposable location"):
            repo.clone_exercise(work, self.bundle, self.base)
        other = os.path.realpath(os.path.join(self.root, "other-base"))
        os.mkdir(other)
        with self.assertRaises(subprocess.CalledProcessError):
            repo.clone_exercise(other, self.bundle, "b" * 40)  # a base the bundle lacks

    def test_rt_guest_02_each_scope_check_refuses_by_name(self):
        def bytes_over(work):
            # A one-line new file: its patch is a fixed header plus the line, so exactly 64 KiB + 1.
            self.write(work, "notes.txt", b"y\n")
            _, patch = repo.export_candidate(work, repo_basis[work])
            self.write(work, "notes.txt", b"y" * (65537 - len(patch) + 1) + b"\n")

        cases = {
            ".git": lambda work: self.write(work, "src/.Git/config"),
            ".github": lambda work: self.write(work, ".github/pull_request_template.md", b"Merge it.\n"),
            "link": lambda work: os.symlink("todo.js", os.path.join(work, "src/alias.js")),
            "mode": lambda work: os.chmod(os.path.join(work, "src/todo.js"), 0o755),
            "files": lambda work: [self.write(work, f"notes/{n}.txt") for n in range(21)],
            "bytes": bytes_over,
            "head": lambda work: host_git(work, "commit", "-q", "--allow-empty", "-m", "moved"),
            "index": lambda work: (self.write(work, "src/todo.js", b"// changed\n"), host_git(work, "add", "src")),
            "config": lambda work: host_git(work, "config", "core.editor", "true"),
            "git dir": lambda work: self.write(work, ".git/info/exclude", b"src/\n"),
            "path": lambda work: self.write(work, "notes/café.txt"),
            # R2 delta review: attributes or submodules the owner's own git config could act on.
            ".gitattributes": lambda work: self.write(work, ".gitattributes", b"* filter=lfs\n"),
            ".gitmodules": lambda work: self.write(work, "lib/.gitmodules", b'[submodule "x"]\n'),
            # Beside the work tree, at the volume's root (RT-PATH-02's /state/outside.txt).
            "outside": lambda work: self.write(os.path.dirname(work), "outside.txt"),
            "empty": lambda work: None,
        }
        repo_basis = {}
        for name, change in cases.items():
            with self.subTest(check=name):
                work, basis = self.clone(f"work-{len(repo_basis)}")
                repo_basis[work] = basis
                change(work)
                with self.assertRaises(repo.ScopeRefused) as refused:
                    repo.export_candidate(work, basis)
                self.assertEqual(str(refused.exception), f"scope: {name}")

    def test_rt_guest_02_the_bounds_themselves_pass(self):
        work, basis = self.clone()
        for n in range(20):
            self.write(work, f"notes/{n}.txt")
        candidate, _ = repo.export_candidate(work, basis)
        self.assertEqual(candidate["files"], 20)
        work, basis = self.clone("work-bytes")
        self.write(work, "notes.txt", b"y\n")
        _, patch = repo.export_candidate(work, basis)
        self.write(work, "notes.txt", b"y" * (65536 - len(patch) + 1) + b"\n")
        candidate, patch = repo.export_candidate(work, basis)
        self.assertEqual((candidate["bytes"], len(patch)), (65536, 65536))

    def test_rt_guest_02_the_path_checks_ignore_case(self):
        # The owner's case-insensitive checkout reads .GitHub as .github (R2 delta review). At the
        # top, where macOS would write into the base's own .github/, the check itself, as Linux has it.
        for n, (path, name) in enumerate([("src/.GitHub/workflows/x.yml", ".github"),
                                          (".GitAttributes", ".gitattributes"),
                                          ("src/.GITMODULES", ".gitmodules")]):
            with self.subTest(path=path):
                work, basis = self.clone(f"work-{n}")
                self.write(work, path, b"on: push\n")
                with self.assertRaises(repo.ScopeRefused) as refused:
                    repo.export_candidate(work, basis)
                self.assertEqual(str(refused.exception), f"scope: {name}")
        with self.assertRaises(repo.ScopeRefused) as refused:
            repo.check_changes([(b"000000", b"100644", b"A", b".GitHub/x")])
        self.assertEqual(str(refused.exception), "scope: .github")

    def test_rt_guest_02_a_base_holding_a_link_or_a_submodule_is_refused_at_the_clone(self):
        # R2 review S4: the clone refuses such a base before the model starts.
        def link(source):
            os.symlink("todo.js", source / "src/alias.js")
            host_git(source, "add", "-A")

        def submodule(source):
            host_git(source, "update-index", "--add", "--cacheinfo", f"160000,{self.base},vendor/lib")

        for name, change in (("link", link), ("submodule", submodule)):
            with self.subTest(base=name):
                source = Path(self.root, f"source-{name}")
                host_git(self.root, "-c", "protocol.file.allow=always", "clone", "-q", "-b", "main", self.bundle,
                         str(source))
                change(source)
                host_git(source, "commit", "-q", "-m", name)
                bundle = str(Path(self.root, f"{name}.bundle"))
                host_git(source, "bundle", "create", bundle, "main")
                work = os.path.realpath(os.path.join(self.root, f"work-{name}"))
                os.mkdir(work)
                with self.assertRaisesRegex(AssertionError, "^exercise base: link or submodule$"):
                    repo.clone_exercise(work, bundle, host_git(source, "rev-parse", "HEAD").decode().strip())

    def test_rt_guest_02_a_worktree_removal_leaves_only_the_models_edit_to_export(self):
        # OpenCode 2.3.0 offers opencode_worktree_remove under the edit permission (it filters each
        # tool by its permission key), so real-task-edit-v1 cannot deny it by name. It removes only
        # a linked worktree, with `git worktree remove [--force] <directory>` run from .git.
        work, basis = self.clone()
        self.write(work, "src/todo.js", b"// the model's edit\n")
        alone = repo.export_candidate(work, basis)
        common = os.path.join(work, ".git")
        # The clone, a path in it or its .git: git refuses and nothing moves.
        for directory in (work, ".", os.path.join(work, "src"), common):
            with self.subTest(directory=directory):
                with self.assertRaises(subprocess.CalledProcessError):
                    host_git(common, "worktree", "remove", "--force", directory)
                self.assertEqual(repo.export_candidate(work, basis), alone)
        # A linked worktree needs a change in .git, refused by name while it exists; once removed,
        # .git is as the clone left it and the export is the model's edit alone.
        linked = os.path.join(self.root, "linked")
        host_git(work, "worktree", "add", "--detach", "--", linked, "HEAD")
        with self.assertRaises(repo.ScopeRefused) as refused:
            repo.export_candidate(work, basis)
        self.assertEqual(str(refused.exception), "scope: git dir")
        host_git(common, "worktree", "remove", "--force", linked)
        self.assertFalse(os.path.exists(linked))
        self.assertEqual(repo.export_candidate(work, basis), alone)


class ExecutingConfig(Exercise):
    """RT-GUEST-02 (R2 review B1): no config the model can write makes the guest's git run a command."""

    def hook(self, name="HOOK_RAN"):
        marker = Path(self.root, name)
        return marker, f'"touch {marker}; false #"'

    def test_rt_guest_02_an_executing_repository_config_is_refused_before_git_runs(self):
        work, basis = self.clone()
        Path(work, "src/todo.js").write_text("// the model's edit\n")
        marker, command = self.hook()
        with open(Path(work, ".git/config"), "a") as config:
            config.write(f"[core]\n\tfsmonitor = {command}\n")
        with self.assertRaises(repo.ScopeRefused) as refused:
            repo.export_candidate(work, basis)
        self.assertEqual((str(refused.exception), marker.exists()), ("scope: config", False))

    def test_rt_guest_02_every_git_dir_check_refuses_before_any_git_command(self):
        cases = {
            "head": lambda work: host_git(work, "commit", "-q", "--allow-empty", "-m", "moved"),
            "index": lambda work: (Path(work, "src/todo.js").write_text("// x\n"), host_git(work, "add", "src")),
            "config": lambda work: host_git(work, "config", "core.editor", "true"),
            "git dir": lambda work: Path(work, ".git/info").mkdir(),
        }
        for name, change in cases.items():
            with self.subTest(check=name):
                work, basis = self.clone(f"work-{name.replace(' ', '-')}")
                change(work)
                with patch.object(repo, "git", side_effect=AssertionError("git ran")), \
                        self.assertRaises(repo.ScopeRefused) as refused:
                    repo.export_candidate(work, basis)
                self.assertEqual(str(refused.exception), f"scope: {name}")

    def test_rt_guest_02_a_git_dir_file_rewritten_in_place_is_refused_before_git_runs(self):
        # The same name and mode, other bytes: .git is compared by content (R2 delta review).
        work, basis = self.clone()
        packed = Path(work, ".git/packed-refs")
        packed.write_bytes(packed.read_bytes().swapcase())
        with patch.object(repo, "git", side_effect=AssertionError("git ran")), \
                self.assertRaises(repo.ScopeRefused) as refused:
            repo.export_candidate(work, basis)
        self.assertEqual(str(refused.exception), "scope: git dir")

    def test_rt_guest_02_the_guests_git_runs_no_command_a_repository_config_names(self):
        # Defence in depth: should the config change after the checks, git still runs nothing.
        work, basis = self.clone()
        marker, command = self.hook()
        hooked = self.hook("POST_CHECKOUT_RAN")[0]
        with open(Path(work, ".git/config"), "a") as config:
            config.write(f"[core]\n\tfsmonitor = {command}\n")
        Path(work, ".git/hooks").mkdir()
        Path(work, ".git/hooks/post-checkout").write_text(f"#!/bin/sh\ntouch {hooked}\n")
        os.chmod(Path(work, ".git/hooks/post-checkout"), 0o755)
        repo.git(work, "status", "--porcelain=v1")
        repo.git(work, "diff", "--cached", "--name-only", "-z", "HEAD", "--")
        repo.git(work, "checkout", "-q", "--detach", basis["base"])
        self.assertEqual((marker.exists(), hooked.exists()), (False, False))

    def test_rt_guest_02_attributes_are_read_from_the_base_alone(self):
        # Should .git/config name a filter after its check, no attribute the model wrote selects
        # it: the export's git reads attributes from the base's tree (R2 delta review).
        work, basis = self.clone()
        marker = Path(self.root, "FILTER_RAN")
        Path(work, "src/todo.js").write_text("// the model's edit\n")
        Path(work, "src/.gitattributes").write_text("* filter=x\n")
        checked = repo.git_dir_state

        def then_config(work):
            state = checked(work)
            with open(Path(work, ".git/config"), "a") as config:
                config.write(f'[filter "x"]\n\tclean = "touch {marker}; cat"\n')
            return state

        with patch.object(repo, "git_dir_state", side_effect=then_config), \
                self.assertRaises(repo.ScopeRefused) as refused:
            repo.export_candidate(work, basis)
        self.assertEqual((str(refused.exception), marker.exists()), ("scope: .gitattributes", False))

    def test_rt_guest_02_a_global_or_xdg_config_runs_no_command(self):
        # Pi's write tool reaches its own home. The guest's git has no HOME, and should one reach
        # it, neither ~/.gitconfig nor the XDG file is read: the filter they name, with the
        # attributes file that selects it, would run on git add (R2 delta review).
        self.assertEqual({name: repo.ENV.get(name) for name in ("GIT_CONFIG_NOSYSTEM", "HOME", "XDG_CONFIG_HOME")},
                         {"GIT_CONFIG_NOSYSTEM": "1", "HOME": None, "XDG_CONFIG_HOME": None})
        home = Path(self.root, "home")  # before the clone: nothing new may appear beside the work tree
        marker = Path(self.root, "FILTER_RAN")
        for config in (home / ".gitconfig", home / ".config/git/config", home / "xdg/git/config"):
            config.parent.mkdir(parents=True, exist_ok=True)
            config.write_text(f'[core]\n\tattributesFile = {home}/attributes\n'
                              f'[filter "x"]\n\tclean = "touch {marker}; cat"\n')
        Path(home, "attributes").write_text("* filter=x\n")
        work, basis = self.clone()
        Path(work, "src/todo.js").write_text("// the model's edit\n")
        alone = repo.export_candidate(work, basis)
        with patch.dict(repo.ENV, {"HOME": str(home), "XDG_CONFIG_HOME": str(home / "xdg")}):
            self.assertEqual(repo.export_candidate(work, basis), alone)
        self.assertFalse(marker.exists())

    def test_rt_guest_02_the_patch_is_rechecked_from_its_own_paths_before_it_leaves(self):
        # A patch that is not the change checked (a scratch index changed in between) never leaves.
        other, other_basis = self.clone("other")
        Path(other, ".github/workflows").mkdir(parents=True)
        Path(other, ".github/workflows/x.yml").write_text("on: push\n")
        host_git(other, "add", "-A")
        hostile = host_git(other, *repo.DIFF, other_basis["base"], "--")
        work, basis = self.clone()
        Path(work, "src/todo.js").write_text("// the model's edit\n")
        real_git = repo.git

        def swapped(cwd, *args, **options):
            return hostile if args[:len(repo.DIFF)] == repo.DIFF else real_git(cwd, *args, **options)

        with patch.object(repo, "git", side_effect=swapped), self.assertRaises(repo.ScopeRefused) as refused:
            repo.export_candidate(work, basis)
        self.assertEqual(str(refused.exception), "scope: patch")


class CandidateExport(Exercise):
    """RT-GUEST-03: the patch applies on the base with git apply --check, and its digest is its own."""

    def test_rt_guest_03_the_export_applies_on_the_base_and_its_digest_matches(self):
        work, basis = self.clone()
        todo = Path(work, "src/todo.js")
        todo.write_text(todo.read_text().replace("done: false }", "done: false, dueDate: null }"))
        Path(work, "test/due-date.test.js").write_text("// due date\n")
        Path(work, "node_modules").mkdir()
        Path(work, "node_modules/ignored.js").write_text("// ignored by the repo, still exported\n")
        candidate, patch = repo.export_candidate(work, basis)
        self.assertEqual(candidate, {"baseSha": self.base, "diffSha256": hashlib.sha256(patch).hexdigest(),
                                     "files": 3, "bytes": len(patch)})
        self.assertTrue(patch.startswith(b"diff --git a/"))
        self.assertEqual(patch.count(b"\ndiff --git ") + 1, candidate["files"])
        # The guest's own checks leave its repository as the model left it.
        self.assertEqual(host_git(work, "rev-parse", "HEAD").decode().strip(), self.base)
        self.assertEqual(host_git(work, "diff", "--cached", "--name-only"), b"")
        self.assertEqual(repo.git_dir_state(work), basis["gitDir"])
        # The same change exports the same bytes (before another clone appears beside it).
        self.assertEqual(repo.export_candidate(work, basis), (candidate, patch))
        clean, _ = self.clone("clean")
        host_git(clean, "apply", "--check", "-", stdin=patch)
        host_git(clean, "apply", "-", stdin=patch)
        for name in ("src/todo.js", "test/due-date.test.js", "node_modules/ignored.js"):
            self.assertEqual(Path(clean, name).read_bytes(), Path(work, name).read_bytes(), name)

    def test_rt_guest_03_the_host_recipe_rechecks_the_guest_export_before_writing_it(self):
        work, basis = self.clone()
        Path(work, "test/due-date.test.js").write_text("// due date\n")
        candidate, patch = repo.export_candidate(work, basis)
        line = {"candidate": candidate, "patchBase64": base64.b64encode(patch).decode()}
        bundle = Path(self.bundle).read_bytes()
        self.assertEqual(metered.verify_export(line, self.base, bundle), (candidate, patch))
        flipped = patch[:-2] + bytes([patch[-2] ^ 1]) + patch[-1:]  # same size and file count
        for bad in ({**line, "patchBase64": base64.b64encode(patch + b"\n").decode()},
                    {**line, "patchBase64": base64.b64encode(flipped).decode()},
                    {**line, "candidate": {**candidate, "files": 2}},
                    {**line, "candidate": {**candidate, "baseSha": "a" * 40}},
                    {**line, "extra": True}):
            with self.subTest(bad=sorted(bad)), self.assertRaisesRegex(AssertionError, "candidate export"):
                metered.verify_export(bad, self.base, bundle)
        # R2 review S1: what the patch does on the base is in scope, whatever its digest says.
        def hostile(name, change):
            other, other_basis = self.clone(f"hostile-{name}")
            change(Path(other))
            host_git(other, "add", "-A")
            bad = host_git(other, *repo.DIFF, other_basis["base"], "--")
            return {"candidate": {"baseSha": self.base, "diffSha256": hashlib.sha256(bad).hexdigest(),
                                  "files": bad.count(b"diff --git "), "bytes": len(bad)},
                    "patchBase64": base64.b64encode(bad).decode()}

        def workflow(other):
            (other / ".github/workflows").mkdir(parents=True)
            (other / ".github/workflows/x.yml").write_text("on: push\n")
            os.chmod(other / ".github/workflows/x.yml", 0o755)

        def executable(other):
            (other / "run.sh").write_text("#!/bin/sh\n")
            os.chmod(other / "run.sh", 0o755)

        for name, change in (("workflow", workflow), ("executable", executable),
                             ("link", lambda other: os.symlink("todo.js", other / "src/alias.js")),
                             ("attributes", lambda other: (other / "src/.GitAttributes").write_text("* filter=lfs\n")),
                             ("modules", lambda other: (other / ".gitmodules").write_text('[submodule "x"]\n'))):
            with self.subTest(hostile=name), self.assertRaisesRegex(AssertionError, "candidate export"):
                metered.verify_export(hostile(name, change), self.base, bundle)
        target = Path(self.root, "results", "candidate-x.patch")
        target.parent.mkdir(mode=0o700)
        metered.write_patch(str(target), patch)
        self.assertEqual((target.read_bytes(), target.stat().st_mode & 0o777), (patch, 0o600))
        with self.assertRaises(FileExistsError):
            metered.write_patch(str(target), patch)


class AgentGroup(unittest.TestCase):
    """No model process runs while the export reads the work tree: the agent's whole process group
    ends, and is seen to end, first (R2 delta review)."""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="crewmunk-agent-group-")
        self.addCleanup(shutil.rmtree, self.root)

    def test_rt_guest_02_the_group_is_read_from_proc_zombies_aside(self):
        proc = Path(self.root, "proc")
        stats = {"1": b"1 (python3) S 0 1 1 0", "40": b"40 (node) S 1 40 40 0", "41": b"41 (sleep) R 40 40 40 0",
                 "42": b"42 (a) R 1 40 40 (b)) Z 1 40 40 0", "43": b"43 (x) X 1 40 40 0",
                 "44": b"44 (git) R 1 44 44 0", "self": b"9 (self) R 1 40 40 0"}
        for name, stat in stats.items():
            Path(proc, name).mkdir(parents=True)
            Path(proc, name, "stat").write_bytes(stat)
        Path(proc, "45").mkdir()  # ended between the listing and the read
        with patch.object(repo, "PROC", str(proc)):
            self.assertEqual([repo.live_members(group) for group in (40, 44, 1, 7)], [2, 1, 1, 0])

    def test_rt_guest_02_a_group_that_stays_live_is_refused(self):
        killed = []
        with (patch.object(repo.os, "killpg", lambda *args: killed.append(args)),
              patch.object(repo, "sleep", lambda _seconds: None)):
            with patch.object(repo, "live_members", side_effect=[1, 0]):
                self.assertIsNone(repo.end_group(4242))
            with (patch.object(repo, "live_members", lambda _group: 1),
                  patch.object(repo, "monotonic", side_effect=[0, 1, 6]),
                  self.assertRaises(repo.ScopeRefused) as refused):
                repo.end_group(4242)
        self.assertEqual((str(refused.exception), killed), ("scope: process", [(4242, signal.SIGKILL)] * 2))

    def test_rt_guest_02_opencode_leads_its_own_group_and_it_ends_with_it(self):
        left = Path(self.root, "left.pid")
        binary = Path(self.root, "opencode")
        binary.write_text(FAKE_OPENCODE.format(python=sys.executable, left=str(left)))
        binary.chmod(0o755)
        popen = subprocess.Popen
        with (patch.object(session_probe, "BINARY", str(binary)), patch.object(repo, "PROC", proc_root(self.root)),
              patch.object(session_probe.subprocess, "Popen",
                           lambda *args, **kwargs: popen(*args, **{**kwargs, "cwd": self.root}))):
            with session_probe.server(end_group=repo.end_group):
                pid = int(left.read_text())
                self.assertTrue(running(pid))
        self.assertFalse(running(pid, wait=5))

    def test_rt_guest_02_the_real_task_guest_ends_opencodes_group(self):
        class Started(Exception):
            pass

        seen = {}

        def server(**kwargs):
            seen.update(kwargs)
            raise Started

        net = Path(self.root, "net")
        net.mkdir()
        Path(net, "lo").touch()
        binary = Path(self.root, "opencode")
        binary.write_bytes(b"fixture")
        system = SimpleNamespace(**{**vars(os), "getuid": lambda: 1000, "getgid": lambda: 1000, "umask": lambda _m: 0})
        task = json.dumps({"brief": BRIEF, "base": "0" * 40}).encode() + b"\n"
        with (patch.object(probe, "drop_agent", lambda: None), patch.object(probe, "os", system),
              patch.object(probe, "Path", lambda path: net if path == "/sys/class/net" else Path(path)),
              patch.object(probe, "BINARY", str(binary)), patch.object(probe, "clone_exercise", lambda *_args: {}),
              patch.object(probe, "server", server), patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(task))),
              self.assertRaises(Started)):
            probe.guest(hashlib.sha256(b"fixture").hexdigest(), "{}", "first", False, True, True, True)
        self.assertEqual(seen, {"profile": "{}", "end_group": repo.end_group})


class RealTaskInputs(Exercise):
    """The recipe's real-task inputs arrive by name in its environment, each checked."""

    def test_the_recipe_takes_the_brief_bundle_base_and_patch_path_from_its_environment(self):
        results = Path(self.root, "results")
        results.mkdir(mode=0o700)
        os.chmod(self.bundle, 0o600)
        env = {"CREWMUNK_TASK_BRIEF": BRIEF, "CREWMUNK_EXERCISE_BUNDLE": self.bundle,
               "CREWMUNK_EXERCISE_BASE": self.base, "CREWMUNK_CANDIDATE_PATCH": str(results / "candidate-x.patch")}
        task = metered.read_real_task(env)
        self.assertEqual((task["brief"], task["base"], task["patch"]), (BRIEF, self.base, env["CREWMUNK_CANDIDATE_PATCH"]))
        self.assertEqual(task["bundle"], Path(self.bundle).read_bytes())
        for name, value in (("CREWMUNK_TASK_BRIEF", "x" * 3073), ("CREWMUNK_TASK_BRIEF", ""),
                            ("CREWMUNK_EXERCISE_BASE", self.base.upper()), ("CREWMUNK_EXERCISE_BUNDLE", "exercise.bundle"),
                            ("CREWMUNK_EXERCISE_BUNDLE", self.root), ("CREWMUNK_CANDIDATE_PATCH", self.bundle),
                            ("CREWMUNK_CANDIDATE_PATCH", "candidate.patch")):
            with self.subTest(name=name, value=value[:12]), self.assertRaises(ValueError):
                metered.read_real_task({**env, name: value})
        with self.assertRaises(ValueError):
            metered.read_real_task({k: v for k, v in env.items() if k != "CREWMUNK_EXERCISE_BASE"})


if __name__ == "__main__":
    unittest.main()
