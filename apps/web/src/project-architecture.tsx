import type { IdeaBriefResponse, ProjectDto } from "@crewmunk/contracts";
import {
  AppWindow,
  FileText,
  Flag,
  ListChecks,
  type LucideIcon,
  Target,
  Users,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ApiError } from "./api";
import { t } from "./i18n";
import {
  type ArchitectureAccess,
  type RegistryItem,
  type ScreenEntry,
  architectureScreens,
  readCatalog,
  readRegisteredDocument,
  readRequests,
  useArchitectureSource,
  verifyArchitectureAccess,
} from "./project-architecture-data";
import { type WorkflowClient, e5ProjectPath } from "./workflow-api";
import { architectureStatusLabel } from "./workflow-architecture";
import { requestStateLabel } from "./workflow-labels";
import { invalidReturn } from "./workflow-values";
import "./iris-project-architecture.css";

type Brief = IdeaBriefResponse["brief"];
type OpenRequest = (id: string) => void;
type Props = {
  project: ProjectDto;
  brief: Brief;
  onOpenRequest: OpenRequest;
  view: ArchitectureView;
  onViewChange: (view: ArchitectureView) => void;
  onFailure: ArchitectureAccess["onFailure"];
};
type ViewProps = ArchitectureAccess & { onOpenRequest: OpenRequest };

const views = ["marketing", "front", "back"] as const;
export type ArchitectureView = (typeof views)[number];
// Lucide 1.72.0 (ISC), the map icons of DIRECTION §8.
const icons = {
  marketing: Users,
  front: AppWindow,
  back: FileText,
  document: FileText,
  task: ListChecks,
  objective: Target,
  result: Flag,
} satisfies Record<string, LucideIcon>;
function Icon({ name }: { name: keyof typeof icons }) {
  const Glyph = icons[name];
  return <Glyph className="iris-icon" aria-hidden="true" />;
}

function Problem({ label, error, retry }: { label: string; error?: string; retry: () => void }) {
  if (!error) return null;
  return (
    <div className="arch-problem">
      <output>
        <strong>{label}</strong> {error}
      </output>
      <button type="button" className="arch-link" onClick={retry}>
        {t("arch.retry")}
      </button>
    </div>
  );
}

function Board({
  title,
  description,
  children,
  controls,
}: {
  title: string;
  description: string;
  children: ReactNode;
  controls?: ReactNode;
}) {
  return (
    <section className="arch-board" aria-labelledby="architecture-board-title">
      <header className="arch-board-heading">
        <h2 id="architecture-board-title" tabIndex={-1}>
          {title}
        </h2>
        <p>{description}</p>
      </header>
      {controls}
      <div className="arch-diagram">{children}</div>
    </section>
  );
}

function Selection({
  active,
  label,
  choose,
  children,
}: {
  active: boolean;
  label: string;
  choose: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-controls="architecture-detail"
      aria-label={label}
      id={active ? "architecture-selection" : undefined}
      onClick={() => {
        choose();
        if (window.matchMedia("(max-width: 800px)").matches)
          document.getElementById("architecture-detail")?.focus();
      }}
    >
      {children}
    </button>
  );
}

function Detail({ title, children }: { title: string; children: ReactNode }) {
  return (
    <aside
      className="arch-detail"
      id="architecture-detail"
      aria-labelledby="architecture-detail-title"
      tabIndex={-1}
    >
      <h3 id="architecture-detail-title">{title}</h3>
      {children}
      <button
        type="button"
        className="arch-link arch-return"
        onClick={() => document.getElementById("architecture-selection")?.focus()}
      >
        {t("arch.backToSelection")}
      </button>
    </aside>
  );
}

function OpenSource({ id, open }: { id: string; open: OpenRequest }) {
  return (
    <button type="button" className="button secondary" onClick={() => open(id)}>
      {t("arch.openRequest")}
    </button>
  );
}

const milestones = ["audience", "objective", "result"] as const;
type Milestone = (typeof milestones)[number];
const milestone = (key: Milestone) => t(`arch.milestone.${key}`);

