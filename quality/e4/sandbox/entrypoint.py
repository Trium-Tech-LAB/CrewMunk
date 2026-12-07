"""Trusted root initialization. No untrusted input is executed as root."""
import os
import pathlib
import signal


def initialize():
    for name in ["home", "work", "cache", "config", "data", "tmp", "logs"]:
        p = pathlib.Path("/state") / name
        p.mkdir(mode=0o700, exist_ok=True)
        os.chown(p, 1000, 1000)
    for name in ["/dev/shm", "/dev/mqueue"]:
        if pathlib.Path(name).exists():
            os.chmod(name, 0o555)
    # Only this trusted supervisor remains root; the probe/bridge use drop_agent.
    print('{"event":"sandbox-initialized"}', flush=True)
    signal.pause()


if __name__ == "__main__":
    initialize()
