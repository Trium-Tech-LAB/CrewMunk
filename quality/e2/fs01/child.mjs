import { createHash } from "node:crypto";
import { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
const [artifactUrl, probeUrl, root, id, mode] = process.argv.slice(2);
const { FileArtifactStore } = await import(artifactUrl);
const { openedHandles } = await import(probeUrl);
let signalObserved = false;
process.on("SIGXFSZ", () => {
  signalObserved = true;
});
class CleanupFailureStore extends FileArtifactStore {
  async removeOwned() {
    throw new Error("Controlled internal cleanup failure");
  }
}
const store =
  mode === "cleanup-failure" ? new CleanupFailureStore(root) : new FileArtifactStore(root);
await store.init();
const file = join(root, "blobs", id);
const original = Buffer.from("Preexisting public bytes");
let caught = false;
let errorCode = null;
let generic = false;
let incomplete = false;
let preserved = true;
if (mode === "existing") await store.put(id, original);
if (mode === "symlink") {
  await writeFile(join(root, "external-public"), original, { mode: 0o600, flag: "wx" });
  await symlink(join(root, "external-public"), file);
}
try {
  await store.put(id, Buffer.alloc(8192, 0x50));
} catch (error) {
  caught = true;
  errorCode = error.code ?? null;
  generic = error.message === "Écriture de pièce E2 impossible.";
  incomplete = error.message === "Écriture de pièce E2 impossible ; nettoyage incomplet.";
}
await new Promise((resolve) => setImmediate(resolve)); // One signal-delivery turn, no polling/sleep.
let exists = false;
let size = 0;
let modeBits = null;
try {
  const info = await lstat(file);
  exists = true;
  size = info.size;
  modeBits = info.mode & 0o777;
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (mode === "existing") preserved = (await readFile(file)).equals(original);
if (mode === "symlink")
  preserved =
    (await lstat(file)).isSymbolicLink() &&
    (await readFile(join(root, "external-public"))).equals(original);
const handlesClosed = openedHandles.every((handle) => handle.fd === -1);
const rootPrivate = ((await lstat(root)).mode & 0o777) === 0o700;
const blobsPrivate = ((await lstat(join(root, "blobs"))).mode & 0o777) === 0o700;
let pass;
if (mode === "baseline") {
  const bytes = await store.readVerified(
    id,
    createHash("sha256").update(Buffer.alloc(8192, 0x50)).digest("hex"),
    8192,
  );
  pass = !caught && exists && size === 8192 && modeBits === 0o600 && bytes.length === 8192;
} else if (mode === "existing" || mode === "symlink") pass = caught && preserved;
else if (mode === "fault") pass = caught && !exists && generic;
else pass = caught && exists && size > 0 && size < 8192 && incomplete;
pass = pass && handlesClosed && rootPrivate && blobsPrivate;
console.log(
  JSON.stringify({
    mode,
    caught,
    errorCode,
    signalObserved,
    exists,
    size,
    modeBits,
    generic,
    incomplete,
    preserved,
    handlesClosed,
    rootPrivate,
    blobsPrivate,
    pass,
    nativeCallsReal: true,
    cleanupFailureInjectionOnly: mode === "cleanup-failure",
  }),
);
process.exitCode = pass ? 0 : 1;
