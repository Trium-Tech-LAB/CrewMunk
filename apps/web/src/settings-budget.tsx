import { E3DefaultCapResponseSchema, E3ErrorResponseSchema } from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { fmt, t } from "./i18n";
import type { SettingsPane } from "./settings-layer";

// Settings › Budget (D41 point 2, owner's « 2 - oui »): the organisation's spending cap, which
// counts everything ever spent or held against it, so no period is said. The server decides who
// may change it (`canEdit`) and whether the cap in force follows (in solo it does); this screen
// shows what it answers.

export type BudgetCap = ReturnType<typeof E3DefaultCapResponseSchema.parse>;
export type BudgetLoad =
  | { state: "loading" }
  /** 403 or 404: not this person's to see here. */
  | { state: "refused" }
  | { state: "unavailable" }
  | { state: "ready"; cap: BudgetCap };
export type BudgetState = { load: BudgetLoad; draft: string; notice: string };
export type BudgetClient = {
  read(): Promise<BudgetCap>;
  save(cents: number): Promise<BudgetCap>;
};

export function budgetClient(projectId: string, signal: AbortSignal): BudgetClient {
  const url = `/api/e3/projects/${encodeURIComponent(projectId)}/organization-default-cap`;
  const call = (method: string, body?: unknown) =>
    requestJson(url, E3DefaultCapResponseSchema, signal, method, body, E3ErrorResponseSchema);
  return { read: () => call("GET"), save: (defaultCapCents) => call("PUT", { defaultCapCents }) };
}

/** Euros as typed ("250", "250,5", "250.50") in whole cents, or null when it is no amount. */
export function centsOf(typed: string) {
  const match = /^\s*(\d{1,7})(?:[.,](\d{1,2}))?\s*$/.exec(typed);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : null;
}
const amount = (cents: number) => (cents % 100 ? fmt.eurCents(cents) : fmt.eur(cents / 100));
const typedAmount = (cents: number) =>
  cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100);

/** The sentence a refused change leaves. */
export function budgetNotice(cause: unknown) {
  const code = cause instanceof ApiError ? cause.code : undefined;
  if (code === "CAP_BELOW_COMMITTED") return t("budget.belowCommitted");
  if (code === "CAPACITY_BUSY") return t("budget.busy");
  if (code === "FORBIDDEN") return t("budget.readOnly");
  if (code === "VALIDATION_ERROR") return t("budget.invalid");
  return cause instanceof ApiError ? cause.message : t("error.UNAVAILABLE");
}

/**
 * What the cap in force adds to the sentence, when it is not the setting. A lower one waits on a
 * team's operator; on your own, saving the amount again raises it (the server does, in solo). One
 * switched off, or taken by no binding, applies no amount: admission refuses all paid work.
 */
function inForce(
  { defaultCapCents, organizationCapCents: live, organizationCapState }: BudgetCap,
  solo: boolean,
) {
  if (live === null) return t("budget.notYet");
  if (organizationCapState !== "in_force") return t("budget.off");
  if (live < defaultCapCents)
    return t(solo ? "budget.soloPending" : "budget.pending", { amount: amount(live) });
  if (live > defaultCapCents) return t("budget.inForce", { amount: amount(live) });
  return "";
}

/** The cap in force for Details: its cents, or none and why. */
function capDetail({ organizationCapCents: cents, organizationCapState: state }: BudgetCap) {
  if (cents === null) return t("budget.detail.none");
  if (state === "in_force") return String(cents);
  return t(state === "disabled" ? "budget.detail.disabled" : "budget.detail.unbound", {
    cents: String(cents),
  });
}

