import type { E3RequestSummaryDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { FrontEnd } from "../src/project-architecture";
import { detail, projectId } from "./workflow-fixtures";

const base = { sourceSha: "1".repeat(40), sha256: "2".repeat(64), captureSha256: "3".repeat(64) };
const row = (id: string, decided?: "approved" | "rejected") =>
  ({
    ...detail,
    id,
    title: id,
    state: "awaiting_decision",
    ...(decided && { decided }),
    target: { kind: "verified_screen", route: "/", ...base },
  }) as E3RequestSummaryDto;
const requests = [row("attend", "approved"), row("refuse", "rejected"), row("decider")];
// The hook reads the server in an effect, which a static render never runs: it answers from here.
vi.mock("../src/project-architecture-data", async (original) => {
  const data = await original<typeof import("../src/project-architecture-data")>();
  return {
    ...data,
    // No catalogue: the requests' own targets make the screen.
    useArchitectureSource: (_: unknown, read: unknown) => ({
      value: read === data.readCatalog ? undefined : requests,
      retry: () => {},
    }),
  };
});

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

// D57: the Architecture view names a request's state like the list and the head do.
test.each([
  ["en", "Approved, waiting", "Plan refused"],
  ["fr", "Approuvée, en attente", "Plan refusé"],
] as const)("the Architecture front view labels decided plans (%s)", (locale, waiting, refused) => {
  lang(locale);
  const html = renderToStaticMarkup(
    <FrontEnd
      projectId={projectId}
      onFailure={() => {}}
      onUnverified={() => {}}
      onOpenRequest={() => {}}
    />,
  );
  expect(html).toContain(`attend · ${waiting}`);
  expect(html).toContain(`refuse · ${refused}`);
  expect(html).toContain(`decider · ${t("state.awaiting_decision")}`);
});
