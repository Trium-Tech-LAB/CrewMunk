import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
const subject = await import("./run.mjs");

test(
  "PG18 conserve une vraie sentinelle sur volume possédé après stop/start",
  { timeout: 120000 },
  async () => {
    assert.equal(
      typeof subject.createPostgresResource,
      "function",
      "persistent owned PG resource not implemented",
    );
    const stateRoot = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-volume-probe-"));
    chmodSync(stateRoot, 0o700);
    const evidenceDir = path.resolve("implementation/evidence/e2-local/lifecycle/volume-probe");
    let resource;
    let retained = false;
    try {
      resource = await subject.createPostgresResource({ stateRoot, evidenceDir });
      assert.equal(Math.floor(Number(await resource.sql("SHOW server_version_num")) / 10000), 18);
      await resource.sql(
        "CREATE TABLE public.crewmunk_volume_probe (value text PRIMARY KEY); INSERT INTO public.crewmunk_volume_probe VALUES ('PUBLIC_E2_VOLUME_SENTINEL')",
      );
      const before = await resource.sql("SELECT value FROM public.crewmunk_volume_probe");
      assert.equal(before, "PUBLIC_E2_VOLUME_SENTINEL");
      const identities = { ...resource.names };
      await resource.stop();
      await resource.start();
      assert.deepEqual(resource.names, identities);
      assert.equal(
        await resource.sql("SELECT value FROM public.crewmunk_volume_probe"),
        "PUBLIC_E2_VOLUME_SENTINEL",
      );
      const dataDirectory = await resource.sql("SHOW data_directory");
      assert.equal(dataDirectory.startsWith("/var/lib/postgresql/"), true);
      const permission = await resource.exec(["stat", "-c", "%a:%u:%g", dataDirectory]);
      assert.equal(permission.stdout.trim().split(":")[0], "700");
      const proof = await resource.verifyPreservation();
      assert.equal(proof.preserved, true);
      await resource.sql("DROP TABLE public.crewmunk_volume_probe");
      await resource.handoffRunning();
      await resource.closeCommands();
      assert.equal(
        await resource.sql("SELECT 1"),
        "1",
        "SQL remains available after all prior command clients closed",
      );
      const activeProof = await resource.verifyPreservation();
      assert.equal(activeProof.finalRunning.includes(resource.names.containerName), true);
      const handoffPath = path.join(resource.stateRoot, "backend-handoff.json");
      writeFileSync(handoffPath, JSON.stringify(resource.handoff), { flag: "wx", mode: 0o600 });
      assert.equal(statSync(handoffPath).mode & 0o777, 0o600);
      retained = true;
      writeFileSync(
        path.join(evidenceDir, "PROBE_RESULT.json"),
        JSON.stringify(
          {
            success: true,
            actualPG18: true,
            sentinelSurvivedStopStart: true,
            sameContainerAndVolume: true,
            pgDataMode: "700",
            nativeVolumeQualified: true,
            preserved: proof.preserved,
            resources: resource.names,
            stateRoot: resource.stateRoot,
            handoffPath,
            intentionallyRetainedForBackend: true,
            futureCleanupOwner: "decision_plan coordinated with Atlas/G0",
          },
          null,
          2,
        ),
      );
      console.log(`Backend handoff path only: ${handoffPath}`);
    } finally {
      if (resource && !retained) await resource.destroy();
      await resource?.closeCommands();
    }
  },
);
