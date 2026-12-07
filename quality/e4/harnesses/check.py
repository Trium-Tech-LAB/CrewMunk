"""Offline example validation only; never imports or launches any harness."""
import json
from pathlib import Path
import sys
import tomllib

MODEL = "deepseek-v4.1-flash"


def read_example(root, name):
    with (root / name).open("rb") as source:
        raw = source.read(65537)
    if len(raw) > 65536:
        raise ValueError("EXAMPLE_LIMIT")
    return raw.decode("utf-8")


def validate_examples(root):
    root = Path(root)
    claude = json.loads(read_example(root, "claude-go.settings.json"))
    expected_env = {"ANTHROPIC_BASE_URL": "https://opencode.ai/inference/go/anthropic"}
    for alias in ["OPUS", "SONNET", "HAIKU"]:
        expected_env[f"ANTHROPIC_DEFAULT_{alias}_MODEL"] = MODEL
    if claude != {"env": expected_env}:
        raise ValueError("CLAUDE_EXAMPLE_REFUSED")
    codex = tomllib.loads(read_example(root, "codex-go.config.toml"))
    expected_provider = {"name": "OpenCode Go", "base_url": "https://opencode.ai/inference/go/openai/v1",
        "env_key": "OPENCODE_API_KEY", "wire_api": "responses"}
    if codex != {"model": MODEL, "model_provider": "opencode-go", "model_providers": {"opencode-go": expected_provider}}:
        raise ValueError("CODEX_EXAMPLE_REFUSED")
    pi = json.loads(read_example(root, "pi-go.settings.json"))
    if pi != {"defaultProvider": "opencode-go", "defaultModel": MODEL}:
        raise ValueError("PI_EXAMPLE_REFUSED")
    return {"status": "OFFLINE_EXAMPLES_VALID", "admissionGranted": False}


if __name__ == "__main__":
    try:
        if len(sys.argv) != 1:
            raise ValueError("OFFLINE_ONLY")
        print(json.dumps(validate_examples(Path(__file__).parent)))
    except Exception:
        print('{"status":"EXAMPLES_REFUSED","admissionGranted":false}')
        sys.exit(2)
