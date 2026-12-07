// D11: solo registers no invitation, access, workshop, Git or forge route, so the screens a solo
// owner reaches offer none of them; team mode keeps every one.
import { readFileSync } from "node:fs";
import type { ProjectDto } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, type MessageKey, t } from "../src/i18n";
import { ProjectNavigation, WorkTabs, offersWorkshop, workMap } from "../src/iris-navigation";
import { IdeaBriefPanel, ProjectCreationForm } from "../src/project-idea";
import { ProjectIdeaDevelopment } from "../src/project-idea-development";
import { ProjectTestSettingsPanel } from "../src/project-test-settings";
import { SettingsAccess } from "../src/settings-access";
import * as shell from "../src/solo-shell";
import { WorkflowSubmissionPreview } from "../src/workflow-presentation";
import { CodeChanges, RequestCorrection, WorkspaceRefresh } from "../src/workflow-workspace";
import { detail, preview } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const id = "11111111-1111-4111-8111-111111111111";
// The solo owner's project capabilities (workflow/idea.ts), including access and workshop.
const owner: ProjectDto = {
  id,
  name: "Carnet",
  organization: { id, name: "Solo" },
  capabilities: [
    "project.read",
    "project.manage_access",
    "project.submit_requests",
    "project.use_workshop",
    "project.manage_workflow",
    "project.review_plans",
  ],
};
const html = (element: ReactElement) => renderToStaticMarkup(element).replaceAll("&#x27;", "'");
const text = (key: MessageKey) => t(key).replaceAll("&", "&amp;");
const modes = [true, false] as const;

function navigation(solo: boolean) {
  return html(
    <ProjectNavigation
      solo={solo}
      project={owner}
      projects={[owner]}
      busy={false}
      canCreate
      area="usage"
      chatOpen={false}
      onArea={() => {}}
      onChat={() => {}}
      onSettings={() => {}}
    />,
  );
}

for (const locale of ["en", "fr"] as const) {
  test(`the shell fragments of the old pages are gone: the rail is the only list (${locale})`, () => {
    lang(locale);
    for (const name of ["ProjectsHome", "AccessSummary", "Footer", "ProjectTools", "RailLinks"])
      expect(name in shell, name).toBe(false);
  });

  test(`solo's foot says the place and Details explains it, with no sign-out (${locale})`, () => {
    lang(locale);
    expect(shell.RailFoot, "RailFoot").toBeTypeOf("function");
    const foot = html(<shell.RailFoot solo signingOut={false} onSignOut={() => {}} />);
    expect(foot).toContain(`>${t("solo.environment")}</`);
    expect(foot).toMatch(new RegExp(`<summary>[^]*<u>${t("rail.details")}</u></summary>`));
    expect(foot).toContain(t("rail.detailsSolo"));
    expect(foot).not.toContain(text("shell.signOut"));
    // The old footer's sentence about simulated runs is not repeated here.
    expect(foot).not.toContain("exécutions");
  });

  test(`a team foot names the person with a sign-out, and its Details name the place (${locale})`, () => {
    lang(locale);
    expect(shell.RailFoot, "RailFoot").toBeTypeOf("function");
    const foot = html(
      <shell.RailFoot
        solo={false}
        name="Léa Martin"
        signingOut={false}
        onSignOut={() => {}}
        reset={<i className="reset" />}
      />,
    );
    expect(foot).toContain("Léa Martin");
    expect(foot).toMatch(new RegExp(`<button[^>]*>${text("shell.signOut")}</button>`));
    expect(foot).toContain('class="reset"');
    // Outside the VPS build the place is the local acceptance, in the words of the old footer.
    expect(foot).toContain(text("shell.localRecipe"));
    expect(foot).toContain(text("shell.footerLocal"));
    expect(foot).not.toContain(t("rail.detailsSolo"));
  });

  test(`solo's rail offers Chat and Usage; the maps are tabs of Work, not entries (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      expect(navigation(solo)).toContain(`>${t("nav.chat")}<`);
      expect(navigation(solo)).toContain(text("nav.usage"));
      expect(navigation(solo)).not.toContain('id="nav-branches"');
      expect(navigation(solo)).not.toContain('id="nav-architecture"');
    }
  });

  test(`solo's settings link no forge repository; team still does (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      const settings = html(
        <ProjectTestSettingsPanel
          solo={solo}
          open
          onToggle={() => {}}
          projectId={id}
          disabled={false}
          onFailure={() => {}}
        />,
      );
      expect(settings).toContain(t("settings.hint"));
      expect(settings.includes(t("repos.title")), `solo=${solo}`).toBe(!solo);
    }
  });

  test(`solo's settings list no access rights; team still does (${locale})`, () => {
    lang(locale);
    expect(html(<SettingsAccess solo project={owner} />)).toBe("");
    const team = html(<SettingsAccess solo={false} project={owner} />);
    expect(team).toContain(t("rights.title"));
    expect(team).toContain(t("capability.project.manage_access"));
  });

  test(`solo's request shows no forge review, publication or tracking (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      // Review shows the review and publication; Work shows the tracking (S6).
      const changes = (["review", "work"] as const)
        .map((area) =>
          html(
            <CodeChanges
              area={area}
              solo={solo}
              projectId={id}
              requestId={id}
              version={1}
              signal={new AbortController().signal}
              disabled={false}
              onUnauthorized={() => {}}
            />,
          ),
        )
        .join("");
      for (const panel of ["reviews", "publication", "tracking"] as const)
        expect(changes.includes(t(`forge.${panel}.title`)), `${panel} solo=${solo}`).toBe(!solo);
    }
  });

  test(`solo's new-project form does not promise invited members (${locale})`, () => {
    lang(locale);
    const form = html(
      <ProjectCreationForm
        solo
        entry="idea"
        organizations={[owner.organization]}
        disabled={false}
        onCreated={() => {}}
        onCancel={() => {}}
        onFailure={() => {}}
      />,
    );
    expect(form).toContain(`<p class="hint">${t("solo.newHint")}</p>`);
  });

  test(`solo's submission does not speak of future members or the workshop (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      // The server's machine values for the audience; the screen shows the catalogue text.
      const audienceLabel = solo
        ? "Vous seul, sur ce poste"
        : "Lecteurs habilités actuels et futurs de ce projet";
      const sent = html(
        <WorkflowSubmissionPreview
          solo={solo}
          preview={{ ...preview, audienceLabel }}
          busy={false}
          onConfirm={async () => {}}
          onTransmit={async () => {}}
        />,
      );
      expect(sent.includes(t("presentation.future")), `solo=${solo}`).toBe(!solo);
      expect(sent.includes(t("solo.future")), `solo=${solo}`).toBe(solo);
      expect(sent).toContain(t("presentation.transmit"));
      expect(sent).toContain(
        `<strong>${t(solo ? "solo.audience" : "presentation.audienceTeam")}</strong>`,
      );
      // English shows neither French machine value.
      if (locale === "en")
        for (const value of ["Vous seul", "Lecteurs habilités"])
          expect(sent, `solo=${solo}`).not.toContain(value);
    }
  });

  test(`solo's Work tabs offer the board and Architecture but no branch map (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      const tabs = html(
        <WorkTabs project={id} solo={solo} map={null} onBoard={() => {}} onMap={() => {}} />,
      );
      expect(tabs.includes(t("nav.branches")), `solo=${solo}`).toBe(!solo);
      expect(tabs).toContain(t("nav.architecture"));
      expect(tabs).toContain(t("work.board"));
    }
  });

  test(`solo's request list refreshes requests, not rights (${locale})`, () => {
    lang(locale);
    const refresh = (solo: boolean) =>
      html(<WorkspaceRefresh solo={solo} busy={false} onRefresh={() => {}} />);
    expect(refresh(true)).toContain(`>${t("solo.refresh")}</button>`);
    expect(refresh(false)).toContain(`>${t("workspace.refresh")}</button>`);
  });

  test(`solo's brief is a plain brief, created without sharing (${locale})`, () => {
    lang(locale);
    for (const solo of modes) {
      const form = html(
        <ProjectCreationForm
          solo={solo}
          entry="idea"
          organizations={[owner.organization]}
          disabled={false}
          onCreated={() => {}}
          onCancel={() => {}}
          onFailure={() => {}}
        />,
      );
      expect(form).toContain(`>${t(solo ? "solo.createIdea" : "idea.createIdea")}</button>`);
      const brief = {
        revision: 1,
        content: { objective: "Noter", audience: "Moi", result: "Une liste", criteria: ["Vue"] },
        firstRequestId: null,
      };
      const panel = html(
        <IdeaBriefPanel
          solo={solo}
          project={owner}
          brief={brief}
          disabled={false}
          readBrief={async () => ({ brief })}
          onBrief={() => {}}
          onOpenRequest={() => {}}
          onFailure={() => {}}
        />,
      );
      expect(panel).toContain(`>${t(solo ? "solo.brief" : "idea.brief")}</h2>`);
    }
  });
}

