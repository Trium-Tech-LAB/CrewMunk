import { describe, expect, it } from "vitest";
import {
  AcceptInvitationBodySchema,
  AcceptInvitationResponseSchema,
  AccessLevelCapabilities,
  AccessLevelScope,
  CapabilitySchema,
  CreateInvitationBodySchema,
  CreateInvitationResponseSchema,
  ErrorResponseSchema,
  LoginBodySchema,
  LogoutResponseSchema,
  MemberLabelSchema,
  MemberParamsSchema,
  MembersResponseSchema,
  OrganizationDtoSchema,
  ProjectDtoSchema,
  ProjectIdParamsSchema,
  ProjectResponseSchema,
  ProjectsResponseSchema,
  RemoveMembershipResponseSchema,
  SessionResponseSchema,
  UserDtoSchema,
  accessLevelOf,
} from "../src/e1.js";
import * as E1 from "../src/e1.js";
import { UpdateProjectRepositorySchema } from "../src/project-repositories.js";

const id = "0b307d1b-ac76-40c1-95bd-dd5cf03267d8";
const user = { id: "auth-user", name: "Identité synthétique", email: "person@example.invalid" };
const project = {
  id,
  name: "Projet A",
  organization: { id, name: "Organisation" },
  capabilities: ["project.read"],
};

