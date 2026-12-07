import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFixtureE3, validateExistingFixtureE3 } from "../../../apps/api/dist/fixture-e3.js";
import { createDatabase, migrateDatabase } from "../../../packages/db/dist/index.js";
import { initializeWorkflowQueue } from "../../../packages/domain/dist/index.js";
import { ROOT, createPostgresResource, environmentFor } from "../../e2/run.mjs";
import { writePrivateJson } from "../../e3/recipe-state.mjs";

const apple = "/usr/local/bin/container";
const run = promisify(execFile);
const base = environmentFor("base", {});
const native = (args) => run(apple, args, { env: base, timeout: 15000, maxBuffer: 128 * 1024 });

async function inventories() {
  const commands = {
    containers: ["list", "--all", "--quiet"],
    running: ["list", "--quiet"],
    volumes: ["volume", "list", "--quiet"],
    images: ["image", "list", "--quiet"],
  };
  return Object.fromEntries(
    await Promise.all(
      Object.entries(commands).map(async ([kind, args]) => {
        const { stdout } = await native(args);
        return [kind, stdout.split(/\s+/).filter(Boolean).sort()];
      }),
    ),
  );
}

async function initialize(stateRoot, handoff) {
  const context = {
    databaseUrl: handoff.databaseUrl,
    authSecret: handoff.authSecret,
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    artifactRoot: join(stateRoot, "artifacts"),
    fixturePath: join(stateRoot, "fixture.json"),
    stateRoot,
  };
  const { db, pool } = createDatabase(context.databaseUrl);
  let postgresVersion;
  try {
    const { rows } = await pool.query("SELECT current_setting('server_version_num') AS version");
    postgresVersion = Number(rows[0].version);
    assert.ok(postgresVersion >= 180000 && postgresVersion < 190000);
    await migrateDatabase(db, join(ROOT, "packages/db/migrations"));
    await initializeWorkflowQueue(pool);
  } finally {
    await pool.end();
  }
  mkdirSync(context.artifactRoot, { mode: 0o700 });
  await createFixtureE3({ ...context, simulationOnly: true });
  const file = join(stateRoot, "context.json");
  writePrivateJson(file, context);
  await validateExistingFixtureE3({ ...context, simulationOnly: true });
  return { file, postgresVersion };
}

