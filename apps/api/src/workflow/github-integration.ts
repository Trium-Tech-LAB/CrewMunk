import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ForgeRepositoryIdSchema,
  ForgeRepositoryPathSchema,
  GitOriginSchema,
  GithubPublicationCommandSchema,
  PrNumberSchema,
  ProjectRepositorySchema,
  forgeForId,
} from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { GitReaderError, githubNumericId, readGithubJson } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";

const { visibility, branch: ref } = ProjectRepositorySchema.shape;
const { repositoryId: id, repository: fullName } = GitOriginSchema.shape;
const repository = z.object({ id, fullName, visibility });
const sha = GitOriginSchema.shape.sha.refine((value) => value !== "0".repeat(40));
const { digest } = GithubPublicationCommandSchema.shape;
const revision = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u);
const operationId = z.uuidv4().refine((value) => value === value.toLowerCase());
const observation = z.object({
  pullId: id,
  number: PrNumberSchema,
  baseRef: ref,
  baseSha: sha,
  headRef: ref,
  headSha: sha,
  headRepositoryId: ForgeRepositoryIdSchema.optional(),
  protection: z.enum(["protected", "unprotected", "unknown"]).optional(),
  supervision: z.enum(["requested", "clear", "unknown"]).optional(),
  state: z.enum(["draft", "open", "closed", "merged"]),
  mergeSha: sha.nullable(),
});
export type PullObservation = z.infer<typeof observation>;

export function nativeSupervision(labels: readonly string[] | null | undefined) {
  if (!labels) return "unknown";
  return labels.some((name) => name.toLowerCase() === "fusion-supervisee") ? "requested" : "clear";
}
const mergeTarget = z.object({
  projectId: z.uuid(),
  requestId: z.uuid(),
  repository: repository.extend({
    id: ForgeRepositoryIdSchema,
    fullName: ForgeRepositoryPathSchema,
  }),
  pull: observation,
  ruleRevision: revision,
  autoMerge: z
    .strictObject({
      policyRevision: revision,
      policyDigest: digest,
      mandateDigest: digest,
      diffDigest: digest,
      audience: z.union([z.literal("public"), digest]),
    })
    .optional(),
});
export type MergeTarget = z.infer<typeof mergeTarget>;
const gateSchema = z.strictObject({
  ruleDigest: digest,
  checksPassed: z.boolean(),
  reviewsApproved: z.boolean(),
  protected: z.boolean(),
  independent: z.boolean(),
});
export type MergeGate = z.infer<typeof gateSchema>;

const embedded = z.object({
  id: githubNumericId,
  full_name: fullName,
  private: z.boolean(),
  visibility: visibility.optional(),
});
const metadata = embedded.extend({ visibility });
const tip = z.object({ ref, sha, repo: embedded });
const githubPull = z.object({
  id: githubNumericId,
  number: PrNumberSchema,
  state: z.enum(["closed", "open"]),
  draft: z.boolean(),
  merged: z.boolean(),
  merged_at: z.iso.datetime({ offset: true }).nullable().optional(),
  merge_commit_sha: sha.nullish(),
  labels: z
    .array(z.object({ name: z.string().min(1) }))
    .nullish()
    .catch(undefined),
  base: tip,
  head: tip,
});

const echo = z.strictObject({
  nonce: operationId,
  target: z.unknown(),
  r0: z
    .strictObject({
      instance: z.enum(["github.com", "gitlab.com"]),
      activePolicyAtEffect: z.literal(true),
      activeMandateAtEffect: z.literal(true),
      actorAccessAndAudienceAtEffect: z.literal(true),
      independentR0DiffAtEffect: z.literal(true),
      noDeferredMerge: z.literal(true),
    })
    .optional(),
});
const qualification = echo.extend({
  assurances: z.strictObject({
    atomicTarget: z.literal(true),
    controlsAtEffect: z.literal(true),
    independentCheckOrigins: z.literal(true),
    noBypass: z.literal(true),
  }),
  gate: gateSchema,
});
const receipt = echo.extend({ ruleDigest: digest, operation: operationId });
const observedMerge = z.strictObject({
  state: z.literal("merged"),
  pullId: id,
  number: PrNumberSchema,
  baseRef: z.string(),
  headRef: z.string(),
  headSha: sha,
  mergeSha: sha,
});
const outcome = z.discriminatedUnion("outcome", [
  receipt.extend({
    outcome: z.literal("merged"),
    mergeSha: sha,
    observedMerge: observedMerge.optional(),
  }),
  receipt.extend({ outcome: z.literal("rejected"), written: z.literal(false) }),
]);

