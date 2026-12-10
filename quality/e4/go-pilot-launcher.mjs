// Trusted-host launcher of the real E4 OpenCode Go pilot (HANDOFF_2026-11-27 part A,
// E4_GO_RUNBOOK.md). It runs from a private 0700 install outside the checkout that holds the
// reviewed modules it imports under quality/, so the process that holds the Go key runs only the
// reviewed files. It starts the pilot stack from the checkout (quality/e3/run.mjs e4-pilot: a
// disposable PostgreSQL 18, the e4-go-pilot server, the web preview and the operator steps), then
// drives the first and the second run the owner admits, through runGoPilotDriver on
// <dir>/worker.sock. The key is read from the Iris launcher's Keychain item each time a call asks
// for it, into memory only (D15): the stack, the server and the sandbox never see it. With
// --iris-host-socket, the server also serves Iris in Chat on the same database and account cap,
// through the Iris launcher's socket (IRIS_CHAT_REAL_RUN.md); adding --iris-memory-tests makes the
// stack ready for the D32 memory tests too, and --iris-only (D64) drives no pilot run, so it shows
// no pilot prompt. With --lot e9 (D65) the runs spend from E9's own lot in
// the state root, never with Iris. R2: each run works on the exercise repository's bundle, a
// private file in <dir> at the pinned base; a finished run's candidate-<runId>.patch, beside it,
// is committed on crewmunk/<runId> in ~/crewmunk-exercise-candidates, a local bare repository with
// no remote: nothing is pushed. Usage, with no NODE_ or DYLD_ variable and no OPENSSL_CONF set:
//   node --disable-sigusr1 <dir>/quality/e4/go-pilot-launcher.mjs --checkout <checkout>
//     --state-root <E4 or e9 lot root> --attestation <private attestation file>
//     --exercise-bundle <dir>/<exercise>.bundle --exercise-base <40-hex>
//     [--iris-host-socket <Iris launcher dir>/iris.sock [--iris-memory-tests] [--iris-only]
//      | --lot e9]
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { IRIS_LAUNCH_FILE, lotCarry, lotCostKnown, lotKindIs } from "./budget.mjs";
import { runCheckRecette } from "./check-recette.mjs";
import { runGoPilotDriver } from "./go-pilot-driver.mjs";
import { readCandidatePatch } from "./go-pilot-host.mjs";
import {
  GO_ACCOUNT_CAP_MICROS,
  HOST_ATTEMPT_TIMEOUT_MS,
  REVIEW_WINDOW_MS,
} from "./go-pilot-limits.mjs";
import { readBoundGoProbeReceipt } from "./go-receipt.mjs";
import { GO_MODEL, GO_RELAY_LIMITS } from "./go-usage.mjs";
import {
  KEYCHAIN_TIMEOUT_MS,
  SIGNALS,
  assertPlainRuntime,
  assertPrivate,
  keychainKey as lookup,
  refusalCode,
} from "./host-guards.mjs";
import { GO_PILOT_QUOTE } from "./relay.mjs";
import { runSandboxRecipe } from "./sandbox-drive.mjs";

const PREFIX = "E4_HOST";
const refused = (why) => new Error(`${PREFIX}_${why}`);

/** getKey: the Iris launcher's Keychain item, one `security` lookup per call. For tests: `security`. */
export const keychainKey = ({ security } = {}) => lookup(PREFIX, security);

/** The owner's private attestation, {admission, costAssurance}: a 0600 regular file of theirs. */
export async function readAttestation(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw refused("ATTESTATION_UNREADABLE");
  });
  try {
    const meta = await handle.stat();
    if (
      !meta.isFile() ||
      (meta.mode & 0o777) !== 0o600 ||
      meta.uid !== process.getuid() ||
      meta.size > 8192 ||
      (await realpath(file)) !== file
    )
      throw refused("ATTESTATION_NOT_PRIVATE");
    let value;
    try {
      value = JSON.parse(await handle.readFile("utf8"));
    } catch {
      // A parse error quotes the file, which holds the key prefix: only the code leaves here.
      throw refused("ATTESTATION_INVALID");
    }
    // The relay checks every field; this only refuses a file that is not an attestation.
    if (
      typeof value?.admission !== "object" ||
      !value.admission ||
      typeof value.costAssurance !== "object" ||
      !value.costAssurance
    )
      throw refused("ATTESTATION_INVALID");
    return value;
  } finally {
    await handle.close();
  }
}

/** getCostAssurance: the attestation read again at each call, so removing it stops the next one. */
export const costAssuranceFrom = (file) => async () => (await readAttestation(file)).costAssurance;

const run = promisify(execFile);
const PROFILE_DOMAIN = "crewmunk-e4-go-pilot-profile-v1\n";
const BASELINE = "implementation/evidence/e4-local/sandbox/QUALIFICATION_RESULT.json";

/**
 * The profile digest the server pins (DECISIONS, decision 8) and the Git base, both from a clean
 * checkout's HEAD: the harness tree the drive runs, the guest image and OpenCode binary of its
 * qualification baseline, the model, and the relay's limits and quote. A reviewer recomputes it
 * from the reviewed commit.
 */
