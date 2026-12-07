import {
  type BranchMapDetail,
  BranchMapDetailSchema,
  BranchMapRepositoriesSchema,
  type BranchMapRepository,
  type BranchMapReview,
  type GitOrigin,
  type ProjectDto,
  reviewUrl,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiError, api, requestJson } from "./api";
import { forgeLabels } from "./forge-labels";
import { compare, t } from "./i18n";
import "./project-branch-map.css";

type Props = {
  project: ProjectDto;
  identityId: string;
  origin: GitOrigin | null;
  onFailure: (cause: unknown, projectId: string) => void;
};
type View = {
  repositories: BranchMapRepository[];
  partial?: boolean;
  repository?: BranchMapRepository;
  detail?: BranchMapDetail;
};
type Orientation = "vertical" | "horizontal";
type MapNode = { name: string; sha?: string; role: string; kind: "target" | "tip" | "reference" };
const stateLabel = (state: BranchMapReview["state"]) => t(`branches.state.${state}`);

export function mapNodes(
  repository: BranchMapRepository,
  detail: BranchMapDetail,
  origin: GitOrigin | null,
) {
  const heads = new Map(detail.branches?.map((b) => [b.name, b.sha]));
  const names = new Set([repository.branch, ...heads.keys()]);
  for (const review of detail.reviews ?? []) {
    names.add(review.baseRef);
    if (!review.externalHead) names.add(review.headRef);
  }
  if (origin) names.add(origin.branch);
  return [...names]
    .sort((a, b) => {
      if (a === b) return 0;
      if (a === repository.branch) return -1;
      if (b === repository.branch) return 1;
      return compare(a, b);
    })
    .map((name): MapNode => {
      const sha = heads.get(name);
      if (name === repository.branch) {
        const target = repository.source === "association";
        return {
          name,
          sha,
          kind: "target",
          role: t(target ? "branches.role.target" : "branches.role.origin"),
        };
      }
      if (sha) return { name, sha, kind: "tip", role: t("branches.role.tip") };
      return {
        name,
        kind: "reference",
        role: t(name === origin?.branch ? "branches.role.import" : "branches.role.integration"),
      };
    });
}

export function ProjectBranchMap(props: Props) {
  return (
    <BranchWorkspace
      key={JSON.stringify([
        props.identityId,
        props.project.id,
        props.origin?.repositoryId,
        props.origin?.visibility,
      ])}
      {...props}
    />
  );
}

