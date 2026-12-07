import type { E3RequestDto, E3RolesResponse } from "@crewmunk/contracts";
import { type ReactNode, type RefObject, useId, useRef } from "react";
import { fmt, t } from "./i18n";
import { follow } from "./iris-navigation";
import {
  type Actor,
  type NextAction,
  type Step,
  type SubjectFacts,
  type TeamWait,
  effectiveRights,
  isTeamWait,
  nextAction,
  teamWaitReason,
} from "./next-action";
import type { WorkspaceArea } from "./workflow-workspace";

// A raw id is a technical value, so a member the reader cannot name stays unnamed.
const memberName = (actor: Actor, members: E3RolesResponse["assignments"]) =>
  actor.kind === "member"
    ? (actor.name ?? members.find((item) => item.user.id === actor.id)?.user.name)
    : undefined;

type Actionable =
  | "handoverAssign"
  | "handoverAccept"
  | "question"
  | "triage"
  | "planning"
  | "awaiting_decision"
  | "ready"
  | "failed"
  | "decisionStale";
const actionable = (step: Step): step is Actionable =>
  [
    "handoverAssign",
    "handoverAccept",
    "question",
    "triage",
    "planning",
    "awaiting_decision",
    "ready",
    "failed",
    "decisionStale",
  ].includes(step);

// The run whose state the step reads as; runs come oldest first, so the last one is current.
const runStates: Partial<Record<Step, E3RequestDto["runs"][number]["state"]>> = {
  queued: "queued",
  running: "running",
  effectUnknown: "uncertain",
  simulated: "simulated",
  completed: "completed",
  failed: "failed",
};

// A task with one of these runs on the current plan has been started; Work keeps its rerun.
const started = new Set(["queued", "running", "simulated", "completed"]);

/** The run or task a step is about, as the plan names it (UI-FLOW §2.3: "the first task"). */
function stepTask(step: Step, request: E3RequestDto | null) {
  if (!request) return undefined;
  const title = (key: string) =>
    request.plan?.payload.tasks.find((task) => task.key === key)?.title ?? key;
  const admissible = request.taskEligibility.filter((task) => task.canAdmit);
  // An approved plan the reader cannot start reads awaiting_decision (D57), as a team wait does:
  // both look for the finished request first: a request whose tasks all succeeded reads
  // finished whatever the slot or the reader's right; a failed task keeps the request open for
  // every reader.
  const approved = step === "awaiting_decision" && request.decided === "approved";
  const waiting = step === "teamWait" || approved;
  if (step === "ready" || step === "failed" || waiting) {
    // The server reads a request whose task ran as ready again: the step names the first task
    // not yet started, never a finished one (UI-FLOW review).
    const runsOf = (key: string) =>
      request.runs.filter(
        (item) => item.taskKey === key && item.planRevision === request.plan?.revision,
      );
    // A waiting request counts the tasks the wait or the missing right holds back; a task held
    // by its own reason (cost, budget, dependency) is not left to start.
    const keys = waiting
      ? request.taskEligibility
          .filter((task) =>
            task.blockedReasons.every(
              (reason) => reason === "MISSING_CAPABILITY" || isTeamWait(reason),
            ),
          )
          .map((task) => task.taskKey)
      : ((admissible.length
          ? admissible.map((task) => task.taskKey)
          : request.plan?.payload.tasks.map((task) => task.key)) ?? []);
    // A last run of unknown outcome may have had its effect: its task comes after the others.
    const unknown = (key: string) => runsOf(key).at(-1)?.state === "uncertain";
    const open = keys
      .filter((key) => !runsOf(key).some((item) => started.has(item.state)))
      .sort((a, b) => Number(unknown(a)) - Number(unknown(b)));
    const [key] = open;
    // A team wait only replaces a finished request's result while a task is still to start; a
    // last run of unknown outcome is still checked first, for a reader without the right too.
    if (key !== undefined && (step === "teamWait" || (approved && unknown(key))))
      return { key, title: title(key), admissible, check: unknown(key) || undefined };
    if (key !== undefined && !waiting) {
      const run = runsOf(key).at(-1);
      const check = run?.state === "uncertain";
      // Only tasks that never ran count as the others ready to start.
      const others = open.filter((other) => other !== key && runsOf(other).length === 0).length;
      const again = run?.state === "failed" || check;
      return { key, title: title(key), admissible, run, again, check, others };
    }
    const done =
      key === undefined
        ? request.runs.findLast(
            (item) =>
              item.planRevision === request.plan?.revision &&
              (item.state === "simulated" || item.state === "completed"),
          )
        : undefined;
    if (done)
      return {
        key: done.taskKey,
        title: title(done.taskKey),
        admissible,
        run: done,
        finished: done.state === "completed" ? ("completed" as const) : ("simulated" as const),
      };
  }
  const run = request.runs.findLast((item) => item.state === runStates[step]);
  const key = run?.taskKey ?? admissible[0]?.taskKey ?? request.plan?.payload.tasks[0]?.key;
  return key === undefined ? undefined : { key, title: title(key), admissible, run };
}

