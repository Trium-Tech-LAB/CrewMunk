import type { E3RequestDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { WorkflowDecisionPanel } from "../src/workflow-decision-panel";
import { detail, plan, preview, rule, time, user } from "./workflow-fixtures";

const onAction = async () => undefined;
const reviewer = { id: "reviewer-b", name: "Identité B", email: "b@example.test" };
const members = [user, reviewer].map((person) => ({
  user: person,
  roles: [],
  capabilities: ["project.read"] as const,
}));
const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const locales = ["en", "fr"] as const;
function render(value: E3RequestDto = detail, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    <WorkflowDecisionPanel
      detail={value}
      members={members.map((x) => ({ ...x, capabilities: [...x.capabilities] }))}
      busy={false}
      onAction={onAction}
      {...extra}
    />,
  );
}
/** The attributes of the button named `name`. */
function button(html: string, name: string) {
  const found = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(
    (x) =>
      x[2]
        ?.replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, "")
        .replace(/<[^>]+>/g, "") === name,
  );
  expect(found, `button ${name}`).toBeDefined();
  return found?.[1] ?? "";
}
const decided = (choice: "approve" | "reject", invalidated = false, actor = user) => ({
  id: `${actor.id}-${choice}-${invalidated}`,
  actor,
  choice,
  comment: "",
  basisHash: preview.sha256,
  createdAt: time,
  invalidated,
});

test("the French plan card keeps today's action names and region names", () => {
  lang("fr");
  const html = render({
    ...detail,
    approvalBasisHash: preview.sha256,
    currentDecisionEligibility: { canDecide: true, reason: null },
  });
  expect(html).toContain('aria-label="Décision sur le plan"');
  expect(html).toContain('aria-label="Décisions de la demande"');
  button(html, "Approuver le plan");
  button(html, "Refuser le plan");
  button(html, "Ajouter un commentaire");
});

const open: E3RequestDto = {
  ...detail,
  plan: { revision: 3, sha256: preview.sha256, author: user, payload: plan },
  approvalBasisHash: preview.sha256,
  decisionRule: {
    revision: 2,
    rule: { ...rule, mode: "two_distinct", reviewerIds: [user.id, reviewer.id] },
  },
  currentDecisionEligibility: { canDecide: true, reason: null },
  decision: { status: "pending", waitingOn: "reviewers", resolutionOwnerId: null },
};

