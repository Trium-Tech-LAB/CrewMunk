// ROUTE-ID-01: a request id PostgreSQL cannot read as a uuid, or a revision it cannot read as an
// int4 above zero, never reaches SQL, where it failed as a 500 (22P02, 22003); it answers as an
// unknown one does (the e3 recipe compares both answers over HTTP, route by route).
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { requestRow, revisionNumber } from "../src/workflow/data.js";

const statements: unknown[][] = [];
const client = {
  query: async (_sql: string, params: unknown[] = []) => {
    statements.push(params);
    return { rowCount: 0, rows: [] };
  },
};
const project = randomUUID();

it.each(["not-a-uuid", "", "0", `${randomUUID()}x`, `{${randomUUID()}}`])(
  "answers request %j as an unknown request without sending it to SQL",
  async (id) => {
    statements.length = 0;
    await expect(requestRow(client as never, project, id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(statements).toEqual([]);
  },
);

it("sends a well-formed request id, in either case, as it came", async () => {
  statements.length = 0;
  const id = randomUUID().toUpperCase();
  await expect(requestRow(client as never, project, id)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(statements).toEqual([[id, project]]);
});

it.each(["abc", "", "0", "-1", "01", "1.5", "1e3", " 1", "0x1", "2147483648", "99999999999"])(
  "answers revision %j as an unknown revision",
  (n) => {
    expect(() => revisionNumber(n)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  },
);

it("reads every revision PostgreSQL can store, up to the int4 maximum", () => {
  expect(revisionNumber("1")).toBe(1);
  expect(revisionNumber("2147483647")).toBe(2_147_483_647);
});
