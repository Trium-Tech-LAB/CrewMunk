import { useEffect, useRef } from "react";
import { t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import type { WorkshopSubmissionSource } from "./workflow-api";
import { WorkshopTopics } from "./workshop-topics";
import "./iris-workshop.css";

export function WorkshopEntry({
  disabled,
  open,
  onOpenChange,
  projectId,
  identityId,
  onFailure,
  onPrepareSubmission,
}: {
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean, trigger?: HTMLElement) => void;
  projectId: string;
  identityId: string;
  onFailure: (cause: unknown, projectId: string) => void;
  onPrepareSubmission?: (source: WorkshopSubmissionSource) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);

  return (
    <section
      id="atelier"
      className="work-section workshop-entry"
      aria-labelledby="workshop-entry-title"
    >
      <div className="workshop-entry-bar">
        <div>
          <div className="section-heading">
            <h2 id="workshop-entry-title">{t("workshop.entry")}</h2>
            <span className="count workshop-privacy">
              <IrisIcon name="lock" />
              {t("workshop.optional")}
            </span>
          </div>
          <p className="hint">{t("workshop.entryHint")}</p>
        </div>
        <button
          type="button"
          className="button secondary"
          disabled={disabled}
          aria-expanded={open}
          aria-controls="workshop-panel"
          onClick={(event) => onOpenChange(true, event.currentTarget)}
        >
          {t("workshop.open")}
        </button>
      </div>
      {open && (
        <section
          id="workshop-panel"
          className="workshop-panel"
          aria-labelledby="workshop-panel-title"
        >
          <header className="workshop-heading">
            <div>
              <h2 id="workshop-panel-title" ref={heading} tabIndex={-1}>
                {t("workshop.panel")}
              </h2>
              <p className="hint">{t("workshop.simulation")}</p>
              <p className="hint">{t("workshop.openingHint")}</p>
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={disabled}
              onClick={() => onOpenChange(false)}
            >
              {t("workshop.close")}
            </button>
          </header>
          <WorkshopTopics
            projectId={projectId}
            identityId={identityId}
            disabled={disabled}
            onFailure={onFailure}
            onPrepareSubmission={onPrepareSubmission}
          />
        </section>
      )}
    </section>
  );
}
