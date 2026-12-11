// P3 lot A: the check a key goes through before a project keeps it, and how App keys are sealed.
// Every call goes to a stand-in `fetch`: no App is reached.
import { randomBytes } from "node:crypto";
import { PROJECT_APPS } from "@crewmunk/contracts";
import { describe, expect, it } from "vitest";
import { modelSecrets } from "../src/model-secrets.js";
import { checkAppKey } from "../src/workflow/project-apps.js";

const GITHUB_KEY = `github_pat_${"A1".repeat(20)}`;
const CLASSIC_KEY = `ghp_${"b2".repeat(18)}`;
const LINEAR_KEY = `lin_api_${"C3".repeat(20)}`;

type Seen = { url: string; init: RequestInit };
function stand(answer: (call: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    seen.push(call);
    return answer(call);
  }) as typeof fetch;
  return { impl, seen };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const header = (call: Seen | undefined, name: string) =>
  new Headers(call?.init.headers).get(name) ?? undefined;

describe("checking a GitHub key", () => {
  it("APPS-U01 asks GitHub's fixed address who the key is, with the key as a bearer token", async () => {
    const github = stand(() => json({ login: "octocat" }));
    expect(await checkAppKey("github", GITHUB_KEY, github.impl)).toEqual({
      result: "ok",
      account: "octocat",
    });
    expect(github.seen).toHaveLength(1);
    expect(github.seen[0]?.url).toBe(`${PROJECT_APPS.github.host}/user`);
    expect(header(github.seen[0], "authorization")).toBe(`Bearer ${GITHUB_KEY}`);
    expect(github.seen[0]?.init.redirect).toBe("manual");
    expect(github.seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("APPS-U02 refuses a classic token that can write, and takes one whose scopes only read", async () => {
    const writes = stand(() => json({ login: "octocat" }, 200, { "x-oauth-scopes": "repo, gist" }));
    expect((await checkAppKey("github", CLASSIC_KEY, writes.impl)).result).toBe("too_broad");
    const reads = stand(() =>
      json({ login: "octocat" }, 200, { "x-oauth-scopes": "read:org, user:email" }),
    );
    expect((await checkAppKey("github", CLASSIC_KEY, reads.impl)).result).toBe("ok");
  });

  it("APPS-U03 says refused for 401 and 403 (not a rate limit), and never follows a redirect", async () => {
    for (const status of [401, 403])
      expect(
        (await checkAppKey("github", GITHUB_KEY, stand(() => json({}, status)).impl)).result,
      ).toBe("refused");
    // A valid key out of rate limit is not a refused key: nothing is said about it.
    for (const limited of [{ "x-ratelimit-remaining": "0" }, { "retry-after": "60" }])
      expect(
        (await checkAppKey("github", GITHUB_KEY, stand(() => json({}, 403, limited)).impl)).result,
      ).toBe("unreachable");
    const moved = stand(
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }),
    );
    expect((await checkAppKey("github", GITHUB_KEY, moved.impl)).result).toBe("unexpected");
    expect(moved.seen).toHaveLength(1);
  });
});

describe("checking a Linear key", () => {
  it("APPS-U04 sends the key bare to Linear's GraphQL address and names the person and workspace", async () => {
    const linear = stand(() =>
      json({ data: { viewer: { name: "Ada\nLovelace" }, organization: { name: "Acme" } } }),
    );
    expect(await checkAppKey("linear", LINEAR_KEY, linear.impl)).toEqual({
      result: "ok",
      account: "Ada Lovelace · Acme",
    });
    expect(linear.seen[0]?.url).toBe(`${PROJECT_APPS.linear.host}/graphql`);
    expect(linear.seen[0]?.init.method).toBe("POST");
    expect(header(linear.seen[0], "authorization")).toBe(LINEAR_KEY);
  });

  it("APPS-U05 reads Linear's authentication error as refused, even as a 400", async () => {
    const linear = stand(() =>
      json(
        {
          errors: [
            { message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } },
          ],
        },
        400,
      ),
    );
    expect((await checkAppKey("linear", LINEAR_KEY, linear.impl)).result).toBe("refused");
  });
});

describe("any App", () => {
  it("APPS-U06 sends nothing for a text that is not a key of that App", async () => {
    const never = stand(() => json({}));
    expect((await checkAppKey("github", LINEAR_KEY, never.impl)).result).toBe("wrong_kind");
    expect((await checkAppKey("linear", GITHUB_KEY, never.impl)).result).toBe("wrong_kind");
    expect((await checkAppKey("github", `${GITHUB_KEY} extra`, never.impl)).result).toBe(
      "wrong_kind",
    );
    expect(never.seen).toEqual([]);
  });

  it("APPS-U07 answers unreachable when nothing answers, unexpected for an oversized answer", async () => {
    const down = stand(() => Promise.reject(new TypeError("fetch failed")));
    expect((await checkAppKey("linear", LINEAR_KEY, down.impl)).result).toBe("unreachable");
    const huge = stand(
      () => new Response(`{"login":"${"x".repeat(300 * 1024)}"}`, { status: 200 }),
    );
    expect((await checkAppKey("github", GITHUB_KEY, huge.impl)).result).toBe("unexpected");
  });
});

describe("sealing an App key", () => {
  it("APPS-U08 opens only for its own project and App, never as a model key", () => {
    const secrets = modelSecrets(randomBytes(32));
    const sealed = secrets.seal(LINEAR_KEY, { projectId: "p1", app: "linear" });
    expect(secrets.open(sealed, secrets.keyId, { projectId: "p1", app: "linear" })).toBe(
      LINEAR_KEY,
    );
    expect(secrets.open(sealed, secrets.keyId, { projectId: "p2", app: "linear" })).toBeUndefined();
    expect(secrets.open(sealed, secrets.keyId, { projectId: "p1", app: "github" })).toBeUndefined();
    expect(
      secrets.open(sealed, secrets.keyId, {
        accountId: "p1",
        organizationId: "linear",
        provider: "linear",
        baseUrl: null,
      }),
    ).toBeUndefined();
    // Another host key never opens it.
    expect(
      modelSecrets(randomBytes(32)).open(sealed, secrets.keyId, { projectId: "p1", app: "linear" }),
    ).toBeUndefined();
  });
});
