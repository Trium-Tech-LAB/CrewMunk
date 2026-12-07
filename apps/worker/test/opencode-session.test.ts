import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const workerEntry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const attemptId = "26083cf2-02df-447c-9e6e-91a59c5fc6e9";
const capsuleId = "61ba7391-033e-44df-9d09-4a205eedf08c";
const password = "test-control-password-never-visible";
const title = "Titre privé de la tentative de recette";
const kind = "opencode-session-control";
const recipeNamespace = "/_crewmunk/e4-synthetic/v1";

type Input = {
  authorization: string;
  stateDir: string;
  attemptId: string;
  capsuleId: string;
  origin: string;
  password: string;
  title: string;
};

function worker(
  input: object | string,
  options?: {
    command?: string;
    preload?: string;
    stop?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    flags?: string[];
  },
) {
  const { command = "opencode-session", preload, stop, env = {}, flags = [] } = options ?? {};
  const testFlags = preload
    ? [
        "--import",
        `data:text/javascript,${encodeURIComponent(`process.execArgv.length = 0;\n${preload}`)}`,
      ]
    : [];
  return new Promise<{ code: number | null; stdout: string; stderr: string; value: unknown }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [...flags, ...testFlags, workerEntry, command], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.stdin.once("error", reject);
      const interrupt = () => child.kill("SIGTERM");
      stop?.addEventListener("abort", interrupt, { once: true });
      child.once("close", (code) => {
        stop?.removeEventListener("abort", interrupt);
        try {
          resolve({ code, stdout, stderr, value: JSON.parse(stdout) });
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
    },
  );
}

async function fixture(
  mode: "lose" | "hold" | "reply",
  run: (x: {
    input: Input;
    operations: string[];
    createdId: () => string | undefined;
    closed: () => boolean;
    createdBody: () => Session | undefined;
  }) => Promise<void>,
  reply: (session: Session, operation: "create" | "read") => Session = (session) => session,
  transcript?: (session: Session) => unknown,
  recipe?: {
    profile: (session: Session) => unknown;
    post: (
      body: unknown,
      response: ServerResponse,
      stateDir: string,
      session: Session,
    ) => Promise<void>;
  },
) {
  const stateDir = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-worker-test-"));
  const operations: string[] = [];
  let session: Session | undefined;
  let creationClosed = false;
  const server = createServer(async (request, response) => {
    operations.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url === "/api/session") {
      const chunks: Buffer[] = [];
      for await (const part of request) chunks.push(Buffer.from(part));
      session = JSON.parse(Buffer.concat(chunks).toString());
      response.once("close", () => {
        creationClosed = true;
      });
      if (mode === "lose") response.destroy();
      if (mode === "reply" && session)
        response.end(JSON.stringify({ data: reply(session, "create") }));
      return;
    }
    if (request.method === "GET" && session && request.url === `/api/session/${session.id}`) {
      response.end(JSON.stringify({ data: reply(session, "read") }));
      return;
    }
    if (recipe && session) {
      const path = `${recipeNamespace}/api/session/${session.id}`;
      if (request.method === "GET" && request.url === `${path}/profile`) {
        response.end(JSON.stringify({ data: recipe.profile(session) }));
        return;
      }
      if (request.method === "POST" && request.url === `${path}/prompt`) {
        const chunks: Buffer[] = [];
        for await (const part of request) chunks.push(Buffer.from(part));
        await recipe.post(
          JSON.parse(Buffer.concat(chunks).toString()),
          response,
          stateDir,
          session,
        );
        return;
      }
    }
    if (
      transcript &&
      request.method === "GET" &&
      session &&
      // The witness reads 20 messages, a real task 64 (R2).
      (request.url === `/api/session/${session.id}/message?order=asc&limit=20` ||
        request.url === `/api/session/${session.id}/message?order=asc&limit=64`)
    ) {
      const page = transcript(session);
      response.end(
        JSON.stringify(
          Array.isArray(page)
            ? {
                data: page,
                cursor: page.length
                  ? { previous: "opaque-first", next: "opaque-last" }
                  : { previous: null, next: null },
              }
            : page,
        ),
      );
      return;
    }
    response.writeHead(500).end(JSON.stringify({ error: "Opération inattendue" }));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    await run({
      input: {
        authorization: "e4-local-session-control/v1",
        stateDir,
        attemptId,
        capsuleId,
        origin: `http://127.0.0.1:${port}`,
        password,
        title,
      },
      operations,
      createdId: () => session?.id,
      closed: () => creationClosed,
      createdBody: () => session,
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(stateDir, { recursive: true, force: true });
  }
}

type Session = {
  id: string;
  title: string;
  location: { directory: string };
  permissions?: unknown;
};

const scope = { kind, attemptId, capsuleId };
const otherCapsuleId = "61ba7391-033e-44df-9d09-4a205eedf08d";

const policy = "witness-edit-v1";
const rules = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "edit", resource: "witness.py", effect: "allow" },
];
const scopedInput = (input: Input) => ({
  ...input,
  authorization: "e4-local-scoped-session-control/v1",
  policy,
});

const promptFor = (sessionId: string) =>
  `msg_${createHash("sha256")
    .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
    .digest("hex")
    .slice(0, 24)}`;
const observationInput = (input: Input, sessionId: string) => ({
  ...scopedInput(input),
  authorization: "e4-local-scoped-execution-observation/v1",
  sessionId,
  promptId: promptFor(sessionId),
});
const observe = (input: object | string) => worker(input, { command: "opencode-observe" });
const dispatch = (input: Input, sessionId: string) =>
  worker(
    { ...observationInput(input, sessionId), authorization: "e4-local-synthetic-prompt/v1" },
    { command: "opencode-dispatch-recipe" },
  );
const dispatchKind = { ...scope, kind: "opencode-prompt-dispatch-recipe" };
const recipeProfile = (session: Session) => ({
  profile: "crewmunk-local-wire-fixture/v1",
  sessionID: session.id,
});
const fixedText = "CREWMUNK_WIRE_PUBLIC_INPUT";
const dispatchFile = `opencode-prompt-${attemptId}.json`;
const observedKind = { ...scope, kind: "opencode-execution-observation" };
const privateText = "Texte de transcript jamais projeté";
const created = "2026-11-18T00:00:00.000Z";
const completed = "2026-11-18T00:00:01.000Z";
const terminalTranscript = (session: Session) => [
  { type: "user", id: promptFor(session.id), text: privateText, time: { created } },
  {
    type: "assistant",
    id: "msg_assistant",
    content: [{ type: "text", text: privateText }],
    time: { created, completed },
    finish: "stop",
  },
  { type: "idle", id: "msg_idle", time: { created: completed }, outcome: "succeeded" },
];

test("le vrai worker scelle une seule émission de recette et reprend en GET après réponse perdue", async () => {
  let admitted = false;
  let sealed: Buffer | undefined;
  let submitted: unknown;
  let mode: number | undefined;
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const promptId = promptFor(sessionId);
      const path = `/api/session/${sessionId}`;
      const result = await dispatch(input, sessionId);
      expect(result.code).toBe(0);
      expect(result.value).toEqual({
        ...dispatchKind,
        observation: {
          operation: "dispatch",
          policy,
          sessionId,
          promptId,
          outcome: "unknown",
          reason: "transport",
        },
      });
      expect(submitted).toEqual({ id: promptId, text: fixedText });
      expect(mode).toBe(0o600);
      expect(sealed).toBeDefined();
      expect(sealed?.includes(fixedText)).toBe(false);
      expect(sealed?.includes(password)).toBe(false);

      const next = await dispatch(input, sessionId);
      expect(next.code).toBe(0);
      expect(next.value).toEqual({
        ...dispatchKind,
        observation: {
          operation: "observe",
          policy,
          sessionId,
          promptId,
          outcome: "terminal",
          terminal: "succeeded",
        },
      });
      expect(next.stderr).toBe("");
      expect(next.stdout.includes(fixedText) || next.stdout.includes(privateText)).toBe(false);
      expect(await readFile(join(input.stateDir, dispatchFile))).toEqual(sealed);
      expect(operations).toEqual([
        "POST /api/session",
        `GET ${path}`,
        `GET ${recipeNamespace}${path}/profile`,
        `POST ${recipeNamespace}${path}/prompt`,
        `GET ${path}`,
        `GET ${path}/message?order=asc&limit=20`,
      ]);
    },
    undefined,
    (session) => (admitted ? terminalTranscript(session) : []),
    {
      profile: recipeProfile,
      async post(body, response, stateDir) {
        submitted = body;
        const file = join(stateDir, dispatchFile);
        sealed = await readFile(file).catch(() => undefined);
        mode = sealed ? (await lstat(file)).mode & 0o777 : undefined;
        admitted = true;
        response.destroy();
      },
    },
  );
});