for (const locale of locales) {
  test(`one plain sentence, the next step as a sentence, one primary action (${locale})`, () => {
    lang(locale);
    const html = render(open, { identityId: user.id });
    expect(html).toContain(t("plan.lead.decide", { version: "3" }));
    expect(html).toContain(t("plan.next.you"));
    expect(button(html, t("plan.approve"))).toContain('class="button primary"');
    expect(button(html, t("plan.reject"))).toContain('class="button secondary"');
    // The optional comment opens on demand; no empty box on top.
    // UI-FLOW U3: the card comes first; the question forms follow it.
    const start = html.indexOf("decision-card");
    const card = html.slice(start, html.indexOf("</section>", start));
    expect(card).not.toContain("<textarea");
    expect(button(html, t("card.addComment"))).not.toContain("disabled");
    // The version stays visible next to the pill.
    expect(html).toContain(t("card.versionShort", { version: "3" }));
    // The reader's own row speaks to them.
    expect(html).toContain(t("plan.person.youWaiting"));
    expect(html).not.toContain(t("plan.person.waiting", { name: user.name }));
  });

  test(`each designated person shows once, decided or not (${locale})`, () => {
    lang(locale);
    const html = render(
      { ...open, decisions: [decided("approve", false, reviewer)] },
      {
        identityId: "someone-else",
      },
    );
    expect(html).toContain(t("plan.person.approved", { name: reviewer.name }));
    expect(html).toContain(t("plan.person.waiting", { name: user.name }));
    expect(html.match(new RegExp(reviewer.name, "g"))).toHaveLength(1);
    expect(html).toContain(t("plan.next.you"));
  });

  test(`the technical proof sits in a closed disclosure with a short, copyable digest (${locale})`, () => {
    lang(locale);
    const html = render(open);
    const proof = html.slice(html.indexOf('<details class="decision-proof">'));
    expect(proof).toMatch(/^<details class="decision-proof"><summary aria-label="[^"]+">/);
    expect(proof).toContain(t("card.proof"));
    expect(proof).toContain(`<span aria-hidden="true">${preview.sha256.slice(0, 12)}</span>`);
    expect(proof).toContain(`<span class="sr-only">${preview.sha256}</span>`);
    expect(proof).toContain(`aria-label="${t("card.copyValue", { term: t("plan.basis") })}"`);
    expect(proof).toContain(t("plan.rule", { revision: 2, mode: t("rule.mode.two_distinct") }));
  });

  test(`D33-PLAN-01 the effort the plan's phase picks sits in the proof (${locale})`, () => {
    lang(locale);
    const proofOf = (phase?: "mvp" | "production" | null) => {
      const html = render({
        ...open,
        plan: open.plan && { ...open.plan, ...(phase !== undefined && { phase }) },
      });
      return html.slice(html.indexOf('<details class="decision-proof">'));
    };
    for (const phase of ["mvp", "production"] as const) {
      expect(proofOf(phase)).toContain(t("plan.fact.effort"));
      expect(proofOf(phase)).toContain(t(`plan.effort.${phase}`));
    }
    // A revision written before D33 runs as MVP (resolvePhaseProfile), so it shows MVP's effort.
    expect(proofOf(null)).toContain(t("plan.effort.mvp"));
    // An older server sends no phase at all: no effort is claimed.
    expect(proofOf(undefined)).not.toContain(t("plan.fact.effort"));
  });

  test(`server eligibility alone enables the decision (${locale})`, () => {
    lang(locale);
    const html = render({ ...open, eligibility: { ...detail.eligibility, canManage: false } });
    expect(button(html, t("plan.approve"))).not.toContain("disabled");
  });

  test(`a reader the server does not let decide sees no vote, only why (${locale})`, () => {
    lang(locale);
    const html = render({
      ...open,
      currentDecisionEligibility: { canDecide: false, reason: "OWN_PLAN" },
    });
    expect(html).not.toContain('value="approve"');
    expect(html).not.toContain('value="reject"');
    expect(html).toContain(`<p class="hint">${t("decision.reason.OWN_PLAN")}</p>`);
  });

  test(`a vote locked while the reader may decide stays focusable and quiet (${locale})`, () => {
    lang(locale);
    // The server lets the reader decide, but no exact plan digest is there to approve yet.
    const approve = button(render({ ...open, approvalBasisHash: null }), t("plan.approve"));
    expect(approve).toContain('aria-disabled="true"');
    expect(approve).not.toMatch(/\sdisabled=""/);
    expect(approve).toContain('class="button secondary"');
  });

  test(`a refused plan reads as refused, never as approved (${locale})`, () => {
    lang(locale);
    const html = render({
      ...open,
      decisions: [decided("reject", false, reviewer)],
      currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
      decision: { status: "rejected", waitingOn: "none", resolutionOwnerId: null },
    });
    expect(html).toContain(t("outcome.refused"));
    expect(html).toContain(t("plan.lead.refused", { version: "3", names: reviewer.name }));
    expect(html).toContain(t("plan.next.refused"));
    expect(html).not.toContain(t("outcome.approved"));
    expect(html).not.toContain(`value="approve"`);
  });

  test(`after deciding, the card says what you did and offers no second vote (${locale})`, () => {
    lang(locale);
    const html = render(
      {
        ...open,
        decisions: [decided("reject")],
        currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
      },
      { identityId: user.id },
    );
    expect(html).toContain(t("plan.lead.youRefused", { version: "3" }));
    expect(html).toContain(t("plan.next.waitingFor", { names: reviewer.name }));
    expect(html).not.toContain(`value="approve"`);
  });

  test(`unknown and stale outcomes are first-class (${locale})`, () => {
    lang(locale);
    const unknown = render(open, { commandOutcome: "unknown" });
    expect(unknown).toContain(t("outcome.unknown"));
    expect(unknown).toContain(t("plan.lead.unknown"));
    // A vote that may already count is not pushed as the obvious next click.
    expect(button(unknown, t("plan.approve"))).toContain('class="button secondary"');
    const stale = render({
      ...open,
      decisions: [decided("approve", true)],
      currentDecisionEligibility: { canDecide: false, reason: "STALE_CONTEXT" },
    });
    expect(stale).toContain(t("outcome.stale"));
    expect(stale).toContain(t("plan.lead.stale", { version: "3" }));
    expect(stale).toContain(t("plan.earlier", { count: 1 }));
    expect(stale).toContain(t("plan.person.hadApproved", { name: user.name }));
    expect(stale).toContain(
      t("plan.person.earlierVersion", { version: preview.sha256.slice(0, 7) }),
    );
  });

  test(`a missing reviewer is named by the server's wait, never guessed (${locale})`, () => {
    lang(locale);
    const html = render(
      {
        ...open,
        currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
        decision: { status: "pending", waitingOn: "manager_grant", resolutionOwnerId: user.id },
      },
      {},
    );
    expect(html).toContain(t("plan.next.grant", { name: user.name }));
  });
}

