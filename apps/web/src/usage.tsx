import {
  E3ErrorResponseSchema,
  type E3UsageResponse,
  E3UsageResponseSchema,
  type ProjectDto,
  tolerant,
} from "@crewmunk/contracts";
import { useEffect, useState } from "react";
import { ApiError, requestJson } from "./api";
import { fmt, t } from "./i18n";
import { profileLabel } from "./run-profile";
import "./usage.css";

type Totals = E3UsageResponse["you"]["project"];
type ChatTotals = E3UsageResponse["you"]["chat"];

/** "3 réponses", with how many answered a scheduled question (P3 lot G), when any did. */
const repliesOf = (chat: ChatTotals) =>
  [
    t("usage.chat.replies", { count: chat.callCount }),
    chat.scheduledCalls ? t("usage.chat.scheduled", { count: chat.scheduledCalls }) : "",
  ]
    .filter(Boolean)
    .join(", ");
const UsageResponse = tolerant(E3UsageResponseSchema);

function Stat({
  value,
  label,
  unknown = false,
}: { value: string; label: string; unknown?: boolean }) {
  return (
    <div className="usage-stat">
      <b className={unknown ? "usage-unknown" : "big-number"}>{value}</b>
      <span className="label">{label}</span>
    </div>
  );
}

function Stats({ totals, spent, all }: { totals: Totals; spent: string; all: boolean }) {
  return (
    <div className="usage-stats">
      <Stat value={fmt.eurCents(totals.settledCents)} label={spent} />
      {(all || totals.reservedCents > 0) && (
        <Stat value={fmt.eurCents(totals.reservedCents)} label={t("usage.reserved")} />
      )}
      {(all || totals.unknownRuns > 0) && (
        <Stat
          value={t("usage.unknown.runs", { count: totals.unknownRuns })}
          label={t("usage.unknown")}
          unknown
        />
      )}
    </div>
  );
}

