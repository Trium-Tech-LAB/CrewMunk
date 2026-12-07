import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  AcceptInvitationBodySchema,
  AcceptInvitationResponseSchema,
  AccessLevelCapabilities,
  AccessLevelScope,
  AssignableCapabilitySchema,
  type Capability,
  CapabilityGrantsResponseSchema,
  ChangeCapabilityBodySchema,
  ChangeCapabilityResponseSchema,
  ConfirmSecondFactorBodySchema,
  CreateInvitationBodySchema,
  CreateInvitationResponseSchema,
  DESKTOP_PROTOCOL,
  type E2ErrorCode,
  E2ErrorMessages,
  E2ErrorResponseSchema,
  E3ErrorMessages,
  E3ErrorResponseSchema,
  EnrolSecondFactorBodySchema,
  type ErrorCode,
  LegacyProjectAccessEventTypes,
  LoginBodySchema,
  LogoutResponseSchema,
  MemberParamsSchema,
  MembersResponseSchema,
  PROJECT_ACCESS_AUDIT_LIMIT,
  PeopleResponseSchema,
  ProjectAccessAuditResponseSchema,
  ProjectAccessEventTypeSchema,
  ProjectIdParamsSchema,
  ProjectResponseSchema,
  ProjectsResponseSchema,
  RemoveMembershipResponseSchema,
  ResetSecondFactorBodySchema,
  SecondFactorBodySchema,
  SecondFactorEnrolmentSchema,
  SecondFactorStepSchema,
  SessionResponseSchema,
  SetAccessLevelBodySchema,
  SetAccessLevelResponseSchema,
  SetFormalApprovalRolesBodySchema,
  SetFormalApprovalRolesResponseSchema,
  SetMemberLabelBodySchema,
  SetMemberLabelResponseSchema,
  SetProjectHarnessBodySchema,
  SetProjectPhaseBodySchema,
  accessLevelOf,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import { symmetricDecrypt } from "better-auth/crypto";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError, z } from "zod";
import { E1Error, type IdentitySession } from "./access.js";
import {
  type E1RuntimeConfig,
  SECOND_FACTOR_LOCKOUT,
  SIGN_IN_LIMIT,
  authOrigin,
  clientIp,
  secondFactorRequired,
} from "./auth.js";
import {
  exposeProjectCapabilities,
  exposeWorkflowError,
  supportsScreenRoutes,
} from "./project-representation.js";
import { clientKey, windowLimiter } from "./rate-limit.js";
import { authorizeEnrolment, hashEnrolmentCode } from "./second-factor.js";
import type { ApplicationServices } from "./services.js";
import { registerSolo } from "./solo.js";
import { GitReaderError } from "./workflow/git-reader.js";
import { capabilityGrantPrerequisite } from "./workflow/go-pilot.js";
import { qualifiedHarnesses, readProjectHarness } from "./workflow/harness.js";
import { WorkshopError, workshopStatus } from "./workshop/errors.js";

const status: Record<E2ErrorCode, number> = {
  ...workshopStatus,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  ORIGIN_NOT_ALLOWED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION_ERROR: 400,
  INVITATION_TARGET_UNAVAILABLE: 400,
  INVITATION_UNAVAILABLE: 404,
  INVITATION_ALREADY_USED: 409,
  ALREADY_MEMBER: 409,
  SELF_ACCESS_CHANGE: 403,
  STORAGE_UNAVAILABLE: 503,
  MAINTENANCE_DRAINING: 503,
  SIMULATION_ADMISSION_LIMIT: 409,
  INTERNAL_ERROR: 500,
  SECOND_FACTOR_ENROLMENT_REQUIRED: 403,
  INVALID_SECOND_FACTOR: 401,
  RATE_LIMITED: 429,
  ENROLMENT_CODE_INVALID: 403,
  SOLO_MODE_UNAVAILABLE: 403,
  SECOND_FACTOR_RESET_REQUIRED: 409,
  RESTORE_QUARANTINED: 503,
  REAUTHORIZATION_REQUIRED: 403,
};
function sessionDto(value: IdentitySession, mode?: E1RuntimeConfig["mode"]) {
  return SessionResponseSchema.parse({
    user: { id: value.user.id, name: value.user.name, email: value.user.email },
    expiresAt: value.session.expiresAt.toISOString(),
    ...(mode && { mode }),
  });
}
// D11: a solo instance has one implicit owner, so sign-in, factors and sharing do not exist.
const teamRoutes = new Set([
  "/api/e1/login",
  "/api/e1/login/second-factor",
  "/api/e1/second-factor/enrol",
  "/api/e1/second-factor/confirm",
  "/api/e1/second-factor/reset",
  "/api/e1/projects/:projectId/invitations",
  "/api/e1/invitations/accept",
  "/api/e1/projects/:projectId/members",
  "/api/e1/projects/:projectId/members/:userId",
  "/api/e1/projects/:projectId/members/:userId/capabilities",
  "/api/e1/projects/:projectId/capability-grants",
  "/api/e1/projects/:projectId/access-audit",
  "/api/e1/projects/:projectId/people",
  "/api/e1/projects/:projectId/members/:userId/access-level",
  "/api/e1/projects/:projectId/members/:userId/label",
]);
function withExposedCapabilities<T extends { capabilities: Capability[] }>(
  request: FastifyRequest,
  value: T,
): T {
  return { ...value, capabilities: exposeProjectCapabilities(request, value.capabilities) };
}
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
async function outbox(
  client: PoolClient,
  projectId: string,
  actorUserId: string,
  type: string,
  eventKey: string,
  payload: object,
  eventId = randomUUID(),
) {
  await client.query(
    "INSERT INTO outbox_events (id,event_key,project_id,actor_user_id,type,payload) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
    [eventId, eventKey, projectId, actorUserId, type, JSON.stringify(payload)],
  );
}

