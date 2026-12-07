import type {
  AddMessageBody,
  AttachmentDto,
  AttemptDto,
  ConversationResponse,
  CreateAttemptBody,
  SourceVersionDto,
} from "@crewmunk/contracts";
import { E2ErrorMessages } from "@crewmunk/contracts";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { ApiError } from "./api";
import { errorMessage, t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import idleCore from "./iris-workshop-noyau.webp?inline";
import type { WorkshopSubmissionSource } from "./workflow-api";
import { createWorkshopClient } from "./workshop-api";
import { WorkshopAttempts } from "./workshop-attempts";
import { WorkshopPreviews } from "./workshop-previews";
import {
  type SelectedExcerpt,
  createDraftState,
  draftReducer,
  mergeAttemptUpdate,
  mergeWorkshopSnapshot,
  prepareAttachment,
  selectExcerpt,
} from "./workshop-values";

type Props = {
  projectId: string;
  initial: ConversationResponse;
  scopeSignal: AbortSignal;
  onRefused: (cause: unknown) => void;
  onPrepareSubmission?: (source: WorkshopSubmissionSource) => void;
};

export function WorkshopDetail({
  projectId,
  initial,
  scopeSignal,
  onRefused,
  onPrepareSubmission,
}: Props) {
  const id = initial.conversation.id;
  const [detail, setDetail] = useState(initial);
  const [draft, dispatchDraft] = useReducer(draftReducer, initial.draft, createDraftState);
  const [criterionKeys, setCriterionKeys] = useState(() =>
    initial.draft.criteria.map(() => crypto.randomUUID()),
  );
  const [messageText, setMessageText] = useState("");
  const messageReplay = useRef<AddMessageBody | null>(null);
  const admissionRequests = useRef(new Map<string, CreateAttemptBody>());
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [sources, setSources] = useState<SourceVersionDto[]>([]);
  const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [source, setSource] = useState<SourceVersionDto | null>(null);
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("");
  const [excerpts, setExcerpts] = useState<SelectedExcerpt[]>([]);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  const draftSaveButton = useRef<HTMLButtonElement>(null);
  const restoreDraftFocus = useRef(false);
  const generation = useRef(0);
  const context = useMemo(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([scopeSignal, controller.signal]);
    return { id, controller, signal, client: createWorkshopClient(projectId, signal) };
  }, [id, projectId, scopeSignal]);
  const busy = pending !== "";
  const draftNeedsSave = draft.dirty || draft.conflict;
  const summaryFields = [
    { label: t("request.objective"), value: draft.values.objective },
    { label: t("request.result"), value: draft.values.result },
    { label: t("workshop.criteria"), value: draft.values.criteria.join(" · ") },
    { label: t("workshop.impacts"), value: draft.values.impacts },
  ].filter(({ value }) => value.trim());

  const perform = useCallback(
    async <T,>(
      label: string,
      operation: (client: ReturnType<typeof createWorkshopClient>) => Promise<T>,
      apply: (value: T) => void,
      conflict?: () => void,
    ) => {
      const current = ++generation.current;
      if (context.signal.aborted) return;
      restoreDraftFocus.current = false;
      setPending(label);
      setError("");
      setNotice("");
      try {
        const result = await operation(context.client);
        if (current === generation.current && !context.signal.aborted) apply(result);
      } catch (cause) {
        if (current !== generation.current || context.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          context.controller.abort();
          setMessageText("");
          messageReplay.current = null;
          setFile(null);
          setSource(null);
          setExcerpts([]);
          if (fileInput.current) fileInput.current.value = "";
          onRefused(cause);
        } else {
          if (cause instanceof ApiError && cause.status === 409 && cause.code === "CONFLICT")
            conflict?.();
          setError(cause instanceof ApiError ? cause.message : t("workshop.unavailable"));
        }
      } finally {
        if (current === generation.current && !context.signal.aborted) setPending("");
      }
    },
    [context, onRefused],
  );

  useEffect(() => {
    void perform(
      t("workshop.loadingSources"),
      (client) => client.sources(),
      (data) => {
        setSources(data.sources);
        setSourcesLoaded(true);
      },
    );
    return () => {
      generation.current++;
      context.controller.abort();
    };
  }, [perform, context]);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  useEffect(() => {
    if (pending || !restoreDraftFocus.current) return;
    restoreDraftFocus.current = false;
    if (
      document.activeElement === document.body ||
      document.activeElement === draftSaveButton.current
    )
      draftSaveButton.current?.focus();
  }, [pending]);

  function saveMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!messageReplay.current || messageReplay.current.text !== messageText)
      messageReplay.current = {
        requestKey: crypto.randomUUID(),
        expectedRevision: detail.conversation.revision,
        text: messageText,
      };
    const body = messageReplay.current;
    void perform(
      t("workshop.savingMessage"),
      async (client) => {
        await client.addMessage(id, body);
        return client.conversation(id);
      },
      (data) => {
        setDetail(data);
        setMessageText("");
        messageReplay.current = null;
        setNotice(t("workshop.messageSaved"));
      },
    );
  }
  function recordAttempt(attempt: AttemptDto) {
    if (context.signal.aborted) return;
    setDetail((current) => ({
      ...current,
      attempts: [
        ...current.attempts.filter((item) => item.id !== attempt.id),
        mergeAttemptUpdate(
          current.attempts.find((known) => known.id === attempt.id),
          attempt,
        ),
      ],
    }));
  }
  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) {
      setError(t("workshop.chooseFile"));
      return;
    }
    const chosen = file;
    void perform(
      t("workshop.addingFile"),
      async (client) => {
        const body = await prepareAttachment(chosen);
        await client.uploadAttachment(id, body);
        return client.conversation(id);
      },
      (data) => {
        setDetail(data);
        setFile(null);
        if (fileInput.current) fileInput.current.value = "";
        setNotice(t("workshop.fileSaved"));
      },
    );
  }
  function download(attachment: AttachmentDto) {
    void perform(
      t("workshop.preparingDownload"),
      (client) => client.downloadAttachment(id, attachment.id),
      (blob) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        try {
          link.href = url;
          link.download = attachment.name;
          document.body.append(link);
          link.click();
        } finally {
          link.remove();
          URL.revokeObjectURL(url);
        }
        setNotice(t("workshop.downloadRequested"));
      },
    );
  }
  function revoke(attachment: AttachmentDto) {
    void perform(
      t("workshop.revokingFile"),
      async (client) => {
        await client.revokeAttachment(id, attachment.id);
        return client.conversation(id);
      },
      (data) => {
        setDetail(data);
        setNotice(t("workshop.fileRevoked"));
      },
    );
  }
  function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = { expectedRevision: draft.revision, ...draft.values };
    const button = draftSaveButton.current;
    let mayRestoreFocus = document.activeElement === button;
    const observeFocus = (focus: FocusEvent) => {
      if (
        focus.target instanceof Element &&
        focus.target !== document.body &&
        focus.target !== button
      )
        mayRestoreFocus = false;
    };
    const releaseFocusTracking = () => {
      document.removeEventListener("focusin", observeFocus);
      context.signal.removeEventListener("abort", releaseFocusTracking);
    };
    if (mayRestoreFocus) document.addEventListener("focusin", observeFocus);
    context.signal.addEventListener("abort", releaseFocusTracking, { once: true });
    void perform(
      t("workshop.savingDraft"),
      (client) => client.saveDraft(id, body),
      (response) => {
        restoreDraftFocus.current = mayRestoreFocus;
        dispatchDraft({ type: "saved", draft: response.draft });
        setCriterionKeys(response.draft.criteria.map(() => crypto.randomUUID()));
        setDetail((current) => ({
          ...current,
          draft: response.draft,
          conversation: { ...current.conversation, revision: response.conversationRevision },
        }));
        setNotice(t("workshop.draftSaved"));
      },
      () => dispatchDraft({ type: "conflict" }),
    ).finally(releaseFocusTracking);
  }
  function replaceDraft() {
    void perform(
      t("workshop.reloadingDraft"),
      (client) => client.conversation(id),
      (data) => {
        setDetail(data);
        dispatchDraft({ type: "replace", draft: data.draft });
        setCriterionKeys(data.draft.criteria.map(() => crypto.randomUUID()));
        setNotice(t("workshop.draftReplaced"));
      },
    );
  }
  function changeDraft(field: "objective" | "result" | "impacts", value: string) {
    dispatchDraft({ type: "edit", values: { ...draft.values, [field]: value } });
  }
  function chooseSource(value: SourceVersionDto) {
    setSource(value);
    setStart("0");
    setEnd("");
    setError("");
  }
  function addExcerpt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!source || context.signal.aborted) return;
    try {
      const next = selectExcerpt(source, Number(start), Number(end));
      if (excerpts.length >= 5)
        throw new ApiError(
          400,
          "LIMIT_EXCEEDED",
          errorMessage("LIMIT_EXCEEDED", E2ErrorMessages.LIMIT_EXCEEDED),
        );
      if (
        excerpts.some(
          (item) =>
            item.selection.sourceId === next.selection.sourceId &&
            item.selection.version === next.selection.version &&
            item.selection.start === next.selection.start &&
            item.selection.end === next.selection.end,
        )
      )
        throw new ApiError(400, "VALIDATION_ERROR", errorMessage("VALIDATION_ERROR"));
      setExcerpts((current) => [...current, next]);
      setNotice(t("workshop.excerptChosen"));
      setError("");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("workshop.excerptInvalid"));
    }
  }

  return (
    <div className="workshop-detail">
      {pending && <output className="hint">{pending}</output>}
      {notice && <output className="hint">{notice}</output>}
      {error && (
        <div className="error" role="alert" ref={alert} tabIndex={-1}>
          {error}
        </div>
      )}
      <div className="workshop-editors">
        <section className="workshop-exchange" aria-labelledby="workshop-messages-title">
          <h4 id="workshop-messages-title" tabIndex={-1}>
            {t("workshop.messages")}
          </h4>
          {detail.messages.length === 0 ? (
            <p className="hint">{t("workshop.noMessage")}</p>
          ) : (
            <ol className="workshop-messages workshop-chat">
              {detail.messages.map((message) => (
                <li key={message.id} data-author={message.role}>
                  <span className="permission">
                    {message.role === "user"
                      ? t("workshop.yourMessage")
                      : t("workshop.simulatedReply")}
                  </span>
                  <p className="workshop-text">{message.text || t("workshop.emptyMessage")}</p>
                </li>
              ))}
            </ol>
          )}
          <form className="stack workshop-composer" onSubmit={saveMessage}>
            <img className="workshop-core" src={idleCore} width={64} height={64} alt="" />
            <label className="field">
              {t("workshop.messageField")}
              <textarea
                rows={3}
                aria-describedby="workshop-message-hint"
                value={messageText}
                onChange={(event) => setMessageText(event.currentTarget.value)}
                disabled={busy}
              />
            </label>
            <p className="hint" id="workshop-message-hint">
              {t("workshop.messageHint")}
            </p>
            <button className="button primary" type="submit" disabled={busy}>
              {t("workshop.saveMessage")}
            </button>
          </form>
        </section>
        <section className="workshop-draft" aria-labelledby="workshop-draft-title">
          <h4 id="workshop-draft-title" tabIndex={-1}>
            {t("workshop.draft")}
          </h4>
          <p className="hint workshop-draft-status">
            {t("workshop.draftStatus", {
              revision: draft.revision,
              state: draft.conflict
                ? t("workshop.draftStale")
                : draft.dirty
                  ? t("workshop.draftDirty")
                  : t("workshop.draftSavedState"),
            })}
          </p>
          {!draftNeedsSave && (
            <>
              {summaryFields.length ? (
                <dl className="workshop-draft-summary">
                  {summaryFields.map(({ label, value }) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="hint">{t("workshop.summaryHint")}</p>
              )}
              <a className="button primary workshop-share-link" href="#workshop-share-title">
                {t("workshop.reviewShare")} <IrisIcon name="arrow" />
              </a>
              <p className="hint">{t("workshop.shareHint")}</p>
            </>
          )}
          <details className="workshop-draft-editor">
            <summary
              aria-disabled={draftNeedsSave || undefined}
              onClick={(event) => {
                if (draftNeedsSave) event.preventDefault();
              }}
              onKeyDown={(event) => {
                if (draftNeedsSave && (event.key === "Enter" || event.key === " "))
                  event.preventDefault();
              }}
            >
              {t("workshop.editDraft")}
            </summary>
            {draft.conflict && (
              <div className="error">
                <p>{t("workshop.draftConflict")}</p>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={replaceDraft}
                >
                  {t("workshop.replaceDraft")}
                </button>
              </div>
            )}
            <form className="stack" onSubmit={saveDraft}>
              <label className="field">
                {t("request.objective")}
                <textarea
                  rows={3}
                  value={draft.values.objective}
                  onChange={(event) => changeDraft("objective", event.currentTarget.value)}
                  disabled={busy}
                />
              </label>
              <label className="field">
                {t("request.result")}
                <textarea
                  rows={2}
                  value={draft.values.result}
                  onChange={(event) => changeDraft("result", event.currentTarget.value)}
                  disabled={busy}
                />
              </label>
              <fieldset className="workshop-criteria">
                <legend>{t("workshop.criteria")}</legend>
                {draft.values.criteria.map((criterion, index) => (
                  <div className="workshop-criterion" key={criterionKeys[index]}>
                    <label className="field">
                      {t("workshop.criterion", { number: index + 1 })}
                      <input
                        value={criterion}
                        onChange={(event) =>
                          dispatchDraft({
                            type: "edit",
                            values: {
                              ...draft.values,
                              criteria: draft.values.criteria.map((item, position) =>
                                position === index ? event.currentTarget.value : item,
                              ),
                            },
                          })
                        }
                        disabled={busy}
                      />
                    </label>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() => {
                        setCriterionKeys((current) =>
                          current.filter((_, position) => position !== index),
                        );
                        dispatchDraft({
                          type: "edit",
                          values: {
                            ...draft.values,
                            criteria: draft.values.criteria.filter(
                              (_, position) => position !== index,
                            ),
                          },
                        });
                      }}
                    >
                      {t("workshop.removeCriterion", { number: index + 1 })}
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy || draft.values.criteria.length >= 20}
                  onClick={() => {
                    setCriterionKeys((current) => [...current, crypto.randomUUID()]);
                    dispatchDraft({
                      type: "edit",
                      values: { ...draft.values, criteria: [...draft.values.criteria, ""] },
                    });
                  }}
                >
                  {t("workshop.addCriterion")}
                </button>
              </fieldset>
              <label className="field">
                {t("workshop.impacts")}
                <textarea
                  rows={2}
                  value={draft.values.impacts}
                  onChange={(event) => changeDraft("impacts", event.currentTarget.value)}
                  disabled={busy}
                />
              </label>
              <button
                className="button primary"
                type="submit"
                disabled={busy}
                ref={draftSaveButton}
              >
                {t("workshop.saveDraft")}
              </button>
            </form>
          </details>
        </section>
        <div className="workshop-references">
          <section className="workshop-detail-section" aria-labelledby="workshop-files-title">
            <h4 id="workshop-files-title">{t("workshop.files")}</h4>
            {detail.attachments.filter((item) => !item.revoked).length === 0 ? (
              <p className="hint">{t("workshop.noFile")}</p>
            ) : (
              <ul className="workshop-files">
                {detail.attachments
                  .filter((item) => !item.revoked)
                  .map((attachment) => (
                    <li key={attachment.id}>
                      <span>
                        {t("workshop.fileSize", {
                          name: attachment.name,
                          bytes: String(attachment.byteLength),
                        })}
                      </span>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy}
                        onClick={() => download(attachment)}
                      >
                        {t("workshop.download", { name: attachment.name })}
                      </button>
                      <button
                        type="button"
                        className="button danger"
                        disabled={busy}
                        onClick={() => revoke(attachment)}
                      >
                        {t("workshop.revoke", { name: attachment.name })}
                      </button>
                    </li>
                  ))}
              </ul>
            )}
            <form className="stack" onSubmit={upload}>
              <label className="field">
                {t("workshop.attach")}
                <input
                  type="file"
                  accept=".txt,.md,text/plain,text/markdown"
                  ref={fileInput}
                  onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}
                  disabled={busy}
                />
              </label>
              <p className="hint">{t("workshop.attachHint")}</p>
              <button type="submit" className="button secondary" disabled={busy || !file}>
                {t("workshop.attachFile")}
              </button>
            </form>
          </section>
          <section className="workshop-detail-section" aria-labelledby="workshop-sources-title">
            <h4 id="workshop-sources-title">{t("workshop.sources")}</h4>
            {sources.length === 0 ? (
              <p className="hint">
                {sourcesLoaded ? t("workshop.noSource") : t("workshop.sourcesNotLoaded")}
              </p>
            ) : (
              <ul className="project-list">
                {sources.map((item) => (
                  <li key={`${item.sourceId}:${item.version}`}>
                    <button
                      type="button"
                      className="project-link"
                      disabled={busy}
                      onClick={() => chooseSource(item)}
                      aria-pressed={
                        source?.sourceId === item.sourceId && source.version === item.version
                      }
                    >
                      {t("request.sourceVersion", { title: item.title, version: item.version })}
                    </button>
                    <p className="hint">
                      {item.status === "superseded"
                        ? t("workshop.superseded", { version: item.latestVersion })
                        : t("workshop.current")}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {source && (
              <div className="workshop-source">
                <h5>
                  {t("request.sourceVersion", { title: source.title, version: source.version })}
                </h5>
                <pre className="workshop-text">{source.text}</pre>
                <form className="stack" onSubmit={addExcerpt}>
                  <div className="workshop-range">
                    <label className="field">
                      {t("workshop.excerptStart")}
                      <input
                        type="number"
                        min={0}
                        max={Array.from(source.text).length}
                        step={1}
                        required
                        value={start}
                        onChange={(event) => setStart(event.currentTarget.value)}
                        disabled={busy}
                      />
                    </label>
                    <label className="field">
                      {t("workshop.excerptEnd")}
                      <input
                        type="number"
                        min={1}
                        max={Array.from(source.text).length}
                        step={1}
                        required
                        value={end}
                        onChange={(event) => setEnd(event.currentTarget.value)}
                        disabled={busy}
                      />
                    </label>
                  </div>
                  <p className="hint">{t("workshop.rangeHint")}</p>
                  <button type="submit" className="button secondary" disabled={busy}>
                    {t("workshop.chooseExcerpt")}
                  </button>
                </form>
              </div>
            )}
            {excerpts.length > 0 && (
              <section aria-labelledby="chosen-excerpts-title">
                <h5 id="chosen-excerpts-title">{t("workshop.chosenExcerpts")}</h5>
                <ul className="workshop-messages">
                  {excerpts.map((item, index) => (
                    <li
                      key={`${item.selection.sourceId}:${item.selection.version}:${item.selection.start}:${item.selection.end}`}
                    >
                      <p className="hint">
                        {t("workshop.excerpt", {
                          title: item.title,
                          version: item.selection.version,
                          start: String(item.selection.start),
                          end: String(item.selection.end),
                        })}
                      </p>
                      <pre className="workshop-text">{item.text}</pre>
                      <button
                        className="button secondary"
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          setExcerpts((current) =>
                            current.filter((_, position) => position !== index),
                          )
                        }
                      >
                        {t("workshop.removeExcerpt")}
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="hint">{t("workshop.excerptsHint")}</p>
              </section>
            )}
          </section>
        </div>
      </div>
      <WorkshopPreviews
        key={`${detail.conversation.revision}:${draft.revision}:${draft.dirty}:${draft.conflict}:${excerpts.map((item) => `${item.selection.sourceId}:${item.selection.version}:${item.selection.start}:${item.selection.end}`).join(";")}`}
        projectId={projectId}
        detail={detail}
        excerpts={excerpts}
        draftDirty={draftNeedsSave}
        disabled={busy}
        scopeSignal={context.signal}
        onRefused={onRefused}
        admissionRequests={admissionRequests.current}
        onAttempt={recordAttempt}
        onPrepareSubmission={onPrepareSubmission}
      />
      <WorkshopAttempts
        projectId={projectId}
        conversationId={id}
        attempts={detail.attempts}
        disabled={busy}
        scopeSignal={context.signal}
        onRefused={onRefused}
        onAttempt={recordAttempt}
        onDetail={(fresh) => {
          if (!context.signal.aborted)
            setDetail((current) => mergeWorkshopSnapshot(current, fresh));
        }}
      />
    </div>
  );
}
