// The E3 request read model: the decision a request waits on, its votes and superseding rules,
// the task proofs and business dependencies, and the full request DTO with its eligibility. Split
// from data.ts (M3 C8f), which keeps the transactions, the row and authority reads, and writes.
import {
  type E3DecisionRule,
  type E3Dependency,
  type E3RequestDto,
  E3RequestDtoSchema,
  type E3Target,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import {
  WorkflowError,
  decisionSatisfiable,
  decisionStatus,
  hashCanonical,
  questionBlocksTask,
} from "@crewmunk/domain";
import type { ApplicationServices } from "../services.js";
import {
  type RequestRowReader,
  accessAdministrator,
  authority,
  basis,
  excludedAuthor,
  executionSlotWait,
  generation,
  governingRule,
  iso,
  packetIsCurrent,
  questionHash,
  requestHasUnresolvedRun,
  requestRow,
  runDto,
  snapshot,
  soloInstance,
  unlockedRequestRow,
  user,
} from "./data.js";
// Runtime-only cycle: handover.ts imports this module, both use each other inside functions.
import { extraCheckDtos } from "./extra-checks.js";
import { suspendedTaskKeys } from "./handover.js";
import { planBudget, sharedBudgetProjection, taskBudgetBlockReason } from "./plan-budget.js";
import type { SnapshotStore } from "./storage.js";

// Contract 2.5: a decision that no eligible reviewer can complete names a manager who can revise
// the rule; without one it waits on a manage_workflow grant by the access administrator (NR-A4).
async function decisionState(
  c: PoolClient,
  p: string,
  plan: Record<string, unknown> | undefined,
  rule: { rule: E3DecisionRule } | undefined,
  votes: { actorId: string; choice: "approve" | "reject"; eligible: boolean }[],
  approval: "pending" | "approved" | "rejected",
  liveSolo: boolean,
) {
  const status = !plan || !rule ? "none" : approval;
  // Who can still act: the owner of a solo decision only while the instance is solo.
  const author = liveSolo ? "" : String(plan?.author_id);
  // Without a plan the next action is planning, not a manager's decision (CI-11).
  if (status === "approved" || !plan)
    return { status, waitingOn: "none", resolutionOwnerId: null } as const;
  if (status === "pending" && plan && rule) {
    const listed = [
      ...rule.rule.reviewerIds,
      ...rule.rule.businessReviewerIds,
      ...rule.rule.technicalReviewerIds,
    ];
    const canVote = new Set<string>();
    for (const id of new Set(listed))
      if (await authority(c, p, id, "project.review_plans")) canVote.add(id);
    if (decisionSatisfiable(rule.rule, votes, author, canVote))
      return { status, waitingOn: "reviewers", resolutionOwnerId: null } as const;
  }
  const { rows } = await c.query<{ user_id: string }>(
    `SELECT cap.user_id FROM project_capabilities cap
     WHERE cap.project_id=$1 AND cap.capability='project.manage_workflow' ORDER BY cap.user_id`,
    [p],
  );
  // D16: only a rejection may name the plan author, who can replan; a rule is another manager's
  // (the owner's own in a solo decision).
  for (const { user_id } of rows)
    if (
      (status === "rejected" || user_id !== author) &&
      (await authority(c, p, user_id, "project.manage_workflow"))
    )
      return { status, waitingOn: "workflow_manager", resolutionOwnerId: user_id } as const;
  const administrator = await accessAdministrator(c, p);
  // D16: when the plan author is the only manager, another member needs the right, not a manager.
  const authorManages =
    status !== "rejected" && (await authority(c, p, author, "project.manage_workflow"));
  return {
    status,
    waitingOn: authorManages ? "other_manager_grant" : "manager_grant",
    resolutionOwnerId: administrator?.id ?? null,
  } as const;
}
// D16: a vote stays in history with the rule revision that superseded it, unless a newer plan
// revision had already replaced the plan it decided.
async function supersedingRule(
  c: PoolClient,
  vote: Record<string, unknown>,
  rules: Record<string, unknown>[],
  plans: Record<string, unknown>[],
) {
  const cast = (vote.created_at as Date).getTime();
  const later = rules.find((x) => Number(x.revision) > Number(vote.rule_revision));
  const replan = plans.find((x) => (x.created_at as Date).getTime() > cast);
  if (!later || (replan && (replan.created_at as Date) < (later.created_at as Date))) return null;
  return {
    revision: later.revision,
    actor: await user(c, String(later.actor_id)),
    createdAt: iso(later.created_at as Date),
  };
}
// A lost snapshot or a revoked shared item blocks the request instead of failing every command
// that reads it; only the detail, revision payload and export refuse it (CLR-B11).
export async function availableSnapshot(
  c: PoolClient,
  store: SnapshotStore,
  p: string,
  row: Parameters<typeof snapshot>[2],
) {
  try {
    const payload = await snapshot(c, store, row);
    return (await packetIsCurrent(c, p, payload)) ? payload : undefined;
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "CONTENT_UNAVAILABLE") return undefined;
    throw error;
  }
}
// The submission target is also recorded with its source preview, outside the snapshot blob.
export async function recordedTarget(c: PoolClient, requestId: string): Promise<E3Target> {
  const {
    rows: [row],
  } = await c.query(
    "SELECT p.source->'target' AS target FROM workflow_requests r JOIN workflow_submission_previews p ON p.id=r.source_preview_id WHERE r.id=$1",
    [requestId],
  );
  return row?.target ?? { kind: "unqualified" };
}
export function acceptedTaskProof(
  c: PoolClient,
  s: ApplicationServices,
  projectId: string,
  actorId: string,
) {
  return taskProof(c, s, projectId, actorId, requestRow);
}
// The gallery reads the proving request with the reader's own row read (locked or not).
function taskProof(
  c: PoolClient,
  s: ApplicationServices,
  projectId: string,
  actorId: string,
  readRow: RequestRowReader,
) {
  const cached = new Map<string, ReadonlyMap<string, string>>();
  return async ({ requestId, planRevision, taskKey }: E3Dependency) => {
    const ref = `${requestId}/${planRevision}`;
    let proofs = cached.get(ref);
    if (!proofs) {
      proofs =
        (await s.acceptedCandidateTasks?.(
          c,
          projectId,
          requestId,
          planRevision,
          actorId,
          readRow,
        )) ?? new Map<string, string>();
      cached.set(ref, proofs);
    }
    return proofs.get(taskKey);
  };
}

