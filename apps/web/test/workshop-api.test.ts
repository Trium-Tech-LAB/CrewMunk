import { E2ErrorMessages, canonicalJson } from "@crewmunk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { createWorkshopClient } from "../src/workshop-api";

// These cases assert the French contract texts that the French document shows.
vi.stubGlobal("document", { documentElement: { lang: "fr" } });
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("client E2 liste via URL relative, credentials et signal sans consommer dist", async () => {
  const controller = new AbortController();
  let sent: { path: string; options?: RequestInit } | undefined;
  globalThis.fetch = async (path, options) => {
    sent = { path: String(path), options };
    return Response.json({ conversations: [] });
  };
  await expect(
    createWorkshopClient("project/special", controller.signal).conversations(),
  ).resolves.toEqual({ conversations: [] });
  expect(sent?.path).toBe("/api/e2/projects/project%2Fspecial/conversations");
  expect(sent?.options?.credentials).toBe("same-origin");
  expect(sent?.options?.cache).toBe("no-store");
  expect(sent?.options?.signal).toBe(controller.signal);
  expect(sent?.options?.method).toBe("GET");
  expect(sent?.options?.body).toBeUndefined();
});

const project = "11111111-1111-4111-8111-111111111111";
const conversationId = "22222222-2222-4222-8222-222222222222";
const requestKey = "33333333-3333-4333-8333-333333333333";
const attachmentId = "44444444-4444-4444-8444-444444444444";
const timestamp = "2026-11-17T00:00:00.000Z";
const conversation = {
  id: conversationId,
  projectId: project,
  title: "Modification publique de test",
  revision: 4,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const draft = {
  revision: 2,
  objective: "Modifier le formulaire",
  result: "Résultat public",
  criteria: ["Critère public"],
  impacts: "Aucun impact réel",
  updatedAt: timestamp,
};
const message = {
  id: requestKey,
  sequence: 1,
  role: "user",
  text: "Message public",
  attemptId: null,
  provenance: null,
  createdAt: timestamp,
};
const attachment = {
  id: attachmentId,
  name: "public.md",
  mediaType: "text/markdown",
  byteLength: 5,
  sha256: "a".repeat(64),
  createdAt: timestamp,
  revoked: false,
};
const detail = {
  conversation,
  messages: [message],
  attachments: [attachment],
  draft,
  attempts: [],
  sharePackets: [],
};
const client = () => createWorkshopClient(project, new AbortController().signal);
const cases = [
  {
    name: "create",
    call: () => client().createConversation({ requestKey, title: conversation.title }),
    method: "POST",
    suffix: "/conversations",
    body: { requestKey, title: conversation.title },
    response: { conversation },
  },
  {
    name: "detail",
    call: () => client().conversation(conversationId),
    method: "GET",
    suffix: `/conversations/${conversationId}`,
    body: undefined,
    response: detail,
  },
  {
    name: "message",
    call: () =>
      client().addMessage(conversationId, { requestKey, expectedRevision: 4, text: message.text }),
    method: "POST",
    suffix: `/conversations/${conversationId}/messages`,
    body: { requestKey, expectedRevision: 4, text: message.text },
    response: { message, conversationRevision: 5 },
  },
  {
    name: "draft",
    call: () =>
      client().saveDraft(conversationId, {
        expectedRevision: 2,
        objective: draft.objective,
        result: draft.result,
        criteria: draft.criteria,
        impacts: draft.impacts,
      }),
    method: "PUT",
    suffix: `/conversations/${conversationId}/draft`,
    body: {
      expectedRevision: 2,
      objective: draft.objective,
      result: draft.result,
      criteria: draft.criteria,
      impacts: draft.impacts,
    },
    response: { draft, conversationRevision: 5 },
  },
  {
    name: "upload",
    call: () =>
      client().uploadAttachment(conversationId, {
        name: attachment.name,
        mediaType: "text/markdown",
        base64: "aGVsbG8=",
      }),
    method: "POST",
    suffix: `/conversations/${conversationId}/attachments`,
    body: { name: attachment.name, mediaType: "text/markdown", base64: "aGVsbG8=" },
    response: { attachment },
  },
  {
    name: "revoke",
    call: () => client().revokeAttachment(conversationId, attachmentId),
    method: "DELETE",
    suffix: `/conversations/${conversationId}/attachments/${attachmentId}`,
    body: undefined,
    response: { revoked: true },
  },
  {
    name: "sources",
    call: () => client().sources(),
    method: "GET",
    suffix: "/sources",
    body: undefined,
    response: { sources: [] },
  },
];
test.each(cases)(
  "T3 client $name : méthode/body/DTO exacts, transport contrôlé seulement",
  async ({ call, method, suffix, body, response }) => {
    let sent: Request | undefined;
    globalThis.fetch = async (path, options) => {
      sent = new Request(new URL(String(path), "http://127.0.0.1:4174"), options);
      return Response.json(response);
    };
    await expect(call()).resolves.toEqual(response);
    expect(sent?.url).toBe(`http://127.0.0.1:4174/api/e2/projects/${project}${suffix}`);
    expect(sent?.method).toBe(method);
    expect(sent?.headers.get("x-crewmunk-csrf")).toBe(method === "GET" ? null : "1");
    expect(sent?.headers.get("Content-Type")).toBe(body === undefined ? null : "application/json");
    if (body === undefined) expect(await sent?.text()).toBe("");
    else expect(await sent?.json()).toEqual(body);
  },
);
test("téléchargement T3 garde octets publics exacts via transport partagé", async () => {
  const bytes = new Uint8Array([65, 0xf0, 0x9f, 0x98, 0x80]);
  let sent: Request | undefined;
  globalThis.fetch = async (path, options) => {
    sent = new Request(new URL(String(path), "http://127.0.0.1:4174"), options);
    return new Response(bytes, { headers: { "content-type": "text/plain;charset=utf-8" } });
  };
  const blob = await client().downloadAttachment(conversationId, attachmentId);
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  expect(sent?.url).toBe(
    `http://127.0.0.1:4174/api/e2/projects/${project}/conversations/${conversationId}/attachments/${attachmentId}`,
  );
  expect(sent?.method).toBe("GET");
  expect(sent?.credentials).toBe("same-origin");
});
test("409 E2 contractuel garde status/code/message sans retry", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json(
      { error: { code: "CONFLICT", message: E2ErrorMessages.CONFLICT } },
      { status: 409 },
    );
  };
  await expect(client().conversations()).rejects.toMatchObject({
    status: 409,
    code: "CONFLICT",
    message: E2ErrorMessages.CONFLICT,
  });
  expect(calls).toBe(1);
});
test.each([401, 403, 404])(
  "HTTP%s E2 malformé préserve status sans exposer le corps",
  async (status) => {
    for (const response of [
      new Response("<html>PUBLIC_UNTRUSTED_BODY</html>", { status }),
      Response.json({ privateShape: "PUBLIC_UNTRUSTED_BODY" }, { status }),
    ]) {
      globalThis.fetch = async () => response;
      await expect(client().conversations()).rejects.toMatchObject({
        status,
        code: "UNAVAILABLE",
        message: "Le service local ne répond pas correctement. Réessayez.",
      });
    }
  },
);
test.each([
  { conversations: [{ ...conversation, unexpected: "public" }] },
  { conversations: [conversation], unexpected: "public" },
  { conversations: [{ ...conversation, revision: 0 }] },
])("DTO E2 non conforme refusé sans liste fantôme", async (response) => {
  globalThis.fetch = async () => Response.json(response);
  await expect(client().conversations()).rejects.toMatchObject({ status: 0, code: "UNAVAILABLE" });
});
test.each([
  { conversation, unexpected: true },
  { conversation: { ...conversation, unexpected: true } },
])("enveloppe create fermée même sans export dédié", async (response) => {
  globalThis.fetch = async () => Response.json(response);
  await expect(
    client().createConversation({ requestKey, title: conversation.title }),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
});
test.each([{ revoked: false }, { revoked: true, unexpected: true }])(
  "enveloppe revoke strictement literal true",
  async (response) => {
    globalThis.fetch = async () => Response.json(response);
    await expect(client().revokeAttachment(conversationId, attachmentId)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

test("contexte atelier déjà abandonné : aucune nouvelle requête produite", async () => {
  const scope = new AbortController();
  scope.abort();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ conversations: [] });
  };
  await expect(createWorkshopClient(project, scope.signal).conversations()).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(calls).toBe(0);
});
test.each(["project", "identity"])(
  "retour tardif après changement %s : ancien succès refusé même si fetch ignore abort",
  async () => {
    const oldScope = new AbortController();
    const oldResponse = deferred<Response>();
    const oldClient = createWorkshopClient(project, oldScope.signal);
    let calls = 0;
    globalThis.fetch = async () =>
      ++calls === 1 ? oldResponse.promise : Response.json({ conversations: [] });
    const pendingOld = oldClient.conversations();
    oldScope.abort();
    const current = await createWorkshopClient(
      project,
      new AbortController().signal,
    ).conversations();
    oldResponse.resolve(Response.json({ conversations: [conversation] }));
    await expect(pendingOld).rejects.toMatchObject({ name: "AbortError" });
    expect(current).toEqual({ conversations: [] });
    expect(calls).toBe(2);
  },
);
test("ancien401 malformé après changement contexte n’est pas livré comme refus courant", async () => {
  const scope = new AbortController();
  const response = deferred<Response>();
  globalThis.fetch = async () => response.promise;
  const old = createWorkshopClient(project, scope.signal).conversations();
  scope.abort();
  response.resolve(new Response("PUBLIC_OLD_PROXY", { status: 401 }));
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
});
test("ancien rejet transport après changement contexte reste une annulation générique", async () => {
  const scope = new AbortController();
  const response = deferred<Response>();
  globalThis.fetch = async () => response.promise;
  const old = createWorkshopClient(project, scope.signal).conversations();
  scope.abort();
  response.reject(new Error("PUBLIC_OLD_NETWORK_ERROR"));
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
});
test.each(["json", "blob"])(
  "abandon pendant lecture du corps %s : aucun résultat tardif livré",
  async (kind) => {
    const scope = new AbortController();
    const body = deferred<ReadableStreamDefaultController<Uint8Array>>();
    const pulled = deferred<void>();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          body.resolve(controller);
        },
        pull() {
          pulled.resolve();
        },
      }),
    );
    globalThis.fetch = async () => response;
    const api = createWorkshopClient(project, scope.signal);
    const pending =
      kind === "json" ? api.conversations() : api.downloadAttachment(conversationId, attachmentId);
    await pulled.promise;
    scope.abort();
    const controller = await body.promise;
    controller.enqueue(
      new TextEncoder().encode(
        kind === "json" ? JSON.stringify({ conversations: [] }) : "PUBLIC_BLOB",
      ),
    );
    controller.close();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  },
);

