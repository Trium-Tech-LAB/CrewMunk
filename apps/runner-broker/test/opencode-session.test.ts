import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const attemptId = "9cf41a27-f28c-4018-8437-f8483e529e60";
const capsuleId = "4420b0d3-9183-46ae-8c5a-81039c9bcc8a";
const password = "synth-secret-for-private-loopback-only";
const title = "Titre confidentiel de la recette";
const sessionPattern = /^ses_[a-f0-9-]{36}$/;

type Probe = { code: number | null; signal: NodeJS.Signals | null; value: unknown };

function broker(
  payload: object,
  beforeEntry: string[] = [],
  command = "opencode-session",
): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...beforeEntry, entry, command], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.on("error", reject);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      try {
        resolve({ code, signal, value: stdout ? JSON.parse(stdout) : undefined });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

async function fixture(
  run: (setup: {
    input: {
      stateDir: string;
      attemptId: string;
      capsuleId: string;
      origin: string;
      password: string;
      title: string;
    };
    requests: string[];
    file: string;
  }) => Promise<void>,
  loseCreate = false,
) {
  const stateDir = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-broker-test-"));
  await chmod(stateDir, 0o700);
  const file = join(stateDir, `opencode-${attemptId}.json`);
  const requests: string[] = [];
  let created: { id: string; title: string; location: { directory: string } } | undefined;
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url === "/api/session") {
      const chunks: Buffer[] = [];
      for await (const bytes of request) chunks.push(Buffer.from(bytes));
      created = JSON.parse(Buffer.concat(chunks).toString());
      const marker = JSON.parse(await readFile(file, "utf8"));
      if (marker.sessionId !== created?.id) {
        response.writeHead(500).end();
      } else if (loseCreate) {
        response.destroy();
      } else response.end(JSON.stringify({ data: created }));
      return;
    }
    const id = request.url?.split("/").at(-1);
    if (request.method === "GET" && created && id === created.id) {
      response.end(JSON.stringify({ data: created }));
    } else if (
      request.method === "GET" &&
      created &&
      request.url === `/_crewmunk/e4-synthetic/v1/api/session/${created.id}/profile`
    ) {
      response.end(
        JSON.stringify({
          data: { profile: "crewmunk-local-wire-fixture/v1", sessionID: created.id },
        }),
      );
    } else if (
      request.method === "GET" &&
      created &&
      // The witness reads 20 messages, a real task 64 (R2).
      (request.url === `/api/session/${created.id}/message?order=asc&limit=20` ||
        request.url === `/api/session/${created.id}/message?order=asc&limit=64`)
    ) {
      response.end(JSON.stringify({ data: [], cursor: { previous: null, next: null } }));
    } else {
      response.writeHead(404).end(JSON.stringify({ _tag: "SessionNotFoundError", sessionID: id }));
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const input = {
      stateDir,
      attemptId,
      capsuleId,
      origin: `http://127.0.0.1:${port}`,
      password,
      title,
    };
    await run({ input, requests, file });
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(stateDir, { recursive: true, force: true });
  }
}

test("deux processus partagent une seule création et le reçu perdu se relit par ID", async () => {
  await fixture(async ({ input, file, requests }) => {
    const results = await Promise.all([broker(input), broker(input)]);
    const state = await readFile(file, "utf8");
    const marker = JSON.parse(state);
    expect(marker.sessionId).toMatch(sessionPattern);
    expect(state).not.toContain(title);
    expect(state).not.toContain(password);
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(input.stateDir)).toEqual([`opencode-${attemptId}.json`]);
    expect(results.map((result) => result.value)).toContainEqual({
      operation: "create",
      outcome: "unknown",
      reason: "transport",
    });
    const resumed = await broker(input);
    expect(resumed).toEqual({
      code: 0,
      signal: null,
      value: {
        operation: "read",
        outcome: "present",
        session: { id: marker.sessionId, directory: "/state/work" },
      },
    });
    expect(requests.filter((request) => request === "POST /api/session")).toHaveLength(1);
    expect(requests.filter((request) => request.startsWith("GET "))).toContain(
      `GET /api/session/${marker.sessionId}`,
    );
  }, true);
});

