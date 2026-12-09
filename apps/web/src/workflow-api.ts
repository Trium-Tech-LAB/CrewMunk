import {
  type E3AdmitBody,
  E3AdmitResponseSchema,
  type E3AnswerBody,
  E3ConfigResponseSchema,
  type E3DecisionBody,
  E3ErrorResponseSchema,
  type E3HandoverIssueBody,
  E3HandoverResponseSchema,
  type E3IrisPlanBody,
  type E3PlanBody,
  type E3PlanRevisionDto,
  E3PlanRevisionResponseSchema,
  type E3PrepareSubmissionBody,
  type E3QuestionBody,
  E3RequestResponseSchema,
  E3RequestRevisionResponseSchema,
  E3RequestsResponseSchema,
  type E3RevisionBody,
  type E3RoleId,
  E3RoleMutationResponseSchema,
  E3RolesResponseSchema,
  type E3RuleBody,
  E3RunResponseSchema,
  E3SubmissionPreviewResponseSchema,
  type E3SubmissionSource,
  type E3SubmitRequestBody,
  E3TaskBoardResponseSchema,
  type E3TriageBody,
  E5PreviewResponseSchema,
  E5ResultResponseSchema,
  E5ScreenCatalogResponseSchema,
  type E6ArchitectureReferenceSchema,
  E6ArchitectureRegistryResponseSchema,
  E6ConventionRegisterResponseSchema,
  type E6DocumentCommandSchema,
  E6DocumentResponseSchema,
  E6DocumentRevisionResponseSchema,
  E6MandatesBodySchema,
  E6ReferenceSearchResponseSchema,
  E6RegistryResponseSchema,
  ProjectTestSettingsSchema,
  tolerant,
} from "@crewmunk/contracts";
import { ApiError, requestJson, requestResponse } from "./api";
import { t } from "./i18n";
import { invalidReturn } from "./workflow-values";

export const e5ProjectPath = (projectId: string) =>
  `/api/e5/projects/${encodeURIComponent(projectId)}`;

export const e5RequestPath = (projectId: string, requestId: string) =>
  `${e5ProjectPath(projectId)}/requests/${encodeURIComponent(requestId)}`;

export const e6ProjectPath = (projectId: string) =>
  `/api/e6/projects/${encodeURIComponent(projectId)}`;

export const e6RequestPath = (projectId: string, requestId: string) =>
  `${e6ProjectPath(projectId)}/requests/${encodeURIComponent(requestId)}`;

export type ArchitectureTaskReference = ReturnType<
  typeof E6ArchitectureReferenceSchema.parse
>["task"];