// This test uses public data and a controlled transport to exercise client behavior only.
const previewId = "55555555-5555-4555-8555-555555555555";
const attemptId = "66666666-6666-4666-8666-666666666666";
const assistantId = "77777777-7777-4777-8777-777777777777";
const publicHash = "b".repeat(64);
const inferenceBody = {
  expectedRevision: 4,
  profileId: "local-deterministic" as const,
  messageIds: [requestKey],
  attachmentIds: [],
  excerpts: [],
};
const shareBody = {
  expectedRevision: 4,
  draftRevision: 2,
  includeTitle: true,
  messageIds: [],
  attachmentIds: [],
  excerpts: [],
};
const attemptBody = { requestKey, previewId, sha256: publicHash };
function publicPreview(purpose: "inference" | "share", confirmed = false) {
  const identity = {
    policyVersion: "e2-local-v1",
    projectId: project,
    conversationId,
    conversationRevision: 4,
    draftRevision: 2,
  };
  const manifest =
    purpose === "inference"
      ? {
          format: "e2-inference-v1",
          ...identity,
          profile: { id: "local-deterministic", version: 1, kind: "simulated" },
          instructions: "Simulation locale uniquement ; aucune action ni appel externe.",
          messages: [
            { id: requestKey, role: "user", text: "Message public choisi", sha256: "a".repeat(64) },
          ],
          sources: [],
          attachments: [],
        }
      : {
          format: "e2-share-v1",
          ...identity,
          objective: "Modifier le formulaire",
          result: "Libellé explicite",
          criteria: ["La valeur est conservée"],
          impacts: "Validation existante",
          title: "Modification publique",
          messages: [],
          sources: [],
          attachments: [],
          preparedAt: timestamp,
        };
  return {
    preview: {
      id: previewId,
      purpose,
      sha256: publicHash,
      canonicalJson: canonicalJson(manifest),
      createdAt: timestamp,
      expiresAt: "2026-11-17T00:10:00.000Z",
      confirmed,
    },
  };
}
const runningAttempt = {
  id: attemptId,
  requestKey,
  state: "running" as const,
  errorCode: null,
  message: null,
  admittedAt: timestamp,
  finishedAt: null,
};
const profiles = {
  profiles: [
    {
      id: "local-deterministic",
      version: 1,
      kind: "simulated",
      label: "Simulation locale",
      available: true,
      blockedReason: null,
    },
    {
      id: "real-disabled",
      version: 1,
      kind: "real",
      label: "IA réelle désactivée",
      available: false,
      blockedReason: "REAL_AI_DISABLED",
    },
  ],
};
const t4Cases = [
  {
    name: "profiles",
    call: () => client().profiles(),
    method: "GET",
    suffix: "/profiles",
    body: undefined,
    status: 200,
    response: profiles,
  },
  {
    name: "prepare inference",
    call: () => client().prepareInference(conversationId, inferenceBody),
    method: "POST",
    suffix: `/conversations/${conversationId}/previews/inference`,
    body: inferenceBody,
    status: 201,
    response: publicPreview("inference"),
  },
  {
    name: "prepare share",
    call: () => client().prepareShare(conversationId, shareBody),
    method: "POST",
    suffix: `/conversations/${conversationId}/previews/share`,
    body: shareBody,
    status: 201,
    response: publicPreview("share"),
  },
  {
    name: "read inference",
    call: () => client().preview(conversationId, previewId, "inference"),
    method: "GET",
    suffix: `/conversations/${conversationId}/previews/${previewId}`,
    body: undefined,
    status: 200,
    response: publicPreview("inference"),
  },
  {
    name: "read share",
    call: () => client().preview(conversationId, previewId, "share"),
    method: "GET",
    suffix: `/conversations/${conversationId}/previews/${previewId}`,
    body: undefined,
    status: 200,
    response: publicPreview("share"),
  },
  {
    name: "confirm inference",
    call: () =>
      client().confirmPreview(conversationId, previewId, { sha256: publicHash }, "inference"),
    method: "POST",
    suffix: `/conversations/${conversationId}/previews/${previewId}/confirm`,
    body: { sha256: publicHash },
    status: 200,
    response: publicPreview("inference", true),
  },
  {
    name: "confirm share",
    call: () => client().confirmPreview(conversationId, previewId, { sha256: publicHash }, "share"),
    method: "POST",
    suffix: `/conversations/${conversationId}/previews/${previewId}/confirm`,
    body: { sha256: publicHash },
    status: 200,
    response: publicPreview("share", true),
  },
  {
    name: "admit",
    call: () => client().createAttempt(conversationId, attemptBody),
    method: "POST",
    suffix: `/conversations/${conversationId}/attempts`,
    body: attemptBody,
    status: 202,
    response: { attempt: runningAttempt },
  },
  {
    name: "read attempt",
    call: () => client().attempt(conversationId, attemptId),
    method: "GET",
    suffix: `/conversations/${conversationId}/attempts/${attemptId}`,
    body: undefined,
    status: 200,
    response: { attempt: runningAttempt },
  },
  {
    name: "wait",
    call: () => client().waitAttempt(conversationId, attemptId, new AbortController().signal),
    method: "GET",
    suffix: `/conversations/${conversationId}/attempts/${attemptId}/wait`,
    body: undefined,
    status: 200,
    response: { attempt: runningAttempt },
  },
  {
    name: "cancel",
    call: () => client().cancelAttempt(conversationId, attemptId),
    method: "POST",
    suffix: `/conversations/${conversationId}/attempts/${attemptId}/cancel`,
    body: {},
    status: 200,
    response: { attempt: { ...runningAttempt, state: "cancelled", finishedAt: timestamp } },
  },
];
test.each(t4Cases)(
  "T4 $name : un seul appel exact et DTO public validé",
  async ({ call, method, suffix, body, status, response }) => {
    const sent: Request[] = [];
    globalThis.fetch = async (path, options) => {
      sent.push(new Request(new URL(String(path), "http://127.0.0.1:4174"), options));
      return Response.json(response, { status });
    };
    await expect(call()).resolves.toEqual(response);
    expect(sent.length).toBe(1);
    expect(sent[0]?.url).toBe(`http://127.0.0.1:4174/api/e2/projects/${project}${suffix}`);
    expect(sent[0]?.method).toBe(method);
    expect(sent[0]?.credentials).toBe("same-origin");
    expect(sent[0]?.cache).toBe("no-store");
    expect(sent[0]?.headers.get("x-crewmunk-csrf")).toBe(method === "GET" ? null : "1");
    expect(sent[0]?.headers.get("content-type")).toBe(
      body === undefined ? null : "application/json",
    );
    if (body === undefined) expect(await sent[0]?.text()).toBe("");
    else expect(await sent[0]?.json()).toEqual(body);
  },
);

