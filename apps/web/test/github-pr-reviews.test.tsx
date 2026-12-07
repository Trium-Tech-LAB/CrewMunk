import type { PrAdvice } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ReviewCard } from "../src/github-pr-reviews";
import { type Locale, t } from "../src/i18n";

const review: PrAdvice = {
  id: "7dd67ec5-5d27-49c0-90fa-e491558cd739",
  number: 14,
  repositoryId: "101",
  fullName: "equipe/produit",
  visibility: "private",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  baseRef: "main",
  body: "Vérifier le cas <test>.\n\n<!-- marqueur -->",
  digest: "c".repeat(64),
  status: "draft",
};

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

function render(status: PrAdvice["status"], canComment = true) {
  return renderToStaticMarkup(
    <ReviewCard
      review={{ ...review, status }}
      canComment={canComment}
      disabled={false}
      onAction={() => {}}
    />,
  );
}

test("présente le texte intégral, son marqueur et la destination du commentaire", () => {
  lang("fr");
  const html = render("draft", false);
  expect(html).toContain("Vérifier le cas &lt;test&gt;.\n\n&lt;!-- marqueur --&gt;</pre>");
  expect(html).toContain("equipe/produit · PR #14");
  expect(html).toContain("Privée · personnes ayant accès au dépôt");
  expect(html).toContain(review.baseSha);
  expect(html).toContain(review.headSha);
  expect(html).not.toContain("<button");
});

test("exige une confirmation distincte, puis propose la reprise d’un envoi incertain", () => {
  lang("fr");
  expect(render("draft")).toMatch(/disabled="">Publier sur GitHub<\/button>/);
  expect(render("confirmed")).toMatch(/disabled="">Valider le texte et sa destination<\/button>/);
  expect(render("confirmed")).toMatch(/type="button">Publier sur GitHub<\/button>/);
  expect(render("sending")).toMatch(/type="button">Vérifier la publication<\/button>/);
  expect(render("published")).not.toContain("<button");
});

test("the review card reads in English", () => {
  lang("en");
  const publish = t("forge.publishOn", { provider: "GitHub" });
  expect(render("draft")).toContain(`disabled="">${publish}</button>`);
  expect(render("confirmed")).toContain(`disabled="">${t("forge.reviews.confirm")}</button>`);
  expect(render("sending")).toContain(`type="button">${t("forge.reviews.verify")}</button>`);
  expect(render("draft", false)).toContain(t("forge.audiencePrivate"));
  expect(render("published")).toContain(
    t("forge.reviews.status.published", { provider: "GitHub" }),
  );
});
