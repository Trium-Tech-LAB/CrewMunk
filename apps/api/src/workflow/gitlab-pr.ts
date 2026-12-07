import { createHash } from "node:crypto";
import {
  ForgeRepositoryPathSchema,
  GitOriginSchema,
  GitlabRepositoryIdSchema,
} from "@crewmunk/contracts";
import { z } from "zod";
import { GitReaderError, githubNumericId as nativeId } from "./git-reader.js";
import {
  GithubPrDiffError,
  type PrFile,
  type PrTarget,
  type PrVersion,
  checkPatch,
  checkVersion,
  prPatchLimits,
} from "./github-pr.js";
import { gitlabDenied, gitlabRequest, readGitlabJson } from "./gitlab-api.js";

const { branch, repositoryId, visibility, sha } = GitOriginSchema.shape;
const liveSha = sha.refine((value) => !/^0+$/.test(value));
const iid = z.int().positive();
const targetSchema = z.object({
  id: GitlabRepositoryIdSchema,
  fullName: ForgeRepositoryPathSchema,
  visibility,
});
const feature = z.enum(["enabled", "private", "disabled"]);
const access = z.object({ access_level: z.int().min(0).max(50) });
const account = z.object({ id: nativeId });
const project = z.object({
  id: nativeId,
  path_with_namespace: ForgeRepositoryPathSchema,
  visibility,
  repository_access_level: feature,
  merge_requests_access_level: feature,
  archived: z.boolean(),
  can_create_merge_request_in: z.boolean().optional(),
  permissions: z
    .object({ project_access: access.nullable(), group_access: access.nullable() })
    .optional(),
  shared_with_groups: z.array(z.unknown()).optional(),
  namespace: z
    .object({ id: nativeId, full_path: z.string(), kind: z.enum(["group", "user"]) })
    .optional(),
});
const group = z.object({
  id: nativeId,
  full_path: z.string(),
  parent_id: nativeId.nullable(),
  shared_with_groups: z.array(z.unknown()),
});
const member = account.extend({
  access_level: access.shape.access_level,
  state: z.string().optional(),
  membership_state: z.string().optional(),
  expires_at: z.string().nullable().optional(),
  member_role_id: nativeId.nullable().optional(),
  member_role: z.object({ id: nativeId }).nullable().optional(),
});
const branchInfo = z.object({ name: branch, commit: z.object({ id: liveSha }) });
export const gitlabMr = z.object({
  id: nativeId,
  iid,
  project_id: nativeId,
  source_project_id: nativeId,
  target_project_id: nativeId,
  state: z.enum(["opened", "closed", "merged", "locked"]),
  source_branch: branch,
  target_branch: branch,
  sha: liveSha,
});
const diffRefs = z.object({ start_sha: liveSha, base_sha: liveSha, head_sha: liveSha });
const details = gitlabMr.extend({ diff_refs: diffRefs, changes_count: z.string() });
const filename = z
  .string()
  .min(1)
  .max(prPatchLimits.filenameChars)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u);
const mode = z.enum(["0", "000000", "100644", "100755", "120000", "160000"]);
const diff = z.object({
  old_path: filename,
  new_path: filename,
  a_mode: mode,
  b_mode: mode,
  new_file: z.boolean(),
  deleted_file: z.boolean(),
  renamed_file: z.boolean(),
  collapsed: z.literal(false),
  too_large: z.literal(false),
  diff: z
    .string()
    .min(1)
    .refine((s) => !s.includes("\0") && !/\p{Cs}/u.test(s)),
});
const note = z.object({
  id: nativeId,
  author: account,
  body: z.string(),
  system: z.boolean(),
  noteable_type: z.literal("MergeRequest"),
  noteable_id: nativeId,
  noteable_iid: iid,
  project_id: nativeId,
  internal: z.boolean(),
  confidential: z.boolean().optional(),
});

export function gitlabProjectPath(target: PrTarget) {
  if (!targetSchema.safeParse(target).success) throw new GitReaderError("DENIED");
  return `/projects/${target.id.slice("gitlab:".length)}`;
}

