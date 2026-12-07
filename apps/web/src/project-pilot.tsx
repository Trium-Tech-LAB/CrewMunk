import {
  E3ErrorResponseSchema,
  type GitRecipeCandidate,
  PilotAuthorizationResultSchema,
  type PilotOperation,
  PilotProposalReceiptSchema,
  type PilotState,
  PilotStateSchema,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { Actions, DecisionCard, Digest, type Outcome } from "./decision-card";
import { fmt, t } from "./i18n";
const when = (iso: string) => fmt.dateTime(Date.parse(iso));
// Deployment outcomes in the shared Review vocabulary; "unknown" is never retried by the client.
const outcomes = {
  proposed: "open",
  authorized: "approved",
  applied: "done",
  failed: "failed",
  unknown: "unknown",
} satisfies Record<PilotOperation["status"], Outcome>;

/** One pending or unsettled deployment: a plain sentence, who acts next, then the build proof. */
export function DeploymentCard({
  row,
  operators,
  locked,
  onAuthorize,
}: {
  row: PilotOperation;
  operators: string[];
  locked: boolean;
  onAuthorize: () => void;
}) {
  // Any one operator may authorize: "A or C", never "A and C".
  const who = operators.length ? fmt.list(operators, "disjunction") : t("pilot.operatorToName");
  const deploy = row.kind === "deploy";
  const lead =
    row.status === "unknown"
      ? t("pilot.lead.unknown")
      : row.status === "authorized"
        ? t("pilot.lead.authorized", { name: row.approverName ?? t("actor.unknown") })
        : t(deploy ? "pilot.lead.deploy" : "pilot.lead.rollback", { name: row.proposerName });
  const next =
    row.status === "unknown"
      ? t("pilot.next.unknown")
      : row.status === "authorized"
        ? t("pilot.next.authorized")
        : row.canAuthorize
          ? t("pilot.next.you")
          : t("pilot.next.operators", { operators: who });
  return (
    <DecisionCard
      label={t(deploy ? "pilot.card.deploy" : "pilot.card.rollback")}
      outcome={outcomes[row.status]}
      version={row.sha.slice(0, 7)}
      lead={lead}
      next={next}
      proof={[
        {
          term: t("pilot.card.commit"),
          value: <Digest value={row.sha} term={t("pilot.card.commit")} size={7} />,
        },
        {
          term: t("pilot.card.digest"),
          value: <Digest value={row.sha256} term={t("pilot.card.digest")} />,
        },
        {
          term: t("pilot.card.proposed"),
          value: t("pilot.proposedBy", { name: row.proposerName, at: when(row.createdAt) }),
        },
      ]}
    >
      {/* Only an operator authorizes: anyone else sees who does, not a locked button. */}
      {row.status === "proposed" &&
        (row.canAuthorize ? (
          <Actions
            locked={locked}
            onAct={onAuthorize}
            actions={[
              {
                value: "authorize",
                primary: true,
                label: t(deploy ? "pilot.authorizeDeploy" : "pilot.authorizeRollback"),
              },
            ]}
          />
        ) : (
          <p className="hint">{t("pilot.card.reason")}</p>
        ))}
    </DecisionCard>
  );
}

export function ProjectPilot({
  projectId,
  eligible,
  disabled,
}: { projectId: string; eligible: GitRecipeCandidate | undefined; disabled: boolean }) {
  const base = `/api/e3/projects/${projectId}/pilot`;
  const scope = useRef(new AbortController());
  const seq = useRef(0);
  const key = useRef<{ input: string; id: string } | null>(null);
  const [state, setState] = useState<PilotState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    const n = ++seq.current;
    const signal = scope.current.signal;
    try {
      const { pilot } = await requestJson(
        base,
        PilotStateSchema,
        signal,
        "GET",
        undefined,
        E3ErrorResponseSchema,
      );
      if (signal.aborted || n !== seq.current) return;
      setState(pilot);
      setError("");
      setOpen((id) => (pilot?.active?.id === id ? id : null));
    } catch (cause) {
      if (signal.aborted || n !== seq.current) return;
      setState(null);
      setOpen(null);
      setError(
        cause instanceof ApiError && [401, 403, 404].includes(cause.status)
          ? ""
          : t("pilot.unavailable"),
      );
    }
  }, [base]);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    void load();
    const focus = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener("focus", focus);
    return () => {
      controller.abort();
      window.removeEventListener("focus", focus);
    };
  }, [load]);
  async function act(work: (signal: AbortSignal) => Promise<void>) {
    if (disabled || busy) return;
    const signal = scope.current.signal;
    setBusy(true);
    setError("");
    try {
      await work(signal);
      if (!signal.aborted) await load();
    } catch (cause) {
      if (!signal.aborted) {
        await load();
        if (!signal.aborted)
          setError(cause instanceof ApiError ? cause.message : t("pilot.unreachable"));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  async function propose(kind: "deploy" | "rollback", signal: AbortSignal) {
    if (!state) return;
    const target =
      kind === "deploy" && eligible
        ? { buildId: eligible.id, sha: eligible.sha, sha256: eligible.sha256 }
        : kind === "rollback"
          ? state.previous
          : null;
    if (!target?.sha256) return;
    const body = {
      kind,
      buildId: target.buildId,
      sha: target.sha,
      sha256: target.sha256,
      environmentId: state.environmentId,
      expectedOperationId: state.active?.id ?? null,
    };
    const input = JSON.stringify(body);
    if (key.current?.input !== input) key.current = { input, id: crypto.randomUUID() };
    await requestJson(
      `${base}/proposals`,
      PilotProposalReceiptSchema,
      signal,
      "POST",
      { ...body, id: key.current.id },
      E3ErrorResponseSchema,
    );
    key.current = null;
  }
  async function approve(row: PilotOperation, signal: AbortSignal) {
    const { kind, buildId, sha, sha256, environmentId, expectedOperationId } = row;
    await requestJson(
      `${base}/proposals/${row.id}/authorize`,
      PilotAuthorizationResultSchema,
      signal,
      "POST",
      { kind, buildId, sha, sha256, environmentId, expectedOperationId },
      E3ErrorResponseSchema,
    );
  }
  if (!state && !error) return null;
  const locked = disabled || busy;
  const pending = state?.history.filter((row) =>
    ["proposed", "authorized", "unknown"].includes(row.status),
  );
  return (
    <section aria-label={t("pilot.title")}>
      <h3>{t("pilot.title")}</h3>
      {state && (
        <>
          <p>
            {state.transport === "ssh"
              ? t("pilot.remote")
              : state.observed === "unknown"
                ? t("pilot.pilot")
                : t("pilot.local")}{" "}
            <code>{state.environmentId}</code>
          </p>
          <p>
            {t("pilot.branch")} <code>{state.branch}</code> ·{" "}
            {t("pilot.authorizedBy", {
              operators: state.operators.join(", ") || t("pilot.operatorToName"),
            })}
          </p>
          <section aria-label={t("pilot.live")}>
            <h4>
              {state.observed === "live"
                ? t("pilot.live")
                : state.observed === "empty"
                  ? t("pilot.empty")
                  : t("pilot.liveUnknown")}
            </h4>
            {state.active && (
              <>
                <p>
                  {t("pilot.deployedCommit")} <code>{state.active.sha}</code>
                </p>
                <p>
                  {t("pilot.servedDigest")} <code>{state.active.sha256}</code>
                </p>
              </>
            )}
            <p>
              {t("pilot.checked")} · <time dateTime={state.checkedAt}>{when(state.checkedAt)}</time>
            </p>
            {state.active && state.transport === "ssh" && (
              <p>
                <a href={state.siteOrigin ?? `${base}/site`} target="_blank" rel="noreferrer">
                  {t("pilot.openRemote")}
                </a>
              </p>
            )}
            {state.active &&
              (open === state.active.id ? (
                <>
                  <button type="button" className="button secondary" onClick={() => setOpen(null)}>
                    {t("pilot.closeSite")}
                  </button>
                  <iframe
                    title={t("pilot.frame")}
                    sandbox=""
                    referrerPolicy="no-referrer"
                    width="100%"
                    height="320"
                    src={`${base}/site`}
                  />
                </>
              ) : (
                <button
                  type="button"
                  className="button secondary"
                  disabled={locked}
                  onClick={() => setOpen(state.active?.id ?? null)}
                >
                  {t("pilot.openSite")}
                </button>
              ))}
          </section>
          {pending?.map((row) => (
            <DeploymentCard
              key={row.id}
              row={row}
              operators={state.operators}
              locked={locked}
              onAuthorize={() => void act((s) => approve(row, s))}
            />
          ))}
          {state.canPropose && state.observed !== "unknown" && (
            <>
              {eligible && state.active?.buildId !== eligible.id && (
                <div>
                  <p>
                    {t("pilot.validated")} <code>{eligible.sha}</code>
                  </p>
                  <button
                    type="button"
                    className="button primary"
                    disabled={locked}
                    onClick={() => void act((s) => propose("deploy", s))}
                  >
                    {t("pilot.proposeDeploy")}
                  </button>
                </div>
              )}
              {state.previous && (
                <div>
                  <p>
                    {t("pilot.previous")} <code>{state.previous.sha}</code>
                  </p>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={locked}
                    onClick={() => void act((s) => propose("rollback", s))}
                  >
                    {t("pilot.proposeRollback")}
                  </button>
                </div>
              )}
            </>
          )}
          {state.history.length > 0 && (
            <details open>
              <summary>{t("pilot.history")}</summary>
              <ul>
                {state.history.map((row) => (
                  <li key={row.id}>
                    <strong>
                      {t("pilot.row", {
                        kind: t(
                          row.kind === "deploy" ? "pilot.kind.deploy" : "pilot.kind.rollback",
                        ),
                        status: t(`pilot.status.${row.status}`),
                      })}
                    </strong>{" "}
                    · <code>{row.sha}</code>
                    <p>
                      {t("pilot.proposedBy", { name: row.proposerName, at: when(row.createdAt) })}
                      {row.approverName &&
                        ` · ${t("pilot.approvedBy", { name: row.approverName })}`}
                      {row.approvedAt && ` · ${when(row.approvedAt)}`}
                      {row.appliedAt && ` · ${t("pilot.appliedAt", { at: when(row.appliedAt) })}`}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <button
        type="button"
        className="button secondary"
        disabled={locked}
        onClick={() => void load()}
      >
        {t("pilot.refresh")}
      </button>
    </section>
  );
}
