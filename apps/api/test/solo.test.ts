// D11: the solo server's refusals, checked without a database (every refusal answers first).
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { type E1RuntimeConfig, secondFactorRequired, validateRuntimeConfig } from "../src/auth.js";
import { ownerOnlyOrUnderLocalAppData } from "../src/owner-only.js";
import { readWebBuild, soloAccessDigest } from "../src/solo.js";
import { GO_PILOT_EXECUTOR_PROTOCOL, type GoPilotConfig } from "../src/workflow/go-pilot.js";
import { stagingWorkflowPaths } from "../src/workflow/staging-storage.js";
import type { RecipeExecutor } from "../src/workflow/worker.js";
import { FileArtifactStore } from "../src/workshop/artifacts.js";

const origin = "http://127.0.0.1:3201";
const token = "a".repeat(43);
const solo: E1RuntimeConfig = {
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk",
  authSecret: "solo-configuration-test-only-secret".repeat(2),
  apiOrigin: origin,
  webOrigin: origin,
  mode: "solo",
  soloLaunch: { accessTokenSha256: soloAccessDigest(token) },
};
const team: E1RuntimeConfig = {
  ...solo,
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
  webOrigin: "http://127.0.0.1:4173",
  mode: undefined,
  soloLaunch: undefined,
};
const opened: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});
const start = (config: E1RuntimeConfig) => {
  const app = buildApp(config);
  opened.push(app);
  return app;
};
const mutation = { origin, "x-crewmunk-csrf": "1" };

describe("solo configuration", () => {
  it("refuses tls-proxy, a non-loopback or different web origin, and a launch outside solo", () => {
    const refused: E1RuntimeConfig[] = [
      { ...solo, webTransport: "tls-proxy" },
      { ...solo, webTransport: "tls-proxy", webOrigin: "https://crewmunk.test" },
      { ...solo, webTransport: "tls-loopback", webOrigin: "https://127.0.0.1:4173" },
      { ...solo, webOrigin: "http://127.0.0.1:4173" },
      { ...solo, webOrigin: "http://localhost:3201" },
      { ...solo, apiOrigin: "http://0.0.0.0:3201", webOrigin: "http://0.0.0.0:3201" },
      { ...solo, soloLaunch: undefined },
      { ...solo, soloLaunch: { accessTokenSha256: Buffer.alloc(16) } },
      { ...team, soloLaunch: solo.soloLaunch },
      { ...solo, mode: "team" as "solo" },
    ];
    for (const config of refused) expect(() => validateRuntimeConfig(config)).toThrow();
    expect(validateRuntimeConfig(solo)).toEqual(solo);
    expect(secondFactorRequired(solo)).toBe(false);
  });
});

describe("solo access token", () => {
  it("is absent outside solo", async () => {
    const response = await start(team).inject(`/api/e1/local-access?token=${token}`);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("opens no session for a wrong, malformed or missing token", async () => {
    const app = start(solo);
    for (const [query, status, code] of [
      [`?token=${"b".repeat(43)}`, 403, "FORBIDDEN"],
      [`?token=${token}x`, 400, "VALIDATION_ERROR"],
      ["", 400, "VALIDATION_ERROR"],
    ] as const) {
      const response = await app.inject(`/api/e1/local-access${query}`);
      expect(response.statusCode, query).toBe(status);
      expect(response.json()).toMatchObject({ error: { code } });
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
  });
});

describe("solo routes", () => {
  it("answers 403 SOLO_MODE_UNAVAILABLE on every team route, before any session check", async () => {
    const app = start(solo);
    const project = "00000000-0000-4000-8000-000000000001";
    for (const [method, url] of [
      ["POST", "/api/e1/login"],
      ["POST", "/api/e1/login/second-factor"],
      ["POST", "/api/e1/second-factor/enrol"],
      ["POST", "/api/e1/second-factor/confirm"],
      ["POST", "/api/e1/second-factor/reset"],
      ["POST", `/api/e1/projects/${project}/invitations`],
      ["POST", "/api/e1/invitations/accept"],
      ["GET", `/api/e1/projects/${project}/members`],
      ["DELETE", `/api/e1/projects/${project}/members/someone`],
      ["POST", `/api/e1/projects/${project}/members/someone/capabilities`],
      ["GET", `/api/e1/projects/${project}/capability-grants`],
      ["GET", `/api/e1/projects/${project}/access-audit`],
      ["GET", `/api/e1/projects/${project}/people`],
      ["PUT", `/api/e1/projects/${project}/members/someone/access-level`],
      ["PUT", `/api/e1/projects/${project}/members/someone/label`],
    ] as const) {
      const response = await app.inject({ method, url, headers: mutation });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json(), `${method} ${url}`).toMatchObject({
        error: { code: "SOLO_MODE_UNAVAILABLE" },
      });
    }
    // Team mode keeps these routes: the same sign-in reaches its own CSRF gate.
    const login = await start(team).inject({ method: "POST", url: "/api/e1/login" });
    expect(login.json()).toMatchObject({ error: { code: "ORIGIN_NOT_ALLOWED" } });
  });

  it("keeps the CSRF gate and the loopback Host check", async () => {
    const app = start(solo);
    for (const headers of [
      { origin },
      { "x-crewmunk-csrf": "1" },
      { ...mutation, origin: "http://127.0.0.1:4173" },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/e1/logout",
        headers,
        payload: {},
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: "ORIGIN_NOT_ALLOWED" } });
    }
    const rebound = await app.inject({ url: "/healthz", headers: { host: "crewmunk.example" } });
    expect(rebound.statusCode).toBe(403);
  });
});

