// Trusted-host driver for the owner's Pi-on-Go qualification. Not E4: its own lot root, ledger
// (2 attempts, 10 calls) and receipts; the Go profile binding is read from the E4 root only.
// Library only: the host script supplies getKey, getCostAssurance and drive (the sandbox run).
import { createHash } from "node:crypto";
import {
  constants,
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import { readCandidatePatch, runGoRelayAttempt } from "../e4/go-pilot-host.mjs";
import { PI_RUN_MAX_CALLS } from "../e4/go-pilot-limits.mjs";
import { GO_MODEL, GO_RELAY_LIMITS } from "../e4/go-usage.mjs";
import { GO_PILOT_QUOTE } from "../e4/relay.mjs";
import { runSandboxRecipe } from "../e4/sandbox-drive.mjs";

// Pi 1.6.1 packages/coding-agent/dist/bundle (86 regular files), rebuilt at 745338811405 on
// 2026-12-02 and re-pinned by the owner (D63): the build fetches the live model catalogues and
// stamps generatedAt, so the first build's tree (33b7107a…) cannot be reproduced.
export const PI_BUNDLE_TREE_SHA256 =
  "acecd45a5f0a02417e004b76a231712c62dc47093b4bafeb56253a150cc17127";

// The runtime tree Pi's RPC path needs (runbook): dist/bundle, and package.json for VERSION.
export const PI_RUNTIME = Object.freeze({
  bundleTreeSha256: PI_BUNDLE_TREE_SHA256,
  packageJsonSha256: "1b53052f582c9ce50fa7cc4869c1cd96efb6dcd3e311b8af43f49da54003a191",
});

const invalid = () => new Error("BUNDLE_INVALID");

/**
 * The owner's canonical recipe, run inside the bundle directory:
 * `find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 shasum -a 256 | shasum -a 256`.
 * The bundle holds regular files only: links and special entries are refused, and so are names
 * that shasum would escape (backslash, newline), since the recipe's lines would then differ.
 */
export function piBundleTreeSha256(root) {
  const files = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      const info = lstatSync(file);
      if (info.isDirectory()) walk(file);
      else if (info.isFile() && !/[\\\n\r]/.test(path.relative(root, file)))
        files.push(path.relative(root, file));
      else throw invalid();
    }
  };
  walk(root);
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const listing = createHash("sha256");
  for (const file of files) {
    const digest = createHash("sha256")
      .update(readFileSync(path.join(root, file)))
      .digest("hex");
    listing.update(`${digest}  ${file}\n`);
  }
  return listing.digest("hex");
}

// A copy keeps the build's modes, and the frozen build is read-only: u+w on every directory and
// regular file (links untouched), so the copy can always be removed. The VM still mounts it
// read-only.
function ownerWritable(entry) {
  const info = lstatSync(entry);
  if (!info.isDirectory() && !info.isFile()) return;
  chmodSync(entry, (info.mode & 0o7777) | 0o200);
  if (info.isDirectory())
    for (const name of readdirSync(entry)) ownerWritable(path.join(entry, name));
}

function removeStaging(staging) {
  try {
    ownerWritable(staging);
  } catch {}
  rmSync(staging, { recursive: true, force: true });
}

/**
 * Copies the bundle into a new staging directory, then verifies the copy: the VM mounts what
 * was checked, not a source that can change after the check. A mismatch removes the copy.
 */
