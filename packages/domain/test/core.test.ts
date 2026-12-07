import { expect, it } from "vitest";
import {
  assertAcyclic,
  decisionSatisfiable,
  decisionStatus,
  questionBlocksTask,
} from "../src/core.js";
it("detects the edge closing a cycle and accepts an independent branch", () => {
  expect(() =>
    assertAcyclic([
      ["a", "b"],
      ["b", "c"],
      ["d", "b"],
    ]),
  ).not.toThrow();
  expect(() =>
    assertAcyclic([
      ["a", "b"],
      ["b", "c"],
      ["c", "a"],
    ]),
  ).toThrow();
});
it("does not count the author or two votes of the same human as independent reviewers", () => {
  const rule = {
    mode: "two_distinct" as const,
    reviewerIds: ["a", "b", "c"],
    businessReviewerIds: [],
    technicalReviewerIds: [],
    independent: true as const,
  };
  expect(
    decisionStatus(
      rule,
      [
        { actorId: "a", choice: "approve", eligible: true },
        { actorId: "b", choice: "approve", eligible: true },
        { actorId: "b", choice: "approve", eligible: true },
      ],
      "a",
    ),
  ).toBe("pending");
  expect(
    decisionStatus(
      rule,
      [
        { actorId: "b", choice: "approve", eligible: true },
        { actorId: "c", choice: "approve", eligible: true },
      ],
      "a",
    ),
  ).toBe("approved");
});
it("a blocking question on T1 leaves independent T2 eligible but blocks its dependent", () => {
  const tasks = [
    { key: "t1", dependsOn: [] },
    { key: "t2", dependsOn: [] },
    { key: "t3", dependsOn: ["t1"] },
  ];
  const questions = [{ taskKeys: ["t1"], blocking: true, answered: false }];
  expect(questionBlocksTask("t1", tasks, questions)).toBe(true);
  expect(questionBlocksTask("t2", tasks, questions)).toBe(false);
  expect(questionBlocksTask("t3", tasks, questions)).toBe(true);
});
// CLR-B2: a current eligible reject wins in any vote order; a reject that lost eligibility
// leaves the decision pending until its voter decides again, never approved.
const pair = {
  mode: "two_distinct" as const,
  reviewerIds: ["b", "c", "e"],
  businessReviewerIds: [],
  technicalReviewerIds: [],
  independent: true as const,
};
const yes = (actorId: string, eligible = true) =>
  ({ actorId, choice: "approve", eligible }) as const;
const no = (actorId: string, eligible = true) => ({ actorId, choice: "reject", eligible }) as const;
it("a current reject wins before and after quorum", () => {
  expect(decisionStatus(pair, [no("c"), yes("b"), yes("e")], "a")).toBe("rejected");
  expect(decisionStatus(pair, [yes("b"), yes("e"), no("c")], "a")).toBe("rejected");
});
it("a reject that lost eligibility keeps the decision pending, never approved", () => {
  expect(decisionStatus(pair, [no("c", false), yes("b"), yes("e")], "a")).toBe("pending");
  expect(decisionStatus(pair, [yes("b"), yes("e"), no("c", false)], "a")).toBe("pending");
  // The same voter decides again under current authority: the latest vote is their position.
  expect(decisionStatus(pair, [no("c", false), yes("b"), yes("c")], "a")).toBe("approved");
  expect(decisionStatus(pair, [yes("c", false), yes("b"), no("c")], "a")).toBe("rejected");
  // A reject by the author or by someone outside the rule is not a vote of this decision.
  expect(decisionStatus(pair, [no("a"), no("x"), yes("b"), yes("e")], "a")).toBe("approved");
});
it("named, one_of and business_and_technical count distinct eligible humans", () => {
  const rule = { businessReviewerIds: [], technicalReviewerIds: [], independent: true as const };
  const named = { ...rule, mode: "named" as const, reviewerIds: ["b"] };
  expect(decisionStatus(named, [yes("b", false)], "a")).toBe("pending");
  expect(decisionStatus(named, [yes("b")], "a")).toBe("approved");
  expect(decisionStatus(named, [yes("b"), no("b", false)], "a")).toBe("pending");
  const oneOf = { ...rule, mode: "one_of" as const, reviewerIds: ["a", "b", "c"] };
  expect(decisionStatus(oneOf, [yes("a")], "a")).toBe("pending");
  expect(decisionStatus(oneOf, [yes("c")], "a")).toBe("approved");
  expect(decisionStatus(oneOf, [yes("c"), no("b")], "a")).toBe("rejected");
  const split = {
    mode: "business_and_technical" as const,
    reviewerIds: [],
    businessReviewerIds: ["b", "c"],
    technicalReviewerIds: ["c", "e"],
    independent: true as const,
  };
  // c sits on both lists and still counts once.
  expect(decisionStatus(split, [yes("c")], "a")).toBe("pending");
  expect(decisionStatus(split, [yes("c"), yes("c")], "a")).toBe("pending");
  expect(decisionStatus(split, [yes("c"), yes("e")], "a")).toBe("approved");
  expect(decisionStatus(split, [yes("b"), yes("c")], "a")).toBe("approved");
  expect(decisionStatus(split, [yes("b"), yes("e"), no("c", false)], "a")).toBe("pending");
});
// NR-A4 and CLR-B2: a decision that no one who can still vote can complete waits on a named owner.
it("flags a rule only the plan author could satisfy, and a lapsed reject whose voter left", () => {
  const named = {
    mode: "named" as const,
    reviewerIds: ["a"],
    businessReviewerIds: [],
    technicalReviewerIds: [],
    independent: true as const,
  };
  expect(decisionSatisfiable(named, [], "a", new Set(["a", "b"]))).toBe(false);
  expect(decisionSatisfiable({ ...named, reviewerIds: ["b"] }, [], "a", new Set(["b"]))).toBe(true);
  const pair = { ...named, mode: "two_distinct" as const, reviewerIds: ["b", "c", "e"] };
  const lapsed = [{ actorId: "c", choice: "reject" as const, eligible: false }];
  expect(decisionSatisfiable(pair, lapsed, "a", new Set(["b", "c", "e"]))).toBe(true);
  expect(decisionSatisfiable(pair, lapsed, "a", new Set(["b", "e"]))).toBe(false);
  expect(decisionSatisfiable(pair, [], "a", new Set(["b"]))).toBe(false);
  const split = {
    ...named,
    mode: "business_and_technical" as const,
    reviewerIds: [],
    businessReviewerIds: ["b"],
    technicalReviewerIds: ["b", "c"],
  };
  expect(decisionSatisfiable(split, [], "a", new Set(["b", "c"]))).toBe(true);
  expect(decisionSatisfiable(split, [], "a", new Set(["b"]))).toBe(false);
});
