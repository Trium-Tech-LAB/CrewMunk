import type {
  AttemptDto,
  ConversationResponse,
  CreateAttemptBody,
  ExcerptSelection,
  PreviewDto,
  WorkshopProfileDto,
} from "@crewmunk/contracts";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "./api";
import { fmt, t } from "./i18n";
import type { WorkshopSubmissionSource } from "./workflow-api";
import { createWorkshopClient } from "./workshop-api";
import {
  type SelectedExcerpt,
  admissionRequestFor,
  bindPreviewConfirmation,
} from "./workshop-values";

type Selection = { messageIds: string[]; attachmentIds: string[]; excerptKeys: string[] };
type Purpose = "inference" | "share";
type Props = {
  projectId: string;
  detail: ConversationResponse;
  excerpts: SelectedExcerpt[];
  draftDirty: boolean;
  disabled: boolean;
  scopeSignal: AbortSignal;
  onRefused: (cause: unknown) => void;
  admissionRequests: Map<string, CreateAttemptBody>;
  onAttempt: (attempt: AttemptDto) => void;
  onPrepareSubmission?: (source: WorkshopSubmissionSource) => void;
};
const emptySelection = (): Selection => ({ messageIds: [], attachmentIds: [], excerptKeys: [] });
const excerptKey = (value: ExcerptSelection) =>
  `${value.sourceId}:${value.version}:${value.start}:${value.end}`;