export function BudgetView({
  load,
  draft,
  notice,
  solo = false,
  onType,
  onSave,
}: BudgetState & { solo?: boolean; onType: (text: string) => void; onSave: () => void }) {
  if (load.state === "loading") return <output className="hint">{t("budget.loading")}</output>;
  if (load.state === "refused") return <p className="hint">{t("budget.refused")}</p>;
  if (load.state === "unavailable")
    return (
      <p role="alert" className="error">
        {t("budget.unavailable")}
      </p>
    );
  const { cap } = load;
  const extra = inForce(cap, solo);
  return (
    // The Settings layer heads this section (and names its region), so this is not one itself.
    <div className="work-section stack">
      <p>
        {t("budget.sentence", { amount: amount(cap.defaultCapCents) })}
        {extra && ` ${extra}`}
      </p>
      {cap.canEdit ? (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            onSave();
          }}
        >
          <label className="field">
            {t("budget.field")}
            <input
              type="text"
              id="budget-field"
              inputMode="decimal"
              autoComplete="off"
              aria-describedby="budget-notice"
              value={draft}
              onChange={(event) => onType(event.currentTarget.value)}
            />
          </label>
          <div className="actions">
            <button type="submit" className="button primary">
              {t("budget.save")}
            </button>
          </div>
          <output className="hint" id="budget-notice">
            {notice}
          </output>
        </form>
      ) : (
        <p className="hint">{t("budget.readOnly")}</p>
      )}
      <details>
        <summary>{t("budget.details")}</summary>
        <dl>
          <dt>{t("budget.detail.setting")}</dt>
          <dd>{String(cap.defaultCapCents)}</dd>
          <dt>{t("budget.detail.inForce")}</dt>
          <dd>{capDetail(cap)}</dd>
          <dt>{t("budget.detail.right")}</dt>
          <dd>
            <code>{t("budget.detail.rightName")}</code>
          </dd>
        </dl>
        <p className="hint">{t("budget.detail.raise")}</p>
      </details>
    </div>
  );
}

/**
 * What the screen does, apart from React: read the cap, then send a change and show the server's
 * answer. A refusal says why and reads the cap again; the typed amount stays to be corrected.
 */
export function budgetActions({
  client,
  signal,
  get,
  set,
  onFailure,
}: {
  client: BudgetClient;
  signal: AbortSignal;
  get: () => BudgetState;
  set: (patch: Partial<BudgetState>) => void;
  /** A lost session leaves, as on every project screen. */
  onFailure: (cause: unknown) => void;
}) {
  let working = false;
  async function read() {
    try {
      const cap = await client.read();
      set({
        load: { state: "ready", cap },
        ...(!get().draft && { draft: typedAmount(cap.defaultCapCents) }),
      });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      const refused = cause instanceof ApiError && [403, 404].includes(cause.status);
      set({ load: { state: refused ? "refused" : "unavailable" } });
    }
  }
  return {
    read,
    type: (draft: string) => set({ draft }),
    // One change at a time; a second Save while one is sent is ignored.
    async save() {
      const cents = centsOf(get().draft);
      if (cents === null) return set({ notice: t("budget.invalid") });
      if (working) return;
      working = true;
      set({ notice: t("budget.saving") });
      try {
        set({ load: { state: "ready", cap: await client.save(cents) }, notice: t("budget.saved") });
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
        set({ notice: budgetNotice(cause) });
        await read();
      } finally {
        working = false;
      }
    },
  };
}

/** Settings › Budget for the project's organisation: the actions above, shown by BudgetView. */
export function BudgetSettings({
  projectId,
  onFailure,
  solo,
}: {
  projectId: string;
  onFailure: (cause: unknown) => void;
  solo: boolean;
}) {
  const [state, setState] = useState<BudgetState>({
    load: { state: "loading" },
    draft: "",
    notice: "",
  });
  const current = useRef(state);
  const [on, setOn] = useState<ReturnType<typeof budgetActions>>();
  useEffect(() => {
    const controller = new AbortController();
    current.current = { load: { state: "loading" }, draft: "", notice: "" };
    const actions = budgetActions({
      client: budgetClient(projectId, controller.signal),
      signal: controller.signal,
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
  }, [projectId, onFailure]);
  return (
    <BudgetView
      {...state}
      solo={solo}
      onType={(text) => on?.type(text)}
      onSave={() => void on?.save()}
    />
  );
}

/** The section for the Settings layer's project group. */
export const budgetPane = (
  projectId: string,
  onFailure: (cause: unknown) => void,
  solo: boolean,
): SettingsPane => ({
  id: "budget",
  icon: "usage",
  label: t("budget.title"),
  lede: t("budget.lede"),
  content: <BudgetSettings projectId={projectId} onFailure={onFailure} solo={solo} />,
});