export function gitlabAccessLevel(info: z.infer<typeof project>) {
  return Math.max(
    info.permissions?.project_access?.access_level ?? 0,
    info.permissions?.group_access?.access_level ?? 0,
  );
}

// GitLab executes quick actions in notes and MR descriptions under the writer's identity.
export function hasGitlabQuickAction(body: string) {
  return body.split(/[\r\n\u2028\u2029]/).some((line) => /^\/[a-z_]/i.test(line.trimStart()));
}

export async function expectGitlabStatus(response: Response, status: number) {
  if (response.status === status) return response;
  await response.body?.cancel().catch(() => undefined);
  throw new GitReaderError(status === 200 && gitlabDenied(response) ? "DENIED" : "UNAVAILABLE");
}

export function gitlabReads(transport: typeof fetch) {
  async function get<T extends z.ZodType>(
    path: string,
    schema: T,
    token: string | undefined,
    signal: AbortSignal,
  ) {
    const response = await gitlabRequest(transport, path, { token, signal });
    return readGitlabJson(await expectGitlabStatus(response, 200), schema);
  }
  async function* pages<T extends z.ZodType>(
    path: string,
    schema: T,
    token: string | undefined,
    signal: AbortSignal,
    perPage: number,
    maxRows: number,
  ) {
    const list = z.array(schema).max(perPage);
    const separator = path.includes("?") ? "&" : "?";
    let seen = 0;
    let expectedCount: number | undefined;
    for (let page = 1; page <= Math.ceil(maxRows / perPage) + 1; page++) {
      const route = `${path}${separator}per_page=${perPage}&page=${page}`;
      const response = await expectGitlabStatus(
        await gitlabRequest(transport, route, { token, signal }),
        200,
      );
      const rows = await readGitlabJson(response, list);
      seen += rows.length;
      if (seen > maxRows) throw new GitReaderError("UNAVAILABLE");
      const current = response.headers.get("x-page");
      const next = response.headers.get("x-next-page");
      const size = response.headers.get("x-per-page");
      const last = response.headers.get("x-total-pages");
      if (
        (current !== null && current !== String(page)) ||
        (size !== null && size !== String(perPage)) ||
        (next && next !== String(page + 1)) ||
        (last !== null &&
          (!/^(0|[1-9]\d*)$/.test(last) || Number(last) > Math.ceil(maxRows / perPage)))
      )
        throw new GitReaderError("UNAVAILABLE");
      // The totals can be omitted on GitLab.com. When present, all pages must agree.
      const total = response.headers.get("x-total");
      if (total !== null) {
        if (
          !/^(0|[1-9]\d*)$/.test(total) ||
          Number(total) > maxRows ||
          (expectedCount !== undefined && expectedCount !== Number(total))
        )
          throw new GitReaderError("UNAVAILABLE");
        expectedCount = Number(total);
      }
      // Consume only the relation. Every destination is rebuilt on the fixed project and host.
      const relations =
        response.headers
          .get("link")
          ?.split(",")
          .map((part) =>
            /^\s*<[^<>]+>\s*;\s*rel="(next|prev|first|last)"\s*$/i.exec(part)?.[1]?.toLowerCase(),
          ) ?? [];
      const linkNext = relations.includes("next");
      if (
        relations.includes(undefined) ||
        (linkNext && next === "") ||
        ((linkNext || next) && (!rows.length || (last !== null && page >= Number(last))))
      )
        throw new GitReaderError("UNAVAILABLE");
      yield* rows;
      if (!linkNext && !next && rows.length < perPage) {
        if (
          (expectedCount !== undefined && expectedCount !== seen) ||
          (last !== null && page < Number(last))
        )
          throw new GitReaderError("UNAVAILABLE");
        return;
      }
    }
    throw new GitReaderError("UNAVAILABLE");
  }
  async function verifyProject(target: PrTarget, token: string | undefined, signal: AbortSignal) {
    if (target.visibility === "private" && !token) throw new GitReaderError("DENIED");
    const info = await get(gitlabProjectPath(target), project, token, signal);
    if (
      `gitlab:${info.id}` !== target.id ||
      info.path_with_namespace !== target.fullName ||
      info.visibility !== target.visibility ||
      info.repository_access_level === "disabled" ||
      info.merge_requests_access_level === "disabled" ||
      (target.visibility === "public" &&
        (info.repository_access_level !== "enabled" ||
          info.merge_requests_access_level !== "enabled"))
    )
      throw new GitReaderError("DENIED");
    return info;
  }
  async function branchSha(
    path: string,
    name: string,
    token: string | undefined,
    signal: AbortSignal,
    optional = false,
  ) {
    const response = await gitlabRequest(
      transport,
      `${path}/repository/branches/${encodeURIComponent(name)}`,
      { token, signal },
    );
    if (optional && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const data = await readGitlabJson(await expectGitlabStatus(response, 200), branchInfo);
    if (data.name !== name) throw new GitReaderError("BRANCH_CHANGED");
    return data.commit.id;
  }
  return { get, pages, branchSha, verifyProject };
}

export function createGitlabPr(transport: typeof fetch = fetch) {
  const { get, pages, verifyProject, branchSha } = gitlabReads(transport);

  async function readMr(
    target: PrTarget,
    number: number,
    token: string | undefined,
    signal: AbortSignal,
    historical = false,
  ) {
    if (!iid.safeParse(number).success) throw new GitReaderError("DENIED");
    const credential = target.visibility === "private" ? token : undefined;
    const projectPath = gitlabProjectPath(target);
    const targetInfo = await verifyProject(target, credential, signal);
    const path = `${projectPath}/merge_requests/${number}`;
    const data = await get(path, details, credential, signal);
    if (
      data.iid !== number ||
      data.project_id !== targetInfo.id ||
      data.target_project_id !== targetInfo.id ||
      data.sha !== data.diff_refs.head_sha ||
      (!historical && data.state !== "opened")
    )
      throw new GitReaderError("BRANCH_CHANGED");
    const sameProject = data.source_project_id === targetInfo.id;
    if (sameProject && data.target_branch === data.source_branch)
      throw new GitReaderError("BRANCH_CHANGED");
    // A delegation to the target never authorizes reading another private source project.
    const head = sameProject
      ? targetInfo
      : await get(`/projects/${data.source_project_id}`, project, undefined, signal);
    if (
      head.id !== data.source_project_id ||
      (!sameProject &&
        (head.visibility !== "public" ||
          head.repository_access_level !== "enabled" ||
          head.path_with_namespace.toLowerCase() === target.fullName.toLowerCase()))
    )
      throw new GitReaderError("DENIED");
    if (
      !historical &&
      ((await branchSha(projectPath, data.target_branch, credential, signal)) !==
        data.diff_refs.start_sha ||
        (await branchSha(
          `/projects/${head.id}`,
          data.source_branch,
          sameProject ? credential : undefined,
          signal,
        )) !== data.sha)
    )
      throw new GitReaderError("BRANCH_CHANGED");
    const version: PrVersion = {
      pullId: data.id,
      number,
      baseSha: data.diff_refs.start_sha,
      diffBaseSha: data.diff_refs.base_sha,
      headSha: data.sha,
      baseRef: data.target_branch,
      headRef: data.source_branch,
      headRepoId: `gitlab:${head.id}`,
      headFullName: head.path_with_namespace,
      headVisibility: head.visibility,
    };
    return { path, credential, version, data, archived: targetInfo.archived };
  }

  function checkBody(body: string, version: PrVersion, token: string, authorId: string) {
    const match = /<!-- crewmunk-review:([a-f0-9-]{36}) -->$/.exec(body);
    if (
      !token ||
      !repositoryId.safeParse(authorId).success ||
      !match ||
      !z.uuidv4().safeParse(match[1]).success ||
      body.indexOf("<!-- crewmunk-review:") !== match.index ||
      !body.endsWith(`Base ${version.baseSha} · Proposition ${version.headSha}\n\n${match[0]}`) ||
      Buffer.byteLength(body) > 65_536 ||
      body.includes("\0") ||
      /\p{Cs}/u.test(body) ||
      hasGitlabQuickAction(body)
    )
      throw new GitReaderError("DENIED");
    return match[0];
  }
  function sameNote(
    item: z.infer<typeof note>,
    version: PrVersion,
    target: PrTarget,
    authorId: string,
    body: string,
  ) {
    return (
      item.body === body &&
      !item.system &&
      !item.internal &&
      !item.confidential &&
      item.author.id === authorId &&
      item.noteable_id === version.pullId &&
      item.noteable_iid === version.number &&
      `gitlab:${item.project_id}` === target.id
    );
  }
  async function lookupNote(
    target: PrTarget,
    version: PrVersion,
    body: string,
    authorId: string,
    marker: string,
    path: string,
    token: string | undefined,
    signal: AbortSignal,
  ) {
    let found: string | null = null;
    const seen = new Set<string>();
    for await (const item of pages(`${path}/notes`, note, token, signal, 100, 500)) {
      if (seen.has(item.id)) throw new GitReaderError("UNAVAILABLE");
      seen.add(item.id);
      if (item.author.id === authorId && item.body.includes(marker)) {
        if (found || !sameNote(item, version, target, authorId, body))
          throw new GitReaderError("UNAVAILABLE");
        found = item.id;
      }
    }
    return found;
  }

  return {
    async inspect(target: PrTarget, number: number, readToken?: string): Promise<PrVersion> {
      return (await readMr(target, number, readToken, AbortSignal.timeout(15_000))).version;
    },
    async files(target: PrTarget, version: PrVersion, readToken?: string): Promise<PrFile[]> {
      const signal = AbortSignal.timeout(20_000);
      const before = await readMr(target, version.number, readToken, signal);
      checkVersion(before.version, version);
      const count = before.data.changes_count;
      if (/^\d+\+$/.test(count) || Number(count) > prPatchLimits.files)
        throw new GithubPrDiffError("diff_limit");
      if (!/^[1-9]\d*$/.test(count)) throw new GithubPrDiffError("incomplete_diff");
      const rows = new Map<string, PrFile>();
      const oldNames = new Set<string>();
      let bytes = 0;
      for await (const item of pages(
        `${before.path}/diffs`,
        z.unknown(),
        before.credential,
        signal,
        25,
        75,
      )) {
        const parsed = diff.safeParse(item);
        if (!parsed.success) throw new GithubPrDiffError("incomplete_diff");
        const row = parsed.data;
        if (
          rows.has(row.new_path) ||
          oldNames.has(row.old_path) ||
          row.renamed_file !== (row.old_path !== row.new_path) ||
          [row.new_file, row.deleted_file, row.renamed_file].filter(Boolean).length > 1 ||
          row.new_file !== /^0+$/.test(row.a_mode) ||
          row.deleted_file !== /^0+$/.test(row.b_mode)
        )
          throw new GithubPrDiffError("incomplete_diff");
        const changedMeta = row.renamed_file || row.a_mode !== row.b_mode;
        const patch = changedMeta
          ? `${JSON.stringify({ old_path: row.old_path, new_path: row.new_path, a_mode: row.a_mode, b_mode: row.b_mode })}\n${row.diff}`
          : row.diff;
        bytes += Buffer.byteLength(row.new_path) + Buffer.byteLength(patch);
        if (rows.size >= prPatchLimits.files || bytes > prPatchLimits.bytes)
          throw new GithubPrDiffError("diff_limit");
        checkPatch(row.diff);
        rows.set(row.new_path, { filename: row.new_path, patch });
        oldNames.add(row.old_path);
      }
      const after = await readMr(target, version.number, readToken, signal);
      checkVersion(after.version, version);
      if (rows.size !== Number(count) || count !== after.data.changes_count)
        throw new GithubPrDiffError("incomplete_diff");
      return [...rows.values()];
    },
    async audience(target: PrTarget, token?: string): Promise<string | null> {
      const signal = AbortSignal.timeout(15_000);
      const credential = target.visibility === "private" ? token : undefined;
      const info = await verifyProject(target, credential, signal);
      if (info.archived) return null;
      if (info.visibility === "public") return "public";
      if (!info.namespace || info.shared_with_groups?.length !== 0 || gitlabAccessLevel(info) < 40)
        return null;
      const namespace = info.namespace;
      if (
        namespace.full_path !== target.fullName.split("/").slice(0, -1).join("/") ||
        (namespace.kind === "user" && namespace.full_path.includes("/"))
      )
        return null;
      try {
        // An invited private group in an ancestor can change who sees the project.
        const groups: string[] = [];
        let groupPath = namespace.full_path;
        let groupId: string | null = namespace.kind === "group" ? namespace.id : null;
        while (groupId !== null) {
          if (groups.includes(groupId) || groups.length >= 20) return null;
          const data = await get(
            `/groups/${groupId}?with_projects=false`,
            group,
            credential,
            signal,
          );
          if (data.id !== groupId || data.full_path !== groupPath || data.shared_with_groups.length)
            return null;
          groups.push(groupId);
          groupId = data.parent_id;
          groupPath = groupPath.split("/").slice(0, -1).join("/");
          if ((groupId === null) !== (groupPath === "")) return null;
        }
        const reader = await get("/user", account, credential, signal);
        const members = new Map<string, z.infer<typeof member>>();
        for await (const m of pages(
          `${gitlabProjectPath(target)}/members/all`,
          member,
          credential,
          signal,
          100,
          1000,
        )) {
          if (members.has(m.id) || m.member_role || m.member_role_id) return null;
          members.set(m.id, m);
        }
        const self = members.get(reader.id);
        if (
          !self ||
          self.access_level < 40 ||
          (self.state !== undefined && self.state !== "active") ||
          (self.membership_state !== undefined && self.membership_state !== "active")
        )
          return null;
        const after = await verifyProject(target, credential, signal);
        if (
          after.archived ||
          after.namespace?.id !== namespace.id ||
          after.namespace.full_path !== namespace.full_path ||
          after.namespace.kind !== namespace.kind ||
          after.repository_access_level !== info.repository_access_level ||
          after.merge_requests_access_level !== info.merge_requests_access_level ||
          after.shared_with_groups?.length !== 0 ||
          gitlabAccessLevel(after) < 40
        )
          return null;
        return createHash("sha256")
          .update(
            JSON.stringify([
              target.id,
              info.repository_access_level,
              info.merge_requests_access_level,
              groups,
              [...members.keys()].sort().map((id) => members.get(id)),
            ]),
          )
          .digest("hex");
      } catch (error) {
        if (error instanceof GitReaderError) return null;
        throw error;
      }
    },
    async comment(
      target: PrTarget,
      version: PrVersion,
      body: string,
      token: string,
      authorId: string,
      beforeSend?: () => Promise<void>,
    ): Promise<string> {
      const marker = checkBody(body, version, token, authorId);
      const signal = AbortSignal.timeout(20_000);
      const current = await readMr(target, version.number, token, signal);
      checkVersion(current.version, version);
      if ((await get("/user", account, token, signal)).id !== authorId)
        throw new GitReaderError("DENIED");
      const found = await lookupNote(
        target,
        version,
        body,
        authorId,
        marker,
        current.path,
        current.credential,
        signal,
      );
      if (found) return found;
      const refreshed = await readMr(target, version.number, token, signal);
      checkVersion(refreshed.version, version);
      if (refreshed.archived) throw new GitReaderError("DENIED");
      await beforeSend?.();
      const response = await gitlabRequest(transport, `${current.path}/notes`, {
        method: "POST",
        token,
        signal,
        body: { body },
      });
      const posted = await readGitlabJson(await expectGitlabStatus(response, 201), note);
      if (!sameNote(posted, version, target, authorId, body))
        throw new GitReaderError("UNAVAILABLE");
      return posted.id;
    },
    async findComment(
      target: PrTarget,
      version: PrVersion,
      body: string,
      token: string,
      authorId: string,
    ): Promise<string | null> {
      const marker = checkBody(body, version, token, authorId);
      const signal = AbortSignal.timeout(20_000);
      const current = await readMr(target, version.number, token, signal, true);
      checkVersion(current.version, version, true);
      if ((await get("/user", account, token, signal)).id !== authorId)
        throw new GitReaderError("DENIED");
      const found = await lookupNote(
        target,
        version,
        body,
        authorId,
        marker,
        current.path,
        current.credential,
        signal,
      );
      checkVersion(
        (await readMr(target, version.number, token, signal, true)).version,
        version,
        true,
      );
      return found;
    },
  };
}
