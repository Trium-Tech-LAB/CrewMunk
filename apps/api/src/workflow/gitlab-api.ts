import type { z } from "zod";
import { GitReaderError, readGithubJson } from "./git-reader.js";

export async function gitlabRequest(
  transport: typeof fetch,
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT";
    token?: string;
    body?: object;
    signal?: AbortSignal;
    onDispatch?: () => void;
  } = {},
) {
  const url = new URL(`https://gitlab.com/api/v4${path}`);
  if (!path.startsWith("/") || !url.pathname.startsWith("/api/v4/") || url.hash)
    throw new GitReaderError("DENIED");
  if (options.token !== undefined && !/^[\w.-]{1,1024}$/.test(options.token))
    throw new GitReaderError("DENIED");
  const timeout = AbortSignal.timeout(15_000);
  const request: RequestInit = {
    method: options.method ?? "GET",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    headers: {
      Accept: "application/json",
      "User-Agent": "Crewmunk",
      ...(options.token && { Authorization: `Bearer ${options.token}` }),
      ...(options.body && { "Content-Type": "application/json" }),
    },
    ...(options.body && { body: JSON.stringify(options.body) }),
  };
  try {
    options.onDispatch?.();
    const response = await transport(url.href, request);
    if (response.redirected || (response.url && response.url !== url.href)) {
      await response.body?.cancel();
      throw new GitReaderError("UNAVAILABLE");
    }
    return response;
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}

export async function readGitlabJson<T extends z.ZodType>(
  response: Response,
  schema: T,
  limit?: number,
): Promise<z.output<T>> {
  try {
    return schema.parse(await readGithubJson(response, limit));
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}

export function gitlabDenied(response: Response) {
  return (
    [401, 404, 451].includes(response.status) ||
    (response.status === 403 &&
      !response.headers.has("retry-after") &&
      response.headers.get("ratelimit-remaining") !== "0")
  );
}
