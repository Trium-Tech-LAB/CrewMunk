import { type MouseEvent, type ReactNode, type Ref, useId, useState } from "react";
import { t } from "./i18n";
import { IrisIcon, type IrisIconName } from "./iris-navigation";

/**
 * The one outcome vocabulary of the Review area. Each card maps its own server facts onto it; the
 * card never decides eligibility. A refusal is always shown as a refusal.
 */
export type Outcome =
  | "open"
  | "recorded"
  | "approved"
  | "refused"
  | "stale"
  | "unknown"
  | "failed"
  | "done";
const icons = {
  open: "dot",
  recorded: "clock",
  approved: "check",
  refused: "cross",
  stale: "history",
  unknown: "question",
  failed: "alert",
  done: "check",
} satisfies Record<Outcome, IrisIconName>;

/** Icon plus text, so the state never rests on colour alone. */
export function OutcomePill({ outcome }: { outcome: Outcome }) {
  return (
    <span className="outcome-pill" data-outcome={outcome}>
      <IrisIcon name={icons[outcome]} />
      {t(`outcome.${outcome}`)}
    </span>
  );
}

/** A digest or SHA: short on screen, full on hover, to assistive technology and when copied. */
export function Digest({ value, term, size = 12 }: { value: string; term: string; size?: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="digest">
      <code title={value}>
        <span aria-hidden="true">{value.slice(0, size)}</span>
        <span className="sr-only">{value}</span>
      </code>
      <button
        type="button"
        className="digest-copy"
        aria-label={t("card.copyValue", { term })}
        onClick={() =>
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? t("card.copied") : t("card.copy")}
      </button>
    </span>
  );
}

export type Fact = { term: string; value: ReactNode };

/**
 * A decision subject, read at a glance: the state and version, one plain sentence, the next step as a
 * sentence, then the action. The technical proof sits in a closed disclosure.
 */
export function DecisionCard({
  label,
  outcome,
  version,
  tag,
  lead,
  leadRef,
  quote,
  next,
  proof,
  children,
}: {
  /** The region name; kept apart from the sentence so existing landmarks stay stable. */
  label: string;
  outcome: Outcome;
  /** Short version next to the pill: a revision "3" reads "v3", a commit stays its short SHA. */
  version?: string | undefined;
  /** A short label beside the version, such as "Solo decision". */
  tag?: string | undefined;
  lead: ReactNode;
  /** Makes the sentence a focusable, announced status (focus returns there after deciding). */
  leadRef?: Ref<HTMLOutputElement>;
  /** A person's own words, quoted under the sentence and kept out of the announced status. */
  quote?: string | undefined;
  next?: string | undefined;
  proof: Fact[];
  children?: ReactNode;
}) {
  return (
    <section className="workflow-section decision-card" aria-label={label}>
      <div className="decision-card-head">
        <OutcomePill outcome={outcome} />
        {version && (
          <span className="decision-version">
            <span aria-hidden="true">
              {/^\d+$/.test(version) ? t("card.versionShort", { version }) : version}
            </span>
            <span className="sr-only">{t("card.version", { version })}</span>
          </span>
        )}
        {tag && <span className="decision-version">{tag}</span>}
      </div>
      <h4 className="decision-lead">
        {leadRef ? (
          <output ref={leadRef} tabIndex={-1}>
            {lead}
          </output>
        ) : (
          lead
        )}
        {quote && <q>{quote}</q>}
      </h4>
      {next && <p className="decision-next">{next}</p>}
      {children}
      {proof.length > 0 && (
        <details className="decision-proof">
          <summary aria-label={t("card.proofOf", { card: label })}>{t("card.proof")}</summary>
          <dl>
            {proof.map((fact) => (
              <div key={fact.term}>
                <dt>{fact.term}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </section>
  );
}

/**
 * A Work card (P4 S6), read like the Review cards: one plain sentence saying what is happening,
 * the next step in words, one primary action; identifiers, digests and times wait in a closed
 * « Détails ». `lead` is announced as a status when the card's state can change under the reader.
 */
export function WorkCard({
  label,
  labelledBy,
  heading,
  lead,
  next = [],
  facts,
  children,
}: {
  label?: string | undefined;
  labelledBy?: string | undefined;
  /** A title row above the sentence (heading and secondary controls). */
  heading?: ReactNode;
  lead: ReactNode;
  next?: ReactNode[];
  facts: Fact[];
  children?: ReactNode;
}) {
  // Each « Détails » names its card for assistive technology; its visible word stays.
  const summary = useId();
  return (
    <section className="work-card" aria-label={label} aria-labelledby={labelledBy}>
      {heading}
      <p className="decision-lead">{lead}</p>
      {next.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines are fixed for one render.
        <p className="decision-next" key={index}>
          {line}
        </p>
      ))}
      {children && <div className="decision-actions">{children}</div>}
      {facts.length > 0 && (
        <details className="decision-proof">
          <summary
            id={summary}
            aria-label={label ? t("work.detailsOf", { card: label }) : undefined}
            aria-labelledby={!label && labelledBy ? `${summary} ${labelledBy}` : undefined}
          >
            {t("work.details")}
          </summary>
          <dl>
            {facts.map((fact) => (
              <div key={fact.term}>
                <dt>{fact.term}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </section>
  );
}

export type Action = {
  value: string;
  label: string;
  /** The one visually dominant action of the card. */
  primary?: boolean;
  refusal?: boolean;
  /** Locks this action only; it stays focusable and points at the reason next to it. */
  locked?: boolean;
  describedBy?: string | undefined;
};

/**
 * The card's actions: one primary, the others quieter. A locked action stays focusable
 * (aria-disabled), its click is swallowed here, and the caller's handler checks eligibility again.
 * Without `onAct` the actions submit their form with their value.
 */
export function Actions({
  actions,
  locked,
  describedBy,
  onAct,
}: {
  actions: Action[];
  locked: boolean;
  describedBy?: string | undefined;
  onAct?: (value: string) => void;
}) {
  return (
    <div className="decision-actions">
      {actions.map((action) => {
        const off = locked || !!action.locked;
        const reasons = [describedBy, action.describedBy].filter(Boolean).join(" ");
        return (
          <button
            key={action.value}
            type={onAct ? "button" : "submit"}
            value={action.value}
            className={`button ${action.primary ? "primary" : "secondary"}`}
            data-refusal={action.refusal || undefined}
            aria-disabled={off || undefined}
            aria-describedby={reasons || undefined}
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              if (off) event.preventDefault();
              else onAct?.(action.value);
            }}
          >
            {action.label}
          </button>
        );
      })}
    </div>
  );
}
