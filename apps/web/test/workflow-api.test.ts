import { E3ErrorMessages } from "@crewmunk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { createWorkflowClient } from "../src/workflow-api";
import { parseWorkflowPresence, parseWorkflowRevision } from "../src/workflow-stream";
import {
  config,
  detail,
  fields,
  plan,
  preview,
  previewId,
  projectId,
  questionId,
  requestId,
  requestKey,
  rule,
  run,
  runId,
  source,
  time,
  user,
} from "./workflow-fixtures";
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
});
const client = () => createWorkflowClient(projectId, new AbortController().signal);

test("E5 absent preserves the ordinary workflow", async () => {
  globalThis.fetch = async () => new Response(null, { status: 404 });
  await expect(client().e5.config()).resolves.toBeNull();
});

test("E5 launches only through the session-checked Crewmunk route", async () => {
  const allowed = `/api/e5/preview/open/${"a".repeat(43)}`;
  globalThis.fetch = async (input, options) => {
    expect(input).toBe(`/api/e5/projects/${projectId}/requests/${requestId}/preview`);
    expect(options?.method).toBe("POST");
    expect(options?.body).toBe(JSON.stringify({ build: "candidate" }));
    return Response.json({ url: allowed });
  };
  await expect(client().e5.preview("candidate", requestId)).resolves.toBe(allowed);

  globalThis.fetch = async () => Response.json({ url: `//localhost:4198${allowed}` });
  await expect(client().e5.preview("candidate", requestId)).rejects.toThrow();
});

test("E6 stays inactive when the local collaboration route is absent", async () => {
  globalThis.fetch = async (input) => {
    expect(input).toBe(`/api/e6/projects/${projectId}/config`);
    return new Response(null, { status: 404 });
  };
  await expect(client().e6.enabled()).resolves.toBe(false);
});

test("E6 updates the mandates against the reviewed version and reads vacancies and history", async () => {
  const build = { sourceSha: "a".repeat(40), sha256: "a".repeat(64) };
  const body = {
    requestKey,
    expectedVersion: detail.version,
    fingerprint: build.sha256,
    reviewerId: null,
    deciderId: "business",
  };
  const event = {
    revision: 1,
    actorId: "manager",
    at: time,
    reviewerId: body.reviewerId,
    deciderId: body.deciderId,
    previousReviewerId: "quality",
    previousDeciderId: body.deciderId,
  };
  globalThis.fetch = async (input, options) => {
    expect(input).toBe(`/api/e6/projects/${projectId}/requests/${requestId}/mandates`);
    expect(options?.method).toBe("PUT");
    expect(options?.body).toBe(JSON.stringify(body));
    return Response.json({
      current: "first",
      first: build,
      corrected: build,
      annotationBuild: null,
      annotationTargetMissing: false,
      firstAnnotation: null,
      firstCorrection: null,
      canSelectCorrected: false,
      canManageMandates: true,
      reviewer: { actorId: null, available: false },
      decider: { actorId: body.deciderId, available: true },
      mandateHistory: [event],
      fingerprint: "b".repeat(64),
      expectedVersion: detail.version,
    });
  };
  await expect(client().e6.setMandates(requestId, body)).resolves.toMatchObject({
    reviewer: { actorId: null, available: false },
    decider: { actorId: body.deciderId, available: true },
    mandateHistory: [event],
  });
});

test("E6 reloads when authorized reads straddle the candidate transition", async () => {
  const first = { sourceSha: "a".repeat(40), sha256: "a".repeat(64) };
  const corrected = { sourceSha: "b".repeat(40), sha256: "b".repeat(64) };
  let reads = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("/api/e3/")) return Response.json({ request: detail });
    if (url.startsWith("/api/e5/")) {
      const current = reads++ === 0 ? first : corrected;
      return Response.json({
        route: "/",
        screen: "Galerie",
        base: first,
        candidate: current,
        fingerprint: current.sha256,
        requestRevision: detail.revision,
        expectedVersion: detail.version,
        annotation: null,
        annotationCurrent: false,
        decision: null,
        proof: null,
        available: true,
        canAnnotate: false,
        canReview: true,
        canDecide: false,
        canAccept: false,
        criteria: [],
        limits: [],
      });
    }
    return Response.json({
      current: "corrected",
      first,
      corrected,
      annotationBuild: first,
      annotationTargetMissing: true,
      firstAnnotation: null,
      firstCorrection: null,
      canSelectCorrected: false,
      reviewer: { actorId: user.id, available: true },
      decider: { actorId: "business", available: true },
      fingerprint: corrected.sha256,
      expectedVersion: detail.version,
    });
  };
  const current = await client().e6.collaboration(requestId);
  expect(reads).toBe(2);
  expect(current.registry?.current).toBe("corrected");
  expect(current.result?.candidate).toEqual(corrected);
});