export async function pilotProfile(checkout) {
  const git = async (...args) => {
    try {
      const { stdout } = await run("/usr/bin/git", ["-C", checkout, ...args], {
        encoding: "utf8",
        maxBuffer: 1 << 24,
        timeout: 20000,
        // No user or system configuration, and no index refresh written by `status`.
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      return stdout;
    } catch {
      throw refused("CHECKOUT_INVALID");
    }
  };
  // A tracked change would run under a pin that does not describe it; the harness also runs any
  // untracked or ignored file in its directory; and git hides a change it was told to keep out
  // of sight (assume-unchanged, skip-worktree: any tag but H).
  if (
    (await git("status", "--porcelain", "--untracked-files=no")) !== "" ||
    (await git(
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
      "--",
      "quality/e4/sandbox",
    )) !== "" ||
    (await git("ls-files", "-v")).split("\n").some((line) => line !== "" && !line.startsWith("H "))
  )
    throw refused("CHECKOUT_DIRTY");
  const gitBaseSha = (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  const sandboxTree = (
    await git("rev-parse", "--verify", `${gitBaseSha}:quality/e4/sandbox`)
  ).trim();
  let baseline;
  try {
    baseline = JSON.parse(await git("show", `${gitBaseSha}:${BASELINE}`));
  } catch {
    throw refused("CHECKOUT_INVALID");
  }
  const description = {
    harness: {
      name: "opencode",
      version: baseline?.pins?.opencode?.version,
      binarySha256: baseline?.pins?.opencode?.binarySha256,
    },
    image: baseline?.guestImageIndexDigest,
    // R2: every launch runs the real task (--real-task); the witness stays a lab mode.
    recipe: { sandboxTree, mode: ["--workflow-queue", "--metered", "--pilot", "--real-task"] },
    model: GO_MODEL,
    relay: { limits: { ...GO_RELAY_LIMITS }, quote: { ...GO_PILOT_QUOTE } },
  };
  if (
    !/^[0-9a-f]{40}$/.test(gitBaseSha) ||
    ![description.harness.version, description.harness.binarySha256, description.image].every(
      (value) => typeof value === "string",
    )
  )
    throw refused("CHECKOUT_INVALID");
  const profileSha256 = createHash("sha256")
    .update(PROFILE_DOMAIN)
    .update(JSON.stringify(description))
    .digest("hex");
  return { profileSha256, gitBaseSha };
}

/**
 * A root holding no lot or one of this kind, read only: an E4 or Iris launch never spends from or
 * closes an e9 lot, nor an e9 launch an E4 one, whatever the ledger's size.
 */
export function checkLotKind(stateRoot, lot = "e4") {
  if (!lotKindIs(stateRoot, lot)) throw refused("LOT_MISMATCH");
}

/**
 * The lot this launch may spend from, read only: not closed by an earlier launch that served Iris
 * (whose calls its ledger never sees), carried from its predecessor root with a probe bound over
 * TLS (D50), of this kind, and no call of unknown cost in its ledger.
 */
export function checkLot(stateRoot, lot = "e4") {
  if (lstatSync(path.join(stateRoot, IRIS_LAUNCH_FILE), { throwIfNoEntry: false }))
    throw refused("LOT_CLOSED");
  let bound = null;
  try {
    bound = lotCarry(stateRoot) && readBoundGoProbeReceipt(stateRoot);
  } catch {}
  if (!bound) throw refused("PROBE_UNQUALIFIED");
  checkLotKind(stateRoot, lot);
  if (!lotCostKnown(stateRoot, lot)) throw refused("LOT_UNKNOWN");
}

const RECIPE = "quality/e4/sandbox/qualify_dispatch_recipe.py";
// The exercise's git, as pilotProfile reads the checkout: no user or system configuration.
const GIT_ENV = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};
const exerciseGit = (args, { input, env } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      { encoding: "utf8", maxBuffer: 1 << 20, timeout: 60000, env: { ...GIT_ENV, ...env } },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.end(input);
  });
// The guests' bound on a bundle copied into the VM (metered_dispatch_recipe.MAX_BUNDLE_BYTES).
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

/**
 * R2: the exercise repository the runs work on, checked before the stack starts: a private
 * regular file of the owner's directly in the install directory (0600 or read-only, one link),
 * a bundle git verifies on its own, every head of which is the pinned base. The recipes read it
 * again, and each guest checks out the base from it.
 */
export async function readExercise(installRoot, bundle, base) {
  if (
    typeof bundle !== "string" ||
    !path.isAbsolute(bundle) ||
    path.resolve(bundle) !== bundle ||
    path.dirname(bundle) !== installRoot ||
    !/^[0-9a-f]{40}$/.test(base ?? "")
  )
    throw refused("EXERCISE_INVALID");
  const handle = await open(bundle, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw refused("EXERCISE_INVALID");
  });
  try {
    const meta = await handle.stat();
    if (
      !meta.isFile() ||
      ![0o600, 0o400].includes(meta.mode & 0o777) ||
      meta.uid !== process.getuid() ||
      meta.nlink !== 1 ||
      meta.size === 0 ||
      meta.size > MAX_BUNDLE_BYTES
    )
      throw refused("EXERCISE_NOT_PRIVATE");
  } finally {
    await handle.close();
  }
  // git verifies a bundle only in a repository: an empty one, so its history must be whole.
  const empty = await mkdtemp(path.join(tmpdir(), "crewmunk-exercise-verify-"));
  let heads;
  try {
    await exerciseGit(["init", "-q", "--bare", "--template=", empty]);
    await exerciseGit(["-C", empty, "bundle", "verify", "-q", bundle]);
    heads = (await exerciseGit(["-C", empty, "bundle", "list-heads", bundle]))
      .split("\n")
      .filter(Boolean);
  } catch {
    throw refused("EXERCISE_INVALID");
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
  if (heads.length === 0 || heads.some((line) => line.split(" ")[0] !== base))
    throw refused("EXERCISE_BASE");
  return { bundle, base };
}

/**
 * R2 review N4: whether the checkout's requalification task (the stack gives it to every run) is
 * the owner's pinned one rather than the pending proposal. Only a loopback launch runs the latter.
 */
export async function taskPinned(checkout) {
  try {
    const file = path.join(checkout, "quality/e4/requalification-task.json");
    return JSON.parse(await readFile(file, "utf8")).status === "pinned";
  } catch {
    return false;
  }
}

// A run's patch, beside the bundle in the install directory.
const candidatePatch = (exercise, runId) =>
  path.join(path.dirname(exercise.bundle), `candidate-${runId}.patch`);
/**
 * `diff-index --raw -z --no-renames` output checked as exercise_repo.check_changes checks a
 * guest's change: 1 to 20 files, printable paths, none under .git or .github nor a
 * .gitattributes or .gitmodules, no link or submodule, a new file 100644, a change keeping its
 * mode, or a removal.
 */
export function inScope(raw) {
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return false;
  const count = fields.length / 2;
  if (count < 1 || count > 20) return false;
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].replace(/^:/, "").split(" ");
    const file = fields[i + 1];
    const parts = file.toLowerCase().split("/");
    if (
      parts.includes(".git") ||
      parts.includes(".github") ||
      parts.includes(".gitattributes") ||
      parts.includes(".gitmodules") ||
      !/^[\x20-\x7e]+$/.test(file) ||
      [oldMode, newMode].some((mode) => mode === "120000" || mode === "160000") ||
      !(
        (status === "A" && newMode === "100644") ||
        (status === "M" && oldMode === newMode) ||
        status === "D"
      )
    )
      return false;
  }
  return true;
}

