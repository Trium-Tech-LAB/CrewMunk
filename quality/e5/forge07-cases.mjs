import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { docCommit } from "./forge07-fixture.mjs";
import { rowWaiters, waitsBehind } from "./row-wait.mjs";

function revokePrivateRead({ directory }) {
  const access = directory.read();
  const [[organization, entries]] = Object.entries(access);
  directory.write({ [organization]: entries.map((entry) => ({ ...entry, readers: [] })) });
  return () => {
    assert.deepEqual(directory.read()[organization][0].readers, []);
    directory.write(access);
  };
}

export async function refusals(
  ctx,
  { run, bind, mandate, row, manualMerge, forbidCommand, seeSupervision },
) {
  const { repo, guard, policies, mandates, policy, observed } = ctx;
  let good = await mandate(ctx, 7);
  const disguised = await mandate(ctx, 8);
  const refusAvantEnvoi = [];
  const refusALaTransaction = [];

  async function blocked(name, number = 7) {
    const before = guard.calls.puts.length;
    await run();
    assert.equal(guard.calls.puts.length, before, name);
    assert.equal(repo.state(number).mergeSha, null, name);
    assert.equal(repo.tip("main"), repo.base, name);
    refusAvantEnvoi.push(name);
  }
  policies.write([]);
  const { autoMerge, ...supervised } = good;
  mandates.write([supervised]);
  const manual = await row(ctx, 7);
  assert.equal(manual.action, "authorize");
  await manualMerge(ctx, manual.digest);
  await blocked("mode supervisé par défaut");

  const disabled = { ...policy, enabled: false };
  policies.write([disabled]);
  mandates.write([{ ...good, autoMerge: { ...autoMerge, policyDigest: hashCanonical(disabled) } }]);
  await blocked("politique désactivée");
  policies.write([policy]);
  mandates.write([supervised]);
  await blocked("mandat R0 absent");
  mandates.write([good]);
  policies.write([{ ...policy, allowedPaths: [...policy.allowedPaths, "docs/guide.md"] }]);
  await blocked("périmètre élargi sous la même révision");
  policies.write([policy]);
  for (const invalid of [null, { ...autoMerge, actorId: "autre-membre" }]) {
    mandates.write([{ ...good, autoMerge: invalid }]);
    const denied = await row(ctx, 7);
    assert.equal(denied.action, null);
    assert.equal(denied.digest, null);
    for (const command of ["authorize", "merge"])
      await forbidCommand(ctx, 7, command, manual.digest);
  }
  for (const [reason, changes] of [
    ["vote du plan périmé", { approvalBasisHash: "0".repeat(64) }],
    ["autre tête mandatée", { headRef: "autre-proposition" }],
    ["autre identité de revue", { pullId: String(Number(autoMerge.pullId) + 1) }],
  ]) {
    mandates.write([{ ...good, autoMerge: { ...autoMerge, ...changes } }]);
    await blocked(reason);
  }

  mandates.write([disguised]);
  const misleading = await row(ctx, 8);
  assert.equal(misleading.status, "pending");
  assert.equal(misleading.action, null);
  assert.equal(misleading.digest, null);
  assert.equal(misleading.autoMerge, "human_review");
  assert.ok(observed.declarations > 0);
  await blocked("déclaration documentation et CODEOWNERS dans le diff", 8);
  for (const command of ["authorize", "merge"]) await forbidCommand(ctx, 8, command, manual.digest);

  mandates.write([good]);
  repo.changePull(7, { labels: ["fusion-supervisee"] });
  const pending = await row(ctx, 7);
  assert.equal(pending.autoMerge, "supervised");
  assert.equal(pending.action, null);
  assert.equal(pending.digest, null);
  for (const command of ["authorize", "merge"]) await forbidCommand(ctx, 7, command, manual.digest);
  await blocked("documentation remise à la décision humaine");
  mandates.write([]);
  await seeSupervision(ctx);
  repo.changePull(7, { labels: ["documentation"] });
  await blocked("retrait du libellé après révocation du mandat");
  mandates.write([good]);
  repo.changePull(7, { labels: null });
  assert.equal((await row(ctx, 7)).autoMerge, "human_review");
  await blocked("libellés de supervision indéterminés");
  repo.changePull(7, { labels: ["documentation"] });
  observed.markAfterQualifications = 2;
  await blocked("supervision demandée après la dernière qualification");
  assert.equal(observed.markAfterQualifications, 0);
  repo.changePull(7, { labels: ["documentation"] });

  mandates.write([disguised]);
  repo.changePull(8, { labels: ["documentation", "fusion-supervisee"] });
  const labeledControl = await row(ctx, 8);
  assert.equal(labeledControl.autoMerge, "human_review");
  assert.equal(labeledControl.action, null);
  await blocked("CODEOWNERS avec un libellé de supervision", 8);
  repo.changePull(8, { labels: ["documentation"] });

  mandates.write([]);
  await bind(ctx, "read_only", "read_write");
  mandates.write([await mandate(ctx, 7)]);
  await blocked("association en lecture seule");
  mandates.write([]);
  await bind(ctx, "read_write", "read_only");
  mandates.write([good]);
  await blocked("ancien mandat après réassociation");
  good = await mandate(ctx, 7);

  repo.changePull(7, { reviewsApproved: false });
  mandates.write([good]);
  await blocked("revue humaine requise manquante");
  repo.changePull(7, { reviewsApproved: true, protected: undefined });
  assert.equal((await row(ctx, 7)).protection, "unknown");
  await blocked("protection inconnue");
  observed.legacyOnly = true;
  repo.changePull(7, { protected: true });
  await blocked("gardien v1 seul");
  assert.ok(observed.declinedV2 > 0);
  mandates.write([]);
  observed.legacyOnly = false;

  const headRef = repo.state(7).headRef;
  const head = repo.tip(headRef);
  const races = [
    [
      "politique désactivée",
      () => policies.write([{ ...policy, enabled: false }]),
      () => assert.equal(policies.read()[0].enabled, false),
    ],
    ["mandat retiré", () => mandates.write([]), () => assert.deepEqual(mandates.read(), [])],
    [
      "supervision demandée à la transaction",
      () => repo.changePull(7, { labels: ["fusion-supervisee"] }),
      () => {
        assert.deepEqual(repo.state(7).labels, ["fusion-supervisee"]);
        repo.changePull(7, { labels: ["documentation"] });
      },
    ],
    [
      "revue humaine retirée",
      () => repo.changePull(7, { reviewsApproved: false }),
      () => {
        assert.equal(repo.state(7).reviewsApproved, false);
        repo.changePull(7, { reviewsApproved: true });
      },
    ],
    [
      "protection devenue inconnue",
      () => repo.changePull(7, { protected: undefined }),
      () => {
        assert.equal(repo.state(7).protected, undefined);
        repo.changePull(7, { protected: true });
      },
    ],
    [
      "tête avancée",
      () => repo.moveBranch(headRef, repo.advanced, head),
      () => {
        assert.equal(repo.tip(headRef), repo.advanced);
        repo.moveBranch(headRef, head, repo.advanced);
      },
    ],
    [
      "base avancée",
      () => repo.moveBranch("main", repo.advanced, repo.base),
      () => {
        assert.equal(repo.tip("main"), repo.advanced);
        repo.moveBranch("main", repo.base, repo.advanced);
      },
    ],
    [
      "autre branche cible au même SHA",
      () => repo.changePull(7, { baseRef: "stable" }),
      () => {
        assert.equal(repo.state(7).baseRef, "stable");
        assert.equal(repo.tip("stable"), repo.base);
        repo.changePull(7, { baseRef: "main" });
      },
    ],
  ];
  if (ctx.provider === "gitlab") {
    let restoreRead;
    const audience = ctx.native.audience(repo);
    races.push(
      [
        "droit de lecture privé retiré",
        () => {
          restoreRead = revokePrivateRead(ctx);
        },
        () => restoreRead(),
      ],
      [
        "audience privée élargie",
        () => ctx.native.members.push(99),
        () => {
          assert.notEqual(ctx.native.audience(repo), audience);
          assert.equal(ctx.native.members.pop(), 99);
        },
      ],
      [
        "accès natif aux fichiers retiré",
        () => {
          ctx.native.faults.deniedContents = repo.key;
        },
        () => {
          assert.equal(ctx.native.faults.deniedContents, repo.key);
          ctx.native.faults.deniedContents = null;
        },
      ],
    );
  }
  for (const [reason, change, verifyAndRestore] of races) {
    const puts = guard.calls.puts.length;
    const rejected = guard.calls.casRejected;
    const granted = {
      ...good,
      autoMerge: {
        ...good.autoMerge,
        policyRevision: policy.revision,
        policyDigest: hashCanonical(policy),
      },
    };
    guard.faults.beforeCommit = change;
    policies.write([policy]);
    mandates.write([granted]);
    await run();
    assert.equal(guard.calls.puts.length, puts + 1, reason);
    assert.equal(guard.calls.casRejected, rejected + 1, reason);
    const receipt = repo.receipt(guard.calls.puts.at(-1));
    assert.equal(receipt.outcome, "rejected");
    assert.equal(receipt.written, false);
    assert.equal(receipt.target.autoMerge.policyRevision, policy.revision);
    assert.equal(receipt.r0.actorAccessAndAudienceAtEffect, true);
    verifyAndRestore();
    assert.equal(repo.state(7).mergeSha, null);
    assert.equal(repo.tip("main"), repo.base);
    assert.deepEqual(guard.calls.effects, []);
    policies.write([policy]);
    mandates.write([granted]);
    await run();
    assert.equal(guard.calls.puts.length, puts + 1, "Un refus confirmé ne se renvoie pas.");
    mandates.write([]);
    // Each new case needs a mandate distinct from the one just rejected.
    policy.revision = String(Number(policy.revision) + 1);
    refusALaTransaction.push(reason);
  }
  policies.write([]);
  return { refusAvantEnvoi, refusALaTransaction };
}