function Marketing({ brief, ...props }: ViewProps & { brief: Brief }) {
  const requests = useArchitectureSource(props, readRequests);
  const [source, setSource] = useState("");
  const [step, setStep] = useState<Milestone>("audience");
  const selected =
    requests.value?.find((item) => item.id === source) ??
    (!brief ? requests.value?.[0] : undefined);
  const id = selected?.id;
  const read = useCallback(
    async (client: WorkflowClient) => {
      if (!id) throw invalidReturn();
      const { request } = await client.request(id);
      if (request.id !== id) throw invalidReturn();
      return request;
    },
    [id],
  );
  const request = useArchitectureSource(props, id ? read : null);
  const content = id ? request.value?.content : brief?.content;
  const audience = !id || id === brief?.firstRequestId ? brief?.content.audience : undefined;
  const values = { audience, objective: content?.objective, result: content?.result };
  const linkedId = id ?? brief?.firstRequestId;
  const revision = id ? request.value?.revision : brief?.revision;
  const audienceFromBrief = id && step === "audience" && audience;
  const sourceName = id && !audienceFromBrief ? selected?.title : t("arch.brief");
  return (
    <div className="arch-layout">
      <Board
        title={t("arch.marketing.title")}
        description={t("arch.marketing.description")}
        controls={
          brief || requests.value?.length ? (
            <label className="arch-source-select">
              {t("arch.marketing.source")}
              <select
                value={id ?? ""}
                onChange={(event) => {
                  setSource(event.target.value);
                  setStep("audience");
                }}
              >
                {brief && <option value="">{t("arch.brief")}</option>}
                {requests.value?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t("arch.marketing.requestOption", { title: item.title })}
                  </option>
                ))}
              </select>
            </label>
          ) : undefined
        }
      >
        <Problem label={t("arch.requestsUnavailable")} {...requests} />
        <Problem label={t("arch.requestUnavailable")} {...request} />
        {id && !content && !request.error && <output>{t("arch.readingRequest")}</output>}
        {content ? (
          <ul className="arch-journey">
            {milestones.map((key) => (
              <li key={key}>
                <Selection active={step === key} label={milestone(key)} choose={() => setStep(key)}>
                  <span className="arch-point" aria-hidden="true">
                    <Icon name={key === "audience" ? "marketing" : key} />
                  </span>
                  <strong>{milestone(key)}</strong>
                  <span className="arch-excerpt">{values[key]?.trim() || t("arch.toDefine")}</span>
                </Selection>
              </li>
            ))}
          </ul>
        ) : (
          !id && (
            <output className="arch-empty">
              {!requests.value && !requests.error
                ? t("arch.marketing.reading")
                : t("arch.marketing.empty")}
            </output>
          )
        )}
      </Board>
      {content && (
        <Detail title={milestone(step)}>
          <p className="arch-fulltext">
            {values[step]?.trim() || t("arch.marketing.missing", { milestone: milestone(step) })}
          </p>
          {step === "result" && !!content.criteria.length && (
            <div>
              <h4>{t("arch.criteria")}</h4>
              <ul className="arch-criteria">
                {content.criteria.map((value, i) => (
                  <li key={`${i}:${value}`}>{value}</li>
                ))}
              </ul>
            </div>
          )}
          {step === "objective" && request.value?.content.impacts && (
            <div>
              <h4>{t("arch.impacts")}</h4>
              <p className="arch-fulltext">{request.value.content.impacts}</p>
            </div>
          )}
          <div className="arch-source">
            <h4>{t("arch.source")}</h4>
            <p>
              {t("arch.sourceRevision", {
                source: sourceName ?? "",
                revision: String((audienceFromBrief ? brief?.revision : revision) ?? ""),
              })}
            </p>
            {request.value && (
              <p>{requestStateLabel(request.value.state, request.value.decided)}</p>
            )}
            {linkedId && <OpenSource id={linkedId} open={props.onOpenRequest} />}
          </div>
        </Detail>
      )}
    </div>
  );
}

function captureUrl(projectId: string, screen: ScreenEntry) {
  const { route, sourceSha, sha256, captureSha256 } = screen.reference;
  if (!screen.inCatalog || !captureSha256) return undefined;
  const query = new URLSearchParams({ route, sourceSha, sha256, captureSha256 });
  return `${e5ProjectPath(projectId)}/captures/base?${query}`;
}

function ScreenWindow({
  screen,
  projectId,
  failed,
  onError,
}: {
  screen: ScreenEntry;
  projectId: string;
  failed: boolean;
  onError: () => void;
}) {
  const url = captureUrl(projectId, screen);
  return (
    <span className="arch-window">
      <span className="arch-window-bar" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      {url && !failed ? (
        <img
          src={url}
          loading="lazy"
          alt={t("arch.front.captureAlt", { name: screen.name })}
          onError={onError}
        />
      ) : (
        <span className="arch-window-reference">
          <Icon name="front" />
          <code>{screen.reference.route}</code>
          <small>
            {failed || screen.reference.captureSha256
              ? t("arch.front.captureUnavailable")
              : t("arch.front.captureUnreferenced")}
          </small>
        </span>
      )}
    </span>
  );
}

