import type { PilotOperation } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { DeploymentCard } from "../src/project-pilot";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const row: PilotOperation = {
  id: "77777777-7777-4777-8777-777777777777",
  environmentId: "88888888-8888-4888-8888-888888888888",
  expectedOperationId: null,
  kind: "deploy",
  buildId: "99999999-9999-4999-8999-999999999999",
  sha: "b".repeat(40),
  sha256: "c".repeat(64),
  proposedBy: "member-b",
  approvedBy: null,
  proposerName: "Identité B",
  approverName: null,
  createdAt: "2026-11-27T10:00:00.000Z",
  approvedAt: null,
  appliedAt: null,
  status: "proposed",
  canAuthorize: false,
};
const render = (value: PilotOperation) =>
  renderToStaticMarkup(
    <DeploymentCard row={value} operators={["Identité A"]} locked={false} onAuthorize={() => {}} />,
  );

test("the French deployment action keeps today's button name", () => {
  lang("fr");
  expect(render({ ...row, canAuthorize: true })).toContain(
    '<button type="button" value="authorize" class="button primary">Autoriser la mise en ligne</button>',
  );
});

for (const locale of ["en", "fr"] as const) {
  test(`the card names the proposer, then the next step as a sentence (${locale})`, () => {
    lang(locale);
    const html = render({ ...row, canAuthorize: true });
    expect(html).toContain(t("pilot.lead.deploy", { name: "Identité B" }));
    expect(html).toContain(t("pilot.next.you"));
    expect(html).toContain(`<span aria-hidden="true">${row.sha.slice(0, 7)}</span>`);
    expect(html).toMatch(/<details class="decision-proof"><summary aria-label="[^"]+">/);
  });

  test(`a reader who cannot authorize sees who can, not a locked button (${locale})`, () => {
    lang(locale);
    const html = render(row);
    expect(html).not.toContain('class="button');
    expect(html).toContain(`<p class="hint">${t("pilot.card.reason")}</p>`);
    expect(html).toContain(t("pilot.next.operators", { operators: "Identité A" }));
  });

  test(`an unknown switch reads as unknown and offers no new authorization (${locale})`, () => {
    lang(locale);
    const html = render({ ...row, status: "unknown", approverName: "Identité A" });
    expect(html).toContain(t("outcome.unknown"));
    expect(html).toContain(t("pilot.lead.unknown"));
    expect(html).toContain(t("pilot.next.unknown"));
    expect(html).not.toContain('class="button');
  });
}

test("any one operator may authorize: the card says or, never and", () => {
  lang("fr");
  const html = renderToStaticMarkup(
    <DeploymentCard
      row={row}
      operators={["Identité A", "Identité C"]}
      locked={false}
      onAuthorize={() => {}}
    />,
  );
  expect(html).toContain("En attente de l’autorisation de Identité A ou Identité C.");
  expect(html).toContain("Seul un opérateur du pilote peut l’autoriser.");
});
