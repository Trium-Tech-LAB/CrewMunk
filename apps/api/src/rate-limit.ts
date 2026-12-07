import { isIP } from "node:net";

/** The rate-limit key of a valid client address: IPv4 as is, IPv6 on its /64 (better-auth's default). */
export function clientKey(ip: string) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return mapped;
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const groups = (part = "") => (part ? part.split(":") : []);
  const left = groups(head);
  // A dotted IPv4 tail fills two groups; it never reaches the first four.
  const right = groups(tail).flatMap((group) => (group.includes(".") ? ["0", "0"] : [group]));
  const full = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${full
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

/**
 * Fixed-window counters. Every window has the same length and is (re)inserted when it starts, so
 * the Map's first entry always ends first: past `cap` it is evicted, O(1) per hit.
 */
export function windowLimiter(windowMs: number, cap = 10_000) {
  const hits = new Map<string, { count: number; until: number }>();
  return {
    hits,
    /** Seconds until `key` may try again once over `max` hits in its window, else 0. */
    hit(key: string, max: number, now = Date.now()) {
      const entry = hits.get(key);
      if (entry && entry.until > now)
        return ++entry.count > max ? Math.ceil((entry.until - now) / 1000) : 0;
      hits.delete(key);
      hits.set(key, { count: 1, until: now + windowMs });
      if (hits.size > cap) hits.delete(hits.keys().next().value as string);
      return 0;
    },
  };
}
