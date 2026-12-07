import type {
  E3AdmissionBlockReason,
  E3RequestDto,
  E3RequestSummaryDto,
  E3TaskBoardResponse,
} from "@crewmunk/contracts";
import { type FocusEvent, type ReactNode, useId, useLayoutEffect, useRef } from "react";
import { fmt, t } from "./i18n";
import { IrisIcon, follow } from "./iris-navigation";
import { blockLabel, requestStateLabel } from "./workflow-labels";
import { stateIcons } from "./workflow-request-index";

export type BoardTask = E3TaskBoardResponse["tasks"][number];
/** The open « Lancer » confirmation: the request detail read for it, and its task. */
export type BoardLaunch = { request: E3RequestDto; taskKey: string };
type Ref = Pick<BoardTask, "requestId" | "taskKey">;
export const cardKey = (task: Ref) => `${task.requestId}/${task.taskKey}`;
/** A card's id names its request and task, never its column, so focus can follow it. */
export const cardId = (task: Ref) => `task-${task.requestId}-${task.taskKey}`;
export const boardHeadingId = "task-board-heading";

// The owner's order (D61), each with its existing group name.
const columns = [
  ["to_start", "ready"],
  ["in_progress", "active"],
  ["blocked", "blocked"],
  ["done", "done"],
] as const;
const doneShown = 10;
// §2.4: the first reason that applies, in this order. The reader's own missing right, a run
// already active and a cancelled request never show on a card.
const reasons: [E3AdmissionBlockReason, () => string][] = [
  ["DECISION_REJECTED", () => t("state.refused")],
  ["DECISION_REQUIRED", () => t("state.awaiting_decision")],
  ["NO_ELIGIBLE_REVIEWER", () => t("state.awaiting_decision")],
  ["PLAN_UNAPPROVED", () => t("state.awaiting_decision")],
  ["CONTEXT_STALE", () => blockLabel("CONTEXT_STALE")],
  ["CHANNEL_UNAVAILABLE", () => blockLabel("CHANNEL_UNAVAILABLE")],
  ["RISK_BLOCKED", () => t("board.reason.RISK_BLOCKED")],
  ["HANDOVER_REQUIRED", () => t("board.reason.HANDOVER_REQUIRED")],
  ["QUESTION_BLOCKED", () => t("board.reason.QUESTION_BLOCKED")],
  ["DEPENDENCY_BLOCKED", () => t("board.reason.DEPENDENCY_BLOCKED")],
  ["COST_UNKNOWN", () => t("board.reason.COST_UNKNOWN")],
  ["BUDGET_EXHAUSTED", () => t("board.reason.BUDGET_EXHAUSTED")],
  ["SHARED_BUDGET_EXHAUSTED", () => t("board.reason.BUDGET_EXHAUSTED")],
  ["SHARED_BUDGET_FROZEN", () => t("board.reason.SHARED_BUDGET_FROZEN")],
  ["EXECUTION_SLOT_HELD", () => t("board.reason.EXECUTION_SLOT_HELD")],
  ["EXECUTION_SLOT_BUSY", () => t("board.reason.EXECUTION_SLOT_BUSY")],
];
// The run states a card names in its column; a running or completed task needs no line.
const runLines: Partial<Record<BoardTask["column"], BoardTask["runState"][]>> = {
  to_start: ["failed", "cancelled"],
  in_progress: ["queued"],
  done: ["simulated"],
};

/** The card's one status line, or none when the column says it all (§2.1 rule 3). */
function statusLine(task: BoardTask, tasks: BoardTask[]): ReactNode {
  const pill = (state: NonNullable<BoardTask["runState"]>, label: string) => (
    <span className="workflow-request-status" data-state={state}>
      <IrisIcon name={stateIcons[state]} />
      {label}
    </span>
  );
  // D61 point 4: a run of unknown outcome blocks its task until someone checks it.
  if (task.column === "blocked" && task.runState === "uncertain")
    return pill("uncertain", t("board.uncertain"));
  if (task.runState && runLines[task.column]?.includes(task.runState))
    return pill(task.runState, requestStateLabel(task.runState));
  if (task.column !== "blocked") return null;
  const reason = reasons.find(([code]) => task.blockedReasons.includes(code));
  if (!reason) return null;
  const [only] = task.dependsOn;
  const target =
    reason[0] === "DEPENDENCY_BLOCKED" && task.dependsOn.length === 1 && only
      ? tasks.find((x) => cardKey(x) === cardKey(only))
      : undefined;
  return <span>{target ? t("board.reason.dependency", { task: target.title }) : reason[1]()}</span>;
}

