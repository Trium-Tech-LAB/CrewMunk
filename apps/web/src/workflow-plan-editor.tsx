import {
  type E3Dependency,
  type E3ExtraChecks,
  E3IrisPlanBodySchema,
  E3PlanBodySchema,
  type E3PlanPayload,
  type E3RequestDto,
  type E3RequestSummaryDto,
  type E3TaskReference,
  E3TaskReferenceLimit,
  canonicalJson,
  planForFingerprint,
} from "@crewmunk/contracts";
import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { fmt, t } from "./i18n";
import type { WorkflowMutation } from "./workflow-decision-panel";
import {
  ExtraChecksField,
  ExtraChecksSummary,
  TestSettingsNote,
  type TestSettingsState,
} from "./workflow-plan-extra-checks";
import {
  type PlanReferenceSource,
  PlanReferences,
  type Retain,
  RetainedChecks,
  RetainedSummary,
  suggestedCheck,
} from "./workflow-plan-references";
import { commandKey, nextPlanTask, planForSave, templatePlan } from "./workflow-values";
type Props = {
  detail: E3RequestDto;
  requests: E3RequestSummaryDto[];
  busy: boolean;
  canDelegate: boolean;
  /** COLLAB23: the server lets Iris draft plans here and the reader may pay for her call. */
  canAskIris?: boolean;
  onAction: WorkflowMutation;
  readRequest: (id: string) => Promise<E3RequestDto | undefined>;
  /** E10 lot 2: accepted decisions and conventions in force, shown beside the plan being written. */
  references?: PlanReferenceSource;
  /** The editor starts open; otherwise the plan reads first (UI-FLOW U2). */
  editing?: boolean;
  /** Makes `editing` controlled: the request view's step card opens a first plan (UI-FLOW U3). */
  onEditingChange?: (editing: boolean) => void;
};
/** The canonical plan a save would send, or undefined while it cannot be encoded. */
function fingerprint(plan: E3PlanPayload, requestId: string, nextRevision: number) {
  try {
    return canonicalJson(planForFingerprint(planForSave(plan, requestId, nextRevision)));
  } catch {
    return undefined;
  }
}
/**
 * UI-FLOW U2: saving needs a first plan, a change or an out-of-date plan (the server writes
 * nothing for the same plan). On an approved plan, a change says it asks for a new approval.
 */
