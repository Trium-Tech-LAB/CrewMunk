// CLR-B14: each deferred optional surface stays unreachable in the staged profile, not merely hidden.
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { LocalGallery } from "../src/local-gallery/routes.js";
import type { E3Options } from "../src/workflow/index.js";
import { stagingWorkflowPaths } from "../src/workflow/staging-storage.js";
import { deterministicExecutor } from "../src/workflow/worker.js";

const config = {
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
  authSecret: "secret-de-test-exclusivement-local".repeat(2),
  apiOrigin: "http://127.0.0.1:3001",
  webOrigin: "https://crewmunk.test",
  webTransport: "tls-proxy" as const,
};
const staging: E3Options = {
  ...stagingWorkflowPaths(resolve("/var/empty/crewmunk-staging-surfaces")),
  simulationOnly: true,
  staging: true,
};
const e2 = { artifactRoot: "/var/empty/e2", simulationOnly: true as const };
const opened: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});

describe("staged profile", () => {
  it("refuses to start with the E2 workshop, the E5/E6 gallery or a plain HTTP facade", () => {
    expect(() => buildApp(config, e2, staging)).toThrow("Le staging E3 requiert la façade HTTPS.");
    expect(() => buildApp(config, undefined, staging, {} as LocalGallery)).toThrow(
      "Le staging E3 requiert la façade HTTPS.",
    );
    const { webTransport: _proxy, ...plain } = config;
    expect(() =>
      buildApp({ ...plain, webOrigin: "http://127.0.0.1:4173" }, undefined, staging),
    ).toThrow("Le staging E3 requiert la façade HTTPS.");
  });

  it("refuses the local effect host, parallel workers, an injected executor or Git reader", () => {
    const executor = deterministicExecutor;
    const effects = {} as NonNullable<E3Options["localEffects"]>;
    for (const [options, message] of [
      [{ localEffects: effects }, "The local effect fixture requires an explicit local executor."],
      [
        { localEffects: effects, executor },
        "The local effect fixture requires an explicit local executor.",
      ],
      [
        { parallelWorkers: true as const, executor },
        "Parallel workers require an explicit local executor.",
      ],
    ] as const)
      expect(() => buildApp(config, undefined, { ...staging, ...options })).toThrow(message);
    for (const options of [{ executor }, { gitReader: {} as NonNullable<E3Options["gitReader"]> }])
      expect(() => buildApp(config, undefined, { ...staging, ...options })).toThrow(
        "Profil E3 de staging incohérent.",
      );
  });

  it("registers no route for disabled Git, pilot, forge, gallery, workshop or effect surfaces", () => {
    const app = buildApp(config, undefined, staging);
    const local = buildApp(
      { ...config, webTransport: "tls-loopback", webOrigin: "https://127.0.0.1:4173" },
      e2,
      {
        artifactRoot: "/var/empty/e3/artifacts",
        stateRoot: "/var/empty/e3",
        simulationOnly: true,
        executor: deterministicExecutor,
        gitReader: {} as NonNullable<E3Options["gitReader"]>,
        localEffects: {
          targetId: "fixture",
          bindingSha256: "0".repeat(64),
          start: async () => ({}),
        } as unknown as NonNullable<E3Options["localEffects"]>,
      },
    );
    opened.push(app, local);
    const has = (method: "GET" | "POST" | "PUT", url: string) => app.hasRoute({ method, url });
    // The staged workflow itself is present, so absence below is not an empty application.
    expect(has("GET", "/api/e3/projects/:projectId/config")).toBe(true);
    expect(has("POST", "/api/e3/projects/:projectId/requests/:requestId/tasks/:taskKey/runs")).toBe(
      true,
    );
    const correction = "/api/e3/projects/:projectId/requests/:requestId/git-correction";
    const tracking = "/api/e3/projects/:projectId/requests/:requestId/forge-pulls";
    const gallery = (url: string) => url.startsWith("/api/e5/");
    for (const [method, url] of [
      ["POST", "/api/e3/git/projects"],
      ["POST", "/api/e3/projects/:projectId/git-builds"],
      ["GET", correction],
      ["POST", `${correction}/builds`],
      ["POST", `${correction}/designations`],
      ["POST", `${correction}/assessments`],
      ["GET", "/api/e3/projects/:projectId/pilot"],
      ["POST", "/api/e3/projects/:projectId/pilot/proposals"],
      ["POST", "/api/e3/projects/:projectId/pilot/proposals/:id/authorize"],
      ["GET", "/api/e1/projects/:projectId/repositories"],
      ["PUT", "/api/e1/projects/:projectId/repositories/:repositoryId"],
      ["GET", tracking],
      ["POST", `${tracking}/repositories/:repositoryId/:number/merge`],
      ["GET", "/api/e5/projects/:projectId/requests/:requestId"],
      ["POST", "/api/e5/projects/:projectId/requests/:requestId/decision"],
      ["GET", "/api/e2/projects/:projectId/profiles"],
      [
        "POST",
        "/api/e3/projects/:projectId/requests/:requestId/runs/:runId/effects/:effectId/observe",
      ],
    ] as const) {
      expect(has(method, url), `${method} ${url}`).toBe(false);
      // The same path exists outside staging (the gallery needs prepared fixture files).
      if (!gallery(url))
        expect(local.hasRoute({ method, url }), `local ${method} ${url}`).toBe(true);
    }
  });
});