describe("contrats E1 nouveaux", () => {
  it("valide la cible et l’usage avant d’enregistrer une association GitHub", () => {
    const input = {
      fullName: "equipe/sdk",
      visibility: "public",
      branch: "release/v1",
      usage: "  SDK  ",
    };
    expect(UpdateProjectRepositorySchema.parse(input).usage).toBe("SDK");
    for (const patch of [
      { usage: "a\0b" },
      { branch: "HEAD" },
      { branch: "-option" },
      { visibility: undefined },
      { accessMode: "admin" },
      { expectedAccessMode: "write" },
    ]) {
      expect(UpdateProjectRepositorySchema.safeParse({ ...input, ...patch }).success).toBe(false);
    }
  });
  it("valide UUID applicatifs et identifiants Better Auth textuels bornés", () => {
    expect(ProjectIdParamsSchema.safeParse({ projectId: "projet" }).success).toBe(false);
    expect(ProjectIdParamsSchema.parse({ projectId: id })).toEqual({ projectId: id });
    expect(MemberParamsSchema.parse({ projectId: id, userId: user.id }).userId).toBe(user.id);
    expect(UserDtoSchema.safeParse({ ...user, id: "" }).success).toBe(false);
    expect(UserDtoSchema.safeParse({ ...user, id: "x".repeat(129) }).success).toBe(false);
  });
  it("normalise email mais préserve exactement le password", () => {
    expect(
      LoginBodySchema.parse({ email: " PERSON@EXAMPLE.INVALID ", password: "  secret de test  " }),
    ).toEqual({ email: user.email, password: "  secret de test  " });
    expect(CreateInvitationBodySchema.parse({ targetEmail: " PERSON@EXAMPLE.INVALID " })).toEqual({
      targetEmail: user.email,
    });
    expect(LoginBodySchema.safeParse({ email: user.email, password: "" }).success).toBe(false);
    expect(
      LoginBodySchema.safeParse({ email: user.email, password: "x".repeat(129) }).success,
    ).toBe(false);
  });
  it("refuse champs inconnus même dans les objets imbriqués", () => {
    expect(
      LoginBodySchema.safeParse({ email: user.email, password: "test", role: "admin" }).success,
    ).toBe(false);
    expect(
      ProjectDtoSchema.safeParse({
        ...project,
        organization: { ...project.organization, admin: true },
      }).success,
    ).toBe(false);
    expect(
      MemberParamsSchema.safeParse({ projectId: id, userId: user.id, role: "admin" }).success,
    ).toBe(false);
  });
  it("limite les capacités et les trie pour les DTO", () => {
    expect(CapabilitySchema.safeParse("admin").success).toBe(false);
    expect(
      ProjectDtoSchema.parse({
        ...project,
        capabilities: ["project.read", "project.manage_access"],
      }).capabilities,
    ).toEqual(["project.manage_access", "project.read"]);
    expect(
      MembersResponseSchema.safeParse({ members: [{ user, capabilities: ["admin"] }] }).success,
    ).toBe(false);
  });
  it("n’accepte ni token ni DTO brut Better Auth dans la session", () => {
    const session = { user, expiresAt: "2026-11-17T12:00:00.000Z" };
    expect(SessionResponseSchema.parse(session)).toEqual(session);
    expect(SessionResponseSchema.safeParse({ ...session, token: "interdit" }).success).toBe(false);
    expect(
      SessionResponseSchema.safeParse({ ...session, user: { ...user, token: "interdit" } }).success,
    ).toBe(false);
    expect(SessionResponseSchema.safeParse({ ...session, expiresAt: "demain" }).success).toBe(
      false,
    );
  });
  it("borne les noms et conserve les enveloppes de projet", () => {
    expect(OrganizationDtoSchema.safeParse({ id, name: "" }).success).toBe(false);
    expect(OrganizationDtoSchema.safeParse({ id, name: "x".repeat(101) }).success).toBe(false);
    expect(ProjectResponseSchema.parse({ project })).toEqual({ project });
    expect(ProjectsResponseSchema.parse({ projects: [] })).toEqual({ projects: [] });
    expect(ProjectsResponseSchema.safeParse({ projects: [], token: "interdit" }).success).toBe(
      false,
    );
  });
  it("valide le seul token local base64url43 et sa livraison explicitement bornée", () => {
    expect(AcceptInvitationBodySchema.parse({ token: "a".repeat(43) }).token).toHaveLength(43);
    for (const token of ["a".repeat(42), "a".repeat(44), `${"a".repeat(42)}=`]) {
      expect(AcceptInvitationBodySchema.safeParse({ token }).success).toBe(false);
    }
    expect(
      CreateInvitationResponseSchema.parse({
        invitation: { id, projectId: id, targetUser: user, expiresAt: "2026-11-17T12:00:00Z" },
        localDelivery: { token: "a".repeat(43) },
      }).localDelivery.token,
    ).toHaveLength(43);
    expect(AcceptInvitationResponseSchema.safeParse({ project, joined: "true" }).success).toBe(
      false,
    );
  });
  it("refuse compteurs négatifs/non entiers et déconnexion non confirmée", () => {
    expect(
      RemoveMembershipResponseSchema.parse({ removed: false, cancelledInvitations: 0 }),
    ).toEqual({ removed: false, cancelledInvitations: 0 });
    for (const cancelledInvitations of [-1, 1.2]) {
      expect(
        RemoveMembershipResponseSchema.safeParse({ removed: true, cancelledInvitations }).success,
      ).toBe(false);
    }
    expect(LogoutResponseSchema.safeParse({ signedOut: false }).success).toBe(false);
    expect(LogoutResponseSchema.parse({ signedOut: true })).toEqual({ signedOut: true });
  });
  it("impose codes et messages d’erreur exacts sans détail privé", () => {
    const error = { code: "NOT_FOUND", message: "Ressource introuvable." };
    expect(ErrorResponseSchema.parse({ error })).toEqual({ error });
    expect(
      ErrorResponseSchema.safeParse({ error: { ...error, message: "SQL secret" } }).success,
    ).toBe(false);
    expect(ErrorResponseSchema.safeParse({ error: { ...error, stack: "interdit" } }).success).toBe(
      false,
    );
    expect(
      ErrorResponseSchema.safeParse({ error: { code: "UNKNOWN", message: error.message } }).success,
    ).toBe(false);
  });
});

