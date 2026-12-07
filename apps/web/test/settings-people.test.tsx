// Restyle lot 2b-3, red first: People & access (D37, DIRECTION §10b), the project phase (D33,
// §11c) and the formal approval roles switch (§4.4). Every view shows what the server returned:
// the level, `editable`, `canManage`, the phase and the switch value; no client rule decides them.
import type { PeopleResponse } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { type Locale, t } from "../src/i18n";
import { CapabilityGrantsView } from "../src/project-capability-grants";
import { ExpertSettings } from "../src/settings-expert";
import { PeopleView, SoloPeople, peopleNotice } from "../src/settings-people";
import { PhaseSettings, PhaseTag } from "../src/settings-phase";

const lang = (value: Locale) =>
  vi.stubGlobal("document", { documentElement: { lang: value, dataset: {} } });
afterEach(() => vi.unstubAllGlobals());
const render = (element: ReactElement) =>
  renderToStaticMarkup(element)
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const noop = () => {};

const person = (id: string, name: string) => ({ id, name, email: `${id}@example.test` });
const lea = person("member-a", "Léa Martin");
const karim = person("member-b", "Karim Haddad");
const ines = person("member-c", "Inès Roux");
const omar = person("member-d", "Omar Diallo");
const people = (canManage: boolean): PeopleResponse => ({
  canManage,
  members: [
    { user: lea, level: "manage", label: "Product", version: "4", editable: false },
    { user: karim, level: "contribute", label: "Developer", version: "7", editable: canManage },
    { user: ines, level: "view", label: null, version: "2", editable: canManage },
    { user: omar, level: "custom", label: null, version: "9", editable: canManage },
  ],
});
const view = (over: Partial<Parameters<typeof PeopleView>[0]> = {}) =>
  render(
    <PeopleView
      people={people(true)}
      selfId={lea.id}
      busy={false}
      status=""
      onLevel={noop}
      onLabel={noop}
      onRemove={noop}
      {...over}
    />,
  );
/** The markup of the row whose name is `name`. */
const row = (markup: string, name: string) =>
  [...markup.matchAll(/<li\b[^>]*class="[^"]*person[^"]*"[^>]*>[\s\S]*?<\/li>/g)]
    .map((m) => m[0])
    .find((li) => li.includes(name)) ?? "";

test("PEOPLE-01 each person shows a name, a free-text role and one of three access levels", () => {
  lang("en");
  const markup = view();
  expect([...markup.matchAll(/class="[^"]*\bperson\b/g)]).toHaveLength(4);
  // A manager edits another person's level in a small select named after them.
  const karimRow = row(markup, "Karim Haddad");
  expect(karimRow).toMatch(/<select[^>]*aria-label="Access of Karim Haddad"/);
  expect([...karimRow.matchAll(/<option value="(\w+)"/g)].map((m) => m[1])).toEqual([
    "view",
    "contribute",
    "manage",
  ]);
  expect(karimRow).toMatch(/<option value="contribute" selected="">Can contribute<\/option>/);
  // The role is a text field the manager types in, one line of at most 40 characters.
  expect(karimRow).toMatch(/<input[^>]*aria-label="Role of Karim Haddad"/);
  expect(karimRow).toMatch(/maxLength="40"|maxlength="40"/);
  expect(karimRow).toContain('value="Developer"');
  expect(row(markup, "Inès Roux")).toContain('placeholder="Add a role"');
  // Rights that match no preset read "Custom", kept selected until a level is chosen.
  const omarRow = row(markup, "Omar Diallo");
  expect(omarRow).toMatch(/<option value="custom" disabled="" selected="">Custom<\/option>/);
  // The three meanings are listed once under the rows, with the approver rule.
  for (const text of [
    "Can view",
    "sees the project.",
    "Can contribute",
    "makes requests and approves results assigned to them.",
    "Can manage",
    "invites people, sets access and budget.",
    "If nobody else can, you approve it yourself and it is marked as approved without independent review.",
  ])
    expect(markup).toContain(text);
});

test("PEOPLE-02 nobody changes their own access: one's own row is plain text with the reason", () => {
  lang("en");
  const own = row(view(), "Léa Martin");
  expect(own).toContain("Léa Martin (you)");
  expect(own).not.toContain("<select");
  expect(own).not.toContain("<input");
  expect(own).toContain("Can manage");
  expect(own).toContain("Product");
  expect(own).toContain("You cannot change your own access.");
});

