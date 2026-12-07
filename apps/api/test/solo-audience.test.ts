// D11: a submission previewed on a solo instance names its one reader, not future members.
import { randomUUID } from "node:crypto";
import { E3SubmissionPayloadSchema, canonicalJson } from "@crewmunk/contracts";
import { expect, it } from "vitest";
import { audience, previewDto } from "../src/workflow/data.js";

const payload = E3SubmissionPayloadSchema.parse({
  format: "e3-submission-v1",
  projectId: randomUUID(),
  title: "Carnet",
  objective: "Noter",
  result: "Une liste",
  criteria: ["La liste s’affiche"],
  impacts: "",
  target: { kind: "unqualified" },
  packet: null,
  audience,
});
const row = {
  id: randomUUID(),
  source_kind: "direct",
  sha256: "a".repeat(64),
  created_at: new Date("2026-11-28T10:00:00Z"),
  expires_at: new Date("2026-11-28T10:05:00Z"),
  confirmed_at: null,
};

it("labels the audience of a solo preview as its only reader, and a team one unchanged", () => {
  expect(previewDto(row, payload, true).audienceLabel).toBe("Vous seul, sur ce poste");
  expect(previewDto(row, payload, false).audienceLabel).toBe(
    "Lecteurs habilités actuels et futurs de ce projet",
  );
  // The label is display only: the hashed snapshot is the same in both modes.
  expect(previewDto(row, payload, true).canonicalJson).toBe(canonicalJson(payload));
});
