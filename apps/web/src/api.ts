import {
  AcceptInvitationResponseSchema,
  CapabilityGrantsResponseSchema,
  type ChangeCapabilityBody,
  ChangeCapabilityBodySchema,
  ChangeCapabilityResponseSchema,
  type CreateGitProjectBody,
  type CreateIdeaProjectBody,
  CreateInvitationResponseSchema,
  type E2ErrorCode,
  type E3ErrorCode,
  E3ErrorResponseSchema,
  E6MemoryIndexBodySchema,
  E6MemoryIndexResponseSchema,
  ErrorResponseSchema,
  GitBranchesResponseSchema,
  GitRepositoriesResponseSchema,
  type IdeaBriefResponse,
  IdeaBriefResponseSchema,
  IdeaOrganizationsResponseSchema,
  LoginResponseSchema,
  LogoutResponseSchema,
  MembersResponseSchema,
  PeopleResponseSchema,
  ProjectAccessAuditResponseSchema,
  ProjectHarnessResponseSchema,
  type ProjectPhase,
  ProjectResponseSchema,
  type ProjectTestMode,
  ProjectTestSettingsSchema,
  ProjectsResponseSchema,
  RemoveMembershipResponseSchema,
  SecondFactorEnrolmentSchema,
  SecondFactorStepSchema,
  SessionResponseSchema,
  type SetAccessLevelBody,
  SetAccessLevelResponseSchema,
  SetFormalApprovalRolesResponseSchema,
  SetMemberLabelResponseSchema,
  type SetProjectHarnessBody,
  SetProjectHarnessBodySchema,
  SetProjectPhaseBodySchema,
  type UpdateIdeaBriefBody,
  UpdateProjectTestSettingsBodySchema,
  WorkflowProofRepresentation,
} from "@crewmunk/contracts";
import { errorMessage, t } from "./i18n";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: E2ErrorCode | E3ErrorCode | "UNAVAILABLE",
    message: string,
  ) {
    super(message);
  }
}

type ErrorParser = {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: { error: { code: E2ErrorCode | E3ErrorCode; message: string } } }
    | { success: false };
};

export async function requestResponse(
  url: string,
  signal: AbortSignal,
  method = "GET",
  body?: unknown,
  errorSchema: ErrorParser = ErrorResponseSchema,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: {
        "x-crewmunk-project-representation": "3",
        [WorkflowProofRepresentation.header]: WorkflowProofRepresentation.version,
        ...(method === "GET"
          ? {}
          : {
              "x-crewmunk-csrf": "1",
              ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ApiError(0, "UNAVAILABLE", t("error.UNAVAILABLE"));
  }
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null);
    const parsed = errorSchema.safeParse(data);
    if (parsed.success)
      throw new ApiError(
        response.status,
        parsed.data.error.code,
        errorMessage(parsed.data.error.code, parsed.data.error.message),
      );
    throw new ApiError(response.status, "UNAVAILABLE", t("error.UNAVAILABLE.invalidResponse"));
  }
  return response;
}

export async function requestJson<T>(
  url: string,
  schema: { parse(value: unknown): T },
  signal: AbortSignal,
  method = "GET",
  body?: unknown,
  errorSchema: ErrorParser = ErrorResponseSchema,
): Promise<T> {
  const response = await requestResponse(url, signal, method, body, errorSchema);
  const data: unknown = await response.json().catch(() => null);
  try {
    return schema.parse(data);
  } catch {
    throw new ApiError(0, "UNAVAILABLE", t("error.UNAVAILABLE.unrecognizedResponse"));
  }
}

function request<T>(
  path: string,
  schema: { parse(value: unknown): T },
  signal: AbortSignal,
  method = "GET",
  body?: unknown,
): Promise<T> {
  return requestJson(`/api/e1${path}`, schema, signal, method, body);
}

