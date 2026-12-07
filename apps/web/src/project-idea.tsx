import {
  E3SubmissionPayloadSchema,
  type E3SubmissionPreviewDto,
  type IdeaBriefContent,
  IdeaBriefContentSchema,
  type IdeaBriefResponse,
  type OrganizationDto,
  type ProjectDto,
  ReadyIdeaBriefContentSchema,
  canonicalJson,
  ideaSubmissionSource,
} from "@crewmunk/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";
import { type GitChoice, GitSourceFields } from "./project-git";
import { createWorkflowClient } from "./workflow-api";
import { WorkflowSubmissionPreview } from "./workflow-presentation";
import { bindSubmissionConfirmation, commandKey, invalidReturn } from "./workflow-values";

type Brief = NonNullable<IdeaBriefResponse["brief"]>;
type Failure = (cause: unknown, projectId?: string) => void;

function useIdeaAction(
  onFailure: Failure,
  projectId?: string,
  // Told at once, in the same event as the pending state, so a key pressed next already sees it.
  onPending?: (pending: boolean) => void,
) {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    onPending?.(true);
    setError("");
    try {
      await work(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (
        cause instanceof ApiError &&
        (cause.status === 401 || (projectId && [403, 404].includes(cause.status)))
      ) {
        onFailure(cause, projectId);
      } else {
        setError(cause instanceof Error ? cause.message : t("idea.unavailable"));
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setPending(false);
        onPending?.(false);
      }
    }
  }
  return { pending, error, run };
}

function readContent(form: HTMLFormElement) {
  const data = new FormData(form);
  const field = (name: string) => String(data.get(name) ?? "").trim();
  const content = IdeaBriefContentSchema.safeParse({
    audience: field("audience"),
    objective: field("objective"),
    result: field("result"),
    criteria: field("criteria")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  });
  if (!content.success) throw new Error(t("idea.invalidBrief"));
  return content.data;
}

function BriefFields({
  content,
  readOnly = false,
  folded = false,
}: { content?: IdeaBriefContent; readOnly?: boolean; folded?: boolean }) {
  const fields = useId();
  const need = (
    <label className="field">
      <span id={`${fields}-objective`}>{t("idea.need")}</span>
      <textarea
        aria-labelledby={`${fields}-objective`}
        name="objective"
        required
        readOnly={readOnly}
        defaultValue={content?.objective}
        maxLength={4096}
      />
    </label>
  );
  const rest = (
    <>
      <label className="field">
        <span id={`${fields}-audience`}>{t("idea.audience")}</span>
        <input
          aria-labelledby={`${fields}-audience`}
          name="audience"
          readOnly={readOnly}
          defaultValue={content?.audience}
          maxLength={4096}
        />
      </label>
      <label className="field">
        <span id={`${fields}-result`}>{t("idea.result")}</span>
        <textarea
          aria-labelledby={`${fields}-result`}
          name="result"
          readOnly={readOnly}
          defaultValue={content?.result}
          maxLength={4096}
        />
      </label>
      <label className="field">
        <span id={`${fields}-criteria`}>{t("idea.criteriaField")}</span>
        <textarea
          aria-labelledby={`${fields}-criteria`}
          name="criteria"
          readOnly={readOnly}
          defaultValue={content?.criteria.join("\n")}
        />
      </label>
    </>
  );
  // D46: the audience, first result and criteria are optional, so a new project folds them away.
  return (
    <>
      {need}
      {folded ? (
        <details>
          <summary>{t("shell.optionalDetails")}</summary>
          {rest}
        </details>
      ) : (
        rest
      )}
    </>
  );
}

