import {
  type AccessLevel,
  AccessLevelSchema,
  type Capability,
  type E3ConfigResponse,
  type E3RoleId,
  type E3RolesResponse,
  type MembersResponse,
  type PeopleResponse,
} from "@crewmunk/contracts";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";
import { ProjectCapabilityGrants } from "./project-capability-grants";
import { createWorkflowClient } from "./workflow-api";
import { WorkflowRolePanel } from "./workflow-presentation";
import "./people-access.css";

type Member = PeopleResponse["members"][number];
type Level = Member["level"];
const levels = AccessLevelSchema.options;
const levelWord = (level: Level) => t(`people.level.${level}`);

/** D24, DIRECTION §10b: one local owner, so People & access is one sentence and reads nothing. */
export function SoloPeople() {
  return <p className="hint">{t("people.solo")}</p>;
}

/** The line a refused change leaves: a stale version, an invalid role, or any other refusal. */
export function peopleNotice(cause: unknown, name: string) {
  if (cause instanceof ApiError && cause.code === "REVISION_CONFLICT")
    return t("people.stale", { name });
  if (cause instanceof ApiError && cause.code === "VALIDATION_ERROR")
    return t("people.labelInvalid");
  return t("people.refused");
}

/** A person's free-text role, saved on Enter and when the field is left; the server's value wins. */
function LabelField({
  member,
  busy,
  onLabel,
}: {
  member: Member;
  busy: boolean;
  onLabel: (member: Member, label: string | null) => void;
}) {
  const [value, setValue] = useState(member.label ?? "");
  const input = useRef<HTMLInputElement>(null);
  // Set when this field sends its role, cleared when typing starts again.
  const committed = useRef(false);
  // A read of the list (after a save, a refusal included) puts the server's value back, without
  // moving the focus: a refused role neither stays in the field nor goes out again on blur. A role
  // still being typed is left alone when another person's save reads the list again.
  useEffect(() => {
    if (committed.current || document.activeElement !== input.current) setValue(member.label ?? "");
  }, [member]);
  const commit = () => {
    const label = value.trim() || null;
    if (label === member.label) return;
    committed.current = true;
    onLabel(member, label);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        commit();
      }}
    >
      <input
        className="role-input"
        type="text"
        value={value}
        maxLength={40}
        autoComplete="off"
        placeholder={t("people.addLabel")}
        aria-label={t("people.labelOf", { name: member.user.name })}
        disabled={busy}
        ref={input}
        onChange={(event) => {
          committed.current = false;
          setValue(event.currentTarget.value);
        }}
        onBlur={commit}
      />
    </form>
  );
}

/**
 * Remove access asks first: it also cancels the person's pending invitations. Keep and Esc close the
 * question and return the focus to Remove access.
 */
