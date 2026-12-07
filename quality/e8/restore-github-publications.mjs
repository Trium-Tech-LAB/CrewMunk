import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function exerciseRepositories(binding) {
  const owner = binding.fullName.split("/")[0];
  return [
    {
      repositoryId: "874031",
      fullName: `${owner}/forge04-prive`,
      visibility: "private",
      status: "pushing",
    },
    {
      repositoryId: "874032",
      fullName: `${owner}/forge04-public`,
      visibility: "public",
      status: "opening",
    },
  ];
}

function syntheticMandate(context, repository, scope, approval) {
  const { projectId, requestId, fixture, origin, canonicalJson } = context;
  const { repositoryId, fullName, visibility } = repository;
  const actorId = fixture.identities.a.id;
  const hash = (value) => sha256(canonicalJson(value));
  const destination = { projectId, repositoryId, fullName, visibility };
  const authorId = "874030";
  const grant = {
    ...destination,
    revision: "1",
    publishers: [actorId],
    tokenEnv: `CREWMUNK_GITHUB_TOKEN_E8_WRITE_${repositoryId}`,
    authorId,
    ...(visibility === "private" && {
      readTokenEnv: `CREWMUNK_GITHUB_TOKEN_E8_READ_${repositoryId}`,
    }),
  };
  const attemptId = randomUUID();
  const file = "README.md";
  const evidence = {
    baseSha: origin.sha,
    candidateSha: sha256(`FORGE04 candidate ${repositoryId}`).slice(0, 40),
    file,
    baseBlobSha256: sha256("Avant la publication de recette"),
    candidateBlobSha256: sha256("Après la publication de recette"),
    diffSha256: sha256("Diff synthétique FORGE04"),
  };
  const candidate = {
    ...destination,
    requestId,
    planRevision: approval.plan_revision,
    planSha256: approval.plan_sha256,
    taskKey: "local",
    attemptId,
    baseRef: origin.branch,
    gitDir: `/recette-e8-forge04/${repositoryId}.git`,
    evidence,
    approvedPaths: [file],
    commitSha256: sha256(`Commit synthétique ${repositoryId}`),
    title: "Publier le témoin de restauration",
    body: "Publication synthétique conservée pendant la reprise.",
    audience: visibility === "private" ? hash([repositoryId, authorId]) : "public",
  };
  // Match the persisted release and mandate formats. This fixture owns no Git objects or keys.
  const releaseDigest = hash([
    "github-draft-release-v1",
    projectId,
    requestId,
    candidate.planRevision,
    candidate.planSha256,
    candidate.taskKey,
    attemptId,
    repositoryId,
    fullName,
    visibility,
    candidate.baseRef,
    candidate.audience,
    evidence,
    candidate.approvedPaths,
    candidate.commitSha256,
    candidate.title,
    candidate.body,
  ]);
  const stamp = hash([grant, { ...candidate, releaseDigest }]);
  const digest = hash([
    "github-publication-mandate-v1",
    stamp,
    actorId,
    approval.generation,
    scope,
    approval.basis_hash,
  ]);
  const spec = {
    branch: `crewmunk/${attemptId}`,
    baseRef: candidate.baseRef,
    baseSha: evidence.baseSha,
    candidateSha: evidence.candidateSha,
    title: candidate.title,
    body: `${candidate.body}\n\n<!-- crewmunk-publication:${attemptId} -->`,
  };
  return { attemptId, audience: candidate.audience, digest, spec };
}

