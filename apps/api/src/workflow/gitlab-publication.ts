import { z } from "zod";
import { GitReaderError, githubNumericId as nativeId } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";
import {
  GithubPublicationRejected,
  type PublicationSpec,
  type PublicationWriter,
  bindPublication,
  createPublicationPush,
} from "./github-publication.js";
import { gitlabRequest, readGitlabJson } from "./gitlab-api.js";
import {
  expectGitlabStatus,
  gitlabAccessLevel,
  gitlabMr,
  gitlabProjectPath,
  gitlabReads,
  hasGitlabQuickAction,
} from "./gitlab-pr.js";

const actor = z.object({ id: nativeId });
const mergeRequest = gitlabMr.extend({
  draft: z.boolean(),
  title: z.string(),
  description: z.string().nullable(),
  author: actor,
  merged_at: z.string().nullable(),
});
const summary = mergeRequest.pick({
  id: true,
  iid: true,
  source_project_id: true,
  target_project_id: true,
  source_branch: true,
});
export function gitlabDraftTitle(title: string) {
  return /^(?:draft:|\[draft\]|\(draft\))/i.test(title) ? title : `Draft: ${title}`;
}

function changed(): never {
  throw new GitReaderError("BRANCH_CHANGED");
}

export function createGitlabPublication(transport: typeof fetch = fetch) {
  const { get, pages, verifyProject, branchSha } = gitlabReads(transport);
  type Bound = ReturnType<typeof bindPublication>;

  function matches(mr: z.infer<typeof mergeRequest>, { target, spec, writer }: Bound) {
    return (
      mr.state === "opened" &&
      mr.draft &&
      mr.merged_at === null &&
      mr.author.id === writer.authorId &&
      mr.title === gitlabDraftTitle(spec.title) &&
      mr.description === spec.body &&
      [mr.project_id, mr.target_project_id, mr.source_project_id].every(
        (id) => `gitlab:${id}` === target.id,
      ) &&
      mr.source_branch === spec.branch &&
      mr.target_branch === spec.baseRef &&
      mr.sha === spec.candidateSha
    );
  }

  async function inspect(bound: Bound) {
    const { target, spec, writer } = bound;
    if (hasGitlabQuickAction(spec.body) || gitlabDraftTitle(spec.title).length > 255)
      throw new GitReaderError("DENIED");
    const signal = AbortSignal.timeout(20_000);
    const path = gitlabProjectPath(target);
    if ((await get("/user", actor, writer.token, signal)).id !== writer.authorId)
      throw new GitReaderError("DENIED");
    const info = await verifyProject(target, writer.token, signal);
    if (info.archived || !info.can_create_merge_request_in || gitlabAccessLevel(info) < 30)
      throw new GitReaderError("DENIED");
    if ((await branchSha(path, spec.baseRef, writer.token, signal)) !== spec.baseSha) changed();
    const current = await branchSha(path, spec.branch, writer.token, signal, true);
    if (current !== null && current !== spec.candidateSha) changed();
    // All states and bases: retargeting or closing the first MR must never authorize a second one.
    const query = new URLSearchParams({ scope: "all", state: "all", source_branch: spec.branch });
    let prNumber: number | null = null;
    for await (const row of pages(
      `${path}/merge_requests?${query}`,
      summary,
      writer.token,
      signal,
      2,
      2,
    )) {
      if (
        prNumber !== null ||
        current === null ||
        row.source_project_id !== info.id ||
        row.target_project_id !== info.id ||
        row.source_branch !== spec.branch
      )
        changed();
      const mr = await get(`${path}/merge_requests/${row.iid}`, mergeRequest, writer.token, signal);
      if (mr.id !== row.id || mr.iid !== row.iid || !matches(mr, bound)) changed();
      prNumber = mr.iid;
    }
    return { branchSha: current, prNumber };
  }

  return {
    async inspect(target: PrTarget, spec: PublicationSpec, writer: PublicationWriter) {
      return inspect(bindPublication(target, spec, writer, "gitlab"));
    },
    push: createPublicationPush("gitlab", transport, inspect),
    async draft(
      target: PrTarget,
      spec: PublicationSpec,
      writer: PublicationWriter,
      beforeSend: () => Promise<void>,
    ) {
      const bound = bindPublication(target, spec, writer, "gitlab");
      const state = await inspect(bound);
      if (state.branchSha !== bound.spec.candidateSha || state.prNumber !== null) changed();
      const path = `${gitlabProjectPath(bound.target)}/merge_requests`;
      const body = {
        source_branch: bound.spec.branch,
        target_branch: bound.spec.baseRef,
        title: gitlabDraftTitle(bound.spec.title),
        description: bound.spec.body,
      };
      await beforeSend();
      const response = await gitlabRequest(transport, path, {
        method: "POST",
        token: bound.writer.token,
        body,
      });
      if (
        [400, 403, 422].includes(response.status) &&
        !response.headers.has("retry-after") &&
        response.headers.get("ratelimit-remaining") !== "0"
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new GithubPublicationRejected(response.status === 403 ? "DENIED" : "BRANCH_CHANGED");
      }
      // A lost/malformed reply or a duplicate (409) must be reconciled by reading the draft.
      const mr = await readGitlabJson(await expectGitlabStatus(response, 201), mergeRequest);
      if (!matches(mr, bound)) throw new GitReaderError("UNAVAILABLE");
    },
  };
}
