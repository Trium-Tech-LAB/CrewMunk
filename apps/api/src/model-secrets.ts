import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * D70 (D68 point 2): provider keys are encrypted at rest with a key the host holds, never in the
 * database. CREWMUNK_MODEL_SECRETS_KEY_FILE names a file holding 32 random bytes as 64 hex digits
 * (`openssl rand -hex 32`). Without it the server keeps no provider key: Settings says so and
 * saving one is refused. A file that is set but unreadable or malformed stops the server, so a
 * typo never silently turns the feature off.
 *
 * Each value is AES-256-GCM with a fresh 96-bit nonce and is bound, through the additional
 * authenticated data, to its row (account id, organisation, provider, address) and purpose:
 * copying a ciphertext into another row, or another column, fails to decrypt. `keyId` (the first
 * 16 hex digits of the key's SHA-256 under a label) tells which host key wrote a row, so a row
 * written under another key reads as unreadable without trying it.
 */
export interface ModelSecrets {
  readonly keyId: string;
  seal(secret: string, binding: SecretBinding): string;
  /** The secret, or undefined when the row was not written with this key or was altered. */
  open(ciphertext: string, keyId: string, binding: SecretBinding): string | undefined;
}
export interface ModelSecretBinding {
  accountId: string;
  organizationId: string;
  provider: string;
  baseUrl: string | null;
}
// P3 lot A: a project's App key (project-apps.ts), sealed with the same host key under its own
// label, so a model key's ciphertext never opens as an App key, nor the reverse.
export interface AppSecretBinding {
  projectId: string;
  app: string;
}
export type SecretBinding = ModelSecretBinding | AppSecretBinding;

const VERSION = "v1";
const KEY_FILE = /^[0-9a-f]{64}$/;
const b64 = (bytes: Buffer) => bytes.toString("base64url");

// JSON, so no field can run into the next one whatever it holds.
const aad = (b: SecretBinding) =>
  Buffer.from(
    JSON.stringify(
      "app" in b
        ? ["crewmunk/project-app-key/v1", b.projectId, b.app]
        : [
            "crewmunk/model-account-secret/v1",
            b.accountId,
            b.organizationId,
            b.provider,
            b.baseUrl,
          ],
    ),
  );

export function modelSecrets(key: Buffer): ModelSecrets {
  if (key.length !== 32) throw new Error("the model secrets key must be 32 bytes");
  const keyId = createHash("sha256")
    .update("crewmunk/model-secrets-key-id/v1\0")
    .update(key)
    .digest("hex")
    .slice(0, 16);
  return Object.freeze({
    keyId,
    seal(secret: string, binding: SecretBinding) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(binding));
      const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
      return [VERSION, b64(iv), b64(cipher.getAuthTag()), b64(body)].join(".");
    },
    open(ciphertext: string, rowKeyId: string, binding: SecretBinding) {
      if (rowKeyId !== keyId) return undefined;
      const [version, iv, tag, body, ...rest] = ciphertext.split(".");
      if (version !== VERSION || !iv || !tag || !body || rest.length) return undefined;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), {
          authTagLength: 16,
        });
        decipher.setAAD(aad(binding));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([
          decipher.update(Buffer.from(body, "base64url")),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        return undefined;
      }
    },
  });
}

/** Undefined when CREWMUNK_MODEL_SECRETS_KEY_FILE is unset or empty; throws when it is unusable. */
export function modelSecretsFromEnvironment(
  env: Record<string, string | undefined>,
): ModelSecrets | undefined {
  const file = env.CREWMUNK_MODEL_SECRETS_KEY_FILE;
  if (file === undefined || file === "") return undefined;
  const unusable =
    "CREWMUNK_MODEL_SECRETS_KEY_FILE must be a readable file holding 64 hex digits (openssl rand -hex 32)";
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (cause) {
    throw new Error(unusable, { cause });
  }
  if (!KEY_FILE.test(text)) throw new Error(unusable);
  return modelSecrets(Buffer.from(text, "hex"));
}