export function registerE1(
  app: FastifyInstance,
  services: ApplicationServices,
  config: E1RuntimeConfig,
  mode: "normal" | "recovery" = "normal",
) {
  const { pool, auth, access } = services;
  const { gate, identity, accessibleProjects, projectFor, transaction } = access;
  app.decorateRequest("e1Session", null);
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
  });
  if (config.mode === "solo" && config.soloLaunch) {
    // Before each route's own gate, so a team route never reads a session or a body.
    app.addHook("onRequest", async (request) => {
      if (teamRoutes.has(request.routeOptions.url ?? ""))
        throw new E1Error("SOLO_MODE_UNAVAILABLE");
    });
    registerSolo(app, services, config.soloLaunch);
  }
  app.get("/api/desktop", async (_request, reply) =>
    reply.code(204).header("X-Crewmunk-Desktop-Protocol", DESKTOP_PROTOCOL).send(),
  );
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof GitReaderError) {
      const [code, statusCode] = (
        {
          DENIED: ["NOT_FOUND", 404],
          UNAVAILABLE: ["GIT_REMOTE_UNAVAILABLE", 503],
          BRANCH_CHANGED: ["GIT_BRANCH_CHANGED", 409],
          INVALID_CORRECTION: ["GIT_CORRECTION_INVALID", 409],
        } as const
      )[error.code];
      return reply
        .code(statusCode)
        .send(E3ErrorResponseSchema.parse({ error: { code, message: E3ErrorMessages[code] } }));
    }
    if (error instanceof WorkflowError) {
      const { code, message } = exposeWorkflowError(request, error);
      const statusCode = [
        "CONTENT_UNAVAILABLE",
        "SCREEN_TARGET_MISMATCH",
        "SUBMISSION_STALE",
        "REVISION_CONFLICT",
        "REQUEST_CONFLICT",
        "CAPACITY_BUSY",
        "BUDGET_EXHAUSTED",
        "COST_UNKNOWN",
        "GIT_BUILD_LIMIT",
        "GIT_CORRECTION_INVALID",
        "GIT_RECIPE_STALE",
        "PILOT_STALE",
        "PILOT_BRANCH",
        "GIT_TRIAL_REQUIRED",
        "RUN_NOT_ACTIVE",
        "CAP_BELOW_COMMITTED",
      ].includes(code)
        ? 409
        : ["NOT_ASSIGNED", "SELF_REVIEW_FORBIDDEN", "OWN_PLAN_RULE", "RULE_SET_BY_AUTHOR"].includes(
              code,
            )
          ? 403
          : ["PR_MODEL_UNAVAILABLE", "PILOT_UNAVAILABLE"].includes(code)
            ? 503
            : code === "INTERNAL_ERROR"
              ? 500
              : 422;
      reply.code(statusCode).send(
        E3ErrorResponseSchema.parse({
          error: {
            code,
            message,
            ...(error.limit ? { limit: error.limit } : {}),
          },
        }),
      );
      return;
    }
    const validation =
      error instanceof ZodError ||
      (typeof error === "object" &&
        error !== null &&
        "statusCode" in error &&
        [400, 413, 415].includes(Number(error.statusCode)));
    const code =
      error instanceof E1Error || error instanceof WorkshopError
        ? error.code
        : validation
          ? "VALIDATION_ERROR"
          : "INTERNAL_ERROR";
    reply
      .header("Cache-Control", "no-store")
      .code(status[code])
      .send(E2ErrorResponseSchema.parse({ error: { code, message: E2ErrorMessages[code] } }));
  });
  app.setNotFoundHandler(() => {
    throw new E1Error("NOT_FOUND");
  });
  const cookies = (reply: FastifyReply, headers: Headers) => {
    const values = headers.getSetCookie();
    if (values.length) reply.header("set-cookie", values);
  };
  // Sign-in and second-factor steps run through better-auth, behind the same origin and CSRF gate.
  const authCall = (request: FastifyRequest, path: string, body: object) =>
    auth.handler(
      new Request(`${authOrigin(config)}/api/auth${path}`, {
        method: "POST",
        headers: fromNodeHeaders(request.headers),
        body: JSON.stringify(body),
      }),
    );
  const refuse = (response: Response, code: ErrorCode): never => {
    throw new E1Error(
      response.status === 429 ? "RATE_LIMITED" : response.status >= 500 ? "INTERNAL_ERROR" : code,
    );
  };
  const opened = async (response: Response) => {
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const value = await auth.api.getSession({
      headers: new Headers({ cookie }),
      query: { disableCookieCache: true },
    });
    if (!value) throw new E1Error("INTERNAL_ERROR");
    return value;
  };
  // M3: the session that just passed the second factor, and only it, carries the proof.
  const proven = (value: IdentitySession) =>
    pool.query("UPDATE session SET second_factor_at=clock_timestamp() WHERE id=$1", [
      value.session.id,
    ]);
  const carriesSession = async (request: FastifyRequest) => {
    const name = (await auth.$context).authCookies.sessionToken.name;
    return (request.headers.cookie ?? "")
      .split(";")
      .some((pair) => pair.trim().startsWith(`${name}=`) && pair.trim().length > name.length + 1);
  };
  // Sessions opened before the factor changed proved less than this one: end them all but it.
  const endOtherSessions = (value: IdentitySession) =>
    pool.query("DELETE FROM session WHERE user_id=$1 AND id<>$2", [
      value.user.id,
      value.session.id,
    ]);
  // A factor stored under another auth secret (a restore onto a new one) cannot be read: refuse
  // it explicitly, never fall back to the password alone, until the operator resets it
  // (staging:accounts reset-2fa). The recovery codes share the TOTP secret's key.
  async function assertFactorReadable(userId: string) {
    const context = await auth.$context;
    const row = await context.adapter.findOne<{ secret: string }>({
      model: "twoFactor",
      where: [{ field: "userId", value: userId }],
    });
    if (row)
      await symmetricDecrypt({ key: context.secretConfig, data: row.secret }).catch(() => {
        throw new E1Error("SECOND_FACTOR_RESET_REQUIRED");
      });
  }
  app.post("/api/e1/login", { onRequest: gate(true, false) }, async (request, reply) => {
    const body = LoginBodySchema.parse(request.body);
    const response = await authCall(request, "/sign-in/email", body);
    if (!response.ok) refuse(response, "INVALID_CREDENTIALS");
    const challenge = z.object({ twoFactorRedirect: z.literal(true) });
    if (challenge.safeParse(await response.clone().json()).success) {
      // The password is proven; the challenge cookie is withheld, so the second step never meets
      // an unreadable factor.
      const found = await (await auth.$context).internalAdapter.findUserByEmail(body.email);
      if (!found) throw new E1Error("INTERNAL_ERROR");
      await assertFactorReadable(found.user.id);
      cookies(reply, response.headers);
      return SecondFactorStepSchema.parse({ secondFactor: "required" });
    }
    const value = await opened(response);
    cookies(reply, response.headers);
    if (!value.user.twoFactorEnabled && secondFactorRequired(config))
      return SecondFactorStepSchema.parse({ secondFactor: "enrolment_required" });
    return sessionDto(value);
  });
  app.post(
    "/api/e1/login/second-factor",
    { onRequest: gate(true, false) },
    async (request, reply) => {
      const body = SecondFactorBodySchema.parse(request.body);
      // M3: with a session cookie better-auth would verify against that session (the enrolment
      // confirm path) instead of the sign-in challenge.
      if (await carriesSession(request)) throw new E1Error("FORBIDDEN");
      const response = await authCall(
        request,
        body.kind === "totp" ? "/two-factor/verify-totp" : "/two-factor/verify-backup-code",
        { code: body.code },
      );
      if (!response.ok) refuse(response, "INVALID_SECOND_FACTOR");
      const value = await opened(response);
      await proven(value);
      cookies(reply, response.headers);
      return sessionDto(value);
    },
  );
  const pendingEnrolment = (request: FastifyRequest) => {
    if (identity(request).user.twoFactorEnabled) throw new E1Error("FORBIDDEN");
  };
  app.post(
    "/api/e1/second-factor/enrol",
    { onRequest: gate(true, true, true) },
    async (request) => {
      const { password, token } = EnrolSecondFactorBodySchema.parse(request.body);
      pendingEnrolment(request);
      // M2: the operator's code binds to the first session that redeems it; that session may
      // restart its enrolment, no other session can use the code.
      if (secondFactorRequired(config)) {
        const { user, session } = identity(request);
        const redeemed = await pool.query(
          `UPDATE second_factor_enrolments SET redeemed_session_id=$2
          WHERE user_id=$1 AND expires_at>clock_timestamp()
            AND (redeemed_session_id=$2 OR (redeemed_session_id IS NULL AND token_hash=$3))`,
          [user.id, session.id, token ? hashEnrolmentCode(token) : null],
        );
        if (!redeemed.rowCount) throw new E1Error("ENROLMENT_CODE_INVALID");
      }
      const response = await authCall(request, "/two-factor/enable", { password, method: "totp" });
      if (!response.ok) refuse(response, "INVALID_CREDENTIALS");
      const { totpURI, backupCodes } = z
        .object({ totpURI: z.string(), backupCodes: z.array(z.string()) })
        .parse(await response.json());
      return SecondFactorEnrolmentSchema.parse({ totpUri: totpURI, recoveryCodes: backupCodes });
    },
  );
  app.post(
    "/api/e1/second-factor/confirm",
    { onRequest: gate(true, true, true) },
    async (request, reply) => {
      const { code } = ConfirmSecondFactorBodySchema.parse(request.body);
      pendingEnrolment(request);
      const { user, session } = identity(request);
      if (
        secondFactorRequired(config) &&
        !(
          await pool.query(
            "SELECT 1 FROM second_factor_enrolments WHERE user_id=$1 AND redeemed_session_id=$2 AND expires_at>clock_timestamp()",
            [user.id, session.id],
          )
        ).rowCount
      )
        throw new E1Error("ENROLMENT_CODE_INVALID");
      const response = await authCall(request, "/two-factor/verify-totp", { code });
      if (!response.ok) refuse(response, "INVALID_SECOND_FACTOR");
      const value = await opened(response);
      await pool.query("DELETE FROM second_factor_enrolments WHERE user_id=$1", [user.id]);
      await proven(value);
      await endOtherSessions(value);
      cookies(reply, response.headers);
      return sessionDto(value);
    },
  );
  // Self-service factor reset: a proven session, the password and a current factor (L1).
  // R2: the sign-in rule (D22: 10 per minute per Cloudflare client, ten times that shared without
  // one).
  const resetLimiter = windowLimiter(SIGN_IN_LIMIT.window * 1000);
  // R2: better-auth counts failed factors on the sign-in challenge only. A reset failure, wrong
  // password included, spends the same per-account budget in the same two_factor columns.
  type FactorBudget = {
    id: string;
    failedVerificationCount?: number | null;
    lockedUntil?: Date | null;
  };
  async function factorBudget(userId: string) {
    const { adapter } = await auth.$context;
    const row = await adapter.findOne<FactorBudget>({
      model: "twoFactor",
      where: [{ field: "userId", value: userId }],
    });
    if (!row) throw new E1Error("INVALID_SECOND_FACTOR");
    const where = [{ field: "id", value: row.id }];
    if (row.lockedUntil) {
      if (new Date(row.lockedUntil).getTime() > Date.now()) throw new E1Error("RATE_LIMITED");
      await adapter.update({
        model: "twoFactor",
        where,
        update: { failedVerificationCount: 0, lockedUntil: null },
      });
    }
    return async () => {
      const after = await adapter.incrementOne<FactorBudget>({
        model: "twoFactor",
        where,
        increment: { failedVerificationCount: 1 },
      });
      if ((after?.failedVerificationCount ?? 0) >= SECOND_FACTOR_LOCKOUT.maxFailedAttempts)
        await adapter.update({
          model: "twoFactor",
          where,
          update: {
            lockedUntil: new Date(Date.now() + SECOND_FACTOR_LOCKOUT.durationSeconds * 1000),
          },
        });
    };
  }
  app.post("/api/e1/second-factor/reset", { onRequest: gate(true) }, async (request, reply) => {
    if (secondFactorRequired(config)) {
      const header = request.headers["cf-connecting-ip"];
      const ip = clientIp(typeof header === "string" ? header : undefined);
      const { max } = SIGN_IN_LIMIT;
      if (ip ? resetLimiter.hit(clientKey(ip), max) : resetLimiter.hit("", max * 10))
        throw new E1Error("RATE_LIMITED");
    }
    const { password, kind, code } = ResetSecondFactorBodySchema.parse(request.body);
    const { user } = identity(request);
    const failed = await factorBudget(user.id);
    // The password is checked first, so a wrong one spends no recovery code.
    const context = await auth.$context;
    const credential = (await context.internalAdapter.findAccounts(user.id)).find(
      (account) => account.providerId === "credential",
    );
    if (
      !credential?.password ||
      !(await context.password.verify({ hash: credential.password, password }))
    ) {
      await failed();
      throw new E1Error("INVALID_CREDENTIALS");
    }
    await assertFactorReadable(user.id);
    const factor = await authCall(
      request,
      kind === "totp" ? "/two-factor/verify-totp" : "/two-factor/verify-backup-code",
      { code },
    );
    if (!factor.ok) {
      await failed();
      refuse(factor, "INVALID_SECOND_FACTOR");
    }
    const response = await authCall(request, "/two-factor/disable", { password });
    if (!response.ok) refuse(response, "INVALID_CREDENTIALS");
    const value = await opened(response);
    await endOtherSessions(value);
    await authorizeEnrolment(pool, user.id, value.session.id);
    cookies(reply, response.headers);
    return SecondFactorStepSchema.parse({ secondFactor: "enrolment_required" });
  });
  app.get("/api/e1/session", { onRequest: gate() }, async (request) =>
    sessionDto(identity(request), config.mode),
  );
  app.post("/api/e1/logout", { onRequest: gate(true, false) }, async (request, reply) => {
    z.strictObject({}).parse(request.body);
    // L4: signing out on the code step also drops the pending sign-in challenge.
    const challenge = (await auth.$context).createAuthCookie("two_factor");
    const dropped = `${challenge.name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${
      challenge.attributes.secure ? "; Secure" : ""
    }`;
    reply.header("set-cookie", [dropped]);
    await gate(true, true, true)(request);
    const response = await auth.api.signOut({
      headers: fromNodeHeaders(request.headers),
      asResponse: true,
    });
    if (!response.ok) throw new E1Error("INTERNAL_ERROR");
    reply.header("set-cookie", [...response.headers.getSetCookie(), dropped]);
    return LogoutResponseSchema.parse({ signedOut: true });
  });
  app.get("/api/e1/projects", { onRequest: gate() }, async (request) =>
    ProjectsResponseSchema.parse({
      projects: (
        await accessibleProjects(
          pool,
          identity(request).user.id,
          undefined,
          supportsScreenRoutes(request),
        )
      ).map((project) => withExposedCapabilities(request, project)),
    }),
  );
  app.get("/api/e1/projects/:projectId", { onRequest: gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const [project] = await accessibleProjects(
      pool,
      identity(request).user.id,
      projectId,
      supportsScreenRoutes(request),
    );
    if (!project) throw new E1Error("NOT_FOUND");
    return ProjectResponseSchema.parse({ project: withExposedCapabilities(request, project) });
  });
  app.get("/api/e1/projects/:projectId/members", { onRequest: gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return transaction(request, projectId, async (client) => {
      const project = await projectFor(
        client,
        identity(request).user.id,
        projectId,
        "project.manage_access",
      );
      const result = await client.query(
        `SELECT u.id,u.name,u.email,array_agg(pc.capability ORDER BY pc.capability) AS capabilities
        FROM project_memberships pm JOIN "user" u ON u.id=pm.user_id
        JOIN organization_memberships om ON om.user_id=pm.user_id AND om.organization_id=$2
        JOIN project_capabilities pc ON pc.project_id=pm.project_id AND pc.user_id=pm.user_id
        WHERE pm.project_id=$1 GROUP BY u.id ORDER BY u.name,u.id`,
        [projectId, project.organization.id],
      );
      const { members } = MembersResponseSchema.parse({
        members: result.rows.map((row) => ({
          user: { id: row.id, name: row.name, email: row.email },
          capabilities: row.capabilities,
        })),
      });
      return { members: members.map((member) => withExposedCapabilities(request, member)) };
    });
  });
  app.get("/api/e1/projects/:projectId/access-audit", { onRequest: gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return transaction(request, projectId, async (client) => {
      await projectFor(client, identity(request).user.id, projectId, "project.manage_access");
      // shortcut: outbox has no project/date index; add one when load measurements warrant it.
      // Only the target, the right and a D37/D33 value leave the payload; the rest stays private.
      const current = supportsScreenRoutes(request);
      const legacyTypes: readonly string[] = LegacyProjectAccessEventTypes;
      const { rows } = await client.query<{
        id: string;
        type: string;
        actor_user_id: string;
        target_user_id: string | null;
        capability: string | null;
        value: string | null;
        created_at: Date;
      }>(
        `SELECT id,type,actor_user_id,payload->>'targetUserId' AS target_user_id,
          CASE WHEN type LIKE 'project.capability_%' THEN payload->>'capability' END AS capability,
          payload->>'value' AS value,created_at FROM outbox_events
        WHERE project_id=$1 AND type=ANY($2::text[]) ORDER BY created_at DESC,id DESC LIMIT $3`,
        [
          projectId,
          current ? ProjectAccessEventTypeSchema.options : legacyTypes,
          PROJECT_ACCESS_AUDIT_LIMIT,
        ],
      );
      return ProjectAccessAuditResponseSchema.parse({
        events: rows.map((row) => ({
          id: row.id,
          type: row.type,
          actorUserId: row.actor_user_id,
          targetUserId: row.target_user_id,
          capability: row.capability,
          ...(!legacyTypes.includes(row.type) && { value: row.value }),
          createdAt: row.created_at.toISOString(),
        })),
      });
    });
  });
  app.get(
    "/api/e1/projects/:projectId/capability-grants",
    { onRequest: gate() },
    async (request) => {
      const { projectId } = ProjectIdParamsSchema.parse(request.params);
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        // Versions and rights come from one read, so a click carries the state it shows (CI-05);
        // like /members, only current organization members are listed.
        const { rows } = await client.query<{
          user_id: string;
          version: string;
          capabilities: Capability[];
        }>(
          `SELECT pm.user_id,v.capability_version::text AS version,
            array_agg(pc.capability ORDER BY pc.capability) AS capabilities
          FROM project_memberships pm JOIN projects p ON p.id=pm.project_id
          JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
          JOIN workflow_authority_versions v ON v.project_id=pm.project_id AND v.user_id=pm.user_id
          JOIN project_capabilities pc ON pc.project_id=pm.project_id AND pc.user_id=pm.user_id
          WHERE pm.project_id=$1 GROUP BY pm.user_id,v.capability_version ORDER BY pm.user_id`,
          [projectId],
        );
        return CapabilityGrantsResponseSchema.parse({
          capabilities: exposeProjectCapabilities(request, AssignableCapabilitySchema.options),
          members: rows.map((row) => ({
            userId: row.user_id,
            version: row.version,
            capabilities: exposeProjectCapabilities(request, row.capabilities),
            editable: row.user_id !== actor,
          })),
        });
      });
    },
  );
  // D37: every member reads each person's level and label (the /roles view already lists their
  // rights); a manager may change anyone's but their own.
  app.get("/api/e1/projects/:projectId/people", { onRequest: gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const actor = identity(request).user.id;
    return access.readTransaction(request, async (client) => {
      const project = await projectFor(client, actor, projectId);
      const canManage = project.capabilities.includes("project.manage_access");
      const { rows } = await client.query<{
        id: string;
        name: string;
        email: string;
        version: string;
        label: string | null;
        capabilities: Capability[];
      }>(
        `SELECT u.id,u.name,u.email,v.capability_version::text AS version,l.label,
          array_agg(pc.capability ORDER BY pc.capability) AS capabilities
        FROM project_memberships pm JOIN projects p ON p.id=pm.project_id
        JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
        JOIN "user" u ON u.id=pm.user_id
        JOIN workflow_authority_versions v ON v.project_id=pm.project_id AND v.user_id=pm.user_id
        JOIN project_capabilities pc ON pc.project_id=pm.project_id AND pc.user_id=pm.user_id
        LEFT JOIN project_member_labels l ON l.project_id=pm.project_id AND l.user_id=pm.user_id
        WHERE pm.project_id=$1 GROUP BY u.id,v.capability_version,l.label ORDER BY u.name,u.id`,
        [projectId],
      );
      return PeopleResponseSchema.parse({
        canManage,
        members: rows.map((row) => ({
          user: { id: row.id, name: row.name, email: row.email },
          level: accessLevelOf(row.capabilities),
          label: row.label,
          version: row.version,
          editable: canManage && row.id !== actor,
        })),
      });
    });
  });
  if (mode === "recovery") return;

  app.post(
    "/api/e1/projects/:projectId/invitations",
    { onRequest: gate(true) },
    async (request, reply) => {
      const { projectId } = ProjectIdParamsSchema.parse(request.params);
      const { targetEmail, canContribute = false } = CreateInvitationBodySchema.parse(request.body);
      const actor = identity(request).user.id;
      const result = await transaction(request, projectId, async (client) => {
        const project = await projectFor(client, actor, projectId, "project.manage_access");
        if (canContribute) {
          if (!project.capabilities.includes("project.submit_requests"))
            throw new E1Error("FORBIDDEN");
          const brief = await client.query(
            "SELECT 1 FROM project_idea_briefs WHERE project_id=$1",
            [projectId],
          );
          if (!brief.rowCount) throw new E1Error("VALIDATION_ERROR");
        }
        const target = (
          await client.query(
            'SELECT u.id,u.name,u.email FROM "user" u JOIN organization_memberships om ON om.user_id=u.id WHERE u.email=$1 AND om.organization_id=$2',
            [targetEmail, project.organization.id],
          )
        ).rows[0];
        if (!target) throw new E1Error("INVITATION_TARGET_UNAVAILABLE");
        if (
          (
            await client.query(
              "SELECT 1 FROM project_memberships WHERE project_id=$1 AND user_id=$2",
              [projectId, target.id],
            )
          ).rowCount
        )
          throw new E1Error("ALREADY_MEMBER");
        const id = randomUUID();
        const token = randomBytes(32).toString("base64url");
        const row = (
          await client.query(
            "INSERT INTO invitations (id,project_id,target_user_id,created_by_user_id,token_hash,can_contribute,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp(),clock_timestamp()+interval '30 minutes') RETURNING expires_at",
            [id, projectId, target.id, actor, hashToken(token), canContribute],
          )
        ).rows[0];
        await outbox(client, projectId, actor, "invitation.created", `invitation.created:${id}`, {
          invitationId: id,
          targetUserId: target.id,
        });
        return CreateInvitationResponseSchema.parse({
          invitation: {
            id,
            projectId,
            targetUser: { id: target.id, name: target.name, email: target.email },
            expiresAt: row.expires_at.toISOString(),
          },
          localDelivery: { token },
        });
      });
      return reply.code(201).send(result);
    },
  );
  app.post("/api/e1/invitations/accept", { onRequest: gate(true) }, async (request) => {
    const { token } = AcceptInvitationBodySchema.parse(request.body);
    const hash = hashToken(token);
    const found = (
      await pool.query("SELECT project_id FROM invitations WHERE token_hash=$1", [hash])
    ).rows[0];
    if (!found) throw new E1Error("INVITATION_UNAVAILABLE");
    const userId = identity(request).user.id;
    return transaction(request, found.project_id, async (client) => {
      const row = (
        await client.query(
          "SELECT i.*,i.expires_at<=clock_timestamp() AS expired FROM invitations i WHERE i.token_hash=$1",
          [hash],
        )
      ).rows[0];
      const member = await client.query(
        "SELECT 1 FROM organization_memberships om JOIN projects p ON p.organization_id=om.organization_id WHERE om.user_id=$1 AND p.id=$2",
        [userId, found.project_id],
      );
      if (!row || row.target_user_id !== userId || row.revoked_at || !member.rowCount)
        throw new E1Error("INVITATION_UNAVAILABLE");
      if (row.accepted_at) {
        const project = (await accessibleProjects(client, userId, found.project_id))[0];
        if (!project) throw new E1Error("INVITATION_ALREADY_USED");
        return AcceptInvitationResponseSchema.parse({
          project: withExposedCapabilities(request, project),
          joined: false,
        });
      }
      if (row.expired) throw new E1Error("INVITATION_UNAVAILABLE");
      if (row.can_contribute) {
        const [sponsor] = await accessibleProjects(
          client,
          row.created_by_user_id,
          found.project_id,
        );
        if (
          !sponsor?.capabilities.includes("project.manage_access") ||
          !sponsor.capabilities.includes("project.submit_requests")
        )
          throw new E1Error("INVITATION_UNAVAILABLE");
      }
      await client.query(
        "INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [found.project_id, userId],
      );
      await client.query(
        "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read') ON CONFLICT DO NOTHING",
        [found.project_id, userId],
      );
      if (row.can_contribute) {
        await client.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.submit_requests') ON CONFLICT DO NOTHING",
          [found.project_id, userId],
        );
      }
      const accepted = await client.query(
        "UPDATE invitations SET accepted_at=clock_timestamp() WHERE id=$1 AND expires_at>clock_timestamp() AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id",
        [row.id],
      );
      if (!accepted.rowCount) throw new E1Error("INVITATION_UNAVAILABLE");
      await outbox(
        client,
        found.project_id,
        userId,
        "invitation.accepted",
        `invitation.accepted:${row.id}`,
        { invitationId: row.id, targetUserId: userId },
      );
      const project = await projectFor(client, userId, found.project_id);
      return AcceptInvitationResponseSchema.parse({
        project: withExposedCapabilities(request, project),
        joined: true,
      });
    });
  });
  // Contract 2.5/2.6: one capability for another member, under its capability version.
  app.post(
    "/api/e1/projects/:projectId/members/:userId/capabilities",
    { onRequest: gate(true) },
    async (request) => {
      const { projectId, userId } = MemberParamsSchema.parse(request.params);
      const body = ChangeCapabilityBodySchema.parse(request.body);
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        if (userId === actor) throw new E1Error("SELF_ACCESS_CHANGE");
        const prerequisite = capabilityGrantPrerequisite(body.action, body.capability);
        if (prerequisite) await projectFor(client, actor, projectId, prerequisite);
        const command = { targetUserId: userId, ...body };
        const eventKey = `project.capability:${projectId}:${actor}:${body.commandId}`;
        const prior = (
          await client.query<{ payload: typeof command & { version: string } }>(
            "SELECT payload FROM outbox_events WHERE event_key=$1",
            [eventKey],
          )
        ).rows[0]?.payload;
        if (prior) {
          if (
            (["targetUserId", "action", "capability", "expectedVersion"] as const).some(
              (key) => prior[key] !== command[key],
            )
          )
            throw new WorkflowError("REQUEST_CONFLICT");
          return ChangeCapabilityResponseSchema.parse({
            userId,
            action: body.action,
            capability: body.capability,
            version: prior.version,
          });
        }
        await requireMember(client, projectId, userId);
        if ((await capabilityVersion(client, projectId, userId)) !== body.expectedVersion)
          throw new WorkflowError("REVISION_CONFLICT");
        return ChangeCapabilityResponseSchema.parse({
          userId,
          action: body.action,
          capability: body.capability,
          version: await applyCapabilityChange(client, projectId, actor, command, eventKey),
        });
      });
    },
  );
  // D37: a level is a preset over the capabilities above. It moves each right that differs through
  // the same change and audit as the single-capability command, and leaves the spending and build
  // rights as they are. As there, nobody changes their own access, so a manager always remains.
  app.put(
    "/api/e1/projects/:projectId/members/:userId/access-level",
    { onRequest: gate(true) },
    async (request) => {
      const { projectId, userId } = MemberParamsSchema.parse(request.params);
      const body = SetAccessLevelBodySchema.parse(request.body);
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        if (userId === actor) throw new E1Error("SELF_ACCESS_CHANGE");
        const command = { targetUserId: userId, ...body };
        const eventKey = `project.access_level:${projectId}:${actor}:${body.commandId}`;
        const prior = (
          await client.query<{ payload: typeof command & { version: string } }>(
            "SELECT payload FROM outbox_events WHERE event_key=$1",
            [eventKey],
          )
        ).rows[0]?.payload;
        if (prior) {
          if (
            (["targetUserId", "level", "expectedVersion"] as const).some(
              (key) => prior[key] !== command[key],
            )
          )
            throw new WorkflowError("REQUEST_CONFLICT");
          return SetAccessLevelResponseSchema.parse({
            userId,
            level: body.level,
            version: prior.version,
          });
        }
        await requireMember(client, projectId, userId);
        let version = await capabilityVersion(client, projectId, userId);
        if (version !== body.expectedVersion) throw new WorkflowError("REVISION_CONFLICT");
        const held = new Set(
          (
            await client.query<{ capability: string }>(
              "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
              [projectId, userId],
            )
          ).rows.map((row) => row.capability),
        );
        const wanted: ReadonlySet<string> = new Set(AccessLevelCapabilities[body.level]);
        const changes = AccessLevelScope.filter((c) => wanted.has(c) !== held.has(c));
        for (const capability of changes) {
          const action = wanted.has(capability) ? "grant" : "revoke";
          const prerequisite = capabilityGrantPrerequisite(action, capability);
          if (prerequisite) await projectFor(client, actor, projectId, prerequisite);
          const commandId = randomUUID();
          version = await applyCapabilityChange(
            client,
            projectId,
            actor,
            { targetUserId: userId, commandId, action, capability, expectedVersion: version },
            `project.capability:${projectId}:${actor}:${commandId}`,
          );
        }
        // An unchanged level writes nothing; its replay meets the same state or a newer version.
        if (changes.length)
          await outbox(client, projectId, actor, "project.access_level_set", eventKey, {
            ...command,
            value: body.level,
            version,
          });
        return SetAccessLevelResponseSchema.parse({ userId, level: body.level, version });
      });
    },
  );
  // D37: a label names what a person does; it grants, removes and versions nothing.
  app.put(
    "/api/e1/projects/:projectId/members/:userId/label",
    { onRequest: gate(true) },
    async (request) => {
      const { projectId, userId } = MemberParamsSchema.parse(request.params);
      const { label } = SetMemberLabelBodySchema.parse(request.body);
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        // Another manager types it, as `editable` says on one's own row.
        if (userId === actor) throw new E1Error("SELF_ACCESS_CHANGE");
        await requireMember(client, projectId, userId);
        const before =
          (
            await client.query<{ label: string }>(
              "SELECT label FROM project_member_labels WHERE project_id=$1 AND user_id=$2",
              [projectId, userId],
            )
          ).rows[0]?.label ?? null;
        if (before !== label) {
          if (label === null)
            await client.query(
              "DELETE FROM project_member_labels WHERE project_id=$1 AND user_id=$2",
              [projectId, userId],
            );
          else
            await client.query(
              `INSERT INTO project_member_labels(project_id,user_id,label,updated_by,updated_at)
              VALUES($1,$2,$3,$4,clock_timestamp()) ON CONFLICT (project_id,user_id) DO UPDATE
              SET label=EXCLUDED.label,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at`,
              [projectId, userId, label, actor],
            );
          await projectEvent(client, projectId, actor, "project.member_label_set", {
            targetUserId: userId,
            value: label,
          });
        }
        return SetMemberLabelResponseSchema.parse({ userId, label });
      });
    },
  );
  // D33: the phase applies to plan revisions written after it (savePlan records it); it selects
  // no profile until P2 qualifies two.
  app.put("/api/e1/projects/:projectId/phase", { onRequest: gate(true) }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { phase } = SetProjectPhaseBodySchema.parse(request.body);
    const actor = identity(request).user.id;
    return transaction(request, projectId, async (client) => {
      await projectFor(client, actor, projectId, "project.manage_access");
      const changed = await client.query("UPDATE projects SET phase=$2 WHERE id=$1 AND phase<>$2", [
        projectId,
        phase,
      ]);
      if (changed.rowCount)
        await projectEvent(client, projectId, actor, "project.phase_set", { value: phase });
      return SetProjectPhaseBodySchema.parse({ phase });
    });
  });
  // D34 (ADR-016): the harness new plan revisions record, and those a plan task may name. Every
  // member reads them; only an access manager sets them, among qualified profiles, audited. Like
  // the phase, a change applies to revisions written after it (savePlan records it).
  app.get("/api/e1/projects/:projectId/harness", { onRequest: gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const actor = identity(request).user.id;
    return transaction(request, projectId, async (client) => {
      const project = await projectFor(client, actor, projectId);
      const canManage = project.capabilities.includes("project.manage_access");
      return readProjectHarness(client, projectId, canManage);
    });
  });
  app.put("/api/e1/projects/:projectId/harness", { onRequest: gate(true) }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { defaultHarness, allowed } = SetProjectHarnessBodySchema.parse(request.body);
    const actor = identity(request).user.id;
    return transaction(request, projectId, async (client) => {
      await projectFor(client, actor, projectId, "project.manage_access");
      const offered = await qualifiedHarnesses(client);
      const listed = [...new Set(allowed)].sort();
      if ([defaultHarness, ...listed].some((harness) => harness !== null && !offered.has(harness)))
        throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "HARNESS_NOT_ALLOWED");
      const changed = await client.query(
        `UPDATE projects SET harness_default=$2,harness_allowed=$3::text[] WHERE id=$1
           AND (harness_default IS DISTINCT FROM $2 OR harness_allowed<>$3::text[])`,
        [projectId, defaultHarness, listed],
      );
      if (changed.rowCount)
        await projectEvent(client, projectId, actor, "project.harness_set", {
          value: `${defaultHarness ?? "auto"}; ${listed.join(",") || "none"}`,
        });
      return readProjectHarness(client, projectId, true);
    });
  });
  // D37 "Formal approval roles": on, the E6 gallery mandate requires today's roles.
  app.put(
    "/api/e1/projects/:projectId/formal-approval-roles",
    { onRequest: gate(true) },
    async (request) => {
      const { projectId } = ProjectIdParamsSchema.parse(request.params);
      const { enabled } = SetFormalApprovalRolesBodySchema.parse(request.body);
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        // The revision moves with every change, so the gallery basis never returns to an old one.
        const changed = await client.query(
          `UPDATE projects SET formal_approval_roles=$2,
            formal_approval_roles_revision=formal_approval_roles_revision+1
          WHERE id=$1 AND formal_approval_roles<>$2`,
          [projectId, enabled],
        );
        if (changed.rowCount)
          await projectEvent(client, projectId, actor, "project.formal_roles_set", {
            value: enabled ? "on" : "off",
          });
        return SetFormalApprovalRolesResponseSchema.parse({ formalApprovalRoles: enabled });
      });
    },
  );
  app.delete(
    "/api/e1/projects/:projectId/members/:userId",
    { onRequest: gate(true) },
    async (request) => {
      const { projectId, userId } = MemberParamsSchema.parse(request.params);
      if (request.body !== undefined) throw new E1Error("VALIDATION_ERROR");
      const actor = identity(request).user.id;
      return transaction(request, projectId, async (client) => {
        await projectFor(client, actor, projectId, "project.manage_access");
        // As with levels, the project never loses its last access manager: one cannot leave
        // while no other current member manages access.
        if (userId === actor) {
          const other = await client.query(
            `SELECT 1 FROM project_capabilities pc
            JOIN project_memberships pm ON pm.project_id=pc.project_id AND pm.user_id=pc.user_id
            JOIN projects p ON p.id=pm.project_id
            JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
            JOIN project_capabilities rd ON rd.project_id=pc.project_id AND rd.user_id=pc.user_id AND rd.capability='project.read'
            WHERE pc.project_id=$1 AND pc.capability='project.manage_access' AND pc.user_id<>$2 LIMIT 1`,
            [projectId, actor],
          );
          if (!other.rowCount) throw new E1Error("SELF_ACCESS_CHANGE");
        }
        return RemoveMembershipResponseSchema.parse(
          await removeProjectMember(client, projectId, actor, userId),
        );
      });
    },
  );
}