test.each([
  {
    name: "prepare inference",
    call: () => client().prepareInference(conversationId, inferenceBody),
    response: publicPreview("share"),
  },
  {
    name: "prepare share",
    call: () => client().prepareShare(conversationId, shareBody),
    response: publicPreview("inference"),
  },
  {
    name: "read inference",
    call: () => client().preview(conversationId, previewId, "inference"),
    response: publicPreview("share"),
  },
  {
    name: "confirm share",
    call: () => client().confirmPreview(conversationId, previewId, { sha256: publicHash }, "share"),
    response: publicPreview("inference", true),
  },
])(
  "T4 $name refuse le purpose opposé pourtant DTO/canonical valides",
  async ({ call, response }) => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json(response);
    };
    await expect(call()).rejects.toMatchObject({ status: 0, code: "UNAVAILABLE" });
    expect(calls).toBe(1);
  },
);

test("attente déjà annulée : aucun GET et contexte encore utilisable", async () => {
  const scope = new AbortController();
  const wait = new AbortController();
  wait.abort();
  const api = createWorkshopClient(project, scope.signal);
  const paths: string[] = [];
  globalThis.fetch = async (path) => {
    paths.push(String(path));
    return Response.json({
      attempt: { ...runningAttempt, state: "cancelled", finishedAt: timestamp },
    });
  };
  await expect(api.waitAttempt(conversationId, attemptId, wait.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(paths.length).toBe(0);
  expect(scope.signal.aborted).toBe(false);
  await api.cancelAttempt(conversationId, attemptId);
  expect(paths.length).toBe(1);
  expect(paths[0]?.endsWith("/cancel")).toBe(true);
});
test("annulation du seul wait ignorée par transport : aucun retour tardif ni cancel implicite", async () => {
  const scope = new AbortController();
  const wait = new AbortController();
  const response = deferred<Response>();
  const api = createWorkshopClient(project, scope.signal);
  const paths: string[] = [];
  let sentSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (path, options) => {
    paths.push(String(path));
    if (String(path).endsWith("/wait")) {
      sentSignal = options?.signal;
      return response.promise;
    }
    return Response.json({
      attempt: { ...runningAttempt, state: "cancelled", finishedAt: timestamp },
    });
  };
  const pending = api.waitAttempt(conversationId, attemptId, wait.signal);
  wait.abort();
  expect(scope.signal.aborted).toBe(false);
  await api.cancelAttempt(conversationId, attemptId);
  response.resolve(Response.json({ attempt: runningAttempt }));
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(sentSignal?.aborted).toBe(true);
  expect(paths.length).toBe(2);
  expect(paths[0]?.endsWith("/wait") && paths[1]?.endsWith("/cancel")).toBe(true);
});
test("ancien401 wait après annulation locale devient AbortError, pas refus d’un contexte vivant", async () => {
  const scope = new AbortController();
  const wait = new AbortController();
  const response = deferred<Response>();
  globalThis.fetch = async () => response.promise;
  const pending = createWorkshopClient(project, scope.signal).waitAttempt(
    conversationId,
    attemptId,
    wait.signal,
  );
  wait.abort();
  response.resolve(new Response("PUBLIC_WAIT_PROXY", { status: 401 }));
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(scope.signal.aborted).toBe(false);
});
test("annulation locale pendant lecture du corps wait : garde après JSON même si transport ignore abort", async () => {
  const scope = new AbortController();
  const wait = new AbortController();
  const body = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const pulled = deferred<void>();
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        body.resolve(controller);
      },
      pull() {
        pulled.resolve();
      },
    }),
  );
  globalThis.fetch = async () => response;
  const pending = createWorkshopClient(project, scope.signal).waitAttempt(
    conversationId,
    attemptId,
    wait.signal,
  );
  await pulled.promise;
  wait.abort();
  const stream = await body.promise;
  stream.enqueue(new TextEncoder().encode(JSON.stringify({ attempt: runningAttempt })));
  stream.close();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(scope.signal.aborted).toBe(false);
});
test("annulation contexte invalide aussi wait sans muter le signal d’attente", async () => {
  const scope = new AbortController();
  const wait = new AbortController();
  const response = deferred<Response>();
  let sentSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (_path, options) => {
    sentSignal = options?.signal;
    return response.promise;
  };
  const pending = createWorkshopClient(project, scope.signal).waitAttempt(
    conversationId,
    attemptId,
    wait.signal,
  );
  scope.abort();
  response.resolve(Response.json({ attempt: runningAttempt }));
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(sentSignal?.aborted).toBe(true);
  expect(wait.signal.aborted).toBe(false);
});