// UI-FLOW U4 (§2.2): questions show only when one exists; otherwise a quiet « Poser une question ».
test("without a question there is no questions heading, hint or empty line", () => {
  for (const locale of locales) {
    lang(locale);
    const html = render(open);
    expect(html).not.toContain(`<h3>${t("questions.title")}</h3>`);
    expect(html).toContain(`<summary>${t("question.ask")}</summary>`);
  }
  lang("fr");
  expect(render(open)).not.toMatch(/Aucune question|Une réponse ne vaut pas approbation/);
});

test("a question is reserved to its eligible recipient", () => {
  lang("fr");
  const question = {
    id: preview.id,
    revision: 1,
    text: "Critère à préciser",
    recipient: user,
    blocking: true,
    taskKeys: ["change"],
    contextHash: preview.sha256,
    answer: null,
    answerEligibility: { canAnswer: false, reason: "NOT_ASSIGNED" as const },
  };
  const html = render({ ...detail, questions: [question] });
  expect(button(html, "Répondre à la question")).toContain("disabled");
  expect(html).toContain("Critère à préciser");
});

test("a current answer is never a plan approval", () => {
  lang("en");
  const html = render({
    ...detail,
    questions: [
      {
        id: preview.id,
        revision: 1,
        text: "Question",
        recipient: user,
        blocking: true,
        taskKeys: [],
        contextHash: preview.sha256,
        answer: {
          actor: user,
          text: "Réponse retenue",
          contextHash: preview.sha256,
          createdAt: time,
          invalidated: false,
        },
        answerEligibility: { canAnswer: false, reason: "ALREADY_ANSWERED" },
      },
    ],
  });
  expect(html).toContain("Réponse retenue");
  expect(html).not.toContain('value="approve"');
});

test("without workflow management no rule editor is active", () => {
  lang("fr");
  const html = render({ ...detail, eligibility: { ...detail.eligibility, canManage: false } });
  expect(html).not.toContain('aria-label="Règle de validation"');
});

