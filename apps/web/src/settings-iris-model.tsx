import {
  E3ErrorResponseSchema,
  type IrisModelResponse,
  IrisModelResponseSchema,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { t } from "./i18n";

// Settings › Models, "Iris répond avec" (D70 lot 5): in this project, Iris answers through one of
// the organisation's connected accounts, with the provider's recommended model and its built-in
// price (owner choice 2026-12-11), up to that account's own spending limit. The budget manager
// picks the account and the limit in euros; everyone else reads which one Iris uses.

export type IrisModelLoad =
  | { state: "loading" }
  | { state: "refused" }
  | { state: "unavailable" }
  | { state: "ready"; data: IrisModelResponse };
export type IrisModelState = {
  load: IrisModelLoad;
  /** The account picked in the form and the limit typed, in euros. */
  accountId: string;
  euros: string;
  notice: string;
  busy: boolean;
};
export type IrisModelClient = {
  read(): Promise<IrisModelResponse>;
  choose(accountId: string, capCents: number): Promise<IrisModelResponse>;
  stop(): Promise<IrisModelResponse>;
};
// What a manager is offered first: EUR 20 for the account, a few thousand messages at most.
export const DEFAULT_IRIS_EUROS = "20";

export const initialIrisModelState = (): IrisModelState => ({
  load: { state: "loading" },
  accountId: "",
  euros: DEFAULT_IRIS_EUROS,
  notice: "",
  busy: false,
});

/** Whole cents from what was typed ("20", "12,50"), or undefined when it is not an amount. */
export function centsOf(euros: string): number | undefined {
  const match = /^\s*(\d{1,5})(?:[.,](\d{1,2}))?\s*$/.exec(euros);
  if (!match) return undefined;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents >= 100 && cents <= 1_000_000 ? cents : undefined;
}
const euros = (cents: number) =>
  new Intl.NumberFormat(document.documentElement.lang === "en" ? "en" : "fr", {
    style: "currency",
    currency: "EUR",
  }).format(cents / 100);

function noticeOf(cause: unknown) {
  if (cause instanceof ApiError && cause.code === "CAPACITY_BUSY") return t("irisModel.busy");
  if (cause instanceof ApiError && cause.status === 409 && cause.message) return cause.message;
  return t("irisModel.failed");
}

export function irisModelActions({
  client,
  get,
  set,
  onFailure,
}: {
  client: IrisModelClient;
  get: () => IrisModelState;
  set: (patch: Partial<IrisModelState>) => void;
  onFailure: (cause: unknown) => void;
}) {
  const ready = (data: IrisModelResponse) =>
    set({
      load: { state: "ready", data },
      // The chosen account only while it is still offered (its key opens here); else the first
      // offered one, so the list shows and sends the same account.
      accountId:
        data.eligible.find((a) => a.accountId === data.choice?.accountId)?.accountId ??
        data.eligible[0]?.accountId ??
        "",
      euros: data.choice ? String(data.choice.capCents / 100) : get().euros,
      busy: false,
    });
  const run = async (work: () => Promise<IrisModelResponse>, done: string) => {
    if (get().busy) return;
    set({ busy: true, notice: "" });
    try {
      ready(await work());
      set({ notice: done });
    } catch (cause) {
      set({ busy: false, notice: noticeOf(cause) });
      if (!(cause instanceof ApiError)) onFailure(cause);
    }
  };
  return {
    async read() {
      try {
        ready(await client.read());
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404))
          set({ load: { state: "refused" } });
        else set({ load: { state: "unavailable" } });
      }
    },
    pick: (accountId: string) => set({ accountId }),
    type: (value: string) => set({ euros: value }),
    async choose() {
      const cents = centsOf(get().euros);
      if (cents === undefined) return set({ notice: t("irisModel.invalidAmount") });
      if (!get().accountId) return;
      await run(() => client.choose(get().accountId, cents), t("irisModel.saved"));
    },
    stop: () => run(() => client.stop(), t("irisModel.stopped")),
  };
}
export type IrisModelActions = ReturnType<typeof irisModelActions>;

export function IrisModelView({ state, on }: { state: IrisModelState; on: IrisModelActions }) {
  const { load } = state;
  if (load.state === "loading") return <output className="hint">{t("irisModel.loading")}</output>;
  if (load.state !== "ready") return null;
  const { canEdit, eligible, choice } = load.data;
  return (
    <section className="work-section stack" aria-labelledby="iris-model-title">
      <h3 id="iris-model-title">{t("irisModel.title")}</h3>
      {choice ? (
        <p>
          {t("irisModel.using", { model: choice.model, account: choice.label })}{" "}
          {t("irisModel.spent", {
            counted: euros(choice.countedCents),
            cap: euros(choice.capCents),
          })}
          {!choice.keyReady && (
            <>
              {" "}
              <strong>{t("irisModel.keyNotReady")}</strong>
            </>
          )}
        </p>
      ) : (
        <p>{t("irisModel.simulated")}</p>
      )}
      {!canEdit ? (
        <p className="hint">{t("irisModel.readOnly")}</p>
      ) : eligible.length === 0 ? (
        <p className="hint">{t("irisModel.noneEligible")}</p>
      ) : (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void on.choose();
          }}
        >
          <label>
            {t("irisModel.field.account")}
            <select
              value={state.accountId}
              onChange={(event) => on.pick(event.currentTarget.value)}
              disabled={state.busy}
            >
              {eligible.map((option) => (
                <option key={option.accountId} value={option.accountId}>
                  {`${option.label} · ${option.model}`}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("irisModel.field.cap")}
            <input
              inputMode="decimal"
              value={state.euros}
              maxLength={9}
              onChange={(event) => on.type(event.currentTarget.value)}
              disabled={state.busy}
            />
          </label>
          <div className="row">
            <button type="submit" disabled={state.busy}>
              {choice ? t("irisModel.change") : t("irisModel.use")}
            </button>
            {choice && (
              <button type="button" onClick={() => void on.stop()} disabled={state.busy}>
                {t("irisModel.stop")}
              </button>
            )}
          </div>
        </form>
      )}
      <output className="hint">{state.notice}</output>
      <p className="hint">{t("irisModel.money")}</p>
    </section>
  );
}

function irisModelClient(projectId: string, signal: AbortSignal): IrisModelClient {
  const url = `/api/e3/projects/${encodeURIComponent(projectId)}/iris-model`;
  const call = (method = "GET", body?: unknown) =>
    requestJson(url, IrisModelResponseSchema, signal, method, body, E3ErrorResponseSchema);
  return {
    read: () => call(),
    choose: (accountId, capCents) => call("PUT", { accountId, capCents }),
    stop: () => call("DELETE"),
  };
}

/** Read again whenever `accounts` changes (an account added, removed or its key entered again). */
export function IrisModelSettings({
  projectId,
  accounts,
  onFailure,
}: {
  projectId: string;
  accounts: string;
  onFailure: (cause: unknown) => void;
}) {
  const [state, setState] = useState<IrisModelState>(initialIrisModelState);
  const current = useRef(state);
  const [on, setOn] = useState<IrisModelActions>();
  useEffect(() => {
    void accounts;
    const controller = new AbortController();
    current.current = initialIrisModelState();
    setState(current.current);
    const actions = irisModelActions({
      client: irisModelClient(projectId, controller.signal),
      get: () => current.current,
      set: (patch) => {
        current.current = { ...current.current, ...patch };
        setState(current.current);
      },
      onFailure,
    });
    setOn(actions);
    void actions.read();
    return () => controller.abort();
  }, [projectId, accounts, onFailure]);
  return on ? <IrisModelView state={state} on={on} /> : null;
}
