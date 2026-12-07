"""The exercise repository inside a guest, shared by the E4 and Pi real-task runs (E9 plan 2.2).

The host copies the pinned base's bundle into the volume; the guest clones it into the empty work
directory, lets the model work, then checks what changed and exports one bounded patch on the
base. Every refusal names its check: ScopeRefused("scope: <name>").
"""
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import tempfile
from contextlib import suppress
from time import monotonic, sleep

BUNDLE = "/state/tmp/exercise.bundle"
# The server's own bound on an admitted brief (R1: BRIEF_TOO_LARGE over 3072 bytes).
BRIEF_BYTES = 3072
# One task line: the brief JSON-escaped at worst six bytes per byte, and the base.
TASK_LINE_BYTES = 32768
MAX_FILES = 20
MAX_PATCH_BYTES = 65536
GIT = "/usr/bin/git"
PROC = "/proc"
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
       "GIT_OPTIONAL_LOCKS": "0", "GIT_LITERAL_PATHSPECS": "1", "GIT_TERMINAL_PROMPT": "0"}
# Pinned like the witness export (qualify_edit_probe.export_edit), with context so it applies.
DIFF = ("diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
        "--full-index", "--unified=3", "--diff-algorithm=myers", "--indent-heuristic", "--no-relative",
        "--ignore-submodules=none", "--submodule=short", "-O/dev/null", "--src-prefix=a/", "--dst-prefix=b/")


class ScopeRefused(AssertionError):
    pass


def refuse(name):
    raise ScopeRefused("scope: " + name)


