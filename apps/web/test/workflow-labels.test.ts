import { E3RequestStateSchema } from "@crewmunk/contracts";
import { expect, test } from "vitest";
import { catalogue } from "../src/i18n";
import {
  blockLabel,
  decisionWaitLabel,
  designationLabel,
  requestStateLabel,
} from "../src/workflow-labels";
// Contract 2.10 (L1-O2, NR-A4): the designation and decision waits name their owner in EN and FR.
test("designation and decision waits follow the document language", () => {
  const read = (lang: string) => {
    Reflect.set(globalThis, "document", { documentElement: { lang } });
    try {
      return [
        designationLabel("section"),
        designationLabel("workflow_manager"),
        decisionWaitLabel("workflow_manager"),
        blockLabel("NO_ELIGIBLE_REVIEWER"),
      ];
    } finally {
      Reflect.deleteProperty(globalThis, "document");
    }
  };
  expect(read("en")).toEqual([
    "Member designated for validation",
    "Responsible for the designation:",
    "Responsible for unblocking the decision:",
    "No eligible reviewer can complete this decision. The person responsible must revise the rule.",
  ]);
  expect(read("fr-FR")[0]).toBe("Membre désigné pour la validation");
});

// UI-FLOW U4 (§2.3, D54): each pill carries the verb of its step; nothing reads « Admis… ».
test("the request states read as the steps of one journey, in French and English", () => {
  const read = (lang: string) => {
    Reflect.set(globalThis, "document", { documentElement: { lang } });
    try {
      return Object.fromEntries(
        E3RequestStateSchema.options.map((state) => [state, requestStateLabel(state)]),
      );
    } finally {
      Reflect.deleteProperty(globalThis, "document");
    }
  };
  expect(read("fr")).toEqual({
    triage: "À qualifier",
    planning: "Plan à écrire",
    awaiting_decision: "À approuver",
    ready: "Prête à lancer",
    queued: "Lancée, en attente",
    running: "En cours",
    simulated: "Terminée (simulation)",
    completed: "Terminée",
    failed: "Échec",
    cancelled: "Annulée",
    uncertain: "Issue inconnue",
  });
  for (const locale of ["fr", "en"] as const) {
    const labels = Object.values(read(locale));
    expect(labels.join(" "), locale).not.toMatch(/Admis|recette|recipe|admit/i);
    expect(new Set(labels).size, locale).toBe(labels.length);
  }
  expect(String(catalogue("en")["block.RUN_ACTIVE"])).not.toMatch(/recipe/i);
  expect(String(catalogue("en")["block.RISK_BLOCKED"])).not.toMatch(/recipe/i);
});
