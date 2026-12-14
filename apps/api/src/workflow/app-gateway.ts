import { randomUUID } from "node:crypto";
import {
  APP_OPERATIONS,
  type AppCallRefusal,
  type AppCallResult,
  type AppOperation,
  PROJECT_APPS,
  type ProjectApp,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import { type ModelSecrets, modelSecretsFromEnvironment } from "../model-secrets.js";
import { authority } from "./data.js";

// P3 lot B (ADR-017, contract §5): the one way CrewMunk reads an outside App. Every call, from a
// script or not, goes through `call`, which, in order:
// 1. finds the operation in the curated catalogue and validates its input (a `write` stops here:
//    one card per write, lot D);
// 2. re-reads, in the database, the caller's current right to read the project, the project's
//    connection to the App (connected, not refused, readable with this host's key) and, for
//    GitHub, that the repository is one the project linked; bounds the calls of one execution;
//    then records the call before anything leaves;
// 3. sends one request to the App's fixed address, with the key the gateway alone opens, no
//    redirect, bounded time and size;
// 4. keeps only the operation's fields from the answer, each bounded, and records the outcome.
// The key never leaves this module; the answer is data, never instructions (F39).
export const APP_CALL_TIMEOUT_MS = 15_000;
const APP_CALL_MAX_BYTES = 2 * 1024 * 1024;
// The calls one execution (one Iris turn, one attempt) may make.
export const APP_CALLS_PER_EXECUTION = 20;
const GITHUB_API_VERSION = "2026-03-10";
const PER_PAGE = 20;
const TITLE_MAX = 300;
const BODY_MAX = 8000;
const COMMENT_MAX = 2000;

export type AppCallContext = {
  projectId: string;
  actorId: string;
  // One Iris turn or one attempt: its calls are numbered and bounded together.
  executionId: string;
};
export type AppGateway = {
  call(context: AppCallContext, operation: string, input: unknown): Promise<AppCallResult>;
};

const refuse = (reason: AppCallRefusal): AppCallResult => ({ ok: false, reason });
// One line or a paragraph of an App's text, bounded and without control characters but newlines.
export const clip = (value: unknown, max: number) =>
  typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : " ")).slice(0, max)
    : null;
export const at = (value: unknown, ...keys: (string | number)[]) =>
  keys.reduce<unknown>(
    (from, key) => (typeof from === "object" && from !== null ? Reflect.get(from, key) : undefined),
    value,
  );
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const int = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);

