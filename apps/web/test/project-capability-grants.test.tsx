import type { CapabilityGrantsResponse, MembersResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { AccessLogView, CapabilityGrantsView } from "../src/project-capability-grants";

const members: MembersResponse["members"] = [
  {
    user: { id: "admin", name: "Ada Admin", email: "ada@example.invalid" },
    capabilities: ["project.manage_access", "project.read"],
  },
  {
    user: { id: "member", name: "Max Member", email: "max@example.invalid" },
    capabilities: ["project.read", "project.review_plans"],
  },
];
const grants: CapabilityGrantsResponse = {
  capabilities: ["project.review_plans", "project.accept_candidate"],
  members: [
    {
      userId: "admin",
      version: "4",
      capabilities: members[0]?.capabilities ?? [],
      editable: false,
    },
    {
      userId: "member",
      version: "9",
      capabilities: ["project.read", "project.review_plans"],
      editable: true,
    },
  ],
};
const render = (lang: string, value = grants) => {
  Reflect.set(globalThis, "document", { documentElement: { lang } });
  return renderToStaticMarkup(
    <CapabilityGrantsView grants={value} members={members} disabled={false} onToggle={() => {}} />,
  );
};
afterEach(() => Reflect.deleteProperty(globalThis, "document"));

// L1-O1 (contract 2.5): one right for another member; the server decides who is editable.
test("the access screen offers one right at a time for another member, in English and French", () => {
  const en = render("en");
  expect(en).toContain("You cannot change your own rights.");
  expect(en).toContain('aria-label="Withdraw · Review assigned decisions · Max Member"');
  expect(en).toContain('aria-label="Grant · Decide on assigned candidates · Max Member"');
  expect(en).not.toContain("Ada Admin</strong><ul>");
  const fr = render("fr");
  expect(fr).toContain("Vous ne pouvez pas modifier vos propres droits.");
  expect(fr).toContain('aria-label="Retirer · Examiner les décisions attribuées · Max Member"');
  expect(fr).toContain(
    'aria-label="Accorder · Décider sur les candidates attribuées · Max Member"',
  );
});

test("a member the server marks not editable gets no control, whoever is viewing", () => {
  const html = render("en", {
    ...grants,
    members: grants.members.map((member) => ({ ...member, editable: false })),
  });
  expect(html).not.toContain("<button");
});

// GRANT-VIEW-01: the buttons follow the rights read with the version, not a separate /members read.
test("each action reflects the rights listed under the version it sends", () => {
  const html = render("en", {
    ...grants,
    members: grants.members.map((member) =>
      member.userId === "member"
        ? { ...member, capabilities: ["project.read", "project.accept_candidate"] }
        : member,
    ),
  });
  expect(html, "GRANT-VIEW-01").toContain(
    'aria-label="Grant · Review assigned decisions · Max Member"',
  );
  expect(html, "GRANT-VIEW-01").toContain(
    'aria-label="Withdraw · Decide on assigned candidates · Max Member"',
  );
});

// AUDIT-VIEW-01 (CI-10): the access log shows who changed which right for whom.
test("the access log names the actor, the right and the member", () => {
  Reflect.set(globalThis, "document", { documentElement: { lang: "en" } });
  const html = renderToStaticMarkup(
    <AccessLogView
      members={members}
      events={[
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "project.capability_revoked",
          actorUserId: "admin",
          targetUserId: "member",
          capability: "project.review_plans",
          createdAt: "2026-11-27T10:00:00.000Z",
        },
      ]}
    />,
  );
  expect(html, "AUDIT-VIEW-01").toContain(
    " · Ada Admin · withdrew · Review assigned decisions · Max Member",
  );
});
