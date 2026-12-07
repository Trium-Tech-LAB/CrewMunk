// D37 People & access, D33 phase and the D32 delete addendum, on the server:
// - three access levels as presets over the existing capabilities, through the single-capability
//   grant/revoke path and its audit; a free-text label with no effect on rights;
// - the approver fallback: the requester approves their own document only when nobody else in
//   the project can, recomputed at decision time, and the record says so;
// - the "Formal approval roles" switch for the E6 gallery mandate;
// - the project phase, stored, audited and recorded on new plan revisions only;
// - deleting one's own unshared Chat draft and one's own empty conversation.
// Every case but the gallery one runs in projects this suite creates, so the shared fixture
// project keeps its state; the gallery case restores what it changes.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CreateInvitationResponseSchema,
  E3RequestResponseSchema,
  E3SubmissionPreviewResponseSchema,
  E6RegistryResponseSchema,
  ProjectResponseSchema,
  ideaSubmissionSource,
} from "@crewmunk/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { availablePort } from "../e2/run.mjs";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const app = Reflect.apply(buildApp, null, [
  context,
  undefined,
  { ...context, simulationOnly: true, gitReader: createGitHubReader("{}", vi.fn()) },
  await prepareLocalGallery({
    directory: path.resolve("quality/e5/gallery"),
    correctedDirectory: path.resolve("quality/e6/gallery"),
    fixturePath: context.fixturePath,
    port: await availablePort(),
  }),
]);
type Who = "a" | "b" | "c" | "d" | "e" | "accessOnly";
const cookies = {} as Record<Who, string>;
const id = (who: Who): string => fixture.identities[who].id;
const current: Record<string, string> = { "x-crewmunk-project-representation": "3" };
async function call(
  who: Who,
  method: string,
  url: string,
  payload?: unknown,
  extra: Record<string, string> = current,
) {
  const response = await app.inject({
    method: method as "GET",
    url,
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      cookie: cookies[who],
      ...extra,
    },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return {
    status: response.statusCode,
    // JSON.parse is untyped: each case asserts the shape it reads.
    body: response.body ? JSON.parse(response.body) : null,
  };
}
const ok = async (promise: ReturnType<typeof call>, status = 200) => {
  const result = await promise;
  expect(result.status, JSON.stringify(result.body)).toBe(status);
  return result.body;
};
const refused = async (promise: ReturnType<typeof call>, status: number, code: string) => {
  const result = await promise;
  expect(result.status, JSON.stringify(result.body)).toBe(status);
  expect(result.body?.error.code).toBe(code);
};

const VIEW = ["project.read"];
const CONTRIBUTE = [
  ...VIEW,
  "project.use_workshop",
  "project.submit_requests",
  "project.review_plans",
  "project.review_document",
  "project.accept_document",
  "project.review_candidate",
  "project.accept_candidate",
];
const MANAGE = [
  ...CONTRIBUTE,
  "project.manage_access",
  "project.manage_workflow",
  "project.manage_roles",
  "project.admit_recipe",
  "project.propose_pilot",
];
const sorted = (values: string[]) => [...values].sort();
async function capabilitiesOf(projectId: string, who: Who) {
  const { rows } = await pool.query<{ capability: string }>(
    "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2 ORDER BY capability",
    [projectId, id(who)],
  );
  return rows.map((row) => row.capability);
}
async function people(projectId: string, who: Who = "a") {
  return (await ok(call(who, "GET", `/api/e1/projects/${projectId}/people`))) as {
    canManage: boolean;
    members: {
      user: { id: string };
      level: string;
      label: string | null;
      version: string;
      editable: boolean;
    }[];
  };
}
async function member(projectId: string, who: Who, reader: Who = "a") {
  const found = (await people(projectId, reader)).members.find((m) => m.user.id === id(who));
  if (!found) throw new Error(`${who} is not listed`);
  return found;
}
const setLevel = async (
  projectId: string,
  actor: Who,
  target: Who,
  level: string,
  commandId: string = randomUUID(),
) =>
  call(actor, "PUT", `/api/e1/projects/${projectId}/members/${id(target)}/access-level`, {
    commandId,
    level,
    expectedVersion: (await member(projectId, target, actor)).version,
  });
async function audit(projectId: string, who: Who = "a", extra = current) {
  return (
    await ok(call(who, "GET", `/api/e1/projects/${projectId}/access-audit`, undefined, extra))
  ).events as {
    type: string;
    actorUserId: string;
    targetUserId: string | null;
    capability: string | null;
    value?: string | null;
  }[];
}
const content = {
  audience: "Équipe",
  objective: "Décrire l’accès simple",
  result: "Un document relu",
  criteria: ["Le document est accepté"],
};
// a creates the project (Can manage, D41) and invites the others.
async function teamProject(name: string, invited: Who[] = ["b", "c", "e"]) {
  const created = await ok(
    call("a", "POST", "/api/e3/idea/projects", {
      organizationId: fixture.organizationId,
      name,
      requestKey: randomUUID(),
      content,
    }),
    201,
  );
  const projectId = ProjectResponseSchema.parse(created).project.id;
  for (const who of invited) {
    const invitation = await ok(
      call("a", "POST", `/api/e1/projects/${projectId}/invitations`, {
        targetEmail: fixture.identities[who].email,
      }),
      201,
    );
    const { token } = CreateInvitationResponseSchema.parse(invitation).localDelivery;
    await ok(call(who, "POST", "/api/e1/invitations/accept", { token }));
  }
  return projectId;
}
async function submit(projectId: string, name: string, who: Who = "a") {
  const base = `/api/e3/projects/${projectId}`;
  const prepared = await ok(
    call(who, "POST", `${base}/submission-previews`, {
      requestKey: randomUUID(),
      source: ideaSubmissionSource(name, content),
    }),
    201,
  );
  const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared);
  await ok(
    call(who, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    }),
  );
  const sent = await ok(
    call(who, "POST", `${base}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
      ideaRevision: 1,
    }),
    201,
  );
  return E3RequestResponseSchema.parse(sent).request;
}

beforeAll(async () => {
  for (const who of ["a", "b", "c", "d", "e", "accessOnly"] as const) {
    const login = await app.inject({
      method: "POST",
      url: "/api/e1/login",
      headers: { origin: context.webOrigin, "x-crewmunk-csrf": "1" },
      payload: { email: fixture.identities[who].email, password: fixture.identities[who].password },
    });
    expect(login.statusCode).toBe(200);
    cookies[who] = login.cookies
      .map(({ name, value }: { name: string; value: string }) => `${name}=${value}`)
      .join("; ");
  }
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("D37 access levels", () => {
  it("LEVEL-01 presets grant and revoke exactly the D37 sets through the audited grant path", async () => {
    const p = await teamProject("Niveaux d’accès");
    const listed = await people(p);
    expect(listed.canManage).toBe(true);
    // D41: the creator holds exactly Can manage, without the spending or the build right.
    expect(listed.members.find((m) => m.user.id === id("a"))).toMatchObject({
      level: "manage",
      editable: false,
    });
    expect(await capabilitiesOf(p, "a")).toEqual(sorted(MANAGE));
    // The creator's level is audited as a level change: once, by and for the creator.
    expect(
      (await audit(p))
        .filter((e) => e.type === "project.access_level_set" && e.targetUserId === id("a"))
        .map((e) => [e.actorUserId, e.value]),
    ).toEqual([[id("a"), "manage"]]);
    for (const who of ["b", "c", "e"] as const)
      expect(listed.members.find((m) => m.user.id === id(who))).toMatchObject({
        level: "view",
        label: null,
        editable: true,
      });

    const toManage = await ok(setLevel(p, "a", "b", "manage"));
    expect(toManage).toMatchObject({ userId: id("b"), level: "manage" });
    expect(await capabilitiesOf(p, "b")).toEqual(sorted(MANAGE));
    expect((await member(p, "b")).level).toBe("manage");
    expect(toManage.version).toBe((await member(p, "b")).version);
    // a cannot change their own access.
    await refused(setLevel(p, "a", "a", "view"), 403, "SELF_ACCESS_CHANGE");

    await ok(setLevel(p, "a", "c", "contribute"));
    expect(await capabilitiesOf(p, "c")).toEqual(sorted(CONTRIBUTE));
    await ok(setLevel(p, "a", "b", "contribute"));
    expect(await capabilitiesOf(p, "b")).toEqual(sorted(CONTRIBUTE));
    await ok(setLevel(p, "a", "c", "view"));
    expect(await capabilitiesOf(p, "c")).toEqual(VIEW);

    // Each right moved through the single-capability path, so the audit names each one.
    const events = await audit(p);
    const granted = events.filter(
      (e) => e.type === "project.capability_granted" && e.targetUserId === id("c"),
    );
    const revoked = events.filter(
      (e) => e.type === "project.capability_revoked" && e.targetUserId === id("c"),
    );
    expect(sorted(granted.map((e) => e.capability ?? ""))).toEqual(sorted(CONTRIBUTE.slice(1)));
    expect(sorted(revoked.map((e) => e.capability ?? ""))).toEqual(sorted(CONTRIBUTE.slice(1)));
    expect(
      events
        .filter((e) => e.type === "project.access_level_set" && e.targetUserId === id("c"))
        .map((e) => [e.actorUserId, e.value]),
    ).toEqual([
      [id("a"), "view"],
      [id("a"), "contribute"],
    ]);
    // An older client keeps its known event types only.
    const legacy = await audit(p, "a", {});
    expect(legacy.some((e) => e.type === "project.access_level_set")).toBe(false);
    expect(legacy.every((e) => !("value" in e))).toBe(true);
  });

  it("LEVEL-02 replays a command, refuses a reused one, a stale version, a non-manager and a stranger", async () => {
    const p = await teamProject("Niveaux rejoués");
    const commandId = randomUUID();
    const expectedVersion = (await member(p, "c")).version;
    const body = { commandId, level: "contribute", expectedVersion };
    const url = `/api/e1/projects/${p}/members/${id("c")}/access-level`;
    const first = await ok(call("a", "PUT", url, body));
    const eventsAfterFirst = (await audit(p)).length;
    expect(await ok(call("a", "PUT", url, body))).toEqual(first);
    expect((await audit(p)).length).toBe(eventsAfterFirst);
    await refused(call("a", "PUT", url, { ...body, level: "manage" }), 409, "REQUEST_CONFLICT");
    await refused(
      call("a", "PUT", url, { ...body, commandId: randomUUID() }),
      409,
      "REVISION_CONFLICT",
    );
    // Setting the level already held changes nothing and writes nothing.
    const same = await ok(setLevel(p, "a", "c", "contribute"));
    expect(same.version).toBe(first.version);
    expect((await audit(p)).length).toBe(eventsAfterFirst);
    // c contributes but does not manage access.
    await refused(setLevel(p, "c", "e", "manage"), 403, "FORBIDDEN");
    await refused(
      call("c", "PUT", `/api/e1/projects/${p}/members/${id("b")}/access-level`, {
        commandId: randomUUID(),
        level: "manage",
        expectedVersion: "1",
      }),
      403,
      "FORBIDDEN",
    );
    // d is not in the project: the project answers 404, and so does a stranger target.
    await refused(call("d", "PUT", url, { ...body, commandId: randomUUID() }), 404, "NOT_FOUND");
    await refused(call("d", "GET", `/api/e1/projects/${p}/people`), 404, "NOT_FOUND");
    await refused(
      call("a", "PUT", `/api/e1/projects/${p}/members/${id("d")}/access-level`, {
        commandId: randomUUID(),
        level: "view",
        expectedVersion: "1",
      }),
      404,
      "NOT_FOUND",
    );
    await refused(
      call("a", "PUT", url, { ...body, commandId: randomUUID(), level: "owner" }),
      400,
      "VALIDATION_ERROR",
    );
    // A level never names the spending right or the build right.
    await refused(
      call("a", "PUT", url, { ...body, commandId: randomUUID(), level: "admit_metered_run" }),
      400,
      "VALIDATION_ERROR",
    );
  });

  it("LEVEL-03 keeps the spending and build rights outside the presets and reads custom sets", async () => {
    const p = await teamProject("Niveaux et dépense", ["b", "c"]);
    // The spending right is granted only by a holder (existing rule), the build right by a forge.
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.admit_metered_run'),($1,$2,'project.build_candidate')",
      [p, id("b")],
    );
    await ok(setLevel(p, "a", "b", "manage"));
    expect((await member(p, "b")).level).toBe("manage");
    await ok(setLevel(p, "a", "b", "view"));
    expect(await capabilitiesOf(p, "b")).toEqual(
      sorted([...VIEW, "project.admit_metered_run", "project.build_candidate"]),
    );
    expect((await member(p, "b")).level).toBe("view");
    // One right off a preset reads as custom.
    await ok(setLevel(p, "a", "c", "contribute"));
    const grants = await ok(call("a", "GET", `/api/e1/projects/${p}/capability-grants`));
    const version = grants.members.find((m: { userId: string }) => m.userId === id("c")).version;
    await ok(
      call("a", "POST", `/api/e1/projects/${p}/members/${id("c")}/capabilities`, {
        commandId: randomUUID(),
        action: "revoke",
        capability: "project.review_plans",
        expectedVersion: version,
      }),
    );
    expect((await member(p, "c")).level).toBe("custom");
  });

  it("LEVEL-04 never leaves the project without an access manager", async () => {
    const p = await teamProject("Dernier gestionnaire", ["b"]);
    await ok(setLevel(p, "a", "b", "manage"));
    await ok(setLevel(p, "b", "a", "view"));
    // b is now the only one who manages access, and cannot lower their own level.
    await refused(setLevel(p, "b", "b", "view"), 403, "SELF_ACCESS_CHANGE");
    const holders = await pool.query(
      "SELECT user_id FROM project_capabilities WHERE project_id=$1 AND capability='project.manage_access'",
      [p],
    );
    expect(holders.rows.map((row) => row.user_id)).toEqual([id("b")]);
    // a, at Can view, can no longer change anybody's level.
    await refused(setLevel(p, "a", "b", "view"), 403, "FORBIDDEN");
  });

  it("LEVEL-05 refuses the only access manager's own removal, allows it once another manages", async () => {
    const p = await teamProject("Départ du gestionnaire", ["b"]);
    const leave = (who: Who) =>
      app.inject({
        method: "DELETE",
        url: `/api/e1/projects/${p}/members/${id(who)}`,
        headers: { origin: context.webOrigin, "x-crewmunk-csrf": "1", cookie: cookies[who] },
      });
    const alone = await leave("a");
    expect(alone.statusCode).toBe(403);
    expect(alone.json().error.code).toBe("SELF_ACCESS_CHANGE");
    expect((await member(p, "a")).user.id).toBe(id("a"));
    await ok(setLevel(p, "a", "b", "manage"));
    const left = await leave("a");
    expect(left.statusCode).toBe(200);
    expect(left.json()).toMatchObject({ removed: true });
    const holders = await pool.query(
      "SELECT user_id FROM project_capabilities WHERE project_id=$1 AND capability='project.manage_access'",
      [p],
    );
    expect(holders.rows.map((row) => row.user_id)).toEqual([id("b")]);
  });

  it("LABEL-01 stores a bounded free-text label that changes no right, set by a manager only", async () => {
    const p = await teamProject("Libellés", ["b", "c"]);
    const url = (who: Who) => `/api/e1/projects/${p}/members/${id(who)}/label`;
    const authority = () =>
      pool.query(
        "SELECT user_id,capability_version::text,generation::text FROM workflow_authority_versions WHERE project_id=$1 ORDER BY user_id",
        [p],
      );
    const before = (await authority()).rows;
    expect(await ok(call("a", "PUT", url("b"), { label: "  Marketing " }))).toEqual({
      userId: id("b"),
      label: "Marketing",
    });
    expect((await member(p, "b")).label).toBe("Marketing");
    // Every member reads the labels; only a manager edits them.
    expect((await member(p, "b", "c")).label).toBe("Marketing");
    expect((await people(p, "c")).canManage).toBe(false);
    expect((await people(p, "c")).members.every((m) => !m.editable)).toBe(true);
    await refused(call("c", "PUT", url("b"), { label: "Ventes" }), 403, "FORBIDDEN");
    await refused(call("a", "PUT", url("b"), { label: "x".repeat(41) }), 400, "VALIDATION_ERROR");
    for (const label of ["Dev\u0007", "Dev\u2028ops", "Dev\u2029ops", "Dev\ue000", "   "])
      await refused(call("a", "PUT", url("b"), { label }), 400, "VALIDATION_ERROR");
    await refused(call("a", "PUT", url("d"), { label: "Ailleurs" }), 404, "NOT_FOUND");
    // A label is set by another manager, as the row says (`editable` is false on one's own row).
    expect((await member(p, "a")).editable).toBe(false);
    await refused(call("a", "PUT", url("a"), { label: "Moi" }), 403, "SELF_ACCESS_CHANGE");
    // The database holds the same rule, whatever its locale.
    for (const label of ["Dev\u2028ops", "Dev\u200b", " Dev"])
      await expect(
        pool.query(
          "INSERT INTO project_member_labels(project_id,user_id,label,updated_by) VALUES($1,$2,$3,$2)",
          [p, id("c"), label],
        ),
      ).rejects.toThrow(/project_member_labels_text/);
    expect((await authority()).rows).toEqual(before);
    expect(await capabilitiesOf(p, "b")).toEqual(VIEW);
    expect(
      (await audit(p))
        .filter((e) => e.type === "project.member_label_set")
        .map((e) => [e.targetUserId, e.value]),
    ).toEqual([[id("b"), "Marketing"]]);
    expect(await ok(call("a", "PUT", url("b"), { label: null }))).toEqual({
      userId: id("b"),
      label: null,
    });
    expect((await member(p, "b")).label).toBeNull();
  });
});

describe("D33 phase and the formal roles switch", () => {
  it("PHASE-01 stores the phase (MVP by default), audits it, and pins it on new plan revisions only", async () => {
    const p = await teamProject("Phase du projet", ["b", "c"]);
    const read = async (who: Who = "a", extra = current) =>
      (await ok(call(who, "GET", `/api/e1/projects/${p}`, undefined, extra))).project;
    expect(await read()).toMatchObject({ phase: "mvp", formalApprovalRoles: false });
    expect(await read("c")).toMatchObject({ phase: "mvp" });
    const listed = await ok(call("c", "GET", "/api/e1/projects"));
    expect(listed.projects.find((x: { id: string }) => x.id === p)).toMatchObject({
      phase: "mvp",
    });
    // An older client keeps the project shape it knows.
    const legacy = await read("a", {});
    expect("phase" in legacy || "formalApprovalRoles" in legacy).toBe(false);

    await refused(
      call("c", "PUT", `/api/e1/projects/${p}/phase`, { phase: "production" }),
      403,
      "FORBIDDEN",
    );
    await refused(
      call("a", "PUT", `/api/e1/projects/${p}/phase`, { phase: "prod" }),
      400,
      "VALIDATION_ERROR",
    );
    expect(
      await ok(call("a", "PUT", `/api/e1/projects/${p}/phase`, { phase: "production" })),
    ).toEqual({ phase: "production" });
    expect(await read("c")).toMatchObject({ phase: "production" });
    // Repeating the phase changes nothing and writes nothing.
    await ok(call("a", "PUT", `/api/e1/projects/${p}/phase`, { phase: "production" }));
    expect(
      (await audit(p))
        .filter((e) => e.type === "project.phase_set")
        .map((e) => [e.actorUserId, e.value]),
    ).toEqual([[id("a"), "production"]]);

    // Plan revisions record the phase in force when they are written; older ones keep theirs.
    await ok(setLevel(p, "a", "b", "manage"));
    let request = await submit(p, "Phase du projet");
    const plan = async (key: string) => {
      const planned = await ok(
        call("a", "PUT", `/api/e3/projects/${p}/requests/${request.id}/plan`, {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          plan: {
            format: "e3-plan-v1",
            tasks: [
              {
                key,
                title: "Écrire la page",
                deliverable: "Une page",
                criteria: ["La page s’affiche"],
                dependencies: [],
              },
            ],
          },
        }),
      );
      request = E3RequestResponseSchema.parse(planned).request;
    };
    const phases = async () =>
      (
        await pool.query(
          "SELECT revision,phase FROM workflow_plans WHERE request_id=$1 ORDER BY revision",
          [request.id],
        )
      ).rows.map((row) => [row.revision, row.phase]);
    await plan("page");
    expect(await phases()).toEqual([[1, "production"]]);
    await ok(call("a", "PUT", `/api/e1/projects/${p}/phase`, { phase: "mvp" }));
    expect(await phases()).toEqual([[1, "production"]]);
    await plan("page-mvp");
    expect(await phases()).toEqual([
      [1, "production"],
      [2, "mvp"],
    ]);
  });

  it("ROLES-01 sets the formal roles switch with manage_access only, audited, off by default", async () => {
    const p = await teamProject("Rôles formels", ["c"]);
    const url = `/api/e1/projects/${p}/formal-approval-roles`;
    await refused(call("c", "PUT", url, { enabled: true }), 403, "FORBIDDEN");
    await refused(call("a", "PUT", url, { enabled: "yes" }), 400, "VALIDATION_ERROR");
    expect(await ok(call("a", "PUT", url, { enabled: true }))).toEqual({
      formalApprovalRoles: true,
    });
    expect((await ok(call("c", "GET", `/api/e1/projects/${p}`))).project.formalApprovalRoles).toBe(
      true,
    );
    await ok(call("a", "PUT", url, { enabled: false }));
    expect(
      (await audit(p))
        .filter((e) => e.type === "project.formal_roles_set")
        .map((e) => e.value)
        .reverse(),
    ).toEqual(["on", "off"]);
  });

  it("ROLES-02 the E6 gallery mandate accepts access levels when formal roles are off, roles when on", async () => {
    const A = fixture.projects.a;
    const rolesUrl = `/api/e1/projects/${A}/formal-approval-roles`;
    // The fixture project assigns formal roles, so it keeps them on.
    expect((await ok(call("accessOnly", "GET", `/api/e1/projects/${A}`))).project).toMatchObject({
      formalApprovalRoles: true,
    });
    // a plans and manages roles in A but does not manage access there.
    await refused(call("a", "PUT", rolesUrl, { enabled: false }), 403, "FORBIDDEN");
    const request = await (async () => {
      const base = `/api/e3/projects/${A}`;
      const prepared = await ok(
        call("a", "POST", `${base}/submission-previews`, {
          requestKey: randomUUID(),
          source: {
            kind: "direct",
            target: { kind: "unqualified" },
            title: "Mandat sans rôle formel",
            objective: "Vérifier qui peut valider la sélection.",
            result: "Le niveau d’accès suffit sans rôles formels.",
            criteria: ["Sélectionner plusieurs photos"],
            impacts: "",
          },
        }),
        201,
      );
      const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared);
      await ok(
        call("a", "POST", `${base}/submission-previews/${preview.id}/confirm`, {
          sha256: preview.sha256,
        }),
      );
      return E3RequestResponseSchema.parse(
        await ok(
          call("a", "POST", `${base}/requests`, {
            requestKey: randomUUID(),
            previewId: preview.id,
            sha256: preview.sha256,
          }),
          201,
        ),
      ).request;
    })();
    const registry = `/api/e6/projects/${A}/requests/${request.id}`;
    const result = `/api/e5/projects/${A}/requests/${request.id}`;
    const state = async () => E6RegistryResponseSchema.parse(await ok(call("a", "GET", registry)));
    const version = (s: Awaited<ReturnType<typeof state>>) => ({
      expectedVersion: s.expectedVersion,
      fingerprint: s.fingerprint,
      requestKey: randomUUID(),
    });
    const put = async (reviewerId: string | null, deciderId: string | null) =>
      call("a", "PUT", `${registry}/mandates`, {
        ...version(await state()),
        reviewerId,
        deciderId,
      });
    // e reads only; with review_candidate and no quality role, e is eligible by level only.
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.review_candidate')",
      [A, id("e")],
    );
    try {
      await ok(
        call("a", "POST", `${result}/annotation`, {
          requestKey: randomUUID(),
          expectedVersion: (await state()).expectedVersion,
          comment: "Vérifier la consigne actuelle.",
          target: "instructions",
        }),
      );
      expect((await put(id("e"), id("c"))).status, "roles on: e has no quality role").toBe(403);
      // CLR-B14: b's proof under the roles is void once the switch moves, and stays void after
      // it comes back, so a toggle never revives old evidence.
      await ok(put(id("b"), id("c")));
      const before = E6RegistryResponseSchema.parse(await ok(call("b", "GET", registry)));
      await ok(
        call("b", "POST", `${result}/review`, {
          ...version(before),
          status: "passed",
          notes: "Contrôle sous les rôles formels.",
        }),
      );
      expect((await ok(call("a", "GET", result))).proof).not.toBeNull();
      expect(await ok(call("accessOnly", "PUT", rolesUrl, { enabled: false }))).toEqual({
        formalApprovalRoles: false,
      });
      expect((await ok(call("a", "GET", result))).proof).toBeNull();
      await ok(call("accessOnly", "PUT", rolesUrl, { enabled: true }));
      expect(
        (await ok(call("a", "GET", result))).proof,
        "roles back on revive no proof",
      ).toBeNull();
      await ok(call("accessOnly", "PUT", rolesUrl, { enabled: false }));
      await ok(put(id("e"), id("c")));
      expect((await state()).reviewer).toEqual({ actorId: id("e"), available: true });
      // A level without the needed right still does not qualify.
      expect((await put(id("d"), id("c"))).status).toBe(403);
      // Roles back on: today's rule applies again and e no longer holds the mandate.
      await ok(call("accessOnly", "PUT", rolesUrl, { enabled: true }));
      expect((await state()).reviewer).toEqual({ actorId: id("e"), available: false });
    } finally {
      await call("accessOnly", "PUT", rolesUrl, { enabled: true });
      await put(null, null);
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.review_candidate'",
        [A, id("e")],
      );
    }
  });
});

describe("D37 approver fallback on a document", () => {
  it("FALLBACK-01 the requester approves alone only while nobody else can, recomputed at decision time", async () => {
    const p = await teamProject("Repli de l’approbation");
    await ok(setLevel(p, "a", "b", "manage"));
    let request = await submit(p, "Repli de l’approbation");
    const e3 = `/api/e3/projects/${p}/requests/${request.id}`;
    request = E3RequestResponseSchema.parse(
      await ok(
        call("a", "PUT", `${e3}/triage`, {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          channel: "documentation",
          risk: "low",
          priority: 0,
        }),
      ),
    ).request;
    const url = `/api/e6/projects/${p}/requests/${request.id}/document`;
    let doc = await ok(call("a", "GET", url));
    const read = async (who: Who = "a") => {
      doc = await ok(call(who, "GET", url));
      return doc;
    };
    const command = (data: object) => ({
      requestKey: randomUUID(),
      expectedVersion: doc.version,
      expectedRequestVersion: doc.requestVersion,
      ...data,
    });
    const apply = async (who: Who, data: object) => {
      doc = await ok(call(who, "POST", url, command(data)));
      return doc;
    };
    const observed = () => ({ sha256: doc.draft.sha256, basis: doc.basis });
    await apply("a", { kind: "draft", text: "Accès simple : trois niveaux." });

    // b, at Can manage, can review and accept: a may not take either step.
    expect(doc.approvers).toEqual({
      review: { candidateIds: [id("b")], suggestedId: id("b"), requesterOnly: false },
      accept: { candidateIds: [id("b")], suggestedId: id("b"), requesterOnly: false },
    });
    await refused(
      call(
        "a",
        "POST",
        url,
        command({ kind: "mandate", reviewerId: id("a"), acceptorId: id("a") }),
      ),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );
    await refused(
      call(
        "a",
        "POST",
        url,
        command({ kind: "mandate", reviewerId: id("b"), acceptorId: id("a") }),
      ),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );
    // b may name themself, never the requester while b can take the step.
    await refused(
      call(
        "b",
        "POST",
        url,
        command({ kind: "mandate", reviewerId: id("b"), acceptorId: id("a") }),
      ),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );

    // Nobody else can approve once b only views: the requester is the one person left.
    await ok(setLevel(p, "a", "b", "view"));
    await read();
    expect(doc.approvers).toEqual({
      review: { candidateIds: [id("a")], suggestedId: id("a"), requesterOnly: true },
      accept: { candidateIds: [id("a")], suggestedId: id("a"), requesterOnly: true },
    });
    await apply("a", { kind: "mandate", reviewerId: id("a"), acceptorId: id("a") });
    expect(doc.actions).toMatchObject({ review: true, accept: false });

    // e becomes eligible between the mandate and the review: self-approval is refused again.
    await ok(setLevel(p, "a", "e", "contribute"));
    await read();
    expect(doc.actions.review).toBe(false);
    expect(doc.approvers.review).toEqual({
      candidateIds: [id("e")],
      suggestedId: id("e"),
      requesterOnly: false,
    });
    await refused(
      call(
        "a",
        "POST",
        url,
        command({ kind: "review", outcome: "approved", note: "", ...observed() }),
      ),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );

    // e leaves the contributor level: a approves alone, and the record says so.
    await ok(setLevel(p, "a", "e", "view"));
    await read();
    expect(doc.actions.review).toBe(true);
    // A client that cannot show "Approved without independent review" never takes the step.
    expect((await ok(call("a", "GET", url, undefined, {}))).actions.review).toBe(false);
    await refused(
      call(
        "a",
        "POST",
        url,
        command({ kind: "review", outcome: "approved", note: "", ...observed() }),
        {},
      ),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );
    await apply("a", { kind: "review", outcome: "approved", note: "", ...observed() });
    expect(doc.status).toBe("reviewed");
    expect(doc.history.at(-1)).toMatchObject({
      kind: "review",
      actorId: id("a"),
      current: true,
      withoutIndependentReview: true,
    });
    // A manager added before the acceptance takes the acceptance back from the requester; the
    // lone review stays current with its mark, as solo plan decisions do (D37 reading 2, D17).
    await ok(setLevel(p, "a", "c", "manage"));
    await read();
    expect(doc.status).toBe("reviewed");
    expect(doc.history.at(-1)).toMatchObject({
      kind: "review",
      current: true,
      withoutIndependentReview: true,
    });
    expect(doc.actions.accept).toBe(false);
    expect(doc.approvers.accept).toEqual({
      candidateIds: [id("c")],
      suggestedId: id("c"),
      requesterOnly: false,
    });
    await refused(
      call("a", "POST", url, command({ kind: "accept", ...observed() })),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );
    await ok(setLevel(p, "a", "c", "view"));
    await read();
    expect(doc.status).toBe("reviewed");
    await refused(
      call("a", "POST", url, command({ kind: "accept", ...observed() }), {}),
      403,
      "SELF_REVIEW_FORBIDDEN",
    );
    await apply("a", { kind: "accept", ...observed() });
    expect(doc.status).toBe("accepted");
    expect(doc.history.at(-1)).toMatchObject({
      kind: "accept",
      actorId: id("a"),
      current: true,
      withoutIndependentReview: true,
    });
    // An older client reads neither the approver choice nor the mark.
    const legacy = await ok(call("a", "GET", url, undefined, {}));
    expect("approvers" in legacy).toBe(false);
    expect(JSON.stringify(legacy.history)).not.toContain("withoutIndependentReview");
    // D37 reading 2 (refused by the owner): once the other holders return, the lone review and
    // acceptance stay current and keep their mark; the access audit records each step.
    await ok(setLevel(p, "a", "e", "contribute"));
    await ok(setLevel(p, "a", "b", "manage"));
    await read();
    expect(doc.status).toBe("accepted");
    expect(doc.history.filter((x: { current?: boolean }) => x.current)).toMatchObject([
      { kind: "review", actorId: id("a"), withoutIndependentReview: true },
      { kind: "accept", actorId: id("a"), withoutIndependentReview: true },
    ]);
  });

  it("FALLBACK-02 suggests a manager first, then a contributor, and never the requester while another can", async () => {
    const p = await teamProject("Approbateur suggéré");
    await ok(setLevel(p, "a", "b", "manage"));
    await ok(setLevel(p, "a", "c", "contribute"));
    await ok(setLevel(p, "a", "e", "manage"));
    let request = await submit(p, "Approbateur suggéré");
    request = E3RequestResponseSchema.parse(
      await ok(
        call("a", "PUT", `/api/e3/projects/${p}/requests/${request.id}/triage`, {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          channel: "documentation",
          risk: "low",
          priority: 0,
        }),
      ),
    ).request;
    const url = `/api/e6/projects/${p}/requests/${request.id}/document`;
    const doc = await ok(call("c", "GET", url));
    const others = sorted([id("b"), id("c"), id("e")]);
    for (const step of ["review", "accept"] as const) {
      expect(sorted(doc.approvers[step].candidateIds)).toEqual(others);
      expect([id("b"), id("e")]).toContain(doc.approvers[step].suggestedId);
      expect(doc.approvers[step].requesterOnly).toBe(false);
    }
    // With only a contributor left besides the requester, the contributor is suggested.
    await ok(setLevel(p, "a", "b", "view"));
    await ok(setLevel(p, "a", "e", "view"));
    const after = await ok(call("c", "GET", url));
    expect(after.approvers.review).toEqual({
      candidateIds: [id("c")],
      suggestedId: id("c"),
      requesterOnly: false,
    });
  });

  // Review finding (pending the owner's word): a workflow manager may name themself, and one
  // person other than the requester holds both steps when nobody else can take either.
  async function documentOf(p: string, name: string, requester: Who, manager: Who) {
    // An idea project's request quotes the project name.
    let request = await submit(p, name, requester);
    request = E3RequestResponseSchema.parse(
      await ok(
        call(manager, "PUT", `/api/e3/projects/${p}/requests/${request.id}/triage`, {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          channel: "documentation",
          risk: "low",
          priority: 0,
        }),
      ),
    ).request;
    const url = `/api/e6/projects/${p}/requests/${request.id}/document`;
    let doc = await ok(call(requester, "GET", url));
    const apply = async (who: Who, data: object, status = 200) => {
      const result = await call(who, "POST", url, {
        requestKey: randomUUID(),
        expectedVersion: doc.version,
        expectedRequestVersion: doc.requestVersion,
        ...data,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      if (status === 200) doc = result.body;
      return result.body;
    };
    await apply(requester, { kind: "draft", text: "Accès simple : un gestionnaire approuve." });
    return { url, apply, doc: () => doc };
  }

  it("FALLBACK-03 a requester and one manager finish a document, with an independent review", async () => {
    const p = await teamProject("Requérant et gestionnaire", ["b", "c"]);
    await ok(setLevel(p, "a", "b", "manage"));
    await ok(setLevel(p, "a", "c", "contribute"));
    // a, the creator, steps back to Can view: b is the one manager and takes both steps.
    await ok(setLevel(p, "b", "a", "view"));
    const document = await documentOf(p, "Requérant et gestionnaire", "c", "b");
    const { review, accept } = document.doc().approvers;
    expect([review.suggestedId, accept.suggestedId]).toEqual([id("b"), id("b")]);
    expect(review.requesterOnly || accept.requesterOnly).toBe(false);
    // The suggestion is taken as it stands: b names themself for both steps, then decides.
    await document.apply("b", {
      kind: "mandate",
      reviewerId: review.suggestedId,
      acceptorId: accept.suggestedId,
    });
    const observed = () => ({ sha256: document.doc().draft.sha256, basis: document.doc().basis });
    await document.apply("b", { kind: "review", outcome: "approved", note: "", ...observed() });
    await document.apply("b", { kind: "accept", ...observed() });
    expect(document.doc().status).toBe("accepted");
    expect(JSON.stringify(document.doc().history)).not.toContain("withoutIndependentReview");
    // The requester still never takes a step while b can.
    const refusal = await document.apply(
      "b",
      { kind: "mandate", reviewerId: id("c"), acceptorId: id("b") },
      403,
    );
    expect(refusal.error.code).toBe("SELF_REVIEW_FORBIDDEN");
  });

  it("FALLBACK-04 with a manager and another contributor, two different people decide", async () => {
    const p = await teamProject("Deux approbateurs", ["b", "c", "e"]);
    await ok(setLevel(p, "a", "b", "manage"));
    await ok(setLevel(p, "a", "c", "contribute"));
    await ok(setLevel(p, "a", "e", "contribute"));
    // a, the creator, steps back to Can view: b is the one manager.
    await ok(setLevel(p, "b", "a", "view"));
    const document = await documentOf(p, "Deux approbateurs", "c", "b");
    const { review, accept } = document.doc().approvers;
    // A manager first for one step, the other contributor for the other.
    expect([review.suggestedId, accept.suggestedId]).toEqual([id("b"), id("e")]);
    // Two different people exist, so one person may not take both steps.
    await document.apply("b", { kind: "mandate", reviewerId: id("b"), acceptorId: id("b") }, 403);
    await document.apply("b", {
      kind: "mandate",
      reviewerId: review.suggestedId,
      acceptorId: accept.suggestedId,
    });
    const observed = () => ({ sha256: document.doc().draft.sha256, basis: document.doc().basis });
    await document.apply("b", { kind: "review", outcome: "approved", note: "", ...observed() });
    await document.apply("e", { kind: "accept", ...observed() });
    expect(document.doc().status).toBe("accepted");
    expect(JSON.stringify(document.doc().history)).not.toContain("withoutIndependentReview");
  });
});

describe("D32 addendum: Chat deletes", () => {
  const chat = (projectId: string) => `/api/chat/projects/${projectId}`;
  async function mainOf(projectId: string, who: Who) {
    const listed = await ok(call(who, "GET", `${chat(projectId)}/conversations`));
    return listed.conversations.find((c: { isDefault: boolean }) => c.isDefault) as {
      id: string;
    };
  }
  const draft = async (projectId: string, who: Who, conversation: string, title: string) =>
    (
      await ok(
        call(who, "POST", `${chat(projectId)}/conversations/${conversation}/drafts`, {
          requestKey: randomUUID(),
          title,
        }),
        201,
      )
    ).draft as { id: string };

  it("CHAT-DELETE-01 deletes one's own unshared draft and refuses a shared one", async () => {
    const p = await teamProject("Brouillons supprimés", ["b", "c"]);
    const main = await mainOf(p, "b");
    const kept = await draft(p, "b", main.id, "À garder");
    const gone = await draft(p, "b", main.id, "À supprimer");
    const url = (draftId: string) => `${chat(p)}/drafts/${draftId}`;
    // Another member, a manager of the project and an outsider all get the same 404.
    for (const who of ["a", "c", "d"] as const)
      await refused(call(who, "DELETE", url(gone.id)), 404, "NOT_FOUND");
    // The CSRF gate of the other Chat writes.
    const forged = await app.inject({
      method: "DELETE",
      url: url(gone.id),
      headers: { origin: context.webOrigin, cookie: cookies.b },
    });
    expect(forged.statusCode).toBe(403);
    expect((await call("b", "DELETE", url(gone.id))).status).toBe(204);
    await refused(call("b", "DELETE", url(gone.id)), 404, "NOT_FOUND");
    await refused(call("b", "DELETE", url(randomUUID())), 404, "NOT_FOUND");
    const listed = await ok(call("b", "GET", `${chat(p)}/drafts`));
    expect(listed.drafts.map((d: { id: string }) => d.id)).toEqual([kept.id]);

    // A draft already shared as a request keeps its own history: it is not deleted.
    const request = await submit(p, "Brouillons supprimés");
    await pool.query("UPDATE chat_drafts SET state='shared',request_id=$2 WHERE id=$1", [
      kept.id,
      request.id,
    ]);
    await refused(call("b", "DELETE", url(kept.id)), 409, "CONFLICT");
    const stored = await pool.query("SELECT state FROM chat_drafts WHERE id=$1", [kept.id]);
    expect(stored.rows).toEqual([{ state: "shared" }]);
    // The database refuses it too, whatever the caller; the probe rolls back either way.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await expect(client.query("DELETE FROM chat_drafts WHERE id=$1", [kept.id])).rejects.toThrow(
        /shared Chat draft/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("CHAT-DELETE-02 deletes one's own empty conversation, keeps messages, and recreates Main empty", async () => {
    const p = await teamProject("Conversations supprimées", ["b", "c"]);
    const created = await ok(
      call("b", "POST", `${chat(p)}/conversations`, { requestKey: randomUUID(), title: "Vide" }),
      201,
    );
    const empty = created.conversation.id as string;
    const url = (conversation: string) => `${chat(p)}/conversations/${conversation}`;
    for (const who of ["a", "c", "d"] as const)
      await refused(call(who, "DELETE", url(empty)), 404, "NOT_FOUND");
    expect((await call("b", "DELETE", url(empty))).status).toBe(204);
    await refused(call("b", "GET", url(empty)), 404, "NOT_FOUND");
    await refused(call("b", "DELETE", url(empty)), 404, "NOT_FOUND");

    // A conversation with a message, or with a draft, is not empty.
    const main = await mainOf(p, "b");
    await ok(
      call("b", "POST", `${url(main.id)}/messages`, { requestKey: randomUUID(), text: "Bonjour" }),
      201,
    );
    await refused(call("b", "DELETE", url(main.id)), 409, "CONFLICT");
    const withDraft = await ok(
      call("b", "POST", `${chat(p)}/conversations`, { requestKey: randomUUID(), title: "Idée" }),
      201,
    );
    await draft(p, "b", withDraft.conversation.id, "Une idée");
    await refused(call("b", "DELETE", url(withDraft.conversation.id)), 409, "CONFLICT");
    const messages = await pool.query(
      "SELECT count(*)::int AS n FROM chat_messages WHERE conversation_id=$1",
      [main.id],
    );
    expect(messages.rows[0].n).toBe(1);

    // c deletes an empty Main; the next read recreates an empty one.
    const cMain = await mainOf(p, "c");
    expect((await call("c", "DELETE", url(cMain.id))).status).toBe(204);
    const recreated = await mainOf(p, "c");
    expect(recreated.id).not.toBe(cMain.id);
    const opened = await ok(call("c", "GET", url(recreated.id)));
    expect(opened).toMatchObject({ messages: [], drafts: [], conversation: { title: "Main" } });
    // No route deletes a message.
    expect(
      app.hasRoute({
        method: "DELETE",
        url: "/api/chat/projects/:projectId/conversations/:conversationId/messages/:messageId",
      }),
    ).toBe(false);
  });
});
