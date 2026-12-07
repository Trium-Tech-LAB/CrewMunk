import { describe, expect, test } from "vitest";
import { clientKey, windowLimiter } from "../src/rate-limit.js";

describe("rate-limit keys and windows", () => {
  test("an IPv6 client is keyed on its /64, an IPv4 client on its address", () => {
    expect(clientKey("2001:db8:1:2::1")).toBe(clientKey("2001:DB8:1:2:ffff:ffff:ffff:9"));
    expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("203.0.113.9")).not.toBe(clientKey("203.0.113.10"));
  });

  test("two addresses in one /64 share a bucket", () => {
    const limiter = windowLimiter(60_000);
    expect(limiter.hit(clientKey("2001:db8:5:6::1"), 2, 0)).toBe(0);
    expect(limiter.hit(clientKey("2001:db8:5:6::2"), 2, 0)).toBe(0);
    expect(limiter.hit(clientKey("2001:db8:5:6:a::3"), 2, 1_000)).toBe(59);
    expect(limiter.hit(clientKey("2001:db8:5:7::1"), 2, 1_000)).toBe(0);
  });

  test("past the cap the oldest window is evicted, and the map stays bounded", () => {
    const limiter = windowLimiter(60_000, 3);
    for (const [key, now] of [
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ] as const)
      limiter.hit(key, 1, now);
    // a's window ends and restarts: it moves behind b and c.
    limiter.hit("a", 1, 60_000);
    expect([...limiter.hits.keys()]).toEqual(["b", "c", "a"]);
    limiter.hit("d", 1, 60_001);
    expect([...limiter.hits.keys()]).toEqual(["c", "a", "d"]);
    for (let index = 0; index < 1_000; index++) limiter.hit(`k${index}`, 1, 60_002);
    expect(limiter.hits.size).toBe(3);
    expect([...limiter.hits.keys()]).toEqual(["k997", "k998", "k999"]);
  });
});
