import {
  CapabilitySchema,
  E3AdmissionBlockReasonSchema,
  E3DecisionEligibilitySchema,
  E3RequestStateSchema,
  GithubPublicationSchema,
} from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Outcome } from "../src/decision-card";
import { PublicationCard } from "../src/github-publication";
import { type Locale, type MessageKey, catalogue } from "../src/i18n";
import { DeploymentCard } from "../src/project-pilot";
import { WorkflowDecisionPanel } from "../src/workflow-decision-panel";
import { detail, preview, rule, time, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const outcomes: Record<Outcome, true> = {
  open: true,
  recorded: true,
  approved: true,
  refused: true,
  stale: true,
  unknown: true,
  failed: true,
  done: true,
};
const reasons = E3DecisionEligibilitySchema.shape.reason.unwrap().options;

test("every Review enum value has a non-empty key in both locales", () => {
  const keys = [
    ...E3RequestStateSchema.options.map((value) => `state.${value}`),
    ...E3AdmissionBlockReasonSchema.options.map((value) => `block.${value}`),
    ...CapabilitySchema.options.map((value) => `capability.${value}`),
    ...reasons.map((value) => `decision.reason.${value}`),
    ...Object.keys(outcomes).map((value) => `outcome.${value}`),
    ...["proposed", "authorized", "applied", "failed", "unknown"].map((s) => `pilot.status.${s}`),
    // pushing and opening share the unknown phase: the push may already have happened.
    ...GithubPublicationSchema.shape.status.options
      .map((s) => (s === "pushing" || s === "opening" ? "unknown" : s))
      .flatMap((s) => [`forge.lead.${s}`, `forge.next.${s}`]),
  ] as MessageKey[];
  for (const locale of ["en", "fr"] as const)
    for (const key of keys) expect(catalogue(locale)[key], `${locale} ${key}`).toBeTruthy();
});

const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
    .map(([, text]) => text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim())
    .filter((text) => /\p{L}/u.test(text));

test("the Review cards leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  const views = [
    <WorkflowDecisionPanel
      key="plan"
      detail={{
        ...detail,
        approvalBasisHash: preview.sha256,
        decisionRule: { revision: 1, rule },
        decisions: [
          {
            id: preview.id,
            actor: user,
            choice: "reject",
            comment: "",
            basisHash: preview.sha256,
            createdAt: time,
            invalidated: false,
          },
        ],
        decision: { status: "rejected", waitingOn: "none", resolutionOwnerId: null },
      }}
      members={[{ user, roles: [], capabilities: ["project.review_plans"] }]}
      busy={false}
      onAction={async () => undefined}
    />,
    <DeploymentCard
      key="deploy"
      row={{
        id: preview.id,
        environmentId: preview.id,
        expectedOperationId: null,
        kind: "rollback",
        buildId: preview.id,
        sha: "b".repeat(40),
        sha256: "c".repeat(64),
        proposedBy: user.id,
        approvedBy: null,
        proposerName: user.name,
        approverName: null,
        createdAt: time,
        approvedAt: null,
        appliedAt: null,
        status: "proposed",
        canAuthorize: false,
      }}
      operators={[user.name]}
      locked={false}
      onAuthorize={() => {}}
    />,
    <PublicationCard
      key="publication"
      publication={{
        repositoryId: "101",
        fullName: "equipe/produit",
        visibility: "private",
        branch: "crewmunk/proposition",
        baseRef: "main",
        baseSha: "a".repeat(40),
        candidateSha: "b".repeat(40),
        title: "Titre",
        body: "Corps",
        digest: "c".repeat(64),
        status: "pushing",
        prNumber: null,
      }}
      disabled={false}
      onAction={() => {}}
    />,
  ];
  // User content and technical values stay as they are.
  const verbatim = new Set([
    user.name,
    "equipe/produit",
    "crewmunk/proposition",
    "main",
    "Titre",
    "Corps",
  ]);
  const technical = /^[0-9a-f-]{7,}$|^[A-Z]$|^\d[\d/:, ]*(?:AM|PM)?$/;
  const leaks = views
    .flatMap(texts)
    .filter((text) => !verbatim.has(text) && !technical.test(text))
    .filter((text) => !/^(?:· )?\[[\s\S]*\](?: ·)?$/.test(text));
  expect(leaks).toEqual([]);
});
