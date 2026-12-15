import { readFileSync } from "node:fs";
import { HealthResponseSchema, forgeForId } from "@crewmunk/contracts";
import { assertDatabaseMigrationsCurrent } from "@crewmunk/db";
import Fastify, { type FastifyInstance } from "fastify";
import { E1Error } from "./access.js";
import { type E1RuntimeConfig, clientIp } from "./auth.js";
import { registerSchedules } from "./chat-schedules.js";
import { registerChat } from "./chat.js";
import { registerE1 } from "./e1.js";
import { registerE6Stream } from "./e6-stream.js";
import type { PrReviewServices } from "./github-pr-reviews.js";
import { irisConfigFromEnv } from "./iris.js";
import { type LocalGallery, registerLocalGallery } from "./local-gallery/routes.js";
import { registerProjectRepositories } from "./project-repositories.js";
import { registerProjectTestSettings } from "./project-test-settings.js";
import { registerR0Merges } from "./r0-merges.js";
import { clientKey, windowLimiter } from "./rate-limit.js";
import { createApplicationServices, createRuntimeDatabase } from "./services.js";
import { parseSimulationAdmissionLimit } from "./simulation-admissions.js";
import { forgeDirectory, forgeProvisioner } from "./workflow/forge-connections.js";
import { type GithubDirectory, configuredGithubDirectory } from "./workflow/git-reader.js";
import { createGithubProvisioner } from "./workflow/github-creation.js";
import { createGithubIntegration } from "./workflow/github-integration.js";
import { createGithubPr } from "./workflow/github-pr.js";
import { createGithubPublication } from "./workflow/github-publication.js";
import { createGitlabProvisioner } from "./workflow/gitlab-creation.js";
import { createGitlabDirectory } from "./workflow/gitlab-directory.js";
import { createGitlabIntegration } from "./workflow/gitlab-integration.js";
import { createGitlabPr } from "./workflow/gitlab-pr.js";
import { createGitlabPublication } from "./workflow/gitlab-publication.js";
import { type E3Options, registerWorkflow } from "./workflow/index.js";
import { createPrModel } from "./workflow/pr-model.js";
import { dto } from "./workflow/request-view.js";
import { registerVaultRoutes } from "./workflow/vault.js";
import { type E2Options, registerWorkshop } from "./workshop/index.js";

