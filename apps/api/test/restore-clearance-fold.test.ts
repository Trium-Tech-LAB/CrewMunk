// COLLAB19 (D67), 342952cd: the restore clearance is two columns of the project access read, not a
// query of its own. Its refusal must hold wherever a project is resolved, the local gallery
// preview's projectFor included, which runs without the session gate.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AccessControl } from "../src/access.js";

const project = {
  id: randomUUID(),
  name: "Recette",
  organization_id: randomUUID(),
  organization_name: "Organisation",
  phase: null,
  formal_approval_roles: false,
  capabilities: ["project.read"],
};
const unreadable = Object.fromEntries(Object.keys(project).map((key) => [key, null]));

// One connection answering the access read with the given rows, recording every statement.
function read(rows: object[]) {
  const statements: string[] = [];
  const connection = {
    query: async (sql: string) => {
      statements.push(sql);
      return { rows };
    },
  };
  const access = new AccessControl(
    ...([{}, {}, {}] as unknown as ConstructorParameters<typeof AccessControl>),
  );
  return {
    statements,
    projectFor: () => access.projectFor(connection as never, "member", project.id),
  };
}
const clearance = (pending: boolean, quarantined: boolean) => ({
  restore_pending: pending,
  restore_quarantined: quarantined,
});

it.each([
  ["a member awaiting the operator's decision", clearance(true, false), "REAUTHORIZATION_REQUIRED"],
  ["anyone while the copy is quarantined", clearance(false, true), "RESTORE_QUARANTINED"],
  ["a pending member of a quarantined copy", clearance(true, true), "REAUTHORIZATION_REQUIRED"],
])("refuses %s even on a readable project, in the access read itself", async (_, state, code) => {
  const reading = read([{ ...state, ...project }]);
  await expect(reading.projectFor()).rejects.toMatchObject({ code });
  expect(reading.statements).toHaveLength(1);
  expect(reading.statements[0]).toContain("restore_quarantined()");
});

it("refuses when the read returns no clearance row at all (fail closed)", async () => {
  await expect(read([]).projectFor()).rejects.toMatchObject({ code: "REAUTHORIZATION_REQUIRED" });
});

it("keeps NOT_FOUND for a cleared member with no readable project (the left join's row)", async () => {
  const reading = read([{ ...clearance(false, false), ...unreadable }]);
  await expect(reading.projectFor()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(reading.statements).toHaveLength(1);
});

it("returns the project to a cleared member with one query", async () => {
  const reading = read([{ ...clearance(false, false), ...project }]);
  await expect(reading.projectFor()).resolves.toMatchObject({
    id: project.id,
    capabilities: ["project.read"],
  });
  expect(reading.statements).toHaveLength(1);
});
