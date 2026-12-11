import { randomUUID } from "node:crypto";
import {
  MODEL_ACCOUNTS_PER_ORGANIZATION,
  ModelAccountCheckResponseSchema,
  ModelAccountCreateBodySchema,
  type ModelAccountDto,
  ModelAccountParamsSchema,
  ModelAccountResponseSchema,
  ModelAccountUpdateBodySchema,
  ModelAccountsResponseSchema,
  type ModelProviderApi,
  modelAccountApi,
  modelAccountBaseUrl,
  modelAccountListPath,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error, uuidShape } from "../access.js";
import { type ModelSecrets, modelSecretsFromEnvironment } from "../model-secrets.js";
import type { ApplicationServices } from "../services.js";
import { failClosed, iso, outbox, readTransaction, transaction } from "./data.js";
import { parseE3 } from "./validation.js";

const path = "/api/e3/projects/:projectId/model-accounts";
const projectParams = ModelAccountParamsSchema.pick({ projectId: true });
// A malformed account id answers as an unknown account does, like any id in a route.
function accountParams(params: unknown) {
  const raw = (params as { accountId?: unknown } | undefined)?.accountId;
  if (typeof raw !== "string" || !uuidShape.test(raw)) throw new E1Error("NOT_FOUND");
  return parseE3(ModelAccountParamsSchema, params);
}
// The listing call: an answer within this time, of at most this size, and never a redirect, which
// could carry the key's request elsewhere.
export const CHECK_TIMEOUT_MS = 10_000;
const CHECK_MAX_BYTES = 2 * 1024 * 1024;

type Row = {
  id: string;
  provider: string;
  base_url: string | null;
  label: string;
  secret_ciphertext: string;
  key_id: string;
  hint: string;
  organization_id: string;
  updated_at: Date;
  updated_by_id: string;
  updated_by_name: string;
  updated_by_email: string;
};

// The project's organisation and whether the caller is its budget manager (default-cap.ts
// readDefault: the same grant, read the same way). With `lock`, a command holds the organisation
// row until commit, so two changes made through two projects of one organisation run one after the
// other (the count bound holds), and the grant NOWAIT, so a removal in flight fails closed.
export async function organizationOf(
  c: PoolClient,
  projectId: string,
  userId: string,
  lock = false,
) {
  const {
    rows: [row],
  } = await failClosed(
    c.query<{ id: string; can_reconcile_budget: boolean }>(
      `SELECT o.id, om.can_reconcile_budget
       FROM projects p JOIN organizations o ON o.id=p.organization_id
       JOIN organization_memberships om ON om.organization_id=o.id AND om.user_id=$2
       WHERE p.id=$1${lock ? " FOR NO KEY UPDATE OF o FOR SHARE OF om NOWAIT" : ""}`,
      [projectId, userId],
    ),
  );
  if (!row) throw new E1Error("NOT_FOUND");
  return { organizationId: row.id, manager: row.can_reconcile_budget };
}
async function manager(c: PoolClient, projectId: string, userId: string) {
  const org = await organizationOf(c, projectId, userId, true);
  if (!org.manager) throw new E1Error("FORBIDDEN");
  return org.organizationId;
}

const SELECT = `SELECT mc.id, mc.provider, mc.base_url, mc.label, mc.secret_ciphertext, mc.key_id,
    mc.hint, mc.organization_id, mc.updated_at, u.id AS updated_by_id, u.name AS updated_by_name,
    u.email AS updated_by_email
  FROM model_accounts mc JOIN "user" u ON u.id=mc.updated_by`;
async function rowsOf(c: PoolClient, organizationId: string) {
  return (
    await c.query<Row>(`${SELECT} WHERE mc.organization_id=$1 ORDER BY mc.created_at, mc.id`, [
      organizationId,
    ])
  ).rows;
}
async function rowOf(c: PoolClient, organizationId: string, id: string, lock = false) {
  const {
    rows: [row],
  } = await c.query<Row>(
    `${SELECT} WHERE mc.organization_id=$1 AND mc.id=$2${lock ? " FOR UPDATE OF mc" : ""}`,
    [organizationId, id],
  );
  if (!row) throw new E1Error("NOT_FOUND");
  return row;
}
const bindingOf = (row: Pick<Row, "id" | "organization_id" | "provider" | "base_url">) => ({
  accountId: row.id,
  organizationId: row.organization_id,
  provider: row.provider,
  baseUrl: row.base_url,
});
// Only the hint ever leaves: the ciphertext and key id stay in this module.
function dtoOf(row: Row, secrets: ModelSecrets | undefined, canEdit: boolean): ModelAccountDto {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    baseUrl: row.base_url,
    hint: canEdit ? row.hint : null,
    state: secrets?.keyId === row.key_id ? "ready" : "unreadable",
    updatedAt: iso(row.updated_at),
    updatedBy: { id: row.updated_by_id, name: row.updated_by_name, email: row.updated_by_email },
  };
}
// What the audit keeps of an account: never the key, nor its hint.
const audited = (row: Pick<Row, "id" | "organization_id" | "provider" | "base_url" | "label">) => ({
  organizationId: row.organization_id,
  accountId: row.id,
  provider: row.provider,
  baseUrl: row.base_url,
  label: row.label,
});
const hintOf = (secret: string) => secret.slice(-4);