const SERVICE_NAME = "api";
const SERVICE_VERSION = "0.0.0";
const READINESS_QUERY = { text: "SELECT 1", query_timeout: 2_000 };
// P5: a host install (infra/install-host-release.mjs) leaves its commit at the slot's root, and
// /readyz names it so the host updater tells apart two releases that share one schema.
const RELEASE_COMMIT = (() => {
  try {
    const marker = new URL("../../../.crewmunk-host-install.json", import.meta.url);
    const { commit } = JSON.parse(readFileSync(marker, "utf8"));
    return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
})();

export function buildApp(
  options?: E1RuntimeConfig,
  e2?: E2Options,
  e3?: E3Options,
  e5?: LocalGallery,
  optedSimulationAdmissionLimit?: number | string,
  githubDirectory: GithubDirectory = configuredGithubDirectory,
  githubProvisioner = createGithubProvisioner(),
  prReviews: PrReviewServices = { github: createGithubPr(), model: createPrModel() },
  publication = createGithubPublication(),
  integration = createGithubIntegration(),
  gitlab = {
    directory: createGitlabDirectory(),
    provisioner: createGitlabProvisioner(),
    pr: createGitlabPr(),
    publication: createGitlabPublication(),
    integration: createGitlabIntegration(),
  },
): FastifyInstance {
  // E2 preClose durably cancels owned work before Fastify closes its HTTP sockets.
  // A held wait must not keep server.close (and the advisory lease) draining forever.
  // Solo (D11): the default only sweeps connections idle at the instant of the close, so one busy
  // then lingers for the 72 s keep-alive timeout, past a stop the desktop app waits on. One local
  // owner: cutting a request at a stop is fine (team servers still drain theirs). Its handler can
  // outlive the close and meet an ended pool; preClose drains the worker and chat learning first.
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024,
    ...(e2 || options?.mode === "solo" ? { forceCloseConnections: true } : {}),
  });

  // L3: without the HTTPS facade the API answers loopback names only, so a page whose name
  // resolves to 127.0.0.1 (DNS rebinding) cannot reach it. The port is not checked.
  if (options && options.webTransport !== "tls-proxy")
    app.addHook("onRequest", async (request) => {
      if (!["127.0.0.1", "localhost", "[::1]"].includes(request.hostname))
        throw new E1Error("FORBIDDEN");
    });

  // M4: unauthenticated routes are limited per client behind the facade (Cf-Connecting-Ip, as
  // sign-in) and in one shared bucket without it. A team's desktop probes stay far below.
  if (options?.webTransport === "tls-proxy") {
    const open = new Set(["/healthz", "/readyz", "/storagez", "/api/desktop"]);
    const limiter = windowLimiter(60_000);
    app.addHook("onRequest", async (request, reply) => {
      if (!open.has(request.routeOptions.url ?? "")) return;
      const header = request.headers["cf-connecting-ip"];
      const ip = clientIp(typeof header === "string" ? header : undefined);
      const wait = ip ? limiter.hit(clientKey(ip), 120) : limiter.hit("", 1200);
      if (wait)
        return reply
          .code(429)
          .header("Cache-Control", "no-store")
          .header("Retry-After", String(wait))
          .send({ status: "rate_limited" });
    });
  }

  app.get("/healthz", async () =>
    HealthResponseSchema.parse({
      status: "ok",
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
    }),
  );

  if (e5 && (!options || !e3)) throw new Error("Contexte local E5 invalide.");
  if (e2 && !options) throw new Error("Configuration E2 locale requise.");
  const staging = e3?.staging === true;
  const solo = options?.mode === "solo";
  if (staging && ((options?.webTransport !== "tls-proxy" && !solo) || e2 || e5))
    throw new Error("Le staging E3 requiert la façade HTTPS.");
  // D11: solo runs the staged workflow profile only (no workshop, gallery, forge or Git build).
  if ((solo && (e2 || e5 || (e3 && !e3.solo))) || (e3?.solo && !solo))
    throw new Error("Solo mode requires the staged workflow profile.");
  const simulationAdmissionLimit = parseSimulationAdmissionLimit(optedSimulationAdmissionLimit);
  const services = options
    ? createApplicationServices(options, simulationAdmissionLimit)
    : undefined;
  if (services && options?.webTransport === "tls-proxy" && !e5)
    app.addHook("onReady", () => assertDatabaseMigrationsCurrent(services.pool));
  const workshop = e2 && services ? registerWorkshop(app, services, e2) : undefined;
  // M2 lot 2: Iris's real calls stay off unless CREWMUNK_IRIS_REAL_CALLS=1 (IRIS_CHAT_REAL_RUN.md):
  // her Chat replies and, COLLAB23, her plan drafts.
  const iris = services ? irisConfigFromEnv(process.env) : null;
  const workflow = e3 && services ? registerWorkflow(app, services, e3, e5, iris) : undefined;
  app.get("/readyz", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (RELEASE_COMMIT) reply.header("X-Crewmunk-Release", RELEASE_COMMIT);
    try {
      if (services) {
        await services.pool.query(READINESS_QUERY);
        workflow?.assertHealthy();
        return { status: "ready" };
      }
    } catch {
      // PostgreSQL errors can contain private details.
    }
    return reply.code(503).send({ status: "not_ready" });
  });
  app.get("/storagez", async (_request, reply) => {
    const states = await Promise.all([workshop?.storageStatus(), workflow?.storageStatus()]);
    const status = states.includes("pressure")
      ? "pressure"
      : states.includes("unknown")
        ? "unknown"
        : states.includes("ready")
          ? "ready"
          : "not_configured";
    return reply
      .header("Cache-Control", "no-store")
      .code(status === "ready" ? 200 : 503)
      .send({ status });
  });
  if (options && services) {
    registerE1(app, services, options);
    registerProjectTestSettings(app, services.access);
    // D32: every mode (team, solo, staging) has the private Chat threads.
    const turns = registerChat(
      app,
      services.access,
      services.pool,
      iris,
      undefined,
      e3?.appFetch,
      e3?.codeMode === false ? null : undefined,
    );
    // P3 lot F1: the person's own reminders, run by this server while it runs; lot F2: and their
    // scheduled reads, which Iris answers through Chat.
    registerSchedules(app, services.access, services.pool, turns);
    // P3 lot G: every secret the project relies on and who holds it, read only.
    registerVaultRoutes(app, services, iris);
    if (!staging) {
      // Commit remote dispatch intents independently while the request transaction holds its authority locks.
      const publicationJournal = workflow && createRuntimeDatabase(options).pool;
      if (publicationJournal) app.addHook("onClose", () => publicationJournal.end());
      const plan =
        workflow &&
        ((c: Parameters<typeof dto>[0], project: string, request: string, actor: string) =>
          dto(c, workflow.store, services, project, request, actor));
      const directory = forgeDirectory(githubDirectory, gitlab.directory);
      const tracking = publicationJournal && {
        github: integration,
        gitlab: gitlab.integration,
        journal: publicationJournal,
        audience: (repo: Parameters<typeof gitlab.pr.audience>[0], token?: string) =>
          (forgeForId(repo.id) === "gitlab" ? gitlab.pr : prReviews.github).audience(repo, token),
      };
      registerProjectRepositories(
        app,
        services,
        directory,
        forgeProvisioner(githubProvisioner, gitlab.provisioner),
        e3 && prReviews,
        plan &&
          publicationJournal && {
            journal: publicationJournal,
            github: publication,
            audience: prReviews.github.audience,
            plan,
          },
        tracking,
        {
          prReviews: e3 && { github: gitlab.pr, model: prReviews.model },
          publications: plan &&
            publicationJournal && {
              journal: publicationJournal,
              github: gitlab.publication,
              audience: gitlab.pr.audience,
              plan,
            },
        },
      );
      if (plan && tracking) registerR0Merges(app, { app: services, directory, tracking, plan });
    }
    if (e5) {
      registerLocalGallery(app, services, e5);
      if (e5.corrected) registerE6Stream(app, services, e5.fixture.projects.a);
    } else if (options.webTransport === "tls-proxy") {
      registerE6Stream(app, services);
    }
    app.addHook("onClose", async () => {
      try {
        await workflow?.close();
        await workshop?.close();
      } finally {
        await services.pool.end();
      }
    });
  }
  return app;
}

export function buildGalleryRecoveryApp(options: E1RuntimeConfig, gallery: LocalGallery) {
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });
  const services = createApplicationServices(options);
  app.addHook("onClose", () => services.pool.end());
  registerE1(app, services, options, "recovery");
  registerLocalGallery(app, services, gallery, "recovery");
  return { inject: app.inject.bind(app), close: () => app.close() };
}
