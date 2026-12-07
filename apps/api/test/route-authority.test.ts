// COLLAB03 / COLLAB08: every route the API registers either runs the access gate or is on a
// reviewed list below. A mutating route (every method but GET and HEAD) must run
// `access.gate(true)` (origin and CSRF headers, a live session, the second factor where D10
// requires it), or be a reviewed public sign-in route, or one of the two second-factor enrolment
// routes, the only ones that accept a session without a proven second factor. A read must run a
// session gate or be a reviewed public read. The gate is recognised by identity: the AccessControl
// built by `createApplicationServices` is swapped for a subclass that records each hook
// `gate(...)` returns with its arguments, so a hand-written check or a look-alike hook never
// passes. Routes registered inside a plugin are counted once the plugin is loaded. The per-project
// capability (`project.*`) is read inside each handler: every mutating route of every profile must
// have its row in quality/e3/route-capabilities.ts (a capability, an organisation grant or the
// pilot operator listing), or be listed there with the reason it needs none; the route capability
// recipe (quality/e3/route-capability.integration.test.ts) proves each row over HTTP.
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, RouteOptions } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";

type Gate = { mutation: boolean; session: boolean; enrolment: boolean };
type Route = { method: string; url: string; options: Pick<RouteOptions, "onRequest"> };
const seen = vi.hoisted(() => ({
  gates: new WeakMap<object, { mutation: boolean; session: boolean; enrolment: boolean }>(),
  routes: [] as {
    method: string;
    url: string;
    options: { onRequest?: unknown };
  }[],
}));
vi.mock("../src/access.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/access.js")>();
  class Marked extends real.AccessControl {
    constructor(...args: ConstructorParameters<typeof real.AccessControl>) {
      super(...args);
      const gate = this.gate;
      this.gate = (mutation = false, requireSession = true, enrolment = false) => {
        const hook = gate(mutation, requireSession, enrolment);
        seen.gates.set(hook, { mutation, session: requireSession, enrolment });
        return hook;
      };
    }
  }
  return { ...real, AccessControl: Marked };
});
// Records every route Fastify registers, whatever module registers it. The options object is kept
// and `onRequest` is read when a profile is checked, so a later onRoute hook cannot swap it unseen.
vi.mock("fastify", async (importOriginal) => {
  const real = await importOriginal<typeof import("fastify")>();
  const wrapped = ((options?: object) => {
    const app = real.default(options);
    app.addHook("onRoute", (route) => {
      for (const method of [route.method].flat())
        seen.routes.push({ method, url: route.url, options: route });
    });
    return app;
  }) as unknown as typeof real.default;
  return { ...real, default: wrapped };
});

const { buildApp, buildGalleryRecoveryApp } = await import("../src/app.js");
const { soloAccessDigest } = await import("../src/solo.js");
const { prepareLocalGallery } = await import("../src/local-gallery/routes.js");
const { GO_PILOT_EXECUTOR_PROTOCOL, PI_GO_MODE, parseGoPilotConfig } = await import(
  "../src/workflow/go-pilot.js"
);
const { stagingWorkflowPaths } = await import("../src/workflow/staging-storage.js");
const { NOT_PROJECT_CAPABILITY, ROUTE_CAPABILITIES } = await import(
  "../../../quality/e3/route-capabilities.js"
);
const { deterministicExecutor } = await import("../src/workflow/worker.js");

