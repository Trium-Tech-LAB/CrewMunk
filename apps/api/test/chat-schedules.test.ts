// P3 lot F1: a reminder's times are local to its owner's zone, clock changes included.
import { describe, expect, test } from "vitest";
import { knownZone, nextRun, zonedInstant } from "../src/chat-schedules.js";

const at = (iso: string) => new Date(iso);
const paris = "Europe/Paris";

describe("SCHED-U01 local wall times", () => {
  test("a winter and a summer time in Paris", () => {
    expect(zonedInstant({ year: 2026, month: 1, day: 9, hour: 9, minute: 0 }, paris)).toEqual(
      at("2026-01-09T08:00:00Z"),
    );
    expect(zonedInstant({ year: 2026, month: 7, day: 9, hour: 9, minute: 0 }, paris)).toEqual(
      at("2026-07-09T07:00:00Z"),
    );
  });
  test("a time skipped by the spring change lands just after the gap", () => {
    // 29 March 2026: 02:00 to 03:00 does not exist in Paris.
    expect(zonedInstant({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, paris)).toEqual(
      at("2026-03-29T01:30:00Z"),
    );
  });
  test("a time repeated by the autumn change takes its first occurrence", () => {
    // 25 October 2026: 02:30 happens twice in Paris, first at UTC+2.
    expect(zonedInstant({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 }, paris)).toEqual(
      at("2026-10-25T00:30:00Z"),
    );
  });
  test("far from UTC, the clock changes still fall where they do (Auckland, New York)", () => {
    const auckland = "Pacific/Auckland";
    // 27 September 2026: 02:00 to 03:00 does not exist in Auckland (UTC+12 to UTC+13).
    expect(zonedInstant({ year: 2026, month: 9, day: 27, hour: 2, minute: 30 }, auckland)).toEqual(
      at("2026-09-26T14:30:00Z"),
    );
    // 5 April 2026: 02:30 happens twice, first at UTC+13.
    expect(zonedInstant({ year: 2026, month: 4, day: 5, hour: 2, minute: 30 }, auckland)).toEqual(
      at("2026-04-04T13:30:00Z"),
    );
    const york = "America/New_York";
    expect(zonedInstant({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, york)).toEqual(
      at("2026-03-08T07:30:00Z"),
    );
    expect(zonedInstant({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, york)).toEqual(
      at("2026-11-01T05:30:00Z"),
    );
  });
  test("zones west of UTC and without changes", () => {
    expect(
      zonedInstant({ year: 2026, month: 12, day: 14, hour: 9, minute: 0 }, "America/New_York"),
    ).toEqual(at("2026-12-14T14:00:00Z"));
    expect(zonedInstant({ year: 2026, month: 12, day: 14, hour: 9, minute: 0 }, "UTC")).toEqual(
      at("2026-12-14T09:00:00Z"),
    );
  });
});

describe("SCHED-U02 next occurrence", () => {
  test("once: its time while ahead, then none", () => {
    const once = { every: "once" as const, at: "2026-12-19T09:00" };
    expect(nextRun(once, paris, at("2026-12-14T10:00:00Z"))).toEqual(at("2026-12-19T08:00:00Z"));
    expect(nextRun(once, paris, at("2026-12-19T08:00:00Z"))).toBeNull();
  });
  test("every day: later today, else tomorrow, across the spring change", () => {
    const daily = { every: "day" as const, time: "09:00" };
    expect(nextRun(daily, paris, at("2026-12-14T07:59:00Z"))).toEqual(at("2026-12-14T08:00:00Z"));
    expect(nextRun(daily, paris, at("2026-12-14T08:00:00Z"))).toEqual(at("2026-12-15T08:00:00Z"));
    expect(nextRun(daily, paris, at("2026-03-28T08:30:00Z"))).toEqual(at("2026-03-29T07:00:00Z"));
  });
  test("every week on its weekday, the local day deciding", () => {
    // Monday 14 December 2026; Friday is weekday 5.
    const friday = { every: "week" as const, weekday: 5, time: "09:00" };
    expect(nextRun(friday, paris, at("2026-12-14T10:00:00Z"))).toEqual(at("2026-12-18T08:00:00Z"));
    expect(nextRun(friday, paris, at("2026-12-18T08:00:00Z"))).toEqual(at("2026-12-25T08:00:00Z"));
    // 23:30 UTC on Thursday is already Friday 00:30 in Paris: Friday 00:15 is next week's.
    const early = { every: "week" as const, weekday: 5, time: "00:15" };
    expect(nextRun(early, paris, at("2026-12-17T23:30:00Z"))).toEqual(at("2026-12-24T23:15:00Z"));
  });
  test("every month on its day, into the next year", () => {
    const monthly = { every: "month" as const, day: 28, time: "18:30" };
    expect(nextRun(monthly, paris, at("2026-12-14T00:00:00Z"))).toEqual(at("2026-12-28T17:30:00Z"));
    expect(nextRun(monthly, paris, at("2026-12-28T17:30:00Z"))).toEqual(at("2027-01-28T17:30:00Z"));
    const first = { every: "month" as const, day: 1, time: "08:00" };
    expect(nextRun(first, paris, at("2026-02-01T07:00:00Z"))).toEqual(at("2026-03-01T07:00:00Z"));
  });
  test("only known zones are taken", () => {
    expect(knownZone(paris)).toBe(true);
    expect(knownZone("UTC")).toBe(true);
    expect(knownZone("Mars/Olympus")).toBe(false);
    expect(knownZone("")).toBe(false);
  });
});
