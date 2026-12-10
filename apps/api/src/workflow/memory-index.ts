import { readFileSync } from "node:fs";

/**
 * E10 lot 5 (H2): the private Hindsight index of a project's register. Crewmunk's API is its only
 * client; neither the browser nor a runner ever holds its address or key. One bank per project
 * (every reader of a register reads the whole project), one Hindsight document per accepted
 * reference, named by its request, draft version and SHA-256. The index only suggests: a search
 * resolves every hit again from the register before showing it, and falls back to PostgreSQL.
 */
export interface MemoryIndexDocument {
  requestId: string;
  draftVersion: number;
  sha256: string;
  title: string;
  text: string;
}
export interface MemoryIndex {
  /** The document ids the project's bank holds; an absent bank holds none. */
  documents(bank: string): Promise<string[]>;
  retain(bank: string, document: MemoryIndexDocument): Promise<void>;
  /** Deletes one document; one already gone is not an error. */
  remove(bank: string, documentId: string): Promise<void>;
  /** The document ids that answer the query, best first, without repeats. */
  recall(bank: string, query: string): Promise<string[]>;
}
export class MemoryIndexError extends Error {
  constructor(readonly status: number | "invalid") {
    super(`Hindsight answered ${status}`);
  }
}

export const bankOf = (projectId: string) => `crewmunk-${projectId}`;
export const documentIdOf = (
  d: Pick<MemoryIndexDocument, "requestId" | "draftVersion" | "sha256">,
) => `${d.requestId}:${d.draftVersion}:${d.sha256}`;
const DOCUMENT_ID =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9][0-9]{0,8}):([0-9a-f]{64})$/;
/** A document id this index wrote, or undefined for anything else a bank may hold. */
export function parseDocumentId(id: unknown) {
  const match = typeof id === "string" ? DOCUMENT_ID.exec(id) : null;
  return match
    ? { requestId: match[1] as string, draftVersion: Number(match[2]), sha256: match[3] as string }
    : undefined;
}

export const RECALL_TIMEOUT_MS = 2000;
// Retaining waits for Hindsight's extraction (an LLM call): the indexer runs in the background.
export const RETAIN_TIMEOUT_MS = 120_000;
const PAGE = 100;
const MAX_DOCUMENTS = 10_000;
const KEY = /^[\x21-\x7e]{1,512}$/;

/**
 * Off unless CREWMUNK_MEMORY_INDEX_URL names the Hindsight API (http or https, no credentials,
 * query or fragment); its key, if any, is read from CREWMUNK_MEMORY_INDEX_KEY_FILE.
 */
export function memoryIndexFromEnvironment(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): MemoryIndex | undefined {
  const raw = env.CREWMUNK_MEMORY_INDEX_URL;
  if (raw === undefined || raw === "") return undefined;
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("CREWMUNK_MEMORY_INDEX_URL must be a plain http(s) URL");
  const keyFile = env.CREWMUNK_MEMORY_INDEX_KEY_FILE;
  const key = keyFile ? readFileSync(keyFile, "utf8").trim() : undefined;
  if (key !== undefined && !KEY.test(key))
    throw new Error("CREWMUNK_MEMORY_INDEX_KEY_FILE must hold one printable token");
  return hindsightIndex({ origin: url.href.replace(/\/+$/, ""), key }, fetchImpl);
}

export function hindsightIndex(
  { origin, key }: { origin: string; key?: string },
  fetchImpl: typeof fetch = fetch,
): MemoryIndex {
  const bankPath = (bank: string) => `/v1/default/banks/${encodeURIComponent(bank)}`;
  const call = async (
    method: string,
    path: string,
    { body, timeoutMs = RECALL_TIMEOUT_MS }: { body?: unknown; timeoutMs?: number } = {},
  ): Promise<unknown> => {
    const response = await fetchImpl(`${origin}${path}`, {
      method,
      headers: {
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(key && { authorization: `Bearer ${key}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404 && method !== "POST") {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new MemoryIndexError(response.status);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  };
  const ensured = new Set<string>();
  return {
    async documents(bank) {
      const ids: string[] = [];
      for (let offset = 0; offset < MAX_DOCUMENTS; offset += PAGE) {
        const page = (await call(
          "GET",
          `${bankPath(bank)}/documents?limit=${PAGE}&offset=${offset}`,
        )) as { items?: { id?: unknown }[] } | undefined;
        if (page === undefined) return ids;
        if (!Array.isArray(page.items)) throw new MemoryIndexError("invalid");
        for (const item of page.items) if (typeof item.id === "string") ids.push(item.id);
        if (page.items.length < PAGE) return ids;
      }
      throw new MemoryIndexError("invalid");
    },
    async retain(bank, document) {
      if (!ensured.has(bank)) {
        await call("PUT", bankPath(bank), { body: {} });
        ensured.add(bank);
      }
      await call("POST", `${bankPath(bank)}/memories`, {
        timeoutMs: RETAIN_TIMEOUT_MS,
        body: {
          items: [
            {
              content: `${document.title}\n\n${document.text}`,
              document_id: documentIdOf(document),
              context: "Décision d’architecture acceptée, registre du projet",
              metadata: {
                requestId: document.requestId,
                draftVersion: String(document.draftVersion),
                sha256: document.sha256,
              },
            },
          ],
          async: false,
        },
      });
    },
    async remove(bank, documentId) {
      await call("DELETE", `${bankPath(bank)}/documents/${encodeURIComponent(documentId)}`);
    },
    async recall(bank, query) {
      const answer = (await call("POST", `${bankPath(bank)}/memories/recall`, {
        body: { query, budget: "low", max_tokens: 4096, types: ["world", "experience"] },
      })) as { results?: { document_id?: unknown }[] } | undefined;
      if (!Array.isArray(answer?.results)) throw new MemoryIndexError("invalid");
      const ids: string[] = [];
      for (const { document_id: id } of answer.results)
        if (typeof id === "string" && !ids.includes(id)) ids.push(id);
      return ids;
    },
  };
}

/**
 * Brings a project's bank to what its register holds now: deletes what is no longer an accepted
 * reference of an open request (or every document, the project switched off), then retains what
 * is missing. It reads the register, never an event log, so a replayed or late event cannot bring
 * a withdrawn source back, and after a restore it rebuilds the bank from what is still there.
 */
export async function reconcileProject(
  index: MemoryIndex,
  projectId: string,
  wanted: MemoryIndexDocument[],
) {
  const bank = bankOf(projectId);
  const held = new Set(await index.documents(bank));
  const keep = new Set(wanted.map(documentIdOf));
  let removed = 0;
  let retained = 0;
  for (const id of held)
    if (!keep.has(id)) {
      await index.remove(bank, id);
      removed++;
    }
  for (const document of wanted)
    if (!held.has(documentIdOf(document))) {
      await index.retain(bank, document);
      retained++;
    }
  return { removed, retained };
}

/** The index's hits first, in its order, then PostgreSQL's, without repeats, up to the limit. */
export function mergeHits<T extends { requestId: string }>(index: T[], text: T[], limit: number) {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const item of [...index, ...text])
    if (!seen.has(item.requestId) && merged.length < limit) {
      seen.add(item.requestId);
      merged.push(item);
    }
  return merged;
}
