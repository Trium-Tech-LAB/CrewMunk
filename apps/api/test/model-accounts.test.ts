// D70 lot 1: the host-held key that seals provider keys, the address rules and the free listing
// call. The routes, the grant and the audit are in quality/e3/model-accounts.integration.test.ts.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MODEL_PROVIDERS,
  ModelAccountCreateBodySchema,
  modelAccountApi,
  modelAccountBaseUrl,
  modelAccountListPath,
  normalizeModelBaseUrl,
} from "@crewmunk/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { modelSecrets, modelSecretsFromEnvironment } from "../src/model-secrets.js";
import { checkAccount } from "../src/workflow/model-accounts.js";

const binding = {
  accountId: "11111111-2222-4333-8444-555555555555",
  organizationId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
  provider: "openai_compatible",
  baseUrl: "https://models.example/v1",
};
const SECRET = "sk-test-0123456789abcdef";

describe("model secrets", () => {
  it("MC-U01 seals with a fresh nonce and opens only under the same key and binding", () => {
    const secrets = modelSecrets(randomBytes(32));
    const a = secrets.seal(SECRET, binding);
    const b = secrets.seal(SECRET, binding);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{11,5462}$/);
    expect(a).not.toContain(SECRET);
    expect(secrets.open(a, secrets.keyId, binding)).toBe(SECRET);
    // Copied to another row, organisation, provider or address: refused.
    for (const other of [
      { accountId: "11111111-2222-4333-8444-555555555556" },
      { organizationId: "66666666-7777-4888-8999-aaaaaaaaaaab" },
      { provider: "openai" },
      { baseUrl: "https://models.example/v2" },
      { baseUrl: null },
    ])
      expect(secrets.open(a, secrets.keyId, { ...binding, ...other })).toBeUndefined();
    // Another host key: its id differs, and even under a forged id the tag refuses it.
    const other = modelSecrets(randomBytes(32));
    expect(other.keyId).not.toBe(secrets.keyId);
    expect(other.open(a, secrets.keyId, binding)).toBeUndefined();
    expect(other.open(a, other.keyId, binding)).toBeUndefined();
    // Any altered part fails closed.
    const [v, iv, tag, body] = a.split(".") as [string, string, string, string];
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const altered of [
      [v, flip(iv), tag, body],
      [v, iv, flip(tag), body],
      [v, iv, tag, flip(body)],
      ["v2", iv, tag, body],
      [v, iv, tag],
    ])
      expect(secrets.open(altered.join("."), secrets.keyId, binding)).toBeUndefined();
  });

  it("MC-U02 reads the host key file: unset is off, malformed or unreadable stops the server", () => {
    expect(modelSecretsFromEnvironment({})).toBeUndefined();
    expect(modelSecretsFromEnvironment({ CREWMUNK_MODEL_SECRETS_KEY_FILE: "" })).toBeUndefined();
    const dir = mkdtempSync(path.join(tmpdir(), "model-secrets-"));
    const key = randomBytes(32).toString("hex");
    const file = path.join(dir, "key");
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
    const read = modelSecretsFromEnvironment({ CREWMUNK_MODEL_SECRETS_KEY_FILE: file });
    expect(read?.keyId).toBe(modelSecrets(Buffer.from(key, "hex")).keyId);
    const bad = path.join(dir, "bad");
    for (const content of [
      "",
      key.slice(2),
      `${key}00`,
      key.toUpperCase().replace(/[0-9]/g, "G"),
    ]) {
      writeFileSync(bad, content);
      expect(() => modelSecretsFromEnvironment({ CREWMUNK_MODEL_SECRETS_KEY_FILE: bad })).toThrow(
        /^CREWMUNK_MODEL_SECRETS_KEY_FILE must be/,
      );
    }
    expect(() =>
      modelSecretsFromEnvironment({ CREWMUNK_MODEL_SECRETS_KEY_FILE: path.join(dir, "absent") }),
    ).toThrow(/^CREWMUNK_MODEL_SECRETS_KEY_FILE must be/);
  });
});

describe("model account addresses", () => {
  it("MC-U03 needs https off the server's own machine or network", () => {
    expect(normalizeModelBaseUrl("https://openrouter.ai/api/v1/")).toBe(
      "https://openrouter.ai/api/v1",
    );
    for (const ok of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:8000/v1",
      "http://10.1.2.3/v1",
      "http://172.20.0.5/v1",
      "http://192.168.1.10:1234/v1",
      "http://[::1]:8080/v1",
      "http://ollama:11434/v1",
    ])
      expect(normalizeModelBaseUrl(ok), ok).toBe(ok);
    for (const refused of [
      "http://models.example/v1",
      "http://8.8.8.8/v1",
      "http://172.32.0.1/v1",
      "http://169.254.169.254/latest",
      "https://user:pw@models.example/v1",
      "https://models.example/v1?key=x",
      "https://models.example/v1#x",
      "https://models.example/v1?",
      "https://models.example/v1#",
      "ftp://models.example/v1",
      "not a url",
      `https://models.example/${"a".repeat(300)}`,
    ])
      expect(normalizeModelBaseUrl(refused), refused).toBeUndefined();
  });

  it("MC-U04 an OpenAI-compatible server needs its address; keys are printable tokens", () => {
    const body = { provider: "openai_compatible", label: "Serveur", secret: ` ${SECRET}\n` };
    expect(ModelAccountCreateBodySchema.safeParse(body).success).toBe(false);
    const parsed = ModelAccountCreateBodySchema.parse({
      ...body,
      baseUrl: "https://models.example/v1/",
    });
    expect(parsed).toEqual({
      provider: "openai_compatible",
      label: "Serveur",
      secret: SECRET,
      baseUrl: "https://models.example/v1",
    });
    for (const secret of ["short", "with space inside", "é-not-ascii-key-123"])
      expect(
        ModelAccountCreateBodySchema.safeParse({ ...body, baseUrl: "https://x.example", secret })
          .success,
      ).toBe(false);
  });
});