const completedAttempt = {
  ...runningAttempt,
  state: "completed" as const,
  finishedAt: timestamp,
  message: {
    id: assistantId,
    sequence: 2,
    role: "assistant" as const,
    text: "Simulation locale publique.",
    attemptId,
    createdAt: timestamp,
    provenance: {
      kind: "simulated",
      profileId: "local-deterministic",
      profileVersion: 1,
      manifestHash: publicHash,
      citations: [],
      externalCalls: 0,
      modelTokens: null,
      modelLatencyMs: null,
      localExternalSpendEur: "0.00",
    },
  },
};
const attemptStates = [
  runningAttempt,
  completedAttempt,
  { ...runningAttempt, state: "cancelled", finishedAt: timestamp },
  { ...runningAttempt, state: "failed", errorCode: "SIMULATION_FAILED", finishedAt: timestamp },
  {
    ...runningAttempt,
    state: "uncertain",
    errorCode: "SIMULATION_UNCERTAIN",
    finishedAt: timestamp,
  },
];
test.each(attemptStates)(
  "état $state lu/attendu une seule fois, aucune nouvelle admission",
  async (attempt) => {
    const paths: string[] = [];
    globalThis.fetch = async (path) => {
      paths.push(String(path));
      return Response.json({ attempt });
    };
    const api = client();
    await expect(api.attempt(conversationId, attemptId)).resolves.toEqual({ attempt });
    await expect(
      api.waitAttempt(conversationId, attemptId, new AbortController().signal),
    ).resolves.toEqual({ attempt });
    expect(paths.length).toBe(2);
    expect(paths[0]?.endsWith(`/attempts/${attemptId}`)).toBe(true);
    expect(paths[1]?.endsWith("/wait")).toBe(true);
  },
);
test("replay admission200 et cancel déjà completed gardent le résultat sans wait implicite", async () => {
  const calls: string[] = [];
  globalThis.fetch = async (path) => {
    calls.push(String(path));
    return Response.json({ attempt: completedAttempt });
  };
  const api = client();
  await expect(api.createAttempt(conversationId, attemptBody)).resolves.toEqual({
    attempt: completedAttempt,
  });
  expect(calls.length).toBe(1);
  await expect(api.cancelAttempt(conversationId, attemptId)).resolves.toEqual({
    attempt: completedAttempt,
  });
  expect(calls.length).toBe(2);
  expect(calls.some((path) => path.endsWith("/wait"))).toBe(false);
});

