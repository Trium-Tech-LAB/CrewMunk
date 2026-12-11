// Settings › Models, "Iris répond avec" (D70 lot 5): the account Iris answers through in this
// project, in plain words, chosen by the budget manager with a spending limit in euros.
import type { IrisModelResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { type Locale, t } from "../src/i18n";
import {
  type IrisModelActions,
  type IrisModelClient,
  type IrisModelState,
  IrisModelView,
  centsOf,
  initialIrisModelState,
  irisModelActions,
} from "../src/settings-iris-model";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const data = (over: Partial<IrisModelResponse> = {}): IrisModelResponse => ({
  canEdit: true,
  eligible: [
    { accountId: ACCOUNT, label: "Anthropic", provider: "anthropic", model: "Claude Haiku 5.5" },
  ],
  choice: null,
  ...over,
});
const chosen = {
  accountId: ACCOUNT,
  label: "Anthropic",
  provider: "anthropic",
  model: "Claude Haiku 5.5",
  capCents: 2000,
  countedCents: 37,
  keyReady: true,
};
const noActions = new Proxy({}, { get: () => () => {} }) as IrisModelActions;
const html = (state: Partial<IrisModelState>) =>
  renderToStaticMarkup(
    <IrisModelView state={{ ...initialIrisModelState(), ...state }} on={noActions} />,
  )
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ready = (over?: Partial<IrisModelResponse>) => ({
  load: { state: "ready" as const, data: data(over) },
});

test("IRISMODEL-01 says whether Iris answers for real, with which model, account and spending", () => {
  lang("fr");
  const none = text(html(ready()));
  expect(none).toContain(t("irisModel.simulated"));
  expect(none).toContain("Anthropic · Claude Haiku 5.5");
  expect(none).toContain(t("irisModel.use"));
  expect(none).toContain(t("irisModel.money"));
  const using = text(html(ready({ choice: chosen })));
  expect(using).toContain("Iris répond avec Claude Haiku 5.5, par le compte « Anthropic ».");
  expect(using.replace(/\s/g, " ")).toMatch(/0,37 € sur 20,00 €/);
  expect(using).toContain(t("irisModel.stop"));
  expect(using).not.toContain(t("irisModel.keyNotReady"));
  // A key this server cannot open: said plainly, Iris gives test replies meanwhile.
  expect(text(html(ready({ choice: { ...chosen, keyReady: false } })))).toContain(
    t("irisModel.keyNotReady"),
  );
});

test("IRISMODEL-02 a member only reads; a manager without an eligible account is told what to connect", () => {
  lang("fr");
  const member = html(ready({ canEdit: false, choice: chosen }));
  expect(text(member)).toContain(t("irisModel.readOnly"));
  expect(member).not.toContain("<button");
  expect(member).not.toContain("<select");
  const empty = html(ready({ eligible: [] }));
  expect(text(empty)).toContain(t("irisModel.noneEligible"));
  expect(empty).not.toContain("<button");
});

test("IRISMODEL-03 the limit is read in euros; a refusal shows the server's sentence", async () => {
  lang("fr");
  expect(centsOf("20")).toBe(2000);
  expect(centsOf(" 12,5 ")).toBe(1250);
  expect(centsOf("0,99")).toBeUndefined();
  expect(centsOf("20 €")).toBeUndefined();
  expect(centsOf("10001")).toBeUndefined();
  let state = initialIrisModelState();
  const get = () => state;
  const set = (patch: Partial<IrisModelState>) => {
    state = { ...state, ...patch };
  };
  const refusal = new ApiError(
    409,
    "COST_UNKNOWN",
    "Le budget de ce projet n’est pas encore en place.",
  );
  const client: IrisModelClient = {
    read: vi.fn(async () => data()),
    choose: vi.fn(async () => Promise.reject(refusal)),
    stop: vi.fn(async () => data()),
  };
  const onFailure = vi.fn();
  const on = irisModelActions({ client, get, set, onFailure });
  await on.read();
  expect(state.accountId).toBe(ACCOUNT);
  on.type("abc");
  await on.choose();
  expect(client.choose).not.toHaveBeenCalled();
  expect(state.notice).toBe(t("irisModel.invalidAmount"));
  on.type("15");
  await on.choose();
  expect(client.choose).toHaveBeenCalledWith(ACCOUNT, 1500);
  expect(state.notice).toBe("Le budget de ce projet n’est pas encore en place.");
  expect(onFailure).not.toHaveBeenCalled();
  // Work in flight (409 CAPACITY_BUSY): the plain "try again" sentence, not the generic one.
  client.choose = vi.fn(async () =>
    Promise.reject(new ApiError(409, "CAPACITY_BUSY", "La ressource locale est réservée.")),
  );
  await on.choose();
  expect(state.notice).toBe(t("irisModel.busy"));
  client.choose = vi.fn(async () => data({ choice: chosen }));
  await on.choose();
  expect(state.notice).toBe(t("irisModel.saved"));
  expect(state.euros).toBe("20");
  // A chosen account whose key no longer opens is not offered: the form starts on one that is.
  const OTHER = "11111111-2222-4333-8444-999999999999";
  client.read = vi.fn(async () =>
    data({
      eligible: [{ accountId: OTHER, label: "OpenAI", provider: "openai", model: "GPT-5.4 mini" }],
      choice: { ...chosen, keyReady: false },
    }),
  );
  await on.read();
  expect(state.accountId).toBe(OTHER);
});

test("IRISMODEL-04 a server that does not offer the choice shows nothing", async () => {
  let state = initialIrisModelState();
  const on = irisModelActions({
    client: {
      read: async () => Promise.reject(new ApiError(404, "NOT_FOUND", "")),
      choose: vi.fn(),
      stop: vi.fn(),
    },
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    onFailure: vi.fn(),
  });
  await on.read();
  expect(state.load).toEqual({ state: "refused" });
  expect(html({ load: state.load })).toBe("");
});
