// M2 lot 2, red first: Iris's turns, the mode and the admission refusals in Chat. Iris speaks on
// the chosen pastel (`chat-iris`, --accent-soft, D32); "Simulated replies" stays while Iris is off;
// a refusal says why in words (no cap, cap reached, frozen, no spending right). L6 (D46): the mode
// is one line in the composer (IrisModeNote), a refusal shows above it (IrisRefusal), and one
// ChatTurn draws the person's turns and Iris's.
import type { ChatIrisMode, ChatIrisRefusal } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChatView, type ChatViewProps, turnFrom } from "../src/chat-view";
import { type Locale, t } from "../src/i18n";
import { ChatTurn, IrisModeNote, IrisRefusal } from "../src/iris-turn";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stamp = "2026-11-29T09:35:00.000Z";
const main = {
  id: uuid(1),
  projectId: uuid(99),
  title: "Main",
  isDefault: true,
  createdAt: stamp,
  updatedAt: stamp,
};
const reply = turnFrom({
  id: uuid(3),
  conversationId: main.id,
  sequence: 2,
  role: "iris",
  text: "The gallery sorts by date first.",
  createdAt: stamp,
});
const mine = turnFrom({
  id: uuid(2),
  conversationId: main.id,
  sequence: 1,
  role: "user",
  text: "How does the gallery sort photos?",
  createdAt: stamp,
});
const model = (refusal: ChatIrisRefusal | null = null): ChatIrisMode => ({
  mode: "model",
  model: "deepseek-v4.1-flash",
  refusal,
});
const handlers = new Proxy({}, { get: () => () => {} }) as ChatViewProps["on"];
const view = (over: Partial<ChatViewProps>) =>
  renderToStaticMarkup(
    <ChatView
      projectName="Studio Lumière gallery"
      expert={false}
      panels={{ left: false, right: false }}
      conversations={[main]}
      current={main}
      turns={[mine, reply]}
      hasEarlier={false}
      drafts={[]}
      focusDraftId={null}
      canWrite
      sheet={false}
      search={{ open: false, query: "", scope: "this", result: null }}
      share={null}
      composer=""
      draftTitle=""
      busy={false}
      error=""
      on={handlers}
      {...over}
    />,
  );

for (const locale of ["en", "fr"] as const) {
  test(`an Iris turn sits on the accent tint and names Iris (${locale})`, () => {
    lang(locale);
    expect(reply.role).toBe("iris");
    const html = renderToStaticMarkup(<ChatTurn turn={reply} />);
    expect(html).toContain('class="chat-turn chat-iris"');
    expect(html).toContain(`id="chat-turn-${reply.id}"`);
    expect(html).toContain(t("chat.iris"));
    expect(html).toContain("The gallery sorts by date first.");
    // The thread renders the person's turn and Iris's turn each in its own style.
    const thread = view({ iris: model() });
    expect(thread).toContain('class="chat-turn chat-user"');
    expect(thread).toContain('class="chat-turn chat-iris"');
  });

  test(`the mode tag says simulated while Iris is off, and names the model when on (${locale})`, () => {
    lang(locale);
    const off = renderToStaticMarkup(<IrisModeNote iris={{ mode: "simulated" }} />);
    expect(off).toContain(t("chat.mode"));
    expect(off).toContain(t("chat.modeNotice"));
    const on = renderToStaticMarkup(<IrisModeNote iris={model()} />);
    expect(on).toContain(t("chat.modeModel", { model: "deepseek-v4.1-flash" }));
    expect(on).toContain(t("chat.modeModelNotice"));
    expect(on).not.toContain(t("chat.mode"));
    // Without a mode from the server the screen stays on simulated replies.
    expect(view({})).toContain(t("chat.mode"));
    expect(view({ iris: model() })).toContain(
      t("chat.modeModel", { model: "deepseek-v4.1-flash" }),
    );
  });

  test(`a refused admission says why, in words, for each reason (${locale})`, () => {
    lang(locale);
    const reasons: ChatIrisRefusal[] = [
      "NO_CAP",
      "CAP_REACHED",
      "BUDGET_FROZEN",
      "NO_SPENDING_RIGHT",
      "ACCOUNT_BUSY",
      "UNKNOWN_COST",
    ];
    const texts = reasons.map((reason) => t(`chat.irisRefused.${reason}`));
    expect(new Set(texts).size).toBe(reasons.length);
    for (const [i, reason] of reasons.entries()) {
      const html = renderToStaticMarkup(<IrisRefusal iris={model(reason)} />);
      expect(html).toContain('<output class="error">');
      expect(html).toContain(texts[i]);
      expect(view({ iris: model(reason) })).toContain(texts[i]);
    }
    // The status element is permanent and empty without a refusal, so a later one is announced.
    expect(renderToStaticMarkup(<IrisRefusal iris={model()} />)).toBe(
      '<output class="error"></output>',
    );
    expect(renderToStaticMarkup(<IrisRefusal iris={{ mode: "simulated" }} />)).toBe(
      '<output class="error"></output>',
    );
  });

  test(`a reply that failed says what happened to its cost, and promises nothing more (${locale})`, () => {
    lang(locale);
    const texts = (["unknown", "not_sent", "settled"] as const).map((cost) =>
      t(`chat.irisFailed.${cost}`),
    );
    expect(new Set(texts).size).toBe(3);
    // An unknown cost stays counted against the cap; no Chat reconciliation exists yet.
    expect(t("chat.irisFailed.unknown")).not.toMatch(/reconcil|rapproch/i);
    expect(t("chat.irisFailed.unknown")).toMatch(/cap|plafond/i);
  });
}

