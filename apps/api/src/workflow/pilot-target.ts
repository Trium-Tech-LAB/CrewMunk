import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  GitOriginSchema,
  type PilotProposal,
  PilotProposalSchema,
  PilotSiteOriginSchema,
  PilotVersionSchema,
} from "@crewmunk/contracts";
import { z } from "zod";
const key = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const project = z.strictObject({
  branch: GitOriginSchema.shape.branch,
  operators: z.array(z.string().min(1).max(128)).min(1).max(64),
  readKey: key,
});
export const PilotConfigSchema = z
  .strictObject({
    id: z.uuid(),
    port: z.int().min(1024).max(65535),
    sshHost: z
      .string()
      .max(253)
      .regex(/^(?:[a-z_][a-z0-9_-]*@)?[a-z0-9][a-z0-9.-]*$/i)
      .optional(),
    publicSites: z.record(z.uuid(), PilotSiteOriginSchema).optional(),
    controlKey: key,
    projects: z.record(z.uuid(), project),
  })
  .refine((c) => {
    const keys = [c.controlKey, ...Object.values(c.projects).map((p) => p.readKey)];
    return new Set(keys).size === keys.length;
  });
export type PilotConfig = z.infer<typeof PilotConfigSchema>;
export function readPilotConfig(directory: string) {
  if (!isAbsolute(directory)) throw Error("Répertoire pilote absolu requis.");
  const dir = lstatSync(directory);
  const path = join(directory, "pilot.json");
  const file = lstatSync(path);
  if (
    !dir.isDirectory() ||
    !file.isFile() ||
    file.size > 256 * 1024 ||
    dir.uid !== process.getuid?.() ||
    file.uid !== dir.uid ||
    ((dir.mode | file.mode) & 0o077) !== 0
  )
    throw Error("Configuration privée du pilote requise.");
  return PilotConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
export const maxPage = 512 * 1024;
export const pageDigest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const pilotPolicy =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
export const ServedVersionSchema = PilotVersionSchema.extend({ operationId: z.uuid() });
export type ServedVersion = z.infer<typeof ServedVersionSchema>;
export const TargetCommandSchema = PilotProposalSchema.extend({
  html: z.string().min(1).max(maxPage).optional(),
});
const source = (c: PilotConfig, p: string) => `http://127.0.0.1:${c.port}/sites/${p}/`;
export type Observation =
  | { state: "unknown" | "empty" }
  | { state: "live"; version: ServedVersion; html: string };
export async function observePilot(c: PilotConfig, p: string): Promise<Observation> {
  try {
    const project = c.projects[p];
    if (!project) return { state: "unknown" };
    const res = await fetch(source(c, p), {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
      headers: {
        Authorization: `Basic ${Buffer.from(`pilote:${project.readKey}`).toString("base64")}`,
      },
    });
    if (
      res.headers.get("x-pilot-environment") !== c.id ||
      res.headers.get("x-pilot-project") !== p
    ) {
      await res.body?.cancel();
      return { state: "unknown" };
    }
    if (res.status === 204) return { state: "empty" };
    const length = Number(res.headers.get("content-length"));
    if (
      !res.ok ||
      !res.body ||
      res.headers.get("content-encoding") ||
      res.headers.get("content-type") !== "text/html; charset=utf-8" ||
      length < 1 ||
      length > maxPage
    ) {
      await res.body?.cancel();
      return { state: "unknown" };
    }
    const parsed = ServedVersionSchema.safeParse({
      operationId: res.headers.get("x-pilot-operation"),
      buildId: res.headers.get("x-pilot-build"),
      sha: res.headers.get("x-pilot-commit"),
      sha256: res.headers.get("x-pilot-sha256"),
    });
    if (!parsed.success) {
      await res.body.cancel();
      return { state: "unknown" };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length !== length || pageDigest(bytes) !== parsed.data.sha256)
      return { state: "unknown" };
    return { state: "live", version: parsed.data, html: bytes.toString("utf8") };
  } catch {
    return { state: "unknown" };
  }
}
export async function switchPilot(
  c: PilotConfig,
  p: string,
  command: PilotProposal,
  html?: string,
) {
  const response = await fetch(source(c, p), {
    method: "PUT",
    redirect: "error",
    signal: AbortSignal.timeout(4500),
    headers: { authorization: `Bearer ${c.controlKey}`, "content-type": "application/json" },
    body: JSON.stringify({ ...command, html }),
  });
  const refusedBeforeWrite =
    response.status === 503 &&
    response.headers.get("x-pilot-environment") === c.id &&
    response.headers.get("x-pilot-project") === p &&
    response.headers.get("x-pilot-refused-operation") === command.id;
  await response.body?.cancel();
  return refusedBeforeWrite ? "not_applied" : "unknown";
}
