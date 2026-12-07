import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ProjectResponseSchema } from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
expect(basename(dirname(context.stateRoot))).toMatch(/^crewmunk-e3-recipe-/);
const { organizationId, identities } = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const actor = identities.a;
const modelName = "forge03:drain-recette";
const repository = {
  id: "429187",
  fullName: "forge03/drain-recette",
  visibility: "public",
  defaultBranch: "main",
  canAssociate: true,
} as const;
const version = {
  pullId: "7",
  number: 7,
  baseRef: "main",
  headRef: "recette",
  baseSha: "1".repeat(40),
  headSha: "2".repeat(40),
  headRepoId: repository.id,
  headFullName: repository.fullName,
  headVisibility: repository.visibility,
};
const modelTransport = vi.fn<typeof fetch>();
const model = createPrModel(modelTransport);
const profile = () => model.profile();
const unexpectedPublication = vi.fn(async () => {
  throw new Error("Publication et réconciliation hors de cette recette.");
});
const createApp = () =>
  buildApp(
    context,
    undefined,
    { ...context, simulationOnly: true },
    undefined,
    undefined,
    async (org, user) => async () =>
      org === organizationId && user === actor.id ? [repository] : [],
    undefined,
    {
      github: {
        inspect: async () => version,
        files: async () => [{ filename: "index.html", patch: "@@ -1 +1 @@\n-Avant\n+Après" }],
        audience: async () => "public",
        comment: unexpectedPublication,
        findComment: unexpectedPublication,
      },
      model,
    },
  );
let app = createApp();
const headers = { origin: context.webOrigin, "x-crewmunk-csrf": "1", cookie: "" };
let url: string;
let policies: string | undefined;

function post(target: string, payload: object) {
  return app.inject({ method: "POST", url: target, headers, payload });
}
function gate() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}
const submit = () => post(url, { number: version.number, profile: profile() });
const modelResponse = () =>
  Response.json({
    model: modelName,
    done: true,
    done_reason: "stop",
    message: { role: "assistant", content: "Avis de recette" },
  });

beforeAll(async () => {
  expect((await readExecutionDrain(pool)).state).toBe("open");
  const login = await post("/api/e1/login", { email: actor.email, password: actor.password });
  expect(login.statusCode).toBe(200);
  headers.cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  const created = await post("/api/e3/idea/projects", {
    organizationId,
    name: "Recette du drain des analyses de PR",
    requestKey: randomUUID(),
    content: { audience: "", objective: "Vérifier le drain", result: "", criteria: [] },
  });
  expect(created.statusCode).toBe(201);
  const { id: projectId } = ProjectResponseSchema.parse(created.json()).project;
  // The creator's Can manage level (D41) carries project.manage_workflow, which associates a
  // repository.
  vi.stubEnv("CREWMUNK_PR_OLLAMA_URL", "http://127.0.0.1:11434");
  vi.stubEnv("CREWMUNK_PR_OLLAMA_MODEL", modelName);
  expect(profile()).toMatch(/^ollama:sha256:[a-f0-9]{64}$/);
  policies = join(context.stateRoot, `forge03-drain-policies-${projectId}.json`);
  writeFileSync(
    policies,
    JSON.stringify([
      {
        projectId,
        repositoryId: repository.id,
        visibility: repository.visibility,
        revision: "1",
        profile: profile(),
        analysts: [actor.id],
      },
    ]),
    { flag: "wx", mode: 0o600 },
  );
  vi.stubEnv("CREWMUNK_GITHUB_PR_POLICIES_FILE", policies);
  const association = await app.inject({
    method: "PUT",
    url: `/api/e1/projects/${projectId}/repositories/${repository.id}`,
    headers,
    payload: {
      fullName: repository.fullName,
      visibility: repository.visibility,
      branch: repository.defaultBranch,
      usage: "",
      accessMode: "read_only",
    },
  });
  expect(association.statusCode).toBe(200);
  const base = `/api/e3/projects/${projectId}`;
  const proposal = await post(`${base}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Analyser une PR de recette",
      objective: "Vérifier les états de maintenance",
      result: "Un avis relu",
      criteria: ["Version identifiée"],
      impacts: "",
    },
  });
  expect(proposal.statusCode).toBe(201);
  const { preview } = proposal.json();
  expect(
    (await post(`${base}/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 }))
      .statusCode,
  ).toBe(200);
  const submitted = await post(`${base}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(submitted.statusCode).toBe(201);
  url = `${base}/requests/${submitted.json().request.id}/github-reviews/repositories/${repository.id}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  try {
    await app.close();
  } finally {
    if (policies) rmSync(policies, { force: true });
    await pool.end();
  }
});

it("E7-FORGE03-DRAIN-01 refuse une nouvelle analyse quand le drain est fermé", async () => {
  modelTransport.mockReset().mockImplementation(async () => modelResponse());
  await setExecutionDrain(pool, true);
  try {
    expect((await readExecutionDrain(pool)).state).toBe("drained");
    const result = await submit();
    expect(modelTransport).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(503);
    expect(result.json()).toMatchObject({ error: { code: "MAINTENANCE_DRAINING" } });
  } finally {
    await setExecutionDrain(pool, false);
  }
});

