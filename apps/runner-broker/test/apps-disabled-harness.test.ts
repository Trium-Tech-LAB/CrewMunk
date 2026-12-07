// D38: during E9 no harness can reach an outside tool. The pinned profiles carry no MCP server,
// plugin, extension or outside tool, and every one that exists says so in a way a change breaks.
// Disposition: implementation/APPS_DISPOSITION_E9.md. The Pi family's spawn arguments and its
// settings drift are also proven by pi-rpc-session.test.ts (S7 cases).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENCODE_REAL_TASK_EDIT_POLICY, OPENCODE_WITNESS_EDIT_POLICY } from "@crewmunk/executors";
import { describe, expect, it } from "vitest";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

function files(root: string, keep: RegExp): string[] {
  return readdirSync(join(repo, root), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const path = join(root, entry.name);
      if (entry.isDirectory())
        return ["node_modules", "dist", "evidence", "fixtures", ".cache"].includes(entry.name)
          ? []
          : files(path, keep);
      return keep.test(entry.name) ? [path] : [];
    });
}
// Every source and config directory a harness profile, launcher or probe could live in.
const roots = [
  ...["apps", "packages"].flatMap((top) =>
    readdirSync(join(repo, top), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(top, entry.name, "src")),
  ),
  "quality",
  "operations",
].filter((root) => {
  try {
    return readdirSync(join(repo, root)).length > 0;
  } catch {
    return false;
  }
});
const notTest = (path: string) => !/(^|\/)test_|\.test\.|\/test\//.test(path);
const flags = [
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-mcp",
  "--no-context-files",
];

describe("OpenCode", () => {
  it("allows one edit of one witness file and denies every other action", () => {
    expect(OPENCODE_WITNESS_EDIT_POLICY.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "edit", resource: "witness.py", effect: "allow" },
    ]);
  });

  it("lets a real task read and edit its repository only, never .git or .github", () => {
    // R2: no shell, web or any other action is allowed; the guest's profile pins the same globs.
    expect(OPENCODE_REAL_TASK_EDIT_POLICY.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "**", effect: "allow" },
      { action: "edit", resource: "**", effect: "allow" },
      { action: "edit", resource: ".git/**", effect: "deny" },
      { action: "edit", resource: ".github/**", effect: "deny" },
    ]);
  });

  it("pins a relay profile that denies providers, plugins, MCP and tools", () => {
    const profile = json("quality/e4/sandbox/opencode-relay.recipe.json");
    // A new top-level key could add an MCP server, plugin, agent, command or tool.
    expect(Object.keys(profile).sort()).toEqual(
      ["model", "policies", "providers", "share", "update", "warming"].sort(),
    );
    const policies = profile.policies as { action: string; resource: string; effect: string }[];
    for (const action of ["provider.use", "plugin.use", "mcp.use", "tool.use"])
      expect(policies.find((rule) => rule.action === action)).toEqual({
        action,
        resource: "*",
        effect: "deny",
      });
    // Only the one relay provider is allowed; no other action has an allow rule.
    expect(policies.filter((rule) => rule.effect === "allow")).toEqual([
      { action: "provider.use", resource: "crewmunk-recipe", effect: "allow" },
    ]);
    const relay = (
      profile.providers as Record<
        string,
        {
          settings: { baseURL: string };
          models: Record<string, { capabilities: { tools: boolean } }>;
        }
      >
    )["crewmunk-recipe"];
    expect(relay?.settings.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(Object.values(relay?.models ?? {}).map((model) => model.capabilities.tools)).toEqual([
      false,
    ]);
  });

  it("starts the server with project config, Claude Code files and the models fetch off", () => {
    // OpenCode reads `opencode.json` of the attempt tree and `.claude` files unless told not to:
    // either could declare MCP servers, plugins or tools. The profile reaches it in the environment.
    const probe = read("quality/e4/sandbox/session_probe.py");
    expect(probe).toContain(
      '"OPENCODE_CONFIG_PROJECT_DISABLE": "0" if allow_project_config else "1"',
    );
    expect(probe).toContain('"OPENCODE_DISABLE_CLAUDE_CODE": "1"');
    expect(probe).toContain('environment["OPENCODE_CONFIG_CONTENT"] = profile');
    expect(probe).toContain('"OPENCODE_DISABLE_MODELS_FETCH": "1"');
    expect(probe).toContain('"OPENCODE_DISABLE_AUTOUPDATE": "1"');
    // The keys the probe sets on top of its inherited environment (`**os.environ`), so a variable
    // that points OpenCode at another config (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`) is a change.
    const environment = /environment = \{\n([\s\S]*?)\n\s*\}/.exec(probe)?.[1] ?? "";
    expect(environment.split("\n").map((line) => line.trim().replace(/:.*$/, ""))).toEqual([
      "**os.environ,",
      '"OPENCODE_PASSWORD"',
      '"OPENCODE_DISABLE_MODELS_FETCH"',
      '"OPENCODE_DISABLE_AUTOUPDATE"',
      '"OPENCODE_CONFIG_PROJECT_DISABLE"',
      '"OPENCODE_DISABLE_CLAUDE_CODE"',
      '"OPENCODE_FILEWATCHER_DISABLE"',
    ]);
    expect([...probe.matchAll(/environment(\[[^\]]*\]\s*=|\.\w+\()/g)].map((m) => m[1])).toEqual([
      '["OPENCODE_CONFIG_CONTENT"] =',
    ]);
  });

  it("is pointed at no other config file or directory by any source", () => {
    const named = roots
      .flatMap((root) => files(root, /\.(?:ts|tsx|js|mjs|cjs|py|sh|json|toml|ya?ml)$/))
      .filter(notTest)
      .filter((path) => /\bOPENCODE_CONFIG(?:_DIR)?\b/.test(read(path)));
    expect(named).toEqual([]);
  });

  it("dispatches only the three OpenCode commands from the broker entry point", () => {
    const main = read("apps/runner-broker/src/main.ts");
    expect([...main.matchAll(/args\[0\] === "([^"]+)"/g)].map((match) => match[1])).toEqual([
      "opencode-session",
      "opencode-observe",
      "opencode-dispatch-recipe",
    ]);
    expect(main).not.toMatch(/pi-rpc-session|PiFamily/);
  });
});