test("un concurrent ne poste pas lorsque le premier prompt reste sans réponse", async () => {
  let reached: () => void = () => {};
  const requestHeld = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release: () => void = () => {};
  const finish = new Promise<void>((resolve) => {
    release = resolve;
  });
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const path = `/api/session/${sessionId}`;
      const first = dispatch(input, sessionId);
      try {
        const reachedBeforeExit = await Promise.race([
          requestHeld.then(() => true),
          first.then(() => false),
        ]);
        expect(reachedBeforeExit).toBe(true);
        expect((await dispatch(input, sessionId)).value).toMatchObject({
          ...dispatchKind,
          observation: { operation: "observe", outcome: "absent" },
        });
      } finally {
        release();
        const result = await first;
        expect(result.value).toMatchObject({
          ...dispatchKind,
          observation: { operation: "dispatch", outcome: "admitted" },
        });
      }
      expect(operations).toEqual([
        "POST /api/session",
        `GET ${path}`,
        `GET ${recipeNamespace}${path}/profile`,
        `POST ${recipeNamespace}${path}/prompt`,
        `GET ${path}`,
        `GET ${path}/message?order=asc&limit=20`,
      ]);
    },
    undefined,
    () => [],
    {
      profile: recipeProfile,
      async post(body, response, _, session) {
        reached();
        await finish;
        const { id, text } = body as { id: string; text: string };
        response.end(
          JSON.stringify({
            data: { id, sessionID: session.id, type: "user", payload: { text }, time: { created } },
          }),
        );
      },
    },
  );
});

