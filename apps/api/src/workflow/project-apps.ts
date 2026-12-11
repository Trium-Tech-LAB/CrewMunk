import { randomUUID } from "node:crypto";
import {
  PROJECT_APPS,
  type ProjectApp,
  ProjectAppCheckResponseSchema,
  type ProjectAppCheckResult,
  ProjectAppConnectBodySchema,
  type ProjectAppDto,
  ProjectAppParamsSchema,
  ProjectAppsResponseSchema,
  projectAppKeyFits,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { E1Error } from "../access.js";
import { type ModelSecrets, modelSecretsFromEnvironment } from "../model-secrets.js";
import type { ApplicationServices } from "../services.js";
import { iso, outbox, readTransaction, transaction } from "./data.js";
import { parseE3 } from "./validation.js";

// P3 lot A (ADR-017): the outside Apps a project connected (contracts project-apps.ts). People with
// Can manage connect, check and remove them; every member sees which are connected and as whom.
// The key is checked with the App before it is kept, sealed with the host's key, and never
// returned, logged or audited. Nothing here reads the App's data: that is the gateway (lot B).
const path = "/api/e3/projects/:projectId/apps";
const projectParams = ProjectAppParamsSchema.pick({ projectId: true });
// An App this release does not know answers as an unknown one does.
function appParams(params: unknown) {
  const app = (params as { app?: unknown } | undefined)?.app;
  if (typeof app !== "string" || !Object.hasOwn(PROJECT_APPS, app)) throw new E1Error("NOT_FOUND");
  return parseE3(ProjectAppParamsSchema, params);
}

// The check: an answer within this time, of at most this size, and never a redirect, which could
// carry the key's request elsewhere.
export const APP_CHECK_TIMEOUT_MS = 10_000;
const APP_CHECK_MAX_BYTES = 256 * 1024;
const GITHUB_API_VERSION = "2026-03-10";
// A classic GitHub token lists its scopes; the read-only App takes one whose scopes only read.
const READ_ONLY_SCOPE = /^(?:read:[a-z_:]+|user:email)$/;
// Who a key acts as, as the App names it, kept to one printable line.
const label = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

type Check = { result: ProjectAppCheckResult; account?: string };

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > APP_CHECK_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}
const field = (value: unknown, ...keys: string[]) =>
  keys.reduce<unknown>(
    (at, key) => (typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined),
    value,
  );

