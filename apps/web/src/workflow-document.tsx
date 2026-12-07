import {
  type E3RequestDto,
  type E3RolesResponse,
  E6DocumentCommandSchema,
  type E6DocumentResponseSchema,
  type E6DocumentRevisionResponseSchema,
} from "@crewmunk/contracts";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ApiError } from "./api";
import { t } from "./i18n";
import {
  type ReadReferencedPlanTask,
  type WorkflowClient,
  createWorkflowClient,
} from "./workflow-api";
import { ArchitectureReference } from "./workflow-architecture";
import { commandKey, invalidReturn } from "./workflow-values";

type Props = {
  projectId: string;
  requestId: string;
  requestVersion: number;
  refresh: number;
  signal: AbortSignal;
  members: E3RolesResponse["assignments"];
  busy: boolean;
  activeChannel: boolean;
  architectureChannel: boolean;
  plan: E3RequestDto["plan"];
  onReadTask: ReadReferencedPlanTask;
  /** A first value shown before the read settles (server render and tests). */
  initialDocument?: DocumentState;
};
type DocumentState = ReturnType<typeof E6DocumentResponseSchema.parse>;
type DocumentEvent = DocumentState["history"][number];
type Draft = ReturnType<typeof E6DocumentRevisionResponseSchema.parse>["draft"];
type ReferenceFields = {
  kind: "adr" | "contract";
  taskKey: string;
  commitSha: string;
  path: string;
};
function newest(current: DocumentState | undefined, next: DocumentState) {
  if (current && (current.version > next.version || current.requestVersion > next.requestVersion))
    return current;
  return next;
}

function documentHistory(entries: DocumentState["history"]) {
  let draft: Extract<DocumentEvent, { kind: "draft" }> | undefined;
  // Decisions use the current draft in the complete, version-ordered journal.
  return entries
    .map((event) => {
      if (event.kind === "draft") draft = event;
      if (event.kind !== "review" && event.kind !== "accept")
        return { event, draftLabel: undefined };
      const draftLabel =
        draft && draft.version < event.version && draft.sha256 === event.sha256
          ? t("document.draftNumber", { version: String(draft.version) })
          : t("document.draftUnknown");
      return { event, draftLabel };
    })
    .reverse();
}