// Reviewed public routes, each with the profiles that own it: the same route in another profile is
// not reviewed and must run the gate. The recovery app serves sign-in and the desktop handshake only.
type Reviewed = Record<string, { why: string; in: readonly string[] }>;
const ALL = ["staged", "team", "local", "solo", "gallery", "goPilot", "piGo", "recovery"] as const;
const SERVERS = ALL.filter((name) => name !== "recovery");
// Public mutating routes: no session exists when they are called. Each still carries the origin
// and CSRF gate, which the test checks.
const PUBLIC_MUTATIONS: Reviewed = {
  "POST /api/e1/login": {
    why: "sign-in: the credentials are the proof, so no session exists yet",
    in: ALL,
  },
  "POST /api/e1/login/second-factor": {
    why: "second sign-in step: the password-step challenge and the code are the proof",
    in: ALL,
  },
  "POST /api/e1/logout": {
    why: "ends the caller's own session only; the origin and CSRF gate runs first and the handler then re-checks the session itself (an expired one gets 401)",
    in: ALL,
  },
};
// The only routes that may run `gate(true, true, true)`: a session without a proven second factor.
const ENROLMENT_MUTATIONS: Reviewed = {
  "POST /api/e1/second-factor/enrol": {
    why: "a password-proved session must reach enrolment before it holds a second factor",
    in: ALL,
  },
  "POST /api/e1/second-factor/confirm": {
    why: "confirms the factor the same session just enrolled, which completes the proof",
    in: ALL,
  },
};
// Reads with no session gate.
const PUBLIC_READS: Reviewed = {
  "GET /healthz": { why: "liveness probe: a fixed body, no data", in: SERVERS },
  "GET /readyz": {
    why: "readiness probe for the host updater: a status and the release commit only",
    in: SERVERS,
  },
  "GET /storagez": { why: "storage pressure probe for the host: a status word only", in: SERVERS },
  "GET /api/desktop": {
    why: "desktop protocol handshake: 204 and one header, no body",
    in: ALL,
  },
  "GET /api/e1/local-access": {
    why: "solo launch: opens a session only for the one-time launch token the desktop app holds",
    in: ["solo"],
  },
};
const reviewed = (list: Reviewed, name: string, profile: string) =>
  list[name]?.in.includes(profile) === true;
const READ = new Set(["GET", "HEAD"]);
const label = ({ method, url }: Route) => `${READ.has(method) ? "GET" : method} ${url}`;
const gatesOf = ({ options }: Route) =>
  [options.onRequest]
    .flat()
    .map((hook) => (typeof hook === "function" ? seen.gates.get(hook) : undefined))
    .filter((gate): gate is Gate => gate !== undefined);
// Every route that breaks the rules above.
function violations(routes: Route[], profile: string) {
  const found = routes
    .filter((route) => {
      const gates = gatesOf(route);
      const name = label(route);
      if (READ.has(route.method))
        return (
          !reviewed(PUBLIC_READS, name, profile) &&
          !gates.some((gate) => gate.session && !gate.enrolment)
        );
      if (reviewed(PUBLIC_MUTATIONS, name, profile))
        return !gates.some((gate) => gate.mutation && !gate.session);
      if (reviewed(ENROLMENT_MUTATIONS, name, profile))
        return !gates.some((gate) => gate.mutation && gate.session && gate.enrolment);
      return !gates.some((gate) => gate.mutation && gate.session && !gate.enrolment);
    })
    .map(label);
  // A GET and its automatic HEAD share one label.
  return [...new Set(found)];
}

const origin = "http://127.0.0.1:3201";
const config = {
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
  authSecret: "secret-de-test-exclusivement-local".repeat(2),
  apiOrigin: "http://127.0.0.1:3001",
  webOrigin: "https://crewmunk.test",
  webTransport: "tls-proxy" as const,
};
const loopback = {
  ...config,
  webOrigin: "https://127.0.0.1:4173",
  webTransport: "tls-loopback" as const,
};
const solo = {
  ...config,
  apiOrigin: origin,
  webOrigin: origin,
  webTransport: undefined,
  mode: "solo" as const,
  soloLaunch: { accessTokenSha256: soloAccessDigest("a".repeat(43)) },
};
const workflow = {
  artifactRoot: "/var/empty/e3/artifacts",
  stateRoot: "/var/empty/e3",
  simulationOnly: true as const,
};
const localWorkflow = {
  ...workflow,
  executor: deterministicExecutor,
  gitReader: {} as never,
  localEffects: {
    targetId: "fixture",
    bindingSha256: "0".repeat(64),
    start: async () => ({}),
  } as never,
};
const pilot = {
  mode: "e4-go-pilot" as const,
  profileSha256: "a".repeat(64),
  gitBaseSha: "b".repeat(40),
  projectIds: [randomUUID()],
  maxRunCents: 250,
  attemptTimeoutMs: 600000,
  accountCapId: randomUUID(),
};
const pilotWorkflow = (mode: "e4-go-pilot" | typeof PI_GO_MODE) => ({
  ...workflow,
  simulationOnly: false as const,
  goPilot: parseGoPilotConfig({ ...pilot, mode }),
  executor: { protocol: GO_PILOT_EXECUTOR_PROTOCOL, run: vi.fn() },
});
// The E5 gallery with the E6 corrected screen, so the E5 and E6 routes are registered.
const root = await mkdtemp(join(tmpdir(), "crewmunk-route-authority-"));
const fixturePath = join(root, "fixture.json");
await writeFile(
  fixturePath,
  JSON.stringify({
    projects: { a: randomUUID() },
    identities: { a: { id: randomUUID() }, b: { id: randomUUID() }, c: { id: randomUUID() } },
  }),
);
const gallery = await prepareLocalGallery({
  directory: fileURLToPath(new URL("../../../quality/e5/gallery", import.meta.url)),
  correctedDirectory: fileURLToPath(new URL("../../../quality/e6/gallery", import.meta.url)),
  fixturePath,
  // Not bound here: the preview server listens when the app does, and no profile listens.
  port: 45_671,
});

