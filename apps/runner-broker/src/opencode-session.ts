import { createHash } from "node:crypto";
import {
  constants,
  type Stats,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  type OpenCodeEditPolicy,
  createOpenCodeV2Control,
  expectedOpenCodePromptId,
  newOpenCodeSessionId,
  openCodeEditPolicy,
  syntheticOpenCodePromptSha256,
} from "@crewmunk/executors";

const format = "crewmunk-opencode-intention/v1";
const scopedFormat = "crewmunk-opencode-intention/v2";
const recipeDispatchFormat = "crewmunk-opencode-dispatch-recipe/v1";
const directory = "/state/work";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maxStateBytes = 1024;

type RefusalReason = "invalid-input" | "state-unavailable" | "state-conflict";

export class BrokerRefusal extends Error {
  constructor(readonly reason: RefusalReason) {
    super(reason);
  }
}

type Input = {
  stateDir: string;
  attemptId: string;
  capsuleId: string;
  origin: string;
  password: string;
  title: string;
  policy?: OpenCodeEditPolicy["id"];
};

type StateDir = Pick<Input, "stateDir">;

type Intent = {
  format: typeof format | typeof scopedFormat;
  attemptId: string;
  sessionId: string;
  parametersSha256: string;
};

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function validUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.exec(value)?.[0] === value;
}

function parseInput(value: unknown): Input {
  const record = object(value);
  const policy = openCodeEditPolicy(record?.policy);
  const scoped = policy !== undefined;
  if (
    !record ||
    Object.keys(record).length !== (scoped ? 7 : 6) ||
    (!scoped && record.policy !== undefined) ||
    typeof record.stateDir !== "string" ||
    !isAbsolute(record.stateDir) ||
    record.stateDir.includes("\0") ||
    !validUuid(record.attemptId) ||
    !validUuid(record.capsuleId) ||
    typeof record.origin !== "string" ||
    typeof record.password !== "string" ||
    typeof record.title !== "string" ||
    record.title.trim().length === 0 ||
    /[\p{Cc}\p{Cs}]/u.test(record.title) ||
    Buffer.byteLength(record.title) > 200
  )
    throw new BrokerRefusal("invalid-input");
  return {
    stateDir: record.stateDir,
    attemptId: record.attemptId,
    capsuleId: record.capsuleId,
    origin: record.origin,
    password: record.password,
    title: record.title,
    ...(policy && { policy: policy.id }),
  };
}

function intentFormat(input: Input) {
  return input.policy === undefined ? format : scopedFormat;
}

function parameterDigest(input: Input, sessionId: string) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        intentFormat(input),
        input.attemptId,
        input.capsuleId,
        sessionId,
        directory,
        new URL(input.origin).origin,
        input.title,
        ...(input.policy === undefined ? [] : [openCodeEditPolicy(input.policy)]),
      ]),
    )
    .digest("hex");
}

function sameFile(left: Stats, right: Stats) {
  return left.dev === right.dev && left.ino === right.ino;
}

function privateOwner(info: Stats, mode: number) {
  return info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
}

function assertDirectory(input: StateDir, fd: number) {
  const info = fstatSync(fd);
  if (
    !info.isDirectory() ||
    !privateOwner(info, 0o700) ||
    realpathSync(input.stateDir) !== input.stateDir ||
    !sameFile(info, lstatSync(input.stateDir))
  )
    throw new BrokerRefusal("state-unavailable");
}

function assertFile(file: string, fd: number) {
  const info = fstatSync(fd);
  if (
    !info.isFile() ||
    !privateOwner(info, 0o600) ||
    info.nlink !== 1 ||
    !sameFile(info, lstatSync(file))
  )
    throw new BrokerRefusal("state-unavailable");
  return info;
}