test.each([409, 403])(
  "E6 preserves a targeted request only when the gallery is unavailable (%i)",
  async (registryStatus) => {
    const targeted = {
      ...detail,
      target: {
        kind: "verified_screen",
        route: "/",
        sourceSha: "a".repeat(40),
        sha256: "b".repeat(64),
      },
    };
    globalThis.fetch = async (input) => {
      if (String(input).startsWith("/api/e3/")) return Response.json({ request: targeted });
      if (String(input).startsWith("/api/e6/") && registryStatus === 403) {
        await Promise.resolve();
        return Response.json(
          { error: { code: "FORBIDDEN", message: E3ErrorMessages.FORBIDDEN } },
          { status: 403 },
        );
      }
      return Response.json(
        {
          error: {
            code: "SCREEN_TARGET_MISMATCH",
            message: E3ErrorMessages.SCREEN_TARGET_MISMATCH,
          },
        },
        { status: 409 },
      );
    };
    const reading = client().e6.collaboration(requestId);
    if (registryStatus === 403) {
      await expect(reading).rejects.toMatchObject({ status: 403 });
    } else {
      await expect(reading).resolves.toEqual({ request: targeted, result: null, registry: null });
    }
  },
);

const referenced = { requestId, planRevision: 2, taskKey: "change" };
const historicalPlan = {
  requestId,
  revision: 2,
  sha256: preview.sha256,
  payload: plan,
  author: user,
  createdAt: time,
};

