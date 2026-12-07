import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "@crewmunk/db";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { LocalGallery } from "../src/local-gallery/routes.js";
import type { ApplicationServices } from "../src/services.js";
import {
  GO_PILOT_EXECUTOR_PROTOCOL,
  GO_PILOT_MODE,
  PI_GO_MODE,
  assertGoPilotAdmission,
  assertGoPilotBinding,
  capabilityGrantPrerequisite,
  createGoPilotEffectHost,
  goPilotBrief,
  goPilotLeaseSeconds,
  isGoPilotRun,
  parseGoPilotConfig,
  registerExecutionProfile,
  resolveExecutionProfile,
} from "../src/workflow/go-pilot.js";
import { registerWorkflow } from "../src/workflow/index.js";
import { stagingWorkflowPaths } from "../src/workflow/staging-storage.js";
import { RECIPE_EXECUTOR_PROTOCOL, deterministicExecutor } from "../src/workflow/worker.js";

const project = "8a7f9c2e-0d4b-4c1a-9e3f-2b6d5a8c1e70";
const config = parseGoPilotConfig({
  mode: "e4-go-pilot",
  profileSha256: "a".repeat(64),
  gitBaseSha: "b".repeat(40),
  projectIds: [project],
  maxRunCents: 450,
  attemptTimeoutMs: 600000,
  accountCapId: "3c1d2b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
});
const pilotExecutor = { protocol: GO_PILOT_EXECUTOR_PROTOCOL, run: vi.fn() };
const base = { artifactRoot: "/unused", stateRoot: "/unused" };
const register = (options: unknown) =>
  registerWorkflow(
    {} as FastifyInstance,
    {} as ApplicationServices,
    options as Parameters<typeof registerWorkflow>[2],
  );

describe("e4-go-pilot mode guards", () => {
  it("refuses a pilot configuration outside its own server mode", () => {
    expect(() => register({ ...base, simulationOnly: true, goPilot: config })).toThrow();
    expect(() => register({ ...base, simulationOnly: false })).toThrow();
    expect(() => register({ ...base, simulationOnly: false, goPilot: config })).toThrow();
    expect(() =>
      register({
        ...base,
        simulationOnly: false,
        goPilot: config,
        executor: { protocol: RECIPE_EXECUTOR_PROTOCOL, run: vi.fn() },
      }),
    ).toThrow();
    for (const extra of [
      { staging: true },
      { parallelWorkers: true },
      { localEffects: { targetId: "x", bindingSha256: "c".repeat(64), start: vi.fn() } },
    ])
      expect(() =>
        register({
          ...base,
          simulationOnly: false,
          goPilot: config,
          executor: pilotExecutor,
          ...extra,
        }),
      ).toThrow();
    // The pilot executor never runs in the simulated mode.
    expect(() => register({ ...base, simulationOnly: true, executor: pilotExecutor })).toThrow();
  });

  it("pins a bounded configuration and the lease of the attempt plus 120 s", () => {
    expect(goPilotLeaseSeconds(config)).toBe(720);
    for (const invalid of [
      { maxRunCents: 451 },
      { maxRunCents: 0 },
      { profileSha256: "A".repeat(64) },
      { gitBaseSha: "b".repeat(39) },
      { projectIds: [] },
      { attemptTimeoutMs: 59_999 },
      { accountCapId: "not-a-uuid" },
      { accountCapId: undefined },
      { extra: true },
      { mode: undefined },
      { mode: "go-pilot" },
      { qualifiesProfile: false },
      { qualifiesProfile: "yes" },
      // D65: the E9 call envelope is a whole number of calls, at most 72 (100 less GO-RQ's 28).
      { envelopeCalls: -1 },
      { envelopeCalls: 73 },
      { envelopeCalls: 1.5 },
      { envelopeCalls: "3" },
    ])
      expect(() => parseGoPilotConfig({ ...config, ...invalid })).toThrow();
    // D33: only the pilot stack, which qualifies its own profile, says so.
    expect(parseGoPilotConfig({ ...config, qualifiesProfile: true }).qualifiesProfile).toBe(true);
    expect(config.qualifiesProfile).toBeUndefined();
    expect(parseGoPilotConfig({ ...config, envelopeCalls: 72 }).envelopeCalls).toBe(72);
  });

  it("names a Pi-on-Go qualification run apart, bounded to EUR 2.50 a run", () => {
    const pi = parseGoPilotConfig({ ...config, mode: PI_GO_MODE, maxRunCents: 250 });
    expect([GO_PILOT_MODE, PI_GO_MODE]).toEqual(["e4-go-pilot", "pi-go-qualification"]);
    expect(pi.mode).toBe("pi-go-qualification");
    expect(() => parseGoPilotConfig({ ...config, mode: PI_GO_MODE, maxRunCents: 251 })).toThrow();
    // Both identities are Go pilot runs on the one Go target; nothing else is.
    expect([GO_PILOT_MODE, PI_GO_MODE, "simulation", undefined].map(isGoPilotRun)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  // T1 (LAUNCHER_LOT_PLAN §2): a second profile, of the other harness, served beside the first.
  it("TWO-CONFIG-01 accepts a second profile of the other mode and digest, Pi bounded to EUR 2.50", () => {
    const pi = { mode: PI_GO_MODE, profileSha256: "f".repeat(64), maxRunCents: 250 };
    expect(parseGoPilotConfig({ ...config, secondProfile: pi }).secondProfile).toEqual(pi);
    // Either order: the first profile is the one a task with no harness runs on.
    const e4 = { mode: GO_PILOT_MODE, profileSha256: config.profileSha256, maxRunCents: 450 };
    const piFirst = { ...config, ...pi, secondProfile: e4 };
    expect(parseGoPilotConfig(piFirst).secondProfile).toEqual(e4);
    for (const [label, invalid] of [
      ["same mode", { ...config, secondProfile: { ...pi, mode: GO_PILOT_MODE } }],
      ["same digest", { ...config, secondProfile: { ...pi, profileSha256: config.profileSha256 } }],
      ["a Pi entry above EUR 2.50", { ...config, secondProfile: { ...pi, maxRunCents: 251 } }],
      ["a Pi first entry above EUR 2.50", { ...piFirst, maxRunCents: 251 }],
      ["a qualification stack", { ...config, secondProfile: pi, qualifiesProfile: true }],
      ["an extra key", { ...config, secondProfile: { ...pi, extra: true } }],
      [
        "no run cap",
        { ...config, secondProfile: { mode: pi.mode, profileSha256: pi.profileSha256 } },
      ],
      ["a bad digest", { ...config, secondProfile: { ...pi, profileSha256: "F".repeat(64) } }],
    ] as const)
      expect(() => parseGoPilotConfig(invalid), `TWO-CONFIG-01 accepted ${label}`).toThrow();
  });
});

function client(
  rows: (sql: string, params?: unknown[]) => { rowCount?: number; rows: Record<string, unknown>[] },
) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    const result = rows(sql, params);
    return { rowCount: result.rowCount ?? result.rows.length, rows: result.rows };
  });
  return { query, client: { query } as unknown as PoolClient };
}