export function WorkshopPreviews({
  projectId,
  detail,
  excerpts,
  draftDirty,
  disabled,
  scopeSignal,
  onRefused,
  admissionRequests,
  onAttempt,
  onPrepareSubmission,
}: Props) {
  const [profiles, setProfiles] = useState<WorkshopProfileDto[]>([]);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [profileId, setProfileId] = useState("");
  const [inference, setInference] = useState<Selection>(emptySelection);
  const [share, setShare] = useState<Selection>(emptySelection);
  const [includeTitle, setIncludeTitle] = useState(false);
  const [inferencePreview, setInferencePreview] = useState<PreviewDto | null>(null);
  const [sharePreview, setSharePreview] = useState<PreviewDto | null>(null);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  const inferenceHeading = useRef<HTMLHeadingElement>(null);
  const shareHeading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const context = useMemo(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([scopeSignal, controller.signal]);
    return { controller, signal, client: createWorkshopClient(projectId, signal) };
  }, [projectId, scopeSignal]);
  const busy = disabled || pending !== "";
  const attachments = detail.attachments.filter((item) => !item.revoked);

  useEffect(() => {
    void context.client.profiles().then(
      (data) => {
        if (context.signal.aborted) return;
        setProfiles(data.profiles);
        setProfilesLoaded(true);
      },
      (cause) => {
        if (context.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          context.controller.abort();
          onRefused(cause);
        } else {
          setError(cause instanceof ApiError ? cause.message : t("workshop.catalogUnavailable"));
        }
      },
    );
    return () => {
      generation.current++;
      context.controller.abort();
    };
  }, [context, onRefused]);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  useEffect(() => {
    if (inferencePreview) inferenceHeading.current?.focus();
  }, [inferencePreview]);
  useEffect(() => {
    if (sharePreview) shareHeading.current?.focus();
  }, [sharePreview]);

  function invalidate(purpose: Purpose) {
    if (purpose === "inference") setInferencePreview(null);
    else setSharePreview(null);
    setError("");
  }
  function change(purpose: Purpose, field: keyof Selection, value: string, checked: boolean) {
    invalidate(purpose);
    const update = purpose === "inference" ? setInference : setShare;
    update((current) => ({
      ...current,
      [field]: checked
        ? [...current[field], value]
        : current[field].filter((item) => item !== value),
    }));
  }
  function selectedExcerpts(selection: Selection) {
    return excerpts
      .filter((item) => selection.excerptKeys.includes(excerptKey(item.selection)))
      .map((item) => item.selection);
  }
  async function prepare(event: FormEvent<HTMLFormElement>, purpose: Purpose) {
    event.preventDefault();
    if (busy || inFlight.current || context.signal.aborted) return;
    if (
      purpose === "inference" &&
      !profiles.some(
        (profile) => profile.id === profileId && profile.kind === "simulated" && profile.available,
      )
    ) {
      setError(t("workshop.chooseProfile"));
      return;
    }
    if (purpose === "share" && draftDirty) {
      setError(t("workshop.saveDraftFirst"));
      return;
    }
    const selection = purpose === "inference" ? inference : share;
    const current = ++generation.current;
    inFlight.current = true;
    invalidate(purpose);
    setPending(
      purpose === "inference" ? t("workshop.preparingInference") : t("workshop.preparingShare"),
    );
    try {
      const common = {
        expectedRevision: detail.conversation.revision,
        messageIds: selection.messageIds,
        attachmentIds: selection.attachmentIds,
        excerpts: selectedExcerpts(selection),
      };
      const response =
        purpose === "inference"
          ? await context.client.prepareInference(detail.conversation.id, {
              ...common,
              profileId: "local-deterministic",
            })
          : await context.client.prepareShare(detail.conversation.id, {
              ...common,
              draftRevision: detail.draft.revision,
              includeTitle,
            });
      if (current !== generation.current || context.signal.aborted) return;
      if (purpose === "inference") setInferencePreview(response.preview);
      else setSharePreview(response.preview);
    } catch (cause) {
      if (current !== generation.current || context.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        context.controller.abort();
        setInferencePreview(null);
        setSharePreview(null);
        setInference(emptySelection());
        setShare(emptySelection());
        onRefused(cause);
      } else {
        setError(cause instanceof ApiError ? cause.message : t("workshop.prepareUnavailable"));
      }
    } finally {
      if (current === generation.current && !context.signal.aborted) {
        inFlight.current = false;
        setPending("");
      }
    }
  }

  async function confirm(value: PreviewDto) {
    const displayed = value.purpose === "inference" ? inferencePreview : sharePreview;
    if (
      busy ||
      inFlight.current ||
      context.signal.aborted ||
      displayed !== value ||
      value.confirmed
    )
      return;
    const current = ++generation.current;
    inFlight.current = true;
    setError("");
    setPending(
      value.purpose === "inference"
        ? t("workshop.confirmingInference")
        : t("workshop.confirmingShare"),
    );
    try {
      const response = await context.client.confirmPreview(
        detail.conversation.id,
        value.id,
        { sha256: value.sha256 },
        value.purpose,
      );
      if (current !== generation.current || context.signal.aborted) return;
      const confirmed = bindPreviewConfirmation(value, response.preview);
      if (value.purpose === "inference") setInferencePreview(confirmed);
      else setSharePreview(confirmed);
    } catch (cause) {
      if (current !== generation.current || context.signal.aborted) return;
      invalidate(value.purpose);
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        context.controller.abort();
        setInferencePreview(null);
        setSharePreview(null);
        setInference(emptySelection());
        setShare(emptySelection());
        onRefused(cause);
      } else {
        setError(cause instanceof ApiError ? cause.message : t("workshop.confirmUnverified"));
      }
    } finally {
      if (current === generation.current && !context.signal.aborted) {
        inFlight.current = false;
        setPending("");
      }
    }
  }

  async function admit(value: PreviewDto) {
    if (
      busy ||
      inFlight.current ||
      context.signal.aborted ||
      inferencePreview !== value ||
      value.purpose !== "inference" ||
      !value.confirmed
    )
      return;
    const current = ++generation.current;
    inFlight.current = true;
    setError("");
    setPending(t("workshop.admitting"));
    try {
      const body = admissionRequestFor(value, admissionRequests.get(value.id) ?? null, () =>
        crypto.randomUUID(),
      );
      admissionRequests.set(value.id, body);
      const response = await context.client.createAttempt(detail.conversation.id, body);
      if (current !== generation.current || context.signal.aborted) return;
      if (response.attempt.requestKey !== body.requestKey)
        throw new ApiError(0, "UNAVAILABLE", t("workshop.mismatchAttempt"));
      onAttempt(response.attempt);
    } catch (cause) {
      if (current !== generation.current || context.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        context.controller.abort();
        admissionRequests.clear();
        setInferencePreview(null);
        setSharePreview(null);
        onRefused(cause);
      } else {
        if (cause instanceof ApiError && cause.status === 409) invalidate("inference");
        setError(
          cause instanceof ApiError
            ? cause.status === 0
              ? t("workshop.admitUnverified", { message: cause.message })
              : cause.message
            : t("workshop.attemptUnverified"),
        );
      }
    } finally {
      if (current === generation.current && !context.signal.aborted) {
        inFlight.current = false;
        setPending("");
      }
    }
  }

  function choices(purpose: Purpose, selection: Selection) {
    return (
      <fieldset className="workshop-preview-choices" disabled={busy}>
        <legend>
          {purpose === "inference" ? t("workshop.choicesInference") : t("workshop.choicesShare")}
        </legend>
        <p className="hint">{t("workshop.choicesHint")}</p>
        <h6>{t("workshop.savedMessages", { count: selection.messageIds.length })}</h6>
        {detail.messages.length === 0 && <p className="hint">{t("workshop.noMessageToChoose")}</p>}
        {detail.messages.map((message) => (
          <label className="workshop-choice" key={message.id}>
            <input
              type="checkbox"
              checked={selection.messageIds.includes(message.id)}
              disabled={
                !selection.messageIds.includes(message.id) && selection.messageIds.length >= 10
              }
              onChange={(event) =>
                change(purpose, "messageIds", message.id, event.currentTarget.checked)
              }
            />
            <span className="workshop-text">
              {t("workshop.messageChoice", {
                author:
                  message.role === "user"
                    ? t("workshop.yourMessage")
                    : t("workshop.simulatedReply"),
                sequence: String(message.sequence),
                text: message.text || t("workshop.emptyChoice"),
              })}
            </span>
          </label>
        ))}
        <h6>{t("workshop.availableAttachments", { count: selection.attachmentIds.length })}</h6>
        {attachments.length === 0 && <p className="hint">{t("workshop.noAttachmentToChoose")}</p>}
        {attachments.map((attachment) => (
          <label className="workshop-choice" key={attachment.id}>
            <input
              type="checkbox"
              checked={selection.attachmentIds.includes(attachment.id)}
              onChange={(event) =>
                change(purpose, "attachmentIds", attachment.id, event.currentTarget.checked)
              }
            />
            <span>
              {t("workshop.fileSize", {
                name: attachment.name,
                bytes: String(attachment.byteLength),
              })}
            </span>
          </label>
        ))}
        <h6>{t("workshop.explicitExcerpts", { count: selection.excerptKeys.length })}</h6>
        {excerpts.length === 0 && <p className="hint">{t("workshop.noExcerptToChoose")}</p>}
        {excerpts.map((item) => {
          const key = excerptKey(item.selection);
          return (
            <label className="workshop-choice" key={key}>
              <input
                type="checkbox"
                checked={selection.excerptKeys.includes(key)}
                onChange={(event) =>
                  change(purpose, "excerptKeys", key, event.currentTarget.checked)
                }
              />
              <span>
                {t("workshop.excerpt", {
                  title: item.title,
                  version: item.selection.version,
                  start: String(item.selection.start),
                  end: String(item.selection.end),
                })}
                {item.status === "superseded" && ` · ${t("workshop.supersededChosen")}`}
                <span className="workshop-choice-text workshop-text">{item.text}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
    );
  }
  function preview(value: PreviewDto) {
    const body = admissionRequests.get(value.id);
    const knownAttempt = body
      ? detail.attempts.find((attempt) => attempt.requestKey === body.requestKey)
      : undefined;
    return (
      <section
        className="workshop-preview-output"
        aria-label={
          value.purpose === "inference"
            ? t("workshop.inferencePrepared")
            : t("workshop.sharePrepared")
        }
      >
        <h5 ref={value.purpose === "inference" ? inferenceHeading : shareHeading} tabIndex={-1}>
          {value.purpose === "inference" ? t("workshop.inferenceExact") : t("workshop.shareExact")}
        </h5>
        <p className="hint">
          {t("workshop.serverStatus", {
            status: value.confirmed ? t("workshop.confirmed") : t("workshop.unconfirmed"),
          })}
        </p>
        <p className="hint">
          {t("presentation.expires")}{" "}
          <time dateTime={value.expiresAt}>{fmt.dateTime(Date.parse(value.expiresAt))}</time>.{" "}
          {t("workshop.validity")}
        </p>
        <p className="workshop-text">
          {t("workshop.sha")} <code>{value.sha256}</code>
        </p>
        <pre
          className="workshop-canonical"
          aria-label={
            value.purpose === "inference"
              ? t("workshop.canonicalInference")
              : t("workshop.canonicalShare")
          }
        >
          {value.canonicalJson}
        </pre>
        {value.confirmed ? (
          <output className="hint">
            {value.purpose === "inference"
              ? body
                ? knownAttempt
                  ? t("workshop.admitted")
                  : t("workshop.admissionUnverified")
                : t("workshop.noSimulation")
              : t("workshop.readyE3")}
          </output>
        ) : (
          <button
            className="button secondary"
            type="button"
            disabled={busy}
            onClick={() => void confirm(value)}
          >
            {value.purpose === "inference"
              ? t("workshop.confirmInference")
              : t("workshop.confirmShare")}
          </button>
        )}
        {value.purpose === "share" && value.confirmed && onPrepareSubmission && (
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() =>
              onPrepareSubmission({
                kind: "workshop",
                conversationId: detail.conversation.id,
                previewId: value.id,
                sha256: value.sha256,
              })
            }
          >
            {t("workshop.reviewTransmission")}
          </button>
        )}
        {value.purpose === "inference" &&
          value.confirmed &&
          (knownAttempt ? (
            <p className="hint">{t("workshop.alreadyAdmitted", { id: knownAttempt.id })}</p>
          ) : (
            <button
              className="button primary"
              type="button"
              disabled={busy}
              onClick={() => void admit(value)}
            >
              {body ? t("workshop.resumeAdmission") : t("workshop.launch")}
            </button>
          ))}
      </section>
    );
  }

  return (
    <section
      className="workshop-detail-section workshop-previews"
      aria-labelledby="workshop-previews-title"
    >
      <h4 id="workshop-previews-title">{t("workshop.previews")}</h4>
      <p className="permission">{t("workshop.previewsPermission")}</p>
      <p className="hint">{t("workshop.previewsHint")}</p>
      {pending && <output className="hint">{pending}</output>}
      {error && (
        <div className="error" role="alert" ref={alert} tabIndex={-1}>
          {error}
        </div>
      )}
      <div className="workshop-preview-paths">
        <div>
          <form className="stack" onSubmit={(event) => void prepare(event, "inference")}>
            <h5>{t("workshop.inferencePath")}</h5>
            <fieldset className="workshop-preview-choices" disabled={busy}>
              <legend>{t("workshop.profileLegend")}</legend>
              {!profilesLoaded && <p className="hint">{t("workshop.catalogNotLoaded")}</p>}
              {profilesLoaded && profiles.length === 0 && (
                <p className="hint">{t("workshop.noProfile")}</p>
              )}
              {profiles.map((profile) => (
                <div key={profile.id}>
                  <label className="workshop-choice">
                    <input
                      type="radio"
                      name="workshop-profile"
                      value={profile.id}
                      checked={profileId === profile.id}
                      disabled={!profile.available}
                      onChange={() => {
                        setProfileId(profile.id);
                        invalidate("inference");
                      }}
                    />
                    <span>{profile.label}</span>
                  </label>
                  <p className="hint">
                    {profile.kind === "simulated"
                      ? t("workshop.simulatedProfile")
                      : t("workshop.blockedProfile")}
                  </p>
                </div>
              ))}
            </fieldset>
            {choices("inference", inference)}
            <p className="hint">{t("workshop.inferenceHint")}</p>
            <button
              className="button secondary"
              type="submit"
              disabled={
                busy ||
                profileId !== "local-deterministic" ||
                !detail.messages.some(
                  (message) => message.role === "user" && inference.messageIds.includes(message.id),
                )
              }
            >
              {t("workshop.prepareInference")}
            </button>
          </form>
          {inferencePreview && preview(inferencePreview)}
        </div>
        <div>
          <form className="stack workshop-share" onSubmit={(event) => void prepare(event, "share")}>
            <h5 id="workshop-share-title" tabIndex={-1}>
              {t("workshop.sharePath")}
            </h5>
            <p className="hint">{t("workshop.sharePathHint")}</p>
            {draftDirty && <p className="hint">{t("workshop.draftNotIncluded")}</p>}
            <label className="workshop-choice">
              <input
                type="checkbox"
                checked={includeTitle}
                disabled={busy}
                onChange={(event) => {
                  setIncludeTitle(event.currentTarget.checked);
                  invalidate("share");
                }}
              />
              <span>{t("workshop.includeTitle")}</span>
            </label>
            {choices("share", share)}
            <button className="button secondary" type="submit" disabled={busy || draftDirty}>
              {t("workshop.prepareShare")}
            </button>
          </form>
          {sharePreview && preview(sharePreview)}
        </div>
      </div>
    </section>
  );
}
