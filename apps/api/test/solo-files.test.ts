// D11 lot 3 review: the Windows lock name and the web build read, independent of the Node version.
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Node 26 follows symbolic links in a recursive readdir: entries under a linked directory come
// back as plain files with the link's path as their parent. This mock answers that way on Node 24.
const follow = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  async function followed(root: string): Promise<Dirent[]> {
    const entries: Dirent[] = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      const info = await fs.stat(path);
      if (info.isDirectory()) entries.push(entry, ...(await followed(path)));
      else
        entries.push(
          Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, {
            parentPath: root,
            isFile: () => true,
            isSymbolicLink: () => false,
          }),
        );
    }
    return entries;
  }
  return {
    ...fs,
    readdir: ((path: string, options?: { recursive?: boolean; withFileTypes?: boolean }) =>
      follow.on && options?.recursive && options.withFileTypes
        ? followed(path)
        : fs.readdir(path, options as never)) as typeof fs.readdir,
  };
});
const { readWebBuild } = await import("../src/solo.js");
const { lockName } = await import("../src/solo-runtime.js");

afterEach(() => {
  follow.on = false;
});

describe("solo web build", () => {
  // Windows: a file symlink needs Developer Mode or elevation, which the test runner may lack.
  it.skipIf(process.platform === "win32")(
    "serves no file reached through a symbolic link, even when readdir follows links",
    async () => {
      const parent = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-web26-")));
      const root = join(parent, "dist");
      await mkdir(join(root, "assets"), { recursive: true });
      await writeFile(join(root, "index.html"), "<!doctype html>");
      await writeFile(join(root, "assets", "app.js"), "app");
      await writeFile(join(parent, "outside.js"), "outside");
      await symlink(join(parent, "outside.js"), join(root, "assets", "link.js"));
      await mkdir(join(parent, "elsewhere"));
      await writeFile(join(parent, "elsewhere", "secret.js"), "elsewhere");
      await symlink(join(parent, "elsewhere"), join(root, "linked"), "dir");
      // A link back inside the root would serve the same file under a second name.
      await symlink(join(root, "assets"), join(root, "again"), "dir");
      for (const on of [false, true]) {
        follow.on = on;
        const web = await readWebBuild(root);
        expect([...web.keys()].sort(), `follow=${on}`).toEqual([
          "/",
          "/assets/app.js",
          "/index.html",
        ]);
      }
    },
  );
});

describe("solo data dir lock on Windows", () => {
  it("names its pipe after a random value kept in the private data dir, not after the path", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const [one, two] = [
        await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-pipe-"))),
        await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-pipe-"))),
      ];
      const name = await lockName(one);
      expect(name).toMatch(/^\\\\\.\\pipe\\crewmunk-solo-[0-9a-f]{64}$/);
      const guessed = createHash("sha256").update(one.toLowerCase()).digest("hex");
      expect(name).not.toContain(guessed.slice(0, 32));
      // Stable for the same data dir, different for another, kept owner-only.
      expect(await lockName(one)).toBe(name);
      expect(await lockName(two)).not.toBe(name);
      const kept = join(one, "solo.lock.id");
      expect(name.endsWith((await readFile(kept, "utf8")).trim())).toBe(true);
      // Windows reports no mode bits; elsewhere the id file is owner-only.
      if (platform?.value !== "win32") expect((await stat(kept)).mode & 0o777).toBe(0o600);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("solo stop on stdin end", () => {
  it("recognises the desktop's stdin pipe by its mode bits, as Windows reports them", async () => {
    const { stdinIsPipe } = await import("../src/solo-runtime.js");
    const notSocket = () => false;
    // Windows: a pipe's mode is 0o010000 although isFIFO() is false there.
    expect(stdinIsPipe({ mode: 0o010000, isSocket: notSocket })).toBe(true);
    expect(stdinIsPipe({ mode: 0o140777, isSocket: () => true })).toBe(true);
    // A terminal or NUL (character device) and a regular file are left alone.
    expect(stdinIsPipe({ mode: 0o020666, isSocket: notSocket })).toBe(false);
    expect(stdinIsPipe({ mode: 0o100644, isSocket: notSocket })).toBe(false);
  });
});

describe("solo pg_ctl start", () => {
  it("rejects with pg_ctl's exit status, which the refusal line reports", async () => {
    const { pgCtlStart } = await import("../src/solo-runtime.js");
    await expect(pgCtlStart(process.execPath, ["-e", "process.exit(3)"])).rejects.toMatchObject({
      code: 3,
    });
    await expect(pgCtlStart(process.execPath, ["-e", ""])).resolves.toBeUndefined();
  });

  it("carries the signal that stopped pg_ctl as its code, which the refusal line reports", async () => {
    const { pgCtlStart } = await import("../src/solo-runtime.js");
    await expect(
      pgCtlStart(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"]),
    ).rejects.toMatchObject({ code: "SIGKILL", message: "pg_ctl start exited with SIGKILL." });
  });
});

describe("solo PostgreSQL port retry", () => {
  it("recognises a taken port in the log on POSIX and on Windows", async () => {
    const { PortInUse, startFailure } = await import("../src/solo-runtime.js");
    const dir = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-solo-log-")));
    const log = join(dir, "postgres.log");
    const earlier = "LOG:  an earlier start\n";
    for (const line of [
      'LOG:  could not bind IPv4 address "127.0.0.1": Address already in use',
      // PostgreSQL 18.7 on Windows (EDB), as observed: WSAEADDRINUSE has no text there.
      'LOG:  could not bind IPv4 address "127.0.0.1": unrecognized winsock error 10048',
    ]) {
      await writeFile(log, `${earlier}${line}\n`);
      expect(await startFailure(log, Buffer.byteLength(earlier)), line).toBeInstanceOf(PortInUse);
      // Only what this start wrote counts.
      expect(await startFailure(log, Buffer.byteLength(`${earlier}${line}\n`))).toBeUndefined();
    }
    await writeFile(log, 'LOG:  could not bind IPv4 address "127.0.0.1": Permission denied\n');
    expect(await startFailure(log, 0)).toBeUndefined();
  });
});
