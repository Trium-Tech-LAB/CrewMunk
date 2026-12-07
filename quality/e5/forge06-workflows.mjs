import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { reconcileDetachedPrAdvice } from "../../apps/api/dist/github-pr-advice-recovery.js";
import { publicationReleaseDigest } from "../../apps/api/dist/workflow/publication-policy.js";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { candidate, ref } from "./forge06-fixture.mjs";

export async function requestPreview(call, page, base, title) {
  const { preview } = await call(
    page,
    "POST",
    `${base}/submission-previews`,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: title,
        result: "Documentation vérifiée",
        criteria: ["Exemple relu"],
        impacts: "",
      },
    },
    201,
  );
  return preview;
}

export async function submit(call, page, base, title) {
  const preview = await requestPreview(call, page, base, title);
  await call(page, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const { request } = await call(
    page,
    "POST",
    `${base}/requests`,
    {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    },
    201,
  );
  return { request, preview };
}

// A maxCostEur prices the task, so a shared cap can reach it (CRV-18).
export async function approve(
  call,
  manager,
  voter,
  reviewerId,
  base,
  title,
  risk = "medium",
  maxCostEur = 0,
  ruler = undefined,
) {
  let { request } = await submit(call, manager, base, title);
  const url = `${base}/requests/${request.id}`;
  async function edit(page, method, path, data, status = 200) {
    ({ request } = await call(
      page,
      method,
      `${url}/${path}`,
      {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        ...data,
      },
      status,
    ));
  }
  await edit(manager, "PUT", "triage", { channel: "application", risk, priority: 2 });
  // D16: a manager who does not write the plan sets its rule; `lend` holds that right briefly.
  const setRule = () =>
    edit(ruler.page, "PUT", "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [reviewerId],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    });
  await (ruler.lend ? ruler.lend(setRule) : setRule());
  await edit(manager, "PUT", "plan", {
    plan: {
      format: "e3-plan-v1",
      ...(maxCostEur && { budgetEur: maxCostEur * 2 }),
      tasks: [
        {
          key: "integrer",
          title: "Préparer les changements",
          deliverable: "Candidate",
          criteria: ["Relue"],
          dependencies: [],
          ...(maxCostEur && { maxCostEur }),
        },
      ],
    },
  });
  await edit(
    voter,
    "POST",
    "decisions",
    { basisHash: request.approvalBasisHash, choice: "approve", comment: "Plan accepté" },
    201,
  );
  return request;
}

// S6: the publication is part of the Review area, the PR tracking of the Work area.
export async function openRequest(page, title, project = "Projet A", area = "Revue") {
  await page.bringToFront();
  await openProjectRequests(page, project);
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(title) })
    .click();
  await page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: new RegExp(`^${area}(?:,|$)`) })
    .click();
}

export async function trackingPanel(page, title) {
  await openRequest(page, title, "Projet A", "Travail");
  const panel = page.getByRole("region", { name: "Suivi des PR GitHub et MR GitLab" });
  await panel.getByRole("button", { name: /Ouvrir le suivi/ }).click();
  return panel;
}

export async function streamRevision(page, project) {
  return page.evaluate(async (id) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`/api/e6/projects/${id}/stream`, { signal: controller.signal });
      if (!response.ok) throw new Error("Flux de recette absent.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      while (!text.includes("\n\n")) {
        const item = await reader.read();
        if (item.done) throw new Error("Révision manquante.");
        text += item.value;
      }
      return text.split("\n\n")[0];
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }, project);
}

