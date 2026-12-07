import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const route = "/aide";
const screen = "Aide de la galerie";
const source = "aide/index.html";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function createAdditionalScreenFixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "crewmunk-e6-aide-"));
  let browser;
  try {
    const repository = join(root, "repository");
    const directory = join(root, "initial");
    const correctedDirectory = join(root, "corrected");
    for (const name of [repository, directory, correctedDirectory])
      mkdirSync(name, { mode: 0o700 });
    const git = (args) =>
      execFileSync(
        "/usr/bin/git",
        ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null", ...args],
        {
          cwd: repository,
          env: {
            PATH: "/usr/bin:/bin",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_AUTHOR_DATE: "2026-11-18T00:00:00+00:00",
            GIT_COMMITTER_DATE: "2026-11-18T00:00:00+00:00",
            GIT_AUTHOR_NAME: "Recette synthétique",
            GIT_COMMITTER_NAME: "Recette synthétique",
            GIT_AUTHOR_EMAIL: "recette@example.invalid",
            GIT_COMMITTER_EMAIL: "recette@example.invalid",
          },
          timeout: 5000,
        },
      );
    git(["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=main"]);
    mkdirSync(join(repository, "aide"), { mode: 0o700 });
    browser = await chromium.launch({ headless: true, channel: "chrome" });
    const context = await browser.newContext({
      locale: "fr-FR",
      offline: true,
      viewport: { width: 600, height: 320 },
    });
    const page = await context.newPage();
    async function build(location, file, label, target) {
      const html = [
        '<!doctype html><html lang="fr"><meta charset="utf-8"><title>Aide de la galerie</title>',
        "<main><h1>Aide de la galerie</h1>",
        `<p id="${target}">${label}</p></main></html>\n`,
      ].join("");
      writeFileSync(join(repository, source), html, { mode: 0o600 });
      git(["add", "--", source]);
      git(["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", label]);
      const sourceSha = git(["rev-parse", "HEAD"]).toString().trim();
      const htmlBytes = git(["show", `${sourceSha}:${source}`]);
      const htmlFile = `${file}.html`;
      const capture = `${file}.png`;
      writeFileSync(join(location, htmlFile), htmlBytes, { mode: 0o600 });
      await page.setContent(htmlBytes.toString("utf8"));
      const image = await page.screenshot({ path: join(location, capture) });
      return {
        sourceSha,
        html: htmlFile,
        sha256: sha256(htmlBytes),
        capture,
        captureSha256: sha256(image),
      };
    }
    const base = await build(directory, "base", "Consulter l’aide", "base-guide");
    const initial = await build(directory, "candidate", "Consigne à revoir", "instructions");
    const corrected = await build(
      correctedDirectory,
      "candidate",
      "Guide de sélection à jour",
      "selection-guide",
    );
    for (const [location, candidate] of [
      [directory, initial],
      [correctedDirectory, corrected],
    ]) {
      const diff = "candidate.diff";
      const diffBytes = git(["diff", base.sourceSha, candidate.sourceSha, "--", source]);
      writeFileSync(join(location, diff), diffBytes, { mode: 0o600 });
      writeFileSync(
        join(location, "manifest.json"),
        JSON.stringify({
          route,
          screen,
          base,
          candidate,
          diff,
          diffSha256: sha256(diffBytes),
        }),
        { mode: 0o600 },
      );
    }
    return { root, additionalScreens: [{ directory, correctedDirectory }] };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  } finally {
    await browser?.close();
  }
}
