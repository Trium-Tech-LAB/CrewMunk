import Fastify, { type FastifyRequest } from "fastify";
import { expect, test, vi } from "vitest";
import { E1Error } from "../src/access.js";
import { registerE6Stream } from "../src/e6-stream.js";
import type { ApplicationServices } from "../src/services.js";

const project = "project-of-the-fixture";
const revisionFrame = 'id: 7\nevent: revision\ndata: {"revision":"7"}';
const presenceFrame = (count: number) => `event: presence\ndata: {"count":${count}}`;
type FrameWrite = { attempt: string; frame: string; underLock: boolean };

async function runStreamFixture(
  run: (fixture: {
    open: (actor: string, projectId?: string, cursor?: string) => ReturnType<typeof openStream>;
    query: ReturnType<typeof vi.fn>;
    transaction: ReturnType<typeof vi.fn>;
    revoked: Set<string>;
    signedOut: Set<string>;
    failedCommit: Set<string>;
    backpressure: Set<string>;
    closed: Set<string>;
    writes: FrameWrite[];
  }) => Promise<void>,
  localGallery = true,
) {
  const app = Fastify({ forceCloseConnections: true });
  const revoked = new Set<string>();
  const signedOut = new Set<string>();
  const failedCommit = new Set<string>();
  const backpressure = new Set<string>();
  const closed = new Set<string>();
  const writes: FrameWrite[] = [];
  const locked = new Set<FastifyRequest>();
  const query = vi.fn(async () => ({ rows: [{ revision: "7" }] }));
  const pool = { query };
  const transaction = vi.fn(
    async (request: FastifyRequest, _project: string, read: (client: typeof pool) => unknown) => {
      locked.add(request);
      try {
        const result = await read(pool);
        if (failedCommit.has(String(request.headers["fixture-attempt"]))) {
          throw new Error("Fixture authority transaction failed");
        }
        return result;
      } finally {
        locked.delete(request);
      }
    },
  );
  app.addHook("onRequest", async (request, { raw }) => {
    const attempt = String(request.headers["fixture-attempt"]);
    const write = raw.write;
    raw.write = function (...args: unknown[]) {
      const [frame] = args;
      if (typeof frame === "string")
        writes.push({ attempt, frame, underLock: locked.has(request) });
      const writable: boolean = Reflect.apply(write, this, args);
      return backpressure.has(attempt) ? false : writable;
    };
    raw.once("close", () => closed.add(attempt));
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof E1Error && error.code === "NOT_FOUND") return reply.code(404).send();
    throw error;
  });
  registerE6Stream(
    app,
    {
      pool,
      access: {
        gate: () => async () => {},
        identity: (request: FastifyRequest) => ({ user: { id: request.headers["fixture-actor"] } }),
        transaction,
        requireCurrentSession: async (_client: unknown, { user }: { user: { id: string } }) => {
          if (signedOut.has(user.id)) throw new E1Error("UNAUTHENTICATED");
        },
        projectFor: async (_client: unknown, actor: string) => {
          if (revoked.has(actor)) throw new E1Error("NOT_FOUND");
        },
      },
    } as unknown as ApplicationServices,
    localGallery ? project : undefined,
  );
  const controller = new AbortController();
  let connection = 0;
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    await run({
      open: (actor, projectId, cursor) =>
        openStream(origin, actor, ++connection, controller.signal, projectId, cursor),
      query,
      transaction,
      revoked,
      signedOut,
      failedCommit,
      backpressure,
      closed,
      writes,
    });
  } finally {
    try {
      await app.close();
    } finally {
      controller.abort();
    }
  }
}