/**
 * The state the step card reads, when it differs from the detail's: the finished run's state when
 * no admissible task is left to start, or the outcome a relaunch follows. Undefined otherwise.
 */
export function stepState(facts: SubjectFacts): E3RequestDto["state"] | undefined {
  const { step } = nextAction(facts);
  if (step === "simulated" || step === "completed") return step;
  const task = stepTask(step, facts.lost ? null : facts.request);
  if (task?.finished) return task.finished;
  if (task?.check) return "uncertain";
  if (task?.again) return "failed";
  return undefined;
}

/** The step as one sentence that names who acts; a state with no actor reads as a state. */
function sentence(
  { step, actor }: NextAction,
  members: E3RolesResponse["assignments"],
  params: { task: string; version: number },
  wait: TeamWait | undefined,
) {
  // The plan is approved: the sentence is the reason the team wait gives.
  if (step === "teamWait") {
    if (wait === "EXECUTION_SLOT_BUSY" && params.task) return t("step.waitBusy", params);
    return wait ? t(`block.${wait}`) : t("next.unknown", params);
  }
  if (!actionable(step)) return t(`next.${step}`, params);
  if (actor.kind === "you") return t(`next.you.${step}`, params);
  const name = memberName(actor, members);
  if (name && (step === "question" || step === "handoverAssign" || step === "handoverAccept"))
    return t(`next.member.${step}`, { ...params, name });
  return t(`next.other.${step}`, params);
}

export type StepAction =
  | { kind: "launch"; taskKey: string }
  | { kind: "cancel"; runId: string }
  | { kind: "open"; form: "triage" | "plan" }
  | { kind: "answer"; questionId: string };

/**
 * The step card of the open request (UI-FLOW U3): one sentence from server facts, at most one
 * accent action that acts in place, a line of consequence, then « Détails ». Every line comes from
 * server facts, never from roles; the server checks each command again.
 */
