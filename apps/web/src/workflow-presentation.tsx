import {
  E3AudienceLabels,
  type E3ConfigResponse,
  type E3RequestDto,
  type E3RoleId,
  type E3RolesResponse,
  E3SubmissionPayloadSchema,
  type E3SubmissionPreviewDto,
} from "@crewmunk/contracts";
import { useLayoutEffect, useRef } from "react";
import { Digest, WorkCard } from "./decision-card";
import { fmt, t } from "./i18n";
import { belowMaxSentence, profileLabel, ranBelowMax } from "./run-profile";
import { blockLabel, capabilityLabel, requestStateLabel } from "./workflow-labels";
import { SuggestedChecks } from "./workflow-plan-extra-checks";
type PreviewProps = {
  preview: E3SubmissionPreviewDto;
  focusFrom?: HTMLElement | null;
  busy: boolean;
  onConfirm: (button: HTMLButtonElement) => Promise<void>;
  onTransmit: () => Promise<void>;
  /** D11: a solo instance has no other member and no workshop. */
  solo?: boolean;
};
type RunProps = {
  detail: E3RequestDto;
  busy: boolean;
  admissionBlocked?: boolean;
  canCancel?: boolean;
  onAdmit: (key: string) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
};
type RoleProps = {
  roles: E3ConfigResponse["roles"];
  members: E3RolesResponse["assignments"];
  canManage: boolean;
  busy: boolean;
  onChange: (userId: string, role: E3RoleId, checked: boolean) => Promise<void>;
};
export function WorkflowScreenTarget({ target }: { target: E3RequestDto["target"] }) {
  if (target.kind !== "verified_screen") return null;
  return (
    <dl className="workflow-facts" aria-label={t("presentation.screen")}>
      <dt>{t("presentation.route")}</dt>
      <dd>
        <code>{target.route}</code>
      </dd>
      <dt>{t("presentation.commit")}</dt>
      <dd>
        <code>{target.sourceSha}</code>
      </dd>
      <dt>{t("presentation.buildDigest")}</dt>
      <dd>
        <code>{target.sha256}</code>
      </dd>
    </dl>
  );
}