describe("solo web build", () => {
  it("serves only the files read at startup, by exact path", async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-web-")));
    const root = join(parent, "dist");
    await mkdir(join(root, "assets"), { recursive: true });
    await writeFile(join(root, "index.html"), "<!doctype html><title>solo</title>");
    await writeFile(join(root, "assets", "app-1.js"), "console.log(1)");
    // Windows: no "*" in a file name, and a file symlink needs Developer Mode or elevation.
    const windows = process.platform === "win32";
    if (!windows) await writeFile(join(root, "assets", "a*b.js"), "wildcard");
    await writeFile(join(root, ".env"), "SECRET=1");
    await writeFile(join(parent, "outside.js"), "outside");
    if (!windows) await symlink(join(parent, "outside.js"), join(root, "assets", "link.js"));
    await mkdir(join(parent, "elsewhere"));
    await writeFile(join(parent, "elsewhere", "secret.js"), "elsewhere");
    await symlink(join(parent, "elsewhere"), join(root, "linked"), "junction");
    const web = await readWebBuild(root);
    expect([...web.keys()].sort()).toEqual(["/", "/assets/app-1.js", "/index.html"]);

    const app = start({ ...solo, soloLaunch: { accessTokenSha256: soloAccessDigest(token), web } });
    const home = await app.inject("/?project=x");
    expect(home.statusCode).toBe(200);
    expect(home.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(home.body).toBe("<!doctype html><title>solo</title>");
    expect(home.headers).toMatchObject({
      "content-security-policy": "frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    });
    const script = await app.inject("/assets/app-1.js");
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.headers["x-content-type-options"]).toBe("nosniff");
    expect(script.body).toBe("console.log(1)");
    for (const url of [
      "/assets/link.js",
      "/linked/secret.js",
      "/assets/a*b.js",
      "/assets/anything.js",
      "/.env",
      "/../outside.js",
      "/assets/../../outside.js",
      "/assets/%2e%2e/%2e%2e/outside.js",
      "/%2e%2e/outside.js",
      "/assets/",
      "/assets",
    ])
      expect((await app.inject(url)).statusCode, url).toBe(404);
  });

  it("refuses a build without index.html", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-web-")));
    await expect(readWebBuild(root)).rejects.toThrow();
  });
});

describe("solo storage checks", () => {
  // Windows has neither; the %LOCALAPPDATA% rule is tested on its own.
  it.skipIf(process.platform === "win32")("require the POSIX owner and mode bits", () => {
    const uid = process.getuid?.() ?? 0;
    const check = ownerOnlyOrUnderLocalAppData;
    expect(check("/data", { uid, mode: 0o40700 }, 0o700)).toBe(true);
    expect(check("/data", { uid, mode: 0o40755 }, 0o700)).toBe(false);
    expect(check("/data", { uid: uid + 1, mode: 0o40700 }, 0o700)).toBe(false);
    expect(check("/data", { uid, mode: 0o41700 }, 0o700, 0o7777)).toBe(false);
  });

  it("on Windows, accept only a path under %LOCALAPPDATA%", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const local = process.env.LOCALAPPDATA;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      // Node on Windows reports uid 0 and synthetic modes: they prove nothing there.
      const info = { uid: 0, mode: 0o40666 };
      process.env.LOCALAPPDATA = "C:\\Users\\me\\AppData\\Local";
      const check = (path: string) => ownerOnlyOrUnderLocalAppData(path, info, 0o700);
      expect(check("C:\\Users\\me\\AppData\\Local\\CrewMunk\\solo")).toBe(true);
      expect(check("c:\\users\\ME\\appdata\\local\\CrewMunk\\solo")).toBe(true);
      expect(check("C:\\Temp\\solo")).toBe(false);
      expect(check("C:\\Users\\me\\AppData\\LocalLow\\solo")).toBe(false);
      expect(check("C:\\Users\\me\\AppData\\Local\\..\\Roaming\\solo")).toBe(false);
      expect(check("D:\\Users\\me\\AppData\\Local\\solo")).toBe(false);
      process.env.LOCALAPPDATA = "";
      expect(check("C:\\Users\\me\\AppData\\Local\\CrewMunk\\solo")).toBe(false);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      if (local === undefined) Reflect.deleteProperty(process.env, "LOCALAPPDATA");
      else process.env.LOCALAPPDATA = local;
    }
  });
});