/** A member's removal, audited; the route's and the restore reconciliation's (COLLAB19). The
 * caller holds the project's row lock and has checked the actor's right to remove. */
export async function removeProjectMember(
  client: PoolClient,
  projectId: string,
  actor: string,
  userId: string,
) {
  const removed = Boolean(
    (
      await client.query(
        "DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2 RETURNING user_id",
        [projectId, userId],
      )
    ).rowCount,
  );
  const cancelledInvitations =
    (
      await client.query(
        "UPDATE invitations SET revoked_at=clock_timestamp() WHERE project_id=$1 AND target_user_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id",
        [projectId, userId],
      )
    ).rowCount ?? 0;
  if (removed || cancelledInvitations) {
    const eventId = randomUUID();
    await outbox(
      client,
      projectId,
      actor,
      "project.access_revoked",
      `project.access_revoked:${eventId}`,
      { targetUserId: userId, removed, cancelledInvitations },
      eventId,
    );
  }
  return { removed, cancelledInvitations };
}

async function requireMember(client: PoolClient, projectId: string, userId: string) {
  const member = await client.query(
    `SELECT 1 FROM project_memberships pm JOIN projects p ON p.id=pm.project_id
    JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
    WHERE pm.project_id=$1 AND pm.user_id=$2`,
    [projectId, userId],
  );
  if (!member.rowCount) throw new E1Error("NOT_FOUND");
}
/** One right for another member, under the version the caller checked; written to the audit. */
async function applyCapabilityChange(
  client: PoolClient,
  projectId: string,
  actor: string,
  command: {
    targetUserId: string;
    commandId: string;
    action: "grant" | "revoke";
    capability: string;
    expectedVersion: string;
  },
  eventKey: string,
) {
  const { targetUserId: userId, action, capability } = command;
  const changed =
    action === "grant"
      ? await client.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
          [projectId, userId, capability],
        )
      : await client.query(
          "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
          [projectId, userId, capability],
        );
  // Under the expected version the state is the one listed: a no-op is a malformed command.
  if (!changed.rowCount) throw new E1Error("VALIDATION_ERROR");
  // The 0045 trigger moves the capability version; the E3 generation moves only for its set.
  const version = await capabilityVersion(client, projectId, userId);
  await outbox(
    client,
    projectId,
    actor,
    action === "grant" ? "project.capability_granted" : "project.capability_revoked",
    eventKey,
    { ...command, version },
  );
  return version;
}
// A D37 or D33 project setting change, for the access audit.
async function projectEvent(
  client: PoolClient,
  projectId: string,
  actor: string,
  type: string,
  payload: { targetUserId?: string; value: string | null },
) {
  const eventId = randomUUID();
  await outbox(client, projectId, actor, type, `${type}:${eventId}`, payload, eventId);
}
async function capabilityVersion(client: PoolClient, projectId: string, userId: string) {
  const { rows } = await client.query<{ version: string }>(
    "SELECT capability_version::text AS version FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  if (!rows[0]) throw new E1Error("NOT_FOUND");
  return rows[0].version;
}
