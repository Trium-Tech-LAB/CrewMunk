// Cost and allowance are distinct fields in the OpenCode Chat Completions usage contract.
export const GO_MODEL = "deepseek-v4.1-flash";
export const GO_RELAY_LIMITS = Object.freeze({ prompt: 32768, completion: 512 });
export const GO_PROBE_LIMITS = Object.freeze({ prompt: 4096, completion: 64 });

const count = (value, maximum) => Number.isSafeInteger(value) && value >= 1 && value <= maximum;
const amount = (value) => Number.isFinite(value) && value >= 0;

export function validIncludedGoUsage(usage, limits = GO_RELAY_LIMITS) {
  return (
    usage !== null &&
    typeof usage === "object" &&
    !Array.isArray(usage) &&
    Object.keys(usage).length === 7 &&
    usage.model === GO_MODEL &&
    count(usage.promptTokens, limits.prompt) &&
    count(usage.completionTokens, limits.completion) &&
    usage.costUsd === 0 &&
    amount(usage.listCostUsd) &&
    amount(usage.allowanceUsd) &&
    ["go", "go-plus"].includes(usage.billingSource)
  );
}

export function inspectIncludedGoUsage(usage, limits) {
  if (
    !count(usage?.prompt_tokens, limits.prompt) ||
    !count(usage?.completion_tokens, limits.completion) ||
    usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens
  )
    return { reason: "USAGE_AMBIGUOUS" };
  const openCode = usage.opencode;
  const observed = {
    model: GO_MODEL,
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    costUsd: usage.cost,
    listCostUsd: openCode?.list_cost,
    allowanceUsd: openCode?.allowance,
    billingSource: openCode?.billing_source,
  };
  return validIncludedGoUsage(observed, limits) &&
    (!Object.hasOwn(openCode, "estimated") || openCode.estimated === false)
    ? { observed }
    : { reason: "BILLING_UNCONFIRMED" };
}
