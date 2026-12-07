import type { E3RequestDto } from "@crewmunk/contracts";
import type { FastifyRequest } from "fastify";
import { expect, it } from "vitest";
import { exposeWorkflowRequest } from "../src/project-representation.js";

const request = (version: string) =>
  ({ headers: { "x-crewmunk-project-representation": version } }) as unknown as FastifyRequest;

// Only what exposeWorkflowRequest reads; the rest of the DTO is irrelevant to the run's field.
const profile = {
  mode: "e4-go-pilot",
  model: "deepseek-v4.1-flash",
  effort: "low",
  phase: "production",
  qualified: true,
};
const request3 = {
  state: "running",
  target: { kind: "unqualified" },
  taskEligibility: [],
  runs: [{ id: "r", state: "running", reason: null, receipt: null, executorCalled: null, profile }],
  decisions: [],
  planHistory: [],
  currentDecisionEligibility: { reason: null },
  eligibility: { blockedReasons: [] },
} as unknown as E3RequestDto;

it("D33-PLAN-02 the plan's phase is sent to the current client only", () => {
  const payload = { format: "e3-plan-v1", tasks: [] };
  const planned = {
    ...request3,
    plan: { revision: 1, payload, phase: "production" },
  } as unknown as E3RequestDto;
  expect(exposeWorkflowRequest(request("3"), planned).plan).toMatchObject({ phase: "production" });
  // Representation 2's strict plan schema predates the field.
  expect(exposeWorkflowRequest(request("2"), planned).plan).not.toHaveProperty("phase");
});

it("D33-WORK-02 a run's profile is sent to the current client only", () => {
  expect(exposeWorkflowRequest(request("3"), request3).runs[0]).toMatchObject({ profile });
  // Representation 2's strict run schema predates the field.
  expect(exposeWorkflowRequest(request("2"), request3).runs[0]).not.toHaveProperty("profile");
});
