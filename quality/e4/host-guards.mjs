// Guards shared by the trusted-host launchers that hold the one Go key: Iris in Chat
// (iris-host-launcher.mjs) and the E4 pilot (go-pilot-launcher.mjs). Each refusal is a code made
// of the caller's prefix, never a message that could quote an argument, a path or the key.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

// The one Go key of the one Go account (E4 decision 7): both launchers read this item.
export const KEYCHAIN_SERVICE = "crewmunk-opencode-go";
export const KEYCHAIN_ACCOUNT = "crewmunk-go-key";
// Ends within openPinnedGoResponse's 30 s opening window; the E4 review window counts it too.
export const KEYCHAIN_TIMEOUT_MS = 20000;

/** getKey: one `security` lookup per call, no shell. `security` is for tests. */
export function keychainKey(prefix, security = "/usr/bin/security") {
  return () =>
    new Promise((resolve, reject) =>
      execFile(
        security,
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
        // A key is far below 4 KiB.
        { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 4096 },
        // execFile's error carries stdout and stderr: it is dropped, never forwarded.
        (error, stdout) =>
          error
            ? reject(new Error(`${prefix}_KEY_UNAVAILABLE`))
            : resolve(stdout.replace(/\n$/, "")),
      ),
    );
}

const exists = (file) =>
  lstat(file).then(
    () => true,
    () => false,
  );

// This user's directory, mode 0700, reached without a symbolic link, outside any git checkout,
// and no directory above it that another user could replace: each is root's or this user's, and
// not writable by others unless sticky (/tmp). shortcut: mode bits only, ACLs are not read;
// upgrade if a host directory ever sits under a directory shared through an ACL. shortcut: a
// checkout is a .git entry here or above (not /.git, not GIT_DIR or core.worktree elsewhere).
export async function assertPrivate(prefix, directory, label) {
  const refuse = (why) => {
    throw new Error(`${prefix}_${label}_${why}`);
  };
  const own = await lstat(directory).catch(() => refuse("NOT_PRIVATE"));
  // A link's own directory would escape the walk below, which follows the real path.
  const real = await realpath(directory);
  if (real !== path.resolve(directory)) refuse("SYMLINK");
  const above = [];
  for (let at = real; at !== path.dirname(at); at = path.dirname(at)) {
    if (await exists(path.join(at, ".git"))) refuse("IN_CHECKOUT");
    above.push(await lstat(path.dirname(at)));
  }
  const uid = process.getuid();
  if (
    !own.isDirectory() ||
    (own.mode & 0o777) !== 0o700 ||
    own.uid !== uid ||
    above.some(
      (dir) =>
        (dir.uid !== 0 && dir.uid !== uid) || ((dir.mode & 0o022) !== 0 && !(dir.mode & 0o1000)),
    )
  )
    refuse("NOT_PRIVATE");
}

// SIGHUP: the terminal closed.
export const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// The process that holds the key takes no Node option or variable that could open the inspector
// (SIGUSR1 does, without --disable-sigusr1), load other code or change what TLS trusts. It
// catches mistakes only: code such a flag or variable loads at start has already run.
export function assertPlainRuntime(prefix) {
  if (
    process.execArgv.length !== 1 ||
    process.execArgv[0] !== "--disable-sigusr1" ||
    Object.keys(process.env).some((name) => /^NODE_|^DYLD_|^OPENSSL_CONF$/.test(name))
  )
    throw new Error(`${prefix}_NODE_RUNTIME`);
}

// Only a code is printed: a Node message can quote an argument, such as a key pasted by mistake.
export const refusalCode = (prefix, error) =>
  [error?.message, error?.code].find((text) => /^[A-Z][A-Z0-9_]{1,63}$/.test(text)) ??
  `${prefix}_START_FAILED`;
