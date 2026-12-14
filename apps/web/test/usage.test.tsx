import type { E3UsageResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, fmt, t } from "../src/i18n";
import { UsageReport } from "../src/usage";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const profile = {
  mode: "simulation",
  model: null,
  effort: null,
  phase: null,
  qualified: null,
} as const;
const data: E3UsageResponse = {
  month: "2026-11",
  you: {
    project: { settledCents: 350, reservedCents: 600, unknownRuns: 0, runCount: 2 },
    allProjects: { settledCents: 1280, reservedCents: 600, unknownRuns: 0, runCount: 3 },
    // M2 lot 2: Iris's replies in this project's chat, cost only.
    chat: { settledCents: 0, reservedCents: 25, unknownCalls: 1, callCount: 3 },
  },
  project: {
    settledCents: 350,
    reservedCents: 600,
    unknownRuns: 1,
    runCount: 3,
    // The project's amounts include its Iris replies; chat is their share.
    chat: { settledCents: 0, reservedCents: 25, unknownCalls: 1, callCount: 4 },
    cap: { limitCents: 20000, usedOrHeldCents: 4340 },
    capStatus: "in_force",
    runs: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Fix the thumbnail order",
        source: "plan",
        profile,
        cost: { status: "settled", cents: 350 },
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Show the selection on a phone",
        source: "plan",
        profile,
        cost: { status: "reserved", cents: 600 },
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        title: "Faster gallery on 4G",
        source: "plan",
        profile,
        cost: { status: "unknown" },
      },
    ],
  },
};
const managed: E3UsageResponse = {
  ...data,
  byPerson: [
    {
      user: { id: "lea", name: "Léa Martin", email: "lea@example.test" },
      settledCents: 1280,
      reservedCents: 0,
      unknownRuns: 0,
      runCount: 1,
      chat: { settledCents: 0, reservedCents: 0, unknownCalls: 0, callCount: 0 },
    },
    {
      user: { id: "karim", name: "Karim Haddad", email: "karim@example.test" },
      settledCents: 0,
      reservedCents: 0,
      unknownRuns: 2,
      runCount: 2,
      chat: { settledCents: 0, reservedCents: 0, unknownCalls: 2, callCount: 5 },
    },
  ],
};
const render = (value: E3UsageResponse) =>
  renderToStaticMarkup(<UsageReport data={value} projectName="Studio Lumière gallery" />);
// Two decimals for every amount with cents (HANDOFF §7), without changing the shared formatter.
const cents = (locale: Locale, value: number) =>
  new Intl.NumberFormat(locale === "fr" ? "fr-FR" : "en", {
    style: "currency",
    currency: "EUR",
    minimumFractionDigits: 2,
  }).format(value / 100);
// The month the server read, named in the reader's language, in UTC like the server.
const month = (locale: Locale) =>
  new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en", {
    year: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(Date.UTC(2026, 10, 1));