export async function reviews({
  call,
  manager,
  limited,
  root,
  req,
  dataRoot,
  lab,
  sdk,
  api,
  client,
  model,
  modelCalls,
  policies,
  savePolicies,
  markers,
}) {
  const { conversation } = await call(
    manager,
    "POST",
    `${root}/conversations`,
    { requestKey: randomUUID(), title: "Atelier privé" },
    201,
  );
  const { message } = await call(
    manager,
    "POST",
    `${root}/conversations/${conversation.id}/messages`,
    {
      requestKey: randomUUID(),
      expectedRevision: 1,
      text: markers.workshop,
    },
    201,
  );
  assert.equal(message.text, markers.workshop);
  const endpoint = (repo) => `${req}/gitlab-reviews/repositories/${repo.key}`;
  const profile = model.profile();
  const analyze = (repo, number, status = 201, page = manager) =>
    call(page, "POST", endpoint(repo), { number, profile }, status);
  const operate = (repo, review, command, status, page = manager, digest = review.digest) =>
    call(page, "POST", `${endpoint(repo)}/${review.id}/${command}`, { digest }, status);
  const diffs = new Map([
    [api, 9],
    [sdk, 8],
    [client, 10],
  ]);
  const proposals = new Map();
  for (const [repo, number] of diffs) {
    const { review } = await analyze(repo, number);
    proposals.set(repo, review);
    assert.equal(review.status, "draft");
    assert.equal(modelCalls.length, proposals.size);
    const sent = modelCalls.at(-1);
    assert.deepEqual(
      sent.messages.map((m) => m.role),
      ["system", "user"],
    );
    const file = `note-${number}.txt`;
    const input = JSON.parse(sent.messages[1].content);
    assert.deepEqual(input, {
      forge: "gitlab.com",
      repository: repo.name,
      visibility: repo.visibility,
      number,
      baseSha: repo.base,
      headSha: repo.tip(`proposition-${number}`),
      files: [
        {
          filename: file,
          patch: `${JSON.stringify({ old_path: file, new_path: file, a_mode: "0", b_mode: "100644" })}\n@@ -0,0 +1 @@\n+Contenu de ${file}\n`,
        },
      ],
    });
    assert.ok(review.body.includes(`Analyse du fichier ${file}`));
    assert.ok(review.body.includes(`https://gitlab.com/${repo.name}/-/merge_requests/${number}`));
    for (const excluded of [
      markers.workshop,
      markers.request,
      dataRoot,
      "MARQUEUR-METADONNEE-API",
      ...markers.tokens,
      ...[...diffs.values()].filter((n) => n !== number).map((n) => `note-${n}.txt`),
    ])
      assert.ok(
        !JSON.stringify(sent).includes(excluded) && !review.body.includes(excluded),
        "Contamination du contexte d’avis.",
      );
  }
  assert.ok(lab.calls.publicForkReads > 0);
  assert.equal(lab.calls.notes.length, 0);
  const priv = proposals.get(api);
  const pub = proposals.get(sdk);
  await operate(client, proposals.get(client), "confirm", 403);
  await operate(api, priv, "publish", 409);
  await operate(api, priv, "confirm", 409, manager, "0".repeat(64));
  await operate(api, priv, "confirm", 200);
  lab.members.push(79);
  await operate(api, priv, "publish", 409);
  lab.members.pop();
  assert.deepEqual(lab.calls.notes, []);
  const apiPolicy = policies.find((p) => p.repositoryId === api.key);
  const analysts = apiPolicy.analysts;
  apiPolicy.analysts = [];
  await savePolicies();
  const sends = modelCalls.length;
  await analyze(api, 9, 403);
  assert.equal(modelCalls.length, sends);
  apiPolicy.analysts = analysts;
  await savePolicies();
  lab.faults.collapsedDiff = true;
  assert.equal((await analyze(api, 9, 422)).error.code, "PR_DIFF_UNAVAILABLE");
  lab.faults.collapsedDiff = false;
  assert.equal(modelCalls.length, sends);
  await operate(sdk, pub, "confirm", 200);
  lab.faults.noteReply = true;
  await operate(sdk, pub, "publish", 503);
  await operate(sdk, pub, "publish", 200);
  assert.deepEqual(lab.calls.notes, [{ repo: sdk.key, number: 8, body: pub.body }]);
  assert.deepEqual(
    await call(limited, "GET", endpoint(api), undefined, 404),
    await call(limited, "GET", `${req}/gitlab-reviews/repositories/gitlab:9999`, undefined, 404),
  );
  const access = await call(limited, "GET", endpoint(sdk));
  assert.equal(access.canComment, false);
  const { review: limitedReview } = await analyze(sdk, 8, 201, limited);
  await operate(sdk, limitedReview, "confirm", 403, limited);
  assert.equal(lab.calls.notes.length, 1);
  return {
    avisPrives: 2,
    forkPublic: true,
    appelsModele: modelCalls.length,
    commentairesEnvoyes: lab.calls.notes.length,
    votes: 0,
    lecturesSeules: true,
    validationDuTexteEtDeLaDestination: true,
    accordRetireEtDiffIncompletSansInference: true,
    repriseApresPerteDeReponse: true,
  };
}