export function FrontEnd(props: ViewProps) {
  const requests = useArchitectureSource(props, readRequests);
  const catalog = useArchitectureSource(props, readCatalog);
  const [key, setKey] = useState("");
  const [failedCaptures, setFailedCaptures] = useState<string[]>([]);
  const screens = architectureScreens(catalog.value, requests.value ?? []);
  const selected = screens.find((screen) => screen.key === key) ?? screens[0];
  const current = (screen: ScreenEntry) =>
    screen.inCatalog
      ? t("arch.front.inCatalog")
      : catalog.value
        ? t("arch.front.offCatalog")
        : t("arch.front.requestTarget");
  const capture =
    selected && !failedCaptures.includes(selected.key) && captureUrl(props.projectId, selected);
  return (
    <div className="arch-layout">
      <Board title={t("arch.front.title")} description={t("arch.front.description")}>
        <Problem label={t("arch.front.catalogUnavailable")} {...catalog} />
        <Problem label={t("arch.requestsUnavailable")} {...requests} />
        {!screens.length ? (
          <output className="arch-empty">
            {(!catalog.value && !catalog.error) || (!requests.value && !requests.error)
              ? t("arch.front.reading")
              : t("arch.front.empty")}
          </output>
        ) : (
          <ul className="arch-screens">
            {screens.map((screen) => (
              <li key={screen.key}>
                <Selection
                  active={selected?.key === screen.key}
                  label={`${screen.name} · ${current(screen)}`}
                  choose={() => setKey(screen.key)}
                >
                  <ScreenWindow
                    screen={screen}
                    projectId={props.projectId}
                    failed={failedCaptures.includes(screen.key)}
                    onError={() =>
                      setFailedCaptures((current) =>
                        current.includes(screen.key) ? current : [...current, screen.key],
                      )
                    }
                  />
                  <strong>{screen.name}</strong>
                  <span>{current(screen)}</span>
                </Selection>
              </li>
            ))}
          </ul>
        )}
      </Board>
      {selected && (
        <Detail title={selected.name}>
          <dl>
            <dt>{t("arch.front.route")}</dt>
            <dd>
              <code>{selected.reference.route}</code>
            </dd>
            <dt>{t("arch.front.version")}</dt>
            <dd>{current(selected)}</dd>
          </dl>
          {capture && (
            <a className="arch-link" href={capture} target="_blank" rel="noreferrer">
              {t("arch.front.openCapture")}
            </a>
          )}
          <div>
            {failedCaptures.includes(selected.key) && (
              <button
                className="arch-link"
                type="button"
                onClick={() =>
                  setFailedCaptures((current) => current.filter((id) => id !== selected.key))
                }
              >
                {t("arch.front.retryCapture")}
              </button>
            )}
            <h4>{t("arch.front.states")}</h4>
            <p>{t("arch.front.statesHint")}</p>
          </div>
          <div className="arch-source">
            <h4>{t("arch.front.linked")}</h4>
            {selected.requests.map((item) => (
              <div key={item.id}>
                <p>
                  {item.title} · {requestStateLabel(item.state, item.decided)}
                </p>
                <OpenSource id={item.id} open={props.onOpenRequest} />
              </div>
            ))}
            {!selected.requests.length && (
              <p>{requests.value ? t("arch.front.noLinked") : t("arch.front.linksUnavailable")}</p>
            )}
          </div>
          <details className="arch-version" key={selected.key}>
            <summary>{t("arch.front.digests")}</summary>
            <dl>
              <dt>{t("arch.front.sourceCommit")}</dt>
              <dd>
                <code>{selected.reference.sourceSha}</code>
              </dd>
              <dt>{t("arch.front.versionDigest")}</dt>
              <dd>
                <code>{selected.reference.sha256}</code>
              </dd>
              {selected.reference.captureSha256 && (
                <>
                  <dt>{t("arch.front.captureDigest")}</dt>
                  <dd>
                    <code>{selected.reference.captureSha256}</code>
                  </dd>
                </>
              )}
            </dl>
          </details>
        </Detail>
      )}
    </div>
  );
}

