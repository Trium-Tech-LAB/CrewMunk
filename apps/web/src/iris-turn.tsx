import {
  APP_OPERATIONS,
  type ChatIrisMode,
  PROJECT_APPS,
  type ProjectApp,
} from "@crewmunk/contracts";
import { AlarmClock, Info, Sparkles, TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ChatTurnModel } from "./chat-view";
import { type MessageKey, fmt, getLocale, t } from "./i18n";

// M2 lot 2: Iris's side of the thread. Its turns take the chosen accent's soft tint (D32); the
// mode says whether replies come from a real model; a refusal says why in words. L6 (D46): the
// names and times are for screen readers, the time shows on hover and when the thread has the
// focus, and the mode is one quiet line in the composer.
// P3 lot F1: a reminder posted this long after its time says when it was due.
const LATE_MS = 5 * 60_000;
const lateBy = (turn: ChatTurnModel) =>
  turn.dueAt ? new Date(turn.createdAt).getTime() - new Date(turn.dueAt).getTime() : 0;
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(getLocale(), { hour: "numeric", minute: "2-digit" });

/** One turn of the thread: who and when for screen readers, the time on hover and thread focus. */
export function ChatTurn({
  turn,
  onDecide,
}: {
  turn: ChatTurnModel;
  onDecide?: (writeId: string, confirm: boolean) => void;
}) {
  const iris = turn.role === "iris";
  const reminder = turn.role === "schedule";
  return (
    <article
      className={`chat-turn ${iris ? "chat-iris" : reminder ? "chat-schedule" : "chat-user"}`}
      id={`chat-turn-${turn.id}`}
    >
      <p className="sr-only">
        {t("chat.turnLabel", {
          who: iris ? t("chat.iris") : reminder ? t("chat.reminder") : t("chat.you"),
          time: clock(turn.createdAt),
        })}
      </p>
      {reminder && (
        <p className="chat-schedule-label" aria-hidden="true">
          <AlarmClock className="iris-icon" />
          {t("chat.reminder")}
        </p>
      )}
      <p className="chat-turn-text">{turn.text}</p>
      {reminder && lateBy(turn) > LATE_MS && turn.dueAt ? (
        <p className="hint">{t("chat.reminderLate", { when: fmt.when(new Date(turn.dueAt)) })}</p>
      ) : null}
      {/* P3 lot F2: a question the person scheduled, posted at its time as their own words. */}
      {turn.role === "user" && turn.dueAt ? (
        <p className="hint">
          <AlarmClock className="iris-icon" aria-hidden="true" /> {t("chat.scheduledQuestion")}
        </p>
      ) : null}
      {turn.role === "user" && turn.scheduleRefusal ? (
        <p className="hint" role="note">
          {t(`chat.irisRefused.${turn.scheduleRefusal}`)}
        </p>
      ) : null}
      {iris && turn.reads?.length ? <IrisReads reads={turn.reads} /> : null}
      {iris && turn.write ? <IrisWrite write={turn.write} onDecide={onDecide} /> : null}
      <time className="chat-turn-time" dateTime={turn.createdAt} aria-hidden="true">
        {clock(turn.createdAt)}
      </time>
    </article>
  );
}

