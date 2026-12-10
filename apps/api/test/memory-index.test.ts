import { mkdtempSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  type MemoryIndex,
  type MemoryIndexDocument,
  bankOf,
  documentIdOf,
  hindsightIndex,
  memoryIndexFromEnvironment,
  mergeHits,
  parseDocumentId,
  reconcileProject,
} from "../src/workflow/memory-index.js";

const PROJECT = "11111111-2222-4333-8444-555555555555";
const doc = (n: number, over: Partial<MemoryIndexDocument> = {}): MemoryIndexDocument => ({
  requestId: `00000000-0000-4000-8000-00000000000${n}`,
  draftVersion: n,
  sha256: String(n).repeat(64).slice(0, 64),
  title: `Décision ${n}`,
  text: `Texte ${n}`,
  ...over,
});

// A Hindsight 1.3 stand-in: banks of documents, every request recorded.
type Seen = { method: string; url: string; auth?: string; body?: unknown };
async function fakeHindsight({ hang = false, status = 200 } = {}) {
  const seen: Seen[] = [];
  const banks = new Map<string, Map<string, string>>();
  const body = async (req: IncomingMessage) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    return text ? JSON.parse(text) : undefined;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const record: Seen = {
      method: req.method ?? "",
      url: `${url.pathname}${url.search}`,
      body: await body(req),
      ...(req.headers.authorization && { auth: req.headers.authorization }),
    };
    seen.push(record);
    if (hang) return;
    if (status !== 200) {
      res.writeHead(status).end();
      return;
    }
    const match = /^\/v1\/default\/banks\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const bank = match?.[1] ? decodeURIComponent(match[1]) : "";
    const rest = match?.[2] ?? "";
    const json = (value: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "PUT" && rest === "") {
      banks.set(bank, banks.get(bank) ?? new Map());
      return json({ bank_id: bank });
    }
    const documents = banks.get(bank);
    if (!documents) return res.writeHead(404).end();
    if (req.method === "DELETE" && rest === "") {
      banks.delete(bank);
      return json({ success: true });
    }
    if (req.method === "GET" && rest === "/documents") {
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("offset"));
      const ids = [...documents.keys()];
      return json({
        items: ids.slice(offset, offset + limit).map((id) => ({ id })),
        total: ids.length,
        limit,
        offset,
      });
    }
    if (req.method === "POST" && rest === "/memories") {
      for (const item of (record.body as { items: { document_id: string; content: string }[] })
        .items)
        documents.set(item.document_id, item.content);
      return json({ success: true, bank_id: bank });
    }
    if (req.method === "DELETE" && rest.startsWith("/documents/")) {
      const id = decodeURIComponent(rest.slice("/documents/".length));
      if (!documents.delete(id)) return res.writeHead(404).end();
      return json({ success: true });
    }
    if (req.method === "POST" && rest === "/memories/recall") {
      const { query } = record.body as { query: string };
      const results = [...documents.entries()]
        .filter(([, content]) => content.includes(query))
        .flatMap(([id]) => [
          { id: `${id}-a`, text: "fait", document_id: id },
          { id: `${id}-b`, text: "autre fait", document_id: id },
        ]);
      return json({ results: [...results, { id: "x", text: "orphelin" }] });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { origin, seen, banks };
}
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

