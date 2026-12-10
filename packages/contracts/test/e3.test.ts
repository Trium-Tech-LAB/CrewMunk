import { describe, expect, it } from "vitest";
import type { z } from "zod";
import * as C from "../src/index.js";
const id = "11111111-1111-4111-8111-111111111111";
const hash = "a".repeat(64);
const direct = {
  kind: "direct",
  title: "Modifier le formulaire",
  objective: "Ajouter un champ",
  result: "Champ visible",
  criteria: ["Accessible au clavier"],
  impacts: "",
  target: { kind: "unqualified" },
};
const schema = (name: string) => {
  const value = (C as unknown as Record<string, z.ZodType>)[name];
  if (!value) throw new Error(`Export E3 absent: ${name}`);
  return value;
};
describe("E3 DTO boundaries", () => {
  it("requires an explicit repository, branch and full commit at Git intake", () => {
    const body = {
      organizationId: id,
      requestKey: id,
      name: "Réservation",
      content: { audience: "", objective: "Réserver", result: "", criteria: [] },
      repository: "Equipe/Reservation",
      branch: "recette/mobile",
      expectedSha: "a".repeat(40),
    };
    expect(C.CreateGitProjectBodySchema.parse(body)).toEqual(body);
    for (const override of [
      { repository: "https://github.com/Equipe/Reservation" },
      { repository: "Equipe/.." },
      { branch: "../main" },
      { branch: "HEAD@{1}" },
      { branch: "test\nmobile" },
      { expectedSha: "123abcd" },
      { origin: { sha: "a".repeat(40) } },
    ])
      expect(C.CreateGitProjectBodySchema.safeParse({ ...body, ...override }).success).toBe(false);
    expect(C.IdeaBriefResponseSchema.parse({ brief: null })).toEqual({ brief: null });
  });
  it("accepts explicit E3 capabilities without treating a business role as permission", () => {
    expect(C.CapabilitySchema.safeParse("project.submit_requests").success).toBe(true);
    expect(C.CapabilitySchema.safeParse("engineering").success).toBe(false);
  });
  it("accepts a direct submission without workshop references", () => {
    expect(
      schema("E3PrepareSubmissionBodySchema").safeParse({ requestKey: id, source: direct }).success,
    ).toBe(true);
  });
  it("preserves every shared brief field in a valid direct request within the byte limit", () => {
    const prefixBytes = new TextEncoder().encode("Public visé : ").length;
    const content = {
      audience: "a".repeat(C.E3Limits.textBytes - prefixBytes),
      objective: "Réserver une salle",
      result: "Le créneau est confirmé",
      criteria: ["Deux membres retrouvent la même réservation"],
    };
    expect(C.IdeaBriefContentSchema.parse(content)).toEqual(content);
    expect(
      C.E3SubmissionSourceSchema.parse(C.ideaSubmissionSource("Réservation", content)),
    ).toEqual({
      kind: "direct",
      title: "Réservation",
      objective: content.objective,
      result: content.result,
      criteria: content.criteria,
      impacts: `Public visé : ${content.audience}`,
      target: { kind: "unqualified" },
    });
    expect(
      C.IdeaBriefContentSchema.safeParse({ ...content, audience: `${content.audience}é` }).success,
    ).toBe(false);
  });
  it("shares a brief containing only the initial need before it is ready to submit", () => {
    const content = { audience: "", objective: "Réserver une salle", result: "", criteria: [] };
    expect(C.IdeaBriefContentSchema.safeParse(content).success).toBe(true);
    expect(C.ReadyIdeaBriefContentSchema.safeParse(content).success).toBe(false);
    expect(C.IdeaBriefContentSchema.safeParse({ ...content, objective: "   " }).success).toBe(
      false,
    );
  });
  it.each([
    { ...direct, url: "https://example.invalid" },
    { ...direct, target: { kind: "build", sha: hash } },
    { ...direct, objective: "bad\0value" },
  ])("refuses unsupported targets, arbitrary URLs and PostgreSQL NUL", (source) => {
    expect(
      schema("E3PrepareSubmissionBodySchema").safeParse({ requestKey: id, source }).success,
    ).toBe(false);
  });
  it("does not confuse an E2 inference key with explicit submission payload", () => {
    expect(
      schema("E3SubmitRequestBodySchema").safeParse({ requestKey: id, previewId: id, sha256: hash })
        .success,
    ).toBe(true);
    expect(
      schema("E3SubmitRequestBodySchema").safeParse({
        requestKey: id,
        previewId: id,
        sha256: hash,
        history: "private",
      }).success,
    ).toBe(false);
  });
  it("verifies canonical screen paths without treating them as URLs or file paths", () => {
    const target = { kind: "verified_screen", sourceSha: "a".repeat(40), sha256: hash };
    for (const route of ["/", "/galerie", "/galerie/photos-2"]) {
      expect(C.E3TargetSchema.safeParse({ ...target, route }).success).toBe(true);
    }
    for (const route of [
      "https://example.invalid/galerie",
      "//galerie",
      "/galerie/",
      "/./galerie",
      "/galerie/../photos",
      "/galerie/%2fphotos",
      "/galerie?x=1",
      "/galerie#photos",
      "/galerie\\photos",
      "/galerie\n",
    ]) {
      expect(C.E3TargetSchema.safeParse({ ...target, route }).success).toBe(false);
    }
  });
  it("requires distinct candidates for a two-person decision", () => {
    const rule = {
      mode: "two_distinct",
      reviewerIds: ["human-a"],
      businessReviewerIds: [],
      technicalReviewerIds: [],
      independent: true,
    };
    expect(schema("E3DecisionRuleSchema").safeParse(rule).success).toBe(false);
    expect(
      schema("E3DecisionRuleSchema").safeParse({ ...rule, reviewerIds: ["human-a", "human-b"] })
        .success,
    ).toBe(true);
  });
  it("rejects duplicate task keys without inventing a valid plan", () => {
    const task = {
      key: "change",
      title: "Changer",
      deliverable: "Reçu simulé",
      criteria: ["Critère"],
      dependencies: [],
    };
    expect(
      schema("E3PlanPayloadSchema").safeParse({ format: "e3-plan-v1", tasks: [task] }).success,
    ).toBe(true);
    expect(
      schema("E3PlanPayloadSchema").safeParse({ format: "e3-plan-v1", tasks: [task, task] })
        .success,
    ).toBe(false);
  });
  it("keeps legacy plan fingerprints and binds exact cents and unknown estimates", () => {
    const task = {
      key: "review",
      title: "Essayer",
      deliverable: "Reçu",
      criteria: ["Relu"],
      dependencies: [],
    };
    const legacy = { format: "e3-plan-v1" as const, tasks: [task] };
    const plan = (budgetEur: number, maxCostEur: number | null) => ({
      ...legacy,
      budgetEur,
      tasks: [{ ...task, maxCostEur }],
    });
    expect(C.canonicalJson(C.planForFingerprint(legacy))).toBe(C.canonicalJson(legacy));
    const budgeted = C.E3PlanPayloadSchema.parse(plan(1.15, 0.29));
    expect(C.planForFingerprint(budgeted)).toEqual({
      format: legacy.format,
      budgetCents: 115,
      tasks: [{ ...task, maxCostCents: 29 }],
    });
    expect(C.planForFingerprint(C.E3PlanPayloadSchema.parse(plan(0, null))).tasks[0]).toMatchObject(
      {
        maxCostCents: null,
      },
    );
    // E10 lot 3: the extra checks' cost binds in exact cents too (canonical JSON takes integers).
    const authorized = C.E3PlanPayloadSchema.parse({
      ...plan(20, 0.29),
      testSettings: { mode: "propose", revision: 1 },
      tasks: [
        {
          ...task,
          maxCostEur: 0.29,
          extraChecks: { families: ["unit"], maxChecks: 2, maxMinutes: 10, maxCostEur: 12.34 },
        },
      ],
    });
    expect(C.planForFingerprint(authorized).tasks[0]?.extraChecks).toEqual({
      families: ["unit"],
      maxChecks: 2,
      maxMinutes: 10,
      maxCostCents: 1234,
    });
    expect(() => C.canonicalJson(C.planForFingerprint(authorized))).not.toThrow();
    expect(C.E3PlanPayloadSchema.safeParse({ ...legacy, budgetEur: 20 }).success).toBe(false);
    for (const value of [0.001, 1.009, -1, 21_474_836.48, Number.POSITIVE_INFINITY]) {
      expect(C.E3PlanPayloadSchema.safeParse(plan(value, 1)).success).toBe(false);
      expect(C.E3PlanPayloadSchema.safeParse(plan(20, value)).success).toBe(false);
    }
  });
  it("keeps an unproduced business milestone distinct from a simulation milestone", () => {
    expect(
      schema("E3DependencySchema").safeParse({
        requestId: id,
        planRevision: 1,
        taskKey: "change",
        milestone: "business_accepted",
      }).success,
    ).toBe(true);
    expect(
      schema("E3DependencySchema").safeParse({
        requestId: id,
        planRevision: 1,
        taskKey: "change",
        milestone: "delivered",
      }).success,
    ).toBe(false);
  });
  it("does not expose lease, session or unknown fields in a run DTO", () => {
    const run = {
      id,
      taskKey: "change",
      planRevision: 1,
      state: "queued",
      reason: null,
      queuedAt: "2026-11-17T12:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      receipt: null,
    };
    expect(schema("E3RunDtoSchema").safeParse(run).success).toBe(true);
    expect(schema("E3RunDtoSchema").safeParse({ ...run, sessionId: "private" }).success).toBe(
      false,
    );
    expect(schema("E3RunDtoSchema").safeParse({ ...run, state: "simulated" }).success).toBe(false);
  });
  it("completes an E4 pilot run and a Pi-on-Go qualification run under their own receipt", () => {
    const receipt = (kind: string) => ({
      kind,
      taskKey: "pilot",
      planHash: hash,
      artifactHash: hash,
      attemptId: id,
      profileSha256: hash,
      gitBaseSha: "b".repeat(40),
      goCalls: 1,
      notSentCalls: 0,
      modelCostEur: 0,
    });
    const run = (kind: string) => ({
      id,
      taskKey: "pilot",
      planRevision: 1,
      state: "completed",
      reason: null,
      queuedAt: "2026-11-30T12:00:00.000Z",
      startedAt: "2026-11-30T12:00:01.000Z",
      finishedAt: "2026-11-30T12:05:00.000Z",
      receipt: receipt(kind),
    });
    for (const kind of ["e4-go-pilot", "pi-go-qualification"])
      expect(schema("E3RunDtoSchema").safeParse(run(kind)).success).toBe(true);
    for (const kind of ["go-pilot", "simulated"])
      expect(schema("E3RunDtoSchema").safeParse(run(kind)).success).toBe(false);
  });
});
it("requires a closed named limit only on LIMIT_EXCEEDED errors", () => {
  const base = { code: "LIMIT_EXCEEDED", message: C.E3ErrorMessages.LIMIT_EXCEEDED };
  expect(
    C.E3ErrorResponseSchema.safeParse({ error: { ...base, limit: "tasksPerPlan" } }).success,
  ).toBe(true);
  expect(C.E3ErrorResponseSchema.safeParse({ error: base }).success).toBe(false);
  expect(
    C.E3ErrorResponseSchema.safeParse({ error: { ...base, limit: "anything-client-supplied" } })
      .success,
  ).toBe(false);
  expect(
    C.E3ErrorResponseSchema.safeParse({
      error: { code: "FORBIDDEN", message: C.E3ErrorMessages.FORBIDDEN, limit: "tasksPerPlan" },
    }).success,
  ).toBe(false);
});
it("D33 refuses an unavailable execution profile with its own code, and Usage names its profile", () => {
  const message = (C.E3ErrorMessages as Record<string, string>).PROFILE_UNAVAILABLE;
  expect(message).toMatch(/profil d’exécution/);
  expect(
    C.E3ErrorResponseSchema.safeParse({ error: { code: "PROFILE_UNAVAILABLE", message } }).success,
  ).toBe(true);
  const runs = (profile: Record<string, unknown>) =>
    C.E3UsageResponseSchema.shape.project.shape.runs.safeParse([
      { id, title: "Pilot", source: "plan", profile, cost: { status: "settled", cents: 0 } },
    ]).success;
  const pilot = {
    mode: "e4-go-pilot",
    model: "deepseek-v4.1-flash",
    effort: "low",
    phase: "production",
    qualified: true,
  };
  expect(runs(pilot)).toBe(true);
  expect(runs({ ...pilot, model: null, effort: null, phase: null, qualified: null })).toBe(true);
  for (const wrong of [{ effort: "high" }, { phase: "prod" }, { qualified: "yes" }])
    expect(runs({ ...pilot, ...wrong })).toBe(false);
});
it("D33 a detail of PROFILE_UNAVAILABLE carries its own French text, under that code only", () => {
  const details = (C as Record<string, unknown>).E3ErrorDetails as
    | Record<string, { code: string; message: string }>
    | undefined;
  const notServed = details?.PROFILE_NOT_SERVED;
  expect(notServed?.code).toBe("PROFILE_UNAVAILABLE");
  expect(notServed?.message).toMatch(/cette instance/);
  const parse = (code: string, message?: string) =>
    C.E3ErrorResponseSchema.safeParse({ error: { code, message } }).success;
  expect(parse("PROFILE_UNAVAILABLE", notServed?.message)).toBe(true);
  expect(parse("RISK_BLOCKED", notServed?.message)).toBe(false);
  expect(parse("PROFILE_UNAVAILABLE", "Un autre texte.")).toBe(false);
  // D33: the effort the phase picks has no price yet, so no estimate can cover it.
  const unpriced = details?.EFFORT_UNPRICED;
  expect(unpriced?.code).toBe("PROFILE_UNAVAILABLE");
  expect(unpriced?.message).toMatch(/prix/);
  expect(parse("PROFILE_UNAVAILABLE", unpriced?.message)).toBe(true);
  expect(parse("COST_UNKNOWN", unpriced?.message)).toBe(false);
  // D33: a set maximum cost below one call (EUR 0.25 at low), under the ledger's own code.
  const below = details?.BELOW_ONE_CALL;
  expect(below?.code).toBe("BUDGET_EXHAUSTED");
  expect(below?.message).toMatch(/0,25/);
  expect(parse("BUDGET_EXHAUSTED", below?.message)).toBe(true);
  expect(parse("COST_UNKNOWN", below?.message)).toBe(false);
});
it("D33 a request's plan names the phase its revision was written under", () => {
  const plan = C.E3RequestDtoSchema.shape.plan.unwrap();
  const base = {
    revision: 1,
    sha256: hash,
    author: { id: "user-a", name: "A", email: "a@example.test" },
    payload: {
      format: "e3-plan-v1",
      tasks: [{ key: "t", title: "T", deliverable: "D", criteria: ["C"], dependencies: [] }],
    },
  };
  // Null: a revision written before D33. Absent: a representation 2 read.
  for (const phase of ["mvp", "production", null])
    expect(plan.safeParse({ ...base, phase }).success, String(phase)).toBe(true);
  expect(plan.safeParse(base).success).toBe(true);
  expect(plan.safeParse({ ...base, phase: "prod" }).success).toBe(false);
});
it("D34 a plan task may name its harness, OpenCode or Pi, and a refusal says why", () => {
  const plan = (task: Record<string, unknown>) =>
    C.E3PlanPayloadSchema.safeParse({
      format: "e3-plan-v1",
      tasks: [
        { key: "t", title: "T", deliverable: "D", criteria: ["C"], dependencies: [], ...task },
      ],
    }).success;
  expect(plan({})).toBe(true);
  expect(plan({ harness: "pi" })).toBe(true);
  expect(plan({ harness: "opencode" })).toBe(true);
  for (const harness of ["claude", "", null, "Pi"]) expect(plan({ harness })).toBe(false);
  const details = (C as Record<string, unknown>).E3ErrorDetails as Record<
    string,
    { code: string; message: string } | undefined
  >;
  const parse = (code: string, message?: string) =>
    C.E3ErrorResponseSchema.safeParse({ error: { code, message } }).success;
  // Chosen at save or in settings: not allowed for the project, or no qualified profile.
  // At admission: this instance serves another harness. Both under PROFILE_UNAVAILABLE only.
  for (const [detail, words] of [
    ["HARNESS_NOT_ALLOWED", /harness/],
    ["HARNESS_NOT_SERVED", /cette instance/],
  ] as const) {
    expect(details[detail]?.code).toBe("PROFILE_UNAVAILABLE");
    expect(details[detail]?.message).toMatch(words);
    expect(parse("PROFILE_UNAVAILABLE", details[detail]?.message)).toBe(true);
    expect(parse("PLAN_INVALID", details[detail]?.message)).toBe(false);
  }
});