function readState(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = assertFile(file, fd);
    if (info.size < 1 || info.size > maxStateBytes) throw new BrokerRefusal("state-unavailable");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length !== info.size || assertFile(file, fd).size !== length)
      throw new BrokerRefusal("state-unavailable");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } catch (error) {
    if (object(error)?.code === "ENOENT") throw new BrokerRefusal("state-unavailable");
    throw error;
  } finally {
    closeSync(fd);
  }
}

function readIntent(file: string, input: Input): Intent {
  const raw = readState(file);
  const intent = object(JSON.parse(raw));
  if (
    !intent ||
    (intent.format !== format && intent.format !== scopedFormat) ||
    !validUuid(intent.attemptId) ||
    typeof intent.sessionId !== "string" ||
    !intent.sessionId.startsWith("ses_") ||
    !validUuid(intent.sessionId.slice(4)) ||
    typeof intent.parametersSha256 !== "string" ||
    /^[a-f0-9]{64}$/.exec(intent.parametersSha256)?.[0] !== intent.parametersSha256
  )
    throw new BrokerRefusal("state-unavailable");
  const parsed = {
    format: intent.format,
    attemptId: intent.attemptId,
    sessionId: intent.sessionId,
    parametersSha256: intent.parametersSha256,
  } as const;
  if (raw !== JSON.stringify(parsed)) throw new BrokerRefusal("state-unavailable");
  if (
    parsed.format !== intentFormat(input) ||
    parsed.attemptId !== input.attemptId ||
    parsed.parametersSha256 !== parameterDigest(input, parsed.sessionId)
  )
    throw new BrokerRefusal("state-conflict");
  return parsed;
}

function claim(input: Input): { operation: "create" | "read"; sessionId: string } {
  const dir = openSync(
    input.stateDir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    assertDirectory(input, dir);
    const file = join(input.stateDir, `opencode-${input.attemptId}.json`);
    let fd: number;
    try {
      fd = openSync(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (object(error)?.code !== "EEXIST") throw error;
      const current = readIntent(file, input);
      assertDirectory(input, dir);
      return { operation: "read", sessionId: current.sessionId };
    }
    // An exclusive claim stays consumed even if writing or either sync fails.
    try {
      assertFile(file, fd);
      const sessionId = newOpenCodeSessionId();
      const intent: Intent = {
        format: intentFormat(input),
        attemptId: input.attemptId,
        sessionId,
        parametersSha256: parameterDigest(input, sessionId),
      };
      writeFileSync(fd, JSON.stringify(intent));
      fsyncSync(fd);
      fsyncSync(dir);
      if (readIntent(file, input).sessionId !== sessionId)
        throw new BrokerRefusal("state-conflict");
      assertFile(file, fd);
      assertDirectory(input, dir);
      return { operation: "create", sessionId };
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir);
  }
}

function controlFor(input: Input) {
  try {
    return createOpenCodeV2Control({
      origin: input.origin,
      password: input.password,
      policy: input.policy,
    });
  } catch {
    throw new BrokerRefusal("invalid-input");
  }
}

export async function openCodeSession(value: unknown) {
  const input = parseInput(value);
  const control = controlFor(input);
  let claimed: ReturnType<typeof claim>;
  try {
    claimed = claim(input);
  } catch (error) {
    if (error instanceof BrokerRefusal) throw error;
    throw new BrokerRefusal("state-unavailable");
  }
  const { operation, sessionId } = claimed;
  const outcome =
    operation === "create"
      ? await control.createSession({ id: sessionId, title: input.title })
      : await control.readSession(sessionId);
  return { operation, ...(input.policy && { policy: input.policy }), ...outcome };
}

function parseObservation(value: unknown) {
  const request = object(value);
  if (!request) throw new BrokerRefusal("invalid-input");
  const { sessionId, promptId, ...capsule } = request;
  const input = parseInput(capsule);
  if (
    input.policy === undefined ||
    typeof sessionId !== "string" ||
    !sessionId.startsWith("ses_") ||
    !validUuid(sessionId.slice(4)) ||
    typeof promptId !== "string" ||
    /^msg_[a-f0-9]{24}$/.exec(promptId)?.[0] !== promptId
  )
    throw new BrokerRefusal("invalid-input");
  return { input, sessionId, promptId };
}

export function inStateDir<T>(input: StateDir, run: (dir: number) => T) {
  try {
    const dir = openSync(
      input.stateDir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      assertDirectory(input, dir);
      const result = run(dir);
      assertDirectory(input, dir);
      return result;
    } finally {
      closeSync(dir);
    }
  } catch (error) {
    if (error instanceof BrokerRefusal) throw error;
    throw new BrokerRefusal("state-unavailable");
  }
}

function expectedIntent(input: Input, sessionId: string, promptId: string) {
  const intent = readIntent(join(input.stateDir, `opencode-${input.attemptId}.json`), input);
  if (intent.sessionId !== sessionId || promptId !== expectedOpenCodePromptId(intent.sessionId))
    throw new BrokerRefusal("state-conflict");
  return intent;
}

export async function observeOpenCodeExecution(value: unknown) {
  const { input, sessionId, promptId } = parseObservation(value);
  const control = controlFor(input);
  inStateDir(input, () => expectedIntent(input, sessionId, promptId));
  return {
    operation: "observe",
    policy: input.policy,
    sessionId,
    promptId,
    ...(await control.readExecution(sessionId, promptId)),
  };
}

export function existingDispatch(file: string, expected: string) {
  try {
    if (readState(file) !== expected) throw new BrokerRefusal("state-conflict");
    return true;
  } catch (error) {
    if (object(error)?.code === "ENOENT") return false;
    throw error;
  }
}

export function claimDispatch(file: string, expected: string, dir: number) {
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (object(error)?.code === "EEXIST" && existingDispatch(file, expected)) return false;
    throw error;
  }
  // Any acquired path is consumed, including after write or sync failure.
  try {
    assertFile(file, fd);
    writeFileSync(fd, expected);
    fsyncSync(fd);
    fsyncSync(dir);
    if (!existingDispatch(file, expected)) throw new BrokerRefusal("state-conflict");
    assertFile(file, fd);
    return true;
  } finally {
    closeSync(fd);
  }
}