// Undefined means a required proof is missing. Null means no business dependency.
export async function businessDependencyHash(
  dependencies: readonly E3Dependency[],
  proofFor: ReturnType<typeof acceptedTaskProof>,
): Promise<string | null | undefined> {
  const proofs = [];
  for (const dependency of dependencies) {
    if (dependency.milestone !== "business_accepted") continue;
    const proof = await proofFor(dependency);
    if (proof === undefined) return undefined;
    proofs.push({ dependency, proof });
  }
  return proofs.length ? hashCanonical(proofs) : null;
}

// The current plan's decision as this reader sees it: the aggregate state and whether they may
// vote. The vote command refuses by this same reading; the request list projects it (API-S5-1).
export async function decisionReading(
  c: PoolClient,
  p: string,
  row: Record<string, unknown>,
  u: string,
  canReview: boolean,
  // Read last, and only when every other reason is clear: it reads the snapshot file.
  payloadAvailable: () => Promise<boolean>,
) {
  const id = row.id;
  const plans = (
    await c.query("SELECT * FROM workflow_plans WHERE request_id=$1 ORDER BY revision", [id])
  ).rows;
  const plan = plans.find((x) => x.revision === row.plan_revision);
  const rules = (
    await c.query("SELECT * FROM workflow_decision_rules WHERE request_id=$1 ORDER BY revision", [
      id,
    ])
  ).rows;
  const recordedRule = rules.find((x) => x.revision === row.rule_revision);
  const rule = governingRule(plan, recordedRule);
  const ruleSetByAuthor = !!recordedRule && !rule;
  const currentBasis = await basis(c, row, plan, rule);
  const planInvalid =
    !!plan &&
    (
      await c.query(
        "SELECT 1 FROM workflow_plan_invalidations WHERE request_id=$1 AND plan_revision=$2 LIMIT 1",
        [id, plan.revision],
      )
    ).rowCount !== 0;
  const votes = (
    await c.query("SELECT * FROM workflow_decisions WHERE request_id=$1 ORDER BY created_at,id", [
      id,
    ])
  ).rows;
  const currentVotes = [];
  for (const v of votes)
    currentVotes.push({
      ...v,
      eligible:
        !v.invalidated_at &&
        v.basis_hash === currentBasis &&
        v.actor_generation ===
          (await generation(c, p, v.actor_id, "reviewer_generation").catch(() => "absent")) &&
        (await authority(c, p, v.actor_id, "project.review_plans")),
    });
  // Votes on another basis decided another subject; only this basis's votes, eligible or not, count.
  const basisVotes = currentVotes
    .filter((x) => x.basis_hash === currentBasis)
    .map((x) => ({ actorId: x.actor_id, choice: x.choice, eligible: x.eligible }));
  const liveSolo = !!plan?.solo_decision && (await soloInstance(c));
  const approval =
    plan && rule ? decisionStatus(rule.rule, basisVotes, excludedAuthor(plan)) : "pending";
  const decision = {
    ...(await decisionState(c, p, plan, rule, basisVotes, approval, liveSolo)),
    ...(ruleSetByAuthor && { ruleSetByAuthor: true as const }),
    ...(plan?.solo_decision && { solo: true as const }),
  };
  const assigned = rule
    ? [
        ...rule.rule.reviewerIds,
        ...rule.rule.businessReviewerIds,
        ...rule.rule.technicalReviewerIds,
      ].includes(u)
    : false;
  const own = plan?.author_id === u && !liveSolo;
  const decided = currentVotes.some((x) => x.actor_id === u && x.eligible);
  const reason = !canReview
    ? "MISSING_CAPABILITY"
    : ruleSetByAuthor
      ? "RULE_SET_BY_AUTHOR"
      : !assigned
        ? "NOT_ASSIGNED"
        : own
          ? "OWN_PLAN"
          : !plan ||
              planInvalid ||
              plan.request_revision !== row.revision ||
              !(await payloadAvailable())
            ? "STALE_CONTEXT"
            : decided
              ? "ALREADY_DECIDED"
              : null;
  // Votes only: the reader may vote, and the decision still waits on reviewers. Their own vote
  // need not be the one that completes it (another role may already be met).
  const reviewQueue =
    !plan || row.cancelled_at
      ? null
      : decision.status === "approved" || decision.status === "rejected"
        ? "decided"
        : decision.status === "pending" && decision.waitingOn === "reviewers" && reason === null
          ? "needs_you"
          : "waiting_on_others";
  return {
    plans,
    plan,
    rules,
    rule,
    currentBasis,
    planInvalid,
    currentVotes,
    approval,
    decision,
    eligibility: { canDecide: reason === null, reason },
    reviewQueue,
  } as const;
}

