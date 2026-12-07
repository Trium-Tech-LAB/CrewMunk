import {
  type BranchMapDetail,
  BranchMapDetailSchema,
  type BranchMapRepository,
  E6ArchitectureRegistryResponseSchema,
  E6DocumentResponseSchema,
  type GitBuild,
  GitBuildFailureMessages,
  GitBuildFailureSchema,
  type GithubTrackingResponse,
  type ProjectDto,
  type TrackedPull,
  TrackedPullSchema,
} from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { GithubTrackingPanel, TrackingResults } from "../src/github-tracking";
import { type Locale, type MessageKey, catalogue, fmt, t } from "../src/i18n";
import { ProjectArchitecture } from "../src/project-architecture";
import { BranchGraph, BranchReviews, ProjectBranchMap, mapNodes } from "../src/project-branch-map";
import { ProjectGitBuilds, gitBuildDiagnostic } from "../src/project-git-builds";
import { ProjectGitRecipe } from "../src/project-git-recipe";
import { WorkflowArchitectureRegister } from "../src/workflow-architecture";
import { DocumentHistory, WorkflowDocument } from "../src/workflow-document";
import { projectId, requestId, time, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)<|(?:aria-label|title|alt)="([^"]+)"/g)]
    .map(([, text, attribute]) =>
      (text ?? attribute ?? "")
        .replaceAll("&#x27;", "'")
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&")
        .trim(),
    )
    .filter((text) => /\p{L}/u.test(text));

test("every Work enum value has a non-empty key in both locales", () => {
  const registry = E6ArchitectureRegistryResponseSchema.shape.items.element.shape.status.options;
  const reviews = BranchMapDetailSchema.shape.reviews.unwrap().element.shape.state.options;
  const keys = [
    ...E6DocumentResponseSchema.shape.status.options.map((value) => `document.status.${value}`),
    ...["draft", "mandate", "review", "accept"].map((value) => `document.event.${value}`),
    ...registry.map((value) => `architecture.status.${value}`),
    ...reviews.map((value) => `branches.state.${value}`),
    ...TrackedPullSchema.shape.status.options.map((value) => `forge.tracking.status.${value}`),
    ...TrackedPullSchema.shape.autoMerge
      .unwrap()
      .options.map((value) => `forge.tracking.autoMerge.${value}`),
    ...GitBuildFailureSchema.options.map((value) => `builds.failure.${value}`),
  ] as MessageKey[];
  for (const locale of ["en", "fr"] as const)
    for (const key of keys) expect(catalogue(locale)[key], `${locale} ${key}`).toBeTruthy();
});

test("the French build diagnostics stay the server's text; English has its own", () => {
  const build = { reason: "command_failed", exitCode: 2 } as GitBuild;
  lang("fr");
  expect(gitBuildDiagnostic(build)).toBe(
    `${GitBuildFailureMessages.command_failed} Code de sortie 2.`,
  );
  lang("en");
  expect(gitBuildDiagnostic(build)).toBe(`${t("builds.failure.command_failed")} Exit code 2.`);
  expect(gitBuildDiagnostic(build)).not.toContain("Code de sortie");
});

const repository: BranchMapRepository = {
  id: "101",
  fullName: "equipe/produit",
  visibility: "private",
  branch: "main",
  source: "association",
};
const branchDetail: BranchMapDetail = {
  repositoryId: "101",
  branches: ["été", "Zeta", "alpha", "Été", "main", "éte", "zeta"].map((name, i) => ({
    name,
    sha: String(i).repeat(40),
  })),
  reviews: [],
};

test("the French branch sort is unchanged and the English sort is stable", () => {
  lang("fr");
  const french = mapNodes(repository, branchDetail, null).map((node) => node.name);
  const others = branchDetail.branches?.map((b) => b.name).filter((name) => name !== "main");
  expect(french).toEqual(["main", ...(others ?? []).sort((a, b) => a.localeCompare(b, "fr"))]);
  expect(mapNodes(repository, branchDetail, null)[0]?.role).toBe("Branche cible du projet");
  lang("en");
  const english = mapNodes(repository, branchDetail, null);
  expect(english.map((node) => node.name)).toEqual(
    mapNodes(
      repository,
      { ...branchDetail, branches: branchDetail.branches?.toReversed() ?? [] },
      null,
    ).map((node) => node.name),
  );
  expect(english[0]?.role).toBe("Project target branch");
  expect(english[1]?.role).toBe("Repository branch");
});