test.each([
  { code: "PREVIEW_STALE", status: 409 },
  { code: "PREVIEW_NOT_CONFIRMED", status: 409 },
  { code: "REQUEST_CONFLICT", status: 409 },
  { code: "ATTEMPT_IN_PROGRESS", status: 409 },
  { code: "SENSITIVE_CONTENT", status: 422 },
  { code: "ARTIFACT_UNAVAILABLE", status: 409 },
  { code: "LIMIT_EXCEEDED", status: 413 },
  { code: "SIMULATION_FAILED", status: 502 },
  { code: "SIMULATION_UNCERTAIN", status: 409 },
] as const)("refus T4 $code conserve statut/message sans retry", async ({ code, status }) => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ error: { code, message: E2ErrorMessages[code] } }, { status });
  };
  await expect(client().createAttempt(conversationId, attemptBody)).rejects.toMatchObject({
    status,
    code,
    message: E2ErrorMessages[code],
  });
  expect(calls).toBe(1);
});
test("profil réel refusé403 n’est jamais remplacé par le profil simulé", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = async (_path, options) => {
    bodies.push(JSON.parse(String(options?.body)));
    return Response.json(
      { error: { code: "REAL_AI_DISABLED", message: E2ErrorMessages.REAL_AI_DISABLED } },
      { status: 403 },
    );
  };
  const body = { ...inferenceBody, profileId: "real-disabled" as const };
  await expect(client().prepareInference(conversationId, body)).rejects.toMatchObject({
    status: 403,
    code: "REAL_AI_DISABLED",
  });
  expect(bodies).toEqual([body]);
});
test.each([401, 403, 404])(
  "wait courant HTTP%s malformé conserve le refus, aucun état serveur inventé",
  async (status) => {
    globalThis.fetch = async () => new Response("PUBLIC_T4_PROXY", { status });
    await expect(
      client().waitAttempt(conversationId, attemptId, new AbortController().signal),
    ).rejects.toMatchObject({ status, code: "UNAVAILABLE" });
  },
);