describe("Pi family", () => {
  const broker = read("apps/runner-broker/src/pi-rpc-session.ts");

  it("starts the Pi dialect with no extension, skill, template, MCP, context file or tool but read and edit", () => {
    const branches = /pinnedArgv[\s\S]*?\? \[([\s\S]*?)\]\s*:\s*\[([^\]]*)\];/.exec(broker);
    for (const flag of flags)
      expect([flag, branches?.[1]?.includes(`"${flag}"`)]).toEqual([flag, true]);
    expect(branches?.[1]).toMatch(/"--tools",\s*"read,edit"/);
    const guest = read("quality/pi-go/pi_guest.py");
    const argv = /def pinned_argv[\s\S]*?\n\n/.exec(guest)?.[0] ?? "";
    for (const flag of flags) expect([flag, argv.includes(`"${flag}"`)]).toEqual([flag, true]);
    expect(argv).toContain('"--tools", ",".join(tools)');
    expect(argv).toContain("def pinned_argv(node, runtime, state, attempt, tools=TOOLS):");
    expect(guest).toContain('TOOLS = ("read", "edit")');
    // R2's real task (Q-R3): a new test file needs write; still no shell or web tool.
    expect(guest).toContain('REAL_TASK_TOOLS = ("read", "edit", "write")');
    expect(guest.match(/prompt, tools = .*/g)).toEqual([
      "prompt, tools = instruction(work), TOOLS",
      "prompt, tools = task_instruction(brief, work), REAL_TASK_TOOLS",
    ]);
  });

  it("pins the Oh My Pi dialect, which has no isolation flags, as never dispatched", () => {
    // OMP starts with `--mode rpc --no-ui` only: no flag removes its extensions or MCP.
    const omp = /pinnedArgv[\s\S]*?\? \[[\s\S]*?\]\s*:\s*\[([^\]]*)\];/.exec(broker)?.[1] ?? "";
    expect(omp.replace(/\s+/g, " ").trim()).toBe('"--mode", "rpc", "--no-ui"');
    // Nothing but tests imports the adapter, and the entry point dispatches no Pi command.
    const importers = roots
      .flatMap((root) => files(root, /\.(?:ts|tsx|mjs|js|py)$/))
      .filter(notTest)
      .filter((path) => /pi-rpc-session|PiFamily|runPiFamily/.test(read(path)));
    expect(importers).toEqual(["apps/runner-broker/src/pi-rpc-session.ts"]);
  });

  it("pins settings that name only a provider and a model", () => {
    expect(json("quality/e4/harnesses/pi-go.settings.json")).toEqual({
      defaultProvider: "opencode-go",
      defaultModel: "deepseek-v4.1-flash",
    });
    // What the guest writes into the Pi home, and the broker's key-for-key twin of it.
    expect(read("quality/pi-go/pi_guest.py")).toContain(
      `SETTINGS = '{"cacheWarming":"off","enableInstallTelemetry":false}'`,
    );
    expect(broker).toContain(
      'JSON.stringify({ cacheWarming: "off", enableInstallTelemetry: false })',
    );
  });
});

describe("other harness examples", () => {
  it("carry a provider and a model only, no MCP and no tool", () => {
    const claude = json("quality/e4/harnesses/claude-go.settings.json");
    expect(Object.keys(claude)).toEqual(["env"]);
    expect(Object.keys(claude.env as object).every((key) => key.startsWith("ANTHROPIC_"))).toBe(
      true,
    );
    const codex = read("quality/e4/harnesses/codex-go.config.toml");
    expect(codex.match(/^\[[^\]]+\]/gm)).toEqual(["[model_providers.opencode-go]"]);
    for (const text of [JSON.stringify(claude), codex])
      expect(text).not.toMatch(/mcp|plugin|tool/i);
  });
});

