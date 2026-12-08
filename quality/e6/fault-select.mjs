// Which fault controls one bench run takes (CI-3): all of them, one by id, or one shard of a
// GitHub matrix. Off macOS, the controls whose command drives Apple `container` itself are left
// out and listed, never counted as detected: the Mac's Speed 2 still runs every control.

/** Commands that need Apple `container` (the E8 OCI labs): Speed 2 on the Mac only. */
const MAC_ONLY = ["quality/e8/restore-local.mjs"];
export const macOnly = (control) => control.command.some((part) => MAC_ONLY.includes(part));

/** Parses `k/n` (1 <= k <= n <= 256), or throws. */
export function parseShard(text) {
  const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/.exec(text ?? "");
  const [k, n] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (!match || k > n || n > 256)
    throw new Error(`--shard takes k/n with 1 <= k <= n <= 256: ${text}`);
  return { k, n };
}

/**
 * The controls for `args` (process.argv from index 2): [] for all, [id] for one, or
 * ["--shard", "k/n"] for every n-th control from the k-th, so the long E3 controls spread over
 * the shards. `platform` other than darwin leaves the Mac-only controls out (`skipped`).
 */
export function selectControls(controls, args, platform = process.platform) {
  let chosen;
  if (args[0] === "--shard") {
    if (args.length !== 2) throw new Error("Usage: --shard k/n");
    const { k, n } = parseShard(args[1]);
    chosen = controls.filter((_, index) => index % n === k - 1);
  } else {
    if (args.length > 1) throw new Error(`Unknown arguments: ${args.join(" ")}`);
    chosen = controls.filter((control) => !args[0] || control.id === args[0]);
    // An unknown id must not report success.
    if (!chosen.length) throw new Error(`Unknown fault control: ${args[0] ?? "(none)"}`);
  }
  if (platform === "darwin") return { selected: chosen, skipped: [] };
  return {
    selected: chosen.filter((control) => !macOnly(control)),
    skipped: chosen.filter(macOnly).map((control) => control.id),
  };
}

/** The checkout copy for one control: an APFS clone on macOS, a reflink or plain copy elsewhere. */
export const cloneArgs = (root, clone, platform = process.platform) =>
  platform === "darwin"
    ? ["-cR", `${root}/.`, clone]
    : ["-a", "--reflink=auto", `${root}/.`, clone];
