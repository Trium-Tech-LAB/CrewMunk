// The Apps boundary. D38 kept every App path out during E9 and this file proved the denial; P3
// (ADR-017, D35, D39, M3) now admits the Apps one reviewed surface at a time. Every route, path,
// table and host that names an App, connector, gateway, vault, Code Mode or MCP surface must be on
// a list below that names its decision; anything else is still refused, and MCP stays refused in
// every direction (D35). The disposition is implementation/APPS_DISPOSITION_E9.md (private
// dossier) and implementation/APPS_GATEWAY_PLAN.md; each new surface comes with R05-R08 evidence.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";

const routes = vi.hoisted(() => ({ seen: [] as { method: string; url: string }[] }));
// Records every route Fastify registers, whatever module registers it.
vi.mock("fastify", async (importOriginal) => {
  const real = await importOriginal<typeof import("fastify")>();
  const wrapped = ((options?: object) => {
    const app = real.default(options);
    app.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) routes.seen.push({ method, url: route.url });
    });
    return app;
  }) as unknown as typeof real.default;
  return { ...real, default: wrapped };
});

const { buildApp } = await import("../src/app.js");
const { prepareEffectIntent } = await import("../src/workflow/effect-ledger.js");
const { stagingWorkflowPaths } = await import("../src/workflow/staging-storage.js");
const { deterministicExecutor } = await import("../src/workflow/worker.js");

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
// P3 lot A: a project's connected Apps (apps/api/src/workflow/project-apps.ts). The registered
// routes, then every path literal that names them, in the API and in the web client.
const ADMITTED_ROUTES: Record<string, string> = {
  "/api/e3/projects/:projectId/apps": "P3 lot A, list the project's Apps",
  "/api/e3/projects/:projectId/apps/:app": "P3 lot A, connect or remove an App",
  "/api/e3/projects/:projectId/apps/:app/check": "P3 lot A, check an App's key",
  "/api/chat/projects/:projectId/schedules": "P3 lot F1, the person's own reminders",
  "/api/chat/projects/:projectId/schedules/:scheduleId": "P3 lot F1, pause, change or end one",
  "/api/chat/projects/:projectId/schedules/:scheduleId/run": "P3 lot F1, send one now",
  "/api/e3/projects/:projectId/vault":
    "P3 lot G, the project's secrets and who holds them, read only",
};
const ADMITTED_PATHS: Record<string, string> = {
  "/api/e3/projects/:projectId/apps": "P3 lot A, the routes' prefix (project-apps.ts)",
  "/api/chat/projects/:projectId/schedules": "P3 lot F1, the routes' prefix (chat-schedules.ts)",
  "/api/e3/projects/:projectId/vault": "P3 lot G, the Vault's one read (workflow/vault.ts)",
};
const ADMITTED_WEB_PATHS: Record<string, string> = {
  "/api/e3/projects/${encodeURIComponent(projectId)}/apps":
    "P3 lot A, the Apps area (project-apps.tsx)",
  "/api/chat/projects/${encodeURIComponent(projectId)}/schedules":
    "P3 lot F1, the Scheduled area (project-schedules.tsx)",
  "/api/e3/projects/${encodeURIComponent(projectId)}/vault":
    "P3 lot G, the Vault section of Settings (settings-vault.tsx)",
};
const ADMITTED_TABLES: Record<string, string> = {
  project_apps: "P3 lot A, one connected App per project (migration 0076)",
  project_app_calls: "P3 lot B, the calls the App gateway admitted (migration 0077)",
  project_app_writes: "P3 lot D, the App writes Iris proposed, one card each (migration 0078)",
  chat_schedules: "P3 lot F1, a person's own reminders (migration 0079)",
  chat_schedule_runs: "P3 lot F1, one row per reminder occurrence (migration 0079)",
};
// A name that points at an App, connector, gateway, secret store, Code Mode or MCP surface.
const OUTSIDE_NAME =
  /^(apps?|connectors?|connections?|integrations?|gateways?|mcp|vault|secrets?|tokens?|credentials?|oauth|code-?mode|tools?|plugins?|skills?|catalogu?es?|channels?|schedules?|webhooks?|linear|extensions?)$/i;
