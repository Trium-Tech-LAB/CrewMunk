import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { observePilot, readPilotConfig } from "../../apps/api/dist/workflow/pilot-target.js";

const [directory, option] = process.argv.slice(2);
if (!directory || (option !== undefined && option !== "--connect") || process.argv.length > 4)
  throw Error("Usage : pnpm pilot:ssh <répertoire privé> [--connect]");
const config = readPilotConfig(directory);
const { sshHost, publicSites: _publicSites, ...serverConfig } = config;
if (!sshHost) throw Error("L’hôte SSH doit être explicite dans la configuration privée du pilote.");
const projects = Object.keys(config.projects);
if (!projects.length) throw Error("Le pilote doit désigner au moins un projet.");
const name = `crewmunk-pilote-${config.id}`;
const ssh = [
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "ForwardAgent=no",
  "-o",
  "ConnectTimeout=8",
];
const socket = path.join(
  homedir(),
  ".ssh",
  `cm-pilote-${createHash("sha256")
    .update(sshHost + config.id)
    .digest("hex")
    .slice(0, 20)}`,
);
const root = fileURLToPath(new URL("../../", import.meta.url));

if (option !== "--connect") {
  const stage = mkdtempSync(path.join(tmpdir(), "crewmunk-pilote-ssh-"));
  try {
    const web = createRequire(new URL("../../apps/web/package.json", import.meta.url));
    const { build } = await import(pathToFileURL(web.resolve("vite")).href);
    await build({
      configFile: false,
      root,
      logLevel: "error",
      ssr: { noExternal: true },
      build: {
        ssr: "apps/api/dist/main-pilot.js",
        outDir: stage,
        emptyOutDir: false,
        minify: false,
        rolldownOptions: { output: { entryFileNames: "server.mjs", codeSplitting: false } },
      },
    });
    writeFileSync(path.join(stage, "pilot.json"), JSON.stringify(serverConfig), {
      mode: 0o600,
      flag: "wx",
    });
    const unit = readFileSync(new URL("service.in", import.meta.url), "utf8")
      .replaceAll("@ID@", config.id)
      .replaceAll("@NAME@", name)
      .replaceAll("@SHORTID@", config.id.replaceAll("-", "").slice(0, 24));
    writeFileSync(path.join(stage, `${name}.service`), unit, { mode: 0o600 });
    copyFileSync(new URL("provision.sh", import.meta.url), path.join(stage, "provision.sh"));
    const tar = execFileSync(
      "tar",
      [
        "--format=ustar",
        "-czf",
        "-",
        "-C",
        stage,
        "server.mjs",
        "pilot.json",
        `${name}.service`,
        "provision.sh",
      ],
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 8 * 1024 * 1024 },
    );
    const command = `set -eu; umask 077; stage=$(mktemp -d /tmp/crewmunk-pilote.XXXXXXXX); trap 'rm -rf -- "$stage"' EXIT; tar -xzf - -C "$stage"; sudo -n /bin/sh "$stage/provision.sh" "$stage" ${config.id} ${config.port}`;
    execFileSync("ssh", [...ssh, sshHost, command], {
      input: tar,
      stdio: ["pipe", "inherit", "inherit"],
    });
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}
const existing =
  spawnSync("ssh", [...ssh, "-S", socket, "-O", "check", sshHost], { stdio: "ignore" }).status ===
  0;
if (!existing)
  execFileSync(
    "ssh",
    [
      ...ssh,
      "-fNT",
      "-M",
      "-S",
      socket,
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=20",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      `127.0.0.1:${config.port}:127.0.0.1:${config.port}`,
      sshHost,
    ],
    { stdio: "inherit" },
  );
try {
  for (const projectId of projects) {
    const url = `http://127.0.0.1:${config.port}/sites/${projectId}/`;
    let ready = false;
    for (let i = 0; i < 15 && !ready; i++) {
      ready = (await observePilot(config, projectId)).state !== "unknown";
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!ready) throw Error("L’identité du pilote distant ne correspond pas à sa configuration.");
    console.log(`Pilote distant joignable par SSH. ${url}`);
  }
} catch (error) {
  if (!existing)
    spawnSync("ssh", [...ssh, "-S", socket, "-O", "exit", sshHost], { stdio: "ignore" });
  throw error;
}
