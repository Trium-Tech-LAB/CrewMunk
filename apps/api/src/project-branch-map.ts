import {
  BranchMapDetailSchema,
  BranchMapRepositoriesSchema,
  type BranchMapRepository,
  type BranchMapReview,
  ForgeRepositoryIdSchema,
  PrNumberSchema,
  ProjectIdParamsSchema,
  forgeForId,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AccessControl, E1Error } from "./access.js";
import type { TrackingServices } from "./github-tracking.js";
import {
  type CreatedRepository,
  GitReaderError,
  type GithubDirectory,
} from "./workflow/git-reader.js";

type Binding = BranchMapRepository & { associationId: string | null };
type LinkedReview = { number: number; ids: (string | null)[] };
const targetParams = ProjectIdParamsSchema.extend({ repositoryId: ForgeRepositoryIdSchema });
const reviewPageSize = 30;
const reviewPage = z.strictObject({
  before: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .transform(Number)
    .pipe(PrNumberSchema)
    .optional(),
});

async function inBatches<T, R>(items: T[], read: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 4)
    results.push(...(await Promise.all(items.slice(i, i + 4).map(read))));
  return results;
}

async function linkedReviews(client: PoolClient, project: string, repo: Binding, before?: number) {
  if (!repo.associationId) return [];
  const { rows } = await client.query<LinkedReview>(
    `SELECT pr_number AS number, array_agg(DISTINCT pull_id) AS ids FROM github_request_pulls
     WHERE project_id=$1 AND repository_id=$2 AND full_name=$3 AND visibility=$4 AND association_id=$5
     AND ($6::int IS NULL OR pr_number<$6) GROUP BY pr_number ORDER BY pr_number DESC`,
    [project, repo.id, repo.fullName, repo.visibility, repo.associationId, before ?? null],
  );
  return rows;
}

