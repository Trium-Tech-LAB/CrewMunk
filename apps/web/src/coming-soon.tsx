import { type MessageKey, t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import "./coming-soon.css";

const rules = {
  apps: ["coming.apps.rule1"],
  channels: ["coming.channels.rule1", "coming.channels.rule2"],
  vault: ["coming.vault.rule1", "coming.vault.rule2"],
} satisfies Record<string, MessageKey[]>;

/**
 * Apps, Channels and Vault before they exist (DIRECTION section 10, D38): a title, one sentence, a
 * grey tag with the milestone and the rules that will hold. No fake content and nothing to press.
 */
export function ComingSoon({ kind }: { kind: keyof typeof rules }) {
  return (
    <section className="coming" aria-labelledby="coming-title">
      <h2 id="coming-title" tabIndex={-1}>
        {t(`coming.${kind}.title`)}
      </h2>
      <p className="hint">
        {t(`coming.${kind}.lede`)}{" "}
        <span className="tag wait">
          <IrisIcon name="clock" />
          {t(`coming.${kind}.tag`)}
        </span>
      </p>
      <ul className="coming-rules">
        {rules[kind].map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </section>
  );
}
