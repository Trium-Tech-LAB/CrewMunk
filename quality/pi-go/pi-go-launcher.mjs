// Trusted-host launcher of the owner's Pi-on-Go qualification (E4_GO_RUNBOOK.md, "Qualification
// Pi-on-Go", step 3). Never E4: its own run mode (pi-go-qualification), lot and receipts. Like the
// E4 launcher it runs from a private 0700 install outside the checkout holding the reviewed files
// it imports or runs (PI_INSTALL in pi-go-launcher.test.mjs), under the same runtime, directory,
// checkout and Keychain rules (host-guards.mjs; the clean-checkout pin of go-pilot-launcher.mjs).
// It starts the pilot stack from the checkout with the Pi opt-in: the server pins the checkout's
// Pi profile and the "Pi qualification project", whose own cap the owner sets here (EUR 2.50 at
// most), on the one EUR 4.50 account cap. It then hands the one admitted run to
// runPiGoQualification on <dir>/worker.sock, the only binding it imports from the Pi host, with no
// in-memory bench, attemptId, authority, notAfter or profileSha256: the run, its authority and
// deadline come from the worker, the profile from the installed files (a difference with the
// checkout's is PROFILE_MISMATCH before any attempt). pi-go-launcher.test.mjs checks both
// statically. The key is read per call from the Iris launcher's Keychain item, into memory only.
// With --with-e4 (T2, E4_GO_RUNBOOK.md "Two-harness launch") it is the one key holder of a
// two-harness stack: the server serves the checkout's E4 profile first and its Pi profile second,
// and the owner names each run's harness. An OpenCode run spends from the E4 lot of the probe's
// root under the E4 launcher's own rules (checkLot, nextReview, qualified, dispatchDrive), through
// one runGoPilotDriver call, which takes no fixture; a Pi run as above. Any run that does not
// qualify ends the launch, as does a run admitted for the other harness (PROFILE_MISMATCH).
// With --attach <dir> as well (E9_PATH_PLAN.md §1.2) it starts no stack: it drives the server
// behind <dir>/worker.sock, the SSH tunnel's end, whose caps and profiles GO-E9 checks; each run's
// profile is still its driver's to check.
// With --lot e9 (D65) every run, of either harness, spends from E9's own lot in the one probed root
// named as both --state-root and --profile-root, checked as the E4 launcher checks its lot.
// R2: every run, of either harness, works on the exercise bundle in <dir>, checked as the E4
// launcher checks it; a finished run's candidate is committed as there (keepCandidate).
// Usage, with no NODE_ or DYLD_ variable and no OPENSSL_CONF set:
//   node --disable-sigusr1 <dir>/quality/pi-go/pi-go-launcher.mjs --checkout <checkout>
//     --state-root <Pi lot root> --profile-root <E4 lot root of the probe>
//     --pi-package <pi-src>/packages/coding-agent --attestation <private attestation file>
//     --exercise-bundle <dir>/<exercise>.bundle --exercise-base <40-hex>
//     (--project-cap-cents <25 to 250> [--with-e4] | --with-e4 --attach <tunnel directory>)
//     [--lot e9]
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import {
  checkLot,
  checkLotKind,
  costAssuranceFrom,
  dispatchDrive,
  keepCandidate,
  nextReview,
  pilotProfile,
  qualified,
  readAttestation,
  readExercise,
  taskPinned,
} from "../e4/go-pilot-launcher.mjs";
import {
  GO_ACCOUNT_CAP_MICROS,
  HOST_ATTEMPT_TIMEOUT_MS,
  REVIEW_WINDOW_MS,
} from "../e4/go-pilot-limits.mjs";
import {
  SIGNALS,
  assertPlainRuntime,
  assertPrivate,
  keychainKey as lookup,
  refusalCode,
} from "../e4/host-guards.mjs";
import { runPiGoQualification } from "./pi-go-host.mjs";