test("E6 opens the exact task of the referenced historical plan", async () => {
  const fetch = vi.fn(async (_path: RequestInfo | URL) => Response.json({ plan: historicalPlan }));
  globalThis.fetch = fetch;
  await expect(client().referencedPlanTask(referenced)).resolves.toEqual({
    plan: historicalPlan,
    task: plan.tasks[0],
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[0]).toBe(
    `/api/e3/projects/${projectId}/requests/${requestId}/plans/2`,
  );
});

test.each([
  { ...historicalPlan, revision: 3 },
  { ...historicalPlan, requestId: previewId },
  { ...historicalPlan, payload: { ...plan, tasks: [{ ...plan.tasks[0], key: "other" }] } },
])(
  "E6 never replaces the referenced task with a different version, request or task",
  async (wrongPlan) => {
    const fetch = vi.fn(async () => Response.json({ plan: wrongPlan }));
    globalThis.fetch = fetch;
    // The French catalogue text, shown when the document language is French.
    vi.stubGlobal("document", { documentElement: { lang: "fr" } });
    await expect(client().referencedPlanTask(referenced)).rejects.toMatchObject({
      status: 409,
      message: "La tâche du plan référencé est indisponible.",
    });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

test.each([true, false])(
  "E6 distinguishes a missing reference from revoked project access (%s)",
  async (canReadProject) => {
    const absent = () =>
      Response.json(
        {
          error: { code: "NOT_FOUND", message: E3ErrorMessages.NOT_FOUND },
        },
        { status: 404 },
      );
    globalThis.fetch = async (path) => {
      if (String(path).endsWith("/plans/2")) return absent();
      expect(path).toBe(`/api/e3/projects/${projectId}/config`);
      return canReadProject ? Response.json(config) : absent();
    };
    await expect(client().referencedPlanTask(referenced)).rejects.toMatchObject({
      status: canReadProject ? 409 : 404,
    });
  },
);

test("E6 requires a valid ordered revision consistent with the event id", () => {
  const event = (data: string, lastEventId: string) =>
    new MessageEvent("revision", { data, lastEventId });
  expect(parseWorkflowRevision(event('{"revision":"9007199254740993"}', "9007199254740993"))).toBe(
    9007199254740993n,
  );
  expect(parseWorkflowRevision(event('{"revision":"4"}', "3"))).toBeUndefined();
  expect(parseWorkflowRevision(event('{"revision":"04"}', "04"))).toBeUndefined();
  expect(parseWorkflowRevision(event("malformed", "4"))).toBeUndefined();
});

const cases = [
  {
    name: "config",
    call: () => client().config(),
    method: "GET",
    path: "/config",
    response: config,
  },
  {
    name: "members without roles",
    call: () => client().roles(),
    method: "GET",
    path: "/roles",
    response: { assignments: [{ user, roles: [], capabilities: ["project.read"] }] },
  },
  {
    name: "assign role",
    call: () => client().assignRole(user.id, "quality"),
    method: "PUT",
    path: `/roles/${user.id}/quality`,
    response: { changed: true },
  },
  {
    name: "remove role",
    call: () => client().removeRole(user.id, "quality"),
    method: "DELETE",
    path: `/roles/${user.id}/quality`,
    response: { changed: false },
  },
  {
    name: "prepare",
    call: () => client().prepare({ requestKey, source }),
    method: "POST",
    path: "/submission-previews",
    body: { requestKey, source },
    response: { preview },
  },
  {
    name: "confirm",
    call: () => client().confirm(previewId, preview.sha256),
    method: "POST",
    path: `/submission-previews/${previewId}/confirm`,
    body: { sha256: preview.sha256 },
    response: { preview: { ...preview, confirmed: true } },
  },
  {
    name: "transmit",
    call: () => client().submit({ requestKey, previewId, sha256: preview.sha256 }),
    method: "POST",
    path: "/requests",
    body: { requestKey, previewId, sha256: preview.sha256 },
    response: { request: detail },
  },
  {
    name: "list",
    call: () => client().requests(),
    method: "GET",
    path: "/requests",
    response: { requests: [] },
  },
  {
    name: "detail",
    call: () => client().request(requestId),
    method: "GET",
    path: `/requests/${requestId}`,
    response: { request: detail },
  },
  {
    name: "revision history",
    call: () => client().revision(requestId, 1),
    method: "GET",
    path: `/requests/${requestId}/revisions/1`,
    response: {
      revision: {
        requestId,
        revision: 1,
        title: detail.title,
        author: user,
        content: fields,
        target: source.target,
        packet: null,
        packetAvailable: true,
        createdAt: time,
      },
    },
  },
  {
    name: "plan history",
    call: () => client().planRevision(requestId, 1),
    method: "GET",
    path: `/requests/${requestId}/plans/1`,
    response: {
      plan: {
        requestId,
        revision: 1,
        sha256: preview.sha256,
        payload: plan,
        author: user,
        createdAt: time,
      },
    },
  },
  {
    name: "amend",
    call: () =>
      client().amend(requestId, { requestKey, expectedVersion: 1, title: detail.title, ...fields }),
    method: "PUT",
    path: `/requests/${requestId}/revision`,
    body: { requestKey, expectedVersion: 1, title: detail.title, ...fields },
    response: { request: detail },
  },
  {
    name: "triage",
    call: () =>
      client().triage(requestId, {
        requestKey,
        expectedVersion: 1,
        channel: "application",
        risk: "low",
        priority: 3,
      }),
    method: "PUT",
    path: `/requests/${requestId}/triage`,
    body: { requestKey, expectedVersion: 1, channel: "application", risk: "low", priority: 3 },
    response: { request: detail },
  },
  {
    name: "plan",
    call: () => client().savePlan(requestId, { requestKey, expectedVersion: 1, plan }),
    method: "PUT",
    path: `/requests/${requestId}/plan`,
    body: { requestKey, expectedVersion: 1, plan },
    response: { request: detail },
  },
  {
    name: "rule",
    call: () => client().saveRule(requestId, { requestKey, expectedVersion: 1, rule }),
    method: "PUT",
    path: `/requests/${requestId}/decision-rule`,
    body: { requestKey, expectedVersion: 1, rule },
    response: { request: detail },
  },
  {
    name: "decision",
    call: () =>
      client().decide(requestId, {
        requestKey,
        expectedVersion: 1,
        basisHash: preview.sha256,
        choice: "approve",
        comment: "Examiné",
      }),
    method: "POST",
    path: `/requests/${requestId}/decisions`,
    body: {
      requestKey,
      expectedVersion: 1,
      basisHash: preview.sha256,
      choice: "approve",
      comment: "Examiné",
    },
    response: { request: detail },
  },
  {
    name: "question",
    call: () =>
      client().ask(requestId, {
        requestKey,
        expectedVersion: 1,
        text: "Question",
        recipientId: user.id,
        blocking: true,
        taskKeys: ["change"],
      }),
    method: "POST",
    path: `/requests/${requestId}/questions`,
    body: {
      requestKey,
      expectedVersion: 1,
      text: "Question",
      recipientId: user.id,
      blocking: true,
      taskKeys: ["change"],
    },
    response: { request: detail },
  },
  {
    name: "replace question",
    call: () =>
      client().replaceQuestion(requestId, questionId, {
        requestKey,
        expectedVersion: 1,
        text: "Nouveau contexte",
        recipientId: user.id,
        blocking: false,
        taskKeys: [],
      }),
    method: "PUT",
    path: `/requests/${requestId}/questions/${questionId}`,
    body: {
      requestKey,
      expectedVersion: 1,
      text: "Nouveau contexte",
      recipientId: user.id,
      blocking: false,
      taskKeys: [],
    },
    response: { request: detail },
  },
  {
    name: "answer",
    call: () =>
      client().answer(requestId, questionId, {
        requestKey,
        expectedVersion: 1,
        contextHash: preview.sha256,
        text: "Réponse",
      }),
    method: "POST",
    path: `/requests/${requestId}/questions/${questionId}/answers`,
    body: { requestKey, expectedVersion: 1, contextHash: preview.sha256, text: "Réponse" },
    response: { request: detail },
  },
  {
    name: "admit",
    call: () =>
      client().admit(requestId, "change", {
        requestKey,
        expectedVersion: 1,
        basisHash: preview.sha256,
        planRevision: 1,
      }),
    method: "POST",
    path: `/requests/${requestId}/tasks/change/runs`,
    body: { requestKey, expectedVersion: 1, basisHash: preview.sha256, planRevision: 1 },
    response: { run, requestVersion: 2 },
  },
  {
    name: "read run",
    call: () => client().run(requestId, runId),
    method: "GET",
    path: `/requests/${requestId}/runs/${runId}`,
    response: { run },
  },
  {
    name: "cancel run",
    call: () => client().cancelRun(requestId, runId, { requestKey }),
    method: "POST",
    path: `/requests/${requestId}/runs/${runId}/cancel`,
    body: { requestKey },
    response: { run, requestVersion: 2 },
  },
  {
    name: "cancel request",
    call: () => client().cancelRequest(requestId, { requestKey, expectedVersion: 1 }),
    method: "POST",
    path: `/requests/${requestId}/cancel`,
    body: { requestKey, expectedVersion: 1 },
    response: { request: detail },
  },
];
for (const item of cases)
  test(`client E3 ${item.name} produit la commande relative et valide le DTO`, async () => {
    let sent: Request | undefined;
    globalThis.fetch = async (path, init) => {
      sent = new Request(new URL(String(path), "http://127.0.0.1:4175"), init);
      return Response.json(item.response);
    };
    await expect(item.call()).resolves.toEqual(item.response);
    expect(sent?.url).toBe(`http://127.0.0.1:4175/api/e3/projects/${projectId}${item.path}`);
    expect(sent?.method).toBe(item.method);
    expect(sent?.credentials).toBe("same-origin");
    expect(sent?.cache).toBe("no-store");
    if ("body" in item) {
      expect(await sent?.json()).toEqual(item.body);
      expect(sent?.headers.get("content-type")).toBe("application/json");
    } else {
      expect(await sent?.text()).toBe("");
      expect(sent?.headers.get("content-type")).toBeNull();
    }
    expect(sent?.headers.get("x-crewmunk-csrf")).toBe(item.method === "GET" ? null : "1");
  });
for (const status of [401, 403, 404])
  test(`client E3 préserve le vrai${status} malformé`, async () => {
    globalThis.fetch = async () => new Response("public invalid body", { status });
    await expect(client().requests()).rejects.toMatchObject({ status, code: "UNAVAILABLE" });
  });
test("client E3 conserve code et conflit409 sans retry", async () => {
  let count = 0;
  globalThis.fetch = async () => {
    count++;
    return Response.json(
      { error: { code: "REVISION_CONFLICT", message: E3ErrorMessages.REVISION_CONFLICT } },
      { status: 409 },
    );
  };
  await expect(
    client().amend(requestId, { requestKey, expectedVersion: 1, title: detail.title, ...fields }),
  ).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
  expect(count).toBe(1);
});
test("TASK-KANBAN K2: the board is one read of the project's task board, checked", async () => {
  const task = {
    requestId,
    requestTitle: detail.title,
    taskKey: "change",
    title: "Modifier",
    column: "done",
    runState: "simulated",
    finishedAt: time,
    canAdmit: false,
    blockedReasons: [],
    dependsOn: [],
  };
  let path = "";
  globalThis.fetch = async (p) => {
    path = String(p);
    return Response.json({ tasks: [task] });
  };
  await expect(client().taskBoard()).resolves.toEqual({ tasks: [task] });
  expect(path).toBe(`/api/e3/projects/${projectId}/task-board`);
  globalThis.fetch = async () => Response.json({ tasks: [{ ...task, column: "elsewhere" }] });
  await expect(client().taskBoard()).rejects.toMatchObject({ code: "UNAVAILABLE" });
});
test("client E3 refuse un DTO partagé incohérent", async () => {
  globalThis.fetch = async () =>
    Response.json({ request: { ...detail, content: { objective: "missing fields" } } });
  await expect(client().request(requestId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
});
test("client E3 encode les segments sans créer une route étrangère", async () => {
  let path = "";
  globalThis.fetch = async (p) => {
    path = String(p);
    return Response.json({ changed: false });
  };
  await createWorkflowClient("project/other", new AbortController().signal).removeRole(
    "person/other",
    "quality",
  );
  expect(path).toBe("/api/e3/projects/project%2Fother/roles/person%2Fother/quality");
});
for (const error of [false, true])
  test(`client E3 rejette retour tardif ${error ? "refus" : "succès"} malgré fetch ignorant abort`, async () => {
    const controller = new AbortController();
    let release: (value: Response) => void = () => {};
    globalThis.fetch = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = createWorkflowClient(projectId, controller.signal).requests();
    controller.abort();
    release(error ? new Response("invalid", { status: 401 }) : Response.json({ requests: [] }));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
test("client E3 ne contacte pas transport dans un contexte déjà fermé", async () => {
  const controller = new AbortController();
  controller.abort();
  let count = 0;
  globalThis.fetch = async () => {
    count++;
    return Response.json({ requests: [] });
  };
  await expect(createWorkflowClient(projectId, controller.signal).requests()).rejects.toMatchObject(
    { name: "AbortError" },
  );
  expect(count).toBe(0);
});

test("E6 lit uniquement un compteur de présence entier positif", () => {
  expect(parseWorkflowPresence('{"count":3}')).toBe(3);
  for (const payload of [
    '{"count":0}',
    '{"count":"3"}',
    '{"count":1.5}',
    '{"revision":"3"}',
    "invalide",
  ])
    expect(parseWorkflowPresence(payload)).toBeUndefined();
});

// Controlled fetch checks parsing only; server-side quota enforcement is qualified separately.
for (const [label, limit, expectedCode] of [
  ["nom fermé reconnu", "requestsPerProject", "LIMIT_EXCEEDED"],
  ["nom étranger refusé", "PUBLIC_UNKNOWN_LIMIT", "UNAVAILABLE"],
  ["nom obligatoire manquant", undefined, "UNAVAILABLE"],
] as const)
  test(`client E3 limite422 : ${label}`, async () => {
    let count = 0;
    globalThis.fetch = async () => {
      count++;
      return Response.json(
        {
          error: {
            code: "LIMIT_EXCEEDED",
            message: E3ErrorMessages.LIMIT_EXCEEDED,
            ...(limit === undefined ? {} : { limit }),
          },
        },
        { status: 422 },
      );
    };
    await expect(client().requests()).rejects.toMatchObject({ status: 422, code: expectedCode });
    expect(count).toBe(1);
  });

test("a newer server's unknown fields are dropped from the list, the detail and a vote reply", async () => {
  // Fields this client does not know, at the top and inside a nested object.
  const decision = { status: "pending", waitingOn: "reviewers", resolutionOwnerId: null } as const;
  const newer = { ...detail, decision: { ...decision, later: 1 }, futureField: "newer" };
  const row = {
    ...Object.fromEntries(
      ["id", "title", "author", "revision", "version", "state", "channel", "risk", "priority"].map(
        (key) => [key, detail[key as keyof typeof detail]],
      ),
    ),
    target: detail.target,
    updatedAt: detail.updatedAt,
    futureField: 1,
  };
  globalThis.fetch = async (input, options) =>
    Response.json(
      input === `/api/e3/projects/${projectId}/requests`
        ? { requests: [row], next: "page" }
        : { request: newer, receipt: "unknown" },
      { status: options?.method === "POST" ? 201 : 200 },
    );
  const { futureField: _row, ...known } = row;
  expect(await client().requests()).toEqual({ requests: [known] });
  const expected = { request: { ...detail, decision } };
  expect(await client().request(requestId)).toEqual(expected);
  const voted = await client().decide(requestId, {
    requestKey,
    expectedVersion: detail.version,
    basisHash: "b".repeat(64),
    choice: "approve",
    comment: "",
  });
  expect(voted).toEqual(expected);
});