test("le dispatch ne peut rejoindre le pont avant les fsync et ne rejoue rien après un crash", async () => {
  for (const fault of ["sync", "crash"]) {
    await fixture(async ({ input, requests, file }) => {
      const capsule = { ...input, policy: "witness-edit-v1" };
      expect((await broker(capsule)).value).toMatchObject({
        operation: "create",
        outcome: "present",
      });
      const session = await readFile(file, "utf8");
      const { sessionId, parametersSha256 } = JSON.parse(session);
      const promptId = `msg_${createHash("sha256")
        .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
        .digest("hex")
        .slice(0, 24)}`;
      const bound = { ...capsule, sessionId, promptId };
      const preloader =
        fault === "sync"
          ? [
              "import fs from 'node:fs';",
              "import { syncBuiltinESMExports } from 'node:module';",
              "const realSync = fs.fsyncSync;",
              "fs.fsyncSync = (fd) => { if (fs.fstatSync(fd).isDirectory()) throw new Error('sync refusé'); realSync(fd); };",
              "syncBuiltinESMExports();",
            ]
          : [
              "import http from 'node:http';",
              "import { syncBuiltinESMExports } from 'node:module';",
              "const request = http.request;",
              "http.request = (...args) => args[0].method === 'POST' ? process.kill(process.pid, 'SIGKILL') : request(...args);",
              "syncBuiltinESMExports();",
            ];
      const attempt = await broker(
        bound,
        ["--import", `data:text/javascript,${encodeURIComponent(preloader.join("\n"))}`],
        "opencode-dispatch-recipe",
      );
      if (fault === "sync") {
        expect(attempt).toMatchObject({
          code: 1,
          value: { outcome: "refused", reason: "state-unavailable" },
        });
      } else expect(attempt.signal).toBe("SIGKILL");
      const path = `/api/session/${sessionId}`;
      const dispatchFile = join(input.stateDir, `opencode-prompt-${attemptId}.json`);
      const marker = await readFile(dispatchFile, "utf8");
      expect(JSON.parse(marker)).toMatchObject({
        attemptId,
        sessionId,
        promptId,
        sessionParametersSha256: parametersSha256,
      });
      expect((await lstat(dispatchFile)).mode & 0o777).toBe(0o600);
      const recovered = await broker(bound, [], "opencode-dispatch-recipe");
      expect(recovered).toMatchObject({
        code: 0,
        value: {
          operation: "observe",
          policy: capsule.policy,
          sessionId,
          promptId,
          outcome: "absent",
        },
      });
      expect(await readFile(dispatchFile, "utf8")).toBe(marker);
      expect(await readFile(file, "utf8")).toBe(session);
      expect(requests).toEqual([
        "POST /api/session",
        `GET ${path}`,
        `GET /_crewmunk/e4-synthetic/v1${path}/profile`,
        `GET ${path}`,
        `GET ${path}/message?order=asc&limit=20`,
      ]);
      await writeFile(dispatchFile, '{"partial":', { mode: 0o600 });
      expect(await broker(bound, [], "opencode-dispatch-recipe")).toMatchObject({
        code: 1,
        value: { outcome: "refused", reason: "state-conflict" },
      });
      expect(requests).toHaveLength(5);
    });
  }
});

test("un crash après le marqueur et avant le transport conserve seulement une reprise GET", async () => {
  await fixture(async ({ input, file, requests }) => {
    const preloader = [
      "import http from 'node:http';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "http.request = () => process.kill(process.pid, 'SIGKILL');",
      "syncBuiltinESMExports();",
    ].join("\n");
    const crashed = await broker(input, [
      "--import",
      `data:text/javascript,${encodeURIComponent(preloader)}`,
    ]);
    expect(crashed.signal).toBe("SIGKILL");
    const state = JSON.parse(await readFile(file, "utf8"));
    expect(state.sessionId).toMatch(sessionPattern);
    expect(requests).toEqual([]);
    for (let i = 0; i < 2; i++)
      expect((await broker(input)).value).toEqual({ operation: "read", outcome: "missing" });
    expect(requests).toEqual(Array(2).fill(`GET /api/session/${state.sessionId}`));
  });
});

test("un état partiel ou contradictoire ne déclenche aucune opération", async () => {
  await fixture(async ({ input, file, requests }) => {
    await writeFile(file, '{"format":', { mode: 0o600 });
    expect(await broker(input)).toMatchObject({ code: 1, value: { outcome: "refused" } });
    expect(await readFile(file, "utf8")).toBe('{"format":');
    expect(requests).toEqual([]);
  });
  await fixture(async ({ input, file, requests }) => {
    expect((await broker(input)).value).toMatchObject({ operation: "create", outcome: "present" });
    const stable = await readFile(file, "utf8");
    for (const changed of [
      { ...input, title: "Autre titre" },
      { ...input, capsuleId: "aa229533-77fb-49ab-a6ce-07a58dc32492" },
    ]) {
      expect(await broker(changed)).toMatchObject({ code: 1, value: { outcome: "refused" } });
    }
    expect(await readFile(file, "utf8")).toBe(stable);
    expect(requests).toEqual(["POST /api/session"]);
  });
});

