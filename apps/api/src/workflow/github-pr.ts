import { createHash } from "node:crypto";
import { GitOriginSchema } from "@crewmunk/contracts";
import { z } from "zod";
import { GitReaderError, githubNumericId, readGithubJson } from "./git-reader.js";

const { repository, repositoryId, visibility, branch, sha } = GitOriginSchema.shape;
const count = z.number().int().nonnegative();
const pullNumber = z.number().int().positive();
const targetSchema = z.object({ id: repositoryId, fullName: repository, visibility });
export type PrTarget = z.infer<typeof targetSchema>;
export type PrVersion = {
  pullId: string;
  number: number;
  baseSha: string;
  diffBaseSha?: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  headRepoId: string;
  headFullName: string;
  headVisibility: PrTarget["visibility"];
};
export type PrFile = { filename: string; patch: string };
export const prPatchLimits = { files: 64, bytes: 32 * 1024, filenameChars: 1024 } as const;
export class GithubPrDiffError extends GitReaderError {
  constructor(readonly reason: "incomplete_diff" | "diff_limit") {
    super("UNAVAILABLE");
  }
}

const embeddedRepo = z.object({
  id: githubNumericId,
  full_name: repository,
  private: z.boolean(),
  visibility: visibility.optional(),
});
const remoteRepo = embeddedRepo.extend({
  visibility,
  permissions: z.object({ admin: z.boolean() }).catch({ admin: false }),
});
const tip = z.object({ sha, ref: branch, repo: z.unknown() });
const pull = z.object({
  id: githubNumericId,
  number: pullNumber,
  state: z.enum(["open", "closed"]),
  base: tip,
  head: tip,
  changed_files: count,
  additions: count,
  deletions: count,
});
export const filename = z
  .string()
  .min(1)
  .max(prPatchLimits.filenameChars)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u);
const file = z
  .object({
    filename,
    previous_filename: filename.optional(),
    status: z.enum(["added", "modified", "removed", "renamed"]),
    additions: count,
    deletions: count,
    patch: z.string().min(1).refine(validText),
  })
  .refine((row) =>
    row.status === "renamed"
      ? row.previous_filename !== undefined && row.previous_filename !== row.filename
      : row.previous_filename === undefined,
  );
const review = z.object({
  id: githubNumericId,
  user: z.object({ id: githubNumericId }).nullable(),
  body: z.string().nullable(),
  state: z.string(),
  commit_id: sha.nullable(),
  pull_request_url: z.string(),
});
const githubAccount = z.object({ id: githubNumericId });
const reviewMarker =
  /<!-- crewmunk-review:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12} -->$/;

export function validText(value: string) {
  return !value.includes("\0") && !/\p{Cs}/u.test(value);
}

function repositoryPath(target: PrTarget) {
  if (!targetSchema.safeParse(target).success) throw new GitReaderError("DENIED");
  return `/repos/${target.fullName}`;
}

function repoIdentity(data: unknown): PrTarget {
  const result = embeddedRepo.safeParse(data);
  if (!result.success) throw new GitReaderError("DENIED");
  const meta = result.data;
  const actual = meta.private ? "private" : "public";
  if (meta.visibility !== undefined && meta.visibility !== actual)
    throw new GitReaderError("DENIED");
  return { id: meta.id, fullName: meta.full_name, visibility: actual };
}

function checkRepo(actual: PrTarget, expected: PrTarget) {
  if (
    actual.id !== expected.id ||
    actual.fullName !== expected.fullName ||
    actual.visibility !== expected.visibility
  )
    throw new GitReaderError("DENIED");
}

export function checkVersion(actual: PrVersion, expected: PrVersion, historical = false) {
  const keys = Object.keys(actual) as (keyof PrVersion)[];
  if (
    keys.some(
      (key) =>
        !(historical && (key === "headSha" || key === "baseSha" || key === "diffBaseSha")) &&
        actual[key] !== expected[key],
    )
  )
    throw new GitReaderError("BRANCH_CHANGED");
}

function checkReview(body: string, token: string, authorId: string) {
  const marker = reviewMarker.exec(body);
  if (
    !token ||
    !repositoryId.safeParse(authorId).success ||
    !marker ||
    marker.index + marker[0].length !== body.length ||
    body.indexOf("<!-- crewmunk-review:") !== marker.index ||
    Buffer.byteLength(body) > 65_536 ||
    !validText(body)
  )
    throw new GitReaderError("DENIED");
}

function matchesReview(
  data: z.infer<typeof review>,
  path: string,
  body: string,
  headSha: string,
  authorId: string,
) {
  return (
    data.state === "COMMENTED" &&
    data.body === body &&
    data.commit_id === headSha &&
    data.user?.id === authorId &&
    data.pull_request_url === `https://api.github.com${path}`
  );
}

