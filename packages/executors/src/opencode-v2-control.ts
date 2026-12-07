import { createHash, randomUUID } from "node:crypto";
import { request } from "node:http";

const host = "127.0.0.1";
const directory = "/state/work";
const sessionsPath = "/api/session";
const recipePrefix = "/_crewmunk/e4-synthetic/v1";
const recipeProfile = "crewmunk-local-wire-fixture/v1";
const recipeText = "CREWMUNK_WIRE_PUBLIC_INPUT";
const maxResponseBytes = 64 * 1024;
const maxTitleBytes = 200;

export const OPENCODE_WITNESS_EDIT_POLICY = Object.freeze({
  id: "witness-edit-v1",
  permissions: Object.freeze([
    Object.freeze({ action: "*", resource: "*", effect: "deny" }),
    Object.freeze({ action: "edit", resource: "witness.py", effect: "allow" }),
  ]),
} as const);

/** R2 (E9 real task, Q-R3): read and edit the exercise repository, never .git or .github. */
export const OPENCODE_REAL_TASK_EDIT_POLICY = Object.freeze({
  id: "real-task-edit-v1",
  permissions: Object.freeze([
    Object.freeze({ action: "*", resource: "*", effect: "deny" }),
    Object.freeze({ action: "read", resource: "**", effect: "allow" }),
    Object.freeze({ action: "edit", resource: "**", effect: "allow" }),
    Object.freeze({ action: "edit", resource: ".git/**", effect: "deny" }),
    Object.freeze({ action: "edit", resource: ".github/**", effect: "deny" }),
  ]),
} as const);

export type OpenCodeEditPolicy =
  | typeof OPENCODE_WITNESS_EDIT_POLICY
  | typeof OPENCODE_REAL_TASK_EDIT_POLICY;

// Each policy's transcript read. The witness keeps its 20 messages and 64 KiB. A real task's 18
// calls need 20 entries (user, steps, idle); its transcript reaches the worker in one guest frame
// of at most 96 KiB as base64 (quality/e4/sandbox/qualify_control.py), so at most 73,677 bytes.
const transcriptLimits = Object.freeze({
  [OPENCODE_WITNESS_EDIT_POLICY.id]: { messages: 20, bytes: maxResponseBytes },
  [OPENCODE_REAL_TASK_EDIT_POLICY.id]: { messages: 64, bytes: 72_000 },
});

/** The edit policy with this ID, or undefined. */
export function openCodeEditPolicy(id: unknown): OpenCodeEditPolicy | undefined {
  return id === OPENCODE_WITNESS_EDIT_POLICY.id
    ? OPENCODE_WITNESS_EDIT_POLICY
    : id === OPENCODE_REAL_TASK_EDIT_POLICY.id
      ? OPENCODE_REAL_TASK_EDIT_POLICY
      : undefined;
}

type UnknownReason =
  | "aborted"
  | "deadline"
  | "transport"
  | "http-status"
  | "invalid-response"
  | "response-limit";

export type OpenCodeControlFailure =
  | { outcome: "unknown"; reason: UnknownReason; httpStatus?: number }
  | { outcome: "denied"; httpStatus: 401 | 403 };

export interface OpenCodeSession {
  id: string;
  directory: typeof directory;
}

type Present = { outcome: "present"; session: OpenCodeSession };
type Missing = { outcome: "missing" };
type Interrupt = { outcome: "observed"; interrupted: boolean };
type ExecutionObservation =
  | { outcome: "absent" | "pending" }
  | { outcome: "terminal"; terminal: "succeeded" | "failed" | "interrupted" };

export type OpenCodeSessionResult = Present | OpenCodeControlFailure;
export type OpenCodeReadResult = Present | Missing | OpenCodeControlFailure;
export type OpenCodeInterruptResult = Interrupt | OpenCodeControlFailure;
export type OpenCodeExecutionResult = ExecutionObservation | OpenCodeControlFailure;

