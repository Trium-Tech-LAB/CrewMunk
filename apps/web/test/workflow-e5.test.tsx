import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import type { WorkflowCollaboration } from "../src/workflow-api";
import { WorkflowE5Panel, candidateOutcome } from "../src/workflow-e5";
import { detail, time, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const locales = ["en", "fr"] as const;
const build = (digit: string) => ({ sourceSha: digit.repeat(40), sha256: digit.repeat(64) });
type Result = WorkflowCollaboration["result"];
const result: Result = {
  screen: "Galerie",
  route: "/galerie",
  base: build("a"),
  requestRevision: detail.revision,
  expectedVersion: detail.version,
  annotationCurrent: true,
  candidate: build("b"),
  annotation: null,
  proof: null,
  decision: null,
  available: true,
  fingerprint: "c".repeat(64),
  canAnnotate: false,
  canReview: false,
  canDecide: true,
  canAccept: false,
  criteria: [],
  limits: [],
};
const colleague = { id: "member-b", name: "Identité B", email: "b@example.test" };
const decision = (
  outcome: "accepted" | "correction_requested",
  valid = true,
  actorId = user.id,
) => ({
  actorId,
  at: time,
  outcome,
  note: "Corriger le débordement des vignettes.",
  valid,
  requestRevision: detail.revision,
  fingerprint: result.fingerprint,
});
const perform = async () => undefined;
// The collaboration snapshot carries the result; the registry is not needed by the decision card.
function renderWith(value: Result) {
  return renderToStaticMarkup(
    <WorkflowE5Panel
      projectId="p"
      identityId={user.id}
      detail={detail}
      members={[user, colleague].map((person) => ({
        user: person,
        roles: [],
        capabilities: ["project.read"],
      }))}
      busy={false}
      decisionRefreshPending={false}
      perform={perform}
      performDecision={perform}
      performReadback={perform}
      collaboration={{
        snapshot: { result: value } as unknown as WorkflowCollaboration,
        refresh: async () => {},
        adopt: () => {},
      }}
    />,
  );
}

for (const locale of locales)
  test(`a correction request reads as refused, naming the person and quoting them (${locale})`, () => {
    lang(locale);
    expect(candidateOutcome(decision("correction_requested"))).toBe("refused");
    const html = renderWith({
      ...result,
      canDecide: false,
      decision: decision("correction_requested", true, colleague.id),
    });
    expect(html).toContain(t("outcome.refused"));
    expect(html).not.toContain(t("outcome.approved"));
    expect(html).toContain(
      `${t("candidate.lead.correction", { name: colleague.name })}</output><q>Corriger le débordement des vignettes.</q>`,
    );
    expect(html).toContain(t("candidate.next.correction"));
    // Nothing to act on: no form, and the proof stays behind its disclosure.
    expect(html).not.toContain('value="accepted"');
    expect(html).toMatch(/<details class="decision-proof"><summary aria-label="[^"]+">/);
  });

for (const locale of locales)
  test(`an invalid decision is stale and names its revision (${locale})`, () => {
    lang(locale);
    expect(candidateOutcome(decision("accepted", false))).toBe("stale");
    const html = renderWith({ ...result, decision: decision("accepted", false, colleague.id) });
    expect(html).toContain(t("outcome.stale"));
    expect(html).toContain(
      t("candidate.lead.stale", { name: colleague.name, revision: detail.revision }),
    );
  });

test("a lost decision answer stays unknown until a read shows a current decision", () => {
  expect(candidateOutcome(null, "unknown")).toBe("unknown");
  expect(candidateOutcome(decision("accepted", false), "unknown")).toBe("unknown");
  expect(candidateOutcome(decision("accepted"), "unknown")).toBe("approved");
  expect(candidateOutcome(null, "recorded")).toBe("recorded");
  expect(candidateOutcome(null)).toBe("open");
});

for (const locale of locales)
  test(`an ineligible accept stays focusable next to its reason (${locale})`, () => {
    lang(locale);
    const html = renderWith(result);
    const accept = html.match(/<button[^>]*value="accepted"[^>]*>/)?.[0] ?? "";
    expect(accept).toContain('aria-disabled="true"');
    expect(accept).not.toMatch(/\sdisabled=""/);
    const described = accept.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(html).toContain(`id="${described}">${t("candidate.acceptNeeds")}`);
    expect(html).not.toMatch(/<button[^>]*value="correction_requested"[^>]*aria-disabled/);
  });

for (const locale of locales)
  test(`without the registry, the card names the decider the server gives (${locale})`, () => {
    lang(locale);
    const html = renderWith({ ...result, canDecide: false, deciderId: colleague.id });
    expect(html).toContain(t("candidate.lead.waitingFor", { name: colleague.name }));
    expect(html).toContain(t("candidate.next.decider", { name: colleague.name }));
    expect(html).not.toContain(t("candidate.next.designated"));
  });

test("the French names stay unchanged", () => {
  lang("fr");
  const html = renderWith(result);
  for (const text of [
    'aria-label="Candidate manuelle"',
    'aria-label="Décision métier"',
    "Commentaire de décision métier",
    "Accepter la candidate",
    "Demander une correction",
  ])
    expect(html).toContain(text);
  expect(renderWith({ ...result, canDecide: false })).toContain(
    "Cette candidate attend la décision du membre désigné.",
  );
});