/** The deliverable's log; its entries mount only while it is open. */
export function DocumentHistory({
  history,
  open,
  onOpenChange,
  memberName,
  disabled,
  onRead,
  children,
}: {
  history: DocumentState["history"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memberName: (id: string) => string;
  disabled: boolean;
  onRead: (version: number) => void;
  children?: ReactNode;
}) {
  return (
    // Controlled, so a remounted <details> shows the same state that mounts the entries.
    <details open={open} onToggle={(event) => onOpenChange(event.currentTarget.open)}>
      <summary>{t("document.history")}</summary>
      {open && (
        <ol>
          {documentHistory(history).map(({ event, draftLabel }) => (
            <li key={event.version}>
              {t(
                event.kind === "review"
                  ? event.outcome === "approved"
                    ? "document.event.approved"
                    : "document.event.changes"
                  : `document.event.${event.kind}`,
              )}{" "}
              · {t("document.eventNumber", { version: String(event.version) })}
              {draftLabel && ` · ${draftLabel}`} · {memberName(event.actorId)}
              {"current" in event && !event.current && ` · ${t("document.historical")}`}
              {"withoutIndependentReview" in event &&
                event.withoutIndependentReview &&
                (event.kind === "accept" || event.outcome === "approved") &&
                ` · ${t("document.withoutIndependentReview")}`}
              {event.kind === "review" && event.note && <p>{event.note}</p>}
              {event.kind === "mandate" && (
                <p>
                  {t("document.mandateEvent", {
                    reviewer: memberName(event.reviewerId),
                    acceptor: memberName(event.acceptorId),
                  })}
                </p>
              )}
              {event.kind === "draft" && (
                <button
                  className="button secondary"
                  type="button"
                  disabled={disabled}
                  onClick={() => onRead(event.version)}
                >
                  {t("document.readDraft", { version: String(event.version) })}
                </button>
              )}
            </li>
          ))}
        </ol>
      )}
      {children}
    </details>
  );
}

export function WorkflowDocument({
  projectId,
  requestId,
  requestVersion,
  refresh,
  signal,
  members,
  busy,
  activeChannel,
  architectureChannel,
  plan,
  onReadTask,
  initialDocument,
}: Props) {
  const [document, setDocument] = useState<DocumentState | undefined>(initialDocument);
  const [showArchive, setShowArchive] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readRequired, setReadRequired] = useState(false);
  const readGeneration = useRef(0);
  const actionBusy = useRef(false);
  const status = useRef<HTMLOutputElement>(null);
  const decisionId = useId();
  const historicalHeading = useRef<HTMLHeadingElement>(null);
  const reading = activeChannel || showArchive;
  const disabled = busy || saving;
  const [snapshot, setSnapshot] = useState<Draft>();
  const [error, setError] = useState("");
  const [inputError, setInputError] = useState("");
  const [reload, setReload] = useState(0);
  const [edits, setEdits] = useState<{
    context: string;
    text?: string;
    reviewer?: string;
    acceptor?: string;
    note?: string;
    architecture?: ReferenceFields;
  }>();
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const context = document
    ? `${document.requestVersion}/${document.version}/${document.basis ?? ""}`
    : "";
  const stale = Boolean(edits && edits.context !== context);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Request edits, project revisions and manual refresh trigger a new read.
  useEffect(() => {
    if (!reading || signal.aborted) return;
    const abort = new AbortController();
    const active = AbortSignal.any([signal, abort.signal]);
    const client = createWorkflowClient(projectId, active);
    const generation = ++readGeneration.current;
    void client.document
      .current(requestId)
      .then((value) => {
        if (active.aborted || generation !== readGeneration.current) return;
        setDocument((current) => newest(current, value));
        setError("");
        setReadRequired(false);
      })
      .catch((cause: unknown) => {
        if (active.aborted || generation !== readGeneration.current) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          setDocument(undefined);
          setSnapshot(undefined);
          setEdits(undefined);
          keys.current.clear();
        }
        setError(cause instanceof ApiError ? cause.message : t("document.unavailable"));
      });
    return () => abort.abort();
  }, [projectId, requestId, requestVersion, refresh, signal, reload, reading]);

  useEffect(() => {
    if (snapshot) historicalHeading.current?.focus();
  }, [snapshot]);

  async function execute<T>(run: (client: WorkflowClient) => Promise<T>) {
    if (actionBusy.current || disabled || signal.aborted) return undefined;
    actionBusy.current = true;
    setSaving(true);
    try {
      return await run(createWorkflowClient(projectId, signal));
    } catch (cause) {
      if (!signal.aborted) {
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          setDocument(undefined);
          setSnapshot(undefined);
        }
        setInputError(cause instanceof ApiError ? cause.message : t("document.commandUnavailable"));
        setReload((value) => value + 1);
      }
      return undefined;
    } finally {
      actionBusy.current = false;
      setSaving(false);
    }
  }

  function edit(value: Partial<Omit<NonNullable<typeof edits>, "context">>) {
    setInputError("");
    setEdits((current) => ({ ...current, context: current?.context ?? context, ...value }));
  }

  const ready =
    document && !stale && !error && !readRequired && document.requestVersion === requestVersion;
  async function submit(intent: Record<string, unknown>) {
    if (!document || !ready || disabled || signal.aborted) return;
    const body = {
      ...intent,
      expectedVersion: document.version,
      expectedRequestVersion: document.requestVersion,
    };
    const parsed = E6DocumentCommandSchema.safeParse({
      ...body,
      requestKey: commandKey(keys.current, String(intent.kind), body),
    });
    if (!parsed.success) {
      setInputError(t("document.invalid"));
      return;
    }
    setInputError("");
    const updated = await execute((client) => client.document.execute(requestId, parsed.data));
    if (signal.aborted) return;
    if (updated) {
      const kind = parsed.data.kind;
      // The successful mutation can precede a later change of rights at the same version.
      readGeneration.current++;
      setReadRequired(true);
      setReload((value) => value + 1);
      setEdits((current) => {
        if (!current) return undefined;
        const remaining = {
          context: current.context,
          text: kind === "draft" ? undefined : current.text,
          reviewer: kind === "mandate" ? undefined : current.reviewer,
          acceptor: kind === "mandate" ? undefined : current.acceptor,
          note: kind === "review" ? undefined : current.note,
          architecture: kind === "draft" ? undefined : current.architecture,
        };
        return [
          remaining.text,
          remaining.reviewer,
          remaining.acceptor,
          remaining.note,
          remaining.architecture,
        ].some((value) => value !== undefined)
          ? remaining
          : undefined;
      });
      keys.current.delete(kind);
      status.current?.focus();
    }
  }

  async function showVersion(version: number) {
    const value = await execute((client) => client.document.revision(requestId, version));
    if (value && !signal.aborted) setSnapshot(value.draft);
  }

  // D37: the server lists who may take each step and suggests one (a manager first); the client
  // adds no rule of its own. An older server sends no list: the members holding the right.
  const approvers = document?.approvers;
  const reviewerId =
    edits?.reviewer ?? document?.mandate?.reviewerId ?? approvers?.review.suggestedId ?? "";
  const acceptorId =
    edits?.acceptor ?? document?.mandate?.acceptorId ?? approvers?.accept.suggestedId ?? "";
  const draftText = edits?.text ?? document?.draft?.text ?? "";
  const note = edits?.note ?? "";
  const existing = document?.draft?.architecture;
  const architecture: ReferenceFields = edits?.architecture ?? {
    kind: existing?.kind ?? "adr",
    taskKey:
      existing?.task.requestId === requestId && existing.task.planRevision === plan?.revision
        ? existing.task.taskKey
        : "",
    commitSha: existing?.code.commitSha ?? "",
    path: existing?.code.path ?? "",
  };
  function changeReference(value: Partial<ReferenceFields>) {
    edit({ architecture: { ...architecture, ...value } });
  }
  const hasDraft = Boolean(document?.draft);
  const currentProof =
    document?.draft && document.basis
      ? { sha256: document.draft.sha256, basis: document.basis }
      : undefined;
  const hasDecision = currentProof && (document?.actions.review || document?.actions.accept);
  const memberName = (id: string) =>
    members.find(({ user }) => user.id === id)?.user.name ?? t("document.memberUnknown");
  const candidates = (step: "review" | "accept") =>
    approvers
      ? approvers[step].candidateIds.map((id) => ({ id, name: memberName(id) }))
      : members
          .filter(({ capabilities }) => capabilities.includes(`project.${step}_document`))
          .map(({ user }) => ({ id: user.id, name: user.name }));
  const suggested = (step: "review" | "accept") => {
    const id = approvers?.[step].suggestedId;
    return id ? <p className="hint">{t("document.suggested", { name: memberName(id) })}</p> : null;
  };
  const alone = (step: "review" | "accept") =>
    approvers?.[step].requesterOnly ? <p className="hint">{t("document.youAlone")}</p> : null;

  if (!reading)
    return (
      <button
        className="button secondary"
        type="button"
        disabled={disabled}
        onClick={() => setShowArchive(true)}
      >
        {t("document.archive")}
      </button>
    );
  return (
    <section className="workflow-document" aria-label={t("document.title")}>
      <header className="section-heading">
        <h3>{t("document.title")}</h3>
        <button
          className="button secondary"
          type="button"
          disabled={disabled}
          onClick={() => setReload((value) => value + 1)}
        >
          {t("document.refresh")}
        </button>
      </header>
      {(error || inputError) && (
        <p role="alert" className="error">
          {error || inputError}
        </p>
      )}
      {!document && !error && <output>{t("document.loading")}</output>}
      {document && (
        <>
          <div className="workflow-document-status">
            <output ref={status} tabIndex={-1}>
              {t(`document.status.${document.status}`)}
            </output>
            {hasDecision && ready && !disabled && (
              <a className="workflow-decision-shortcut" href={`#${decisionId}`}>
                {t(document.actions.review ? "document.giveReview" : "document.goAccept")}
              </a>
            )}
          </div>
          {activeChannel && hasDraft && !currentProof && (
            <p className="workflow-warning">{t("document.refreshBeforeReview")}</p>
          )}
          {stale && (
            <div className="workflow-warning">
              <output>{t("document.changed")}</output>{" "}
              <button
                className="button secondary"
                type="button"
                disabled={disabled}
                onClick={() => setEdits((current) => current && { ...current, context })}
              >
                {t("document.resume")}
              </button>
            </div>
          )}
          <div className="workflow-reading-layout">
            {document.draft && (
              <article
                className="iris-paper workflow-sheet workflow-document-page"
                aria-label={t("document.current")}
              >
                <h4>{t("document.currentVersion", { version: String(document.draft.version) })}</h4>
                <pre className="workflow-document-text">{document.draft.text}</pre>
                {existing && (
                  <ArchitectureReference
                    key={document.draft.version}
                    reference={existing}
                    busy={disabled}
                    onReadTask={onReadTask}
                  />
                )}
                <div className="workflow-document-proof">
                  <span>{t("document.sha")}</span>
                  <code>{document.draft.sha256}</code>
                </div>
              </article>
            )}
            {(document.mandate || hasDecision) && (
              <aside
                className="workflow-reading-actions"
                id={decisionId}
                tabIndex={-1}
                aria-label={t("document.decision")}
              >
                {document.mandate && (
                  <ul aria-label={t("document.mandates")}>
                    <li>
                      {t("document.reviewBy", { name: memberName(document.mandate.reviewerId) })}
                    </li>
                    <li>
                      {t("document.acceptBy", { name: memberName(document.mandate.acceptorId) })}
                    </li>
                  </ul>
                )}
                {document.actions.review && currentProof && (
                  <fieldset disabled={disabled || !ready}>
                    <legend>{t("document.review")}</legend>
                    {alone("review")}
                    <label className="field">
                      {t("document.note")}
                      <textarea
                        maxLength={2048}
                        rows={3}
                        value={note}
                        onChange={(event) => edit({ note: event.target.value })}
                      />
                    </label>
                    <div className="button-row">
                      <button
                        className="button primary"
                        type="button"
                        onClick={() =>
                          void submit({
                            kind: "review",
                            ...currentProof,
                            outcome: "approved",
                            note,
                          })
                        }
                      >
                        {t("document.approve")}
                      </button>
                      <button
                        className="button secondary"
                        type="button"
                        disabled={!note.trim()}
                        onClick={() =>
                          void submit({
                            kind: "review",
                            ...currentProof,
                            outcome: "changes_requested",
                            note,
                          })
                        }
                      >
                        {t("document.requestChanges")}
                      </button>
                    </div>
                  </fieldset>
                )}
                {document.actions.accept && currentProof && alone("accept")}
                {document.actions.accept && currentProof && (
                  <button
                    className="button primary"
                    type="button"
                    disabled={disabled || !ready}
                    onClick={() => void submit({ kind: "accept", ...currentProof })}
                  >
                    {t("document.accept")}
                  </button>
                )}
              </aside>
            )}
          </div>
          {document.actions.draft && (
            <form
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                if (architectureChannel && !plan) return;
                void submit({
                  kind: "draft",
                  text: draftText,
                  ...(architectureChannel &&
                    plan && {
                      architecture: {
                        kind: architecture.kind,
                        task: {
                          requestId,
                          planRevision: plan.revision,
                          taskKey: architecture.taskKey,
                        },
                        code: { commitSha: architecture.commitSha, path: architecture.path },
                      },
                    }),
                });
              }}
            >
              <fieldset disabled={disabled || !ready}>
                <legend>{t("document.writing")}</legend>
                {architectureChannel && (
                  <>
                    <label className="field">
                      {t("document.kind")}
                      <select
                        value={architecture.kind}
                        onChange={(event) =>
                          changeReference({
                            kind: event.target.value === "contract" ? "contract" : "adr",
                          })
                        }
                      >
                        <option value="adr">{t("arch.kind.adr")}</option>
                        <option value="contract">{t("arch.kind.contract")}</option>
                      </select>
                    </label>
                    <label className="field">
                      {t("document.task")}
                      <select
                        required
                        value={architecture.taskKey}
                        onChange={(event) => changeReference({ taskKey: event.target.value })}
                      >
                        <option value="">{t("document.chooseTask")}</option>
                        {plan?.payload.tasks.map((task) => (
                          <option key={task.key} value={task.key}>
                            {task.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    {!plan && <p>{t("document.needPlan")}</p>}
                    <label className="field">
                      {t("document.commit")}
                      <input
                        required
                        pattern="[a-f0-9]{40}"
                        value={architecture.commitSha}
                        onChange={(event) => changeReference({ commitSha: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      {t("document.path")}
                      <input
                        required
                        maxLength={512}
                        value={architecture.path}
                        onChange={(event) => changeReference({ path: event.target.value })}
                      />
                    </label>
                  </>
                )}
                <label className="field">
                  {t("document.text")}
                  <textarea
                    rows={8}
                    required
                    maxLength={16_384}
                    value={draftText}
                    onChange={(event) => edit({ text: event.target.value })}
                  />
                </label>
                <button
                  className="button secondary"
                  type="submit"
                  disabled={architectureChannel && !plan}
                >
                  {t("document.saveDraft")}
                </button>
              </fieldset>
            </form>
          )}
          {document.actions.mandate && (
            <form
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                void submit({ kind: "mandate", reviewerId, acceptorId });
              }}
            >
              <fieldset disabled={disabled || !ready}>
                <legend>{t("document.assign")}</legend>
                <label className="field">
                  {t("document.reviewer")}
                  <select
                    required
                    value={reviewerId}
                    onChange={(event) => edit({ reviewer: event.target.value })}
                  >
                    <option value="">{t("document.chooseMember")}</option>
                    {candidates("review").map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                {suggested("review")}
                <label className="field">
                  {t("document.acceptor")}
                  <select
                    required
                    value={acceptorId}
                    onChange={(event) => edit({ acceptor: event.target.value })}
                  >
                    <option value="">{t("document.chooseMember")}</option>
                    {candidates("accept").map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                {suggested("accept")}
                {(approvers?.review.requesterOnly || approvers?.accept.requesterOnly) && (
                  <p className="hint">{t("document.requesterOnly")}</p>
                )}
                <button
                  className="button secondary"
                  type="submit"
                  // Whether one person may take both steps is the server's rule (D37).
                  disabled={!reviewerId || !acceptorId}
                >
                  {t("document.saveMandates")}
                </button>
              </fieldset>
            </form>
          )}
          {document.history.length > 0 && (
            <DocumentHistory
              history={document.history}
              open={historyOpen}
              onOpenChange={setHistoryOpen}
              memberName={memberName}
              disabled={disabled}
              onRead={(version) => void showVersion(version)}
            >
              {snapshot && (
                <article
                  className="iris-paper workflow-sheet workflow-document-page"
                  aria-label={t("document.historicalDraft")}
                >
                  <h4 ref={historicalHeading} tabIndex={-1}>
                    {t("document.historicalVersion", { version: String(snapshot.version) })}
                  </h4>
                  <pre className="workflow-document-text">{snapshot.text}</pre>
                  {snapshot.architecture && (
                    <ArchitectureReference
                      key={snapshot.version}
                      reference={snapshot.architecture}
                      onReadTask={onReadTask}
                      busy={disabled}
                    />
                  )}
                </article>
              )}
            </DocumentHistory>
          )}
        </>
      )}
    </section>
  );
}