describe("e4-go-pilot admission refusals", () => {
  const actor = { projectId: project, actor: "user-a" };
  const task = { maxCostEur: 4.5 };
  const plan = { requestId: "5d6e7f80-1a2b-4c3d-9e4f-5a6b7c8d9e0f", revision: 3 };
  // The configured profile, qualified (D33: a receipt reference and the moment it was recorded).
  const profile = {
    profile_sha256: config.profileSha256,
    mode: config.mode,
    harness: "opencode",
    model: "deepseek-v4.1-flash",
    effort: "low",
    receipt_ref: "evidence/e4/PILOT_RESULT.json",
    qualified_at: new Date("2026-12-01T10:00:00Z"),
    disabled_at: null,
  };
  // Every read grants, and the registry holds the configured profile unless rows are given; the
  // phase query lists the qualified, enabled profiles of its harness and model. The revision
  // names no harness unless one is given (D34).
  const registry = (
    profiles: Record<string, unknown>[] = [profile],
    qualified: Record<string, unknown>[] = profiles,
    phase: string | null = "mvp",
    harness: string | null = null,
  ) =>
    client((sql) => ({
      rows: sql.includes("WHERE profile_sha256=$1")
        ? profiles
        : sql.includes("FROM execution_profiles")
          ? qualified
          : sql.includes("FROM workflow_plans")
            ? [{ phase, harness }]
            : [{}],
    }));
  const granted = () => registry();

  it("refuses a project outside the pilot allowlist before any read", async () => {
    const { query, client: c } = granted();
    await expect(
      assertGoPilotAdmission(c, config, { ...actor, projectId: "other" }, task, plan),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses an actor without project.admit_metered_run", async () => {
    const { query, client: c } = client(() => ({ rows: [] }));
    await expect(assertGoPilotAdmission(c, config, actor, task, plan)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(query.mock.calls[0]?.[1]).toEqual([project, "user-a", "project.admit_metered_run"]);
  });

  it("refuses an unbudgeted task or one above the pilot bound", async () => {
    await expect(
      assertGoPilotAdmission(granted().client, config, actor, { maxCostEur: undefined }, plan),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotAdmission(granted().client, config, actor, { maxCostEur: 4.51 }, plan),
    ).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
    await expect(
      assertGoPilotAdmission(granted().client, config, actor, task, plan),
    ).resolves.toMatchObject({ profile_sha256: config.profileSha256 });
  });

  // R1 (E9_PATH_PLAN.md §2.1, Q-R1): the brief travels in the 4 KiB start frame; a metered task
  // whose brief, canonical {deliverable, criteria}, is over 3072 bytes is refused, never cut.
  it("RT-ADMIT-01 refuses a brief over 3072 bytes at admission; a simulation runs it", async () => {
    // {"criteria":["c"],"deliverable":"…"}: 35 bytes around the deliverable, counted in UTF-8.
    const sized = (bytes: number) => ({
      ...task,
      deliverable: `é${"d".repeat(bytes - 35 - 2)}`,
      criteria: ["c"],
    });
    expect(Buffer.byteLength(goPilotBrief(sized(3073)))).toBe(3073);
    await expect(
      assertGoPilotAdmission(granted().client, config, actor, sized(3073), plan),
      "RT-ADMIT-01 a 3073-byte brief was admitted",
    ).rejects.toMatchObject({ code: "BRIEF_TOO_LARGE" });
    await expect(
      assertGoPilotAdmission(granted().client, config, actor, sized(3072), plan),
    ).resolves.toMatchObject({ profile_sha256: config.profileSha256 });
    // A simulation pins no brief: the deterministic executor runs the same task.
    const simulated = await deterministicExecutor.run(
      {
        runId: "r",
        planHash: "e".repeat(64),
        task: { key: "pilot", ...sized(4000) },
      } as never,
      new AbortController().signal,
    );
    expect(JSON.parse(simulated.text)).toMatchObject({ kind: "simulated", externalCalls: 0 });
  });

  it("HAR01-PROFILE-01 refuses an unknown, disabled or other-mode profile and resolves its row", async () => {
    for (const rows of [
      [],
      [{ ...profile, disabled_at: new Date() }],
      [{ ...profile, mode: PI_GO_MODE, harness: "pi", effort: "not_applicable" }],
    ])
      await expect(
        assertGoPilotAdmission(registry(rows).client, config, actor, task, plan),
      ).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
    const { query, client: c } = registry();
    await expect(resolveExecutionProfile(c, config)).resolves.toEqual(profile);
    // Read by digest under a share lock: a disable waits for the admission that read the row.
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(/FROM execution_profiles WHERE profile_sha256=\$1 FOR SHARE$/),
      [config.profileSha256],
    );
  });

  it("HAR01-PROFILE-02 registers both harnesses at effort low, the only effort the relay accepts", async () => {
    // D64: Pi sends reasoning_effort "low" with thinking enabled, as OpenCode does.
    const { query, client: c } = client(() => ({ rows: [] }));
    const model = "deepseek-v4.1-flash";
    await registerExecutionProfile(
      c,
      { mode: GO_PILOT_MODE, profileSha256: "e".repeat(64) },
      model,
    );
    await registerExecutionProfile(c, { mode: PI_GO_MODE, profileSha256: "f".repeat(64) }, model);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^INSERT INTO execution_profiles/),
      ["e".repeat(64), GO_PILOT_MODE, "opencode", model, "low", null],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/^INSERT INTO execution_profiles/),
      ["f".repeat(64), PI_GO_MODE, "pi", model, "low", null],
    );
  });

  // D33 (D56 answer 1): the plan revision's phase picks the effort among the qualified, enabled
  // profiles of the configured harness and model; the instance runs only its configured profile.
  const max = {
    ...profile,
    profile_sha256: "c".repeat(64),
    effort: "max",
    receipt_ref: "evidence/e4/MAX_RESULT.json",
  };
  const admitted = (
    profiles: Record<string, unknown>[],
    qualified: Record<string, unknown>[],
    phase: string | null,
    pilot = config,
  ) =>
    assertGoPilotAdmission(registry(profiles, qualified, phase).client, pilot, actor, task, plan);

  it("D33-PHASE-01 MVP takes the lowest qualified effort, Production the highest", async () => {
    // Low and max both qualified: MVP admits the low profile; Production needs the max one, which
    // this instance does not serve: refused, never run at low instead.
    await expect(admitted([profile], [profile, max], "mvp")).resolves.toMatchObject({
      effort: "low",
    });
    await expect(admitted([profile], [profile, max], "production")).rejects.toMatchObject({
      code: "PROFILE_UNAVAILABLE",
    });
    // An instance serving the max profile admits Production and refuses MVP.
    const maxConfig = parseGoPilotConfig({ ...config, profileSha256: max.profile_sha256 });
    await expect(admitted([max], [profile, max], "production", maxConfig)).resolves.toMatchObject({
      effort: "max",
    });
    await expect(admitted([max], [profile, max], "mvp", maxConfig)).rejects.toMatchObject({
      code: "PROFILE_UNAVAILABLE",
    });
    // A revision written before D33 has no phase: it runs as MVP.
    await expect(admitted([profile], [profile, max], null)).resolves.toMatchObject({
      effort: "low",
    });
  });

  it("D33-PHASE-02 Production runs at the highest qualified effort while max is not qualified", async () => {
    // D56 "Lancer, étiqueté": only low is qualified, so Production runs at low (Usage labels it).
    await expect(admitted([profile], [profile], "production")).resolves.toMatchObject({
      effort: "low",
    });
    // A disabled or unqualified max is no candidate: the registry query lists neither.
    const { query, client: c } = registry([profile], [profile], "production");
    await assertGoPilotAdmission(c, config, actor, task, plan);
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(
        /FROM execution_profiles WHERE mode=\$1 AND harness=\$2 AND model=\$3\s+AND qualified_at IS NOT NULL AND disabled_at IS NULL FOR SHARE$/,
      ),
      [config.mode, "opencode", "deepseek-v4.1-flash"],
    );
    // The phase is the plan revision's, stamped when it was written; never the project's now
    // (a phase change applies to new revisions only, ADR-016).
    expect(query).toHaveBeenCalledWith(
      "SELECT phase,harness FROM workflow_plans WHERE request_id=$1 AND revision=$2",
      [plan.requestId, plan.revision],
    );
    expect(query.mock.calls.some(([sql]) => /FROM projects/.test(String(sql)))).toBe(false);
  });

  it("D33-PHASE-03 refuses when no qualified profile exists, unless the instance qualifies its own", async () => {
    const unqualified = { ...profile, receipt_ref: null, qualified_at: null };
    for (const phase of ["mvp", "production", null])
      await expect(admitted([unqualified], [], phase)).rejects.toMatchObject({
        code: "PROFILE_UNAVAILABLE",
      });
    // The configured profile still unqualified while another one is: refused too, even when that
    // other profile has the very effort the phase picks.
    await expect(admitted([unqualified], [max], "production")).rejects.toMatchObject({
      code: "PROFILE_UNAVAILABLE",
    });
    const otherLow = { ...profile, profile_sha256: "d".repeat(64) };
    await expect(admitted([unqualified], [otherLow], "mvp")).rejects.toMatchObject({
      code: "PROFILE_UNAVAILABLE",
    });
    // The pilot stack qualifies its own profile: registered and enabled is enough, whatever the
    // phase; a disabled one is still refused.
    const stack = parseGoPilotConfig({ ...config, qualifiesProfile: true });
    for (const phase of ["mvp", "production"])
      await expect(admitted([unqualified], [], phase, stack)).resolves.toMatchObject({
        effort: "low",
      });
    await expect(
      admitted([{ ...unqualified, disabled_at: new Date() }], [], "mvp", stack),
    ).rejects.toMatchObject({ code: "PROFILE_UNAVAILABLE" });
  });

  // What refused: a profile unknown, unqualified or disabled reads the generic text; a qualified
  // profile that is not the phase's pick says this instance serves another one.
  const detailOf = (admission: Promise<unknown>) =>
    admission.then(
      () => "admitted",
      (error: { code?: string; detail?: string }) => `${error.code} ${error.detail ?? "-"}`,
    );

  it("D33-PHASE-05 says when the phase picks a qualified profile this instance does not serve", async () => {
    const unqualified = { ...profile, receipt_ref: null, qualified_at: null };
    expect(await detailOf(admitted([profile], [profile, max], "production"))).toBe(
      "PROFILE_UNAVAILABLE PROFILE_NOT_SERVED",
    );
    expect(await detailOf(admitted([unqualified], [max], "production"))).toBe(
      "PROFILE_UNAVAILABLE -",
    );
    expect(await detailOf(admitted([], [], "mvp"))).toBe("PROFILE_UNAVAILABLE -");
  });

  it("D33-PHASE-06 the pilot stack's exemption covers only a profile not yet qualified", async () => {
    // A lasting config that kept qualifiesProfile cannot run an already qualified profile against
    // the phase: Production with max qualified is refused on a low instance, MVP admitted.
    const stack = parseGoPilotConfig({ ...config, qualifiesProfile: true });
    expect(await detailOf(admitted([profile], [profile, max], "production", stack))).toBe(
      "PROFILE_UNAVAILABLE PROFILE_NOT_SERVED",
    );
    await expect(admitted([profile], [profile, max], "mvp", stack)).resolves.toMatchObject({
      effort: "low",
    });
    const maxStack = parseGoPilotConfig({ ...stack, profileSha256: max.profile_sha256 });
    expect(await detailOf(admitted([max], [profile, max], "mvp", maxStack))).toBe(
      "PROFILE_UNAVAILABLE PROFILE_NOT_SERVED",
    );
  });

  it("D34-HARNESS-01 runs a task only on the harness it was planned for, never another", async () => {
    // D34 (ADR-016): the task's own harness, else the one its revision was written with. This
    // instance serves OpenCode: a Pi task is refused, never run on OpenCode instead.
    const onPi = { ...task, harness: "pi" };
    const onOpenCode = { ...task, harness: "opencode" };
    const harnessOf = (
      planned: object,
      revision: string | null,
      pilot = config,
      rows = [profile],
    ) =>
      detailOf(
        assertGoPilotAdmission(
          registry(rows, rows, "mvp", revision).client,
          pilot,
          actor,
          planned,
          plan,
        ),
      );
    expect(await harnessOf(onPi, null)).toBe("PROFILE_UNAVAILABLE HARNESS_NOT_SERVED");
    expect(await harnessOf(task, "pi")).toBe("PROFILE_UNAVAILABLE HARNESS_NOT_SERVED");
    // The task's own choice comes before its revision's, both ways.
    expect(await harnessOf(onPi, "opencode")).toBe("PROFILE_UNAVAILABLE HARNESS_NOT_SERVED");
    expect(await harnessOf(onOpenCode, "pi")).toBe("admitted");
    expect(await harnessOf(task, "opencode")).toBe("admitted");
    // A revision that names none runs this instance's own profile, as before D34.
    expect(await harnessOf(task, null)).toBe("admitted");
    // The pilot stack's exemption for its own unqualified profile never covers another harness.
    const stack = parseGoPilotConfig({ ...config, qualifiesProfile: true });
    const unqualified = [{ ...profile, receipt_ref: null, qualified_at: null }];
    expect(await harnessOf(task, "pi", stack, unqualified)).toBe(
      "PROFILE_UNAVAILABLE HARNESS_NOT_SERVED",
    );
    expect(await harnessOf(task, null, stack, unqualified)).toBe("admitted");
    // A Pi instance refuses an OpenCode task the same way.
    const piProfile = { ...profile, mode: PI_GO_MODE, harness: "pi", effort: "not_applicable" };
    const piConfig = parseGoPilotConfig({ ...config, mode: PI_GO_MODE, maxRunCents: 250 });
    expect(
      await harnessOf({ maxCostEur: 2.5, harness: "opencode" }, null, piConfig, [piProfile]),
    ).toBe("PROFILE_UNAVAILABLE HARNESS_NOT_SERVED");
    expect(await harnessOf({ maxCostEur: 2.5 }, "pi", piConfig, [piProfile])).toBe("admitted");
  });

  // T1: a two-harness server. The registry answers by digest, and the phase query by mode,
  // harness and model, as PostgreSQL would.
  const piSha = "f".repeat(64);
  const piRow = { ...profile, profile_sha256: piSha, mode: PI_GO_MODE, harness: "pi" };
  const twoHarness = () =>
    parseGoPilotConfig({
      ...config,
      secondProfile: { mode: PI_GO_MODE, profileSha256: piSha, maxRunCents: 250 },
    });
  const servedBy = (rows: Record<string, unknown>[], revision: string | null = null) =>
    client((sql, params = []) => ({
      rows: sql.includes("WHERE profile_sha256=$1")
        ? rows.filter((row) => row.profile_sha256 === params[0])
        : sql.includes("FROM execution_profiles")
          ? rows.filter(
              (row) =>
                [row.mode, row.harness, row.model].join() === params.join() &&
                row.qualified_at &&
                !row.disabled_at,
            )
          : sql.includes("FROM workflow_plans")
            ? [{ phase: "mvp", harness: revision }]
            : [{}],
    })).client;
  const picked = (
    planned: object,
    revision: string | null = null,
    rows = [profile, piRow],
    pilot = twoHarness(),
  ) =>
    assertGoPilotAdmission(servedBy(rows, revision), pilot, actor, planned, plan).then(
      (row) => `${row.mode} ${row.profile_sha256.slice(0, 1)} ${row.maxRunCents}`,
      (error: { code?: string; detail?: string }) => `${error.code} ${error.detail ?? "-"}`,
    );

  it("TWO-PICK-01 picks the served profile of the task's harness, else the first one", async () => {
    expect(await picked({ ...task, harness: "opencode" })).toBe("e4-go-pilot a 450");
    expect(await picked({ maxCostEur: 2.5, harness: "pi" })).toBe("pi-go-qualification f 250");
    // The task's own harness, else its revision's; none named: the first profile (D65 Q9).
    expect(await picked({ maxCostEur: 2.5 }, "pi")).toBe("pi-go-qualification f 250");
    expect(await picked({ ...task, harness: "opencode" }, "pi")).toBe("e4-go-pilot a 450");
    expect(await picked(task)).toBe("e4-go-pilot a 450");
    // Each profile's own run cap, after the pick: EUR 3.00 fits OpenCode's 4.50, not Pi's 2.50.
    expect(await picked({ maxCostEur: 3, harness: "opencode" })).toBe("e4-go-pilot a 450");
    expect(await picked({ maxCostEur: 3, harness: "pi" })).toBe("BUDGET_EXHAUSTED -");
    // A one-profile server still refuses the harness it does not serve.
    expect(await picked({ maxCostEur: 2.5, harness: "pi" }, null, [profile], config)).toBe(
      "PROFILE_UNAVAILABLE HARNESS_NOT_SERVED",
    );
    // A disabled Pi profile refuses a Pi task, never running it on OpenCode; OpenCode goes on.
    const disabled = [profile, { ...piRow, disabled_at: new Date() }];
    expect(await picked({ maxCostEur: 2.5, harness: "pi" }, null, disabled)).toBe(
      "PROFILE_UNAVAILABLE -",
    );
    expect(await picked({ maxCostEur: 2.5, harness: "pi" }, "opencode", disabled)).toBe(
      "PROFILE_UNAVAILABLE -",
    );
    expect(await picked({ ...task, harness: "opencode" }, null, disabled)).toBe(
      "e4-go-pilot a 450",
    );
  });

  it("TWO-SCOPE-01 a Go call's scope hash binds its run's own profile", () => {
    const run = {
      id: "r",
      project_id: project,
      request_id: "q",
      plan_revision: 1,
      task_key: "pilot",
      basis_hash: "c".repeat(64),
      execution_profile_sha256: config.profileSha256,
    };
    // An E4 run: today's hash, so a call prepared before the upgrade keeps it.
    const today = "a7f5302aa642bc0e0dd50ffaed647e2634d044b0ac3cf2c3feba14a61c2de73a";
    const host = createGoPilotEffectHost({});
    expect(host.prepare(run, "call").scopeHash).toBe(today);
    // A Pi run binds the Pi digest, never the first profile's.
    const piRun = { ...run, execution_profile_sha256: piSha };
    expect(host.prepare(piRun, "call").scopeHash).not.toBe(today);
  });

  it("refuses a run without a shared binding or above the EUR 4.50 account cap", async () => {
    const binding = (row: Record<string, unknown>) =>
      client(() => ({ rows: [{ account_cap: config.accountCapId, ...row }] })).client;
    // One real Go account, one cap: a binding to any other cap row is refused, so the account's
    // EUR 4.50 cannot be split across several caps.
    await expect(
      assertGoPilotBinding(
        binding({
          binding: "b",
          reserved: 450,
          limit_micros: "4500000",
          enabled: true,
          account_cap: "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a",
        }),
        config,
        "r",
      ),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotBinding(
        binding({ binding: null, reserved: 450, limit_micros: null, enabled: null }),
        config,
        "r",
      ),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotBinding(
        binding({ binding: "b", reserved: 450, limit_micros: "4500001", enabled: true }),
        config,
        "r",
      ),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotBinding(
        binding({ binding: "b", reserved: 450, limit_micros: "4500000", enabled: false }),
        config,
        "r",
      ),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotBinding(
        binding({ binding: "b", reserved: null, limit_micros: "4500000", enabled: true }),
        config,
        "r",
      ),
    ).rejects.toMatchObject({ code: "COST_UNKNOWN" });
    await expect(
      assertGoPilotBinding(
        binding({ binding: "b", reserved: 450, limit_micros: "4500000", enabled: true }),
        config,
        "r",
      ),
    ).resolves.toBe(undefined);
  });

  it("BR-ENV-02 refuses the admission itself once E9's envelope is spent, under the Go lock", async () => {
    const row = { binding: "b", reserved: 450, limit_micros: "4500000", enabled: true };
    const binding = (counted: number) =>
      client((sql) => ({
        rows: [
          sql.includes("workflow_effect_intents")
            ? { n: counted }
            : { account_cap: config.accountCapId, ...row },
        ],
      }));
    const envelope = parseGoPilotConfig({ ...config, envelopeCalls: 3 });
    await expect(assertGoPilotBinding(binding(2).client, envelope, "r")).resolves.toBe(undefined);
    for (const counted of [3, 4]) {
      const { query, client: c } = binding(counted);
      await expect(
        assertGoPilotBinding(c, envelope, "r"),
        `BR-ENV-02 admitted at ${counted} counted calls`,
      ).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
      // Read after the Go target's lock, which every Go call's preparation takes.
      const sqls = query.mock.calls.map(([sql]) => String(sql));
      expect(sqls.findIndex((sql) => sql.includes("crewmunk-go-target"))).toBeLessThan(
        sqls.findIndex((sql) => sql.includes("workflow_effect_intents")),
      );
    }
    // Without an envelope (the Mac's disposable stacks) nothing is counted.
    const { query, client: c } = binding(99);
    await expect(assertGoPilotBinding(c, config, "r")).resolves.toBe(undefined);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("workflow_effect_intents"))).toBe(
      false,
    );
  });

  it("PI-GO-CAP-01 refuses a Pi-on-Go run whose own project cap is missing or above EUR 2.50", async () => {
    const pi = parseGoPilotConfig({ ...config, mode: PI_GO_MODE, maxRunCents: 250 });
    const binding = (projectLimit: string | null, mode: string = PI_GO_MODE) =>
      client(() => ({
        rows: [
          {
            binding: "b",
            execution_mode: mode,
            account_cap: pi.accountCapId,
            reserved: 250,
            limit_micros: "4500000",
            enabled: true,
            project_limit_micros: projectLimit,
          },
        ],
      })).client;
    for (const limit of [null, "2500001", "4500000"])
      await expect(assertGoPilotBinding(binding(limit), pi, "r")).rejects.toMatchObject({
        code: "COST_UNKNOWN",
      });
    await expect(assertGoPilotBinding(binding("2500000"), pi, "r")).resolves.toBe(undefined);
    // The E4 pilot keeps its own EUR 4.50 project cap.
    await expect(
      assertGoPilotBinding(binding("4500000", GO_PILOT_MODE), config, "r"),
    ).resolves.toBe(undefined);
  });

  it("TWO-BIND-01 applies the Pi project cap to the run's own mode, not the server's first", async () => {
    const two = parseGoPilotConfig({
      ...config,
      secondProfile: { mode: PI_GO_MODE, profileSha256: "f".repeat(64), maxRunCents: 250 },
    });
    // An E4-first server, a project cap of EUR 3.00: over the Pi bound, within the E4 one.
    const run = (mode: string) =>
      client(() => ({
        rows: [
          {
            binding: "b",
            execution_mode: mode,
            account_cap: two.accountCapId,
            reserved: 250,
            limit_micros: "4500000",
            enabled: true,
            project_limit_micros: "3000000",
          },
        ],
      }));
    const pi = run(PI_GO_MODE);
    await expect(assertGoPilotBinding(pi.client, two, "r")).rejects.toMatchObject({
      code: "COST_UNKNOWN",
    });
    // The mode is the run's, read with its binding: never the configuration's.
    expect(pi.query.mock.calls[0]?.[0]).toMatch(/run\.execution_mode/);
    await expect(assertGoPilotBinding(run(GO_PILOT_MODE).client, two, "r")).resolves.toBe(
      undefined,
    );
  });
});

