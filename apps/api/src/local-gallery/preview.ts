import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "../access.js";
import type { Build } from "./gallery.js";

const ttl = 5 * 60 * 1000;
const handoffTtl = 15 * 1000;
const maxEntries = 256;
const token = () => randomBytes(32).toString("base64url");
const cookieName = "crewmunk-local-preview";
const launchPath = "/api/e5/preview/open";

export interface PreviewScope {
  projectId: string;
  userId: string;
  sessionId: string;
  generation: string;
  build: Build;
  requestId?: string;
  requestRevision?: number;
  basis?: string;
  historical?: boolean;
}

interface Grant {
  scope: PreviewScope;
  expires: number;
}

interface View extends Grant {
  cookie: string;
  linkExpires: number;
}

function stylePolicy(html: string) {
  // The reviewed inline CSS is the only style allowed by the isolated preview.
  const hashes = Array.from(
    html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi),
    (match) =>
      `'sha256-${createHash("sha256")
        .update((match[1] ?? "").replace(/\r\n?/g, "\n"))
        .digest("base64")}'`,
  );
  return hashes.join(" ") || "'none'";
}

export function registerPreview(
  app: FastifyInstance,
  port: number,
  authorizedHtml: (scope: PreviewScope) => Promise<Buffer>,
) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 3203 || port === 4175)
    throw new Error("Port isolé de preview invalide.");
  const host = `localhost:${port}`;
  const viewKey = randomBytes(32);
  const grants = new Map<string, Grant>();
  const handoffs = new Map<string, Grant & { viewId: string; linkExpires: number }>();
  const views = new Map<string, View>();
  function collect() {
    const now = Date.now();
    for (const entries of [grants, handoffs, views])
      for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
  }
  const server = createServer(async (req, reply) => {
    reply.setHeader("Cache-Control", "no-store");
    reply.setHeader("Referrer-Policy", "no-referrer");
    reply.setHeader("X-Content-Type-Options", "nosniff");
    reply.setHeader("X-Frame-Options", "DENY");
    reply.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    try {
      if (req.method !== "GET" || req.headers.host !== host) throw new Error();
      collect();
      const match = /^\/(redeem|view)\/([\w-]{43})$/.exec(req.url ?? "");
      const key = match?.[2];
      if (!key) throw new Error();
      if (match[1] === "redeem") {
        const handoff = handoffs.get(key);
        if (!handoff || views.size >= maxEntries) throw new Error();
        handoffs.delete(key);
        await authorizedHtml(handoff.scope);
        collect();
        if (handoff.expires <= Date.now() || views.size >= maxEntries || reply.destroyed)
          throw new Error();
        const id = handoff.viewId;
        const cookie = token();
        const path = `/view/${id}`;
        views.set(id, {
          scope: handoff.scope,
          cookie,
          expires: Date.now() + ttl,
          linkExpires: handoff.linkExpires,
        });
        reply
          .writeHead(303, {
            Location: path,
            "Set-Cookie": `${cookieName}=${cookie}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${ttl / 1000}`,
          })
          .end();
        return;
      }
      const view = views.get(key);
      const cookie = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${cookieName}=`));
      if (!view || cookie !== `${cookieName}=${view.cookie}`) throw new Error();
      const html = await authorizedHtml(view.scope);
      if (view.expires <= Date.now()) throw new Error();
      reply.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'none'",
          `style-src ${stylePolicy(html.toString("utf8"))}`,
          "script-src 'none'",
          "img-src data:",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
          "sandbox",
        ].join("; "),
      );
      reply.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    } catch {
      reply
        .writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
        .end("Aperçu indisponible.");
    }
  });
  app.addHook(
    "onReady",
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      }),
  );
  app.addHook("onClose", async () => {
    grants.clear();
    handoffs.clear();
    views.clear();
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  });
  return {
    launchPath,
    launch(scope: PreviewScope) {
      collect();
      if (grants.size >= maxEntries) return null;
      const key = token();
      grants.set(key, { scope, expires: Date.now() + ttl });
      return { url: `${launchPath}/${key}` };
    },
    async open(key: string, userId: string, sessionId: string) {
      collect();
      // A consumed candidate link locates its view without exposing the opening ticket there.
      const viewId = createHmac("sha256", viewKey).update(key).digest("base64url");
      const view = views.get(viewId);
      const grant = grants.get(key) ?? view;
      if (
        !grant ||
        grant.scope.userId !== userId ||
        grant.scope.sessionId !== sessionId ||
        (view && view.linkExpires <= Date.now())
      )
        throw new E1Error("NOT_FOUND");
      if (!view && handoffs.size >= maxEntries) throw new WorkflowError("CAPACITY_BUSY");
      await authorizedHtml(grant.scope);
      collect();
      if (view) {
        if (!views.has(viewId) || view.linkExpires <= Date.now()) throw new E1Error("NOT_FOUND");
        return `http://${host}/view/${viewId}`;
      }
      if (!grants.has(key)) throw new E1Error("NOT_FOUND");
      if (handoffs.size >= maxEntries) throw new WorkflowError("CAPACITY_BUSY");
      grants.delete(key);
      const id = token();
      handoffs.set(id, {
        scope: grant.scope,
        expires: Date.now() + handoffTtl,
        viewId:
          grant.scope.requestRevision !== undefined || grant.scope.historical ? viewId : token(),
        linkExpires: grant.expires,
      });
      return `http://${host}/redeem/${id}`;
    },
  };
}
