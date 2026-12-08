import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { ROOT } from "../e2/run.mjs";
import { apiRuntime, prepareApiRelease } from "./api-oci-local.mjs";
import { finishLinuxProbe } from "./backup-handoff-linux.mjs";
import { readPrivateFile, writePrivateFile } from "./backup-handoff.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import { attestOciArchive, maxArchive, verifyOciArchive } from "./oci-backup-data.mjs";
import {
  Refusal,
  apple,
  createLayout,
  engineStatus,
  execute,
  layerMedia,
  output,
  pack,
  readCachedBlob,
  requireCheck,
  sha256,
  signAndVerify,
  tar,
  text,
  verifyImportedImage,
  write,
} from "./oci-release-local.mjs";

const postgresIndex = {
  digest: "sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c",
  size: 10229,
};
const postgresManifest = "sha256:5d1822a7565aecbf17323dd54754ab8b832963e62b9512f465c2f155db9262dd";
const maxMemberBytes = 192 * 1024 * 1024;
const pgBin = "/usr/lib/postgresql/18/bin";
const node = apiRuntime.executable;
const label = "crewmunk.e8.api-pg-oci";

function blobDigest(bytes) {
  return `sha256:${sha256(bytes)}`;
}

function readLayout({ layout }, digest, expectedSize) {
  requireCheck(/^sha256:[a-f0-9]{64}$/.test(digest), "digest-layout-api-invalide");
  const path = join(layout, "blobs/sha256", digest.slice(7));
  const stat = lstatSync(path);
  requireCheck(stat.isFile() && stat.size === expectedSize, "membre-layout-api-inattendu");
  const bytes = readFileSync(path);
  requireCheck(blobDigest(bytes) === digest, "membre-layout-api-divergent");
  return bytes;
}

function applicationLayer(api, pg, pgConfig) {
  const apiIndex = JSON.parse(readFileSync(join(api.image.layout, "index.json")));
  const [apiRef] = apiIndex.manifests;
  requireCheck(
    apiIndex.manifests.length === 1 && apiRef.digest === api.image.digest,
    "index-api-divergent",
  );
  const apiManifest = JSON.parse(readLayout(api.image, apiRef.digest, apiRef.size));
  const apiConfig = JSON.parse(
    readLayout(api.image, apiManifest.config.digest, apiManifest.config.size),
  );
  const [apiBase, app] = apiManifest.layers;
  requireCheck(
    apiManifest.layers.length === 2 &&
      apiBase.digest === pg.layers[0].digest &&
      apiConfig.rootfs.diff_ids[0] === pgConfig.rootfs.diff_ids[0],
    "socle-debian-api-pg-divergent",
  );

  return {
    descriptor: app,
    diffId: apiConfig.rootfs.diff_ids[1],
    imageConfig: apiConfig.config,
    bytes: readLayout(api.image, app.digest, app.size),
  };
}

