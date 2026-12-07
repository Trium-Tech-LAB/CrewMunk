import {
  type Capability,
  type ErrorCode,
  ErrorMessages,
  type ProjectDto,
  ProjectDtoSchema,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyRequest } from "fastify";
import { type E1RuntimeConfig, type createRuntimeAuth, secondFactorRequired } from "./auth.js";
import {
  assertRestoreClearance,
  requireRestoreClearance,
  restoreClearanceColumns,
} from "./restore-continuity.js";

type RuntimeAuth = ReturnType<typeof createRuntimeAuth>;
export type IdentitySession = NonNullable<Awaited<ReturnType<RuntimeAuth["api"]["getSession"]>>>;
declare module "fastify" {
  interface FastifyRequest {
    e1Session: IdentitySession | null;
  }
}
// COLLAB19, D67: what a restored copy still serves before its reconciliation, besides sign-in
// and sign-out: the session read and the second-factor routes (enrolment passes `enrolment`).
const clearanceFree = new Set(["/api/e1/session", "/api/e1/second-factor/reset"]);
// An id PostgreSQL cannot read as a uuid (a project, request, run...) names nothing. It never
// reaches SQL (it failed there, 22P02, as a 500): it answers as an unknown one does.
export const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class E1Error extends Error {
  constructor(readonly code: ErrorCode) {
    super(ErrorMessages[code]);
  }
}
export class AccessControl {
  constructor(
    private readonly pool: Pool,
    private readonly auth: RuntimeAuth,
    private readonly config: E1RuntimeConfig,
  ) {}
  identity = (request: FastifyRequest): IdentitySession => {
    if (!request.e1Session) throw new E1Error("UNAUTHENTICATED");
    return request.e1Session;
  };
  async requireCurrentSession(
    client: PoolClient,
    { session, user }: IdentitySession,
    options?: { lockUntilCommit: true },
  ) {
    const valid = await client.query(
      options?.lockUntilCommit
        ? `WITH locked_session AS MATERIALIZED (
             SELECT expires_at FROM session WHERE id=$1 AND user_id=$2 FOR SHARE
           )
           SELECT 1 FROM locked_session WHERE expires_at>clock_timestamp()`
        : "SELECT 1 FROM session WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
      [session.id, user.id],
    );
    if (!valid.rowCount) throw new E1Error("UNAUTHENTICATED");
  }
  // `enrolment` admits a session that has not proved a second factor: only sign-out and the
  // enrolment routes pass it, every other route refuses it where D10 requires MFA.
  gate =
    (mutation = false, requireSession = true, enrolment = false) =>
    async (request: FastifyRequest) => {
      if (
        mutation &&
        (request.headers.origin !== this.config.webOrigin ||
          request.headers["x-crewmunk-csrf"] !== "1")
      )
        throw new E1Error("ORIGIN_NOT_ALLOWED");
      if (requireSession) {
        request.e1Session = await this.auth.api.getSession({
          headers: fromNodeHeaders(request.headers),
          query: { disableCookieCache: true },
        });
        const { user, session } = this.identity(request);
        // M3: the proof is the session's, so a password-only session never passes, even once the
        // account is enrolled (it then signs in again). better-auth copies session fields into the
        // session it creates on a factor reset, so the account flag is required as well.
        if (
          !enrolment &&
          !(user.twoFactorEnabled && session.secondFactorAt) &&
          secondFactorRequired(this.config)
        )
          throw new E1Error(
            user.twoFactorEnabled ? "UNAUTHENTICATED" : "SECOND_FACTOR_ENROLMENT_REQUIRED",
          );
        // COLLAB19: every other session route, so the route inventory covers the quarantine.
        if (!enrolment && !clearanceFree.has(request.routeOptions.url ?? ""))
          await requireRestoreClearance(this.pool, user.id);
      }
    };
  // `settings` adds the D33 phase and the D37 formal roles switch (representation 3 reads).
  accessibleProjects = async (
    connection: Pool | PoolClient,
    userId: string,
    projectId?: string,
    settings = false,
  ): Promise<ProjectDto[]> => {
    // COLLAB19: the clearance rides on this read, for the paths that resolve a project without
    // the session gate (the local gallery preview's projectFor). It costs no query of its own: a
    // list resolves projects per row. The left join keeps its row when no project is readable.
    const result = await connection.query(
      `SELECT c.*,p.* FROM (SELECT ${restoreClearanceColumns("$1")}) c LEFT JOIN (
      SELECT p.id,p.name,p.organization_id,o.name AS organization_name,p.phase,
      p.formal_approval_roles,
      array_agg(pc.capability ORDER BY pc.capability) AS capabilities FROM projects p
      JOIN organizations o ON o.id=p.organization_id
      JOIN organization_memberships om ON om.organization_id=o.id AND om.user_id=$1
      JOIN project_memberships pm ON pm.project_id=p.id AND pm.user_id=$1
      JOIN project_capabilities pc ON pc.project_id=p.id AND pc.user_id=$1
      ${projectId !== undefined ? "WHERE p.id=$2" : ""} GROUP BY p.id,o.id
      HAVING bool_or(pc.capability='project.read')) p ON true ORDER BY p.name,p.id`,
      projectId !== undefined ? [userId, uuidShape.test(projectId) ? projectId : null] : [userId],
    );
    assertRestoreClearance(result.rows[0]);
    return result.rows
      .filter((row) => row.id !== null)
      .map((row) =>
        ProjectDtoSchema.parse({
          id: row.id,
          name: row.name,
          organization: { id: row.organization_id, name: row.organization_name },
          capabilities: row.capabilities,
          ...(settings && { phase: row.phase, formalApprovalRoles: row.formal_approval_roles }),
        }),
      );
  };
  projectFor = async (
    connection: Pool | PoolClient,
    userId: string,
    projectId: string,
    requiredCapability?: Capability,
  ) => {
    const project = (await this.accessibleProjects(connection, userId, projectId))[0];
    if (!project) throw new E1Error("NOT_FOUND");
    if (requiredCapability && !project.capabilities.includes(requiredCapability))
      throw new E1Error("FORBIDDEN");
    return project;
  };
  transaction = <T>(
    request: FastifyRequest,
    projectId: string,
    action: (client: PoolClient) => Promise<T>,
    lock: "FOR UPDATE" | "FOR SHARE" = "FOR UPDATE",
    connection?: PoolClient,
  ): Promise<T> =>
    uuidShape.test(projectId)
      ? this.lockedTransaction(
          request,
          (client) => client.query(`SELECT id FROM projects WHERE id=$1 ${lock}`, [projectId]),
          action,
          connection,
        )
      : Promise.reject(new E1Error("NOT_FOUND"));
  /** One snapshot of the project without its lock, for reads that must not hold commands back. */
  readTransaction = <T>(request: FastifyRequest, action: (client: PoolClient) => Promise<T>) =>
    this.lockedTransaction(request, async () => {}, action, undefined, "REPEATABLE READ");

