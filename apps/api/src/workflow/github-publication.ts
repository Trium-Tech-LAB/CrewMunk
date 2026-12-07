import {
  ForgeRepositoryPathSchema,
  GitOriginSchema,
  GitlabRepositoryIdSchema,
} from "@crewmunk/contracts";
import { z } from "zod";
import { GitReaderError, githubNumericId, readGithubJson } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";

export type PublicationSpec = z.infer<typeof specSchema>;
export type PublicationWriter = z.infer<typeof writerSchema>;
/** The forge explicitly rejected the sole ref command or draft creation. */
export class GithubPublicationRejected extends GitReaderError {}

const { repository, repositoryId, visibility, branch, sha } = GitOriginSchema.shape;
const targetSchema = z.object({ id: repositoryId, fullName: repository, visibility });
const writerSchema = z.object({
  token: z.string().regex(/^[\w.-]{1,1024}$/),
  authorId: repositoryId,
});
const branchPrefix = "crewmunk/";
const zero = "0".repeat(40);
const markerPrefix = "<!-- crewmunk-publication:";
const specSchema = z.object({
  branch: z
    .string()
    .startsWith(branchPrefix)
    .refine(
      (s) => z.uuidv4().safeParse(s.slice(branchPrefix.length)).success && s === s.toLowerCase(),
    ),
  baseRef: branch.refine((s) => s !== "HEAD" && !s.startsWith("-")),
  baseSha: sha.length(40),
  candidateSha: sha.length(40),
  title: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u),
  body: z
    .string()
    .max(65_536)
    .refine((s) => !s.includes("\0") && !/\p{Cs}/u.test(s) && Buffer.byteLength(s) <= 65_536),
});
const binding = z.object({ target: targetSchema, spec: specSchema, writer: writerSchema });
const gitlabBinding = binding.extend({
  target: targetSchema.extend({
    id: GitlabRepositoryIdSchema,
    fullName: ForgeRepositoryPathSchema,
  }),
});
const embeddedRepo = z.object({
  id: githubNumericId,
  full_name: repository,
  private: z.boolean(),
  visibility: visibility.optional(),
});
const repo = embeddedRepo.extend({
  visibility,
  permissions: z.object({ push: z.boolean() }),
  archived: z.boolean(),
  disabled: z.boolean(),
});
const actor = z.object({ id: githubNumericId });
const ref = z.object({ ref: z.string(), object: z.object({ type: z.literal("commit"), sha }) });
const tip = z.object({ ref: branch, sha, repo: embeddedRepo });
const pull = z.object({
  number: z.number().int().positive(),
  user: actor,
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  title: z.string(),
  body: z.string().nullable(),
  head: tip,
  base: tip,
  merged_at: z.string().nullable(),
});
const capabilityQuery = `query CrewmunkDraftCapability($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name, followRenames: false) {
    fullDatabaseId nameWithOwner visibility hasPullRequestsEnabled planFeatures { draftPullRequests }
  }
}`;
const capability = z.object({
  errors: z.never().optional(),
  data: z.object({
    repository: z.object({
      fullDatabaseId: githubNumericId,
      nameWithOwner: repository,
      visibility: z.enum(["PUBLIC", "PRIVATE"]),
      hasPullRequestsEnabled: z.boolean(),
      planFeatures: z.object({ draftPullRequests: z.boolean() }),
    }),
  }),
});

function changed(): never {
  throw new GitReaderError("BRANCH_CHANGED");
}
function denied(): never {
  throw new GitReaderError("DENIED");
}
function unavailable(): never {
  throw new GitReaderError("UNAVAILABLE");
}

export function bindPublication(
  target: PrTarget,
  proposal: PublicationSpec,
  writer: PublicationWriter,
  forge: "github" | "gitlab",
) {
  const checked = (forge === "github" ? binding : gitlabBinding).safeParse({
    target,
    spec: proposal,
    writer,
  });
  if (!checked.success) denied();
  const { spec } = checked.data;
  const marker = `${markerPrefix}${spec.branch.slice(branchPrefix.length)} -->`;
  if (
    spec.baseSha === zero ||
    spec.candidateSha === zero ||
    spec.baseSha === spec.candidateSha ||
    spec.branch === spec.baseRef ||
    !spec.title.trim() ||
    !spec.body.endsWith(`\n\n${marker}`) ||
    spec.body.indexOf(markerPrefix) !== spec.body.length - marker.length
  )
    denied();
  return checked.data;
}

function sameRepo(data: z.infer<typeof embeddedRepo>, target: PrTarget) {
  return (
    data.id === target.id &&
    data.full_name === target.fullName &&
    data.private === (target.visibility === "private") &&
    (data.visibility === undefined || data.visibility === target.visibility)
  );
}

function matches(
  p: z.infer<typeof pull>,
  target: PrTarget,
  spec: PublicationSpec,
  writer: PublicationWriter,
) {
  return (
    p.state === "open" &&
    p.draft &&
    p.merged_at === null &&
    p.user.id === writer.authorId &&
    p.title === spec.title &&
    p.body === spec.body &&
    sameRepo(p.base.repo, target) &&
    sameRepo(p.head.repo, target) &&
    p.base.ref === spec.baseRef &&
    p.base.sha === spec.baseSha &&
    p.head.ref === spec.branch &&
    p.head.sha === spec.candidateSha
  );
}