describe("metered right grants", () => {
  it("lets only a holder of the metered right grant it, and anyone with access withdraw it", () => {
    expect(capabilityGrantPrerequisite("grant", "project.admit_metered_run")).toBe(
      "project.admit_metered_run",
    );
    expect(capabilityGrantPrerequisite("revoke", "project.admit_metered_run")).toBeUndefined();
    expect(capabilityGrantPrerequisite("grant", "project.admit_recipe")).toBeUndefined();
  });
});

// D65 (E9_PATH_PLAN.md §1.1): the staged API serves the Go executor beside the staging profile.
describe("staged Go bridge", () => {
  const app = {
    databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
    authSecret: "secret-de-test-exclusivement-local".repeat(2),
    apiOrigin: "http://127.0.0.1:3001",
    webOrigin: "https://crewmunk.test",
    webTransport: "tls-proxy" as const,
  };
  // Built in each test: the envelope field is part of the configuration under test.
  const bridge = () => ({
    ...stagingWorkflowPaths("/var/empty/crewmunk-bridge"),
    simulationOnly: false,
    staging: true,
    goPilot: parseGoPilotConfig({ ...config, envelopeCalls: 3 }),
    executor: pilotExecutor,
  });

  it("BR-PROFILE-01 accepts staging with the Go pilot through its executor only", async () => {
    const staged = bridge();
    const accepted = buildApp(app, undefined, staged);
    await accepted.close();
    const incompatible = "The E4 Go pilot mode is incompatible with this profile.";
    const ownExecutor = "The E4 Go pilot mode requires its own executor.";
    const effects = { targetId: "x", bindingSha256: "c".repeat(64), start: vi.fn() };
    const recipe = { protocol: RECIPE_EXECUTOR_PROTOCOL, run: vi.fn() };
    for (const [label, options, message] of [
      ["localEffects", { localEffects: effects }, incompatible],
      ["parallelWorkers", { parallelWorkers: true }, incompatible],
      // Any other executor, or the pilot executor without its mode, stays refused under staging.
      ["another executor", { executor: recipe }, ownExecutor],
      ["no pilot mode", { goPilot: undefined, simulationOnly: true }, ownExecutor],
    ] as const)
      expect(() => register({ ...staged, ...options }), `BR-PROFILE-01 ${label}`).toThrow(message);
    expect(
      () =>
        registerWorkflow(
          {} as FastifyInstance,
          {} as ApplicationServices,
          staged as Parameters<typeof registerWorkflow>[2],
          {} as LocalGallery,
        ),
      "BR-PROFILE-01 gallery",
    ).toThrow(incompatible);
  });

  it("BR-CONFIG-01 reads staging-go-pilot from the environment, refusing anything looser", async () => {
    const { stagedWorkflow } = await import("../src/staged-workflow.js");
    const dir = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-bridge-")));
    try {
      const root = join(dir, "workflow");
      const sockets = join(dir, "go-worker");
      await mkdir(sockets, { mode: 0o700 });
      const file = join(dir, "config.json");
      const write = (value: object) =>
        writeFile(file, JSON.stringify(value), { mode: 0o600 }).then(() => chmod(file, 0o600));
      const env = {
        CREWMUNK_WORKFLOW_MODE: "staging-go-pilot",
        CREWMUNK_WORKFLOW_STATE_ROOT: root,
        CREWMUNK_GO_PILOT_CONFIG: file,
        CREWMUNK_GO_PILOT_SOCKET: join(sockets, "worker.sock"),
      };
      await write({ ...config, envelopeCalls: 3 });
      const started = await stagedWorkflow(env, "tls-proxy");
      try {
        expect(started.workflow).toMatchObject({
          ...stagingWorkflowPaths(root),
          simulationOnly: false,
          staging: true,
          goPilot: { mode: "e4-go-pilot", envelopeCalls: 3 },
          executor: { protocol: GO_PILOT_EXECUTOR_PROTOCOL },
        });
        // The executor listens before the API does: the driver's end of the tunnel is ready.
        expect((await stat(env.CREWMUNK_GO_PILOT_SOCKET)).isSocket()).toBe(true);
      } finally {
        await started.close?.();
      }
      // staging-deterministic stays exactly as it was, and nothing at all stays nothing.
      expect(
        await stagedWorkflow(
          { CREWMUNK_WORKFLOW_MODE: "staging-deterministic", CREWMUNK_WORKFLOW_STATE_ROOT: root },
          "tls-proxy",
        ),
      ).toEqual({
        workflow: { ...stagingWorkflowPaths(root), simulationOnly: true, staging: true },
      });
      expect(await stagedWorkflow({}, undefined)).toEqual({ workflow: undefined });
      // null: no transport at all (an undefined argument would take the default).
      const refused = async (
        label: string,
        overrides = {},
        transport: string | null = "tls-proxy",
      ) =>
        expect(
          stagedWorkflow({ ...env, ...overrides }, transport ?? undefined),
          `BR-CONFIG-01 ${label}`,
        ).rejects.toThrow();
      await refused("without the HTTPS facade", {}, null);
      await refused("without a socket", { CREWMUNK_GO_PILOT_SOCKET: undefined });
      await refused("without a state root", { CREWMUNK_WORKFLOW_STATE_ROOT: undefined });
      await refused("in another mode", { CREWMUNK_WORKFLOW_MODE: "staging-pilot" });
      await write(config);
      await refused("without envelopeCalls");
      await write({ ...config, envelopeCalls: 3, qualifiesProfile: true });
      await refused("with qualifiesProfile");
      await write({ ...config, envelopeCalls: 3 });
      await chmod(file, 0o644);
      await refused("with a config readable by others");
      await chmod(file, 0o600);
      await chmod(sockets, 0o750);
      await refused("with a socket directory not 0700");
      await chmod(sockets, 0o700);
      // The owner check is the executor's own guard (GO_PILOT_SOCKET_DIRECTORY), unchanged.
      await refused("with a socket directory of another uid", {
        CREWMUNK_GO_PILOT_SOCKET: "/var/empty/worker.sock",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("BR-ENV-01 counts every Go call not proven unsent, under the Go target's lock", async () => {
    const host = createGoPilotEffectHost(parseGoPilotConfig({ ...config, envelopeCalls: 3 }));
    for (const [n, exhausted] of [
      [2, false],
      [3, true],
      [4, true],
    ] as const) {
      const { query, client: c } = client((sql) => ({
        rows: sql.includes("count(") ? [{ n }] : [],
      }));
      expect(await host.envelopeExhausted(c), `BR-ENV-01 ${n} counted calls`).toBe(exhausted);
      const sql = query.mock.calls.map(([text]) => text);
      // The lock comes first: no other preparation can slip between the count and the intent.
      expect(sql[0]).toContain("pg_advisory_xact_lock(hashtextextended('crewmunk-go-target',0))");
      expect(sql[1]).toMatch(/kind=\$1 AND state<>'not_sent'/);
    }
    // Without the field (the Mac's local stack) nothing is counted, nothing locked.
    const { query, client: c } = client(() => ({ rows: [] }));
    expect(await createGoPilotEffectHost(config).envelopeExhausted(c)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  // B2: a Pi project is an E9 project the input lists as one, under the listed Pi profile; the
  // pair is T1's (go-pilot.ts): another mode, another digest. Checked before any database work.
  it("BR-PROV-02 go-provision's input: Pi projects among the E9 ones, with the Pi profile; the config serves the pair", async () => {
    const { goProvision, provisionedPilotConfig } = await import("../src/go-bridge.js");
    const dir = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-provision-")));
    try {
      const inputFile = join(dir, "provision.json");
      const configFile = join(dir, "config.json");
      const other = "5b2f8e1a-7c3d-4e9f-a1b2-c3d4e5f6a7b8";
      const opencode = {
        mode: GO_PILOT_MODE,
        profileSha256: "a".repeat(64),
        model: "deepseek-v4.1-flash",
        receiptRef: "evidence/go-rq/OPENCODE_RESULT.json",
      };
      const pi = { ...opencode, mode: PI_GO_MODE, profileSha256: "c".repeat(64) };
      const input = {
        ownerEmail: "owner@solo.invalid",
        projectIds: [project, other],
        gitBaseSha: "b".repeat(40),
        envelopeCalls: 72,
        profiles: [opencode, pi],
        piProjectIds: [other],
      };
      // With no database URL, an input the schema takes stops at the next check.
      const answer = async (value: object) => {
        await writeFile(inputFile, JSON.stringify(value));
        return goProvision({ databaseUrl: undefined, inputFile, configFile }).then(
          () => "provisioned",
          (error: Error) => error.message,
        );
      };
      for (const [label, value] of [
        ["two profiles, one Pi project", input],
        ["two profiles, no Pi project", { ...input, piProjectIds: [] }],
        ["B1's input: OpenCode only", { ...input, profiles: [opencode], piProjectIds: undefined }],
      ] as const)
        expect(await answer(value), `BR-PROV-02 ${label}`).toBe(
          "CREWMUNK_DATABASE_URL is not set.",
        );
      for (const [label, value] of [
        ["a Pi project outside the E9 projects", { ...input, piProjectIds: [config.accountCapId] }],
        ["a Pi project without the Pi profile", { ...input, profiles: [opencode] }],
        [
          "a pair of one digest",
          { ...input, profiles: [opencode, { ...pi, profileSha256: "a".repeat(64) }] },
        ],
        ["a pair of one mode", { ...input, profiles: [opencode, { ...pi, mode: GO_PILOT_MODE }] }],
        ["Pi first", { ...input, profiles: [pi, opencode] }],
      ] as const)
        expect(await answer(value), `BR-PROV-02 ${label}`).toMatch(/^INPUT_INVALID: /);
      // The config: OpenCode first, the Pi profile second under the Pi project cap (EUR 2.50).
      const accountCapId = config.accountCapId;
      expect(provisionedPilotConfig(input, accountCapId), "BR-PROV-02 the pair's config").toEqual({
        mode: GO_PILOT_MODE,
        profileSha256: "a".repeat(64),
        secondProfile: { mode: PI_GO_MODE, profileSha256: "c".repeat(64), maxRunCents: 250 },
        gitBaseSha: "b".repeat(40),
        projectIds: [project, other],
        maxRunCents: 450,
        attemptTimeoutMs: 600000,
        accountCapId,
        envelopeCalls: 72,
      });
      expect(
        provisionedPilotConfig({ ...input, profiles: [opencode], piProjectIds: [] }, accountCapId),
        "BR-PROV-02 OpenCode alone",
      ).not.toHaveProperty("secondProfile");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
