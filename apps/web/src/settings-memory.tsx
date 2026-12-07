import type { ChatMemoryResponse } from "@crewmunk/contracts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ApiError } from "./api";
import { type ChatClient, createChatClient } from "./chat-api";
import { fmt, t } from "./i18n";
import { Switch } from "./settings-expert";
import "./settings-memory.css";

// Settings › Memory (D32 personal-memory addendum, DIRECTION §10b): the signed-in person's notes in
// this project, each with the message it came from. The server decides who reads them (the owner
// only) and whether learning runs; this screen shows what it answers and asks it for each change.

export type MemoryLoad =
  | { state: "loading" }
  /** 403 or 404: not this person's to see here. */
  | { state: "refused" }
  | { state: "unavailable" }
  | { state: "ready"; memory: ChatMemoryResponse };
export type MemoryEdit = { id: string; text: string };
export type MemoryHandlers = {
  toggle: () => void;
  edit: (id: string) => void;
  type: (text: string) => void;
  save: () => void;
  cancel: () => void;
  forget: (id: string) => void;
  ask: () => void;
  keep: () => void;
  forgetAll: () => void;
  reload: () => void;
};

/** The sentence a refused change leaves. */
export function memoryNotice(cause: unknown) {
  if (cause instanceof ApiError && cause.code === "SENSITIVE_CONTENT") return t("memory.sensitive");
  if (cause instanceof ApiError && cause.code === "VALIDATION_ERROR") return t("memory.invalid");
  if (cause instanceof ApiError && cause.code === "NOT_FOUND") return t("memory.gone");
  return cause instanceof ApiError ? cause.message : t("error.UNAVAILABLE");
}

/** Esc closes what it is on (an edit, the question) and never also leaves Settings. */
const onEscape = (close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  close();
};

const editId = (index: number) => `memory-edit-${index}`;

/**
 * The person's message, clamped to a few lines when long, with Show all. The clamp is visual only:
 * the whole text stays in the page for a screen reader.
 */