test("une capsule élargie ou un pont différent ne peut émettre le prompt", async () => {
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const bound = {
        ...observationInput(input, sessionId),
        authorization: "e4-local-synthetic-prompt/v1",
      };
      for (const wrong of [
        { ...bound, text: "Texte arbitraire" },
        { ...bound, origin: "https://example.invalid" },
        { ...bound, origin: `${input.origin}/forward` },
        { ...bound, promptId: promptFor(`ses_${otherCapsuleId}`) },
        observationInput(input, sessionId),
      ]) {
        expect(await worker(wrong, { command: "opencode-dispatch-recipe" })).toMatchObject({
          code: 1,
          value: { kind: dispatchKind.kind, observation: { outcome: "refused" } },
        });
      }
      expect(operations).toEqual(["POST /api/session"]);
      expect((await dispatch(input, sessionId)).value).toMatchObject({
        ...dispatchKind,
        observation: { operation: "dispatch", outcome: "unknown", reason: "invalid-response" },
      });
      expect(operations).toEqual([
        "POST /api/session",
        `GET /api/session/${sessionId}`,
        `GET ${recipeNamespace}/api/session/${sessionId}/profile`,
      ]);
      expect(await readdir(input.stateDir)).toEqual([`opencode-${attemptId}.json`]);
    },
    undefined,
    undefined,
    {
      profile: (session) => ({ ...recipeProfile(session), baseURL: "https://example.invalid" }),
      async post(_body, response) {
        response.writeHead(500).end();
      },
    },
  );
});

