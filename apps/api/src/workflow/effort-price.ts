import { WorkflowError } from "@crewmunk/domain";
import { type ExecutionProfile, GO_PILOT_CALL_CENTS, type GoPilotConfig } from "./go-pilot.js";
import { cents } from "./plan-budget.js";

// D33: the hold one call takes at each effort, which the cost estimate counts. Only low is priced:
// the relay accepts only low, and its EUR 0.25 hold covers its 512-token completion bound. Max (and
// a model without levels) has no price until the owner sets its hold with the relay change that
// serves it, so no run is admitted at it and no "max" profile may be qualified before then.
export const EFFORT_CALL_CENTS: Readonly<Partial<Record<ExecutionProfile["effort"], number>>> =
  Object.freeze({ low: GO_PILOT_CALL_CENTS });

// Whether the pilot can ever admit a task: its maximum cost covers one call (by default at low,
// the cheapest priced effort) and stays within the run cap. The scheduler skips one that cannot.
export function pilotAffordable(
  { maxRunCents }: Pick<GoPilotConfig, "maxRunCents">,
  { maxCostEur }: { maxCostEur?: number | null | undefined },
  call = GO_PILOT_CALL_CENTS,
) {
  return (
    typeof maxCostEur === "number" && cents(maxCostEur) >= call && cents(maxCostEur) <= maxRunCents
  );
}

// At admission, on the profile assertGoPilotAdmission resolved (it already refused a task with no
// maximum cost or one over the cap): the maximum, which the plan budget reserves, must cover one
// call at the pinned effort.
export function assertEffortPriced(
  config: Pick<GoPilotConfig, "maxRunCents">,
  effort: ExecutionProfile["effort"],
  task: { maxCostEur?: number | null | undefined },
) {
  const call = EFFORT_CALL_CENTS[effort];
  if (call === undefined)
    throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "EFFORT_UNPRICED");
  if (!pilotAffordable(config, task, call))
    throw new WorkflowError("BUDGET_EXHAUSTED", undefined, "BELOW_ONE_CALL");
}