// P3 lot D: the write a reply proposed, as a card: exactly what will be sent, and nothing is
// changed until the person confirms. Confirming again after an unclear outcome checks it first.
type Write = NonNullable<ChatTurnModel["write"]>;
const WRITE_REASONS = [
  "not_allowed",
  "not_connected",
  "not_found",
  "app_refused",
  "limit_reached",
  "unexpected",
];
const text = (value: unknown) => (typeof value === "string" ? value : "");
function IrisWrite({
  write,
  onDecide,
}: {
  write: Write;
  onDecide: ((writeId: string, confirm: boolean) => void) | undefined;
}) {
  const issue = write.operation === "linear.createIssue";
  const known = issue || write.operation === "linear.addComment";
  const title = issue
    ? t("chat.write.createIssue", { team: text(write.input.team) })
    : known
      ? t("chat.write.addComment", { issue: text(write.input.issue) })
      : t("chat.write.other");
  const body = issue ? text(write.input.description) : text(write.input.body);
  const result = write.result;
  return (
    <section className="chat-card chat-write" aria-label={title}>
      <p className="chat-write-title">{title}</p>
      {issue ? <p className="chat-write-name">{text(write.input.title)}</p> : null}
      {body ? <p className="chat-write-body">{body}</p> : null}
      {write.state === "proposed" ? (
        <>
          <p className="hint">{t("chat.write.notYet")}</p>
          <div className="chat-write-actions">
            <button type="button" className="primary" onClick={() => onDecide?.(write.id, true)}>
              {t("chat.write.confirm")}
            </button>
            <button type="button" onClick={() => onDecide?.(write.id, false)}>
              {t("chat.write.cancel")}
            </button>
          </div>
        </>
      ) : write.state === "unknown" ? (
        <>
          <p className="hint">{t("chat.write.unknown")}</p>
          <div className="chat-write-actions">
            <button type="button" onClick={() => onDecide?.(write.id, true)}>
              {t("chat.write.check")}
            </button>
          </div>
        </>
      ) : write.state === "done" ? (
        <p className="chat-write-state">
          {t("chat.write.done")}{" "}
          {result?.url ? (
            <a href={result.url} target="_blank" rel="noopener noreferrer">
              {result.identifier ?? t("chat.write.open")}
            </a>
          ) : (
            result?.identifier
          )}
        </p>
      ) : (
        <p className="chat-write-state">
          {write.state === "refused"
            ? t("chat.write.refused", {
                reason: t(
                  (write.reason && WRITE_REASONS.includes(write.reason)
                    ? `chat.write.reason.${write.reason}`
                    : "chat.write.refusedOther") as MessageKey,
                ),
              })
            : t(`chat.write.${write.state}` as MessageKey)}
        </p>
      )}
    </section>
  );
}

// P3 lot C: under a reply, which Apps Iris read for it, and each read on demand.
const READ_OUTCOMES = [
  "ok",
  "not_found",
  "app_refused",
  "limit_reached",
  "unreachable",
  "unexpected",
];
const appOf = (operation: string) => operation.split(".")[0] ?? "";
const appName = (app: string) =>
  Object.hasOwn(PROJECT_APPS, app) ? PROJECT_APPS[app as ProjectApp].name : app;
function IrisReads({ reads }: { reads: NonNullable<ChatTurnModel["reads"]> }) {
  const read = reads.filter((one) => one.outcome === "ok");
  const apps = [...new Set((read.length ? read : reads).map((one) => appOf(one.operation)))];
  const names = apps.map(appName).join(t("chat.reads.and"));
  const label = (operation: string) =>
    t(
      (Object.hasOwn(APP_OPERATIONS, operation)
        ? `chat.reads.op.${operation}`
        : "chat.reads.op.other") as MessageKey,
    );
  return (
    <details className="chat-reads">
      <summary>
        {read.length
          ? t("chat.reads.read", { apps: names })
          : t("chat.reads.tried", { apps: names })}
      </summary>
      <ul>
        {reads.map((one, index) => (
          // The reads of one reply never change: their order is their key.
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list
          <li key={index}>
            {t("chat.reads.line", {
              what: label(one.operation),
              outcome: t(
                (READ_OUTCOMES.includes(one.outcome)
                  ? `chat.reads.${one.outcome}`
                  : "chat.reads.other") as MessageKey,
              ),
            })}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * What replies are here, and why, on demand: the honest mode stays in sight, its sentence opens
 * with the privacy one. Esc closes it from anywhere in the page, not only from its summary.
 */
export function IrisModeNote({ iris }: { iris: ChatIrisMode }) {
  const note = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && note.current) note.current.open = false;
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  const simulated = iris.mode === "simulated";
  const Icon = simulated ? TriangleAlert : Sparkles;
  return (
    <details ref={note} className="chat-mode-note">
      <summary>
        <Icon className="iris-icon" />
        {simulated ? t("chat.mode") : t("chat.modeModel", { model: iris.model })}
        <Info className="iris-icon chat-mode-info" />
      </summary>
      <div className="chat-mode-text">
        <p>{simulated ? t("chat.modeNotice") : t("chat.modeModelNotice")}</p>
        <p>{t("chat.privateNote")}</p>
      </div>
    </details>
  );
}

/**
 * A refusal is never folded away: it shows above the composer. The status element is always
 * there, empty until a refusal, so a polite announcement fires when one is filled in.
 */
export function IrisRefusal({ iris }: { iris: ChatIrisMode }) {
  return (
    <output className="error">
      {iris.mode === "model" && iris.refusal ? t(`chat.irisRefused.${iris.refusal}`) : null}
    </output>
  );
}
