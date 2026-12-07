import type { ProjectPhase } from "@crewmunk/contracts";
import { t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import "./people-access.css";

const phases = ["mvp", "production"] as const;

/** The project phase beside its name (DIRECTION §11c): a tag, not a control; nothing if unknown. */
export function PhaseTag({ phase }: { phase: ProjectPhase | undefined }) {
  if (!phase) return null;
  return (
    <span className="phase-tag" data-phase={phase}>
      <span className="sr-only">{t("phase.tag")}</span>
      <IrisIcon name={phase} />
      {t(`phase.${phase}`)}
    </span>
  );
}

/**
 * Settings › Phase (D33): two choice cards as one radio group. The server stores the phase and
 * audits it; it applies to new plans only and selects no profile yet, and the cards say so rather
 * than promising an effort or a model.
 */
export function PhaseSettings({
  phase,
  canManage,
  busy,
  onChange,
}: {
  phase: ProjectPhase;
  canManage: boolean;
  busy: boolean;
  onChange: (phase: ProjectPhase) => void;
}) {
  return (
    // The Settings layer heads this section (and names its region), so this is not one itself.
    <div className="work-section phase">
      {/* A native radio group: the fieldset is named by its legend. */}
      <fieldset className="phase-set">
        <legend className="switch-title">{t("phase.setting")}</legend>
        <div className="phase-cards">
          {phases.map((value) => (
            <label className="phase-card" data-phase={value} key={value}>
              <span className="phase-name">
                <input
                  type="radio"
                  name="project-phase"
                  value={value}
                  checked={phase === value}
                  disabled={!canManage || busy}
                  aria-describedby={`phase-${value}-hint`}
                  onChange={() => onChange(value)}
                />
                <IrisIcon name={value} />
                {t(`phase.${value}`)}
              </span>
              <span className="hint" id={`phase-${value}-hint`}>
                {t(`phase.${value}Hint`)} {t("phase.rules")}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <p className="hint">{t("phase.newPlansOnly")}</p>
      <p className="hint">{t("phase.effort")}</p>
      {!canManage && <p className="hint">{t("phase.managersOnly")}</p>}
    </div>
  );
}