function assemble(lab, commit, api, alias, update) {
  const index = JSON.parse(readCachedBlob(postgresIndex));
  const pgCandidates = index.manifests.filter(
    (entry) =>
      entry.digest === postgresManifest &&
      entry.platform?.architecture === "arm64" &&
      entry.platform?.os === "linux",
  );
  requireCheck(pgCandidates.length === 1, "manifeste-pg-arm64-indisponible");
  const pg = JSON.parse(readCachedBlob(pgCandidates[0]));
  const pgConfig = JSON.parse(readCachedBlob(pg.config));
  requireCheck(
    pgConfig.os === "linux" &&
      pgConfig.architecture === "arm64" &&
      pg.layers.length === pgConfig.rootfs.diff_ids.length,
    "configuration-pg-arm64-inattendue",
  );
  const primary = applicationLayer(api, pg, pgConfig);
  const applications = [primary, ...(update ? [applicationLayer(update, pg, pgConfig)] : [])];
  const descriptors = [...pg.layers, ...applications.map(({ descriptor }) => descriptor)];
  const diffIds = [...pgConfig.rootfs.diff_ids, ...applications.map(({ diffId }) => diffId)];
  const composed = join(lab, "composed");
  const { store, finish } = createLayout(composed, "api");
  const layers = descriptors.map((descriptor, index) => {
    requireCheck(
      descriptor.mediaType === `${layerMedia}+gzip` && descriptor.size <= maxMemberBytes,
      "couche-oci-incompatible",
    );
    const bytes =
      index < pg.layers.length
        ? readCachedBlob(descriptor)
        : applications[index - pg.layers.length].bytes;
    requireCheck(
      blobDigest(gunzipSync(bytes, { maxOutputLength: 640 * 1024 * 1024 })) === diffIds[index],
      "diff-id-api-pg-divergent",
    );
    return store(descriptor.mediaType, bytes);
  });
  const image = finish(
    alias,
    {
      ...primary.imageConfig,
      Labels: {
        ...primary.imageConfig.Labels,
        "org.opencontainers.image.title": "Crewmunk API et PostgreSQL · recette locale",
        "crewmunk.e8.api.parent": api.image.digest,
        "crewmunk.e8.pg.parent": postgresManifest,
        ...(update && { "crewmunk.e8.update.parent": update.image.digest }),
      },
    },
    layers,
    diffIds,
  );
  requireCheck(
    applications.every(
      ({ descriptor }, index) => image.layers[pg.layers.length + index] === descriptor.digest,
    ),
    "couche-application-remplacee",
  );

  const metadata = join(lab, "metadata");
  const metadataTar = join(lab, "metadata.tar");
  mkdirSync(metadata, { mode: 0o700 });
  output("git", [
    "archive",
    `--output=${metadataTar}`,
    commit,
    "package.json",
    "apps/api/package.json",
    "apps/worker/package.json",
    "packages/db/migrations",
  ]);
  output(tar, ["-xf", metadataTar, "-C", metadata]);
  const releaseSha256 = signAndVerify(metadata, composed, commit, { api: image.digest });
  const { archive, archiveSha256 } = pack(composed, "api", image, maxMemberBytes);
  rmSync(metadata, { recursive: true });
  rmSync(metadataTar);
  return {
    image,
    archive,
    archiveSha256,
    releaseSha256,
    apiLayer: primary.descriptor.digest,
    ...(update && { updateLayer: applications[1].descriptor.digest }),
  };
}

function observed(b, args, { diagnostic, ...options } = {}) {
  const result = execute(b, args, { timeout: 45_000, ...options, allowFailure: true });
  if (result.status === 0) return result.stdout;
  const stderr = result.stderr.toString("utf8");
  const pgLog = stderr.match(/^CREWMUNK_BOOT_PG64:([A-Za-z0-9+/=]{4,4096})$/m)?.[1];
  if (pgLog && diagnostic) write(diagnostic, Buffer.from(pgLog, "base64"));
  // The private lab keeps the guest's stderr, so a bare status still has its cause on file.
  if (diagnostic) write(`${diagnostic}.stderr`, stderr.slice(-16_384));
  const reason =
    result.error?.code ??
    stderr.match(/CREWMUNK_LAB_PHASE:([A-Za-z0-9_-]+)/)?.[1] ??
    stderr.match(/\b(?:ERR_[A-Z0-9_]+|EACCES|ENOENT|ECONNREFUSED|Code=22)\b/)?.[0] ??
    result.signal ??
    String(result.status);
  throw new Refusal(`${args[0]}-${reason}`);
}

