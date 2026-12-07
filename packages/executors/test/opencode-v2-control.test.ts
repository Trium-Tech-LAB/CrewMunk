import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import {
  OPENCODE_REAL_TASK_EDIT_POLICY,
  OPENCODE_WITNESS_EDIT_POLICY,
  createOpenCodeV2Control,
  expectedOpenCodePromptId,
  newOpenCodeSessionId,
} from "../src/index.js";

const password = "local-test-value-of-enough-length";
const id = "ses_d0fb9f35-7963-4519-8dac-1b62d263a8df";
const title = "Recette de contrôle";
const directory = "/state/work";
const detail = { id, title, location: { directory } };

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function fixture(
  handle: (request: IncomingMessage, response: ServerResponse, body: string) => void,
  run: (origin: string) => Promise<void>,
) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    handle(request, response, body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

test("contrôle V2 sur les seuls chemins épinglés, avec identité fournie et arrêt sans reprise", async () => {
  const sent: { method?: string; url?: string; authorization?: string; body: string }[] = [];
  await fixture(
    (request, response, body) => {
      sent.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body,
      });
      if (request.url?.endsWith("/interrupt?resume=false")) {
        json(response, { interrupted: false });
      } else {
        json(response, { data: { ...detail, discarded: "champ interne" } });
      }
    },
    async (origin) => {
      const control = createOpenCodeV2Control({ origin: `${origin}/`, password });
      const expected = { outcome: "present", session: { id, directory } };
      await expect(control.createSession({ id, title })).resolves.toEqual(expected);
      await expect(control.readSession(id)).resolves.toEqual(expected);
      await expect(control.interruptSession(id)).resolves.toEqual({
        outcome: "observed",
        interrupted: false,
      });
    },
  );
  expect(sent.map(({ method, url }) => [method, url])).toEqual([
    ["POST", "/api/session"],
    ["GET", `/api/session/${id}`],
    ["POST", `/api/session/${id}/interrupt?resume=false`],
  ]);
  expect(JSON.parse(sent[0]?.body ?? "")).toEqual({ id, title, location: { directory } });
  expect(sent.slice(1).map(({ body }) => body)).toEqual(["", ""]);
  expect(
    sent.every(
      ({ authorization }) =>
        authorization === `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    ),
  ).toBe(true);
  const allocated = newOpenCodeSessionId();
  expect(allocated).toMatch(/^ses_[\w-]+$/);
  expect(newOpenCodeSessionId()).not.toBe(allocated);
});

test("une création interrompue après effet se rapproche par ID sans rejouer le POST", async () => {
  const atServer = Promise.withResolvers<void>();
  const abort = new AbortController();
  const requests: [string | undefined, string | undefined][] = [];
  let stored = false;
  const absentId = "ses_6d970d75-4bb7-43dc-a9fa-f9756046c744";
  await fixture(
    (request, response) => {
      requests.push([request.method, request.url]);
      if (request.method === "POST") {
        stored = true;
        atServer.resolve();
      } else if (request.url === `/api/session/${id}` && stored) {
        json(response, { data: detail });
      } else {
        json(response, { _tag: "SessionNotFoundError", sessionID: absentId }, 404);
      }
    },
    async (origin) => {
      const control = createOpenCodeV2Control({ origin, password });
      const creating = control.createSession({ id, title }, abort.signal);
      await atServer.promise;
      abort.abort();
      await expect(creating).resolves.toEqual({ outcome: "unknown", reason: "aborted" });
      await expect(control.readSession(id)).resolves.toEqual({
        outcome: "present",
        session: { id, directory },
      });
      await expect(control.readSession(absentId)).resolves.toEqual({ outcome: "missing" });
    },
  );
  expect(requests).toEqual([
    ["POST", "/api/session"],
    ["GET", `/api/session/${id}`],
    ["GET", `/api/session/${absentId}`],
  ]);
});

test("les refus d’authentification et les réponses inattendues restent bornés et sans redirection", async () => {
  let forwarded = 0;
  await fixture(
    (_request, response) => {
      forwarded++;
      if (forwarded === 1) {
        response.writeHead(302, { Location: "/api/session" }).end();
      } else if (forwarded === 2) {
        json(response, password, 401);
      } else if (forwarded === 3) {
        json(response, { data: { ...detail, id: "ses_other" } });
      } else if (forwarded === 4) {
        json(response, { _tag: "SessionNotFoundError", sessionID: "ses_other" }, 404);
      } else {
        json(response, password.repeat(4096));
      }
    },
    async (origin) => {
      const control = createOpenCodeV2Control({ origin, password });
      await expect(control.createSession({ id, title })).resolves.toEqual({
        outcome: "unknown",
        reason: "http-status",
        httpStatus: 302,
      });
      await expect(control.readSession(id)).resolves.toEqual({
        outcome: "denied",
        httpStatus: 401,
      });
      await expect(control.readSession(id)).resolves.toEqual({
        outcome: "unknown",
        reason: "invalid-response",
      });
      await expect(control.readSession(id)).resolves.toEqual({
        outcome: "unknown",
        reason: "invalid-response",
      });
      await expect(control.readSession(id)).resolves.toEqual({
        outcome: "unknown",
        reason: "response-limit",
      });
    },
  );
  expect(forwarded).toBe(5);
});

test("la durée totale d’un POST reste bornée même quand la réponse progresse", async () => {
  let attempts = 0;
  await fixture(
    (_request, response) => {
      attempts++;
      response.writeHead(200, { "Content-Type": "application/json" });
      const keepAlive = setInterval(() => response.write(" "), 10);
      response.once("close", () => clearInterval(keepAlive));
    },
    async (origin) => {
      const control = createOpenCodeV2Control({ origin, password, timeoutMs: 200 });
      await expect(control.interruptSession(id)).resolves.toEqual({
        outcome: "unknown",
        reason: "deadline",
      });
    },
  );
  expect(attempts).toBe(1);
});

test("configuration, identité et titre hors contrat sont refusés avant le réseau", async () => {
  await fixture(
    () => {
      throw new Error("Aucune requête n’est attendue");
    },
    async (origin) => {
      for (const invalid of [
        origin.replace("127.0.0.1", "localhost"),
        origin.replace("http:", "https:"),
        `${origin}/api`,
        `${origin}/?test`,
        `${origin}\n`,
        "http://127.0.0.1:65536",
      ]) {
        expect(() => createOpenCodeV2Control({ origin: invalid, password })).toThrow(TypeError);
      }
      expect(() => createOpenCodeV2Control({ origin, password: `${password}\n` })).toThrow(
        TypeError,
      );
      const control = createOpenCodeV2Control({ origin, password });
      await expect(control.readSession("ses_invalid/extra")).rejects.toThrow(TypeError);
      await expect(control.createSession({ id, title: "" })).rejects.toThrow(TypeError);
    },
  );
});

// R2 (E9_PATH_PLAN.md 2.2): the real-task policy reads up to 64 messages, enough for all 18 calls
// of a run, and a larger transcript; the witness policy keeps its 20 messages and 64 KiB.
test("la politique de tâche réelle lit les 18 appels d’un run sans changer le témoin", async () => {
  const promptId = expectedOpenCodePromptId(id);
  const created = "2026-12-04T00:00:00.000Z";
  const page = (steps: number, text = "") => [
    { type: "user", id: promptId, text, time: { created } },
    ...Array.from({ length: steps }, (_, n) => ({
      type: "assistant",
      id: `msg_step_${n}`,
      content: [{ type: "text", text: n === steps - 1 ? "Done." : "read" }],
      time: { created, completed: created },
      finish: n === steps - 1 ? "stop" : "tool-calls",
    })),
    { type: "idle", id: "msg_idle", time: { created }, outcome: "succeeded" },
  ];
  const policies = {
    "witness-edit-v1": OPENCODE_WITNESS_EDIT_POLICY.permissions,
    "real-task-edit-v1": OPENCODE_REAL_TASK_EDIT_POLICY.permissions,
  };
  let transcript: unknown[] = [];
  const reads: string[] = [];
  const observe = async (policy: keyof typeof policies, messages: unknown[]) => {
    transcript = messages;
    let observed: unknown;
    await fixture(
      (request, response) => {
        if (request.url === `/api/session/${id}`)
          return json(response, { data: { ...detail, permissions: policies[policy] } });
        reads.push(request.url ?? "");
        json(response, { data: transcript, cursor: { previous: "first", next: "last" } });
      },
      async (origin) => {
        observed = await createOpenCodeV2Control({ origin, password, policy }).readExecution(
          id,
          promptId,
        );
      },
    );
    return observed;
  };
  const succeeded = { outcome: "terminal", terminal: "succeeded" };
  expect(OPENCODE_REAL_TASK_EDIT_POLICY).toEqual({
    id: "real-task-edit-v1",
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "**", effect: "allow" },
      { action: "edit", resource: "**", effect: "allow" },
      { action: "edit", resource: ".git/**", effect: "deny" },
      { action: "edit", resource: ".github/**", effect: "deny" },
    ],
  });
  // User, 18 model steps, idle: 20 entries.
  await expect(observe("real-task-edit-v1", page(18))).resolves.toEqual(succeeded);
  await expect(observe("witness-edit-v1", page(18))).resolves.toEqual({
    outcome: "unknown",
    reason: "invalid-response",
  });
  await expect(observe("witness-edit-v1", page(17))).resolves.toEqual(succeeded);
  await expect(observe("real-task-edit-v1", page(62))).resolves.toEqual({
    outcome: "unknown",
    reason: "invalid-response",
  });
  expect(reads.map((url) => url.replace(`/api/session/${id}`, ""))).toEqual([
    "/message?order=asc&limit=64",
    "/message?order=asc&limit=20",
    "/message?order=asc&limit=20",
    "/message?order=asc&limit=64",
  ]);
  // A transcript past 64 KiB: within the real-task bound, refused for the witness.
  const large = page(2, "x".repeat(70_000));
  await expect(observe("real-task-edit-v1", large)).resolves.toEqual(succeeded);
  await expect(observe("witness-edit-v1", large)).resolves.toEqual({
    outcome: "unknown",
    reason: "response-limit",
  });
  await expect(observe("real-task-edit-v1", page(2, "x".repeat(80_000)))).resolves.toEqual({
    outcome: "unknown",
    reason: "response-limit",
  });
});