function Source({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split("\n").length > 4;
  return (
    <>
      <blockquote className={long && !open ? "memory-source memory-clamped" : "memory-source"}>
        {text}
      </blockquote>
      {long && (
        <button
          type="button"
          className="button secondary memory-more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {t(open ? "memory.showLess" : "memory.showAll")}
        </button>
      )}
    </>
  );
}
const sentence = ({ enabled, learning }: ChatMemoryResponse) =>
  t(learning ? "memory.state.learning" : enabled ? "memory.state.idle" : "memory.state.off");

export function MemoryView({
  load,
  notice,
  editing,
  asking = false,
  on,
}: {
  load: MemoryLoad;
  notice: string;
  editing?: MemoryEdit | null;
  asking?: boolean;
  on: MemoryHandlers;
}) {
  if (load.state === "loading") return <output className="hint">{t("memory.loading")}</output>;
  if (load.state === "refused") return <p className="hint">{t("memory.refused")}</p>;
  if (load.state === "unavailable")
    return (
      <div className="memory">
        <p role="alert" className="error">
          {t("memory.unavailable")}
        </p>
        <button type="button" className="button secondary" onClick={on.reload}>
          {t("memory.retry")}
        </button>
      </div>
    );
  const { memory } = load;
  const { notes } = memory;
  return (
    // The Settings layer heads this section (and names its region), so this is not one itself.
    <div className="work-section memory">
      <p>{sentence(memory)}</p>
      <div className="switch-row">
        <div>
          <p className="switch-title" id="memory-learn-title">
            {t("memory.learnTitle")}
          </p>
          <p className="hint" id="memory-learn-hint">
            {t("memory.learnHint")}
          </p>
          {/* Under the switch it reports on; an empty status takes no row of the section. */}
          <output className="hint">{notice}</output>
        </div>
        <Switch id="memory-learn" on={memory.enabled} onToggle={on.toggle} />
      </div>
      <p className="hint">{t("memory.sensitiveRule")}</p>
      <p className="hint">{t("memory.private")}</p>
      <h3>{t("memory.notes")}</h3>
      {notes.length === 0 ? (
        <p className="hint">{t("memory.empty")}</p>
      ) : (
        <ul className="memory-notes">
          {notes.map((note, index) => (
            <li className="memory-note" key={note.id}>
              {editing?.id === note.id ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    on.save();
                  }}
                  onKeyDown={onEscape(on.cancel)}
                >
                  <label className="field">
                    {t("memory.field")}
                    <input
                      type="text"
                      id="memory-field"
                      maxLength={280}
                      autoComplete="off"
                      aria-describedby={notice ? "memory-field-notice" : undefined}
                      value={editing.text}
                      onChange={(event) => on.type(event.currentTarget.value)}
                    />
                  </label>
                  <div className="actions">
                    <button type="submit" className="button primary">
                      {t("memory.save")}
                    </button>
                    <button type="button" className="button secondary" onClick={on.cancel}>
                      {t("memory.cancel")}
                    </button>
                  </div>
                  {/* The status above is announced; this copy shows a refusal where the edit is. */}
                  {notice && (
                    <p className="hint" id="memory-field-notice">
                      {notice}
                    </p>
                  )}
                </form>
              ) : (
                <p className="memory-note-text">{note.text}</p>
              )}
              <p className="hint">
                {t("memory.from", { date: fmt.date(new Date(note.source.createdAt)) })}
              </p>
              <Source text={note.source.text} />
              {editing?.id !== note.id && (
                <div className="actions">
                  <button
                    type="button"
                    className="button secondary"
                    id={editId(index)}
                    aria-label={t("memory.editLabel", { note: note.text })}
                    onClick={() => on.edit(note.id)}
                  >
                    {t("memory.edit")}
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    aria-label={t("memory.forgetLabel", { note: note.text })}
                    onClick={() => on.forget(note.id)}
                  >
                    {t("memory.forget")}
                  </button>
                </div>
              )}
              <details>
                <summary>{t("memory.details")}</summary>
                <dl className="memory-facts">
                  {(
                    [
                      ["memory.detail.note", note.id],
                      ["memory.detail.message", note.source.messageId],
                      ["memory.detail.conversation", note.source.conversationId],
                      ["memory.detail.sequence", fmt.number(note.source.sequence)],
                      ["memory.detail.learned", fmt.dateTime(new Date(note.createdAt))],
                      ["memory.detail.edited", fmt.dateTime(new Date(note.updatedAt))],
                    ] as const
                  ).map(([label, value]) => (
                    <div key={label}>
                      <dt>{t(label)}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            </li>
          ))}
        </ul>
      )}
      {notes.length > 0 && (
        <div onKeyDown={asking ? onEscape(on.keep) : undefined}>
          <button
            type="button"
            className="button danger"
            id="memory-forget-all"
            aria-expanded={asking}
            aria-controls={asking ? "memory-confirm" : undefined}
            onClick={asking ? on.keep : on.ask}
          >
            {t("memory.forgetAll")}
          </button>
          {asking && (
            <fieldset
              className="memory-confirm"
              id="memory-confirm"
              aria-labelledby="memory-confirm-question"
            >
              <p id="memory-confirm-question">
                {t("memory.forgetAllQuestion", { count: notes.length })}
              </p>
              <div className="actions">
                <button type="button" className="button danger" onClick={on.forgetAll}>
                  {t("memory.forgetAllConfirm")}
                </button>
                <button type="button" className="button secondary" onClick={on.keep}>
                  {t("memory.keep")}
                </button>
              </div>
            </fieldset>
          )}
        </div>
      )}
    </div>
  );
}

export type MemoryState = {
  load: MemoryLoad;
  notice: string;
  editing: MemoryEdit | null;
  asking: boolean;
};

/**
 * What the screen does, apart from React: read the memory, then send each change and read it
 * again (the server's answer is what shows). `focus` names the control to focus once the screen
 * shows the answer, since the one acted on may be gone.
 */
export function memoryActions({
  chat,
  signal,
  get,
  set,
  focus,
  onFailure,
}: {
  chat: ChatClient;
  signal: AbortSignal;
  get: () => MemoryState;
  set: (patch: Partial<MemoryState>) => void;
  focus: (id: string) => void;
  /** A lost session leaves, as on every project screen. */
  onFailure: (cause: unknown) => void;
}) {
  let working = false;
  async function read(message = "") {
    try {
      set({ load: { state: "ready", memory: await chat.memory() } });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      const refused = cause instanceof ApiError && [403, 404].includes(cause.status);
      set({ load: { state: refused ? "refused" : "unavailable" } });
    }
    set({ notice: message });
  }
  // One change at a time; a click while one is saving is ignored rather than disabling the control
  // that holds the focus. A refusal says why, and the list is read again either way.
  async function change(call: () => Promise<unknown>, done: string, saved = () => {}) {
    if (working) return;
    working = true;
    set({ notice: t("memory.saving") });
    let message = done;
    try {
      await call();
      saved();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) {
        working = false;
        return onFailure(cause);
      }
      message = memoryNotice(cause);
    }
    await read(message);
    working = false;
  }
  const notes = () => {
    const { load } = get();
    return load.state === "ready" ? load.memory.notes : [];
  };
  const editOf = (id: string) => editId(notes().findIndex((note) => note.id === id));
  // The note, or every note, is gone from the screen: the focus goes to the section heading.
  const toHeading = () => focus("pane-memory-title");
  const on: MemoryHandlers = {
    toggle: () => {
      const { load } = get();
      if (load.state !== "ready") return;
      const next = !load.memory.enabled;
      void change(() => chat.setLearning(next), t(next ? "memory.on" : "memory.off"));
    },
    edit: (id) => {
      const note = notes().find((item) => item.id === id);
      if (!note) return;
      focus("memory-field");
      set({ notice: "", editing: { id, text: note.text } });
    },
    type: (text) => {
      const { editing } = get();
      if (editing) set({ editing: { ...editing, text } });
    },
    // A refused edit stays open with its text, so the person can change it.
    save: () => {
      const { editing } = get();
      if (!editing) return;
      const { id, text } = editing;
      void change(
        () => chat.editNote(id, text),
        t("memory.saved"),
        () => {
          focus(editOf(id));
          set({ editing: null });
        },
      );
    },
    cancel: () => {
      const { editing } = get();
      if (editing) focus(editOf(editing.id));
      set({ editing: null });
    },
    forget: (id) => void change(() => chat.forgetNote(id), t("memory.forgotten"), toHeading),
    ask: () => set({ asking: true }),
    keep: () => {
      focus("memory-forget-all");
      set({ asking: false });
    },
    // A failed delete leaves the notes, and the focus on Forget all.
    forgetAll: () => {
      focus("memory-forget-all");
      set({ asking: false });
      void change(() => chat.forgetAll(), t("memory.allForgotten"), toHeading);
    },
    reload: () => {
      // Try again goes away with the loading line: the focus waits on the section heading.
      toHeading();
      set({ load: { state: "loading" } });
      void read();
    },
  };
  return { read, on };
}

/** Settings › Memory for one project: the actions above, shown by MemoryView. */
export function MemorySettings({
  projectId,
  onFailure,
}: {
  projectId: string;
  onFailure: (cause: unknown) => void;
}) {
  const [state, setState] = useState<MemoryState>({
    load: { state: "loading" },
    notice: "",
    editing: null,
    asking: false,
  });
  const current = useRef(state);
  const [on, setOn] = useState<MemoryHandlers>();
  const focus = useRef("");
  useEffect(() => {
    const controller = new AbortController();
    const actions = memoryActions({
      chat: createChatClient(projectId, controller.signal),
      signal: controller.signal,
      get: () => current.current,
      set: (patch) => {
        current.current = { ...current.current, ...patch };
        setState(current.current);
      },
      focus: (id) => {
        focus.current = id;
      },
      onFailure,
    });
    setOn(actions.on);
    void actions.read();
    return () => controller.abort();
  }, [projectId, onFailure]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after each answer is shown.
  useEffect(() => {
    if (!focus.current) return;
    document.getElementById(focus.current)?.focus();
    focus.current = "";
  }, [state]);
  // Until the actions exist the view shows its loading line, which has no control to act on.
  return <MemoryView {...state} on={on ?? ({} as MemoryHandlers)} />;
}