function BranchWorkspace({ project, identityId, origin, onFailure }: Props) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [selected, select] = useState<{ repo: string; name: string } | null>(null);
  const reading = useRef<AbortController | null>(null);
  const preferred = useRef("");
  const pages = useRef<number[]>([]);
  const storageKey = `crewmunk.branches.orientation.${identityId}`;
  const [orientation, setOrientation] = useState<Orientation>(() => {
    try {
      return localStorage.getItem(storageKey) === "horizontal" ? "horizontal" : "vertical";
    } catch {
      return "vertical";
    }
  });
  function orient(value: Orientation) {
    setOrientation(value);
    try {
      localStorage.setItem(storageKey, value);
    } catch {
      /* Session-only preference when storage is blocked. */
    }
  }
  const clear = useCallback(() => {
    reading.current?.abort();
    setView(null);
    setError("");
  }, []);
  const refresh = useCallback(
    async (background = false) => {
      reading.current?.abort();
      if (!background || document.hidden || !navigator.onLine) clear();
      if (document.hidden) return;
      if (!navigator.onLine) {
        setError(t("branches.offline"));
        return;
      }
      const controller = new AbortController();
      reading.current = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const base = `/api/e1/projects/${encodeURIComponent(project.id)}/branch-map`;
      let denied = "";
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const index = await requestJson(base, BranchMapRepositoriesSchema, signal);
          signal.throwIfAborted();
          const repositories = index.repositories.filter((r) => r.id !== denied);
          const repository =
            repositories.find((r) => r.id === preferred.current) ?? repositories[0];
          if (repository?.id !== preferred.current) pages.current = [];
          const next = { repositories, partial: index.partial, repository };
          if (!repository) {
            setView(next);
            setError("");
            return;
          }
          setView((old) => {
            const previous = old?.repository;
            const same =
              previous?.id === repository.id &&
              previous.fullName === repository.fullName &&
              previous.visibility === repository.visibility &&
              previous.source === repository.source &&
              previous.branch === repository.branch;
            return background && !denied && same ? { ...next, detail: old?.detail } : next;
          });
          try {
            const before = pages.current.at(-1);
            const detail = await requestJson(
              `${base}/${encodeURIComponent(repository.id)}${before ? `?before=${before}` : ""}`,
              BranchMapDetailSchema,
              signal,
            );
            signal.throwIfAborted();
            if (detail.repositoryId !== repository.id) throw new Error(t("branches.unexpected"));
            preferred.current = repository.id;
            setView({ ...next, detail });
            setError("");
            return;
          } catch (cause) {
            if (!(cause instanceof ApiError) || ![403, 404].includes(cause.status) || denied)
              throw cause;
            signal.throwIfAborted();
            denied = repository.id;
            select(null);
            setView(null);
          }
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setView(null);
        select(null);
        if (cause instanceof ApiError && cause.status === 401) return onFailure(cause, project.id);
        if (cause instanceof ApiError && [403, 404].includes(cause.status)) {
          try {
            await api.project(project.id, signal);
          } catch (check) {
            if (controller.signal.aborted) return;
            if (check instanceof ApiError && [401, 403, 404].includes(check.status))
              return onFailure(check, project.id);
          }
        }
        if (!controller.signal.aborted) setError(t("branches.unreadable"));
      }
    },
    [clear, project.id, onFailure],
  );
  useEffect(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    const reload = () => void refresh();
    document.addEventListener("visibilitychange", reload, options);
    for (const event of ["focus", "online", "offline", "pageshow"])
      window.addEventListener(event, reload, options);
    window.addEventListener("pagehide", clear, options);
    const poll = window.setInterval(() => void refresh(true), 30_000);
    reload();
    return () => {
      events.abort();
      reading.current?.abort();
      window.clearInterval(poll);
    };
  }, [clear, refresh]);
  const repo = view?.repository;
  const detail = view?.detail;
  const imported =
    origin &&
    repo &&
    origin.repositoryId === repo.id &&
    origin.repository.toLowerCase() === repo.fullName.toLowerCase() &&
    origin.visibility === repo.visibility
      ? origin
      : null;
  const paged = pages.current.length > 0 || detail?.nextBefore !== undefined;
  const nodes = repo && detail ? mapNodes(repo, detail, imported) : [];
  const node =
    nodes.find((b) => repo?.id === selected?.repo && b.name === selected?.name) ?? nodes[0];
  return (
    <div className="branch-workspace">
      <div className="branch-toolbar">
        {view && view.repositories.length > 0 && (
          <label className="field">
            {t("branches.repository")}
            <select
              value={repo?.id ?? ""}
              onChange={(e) => {
                preferred.current = e.currentTarget.value;
                pages.current = [];
                select(null);
                void refresh();
              }}
            >
              {view.repositories.map((r) => (
                <option value={r.id} key={r.id}>
                  {r.fullName} · {forgeLabels(r.id).provider} ·{" "}
                  {t(r.visibility === "private" ? "forge.private" : "forge.public")}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="button" className="button secondary" onClick={() => void refresh()}>
          {t("branches.refresh")}
        </button>
      </div>
      {view?.partial && <output className="hint">{t("branches.partial")}</output>}
      <div className="branch-layout">
        <section className="branch-atlas" aria-label={t("branches.title")}>
          <header className="branch-atlas-head">
            <h2>{t("branches.title")}</h2>
            <fieldset className="branch-orientation" aria-label={t("branches.orientation")}>
              {(["vertical", "horizontal"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={orientation === value}
                  onClick={() => orient(value)}
                >
                  {t(value === "vertical" ? "branches.vertical" : "branches.horizontal")}
                </button>
              ))}
            </fieldset>
          </header>
          {error ? (
            <p role="alert" className="branch-message">
              {error}
            </p>
          ) : !view || (repo && !detail) ? (
            <output className="branch-message">{t("branches.loading")}</output>
          ) : !repo || !detail || !node ? (
            <p className="branch-message">
              {view.partial ? t("branches.listUnavailable") : t("branches.noRepository")}
            </p>
          ) : (
            <>
              {detail.branches === null && (
                <output className="branch-message">{t("branches.branchesUnavailable")}</output>
              )}
              {detail.branches?.length === 0 && (
                <p className="branch-message">{t("branches.noBranch")}</p>
              )}
              <BranchGraph
                nodes={nodes}
                reviews={detail.reviews ?? []}
                orientation={orientation}
                selected={node.name}
                select={(name) => select({ repo: repo.id, name })}
              />
              <section className="branch-inspect" aria-label={t("branches.selected")}>
                <h3>{t("branches.selected")}</h3>
                <strong className="branch-ref">{node.name}</strong>
                <dl>
                  <dt>{t("branches.role")}</dt>
                  <dd>{node.role}</dd>
                  <dt>{t("branches.head")}</dt>
                  <dd>
                    {node.sha ? (
                      <code>{node.sha}</code>
                    ) : detail.branches === null ? (
                      t("branches.headUnavailable")
                    ) : (
                      t("branches.headMissing")
                    )}
                  </dd>
                  {imported?.branch === node.name && (
                    <>
                      <dt>{t("branches.importSha")}</dt>
                      <dd>
                        <code>{imported.sha}</code>
                      </dd>
                    </>
                  )}
                </dl>
              </section>
            </>
          )}
        </section>
        {repo && detail && node && (
          <div>
            <BranchReviews repo={repo} detail={detail} node={node.name} paged={paged} />
            {paged && (
              <nav aria-label={t("branches.pages")} className="branch-pages">
                <p>{t("branches.pageNote")}</p>
                {pages.current.length > 0 && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => {
                      pages.current.pop();
                      void refresh();
                    }}
                  >
                    {t("branches.newer")}
                  </button>
                )}
                {detail.nextBefore !== undefined && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => {
                      if (detail.nextBefore !== undefined) pages.current.push(detail.nextBefore);
                      void refresh();
                    }}
                  >
                    {t("branches.older")}
                  </button>
                )}
              </nav>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function BranchGraph({
  nodes,
  reviews,
  orientation,
  selected,
  select,
}: {
  nodes: MapNode[];
  reviews: BranchMapReview[];
  orientation: Orientation;
  selected: string;
  select: (name: string) => void;
}) {
  const horizontal = orientation === "horizontal";
  const arrow = useId();
  const indexes = new Map(nodes.map((node, i) => [node.name, i]));
  const pairs = new Map<
    string,
    { from: number; to: number; state: BranchMapReview["state"] | "mixed" }
  >();
  for (const review of reviews) {
    const source = indexes.get(review.headRef);
    const target = indexes.get(review.baseRef);
    if (review.externalHead || source === undefined || target === undefined || source === target)
      continue;
    const key = JSON.stringify([source, target]);
    const prior = pairs.get(key);
    pairs.set(key, {
      from: source,
      to: target,
      state: prior && prior.state !== review.state ? "mixed" : review.state,
    });
  }
  const step = horizontal ? 156 : 58;
  const viewport = useRef<HTMLDivElement>(null);
  const selectedIndex = indexes.get(selected) ?? 0;
  useLayoutEffect(() => {
    const scroll = viewport.current;
    if (!scroll) return;
    const offset = horizontal ? "scrollLeft" : "scrollTop";
    const extent = horizontal ? scroll.clientWidth : scroll.clientHeight;
    const start = selectedIndex * step;
    if (start < scroll[offset]) scroll[offset] = start;
    else if (start + step > scroll[offset] + extent) scroll[offset] = start + step - extent;
  }, [horizontal, selectedIndex, step]);
  const length = nodes.length * step;
  const at = (i: number) => (i + 0.5) * step;
  const xy = (a: number, b: number) => (horizontal ? `${b} ${a}` : `${a} ${b}`);
  const point = 70;
  return (
    <div className="branch-graph" data-orientation={orientation}>
      <p className="branch-graph-caption">
        {pairs.size ? t("branches.caption") : t("branches.noLink")}
      </p>
      <div className="branch-scroll" ref={viewport}>
        <div className="branch-canvas" style={horizontal ? { width: length } : undefined}>
          <svg
            className="branch-traces"
            aria-hidden="true"
            viewBox={horizontal ? `0 0 ${length} 94` : undefined}
            preserveAspectRatio="none"
          >
            <defs>
              <marker
                id={arrow}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5"
                markerHeight="5"
                orient="auto"
              >
                <path d="m0 0 8 4-8 4z" fill="context-stroke" />
              </marker>
            </defs>
            {[...pairs].map(([key, { from, to, state }], i) => {
              const lane = 8 + (i % 6) * 7;
              const a = at(from);
              const b = at(to);
              const dir = Math.sign(b - a);
              return (
                <path
                  key={key}
                  className="branch-trace"
                  data-state={state}
                  markerEnd={`url(#${arrow})`}
                  d={`M${xy(point - 5, a)} C${xy(lane, a)} ${xy(lane, a)} ${xy(lane, a + dir * 15)} L${xy(lane, b - dir * 15)} Q${xy(lane, b)} ${xy(point - 9, b)}`}
                />
              );
            })}
            {nodes.map((b, i) => (
              <g key={b.name} className={`branch-mark ${b.kind}`}>
                <line
                  className="branch-leader"
                  x1={horizontal ? at(i) : point + 6}
                  x2={horizontal ? at(i) : "100%"}
                  y1={horizontal ? point + 6 : at(i)}
                  y2={horizontal ? "100%" : at(i)}
                />
                <circle
                  cx={horizontal ? at(i) : point}
                  cy={horizontal ? point : at(i)}
                  r={selected === b.name ? 5.7 : 4.6}
                />
              </g>
            ))}
          </svg>
          <ol className="branch-nodes">
            {nodes.map((b) => (
              <li key={b.name}>
                <button
                  type="button"
                  aria-label={b.name}
                  aria-pressed={selected === b.name}
                  title={b.name}
                  onClick={() => select(b.name)}
                >
                  <span>
                    <strong>{b.name}</strong>
                    <small>{b.role}</small>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      </div>
      {pairs.size > 0 && (
        <ul className="branch-legend" aria-label={t("branches.states")}>
          {[...new Set([...pairs.values()].map((pair) => pair.state))].map((state) => (
            <li key={state} data-state={state}>
              {state === "mixed" ? t("branches.mixed") : stateLabel(state)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function BranchReviews({
  repo,
  detail,
  node,
  paged,
}: { repo: BranchMapRepository; detail: BranchMapDetail; node: string; paged: boolean }) {
  const labels = forgeLabels(repo.id);
  const reviews = detail.reviews?.filter(
    (r) => r.baseRef === node || (!r.externalHead && r.headRef === node),
  );
  return (
    <section className="branch-reviews" aria-label={t("branches.reviews")}>
      <h2>{t("branches.reviews")}</h2>
      {!reviews ? (
        <p>{t("branches.reviewsUnavailable", { review: labels.review })}</p>
      ) : reviews.length === 0 ? (
        <p>{t(paged ? "branches.noReviewPage" : "branches.noReview", { review: labels.review })}</p>
      ) : (
        <ul>
          {reviews.map((r) => (
            <li key={r.number}>
              <div className="branch-review-head">
                <a
                  href={reviewUrl(repo.id, repo.fullName, r.number)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {labels.review} {labels.symbol}
                  {r.number}
                </a>
                <span data-state={r.state}>{stateLabel(r.state)}</span>
              </div>
              <dl>
                <dt>{t(r.externalHead ? "branches.externalSource" : "branches.source")}</dt>
                <dd>{r.headRef}</dd>
                <dt>{t("branches.target")}</dt>
                <dd>{r.baseRef}</dd>
              </dl>
              <details>
                <summary>{t("branches.reviewSha", { review: labels.review })}</summary>
                <dl>
                  <dt>{t("branches.source")}</dt>
                  <dd>
                    <code>{r.headSha}</code>
                  </dd>
                  <dt>{t("branches.target")}</dt>
                  <dd>
                    <code>{r.baseSha}</code>
                  </dd>
                </dl>
              </details>
            </li>
          ))}
        </ul>
      )}
      {detail.reviewsPartial && <p>{t("branches.reviewsPartial")}</p>}
    </section>
  );
}