type Props = {
  /** The server's cards; undefined until the first read. */
  tasks: BoardTask[] | undefined;
  /** The request list the workspace holds: plans awaiting approval are counted from it. */
  requests: E3RequestSummaryDto[];
  reviewHref: string;
  /** Opens Review in place, like the rail; without it the link reloads. */
  onReview?: (() => void) | undefined;
  busy: boolean;
  /** The card of the open request's chosen task. */
  current?: string | undefined;
  /** The request open beside the board: it launches from its own task cards. */
  openRequestId?: string | undefined;
  launch?: BoardLaunch | undefined;
  /** Admission waits for a fresh snapshot, as the request pane's buttons do. */
  admissionBlocked?: boolean;
  onSelect: (task: BoardTask) => void;
  /** « Lancer »: reads the request detail and opens (or closes) the confirmation. */
  onLaunch: (task: BoardTask) => void;
  /** The confirmation's button: the existing admit, from the detail read for it. */
  onConfirm: () => void;
};

/**
 * TASK-KANBAN K2 (D60, D61): Work's board of plan tasks. The server places each card; a card is
 * one button that opens its request. « Lancer » on a ready card the reader may launch reads the
 * request, then shows the step card's own launch: its button and cost line.
 */
export function WorkflowTaskBoard({
  tasks,
  requests,
  reviewHref,
  onReview,
  busy,
  current,
  openRequestId,
  launch,
  admissionBlocked = false,
  onSelect,
  onLaunch,
  onConfirm,
}: Props) {
  const all = tasks ?? [];
  const pending = requests.filter(
    (request) => request.reviewQueue === "needs_you" || request.reviewQueue === "waiting_on_others",
  ).length;
  const costId = useId();
  const confirmButton = useRef<HTMLButtonElement>(null);
  // The board control the focus was last in, by id, and its card's id.
  const focused = useRef<{ id: string; card: string } | undefined>(undefined);
  useLayoutEffect(() => {
    const last = focused.current;
    const active = document.activeElement;
    if (!last || (active && active !== document.body)) return;
    // Lost to a render: a card that moved column is a new node, a control was disabled for a
    // read, or the confirmation closed. The focus goes back to it, or to its card (§2.6).
    (document.getElementById(last.id) ?? document.getElementById(last.card))?.focus();
  });
  const opened = launch ? cardKey({ requestId: launch.request.id, taskKey: launch.taskKey }) : "";
  useLayoutEffect(() => {
    if (opened) confirmButton.current?.focus();
  }, [opened]);
  const track = (task: BoardTask) => ({
    onFocus: (event: FocusEvent<HTMLElement>) => {
      focused.current = { id: event.currentTarget.id, card: cardId(task) };
    },
    // Moved elsewhere on purpose; a control disabled or removed by a render keeps its claim.
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const node = event.currentTarget as HTMLButtonElement;
      if (event.relatedTarget || (node.isConnected && !node.disabled)) focused.current = undefined;
    },
  });

  const confirmation = (task: BoardTask) => {
    if (!launch) return null;
    const { request } = launch;
    const eligibility = request.taskEligibility.find((x) => x.taskKey === task.taskKey);
    const planned = request.plan?.payload.tasks.find((x) => x.key === task.taskKey);
    // The same reading as the request pane's task card: the detail decides, not the board.
    const ready =
      !admissionBlocked && !!eligibility?.canAdmit && !!request.approvalBasisHash && !!request.plan;
    const cost = planned?.maxCostEur;
    return (
      <div className="workflow-card-launch">
        {ready ? (
          <>
            {cost != null && <p id={costId}>{t("step.cost", { cost: fmt.eur(cost) })}</p>}
            <button
              ref={confirmButton}
              id={`${cardId(task)}-confirm`}
              className="button primary"
              type="button"
              disabled={busy}
              aria-describedby={cost != null ? costId : undefined}
              onClick={onConfirm}
              {...track(task)}
            >
              {t(task.runState === "failed" ? "presentation.relaunch" : "presentation.admit", {
                title: task.title,
              })}
            </button>
          </>
        ) : (
          <p>{t("runs.task.blocked", { task: task.title })}</p>
        )}
      </div>
    );
  };

  const list = (items: BoardTask[]) => (
    <ul className="workflow-request-list">
      {items.map((task) => {
        const key = cardKey(task);
        // K2 review: the open request's task cards in the pane already offer its launch, so its
        // board cards do not: one accent button at a time (UI-FLOW rule 2), one « Lancer « … » ».
        const launchable =
          task.column === "to_start" && task.canAdmit && task.requestId !== openRequestId;
        const open = launchable && opened === key;
        return (
          <li key={key}>
            <button
              id={cardId(task)}
              className="workflow-request-link"
              type="button"
              disabled={busy}
              aria-current={current === key ? "true" : undefined}
              onClick={() => onSelect(task)}
              {...track(task)}
            >
              <strong>{task.title}</strong>
              <small>{task.requestTitle}</small>
              {statusLine(task, all)}
            </button>
            {launchable && (
              <button
                id={`${cardId(task)}-launch`}
                className="button text-button"
                type="button"
                disabled={busy}
                // Its name says which task, in the pane's words; the visible word starts it.
                aria-label={t("presentation.admit", { title: task.title })}
                aria-expanded={open}
                aria-describedby={cardId(task)}
                onClick={() => onLaunch(task)}
                {...track(task)}
              >
                {t("board.launch")}
              </button>
            )}
            {open && confirmation(task)}
          </li>
        );
      })}
    </ul>
  );

  return (
    <nav className="workflow-board workflow-task-board" aria-label={t("board.label")}>
      <header className="workflow-board-heading">
        {/* Kept for screen readers (e3.spec.ts); « Fermer » returns here when the card is gone. */}
        <h2 className="sr-only" id={boardHeadingId} tabIndex={-1}>
          {t("index.title.work")}
        </h2>
        {all.length > 0 && <span>{t("board.count", { count: all.length })}</span>}
      </header>
      {/* D61 point 2: plans awaiting approval are Review's work, one line away. */}
      {pending > 0 && (
        <p className="workflow-board-pending">
          <a href={reviewHref} onClick={onReview && ((event) => follow(event, onReview))}>
            {t("board.pending", { count: pending })}
          </a>
        </p>
      )}
      {tasks &&
        (all.length === 0 ? (
          <p className="workflow-board-empty">{t("index.group.empty")}</p>
        ) : (
          <div className="workflow-kanban">
            {columns.map(([column, group]) => {
              const items = all.filter((task) => task.column === column);
              // « Terminées »: the most recently finished first (ISO times sort as text); the
              // server's order breaks ties. Its ten first show, the others wait behind « n autres ».
              const at = (task: BoardTask) => task.finishedAt ?? "";
              if (column === "done")
                items.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
              const shown = column === "done" ? doneShown : items.length;
              const name = t(`index.group.${group}`);
              return (
                <section
                  key={column}
                  className="workflow-kanban-column"
                  aria-label={name}
                  data-group={column}
                >
                  <h3>{name}</h3>
                  <span className="workflow-column-count big-number">
                    <span aria-hidden="true">{items.length}</span>
                    <span className="sr-only">{t("board.count", { count: items.length })}</span>
                  </span>
                  {list(items.slice(0, shown))}
                  {items.length > shown && (
                    <details className="workflow-board-more">
                      <summary>{t("board.more", { count: items.length - shown })}</summary>
                      {list(items.slice(shown))}
                    </details>
                  )}
                </section>
              );
            })}
          </div>
        ))}
    </nav>
  );
}
