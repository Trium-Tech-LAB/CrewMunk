// E1 sign-in: password, second factor (sign-in step, enrolment, confirm, self-service reset),
// session read and sign-out. Every step runs through better-auth behind the same origin and CSRF
// gate as the other E1 routes; registerE1 registers these routes in the same place as before.
import {
  ConfirmSecondFactorBodySchema,
  EnrolSecondFactorBodySchema,
  type ErrorCode,
  LoginBodySchema,
  LogoutResponseSchema,
  ResetSecondFactorBodySchema,
  SecondFactorBodySchema,
  SecondFactorEnrolmentSchema,
  SecondFactorStepSchema,
  SessionResponseSchema,
} from "@crewmunk/contracts";
import { symmetricDecrypt } from "better-auth/crypto";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error, type IdentitySession } from "./access.js";
import {
  type E1RuntimeConfig,
  SECOND_FACTOR_LOCKOUT,
  SIGN_IN_LIMIT,
  authOrigin,
  clientIp,
  secondFactorRequired,
} from "./auth.js";
import { clientKey, windowLimiter } from "./rate-limit.js";
import { authorizeEnrolment, hashEnrolmentCode } from "./second-factor.js";
import type { ApplicationServices } from "./services.js";

function sessionDto(value: IdentitySession, mode?: E1RuntimeConfig["mode"]) {
  return SessionResponseSchema.parse({
    user: { id: value.user.id, name: value.user.name, email: value.user.email },
    expiresAt: value.session.expiresAt.toISOString(),
    ...(mode && { mode }),
  });
}

export function registerSignIn(
  app: FastifyInstance,
  services: ApplicationServices,
  config: E1RuntimeConfig,
) {
  const { pool, auth, access } = services;
  const { gate, identity } = access;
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
}
