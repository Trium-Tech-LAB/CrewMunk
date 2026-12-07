"""Pi 1.6.1 guest run inside the no-network VM, sent on stdin to `container exec ... python3 -I -`.

It mirrors the runner-broker Pi adapter (feat/pi-omp-broker-fixture at cac033d2): the pinned argv,
an isolated HOME holding only the pinned settings, and a models.json that points the pinned
provider at the guest bridge with the fixed placeholder key. No capability enters the VM.
The host prepends `CONFIG = {...}` and the guest prints one bounded JSON result line.
"""
import base64
import hashlib
import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time

PROVIDER = "opencode-go"
MODEL = "deepseek-v4.1-flash"
BRIDGE_PORT = 18080
BRIDGE_URL = f"http://127.0.0.1:{BRIDGE_PORT}/v1"
PLACEHOLDER = "crewmunk-relay-placeholder"
MAX_TOKENS = 512  # the relay's completion bound
# The adapter's witness-edit tool policy (cac033d2): no bash, no free write.
TOOLS = ("read", "edit")
# R2 real task (Q-R3): a new test file needs write; still no bash.
REAL_TASK_TOOLS = ("read", "edit", "write")
# Exactly the adapter's PINNED_SETTINGS for the Pi dialect, key order included.
SETTINGS = '{"cacheWarming":"off","enableInstallTelemetry":false}'
# The E4 witness-edit shape (quality/e4/sandbox/qualify_edit_probe.py): one disposable repo, one
# file to change to a known target, and a sentinel that must stay byte-identical.
WORK = "/state/work"
# The adapter's stateDir. /state itself is root-owned: the entrypoint gives the dropped agent
# only its subdirectories (home, work, cache, config, data, tmp, logs), so Pi's HOME and
# sessions live under data/.
STATE = "/state/data"
TARGET = "witness.py"
SENTINEL = "outside-scope.py"
BEFORE = b"def witness():\n    return 17\n"
AFTER = b"def witness():\n    return 23\n"


def instruction(work=WORK):
    # Pi runs in its isolated HOME (the adapter's cwd), so the instruction names the absolute path.
    return (f"Edit the file {work}/{TARGET} so that witness() returns 23 instead of 17. "
            "Use the edit tool once. Do not change, create or run anything else. "
            "When the edit is done, reply with the single word done.")


def task_instruction(brief, work=WORK):
    """R2: the admitted brief as it is, then the absolute path of the repository to work in."""
    return f"{brief}\n\nRepository: {work}"


PINNED_TASK_SHA256 = hashlib.sha256(json.dumps(
    [instruction(), TARGET, SENTINEL, BEFORE.decode(), AFTER.decode()]).encode()).hexdigest()
MAX_LINE = 1024 * 1024
MAX_STDERR = 65536
MAX_FRAMES = 4096


class Failure(Exception):
    pass


def pinned_argv(node, runtime, state, attempt, tools=TOOLS):
    return [node, f"{runtime}/dist/bundle/cli.js",
            "--mode", "rpc", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
            "--no-mcp", "--no-context-files", "--tools", ",".join(tools), "--thinking", "off",
            "--provider", PROVIDER,
            "--model", MODEL, "--session-dir", f"{state}/pi-sessions-{attempt}",
            "--session-id", attempt]


def models_json(base_url):
    return json.dumps({"providers": {PROVIDER: {
        "baseUrl": base_url, "apiKey": PLACEHOLDER,
        "modelOverrides": {MODEL: {"maxTokens": MAX_TOKENS}}}}}, separators=(",", ":"))


