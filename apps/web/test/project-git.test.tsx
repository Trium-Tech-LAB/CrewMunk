import type { GitOrigin } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { GitOriginPanel } from "../src/project-git";

// The French texts below are the French catalogue, shown when the document language is French.
vi.stubGlobal("document", { documentElement: { lang: "fr" } });

const origin: GitOrigin = {
  repository: "equipe/produit",
  repositoryId: "123",
  visibility: "private",
  branch: "release/v2",
  sha: "a".repeat(40),
  rootEntries: ["package.json"],
  scripts: [{ name: "test", command: "echo '<script>'" }],
  manifest: "read",
  truncated: false,
};

test("la fiche lie le commit figé et affiche les scripts comme du texte", () => {
  const html = renderToStaticMarkup(<GitOriginPanel origin={origin} />);
  expect(html).toContain(`href="https://github.com/equipe/produit/commit/${origin.sha}"`);
  expect(html).toContain("release/v2");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
});

test("une inspection partielle conserve la branche et explique les informations manquantes", () => {
  const html = renderToStaticMarkup(
    <GitOriginPanel origin={{ ...origin, scripts: [], manifest: "unreadable", truncated: true }} />,
  );
  expect(html).toContain(origin.sha);
  expect(html).toContain("n’a pas pu être lu");
  expect(html).toContain("Le relevé est partiel.");
});
