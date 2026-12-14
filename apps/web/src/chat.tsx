import type {
  ChatConversationDto,
  ChatDraftDto,
  ChatIrisMode,
  ChatMessageDto,
  ChatMessageResponse,
  ChatSearchResponse,
  ChatSummaryDto,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "./api";
import { createChatClient } from "./chat-api";
import { chatSheet, draftPanels, observeWidth } from "./chat-layout";
import {
  type ChatDelete,
  ChatHeading,
  type ChatPick,
  type ChatSearchState,
  ChatView,
  type ChatViewHandlers,
  deleteControl,
  turnFrom,
} from "./chat-view";
import { t } from "./i18n";
import {
  type ChatPanels,
  chooseChatPanels,
  savedChatPanels,
  savedExpertMulti,
} from "./preferences";

type Props = {
  projectId: string;
  projectName: string;
  userId: string;
  /** Decisions waiting on the reader (Review); undefined when unknown. */
  needsYou?: number | undefined;
  /** project.submit_requests: without it Chat offers no way to write a request. */
  canSubmit: boolean;
  onReview: () => void;
  /** Leaves Chat for the Requests list, where the request is written (nothing is carried over). */
  onWriteRequest: () => void;
  onOpenRequest: (id: string) => void;
  onFailure: (cause: unknown, projectId: string) => void;
  /** Chat opens because Back or Esc returned here: the focus goes to the control it left, not the title. */
  returning?: boolean;
};

/** Why the server kept an item it was asked to delete (409), or null for any other failure. */
export function deleteOutcome(kind: ChatDelete["kind"], cause: unknown) {
  if (!(cause instanceof ApiError) || cause.status !== 409) return null;
  return t(kind === "draft" ? "chat.draftKept" : "chat.conversationKept");
}

type Thread = {
  conversation: ChatConversationDto;
  messages: ChatMessageDto[];
  hasEarlier: boolean;
  hasLater: boolean;
  iris: ChatIrisMode;
  summary: ChatSummaryDto | null;
};

/**
 * The open thread once a message is sent: the message and Iris's reply join it (M2 lot 2), unless
 * it is a window into older messages; a refusal updates the mode tag's reason; a summary the
 * reply's request made replaces the one shown (M2 lot 3).
 */
export function threadAfterSend(old: Thread, { message, iris, summary }: ChatMessageResponse) {
  const added = iris.status === "replied" ? [message, iris.reply] : [message];
  return {
    ...old,
    messages: old.hasLater
      ? old.messages
      : [...old.messages, ...added.filter((m) => !old.messages.some((known) => known.id === m.id))],
    iris:
      old.iris.mode === "model" && (iris.status === "refused" || iris.status === "replied")
        ? { ...old.iris, refusal: iris.status === "refused" ? iris.reason : null }
        : old.iris,
    summary: summary ?? old.summary,
  } satisfies Thread;
}

// P3 lot D: a card still sending is read again until it leaves that state, so a reopened thread
// never keeps "Sending…" after the server finished, or after a lost send turned checkable.
export const WRITE_RECHECK_MS = 5_000;
/** The sequence to read around while one of the loaded cards is still sending, else undefined. */
export const sendingAround = (messages: ChatMessageDto[]) =>
  messages.find((m) => m.write?.state === "sending")?.sequence;
/** The loaded messages, each sending card taking the newer state the server read gave it. */
export function withSettledWrites(old: Thread, read: ChatMessageDto[]) {
  const writes = new Map(read.flatMap((m) => (m.write ? [[m.id, m.write] as const] : [])));
  return {
    ...old,
    messages: old.messages.map((m) => {
      const write = writes.get(m.id);
      return m.write?.state === "sending" && write && write.state !== "sending"
        ? { ...m, write }
        : m;
    }),
  } satisfies Thread;
}

// P3 lot F: the server posts a due reminder or scheduled question, and Iris's answer, into the
// person's main thread while it may be open: its end is read again now and then.
export const SCHEDULED_RECHECK_MS = 30_000;
/**
 * The page to read on with: after the last message of the loaded run with no gap. A send adds its
 * own message and reply at once, so a message posted just before them is not loaded yet; reading
 * on from the gap's start fetches it. An empty thread reads its newest page (no cursor: the API
 * takes no `after=0`).
 */
export function readOnFrom(messages: { sequence: number }[]): { after?: number } {
  for (let i = 0; i + 1 < messages.length; i++)
    if ((messages[i + 1]?.sequence ?? 0) !== (messages[i]?.sequence ?? 0) + 1)
      return { after: messages[i]?.sequence ?? 0 };
  const last = messages.at(-1);
  return last ? { after: last.sequence } : {};
}
/** The thread with the messages read after that point, known ids kept once, in order. */
export function withNewMessages(
  old: Thread,
  next: { messages: ChatMessageDto[]; hasLater: boolean },
) {
  if (old.hasLater) return old;
  const fresh = next.messages.filter((m) => !old.messages.some((known) => known.id === m.id));
  return fresh.length
    ? ({
        ...old,
        hasLater: next.hasLater,
        messages: [...old.messages, ...fresh].sort((a, b) => a.sequence - b.sequence),
      } satisfies Thread)
    : old;
}

/** The conversation whose messages the server searches: the open one, unless Expert asks for all. */
export const searchConversation = (expert: boolean, scope: "this" | "all", currentId: string) =>
  expert && scope === "all" ? undefined : currentId;

/** Null when the picked message is on screen (or none is picked); else the window to load. */
export function windowFor(
  loaded: { conversationId: string; messages: { id: string }[] },
  { conversationId, messageId, sequence }: ChatPick,
) {
  if (!messageId || sequence === undefined) return null;
  if (conversationId === loaded.conversationId && loaded.messages.some((m) => m.id === messageId))
    return null;
  return { conversationId, around: sequence };
}

/**
 * D32 Chat: the signed-in person's own thread with Iris for one project, over the private Chat
 * routes. The Expert preference (several conversations) is read once, when Chat opens.
 */
export function ChatScreen({
  projectId,
  projectName,
  userId,
  needsYou,
  canSubmit,
  onReview,
  onWriteRequest,
  onOpenRequest,
  onFailure,
  returning = false,
}: Props) {
  // Read once: the answer of a later render must not take the focus back.
  const [keepFocus] = useState(returning);
  const [expert] = useState(() => savedExpertMulti(userId));
  const [panels, setPanels] = useState(() => savedChatPanels(userId));
  const [conversations, setConversations] = useState<ChatConversationDto[]>([]);
  const [mainId, setMainId] = useState("");
  const [thread, setThread] = useState<Thread | null>(null);
  const [drafts, setDrafts] = useState<ChatDraftDto[]>([]);
  const [focusDraftId, setFocusDraftId] = useState<string | null>(null);
  const [search, setSearch] = useState<ChatSearchState>({
    open: false,
    query: "",
    scope: "this",
    result: null,
  });
  const [share, setShare] = useState<ChatDraftDto | null>(null);
  const [composer, setComposer] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [scrollTo, setScrollTo] = useState("");
  const [confirm, setConfirm] = useState<ChatDelete | null>(null);
  const [notice, setNotice] = useState("");
  // A repeated send of the same text keeps its request key, so the server never stores it twice.
  const replay = useRef<{ kind: string; value: string; requestKey: string } | null>(null);
  const generation = useRef(0);
  const inflight = useRef(0);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  const measured = useRef(false);
  const scope = useMemo(() => {
    const controller = new AbortController();
    return { controller, client: createChatClient(projectId, controller.signal) };
  }, [projectId]);

  const run = useCallback(
    // Reads supersede each other; a write always applies, so a saved message or draft is never lost.
    async <T,>(operation: () => Promise<T>, apply: (value: T) => void, write = false) => {
      const current = write ? generation.current : ++generation.current;
      const stale = () => !write && current !== generation.current;
      inflight.current++;
      setPending(true);
      setError("");
      try {
        const value = await operation();
        if (!stale() && !scope.controller.signal.aborted) apply(value);
      } catch (cause) {
        if (stale() || scope.controller.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          scope.controller.abort();
          onFailure(cause, projectId);
        } else setError(cause instanceof ApiError ? cause.message : t("chat.unavailable"));
      } finally {
        inflight.current--;
        if (inflight.current === 0 && !scope.controller.signal.aborted) setPending(false);
      }
    },
    [scope, onFailure, projectId],
  );
  const key = (kind: string, value: string) => {
    if (replay.current?.kind !== kind || replay.current.value !== value)
      replay.current = { kind, value, requestKey: crypto.randomUUID() };
    return replay.current.requestKey;
  };

  const open = useCallback(
    async (id: string, around?: number) => {
      const detail = await scope.client.conversation(id, { around });
      return {
        conversation: detail.conversation,
        messages: detail.messages,
        hasEarlier: detail.hasEarlier,
        hasLater: detail.hasLater,
        iris: detail.iris,
        summary: detail.summary,
      } satisfies Thread;
    },
    [scope],
  );

  useEffect(() => {
    void run(
      async () => {
        const list = await scope.client.conversations();
        const [first, all] = await Promise.all([
          open(list.defaultConversationId),
          scope.client.drafts(),
        ]);
        return { list, first, all };
      },
      ({ list, first, all }) => {
        setConversations(list.conversations);
        setMainId(list.defaultConversationId);
        setThread(first);
        setDrafts(all.drafts);
      },
    );
    return () => {
      generation.current++;
      scope.controller.abort();
    };
  }, [run, open, scope]);

  // A sending card is read again, quietly: a failed read waits for the next one.
  const threadId = thread?.conversation.id;
  const around = thread ? sendingAround(thread.messages) : undefined;
  useEffect(() => {
    if (!threadId || around === undefined) return;
    const timer = setInterval(() => {
      scope.client.conversation(threadId, { around }).then(
        ({ messages }) => {
          if (scope.controller.signal.aborted) return;
          setThread((old) =>
            old?.conversation.id === threadId ? withSettledWrites(old, messages) : old,
          );
        },
        () => {},
      );
    }, WRITE_RECHECK_MS);
    return () => clearInterval(timer);
  }, [scope, threadId, around]);

  // The main thread, open at its end, picks up what a schedule posted: quietly, a failed read
  // waits for the next one.
  const atEnd = thread !== null && !thread.hasLater && threadId === mainId;
  const last = thread ? readOnFrom(thread.messages).after : undefined;
  useEffect(() => {
    if (!threadId || !atEnd) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      scope.client.conversation(threadId, last === undefined ? {} : { after: last }).then(
        (next) => {
          if (scope.controller.signal.aborted) return;
          setThread((old) =>
            old?.conversation.id === threadId ? withNewMessages(old, next) : old,
          );
        },
        () => {},
      );
    }, SCHEDULED_RECHECK_MS);
    return () => clearInterval(timer);
  }, [scope, threadId, atEnd, last]);

  // Panels are sheets when the open ones do not fit beside the thread (chat-layout.ts).
  const loaded = thread !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the page element is replaced when the first thread arrives.
  useEffect(() => {
    const page = document.getElementById("chat");
    if (!page) return;
    return observeWidth(page, (next) => {
      setWidth(next);
      // A saved open panel that does not fit is not restored on load.
      if (!measured.current)
        setPanels((saved) => (chatSheet(next, saved) ? { left: false, right: false } : saved));
      measured.current = true;
    });
  }, [loaded]);

  // Scrolls once the chosen message or card is on screen.
  useEffect(() => {
    if (!scrollTo) return;
    document.getElementById(scrollTo)?.scrollIntoView({ block: "center" });
    setScrollTo("");
  }, [scrollTo]);

  // Opening Chat, and its first thread arriving, both leave the focus on the page title.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each change of `loaded`.
  useEffect(() => {
    if (!keepFocus) document.getElementById("chat-title")?.focus();
  }, [loaded]);

  const showThread = (id: string, then?: string, around?: number) =>
    run(
      () => open(id, around),
      (next) => {
        setThread(next);
        if (then) setScrollTo(then);
      },
    );
  const choosePanels = (next: ChatPanels) => {
    setPanels(next);
    chooseChatPanels(next, userId);
  };

  if (!thread) {
    return (
      <section id="chat" className="work-section chat" aria-labelledby="chat-title">
        <ChatHeading project={projectName} />
        {error ? (
          <div className="error" role="alert">
            {error}
          </div>
        ) : (
          pending && <output className="hint">{t("chat.loading")}</output>
        )}
      </section>
    );
  }

  const current = thread.conversation;
  const pick = (picked: ChatPick) => {
    const { conversationId, messageId, draftId } = picked;
    setSearch((state) => ({ ...state, open: false }));
    // L6 (D46): choosing a draft opens its panel, which holds the draft in place of its thread card.
    if (draftId) {
      setFocusDraftId(draftId);
      if (!panels.right) choosePanels(draftPanels(panels, width));
    }
    const target = messageId ? `chat-turn-${messageId}` : "";
    // M2 lot 3: a message older than the loaded page opens in a window around it.
    const opening = windowFor({ conversationId: current.id, messages: thread.messages }, picked);
    if (conversationId === current.id) {
      if (opening) void showThread(current.id, target, opening.around);
      else if (target) setScrollTo(target);
    } else if (expert) void showThread(conversationId, target, opening?.around);
    // Expert off: the other conversations are kept but not listed, so their messages cannot be
    // opened; their drafts still can, in the Draft panel.
  };

  // The server scopes and pages the messages; `before` continues after the last result shown.
  const runSearch = (within: "this" | "all", before?: string) => {
    const query = search.query.trim();
    if (!query) return;
    const conversationId = searchConversation(expert, within, current.id);
    void run(
      () => scope.client.search(query, before ? { conversationId, before } : { conversationId }),
      (page: ChatSearchResponse) =>
        setSearch((state) => ({
          ...state,
          result:
            before && state.result
              ? {
                  ...page,
                  messages: [...state.result.messages, ...page.messages],
                  drafts: state.result.drafts,
                }
              : page,
        })),
    );
  };

  // One more page of the thread, before its first message or after its last; known ids are kept once.
  const page = (cursor: { before: number } | { after: number }) =>
    void run(
      () => scope.client.conversation(current.id, cursor),
      (next) =>
        setThread((old) => {
          if (!old) return old;
          const fresh = next.messages.filter(
            (m) => !old.messages.some((known) => known.id === m.id),
          );
          return "before" in cursor
            ? { ...old, hasEarlier: next.hasEarlier, messages: [...fresh, ...old.messages] }
            : { ...old, hasLater: next.hasLater, messages: [...old.messages, ...fresh] };
        }),
    );
  const on: ChatViewHandlers = {
    panels: choosePanels,
    search: (open) => setSearch((state) => ({ ...state, open })),
    query: (query) => setSearch((state) => ({ ...state, query, result: null })),
    // A new scope reads the server again: the results of the other scope no longer apply.
    scope: (next) => {
      setSearch((state) => ({ ...state, scope: next, result: null }));
      runSearch(next);
    },
    runSearch: () => runSearch(search.scope),
    moreResults: () => runSearch(search.scope, search.result?.messages.at(-1)?.id),
    pick,
    earlier: () => {
      const first = thread.messages[0];
      if (first) page({ before: first.sequence });
    },
    later: () => {
      const last = thread.messages.at(-1);
      if (last) page({ after: last.sequence });
    },
    focusDraft: setFocusDraftId,
    openReview: onReview,
    openRequest: onOpenRequest,
    composer: setComposer,
    send: () => {
      const text = composer;
      if (text.trim() === "") return;
      const requestKey = key("message", `${current.id}:${text}`);
      void run(
        () => scope.client.addMessage(current.id, { requestKey, text }),
        (sent) => {
          const { message, iris } = sent;
          // A window into older messages does not reach the newest: open the newest page instead.
          if (thread.hasLater) void showThread(message.conversationId, `chat-turn-${message.id}`);
          setThread((old) =>
            old && old.conversation.id === message.conversationId
              ? threadAfterSend(old, sent)
              : old,
          );
          if (iris.status === "failed") setError(t(`chat.irisFailed.${iris.cost}`));
          if (iris.status === "pending") setError(t("chat.irisPending"));
          setComposer("");
          replay.current = null;
          setScrollTo(`chat-turn-${message.id}`);
        },
        true,
      );
    },
    draftTitle: setDraftTitle,
    startDraft: () => {
      const title = draftTitle.trim();
      if (!title) return;
      const requestKey = key("draft", `${current.id}:${title}`);
      void run(
        () => scope.client.createDraft(current.id, { requestKey, title }),
        ({ draft }) => {
          setDrafts((old) => (old.some((d) => d.id === draft.id) ? old : [draft, ...old]));
          setFocusDraftId(draft.id);
          choosePanels(draftPanels(panels, width));
          setDraftTitle("");
          replay.current = null;
        },
        true,
      );
    },
    shareOpen: (id) => setShare(drafts.find((draft) => draft.id === id) ?? null),
    shareClose: () => setShare(null),
    shareContinue: () => {
      setShare(null);
      onWriteRequest();
    },
    newConversation: () => {
      const title = t("chat.newConversationName", { number: conversations.length + 1 });
      const requestKey = key("conversation", title);
      void run(
        async () => {
          const created = await scope.client.createConversation({ requestKey, title });
          const [list, next] = await Promise.all([
            scope.client.conversations(),
            open(created.conversation.id),
          ]);
          return { list, next };
        },
        ({ list, next }) => {
          setConversations(list.conversations);
          setThread(next);
          replay.current = null;
        },
        true,
      );
    },
    pickConversation: (id) => void showThread(id),
    decideWrite: (writeId, confirm) =>
      void run(
        () => scope.client.decideWrite(writeId, confirm),
        ({ write }) =>
          setThread((current) =>
            current
              ? {
                  ...current,
                  messages: current.messages.map((message) =>
                    message.write?.id === write.id ? { ...message, write } : message,
                  ),
                }
              : current,
          ),
        true,
      ),
    askDelete: (kind, id) => {
      setNotice("");
      setConfirm((open) => (open?.id === id ? null : { kind, id }));
    },
    cancelDelete: () => {
      // The focus goes back to Delete before the confirmation it sits in goes away.
      if (confirm) document.getElementById(deleteControl(confirm))?.focus();
      setConfirm(null);
    },
    confirmDelete: () => {
      const target = confirm;
      if (!target || inflight.current > 0) return;
      void run(
        async () => {
          let kept: string | null = null;
          try {
            if (target.kind === "draft") await scope.client.deleteDraft(target.id);
            else await scope.client.deleteConversation(target.id);
          } catch (cause) {
            // 404: it is already gone (another tab); the lists read next say so.
            if (!(cause instanceof ApiError && cause.status === 404)) {
              kept = deleteOutcome(target.kind, cause);
              if (kept === null) throw cause;
            }
          }
          const [all, list] = await Promise.all([
            scope.client.drafts(),
            target.kind === "conversation" ? scope.client.conversations() : null,
          ]);
          // A kept conversation is read again (it was written to meanwhile); a deleted one gives way
          // to Main.
          const next = list ? await open(kept ? target.id : list.defaultConversationId) : null;
          return { kept, all, list, next };
        },
        ({ kept, all, list, next }) => {
          // A kept item no longer offers Delete once read again: the title holds the focus either way.
          document.getElementById("chat-title")?.focus();
          setConfirm(null);
          setDrafts(all.drafts);
          if (list) {
            setConversations(list.conversations);
            setMainId(list.defaultConversationId);
          }
          if (next) setThread(next);
          setNotice(
            kept ?? t(target.kind === "draft" ? "chat.draftDeleted" : "chat.conversationDeleted"),
          );
        },
        true,
      );
    },
  };

  return (
    <ChatView
      projectName={projectName}
      expert={expert}
      panels={panels}
      // Expert off: only Main is shown and used, whatever else is stored.
      conversations={expert ? conversations : conversations.filter((c) => c.id === mainId)}
      current={current}
      turns={thread.messages.map(turnFrom)}
      hasEarlier={thread.hasEarlier}
      hasLater={thread.hasLater}
      summary={thread.summary}
      drafts={drafts}
      focusDraftId={focusDraftId}
      canWrite={canSubmit}
      sheet={chatSheet(width, panels)}
      needsYou={needsYou}
      search={search}
      share={share}
      composer={composer}
      draftTitle={draftTitle}
      busy={pending}
      error={error}
      confirm={confirm}
      notice={notice}
      iris={thread.iris}
      on={on}
    />
  );
}
