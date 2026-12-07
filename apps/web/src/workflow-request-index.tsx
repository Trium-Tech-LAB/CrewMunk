import { E3RequestStateSchema, type E3RequestSummaryDto } from "@crewmunk/contracts";
import { t } from "./i18n";
import { IrisIcon, type IrisIconName } from "./iris-navigation";
import { requestStateLabel } from "./workflow-labels";

export type RequestView = "list" | "kanban";

// The state's icon repeats its text and colour, so a row never relies on colour alone.
export const stateIcons = {
  triage: "dot",
  planning: "dot",
  awaiting_decision: "clock",
  // UI-FLOW U4: ready is a step to take, not a result, so it no longer looks like simulated.
  ready: "arrow",
  queued: "clock",
  running: "working",
  simulated: "check",
  completed: "check",
  failed: "alert",
  cancelled: "cross",
  uncertain: "question",
} satisfies Record<E3RequestSummaryDto["state"], IrisIconName>;

// Review's order (API-S5-1); the server places each request for its reader.
const queues = ["needs_you", "waiting_on_others", "decided"] as const;
const queued = (requests: E3RequestSummaryDto[]) =>
  requests.every((request) => request.reviewQueue !== undefined);

/** How many decisions wait on the reader; undefined when the server did not say. */
export function needsYouCount(requests: E3RequestSummaryDto[]) {
  return queued(requests)
    ? requests.filter((request) => request.reviewQueue === "needs_you").length
    : undefined;
}

type Props = {
  requests: E3RequestSummaryDto[];
  selectedId: string | undefined;
  busy: boolean;
  view: RequestView;
  /**
   * The area that shows the list: each one heads it with its own name (S6 follow-up). Work shows
   * the task board instead (TASK-KANBAN K2, D61 point 1).
   */
  area?: "requests" | "review";
  /** The Review area: the server's queues in order, when it gave them. */
  review?: boolean;
  onViewChange?: (view: RequestView) => void;
  onSelect: (id: string) => void;
};

export function WorkflowRequestIndex({
  requests,
  selectedId,
  busy,
  view,
  area = "requests",
  review = false,
  onViewChange,
  onSelect,
}: Props) {
  const requestList = (items: E3RequestSummaryDto[]) => (
    <ul className="workflow-request-list">
      {items.map((request) => (
        <li key={request.id}>
          <button
            className="workflow-request-link"
            type="button"
            disabled={busy}
            aria-current={selectedId === request.id ? "page" : undefined}
            onClick={() => onSelect(request.id)}
          >
            <strong>{request.title}</strong>
            <span className="workflow-request-row-meta">
              <span className="workflow-request-status" data-state={request.state}>
                <IrisIcon name={stateIcons[request.state]} />
                {requestStateLabel(request.state, request.decided)}
              </span>
            </span>
            <small>{request.author.name}</small>
          </button>
        </li>
      ))}
    </ul>
  );
  // A request with no plan to decide (or cancelled) is not a Review subject.
  const grouped = review && queued(requests);
  const columns = grouped
    ? queues.map((queue) => ({
        key: queue,
        name: t(`index.queue.${queue}`),
        items: requests.filter((request) => request.reviewQueue === queue),
      }))
    : undefined;
  const shown = columns ? columns.flatMap((column) => column.items) : requests;

  return (
    <nav className="workflow-board" aria-label={t("index.label")}>
      <header className="workflow-board-heading">
        {/* UI-FLOW §5: the area's title says it; the list keeps its name for screen readers. */}
        <h2 className="sr-only">{t(`index.title.${area}`)}</h2>
        {shown.length > 0 && <span>{t("index.count", { count: shown.length })}</span>}
        {onViewChange && !columns && (
          <fieldset className="workflow-request-views">
            <legend className="sr-only">{t("index.views")}</legend>
            <div className="button-row">
              <button
                className="button secondary"
                type="button"
                aria-pressed={view === "list"}
                onClick={() => onViewChange("list")}
              >
                {t("index.list")}
              </button>
              <button
                className="button secondary"
                type="button"
                aria-pressed={view === "kanban"}
                onClick={() => onViewChange("kanban")}
              >
                {t("index.kanban")}
              </button>
            </div>
          </fieldset>
        )}
      </header>
      {requests.length === 0 ? (
        <p className="workflow-board-empty">{t("index.empty")}</p>
      ) : columns && shown.length === 0 ? (
        <p className="workflow-board-empty">{t("index.queue.empty")}</p>
      ) : columns ? (
        <div className="workflow-kanban">
          {columns.map(({ key, name, items }) =>
            items.length === 0 ? null : (
              <section
                key={key}
                className="workflow-kanban-column"
                aria-label={name}
                data-queue={key}
              >
                <h3>{name}</h3>
                <span className="workflow-column-count big-number">{items.length}</span>
                {requestList(items)}
              </section>
            ),
          )}
        </div>
      ) : view === "kanban" ? (
        <div className="workflow-kanban">
          {E3RequestStateSchema.options.map((state) => {
            const items = requests.filter((request) => request.state === state);
            if (items.length === 0) return null;
            return (
              <section
                key={state}
                className="workflow-kanban-column"
                aria-label={requestStateLabel(state)}
                data-state={state}
              >
                <h3>{requestStateLabel(state)}</h3>
                <span className="workflow-column-count">{items.length}</span>
                {requestList(items)}
              </section>
            );
          })}
        </div>
      ) : (
        requestList(requests)
      )}
    </nav>
  );
}