const pull: TrackedPull = {
  repositoryId: "101",
  fullName: "equipe/produit",
  visibility: "private",
  number: 7,
  baseRef: "main",
  baseSha: "a".repeat(40),
  headRef: "travail/produit",
  headSha: "b".repeat(40),
  status: "pending",
  action: "authorize",
  digest: "c".repeat(64),
  autoMerge: "supervised",
  protection: "unprotected",
};
const tracking = (pulls: TrackedPull[], visible = 2): GithubTrackingResponse => ({
  pulls,
  integratedRepositories: pulls.filter((p) => p.status === "merged").length,
  visibleRepositories: visible,
  notifications: pulls
    .filter((p) => p.status === "merged")
    .map(({ repositoryId, number }) => ({ repositoryId, number, kind: "merged" })),
  linkableRepositories: [{ repositoryId: "101", fullName: "equipe/produit", visibility: "public" }],
});

test("the tracking summary is plural in both locales", () => {
  const merged = { ...pull, status: "merged" as const, repositoryId: "202" };
  const summary = (pulls: TrackedPull[], visible: number) =>
    renderToStaticMarkup(
      <TrackingResults data={tracking(pulls, visible)} disabled={false} onCommand={() => {}} />,
    );
  lang("fr");
  expect(summary([pull], 2)).toContain("0 dépôt sur 2 intégré");
  expect(summary([merged, { ...merged, repositoryId: "303" }], 3)).toContain(
    "2 dépôts sur 3 intégrés",
  );
  lang("en");
  expect(summary([pull], 2)).toContain("0 repositories of 2 integrated");
  expect(summary([merged], 2)).toContain("1 repository of 2 integrated");
  expect(summary([pull], 1)).toContain("produit awaiting integration");
});

const historyEvents = [
  {
    kind: "draft",
    version: 1,
    actorId: user.id,
    createdAt: time,
    sha256: "d".repeat(64),
    requestVersion: 1,
    requestRevision: 1,
  },
  {
    kind: "mandate",
    version: 2,
    actorId: user.id,
    createdAt: time,
    reviewerId: user.id,
    acceptorId: "other",
  },
  {
    kind: "review",
    version: 3,
    actorId: user.id,
    createdAt: time,
    sha256: "d".repeat(64),
    outcome: "changes_requested",
    note: "Note",
    current: false,
  },
  {
    kind: "accept",
    version: 4,
    actorId: user.id,
    createdAt: time,
    sha256: "e".repeat(64),
    current: true,
  },
] as Parameters<typeof DocumentHistory>[0]["history"];

test("the deliverable history is open exactly when its entries are mounted", () => {
  lang("fr");
  const history = (open: boolean) =>
    renderToStaticMarkup(
      <DocumentHistory
        history={historyEvents}
        open={open}
        onOpenChange={() => {}}
        memberName={(id) => id}
        disabled={false}
        onRead={() => {}}
      />,
    );
  // A remounted <details> starts closed unless it is told otherwise: the state drives both.
  expect(history(false)).not.toContain("<li");
  expect(history(false)).not.toMatch(/<details[^>]* open/);
  expect(history(true)).toMatch(/<details[^>]* open/);
  expect(history(true).match(/<li/g)).toHaveLength(4);
});

test("a step the requester took alone says it had no independent review (D37)", () => {
  const alone = [
    {
      kind: "review",
      version: 5,
      actorId: user.id,
      createdAt: time,
      sha256: "d".repeat(64),
      outcome: "approved",
      note: "",
      current: true,
      withoutIndependentReview: true,
    },
    {
      kind: "accept",
      version: 6,
      actorId: user.id,
      createdAt: time,
      sha256: "d".repeat(64),
      current: true,
    },
  ] as Parameters<typeof DocumentHistory>[0]["history"];
  const render = (locale: Locale) => {
    lang(locale);
    return renderToStaticMarkup(
      <DocumentHistory
        history={alone}
        open
        onOpenChange={() => {}}
        memberName={(id) => id}
        disabled={false}
        onRead={() => {}}
      />,
    );
  };
  const en = render("en");
  expect(en.match(/Approved without independent review/g)).toHaveLength(1);
  expect(render("fr")).toContain("Approuvé sans vérification indépendante");
});