/** The authenticated guard definitively recorded this exact operation as rejected without a write. */
export class MergeRejected extends GitReaderError {}

function unavailable(): never {
  throw new GitReaderError("UNAVAILABLE");
}
function denied(): never {
  throw new GitReaderError("DENIED");
}
function changed(): never {
  throw new GitReaderError("BRANCH_CHANGED");
}

type Forge = ReturnType<typeof forgeForId>;

function guardConfig(forge: Forge) {
  const prefix =
    forge === "gitlab" ? "CREWMUNK_GITLAB_MERGE_GUARD_" : "CREWMUNK_GITHUB_MERGE_GUARD_";
  const origin = process.env[`${prefix}URL`];
  const token = process.env[`${prefix}TOKEN`];
  if (
    !origin ||
    origin.length > 2048 ||
    !token ||
    token.length > 1024 ||
    !/^[\w.~/+-]+=*$/.test(token)
  )
    return null;
  const url = URL.parse(origin);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.origin !== origin ||
    /(^|\.)(?:github|gitlab)\.com\.?$/.test(url.hostname)
  )
    return null;
  return { origin, token };
}
type Guard = NonNullable<ReturnType<typeof guardConfig>>;

function binding(input: MergeTarget, forge: Forge) {
  const parsed = mergeTarget.safeParse(input);
  if (!parsed.success) return denied();
  const { projectId, requestId, repository, pull, ruleRevision, autoMerge } = parsed.data;
  if (
    forgeForId(repository.id) !== forge ||
    (forge === "github" && !fullName.safeParse(repository.fullName).success) ||
    (autoMerge && (repository.visibility === "public") !== (autoMerge.audience === "public"))
  )
    return denied();
  // The single-repository merge mandate cannot authorize a fork's head.
  if (pull.headRepositoryId !== undefined) return null;
  if (pull.baseRef === pull.headRef || (pull.state === "merged") !== (pull.mergeSha !== null))
    return denied();
  // Fully qualified destinations are part of the CAS even when two branches point at the same SHA.
  return {
    instance: `${forge}.com`,
    projectId,
    requestId,
    repository,
    pull: {
      id: pull.pullId,
      number: pull.number,
      baseRef: `refs/heads/${pull.baseRef}`,
      baseSha: pull.baseSha,
      headRef: `refs/heads/${pull.headRef}`,
      headSha: pull.headSha,
    },
    ruleRevision,
    ...(autoMerge && { autoMerge }),
  };
}
type Bound = NonNullable<ReturnType<typeof binding>>;

function matchesChallenge(data: z.infer<typeof echo>, nonce: string, target: Bound) {
  return (
    data.nonce === nonce &&
    isDeepStrictEqual(data.target, target) &&
    (target.autoMerge ? data.r0?.instance === target.instance : data.r0 === undefined)
  );
}

function matchesRepo(actual: z.infer<typeof embedded>, expected: PrTarget) {
  return (
    actual.id === expected.id &&
    actual.full_name === expected.fullName &&
    actual.private === (expected.visibility === "private") &&
    (actual.visibility === undefined || actual.visibility === expected.visibility)
  );
}

function permitted(gate: MergeGate) {
  return gate.checksPassed && gate.reviewsApproved && gate.protected && gate.independent;
}

function discard(response: Response) {
  return response.body?.cancel().catch(() => undefined);
}

async function json<T extends z.ZodType>(
  response: Response,
  schema: T,
  limit: number,
): Promise<z.output<T>> {
  try {
    return schema.parse(await readGithubJson(response, limit));
  } catch {
    return unavailable();
  }
}

