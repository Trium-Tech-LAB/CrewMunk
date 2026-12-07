import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  ServedVersionSchema,
  TargetCommandSchema,
  maxPage,
  pageDigest,
  pilotPolicy,
  readPilotConfig,
} from "./workflow/pilot-target.js";

const directory = process.argv[2];
if (!directory || process.argv.length !== 3)
  throw Error("Usage : node main-pilot.js <répertoire privé>");
const root = resolve(directory);
const initial = readPilotConfig(root);
if (initial.sshHost)
  throw Error("Cette configuration désigne un pilote distant. Utilisez pnpm pilot:ssh.");
const page = ServedVersionSchema.extend({ html: z.string().min(1).max(maxPage) });
const slot = z.strictObject({
  environmentId: z.uuid(),
  projectId: z.uuid(),
  current: page,
  previous: page.nullable(),
});
const isMissing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";
function readSlot(path: string, projectId: string) {
  try {
    const state = slot.parse(JSON.parse(readFileSync(path, "utf8")));
    if (state.environmentId !== initial.id || state.projectId !== projectId)
      throw Error("Cible incohérente.");
    for (const item of [state.current, state.previous])
      if (item && pageDigest(item.html) !== item.sha256) throw Error("Page illisible.");
    return state;
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}
function persist(path: string, state: z.infer<typeof slot>) {
  const temp = join(root, `.switch-${randomUUID()}`);
  let staged = false;
  try {
    try {
      const file = openSync(temp, "wx", 0o600);
      staged = true;
      try {
        writeFileSync(file, JSON.stringify(state));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
    } catch {
      // The live slot was never passed to rename. The caller may attest non-application.
      return false;
    }
    renameSync(temp, path);
    const dir = openSync(root, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    return true;
  } finally {
    if (staged) rmSync(temp, { force: true });
  }
}
const equal = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(pageDigest(a), "hex"), Buffer.from(pageDigest(b), "hex"));
const server = createServer(async (req, res) => {
  const finish = (status: number) => {
    res.writeHead(status);
    res.end();
  };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  try {
    const match = /^\/sites\/([a-f0-9-]{36})\/$/.exec(req.url ?? "");
    if (!match || req.headers.host !== `127.0.0.1:${initial.port}`) return finish(404);
    const id = z.uuid().parse(match[1]);
    const config = readPilotConfig(root);
    const project = config.projects[id];
    if (!project || config.id !== initial.id || config.port !== initial.port) return finish(404);
    const auth = req.headers.authorization ?? "";
    const admin = equal(auth, `Bearer ${config.controlKey}`);
    if (
      !admin &&
      (req.method !== "GET" ||
        !equal(auth, `Basic ${Buffer.from(`pilote:${project.readKey}`).toString("base64")}`))
    ) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Pilote privé", charset="UTF-8"');
      return finish(401);
    }
    res.setHeader("X-Pilot-Environment", config.id);
    res.setHeader("X-Pilot-Project", id);
    const path = join(root, `${id}.site.json`);
    if (req.method === "GET") {
      const state = readSlot(path, id);
      if (!state) return finish(204);
      const live = state.current;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(live.html),
        "Content-Security-Policy": pilotPolicy,
        "X-Pilot-Operation": live.operationId,
        "X-Pilot-Build": live.buildId,
        "X-Pilot-Commit": live.sha,
        "X-Pilot-Sha256": live.sha256,
      });
      res.end(live.html);
      return;
    }
    if (req.method !== "PUT" || !admin) return finish(405);
    if (req.headers["content-type"] !== "application/json") return finish(415);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxPage * 6 + 2048) return finish(413);
      chunks.push(chunk);
    }
    const parsed = TargetCommandSchema.safeParse(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
    if (!parsed.success) return finish(400);
    const cmd = parsed.data;
    if (cmd.environmentId !== config.id) return finish(409);
    // Keep the read, compare and rename synchronous so two switches cannot share a base.
    const fresh = readPilotConfig(root);
    if (
      fresh.id !== cmd.environmentId ||
      fresh.port !== initial.port ||
      !fresh.projects[id] ||
      !equal(auth, `Bearer ${fresh.controlKey}`)
    )
      return finish(403);
    const state = readSlot(path, id);
    const current = state?.current;
    const same = (item: typeof current | null) =>
      item?.buildId === cmd.buildId && item.sha === cmd.sha && item.sha256 === cmd.sha256;
    if (current?.operationId === cmd.id) return finish(same(current) ? 204 : 409);
    if ((current?.operationId ?? null) !== cmd.expectedOperationId) return finish(409);
    if (cmd.kind === "rollback" && (!same(state?.previous) || cmd.html !== undefined))
      return finish(409);
    const html = cmd.kind === "rollback" ? state?.previous?.html : cmd.html;
    if (!html || Buffer.byteLength(html) > maxPage || pageDigest(html) !== cmd.sha256)
      return finish(422);
    const saved = persist(path, {
      environmentId: config.id,
      projectId: id,
      current: {
        operationId: cmd.id,
        buildId: cmd.buildId,
        sha: cmd.sha,
        sha256: cmd.sha256,
        html,
      },
      previous: current ?? null,
    });
    if (!saved) {
      res.setHeader("X-Pilot-Refused-Operation", cmd.id);
      return finish(503);
    }
    finish(204);
  } catch {
    finish(503);
  }
});
server.requestTimeout = 10_000;
server.listen(initial.port, "127.0.0.1", () =>
  console.log(`Pilote prêt sur http://127.0.0.1:${initial.port}`),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
