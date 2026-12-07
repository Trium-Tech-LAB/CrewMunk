import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildProbePlan, inspectReceipt } from "./go-probe.mjs";
const executable = fileURLToPath(new URL("./go-probe.mjs", import.meta.url));
const receipt = () => ({
  httpStatus: 200,
  body: {
    model: "deepseek-v4.1-flash",
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: "function add(a, b) { return a + b; }" },
      },
    ],
    usage: {
      prompt_tokens: 50,
      completion_tokens: 15,
      total_tokens: 65,
      cost: 0,
      opencode: { billing_source: "go", list_cost: 0.00003, allowance: 0.00003 },
    },
  },
});
function cli(args = [], input = "") {
  return spawnSync(process.execPath, [executable, ...args], {
    input,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      OPENAI_API_KEY: "PUBLIC-SECRET-SENTINEL",
      OPENCODE_API_KEY: "PUBLIC-SECRET-SENTINEL",
      OPENCODE_CONFIG_CONTENT: '{"key":"PUBLIC-SECRET-SENTINEL"}',
    },
    timeout: 3000,
  });
}
test("the plan fixes Go TLS/model/text-only request and cannot grant execution from supplied flags", () => {
  const plan = buildProbePlan({ accountVerified: true, extraUsageDisabled: true });
  assert.equal(plan.mode, "OFFLINE_PREPARATION");
  assert.equal(plan.liveImplemented, false);
  assert.equal(plan.earliestExecutionDate, "2026-11-21");
  assert.equal(plan.request.url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
  assert.equal(plan.request.method, "POST");
  assert.equal(plan.request.body.model, "deepseek-v4.1-flash");
  assert.equal(plan.request.body.stream, false);
  assert.equal(plan.request.body.max_tokens, 64);
  assert.equal(plan.request.body.tools, undefined);
  assert.equal(plan.request.headers.authorization, undefined);
  assert.match(plan.request.headers["x-opencode-session"], /^[a-f0-9-]{36}$/);
  assert.ok(plan.manualReview.length >= 3);
});
test("a coherent synthetic Go receipt is only a shape check, never admission or account proof", () => {
  const result = inspectReceipt(receipt());
  assert.equal(result.status, "RECEIPT_SHAPE_OK");
  assert.equal(result.admissionGranted, false);
  assert.equal(result.observed.costUsd, 0);
  assert.equal(result.observed.completionTokens, 15);
  const explicit = receipt();
  explicit.body.usage.opencode.estimated = false;
  assert.equal(inspectReceipt(explicit).status, "RECEIPT_SHAPE_OK");
  assert.equal(JSON.stringify(result).includes("return a + b"), false);
});
test("HTTP refusal, wrong model, tool calls, truncation and arbitrary code refuse without reflecting data", () => {
  const cases = [
    (d) => {
      d.httpStatus = 401;
    },
    (d) => {
      d.body.model = "PUBLIC-SECRET-SENTINEL";
    },
    (d) => {
      d.body.choices[0].message.tool_calls = [{ function: { name: "run" } }];
    },
    (d) => {
      d.body.choices[0].finish_reason = "length";
    },
    (d) => {
      d.body.choices[0].message.content = 'process.stdout.write("PUBLIC-SECRET-SENTINEL")';
    },
    (d) => {
      d.body.choices[0].message.content = "fun ction add(a, b) { return a + b; }";
    },
    (d) => {
      d.body.usage.completion_tokens = 65;
    },
    (d) => {
      d.body.usage.total_tokens = 999;
    },
  ];
  for (const change of cases) {
    const d = receipt();
    change(d);
    const result = inspectReceipt(d);
    assert.equal(result.status, "STOP");
    assert.equal(JSON.stringify(result).includes("PUBLIC-SECRET-SENTINEL"), false);
  }
});
test("missing/ambiguous usage, balance billing, nonzero cost or estimates never become a Go pass", () => {
  for (const change of [
    (d) => {
      d.body.usage = undefined;
    },
    (d) => {
      d.body.usage.opencode.allowance = undefined;
    },
    (d) => {
      d.body.usage.opencode.billing_source = "balance";
    },
    (d) => {
      d.body.usage.cost = 0.01;
    },
    (d) => {
      d.body.usage.opencode.estimated = true;
    },
    (d) => {
      d.body.usage.opencode.estimated = "false";
    },
    (d) => {
      d.body.usage.opencode.estimated = null;
    },
    (d) => {
      d.body.usage.opencode.list_cost = Number.NaN;
    },
  ]) {
    const d = receipt();
    change(d);
    assert.equal(inspectReceipt(d).status, "STOP");
  }
});
test("default CLI is dry-run and every attempted live/config option fails without exposing environment keys", () => {
  const dry = cli();
  assert.equal(dry.status, 0);
  assert.equal(JSON.parse(dry.stdout).liveImplemented, false);
  for (const args of [
    ["--live"],
    ["--execute"],
    ["--key", "PUBLIC-SECRET-SENTINEL"],
    ["--account-verified"],
  ]) {
    const r = cli(args);
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).status, "STOP");
    assert.equal((r.stdout + r.stderr).includes("PUBLIC-SECRET-SENTINEL"), false);
  }
  assert.equal((dry.stdout + dry.stderr).includes("PUBLIC-SECRET-SENTINEL"), false);
});
test("receipt CLI bounds stdin and sanitizes invalid JSON/errors while accepting the synthetic shape", () => {
  const ok = cli(["--check-receipt"], JSON.stringify(receipt()));
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).admissionGranted, false);
  for (const input of [
    '{"PUBLIC-SECRET-SENTINEL":',
    "PUBLIC-SECRET-SENTINEL".repeat(3000),
    JSON.stringify({ httpStatus: 500, body: { error: "PUBLIC-SECRET-SENTINEL" } }),
  ]) {
    const r = cli(["--check-receipt"], input);
    assert.equal(r.status, 2);
    assert.equal((r.stdout + r.stderr).includes("PUBLIC-SECRET-SENTINEL"), false);
  }
});