/** Reads only: no button, field or export (D38). Each person's spend comes only for Can manage. */
export function UsageReport({ data, projectName }: { data: E3UsageResponse; projectName: string }) {
  const { you, project, byPerson } = data;
  const { cap, capStatus } = project;
  // What admission does with the caps: count against them, refuse every run, or none is set.
  const capLine = cap
    ? t(capStatus === "in_force" ? "usage.cap.share" : "usage.cap.blocked", {
        used: fmt.eurCents(cap.usedOrHeldCents),
        cap: fmt.eurCents(cap.limitCents),
      })
    : t(capStatus === "none" ? "usage.cap.none" : "usage.cap.missing");
  const month = fmt.month(new Date(`${data.month}-01T00:00:00Z`));
  return (
    <section className="usage" aria-labelledby="usage-title">
      <h2 id="usage-title">{t("usage.title")}</h2>
      <p className="hint">{t("usage.lede")}</p>
      <section className="work-section" aria-labelledby="usage-you">
        <h3 className="label" id="usage-you">
          {t("usage.you.title", { month })}
        </h3>
        <Stats totals={you.allProjects} spent={t("usage.you.spent")} all={false} />
        <p className="hint">
          {t("usage.you.across", { project: fmt.eurCents(you.project.settledCents) })}
        </p>
        <p className="hint">
          {[
            t("usage.you.chat", {
              replies: repliesOf(you.chat),
              settled: fmt.eurCents(you.chat.settledCents),
            }),
            you.chat.reservedCents > 0 &&
              t("usage.chat.held", { amount: fmt.eurCents(you.chat.reservedCents) }),
            you.chat.unknownCalls > 0 && t("usage.chat.unknown", { count: you.chat.unknownCalls }),
          ]
            .filter(Boolean)
            .join(" ")}
        </p>
      </section>
      <section className="work-section" aria-labelledby="usage-project">
        <h3 className="label" id="usage-project">
          {t("usage.project.title", { project: projectName, month })}
        </h3>
        <Stats totals={project} spent={t("usage.settled")} all />
        <p className="hint">{capLine}</p>
        {project.chat.callCount > 0 && (
          <p className="hint">
            {[
              t("usage.project.chat", {
                replies: repliesOf(project.chat),
              }),
              project.chat.unknownCalls > 0 &&
                t("usage.chat.unknown", { count: project.chat.unknownCalls }),
            ]
              .filter(Boolean)
              .join(" ")}
          </p>
        )}
        <p className="hint">{t("usage.unknownRule")}</p>
        {project.apps?.length ? (
          <>
            <h4 id="usage-apps">{t("usage.apps.title")}</h4>
            <ul className="usage-apps" aria-labelledby="usage-apps">
              {project.apps.map((used) => (
                <li key={used.app}>
                  {t("usage.apps.line", {
                    app: t(`usage.app.${used.app}`),
                    reads: t("usage.apps.reads", { count: used.reads }),
                    writes: t("usage.apps.writes", { count: used.writes }),
                  })}
                </li>
              ))}
            </ul>
            <p className="hint">{t("usage.apps.free")}</p>
          </>
        ) : null}
        <h4 id="usage-runs">{t("usage.runs.title")}</h4>
        {project.runs.length ? (
          <div className="usage-table">
            <table className="usage-runs" aria-labelledby="usage-runs">
              <thead>
                <tr>
                  <th scope="col">{t("usage.runs.what")}</th>
                  <th scope="col">{t("usage.runs.source")}</th>
                  <th scope="col">{t("usage.runs.profile")}</th>
                  <th scope="col">{t("usage.runs.cost")}</th>
                </tr>
              </thead>
              <tbody>
                {project.runs.map((run) => (
                  <tr key={run.id}>
                    <td>{run.title}</td>
                    <td>{t(`usage.source.${run.source}`)}</td>
                    <td>{profileLabel(run.profile)}</td>
                    <td>
                      {run.cost.status === "unknown"
                        ? t("usage.cost.unknown")
                        : t(`usage.cost.${run.cost.status}`, {
                            amount: fmt.eurCents(run.cost.cents),
                          })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="hint">{t("usage.runs.none")}</p>
        )}
        {project.runCount > project.runs.length && (
          <p className="hint">
            {t("usage.runs.more", { shown: project.runs.length, count: project.runCount })}
          </p>
        )}
      </section>
      {byPerson ? (
        <section className="work-section" aria-labelledby="usage-people">
          <h3 className="label" id="usage-people">
            {t("usage.people.title")}
          </h3>
          <ul className="usage-people">
            {byPerson.map((person) => (
              <li key={person.user.id}>
                <div>
                  <div>{person.user.name}</div>
                  <div className="hint">
                    {[
                      person.reservedCents > 0 &&
                        t("usage.cost.reserved", { amount: fmt.eurCents(person.reservedCents) }),
                      person.unknownRuns > 0 &&
                        `${t("usage.unknown.runs", { count: person.unknownRuns })} · ${t("usage.unknown")}`,
                      person.chat.callCount > 0 &&
                        t("usage.people.chat", {
                          replies: repliesOf(person.chat),
                        }),
                      person.chat.unknownCalls > 0 &&
                        t("usage.chat.unknown", { count: person.chat.unknownCalls }),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <b>{t("usage.cost.settled", { amount: fmt.eurCents(person.settledCents) })}</b>
              </li>
            ))}
          </ul>
          <p className="hint">{t("usage.people.manager")}</p>
        </section>
      ) : (
        <p className="hint">{t("usage.people.readonly")}</p>
      )}
    </section>
  );
}

export function UsageView({
  project,
  onFailure,
}: {
  project: ProjectDto;
  onFailure: (cause: unknown, projectId: string) => void;
}) {
  const [data, setData] = useState<E3UsageResponse>();
  const [problem, setProblem] = useState("");
  useEffect(() => {
    const reading = new AbortController();
    requestJson(
      `/api/e3/projects/${encodeURIComponent(project.id)}/usage`,
      UsageResponse,
      reading.signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ).then(setData, (cause) => {
      if (reading.signal.aborted) return;
      // A lost session or access leaves the project, as every project screen does.
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status))
        onFailure(cause, project.id);
      else setProblem(cause instanceof ApiError ? cause.message : t("error.UNAVAILABLE"));
    });
    return () => reading.abort();
  }, [project.id, onFailure]);
  if (data) return <UsageReport data={data} projectName={project.name} />;
  return problem ? (
    <p role="alert" className="error">
      {problem}
    </p>
  ) : (
    <output className="hint">{t("usage.loading")}</output>
  );
}
