import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PilotConfigSchema } from "./workflow/pilot-target.js";

const [dir, projectId, operator, branch, port, sshHost] = process.argv.slice(2);
if (
  !dir ||
  !isAbsolute(dir) ||
  !projectId ||
  !operator ||
  !branch ||
  !port ||
  (process.argv.length !== 7 && process.argv.length !== 8)
)
  throw Error(
    "Usage : pnpm pilot:init <nouveau répertoire absolu> <projet UUID> <opérateur> <branche de livraison> <port> [hôte SSH]",
  );
const key = () => randomBytes(32).toString("base64url");
const readKey = key();
const config = PilotConfigSchema.parse({
  id: randomUUID(),
  port: Number(port),
  sshHost,
  controlKey: key(),
  projects: { [projectId]: { branch, operators: [operator], readKey } },
});
mkdirSync(dir, { mode: 0o700 });
const privateFile = { mode: 0o600, flag: "wx" };
const url = `http://127.0.0.1:${config.port}/sites/${projectId}/`;
writeFileSync(join(dir, "pilot.json"), JSON.stringify(config), privateFile);
writeFileSync(
  join(dir, "Accès au pilote.txt"),
  `${url}\nUtilisateur : pilote\nMot de passe de lecture : ${readKey}\n`,
  privateFile,
);
console.log(
  `Pilote initialisé. Adresse et accès en lecture dans ${join(dir, "Accès au pilote.txt")}.`,
);