async function json<T extends z.ZodType>(response: Response, schema: T): Promise<z.output<T>> {
  try {
    return schema.parse(await readGithubJson(response));
  } catch {
    return unavailable();
  }
}

function discard(response: Response) {
  return response.body?.cancel().catch(() => undefined);
}

async function packets(response: Response, limit: number): Promise<(string | null)[]> {
  try {
    if (!response.body) return unavailable();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return unavailable();
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks, size);
    const frames: (string | null)[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (let i = 0; i < size; ) {
      const length = bytes.toString("latin1", i, i + 4);
      if (!/^[\da-f]{4}$/.test(length)) return unavailable();
      const n = Number.parseInt(length, 16);
      if (n === 0) {
        frames.push(null);
        i += 4;
        continue;
      }
      if (n < 4 || n > 65_520 || i + n > size) return unavailable();
      frames.push(decoder.decode(bytes.subarray(i + 4, i + n)).replace(/\n$/, ""));
      i += n;
    }
    return frames;
  } catch {
    return unavailable();
  }
}

function checkAdvertisement(lines: (string | null)[], spec: PublicationSpec) {
  const first = lines[2]?.split("\0");
  if (
    lines[0] !== "# service=git-receive-pack" ||
    lines[1] !== null ||
    lines.at(-1) !== null ||
    !first ||
    first.length !== 2 ||
    !first[0] ||
    !first[1]
  )
    unavailable();
  const caps = first[1].split(" ");
  if (
    !caps.includes("report-status") ||
    caps.some((s) => s.startsWith("object-format=") && s !== "object-format=sha1")
  )
    unavailable();
  const destination = `refs/heads/${spec.branch}`;
  let foundBase = false;
  for (const line of [first[0], ...lines.slice(3, -1)]) {
    const match = /^([0-9a-f]{40}) ([^\s\0]+)$/.exec(line ?? "");
    if (!match || !match[2]) unavailable();
    const name = match[2];
    if (
      name === destination ||
      name.startsWith(`${destination}/`) ||
      destination.startsWith(`${name}/`)
    )
      changed();
    if (name === `refs/heads/${spec.baseRef}`) {
      if (foundBase || match[1] !== spec.baseSha) changed();
      foundBase = true;
    }
  }
  if (!foundBase) changed();
}

async function exchange(
  transport: typeof fetch,
  url: string,
  init: RequestInit,
  status: number,
  optional = false,
) {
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
  if (response.status === status || (optional && response.status === 404)) return response;
  await discard(response);
  const limited =
    response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0";
  if (status === 201 && (response.status === 403 || response.status === 422)) {
    if (limited) throw new GithubPublicationRejected("UNAVAILABLE");
    throw new GithubPublicationRejected(response.status === 403 ? "DENIED" : "BRANCH_CHANGED");
  }
  // Other write failures require read-only reconciliation before drawing any conclusion.
  if (init.method === "POST" && !url.endsWith("/graphql")) return unavailable();
  if (!limited && [401, 403, 404, 451].includes(response.status)) return denied();
  return unavailable();
}

export function createPublicationPush(
  forge: "github" | "gitlab",
  transport: typeof fetch,
  inspect: (bound: ReturnType<typeof bindPublication>) => Promise<{ branchSha: string | null }>,
) {
  async function git(
    target: PrTarget,
    writer: PublicationWriter,
    signal: AbortSignal,
    body?: Buffer<ArrayBuffer>,
  ) {
    const mime = "application/x-git-receive-pack";
    const accept = `${mime}-${body ? "result" : "advertisement"}`;
    const service = body ? "git-receive-pack" : "info/refs?service=git-receive-pack";
    const response = await exchange(
      transport,
      `https://${forge}.com/${target.fullName}.git/${service}`,
      {
        method: body ? "POST" : "GET",
        signal,
        headers: {
          Accept: accept,
          Authorization: `Basic ${Buffer.from(`${forge === "github" ? "x-access-token" : "oauth2"}:${writer.token}`).toString("base64")}`,
          "User-Agent": "Crewmunk",
          ...(body && { "Content-Type": `${mime}-request` }),
        },
        ...(body && { body }),
      },
      200,
    );
    if (response.headers.get("content-type")?.split(";")[0] !== accept) {
      await discard(response);
      return unavailable();
    }
    return packets(response, body ? 8192 : 1024 * 1024);
  }

  return async function push(
    destination: PrTarget,
    proposal: PublicationSpec,
    credential: PublicationWriter,
    pack: Buffer,
    beforeSend: () => Promise<void>,
  ) {
    if (!Buffer.isBuffer(pack) || pack.length < 32 || pack.toString("latin1", 0, 4) !== "PACK")
      denied();
    const bound = bindPublication(destination, proposal, credential, forge);
    const { target, spec, writer } = bound;
    const name = `refs/heads/${spec.branch}`;
    const command = `${zero} ${spec.candidateSha} ${name}\0report-status\n`;
    const length = (Buffer.byteLength(command) + 4).toString(16).padStart(4, "0");
    const request = Buffer.concat([Buffer.from(`${length}${command}0000`), pack]);
    if ((await inspect(bound)).branchSha !== null) changed();
    checkAdvertisement(await git(target, writer, AbortSignal.timeout(15_000)), spec);
    await beforeSend();
    const result = await git(target, writer, AbortSignal.timeout(20_000), request);
    if (result.length !== 3 || result[0] !== "unpack ok" || result[2] !== null) unavailable();
    const refusal = `ng ${name} `;
    if (result[1]?.startsWith(refusal) && result[1].length > refusal.length)
      throw new GithubPublicationRejected("BRANCH_CHANGED");
    if (result[1] !== `ok ${name}`) unavailable();
  };
}

