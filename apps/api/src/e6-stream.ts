import { ProjectIdParamsSchema } from "@crewmunk/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { E1Error } from "./access.js";
import type { ApplicationServices } from "./services.js";

// Other projects must not saturate a project's live updates: the process ceiling never
// refuses a project's first stream, and the identity cap bounds what that exemption admits.
const MAX_STREAMS = 24;
const MAX_STREAMS_PER_PROJECT = 6;
const MAX_STREAMS_PER_IDENTITY = 2;
const revisionTables = [
  "workflow_requests",
  "workflow_role_assignments",
  "workflow_authority_versions",
  "project_capabilities",
  "e5_local_gallery_events",
  "e6_local_gallery_selections",
] as const;

export function registerE6Stream(
  app: FastifyInstance,
  services: ApplicationServices,
  galleryProjectId?: string,
) {
  const streams = new Map<() => void, { projectId: string; actorId: string; connected: boolean }>();
  let closing = false;
  if (galleryProjectId !== undefined) {
    app.addHook("onReady", async () => {
      await services.pool.query(`
      CREATE TABLE IF NOT EXISTS e6_local_project_revisions (
        project_id uuid PRIMARY KEY REFERENCES projects(id),
        revision bigint NOT NULL CHECK (revision > 0)
      );
      CREATE OR REPLACE FUNCTION e6_local_bump_project_revision()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE project uuid;
      BEGIN
        IF TG_OP = 'DELETE' THEN project := OLD.project_id;
        ELSE project := NEW.project_id;
        END IF;
        PERFORM id FROM projects WHERE id = project FOR UPDATE;
        INSERT INTO e6_local_project_revisions(project_id, revision) VALUES (project, 1)
        ON CONFLICT (project_id) DO UPDATE SET revision = e6_local_project_revisions.revision + 1;
        RETURN NULL;
      END; $$;
      ${revisionTables
        .map(
          (table) => `CREATE OR REPLACE TRIGGER e6_local_project_revision
            AFTER INSERT OR UPDATE OR DELETE ON ${table}
            FOR EACH ROW EXECUTE FUNCTION e6_local_bump_project_revision();`,
        )
        .join("\n")}
      `);
    });
  }
  app.addHook("preClose", () => {
    closing = true;
    for (const end of streams.keys()) end();
  });

  const { access } = services;
  const prefix = "/api/e6/projects/:projectId";
  const revisionQuery =
    galleryProjectId === undefined
      ? "SELECT revision::text FROM public.project_live_revisions WHERE project_id=$1"
      : "SELECT revision::text FROM e6_local_project_revisions WHERE project_id=$1";

  function requestedProject(request: FastifyRequest) {
    if (galleryProjectId === undefined)
      return ProjectIdParamsSchema.parse(request.params).projectId.toLowerCase();
    const params = request.params as { projectId: string };
    if (params.projectId !== galleryProjectId) throw new E1Error("NOT_FOUND");
    return galleryProjectId;
  }

  function withAuthorizedRevision(
    request: FastifyRequest,
    projectId: string,
    deliver?: (revision: string) => void,
  ) {
    return access.transaction(
      request,
      projectId,
      async (client) => {
        const identity = access.identity(request);
        await access.projectFor(client, identity.user.id, projectId);
        const result = await client.query<{ revision: string }>(revisionQuery, [projectId]);
        if (!deliver) return;
        // Logout uses the session row independently. Lock it after the project and check expiry.
        await access.requireCurrentSession(client, identity, { lockUntilCommit: true });
        // Project revocation takes the same row lock. Order local delivery before releasing it.
        // Socket buffers may carry bytes already authorized here. Never wait for a socket drain.
        deliver(result.rows[0]?.revision ?? "0");
      },
      galleryProjectId === undefined ? "FOR SHARE" : "FOR UPDATE",
    );
  }

  app.get(`${prefix}/config`, { onRequest: access.gate() }, async (request) => {
    await withAuthorizedRevision(request, requestedProject(request));
    return { enabled: true };
  });

  app.get(`${prefix}/stream`, { onRequest: access.gate() }, async (request, reply) => {
    const projectId = requestedProject(request);
    const { raw } = reply;
    if (closing || raw.destroyed) return reply.code(503).send();
    const actorId = access.identity(request).user.id;
    const open = [...streams.values()];
    if (
      (open.length >= MAX_STREAMS && open.some((stream) => stream.projectId === projectId)) ||
      open.filter((stream) => stream.projectId === projectId).length >= MAX_STREAMS_PER_PROJECT ||
      open.filter((stream) => stream.actorId === actorId).length >= MAX_STREAMS_PER_IDENTITY
    ) {
      await access.projectFor(services.pool, actorId, projectId);
      return reply.header("Retry-After", "1").code(429).send();
    }

    const stream = { projectId, actorId, connected: false };
    let checking = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision: string;
    let presence = 0;
    function end() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      const wasConnected = stream.connected;
      stream.connected = false;
      if (!checking) streams.delete(end);
      if (wasConnected && !raw.destroyed) raw.end();
    }
    function emit(frame: string) {
      if (stopped || raw.write(frame)) return;
      raw.destroy();
      end();
    }
    function emitRevision() {
      emit(`id: ${revision}\nevent: revision\ndata: ${JSON.stringify({ revision })}\n\n`);
    }
    function emitPresence() {
      const current = new Set(
        [...streams.values()]
          .filter((item) => item.connected && item.projectId === projectId)
          .map((item) => item.actorId),
      ).size;
      if (current === presence) return;
      presence = current;
      emit(`event: presence\ndata: ${JSON.stringify({ count: presence })}\n\n`);
    }
    async function tick() {
      checking = true;
      try {
        await withAuthorizedRevision(request, projectId, (current) => {
          if (stopped) return;
          if (current !== revision) {
            revision = current;
            emitRevision();
          }
          emitPresence();
        });
      } catch (error) {
        if (stopped) return;
        if (error instanceof E1Error) emit("event: revoked\ndata: {}\n\n");
        end();
      } finally {
        checking = false;
        if (stopped) streams.delete(end);
      }
      if (!stopped) timer = setTimeout(tick, 400);
    }

    // Keep a slot while its authorization query is still in flight after a disconnect.
    streams.set(end, stream);
    raw.once("close", end);
    raw.once("error", end);
    try {
      await withAuthorizedRevision(request, projectId, (current) => {
        if (stopped || closing || raw.destroyed) return;
        revision = current;
        reply.hijack();
        stream.connected = true;
        raw.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
        });

        // Every connection starts from the durable current revision, regardless of its cursor.
        emitRevision();
        emitPresence();
      });
      if (!reply.sent) return reply.code(503).send();
    } catch (error) {
      end();
      if (!reply.sent) throw error;
    } finally {
      checking = false;
      if (!stream.connected) streams.delete(end);
    }
    if (!stopped) timer = setTimeout(tick, 400);
  });
}
