import {
  E3ErrorResponseSchema,
  type PrAdvice,
  PrAdviceListSchema,
  PrAdviceResponseSchema,
  PrNumberSchema,
  type ProjectRepository,
  forgeForId,
} from "@crewmunk/contracts";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { forgeLabels } from "./forge-labels";
import {
  type GithubPanelProps,
  readLinkedRepositories,
  useGithubAccessRefresh,
} from "./github-panel-access";
import { t } from "./i18n";

type Snapshot = {
  repositories: ProjectRepository[];
  repository?: ProjectRepository;
  advice?: ReturnType<typeof PrAdviceListSchema.parse>;
};
type Command =
  | { kind: "analyze"; number: number }
  | { kind: "confirm" | "publish"; review: PrAdvice };

export function GithubPrReviews(props: GithubPanelProps) {
  const [open, setOpen] = useState(false);
  const title = useId();
  return (
    <section className="workflow-section" aria-labelledby={title}>
      <div className="section-heading">
        <h3 id={title}>{t("forge.reviews.title")}</h3>
        <button
          className="button secondary"
          type="button"
          disabled={props.disabled && !open}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t("forge.reviews.close") : t("forge.reviews.open")}
        </button>
      </div>
      {open && <ReviewWorkspace key={`${props.projectId}:${props.requestId}`} {...props} />}
    </section>
  );
}

