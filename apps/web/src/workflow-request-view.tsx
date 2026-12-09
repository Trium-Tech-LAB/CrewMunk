import {
  type E3ConfigResponse,
  type E3PlanRevisionDto,
  type E3RequestDto,
  type E3RequestRevisionDto,
  type E3RequestSummaryDto,
  E3RevisionBodySchema,
  type E3RolesResponse,
  type E3TriageBody,
  isE6DocumentChannel,
} from "@crewmunk/contracts";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import { fmt, t } from "./i18n";
import type { SubjectFacts } from "./next-action";
import { type StepAction, SubjectStatus, stepState } from "./subject-status";
import { WorkflowDecisionPanel, type WorkflowMutation } from "./workflow-decision-panel";
import { planActionLabels, requestStateLabel } from "./workflow-labels";
import { WorkflowPlanEditor } from "./workflow-plan-editor";
import type { PlanReferenceSource } from "./workflow-plan-references";
import { WorkflowRunPanel, WorkflowScreenTarget } from "./workflow-presentation";
import { suggestRequestChannel } from "./workflow-triage";
import { commandKey, editorReducer, initialEditor } from "./workflow-values";
import type { WorkspaceArea } from "./workflow-workspace";
type TriageValues = Pick<E3TriageBody, "channel" | "risk" | "priority">;
const channelLabel = (channel: TriageValues["channel"]) => t(`request.channel.${channel}`);
const riskLabel = (risk: TriageValues["risk"]) => t(`request.risk.${risk}`);
type Props = {
  /** Which part of the request this area shows (P4 S6); the header is common to all three. */
  area: WorkspaceArea;
  detail: E3RequestDto;
  /** The server facts of the step card (UI-FLOW U3); their request is `detail`. */
  facts: SubjectFacts;
  /** This request in Work, where each task keeps its own card. */
  workHref?: string | undefined;
  /** This request in Revue, where a question is answered. */
  reviewHref?: string | undefined;
  /** Opens this request in another area in place. */
  onFollow?: ((area: "work" | "review") => void) | undefined;
  requests: E3RequestSummaryDto[];
  members: E3RolesResponse["assignments"];
  config: E3ConfigResponse;
  busy: boolean;
  planActionsBlocked: boolean;
  onAction: WorkflowMutation;
  readRequest: (id: string) => Promise<E3RequestDto | undefined>;
  references?: PlanReferenceSource;
  onRun: (action: "admit" | "cancel", id: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onHistory: (kind: "revision" | "plan", revision: number) => Promise<void>;
  history: E3RequestRevisionDto | E3PlanRevisionDto | null;
  candidate?: ReactNode;
  gitCorrection?: ReactNode;
  deliverable?: ReactNode;
  handovers?: ReactNode;
  codeChanges: ReactNode;
  identityId?: string | undefined;
  planOutcome?: "recorded" | "unknown" | undefined;
  /** TASK-KANBAN K2, Travail only: closes the request and gives the board its width back. */
  onClose?: (() => void) | undefined;
};
export function WorkflowRequestView({
  area,
  detail,
  facts,
  workHref,
  reviewHref,
  onFollow,
  requests,
  members,
  config,
  busy,
  planActionsBlocked,
  onAction,
  readRequest,
  references,
  onRun,
  onRefresh,
  onHistory,
  history,
  candidate,
  gitCorrection,
  deliverable,
  handovers,
  codeChanges,
  identityId,
  planOutcome,
  onClose,
}: Props) {
  const [editor, dispatch] = useReducer(
    editorReducer,
    initialEditor(detail.version, { title: detail.title, ...detail.content }),
  );
  const [triageDraft, setTriageDraft] = useState<{
    basisVersion: number;
    changes: Partial<TriageValues>;
  }>();
  const triage: TriageValues = {
    channel: detail.channel,
    risk: detail.risk,
    priority: detail.priority,
    ...triageDraft?.changes,
  };
  const triageVersion = triageDraft?.basisVersion ?? detail.version;
  const triageConflict = triageVersion !== detail.version;
  const triageChannel = useRef<HTMLSelectElement>(null);
  const triageBox = useRef<HTMLDetailsElement>(null);
  const moreBox = useRef<HTMLDetailsElement>(null);
  const [planOpen, setPlanOpen] = useState(false);
  const step = useRef<HTMLElement | null>(null);
  const planWasOpen = useRef(planOpen);
  useEffect(() => {
    const closed = planWasOpen.current && !planOpen;
    planWasOpen.current = planOpen;
    // A first plan has no « Modifier le plan » to return to: focus goes back to the step card.
    if (closed && !detail.plan) step.current?.focus();
  }, [planOpen, detail.plan]);
  const suggestionId = useId();
  const suggestion =
    detail.eligibility.canManage && detail.channel === "triage" && detail.state !== "cancelled"
      ? suggestRequestChannel(detail)
      : undefined;
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    dispatch({
      type: "server",
      version: detail.version,
      values: { title: detail.title, ...detail.content },
    });
  }, [detail]);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const change = (
    field: "title" | "objective" | "result" | "criteria" | "impacts",
    value: string,
  ) =>
    dispatch({
      type: "change",
      values: { ...editor.values, [field]: field === "criteria" ? value.split(/\r?\n/) : value },
    });
  async function amend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = editor.values;
    const body = {
      expectedVersion: editor.basisVersion,
      ...submitted,
      criteria: submitted.criteria.filter((x) => x.trim()),
    };
    const changed = await onAction(t("request.saving"), (client) =>
      client.amend(
        detail.id,
        E3RevisionBodySchema.parse({
          ...body,
          requestKey: commandKey(keys.current, "amend", body),
        }),
      ),
    );
    if (changed)
      dispatch({
        type: "accepted",
        version: changed.version,
        values: { title: changed.title, ...changed.content },
        submitted,
      });
  }
  function changeTriage(changes: Partial<TriageValues>) {
    setTriageDraft((draft) => ({
      basisVersion: draft?.basisVersion ?? detail.version,
      changes: { ...draft?.changes, ...changes },
    }));
  }
  async function saveTriage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || triageConflict) return;
    const body = { expectedVersion: triageVersion, ...triage };
    const saved = await onAction(t("request.savingTriage"), (client) =>
      client.triage(detail.id, { ...body, requestKey: commandKey(keys.current, "triage", body) }),
    );
    if (saved) setTriageDraft((draft) => (draft === triageDraft ? undefined : draft));
  }
  /** The step card's action, done in place (UI-FLOW §2.1 rule 2). */
  function act(action: StepAction) {
    if (action.kind === "launch") void onRun("admit", action.taskKey);
    else if (action.kind === "cancel") void onRun("cancel", action.runId);
    else if (action.kind === "answer")
      document.getElementById(`answer-${action.questionId}`)?.focus();
    else if (action.form === "plan") setPlanOpen(true);
    else if (moreBox.current && triageBox.current) {
      // Qualification sits in the request's one « Détails » (UI-FLOW §2.2).
      moreBox.current.open = true;
      triageBox.current.open = true;
      triageChannel.current?.focus();
    }
  }
  const decisionPanel = (cardOnly: boolean) => (
    <WorkflowDecisionPanel
      detail={detail}
      members={members}
      busy={busy}
      planActionsBlocked={planActionsBlocked}
      identityId={identityId}
      commandOutcome={planOutcome}
      cardOnly={cardOnly}
      onAction={onAction}
      projectId={references?.projectId}
      requests={requests}
    />
  );
  // shortcut: the list keeps a request's stored finished state (simulated, completed, failed) and
  // its stored triage, while dto() reads the request as ready, awaiting_decision or planning, so a
  // multi-task request can sit under « Terminées » with its next task ready, and the step card never
  // offers « Qualifier ». The head reads what the step card reads, never the list row (stale, or
  // copied from the detail). Upgrade with a server lot that projects finished and triage states in
  // dto() and the list. D57 clarification: a finished request now reads « Terminée » in this detail
  // for a reader without the admission right too. Only when the list row is copied from the detail
  // (live mode off) does it still say « Approuvée, en attente »; in live mode the server list reads
  // the stored terminal state and agrees with the detail.
  const shownState = stepState(facts) ?? detail.state;
  async function cancelRequest() {
    const body = { expectedVersion: detail.version };
    await onAction(t("request.cancelling"), (client) =>
      client.cancelRequest(detail.id, {
        ...body,
        requestKey: commandKey(keys.current, "cancel-request", body),
      }),
    );
  }
  return (
    <article className="workflow-request" aria-label={t("request.label")}>
      <header className="section-heading workflow-request-heading">
        <div>
          <h2 id={`demande-${detail.id}`} tabIndex={-1} ref={heading}>
            {detail.title}
          </h2>
          <p className="workflow-request-meta">
            <span className="workflow-request-status" data-state={shownState}>
              {requestStateLabel(shownState, detail.decided)}
            </span>
            <span>{detail.author.name}</span>
          </p>
        </div>
        <button
          className="button text-button"
          type="button"
          disabled={busy}
          onClick={() => void onRefresh()}
        >
          {t("request.refresh")}
        </button>
        {onClose && (
          <button
            className="button text-button"
            type="button"
            disabled={busy}
            aria-label={t("board.closeOf", { title: detail.title })}
            onClick={onClose}
          >
            {t("board.close")}
          </button>
        )}
      </header>
      <SubjectStatus
        facts={facts}
        members={members}
        area={area}
        busy={busy}
        formOpen={planOpen}
        // A plan decision is its own step card; Review shows the whole panel right below.
        decision={area === "requests" ? decisionPanel(true) : area === "review" ? null : undefined}
        workHref={workHref}
        reviewHref={reviewHref}
        onFollow={onFollow}
        onAct={act}
        focusRef={step}
      />
      {area === "review" && decisionPanel(false)}
      {area === "work" && (
        <WorkflowRunPanel
          detail={detail}
          busy={busy}
          admissionBlocked={planActionsBlocked}
          canCancel={config.capabilities.current.includes("project.admit_recipe")}
          onAdmit={(key) => onRun("admit", key)}
          onCancel={(id) => onRun("cancel", id)}
        />
      )}
      {area === "work" && deliverable}
      {area !== "work" && (
        <>
          {detail.target.kind === "unqualified" &&
            !candidate &&
            !isE6DocumentChannel(detail.channel) && (
              <p className="hint">{t("request.screenUnqualified")}</p>
            )}
          <WorkflowScreenTarget target={detail.target} />
          <section className="workflow-brief" aria-label={t("request.brief")}>
            <div>
              <h3>{t("request.need")}</h3>
              <p className="workflow-text">{detail.content.objective}</p>
            </div>
            <div>
              <h3>{t("request.result")}</h3>
              <p className="workflow-text">{detail.content.result}</p>
            </div>
            <div>
              <h3>{t("request.criteria")}</h3>
              <ul>
                {detail.content.criteria.map((value, i) => (
                  <li key={`${i}:${value}`}>{value}</li>
                ))}
              </ul>
            </div>
            {detail.content.impacts && (
              <div>
                <h3>{t("request.impactsTitle")}</h3>
                <p className="workflow-text">{detail.content.impacts}</p>
              </div>
            )}
          </section>
        </>
      )}
      {gitCorrection}
      {area === "review" && candidate}
      {codeChanges}
      {!detail.packetAvailable && (
        <output className="workflow-warning">{t("request.contentUnavailable")}</output>
      )}
      {area === "requests" && (
        <WorkflowPlanEditor
          detail={detail}
          requests={requests}
          busy={busy}
          canDelegate={config.capabilities.current.includes("project.admit_recipe")}
          canAskIris={
            config.irisPlans === true &&
            config.capabilities.current.includes("project.admit_metered_run")
          }
          onAction={onAction}
          readRequest={readRequest}
          references={references}
          editing={planOpen}
          onEditingChange={setPlanOpen}
        />
      )}
      {area !== "requests" && planActionsBlocked && <output>{planActionLabels().waiting}</output>}
      {/* Mounted in every area: each handover reads the projection the Requests strip names. */}
      {handovers && <div hidden={area !== "work"}>{handovers}</div>}
      {/* UI-FLOW §2.2: one « Détails » holds the request's forms and, last, its cancellation. */}
      {area === "requests" && (
        <details className="workflow-request-more" ref={moreBox}>
          <summary aria-label={t("request.detailsLabel")}>{t("request.details")}</summary>
          {detail.eligibility.canManage && (
            <details ref={triageBox}>
              <summary>{t("request.triage")}</summary>
              <form onSubmit={(event) => void saveTriage(event)} className="stack">
                <fieldset disabled={busy}>
                  <label className="field">
                    {t("request.channelField")}
                    <select
                      ref={triageChannel}
                      value={triage.channel}
                      aria-describedby={suggestion ? suggestionId : undefined}
                      onChange={(event) =>
                        changeTriage({ channel: event.target.value as TriageValues["channel"] })
                      }
                    >
                      {config.channels.map((channel) => (
                        <option key={channel.id} value={channel.id}>
                          {channel.executionAvailable
                            ? channelLabel(channel.id)
                            : t("request.channelUnavailable", {
                                channel: channelLabel(channel.id),
                              })}
                        </option>
                      ))}
                    </select>
                  </label>
                  {suggestion && (
                    <p className="hint" id={suggestionId}>
                      {suggestion.kind === "suggestion"
                        ? t("request.suggested", {
                            channel: channelLabel(suggestion.channel),
                            evidence: suggestion.evidence,
                          })
                        : suggestion.kind === "ambiguous"
                          ? t("request.ambiguous")
                          : t("request.noSuggestion")}
                    </p>
                  )}
                  <label className="field">
                    {t("request.riskField")}
                    <select
                      value={triage.risk}
                      onChange={(event) =>
                        changeTriage({ risk: event.target.value as TriageValues["risk"] })
                      }
                    >
                      <option value="low">{riskLabel("low")}</option>
                      {(["medium", "high", "critical"] as const).map((risk) => (
                        <option key={risk} value={risk}>
                          {t("request.riskBlocked", { risk: riskLabel(risk) })}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    {t("request.priority")}
                    <input
                      type="number"
                      min={0}
                      max={10}
                      value={triage.priority}
                      onChange={(event) => changeTriage({ priority: Number(event.target.value) })}
                    />
                  </label>
                  <button className="button secondary" type="submit" disabled={triageConflict}>
                    {t("request.saveTriage")}
                  </button>
                </fieldset>
              </form>
              <div aria-live="polite">
                {triageConflict && (
                  <p className="workflow-warning">
                    {t("request.triageConflict", {
                      version: detail.version,
                      channel: channelLabel(detail.channel),
                      risk: riskLabel(detail.risk),
                      priority: detail.priority,
                    })}
                  </p>
                )}
              </div>
              {triageConflict && (
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setTriageDraft((draft) => draft && { ...draft, basisVersion: detail.version });
                    triageChannel.current?.focus();
                  }}
                >
                  {t("request.retriage")}
                </button>
              )}
            </details>
          )}
          {detail.eligibility.canAmend && (
            <details>
              <summary>{t("request.amend")}</summary>
              <form className="stack" onSubmit={(event) => void amend(event)}>
                <fieldset disabled={busy}>
                  <label className="field">
                    {t("request.titleField")}
                    <input
                      required
                      value={editor.values.title}
                      maxLength={200}
                      onChange={(event) => change("title", event.target.value)}
                    />
                  </label>
                  <label className="field">
                    {t("request.objective")}
                    <textarea
                      required
                      value={editor.values.objective}
                      maxLength={4096}
                      onChange={(event) => change("objective", event.target.value)}
                    />
                  </label>
                  <label className="field">
                    {t("request.result")}
                    <textarea
                      required
                      value={editor.values.result}
                      maxLength={4096}
                      onChange={(event) => change("result", event.target.value)}
                    />
                  </label>
                  <label className="field">
                    {t("request.criteriaField")}
                    <textarea
                      required
                      value={editor.values.criteria.join("\n")}
                      maxLength={22000}
                      onChange={(event) => change("criteria", event.target.value)}
                    />
                  </label>
                  <label className="field">
                    {t("request.impacts")}
                    <textarea
                      value={editor.values.impacts}
                      maxLength={4096}
                      onChange={(event) => change("impacts", event.target.value)}
                    />
                  </label>
                  <button className="button primary" type="submit">
                    {t("request.saveRevision")}
                  </button>
                </fieldset>
              </form>
              {editor.dirty && <p className="hint">{t("request.unsaved")}</p>}
              {editor.conflict && (
                <div aria-live="polite" className="workflow-warning">
                  <p>{t("request.newerVersion")}</p>
                  <button
                    className="button secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => dispatch({ type: "rebase" })}
                  >
                    {t("request.rebase")}
                  </button>
                </div>
              )}
            </details>
          )}
          {detail.packet && (
            <details>
              <summary>{t("request.packet")}</summary>
              <p>{t("request.packetHint")}</p>
              {detail.packet.messages.map((message) => (
                <p className="workflow-text" key={message.id}>
                  {message.text}
                </p>
              ))}
              {detail.packet.attachments.map((file) => (
                <article key={file.id}>
                  <h4>{file.name}</h4>
                  <pre className="workflow-text">{file.text}</pre>
                  <code>{file.sha256}</code>
                </article>
              ))}
              {detail.packet.sources.map((source) => (
                <article key={`${source.sourceId}:${source.version}:${source.start}`}>
                  <h4>
                    {t("request.sourceVersion", { title: source.title, version: source.version })}
                  </h4>
                  <pre className="workflow-text">{source.text}</pre>
                </article>
              ))}
            </details>
          )}
          <details>
            <summary>{t("request.history")}</summary>
            <h3>{t("request.revisions")}</h3>
            <ul>
              {detail.revisionHistory.map((revision) => (
                <li key={revision.revision}>
                  <button
                    className="button text-button"
                    type="button"
                    disabled={busy}
                    onClick={() => void onHistory("revision", revision.revision)}
                  >
                    {t("request.examineRevision", { revision: revision.revision })}
                  </button>{" "}
                  ·{" "}
                  <time dateTime={revision.createdAt}>
                    {fmt.dateTime(Date.parse(revision.createdAt))}
                  </time>
                </li>
              ))}
            </ul>
            <h3>{t("request.plans")}</h3>
            <ul>
              {detail.planHistory.map((plan) => (
                <li key={plan.revision}>
                  <button
                    className="button text-button"
                    type="button"
                    disabled={busy}
                    onClick={() => void onHistory("plan", plan.revision)}
                  >
                    {t("request.examinePlan", { revision: plan.revision })}
                  </button>
                  {plan.solo && ` · ${t("solo.decision")}`}
                  {plan.draftedBy === "iris" && ` · ${t("planEditor.draftedByIris")}`}
                </li>
              ))}
            </ul>
            {history && (
              <section className="iris-paper workflow-sheet" aria-label={t("request.historyLabel")}>
                <h4>
                  {"content" in history
                    ? t("request.historyRevision", { revision: history.revision })
                    : t("request.planVersion", { revision: history.revision })}
                </h4>
                <p>
                  {t("index.by", { name: history.author.name })} ·{" "}
                  <time dateTime={history.createdAt}>
                    {fmt.dateTime(Date.parse(history.createdAt))}
                  </time>
                </p>
                {"content" in history ? (
                  <>
                    <WorkflowScreenTarget target={history.target} />
                    <p>{history.content.objective}</p>
                    <p>{history.content.result}</p>
                    <ul>
                      {history.content.criteria.map((x, i) => (
                        <li key={`${i}:${x}`}>{x}</li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <>
                    <code>{history.sha256}</code>
                    <ol>
                      {history.payload.tasks.map((task) => (
                        <li key={task.key}>
                          {task.title}
                          <p>{task.deliverable}</p>
                          <ul>
                            {task.criteria.map((x, i) => (
                              <li key={`${i}:${x}`}>{x}</li>
                            ))}
                          </ul>
                        </li>
                      ))}
                    </ol>
                  </>
                )}
              </section>
            )}
          </details>
          {(detail.eligibility.canAmend || detail.eligibility.canManage) && (
            <button
              className="button danger"
              type="button"
              disabled={
                busy || detail.runs.some((run) => run.state === "queued" || run.state === "running")
              }
              onClick={() => void cancelRequest()}
            >
              {t("request.cancel")}
            </button>
          )}
        </details>
      )}
    </article>
  );
}
