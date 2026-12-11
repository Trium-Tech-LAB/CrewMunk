import { z } from "zod";
import { UserDtoSchema } from "./e1.js";

// D70 (D68's plan, "Connect a provider account"): the organisation's accounts at model providers,
// shown in Settings as its connected models. One account per organisation and provider (an
// OpenAI-compatible server is a provider per address). Its key is
// encrypted with a key the host holds outside the database, written once and never read back: no
// route returns it, only its last four characters to the person who may replace it. The
// organisation's budget manager (`can_reconcile_budget`) adds, replaces and removes accounts,
// since an account lets the organisation spend; every project member sees which ones exist.
// Connecting a provider spends nothing: a call still goes through admission, the caps and a
// reservation, and a model serves attempts only once its profile is qualified (ADR-013).

// Named providers (D70 batches), each address read from the provider's own documentation: B1 on
// 2026-12-10 (OpenAI format, models listed at `<address>/models`), B2 on 2026-12-11 (Anthropic and
// Google Gemini, each with its own API: `api`; Vercel AI Gateway, OpenAI format). A named provider
// takes no address from the person: the server uses this one, so a key typed for a provider only
// ever goes to that provider. Any other server stays `openai_compatible`.
export type ModelProviderApi = "openai" | "anthropic" | "gemini" | "azure";
export const MODEL_PROVIDERS = {
  openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  anthropic: {
    name: "Anthropic (Claude)",
    baseUrl: "https://api.anthropic.com/v1",
    api: "anthropic",
  },
  gemini: {
    name: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "gemini",
  },
  // OpenRouter's and Vercel's `/models` answer without a key, so their check lists through a call
  // that needs one (`listPath`): OpenRouter's models for this key, Vercel's catalogue annotated for
  // the key's team (401 without a valid key). Read from their docs on 2026-12-11.
  openrouter: {
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    listPath: "/models/user",
  },
  mistral: { name: "Mistral AI", baseUrl: "https://api.mistral.ai/v1" },
  deepseek: { name: "DeepSeek", baseUrl: "https://api.deepseek.com" },
  groq: { name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  xai: { name: "xAI", baseUrl: "https://api.x.ai/v1" },
  together: { name: "Together AI", baseUrl: "https://api.together.ai/v1" },
  fireworks: { name: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1" },
  cerebras: { name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1" },
  moonshot: { name: "Moonshot AI (Kimi)", baseUrl: "https://api.moonshot.ai/v1" },
  vercel: {
    name: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    listPath: "/models?include_availability",
  },
} as const;
export type NamedModelProvider = keyof typeof MODEL_PROVIDERS;
// Batch B3 (D70), Azure OpenAI: each organisation has its own resource, so the person gives only
// the resource's name and the address is built from it at `<name>.openai.azure.com`; the server
// never sends the key elsewhere. Models listed at `<address>/models?api-version=2024-10-21` with
// the `api-key` header (Microsoft's REST reference, read on 2026-12-11).
export const AZURE_OPENAI = { name: "Azure OpenAI", api: "azure" } as const;
// An Azure resource name is 2 to 63 letters, digits and hyphens, not starting or ending with one.
const AZURE_RESOURCE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const AZURE_ADDRESS = /^https:\/\/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.openai\.azure\.com\/openai$/;
/** The address of an Azure OpenAI resource, from its name; undefined for a malformed name. */
export function azureOpenAiBaseUrl(resource: string): string | undefined {
  const name = resource.trim().toLowerCase();
  return AZURE_RESOURCE.test(name) ? `https://${name}.openai.azure.com/openai` : undefined;
}
export const ModelProviderSchema = z.enum([
  ...(Object.keys(MODEL_PROVIDERS) as NamedModelProvider[]),
  "azure_openai",
  "openai_compatible",
]);
export type ModelProvider = z.infer<typeof ModelProviderSchema>;
/** Which API a provider speaks; the OpenAI format unless its catalogue entry says otherwise. */
export function modelAccountApi(provider: string): ModelProviderApi {
  if (provider === "azure_openai") return AZURE_OPENAI.api;
  if (!Object.hasOwn(MODEL_PROVIDERS, provider)) return "openai";
  const entry = MODEL_PROVIDERS[provider as NamedModelProvider];
  return "api" in entry ? entry.api : "openai";
}
/** The path of a provider's listing call under its address, when it is not `/models`. */
export function modelAccountListPath(provider: string): string | undefined {
  if (!Object.hasOwn(MODEL_PROVIDERS, provider)) return undefined;
  const entry = MODEL_PROVIDERS[provider as NamedModelProvider];
  return "listPath" in entry ? entry.listPath : undefined;
}
/** Where an account's calls go: the provider's fixed address, or the one saved with it. */
export function modelAccountBaseUrl(provider: string, saved: string | null): string | undefined {
  if (provider === "openai_compatible") return saved ?? undefined;
  if (provider === "azure_openai")
    return saved !== null && AZURE_ADDRESS.test(saved) ? saved : undefined;
  return Object.hasOwn(MODEL_PROVIDERS, provider) && saved === null
    ? MODEL_PROVIDERS[provider as NamedModelProvider].baseUrl
    : undefined;
}
export const MODEL_ACCOUNTS_PER_ORGANIZATION = 32;

// IPv4 literals a team server reaches on its own network, where plain http is accepted.
function privateIpv4(host: string) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((part) => Number(part) > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
/**
 * The key travels in clear over http, so http is accepted only for an address on the server's own
 * machine or private network: localhost, a private IPv4 literal, IPv6 loopback, or a name without
 * a dot (a service of the same Compose project, such as `ollama`). Anything else needs https.
 */
export function plainHttpAllowed(hostname: string) {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    privateIpv4(host) ||
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
  );
}
/** The address as stored: http(s), no credentials, query or fragment, no trailing slash. */
export function normalizeModelBaseUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  // A bare `?` or `#` leaves search and hash empty but would turn `/models` into a query.
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(raw)) return undefined;
  if (url.protocol === "http:" && !plainHttpAllowed(url.hostname)) return undefined;
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const value = url.href.replace(/\/+$/, "");
  return value.length <= 300 ? value : undefined;
}
const BaseUrlSchema = z
  .string()
  .max(300)
  .transform((raw, ctx) => {
    const value = normalizeModelBaseUrl(raw);
    if (value === undefined) {
      ctx.addIssue({ code: "custom", message: "invalid base URL" });
      return z.NEVER;
    }
    return value;
  });
// Provider keys are printable ASCII tokens; spaces around a paste are dropped.
export const ModelSecretSchema = z
  .string()
  .max(4096)
  .transform((v) => v.trim())
  .pipe(z.string().regex(/^[\x21-\x7e]{8,4096}$/));
const LabelSchema = z
  .string()
  .transform((v) => v.trim())
  .pipe(z.string().min(1).max(60));

export const ModelAccountCreateBodySchema = z
  .strictObject({
    provider: ModelProviderSchema,
    label: LabelSchema,
    baseUrl: BaseUrlSchema.optional(),
    // Azure OpenAI only: the resource's name, from which the server builds the address.
    resource: z.string().max(64).optional(),
    secret: ModelSecretSchema,
  })
  .refine((v) => (v.provider === "openai_compatible") === (v.baseUrl !== undefined), {
    message: "an OpenAI-compatible server needs its address, and only it takes one",
  })
  .refine(
    (v) =>
      v.provider === "azure_openai"
        ? v.resource !== undefined && azureOpenAiBaseUrl(v.resource) !== undefined
        : v.resource === undefined,
    { message: "an Azure OpenAI account needs its resource name, and only it takes one" },
  )
  .transform(({ resource, ...v }) =>
    resource === undefined ? v : { ...v, baseUrl: azureOpenAiBaseUrl(resource) },
  );
export const ModelAccountUpdateBodySchema = z
  .strictObject({ label: LabelSchema.optional(), secret: ModelSecretSchema.optional() })
  .refine((v) => v.label !== undefined || v.secret !== undefined, {
    message: "nothing to change",
  });
export const ModelAccountParamsSchema = z.strictObject({
  projectId: z.uuid(),
  accountId: z.uuid(),
});
export const ModelAccountDtoSchema = z.strictObject({
  id: z.uuid(),
  // Any stored provider, not only this release's: a row a newer release wrote (then rolled back)
  // still lists, so it can be seen and removed; it is never sent anywhere (modelAccountBaseUrl).
  provider: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
  label: z.string().min(1).max(60),
  baseUrl: z.string().nullable(),
  // The key's last four characters, for the budget manager only; null for everyone else.
  hint: z.string().max(4).nullable(),
  // `unreadable`: the host's key is missing or not the one the key was saved with (a restore on a
  // new host without its key file); the key must be entered again.
  state: z.enum(["ready", "unreadable"]),
  updatedAt: z.iso.datetime({ offset: true }),
  updatedBy: UserDtoSchema,
});
export const ModelAccountsResponseSchema = z.strictObject({
  // False when this server has no key to encrypt with (CREWMUNK_MODEL_SECRETS_KEY_FILE unset).
  available: z.boolean(),
  canEdit: z.boolean(),
  accounts: z.array(ModelAccountDtoSchema).max(MODEL_ACCOUNTS_PER_ORGANIZATION),
});
export const ModelAccountResponseSchema = z.strictObject({
  account: ModelAccountDtoSchema,
});
// A free listing call (`GET <address>/models`) that tells whether the address and key work. It
// never sends a prompt. `refused`: the provider refused the key; `not_found`: nothing answers
// there as an OpenAI-compatible server; `unreachable`: no answer in time; `unexpected`: any other
// answer.
export const ModelAccountCheckResponseSchema = z.strictObject({
  result: z.enum(["ok", "refused", "not_found", "unreachable", "unexpected"]),
  modelCount: z.number().int().nonnegative(),
  models: z.array(z.string().min(1).max(200)).max(50),
});
export type ModelAccountDto = z.infer<typeof ModelAccountDtoSchema>;
export type ModelAccountsResponse = z.infer<typeof ModelAccountsResponseSchema>;
export type ModelAccountCheckResponse = z.infer<typeof ModelAccountCheckResponseSchema>;

// D70 lot 5, owner choice (2026-12-11): Iris answers through one recommended model per provider,
// whose price is built in, so nobody types a price. Prices are the provider's list price in USD
// per million tokens on `checkedOn`, counted as EUR (the euro is worth more than the dollar, so
// this overstates) plus a 20 % margin, in EUR micros. Revised at each release; a choice keeps the
// price it was made at. Anthropic's price is its tier for prompts up to 100 000 tokens: an Iris
// body is at most 96 KiB, so at most 98 304 tokens. DeepSeek's is its peak price.
const irisPrice = (inputUsd: number, outputUsd: number) => ({
  inputMicrosPerMillion: Math.round(inputUsd * 1.2 * 1_000_000),
  outputMicrosPerMillion: Math.round(outputUsd * 1.2 * 1_000_000),
});
export const IRIS_MODELS = {
  openai: { model: "gpt-5.4-mini", name: "GPT-5.4 mini", ...irisPrice(0.75, 4.5) },
  anthropic: { model: "claude-haiku-5-5", name: "Claude Haiku 5.5", ...irisPrice(0.1, 0.5) },
  gemini: { model: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", ...irisPrice(0.3, 2.5) },
  mistral: { model: "mistral-small-2603", name: "Mistral Small 4", ...irisPrice(0.15, 0.6) },
  deepseek: { model: "deepseek-flash", name: "DeepSeek Flash", ...irisPrice(0.3, 1.2) },
} as const satisfies Partial<
  Record<
    NamedModelProvider,
    { model: string; name: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number }
  >
>;
export const IRIS_MODELS_CHECKED_ON = "2026-12-11";
export type IrisModelProvider = keyof typeof IRIS_MODELS;
export const irisModelOf = (provider: string) =>
  Object.hasOwn(IRIS_MODELS, provider) ? IRIS_MODELS[provider as IrisModelProvider] : undefined;

// The budget manager's choice: the account Iris answers through in this project and that
// account's own spending cap, in whole euro cents (at least EUR 1, at most EUR 10 000).
export const IrisModelPutBodySchema = z.strictObject({
  accountId: z.uuid(),
  capCents: z.int().min(100).max(1_000_000),
});
export const IrisModelResponseSchema = z.strictObject({
  canEdit: z.boolean(),
  // The accounts of the organisation Iris can answer through (a built-in model exists).
  eligible: z
    .array(
      z.strictObject({
        accountId: z.uuid(),
        label: z.string(),
        provider: z.string(),
        model: z.string(),
      }),
    )
    .max(MODEL_ACCOUNTS_PER_ORGANIZATION),
  choice: z
    .strictObject({
      accountId: z.uuid(),
      label: z.string(),
      provider: z.string(),
      model: z.string(),
      capCents: z.int().nonnegative(),
      // False when this host cannot open the account's key: Iris gives test replies until the
      // key is entered again in Settings › Models.
      keyReady: z.boolean(),
      // Held, unknown or spent on that account's cap so far, every project counted.
      countedCents: z.int().nonnegative(),
    })
    .nullable(),
});
export type IrisModelResponse = z.infer<typeof IrisModelResponseSchema>;
