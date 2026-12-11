// D70 lot 5: one Iris call through an organisation's connected model account, sent by the API
// itself with the account's key (the Mac-held Go host path stays in iris.ts). Iris builds its
// bodies in the OpenAI chat format; this module turns one into the provider's own format, sends it
// with the key in a header (never in the address), refuses every redirect, bounds the time and the
// answer, and reads back the reply and the token counts that price the call. It never throws and
// never returns the key.
import type { ModelProviderApi } from "@crewmunk/contracts";

// Above Iris's 50 s host bound, below the 55 s the Chat route waits at least (IrisConfig).
export const MODEL_CHAT_TIMEOUT_MS = 50_000;
// The Go host relays at most 64 KiB of body; a direct answer may carry more metadata.
const MAX_ANSWER_BYTES = 256 * 1024;
// Anthropic's stable API version, as the listing check sends it.
const ANTHROPIC_VERSION = "2023-06-01";

export type ChatTurn = { role: "system" | "user" | "assistant"; content: string };
export type OpenAiChatBody = { model: string; messages: ChatTurn[]; max_tokens: number };

export type ModelChatResult =
  // No byte reached the provider: the hold is released.
  | { sent: false }
  // The provider refused the request (4xx): nothing was generated, so nothing is billed.
  | { sent: true; refused: true }
  // Answered or not, the call may have cost something; null tokens mean the cost is unknown.
  | {
      sent: true;
      refused: false;
      reply: string | null;
      promptTokens: number | null;
      completionTokens: number | null;
    };

const joinSystem = (messages: ChatTurn[]) =>
  messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
const dialogue = (messages: ChatTurn[]) => messages.filter((m) => m.role !== "system");