describe("the listing call", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });
  async function serve(handle: (req: IncomingMessage, res: ServerResponse) => void) {
    const seen: IncomingMessage[] = [];
    const server = createServer((req, res) => {
      seen.push(req);
      handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
  }

  it("MC-U05 lists the models with the key as a bearer token, and nothing else", async () => {
    const { base, seen } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "b-model" }, { id: "a-model" }, { id: "a-model" }, { id: 7 }, {}],
        }),
      );
    });
    expect(await checkAccount(base, SECRET)).toEqual({
      result: "ok",
      modelCount: 2,
      models: ["a-model", "b-model"],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe("/v1/models");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  it("MC-U06 names each failure without following a redirect", async () => {
    const answers: [number, string, string][] = [
      [401, "{}", "refused"],
      [403, "{}", "refused"],
      [404, "{}", "not_found"],
      [500, "{}", "unexpected"],
      [200, "not json", "unexpected"],
      [200, '{"object":"list"}', "unexpected"],
    ];
    for (const [status, text, result] of answers) {
      const { base } = await serve((_req, res) => {
        res.writeHead(status);
        res.end(text);
      });
      expect((await checkAccount(base, SECRET)).result, `${status} ${text}`).toBe(result);
      await close?.();
      close = undefined;
    }
    const target = await serve((_req, res) => res.end("{}"));
    const targetClose = close;
    close = undefined;
    const { base } = await serve((_req, res) => {
      res.writeHead(302, { location: `${target.base}/models` });
      res.end();
    });
    expect((await checkAccount(base, SECRET)).result).toBe("unexpected");
    expect(target.seen).toHaveLength(0);
    await targetClose?.();
  });

  it("MC-U07 an address nobody answers at is unreachable, and a huge answer is refused", async () => {
    const { base } = await serve((_req, res) => res.end("{}"));
    await close?.();
    close = undefined;
    expect((await checkAccount(base, SECRET)).result).toBe("unreachable");
    const big = await serve((_req, res) => {
      res.writeHead(200);
      res.end(`{"data":[${'{"id":"m"},'.repeat(300_000)}{"id":"z"}]}`);
    });
    expect((await checkAccount(big.base, SECRET)).result).toBe("unexpected");
  });
});

describe("named model providers (D70 batch B1)", () => {
  it("MC-U08 a named provider's calls go to its own https address, never one the person types", () => {
    for (const [provider, { baseUrl }] of Object.entries(MODEL_PROVIDERS)) {
      expect(normalizeModelBaseUrl(baseUrl), provider).toBe(baseUrl);
      expect(baseUrl.startsWith("https://"), provider).toBe(true);
      expect(modelAccountBaseUrl(provider, null)).toBe(baseUrl);
      // A row of a named provider that carries an address is refused, not followed.
      expect(modelAccountBaseUrl(provider, "https://elsewhere.example/v1")).toBeUndefined();
      const body = { provider, label: "Compte", secret: "sk-typed-0000" };
      expect(ModelAccountCreateBodySchema.safeParse(body).success, provider).toBe(true);
      expect(
        ModelAccountCreateBodySchema.safeParse({ ...body, baseUrl: "https://elsewhere.example/v1" })
          .success,
        provider,
      ).toBe(false);
    }
    expect(modelAccountBaseUrl("openai_compatible", "https://models.example/v1")).toBe(
      "https://models.example/v1",
    );
    expect(modelAccountBaseUrl("openai_compatible", null)).toBeUndefined();
    // A provider this release does not know, from a newer release's row: no address at all.
    expect(modelAccountBaseUrl("zai", null)).toBeUndefined();
    expect(modelAccountBaseUrl("__proto__", null)).toBeUndefined();
  });
});