test.each([
  {
    ...publicPreview("inference"),
    preview: {
      ...publicPreview("inference").preview,
      canonicalJson: `\n${publicPreview("inference").preview.canonicalJson}`,
    },
  },
  {
    preview: {
      ...publicPreview("inference").preview,
      canonicalJson: publicPreview("share").preview.canonicalJson,
    },
  },
  { preview: { ...publicPreview("inference").preview, sha256: "PUBLIC_INVALID_HASH" } },
  { preview: { ...publicPreview("inference").preview, unexpected: true } },
])("aperçu/canonical non conforme rejeté sans enveloppe utilisable", async (response) => {
  globalThis.fetch = async () => Response.json(response);
  await expect(client().preview(conversationId, previewId, "inference")).rejects.toMatchObject({
    status: 0,
    code: "UNAVAILABLE",
  });
});
test.each([
  { ...completedAttempt, message: null },
  { ...runningAttempt, state: "failed", errorCode: null },
  { ...runningAttempt, state: "uncertain", errorCode: "SIMULATION_FAILED" },
  { ...runningAttempt, state: "cancelled", message: completedAttempt.message },
  { ...completedAttempt, message: { ...completedAttempt.message, attemptId: assistantId } },
  {
    ...completedAttempt,
    message: {
      ...completedAttempt.message,
      provenance: { ...completedAttempt.message.provenance, externalCalls: 1 },
    },
  },
  {
    ...completedAttempt,
    message: {
      ...completedAttempt.message,
      provenance: { ...completedAttempt.message.provenance, modelTokens: 0 },
    },
  },
  { ...runningAttempt, unexpected: true },
])("issue/provenance non conforme ne devient pas un résultat utilisable", async (attempt) => {
  globalThis.fetch = async () => Response.json({ attempt });
  await expect(client().attempt(conversationId, attemptId)).rejects.toMatchObject({
    status: 0,
    code: "UNAVAILABLE",
  });
});
test.each(["confirm", "admit"] as const)(
  "retour tardif %s après changement contexte ne restitue pas d’accord/résultat",
  async (kind) => {
    const scope = new AbortController();
    const response = deferred<Response>();
    const api = createWorkshopClient(project, scope.signal);
    globalThis.fetch = async () => response.promise;
    const pending =
      kind === "confirm"
        ? api.confirmPreview(conversationId, previewId, { sha256: publicHash }, "inference")
        : api.createAttempt(conversationId, attemptBody);
    scope.abort();
    response.resolve(
      Response.json(
        kind === "confirm" ? publicPreview("inference", true) : { attempt: completedAttempt },
      ),
    );
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  },
);