const opened: { close: () => Promise<unknown> }[] = [];
afterAll(async () => {
  await Promise.all(opened.map((app) => app.close()));
});
// `after()` loads the plugins registered so far, so a route registered inside one is recorded.
// Routes are read lazily: the recorder keeps each route's options object.
async function profile(
  build: () => FastifyInstance,
  extra?: (app: FastifyInstance) => void,
): Promise<Route[]> {
  const before = seen.routes.length;
  const app = build();
  extra?.(app);
  opened.push(app);
  await app.after();
  return seen.routes.slice(before);
}
const staged = await profile(() =>
  buildApp(config, undefined, {
    ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-route-authority")),
    simulationOnly: true,
    staging: true,
  }),
);
const team = await profile(() => buildApp(config));
const local = await profile(() =>
  buildApp(loopback, { artifactRoot: "/var/empty/e2", simulationOnly: true }, localWorkflow),
);
const soloProfile = await profile(() =>
  buildApp(solo, undefined, {
    ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-route-authority")),
    simulationOnly: true,
    staging: true,
    solo: true,
  }),
);
const galleryProfile = await profile(() => buildApp(loopback, undefined, localWorkflow, gallery));
const goPilot = await profile(() => buildApp(loopback, undefined, pilotWorkflow("e4-go-pilot")));
const piGo = await profile(() => buildApp(loopback, undefined, pilotWorkflow(PI_GO_MODE)));
const recovery = await (async () => {
  const before = seen.routes.length;
  const app = buildGalleryRecoveryApp(loopback, gallery);
  opened.push(app);
  // The recovery app exposes no `after()`: an unknown path loads its plugins without a database.
  await app.inject("/unknown");
  return seen.routes.slice(before);
})();
const profiles = {
  staged,
  team,
  local,
  solo: soloProfile,
  gallery: galleryProfile,
  goPilot,
  piGo,
  recovery,
};
const mutating = (routes: Route[]) => routes.filter((route) => !READ.has(route.method));

