// E10 lot 5: the project's switch for the memory index, and the plain notice of where accepted
// decisions go (owner, 2026-12-10: on by default, the provider chosen per deployment at install).
import type { E6MemoryIndexResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { MemoryIndexView } from "../src/project-memory-index";

const lang = (value: string) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const noop = () => {};
const view = (saved: E6MemoryIndexResponse | undefined, error = "") =>
  renderToStaticMarkup(
    <MemoryIndexView saved={saved} busy={false} status="" error={error} onChoose={noop} />,
  ).replaceAll("&#x27;", "'");
const answer = (over: Partial<E6MemoryIndexResponse> = {}): E6MemoryIndexResponse => ({
  available: true,
  enabled: true,
  canManage: true,
  provider: "none",
  ...over,
});

test("E10-UI-15 a deployment without an index shows no switch at all", () => {
  lang("en");
  expect(view(undefined)).toBe("");
  expect(view(answer({ available: false }))).toBe("");
  // A reading that fails leaves nothing read: nothing is shown (the project's settings report
  // the project). A save that fails keeps the switch and says so beside it.
  const failedSave = view(answer(), "This setting is unavailable for now.");
  expect(failedSave).toContain('type="checkbox"');
  expect(failedSave).toContain('role="alert"');
});

test("E10-UI-16 a manager gets the switch, everyone gets the state and where decisions go", () => {
  lang("fr");
  const managed = view(answer({ provider: "opencode-go" }));
  expect(managed).toContain('type="checkbox"');
  expect(managed).toContain("checked");
  expect(managed).toContain("Indexer les décisions et conventions retenues");
  expect(managed).toContain("envoyées à « opencode-go »");
  const off = view(answer({ enabled: false, canManage: false }));
  expect(off).not.toContain('type="checkbox"');
  expect(off).toContain("Mémoire du projet : désactivée");
  expect(off).toContain("aucun texte n’est envoyé à l’extérieur");
  // A provider the deployment did not name: the notice still warns.
  expect(view(answer({ provider: null }))).toContain("peuvent être envoyées");
});