test("the Work views leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  const project: ProjectDto = {
    id: projectId,
    name: "Galerie",
    organization: { id: projectId, name: "Équipe" },
    capabilities: ["project.read"],
  };
  const signal = new AbortController().signal;
  const document = {
    projectId,
    requestId,
    requestVersion: 1,
    refresh: 0,
    signal,
    members: [],
    busy: false,
    architectureChannel: false,
    plan: null,
    onReadTask: async () => {
      throw new Error();
    },
  };
  const views = [
    <TrackingResults
      key="tracking"
      data={tracking([
        pull,
        { ...pull, number: 8, status: "merged", autoMerge: "merged", protection: "protected" },
        { ...pull, number: 9, status: "draft", autoMerge: undefined, protection: undefined },
        { ...pull, number: 10, status: "unavailable" },
      ])}
      disabled={false}
      onCommand={() => {}}
    />,
    <GithubTrackingPanel
      key="panel"
      projectId={projectId}
      requestId={requestId}
      signal={signal}
      disabled={false}
      onUnauthorized={() => {}}
    />,
    <ProjectGitBuilds
      key="builds"
      projectId={projectId}
      canSubmit
      onCorrect={() => {}}
      onOpenRequest={() => {}}
    />,
    <ProjectArchitecture
      key="architecture"
      project={project}
      brief={null}
      view="marketing"
      onViewChange={() => {}}
      onOpenRequest={() => {}}
      onFailure={() => {}}
    />,
    <ProjectArchitecture
      key="no-read"
      project={{ ...project, capabilities: [] }}
      brief={null}
      view="back"
      onViewChange={() => {}}
      onOpenRequest={() => {}}
      onFailure={() => {}}
    />,
    <ProjectBranchMap
      key="branches"
      project={project}
      identityId={user.id}
      origin={null}
      onFailure={() => {}}
    />,
    <WorkflowArchitectureRegister
      key="register"
      projectId={projectId}
      signal={signal}
      refresh={0}
      busy={false}
      members={[]}
      onSelect={() => {}}
      onReadTask={document.onReadTask}
    />,
    <WorkflowDocument key="archive" {...document} activeChannel={false} />,
    <WorkflowDocument key="document" {...document} activeChannel />,
  ];
  expect(leaks(views)).toEqual([]);
});

// User content and technical values stay as they are.
const verbatim = new Set([
  "equipe/produit",
  "main",
  "travail/produit",
  "Galerie",
  "Équipe",
  user.name,
  "fix/correctif",
  "Texte du livrable",
  "Note",
  "Critère",
  "Observation",
  "other",
]);
const technical = /^[0-9a-f-]{7,}$|^#?\d+$|^(?:PR|MR) [#!]\d+$|^(?:GitHub|GitLab)$/;
const pseudo = /^\[[\s\S]*\]$/;
// Dates are formatted, so in en-XA they are English digits: technical, not prose.
const date = /^\d+\/\d+\/\d+, \d+:\d+:\d+ [AP]M$/;
const leaks = (views: ReactElement[]) =>
  views
    .flatMap(texts)
    .filter((text) => !pseudo.test(text))
    // Drop pseudo-localized parts; what remains must be user content or a technical value.
    .flatMap((text) => text.replace(/\[[^\]]*~\]/g, " · ").split(/\s*·\s*/))
    .map((text) => text.trim())
    .filter(Boolean)
    .filter((text) => !verbatim.has(text) && !technical.test(text) && !date.test(text));

const sha = "a".repeat(40);
const build = (id: string, status: "ready" | "failed" | "running") => ({
  id,
  sha,
  createdAt: time,
  status,
  reason: status === "failed" ? ("command_failed" as const) : null,
  exitCode: status === "failed" ? 2 : null,
  sha256: status === "ready" ? "b".repeat(64) : null,
  correctionRequestId: null,
});
const ids = ["77777777-7777-4777-8777-777777777771", "77777777-7777-4777-8777-777777777772"];
const member = { id: user.id, name: user.name };
const candidate = (id: string, accepted: boolean) => ({
  ...build(id, "ready"),
  branch: "fix/correctif",
  requestRevision: 2,
  criteria: ["Critère"],
  builder: member,
  validator: member,
  technical: { at: time, note: "Observation" },
  acceptance: accepted ? { at: time, note: "Observation" } : null,
  current: !accepted,
  mandatesCurrent: !accepted,
  opened: false,
  action: accepted ? null : ("accept" as const),
});
const documentState = {
  requestId,
  requestVersion: 1,
  version: 4,
  basis: "c".repeat(64),
  status: "reviewed" as const,
  draft: {
    version: 1,
    actorId: user.id,
    createdAt: time,
    text: "Texte du livrable",
    sha256: "d".repeat(64),
    requestVersion: 1,
    requestRevision: 1,
  },
  mandate: {
    version: 2,
    actorId: user.id,
    createdAt: time,
    reviewerId: user.id,
    acceptorId: "other",
  },
  actions: { draft: true, mandate: true, review: true, accept: true },
  history: historyEvents,
};

