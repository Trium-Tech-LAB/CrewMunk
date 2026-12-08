import type { E3RequestDto, E3SubmissionPreviewDto } from "@crewmunk/contracts";
import type { FormEvent, RefObject } from "react";
import { t } from "./i18n";
import type { WorkflowOperation } from "./workflow-api";
import { type E5Config, WorkflowE5Reference } from "./workflow-e5";
import { WorkflowScreenTarget, WorkflowSubmissionPreview } from "./workflow-presentation";
import type { EditValues } from "./workflow-values";

type ScreenTarget = Extract<E3RequestDto["target"], { kind: "verified_screen" }>;

/**
 * The new request form of the Requests area: a direct request (title, objective, result,
 * criteria, impacts, optionally bound to a gallery screen) or a workshop packet sent as it is,
 * then the submission preview to confirm and transmit. The workspace keeps the state and the
 * actions; this only shows them.
 */
export function RequestCompose({
  fromWorkshop,
  values,
  titleRef,
  screen,
  screenTarget,
  preview,
  busy,
  solo,
  onBackToDirect,
  onChange,
  onLinkScreen,
  onUnlinkScreen,
  onPrepare,
  onConfirm,
  onTransmit,
}: {
  fromWorkshop: boolean;
  values: EditValues;
  titleRef: RefObject<HTMLInputElement | null>;
  /** The gallery screen open beside the form, which a direct request can be bound to. */
  screen: E5Config | null | undefined;
  screenTarget: ScreenTarget | undefined;
  preview: { preview: E3SubmissionPreviewDto; focusFrom: HTMLElement | null } | null;
  busy: boolean;
  solo: boolean;
  onBackToDirect: () => void;
  onChange: (field: keyof EditValues, value: string) => void;
  onLinkScreen: (screen: E5Config) => void;
  onUnlinkScreen: () => void;
  onPrepare: (event: FormEvent<HTMLFormElement>) => void;
  onConfirm: (button: HTMLButtonElement) => Promise<void>;
  onTransmit: () => Promise<void>;
}) {
  return (
    <section className="workflow-section workflow-compose" aria-label={t("workspace.newLabel")}>
      <h3>{fromWorkshop ? t("workspace.fromWorkshop") : t("workspace.direct")}</h3>
      <form className="stack" onSubmit={onPrepare}>
        <fieldset disabled={busy}>
          {fromWorkshop ? (
            <>
              <p>{t("workspace.packetOnly")}</p>
              <button className="button secondary" type="button" onClick={onBackToDirect}>
                {t("workspace.backToDirect")}
              </button>
            </>
          ) : (
            <>
              <label className="field">
                {t("workspace.titleField")}
                <input
                  ref={titleRef}
                  required
                  value={values.title}
                  maxLength={200}
                  onChange={(event) => onChange("title", event.target.value)}
                />
              </label>
              <label className="field">
                {t("request.objective")}
                <textarea
                  required
                  value={values.objective}
                  maxLength={4096}
                  onChange={(event) => onChange("objective", event.target.value)}
                />
              </label>
              <label className="field">
                {t("request.result")}
                <textarea
                  required
                  value={values.result}
                  maxLength={4096}
                  onChange={(event) => onChange("result", event.target.value)}
                />
              </label>
              <label className="field">
                {t("request.criteriaField")}
                <textarea
                  required
                  value={values.criteria.join("\n")}
                  maxLength={22000}
                  onChange={(event) => onChange("criteria", event.target.value)}
                />
              </label>
              <label className="field">
                {t("request.impacts")}
                <textarea
                  value={values.impacts}
                  maxLength={4096}
                  onChange={(event) => onChange("impacts", event.target.value)}
                />
              </label>
            </>
          )}
          {!fromWorkshop && screenTarget && (
            <>
              <WorkflowScreenTarget target={screenTarget} />
              <button className="button secondary" type="button" onClick={onUnlinkScreen}>
                {t("workspace.unlinkScreen")}
              </button>
            </>
          )}
          {!fromWorkshop && screen && !screenTarget && (
            <button className="button secondary" type="button" onClick={() => onLinkScreen(screen)}>
              {t("workspace.linkScreen")}
            </button>
          )}
          <button className="button primary" type="submit">
            {t("workspace.preparePreview")}
          </button>
        </fieldset>
      </form>
      {preview && (
        <WorkflowSubmissionPreview
          preview={preview.preview}
          focusFrom={preview.focusFrom}
          busy={busy}
          onConfirm={onConfirm}
          onTransmit={onTransmit}
          solo={solo}
        />
      )}
    </section>
  );
}

/**
 * The gallery screen shown beside the Requests list: a choice of screen when the catalogue has
 * several, and the screen's reference, from which a person who may submit starts a request on it.
 */
export function ScreenReference({
  projectId,
  screen,
  screens,
  busy,
  perform,
  onRoute,
  onRequestChange,
}: {
  projectId: string;
  screen: E5Config;
  screens: E5Config[] | undefined;
  busy: boolean;
  perform: WorkflowOperation;
  onRoute: (route: string) => void;
  onRequestChange: (() => void) | undefined;
}) {
  return (
    <aside className="workflow-reference">
      {screens && screens.length > 1 && (
        <div className="field">
          <label htmlFor="e6-screen-route">{t("workspace.screenField")}</label>
          <select
            id="e6-screen-route"
            value={screen.route}
            disabled={busy}
            onChange={(event) => onRoute(event.target.value)}
          >
            {screens.map((item) => (
              <option key={item.route} value={item.route}>
                {item.screen} · {item.route}
              </option>
            ))}
          </select>
        </div>
      )}
      <WorkflowE5Reference
        key={`${screen.route}:${screen.base.sourceSha}:${screen.base.sha256}`}
        projectId={projectId}
        config={screen}
        busy={busy}
        perform={perform}
        onRequestChange={onRequestChange}
      />
    </aside>
  );
}
