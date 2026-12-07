import type { SecureContextOptions } from "node:tls";

export function readE6TlsLoopback(input: {
  port: string;
  certPath: string;
  keyPath: string;
}): { port: number; origin: string; https: SecureContextOptions };
