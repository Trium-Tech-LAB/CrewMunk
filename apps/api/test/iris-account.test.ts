// D70 lot 5: the account route Iris answers through, its hold and the check that a follow-up call
// (summary, learning) still goes where the reply went.

import { IRIS_MODELS } from "@crewmunk/contracts";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_MAX_HOLD_CENTS,
  type IrisRoute,
  accountHoldCents,
  callAccount,
  priceCents,
  sameRoute,
} from "../src/iris-account.js";

const account = (over: Partial<IrisRoute & { via: "account" }> = {}): IrisRoute => ({
  via: "account",
  accountId: "11111111-2222-4333-8444-555555555555",
  organizationId: "11111111-2222-4333-8444-666666666666",
  provider: "anthropic",
  storedBaseUrl: null,
  api: "anthropic",
  model: "claude-haiku-5-5",
  price: { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 },
  holdCents: 11,
  ciphertext: "x",
  keyId: "k",
  ...over,
});
const host = { via: "host", config: {} } as unknown as IrisRoute;

describe("D70 lot 5, account route", () => {
  it("MC-IRIS-U01 a follow-up call goes only where the reply went, while it is still the choice", () => {
    expect(sameRoute(account(), account())).toBe(true);
    expect(sameRoute(host, host)).toBe(true);
    // Stopped, deleted, or another account or model chosen meanwhile: no follow-up call.
    expect(sameRoute(null, account())).toBe(false);
    expect(
      sameRoute(account({ accountId: "11111111-2222-4333-8444-777777777777" }), account()),
    ).toBe(false);
    expect(sameRoute(account({ model: "other" }), account())).toBe(false);
    expect(sameRoute(host, account())).toBe(false);
    expect(sameRoute(account(), host)).toBe(false);
  });

  it("MC-IRIS-U02 prices round up to the cent; every built-in hold stays under the bound", () => {
    expect(
      priceCents({ inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 }, 1, 0),
    ).toBe(1);
    expect(
      priceCents(
        { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000 },
        40_000,
        300,
      ),
    ).toBe(5);
    for (const model of Object.values(IRIS_MODELS))
      expect(accountHoldCents(model)).toBeLessThanOrEqual(ACCOUNT_MAX_HOLD_CENTS);
  });

  it("MC-IRIS-U03 a body asking for more than the hold's completion bound is never sent", async () => {
    const secrets = { open: () => "sk-test", keyId: "k" } as never;
    let sent = false;
    const fetchImpl = (async () => {
      sent = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const body = { model: "m", messages: [{ role: "user", content: "x" }], max_tokens: 4096 };
    expect(await callAccount(account(), secrets, body, fetchImpl)).toEqual({ sent: false });
    expect(sent).toBe(false);
  });
});