// The request each operation sends. GitHub's paths are built from validated parts only.
export type Request = { path: string; init: RequestInit };
function githubRequest(key: string, path: string): Request {
  return {
    path,
    init: {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${key}`,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "CrewMunk",
      },
    },
  };
}
export function linearRequest(key: string, query: string, variables: object): Request {
  return {
    path: "/graphql",
    init: {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: key,
      },
      body: JSON.stringify({ query, variables }),
    },
  };
}
const repoPath = (repository: string) =>
  repository
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");

const LINEAR_ISSUE_FIELDS =
  "identifier title url priority createdAt updatedAt state { name type } assignee { name } team { key name }";

// biome-ignore lint/suspicious/noExplicitAny: each operation's input was validated by its schema.
function requestOf(operation: AppOperation, input: any, key: string): Request {
  switch (operation) {
    case "github.listIssues":
    case "github.listPullRequests": {
      const kind = operation === "github.listIssues" ? "issues" : "pulls";
      const query = new URLSearchParams({
        state: input.state ?? "open",
        per_page: String(PER_PAGE),
        page: String(input.page ?? 1),
      });
      return githubRequest(key, `/repos/${repoPath(input.repository)}/${kind}?${query}`);
    }
    case "github.getIssue":
      return githubRequest(key, `/repos/${repoPath(input.repository)}/issues/${input.number}`);
    case "github.getPullRequest":
      return githubRequest(key, `/repos/${repoPath(input.repository)}/pulls/${input.number}`);
    case "linear.listTeams":
      return linearRequest(key, "query { teams(first: 50) { nodes { key name } } }", {});
    case "linear.listIssues": {
      const filter: Record<string, unknown> = {};
      if (input.team) filter.team = { key: { eq: input.team } };
      if (input.search) filter.title = { containsIgnoreCase: input.search };
      if (input.open !== false) filter.state = { type: { nin: ["completed", "canceled"] } };
      return linearRequest(
        key,
        `query ($first: Int!, $filter: IssueFilter) { issues(first: $first, filter: $filter, orderBy: updatedAt) { nodes { ${LINEAR_ISSUE_FIELDS} } } }`,
        { first: input.first ?? PER_PAGE, filter },
      );
    }
    case "linear.getIssue":
      return linearRequest(
        key,
        `query ($id: String!) { issue(id: $id) { ${LINEAR_ISSUE_FIELDS} description comments(first: 10) { nodes { body createdAt user { name } } } } }`,
        { id: input.issue },
      );
    // P3 lot D: writes never come here (`call` refuses them); app-writes.ts sends them.
    case "linear.createIssue":
    case "linear.addComment":
      throw new Error(`${operation} is a write`);
  }
}

const githubIssue = (item: unknown, withBody: boolean) => ({
  number: int(at(item, "number")),
  title: clip(at(item, "title"), TITLE_MAX),
  state: clip(at(item, "state"), 20),
  author: clip(at(item, "user", "login"), 39),
  labels: list(at(item, "labels"))
    .map((label) => clip(at(label, "name"), 50))
    .filter(Boolean)
    .slice(0, 20),
  comments: int(at(item, "comments")),
  createdAt: clip(at(item, "created_at"), 40),
  updatedAt: clip(at(item, "updated_at"), 40),
  url: clip(at(item, "html_url"), 300),
  ...(withBody && { body: clip(at(item, "body"), BODY_MAX) }),
});
const githubPull = (item: unknown, withBody: boolean) => ({
  number: int(at(item, "number")),
  title: clip(at(item, "title"), TITLE_MAX),
  state: clip(at(item, "state"), 20),
  draft: at(item, "draft") === true,
  merged: typeof at(item, "merged_at") === "string",
  author: clip(at(item, "user", "login"), 39),
  head: clip(at(item, "head", "ref"), 255),
  base: clip(at(item, "base", "ref"), 255),
  createdAt: clip(at(item, "created_at"), 40),
  updatedAt: clip(at(item, "updated_at"), 40),
  url: clip(at(item, "html_url"), 300),
  ...(withBody && { body: clip(at(item, "body"), BODY_MAX) }),
});
const linearIssue = (item: unknown) => ({
  identifier: clip(at(item, "identifier"), 30),
  title: clip(at(item, "title"), TITLE_MAX),
  state: clip(at(item, "state", "name"), 60),
  done: ["completed", "canceled"].includes(String(at(item, "state", "type"))),
  priority: int(at(item, "priority")),
  assignee: clip(at(item, "assignee", "name"), 120),
  team: clip(at(item, "team", "key"), 20),
  createdAt: clip(at(item, "createdAt"), 40),
  updatedAt: clip(at(item, "updatedAt"), 40),
  url: clip(at(item, "url"), 300),
});

/** The operation's fields from the App's answer; undefined when it is not what it reads. */
function shape(operation: AppOperation, body: unknown): unknown {
  switch (operation) {
    case "github.listIssues":
      if (!Array.isArray(body)) return undefined;
      // GitHub's issue list also holds pull requests: the operation keeps issues only.
      return body
        .filter((item) => at(item, "pull_request") === undefined)
        .map((item) => githubIssue(item, false));
    case "github.listPullRequests":
      return Array.isArray(body) ? body.map((item) => githubPull(item, false)) : undefined;
    case "github.getIssue":
      if (int(at(body, "number")) === null) return undefined;
      return githubIssue(body, true);
    case "github.getPullRequest":
      return int(at(body, "number")) === null ? undefined : githubPull(body, true);
    case "linear.listTeams": {
      const nodes = at(body, "data", "teams", "nodes");
      return Array.isArray(nodes)
        ? nodes.map((team) => ({
            key: clip(at(team, "key"), 20),
            name: clip(at(team, "name"), 120),
          }))
        : undefined;
    }
    case "linear.listIssues": {
      const nodes = at(body, "data", "issues", "nodes");
      return Array.isArray(nodes) ? nodes.map(linearIssue) : undefined;
    }
    case "linear.getIssue": {
      const issue = at(body, "data", "issue");
      if (typeof issue !== "object" || issue === null) return undefined;
      return {
        ...linearIssue(issue),
        description: clip(at(issue, "description"), BODY_MAX),
        comments: list(at(issue, "comments", "nodes")).map((comment) => ({
          author: clip(at(comment, "user", "name"), 120),
          createdAt: clip(at(comment, "createdAt"), 40),
          body: clip(at(comment, "body"), COMMENT_MAX),
        })),
      };
    }
  }
}

export async function readBounded(response: Response) {
  if (!response.body) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > APP_CALL_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

type Sent = { outcome: "ok"; data: unknown } | { outcome: AppCallRefusal; keyRefused?: true };
async function send(
  app: ProjectApp,
  operation: AppOperation,
  request: Request,
  fetchImpl: typeof fetch,
): Promise<Sent> {
  let response: Response;
  try {
    response = await fetchImpl(`${PROJECT_APPS[app].host}${request.path}`, {
      ...request.init,
      redirect: "manual",
      signal: AbortSignal.timeout(APP_CALL_TIMEOUT_MS),
    });
  } catch {
    return { outcome: "unreachable" };
  }
  try {
    const { status, headers } = response;
    if (status === 401) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "app_refused", keyRefused: true };
    }
    if (
      status === 429 ||
      (status === 403 &&
        (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")))
    ) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "limit_reached" };
    }
    // The key is valid but may not reach this item: GitHub answers 403 or 404 alike.
    if (status === 403 || status === 404) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "not_found" };
    }
    const body = await readBounded(response);
    if (app === "linear") {
      const code = at(body, "errors", 0, "extensions", "code");
      if (code === "AUTHENTICATION_ERROR") return { outcome: "app_refused", keyRefused: true };
      if (code === "RATELIMITED") return { outcome: "limit_reached" };
      // Linear answers an unknown issue with an error and no data.
      if (
        operation === "linear.getIssue" &&
        (at(body, "data", "issue") === null ||
          (Array.isArray(at(body, "errors")) && at(body, "data") == null))
      )
        return { outcome: "not_found" };
      if (at(body, "errors") !== undefined) return { outcome: "unexpected" };
    }
    if (status !== 200 || body === undefined) return { outcome: "unexpected" };
    // The issue endpoint answers a pull request's number too: there is no such issue.
    if (operation === "github.getIssue" && at(body, "pull_request") !== undefined)
      return { outcome: "not_found" };
    const data = shape(operation, body);
    return data === undefined ? { outcome: "unexpected" } : { outcome: "ok", data };
  } catch {
    return { outcome: "unreachable" };
  }
}

type Row = { secret_ciphertext: string; key_id: string; refused_at: Date | null };

export async function inTransaction<T>(pool: Pool, work: (c: PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const value = await work(c);
    await c.query("COMMIT");
    return value;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    c.release();
  }
}

export function createAppGateway(
  pool: Pool,
  fetchImpl: typeof fetch = fetch,
  secrets: ModelSecrets | undefined = modelSecretsFromEnvironment(process.env),
): AppGateway {
  return {
    async call(context, operationName, input) {
      if (!Object.hasOwn(APP_OPERATIONS, operationName)) return refuse("unknown_operation");
      const operation = operationName as AppOperation;
      const manifest = APP_OPERATIONS[operation];
      if ((manifest.effect as string) !== "read") return refuse("write_needs_card");
      const parsed = manifest.input.safeParse(input ?? {});
      if (!parsed.success) return refuse("invalid_input");
      const app = manifest.app as ProjectApp;
      const { projectId, actorId, executionId } = context;
      type Admitted = { refused: AppCallRefusal } | { id: string; key: string; ciphertext: string };
      const admitted = await inTransaction(pool, async (c): Promise<Admitted> => {
        if (!(await authority(c, projectId, actorId, "project.read")))
          return { refused: "not_allowed" };
        // The calls of one execution are numbered one at a time, so the bound holds when a
        // script sends several at once.
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `crewmunk-app-calls:${executionId}`,
        ]);
        const {
          rows: [row],
        } = await c.query<Row>(
          "SELECT secret_ciphertext, key_id, refused_at FROM project_apps WHERE project_id=$1 AND app=$2",
          [projectId, app],
        );
        const key =
          row && !row.refused_at
            ? secrets?.open(row.secret_ciphertext, row.key_id, { projectId, app })
            : undefined;
        if (!row || key === undefined) return { refused: "not_connected" };
        const repository = (parsed.data as { repository?: string }).repository;
        if (repository !== undefined) {
          const linked = await c.query(
            `SELECT 1 FROM project_github_repositories WHERE project_id=$1
             AND repository_id !~ '^gitlab:' AND lower(full_name)=lower($2)`,
            [projectId, repository],
          );
          if (!linked.rowCount) return { refused: "repository_not_linked" };
        }
        // A call whose outcome was never written (a crash, a lost connection) ends as unexpected
        // once it is long past its time, so no record stays open.
        await c.query(
          `UPDATE project_app_calls SET outcome='unexpected', ended_at=greatest(clock_timestamp(), started_at)
           WHERE project_id=$1 AND outcome IS NULL
             AND started_at < clock_timestamp() - make_interval(secs => $2)`,
          [projectId, APP_CALL_TIMEOUT_MS / 1000 + 60],
        );
        const {
          rows: [count],
        } = await c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM project_app_calls WHERE execution_id=$1",
          [executionId],
        );
        const index = count?.n ?? 0;
        if (index >= APP_CALLS_PER_EXECUTION) return { refused: "limit_reached" };
        const id = randomUUID();
        await c.query(
          `INSERT INTO project_app_calls(id,project_id,app,operation,actor_id,execution_id,call_index)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [id, projectId, app, operation, actorId, executionId, index],
        );
        return { id, key, ciphertext: row.secret_ciphertext };
      });
      if ("refused" in admitted) return refuse(admitted.refused);
      const sent = await send(
        app,
        operation,
        requestOf(operation, parsed.data, admitted.key),
        fetchImpl,
      );
      await inTransaction(pool, async (c) => {
        await c.query(
          // The clock may step back: an end never precedes its start.
          "UPDATE project_app_calls SET outcome=$2, ended_at=greatest(clock_timestamp(), started_at) WHERE id=$1",
          [admitted.id, sent.outcome],
        );
        // A key the App no longer accepts stops serving every call, until a check or a new key.
        if ("keyRefused" in sent)
          await c.query(
            `UPDATE project_apps SET refused_at=coalesce(refused_at, clock_timestamp())
             WHERE project_id=$1 AND app=$2 AND secret_ciphertext=$3`,
            [projectId, app, admitted.ciphertext],
          );
      });
      return sent.outcome === "ok" ? { ok: true, data: sent.data } : refuse(sent.outcome);
    },
  };
}

/**
 * The Apps Iris may read in this project now: connected, not refused, sealed with this host's
 * key, and for GitHub only with at least one linked GitHub repository. Null when there is none.
 */
export async function readableApps(
  c: PoolClient,
  projectId: string,
  hostKeyId: string | undefined,
): Promise<{ apps: ProjectApp[]; repositories: string[] } | null> {
  if (!hostKeyId) return null;
  const connected = (
    await c.query<{ app: string }>(
      "SELECT app FROM project_apps WHERE project_id=$1 AND refused_at IS NULL AND key_id=$2 ORDER BY app",
      [projectId, hostKeyId],
    )
  ).rows
    .map((row) => row.app)
    .filter((app): app is ProjectApp => Object.hasOwn(PROJECT_APPS, app));
  const repositories = connected.includes("github")
    ? (
        await c.query<{ full_name: string }>(
          `SELECT full_name FROM project_github_repositories
           WHERE project_id=$1 AND repository_id !~ '^gitlab:' ORDER BY full_name LIMIT 20`,
          [projectId],
        )
      ).rows.map((row) => row.full_name)
    : [];
  const apps = connected.filter((app) => app !== "github" || repositories.length > 0);
  return apps.length ? { apps, repositories } : null;
}