// D16 (core): the plan author's rule never governs their plan; the card says so in plain words.
for (const locale of locales) {
  test(`D16: a refusal superseded by a rule stays a refusal, with that rule (${locale})`, () => {
    lang(locale);
    const html = render({
      ...open,
      decisions: [
        {
          ...decided("reject", true),
          comment: "Pas ce plan",
          supersededByRule: { revision: 2, actor: reviewer, createdAt: time },
        },
      ],
    });
    expect(html).toContain(t("plan.person.hadRefused", { name: user.name }));
    expect(html).toContain("Pas ce plan");
    expect(html).toContain(t("decision.supersededBy", { revision: 2, name: reviewer.name }));
  });

  test(`D16: a rule set by the plan author is set aside and says who sets another (${locale})`, () => {
    lang(locale);
    const html = render({
      ...open,
      decisionRule: null,
      approvalBasisHash: null,
      decision: {
        status: "none",
        waitingOn: "workflow_manager",
        resolutionOwnerId: reviewer.id,
        ruleSetByAuthor: true,
      },
      currentDecisionEligibility: { canDecide: false, reason: "RULE_SET_BY_AUTHOR" },
    });
    expect(html).toContain(
      `<h4 class="decision-lead">${t("decision.ruleSetByAuthor", { name: user.name })}</h4>`,
    );
    expect(html).toContain(t("plan.next.otherRule", { name: reviewer.name }));
    // Someone else acts: no vote, and no second reason repeating the lead.
    expect(html).not.toContain('value="approve"');
    expect(html).not.toContain(t("decision.reason.RULE_SET_BY_AUTHOR"));
    expect(html).not.toContain(t("plan.noRule"));
  });

  test(`D16: when only the plan author manages, another member must get the right (${locale})`, () => {
    lang(locale);
    const html = render({
      ...open,
      decisionRule: null,
      decision: { status: "none", waitingOn: "other_manager_grant", resolutionOwnerId: user.id },
      currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
    });
    expect(html).toContain(
      `<h4 class="decision-lead">${t("decision.wait.other_manager_grant", {
        manageRight: t("capability.project.manage_workflow"),
      })}</h4>`,
    );
    expect(html).not.toContain('value="approve"');
    expect(html).toContain(t("plan.next.otherManagerGrant", { name: user.name }));
    expect(html).not.toContain(t("plan.next.grant", { name: user.name }));
  });
}

test("D16: the core's English copy is shown word for word", () => {
  lang("en");
  const grant = render({
    ...open,
    decisionRule: null,
    decision: { status: "none", waitingOn: "other_manager_grant", resolutionOwnerId: user.id },
    currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
  });
  expect(grant).toContain(
    "Only the plan author manages this workflow. Grant the “Manage plans and their mandates” right to another member so they can set the decision rule.",
  );
  expect(grant).toContain(`${user.name}, the access administrator, grants this right.`);
  expect(grant).not.toContain("Next step");
  const set = render({
    ...open,
    decisionRule: null,
    approvalBasisHash: null,
    decision: {
      status: "none",
      waitingOn: "workflow_manager",
      resolutionOwnerId: reviewer.id,
      ruleSetByAuthor: true,
    },
    currentDecisionEligibility: { canDecide: false, reason: "RULE_SET_BY_AUTHOR" },
  });
  expect(set).toContain(
    `The rule set by ${user.name} cannot decide their own plan. Another workflow manager must set it.`,
  );
});

test("no S5 string shows a raw capability id", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = render({
      ...open,
      decisionRule: null,
      decision: { status: "none", waitingOn: "other_manager_grant", resolutionOwnerId: user.id },
      currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
    });
    expect(html).not.toMatch(/project\.[a-z_]+/);
  }
});

// D17: a solo instance's owner decides alone; the card and its history say "solo decision".
const deciders = [user, reviewer].map((person) => ({
  user: person,
  roles: [],
  capabilities: ["project.read", "project.review_plans"],
}));
const solo: E3RequestDto = {
  ...open,
  decisionRule: { revision: 1, rule: { ...rule, mode: "named", reviewerIds: [user.id] } },
  decision: { status: "pending", waitingOn: "reviewers", resolutionOwnerId: null, solo: true },
};
for (const locale of locales) {
  test(`D17: a solo decision is labelled, and the owner decides with one action (${locale})`, () => {
    lang(locale);
    const html = render(solo, { identityId: user.id, members: deciders });
    expect(html).toMatch(
      new RegExp(`<div class="decision-card-head">.*${t("solo.decision")}.*</div><h4`),
    );
    expect(html).toContain(`<h4 class="decision-lead">${t("plan.lead.decide", { version: "3" })}`);
    expect(html).toContain(t("plan.next.you"));
    expect(button(html, t("plan.approve"))).toContain('class="button primary"');
    // Behind the details: why the owner's own rule decides.
    expect(html).toContain(t("solo.decisionDetail"));
    // The owner can name themself in the rule.
    expect(html).toContain(`<option value="${user.id}" selected="">${user.name}</option>`);
  });

  test(`D17: without a rule, the owner is asked to name themself (${locale})`, () => {
    lang(locale);
    const html = render(
      {
        ...solo,
        decisionRule: null,
        approvalBasisHash: null,
        currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
        decision: {
          status: "none",
          waitingOn: "workflow_manager",
          resolutionOwnerId: user.id,
          solo: true,
        },
      },
      { identityId: user.id },
    );
    expect(html).toContain(t("solo.next.defineRule"));
    expect(html).not.toContain(t("plan.next.rule", { name: user.name }));
  });

  test(`D17: an earlier vote on a solo decision keeps its label (${locale})`, () => {
    lang(locale);
    const html = render({ ...open, decisions: [{ ...decided("approve", true), solo: true }] });
    expect(html).toContain(
      `${t("plan.person.hadApproved", { name: user.name })} · ${t("solo.decision")}`,
    );
  });

  test(`D17: the solo rule form does not say that no solo mode is enabled (${locale})`, () => {
    lang(locale);
    const html = render(solo, { identityId: user.id, members: deciders });
    expect(html).toContain(t("solo.ruleHint"));
    expect(html).not.toContain(t("rule.hint"));
  });
}

