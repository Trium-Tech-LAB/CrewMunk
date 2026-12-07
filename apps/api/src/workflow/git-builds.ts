import { createHash, randomUUID } from "node:crypto";
import {
  CorrectGitBuildBodySchema,
  CreateGitBuildBodySchema,
  type E3Capability,
  GitBuildResponseSchema,
  GitBuildsResponseSchema,
  GitOriginSchema,
  ProjectIdParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import type { ApplicationServices } from "../services.js";
import { readTransaction, transaction } from "./data.js";
import {
  GitBuildCleanupUnconfirmed,
  type GitBuildResult,
  buildGitCandidate,
  removeInterruptedGuests,
} from "./git-build-executor.js";
import {
  type GitReader,
  GitReaderError,
  GitSourceError,
  type GitSourceFile,
} from "./git-reader.js";
import { registerIdeaDevelopment } from "./idea-development.js";
import { registerPilot } from "./pilot.js";
import type { SnapshotStore } from "./storage.js";

import {
  type BuildRow,
  type CorrectionCommand,
  buildDto,
  buildFields,
  checkBuildReplay,
  correctedBuildRoute,
  prepareCorrection,
  recipeParams,
  recordGitTrialOpen,
  recordRecipe,
  registerGitRecipes,
  sendCandidateHtml,
} from "./git-recipes.js";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type GitBuildLease = { client: PoolClient; lost: AbortSignal };

interface CandidateSource {
  sha: string;
  record?: (c: PoolClient, id: string) => Promise<unknown>;
  read: (signal: AbortSignal) => Promise<GitSourceFile[]>;
}
interface CandidateCommand {
  capability: E3Capability;
  replay: (c: PoolClient, row: BuildRow) => Promise<void>;
  prepare: (c: PoolClient, actor: string) => Promise<CandidateSource>;
  preflight?: (connection: PoolClient) => Promise<void>;
  recheck: (connection?: PoolClient) => Promise<unknown>;
  checkLocked?: (c: PoolClient, actor: string) => Promise<unknown>;
}
export type RunCandidate = (
  request: FastifyRequest,
  reply: FastifyReply,
  project: string,
  key: string,
  command: CandidateCommand,
) => Promise<{ build: ReturnType<typeof buildDto> }>;
export function registerGitBuilds(
  app: FastifyInstance,
  s: ApplicationServices,
  git: GitReader,
  store: SnapshotStore,
) {
  const path = "/api/e3/projects/:projectId/git-builds";
  const stop = new AbortController();
  app.addHook("preClose", async () => stop.abort());

  async function recoverInterruptedBuilds(client: PoolClient, lost: AbortSignal) {
    const { rows } = await client.query("SELECT id FROM project_git_builds WHERE status='running'");
    for (const { id } of rows) {
      lost.throwIfAborted();
      try {
        await removeInterruptedGuests(id, lost);
      } catch (error) {
        if (error instanceof GitBuildCleanupUnconfirmed) return false;
        throw error;
      }
      await client.query(
        "UPDATE project_git_builds SET status='failed',reason='interrupted' WHERE id=$1 AND status='running'",
        [id],
      );
    }
    return true;
  }

  // One lease across API processes bounds VM use and distinguishes abandoned attempts.
  async function withLease<T>(work: (lease?: GitBuildLease) => Promise<T>) {
    const client = await s.pool.connect();
    const lost = new AbortController();
    const onLoss = () => lost.abort();
    client.on("error", onLoss);
    client.on("end", onLoss);
    let reusable = false;
    try {
      const locked = (await client.query("SELECT pg_try_advisory_lock(77219,20) locked")).rows[0]
        .locked;
      lost.signal.throwIfAborted();
      if (locked) {
        if (await recoverInterruptedBuilds(client, lost.signal))
          return await work({ client, lost: lost.signal });
      } else reusable = true;
    } finally {
      client.removeListener("error", onLoss);
      client.removeListener("end", onLoss);
      client.release(!reusable);
    }
    return work();
  }
  app.addHook("onReady", async () => {
    await withLease(async () => {});
  });

  async function authorize(
    request: FastifyRequest,
    project: string,
    capability?: E3Capability,
    connection?: PoolClient,
    // A route that writes nothing (project.read only) reads in one snapshot, holding no lock.
    lockFree = false,
  ) {
    const readOrigin = async (c: PoolClient, actor: string) => {
      const row = (
        await c.query(
          "SELECT p.organization_id, g.origin FROM project_git_origins g JOIN projects p ON p.id=g.project_id WHERE g.project_id=$1",
          [project],
        )
      ).rows[0];
      if (!row) throw new E1Error("NOT_FOUND");
      return {
        org: row.organization_id as string,
        origin: GitOriginSchema.parse(row.origin),
        actor,
      };
    };
    const scope = lockFree
      ? await readTransaction(s, request, project, readOrigin)
      : await transaction(s, request, project, capability, readOrigin, connection);
    if (!(await git.canReadOrigin(scope.org, scope.origin, scope.actor)))
      throw new GitReaderError("DENIED");
    return scope;
  }

  app.get(path, { onRequest: s.access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    await authorize(request, projectId);
    return transaction(s, request, projectId, undefined, async (c, actor) => {
      const project = await s.access.projectFor(c, actor, projectId);
      const rows = await c.query(
        `SELECT ${buildFields} FROM project_git_builds b WHERE project_id=$1 AND NOT EXISTS (SELECT 1 FROM project_git_build_recipes r WHERE r.build_id=b.id) ORDER BY created_at DESC,id`,
        [projectId],
      );
      return GitBuildsResponseSchema.parse({
        builds: rows.rows.map(buildDto),
        canBuild: project.capabilities.includes("project.build_candidate"),
      });
    });
  });

  function attempt(c: PoolClient, p: string, actor: string, key: string) {
    return c.query(
      `SELECT ${buildFields} FROM project_git_builds b WHERE project_id=$1 AND actor_id=$2 AND request_key=$3`,
      [p, actor, key],
    );
  }
  const runCandidate: RunCandidate = async (
    request: FastifyRequest,
    reply: FastifyReply,
    p: string,
    requestKey: string,
    command: CandidateCommand,
  ) => {
    await command.recheck();
    return withLease(async (lease) => {
      function buildTransaction<T>(action: (client: PoolClient, actor: string) => Promise<T>) {
        lease?.lost.throwIfAborted();
        return transaction(s, request, p, command.capability, action, lease?.client);
      }
      const prior = await buildTransaction(async (c, actor) => {
        const row = (await attempt(c, p, actor, requestKey)).rows[0];
        if (row) await command.replay(c, row);
        return row;
      });
      if (prior) return GitBuildResponseSchema.parse({ build: buildDto(prior) });
      if (!lease) throw new WorkflowError("CAPACITY_BUSY");
      await command.preflight?.(lease.client);
      const { id, candidate } = await buildTransaction(async (c, actor) => {
        await requireOpenAdmissions(c);
        const { rows } = await c.query(
          "SELECT count(*)::int n FROM project_git_builds WHERE project_id=$1",
          [p],
        );
        if (rows[0].n >= 100) throw new WorkflowError("GIT_BUILD_LIMIT");
        const candidate = await command.prepare(c, actor);
        const id = randomUUID();
        await c.query(
          "INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status) VALUES($1,$2,$3,$4,$5,'running')",
          [id, p, actor, requestKey, candidate.sha],
        );
        await candidate.record?.(c, id);
        return { id, candidate };
      });
      const signal = AbortSignal.any([lease.lost, stop.signal]);
      let output: GitBuildResult;
      try {
        signal.throwIfAborted();
        const source = await candidate.read(signal);
        signal.throwIfAborted();
        await command.recheck(lease.client);
        await buildTransaction(requireOpenAdmissions);
        signal.throwIfAborted();
        output = await buildGitCandidate(id, source, signal);
      } catch (error) {
        if (error instanceof GitBuildCleanupUnconfirmed) throw error;
        output = {
          status: "failed",
          reason:
            error instanceof GitSourceError
              ? error.reason
              : error instanceof GitReaderError && error.code === "UNAVAILABLE"
                ? "source_unavailable"
                : "interrupted",
        };
      }
      try {
        lease.lost.throwIfAborted();
        await command.recheck(lease.client);
        const row = await buildTransaction(async (c, actor) => {
          await command.checkLocked?.(c, actor);
          const html = output.status === "ready" ? output.html : null;
          return (
            await c.query(
              `UPDATE project_git_builds AS b SET status=$2,reason=$3,exit_code=$4,html=$5,sha256=$6 WHERE id=$1 AND status='running' RETURNING ${buildFields}`,
              [
                id,
                output.status,
                output.status === "failed" ? output.reason : null,
                output.status === "failed" ? (output.exitCode ?? null) : null,
                html,
                html === null ? null : digest(html),
              ],
            )
          ).rows[0];
        });
        reply.code(201);
        return GitBuildResponseSchema.parse({ build: buildDto(row) });
      } catch (error) {
        // An uncertain COMMIT may already have settled this ID. Only close a still-running attempt.
        const connection = lease.lost.aborted ? s.pool : lease.client;
        await connection
          .query(
            "UPDATE project_git_builds SET status='failed',reason=$2,exit_code=$3 WHERE id=$1 AND status='running'",
            [
              id,
              !lease.lost.aborted && output.status === "failed" ? output.reason : "interrupted",
              !lease.lost.aborted && output.status === "failed" ? (output.exitCode ?? null) : null,
            ],
          )
          .catch(() => {});
        throw error;
      }
    });
  };
  async function build(
    request: FastifyRequest,
    reply: FastifyReply,
    p: string,
    key: string,
    cmd?: CorrectionCommand,
  ) {
    const cap = "project.build_candidate";
    const scope = await authorize(request, p, cap);
    const origin = cmd
      ? { ...scope.origin, sha: cmd.expectedSha, branch: cmd.branch }
      : scope.origin;
    return runCandidate(request, reply, p, key, {
      capability: cap,
      recheck: (connection) =>
        connection ? authorize(request, p, cap, connection) : Promise.resolve(scope),
      replay: (c, row) => checkBuildReplay(c, row, cmd),
      preflight: async (connection) => {
        if (!cmd) return;
        const grants = await transaction(
          s,
          request,
          p,
          cap,
          (c, actor) => prepareCorrection(c, p, actor, cmd),
          connection,
        );
        await git.verifyCorrection(
          scope.org,
          scope.origin,
          grants.parentSha,
          cmd.branch,
          cmd.expectedSha,
          scope.actor,
        );
        if (!(await git.canReadOrigin(scope.org, scope.origin, cmd.validatorId)))
          throw new E1Error("FORBIDDEN");
      },
      prepare: async (c, actor) => {
        const grants = cmd && (await prepareCorrection(c, p, actor, cmd));
        return {
          sha: origin.sha,
          read: (signal) => git.readSource(scope.org, origin, scope.actor, signal),
          ...(cmd &&
            grants && {
              record: (c: PoolClient, id: string) => recordRecipe(c, p, id, cmd, grants),
            }),
        };
      },
    });
  }
  app.post(path, { onRequest: s.access.gate(true) }, async (request, reply) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { requestKey } = CreateGitBuildBodySchema.parse(request.body);
    return build(request, reply, projectId, requestKey);
  });
  app.post(correctedBuildRoute, { onRequest: s.access.gate(true) }, async (request, reply) => {
    const { projectId, requestId } = recipeParams.parse(request.params);
    const cmd = CorrectGitBuildBodySchema.parse(request.body);
    return build(request, reply, projectId, cmd.requestKey, { ...cmd, requestId });
  });
  const participants = registerGitRecipes(app, s, git, authorize);
  registerPilot(app, s, git, authorize, participants);
  registerIdeaDevelopment(app, s, store, runCandidate);

  const preview = (receipt: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const { projectId: p, buildId } = ProjectIdParamsSchema.extend({ buildId: z.uuid() }).parse(
      request.params,
    );
    // The GET writes nothing, so it holds no project lock: it never waits behind a command.
    await authorize(request, p, undefined, undefined, !receipt);
    const read = async (c: PoolClient) => {
      const row = (
        await c.query(
          "SELECT html,sha256 FROM project_git_builds WHERE project_id=$1 AND id=$2 AND status='ready'",
          [p, buildId],
        )
      ).rows[0];
      if (!row) throw new E1Error("NOT_FOUND");
      if (digest(row.html) !== row.sha256) throw new WorkflowError("CONTENT_UNAVAILABLE");
      return row.html as string;
    };
    const html = receipt
      ? await transaction(s, request, p, undefined, async (c, actor, session) => {
          const html = await read(c);
          await recordGitTrialOpen(c, buildId, actor, session);
          return html;
        })
      : await readTransaction(s, request, p, read);
    return sendCandidateHtml(reply, html);
  };
  // The trial receipt is a write, so only the POST behind the origin and CSRF gate records it: a
  // cross-site navigation sends the SameSite=lax cookie with a GET, which only serves the page.
  app.get(`${path}/:buildId/preview`, { onRequest: s.access.gate() }, preview(false));
  app.post(`${path}/:buildId/preview`, { onRequest: s.access.gate(true) }, preview(true));

  return async function checkFailedBuild(request: FastifyRequest, p: string, id: string) {
    await authorize(request, p, "project.submit_requests");
    await transaction(s, request, p, "project.submit_requests", async (c) => {
      if (
        !(
          await c.query(
            "SELECT 1 FROM project_git_builds WHERE id=$1 AND project_id=$2 AND status='failed'",
            [id, p],
          )
        ).rowCount
      )
        throw new E1Error("NOT_FOUND");
    });
  };
}