test("une origine différente est refusée avant tout réseau, à capsule et titre constants", async () => {
  await fixture(async ({ input, requests }) => {
    expect((await broker(input)).value).toMatchObject({ operation: "create", outcome: "present" });
    await fixture(async ({ input: other, requests: otherRequests }) => {
      expect(await broker({ ...input, origin: other.origin })).toMatchObject({
        code: 1,
        value: { outcome: "refused", reason: "state-conflict" },
      });
      expect(otherRequests).toEqual([]);
    });
    expect(requests).toEqual(["POST /api/session"]);
    expect(
      (
        await broker({
          ...input,
          origin: `${input.origin}/`,
          password: "fixture-password-rotated-at-fixed-port",
        })
      ).value,
    ).toMatchObject({ operation: "read", outcome: "present" });
    expect(requests.filter((request) => request === "POST /api/session")).toHaveLength(1);
  });
});

test("un échec du fsync du dossier interdit le POST sans rendre le claim réutilisable", async () => {
  await fixture(async ({ input, file, requests }) => {
    const preloader = [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const realSync = fs.fsyncSync;",
      "fs.fsyncSync = (fd) => { if (fs.fstatSync(fd).isDirectory()) throw new Error('sync refusé'); realSync(fd); };",
      "syncBuiltinESMExports();",
    ].join("\n");
    expect(
      await broker(input, ["--import", `data:text/javascript,${encodeURIComponent(preloader)}`]),
    ).toMatchObject({ code: 1, value: { outcome: "refused", reason: "state-unavailable" } });
    const state = JSON.parse(await readFile(file, "utf8"));
    expect(requests).toEqual([]);
    expect((await broker(input)).value).toEqual({ operation: "read", outcome: "missing" });
    expect(requests).toEqual([`GET /api/session/${state.sessionId}`]);
  });
});

// R2 (E9_PATH_PLAN.md 2.2): the worker's broker shares the witness accept path; the real-task
// policy has its own five rules in the intent's digest and reads 64 messages.
test("la politique de tâche réelle suit le chemin du témoin avec ses règles et sa lecture à 64", async () => {
  await fixture(async ({ input, requests, file }) => {
    const policy = "real-task-edit-v1";
    const rules = [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "**", effect: "allow" },
      { action: "edit", resource: "**", effect: "allow" },
      { action: "edit", resource: ".git/**", effect: "deny" },
      { action: "edit", resource: ".github/**", effect: "deny" },
    ];
    const created = await broker({ ...input, policy });
    const marker = JSON.parse(await readFile(file, "utf8"));
    expect(created).toEqual({
      code: 0,
      signal: null,
      value: {
        operation: "create",
        policy,
        outcome: "present",
        session: { id: marker.sessionId, directory: "/state/work" },
      },
    });
    const format = "crewmunk-opencode-intention/v2";
    const parameters = [
      format,
      attemptId,
      capsuleId,
      marker.sessionId,
      "/state/work",
      input.origin,
      title,
      { id: policy, permissions: rules },
    ];
    expect(marker).toEqual({
      format,
      attemptId,
      sessionId: marker.sessionId,
      parametersSha256: createHash("sha256").update(JSON.stringify(parameters)).digest("hex"),
    });
    const promptId = `msg_${createHash("sha256")
      .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", marker.sessionId]))
      .digest("hex")
      .slice(0, 24)}`;
    const observed = await broker(
      { ...input, policy, sessionId: marker.sessionId, promptId },
      [],
      "opencode-observe",
    );
    expect(observed.value).toEqual({
      operation: "observe",
      policy,
      sessionId: marker.sessionId,
      promptId,
      outcome: "absent",
    });
    expect(requests).toEqual([
      "POST /api/session",
      `GET /api/session/${marker.sessionId}`,
      `GET /api/session/${marker.sessionId}/message?order=asc&limit=64`,
    ]);
    // Neither policy reads the other's session: the intent binds its rules.
    expect((await broker({ ...input, policy: "witness-edit-v1" })).value).toEqual({
      outcome: "refused",
      reason: "state-conflict",
    });
  });
});