// The free listing call each API offers, with the key in a header (never in the address): the
// OpenAI format's bearer token, Anthropic's `x-api-key` with its stable `anthropic-version`,
// Gemini's `x-goog-api-key` and Azure OpenAI's `api-key` with its dated `api-version`. One page,
// as large as each provider allows.
function listingCall(
  api: ModelProviderApi,
  baseUrl: string,
  secret: string,
  listPath = "/models",
): { url: string; headers: Record<string, string> } {
  if (api === "anthropic")
    return {
      url: `${baseUrl}/models?limit=1000`,
      headers: { "x-api-key": secret, "anthropic-version": "2023-06-01" },
    };
  if (api === "gemini")
    return { url: `${baseUrl}/models?pageSize=1000`, headers: { "x-goog-api-key": secret } };
  if (api === "azure")
    return { url: `${baseUrl}/models?api-version=2024-10-21`, headers: { "api-key": secret } };
  return { url: `${baseUrl}${listPath}`, headers: { authorization: `Bearer ${secret}` } };
}
// The model ids in a listing: `data[].id` (OpenAI format, Anthropic), `models[].name` (Gemini,
// `models/<id>`); undefined when the answer is not a listing.
function listedIds(api: ModelProviderApi, body: unknown): string[] | undefined {
  const list = Reflect.get(Object(body), api === "gemini" ? "models" : "data");
  if (!Array.isArray(list)) return undefined;
  return list
    .map((m: unknown) =>
      typeof m === "object" && m !== null
        ? Reflect.get(m, api === "gemini" ? "name" : "id")
        : undefined,
    )
    .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
    .map((id) => (api === "gemini" ? id.replace(/^models\//, "") : id));
}

/** The provider's model listing with the key; never throws, never returns the key. */
export async function checkAccount(
  baseUrl: string,
  secret: string,
  fetchImpl: typeof fetch = fetch,
  api: ModelProviderApi = "openai",
  listPath?: string,
) {
  const answer = (result: "ok" | "refused" | "not_found" | "unreachable" | "unexpected") =>
    ModelAccountCheckResponseSchema.parse({ result, modelCount: 0, models: [] });
  let response: Response;
  try {
    const call = listingCall(api, baseUrl, secret, listPath);
    response = await fetchImpl(call.url, {
      headers: { ...call.headers, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return answer("unreachable");
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    return answer("refused");
  }
  // Gemini answers a key it does not know with 400 and API_KEY_INVALID; any other 400 (a region it
  // does not serve, say) is not the key's fault.
  if (api === "gemini" && response.status === 400) {
    const text = await response.text().catch(() => "");
    return answer(text.slice(0, 65_536).includes("API_KEY_INVALID") ? "refused" : "unexpected");
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return answer("not_found");
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    return answer("unexpected");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CHECK_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return answer("unexpected");
      }
      chunks.push(value);
    }
  } catch {
    return answer("unreachable");
  }
  let ids: string[];
  try {
    const listed = listedIds(api, JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!listed) return answer("unexpected");
    ids = listed;
  } catch {
    return answer("unexpected");
  }
  const shown = [...new Set(ids.filter((id) => id.length <= 200))].sort();
  return ModelAccountCheckResponseSchema.parse({
    result: "ok",
    modelCount: shown.length,
    models: shown.slice(0, 50),
  });
}

export function registerModelAccountRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  secrets: ModelSecrets | undefined = modelSecretsFromEnvironment(process.env),
  fetchImpl: typeof fetch = fetch,
) {
  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(projectParams, r.params);
    return readTransaction(s, r, projectId, async (c, me) => {
      const org = await organizationOf(c, projectId, me);
      return ModelAccountsResponseSchema.parse({
        available: secrets !== undefined,
        canEdit: org.manager,
        accounts: (await rowsOf(c, org.organizationId)).map((row) =>
          dtoOf(row, secrets, org.manager),
        ),
      });
    });
  });

  app.post(path, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId } = parseE3(projectParams, r.params);
    const body = parseE3(ModelAccountCreateBodySchema, r.body);
    const created = await transaction(s, r, projectId, undefined, async (c, me) => {
      const organizationId = await manager(c, projectId, me);
      if (!secrets)
        throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "MODEL_SECRETS_UNAVAILABLE");
      const { rows: count } = await c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM model_accounts WHERE organization_id=$1",
        [organizationId],
      );
      if ((count[0]?.n ?? 0) >= MODEL_ACCOUNTS_PER_ORGANIZATION)
        throw new WorkflowError("REVISION_CONFLICT", undefined, "MODEL_ACCOUNTS_FULL");
      const row = {
        id: randomUUID(),
        organization_id: organizationId,
        provider: body.provider,
        base_url: body.baseUrl ?? null,
        label: body.label,
      };
      const inserted = await c.query(
        `INSERT INTO model_accounts(id,organization_id,provider,base_url,label,secret_ciphertext,
           key_id,hint,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
         ON CONFLICT ON CONSTRAINT model_accounts_one_per_provider DO NOTHING`,
        [
          row.id,
          organizationId,
          row.provider,
          row.base_url,
          row.label,
          secrets.seal(body.secret, bindingOf(row)),
          secrets.keyId,
          hintOf(body.secret),
          me,
        ],
      );
      if (!inserted.rowCount)
        throw new WorkflowError("REVISION_CONFLICT", undefined, "MODEL_ACCOUNT_EXISTS");
      await outbox(c, projectId, me, "organization.model_account_set", randomUUID(), {
        ...audited(row),
        change: "created",
      });
      return dtoOf(await rowOf(c, organizationId, row.id), secrets, true);
    });
    reply.code(201);
    return ModelAccountResponseSchema.parse({ account: created });
  });

  // Renames it, replaces its key, or both. A key is replaced whole, never shown first: the person
  // who replaces it may not be the one who entered it (write-only shared secrets).
  app.put(`${path}/:accountId`, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId, accountId } = accountParams(r.params);
    const body = parseE3(ModelAccountUpdateBodySchema, r.body);
    const updated = await transaction(s, r, projectId, undefined, async (c, me) => {
      const organizationId = await manager(c, projectId, me);
      const row = await rowOf(c, organizationId, accountId, true);
      if (body.secret !== undefined) {
        if (!secrets)
          throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "MODEL_SECRETS_UNAVAILABLE");
        await c.query(
          "UPDATE model_accounts SET secret_ciphertext=$2, key_id=$3, hint=$4 WHERE id=$1",
          [
            accountId,
            secrets.seal(body.secret, bindingOf(row)),
            secrets.keyId,
            hintOf(body.secret),
          ],
        );
      }
      const label = body.label ?? row.label;
      await c.query(
        "UPDATE model_accounts SET label=$2, updated_by=$3, updated_at=clock_timestamp() WHERE id=$1",
        [accountId, label, me],
      );
      await outbox(c, projectId, me, "organization.model_account_set", randomUUID(), {
        ...audited({ ...row, label }),
        change: body.secret === undefined ? "renamed" : "key_replaced",
        ...(body.label !== undefined && body.label !== row.label && { previousLabel: row.label }),
      });
      return dtoOf(await rowOf(c, organizationId, accountId), secrets, true);
    });
    return ModelAccountResponseSchema.parse({ account: updated });
  });

  app.delete(`${path}/:accountId`, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId, accountId } = accountParams(r.params);
    await transaction(s, r, projectId, undefined, async (c, me) => {
      const organizationId = await manager(c, projectId, me);
      const row = await rowOf(c, organizationId, accountId, true);
      await c.query("DELETE FROM model_accounts WHERE id=$1", [accountId]);
      await outbox(c, projectId, me, "organization.model_account_removed", randomUUID(), {
        ...audited(row),
      });
    });
    reply.code(204);
  });

  // The listing call holds no transaction while it waits for the provider.
  app.post(`${path}/:accountId/check`, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId, accountId } = accountParams(r.params);
    const target = await readTransaction(s, r, projectId, async (c, me) => {
      const org = await organizationOf(c, projectId, me);
      if (!org.manager) throw new E1Error("FORBIDDEN");
      const row = await rowOf(c, org.organizationId, accountId);
      const secret = secrets?.open(row.secret_ciphertext, row.key_id, bindingOf(row));
      if (secret === undefined)
        throw new WorkflowError(
          "PROFILE_UNAVAILABLE",
          undefined,
          secrets ? "MODEL_SECRET_UNREADABLE" : "MODEL_SECRETS_UNAVAILABLE",
        );
      // A provider this release does not know (a newer release's row after a rollback) is never
      // sent anywhere.
      const baseUrl = modelAccountBaseUrl(row.provider, row.base_url);
      if (!baseUrl) throw new WorkflowError("INTERNAL_ERROR");
      return {
        baseUrl,
        secret,
        api: modelAccountApi(row.provider),
        listPath: modelAccountListPath(row.provider),
      };
    });
    return checkAccount(target.baseUrl, target.secret, fetchImpl, target.api, target.listPath);
  });
}