export function PlanSave({
  detail,
  plan,
  children,
}: { detail: E3RequestDto; plan: E3PlanPayload; children?: ReactNode }) {
  const hint = useId();
  const next = (detail.plan?.revision ?? 0) + 1;
  const draft = fingerprint(plan, detail.id, next);
  const changed =
    !detail.plan ||
    draft === undefined ||
    draft !== fingerprint(detail.plan.payload, detail.id, next);
  // Unavailable request content also reads as stale, but then the server writes nothing.
  const stale =
    detail.packetAvailable &&
    (detail.currentDecisionEligibility.reason === "STALE_CONTEXT" ||
      detail.taskEligibility.some((task) => task.blockedReasons.includes("CONTEXT_STALE")));
  // Tech Lead: a refused plan keeps no approval, so saving it again asks for a new decision.
  const locked = !changed && !stale && detail.decision?.status !== "rejected";
  return (
    <>
      {detail.plan && changed && detail.decision?.status === "approved" && (
        <p className="workflow-warning" aria-live="polite">
          {t("planEditor.reapprove", { n: next })}
        </p>
      )}
      <div className="button-row">
        <button
          type="submit"
          className="button primary"
          disabled={locked}
          aria-describedby={locked ? hint : undefined}
        >
          {t("planEditor.save")}
        </button>
        {locked && (
          <span className="hint" id={hint}>
            {t("planEditor.unchanged")}
          </span>
        )}
        {children}
      </div>
    </>
  );
}
export function WorkflowPlanEditor({
  detail,
  requests,
  busy,
  canDelegate,
  canAskIris = false,
  onAction,
  readRequest,
  references,
  editing: open = false,
  onEditingChange,
}: Props) {
  const [own, setOwn] = useState(open);
  const editing = onEditingChange ? open : own;
  const setEditing = onEditingChange ?? setOwn;
  const [plan, setPlan] = useState<E3PlanPayload>(
    () => detail.plan?.payload ?? templatePlan(detail),
  );
  const [basis, setBasis] = useState(detail.version);
  const [dirty, setDirty] = useState(false);
  const [dependencyRequest, setDependencyRequest] = useState("local");
  const [external, setExternal] = useState<E3RequestDto | null>(null);
  const [dependencyTask, setDependencyTask] = useState("");
  const [dependencyMilestone, setDependencyMilestone] =
    useState<E3Dependency["milestone"]>("simulation_completed");
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const capField = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  // Opening moves focus into the form; closing moves it back to the button that opens it.
  useEffect(() => {
    if (wasEditing.current === editing) return;
    wasEditing.current = editing;
    (editing ? capField : toggle).current?.focus();
  }, [editing]);
  useEffect(() => {
    if (!dirty) {
      setPlan(detail.plan?.payload ?? templatePlan(detail));
      setBasis(detail.version);
    }
  }, [detail, dirty]);
  const update = (next: E3PlanPayload) => {
    setPlan(next);
    setDirty(true);
  };
  const changeTask = (index: number, field: "title" | "deliverable" | "criteria", value: string) =>
    update({
      ...plan,
      tasks: plan.tasks.map((task, i) =>
        i === index
          ? { ...task, [field]: field === "criteria" ? value.split(/\r?\n/) : value }
          : task,
      ),
    });
  // E10 lot 3: a retained decision keeps the accepted draft it was read at, and the title it was
  // found with, even before the request list reloads.
  const [found, setFound] = useState<ReadonlyMap<string, string>>(new Map());
  const titleOf = (requestId: string) =>
    found.get(requestId) ??
    requests.find((request) => request.id === requestId)?.title ??
    t("planReferences.decision");
  const changeReferences = (index: number, next: E3TaskReference[] | undefined) =>
    update({
      ...plan,
      tasks: plan.tasks.map((task, i) => {
        if (i !== index) return task;
        const { references: _, ...rest } = task;
        return next ? { ...rest, references: next } : rest;
      }),
    });
  const retain: Retain = {
    tasks: plan.tasks.map((task) => task.title),
    state: (requestId, index) => {
      const held = plan.tasks[index]?.references ?? [];
      if (held.some((reference) => reference.requestId === requestId)) return "retained";
      return held.length >= E3TaskReferenceLimit ? "full" : "free";
    },
    onRetain: ({ requestId, draftVersion, sha256, title }, index) => {
      setFound((old) => new Map(old).set(requestId, title));
      changeReferences(index, [
        ...(plan.tasks[index]?.references ?? []),
        { requestId, draftVersion, sha256, check: suggestedCheck(title) },
      ]);
    },
  };
  // Lot 3 box 2: a plan authorizing extra checks records the project's test setting.
  const [settings, setSettings] = useState<TestSettingsState>("closed");
  async function loadSettings() {
    setSettings("loading");
    setSettings((await references?.testSettings()) ?? "failed");
  }
  const changeExtraChecks = (index: number, next: E3ExtraChecks | undefined) => {
    const tasks: E3PlanPayload["tasks"] = plan.tasks.map((task, i) => {
      if (i !== index) return task;
      const { extraChecks: _, ...rest } = task;
      return next ? { ...rest, extraChecks: next } : rest;
    });
    const { testSettings, ...rest } = plan;
    const recorded =
      typeof settings === "object"
        ? { mode: settings.mode, revision: settings.revision }
        : testSettings;
    update(
      tasks.some((task) => task.extraChecks) && recorded
        ? { ...rest, tasks, testSettings: recorded }
        : { ...rest, tasks },
    );
  };
  const dependencyOptions =
    dependencyRequest === "local" ? plan.tasks : (external?.plan?.payload.tasks ?? []);
  function addTask() {
    update({ ...plan, tasks: [...plan.tasks, nextPlanTask(plan.tasks)] });
  }
  async function chooseDependency(id: string) {
    setDependencyRequest(id);
    setDependencyTask("");
    setExternal(null);
    if (id !== "local") {
      const loaded = await readRequest(id);
      if (loaded) setExternal(loaded);
    }
  }
  function addDependency(index: number) {
    if (!dependencyTask) return;
    const requestId = dependencyRequest === "local" ? detail.id : external?.id;
    const planRevision =
      dependencyRequest === "local" ? (detail.plan?.revision ?? 0) + 1 : external?.plan?.revision;
    if (!requestId || !planRevision) return;
    const edge = {
      requestId,
      planRevision,
      taskKey: dependencyTask,
      milestone: dependencyMilestone,
    };
    update({
      ...plan,
      tasks: plan.tasks.map((task, i) =>
        i === index ? { ...task, dependencies: [...task.dependencies, edge] } : task,
      ),
    });
  }
  async function save() {
    // The plan records the project's test setting exactly when a task authorizes extra checks,
    // read again at save: the one in force when it is written.
    const { testSettings: _, ...written } = plan;
    let recorded: E3PlanPayload = written;
    if (plan.tasks.some((task) => task.extraChecks)) {
      // Without a workspace to read it (tests), the recorded setting is sent as it is. A failed
      // read is shown by the workspace, and nothing is saved.
      let current = plan.testSettings;
      if (references) {
        const read = await references.testSettings();
        if (!read) return;
        setSettings(read);
        current = read;
      }
      if (!current) return;
      recorded = { ...written, testSettings: { mode: current.mode, revision: current.revision } };
    }
    const body = {
      expectedVersion: basis,
      plan: planForSave(recorded, detail.id, (detail.plan?.revision ?? 0) + 1),
    };
    const changed = await onAction(t("planEditor.saving"), (client) =>
      client.savePlan(
        detail.id,
        E3PlanBodySchema.parse({
          ...body,
          requestKey: commandKey(keys.current, "plan", {
            ...body,
            plan: planForFingerprint(body.plan),
          }),
        }),
      ),
    );
    if (changed) {
      setPlan(changed.plan?.payload ?? templatePlan(changed));
      setBasis(changed.version);
      setDirty(false);
      setEditing(false);
    }
  }
  function discard() {
    setPlan(detail.plan?.payload ?? templatePlan(detail));
    setBasis(detail.version);
    setDirty(false);
  }
  const heading = (
    <div className="section-heading">
      <h3>{t("planEditor.title")}</h3>
      {detail.plan && (
        <span>
          {t("planEditor.version", { revision: detail.plan.revision })} ·{" "}
          {t("planEditor.writtenBy", { name: detail.plan.author.name })}
          {detail.plan.draftedBy === "iris" && ` · ${t("planEditor.draftedByIris")}`}
        </span>
      )}
    </div>
  );
  const budget = detail.budget;
  const amounts = (shown: readonly ("limit" | "spent" | "reserved" | "available")[]) =>
    budget && (
      <dl className="workflow-facts" aria-label={t("planEditor.budget")}>
        {shown.map((key) => (
          <Fragment key={key}>
            <dt>{t(`planEditor.${key}`)}</dt>
            <dd>{fmt.eur(budget[`${key}Eur`])}</dd>
          </Fragment>
        ))}
      </dl>
    );
  // A manager who loses the right while editing is left with the plan, not a locked form.
  if (!editing || !detail.eligibility.canManage)
    return (
      <section className="workflow-section" aria-label={t("planEditor.title")}>
        {heading}
        {detail.plan ? (
          <>
            <ol>
              {detail.plan.payload.tasks.map((task) => (
                <li key={task.key}>
                  <strong>{task.title}</strong> <span className="hint">{task.deliverable}</span>
                  <RetainedSummary
                    projectId={references?.projectId}
                    references={task.references}
                    titleOf={titleOf}
                  />
                  <ExtraChecksSummary task={task} />
                </li>
              ))}
            </ol>
            <TestSettingsNote settings={detail.plan.payload.testSettings} />
            {amounts(["limit", "available"])}
            <details>
              <summary aria-label={t("planEditor.detailsLabel")}>{t("planEditor.details")}</summary>
              <code>{detail.plan.sha256}</code>
              {amounts(["spent", "reserved"])}
              {budget && <p className="hint">{t("planEditor.budgetHint")}</p>}
            </details>
          </>
        ) : (
          <p>{t("planEditor.noPlan")}</p>
        )}
        {canAskIris && detail.eligibility.canManage && !detail.plan && (
          <>
            <p>{t("planEditor.irisOffer")}</p>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() =>
                void onAction(t("planEditor.askingIris"), (client) =>
                  client.proposePlan(
                    detail.id,
                    // A fresh key each time: a refused draft commits nothing, so asking again
                    // at the same version must reach Iris again.
                    E3IrisPlanBodySchema.parse({
                      requestKey: crypto.randomUUID(),
                      expectedVersion: detail.version,
                    }),
                  ),
                )
              }
            >
              {t("planEditor.askIris")}
            </button>
            <details>
              <summary aria-label={t("planEditor.irisDetailsLabel")}>
                {t("planEditor.details")}
              </summary>
              <p className="hint">{t("planEditor.irisDetails")}</p>
            </details>
          </>
        )}
        {/* Controlled, a first plan opens from the step card's « Écrire le plan » instead. */}
        {detail.eligibility.canManage && (detail.plan || !onEditingChange) && (
          <button
            ref={toggle}
            type="button"
            className={`button ${detail.plan ? "secondary" : "primary"}`}
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            {detail.plan ? t("planEditor.modify") : t("planEditor.write")}
          </button>
        )}
      </section>
    );
  return (
    <section className="workflow-section" aria-label={t("planEditor.title")}>
      {heading}
      {dirty && basis !== detail.version && (
        <div className="workflow-warning" aria-live="polite">
          {t("planEditor.newer")}
          <button type="button" className="button secondary" disabled={busy} onClick={discard}>
            {t("planEditor.replace")}
          </button>
        </div>
      )}
      {references && (
        <PlanReferences
          source={references}
          busy={busy}
          retain={retain}
          suggestFrom={detail.title}
        />
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={busy} className="stack">
          <legend>{t("planEditor.edit")}</legend>
          <label className="field">
            {t("planEditor.capField")}
            <input
              ref={capField}
              type="number"
              min="0"
              max="21474836.47"
              step="0.01"
              placeholder={t("planEditor.manual")}
              value={plan.budgetEur ?? ""}
              onChange={({ currentTarget }) =>
                update({
                  ...plan,
                  budgetEur: currentTarget.value === "" ? undefined : currentTarget.valueAsNumber,
                })
              }
            />
          </label>
          <p className="hint">
            {canDelegate ? t("planEditor.capHint") : t("planEditor.noDelegate")}
          </p>
          <details>
            <summary aria-label={t("planEditor.detailsLabel")}>{t("planEditor.details")}</summary>
            {amounts(["limit", "spent", "reserved", "available"])}
            <p className="hint">
              {canDelegate && `${t("planEditor.delegate")} `}
              {t("planEditor.manualHint")}
            </p>
            {budget && <p className="hint">{t("planEditor.budgetHint")}</p>}
            {plan.budgetEur !== undefined && <p className="hint">{t("planEditor.noCost")}</p>}
            <p className="hint">{t("planEditor.dependencyHint")}</p>
          </details>
          <details>
            <summary>{t("planEditor.examples")}</summary>
            <ul>
              <li>{t("planEditor.example1", { amount: fmt.eur(5) })}</li>
              <li>{t("planEditor.example2", { amount: fmt.eur(20) })}</li>
              <li>{t("planEditor.example3", { amount: fmt.eur(60) })}</li>
            </ul>
          </details>
          {plan.tasks.map((task, index) => (
            <article className="workflow-task" key={task.key}>
              <h4>{t("planEditor.task", { number: index + 1 })}</h4>
              {plan.budgetEur !== undefined && (
                <label className="field">
                  {t("planEditor.maxCost", { number: index + 1 })}
                  <input
                    type="number"
                    min="0"
                    max="21474836.47"
                    step="0.01"
                    placeholder={t("planEditor.toPrice")}
                    value={task.maxCostEur ?? ""}
                    onChange={({ currentTarget }) =>
                      update({
                        ...plan,
                        tasks: plan.tasks.map((entry, i) =>
                          i === index
                            ? {
                                ...entry,
                                maxCostEur:
                                  currentTarget.value === "" ? null : currentTarget.valueAsNumber,
                              }
                            : entry,
                        ),
                      })
                    }
                  />
                </label>
              )}
              <label className="field">
                {t("planEditor.taskTitle", { number: index + 1 })}
                <input
                  required
                  value={task.title}
                  onChange={(event) => changeTask(index, "title", event.target.value)}
                  maxLength={200}
                />
              </label>
              <label className="field">
                {t("planEditor.deliverable", { number: index + 1 })}
                <textarea
                  value={task.deliverable}
                  onChange={(event) => changeTask(index, "deliverable", event.target.value)}
                  required
                  maxLength={4096}
                />
              </label>
              <label className="field">
                {t("planEditor.taskCriteria", { number: index + 1 })}
                <textarea
                  value={task.criteria.join("\n")}
                  onChange={(event) => changeTask(index, "criteria", event.target.value)}
                  required
                  maxLength={22000}
                />
              </label>
              <RetainedChecks
                projectId={references?.projectId}
                number={index + 1}
                references={task.references}
                titleOf={titleOf}
                onChange={(next) => changeReferences(index, next)}
              />
              {references && (
                <ExtraChecksField
                  number={index + 1}
                  task={task}
                  settings={settings}
                  onOpen={() => void loadSettings()}
                  onChange={(next) => changeExtraChecks(index, next)}
                />
              )}
              <ul>
                {task.dependencies.map((edge, i) => (
                  <li
                    key={`${edge.requestId}:${edge.planRevision}:${edge.taskKey}:${edge.milestone}:${i}`}
                  >
                    {edge.requestId === detail.id
                      ? t("planEditor.thisRequest")
                      : (requests.find((x) => x.id === edge.requestId)?.title ??
                        t("planEditor.projectRequest"))}{" "}
                    · {t("planEditor.edge", { revision: edge.planRevision, task: edge.taskKey })} ·{" "}
                    {t(`planEditor.milestone.${edge.milestone}`)}
                    <button
                      className="button text-button"
                      type="button"
                      onClick={() =>
                        update({
                          ...plan,
                          tasks: plan.tasks.map((entry, j) =>
                            j === index
                              ? {
                                  ...entry,
                                  dependencies: entry.dependencies.filter((_, k) => k !== i),
                                }
                              : entry,
                          ),
                        })
                      }
                    >
                      {t("planEditor.removeDependency")}
                    </button>
                  </li>
                ))}
              </ul>
              <details>
                <summary>{t("planEditor.addDependencyTo", { number: index + 1 })}</summary>
                <div className="stack">
                  <label className="field">
                    {t("planEditor.dependencyRequest")}
                    <select
                      value={dependencyRequest}
                      onChange={(event) => void chooseDependency(event.target.value)}
                    >
                      <option value="local">{t("planEditor.localPlan")}</option>
                      {requests
                        .filter((x) => x.id !== detail.id)
                        .map((request) => (
                          <option key={request.id} value={request.id}>
                            {request.title}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="field">
                    {t("planEditor.requiredTask")}
                    <select
                      value={dependencyTask}
                      onChange={(event) => setDependencyTask(event.target.value)}
                    >
                      <option value="">{t("planEditor.chooseTask")}</option>
                      {dependencyOptions
                        .filter((x) => dependencyRequest !== "local" || x.key !== task.key)
                        .map((x) => (
                          <option key={x.key} value={x.key}>
                            {x.title}
                          </option>
                        ))}
                    </select>
                  </label>
                  {dependencyRequest !== "local" && !external?.plan && (
                    <p className="hint">{t("planEditor.noPlan")}</p>
                  )}
                  <label className="field">
                    {t("planEditor.requiredMilestone")}
                    <select
                      value={dependencyMilestone}
                      onChange={(event) =>
                        setDependencyMilestone(event.target.value as E3Dependency["milestone"])
                      }
                    >
                      <option value="simulation_completed">
                        {t("planEditor.option.simulation_completed")}
                      </option>
                      <option value="business_accepted">
                        {t("planEditor.option.business_accepted")}
                      </option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!dependencyTask}
                    onClick={() => addDependency(index)}
                  >
                    {t("planEditor.addDependency")}
                  </button>
                </div>
              </details>
              <button
                className="button danger"
                type="button"
                disabled={plan.tasks.length === 1}
                onClick={() => update({ ...plan, tasks: plan.tasks.filter((_, i) => i !== index) })}
              >
                {t("planEditor.removeTask", { number: index + 1 })}
              </button>
            </article>
          ))}
          <div className="button-row">
            <button
              type="button"
              className="button secondary"
              disabled={plan.tasks.length >= 30}
              onClick={addTask}
            >
              {t("planEditor.addTask")}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => update({ ...plan, tasks: templatePlan(detail).tasks })}
            >
              {t("planEditor.template")}
            </button>
          </div>
          <PlanSave detail={detail} plan={plan}>
            <button
              type="button"
              className="button text-button"
              onClick={() => {
                discard();
                setEditing(false);
              }}
            >
              {t("planEditor.cancel")}
            </button>
          </PlanSave>
        </fieldset>
      </form>
    </section>
  );
}
