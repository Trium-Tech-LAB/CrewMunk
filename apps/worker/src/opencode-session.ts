import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const brokerEntry = fileURLToPath(new URL("../../runner-broker/dist/main.js", import.meta.url));
const kind = "opencode-session-control";
const authorization = "e4-local-session-control/v1";
const scopedAuthorization = "e4-local-scoped-session-control/v1";
const observationAuthorization = "e4-local-scoped-execution-observation/v1";
const dispatchAuthorization = "e4-local-synthetic-prompt/v1";
// The scoped policies the broker knows (packages/executors): the witness, and R2's real task.
const policies = ["witness-edit-v1", "real-task-edit-v1"] as const;
type Policy = (typeof policies)[number];
const maxInputBytes = 8192;
const maxOutputBytes = 4096;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sessionIdPattern =
  /^ses_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Input = {
  stateDir: string;
  attemptId: string;
  capsuleId: string;
  origin: string;
  password: string;
  title: string;
  policy?: Policy;
};
type ObservationInput = Input & {
  policy: Policy;
  sessionId: string;
  promptId: string;
};
type Command = "opencode-session" | "opencode-observe" | "opencode-dispatch-recipe";

type BrokerFailure =
  | "broker-timeout"
  | "broker-unavailable"
  | "broker-invalid-response"
  | "broker-output-limit"
  | "broker-interrupted";
type BrokerResult = { code: 0 | 1; observation: Record<string, unknown> };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJson(chunks: Buffer[]): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function privateInput(
  signal: AbortSignal,
  command: Command,
): Promise<Input | ObservationInput> {
  if (process.stdin.isTTY || signal.aborted) throw new TypeError();
  const closeInput = () => process.stdin.destroy();
  const timer = setTimeout(closeInput, 5000);
  signal.addEventListener("abort", closeInput, { once: true });
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxInputBytes) throw new TypeError();
      chunks.push(bytes);
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const input = record(JSON.parse(raw));
    const bound = command !== "opencode-session";
    const requiredAuthorization =
      command === "opencode-dispatch-recipe"
        ? dispatchAuthorization
        : bound
          ? observationAuthorization
          : scopedAuthorization;
    const scoped = input?.authorization === requiredAuthorization;
    if (
      signal.aborted ||
      !input ||
      (bound && !scoped) ||
      (scoped
        ? !policies.includes(input.policy as Policy) || raw !== JSON.stringify(input)
        : input.authorization !== authorization || input.policy !== undefined) ||
      Object.keys(input).length !== (bound ? 10 : scoped ? 8 : 7) ||
      typeof input.attemptId !== "string" ||
      uuid.exec(input.attemptId)?.[0] !== input.attemptId ||
      typeof input.capsuleId !== "string" ||
      uuid.exec(input.capsuleId)?.[0] !== input.capsuleId ||
      typeof input.stateDir !== "string" ||
      typeof input.origin !== "string" ||
      typeof input.password !== "string" ||
      typeof input.title !== "string"
    )
      throw new TypeError();

    // The broker validates the paths, local transport, credentials and title before claiming.
    const capsule: Input = {
      stateDir: input.stateDir,
      attemptId: input.attemptId,
      capsuleId: input.capsuleId,
      origin: input.origin,
      password: input.password,
      title: input.title,
      ...(scoped && { policy: input.policy as Policy }),
    };
    if (!bound) return capsule;
    if (
      typeof input.sessionId !== "string" ||
      sessionIdPattern.exec(input.sessionId)?.[0] !== input.sessionId ||
      typeof input.promptId !== "string" ||
      /^msg_[a-f0-9]{24}$/.exec(input.promptId)?.[0] !== input.promptId
    )
      throw new TypeError();
    return {
      ...capsule,
      policy: input.policy as Policy,
      sessionId: input.sessionId,
      promptId: input.promptId,
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", closeInput);
  }
}

const refusalReasons = ["invalid-input", "state-unavailable", "state-conflict"];
const unknownReasons = ["aborted", "deadline", "transport", "invalid-response", "response-limit"];

