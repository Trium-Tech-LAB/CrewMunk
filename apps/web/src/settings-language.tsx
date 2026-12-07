import { t } from "./i18n";

/** Each language is named in itself ("English", "Français"), by the platform. */
export function languageName(code: "en" | "fr") {
  const name = new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
  return name.charAt(0).toLocaleUpperCase(code) + name.slice(1);
}

/**
 * Settings › Language (DIRECTION section 10b): the language select of the top bar, also here
 * because the Settings layer has no top bar. The layer heads the section.
 */
export function LanguageSettings({
  locale,
  onChange,
}: { locale: string; onChange: (code: "en" | "fr") => void }) {
  return (
    <div className="work-section">
      <select
        aria-label={t("shell.language")}
        value={locale}
        onChange={(event) => onChange(event.target.value as "en" | "fr")}
      >
        {(["en", "fr"] as const).map((code) => (
          <option key={code} value={code} lang={code}>
            {languageName(code)}
          </option>
        ))}
      </select>
    </div>
  );
}