function RemoveAccess({
  user,
  busy,
  onRemove,
}: {
  user: Member["user"];
  busy: boolean;
  onRemove: (userId: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const question = useId();
  const keep = () => {
    opener.current?.focus();
    setAsking(false);
  };
  return (
    <span
      className="member-remove"
      onKeyDown={(event) => {
        if (!asking || event.key !== "Escape") return;
        // Handled here, so Esc does not also leave Settings.
        event.preventDefault();
        event.stopPropagation();
        keep();
      }}
    >
      <button
        ref={opener}
        type="button"
        className="button danger"
        disabled={busy}
        aria-label={t("access.removeLabel", { name: user.name })}
        aria-expanded={asking}
        aria-controls={asking ? question : undefined}
        onClick={() => setAsking(!asking)}
      >
        {t("access.remove")}
      </button>
      {asking && (
        <fieldset className="member-confirm" id={question} aria-labelledby={`${question}-text`}>
          <p id={`${question}-text`}>{t("people.removeQuestion", { name: user.name })}</p>
          <span className="member-confirm-actions">
            <button
              type="button"
              className="button danger"
              disabled={busy}
              onClick={() => {
                setAsking(false);
                onRemove(user.id);
              }}
            >
              {t("people.removeConfirm")}
            </button>
            <button type="button" className="button secondary" onClick={keep}>
              {t("people.removeKeep")}
            </button>
          </span>
        </fieldset>
      )}
    </span>
  );
}

/**
 * People & access (D37, DIRECTION §10b), one row per person as the server lists them: the level and
 * the free-text role are controls only on rows the server marks `editable`, and the removal only
 * when it says `canManage`. The server checks capabilities, never these words.
 */
export function PeopleView({
  people,
  selfId,
  busy,
  status,
  formal = false,
  rolePanel,
  onLevel,
  onLabel,
  onRemove,
}: {
  people: PeopleResponse;
  selfId: string;
  /** Another operation of the screen is running (the shell's). */
  busy: boolean;
  status: string;
  /** "Formal approval roles" (Settings › Expert) as the server reports it. */
  formal?: boolean;
  rolePanel?: ReactNode;
  onLevel: (member: Member, level: AccessLevel) => void;
  onLabel: (member: Member, label: string | null) => void;
  onRemove: (userId: string) => void;
}) {
  return (
    <div className="work-section people">
      <output className="hint">{status}</output>
      <ul className="members">
        {people.members.map((member) => {
          const { user, editable } = member;
          const self = user.id === selfId;
          return (
            <li key={user.id} className="member-row person">
              <span className="initial" aria-hidden="true">
                {Array.from(user.name.trim())[0]?.toLocaleUpperCase()}
              </span>
              <div className="member-main">
                <strong>{self ? t("people.you", { name: user.name }) : user.name}</strong>
                <span className="member-email">{user.email}</span>
                {self && <span className="hint">{t("people.self")}</span>}
              </div>
              <div className="member-label">
                {editable ? (
                  <LabelField member={member} busy={busy} onLabel={onLabel} />
                ) : (
                  member.label && <span className="role-tag">{member.label}</span>
                )}
              </div>
              <div className="member-access">
                {editable ? (
                  <select
                    aria-label={t("people.levelOf", { name: user.name })}
                    value={member.level}
                    disabled={busy}
                    onChange={(event) => {
                      const level = AccessLevelSchema.safeParse(event.target.value);
                      if (level.success) onLevel(member, level.data);
                    }}
                  >
                    {member.level === "custom" && (
                      <option value="custom" disabled>
                        {levelWord("custom")}
                      </option>
                    )}
                    {levels.map((level) => (
                      <option key={level} value={level}>
                        {levelWord(level)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="access-word">{levelWord(member.level)}</span>
                )}
                {people.canManage && <RemoveAccess user={user} busy={busy} onRemove={onRemove} />}
              </div>
            </li>
          );
        })}
      </ul>
      {!people.canManage && <p className="hint">{t("people.readOnly")}</p>}
      <dl className="levels">
        {[
          ...levels,
          ...(people.members.some((m) => m.level === "custom") ? ["custom" as const] : []),
        ].map((level) => (
          <div key={level}>
            <dt>{levelWord(level)}</dt>
            <dd>{t(`people.meaning.${level}`)}</dd>
          </div>
        ))}
      </dl>
      <p className="hint">{t("people.fallback")}</p>
      {formal && rolePanel}
    </div>
  );
}

/** A change to one person, waiting its turn behind the one being saved. */
type Change = {
  /** The same change made twice in a row (Enter, then leaving the field) is sent once. */
  key: string;
  name: string;
  call: (signal: AbortSignal) => Promise<unknown>;
  done: string;
};

type Roles = {
  roles: E3ConfigResponse["roles"];
  members: E3RolesResponse["assignments"];
  canManage: boolean;
};

/** Reads /people and applies a change to one person, then reads the list again. */
export function PeopleAccess({
  projectId,
  selfId,
  formal,
  busy,
  members,
  actorCapabilities,
  invite,
  ownRights,
  onRemove,
  onMembersChanged,
  onFailure,
}: {
  projectId: string;
  selfId: string;
  formal: boolean;
  busy: boolean;
  /** The /members list the detailed rights name people from (managers only). */
  members: MembersResponse["members"];
  /** The reader's rights: the spending right is granted only by someone who holds it. */
  actorCapabilities: readonly Capability[];
  invite: ReactNode;
  ownRights: ReactNode;
  onRemove: (userId: string) => void;
  onMembersChanged: () => void;
  onFailure: (cause: unknown) => void;
}) {
  const [people, setPeople] = useState<PeopleResponse>();
  const [status, setStatus] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [grants, setGrants] = useState(0);
  const [roles, setRoles] = useState<Roles>();
  const [rolesBusy, setRolesBusy] = useState(false);
  const saving = useRef(false);
  const queue = useRef<Change[]>([]);
  // Our own level saves, as "person:version it left" -> version it made. A change queued behind
  // several for the same person goes out on the last version they made, not the one it was made on.
  const moved = useRef(new Map<string, string>());
  const versionOf = ({ user, version }: Member) => {
    let current = version;
    let next = moved.current.get(`${user.id}:${current}`);
    while (next && next !== current) {
      current = next;
      next = moved.current.get(`${user.id}:${current}`);
    }
    return current;
  };

  const load = useCallback(
    async (signal: AbortSignal, message = "") => {
      try {
        setPeople(await api.people(projectId, signal));
        setUnavailable(false);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
        setUnavailable(true);
      }
      setStatus(message);
    },
    [projectId, onFailure],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const loadRoles = useCallback(
    (signal: AbortSignal) => {
      const client = createWorkflowClient(projectId, signal);
      return Promise.all([client.config(), client.roles()]).then(
        ([config, list]) =>
          setRoles({
            roles: config.roles,
            members: list.assignments,
            canManage: config.capabilities.current.includes("project.manage_roles"),
          }),
        // A server without the workflow routes has no roles to show.
        () => setRoles(undefined),
      );
    },
    [projectId],
  );
  useEffect(() => {
    if (!formal) return setRoles(undefined);
    const controller = new AbortController();
    void loadRoles(controller.signal);
    return () => controller.abort();
  }, [formal, loadRoles]);

  // One change at a time, never disabling the control that has the focus: a change made while
  // another saves waits its turn, then the list is read again after each.
  const inflight = useRef("");
  async function change(next: Change) {
    // Only a repeat of the latest change is dropped: manage, view, manage must end at manage.
    if ((queue.current.at(-1)?.key ?? inflight.current) === next.key) return;
    queue.current.push(next);
    if (saving.current) return;
    saving.current = true;
    const signal = new AbortController().signal;
    for (let item = queue.current.shift(); item; item = queue.current.shift()) {
      inflight.current = item.key;
      setStatus(t("people.saving"));
      let message = item.done;
      try {
        await item.call(signal);
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) {
          queue.current = [];
          inflight.current = "";
          saving.current = false;
          return onFailure(cause);
        }
        message = peopleNotice(cause, item.name);
      }
      await load(signal, message);
    }
    inflight.current = "";
    setGrants((value) => value + 1);
    saving.current = false;
  }

  async function changeRole(userId: string, role: E3RoleId, checked: boolean) {
    setRolesBusy(true);
    const signal = new AbortController().signal;
    const client = createWorkflowClient(projectId, signal);
    try {
      await (checked ? client.assignRole(userId, role) : client.removeRole(userId, role));
    } catch {
      setStatus(t("people.refused"));
    }
    await loadRoles(signal);
    setRolesBusy(false);
  }

  // The invitation keeps one place whatever the list does, so a typed email survives its arrival and
  // a failed /people still lets a manager invite.
  return (
    <>
      {people ? (
        <PeopleView
          people={people}
          selfId={selfId}
          busy={busy}
          status={status}
          formal={formal}
          rolePanel={
            roles && (
              <WorkflowRolePanel
                roles={roles.roles}
                members={roles.members}
                canManage={roles.canManage}
                busy={busy || rolesBusy}
                onChange={changeRole}
              />
            )
          }
          onRemove={onRemove}
          onLevel={(member, level) =>
            void change({
              key: `level:${member.user.id}:${level}`,
              name: member.user.name,
              call: async (signal) => {
                const from = versionOf(member);
                const saved = await api.setAccessLevel(
                  projectId,
                  member.user.id,
                  { commandId: crypto.randomUUID(), level, expectedVersion: from },
                  signal,
                );
                moved.current.set(`${member.user.id}:${from}`, saved.version);
              },
              done: t("people.levelSaved", { name: member.user.name, level: levelWord(level) }),
            })
          }
          onLabel={(member, label) =>
            void change({
              key: `label:${member.user.id}:${label}`,
              name: member.user.name,
              call: (signal) => api.setMemberLabel(projectId, member.user.id, label, signal),
              done: t(label ? "people.labelSaved" : "people.labelCleared", {
                name: member.user.name,
              }),
            })
          }
        />
      ) : (
        <output className="hint">
          {unavailable ? t("people.unavailable") : t("people.loading")}
        </output>
      )}
      {invite}
      {people?.canManage && members.length > 0 && (
        <details className="people-details">
          <summary>{t("people.details")}</summary>
          <ProjectCapabilityGrants
            key={grants}
            projectId={projectId}
            members={members}
            actorCapabilities={actorCapabilities}
            disabled={busy}
            onChanged={() => {
              onMembersChanged();
              void load(new AbortController().signal);
            }}
          />
        </details>
      )}
      {formal && ownRights}
    </>
  );
}