const PREFIX = "PI_HOST";
const refused = (why) => new Error(`${PREFIX}_${why}`);

/** getKey: the Iris launcher's Keychain item, one `security` lookup per call. For tests: `security`. */
export const keychainKey = ({ security } = {}) => lookup(PREFIX, security);

// The stack's whole environment: its inputs by name, and nothing else of the key holder's. No Pi
// profile digest: the stack computes the checkout's Pi profile itself.
const STACK_ENV = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"];

function startStack(checkout, { gitBaseSha, socketPath, projectCapCents, e4Profile }) {
  const child = spawn(process.execPath, [path.join(checkout, "quality/e3/run.mjs"), "e4-pilot"], {
    cwd: checkout,
    // Its own session: a closed terminal reaches the launcher only, which stops the stack in order.
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      // By entries, not process.env[name]: no computed key in this file (its test's rule 3).
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => STACK_ENV.includes(name)),
      ),
      CREWMUNK_E4_PILOT_GIT_BASE_SHA: gitBaseSha,
      CREWMUNK_E4_PILOT_SOCKET: socketPath,
      CREWMUNK_E4_PILOT_PI_CAP_CENTS: String(projectCapCents),
      // --with-e4: the stack serves this E4 profile first and the checkout's Pi profile second.
      ...(e4Profile && {
        CREWMUNK_E4_PILOT_TWO_HARNESS: "1",
        CREWMUNK_E4_PILOT_PROFILE_SHA256: e4Profile,
      }),
    },
  });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
  const ready = new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {}
      if (event?.event === "e4-local-ready") resolve(event);
      else console.log(line);
    });
    void exited.then(() => reject(refused("STACK_FAILED")));
  });
  return { child, ready, exited };
}

// Not a TTY reader: Ctrl-C stays a signal, which stops the stack. With --with-e4 the answer names
// the next run's harness.
const askOwner = (withE4) => async (_info, signal) => {
  const owner = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    const answer = await owner.question(
      withE4
        ? "pi-host: next run: check the Console, write the attestation, then type opencode or pi and press Enter\n"
        : "pi-host: Pi run: check the Console, write the attestation, then press Enter\n",
      { signal },
    );
    return answer.trim();
  } finally {
    owner.close();
  }
};

// Stops that no new review or admission can lift: the lot, the usage check, the probe binding,
// and the pinned files (bundle, image receipt, recipe, a profile the server does not pin; with
// --with-e4, a run admitted for the other harness).
const FINAL_STOPS = new Set([
  "ATTEMPT_LIMIT",
  "GO_USAGE_UNCONFIRMED",
  "PROFILE_BINDING_FAILED",
  "BUNDLE_INVALID",
  "BUNDLE_MISMATCH",
  "IMAGE_RECEIPT_INVALID",
  "PROFILE_INVALID",
  "PROFILE_MISMATCH",
]);

function summary(receipt, harness) {
  const name = harness === "opencode" ? "OpenCode run" : "Pi run";
  if (receipt.status === "STOP")
    return `pi-host: ${name} stopped before it began (${receipt.reason}); no attempt used`;
  const settled = receipt.calls.filter(({ outcome }) => outcome === "settled").length;
  const counts = receipt.reconciliation.consistent ? "consistent" : "INCONSISTENT";
  const id = receipt.attemptId;
  const files =
    receipt.lot === "e9"
      ? `e9-receipt-${id}.json${harness === "pi" ? ` and pi-go-harness-${id}.json` : ""} in the e9 lot root`
      : harness === "opencode"
        ? `go-pilot-receipt-${id}.json in the E4 lot root`
        : `pi-go-receipt-${id}.json and pi-go-harness-${id}.json in the Pi lot root`;
  return `pi-host: ${name} ${receipt.attemptStatus}, ${receipt.calls.length} Go call(s), ${settled} settled, counts ${counts}; receipt ${files}`;
}