test("PEOPLE-03 without the right to manage, levels and roles are plain text, with one sentence", () => {
  lang("en");
  const markup = view({ people: people(false), selfId: karim.id });
  expect(markup).not.toContain("<select");
  expect(markup).not.toContain("<input");
  expect(markup).not.toMatch(/Remove access for/);
  expect(row(markup, "Karim Haddad")).toContain("Can contribute");
  expect(row(markup, "Omar Diallo")).toContain("Custom");
  expect(markup).toContain("Only people who manage the project can change access.");
});

test("PEOPLE-04 a manager keeps the removal of each member, named after them", () => {
  lang("fr");
  const markup = view();
  expect(row(markup, "Karim Haddad")).toContain(
    `aria-label="${t("access.removeLabel", { name: "Karim Haddad" })}"`,
  );
  expect(row(markup, "Léa Martin")).toContain(
    `aria-label="${t("access.removeLabel", { name: "Léa Martin" })}"`,
  );
  expect(view({ busy: true })).toMatch(/<select[^>]*disabled=""/);
});

test("PEOPLE-05 a stale version and a refusal each get their own message", () => {
  lang("en");
  const stale = peopleNotice(new ApiError(409, "REVISION_CONFLICT", "x"), "Karim Haddad");
  expect(stale).toBe(
    "Someone changed the access of Karim Haddad meanwhile. The list shows the current access: choose again if needed.",
  );
  expect(peopleNotice(new ApiError(403, "FORBIDDEN", "x"), "Karim Haddad")).toBe(
    "The change was refused. The list has been refreshed.",
  );
  expect(peopleNotice(new ApiError(400, "VALIDATION_ERROR", "x"), "Karim Haddad")).toBe(
    "A role is one line of at most 40 characters.",
  );
  // The status line is announced.
  expect(view({ status: stale })).toMatch(/<output[^>]*>Someone changed the access/);
});

test("PEOPLE-06 the formal roles panel shows only when the server says formal roles are on", () => {
  lang("en");
  const panel = <p>FIVE-ROLES</p>;
  expect(view({ formal: false, rolePanel: panel })).not.toContain("FIVE-ROLES");
  expect(view({ formal: true, rolePanel: panel })).toContain("FIVE-ROLES");
});

test("PEOPLE-07 People & access reads in French", () => {
  lang("fr");
  const markup = view();
  expect(row(markup, "Karim Haddad")).toMatch(/aria-label="Accès de Karim Haddad"/);
  expect(markup).toContain("Peut contribuer");
  expect(markup).toContain("Personnalisé");
  expect(row(markup, "Léa Martin")).toContain("Vous ne pouvez pas modifier votre propre accès.");
  expect(t("settings.pane.access")).toBe("Personnes et accès");
  lang("en");
  expect(t("settings.pane.access")).toBe("People & access");
});

test("PHASE-01 the phase tag beside the project name names the phase with its icon and word", () => {
  lang("en");
  const mvp = render(<PhaseTag phase="mvp" />);
  expect(mvp).toContain('data-phase="mvp"');
  expect(mvp).toContain("lucide-rocket");
  expect(mvp).toMatch(/Project phase: <\/span>.*MVP/);
  const production = render(<PhaseTag phase="production" />);
  expect(production).toContain("lucide-shield-check");
  expect(production).toContain("Production");
  // An older server sends no phase: nothing is shown rather than a guess.
  expect(render(<PhaseTag phase={undefined} />)).toBe("");
  lang("fr");
  expect(render(<PhaseTag phase="mvp" />)).toContain("Phase du projet : ");
});

