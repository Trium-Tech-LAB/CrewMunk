import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CapabilitySchema,
  E3ChannelSchema,
  E3ConfigResponseSchema,
  E3Limits,
  E3RoleIdSchema,
  E3RolesResponseSchema,
} from "@crewmunk/contracts";
import type { FastifyInstance } from "fastify";
import { validateArtifactRoot } from "../fixture-e2.js";
import type { IrisConfig } from "../iris.js";
import type { LocalGallery } from "../local-gallery/routes.js";
import {
  exposeProjectCapabilities,
  legacyRun,
  supportsScreenRoutes,
} from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import { FileArtifactStore } from "../workshop/artifacts.js";
import { registerWorkflowDocument } from "./document.js";
import {
  type LocalEffectAdapter,
  createLocalEffectHost,
  registerLocalEffectObservation,
} from "./effect-dispatch.js";
import { registerGitBuilds } from "./git-builds.js";
import { type GitReader, createGitHubReader } from "./git-reader.js";
import {
  GO_PILOT_EXECUTOR_PROTOCOL,
  GO_PILOT_MODE,
  type GoPilotConfig,
  createGoPilotEffectHost,
} from "./go-pilot.js";
import { registerIdeaProjects } from "./idea.js";
import { registerProjectAppRoutes } from "./project-apps.js";
import { registerWorkflowRoutes } from "./routes.js";
import { registerRunRoutes } from "./runs.js";
import { stagingWorkflowPaths, validateStagingWorkflowStorage } from "./staging-storage.js";
import { SnapshotStore, reconcileSnapshots, verifyReferencedSnapshots } from "./storage.js";
import { registerSubmissions } from "./submissions.js";
import { registerTaskBoardRoutes } from "./task-board.js";
import { type RecipeExecutor, WorkflowWorker } from "./worker.js";
export interface E3Options {
  artifactRoot: string;
  stateRoot: string;
  // False only in the E4 Go pilot server mode, which also requires goPilot.
  simulationOnly: boolean;
  goPilot?: GoPilotConfig;
  staging?: true;
  executor?: RecipeExecutor;
  gitReader?: GitReader;
  localEffects?: LocalEffectAdapter;
  parallelWorkers?: true;
  // D11: the staged profile for the solo owner, with idea projects and no Git reader.
  solo?: true;
  // P3: how the API reaches the outside Apps' fixed addresses; tests pass a fake that answers for
  // them. Unset in every server: the real `fetch`.
  appFetch?: typeof fetch;
  // P3 lot E (R08): false turns Code Mode off, so Iris reads by direct typed calls only. Unset in
  // every server.
  codeMode?: false;
}
const roleLabels = {
  product: "Pilotage produit",
  business: "Référent métier",
  design: "Conception et expérience",
  engineering: "Réalisation technique",
  quality: "Qualité et recette",
};
export function registerWorkflow(
  app: FastifyInstance,
  services: ApplicationServices,
  options: E3Options,
  gallery?: LocalGallery,
  iris: IrisConfig | null = null,
) {
  const pilot = options.goPilot;
  if (pilot ? options.simulationOnly !== false : options.simulationOnly !== true)
    throw new Error("Mode E3 local simulé requis.");
  // The pilot executor and the pilot mode only run together, alone, under one worker.
  if ((options.executor?.protocol?.capability === GO_PILOT_MODE) !== Boolean(pilot))
    throw new Error("The E4 Go pilot mode requires its own executor.");
  // D65: the staged team profile may serve it (staging-go-pilot); nothing else joins it.
  if (
    pilot &&
    (options.executor?.protocol !== GO_PILOT_EXECUTOR_PROTOCOL ||
      options.solo ||
      options.localEffects ||
      options.parallelWorkers ||
      gallery)
  )
    throw new Error("The E4 Go pilot mode is incompatible with this profile.");
  if (options.localEffects && (options.staging || !options.executor))
    throw new Error("The local effect fixture requires an explicit local executor.");
  if (options.parallelWorkers && (options.staging || !options.executor)) {
    throw new Error("Parallel workers require an explicit local executor.");
  }
  if (options.solo && !options.staging) throw new Error("Solo mode requires the staged profile.");
  if (options.staging) {
    const paths = stagingWorkflowPaths(options.stateRoot);
    // The Go pilot executor is the one executor staging takes, with its own mode (above).
    if (
      (options.executor && !pilot) ||
      options.gitReader ||
      gallery ||
      options.artifactRoot !== paths.artifactRoot
    )
      throw new Error("Profil E3 de staging incohérent.");
  }
  const store = new SnapshotStore(options.artifactRoot);
  const e2 = options.staging ? undefined : new FileArtifactStore(join(options.artifactRoot, "e2"));
  const effectHost = options.localEffects ? createLocalEffectHost(options.localEffects) : undefined;
  const worker = new WorkflowWorker(
    services,
    store,
    options.executor,
    options.staging,
    effectHost,
    options.parallelWorkers,
    pilot,
  );
  app.addHook("onReady", () =>
    worker.start(async () => {
      if (options.staging) {
        await validateStagingWorkflowStorage(services.pool, options.stateRoot);
      } else {
        await validateArtifactRoot(options.artifactRoot);
        const file = join(options.artifactRoot, ".owner.json");
        const s = await lstat(file);
        if (
          !s.isFile() ||
          s.isSymbolicLink() ||
          (s.mode & 0o777) !== 0o600 ||
          s.uid !== process.getuid?.()
        )
          throw new Error("Marker E3 invalide.");
        const marker = JSON.parse(await readFile(file, "utf8"));
        const identity = await services.pool.query(
          "SELECT instance_id FROM workflow_fixture_identity WHERE fixture_version=3",
        );
        if (
          marker.format !== "crewmunk-e3-artifacts-v1" ||
          identity.rowCount !== 1 ||
          identity.rows[0].instance_id !== marker.instanceId
        )
          throw new Error("Identité E3 incohérente.");
      }
      await store.init();
      // A parallel peer can write a snapshot before its metadata commits.
      if (options.staging || options.parallelWorkers)
        await verifyReferencedSnapshots(services.pool, store);
      else await reconcileSnapshots(services.pool, store);
    }),
  );
  app.addHook("preClose", () => worker.close());
  app.addHook("onRequest", async (request) => {
    if (request.url.startsWith("/api/e3/")) worker.assertHealthy();
  });
  // N/N-1 (contract 2.11): a representation 2 client's strict run schema predates the stop witness.
  app.addHook("preSerialization", async (request, _reply, payload) => {
    if (supportsScreenRoutes(request) || !payload || typeof payload !== "object") return payload;
    const run = (payload as { run?: unknown }).run;
    if (!run || typeof run !== "object" || !("executorCalled" in run)) return payload;
    const { executorCalled: _called, ...legacy } = run as typeof run & {
      state: string;
      reason: unknown;
      receipt: unknown;
    };
    return { ...payload, run: legacyRun(legacy) };
  });
  registerRunRoutes(app, services, store, worker);
  if (effectHost) registerLocalEffectObservation(app, services, effectHost);
  // A manager can record a stuck pilot call as unknown; Go itself has no read-only witness.
  else if (pilot) registerLocalEffectObservation(app, services, createGoPilotEffectHost(pilot));
  // The pilot instance reads no forge: its only external effect is the gated Go call.
  const git = options.staging || pilot ? undefined : (options.gitReader ?? createGitHubReader());
  const checkFailedBuild = git ? registerGitBuilds(app, services, git, store) : undefined;
  // shortcut: the solo audience label follows this start-up profile, not instance_mode read per
  // request, so a `solo:to-team` run while the solo server is up keeps it until restart.
  registerSubmissions(app, services, store, e2, gallery, checkFailedBuild, options.solo === true);
  registerWorkflowRoutes(app, services, store, worker, options.solo === true, iris);
  registerTaskBoardRoutes(app, services, store);
  registerWorkflowDocument(app, services);
  // The pilot instance's only outside effect is the gated Go call: it connects no App.
  if (!pilot) registerProjectAppRoutes(app, services, options.appFetch);
  if (git) registerIdeaProjects(app, services, git);
  else if (options.solo) registerIdeaProjects(app, services, undefined, true);
  const prefix = "/api/e3/projects/:projectId";
  app.get(`${prefix}/config`, { onRequest: services.access.gate() }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    return services.access.transaction(request, projectId, async (client) => {
      const userId = services.access.identity(request).user.id;
      const project = await services.access.projectFor(client, userId, projectId);
      const response = E3ConfigResponseSchema.parse({
        limits: E3Limits,
        roles: E3RoleIdSchema.options.map((id) => ({ id, label: roleLabels[id] })),
        channels: E3ChannelSchema.options.map((id) => ({
          id,
          executionAvailable: id === "application",
        })),
        capabilities: { vocabulary: CapabilitySchema.options, current: project.capabilities },
        policyVersion: "e3-local-v1",
      });
      return {
        ...response,
        capabilities: {
          vocabulary: exposeProjectCapabilities(request, response.capabilities.vocabulary),
          current: exposeProjectCapabilities(request, response.capabilities.current),
        },
        // COLLAB23: whether Iris may draft plans here, for the current client only.
        ...(supportsScreenRoutes(request) && {
          irisPlans: Boolean(iris?.projectIds.includes(projectId)),
        }),
      };
    });
  });
  app.get(`${prefix}/roles`, { onRequest: services.access.gate() }, async (request) => {
    const { projectId } = request.params as { projectId: string };
    return services.access.transaction(request, projectId, async (client) => {
      await services.access.projectFor(
        client,
        services.access.identity(request).user.id,
        projectId,
      );
      const members = await client.query(
        `SELECT u.id,u.name,u.email,ARRAY(SELECT role FROM workflow_role_assignments r WHERE r.project_id=pm.project_id AND r.user_id=u.id ORDER BY role) roles,ARRAY(SELECT capability FROM project_capabilities c WHERE c.project_id=pm.project_id AND c.user_id=u.id ORDER BY capability) capabilities FROM project_memberships pm JOIN "user" u ON u.id=pm.user_id JOIN projects p ON p.id=pm.project_id JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=u.id WHERE pm.project_id=$1 ORDER BY u.id`,
        [projectId],
      );
      const { assignments } = E3RolesResponseSchema.parse({
        assignments: members.rows.map((r) => ({
          user: { id: r.id, name: r.name, email: r.email },
          roles: r.roles,
          capabilities: r.capabilities,
        })),
      });
      return {
        assignments: assignments.map((assignment) => ({
          ...assignment,
          capabilities: exposeProjectCapabilities(request, assignment.capabilities),
        })),
      };
    });
  });
  return {
    store,
    assertHealthy: () => worker.assertHealthy(),
    storageStatus: () => store.storageStatus(),
    async close() {
      await worker.close();
    },
  };
}
