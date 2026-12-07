import { X509Certificate } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createSecureContext } from "node:tls";

function readPrivatePem(path) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size < 1 ||
      stat.size > 64 * 1024
    )
      throw new Error();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readE6TlsLoopback({ port, certPath, keyPath }) {
  try {
    if (
      typeof port !== "string" ||
      !/^[1-9][0-9]{3,4}$/.test(port) ||
      Number(port) < 1024 ||
      Number(port) > 65535 ||
      ["3203", "4176"].includes(port)
    )
      throw new Error();
    const cert = readPrivatePem(certPath);
    const key = readPrivatePem(keyPath);
    const certificate = new X509Certificate(cert);
    if (!certificate.checkIP("127.0.0.1")) throw new Error();
    const https = { cert, key, minVersion: "TLSv1.2" };
    createSecureContext(https);
    return { port: Number(port), origin: `https://127.0.0.1:${port}`, https };
  } catch {
    throw new Error("Configuration HTTPS E6 privée invalide.");
  }
}
