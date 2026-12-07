import {
  type GithubPublication,
  GithubPublicationCommandSchema,
  GithubPublicationResponseSchema,
} from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { PublicationCard, PublicationResponse } from "../src/github-publication";
import { type Locale, t } from "../src/i18n";

const proposal: GithubPublication = {
  repositoryId: "101",
  fullName: "equipe/produit",
  visibility: "public",
  branch: "crewmunk/proposition",
  baseRef: "main",
  baseSha: "a".repeat(40),
  candidateSha: "b".repeat(40),
  title: "Corriger <le résultat>",
  body: "Texte  exact.\n\n<!-- brouillon -->",
  digest: "c".repeat(64),
  status: "proposed",
  prNumber: null,
};

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
/** The attributes of the button named `name`. */
function choice(html: string, name: string) {
  const found = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(
    (x) =>
      x[2]
        ?.replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, "")
        .replace(/<[^>]+>/g, "") === name,
  );
  expect(found, `button ${name}`).toBeDefined();
  return found?.[1] ?? "";
}

function render(status: GithubPublication["status"], visibility = proposal.visibility) {
  const publication = {
    ...proposal,
    status,
    visibility,
    prNumber: status === "published" ? 8 : null,
  };
  return renderToStaticMarkup(
    <PublicationCard publication={publication} disabled={false} onAction={() => {}} />,
  );
}

test("names the repository, then keeps the audience, references and exact texts in the details", () => {
  lang("fr");
  const html = render("proposed");
  expect(html).toContain('aria-label="equipe/produit"');
  expect(html).toContain("Autorisez la publication de cette candidate sur equipe/produit.</h4>");
  const proof = html.slice(html.indexOf('<details class="decision-proof">'));
  expect(proof).toContain("Publique · toute personne peut consulter les commits");
  expect(render("proposed", "private")).toContain("Privée · personnes ayant accès au dépôt");
  for (const value of [proposal.branch, proposal.baseRef])
    expect(proof).toContain(`<code>${value}</code>`);
  for (const sha of [proposal.baseSha, proposal.candidateSha]) {
    expect(proof).toContain(`<span aria-hidden="true">${sha.slice(0, 7)}</span>`);
    expect(proof).toContain(`<span class="sr-only">${sha}</span>`);
  }
  expect(proof).toContain("Corriger &lt;le résultat&gt;</pre>");
  expect(proof).toContain("Texte  exact.\n\n&lt;!-- brouillon --&gt;</pre>");
});

for (const locale of ["en", "fr"] as const)
  test(`one primary action per step, and the uncertain steps resume (${locale})`, () => {
    lang(locale);
    const words = { review: "PR", provider: "GitHub", repo: proposal.fullName };
    const proposed = render("proposed");
    expect(proposed).toContain(t("forge.lead.proposed", words));
    expect(proposed).toContain(t("forge.next.proposed", words));
    expect(choice(proposed, t("forge.publication.authorize", words))).toContain(
      'class="button primary"',
    );
    expect(proposed.match(/<button\b[^>]*class="button/g)).toHaveLength(1);
    const authorized = render("authorized");
    expect(authorized).toContain(t("outcome.approved"));
    expect(choice(authorized, t("forge.publishOn", words))).not.toContain("aria-disabled");
    for (const status of ["pushing", "pushed", "opening"] as const) {
      const html = render(status);
      expect(choice(html, t("forge.publication.resume"))).not.toContain("aria-disabled");
      expect(html).not.toContain("<a ");
    }
    const published = render("published");
    expect(published).toContain('href="https://github.com/equipe/produit/pull/8"');
    expect(published).toContain(
      `${t("forge.publication.draftLink", { review: "PR", symbol: "#", number: "8" })}</a>`,
    );
    expect(published).not.toContain('class="button');
    expect(published).toContain(t("outcome.done"));
    expect(published).toContain(t("forge.next.published", words));
  });

for (const locale of ["en", "fr"] as const)
  test(`an unconfirmed push may have published: unknown, never done (${locale})`, () => {
    lang(locale);
    for (const status of ["pushing", "opening"] as const) {
      const html = render(status);
      expect(html).toContain(t("outcome.unknown"));
      expect(html).not.toContain(t("outcome.done"));
      expect(html).toContain(
        t("forge.lead.unknown", { review: "PR", provider: "GitHub", repo: proposal.fullName }),
      );
    }
  });

for (const locale of ["en", "fr"] as const)
  test(`the server's eligibility names the reader and locks a refused step next to its reason (${locale})`, () => {
    lang(locale);
    const words = { review: "PR", provider: "GitHub", repo: proposal.fullName };
    const card = (publication: GithubPublication) =>
      renderToStaticMarkup(
        <PublicationCard publication={publication} disabled={false} onAction={() => {}} />,
      );
    const proposed = card({ ...proposal, canAuthorize: true, canPublish: false, reason: null });
    expect(proposed).toContain(t("forge.next.proposedYou"));
    expect(choice(proposed, t("forge.publication.authorize", words))).not.toContain(
      "aria-disabled",
    );
    const authorized = { ...proposal, status: "authorized" as const };
    const sendable = card({ ...authorized, canAuthorize: false, canPublish: true, reason: null });
    expect(sendable).toContain(t("forge.next.authorizedYou"));
    const drained = card({
      ...authorized,
      canAuthorize: false,
      canPublish: false,
      reason: "MAINTENANCE_DRAINING",
    });
    const send = choice(drained, t("forge.publishOn", words));
    expect(send).toContain('aria-disabled="true"');
    const described = send.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(drained).toContain(`id="${described}" class="hint">${t("forge.publication.draining")}`);
    expect(drained).not.toContain(t("forge.next.authorizedYou"));
    // Without the server's reading the card keeps naming "a member allowed to publish".
    expect(card(authorized)).toContain(t("forge.next.authorized", words));
  });

test("the French action names stay as before", () => {
  lang("fr");
  choice(
    render("proposed"),
    "Autoriser la publication de la branche et la création de la PR brouillon",
  );
  choice(render("authorized"), "Publier sur GitHub");
  choice(render("pushing"), "Reprendre la publication");
  expect(render("published")).toContain("PR brouillon #8</a>");
});

test("the client reads a newer server's publication without its unknown fields", () => {
  const read = PublicationResponse.parse({
    publication: { ...proposal, canAuthorize: true, nextActor: "later" },
    cursor: 1,
  });
  expect(read).toEqual({ publication: { ...proposal, canAuthorize: true } });
  // The contract itself stays strict.
  expect(
    GithubPublicationResponseSchema.safeParse({ publication: { ...proposal, nextActor: "x" } })
      .success,
  ).toBe(false);
});

test("limite les commandes au digest et les réponses aux champs de publication", () => {
  expect(GithubPublicationCommandSchema.safeParse({ digest: proposal.digest }).success).toBe(true);
  expect(GithubPublicationCommandSchema.safeParse({ ...proposal }).success).toBe(false);
  expect(GithubPublicationResponseSchema.safeParse({ publication: null }).success).toBe(true);
  expect(GithubPublicationResponseSchema.safeParse({ publication: proposal }).success).toBe(true);
  for (const invalid of [
    { ...proposal, localPath: "/interne" },
    { ...proposal, status: "published" },
    { ...proposal, prNumber: 8 },
    { ...proposal, fullName: "equipe/../ailleurs" },
  ])
    expect(GithubPublicationResponseSchema.safeParse({ publication: invalid }).success).toBe(false);
});
