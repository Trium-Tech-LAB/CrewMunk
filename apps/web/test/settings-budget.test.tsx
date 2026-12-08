// Settings › Budget, red first (D41 point 2, owner's « 2 - oui »): the organisation's spending cap
// in one sentence, one action for the budget manager, read-only for everyone else, refusals in
// plain words and the numbers behind a closed Details. The cap counts everything ever spent or
// held against it: no period is said, since none exists.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { type Locale, fmt, t } from "../src/i18n";
import {
  type BudgetCap,
  type BudgetClient,
  type BudgetLoad,
  type BudgetState,
  BudgetView,
  budgetActions,
  budgetNotice,
  budgetPane,
  centsOf,
} from "../src/settings-budget";
import { SettingsLayer } from "../src/settings-layer";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const cap = (over: Partial<BudgetCap> = {}): BudgetCap => ({
  defaultCapCents: 20000,
  canEdit: true,
  organizationCapCents: 20000,
  organizationCapState: over.organizationCapCents === null ? "none" : "in_force",
  ...over,
});
const ready = (over?: Partial<BudgetCap>): BudgetLoad => ({ state: "ready", cap: cap(over) });
const html = (load: BudgetLoad, notice = "", solo = false) =>
  renderToStaticMarkup(
    <BudgetView
      load={load}
      draft="200"
      notice={notice}
      solo={solo}
      onType={() => {}}
      onSave={() => {}}
    />,
  )
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/** What a person reads before opening Details. */
const visible = (markup: string) => text(markup.replace(/<details\b[\s\S]*?<\/details>/g, ""));

test("BUDGET-01 says the cap first, in euros and for the whole organisation, with no period", () => {
  lang("fr");
  const fr = visible(html(ready()));
  expect(fr).toContain(text(t("budget.sentence", { amount: fmt.eur(200) })));
  expect(fr).toMatch(/^ ?Plafond de dépense : 200\s€/);
  expect(fr).not.toMatch(/mois|month|par an/);
  lang("en");
  const en = visible(html(ready({ defaultCapCents: 25050, organizationCapCents: 25050 })));
  expect(en).toContain("Spending cap: €250.50");
  expect(en).not.toMatch(/month|year/i);
});

test("BUDGET-02 one action for the budget manager: a field in euros and one button", () => {
  lang("en");
  const markup = html(ready());
  expect(markup.match(/<button\b/g)).toHaveLength(1);
  expect(markup.match(/<input\b/g)).toHaveLength(1);
  expect(markup).toContain('inputMode="decimal"');
  expect(text(markup)).toContain(t("budget.field"));
  expect(text(markup)).toContain(t("budget.save"));
});

test("BUDGET-03 read-only for anyone without the right: the sentence, who can change it, no control", () => {
  lang("fr");
  const markup = html(ready({ canEdit: false }));
  expect(markup).not.toMatch(/<(button|input)\b/);
  expect(visible(markup)).toContain(t("budget.readOnly"));
  expect(visible(markup)).toContain("Plafond de dépense");
});

test("BUDGET-04 the cap in force is said when it differs from the setting, in plain words", () => {
  lang("en");
  // A team's raise waits on the operator: the lower cap still holds.
  expect(visible(html(ready({ defaultCapCents: 30000, organizationCapCents: 20000 })))).toContain(
    t("budget.pending", { amount: "€200" }),
  );
  // An operator's higher cap.
  expect(visible(html(ready({ defaultCapCents: 20000, organizationCapCents: 50000 })))).toContain(
    t("budget.inForce", { amount: "€500" }),
  );
  // No cap yet: nothing counts against it.
  expect(visible(html(ready({ organizationCapCents: null })))).toContain(t("budget.notYet"));
  // The same amount: one sentence, nothing more said.
  const same = visible(html(ready()));
  expect(same).not.toContain(t("budget.notYet"));
  expect(same).not.toContain(t("budget.inForce", { amount: "€200" }));
});

test("BUDGET-12 on your own there is no operator: a lower cap in force is yours to raise by saving", () => {
  const below = ready({ defaultCapCents: 30000, organizationCapCents: 5000 });
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const solo = visible(html(below, "", true));
    expect(solo).toContain(text(t("budget.soloPending", { amount: fmt.eur(50) })));
    expect(solo).not.toMatch(/operator|opérateur/i);
  }
});

test("BUDGET-13 a cap the operator switched off, or bound to no project, is said not to apply", () => {
  for (const [state, why] of [
    ["disabled", /switched off|désactivé/],
    ["unbound", /no project|aucun projet/],
  ] as const)
    for (const locale of ["en", "fr"] as const) {
      lang(locale);
      // Over or under the setting, the sentence never says an amount applies: no paid work starts.
      for (const organizationCapCents of [20000, 50000, 5000]) {
        const markup = html(ready({ organizationCapState: state, organizationCapCents }), "", true);
        const seen = visible(markup);
        expect(seen, `${state} ${locale}`).toMatch(
          locale === "en"
            ? /It is not applied for now: no paid work can start\./
            : /Il n’est pas appliqué pour l’instant : aucun travail payant ne peut démarrer\./,
        );
        expect(seen).not.toMatch(/applies|\best appliqué|reste appliqué/);
        // Why, with the amount, waits behind Details.
        const details = markup.match(/<details\b[\s\S]*?<\/details>/)?.[0] ?? "";
        expect(details).toMatch(why);
        expect(details).toContain(String(organizationCapCents));
      }
    }
  // In force, the sentence is the one it was.
  lang("en");
  expect(visible(html(ready({ organizationCapState: "in_force" })))).not.toMatch(/not applied/);
});