describe("route authority inventory", () => {
  it("is not vacuous: each profile registers gated routes and the gate is recognised", () => {
    for (const routes of Object.values(profiles)) {
      expect(mutating(routes).length).toBeGreaterThan(3);
      expect(routes.filter((route) => gatesOf(route).length).length).toBeGreaterThan(3);
    }
    expect(mutating(staged).length).toBeGreaterThan(40);
    expect(mutating(local).length).toBeGreaterThan(80);
    expect(mutating(soloProfile).length).toBeGreaterThan(40);
    expect(mutating(galleryProfile).length).toBeGreaterThan(75);
    expect(mutating(goPilot).length).toBeGreaterThan(50);
    expect(staged.map(label)).toContain("POST /api/e3/projects/:projectId/requests");
    expect(local.map(label)).toContain("POST /api/e1/projects/:projectId/repositories");
    expect(local.map(label)).toContain("PUT /api/e3/projects/:projectId/organization-default-cap");
    // Only the gallery profile has the E5 routes; the recovery app has its own.
    expect(galleryProfile.map(label)).toContain("POST /api/e5/projects/:projectId/preview");
    expect(local.map(label)).not.toContain("POST /api/e5/projects/:projectId/preview");
    expect(soloProfile.map(label)).toContain("GET /api/e1/local-access");
    // COLLAB23: Iris's plan proposal is listed wherever plans are written, and the per-profile
    // checks below hold it to the session gate with origin and CSRF.
    for (const routes of [staged, local, soloProfile, galleryProfile, goPilot, piGo])
      expect(routes.map(label)).toContain(
        "POST /api/e3/projects/:projectId/requests/:requestId/iris-plan",
      );
  });

  for (const [name, routes] of Object.entries(profiles))
    it(`${name}: every route runs a session gate or is a reviewed public route`, () => {
      expect(violations(routes, name)).toEqual([]);
    });

  it("keeps the reviewed lists exact: each entry exists in its profiles and still fits", () => {
    const lists = [
      [PUBLIC_MUTATIONS, (gates: Gate[]) => !gates.some((gate) => gate.session)],
      [PUBLIC_READS, (gates: Gate[]) => !gates.some((gate) => gate.session)],
      [ENROLMENT_MUTATIONS, (gates: Gate[]) => gates.some((gate) => gate.enrolment)],
    ] as const;
    for (const [list, fits] of lists)
      for (const [entry, { in: owners }] of Object.entries(list))
        for (const owner of owners) {
          const routes = profiles[owner as keyof typeof profiles].filter(
            (route) => label(route) === entry,
          );
          expect(routes.length, `${entry} is gone from ${owner}: drop it`).toBeGreaterThan(0);
          for (const route of routes)
            expect(fits(gatesOf(route)), `${entry} no longer fits its list: review it`).toBe(true);
        }
  });

  it("COLLAB08 every mutating route has its capability row or a reviewed reason, and no stale row", async () => {
    const rows = Object.keys(ROUTE_CAPABILITIES);
    const reasons = Object.keys(NOT_PROJECT_CAPABILITY);
    const known = new Set([...rows, ...reasons]);
    const withoutRow = (routes: Route[]) =>
      [...new Set(mutating(routes).map(label))].filter((name) => !known.has(name));
    const registered = new Set(
      Object.values(profiles).flatMap((routes) => mutating(routes).map(label)),
    );
    expect(Object.values(profiles).flatMap(withoutRow)).toEqual([]);
    expect(rows.filter((name) => reasons.includes(name))).toEqual([]);
    expect(
      [...known].filter((name) => !registered.has(name)),
      "stale row: drop it",
    ).toEqual([]);
    expect(registered.size).toBe(known.size);
    // A new mutating route, gated or not, fails until its row is written.
    const planted = await profile(
      () => buildApp(config),
      (app) => void app.put("/api/e3/projects/:projectId/planted-without-row", async () => ({})),
    );
    expect(withoutRow(planted)).toEqual(["PUT /api/e3/projects/:projectId/planted-without-row"]);
  });

  it("flags an ungated route, including one registered inside a plugin", async () => {
    const planted = await profile(
      () => buildApp(config),
      (app) => {
        app.post("/api/e3/projects/:projectId/planted-ungated", async () => ({}));
        app.register(async (child) => {
          child.delete("/api/e3/projects/:projectId/planted-in-plugin", async () => ({}));
          child.get("/api/e3/projects/:projectId/planted-read", async () => ({}));
        });
      },
    );
    expect(violations(planted, "team").filter((route) => route.includes("planted"))).toEqual([
      "POST /api/e3/projects/:projectId/planted-ungated",
      "DELETE /api/e3/projects/:projectId/planted-in-plugin",
      "GET /api/e3/projects/:projectId/planted-read",
    ]);
  });

  it("flags a reviewed public route registered ungated in a profile that does not own it", async () => {
    // GET /api/e1/local-access is reviewed for solo only: ungated anywhere else it must fail.
    const planted = await profile(
      () => buildApp(config),
      (app) => void app.get("/api/e1/local-access", async () => ({})),
    );
    expect(violations(planted, "team")).toEqual(["GET /api/e1/local-access"]);
    expect(violations(planted, "solo")).toEqual([]);
  });

  it("flags a business route that accepts a session without a second factor", async () => {
    // The gate marks an enrolment hook as such: it never counts as the session gate.
    const hook = Object.assign(async () => {}, {});
    seen.gates.set(hook, { mutation: true, session: true, enrolment: true });
    const route = { method: "PUT", url: "/api/e3/planted-enrolment", options: { onRequest: hook } };
    expect(violations([route], "team")).toEqual(["PUT /api/e3/planted-enrolment"]);
  });
});
