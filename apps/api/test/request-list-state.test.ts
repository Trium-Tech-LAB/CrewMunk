import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { prepareLocalGallery, registerLocalGallery } from "../src/local-gallery/routes.js";
import type { ApplicationServices } from "../src/services.js";
import { dto, listRequestState } from "../src/workflow/request-view.js";
import type { SnapshotStore } from "../src/workflow/storage.js";
import { registerTaskBoardRoutes } from "../src/workflow/task-board.js";

vi.mock("../src/local-gallery/preview.js", () => ({
  registerPreview: () => ({ launchPath: "/api/e5/preview/open", launch() {}, async open() {} }),
}));

// Admission and the worker decide from dto() under the request row lock; the request list and the
// task board read one lock-free snapshot (API-S5-1) through listRequestState (UI-FLOW U4) and
// taskBoardReading (TASK-KANBAN K1) alone, the only users of data.ts unlockedRequestRow.
it("UI-FLOW-U4 only the request list and the task board read a request without its row lock", async () => {
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const users = [];
  for (const file of await readdir(root, { recursive: true }))
    if (file.endsWith(".ts")) {
      const source = await readFile(path.join(root, file), "utf8");
      if (
        source.includes("listRequestState") ||
        source.includes("taskBoardReading") ||
        source.includes("unlockedRequestRow")
      )
        users.push(file);
    }
  expect(users.sort()).toEqual([
    path.join("workflow", "data.ts"),
    path.join("workflow", "request-view.ts"),
    path.join("workflow", "routes.ts"),
    path.join("workflow", "task-board.ts"),
  ]);
});

// A request whose only task waits on a business acceptance proved by the local gallery, so the
// read reaches the gallery's own request read (local-gallery/routes.ts snapshot).
async function stub() {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "crewmunk-list-state-"));
  const project = randomUUID();
  const requestId = randomUUID();
  const dependency = randomUUID();
  const at = new Date("2026-12-01T09:00:00.000Z");
  const user = (id: string) => ({ id, name: id, email: `${id}@example.test` });
  const plan = {
    revision: 1,
    request_revision: 1,
    author_id: "author",
    sha256: "a".repeat(64),
    solo_decision: false,
    created_at: at,
    payload: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "lancer",
          title: "Lancer",
          deliverable: "Un reçu",
          criteria: ["Local"],
          dependencies: [
            {
              requestId: dependency,
              planRevision: 1,
              taskKey: "accepter",
              milestone: "business_accepted",
            },
          ],
        },
      ],
    },
  };
  const sql: string[] = [];
  const client = {
    async query(text: string, values: unknown[] = []) {
      sql.push(text);
      // The board's first statement: the requests with their current title and plan.
      if (/FROM workflow_requests r\b[\s\S]*JOIN workflow_plans/.test(text))
        return {
          rowCount: 1,
          rows: [{ id: requestId, title: "Lire la liste", payload: plan.payload, updated_at: at }],
        };
      if (/FROM workflow_requests WHERE id=\$1 AND project_id=\$2/.test(text))
        return {
          rowCount: 1,
          rows: [
            {
              id: values[0],
              project_id: project,
              author_id: "author",
              source_preview_id: randomUUID(),
              revision: 1,
              version: 3,
              plan_revision: 1,
              rule_revision: 1,
              channel: "application",
              risk: "low",
              priority: 1,
              cancelled_at: null,
              updated_at: at,
            },
          ],
        };
      if (text.includes("FROM workflow_request_revisions WHERE request_id=$1 ORDER BY revision"))
        return {
          rows: [
            {
              revision: 1,
              title: "Lire la liste",
              content: { objective: "Lire", result: "Un état", criteria: ["Juste"], impacts: "" },
              file_id: randomUUID(),
              sha256: "b".repeat(64),
              byte_length: 10,
              created_at: at,
            },
          ],
        };
      if (text.includes("FROM workflow_plans")) return { rows: [plan] };
      if (text.includes("FROM workflow_decision_rules"))
        return {
          rows: [
            {
              revision: 1,
              actor_id: "manager",
              created_at: at,
              rule: {
                mode: "one_of",
                reviewerIds: ["reviewer"],
                businessReviewerIds: [],
                technicalReviewerIds: [],
                independent: true,
              },
            },
          ],
        };
      if (text.includes("FROM workflow_authority_versions"))
        return { rowCount: 1, rows: [{ generation: "1" }] };
      if (text.includes('FROM "user" WHERE id=$1'))
        return { rowCount: 1, rows: [user(String(values[0]))] };
      return { rowCount: 0, rows: [] };
    },
  };
  const services = {
    pool: { query: async () => ({ rows: [] }) },
    access: {
      gate: () => async () => {},
      identity: () => ({ user: { id: "reader" }, session: { id: "session" } }),
      // A project write lock another command holds: whoever takes it waits for good.
      transaction: () => new Promise(() => {}),
      readTransaction: (_request: unknown, action: (c: unknown) => Promise<unknown>) =>
        action(client),
      projectFor: async () => ({
        capabilities: ["project.read", "project.review_plans", "project.admit_recipe"],
      }),
    },
  } as unknown as ApplicationServices;
  const store = {
    readVerified: async () => {
      throw new Error("absent");
    },
  } as unknown as SnapshotStore;
  const app = Fastify();
  const directory = path.join(dir, "gallery");
  const fixturePath = path.join(dir, "fixture.json");
  await cp(fileURLToPath(new URL("../../../quality/e5/gallery", import.meta.url)), directory, {
    recursive: true,
  });
  await writeFile(
    fixturePath,
    JSON.stringify({
      projects: { a: project },
      identities: { a: { id: "author" }, b: { id: "reviewer" }, c: { id: "manager" } },
    }),
  );
  registerLocalGallery(
    app,
    services,
    await prepareLocalGallery({ directory, fixturePath, port: 0 }),
  );
  return { dir, app, client: client as never, services, store, sql, project, requestId };
}
async function stubbedRead(check: (read: Awaited<ReturnType<typeof stub>>) => Promise<void>) {
  const read = await stub();
  try {
    await check(read);
  } finally {
    await read.app.close();
    await rm(read.dir, { recursive: true, force: true });
  }
}