test("le vrai worker relit en GET une issue de la session scellée sans divulguer le transcript", async () => {
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const expected = observationInput(input, sessionId);
      const file = join(input.stateDir, `opencode-${attemptId}.json`);
      const before = await readFile(file);
      const result = await observe(expected);
      expect(result.code).toBe(0);
      expect(result.value).toEqual({
        ...observedKind,
        observation: {
          operation: "observe",
          policy,
          sessionId,
          promptId: expected.promptId,
          outcome: "terminal",
          terminal: "succeeded",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.stdout.includes(privateText) || result.stdout.includes(password)).toBe(false);
      expect(await readFile(file)).toEqual(before);
      expect(await readdir(input.stateDir)).toEqual([`opencode-${attemptId}.json`]);
      expect(operations).toEqual([
        "POST /api/session",
        `GET /api/session/${sessionId}`,
        `GET /api/session/${sessionId}/message?order=asc&limit=20`,
      ]);
    },
    undefined,
    terminalTranscript,
  );
});

test("la relecture distingue absence, attente, échec, interruption et protocole ambigu", async () => {
  type Transcript = (session: Session) => unknown;
  const matrix: { replay: Transcript; projection: object }[] = [
    { replay: () => [], projection: { outcome: "absent" } },
    { replay: (s) => terminalTranscript(s).slice(0, -1), projection: { outcome: "pending" } },
    {
      replay: (s) => [
        ...terminalTranscript(s).slice(0, -1),
        { ...terminalTranscript(s)[2], outcome: "failed", error: privateText },
      ],
      projection: { outcome: "terminal", terminal: "failed" },
    },
    {
      replay: (s) => [
        terminalTranscript(s)[0],
        { ...terminalTranscript(s)[2], outcome: "interrupted", error: privateText },
      ],
      projection: { outcome: "terminal", terminal: "interrupted" },
    },
    ...(
      [
        (s) => [
          { ...terminalTranscript(s)[0], id: promptFor(`ses_${otherCapsuleId}`) },
          ...terminalTranscript(s).slice(1),
        ],
        (s) => [
          { ...terminalTranscript(s)[0], sessionID: "ses_foreign" },
          ...terminalTranscript(s).slice(1),
        ],
        (s) => [...terminalTranscript(s), ...terminalTranscript(s)],
        (s) => [terminalTranscript(s)[0], terminalTranscript(s)[2]],
        (s) => [
          ...terminalTranscript(s).slice(0, -1),
          { ...terminalTranscript(s)[2], outcome: "success" },
        ],
        (s) => [
          ...terminalTranscript(s).slice(0, -1),
          { ...terminalTranscript(s)[2], error: privateText },
        ],
        (s) => [
          terminalTranscript(s)[0],
          { ...terminalTranscript(s)[1], id: undefined },
          terminalTranscript(s)[2],
        ],
        (s) => [
          ...terminalTranscript(s).slice(0, -1),
          { ...terminalTranscript(s)[2], id: "msg_assistant" },
        ],
        (s) => [
          ...terminalTranscript(s).slice(0, -1),
          { ...terminalTranscript(s)[2], time: undefined },
        ],
        (s) => terminalTranscript(s).reverse(),
        (s) => Array.from({ length: 20 }, () => terminalTranscript(s)[0]),
        (s) => ({ messages: terminalTranscript(s) }),
        (s) => ({ data: terminalTranscript(s) }),
        () => ({ data: [], cursor: { next: "opaque-surplus" } }),
      ] satisfies Transcript[]
    ).map((replay) => ({
      replay,
      projection: { outcome: "unknown", reason: "invalid-response" },
    })),
    {
      replay: () => [{ type: "user", text: "x".repeat(65_536) }],
      projection: { outcome: "unknown", reason: "response-limit" },
    },
  ];
  let current: Transcript = () => [];
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const expected = observationInput(input, sessionId);
      for (const { replay, projection } of matrix) {
        current = replay;
        const result = await observe(expected);
        expect(result.code).toBe(0);
        expect(result.value).toEqual({
          ...observedKind,
          observation: {
            operation: "observe",
            policy,
            sessionId,
            promptId: expected.promptId,
            ...projection,
          },
        });
        expect(result.stdout.includes(privateText)).toBe(false);
      }
      expect(operations).toEqual([
        "POST /api/session",
        ...matrix.flatMap(() => [
          `GET /api/session/${sessionId}`,
          `GET /api/session/${sessionId}/message?order=asc&limit=20`,
        ]),
      ]);
    },
    undefined,
    (session) => current(session),
  );
});

