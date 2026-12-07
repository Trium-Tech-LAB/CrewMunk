// Which fault controls may run beside each other. Safe by construction: a control is concurrent
// only when its exact command is listed here, everything else (every E3 stack, forge, e6/e8 lab,
// anything new) stays serial and runs alone, one at a time, in a phase of its own.
// A group is listed only after reading its scripts: no `container` call, no fixed port (sockets
// and servers bind port 0 or sit in a mkdtemp directory), no shared path outside the clone and the
// tmpdir, no shared database. The clone is per control, so relative writes never meet.

const nodeTest = (file) => `node --test --test-reporter=spec ${file}`;
const vitest = (root, ...files) => `node_modules/.bin/vitest run --root ${root} ${files.join(" ")}`;
const unittest = (dir, pattern) => `python3 -B -m unittest discover -s ${dir} -p ${pattern}`;

const groups = [
  {
    // Fake Keychain, fake stack, loopback relay on port 0, sockets under mkdtemp.
    why: "node --test suites over fakes: no container, no fixed port, mkdtemp state",
    commands: [
      nodeTest("quality/e4/e9-lot.test.mjs"),
      nodeTest("quality/e4/go-pilot-driver.test.mjs"),
      nodeTest("quality/e4/go-pilot-launcher.test.mjs"),
      nodeTest("quality/e4/go-pilot-stack.test.mjs"),
      nodeTest("quality/e4/iris-chat-host.test.mjs"),
      nodeTest("quality/e4/pi-go-lot.test.mjs"),
      nodeTest("quality/e4/relay-pilot.test.mjs"),
      nodeTest("quality/harness-corpus/harness-corpus.test.mjs"),
      nodeTest("quality/pi-go/pi-go-host.test.mjs"),
      nodeTest("quality/pi-go/pi-go-launcher.test.mjs"),
      "node --test quality/e5/r0-own-budget.test.mjs",
    ],
  },
  {
    why: "python unittest over fake guests: tempfile directories, no socket, no container",
    commands: [
      unittest("quality/e4/sandbox", "test_real_task.py"),
      unittest("quality/harness-corpus", "test_*.py"),
      unittest("quality/pi-go", "test_pi_real_task.py"),
    ],
  },
  {
    why: "vitest unit suites: in memory, port 0 or mkdtemp sockets; the 5455 and 3001 in go-pilot are strings",
    commands: [
      vitest("apps/api", "test/admission-schedule.test.ts"),
      vitest("apps/api", "test/effort-price.test.ts", "test/admission-pilot-cost.test.ts"),
      vitest("apps/api", "test/go-pilot.test.ts", "test/go-pilot-executor.test.ts"),
      vitest("apps/api", "test/iris.test.ts"),
      vitest("apps/web", "test/subject-status.test.tsx"),
      vitest("packages/executors", "test/opencode-v2-control.test.ts"),
    ],
  },
  {
    // Native PostgreSQL 18 from CREWMUNK_PG_BIN_DIR: its own initdb under tmpdir, on a port found
    // by binding 0 and reusing the number (or random in 20000-39999): a collision fails loudly.
    why: "native PostgreSQL in a private directory on a free port",
    commands: [
      vitest("apps/api", "test/execution-maintenance-cli-postgres.test.ts"),
      nodeTest("infra/vps/vps.test.mjs"),
      "node quality/e8/p5-update-local.mjs --collab20",
      "node quality/e1/session-clock-local.mjs",
    ],
  },
];

const concurrent = new Set(groups.flatMap((g) => g.commands));
// Only CREWMUNK_PG_BIN_DIR (where the native PostgreSQL is) may differ: any other env, such as an
// E3 filter or a lab selector, changes what the command does and has not been read.
const envKeys = (control) => Object.keys(control.env ?? {});
// A control that detects a hang runs alone: less load, so a timeout without its mutation is unlikely.
export const isConcurrent = (control) =>
  !control.detectsHang &&
  concurrent.has(control.command.join(" ")) &&
  envKeys(control).every((key) => key === "CREWMUNK_PG_BIN_DIR");

/** Concurrency 1 is today's behaviour: every control serial, in the original order. */
export function planSchedule(controls, concurrency) {
  if (concurrency <= 1) return { parallel: [], serial: [...controls] };
  return {
    parallel: controls.filter(isConcurrent),
    serial: controls.filter((c) => !isConcurrent(c)),
  };
}

export function concurrencyFromEnv(env = process.env) {
  const raw = env.CREWMUNK_FAULT_CONCURRENCY;
  if (raw === undefined || raw === "") return 3;
  if (!/^[1-9]\d?$/.test(raw)) throw new Error(`CREWMUNK_FAULT_CONCURRENCY must be 1-99: ${raw}`);
  return Number(raw);
}

/**
 * run(item, index) over items with at most `limit` in flight; results in input order. A failure
 * starts nothing new, waits for the tasks already running (their cleanup), then rethrows.
 */
export async function runPool(items, limit, run) {
  const out = new Array(items.length);
  let next = 0;
  let failure;
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        out[i] = await run(items[i], i);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return out;
}