describe("solo snapshot storage on Windows", () => {
  // Node on Windows has no getuid and reports synthetic modes; the store must rely on the path.
  async function asWindows(work: (root: string) => Promise<void>) {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-win-")));
    const saved = {
      platform: Object.getOwnPropertyDescriptor(process, "platform"),
      getuid: Object.getOwnPropertyDescriptor(process, "getuid"),
      local: process.env.LOCALAPPDATA,
    };
    Object.defineProperty(process, "platform", { value: "win32" });
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
    try {
      await work(parent);
    } finally {
      if (saved.platform) Object.defineProperty(process, "platform", saved.platform);
      if (saved.getuid) Object.defineProperty(process, "getuid", saved.getuid);
      if (saved.local === undefined) Reflect.deleteProperty(process.env, "LOCALAPPDATA");
      else process.env.LOCALAPPDATA = saved.local;
      await rm(parent, { recursive: true, force: true });
    }
  }

  it("accepts its storage under %LOCALAPPDATA% and refuses it elsewhere", async () => {
    await asWindows(async (parent) => {
      const root = join(parent, "local", "CrewMunk", "solo", "artifacts");
      await mkdir(root, { recursive: true, mode: 0o755 });
      process.env.LOCALAPPDATA = join(parent, "local");
      const store = new FileArtifactStore(root);
      await store.init();
      const id = "00000000-0000-4000-8000-000000000001";
      const bytes = Buffer.from("solo snapshot");
      await store.put(id, bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      expect(Buffer.from(await store.readVerified(id, digest, bytes.length))).toEqual(bytes);
      expect(await store.ownedIds()).toEqual([id]);
      process.env.LOCALAPPDATA = join(parent, "elsewhere");
      await expect(new FileArtifactStore(root).init()).rejects.toThrow();
      await expect(store.readVerified(id, digest, bytes.length)).rejects.toThrow();
    });
  });
});

describe("solo surfaces", () => {
  it("registers idea projects but no Git route", () => {
    const app = buildApp(solo, undefined, {
      ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-solo-surfaces")),
      simulationOnly: true,
      staging: true,
      solo: true,
    });
    opened.push(app);
    expect(app.hasRoute({ method: "POST", url: "/api/e3/idea/projects" })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: "/api/e3/idea/organizations" })).toBe(true);
    // D24: the owner holds the spend and pilot rights, but solo has no path that uses them.
    for (const [method, url] of [
      ["GET", "/api/e3/git/repositories"],
      ["GET", "/api/e3/git/branches"],
      ["POST", "/api/e3/git/projects"],
      ["GET", "/api/e3/projects/:projectId/pilot/site"],
      ["POST", "/api/e3/projects/:projectId/pilot/proposals"],
      ["POST", "/api/e3/projects/:projectId/pilot/proposals/:id/authorize"],
      [
        "POST",
        "/api/e3/projects/:projectId/requests/:requestId/runs/:runId/effects/:effectId/observe",
      ],
    ] as const)
      expect(app.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
  });

  it("refuses any executor, and so the metered Go pilot executor, in solo", () => {
    const executor = { protocol: GO_PILOT_EXECUTOR_PROTOCOL } as unknown as RecipeExecutor;
    const base = {
      ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-solo-surfaces")),
      staging: true as const,
      solo: true,
    };
    for (const e3 of [
      { ...base, simulationOnly: true as const, executor },
      { ...base, simulationOnly: false as const, executor, goPilot: {} as GoPilotConfig },
    ])
      expect(() => buildApp(solo, undefined, e3)).toThrow();
  });
});

describe("solo shutdown", () => {
  // A stop (SIGTERM, the desktop app's stdin end) must not wait for a request still open: a
  // connection busy when the close starts is never swept by Node's one-time idle close, and then
  // keeps the process up for the 72 s keep-alive timeout, past the desktop app's patience.
  it("closes at once while a request is still in flight", async () => {
    const app = start(solo);
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    app.get("/held", () => {
      entered();
      return new Promise(() => {});
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    const request = fetch(`http://127.0.0.1:${port}/held`).catch(() => "aborted");
    await reached;
    const outcome = await Promise.race([
      app.close().then(() => "closed"),
      new Promise((resolve) => setTimeout(resolve, 2000, "still draining")),
    ]);
    expect(outcome).toBe("closed");
    await request;
  });
});
