"""Capture tool, not a recipe: qualify_pi_go.py --relay, whose guest also returns Pi's raw RPC.

Run only by capture-pi-local.mjs (piGuestDrive appends `--relay --runtime <staging>`). The guest is
pi_guest.py unchanged except its last two lines: Rpc keeps every line Pi writes on stdout and every
command the guest sends, and the guest prints them beside its result. Here they are written to
.cache/pi-rpc-<attemptId>.jsonl (frames) and .commands.json, and the result line goes on as the
recipe's own. Neither pi_guest.py nor qualify_pi_go.py changes, so the Pi profile digest does not.
"""
import json
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
QUALITY = HERE.parent
sys.path[:0] = [str(QUALITY / "pi-go"), str(QUALITY / "e4/sandbox")]
import qualify_pi_go as recipe  # noqa: E402

OUT = HERE / ".cache"
MAIN = 'if __name__ == "__main__":\n    print(json.dumps(run(CONFIG)), flush=True)  # noqa: F821 - prepended by the host\n'
TEE = '''
CORPUS_FRAMES, CORPUS_COMMANDS = [], []


class CorpusTee:
    def __init__(self, raw):
        self.raw = raw

    def readline(self, size=-1):
        line = self.raw.readline(size)
        if line:
            CORPUS_FRAMES.append(line.decode("utf-8", "replace"))
        return line

    def close(self):
        self.raw.close()


corpus_init, corpus_send = Rpc.__init__, Rpc.send


def corpus_rpc(self, proc):
    proc.stdout = CorpusTee(proc.stdout)
    corpus_init(self, proc)


def corpus_command(self, command):
    ident = corpus_send(self, command)
    CORPUS_COMMANDS.append({"id": ident, **command})
    return ident


Rpc.__init__, Rpc.send = corpus_rpc, corpus_command
corpus_result = run(CONFIG)  # noqa: F821 - prepended by the host
print(json.dumps({"corpus": {"frames": CORPUS_FRAMES, "commands": CORPUS_COMMANDS}, "result": corpus_result}),
      flush=True)
'''


def guest_script(config):
    source = recipe.GUEST.read_text()
    assert source.endswith(MAIN), "pi_guest.py main block changed"
    return (f"import json\nCONFIG = json.loads({json.dumps(config)!r})\n" + source[: -len(MAIN)] + TEE).encode()


def exercise(identity, mode, relay, image_receipt_sha256):
    # qualify_pi_go.exercise without its 16 KiB stdout bound: the frames ride beside the result.
    egress = {"beforeCalls": recipe.egress_check(identity)}
    config = recipe.guest_config(mode, relay["attemptId"], image_receipt_sha256)
    screen = recipe.ToolScreen()
    with recipe.pilot_relay(identity, relay, placeholder=True, screen=screen) as finish:
        run = subprocess.run([recipe.CLI, "exec", "-i", identity, "python3", "-I", "-"],
                             input=guest_script(config), capture_output=True,
                             timeout=config["deadlineSeconds"] + 60)
        assert run.returncode == 0 and len(run.stdout) <= 4 << 20, "guest command refused"
        captured = json.loads(run.stdout)
        bridge = finish()
    egress["afterCalls"] = recipe.egress_check(identity)
    OUT.mkdir(exist_ok=True)
    stem = f"pi-rpc-{relay['attemptId']}"
    (OUT / f"{stem}.jsonl").write_text("".join(captured["corpus"]["frames"]))
    (OUT / f"{stem}.commands.json").write_text(json.dumps(captured["corpus"]["commands"], indent=1) + "\n")
    return captured["result"], bridge, egress, screen.first


if __name__ == "__main__":
    recipe.exercise = exercise
    sys.exit(recipe.main(sys.argv[1:], sys.stdin.buffer))