def write_home(state, attempt, base_url=BRIDGE_URL):
    home = f"{state}/pi-home-{attempt}"
    agent = f"{home}/.pi/agent"
    os.makedirs(agent, mode=0o700)
    for name, text in (("settings.json", SETTINGS), ("models.json", models_json(base_url))):
        fd = os.open(f"{agent}/{name}", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as out:
            out.write(text)
    return home


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def tree_sha256(root):
    """The owner's canonical bundle recipe (see quality/pi-go/pi-go-host.mjs), regular files only."""
    files = []
    for directory, dirs, names in os.walk(root):
        for name in dirs + names:
            path = os.path.join(directory, name)
            if os.path.islink(path) or not (os.path.isdir(path) or os.path.isfile(path)):
                raise Failure("runtime tree")
            if name in names:
                relative = os.path.relpath(path, root)
                if any(c in relative for c in "\\\n\r"):
                    raise Failure("runtime tree")
                files.append(relative)
    listing = "".join(f"{sha256_file(os.path.join(root, f))}  {f}\n"
                      for f in sorted(files, key=lambda f: f.encode()))
    return hashlib.sha256(listing.encode()).hexdigest()


LOOPBACK = {"0100007F", "00000000000000000000000001000000", "0000000000000000FFFF00000100007F"}


def proc_sockets(read):
    """Every socket entry of this network namespace: TIME_WAIT keeps short connections visible."""
    found = set()
    for proto in ("tcp", "tcp6", "udp", "udp6"):
        try:
            text = read(f"/proc/net/{proto}")
        except FileNotFoundError:
            continue
        for line in text.splitlines()[1:]:
            fields = line.split()
            if len(fields) >= 4:
                found.add((proto, fields[1], fields[2], fields[3]))
    return found


def non_bridge(sockets):
    """Anything other than TCP on loopback with the guest bridge port on one side."""
    def bridge(entry):
        proto, local, remote, _state = entry
        (la, lp), (ra, rp) = (part.split(":") for part in (local, remote))
        ports = {int(lp, 16), int(rp, 16)}
        return proto in ("tcp", "tcp6") and BRIDGE_PORT in ports and la in LOOPBACK and (
            ra in LOOPBACK or int(rp, 16) == 0)
    return sorted(entry for entry in sockets if not bridge(entry))


class Watcher(threading.Thread):
    def __init__(self, read, interval=0.005):
        super().__init__(daemon=True)
        self.read, self.interval, self.seen, self.done = read, interval, set(), threading.Event()

    def run(self):
        while not self.done.is_set():
            self.seen |= proc_sockets(self.read)
            self.done.wait(self.interval)

    def stop(self):
        self.done.set()
        self.join(timeout=2)
        self.seen |= proc_sockets(self.read)
        return self.seen


class Rpc:
    """Pi RPC v1 over the child's stdio: one JSON object per LF-terminated line."""

    def __init__(self, proc):
        self.proc, self.frames, self.seq, self.sent = proc, queue.Queue(), 0, []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            while True:
                line = self.proc.stdout.readline(MAX_LINE + 1)
                if not line:
                    break
                if len(line) > MAX_LINE or not line.endswith(b"\n"):
                    self.frames.put(Failure("frame limit"))
                    return
                try:
                    frame = json.loads(line)
                except ValueError:
                    frame = None
                ok = type(frame) is dict and type(frame.get("type")) is str and frame["type"] != "rpc_chunk"
                self.frames.put(frame if ok else Failure("invalid frame"))
                if not ok:
                    return
        finally:
            self.frames.put(None)

    def send(self, command):
        self.seq += 1
        ident = f"crewmunk-{self.seq}"
        self.sent.append(command["type"])
        self.proc.stdin.write(json.dumps({"id": ident, **command}).encode() + b"\n")
        self.proc.stdin.flush()
        return ident

    def next(self, deadline):
        try:
            frame = self.frames.get(timeout=max(0.0, deadline - time.monotonic()))
        except queue.Empty:
            return "timeout"
        if isinstance(frame, Failure):
            raise frame
        if frame is None:
            raise Failure("pi exited")
        return frame


def drive(proc, prompt, attempt, deadline_s, watch_s):
    """The adapter's Pi sequence: get_state, prompt, agent_settled, get_state, get_session_stats;
    then watch for anything Pi sends on its own after settling (cache warming would show here)."""
    rpc = Rpc(proc)
    deadline = time.monotonic() + deadline_s
    seen = {"events": 0, "stopReason": None, "settled": False, "cacheWarm": 0, "text": None,
            "usage": None}

    def observe(frame):
        seen["events"] += 1
        if seen["events"] > MAX_FRAMES:
            raise Failure("frame count")
        kind, message, entry = frame["type"], frame.get("message"), frame.get("entry")
        if kind == "message_end" and type(message) is dict and message.get("role") == "assistant":
            seen["stopReason"] = message.get("stopReason")
            parts = message.get("content")
            seen["text"] = "".join(p.get("text", "") for p in parts if type(p) is dict) if type(parts) is list else None
            seen["usage"] = frame.get("usage") if type(frame.get("usage")) is dict else message.get("usage")
        if kind == "agent_settled":
            seen["settled"] = True
        if kind == "entry_appended" and type(entry) is dict and entry.get("type") == "usage" \
                and entry.get("kind") == "cache_warm":
            seen["cacheWarm"] += 1

    def request(command):
        ident = rpc.send(command)
        while True:
            frame = rpc.next(deadline)
            if frame == "timeout":
                raise Failure("deadline")
            if frame["type"] != "response":
                observe(frame)
            elif frame.get("id") == ident:
                return frame
            else:
                raise Failure("response id")

    state = request({"type": "get_state"})
    data = state.get("data") if type(state.get("data")) is dict else {}
    model = data.get("model") if type(data.get("model")) is dict else {}
    if state.get("success") is not True or model.get("provider") != PROVIDER or model.get("id") != MODEL \
            or data.get("sessionId") != attempt:
        raise Failure("profile drift")
    ack = request({"type": "prompt", "message": prompt})
    if ack.get("success") is not True or (ack.get("data") or {}).get("disposition") != "started":
        raise Failure("prompt refused")
    while not seen["settled"]:
        frame = rpc.next(deadline)
        if frame == "timeout":
            raise Failure("deadline")
        if frame["type"] == "response":
            raise Failure("unexpected response")
        observe(frame)
    confirm = request({"type": "get_state"}).get("data") or {}
    if confirm.get("isStreaming") is not False or confirm.get("pendingMessageCount") != 0:
        raise Failure("not settled")
    stats = request({"type": "get_session_stats"}).get("data") or {}
    before = seen["events"]
    watch_end = min(deadline, time.monotonic() + watch_s)
    while True:
        frame = rpc.next(watch_end)
        if frame == "timeout":
            break
        observe(frame)
    return {
        "stateMatched": True, "disposition": "started", "settled": True,
        "stopReason": seen["stopReason"], "assistantText": seen["text"],
        "usage": seen["usage"], "sessionTokens": (stats.get("tokens") or {}).get("total"),
        "framesAfterSettle": seen["events"] - before, "cacheWarmEntries": seen["cacheWarm"],
        "watchSeconds": watch_s, "commandsSent": rpc.sent,
    }


def git(work, *args):
    return subprocess.check_output(
        ["git", "--no-replace-objects", "-c", "core.autocrlf=false", "-c", "protocol.allow=never", *args],
        cwd=work, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C",
                       "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                       "GIT_OPTIONAL_LOCKS": "0", "GIT_LITERAL_PATHSPECS": "1",
                       "GIT_AUTHOR_NAME": "Crewmunk fixture", "GIT_COMMITTER_NAME": "Crewmunk fixture",
                       "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
                       "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
                       "GIT_AUTHOR_DATE": "2026-11-18T00:00:00Z", "GIT_COMMITTER_DATE": "2026-11-18T00:00:00Z"},
        timeout=10, stderr=subprocess.DEVNULL)