// `waiting` names the wait the merge runs under; only the missing merge is reported with it.
export async function mergeAndRecover(
  ctx,
  { run, mandate, row, journal, managerView },
  scheduled,
  waiting = "the R0 merge did not run",
) {
  const { repo, guard, mandates, policies, policy } = ctx;
  const good = await mandate(ctx, 7);
  const head = repo.tip(good.autoMerge.headRef);
  await run();
  const before = guard.calls.puts.length;
  guard.faults.loseAfter = true;
  policies.write([policy]);
  mandates.write([good]);
  if (scheduled) {
    await expect
      .poll(() => guard.calls.effects.length, {
        timeout: 60_000,
        intervals: [100, 250, 500],
        message: "Fusion par le cycle périodique du serveur",
      })
      .toBe(1)
      .catch(() => {});
  } else {
    await Promise.all([run(), run()]);
  }
  assert.equal(guard.calls.effects.length, 1, waiting);
  const [{ operation, merged }] = guard.calls.effects;
  assert.equal(guard.calls.puts.length, before + 1);
  assert.deepEqual(await journal(ctx), {
    status: "sending",
    operation_id: operation,
    merge_sha: null,
  });
  const uncertain = await row(ctx, 7);
  assert.equal(uncertain.autoMerge, "checking");
  assert.equal(repo.tip("main"), merged);
  assert.deepEqual(repo.parents(merged), [repo.base, head]);
  assert.equal(
    repo.git(["show", `${merged}:README.md`]),
    "# Documentation\nLe guide présente le projet.",
  );
  mandates.write([]);
  policies.write([]);
  const reads = guard.calls.gets.length;
  const restoreRead = repo.visibility === "private" && revokePrivateRead(ctx);
  if (restoreRead) {
    const hidden = await managerView();
    assert.equal(hidden.visibleRepositories, 1);
    assert.ok(!JSON.stringify(hidden).includes(repo.name));
  }
  await run();
  await run();
  assert.ok(guard.calls.gets.slice(reads).includes(operation));
  assert.deepEqual(await journal(ctx), {
    status: "merged",
    operation_id: operation,
    merge_sha: merged,
  });
  assert.equal(guard.calls.puts.length, before + 1);
  assert.equal(guard.calls.puts.filter((id) => id === operation).length, 1);
  assert.equal(guard.calls.effects.length, 1);
  if (restoreRead) {
    assert.ok(!(await managerView()).pulls.some((p) => p.repositoryId === repo.key));
    restoreRead();
  }
  const final = await row(ctx, 7);
  assert.equal(final.status, "merged");
  assert.equal(final.autoMerge, "merged");
  return {
    fusion: final.autoMerge,
    declenchement: scheduled ? "cycle périodique du serveur" : "deux appels concurrents du cycle",
    parentsGitVerifies: repo.parents(merged).length,
    envoisPourCetteOperation: guard.calls.puts.filter((id) => id === operation).length,
    etatApresPerteDeReponse: uncertain.autoMerge,
    rapprochementApresRetraitDesManifestes: true,
    ...(restoreRead && { rapprochementApresPerteDeLecturePrivee: true }),
  };
}

