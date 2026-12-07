// P4 S6: every Work card leads with one plain sentence and one primary action; identifiers,
// digests and times wait in a closed « Détails » disclosure.
import type { E3RequestDto, GitBuild } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, fmt, t } from "../src/i18n";
import { ProjectGitBuilds } from "../src/project-git-builds";
import { WorkflowRunPanel } from "../src/workflow-presentation";
import { detail, plan, preview, projectId, run, time } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const done = async () => {};
const decode = (html: string) =>
  html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** Each card: what is shown before its disclosure, what waits inside it, and its parts. */
function cards(html: string) {
  return html
    .split('<section class="work-card"')
    .slice(1)
    .map((card) => {
      const [shown = "", hidden = ""] = card.split('<details class="decision-proof">');
      return {
        shown: decode(shown),
        hidden: decode(hidden),
        lead: decode(/<p class="decision-lead">(.*?)<\/p>/.exec(card)?.[1] ?? "").replace(
          /<[^>]+>/g,
          "",
        ),
        primary: (shown.match(/class="button primary"/g) ?? []).length,
        summary: /<summary[^>]*>(.*?)<\/summary>/.exec(hidden)?.[1],
      };
    });
}

const build = (status: GitBuild["status"], sha: string, extra: Partial<GitBuild> = {}) =>
  ({
    id: `${sha.slice(0, 8)}-0000-4000-8000-000000000000`,
    status,
    sha: sha.repeat(40).slice(0, 40),
    createdAt: time,
    reason: null,
    exitCode: null,
    correctionRequestId: null,
    ...extra,
  }) as GitBuild;
const builds = [
  build("ready", "a"),
  build("failed", "b", { reason: "command_failed", exitCode: 2 } as Partial<GitBuild>),
  build("running", "c"),
];

