import {
  type E3DecisionRule,
  type E3QuestionDto,
  type E3RequestDto,
  type E3RequestSummaryDto,
  type E3RolesResponse,
  E3RuleBodySchema,
} from "@crewmunk/contracts";
import { type FormEvent, useId, useRef, useState } from "react";
import { Actions, DecisionCard, Digest, type Outcome } from "./decision-card";
import { fmt, t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import type { WorkflowClient } from "./workflow-api";
import { decisionReason, decisionWaitLabel, planActionLabels } from "./workflow-labels";
import { ExtraChecksSummary, testSettingsFact } from "./workflow-plan-extra-checks";
import { RetainedSummary } from "./workflow-plan-references";
import { commandKey } from "./workflow-values";
export type WorkflowMutation = (
  label: string,
  operation: (client: WorkflowClient) => Promise<{ request: E3RequestDto }>,
  subject?: "plan-decision",
) => Promise<E3RequestDto | undefined>;
type Props = {
  detail: E3RequestDto;
  members: E3RolesResponse["assignments"];
  busy: boolean;
  planActionsBlocked?: boolean;
  /** The reader, to collapse the card to their recorded choice. */
  identityId?: string | undefined;
  /** A plan command whose answer was lost: unknown, or recorded and awaiting read-back. */
  commandOutcome?: "recorded" | "unknown" | undefined;
  /** UI-FLOW U3: only the plan card, the step card of a plan awaiting a decision (Requests). */
  cardOnly?: boolean;
  onAction: WorkflowMutation;
  /** E10 lot 3: links each retained check to its decision, named from the project's requests. */
  projectId?: string | undefined;
  requests?: readonly E3RequestSummaryDto[];
};
const emptyRule: E3DecisionRule = {
  mode: "named",
  reviewerIds: [],
  businessReviewerIds: [],
  technicalReviewerIds: [],
  independent: true,
};

/** The plan card's outcome, from server facts only: a refused plan is shown as refused. */
function planOutcome(detail: E3RequestDto, command: Props["commandOutcome"]): Outcome {
  if (command) return command;
  if (detail.decision?.status === "approved") return "approved";
  if (detail.decision?.status === "rejected") return "refused";
  if (detail.currentDecisionEligibility.reason === "STALE_CONTEXT") return "stale";
  return "open";
}

export function WorkflowDecisionPanel({
  detail,
  members,
  busy,
  planActionsBlocked,
  identityId,
  commandOutcome,
  cardOnly = false,
  onAction,
  projectId,
  requests = [],
}: Props) {
  const titleOf = (requestId: string) =>
    requests.find((request) => request.id === requestId)?.title ?? t("planReferences.decision");
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const key = (slot: string, body: unknown) => commandKey(keys.current, slot, body);
  const reasonId = useId();
  const [commentOpen, setCommentOpen] = useState(false);
  const focusComment = useRef(false);
  const reviewers = members.filter((member) =>
    member.capabilities.includes("project.review_plans"),
  );
  const [ruleDraft, setRuleDraft] = useState<{ value: E3DecisionRule; version: number }>();
  const [commentDraft, setCommentDraft] = useState<{ value: string; basis: string | null }>();
  const rule = ruleDraft?.value ?? detail.decisionRule?.rule ?? emptyRule;
  const ruleStale = ruleDraft !== undefined && ruleDraft.version !== detail.version;
  const commentStale =
    commentDraft !== undefined && commentDraft.basis !== detail.approvalBasisHash;
  const canVote = detail.currentDecisionEligibility.canDecide && !!detail.approvalBasisHash;
  const decisionBlocked = busy || planActionsBlocked;
  const labels = planActionLabels();
  // D17: in a solo decision the owner, who wrote the plan, may name themself in its rule.
  const solo = detail.decision?.solo === true;
  const excluded = (id: string) => !solo && id === detail.plan?.author.id;
  function setRule(value: E3DecisionRule) {
    setRuleDraft((draft) => ({ value, version: draft?.version ?? detail.version }));
  }
  const name = (id: string) =>
    members.find((x) => x.user.id === id)?.user.name ?? t("plan.memberUnavailable");
  async function saveRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (decisionBlocked || ruleStale || !detail.eligibility.canManage) return;
    const body = { expectedVersion: detail.version, rule };
    const changed = await onAction(
      t("rule.saving"),
      (client) =>
        client.saveRule(
          detail.id,
          E3RuleBodySchema.parse({ ...body, requestKey: key("rule", body) }),
        ),
      "plan-decision",
    );
    if (changed) setRuleDraft(undefined);
  }
  async function decide(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (decisionBlocked || commentStale || !canVote || !detail.approvalBasisHash) return;
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const body = {
      expectedVersion: detail.version,
      basisHash: detail.approvalBasisHash,
      choice: button?.value === "reject" ? ("reject" as const) : ("approve" as const),
      comment: commentDraft?.value ?? "",
    };
    const changed = await onAction(
      t("plan.saving"),
      (client) => client.decide(detail.id, { ...body, requestKey: key("decision", body) }),
      "plan-decision",
    );
    if (changed) setCommentDraft(undefined);
  }
  async function ask(event: FormEvent<HTMLFormElement>, question?: E3QuestionDto) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      expectedVersion: detail.version,
      text: String(data.get("text") ?? ""),
      recipientId: String(data.get("recipientId") ?? ""),
      blocking: data.get("blocking") === "on",
      taskKeys: data.getAll("taskKeys").map(String),
    };
    const payload = { ...body, requestKey: key(`question:${question?.id ?? "new"}`, body) };
    const changed = await onAction(t("question.saving"), (client) =>
      question
        ? client.replaceQuestion(detail.id, question.id, payload)
        : client.ask(detail.id, payload),
    );
    if (changed && !question) form.reset();
  }
  async function answer(event: FormEvent<HTMLFormElement>, question: E3QuestionDto) {
    event.preventDefault();
    if (!question.answerEligibility.canAnswer) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      expectedVersion: detail.version,
      contextHash: question.contextHash,
      text: String(data.get("text") ?? ""),
    };
    const changed = await onAction(t("question.answerSaving"), (client) =>
      client.answer(detail.id, question.id, {
        ...body,
        requestKey: key(`answer:${question.id}`, body),
      }),
    );
    if (changed) form.reset();
  }
  function questionFields(question?: E3QuestionDto) {
    return (
      <>
        <label className="field">
          {t("question.field")}
          <textarea name="text" required maxLength={4096} defaultValue={question?.text ?? ""} />
        </label>
        <label className="field">
          {t("question.recipient")}
          <select name="recipientId" required defaultValue={question?.recipient.id ?? ""}>
            <option value="">{t("question.choosePerson")}</option>
            {reviewers.map((x) => (
              <option key={x.user.id} value={x.user.id}>
                {x.user.name}
              </option>
            ))}
          </select>
        </label>
        <label className="check-row">
          <input type="checkbox" name="blocking" defaultChecked={question?.blocking ?? true} />
          {t("question.blockingField")}
        </label>
        <fieldset className="workflow-options">
          <legend>{t("question.tasksField")}</legend>
          {detail.plan?.payload.tasks.map((task) => (
            <label className="check-row" key={task.key}>
              <input
                type="checkbox"
                name="taskKeys"
                value={task.key}
                defaultChecked={question?.taskKeys.includes(task.key) ?? false}
              />
              {task.title}
            </label>
          ))}
        </fieldset>
      </>
    );
  }
  function reviewerChoices(
    field: "reviewerIds" | "businessReviewerIds" | "technicalReviewerIds",
    label: string,
  ) {
    return (
      <fieldset className="workflow-options">
        <legend>{label}</legend>
        {reviewers.map((member) => (
          <label className="check-row" key={member.user.id}>
            <input
              type="checkbox"
              checked={rule[field].includes(member.user.id)}
              disabled={excluded(member.user.id)}
              onChange={(event) =>
                setRule({
                  ...rule,
                  [field]: event.target.checked
                    ? [...rule[field], member.user.id]
                    : rule[field].filter((x) => x !== member.user.id),
                })
              }
            />
            {excluded(member.user.id)
              ? t("rule.authorExcluded", { name: member.user.name })
              : member.user.name}
          </label>
        ))}
      </fieldset>
    );
  }
  const status = detail.decision;
  const version = { version: String(detail.plan?.revision ?? "") };
  // Each person shows once: their current decision on this version, or that they have not decided.
  const current = detail.decisions.filter((decision) => !decision.invalidated);
  const earlier = detail.decisions.filter((decision) => decision.invalidated);
  const decidedBy = new Map(current.map((decision) => [decision.actor.id, decision]));
  const serverRule = detail.decisionRule?.rule;
  const designated = serverRule
    ? [
        ...new Set([
          ...serverRule.reviewerIds,
          ...serverRule.businessReviewerIds,
          ...serverRule.technicalReviewerIds,
        ]),
      ]
    : [];
  const others = current.filter((decision) => !designated.includes(decision.actor.id));
  const waiting = designated.filter((id) => !decidedBy.has(id) && id !== identityId);
  const mine = current.find(
    (decision) =>
      decision.actor.id === identityId && decision.basisHash === detail.approvalBasisHash,
  );
  // A read-back that shows the reader's decision on this version settles a lost vote response.
  const outcome = planOutcome(detail, mine ? undefined : commandOutcome);
  const canDecide = detail.currentDecisionEligibility.canDecide;
  const reason = detail.currentDecisionEligibility.reason;
  const owner = status?.resolutionOwnerId ? name(status.resolutionOwnerId) : t("actor.unknown");
  // D16: the plan author's rule never governs their plan; the server says so, and who sets another.
  const author = detail.plan?.author.name ?? t("plan.memberUnavailable");
  const refusers = current
    .filter((decision) => decision.choice === "reject")
    .map((decision) => decision.actor.name);
  // One plain sentence first, naming people; all of it comes from server facts.
  const lead =
    outcome === "unknown"
      ? t("plan.lead.unknown")
      : outcome === "approved"
        ? t("plan.lead.approved", version)
        : outcome === "refused"
          ? mine?.choice === "reject"
            ? t("plan.lead.youRefused", version)
            : t("plan.lead.refused", {
                ...version,
                names: fmt.list(refusers) || t("actor.unknown"),
              })
          : outcome === "stale"
            ? t("plan.lead.stale", version)
            : // The core's D16 copy stays word for word: it is the sentence a decision needs here.
              status?.ruleSetByAuthor
              ? t("decision.ruleSetByAuthor", { name: author })
              : status?.waitingOn === "other_manager_grant"
                ? decisionWaitLabel("other_manager_grant")
                : !detail.plan
                  ? t("plan.lead.noPlan")
                  : mine
                    ? t(
                        mine.choice === "approve"
                          ? "plan.lead.youApproved"
                          : "plan.lead.youRefused",
                        version,
                      )
                    : canDecide
                      ? t("plan.lead.decide", version)
                      : t("plan.lead.waiting", version);
  // Who acts next comes from the server's eligibility and wait; the client counts no quorum.
  const next =
    outcome === "unknown"
      ? t("plan.next.unknown")
      : outcome === "approved"
        ? t("plan.next.approved")
        : outcome === "refused"
          ? t("plan.next.refused")
          : outcome === "stale"
            ? t("plan.next.stale")
            : solo && !detail.decisionRule
              ? t("solo.next.defineRule")
              : status?.waitingOn === "workflow_manager"
                ? t(status.ruleSetByAuthor ? "plan.next.otherRule" : "plan.next.rule", {
                    name: owner,
                  })
                : status?.waitingOn === "other_manager_grant"
                  ? t("plan.next.otherManagerGrant", { name: owner })
                  : status?.waitingOn === "manager_grant"
                    ? t("plan.next.grant", { name: owner })
                    : !detail.decisionRule
                      ? t("plan.next.defineRule")
                      : canDecide && !mine
                        ? t("plan.next.you")
                        : waiting.length
                          ? t(
                              serverRule?.mode === "one_of"
                                ? "plan.next.oneOf"
                                : "plan.next.waitingFor",
                              {
                                names: fmt.list(waiting.map(name)),
                              },
                            )
                          : t("plan.next.reviewers");
  const settled = !!mine || outcome === "approved" || outcome === "refused";
  const when = (iso: string) => <time dateTime={iso}>{fmt.dateTime(Date.parse(iso))}</time>;
  const personRow = (id: string, decision = decidedBy.get(id)) => (
    <li key={id} data-choice={decision?.choice ?? "pending"}>
      <IrisIcon name={decision ? (decision.choice === "approve" ? "check" : "cross") : "dot"} />
      <span>
        {decision
          ? id === identityId
            ? t(
                decision.choice === "approve"
                  ? "plan.person.youApproved"
                  : "plan.person.youRefused",
              )
            : t(decision.choice === "approve" ? "plan.person.approved" : "plan.person.refused", {
                name: decision.actor.name,
              })
          : id === identityId
            ? t("plan.person.youWaiting")
            : t("plan.person.waiting", { name: name(id) })}
      </span>
      {decision && when(decision.createdAt)}
      {decision?.comment && <q className="workflow-text">{decision.comment}</q>}
    </li>
  );
  const card = (
    <DecisionCard
      label={t("plan.label")}
      outcome={outcome}
      version={detail.plan ? version.version : undefined}
      // COLLAB23: who votes sees that Iris drafted the plan, as they see a solo decision.
      tag={
        [
          solo && t("solo.decision"),
          detail.plan?.draftedBy === "iris" && t("planEditor.draftedByIris"),
        ]
          .filter(Boolean)
          .join(" · ") || undefined
      }
      lead={lead}
      next={next}
      proof={[
        ...(solo ? [{ term: t("solo.decision"), value: t("solo.decisionDetail") }] : []),
        {
          term: t("plan.fact.version"),
          value: detail.plan ? fmt.number(detail.plan.revision) : t("subject.noPlan"),
        },
        {
          term: t("plan.basis"),
          value: detail.approvalBasisHash ? (
            <Digest value={detail.approvalBasisHash} term={t("plan.basis")} />
          ) : (
            t("subject.noPlan")
          ),
        },
        {
          term: t("plan.fact.rule"),
          value: status?.ruleSetByAuthor
            ? t("decision.ruleSetByAuthor", { name: author })
            : detail.decisionRule
              ? t("plan.rule", {
                  revision: detail.decisionRule.revision,
                  mode: t(`rule.mode.${detail.decisionRule.rule.mode}`),
                })
              : t("plan.noRule"),
        },
        // D33: the phase stamped on this revision picks the effort its runs take; one written
        // before D33 runs as MVP. An older server sends no phase: nothing is claimed.
        ...(detail.plan && detail.plan.phase !== undefined
          ? [{ term: t("plan.fact.effort"), value: t(`plan.effort.${detail.plan.phase ?? "mvp"}`) }]
          : []),
        { term: t("plan.fact.scope"), value: t("plan.scopeDetail") },
        ...testSettingsFact(detail.plan?.payload.testSettings),
      ]}
    >
      {/* The plan the card decides, in a tile (DIRECTION §10); criteria wait behind a disclosure. */}
      {detail.plan && (
        <ol className="decision-tasks" aria-label={t("plan.tasks")}>
          {detail.plan.payload.tasks.map((task) => (
            <li key={task.key}>
              <strong>{task.title}</strong> <span>{task.deliverable}</span>
              <details>
                <summary>{t("plan.criteria")}</summary>
                <ul>
                  {task.criteria.map((value, i) => (
                    <li key={`${i}:${value}`}>{value}</li>
                  ))}
                </ul>
              </details>
              {/* E10 lot 3: what the approval binds beyond the criteria. */}
              <RetainedSummary
                projectId={projectId}
                references={task.references}
                titleOf={titleOf}
              />
              <ExtraChecksSummary task={task} />
            </li>
          ))}
        </ol>
      )}
      {/* The server says someone else decides: no vote to show, the sentences say who acts.
          Only a reason the lead does not already give stays. */}
      {!settled && !canDecide && reason && reason !== "RULE_SET_BY_AUTHOR" && (
        <p className="hint">{decisionReason(reason)}</p>
      )}
      {!settled && canDecide && (
        <form onSubmit={(event) => void decide(event)} className="decision-form">
          <Actions
            locked={!!decisionBlocked || commentStale || !canVote}
            describedBy={reason ? reasonId : undefined}
            actions={[
              // Never dominant while locked or while a lost vote may already count.
              {
                value: "approve",
                label: t("plan.approve"),
                primary: canVote && outcome !== "unknown",
              },
              { value: "reject", label: t("plan.reject"), refusal: true },
            ]}
          />
          {reason && (
            <p className="hint" id={reasonId}>
              {decisionReason(reason)}
            </p>
          )}
          {commentOpen || commentDraft ? (
            <label className="field">
              {t("plan.comment")}
              <textarea
                name="comment"
                maxLength={4096}
                ref={(node) => {
                  if (node && focusComment.current) {
                    focusComment.current = false;
                    node.focus();
                  }
                }}
                disabled={busy || !canDecide}
                value={commentDraft?.value ?? ""}
                onChange={(event) => {
                  const value = event.target.value;
                  setCommentDraft((draft) =>
                    value ? { value, basis: draft?.basis ?? detail.approvalBasisHash } : undefined,
                  );
                }}
              />
            </label>
          ) : (
            canDecide && (
              <button
                type="button"
                className="text-button decision-add"
                aria-expanded={false}
                onClick={() => {
                  focusComment.current = true;
                  setCommentOpen(true);
                }}
              >
                {t("card.addComment")}
              </button>
            )
          )}
          {commentStale && (
            <>
              <output>{labels.commentStale}</output>
              <button
                type="button"
                className="button secondary"
                disabled={decisionBlocked || !canVote}
                onClick={() =>
                  setCommentDraft((draft) => draft && { ...draft, basis: detail.approvalBasisHash })
                }
              >
                {labels.useComment}
              </button>
            </>
          )}
          {canDecide && <p className="hint">{t("plan.scope")}</p>}
        </form>
      )}
      {(designated.length > 0 || others.length > 0) && (
        <ul className="decision-people" aria-label={t("plan.people")}>
          {designated.map((id) => personRow(id))}
          {others.map((decision) => personRow(decision.actor.id, decision))}
        </ul>
      )}
      {earlier.length > 0 && (
        <details>
          <summary>{t("plan.earlier", { count: earlier.length })}</summary>
          <ul className="decision-people">
            {/* An earlier refusal still reads as a refusal, with what superseded it (D16). */}
            {earlier.map((decision) => (
              <li key={decision.id} data-choice={decision.choice}>
                <IrisIcon name={decision.choice === "approve" ? "check" : "cross"} />
                <span>
                  {t(
                    decision.choice === "approve"
                      ? "plan.person.hadApproved"
                      : "plan.person.hadRefused",
                    { name: decision.actor.name },
                  )}
                  {decision.solo && ` · ${t("solo.decision")}`}
                  {" · "}
                  {decision.supersededByRule
                    ? t("decision.supersededBy", {
                        revision: decision.supersededByRule.revision,
                        name: decision.supersededByRule.actor.name,
                      })
                    : t("plan.person.earlierVersion", {
                        version: decision.basisHash.slice(0, 7),
                      })}
                </span>
                {when(decision.supersededByRule?.createdAt ?? decision.createdAt)}
                {decision.comment && <q className="workflow-text">{decision.comment}</q>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </DecisionCard>
  );
  if (cardOnly) return card;
  return (
    <section className="workflow-section" aria-label={t("questions.label")}>
      {card}
      {/* UI-FLOW §2.2: questions show only when one exists; otherwise a quiet « Poser une question ». */}
      {detail.questions.length > 0 && <h3>{t("questions.title")}</h3>}
      {detail.questions.length > 0 && (
        <ol className="workflow-list">
          {detail.questions.map((question) => (
            <li key={question.id}>
              <h4>{question.text}</h4>
              <p>
                {t("question.meta", {
                  name: question.recipient.name,
                  revision: question.revision,
                  blocking: t(question.blocking ? "question.blocking" : "question.nonBlocking"),
                })}
              </p>
              <p className="hint">
                {question.taskKeys.length
                  ? t("question.tasks", { tasks: question.taskKeys.join(", ") })
                  : t("question.wholePlan")}
              </p>
              {question.answer && (
                <div>
                  <p>
                    {t("question.answerBy", {
                      name: question.answer.actor.name,
                      text: question.answer.text,
                    })}
                  </p>
                  <p className="hint">
                    {question.answer.invalidated
                      ? t("question.answerStale")
                      : t("question.answerCurrent")}
                  </p>
                </div>
              )}
              <form onSubmit={(event) => void answer(event, question)} className="stack">
                <label className="field">
                  {t("question.yourAnswer")}
                  <textarea
                    id={`answer-${question.id}`}
                    name="text"
                    required
                    maxLength={4096}
                    disabled={busy || !question.answerEligibility.canAnswer}
                  />
                </label>
                <button
                  className="button secondary"
                  type="submit"
                  disabled={busy || !question.answerEligibility.canAnswer}
                >
                  {t("question.answer")}
                </button>
              </form>
              {question.answerEligibility.reason && (
                <p className="hint">{decisionReason(question.answerEligibility.reason)}</p>
              )}
              {detail.eligibility.canManage && (
                <details>
                  <summary>{t("question.replace")}</summary>
                  <form
                    key={question.revision}
                    onSubmit={(event) => void ask(event, question)}
                    className="stack"
                  >
                    <fieldset disabled={busy}>
                      {questionFields(question)}
                      <button className="button secondary" type="submit">
                        {t("question.saveReplacement")}
                      </button>
                    </fieldset>
                  </form>
                </details>
              )}
              <details>
                <summary>{t("question.context")}</summary>
                <code>{question.contextHash}</code>
              </details>
            </li>
          ))}
        </ol>
      )}
      {detail.eligibility.canManage && (
        <details>
          <summary>{t("question.ask")}</summary>
          <form onSubmit={(event) => void ask(event)} className="stack">
            <fieldset disabled={busy}>
              {questionFields()}
              <button className="button secondary" type="submit">
                {t("question.save")}
              </button>
            </fieldset>
          </form>
        </details>
      )}
      {detail.eligibility.canManage && (
        <details>
          <summary>{t("rule.define")}</summary>
          <form
            onSubmit={(event) => void saveRule(event)}
            className="stack"
            aria-label={t("rule.formLabel")}
          >
            <fieldset disabled={busy}>
              <label className="field">
                {t("rule.field")}
                <select
                  value={rule.mode}
                  onChange={(event) =>
                    setRule({ ...emptyRule, mode: event.target.value as E3DecisionRule["mode"] })
                  }
                >
                  {(["named", "one_of", "two_distinct", "business_and_technical"] as const).map(
                    (mode) => (
                      <option key={mode} value={mode}>
                        {t(`rule.mode.${mode}`)}
                      </option>
                    ),
                  )}
                </select>
              </label>
              {rule.mode === "named" ? (
                <label className="field">
                  {t("rule.named")}
                  <select
                    required
                    value={rule.reviewerIds[0] ?? ""}
                    onChange={(event) =>
                      setRule({
                        ...rule,
                        reviewerIds: event.target.value ? [event.target.value] : [],
                      })
                    }
                  >
                    <option value="">{t("rule.chooseValidator")}</option>
                    {reviewers.map((member) => (
                      <option
                        key={member.user.id}
                        value={member.user.id}
                        disabled={excluded(member.user.id)}
                      >
                        {excluded(member.user.id)
                          ? t("rule.authorOption", { name: member.user.name })
                          : member.user.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : rule.mode === "business_and_technical" ? (
                <>
                  {reviewerChoices("businessReviewerIds", t("rule.business"))}
                  {reviewerChoices("technicalReviewerIds", t("rule.technical"))}
                </>
              ) : (
                reviewerChoices("reviewerIds", t("rule.people"))
              )}
              <p className="hint">{solo ? t("solo.ruleHint") : t("rule.hint")}</p>
              {ruleStale && (
                <>
                  <output>{labels.ruleStale}</output>
                  <button
                    className="button secondary"
                    type="button"
                    disabled={decisionBlocked}
                    onClick={() =>
                      setRuleDraft((draft) => draft && { ...draft, version: detail.version })
                    }
                  >
                    {labels.useRule}
                  </button>
                </>
              )}
              <button
                className="button secondary"
                type="submit"
                disabled={decisionBlocked || ruleStale}
              >
                {t("rule.save")}
              </button>
            </fieldset>
          </form>
        </details>
      )}
    </section>
  );
}