const qualified = (observed, from, number) =>
  observed.qualifications.slice(from).filter((pull) => pull.number === number);

// COLLAB16 (CI-04, CI-09), before PR 7 merges: request 8's candidate gets a supervised decision
// bound to the current base, and request 9's candidate passes its build alone.
export async function reviewAlone(ctx, { mandate, row, act }) {
  const { repo, mandates, observed } = ctx;
  const { autoMerge: _8, ...supervised8 } = await mandate(ctx, 8);
  const { autoMerge: _9, ...supervised9 } = await mandate(ctx, 9);
  mandates.write([supervised8, supervised9]);
  const asked = observed.qualifications.length;
  assert.equal(
    (await row(ctx, 9)).action,
    "authorize",
    "MERGE-COMBINED-01 request 9's candidate does not pass alone",
  );
  assert.deepEqual(
    qualified(observed, asked, 9).map((pull) => [pull.baseSha, pull.headSha]),
    [[repo.base, repo.tip("proposition-9")]],
  );
  const review = await row(ctx, 8);
  assert.equal(review.baseSha, repo.base);
  assert.equal(review.action, "authorize");
  assert.equal((await act(ctx, 8, "authorize", review.digest)).status, 204);
  assert.equal((await row(ctx, 8)).action, "merge");
  mandates.write([]);
  return { digest: review.digest, supervised8 };
}

