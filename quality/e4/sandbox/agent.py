import ctypes
import os
import resource


def drop_agent():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise RuntimeError("no_new_privs failed")
    for cap in range(41):
        if libc.prctl(24, cap, 0, 0, 0) != 0 and ctypes.get_errno() != 22:
            raise RuntimeError("capability drop failed")
    os.setgroups([])
    os.setgid(1000)
    os.setuid(1000)
    resource.setrlimit(resource.RLIMIT_NPROC, (64, 64))
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.environ.clear()
    os.environ.update({"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/state/home",
        "XDG_CONFIG_HOME": "/state/config", "XDG_CACHE_HOME": "/state/cache",
        "XDG_DATA_HOME": "/state/data", "TMPDIR": "/state/tmp",
        "PYTHONDONTWRITEBYTECODE": "1"})