it.each([
  ["E7-FORGE03-DRAIN-02 attend la fin de l’analyse déjà engagée", false],
  ["E7-FORGE03-DRAIN-03 libère le drain après un échec du modèle", true],
] as const)("%s", async (_label, fails) => {
  const started = gate();
  const release = gate();
  modelTransport.mockReset().mockImplementation(async (endpoint, init) => {
    expect(endpoint).toBe("http://127.0.0.1:11434/api/chat");
    expect(init?.method).toBe("POST");
    started.open();
    await release.wait;
    return fails
      ? Response.json({
          model: modelName,
          done: true,
          done_reason: "stop",
          message: { role: "assistant", content: "" },
        })
      : modelResponse();
  });

  const pending = submit();
  try {
    await Promise.race([
      started.wait,
      pending.then(() => {
        throw new Error("Le modèle de recette n’a pas été appelé.");
      }),
    ]);
    await setExecutionDrain(pool, true);
    const whileHeld = await readExecutionDrain(pool);
    release.open();
    const response = await pending;
    expect(whileHeld).toMatchObject({ state: "draining", pending: { prAnalyses: true } });
    expect(response.statusCode).toBe(fails ? 503 : 201);
    if (fails) expect(response.json()).toMatchObject({ error: { code: "PR_MODEL_UNAVAILABLE" } });
    expect((await readExecutionDrain(pool)).state).toBe("drained");
    expect(modelTransport).toHaveBeenCalledTimes(1);
    expect(unexpectedPublication).not.toHaveBeenCalled();
  } finally {
    release.open();
    await pending.catch(() => {});
    await setExecutionDrain(pool, false);
  }
});

it.each([
  [
    "E7-FORGE03-DRAIN-06 revalide la politique après l’attente du verrou de maintenance",
    "UPDATE execution_maintenance SET draining=false WHERE singleton",
    "%execution_maintenance%FOR SHARE%",
  ],
  [
    "E7-FORGE03-DRAIN-07 revalide la politique après l’attente du registre d’admission",
    "LOCK TABLE github_pr_analysis_admissions IN ACCESS EXCLUSIVE MODE",
    "INSERT INTO github_pr_analysis_admissions%",
  ],
] as const)("%s", async (_label, lock, blockedQuery) => {
  if (!policies) throw new Error("Politique de recette absente.");
  const file = policies;
  const original = readFileSync(file);
  const replacePolicy = (content: string | Buffer) => {
    const next = `${file}.${randomUUID()}`;
    try {
      writeFileSync(next, content, { flag: "wx", mode: 0o600 });
      renameSync(next, file);
    } finally {
      rmSync(next, { force: true });
    }
  };
  modelTransport.mockReset().mockImplementation(async () => modelResponse());
  await app.ready();
  const blocker = await pool.connect();
  let holding = false;
  let pending: ReturnType<typeof submit> | undefined;
  try {
    await blocker.query("BEGIN");
    holding = true;
    const { rows } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const [session] = rows;
    if (!session) throw new Error("Session de verrouillage absente.");
    await blocker.query(lock);
    pending = submit();
    await expect
      .poll(
        async () => {
          const { rows } = await pool.query<{ waiting: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
             WHERE datname=current_database() AND query LIKE $2
               AND $1=ANY(pg_blocking_pids(pid))) AS waiting`,
            [session.pid, blockedQuery],
          );
          return rows[0]?.waiting;
        },
        { interval: 20, timeout: 3000 },
      )
      .toBe(true);
    replacePolicy("[]");
    await blocker.query("COMMIT");
    holding = false;
    const response = await pending;
    expect(modelTransport).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await readExecutionDrain(pool)).toMatchObject({
      state: "open",
      pending: { prAnalyses: false },
    });
  } finally {
    try {
      if (holding) await blocker.query("ROLLBACK");
    } finally {
      blocker.release();
      try {
        await pending?.catch(() => {});
      } finally {
        replacePolicy(original);
      }
    }
  }
});

it.each([
  ["E7-FORGE03-DRAIN-04 garde la réponse perdue après redémarrage sans relance", true],
  ["E7-FORGE03-DRAIN-05 garde la réponse non terminale après redémarrage sans relance", false],
] as const)("%s", async (_label, responseLost) => {
  const admissions = async () =>
    (await pool.query<{ id: string }>("SELECT id FROM github_pr_analysis_admissions")).rows;
  const before = new Set((await admissions()).map(({ id }) => id));
  const added = async () => (await admissions()).filter(({ id }) => !before.has(id));
  modelTransport.mockReset().mockImplementation(async (endpoint, init) => {
    expect(endpoint).toBe("http://127.0.0.1:11434/api/chat");
    expect(init?.method).toBe("POST");
    expect(typeof init?.body).toBe("string");
    if (responseLost) throw new Error("Réponse du modèle de recette perdue après réception.");
    return Response.json({
      model: modelName,
      done: false,
      message: { role: "assistant", content: "Avis partiel" },
    });
  });
  try {
    const result = await submit();
    expect(result.statusCode).toBe(503);
    expect(result.json()).toMatchObject({ error: { code: "PR_MODEL_UNAVAILABLE" } });
    const uncertain = await added();
    expect(uncertain).toEqual([{ id: expect.any(String) }]);
    await setExecutionDrain(pool, true);
    expect(await readExecutionDrain(pool)).toMatchObject({
      state: "draining",
      pending: { prAnalyses: true },
    });

    await app.close();
    app = createApp();
    await app.ready();
    expect(await added()).toEqual(uncertain);
    expect(await readExecutionDrain(pool)).toMatchObject({
      state: "draining",
      pending: { prAnalyses: true },
    });
    const replay = await submit();
    expect(replay.statusCode).toBe(503);
    expect(replay.json()).toMatchObject({ error: { code: "MAINTENANCE_DRAINING" } });
    expect(modelTransport).toHaveBeenCalledTimes(1);
    expect(unexpectedPublication).not.toHaveBeenCalled();
  } finally {
    try {
      await app.close();
      const witnesses = await added();
      const [witness] = witnesses;
      if (witness && witnesses.length === 1) {
        await pool.query("DELETE FROM github_pr_analysis_admissions WHERE id=$1", [witness.id]);
      }
    } finally {
      await setExecutionDrain(pool, false);
      app = createApp();
    }
  }
});