function loadedViews() {
  const signal = new AbortController().signal;
  const repo = {
    id: "101",
    fullName: "equipe/produit",
    visibility: "private",
    branch: "main",
    source: "association",
  } as const;
  const branches = {
    ...branchDetail,
    branches: [
      { name: "main", sha },
      { name: "travail/produit", sha: "b".repeat(40) },
    ],
    reviews: [
      {
        number: 7,
        headRef: "travail/produit",
        headSha: "b".repeat(40),
        baseRef: "main",
        baseSha: sha,
        externalHead: false,
        state: "open" as const,
      },
    ],
  };
  const nodes = mapNodes(repo, branches, null);
  return [
    <ProjectGitBuilds
      key="builds"
      projectId={projectId}
      canSubmit
      onCorrect={() => {}}
      onOpenRequest={() => {}}
      initialBuilds={{
        canBuild: true,
        builds: [
          build(ids[0] ?? "", "ready"),
          build(ids[1] ?? "", "failed"),
          build(requestId, "running"),
        ],
      }}
    />,
    <ProjectGitRecipe
      key="recipe"
      projectId={projectId}
      requestId={requestId}
      disabled={false}
      initialRecipe={{
        parent: build(requestId, "failed"),
        requestRevision: 2,
        canBuild: true,
        validators: [member],
        designation: { revision: 1, validator: member, designatedBy: member, at: time },
        canDesignate: true,
        designees: [member],
        designationWait: { waitingOn: "none", owner: null },
        candidates: [candidate(ids[0] ?? "", false), candidate(ids[1] ?? "", true)],
      }}
    />,
    <WorkflowDocument
      key="document"
      projectId={projectId}
      requestId={requestId}
      requestVersion={1}
      refresh={0}
      signal={signal}
      members={[
        { user, roles: [], capabilities: ["project.review_document", "project.accept_document"] },
      ]}
      busy={false}
      activeChannel
      architectureChannel
      plan={null}
      onReadTask={async () => {
        throw new Error();
      }}
      initialDocument={documentState}
    />,
    <DocumentHistory
      key="history"
      history={historyEvents}
      open
      onOpenChange={() => {}}
      memberName={(id) => (id === user.id ? user.name : id)}
      disabled={false}
      onRead={() => {}}
    />,
    <BranchGraph
      key="graph"
      nodes={nodes}
      reviews={branches.reviews}
      orientation="vertical"
      selected="main"
      select={() => {}}
    />,
    <BranchReviews key="reviews" repo={repo} detail={branches} node="main" paged />,
  ];
}

test("loaded Work views format their dates in the reader's locale", () => {
  const at = Date.parse(time);
  lang("fr");
  const french = loadedViews().map((view) => renderToStaticMarkup(view));
  expect(french[0]).toContain(new Date(at).toLocaleString("fr-FR"));
  expect(french[1]).toContain(new Date(at).toLocaleString("fr-FR"));
  lang("en");
  const english = loadedViews().map((view) => renderToStaticMarkup(view));
  expect(english[0]).toContain(fmt.dateTime(at));
  expect(english[1]).toContain(fmt.dateTime(at));
  expect(english.join("")).not.toContain(new Date(at).toLocaleString("fr-FR"));
  // A time is formatted, never shown raw.
  expect(loadedViews().flatMap(texts)).not.toContain(time);
});

test("loaded Work views leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  const views = loadedViews();
  const rendered = views.map((view) => renderToStaticMarkup(view));
  // Each view really rendered its loaded state.
  expect(rendered[0]).toContain("<li");
  expect(rendered[1]).toContain("<article");
  expect(rendered[2]).toContain("<pre");
  expect(rendered[3]?.match(/<li/g)).toHaveLength(4);
  expect(rendered[4]).toContain("<ol");
  expect(rendered[5]).toContain("<li");
  expect(leaks(views)).toEqual([]);
});

test("the English Work wording says what each state means", () => {
  const en = catalogue("en");
  // A history entry marked this way was superseded by a later one.
  expect(en["document.historical"]).toBe("Superseded");
  expect(en["document.status.empty"]).toBe("Not written yet");
  expect(en["recipe.sameAsParent"]).toBe("This is the failed build's commit.");
});
