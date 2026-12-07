import { type E2ErrorCode, E2ErrorMessages } from "@crewmunk/contracts";
export class WorkshopError extends Error {
  constructor(readonly code: E2ErrorCode) {
    super(E2ErrorMessages[code]);
  }
}

export function isStorageSpaceError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

export const workshopStatus = {
  CONFLICT: 409,
  PREVIEW_STALE: 409,
  PREVIEW_NOT_CONFIRMED: 409,
  REQUEST_CONFLICT: 409,
  ATTEMPT_IN_PROGRESS: 409,
  REAL_AI_DISABLED: 403,
  LIMIT_EXCEEDED: 413,
  UNSUPPORTED_ATTACHMENT: 415,
  SENSITIVE_CONTENT: 422,
  ARTIFACT_UNAVAILABLE: 409,
  SIMULATION_FAILED: 502,
  SIMULATION_UNCERTAIN: 409,
} as const;