it("E10-H2-01 retains, lists, recalls and deletes one document per reference, in the project's own bank, with its key", async () => {
  const hindsight = await fakeHindsight();
  const index = hindsightIndex({ origin: hindsight.origin, key: "hsk_test" });
  const bank = bankOf(PROJECT);
  expect(await index.documents(bank), "an absent bank holds nothing").toEqual([]);
  await index.retain(bank, doc(1, { text: "Les barres d’outils se ferment avec Échap." }));
  await index.retain(bank, doc(2));
  expect(await index.documents(bank)).toEqual([documentIdOf(doc(1)), documentIdOf(doc(2))]);
  // Each document once, in Hindsight's order, whatever facts it was split into.
  expect(await index.recall(bank, "Échap")).toEqual([documentIdOf(doc(1))]);
  await index.remove(bank, documentIdOf(doc(1)));
  await index.remove(bank, documentIdOf(doc(1)));
  expect(await index.documents(bank)).toEqual([documentIdOf(doc(2))]);
  // The bank is created once; every call carries the key; the retained item names its source.
  expect(hindsight.seen.filter((s) => s.method === "PUT")).toHaveLength(1);
  expect(hindsight.seen.every((s) => s.auth === "Bearer hsk_test")).toBe(true);
  const retained = hindsight.seen.find((s) => s.url.endsWith("/memories"))?.body as {
    items: Record<string, unknown>[];
    async: boolean;
  };
  expect(retained.async).toBe(false);
  expect(retained.items[0]).toEqual({
    content: "Décision 1\n\nLes barres d’outils se ferment avec Échap.",
    document_id: documentIdOf(doc(1)),
    context: "Décision d’architecture acceptée, registre du projet",
  });
  expect(hindsight.seen[0]?.url).toBe(
    `/v1/default/banks/crewmunk-${PROJECT}/documents?limit=100&offset=0`,
  );
});

it("E10-H2-02 a silent or failing Hindsight is an error within its bound, never a result", async () => {
  const silent = await fakeHindsight({ hang: true });
  const started = Date.now();
  await expect(
    hindsightIndex({ origin: silent.origin }).recall(bankOf(PROJECT), "Échap"),
  ).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(4000);
  const failing = await fakeHindsight({ status: 500 });
  await expect(
    hindsightIndex({ origin: failing.origin }).recall(bankOf(PROJECT), "Échap"),
  ).rejects.toThrow("Hindsight answered 500");
  await expect(
    hindsightIndex({ origin: failing.origin }).documents(bankOf(PROJECT)),
  ).rejects.toThrow("Hindsight answered 500");
});

it("E10-H2-03 reconciling follows the register: a withdrawn or superseded source leaves, a new one comes, a second pass does nothing", async () => {
  const hindsight = await fakeHindsight();
  const index = hindsightIndex({ origin: hindsight.origin });
  expect(await reconcileProject(index, PROJECT, [doc(1), doc(2)])).toEqual({
    removed: 0,
    retained: 2,
  });
  // Request 2 withdrawn, request 1 accepted again at a new draft, request 3 accepted.
  const next = [doc(1, { draftVersion: 4, sha256: "f".repeat(64) }), doc(3)];
  expect(await reconcileProject(index, PROJECT, next)).toEqual({ removed: 2, retained: 2 });
  expect((await index.documents(bankOf(PROJECT))).sort()).toEqual(next.map(documentIdOf).sort());
  const calls = hindsight.seen.length;
  // Replaying the same register (a late event, a second API process) changes nothing.
  expect(await reconcileProject(index, PROJECT, next)).toEqual({ removed: 0, retained: 0 });
  expect(hindsight.seen.slice(calls).map((s) => s.method)).toEqual(["GET"]);
  // Switched off: the bank is emptied, and anything foreign to the register goes with it.
  hindsight.banks.get(bankOf(PROJECT))?.set("written-by-hand", "x");
  const before = hindsight.seen.length;
  expect(await reconcileProject(index, PROJECT, [])).toEqual({ dropped: true, retained: 0 });
  expect(await index.documents(bankOf(PROJECT))).toEqual([]);
  // In one call, the bank as a whole: what Hindsight derived from the documents goes too.
  const bankUrl = `/v1/default/banks/${bankOf(PROJECT)}`;
  expect(
    hindsight.seen
      .slice(before)
      .filter((s) => s.method === "DELETE")
      .map((s) => s.url),
  ).toEqual([bankUrl]);
  expect(hindsight.banks.has(bankOf(PROJECT))).toBe(false);
  // Already absent: the next sweep asks again, Hindsight answers 404, and that is no error.
  const again = hindsight.seen.length;
  expect(await reconcileProject(index, PROJECT, [])).toEqual({ dropped: true, retained: 0 });
  expect(hindsight.seen.slice(again).map((s) => `${s.method} ${s.url}`)).toEqual([
    `DELETE ${bankUrl}`,
  ]);
  // A bank that lists no document but still exists (emptied one document at a time by an
  // earlier version: Hindsight keeps what it derived) is dropped too.
  hindsight.banks.set(bankOf(PROJECT), new Map());
  await reconcileProject(index, PROJECT, []);
  expect(hindsight.banks.has(bankOf(PROJECT))).toBe(false);
  // Switched on again: the bank comes back.
  expect(await reconcileProject(index, PROJECT, [doc(1)])).toEqual({ removed: 0, retained: 1 });
  expect(await index.documents(bankOf(PROJECT))).toEqual([documentIdOf(doc(1))]);
});

