import type { E3RequestDto, E3RequestSummaryDto, E3RolesResponse } from "@crewmunk/contracts";
import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { ApiError } from "./api";
import { Actions, DecisionCard, Digest, type Outcome } from "./decision-card";
import { fmt, t } from "./i18n";
import {
  type WorkflowClient,
  type WorkflowCollaboration,
  type WorkflowOperation,
  type WorkflowReading,
  e5ProjectPath,
  e5RequestPath,
  e6RequestPath,
} from "./workflow-api";
import { type GalleryMandatesCommand, WorkflowE6Mandates } from "./workflow-e6-mandates";
import { RecetteChecks } from "./workflow-plan-references";
import { commandKey, invalidReturn } from "./workflow-values";

export type E5Config = NonNullable<Awaited<ReturnType<WorkflowClient["e5"]["config"]>>>;
type Result = Awaited<ReturnType<WorkflowClient["e5"]["result"]>>;
type Build = Result["base"];
type Collaboration = {
  snapshot?: WorkflowCollaboration;
  refresh: () => Promise<void>;
  adopt: (snapshot: WorkflowReading) => void;
};
type Draft = {
  fingerprint: string;
  build: string;
  version: number;
  values: Record<string, string>;
};

function OpenPreview({
  name,
  busy,
  prepare,
}: {
  name: string;
  busy: boolean;
  prepare: () => Promise<string | undefined>;
}) {
  const [url, setUrl] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const canFocusLink = useRef(false);
  useEffect(() => {
    if (
      url &&
      canFocusLink.current &&
      document.hasFocus() &&
      (document.activeElement === trigger.current || document.activeElement === document.body)
    )
      link.current?.focus();
  }, [url]);
  async function load() {
    const origin = trigger.current;
    canFocusLink.current = document.activeElement === origin;
    const movedFocus = (event: FocusEvent) => {
      if (event.target !== origin && event.target !== document.body) canFocusLink.current = false;
    };
    if (canFocusLink.current) document.addEventListener("focusin", movedFocus);
    setUrl(undefined);
    try {
      setUrl(await prepare());
    } finally {
      document.removeEventListener("focusin", movedFocus);
    }
  }
  return (
    <div className="button-row">
      <button
        className="button secondary"
        type="button"
        disabled={busy}
        ref={trigger}
        onClick={() => void load()}
      >
        {t(url ? "candidate.renewAccess" : "candidate.prepareAccess", { name })}
      </button>
      {url && (
        <a
          className="button primary e5-open"
          href={url}
          ref={link}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          {t("candidate.open", { name })} <span className="hint">{t("candidate.newTab")}</span>
        </a>
      )}
    </div>
  );
}

function Capture({ source, build, label }: { source: string; build: Build; label: string }) {
  const [unavailable, setUnavailable] = useState(false);
  return (
    <figure className="e5-capture">
      {unavailable ? (
        <p className="hint">{t("candidate.captureUnavailable")}</p>
      ) : (
        <img alt={label} src={source} onError={() => setUnavailable(true)} />
      )}
      <figcaption>
        {t("candidate.captionBuild", { label })} <code>{build.sourceSha}</code>
      </figcaption>
    </figure>
  );
}

export function WorkflowE5Reference({
  projectId,
  config,
  busy,
  perform,
  onRequestChange,
}: {
  projectId: string;
  config: E5Config;
  busy: boolean;
  perform: WorkflowOperation;
  onRequestChange?: () => void;
}) {
  const target = { route: config.route, ...config.base };
  const reference = new URLSearchParams({
    route: target.route,
    sourceSha: target.sourceSha,
    sha256: target.sha256,
    ...(target.captureSha256 && { captureSha256: target.captureSha256 }),
  });
  return (
    <section className="workflow-section" aria-label={t("candidate.reference")}>
      <h3>{t("candidate.reference")}</h3>
      <p>
        {config.screen} · <code>{config.route}</code>
      </p>
      <Capture
        key={config.base.captureSha256 ?? config.base.sha256}
        source={`${e5ProjectPath(projectId)}/captures/base${target.captureSha256 ? `?${reference}` : ""}`}
        build={config.base}
        label={t("candidate.referenceCapture")}
      />
      <OpenPreview
        name={t("candidate.referenceName")}
        busy={busy}
        prepare={() =>
          perform(t("candidate.preparingGallery"), (client) =>
            target.captureSha256 ? client.e5.previewReference(target) : client.e5.preview("base"),
          )
        }
      />
      {onRequestChange && (
        <button className="button primary" type="button" disabled={busy} onClick={onRequestChange}>
          {t("candidate.requestChange")}
        </button>
      )}
    </section>
  );
}

