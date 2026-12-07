import { E3ErrorMessages } from "@crewmunk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../src/api";

// These cases assert the French contract texts that the French document shows.
vi.stubGlobal("document", { documentElement: { lang: "fr" } });
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("la liste des branches est bornée au dépôt choisi et rejette un commit tronqué", async () => {
  let called: URL | undefined;
  globalThis.fetch = async (path) => {
    called = new URL(String(path), "http://127.0.0.1:3201");
    return Response.json({ branches: [{ name: "release/v2", sha: "abc123" }] });
  };
  await expect(
    api.gitBranches("org", "equipe/produit", new AbortController().signal),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(called?.pathname).toBe("/api/e3/git/branches");
  expect(called?.searchParams.get("organizationId")).toBe("org");
  expect(called?.searchParams.get("repository")).toBe("equipe/produit");
});

test("DELETE sans corps conserve CSRF sans annoncer un corps JSON", async () => {
  const sent: Request[] = [];
  globalThis.fetch = async (path, options) => {
    sent.push(new Request(new URL(String(path), "http://127.0.0.1:3201"), options));
    return Response.json({ removed: true, cancelledInvitations: 0 });
  };
  await api.remove("project", "identity", new AbortController().signal);
  expect(sent[0].method).toBe("DELETE");
  expect(sent[0].headers.get("x-crewmunk-csrf")).toBe("1");
  expect(sent[0].headers.get("content-type")).toBeNull();
  expect(await sent[0].text()).toBe("");
});

test.each([
  { brief: 503, access: 200, expected: "indisponible" },
  { brief: 404, access: 200, expected: "indisponible" },
  { brief: 404, access: 404, expected: 404 },
  { brief: 403, access: 403, expected: 403 },
  { brief: 401, access: 200, expected: 401 },
])("cadrage $brief et accès E1 $access : $expected", async ({ brief, access, expected }) => {
  const id = "084ecd3a-dfcf-4ea1-8b3d-b7293b8a0b72";
  const calls: string[] = [];
  globalThis.fetch = async (path) => {
    const url = String(path);
    calls.push(url);
    if (url.startsWith("/api/e3/")) return new Response(null, { status: brief });
    if (access !== 200) return new Response(null, { status: access });
    return Response.json({
      project: {
        id,
        name: "Projet",
        organization: { id, name: "Équipe" },
        capabilities: ["project.read"],
      },
    });
  };
  const result = api.readableIdeaBrief(id, new AbortController().signal);
  if (expected === "indisponible") await expect(result).resolves.toBeNull();
  else await expect(result).rejects.toMatchObject({ status: expected });
  expect(calls).toEqual([
    `/api/e3/projects/${id}/idea`,
    ...([403, 404].includes(brief) ? [`/api/e1/projects/${id}`] : []),
  ]);
});

test("POST avec corps conserve le type JSON et CSRF", async () => {
  const sent: Request[] = [];
  globalThis.fetch = async (path, options) => {
    sent.push(new Request(new URL(String(path), "http://127.0.0.1:3201"), options));
    return Response.json({ signedOut: true });
  };
  await api.logout(new AbortController().signal);
  expect(sent[0].headers.get("x-crewmunk-csrf")).toBe("1");
  expect(sent[0].headers.get("x-crewmunk-project-representation")).toBe("3");
  expect(sent[0].headers.get("content-type")).toBe("application/json");
  expect(await sent[0].json()).toEqual({});
});

test.each([401, 403, 404])(
  "préserve HTTP %s si le proxy renvoie un corps non JSON",
  async (status) => {
    globalThis.fetch = async () => new Response("<html>Indisponible</html>", { status });
    await expect(api.session(new AbortController().signal)).rejects.toMatchObject({
      status,
      code: "UNAVAILABLE",
      message: "Le service local ne répond pas correctement. Réessayez.",
    });
  },
);

test.each([401, 403, 404])(
  "préserve HTTP %s si le corps JSON ne respecte pas le contrat",
  async (status) => {
    globalThis.fetch = async () =>
      Response.json({ message: "Détail inattendu du proxy" }, { status });
    await expect(api.session(new AbortController().signal)).rejects.toMatchObject({
      status,
      code: "UNAVAILABLE",
      message: "Le service local ne répond pas correctement. Réessayez.",
    });
  },
);

test("GET E1 conserve route, credentials, cache et signal après transport partagé", async () => {
  const signal = new AbortController().signal;
  let sent: { path: string; options?: RequestInit } | undefined;
  const session = {
    user: { id: "public-identity", name: "Identité publique", email: "public@example.invalid" },
    expiresAt: "2026-11-17T01:00:00.000Z",
  };
  globalThis.fetch = async (path, options) => {
    sent = { path: String(path), options };
    return Response.json(session);
  };
  await expect(api.session(signal)).resolves.toEqual(session);
  expect(sent?.path).toBe("/api/e1/session");
  expect(sent?.options?.method).toBe("GET");
  expect(sent?.options?.credentials).toBe("same-origin");
  expect(sent?.options?.cache).toBe("no-store");
  expect(sent?.options?.signal).toBe(signal);
  const headers = new Headers(sent?.options?.headers);
  expect(headers.get("x-crewmunk-project-representation")).toBe("3");
  expect(headers.get("x-crewmunk-csrf")).toBeNull();
  expect(sent?.options?.body).toBeUndefined();
});

test("le réglage de test envoie la révision et restitue les conflits au formulaire E1", async () => {
  let sent: Request | undefined;
  globalThis.fetch = async (path, options) => {
    sent = new Request(new URL(String(path), "http://127.0.0.1:3201"), options);
    return Response.json(
      { error: { code: "REVISION_CONFLICT", message: E3ErrorMessages.REVISION_CONFLICT } },
      { status: 409 },
    );
  };
  await expect(
    api.setTestSettings("projet/a", "auto_within_budget", 1, new AbortController().signal),
  ).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
  expect(sent?.method).toBe("PUT");
  expect(new URL(sent?.url ?? "").pathname).toBe("/api/e1/projects/projet%2Fa/test-settings");
  expect(await sent?.json()).toEqual({ expectedRevision: 1, mode: "auto_within_budget" });
});
