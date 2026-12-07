import { forgeForId } from "@crewmunk/contracts";
import { z } from "zod";

export const forgeTokenEnv = z.string().regex(/^CREWMUNK_(?:GITHUB|GITLAB)_TOKEN_[A-Z0-9_]{1,80}$/);
export function policyPrefix(repositoryId: string) {
  return forgeForId(repositoryId) === "gitlab" ? "CREWMUNK_GITLAB_" : "CREWMUNK_GITHUB_";
}
export function tokenBelongsTo(repositoryId: string, variable?: string) {
  return !variable || variable.startsWith(`${policyPrefix(repositoryId)}TOKEN_`);
}
