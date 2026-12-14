// The Settings layer's groups, built apart from the App (main.tsx mounts itself, so its state is
// passed in): which panes each person sees, in which order, and what reaches the people pane.
import type { ProjectDto, SessionResponse } from "@crewmunk/contracts";
import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { InviteSection, type SettingsInput, settingsGroups } from "../src/settings-groups";

const lang = () => vi.stubGlobal("document", { documentElement: { lang: "en" } });
afterEach(() => vi.unstubAllGlobals());

const id = "11111111-1111-4111-8111-111111111111";
const session = {
  user: { id, name: "Camille", email: "camille@example.test" },
  expiresAt: "2026-12-09T00:00:00.000Z",
} as SessionResponse;
const project: ProjectDto = {
  id,
  name: "Carnet",
  organization: { id, name: "Atelier" },
  capabilities: ["project.read", "project.manage_access"],
  phase: "mvp",
  formalApprovalRoles: false,
};
const noop = () => {};
const input = (over: Partial<SettingsInput> = {}): SettingsInput => ({
  session,
  project,
  solo: false,
  theme: "light",
  onTheme: noop,
  locale: "en",
  onLocale: noop,
  busy: false,
  canManage: true,
  phase: "mvp",
  onPhase: noop,
  formalRoles: false,
  onFormalRoles: noop,
  members: [],
  removals: 0,
  onRemove: noop,
  onMembersChanged: noop,
  onFailure: noop,
  invite: <p>invite here</p>,
  origin: {},
  testsOpen: false,
  onToggleTests: noop,
  ...over,
});
const panes = (groups: ReturnType<typeof settingsGroups>) =>
  groups.map((group) => `${group.id}: ${group.panes.map((pane) => pane.id).join(" ")}`);

test("SETTINGS-GROUPS-01 the person's own panes need no project; a project adds its own group", () => {
  lang();
  expect(panes(settingsGroups(input({ project: null })))).toEqual(["you: look language"]);
  expect(panes(settingsGroups(input()))).toEqual([
    "you: look language memory expert",
    "project: phase harness budget models vault access code",
  ]);
  // An older server sends no phase: no phase pane.
  expect(panes(settingsGroups(input({ phase: undefined })))[1]).toBe(
    "project: harness budget models vault access code",
  );
});

test("SETTINGS-GROUPS-02 the team's access pane carries the invitation; solo has one sentence instead", () => {
  lang();
  const access = (solo: boolean) =>
    settingsGroups(input({ solo }))[1].panes.find((pane) => pane.id === "access")?.content;
  const team = access(false);
  expect(isValidElement(team) && (team.props as { invite: unknown }).invite).toEqual(
    <p>invite here</p>,
  );
  const solo = access(true);
  expect(isValidElement(solo) && (solo.props as { invite?: unknown }).invite).toBeUndefined();
});

test("SETTINGS-GROUPS-03 the invitation section offers contribution only when asked, and the token once created", () => {
  lang();
  const section = (canContribute: boolean, token?: string) =>
    renderToStaticMarkup(
      <InviteSection
        formRef={{ current: null }}
        canContribute={canContribute}
        busy={false}
        invitation={
          token
            ? ({
                invitation: { targetUser: { id, name: "Dominique" } },
                localDelivery: { token },
              } as never)
            : null
        }
        onSubmit={noop}
        onCopy={noop}
        onClear={noop}
        onCancel={noop}
      />,
    );
  expect(section(false)).not.toContain('name="canContribute"');
  expect(section(true)).toContain('name="canContribute"');
  expect(section(false)).not.toContain("local-invitation");
  expect(section(false, "token-1")).toContain('value="token-1"');
});
