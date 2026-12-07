import {
  E3ErrorResponseSchema,
  type GithubPublication,
  GithubPublicationResponseSchema,
  type ProjectRepository,
  forgeForId,
  reviewUrl,
  tolerant,
} from "@crewmunk/contracts";
import { useCallback, useId, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { Actions, DecisionCard, Digest, type Outcome } from "./decision-card";
import { forgeLabels } from "./forge-labels";
import {
  type GithubPanelProps,
  readLinkedRepositories,
  useGithubAccessRefresh,
} from "./github-panel-access";
import { t } from "./i18n";

type Command = "authorize" | "publish";
// API-S5 review: fields a newer server adds to a publication never break this client's reading.
export const PublicationResponse = tolerant(GithubPublicationResponseSchema);
type View =
  | { kind: "loading" | "authorize" | "publish" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      repositories: ProjectRepository[];
      repository?: ProjectRepository;
      publication: GithubPublication | null;
      notice: string;
    };

// The publication on the shared outcome vocabulary; an unconfirmed step may have reached the forge.
const outcomes = {
  proposed: "open",
  authorized: "approved",
  pushing: "unknown",
  pushed: "open",
  opening: "unknown",
  published: "done",
} satisfies Record<GithubPublication["status"], Outcome>;

export function GithubPublicationPanel(props: GithubPanelProps) {
  const [open, setOpen] = useState(false);
  const heading = useId();
  return (
    <section className="workflow-section" aria-labelledby={heading}>
      <div className="section-heading">
        <h3 id={heading}>{t("forge.publication.title")}</h3>
        <button
          type="button"
          className="button secondary"
          aria-expanded={open}
          disabled={props.disabled && !open}
          onClick={() => setOpen(!open)}
        >
          {open ? t("forge.publication.close") : t("forge.publication.open")}
        </button>
      </div>
      {open && <PublicationWorkspace key={`${props.projectId}:${props.requestId}`} {...props} />}
    </section>
  );
}

function PublicationWorkspace({
  projectId,
  requestId,
  signal,
  disabled,
  onUnauthorized,
}: GithubPanelProps) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const selectedId = useRef("");
  const shown = useRef<GithubPublication | null>(null);
  const operation = useRef<AbortController | null>(null);
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}`;
  const clear = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    shown.current = null;
    setView({ kind: "loading" });
  }, []);
  const offline = useCallback(() => {
    clear();
    setView({
      kind: "error",
      message: t("forge.publication.offline"),
    });
  }, [clear]);

  const refresh = useCallback(
    async (notice = "") => {
      clear();
      if (signal.aborted || document.hidden) return;
      if (!navigator.onLine) return offline();
      const controller = new AbortController();
      operation.current = controller;
      const lifetime = AbortSignal.any([signal, controller.signal]);
      const reading = AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]);
      try {
        const repositories = await readLinkedRepositories(projectId, reading);
        reading.throwIfAborted();
        const repository = repositories.find((item) => item.id === selectedId.current);
        selectedId.current = repository?.id ?? "";
        const { publication } =
          repository?.accessMode === "read_write"
            ? await requestJson(
                `${base}/${forgeForId(repository.id)}-publications/repositories/${encodeURIComponent(repository.id)}`,
                PublicationResponse,
                reading,
                "GET",
                undefined,
                E3ErrorResponseSchema,
              )
            : { publication: null };
        reading.throwIfAborted();
        if (
          publication &&
          (publication.repositoryId !== repository?.id ||
            publication.fullName !== repository.fullName ||
            publication.visibility !== repository.visibility ||
            publication.baseRef !== repository.branch)
        )
          throw new Error(t("forge.publication.destinationChanged"));
        shown.current = publication;
        setView({ kind: "ready", repositories, repository, publication, notice });
      } catch (cause) {
        if (lifetime.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
        if (cause instanceof ApiError && [403, 404].includes(cause.status)) selectedId.current = "";
        setView({
          kind: "error",
          message: t("forge.publication.unreadable"),
        });
      } finally {
        if (operation.current === controller) operation.current = null;
      }
    },
    [base, clear, offline, onUnauthorized, projectId, signal],
  );
  useGithubAccessRefresh(signal, refresh, clear, offline);

  async function write(command: Command, publication: GithubPublication) {
    const nextCommand = publication.status === "proposed" ? "authorize" : "publish";
    if (
      disabled ||
      operation.current ||
      document.hidden ||
      !navigator.onLine ||
      signal.aborted ||
      publication !== shown.current ||
      publication.status === "published" ||
      command !== nextCommand
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    shown.current = null;
    setView({ kind: command });
    const lifetime = AbortSignal.any([signal, controller.signal]);
    let notice = "";
    try {
      await requestJson(
        `${base}/${forgeForId(publication.repositoryId)}-publications/repositories/${encodeURIComponent(publication.repositoryId)}/${command}`,
        PublicationResponse,
        AbortSignal.any([lifetime, AbortSignal.timeout(120_000)]),
        "POST",
        { digest: publication.digest },
        E3ErrorResponseSchema,
      );
    } catch (cause) {
      if (lifetime.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
      notice =
        command === "authorize"
          ? t("forge.publication.authorizeUnconfirmed")
          : t("forge.publication.publishUnconfirmed");
    }
    if (!lifetime.aborted) await refresh(notice);
  }

  const writing = view.kind === "authorize" || view.kind === "publish";
  return (
    <div className="stack">
      {view.kind === "ready" && (
        <>
          {view.repositories.length ? (
            <label className="field">
              {t("forge.publication.repository")}
              <select
                disabled={disabled}
                value={view.repository?.id ?? ""}
                onChange={(event) => {
                  selectedId.current = event.currentTarget.value;
                  void refresh();
                }}
              >
                <option value="">{t("forge.chooseRepository")}</option>
                {view.repositories.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t("forge.repositoryOption", {
                      name: item.fullName,
                      provider: forgeLabels(item.id).provider,
                      visibility: t(
                        item.visibility === "public" ? "forge.public" : "forge.private",
                      ),
                    })}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>{t("forge.noRepository")}</p>
          )}
          {view.notice && <output>{view.notice}</output>}
          {view.publication ? (
            <PublicationCard publication={view.publication} disabled={disabled} onAction={write} />
          ) : (
            view.repository && <p>{t("forge.publication.none")}</p>
          )}
        </>
      )}
      {view.kind === "error" && (
        <p role="alert" className="error">
          {view.message}
        </p>
      )}
      {view.kind === "loading" && <output>{t("forge.publication.loading")}</output>}
      {view.kind === "authorize" && <output>{t("forge.publication.authorizing")}</output>}
      {view.kind === "publish" && <output>{t("forge.publication.publishing")}</output>}
      <div>
        <button
          className="button secondary"
          type="button"
          disabled={disabled || writing}
          onClick={() => void refresh()}
        >
          {t("forge.publication.refresh")}
        </button>
      </div>
    </div>
  );
}

export function PublicationCard({
  publication,
  disabled,
  onAction,
}: {
  publication: GithubPublication;
  disabled: boolean;
  onAction: (command: Command, publication: GithubPublication) => void;
}) {
  const { status } = publication;
  const label = forgeLabels(publication.repositoryId);
  const words = { review: label.review, provider: label.provider, repo: publication.fullName };
  const outcome = outcomes[status];
  const phase = status === "pushing" || status === "opening" ? "unknown" : status;
  const action: Command = status === "proposed" ? "authorize" : "publish";
  // API-S5-2: the server's reading of this reader's next step, when it gives one; the command
  // still checks again. Without it the card names "a member allowed to publish".
  const allowed = action === "authorize" ? publication.canAuthorize : publication.canPublish;
  const drained = publication.reason === "MAINTENANCE_DRAINING";
  const reasonId = useId();
  const next =
    allowed && (phase === "proposed" || phase === "authorized")
      ? t(`forge.next.${phase}You`)
      : t(`forge.next.${phase}`, words);
  return (
    <DecisionCard
      label={publication.fullName}
      outcome={outcome}
      version={publication.candidateSha.slice(0, 7)}
      lead={t(`forge.lead.${phase}`, words)}
      next={next}
      proof={[
        {
          term: t("forge.publication.audience"),
          value: t(
            publication.visibility === "public"
              ? "forge.publication.audiencePublic"
              : "forge.audiencePrivate",
          ),
        },
        { term: t("forge.publication.branch"), value: <code>{publication.branch}</code> },
        {
          term: t("forge.publication.candidate"),
          value: (
            <Digest
              value={publication.candidateSha}
              term={t("forge.publication.candidate")}
              size={7}
            />
          ),
        },
        { term: t("forge.publication.target", words), value: <code>{publication.baseRef}</code> },
        {
          term: t("forge.baseCommit"),
          value: <Digest value={publication.baseSha} term={t("forge.baseCommit")} size={7} />,
        },
        {
          term: t("forge.publication.exactTitle", words),
          value: (
            <pre className="workflow-text" aria-label={t("forge.publication.exactTitle", words)}>
              {publication.title}
            </pre>
          ),
        },
        {
          term: t("forge.publication.exactBody", words),
          value: (
            <pre className="workflow-text" aria-label={t("forge.publication.exactBody", words)}>
              {publication.body}
            </pre>
          ),
        },
      ]}
    >
      {publication.visibility === "public" && status === "proposed" && (
        <p className="hint">{t("forge.publication.audiencePublic")}</p>
      )}
      {status === "published" ? (
        publication.prNumber !== null && (
          <a
            href={reviewUrl(publication.repositoryId, publication.fullName, publication.prNumber)}
            target="_blank"
            rel="noreferrer"
          >
            {t("forge.publication.draftLink", {
              ...words,
              symbol: label.symbol,
              number: String(publication.prNumber),
            })}
          </a>
        )
      ) : (
        <>
          {drained && (
            <p id={reasonId} className="hint">
              {t("forge.publication.draining")}
            </p>
          )}
          <Actions
            locked={disabled}
            onAct={() => onAction(action, publication)}
            actions={[
              {
                value: action,
                primary: true,
                locked: allowed === false,
                describedBy: drained ? reasonId : undefined,
                label:
                  status === "proposed"
                    ? t("forge.publication.authorize", words)
                    : status === "authorized"
                      ? t("forge.publishOn", words)
                      : t("forge.publication.resume"),
              },
            ]}
          />
        </>
      )}
    </DecisionCard>
  );
}