export function WorkflowSubmissionPreview({
  preview,
  focusFrom,
  busy,
  onConfirm,
  onTransmit,
  solo = false,
}: PreviewProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const transmit = useRef<HTMLButtonElement>(null);
  const payload = E3SubmissionPayloadSchema.parse(JSON.parse(preview.canonicalJson));
  useLayoutEffect(() => {
    if (
      !focusFrom ||
      !document.hasFocus() ||
      (document.activeElement !== focusFrom && document.activeElement !== document.body)
    )
      return;
    if (preview.confirmed) transmit.current?.focus();
    else heading.current?.focus();
  }, [preview, focusFrom]);
  return (
    <section className="workflow-preview" aria-label={t("presentation.previewLabel")}>
      <h3 ref={heading} tabIndex={-1}>
        {t("presentation.exact")}
      </h3>
      <div className="workflow-reading-layout">
        <div className="iris-paper workflow-sheet workflow-submission-page">
          <h4>{payload.title}</h4>
          <dl className="workflow-facts">
            <dt>{t("request.objective")}</dt>
            <dd>{payload.objective}</dd>
            <dt>{t("request.result")}</dt>
            <dd>{payload.result}</dd>
            <dt>{t("request.impacts")}</dt>
            <dd>{payload.impacts || t("request.noImpacts")}</dd>
          </dl>
          <h4>{t("presentation.criteria")}</h4>
          <ul>
            {payload.criteria.map((x, i) => (
              <li key={`${i}:${x}`}>{x}</li>
            ))}
          </ul>
          {payload.target.kind === "verified_screen" ? (
            <WorkflowScreenTarget target={payload.target} />
          ) : (
            <p className="hint">{t("request.screenUnqualified")}</p>
          )}
          {payload.packet && (
            <section aria-label={t("presentation.packetLabel")}>
              <h4>{t("presentation.packet")}</h4>
              {payload.packet.messages.length === 0 && <p>{t("presentation.noMessage")}</p>}
              {payload.packet.messages.map((message) => (
                <article key={message.id}>
                  <p className="workflow-message-author">
                    {message.role === "user"
                      ? t("presentation.userMessage")
                      : t("presentation.simulatedReply")}
                  </p>
                  <p className="workflow-text">{message.text}</p>
                </article>
              ))}
              {payload.packet.attachments.map((file) => (
                <article key={file.id}>
                  <h5>{file.name}</h5>
                  <p>
                    {t("presentation.fileSize", {
                      bytes: String(file.byteLength),
                      type: file.mediaType,
                    })}
                  </p>
                  <pre className="workflow-text">{file.text}</pre>
                  <details>
                    <summary>{t("presentation.integrity")}</summary>
                    <code>{file.sha256}</code>
                  </details>
                </article>
              ))}
              {payload.packet.sources.map((source) => (
                <article key={`${source.sourceId}:${source.version}:${source.start}:${source.end}`}>
                  <h5>
                    {t("request.sourceVersion", { title: source.title, version: source.version })}
                  </h5>
                  <p>
                    {t("presentation.excerpt", {
                      start: String(source.start),
                      end: String(source.end),
                    })}
                    {source.status === "superseded" ? ` · ${t("presentation.superseded")}` : ""}
                  </p>
                  <pre className="workflow-text">{source.text}</pre>
                </article>
              ))}
            </section>
          )}
          <details>
            <summary>{t("presentation.version")}</summary>
            <p>
              {t("presentation.expires")}{" "}
              <time dateTime={preview.expiresAt}>
                {fmt.dateTime(Date.parse(preview.expiresAt))}
              </time>
            </p>
            <code>{preview.sha256}</code>
            <pre className="workflow-text" aria-label={t("presentation.canonical")}>
              {preview.canonicalJson}
            </pre>
          </details>
        </div>
        <aside className="workflow-reading-actions" aria-label={t("presentation.audience")}>
          <p className="audience">
            <strong>
              {preview.audienceLabel === E3AudienceLabels.solo
                ? t("solo.audience")
                : t("presentation.audienceTeam")}
            </strong>
          </p>
          <p>{solo ? t("solo.future") : t("presentation.future")}</p>
          {preview.confirmed && <p>{t("presentation.confirmed")}</p>}
          {!preview.confirmed && (
            <button
              className="button primary"
              type="button"
              disabled={busy}
              onClick={(event) => void onConfirm(event.currentTarget)}
            >
              {t("presentation.confirm")}
            </button>
          )}
          <button
            ref={transmit}
            className={preview.confirmed ? "button primary" : "button secondary"}
            type="button"
            disabled={busy || !preview.confirmed}
            onClick={() => void onTransmit()}
          >
            {t("presentation.transmit")}
          </button>
        </aside>
      </div>
    </section>
  );
}
export function WorkflowRunPanel({
  detail,
  busy,
  admissionBlocked = false,
  canCancel = false,
  onAdmit,
  onCancel,
}: RunProps) {
  // UI-FLOW U3: the cards alone; the step card above says what runs, the head refreshes.
  return (
    <section className="workflow-section" aria-label={t("presentation.runLabel")}>
      {detail.taskEligibility.map((task) => {
        const planned = detail.plan?.payload.tasks.find((x) => x.key === task.taskKey);
        const title = planned?.title ?? task.taskKey;
        // The sentence and the primary style follow what this view lets the reader do, not
        // only the server's eligibility; a read in progress disables the button for a moment.
        const ready =
          !admissionBlocked && task.canAdmit && !!detail.approvalBasisHash && !!detail.plan;
        const admissible = !busy && ready;
        const again = detail.runs.findLast((x) => x.taskKey === task.taskKey)?.state === "failed";
        return (
          <WorkCard
            key={`${task.planRevision}:${task.taskKey}`}
            label={t("runs.task.label", { task: title })}
            lead={t(ready ? "runs.task.ready" : "runs.task.blocked", { task: title })}
            next={task.blockedReasons.map((reason) =>
              reason === "BUDGET_EXHAUSTED" && planned?.maxCostEur != null && detail.budget
                ? t("presentation.budgetWait", {
                    cost: fmt.eur(planned.maxCostEur),
                    available: fmt.eur(detail.budget.availableEur),
                  })
                : blockLabel(reason),
            )}
            facts={[{ term: t("work.fact.plan"), value: task.planRevision }]}
          >
            <button
              className={`button ${ready ? "primary" : "secondary"}`}
              type="button"
              disabled={!admissible}
              onClick={() => void onAdmit(task.taskKey)}
            >
              {t(again ? "presentation.relaunch" : "presentation.admit", { title })}
            </button>
          </WorkCard>
        );
      })}
      {detail.runs.length === 0 ? (
        <p>{t("presentation.noRun")}</p>
      ) : (
        <ol className="work-cards">
          {detail.runs.map((run) => {
            const task =
              detail.plan?.payload.tasks.find((x) => x.key === run.taskKey)?.title ?? run.taskKey;
            const time = (value: string) => (
              <time dateTime={value}>{fmt.dateTime(Date.parse(value))}</time>
            );
            return (
              <li key={run.id}>
                <WorkCard
                  label={t("runs.label", { task, state: requestStateLabel(run.state) })}
                  lead={t(`runs.lead.${run.state}`, { task })}
                  next={[
                    run.reason &&
                      `${t("presentation.reason")} ${t(`presentation.runReason.${run.reason}`)}`,
                    run.profile && ranBelowMax(run.profile) && belowMaxSentence(),
                    run.state === "uncertain" &&
                      run.executorCalled != null &&
                      t(
                        run.executorCalled
                          ? "presentation.executorCalled"
                          : "presentation.executorNotCalled",
                      ),
                  ].filter(Boolean)}
                  facts={[
                    { term: t("work.fact.status"), value: requestStateLabel(run.state) },
                    {
                      term: t("work.fact.task"),
                      value: t("presentation.runTask", {
                        task: run.taskKey,
                        revision: run.planRevision,
                      }),
                    },
                    {
                      term: t("presentation.runId"),
                      value: <Digest value={run.id} term={t("presentation.runId")} size={8} />,
                    },
                    { term: t("presentation.queued"), value: time(run.queuedAt) },
                    ...(run.startedAt
                      ? [{ term: t("presentation.started"), value: time(run.startedAt) }]
                      : []),
                    ...(run.finishedAt
                      ? [{ term: t("presentation.finished"), value: time(run.finishedAt) }]
                      : []),
                    // Model and effort in Usage's words, where the run has a pinned profile.
                    ...(run.profile
                      ? [{ term: t("work.fact.profile"), value: profileLabel(run.profile) }]
                      : []),
                    ...(run.receipt
                      ? [
                          {
                            term: t("presentation.receipt"),
                            value: (
                              <section aria-label={t("presentation.receipt")}>
                                <p>{t("presentation.externalCalls")}</p>
                                <p>{t("presentation.receiptHint")}</p>
                              </section>
                            ),
                          },
                          {
                            term: t("presentation.planHash"),
                            value: (
                              <Digest
                                value={run.receipt.planHash}
                                term={t("presentation.planHash")}
                              />
                            ),
                          },
                          {
                            term: t("presentation.artifact"),
                            value: (
                              <Digest
                                value={run.receipt.artifactHash}
                                term={t("presentation.artifact")}
                              />
                            ),
                          },
                        ]
                      : []),
                  ]}
                >
                  {(run.state === "queued" || run.state === "running") && (
                    <button
                      className="button danger"
                      type="button"
                      disabled={busy || !canCancel}
                      aria-label={t("presentation.cancelTask", { task })}
                      onClick={() => void onCancel(run.id)}
                    >
                      {t("presentation.cancelRun")}
                    </button>
                  )}
                </WorkCard>
              </li>
            );
          })}
        </ol>
      )}
      <SuggestedChecks checks={detail.extraChecks} plan={detail.plan} />
    </section>
  );
}

