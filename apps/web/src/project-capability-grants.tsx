import {
  type AssignableCapability,
  AssignableCapabilitySchema,
  type Capability,
  type CapabilityGrantsResponse,
  type MembersResponse,
  type ProjectAccessAuditResponse,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";
import { fmt, t } from "./i18n";

// Contract 2.5: rights are granted one at a time to another member; roles grant nothing.
const capabilityName = (capability: AssignableCapability) => t(`access.capability.${capability}`);

// The access log the hint refers to: who changed what for whom (contract 2.5, CI-10).
type AccessEvent = ProjectAccessAuditResponse["events"][number];

export function AccessLogView({
  events,
  members,
}: {
  events: AccessEvent[];
  members: MembersResponse["members"];
}) {
  // A former member keeps their identifier: the log never drops who acted or for whom.
  const name = (id: string) => members.find(({ user }) => user.id === id)?.user.name ?? id;
  return (
    <section aria-labelledby="access-log-title">
      <h4 id="access-log-title">{t("access.log.title")}</h4>
      {events.length ? (
        <ol className="members">
          {events.map((event) => {
            const capability = AssignableCapabilitySchema.safeParse(event.capability).success
              ? capabilityName(event.capability as AssignableCapability)
              : event.capability;
            const target =
              event.type === "invitation.accepted" || !event.targetUserId
                ? null
                : name(event.targetUserId);
            return (
              <li key={event.id}>
                <time dateTime={event.createdAt}>{fmt.dateTime(Date.parse(event.createdAt))}</time>
                {` · ${[name(event.actorUserId), t(`access.log.${event.type}`), capability, target]
                  .filter(Boolean)
                  .join(" · ")}`}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="hint">{t("access.log.empty")}</p>
      )}
    </section>
  );
}

type Toggle = (userId: string, capability: AssignableCapability, held: boolean) => void;

/**
 * Only someone who holds the spending right may grant it (server: capabilityGrantPrerequisite);
 * anyone who manages access may withdraw it. Unknown rights of the reader offer every action.
 */
const offered = (capability: string, held: boolean, actor?: readonly Capability[]) =>
  held || capability !== "project.admit_metered_run" || !actor || actor.includes(capability);

export function CapabilityGrantsView({
  grants,
  members,
  actorCapabilities,
  disabled,
  onToggle,
}: {
  grants: CapabilityGrantsResponse;
  members: MembersResponse["members"];
  /** The reader's own rights on the project. */
  actorCapabilities?: readonly Capability[];
  disabled: boolean;
  onToggle: Toggle;
}) {
  return (
    <ul className="members">
      {members.map(({ user }) => {
        // Eligibility and held rights come from the versioned read only, never from /members.
        const listed = grants.members.find((item) => item.userId === user.id);
        const editable = listed?.editable;
        const capabilities = listed?.capabilities ?? [];
        return (
          <li key={user.id} className="member-row">
            <div>
              <strong>{user.name}</strong>
              {editable ? (
                <ul>
                  {grants.capabilities.map((capability) => {
                    const held = capabilities.includes(capability);
                    if (!offered(capability, held, actorCapabilities)) return null;
                    return (
                      <li key={capability}>
                        <span>{capabilityName(capability)}</span>{" "}
                        <button
                          type="button"
                          className={held ? "button danger" : "button secondary"}
                          disabled={disabled}
                          aria-label={`${held ? t("access.grant.revoke") : t("access.grant.grant")} · ${capabilityName(capability)} · ${user.name}`}
                          onClick={() => onToggle(user.id, capability, held)}
                        >
                          {held ? t("access.grant.revoke") : t("access.grant.grant")}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="hint">{editable === false ? t("access.grant.self") : ""}</p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function ProjectCapabilityGrants({
  projectId,
  members,
  actorCapabilities,
  disabled,
  onChanged,
}: {
  projectId: string;
  members: MembersResponse["members"];
  actorCapabilities?: readonly Capability[];
  disabled: boolean;
  onChanged: () => void;
}) {
  const [grants, setGrants] = useState<CapabilityGrantsResponse>();
  const [log, setLog] = useState<AccessEvent[]>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");

  const load = useCallback(
    async (signal: AbortSignal, message = "") => {
      try {
        const [current, audit] = await Promise.all([
          api.capabilityGrants(projectId, signal),
          api.accessAudit(projectId, signal),
        ]);
        setGrants(current);
        setLog(audit.events);
        setStatus(message);
      } catch {
        if (!signal.aborted) setStatus(t("access.grant.unavailable"));
      }
    },
    [projectId],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const toggle: Toggle = async (userId, capability, held) => {
    const version = grants?.members.find((item) => item.userId === userId)?.version;
    if (!version || pending) return;
    const controller = new AbortController();
    setPending(true);
    setStatus(t("access.grant.saving"));
    try {
      await api.changeCapability(
        projectId,
        userId,
        {
          commandId: crypto.randomUUID(),
          action: held ? "revoke" : "grant",
          capability,
          expectedVersion: version,
        },
        controller.signal,
      );
      await load(controller.signal, held ? t("access.grant.revoked") : t("access.grant.granted"));
    } catch (cause) {
      const conflict = cause instanceof ApiError && cause.code === "REVISION_CONFLICT";
      await load(
        controller.signal,
        conflict ? t("access.grant.conflict") : t("access.grant.refused"),
      );
    } finally {
      setPending(false);
      onChanged();
    }
  };

  return (
    <section aria-labelledby="capability-grants-title">
      <h3 id="capability-grants-title">{t("access.grant.title")}</h3>
      <p className="hint">{t("access.grant.hint")}</p>
      <output className="hint">{grants ? status : t("access.grant.loading")}</output>
      {grants && (
        <CapabilityGrantsView
          grants={grants}
          members={members}
          actorCapabilities={actorCapabilities}
          disabled={disabled || pending}
          onToggle={toggle}
        />
      )}
      {log && <AccessLogView events={log} members={members} />}
    </section>
  );
}