describe("D37 access levels", () => {
  it("covers every capability once: three presets, the spending right and the build right", () => {
    const { view, contribute, manage } = AccessLevelCapabilities;
    expect(view).toEqual(["project.read"]);
    expect(contribute.slice(0, 1)).toEqual(view);
    expect(manage.slice(0, contribute.length)).toEqual(contribute);
    expect(contribute).toHaveLength(8);
    expect(manage).toHaveLength(13);
    expect([...manage, "project.admit_metered_run", "project.build_candidate"].sort()).toEqual(
      [...CapabilitySchema.options].sort(),
    );
    expect(AccessLevelScope).toEqual(manage.slice(1));
  });
  it("reads a preset exactly, outside rights ignored, and anything else as custom", () => {
    expect(accessLevelOf(["project.read"])).toBe("view");
    expect(accessLevelOf([...AccessLevelCapabilities.contribute].reverse())).toBe("contribute");
    expect(
      accessLevelOf([
        ...AccessLevelCapabilities.manage,
        "project.admit_metered_run",
        "project.build_candidate",
      ]),
    ).toBe("manage");
    expect(accessLevelOf(["project.read", "project.submit_requests"])).toBe("custom");
    expect(accessLevelOf(AccessLevelCapabilities.manage.slice(0, -1))).toBe("custom");
    expect(accessLevelOf([])).toBe("custom");
  });
  it("bounds a label and refuses control and format characters", () => {
    expect(MemberLabelSchema.parse("  Marketing ")).toBe("Marketing");
    for (const label of [
      "",
      "   ",
      "x".repeat(41),
      "Dev\u0007",
      "Dev\u202e",
      "A\u200bB",
      "Dev\u2028ops",
      "Dev\u2029ops",
      "Dev\ue000",
    ])
      expect(MemberLabelSchema.safeParse(label).success, JSON.stringify(label)).toBe(false);
    expect(MemberLabelSchema.parse("Développeuse · front")).toBe("Développeuse · front");
  });
  it("keeps the project phase and settings optional on the project read", () => {
    expect(ProjectDtoSchema.parse(project)).toEqual(project);
    expect(ProjectDtoSchema.parse({ ...project, phase: "production" }).phase).toBe("production");
    expect(ProjectDtoSchema.safeParse({ ...project, phase: "prod" }).success).toBe(false);
  });
  it("D34 sets the project's default and allowed harnesses, and reads the qualified profiles", () => {
    const contracts = E1 as Record<
      string,
      { safeParse?: (value: unknown) => { success: boolean } }
    >;
    const body = (value: unknown) =>
      contracts.SetProjectHarnessBodySchema?.safeParse?.(value).success;
    // null leaves the default to the product: Pi once it is qualified (D56 answer 3).
    expect(body({ defaultHarness: null, allowed: [] })).toBe(true);
    expect(body({ defaultHarness: "pi", allowed: ["pi", "opencode"] })).toBe(true);
    for (const wrong of [
      { defaultHarness: "claude", allowed: [] },
      { defaultHarness: null, allowed: ["claude"] },
      { defaultHarness: null },
      { defaultHarness: null, allowed: [], extra: true },
    ])
      expect(body(wrong), JSON.stringify(wrong)).toBe(false);
    const read = (value: unknown) =>
      contracts.ProjectHarnessResponseSchema?.safeParse?.(value).success;
    const settings = {
      defaultHarness: null,
      allowed: ["pi"],
      current: "pi",
      canManage: false,
      profiles: [
        {
          harness: "pi",
          model: "deepseek-v4.1-flash",
          effort: "not_applicable",
          profileSha256: "a".repeat(64),
          qualifiedAt: "2026-12-01T10:00:00.000Z",
        },
      ],
    };
    expect(read(settings)).toBe(true);
    // No harness pinned yet: the revision runs this instance's own profile (OpenCode).
    expect(read({ ...settings, current: null, profiles: [] })).toBe(true);
    expect(read({ ...settings, current: "claude" })).toBe(false);
    expect(contracts.ProjectAccessEventTypeSchema?.safeParse?.("project.harness_set").success).toBe(
      true,
    );
  });
});