// After PR 7 merged: request 9's candidate is clean in Git but its combined build fails, request
// 8's earlier decision is not inherited, a revoked mandate refuses its merge, and two API
// instances racing the corrected candidate send it once (R0-DUP-01, COLLAB10).
export async function combinedCandidates(
  ctx,
  { run, runPeer, mandate, row, act, forbidCommand, journal, pool },
  reviewed,
) {
  const { repo, guard, policies, mandates, policy, observed } = ctx;
  const merged7 = repo.tip("main");
  const head9 = repo.tip("proposition-9");
  const puts = guard.calls.puts.length;
  assert.equal(repo.state(7).mergeSha, merged7);
  assert.ok(repo.combinedBuild(repo.base, repo.tip(repo.state(7).headRef)));
  assert.ok(repo.combinedBuild(repo.base, head9));
  // Git merges the two candidates without conflict (git() requires a clean merge-tree).
  const cleanTree = repo.git(["merge-tree", "--write-tree", merged7, head9]);
  assert.equal(repo.combinedBuild(merged7, head9), false);

  // MERGE-COMBINED-02: the decision taken on the old base does not carry over.
  mandates.write([reviewed.supervised8]);
  const stale = await act(ctx, 8, "merge", reviewed.digest);
  assert.deepEqual(
    [stale.status, stale.code],
    [409, "REVISION_CONFLICT"],
    "MERGE-COMBINED-02 the decision on the old base merged the combined candidate",
  );
  assert.equal(guard.calls.puts.length, puts, "MERGE-COMBINED-02 a stale decision was sent");
  const asked8 = observed.qualifications.length;
  const fresh = await row(ctx, 8);
  assert.equal(fresh.baseSha, merged7);
  assert.equal(fresh.action, "authorize", "MERGE-COMBINED-02 no fresh decision is offered");
  assert.notEqual(fresh.digest, reviewed.digest, "MERGE-COMBINED-02 the old decision is reused");
  assert.ok(
    qualified(observed, asked8, 8).every((pull) => pull.baseSha === merged7) &&
      qualified(observed, asked8, 8).length > 0,
    "MERGE-COMBINED-02 the combined candidate was not qualified on the moved base",
  );

  // MERGE-COMBINED-03: a mandate revoked between the decision and the merge refuses it.
  assert.equal((await act(ctx, 8, "authorize", fresh.digest)).status, 204);
  mandates.write([]);
  await forbidCommand(ctx, 8, "merge", fresh.digest);
  assert.equal(guard.calls.puts.length, puts, "MERGE-COMBINED-03 a revoked mandate was sent");

  // MERGE-COMBINED-01: under its R0 mandate, request 9's candidate needs a rebase, then a build.
  const granted = await mandate(ctx, 9);
  policies.write([policy]);
  mandates.write([granted]);
  let asked = observed.qualifications.length;
  await run();
  assert.equal(
    guard.calls.puts.length,
    puts,
    "MERGE-COMBINED-01 a candidate on the old base was sent",
  );
  assert.deepEqual(
    qualified(observed, asked, 9),
    [],
    "MERGE-COMBINED-01 a candidate not rebased on the moved base was qualified",
  );
  assert.equal((await row(ctx, 9)).autoMerge, "human_review");
  const rebased = docCommit(repo, merged7, "Documentation");
  assert.equal(repo.git(["show", "-s", "--format=%T", rebased]), cleanTree);
  repo.moveBranch("proposition-9", rebased, head9);
  asked = observed.qualifications.length;
  await run();
  assert.equal(
    guard.calls.puts.length,
    puts,
    "MERGE-COMBINED-01 the combined candidate was sent although its build fails",
  );
  const builds = qualified(observed, asked, 9);
  assert.ok(
    builds.length > 0 && builds.every((p) => p.baseSha === merged7 && p.headSha === rebased),
    "MERGE-COMBINED-01 the combined candidate was not built on the moved base",
  );
  assert.equal((await row(ctx, 9)).autoMerge, "monitoring");

  // R0-DUP-01: the corrected candidate. Drain first: a timer pass that read the last grant
  // must end before the branch turns green and the hold is armed, or it would park on the hold.
  mandates.write([]);
  // The peer is never started, so it has no timer; the first instance is awaited last, so its
  // timer cannot start a pass between this drain and the grant below (same task).
  await runPeer();
  await run();
  const fixed = docCommit(repo, merged7, "Guide d'installation");
  repo.moveBranch("proposition-9", fixed, rebased);
  assert.ok(repo.combinedBuild(merged7, fixed));
  const effects = guard.calls.effects.length;
  const gets = guard.calls.gets.length;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  observed.holdPut = async () => {
    entered.resolve();
    await held.promise;
  };
  let waited;
  try {
    mandates.write([granted]);
    const first = run();
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error("R0-DUP-01 the first instance did not send the corrected candidate");
      }),
    ]);
    // The live evaluation parks across its send holding the repository's merge lock.
    const {
      rows: [live, ...others],
    } = await pool.query(
      `SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid,
         (SELECT hashtextextended($1,0) AS h) k
       WHERE l.locktype='advisory' AND l.granted AND l.objsubid=1
         AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
         AND l.classid=((k.h>>32)&4294967295)::oid AND l.objid=(k.h&4294967295)::oid
         AND a.state='idle in transaction'`,
      [JSON.stringify(["github-integration", repo.key, "main"])],
    );
    assert.ok(live && others.length === 0, "R0-DUP-01 expected one live R0 evaluation");
    assert.equal(
      await rowWaiters(pool, live.pid),
      0,
      "R0-DUP-01 a backend already waited on the request row",
    );
    const second = runPeer();
    waited = await waitsBehind(pool, live.pid, second);
    assert.ok(waited, "R0-DUP-01 the second API instance did not wait on the request row");
    held.resolve();
    await Promise.all([first, second]);
  } finally {
    observed.holdPut = null;
    held.resolve();
  }
  const sent = guard.calls.puts.length - puts;
  const merged = guard.calls.effects.length - effects;
  assert.equal(sent, 1, "R0-DUP-01 the race sent more than once");
  assert.equal(merged, 1, "R0-DUP-01 the race merged more than once");
  const effect = guard.calls.effects.at(-1);
  assert.equal(effect.number, 9);
  assert.deepEqual(repo.parents(effect.merged), [merged7, fixed]);
  assert.deepEqual(
    await journal(ctx, 9),
    { status: "merged", operation_id: effect.operation, merge_sha: effect.merged },
    "R0-DUP-01 the journal does not record the single merge",
  );
  // Released after the commit, the second instance read the merge recorded: no receipt lookup.
  assert.ok(
    !guard.calls.gets.slice(gets).includes(effect.operation),
    "R0-DUP-01 the second instance did not find the merge recorded",
  );
  await Promise.all([run(), runPeer()]);
  assert.equal(guard.calls.puts.length, puts + 1, "R0-DUP-01 a later pass sent again");
  assert.equal((await row(ctx, 9)).autoMerge, "merged");
  mandates.write([]);
  policies.write([]);
  return {
    ancienneDecision: [stale.status, stale.code],
    nouvelleDecisionSurLaBaseDeplacee: fresh.action,
    qualificationsDuCandidatCombine: builds.length,
    course: { envois: sent, fusions: merged, attenteDeLaSecondeInstance: waited },
  };
}