/** The provider request for an Iris body, with `model` as the account's model. */
export function chatRequest(
  api: ModelProviderApi,
  baseUrl: string,
  secret: string,
  model: string,
  body: OpenAiChatBody,
  // OpenAI's own reasoning models refuse `max_tokens` and bound the completion, reasoning
  // included, with `max_completion_tokens`; other OpenAI-format providers still read `max_tokens`.
  completionField: "max_tokens" | "max_completion_tokens" = "max_tokens",
): { url: string; headers: Record<string, string>; payload: unknown } {
  const json = { "content-type": "application/json", accept: "application/json" };
  if (api === "anthropic")
    return {
      url: `${baseUrl}/messages`,
      headers: { ...json, "x-api-key": secret, "anthropic-version": ANTHROPIC_VERSION },
      payload: {
        model,
        max_tokens: body.max_tokens,
        // The built-in Anthropic model thinks by default; a short chat reply needs no thinking,
        // which would otherwise share (and may use up) the bounded completion.
        thinking: { type: "disabled" },
        system: joinSystem(body.messages),
        messages: dialogue(body.messages),
      },
    };
  if (api === "gemini")
    return {
      // The model id is the provider's own, checked against the catalogue before it is stored.
      url: `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
      headers: { ...json, "x-goog-api-key": secret },
      payload: {
        systemInstruction: { parts: [{ text: joinSystem(body.messages) }] },
        contents: dialogue(body.messages).map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: { maxOutputTokens: body.max_tokens },
      },
    };
  if (api === "azure") throw new Error("Azure OpenAI calls name a deployment, not a model");
  return {
    url: `${baseUrl}/chat/completions`,
    headers: { ...json, authorization: `Bearer ${secret}` },
    payload: { model, messages: body.messages, [completionField]: body.max_tokens, stream: false },
  };
}

const record = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
// The call table stores counts as 32-bit integers: a count past that is no count (cost unknown).
const tokenCount = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 2_147_483_647
    ? (value as number)
    : null;
// Thinking blocks carry no reply (their text is empty or a summary); they never make it unplain.
const THINKING = new Set(["thinking", "redacted_thinking"]);
const texts = (parts: unknown) =>
  Array.isArray(parts)
    ? parts
        .map((part) => record(part))
        .filter((part) => part && part.thought !== true && typeof part.text === "string")
        .map((part) => part?.text as string)
        .join("")
    : "";

/**
 * The reply and the token counts of a 200 answer. Counts the provider bills as output (Gemini's
 * thinking tokens) are added to the completion. A reply that is not plain text (a tool call, a
 * refusal by a safety filter) is no reply; its tokens still count.
 */
export function readChatAnswer(api: ModelProviderApi, answer: unknown) {
  const body = record(answer);
  if (api === "anthropic") {
    const usage = record(body?.usage);
    const content = (Array.isArray(body?.content) ? body.content.map(record) : []).filter(
      (part) => !THINKING.has(part?.type as string),
    );
    const plain =
      ["end_turn", "max_tokens", "stop_sequence"].includes(body?.stop_reason as string) &&
      content.every((part) => part?.type === "text" && typeof part.text === "string");
    const input = tokenCount(usage?.input_tokens);
    // Cache reads and writes are billed input too; Iris asks for no cache, but a provider may.
    const cached =
      (tokenCount(usage?.cache_creation_input_tokens) ?? 0) +
      (tokenCount(usage?.cache_read_input_tokens) ?? 0);
    return {
      reply: plain
        ? content
            .map((part) => part?.text as string)
            .join("")
            .trim() || null
        : null,
      promptTokens: input === null ? null : input + cached,
      completionTokens: tokenCount(usage?.output_tokens),
    };
  }
  if (api === "gemini") {
    const usage = record(body?.usageMetadata);
    const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
    const first = candidates.length === 1 ? record(candidates[0]) : undefined;
    const plain = ["STOP", "MAX_TOKENS"].includes(first?.finishReason as string);
    const output = tokenCount(usage?.candidatesTokenCount ?? 0);
    const thoughts = tokenCount(usage?.thoughtsTokenCount ?? 0);
    return {
      reply: plain ? texts(record(first?.content)?.parts).trim() || null : null,
      promptTokens: tokenCount(usage?.promptTokenCount),
      completionTokens: usage && output !== null && thoughts !== null ? output + thoughts : null,
    };
  }
  const usage = record(body?.usage);
  const choices = Array.isArray(body?.choices) ? body.choices : [];
  const choice = choices.length === 1 ? record(choices[0]) : undefined;
  const message = record(choice?.message);
  const plain =
    ["stop", "length"].includes(choice?.finish_reason as string) &&
    message?.role === "assistant" &&
    typeof message.content === "string" &&
    !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0) &&
    message.function_call == null;
  return {
    reply: plain ? (message?.content as string).trim() || null : null,
    promptTokens: tokenCount(usage?.prompt_tokens),
    completionTokens: tokenCount(usage?.completion_tokens),
  };
}

async function boundedText(response: Response) {
  if (!response.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Sends one Iris body through a connected account. */
export async function sendModelChat(
  call: {
    api: ModelProviderApi;
    baseUrl: string;
    secret: string;
    model: string;
    completionField?: "max_tokens" | "max_completion_tokens";
  },
  body: OpenAiChatBody,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelChatResult> {
  const unknown = {
    sent: true as const,
    refused: false as const,
    reply: null,
    promptTokens: null,
    completionTokens: null,
  };
  let request: ReturnType<typeof chatRequest>;
  try {
    request = chatRequest(
      call.api,
      call.baseUrl,
      call.secret,
      call.model,
      body,
      call.completionField,
    );
  } catch {
    return { sent: false };
  }
  if (signal.aborted) return { sent: false };
  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.payload),
      redirect: "manual",
      signal,
    });
  } catch {
    // A failure after the request may have left (a reset, a timeout) is never "not sent".
    return unknown;
  }
  // 4xx: the provider refused the request before generating anything (bad key, unknown model,
  // too large, rate limited). A redirect (3xx) or a server error (5xx) leaves the cost unknown.
  // Anthropic's 529 (overloaded) is answered before any generation and is not billed either.
  if (
    (response.status >= 400 && response.status < 500) ||
    (call.api === "anthropic" && response.status === 529)
  ) {
    await response.body?.cancel().catch(() => {});
    return { sent: true, refused: true };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return unknown;
  }
  try {
    const text = await boundedText(response);
    if (text === null) return unknown;
    return { sent: true, refused: false, ...readChatAnswer(call.api, JSON.parse(text)) };
  } catch {
    return unknown;
  }
}
