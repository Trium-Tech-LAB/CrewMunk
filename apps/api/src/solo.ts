import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { type Pool, createDatabase } from "@crewmunk/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { E1Error } from "./access.js";
import type { ApplicationServices } from "./services.js";

export type WebFile = { type: string; body: Buffer };
export interface SoloLaunch {
  // Only the token's SHA-256 stays in memory; the token goes once to the desktop app's pipe.
  accessTokenSha256: Buffer;
  web?: ReadonlyMap<string, WebFile>;
}

/**
 * D17: a team entry point never serves a solo instance (its own database, or a pg_dump of it
 * restored elsewhere) before `solo:to-team` has switched it.
 */
export async function refuseSoloInstance(databaseUrl: string) {
  const { pool } = createDatabase(databaseUrl, true);
  try {
    const { rows } = await pool.query<{ modes: boolean }>(
      "SELECT to_regclass('public.instance_mode') IS NOT NULL AS modes",
    );
    // Before migration 0050 no instance was solo.
    if (!rows[0]?.modes) return;
    const solo = await pool.query("SELECT 1 FROM instance_mode WHERE mode='solo'");
    if (solo.rowCount) throw new Error("A solo instance is served by main-solo only.");
  } finally {
    await pool.end();
  }
}

// The implicit owner's address; after `solo:to-team`, `staging:accounts claim-owner` signs it in.
export const SOLO_OWNER_EMAIL = "owner@solo.invalid";
export const soloAccessDigest = (token: string) => createHash("sha256").update(token).digest();

/**
 * D11 startup: records the solo mode and creates the implicit owner, one organisation and its
 * membership on first run, then requires the solo mode, exactly one user and no credential
 * account, and ends every session.
 */
export async function prepareSoloInstance(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('crewmunk-solo-owner'))");
    // D17: the mode is set to solo once, on solo's own database, and never back from team.
    await client.query("INSERT INTO instance_mode (mode) VALUES ('solo') ON CONFLICT DO NOTHING");
    const mode = await client.query("SELECT 1 FROM instance_mode WHERE mode='solo'");
    if (!mode.rowCount) throw new Error("Solo mode refuses a team instance.");
    let { rows } = await client.query<{ id: string }>('SELECT id FROM "user"');
    if (!rows.length) {
      const owner = randomUUID();
      const organization = randomUUID();
      await client.query(
        `INSERT INTO "user" (id,name,email,updated_at) VALUES ($1,'Owner',$2,now())`,
        [owner, SOLO_OWNER_EMAIL],
      );
      await client.query("INSERT INTO organizations (id,name) VALUES ($1,'Solo')", [organization]);
      await client.query(
        "INSERT INTO organization_memberships (organization_id,user_id,can_create_projects) VALUES ($1,$2,true)",
        [organization, owner],
      );
      rows = [{ id: owner }];
    }
    const credential = await client.query(
      "SELECT 1 FROM account WHERE provider_id='credential' LIMIT 1",
    );
    if (rows.length !== 1 || credential.rowCount)
      throw new Error("Solo mode requires exactly one owner and no team account.");
    // D24, D41: the one owner is also the organisation's budget manager. Set at every start, so a
    // solo database made before this right was given gets it too; `solo:to-team` takes it away.
    await client.query(
      "UPDATE organization_memberships SET can_reconcile_budget=true WHERE NOT can_reconcile_budget",
    );
    await client.query("DELETE FROM session");
    await client.query("COMMIT");
    return rows[0]?.id as string;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const AccessQuerySchema = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

// The solo web is never framed and never sends its address (possibly carrying a locator) away.
const webHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-cache",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

/** The token exchange and the web build, on the API origin; registered in solo mode only. */
export function registerSolo(
  app: FastifyInstance,
  { pool, auth }: ApplicationServices,
  launch: SoloLaunch,
) {
  let spent = false;
  app.get("/api/e1/local-access", async (request, reply) => {
    const { token } = AccessQuerySchema.parse(request.query);
    // Compared and spent before any await, so two concurrent exchanges cannot both pass.
    if (spent || !timingSafeEqual(soloAccessDigest(token), launch.accessTokenSha256))
      throw new E1Error("FORBIDDEN");
    spent = true;
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM "user"');
    if (rows.length !== 1 || !rows[0]) throw new E1Error("INTERNAL_ERROR");
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(rows[0].id);
    // better-auth's signed cookie value: the token, a dot and its base64 HMAC-SHA256. No
    // Max-Age: the cookie, like the session, lasts this launch.
    const signature = createHmac("sha256", context.secret).update(session.token).digest("base64");
    const value = encodeURIComponent(`${session.token}.${signature}`);
    return reply
      .code(303)
      .header(
        "set-cookie",
        `${context.authCookies.sessionToken.name}=${value}; Path=/; HttpOnly; SameSite=Strict`,
      )
      .header("Referrer-Policy", "no-referrer")
      .header("location", "/")
      .send();
  });
  for (const [url, file] of launch.web ?? [])
    app.get(url, (_request, reply) => reply.type(file.type).headers(webHeaders).send(file.body));
}

const webTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
// Plain segments only: no dot file, no `..`, nothing the router would read as a pattern.
const servablePath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;

/** Reads the web build once: requests are answered from this map, never from the disk. */
export async function readWebBuild(root: string) {
  const web = new Map<string, WebFile>();
  const base = await realpath(root);
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const url = `/${relative(base, file).split(sep).join("/")}`;
    const type = webTypes[extname(entry.name)];
    // Regular files only, reached without any symbolic link: newer Node versions follow links in
    // a recursive readdir, so the real path must be the file's own path under the root.
    if (
      entry.isFile() &&
      type &&
      servablePath.test(url) &&
      (await realpath(file).catch(() => "")) === file
    )
      web.set(url, { type, body: await readFile(file) });
  }
  const index = web.get("/index.html");
  if (!index) throw new Error("The solo web build has no index.html.");
  web.set("/", index);
  return web;
}
