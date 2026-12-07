import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { type GitBuild, PilotStateSchema } from "@crewmunk/contracts";
import { type Page, expect } from "@playwright/test";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "../e3/context.mjs";
import {
  WEB,
  base,
  fixture,
  mutationHeaders,
  responseFor,
  selectProject,
  signIn,
  toArea,
} from "./helpers.js";
export async function verifyPilot({
  page,
  other,
  projectId,
  requestId,
  build,
  branch,
  directory,
  git,
  makeBuild,
}: {
  page: Page;
  other: Page;
  projectId: string;
  requestId: string;
  build: GitBuild;
  branch: string;
  directory: string;
  git: (...args: string[]) => string;
  makeBuild: () => Promise<{ build: GitBuild }>;
}) {
  const configured = process.env.CREWMUNK_PILOT_DIR;
  if (!configured || !path.isAbsolute(configured)) throw Error("Répertoire neuf du pilote requis.");
  const dir = path.resolve(configured);
  const { a, b } = fixture().identities;
  const remote = process.env.CREWMUNK_E10_REMOTE_SSH;
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  if (!addr || typeof addr === "string") throw Error("Port absent.");
  const port = addr.port;
  await new Promise<void>((resolve, reject) => listener.close((e) => (e ? reject(e) : resolve())));
  const releaseBranch = "livraison/pilote";
  git("branch", releaseBranch, build.sha);
  const init = () =>
    execFileSync(
      process.execPath,
      [
        "apps/api/dist/init-pilot.js",
        dir,
        projectId,
        a.id,
        releaseBranch,
        String(port),
        ...(remote ? [remote] : []),
      ],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdio: "pipe",
      },
    );
  init();
  const configPath = path.join(dir, "pilot.json");
  const original = readFileSync(configPath, "utf8");
  const config = JSON.parse(original);
  const environmentId: string = config.id;
  const readKey: string = config.projects[projectId].readKey;
  expect(init).toThrow();
  expect(readFileSync(configPath, "utf8") === original).toBe(true);
  expect(statSync(path.join(dir, "Accès au pilote.txt")).mode & 0o777).toBe(0o600);
  const configure = (content: string) => {
    writeFileSync(`${configPath}.new`, content, { mode: 0o600, flag: "wx" });
    renameSync(`${configPath}.new`, configPath);
  };
  const url = `http://127.0.0.1:${port}/sites/${projectId}/`;
  const reads: {
    member: string;
    commit: string;
    sha256: string;
    status: number;
    operation: string | null;
    title: string;
  }[] = [];
  if (remote) console.log("PAR05 cible SSH à raccorder", environmentId, projectId, port);
  const headers = { authorization: `Basic ${Buffer.from(`pilote:${readKey}`).toString("base64")}` };
  const api = base(projectId);
  const endpoint = `${api}/pilot`;
  const ep = new URL(endpoint).pathname;
  const panel = (m: Page) => m.getByRole("region", { name: "Production pilote", exact: true });
  const live = (m: Page) =>
    panel(m).getByRole("region", { name: "Version en service", exact: true });
  let server: ChildProcess | undefined;
  async function start() {
    if (!remote)
      server = spawn(process.execPath, ["apps/api/dist/main-pilot.js", dir], {
        env: { PATH: "/usr/bin:/bin" },
        stdio: "ignore",
      });
    await expect
      .poll(
        async () => {
          try {
            const reply = await fetch(url, {
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(3000),
            });
            await reply.body?.cancel();
            return (
              [200, 204].includes(reply.status) &&
              reply.headers.get("x-pilot-environment") === environmentId &&
              reply.headers.get("x-pilot-project") === projectId
            );
          } catch {
            return false;
          }
        },
        { timeout: remote ? 120_000 : 5_000, intervals: [500, 1000, 2000] },
      )
      .toBe(true);
  }
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode) return;
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timer = setTimeout(() => server?.kill("SIGKILL"), 3000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  async function state(m: Page) {
    const res = await m.request.get(endpoint);
    expect(res.status()).toBe(200);
    const { pilot } = PilotStateSchema.parse(await res.json());
    if (!pilot) throw Error("Pilote absent.");
    if (pilot.observed !== "unknown") expect(pilot.transport).toBe(remote ? "ssh" : undefined);
    return pilot;
  }
  const refresh = async (m: Page) => {
    const res = response(m, "GET", ep);
    await panel(m).getByRole("button", { name: "Actualiser la production" }).click();
    expect((await res).status()).toBe(200);
  };
  function response(m: Page, method: string, pathname: string) {
    return m.waitForResponse(
      (r) => r.request().method() === method && new URL(r.url()).pathname === pathname,
      { timeout: 12_000 },
    );
  }
  async function propose(kind: "deploy" | "rollback") {
    const result = response(other, "POST", `${ep}/proposals`);
    await panel(other)
      .getByRole("button", {
        name: kind === "deploy" ? "Proposer la mise en ligne" : "Proposer le retour arrière",
      })
      .click();
    const res = await result;
    expect(res.status()).toBe(201);
    const { id, ...body } = res.request().postDataJSON();
    return {
      id,
      body,
      path: `${ep}/proposals/${id}/authorize`,
      url: `${endpoint}/proposals/${id}/authorize`,
    };
  }
  async function approve(proposal: Awaited<ReturnType<typeof propose>>) {
    await refresh(page);
    const received = response(page, "POST", proposal.path);
    await panel(page)
      .getByRole("button", {
        name:
          proposal.body.kind === "deploy"
            ? "Autoriser la mise en ligne"
            : "Autoriser le retour arrière",
      })
      .click();
    const res = await received;
    expect(res.status()).toBe(200);
    return (await res.json()).status;
  }
  async function verifyMaintenance(
    held: Awaited<ReturnType<typeof propose>>,
    applied: Awaited<ReturnType<typeof propose>>,
  ) {
    const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
    if (!path.basename(path.dirname(context.stateRoot)).startsWith("crewmunk-e3-recipe-"))
      throw new Error("Recette de maintenance jetable requise.");
    const { pool } = createDatabase(context.databaseUrl);
    const approval = (which: typeof held) =>
      page.request.post(which.url, { headers: mutationHeaders, data: which.body });
    const submission = (id: string) =>
      other.request.post(`${endpoint}/proposals`, {
        headers: mutationHeaders,
        data: { ...held.body, id },
      });
    try {
      expect((await readExecutionDrain(pool)).state).toBe("open");
      await setExecutionDrain(pool, true);
      try {
        const replay = await submission(held.id);
        expect(replay.status()).toBe(200);
        expect(await replay.json()).toEqual({ id: held.id });
        const unconfirmed = await pool.query(
          `UPDATE project_pilot_operations SET status='unknown',applied_at=NULL
           WHERE project_id=$1 AND id=$2 AND status='applied'`,
          [projectId, applied.id],
        );
        expect(unconfirmed.rowCount).toBe(1);
        expect((await state(page)).active).toMatchObject({ id: applied.id, status: "applied" });
        const terminal = await approval(applied);
        expect(terminal.status()).toBe(200);
        expect(await terminal.json()).toEqual({ status: "applied" });
        for (const result of [await submission(randomUUID()), await approval(held)]) {
          expect(result.status()).toBe(503);
          expect(await result.json()).toMatchObject({ error: { code: "MAINTENANCE_DRAINING" } });
        }
        expect((await state(page)).history.find(({ id }) => id === held.id)?.status).toBe(
          "proposed",
        );

        // A fixture-only approval represents a mandate committed before the maintenance gate.
        const seeded = await pool.query(
          `UPDATE project_pilot_operations AS op
           SET approved_by=$3,approver_generation=v.generation,
               approved_at=clock_timestamp(),status='authorized'
           FROM workflow_authority_versions v
           WHERE op.project_id=$1 AND op.id=$2 AND op.status='proposed'
             AND v.project_id=op.project_id AND v.user_id=$3`,
          [projectId, held.id, a.id],
        );
        expect(seeded.rowCount).toBe(1);
        const status = await readExecutionDrain(pool);
        expect(status.state).toBe("draining");
        expect(status.pending.pilotOperations).toBe(true);
        const blocked = await approval(held);
        expect(blocked.status()).toBe(503);
        expect(await blocked.json()).toMatchObject({ error: { code: "MAINTENANCE_DRAINING" } });
        const live = await state(page);
        expect(live.active?.id).toBe(applied.id);
        expect(live.history.find(({ id }) => id === held.id)?.status).toBe("authorized");
        const served = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
        expect(served.headers.get("x-pilot-operation")).toBe(applied.id);
        await served.body?.cancel();
        const reset = await pool.query(
          `UPDATE project_pilot_operations
           SET approved_by=NULL,approver_generation=NULL,approved_at=NULL,status='proposed'
           WHERE project_id=$1 AND id=$2 AND status='authorized' AND approved_by=$3`,
          [projectId, held.id, a.id],
        );
        expect(reset.rowCount).toBe(1);
        console.log("E7-PAR05-DRAIN : trois refus et rapprochement du pilote confirmé.");
      } finally {
        await setExecutionDrain(pool, false);
      }
    } finally {
      await pool.end();
    }
  }
  const correctedPage = { title: "Fiche corrigée", result: "Fiche consultée" };
  const indexPage = { title: "Index des fiches", result: "Deux fiches publiées" };
  async function confirm(candidate: GitBuild, content: typeof correctedPage) {
    const preview = await page.request.get(`${api}/git-builds/${candidate.id}/preview`);
    expect(preview.status()).toBe(200);
    expect(
      createHash("sha256")
        .update(await preview.body())
        .digest("hex"),
    ).toBe(candidate.sha256);
    const direct = await fetch(url, {
      headers,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    expect(direct.status).toBe(200);
    expect(direct.headers.get("x-pilot-commit")).toBe(candidate.sha);
    const bytes = Buffer.from(await direct.arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(candidate.sha256);
    for (const m of [page, other]) {
      await refresh(m);
      await expect(live(m).getByText(candidate.sha, { exact: true })).toBeVisible();
      await expect(
        live(m).getByText(candidate.sha256 ?? "empreinte absente", { exact: true }),
      ).toBeVisible();
      const closed = live(m).getByRole("button", { name: "Ouvrir le site pilote" });
      if (await closed.count()) await closed.click();
      const frame = live(m).frameLocator("iframe");
      await expect(frame.getByRole("heading", { name: content.title })).toBeVisible();
      await frame.locator("summary").click();
      await expect(frame.getByText(content.result, { exact: true })).toBeVisible();
      await live(m).getByRole("button", { name: "Fermer le site pilote" }).click();
      if (remote) {
        const link = live(m).getByRole("link", { name: "Ouvrir le site distant" });
        await expect(link).toHaveAttribute("href", `${ep}/site`);
        const popup = m.waitForEvent("popup");
        const nav = m
          .context()
          .waitForEvent(
            "response",
            (r) => r.url() === `${endpoint}/site` && r.request().isNavigationRequest(),
          );
        await link.click();
        const [tab, reply] = await Promise.all([popup, nav]);
        try {
          expect(reply.status()).toBe(200);
          expect(reply.headers()["x-pilot-commit"]).toBe(candidate.sha);
          const sha256 = createHash("sha256")
            .update(await reply.body())
            .digest("hex");
          expect(sha256).toBe(candidate.sha256);
          await expect(tab.getByRole("heading", { name: content.title })).toBeVisible();
          await tab.locator("summary").click();
          await expect(tab.getByText(content.result, { exact: true })).toBeVisible();
          reads.push({
            member: m === page ? "opérateur" : "contributeur",
            commit: candidate.sha,
            sha256,
            status: reply.status(),
            operation: reply.headers()["x-pilot-operation"] ?? null,
            title: await tab.title(),
          });
        } finally {
          await tab.close();
        }
      }
    }
  }
  try {
    await start();
    for (const m of [page, other]) {
      await m.getByRole("button", { name: "Ouvrir la demande de correction" }).click();
      await expect(
        live(m).getByRole("heading", { name: "Aucune version en service" }),
      ).toBeVisible();
    }
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { method: "PUT", headers })).status).toBe(401);
    const initial = await propose("deploy");
    expect((await state(page)).observed).toBe("empty");
    config.projects[projectId].operators = [b.id];
    configure(JSON.stringify(config));
    try {
      for (const member of [other, page]) {
        expect(
          (
            await member.request.post(initial.url, { headers: mutationHeaders, data: initial.body })
          ).status(),
        ).toBe(403);
      }
    } finally {
      configure(original);
    }
    expect(
      (
        await other.request.post(initial.url, { headers: mutationHeaders, data: initial.body })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(initial.url, {
          headers: mutationHeaders,
          data: { ...initial.body, sha: "0".repeat(40) },
        })
      ).status(),
    ).toBe(409);
    expect(await approve(initial)).toBe("applied");
    await confirm(build, correctedPage);
    expect((await state(other)).previous).toBeNull();
    if (!remote) {
      const siteOrigin = "https://pilote.example.test";
      configure(
        JSON.stringify({
          ...JSON.parse(original),
          sshHost: "pilote.test",
          publicSites: { [projectId]: siteOrigin },
        }),
      );
      try {
        for (const member of [page, other]) {
          await refresh(member);
          await expect(
            live(member).getByRole("link", { name: "Ouvrir le site distant" }),
          ).toHaveAttribute("href", siteOrigin);
        }
      } finally {
        configure(original);
      }
    }
    expect(
      (
        await other.request.post(`${endpoint}/proposals`, {
          headers: mutationHeaders,
          data: { ...initial.body, id: randomUUID() },
        })
      ).status(),
    ).toBe(409);

    writeFileSync(
      path.join(directory, "source.html"),
      '<!doctype html><html lang="fr"><head><title>Catalogue pilote</title></head><body><h1>Index des fiches</h1><details><summary>Voir les fiches</summary><p>Deux fiches publiées</p></details></body></html>',
    );
    git("add", "--", "source.html");
    git("commit", "-qm", "Affiche les fiches dans le catalogue");
    const { build: next } = await makeBuild();
    expect(next.sha).toBe(git("rev-parse", "HEAD"));
    expect(next.sha).not.toBe(build.sha);
    const direct = (body: object) =>
      other.request.post(`${endpoint}/proposals`, {
        headers: mutationHeaders,
        data: {
          id: randomUUID(),
          environmentId,
          kind: "deploy",
          expectedOperationId: initial.id,
          buildId: next.id,
          sha: next.sha,
          sha256: next.sha256,
          ...body,
        },
      });
    expect((await direct({})).status()).toBe(409);
    await confirm(build, correctedPage);
    for (const [m, field, button] of [
      [page, "Observation technique", "Enregistrer l’essai technique"],
      [other, "Observation de recette", "Valider en recette"],
    ] as const) {
      await m.getByRole("button", { name: "Actualiser la recette" }).click();
      const article = m.getByRole("article", {
        name: `Version corrigée ${next.sha.slice(0, 12)}, build ${next.id}`,
      });
      await article.getByRole("button", { name: "Essayer la version corrigée" }).click();
      const frame = article.frameLocator("iframe");
      await frame.getByText("Voir les fiches").click();
      await expect(frame.getByText("Deux fiches publiées")).toBeVisible();
      await article.getByLabel(field).fill("Deux fiches sont affichées.");
      const decision = responseFor(
        m,
        "POST",
        new URL(`${api}/requests/${requestId}/git-correction/assessments`).pathname,
      );
      await article.getByRole("button", { name: button, exact: true }).click();
      expect((await decision).status()).toBe(201);
    }
    expect((await direct({})).status()).toBe(409);
    git("update-ref", `refs/heads/${releaseBranch}`, next.sha, build.sha);
    expect(git("rev-parse", branch)).toBe(next.sha);
    let rejectedId: string | null = null;
    if (!remote) {
      const rejected = await propose("deploy");
      rejectedId = rejected.id;
      await verifyMaintenance(rejected, initial);
      chmodSync(dir, 0o500);
      try {
        expect(await approve(rejected)).toBe("failed");
        await confirm(build, correctedPage);
      } finally {
        chmodSync(dir, 0o700);
      }
      configure("{}");
      try {
        const unavailable = await state(other);
        expect(unavailable.observed).toBe("unknown");
        expect(unavailable.active).toBeNull();
        expect(unavailable.history.some((item) => item.id === initial.id && !!item.appliedAt)).toBe(
          true,
        );
      } finally {
        configure(original);
      }
      await stop();
      for (const m of [page, other]) {
        await refresh(m);
        await expect(
          live(m).getByRole("heading", { name: "Version en service inconnue" }),
        ).toBeVisible();
        expect((await state(m)).active).toBeNull();
      }
      await start();
    }
    await refresh(other);
    const following = await propose("deploy");
    expect(await approve(following)).toBe("applied");
    await confirm(next, indexPage);
    const revert = await propose("rollback");
    expect((await state(other)).active?.sha).toBe(next.sha);
    expect(
      (
        await other.request.post(revert.url, { headers: mutationHeaders, data: revert.body })
      ).status(),
    ).toBe(403);
    expect(await approve(revert)).toBe("applied");
    if (!remote) {
      await stop();
      await start();
    }
    for (const [m, identity] of [
      [page, a],
      [other, b],
    ] as const) {
      await m.getByRole("button", { name: "Se déconnecter" }).click();
      await expect(m.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
      await signIn(m, identity);
      await selectProject(m, projectId);
      await toArea(m, "work");
      await m.getByRole("button", { name: "Ouvrir la demande de correction" }).click();
      const current = await state(m);
      expect(current.active).toMatchObject({
        id: revert.id,
        sha: build.sha,
        kind: "rollback",
        proposedBy: b.id,
        approvedBy: a.id,
      });
      await expect(
        panel(m).getByText("Retour arrière · Mise en service vérifiée", { exact: true }),
      ).toBeVisible();
      if (rejectedId)
        await expect(
          panel(m).getByText("Mise en ligne · Bascule échouée", { exact: true }),
        ).toBeVisible();
      expect(current.active?.approvedAt).toBeTruthy();
      expect(current.history.filter((x) => x.status === "applied")).toHaveLength(3);
      if (rejectedId)
        expect(current.history.find((x) => x.id === rejectedId)?.status).toBe("failed");
    }
    expect(
      (
        await page.request.post(following.url, { headers: mutationHeaders, data: following.body })
      ).status(),
    ).toBe(200);
    await confirm(build, correctedPage);
    await page.getByRole("button", { name: "Se déconnecter" }).click();
    expect((await page.request.get(`${endpoint}/site`)).status()).toBe(401);
    const stranger = await other.request.get(`${WEB}/api/e3/projects/${randomUUID()}/pilot`);
    expect(stranger.status()).toBe(404);
    if (remote) {
      const final = await state(other);
      const decisions = [initial, following, revert].map(({ id }) => {
        const row = final.history.find((r) => r.id === id);
        expect(row).toMatchObject({ proposedBy: b.id, approvedBy: a.id, status: "applied" });
        if (!row?.approvedAt || !row.appliedAt) throw Error("Décision distante incomplète.");
        return {
          operation: id,
          action: row.kind,
          build: row.buildId,
          commit: row.sha,
          sha256: row.sha256,
          proposeLe: row.createdAt,
          autoriseLe: row.approvedAt,
          verifieLe: row.appliedAt,
        };
      });
      writeFileSync(
        path.join(dir, "résultat-distant.json"),
        JSON.stringify({ port, environmentId, projectId, requestId, decisions, reads }, null, 2),
        { mode: 0o600, flag: "wx" },
      );
      console.log("PAR05 distant vérifié", remote, build.sha, next.sha, final.active?.sha);
      return;
    }
    console.log(`PAR05 builds=${build.id},${next.id} échecPublication=${rejectedId}`);
    console.log(
      `PAR05 pilote=${environmentId} projet=${projectId} demande=${requestId} première=${build.sha} empreinteA=${build.sha256} seconde=${next.sha} empreinteC=${next.sha256} retour=${build.sha} opérations=${initial.id},${following.id},${revert.id} port=${port} deux membres, trois bascules, échec, cible arrêtée et redémarrée`,
    );
  } finally {
    await stop();
  }
}