// R2 (E9_PATH_PLAN.md §2.2): the owner's local candidates repository, under their home.
export const CANDIDATES_DIR = "crewmunk-exercise-candidates";
const NO_BRANCH = "0".repeat(40);

/**
 * R2: a finished run's candidate as one commit on crewmunk/<runId>, its parent the base, in the
 * candidates repository: a private bare repository with no remote, made here the first time and
 * given the bundle's objects each time. The patch is re-checked, then applied from those bytes on
 * a scratch index; the branch is created, never moved. Nothing is pushed.
 */
export async function commitCandidate({ candidates, exercise, runId, candidate }) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId ?? ""))
    throw refused("CANDIDATE_INVALID");
  let patch;
  try {
    patch = await readCandidatePatch(candidatePatch(exercise, runId), candidate, exercise.base);
  } catch {
    throw refused("CANDIDATE_INVALID");
  }
  await mkdir(candidates, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw refused("CANDIDATES_INVALID");
  });
  await assertPrivate(PREFIX, candidates, "CANDIDATES");
  const repo = (args, options) => exerciseGit(["-C", candidates, ...args], options);
  try {
    if ((await readdir(candidates)).length === 0)
      await exerciseGit(["init", "-q", "--bare", "--template=", candidates]);
    if (
      (await repo(["rev-parse", "--is-bare-repository"])).trim() !== "true" ||
      (await repo(["remote"])) !== ""
    )
      throw new Error();
    await repo(["bundle", "unbundle", exercise.bundle]);
    await repo(["cat-file", "-e", `${exercise.base}^{commit}`]);
  } catch {
    throw refused("CANDIDATES_INVALID");
  }
  const branch = `crewmunk/${runId}`;
  if (
    await repo(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(
      () => true,
      () => false,
    )
  )
    throw refused("CANDIDATE_EXISTS");
  const scratch = await mkdtemp(path.join(tmpdir(), "crewmunk-candidate-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    let tree;
    try {
      await repo(["read-tree", exercise.base], { env });
      await repo(["apply", "--cached", "--check", "-"], { env, input: patch });
      await repo(["apply", "--cached", "-"], { env, input: patch });
      tree = (await repo(["write-tree"], { env })).trim();
    } catch {
      throw refused("CANDIDATE_APPLY");
    }
    // R2 review S1: what git made of the patch on the base, under the guest's scope rules.
    const changes = await repo(
      ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", exercise.base, "--"],
      { env },
    ).catch(() => {
      throw refused("CANDIDATE_APPLY");
    });
    if (!inScope(changes)) throw refused("CANDIDATE_SCOPE");
    const identity = { NAME: "CrewMunk", EMAIL: "candidates@crewmunk.invalid" };
    const commit = (
      await repo(
        [
          "commit-tree",
          tree,
          "-p",
          exercise.base,
          "-m",
          `Candidate of run ${runId}\n\nPatch sha256 ${candidate.diffSha256}, ${candidate.files} file(s), ${candidate.bytes} bytes.`,
        ],
        {
          env: Object.fromEntries(
            ["AUTHOR", "COMMITTER"].flatMap((role) =>
              Object.entries(identity).map(([field, value]) => [`GIT_${role}_${field}`, value]),
            ),
          ),
        },
      )
    ).trim();
    // Create-only: a branch that appeared since the check above stays as it is.
    await repo(["update-ref", `refs/heads/${branch}`, commit, NO_BRANCH]).catch(() => {
      throw refused("CANDIDATE_EXISTS");
    });
    return { branch, commit };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * After a run: its candidate committed if it finished with one (commitCandidate, in the owner's
 * ~/crewmunk-exercise-candidates unless a test names another); a failure is told, and the patch
 * stays beside the bundle for the owner.
 */
export async function keepCandidate(receipt, { exercise, candidates, host = "e4-host" }) {
  if (receipt.attemptStatus !== "finished" || !receipt.candidate) return;
  const directory = candidates ?? path.join(homedir(), CANDIDATES_DIR);
  try {
    const { branch } = await commitCandidate({
      candidates: directory,
      exercise,
      runId: receipt.attemptId,
      candidate: receipt.candidate,
    });
    console.log(`${host}: candidate ${branch} committed in ${directory}; nothing pushed`);
  } catch (error) {
    console.error(
      `${host}: candidate not committed (${refusalCode(PREFIX, error)}); the patch stays at ${candidatePatch(exercise, receipt.attemptId)}`,
    );
  }
}

/**
 * The drive of each admitted run: the checkout's pilot harness, which gets the relay on stdin
 * only. Its full result (isolation and egress proofs) is kept in `results`, one file per run;
 * the bridges' counts go to the receipt. A refused run keeps its stderr tail there instead. R2:
 * with an exercise, the real task: the run's brief, the bundle, the base and the patch's path
 * reach the recipe in its environment, and the patch it wrote is re-checked here before its
 * candidate goes to the receipt.
 */
export function dispatchDrive(
  checkout,
  { command = ["python3", "-B"], results, exercise, suggest = false, recette = runCheckRecette },
) {
  return async ({
    baseUrl,
    capability,
    attemptId,
    signal,
    phase,
    contextPath,
    brief,
    briefSha256,
    check,
  }) => {
    if (exercise && (typeof brief !== "string" || !/^[0-9a-f]{64}$/.test(briefSha256 ?? "")))
      throw refused("RECIPE_RESULT_INVALID");
    const { output, code } = await runSandboxRecipe(
      [
        ...command,
        path.join(checkout, RECIPE),
        "--workflow-queue",
        "--metered",
        "--pilot",
        ...(exercise ? ["--real-task"] : []),
      ],
      {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/",
        // The harness keeps the first run's session beside the stack's context for the second.
        CREWMUNK_E3_CONTEXT_PATH: contextPath,
        CREWMUNK_E4_QUEUE_ISOLATION_PHASE: phase,
        ...(exercise && {
          CREWMUNK_TASK_BRIEF: brief,
          CREWMUNK_EXERCISE_BUNDLE: exercise.bundle,
          CREWMUNK_EXERCISE_BASE: exercise.base,
          CREWMUNK_CANDIDATE_PATCH: candidatePatch(exercise, attemptId),
        }),
      },
      { baseUrl, capability, attemptId },
      signal,
      { stderrFile: path.join(results, `harness-${attemptId}.stderr`) },
    );
    let result;
    try {
      result = JSON.parse(output);
    } catch {
      throw refused("RECIPE_RESULT_INVALID");
    }
    await writeFile(path.join(results, `harness-${attemptId}.json`), output, {
      flag: "wx",
      mode: 0o600,
    });
    // The recipe prints its result once its own checks passed, then exits 0: anything else is no
    // run. Its result must be this attempt's, with the witness edit done and nothing else changed;
    // a real task's, on this brief, its scope checked and at least one edit or write completed.
    if (
      code !== 0 ||
      result?.pilotRun?.attemptId !== attemptId ||
      (exercise
        ? result.scopeChecked !== true ||
          result.realTask?.briefSha256 !== briefSha256 ||
          !(result.realTask?.completedEdits >= 1)
        : !(result.pilotEdit?.completedEdits >= 1) || result.onlyWitnessChanged !== true)
    )
      throw refused("RECIPE_RESULT_INVALID");
    const { guestBridgeRequests, hostBridgeReceipts } = result?.pilotBridge ?? {};
    if (!exercise) return { guestBridgeRequests, hostBridgeReceipts };
    let patch;
    try {
      await readCandidatePatch(
        candidatePatch(exercise, attemptId),
        result.candidate,
        exercise.base,
      );
      // D82: a check's test, the same bytes checked again, goes to the sandbox.
      if (check)
        patch = await readCandidatePatch(
          candidatePatch(exercise, attemptId),
          result.candidate,
          exercise.base,
        );
    } catch {
      throw refused("CANDIDATE_INVALID");
    }
    const done = { guestBridgeRequests, hostBridgeReceipts, candidate: result.candidate };
    // D82: a check run's candidate is its test, on its task run's candidate (exercise is then the
    // check bundle, prepareCheck): the exercise's own test command runs it in the isolated
    // sandbox. A task run suggests one unit check on its candidate.
    if (check)
      return {
        ...done,
        check: await recette({
          bundle: exercise.bundle,
          base: exercise.base,
          patch,
          runId: attemptId,
          signal,
          outputFile: path.join(results, `check-${attemptId}.out`),
        }),
      };
    return suggest ? { ...done, extraChecks: [SUGGESTED_CHECK] } : done;
  };
}

// D82: the one check a pilot task run suggests on its candidate. Its run's agent writes the test.
export const SUGGESTED_CHECK = Object.freeze({
  family: "unit",
  title: "Un test unitaire couvre le changement proposé et passe",
});
// A check run's shortest attempt; how long the host waits for the server to start a check; and
// the most check runs it drives after one task run (the plan's envelope bounds them first).
const CHECK_MIN_ATTEMPT_MS = 60000;
const CHECK_WAIT_MS = 60000;
const MAX_CHECK_RUNS = 3;

const receiptFile = (stateRoot, lot, runId) =>
  path.join(stateRoot, `${lot === "e9" ? "e9" : "go-pilot"}-receipt-${runId}.json`);

/**
 * D82: before a check run's attempt, its task run's candidate as this host committed it: the
 * task run's own receipt in this lot (finished, with a candidate on the exercise base, no check
 * itself), its patch re-read beside the bundle, and the branch crewmunk/<parent> in the candidates
 * repository whose parent is the base and whose tree is the base with that patch. A check bundle,
 * main only at that commit, goes beside the exercise bundle; the run's attempt is shortened to the
 * check's deadline. Any doubt: CANDIDATE_UNAVAILABLE, before any attempt or call.
 */
export function prepareCheck({ stateRoot, lot, exercise, candidates, runs }) {
  return async (start) => {
    if (!start.check) throw refused("CHECK_EXPECTED");
    const { parentRunId } = start.check;
    const unavailable = () => refused("CANDIDATE_UNAVAILABLE");
    let parent;
    try {
      parent = JSON.parse(await readFile(receiptFile(stateRoot, lot, parentRunId), "utf8"));
    } catch {
      throw unavailable();
    }
    const candidate = parent?.candidate;
    if (
      parent?.attemptId !== parentRunId ||
      parent.attemptStatus !== "finished" ||
      parent.check !== undefined ||
      candidate?.baseSha !== exercise.base
    )
      throw unavailable();
    let patch;
    try {
      patch = await readCandidatePatch(
        candidatePatch(exercise, parentRunId),
        candidate,
        exercise.base,
      );
    } catch {
      throw unavailable();
    }
    const scratch = await mkdtemp(path.join(tmpdir(), "crewmunk-check-"));
    const bundle = path.join(path.dirname(exercise.bundle), `check-${start.runId}.bundle`);
    let commit;
    try {
      const repo = (args, options) => exerciseGit(["-C", scratch, ...args], options);
      await exerciseGit(["init", "-q", "--bare", "--template=", scratch]);
      await repo([
        "fetch",
        "-q",
        "--no-tags",
        candidates,
        `refs/heads/crewmunk/${parentRunId}:refs/heads/main`,
      ]);
      await repo(["symbolic-ref", "HEAD", "refs/heads/main"]);
      commit = (await repo(["rev-parse", "--verify", "refs/heads/main^{commit}"])).trim();
      if ((await repo(["rev-parse", "--verify", `${commit}^`])).trim() !== exercise.base)
        throw new Error();
      const env = { GIT_INDEX_FILE: path.join(scratch, "check.index") };
      await repo(["read-tree", exercise.base], { env });
      await repo(["apply", "--cached", "-"], { env, input: patch });
      const tree = (await repo(["write-tree"], { env })).trim();
      if ((await repo(["rev-parse", `${commit}^{tree}`])).trim() !== tree) throw new Error();
      await repo(["bundle", "create", "-q", bundle, "HEAD", "refs/heads/main"]);
    } catch {
      await rm(bundle, { force: true });
      throw unavailable();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const checkExercise = await (async () => {
      try {
        await chmod(bundle, 0o600);
        return await readExercise(path.dirname(exercise.bundle), bundle, commit);
      } catch {
        await rm(bundle, { force: true });
        throw unavailable();
      }
    })();
    // The attempt ends by the check's deadline, after the run-start key read.
    const attemptTimeoutMs = Math.min(
      HOST_ATTEMPT_TIMEOUT_MS,
      start.deadline - Date.now() - KEYCHAIN_TIMEOUT_MS - 2000,
    );
    if (attemptTimeoutMs < CHECK_MIN_ATTEMPT_MS) {
      await rm(bundle, { force: true });
      throw refused("CHECK_DEADLINE_TOO_SHORT");
    }
    runs.set(start.runId, checkExercise);
    return { attemptTimeoutMs, exercise: checkExercise };
  };
}

// The stack's whole environment: its inputs by name, and nothing else of the key holder's.
const STACK_ENV = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"];

function startStack(
  checkout,
  { profileSha256, gitBaseSha, socketPath, irisSocket, memoryTests, extraChecks },
) {
  const child = spawn(process.execPath, [path.join(checkout, "quality/e3/run.mjs"), "e4-pilot"], {
    cwd: checkout,
    // Its own session: a closed terminal reaches the launcher only, which stops the stack in order.
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...Object.fromEntries(
        STACK_ENV.filter((name) => process.env[name] !== undefined).map((name) => [
          name,
          process.env[name],
        ]),
      ),
      CREWMUNK_E4_PILOT_PROFILE_SHA256: profileSha256,
      CREWMUNK_E4_PILOT_GIT_BASE_SHA: gitBaseSha,
      CREWMUNK_E4_PILOT_SOCKET: socketPath,
      ...(irisSocket && { CREWMUNK_E4_PILOT_IRIS_SOCKET: irisSocket }),
      // D32 memory tests: projects R and J, where Iris learns (IRIS_CHAT_REAL_RUN.md).
      ...(memoryTests && { CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS: "1" }),
      // D82: the server admits a finished run's suggested checks on its own, in its plan's envelope.
      ...(extraChecks && { CREWMUNK_E4_PILOT_EXTRA_CHECKS: "1" }),
    },
  });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
  const output = createInterface({ input: child.stdout });
  // Every line the stack wrote is read once its stdout closes.
  const drained = new Promise((resolve) => output.once("close", resolve));
  let apiStarting = false;
  const ready = new Promise((resolve, reject) => {
    output.on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {}
      if (event?.event === "e4-local-ready") return resolve(event);
      // quality/e3/run.mjs writes it right before it spawns the pilot API, which may serve Iris.
      if (event?.event === "e4-pilot-api-starting") apiStarting = true;
      console.log(line);
    });
    void exited.then(() => reject(refused("STACK_FAILED")));
  });
  return { child, ready, exited, drained, apiStarting: () => apiStarting };
}

/**
 * Closes the lot before a stack that may serve Iris, whose calls the lot's ledger never sees:
 * iris-launch.json, exclusive and durable. A crash or SIGKILL after this leaves it closed. A
 * write or fsync that fails, as on a full disk, removes it again: no stack has started.
 */
async function closeLotForIris(stateRoot) {
  const file = path.join(stateRoot, IRIS_LAUNCH_FILE);
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  ).catch(() => {
    throw refused("LOT_CLOSED");
  });
  let launch;
  try {
    try {
      const { dev, ino } = await handle.stat();
      launch = { file, dev, ino };
      await handle.writeFile(
        JSON.stringify({
          format: "crewmunk-e4-iris-launch-v1",
          createdAt: new Date().toISOString(),
        }),
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(stateRoot);
    return launch;
  } catch {
    if (launch) await removeOwnLaunch(launch);
    throw refused("IRIS_LAUNCH_FAILED");
  }
}

// Removes this launch's own file (same inode), never another; any doubt keeps the lot closed.
async function removeOwnLaunch(launch) {
  try {
    const current = await lstat(launch.file);
    if (current.dev !== launch.dev || current.ino !== launch.ino) return false;
    await unlink(launch.file);
    await syncDirectory(path.dirname(launch.file));
    return true;
  } catch {
    return false;
  }
}

/** Reopens the lot only when the stack ended before it said it spawns the pilot API. */
async function reopenLotIfIrisNeverStarted(stack, launch) {
  await stack.drained;
  if (!stack.apiStarting() && (await removeOwnLaunch(launch)))
    console.error("e4-host: the stack ended before its API could serve Iris; the lot is unchanged");
}

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Not a TTY reader: Ctrl-C stays a signal, which stops the stack.
async function askOwner({ phase }, signal) {
  const owner = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    await owner.question(
      `e4-host: ${phase} run: check the Console, write the attestation, then press Enter\n`,
      { signal },
    );
  } finally {
    owner.close();
  }
}

// A run qualifies the next one only if it finished with every Go call settled (Go, cost 0).
export const qualified = (receipt) =>
  receipt.attemptStatus === "finished" &&
  receipt.reconciliation?.consistent === true &&
  receipt.calls.length > 0 &&
  receipt.calls.every(({ outcome }) => outcome === "settled");

// Stops that no new review or admission can lift: the lot, the usage check or the probe binding.
const FINAL_STOPS = new Set(["ATTEMPT_LIMIT", "GO_USAGE_UNCONFIRMED", "PROFILE_BINDING_FAILED"]);

function summary(phase, receipt) {
  if (receipt.status === "STOP")
    return `e4-host: ${phase} run stopped before it began (${receipt.reason}); no attempt used`;
  const settled = receipt.calls.filter(({ outcome }) => outcome === "settled").length;
  const counts = receipt.reconciliation.consistent ? "consistent" : "INCONSISTENT";
  return `e4-host: ${phase} run ${receipt.attemptStatus}, ${receipt.calls.length} Go call(s), ${settled} settled, counts ${counts}; receipt ${receipt.lot === "e9" ? "e9" : "go-pilot"}-receipt-${receipt.attemptId}.json`;
}

/**
 * The review for the next run, checked here before the driver connects: inside the window the
 * host accepts, and for the second run a new review made after the first one ended.
 */
export async function nextReview(attestation, previous) {
  const { admission } = await readAttestation(attestation);
  const reviewed = Date.parse(admission.reviewedAt);
  const age = Date.now() - reviewed;
  if (!Number.isFinite(reviewed) || age < 0 || age > REVIEW_WINDOW_MS)
    throw refused("REVIEW_OUTSIDE_WINDOW");
  if (previous && (reviewed <= previous.endedAt || admission.evidenceRef === previous.evidenceRef))
    throw refused("REVIEW_REUSED");
  return admission;
}

/**
 * Starts the stack, then drives the one admitted run of this qualification launch; resolves once
 * the stack is ready. getKey, fixture (the relay's loopback Go), drive and confirm are replaced
 * only by tests.
 */
export async function startGoPilotHost(
  argv,
  { getKey = keychainKey(), fixture, drive, confirm = askOwner, candidates } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      checkout: { type: "string" },
      "state-root": { type: "string" },
      attestation: { type: "string" },
      "iris-host-socket": { type: "string" },
      "iris-memory-tests": { type: "boolean" },
      "iris-only": { type: "boolean" },
      lot: { type: "string" },
      "exercise-bundle": { type: "string" },
      "exercise-base": { type: "string" },
      "extra-checks": { type: "boolean" },
    },
  });
  const {
    checkout,
    "state-root": stateRoot,
    attestation,
    "iris-host-socket": irisSocket,
    "iris-memory-tests": memoryTests,
    "iris-only": irisOnly,
    lot,
    "exercise-bundle": bundle,
    "exercise-base": base,
    "extra-checks": extraChecks,
  } = values;
  const absolute = (value) =>
    typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value;
  if (
    ![checkout, stateRoot, attestation].every(absolute) ||
    (irisSocket !== undefined && !absolute(irisSocket)) ||
    // An Iris launch only, so the lot closes as for any Iris launch.
    (memoryTests && irisSocket === undefined) ||
    // Without Iris, it would only drop the launch's one run.
    (irisOnly && irisSocket === undefined) ||
    // E9's lot only, and never with Iris, whose launch would close it.
    (lot !== undefined && (lot !== "e9" || irisSocket !== undefined)) ||
    // D82: checks follow a run; an Iris-only launch drives none.
    (extraChecks && irisOnly) ||
    // R2: every run works on the named exercise.
    !absolute(bundle) ||
    base === undefined
  )
    throw refused("ARGUMENTS");
  // The install keeps the checkout's layout: the launcher sits in <dir>/quality/e4.
  const installRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await assertPrivate(PREFIX, installRoot, "LAUNCHER");
  await assertPrivate(PREFIX, stateRoot, "STATE");
  checkLot(stateRoot, lot);
  const exercise = await readExercise(installRoot, bundle, base);
  // Read now to fail fast, and again before each run for a fresh review.
  await readAttestation(attestation);
  const { profileSha256, gitBaseSha } = await pilotProfile(checkout);
  // A paid launch (Go itself, not a test's loopback fixture) runs only the owner's pinned task.
  if (fixture === undefined && !(await taskPinned(checkout))) throw refused("TASK_NOT_PINNED");
  // The last step before the stack: once Iris may be served, no later launch reuses this lot.
  const irisLaunch = irisSocket && (await closeLotForIris(stateRoot));
  const socketPath = path.join(installRoot, "worker.sock");
  const stack = startStack(checkout, {
    profileSha256,
    gitBaseSha,
    socketPath,
    irisSocket,
    memoryTests,
    extraChecks,
  });
  const ended = new AbortController();
  void stack.exited.then(() => ended.abort());
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      // A second signal then ends the launcher at once; the detached stack still cleans up.
      for (const signal of SIGNALS) process.off(signal, stop);
      ended.abort();
      if (stack.child.exitCode === null && stack.child.signalCode === null)
        stack.child.kill("SIGINT");
      return stack.exited;
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  console.log(
    `e4-host: profile ${profileSha256} at ${gitBaseSha}; stack pid ${stack.child.pid} (Ctrl-C to stop the stack)`,
  );
  let info;
  try {
    info = await stack.ready;
    // D14: the cap the server will enforce, read back from its database.
    if (info.accountCapMicros !== GO_ACCOUNT_CAP_MICROS) throw refused("ACCOUNT_CAP");
  } catch (error) {
    await stop();
    if (irisLaunch) await reopenLotIfIrisNeverStarted(stack, irisLaunch);
    throw error;
  }
  console.log(
    `e4-host: stack ready at ${info.webOrigin}; sign in as identity "a" (in ${info.fixturePath}); account cap ${info.accountCapId}, EUR ${(info.accountCapMicros / 1e6).toFixed(2)} in the database${info.irisProjectId ? `; Iris in Chat on project ${info.irisProjectId}` : ""}${info.irisRecallProjectId ? `; D32 memory tests on projects R ${info.irisRecallProjectId} and J ${info.irisInjectionProjectId}` : ""}`,
  );
  const driveRun =
    drive ?? dispatchDrive(checkout, { results: installRoot, exercise, suggest: !!extraChecks });
  // D82: a check run's drive, on the check bundle prepareCheck made for it.
  const checkDrive = (checkExercise) =>
    drive
      ? (sandbox) => drive({ ...sandbox, exercise: checkExercise })
      : dispatchDrive(checkout, { results: installRoot, exercise: checkExercise });
  const candidatesDir = candidates ?? path.join(homedir(), CANDIDATES_DIR);
  const checkRuns = new Map();
  // After a run finished with a candidate: the checks the server admits for it, each a run of its
  // own that the owner covers with a fresh Console review, as any run. A check comes on its own
  // within CHECK_WAIT_MS, or none will.
  // `previous` is the review the last run used and when it ended: each check needs a newer one.
  const runChecks = async (parent, taskReview) => {
    if (parent.attemptStatus !== "finished" || !parent.candidate) return [];
    const done = [];
    let previous = taskReview;
    const prepare = prepareCheck({
      stateRoot,
      lot,
      exercise,
      candidates: candidatesDir,
      runs: checkRuns,
    });
    for (let n = 0; n < MAX_CHECK_RUNS; ) {
      try {
        await confirm({ phase: "check", ...info }, ended.signal);
      } catch (error) {
        if (ended.signal.aborted) return done;
        throw error;
      }
      if (ended.signal.aborted) return done;
      let admission;
      let prepared;
      try {
        if (!irisLaunch) checkLot(stateRoot, lot);
        admission = await nextReview(attestation, previous);
        const now = await pilotProfile(checkout);
        if (now.profileSha256 !== profileSha256 || now.gitBaseSha !== gitBaseSha)
          throw refused("PROFILE_CHANGED");
      } catch (error) {
        if (!error?.message?.startsWith(`${PREFIX}_`)) throw error;
        console.error(
          `e4-host: check not started (${error.message}); fix it, then press Enter again`,
        );
        continue;
      }
      console.log(
        `e4-host: driver waiting for a check of run ${parent.attemptId}; the server starts it on its own within the approved plan`,
      );
      const receipt = await runGoPilotDriver(
        {
          socketPath,
          profileSha256,
          stateRoot,
          lot,
          admission,
          getKey,
          getCostAssurance: costAssuranceFrom(attestation),
          attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
          startTimeoutMs: CHECK_WAIT_MS,
          drive: () => {
            throw refused("CHECK_EXPECTED");
          },
          prepare: async (start) => {
            prepared = start.runId;
            const { attemptTimeoutMs, exercise: checkExercise } = await prepare(start);
            const run = checkDrive(checkExercise);
            return {
              attemptTimeoutMs,
              drive: (sandbox) =>
                run({ ...sandbox, phase: "check", contextPath: info.contextPath }),
            };
          },
        },
        fixture,
      );
      previous = { endedAt: Date.now(), evidenceRef: admission.evidenceRef };
      console.log(summary("check", receipt));
      // A run refused after its bundle was made has no attempt id: its start's run id names it.
      const key = receipt.attemptId ?? prepared;
      const checkExercise = checkRuns.get(key);
      checkRuns.delete(key);
      if (checkExercise) {
        await keepCandidate(receipt, { exercise: checkExercise, candidates: candidatesDir });
        await rm(checkExercise.bundle, { force: true });
      }
      if (receipt.status === "STOP") {
        if (receipt.reason === "NO_RUN" || FINAL_STOPS.has(receipt.reason)) return done;
        n++;
        continue;
      }
      if (receipt.check)
        console.log(
          `e4-host: check ${receipt.attemptId}: test ${receipt.check.exitCode === 0 ? "passed" : `failed (exit ${receipt.check.exitCode})`} in ${receipt.check.durationMs} ms; output in check-${receipt.attemptId}.out`,
        );
      done.push(receipt);
      n++;
    }
    return done;
  };
  const runs = async () => {
    const receipts = [];
    // An Iris-only launch (D64) serves Chat until Ctrl-C: no pilot prompt, no run.
    if (irisOnly) return receipts;
    // GO-RQ review N3: every E4 launch is a profile qualification (its one-profile stack writes
    // qualifiesProfile, go-pilot-stack.mjs), so it drives one run and ends, whatever its outcome:
    // a second attempt is a new launch on the owner's word (E9_PATH_PLAN.md §2.6, Q-R5).
    for (const [index, phase] of ["first"].entries()) {
      // Until a run begins: a refusal or a stop before beginAttempt used none of the lot, so the
      // same run is asked for again rather than ending the pilot.
      for (;;) {
        try {
          await confirm({ phase, ...info }, ended.signal);
        } catch (error) {
          if (ended.signal.aborted) return receipts;
          throw error;
        }
        if (ended.signal.aborted) return receipts;
        let admission;
        try {
          // Another launch may have closed the lot, or opened another kind there, since the check
          // above; an Iris launch closed its own lot before its stack, and its runs still spend.
          if (!irisLaunch) checkLot(stateRoot, lot);
          admission = await nextReview(attestation);
          const now = await pilotProfile(checkout);
          if (now.profileSha256 !== profileSha256 || now.gitBaseSha !== gitBaseSha)
            throw refused("PROFILE_CHANGED");
        } catch (error) {
          if (!error?.message?.startsWith(`${PREFIX}_`)) throw error;
          console.error(
            `e4-host: ${phase} run not started (${error.message}); fix it, then press Enter again`,
          );
          continue;
        }
        const until = new Date(Date.parse(admission.reviewedAt) + REVIEW_WINDOW_MS);
        console.log(
          `e4-host: driver waiting; admit the ${phase} run ("${info.requests?.[index]?.title}") before ${until.toLocaleTimeString("en-GB")}`,
        );
        const receipt = await runGoPilotDriver(
          {
            socketPath,
            profileSha256,
            stateRoot,
            lot,
            admission,
            getKey,
            getCostAssurance: costAssuranceFrom(attestation),
            attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
            drive: (sandbox) => driveRun({ ...sandbox, phase, contextPath: info.contextPath }),
          },
          fixture,
        );
        console.log(summary(phase, receipt));
        await keepCandidate(receipt, { exercise, candidates });
        if (receipt.status === "STOP") {
          if (FINAL_STOPS.has(receipt.reason)) return receipts;
          continue;
        }
        receipts.push(receipt);
        if (extraChecks)
          receipts.push(
            ...(await runChecks(receipt, {
              endedAt: Date.now(),
              evidenceRef: admission.evidenceRef,
            })),
          );
        break;
      }
    }
    return receipts;
  };
  // Whatever fails while it waits or drives, the stack does not outlive the launcher's attention.
  const attempts = runs().catch(async (error) => {
    await stop();
    throw error;
  });
  return { info, socketPath, profileSha256, gitBaseSha, attempts, exited: stack.exited, stop };
}

if (import.meta.main)
  Promise.resolve()
    .then(() => assertPlainRuntime(PREFIX))
    .then(async () => {
      const host = await startGoPilotHost(process.argv.slice(2));
      await host.attempts;
      console.log(
        `e4-host: no further run; Ctrl-C stops the stack, keeps the runs' end state in ${host.info.evidenceDir}/PILOT_RUNS.json and removes its database`,
      );
      if ((await host.exited) !== 0) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`e4-host: refused (${refusalCode(PREFIX, error)})`);
      process.exitCode = 1;
    });