function brokerObservation(
  chunks: Buffer[],
  code: number | null,
  input: Input | ObservationInput,
  command: Command,
): BrokerResult | undefined {
  const value = record(parseJson(chunks));
  if (!value) return;
  if (code === 1) {
    if (
      Object.keys(value).length === 2 &&
      value.outcome === "refused" &&
      typeof value.reason === "string" &&
      refusalReasons.includes(value.reason)
    )
      return { code, observation: value };
    return;
  }

  if (code !== 0 || value.policy !== input.policy) return;
  const bound = "sessionId" in input;
  const observing = value.operation === "observe";
  const dispatching = command === "opencode-dispatch-recipe" && value.operation === "dispatch";
  if (bound) {
    if (
      (!observing && !dispatching) ||
      value.sessionId !== input.sessionId ||
      value.promptId !== input.promptId
    )
      return;
  } else if (value.operation !== "read" && value.operation !== "create") return;
  const bindingFields = (input.policy === undefined ? 0 : 1) + (bound ? 2 : 0);
  const fields = Object.keys(value).length - bindingFields;
  const status = value.httpStatus;
  switch (value.outcome) {
    case "present": {
      const session = record(value.session);
      if (
        bound ||
        fields !== 3 ||
        session?.directory !== "/state/work" ||
        Object.keys(session).length !== 2 ||
        typeof session.id !== "string" ||
        sessionIdPattern.exec(session.id)?.[0] !== session.id
      )
        return;
      break;
    }
    case "missing":
      if (bound || fields !== 2 || value.operation !== "read") return;
      break;
    case "admitted":
      if (!dispatching || fields !== 2) return;
      break;
    case "absent":
    case "pending":
      if (!observing || fields !== 2) return;
      break;
    case "terminal":
      if (
        !observing ||
        fields !== 3 ||
        (value.terminal !== "succeeded" &&
          value.terminal !== "failed" &&
          value.terminal !== "interrupted")
      )
        return;
      break;
    case "denied":
      if (fields !== 3 || (status !== 401 && status !== 403)) return;
      break;
    case "unknown":
      if (
        value.reason === "http-status"
          ? fields !== 4 ||
            typeof status !== "number" ||
            !Number.isInteger(status) ||
            status < 100 ||
            status > 599
          : fields !== 3 ||
            typeof value.reason !== "string" ||
            !unknownReasons.includes(value.reason)
      )
        return;
      break;
    default:
      return;
  }
  return { code, observation: value };
}

function unknown(reason: BrokerFailure): BrokerResult {
  return { code: 1, observation: { outcome: "unknown", reason } };
}

function invokeBroker(
  input: Input | ObservationInput,
  command: Command,
  signal: AbortSignal,
): Promise<BrokerResult> {
  if (signal.aborted) return Promise.resolve(unknown("broker-interrupted"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [brokerEntry, command], {
      cwd: dirname(brokerEntry),
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: BrokerFailure | undefined;
    const stop = (reason: BrokerFailure) => {
      if (failure) return;
      failure = reason;
      child.stdin.destroy();
      child.kill("SIGKILL");
    };
    const interrupt = () => stop("broker-interrupted");
    const deadline = setTimeout(() => stop("broker-timeout"), 15_000);
    signal.addEventListener("abort", interrupt, { once: true });
    child.once("error", () => stop("broker-unavailable"));
    child.stdin.once("error", () => stop("broker-unavailable"));
    child.stdout.once("error", () => stop("broker-unavailable"));
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > maxOutputBytes) stop("broker-output-limit");
      else chunks.push(chunk);
    });
    child.once("close", (code, brokerSignal) => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", interrupt);
      if (failure || brokerSignal) {
        resolve(unknown(failure ?? "broker-interrupted"));
        return;
      }
      try {
        const observation = brokerObservation(chunks, code, input, command);
        if (observation) {
          resolve(observation);
          return;
        }
      } catch {
        // Broker output is untrusted and is never passed through on a parsing failure.
      }
      resolve(unknown("broker-invalid-response"));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export async function runOpenCodeSession(args: string[]) {
  const interrupted = new AbortController();
  const stop = () => interrupted.abort();
  const command = args[0];
  const resultKind =
    command === "opencode-observe"
      ? "opencode-execution-observation"
      : command === "opencode-dispatch-recipe"
        ? "opencode-prompt-dispatch-recipe"
        : kind;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    let input: Input | ObservationInput;
    try {
      // The trusted launcher must start bare Node with a clean environment. Node processes
      // runtime options before this entry point, so this check only prevents reading the frame.
      if (
        args.length !== 1 ||
        (command !== "opencode-session" &&
          command !== "opencode-observe" &&
          command !== "opencode-dispatch-recipe") ||
        process.execArgv.length !== 0 ||
        process.env.NODE_DEBUG ||
        process.env.NODE_OPTIONS
      )
        throw new TypeError();
      input = await privateInput(interrupted.signal, command);
    } catch {
      return {
        code: 1,
        payload: { kind: resultKind, observation: { outcome: "refused", reason: "invalid-input" } },
      };
    }
    let result: BrokerResult;
    try {
      result = await invokeBroker(input, command, interrupted.signal);
    } catch {
      result = unknown("broker-unavailable");
    }
    return {
      code: result.code,
      payload: {
        kind: resultKind,
        attemptId: input.attemptId,
        capsuleId: input.capsuleId,
        observation: result.observation,
      },
    };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
