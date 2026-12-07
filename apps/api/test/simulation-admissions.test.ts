import type { PoolClient } from "@crewmunk/db";
import { expect, it, vi } from "vitest";
import {
  assertSimulationAdmission,
  parseSimulationAdmissionLimit,
} from "../src/simulation-admissions.js";

it("valide la limite optionnelle sans inventer de plafond", () => {
  expect(parseSimulationAdmissionLimit(undefined)).toBeUndefined();
  expect(parseSimulationAdmissionLimit("0")).toBe(0);
  expect(parseSimulationAdmissionLimit("7")).toBe(7);
  expect(parseSimulationAdmissionLimit(100_000)).toBe(100_000);
  for (const invalid of ["", " 1 ", "-1", 1.5, "1e3", "100001", "NaN"]) {
    expect(() => parseSimulationAdmissionLimit(invalid)).toThrow();
  }
});

it("refuse l’admission à la limite, sans exposer le nombre d’exécutions", async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ exhausted: false }] })
    .mockResolvedValueOnce({ rows: [{ exhausted: true }] });
  const client = { query } as unknown as PoolClient;
  await expect(assertSimulationAdmission(client, "project", undefined)).resolves.toBeUndefined();
  await expect(assertSimulationAdmission(client, "project", 0)).rejects.toMatchObject({
    code: "SIMULATION_ADMISSION_LIMIT",
  });
  expect(query).not.toHaveBeenCalled();
  await expect(assertSimulationAdmission(client, "project", 3)).resolves.toBeUndefined();
  await expect(assertSimulationAdmission(client, "project", 3)).rejects.toMatchObject({
    code: "SIMULATION_ADMISSION_LIMIT",
  });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenLastCalledWith(expect.any(String), ["project", 2]);
});
