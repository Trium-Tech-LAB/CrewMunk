import { Check } from "lucide-react";
import { useState } from "react";
import { t } from "./i18n";
import { type Theme, accentIds, chooseAccent, currentAccent } from "./preferences";

const themes = ["system", "light", "dark"] as const;

/** A tiny window drawn in CSS: top bar, rail, and a card with two lines and an accent pill. */
function Mini({ tone }: { tone: "light" | "dark" }) {
  return (
    <span className={`mini ${tone}`}>
      <span className="mini-bar" />
      <span className="mini-rail">
        <i />
        <i />
        <i />
      </span>
      <span className="mini-card">
        <span className="mini-line" />
        <span className="mini-line short" />
        <span className="mini-pill" />
      </span>
    </span>
  );
}

/** Theme as three preview tiles (owner, 2026-11-28); Light and Dark always show their palette. */
function ThemeSetting({ theme, onTheme }: { theme: Theme; onTheme: (theme: Theme) => void }) {
  return (
    <fieldset className="appearance-setting" role="radiogroup" aria-labelledby="theme-label">
      <legend id="theme-label" className="label">
        {t("appearance.theme")}
      </legend>
      <div className="theme-tiles">
        {themes.map((id) => (
          <label key={id} className="theme-option">
            <input
              type="radio"
              name="theme"
              value={id}
              checked={theme === id}
              onChange={() => onTheme(id)}
            />
            <span className="theme-tile" data-preview={id} aria-hidden="true">
              {id === "system" ? (
                <>
                  <Mini tone="light" />
                  <Mini tone="dark" />
                </>
              ) : (
                <Mini tone={id} />
              )}
            </span>
            <span className="theme-name">
              {theme === id && <Check className="iris-icon" />}
              {t(`appearance.theme.${id}`)}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The accent colour, per person like the theme and language (D31). */
function AccentSetting({ userId }: { userId?: string }) {
  const [accent, setAccent] = useState(currentAccent);
  return (
    // Native radios: arrow keys move the choice, the focus ring shows on the chosen swatch.
    <fieldset
      className="appearance-setting"
      role="radiogroup"
      aria-labelledby="accent-label"
      aria-describedby="accent-hint"
    >
      <legend id="accent-label" className="label">
        {t("appearance.accent")}
      </legend>
      <p id="accent-hint" className="hint">
        {t("appearance.accentHint")}
      </p>
      <div className="swatches">
        {accentIds.map((id) => (
          <label key={id} className="swatch" data-swatch={id}>
            <input
              type="radio"
              name="accent"
              value={id}
              checked={accent === id}
              onChange={() => {
                chooseAccent(id, userId);
                setAccent(id);
              }}
            />
            <i />
            {t(`accent.${id}`)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Settings › Appearance: the theme tiles, then the accent colour. */
export function AppearanceSettings({
  userId,
  theme,
  onTheme,
}: {
  userId?: string;
  theme: Theme;
  onTheme: (theme: Theme) => void;
}) {
  return (
    // The Settings layer heads this section (and names its region), so this is not one itself.
    <div className="work-section appearance">
      <ThemeSetting theme={theme} onTheme={onTheme} />
      <AccentSetting userId={userId} />
    </div>
  );
}
