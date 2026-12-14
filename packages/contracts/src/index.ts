import { z } from "zod";

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.string().min(1),
  version: z.string().min(1),
});

export * from "./e1.js";

export * from "./e2.js";
export * from "./chat.js";

export * from "./e3.js";
export * from "./git-build.js";
export * from "./pilot.js";

export * from "./e5.js";

export * from "./e6.js";
export * from "./e6-document.js";
export * from "./project-repositories.js";
export * from "./pr-advice.js";
export * from "./github-publication.js";
export * from "./github-tracking.js";

export * from "./forge.js";
export * from "./project-branch-map.js";
export * from "./tolerant.js";
export * from "./model-accounts.js";
export * from "./project-apps.js";
export * from "./app-operations.js";
export * from "./schedules.js";
export * from "./vault.js";