def git(work, *args, scratch=None, limit=None, timeout=30, input=None):
    # No config makes this git run a command (R2 review B1): ENV turns the system and global files
    # off and sets no HOME (so no XDG file either), and export_candidate compares the repository's
    # own .git as bytes before any git command runs on it. Should .git change after that check,
    # the -c below still keep fsmonitor and hooks off and the export reads attributes from the
    # base's tree (scratch_env), yet .git/config alone would still run a filter: its [filter] the
    # command, its core.attributesFile a work-tree file written earlier. Nothing of the model's is
    # left to write it then: no shell tool, and end_group has ended the agent's group first.
    command = [GIT, "--no-replace-objects", "-c", "core.autocrlf=false", "-c", "protocol.allow=never",
               "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", *args]
    env = {**ENV, **scratch} if scratch else ENV
    if limit is None:
        return subprocess.check_output(command, cwd=work, env=env, timeout=timeout, stderr=subprocess.DEVNULL,
                                       input=input)
    with subprocess.Popen(command, cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        data = child.stdout.read(limit + 1)
        if len(data) > limit:
            child.kill()
            child.wait()
            refuse("bytes")
        if child.wait(timeout=timeout) != 0:
            raise subprocess.CalledProcessError(child.returncode, command)
    return data


def read_task(raw):
    """The host's one task line: the brief the server admitted and the exercise base."""
    assert raw.endswith(b"\n") and len(raw) <= TASK_LINE_BYTES, "task line"
    task = json.loads(raw)
    assert type(task) is dict and set(task) == {"brief", "base"}, "task line"
    brief, base = task["brief"], task["base"]
    assert type(brief) is str and brief.strip() and len(brief.encode()) <= BRIEF_BYTES, "brief bound"
    assert type(base) is str and re.fullmatch(r"[0-9a-f]{40}", base), "exercise base"
    return task


def sha256_file(path):
    with open(path, "rb") as file:
        return hashlib.sha256(file.read()).hexdigest()


def entry(path):
    """A path's mode and content, never through a link (lstat): None if it is gone."""
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return None
    return [mode, sha256_file(path) if stat.S_ISREG(mode) else os.readlink(path) if stat.S_ISLNK(mode) else None]


def git_dir_state(work):
    """Every entry under .git with its mode and content (git freshens a pack's mtime on reads)."""
    root = os.path.join(work, ".git")
    entries = []
    for directory, dirs, names in os.walk(root):
        dirs.sort()
        for name in sorted(dirs + names):
            path = os.path.join(directory, name)
            entries.append([os.path.relpath(path, root), *entry(path)])
    return hashlib.sha256(json.dumps(entries).encode()).hexdigest()


# The .git files a named check compares, before the rest of .git.
GIT_PARTS = (("head", "HEAD"), ("index", "index"), ("config", "config"))


def clone_exercise(work, bundle, base):
    """A clean clone of the bundle in the empty work directory, detached at the base, no remote."""
    work = str(work)
    assert not os.listdir(work) and os.path.realpath(work) == work, "clean disposable location"
    git(work, "-c", "protocol.file.allow=always", "clone", "-q", "--no-checkout", "--template=", bundle, ".")
    git(work, "remote", "remove", "origin")
    # A link or a submodule in the base is refused before anything is checked out (R2 review S4).
    assert not re.search(rb"^(120000|160000) ", git(work, "ls-tree", "-r", "--full-tree", base), re.MULTILINE), \
        "exercise base: link or submodule"
    git(work, "checkout", "-q", "--detach", base)
    assert git(work, "rev-parse", "HEAD").decode().strip() == base, "exercise base"
    assert not git(work, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"), "clean clone"
    parts = {name: entry(os.path.join(work, ".git", part)) for name, part in GIT_PARTS}
    return {"base": base, **parts, "gitDir": git_dir_state(work), "volume": sorted(os.listdir(os.path.dirname(work)))}


def changed_paths(raw):
    """`diff --raw -z --no-renames` entries as (old mode, new mode, status, path)."""
    fields = raw.split(b"\0")
    assert fields[-1] == b"" and len(fields) % 2 == 1, "raw diff"
    entries = []
    for meta, path in zip(fields[0:-1:2], fields[1:-1:2]):
        old_mode, new_mode, _old, _new, status = meta.removeprefix(b":").split(b" ")
        entries.append((old_mode, new_mode, status, path))
    return entries


def scratch_env(directory, objects, base):
    """A private index and object directory in directory, reading the repository's objects, and
    the attributes of the base's tree alone (GIT_ATTR_SOURCE, tested on git 2.49.1 (guest) and
    2.54 (host))."""
    os.mkdir(os.path.join(directory, "objects"))
    return {"GIT_INDEX_FILE": os.path.join(directory, "index"),
            "GIT_OBJECT_DIRECTORY": os.path.join(directory, "objects"),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": objects, "GIT_ATTR_SOURCE": base}


def staged_changes(repo, scratch, base):
    return changed_paths(git(repo, "diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base, "--",
                             scratch=scratch))


def check_changes(changes):
    """Each change in scope, by name: also the host's re-check of a patch (verify_export)."""
    for old_mode, new_mode, status, path in changes:
        parts = path.lower().split(b"/")
        if b".git" in parts:
            refuse(".git")
        if b".github" in parts:
            refuse(".github")
        # The owner's checkout of the candidate would run the filter or submodule these name.
        for name in (".gitattributes", ".gitmodules"):
            if name.encode() in parts:
                refuse(name)
        if not re.fullmatch(rb"[\x20-\x7e]+", path):
            refuse("path")
        if {old_mode, new_mode} & {b"120000", b"160000"}:
            refuse("link")
        # A new file as the edit tools write it, a content change, or a removal: nothing else.
        if (status == b"A" and new_mode != b"100644") or (status == b"M" and old_mode != new_mode) \
                or status not in (b"A", b"M", b"D"):
            refuse("mode")
    if not changes:
        refuse("empty")
    if len(changes) > MAX_FILES:
        refuse("files")


def applied_changes(repo, objects, base, patch):
    """What git itself makes of a patch: applied on the base in a scratch index, as changes."""
    with tempfile.TemporaryDirectory(prefix="crewmunk-patch-") as directory:
        scratch = scratch_env(directory, objects, base)
        git(repo, "read-tree", base, scratch=scratch)
        git(repo, "apply", "--cached", "-", scratch=scratch, input=patch)
        return staged_changes(repo, scratch, base)


def end_group(pgid):
    """The agent's own process group, killed and then seen to hold no live process, before the
    export reads the work tree: nothing of the model's runs on (R2 delta review)."""
    with suppress(ProcessLookupError):
        os.killpg(pgid, signal.SIGKILL)
    deadline = monotonic() + 5
    while live_members(pgid):
        if monotonic() > deadline:
            refuse("process")
        sleep(0.05)


def live_members(pgid):
    """The group's processes by /proc, zombies aside: they run nothing, and PID 1 may never reap."""
    count = 0
    for entry in filter(str.isdigit, os.listdir(PROC)):
        try:
            with open(os.path.join(PROC, entry, "stat"), "rb") as stat_file:
                # After the last ")": the name in parentheses may hold any byte.
                state, _, group = stat_file.read().rsplit(b")", 1)[1].split()[:3]
        except (FileNotFoundError, ProcessLookupError):
            continue  # ended meanwhile
        count += int(group) == pgid and state not in (b"Z", b"X")
    return count


def export_candidate(work, basis):
    """After every scope check, the model's change as one patch on the base, with its digest."""
    work = str(work)
    # .git first, with no git command: a changed config can name a command git would run
    # (core.fsmonitor), so nothing runs git on the work tree before .git is as the clone left it.
    for name, part in GIT_PARTS:
        if entry(os.path.join(work, ".git", part)) != basis[name]:
            refuse(name)
    if git_dir_state(work) != basis["gitDir"]:
        refuse("git dir")
    # On the file system, not the harness's word: nothing new beside the work tree (/state).
    if sorted(os.listdir(os.path.dirname(work))) != basis["volume"]:
        refuse("outside")
    # git add skips a nested .git silently: the worktree itself may not hold one, in any case.
    for directory, dirs, names in os.walk(work):
        if directory == work:
            dirs.remove(".git")
        if any(name.casefold() == ".git" for name in dirs + names):
            refuse(".git")
    # Its own index and new objects live outside .git, which the export leaves as it found it.
    objects = os.path.join(work, ".git", "objects")
    with tempfile.TemporaryDirectory(prefix="crewmunk-candidate-") as directory:
        scratch = scratch_env(directory, objects, basis["base"])
        git(work, "read-tree", basis["base"], scratch=scratch)
        git(work, "add", "-A", "-f", "--", ".", scratch=scratch)
        changes = staged_changes(work, scratch, basis["base"])
        check_changes(changes)
        patch = git(work, *DIFF, basis["base"], "--", scratch=scratch, limit=MAX_PATCH_BYTES)
    assert patch, "empty patch"
    # Re-derived from the patch itself: what git applies on the base is the change checked above.
    if applied_changes(work, objects, basis["base"], patch) != changes:
        refuse("patch")
    return {"baseSha": basis["base"], "diffSha256": hashlib.sha256(patch).hexdigest(),
            "files": len(changes), "bytes": len(patch)}, patch