test("la commande de relecture refuse un marqueur absent, historique ou substitué avant HTTP", async () => {
  await fixture("reply", async ({ input, operations, createdId }) => {
    const suppliedId = `ses_${otherCapsuleId}`;
    expect(await observe(observationInput(input, suppliedId))).toMatchObject({
      code: 1,
      value: { ...observedKind, observation: { outcome: "refused", reason: "state-unavailable" } },
    });
    expect(await readdir(input.stateDir)).toEqual([]);
    expect(operations).toEqual([]);
    expect((await worker(input)).code).toBe(0);
    const sessionId = createdId();
    if (!sessionId) throw new Error("Session témoin absente.");
    expect(await observe(observationInput(input, sessionId))).toMatchObject({
      code: 1,
      value: { ...observedKind, observation: { outcome: "refused", reason: "state-conflict" } },
    });
    expect(operations).toEqual(["POST /api/session"]);
  });
  await fixture("reply", async ({ input, operations, createdId }) => {
    expect((await worker(scopedInput(input))).code).toBe(0);
    const sessionId = createdId();
    if (!sessionId) throw new Error("Session témoin absente.");
    const foreignId = `ses_${otherCapsuleId}`;
    const exact = observationInput(input, sessionId);
    for (const altered of [
      observationInput(input, foreignId),
      { ...exact, promptId: promptFor(foreignId) },
      { ...exact, capsuleId: otherCapsuleId },
    ]) {
      expect(await observe(altered)).toMatchObject({
        code: 1,
        value: {
          ...observedKind,
          capsuleId: altered.capsuleId,
          observation: { outcome: "refused", reason: "state-conflict" },
        },
      });
    }
    expect(operations).toEqual(["POST /api/session"]);
  });
});

test("une session aux permissions modifiées ferme la relecture avant le transcript", async () => {
  await fixture(
    "reply",
    async ({ input, operations, createdId }) => {
      expect((await worker(scopedInput(input))).code).toBe(0);
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session témoin absente.");
      const exact = observationInput(input, sessionId);
      expect(await observe(exact)).toMatchObject({
        code: 0,
        value: {
          ...observedKind,
          observation: {
            operation: "observe",
            policy,
            sessionId,
            promptId: exact.promptId,
            outcome: "unknown",
            reason: "invalid-response",
          },
        },
      });
      expect(operations).toEqual(["POST /api/session", `GET /api/session/${sessionId}`]);
    },
    (session, operation) =>
      operation === "read" ? { ...session, permissions: undefined } : session,
    terminalTranscript,
  );
});

