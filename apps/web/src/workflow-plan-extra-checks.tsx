import {
  type E3ExtraCheckDto,
  type E3ExtraCheckFamily,
  E3ExtraCheckFamilySchema,
  E3ExtraCheckReasonSchema,
  type E3ExtraChecks,
  E3ExtraChecksLimits,
  type E3PlanPayload,
  type E3PlanTestSettings,
  type ProjectTestSettings,
} from "@crewmunk/contracts";
import { useId } from "react";
import { fmt, t } from "./i18n";

type E3Task = E3PlanPayload["tasks"][number];

// E10 lot 3 (PROJECT_MEMORY_PLAN.md §3, box 2): what an approved plan lets the agent add on its
// own to a task's acceptance once the project runs « Ajouter et exécuter les tests ». The plan's
// writer sets it per task; the approver reads it with the project's test setting the plan records.

/** The project's test setting, read when a task's section opens. */
export type TestSettingsState = ProjectTestSettings | "closed" | "loading" | "failed";

export const defaultExtraChecks: E3ExtraChecks = {
  families: ["unit"],
  maxChecks: 3,
  maxMinutes: 15,
  maxCostEur: null,
};

const settingsLabel = ({ mode, revision }: E3PlanTestSettings) =>
  t("extraChecks.setting", { mode: t(`settings.mode.${mode}`), revision });

const profileLabel = (harness: E3Task["harness"]) =>
  harness ? t(`harness.${harness}`) : t("extraChecks.defaultProfile");

/** One line the approver reads: what may be added, how much, on what, with which profile. */
export function extraChecksText(value: E3ExtraChecks, harness: E3Task["harness"]) {
  return t("extraChecks.line", {
    families: fmt.list(value.families.map((family) => t(`extraChecks.family.${family}`))),
    checks: value.maxChecks,
    minutes: value.maxMinutes,
    cost:
      value.maxCostEur === null
        ? t("extraChecks.unknownCost")
        : t("extraChecks.cost", { amount: fmt.eur(value.maxCostEur) }),
    profile: profileLabel(harness),
  });
}

export function ExtraChecksSummary({ task }: { task: E3Task }) {
  if (!task.extraChecks) return null;
  return (
    <p className="hint plan-extra-checks">{extraChecksText(task.extraChecks, task.harness)}</p>
  );
}

/** The setting the plan was written under, for the plan's facts. */
export function testSettingsFact(settings: E3PlanTestSettings | undefined) {
  return settings ? [{ term: t("extraChecks.settingTerm"), value: settingsLabel(settings) }] : [];
}

export function TestSettingsNote({ settings }: { settings: E3PlanTestSettings | undefined }) {
  if (!settings) return null;
  return (
    <p className="hint">{t("extraChecks.settingNote", { setting: settingsLabel(settings) })}</p>
  );
}

const integer = (input: HTMLInputElement) =>
  input.value === "" ? Number.NaN : Math.trunc(input.valueAsNumber);

