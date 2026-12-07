import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { E3SubmissionPreviewResponseSchema } from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { AccessControl } from "../src/access.js";
import { registerE1 } from "../src/e1.js";
import { openGallery } from "../src/local-gallery/gallery.js";
import type { PreviewScope } from "../src/local-gallery/preview.js";
import { prepareLocalGallery, registerLocalGallery } from "../src/local-gallery/routes.js";
import type { ApplicationServices } from "../src/services.js";
import { SnapshotStore } from "../src/workflow/storage.js";
import { registerSubmissions } from "../src/workflow/submissions.js";
import { FileArtifactStore } from "../src/workshop/artifacts.js";

it("vérifie la cible galerie sur le projet, la confirmation et la transmission", async () => {
  const app = Fastify();
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e6-target-"));
  const project = randomUUID();
  const otherProject = randomUUID();
  const previews = new Map<string, Record<string, unknown>>();

  const client = {
    async query(sql: string, parameters: unknown[] = []) {
      if (sql.includes("SELECT clock_timestamp()")) return { rows: [{ now: new Date() }] };
      if (sql.includes("FROM workflow_authority_versions"))
        return { rowCount: 1, rows: [{ generation: 1 }] };
      if (sql.includes("FROM session")) return { rowCount: 1 };
      if (sql.startsWith("SELECT * FROM workflow_requests WHERE")) return { rows: [] };
      if (sql.startsWith("SELECT * FROM workflow_submission_previews WHERE id="))
        return { rows: [previews.get(String(parameters[0]))].filter(Boolean) };
      if (sql.includes("AND request_key=$3")) return { rows: [] };
      if (sql.startsWith("SELECT count(*)")) return { rows: [{ n: 0 }] };
      if (sql.startsWith("INSERT INTO workflow_submission_previews")) {
        const [
          id,
          project_id,
          owner_id,
          ,
          ,
          source,
          source_kind,
          file_id,
          sha256,
          byte_length,
          prepared_session_id,
          generation,
        ] = parameters;
        const row = {
          id,
          project_id,
          owner_id,
          source: JSON.parse(String(source)),
          source_kind,
          file_id,
          sha256,
          byte_length,
          prepared_session_id,
          generation,
          created_at: new Date(),
          expires_at: new Date(Date.now() + 60_000),
        };
        previews.set(String(id), row);
        return { rows: [row] };
      }
      if (sql.startsWith("UPDATE workflow_submission_previews SET")) {
        const row = previews.get(String(parameters[0]));
        if (!row) throw new Error("Aperçu absent");
        if (sql.includes("invalidated_at")) row.invalidated_at = new Date();
        else {
          row.confirmed_at = new Date();
          row.confirmed_session_id = parameters[1];
        }
        return { rows: [row] };
      }
      throw new Error("Requête SQL inattendue.");
    },
  };
  const services = {
    access: {
      gate: () => async () => {},
      identity: () => ({ user: { id: "actor" }, session: { id: "session" } }),
      projectFor: async () => {},
      requireCurrentSession: AccessControl.prototype.requireCurrentSession,
      transaction: async (
        _request: unknown,
        _project: unknown,
        action: (c: typeof client) => unknown,
      ) => action(client),
    },
  } as unknown as ApplicationServices;

  try {
    const directory = join(root, "gallery");
    const fixturePath = join(root, "fixture.json");
    const storage = join(root, "storage");
    await cp(fileURLToPath(new URL("../../../quality/e5/gallery", import.meta.url)), directory, {
      recursive: true,
    });
    await writeFile(
      fixturePath,
      JSON.stringify({
        projects: { a: project },
        identities: { a: { id: "actor" }, b: { id: "reviewer" }, c: { id: "decider" } },
      }),
    );
    await mkdir(storage, { mode: 0o700 });
    const store = new SnapshotStore(storage);
    await store.init();
    const local = await prepareLocalGallery({ directory, fixturePath, port: 0 });
    const target = {
      kind: "verified_screen",
      route: local.gallery.config.route,
      ...local.gallery.config.base,
    };
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ZodError) return reply.code(400).send({ code: "VALIDATION_ERROR" });
      if (!(error instanceof WorkflowError)) throw error;
      return reply.code(409).send({ code: error.code });
    });
    registerSubmissions(app, services, store, new FileArtifactStore(storage), local);

    const post = (id: string, path: string, payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/api/e3/projects/${id}${path}`, payload });
    const prepare = (id: string, value: Record<string, unknown>) =>
      post(id, "/submission-previews", {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          title: "Ajouter plusieurs photos",
          objective: "Choisir des photos pour la galerie.",
          result: "Plusieurs photos visibles.",
          criteria: ["Deux photos visibles"],
          impacts: "Galerie synthétique",
          target: value,
        },
      });
    expect((await prepare(project, { ...target, route: "/another-screen" })).json()).toEqual({
      code: "CONTENT_UNAVAILABLE",
    });
    expect((await prepare(project, { ...target, url: "https://example.invalid" })).json()).toEqual({
      code: "VALIDATION_ERROR",
    });
    expect((await prepare(otherProject, target)).json()).toEqual({ code: "CONTENT_UNAVAILABLE" });
    expect((await prepare(project, { ...target, sha256: "0".repeat(64) })).json()).toEqual({
      code: "CONTENT_UNAVAILABLE",
    });

    const prepared = await prepare(project, target);
    expect(prepared.statusCode).toBe(201);
    const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared.json());
    expect(JSON.parse(preview.canonicalJson).target).toEqual(target);
    const confirm = (id: string, sha256: string) =>
      post(project, `/submission-previews/${id}/confirm`, { sha256 });

    const manifestPath = join(directory, "manifest.json");
    const originalManifest = await readFile(manifestPath, "utf8");
    const changedManifest = JSON.parse(originalManifest);
    changedManifest.base.sourceSha = "0".repeat(40);
    await writeFile(manifestPath, JSON.stringify(changedManifest));
    expect((await confirm(preview.id, preview.sha256)).json()).toEqual({
      code: "SUBMISSION_STALE",
    });
    await writeFile(manifestPath, originalManifest);
    expect((await confirm(preview.id, preview.sha256)).json()).toEqual({
      code: "SUBMISSION_STALE",
    });

    const retry = E3SubmissionPreviewResponseSchema.parse((await prepare(project, target)).json());
    expect((await confirm(retry.preview.id, retry.preview.sha256)).statusCode).toBe(200);
    await writeFile(join(directory, "base.html"), "<p>Autre contenu</p>");
    const submit = await post(project, "/requests", {
      requestKey: randomUUID(),
      previewId: retry.preview.id,
      sha256: retry.preview.sha256,
    });
    expect(submit.json()).toEqual({ code: "SUBMISSION_STALE" });
    expect(previews.get(retry.preview.id)?.invalidated_at).toBeInstanceOf(Date);
    expect((await prepare(project, { kind: "unqualified" })).statusCode).toBe(201);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

vi.mock("../src/local-gallery/preview.js", () => ({
  registerPreview(
    _app: unknown,
    _port: number,
    authorizedHtml: (scope: PreviewScope) => Promise<Buffer>,
  ) {
    const launchPath = "/api/e5/preview/open";
    const key = "a".repeat(43);
    let grant: PreviewScope;
    return {
      launchPath,
      launch(scope: PreviewScope) {
        grant = scope;
        return { url: `${launchPath}/${key}` };
      },
      async open() {
        await authorizedHtml(grant);
        return "http://localhost:9999/redeem/fixture";
      },
    };
  },
}));

it("refuse la galerie de remplacement pour une demande liée à l’ancienne base", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e6-drift-"));
  const project = randomUUID();
  const requestId = randomUUID();
  const previewId = randomUUID();
  const request = {
    id: requestId,
    project_id: project,
    author_id: "actor",
    source_preview_id: previewId,
    revision: 1,
    version: 1,
  };
  let origin: { source_kind: "direct" | "workshop"; target: unknown };
  const client = {
    async query(sql: string, parameters: unknown[] = []) {
      if (sql.includes("FROM workflow_submission_previews")) {
        expect(parameters).toEqual([previewId, project, "actor"]);
        return { rows: [origin] };
      }
      if (sql.includes("FROM workflow_requests")) return { rowCount: 1, rows: [request] };
      if (sql.includes("FROM workflow_request_revisions"))
        return { rows: [{ criteria: ["Deux photos visibles"], file_hash: "b".repeat(64) }] };
      if (sql.includes("FROM session")) return { rowCount: 1 };
      if (sql.includes("FROM workflow_authority_versions"))
        return { rowCount: 1, rows: [{ generation: "1" }] };
      if (sql.includes("FROM project_memberships")) return { rowCount: 1 };
      if (
        sql.includes("FROM e6_local_gallery_selections") ||
        sql.includes("FROM e6_local_gallery_mandates") ||
        sql.includes("FROM e5_local_gallery_events") ||
        sql.includes("FROM workflow_role_assignments")
      )
        return { rows: [] };
      // D37: this gallery decides under the formal roles.
      if (sql.includes("formal_approval_roles")) return { rows: [{ formal: true }] };
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("FROM projects WHERE"))
        return {};
      throw new Error("Requête SQL inattendue.");
    },
    release() {},
  };
  const services = {
    pool: {
      query: async (query: string) => expect(query).toContain("CREATE TABLE IF NOT EXISTS"),
      connect: async () => client,
    },
    access: {
      gate: () => async () => {},
      identity: () => ({ user: { id: "actor" }, session: { id: "session" } }),
      projectFor: async () => {},
      requireCurrentSession: AccessControl.prototype.requireCurrentSession,
      transaction: async (
        _request: unknown,
        _project: unknown,
        action: (c: typeof client) => unknown,
      ) => action(client),
    },
  } as unknown as ApplicationServices;
  const directory = join(root, "gallery");
  const correctedDirectory = join(root, "corrected");
  const fixturePath = join(root, "fixture.json");
  const options = { directory, correctedDirectory, fixturePath, port: 0 };
  const e5 = `/api/e5/projects/${project}/requests/${requestId}`;
  const e6 = `/api/e6/projects/${project}/requests/${requestId}`;
  const apps = [Fastify(), Fastify()];
  const [before, after] = apps;
  const mismatch = (reply: { statusCode: number; json(): unknown }) => {
    expect(reply.statusCode).toBe(409);
    expect(reply.json()).toMatchObject({ error: { code: "SCREEN_TARGET_MISMATCH" } });
  };
  try {
    for (const [edition, destination] of [
      ["e5", directory],
      ["e6", correctedDirectory],
    ]) {
      await cp(
        fileURLToPath(new URL(`../../../quality/${edition}/gallery`, import.meta.url)),
        destination,
        {
          recursive: true,
        },
      );
    }
    await writeFile(
      fixturePath,
      JSON.stringify({
        projects: { a: project },
        identities: { a: { id: "actor" }, b: { id: "reviewer" }, c: { id: "decider" } },
      }),
    );
    const originalGallery = await prepareLocalGallery(options);
    origin = {
      source_kind: "direct",
      target: {
        kind: "verified_screen",
        route: originalGallery.gallery.config.route,
        ...originalGallery.gallery.config.base,
      },
    };
    const config = { databaseUrl: "", authSecret: "", apiOrigin: "", webOrigin: "" };
    registerE1(before, services, config);
    registerLocalGallery(before, services, originalGallery);
    expect((await before.inject(e5)).statusCode).toBe(200);
    const modern = await before.inject({
      url: e6,
      headers: { "x-crewmunk-project-representation": "2" },
    });
    expect(modern.statusCode).toBe(200);
    expect(modern.json()).toMatchObject({
      reviewer: { actorId: null, available: false },
      decider: { actorId: null, available: false },
      mandateHistory: [],
    });
    const legacy = await before.inject(e6);
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toEqual({
      ...modern.json(),
      reviewer: { actorId: expect.stringMatching(/^mandat-vacant/), available: false },
      decider: { actorId: expect.stringMatching(/^mandat-vacant/), available: false },
    });
    const grant = await before.inject({
      method: "POST",
      url: `${e5}/preview`,
      payload: { build: "base" },
    });
    expect(grant.statusCode).toBe(200);

    for (const dir of [directory, correctedDirectory]) {
      const manifestPath = join(dir, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.base.sourceSha = "c".repeat(40);
      await writeFile(manifestPath, JSON.stringify(manifest));
    }
    const lost = await before.inject(grant.json<{ url: string }>().url);
    mismatch(lost);

    registerE1(after, services, config);
    registerLocalGallery(after, services, await prepareLocalGallery(options));
    for (const url of [e5, `${e5}/captures/base`, `${e5}/diff`, e6, `${e6}/captures/first`])
      mismatch(await after.inject(url));

    for (const [url, payload] of [
      [`${e5}/preview`, { build: "base" }],
      [`${e5}/annotation`, { requestKey: randomUUID(), expectedVersion: 1, comment: "À vérifier" }],
      [`${e6}/preview/first`, undefined],
    ] as const) {
      mismatch(await after.inject({ method: "POST", url, payload }));
    }

    origin = { source_kind: "direct", target: { kind: "unqualified" } };
    expect((await after.inject(e5)).statusCode).toBe(200);
    origin = { source_kind: "workshop", target: null };
    expect((await after.inject(e6)).statusCode).toBe(200);
  } finally {
    await Promise.all(apps.map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  }
});

it("refuse une capture remplacée dans un nouveau manifeste à route, commit et HTML identiques", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e6-capture-"));
  try {
    await cp(fileURLToPath(new URL("../../../quality/e5/gallery", import.meta.url)), root, {
      recursive: true,
    });
    const first = await openGallery(root);
    const target = { kind: "verified_screen" as const, route: "/", ...first.config.base };
    const pinned = { ...target, captureSha256: first.baseCaptureSha256 };
    await expect(first.verifyTarget(pinned)).resolves.toBeUndefined();

    const replacement = await first.capture("candidate");
    const manifestPath = join(root, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.base.captureSha256 = createHash("sha256").update(replacement).digest("hex");
    await writeFile(join(root, "base.png"), replacement);
    await writeFile(manifestPath, JSON.stringify(manifest));

    const reopened = await openGallery(root);
    expect(reopened.config.base).toEqual(first.config.base);
    expect(reopened.baseCaptureSha256).not.toBe(pinned.captureSha256);
    await expect(reopened.verifyTarget(pinned)).rejects.toMatchObject({
      code: "CONTENT_UNAVAILABLE",
    });
    await expect(reopened.verifyTarget(target)).resolves.toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuse l’accord dont le SHA candidat a changé après la preuve", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e6-candidate-"));
  const app = Fastify();
  const projectId = randomUUID();
  const requestId = randomUUID();
  const fixture = {
    projects: { a: projectId },
    identities: { a: { id: "author" }, b: { id: "reviewer" }, c: { id: "decider" } },
  };
  const row = {
    id: requestId,
    project_id: projectId,
    source_preview_id: randomUUID(),
    author_id: fixture.identities.a.id,
    revision: 1,
    version: 1,
    state: "open",
    channel: "application",
  };
  type Event = {
    sequence: string;
    kind: string;
    actor_id: string;
    request_revision: number;
    basis: string;
    requestKey: string;
    payload_hash: string;
    created_at: Date;
    data: unknown;
  };
  const events: Event[] = [];
  let originTarget: unknown;
  const client = {
    async query(sql: string, values: unknown[] = []) {
      const [id, owner, revisionOrKey] = values;
      if (sql.includes("FROM workflow_submission_previews"))
        return { rows: [{ source_kind: "direct", target: originTarget }] };
      if (sql.includes("FROM workflow_requests")) return { rowCount: 1, rows: [row] };
      if (sql.includes("FROM workflow_request_revisions"))
        return { rows: [{ criteria: ["Rendu vérifié"], file_hash: "a".repeat(64) }] };
      if (sql.includes("FROM workflow_authority_versions"))
        return { rowCount: 1, rows: [{ generation: "1" }] };
      if (sql.includes("FROM session") || sql.includes("FROM project_memberships"))
        return { rowCount: 1 };
      if (sql.includes("FROM workflow_role_assignments")) return { rows: [{ changes: "0" }] };
      // D37: this gallery decides under the formal roles.
      if (sql.includes("formal_approval_roles")) return { rows: [{ formal: true }] };
      if (sql.includes("FROM project_capabilities")) return { rows: [{ grant_id: "grant" }] };
      if (sql.includes("FROM e6_local_gallery_selections")) return { rows: [] };
      if (sql.includes("FROM e6_local_gallery_mandates"))
        return { rows: [{ revision: 1, reviewer_id: "reviewer", decider_id: "decider" }] };
      if (sql.includes("FROM e5_local_gallery_events")) {
        expect(id).toBe(requestId);
        if (sql.includes("request_key=$3"))
          return {
            rows: events.filter(
              (event) => event.actor_id === owner && event.requestKey === revisionOrKey,
            ),
          };
        return {
          rows: events
            .filter(
              (event) =>
                event.kind === owner && (revisionOrKey == null || event.sequence === revisionOrKey),
            )
            .slice(-1),
        };
      }
      if (sql.includes("INSERT INTO e5_local_gallery_events")) {
        const [, , revision, actor, key, kind, basis, payloadHash, data] = values;
        events.push({
          sequence: String(events.length + 1),
          kind: String(kind),
          actor_id: String(actor),
          request_revision: Number(revision),
          basis: String(basis),
          requestKey: String(key),
          payload_hash: String(payloadHash),
          created_at: new Date(),
          data: JSON.parse(String(data)),
        });
        return {};
      }
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("FROM projects WHERE"))
        return {};
      throw new Error("Requête SQL inattendue.");
    },
    release() {},
  };
  const services = {
    pool: {
      query: async (sql: string) => expect(sql).toContain("CREATE TABLE IF NOT EXISTS"),
      connect: async () => client,
    },
    access: {
      gate: () => async () => {},
      identity: ({ headers }: { headers: Record<string, string> }) => ({
        user: { id: headers["x-test-actor"] },
        session: { id: "session" },
      }),
      projectFor: async () => {},
      requireCurrentSession: AccessControl.prototype.requireCurrentSession,
      transaction: async (
        _request: unknown,
        _project: unknown,
        action: (c: typeof client) => unknown,
      ) => action(client),
    },
  } as unknown as ApplicationServices;
  const directory = join(root, "gallery");
  const correctedDirectory = join(root, "corrected");
  const fixturePath = join(root, "fixture.json");
  const result = `/api/e5/projects/${projectId}/requests/${requestId}`;
  const call = (actor: string, path: string, payload?: object) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: path,
      payload,
      headers: { "x-test-actor": actor },
    });
  const version = { expectedVersion: row.version };
  try {
    for (const [edition, destination] of [
      ["e5", directory],
      ["e6", correctedDirectory],
    ])
      await cp(
        fileURLToPath(new URL(`../../../quality/${edition}/gallery`, import.meta.url)),
        destination,
        {
          recursive: true,
        },
      );
    await writeFile(fixturePath, JSON.stringify(fixture));
    const local = await prepareLocalGallery({
      directory,
      correctedDirectory,
      fixturePath,
      port: 0,
    });
    originTarget = {
      kind: "verified_screen",
      route: local.gallery.config.route,
      ...local.gallery.config.base,
      captureSha256: local.gallery.baseCaptureSha256,
    };
    registerE1(app, services, { databaseUrl: "", authSecret: "", apiOrigin: "", webOrigin: "" });
    registerLocalGallery(app, services, local);

    const annotation = await call("author", `${result}/annotation`, {
      requestKey: randomUUID(),
      ...version,
      comment: "Écran de référence",
    });
    expect(annotation.statusCode).toBe(200);
    const revision = await call("reviewer", `${result}/review`, {
      requestKey: randomUUID(),
      ...version,
      fingerprint: annotation.json().fingerprint,
      status: "passed",
      notes: "Rendu vérifié",
    });
    expect(revision.statusCode).toBe(200);
    const proof = await call("decider", result);
    expect(proof.json()).toMatchObject({
      available: true,
      canAccept: true,
      proof: { status: "passed" },
    });
    const sha = proof.json().candidate.sha256;
    const preview = await call("decider", `${result}/preview`, {
      build: "candidate",
      candidateSha256: sha,
    });
    expect(preview.statusCode).toBe(200);

    const path = join(directory, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.candidate.sourceSha = "d".repeat(40);
    await writeFile(path, JSON.stringify(manifest));

    const acceptance = await call("decider", `${result}/decision`, {
      requestKey: randomUUID(),
      ...version,
      fingerprint: proof.json().fingerprint,
      outcome: "accepted",
      note: "Accord sur la preuve",
    });
    expect(acceptance.statusCode).toBe(409);
    expect(acceptance.json().error.code).toBe("CONTENT_UNAVAILABLE");
    expect(events.map(({ kind }) => kind)).toEqual(["annotation", "review"]);
    expect((await call("decider", result)).json()).toMatchObject({
      available: false,
      canAccept: false,
      decision: null,
    });
    expect((await call("decider", preview.json().url)).statusCode).toBe(409);
    expect(
      (await call("decider", `${result}/captures/candidate?candidateSha256=${sha}`)).statusCode,
    ).toBe(409);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("épingle les deux manifestes d’une correction qui partage la build de départ", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e6-shared-base-"));
  try {
    const firstRoot = join(root, "first");
    const correctedRoot = join(root, "corrected");
    await cp(fileURLToPath(new URL("../../../quality/e5/gallery", import.meta.url)), firstRoot, {
      recursive: true,
    });
    await cp(
      fileURLToPath(new URL("../../../quality/e6/gallery", import.meta.url)),
      correctedRoot,
      {
        recursive: true,
      },
    );
    const first = await openGallery(firstRoot);
    const corrected = await openGallery(correctedRoot, first);
    expect(await corrected.html("base")).toEqual(await first.html("base"));

    const correctedPath = join(correctedRoot, "manifest.json");
    const correct = await readFile(correctedPath, "utf8");
    const staleCorrect = JSON.parse(correct);
    staleCorrect.candidate.sourceSha = "e".repeat(40);
    await writeFile(correctedPath, JSON.stringify(staleCorrect));
    expect(await first.available()).toBe(true);
    expect(await corrected.available()).toBe(false);
    await expect(corrected.diff()).rejects.toMatchObject({ code: "CONTENT_UNAVAILABLE" });

    await writeFile(correctedPath, JSON.stringify(JSON.parse(correct), null, 4));
    expect(await corrected.available()).toBe(true);

    const firstPath = join(firstRoot, "manifest.json");
    const staleFirst = JSON.parse(await readFile(firstPath, "utf8"));
    staleFirst.candidate.sourceSha = "f".repeat(40);
    await writeFile(firstPath, JSON.stringify(staleFirst));
    expect(await corrected.available()).toBe(false);
    await expect(corrected.html("base")).rejects.toMatchObject({ code: "CONTENT_UNAVAILABLE" });
    await expect(corrected.capture("base")).rejects.toMatchObject({ code: "CONTENT_UNAVAILABLE" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