async function exchange(transport: typeof fetch, url: string, init: RequestInit) {
  let response: Response;
  try {
    response = await transport(url, {
      ...init,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
  } catch {
    return unavailable();
  }
  if (response.redirected || (response.url && response.url !== url)) {
    await discard(response);
    return unavailable();
  }
  return response;
}

export function createGithubIntegration(transport: typeof fetch = fetch) {
  async function observe(
    destination: PrTarget,
    pullNumber: number,
    readToken?: string,
    includeProtection = false,
    allowFork?: (repositoryId: string, fullName?: string) => Promise<boolean>,
  ): Promise<PullObservation> {
    const parsed = repository.safeParse(destination);
    if (!parsed.success || !PrNumberSchema.safeParse(pullNumber).success) return denied();
    const target = parsed.data;
    const token = target.visibility === "private" ? readToken : undefined;
    if (
      target.visibility === "private" &&
      (typeof token !== "string" || !/^[\w.-]{1,1024}$/.test(token))
    )
      return denied();
    const signal = AbortSignal.timeout(15_000);
    async function get<T extends z.ZodType>(path: string, schema: T, credential?: string) {
      const response = await exchange(transport, `https://api.github.com/repos/${path}`, {
        method: "GET",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "Crewmunk",
          ...(credential && { Authorization: `Bearer ${credential}` }),
        },
      });
      if (response.status !== 200) {
        await discard(response);
        const limited =
          response.headers.has("retry-after") ||
          response.headers.get("x-ratelimit-remaining") === "0";
        if (!limited && [401, 403, 404, 451].includes(response.status)) return denied();
        return unavailable();
      }
      return json(response, schema, 1024 * 1024);
    }
    if (!matchesRepo(await get(target.fullName, metadata, token), target)) return denied();
    const pull = await get(`${target.fullName}/pulls/${pullNumber}`, githubPull, token);
    if (!matchesRepo(pull.base.repo, target)) return denied();
    if (pull.number !== pullNumber) return changed();
    const head = pull.head.repo;
    const fork = head.id !== target.id;
    if (fork) {
      const source: PrTarget = { id: head.id, fullName: head.full_name, visibility: "public" };
      if (
        target.visibility !== "public" ||
        source.fullName.toLowerCase() === target.fullName.toLowerCase() ||
        !matchesRepo(head, source)
      )
        return denied();
      if (allowFork && !(await allowFork(head.id, head.full_name))) return denied();
      if (!matchesRepo(await get(source.fullName, metadata), source)) return denied();
    } else {
      if (!matchesRepo(head, target)) return denied();
      if (pull.base.ref === pull.head.ref) return changed();
    }
    if (
      (pull.merged && (pull.state !== "closed" || pull.draft || !pull.merge_commit_sha)) ||
      (pull.merged_at !== undefined && (pull.merged_at !== null) !== pull.merged)
    )
      return unavailable();
    const state = pull.state === "open" && pull.draft ? "draft" : pull.state;
    let protection: PullObservation["protection"];
    if (includeProtection) {
      const branch = await get(
        `${target.fullName}/branches/${encodeURIComponent(pull.base.ref)}`,
        z.object({
          name: ref,
          commit: z.object({ sha }),
          protected: z.boolean(),
        }),
        token,
      ).catch(() => null);
      protection =
        branch && branch.name === pull.base.ref && branch.commit.sha === pull.base.sha
          ? branch.protected
            ? "protected"
            : "unprotected"
          : "unknown";
    }
    return {
      ...(protection && {
        protection,
        supervision: nativeSupervision(pull.labels?.map((l) => l.name)),
      }),
      pullId: pull.id,
      number: pull.number,
      baseRef: pull.base.ref,
      baseSha: pull.base.sha,
      headRef: pull.head.ref,
      headSha: pull.head.sha,
      ...(fork && { headRepositoryId: head.id }),
      state: pull.merged ? "merged" : state,
      // GitHub also returns a test merge SHA on open and closed-unmerged pulls.
      mergeSha: pull.merged ? (pull.merge_commit_sha ?? null) : null,
    };
  }

  return { observe, ...createMergeGuard("github", transport) };
}

export function createMergeGuard(forge: Forge, transport: typeof fetch) {
  async function guardRequest(
    config: Guard,
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: object,
  ) {
    if (!isDeepStrictEqual(config, guardConfig(forge))) return unavailable();
    const nonce = randomUUID();
    const response = await exchange(transport, `${config.origin}${path}`, {
      method,
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${config.token}`,
        "X-Crewmunk-Nonce": nonce,
        ...(body && { "Content-Type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { nonce, response };
  }

  async function qualifyBound(config: Guard, target: Bound): Promise<MergeGate | null> {
    try {
      const version = target.autoMerge ? "v2" : "v1";
      const { nonce, response } = await guardRequest(config, "POST", `/${version}/qualifications`, {
        target,
      });
      if (response.status !== 200) {
        await discard(response);
        return null;
      }
      const data = await json(response, qualification, 16_384);
      if (!matchesChallenge(data, nonce, target) || !isDeepStrictEqual(config, guardConfig(forge)))
        return null;
      return data.gate;
    } catch {
      return null;
    }
  }

  async function sendOperation(
    config: Guard,
    method: "GET" | "PUT",
    target: Bound,
    ruleDigest: string,
    operation: string,
  ) {
    const body = method === "PUT" ? { target, ruleDigest, operation } : undefined;
    const version = target.autoMerge ? "v2" : "v1";
    const { nonce, response } = await guardRequest(
      config,
      method,
      `/${version}/operations/${operation}`,
      body,
    );
    if (method === "GET" && response.status === 404) {
      await discard(response);
      return null;
    }
    if (response.status !== 200 && response.status !== 409) {
      await discard(response);
      return unavailable();
    }
    const data = await json(response, outcome, 16_384);
    if (
      !matchesChallenge(data, nonce, target) ||
      data.operation !== operation ||
      data.ruleDigest !== ruleDigest ||
      !isDeepStrictEqual(config, guardConfig(forge))
    )
      return unavailable();
    if (response.status === 409 && data.outcome === "rejected")
      throw new MergeRejected("BRANCH_CHANGED");
    if (response.status !== 200 || data.outcome !== "merged") return unavailable();
    const expectedObservation =
      method === "GET" && target.autoMerge
        ? {
            state: "merged",
            pullId: target.pull.id,
            number: target.pull.number,
            baseRef: target.pull.baseRef,
            headRef: target.pull.headRef,
            headSha: target.pull.headSha,
            mergeSha: data.mergeSha,
          }
        : undefined;
    if (!isDeepStrictEqual(data.observedMerge, expectedObservation)) return unavailable();
    return { mergeSha: data.mergeSha };
  }

  return {
    guardIdentity(): string | null {
      const config = guardConfig(forge);
      return config && hashCanonical(["crewmunk-merge-guard-identity-v1", forge, config.origin]);
    },
    guardProfile(): string | null {
      const config = guardConfig(forge);
      return config && hashCanonical([`${forge}-merge-guard-v1`, config.origin, config.token]);
    },
    async qualify(input: MergeTarget): Promise<MergeGate | null> {
      const target = binding(input, forge);
      const config = guardConfig(forge);
      return target && config && input.pull.state === "open" ? qualifyBound(config, target) : null;
    },
    async integrate(
      input: MergeTarget,
      approved: MergeGate,
      operation: string,
      beforeSend: () => Promise<void>,
    ): Promise<{ mergeSha: string }> {
      const target = binding(input, forge);
      const gate = gateSchema.safeParse(approved);
      if (
        !target ||
        !gate.success ||
        !operationId.safeParse(operation).success ||
        typeof beforeSend !== "function"
      )
        return denied();
      if (input.pull.state !== "open" || !permitted(gate.data)) return changed();
      const config = guardConfig(forge);
      if (!config) return unavailable();
      const current = await qualifyBound(config, target);
      if (!current) return unavailable();
      if (!permitted(current) || current.ruleDigest !== gate.data.ruleDigest) return changed();
      await beforeSend();
      // This PUT delegates the comparison and independent controls at the instant of the write.
      return (
        (await sendOperation(config, "PUT", target, current.ruleDigest, operation)) ?? unavailable()
      );
    },
    async reconcile(
      input: MergeTarget,
      approved: MergeGate,
      operation: string,
    ): Promise<{ mergeSha: string } | null> {
      const target = binding(input, forge);
      const gate = gateSchema.safeParse(approved);
      if (!target || !gate.success || !operationId.safeParse(operation).success) return denied();
      const config = guardConfig(forge);
      if (!config) return unavailable();
      return sendOperation(config, "GET", target, gate.data.ruleDigest, operation);
    },
  };
}
