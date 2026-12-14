import type {
  ChatConversationDto,
  ChatDraftDto,
  ChatIrisMode,
  ChatIrisRefusal,
  ChatMessageDto,
  ChatSearchResponse,
  ChatSummaryDto,
} from "@crewmunk/contracts";
import { PanelLeft, Plus, Search, Send, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { isolate, panelFocus } from "./chat-layout";
import { fmt, t } from "./i18n";
import { IrisIcon } from "./iris-navigation";
import { ChatTurn, IrisModeNote, IrisRefusal } from "./iris-turn";
import type { ChatPanels } from "./preferences";
import "./chat.css";

/** One turn of the thread: the person's, or Iris's reply where a real model is on (M2 lot 2). */
export type ChatTurnModel = {
  id: string;
  role: "user" | "iris" | "schedule";
  text: string;
  createdAt: string;
  // P3 lot F1: when a reminder was due.
  dueAt?: string;
  /** P3 lot F2: why Iris did not answer a scheduled question. */
  scheduleRefusal?: ChatIrisRefusal;
  // P3 lot C: what an Iris reply read in the project's Apps first.
  reads?: ChatMessageDto["reads"];
  // P3 lot D: the write it proposed, as a card.
  write?: ChatMessageDto["write"];
};
export type ChatSearchState = {
  open: boolean;
  query: string;
  scope: "this" | "all";
  result: ChatSearchResponse | null;
};
export type ChatPick = {
  conversationId: string;
  messageId?: string;
  /** The picked message's sequence, to open a window around it when it is not loaded. */
  sequence?: number;
  draftId?: string;
};
export type ChatViewHandlers = {
  panels: (panels: ChatPanels) => void;
  search: (open: boolean) => void;
  query: (query: string) => void;
  scope: (scope: "this" | "all") => void;
  runSearch: () => void;
  /** The next page of results (M2 lot 3: the server pages them, 50 at a time). */
  moreResults: () => void;
  pick: (pick: ChatPick) => void;
  earlier: () => void;
  /** The messages after a window opened around an older one. */
  later: () => void;
  focusDraft: (id: string) => void;
  openReview: () => void;
  openRequest: (id: string) => void;
  composer: (text: string) => void;
  send: () => void;
  draftTitle: (title: string) => void;
  startDraft: () => void;
  shareOpen: (id: string) => void;
  shareClose: () => void;
  shareContinue: () => void;
  newConversation: () => void;
  pickConversation: (id: string) => void;
  // D32 addendum: own unshared drafts and own empty conversations, after a confirmation.
  askDelete: (kind: ChatDelete["kind"], id: string) => void;
  cancelDelete: () => void;
  confirmDelete: () => void;
  /** P3 lot D: the answer on a write's card. */
  decideWrite: (writeId: string, confirm: boolean) => void;
};
/** The delete waiting for its confirmation. */
export type ChatDelete = { kind: "draft" | "conversation"; id: string };
export type ChatViewProps = {
  projectName: string;
  /** "Several conversations per project" (Settings › Expert), a client-local preference. */
  expert: boolean;
  panels: ChatPanels;
  conversations: ChatConversationDto[];
  current: ChatConversationDto;
  turns: ChatTurnModel[];
  hasEarlier: boolean;
  /** The loaded messages are a window into older ones: newer messages follow. */
  hasLater?: boolean;
  /** Iris's latest summary of older turns (D32 long threads), shown as its own record. */
  summary?: ChatSummaryDto | null;
  /** Every draft of this person in the project, whichever conversation holds it. */
  drafts: ChatDraftDto[];
  focusDraftId: string | null;
  /** The person may write a request (project.submit_requests). */
  canWrite: boolean;
  /** Panels open as full-width sheets over the thread (the container is too narrow). */
  sheet: boolean;
  /** Decisions waiting on the reader (Review); undefined when unknown. */
  needsYou?: number | undefined;
  search: ChatSearchState;
  share: ChatDraftDto | null;
  composer: string;
  draftTitle: string;
  busy: boolean;
  error: string;
  confirm?: ChatDelete | null;
  /** A polite status after a delete, or why the server kept the item. */
  notice?: string;
  /** Whether Iris replies with a real model here; simulated replies when absent. */
  iris?: ChatIrisMode;
  on: ChatViewHandlers;
};

export const turnFrom = (message: ChatMessageDto): ChatTurnModel => ({
  id: message.id,
  role: message.role,
  text: message.text,
  createdAt: message.createdAt,
  ...(message.reads && { reads: message.reads }),
  ...(message.write && { write: message.write }),
  ...(message.dueAt && { dueAt: message.dueAt }),
  ...(message.scheduleRefusal && { scheduleRefusal: message.scheduleRefusal }),
});

const day = (iso: string) => fmt.date(new Date(iso));
const whoOf = (role: ChatMessageDto["role"]) =>
  role === "iris" ? t("chat.iris") : role === "schedule" ? t("chat.reminder") : t("chat.you");
const nameOf = (conversation: ChatConversationDto) =>
  conversation.isDefault ? t("chat.mainName") : conversation.title;

/** The text with every match of the query wrapped in <mark>, keeping the original casing. */
function highlight(text: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}

/**
 * The Chat's heading: no visible title (D46), but the focus target of navigation, hence focusable.
 * With Expert on it also names the open conversation, which the thread no longer shows.
 */
export function ChatHeading({ project, name }: { project: string; name?: string }) {
  return (
    <h1 id="chat-title" tabIndex={-1} className="sr-only">
      {name === undefined
        ? t("chat.heading", { project })
        : t("chat.headingConversation", { project, name })}
    </h1>
  );
}

function DraftTag({ draft }: { draft: ChatDraftDto }) {
  return draft.state === "shared" ? (
    <span className="outcome-pill" data-outcome="done">
      <IrisIcon name="check" />
      {t("chat.sharedDraft")}
    </span>
  ) : (
    <span className="outcome-pill">
      <IrisIcon name="lock" />
      {t("chat.privateDraft")}
    </span>
  );
}

/** The id of the control a confirmation returns the focus to. */
export const deleteControl = ({ kind, id }: ChatDelete) =>
  kind === "draft" ? `chat-delete-${id}` : "chat-delete-conversation";

function ConfirmDelete({ question, on }: { question: string; on: ChatViewHandlers }) {
  return (
    <fieldset className="chat-confirm" id="chat-confirm" aria-labelledby="chat-confirm-question">
      <p id="chat-confirm-question">{question}</p>
      <div className="chat-actions">
        <button type="button" className="button danger" onClick={on.confirmDelete}>
          {t("chat.deleteConfirm")}
        </button>
        <button type="button" className="button secondary" onClick={on.cancelDelete}>
          {t("chat.deleteKeep")}
        </button>
      </div>
    </fieldset>
  );
}

/** Delete and its confirmation, right under it. */
function DeleteControl({
  target,
  label,
  name,
  question,
  confirm,
  on,
}: {
  target: ChatDelete;
  label: string;
  name?: string;
  question: string;
  confirm?: ChatDelete | null;
  on: ChatViewHandlers;
}) {
  const open = confirm?.kind === target.kind && confirm.id === target.id;
  return (
    <div
      className="chat-delete"
      onKeyDown={(event) => {
        // Esc is Keep, on Delete or in the question; it never also closes the panel around it.
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        on.cancelDelete();
      }}
    >
      <button
        type="button"
        className="button danger"
        id={deleteControl(target)}
        aria-label={name}
        aria-expanded={open}
        aria-controls={open ? "chat-confirm" : undefined}
        onClick={() => on.askDelete(target.kind, target.id)}
      >
        {label}
      </button>
      {open && <ConfirmDelete question={question} on={on} />}
    </div>
  );
}

/** Nothing for a shared draft: it keeps its request's history. */
function DeleteDraft({
  draft,
  confirm,
  on,
}: {
  draft: ChatDraftDto;
  confirm?: ChatDelete | null;
  on: ChatViewHandlers;
}) {
  if (draft.state !== "draft") return null;
  return (
    <DeleteControl
      target={{ kind: "draft", id: draft.id }}
      label={t("chat.deleteDraft")}
      name={t("chat.deleteDraftLabel", { title: draft.title })}
      question={t("chat.deleteDraftQuestion", { title: draft.title })}
      confirm={confirm}
      on={on}
    />
  );
}

function DraftCard({
  draft,
  canWrite,
  confirm,
  on,
}: {
  draft: ChatDraftDto;
  canWrite: boolean;
  confirm?: ChatDelete | null;
  on: ChatViewHandlers;
}) {
  return (
    <article className="chat-card chat-draft-card" id={`chat-draft-${draft.id}`}>
      <DraftTag draft={draft} />
      <h2>{draft.title}</h2>
      <p className="hint">{t("chat.draftCardNote")}</p>
      {canWrite && (
        <button
          type="button"
          className="button secondary"
          onClick={() => on.shareOpen(draft.id)}
          onFocus={() => on.focusDraft(draft.id)}
        >
          {t("chat.shareAsRequest")}
        </button>
      )}
      <DeleteDraft draft={draft} confirm={confirm} on={on} />
    </article>
  );
}

/** A shared draft leaves the thread as one quiet line that points at its request (§11b). */
function SharedUpdate({ draft, on }: { draft: ChatDraftDto; on: ChatViewHandlers }) {
  return (
    <article className="chat-card chat-update" id={`chat-draft-${draft.id}`}>
      <DraftTag draft={draft} />
      <p>{t("chat.sharedUpdate", { title: draft.title })}</p>
      {draft.requestId && (
        <button
          type="button"
          className="button secondary"
          onClick={() => on.openRequest(draft.requestId as string)}
        >
          {t("chat.openRequest")}
        </button>
      )}
    </article>
  );
}

function SharePreview({ draft, on }: { draft: ChatDraftDto; on: ChatViewHandlers }) {
  return (
    <section className="chat-card chat-share" aria-labelledby="chat-share-title">
      <h2 id="chat-share-title">{t("chat.shareTitle", { title: draft.title })}</h2>
      <p className="label">{t("chat.shareReaders")}</p>
      <p>{t("chat.shareReadersText")}</p>
      <p className="label">{t("chat.shareIncluded")}</p>
      <p>{t("chat.shareIncludedText")}</p>
      <p className="label">{t("chat.sharePrivate")}</p>
      <ul className="chat-private-list">
        <li>
          <IrisIcon name="lock" />
          {t("chat.sharePrivateChat")}
        </li>
        <li>
          <IrisIcon name="lock" />
          {t("chat.sharePrivateDraft")}
        </li>
      </ul>
      <div className="chat-actions">
        <button type="button" className="button secondary" onClick={on.shareContinue}>
          {t("chat.shareContinue")}
        </button>
        <button type="button" className="button secondary" onClick={on.shareClose}>
          {t("chat.shareCancel")}
        </button>
      </div>
    </section>
  );
}

function SearchPopover({
  state,
  expert,
  current,
  on,
  field,
}: {
  state: ChatSearchState;
  expert: boolean;
  current: ChatConversationDto;
  on: ChatViewHandlers;
  field: React.RefObject<HTMLInputElement | null>;
}) {
  // M2 lot 3: the server scopes the messages to the open conversation (always with Expert off)
  // and pages them; with Expert off a message elsewhere could not be opened, so none is listed.
  // It returns every matching draft; with Expert on and "This conversation", only this one's are
  // listed, and drafts of other conversations stay reachable in the Draft panel.
  const narrow = expert && state.scope === "this";
  const messages = (state.result?.messages ?? []).filter(
    (m) => expert || m.conversationId === current.id,
  );
  const drafts = (state.result?.drafts ?? []).filter(
    (d) => !narrow || d.conversationId === current.id,
  );
  const count = messages.length + drafts.length;
  return (
    <section id="chat-search" className="chat-search" aria-label={t("chat.search")}>
      <form
        className="chat-search-form"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          on.runSearch();
        }}
      >
        <input
          ref={field}
          type="search"
          value={state.query}
          aria-label={t("chat.searchField")}
          autoComplete="off"
          maxLength={200}
          onChange={(event) => on.query(event.currentTarget.value)}
        />
        <button type="submit" className="button secondary">
          {t("chat.searchGo")}
        </button>
      </form>
      {expert && (
        <fieldset className="chat-scope">
          <legend className="label">{t("chat.searchScope")}</legend>
          {(["this", "all"] as const).map((scope) => (
            <button
              key={scope}
              type="button"
              className="button secondary"
              aria-pressed={state.scope === scope}
              onClick={() => on.scope(scope)}
            >
              {scope === "this" ? t("chat.searchThis") : t("chat.searchAll")}
            </button>
          ))}
        </fieldset>
      )}
      {state.result && (
        <section id="chat-search-results" aria-live="polite">
          <p>{count === 0 ? t("chat.searchNone") : t("chat.searchCount", { count })}</p>
          <ul className="chat-results">
            {messages.map((message) => (
              <li key={message.id}>
                <button
                  type="button"
                  onClick={() =>
                    on.pick({
                      conversationId: message.conversationId,
                      messageId: message.id,
                      sequence: message.sequence,
                    })
                  }
                >
                  <span className="label">
                    {t("chat.turnLabel", {
                      who: whoOf(message.role),
                      time: day(message.createdAt),
                    })}
                  </span>
                  <span>{highlight(message.text, state.query)}</span>
                </button>
              </li>
            ))}
            {drafts.map((draft) => (
              <li key={draft.id}>
                <button
                  type="button"
                  onClick={() =>
                    on.pick({ conversationId: draft.conversationId, draftId: draft.id })
                  }
                >
                  <span className="label">
                    {t("chat.turnLabel", {
                      who: t("chat.searchDraft"),
                      time: day(draft.updatedAt),
                    })}
                  </span>
                  <span>{draft.title}</span>
                </button>
              </li>
            ))}
          </ul>
          {state.result.hasMore && (
            <button type="button" className="button secondary" onClick={on.moreResults}>
              {t("chat.searchMore")}
            </button>
          )}
        </section>
      )}
    </section>
  );
}