export async function dto(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
  proofFor = acceptedTaskProof(c, s, p, u),
): Promise<E3RequestDto> {
  return requestView(c, store, s, p, id, u, proofFor, requestRow);
}
// The detail as this reader sees it, for the reads of one lock-free snapshot (API-S5-1): no row
// on this path is read FOR UPDATE, the gallery's proof included. Admission, the worker and every
// command read through dto() and its row lock.
const unlocked = unlockedRequestRow;
function unlockedView(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  return requestView(c, store, s, p, id, u, taskProof(c, s, p, u, unlocked), unlocked);
}
// UI-FLOW U4: the state a request's detail shows this reader, for the request list.
export async function listRequestState(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  const view = await unlockedView(c, store, s, p, id, u);
  return { state: view.state, decided: view.decided };
}
// TASK-KANBAN K1: the decision and the per-task eligibility a request's detail shows this reader,
// for the task board, so a card never disagrees with the detail about a reason.
export async function taskBoardReading(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  const view = await unlockedView(c, store, s, p, id, u);
  return { decision: view.decision?.status, taskEligibility: view.taskEligibility };
}
async function requestView(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
  proofFor: ReturnType<typeof acceptedTaskProof>,
  readRow: RequestRowReader,
): Promise<E3RequestDto> {
  const row = await readRow(c, p, id);
  const revs = (
    await c.query(
      "SELECT * FROM workflow_request_revisions WHERE request_id=$1 ORDER BY revision",
      [id],
    )
  ).rows;
  const rev = revs.find((x) => x.revision === row.revision);
  if (!rev) throw new WorkflowError("INTERNAL_ERROR");
  const payload = await availableSnapshot(c, store, p, rev);
  const project = await s.access.projectFor(c, u, p);
  const {
    plans,
    plan,
    rules,
    rule,
    currentBasis,
    planInvalid,
    currentVotes,
    approval,
    decision,
    eligibility: currentDecisionEligibility,
    reviewQueue,
  } = await decisionReading(
    c,
    p,
    row,
    u,
    project.capabilities.includes("project.review_plans"),
    async () => !!payload,
  );
  const questions = (
    await c.query(
      "SELECT DISTINCT ON(id) * FROM workflow_questions WHERE request_id=$1 ORDER BY id,revision DESC",
      [id],
    )
  ).rows;
  const qDtos = [];
  const blocks = [];
  for (const q of questions) {
    const a = (
      await c.query(
        "SELECT * FROM workflow_answers WHERE question_id=$1 AND question_revision=$2",
        [q.id, q.revision],
      )
    ).rows[0];
    const validHash = await questionHash(c, row, plan, rule, q);
    const valid = q.context_hash === validHash && !q.invalidated_at;
    const answered =
      !!a &&
      !a.invalidated_at &&
      a.context_hash === validHash &&
      (await authority(c, p, a.actor_id, "project.review_plans"));
    blocks.push({ taskKeys: q.task_keys, blocking: q.blocking, answered });
    const can = await authority(c, p, u, "project.review_plans");
    qDtos.push({
      id: q.id,
      revision: q.revision,
      text: q.text,
      recipient: await user(c, q.recipient_id),
      blocking: q.blocking,
      taskKeys: q.task_keys,
      contextHash: q.context_hash,
      answer: a
        ? {
            actor: await user(c, a.actor_id),
            text: a.text,
            contextHash: a.context_hash,
            createdAt: iso(a.created_at),
            invalidated: !answered,
          }
        : null,
      answerEligibility: {
        canAnswer: can && u === q.recipient_id && valid && !a,
        reason: !can
          ? "MISSING_CAPABILITY"
          : u !== q.recipient_id
            ? "NOT_ASSIGNED"
            : !valid
              ? "STALE_CONTEXT"
              : a
                ? "ALREADY_ANSWERED"
                : null,
      },
    });
  }
  const runs = (
    await c.query(
      // The profile columns are the Usage rule (usage.ts): the pinned profile, the revision's
      // phase, and whether the profile was qualified when the run was admitted.
      `SELECT run.*,(workflow_run_budget_position(run.id)).committed_cents::text AS budget_committed_cents,
         profile.profile_sha256 AS profile_sha256, profile.model AS profile_model,
         profile.effort AS profile_effort, revision.phase AS profile_phase,
         COALESCE(profile.qualified_at<=run.queued_at, false) AS profile_qualified
       FROM workflow_runs run
       LEFT JOIN workflow_plans revision
         ON revision.request_id=run.request_id AND revision.revision=run.plan_revision
       LEFT JOIN execution_profiles profile ON profile.profile_sha256=run.execution_profile_sha256
       WHERE run.request_id=$1 ORDER BY run.queued_at,run.id`,
      [id],
    )
  ).rows;
  const canManage = project.capabilities.includes("project.manage_workflow");
  const canAdmit = project.capabilities.includes("project.admit_recipe");
  const budget = planBudget(plan?.payload, runs);
  const taskEligibility = [];
  let shared: Awaited<ReturnType<typeof sharedBudgetProjection>> | undefined;
  let slotWait: Awaited<ReturnType<typeof executionSlotWait>> | null = null;
  const suspended = await suspendedTaskKeys(c, id);
  for (const task of plan?.payload.tasks ?? []) {
    const reasons = new Set<string>();
    if (suspended.has(task.key)) reasons.add("HANDOVER_REQUIRED");
    const budgetReason = taskBudgetBlockReason(budget, task, plan.revision, runs);
    if (budgetReason) reasons.add(budgetReason);
    if (!canAdmit) reasons.add("MISSING_CAPABILITY");
    if (row.cancelled_at) reasons.add("REQUEST_CANCELLED");
    if (approval === "rejected") reasons.add("DECISION_REJECTED");
    else if (decision.status === "pending" && decision.waitingOn !== "reviewers")
      reasons.add("NO_ELIGIBLE_REVIEWER");
    else if (approval !== "approved") reasons.add("DECISION_REQUIRED");
    if (plan.request_revision !== row.revision || planInvalid || !payload)
      reasons.add("CONTEXT_STALE");
    if (row.channel !== "application") reasons.add("CHANNEL_UNAVAILABLE");
    if (row.risk !== "low") reasons.add("RISK_BLOCKED");
    if (
      runs.some(
        (run) =>
          run.plan_revision === plan.revision &&
          run.task_key === task.key &&
          ["queued", "running"].includes(run.state),
      )
    )
      reasons.add("RUN_ACTIVE");
    if (
      questionBlocksTask(
        task.key,
        plan.payload.tasks.map(
          (t: { key: string; dependencies: { requestId: string; taskKey: string }[] }) => ({
            key: t.key,
            dependsOn: t.dependencies.filter((d) => d.requestId === id).map((d) => d.taskKey),
          }),
        ),
        blocks,
      )
    )
      reasons.add("QUESTION_BLOCKED");
    for (const d of task.dependencies) {
      if (
        (
          await c.query(
            "SELECT 1 FROM workflow_plan_invalidations WHERE request_id=$1 AND plan_revision=$2 LIMIT 1",
            [d.requestId, d.planRevision],
          )
        ).rowCount
      )
        reasons.add("DEPENDENCY_BLOCKED");
      if (d.milestone === "business_accepted") continue;
      const completed = await c.query(
        "SELECT 1 FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE r.project_id=$1 AND x.request_id=$2 AND x.plan_revision=$3 AND x.task_key=$4 AND x.state='simulated'",
        [p, d.requestId, d.planRevision, d.taskKey],
      );
      if (!completed.rowCount) reasons.add("DEPENDENCY_BLOCKED");
    }
    const dependencyHash = await businessDependencyHash(task.dependencies, proofFor);
    if (dependencyHash === undefined) reasons.add("DEPENDENCY_BLOCKED");
    // An otherwise admissible task shows the team-wide waits to every participant, whatever the
    // viewer's own rights (CRV-18), while earlier plan-level reasons keep precedence.
    const teamAdmissible = () => [...reasons].every((reason) => reason === "MISSING_CAPABILITY");
    if (teamAdmissible() && budget && task.maxCostEur != null) {
      if (shared === undefined) shared = await sharedBudgetProjection(c, p);
      const sharedReason = shared?.(Math.round(task.maxCostEur * 100));
      if (sharedReason) reasons.add(sharedReason);
    }
    // An unresolved run keeping the only free slot refuses admission until reconciled (CRV-19);
    // a live one makes the task wait for its end. Admission stays the authority on a race.
    if (teamAdmissible()) {
      if (slotWait === null) slotWait = await executionSlotWait(c);
      if (slotWait) reasons.add(slotWait);
    }
    const canAdmitTask = reasons.size === 0;
    taskEligibility.push({
      taskKey: task.key,
      planRevision: plan.revision,
      canAdmit: canAdmitTask,
      blockedReasons: [...reasons],
      // Admission ignores the busy wait (advice only), so it still binds the proof (SLOT-BUSY-07).
      ...([...reasons].every((reason) => reason === "EXECUTION_SLOT_BUSY") &&
        dependencyHash && { businessDependencyHash: dependencyHash }),
    });
  }
  const state = row.cancelled_at
    ? "cancelled"
    : runs.some((x) => x.state === "running")
      ? "running"
      : runs.some((x) => x.state === "queued")
        ? "queued"
        : runs.length > 0 && (await requestHasUnresolvedRun(c, p, id))
          ? "uncertain"
          : taskEligibility.some((x) => x.canAdmit)
            ? "ready"
            : !plan
              ? "planning"
              : "awaiting_decision";
  // D57: an approved plan the reader cannot start and a refused one both read awaiting_decision.
  const { status } = decision;
  const decided =
    state === "awaiting_decision" && (status === "approved" || status === "rejected")
      ? status
      : undefined;
  return E3RequestDtoSchema.parse({
    id,
    title: rev.title,
    author: await user(c, row.author_id),
    revision: row.revision,
    version: row.version,
    state,
    channel: row.channel,
    risk: row.risk,
    priority: row.priority,
    target: payload?.target ?? (await recordedTarget(c, id)),
    updatedAt: iso(row.updated_at),
    reviewQueue,
    ...(decided && { decided }),
    content: rev.content,
    packet: payload?.packet ?? null,
    packetAvailable: !!payload,
    plan: plan
      ? {
          revision: plan.revision,
          sha256: plan.sha256,
          payload: plan.payload,
          author: await user(c, plan.author_id),
          phase: plan.phase,
          ...(plan.iris_call_id && { draftedBy: "iris" as const }),
        }
      : null,
    decisionRule: rule ? { revision: rule.revision, rule: rule.rule } : null,
    approvalBasisHash: currentBasis,
    decisions: await Promise.all(
      currentVotes.map(async (v) => ({
        id: v.id,
        actor: await user(c, v.actor_id),
        choice: v.choice,
        comment: v.comment,
        basisHash: v.basis_hash,
        createdAt: iso(v.created_at),
        invalidated: !v.eligible,
        supersededByRule: await supersedingRule(c, v, rules, plans),
        // D17: the plan revision in force when the vote was cast was a solo decision.
        ...(plans.findLast((x) => x.created_at <= v.created_at)?.solo_decision && {
          solo: true as const,
        }),
      })),
    ),
    questions: qDtos,
    // E10 lot 4: an extra check's own run is read with its check, never as a task attempt.
    runs: runs.filter((run) => run.extra_check_id == null).map(runDto),
    // Only a task run suggests checks: a request without runs reads none, at no query's cost.
    extraChecks: runs.length > 0 ? await extraCheckDtos(c, id) : [],
    currentDecisionEligibility,
    decision,
    taskEligibility,
    ...(budget && { budget }),
    revisionHistory: revs.map((x) => ({ revision: x.revision, createdAt: iso(x.created_at) })),
    planHistory: plans.map((x) => ({
      revision: x.revision,
      sha256: x.sha256,
      createdAt: iso(x.created_at),
      ...(x.solo_decision && { solo: true as const }),
      ...(x.iris_call_id && { draftedBy: "iris" as const }),
    })),
    eligibility: {
      canAmend:
        (row.author_id === u && project.capabilities.includes("project.submit_requests")) ||
        canManage,
      canManage,
      canAdmit: taskEligibility.some((x) => x.canAdmit),
      blockedReasons: [...new Set(taskEligibility.flatMap((x) => x.blockedReasons))],
    },
  });
}