function guestProbe(prepared, alias, report, action, { allowRunning = false } = {}) {
  const initialStatus = engineStatus();
  requireCheck(initialStatus === 1 || allowRunning, "moteur-doit-etre-arrete");
  report.engineStartStatus = initialStatus;
  const id = `crewmunk-e8-api-pg-${randomUUID()}`;
  const native = (args, options) => observed(apple, args, options);
  const nativeJson = (args) => JSON.parse(native(args));
  const guests = () => nativeJson(["list", "--all", "--format", "json"]);
  const images = () => nativeJson(["image", "list", "--format", "json"]);
  const guest = () => guests().find((item) => item.configuration.id === id);
  const image = () => images().find((item) => item.reference === alias);
  const idle = () => native(["list", "--quiet"]).toString("utf8").trim() === "";
  const inventory = () => ({
    guests: guests()
      .map(({ configuration }) => configuration.id)
      .sort(),
    images: images()
      .map(({ reference, descriptor }) => [reference, descriptor.digest])
      .sort(),
    volumes: nativeJson(["volume", "list", "--format", "json"])
      .map(({ name }) => name)
      .sort(),
    networks: nativeJson(["network", "list", "--format", "json"])
      .map(({ id }) => id)
      .sort(),
  });
  let started = false;
  let imageRequested = false;
  let guestRequested = false;
  let before;
  try {
    report.phase = "demarrage-apple";
    if (initialStatus === 1) {
      started = true;
      native(["system", "start", "--disable-kernel-install", "--timeout", "15"]);
      requireCheck(idle(), "invites-preexistants-actifs");
    }
    requireCheck(!image() && !guest(), "identites-de-recette-occupees");
    before = inventory();
    report.phase = "import-signe";
    requireCheck(
      sha256(readFileSync(prepared.archive)) === prepared.archiveSha256,
      "archive-composite-divergente",
    );
    imageRequested = true;
    native(["image", "load", "--input", prepared.archive]);
    report.importedDigest = verifyImportedImage(prepared.image, image()?.descriptor.digest);
    report.phase = "invite-loopback-seul";
    const entry = "/bin/sleep";
    const args = ["300"];
    guestRequested = true;
    native([
      "create",
      "--name",
      id,
      "--scheme",
      "http",
      "--label",
      `${label}=${id}`,
      "--platform",
      "linux/arm64",
      "--network",
      "none",
      "--no-dns",
      "--cpus",
      "2",
      "--memory",
      "1G",
      "--user",
      "0:0",
      "--entrypoint",
      entry,
      alias,
      ...args,
    ]);
    const config = guest()?.configuration;
    requireCheck(
      config?.labels[label] === id &&
        [report.importedDigest, prepared.image.digest].includes(config.image.descriptor.digest) &&
        config.networks?.length === 0 &&
        config.mounts?.length === 0 &&
        config.publishedPorts?.length === 0 &&
        config.publishedSockets?.length === 0 &&
        config.initProcess.executable === entry &&
        JSON.stringify(config.initProcess.arguments) === JSON.stringify(args),
      "profil-invite-composite-divergent",
    );
    native(["start", id]);
    const exec = (command, options) =>
      native(
        [
          "exec",
          ...(options?.input ? ["--interactive"] : []),
          "--user",
          "0:0",
          "--workdir",
          apiRuntime.workingDir,
          id,
          ...command,
        ],
        options,
      );
    report.phase = "controle-binaires";
    report.versions = {
      node: exec([node, "--version"]).toString("utf8").trim(),
      postgres: exec([`${pgBin}/postgres`, "--version"])
        .toString("utf8")
        .trim(),
    };
    requireCheck(
      report.versions.node === "v26.14.0" &&
        /^postgres \(PostgreSQL\) 18\.0\b/.test(report.versions.postgres),
      "versions-composites-divergentes",
    );
    requireCheck(
      exec(["/bin/ls", "/sys/class/net"]).toString("utf8").trim() === "lo",
      "interface-invite-externe",
    );
    action?.(exec);
  } finally {
    finishLinuxProbe(id, alias, {
      guest() {
        if (!guestRequested) return;
        const entry = guest();
        if (entry) {
          requireCheck(entry.configuration.labels[label] === id, "invite-composite-non-possede");
          native(["delete", "--force", id]);
        }
        requireCheck(!guest(), "invite-composite-encore-present");
      },
      image() {
        if (!imageRequested) return;
        const entry = image();
        if (entry) {
          verifyImportedImage(prepared.image, entry.descriptor.digest);
          native(["image", "delete", alias]);
        }
        requireCheck(!image(), "alias-composite-encore-present");
      },
      inventories() {
        if (!before) return;
        const after = inventory();
        report.inventoriesUnchanged = JSON.stringify(before) === JSON.stringify(after);
        requireCheck(
          allowRunning || report.inventoriesUnchanged,
          "inventaires-composites-differents",
        );
        report.inventory = Object.fromEntries(
          Object.entries(after).map(([key, value]) => [key, value.length]),
        );
      },
      engine() {
        if (started && engineStatus() === 0) {
          requireCheck(idle(), "invites-etrangers-actifs");
          native(["system", "stop"]);
        }
        report.engineEndStatus = engineStatus();
        requireCheck(report.engineEndStatus === initialStatus, "etat-moteur-modifie");
      },
    });
    report.cleanup = true;
  }
}

