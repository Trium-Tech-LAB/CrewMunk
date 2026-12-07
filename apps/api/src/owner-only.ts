import { win32 } from "node:path";

/**
 * The solo storage path's privacy check. On POSIX: the process owns the file and its mode bits
 * are exactly `mode`. On Windows Node reports uid 0 and synthetic modes, which prove nothing.
 * shortcut: the ACL is not read (no dependency), so only a path under the user's %LOCALAPPDATA%
 * passes; replace with an ACL check when the desktop build (lot 3) can read one.
 */
export function ownerOnlyOrUnderLocalAppData(
  path: string,
  info: { uid: number; mode: number },
  mode: number,
  mask = 0o777,
) {
  if (process.platform !== "win32")
    return info.uid === process.getuid?.() && (info.mode & mask) === mode;
  const root = process.env.LOCALAPPDATA;
  if (!root || !win32.isAbsolute(root)) return false;
  const inside = win32.relative(win32.resolve(root), win32.resolve(path));
  return inside !== "" && !inside.startsWith("..") && !win32.isAbsolute(inside);
}