export function registerProjectBranchMap(
  app: FastifyInstance,
  access: AccessControl,
  directory: GithubDirectory,
  tracking?: Pick<TrackingServices, "github" | "gitlab">,
) {
  const base = "/api/e1/projects/:projectId/branch-map";
  const gate = { onRequest: access.gate() };

  // Snapshot SQL authority on both sides of the remote reads, outside of project locks.
  function scope(request: FastifyRequest, projectId: string, selected?: string, before?: number) {
    const identity = access.identity(request);
    const actor = identity.user.id;
    return access.transaction(
      request,
      projectId,
      async (client) => {
        const project = await access.projectFor(client, actor, projectId);
        const { rows: bindings } = await client.query<Binding>(
          `SELECT repository_id AS id, full_name AS "fullName", visibility, branch,
                'association' AS source, association_id AS "associationId"
         FROM project_github_repositories WHERE project_id=$1
         UNION ALL
         SELECT origin->>'repositoryId', origin->>'repository', origin->>'visibility',
                origin->>'branch', 'origin', NULL::uuid FROM project_git_origins g
         WHERE project_id=$1 AND NOT EXISTS (SELECT 1 FROM project_github_repositories b
           WHERE b.project_id=g.project_id AND b.repository_id=g.origin->>'repositoryId')
         ORDER BY "fullName", id`,
          [projectId],
        );
        const { rows: created } = await client.query<CreatedRepository>(
          `SELECT owner_id AS "ownerId", owner || '/' || name AS repository, repository_id AS "repositoryId"
         FROM github_repository_creations WHERE project_id=$1 AND actor_id=$2
         AND repository_id=ANY($3::text[])`,
          [projectId, actor, bindings.map((repo) => repo.id)],
        );
        const bound = bindings.find((repo) => repo.id === selected);
        if (selected && !bound) throw new E1Error("NOT_FOUND");
        const reviews =
          bound && tracking ? await linkedReviews(client, projectId, bound, before) : [];
        async function readable(repo: Binding) {
          const allowed = await directory(
            project.organization.id,
            actor,
            repo.id,
            created.filter((item) => item.repositoryId === repo.id),
            repo.fullName,
          );
          return async () =>
            (await allowed()).find(
              (entry) =>
                entry.id === repo.id &&
                entry.fullName === repo.fullName &&
                entry.visibility === repo.visibility,
            );
        }
        return { bindings, bound, reviews, readable };
      },
      "FOR SHARE",
    );
  }

  function matches(before: Binding, now: Binding | undefined) {
    return (
      !!now &&
      before.id === now.id &&
      before.fullName === now.fullName &&
      before.visibility === now.visibility &&
      before.associationId === now.associationId &&
      before.branch === now.branch &&
      before.source === now.source
    );
  }

  app.get(base, gate, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const first = await scope(request, projectId);
    let partial = false;
    const checks = await inBatches(first.bindings, async (binding) => {
      try {
        return { binding, current: await first.readable(binding) };
      } catch (cause) {
        if (!(cause instanceof GitReaderError)) throw cause;
        if (cause.code === "UNAVAILABLE") partial = true;
        return null;
      }
    });
    const checked = await scope(request, projectId);
    const visible = await inBatches(checks, async (check) => {
      if (!check || !(await check.current())) return null;
      const { binding } = check;
      const current = checked.bindings.find((r) => r.id === binding.id);
      if (!matches(binding, current)) return null;
      // A private forge can remove remote access while a slower repository is being checked.
      if (binding.visibility === "private") {
        try {
          if (!(await (await checked.readable(binding))())) return null;
        } catch (cause) {
          if (!(cause instanceof GitReaderError)) throw cause;
          if (cause.code === "UNAVAILABLE") partial = true;
          return null;
        }
      }
      return binding;
    });
    const last = await scope(request, projectId);
    return BranchMapRepositoriesSchema.parse({
      repositories: visible.flatMap((repo) => {
        if (
          !repo ||
          !matches(
            repo,
            last.bindings.find((r) => r.id === repo.id),
          )
        )
          return [];
        const { associationId: _id, ...item } = repo;
        return [item];
      }),
      partial: partial ? true : undefined,
    });
  });

  app.get(`${base}/:repositoryId`, gate, async (request) => {
    const { projectId, repositoryId } = targetParams.parse(request.params);
    const { before } = reviewPage.parse(request.query);
    const first = await scope(request, projectId, repositoryId, before);
    const bound = first.bound;
    if (!bound) throw new E1Error("NOT_FOUND");
    const repo = await (await first.readable(bound))();
    if (!repo) throw new E1Error("NOT_FOUND");
    const observer = forgeForId(repo.id) === "gitlab" ? tracking?.gitlab : tracking?.github;
    let authority = first;
    const allowedFork = async (id: string, fullName?: string) => {
      const source = authority.bindings.find(
        (item) =>
          item.id === id &&
          item.visibility === "public" &&
          (!fullName || item.fullName.toLowerCase() === fullName.toLowerCase()),
      );
      return !!source && !!(await (await authority.readable(source))());
    };
    let partial = false;
    async function observe(row: LinkedReview) {
      if (!observer || !repo) return null;
      try {
        const token = repo.visibility === "private" ? await repo.privateReadToken?.() : undefined;
        if (repo.visibility === "private" && !token) throw new GitReaderError("DENIED");
        const live = await observer.observe(
          { id: repo.id, fullName: repo.fullName, visibility: repo.visibility },
          row.number,
          token,
          false,
          allowedFork,
        );
        // Legacy publications can have no immutable pull ID; a conflicting ID is never reused.
        if (row.ids.some((id) => id !== null && id !== live.pullId)) return null;
        const { number, headRef, headSha, baseRef, baseSha, state, headRepositoryId } = live;
        const review: BranchMapReview = {
          number,
          headRef,
          headSha,
          baseRef,
          baseSha,
          state,
          externalHead: headRepositoryId !== undefined,
        };
        return { review, pullId: live.pullId, headRepositoryId };
      } catch (cause) {
        if (!(cause instanceof GitReaderError)) throw cause;
        if (cause.code === "UNAVAILABLE") partial = true;
        return null;
      }
    }
    async function heads() {
      try {
        return (await repo?.readBranches?.()) ?? null;
      } catch (cause) {
        if (!(cause instanceof GitReaderError)) throw cause;
        if (cause.code === "DENIED") throw new E1Error("NOT_FOUND");
        return null;
      }
    }
    async function visiblePage() {
      const observations = [];
      for (let i = 0; i < first.reviews.length; i += 4) {
        request.signal.throwIfAborted();
        const batch = await Promise.all(first.reviews.slice(i, i + 4).map(observe));
        for (const observation of batch) if (observation) observations.push(observation);
        // The pagination cursor and continuation reflect visible reviews only.
        if (observations.length > reviewPageSize) break;
      }
      return observations;
    }
    const [branches, observations] = await Promise.all([heads(), visiblePage()]);
    authority = await scope(request, projectId, repositoryId, before);
    if (!matches(bound, authority.bound)) throw new E1Error("NOT_FOUND");
    const allowed = await authority.readable(bound);
    if (!(await allowed())) throw new E1Error("NOT_FOUND");
    // Private review rights can be withdrawn independently from Contents:read.
    const confirmed =
      repo.visibility === "private"
        ? await inBatches(observations, async (item) => {
            const row = authority.reviews.find((r) => r.number === item.review.number);
            return row ? observe(row) : null;
          })
        : observations;
    const validForks = new Set<string>();
    for (const id of new Set(confirmed.flatMap((item) => item?.headRepositoryId ?? []))) {
      if (await allowedFork(id)) validForks.add(id);
    }
    if (!(await allowed())) throw new E1Error("NOT_FOUND");
    const last = await scope(request, projectId, repositoryId, before);
    if (!matches(bound, last.bound)) throw new E1Error("NOT_FOUND");
    const reviews = confirmed.flatMap((item) => {
      if (!item) return [];
      const row = last.reviews.find((r) => r.number === item.review.number);
      if (!row || row.ids.some((id) => id !== null && id !== item.pullId)) return [];
      if (item.headRepositoryId) {
        const source = first.bindings.find((r) => r.id === item.headRepositoryId);
        if (
          !validForks.has(item.headRepositoryId) ||
          !source ||
          !matches(
            source,
            last.bindings.find((r) => r.id === source.id),
          )
        )
          return [];
      }
      return [item.review];
    });
    return BranchMapDetailSchema.parse({
      repositoryId,
      branches,
      reviews: observer ? reviews.slice(0, reviewPageSize) : null,
      reviewsPartial: partial ? true : undefined,
      nextBefore: reviews.length > reviewPageSize ? reviews[reviewPageSize - 1]?.number : undefined,
    });
  });
}
