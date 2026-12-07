import { WorkflowError } from "@crewmunk/domain";
import { describe, expect, it } from "vitest";
import {
  EFFORT_CALL_CENTS,
  assertEffortPriced,
  pilotAffordable,
} from "../src/workflow/effort-price.js";
import { GO_PILOT_CALL_CENTS } from "../src/workflow/go-pilot.js";

type Effort = "low" | "max" | "not_applicable";
const config = { maxRunCents: 450 };
const refusal = (effort: Effort, maxCostEur: number) => {
  try {
    assertEffortPriced(config, effort, { maxCostEur });
    return null;
  } catch (error) {
    if (!(error instanceof WorkflowError)) throw error;
    return { code: error.code, detail: error.detail };
  }
};

describe("D33 effort counted in the cost estimate", () => {
  it("D33-EFFORT-01 prices low at the relay's hold per call and leaves max unpriced", () => {
    // The relay's EUR 0.25 per call stays the floor: pricing never lowers a hold.
    expect(GO_PILOT_CALL_CENTS).toBe(25);
    // No "max" profile is qualified before max is priced here (NEXT_LOTS D33 follow-ups).
    expect(EFFORT_CALL_CENTS).toEqual({ low: GO_PILOT_CALL_CENTS });
    for (const effort of ["max", "not_applicable"] as const)
      expect(refusal(effort, 4.5), `D33-EFFORT-01 ${effort} was estimated unpriced`).toEqual({
        code: "PROFILE_UNAVAILABLE",
        detail: "EFFORT_UNPRICED",
      });
  });

  it("D33-EFFORT-02 refuses a maximum cost below one call at its effort, saying so", () => {
    for (const enough of [0.25, 4.5]) expect(refusal("low", enough)).toBeNull();
    for (const cheap of [0.24, 0])
      expect(refusal("low", cheap), `D33-EFFORT-02 ${cheap} covers no call`).toEqual({
        code: "BUDGET_EXHAUSTED",
        detail: "BELOW_ONE_CALL",
      });
  });

  it("D33-EFFORT-04 the scheduler skips a task the pilot can never admit: under one call or over the run cap", () => {
    for (const [maxCostEur, fits] of [
      [0.1, false],
      [0.25, true],
      [1, true],
      [4.5, true],
      [4.51, false],
    ] as const)
      expect(pilotAffordable(config, { maxCostEur }), `D33-EFFORT-04 ${maxCostEur}`).toBe(fits);
  });
});
