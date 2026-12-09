import { createHash, randomUUID } from "node:crypto";
import {
  type E3Channel,
  E6ArchitectureRegistryResponseSchema,
  E6DocumentCommandSchema,
  E6DocumentResponseSchema,
  E6DocumentRevisionResponseSchema,
  E6ReferenceExcerptLength,
  E6ReferenceHighlight,
} from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import Fastify, { type FastifyRequest } from "fastify";
import { expect, it } from "vitest";
import type { z } from "zod";
import { AccessControl, E1Error } from "../src/access.js";
import type { ApplicationServices } from "../src/services.js";
import {
  boundedExcerpt,
  referenceItem,
  registerWorkflowDocument,
} from "../src/workflow/document.js";

type Command = z.input<typeof E6DocumentCommandSchema>;
type Mutation = Command extends infer C
  ? C extends Command
    ? Omit<C, "requestKey" | "expectedVersion" | "expectedRequestVersion">
    : never
  : never;

const response = E6DocumentResponseSchema.parse;

const documentChannels = ["documentation", "architecture", "design", "marketing"] as const;

it.each(documentChannels)("journal du canal %s", async (channel) => {
  const projectId = randomUUID();
  const requestId = randomUUID();
  const request = {
    id: requestId,
    author_id: "a",
    title: "Référentiel",
    revision: 1,
    version: 2,
    channel: channel as E3Channel,
    cancelled_at: null,
  };
  const access = new Map([
    ["a", new Set(["project.read", "project.submit_requests", "project.manage_workflow"])],
    ["b", new Set(["project.read", "project.review_document"])],
    ["c", new Set(["project.read", "project.accept_document"])],
    ["reader", new Set(["project.read", "project.review_plans"])],
  ]);
  const grants = new Map([
    ["b", randomUUID()],
    ["c", randomUUID()],
  ]);
  const entries: {
    data: Record<string, unknown>;
    version: unknown;
    actor_id: unknown;
    request_key: unknown;
    fingerprint: unknown;
    created_at: Date;
  }[] = [];
  const linkedTask = { requestId: randomUUID(), planRevision: 1, taskKey: "construction" };
  const architecture =
    channel === "architecture"
      ? {
          kind: "adr" as const,
          task: linkedTask,
          code: { commitSha: "a".repeat(40), path: "apps/api/src/workflow/document.ts" },
        }
      : undefined;
  function authorized(p: unknown, u: unknown, cap: unknown) {
    return p === projectId && access.get(String(u))?.has(String(cap));
  }
  const client = {
    async query(sql: string, parameters: unknown[]) {
      if (sql.includes("FROM session")) return { rowCount: 1 };
      // D37: who else holds a step's right.
      if (sql.includes('FROM "user" u JOIN project_memberships')) {
        const [p, requester, cap] = parameters;
        const rows = [...access]
          .filter(
            ([u]) => u !== requester && authorized(p, u, "project.read") && authorized(p, u, cap),
          )
          .map(([u, caps]) => ({ id: u, manages: caps.has("project.manage_access") }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("FROM workflow_plans p")) {
        const [scope, id, planRevision, key] = parameters;
        return {
          rowCount:
            scope === projectId &&
            id === linkedTask.requestId &&
            planRevision === linkedTask.planRevision &&
            key === linkedTask.taskKey
              ? 1
              : 0,
        };
      }
      if (sql.includes("FROM workflow_requests r")) {
        const [scope, cursor, limit] = parameters;
        expect(limit).toBe(11);
        const rows =
          scope === projectId &&
          cursor !== requestId &&
          entries.some((entry) => entry.data.architecture)
            ? [request]
            : [];
        return { rows };
      }
      if (sql.includes("FROM workflow_requests"))
        return parameters[0] === requestId && parameters[1] === projectId
          ? { rows: [request], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      if (sql.includes("FROM workflow_document_events"))
        return parameters[0] === requestId && parameters[1] === projectId
          ? { rows: entries, rowCount: entries.length }
          : { rows: [], rowCount: 0 };
      if (sql.includes("FROM project_memberships")) {
        const [p, u, cap] = parameters;
        return {
          rowCount: authorized(p, u, "project.read") && authorized(p, u, cap) ? 1 : 0,
        };
      }
      if (sql.includes("SELECT grant_id")) {
        const [p, u, cap] = parameters;
        return { rows: authorized(p, u, cap) ? [{ grant_id: grants.get(String(u)) }] : [] };
      }
      if (sql.includes("FROM workflow_authority_versions")) {
        return { rowCount: 1, rows: [{ generation: 1n }] };
      }
      if (sql.includes("INSERT INTO workflow_document_events")) {
        const [id, project, version, actor_id, request_key, fingerprint, data] = parameters;
        expect([id, project, version]).toEqual([requestId, projectId, entries.length + 1]);
        entries.push({
          version,
          actor_id,
          request_key,
          fingerprint,
          data: JSON.parse(String(data)),
          created_at: new Date(),
        });
        return { rowCount: 1 };
      }
      if (sql.startsWith("UPDATE workflow_requests SET updated_at")) return { rowCount: 1 };
      throw new Error("Requête SQL inattendue.");
    },
  };
  const services = {
    access: {
      gate: () => async () => {},
      identity: (req: FastifyRequest) => ({
        user: { id: String(req.headers["x-fixture-id"]) },
        session: { id: "fixture-session" },
      }),
      projectFor: async (_: unknown, u: string, p: string, cap = "project.read") => {
        if (!authorized(p, u, "project.read")) throw new E1Error("NOT_FOUND");
        if (!authorized(p, u, cap)) throw new E1Error("FORBIDDEN");
      },
      requireCurrentSession: AccessControl.prototype.requireCurrentSession,
      transaction: async (
        _: FastifyRequest,
        _project: string,
        action: (c: typeof client) => unknown,
      ) => action(client),
    },
  } as unknown as ApplicationServices;
  const app = Fastify();
  app.setErrorHandler((error, _req, reply) => {
    if (!(error instanceof E1Error || error instanceof WorkflowError)) throw error;
    const status = error.code === "NOT_FOUND" ? 404 : 409;
    reply.code(status).send({ code: error.code });
  });
  registerWorkflowDocument(app, services);
  const url = `/api/e6/projects/${projectId}/requests/${requestId}/document`;
  const call = (actor: string, payload?: Command, path = url) =>
    app.inject({
      headers: { "x-fixture-id": actor },
      url: path,
      ...(payload ? { method: "POST" as const, payload } : { method: "GET" as const }),
    });
  const registryUrl = `/api/e6/projects/${projectId}/architecture-register`;
  const registry = async (actor: string, path = registryUrl) =>
    E6ArchitectureRegistryResponseSchema.parse((await call(actor, undefined, path)).json());
  const command = (mutation: Mutation, version: number): Command => ({
    ...mutation,
    requestKey: randomUUID(),
    expectedVersion: version,
    expectedRequestVersion: request.version,
  });
  const fail = async (actor: string, payload: Command, code: string) => {
    expect((await call(actor, payload)).json()).toEqual({ code });
  };
  try {
    expect(response((await call("a")).json()).status).toBe("empty");
    const text = "   Première ligne\r\nTexte avec accent et fusée 🚀.\n";
    const sha256 = createHash("sha256").update(text).digest("hex");
    if (architecture) {
      await fail("a", command({ kind: "draft", text }, 0), "VALIDATION_ERROR");
      await fail(
        "a",
        command(
          {
            kind: "draft",
            text,
            architecture: { ...architecture, task: { ...linkedTask, requestId: randomUUID() } },
          },
          0,
        ),
        "NOT_FOUND",
      );
    }
    if (!architecture) {
      await fail(
        "a",
        command(
          {
            kind: "draft",
            text,
            architecture: {
              kind: "contract",
              task: linkedTask,
              code: { commitSha: "a".repeat(40), path: "apps/api/src/workflow/document.ts" },
            },
          },
          0,
        ),
        "VALIDATION_ERROR",
      );
    }
    const initial = command({ kind: "draft", text, ...(architecture && { architecture }) }, 0);
    expect(response((await call("a", initial)).json()).draft).toMatchObject({ text, sha256 });
    expect(response((await call("a", initial)).json()).version).toBe(1);
    await fail("a", { ...initial, text: "Autre texte" } as Command, "REQUEST_CONFLICT");
    await fail(
      "a",
      command({ kind: "mandate", reviewerId: "reader", acceptorId: "c" }, 1),
      "FORBIDDEN",
    );
    await fail(
      "a",
      command({ kind: "mandate", reviewerId: "a", acceptorId: "c" }, 1),
      "SELF_REVIEW_FORBIDDEN",
    );
    const mandate = command({ kind: "mandate", reviewerId: "b", acceptorId: "c" }, 1);
    const assigned = response((await call("a", mandate)).json());
    const basis = assigned.basis ?? "";
    const review = command({ kind: "review", outcome: "approved", note: "", sha256, basis }, 2);
    await fail("reader", review, "FORBIDDEN");
    await fail("c", command({ kind: "accept", sha256, basis }, 2), "DECISION_REQUIRED");
    expect(response((await call("b", review)).json()).status).toBe("reviewed");
    const accept = command({ kind: "accept", sha256, basis }, 3);
    expect(response((await call("c", accept)).json()).status).toBe("accepted");
    expect(await registry("reader")).toEqual({
      items: architecture
        ? [
            {
              requestId,
              title: request.title,
              ownerId: "a",
              status: "accepted",
              draftVersion: 1,
              sha256,
              architecture,
            },
          ]
        : [],
      nextAfter: null,
    });
    expect(await registry("reader", `${registryUrl}?after=${requestId}`)).toEqual({
      items: [],
      nextAfter: null,
    });
    expect(
      (await call("reader", undefined, registryUrl.replace(projectId, randomUUID()))).statusCode,
    ).toBe(404);

    const reviewer = access.get("b");
    reviewer?.delete("project.review_document");
    const revoked = response((await call("a")).json());
    expect(revoked.basis).toBeNull();
    expect(revoked.status).toBe("draft");
    if (architecture) expect((await registry("reader")).items[0]?.status).toBe("draft");
    reviewer?.add("project.review_document");
    grants.set("b", randomUUID());
    const restored = response((await call("b")).json());
    expect(restored.status).toBe("draft");
    expect(restored.basis).not.toBe(basis);
    expect(restored.history.filter((item) => "current" in item && item.current)).toEqual([]);
    await fail(
      "b",
      command({ kind: "review", outcome: "approved", note: "", sha256, basis }, 4),
      "REVISION_CONFLICT",
    );
    const corrected = response(
      (
        await call(
          "a",
          command(
            architecture
              ? { kind: "draft", text, architecture: { ...architecture, kind: "contract" } }
              : { kind: "draft", text: "Texte corrigé." },
            4,
          ),
        )
      ).json(),
    );
    if (architecture) {
      expect(corrected.draft?.sha256).toBe(sha256);
      expect(corrected.basis).not.toBe(restored.basis);
      expect((await registry("reader")).items[0]).toMatchObject({
        draftVersion: corrected.version,
        architecture: { ...architecture, kind: "contract" },
        status: "draft",
      });
    } else expect(corrected.draft?.sha256).not.toBe(sha256);
    const historical = await call("reader", undefined, `${url}/revisions/1`);
    expect(E6DocumentRevisionResponseSchema.parse(historical.json()).draft).toMatchObject({
      text,
      sha256,
      version: 1,
      ...(architecture && { architecture }),
    });
    request.version++;
    request.revision++;
    expect(response((await call("a")).json()).basis).toBeNull();
    expect((await call("a", undefined, url.replace(projectId, randomUUID()))).statusCode).toBe(404);
    if (architecture) {
      request.channel = "documentation";
      expect((await registry("reader")).items[0]?.status).toBe("archived");
      expect(response((await call("reader")).json()).actions.review).toBe(false);
    }
    request.channel = "operations";
    request.version++;
    const archived = response((await call("reader")).json());
    expect(archived.actions).toEqual({
      draft: false,
      mandate: false,
      review: false,
      accept: false,
    });
    await fail(
      "a",
      command({ kind: "draft", text: "Écriture hors canal" }, archived.version),
      "REVISION_CONFLICT",
    );
    expect((await call("reader", undefined, `${url}/revisions/1`)).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

it("valide le texte brut par taille UTF-8 et préserve ses octets", () => {
  const command = {
    requestKey: randomUUID(),
    expectedVersion: 0,
    expectedRequestVersion: 2,
    kind: "draft",
  };
  const text = " 🚀\r\n\tTexte. ";
  const architecture = {
    kind: "adr",
    task: { requestId: randomUUID(), planRevision: 1, taskKey: "construction" },
    code: { commitSha: "a".repeat(40), path: "docs/Choix de conception.md" },
  };
  const valid = { ...command, text, architecture };
  expect(E6DocumentCommandSchema.parse(valid)).toMatchObject({ architecture });
  for (const path of [
    "/etc/passwd",
    "a/../b",
    "a//b",
    "https://example.test",
    "C:\\file",
    "foo\nbar",
  ]) {
    expect(
      E6DocumentCommandSchema.safeParse({
        ...valid,
        architecture: { ...architecture, code: { ...architecture.code, path } },
      }).success,
    ).toBe(false);
  }
  expect(
    E6DocumentCommandSchema.safeParse({
      ...valid,
      architecture: { ...architecture, code: { ...architecture.code, commitSha: "abc12" } },
    }).success,
  ).toBe(false);
  expect(E6DocumentCommandSchema.parse({ ...command, text })).toMatchObject({ text });
  for (const invalid of ["", " \n\t ", "x\0", "x\ud800", "🚀".repeat(4097)]) {
    expect(E6DocumentCommandSchema.safeParse({ ...command, text: invalid }).success).toBe(false);
  }
});

it("E10-REF-02 bounds a reference excerpt in UTF-16 units without splitting a pair or a mark", () => {
  const { start, end } = E6ReferenceHighlight;
  expect(boundedExcerpt("court")).toBe("court");
  const exact = "a".repeat(E6ReferenceExcerptLength);
  expect(boundedExcerpt(exact)).toBe(exact);
  // A pair straddles the cut: it is dropped whole.
  const pair = boundedExcerpt(`${"a".repeat(E6ReferenceExcerptLength - 3)}🚀🚀`);
  expect(pair).toBe(`${"a".repeat(E6ReferenceExcerptLength - 3)}…`);
  for (const text of [
    "🚀".repeat(E6ReferenceExcerptLength),
    `${"a".repeat(E6ReferenceExcerptLength - 5)}${start}${"b".repeat(50)}${end}`,
  ]) {
    const cut = boundedExcerpt(text);
    expect(cut.length).toBeLessThanOrEqual(E6ReferenceExcerptLength);
    expect(cut).not.toMatch(/\p{Cs}/u);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.split(start).length).toBe(cut.split(end).length);
  }
});

it("E10-REF-04 gives the D37 mark of a lone acceptance to representation 3 only", async () => {
  const projectId = randomUUID();
  const requestId = randomUUID();
  const text = "Une barre d’outils réinitialise sa sélection avec Échap.";
  const sha256 = createHash("sha256").update(text).digest("hex");
  const architecture = {
    kind: "adr" as const,
    task: { requestId, planRevision: 1, taskKey: "schema" },
    code: { commitSha: "a".repeat(40), path: "apps/web/src/toolbar.tsx" },
  };
  const draft = {
    kind: "draft",
    text,
    sha256,
    requestVersion: 1,
    requestRevision: 1,
    architecture,
    convention: { scope: "Barres d’outils" },
  };
  const basis = "b".repeat(64);
  const alone = { withoutIndependentReview: true };
  const entries = [
    draft,
    { kind: "mandate", reviewerId: "a", acceptorId: "a" },
    { kind: "review", outcome: "approved", note: "", sha256, basis, ...alone },
    { kind: "accept", sha256, basis, ...alone },
  ].map((data, index) => ({
    version: index + 1,
    actor_id: "a",
    created_at: new Date(),
    request_key: randomUUID(),
    fingerprint: "c".repeat(64),
    data,
  }));
  // The one person of a solo project: every right, nobody else holds a step.
  const client = {
    async query(sql: string) {
      if (sql.includes('FROM "user" u JOIN project_memberships')) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM workflow_document_events"))
        return { rows: entries, rowCount: entries.length };
      if (sql.includes("FROM project_memberships")) return { rows: [{}], rowCount: 1 };
      if (sql.includes("SELECT grant_id")) return { rows: [{ grant_id: "g" }], rowCount: 1 };
      if (sql.includes("FROM workflow_authority_versions"))
        return { rows: [{ generation: 1n }], rowCount: 1 };
      throw new Error("Requête SQL inattendue.");
    },
  };
  const row = {
    id: requestId,
    title: "Barres d’outils",
    author_id: "a",
    revision: 1,
    version: 1,
    channel: "architecture",
    cancelled_at: null,
    accept_actor: "a",
    accepted_at: new Date(),
    accept: entries[3]?.data,
    draft_version: 1,
    draft,
  };
  const item = (shown: boolean) =>
    referenceItem(client as never, projectId, "a", row as never, shown);
  expect(await item(true)).toMatchObject({
    withoutIndependentReview: true,
    convention: { scope: "Barres d’outils" },
  });
  expect("withoutIndependentReview" in (await item(false))).toBe(false);
});
