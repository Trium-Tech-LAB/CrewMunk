// The staged API's workflow profile, from its environment (VPS_DEPLOY_RUNBOOK.md). Unset: none.
// staging-deterministic: the simulated recipe, as always. staging-go-pilot (D65, E9_PATH_PLAN.md
// §1.1): the same staged profile serving the Go pilot executor, whose driver reaches the worker
// socket through the owner's SSH tunnel. A lasting database runs qualified profiles only
// (no qualifiesProfile), and E9's Go calls are counted (envelopeCalls).
import { createGoPilotExecutor } from "./workflow/go-pilot-executor.js";
import { readPilotConfig } from "./workflow/go-pilot.js";
import type { E3Options } from "./workflow/index.js";
import { stagingWorkflowPaths } from "./workflow/staging-storage.js";

export async function stagedWorkflow(
  env: Record<string, string | undefined>,
  webTransport: string | undefined,
): Promise<{ workflow: E3Options | undefined; close?: () => Promise<void> }> {
  const { CREWMUNK_WORKFLOW_MODE: mode, CREWMUNK_WORKFLOW_STATE_ROOT: root } = env;
  if (mode === undefined && root === undefined) return { workflow: undefined };
  if (!root || webTransport !== "tls-proxy") throw new Error();
  const staged = stagingWorkflowPaths(root);
  if (mode === "staging-deterministic")
    return { workflow: { ...staged, simulationOnly: true, staging: true } };
  if (mode !== "staging-go-pilot") throw new Error();
  const goPilot = await readPilotConfig(env.CREWMUNK_GO_PILOT_CONFIG);
  const socketPath = env.CREWMUNK_GO_PILOT_SOCKET;
  if (goPilot.qualifiesProfile || goPilot.envelopeCalls === undefined || !socketPath)
    throw new Error();
  const executor = createGoPilotExecutor({ socketPath });
  // Before HTTP, so the driver's end is ready first; a socket a crashed start left is replaced.
  await executor.listen();
  return {
    workflow: { ...staged, simulationOnly: false, staging: true, goPilot, executor },
    close: () => executor.close(),
  };
}