export function ExtraChecksField({
  number,
  task,
  settings,
  onOpen,
  onChange,
}: {
  number: number;
  task: E3Task;
  settings: TestSettingsState;
  /** Reads the project's setting each time the section opens. */
  onOpen: () => void;
  onChange: (next: E3ExtraChecks | undefined) => void;
}) {
  const field = useId();
  const value = task.extraChecks;
  const loaded = typeof settings === "object" ? settings : undefined;
  const change = (patch: Partial<E3ExtraChecks>) => value && onChange({ ...value, ...patch });
  const toggleFamily = (family: E3ExtraCheckFamily, on: boolean) =>
    value &&
    change({
      // In the contract's order, so the same choice always reads (and hashes) the same.
      families: E3ExtraCheckFamilySchema.options.filter((x) =>
        x === family ? on : value.families.includes(x),
      ),
    });
  return (
    <details
      className="plan-extra-checks"
      onToggle={(event) => {
        // Read on each opening: another manager may have changed the setting meanwhile.
        if (event.currentTarget.open && settings !== "loading") onOpen();
      }}
    >
      <summary>{t(value ? "extraChecks.summaryOn" : "extraChecks.summaryOff", { number })}</summary>
      {settings === "loading" || settings === "closed" ? (
        <p className="hint">{t("extraChecks.loading")}</p>
      ) : settings === "failed" ? (
        <button type="button" className="button secondary" onClick={onOpen}>
          {t("extraChecks.retry")}
        </button>
      ) : (
        <p className="hint">
          {t(`extraChecks.mode.${settings.mode}`, { mode: t(`settings.mode.${settings.mode}`) })}
        </p>
      )}
      <label className="check-row">
        <input
          type="checkbox"
          checked={!!value}
          disabled={!loaded && !value}
          onChange={(event) => onChange(event.target.checked ? defaultExtraChecks : undefined)}
        />
        {t("extraChecks.allow", { number })}
      </label>
      {value && (
        <div className="stack">
          <fieldset className="workflow-options">
            <legend>{t("extraChecks.families", { number })}</legend>
            {E3ExtraCheckFamilySchema.options.map((family) => {
              const checked = value.families.includes(family);
              return (
                <label className="check-row" key={family}>
                  <input
                    type="checkbox"
                    checked={checked}
                    // At least one family: the last one checked stays.
                    disabled={checked && value.families.length === 1}
                    onChange={(event) => toggleFamily(family, event.target.checked)}
                  />
                  {t(`extraChecks.family.${family}`)}
                </label>
              );
            })}
          </fieldset>
          <label className="field">
            {t("extraChecks.maxChecks", { number })}
            <input
              type="number"
              required
              min={1}
              max={E3ExtraChecksLimits.checks}
              step={1}
              value={Number.isNaN(value.maxChecks) ? "" : value.maxChecks}
              onChange={(event) => change({ maxChecks: integer(event.currentTarget) })}
            />
          </label>
          <label className="field">
            {t("extraChecks.maxMinutes", { number })}
            <input
              type="number"
              required
              min={1}
              max={E3ExtraChecksLimits.minutes}
              step={1}
              value={Number.isNaN(value.maxMinutes) ? "" : value.maxMinutes}
              onChange={(event) => change({ maxMinutes: integer(event.currentTarget) })}
            />
          </label>
          <label className="field">
            {t("extraChecks.maxCost", { number })}
            <input
              type="number"
              min="0"
              max="21474836.47"
              step="0.01"
              placeholder={t("extraChecks.costPlaceholder")}
              aria-describedby={`${field}-cost`}
              value={value.maxCostEur ?? ""}
              onChange={({ currentTarget }) =>
                change({
                  maxCostEur: currentTarget.value === "" ? null : currentTarget.valueAsNumber,
                })
              }
            />
          </label>
          <p className="hint" id={`${field}-cost`}>
            {t("extraChecks.costHint")}
          </p>
          <p className="hint">{t("extraChecks.target", { profile: profileLabel(task.harness) })}</p>
        </div>
      )}
    </details>
  );
}

// A reason this page does not know yet (a newer server) reads as the generic one.
const reasonLabel = (reason: string | null) => {
  const known = E3ExtraCheckReasonSchema.safeParse(reason);
  return t(`suggestedChecks.reason.${known.success ? known.data : "UNAVAILABLE"}`);
};

/**
 * E10 lot 4: the checks a task run's agent suggested for its candidate, each decided once. An
 * admitted one shows its run; one left to the team says why in plain words, and how to run it:
 * a new plan version, approved as usual.
 */
export function SuggestedChecks({
  checks,
  plan,
}: {
  checks: readonly E3ExtraCheckDto[] | undefined;
  plan: { revision: number; payload: E3PlanPayload } | null | undefined;
}) {
  if (!checks?.length) return null;
  const titleOf = (check: E3ExtraCheckDto) =>
    (check.planRevision === plan?.revision &&
      plan.payload.tasks.find((task) => task.key === check.taskKey)?.title) ||
    check.taskKey;
  // A cancelled request, or one at its run limit, gains nothing from a new plan version: the hint
  // is for the others only.
  const amendable = checks.some(
    (check) =>
      check.decision === "proposed" &&
      check.reason !== "REQUEST_CANCELLED" &&
      check.reason !== "LIMIT_EXCEEDED",
  );
  return (
    <section className="plan-retained-recette" aria-label={t("suggestedChecks.title")}>
      <h5>{t("suggestedChecks.title")}</h5>
      <ul className="plan-references-list">
        {checks.map((check) => (
          <li key={check.id}>
            <strong>{titleOf(check)}</strong> · {check.title}{" "}
            <span className="hint">({t(`extraChecks.family.${check.family}`)})</span>
            <br />
            <span className="workflow-state">
              {check.decision === "pending"
                ? t("suggestedChecks.pending")
                : check.decision === "proposed"
                  ? t("suggestedChecks.proposed", { reason: reasonLabel(check.reason) })
                  : t("suggestedChecks.admitted", {
                      state: t(`suggestedChecks.run.${check.run?.state ?? "queued"}`),
                    })}
              {check.run?.test &&
                ` · ${
                  check.run.test.exitCode === 0
                    ? t("suggestedChecks.testPassed")
                    : t("suggestedChecks.testFailed")
                }`}
            </span>
          </li>
        ))}
      </ul>
      {amendable && <p className="hint">{t("suggestedChecks.howTo")}</p>}
    </section>
  );
}