async function openStream(
  origin: string,
  actor: string,
  attempt: number,
  fixture: AbortSignal,
  projectId = project,
  cursor?: string,
) {
  const response = await fetch(`${origin}/api/e6/projects/${projectId}/stream`, {
    headers: {
      connection: "close",
      "fixture-actor": actor,
      "fixture-attempt": String(attempt),
      ...(cursor === undefined ? {} : { "last-event-id": cursor }),
    },
    signal: AbortSignal.any([fixture, AbortSignal.timeout(2400)]),
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    status: response.status,
    attempt: String(attempt),
    close: () => reader?.cancel(),
    async frame() {
      while (!buffered.includes("\n\n")) {
        const entry = await reader?.read();
        if (!entry || entry.done) return null;
        buffered += decoder.decode(entry.value, { stream: true });
      }
      const end = buffered.indexOf("\n\n");
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      return frame;
    },
  };
}

test("la présence E6 distingue les personnes et suit le retrait d’accès", async () => {
  await runStreamFixture(async ({ open, revoked }) => {
    const a = await open("a");
    expect(await a.frame()).toBe(revisionFrame);
    expect(await a.frame()).toBe(presenceFrame(1));
    const secondTab = await open("a");
    expect(await secondTab.frame()).toBe(revisionFrame);
    expect(await secondTab.frame()).toBe(presenceFrame(1));

    const b = await open("b");
    expect(await b.frame()).toBe(revisionFrame);
    expect(await b.frame()).toBe(presenceFrame(2));
    expect(await a.frame()).toBe(presenceFrame(2));
    revoked.add("b");
    expect(await b.frame()).toBe("event: revoked\ndata: {}");
    expect(await b.frame()).toBeNull();
    expect(await a.frame()).toBe(presenceFrame(1));
  });
});

test("revision and presence writes share the current project authority lock", async () => {
  await runStreamFixture(async ({ open, query, writes }) => {
    const stream = await open("a");
    expect(await stream.frame()).toBe(revisionFrame);
    expect(await stream.frame()).toBe(presenceFrame(1));

    query.mockResolvedValue({ rows: [{ revision: "8" }] });
    const updated = 'id: 8\nevent: revision\ndata: {"revision":"8"}';
    expect(await stream.frame()).toBe(updated);
    expect(writes).toEqual(
      [revisionFrame, presenceFrame(1), updated].map((frame) => ({
        attempt: stream.attempt,
        frame: `${frame}\n\n`,
        underLock: true,
      })),
    );
  });
});

test("reconnect starts from current revision and a revoked reader receives no replay", async () => {
  await runStreamFixture(async ({ open, query, revoked, writes }) => {
    const stream = await open("a");
    expect(await stream.frame()).toBe(revisionFrame);
    expect(await stream.frame()).toBe(presenceFrame(1));

    revoked.add("a");
    query.mockResolvedValue({ rows: [{ revision: "9" }] });
    expect(await stream.frame()).toBe("event: revoked\ndata: {}");
    expect(await stream.frame()).toBeNull();
    const denied = await open("a", project, "7");
    expect(denied.status).toBe(404);
    expect(writes.filter(({ attempt }) => attempt === denied.attempt)).toEqual([]);

    const current = await open("b", project, "7");
    expect(await current.frame()).toBe('id: 9\nevent: revision\ndata: {"revision":"9"}');
    expect(await current.frame()).toBe(presenceFrame(1));
  });
});

test("a backpressured stream closes before writing the next frame", async () => {
  await runStreamFixture(async ({ open, writes, backpressure, closed }) => {
    backpressure.add("1");
    // Fetch may resolve or reject depending on whether the first buffered bytes reach the client.
    const response = await open("a").catch(() => undefined);
    await expect.poll(() => closed.has("1")).toBe(true);
    await response?.close();
    expect(writes.map(({ frame }) => frame.trimEnd())).toEqual([revisionFrame]);
  });
});

test("a signed-out session cannot receive a later project revision", async () => {
  await runStreamFixture(async ({ open, signedOut, query }) => {
    const stream = await open("a");
    expect(await stream.frame()).toBe(revisionFrame);
    expect(await stream.frame()).toBe(presenceFrame(1));
    signedOut.add("a");
    query.mockResolvedValue({ rows: [{ revision: "8" }] });
    expect(await stream.frame()).toBe("event: revoked\ndata: {}");
    expect(await stream.frame()).toBeNull();
  });
});

test("an authority transaction failure after response start closes and releases its slot", async () => {
  await runStreamFixture(async ({ open, failedCommit }) => {
    failedCommit.add("1");
    const failed = await open("a");
    expect(await failed.frame()).toBe(revisionFrame);
    expect(await failed.frame()).toBe(presenceFrame(1));
    expect(await failed.frame()).toBeNull();
    expect((await open("a")).status).toBe(200);
    expect((await open("a")).status).toBe(200);
  });
});

test("le flux générique lit la révision migrée et isole la présence par projet", async () => {
  const firstProject = "649dac64-609d-4cd4-a804-485f75884bc6";
  const secondProject = "4ed44df1-3441-4394-815c-4d85f593aa00";
  await runStreamFixture(async ({ open, query, transaction }) => {
    expect(query).not.toHaveBeenCalled();
    const a = await open("a", firstProject.toUpperCase());
    expect(a.status).toBe(200);
    expect(await a.frame()).toBe(revisionFrame);
    expect(await a.frame()).toBe(presenceFrame(1));

    const b = await open("b", secondProject);
    expect(b.status).toBe(200);
    expect(await b.frame()).toBe(revisionFrame);
    expect(await b.frame()).toBe(presenceFrame(1));
    const revisionQuery = expect.stringContaining("FROM public.project_live_revisions");
    expect(query).toHaveBeenCalledWith(revisionQuery, [firstProject]);
    expect(query).toHaveBeenCalledWith(revisionQuery, [secondProject]);
    expect(transaction).toHaveBeenCalledWith(
      expect.anything(),
      firstProject,
      expect.any(Function),
      "FOR SHARE",
    );
  }, false);
});

test("l’admission borne les flux par personne et au total avant le verrou projet", async () => {
  await runStreamFixture(async ({ open, transaction }) => {
    for (const actor of ["a", "a", "b", "b"]) expect((await open(actor)).status).toBe(200);
    const aRefused = await open("a");
    expect(aRefused.status).toBe(429);
    await aRefused.close();
    expect(
      transaction.mock.calls.map(([request]) => request.headers["fixture-attempt"]),
    ).not.toContain(aRefused.attempt);

    const c1 = await open("c");
    const c2 = await open("c");
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    const dRefused = await open("d");
    expect(dRefused.status).toBe(429);
    await dRefused.close();
    expect(
      transaction.mock.calls.map(([request]) => request.headers["fixture-attempt"]),
    ).not.toContain(dRefused.attempt);

    await c1.close();
    await c2.close();
    await expect
      .poll(async () => {
        const d = await open("d");
        await d.close();
        return d.status;
      })
      .toBe(200);
  });
});

test("CLR-B10 · a full project cannot saturate another project's live updates", async () => {
  const projectIds = [
    "649dac64-609d-4cd4-a804-485f75884bc6",
    "4ed44df1-3441-4394-815c-4d85f593aa00",
    "0b3a3c1e-8c37-4d3e-9a55-5f2b0f8f3c11",
    "7d0c5a9e-2f61-4b8e-8f1d-3c6a2b9e4d22",
    "a1e2f3b4-5c6d-4e7f-8a9b-0c1d2e3f4a55",
  ];
  await runStreamFixture(async ({ open }) => {
    let identity = 0;
    for (const id of projectIds.slice(0, 4))
      for (let person = 0; person < 3; person++) {
        const actor = `p${++identity}`;
        for (const _tab of [1, 2]) expect((await open(actor, id)).status).toBe(200);
      }
    const fullProject = await open("late-member", projectIds[0]);
    expect(fullProject.status).toBe(429);
    await fullProject.close();
    // At the process ceiling, a project without a stream still gets its first one.
    const first = await open("other-project", projectIds[4]);
    expect(first.status).toBe(200);
    expect(await first.frame()).toBe(revisionFrame);
    const ceiling = await open("other-member", projectIds[4]);
    expect(ceiling.status).toBe(429);
    await ceiling.close();
  }, false);
  await runStreamFixture(async ({ open }) => {
    for (const actor of ["a", "a", "b", "b", "c", "c"])
      expect((await open(actor, projectIds[0])).status).toBe(200);
    expect((await open("d", projectIds[0])).status).toBe(429);
    const other = await open("d", projectIds[1]);
    expect(other.status).toBe(200);
    expect(await other.frame()).toBe(revisionFrame);
  }, false);
});