it("E10-H2-11 a bank past the listing cap still empties when switched off, and stops a reconcile otherwise", async () => {
  const hindsight = await fakeHindsight();
  const index = hindsightIndex({ origin: hindsight.origin });
  hindsight.banks.set(
    bankOf(PROJECT),
    new Map(Array.from({ length: 10_001 }, (_, n) => [`foreign-${n}`, "x"])),
  );
  await expect(reconcileProject(index, PROJECT, [doc(1)])).rejects.toMatchObject({
    status: "too_many",
  });
  expect(await reconcileProject(index, PROJECT, [])).toEqual({ dropped: true, retained: 0 });
  expect(hindsight.banks.has(bankOf(PROJECT))).toBe(false);
});

it("E10-H2-04 a restore on either side is repaired from the register, without a restart", async () => {
  const hindsight = await fakeHindsight();
  const index = hindsightIndex({ origin: hindsight.origin });
  await reconcileProject(index, PROJECT, [doc(1), doc(2), doc(3)]);
  // The database came back from a backup taken when only decision 1 was accepted.
  expect(await reconcileProject(index, PROJECT, [doc(1)])).toEqual({ removed: 2, retained: 0 });
  expect(await index.documents(bankOf(PROJECT))).toEqual([documentIdOf(doc(1))]);
  // Hindsight lost its data (volume wiped): the bank is created again and rebuilt, without a
  // restart of this process, whether a listing or a retain finds it gone first.
  hindsight.banks.clear();
  expect(await reconcileProject(index, PROJECT, [doc(1), doc(2)])).toEqual({
    removed: 0,
    retained: 2,
  });
  expect((await index.documents(bankOf(PROJECT))).sort()).toEqual(
    [doc(1), doc(2)].map(documentIdOf).sort(),
  );
  hindsight.banks.clear();
  await index.retain(bankOf(PROJECT), doc(3));
  expect(await index.documents(bankOf(PROJECT))).toEqual([documentIdOf(doc(3))]);
});

it("E10-H2-05 document ids parse only as written; hits merge index first, without repeats, within the limit", () => {
  expect(parseDocumentId(documentIdOf(doc(2)))).toEqual({
    requestId: doc(2).requestId,
    draftVersion: 2,
    sha256: doc(2).sha256,
  });
  for (const foreign of [
    "x",
    `${doc(2).requestId}:0:${doc(2).sha256}`,
    `${doc(2).requestId}:2:${"A".repeat(64)}`,
    `${doc(2).requestId}:2:${doc(2).sha256}:extra`,
    42,
    null,
  ])
    expect(parseDocumentId(foreign)).toBeUndefined();
  const hit = (requestId: string, from: string) => ({ requestId, from });
  expect(
    mergeHits(
      [hit("b", "index"), hit("a", "index")],
      [hit("a", "text"), hit("c", "text"), hit("d", "text")],
      3,
    ),
  ).toEqual([hit("b", "index"), hit("a", "index"), hit("c", "text")]);
});