export const api = {
  gitRepositories: (organizationId: string, signal: AbortSignal) =>
    requestJson(
      `/api/e3/git/repositories?${new URLSearchParams({ organizationId })}`,
      GitRepositoriesResponseSchema,
      signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ),
  gitBranches: (organizationId: string, repository: string, signal: AbortSignal) =>
    requestJson(
      `/api/e3/git/branches?${new URLSearchParams({ organizationId, repository })}`,
      GitBranchesResponseSchema,
      signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ),
  createGitProject: (body: CreateGitProjectBody, signal: AbortSignal) =>
    requestJson(
      "/api/e3/git/projects",
      ProjectResponseSchema,
      signal,
      "POST",
      body,
      E3ErrorResponseSchema,
    ),
  readableIdeaBrief: async (id: string, signal: AbortSignal): Promise<IdeaBriefResponse | null> => {
    try {
      return await api.ideaBrief(id, signal);
    } catch (cause) {
      if (signal.aborted || (cause instanceof ApiError && cause.status === 401)) throw cause;
      // A missing project setup route and revoked project access can both return 404.
      if (cause instanceof ApiError && [403, 404].includes(cause.status))
        await api.project(id, signal);
      return null;
    }
  },
  ideaOrganizations: async (signal: AbortSignal) => {
    try {
      return await requestJson(
        "/api/e3/idea/organizations",
        IdeaOrganizationsResponseSchema,
        signal,
      );
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) return null;
      throw cause;
    }
  },
  createIdeaProject: (body: CreateIdeaProjectBody, signal: AbortSignal) =>
    requestJson(
      "/api/e3/idea/projects",
      ProjectResponseSchema,
      signal,
      "POST",
      body,
      E3ErrorResponseSchema,
    ),
  ideaBrief: (id: string, signal: AbortSignal, update?: UpdateIdeaBriefBody) =>
    requestJson(
      `/api/e3/projects/${encodeURIComponent(id)}/idea`,
      IdeaBriefResponseSchema,
      signal,
      update ? "PUT" : "GET",
      update,
      E3ErrorResponseSchema,
    ),
  session: (signal: AbortSignal) => request("/session", SessionResponseSchema, signal),
  login: (email: string, password: string, signal: AbortSignal) =>
    request("/login", LoginResponseSchema, signal, "POST", { email, password }),
  secondFactor: (kind: "totp" | "recovery", code: string, signal: AbortSignal) =>
    request("/login/second-factor", SessionResponseSchema, signal, "POST", { kind, code }),
  enrolSecondFactor: (password: string, token: string, signal: AbortSignal) =>
    request("/second-factor/enrol", SecondFactorEnrolmentSchema, signal, "POST", {
      password,
      ...(token && { token }),
    }),
  confirmSecondFactor: (code: string, signal: AbortSignal) =>
    request("/second-factor/confirm", SessionResponseSchema, signal, "POST", { code }),
  resetSecondFactor: (
    password: string,
    kind: "totp" | "recovery",
    code: string,
    signal: AbortSignal,
  ) =>
    request("/second-factor/reset", SecondFactorStepSchema, signal, "POST", {
      password,
      kind,
      code,
    }),
  logout: (signal: AbortSignal) => request("/logout", LogoutResponseSchema, signal, "POST", {}),
  projects: (signal: AbortSignal) => request("/projects", ProjectsResponseSchema, signal),
  project: (id: string, signal: AbortSignal) =>
    request(`/projects/${encodeURIComponent(id)}`, ProjectResponseSchema, signal),
  testSettings: (id: string, signal: AbortSignal) =>
    request(`/projects/${encodeURIComponent(id)}/test-settings`, ProjectTestSettingsSchema, signal),
  // E10 lot 5: the project's switch for the deployment's memory index (Hindsight).
  memoryIndex: (id: string, signal: AbortSignal) =>
    requestJson(
      `/api/e6/projects/${encodeURIComponent(id)}/memory-index`,
      E6MemoryIndexResponseSchema,
      signal,
    ),
  setMemoryIndex: (id: string, enabled: boolean, signal: AbortSignal) =>
    requestJson(
      `/api/e6/projects/${encodeURIComponent(id)}/memory-index`,
      E6MemoryIndexResponseSchema,
      signal,
      "PUT",
      E6MemoryIndexBodySchema.parse({ enabled }),
      E3ErrorResponseSchema,
    ),
  setTestSettings: (
    id: string,
    mode: ProjectTestMode,
    expectedRevision: number,
    signal: AbortSignal,
  ) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/test-settings`,
      ProjectTestSettingsSchema,
      signal,
      "PUT",
      UpdateProjectTestSettingsBodySchema.parse({ mode, expectedRevision }),
      E3ErrorResponseSchema,
    ),
  members: (id: string, signal: AbortSignal) =>
    request(`/projects/${encodeURIComponent(id)}/members`, MembersResponseSchema, signal),
  accessAudit: (id: string, signal: AbortSignal) =>
    request(
      `/projects/${encodeURIComponent(id)}/access-audit`,
      ProjectAccessAuditResponseSchema,
      signal,
    ),
  invite: (id: string, targetEmail: string, signal: AbortSignal, canContribute = false) =>
    request(
      `/projects/${encodeURIComponent(id)}/invitations`,
      CreateInvitationResponseSchema,
      signal,
      "POST",
      canContribute ? { targetEmail, canContribute } : { targetEmail },
    ),
  accept: (token: string, signal: AbortSignal) =>
    request("/invitations/accept", AcceptInvitationResponseSchema, signal, "POST", { token }),
  capabilityGrants: (id: string, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/capability-grants`,
      CapabilityGrantsResponseSchema,
      signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ),
  changeCapability: (id: string, userId: string, body: ChangeCapabilityBody, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/capabilities`,
      ChangeCapabilityResponseSchema,
      signal,
      "POST",
      ChangeCapabilityBodySchema.parse(body),
      E3ErrorResponseSchema,
    ),
  // D37 and D33 (representation 3); the solo server refuses the people routes.
  people: (id: string, signal: AbortSignal) =>
    request(`/projects/${encodeURIComponent(id)}/people`, PeopleResponseSchema, signal),
  setAccessLevel: (id: string, userId: string, body: SetAccessLevelBody, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/access-level`,
      SetAccessLevelResponseSchema,
      signal,
      "PUT",
      body,
      E3ErrorResponseSchema,
    ),
  setMemberLabel: (id: string, userId: string, label: string | null, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/label`,
      SetMemberLabelResponseSchema,
      signal,
      "PUT",
      { label },
      E3ErrorResponseSchema,
    ),
  setPhase: (id: string, phase: ProjectPhase, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/phase`,
      SetProjectPhaseBodySchema,
      signal,
      "PUT",
      { phase },
      E3ErrorResponseSchema,
    ),
  // D34: the project's harnesses; every member reads them, an access manager sets them.
  harness: (id: string, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/harness`,
      ProjectHarnessResponseSchema,
      signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ),
  setHarness: (id: string, body: SetProjectHarnessBody, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/harness`,
      ProjectHarnessResponseSchema,
      signal,
      "PUT",
      SetProjectHarnessBodySchema.parse(body),
      E3ErrorResponseSchema,
    ),
  setFormalApprovalRoles: (id: string, enabled: boolean, signal: AbortSignal) =>
    requestJson(
      `/api/e1/projects/${encodeURIComponent(id)}/formal-approval-roles`,
      SetFormalApprovalRolesResponseSchema,
      signal,
      "PUT",
      { enabled },
      E3ErrorResponseSchema,
    ),
  remove: (id: string, userId: string, signal: AbortSignal) =>
    request(
      `/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      RemoveMembershipResponseSchema,
      signal,
      "DELETE",
    ),
};