/**
 * Starts the stack, then drives the one admitted Pi run, or with --with-e4 each run the owner
 * names; resolves once the stack is ready. getKey, drive, e4Drive, confirm and candidates (the
 * candidates repository) are replaced only by tests; the command line passes none of them, so
 * each run's drive is the installed hosts' own recipe.
 */
export async function startPiGoHost(
  argv,
  { getKey = keychainKey(), drive, e4Drive, confirm, candidates } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      checkout: { type: "string" },
      "state-root": { type: "string" },
      "profile-root": { type: "string" },
      "pi-package": { type: "string" },
      attestation: { type: "string" },
      "project-cap-cents": { type: "string" },
      "with-e4": { type: "boolean" },
      attach: { type: "string" },
      lot: { type: "string" },
      "exercise-bundle": { type: "string" },
      "exercise-base": { type: "string" },
    },
  });
  const {
    checkout,
    "state-root": stateRoot,
    "profile-root": profileRoot,
    "pi-package": piPackageDir,
    attestation,
    "project-cap-cents": cents,
    "with-e4": withE4,
    attach,
    lot,
    "exercise-bundle": bundle,
    "exercise-base": base,
  } = values;
  const absolute = (value) =>
    typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value;
  // F2(b): the Pi project's own cap, in whole cents, one call's EUR 0.25 to EUR 2.50.
  const projectCapCents = Number(cents);
  if (
    ![checkout, stateRoot, profileRoot, piPackageDir, attestation].every(absolute) ||
    (attach === undefined
      ? !/^[1-9][0-9]{1,2}$/.test(cents ?? "") || projectCapCents < 25 || projectCapCents > 250
      : // Attached, the server and its caps are not this launch's: both harnesses, no cap here.
        !withE4 || !absolute(attach) || cents !== undefined) ||
    // E9's lot only, in one root for both harnesses.
    (lot !== undefined && (lot !== "e9" || stateRoot !== profileRoot)) ||
    // R2: every run works on the named exercise.
    !absolute(bundle) ||
    base === undefined
  )
    throw refused("ARGUMENTS");
  // The install keeps the checkout's layout: the launcher sits in <dir>/quality/pi-go.
  const installRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await assertPrivate(PREFIX, installRoot, "LAUNCHER");
  await assertPrivate(PREFIX, stateRoot, "STATE");
  if (withE4 || lot) {
    // OpenCode runs spend from the probe's E4 lot, under the E4 launcher's own rules; with e9,
    // every run from that root's e9 lot.
    await assertPrivate(PREFIX, profileRoot, "STATE");
    checkLot(profileRoot, lot);
  } else {
    // A Pi-on-Go lot's probe root is never an e9 one, whose envelope its calls would escape.
    checkLotKind(profileRoot);
  }
  if (attach) await assertPrivate(PREFIX, attach, "ATTACH");
  const exercise = await readExercise(installRoot, bundle, base);
  // Read now to fail fast, and again before each run for a fresh review.
  await readAttestation(attestation);
  const { profileSha256, gitBaseSha } = await pilotProfile(checkout);
  // Every Pi launch is paid (it has no loopback Go): it runs only the owner's pinned task.
  if (!(await taskPinned(checkout))) throw refused("TASK_NOT_PINNED");
  const socketPath = path.join(attach ?? installRoot, "worker.sock");
  const stack = attach
    ? undefined
    : startStack(checkout, {
        gitBaseSha,
        socketPath,
        projectCapCents,
        e4Profile: withE4 && profileSha256,
      });
  const ended = new AbortController();
  void stack?.exited.then(() => ended.abort());
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      // A second signal then ends the launcher at once; the detached stack still cleans up.
      for (const signal of SIGNALS) process.off(signal, stop);
      ended.abort();
      if (!stack) return 0;
      if (stack.child.exitCode === null && stack.child.signalCode === null)
        stack.child.kill("SIGINT");
      return stack.exited;
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  // After a stop no key leaves the Keychain: a driver still waiting for its start frame (attached,
  // through the tunnel) refuses that run before it begins, and a run in progress gets no further
  // call (E9_PATH_PLAN.md §1.3, revocation step 1).
  const keyUntilStop = async () => {
    if (ended.signal.aborted) throw refused("STOPPED");
    return getKey();
  };
  // Attached, no ready line: the server's caps and profiles are GO-E9's to check.
  let info = {};
  if (!stack)
    console.log(
      `pi-host: checkout ${gitBaseSha}; E4 profile ${profileSha256}; attached to ${socketPath}, no stack (Ctrl-C: no run begins after it and a run in progress gets no further Go call; a driver still waiting ends at its next start frame, or at a second Ctrl-C)`,
    );
  else {
    console.log(
      `pi-host: checkout ${gitBaseSha}; stack pid ${stack.child.pid} (Ctrl-C to stop the stack)`,
    );
    try {
      info = await stack.ready;
      // The server's mode and profiles, and the caps it will enforce, read back from its database.
      if (
        withE4
          ? info.mode !== "e4-go-pilot" ||
            info.profileSha256 !== profileSha256 ||
            info.secondProfile?.mode !== "pi-go-qualification"
          : info.mode !== "pi-go-qualification"
      )
        throw refused("STACK_MODE");
      if (info.accountCapMicros !== GO_ACCOUNT_CAP_MICROS) throw refused("ACCOUNT_CAP");
      if (info.piProjectCapMicros !== projectCapCents * 10000) throw refused("PROJECT_CAP");
    } catch (error) {
      await stop();
      throw error;
    }
    console.log(
      withE4
        ? `pi-host: stack ready at ${info.webOrigin}; sign in as identity "a" (in ${info.fixturePath}); E4 profile ${info.profileSha256}, Pi profile ${info.secondProfile.profileSha256}; account cap ${info.accountCapId}, EUR ${(info.accountCapMicros / 1e6).toFixed(2)}; project ${info.projectId}, EUR ${(info.piProjectCapMicros / 1e6).toFixed(2)}, in the database`
        : `pi-host: stack ready at ${info.webOrigin}; sign in as identity "a" (in ${info.fixturePath}); Pi profile ${info.profileSha256}; account cap ${info.accountCapId}, EUR ${(info.accountCapMicros / 1e6).toFixed(2)}; Pi project ${info.piProjectId}, EUR ${(info.piProjectCapMicros / 1e6).toFixed(2)}, in the database`,
    );
  }
  // The E4 recipe's queue context: the stack's, or attached this launch's own private directory,
  // where the first OpenCode run leaves its session for the next one's isolation check.
  const contextPath = attach
    ? path.join(await mkdtemp(path.join(installRoot, "e4-context-")), "context.json")
    : info.contextPath;
  const ask = confirm ?? askOwner(withE4);
  const driveE4 = e4Drive ?? dispatchDrive(checkout, { results: installRoot, exercise });
  const run = async () => {
    // With --with-e4, the runs that began, in order, then any stop that ended the launch.
    const receipts = [];
    let previous;
    let phase = "first";
    // Until a run begins: a refusal or a stop before beginAttempt used none of either lot, so the
    // owner is asked again rather than ending the launch.
    for (;;) {
      if (ended.signal.aborted) return withE4 ? receipts : undefined;
      let answer;
      try {
        answer = await ask(info, ended.signal);
      } catch (error) {
        if (ended.signal.aborted) return withE4 ? receipts : undefined;
        throw error;
      }
      if (ended.signal.aborted) return withE4 ? receipts : undefined;
      const harness = withE4 ? answer : "pi";
      let admission;
      try {
        if (harness !== "opencode" && harness !== "pi") throw refused("HARNESS");
        // An Iris launch may have closed the E4 or e9 root since the last check, or an e9 launch
        // opened its lot in a Pi-on-Go lot's probe root.
        if (harness === "opencode" || lot) checkLot(profileRoot, lot);
        else checkLotKind(profileRoot);
        // In the review window, and after a run a new review made since it ended.
        admission = await nextReview(attestation, previous);
        if ((await pilotProfile(checkout)).gitBaseSha !== gitBaseSha)
          throw refused("CHECKOUT_CHANGED");
      } catch (error) {
        if (!/^(PI|E4)_HOST_/.test(error?.message)) throw error;
        console.error(
          `pi-host: ${withE4 ? "next" : "Pi"} run not started (${error.message}); fix it, then press Enter again`,
        );
        continue;
      }
      const until = new Date(Date.parse(admission.reviewedAt) + REVIEW_WINDOW_MS);
      // A two-harness stack has one request per harness; a Pi stack its one, with no harness.
      const request = info.requests?.find((entry) => (entry.harness ?? "pi") === harness);
      console.log(
        `pi-host: driver waiting; admit the ${harness === "opencode" ? "OpenCode" : "Pi"} run${request ? ` ("${request.title}")` : ""} before ${until.toLocaleTimeString("en-GB")}`,
      );
      const receipt =
        harness === "opencode"
          ? await runGoPilotDriver({
              socketPath,
              profileSha256,
              stateRoot: profileRoot,
              lot,
              admission,
              getKey: keyUntilStop,
              getCostAssurance: costAssuranceFrom(attestation),
              attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
              drive: (sandbox) => driveE4({ ...sandbox, phase, contextPath }),
            })
          : await runPiGoQualification({
              socketPath,
              stateRoot,
              // An e9 run reads its probe in its own root.
              profileRoot: lot ? undefined : profileRoot,
              lot,
              piPackageDir,
              runtimeStaging: path.join(installRoot, `pi-runtime-${randomUUID()}`),
              admission,
              getKey: keyUntilStop,
              getCostAssurance: costAssuranceFrom(attestation),
              attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
              drive,
              exercise,
            });
      console.log(summary(receipt, harness));
      await keepCandidate(receipt, { exercise, candidates, host: "pi-host" });
      if (receipt.status === "STOP" && !FINAL_STOPS.has(receipt.reason)) continue;
      // Without --with-e4, one attempt per launch: whatever its outcome, no retry (on unknown:
      // budget review).
      if (!withE4) return receipt;
      // The stop that ends the launch comes last, so the launcher exits non-zero on it.
      if (receipt.status === "STOP") return [...receipts, receipt];
      receipts.push(receipt);
      previous = { endedAt: Date.now(), evidenceRef: admission.evidenceRef };
      if (harness === "opencode") phase = "second";
      // An unknown or refused outcome on either harness ends the launch: one Go target, and a
      // budget review before any later call (E4 runbook).
      if (!qualified(receipt)) return receipts;
    }
  };
  // Whatever fails while it waits or drives, the stack does not outlive the launcher's attention.
  const attempt = run().catch(async (error) => {
    await stop();
    throw error;
  });
  return {
    info,
    socketPath,
    profileSha256,
    gitBaseSha,
    attempt,
    exited: stack ? stack.exited : Promise.resolve(0),
    stop,
  };
}

if (import.meta.main)
  Promise.resolve()
    .then(() => assertPlainRuntime(PREFIX))
    .then(async () => {
      const host = await startPiGoHost(process.argv.slice(2));
      const result = await host.attempt;
      // With --with-e4 the result is the list of runs: a launch ended by a stop or a run that does
      // not qualify exits non-zero. A Pi-only result (one receipt or none) has no `every`.
      if (result?.every?.(qualified) === false) process.exitCode = 1;
      console.log(
        host.info.evidenceDir
          ? `pi-host: no further run; Ctrl-C stops the stack, keeps the run's end state in ${host.info.evidenceDir}/PILOT_RUNS.json and removes its database`
          : "pi-host: no further run; the launch ends",
      );
      if ((await host.exited) !== 0) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`pi-host: refused (${refusalCode(PREFIX, error)})`);
      process.exitCode = 1;
    });