export function stagePiBundle(source, staging, expectedSha256) {
  if (
    !path.isAbsolute(staging) ||
    lstatSync(staging, { throwIfNoEntry: false }) ||
    !/^[a-f0-9]{64}$/.test(expectedSha256)
  )
    throw invalid();
  let treeSha256;
  try {
    cpSync(source, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    ownerWritable(staging);
    treeSha256 = piBundleTreeSha256(staging);
  } catch {
    removeStaging(staging);
    throw invalid();
  }
  if (treeSha256 !== expectedSha256) {
    removeStaging(staging);
    throw new Error("BUNDLE_MISMATCH");
  }
  return { path: staging, treeSha256 };
}

/**
 * Stages packageDir/package.json and packageDir/dist/bundle only, each checked after the copy;
 * node_modules and everything else stay behind. The VM mounts the staging directory read-only.
 */
export function stagePiRuntime(packageDir, staging, expected = PI_RUNTIME) {
  if (!path.isAbsolute(staging) || lstatSync(staging, { throwIfNoEntry: false })) throw invalid();
  const manifest = path.join(staging, "package.json");
  let packageJsonSha256;
  try {
    mkdirSync(path.join(staging, "dist"), { recursive: true, mode: 0o755 });
    if (!lstatSync(path.join(packageDir, "package.json")).isFile()) throw invalid();
    copyFileSync(path.join(packageDir, "package.json"), manifest, constants.COPYFILE_EXCL);
    ownerWritable(manifest);
    packageJsonSha256 = createHash("sha256").update(readFileSync(manifest)).digest("hex");
    if (packageJsonSha256 !== expected.packageJsonSha256) throw new Error("BUNDLE_MISMATCH");
    const bundle = path.join(staging, "dist", "bundle");
    stagePiBundle(path.join(packageDir, "dist", "bundle"), bundle, expected.bundleTreeSha256);
  } catch (error) {
    removeStaging(staging);
    throw error.message === "BUNDLE_MISMATCH" ? error : invalid();
  }
  return { path: staging, bundleTreeSha256: expected.bundleTreeSha256, packageJsonSha256 };
}

/**
 * One Pi-on-Go attempt through the Go relay in the "pi-go" lot. drive({ baseUrl, capability, attemptId,
 * deadline, signal }) runs Pi in the sandbox; the capability stays with the host bridge.
 * With socketPath and profileSha256 it runs the run the e4-go-pilot worker admitted, through the
 * same driver as E4 (DECISIONS D-A); without them it is the fixture-only offline mode.
 */
export async function runPiGoAttempt(options, fixture) {
  // E9 (D65): the same admitted run in the e9 lot of its own probed root, never another lot.
  const lot = options?.lot ?? "pi-go";
  if (lot !== "pi-go" && lot !== "e9") return { status: "STOP", reason: "LOT_INVALID" };
  // B1: every admitted Pi run, of either lot, sends PI_RUN_MAX_CALLS Go calls at most.
  if (options?.socketPath !== undefined)
    return runGoPilotDriver({ ...options, lot, maxRunCalls: PI_RUN_MAX_CALLS }, fixture);
  // Offline: a run, its authority and its deadline only ever come from the worker socket; an e9
  // run has no offline mode.
  if (
    lot === "e9" ||
    ["attemptId", "authority", "notAfter"].some((key) => Object.hasOwn(options ?? {}, key))
  )
    return { status: "STOP", reason: "AUTHORITY_REQUIRED" };
  return runGoRelayAttempt("pi-go", options, fixture);
}

const RECIPE = fileURLToPath(new URL("./qualify_pi_go.py", import.meta.url));
const QUALITY = fileURLToPath(new URL("../", import.meta.url));
const IMAGE_RECEIPT = "../implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json";
// Under quality/: every local module qualify_pi_go.py imports, transitively (its sys.path: pi-go,
// then e4/sandbox), and the two sources it reads from disk into the guest (bridge.py, probes.py).
// pi_guest.py holds the pinned task, the tools and the settings. pi-go-host.test.mjs recomputes
// the import closure: a new local import fails it until it is listed here.
export const PI_RECIPE_SOURCES = Object.freeze([
  "pi-go/qualify_pi_go.py",
  "pi-go/pi_guest.py",
  "pi-go/build_pi_image.py",
  "pi-go/image_receipt.py",
  "e4/sandbox/agent.py",
  "e4/sandbox/bridge.py",
  "e4/sandbox/control_probe.py",
  "e4/sandbox/dispatch_recipe_probe.py",
  // R2: the real task's clone, scope checks and export, which pi_guest.py imports in the guest.
  "e4/sandbox/exercise_repo.py",
  "e4/sandbox/harness.py",
  "e4/sandbox/host_bridge.py",
  "e4/sandbox/metered_dispatch_recipe.py",
  "e4/sandbox/probes.py",
  "e4/sandbox/qualify.py",
  "e4/sandbox/qualify_control.py",
  "e4/sandbox/qualify_dispatch_recipe.py",
  "e4/sandbox/qualify_edit.py",
  "e4/sandbox/qualify_edit_handoff.py",
  "e4/sandbox/qualify_edit_probe.py",
  "e4/sandbox/qualify_session.py",
  "e4/sandbox/qualify_wire.py",
  "e4/sandbox/qualify_wire_probe.py",
  "e4/sandbox/session_probe.py",
]);
export const PI_VERSION = "1.6.1";
// Domain-separated, so it never equals the OpenCode pilot's digest or a bare description's.
const PROFILE_DOMAIN = "crewmunk-pi-go-profile-v1\n";
const sorted = (value) =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sorted(value[key])]),
        )
      : value;
