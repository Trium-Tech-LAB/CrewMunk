import { E3ErrorDetails, E3ErrorMessages, E3ErrorResponseSchema } from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyRequest } from "fastify";
import { expect, it } from "vitest";
import { exposeWorkflowError } from "../src/project-representation.js";

const request = (version?: string) =>
  ({
    headers: version ? { "x-crewmunk-project-representation": version } : {},
  }) as unknown as FastifyRequest;

it("D33-REPR-01 representation 2 reads an unavailable profile as RISK_BLOCKED; the current client its code and detail", () => {
  const generic = new WorkflowError("PROFILE_UNAVAILABLE");
  const notServed = new WorkflowError("PROFILE_UNAVAILABLE", undefined, "PROFILE_NOT_SERVED");
  expect(exposeWorkflowError(request("3"), generic)).toEqual({
    code: "PROFILE_UNAVAILABLE",
    message: E3ErrorMessages.PROFILE_UNAVAILABLE,
  });
  expect(exposeWorkflowError(request("3"), notServed)).toEqual({
    code: "PROFILE_UNAVAILABLE",
    message: E3ErrorDetails.PROFILE_NOT_SERVED.message,
  });
  // Its strict error schema predates the code: the closest code it knows, with that code's text.
  for (const legacy of [request("2"), request()])
    for (const error of [generic, notServed])
      expect(exposeWorkflowError(legacy, error)).toEqual({
        code: "RISK_BLOCKED",
        message: E3ErrorMessages.RISK_BLOCKED,
      });
  // Any other code reads the same for both.
  for (const version of ["2", "3"])
    expect(exposeWorkflowError(request(version), new WorkflowError("CAPACITY_BUSY"))).toEqual({
      code: "CAPACITY_BUSY",
      message: E3ErrorMessages.CAPACITY_BUSY,
    });
});

it("D33-REPR-04 a detail of a code representation 2 knows reaches the current client only", () => {
  const below = new WorkflowError("BUDGET_EXHAUSTED", undefined, "BELOW_ONE_CALL");
  expect(exposeWorkflowError(request("3"), below)).toEqual({
    code: "BUDGET_EXHAUSTED",
    message: E3ErrorDetails.BELOW_ONE_CALL.message,
  });
  // Its strict error schema predates the detail's text: the code's own text.
  for (const legacy of [request("2"), request()])
    expect(exposeWorkflowError(legacy, below)).toEqual({
      code: "BUDGET_EXHAUSTED",
      message: E3ErrorMessages.BUDGET_EXHAUSTED,
    });
});

it("D33-REPR-03 a detail is used only under its own code; a mismatched pair sends the code's plain message", () => {
  // PROFILE_NOT_SERVED belongs to PROFILE_UNAVAILABLE: under another code its text would fail the
  // error schema's own check and turn a 4xx into a 500.
  const mismatched = new WorkflowError("CAPACITY_BUSY", undefined, "PROFILE_NOT_SERVED");
  for (const version of ["2", "3"]) {
    const sent = exposeWorkflowError(request(version), mismatched);
    expect(sent).toEqual({ code: "CAPACITY_BUSY", message: E3ErrorMessages.CAPACITY_BUSY });
    expect(E3ErrorResponseSchema.safeParse({ error: sent }).success).toBe(true);
  }
});