function workloadProof(exec, api, diagnostic, operation, anchor, payload, rollback) {
  const script = (name) => readFileSync(new URL(name, import.meta.url));
  const workload = script("api-pg-oci-workload.mjs").toString("utf8");
  const witness = script("workflow-witness.mjs").toString("base64");
  const helpers = operation
    ? [
        script("oci-backup-data.mjs").toString("base64"),
        script("archive-crypto.mjs").toString("base64"),
        script("restore-github-publications.mjs").toString("base64"),
        script("restore-pilot-operations.mjs").toString("base64"),
      ]
    : [];
  const outcome = JSON.parse(
    exec(
      [
        node,
        "--input-type=module",
        "-e",
        workload,
        "--",
        JSON.stringify({ api: apiRuntime, contents: api.contents, operation, anchor, rollback }),
        witness,
        ...helpers,
      ],
      {
        timeout: 90_000,
        diagnostic,
        ...(payload && { input: `${JSON.stringify(payload)}\n` }),
      },
    ),
  );
  requireCheck(
    outcome.postgres.version === 180000 &&
      outcome.apiRuntime.launchedSignedEntrypoint &&
      outcome.queue.sameAdmissionAndCompletedJob &&
      outcome.queue.externalCalls === 0 &&
      outcome.sameSignedRuntimeFilesBeforeAndAfter &&
      outcome.gracefulApiAndPostgresShutdown,
    "resultat-api-pg-incomplet",
  );
  return outcome;
}

