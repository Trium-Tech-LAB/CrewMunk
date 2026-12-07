// D11: the solo access link opens the owner's workspace, served by the API, without sign-in.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ProjectResponseSchema } from "@crewmunk/contracts";
import { expect, test } from "@playwright/test";
import { createDatabase } from "../../packages/db/dist/index.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

const contextPath = process.env.CREWMUNK_E1_CONTEXT_PATH;
if (!contextPath) throw new Error("Le runner E1 doit fournir le contexte privé.");
const { databaseUrl } = JSON.parse(readFileSync(contextPath, "utf8")) as { databaseUrl: string };
const soloUrl = databaseUrl.replace(/\/crewmunk_test$/, "/crewmunk");

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

let child: ChildProcess | undefined;
let dataDir = "";
test.afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  const admin = createDatabase(databaseUrl);
  await admin.pool.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
  await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo");
  await admin.pool.end();
});

test("solo: the access link opens the owner's workspace, with no team surface", async ({
  page,
}) => {
  const admin = createDatabase(databaseUrl);
  await admin.pool.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
  await admin.pool.end();
  dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-solo-browser-")));
  const port = await freePort();
  child = spawn(process.execPath, ["apps/api/dist/main-solo.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      CREWMUNK_DATABASE_URL: soloUrl,
      CREWMUNK_SOLO_DATA_DIR: dataDir,
      PORT: String(port),
    },
  });
  const lines = createInterface({ input: child.stdout as NonNullable<typeof child.stdout> });
  let ready: { origin: string; token: string } | undefined;
  for await (const line of lines) {
    const event = JSON.parse(line) as { event: string; origin: string; token: string };
    if (event.event === "solo-ready") {
      ready = event;
      break;
    }
  }
  if (!ready) throw new Error("Le serveur solo n’a pas démarré.");
  const { origin, token } = ready;

  await page.goto(`${origin}/api/e1/local-access?token=${token}`);
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByText("Local (solo)", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Se déconnecter" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Invitations" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Accepter une invitation" })).toHaveCount(0);

  const organizations = await page.request.get(`${origin}/api/e3/idea/organizations`);
  const [organization] = (await organizations.json()).organizations as { id: string }[];
  const created = await page.request.post(`${origin}/api/e3/idea/projects`, {
    headers: { origin, "x-crewmunk-csrf": "1" },
    data: {
      organizationId: organization?.id,
      name: "Carnet solo",
      requestKey: randomUUID(),
      content: { audience: "Moi", objective: "Noter", result: "Une liste", criteria: [] },
    },
  });
  expect(created.status()).toBe(201);
  const { project } = ProjectResponseSchema.parse(await created.json());
  // The owner manages the project, yet opening it reads no member list (a team route).
  await page.goto(`${origin}/?project=${project.id}&area=settings`);
  // Settings is a layer of its own: its title is the page's heading, and solo's ledes name no one else.
  await expect(page.getByRole("heading", { level: 1, name: "Paramètres" })).toBeVisible();
  await expect(page.getByText("Pour ce projet, sur ce poste.").first()).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Inviter dans ce projet" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Accès au projet" })).toHaveCount(0);
});
