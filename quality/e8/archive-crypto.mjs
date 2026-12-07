import assert from "node:assert/strict";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto";

// shortcut: the bounded archive is encoded in memory, switch to streaming before production use.
export function sealArchive(value, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function unsealArchive(bytes, key) {
  assert.ok(bytes.length > 28);
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
  );
}

// Envelope for a host that must not hold the decryption key: each archive gets a fresh AES key,
// wrapped with the owner's RSA public key (OAEP, SHA-256). Only the owner's private key opens it.
export const envelopeMagic = Buffer.from("CMBK1\n");
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };

export function assertRecipientKey(key) {
  assert.ok(key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails.modulusLength >= 3072);
}

export function sealArchiveFor(value, publicKey) {
  assert.equal(publicKey.type, "public");
  assertRecipientKey(publicKey);
  const key = randomBytes(32);
  const wrapped = publicEncrypt({ key: publicKey, ...oaep }, key);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(wrapped.length);
  return Buffer.concat([envelopeMagic, length, wrapped, sealArchive(value, key)]);
}

export function unsealArchiveWith(bytes, privateKey) {
  assert.equal(privateKey.type, "private");
  assertRecipientKey(privateKey);
  assert.ok(bytes.subarray(0, envelopeMagic.length).equals(envelopeMagic));
  const start = envelopeMagic.length + 2;
  const length = bytes.readUInt16BE(envelopeMagic.length);
  assert.equal(length, privateKey.asymmetricKeyDetails.modulusLength / 8);
  const key = privateDecrypt({ key: privateKey, ...oaep }, bytes.subarray(start, start + length));
  return unsealArchive(bytes.subarray(start + length), key);
}