test("le vrai worker ancre le périmètre de session en création et en relecture", async () => {
  await fixture("reply", async ({ input, operations, createdId, createdBody }) => {
    const scoped = scopedInput(input);
    const scopedOperation = (operation: string) => ({
      operation,
      policy,
      outcome: "present",
      session: { id: createdId(), directory: "/state/work" },
    });
    const first = await worker(scoped);
    expect(first.code).toBe(0);
    expect(first.value).toEqual({ ...scope, observation: scopedOperation("create") });
    expect(createdBody()).toEqual({
      id: createdId(),
      title,
      location: { directory: "/state/work" },
      permissions: rules,
    });
    const file = join(input.stateDir, `opencode-${attemptId}.json`);
    const intent = await readFile(file, "utf8");
    const format = "crewmunk-opencode-intention/v2";
    const parameters = [
      format,
      attemptId,
      capsuleId,
      createdId(),
      "/state/work",
      input.origin,
      title,
      { id: policy, permissions: rules },
    ];
    expect(intent).toBe(
      JSON.stringify({
        format,
        attemptId,
        sessionId: createdId(),
        parametersSha256: createHash("sha256").update(JSON.stringify(parameters)).digest("hex"),
      }),
    );
    expect(intent.includes(password) || intent.includes(title)).toBe(false);
    expect(await worker(input)).toMatchObject({
      code: 1,
      value: { ...scope, observation: { outcome: "refused", reason: "state-conflict" } },
    });
    expect((await worker(scoped)).value).toEqual({
      ...scope,
      observation: scopedOperation("read"),
    });
    expect(await readFile(file, "utf8")).toBe(intent);
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${createdId()}`]);
  });
});

test.each([
  ["absentes", undefined],
  ["élargies", [...rules, { action: "edit", resource: "*", effect: "allow" }]],
  ["réordonnées", [...rules].reverse()],
  ["étendues", [rules[0], { ...rules[1], note: "champ non prévu" }]],
])(
  "les permissions %s donnent une issue inconnue sur POST puis GET sans recréation",
  async (_, permissions) => {
    await fixture(
      "reply",
      async ({ input, operations, createdId }) => {
        const scoped = scopedInput(input);
        const file = join(input.stateDir, `opencode-${attemptId}.json`);
        const first = await worker(scoped);
        expect(first).toMatchObject({
          code: 0,
          value: {
            ...scope,
            observation: {
              operation: "create",
              policy,
              outcome: "unknown",
              reason: "invalid-response",
            },
          },
        });
        const intent = await readFile(file);
        expect(await worker(scoped)).toMatchObject({
          code: 0,
          value: {
            ...scope,
            observation: {
              operation: "read",
              policy,
              outcome: "unknown",
              reason: "invalid-response",
            },
          },
        });
        expect(await readFile(file)).toEqual(intent);
        expect(operations).toEqual(["POST /api/session", `GET /api/session/${createdId()}`]);
      },
      (session) => ({ ...session, permissions }),
    );
  },
);

test("une réponse de création perdue n’autorise aucun repli si la relecture perd le périmètre", async () => {
  await fixture(
    "lose",
    async ({ input, operations, createdId }) => {
      const scoped = scopedInput(input);
      expect(await worker(scoped)).toMatchObject({
        code: 0,
        value: {
          ...scope,
          observation: { operation: "create", policy, outcome: "unknown", reason: "transport" },
        },
      });
      expect(await worker(scoped)).toMatchObject({
        code: 0,
        value: {
          ...scope,
          observation: {
            operation: "read",
            policy,
            outcome: "unknown",
            reason: "invalid-response",
          },
        },
      });
      expect(operations).toEqual(["POST /api/session", `GET /api/session/${createdId()}`]);
    },
    (session) => ({ ...session, permissions: undefined }),
  );
});

test("une intention historique garde son format et refuse une montée implicite de périmètre", async () => {
  await fixture("reply", async ({ input, operations, createdId }) => {
    expect((await worker(input)).code).toBe(0);
    const file = join(input.stateDir, `opencode-${attemptId}.json`);
    const intent = await readFile(file, "utf8");
    expect(JSON.parse(intent)).toMatchObject({ format: "crewmunk-opencode-intention/v1" });
    expect(await worker(scopedInput(input))).toMatchObject({
      code: 1,
      value: { ...scope, observation: { outcome: "refused", reason: "state-conflict" } },
    });
    expect((await worker(input)).value).toEqual({
      ...scope,
      observation: {
        operation: "read",
        outcome: "present",
        session: { id: createdId(), directory: "/state/work" },
      },
    });
    expect(await readFile(file, "utf8")).toBe(intent);
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${createdId()}`]);
  });
});

test("le protocole à périmètre refuse règles libres, clés dupliquées et extension", async () => {
  await fixture("reply", async ({ input, operations }) => {
    const scoped = scopedInput(input);
    for (const payload of [
      { ...scoped, policy: rules },
      { ...scoped, policy: "unknown" },
      { ...scoped, path: "witness.py" },
      JSON.stringify(scoped).replace('"policy":', '"policy":"other","policy":'),
    ]) {
      expect(await worker(payload)).toMatchObject({
        code: 1,
        value: { kind, observation: { outcome: "refused", reason: "invalid-input" } },
      });
    }
    expect(operations).toEqual([]);
    expect(await readdir(input.stateDir)).toEqual([]);
  });
});

