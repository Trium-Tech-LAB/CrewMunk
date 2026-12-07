import { afterEach, expect, test, vi } from "vitest";
import type { Locale } from "../src/i18n";
import { suggestRequestChannel } from "../src/workflow-triage";
import { nextPlanTask, templatePlan } from "../src/workflow-values";
import { detail, plan } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const screen = {
  kind: "verified_screen",
  route: "/",
  sourceSha: "a".repeat(40),
  sha256: "b".repeat(64),
} as const;
const context = {
  title: "Corriger un bug",
  content: { objective: "", result: "" },
  target: detail.target,
};

test("triage evidence and plan defaults are French in French, unchanged", () => {
  lang("fr");
  expect(suggestRequestChannel(context)).toMatchObject({ evidence: "Indice « corriger un bug »." });
  expect(suggestRequestChannel({ ...context, title: "Autre", target: screen })).toMatchObject({
    evidence: "Un écran est rattaché.",
  });
  expect(nextPlanTask(plan.tasks).title).toBe("Tâche 1");
  expect(templatePlan(detail).tasks[0]).toMatchObject({
    key: "verification-locale",
    title: "Vérifier la recette locale",
    deliverable: "Reçu explicitement marqué simulation",
  });
});

test("an English reader gets English triage evidence and plan defaults", () => {
  lang("en");
  expect(suggestRequestChannel(context)).toMatchObject({
    evidence: "Signal: “corriger un bug”.",
  });
  expect(suggestRequestChannel({ ...context, title: "Other", target: screen })).toMatchObject({
    evidence: "A screen is attached.",
  });
  expect(nextPlanTask([...plan.tasks, { ...plan.tasks[0], key: "task-1" }]).title).toBe("Task 2");
  expect(templatePlan(detail).tasks[0]).toMatchObject({
    key: "verification-locale",
    title: "Check the local acceptance run",
    deliverable: "Receipt explicitly marked as a simulation",
  });
});
