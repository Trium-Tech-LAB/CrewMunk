import type { E3HandoverResponse, E3RequestDto, E3RolesResponse } from "@crewmunk/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { WorkCard } from "./decision-card";
import { fmt, t } from "./i18n";
import { type WorkflowOperation, createWorkflowClient } from "./workflow-api";
import { commandKey, invalidReturn } from "./workflow-values";

export function WorkflowHandover({
  projectId,
  requestId,
  requestVersion,
  taskKey,
  taskTitle,
  identityId,
  signal,
  revision,
  members,
  disabled,
  perform,
  performReadback,
  onAdopt,
  onRefreshRequest,
  onView,
}: {
  projectId: string;
  requestId: string;
  requestVersion: number;
  taskKey: string;
  taskTitle: string;
  identityId: string;
  signal: AbortSignal;
  revision: number;
  members: E3RolesResponse["assignments"];
  disabled: boolean;
  perform: WorkflowOperation;
  performReadback: WorkflowOperation;
  onAdopt: (request: E3RequestDto) => void;
  onRefreshRequest: () => Promise<void>;
  /** Receives the current handover projection, or undefined while it is not current; silent offline. */
  onView?: (view: E3HandoverResponse | undefined) => void;
}) {
  const [snapshot, setSnapshot] = useState<{
    view: E3HandoverResponse;
    revision: number;
    refresh: number;
  }>();
  const [error, setError] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<{ version: number; id: string }>();
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const heading = useId();
  const field = useId();
  const current =
    online &&
    snapshot?.view.requestVersion === requestVersion &&
    snapshot.revision === revision &&
    snapshot.refresh === refresh
      ? snapshot.view
      : undefined;
  const nameOf = (id: string) => members.find((member) => member.user.id === id)?.user.name ?? id;
  const candidates = members.filter(
    (member) =>
      member.user.id !== identityId &&
      member.user.id !== current?.predecessor?.actorId &&
      member.capabilities.includes("project.read") &&
      member.capabilities.includes("project.admit_recipe"),
  );
  const selected = selection?.version === requestVersion ? selection.id : "";
  // Offline, the strip keeps the last reported projection as its last-known value.
  useEffect(() => {
    if (online) onView?.(current);
  }, [current, onView, online]);

  useEffect(() => {
    const offline = () => {
      setOnline(false);
      setSnapshot(undefined);
    };
    const reconnected = () => setOnline(true);
    window.addEventListener("offline", offline);
    window.addEventListener("online", reconnected);
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", reconnected);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload on authoritative revision and explicit refresh.
  useEffect(() => {
    if (!online || signal.aborted) return;
    const loading = new AbortController();
    const active = AbortSignal.any([signal, loading.signal]);
    setError(false);
    void createWorkflowClient(projectId, active)
      .handover.read(requestId, taskKey)
      .then((view) => {
        if (!active.aborted) setSnapshot({ view, revision, refresh });
      })
      .catch(() => {
        if (active.aborted) return;
        setSnapshot(undefined);
        setError(true);
      });
    return () => loading.abort();
  }, [projectId, requestId, taskKey, signal, requestVersion, revision, refresh, online]);

  async function act(kind: "issue" | "accept") {
    if (
      disabled ||
      !navigator.onLine ||
      !current?.basisHash ||
      !current.planRevision ||
      !current.predecessor
    )
      return;
    if (kind === "issue" && (!current.canAssign || !candidates.some((c) => c.user.id === selected)))
      return;
    if (kind === "accept" && (!current.canAccept || !current.grant)) return;
    const predecessorRunId = current.predecessor.id;
    const scope = {
      expectedVersion: current.requestVersion,
      planRevision: current.planRevision,
      basisHash: current.basisHash,
    };
    const grant = current.grant;
    const action = kind === "issue" ? t("handover.assign") : t("handover.take");
    setSnapshot(undefined);
    try {
      // The acknowledged write settles the outcome. Only the write may leave it unknown.
      const written = await perform(action, async (client) => {
        if (kind === "issue") {
          const fields = { ...scope, predecessorRunId, successorId: selected };
          return client.handover.issue(requestId, taskKey, {
            ...fields,
            requestKey: commandKey(keys.current, kind, fields),
          });
        }
        if (!grant) return;
        const fields = {
          ...scope,
          ...(grant.businessDependencyHash
            ? { businessDependencyHash: grant.businessDependencyHash }
            : {}),
        };
        return client.handover.accept(requestId, taskKey, grant.id, {
          ...fields,
          requestKey: commandKey(keys.current, grant.id, fields),
        });
      });
      if (written)
        await performReadback(
          action,
          async (client) => {
            const { request } = await client.request(requestId);
            if (request.id !== requestId) throw invalidReturn();
            return request;
          },
          onAdopt,
        );
    } finally {
      if (!signal.aborted) setRefresh((value) => value + 1);
    }
  }

  if (current?.status === "not_required") return null;
  const changed = snapshot && snapshot.view.requestVersion !== requestVersion;
  const task = taskTitle;
  const successor = current?.grant ? nameOf(current.grant.successorId) : "";
  // One plain sentence: what is happening to the task and what the reader can do about it.
  const lead = !online
    ? t("handover.offline")
    : current
      ? {
          awaiting_stop: t("handover.lead.stopping", { task }),
          awaiting_assignment: current.canAssign
            ? t("handover.lead.choose", { task })
            : t("handover.lead.waiting", { task }),
          assigned: current.canAccept
            ? t("handover.lead.yours", { task })
            : t("handover.lead.assigned", { task, name: successor }),
          accepted: t("handover.lead.accepted", { task, name: successor }),
        }[current.status]
      : error
        ? t("handover.unavailable")
        : changed
          ? t("handover.outdated")
          : t("handover.pending");
  // The resolution owner stays visible while the stop is awaited (CLR-B12).
  const suspended =
    current?.status === "awaiting_stop" || current?.status === "awaiting_assignment";
  const next =
    current?.status === "assigned"
      ? current.grant?.successorId
      : suspended
        ? current.resolutionOwnerId
        : undefined;
  const maxCost = current?.grant?.maxCostCents;
  return (
    <WorkCard
      labelledBy={heading}
      heading={
        <div className="section-heading">
          <h3 id={heading}>
            {t("handover.title")} · {taskTitle}
          </h3>
          <button
            className="button secondary"
            type="button"
            onClick={() => {
              setRefresh((n) => n + 1);
              void onRefreshRequest();
            }}
          >
            {t("handover.refresh")}
          </button>
        </div>
      }
      lead={<output>{lead}</output>}
      next={[
        next ? `${t("handover.next")} · ${nameOf(next)}` : suspended && t("handover.noOwner"),
        suspended && current.waitingOn === "manager_grant" && t("handover.managerGrant"),
        suspended && current.waitingOn === "successor_grant" && t("handover.successorGrant"),
      ].filter(Boolean)}
      facts={
        current
          ? [
              {
                term: t("work.fact.status"),
                value: {
                  awaiting_stop: t("handover.stopping"),
                  awaiting_assignment: t("handover.waiting"),
                  assigned: t("handover.assigned"),
                  accepted: t("handover.accepted"),
                }[current.status],
              },
              { term: t("handover.request"), value: current.requestVersion },
              ...(current.planRevision
                ? [{ term: t("handover.plan"), value: current.planRevision }]
                : []),
              ...(current.grant
                ? [
                    { term: t("handover.successor"), value: successor },
                    { term: t("work.fact.profile"), value: <code>{current.grant.profileId}</code> },
                    {
                      term: t("work.fact.cost"),
                      value:
                        maxCost == null
                          ? t("handover.noCost")
                          : `${t("handover.bound")} ${fmt.eur(maxCost / 100)}`,
                    },
                  ]
                : []),
            ]
          : []
      }
    >
      {current?.canAssign && (
        <form
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            void act("issue");
          }}
        >
          <label htmlFor={field}>{t("handover.successor")}</label>
          <select
            id={field}
            value={selected}
            disabled={disabled}
            onChange={(event) =>
              setSelection({ version: requestVersion, id: event.currentTarget.value })
            }
          >
            <option value="">{t("handover.select")}</option>
            {candidates.map((member) => (
              <option key={member.user.id} value={member.user.id}>
                {member.user.name}
              </option>
            ))}
          </select>
          <button className="button primary" type="submit" disabled={disabled || !selected}>
            {t("handover.assign")}
          </button>
        </form>
      )}
      {current?.canAccept && (
        <button
          className="button primary"
          type="button"
          disabled={disabled}
          onClick={() => void act("accept")}
        >
          {t("handover.take")}
        </button>
      )}
    </WorkCard>
  );
}