export interface OpenCodeV2Control {
  /** Persist the ID before calling. A present reply does not distinguish creation from existence. */
  createSession(
    input: { id: string; title: string },
    signal?: AbortSignal,
  ): Promise<OpenCodeSessionResult>;
  /** Reconcile only the saved ID. An absent observation does not authorize another create. */
  readSession(id: string, signal?: AbortSignal): Promise<OpenCodeReadResult>;
  /** Verify the scoped session and read its single expected prompt without redispatch. */
  readExecution(
    id: string,
    promptId: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeExecutionResult>;
  /** Verify the local-only recipe namespace before returning the single-use emission. */
  prepareSyntheticPrompt(
    id: string,
    promptId: string,
    signal?: AbortSignal,
  ): Promise<
    | {
        outcome: "fixture";
        /** Call only after sealing the emission durably. */
        emit: () => Promise<{ outcome: "admitted" } | OpenCodeControlFailure>;
      }
    | OpenCodeControlFailure
  >;
  /** A false acknowledgement only means the runtime reports no owned active execution. */
  interruptSession(id: string, signal?: AbortSignal): Promise<OpenCodeInterruptResult>;
}

type Permissions = OpenCodeEditPolicy["permissions"];
type Options = {
  origin: string;
  password: string;
  timeoutMs?: number;
  policy?: OpenCodeEditPolicy["id"];
};

export function newOpenCodeSessionId() {
  return `ses_${randomUUID()}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function exactPermissions(value: unknown, expected: Permissions): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    expected.every((rule, index) => {
      const actual = asRecord(value[index]);
      return (
        actual !== undefined &&
        Object.keys(actual).length === 3 &&
        actual.action === rule.action &&
        actual.resource === rule.resource &&
        actual.effect === rule.effect
      );
    })
  );
}

function sessionResponse(
  value: unknown,
  id: string,
  expectedTitle?: string,
  permissions?: Permissions,
): Present | undefined {
  const data = asRecord(asRecord(value)?.data);
  if (
    data?.id !== id ||
    typeof data.title !== "string" ||
    (expectedTitle !== undefined && data.title !== expectedTitle) ||
    asRecord(data.location)?.directory !== directory ||
    (permissions !== undefined && !exactPermissions(data.permissions, permissions))
  )
    return undefined;

  return { outcome: "present", session: { id, directory } };
}

function sessionPath(id: string) {
  if (typeof id !== "string" || /^ses_[A-Za-z0-9_-]{1,124}$/.exec(id)?.[0] !== id)
    throw new TypeError("Identité de session OpenCode invalide.");
  return `${sessionsPath}/${id}`;
}

/** A stable future dispatch identity derived from the session already sealed by the broker. */
export function expectedOpenCodePromptId(sessionId: string) {
  sessionPath(sessionId);
  const digest = createHash("sha256")
    .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
    .digest("hex");
  return `msg_${digest.slice(0, 24)}`;
}

function syntheticPromptRequest(id: string, promptId: string) {
  if (promptId !== expectedOpenCodePromptId(id))
    throw new TypeError("Identité de prompt OpenCode invalide.");
  return {
    path: `${recipePrefix}${sessionPath(id)}/prompt`,
    body: JSON.stringify({ id: promptId, text: recipeText }),
  };
}

export function syntheticOpenCodePromptSha256(id: string, promptId: string) {
  const { path, body } = syntheticPromptRequest(id, promptId);
  return createHash("sha256")
    .update(JSON.stringify(["POST", path, body]))
    .digest("hex");
}

function executionResponse(
  value: unknown,
  sessionId: string,
  promptId: string,
  messageLimit: number,
): ExecutionObservation | undefined {
  const response = asRecord(value);
  const messages = response?.data;
  const cursor = asRecord(response?.cursor);
  if (
    !cursor ||
    Object.keys(cursor).length !== 2 ||
    !Array.isArray(messages) ||
    messages.length >= messageLimit
  )
    return;
  if (messages.length === 0)
    return cursor.previous === null && cursor.next === null ? { outcome: "absent" } : undefined;
  // The v2.3.0 server emits both opaque cursors for every non-empty page, even a short one.
  if (
    typeof cursor.previous !== "string" ||
    !cursor.previous ||
    typeof cursor.next !== "string" ||
    !cursor.next
  )
    return;
  const entries = messages.map(asRecord);
  const ids = new Set<string>();
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.id !== "string" ||
      !entry.id.startsWith("msg_") ||
      entry.id.length === 4 ||
      ids.has(entry.id) ||
      !messageTime(asRecord(entry.time)?.created) ||
      ("sessionID" in entry && entry.sessionID !== sessionId)
    )
      return;
    ids.add(entry.id);
  }
  const [prompt, ...tail] = entries;
  if (prompt?.type !== "user" || prompt.id !== promptId || typeof prompt.text !== "string") return;
  const last = tail.at(-1);
  const ended = last?.type === "idle";
  const steps = ended ? tail.slice(0, -1) : tail;
  if (steps.some((entry) => entry?.type !== "assistant")) return;
  if (!ended) return { outcome: "pending" };
  const terminal = last.outcome;
  if (terminal === "failed" || terminal === "interrupted") return { outcome: "terminal", terminal };
  const answer = steps.at(-1);
  if (
    terminal === "succeeded" &&
    last.error == null &&
    answer?.finish === "stop" &&
    answer.error == null &&
    messageTime(asRecord(answer?.time)?.completed)
  )
    return { outcome: "terminal", terminal };
}

function messageTime(value: unknown) {
  return (
    (typeof value === "string" && Number.isFinite(Date.parse(value))) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

const unknown = (reason: UnknownReason): OpenCodeControlFailure => ({ outcome: "unknown", reason });

/** The broker keeps the private password in this client and exposes only normalized observations. */
export function createOpenCodeV2Control({
  origin,
  password,
  timeoutMs = 10_000,
  policy,
}: Options): OpenCodeV2Control {
  const address = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(origin);
  const port = Number(address?.[1]);
  if (
    !address ||
    address[0] !== origin ||
    port > 65535 ||
    typeof password !== "string" ||
    /^[A-Za-z0-9_-]{32,128}$/.exec(password)?.[0] !== password ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30_000 ||
    (policy !== undefined && openCodeEditPolicy(policy) === undefined)
  )
    throw new TypeError("Configuration du contrôle OpenCode invalide.");

  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const permissions = openCodeEditPolicy(policy)?.permissions;
  const transcript = policy === undefined ? undefined : transcriptLimits[policy];
  function exchange<T>({
    method,
    path,
    body,
    signal,
    parse,
    whenMissing,
    maxBytes = maxResponseBytes,
  }: {
    method: "GET" | "POST";
    path: string;
    body?: string;
    signal?: AbortSignal;
    parse: (value: unknown) => T | undefined;
    whenMissing?: (value: unknown) => T | undefined;
    maxBytes?: number;
  }): Promise<T | OpenCodeControlFailure> {
    if (signal?.aborted) return Promise.resolve(unknown("aborted"));
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;

    return new Promise((resolve) => {
      const lost = () =>
        resolve(unknown(signal?.aborted ? "aborted" : deadline.aborted ? "deadline" : "transport"));
      const outbound = request(
        {
          host,
          port,
          path,
          method,
          agent: false,
          signal: requestSignal,
          maxHeaderSize: 8192,
          headers: {
            Authorization: authorization,
            Accept: "application/json",
            ...(body !== undefined && {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }),
          },
        },
        (response) => {
          response.once("error", lost);
          if (requestSignal.aborted) {
            lost();
            response.destroy();
            return;
          }
          const code = response.statusCode;
          if (code !== 200 && (code !== 404 || whenMissing === undefined)) {
            if (code === 401 || code === 403) resolve({ outcome: "denied", httpStatus: code });
            else resolve({ outcome: "unknown", reason: "http-status", httpStatus: code });
            response.destroy();
            return;
          }

          if (
            response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
            "application/json"
          ) {
            resolve(unknown("invalid-response"));
            response.destroy();
            return;
          }
          if (Number(response.headers["content-length"]) > maxBytes) {
            resolve(unknown("response-limit"));
            response.destroy();
            return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              resolve(unknown("response-limit"));
              response.destroy();
            } else chunks.push(chunk);
          });
          response.once("end", () => {
            if (requestSignal.aborted || !response.complete) return lost();
            try {
              const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
              const decoded: unknown = JSON.parse(text);
              const observation = code === 404 ? whenMissing?.(decoded) : parse(decoded);
              resolve(observation ?? unknown("invalid-response"));
            } catch {
              resolve(unknown("invalid-response"));
            }
          });
        },
      );
      outbound.once("error", lost);
      outbound.end(body);
    });
  }

  async function readSession(id: string, signal?: AbortSignal) {
    return exchange<Present | Missing>({
      method: "GET",
      path: sessionPath(id),
      signal,
      parse: (value) => sessionResponse(value, id, undefined, permissions),
      whenMissing: (value) => {
        const error = asRecord(value);
        return error?._tag === "SessionNotFoundError" && error.sessionID === id
          ? { outcome: "missing" }
          : undefined;
      },
    });
  }

  return {
    async createSession({ id, title }, signal) {
      sessionPath(id);
      if (
        typeof title !== "string" ||
        title.trim().length === 0 ||
        /\p{Cc}/u.test(title) ||
        Buffer.byteLength(title) > maxTitleBytes
      )
        throw new TypeError("Titre de session OpenCode invalide.");
      return exchange({
        method: "POST",
        path: sessionsPath,
        body: JSON.stringify({ id, title, location: { directory }, permissions }),
        signal,
        parse: (value) => sessionResponse(value, id, title, permissions),
      });
    },
    readSession,
    async readExecution(id, promptId, signal) {
      if (!transcript || promptId !== expectedOpenCodePromptId(id))
        throw new TypeError("Identité de prompt OpenCode invalide.");
      const session = await readSession(id, signal);
      if (session.outcome === "missing") return unknown("invalid-response");
      if (session.outcome !== "present") return session;
      return exchange<ExecutionObservation>({
        method: "GET",
        path: `${sessionPath(id)}/message?order=asc&limit=${transcript.messages}`,
        signal,
        parse: (value) => executionResponse(value, id, promptId, transcript.messages),
        maxBytes: transcript.bytes,
      });
    },
    async prepareSyntheticPrompt(id, promptId, signal) {
      if (!permissions) throw new TypeError("Le témoin requiert une session OpenCode scellée.");
      const { path, body } = syntheticPromptRequest(id, promptId);
      const bridge = await exchange<{ outcome: "fixture" }>({
        method: "GET",
        path: `${recipePrefix}${sessionPath(id)}/profile`,
        signal,
        parse: (value) => {
          const data = asRecord(asRecord(value)?.data);
          return data?.profile === recipeProfile &&
            data.sessionID === id &&
            Object.keys(data).length === 2
            ? { outcome: "fixture" }
            : undefined;
        },
      });
      if (bridge.outcome !== "fixture") return bridge;
      let emitted = false;
      return {
        outcome: "fixture",
        async emit() {
          if (emitted) throw new TypeError("Émission de recette déjà consommée.");
          emitted = true;
          return exchange({
            method: "POST",
            path,
            body,
            signal,
            parse: (value) => {
              const data = asRecord(asRecord(value)?.data);
              return data?.id === promptId &&
                data.sessionID === id &&
                data.type === "user" &&
                asRecord(data.payload)?.text === recipeText &&
                messageTime(asRecord(data.time)?.created)
                ? { outcome: "admitted" }
                : undefined;
            },
          });
        },
      };
    },
    async interruptSession(id, signal) {
      return exchange<Interrupt>({
        method: "POST",
        path: `${sessionPath(id)}/interrupt?resume=false`,
        signal,
        parse: (value) => {
          const interrupted = asRecord(value)?.interrupted;
          return typeof interrupted === "boolean"
            ? { outcome: "observed", interrupted }
            : undefined;
        },
      });
    },
  };
}