async function main() {
  const meteredPair =
    process.argv.length === 4 &&
    process.argv[2] === "--metered" &&
    process.argv[3] === "--two-runs";
  const twoRuns = meteredPair || (process.argv.length === 3 && process.argv[2] === "--two-runs");
  const gitHandoff = process.argv.length === 3 && process.argv[2] === "--git-handoff";
  const metered = meteredPair || (process.argv.length === 3 && process.argv[2] === "--metered");
  assert.ok(twoRuns || gitHandoff || metered || process.argv.length === 2);
  assert.equal(process.platform, "darwin");
  await native(["system", "status"]); // The caller holds the already-active, coordinated engine.
  const before = await inventories();
  const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e4-file-native-lab-")));
  const stateRoot = join(lab, "state");
  mkdirSync(stateRoot, { mode: 0o700 });
  if (meteredPair) mkdirSync(join(lab, "metered-relay"), { mode: 0o700 });
  let postgres;
  let phase = "postgres";
  let proof;
  let postgresVersion;
  try {
    postgres = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "pg") });
    phase = "fixture";
    const context = await initialize(stateRoot, postgres.handoff);
    postgresVersion = context.postgresVersion;
    const attempts = [];
    const phases = twoRuns ? ["first", "second"] : [gitHandoff || metered ? "first" : undefined];
    for (const isolationPhase of phases) {
      phase = isolationPhase ? `native-workflow-${isolationPhase}` : "native-workflow";
      const { stdout } = await run(
        "python3",
        [
          "-B",
          "quality/e4/sandbox/qualify_dispatch_recipe.py",
          "--workflow-queue",
          ...(gitHandoff ? ["--git-handoff"] : []),
          ...(metered ? ["--metered"] : []),
          ...(meteredPair ? ["--two-runs"] : []),
        ],
        {
          cwd: ROOT,
          env: {
            ...base,
            CREWMUNK_E3_CONTEXT_PATH: context.file,
            ...(isolationPhase && { CREWMUNK_E4_QUEUE_ISOLATION_PHASE: isolationPhase }),
          },
          timeout: 110000,
          maxBuffer: 64 * 1024,
        },
      );
      const observed = JSON.parse(stdout);
      assert.equal(observed.workflowQueue?.sameRunAcrossAdmissionJobAndBothIntents, true);
      assert.equal(observed.realModelCalls, 0);
      assert.equal(observed.ownedResourcesRemoved, true);
      if (isolationPhase) {
        assert.equal(observed.workflowQueue.isolation?.phase, isolationPhase);
        assert.match(observed.guestFingerprint, /^[a-f0-9]{64}$/);
        assert.equal(observed.network, "none");
        assert.equal(observed.publishedPorts, 0);
        assert.equal(observed.freshWorkspace, true);
        assert.deepEqual(observed.nativeControlMethods, [
          "POST",
          "GET",
          "GET",
          "POST",
          "GET",
          "GET",
        ]);
        assert.equal(observed.loopbackFixturePosts, 2);
      }
      if (metered) {
        const edit = observed.meteredEdit;
        assert.equal(edit.calls, 2);
        assert.equal(edit.scope, "native-session");
        assert.equal(edit.guestRequestsUncredentialed, true);
        assert.equal(edit.upstreamEditResultCorrelated, true);
        assert.equal(edit.reservedRecipeMicros, meteredPair ? 2500000 : 200000);
        assert.match(edit.bindingSha256, /^[a-f0-9]{64}$/);
        assert.match(edit.durableBudgetSha256, /^[a-f0-9]{64}$/);
        assert.deepEqual(
          edit.syntheticUsage.map((usage) => usage.costUsd),
          [0, 0],
        );
      }
      attempts.push(observed);
    }
    const [first, second] = attempts;
    if (twoRuns) {
      assert.notEqual(first.guestFingerprint, second.guestFingerprint);
      assert.equal(second.previousSessionAndTranscriptNotFound, true);
      proof = {
        nativeRuns: attempts,
        postgresContainers: 1,
        distinctGuestVolumes: true,
        realModelCalls: 0,
      };
      if (meteredPair) {
        const opening = first.meteredEdit;
        const reopened = second.meteredEdit;
        assert.equal(opening.cumulativeCalls, 2);
        assert.equal(opening.cumulativeReservedRecipeMicros, 2500000);
        assert.equal(reopened.cumulativeCalls, 4);
        assert.equal(reopened.cumulativeReservedRecipeMicros, 5000000);
        assert.equal(opening.probeCounted, false);
        assert.equal(reopened.probeCounted, false);
        assert.equal(reopened.previousBudgetSha256, opening.durableBudgetSha256);
        assert.equal(reopened.previousUsagePreserved, true);
        assert.equal(reopened.previousCapabilityRejected, true);
        assert.equal(reopened.budgetLimitRefusedBeforeUpstream, true);
        assert.notEqual(opening.queueReceiptSha256, reopened.queueReceiptSha256);
        assert.notEqual(opening.bindingSha256, reopened.bindingSha256);
        proof.sharedMeteredBudget = {
          closedAndReopened: true,
          calls: reopened.cumulativeCalls,
          reservedRecipeMicros: reopened.cumulativeReservedRecipeMicros,
          probeCounted: reopened.probeCounted,
          previousUsagePreserved: reopened.previousUsagePreserved,
          previousCapabilityRejected: reopened.previousCapabilityRejected,
          budgetLimitRefusedBeforeUpstream: reopened.budgetLimitRefusedBeforeUpstream,
        };
      }
    } else {
      if (gitHandoff) {
        const { candidate, queueReceiptSha256, bindingSha256 } = first.workflowGitHandoff;
        assert.equal(candidate.status, "PASS");
        assert.equal(candidate.noRefsOrRemotes, true);
        assert.equal(candidate.bareRepositoryRemoved, true);
        assert.match(queueReceiptSha256, /^[a-f0-9]{64}$/);
        assert.match(bindingSha256, /^[a-f0-9]{64}$/);
      }
      proof = first;
    }
  } catch {
    console.error(`Banc natif refusé (${phase})`);
  } finally {
    await postgres?.destroy();
    await native(["system", "status"]);
    const after = await inventories();
    const unchanged = Object.fromEntries(
      Object.keys(before).map((key) => [
        key,
        JSON.stringify(before[key]) === JSON.stringify(after[key]),
      ]),
    );
    assert.ok(Object.values(unchanged).every(Boolean), "Inventaires du moteur modifiés.");
    rmSync(lab, { recursive: true, force: false });
    if (proof) {
      console.log(
        JSON.stringify(
          {
            ...proof,
            postgresVersion,
            unchangedInventories: unchanged,
            enginePreservedActive: true,
          },
          null,
          2,
        ),
      );
    }
  }
  if (!proof) process.exitCode = 1;
}

try {
  await main();
} catch {
  console.error("Banc natif indisponible ou nettoyage à vérifier.");
  process.exitCode = 1;
}
