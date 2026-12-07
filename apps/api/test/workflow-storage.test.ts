import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E3SubmissionPreviewResponseSchema } from "@crewmunk/contracts";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { AccessControl } from "../src/access.js";
import type { ApplicationServices } from "../src/services.js";
import { SnapshotStore } from "../src/workflow/storage.js";
import { registerSubmissions } from "../src/workflow/submissions.js";

const fault = vi.hoisted(() => ({
  path: "",
  phase: null as "writeFile" | "sync" | null,
  hits: 0,
}));

vi.mock(import("node:crypto"), async (importOriginal) => {
  const crypto = await importOriginal();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const file = await fs.open(...args);
      if (args[0] === fault.path && fault.phase === "writeFile") {
        vi.spyOn(file, "writeFile").mockImplementationOnce(async () => {
          await file.write(Buffer.from("préfixe écrit"));
          fault.hits++;
          throw Object.assign(new Error("Disque plein"), { code: "ENOSPC" });
        });
      }
      if (args[0] === fault.path && fault.phase === "sync") {
        vi.spyOn(file, "sync").mockImplementationOnce(async () => {
          fault.hits++;
          throw Object.assign(new Error("Disque plein"), { code: "ENOSPC" });
        });
      }
      return file;
    },
  };
});

it.each(["collision", "writeFile", "sync"] as const)(
  "préserve les instantanés existants et permet la reprise après %s",
  async (scenario) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-e3-storage-"));
    const store = new SnapshotStore(root);
    const app = Fastify();
    const projectId = randomUUID();
    const fileId = randomUUID();
    const neighborId = randomUUID();
    const file = join(root, "blobs", fileId);
    const neighbor = join(root, "blobs", neighborId);
    let inserted = 0;
    let recordedId: string | undefined;
    const client = {
      async query(sql: string, params: unknown[]) {
        if (sql.startsWith("SELECT * FROM workflow_submission_previews")) return { rows: [] };
        if (sql.startsWith("SELECT count(*)")) return { rows: [{ n: 0 }] };
        if (sql.includes("FROM workflow_authority_versions"))
          return { rowCount: 1, rows: [{ generation: 1 }] };
        if (sql.includes("FROM session")) return { rowCount: 1 };
        if (sql.startsWith("INSERT INTO workflow_submission_previews")) {
          inserted++;
          recordedId = String(params[7]);
          return {
            rows: [
              {
                id: params[0],
                source_kind: params[6],
                sha256: params[8],
                created_at: new Date(),
                expires_at: new Date(Date.now() + 60_000),
              },
            ],
          };
        }
        throw new Error("Requête SQL inattendue.");
      },
    };
    const services = {
      access: {
        gate: () => async () => {},
        identity: () => ({ user: { id: "actor" }, session: { id: "session" } }),
        projectFor: async () => {},
        requireCurrentSession: AccessControl.prototype.requireCurrentSession,
        transaction: async (
          _request: unknown,
          _project: unknown,
          action: (c: typeof client) => unknown,
        ) => action(client),
      },
    } as unknown as ApplicationServices;
    try {
      await store.init();
      await writeFile(neighbor, "instantané voisin", { mode: 0o600 });
      if (scenario === "collision") await writeFile(file, "instantané existant", { mode: 0o600 });
      else Object.assign(fault, { path: file, phase: scenario, hits: 0 });
      registerSubmissions(app, services, store, store);
      const requestKey = randomUUID();
      const submit = () =>
        app.inject({
          method: "POST",
          url: `/api/e3/projects/${projectId}/submission-previews`,
          payload: {
            requestKey,
            source: {
              kind: "direct",
              title: "Corriger la description",
              objective: "Préciser le contenu.",
              result: "Description lisible.",
              criteria: ["Le premier paragraphe est lisible."],
              impacts: "",
              target: { kind: "unqualified" },
            },
          },
        });

      vi.mocked(randomUUID).mockReturnValueOnce(fileId);
      expect((await submit()).statusCode).toBe(500);
      expect(inserted).toBe(0);
      expect(await readFile(neighbor, "utf8")).toBe("instantané voisin");
      if (scenario === "collision") {
        expect(await readFile(file, "utf8")).toBe("instantané existant");
      } else {
        expect(fault.hits).toBe(1);
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      }

      fault.phase = null;
      const response = await submit();
      expect(response.statusCode).toBe(201);
      const { preview } = E3SubmissionPreviewResponseSchema.parse(response.json());
      expect(inserted).toBe(1);
      expect(recordedId).toBeDefined();
      expect(await readFile(join(root, "blobs", String(recordedId)), "utf8")).toBe(
        preview.canonicalJson,
      );
      expect(await readFile(neighbor, "utf8")).toBe("instantané voisin");
    } finally {
      fault.phase = null;
      vi.mocked(randomUUID).mockReset();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