test("le vrai worker réinvoque le vrai broker et relit la même session après réponse perdue", async () => {
  await fixture("lose", async ({ input, operations, createdId }) => {
    const initial = await worker(input);
    expect(initial).toMatchObject({
      code: 0,
      stderr: "",
      value: {
        ...scope,
        observation: { operation: "create", outcome: "unknown", reason: "transport" },
      },
    });
    const id = createdId();
    expect(id).toMatch(/^ses_[a-f0-9-]{36}$/);
    expect(await worker({ ...input, capsuleId: otherCapsuleId })).toMatchObject({
      code: 1,
      stderr: "",
      value: {
        ...scope,
        capsuleId: otherCapsuleId,
        observation: { outcome: "refused", reason: "state-conflict" },
      },
    });
    const resumed = await worker(input);
    expect(resumed).toMatchObject({
      code: 0,
      stderr: "",
      value: {
        ...scope,
        observation: {
          operation: "read",
          outcome: "present",
          session: { id, directory: "/state/work" },
        },
      },
    });
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${id}`]);
    expect(initial.stdout + resumed.stdout).not.toContain(password);
    expect(initial.stdout + resumed.stdout).not.toContain(title);
  });
});

test("une autorisation absente ou un champ supplémentaire échoue avant création d’état", async () => {
  await fixture("lose", async ({ input, operations }) => {
    for (const payload of [
      { ...input, authorization: "" },
      { ...input, prompt: "hors contrat" },
    ]) {
      expect(await worker(payload)).toMatchObject({
        code: 1,
        value: { kind, observation: { outcome: "refused", reason: "invalid-input" } },
      });
    }
    expect(operations).toEqual([]);
    expect(await readdir(input.stateDir)).toEqual([]);
  });
});

test("les diagnostics et options Node sont refusés avant la lecture de la trame privée", async () => {
  await fixture("lose", async ({ input, operations }) => {
    // Place the credential near the start so a Node stream buffer dump can expose it in full.
    const { password: credential, ...fields } = input;
    const payload = { password: credential, ...fields };
    const escaped = Array.from(Buffer.from(credential), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(" ");
    for (const options of [
      { env: { NODE_DEBUG: "stream" } },
      { env: { NODE_OPTIONS: "--trace-warnings" } },
      { flags: ["--trace-warnings"] },
    ]) {
      const result = await worker(payload, options);
      expect((result.stdout + result.stderr).includes(credential)).toBe(false);
      expect((result.stdout + result.stderr).includes(escaped)).toBe(false);
      expect(result).toMatchObject({
        code: 1,
        value: { kind, observation: { outcome: "refused", reason: "invalid-input" } },
      });
    }
    expect(operations).toEqual([]);
    expect(await readdir(input.stateDir)).toEqual([]);
  });
});

test("un délai ferme le broker possédé et une reprise fait seulement GET", async () => {
  await fixture("hold", async ({ input, operations, createdId, closed }) => {
    const shortenTimer = [
      "const native = globalThis.setTimeout;",
      "globalThis.setTimeout = (action, wait, ...args) => native(action, wait === 15000 ? 500 : wait, ...args);",
    ].join("\n");
    expect(await worker(input, { preload: shortenTimer })).toMatchObject({
      code: 1,
      value: { ...scope, observation: { outcome: "unknown", reason: "broker-timeout" } },
    });
    await expect.poll(closed).toBe(true);
    const id = createdId();
    expect((await worker(input)).value).toMatchObject({
      ...scope,
      observation: { operation: "read", outcome: "present", session: { id } },
    });
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${id}`]);
  });
});