  createProjectTransaction = <T>(
    request: FastifyRequest,
    organizationId: string,
    action: (client: PoolClient) => Promise<T>,
  ): Promise<T> => {
    const actor = this.identity(request).user.id;
    return this.lockedTransaction(
      request,
      async (client) => {
        // A creator's retry key is unique even when two submissions name different organizations.
        await client.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor]);
        const grant = await client.query(
          "SELECT 1 FROM organization_memberships WHERE organization_id=$1 AND user_id=$2 AND can_create_projects FOR SHARE",
          [organizationId, actor],
        );
        if (!grant.rowCount) throw new E1Error("FORBIDDEN");
      },
      action,
    );
  };

  private lockedTransaction = async <T>(
    request: FastifyRequest,
    lock: (client: PoolClient) => Promise<unknown>,
    action: (client: PoolClient) => Promise<T>,
    connection?: PoolClient,
    isolation: "READ COMMITTED" | "REPEATABLE READ" = "READ COMMITTED",
  ): Promise<T> => {
    const identity = this.identity(request);
    const client = connection ?? (await this.pool.connect());
    try {
      // After waiting for a lock, the operation must see the preceding transaction's commit.
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      await lock(client);
      await this.requireCurrentSession(client, identity);
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((rollbackError) => {
        if (!connection) throw rollbackError;
      });
      throw error;
    } finally {
      if (!connection) client.release();
    }
  };
}
