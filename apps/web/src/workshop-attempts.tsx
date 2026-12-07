import { type AttemptDto, type ConversationResponse, E2ErrorMessages } from "@crewmunk/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "./api";
import { errorMessage, fmt, t } from "./i18n";
import { createWorkshopClient } from "./workshop-api";
import { reserveWait } from "./workshop-values";

type Props = {
  projectId: string;
  conversationId: string;
  attempts: AttemptDto[];
  disabled: boolean;
  scopeSignal: AbortSignal;
  onRefused(cause: unknown): void;
  onAttempt(attempt: AttemptDto): void;
  onDetail(detail: ConversationResponse): void;
};
export function WorkshopAttempts({
  projectId,
  conversationId,
  attempts,
  disabled,
  scopeSignal,
  onRefused,
  onAttempt,
  onDetail,
}: Props) {
  const [waitingId, setWaitingId] = useState("");
  const [cancellingId, setCancellingId] = useState("");
  const [refreshingId, setRefreshingId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  const cancelButtons = useRef(new Map<string, HTMLButtonElement>());
  const usedWait = useRef(new Set<string>());
  const waiting = useRef<{ id: string; controller: AbortController } | null>(null);
  const cancelling = useRef(false);
  const refreshing = useRef(false);
  const generation = useRef(0);
  const context = useMemo(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([scopeSignal, controller.signal]);
    return { conversationId, controller, signal, client: createWorkshopClient(projectId, signal) };
  }, [projectId, conversationId, scopeSignal]);
  useEffect(
    () => () => {
      generation.current++;
      context.controller.abort();
      waiting.current?.controller.abort();
    },
    [context],
  );
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  function current(version: number) {
    return version === generation.current && !context.signal.aborted;
  }
  function failure(cause: unknown) {
    if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
      context.controller.abort();
      waiting.current?.controller.abort();
      setNotice("");
      onRefused(cause);
    } else setError(cause instanceof ApiError ? cause.message : t("workshop.stateUnverified"));
  }
  function bound(expected: AttemptDto, received: AttemptDto) {
    if (received.id !== expected.id || received.requestKey !== expected.requestKey)
      throw new ApiError(0, "UNAVAILABLE", t("workshop.mismatchAttempt"));
  }
  async function adopt(attempt: AttemptDto, version: number) {
    if (!current(version)) return;
    onAttempt(attempt);
    if (attempt.state !== "running") {
      const fresh = await context.client.conversation(conversationId);
      if (!current(version)) return;
      if (fresh.conversation.id !== conversationId || fresh.conversation.projectId !== projectId)
        throw new ApiError(0, "UNAVAILABLE", t("workshop.mismatchTopic"));
      onDetail(fresh);
    }
  }
  async function wait(attempt: AttemptDto) {
    if (
      disabled ||
      cancelling.current ||
      refreshing.current ||
      context.signal.aborted ||
      !reserveWait(usedWait.current, waiting.current !== null, attempt)
    )
      return;
    const controller = new AbortController();
    const version = generation.current;
    const operation = { id: attempt.id, controller };
    waiting.current = operation;
    setWaitingId(attempt.id);
    setError("");
    setNotice("");
    try {
      const response = await context.client.waitAttempt(
        conversationId,
        attempt.id,
        controller.signal,
      );
      if (!current(version) || controller.signal.aborted) return;
      bound(attempt, response.attempt);
      await adopt(response.attempt, version);
      if (current(version))
        setNotice(
          response.attempt.state === "running"
            ? t("workshop.waitStillRunning")
            : t("workshop.terminalReceived"),
        );
    } catch (cause) {
      if (current(version) && !controller.signal.aborted) failure(cause);
    } finally {
      if (waiting.current === operation) {
        waiting.current = null;
        if (!context.signal.aborted) setWaitingId("");
      }
    }
  }
  async function cancel(attempt: AttemptDto) {
    if (disabled || cancelling.current || refreshing.current || context.signal.aborted) return;
    cancelling.current = true;
    const version = ++generation.current;
    setCancellingId(attempt.id);
    setError("");
    setNotice("");
    try {
      const response = await context.client.cancelAttempt(conversationId, attempt.id);
      if (!current(version)) return;
      bound(attempt, response.attempt);
      await adopt(response.attempt, version);
      if (current(version)) setNotice(t("workshop.cancelReceived"));
    } catch (cause) {
      if (current(version)) failure(cause);
    } finally {
      cancelling.current = false;
      if (current(version)) setCancellingId("");
    }
  }
  function stopWaiting() {
    const operation = waiting.current;
    if (!operation || cancelling.current || context.signal.aborted) return;
    generation.current++;
    waiting.current = null;
    setWaitingId("");
    operation.controller.abort();
    cancelButtons.current.get(operation.id)?.focus();
    setNotice(t("workshop.waitStopped"));
  }
  async function refresh(attempt: AttemptDto) {
    if (
      disabled ||
      refreshing.current ||
      cancelling.current ||
      waiting.current ||
      context.signal.aborted
    )
      return;
    refreshing.current = true;
    const version = ++generation.current;
    setRefreshingId(attempt.id);
    setError("");
    setNotice("");
    try {
      const response = await context.client.attempt(conversationId, attempt.id);
      if (!current(version)) return;
      bound(attempt, response.attempt);
      await adopt(response.attempt, version);
      if (current(version)) setNotice(t("workshop.refreshed"));
    } catch (cause) {
      if (current(version)) failure(cause);
    } finally {
      refreshing.current = false;
      if (current(version)) setRefreshingId("");
    }
  }
  return (
    <section className="workshop-detail-section" aria-labelledby="workshop-attempts-title">
      <h4 id="workshop-attempts-title">{t("workshop.attempts")}</h4>
      <p className="hint">{t("workshop.attemptsHint")}</p>
      {error && (
        <div className="error" role="alert" tabIndex={-1} ref={alert}>
          {error}
        </div>
      )}
      {notice && <output className="hint">{notice}</output>}
      {attempts.length === 0 && <p className="hint">{t("workshop.noAttempt")}</p>}
      <ol className="workshop-messages">
        {attempts.map((attempt) => {
          const provenance = attempt.message?.provenance;
          return (
            <li key={attempt.id}>
              <p className="workshop-text">
                {t("workshop.attempt")} <code>{attempt.id}</code>
              </p>
              <p>
                {t("workshop.stateReceived", {
                  state: t(`workshop.attemptState.${attempt.state}`),
                })}
              </p>
              <p className="hint">
                {t("workshop.admittedAt")}{" "}
                <time dateTime={attempt.admittedAt}>
                  {fmt.dateTime(Date.parse(attempt.admittedAt))}
                </time>
              </p>
              {attempt.state === "running" && (
                <div className="stack workshop-attempt-actions">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={
                      disabled ||
                      waitingId !== "" ||
                      cancellingId !== "" ||
                      refreshingId !== "" ||
                      usedWait.current.has(attempt.id)
                    }
                    onClick={() => void wait(attempt)}
                  >
                    {t("workshop.wait")}
                  </button>
                  <button
                    type="button"
                    className="button danger"
                    ref={(button) => {
                      if (button) cancelButtons.current.set(attempt.id, button);
                      else cancelButtons.current.delete(attempt.id);
                    }}
                    disabled={disabled || cancellingId !== "" || refreshingId !== ""}
                    onClick={() => void cancel(attempt)}
                  >
                    {t("workshop.cancelAttempt")}
                  </button>
                  {waitingId === attempt.id && (
                    <>
                      <output className="hint">{t("workshop.waiting")}</output>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={cancellingId !== ""}
                        onClick={stopWaiting}
                      >
                        {t("workshop.stopWait")}
                      </button>
                    </>
                  )}
                  {usedWait.current.has(attempt.id) && waitingId !== attempt.id && (
                    <p className="hint">{t("workshop.waitUsed")}</p>
                  )}
                </div>
              )}
              <button
                type="button"
                className="button secondary"
                disabled={
                  disabled || waitingId !== "" || cancellingId !== "" || refreshingId !== ""
                }
                onClick={() => void refresh(attempt)}
              >
                {t("workshop.refreshState")}
              </button>
              {attempt.finishedAt && (
                <p className="hint">
                  {t("workshop.finishedAt")}{" "}
                  <time dateTime={attempt.finishedAt}>
                    {fmt.dateTime(Date.parse(attempt.finishedAt))}
                  </time>
                </p>
              )}
              {attempt.errorCode && (
                <p className="hint">
                  {errorMessage(attempt.errorCode, E2ErrorMessages[attempt.errorCode])}
                </p>
              )}
              {attempt.message && <pre className="workshop-text">{attempt.message.text}</pre>}
              {provenance && (
                <div className="workshop-text">
                  <p>{t("workshop.provenance")}</p>
                  <p>
                    {t("workshop.profile", {
                      profile: provenance.profileId,
                      version: provenance.profileVersion,
                    })}
                  </p>
                  <p>
                    {t("workshop.manifest")} <code>{provenance.manifestHash}</code>
                  </p>
                  <p>{t("workshop.externalCalls", { count: provenance.externalCalls })}</p>
                  <p>{t("workshop.tokensUnknown")}</p>
                  <p>
                    {t("workshop.localSpend", {
                      amount: fmt.eur(Number(provenance.localExternalSpendEur)),
                    })}
                  </p>
                  <p className="hint">{t("workshop.spendHint")}</p>
                  {provenance.citations.length === 0 ? (
                    <p className="hint">{t("workshop.noCitation")}</p>
                  ) : (
                    <ul>
                      {provenance.citations.map((citation) => (
                        <li key={`${citation.sourceId}:${citation.version}`}>
                          {t("workshop.citation", {
                            source: citation.sourceId,
                            version: citation.version,
                          })}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