const nature = (item: RegistryItem) =>
  t(item.architecture.kind === "adr" ? "arch.kind.adr" : "arch.kind.contract");

function RegistrySources({ item, ...props }: ViewProps & { item: RegistryItem }) {
  const [opened, setOpened] = useState<"document" | "task" | null>(null);
  const { requestId, architecture } = item;
  const readDocument = useCallback(
    (client: WorkflowClient) => readRegisteredDocument(client, item),
    [item],
  );
  const readTask = useCallback(
    (client: WorkflowClient) => client.referencedPlanTask(architecture.task),
    [architecture],
  );
  const document = useArchitectureSource(props, opened === "document" ? readDocument : null);
  const task = useArchitectureSource(props, opened === "task" ? readTask : null);
  return (
    <div className="arch-source">
      <h4>{t("arch.sources")}</h4>
      <button
        className="arch-link"
        type="button"
        aria-expanded={opened === "document"}
        onClick={() => setOpened(opened === "document" ? null : "document")}
      >
        {t("arch.readDocument")}
      </button>
      {opened === "document" && (
        <div className="arch-source-reading">
          <Problem label={t("arch.documentUnavailable")} {...document} />
          {document.value ? (
            <>
              <p className="arch-fulltext">{document.value.text}</p>
              <p>{t("arch.version", { version: String(document.value.version) })}</p>
            </>
          ) : (
            !document.error && <output>{t("arch.readingDocument")}</output>
          )}
        </div>
      )}
      <button
        className="arch-link"
        type="button"
        aria-expanded={opened === "task"}
        onClick={() => setOpened(opened === "task" ? null : "task")}
      >
        {t("arch.readTask")}
      </button>
      {opened === "task" && (
        <div className="arch-source-reading">
          <Problem label={t("arch.taskUnavailable")} {...task} />
          {task.value ? (
            <>
              <h4>{task.value.task.title}</h4>
              <p className="arch-fulltext">{task.value.task.deliverable}</p>
              <ul className="arch-criteria">
                {task.value.task.criteria.map((v, i) => (
                  <li key={`${i}:${v}`}>{v}</li>
                ))}
              </ul>
              {task.value.plan.requestId !== requestId && (
                <button
                  type="button"
                  className="arch-link"
                  onClick={() => props.onOpenRequest(architecture.task.requestId)}
                >
                  {t("arch.openTaskRequest")}
                </button>
              )}
            </>
          ) : (
            !task.error && <output>{t("arch.readingTask")}</output>
          )}
        </div>
      )}
      <OpenSource id={requestId} open={props.onOpenRequest} />
    </div>
  );
}

