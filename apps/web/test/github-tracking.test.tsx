import {
  type GithubTrackingResponse,
  GithubTrackingResponseSchema,
  LinkGithubPullSchema,
  type TrackedPull,
  countTrackedRepositories,
} from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { TrackingResults } from "../src/github-tracking";

// The French texts below are the French catalogue, shown when the document language is French.
vi.stubGlobal("document", { documentElement: { lang: "fr" } });

const sdk: TrackedPull = {
  repositoryId: "101",
  fullName: "equipe/SDK",
  visibility: "public",
  number: 7,
  baseRef: "main",
  baseSha: "a".repeat(40),
  headRef: "travail/sdk",
  headSha: "b".repeat(40),
  status: "merged",
  action: null,
  digest: null,
};
const api: TrackedPull = {
  ...sdk,
  repositoryId: "202",
  fullName: "equipe/api-privee",
  visibility: "private",
  headRef: "travail/api-reservee",
  status: "pending",
  action: "authorize",
  digest: "c".repeat(64),
};

function result(pulls: TrackedPull[]): GithubTrackingResponse {
  return {
    pulls,
    ...countTrackedRepositories(pulls),
    notifications: pulls
      .filter((pull) => pull.status === "merged")
      .map(({ repositoryId, number }) => ({ repositoryId, number, kind: "merged" })),
    linkableRepositories: [],
  };
}
function html(data: GithubTrackingResponse) {
  return renderToStaticMarkup(
    <TrackingResults data={data} disabled={false} onCommand={() => {}} />,
  );
}

test("présente un bilan et des notifications limités aux dépôts visibles, même avec les mêmes numéro et SHA", () => {
  const mixed = html(result([sdk, api]));
  expect(mixed).toContain("1 dépôt sur 2 intégré");
  expect(mixed).toContain("equipe/SDK · PR #7");
  expect(mixed).toContain('href="https://github.com/equipe/SDK/pull/7"');
  expect(mixed).toContain("equipe/api-privee · PR #7");
  expect(mixed).toContain("PR #7 fusionnée dans equipe/SDK");
  expect(mixed).not.toContain("fusionnée dans equipe/api-privee");

  const limited = html(result([sdk]));
  expect(limited).toContain("SDK intégré");
  expect(limited).toContain("PR #7 fusionnée dans equipe/SDK");
  for (const forbidden of [
    " sur ",
    api.fullName,
    api.headRef,
    "Privé",
    "Autoriser la fusion",
    "Associer la PR",
  ])
    expect(limited).not.toContain(forbidden);
});

test("compte chaque dépôt une fois et attend toutes ses PR", () => {
  const pending = { ...sdk, number: 8, status: "pending" } as const;
  expect(html(result([sdk, pending, api]))).toContain("0 dépôt sur 2 intégré");
  expect(html(result([sdk, pending]))).toContain("SDK en attente d’intégration");
  expect(html(result([sdk, { ...pending, status: "merged" }]))).toContain("SDK intégré");
  expect(html(result([]))).toContain("Aucune revue liée à cette demande avec vos accès.");
});

test("montre la cible et les deux SHA avant l’accord, puis les actions distinctes de fusion et de reprise", () => {
  const pending = html(result([api]));
  for (const ref of [api.baseRef, api.baseSha, api.headRef, api.headSha])
    expect(pending).toContain(`<code>${ref}</code>`);
  expect(pending).toContain("Autoriser la fusion de cette PR");
  expect(pending).not.toContain("Fusionner sur GitHub");
  expect(pending).not.toContain(api.digest);
  const approved = html(result([{ ...api, status: "authorized", action: "merge" }]));
  expect(approved).toContain("Fusionner sur GitHub");
  expect(approved).not.toContain("Autoriser la fusion");
  const uncertain = html(result([{ ...api, status: "merging", action: "reconcile" }]));
  expect(uncertain).toContain("Vérifier la fusion sur GitHub");
  expect(uncertain).not.toContain("Fusionner sur GitHub");
  for (const row of [
    { ...api, action: null },
    { ...api, headSha: null },
    { ...api, digest: null },
    { ...api, status: "draft" as const },
  ])
    expect(html(result([row]))).not.toContain("<button");
});

test("rejette un compteur ou un signal issu d’une autre audience et les champs imprévus", () => {
  const visible = result([sdk]);
  expect(GithubTrackingResponseSchema.safeParse(visible).success).toBe(true);
  for (const invalid of [
    { ...visible, visibleRepositories: 2 },
    { ...visible, integratedRepositories: 0 },
    {
      ...visible,
      notifications: [{ repositoryId: api.repositoryId, number: sdk.number, kind: "merged" }],
    },
    { ...visible, pulls: [{ ...sdk, privateTitle: "réservé" }] },
    {
      ...visible,
      linkableRepositories: [
        {
          repositoryId: api.repositoryId,
          fullName: api.fullName,
          visibility: "private",
          secret: "réservé",
        },
      ],
    },
  ])
    expect(GithubTrackingResponseSchema.safeParse(invalid).success).toBe(false);
  expect(LinkGithubPullSchema.safeParse({ number: 7 }).success).toBe(true);
  expect(LinkGithubPullSchema.safeParse({ number: 0 }).success).toBe(false);
  expect(
    LinkGithubPullSchema.safeParse({ number: 7, repositoryId: api.repositoryId }).success,
  ).toBe(false);
});

test("distingue deux forges avec le même identifiant natif et les mêmes références", () => {
  const mr: TrackedPull = {
    ...api,
    repositoryId: "gitlab:101",
    fullName: "equipe/backend/api",
    protection: "unprotected",
  };
  const mixed = html(result([{ ...sdk, protection: "protected" }, mr]));
  expect(mixed).toContain("1 dépôt sur 2 intégré");
  expect(mixed).toContain('href="https://gitlab.com/equipe/backend/api/-/merge_requests/7"');
  expect(mixed).toContain("equipe/backend/api · MR !7");
  expect(mixed).toContain("Branche protégée");
  expect(mixed).toContain("Branche non protégée");
  expect(html(result([{ ...mr, protection: "unknown" }]))).toContain("Protection non vérifiable");
  const limited = html(result([sdk]));
  expect(limited).not.toContain("gitlab.com");
  expect(limited).not.toContain("MR !7");
});

test("opens tracked GitHub and GitLab reviews outside the project window", () => {
  const mr = { ...api, repositoryId: "gitlab:101", fullName: "equipe/backend/api" };
  const output = html(result([sdk, mr]));
  for (const href of [
    "https://github.com/equipe/SDK/pull/7",
    "https://gitlab.com/equipe/backend/api/-/merge_requests/7",
  ]) {
    expect(output).toContain(`href="${href}" target="_blank" rel="noreferrer"`);
  }
});