// Columns get a narrower list: `access_token`, `secret`, `channel` and token counts are ordinary.
const OUTSIDE_COLUMN =
  /^(mcp\w*|connectors?|integrations?|gateways?|vault|code-?mode|plugins?|webhooks?|linear)$/i;
// Splits on `_` and `-`, and tries each pair of neighbours too (`code_mode_runs` -> `code-mode`).
const outsideName = (name: string, list = OUTSIDE_NAME) => {
  const parts = name.toLowerCase().split(/[_-]/);
  return parts.some(
    (part, i) => list.test(part) || (i > 0 && list.test(`${parts[i - 1]}-${part}`)),
  );
};
const outsideSegments = (path: string) =>
  path
    .replace(/\$\{[^}]*\}/g, ":x")
    .split(/[/?#]/)
    .filter((part) => part && !part.startsWith(":") && outsideName(part));
// Every string or template literal that starts like a path: `/api/x` or `${base}/x`.
const PATH_LITERAL = /(["'`])((?:\/|\$\{)(?:(?!\1)[^\\\n])*)\1/g;
function pathLiterals(root: string) {
  const found: { file: string; path: string }[] = [];
  for (const file of sources(root, /\.tsx?$/))
    for (const match of read(file).matchAll(PATH_LITERAL))
      found.push({ file, path: match[2] ?? "" });
  return found;
}

function sources(root: string, extensions: RegExp): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(repo, root), { withFileTypes: true }).sort((x, y) =>
    x.name.localeCompare(y.name),
  )) {
    // Repository paths with "/" on every platform (join gives "\\" on Windows).
    const path = `${root}/${entry.name}`;
    if (entry.isDirectory()) found.push(...sources(path, extensions));
    else if (extensions.test(entry.name)) found.push(path);
  }
  return found;
}
const read = (path: string) => readFileSync(join(repo, path), "utf8");
// Every `apps/*/src` and `packages/*/src` that exists, so a new package is scanned too.
const workspaceRoots = ["apps", "packages"].flatMap((top) =>
  readdirSync(join(repo, top), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${top}/${entry.name}/src`)
    .filter((root) => existsSync(join(repo, root))),
);

const config = {
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
  authSecret: "secret-de-test-exclusivement-local".repeat(2),
  apiOrigin: "http://127.0.0.1:3001",
  webOrigin: "https://127.0.0.1:4173",
  webTransport: "tls-loopback" as const,
};
// The richest local profile: E2 workshop, E3 workflow, local effect fixture and Git reader.
function localProfile() {
  return buildApp(
    config,
    { artifactRoot: "/var/empty/e2", simulationOnly: true as const },
    {
      artifactRoot: "/var/empty/e3/artifacts",
      stateRoot: "/var/empty/e3",
      simulationOnly: true,
      executor: deterministicExecutor,
      gitReader: {} as never,
      localEffects: {
        targetId: "fixture",
        bindingSha256: "0".repeat(64),
        start: async () => ({}),
      } as never,
    },
  );
}
function stagedProfile() {
  return buildApp(
    { ...config, webOrigin: "https://crewmunk.test", webTransport: "tls-proxy" as const },
    undefined,
    {
      ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-apps-disabled")),
      simulationOnly: true,
      staging: true,
    },
  );
}

const opened: FastifyInstance[] = [];
afterAll(async () => {
  await Promise.all(opened.map((app) => app.close()));
});
function profile(build: () => FastifyInstance) {
  const before = routes.seen.length;
  const app = build();
  opened.push(app);
  return { app, urls: routes.seen.slice(before).map((route) => route.url) };
}
const local = profile(localProfile);
const staged = profile(stagedProfile);
const bare = profile(() => buildApp());

describe("API route table", () => {
  it("is not vacuous: the profiles register the workflow, chat and access routes", () => {
    expect(local.urls).toContain("/api/e3/projects/:projectId/requests");
    expect(local.urls).toContain("/api/chat/projects/:projectId/conversations");
    expect(local.urls).toContain("/api/e1/projects/:projectId/members");
    expect(staged.urls).toContain("/api/e3/projects/:projectId/requests");
    expect(bare.urls).toEqual(expect.arrayContaining(["/healthz", "/readyz"]));
  });

  it("registers no route named after an App, connector, gateway, vault, Code Mode or MCP but the admitted ones", () => {
    for (const { urls } of [local, staged, bare])
      expect(
        urls.filter((url) => outsideSegments(url).length && !(url in ADMITTED_ROUTES)),
      ).toEqual([]);
    // The admitted routes are served where a project works (local and staged), not by a server
    // with no workflow.
    for (const { urls } of [local, staged])
      expect(urls.filter((url) => url in ADMITTED_ROUTES).sort()).toEqual(
        expect.arrayContaining(Object.keys(ADMITTED_ROUTES)),
      );
    expect(bare.urls.filter((url) => url in ADMITTED_ROUTES)).toEqual([]);
  });

  it("names no outside surface in any path literal of the API, worker, broker or package sources", () => {
    // Every `/x` or `${prefix}/x` literal, so a path held in a variable, a plugin prefix, a route
    // of a profile that needs a database to start (gallery, solo, pilot) or a plugin a new
    // package registers is covered too. The web client has its own test below.
    const literals = workspaceRoots
      .filter((root) => root !== "apps/web/src")
      .flatMap((root) => pathLiterals(root));
    expect(literals.filter(({ file }) => file.startsWith("apps/api/src/")).length).toBeGreaterThan(
      150,
    );
    expect(
      literals.filter(({ path }) => outsideSegments(path).length && !(path in ADMITTED_PATHS)),
    ).toEqual([]);
  });

  it("registers no route that a parameter or a wildcard would make answer any surface name", () => {
    for (const { urls } of [local, staged, bare]) {
      expect(urls.filter((url) => url.includes("*"))).toEqual([]);
      // `/api/e3/projects/:projectId/:surface` would also answer `/apps`.
      expect(urls.filter((url) => /\/:projectId\/:/.test(url))).toEqual([]);
      // A parameter straight after the namespace (`/api/e3/:surface`) would too.
      expect(urls.filter((url) => /^\/api\/[a-z0-9]+\/:/.test(url))).toEqual([]);
      expect(urls.filter((url) => /^\/api\/:/.test(url))).toEqual([]);
    }
  });

  // inject() would start the services (onReady needs PostgreSQL), so the table is queried instead.
  const project = ":projectId";
  const outside = [
    "/api/apps",
    "/api/connectors",
    "/api/gateway",
    "/api/vault",
    "/api/mcp",
    "/mcp",
    "/api/e1/apps",
    `/api/e1/projects/${project}/apps`,
    `/api/e1/projects/${project}/connectors`,
    `/api/e3/projects/${project}/apps/:app/calls`,
    `/api/e3/projects/${project}/connectors`,
    `/api/e3/projects/${project}/gateway`,
    `/api/e3/projects/${project}/vault/:secret`,
    `/api/e3/projects/${project}/secrets`,
    `/api/e3/projects/${project}/code-mode`,
    `/api/e3/projects/${project}/schedules`,
    `/api/e3/projects/${project}/integrations`,
    `/api/chat/projects/${project}/tools`,
  ];
  it.each([
    ["local profile", local],
    ["staged profile", staged],
    ["bare profile", bare],
  ])("answers no App URL in the %s", (_name, { app }) => {
    const served = outside.flatMap((url) =>
      (["GET", "POST", "PUT", "PATCH", "DELETE"] as const)
        .filter((method) => app.hasRoute({ method, url }))
        .map((method) => `${method} ${url}`),
    );
    expect(served).toEqual([]);
  });
});

const KINDS = "'append_fixture_marker','go_pilot_call'";
// The kind list of the first `"kind" in (...)` after `anchor`.
const constraintKinds = (text: string, anchor: RegExp) => {
  const from = text.search(anchor);
  return from < 0 ? undefined : /kind\W+in \(([^)]*)\)/.exec(text.slice(from))?.[1];
};
const migrations = () =>
  sources("packages/db/migrations", /\.sql$/).map((file) => ({ file, text: read(file) }));

describe("effect allow-list", () => {
  // A stand-in client that fails the test if the refusal ever reaches the database.
  const client = new Proxy({}, { get: () => () => Promise.reject(new Error("database reached")) });
  const intent = (kind: string) => ({
    key: "effect-1",
    kind,
    targetHash: "a".repeat(64),
    scopeHash: "b".repeat(64),
    inputHash: "c".repeat(64),
    maxCents: 1,
  });

  it.each([
    "linear_issue_create",
    "github_read",
    "mcp_call",
    "connector_call",
    "code_mode_run",
    "",
  ])("refuses the outside effect kind %j before any database access", async (kind) => {
    await expect(
      prepareEffectIntent(client as never, "run", "1", intent(kind)),
    ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
  });

  it("keeps the database constraint and the dispatcher on the same two kinds", () => {
    const schema = read("packages/db/src/workflow-schema.ts");
    expect(constraintKinds(schema, /"workflow_effect_intent_scope",\s*sql`/)).toEqual(KINDS);
    // The last migration that sets the constraint is the authority the database enforces.
    const last = migrations()
      .filter(({ text }) => text.includes("workflow_effect_intent_scope"))
      .at(-1);
    expect(last?.file).toMatch(/0047_e4_go_pilot\.sql$/);
    expect(constraintKinds(last?.text ?? "", /"workflow_effect_intent_scope" CHECK \(/)).toEqual(
      KINDS,
    );
    // The only code that sends a local effect names its one fixture kind.
    expect(read("apps/api/src/workflow/effect-dispatch.ts")).toContain(
      'const kind = "append_fixture_marker";',
    );
    expect(read("apps/api/src/workflow/effect-ledger.ts")).toContain(
      '!["append_fixture_marker", "go_pilot_call"].includes(kind)',
    );
  });
});

