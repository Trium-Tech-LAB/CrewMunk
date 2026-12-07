import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readdir, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import * as services from "../src/services.js";
import * as workflowRoutes from "../src/workflow/index.js";
import { SnapshotStore } from "../src/workflow/storage.js";
import { FileArtifactStore } from "../src/workshop/artifacts.js";
import * as workshopRoutes from "../src/workshop/index.js";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open), statfs: vi.fn(fs.statfs) };
});

const reserve = "16384";
const block = 4096n;

function volumes(availableBlocks: bigint, freeInodes = 10n) {
  return {
    type: 0n,
    bsize: 16384n,
    frsize: block,
    blocks: 100n,
    bfree: 90n,
    bavail: availableBlocks,
    files: 100n,
    ffree: freeInodes,
  };
}

let roots: string[];
let workshop: FileArtifactStore;
let workflow: SnapshotStore;

beforeEach(async () => {
  vi.stubEnv("CREWMUNK_ARTIFACT_MIN_FREE_BYTES", reserve);
  roots = await Promise.all([
    mkdtemp(join(await realpath(tmpdir()), "crewmunk-e2-storage-")),
    mkdtemp(join(await realpath(tmpdir()), "crewmunk-e3-storage-")),
  ]);
  workshop = new FileArtifactStore(roots[0]);
  workflow = new SnapshotStore(roots[1]);
  await Promise.all([workshop.init(), workflow.init()]);
});

afterEach(async () => {
  vi.mocked(statfs).mockReset();
  vi.mocked(open).mockReset();
  vi.unstubAllEnvs();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("pression des volumes d’artefacts", () => {
  it("utilise le bloc d’allocation et l’espace accessible sur chaque répertoire blobs", async () => {
    const e2 = join(roots[0], "blobs");
    const e3 = join(roots[1], "blobs");
    vi.mocked(statfs).mockImplementation(async (path) => {
      if (path === e2) return volumes(3n);
      if (path === e3) return volumes(5n);
      throw new Error("Répertoire inattendu");
    });
    expect(await workshop.storageStatus()).toBe("pressure");
    expect(await workflow.storageStatus()).toBe("ready");
    const data = Buffer.from("artefact de recette");
    await expect(workshop.put(randomUUID(), data)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    const id = randomUUID();
    await expect(workflow.put(id, data)).resolves.toBeUndefined();
    await expect(workflow.put(randomUUID(), Buffer.alloc(Number(block) + 1))).rejects.toMatchObject(
      {
        code: "STORAGE_UNAVAILABLE",
      },
    );
    expect(await readdir(e2)).toEqual([]);
    expect(await readdir(e3)).toEqual([id]);
    expect(statfs).toHaveBeenCalledWith(e2, { bigint: true });
    expect(statfs).toHaveBeenCalledWith(e3, { bigint: true });
  });

  it("continue de lire et de libérer un artefact pendant une panne de sonde", async () => {
    vi.mocked(statfs).mockResolvedValue(volumes(50n));
    const id = randomUUID();
    const data = Buffer.from("artefact de recette");
    await workshop.put(id, data);
    vi.mocked(statfs).mockRejectedValue(new Error("détail privé : /workspace/crewmunk"));
    expect(await workshop.storageStatus()).toBe("unknown");
    await expect(workshop.assertWritable()).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    expect(
      await workshop.readVerified(id, createHash("sha256").update(data).digest("hex"), data.length),
    ).toEqual(data);
    await workshop.removeOwned(id);
    expect(await workshop.ownedIds()).toEqual([]);
    vi.mocked(statfs).mockResolvedValue(volumes(50n));
    await expect(workshop.put(id, data)).resolves.toBeUndefined();
    expect(await workshop.storageStatus()).toBe("ready");
  });

  it("ferme les admissions lorsque le volume a épuisé ses inodes", async () => {
    vi.mocked(statfs).mockResolvedValue(volumes(50n, 0n));
    expect(await workflow.storageStatus()).toBe("pressure");
    await expect(workflow.assertWritable()).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
  });

  it("signale le refus de quota du noyau même si la sonde du volume est prête", async () => {
    vi.mocked(statfs).mockResolvedValue(volumes(50n));
    vi.mocked(open).mockRejectedValueOnce(
      Object.assign(new Error("Quota privé"), { code: "EDQUOT" }),
    );
    const id = randomUUID();
    const data = Buffer.from("artefact de recette");
    await expect(workshop.put(id, data)).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
    });
    expect(await workshop.storageStatus()).toBe("ready");
    expect(await workshop.ownedIds()).toEqual([]);
    await expect(workshop.put(id, data)).resolves.toBeUndefined();
  });

  it("refuse une réserve illisible et ne dégrade pas silencieusement la politique", () => {
    vi.stubEnv("CREWMUNK_ARTIFACT_MIN_FREE_BYTES", "-1");
    expect(() => new FileArtifactStore(roots[0])).toThrow("Réserve de stockage invalide.");
  });

  it("remonte la pression et la panne sans exposer le volume ni couper les sondes existantes", async () => {
    const config = {
      databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
      authSecret: "recette-pression-synthetique".repeat(2),
      apiOrigin: "http://127.0.0.1:3201",
      webOrigin: "http://127.0.0.1:4173",
    };
    const appServices = services.createApplicationServices(config);
    const factory = vi
      .spyOn(services, "createApplicationServices")
      .mockReturnValueOnce(appServices);
    const query = vi.spyOn(appServices.pool, "query").mockResolvedValue(undefined);
    const workshopRegistration = vi.spyOn(workshopRoutes, "registerWorkshop").mockReturnValue({
      storageStatus: () => workshop.storageStatus(),
      close: async () => {},
    });
    const assertHealthy = vi.fn();
    const workflowRegistration = vi.spyOn(workflowRoutes, "registerWorkflow").mockReturnValue({
      storageStatus: () => workflow.storageStatus(),
      close: async () => {},
      assertHealthy,
    });
    const app = buildApp(
      config,
      { artifactRoot: roots[0], simulationOnly: true },
      { artifactRoot: roots[1], stateRoot: roots[1], simulationOnly: true },
    );
    try {
      let next = volumes(3n);
      vi.mocked(statfs).mockImplementation(async (path) => {
        if (path === join(roots[0], "blobs")) return next;
        throw new Error(roots[1]);
      });
      const pressured = await app.inject("/storagez");
      expect(pressured.statusCode).toBe(503);
      expect(pressured.headers["cache-control"]).toBe("no-store");
      expect(pressured.json()).toEqual({ status: "pressure" });
      expect((await app.inject("/healthz")).statusCode).toBe(200);
      expect((await app.inject("/readyz")).statusCode).toBe(200);
      expect(query).toHaveBeenCalledTimes(1);
      assertHealthy.mockImplementationOnce(() => {
        throw new Error("Synthetic workflow worker unavailable");
      });
      const unready = await app.inject("/readyz");
      expect(unready.statusCode).toBe(503);
      expect(unready.json()).toEqual({ status: "not_ready" });

      next = volumes(50n);
      const unknown = await app.inject("/storagez");
      expect(unknown.statusCode).toBe(503);
      expect(unknown.json()).toEqual({ status: "unknown" });
      vi.mocked(statfs).mockResolvedValue(next);
      const recovered = await app.inject("/storagez");
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json()).toEqual({ status: "ready" });
    } finally {
      await app.close();
      factory.mockRestore();
      query.mockRestore();
      workshopRegistration.mockRestore();
      workflowRegistration.mockRestore();
    }
  });
});
