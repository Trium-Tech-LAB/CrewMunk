import {
  E3ErrorResponseSchema,
  type GithubTrackingResponse,
  GithubTrackingResponseSchema,
  LinkGithubPullSchema,
  PrNumberSchema,
  type TrackedPull,
  reviewUrl,
} from "@crewmunk/contracts";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { forgeLabels } from "./forge-labels";
import { type GithubPanelProps, useGithubAccessRefresh } from "./github-panel-access";
import { t } from "./i18n";

type Command = { repositoryId: string; number: number } | { pull: TrackedPull };
type View =
  | { kind: "loading" | "writing" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: GithubTrackingResponse; notice: string };

const actions = {
  authorize: { status: "pending", path: "authorize", label: "forge.tracking.authorize" },
  merge: { status: "authorized", path: "merge", label: "forge.tracking.merge" },
  reconcile: { status: "merging", path: "merge", label: "forge.tracking.reconcile" },
} as const;

function nextAction(pull: TrackedPull) {
  if (!pull.action || !pull.digest || !pull.baseRef || !pull.baseSha || !pull.headSha) return null;
  const action = actions[pull.action];
  return action.status === pull.status ? action : null;
}

export function GithubTrackingPanel(props: GithubPanelProps) {
  const [open, setOpen] = useState(false);
  const heading = useId();
  return (
    <section className="workflow-section" aria-labelledby={heading}>
      <div className="section-heading">
        <h3 id={heading}>{t("forge.tracking.title")}</h3>
        <button
          type="button"
          className="button secondary"
          aria-expanded={open}
          disabled={props.disabled && !open}
          onClick={() => setOpen(!open)}
        >
          {t(open ? "forge.tracking.close" : "forge.tracking.open")}
        </button>
      </div>
      {open && <TrackingWorkspace key={`${props.projectId}:${props.requestId}`} {...props} />}
    </section>
  );
}