export function checkPatch(patch: string, totals?: { additions: number; deletions: number }) {
  let oldLines = 0;
  let newLines = 0;
  let additions = 0;
  let deletions = 0;
  let hasHunk = false;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?=$|\s)/.exec(line);
      if (!header || oldLines || newLines) throw new GithubPrDiffError("incomplete_diff");
      oldLines = Number(header[1] ?? 1);
      newLines = Number(header[2] ?? 1);
      hasHunk = true;
    } else if (!hasHunk) {
      throw new GithubPrDiffError("incomplete_diff");
    } else if (line.startsWith("+")) {
      additions++;
      newLines--;
    } else if (line.startsWith("-")) {
      deletions++;
      oldLines--;
    } else if (line.startsWith(" ")) {
      oldLines--;
      newLines--;
    } else if (line !== "\\ No newline at end of file") {
      throw new GithubPrDiffError("incomplete_diff");
    }
    if (oldLines < 0 || newLines < 0) throw new GithubPrDiffError("incomplete_diff");
  }
  if (
    !hasHunk ||
    oldLines ||
    newLines ||
    (totals && (additions !== totals.additions || deletions !== totals.deletions)) ||
    !(additions + deletions)
  )
    throw new GithubPrDiffError("incomplete_diff");
}

export function createGithubPr(transport: typeof fetch = fetch) {
  async function request<T extends z.ZodType>(
    path: string,
    schema: T,
    token: string | undefined,
    signal: AbortSignal,
    write?: { event: "COMMENT"; commit_id: string; body: string },
  ) {
    if (token !== undefined && !/^[\w.-]{1,1024}$/.test(token)) throw new GitReaderError("DENIED");
    try {
      signal.throwIfAborted();
      const response = await transport(`https://api.github.com${path}`, {
        method: write ? "POST" : "GET",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "Crewmunk",
          "X-GitHub-Api-Version": "2026-03-10",
          ...(token && { Authorization: `Bearer ${token}` }),
          ...(write && { "Content-Type": "application/json" }),
        },
        ...(write && { body: JSON.stringify(write) }),
      });
      if (response.redirected || response.status !== 200) {
        await response.body?.cancel();
        const limited =
          response.headers.get("x-ratelimit-remaining") === "0" ||
          response.headers.has("retry-after");
        const denied =
          !response.redirected && !limited && [401, 403, 404, 451].includes(response.status);
        throw new GitReaderError(denied ? "DENIED" : "UNAVAILABLE");
      }
      const data = schema.parse(await readGithubJson(response));
      return { data, link: response.headers.get("link") };
    } catch (error) {
      if (error instanceof GitReaderError) throw error;
      throw new GitReaderError("UNAVAILABLE");
    }
  }

  async function* pages<T extends z.ZodType>(
    path: string,
    item: T,
    token: string | undefined,
    signal: AbortSignal,
    perPage: number,
    maxPages: number,
  ) {
    const list = z.array(item).max(perPage);
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= maxPages; page++) {
      const { data, link } = await request(
        `${path}${separator}per_page=${perPage}&page=${page}`,
        list,
        token,
        signal,
      );
      // Link targets are never used as request destinations, including when the request carries a token.
      const relations =
        link
          ?.split(",")
          .map((part) =>
            /^\s*<[^>]+>\s*;\s*rel="(next|prev|first|last)"\s*$/i.exec(part)?.[1]?.toLowerCase(),
          ) ?? [];
      if (relations.includes(undefined)) throw new GitReaderError("UNAVAILABLE");
      yield* data;
      if (!relations.includes("next")) return;
      if (!data.length) throw new GitReaderError("UNAVAILABLE");
    }
    throw new GitReaderError("UNAVAILABLE");
  }

  async function verifyRepo(target: PrTarget, token: string | undefined, signal: AbortSignal) {
    if (target.visibility === "private" && !token) throw new GitReaderError("DENIED");
    const { data } = await request(repositoryPath(target), remoteRepo, token, signal);
    checkRepo(repoIdentity(data), target);
    return data;
  }

  async function readPull(
    target: PrTarget,
    number: number,
    token: string | undefined,
    signal: AbortSignal,
    historical = false,
  ) {
    if (!pullNumber.safeParse(number).success) throw new GitReaderError("DENIED");
    const credential = target.visibility === "private" ? token : undefined;
    await verifyRepo(target, credential, signal);
    const path = `${repositoryPath(target)}/pulls/${number}`;
    const { data } = await request(path, pull, credential, signal);
    if (data.number !== number || (!historical && data.state !== "open"))
      throw new GitReaderError("BRANCH_CHANGED");
    checkRepo(repoIdentity(data.base.repo), target);
    const head = repoIdentity(data.head.repo);
    if (head.id === target.id) checkRepo(head, target);
    else {
      if (head.visibility !== "public") throw new GitReaderError("DENIED");
      await verifyRepo(head, undefined, signal);
    }
    const version: PrVersion = {
      pullId: data.id,
      number,
      baseSha: data.base.sha,
      headSha: data.head.sha,
      baseRef: data.base.ref,
      headRef: data.head.ref,
      headRepoId: head.id,
      headFullName: head.fullName,
      headVisibility: head.visibility,
    };
    return { path, credential, version, data };
  }

  return {
    async inspect(target: PrTarget, number: number, readToken?: string): Promise<PrVersion> {
      return (await readPull(target, number, readToken, AbortSignal.timeout(15_000))).version;
    },
    async files(target: PrTarget, version: PrVersion, readToken?: string): Promise<PrFile[]> {
      const signal = AbortSignal.timeout(20_000);
      const before = await readPull(target, version.number, readToken, signal);
      checkVersion(before.version, version);
      if (before.data.changed_files > prPatchLimits.files)
        throw new GithubPrDiffError("diff_limit");
      const rows = new Map<string, PrFile>();
      let bytes = 0;
      let additions = 0;
      let deletions = 0;
      for await (const item of pages(
        `${before.path}/files`,
        z.unknown(),
        before.credential,
        signal,
        25,
        3,
      )) {
        const parsed = file.safeParse(item);
        if (!parsed.success) throw new GithubPrDiffError("incomplete_diff");
        const row = parsed.data;
        const patch =
          row.previous_filename === undefined
            ? row.patch
            : `${JSON.stringify({ status: "renamed", previous_filename: row.previous_filename, filename: row.filename })}\n${row.patch}`;
        bytes += Buffer.byteLength(row.filename) + Buffer.byteLength(patch);
        if (bytes > prPatchLimits.bytes || rows.size >= prPatchLimits.files)
          throw new GithubPrDiffError("diff_limit");
        if (rows.has(row.filename)) throw new GithubPrDiffError("incomplete_diff");
        checkPatch(row.patch, row);
        rows.set(row.filename, { filename: row.filename, patch });
        additions += row.additions;
        deletions += row.deletions;
      }
      const after = await readPull(target, version.number, readToken, signal);
      checkVersion(after.version, version);
      for (const { data } of [before, after]) {
        if (
          rows.size !== data.changed_files ||
          additions !== data.additions ||
          deletions !== data.deletions
        )
          throw new GithubPrDiffError("incomplete_diff");
      }
      return [...rows.values()];
    },
    async audience(target: PrTarget, token?: string): Promise<string | null> {
      const signal = AbortSignal.timeout(15_000);
      const credential = target.visibility === "private" ? token : undefined;
      const before = await verifyRepo(target, credential, signal);
      if (target.visibility === "public") return "public";
      // GitHub's affiliation=all is relative to the caller's visibility of repository access.
      if (!before.permissions.admin) return null;
      const ids = new Set<string>();
      try {
        for await (const { id } of pages(
          `${repositoryPath(target)}/collaborators?affiliation=all`,
          githubAccount,
          credential,
          signal,
          100,
          10,
        )) {
          if (ids.has(id)) return null;
          ids.add(id);
        }
      } catch (error) {
        if (error instanceof GitReaderError) return null;
        throw error;
      }
      if (!ids.size) return null;
      const after = await verifyRepo(target, credential, signal);
      if (!after.permissions.admin) return null;
      return createHash("sha256")
        .update(JSON.stringify([target.id, ...[...ids].sort()]))
        .digest("hex");
    },
    async comment(
      target: PrTarget,
      version: PrVersion,
      body: string,
      commentToken: string,
      authorId: string,
      beforeSend?: () => Promise<void>,
    ): Promise<string> {
      checkReview(body, commentToken, authorId);
      const signal = AbortSignal.timeout(15_000);
      const current = await readPull(target, version.number, commentToken, signal);
      checkVersion(current.version, version);
      const { data: author } = await request("/user", githubAccount, commentToken, signal);
      if (author.id !== authorId) throw new GitReaderError("DENIED");
      await beforeSend?.();
      const { data } = await request(`${current.path}/reviews`, review, commentToken, signal, {
        event: "COMMENT",
        commit_id: current.version.headSha,
        body,
      });
      if (!matchesReview(data, current.path, body, current.version.headSha, authorId))
        throw new GitReaderError("UNAVAILABLE");
      return data.id;
    },
    async findComment(
      target: PrTarget,
      version: PrVersion,
      body: string,
      commentToken: string,
      authorId: string,
    ): Promise<string | null> {
      checkReview(body, commentToken, authorId);
      const signal = AbortSignal.timeout(20_000);
      const before = await readPull(target, version.number, commentToken, signal, true);
      checkVersion(before.version, version, true);
      let found: string | null = null;
      const seen = new Set<string>();
      for await (const item of pages(
        `${before.path}/reviews`,
        review,
        commentToken,
        signal,
        100,
        5,
      )) {
        if (seen.has(item.id)) throw new GitReaderError("UNAVAILABLE");
        seen.add(item.id);
        if (matchesReview(item, before.path, body, version.headSha, authorId)) {
          if (found) throw new GitReaderError("UNAVAILABLE");
          found = item.id;
        }
      }
      const after = await readPull(target, version.number, commentToken, signal, true);
      checkVersion(after.version, version, true);
      return found;
    },
  };
}