test("PHASE-02 the phase control is a radio group for managers, read-only for everyone else", () => {
  lang("en");
  const manage = render(<PhaseSettings phase="mvp" canManage busy={false} onChange={noop} />);
  // A native group: the fieldset is named by its legend (review round).
  expect(manage).toMatch(/<fieldset[^>]*>\s*<legend[^>]*>Project phase<\/legend>/);
  expect(manage).not.toContain('role="radiogroup"');
  // React writes `checked` and `value` last: find each radio by its value, then read it.
  const radio = (markup: string, value: string) =>
    [...markup.matchAll(/<input[^>]*>/g)]
      .map((m) => m[0])
      .find((i) => i.includes(`value="${value}"`)) ?? "";
  expect(radio(manage, "mvp")).toMatch(/type="radio"[\s\S]*checked=""/);
  expect(radio(manage, "production")).toContain('type="radio"');
  expect(radio(manage, "production")).not.toContain("checked");
  expect(manage).not.toMatch(/<input[^>]*disabled=""/);
  // D33: it applies to new plans only and picks the reasoning effort, not the plan yet.
  expect(manage).toContain(
    "Changing the phase applies to new plans only. Running work keeps its settings.",
  );
  expect(manage).toContain(
    "MVP runs at the lowest qualified reasoning effort and Production at the highest",
  );
  expect(manage).not.toContain("does not choose a model, an effort or a plan yet");
  // D56 answer 2: Iris can suggest the phase's plan shape where it replies; never imposed.
  expect(manage).toContain(
    "The phase does not impose a plan. When Iris replies in Chat, it can suggest a plan shape for the phase.",
  );
  expect(manage).not.toContain("does not choose the plan yet");
  const read = render(
    <PhaseSettings phase="production" canManage={false} busy={false} onChange={noop} />,
  );
  expect(radio(read, "production")).toContain('checked=""');
  expect([...read.matchAll(/<input[^>]*disabled=""/g)]).toHaveLength(2);
  expect(read).toContain("Only people who manage the project can change it.");
});

test("FORMAL-01 the formal approval roles switch shows the server value, editable by managers only", () => {
  lang("en");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: noop });
  const on = render(
    <ExpertSettings
      userId="u"
      formal={{ on: true, canManage: true, busy: false, onChange: noop }}
    />,
  );
  const switches = [...on.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((m) => m[0]);
  expect(switches).toHaveLength(2);
  expect(switches[1]).toContain('aria-checked="true"');
  expect(switches[1]).toContain('aria-labelledby="expert-formal-title"');
  expect(on).toContain("Formal approval roles");
  expect(on).toContain("It applies to everyone in this project.");
  const off = render(
    <ExpertSettings
      userId="u"
      formal={{ on: false, canManage: false, busy: false, onChange: noop }}
    />,
  );
  const formal = [...off.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((m) => m[0])[1];
  expect(formal).toContain('aria-checked="false"');
  expect(formal).toContain('disabled=""');
  expect(off).toContain("Only people who manage the project can change it.");
  // No value from the server (an older server): no switch rather than a default.
  expect([...render(<ExpertSettings userId="u" />).matchAll(/role="switch"/g)]).toHaveLength(1);
});

test("PEOPLE-08 solo: People & access is one sentence, with no control (D24, §10b)", () => {
  lang("en");
  const markup = render(<SoloPeople />);
  expect(markup).toContain(
    "On this computer you work alone: there is no one to invite and no access to share out. Both arrive when the project moves to a server for a team.",
  );
  expect(markup).not.toMatch(/<(?:select|input|button)/);
  lang("fr");
  expect(render(<SoloPeople />)).toContain("Sur cet ordinateur, vous travaillez seul");
});

test("GRANT-SPEND-01 the spending right is offered to grant only by someone who holds it", () => {
  lang("en");
  const view = (actorCapabilities: string[]) =>
    render(
      <CapabilityGrantsView
        grants={{
          capabilities: ["project.use_workshop", "project.admit_metered_run"],
          members: [
            { userId: karim.id, version: "7", capabilities: ["project.read"], editable: true },
            {
              userId: ines.id,
              version: "2",
              capabilities: ["project.read", "project.admit_metered_run"],
              editable: true,
            },
          ],
        }}
        members={[karim, ines].map((user) => ({ user, capabilities: ["project.read"] }))}
        actorCapabilities={actorCapabilities as never[]}
        disabled={false}
        onToggle={noop}
      />,
    );
  const actions = (markup: string) =>
    [...markup.matchAll(/aria-label="([^"]+ · [^"]+)"/g)].map((m) => m[1]).sort();
  // Without the right: no Grant for it; withdrawing it from someone who holds it stays.
  expect(actions(view(["project.read", "project.manage_access"]))).toEqual([
    "Grant · Prepare in private · Inès Roux",
    "Grant · Prepare in private · Karim Haddad",
    "Withdraw · Admit a metered run · Inès Roux",
  ]);
  expect(actions(view(["project.manage_access", "project.admit_metered_run"]))).toContain(
    "Grant · Admit a metered run · Karim Haddad",
  );
});