it("E10-H2-06 the deployment switch is off unless a plain URL is set, and a key file holds one token", () => {
  expect(memoryIndexFromEnvironment({})).toBeUndefined();
  expect(memoryIndexFromEnvironment({ CREWMUNK_MEMORY_INDEX_URL: "" })).toBeUndefined();
  const index: MemoryIndex | undefined = memoryIndexFromEnvironment({
    CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888/",
  });
  expect(index).toBeDefined();
  for (const url of [
    "ftp://127.0.0.1",
    "http://user:pass@127.0.0.1",
    "http://127.0.0.1/?key=x",
    "http://127.0.0.1/#x",
    "not a url",
  ])
    expect(() => memoryIndexFromEnvironment({ CREWMUNK_MEMORY_INDEX_URL: url })).toThrow(
      "CREWMUNK_MEMORY_INDEX_URL must be a plain http(s) URL",
    );
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-memory-index-"));
  const good = path.join(dir, "good");
  const bad = path.join(dir, "bad");
  writeFileSync(good, "hsk_abc\n", { mode: 0o600 });
  writeFileSync(bad, "two tokens\n", { mode: 0o600 });
  expect(
    memoryIndexFromEnvironment({
      CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
      CREWMUNK_MEMORY_INDEX_KEY_FILE: good,
    }),
  ).toBeDefined();
  expect(() =>
    memoryIndexFromEnvironment({
      CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
      CREWMUNK_MEMORY_INDEX_KEY_FILE: bad,
    }),
  ).toThrow("one printable token");
  // A missing or unreadable key file names the setting, not only the path.
  expect(() =>
    memoryIndexFromEnvironment({
      CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
      CREWMUNK_MEMORY_INDEX_KEY_FILE: path.join(dir, "absent"),
    }),
  ).toThrow("CREWMUNK_MEMORY_INDEX_KEY_FILE must be a readable file");
  // The provider named at install is shown to people; only a plain name is taken.
  expect(
    memoryIndexFromEnvironment({
      CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
      CREWMUNK_MEMORY_INDEX_PROVIDER: "opencode-go",
    })?.provider,
  ).toBe("opencode-go");
  expect(
    memoryIndexFromEnvironment({ CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888" })?.provider,
  ).toBeUndefined();
  for (const provider of ["Open Go", "", "x"])
    expect(() =>
      memoryIndexFromEnvironment({
        CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
        CREWMUNK_MEMORY_INDEX_PROVIDER: provider,
      }),
    ).toThrow("CREWMUNK_MEMORY_INDEX_PROVIDER must be a provider name");
  for (const cap of ["-1", "1.5", "x", "01", "1000000"])
    expect(() =>
      memoryIndexFromEnvironment({
        CREWMUNK_MEMORY_INDEX_URL: "http://127.0.0.1:8888",
        CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY: cap,
      }),
    ).toThrow("CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY");
});

it("E10-H2-10 retains stop at the daily cap, for every project together, until the next UTC day", async () => {
  const hindsight = await fakeHindsight();
  let clock = Date.parse("2026-12-10T23:59:00Z");
  const index = hindsightIndex({
    origin: hindsight.origin,
    maxRetainsPerDay: 2,
    now: () => clock,
  });
  await index.retain(bankOf(PROJECT), doc(1));
  await index.retain(bankOf("99999999-2222-4333-8444-555555555555"), doc(2));
  await expect(index.retain(bankOf(PROJECT), doc(3))).rejects.toMatchObject({
    status: "daily_cap",
  });
  // The reconcile stops there too: what it could not retain waits for the next day.
  await expect(reconcileProject(index, PROJECT, [doc(1), doc(3)])).rejects.toMatchObject({
    status: "daily_cap",
  });
  const posts = () => hindsight.seen.filter((s) => s.url.endsWith("/memories")).length;
  expect(posts()).toBe(2);
  clock = Date.parse("2026-12-11T00:00:01Z");
  expect(await reconcileProject(index, PROJECT, [doc(1), doc(3)])).toEqual({
    removed: 0,
    retained: 1,
  });
  expect(posts()).toBe(3);
  // The setting is what feeds the cap: 1 lets one retain through, 0 none.
  const one = memoryIndexFromEnvironment({
    CREWMUNK_MEMORY_INDEX_URL: hindsight.origin,
    CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY: "1",
  });
  await one?.retain(bankOf(PROJECT), doc(4));
  await expect(one?.retain(bankOf(PROJECT), doc(5))).rejects.toMatchObject({
    status: "daily_cap",
  });
  const none = memoryIndexFromEnvironment({
    CREWMUNK_MEMORY_INDEX_URL: hindsight.origin,
    CREWMUNK_MEMORY_INDEX_MAX_RETAINS_PER_DAY: "0",
  });
  await expect(none?.retain(bankOf(PROJECT), doc(6))).rejects.toMatchObject({
    status: "daily_cap",
  });
  expect(posts()).toBe(4);
});
