// D70 lot 5: an Iris call through a connected account, against a local fake provider.
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  type OpenAiChatBody,
  chatRequest,
  readChatAnswer,
  sendModelChat,
} from "../src/workflow/model-chat.js";

const SECRET = "sk-test-0123456789abcdef";
const BODY: OpenAiChatBody = {
  model: "ignored",
  messages: [
    { role: "system", content: "You are Iris." },
    { role: "user", content: "Bonjour" },
    { role: "assistant", content: "Bonjour !" },
    { role: "user", content: "Et ensuite ?" },
  ],
  max_tokens: 512,
};

type Seen = { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string };
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}
const json =
  (value: unknown, status = 200) =>
  (_: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
const call = (base: string, api: "openai" | "anthropic" | "gemini" = "openai") => ({
  api,
  baseUrl: base,
  secret: SECRET,
  model: "model-x",
});
const signal = () => AbortSignal.timeout(5000);

describe("D70 lot 5, Iris through a connected account", () => {
  it("MC-CHAT-U01 OpenAI format: the account's model, the key as bearer, reply and tokens read", async () => {
    const { base, seen } = await serve(
      json({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: " Voilà " } }],
        usage: { prompt_tokens: 40, completion_tokens: 7 },
      }),
    );
    const result = await sendModelChat(call(base), BODY, signal());
    expect(result).toEqual({
      sent: true,
      refused: false,
      reply: "Voilà",
      promptTokens: 40,
      completionTokens: 7,
    });
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("/v1/chat/completions");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    const sent = JSON.parse(seen[0]?.body ?? "{}");
    expect(sent).toEqual({
      model: "model-x",
      messages: BODY.messages,
      max_tokens: 512,
      stream: false,
    });
    // OpenAI's own models bound the completion with max_completion_tokens instead.
    const openai = await serve(
      json({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "Oui", function_call: null },
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 2 },
      }),
    );
    expect(
      await sendModelChat(
        { ...call(openai.base), completionField: "max_completion_tokens" },
        BODY,
        signal(),
      ),
    ).toMatchObject({ reply: "Oui", completionTokens: 2 });
    const asked = JSON.parse(openai.seen[0]?.body ?? "{}");
    expect(asked.max_completion_tokens).toBe(512);
    expect(asked.max_tokens).toBeUndefined();
  });

  it("MC-CHAT-U02 Anthropic: system apart, x-api-key and version, cache tokens billed as input", async () => {
    const { base, seen } = await serve(
      json({
        stop_reason: "end_turn",
        // A thinking block (empty by default) is no reply and does not void the text.
        content: [
          { type: "thinking", thinking: "", signature: "s" },
          { type: "text", text: "Réponse" },
        ],
        usage: { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 10 },
      }),
    );
    const result = await sendModelChat(call(base, "anthropic"), BODY, signal());
    expect(result).toMatchObject({ reply: "Réponse", promptTokens: 40, completionTokens: 5 });
    expect(seen[0]?.url).toBe("/v1/messages");
    expect(seen[0]?.headers["x-api-key"]).toBe(SECRET);
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]?.headers.authorization).toBeUndefined();
    const sent = JSON.parse(seen[0]?.body ?? "{}");
    expect(sent.system).toBe("You are Iris.");
    expect(sent.messages.map((m: { role: string }) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(sent.max_tokens).toBe(512);
    expect(sent.thinking).toEqual({ type: "disabled" });
    // Overloaded (529) is answered before any generation: refused, billed nothing.
    const overloaded = await serve(json({ type: "error" }, 529));
    expect(await sendModelChat(call(overloaded.base, "anthropic"), BODY, signal())).toEqual({
      sent: true,
      refused: true,
    });
  });

  it("MC-CHAT-U03 Gemini: the key in a header, never in the address; thinking tokens billed as output", async () => {
    const { base, seen } = await serve(
      json({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "pensée", thought: true }, { text: "Oui" }] },
          },
        ],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 3, thoughtsTokenCount: 20 },
      }),
    );
    const result = await sendModelChat(call(base, "gemini"), BODY, signal());
    expect(result).toMatchObject({ reply: "Oui", promptTokens: 50, completionTokens: 23 });
    expect(seen[0]?.url).toBe("/v1/models/model-x:generateContent");
    expect(seen[0]?.url).not.toContain(SECRET);
    expect(seen[0]?.headers["x-goog-api-key"]).toBe(SECRET);
    const sent = JSON.parse(seen[0]?.body ?? "{}");
    expect(sent.systemInstruction.parts[0].text).toBe("You are Iris.");
    expect(sent.contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"]);
    expect(sent.generationConfig.maxOutputTokens).toBe(512);
  });

  it("MC-CHAT-U04 a refusal (4xx) bills nothing; a server error, a redirect or a garbled answer is unknown", async () => {
    const refused = await serve(json({ error: "rate limited" }, 429));
    expect(await sendModelChat(call(refused.base), BODY, signal())).toEqual({
      sent: true,
      refused: true,
    });
    const unknown = { sent: true, refused: false, reply: null, promptTokens: null };
    const failed = await serve(json({ error: "boom" }, 500));
    expect(await sendModelChat(call(failed.base), BODY, signal())).toMatchObject(unknown);
    const moved = await serve((_, res) => {
      res.writeHead(307, { location: "http://127.0.0.1:1/elsewhere" });
      res.end();
    });
    expect(await sendModelChat(call(moved.base), BODY, signal())).toMatchObject(unknown);
    expect(moved.seen).toHaveLength(1);
    const garbled = await serve((_, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not json");
    });
    expect(await sendModelChat(call(garbled.base), BODY, signal())).toMatchObject(unknown);
    const huge = await serve((_, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"pad":"${"x".repeat(300 * 1024)}"}`);
    });
    expect(await sendModelChat(call(huge.base), BODY, signal())).toMatchObject(unknown);
  });

  it("MC-CHAT-U05 nothing leaves for Azure (deployments) or an aborted call; an unreachable provider is unknown", async () => {
    expect(() =>
      chatRequest("azure", "https://x.openai.azure.com/openai", SECRET, "m", BODY),
    ).toThrow();
    expect(
      await sendModelChat(
        { ...call("https://x.openai.azure.com/openai"), api: "azure" },
        BODY,
        signal(),
      ),
    ).toEqual({ sent: false });
    expect(await sendModelChat(call("http://127.0.0.1:1/v1"), BODY, AbortSignal.abort())).toEqual({
      sent: false,
    });
    expect(await sendModelChat(call("http://127.0.0.1:1/v1"), BODY, signal())).toMatchObject({
      sent: true,
      refused: false,
      promptTokens: null,
    });
  });

  it("MC-CHAT-U06 a tool call or a safety stop is no reply, but its tokens count", () => {
    expect(
      readChatAnswer("openai", {
        choices: [
          {
            finish_reason: "tool_calls",
            message: { role: "assistant", content: null, tool_calls: [{ id: "t" }] },
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      }),
    ).toEqual({ reply: null, promptTokens: 9, completionTokens: 4 });
    expect(
      readChatAnswer("gemini", {
        candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "x" }] } }],
        usageMetadata: { promptTokenCount: 12 },
      }),
    ).toEqual({ reply: null, promptTokens: 12, completionTokens: 0 });
    expect(
      readChatAnswer("anthropic", {
        stop_reason: "tool_use",
        content: [{ type: "tool_use" }],
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    ).toEqual({ reply: null, promptTokens: 3, completionTokens: 2 });
    // No usage at all: the cost is unknown.
    expect(readChatAnswer("openai", { choices: [] })).toEqual({
      reply: null,
      promptTokens: null,
      completionTokens: null,
    });
  });
});
