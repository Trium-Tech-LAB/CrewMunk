// T6 native recipe proof. SOURCE PREPARED / NOT_RUN: explicit native lease required.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { terminateChild } from "../e1/run.mjs";
import { ROOT, environmentFor } from "./run.mjs";

const script = path.join(ROOT, "quality/e2/run.mjs");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function privateJson(file) {
  const stat = lstatSync(file);
  assert.equal(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o777) === 0o600,
    true,
    "fichier privé exact requis",
  );
  return JSON.parse(readFileSync(file, "utf8"));
}
function immutableHashes(root) {
  return Object.fromEntries(
    [
      "resource.json",
      "recipe.json",
      "fixture.json",
      "cluster-secrets.json",
      "context.json",
      "artifacts/.owner.json",
    ].map((name) => [name, digest(readFileSync(path.join(root, name)))]),
  );
}
function startLocal(stateRoot) {
  const child = spawn(process.execPath, [script, "local"], {
    cwd: ROOT,
    detached: true,
    env: { ...environmentFor("base", {}), CREWMUNK_E2_STATE_ROOT: stateRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let resolveExit;
  const ended = new Promise((resolve) => {
    resolveExit = resolve;
  });
  let resolveReady;
  let rejectReady;
  let readySeen = false;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  const handle = {
    child,
    ready,
    ended,
    evidenceDir: undefined,
    async stop() {
      await terminateChild(child);
      return ended;
    },
  };
  const timeout = setTimeout(() => {
    child.kill("SIGTERM");
    rejectReady(new Error("Readiness locale absente dans la borne45s."));
  }, 45000);
  child.once("error", () => {
    clearTimeout(timeout);
    rejectReady(new Error("Lancement local refusé."));
    resolveExit({ code: 1, signal: null });
  });
  child.once("close", (code, signal) => {
    clearTimeout(timeout);
    if (!readySeen) rejectReady(new Error("Recette terminée avant readiness."));
    resolveExit({ code, signal });
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("Preuves E2 : ")) handle.evidenceDir = line.slice("Preuves E2 : ".length);
    try {
      const value = JSON.parse(line);
      if (value.event === "e2-local-ready") {
        readySeen = true;
        clearTimeout(timeout);
        resolveReady(value);
      }
    } catch {}
  });
  child.stderr.resume(); // No private output copied to logs or assertion failures.
  return handle;
}
function stoppedProof(handle, stateRoot, marker) {
  assert.equal(typeof handle.evidenceDir, "string", "chemin du reçu d’arrêt requis");
  const resultFile = path.join(handle.evidenceDir, "RESULT.json");
  const preservationFile = path.join(handle.evidenceDir, "pg/PRESERVATION.json");
  assert.equal(
    existsSync(resultFile) && existsSync(preservationFile),
    true,
    "reçus arrêt/préservation réellement écrits",
  );
  const result = JSON.parse(readFileSync(resultFile, "utf8"));
  const proof = JSON.parse(readFileSync(preservationFile, "utf8"));
  assert.equal(result.code, 0);
  assert.equal(result.persistentDataPreserved, true);
  assert.equal(proof.preserved, true);
  assert.equal(proof.finalAll.includes(marker.containerName), true);
  assert.equal(proof.finalRunning.includes(marker.containerName), false);
  assert.equal(existsSync(stateRoot), true);
}

test(
  "recette réelle conserve données, PJ, simulation, paquet et retrait B entre arrêt/reprise puis reset exact",
  { timeout: 240000 },
  async () => {
    const stateRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-cycle-")));
    const runId = randomUUID();
    const evidenceDir = path.join(
      ROOT,
      "implementation/evidence/e2-local/lifecycle-integration/native-cycles",
      runId,
    );
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const registerFile = path.join(evidenceDir, "RESOURCE_REGISTER.json");
    let first;
    let second;
    let marker;
    let resetDone = false;
    const register = () =>
      writeFileSync(
        registerFile,
        JSON.stringify(
          {
            owner: "g0_inventory",
            runId,
            stateRoot,
            containerName: marker?.containerName,
            volumeName: marker?.volumeName,
            resetDone,
            stateRetainedOnFailure: !resetDone,
            noPrivateValuesLogged: true,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    register();
    try {
      first = startLocal(stateRoot);
      await first.ready;
      marker = privateJson(path.join(stateRoot, "resource.json"));
      register();
      const context = privateJson(path.join(stateRoot, "context.json"));
      const fixture = privateJson(path.join(stateRoot, "fixture.json"));
      const immutable = immutableHashes(stateRoot);
      const call = (route, cookie, method = "GET", body = undefined) =>
        fetch(`${context.apiOrigin}${route}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            origin: context.webOrigin,
            "x-crewmunk-csrf": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(route.endsWith("/wait") ? 30000 : 8000),
        });
      const login = async (key) => {
        const response = await call("/api/e1/login", undefined, "POST", {
          email: fixture.identities[key].email,
          password: fixture.identities[key].password,
        });
        assert.equal(response.status, 200);
        return response.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .join("; ");
      };
      const a = await login("a");
      const b = await login("b");
      const base = `/api/e2/projects/${fixture.projects.a}`;
      const made = await call(`${base}/conversations`, a, "POST", {
        requestKey: randomUUID(),
        title: "Modification persistante synthétique",
      });
      assert.equal(made.status, 201);
      const conversation = (await made.json()).conversation;
      const route = `${base}/conversations/${conversation.id}`;
      const posted = await call(`${route}/messages`, a, "POST", {
        requestKey: randomUUID(),
        expectedRevision: 1,
        text: "Rendre le formulaire de contact plus lisible.",
      });
      assert.equal(posted.status, 201);
      const message = (await posted.json()).message;
      const bytes = Buffer.from("Note synthétique persistante.\n");
      const uploaded = await call(`${route}/attachments`, a, "POST", {
        name: "note.txt",
        mediaType: "text/plain",
        base64: bytes.toString("base64"),
      });
      assert.equal(uploaded.status, 201);
      const attachment = (await uploaded.json()).attachment;
      assert.equal(attachment.sha256 === digest(bytes), true);
      const drafted = await call(`${route}/draft`, a, "PUT", {
        expectedRevision: 1,
        objective: "Lisibilité",
        result: "Contact accessible",
        criteria: ["Libellés lisibles"],
        impacts: "Formulaire existant",
      });
      assert.equal(drafted.status, 200);
      const sourceResponse = await call(`${base}/sources`, a);
      assert.equal(sourceResponse.status, 200);
      const selectedSource = (await sourceResponse.json()).sources.find(
        (source) =>
          source.status === "active" &&
          source.version === source.latestVersion &&
          Array.from(source.text).length > 0,
      );
      assert.equal(selectedSource !== undefined, true);
      const excerpts = [
        { sourceId: selectedSource.sourceId, version: selectedSource.version, start: 0, end: 1 },
      ];
      const inference = await call(`${route}/previews/inference`, a, "POST", {
        expectedRevision: 2,
        profileId: "local-deterministic",
        messageIds: [message.id],
        attachmentIds: [attachment.id],
        excerpts,
      });
      assert.equal(inference.status, 201);
      const preview = (await inference.json()).preview;
      assert.equal(
        (
          await call(`${route}/previews/${preview.id}/confirm`, a, "POST", {
            sha256: preview.sha256,
          })
        ).status,
        200,
      );
      const admitted = await call(`${route}/attempts`, a, "POST", {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      });
      assert.equal(admitted.status, 202);
      const attemptId = (await admitted.json()).attempt.id;
      const waited = await call(`${route}/attempts/${attemptId}/wait`, a);
      assert.equal(waited.status, 200);
      const attempt = (await waited.json()).attempt;
      assert.equal(attempt.state, "completed");
      assert.equal(
        attempt.message !== null && attempt.message.provenance.externalCalls === 0,
        true,
      );
      assert.equal(
        attempt.message.provenance.citations.length === 1 &&
          attempt.message.provenance.citations[0].sourceId === selectedSource.sourceId &&
          attempt.message.provenance.citations[0].version === selectedSource.version,
        true,
      );
      const current = await call(route, a);
      assert.equal(current.status, 200);
      const detail = await current.json();
      const share = await call(`${route}/previews/share`, a, "POST", {
        expectedRevision: detail.conversation.revision,
        draftRevision: detail.draft.revision,
        includeTitle: true,
        messageIds: [message.id],
        attachmentIds: [attachment.id],
        excerpts,
      });
      assert.equal(share.status, 201);
      const packet = (await share.json()).preview;
      assert.equal(
        (await call(`${route}/previews/${packet.id}/confirm`, a, "POST", { sha256: packet.sha256 }))
          .status,
        200,
      );
      assert.equal((await call(`${base}/conversations`, b)).status, 200);
      const removed = await call(
        `/api/e1/projects/${fixture.projects.a}/members/${fixture.identities.b.id}`,
        a,
        "DELETE",
      );
      assert.equal(removed.status, 200);
      assert.equal((await removed.json()).removed, true);
      assert.equal([403, 404].includes((await call(`${base}/conversations`, b)).status), true);
      const beforeDetailResponse = await call(route, a);
      assert.equal(beforeDetailResponse.status, 200);
      const beforeDetail = await beforeDetailResponse.json();
      assert.equal(beforeDetail.sharePackets.length, 1);
      const detailHash = digest(JSON.stringify(beforeDetail));
      const attachmentBefore = await call(`${route}/attachments/${attachment.id}`, a);
      assert.equal(attachmentBefore.status, 200);
      assert.equal(
        digest(Buffer.from(await attachmentBefore.arrayBuffer())) === attachment.sha256,
        true,
      );
      // Reset must refuse the actual concurrently active recipe without stopping it.
      const activeReset = spawnSync(process.execPath, [script, "reset"], {
        cwd: ROOT,
        env: { ...environmentFor("base", {}), CREWMUNK_E2_STATE_ROOT: stateRoot },
        encoding: "utf8",
        timeout: 3000,
      });
      assert.equal(activeReset.status !== 0 && activeReset.signal === null, true);
      assert.equal((await fetch(`${context.apiOrigin}/healthz`)).status, 200);
      assert.equal((await first.stop()).code, 0);
      stoppedProof(first, stateRoot, marker);
      assert.equal(JSON.stringify(immutableHashes(stateRoot)) === JSON.stringify(immutable), true);
      second = startLocal(stateRoot);
      await second.ready;
      assert.equal(JSON.stringify(immutableHashes(stateRoot)) === JSON.stringify(immutable), true);
      const resumed = await call(route, a); // Original valid session; no re-login or artificial regrant.
      assert.equal(resumed.status, 200);
      assert.equal(digest(JSON.stringify(await resumed.json())) === detailHash, true);
      const persistedAttempt = await call(`${route}/attempts/${attemptId}`, a);
      assert.equal(persistedAttempt.status, 200);
      assert.equal(
        digest(JSON.stringify((await persistedAttempt.json()).attempt)) ===
          digest(JSON.stringify(attempt)),
        true,
      );
      const attachmentAfter = await call(`${route}/attachments/${attachment.id}`, a);
      assert.equal(attachmentAfter.status, 200);
      assert.equal(
        digest(Buffer.from(await attachmentAfter.arrayBuffer())) === attachment.sha256,
        true,
      );
      assert.equal([403, 404].includes((await call(`${base}/conversations`, b)).status), true);
      const { createDatabase } = await import("../../packages/db/dist/index.js");
      const { pool } = createDatabase(context.databaseUrl);
      try {
        assert.equal(
          (
            await pool.query(
              "SELECT 1 FROM project_memberships WHERE project_id=$1 AND user_id=$2",
              [fixture.projects.a, fixture.identities.b.id],
            )
          ).rowCount,
          0,
        );
        assert.equal(
          (
            await pool.query(
              "SELECT 1 FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
              [fixture.projects.a, fixture.identities.b.id],
            )
          ).rowCount,
          0,
        );
      } finally {
        await pool.end();
      }
      assert.equal((await second.stop()).code, 0);
      stoppedProof(second, stateRoot, marker);
      const reset = spawnSync(process.execPath, [script, "reset"], {
        cwd: ROOT,
        env: { ...environmentFor("base", {}), CREWMUNK_E2_STATE_ROOT: stateRoot },
        encoding: "utf8",
        timeout: 60000,
      });
      assert.equal(reset.status, 0, "reset natif exact doit terminer avec code0");
      assert.equal(reset.signal, null);
      assert.equal(existsSync(stateRoot) || existsSync(`${stateRoot}.lock`), false);
      const resetEvidenceLine = reset.stdout
        .split("\n")
        .find((line) => line.startsWith("Preuves E2 : "));
      assert.equal(typeof resetEvidenceLine, "string", "reset doit fournir son reçu public");
      const resetEvidence = resetEvidenceLine.slice("Preuves E2 : ".length).trim();
      const resetResult = JSON.parse(readFileSync(path.join(resetEvidence, "RESULT.json"), "utf8"));
      assert.equal(resetResult.mode === "reset" && resetResult.code === 0, true);
      assert.equal(
        resetResult.nativeResourcesAbsent === true && resetResult.preserved === true,
        true,
        "absence native et tiers préservés vérifiés avant éventuel arrêt du moteur",
      );
      resetDone = true;
      register();
    } finally {
      if (second) await second.stop();
      if (first) await first.stop();
      register(); // Failure preserves exact owned state for coordinated cleanup, never broad delete.
    }
  },
);