describe("web client", () => {
  it("names no outside surface in any path literal, including ones built from a base", () => {
    const literals = pathLiterals("apps/web/src");
    expect(literals.length).toBeGreaterThan(100);
    // The calls that build their address from the client's base path (`${base}/...`).
    expect(literals.filter(({ path }) => path.startsWith("${")).length).toBeGreaterThan(20);
    expect(
      literals.filter(({ path }) => outsideSegments(path).length && !(path in ADMITTED_WEB_PATHS)),
    ).toEqual([]);
  });
});

// Every `scheme://host` written in a workspace source, with why it is there. A new host is a
// deliberate change to this one list, naming its decision. Only a harness or model host that a
// decision admits may be added; an App host may not (D38). M2 lot 2 adds none: Iris's Chat calls
// go to OpenCode Go through the trusted host (quality/e4/iris-chat-host.mjs, D15), not the API.
const HOSTS: Record<string, string> = {
  "http://127.0.0.1": "loopback API, solo, pilot and fixture servers",
  "http://${HOST}": "solo server origin, HOST is 127.0.0.1 (main-solo.ts)",
  "http://${host}": "local gallery preview, host is localhost:<port> (preview.ts)",
  "https://api.github.com": "core forge path, contract §5 (FORGE01-07)",
  "https://github.com": "core forge path, contract §5 (FORGE01-07)",
  "https://gitlab.com": "core forge path, contract §5 (FORGE01-07)",
  "https://${forge}.com": "core forge path, forge is github or gitlab (github-publication.ts)",
  "postgresql://127.0.0.1": "solo embedded PostgreSQL (main-solo.ts)",
  "postgresql://${url.hostname}": "solo role on the configured database (packages/db)",
  "otpauth://totp": "second-factor enrolment URI, not a network host (contracts e1.ts)",
  // D70 batch B1: a named model provider's fixed address (contracts model-accounts.ts). A key
  // typed for one of them is only ever sent there, and only to list its models until a GO.
  "https://api.openai.com": "model provider, D70 batch B1",
  "https://openrouter.ai": "model provider, D70 batch B1",
  "https://api.mistral.ai": "model provider, D70 batch B1",
  "https://api.deepseek.com": "model provider, D70 batch B1",
  "https://api.groq.com": "model provider, D70 batch B1",
  "https://api.x.ai": "model provider, D70 batch B1",
  "https://api.together.ai": "model provider, D70 batch B1",
  "https://api.fireworks.ai": "model provider, D70 batch B1",
  "https://api.cerebras.ai": "model provider, D70 batch B1",
  "https://api.moonshot.ai": "model provider, D70 batch B1",
  "https://api.anthropic.com": "model provider, D70 batch B2",
  "https://generativelanguage.googleapis.com": "model provider, D70 batch B2",
  "https://ai-gateway.vercel.sh": "model provider, D70 batch B2",
  "https://${name}.openai.azure.com":
    "model provider, D70 batch B3 (the organisation's Azure resource)",
  // P3 lot A: a connected App's one fixed address, and the page where a person creates its key
  // (contracts project-apps.ts). GitHub's are the forge path's hosts above.
  "https://api.linear.app": "App Linear, P3 lot A (ADR-017, D39 item 5)",
  "https://linear.app": "App Linear's key page, a link for the person, P3 lot A",
  // Settings › Models tells a person how an address starts; these texts name no host (D70).
  "https://": "hint text in Settings › Models, no host (D70, web i18n settings.ts)",
  "http://": "hint text in Settings › Models, no host (D70, web i18n settings.ts)",
  "https://…":
    "address field placeholder in Settings › Models, no host (D70, web i18n settings.ts)",
};
// `scheme://authority`; a `${...}` right after a letter is the path (`api.github.com${path}`).
const HOST_LITERAL = /\b([a-z][a-z0-9+.-]*):\/\/((?:[^/"'`\s$\\?#]|\$(?!\{)|(?<!\w)\$\{[^}]*\})*)/g;
const hostOf = (authority: string) =>
  authority.slice(authority.lastIndexOf("@") + 1).replace(/:(?:\d+|\$\{[^}]*\})$/, "");

describe("outside hosts", () => {
  it("are exactly the reviewed list in every apps/*/src and packages/*/src source", () => {
    const found = new Map<string, string>();
    // Config files too: a `baseURL` in a JSON model profile is a host as much as a `fetch`.
    for (const root of workspaceRoots)
      for (const file of sources(root, /\.(?:tsx?|[cm]?js|py|json|toml|ya?ml)$/))
        for (const line of read(file).split("\n"))
          if (!/^\s*(?:\/\/|\/\*|\*|#)/.test(line))
            for (const match of line.matchAll(HOST_LITERAL))
              found.set(`${match[1]}://${hostOf(match[2] ?? "")}`, file);
    expect(workspaceRoots.length).toBeGreaterThan(8);
    // A new host, with the file that names it; then a listed host no source names any more.
    expect([...found].filter(([host]) => !(host in HOSTS))).toEqual([]);
    expect(Object.keys(HOSTS).filter((host) => !found.has(host))).toEqual([]);
  });
});

describe("persistence", () => {
  it("creates no table named after an outside surface but the admitted ones, and no column for MCP, connectors or plugins", () => {
    const tables: string[] = [];
    const columns: string[] = [];
    for (const { text } of migrations()) {
      // `public."name"` reads `name`, not `public`.
      for (const match of text.matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?(?:"?[a-z_0-9]+"?\.)?"?([a-z_0-9]+)"?\s*\(([\s\S]*?)\n\);/gi,
      )) {
        tables.push(match[1] ?? "");
        // The columns a new table declares, one `"name" type` per line.
        for (const column of (match[2] ?? "").matchAll(/^\s*"([a-z_0-9]+)"/gm))
          columns.push(column[1] ?? "");
      }
      for (const match of text.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?"?([a-z_0-9]+)"?/gi))
        columns.push(match[1] ?? "");
    }
    // Every `CREATE TABLE` was read with its column list.
    const creates = migrations().reduce(
      (count, { text }) => count + (text.match(/CREATE TABLE /gi)?.length ?? 0),
      0,
    );
    expect(tables.length).toBe(creates);
    expect(tables.length).toBeGreaterThan(70);
    expect(columns.length).toBeGreaterThan(600);
    expect(tables.filter((name) => outsideName(name) && !(name in ADMITTED_TABLES))).toEqual([]);
    expect(Object.keys(ADMITTED_TABLES).filter((name) => !tables.includes(name))).toEqual([]);
    expect(columns.filter((name) => outsideName(name, OUTSIDE_COLUMN))).toEqual([]);
  });
});

// P3 lot C (ADR-017): the Code Mode sandbox is the one admitted package of its kind, pinned,
// declared by the API alone, which runs it in a child process (codemode.ts). MCP stays refused.
const ADMITTED_PACKAGES: Record<string, { version: string; why: string }> = {
  "@earendil-works/pi-codemode": { version: "1.9.1", why: "ADR-017 Code Mode sandbox (lot C)" },
  "quickjs-wasi": { version: "3.6.2", why: "the QuickJS engine pi-codemode runs scripts in" },
};
describe("dependencies", () => {
  const mcp = /modelcontextprotocol|(?:^|[/-])mcp(?:$|[/-])/i;
  const codeMode = /code-?mode|quickjs/i;
  it("lock no MCP package, and only the reviewed Code Mode packages at their pinned versions", () => {
    const locked = [
      ...read("pnpm-lock.yaml").matchAll(/^ {2}'?(@?[a-z0-9._/-]+)@([^:(\n']+)'?:$/gim),
    ];
    const names = locked.map((match) => match[1] ?? "");
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((name) => mcp.test(name))).toEqual([]);
    const sandbox = locked
      .filter((match) => codeMode.test(match[1] ?? ""))
      .map((match) => `${match[1]}@${match[2]}`);
    expect([...new Set(sandbox)].sort()).toEqual(
      Object.entries(ADMITTED_PACKAGES)
        .map(([name, { version }]) => `${name}@${version}`)
        .sort(),
    );
  });

  it("declare no MCP package, and the Code Mode sandbox only in the API, pinned exactly", () => {
    const manifests = ["package.json"];
    for (const root of ["apps", "packages"])
      for (const entry of readdirSync(join(repo, root), { withFileTypes: true }))
        if (entry.isDirectory()) manifests.push(join(root, entry.name, "package.json"));
    const declared = manifests.flatMap((file) => {
      const json = JSON.parse(read(file)) as Record<string, Record<string, string> | undefined>;
      return [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ].flatMap((field) =>
        Object.entries(json[field] ?? {}).map(([name, version]) => ({
          file,
          field,
          name,
          version,
        })),
      );
    });
    expect(declared.length).toBeGreaterThan(20);
    expect(declared.filter(({ name }) => mcp.test(name))).toEqual([]);
    expect(declared.filter(({ name }) => codeMode.test(name))).toEqual([
      {
        file: "apps/api/package.json",
        field: "dependencies",
        name: "@earendil-works/pi-codemode",
        version: "1.9.1",
      },
    ]);
  });
});