for (const locale of ["en", "fr"] as const) {
  test(`a viewer reads one sentence, the three blocks and no control at all (${locale})`, () => {
    lang(locale);
    const html = render(data);
    expect(html).toContain(t("usage.lede"));
    expect(html).toContain(t("usage.you.title", { month: month(locale) }));
    expect(html).toContain(
      t("usage.project.title", { project: "Studio Lumière gallery", month: month(locale) }),
    );
    expect(html).toContain(locale === "fr" ? "novembre 2026" : "November 2026");
    expect(html).toContain(t("usage.people.readonly"));
    expect(html).not.toContain(t("usage.people.title"));
    expect(html).not.toContain(t("usage.people.manager"));
    expect(html).not.toMatch(/<(button|input|select|textarea|a)\b/);
  });

  test(`Can manage also reads each person's spend (${locale})`, () => {
    lang(locale);
    const html = render(managed);
    expect(html).toContain(t("usage.people.title"));
    expect(html).toContain("Léa Martin");
    // Each person's figure says what it is; all-unknown spend reads as settled zero, labelled.
    expect(html).toContain(t("usage.cost.settled", { amount: cents(locale, 1280) }));
    expect(html).toContain(t("usage.cost.settled", { amount: cents(locale, 0) }));
    expect(html).not.toMatch(/<b>[^<\p{L}]*<[/]b>/u);
    expect(html).toContain(t("usage.people.manager"));
    expect(html).not.toContain(t("usage.people.readonly"));
    expect(html).not.toMatch(/<(button|input|select|textarea|a)\b/);
  });

  test(`amounts always show two decimals; the shared formatter is unchanged (${locale})`, () => {
    lang(locale);
    const html = render(data);
    for (const value of [350, 600, 1280, 4340, 20000]) expect(html).toContain(cents(locale, value));
    expect(html).toContain(locale === "fr" ? "3,50" : "3.50");
    expect(html).not.toMatch(locale === "fr" ? /\b3,5 €/ : /€3\.5(?!0)/);
    expect(fmt.eur(3.5)).toBe(
      new Intl.NumberFormat(locale === "fr" ? "fr-FR" : "en", {
        style: "currency",
        currency: "EUR",
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }).format(3.5),
    );
  });

  test(`an unknown cost reads Unknown, never zero, and chat shows its cost only (${locale})`, () => {
    lang(locale);
    const html = render(data);
    const row = html.slice(html.indexOf("Faster gallery on 4G"));
    const cell = row.slice(0, row.indexOf("</tr>"));
    expect(cell).toContain(t("usage.cost.unknown"));
    expect(cell).not.toMatch(/0[,.]00/);
    expect(html).toContain(t("usage.unknown.runs", { count: 1 }));
    // Chat: the replies, their settled and held amounts, and the unknown ones, never zero.
    expect(html).toContain(
      t("usage.you.chat", {
        replies: t("usage.chat.replies", { count: 3 }),
        settled: fmt.eurCents(0),
      }),
    );
    expect(html).toContain(t("usage.chat.held", { amount: fmt.eurCents(25) }));
    expect(html).toContain(t("usage.chat.unknown", { count: 1 }));
    const people = render(managed);
    expect(people).toContain(
      t("usage.people.chat", { replies: t("usage.chat.replies", { count: 5 }) }),
    );
    expect(people).toContain(t("usage.chat.unknown", { count: 2 }));
    expect(html).toContain(
      t("usage.project.chat", { replies: t("usage.chat.replies", { count: 4 }) }),
    );
    expect(html).toContain(t("usage.profile.notRecorded"));
  });

  test(`D33 a run names its model, effort and phase; Production below max says so (${locale})`, () => {
    lang(locale);
    const pilot = (phase: "mvp" | "production", effort: "low" | "max", qualified: boolean) =>
      ({ mode: "e4-go-pilot", model: "deepseek-v4.1-flash", effort, phase, qualified }) as const;
    const rows = [
      ["Production at low", pilot("production", "low", true)],
      ["MVP at low", pilot("mvp", "low", true)],
      ["Production at max", pilot("production", "max", true)],
      ["Production in qualification", pilot("production", "low", false)],
      ["Simulated MVP", { ...profile, phase: "mvp" }],
    ] as const;
    const html = render({
      ...data,
      project: {
        ...data.project,
        runs: rows.map(([title, value], n) => ({
          id: `4444444${n}-4444-4444-8444-444444444444`,
          title,
          source: "plan",
          profile: value,
          cost: { status: "settled", cents: 0 },
        })),
      },
    });
    const cell = (title: string) => {
      const row = html.slice(html.indexOf(title));
      return row.slice(0, row.indexOf("</tr>"));
    };
    const below = t("usage.profile.belowMax");
    expect(cell("Production at low")).toContain("deepseek-v4.1-flash");
    expect(cell("Production at low")).toContain(t("usage.effort.low"));
    expect(cell("Production at low")).toContain(t("usage.phase.production"));
    // D56 "Lancer, étiqueté": Production at the highest qualified effort below max says so.
    expect(cell("Production at low")).toContain(below);
    expect(cell("MVP at low")).toContain(t("usage.phase.mvp"));
    expect(cell("MVP at low")).not.toContain(below);
    expect(cell("Production at max")).toContain(t("usage.effort.max"));
    expect(cell("Production at max")).not.toContain(below);
    // A profile not yet qualified when the run was admitted is named so, never as below max.
    expect(cell("Production in qualification")).toContain(t("usage.profile.unqualified"));
    expect(cell("Production in qualification")).not.toContain(below);
    expect(cell("Simulated MVP")).toContain(t("usage.phase.mvp"));
    expect(html).not.toContain(t("usage.profile.notRecorded"));
  });
}

// The sentence under the totals follows what admission does with the project's caps.
const capCases = [
  ["in_force", { limitCents: 20000, usedOrHeldCents: 4340 }, "usage.cap.share"],
  ["blocking", { limitCents: 20000, usedOrHeldCents: 4340 }, "usage.cap.blocked"],
  ["blocking", null, "usage.cap.missing"],
  ["none", null, "usage.cap.none"],
] as const;
for (const [capStatus, cap, key] of capCases)
  test(`the cap sentence for ${capStatus} ${cap ? "with" : "without"} a project cap`, () => {
    lang("en");
    const html = render({ ...data, project: { ...data.project, cap, capStatus } });
    const params = { used: cents("en", 4340), cap: cents("en", 20000) };
    expect(html).toContain(t(key, params));
    for (const [, , other] of capCases)
      if (other !== key) expect(html).not.toContain(t(other, params));
  });

test("the unknown rule names a cost not yet reconciled too", () => {
  lang("en");
  expect(render(data)).toContain("not reported, or not yet reconciled");
});

for (const locale of ["en", "fr"] as const)
  test(`USAGE-WEB-G01 replies to scheduled questions and App use are named, counts only (${locale})`, () => {
    lang(locale);
    // P3 lot G: the Planifié source on Chat replies, and each App's reads and confirmed writes.
    const used: E3UsageResponse = {
      ...data,
      you: { ...data.you, chat: { ...data.you.chat, scheduledCalls: 1 } },
      project: {
        ...data.project,
        chat: { ...data.project.chat, scheduledCalls: 2 },
        apps: [
          { app: "github", reads: 1, writes: 0 },
          { app: "linear", reads: 12, writes: 2 },
        ],
      },
    };
    const html = render(used);
    const replies = (count: number, scheduled: number) =>
      `${t("usage.chat.replies", { count })}, ${t("usage.chat.scheduled", { count: scheduled })}`;
    expect(html).toContain(
      t("usage.you.chat", { replies: replies(3, 1), settled: fmt.eurCents(0) }),
    );
    expect(html).toContain(t("usage.project.chat", { replies: replies(4, 2) }));
    expect(html).toContain(t("usage.apps.title"));
    expect(html).toContain(
      t("usage.apps.line", {
        app: t("usage.app.linear"),
        reads: t("usage.apps.reads", { count: 12 }),
        writes: t("usage.apps.writes", { count: 2 }),
      }),
    );
    expect(html).toContain(t("usage.app.github"));
    expect(html).toContain(t("usage.apps.free"));
    // No App used, or an older server: no Apps block, and replies read as before.
    const plain = render(data);
    expect(plain).not.toContain(t("usage.apps.free"));
    expect(plain).not.toContain(t("usage.chat.scheduled", { count: 1 }));
  });