it("UI-FLOW-U4 the list's state read sends no FOR UPDATE, the gallery proof included", async () => {
  await stubbedRead(async ({ client: c, services, store, sql, project, requestId }) => {
    const listed = await listRequestState(c, store, services, project, requestId, "reader");
    const { state } = listed;
    expect(state).toBe("awaiting_decision");
    // D57: no decision yet, so nothing says approved or refused.
    expect(listed.decided).toBeUndefined();
    // The gallery read the dependency's request, then its source, both inside this read.
    expect(sql.some((text) => text.includes("FROM workflow_submission_previews"))).toBe(true);
    expect(sql.filter((text) => text.includes("FOR UPDATE"))).toEqual([]);
    // The same read through dto() locks both rows: the stub sees a lock when there is one.
    sql.length = 0;
    expect((await dto(c, store, services, project, requestId, "reader")).state).toBe(state);
    expect(sql.filter((text) => text.includes("FOR UPDATE"))).toHaveLength(2);
  });
});

// TASK-KANBAN K1: the board reads the same request, gallery proof included, in one snapshot that
// takes no project lock, so a command holding that lock never holds the board back.
it("TASK-BOARD the board read sends no FOR UPDATE and does not wait behind a held project lock", async () => {
  await stubbedRead(async ({ app, services, store, sql, project }) => {
    registerTaskBoardRoutes(app, services, store);
    const response = await Promise.race([
      app.inject({
        method: "GET",
        url: `/api/e3/projects/${project}/task-board`,
        headers: { "x-crewmunk-project-representation": "3" },
      }),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 2000)),
    ]);
    if (response === "blocked") throw new Error("TASK-BOARD a held project lock blocked the board");
    expect(response.statusCode).toBe(200);
    // The plan still waits for its decision, so its task is no card.
    expect(response.json()).toEqual({ tasks: [] });
    // The reading reached the gallery proof (the dependency's request, then its source).
    expect(sql.some((text) => text.includes("FROM workflow_submission_previews"))).toBe(true);
    expect(sql.filter((text) => text.includes("FOR UPDATE"))).toEqual([]);
  });
});