test("l'arrêt du worker ferme le broker et conserve le contexte pour la relecture", async () => {
  await fixture("hold", async ({ input, operations, createdId, closed }) => {
    const stop = new AbortController();
    const initial = worker(input, { stop: stop.signal });
    try {
      await expect.poll(createdId).toMatch(/^ses_[a-f0-9-]{36}$/);
    } finally {
      stop.abort();
    }
    expect(await initial).toMatchObject({
      code: 1,
      stderr: "",
      value: { ...scope, observation: { outcome: "unknown", reason: "broker-interrupted" } },
    });
    await expect.poll(closed).toBe(true);
    const id = createdId();
    expect((await worker(input)).value).toMatchObject({
      ...scope,
      observation: { operation: "read", outcome: "present", session: { id } },
    });
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${id}`]);
  });
});

test("le worker transmet un stdin privé et rejette le bruit ou le dépassement du broker", async () => {
  await fixture("lose", async ({ input, operations }) => {
    for (const [script, expected] of [
      [
        'process.stdout.write(JSON.stringify({operation:"read",outcome:"missing",untrusted:"fixture"}))',
        "broker-invalid-response",
      ],
      [
        'process.stderr.write("texte à ne pas exposer");process.stdout.write("x".repeat(8192));',
        "broker-output-limit",
      ],
    ] as const) {
      const preload = [
        "import cp from 'node:child_process';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "const spawn = cp.spawn;",
        "cp.spawn = (cmd, args, options) => {",
        "  if (cmd !== process.execPath || !args[0].endsWith('/runner-broker/dist/main.js') || args[1] !== 'opencode-session' || Object.keys(options.env).length)",
        "    throw new Error('contrat de lancement inattendu');",
        `  return spawn(cmd, ["--eval", ${JSON.stringify(script)}], options);`,
        "};",
        "syncBuiltinESMExports();",
      ].join("\n");
      const result = await worker(input, { preload });
      expect(result).toMatchObject({
        code: 1,
        stderr: "",
        value: { ...scope, observation: { outcome: "unknown", reason: expected } },
      });
      expect(result.stdout.length).toBeLessThan(512);
      expect(result.stdout).not.toContain("texte à ne pas exposer");
    }
    expect(operations).toEqual([]);
    expect(await readdir(input.stateDir)).toEqual([]);
  });
});

// R2 (E9_PATH_PLAN.md 2.2): the worker takes the real-task policy through the same accept path as
// the witness, hands it to the broker unchanged and reads a whole 18-call run.
test("le worker transmet la politique de tâche réelle et relit un run de 18 appels", async () => {
  const realTask = "real-task-edit-v1";
  const realRules = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "**", effect: "allow" },
    { action: "edit", resource: "**", effect: "allow" },
    { action: "edit", resource: ".git/**", effect: "deny" },
    { action: "edit", resource: ".github/**", effect: "deny" },
  ];
  const eighteenCalls = (session: Session) => [
    { type: "user", id: promptFor(session.id), text: privateText, time: { created } },
    ...Array.from({ length: 18 }, (_, n) => ({
      type: "assistant",
      id: `msg_step_${n}`,
      content: [{ type: "text", text: privateText }],
      time: { created, completed },
      finish: n === 17 ? "stop" : "tool-calls",
    })),
    { type: "idle", id: "msg_idle", time: { created: completed }, outcome: "succeeded" },
  ];
  await fixture(
    "reply",
    async ({ input, operations, createdId, createdBody }) => {
      const first = await worker({ ...scopedInput(input), policy: realTask });
      const sessionId = createdId();
      if (!sessionId) throw new Error("Session de tâche réelle absente.");
      expect(first.value).toEqual({
        ...scope,
        observation: {
          operation: "create",
          policy: realTask,
          outcome: "present",
          session: { id: sessionId, directory: "/state/work" },
        },
      });
      expect(createdBody()?.permissions).toEqual(realRules);
      const expected = { ...observationInput(input, sessionId), policy: realTask };
      const result = await observe(expected);
      expect(result.value).toEqual({
        ...observedKind,
        observation: {
          operation: "observe",
          policy: realTask,
          sessionId,
          promptId: expected.promptId,
          outcome: "terminal",
          terminal: "succeeded",
        },
      });
      expect(result.stdout.includes(privateText)).toBe(false);
      expect(operations).toEqual([
        "POST /api/session",
        `GET /api/session/${sessionId}`,
        `GET /api/session/${sessionId}/message?order=asc&limit=64`,
      ]);
      // The witness policy cannot observe the same run: its own rules and its 20-message read.
      expect((await observe(observationInput(input, sessionId))).code).toBe(1);
    },
    undefined,
    eighteenCalls,
  );
});