export function createGithubPublication(transport: typeof fetch = fetch) {
  function api(
    path: string,
    writer: PublicationWriter,
    signal: AbortSignal,
    data?: object,
    optional = false,
  ) {
    const creating = data !== undefined && path !== "/graphql";
    return exchange(
      transport,
      `https://api.github.com${path}`,
      {
        method: data ? "POST" : "GET",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${writer.token}`,
          "User-Agent": "Crewmunk",
          "X-GitHub-Api-Version": "2026-03-10",
          ...(data && { "Content-Type": "application/json" }),
        },
        ...(data && { body: JSON.stringify(data) }),
      },
      creating ? 201 : 200,
      optional,
    );
  }

  async function inspect({ target, spec, writer }: z.infer<typeof binding>) {
    const signal = AbortSignal.timeout(20_000);
    const path = `/repos/${target.fullName}`;
    const [owner, name] = target.fullName.split("/");
    if ((await json(await api("/user", writer, signal), actor)).id !== writer.authorId) denied();
    const info = await json(await api(path, writer, signal), repo);
    if (!sameRepo(info, target) || !info.permissions.push || info.archived || info.disabled)
      denied();
    const graph = await json(
      await api("/graphql", writer, signal, {
        query: capabilityQuery,
        variables: { owner, name },
      }),
      capability,
    );
    const feature = graph.data.repository;
    if (
      feature.fullDatabaseId !== target.id ||
      feature.nameWithOwner !== target.fullName ||
      feature.visibility !== target.visibility.toUpperCase() ||
      !feature.hasPullRequestsEnabled ||
      !feature.planFeatures.draftPullRequests
    )
      denied();

    async function branchSha(name: string, optional: boolean) {
      const suffix = name.split("/").map(encodeURIComponent).join("/");
      const response = await api(
        `${path}/git/ref/heads/${suffix}`,
        writer,
        signal,
        undefined,
        optional,
      );
      if (response.status === 404) {
        await discard(response);
        return null;
      }
      const data = await json(response, ref);
      if (data.ref !== `refs/heads/${name}`) changed();
      return data.object.sha;
    }
    if ((await branchSha(spec.baseRef, false)) !== spec.baseSha) changed();
    const current = await branchSha(spec.branch, true);
    if (current !== null && current !== spec.candidateSha) changed();

    async function findPull(base: boolean) {
      const params = new URLSearchParams({
        state: "all",
        head: `${owner}:${spec.branch}`,
        ...(base && { base: spec.baseRef }),
        per_page: "2",
      });
      const response = await api(`${path}/pulls?${params}`, writer, signal);
      if (response.headers.has("link")) {
        await discard(response);
        return changed();
      }
      const rows = await json(response, z.array(pull).max(2));
      if (rows.length > 1) changed();
      if (!rows[0]) return null;
      if (current !== spec.candidateSha || !matches(rows[0], target, spec, writer)) changed();
      return rows[0].number;
    }
    const number = await findPull(true);
    // A search constrained to the approved base would hide a closed or retargeted PR on another base.
    if ((await findPull(false)) !== number) changed();
    return { branchSha: current, prNumber: number };
  }

  return {
    async inspect(target: PrTarget, spec: PublicationSpec, writer: PublicationWriter) {
      return inspect(bindPublication(target, spec, writer, "github"));
    },
    push: createPublicationPush("github", transport, inspect),
    async draft(
      destination: PrTarget,
      proposal: PublicationSpec,
      credential: PublicationWriter,
      beforeSend: () => Promise<void>,
    ) {
      const bound = bindPublication(destination, proposal, credential, "github");
      const { target, spec, writer } = bound;
      const state = await inspect(bound);
      if (state.branchSha !== spec.candidateSha || state.prNumber !== null) changed();
      const data = {
        title: spec.title,
        body: spec.body,
        head: spec.branch,
        base: spec.baseRef,
        draft: true,
      };
      await beforeSend();
      const response = await api(
        `/repos/${target.fullName}/pulls`,
        writer,
        AbortSignal.timeout(15_000),
        data,
      );
      if (!matches(await json(response, pull), target, spec, writer)) unavailable();
    },
  };
}
export type GithubPublication = ReturnType<typeof createGithubPublication>;