function BriefFacts({ content }: { content: IdeaBriefContent }) {
  return (
    <dl className="workflow-facts">
      <dt>{t("idea.need")}</dt>
      <dd>{content.objective}</dd>
      <dt>{t("idea.audience")}</dt>
      <dd>{content.audience || t("idea.toSpecify")}</dd>
      <dt>{t("idea.result")}</dt>
      <dd>{content.result || t("idea.toSpecify")}</dd>
      <dt>{t("workshop.criteria")}</dt>
      <dd>
        {content.criteria.length ? (
          <ul>
            {content.criteria.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ul>
        ) : (
          t("idea.toSpecify")
        )}
      </dd>
    </dl>
  );
}

export function ProjectCreationForm({
  entry,
  organizations,
  disabled,
  onCreated,
  onCancel,
  onFailure,
  solo = false,
  firstRun = false,
  page = false,
  onPending,
}: {
  entry: "idea" | "git";
  organizations: OrganizationDto[];
  disabled: boolean;
  onCreated: (project: ProjectDto) => void;
  onCancel: () => void;
  onFailure: Failure;
  /** D11: a solo instance has no invited member. */
  solo?: boolean;
  /** D46: the screen of a person with no project: one question and one box. */
  firstRun?: boolean;
  /** L4: inside the "Nouveau projet" page, which owns the heading, the sentence and the focus. */
  page?: boolean;
  /** Tells the page whether a creation is in flight, so it does not close under it. */
  onPending?: (pending: boolean) => void;
}) {
  const { pending, error, run } = useIdeaAction(onFailure, undefined, onPending);
  // Closing the page while a creation runs aborts it: the page is no longer waiting for it.
  useEffect(() => () => onPending?.(false), [onPending]);
  const [organizationId, setOrganizationId] = useState(organizations[0]?.id ?? "");
  const [choice, setChoice] = useState<GitChoice | null>(null);
  const [pickerRevision, setPickerRevision] = useState(0);
  const [pickerVisible, setPickerVisible] = useState(true);
  useEffect(() => {
    if (entry !== "git") return;
    function onVisibility() {
      if (document.hidden) {
        setChoice(null);
        setPickerRevision((value) => value + 1);
      }
      setPickerVisible(!document.hidden);
    }
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [entry]);
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // In the page the choice keeps focus, so the arrow keys can go on through it.
    if (!page) nameInput.current?.focus();
  }, [page]);
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void run(async (signal) => {
      const data = new FormData(form);
      const name = String(data.get("name") ?? "").trim();
      if (!name) throw new Error(t("idea.nameRequired"));
      const body = {
        organizationId,
        name,
        content: readContent(form),
      };
      if (entry === "git") {
        if (!choice) throw new Error(t("idea.selectSource"));
        const source = { ...body, ...choice };
        try {
          const { project } = await api.createGitProject(
            { ...source, requestKey: commandKey(keys.current, "create", source) },
            signal,
          );
          if (!signal.aborted) onCreated(project);
        } catch (cause) {
          if (
            !signal.aborted &&
            cause instanceof ApiError &&
            (cause.code === "GIT_BRANCH_CHANGED" || cause.status === 403 || cause.status === 404)
          ) {
            setChoice(null);
            setPickerRevision((value) => value + 1);
          }
          throw cause;
        }
      } else {
        const { project } = await api.createIdeaProject(
          { ...body, requestKey: commandKey(keys.current, "create", body) },
          signal,
        );
        if (!signal.aborted) onCreated(project);
      }
    });
  }
  const Wrapper = page ? "div" : "section";
  return (
    <Wrapper
      className={
        page ? undefined : `work-section workflow idea-panel${firstRun ? " first-run" : ""}`
      }
      aria-labelledby={page ? undefined : "idea-project-title"}
    >
      {!page && (
        <h1 className="text-4xl font-semibold tracking-tight" id="idea-project-title">
          {firstRun ? t("shell.firstRunTitle") : t("idea.newTitle")}
        </h1>
      )}
      {!firstRun && !page && <p className="hint">{t("solo.newHint")}</p>}
      <form onSubmit={create}>
        <fieldset className="stack idea-fields" disabled={pending || disabled}>
          {/* With one organization there is nothing to choose: the form still sends it. */}
          {organizations.length > 1 && (
            <label className="field">
              <span id="project-organization-label">{t("idea.organization")}</span>
              <select
                aria-labelledby="project-organization-label"
                name="organizationId"
                required
                value={organizationId}
                onChange={(event) => {
                  setChoice(null);
                  setOrganizationId(event.target.value);
                }}
              >
                {organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {entry === "git" && pickerVisible && (
            <GitSourceFields
              key={`${organizationId}:${pickerRevision}`}
              organizationId={organizationId}
              choice={choice}
              onChange={setChoice}
              onFailure={onFailure}
            />
          )}
          <label className="field">
            {t("idea.projectName")}
            <input name="name" required maxLength={100} ref={nameInput} />
          </label>
          <BriefFields folded />
          <div className="actions">
            <button className="button primary" type="submit" disabled={entry === "git" && !choice}>
              {entry === "git"
                ? t("idea.createGit")
                : solo || firstRun
                  ? t("solo.createIdea")
                  : t("idea.createIdea")}
            </button>
            {!firstRun && (
              <button className="button secondary" type="button" onClick={onCancel}>
                {t("idea.cancel")}
              </button>
            )}
          </div>
        </fieldset>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </Wrapper>
  );
}

export function IdeaBriefPanel({
  project,
  brief,
  disabled,
  readBrief,
  onBrief,
  onOpenRequest,
  onFailure,
  solo = false,
}: {
  project: ProjectDto;
  brief: Brief;
  disabled: boolean;
  readBrief: typeof api.ideaBrief;
  onBrief: (next: Brief) => void;
  onOpenRequest: (id: string) => void;
  onFailure: Failure;
  solo?: boolean;
}) {
  const { pending, error, run } = useIdeaAction(onFailure, project.id);
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const [editing, setEditing] = useState<Pick<Brief, "revision" | "content"> | null>(null);
  const [preview, setPreview] = useState<{
    value: E3SubmissionPreviewDto;
    revision: number;
    focus: HTMLElement;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const editInput = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (editing !== null) editInput.current?.querySelector("textarea")?.focus();
  }, [editing]);
  const busy = pending || disabled;
  const canContribute = project.capabilities.includes("project.submit_requests");
  const ready = ReadyIdeaBriefContentSchema.safeParse(brief.content).success;
  const missing = [
    !brief.content.audience.trim() && t("idea.missing.audience"),
    !brief.content.result.trim() && t("idea.missing.result"),
    !brief.content.criteria.length && t("idea.missing.criteria"),
  ].filter(Boolean);

  async function read(signal: AbortSignal) {
    const result = await readBrief(project.id, signal);
    if (signal.aborted) return;
    if (!result.brief) throw invalidReturn();
    onBrief(result.brief);
    return result.brief;
  }

  async function change(work: (signal: AbortSignal) => Promise<void>) {
    await run(async (signal) => {
      setNotice("");
      try {
        await work(signal);
      } catch (cause) {
        if (signal.aborted || !(cause instanceof ApiError) || cause.status !== 409) throw cause;
        const current = await read(signal);
        if (signal.aborted) return;
        setPreview(null);
        setNotice(
          current?.firstRequestId && editing ? t("idea.firstRequestDuringEdit") : t("idea.changed"),
        );
      }
    });
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || editing.revision !== brief.revision || brief.firstRequestId || busy) return;
    const form = event.currentTarget;
    void change(async (signal) => {
      const result = await readBrief(project.id, signal, {
        expectedRevision: editing.revision,
        content: readContent(form),
      });
      if (signal.aborted) return;
      if (!result.brief) throw invalidReturn();
      onBrief(result.brief);
      setEditing(null);
      setNotice(t("idea.saved"));
    });
  }

  function prepare(button: HTMLButtonElement) {
    void change(async (signal) => {
      const source = ideaSubmissionSource(project.name, brief.content);
      const { preview: received } = await createWorkflowClient(project.id, signal).prepare({
        source,
        requestKey: commandKey(keys.current, "prepare", { source, revision: brief.revision }),
      });
      const payload = E3SubmissionPayloadSchema.parse(JSON.parse(received.canonicalJson));
      const { kind, ...expected } = source;
      const { title, objective, result, criteria, impacts, target } = payload;
      if (
        received.sourceKind !== kind ||
        payload.projectId !== project.id ||
        payload.packet ||
        canonicalJson({ title, objective, result, criteria, impacts, target }) !==
          canonicalJson(expected)
      )
        throw invalidReturn();
      if (signal.aborted) return;
      keys.current.delete("prepare");
      setPreview({ value: received, revision: brief.revision, focus: button });
    });
  }

  async function confirm(button: HTMLButtonElement) {
    if (!preview) return;
    await change(async (signal) => {
      const result = await createWorkflowClient(project.id, signal).confirm(
        preview.value.id,
        preview.value.sha256,
      );
      if (!signal.aborted)
        setPreview({
          ...preview,
          value: bindSubmissionConfirmation(preview.value, result.preview),
          focus: button,
        });
    });
  }

  async function transmit() {
    if (!preview?.value.confirmed) return;
    await change(async (signal) => {
      const body = {
        previewId: preview.value.id,
        sha256: preview.value.sha256,
        ideaRevision: preview.revision,
      };
      const { request } = await createWorkflowClient(project.id, signal).submit({
        ...body,
        requestKey: commandKey(keys.current, "submit", body),
      });
      if (signal.aborted) return;
      setPreview(null);
      onBrief({ ...brief, firstRequestId: request.id });
      setNotice(t("idea.firstRequestCreated"));
    });
  }

  return (
    <section className="work-section workflow idea-panel" aria-labelledby="idea-brief-title">
      <div className="section-heading">
        <h2 id="idea-brief-title">{solo ? t("solo.brief") : t("idea.brief")}</h2>
        <span className="hint">{t("idea.revision", { revision: brief.revision })}</span>
      </div>
      {editing === null || !canContribute ? (
        <BriefFacts content={brief.content} />
      ) : (
        <form onSubmit={save}>
          <fieldset className="stack idea-fields" ref={editInput} disabled={busy}>
            <BriefFields content={editing.content} readOnly={brief.firstRequestId !== null} />
            {editing.revision !== brief.revision && (
              <details open>
                <summary>{t("idea.compare")}</summary>
                <BriefFacts content={brief.content} />
              </details>
            )}
            <div className="actions">
              {brief.firstRequestId ? (
                <button
                  type="button"
                  className="button primary"
                  onClick={() => brief.firstRequestId && onOpenRequest(brief.firstRequestId)}
                >
                  {t("idea.openFirst")}
                </button>
              ) : editing.revision === brief.revision ? (
                <button type="submit" className="button primary">
                  {t("idea.save")}
                </button>
              ) : (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setEditing({ ...editing, revision: brief.revision })}
                >
                  {t("idea.rebase")}
                </button>
              )}
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setEditing(null);
                  setNotice("");
                }}
              >
                {brief.firstRequestId ? t("idea.discard") : t("idea.cancelEdit")}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {editing === null && (
        <div className="actions">
          {brief.firstRequestId ? (
            <button
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => brief.firstRequestId && onOpenRequest(brief.firstRequestId)}
            >
              {t("idea.openFirst")}
            </button>
          ) : (
            canContribute && (
              <>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => {
                    setEditing({ revision: brief.revision, content: brief.content });
                    setPreview(null);
                    setNotice("");
                  }}
                >
                  {t("idea.edit")}
                </button>
                {!preview && (
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy || !ready}
                    onClick={(event) => prepare(event.currentTarget)}
                  >
                    {t("idea.prepare")}
                  </button>
                )}
              </>
            )
          )}
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() =>
              void change(async (signal) => {
                await read(signal);
                if (!signal.aborted) {
                  setPreview(null);
                  setNotice(t("idea.refreshed"));
                }
              })
            }
          >
            {t("idea.refresh")}
          </button>
        </div>
      )}
      {!brief.firstRequestId && !ready && editing === null && (
        <p className="hint">{t("idea.missing", { missing: missing.join(", ") })}</p>
      )}
      {preview && (
        <WorkflowSubmissionPreview
          preview={preview.value}
          focusFrom={preview.focus}
          busy={busy}
          onConfirm={confirm}
          onTransmit={transmit}
          solo={solo}
        />
      )}
      <output aria-live="polite">{notice}</output>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </section>
  );
}
