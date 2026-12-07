import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { type Pool, type PoolClient, assertDatabaseMigrationsCurrent } from "@crewmunk/db";
import { initializeWorkflowQueue } from "@crewmunk/domain";
import { z } from "zod";
import { ownerOnlyOrUnderLocalAppData } from "../owner-only.js";
import { syncPath } from "../sync-path.js";

const markerName = ".workflow-runtime.json";
const markerSchema = z.strictObject({
  format: z.literal("crewmunk-e3-runtime-v1"),
  instanceId: z.uuidv4(),
  stateRootSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
type Marker = z.infer<typeof markerSchema>;
type Identity = Omit<Marker, "format">;

const invalidStorage = () => new Error("Stockage E3 staging absent ou incohérent.");

export function stagingWorkflowPaths(stateRoot: string) {
  if (!isAbsolute(stateRoot) || resolve(stateRoot) !== stateRoot || stateRoot === "/")
    throw invalidStorage();
  return { stateRoot, artifactRoot: join(stateRoot, "artifacts") };
}

async function inspect(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function privateDirectory(path: string) {
  const info = await inspect(path);
  if (!info) return false;
  if (
    !info.isDirectory() ||
    !ownerOnlyOrUnderLocalAppData(path, info, 0o700, 0o7777) ||
    (await realpath(path)) !== path
  )
    throw invalidStorage();
  return true;
}

async function verifiedPaths(stateRoot: string) {
  const paths = stagingWorkflowPaths(stateRoot);
  if (!(await privateDirectory(paths.stateRoot))) throw invalidStorage();
  return paths;
}

async function markerAt(artifactRoot: string) {
  if (!(await privateDirectory(artifactRoot))) return undefined;
  const path = join(artifactRoot, markerName);
  if (!(await inspect(path))) return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      !ownerOnlyOrUnderLocalAppData(path, stat, 0o600, 0o7777) ||
      stat.size > 512
    )
      throw invalidStorage();
    return markerSchema.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

function pathDigest(stateRoot: string) {
  return createHash("sha256").update(stateRoot).digest("hex");
}

async function databaseIdentity(connection: Pool | PoolClient): Promise<Identity | undefined> {
  const { rows } = await connection.query<Identity>(
    `SELECT instance_id AS "instanceId", state_root_sha256 AS "stateRootSha256"
     FROM public.workflow_runtime_identity WHERE singleton`,
  );
  return rows[0];
}

function requireMatch(identity: Identity | undefined, marker: Marker, digest: string) {
  if (
    !identity ||
    identity.stateRootSha256 !== digest ||
    marker.stateRootSha256 !== digest ||
    marker.instanceId !== identity.instanceId
  )
    throw invalidStorage();
}

async function volumeReferences(connection: Pool | PoolClient) {
  const { rows } = await connection.query<{
    fixture: boolean;
    workflowFiles: boolean;
    workshopFiles: boolean;
  }>(`
    SELECT EXISTS (SELECT 1 FROM public.workflow_fixture_identity) AS fixture,
           EXISTS (SELECT 1 FROM public.workflow_requests)
             OR EXISTS (SELECT 1 FROM public.workflow_submission_previews) AS "workflowFiles",
           EXISTS (SELECT 1 FROM public.workshop_attachments) AS "workshopFiles"
  `);
  const references = rows[0];
  if (!references || references.fixture) throw invalidStorage();
  return references;
}

async function requireReferencedDirectories(connection: Pool | PoolClient, artifactRoot: string) {
  const { workflowFiles, workshopFiles } = await volumeReferences(connection);
  const expected = [
    ...(workflowFiles ? [join(artifactRoot, "blobs")] : []),
    ...(workshopFiles ? [join(artifactRoot, "e2", "blobs")] : []),
  ];
  for (const path of expected) {
    if (!(await privateDirectory(path)) || (await readdir(path)).length === 0)
      throw invalidStorage();
  }
}

/** The workflow worker owns its PostgreSQL lease while validating and using these paths. */
export async function validateStagingWorkflowStorage(pool: Pool, stateRoot: string) {
  const paths = await verifiedPaths(stateRoot);
  const marker = await markerAt(paths.artifactRoot);
  if (!marker) throw invalidStorage();
  requireMatch(await databaseIdentity(pool), marker, pathDigest(paths.stateRoot));
  await requireReferencedDirectories(pool, paths.artifactRoot);
  return paths;
}

function pendingName(instanceId: string) {
  return `.workflow-runtime-${instanceId}.pending`;
}

async function publishMarker(artifactRoot: string, identity: Identity) {
  const pending = join(artifactRoot, pendingName(identity.instanceId));
  const file = await open(
    pending,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.chmod(0o600);
    await file.writeFile(JSON.stringify({ format: "crewmunk-e3-runtime-v1", ...identity }));
    await file.sync();
    await link(pending, join(artifactRoot, markerName));
  } finally {
    await file.close();
    await unlink(pending);
  }
  await syncPath(artifactRoot, true);
}

async function attachEmptyVolume(
  client: PoolClient,
  paths: ReturnType<typeof stagingWorkflowPaths>,
  digest: string,
  stored: Identity | undefined,
) {
  const { workflowFiles, workshopFiles } = await volumeReferences(client);
  if (workflowFiles || workshopFiles) throw invalidStorage();
  const names = await readdir(paths.stateRoot);
  if (names.some((name) => name !== "artifacts") || (!stored && names.length !== 0))
    throw invalidStorage();

  const identity = stored ?? { instanceId: randomUUID(), stateRootSha256: digest };
  if (await privateDirectory(paths.artifactRoot)) {
    const temporary = pendingName(identity.instanceId);
    const entries = await readdir(paths.artifactRoot);
    if (entries.some((entry) => entry !== temporary)) throw invalidStorage();
    if (entries.length) {
      const path = join(paths.artifactRoot, temporary);
      const info = await lstat(path);
      if (!info.isFile() || !ownerOnlyOrUnderLocalAppData(path, info, 0o600, 0o7777))
        throw invalidStorage();
      await unlink(path);
    }
  }
  if (!stored) {
    await client.query(
      "INSERT INTO public.workflow_runtime_identity(instance_id, state_root_sha256) VALUES($1,$2)",
      [identity.instanceId, identity.stateRootSha256],
    );
  }
  if (!(await privateDirectory(paths.artifactRoot))) {
    await mkdir(paths.artifactRoot, { mode: 0o700 });
    await syncPath(paths.stateRoot, true);
  }
  await publishMarker(paths.artifactRoot, identity);
}

export async function initializeStagingWorkflowStorage(pool: Pool, stateRoot: string) {
  const paths = await verifiedPaths(stateRoot);
  const client = await pool.connect();
  let lost = false;
  const loseLease = () => {
    lost = true;
  };
  client.on("error", loseLease);
  client.on("end", loseLease);
  try {
    const { rows } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('crewmunk-e3-worker-v1')) AS acquired",
    );
    if (!rows[0]?.acquired) throw new Error("Le runtime E3 est déjà actif.");
    await assertDatabaseMigrationsCurrent(pool);
    const digest = pathDigest(paths.stateRoot);
    const [identity, marker] = await Promise.all([
      databaseIdentity(client),
      markerAt(paths.artifactRoot),
    ]);
    if (identity && identity.stateRootSha256 !== digest) throw invalidStorage();
    if (lost) throw invalidStorage();
    if (marker) {
      requireMatch(identity, marker, digest);
      await requireReferencedDirectories(client, paths.artifactRoot);
    } else {
      await attachEmptyVolume(client, paths, digest, identity);
    }
    if (lost) throw invalidStorage();
    await initializeWorkflowQueue(client);
    if (lost) throw invalidStorage();
    return paths;
  } finally {
    client.removeListener("error", loseLease);
    client.removeListener("end", loseLease);
    client.release(true);
  }
}
