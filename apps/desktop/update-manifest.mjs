import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { positionals } = parseArgs({ allowPositionals: true });
const [address, directory] = positionals;
if (positionals.length !== 2) {
  throw new Error(
    "Usage : node apps/desktop/update-manifest.mjs ORIGINE_HTTPS DOSSIER_DES_PAQUETS",
  );
}
const origin = new URL(address);
if (origin.protocol !== "https:" || address.replace(/\/$/, "") !== origin.origin) {
  throw new Error("Fournir l’origine HTTPS canonique du VPS.");
}

const { version } = JSON.parse(await readFile(new URL("package.json", import.meta.url), "utf8"));
const files = {
  "darwin-aarch64-app": "Crewmunk.app.tar.gz",
  "windows-x86_64-nsis": `Crewmunk_${version}_x64-setup.exe`,
  "linux-x86_64-deb": `Crewmunk_${version}_amd64.deb`,
};
const platforms = {};
for (const [target, file] of Object.entries(files)) {
  await access(join(directory, file));
  const signature = (await readFile(join(directory, `${file}.sig`), "utf8")).trim();
  if (!signature) throw new Error(`Signature absente pour ${file}.`);
  platforms[target] = {
    url: new URL(`/desktop/updates/${version}/${file}`, origin).href,
    signature,
  };
}
process.stdout.write(`${JSON.stringify({ version, platforms }, null, 2)}\n`);