const fileSha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * The Pi-on-Go profile the pi-go-qualification server must pin: harness, runtime, image, recipe
 * sources, tools, provider, model, relay limits and quote. The stack computes it from the
 * checkout, the host from its own files: a difference is PROFILE_MISMATCH before any attempt.
 * quality: another quality/ directory, for tests. Throws IMAGE_RECEIPT_INVALID without a
 * well-formed image build receipt.
 */
export function piGoProfile(quality = QUALITY) {
  let image;
  try {
    image = JSON.parse(readFileSync(path.join(quality, IMAGE_RECEIPT), "utf8"));
  } catch {
    throw new Error("IMAGE_RECEIPT_INVALID");
  }
  const digest = /^[a-f0-9]{64}$/;
  if (
    !/^sha256:[a-f0-9]{64}$/.test(image?.imageIndexDigest) ||
    !digest.test(image.imageReceiptSha256) ||
    !digest.test(image.built?.nodeSha256) ||
    typeof image.built.nodeVersion !== "string"
  )
    throw new Error("IMAGE_RECEIPT_INVALID");
  const description = {
    harness: { name: "pi", version: PI_VERSION },
    runtime: { ...PI_RUNTIME },
    image: {
      indexDigest: image.imageIndexDigest,
      receiptSha256: image.imageReceiptSha256,
      nodeSha256: image.built.nodeSha256,
      nodeVersion: image.built.nodeVersion,
    },
    recipe: Object.fromEntries(
      PI_RECIPE_SOURCES.map((file) => [file, fileSha256(path.join(quality, file))]),
    ),
    // R2 (Q-R3): every launch runs the real task, with read, edit and write.
    tools: ["read", "edit", "write"],
    provider: "opencode-go",
    model: GO_MODEL,
    relay: { limits: { ...GO_RELAY_LIMITS }, quote: { ...GO_PILOT_QUOTE } },
  };
  const sha256 = createHash("sha256")
    .update(PROFILE_DOMAIN)
    .update(JSON.stringify(sorted(description)))
    .digest("hex");
  return { description, sha256 };
}

/**
 * A drive for runPiGoQualification: runs `qualify_pi_go.py --relay` on the staged runtime and
 * hands it the relay on stdin, never in argv or the environment. R2: with an exercise (the
 * launcher's checked bundle and base), `--relay --real-task`: the run's brief, the bundle, the
 * base and the path of candidate-<attemptId>.patch beside the bundle reach the recipe in its
 * environment; a pass must be on this brief, and the patch it wrote is re-checked here before
 * its candidate goes to the receipt (PI_CANDIDATE_INVALID). It resolves with the recipe's
 * result line, which carries guestBridgeRequests and hostBridgeReceipts for the reconciliation;
 * with results, that whole line (guest and file checks, egress, failures) is also kept there as
 * pi-go-harness-<attemptId>.json, 0600, never overwritten. A result without passed: true is kept,
 * then rejected (PI_GUEST_FAILED). A recipe that exits non-zero or prints more than its result
 * line leaves its stderr tail beside it, as E4 does: pi-go-harness-<attemptId>.stderr (last
 * 4 KiB, 0600, capability masked). An abort sends SIGINT, so the recipe still removes its
 * container and volume.
 */