function BuildRegistry({
  registry,
  source,
  busy,
  actor,
  mandates,
  select,
  preview,
}: {
  registry: WorkflowCollaboration["registry"];
  source: string;
  busy: boolean;
  actor: (id: string) => string;
  mandates: ReactNode;
  select: () => Promise<void>;
  preview: () => Promise<string | undefined>;
}) {
  return (
    <section aria-label={t("candidate.registry")} className="workflow-section">
      <h4>{t("candidate.registry")}</h4>
      <p className="workflow-state">
        {t("candidate.current", {
          version: t(
            registry.current === "first" ? "candidate.firstVersion" : "candidate.correctedVersion",
          ),
        })}
      </p>
      {mandates}
      {registry.canSelectCorrected && (
        <button
          className="button primary"
          type="button"
          disabled={busy}
          onClick={() => void select()}
        >
          {t("candidate.selectCorrected")}
        </button>
      )}
      {registry.current === "corrected" && (
        <section className="workflow-section" aria-label={t("candidate.firstHistory")}>
          <h5>{t("candidate.firstHistory")}</h5>
          <Capture
            source={`${source}/captures/first`}
            build={registry.first}
            label={t("candidate.firstCapture")}
          />
          <OpenPreview name={t("candidate.firstName")} busy={busy} prepare={preview} />
          {registry.firstAnnotation && (
            <>
              <p className="workflow-text">{registry.firstAnnotation.comment}</p>
              {registry.firstAnnotation.target && (
                <p>{t("candidate.originalTarget", { target: registry.firstAnnotation.target })}</p>
              )}
              <p className="hint">
                {t("candidate.annotationBuild")} <code>{registry.annotationBuild?.sourceSha}</code>
              </p>
            </>
          )}
          {registry.annotationTargetMissing && (
            <p className="workflow-warning">{t("candidate.targetMissing")}</p>
          )}
          {registry.firstCorrection && (
            <div>
              <p>
                {t("candidate.firstCorrection", { name: actor(registry.firstCorrection.actorId) })}
              </p>
              <p className="workflow-text">{registry.firstCorrection.note}</p>
            </div>
          )}
        </section>
      )}
    </section>
  );
}

/** The business decision's outcome, from server facts only: a correction request is a refusal. */
export function candidateOutcome(
  decision: Result["decision"] | undefined,
  commandOutcome?: "recorded" | "unknown",
): Outcome {
  // A read that shows a current decision settles a lost command; otherwise the loss stays visible.
  if (commandOutcome && !decision?.valid) return commandOutcome;
  if (!decision) return "open";
  if (!decision.valid) return "stale";
  return decision.outcome === "accepted" ? "approved" : "refused";
}