test("D16 is unchanged in team mode: the rule form keeps its independence hint", () => {
  for (const locale of locales) {
    lang(locale);
    const html = render(open, { identityId: user.id, members: deciders });
    expect(html).toContain(t("rule.hint"));
    expect(html).not.toContain(t("solo.ruleHint"));
  }
});

test("D16 is unchanged in team mode: no solo label and the author stays excluded", () => {
  lang("fr");
  const html = render(open, { identityId: user.id, members: deciders });
  expect(html).not.toContain("Décision solo");
  expect(html).toContain(t("rule.authorExcluded", { name: user.name }));
});

// UI-FLOW U3 (§2.1 rule 3, DIRECTION §10): the decision card shows the plan it decides, first.
for (const locale of locales)
  test(`the plan card lists the tasks it decides, criteria behind Details, first (${locale})`, () => {
    lang(locale);
    const [task] = plan.tasks;
    const html = render(open, { identityId: user.id });
    const card = html.slice(html.indexOf(`aria-label="${t("plan.label")}"`));
    const tasks = card.slice(card.indexOf('<ol class="decision-tasks"'));
    expect(tasks).toMatch(/^<ol class="decision-tasks" aria-label="[^"]+"><li><strong>Modifier</);
    expect(tasks).toContain(task?.deliverable);
    const criteria = tasks.slice(tasks.indexOf("<details"), tasks.indexOf("</details>"));
    expect(criteria).toContain(task?.criteria[0]);
    // The card comes first; the full scope of an approval waits in its Details.
    expect(html.indexOf("decision-card")).toBeLessThan(html.indexOf(t("question.ask")));
    expect(html).toContain(t("plan.scope"));
    expect(card).toContain(t("plan.scopeDetail"));
  });

for (const locale of locales)
  test(`the card alone stands in Requests for the step it is (${locale})`, () => {
    lang(locale);
    const html = render(open, { identityId: user.id, cardOnly: true });
    expect(html).toMatch(/^<section class="workflow-section decision-card"/);
    expect(html).not.toContain(t("questions.label"));
    expect(html).not.toContain(t("rule.define"));
    button(html, t("plan.approve"));
  });

// COLLAB23 review: where people vote, the card says Iris drafted the plan, beside a solo label.
for (const locale of locales) {
  test(`COLLAB23: the decision card names Iris as the plan's drafter (${locale})`, () => {
    lang(locale);
    const drafted = (value: E3RequestDto) =>
      ({ ...value, plan: { ...value.plan, draftedBy: "iris" } }) as E3RequestDto;
    const head = (html: string) => html.slice(html.indexOf('<div class="decision-card-head">'));
    expect(head(render(drafted(open))), locale).toMatch(
      new RegExp(`^<div class="decision-card-head">.*${t("planEditor.draftedByIris")}.*</div><h4`),
    );
    const both = head(render(drafted(solo), { identityId: user.id, members: deciders }));
    expect(both, locale).toContain(t("solo.decision"));
    expect(both, locale).toContain(t("planEditor.draftedByIris"));
    expect(render(open), locale).not.toContain(t("planEditor.draftedByIris"));
  });
}