for (const locale of ["en", "fr"] as const) {
  test(`each testable version leads with its sentence and keeps the commit and time in Details (${locale})`, () => {
    lang(locale);
    const html = renderToStaticMarkup(
      <ProjectGitBuilds
        projectId={projectId}
        canSubmit
        onCorrect={() => {}}
        onOpenRequest={() => {}}
        initialBuilds={{ canBuild: true, builds }}
      />,
    );
    const shown = cards(html);
    expect(shown).toHaveLength(3);
    for (const [index, card] of shown.entries()) {
      const item = builds[index] as GitBuild;
      expect(card.lead).toBe(t(`builds.lead.${item.status}`));
      expect(card.summary).toBe(t("work.details"));
      expect(card.shown).not.toContain(item.sha.slice(0, 12));
      expect(card.shown).not.toContain(fmt.dateTime(Date.parse(time)));
      expect(card.hidden).toContain(item.sha);
      expect(card.hidden).toContain(`dateTime="${time}"`);
      expect(card.primary).toBe(item.status === "running" ? 0 : 1);
    }
    expect(shown[0]?.shown).toContain(t("builds.try"));
    expect(shown[1]?.shown).toContain(t("builds.createCorrection"));
  });

  test(`each task and run card leads with a sentence and keeps ids and times in Details (${locale})`, () => {
    lang(locale);
    const request: E3RequestDto = {
      ...detail,
      state: "running",
      approvalBasisHash: preview.sha256,
      plan: { revision: 1, sha256: preview.sha256, author: detail.author, payload: plan },
      taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
      runs: [
        { ...run, state: "running", startedAt: time },
        {
          ...run,
          id: "77777777-7777-4777-8777-777777777777",
          state: "simulated",
          startedAt: time,
          finishedAt: time,
          receipt: { planHash: "d".repeat(64), artifactHash: "e".repeat(64) },
        },
      ] as E3RequestDto["runs"],
    };
    const html = renderToStaticMarkup(
      <WorkflowRunPanel detail={request} busy={false} canCancel onAdmit={done} onCancel={done} />,
    );
    const [task, running, simulated, ...rest] = cards(html);
    expect(rest).toEqual([]);
    const title = plan.tasks[0]?.title ?? "";
    expect(task?.lead).toBe(t("runs.task.ready", { task: title }));
    expect(task?.primary).toBe(1);
    expect(running?.lead).toBe(t("runs.lead.running", { task: title }));
    expect(simulated?.lead).toBe(t("runs.lead.simulated", { task: title }));
    for (const card of [running, simulated]) {
      expect(card?.summary).toBe(t("work.details"));
      expect(card?.shown).not.toContain(run.id);
      expect(card?.shown).not.toContain("dateTime=");
      expect(card?.hidden).toContain(`dateTime="${time}"`);
    }
    expect(running?.hidden).toContain(run.id);
    // UI-FLOW U3: a quiet « Annuler » whose accessible name says which task stops.
    expect(running?.shown).toContain(
      `aria-label="${t("presentation.cancelTask", { task: title })}">${t("presentation.cancelRun")}</button>`,
    );
    // The receipt's digests are proof: behind Details too.
    expect(simulated?.shown).not.toContain("d".repeat(12));
    expect(simulated?.hidden).toContain("d".repeat(64));
  });

  test(`D33 a Production run below max says so before Details, and its effort waits inside (${locale})`, () => {
    lang(locale);
    const pilot = {
      mode: "e4-go-pilot",
      model: "deepseek-v4.1-flash",
      effort: "low",
      phase: "production",
      qualified: true,
    };
    const request: E3RequestDto = {
      ...detail,
      state: "running",
      approvalBasisHash: preview.sha256,
      plan: { revision: 1, sha256: preview.sha256, author: detail.author, payload: plan },
      taskEligibility: [],
      runs: [
        {
          ...run,
          id: "a1111111-1111-4111-8111-111111111111",
          state: "running",
          startedAt: time,
          profile: pilot,
        },
        {
          ...run,
          id: "a2222222-2222-4222-8222-222222222222",
          state: "running",
          startedAt: time,
          profile: { ...pilot, phase: "mvp" },
        },
        {
          ...run,
          id: "a3333333-3333-4333-8333-333333333333",
          state: "running",
          startedAt: time,
          profile: { ...pilot, effort: "max" },
        },
        {
          ...run,
          id: "a4444444-4444-4444-8444-444444444444",
          state: "running",
          startedAt: time,
          profile: { ...pilot, qualified: false },
        },
        { ...run, id: "a5555555-5555-4555-8555-555555555555", state: "running", startedAt: time },
      ] as E3RequestDto["runs"],
    };
    const html = renderToStaticMarkup(
      <WorkflowRunPanel detail={request} busy={false} canCancel onAdmit={done} onCancel={done} />,
    );
    const [below, mvp, max, unqualified, bare, ...rest] = cards(html);
    expect(rest).toEqual([]);
    // Usage's words as a sentence: capitalised, so match from the second letter.
    const label = t("usage.profile.belowMax").slice(1);
    expect(below?.shown).toContain(label);
    // The effort and model are proof: inside Details, with the same words Usage uses.
    expect(below?.hidden).toContain(t("usage.effort.low"));
    expect(below?.hidden).toContain("deepseek-v4.1-flash");
    expect(below?.shown).not.toContain("deepseek-v4.1-flash");
    for (const card of [mvp, max, unqualified, bare]) expect(card?.shown).not.toContain(label);
    expect(max?.hidden).toContain(t("usage.effort.max"));
    expect(unqualified?.hidden).toContain(t("usage.profile.unqualified"));
    expect(bare?.hidden).not.toContain(t("work.fact.profile"));
  });

  test(`a task the server allows but this view cannot admit yet does not say it is ready (${locale})`, () => {
    lang(locale);
    const request: E3RequestDto = {
      ...detail,
      approvalBasisHash: null,
      plan: { revision: 1, sha256: preview.sha256, author: detail.author, payload: plan },
      taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
      runs: [],
    };
    const render = (busy: boolean, admission: E3RequestDto) =>
      cards(
        renderToStaticMarkup(
          <WorkflowRunPanel
            detail={admission}
            busy={busy}
            canCancel
            onAdmit={done}
            onCancel={done}
          />,
        ),
      )[0];
    const title = plan.tasks[0]?.title ?? "";
    // No approved basis yet: the button is disabled, so the sentence says so and nothing leads.
    const blocked = render(false, request);
    expect(blocked?.lead).toBe(t("runs.task.blocked", { task: title }));
    expect(blocked?.primary).toBe(0);
    // A read in progress only disables the button for a moment: the card stays ready.
    const reading = render(true, { ...request, approvalBasisHash: preview.sha256 });
    expect(reading?.lead).toBe(t("runs.task.ready", { task: title }));
  });
}