function ReviewWorkspace({
  projectId,
  requestId,
  signal,
  disabled,
  onUnauthorized,
}: GithubPanelProps) {
  const [view, setView] = useState<Snapshot>();
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [writing, setWriting] = useState(false);
  const selection = useRef("");
  const currentAdvice = useRef<Snapshot["advice"]>(undefined);
  const operation = useRef<AbortController | null>(null);
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}`;
  const clear = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    currentAdvice.current = undefined;
    setView(undefined);
    setWriting(false);
    setError("");
    setFeedback("");
  }, []);
  const refresh = useCallback(
    async (message = "") => {
      clear();
      if (signal.aborted || document.hidden) return;
      if (!navigator.onLine) {
        setError(t("forge.reviews.offline"));
        return;
      }
      setFeedback(message);
      const controller = new AbortController();
      operation.current = controller;
      const lifetime = AbortSignal.any([signal, controller.signal]);
      const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]);
      try {
        const repositories = await readLinkedRepositories(projectId, readSignal);
        readSignal.throwIfAborted();
        const repository = repositories.find((item) => item.id === selection.current);
        if (!repository) selection.current = "";
        setView({ repositories, repository });
        if (!repository) return;
        const advice = await requestJson(
          `${base}/${forgeForId(repository.id)}-reviews/repositories/${encodeURIComponent(repository.id)}`,
          PrAdviceListSchema,
          readSignal,
          "GET",
          undefined,
          E3ErrorResponseSchema,
        );
        readSignal.throwIfAborted();
        if (
          advice.reviews.some(
            (review) =>
              review.repositoryId !== repository.id ||
              review.fullName !== repository.fullName ||
              review.visibility !== repository.visibility,
          )
        )
          throw new Error(t("forge.reviews.destinationChanged"));
        currentAdvice.current = advice;
        setView({ repositories, repository, advice });
      } catch (cause) {
        if (lifetime.aborted) return;
        setView(undefined);
        if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
        if (cause instanceof ApiError && [403, 404].includes(cause.status)) selection.current = "";
        setError(t("forge.reviews.unreadable"));
      } finally {
        if (operation.current === controller) operation.current = null;
      }
    },
    [base, projectId, signal, onUnauthorized, clear],
  );
  const offline = useCallback(() => {
    clear();
    setError(t("forge.reviews.offline"));
  }, [clear]);
  useGithubAccessRefresh(signal, refresh, clear, offline);

  const { repository, advice } = view ?? {};
  const canComment = repository?.accessMode === "read_write" && advice?.canComment === true;
  async function write(command: Command) {
    if (
      disabled ||
      operation.current ||
      signal.aborted ||
      document.hidden ||
      !navigator.onLine ||
      !repository ||
      !advice ||
      advice !== currentAdvice.current
    )
      return;
    const analyze = command.kind === "analyze";
    if (analyze ? advice.profile === null : !canComment || !advice.reviews.includes(command.review))
      return;
    const path = `${base}/${forgeForId(repository.id)}-reviews/repositories/${encodeURIComponent(repository.id)}`;
    const url = analyze ? path : `${path}/${encodeURIComponent(command.review.id)}/${command.kind}`;
    const body = analyze
      ? { number: command.number, profile: advice.profile }
      : { digest: command.review.digest };
    const controller = new AbortController();
    operation.current = controller;
    const lifetime = AbortSignal.any([signal, controller.signal]);
    setWriting(true);
    setFeedback("");
    setError("");
    let message = "";
    try {
      await requestJson(
        url,
        PrAdviceResponseSchema,
        AbortSignal.any([lifetime, AbortSignal.timeout(120_000)]),
        "POST",
        body,
        E3ErrorResponseSchema,
      );
    } catch (cause) {
      if (lifetime.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
      message =
        command.kind === "publish" &&
        !(cause instanceof ApiError && [400, 403, 404, 409].includes(cause.status))
          ? t("forge.reviews.publishUnconfirmed")
          : cause instanceof ApiError
            ? cause.message
            : t("forge.reviews.unconfirmed");
    }
    if (!lifetime.aborted) await refresh(message);
  }
  function analyze(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const number = PrNumberSchema.safeParse(
      Number(new FormData(event.currentTarget).get("number")),
    );
    if (number.success) void write({ kind: "analyze", number: number.data });
  }
  return (
    <div className="stack">
      {view &&
        (view.repositories.length ? (
          <label className="field">
            {t("forge.reviews.repository")}
            <select
              disabled={disabled || writing}
              value={repository?.id ?? ""}
              onChange={(event) => {
                selection.current = event.currentTarget.value;
                void refresh();
              }}
            >
              <option value="">{t("forge.chooseRepository")}</option>
              {view.repositories.map((item) => (
                <option key={item.id} value={item.id}>
                  {t("forge.repositoryOption", {
                    name: item.fullName,
                    provider: forgeLabels(item.id).provider,
                    visibility: t(item.visibility === "public" ? "forge.public" : "forge.private"),
                  })}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p>{t("forge.noRepository")}</p>
        ))}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {feedback && <output>{feedback}</output>}
      {!error && (!view || (repository && !advice)) && (
        <output>{t("forge.reviews.loading")}</output>
      )}
      {writing && <output>{t("forge.reviews.working")}</output>}
      {repository && advice && (
        <>
          {advice.profile !== null ? (
            <form key={`${repository.id}:${advice.profile}`} className="stack" onSubmit={analyze}>
              <p>
                {t("forge.reviews.diffSent", {
                  review: forgeLabels(repository.id).review,
                  model: advice.modelLabel ?? t("forge.reviews.yourModel"),
                })}
              </p>
              <label className="field">
                {t("forge.reviews.number", { review: forgeLabels(repository.id).review })}
                <input
                  name="number"
                  type="number"
                  min={1}
                  max={PrNumberSchema.maxValue ?? undefined}
                  step={1}
                  required
                  autoComplete="off"
                  disabled={disabled || writing}
                />
              </label>
              <button className="button secondary" type="submit" disabled={disabled || writing}>
                {t("forge.reviews.analyze", { review: forgeLabels(repository.id).review })}
              </button>
            </form>
          ) : (
            <p>{t("forge.reviews.noProvider")}</p>
          )}
          {advice.reviews.length === 0 && <p>{t("forge.reviews.none")}</p>}
          {advice.reviews.map((review) => (
            <ReviewCard
              key={review.id}
              review={review}
              canComment={canComment}
              disabled={disabled || writing}
              onAction={(kind) => void write({ kind, review })}
            />
          ))}
        </>
      )}
      <div>
        <button
          className="button secondary"
          type="button"
          disabled={disabled || writing}
          onClick={() => void refresh()}
        >
          {t("forge.reviews.refresh")}
        </button>
      </div>
    </div>
  );
}

export function ReviewCard({
  review,
  canComment,
  disabled,
  onAction,
}: {
  review: PrAdvice;
  canComment: boolean;
  disabled: boolean;
  onAction: (kind: "confirm" | "publish") => void;
}) {
  const title = useId();
  const label = forgeLabels(review.repositoryId);
  return (
    <article className="workflow-preview" aria-labelledby={title}>
      <h4 id={title}>
        {t("forge.reviews.cardTitle", {
          name: review.fullName,
          review: label.review,
          symbol: label.symbol,
          number: String(review.number),
        })}
      </h4>
      <p className="workflow-state">
        {t(`forge.reviews.status.${review.status}`, { provider: label.provider })}
      </p>
      <dl>
        <dt>{t("forge.reviews.audience", { provider: label.provider })}</dt>
        <dd>
          {review.visibility === "public"
            ? t("forge.reviews.audiencePublic", { review: label.review })
            : t("forge.audiencePrivate")}
        </dd>
        <dt>{t("forge.reviews.targetBranch")}</dt>
        <dd>
          <code>{review.baseRef}</code>
        </dd>
        <dt>{t("forge.baseCommit")}</dt>
        <dd>
          <code>{review.baseSha}</code>
        </dd>
        <dt>{t("forge.reviews.headCommit", { review: label.review })}</dt>
        <dd>
          <code>{review.headSha}</code>
        </dd>
      </dl>
      <h5>{t("forge.reviews.exactText")}</h5>
      <pre className="workflow-text">{review.body}</pre>
      {canComment && review.status !== "published" && (
        <div className="button-row">
          <button
            className="button secondary"
            type="button"
            disabled={disabled || review.status !== "draft"}
            onClick={() => onAction("confirm")}
          >
            {t("forge.reviews.confirm")}
          </button>
          <button
            className="button primary"
            type="button"
            disabled={disabled || review.status === "draft"}
            onClick={() => onAction("publish")}
          >
            {review.status === "sending"
              ? t("forge.reviews.verify")
              : t("forge.publishOn", { provider: label.provider })}
          </button>
        </div>
      )}
    </article>
  );
}
