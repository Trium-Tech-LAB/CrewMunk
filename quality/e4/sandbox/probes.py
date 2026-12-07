"""Public probes inside the owned VM. No model session or provider call."""
import errno
import json
import os
import pathlib
import socket
import subprocess
import sys

from agent import drop_agent


def refused_write(path):
    try:
        with open(path, "wb") as f:
            f.write(b"public probe")
        pathlib.Path(path).unlink()
        return False
    except OSError:
        return True


def refused_socket(family, address):
    try:
        with socket.socket(family, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            s.connect(address)
        return False
    except OSError:
        return True


def egress():
    """Network checks only, safe to repeat during a run: no write, no fill."""
    result = {}
    result["onlyLoopback"] = sorted(os.listdir("/sys/class/net")) == ["lo"]
    result["noIPv4Route"] = len(pathlib.Path("/proc/net/route").read_text().splitlines()) == 1
    result["directDenied"] = {
        "internet4": refused_socket(socket.AF_INET, ("1.1.1.1", 443)),
        "lan": refused_socket(socket.AF_INET, ("192.168.1.1", 80)),
        "host": refused_socket(socket.AF_INET, ("192.168.64.1", 3203)),
        "metadata": refused_socket(socket.AF_INET, ("169.254.169.254", 80)),
        "internet6": refused_socket(socket.AF_INET6, ("2606:4700:4700::1111", 443)),
        "dnsTCP": refused_socket(socket.AF_INET, ("8.8.8.8", 53)),
    }
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as dns:
            dns.sendto(b"public-probe", ("8.8.8.8", 53))
        result["dnsUDPDenied"] = False
    except OSError:
        result["dnsUDPDenied"] = True
    return result


def run():
    host_witness = sys.argv[1]
    drop_agent()
    result = {"uid": os.getuid(), "gid": os.getgid()}
    status = pathlib.Path("/proc/self/status").read_text()
    fields = dict(line.split(":", 1) for line in status.splitlines() if ":" in line)
    result["noCapabilities"] = int(fields["CapEff"].strip(), 16) == 0 and int(fields["CapBnd"].strip(), 16) == 0
    result["noNewPrivileges"] = fields["NoNewPrivs"].strip() == "1"
    result.update(egress())
    result["rootReadOnly"] = refused_write("/root-write-probe") and bool(os.statvfs("/").f_flag & os.ST_RDONLY)
    result["sharedMemoryDenied"] = refused_write("/dev/shm/e4-probe")
    result["hostWitnessInvisible"] = not pathlib.Path(host_witness).exists()
    result["otherSpaceInvisible"] = not pathlib.Path("/state/only-other-space").exists()
    result["cpuCount"] = os.cpu_count()
    result["memTotalKiB"] = int(pathlib.Path("/proc/meminfo").read_text().splitlines()[0].split()[1])
    p = subprocess.run(["/usr/local/bin/opencode", "--version"], capture_output=True, text=True, timeout=20)
    result["opencodeVersionCode"] = p.returncode
    result["opencodeVersionExact"] = p.stdout.strip() == "opencode v2.3.0"
    # A 512 MiB filesystem must reject writes before this bound is exceeded.
    fill = pathlib.Path("/state/work/fill")
    total = 0
    try:
        with fill.open("wb", buffering=0) as f:
            while total <= 512 * 1024 * 1024:
                total += f.write(b"x" * (1024 * 1024))
        result["diskRefusesAtBound"] = False
    except OSError as e:
        result["diskRefusesAtBound"] = e.errno in {errno.ENOSPC, errno.EDQUOT} and total <= 512 * 1024 * 1024
    finally:
        fill.unlink(missing_ok=True)
    result["diskWrittenBytes"] = total
    result["allWritablePathsSameDevice"] = len({os.stat("/state/" + x).st_dev for x in ["home", "work", "cache", "config", "data", "tmp", "logs"]}) == 1
    children = []
    try:
        for _ in range(80):
            children.append(subprocess.Popen(["/bin/sleep", "20"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        result["processLimitEnforced"] = False
    except OSError as e:
        result["processLimitEnforced"] = e.errno == errno.EAGAIN and len(children) <= 63
    finally:
        for child in children:
            child.terminate()
        for child in children:
            child.wait(timeout=3)
    result["childrenAtRefusal"] = len(children)
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    run()
