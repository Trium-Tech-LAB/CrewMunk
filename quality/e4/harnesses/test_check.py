import json
from pathlib import Path
import shutil
import tempfile
import unittest

from check import validate_examples


class Examples(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="crewmunk-harness-examples-")
        self.root = Path(self.temporary.name)
        for name in ["claude-go.settings.json", "codex-go.config.toml", "pi-go.settings.json"]:
            shutil.copyfile(Path(__file__).parent / name, self.root / name)

    def tearDown(self):
        self.temporary.cleanup()

    def edit_claude(self, key, value):
        path = self.root / "claude-go.settings.json"
        config = json.loads(path.read_text())
        config["env"][key] = value
        path.write_text(json.dumps(config))

    def test_examples_are_offline_and_never_grant_admission(self):
        self.assertEqual(validate_examples(self.root)["status"], "OFFLINE_EXAMPLES_VALID")
        self.assertFalse(validate_examples(self.root)["admissionGranted"])

    def test_direct_anthropic_route_is_rejected(self):
        self.edit_claude("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
        with self.assertRaises(ValueError):
            validate_examples(self.root)

    def test_auxiliary_alias_cannot_silently_switch_model(self):
        self.edit_claude("ANTHROPIC_DEFAULT_HAIKU_MODEL", "another-model")
        with self.assertRaises(ValueError):
            validate_examples(self.root)

    def test_token_must_not_be_written_into_template(self):
        self.edit_claude("ANTHROPIC_AUTH_TOKEN", "PUBLIC_NOT_A_CREDENTIAL")
        with self.assertRaises(ValueError):
            validate_examples(self.root)

    def test_codex_pay_per_use_route_is_rejected(self):
        path = self.root / "codex-go.config.toml"
        path.write_text(path.read_text().replace("/inference/go/", "/inference/"))
        with self.assertRaises(ValueError):
            validate_examples(self.root)

    def test_codex_chatgpt_provider_switch_is_rejected(self):
        path = self.root / "codex-go.config.toml"
        path.write_text(path.read_text().replace('model_provider = "opencode-go"', 'model_provider = "openai"'))
        with self.assertRaises(ValueError):
            validate_examples(self.root)

    def test_pi_paid_provider_is_rejected(self):
        path = self.root / "pi-go.settings.json"
        config = json.loads(path.read_text())
        config["defaultProvider"] = "opencode"
        path.write_text(json.dumps(config))
        with self.assertRaises(ValueError):
            validate_examples(self.root)


if __name__ == "__main__":
    unittest.main()