export function ChatView(props: ChatViewProps) {
  const { expert, panels, current, drafts, search, share, on } = props;
  const searchButton = useRef<HTMLButtonElement>(null);
  const leftToggle = useRef<HTMLButtonElement>(null);
  const leftClose = useRef<HTMLButtonElement>(null);
  const rightClose = useRef<HTMLButtonElement>(null);
  // A sheet is modal: the rest of the page is inert while it is open. This effect comes before the
  // focus one, so what it gave back is focusable again by the time the focus moves.
  const sheetOpen = props.sheet && (panels.left || panels.right);
  const top = panels.right ? "chat-panel-right" : "chat-panel-left";
  useEffect(() => {
    const sheet = sheetOpen ? document.getElementById(top) : null;
    return sheet ? isolate(sheet) : undefined;
  }, [sheetOpen, top]);
  const before = useRef(panels);
  const wasSheet = useRef(sheetOpen);
  useEffect(() => {
    // `sheet` is already false in the render that closes the last sheet, so it is the render
    // before that must have been one. Focus held on a Close button (going away), fallen to <body>,
    // or inside an index that just closed is "lost": panelFocus says where it goes instead.
    const at = document.activeElement;
    const index = document.getElementById("chat-panel-left");
    const lost =
      !at ||
      at === document.body ||
      at === leftClose.current ||
      at === rightClose.current ||
      (!panels.left && !!index?.contains(at));
    const move = panelFocus({
      was: before.current,
      panels,
      sheet: sheetOpen,
      wasSheet: wasSheet.current,
      lost,
    });
    if (move === "left-close") leftClose.current?.focus();
    else if (move === "right-close") rightClose.current?.focus();
    else if (move === "drafts-icon") leftToggle.current?.focus();
    before.current = panels;
    wasSheet.current = sheetOpen;
  }, [panels, sheetOpen]);
  const searchField = useRef<HTMLInputElement>(null);
  const opened = useRef(search.open);
  useEffect(() => {
    // Opening the popover puts the focus in its field; closing it hands the focus back.
    if (search.open) searchField.current?.focus();
    else if (opened.current) searchButton.current?.focus();
    opened.current = search.open;
  }, [search.open]);

  // The thread fills what is left of the window below it, so the composer sits at the foot: the
  // distance from the page's top to here is measured on mount and on each resize.
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const section = root.current;
    if (!section) return;
    // The thread's own top, below the sticky header: measured from the section, the page ran 44 px
    // past the window.
    const measure = () =>
      section.style.setProperty(
        "--chat-top",
        `${Math.round((section.querySelector(".chat-thread") ?? section).getBoundingClientRect().top + window.scrollY)}px`,
      );
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const iris: ChatIrisMode = props.iris ?? { mode: "simulated" };

  const here = drafts.filter((draft) => draft.conversationId === current.id);
  // Only the open conversation is known to be empty; Main comes back empty anyway, so it is kept.
  const deletable =
    !current.isDefault &&
    props.turns.length === 0 &&
    !props.hasEarlier &&
    !props.hasLater &&
    here.length === 0;
  const focus = drafts.find((draft) => draft.id === props.focusDraftId) ?? here[0] ?? null;
  const items = [
    ...props.turns.map((turn) => ({
      at: turn.createdAt,
      node: <ChatTurn key={turn.id} turn={turn} onDecide={on.decideWrite} />,
    })),
    ...here.flatMap((draft) =>
      draft.state === "shared"
        ? [{ at: draft.createdAt, node: <SharedUpdate key={draft.id} draft={draft} on={on} /> }]
        : panels.right
          ? []
          : [
              {
                at: draft.createdAt,
                node: (
                  <DraftCard
                    key={draft.id}
                    draft={draft}
                    canWrite={props.canWrite}
                    confirm={props.confirm}
                    on={on}
                  />
                ),
              },
            ],
    ),
  ].sort((a, b) => a.at.localeCompare(b.at));
  let lastDay = "";
  const thread = items.flatMap((item) => {
    const label = day(item.at);
    const separator =
      label === lastDay
        ? []
        : [
            <p key={`day-${item.at}`} className="chat-day">
              {label}
            </p>,
          ];
    lastDay = label;
    return [...separator, item.node];
  });
  const toggle = (side: keyof ChatPanels) => on.panels({ ...panels, [side]: !panels[side] });
  const closeDraft = () => {
    toggle("right");
    // Inline, the icon is within reach: the focus goes there before the Close button goes away. A
    // sheet's own effect does it once the page is no longer inert.
    if (!props.sheet) leftToggle.current?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      on.send();
    }
  };

  return (
    <section ref={root} id="chat" className="work-section chat" aria-labelledby="chat-title">
      <ChatHeading project={props.projectName} name={expert ? nameOf(current) : undefined} />
      <header
        className="chat-header"
        inert={sheetOpen}
        onKeyDown={(event) => {
          if (event.key === "Escape" && search.open) on.search(false);
        }}
      >
        {/* With Expert on, the open conversation keeps a quiet name: the thread no longer shows it. */}
        {expert && (
          <p className="chat-conversation" aria-hidden="true">
            {nameOf(current)}
          </p>
        )}
        <div className="chat-controls" role="toolbar" aria-label={t("chat.controls")}>
          {expert && (
            <button
              type="button"
              className="chat-icon"
              aria-label={t("chat.newConversation")}
              disabled={props.busy}
              onClick={on.newConversation}
            >
              <Plus className="iris-icon" />
            </button>
          )}
          <button
            ref={searchButton}
            type="button"
            className="chat-icon"
            aria-label={t("chat.search")}
            aria-expanded={search.open}
            aria-controls="chat-search"
            onClick={() => on.search(!search.open)}
          >
            <Search className="iris-icon" />
          </button>
          <button
            type="button"
            className="chat-icon"
            aria-label={t("chat.panelDrafts")}
            aria-pressed={panels.left}
            aria-controls="chat-panel-left"
            ref={leftToggle}
            onClick={() => toggle("left")}
          >
            <PanelLeft className="iris-icon" />
          </button>
        </div>
        {search.open && (
          <SearchPopover
            state={search}
            expert={expert}
            current={current}
            on={on}
            field={searchField}
          />
        )}
      </header>

      <div
        className="chat-layout"
        data-sheet={props.sheet ? "true" : "false"}
        data-left={panels.left ? "open" : "closed"}
        data-right={panels.right ? "open" : "closed"}
      >
        <aside
          id="chat-panel-left"
          className="chat-panel chat-panel-left"
          aria-labelledby="chat-left-title"
          onKeyDown={(event) => {
            if (event.key === "Escape" && props.sheet) toggle("left");
          }}
        >
          <div className="chat-panel-body">
            <div className="chat-panel-head">
              <h2 id="chat-left-title">{t("chat.panelDraftsTitle")}</h2>
              <button
                type="button"
                className="button secondary chat-close"
                ref={leftClose}
                onClick={() => toggle("left")}
              >
                <X className="iris-icon" />
                {t("chat.close")}
              </button>
            </div>
            <form
              className="chat-new-draft"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                on.startDraft();
              }}
            >
              <input
                value={props.draftTitle}
                maxLength={100}
                autoComplete="off"
                aria-label={t("chat.draftTitleField")}
                placeholder={t("chat.draftTitleField")}
                onChange={(event) => on.draftTitle(event.currentTarget.value)}
              />
              <button
                type="submit"
                className="button secondary"
                disabled={props.busy || props.draftTitle.trim() === ""}
              >
                <Plus className="iris-icon" />
                {t("chat.startDraft")}
              </button>
            </form>
            {props.needsYou !== undefined && props.needsYou > 0 && (
              <button type="button" className="chat-needs" onClick={on.openReview}>
                {t("chat.needsYouCount", { count: props.needsYou })}
              </button>
            )}
            {expert && (
              <>
                <h3 className="label">{t("chat.conversations")}</h3>
                <ul className="chat-list">
                  {props.conversations.map((conversation) => (
                    <li key={conversation.id}>
                      <button
                        type="button"
                        aria-current={conversation.id === current.id ? "true" : undefined}
                        onClick={() => on.pickConversation(conversation.id)}
                      >
                        <strong>{nameOf(conversation)}</strong>
                        <span className="hint">
                          {t("chat.lastActivity", { date: day(conversation.updatedAt) })}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {deletable && (
                  <DeleteControl
                    target={{ kind: "conversation", id: current.id }}
                    label={t("chat.deleteConversation")}
                    question={t("chat.deleteConversationQuestion", { title: current.title })}
                    confirm={props.confirm}
                    on={on}
                  />
                )}
              </>
            )}
            <h3 className="label">{t("chat.fromChat")}</h3>
            {drafts.length === 0 ? (
              <p className="hint">{t("chat.noDrafts")}</p>
            ) : (
              <ul className="chat-list">
                {drafts.map((draft) => (
                  <li key={draft.id}>
                    <button
                      type="button"
                      aria-current={draft.id === focus?.id ? "true" : undefined}
                      onClick={() =>
                        on.pick({ conversationId: draft.conversationId, draftId: draft.id })
                      }
                    >
                      <strong>{draft.title}</strong>
                      <DraftTag draft={draft} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        <section className="chat-thread" inert={sheetOpen}>
          {props.summary && (
            <details className="chat-summary">
              <summary className="label">
                {t("chat.summaryTitle", {
                  from: props.summary.fromSequence,
                  to: props.summary.toSequence,
                })}
              </summary>
              <p className="hint">{t("chat.summaryNote")}</p>
              <p className="chat-turn-text">{props.summary.text}</p>
            </details>
          )}
          {props.hasEarlier && (
            <button
              type="button"
              className="button secondary"
              disabled={props.busy}
              onClick={on.earlier}
            >
              {t("chat.earlier")}
            </button>
          )}
          {/* One tab stop, so a keyboard reader can show every message time (:focus-within). */}
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: see above */}
          <div className="chat-turns" role="log" tabIndex={0} aria-label={t("chat.thread")}>
            {thread.length === 0 ? <p className="hint">{t("chat.empty")}</p> : thread}
          </div>
          {props.hasLater && (
            <button
              type="button"
              className="button secondary"
              disabled={props.busy}
              onClick={on.later}
            >
              {t("chat.later")}
            </button>
          )}
          {share && props.canWrite && <SharePreview draft={share} on={on} />}
          {/* Pinned at the foot of the window. What bears on the next message sits right above it. */}
          <div className="chat-dock">
            {props.error && (
              <div className="error" role="alert">
                {props.error}
              </div>
            )}
            {props.notice && <output className="hint">{props.notice}</output>}
            <IrisRefusal iris={iris} />
            <form
              className="chat-composer"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                on.send();
              }}
            >
              <textarea
                rows={2}
                value={props.composer}
                aria-label={t("chat.composer")}
                aria-describedby="chat-private-note"
                placeholder={t("chat.placeholder")}
                onChange={(event) => on.composer(event.currentTarget.value)}
                onKeyDown={onKey}
              />
              {/* The field's description only: the same sentence is in the disclosure for the eye. */}
              <span id="chat-private-note" hidden>
                {t("chat.privateNote")}
              </span>
              <div className="chat-composer-bar">
                <div className="chat-quiet">
                  <span className="chat-private">
                    <IrisIcon name="lock" />
                    {t("chat.privateShort")}
                  </span>
                  <IrisModeNote iris={iris} />
                </div>
                <button
                  type="submit"
                  className="button primary chat-send"
                  disabled={props.busy || props.composer.trim() === ""}
                >
                  <Send className="iris-icon" />
                  <span className="sr-only">{t("chat.send")}</span>
                </button>
              </div>
            </form>
          </div>
        </section>

        <aside
          id="chat-panel-right"
          className="chat-panel chat-panel-right"
          aria-labelledby="chat-right-title"
          onKeyDown={(event) => {
            if (event.key === "Escape" && panels.right) closeDraft();
          }}
        >
          <div className="chat-panel-body">
            <div className="chat-panel-head">
              <h2 id="chat-right-title">{t("chat.panelDraftTitle")}</h2>
              <button
                type="button"
                className="button secondary chat-close"
                ref={rightClose}
                onClick={closeDraft}
              >
                <X className="iris-icon" />
                {t("chat.close")}
              </button>
            </div>
            {focus ? (
              <div className="chat-focus">
                <DraftTag draft={focus} />
                <h3>{focus.title}</h3>
                <p className="hint">
                  {focus.state === "shared" ? t("chat.draftShared") : t("chat.draftCardNote")}
                </p>
                {focus.state === "draft"
                  ? props.canWrite && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => on.shareOpen(focus.id)}
                      >
                        {t("chat.shareAsRequest")}
                      </button>
                    )
                  : focus.requestId && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => on.openRequest(focus.requestId as string)}
                      >
                        {t("chat.openRequest")}
                      </button>
                    )}
                {panels.right && <DeleteDraft draft={focus} confirm={props.confirm} on={on} />}
                <details>
                  <summary className="label">{t("chat.draftDetails")}</summary>
                  <p className="hint">{t("chat.draftCreated", { date: day(focus.createdAt) })}</p>
                  <p className="hint">
                    {focus.state === "shared" ? t("chat.draftShared") : t("chat.draftNeverShared")}
                  </p>
                </details>
              </div>
            ) : (
              <p className="hint">{t("chat.draftNone")}</p>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