export function WorkflowE5Panel({
  projectId,
  identityId,
  detail,
  members,
  busy,
  decisionRefreshPending,
  perform,
  performDecision,
  performReadback,
  collaboration,
  commandOutcome,
  requests = [],
}: {
  projectId: string;
  identityId: string;
  detail: E3RequestDto;
  members: E3RolesResponse["assignments"];
  busy: boolean;
  decisionRefreshPending: boolean;
  perform: WorkflowOperation;
  performDecision: WorkflowOperation;
  performReadback: WorkflowOperation;
  collaboration?: Collaboration;
  /** A decision whose answer was lost: unknown, or recorded and awaiting read-back. */
  commandOutcome?: "recorded" | "unknown" | undefined;
  /** E10 lot 3: names the decisions the plan's retained checks come from. */
  requests?: readonly E3RequestSummaryDto[];
}) {
  const acceptReason = useId();
  const [localResult, setResult] = useState<Result>();
  const [diff, setDiff] = useState<{ sha256: string; text: string }>();
  const [stale, setStale] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const decisionStatus = useRef<HTMLOutputElement>(null);
  const removedFocus = useRef(false);
  const decisionForm = useCallback((form: HTMLFormElement | null) => {
    if (!form) return;
    removedFocus.current = false;
    return () => {
      // Only this form's removal can hand off focus, including on a remote decision.
      removedFocus.current = form.contains(document.activeElement);
    };
  }, []);
  const { id, version, revision, plan } = detail;
  const result = collaboration ? collaboration.snapshot?.result : localResult;
  const decision = result?.decision;
  const taskOptions = (result?.linkableTasks ?? []).flatMap((task) => {
    if (plan?.revision !== task.planRevision || result?.requestRevision !== revision) return [];
    const item = plan.payload.tasks.find(({ key }) => key === task.taskKey);
    return item ? [{ value: `${task.planRevision}:${task.taskKey}`, title: item.title, task }] : [];
  });
  const selectedTask = draft?.values.acceptedTask;
  const unavailableTask =
    !!selectedTask && !taskOptions.some(({ value }) => value === selectedTask);
  const canDecide = result?.canDecide;
  useEffect(() => {
    const recover = removedFocus.current;
    removedFocus.current = false;
    if (
      recover &&
      decision?.valid &&
      canDecide === false &&
      document.hasFocus() &&
      document.activeElement === document.body
    )
      decisionStatus.current?.focus();
  }, [canDecide, decision]);
  const registry = collaboration?.snapshot?.registry;
  const conflict = Boolean(
    draft &&
      result &&
      (draft.fingerprint !== result.fingerprint ||
        (detail.plan?.payload.budgetEur === undefined && draft.version !== version)),
  );
  const path = e5RequestPath(projectId, id);
  const registryPath = e6RequestPath(projectId, id);
  const actor = (userId: string) =>
    members.find((member) => member.user.id === userId)?.user.name ?? t("plan.memberUnavailable");
  const checkedResult = (value: Result) => {
    if (value.expectedVersion !== version || value.requestRevision !== revision)
      throw invalidReturn();
    return value;
  };
  const loadResult = useCallback(async () => {
    setResult(undefined);
    setDiff(undefined);
    setStale(false);
    await perform(
      t("candidate.loadingResult"),
      (client) => client.e5.result(detail.id),
      (value) => {
        const changed =
          value.expectedVersion !== detail.version || value.requestRevision !== detail.revision;
        setStale(changed);
        if (!changed) setResult(value);
      },
    );
  }, [detail, perform]);
  useEffect(() => {
    if (!collaboration) void loadResult();
  }, [collaboration, loadResult]);
  const edit = (field: string, value: string) => {
    if (!collaboration || !result) return;
    setDraft((current) => ({
      fingerprint: current?.fingerprint ?? result.fingerprint,
      build: current?.build ?? result.candidate.sourceSha,
      version: current?.version ?? version,
      values: { ...current?.values, [field]: value },
    }));
  };
  const field = (name: string, initial = "") =>
    collaboration
      ? {
          value: draft?.values[name] ?? initial,
          onChange: (
            event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
          ) => edit(name, event.target.value),
        }
      : {};
  async function selectCorrected() {
    if (!collaboration || !registry?.canSelectCorrected || !result) return;
    const body = { expectedVersion: registry.expectedVersion, fingerprint: registry.fingerprint };
    await perform(
      t("candidate.selectingCorrected"),
      async (client) => {
        await client.e6.selectCorrected(id, {
          ...body,
          requestKey: commandKey(keys.current, "corrected", body),
        });
        return client.e6.collaboration(id);
      },
      collaboration.adopt,
    );
  }
  async function saveMandates(body: GalleryMandatesCommand) {
    if (!collaboration || !registry?.canManageMandates) return;
    let conflict = false;
    const current = await perform(
      t("candidate.savingMandates"),
      async (client) => {
        try {
          await client.e6.setMandates(id, {
            ...body,
            requestKey: commandKey(keys.current, "mandates", body),
          });
        } catch (cause) {
          conflict = cause instanceof ApiError && cause.code === "REVISION_CONFLICT";
          throw cause;
        }
        return client.e6.collaboration(id);
      },
      collaboration.adopt,
    );
    if (current) return "saved";
    if (conflict) return "conflict";
  }
  async function annotate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result?.canAnnotate || conflict) return;
    const fields = new FormData(event.currentTarget);
    const comment = String(fields.get("comment") ?? "").trim();
    const target = String(fields.get("target") ?? "").trim();
    if (!comment) return;
    const body = {
      expectedVersion: version,
      comment,
      ...(target ? { target } : {}),
      ...(detail.plan?.payload.budgetEur !== undefined && { fingerprint: result.fingerprint }),
    };
    await change(t("candidate.attaching"), "annotation", body);
  }
  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result?.canReview || conflict) return;
    const fields = new FormData(event.currentTarget);
    await change(t("candidate.savingCheck"), "review", {
      expectedVersion: version,
      fingerprint: result.fingerprint,
      status: String(fields.get("status") ?? "not-run"),
      notes: String(fields.get("notes") ?? "").trim(),
    });
  }
  async function decide(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!navigator.onLine || busy || decisionRefreshPending || !result?.canDecide || conflict)
      return;
    const { submitter } = event.nativeEvent as SubmitEvent;
    if (!(submitter instanceof HTMLButtonElement)) return;
    const outcome = submitter.value;
    if (
      (outcome !== "accepted" && outcome !== "correction_requested") ||
      (outcome === "accepted" && (!result.canAccept || unavailableTask))
    )
      return;
    const fields = new FormData(event.currentTarget);
    const taskChoice = outcome === "accepted" ? fields.get("acceptedTask") : null;
    const acceptedTask = taskOptions.find(({ value }) => value === taskChoice)?.task;
    if (taskChoice && !acceptedTask) return;
    await change(t("candidate.savingDecision"), "decision", {
      expectedVersion: version,
      fingerprint: result.fingerprint,
      outcome,
      note: String(fields.get("note") ?? "").trim(),
      ...(acceptedTask ? { acceptedTask } : {}),
    });
  }
  async function change(label: string, action: "annotation" | "review" | "decision", body: object) {
    const command = { ...body, requestKey: commandKey(keys.current, action, body) };
    const run = action === "decision" ? performDecision : perform;
    if (collaboration) {
      // The acknowledged write settles the outcome. Only the write may leave it unknown.
      const written = await run(
        label,
        (client) => client.e5.change(id, action, command),
        () => setDraft(undefined),
      );
      if (written)
        await (action === "decision" ? performReadback : perform)(
          label,
          (client) => client.e6.collaboration(id),
          collaboration.adopt,
        );
      return;
    }
    await run(
      label,
      async (client) => checkedResult(await client.e5.change(id, action, command)),
      setResult,
    );
  }
  return (
    <section className="workflow-section" aria-label={t("candidate.label")}>
      <div className="section-heading">
        <h3>{t("candidate.label")}</h3>
        <button
          className="button secondary"
          type="button"
          disabled={busy}
          onClick={() => void (collaboration ? collaboration.refresh() : loadResult())}
        >
          {t("candidate.refresh")}
        </button>
      </div>
      {(stale || (result && result.expectedVersion !== version)) && (
        <p className="workflow-warning" aria-live="polite">
          {t("candidate.requestChanged")}
        </p>
      )}
      {result && (
        <>
          <p>
            {t("candidate.prepared", { revision: result.requestRevision, screen: result.screen })}{" "}
            <code>{result.route}</code>
          </p>
          {!result.available && (
            <p className="workflow-warning" aria-live="polite">
              {t("candidate.buildUnavailable")}
            </p>
          )}
          {registry && collaboration && (
            <BuildRegistry
              registry={registry}
              source={registryPath}
              busy={busy}
              actor={actor}
              mandates={
                <WorkflowE6Mandates
                  registry={registry}
                  members={members}
                  authorId={detail.author.id}
                  identityId={identityId}
                  busy={busy || registry.expectedVersion !== version}
                  actor={actor}
                  save={saveMandates}
                  refresh={collaboration.refresh}
                />
              }
              select={selectCorrected}
              preview={() =>
                perform(t("candidate.preparingHistory"), (client) => client.e6.previewFirst(id))
              }
            />
          )}
          {draft &&
            (conflict || (!result.canAnnotate && !result.canReview && !result.canDecide)) && (
              <div className="workflow-warning" aria-live="polite">
                <p>{t("candidate.draftKept")}</p>
                {Object.entries(draft.values)
                  .filter(([name, value]) => name !== "acceptedTask" && value)
                  .map(([name, value]) => (
                    <p className="workflow-text" key={name}>
                      {value}
                    </p>
                  ))}
                {conflict && (
                  <p>
                    {t("candidate.examined")} <code>{draft.build}</code>{" "}
                    {t("candidate.examinedVersion", { version: draft.version })}{" "}
                    <code>{result.candidate.sourceSha}</code>{" "}
                    {t("candidate.currentVersion", { version: result.expectedVersion })}
                  </p>
                )}
                {conflict && (result.canAnnotate || result.canReview || result.canDecide) && (
                  <button
                    className="button secondary"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        fingerprint: result.fingerprint,
                        build: result.candidate.sourceSha,
                        version,
                        values: { ...draft.values, acceptedTask: "" },
                      })
                    }
                  >
                    {t("candidate.resume")}
                  </button>
                )}
              </div>
            )}
          <div className="e5-builds">
            {(["base", "candidate"] as const).map((build) => {
              if (build === "candidate" && !result.annotationCurrent && !registry) return null;
              const before = build === "base";
              return (
                <section
                  key={result[build].sha256}
                  aria-label={t(before ? "candidate.versionBefore" : "candidate.versionAfter")}
                >
                  <h4>{t(before ? "candidate.headingBefore" : "candidate.headingAfter")}</h4>
                  {result.available && (
                    <>
                      <Capture
                        source={
                          build === "candidate" && registry
                            ? `${registryPath}/captures/${registry.current}`
                            : `${path}/captures/${build}`
                        }
                        build={result[build]}
                        label={t(before ? "candidate.captureBefore" : "candidate.captureAfter")}
                      />
                      <OpenPreview
                        key={result.fingerprint}
                        name={t(before ? "candidate.nameBefore" : "candidate.nameAfter")}
                        busy={busy}
                        prepare={() =>
                          perform(t("candidate.preparingPreview"), (client) =>
                            client.e5.preview(
                              build,
                              id,
                              build === "candidate" && registry
                                ? result.candidate.sha256
                                : undefined,
                            ),
                          )
                        }
                      />
                    </>
                  )}
                </section>
              );
            })}
          </div>
          <h4>{t("candidate.screenComment")}</h4>
          {result.annotation && (
            <div>
              <p className="workflow-text">{result.annotation.comment}</p>
              {result.annotation.target && (
                <p>{t("candidate.chosenTarget", { target: result.annotation.target })}</p>
              )}
              <p className="hint">
                {t("candidate.annotationMeta", {
                  revision: result.annotation.requestRevision,
                  name: actor(result.annotation.actorId),
                })}{" "}
                <time>{result.annotation.at}</time>
              </p>
            </div>
          )}
          {result.canAnnotate && (
            <form className="stack" onSubmit={(event) => void annotate(event)}>
              <fieldset disabled={busy}>
                <label className="field">
                  {t("candidate.screenComment")}
                  <textarea name="comment" maxLength={2048} required {...field("comment")} />
                </label>
                <label className="field">
                  {t("candidate.targetField")}
                  <input name="target" maxLength={200} {...field("target")} />
                  {registry && <small>{t("candidate.targetHint")}</small>}
                </label>
                <button className="button secondary" type="submit" disabled={conflict}>
                  {t("candidate.attach")}
                </button>
              </fieldset>
            </form>
          )}
          {!result.annotationCurrent && !result.canAnnotate && !registry?.firstAnnotation && (
            <p className="hint">{t("candidate.awaitingComment")}</p>
          )}
          {(result.annotationCurrent || registry) && (
            <details>
              <summary>{t("candidate.sources")}</summary>
              <dl>
                <dt>{t("candidate.digestBefore")}</dt>
                <dd>
                  <code>{result.base.sha256}</code>
                </dd>
                <dt>{t("candidate.digestAfter")}</dt>
                <dd>
                  <code>{result.candidate.sha256}</code>
                </dd>
              </dl>
              <button
                className="button secondary"
                type="button"
                disabled={busy || !result.available}
                onClick={() =>
                  void perform(
                    t("candidate.readingDiff"),
                    (client) => client.e5.diff(id, registry ? result.candidate.sha256 : undefined),
                    (text) => setDiff({ sha256: result.candidate.sha256, text }),
                  )
                }
              >
                {t("candidate.loadDiff")}
              </button>
              {diff?.sha256 === result.candidate.sha256 && (
                <pre className="workflow-text">{diff.text}</pre>
              )}
            </details>
          )}
          <section className="workflow-section" aria-label={t("candidate.check")}>
            <h4>{t("candidate.check")}</h4>
            <p className="workflow-state">
              {result.proof ? t(`candidate.proof.${result.proof.status}`) : t("candidate.noCheck")}
            </p>
            {result.proof && (
              <div>
                <p>
                  {actor(result.proof.actorId)} · <time>{result.proof.at}</time>
                </p>
                <p className="workflow-text">{result.proof.notes}</p>
                <details>
                  <summary>{t("candidate.checkReference")}</summary>
                  <code>{result.proof.fingerprint}</code>
                </details>
              </div>
            )}
            <h5>{t("candidate.criteria")}</h5>
            <ul>
              {result.criteria.map((criterion, index) => (
                <li key={`${index}:${criterion}`}>{criterion}</li>
              ))}
            </ul>
            <RecetteChecks
              projectId={projectId}
              plan={detail.plan}
              approved={detail.decision?.status === "approved"}
              // The workspace lists the 100 most recently updated requests: an older decision
              // shows a generic label, and its link still opens it.
              titleOf={(requestId) =>
                requests.find((request) => request.id === requestId)?.title ??
                t("planReferences.decision")
              }
            />
            <h5>{t("candidate.limits")}</h5>
            <ul>
              {result.limits.map((limit) => (
                <li key={limit}>{limit}</li>
              ))}
            </ul>
            {result.canReview && (
              <form className="stack" onSubmit={(event) => void review(event)}>
                <fieldset disabled={busy}>
                  <label className="field">
                    {t("candidate.checkStatus")}
                    <select
                      name="status"
                      defaultValue={collaboration ? undefined : "not-run"}
                      {...field("status", "not-run")}
                    >
                      {(["not-run", "passed", "failed"] as const).map((status) => (
                        <option key={status} value={status}>
                          {t(`candidate.proof.${status}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    {t("candidate.checkNotes")}
                    <textarea name="notes" maxLength={4096} required {...field("notes")} />
                  </label>
                  <button className="button secondary" type="submit" disabled={conflict}>
                    {decision?.valid ? t("candidate.replaceCheck") : t("candidate.recordCheck")}
                  </button>
                </fieldset>
              </form>
            )}
          </section>
          {(() => {
            const outcome = candidateOutcome(decision, commandOutcome);
            const mine = decision?.actorId === identityId;
            // API-S5-3: the result names the decider even without the E6 registry.
            const deciderId =
              decision?.actorId ?? registry?.decider.actorId ?? result.deciderId ?? undefined;
            const decider = deciderId ? actor(deciderId) : undefined;
            // One plain sentence first, naming the person; all of it comes from server facts.
            const lead =
              outcome === "unknown" ? (
                t("candidate.lead.unknown")
              ) : outcome === "recorded" ? (
                t("candidate.lead.recorded")
              ) : outcome === "approved" || outcome === "refused" ? (
                <>
                  {mine
                    ? t(
                        outcome === "approved"
                          ? "candidate.lead.acceptedYou"
                          : "candidate.lead.correctionYou",
                      )
                    : t(
                        outcome === "approved"
                          ? "candidate.lead.accepted"
                          : "candidate.lead.correction",
                        { name: decider ?? t("actor.unknown") },
                      )}
                </>
              ) : outcome === "stale" && decision ? (
                t("candidate.lead.stale", {
                  name: decider ?? t("actor.unknown"),
                  revision: decision.requestRevision,
                })
              ) : result.canDecide ? (
                t("candidate.lead.decide")
              ) : decider ? (
                t("candidate.lead.waitingFor", { name: decider })
              ) : (
                t("candidate.lead.waiting")
              );
            // An unknown outcome still names who acts next, from the server's current facts.
            const next =
              outcome === "recorded"
                ? t("candidate.next.recorded")
                : outcome === "approved"
                  ? t("candidate.next.accepted")
                  : outcome === "refused"
                    ? t("candidate.next.correction")
                    : result.canDecide
                      ? t("candidate.next.you")
                      : outcome === "stale"
                        ? t("candidate.next.stale")
                        : decider
                          ? t("candidate.next.decider", { name: decider })
                          : t("candidate.next.designated");
            return (
              <DecisionCard
                label={t("candidate.decision")}
                outcome={outcome}
                version={String(result.requestRevision)}
                lead={lead}
                leadRef={decisionStatus}
                quote={outcome === "approved" || outcome === "refused" ? decision?.note : undefined}
                next={next}
                proof={[
                  {
                    term: t("candidate.fact.revision"),
                    value: fmt.number(result.requestRevision),
                  },
                  {
                    term: t("candidate.fact.screen"),
                    value: (
                      <>
                        {result.screen} <code>{result.route}</code>
                      </>
                    ),
                  },
                  {
                    term: t("candidate.fact.candidate"),
                    value: (
                      <>
                        <Digest
                          value={result.candidate.sourceSha}
                          term={t("candidate.fact.candidate")}
                          size={7}
                        />{" "}
                        <Digest value={result.candidate.sha256} term={t("candidate.fact.digest")} />
                      </>
                    ),
                  },
                  {
                    term: t("candidate.fact.base"),
                    value: (
                      <Digest
                        value={result.base.sourceSha}
                        term={t("candidate.fact.base")}
                        size={7}
                      />
                    ),
                  },
                  ...(result.proof
                    ? [
                        {
                          term: t("candidate.checkReference"),
                          value: (
                            <Digest
                              value={result.proof.fingerprint}
                              term={t("candidate.checkReference")}
                            />
                          ),
                        },
                      ]
                    : []),
                  ...(decision?.acceptedTask
                    ? [
                        {
                          term: t("candidate.fact.task"),
                          value: t("candidate.taskOf", {
                            task: decision.acceptedTask.taskKey,
                            revision: decision.acceptedTask.planRevision,
                          }),
                        },
                      ]
                    : []),
                ]}
              >
                {result.canDecide && (
                  <form
                    ref={decisionForm}
                    className="decision-form"
                    onSubmit={(event) => void decide(event)}
                  >
                    <label className="field">
                      {t("candidate.note")}
                      <textarea
                        name="note"
                        maxLength={2048}
                        required
                        readOnly={busy}
                        {...field("note")}
                      />
                    </label>
                    {result.canAccept && (taskOptions.length > 0 || unavailableTask) && (
                      <label className="field">
                        {t("candidate.taskField")}
                        <select
                          key={`${result.fingerprint}:${plan?.revision}`}
                          name="acceptedTask"
                          defaultValue={collaboration ? undefined : ""}
                          disabled={busy || conflict}
                          {...field("acceptedTask")}
                        >
                          <option value="">{t("candidate.noTask")}</option>
                          {unavailableTask && (
                            <option value={selectedTask} disabled>
                              {t("candidate.taskUnavailable")}
                            </option>
                          )}
                          {taskOptions.map(({ value, title, task }) => (
                            <option key={value} value={value}>
                              {title} ({task.taskKey})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {decisionRefreshPending && (
                      <p className="hint" aria-live="polite">
                        {t("candidate.refreshingRights")}
                      </p>
                    )}
                    <Actions
                      locked={busy || decisionRefreshPending || conflict}
                      actions={[
                        {
                          value: "accepted",
                          label: t("candidate.accept"),
                          primary: result.canAccept && !unavailableTask && outcome !== "unknown",
                          locked: !result.canAccept || unavailableTask,
                          describedBy: result.canAccept ? undefined : acceptReason,
                        },
                        {
                          value: "correction_requested",
                          label: t("candidate.requestCorrection"),
                          refusal: true,
                        },
                      ]}
                    />
                    {!result.canAccept && (
                      <p className="hint" id={acceptReason}>
                        {t("candidate.acceptNeeds")}
                      </p>
                    )}
                  </form>
                )}
              </DecisionCard>
            );
          })()}
        </>
      )}
    </section>
  );
}
