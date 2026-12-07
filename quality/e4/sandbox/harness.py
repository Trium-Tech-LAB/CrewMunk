"""Owned, public-only boundaries for the non-inferencing sandbox probe."""

import hashlib
import re


def project_native(payload, kind):
    if not isinstance(payload, list) or kind not in {"containers", "volumes", "networks"}:
        raise ValueError("unsupported native shape")
    result = []
    for item in payload:
        if not isinstance(item, dict):
            raise ValueError("unsupported native shape")
        identity = item.get("id", item.get("name", item.get("configuration", {}).get("id")))
        state = item.get("state") if kind == "networks" else item.get("status", item.get("state"))
        if not isinstance(identity, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", identity):
            raise ValueError("unsupported native shape")
        if state is not None and (not isinstance(state, str) or state not in {"running", "stopped", "created", "unknown"}):
            raise ValueError("unsupported native shape")
        result.append({"id": identity, "status": state})
    return sorted(result, key=lambda x: x["id"])


def stop_owned(name, registered, command):
    if name not in registered:
        raise ValueError("unowned resource")
    return command(name)


def verify_pin(data, expected):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("pin mismatch")
    return True