function TrackingWorkspace({
  projectId,
  requestId,
  signal,
  disabled,
  onUnauthorized,
}: GithubPanelProps) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const shown = useRef<GithubTrackingResponse | null>(null);
  const operation = useRef<AbortController | null>(null);
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/forge-pulls`;
  const clear = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    shown.current = null;
    setView({ kind: "loading" });
  }, []);
  const offline = useCallback(() => {
    clear();
    setView({ kind: "error", message: t("forge.tracking.offline") });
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
        const data = await requestJson(
          base,
          GithubTrackingResponseSchema,
          reading,
          "GET",
          undefined,
          E3ErrorResponseSchema,
        );
        reading.throwIfAborted();
        shown.current = data;
        setView({ kind: "ready", data, notice });
      } catch (cause) {
        if (lifetime.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
        setView({ kind: "error", message: t("forge.tracking.unreadable") });
      } finally {
        if (operation.current === controller) operation.current = null;
      }
    },
    [base, clear, offline, onUnauthorized, signal],
  );
  useGithubAccessRefresh(signal, refresh, clear, offline);

  async function write(command: Command) {
    const data = shown.current;
    if (
      !data ||
      disabled ||
      operation.current ||
      signal.aborted ||
      document.hidden ||
      !navigator.onLine
    )
      return;
    let path: string;
    let body: { digest: string } | { number: number };
    if ("pull" in command) {
      const { pull } = command;
      const action = nextAction(pull);
      if (!data.pulls.includes(pull) || !action || !pull.digest) return;
      path = `${pull.repositoryId}/${pull.number}/${action.path}`;
      body = { digest: pull.digest };
    } else {
      if (
        !data.linkableRepositories.some(
          (repository) => repository.repositoryId === command.repositoryId,
        )
      )
        return;
      path = command.repositoryId;
      body = { number: command.number };
    }
    const controller = new AbortController();
    operation.current = controller;
    shown.current = null;
    setView({ kind: "writing" });
    const lifetime = AbortSignal.any([signal, controller.signal]);
    let notice = "";
    try {
      const response = await requestResponse(
        `${base}/repositories/${path}`,
        AbortSignal.any([lifetime, AbortSignal.timeout(120_000)]),
        "POST",
        body,
        E3ErrorResponseSchema,
      );
      if (response.status !== 204) throw new Error();
    } catch (cause) {
      if (lifetime.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized(cause);
      notice = t("forge.tracking.unconfirmed");
    }
    if (!lifetime.aborted) await refresh(notice);
  }

  return (
    <div className="stack">
      {view.kind === "ready" && (
        <>
          {view.notice && <output>{view.notice}</output>}
          <TrackingResults data={view.data} disabled={disabled} onCommand={write} />
        </>
      )}
      {view.kind === "error" && (
        <p role="alert" className="error">
          {view.message}
        </p>
      )}
      {view.kind === "loading" && <output>{t("forge.tracking.loading")}</output>}
      {view.kind === "writing" && <output>{t("forge.tracking.working")}</output>}
      <div>
        <button
          type="button"
          className="button secondary"
          disabled={disabled || view.kind === "writing"}
          onClick={() => void refresh()}
        >
          {t("forge.tracking.refresh")}
        </button>
      </div>
    </div>
  );
}

export function TrackingResults({
  data,
  disabled,
  onCommand,
}: {
  data: GithubTrackingResponse;
  disabled: boolean;
  onCommand: (command: Command) => void;
}) {
  const { pulls, integratedRepositories, visibleRepositories, linkableRepositories } = data;
  const first = pulls[0];
  const summary =
    first && visibleRepositories === 1
      ? t(integratedRepositories === 1 ? "forge.tracking.integrated" : "forge.tracking.pending", {
          name: first.fullName.split("/").at(-1) ?? first.fullName,
        })
      : t("forge.tracking.count", { count: integratedRepositories, total: visibleRepositories });
  const notified = new Set(
    data.notifications.map(({ repositoryId, number }) => `${repositoryId}:${number}`),
  );
  const notifications = pulls.filter((pull) => notified.has(`${pull.repositoryId}:${pull.number}`));
  function link(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const repositoryId = fields.get("repository");
    const parsed = LinkGithubPullSchema.safeParse({ number: Number(fields.get("number")) });
    if (typeof repositoryId === "string" && parsed.success)
      onCommand({ repositoryId, number: parsed.data.number });
  }
  return (
    <>
      <p className="workflow-state">{first ? summary : t("forge.tracking.none")}</p>
      {pulls.map((pull) => (
        <TrackedPullCard
          key={`${pull.repositoryId}:${pull.number}`}
          pull={pull}
          disabled={disabled}
          onAction={() => onCommand({ pull })}
        />
      ))}
      {notifications.length > 0 && (
        <section aria-label={t("forge.tracking.notifications")}>
          <h4>{t("forge.tracking.notifications")}</h4>
          <ul>
            {notifications.map((pull) => (
              <li key={`${pull.repositoryId}:${pull.number}`}>
                {t("forge.tracking.merged", {
                  ...forgeLabels(pull.repositoryId),
                  number: String(pull.number),
                  repository: pull.fullName,
                })}
              </li>
            ))}
          </ul>
        </section>
      )}
      {linkableRepositories.length > 0 && (
        <form className="stack" onSubmit={link}>
          <label className="field">
            {t("forge.tracking.repository")}
            <select name="repository" required defaultValue="" disabled={disabled}>
              <option value="">{t("forge.chooseRepository")}</option>
              {linkableRepositories.map((item) => (
                <option key={item.repositoryId} value={item.repositoryId}>
                  {item.fullName} · {forgeLabels(item.repositoryId).provider} ·{" "}
                  {t(item.visibility === "public" ? "forge.public" : "forge.private")}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t("forge.tracking.number")}
            <input
              type="number"
              name="number"
              min={1}
              max={PrNumberSchema.maxValue ?? undefined}
              step={1}
              required
              autoComplete="off"
              disabled={disabled}
            />
          </label>
          <div>
            <button type="submit" className="button secondary" disabled={disabled}>
              {t("forge.tracking.link")}
            </button>
          </div>
        </form>
      )}
    </>
  );
}

function TrackedPullCard({
  pull,
  disabled,
  onAction,
}: { pull: TrackedPull; disabled: boolean; onAction: () => void }) {
  const heading = useId();
  const label = forgeLabels(pull.repositoryId);
  const action = nextAction(pull);
  return (
    <article className="workflow-preview" aria-labelledby={heading}>
      <h4 id={heading}>
        <a
          href={reviewUrl(pull.repositoryId, pull.fullName, pull.number)}
          target="_blank"
          rel="noreferrer"
        >
          {pull.fullName} · {label.review} {label.symbol}
          {pull.number}
        </a>
      </h4>
      <p className="workflow-state">{t(`forge.tracking.status.${pull.status}`, label)}</p>
      <dl>
        <dt>{t("forge.tracking.visibility")}</dt>
        <dd>{t(pull.visibility === "public" ? "forge.public" : "forge.private")}</dd>
        {pull.autoMerge && (
          <>
            <dt>
              {t(
                pull.autoMerge === "supervised"
                  ? "forge.tracking.mergeMode"
                  : "forge.tracking.autoMergeR0",
              )}
            </dt>
            <dd>{t(`forge.tracking.autoMerge.${pull.autoMerge}`, label)}</dd>
          </>
        )}
        {pull.baseRef && (
          <>
            <dt>{t("forge.tracking.targetBranch")}</dt>
            <dd>
              <code>{pull.baseRef}</code>
            </dd>
          </>
        )}
        {pull.protection && (
          <>
            <dt>{t("forge.tracking.protection")}</dt>
            <dd>
              {t(
                pull.protection === "protected"
                  ? "forge.tracking.protected"
                  : pull.protection === "unprotected"
                    ? "forge.tracking.unprotected"
                    : "forge.tracking.protectionUnknown",
              )}
            </dd>
          </>
        )}
        {pull.baseSha && (
          <>
            <dt>{t("forge.baseCommit")}</dt>
            <dd>
              <code>{pull.baseSha}</code>
            </dd>
          </>
        )}
        {pull.headRef && (
          <>
            <dt>{t("forge.tracking.headBranch")}</dt>
            <dd>
              <code>{pull.headRef}</code>
            </dd>
          </>
        )}
        {pull.headSha && (
          <>
            <dt>{t("forge.tracking.headCommit")}</dt>
            <dd>
              <code>{pull.headSha}</code>
            </dd>
          </>
        )}
      </dl>
      {action && (
        <button type="button" className="button primary" disabled={disabled} onClick={onAction}>
          {t(action.label, label)}
        </button>
      )}
    </article>
  );
}
