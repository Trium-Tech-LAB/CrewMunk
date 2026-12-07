import { createHmac } from "node:crypto";

// RFC 6238 (SHA-1, 6 digits, 30 s) from an otpauth:// URI, so recipes act as an authenticator app.
export function totp(uri, step = 0) {
  const secret = new URL(uri).searchParams.get("secret") ?? "";
  let bits = "";
  for (const char of secret.toUpperCase())
    bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// A code no verifier window (previous, current, next step) accepts.
export function wrongTotp(uri) {
  const accepted = new Set([-1, 0, 1].map((step) => totp(uri, step)));
  for (let step = 10; ; step++) if (!accepted.has(totp(uri, step))) return totp(uri, step);
}