// P3 lot C: under a reply, which Apps Iris read for it, each read on demand; nothing under the
// person's turns or under a reply that read nothing.
test("IRIS-WEB-READS-01 a reply lists what Iris read, in words, folded", () => {
  lang("fr");
  const read = turnFrom({
    id: uuid(4),
    conversationId: main.id,
    sequence: 4,
    role: "iris",
    text: "ENG-7 est en cours.",
    createdAt: stamp,
    reads: [
      { operation: "linear.getIssue", outcome: "ok" },
      { operation: "github.getPullRequest", outcome: "not_found" },
      { operation: "linear.someLaterRead", outcome: "a-later-outcome" },
    ],
  });
  const html = renderToStaticMarkup(<ChatTurn turn={read} />);
  expect(html).toContain('<details class="chat-reads">');
  expect(html).toContain(t("chat.reads.read", { apps: "Linear" }));
  expect(html).toContain(
    t("chat.reads.line", { what: t("chat.reads.op.linear.getIssue"), outcome: t("chat.reads.ok") }),
  );
  expect(html).toContain(
    t("chat.reads.line", {
      what: t("chat.reads.op.github.getPullRequest"),
      outcome: t("chat.reads.not_found"),
    }),
  );
  // An operation or outcome a later release adds still reads as words.
  expect(html).toContain(
    t("chat.reads.line", { what: t("chat.reads.op.other"), outcome: t("chat.reads.other") }),
  );
  const tried = turnFrom({
    id: uuid(5),
    conversationId: main.id,
    sequence: 5,
    role: "iris",
    text: "Je n'ai pas pu lire.",
    createdAt: stamp,
    reads: [
      { operation: "github.listIssues", outcome: "unreachable" },
      { operation: "linear.listTeams", outcome: "app_refused" },
    ],
  });
  expect(renderToStaticMarkup(<ChatTurn turn={tried} />)).toContain(
    t("chat.reads.tried", { apps: `GitHub${t("chat.reads.and")}Linear` }),
  );
  expect(renderToStaticMarkup(<ChatTurn turn={reply} />)).not.toContain("chat-reads");
  expect(renderToStaticMarkup(<ChatTurn turn={{ ...mine, reads: read.reads }} />)).not.toContain(
    "chat-reads",
  );
});

// P3 lot D: a proposed write is a card with exactly what will be sent; nothing changes until the
// person confirms; after an unclear outcome, Check reads it back first.
test("IRIS-WEB-WRITE-01 a proposed write shows what it sends, and asks before changing anything", () => {
  lang("fr");
  const base = {
    id: uuid(6),
    conversationId: main.id,
    sequence: 6,
    role: "iris" as const,
    text: "Je peux créer ce ticket.",
    createdAt: stamp,
  };
  const write = {
    id: uuid(7),
    operation: "linear.createIssue",
    input: { team: "ENG", title: "Login fails on Safari", description: "Steps: open, sign in." },
    state: "proposed" as const,
    createdAt: stamp,
    expiresAt: stamp,
  };
  const decided: [string, boolean][] = [];
  const proposed = renderToStaticMarkup(
    <ChatTurn
      turn={turnFrom({ ...base, write })}
      onDecide={(id, confirm) => decided.push([id, confirm])}
    />,
  );
  expect(proposed).toContain(t("chat.write.createIssue", { team: "ENG" }));
  expect(proposed).toContain("Login fails on Safari");
  expect(proposed).toContain("Steps: open, sign in.");
  expect(proposed).toContain(t("chat.write.notYet"));
  expect(proposed).toContain(t("chat.write.confirm"));
  expect(proposed).toContain(t("chat.write.cancel"));
  const done = renderToStaticMarkup(
    <ChatTurn
      turn={turnFrom({
        ...base,
        write: {
          ...write,
          state: "done",
          result: { identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42" },
        },
      })}
    />,
  );
  expect(done).toContain('href="https://linear.app/acme/issue/ENG-42"');
  expect(done).toContain("ENG-42");
  expect(done).not.toContain(t("chat.write.confirm"));
  const unknown = renderToStaticMarkup(
    <ChatTurn turn={turnFrom({ ...base, write: { ...write, state: "unknown" } })} />,
  );
  expect(unknown).toContain(t("chat.write.unknown"));
  expect(unknown).toContain(t("chat.write.check"));
  const refused = renderToStaticMarkup(
    <ChatTurn
      turn={turnFrom({
        ...base,
        write: { ...write, state: "refused", reason: "not_connected" },
      })}
    />,
  );
  expect(refused).toContain(
    t("chat.write.refused", { reason: t("chat.write.reason.not_connected") }),
  );
  const comment = renderToStaticMarkup(
    <ChatTurn
      turn={turnFrom({
        ...base,
        write: {
          ...write,
          operation: "linear.addComment",
          input: { issue: "ENG-7", body: "Fixed in 2.3." },
          state: "cancelled",
        },
      })}
    />,
  );
  expect(comment).toContain(t("chat.write.addComment", { issue: "ENG-7" }));
  expect(comment).toContain("Fixed in 2.3.");
  expect(comment).toContain(t("chat.write.cancelled"));
  // No card under the person's own turn.
  expect(renderToStaticMarkup(<ChatTurn turn={{ ...mine, write }} />)).not.toContain("chat-write");
});
