import { z } from "zod";
import { GitOriginSchema } from "./e3.js";

export const GitlabRepositoryIdSchema = z.string().regex(/^gitlab:[1-9][0-9]{0,19}$/);
export const ForgeRepositoryIdSchema = z.union([
  GitOriginSchema.shape.repositoryId,
  GitlabRepositoryIdSchema,
]);

const gitlabSegment = /^[a-z0-9_][a-z0-9_.-]{0,254}$/i;
export const GitlabNamespaceSchema = z
  .string()
  .max(1000)
  .refine((path) =>
    path
      .split("/")
      .every(
        (part) => gitlabSegment.test(part) && !part.endsWith(".git") && !part.endsWith(".atom"),
      ),
  );
export const ForgeRepositoryPathSchema = z.union([
  GitOriginSchema.shape.repository,
  GitlabNamespaceSchema.refine((path) => path.includes("/")),
]);

export function forgeForId(id: string) {
  return id.startsWith("gitlab:") ? "gitlab" : "github";
}

export function reviewUrl(repositoryId: string, fullName: string, number: number) {
  return forgeForId(repositoryId) === "gitlab"
    ? `https://gitlab.com/${fullName}/-/merge_requests/${number}`
    : `https://github.com/${fullName}/pull/${number}`;
}
