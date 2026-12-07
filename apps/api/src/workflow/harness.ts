import { type Harness, ProjectHarnessResponseSchema } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";

// D34 (ADR-016): a harness is offered, and a run admitted on it, only while one of its
// execution profiles is qualified and enabled.
const OFFERED = "qualified_at IS NOT NULL AND disabled_at IS NULL";
// The same test in SQL, for a harness expression that may be null (no harness named).
export const harnessOfferedSql = (harness: string) =>
  `(${harness} IS NULL OR EXISTS (SELECT 1 FROM execution_profiles offered
     WHERE offered.harness=${harness} AND offered.qualified_at IS NOT NULL
       AND offered.disabled_at IS NULL))`;

// The harness a plan revision written now records (D34, D56 answer 3): the project's default,
// else Pi once a Pi profile is qualified; else none, and the revision runs the instance's own
// profile (OpenCode until Pi qualifies), as revisions did before D34. `project` names the
// projects row of the enclosing query.
export const revisionHarness = (project: string) =>
  `COALESCE(${project}.harness_default,
    (SELECT 'pi' FROM execution_profiles WHERE harness='pi' AND ${OFFERED} LIMIT 1))`;

async function offeredProfiles(c: Pick<PoolClient, "query">) {
  const { rows } = await c.query<{
    harness: Harness;
    model: string;
    effort: "low" | "max" | "not_applicable";
    profile_sha256: string;
    qualified_at: Date;
  }>(
    `SELECT harness,model,effort,profile_sha256,qualified_at FROM execution_profiles
     WHERE ${OFFERED} ORDER BY harness,model,effort,profile_sha256`,
  );
  return rows;
}

export async function qualifiedHarnesses(c: Pick<PoolClient, "query">) {
  return new Set((await offeredProfiles(c)).map((row) => row.harness));
}

// Settings › Harness: the project's choice, what a revision written now records, and the
// qualified profiles a manager may list.
export async function readProjectHarness(
  c: Pick<PoolClient, "query">,
  projectId: string,
  canManage: boolean,
) {
  const {
    rows: [project],
  } = await c.query<{
    harness_default: Harness | null;
    harness_allowed: Harness[];
    current: Harness | null;
  }>(
    `SELECT p.harness_default,p.harness_allowed,${revisionHarness("p")} AS current
     FROM projects p WHERE p.id=$1`,
    [projectId],
  );
  return ProjectHarnessResponseSchema.parse({
    defaultHarness: project?.harness_default ?? null,
    allowed: project?.harness_allowed ?? [],
    current: project?.current ?? null,
    canManage,
    profiles: (await offeredProfiles(c)).map((row) => ({
      harness: row.harness,
      model: row.model,
      effort: row.effort,
      profileSha256: row.profile_sha256,
      qualifiedAt: row.qualified_at.toISOString(),
    })),
  });
}

// The harness a task runs on: its own, else the one its revision recorded; null when neither
// names one.
export async function plannedHarness(
  c: Pick<PoolClient, "query">,
  task: { harness?: Harness | undefined },
  { requestId, revision }: { requestId: string; revision: number },
) {
  if (task.harness) return task.harness;
  const {
    rows: [plan],
  } = await c.query<{ harness: Harness | null }>(
    "SELECT harness FROM workflow_plans WHERE request_id=$1 AND revision=$2",
    [requestId, revision],
  );
  return plan?.harness ?? null;
}

// A simulation instance runs no harness: it admits a task whose planned harness is still offered
// and never stands in another one for it. The share lock makes a disable wait for the admission.
export async function harnessOffered(c: Pick<PoolClient, "query">, harness: Harness | null) {
  if (harness === null) return true;
  const { rowCount } = await c.query(
    `SELECT 1 FROM execution_profiles WHERE harness=$1 AND ${OFFERED} FOR SHARE`,
    [harness],
  );
  return Boolean(rowCount);
}