// The one free call each App offers to say who a key is: GitHub's `GET /user`, Linear's `viewer`.
function checkCall(app: ProjectApp, key: string): { url: string; init: RequestInit } {
  if (app === "github")
    return {
      url: `${PROJECT_APPS.github.host}/user`,
      init: {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${key}`,
          "x-github-api-version": GITHUB_API_VERSION,
          "user-agent": "CrewMunk",
        },
      },
    };
  return {
    url: `${PROJECT_APPS.linear.host}/graphql`,
    init: {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        // Linear takes a personal key bare, without `Bearer`.
        authorization: key,
      },
      body: JSON.stringify({ query: "query { viewer { name } organization { name } }" }),
    },
  };
}

/** Asks the App who the key is; never throws, never returns the key. */
export async function checkAppKey(
  app: ProjectApp,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Check> {
  if (!projectAppKeyFits(app, key)) return { result: "wrong_kind" };
  let response: Response;
  try {
    const call = checkCall(app, key);
    response = await fetchImpl(call.url, {
      ...call.init,
      redirect: "manual",
      signal: AbortSignal.timeout(APP_CHECK_TIMEOUT_MS),
    });
  } catch {
    return { result: "unreachable" };
  }
  try {
    // GitHub also answers 403 to a valid key that used up its rate limit: that says nothing about
    // the key, so it reads as no answer (as github-pr.ts reads it).
    if (
      app === "github" &&
      response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))
    ) {
      await response.body?.cancel().catch(() => {});
      return { result: "unreachable" };
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return { result: "refused" };
    }
    const body = await boundedJson(response);
    if (app === "github") {
      if (response.status !== 200) return { result: "unexpected" };
      const scopes = response.headers.get("x-oauth-scopes");
      if (
        scopes
          ?.split(",")
          .map((scope) => scope.trim())
          .some((scope) => scope && !READ_ONLY_SCOPE.test(scope))
      )
        return { result: "too_broad" };
      const login = field(body, "login");
      return typeof login === "string" && label(login)
        ? { result: "ok", account: label(login) }
        : { result: "unexpected" };
    }
    // Linear answers a key it does not know with an authentication error, sometimes as 400.
    const code = field(body, "errors", "0", "extensions", "code");
    if (code === "AUTHENTICATION_ERROR") return { result: "refused" };
    const name = field(body, "data", "viewer", "name");
    const workspace = field(body, "data", "organization", "name");
    if (response.status !== 200 || typeof name !== "string" || !label(name))
      return { result: "unexpected" };
    return {
      result: "ok",
      account: label(typeof workspace === "string" ? `${name} · ${workspace}` : name),
    };
  } catch {
    return { result: "unreachable" };
  }
}

type Row = {
  app: ProjectApp;
  account: string;
  secret_ciphertext: string;
  key_id: string;
  hint: string;
  connected_at: Date;
  checked_at: Date;
  refused_at: Date | null;
  user_id: string;
  user_name: string;
  user_email: string;
};
const SELECT = `SELECT pa.app, pa.account, pa.secret_ciphertext, pa.key_id, pa.hint,
    pa.connected_at, pa.checked_at, pa.refused_at, u.id AS user_id, u.name AS user_name,
    u.email AS user_email
  FROM project_apps pa JOIN "user" u ON u.id=pa.connected_by`;
const order = Object.keys(PROJECT_APPS);
async function rowsOf(c: PoolClient, projectId: string) {
  const { rows } = await c.query<Row>(`${SELECT} WHERE pa.project_id=$1`, [projectId]);
  // A row of an App this release does not know (a newer release's, after a rollback) is left out.
  return rows
    .filter((row) => order.includes(row.app))
    .sort((a, b) => order.indexOf(a.app) - order.indexOf(b.app));
}
async function rowOf(c: PoolClient, projectId: string, app: ProjectApp, lock = false) {
  const {
    rows: [row],
  } = await c.query<Row>(
    `${SELECT} WHERE pa.project_id=$1 AND pa.app=$2${lock ? " FOR UPDATE OF pa" : ""}`,
    [projectId, app],
  );
  if (!row) throw new E1Error("NOT_FOUND");
  return row;
}
// Only the hint ever leaves, and only to people with Can manage.
function dtoOf(row: Row, secrets: ModelSecrets | undefined, canEdit: boolean): ProjectAppDto {
  return {
    app: row.app,
    account: row.account,
    hint: canEdit ? row.hint : null,
    state: secrets?.keyId !== row.key_id ? "unreadable" : row.refused_at ? "refused" : "connected",
    checkedAt: iso(row.checked_at),
    connectedAt: iso(row.connected_at),
    connectedBy: { id: row.user_id, name: row.user_name, email: row.user_email },
  };
}

export function registerProjectAppRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  fetchImpl: typeof fetch = fetch,
  secrets: ModelSecrets | undefined = modelSecretsFromEnvironment(process.env),
) {
  const managerOnly = (r: FastifyRequest, projectId: string) =>
    readTransaction(s, r, projectId, async (c, me) => {
      await s.access.projectFor(c, me, projectId, "project.manage_access");
    });

  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(projectParams, r.params);
    return readTransaction(s, r, projectId, async (c, me) => {
      const project = await s.access.projectFor(c, me, projectId);
      const canEdit = project.capabilities.includes("project.manage_access");
      return ProjectAppsResponseSchema.parse({
        available: secrets !== undefined,
        canEdit,
        apps: (await rowsOf(c, projectId)).map((row) => dtoOf(row, secrets, canEdit)),
      });
    });
  });

  // Connects the App, or replaces its key: the key is checked with the App first (no transaction
  // is held while it answers) and kept only when the App accepts it. A key is replaced whole,
  // never shown first: the person who replaces it may not be the one who entered it.
  app.put(`${path}/:app`, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId, app: name } = appParams(r.params);
    const { key } = parseE3(ProjectAppConnectBodySchema, r.body);
    await managerOnly(r, projectId);
    if (!secrets) throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "APP_KEYS_UNAVAILABLE");
    const check = await checkAppKey(name, key, fetchImpl);
    if (check.result !== "ok" || !check.account)
      return ProjectAppCheckResponseSchema.parse({ result: check.result, app: null });
    const account = check.account;
    const saved = await transaction(s, r, projectId, "project.manage_access", async (c, me) => {
      const { rows } = await c.query<{ replaced: boolean }>(
        `INSERT INTO project_apps(project_id,app,account,secret_ciphertext,key_id,hint,connected_by)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (project_id,app) DO UPDATE SET account=EXCLUDED.account,
           secret_ciphertext=EXCLUDED.secret_ciphertext, key_id=EXCLUDED.key_id,
           hint=EXCLUDED.hint, connected_by=EXCLUDED.connected_by,
           connected_at=clock_timestamp(), checked_at=clock_timestamp(), refused_at=NULL
         RETURNING (xmax<>0) AS replaced`,
        [
          projectId,
          name,
          account,
          secrets.seal(key, { projectId, app: name }),
          secrets.keyId,
          key.slice(-4),
          me,
        ],
      );
      await outbox(c, projectId, me, "project.app_connected", randomUUID(), {
        app: name,
        account,
        change: rows[0]?.replaced ? "key_replaced" : "connected",
      });
      return dtoOf(await rowOf(c, projectId, name), secrets, true);
    });
    return ProjectAppCheckResponseSchema.parse({ result: "ok", app: saved });
  });

  app.delete(`${path}/:app`, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId, app: name } = appParams(r.params);
    await transaction(s, r, projectId, "project.manage_access", async (c, me) => {
      const row = await rowOf(c, projectId, name, true);
      await c.query("DELETE FROM project_apps WHERE project_id=$1 AND app=$2", [projectId, name]);
      await outbox(c, projectId, me, "project.app_removed", randomUUID(), {
        app: name,
        account: row.account,
      });
    });
    reply.code(204);
  });

  // Asks the App again who the saved key is: a revoked or expired key turns the App `refused`
  // (Iris stops using it) until a check succeeds or the key is replaced. No answer changes nothing.
  app.post(`${path}/:app/check`, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId, app: name } = appParams(r.params);
    const key = await readTransaction(s, r, projectId, async (c, me) => {
      await s.access.projectFor(c, me, projectId, "project.manage_access");
      const row = await rowOf(c, projectId, name);
      const opened = secrets?.open(row.secret_ciphertext, row.key_id, { projectId, app: name });
      if (opened === undefined)
        throw new WorkflowError(
          "PROFILE_UNAVAILABLE",
          undefined,
          secrets ? "APP_KEY_UNREADABLE" : "APP_KEYS_UNAVAILABLE",
        );
      return opened;
    });
    const check = await checkAppKey(name, key, fetchImpl);
    const updated = await transaction(s, r, projectId, "project.manage_access", async (c) => {
      const row = await rowOf(c, projectId, name, true);
      // The key may have been replaced while the App answered: that check was for another key.
      const same =
        secrets?.open(row.secret_ciphertext, row.key_id, { projectId, app: name }) === key;
      if (same && check.result === "ok" && check.account)
        await c.query(
          `UPDATE project_apps SET account=$3, checked_at=clock_timestamp(), refused_at=NULL
           WHERE project_id=$1 AND app=$2`,
          [projectId, name, check.account],
        );
      else if (same && (check.result === "refused" || check.result === "too_broad"))
        await c.query(
          `UPDATE project_apps SET checked_at=clock_timestamp(),
             refused_at=coalesce(refused_at, clock_timestamp())
           WHERE project_id=$1 AND app=$2`,
          [projectId, name],
        );
      return { same, app: dtoOf(await rowOf(c, projectId, name), secrets, true) };
    });
    // A check of a key replaced meanwhile says nothing about the key now saved.
    return ProjectAppCheckResponseSchema.parse({
      result: updated.same ? check.result : "unexpected",
      app: updated.app,
    });
  });
}
