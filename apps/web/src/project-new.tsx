import { type ReactNode, useEffect, useRef } from "react";
import { t } from "./i18n";
import { leavesSettings } from "./settings-layer";

export type NewProjectChoice = "idea" | "git" | "invite";
const choices = ["idea", "git", "invite"] as const;

/**
 * D46: one page for every way to start. A person who can create picks the idea, a Git repository
 * or an invitation; one who cannot only joins. The form of the choice is the page's children.
 */
export function NewProjectPage({
  choice,
  canCreate,
  onChoice,
  onCancel,
  busy = false,
  children,
}: {
  choice: NewProjectChoice;
  canCreate: boolean;
  onChoice: (choice: NewProjectChoice) => void;
  onCancel: () => void;
  /** A request is in flight: closing now would hide its outcome and invite a duplicate. */
  busy?: boolean;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  useEffect(() => {
    // A document listener, so Escape works from any control of the page. Like the Settings layer, it
    // leaves the typed text alone (a field with a value, a composition) and waits for a request.
    const close = (event: KeyboardEvent) => {
      // Hidden under the Settings layer (opened with no project), the page is not the one Escape means.
      if (!heading.current?.checkVisibility()) return;
      if (
        !busy &&
        leavesSettings({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          isComposing: event.isComposing,
          target: event.target as HTMLInputElement | null,
        })
      )
        onCancel();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onCancel, busy]);
  return (
    <section
      className="work-section workflow idea-panel new-project"
      aria-labelledby="new-project-title"
    >
      <h1
        className="text-4xl font-semibold tracking-tight"
        id="new-project-title"
        ref={heading}
        tabIndex={-1}
      >
        {canCreate ? t("idea.newTitle") : t("new.joinTitle")}
      </h1>
      {canCreate && (
        <>
          <p className="hint">{t("new.hint")}</p>
          <fieldset className="new-choices" role="radiogroup">
            <legend className="sr-only">{t("new.choices")}</legend>
            {choices.map((value) => (
              <label className="new-choice" key={value}>
                <input
                  type="radio"
                  name="new-project-choice"
                  value={value}
                  checked={choice === value}
                  onChange={() => onChoice(value)}
                />
                <span>{t(`new.choice.${value}`)}</span>
              </label>
            ))}
          </fieldset>
        </>
      )}
      {children}
    </section>
  );
}

/** The token of an invitation: it leaves the bottom of the pages and lives in the new-project page. */
export function InvitationForm({
  vps,
  disabled,
  onAccept,
  onCancel,
}: {
  vps: boolean;
  disabled: boolean;
  onAccept: (token: string) => void;
  onCancel: () => void;
}) {
  return (
    <>
      <p className="hint">{vps ? t("accept.hintTeam") : t("accept.hintLocal")}</p>
      <form
        className="stack invitation-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          onAccept(String(new FormData(form).get("token") ?? ""));
          form.reset();
        }}
      >
        <label className="field">
          {t("accept.token")}
          <input
            name="token"
            type="password"
            autoComplete="off"
            required
            minLength={43}
            maxLength={43}
            disabled={disabled}
          />
        </label>
        <div className="actions">
          <button className="button primary" type="submit" disabled={disabled}>
            {t("accept.submit")}
          </button>
          <button className="button secondary" type="button" disabled={disabled} onClick={onCancel}>
            {t("idea.cancel")}
          </button>
        </div>
      </form>
    </>
  );
}