function restoreExercise(lab, api, prepared, alias, report, transition) {
  const anchor = {
    commit: transition?.sourceCommit ?? report.commit,
    imageDigest: (transition?.sourceComposite ?? prepared).image.digest,
    captureId: randomUUID(),
  };
  const migrationTags = new Set(
    JSON.parse(
      text("git", ["show", `${anchor.commit}:packages/db/migrations/meta/_journal.json`]),
    ).entries.map(({ tag }) => tag),
  );
  const key = randomBytes(32).toString("hex");
  const trusted = join(lab, "trust");
  const transport = join(lab, "transport");
  const incoming = join(lab, "incoming");
  for (const path of [trusted, transport, incoming]) mkdirSync(path, { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicPath = join(trusted, "trust.pub");
  writePrivateFile(publicPath, publicKey.export({ format: "pem", type: "spki" }), 4096);
  report.source = {};
  report.phase = "invite-source";
  let encrypted;
  let postCaptureRunPath;
  guestProbe(
    transition?.sourceComposite ?? prepared,
    transition?.sourceAlias ?? alias,
    report.source,
    (exec) => {
      const { capture, ...outcome } = workloadProof(
        exec,
        api,
        join(lab, "PG-BOOT-CAPTURE.log"),
        "capture",
        anchor,
        { key },
        transition?.expectation,
      );
      if (transition) {
        const { postCaptureRunPath: path, ...observed } = outcome.transition;
        postCaptureRunPath = path;
        requireCheck(
          observed.versionARefusedAfterMigration &&
            observed.migrationAttempts.join() === "1,0" &&
            observed.sameClusterVerified &&
            observed.postCaptureRunRetainedOnUpgradedCluster,
          "transition-rollback-incomplete",
        );
        outcome.transition = observed;
      }
      requireCheck(
        capture.sourceApiStoppedBeforeDump && capture.sessionRowsExcluded,
        "archive-source-incomplete",
      );
      const { archive, ...captureProof } = capture;
      encrypted = Buffer.from(archive, "base64");
      Object.assign(report.source, outcome, { capture: captureProof });
    },
    { allowRunning: true },
  );
  requireCheck(report.source.cleanup, "nettoyage-source-incomplet");
  report.phase = "verification-transfert";
  const { manifest, signature } = attestOciArchive(anchor, encrypted, privateKey);
  for (const [file, bytes, limit] of [
    ["archive.gcm", encrypted, maxArchive],
    ["manifest.json", manifest, 1024],
    ["manifest.sig", signature, 64],
  ]) {
    const first = join(transport, file);
    writePrivateFile(first, bytes, limit);
    writePrivateFile(join(incoming, file), readPrivateFile(first, limit), limit);
  }
  const archive = readPrivateFile(join(incoming, "archive.gcm"), maxArchive);
  const evidence = {
    manifest: readPrivateFile(join(incoming, "manifest.json"), 1024),
    signature: readPrivateFile(join(incoming, "manifest.sig"), 64),
    publicKey: readPrivateFile(publicPath, 4096),
  };
  const attested = verifyOciArchive(anchor, archive, evidence);
  const tampered = Buffer.from(archive);
  tampered[0] ^= 1;
  assert.throws(() => verifyOciArchive(anchor, tampered, evidence));
  assert.throws(() => verifyOciArchive({ ...anchor, captureId: randomUUID() }, archive, evidence));
  report.handoff = {
    ...attested.archive,
    manifestSha256: sha256(evidence.manifest),
    tamperingAndWrongCaptureRefusedBeforeTarget: true,
    reloadedFromSeparatePrivatePath: true,
    ...(transition && {
      sourceImageDigest: attested.imageDigest,
      expectedRecoveryImageDigest: transition.expectation.recoveryImageDigest,
    }),
  };
  report.target = {};
  report.phase = "invite-restaure";
  guestProbe(
    prepared,
    alias,
    report.target,
    (exec) => {
      const outcome = workloadProof(
        exec,
        api,
        join(lab, "PG-BOOT-RESTORE.log"),
        "restore",
        anchor,
        {
          key,
          archive: archive.toString("base64"),
          ...Object.fromEntries(
            Object.entries(evidence).map(([name, bytes]) => [name, bytes.toString("base64")]),
          ),
          ...(transition && { postCaptureRunPath }),
        },
        transition?.expectation,
      );
      if (transition) {
        requireCheck(
          outcome.restoration.quarantineChecked &&
            outcome.restoration.explicitResume &&
            outcome.restoration.signedRecoveryImageMatched &&
            outcome.restoration.postCaptureRunAbsentFromSqlAndHttp &&
            outcome.restoration.postCaptureRunSha256 ===
              report.source.transition.postCaptureRunSha256,
          "quarantaine-rollback-incomplete",
        );
      } else {
        const sourceGit = report.source.logicalState?.projectGit;
        const targetGit = outcome.logicalState?.projectGit;
        const postCaptureBinding = report.source.capture.postCaptureBindingSha256;
        const digests = [
          sourceGit?.originSha256,
          sourceGit?.bindingSha256,
          targetGit?.originSha256,
          targetGit?.bindingSha256,
          postCaptureBinding,
        ];
        requireCheck(
          outcome.restoration.projectGitCheckedBeforeApi === true &&
            digests.every(
              (digest) =>
                typeof digest === "string" && digest.length === 64 && /^[0-9a-f]{64}$/.test(digest),
            ) &&
            isDeepStrictEqual(sourceGit, targetGit) &&
            postCaptureBinding !== targetGit.bindingSha256,
          "provenance-depots-restaures-incomplete",
        );
        for (const { migration, field, postCapture, checked, capturedStates, changedStates } of [
          {
            migration: "0027_github_publications",
            field: "githubPublications",
            postCapture: "postCaptureGithubPublications",
            checked: "githubPublicationsCheckedBeforeAndAfterApi",
            capturedStates: { pushing: 1, opening: 1, published: 0 },
            changedStates: { pushing: 1, opening: 0, published: 1 },
          },
          {
            migration: "0028_project_pilot_operations",
            field: "pilotOperations",
            postCapture: "postCapturePilotOperations",
            checked: "pilotOperationsCheckedBeforeAndAfterApi",
            capturedStates: { authorized: 1, unknown: 1, applied: 0 },
            changedStates: { authorized: 1, unknown: 0, applied: 1 },
          },
        ]) {
          if (!migrationTags.has(migration)) continue;
          const captured = report.source.logicalState[field];
          const changed = report.source.capture[postCapture];
          requireCheck(
            outcome.restoration[checked] === true &&
              outcome.restoration.sessionsExcluded === true &&
              captured?.total === 2 &&
              changed?.total === 2 &&
              isDeepStrictEqual(captured.states, capturedStates) &&
              isDeepStrictEqual(changed.states, changedStates) &&
              /^[0-9a-f]{64}$/.test(captured.ledgerSha256) &&
              /^[0-9a-f]{64}$/.test(changed.ledgerSha256) &&
              captured.ledgerSha256 !== changed.ledgerSha256 &&
              isDeepStrictEqual(outcome.logicalState[field], captured),
            `journal-restaure-incomplet-${migration}`,
          );
        }
        if (migrationTags.has("0032_project_live_revisions")) {
          const captured = report.source.logicalState?.projectLiveRevision;
          const changed = report.source.capture.postCaptureProjectLiveRevision;
          requireCheck(
            outcome.restoration.projectLiveRevisionCheckedBeforeApiReadOnly === true &&
              outcome.logicalState?.projectLiveRevision === captured &&
              typeof captured === "string" &&
              /^[1-9][0-9]*$/.test(captured) &&
              typeof changed === "string" &&
              /^[1-9][0-9]*$/.test(changed) &&
              BigInt(changed) === BigInt(captured) + 1n,
            "revision-projet-restauree-incomplete",
          );
        }
      }
      requireCheck(
        outcome.restoration.cloneStorageDistinct &&
          outcome.restoration.projectAndRunReadAfterReauthentication &&
          outcome.restoration.authenticationSecretRotated &&
          JSON.stringify(outcome.logicalState) === JSON.stringify(report.source.logicalState) &&
          outcome.queue.receiptSha256 === report.source.queue.receiptSha256 &&
          outcome.restoration.filesVerified === report.source.capture.files,
        "etat-restaure-different",
      );
      Object.assign(report.target, outcome);
    },
    { allowRunning: true },
  );
  requireCheck(report.target.cleanup, "nettoyage-cible-incomplet");
  report.phase = "nettoyage";
}

const rollbackSource = "01b544fbf7722b8e33ad606672564187fc0e886a";
const rollbackUpdate = "b78870a4bd2171a9fbed465bd6219b9b4f8a62b4";
const updatedRuntime = {
  ...apiRuntime,
  workingDir: "/srv/crewmunk/update",
  entrypoint: "/srv/crewmunk/update/dist/main-e3.js",
};

function readSignedRelease(lab, finalSql, count) {
  const data = JSON.parse(readFileSync(join(lab, "release.json")));
  requireCheck(
    data.migrations.length === count && data.migrations.at(-1).file === finalSql,
    "versions-historiques-divergentes",
  );
  return data;
}

function prepareRollback(lab, api, prepared, report) {
  const nextRoot = join(lab, "update");
  const sourceRoot = join(lab, "source-composite");
  for (const path of [nextRoot, sourceRoot]) mkdirSync(path, { mode: 0o700 });
  const sourceAlias = `127.0.0.1:0/crewmunk-e8-rollback-${randomUUID()}:local`;
  const update = prepareApiRelease(nextRoot, rollbackUpdate, sourceAlias, updatedRuntime);
  const a = readSignedRelease(join(lab, "api"), "0017_project_test_settings.sql", 18);
  const b = readSignedRelease(nextRoot, "0018_project_idea_briefs.sql", 19);
  requireCheck(
    JSON.stringify(a.migrations) === JSON.stringify(b.migrations.slice(0, -1)),
    "prefixe-migrations-a-b-divergent",
  );
  const sourceComposite = assemble(sourceRoot, rollbackSource, api, sourceAlias, update);
  report.transitionImages = {
    sourceCommit: rollbackSource,
    updateCommit: rollbackUpdate,
    dualDigest: sourceComposite.image.digest,
    dualReleaseV2Sha256: sourceComposite.releaseSha256,
    updateImageDigest: update.image.digest,
    updateReleaseV2Sha256: update.releaseSha256,
    applicationLayerA: sourceComposite.apiLayer,
    applicationLayerB: sourceComposite.updateLayer,
    migrationB: b.migrations.at(-1).file,
  };
  return {
    sourceCommit: rollbackSource,
    sourceAlias,
    sourceComposite,
    expectation: {
      update: updatedRuntime,
      contents: update.contents,
      sourceMigrations: 18,
      updatedMigrations: 19,
      recoveryImageDigest: prepared.image.digest,
    },
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = {
    control: "E8-API-PG-OCI-LOCAL",
    status: "FAIL",
    containerRuntime: containerRuntime.name,
  };
  let lab;
  try {
    requireCheck(
      process.argv.length === 2 ||
        (process.argv.length === 3 &&
          ["--probe-only", "--restore-archive", "--rollback-0018"].includes(process.argv[2])),
      "arguments-inattendus",
    );
    requireCheck(
      process.platform === "darwin" &&
        process.arch === "arm64" &&
        process.versions.node === "26.14.0",
      "plateforme-du-banc-differente",
    );
    const commit = text("git", ["rev-parse", "HEAD"]);
    report.commit = commit;
    const rollback = process.argv[2] === "--rollback-0018";
    const productCommit = rollback ? rollbackSource : commit;
    if (rollback) report.control = "E8-OCI-ROLLBACK-0018";
    mkdirSync(join(ROOT, ".cache"), { recursive: true, mode: 0o700 });
    lab = realpathSync(mkdtempSync(join(ROOT, ".cache/e8-api-pg-oci-")));
    const alias = `127.0.0.1:0/crewmunk-e8-api-pg-${randomUUID()}:local`;
    const apiLab = join(lab, "api");
    mkdirSync(apiLab, { mode: 0o700 });
    report.phase = "api-signee";
    const api = prepareApiRelease(apiLab, productCommit, alias);
    report.api = {
      imageDigest: api.image.digest,
      releaseSha256: api.releaseSha256,
      ...api.contents,
    };
    report.phase = "composition-signee";
    const prepared = assemble(lab, productCommit, api, alias);
    report.composite = prepared;
    const probeOnly = process.argv[2] === "--probe-only";
    if (rollback) {
      report.phase = "preparation-rollback";
      const transition = prepareRollback(lab, api, prepared, report);
      requireCheck(
        transition.sourceComposite.apiLayer === prepared.apiLayer,
        "couche-a-differente",
      );
      restoreExercise(lab, api, prepared, alias, report, transition);
    } else if (process.argv[2] === "--restore-archive") {
      restoreExercise(lab, api, prepared, alias, report);
    } else {
      guestProbe(
        prepared,
        alias,
        report,
        probeOnly
          ? undefined
          : (exec) => {
              report.phase = "api-pg-simule";
              Object.assign(report, workloadProof(exec, api, join(lab, "PG-BOOT.log")));
            },
      );
    }
    report.status = probeOnly ? "BINARIES_VERIFIED" : "PASS";
  } catch (error) {
    report.failure = error instanceof Refusal ? error.message : "controle-composite-refuse";
    if (error.recovery) report.recovery = error.recovery;
  }
  if (lab) {
    report.privateReceipt = join(lab, "RESULT.json");
    write(report.privateReceipt, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report));
  if (report.status === "FAIL") process.exitCode = 1;
}
