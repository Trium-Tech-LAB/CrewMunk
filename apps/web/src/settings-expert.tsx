import { useState } from "react";
import { t } from "./i18n";
import { chooseExpertMulti, savedExpertMulti } from "./preferences";
import "./settings-expert.css";

/** D37 "Formal approval roles": the project's value from the server, changed by managers only. */
export type FormalRolesSwitch = {
  on: boolean;
  canManage: boolean;
  busy: boolean;
  onChange: (next: boolean) => void;
};

/** A real switch: Space and Enter toggle it, and the state is a word as well as a position. */
export function Switch({
  id,
  on,
  disabled,
  onToggle,
}: {
  id: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-hint`}
      className="switch"
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-knob" />
      </span>
      <span className="switch-word">{on ? t("expert.on") : t("expert.off")}</span>
    </button>
  );
}

/**
 * Settings › Expert (DIRECTION §4.4, D32 addendum): a per-person switch kept on this device, and the
 * project-wide formal roles switch when the server reports it. Turning several conversations off
 * deletes and merges nothing; Chat just stops listing the other conversations.
 */
export function ExpertSettings({
  userId,
  formal,
}: { userId?: string; formal?: FormalRolesSwitch }) {
  const [on, setOn] = useState(() => savedExpertMulti(userId));
  return (
    // The Settings layer heads this section (and names its region), so this is not one itself.
    <div className="work-section expert">
      <div className="switch-row">
        <div>
          <p className="switch-title" id="expert-multi-title">
            {t("expert.multiTitle")}
          </p>
          <p className="hint" id="expert-multi-hint">
            {t("expert.multiHint")}
          </p>
        </div>
        <Switch
          id="expert-multi"
          on={on}
          onToggle={() => {
            chooseExpertMulti(!on, userId);
            setOn(!on);
          }}
        />
      </div>
      {formal && (
        <div className="switch-row">
          <div>
            <p className="switch-title" id="expert-formal-title">
              {t("expert.formalTitle")}
            </p>
            <p className="hint" id="expert-formal-hint">
              {t("expert.formalHint")}
              {!formal.canManage && ` ${t("expert.formalManagers")}`}
            </p>
          </div>
          <Switch
            id="expert-formal"
            on={formal.on}
            disabled={!formal.canManage || formal.busy}
            onToggle={() => formal.onChange(!formal.on)}
          />
        </div>
      )}
    </div>
  );
}