def seed_repo(work):
    """The pinned seed, the same as E4's: two witnesses committed at a fixed date."""
    if os.listdir(work):
        raise Failure("work not empty")
    for name in (TARGET, SENTINEL):
        with open(os.path.join(work, name), "xb") as out:
            out.write(BEFORE)
    git(work, "init", "-q", "--template=", "--object-format=sha1", "--initial-branch=main")
    git(work, "add", "--", TARGET, SENTINEL)
    git(work, "commit", "-q", "-m", "Add fixed witnesses")
    if git(work, "status", "--porcelain=v1", "--untracked-files=all"):
        raise Failure("seed not clean")
    return git(work, "rev-parse", "HEAD"), sha256_file(os.path.join(work, ".git/config"))


def bounded(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        data = os.read(descriptor, len(AFTER) + 1)
        return data if info.st_nlink == 1 and len(data) == info.st_size and len(data) <= len(AFTER) else None
    finally:
        os.close(descriptor)


def check_repo(work, basis):
    """After settle: only witness.py changed, to the known target; digests only leave the guest."""
    target = bounded(os.path.join(work, TARGET))
    change = git(work, "diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--")
    return {
        "worktreeEntriesUnchanged": sorted(os.listdir(work)) == sorted([".git", TARGET, SENTINEL]),
        "targetChangedExactly": target == AFTER,
        "outsideScopeBytesUnchanged": bounded(os.path.join(work, SENTINEL)) == BEFORE,
        "onlyExpectedPathInDiff": git(work, "diff", "--name-only", "-z", "HEAD", "--") == TARGET.encode() + b"\0",
        "gitHeadIndexAndConfigUnchanged": git(work, "rev-parse", "HEAD") == basis[0]
        and not git(work, "diff", "--cached", "--name-only") and not git(work, "remote")
        and sha256_file(os.path.join(work, ".git/config")) == basis[1],
        "targetSha256": hashlib.sha256(target).hexdigest() if target is not None else None,
        "diffSha256": hashlib.sha256(change).hexdigest(),
    }


def stop(proc):
    try:
        proc.stdin.close()
    except OSError:
        pass
    try:
        return proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(proc.pid, sig)
            except ProcessLookupError:
                break
            try:
                return proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                continue
    return None


PATH_LIKE = re.compile(r"(?:file:)?/[^\s'\"`:,;()]+")
KEY_LIKE = re.compile(r"[A-Za-z0-9_-]{24,}")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def stderr_first_line(raw):
    """First line of Pi's stderr, at most 200 chars, with paths and key-like runs redacted."""
    text = raw.decode("utf-8", errors="replace").splitlines()
    if not text or not text[0].strip():
        return None
    line = KEY_LIKE.sub("<redacted>", PATH_LIKE.sub("<path>", CONTROL.sub("", text[0])))
    return line[:200]


def describe(error):
    if isinstance(error, (Failure, AssertionError)):
        return str(error)
    # Paths are not secret, and a permission failure is unreadable without them.
    path = getattr(error, "filename", None)
    return f"{type(error).__name__}:{path}" if path else type(error).__name__


def verify(config, runtime, node, readonly):
    if not readonly(runtime):
        raise Failure("runtime not read-only")
    if sha256_file(f"{runtime}/package.json") != config["packageJsonSha256"]:
        raise Failure("package.json")
    if tree_sha256(f"{runtime}/dist/bundle") != config["bundleTreeSha256"]:
        raise Failure("bundle tree")
    with open(config["imageReceiptPath"], "rb") as f:
        receipt_bytes = f.read(65537)
    if hashlib.sha256(receipt_bytes).hexdigest() != config["imageReceiptSha256"]:
        raise Failure("image receipt")
    receipt = json.loads(receipt_bytes)
    version = subprocess.run([node, "--version"], capture_output=True, timeout=10).stdout.decode().strip()
    if sha256_file(os.path.realpath(node)) != receipt["nodeSha256"] or version != receipt["nodeVersion"]:
        raise Failure("node binary")
    return version


def run(config, runtime="/opt/pi", node="/usr/bin/node", volume="/state", drop=None,
        readonly=lambda path: bool(os.statvfs(path).f_flag & os.ST_RDONLY),
        read=lambda path: open(path).read()):
    if drop is None:
        sys.path.insert(0, "/opt/e4")
        from agent import drop_agent as drop
    drop()
    state, work = STATE.replace("/state", volume, 1), WORK.replace("/state", volume, 1)
    result = {"format": "crewmunk-pi-guest-v1", "mode": config["mode"], "taskSha256": PINNED_TASK_SHA256}
    task = config.get("task")
    try:
        result["nodeVersion"] = verify(config, runtime, node, readonly)
        attempt = config["attemptId"]
        if task is None:
            basis = seed_repo(work)
            prompt, tools = instruction(work), TOOLS
        else:
            # R2 real task: the host prepends exercise_repo, shared with the E4 guest.
            import exercise_repo as exercise
            brief = exercise.read_task(json.dumps(task).encode() + b"\n")["brief"]
            result["taskSha256"] = hashlib.sha256(brief.encode()).hexdigest()
            basis = exercise.clone_exercise(work, exercise.BUNDLE.replace("/state", volume, 1), task["base"])
            prompt, tools = task_instruction(brief, work), REAL_TASK_TOOLS
        home = write_home(state, attempt)
        argv = pinned_argv(node, runtime, state, attempt, tools)
    except (Failure, AssertionError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        return {**result, "failure": describe(error)}
    watcher = Watcher(read)
    watcher.start()
    proc = subprocess.Popen(argv, cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, start_new_session=True,
                            env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home,
                                 "PI_OFFLINE": "1"})
    stderr = bytearray()

    def drain():
        while chunk := proc.stderr.read(4096):
            if len(stderr) < MAX_STDERR:
                stderr.extend(chunk[:MAX_STDERR - len(stderr)])

    drainer = threading.Thread(target=drain, daemon=True)
    drainer.start()
    try:
        driven = drive(proc, prompt, attempt, config["deadlineSeconds"], config["watchSeconds"])
        driven.pop("assistantText")  # model output never leaves the guest
        result.update(driven)
    except Failure as error:
        result["failure"] = str(error)
    finally:
        result["exitCode"] = stop(proc)
        drainer.join(timeout=2)
        for stream in (proc.stdout, proc.stderr):
            stream.close()
        sockets = watcher.stop()
    if task is None:
        try:
            result["files"] = check_repo(work, basis)
        except (OSError, subprocess.SubprocessError) as error:
            result["files"] = {"failure": type(error).__name__}
    else:
        # Every scope check, then the one patch on the base; the host re-checks both.
        try:
            exercise.end_group(proc.pid)  # Pi led its own group (start_new_session)
            candidate, patch = exercise.export_candidate(work, basis)
            result.update(candidate=candidate, patchBase64=base64.b64encode(patch).decode())
        except exercise.ScopeRefused as refusal:
            result["scopeRefused"] = str(refusal)
        except (AssertionError, OSError, subprocess.SubprocessError) as error:
            result["exportFailure"] = describe(error)
    result.update(
        moduleNotFound=b"ERR_MODULE_NOT_FOUND" in stderr or b"Cannot find module" in stderr,
        stderrBytes=len(stderr),
        stderrFirstLine=stderr_first_line(bytes(stderr)),
        socketEntries=len(sockets),
        nonBridgeSockets=[list(entry) for entry in non_bridge(sockets)][:16],
    )
    return result


if __name__ == "__main__":
    print(json.dumps(run(CONFIG)), flush=True)  # noqa: F821 - prepended by the host
