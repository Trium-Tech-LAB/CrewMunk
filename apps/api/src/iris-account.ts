// D70 lot 5: Iris through an organisation's connected model account, the second way Iris can
// answer beside the Mac-held Go host (iris.ts). The budget manager picks, per project, the account
// and model and so their price (project_iris_models); the API sends the call itself with the
// account's key (model-chat.ts). Money: the call is attributed to the project's account binding
// (the project's own caps and the account's cap), holds the most the call can cost at that price,
// and settles at its tokens times that price; a cost it cannot bound stays unknown at its hold.
import { type ModelProviderApi, modelAccountApi, modelAccountBaseUrl } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import type { IrisConfig, IrisResult } from "./iris.js";
import type { ModelSecrets } from "./model-secrets.js";
import {
  MODEL_CHAT_TIMEOUT_MS,
  type OpenAiChatBody,
  sendModelChat,
} from "./workflow/model-chat.js";

// The host's request line bound (iris.ts HOST_MAX_LINE) bounds a direct body too: a body that
// long is never sent. Its UTF-8 bytes bound its prompt tokens, a token being at least a byte, and
// the JSON around each turn covers the provider's template tokens.
export const ACCOUNT_MAX_BODY_BYTES = 96 * 1024;
// The most an Iris call asks for (a plan draft, iris.ts PLAN_COMPLETION); a reply asks 512.
export const ACCOUNT_MAX_COMPLETION = 2048;
// chat_iris_calls_hold: a hold above this is refused when the model is chosen.
export const ACCOUNT_MAX_HOLD_CENTS = 450;

export type IrisPrice = { inputMicrosPerMillion: number; outputMicrosPerMillion: number };

/** Whole cents, rounded up, of these tokens at this price (EUR micros per million tokens). */
export function priceCents(price: IrisPrice, promptTokens: number, completionTokens: number) {
  const micros =
    BigInt(promptTokens) * BigInt(price.inputMicrosPerMillion) +
    BigInt(completionTokens) * BigInt(price.outputMicrosPerMillion);
  // micros per million tokens × tokens = micros × 10^6; a cent is 10^4 micros.
  const perCent = 10_000_000_000n;
  return Number((micros + perCent - 1n) / perCent);
}

/** The hold of every call of a choice: the most a call can cost at its price. */
export const accountHoldCents = (price: IrisPrice) =>
  Math.max(1, priceCents(price, ACCOUNT_MAX_BODY_BYTES, ACCOUNT_MAX_COMPLETION));

export type IrisAccountRoute = {
  via: "account";
  accountId: string;
  organizationId: string;
  provider: string;
  storedBaseUrl: string | null;
  api: ModelProviderApi;
  model: string;
  price: IrisPrice;
  holdCents: number;
  ciphertext: string;
  keyId: string;
};
export type IrisRoute = { via: "host"; config: IrisConfig } | IrisAccountRoute;

/**
 * How Iris answers in this project: through the Go host when the server lists the project (as
 * before), else through the account the budget manager chose, else not at all (simulated).
 */
export async function irisRoute(
  client: PoolClient,
  iris: IrisConfig | null,
  projectId: string,
  // This host's model-secrets key id: an account whose key it cannot open answers nothing, so the
  // project stays in test replies (Settings › Models asks for the key again) rather than failing.
  hostKeyId: string | undefined,
): Promise<IrisRoute | null> {
  if (iris?.projectIds.includes(projectId)) return { via: "host", config: iris };
  const {
    rows: [row],
  } = await client.query(
    `SELECT choice.model, choice.input_micros_per_million, choice.output_micros_per_million,
       account.id, account.organization_id, account.provider, account.base_url,
       account.secret_ciphertext, account.key_id
     FROM project_iris_models choice JOIN model_accounts account ON account.id=choice.model_account_id
     JOIN projects project ON project.id=choice.project_id
     WHERE choice.project_id=$1 AND account.organization_id=project.organization_id`,
    [projectId],
  );
  if (!row || row.key_id !== hostKeyId) return null;
  const price = {
    inputMicrosPerMillion: Number(row.input_micros_per_million),
    outputMicrosPerMillion: Number(row.output_micros_per_million),
  };
  return {
    via: "account",
    accountId: String(row.id),
    organizationId: String(row.organization_id),
    provider: String(row.provider),
    storedBaseUrl: row.base_url ?? null,
    api: modelAccountApi(String(row.provider)),
    model: String(row.model),
    price,
    holdCents: accountHoldCents(price),
    ciphertext: String(row.secret_ciphertext),
    keyId: String(row.key_id),
  };
}

/** Whether two routes reach the same place: the Go host, or the same account with the same model. */
export const sameRoute = (
  a: IrisRoute | null | undefined,
  b: IrisRoute | null | undefined,
): a is IrisRoute =>
  a != null &&
  b != null &&
  (a.via === "host"
    ? b.via === "host"
    : b.via === "account" && a.accountId === b.accountId && a.model === b.model);

/**
 * Sends one call through the account and prices it. Never throws. A key this host cannot open, an
 * address the catalogue no longer gives or a body past the bound is never sent.
 */
export async function callAccount(
  route: IrisAccountRoute,
  secrets: ModelSecrets | undefined,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<IrisResult> {
  const baseUrl = modelAccountBaseUrl(route.provider, route.storedBaseUrl);
  const secret = secrets?.open(route.ciphertext, route.keyId, {
    accountId: route.accountId,
    organizationId: route.organizationId,
    provider: route.provider,
    baseUrl: route.storedBaseUrl,
  });
  // The hold assumes at most ACCOUNT_MAX_COMPLETION tokens: a body asking for more is not sent.
  const asked = (body as { max_tokens?: unknown } | null)?.max_tokens;
  if (
    !baseUrl ||
    !secret ||
    !Number.isSafeInteger(asked) ||
    (asked as number) < 1 ||
    (asked as number) > ACCOUNT_MAX_COMPLETION ||
    Buffer.byteLength(JSON.stringify(body)) > ACCOUNT_MAX_BODY_BYTES
  )
    return { sent: false };
  const result = await sendModelChat(
    {
      api: route.api,
      baseUrl,
      secret,
      model: route.model,
      completionField: route.provider === "openai" ? "max_completion_tokens" : "max_tokens",
    },
    body as OpenAiChatBody,
    AbortSignal.timeout(MODEL_CHAT_TIMEOUT_MS),
    fetchImpl,
  );
  if (!result.sent) return { sent: false };
  if (result.refused)
    return { sent: true, reply: null, costCents: 0, promptTokens: null, completionTokens: null };
  const { reply, promptTokens, completionTokens } = result;
  const cost =
    promptTokens === null || completionTokens === null
      ? null
      : priceCents(route.price, promptTokens, completionTokens);
  return {
    sent: true,
    reply,
    // A cost above the hold was not bounded by it: it stays unknown, counted at the hold.
    costCents: cost !== null && cost <= route.holdCents ? cost : null,
    promptTokens,
    completionTokens,
  };
}
