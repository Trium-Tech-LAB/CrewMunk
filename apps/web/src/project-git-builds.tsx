import {
  E3ErrorResponseSchema,
  type GitBuild,
  GitBuildResponseSchema,
  GitBuildsResponseSchema,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, requestJson, requestResponse } from "./api";
import { Digest, WorkCard } from "./decision-card";
import { fmt, t } from "./i18n";
export function gitBuildDiagnostic(build: Pick<GitBuild, "reason" | "exitCode">) {
  if (!build.reason) return "";
  const reason = t(`builds.failure.${build.reason}`);
  return build.exitCode
    ? `${reason} ${t("builds.exitCode", { code: String(build.exitCode) })}`
    : reason;
}
type Props = {
  projectId: string;
  canSubmit: boolean;
  onCorrect: (id: string, reason: string) => void;
  onOpenRequest: (id: string) => void;
  /** A first value shown before the read settles (server render and tests). */
  initialBuilds?: ReturnType<typeof GitBuildsResponseSchema.parse>;
};
export function ProjectGitBuilds({
  projectId,
  canSubmit,
  onCorrect,
  onOpenRequest,
  initialBuilds,
}: Props) {
  const path = `/api/e3/projects/${projectId}/git-builds`;
  const [state, setState] = useState<ReturnType<typeof GitBuildsResponseSchema.parse> | undefined>(
    initialBuilds,
  );
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState("");
  const [building, setBuilding] = useState(false);
  const key = useRef<string | undefined>(undefined);
  const scope = useRef(new AbortController());
  const sequence = useRef(0);
  const problem = useCallback((cause: unknown) => {
    if (scope.current.signal.aborted) return;
    setPreview(undefined);
    setState(undefined);
    setError(cause instanceof ApiError ? cause.message : t("builds.readFailed"));
  }, []);
  const load = useCallback(async () => {
    const n = ++sequence.current;
    const signal = scope.current.signal;
    try {
      const result = await requestJson(
        path,
        GitBuildsResponseSchema,
        signal,
        "GET",
        undefined,
        E3ErrorResponseSchema,
      );
      if (signal.aborted || n !== sequence.current) return;
      setState(result);
      setError("");
    } catch (cause) {
      if (!signal.aborted && n === sequence.current) problem(cause);
    }
  }, [path, problem]);
  useEffect(() => {
    const current = new AbortController();
    scope.current = current;
    return () => current.abort();
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const running = state?.builds.some((item) => item.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [load, running]);
  async function build() {
    if (building) return;
    const signal = scope.current.signal;
    key.current ??= crypto.randomUUID();
    setBuilding(true);
    setError("");
    try {
      await requestJson(
        path,
        GitBuildResponseSchema,
        signal,
        "POST",
        { requestKey: key.current },
        E3ErrorResponseSchema,
      );
      key.current = undefined;
      await load();
    } catch (cause) {
      if (!signal.aborted) problem(cause);
    } finally {
      if (!signal.aborted) setBuilding(false);
    }
  }
  async function tryVersion(id: string) {
    const signal = scope.current.signal;
    try {
      const res = await requestResponse(
        `${path}/${id}/preview`,
        signal,
        "GET",
        undefined,
        E3ErrorResponseSchema,
      );
      await res.body?.cancel();
      if (!signal.aborted) setPreview(id);
    } catch (cause) {
      if (!signal.aborted) problem(cause);
    }
  }
  return (
    <section className="work-section workflow" aria-labelledby="git-build-title">
      <h2 id="git-build-title">{t("builds.title")}</h2>
      <p className="hint">{t("builds.hint")}</p>
      <div className="actions">
        {state?.canBuild && (
          <button
            type="button"
            className="button primary"
            disabled={building || running}
            onClick={() => void build()}
          >
            {t(state.builds.length ? "builds.rebuild" : "builds.first")}
          </button>
        )}
        <button type="button" className="button secondary" onClick={() => void load()}>
          {t("builds.refresh")}
        </button>
      </div>
      {building && <output>{t("builds.building")}</output>}
      {error && <p role="alert">{error}</p>}
      {state &&
        (state.builds.length === 0 ? (
          <p>{t("builds.none")}</p>
        ) : (
          <ul className="work-cards">
            {state.builds.map((item) => {
              // One primary action: try a ready version, or fix a failed one.
              const correction = item.correctionRequestId;
              const action =
                item.status === "ready" ? (
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => void tryVersion(item.id)}
                  >
                    {t("builds.try")}
                  </button>
                ) : correction ? (
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => onOpenRequest(correction)}
                  >
                    {t("builds.openCorrection")}
                  </button>
                ) : (
                  item.status === "failed" &&
                  canSubmit && (
                    <button
                      type="button"
                      className="button primary"
                      onClick={() => onCorrect(item.id, gitBuildDiagnostic(item))}
                    >
                      {t("builds.createCorrection")}
                    </button>
                  )
                );
              return (
                <li key={item.id}>
                  <WorkCard
                    label={t(`builds.${item.status}`)}
                    lead={t(`builds.lead.${item.status}`)}
                    next={[
                      item.reason && gitBuildDiagnostic(item),
                      item.status === "failed" &&
                        t(
                          correction
                            ? "builds.next.correctionOpen"
                            : canSubmit
                              ? "builds.next.correct"
                              : "builds.next.askCorrection",
                        ),
                    ].filter(Boolean)}
                    facts={[
                      { term: t("work.fact.status"), value: t(`builds.${item.status}`) },
                      {
                        term: t("work.fact.started"),
                        value: (
                          <time dateTime={item.createdAt}>
                            {fmt.dateTime(Date.parse(item.createdAt))}
                          </time>
                        ),
                      },
                      {
                        term: t("work.fact.commit"),
                        value: <Digest value={item.sha} term={t("work.fact.commit")} />,
                      },
                    ]}
                  >
                    {action}
                  </WorkCard>
                </li>
              );
            })}
          </ul>
        ))}
      {preview && (
        <>
          <button type="button" className="button secondary" onClick={() => setPreview(undefined)}>
            {t("builds.close")}
          </button>
          <iframe
            title={t("builds.frame")}
            sandbox=""
            referrerPolicy="no-referrer"
            width="100%"
            height="360"
            src={`${path}/${preview}/preview`}
          />
        </>
      )}
    </section>
  );
}