describe("E10 lot 4: extra checks", () => {
  const base = {
    id: "00000000-0000-4000-8000-000000000001",
    taskKey: "source",
    planRevision: 1,
    parentRunId: "00000000-0000-4000-8000-000000000002",
    ordinal: 1,
    family: "unit",
    title: "Le bouton répond au clavier",
    source: null,
    testSha256: null,
    proposedAt: "2026-12-09T20:00:00.000Z",
  };
  const run = {
    id: "00000000-0000-4000-8000-000000000003",
    state: "simulated",
    reason: null,
    queuedAt: "2026-12-09T20:00:01.000Z",
    startedAt: "2026-12-09T20:00:02.000Z",
    finishedAt: "2026-12-09T20:00:03.000Z",
    artifactHash: "b".repeat(64),
  };
  it("E10-EXTRA-C01 ties a decision to its reason, setting revision and run", () => {
    const parse = (v: object) => C.E3ExtraCheckDtoSchema.safeParse({ ...base, ...v }).success;
    const pending = { decision: "pending", reason: null, settingsRevision: null, run: null };
    expect(parse(pending)).toBe(true);
    expect(parse({ ...pending, reason: "MODE_PROPOSE" })).toBe(false);
    expect(parse({ decision: "admitted", reason: null, settingsRevision: 2, run })).toBe(true);
    const tested = (test: object | null) =>
      parse({ decision: "admitted", reason: null, settingsRevision: 2, run: { ...run, test } });
    expect(tested(null)).toBe(true);
    expect(tested({ exitCode: 1, durationMs: 4200 })).toBe(true);
    expect(tested({ exitCode: 256, durationMs: 4200 })).toBe(false);
    expect(tested({ exitCode: 0, durationMs: 1, output: "x" })).toBe(false);
    expect(parse({ decision: "admitted", reason: null, settingsRevision: 2, run: null })).toBe(
      false,
    );
    expect(
      parse({ decision: "proposed", reason: "COST_UNKNOWN", settingsRevision: 2, run: null }),
    ).toBe(true);
    expect(parse({ decision: "proposed", reason: null, settingsRevision: 2, run: null })).toBe(
      false,
    );
  });
  it("E10-EXTRA-C02 bounds the agent's suggestions", () => {
    const one = { family: "accessibility", title: "Contraste lisible" };
    expect(C.E3ExtraCheckSuggestionsSchema.safeParse([one]).success).toBe(true);
    expect(C.E3ExtraCheckSuggestionsSchema.safeParse(Array(11).fill(one)).success).toBe(false);
    for (const bad of [
      { ...one, family: "load" },
      { ...one, title: " " },
      { ...one, title: "é".repeat(101) },
      { ...one, testSha256: "x" },
      { ...one, command: "rm -rf /" },
    ])
      expect(C.E3ExtraCheckSuggestionSchema.safeParse(bad).success).toBe(false);
  });
});
