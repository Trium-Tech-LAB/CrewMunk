// D46 L4: one "Nouveau projet" page with three choices in team (idea, Git repository, invitation),
// the idea form alone in solo, and only the invitation for a person who cannot create.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, type MessageKey, t } from "../src/i18n";
import { ProjectCreationForm } from "../src/project-idea";
import { InvitationForm, NewProjectPage } from "../src/project-new";
import { find, rules, value } from "./css-rules";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const organization = { id: "11111111-1111-4111-8111-111111111111", name: "Studio" };
const noop = () => {};
const text = (key: MessageKey) => t(key).replaceAll("&", "&amp;");

const page = (choice: "idea" | "git" | "invite", canCreate = true) =>
  renderToStaticMarkup(
    <NewProjectPage choice={choice} canCreate={canCreate} onChoice={noop} onCancel={noop}>
      <p>form</p>
    </NewProjectPage>,
  );
const radios = (markup: string) =>
  [...markup.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(([tag]) => tag);

for (const locale of ["fr", "en"] as const) {
  test(`the page names the choices in order, with the idea first and by default (${locale})`, () => {
    lang(locale);
    const markup = page("idea");
    expect(markup).toContain(`>${text("idea.newTitle")}</h1>`);
    expect(markup).toContain('role="radiogroup"');
    const choices = radios(markup);
    expect(choices).toHaveLength(3);
    expect(choices.map((tag) => /value="(\w+)"/.exec(tag)?.[1])).toEqual(["idea", "git", "invite"]);
    expect(choices.map((tag) => tag.includes("checked"))).toEqual([true, false, false]);
    const labels = ["new.choice.idea", "new.choice.git", "new.choice.invite"] as const;
    const at = labels.map((key) => markup.indexOf(text(key)));
    expect(at[0]).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(markup).toContain(text("new.hint"));
    expect(markup).toContain("<p>form</p>");
  });

  test(`the checked choice follows the asked one (${locale})`, () => {
    lang(locale);
    for (const [choice, index] of [
      ["git", 1],
      ["invite", 2],
    ] as const)
      expect(radios(page(choice)).map((tag) => tag.includes("checked"))).toEqual(
        [0, 1, 2].map((i) => i === index),
      );
  });

  test(`without the right to create, the page offers only to join (${locale})`, () => {
    lang(locale);
    const markup = page("invite", false);
    expect(markup).toContain(`>${text("new.joinTitle")}</h1>`);
    expect(radios(markup)).toHaveLength(0);
    expect(markup).not.toContain(text("new.choice.git"));
    expect(markup).toContain("<p>form</p>");
  });

  test(`the invitation form takes the token, as it did at the foot of the pages (${locale})`, () => {
    lang(locale);
    for (const vps of [true, false]) {
      const markup = renderToStaticMarkup(
        <InvitationForm vps={vps} disabled={false} onAccept={noop} onCancel={noop} />,
      );
      expect(markup).toContain(text(vps ? "accept.hintTeam" : "accept.hintLocal"));
      expect(markup).toContain(text("accept.token"));
      expect(markup).toContain('type="password"');
      expect(markup).toContain('minLength="43"');
      expect(markup).toContain(`>${text("accept.submit")}</button>`);
      expect(markup).toContain(`>${text("idea.cancel")}</button>`);
    }
  });

  test(`the rail's last line opens the page: + New project, or + Join a project (${locale})`, () => {
    lang(locale);
    const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
    // One entry for the idea, the Git repository and the invitation: it opens the idea page, or only
    // the invitation for a person who cannot create; no other button starts a project any more.
    expect(main).toMatch(/onCreate=\{[^}]*openCreation\(canCreate \? "idea" : "invite"\)/);
    expect(main).not.toContain("ProjectTools");
    expect(main).not.toContain('"tools-create"');
    // Closing the page returns the focus to the rail's entry.
    expect(main).toContain('getElementById("rail-create")');
  });

  test(`inside the page, the form brings no heading or sentence of its own (${locale})`, () => {
    lang(locale);
    const form = renderToStaticMarkup(
      <ProjectCreationForm
        page
        entry="idea"
        organizations={[organization]}
        disabled={false}
        onCreated={noop}
        onCancel={noop}
        onFailure={noop}
      />,
    );
    expect(form).not.toContain("<h1");
    expect(form).not.toContain('class="hint"');
    expect(form).toContain(`>${text("idea.cancel")}</button>`);
    expect(form).toContain(`>${text("idea.createIdea")}</button>`);
  });
}

const creation = (organizations: { id: string; name: string }[], props: object = {}) =>
  renderToStaticMarkup(
    <ProjectCreationForm
      page
      entry="idea"
      organizations={organizations}
      disabled={false}
      onCreated={noop}
      onCancel={noop}
      onFailure={noop}
      {...props}
    />,
  );

for (const locale of ["fr", "en"] as const) {
  test(`the creation form folds the optional details and hides a lone organization (${locale})`, () => {
    lang(locale);
    for (const props of [{}, { page: false }, { page: false, solo: true }]) {
      const form = creation([organization], props);
      const details = form.indexOf("<details");
      expect(details).toBeGreaterThan(-1);
      expect(form.indexOf(text("idea.need"))).toBeLessThan(details);
      expect(form.indexOf(text("idea.audience"))).toBeGreaterThan(details);
      expect(form).not.toContain(text("idea.organization"));
    }
    const two = [organization, { id: "22222222-2222-4222-8222-222222222222", name: "Atelier" }];
    expect(creation(two)).toContain(text("idea.organization"));
  });
}

test("the choice group beats the generic workflow fieldset, so it is a pill group", () => {
  const sheet = rules(readFileSync(new URL("../src/style.css", import.meta.url), "utf8"));
  const group = find(sheet, "", ".new-project .new-choices");
  expect(value(group, "border")).toBe("0");
  expect(value(group, "border-radius")).toBe("var(--r-pill)");
  expect(value(find(sheet, "", ".new-project .new-choices > * + *"), "margin-top")).toBe("0");
});