export function SubjectStatus({
  facts,
  members,
  area = "requests",
  busy = false,
  formOpen = false,
  decision,
  workHref,
  reviewHref,
  onFollow,
  onAct,
  focusRef,
}: {
  facts: SubjectFacts;
  members: E3RolesResponse["assignments"];
  area?: WorkspaceArea;
  busy?: boolean;
  /** The plan editor is open: its save button takes the accent, so the step offers none. */
  formOpen?: boolean;
  /** The plan decision card, which is the step while a plan awaits a decision; null when the
   * pane already shows it. */
  decision?: ReactNode;
  /** The request in Work, where each task keeps its own card. */
  workHref?: string | undefined;
  /** The request in Revue, where a question is answered. */
  reviewHref?: string | undefined;
  /** Opens the request in another area in place, like the rail; without it the link reloads. */
  onFollow?: ((area: "work" | "review") => void) | undefined;
  onAct?: (action: StepAction) => void;
  /** Receives the step's sentence (or its heading beside a decision card), the stable place
   * focus returns to when the control that had it goes away. */
  focusRef?: RefObject<HTMLElement | null>;
}) {
  const next = nextAction(facts);
  const request = facts.lost ? null : facts.request;
  const rights = request ? effectiveRights(request, facts.capabilities) : [];
  const heading = useId();
  const own = useRef<HTMLElement | null>(null);
  const step = focusRef ?? own;
  const keep = (node: HTMLElement | null) => {
    step.current = node;
  };
  // A started or cancelled run replaces the button that was pressed: focus stays on the step.
  const act = (action: StepAction) => {
    onAct?.(action);
    if (action.kind === "launch" || action.kind === "cancel") step.current?.focus();
  };
  const task = stepTask(next.step, request);
  const planned = request?.plan?.payload.tasks.find((item) => item.key === task?.key);
  const current = next.freshness === "current" && !next.conflict;
  const button = (label: string, action: StepAction) => (
    <button type="button" className="button primary" disabled={busy} onClick={() => act(action)}>
      {label}
    </button>
  );
  // Work shows a card per task with its own launch; forms live where they are filled in.
  const launch =
    next.command &&
    area !== "work" &&
    (next.step === "ready" || next.step === "failed") &&
    !!request?.approvalBasisHash &&
    !task?.finished &&
    task?.admissible.some((item) => item.taskKey === task.key);
  const question =
    next.step === "question"
      ? request?.questions.find((q) => q.blocking && (!q.answer || q.answer.invalidated))
      : undefined;
  let action: ReactNode = null;
  if (!formOpen) {
    if (launch && task)
      action = button(
        t(task.again ? "presentation.relaunch" : "presentation.admit", {
          title: task.title,
        }),
        { kind: "launch", taskKey: task.key },
      );
    else if (next.command && area === "requests" && next.step === "triage")
      action = button(t("step.action.triage"), { kind: "open", form: "triage" });
    else if (
      next.command &&
      area === "requests" &&
      (next.step === "planning" || next.step === "decisionStale")
    )
      action = button(t(next.step === "planning" ? "step.action.plan" : "step.action.update"), {
        kind: "open",
        form: "plan",
      });
    else if (next.command && area === "review" && question)
      action = button(t("step.action.answer"), { kind: "answer", questionId: question.id });
  }
  // Who may cancel stops a queued or running task from here; Work has the run's own card.
  const cancel =
    current &&
    area !== "work" &&
    (next.step === "queued" || next.step === "running") &&
    task?.run &&
    facts.capabilities.includes("project.admit_recipe") ? (
      <button
        type="button"
        className="button text-button"
        disabled={busy}
        aria-label={t("presentation.cancelTask", { task: task.title })}
        onClick={() => task.run && act({ kind: "cancel", runId: task.run.id })}
      >
        {t("presentation.cancelRun")}
      </button>
    ) : null;
  // In-app, like the rail: the open request stays loaded; a modified click opens a new tab.
  const link = (to: "work" | "review", href: string, label: string) => (
    <a href={href} onClick={onFollow && ((event) => follow(event, () => onFollow(to)))}>
      {label}
    </a>
  );
  // While the plan editor is open, the plan it edits is not yet the one to start.
  const others = launch && !formOpen && task?.others ? task.others : 0;
  const lines = [
    launch && planned?.maxCostEur != null && t("step.cost", { cost: fmt.eur(planned.maxCostEur) }),
    others > 0 &&
      (workHref
        ? link("work", workHref, t("step.moreTasks", { count: others }))
        : t("step.moreTasks", { count: others })),
    area !== "work" &&
      workHref &&
      (next.step === "simulated" || next.step === "completed" || task?.finished) &&
      link("work", workHref, t("step.action.view")),
    // A question is answered in Revue; the step points there from the other areas.
    next.command &&
      area !== "review" &&
      question &&
      reviewHref &&
      link("review", reviewHref, t("step.action.answerInReview")),
  ].filter(Boolean);
  const shownDecision =
    next.step === "awaiting_decision" && decision !== undefined && !task?.finished && !task?.check;
  // Always rendered, so a change of freshness or conflict is announced.
  const live = (
    <output>
      {next.freshness !== "current" && <p className="status">{t(`subject.${next.freshness}`)}</p>}
      {next.conflict && <p className="status">{t("subject.conflict")}</p>}
    </output>
  );
  // Review shows the decision card itself, first (§2.2): no empty step card above it.
  if (shownDecision && decision === null) return live;
  return (
    <section className="work-card subject-status" aria-labelledby={heading}>
      <h3 id={heading} className="sr-only" tabIndex={-1} ref={shownDecision ? keep : undefined}>
        {request ? t("subject.titleOf", { title: request.title }) : t("subject.title")}
      </h3>
      {shownDecision ? (
        decision
      ) : (
        <p className="decision-lead" tabIndex={-1} ref={keep}>
          {task?.check
            ? t("step.checkFirst", { task: task.title })
            : sentence(
                { ...next, step: task?.finished ?? (task?.again ? "failed" : next.step) },
                members,
                {
                  task: task?.title ?? request?.title ?? "",
                  version: request?.plan?.revision ?? 0,
                },
                // The wait of the task the sentence names, not the first one of any task.
                request
                  ? (request.taskEligibility
                      .find((item) => item.taskKey === task?.key)
                      ?.blockedReasons.find(isTeamWait) ?? teamWaitReason(request))
                  : undefined,
              )}
        </p>
      )}
      {!shownDecision && (action || cancel) && (
        <div className="decision-actions">
          {action}
          {cancel}
        </div>
      )}
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines are fixed for one render.
        <p className="decision-next" key={index}>
          {line}
        </p>
      ))}
      {request && (
        <details className="decision-proof">
          <summary aria-label={t("subject.detailsLabel")}>{t("subject.details")}</summary>
          <dl>
            {/* UI-FLOW §5: the revision left the request's head and rows for this disclosure. */}
            <dt>{t("subject.revision")}</dt>
            <dd>{fmt.number(request.revision)}</dd>
            <dt>{t("subject.version")}</dt>
            <dd>{fmt.number(request.version)}</dd>
            <dt>{t("subject.digest")}</dt>
            <dd>
              {request.plan ? (
                <code title={request.plan.sha256}>{request.plan.sha256.slice(0, 12)}</code>
              ) : (
                t("subject.noPlan")
              )}
            </dd>
            <dt>{t("subject.boundary")}</dt>
            <dd>{t(request.packet ? "subject.sharedPacket" : "subject.shared")}</dd>
            <dt>{t("subject.rights")}</dt>
            <dd>
              {rights.length
                ? fmt.list(rights.map((right) => t(`right.${right}`)))
                : t("subject.noRights")}
            </dd>
          </dl>
        </details>
      )}
      {live}
    </section>
  );
}