describe("harness profile files", () => {
  // Every config file anywhere in the roots; the forbidden-key walk reads them all.
  const profileFiles = roots
    .flatMap((root) => files(root, /\.(?:json|toml|ya?ml)$/))
    .filter((path) => !/(^|\/)(package|tsconfig[\w.]*)\.json$/.test(path));
  // Where a harness is configured, launched or brokered.
  const harnessFolders =
    /^(quality\/e4|quality\/pi-go|apps\/runner-broker\/src|packages\/executors\/src)\//;

  it("in the harness folders are exactly the reviewed list: a new one needs this list changed on purpose", () => {
    expect(profileFiles.length).toBeGreaterThan(5);
    expect(profileFiles.filter((path) => harnessFolders.test(path))).toEqual([
      "quality/e4/harnesses/claude-go.settings.json",
      "quality/e4/harnesses/codex-go.config.toml",
      "quality/e4/harnesses/pi-go.settings.json",
      // R2: the re-qualification task's text (Q-R6), not a harness profile; the walk below reads it.
      "quality/e4/requalification-task.json",
      "quality/e4/sandbox/opencode-relay.recipe.json",
    ]);
  });

  it("carry no MCP, plugin, extension, agent, command or tool key", () => {
    // `tools: false` is the one allowed spelling (the relay model declares no tool support).
    const key =
      /^(mcp\w*|plugins?|extensions?|agents?|commands?|lsp|formatter|tools?|skills?|connectors?)$/i;
    const bad: string[] = [];
    const walk = (value: unknown, path: string, file: string) => {
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`, file));
      else if (value && typeof value === "object")
        for (const [name, child] of Object.entries(value)) {
          if (key.test(name) && child !== false) bad.push(`${file}: ${path}.${name}`);
          walk(child, `${path}.${name}`, file);
        }
    };
    for (const file of profileFiles.filter((path) => path.endsWith(".json")))
      walk(json(file), "", file);
    for (const file of profileFiles.filter((path) => !path.endsWith(".json")))
      if (/^\s*\[?\s*"?(mcp\w*|plugins?|extensions?|tools?|skills?)"?\s*[\]:=.]/im.test(read(file)))
        bad.push(file);
    expect(bad).toEqual([]);
  });
});

describe("harness sources", () => {
  it("configure no MCP server in any source, script or config a harness could be started from", () => {
    // A disabling flag or a deny rule is allowed; a server declaration or an enabling key is not.
    const checked = roots
      .flatMap((root) => files(root, /\.(?:ts|tsx|js|mjs|cjs|py|sh|json|toml|ya?ml)$/))
      .filter(notTest);
    expect(checked.length).toBeGreaterThan(300);
    // Case-sensitive: config keys are lowercase, and UI copy may say "not MCP:".
    const enabling = /mcpServers|mcp_servers|modelcontextprotocol|"mcp"\s*:|\bmcp\s*:/;
    expect(checked.filter((path) => enabling.test(read(path)))).toEqual([]);
  });
});

describe("desktop client", () => {
  it("grants the setup window four own commands and no shell, file, HTTP or plugin permission", () => {
    const capabilities = "apps/desktop/src-tauri/capabilities";
    expect(files(capabilities, /\.json$/)).toEqual([`${capabilities}/setup.json`]);
    expect(json(`${capabilities}/setup.json`).permissions).toEqual([
      "allow-saved-origin",
      "allow-connect",
      "allow-start-solo",
      "allow-update-client",
    ]);
    // The only Tauri plugin is the signed updater, however it is declared (`name = ...` or
    // `[dependencies.name]`): a shell, fs or http plugin would be a tool path.
    const manifest = read("apps/desktop/src-tauri/Cargo.toml");
    expect([...new Set(manifest.match(/tauri-plugin-[a-z-]+/g))]).toEqual(["tauri-plugin-updater"]);
  });

  it("pins the window capability list, the plugin list and the network allowance", () => {
    const conf = json("apps/desktop/src-tauri/tauri.conf.json") as {
      app: { windows: unknown[]; security: { capabilities: string[]; csp: string } };
      plugins: Record<string, unknown>;
    };
    expect(conf.app.security.capabilities).toEqual(["setup"]);
    expect(conf.app.windows).toEqual([]);
    expect(Object.keys(conf.plugins)).toEqual(["updater"]);
    expect(conf.app.security.csp).toContain("connect-src ipc: http://ipc.localhost;");
    expect(conf.app.security.csp).toContain("default-src 'self'");
  });
});

describe("Git build guest", () => {
  it("runs with no network and no DNS", () => {
    expect(read("apps/api/src/workflow/git-build-executor.ts")).toMatch(
      /"--network",\s*"none",\s*"--no-dns"/,
    );
  });
});