export async function seedGithubPublications(client, context) {
  const { projectId, requestId, fixture, binding, origin, canonicalJson } = context;
  const actorId = fixture.identities.a.id;
  const { rows } = await client.query(
    `SELECT r.plan_revision, p.sha256 AS plan_sha256, s.id AS approved_session,
            v.generation::text, d.basis_hash
       FROM workflow_requests r
       JOIN workflow_plans p ON p.request_id=r.id AND p.revision=r.plan_revision
       JOIN workflow_decisions d ON d.request_id=r.id AND d.rule_revision=r.rule_revision
       JOIN workflow_authority_versions v ON v.project_id=r.project_id AND v.user_id=$3
       JOIN session s ON s.user_id=v.user_id
       WHERE r.project_id=$1 AND r.id=$2 AND d.actor_id=$4
         AND d.choice='approve' AND d.invalidated_at IS NULL`,
    [projectId, requestId, actorId, fixture.identities.b.id],
  );
  assert.equal(rows.length, 1);
  const [approval] = rows;
  for (const repository of exerciseRepositories(binding)) {
    const { repositoryId, fullName, visibility, status } = repository;
    const {
      rows: [{ review_scope: scope }],
    } = await client.query(
      `INSERT INTO project_github_repositories(
         project_id, repository_id, full_name, visibility, branch, usage, access_mode
       ) VALUES ($1,$2,$3,$4,$5,'Recette de restauration FORGE04','read_write')
       RETURNING review_scope`,
      [projectId, repositoryId, fullName, visibility, origin.branch],
    );
    const { attemptId, audience, digest, spec } = syntheticMandate(
      context,
      repository,
      scope,
      approval,
    );
    await client.query(
      `INSERT INTO github_publications(
         attempt_id, project_id, request_id, plan_revision, repository_id, actor_id,
         approved_session, scope, audience, spec, digest, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        attemptId,
        projectId,
        requestId,
        approval.plan_revision,
        repositoryId,
        actorId,
        approval.approved_session,
        scope,
        audience,
        canonicalJson(spec),
        digest,
        status,
      ],
    );
  }
  await seedMergeHistory(client, context);
  const projection = await readGithubPublications(client, context);
  assert.deepEqual(projection.states, { pushing: 1, opening: 1, published: 0 });
  return projection;
}

const mergePr = 44;

// B4a: two merge operations on one pull, each rejected by the forge, through the product's own
// transitions, so the restore must carry both attempts, the supersession and both rejections.
async function seedMergeHistory(client, context) {
  const { projectId, requestId, fixture, binding, canonicalJson } = context;
  const approval = (n) => canonicalJson({ actor: fixture.identities.b.id, fixture: `B4a ${n}` });
  const [first, second] = [randomUUID(), randomUUID()];
  const inserted = await client.query(
    `INSERT INTO github_request_pulls(
       project_id,request_id,repository_id,pr_number,association_id,full_name,visibility,
       pull_id,status,approval,digest,operation_id,approved_at
     )
     SELECT project_id,$2,repository_id,$4,association_id,full_name,visibility,
       '874044','authorized',$5,$6,$7,clock_timestamp()
     FROM project_github_repositories WHERE project_id=$1 AND repository_id=$3`,
    [projectId, requestId, binding.repositoryId, mergePr, approval(1), sha256(approval(1)), first],
  );
  assert.equal(inserted.rowCount, 1);
  for (const [sql, params] of [
    ["UPDATE github_request_pulls SET status='sending' WHERE operation_id=$1", [first]],
    ["UPDATE github_request_pulls SET status='authorized' WHERE operation_id=$1", [first]],
    [
      `UPDATE github_request_pulls SET operation_id=$2,approval=$3,digest=$4,
         approved_at=clock_timestamp() WHERE operation_id=$1`,
      [first, second, approval(2), sha256(approval(2))],
    ],
    ["UPDATE github_request_pulls SET status='sending' WHERE operation_id=$1", [second]],
    [
      `UPDATE github_request_pulls SET status='tracked',operation_id=NULL,digest=NULL,approval=NULL,
         approved_at=NULL WHERE operation_id=$1 AND status='sending'`,
      [second],
    ],
  ])
    assert.equal((await client.query(sql, params)).rowCount, 1);
}

async function readMergeHistory(client, context) {
  const { projectId, requestId, fixture, binding } = context;
  const { rows: pulls } = await client.query(
    "SELECT to_jsonb(p) AS pull FROM github_request_pulls p WHERE request_id=$1 AND pr_number=$2",
    [requestId, mergePr],
  );
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0].pull.status, "tracked");
  const { rows: attempts } = await client.query(
    `SELECT to_jsonb(a) AS attempt FROM github_request_pull_attempts a
     WHERE project_id=$1 AND request_id=$2 AND pr_number=$3 ORDER BY supersedes NULLS FIRST`,
    [projectId, requestId, mergePr],
  );
  // One row per operation: a trigger replayed by the restore would append duplicates.
  assert.equal(attempts.length, 2);
  const [first, second] = attempts.map(({ attempt }) => attempt);
  assert.ok(
    first.supersedes === null &&
      second.supersedes === first.operation_id &&
      [first, second].every(
        (a) => a.repository_id === binding.repositoryId && a.actor_id === fixture.identities.b.id,
      ),
    "Historique de fusion B4a incohérent",
  );
  const { rows: rejections } = await client.query(
    `SELECT to_jsonb(r) AS rejection FROM github_request_pull_rejections r
     JOIN github_request_pull_attempts a USING (operation_id)
     WHERE a.request_id=$1 AND a.pr_number=$2 ORDER BY r.rejected_at`,
    [requestId, mergePr],
  );
  assert.deepEqual(
    rejections.map(({ rejection }) => rejection.operation_id),
    [first.operation_id, second.operation_id],
  );
  return { pulls, attempts, rejections };
}

export async function readGithubPublications(client, context) {
  const { projectId, requestId, fixture, binding, canonicalJson } = context;
  const { rows } = await client.query(
    `SELECT to_jsonb(p) AS publication, b.review_scope, b.branch, b.full_name, b.visibility,
            b.access_mode
       FROM github_publications p
       JOIN project_github_repositories b
         ON b.project_id=p.project_id AND b.repository_id=p.repository_id
       WHERE p.project_id=$1 AND p.request_id=$2 ORDER BY p.repository_id`,
    [projectId, requestId],
  );
  const repositories = exerciseRepositories(binding);
  assert.equal(rows.length, repositories.length);
  const states = { pushing: 0, opening: 0, published: 0 };
  for (const [index, row] of rows.entries()) {
    const { publication } = row;
    const expected = repositories[index];
    assert.ok(
      publication.repository_id === expected.repositoryId &&
        publication.actor_id === fixture.identities.a.id &&
        publication.scope === row.review_scope &&
        publication.spec.baseRef === row.branch &&
        row.full_name === expected.fullName &&
        row.visibility === expected.visibility &&
        row.access_mode === "read_write" &&
        Object.hasOwn(states, publication.status),
      "Rattachement du journal FORGE04 incohérent",
    );
    states[publication.status]++;
  }
  return {
    total: rows.length,
    states,
    ledgerSha256: sha256(canonicalJson(rows)),
    mergeHistorySha256: sha256(canonicalJson(await readMergeHistory(client, context))),
  };
}

export async function advanceGithubPublications(client, context) {
  const { projectId, requestId, binding } = context;
  const [, opening] = exerciseRepositories(binding);
  const { rowCount } = await client.query(
    `UPDATE github_publications SET status='published',pr_number=41
       WHERE project_id=$1 AND request_id=$2 AND repository_id=$3 AND status='opening'`,
    [projectId, requestId, opening.repositoryId],
  );
  assert.equal(rowCount, 1);
  const projection = await readGithubPublications(client, context);
  assert.deepEqual(projection.states, { pushing: 1, opening: 0, published: 1 });
  return projection;
}