export function piGuestDrive({ command = ["python3", "-B", RECIPE], results, exercise } = {}) {
  return async ({ baseUrl, capability, attemptId, signal, runtime, brief, briefSha256 }) => {
    if (exercise && (typeof brief !== "string" || !/^[0-9a-f]{64}$/.test(briefSha256 ?? "")))
      throw new Error("PI_GUEST_FAILED");
    const patch =
      exercise && path.join(path.dirname(exercise.bundle), `candidate-${attemptId}.patch`);
    const { output, code } = await runSandboxRecipe(
      [...command, "--relay", ...(exercise ? ["--real-task"] : []), "--runtime", runtime],
      {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/",
        ...(exercise && {
          CREWMUNK_TASK_BRIEF: brief,
          CREWMUNK_EXERCISE_BUNDLE: exercise.bundle,
          CREWMUNK_EXERCISE_BASE: exercise.base,
          CREWMUNK_CANDIDATE_PATCH: patch,
        }),
      },
      { baseUrl, capability, attemptId },
      signal,
      { stderrFile: results && path.join(results, `pi-go-harness-${attemptId}.stderr`) },
    );
    const line = output.trimEnd().split("\n").at(-1);
    let result;
    try {
      result = JSON.parse(line);
    } catch {
      throw new Error("PI_GUEST_RESULT_INVALID");
    }
    if (results !== undefined)
      await writeFile(path.join(results, `pi-go-harness-${attemptId}.json`), `${line}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    // As E4 (D53): a run that did not pass is cancelled, never finished, so never completed. The
    // recipe exits 0 and passes only with no failure: a line or exit that says otherwise is no pass.
    if (
      code !== 0 ||
      result?.passed !== true ||
      !Array.isArray(result.failures) ||
      result.failures.length !== 0 ||
      (exercise && (result.realTask !== true || result.guest?.taskSha256 !== briefSha256))
    )
      throw new Error("PI_GUEST_FAILED");
    if (exercise)
      await readCandidatePatch(patch, result.candidate, exercise.base).catch(() => {
        throw new Error("PI_CANDIDATE_INVALID");
      });
    return result;
  };
}

/**
 * Stages and verifies the pinned runtime, then runs one attempt, then removes it; drive also gets
 * its path. Without a drive it runs this directory's recipe (piGuestDrive) and keeps its result in
 * stateRoot; R2: on the real task when given the launcher's exercise. With socketPath, the profile
 * digest is piGoProfile()'s: a digest passed in is refused.
 */
export async function runPiGoQualification(options, fixture) {
  const {
    piPackageDir,
    runtimeStaging,
    exercise,
    drive = piGuestDrive({ results: options?.stateRoot, exercise }),
    ...attempt
  } = options ?? {};
  if (typeof drive !== "function") return { status: "STOP", reason: "DRIVE_REQUIRED" };
  if (Object.hasOwn(attempt, "profileSha256"))
    return { status: "STOP", reason: "PROFILE_DIGEST_REFUSED" };
  if (attempt.socketPath !== undefined) {
    try {
      attempt.profileSha256 = piGoProfile().sha256;
    } catch (error) {
      // A recipe source that cannot be read leaves no profile to pin.
      const reason = error.message === "IMAGE_RECEIPT_INVALID" ? error.message : "PROFILE_INVALID";
      return { status: "STOP", reason };
    }
  }
  let runtime;
  try {
    runtime = stagePiRuntime(piPackageDir, runtimeStaging);
  } catch (error) {
    return {
      status: "STOP",
      reason: error.message === "BUNDLE_MISMATCH" ? "BUNDLE_MISMATCH" : "BUNDLE_INVALID",
    };
  }
  // GO-RQ review N7 (STATE.md F1): the runtime staged above, and only it, goes when the attempt
  // ends, however it ends (a finished run, a failure, the owner's Ctrl-C closing the worker).
  try {
    return await runPiGoAttempt(
      { ...attempt, drive: (sandbox) => drive({ ...sandbox, runtime: runtime.path }) },
      fixture,
    );
  } finally {
    removeStaging(runtime.path);
  }
}

// Staging for the offline smoke, which has no relay lot:
// node quality/pi-go/pi-go-host.mjs --stage <packages/coding-agent> <new staging directory>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, packageDir, staging, ...rest] = process.argv.slice(2);
  try {
    if (flag !== "--stage" || !packageDir || !staging || rest.length) throw invalid();
    process.stdout.write(`${JSON.stringify(stagePiRuntime(path.resolve(packageDir), staging))}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exitCode = 1;
  }
}
