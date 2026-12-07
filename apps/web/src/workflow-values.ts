import {
  type E3PlanPayload,
  type E3RequestDto,
  type E3RunDto,
  type E3SubmissionPreviewDto,
  canonicalJson,
} from "@crewmunk/contracts";
import { ApiError } from "./api";
import { t } from "./i18n";
export type EditValues = Pick<E3RequestDto, "title"> & E3RequestDto["content"];
export type EditorState = {
  values: EditValues;
  serverValues: EditValues;
  basisVersion: number;
  latestVersion: number;
  dirty: boolean;
  conflict: boolean;
};
export type EditorAction =
  | { type: "change"; values: EditValues }
  | { type: "server"; version: number; values: EditValues }
  | { type: "accepted"; version: number; values: EditValues; submitted: EditValues }
  | { type: "rebase" };
export function initialEditor(version: number, values: EditValues): EditorState {
  return {
    values,
    serverValues: values,
    basisVersion: version,
    latestVersion: version,
    dirty: false,
    conflict: false,
  };
}
export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  if (action.type === "change") return { ...state, values: action.values, dirty: true };
  if (action.type === "rebase")
    return { ...state, basisVersion: state.latestVersion, conflict: false };
  if (action.version < state.latestVersion) return state;
  if (action.type === "server" && state.dirty)
    return {
      ...state,
      serverValues: action.values,
      latestVersion: action.version,
      conflict: action.version !== state.basisVersion,
    };
  if (action.type === "accepted" && canonicalJson(state.values) !== canonicalJson(action.submitted))
    return {
      ...state,
      serverValues: action.values,
      basisVersion: action.version,
      latestVersion: action.version,
      dirty: true,
      conflict: false,
    };
  return initialEditor(action.version, action.values);
}
export function bindSubmissionConfirmation(
  expected: E3SubmissionPreviewDto,
  received: E3SubmissionPreviewDto,
) {
  if (
    !received.confirmed ||
    ["id", "sourceKind", "sha256", "canonicalJson", "audienceLabel"].some(
      (field) =>
        expected[field as keyof E3SubmissionPreviewDto] !==
        received[field as keyof E3SubmissionPreviewDto],
    ) ||
    canonicalJson(expected.audience) !== canonicalJson(received.audience)
  )
    throw invalidReturn();
  return received;
}
export function commandKey(
  keys: Map<string, { payload: string; key: string }>,
  slot: string,
  payload: unknown,
) {
  const serialized = canonicalJson(payload);
  const old = keys.get(slot);
  if (old?.payload === serialized) return old.key;
  const key = crypto.randomUUID();
  keys.set(slot, { payload: serialized, key });
  return key;
}
export function mergeWorkflowRun(old: E3RunDto, received: E3RunDto) {
  if (
    old.id !== received.id ||
    old.taskKey !== received.taskKey ||
    old.planRevision !== received.planRevision
  )
    throw invalidReturn();
  if (!["queued", "running"].includes(old.state)) return old;
  if (old.state === "running" && received.state === "queued") return old;
  return received;
}
export function mergeWorkflowRequest(old: E3RequestDto, received: E3RequestDto) {
  if (old.id !== received.id) throw invalidReturn();
  return received.version < old.version ? old : received;
}
export function templatePlan(request: E3RequestDto): E3PlanPayload {
  return {
    format: "e3-plan-v1",
    tasks: [
      {
        key: "verification-locale",
        title: t("planEditor.template.title"),
        deliverable: t("planEditor.template.deliverable"),
        criteria: [...request.content.criteria],
        dependencies: [],
      },
    ],
  };
}
/** The task the plan editor adds: the first free `task-<n>` key and its default title. */
export function nextPlanTask(tasks: E3PlanPayload["tasks"]): E3PlanPayload["tasks"][number] {
  let number = 1;
  while (tasks.some((x) => x.key === `task-${number}`)) number++;
  return {
    key: `task-${number}`,
    title: t("planEditor.newTask", { number: String(number) }),
    deliverable: "",
    criteria: [""],
    dependencies: [],
  };
}
export const invalidReturn = () =>
  new ApiError(0, "UNAVAILABLE", t("error.UNAVAILABLE.invalidReturn"));

/**
 * The admission inputs a request detail holds for one task (E3AdmitBodySchema without its key):
 * the request pane and the board's « Lancer » send this same body. Undefined without an approved plan.
 */
export function admitBody(request: E3RequestDto, taskKey: string) {
  if (!request.plan || !request.approvalBasisHash) return undefined;
  const businessDependencyHash = request.taskEligibility.find(
    (task) => task.taskKey === taskKey,
  )?.businessDependencyHash;
  return {
    expectedVersion: request.version,
    basisHash: request.approvalBasisHash,
    planRevision: request.plan.revision,
    ...(businessDependencyHash && { businessDependencyHash }),
  };
}

export function planForSave(
  plan: E3PlanPayload,
  requestId: string,
  nextRevision: number,
): E3PlanPayload {
  return {
    ...plan,
    tasks: plan.tasks.map((task) => ({
      ...task,
      ...(plan.budgetEur === undefined ? {} : { maxCostEur: task.maxCostEur ?? null }),
      criteria: task.criteria.filter((x) => x.trim()),
      dependencies: task.dependencies.map((edge) =>
        edge.requestId === requestId ? { ...edge, planRevision: nextRevision } : edge,
      ),
    })),
  };
}