function BackEnd(props: ViewProps) {
  const [pages, setPages] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const cursor = pages.at(-1);
  const read = useCallback((client: WorkflowClient) => client.architecture(cursor), [cursor]);
  const registry = useArchitectureSource(props, read);
  const selected =
    registry.value?.items.find((item) => item.requestId === selectedId) ?? registry.value?.items[0];
  const next = registry.value?.nextAfter;
  function changePage(cursors: string[]) {
    setPages(cursors);
    setSelectedId("");
    document.getElementById("architecture-board-title")?.focus();
  }
  return (
    <div className="arch-layout">
      <Board title={t("arch.back.title")} description={t("arch.back.description")}>
        <Problem label={t("arch.back.unavailable")} {...registry} />
        {!registry.value && !registry.error && <output>{t("arch.back.reading")}</output>}
        {registry.value?.items.length === 0 && <p className="arch-empty">{t("arch.back.empty")}</p>}
        {!!registry.value?.items.length && (
          <>
            <div className="arch-flow-head" aria-hidden="true">
              <span>{t("arch.back.document")}</span>
              <span>{t("arch.back.task")}</span>
            </div>
            <ul className="arch-flows">
              {registry.value.items.map((item) => (
                <li key={item.requestId}>
                  <Selection
                    active={item.requestId === selected?.requestId}
                    label={`${item.title} · ${nature(item)}`}
                    choose={() => setSelectedId(item.requestId)}
                  >
                    <span className="arch-flow-end">
                      <Icon name="document" />
                      <span>
                        <strong>{item.title}</strong>
                        <small>{nature(item)}</small>
                      </span>
                    </span>
                    <span className="arch-edge" aria-hidden="true" />
                    <span className="arch-flow-end">
                      <Icon name="task" />
                      <span>
                        <code>{item.architecture.task.taskKey}</code>
                        <small>
                          {t("arch.back.plan", {
                            revision: String(item.architecture.task.planRevision),
                          })}
                        </small>
                      </span>
                    </span>
                  </Selection>
                </li>
              ))}
            </ul>
            <p className="arch-note">{t("arch.back.note")}</p>
          </>
        )}
        {(cursor || next) && (
          <fieldset className="arch-pager" aria-label={t("arch.back.pages")}>
            {cursor && (
              <button
                type="button"
                className="button secondary"
                onClick={() => changePage(pages.slice(0, -1))}
              >
                {t("arch.previousPage")}
              </button>
            )}
            <span>{t("arch.page", { page: pages.length + 1 })}</span>
            {next && !pages.includes(next) && (
              <button
                type="button"
                className="button secondary"
                onClick={() => changePage([...pages, next])}
              >
                {t("arch.nextPage")}
              </button>
            )}
          </fieldset>
        )}
      </Board>
      {selected && (
        <Detail title={selected.title}>
          <p>
            {t("arch.back.summary", {
              kind: nature(selected),
              status: architectureStatusLabel(selected.status),
              version: String(selected.draftVersion),
            })}
          </p>
          <dl>
            <dt>{t("arch.linkedTask")}</dt>
            <dd>
              <code>{selected.architecture.task.taskKey}</code> ·{" "}
              {t("arch.planRevision", {
                revision: String(selected.architecture.task.planRevision),
              })}
            </dd>
            <dt>{t("arch.codeReference")}</dt>
            <dd>
              <code>{selected.architecture.code.path}</code>
            </dd>
          </dl>
          <RegistrySources
            key={`${selected.requestId}:${selected.draftVersion}:${selected.sha256}`}
            item={selected}
            {...props}
          />
          <details className="arch-version" key={selected.requestId}>
            <summary>{t("arch.back.digests")}</summary>
            <dl>
              <dt>{t("arch.back.documentDigest")}</dt>
              <dd>
                <code>{selected.sha256}</code>
              </dd>
              <dt>{t("arch.back.commit")}</dt>
              <dd>
                <code>{selected.architecture.code.commitSha}</code>
              </dd>
            </dl>
          </details>
        </Detail>
      )}
    </div>
  );
}

function ArchitectureReadings({
  project,
  brief,
  view,
  onViewChange,
  onOpenRequest,
  onFailure,
}: Props) {
  const projectId = project.id;
  const [access, setAccess] = useState<"checking" | "ready" | "unavailable">("checking");
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry must recheck project access.
  useEffect(() => {
    let active: AbortController | undefined;
    async function recheck() {
      active?.abort();
      setAccess("checking");
      if (document.hidden) return;
      const controller = new AbortController();
      const { signal } = controller;
      active = controller;
      try {
        await verifyArchitectureAccess(projectId, signal);
        if (!signal.aborted) setAccess("ready");
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status))
          onFailure(cause, projectId);
        else setAccess("unavailable");
      }
    }
    void recheck();
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      active?.abort();
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [projectId, onFailure, attempt]);
  const onUnverified = useCallback(() => setAccess("unavailable"), []);
  const props = { projectId, onOpenRequest, onFailure, onUnverified };
  return (
    <div className="arch-surface" data-view={view}>
      <fieldset aria-label={t("arch.views")} className="arch-views">
        {views.map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={key === view}
            aria-controls="architecture-reading"
            onClick={() => onViewChange(key)}
          >
            <Icon name={key} />
            {t(`arch.view.${key}`)}
          </button>
        ))}
      </fieldset>
      <div id="architecture-reading">
        {access === "checking" && <output>{t("arch.checking")}</output>}
        {access === "unavailable" && (
          <Problem
            label={t("arch.accessUnknown")}
            error={t("arch.accessUnverified")}
            retry={() => setAttempt((n) => n + 1)}
          />
        )}
        {access === "ready" &&
          (view === "marketing" ? (
            <Marketing brief={brief} {...props} />
          ) : view === "front" ? (
            <FrontEnd {...props} />
          ) : (
            <BackEnd {...props} />
          ))}
      </div>
    </div>
  );
}

export function ProjectArchitecture(props: Props) {
  if (!props.project.capabilities.includes("project.read")) return <p>{t("arch.noRead")}</p>;
  return <ArchitectureReadings key={props.project.id} {...props} />;
}