export function WorkflowRolePanel({ roles, members, canManage, busy, onChange }: RoleProps) {
  return (
    <details className="workflow-section">
      <summary>{t("presentation.roles")}</summary>
      <p className="hint">{t("presentation.rolesHint")}</p>
      <ul className="workflow-list">
        {members.map((member) => (
          <li key={member.user.id}>
            <h4>{member.user.name}</h4>
            {member.roles.length === 0 && <p>{t("presentation.noRole")}</p>}
            <fieldset disabled={busy || !canManage}>
              <legend>{t("presentation.rolesOf", { name: member.user.name })}</legend>
              {roles.map((role) => (
                <label className="check-row" key={role.id}>
                  <input
                    type="checkbox"
                    checked={member.roles.includes(role.id)}
                    disabled={busy || !canManage}
                    onChange={(event) =>
                      void onChange(member.user.id, role.id, event.target.checked)
                    }
                  />
                  {role.label}
                </label>
              ))}
            </fieldset>
            <details>
              <summary>{t("presentation.rightsOf", { name: member.user.name })}</summary>
              <ul>
                {member.capabilities.map((capability) => (
                  <li key={capability}>{capabilityLabel(capability)}</li>
                ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
      <h4>{t("presentation.byRole")}</h4>
      <ul>
        {roles.map((role) => (
          <li key={role.id}>
            {t("presentation.roleMembers", {
              role: role.label,
              members:
                members
                  .filter((member) => member.roles.includes(role.id))
                  .map((member) => member.user.name)
                  .join(", ") || t("presentation.unfilled"),
            })}
          </li>
        ))}
      </ul>
    </details>
  );
}