test("solo reads no idea development, which solo does not register; team still does", () => {
  const correction = (solo: boolean) =>
    RequestCorrection({
      area: "requests",
      solo,
      ideaRequest: true,
      originReadable: false,
      projectId: id,
      detail,
      members: [],
      disabled: false,
    });
  expect(correction(true)).toBeNull();
  expect(correction(false)?.type).toBe(ProjectIdeaDevelopment);
});

test("solo opens Architecture for a Work map, even when the address asks for branches", () => {
  // S6: without a map view the Work area shows its work board, in both modes.
  expect(workMap([], true)).toBeNull();
  expect(workMap(["branches"], true)).toBe("architecture");
  expect(workMap(["architecture"], true)).toBe("architecture");
  expect(workMap([], false)).toBeNull();
  expect(workMap(["branches"], false)).toBe("branches");
  expect(workMap(["architecture"], false)).toBe("architecture");
});

test("solo offers no workshop, even to an owner holding the workshop right", () => {
  expect(offersWorkshop(owner, true)).toBe(false);
  expect(offersWorkshop(owner, false)).toBe(true);
  expect(offersWorkshop({ ...owner, capabilities: ["project.read"] }, false)).toBe(false);
});

// App renders only in a browser (main.tsx mounts itself), so its solo wiring is read from source.
test("main.tsx hands the solo mode to the navigation, Work and the workshop", () => {
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  const element = (name: string) =>
    main.match(new RegExp(`<${name}\\b[\\s\\S]*?\\n\\s*/>`))?.[0] ?? "";
  expect(element("ProjectNavigation")).toContain("solo={solo}");
  expect(main).toContain("workMap(views, solo)");
  // D46 L8: the maps are tabs of Work, and solo has no branch tab.
  expect(element("WorkTabs")).toContain("solo={solo}");
  expect(main).toMatch(/offersWorkshop\(project, solo\) && \(\s*<WorkshopEntry/);
  expect(main).not.toMatch(/use_workshop"\) && !solo/);
});
