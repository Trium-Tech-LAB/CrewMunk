import { type E3LimitName, E3Limits } from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import type { z } from "zod";
function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current;
}
/** Syntax/Unicode failures stay 400; declared recipe bounds have a closed named 422. */
export function parseE3<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  if (parsed.error.issues.some((i) => i.message === "Texte Unicode ou NUL invalide."))
    throw parsed.error;
  let limit: E3LimitName | undefined;
  for (const issue of parsed.error.issues) {
    const last = issue.path.at(-1);
    const value = valueAt(input, issue.path);
    if ((issue.code === "too_big" || issue.code === "too_small") && last === "title")
      limit = "titleCodePoints";
    if ((issue.code === "too_big" || issue.code === "too_small") && last === "criteria")
      limit = "criteria";
    if (issue.code === "too_big" && last === "tasks") limit = "tasksPerPlan";
    if (issue.code === "too_big" && last === "dependencies") limit = "dependenciesPerPlan";
    if (
      issue.code === "too_big" &&
      ["reviewerIds", "businessReviewerIds", "technicalReviewerIds"].includes(String(last))
    )
      limit = "reviewersPerList";
    if (
      typeof value === "string" &&
      issue.message === "Texte hors limite." &&
      Buffer.byteLength(value) >
        (issue.path.includes("criteria") ? E3Limits.criterionBytes : E3Limits.textBytes)
    )
      limit = issue.path.includes("criteria") ? "criterionBytes" : "textBytes";
    if (issue.message === "Instantané hors limite.") limit = "snapshotBytes";
  }
  const plan = valueAt(input, ["plan"]);
  if (typeof plan === "object" && plan !== null && "tasks" in plan && Array.isArray(plan.tasks)) {
    const count = plan.tasks.reduce(
      (n, t) =>
        n +
        (typeof t === "object" && t !== null && Array.isArray(t.dependencies)
          ? t.dependencies.length
          : 0),
      0,
    );
    if (count > E3Limits.dependenciesPerPlan) limit = "dependenciesPerPlan";
  }
  if (limit) throw new WorkflowError("LIMIT_EXCEEDED", limit);
  throw parsed.error;
}
