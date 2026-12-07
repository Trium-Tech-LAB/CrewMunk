import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export async function prepareWorkflowWitness(fixture, { login, request }) {
  const a = await login(fixture.identities.a);
  const b = await login(fixture.identities.b);
  const c = await login(fixture.identities.c);
  const admin = await login(fixture.identities.accessOnly);
  const project = `/api/e3/projects/${fixture.projects.a}`;
  const access = `/api/e1/projects/${fixture.projects.a}`;
  // The access administrator lends c project.manage_workflow through the capability command (D2).
  async function lendManager(action) {
    const {
      json: { members },
    } = await request("GET", `${access}/capability-grants`, { cookie: admin });
    const { version } = members.find(({ userId }) => userId === fixture.identities.c.id);
    await request("POST", `${access}/members/${fixture.identities.c.id}/capabilities`, {
      cookie: admin,
      body: {
        commandId: randomUUID(),
        action,
        capability: "project.manage_workflow",
        expectedVersion: version,
      },
    });
  }
  const {
    json: { preview },
  } = await request("POST", `${project}/submission-previews`, {
    cookie: a,
    expect: 201,
    body: {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: "Témoin synthétique de la livraison signée",
        objective: "Vérifier la reprise après le redémarrage",
        result: "Un reçu local simulé",
        criteria: ["Un reçu retrouvé à l’identique"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    },
  });
  await request("POST", `${project}/submission-previews/${preview.id}/confirm`, {
    cookie: a,
    body: { sha256: preview.sha256 },
  });
  const {
    json: { request: created },
  } = await request("POST", `${project}/requests`, {
    cookie: a,
    expect: 201,
    body: { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 },
  });
  const path = `${project}/requests/${created.id}`;
  let current = created;
  for (const [suffix, mutation] of [
    ["triage", { channel: "application", risk: "low", priority: 1 }],
    [
      "decision-rule",
      {
        rule: {
          mode: "named",
          reviewerIds: [fixture.identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      },
    ],
    [
      "plan",
      {
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "local",
              title: "Recette de l’installation",
              deliverable: "Reçu local",
              criteria: ["Simulé"],
              dependencies: [],
            },
          ],
        },
      },
    ],
  ]) {
    // D16: c, granted project.manage_workflow for that command only, sets the plan's rule.
    const rule = suffix === "decision-rule";
    if (rule) await lendManager("grant");
    const { json } = await request("PUT", `${path}/${suffix}`, {
      cookie: rule ? c : a,
      body: { ...mutation, requestKey: randomUUID(), expectedVersion: current.version },
    });
    if (rule) await lendManager("revoke");
    current = json.request;
  }
  const {
    json: { request: approved },
  } = await request("POST", `${path}/decisions`, {
    cookie: b,
    expect: 201,
    body: {
      requestKey: randomUUID(),
      expectedVersion: current.version,
      basisHash: current.approvalBasisHash,
      choice: "approve",
      comment: "",
    },
  });
  const admissionPath = `${path}/tasks/local/runs`;
  const admissionBody = {
    requestKey: randomUUID(),
    expectedVersion: approved.version,
    basisHash: approved.approvalBasisHash,
    planRevision: approved.plan.revision,
  };
  return {
    path,
    admissionPath,
    admissionBody,
    authorCookie: a,
    reviewerCookie: b,
    authorId: fixture.identities.a.id,
  };
}

export async function executeWorkflowWitness(fixture, helpers) {
  const { check, request, checkAdmissionReplay = false, beforeAdmission } = helpers;
  const { path, admissionPath, admissionBody, authorCookie, reviewerCookie, authorId } =
    await prepareWorkflowWitness(fixture, helpers);
  if (checkAdmissionReplay) {
    const { json } = await request("POST", admissionPath, {
      cookie: reviewerCookie,
      expect: 403,
      body: admissionBody,
    });
    check(json.error?.code === "FORBIDDEN", "exec-e3-admission-par-relecteur");
  }
  await beforeAdmission?.({ path: admissionPath, cookie: authorCookie, body: admissionBody });
  const {
    json: { run },
  } = await request("POST", admissionPath, {
    cookie: authorCookie,
    expect: 202,
    body: admissionBody,
  });
  const runPath = `${path}/runs/${run.id}`;
  const receiptSha256 = await observeWorkflowReceipt(runPath, authorCookie, helpers);
  if (checkAdmissionReplay) {
    const { json } = await request("POST", admissionPath, {
      cookie: authorCookie,
      body: admissionBody,
    });
    check(json.run?.id === run.id && json.run.state === "simulated", "exec-e3-rejeu-different");
  }
  return {
    path,
    runPath,
    authorCookie,
    authorId,
    receiptSha256,
  };
}

export async function observeWorkflowReceipt(runPath, cookie, { request, check }) {
  const until = Date.now() + 12_000;
  do {
    const { json } = await request("GET", runPath, { cookie });
    if (json.run.state === "simulated") {
      check(
        json.run.receipt?.kind === "simulated" && json.run.receipt.externalCalls === 0,
        "recu-e3-invalide",
      );
      return createHash("sha256").update(JSON.stringify(json.run.receipt)).digest("hex");
    }
    check(["queued", "running"].includes(json.run.state), "exec-e3-terminal-inattendu");
    await delay(100);
  } while (Date.now() < until);
  check(false, "exec-e3-hors-delai");
}
