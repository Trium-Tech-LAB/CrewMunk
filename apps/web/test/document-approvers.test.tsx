// Restyle lot 2b-3, red first (D37): the document view shows the approvers the server suggests and
// lists, and says when the requester takes a step alone. The client applies no rule of its own: the
// lists, the suggestion and `requesterOnly` all come from `approvers` (representation 3).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { WorkflowDocument } from "../src/workflow-document";
import { projectId, requestId, time } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const member = (id: string, name: string, capabilities: string[] = []) => ({
  user: { id, name, email: `${id}@example.test` },
  roles: [],
  capabilities: capabilities as never[],
});
const lea = member("lea", "Léa Martin", ["project.review_document", "project.accept_document"]);
const karim = member("karim", "Karim Haddad", [
  "project.review_document",
  "project.accept_document",
]);
const ines = member("ines", "Inès Roux", ["project.review_document", "project.accept_document"]);
const draft = {
  version: 1,
  actorId: lea.user.id,
  createdAt: time,
  text: "Texte",
  sha256: "d".repeat(64),
  requestVersion: 1,
  requestRevision: 1,
};
type Choice = { candidateIds: string[]; suggestedId: string | null; requesterOnly: boolean };
const state = (approvers?: { review: Choice; accept: Choice }, over = {}) => ({
  requestId,
  requestVersion: 1,
  version: 2,
  basis: "c".repeat(64),
  status: "draft" as const,
  draft,
  mandate: null,
  actions: { draft: false, mandate: true, review: false, accept: false },
  ...(approvers && { approvers }),
  history: [],
  ...over,
});
const render = (document: ReturnType<typeof state>) =>
  renderToStaticMarkup(
    <WorkflowDocument
      projectId={projectId}
      requestId={requestId}
      requestVersion={1}
      refresh={0}
      signal={new AbortController().signal}
      members={[lea, karim, ines]}
      busy={false}
      activeChannel
      architectureChannel={false}
      plan={null}
      onReadTask={async () => {
        throw new Error();
      }}
      initialDocument={document}
    />,
  )
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"');
const select = (markup: string, label: string) =>
  new RegExp(`${label}<select[\\s\\S]*?</select>`).exec(markup)?.[0] ?? "";
const options = (markup: string) =>
  [...markup.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]).filter(Boolean);

test("APPROVER-01 the mandate lists the server's candidates and preselects its suggestion", () => {
  lang("en");
  const markup = render(
    state({
      review: {
        candidateIds: [karim.user.id, ines.user.id],
        suggestedId: karim.user.id,
        requesterOnly: false,
      },
      accept: {
        candidateIds: [karim.user.id, ines.user.id],
        suggestedId: ines.user.id,
        requesterOnly: false,
      },
    }),
  );
  const reviewer = select(markup, "Review owner");
  // Léa holds the right but the server leaves her out (she made the request): so does the list.
  expect(options(reviewer)).toEqual([karim.user.id, ines.user.id]);
  expect(reviewer).toMatch(/<option value="karim" selected="">Karim Haddad<\/option>/);
  expect(select(markup, "Acceptance owner")).toMatch(
    /<option value="ines" selected="">Inès Roux<\/option>/,
  );
  expect(markup).toContain("Suggested: Karim Haddad");
  expect(markup).toContain("Suggested: Inès Roux");
});

test("APPROVER-02 the same person for both steps is the server's call, not a disabled button", () => {
  lang("en");
  const markup = render(
    state({
      review: { candidateIds: [karim.user.id], suggestedId: karim.user.id, requesterOnly: false },
      accept: { candidateIds: [karim.user.id], suggestedId: karim.user.id, requesterOnly: false },
    }),
  );
  expect(markup).toMatch(/<button class="button secondary" type="submit">Save the mandates/);
});

test("APPROVER-03 when only the requester can take a step, the mandate and the step both say so", () => {
  lang("en");
  const alone = { candidateIds: [lea.user.id], suggestedId: lea.user.id, requesterOnly: true };
  const mandate = render(state({ review: alone, accept: alone }));
  expect(options(select(mandate, "Review owner"))).toEqual([lea.user.id]);
  expect(mandate).toContain(
    "Nobody else in this project can take this step, so the requester takes it. It will be marked “Approved without independent review”.",
  );
  const review = render(
    state(
      { review: alone, accept: alone },
      {
        mandate: {
          version: 2,
          actorId: lea.user.id,
          createdAt: time,
          reviewerId: lea.user.id,
          acceptorId: lea.user.id,
        },
        actions: { draft: false, mandate: false, review: true, accept: false },
      },
    ),
  );
  expect(review).toContain(
    "Nobody else in this project can approve, so you approve it yourself. It will be marked “Approved without independent review”.",
  );
});

test("APPROVER-04 an older server without `approvers` keeps today's lists by right", () => {
  lang("en");
  const markup = render(state());
  expect(options(select(markup, "Review owner"))).toEqual([
    lea.user.id,
    karim.user.id,
    ines.user.id,
  ]);
  expect(markup).not.toContain("Suggested:");
});

test("APPROVER-05 the approver lines read in French", () => {
  lang("fr");
  const markup = render(
    state({
      review: { candidateIds: [karim.user.id], suggestedId: karim.user.id, requesterOnly: false },
      accept: { candidateIds: [ines.user.id], suggestedId: ines.user.id, requesterOnly: false },
    }),
  );
  expect(markup).toContain(t("document.suggested", { name: "Karim Haddad" }));
  expect(t("document.suggested", { name: "K" })).toBe("Suggestion : K");
});