export async function publications({
  call,
  manager,
  limited,
  root,
  req,
  plan,
  owner,
  lab,
  sdk,
  api,
  link,
  savePublication,
  writeTokenEnv,
  readTokenEnv,
  title,
}) {
  const grants = [];
  const candidates = [];
  const result = [];
  const panel = manager.getByRole("region", { name: "Publication GitHub et GitLab" });
  for (const repo of [api, sdk]) {
    const proof = candidate(
      root,
      repo,
      {
        projectId: plan.projectId,
        requestId: plan.id,
        planRevision: plan.plan.revision,
        planSha256: plan.plan.sha256,
        taskKey: "integrer",
      },
      lab.audience(repo),
    );
    const item = proof.values;
    item.releaseDigest = publicationReleaseDigest(item);
    grants.push({
      projectId: item.projectId,
      repositoryId: repo.key,
      fullName: repo.name,
      visibility: repo.visibility,
      revision: "1",
      publishers: [owner.id],
      tokenEnv: writeTokenEnv,
      readTokenEnv,
      authorId: "77",
    });
    candidates.push(item);
    const save = () => savePublication({ grants, candidates });
    await save();
    const url = `${req}/gitlab-publications/repositories/${repo.key}`;
    const read = async () => (await call(manager, "GET", url)).publication;
    const act = (name, digest, status = 200) =>
      call(manager, "POST", `${url}/${name}`, { digest }, status);
    const count = () => lab.calls.pushes.filter((id) => id === repo.key).length;
    let proposal = await read();
    assert.equal(proposal?.status, "proposed");
    await act("publish", proposal.digest, 403);
    await call(
      limited,
      "POST",
      `${url}/authorize`,
      { digest: proposal.digest },
      repo === api ? 404 : 403,
    );
    repo.noDrafts = true;
    await act("authorize", proposal.digest, 404);
    repo.noDrafts = false;
    await link(repo, "read_only", "read_write");
    assert.equal(await read(), null);
    await act("authorize", proposal.digest, 403);
    await act("publish", proposal.digest, 403);
    await link(repo, "read_write", "read_only");
    const original = { evidence: item.evidence, commitSha256: item.commitSha256 };
    assert.equal(proof.cleaned.evidence.diffSha256, original.evidence.diffSha256);
    Object.assign(item, proof.cleaned);
    item.releaseDigest = publicationReleaseDigest(item);
    await save();
    await act("authorize", (await read()).digest, 409);
    Object.assign(item, original);
    item.releaseDigest = publicationReleaseDigest(item);
    await save();
    assert.equal(count(), 0);
    assert.equal(lab.draft(repo), undefined);
    proposal = await read();
    async function clickPublication(button, command, expected) {
      const [response] = await Promise.all([
        manager.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            decodeURIComponent(new URL(r.url()).pathname) === new URL(`${url}/${command}`).pathname,
        ),
        panel.getByRole("button", { name: button }).click(),
      ]);
      assert.equal(response.status(), expected);
      assert.equal(response.headers()["cache-control"], "no-store");
    }
    if (repo === sdk) {
      await openRequest(manager, title);
      await panel.getByRole("button", { name: "Ouvrir la publication GitHub et GitLab" }).click();
      await panel.getByLabel("Dépôt de publication").selectOption(sdk.key);
      await expect(panel.getByLabel("Titre exact de la MR")).toHaveText(
        "Draft: Corriger la documentation",
      );
      await expect(panel.getByLabel("Corps exact de la MR")).toHaveText(proposal.body);
      await clickPublication(
        "Autoriser la publication de la branche et la création de la MR brouillon",
        "authorize",
        200,
      );
    } else await act("authorize", proposal.digest);
    if (repo === api) {
      lab.members.push(99);
      await act("publish", proposal.digest, 409);
      lab.members.pop();
      assert.equal(count(), 0);
    }
    lab.faults.pushReply = true;
    if (repo === sdk) await clickPublication("Publier sur GitLab", "publish", 503);
    else await act("publish", proposal.digest, 503);
    assert.equal((await read()).status, "pushing");
    assert.equal(count(), 1);
    lab.faults.draftReply = true;
    await act("publish", proposal.digest, 503);
    assert.equal((await read()).status, "opening");
    const [a, b] = await Promise.all([
      act("publish", proposal.digest),
      act("publish", proposal.digest),
    ]);
    assert.deepEqual(a, b);
    assert.equal(a.publication.status, "published");
    const mr = lab.draft(repo);
    assert.equal(a.publication.prNumber, mr.iid);
    assert.equal(mr.draft, true);
    assert.equal(mr.description, proposal.body);
    assert.equal(proposal.title, "Draft: Corriger la documentation");
    assert.equal(mr.title, proposal.title);
    assert.deepEqual(proof.branchNames(), [`refs/heads/${proposal.branch}`]);
    assert.equal(ref(repo, proposal.branch), proof.good);
    assert.equal(ref(repo, "main"), repo.base);
    assert.equal(proof.hasIntermediate(), false);
    assert.equal(count(), 1);
    assert.equal(lab.calls.drafts.filter((id) => id === repo.key).length, 1);
    result.push({
      visibilite: repo.visibility,
      pushes: count(),
      brouillons: 1,
      reponseDePushEtDeBrouillonPerdues: true,
      ...(repo === sdk && {
        titreAutoriseDansChromium: proposal.title,
        lienBrouillonVerifie: true,
      }),
    });
  }
  await panel.getByRole("button", { name: "Actualiser la publication" }).click();
  await expect(panel.getByRole("link", { name: /MR brouillon/ })).toHaveAttribute(
    "href",
    `https://gitlab.com/${sdk.name}/-/merge_requests/13`,
  );
  return result;
}

