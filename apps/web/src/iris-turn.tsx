import type { ChatIrisMode } from "@crewmunk/contracts";
import { Info, Sparkles, TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ChatTurnModel } from "./chat-view";
import { getLocale, t } from "./i18n";

// M2 lot 2: Iris's side of the thread. Its turns take the chosen accent's soft tint (D32); the
// mode says whether replies come from a real model; a refusal says why in words. L6 (D46): the
// names and times are for screen readers, the time shows on hover and when the thread has the
// focus, and the mode is one quiet line in the composer.
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(getLocale(), { hour: "numeric", minute: "2-digit" });

/** One turn of the thread: who and when for screen readers, the time on hover and thread focus. */
export function ChatTurn({ turn }: { turn: ChatTurnModel }) {
  const iris = turn.role === "iris";
  return (
    <article
      className={`chat-turn ${iris ? "chat-iris" : "chat-user"}`}
      id={`chat-turn-${turn.id}`}
    >
      <p className="sr-only">
        {t("chat.turnLabel", {
          who: iris ? t("chat.iris") : t("chat.you"),
          time: clock(turn.createdAt),
        })}
      </p>
      <p className="chat-turn-text">{turn.text}</p>
      <time className="chat-turn-time" dateTime={turn.createdAt} aria-hidden="true">
        {clock(turn.createdAt)}
      </time>
    </article>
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
