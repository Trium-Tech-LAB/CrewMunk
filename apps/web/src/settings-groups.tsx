import type {
  CreateInvitationResponse,
  IdeaBriefResponse,
  MembersResponse,
  ProjectDto,
  ProjectPhase,
  SessionResponse,
} from "@crewmunk/contracts";
import type { FormEvent, ReactNode, RefObject } from "react";
import { AppearanceSettings } from "./appearance";
import { t } from "./i18n";
import type { Theme } from "./preferences";
import { GitOriginPanel } from "./project-git";
import { ProjectTestSettingsPanel } from "./project-test-settings";
import { SettingsAccess } from "./settings-access";
import { budgetPane } from "./settings-budget";
import { ExpertSettings } from "./settings-expert";
import { HarnessSettings } from "./settings-harness";
import { LanguageSettings } from "./settings-language";
import { type SettingsGroup, projectTexts } from "./settings-layer";
import { MemorySettings } from "./settings-memory";
import { modelsPane } from "./settings-models";
import { PeopleAccess, SoloPeople } from "./settings-people";
import { PhaseSettings } from "./settings-phase";
import { vaultPane } from "./settings-vault";

const vps = import.meta.env.VITE_CREWMUNK_DEPLOYMENT === "vps";

/** The invitation form and the invitation to hand over, for a person who manages the team's access. */
export function InviteSection({
  formRef,
  canContribute,
  busy,
  invitation,
  onSubmit,
  onCopy,
  onClear,
  onCancel,
}: {
  formRef: RefObject<HTMLFormElement | null>;
  canContribute: boolean;
  busy: boolean;
  invitation: CreateInvitationResponse | null;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCopy: () => void;
  onClear: () => void;
  onCancel: (userId: string) => void;
}) {
  return (
    <section className="work-section" aria-labelledby="invite-title">
      <h3 id="invite-title">{t("invite.title")}</h3>
      <p className="hint">{t("invite.hint")}</p>
      <form ref={formRef} className="invite-form" onSubmit={onSubmit}>
        <label className="field">
          {t("invite.target")}
          <input
            name="targetEmail"
            type="email"
            required
            maxLength={254}
            autoComplete="off"
            disabled={busy}
          />
        </label>
        {canContribute && (
          <label className="workshop-choice">
            <input type="checkbox" name="canContribute" disabled={busy} />
            {t("invite.contribute")}
          </label>
        )}
        <button type="submit" className="button primary" disabled={busy}>
          {vps ? t("invite.submitTeam") : t("invite.submitLocal")}
        </button>
      </form>
      {invitation && (
        <div className="local-invitation" aria-labelledby="local-invitation-title">
          <h3 id="local-invitation-title">
            {vps ? t("invite.deliverTeam") : t("invite.deliverLocal")}
          </h3>
          <p>
            {t("invite.forName", {
              name: invitation.invitation.targetUser.name,
            })}
          </p>
          <label className="field">
            {vps ? t("invite.tokenTeam") : t("invite.tokenLocal")}
            <input
              type="password"
              value={invitation.localDelivery.token}
              readOnly
              autoComplete="off"
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
          <div className="actions">
            <button type="button" className="button primary" onClick={onCopy}>
              {t("invite.copy")}
            </button>
            <button type="button" className="button secondary" onClick={onClear}>
              {t("invite.clear")}
            </button>
            <button
              type="button"
              className="button danger"
              onClick={() => onCancel(invitation.invitation.targetUser.id)}
            >
              {t("invite.cancel")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Everything the Settings layer shows, read from the App's state; the callbacks stay the App's. */
export type SettingsInput = {
  session: SessionResponse;
  project: ProjectDto | null;
  solo: boolean;
  theme: Theme;
  onTheme: (next: Theme) => void;
  locale: string;
  onLocale: (code: "en" | "fr") => void;
  busy: boolean;
  canManage: boolean;
  phase: ProjectPhase | undefined;
  onPhase: (phase: ProjectPhase) => void;
  formalRoles: boolean | undefined;
  onFormalRoles: (enabled: boolean) => void;
  members: MembersResponse["members"];
  /** Remounts the people pane after an access removal. */
  removals: number;
  onRemove: (userId: string) => void;
  onMembersChanged: () => void;
  onFailure: (cause: unknown) => void;
  /** The invitation section, or nothing for a person who cannot invite. */
  invite: ReactNode;
  origin: Omit<IdeaBriefResponse, "brief">;
  testsOpen: boolean;
  onToggleTests: () => void;
};

/** The Settings layer (DIRECTION section 10): what each person sets for themselves, then the project's. */
export function settingsGroups(input: SettingsInput): SettingsGroup[] {
  const { session, project, solo, busy, canManage, formalRoles, phase, onFailure } = input;
  const you = t("settings.lede.you");
  // The look and the language are the person's own, so they need no project (D46 L8).
  const own: SettingsGroup["panes"] = [
    {
      id: "look",
      icon: "appearance",
      label: t("appearance.title"),
      lede: you,
      content: (
        <AppearanceSettings userId={session.user.id} theme={input.theme} onTheme={input.onTheme} />
      ),
    },
    {
      id: "language",
      icon: "language",
      label: t("settings.pane.language"),
      lede: you,
      content: <LanguageSettings locale={input.locale} onChange={input.onLocale} />,
    },
  ];
  if (!project) return [{ id: "you", label: t("settings.group.you"), panes: own }];
  const everyone = projectTexts(solo, project.name);
  const { gitOrigin, gitOriginUnavailable } = input.origin;
  return [
    {
      id: "you",
      label: t("settings.group.you"),
      panes: [
        ...own,
        // D32: the person's own notes, kept per project, so the lede names the project.
        {
          id: "memory",
          icon: "memory",
          label: t("memory.title"),
          lede: t("memory.lede", { project: project.name }),
          content: <MemorySettings projectId={project.id} onFailure={onFailure} />,
        },
        {
          id: "expert",
          icon: "expert",
          label: t("expert.title"),
          lede: you,
          content: (
            <ExpertSettings
              userId={session.user.id}
              formal={
                formalRoles === undefined
                  ? undefined
                  : { on: formalRoles, canManage, busy, onChange: input.onFormalRoles }
              }
            />
          ),
        },
      ],
    },
    {
      id: "project",
      label: t("settings.group.project"),
      panes: [
        // D33: shown and stored; an older server sends no phase, so there is no section.
        ...(phase
          ? [
              {
                id: "phase",
                icon: "phase" as const,
                label: t("phase.title"),
                lede: t("phase.lede", { project: project.name }),
                content: (
                  <PhaseSettings
                    phase={phase}
                    canManage={canManage}
                    busy={busy}
                    onChange={input.onPhase}
                  />
                ),
              },
            ]
          : []),
        {
          id: "harness",
          icon: "harness",
          label: t("harness.title"),
          lede: everyone.lede,
          content: <HarnessSettings projectId={project.id} onFailure={onFailure} />,
        },
        budgetPane(project.id, onFailure, solo),
        // D70: the organisation's model provider accounts, beside the cap that bounds their use.
        modelsPane(project.id, onFailure),
        vaultPane(project.id, onFailure),
        // D11: one local owner holds every right, so there is nobody to invite or to list: one sentence.
        ...(solo
          ? [
              {
                id: "access",
                icon: "team" as const,
                label: t("settings.pane.access"),
                lede: everyone.lede,
                content: <SoloPeople />,
              },
            ]
          : [
              {
                id: "access",
                icon: "team" as const,
                label: t("settings.pane.access"),
                lede: t("people.lede", { project: project.name }),
                content: (
                  <PeopleAccess
                    key={`people:${session.user.id}:${project.id}:${input.removals}`}
                    projectId={project.id}
                    selfId={session.user.id}
                    formal={formalRoles === true}
                    busy={busy}
                    members={input.members}
                    actorCapabilities={project.capabilities}
                    invite={input.invite}
                    ownRights={<SettingsAccess solo={solo} project={project} />}
                    onRemove={input.onRemove}
                    onMembersChanged={input.onMembersChanged}
                    onFailure={onFailure}
                  />
                ),
              },
            ]),
        {
          id: "code",
          icon: "branches",
          label: everyone.code,
          lede: everyone.lede,
          content: (
            <>
              {gitOrigin && !gitOriginUnavailable && <GitOriginPanel origin={gitOrigin} />}
              <ProjectTestSettingsPanel
                solo={solo}
                open={input.testsOpen}
                // The panel's state is in the address, kept in this history entry so Back still leaves Settings.
                onToggle={input.onToggleTests}
                key={`test-settings:${session.user.id}:${project.id}`}
                projectId={project.id}
                disabled={busy}
                onFailure={onFailure}
              />
            </>
          ),
        },
      ],
    },
  ];
}
