import { AttemptDtoSchema, ConversationResponseSchema, E2ErrorMessages } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, fmt, t } from "../src/i18n";
import { WorkshopEntry } from "../src/workshop";
import { WorkshopAttempts } from "../src/workshop-attempts";
import { WorkshopDetail } from "../src/workshop-detail";
import { WorkshopPreviews } from "../src/workshop-previews";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
    .map(([, text]) => text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim())
    .filter((text) => /\p{L}/u.test(text));

const projectId = "11111111-1111-4111-8111-111111111111";
const at = "2026-11-17T00:00:00.000Z";
const attempt = (state: "running" | "completed" | "failed", id: string) =>
  AttemptDtoSchema.parse({
    id,
    requestKey: "55555555-5555-4555-8555-555555555555",
    state,
    admittedAt: at,
    finishedAt: state === "running" ? null : at,
    errorCode: state === "failed" ? "SIMULATION_FAILED" : null,
    message:
      state === "completed"
        ? {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sequence: 2,
            role: "assistant",
            text: "Résultat public simulé",
            createdAt: at,
            attemptId: id,
            provenance: {
              kind: "simulated",
              profileId: "local-deterministic",
              profileVersion: 1,
              manifestHash: "a".repeat(64),
              citations: [{ sourceId: "66666666-6666-4666-8666-666666666666", version: 1 }],
              externalCalls: 0,
              modelTokens: null,
              modelLatencyMs: null,
              localExternalSpendEur: "0.00",
            },
          }
        : null,
  });
const attempts = [
  attempt("running", "77777777-7777-4777-8777-777777777777"),
  attempt("completed", "88888888-8888-4888-8888-888888888888"),
  attempt("failed", "99999999-9999-4999-8999-999999999999"),
];
const conversation = ConversationResponseSchema.parse({
  conversation: {
    id: "22222222-2222-4222-8222-222222222222",
    projectId,
    title: "Sujet public",
    revision: 2,
    createdAt: at,
    updatedAt: at,
  },
  messages: [
    {
      id: "33333333-3333-4333-8333-333333333333",
      sequence: 1,
      role: "user",
      text: "Message public",
      createdAt: at,
      attemptId: null,
      provenance: null,
    },
  ],
  attachments: [
    {
      id: "44444444-4444-4444-8444-444444444444",
      name: "notes.txt",
      mediaType: "text/plain",
      byteLength: 12,
      sha256: "c".repeat(64),
      createdAt: at,
      revoked: false,
    },
  ],
  draft: {
    revision: 3,
    objective: "Objectif public",
    result: "Résultat public",
    criteria: ["Critère public"],
    impacts: "",
    updatedAt: at,
  },
  attempts,
  sharePackets: [],
});
const signal = new AbortController().signal;
const views = [
  <WorkshopEntry
    key="entry"
    disabled={false}
    open
    onOpenChange={() => {}}
    projectId={projectId}
    identityId="author-public"
    onFailure={() => {}}
  />,
  <WorkshopDetail
    key="detail"
    projectId={projectId}
    initial={conversation}
    scopeSignal={signal}
    onRefused={() => {}}
  />,
  <WorkshopPreviews
    key="previews"
    projectId={projectId}
    detail={conversation}
    excerpts={[]}
    draftDirty
    disabled={false}
    scopeSignal={signal}
    onRefused={() => {}}
    admissionRequests={new Map()}
    onAttempt={() => {}}
  />,
  <WorkshopAttempts
    key="attempts"
    projectId={projectId}
    conversationId={conversation.conversation.id}
    attempts={attempts}
    disabled={false}
    scopeSignal={signal}
    onRefused={() => {}}
    onAttempt={() => {}}
    onDetail={() => {}}
  />,
];

test("the workshop leaks no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  // User content, server values and Intl dates are shown as they are.
  const verbatim = new Set([
    "Message public",
    "Objectif public",
    "Résultat public",
    "Critère public",
    "Résultat public simulé",
    "Sujet public",
    fmt.dateTime(Date.parse(at)),
  ]);
  const leaks = views
    .flatMap((element) => texts(element))
    .filter((text) => !verbatim.has(text) && !/^[0-9a-f-]{32,}$/.test(text))
    .filter((text) => !/^(?:· )?\[.*\](?: ·)?\.?$/.test(text));
  expect(leaks).toEqual([]);
});

test("attempt dates, amounts and error codes follow the locale", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = renderToStaticMarkup(views[3] as ReactElement);
    expect(html).toContain(`<time dateTime="${at}">${fmt.dateTime(Date.parse(at))}</time>`);
    expect(html).toContain(t("workshop.localSpend", { amount: fmt.eur(0) }));
    expect(html).toContain(t("error.SIMULATION_FAILED"));
  }
  lang("fr");
  const html = renderToStaticMarkup(views[3] as ReactElement).replaceAll(" ", " ");
  expect(html).toContain("Dépense externe locale : 0 €.");
  expect(html).toContain(E2ErrorMessages.SIMULATION_FAILED);
  expect(html).toContain("État reçu : Terminée");
  const choices = renderToStaticMarkup(views[2] as ReactElement);
  expect(choices).toContain("Votre message 1 : Message public");
  expect(choices).toContain("notes.txt · 12 octets");
});