describe("providers with their own API (D70 batch B2)", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });
  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const seen: IncomingMessage[] = [];
    const server = createServer((req, res) => {
      seen.push(req);
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
  }
  const json = (body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  it("MC-U09 Anthropic: the key goes in x-api-key with a fixed version, never as a bearer token", async () => {
    expect(modelAccountApi("anthropic")).toBe("anthropic");
    expect(modelAccountBaseUrl("anthropic", null)).toBe("https://api.anthropic.com/v1");
    const { base, seen } = await serve(
      json({ data: [{ id: "claude-b" }, { id: "claude-a" }], has_more: false }),
    );
    expect(await checkAccount(base, SECRET, fetch, "anthropic")).toEqual({
      result: "ok",
      modelCount: 2,
      models: ["claude-a", "claude-b"],
    });
    expect(seen[0]?.url).toBe("/v1/models?limit=1000");
    expect(seen[0]?.headers["x-api-key"]).toBe(SECRET);
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  it("MC-U10 Gemini: the key goes in x-goog-api-key, never in the address; 400 is a refused key", async () => {
    expect(modelAccountApi("gemini")).toBe("gemini");
    expect(modelAccountApi("mistral")).toBe("openai");
    expect(modelAccountApi("openai_compatible")).toBe("openai");
    const { base, seen } = await serve(
      json({ models: [{ name: "models/gemini-b" }, { name: "models/gemini-a" }, { id: "x" }] }),
    );
    expect(await checkAccount(base, SECRET, fetch, "gemini")).toEqual({
      result: "ok",
      modelCount: 2,
      models: ["gemini-a", "gemini-b"],
    });
    expect(seen[0]?.url).toBe("/v1/models?pageSize=1000");
    expect(seen[0]?.url).not.toContain(SECRET);
    expect(seen[0]?.headers["x-goog-api-key"]).toBe(SECRET);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    await close?.();
    const refused = await serve((_req, res) => {
      res.writeHead(400);
      res.end('{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}');
    });
    expect((await checkAccount(refused.base, SECRET, fetch, "gemini")).result).toBe("refused");
    // Another 400 (a region Gemini does not serve) is not the key's fault.
    await close?.();
    const region = await serve((_req, res) => {
      res.writeHead(400);
      res.end('{"error":{"status":"FAILED_PRECONDITION"}}');
    });
    expect((await checkAccount(region.base, SECRET, fetch, "gemini")).result).toBe("unexpected");
    // An OpenAI-format answer is not a Gemini listing, and the reverse.
    await close?.();
    const other = await serve(json({ data: [{ id: "m" }] }));
    expect((await checkAccount(other.base, SECRET, fetch, "gemini")).result).toBe("unexpected");
  });

  it("MC-U11 Azure OpenAI: the address is built from the resource's name; the key goes in api-key", async () => {
    const body = { provider: "azure_openai", label: "Azure", secret: "sk-typed-0000" };
    expect(ModelAccountCreateBodySchema.safeParse(body).success).toBe(false);
    expect(
      ModelAccountCreateBodySchema.parse({ ...body, resource: " Ma-Ressource " }),
    ).toMatchObject({ baseUrl: "https://ma-ressource.openai.azure.com/openai" });
    for (const resource of ["a.b", "-x", "x-", "evil.com/#", "x".repeat(64), "", "a"])
      expect(ModelAccountCreateBodySchema.safeParse({ ...body, resource }).success, resource).toBe(
        false,
      );
    // Only Azure takes a resource; Azure takes no address.
    expect(
      ModelAccountCreateBodySchema.safeParse({
        ...body,
        baseUrl: "https://x.openai.azure.com/openai",
      }).success,
    ).toBe(false);
    expect(
      ModelAccountCreateBodySchema.safeParse({ ...body, provider: "openai", resource: "r" })
        .success,
    ).toBe(false);
    expect(modelAccountApi("azure_openai")).toBe("azure");
    expect(modelAccountBaseUrl("azure_openai", "https://r1.openai.azure.com/openai")).toBe(
      "https://r1.openai.azure.com/openai",
    );
    for (const saved of [
      null,
      "https://evil.example/openai",
      "https://r1.openai.azure.com.evil.example/openai",
      "https://R1.openai.azure.com/openai",
      "https://r1.openai.azure.com./openai",
      "https://r1.openai.azure.com:8443/openai",
      "https://r1.openai.azure.com/openai/",
      "http://r1.openai.azure.com/openai",
      "https://x@r1.openai.azure.com/openai",
      "https://a.openai.azure.com/openai",
    ])
      expect(modelAccountBaseUrl("azure_openai", saved), String(saved)).toBeUndefined();
    const { base, seen } = await serve(
      json({ object: "list", data: [{ id: "gpt-b" }, { id: "gpt-a" }] }),
    );
    expect(await checkAccount(base, SECRET, fetch, "azure")).toEqual({
      result: "ok",
      modelCount: 2,
      models: ["gpt-a", "gpt-b"],
    });
    expect(seen[0]?.url).toBe("/v1/models?api-version=2024-10-21");
    expect(seen[0]?.headers["api-key"]).toBe(SECRET);
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  it("MC-U12 OpenRouter and Vercel list through a call that needs the key", async () => {
    expect(modelAccountListPath("openrouter")).toBe("/models/user");
    expect(modelAccountListPath("vercel")).toBe("/models?include_availability");
    expect(modelAccountListPath("mistral")).toBeUndefined();
    const { base, seen } = await serve(json({ data: [{ id: "m" }] }));
    await checkAccount(base, SECRET, fetch, "openai", "/models/user");
    expect(seen[0]?.url).toBe("/v1/models/user");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
  });
});