export async function detachedNote({
  call,
  manager,
  pool,
  req,
  repo,
  lab,
  link,
  unlink,
  model,
  readToken,
}) {
  await link(repo, "read_write");
  const number = 10;
  const source = `${req}/gitlab-reviews/repositories/${repo.key}`;
  const { review } = await call(manager, "POST", source, { number, profile: model.profile() }, 201);
  const action = (command, status) =>
    call(manager, "POST", `${source}/${review.id}/${command}`, { digest: review.digest }, status);
  const initialNotes = lab.calls.notes.length;
  await action("confirm", 200);
  lab.faults.noteReply = true;
  await action("publish", 503);
  assert.equal((await call(manager, "GET", source)).reviews[0].status, "sending");
  const mr = `https://gitlab.com/api/v4/projects/${repo.id}/merge_requests/${number}`;
  const read = async (url) => {
    const response = await lab.transport(url, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const [nativeMr, notes] = await Promise.all([read(mr), read(`${mr}/notes?per_page=100&page=1`)]);
  assert.equal(notes.length, 1);
  const [note] = notes;
  assert.equal(note.body, review.body);
  assert.equal(note.noteable_type, "MergeRequest");
  assert.equal(note.noteable_id, nativeMr.id);
  assert.equal(note.project_id, nativeMr.project_id);
  assert.equal(note.system, false);
  assert.equal(note.internal, false);
  assert.equal(nativeMr.sha, review.headSha);
  const receipt = {
    operationId: review.id,
    repositoryId: `gitlab:${note.project_id}`,
    pullId: String(note.noteable_id),
    pullNumber: note.noteable_iid,
    headSha: nativeMr.sha,
    reviewId: String(note.id),
    authorId: String(note.author.id),
    state: "NOTE",
    body: note.body,
  };
  const operator = "recette-forge06";
  await setExecutionDrain(pool, true);
  try {
    assert.equal((await readExecutionDrain(pool)).state, "draining");
    await unlink(repo);
    await action("publish", 404);
    const detached = await readExecutionDrain(pool);
    assert.equal(detached.state, "draining");
    assert.equal(detached.pending.githubPublications, true);
    await assert.rejects(
      () =>
        reconcileDetachedPrAdvice(
          pool,
          { ...receipt, repositoryId: repo.id, state: "COMMENTED" },
          operator,
        ),
      /ne correspond pas/,
    );
    assert.deepEqual(await reconcileDetachedPrAdvice(pool, receipt, operator), {
      result: "reconciled",
    });
    assert.deepEqual(await reconcileDetachedPrAdvice(pool, receipt, operator), {
      result: "already_reconciled",
    });
    const settled = await readExecutionDrain(pool);
    assert.equal(settled.state, "drained");
    assert.equal(settled.pending.githubPublications, false);
  } finally {
    await setExecutionDrain(pool, false);
  }
  assert.equal(lab.calls.notes.length, initialNotes + 1);
  return {
    repositoryId: receipt.repositoryId,
    etatRecu: receipt.state,
    notesPrivees: 1,
    memeIdGithubRefuse: true,
    repriseSansReenvoi: true,
    maintenanceApresRapprochement: "drained",
  };
}
