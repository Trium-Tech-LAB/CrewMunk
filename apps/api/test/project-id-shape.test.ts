// PROJECT-ID-01: a project id PostgreSQL cannot read as a uuid never reaches SQL, where it failed
// as a 500 (22P02); it answers as an unknown project does (the e3 recipe compares both answers).
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AccessControl } from "../src/access.js";

const statements: unknown[][] = [];
const connection = {
  query: async (_sql: string, params: unknown[] = []) => {
    statements.push(params);
    // The clearance row of a cleared member, with no readable project (the left join).
    return { rows: [{ restore_pending: false, restore_quarantined: false, id: null }] };
  },
};
let connected = 0;
const pool = {
  connect: async () => {
    connected++;
    return connection;
  },
};
const access = new AccessControl(
  ...([pool, {}, {}] as unknown as ConstructorParameters<typeof AccessControl>),
);

it.each(["not-a-uuid", "", "0", `${randomUUID()}x`, `{${randomUUID()}}`])(
  "answers %j as an unknown project without sending it to SQL",
  async (id) => {
    statements.length = 0;
    await expect(access.projectFor(connection as never, "member", id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // The clearance is still read, with no project named.
    expect(statements).toEqual([["member", null]]);
    await expect(access.transaction({} as never, id, async () => "reached")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(connected).toBe(0);
  },
);

it("sends a well-formed project id, in either case, as it came", async () => {
  statements.length = 0;
  const id = randomUUID().toUpperCase();
  await expect(access.projectFor(connection as never, "member", id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(statements).toEqual([["member", id]]);
});
