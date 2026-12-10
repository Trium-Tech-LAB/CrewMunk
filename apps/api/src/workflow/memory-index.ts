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
  /**
   * Deletes the whole bank: its documents and everything Hindsight derived from them (facts,
   * entities, observations). An absent bank is not an error.
   */
  dropBank(bank: string): Promise<void>;
  /** The document ids that answer the query, best first, without repeats. */
  recall(bank: string, query: string): Promise<string[]>;
  /** The model provider the deployment named at install (`none`: no model call), if any. */
  readonly provider?: string;
}
export class MemoryIndexError extends Error {
  constructor(readonly status: number | "invalid" | "too_many" | "daily_cap") {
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
// Each retain may cost the provider's calls (Hindsight's extraction), outside CrewMunk's spend
// ledger: the API retains at most this many documents per UTC day, all projects together.
export const DEFAULT_MAX_RETAINS_PER_DAY = 200;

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
  const plain = new Error("CREWMUNK_MEMORY_INDEX_URL must be a plain http(s) URL");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw plain;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw plain;
  const keyFile = env.CREWMUNK_MEMORY_INDEX_KEY_FILE;
  const unreadable =
    "CREWMUNK_MEMORY_INDEX_KEY_FILE must be a readable file holding one printable token";
  let key: string | undefined;
  if (keyFile) {
    try {
      key = readFileSync(keyFile, "utf8").trim();
    } catch (cause) {
      throw new Error(unreadable, { cause });
    }
    if (!KEY.test(key)) throw new Error(unreadable);
  }
  const provider = env.CREWMUNK_MEMORY_INDEX_PROVIDER;
  // Same rule as E6MemoryIndexResponseSchema.provider and vps.mjs providerName.
  if (provider !== undefined && !/^[a-z][a-z0-9-]{1,39}$/.test(provider))
    throw new Error("CREWMUNK_MEMORY_INDEX_PROVIDER must be a provider name such as none");
  const cap = env.CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY;
  if (cap !== undefined && !/^(0|[1-9][0-9]{0,5})$/.test(cap))
    throw new Error(
      "CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY must be a whole number up to 999999",
    );
  return hindsightIndex(
    {
      origin: url.href.replace(/\/+$/, ""),
      key,
      maxRetainsPerDay: cap === undefined ? DEFAULT_MAX_RETAINS_PER_DAY : Number(cap),
      provider,
    },
    fetchImpl,
  );
}

export function hindsightIndex(
  {
    origin,
    key,
    maxRetainsPerDay = DEFAULT_MAX_RETAINS_PER_DAY,
    now = Date.now,
    provider,
  }: {
    origin: string;
    key?: string;
    maxRetainsPerDay?: number;
    now?: () => number;
    provider?: string;
  },
  fetchImpl: typeof fetch = fetch,
): MemoryIndex {
  // Retains counted per UTC day in this process; a restart starts the count again.
  let day = "";
  let retained = 0;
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
  // Banks this process created. A bank Hindsight no longer has (its volume lost or wiped) is
  // forgotten here as soon as a listing or a retain finds it absent, so the next retain creates it
  // again and the sweep rebuilds it.
  const ensured = new Set<string>();
  const memories = (bank: string, document: MemoryIndexDocument) =>
    call("POST", `${bankPath(bank)}/memories`, {
      timeoutMs: RETAIN_TIMEOUT_MS,
      body: {
        items: [
          {
            content: `${document.title}\n\n${document.text}`,
            document_id: documentIdOf(document),
            // No metadata: Hindsight's HTTP reference does not list it on retain items, and the
            // document id already names the request, draft and digest.
            context: "Décision d’architecture acceptée, registre du projet",
          },
        ],
        async: false,
      },
    });
  const ensure = async (bank: string) => {
    if (ensured.has(bank)) return;
    await call("PUT", bankPath(bank), { body: {} });
    ensured.add(bank);
  };
  return {
    ...(provider === undefined ? {} : { provider }),
    async documents(bank) {
      const ids: string[] = [];
      for (let offset = 0; offset < MAX_DOCUMENTS; offset += PAGE) {
        const page = (await call(
          "GET",
          `${bankPath(bank)}/documents?limit=${PAGE}&offset=${offset}`,
        )) as { items?: { id?: unknown }[] } | undefined;
        if (page === undefined) {
          ensured.delete(bank);
          return ids;
        }
        if (!Array.isArray(page.items)) throw new MemoryIndexError("invalid");
        for (const item of page.items) if (typeof item.id === "string") ids.push(item.id);
        if (page.items.length < PAGE) return ids;
      }
      // More than a register can hold: a distinct status in the log, for the operator to drain.
      throw new MemoryIndexError("too_many");
    },
    async retain(bank, document) {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== day) {
        day = today;
        retained = 0;
      }
      if (retained >= maxRetainsPerDay) throw new MemoryIndexError("daily_cap");
      retained += 1;
      await ensure(bank);
      try {
        await memories(bank, document);
      } catch (error) {
        if (!(error instanceof MemoryIndexError && error.status === 404)) throw error;
        ensured.delete(bank);
        await ensure(bank);
        await memories(bank, document);
      }
    },
    async remove(bank, documentId) {
      await call("DELETE", `${bankPath(bank)}/documents/${encodeURIComponent(documentId)}`);
    },
    async dropBank(bank) {
      // A synchronous cascade over everything the bank holds: the retain bound, not recall's.
      await call("DELETE", bankPath(bank), { timeoutMs: RETAIN_TIMEOUT_MS });
      ensured.delete(bank);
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
 * reference of an open request, then retains what is missing; switched off, or holding no accepted
 * decision, the bank is deleted as a whole. It reads the register, never an event log, so a replayed or late event cannot bring
 * a withdrawn source back, and after a restore it rebuilds the bank from what is still there.
 */
export async function reconcileProject(
  index: MemoryIndex,
  projectId: string,
  wanted: MemoryIndexDocument[],
) {
  const bank = bankOf(projectId);
  if (wanted.length === 0) {
    // Switched off, or nothing accepted any more: the bank goes as a whole, so nothing derived
    // from its documents stays behind. It is dropped without being listed first: a bank emptied
    // document by document (by an earlier version, or one past the listing cap) still holds what
    // Hindsight derived from them, and an absent bank answers 404, which is not an error. That
    // is one request per sweep, as the listing was.
    await index.dropBank(bank);
    return { dropped: true as const, retained: 0 };
  }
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
