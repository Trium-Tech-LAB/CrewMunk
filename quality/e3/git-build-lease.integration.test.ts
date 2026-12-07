import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GitBuildResponseSchema, ProjectResponseSchema } from "@crewmunk/contracts";
import { expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import {
  GitBuildCleanupUnconfirmed,
  buildGitCandidate,
  removeInterruptedGuests,
} from "../../apps/api/dist/workflow/git-build-executor.js";
import type { GitReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

vi.mock(import("../../apps/api/dist/workflow/git-build-executor.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  buildGitCandidate: vi.fn<typeof buildGitCandidate>(),
  removeInterruptedGuests: vi.fn(async () => {}),
}));

vi.mock(import("../../apps/api/dist/services.js"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createApplicationServices(...args: Parameters<typeof original.createApplicationServices>) {
      const services = original.createApplicationServices(...args);
      // Keep the legacy session error in the test process so the SQL result can be examined.
      services.pool.on("connect", (client) => client.on("error", () => {}));
      return services;
    },
  };
});

it.each([
  {
    title: "E7-BAIL-BUILD-01 écarte une candidate tardive après la perte du bail du build",
    cleanupBlocked: false,
  },
  {
    title: "E7-BAIL-BUILD-02 garde le drain en attente si le nettoyage reste incertain",
    cleanupBlocked: true,
  },
])("$title", async ({ cleanupBlocked }) => {
  const cleanup = vi.mocked(removeInterruptedGuests).mockReset().mockResolvedValue(undefined);
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  expect(path.basename(path.dirname(context.stateRoot))).toMatch(/^crewmunk-e3-recipe-/);
  const { organizationId, identities } = JSON.parse(readFileSync(context.fixturePath, "utf8"));
  const origin = {
    repository: "recette/bail-build",
    repositoryId: "73129",
    branch: "main",
    sha: "a".repeat(40),
    visibility: "private",
    manifest: "absent",
    rootEntries: ["index.html"],
    scripts: [],
    truncated: false,
  } as const;
  const git: GitReader = {
    repositories: async () => [origin.repository],
    branches: async () => [{ name: origin.branch, sha: origin.sha }],
    inspect: async () => ({ ...origin, rootEntries: [...origin.rootEntries], scripts: [] }),
    verifyCorrection: async () => {
      throw new Error("Cette recette ne fournit aucun correctif.");
    },
    canReadOrigin: async (org, repo, actor) =>
      org === organizationId &&
      repo.repositoryId === origin.repositoryId &&
      actor === identities.a.id,
    readSource: async () => [{ path: "index.html", content: "<h1>Recette de bail</h1>" }],
  };
  let started: (signal: AbortSignal) => void;
  const nativeStarted = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  let release = () => {};
  const nativeResult = new Promise<Awaited<ReturnType<typeof buildGitCandidate>>>((resolve) => {
    release = () => resolve({ status: "ready", html: "<h1>Résultat tardif</h1>" });
  });
  const execute = vi
    .mocked(buildGitCandidate)
    .mockReset()
    .mockImplementation(async (_id, _source, signal) => {
      started(signal);
      const result = await nativeResult;
      if (cleanupBlocked) throw new GitBuildCleanupUnconfirmed();
      return result;
    });
  const { pool } = createDatabase(context.databaseUrl);
  const app = buildApp(context, undefined, { ...context, simulationOnly: true, gitReader: git });
  let pending: Promise<unknown> | undefined;
  let draining = false;
  try {
    const headers = { origin: context.webOrigin, "x-crewmunk-csrf": "1" };
    const login = await app.inject({
      method: "POST",
      url: "/api/e1/login",
      headers,
      payload: { email: identities.a.email, password: identities.a.password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const request = { ...headers, cookie };
    const project = await app.inject({
      method: "POST",
      url: "/api/e3/git/projects",
      headers: request,
      payload: {
        organizationId,
        name: "Recette du bail de construction",
        requestKey: randomUUID(),
        repository: origin.repository,
        branch: origin.branch,
        expectedSha: origin.sha,
        content: { audience: "", objective: "Essayer le build", result: "", criteria: [] },
      },
    });
    expect(project.statusCode).toBe(201);
    const projectId = ProjectResponseSchema.parse(project.json()).project.id;
    const url = `/api/e3/projects/${projectId}/git-builds`;
    const requestKey = randomUUID();
    const submit = (key = requestKey) =>
      app.inject({ method: "POST", url, headers: request, payload: { requestKey: key } });
    const submitted = submit();
    pending = submitted;
    const signal = await Promise.race([
      nativeStarted,
      submitted.then(() => {
        throw new Error("Le build synthétique n’a pas démarré.");
      }),
    ]);
    const buildRows = async () =>
      (
        await pool.query(
          "SELECT id,status,reason,html,sha256 FROM project_git_builds WHERE project_id=$1",
          [projectId],
        )
      ).rows;
    const seed = await buildRows();
    expect(seed).toEqual([
      { id: expect.any(String), status: "running", reason: null, html: null, sha256: null },
    ]);
    const { id } = seed[0];
    // L4-RES-DUP-BOUNDARIES (contract 2.7): the same build intent arrives again while it runs.
    const duplicate = await submit();
    expect(duplicate.statusCode, "GIT-BUILD-DUP-01 a live duplicate was not replayed").toBe(200);
    expect(
      GitBuildResponseSchema.parse(duplicate.json()).build,
      "GIT-BUILD-DUP-01 a live duplicate diverged",
    ).toMatchObject({ id, status: "running" });
    expect(execute, "GIT-BUILD-DUP-01 a live duplicate built again").toHaveBeenCalledTimes(1);
    expect(await buildRows()).toEqual(seed);
    if (cleanupBlocked) {
      cleanup.mockRejectedValue(new GitBuildCleanupUnconfirmed());
      await setExecutionDrain(pool, true);
      draining = true;
    }
    const { rows: leases } = await pool.query(`
      SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=2
      AND classid=77219 AND objid=20
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
    `);
    expect(leases).toHaveLength(1);
    const { rows: disconnected } = await pool.query(
      "SELECT pg_terminate_backend($1, 5000) AS stopped",
      [leases[0].pid],
    );
    expect(disconnected).toEqual([{ stopped: true }]);
    release();
    await submitted;
    const { rows: late } = await pool.query(
      "SELECT html,sha256 FROM project_git_builds WHERE id=$1",
      [id],
    );
    expect(late).toEqual([{ html: null, sha256: null }]);

    if (cleanupBlocked) {
      const uncertain = await submit();
      expect(uncertain.statusCode).toBe(200);
      expect(GitBuildResponseSchema.parse(uncertain.json()).build).toMatchObject({
        id,
        status: "running",
        sha256: null,
      });
      expect(await readExecutionDrain(pool)).toMatchObject({
        state: "draining",
        pending: { workflow: true },
      });
      const fresh = await submit(randomUUID());
      expect(fresh.statusCode).toBe(409);
      expect(fresh.json()).toMatchObject({ error: { code: "CAPACITY_BUSY" } });
      expect(await buildRows()).toEqual(seed);
      expect(cleanup).toHaveBeenCalledWith(id, expect.any(AbortSignal));
      cleanup.mockResolvedValue(undefined);
    }

    const replay = await submit();
    expect(replay.statusCode).toBe(200);
    expect(GitBuildResponseSchema.parse(replay.json()).build).toMatchObject({
      id,
      status: "failed",
      reason: "interrupted",
      sha256: null,
    });
    expect(await buildRows()).toEqual([
      { id, status: "failed", reason: "interrupted", html: null, sha256: null },
    ]);
    expect(
      (await app.inject({ method: "GET", url: `${url}/${id}/preview`, headers: request }))
        .statusCode,
    ).toBe(404);
    if (cleanupBlocked) expect((await readExecutionDrain(pool)).state).toBe("drained");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(true);
  } finally {
    release();
    await pending?.catch(() => {});
    try {
      if (draining) await setExecutionDrain(pool, false);
    } finally {
      try {
        await app.close();
      } finally {
        await pool.end();
      }
    }
  }
});