export async function dispatchOpenCodeRecipe(value: unknown) {
  const { input, sessionId, promptId } = parseObservation(value);
  const control = controlFor(input);
  const identity = { policy: input.policy, sessionId, promptId };
  const file = join(input.stateDir, `opencode-prompt-${input.attemptId}.json`);
  const requestSha256 = syntheticOpenCodePromptSha256(sessionId, promptId);
  const marker = () =>
    JSON.stringify({
      format: recipeDispatchFormat,
      attemptId: input.attemptId,
      sessionId,
      promptId,
      sessionParametersSha256: expectedIntent(input, sessionId, promptId).parametersSha256,
      requestSha256,
    });
  const read = async () => ({
    operation: "observe",
    ...identity,
    ...(await control.readExecution(sessionId, promptId)),
  });
  const { expected, exists } = inStateDir(input, () => {
    const expected = marker();
    return { expected, exists: existingDispatch(file, expected) };
  });
  if (exists) return read();

  const session = await control.readSession(sessionId);
  const operation = { operation: "dispatch", ...identity };
  if (session.outcome === "missing")
    return { ...operation, outcome: "unknown", reason: "invalid-response" };
  if (session.outcome !== "present") return { ...operation, ...session };
  const bridge = await control.prepareSyntheticPrompt(sessionId, promptId);
  if (bridge.outcome !== "fixture") return { ...operation, ...bridge };

  const owned = inStateDir(input, (dir) => {
    if (marker() !== expected) throw new BrokerRefusal("state-conflict");
    return claimDispatch(file, expected, dir);
  });
  return owned ? { ...operation, ...(await bridge.emit()) } : read();
}