// API-S5 review: fields a newer server adds to a request never break this client's reading.
const RequestResponse = tolerant(E3RequestResponseSchema);
const RequestsResponse = tolerant(E3RequestsResponseSchema);
const TaskBoardResponse = tolerant(E3TaskBoardResponseSchema);
export function createWorkflowClient(projectId: string, signal: AbortSignal) {
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}`;
  const requestPath = (id: string) => `${base}/requests/${encodeURIComponent(id)}`;
  const handoverPath = (id: string, task: string) =>
    `${requestPath(id)}/tasks/${encodeURIComponent(task)}/handover`;
  const current = () => {
    if (signal.aborted) throw new DOMException(t("error.aborted.request"), "AbortError");
  };
  const json = async <T>(
    path: string,
    schema: { parse(value: unknown): T },
    method = "GET",
    body?: unknown,
  ): Promise<T> => {
    current();
    try {
      const value = await requestJson(path, schema, signal, method, body, E3ErrorResponseSchema);
      current();
      return value;
    } catch (cause) {
      current();
      throw cause;
    }
  };
  const config = () => json(`${base}/config`, E3ConfigResponseSchema);
  const planRevision = (id: string, revision: number) =>
    json(`${requestPath(id)}/plans/${revision}`, E3PlanRevisionResponseSchema);
  async function referencedPlanTask({
    requestId,
    planRevision: revision,
    taskKey,
  }: ArchitectureTaskReference) {
    function unavailable() {
      return new ApiError(409, "UNAVAILABLE", t("error.UNAVAILABLE.planTask"));
    }
    let plan: E3PlanRevisionDto;
    try {
      ({ plan } = await planRevision(requestId, revision));
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 404) throw cause;
      // Distinguish a missing version from loss of project access.
      await config();
      throw unavailable();
    }
    if (plan.requestId !== requestId || plan.revision !== revision) throw unavailable();
    const task = plan.payload.tasks.find(({ key }) => key === taskKey);
    if (!task) throw unavailable();
    return { plan, task };
  }
  const e5 = e5ProjectPath(projectId);
  const resultPath = (id: string) => e5RequestPath(projectId, id);
  const e6 = e6ProjectPath(projectId);
  const registryPath = (id: string) => e6RequestPath(projectId, id);
  const documentPath = (id: string) => `${registryPath(id)}/document`;
  const documentState = async (
    id: string,
    command?: ReturnType<typeof E6DocumentCommandSchema.parse>,
  ) => {
    const response = await json(
      documentPath(id),
      E6DocumentResponseSchema,
      command ? "POST" : "GET",
      command,
    );
    if (response.requestId !== id) throw invalidReturn();
    return response;
  };
  const resultChange = (id: string, action: "annotation" | "review" | "decision", body: unknown) =>
    json(`${resultPath(id)}/${action}`, E5ResultResponseSchema, "POST", body);
  async function collaboration(id: string) {
    const allowUnavailableScreen = (cause: unknown) => {
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        cause.code === "SCREEN_TARGET_MISMATCH"
      )
        return null;
      throw cause;
    };
    // Separate authorized GETs may straddle a commit. Publish only a matching set.
    for (let attempt = 0; attempt < 3; attempt++) {
      const [{ request }, result, registry] = await Promise.all([
        json(requestPath(id), RequestResponse),
        json(resultPath(id), E5ResultResponseSchema).catch(allowUnavailableScreen),
        json(registryPath(id), E6RegistryResponseSchema).catch(allowUnavailableScreen),
      ]);
      if (request.id !== id) throw invalidReturn();
      if (!result || !registry) {
        if (request.target.kind !== "verified_screen") throw invalidReturn();
        return { request, result: null, registry: null };
      }
      if (
        request.version === result.expectedVersion &&
        request.revision === result.requestRevision &&
        result.expectedVersion === registry.expectedVersion &&
        result.fingerprint === registry.fingerprint &&
        result.candidate.sha256 === registry[registry.current].sha256
      )
        return { request, result, registry };
    }
    throw new ApiError(409, "REVISION_CONFLICT", t("error.REVISION_CONFLICT.read"));
  }
  return {
    e6: {
      enabled: async () => {
        try {
          return await json(`${e6}/config`, {
            parse(value: unknown) {
              if (
                !value ||
                typeof value !== "object" ||
                !("enabled" in value) ||
                value.enabled !== true
              )
                throw invalidReturn();
              return true;
            },
          });
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 404) return false;
          throw cause;
        }
      },
      collaboration,
      selectCorrected: (
        id: string,
        body: { requestKey: string; expectedVersion: number; fingerprint: string },
      ) => json(`${registryPath(id)}/candidate`, E6RegistryResponseSchema, "POST", body),
      setMandates: (id: string, body: ReturnType<typeof E6MandatesBodySchema.parse>) =>
        json(
          `${registryPath(id)}/mandates`,
          E6RegistryResponseSchema,
          "PUT",
          E6MandatesBodySchema.parse(body),
        ),
      previewFirst: async (id: string) => {
        const response = await json(
          `${registryPath(id)}/preview/first`,
          E5PreviewResponseSchema,
          "POST",
          {},
        );
        return response.url;
      },
    },
    architecture: (after?: string) =>
      json(
        `${e6}/architecture-register${after ? `?after=${encodeURIComponent(after)}` : ""}`,
        E6ArchitectureRegistryResponseSchema,
      ),
    // E10 lot 2: the accepted decisions a plan can lean on, found by French text search, and the
    // conventions the register holds with their same-scope conflicts.
    references: {
      search: async (q: string) =>
        (await json(`${e6}/references?q=${encodeURIComponent(q)}`, E6ReferenceSearchResponseSchema))
          .items,
      conventions: async () =>
        (await json(`${e6}/conventions`, E6ConventionRegisterResponseSchema)).items,
      testSettings: () =>
        json(
          `/api/e1/projects/${encodeURIComponent(projectId)}/test-settings`,
          ProjectTestSettingsSchema,
        ),
    },
    document: {
      current: (id: string) => documentState(id),
      execute: (id: string, command: ReturnType<typeof E6DocumentCommandSchema.parse>) =>
        documentState(id, command),
      revision: async (id: string, version: number) => {
        const response = await json(
          `${documentPath(id)}/revisions/${version}`,
          E6DocumentRevisionResponseSchema,
        );
        if (response.draft.version !== version) throw invalidReturn();
        return response;
      },
    },
    e5: {
      config: async () => {
        try {
          return await json(`${e5}/config`, E5ScreenCatalogResponseSchema);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 404) return null;
          throw cause;
        }
      },
      result: (id: string) => json(resultPath(id), E5ResultResponseSchema),
      previewReference: async (screen: {
        route: string;
        sourceSha: string;
        sha256: string;
        captureSha256?: string;
      }) =>
        (await json(`${e5}/preview`, E5PreviewResponseSchema, "POST", { build: "base", screen }))
          .url,
      change: resultChange,
      diff: async (id: string, candidateSha256?: string) => {
        current();
        const query = candidateSha256
          ? `?candidateSha256=${encodeURIComponent(candidateSha256)}`
          : "";
        const response = await requestResponse(`${resultPath(id)}/diff${query}`, signal);
        if (!response.headers.get("content-type")?.startsWith("text/plain")) throw invalidReturn();
        const value = await response.text();
        current();
        return value;
      },
      preview: async (build: "base" | "candidate", id?: string, candidateSha256?: string) => {
        const response = await json(
          `${id ? resultPath(id) : e5}/preview`,
          E5PreviewResponseSchema,
          "POST",
          { build, ...(candidateSha256 ? { candidateSha256 } : {}) },
        );
        return response.url;
      },
    },
    config,
    roles: () => json(`${base}/roles`, E3RolesResponseSchema),
    assignRole: (userId: string, role: E3RoleId) =>
      json(
        `${base}/roles/${encodeURIComponent(userId)}/${role}`,
        E3RoleMutationResponseSchema,
        "PUT",
      ),
    removeRole: (userId: string, role: E3RoleId) =>
      json(
        `${base}/roles/${encodeURIComponent(userId)}/${role}`,
        E3RoleMutationResponseSchema,
        "DELETE",
      ),
    prepare: (body: E3PrepareSubmissionBody) =>
      json(`${base}/submission-previews`, E3SubmissionPreviewResponseSchema, "POST", body),
    confirm: (id: string, sha256: string, failedBuildId?: string) =>
      json(
        `${base}/submission-previews/${encodeURIComponent(id)}/confirm`,
        E3SubmissionPreviewResponseSchema,
        "POST",
        { sha256, ...(failedBuildId && { failedBuildId }) },
      ),
    submit: (body: E3SubmitRequestBody) => json(`${base}/requests`, RequestResponse, "POST", body),
    requests: () => json(`${base}/requests`, RequestsResponse),
    request: async (id: string) => {
      const response = await json(requestPath(id), RequestResponse);
      if (response.request.id !== id) throw invalidReturn();
      return response;
    },
    // TASK-KANBAN K2: one card per task of the project's open plans, read without a lock.
    taskBoard: () => json(`${base}/task-board`, TaskBoardResponse),
    revision: (id: string, revision: number) =>
      json(`${requestPath(id)}/revisions/${revision}`, E3RequestRevisionResponseSchema),
    planRevision,
    referencedPlanTask,
    amend: (id: string, body: E3RevisionBody) =>
      json(`${requestPath(id)}/revision`, RequestResponse, "PUT", body),
    triage: (id: string, body: E3TriageBody) =>
      json(`${requestPath(id)}/triage`, RequestResponse, "PUT", body),
    savePlan: (id: string, body: E3PlanBody) =>
      json(`${requestPath(id)}/plan`, RequestResponse, "PUT", body),
    // COLLAB23: Iris drafts the next plan revision; it saves under the caller's name, unapproved.
    proposePlan: (id: string, body: E3IrisPlanBody) =>
      json(`${requestPath(id)}/iris-plan`, RequestResponse, "POST", body),
    saveRule: (id: string, body: E3RuleBody) =>
      json(`${requestPath(id)}/decision-rule`, RequestResponse, "PUT", body),
    decide: (id: string, body: E3DecisionBody) =>
      json(`${requestPath(id)}/decisions`, RequestResponse, "POST", body),
    ask: (id: string, body: E3QuestionBody) =>
      json(`${requestPath(id)}/questions`, RequestResponse, "POST", body),
    replaceQuestion: (id: string, questionId: string, body: E3QuestionBody) =>
      json(
        `${requestPath(id)}/questions/${encodeURIComponent(questionId)}`,
        RequestResponse,
        "PUT",
        body,
      ),
    answer: (id: string, questionId: string, body: E3AnswerBody) =>
      json(
        `${requestPath(id)}/questions/${encodeURIComponent(questionId)}/answers`,
        RequestResponse,
        "POST",
        body,
      ),
    admit: (id: string, taskKey: string, body: E3AdmitBody) =>
      json(
        `${requestPath(id)}/tasks/${encodeURIComponent(taskKey)}/runs`,
        E3AdmitResponseSchema,
        "POST",
        body,
      ),
    handover: {
      read: (id: string, task: string) => json(handoverPath(id, task), E3HandoverResponseSchema),
      issue: (id: string, task: string, body: E3HandoverIssueBody) =>
        json(handoverPath(id, task), E3HandoverResponseSchema, "POST", body),
      accept: (id: string, task: string, grant: string, body: E3AdmitBody) =>
        json(
          `${handoverPath(id, task)}/${encodeURIComponent(grant)}/accept`,
          E3AdmitResponseSchema,
          "POST",
          body,
        ),
    },
    run: (id: string, runId: string) =>
      json(`${requestPath(id)}/runs/${encodeURIComponent(runId)}`, E3RunResponseSchema),
    cancelRun: (id: string, runId: string, body: Pick<E3AdmitBody, "requestKey">) =>
      json(
        `${requestPath(id)}/runs/${encodeURIComponent(runId)}/cancel`,
        E3AdmitResponseSchema,
        "POST",
        body,
      ),
    cancelRequest: (id: string, body: Pick<E3AdmitBody, "requestKey" | "expectedVersion">) =>
      json(`${requestPath(id)}/cancel`, RequestResponse, "POST", body),
  };
}
export type WorkflowClient = ReturnType<typeof createWorkflowClient>;
export type WorkflowReading = Awaited<ReturnType<WorkflowClient["e6"]["collaboration"]>>;
export type WorkflowCollaboration = Exclude<WorkflowReading, { result: null }>;
export type WorkflowOperation = <T>(
  label: string,
  execute: (client: WorkflowClient) => Promise<T>,
  apply?: (value: T) => void,
) => Promise<T | undefined>;

export type WorkshopSubmissionSource = Extract<E3SubmissionSource, { kind: "workshop" }>;

export type ReadReferencedPlanTask = (
  reference: ArchitectureTaskReference,
) => Promise<Awaited<ReturnType<WorkflowClient["referencedPlanTask"]>> | undefined>;