test("BUDGET-05 the technical numbers and the right's name wait behind a closed Details", () => {
  lang("en");
  const markup = html(ready({ defaultCapCents: 30000, organizationCapCents: 20000 }));
  expect(markup).toContain(`<details><summary>${t("budget.details")}</summary>`);
  const details = markup.match(/<details\b[\s\S]*?<\/details>/)?.[0] ?? "";
  expect(details).toContain("can_reconcile_budget");
  expect(details).toContain("30000");
  expect(details).toContain("20000");
  expect(visible(markup)).not.toContain("can_reconcile_budget");
  expect(visible(markup)).not.toContain("30000");
});

test("BUDGET-06 loading, refused and unavailable each say so in words", () => {
  lang("fr");
  expect(text(html({ state: "loading" }))).toContain(t("budget.loading"));
  expect(text(html({ state: "refused" }))).toContain(t("budget.refused"));
  const unavailable = html({ state: "unavailable" });
  expect(unavailable).toContain('role="alert"');
  expect(text(unavailable)).toContain(t("budget.unavailable"));
});

test("BUDGET-07 a refusal is a plain sentence, never a code", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    for (const [code, key] of [
      ["CAP_BELOW_COMMITTED", "budget.belowCommitted"],
      ["CAPACITY_BUSY", "budget.busy"],
      ["FORBIDDEN", "budget.readOnly"],
      ["VALIDATION_ERROR", "budget.invalid"],
    ] as const) {
      const notice = budgetNotice(new ApiError(409, code, "server text"));
      expect(notice, code).toBe(t(key));
      expect(notice).not.toContain(code);
    }
    // Busy may last (a past cost nobody can settle alone): no promise of a quick retry.
    expect(t("budget.busy")).not.toMatch(/moment|instant|try again|réessayez/i);
  }
  expect(budgetNotice(new Error("boom"))).toBe(t("error.UNAVAILABLE"));
});

test("BUDGET-08 euros as typed, a comma or a point, become whole cents; anything else is no amount", () => {
  expect(centsOf("250")).toBe(25000);
  expect(centsOf(" 250,5 ")).toBe(25050);
  expect(centsOf("250.50")).toBe(25050);
  expect(centsOf("0")).toBe(0);
  for (const typed of ["", " ", "-1", "1e3", "12,345", "1 000", "abc", "12345678"])
    expect(centsOf(typed), typed).toBeNull();
});

test("BUDGET-09 a change sends cents, shows the server's answer, and a refusal reads the cap again", async () => {
  lang("en");
  let state: BudgetState = { load: ready(), draft: "200", notice: "" };
  const saved: number[] = [];
  let refuse: unknown;
  const client: BudgetClient = {
    read: async () => cap({ defaultCapCents: 20000 }),
    save: async (cents) => {
      saved.push(cents);
      if (refuse) throw refuse;
      return cap({ defaultCapCents: cents, organizationCapCents: cents });
    },
  };
  const failures: unknown[] = [];
  const on = budgetActions({
    client,
    signal: new AbortController().signal,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    onFailure: (cause) => failures.push(cause),
  });
  on.type("400,50");
  await on.save();
  expect(saved).toEqual([40050]);
  expect(state.load).toEqual(ready({ defaultCapCents: 40050, organizationCapCents: 40050 }));
  expect(state.notice).toBe(t("budget.saved"));
  // Not an amount: said here, and the server is not asked.
  on.type("beaucoup");
  await on.save();
  expect(saved).toEqual([40050]);
  expect(state.notice).toBe(t("budget.invalid"));
  // Refused: the reason in words, and the cap as the server now has it.
  refuse = new ApiError(409, "CAP_BELOW_COMMITTED", "x");
  on.type("1");
  await on.save();
  expect(state.notice).toBe(t("budget.belowCommitted"));
  expect(state.load).toEqual(ready({ defaultCapCents: 20000 }));
  // A lost session leaves, as on every project screen.
  refuse = new ApiError(401, "UNAUTHENTICATED", "x");
  await on.save();
  expect(failures).toEqual([refuse]);
});

test("BUDGET-11 Settings lists Budget in the project group: editable for the manager, read-only otherwise", () => {
  const groups = readFileSync(new URL("../src/settings-groups.tsx", import.meta.url), "utf8");
  const projectGroup = groups.slice(groups.indexOf('id: "project"'));
  expect(projectGroup.indexOf("budgetPane(project.id, onFailure, solo)")).toBeGreaterThan(
    projectGroup.indexOf('id: "harness"'),
  );
  lang("en");
  const layer = (canEdit: boolean) =>
    renderToStaticMarkup(
      <SettingsLayer
        groups={[
          {
            id: "project",
            label: t("settings.group.project"),
            panes: [
              {
                ...budgetPane("00000000-0000-4000-8000-000000000001", () => {}, false),
                content: (
                  <BudgetView
                    load={ready({ canEdit })}
                    draft="200"
                    notice=""
                    onType={() => {}}
                    onSave={() => {}}
                  />
                ),
              },
            ],
          },
        ]}
        onBack={() => {}}
      />,
    );
  const manager = layer(true);
  expect(manager).toContain('id="pane-budget"');
  expect(manager).toMatch(/<input\b[^>]*id="budget-field"/);
  const member = layer(false);
  expect(member).toContain('id="pane-budget"');
  expect(member).not.toMatch(/<input\b/);
  expect(text(member)).toContain(t("budget.readOnly"));
});

test("BUDGET-10 registers as one Settings section, for the whole organisation", () => {
  lang("en");
  const pane = budgetPane("00000000-0000-4000-8000-000000000001", () => {}, false);
  expect(pane).toMatchObject({
    id: "budget",
    icon: "usage",
    label: t("budget.title"),
    lede: t("budget.lede"),
  });
});
