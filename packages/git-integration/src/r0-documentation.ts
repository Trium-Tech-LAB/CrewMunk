import { createHash } from "node:crypto";
import { gitBytes, withBareObjectView } from "./git-objects.ts";

const rulesVersion = "crewmunk-forge07-passive-prose-v1";
const maxPaths = 8;
const blobLimit = 16 * 1024;
const treeLimit = 64 * 1024;
const totalLimit = 512 * 1024;
const sha1 = /^[0-9a-f]{40}$/;
const documentPath =
  /^docs\/(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/){0,3}[a-zA-Z0-9][a-zA-Z0-9_-]*\.(?:md|txt)$/;
const controlNames = [
  /agent|claude|copilot|gemini|cursor|instruction|prompt|rule|regle|config|hook/,
  /owner|policy|policies|politiq|mandat|protect|securi|govern|gouvern|control|permission|access/,
  /autoris|authori|credential|secret|approv|approb|reviewer|codeofconduct|contribut|maintainer/,
  /workflow|pipeline|automat|merge|fusion|github|gitlab|jenkins|circleci|cicd|pullrequest|issuetemplate|dependabot|renovate/,
];
const ciSegment = /(?:^|[-_])(?:c[-_]?[id])(?:[-_]|$)/i;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const controlText =
  /\b(?:polic(?:y|ies)|politiques?|mandat(?:es?|s)?|codeowners?|auto[- ]?(?:merge|fusion)|branch protection)\b/i;
const proseLine =
  /^(?:#{1,6} |[-*] )?[\p{L}\p{N}][\p{L}\p{M}\p{N}\p{Zs}\t.,;:!?'"’‘“”«»()%/·‐‑–—-]*$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const treeModes = new Set(["40000", "100644", "100755", "120000", "160000"]);

export function isR0DocumentPath(path: string): boolean {
  if (path === "README.md") return true;
  if (typeof path !== "string" || path.length > 160 || documentPath.exec(path)?.[0] !== path)
    return false;
  return path
    .slice(5, path.lastIndexOf("."))
    .split("/")
    .every((part) => {
      const compact = part.toLowerCase().replace(/[-_]/g, "");
      const words = part.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
      return (
        !controlNames.some((pattern) => pattern.test(compact)) &&
        !ciSegment.test(words) &&
        !deviceName.test(part) &&
        !/^(?:ci|cd)/.test(compact)
      );
    });
}

function reject(): never {
  throw new Error("R0_DOCUMENTATION_INELIGIBLE");
}

function commitTree(bytes: Buffer, requiredParent?: string) {
  const end = bytes.indexOf("\n\n");
  if (end < 0) return reject();
  const headers = bytes.subarray(0, end).toString("latin1").split("\n");
  const tree = /^tree ([0-9a-f]{40})$/.exec(headers[0] ?? "")?.[1];
  if (!tree || headers.filter((line) => line.startsWith("tree ")).length !== 1) return reject();
  if (requiredParent) {
    const parents = headers.filter((line) => line.startsWith("parent "));
    if (parents.length !== 1 || headers[1] !== `parent ${requiredParent}`) return reject();
  }
  return tree;
}

function treeEntries(bytes: Buffer) {
  const entries = new Map<string, { mode: string; id: string }>();
  const normalizedNames = new Set<string>();
  let previous = "";
  for (let start = 0; start < bytes.length; ) {
    const space = bytes.indexOf(32, start);
    const nul = bytes.indexOf(0, space + 1);
    if (space <= start || nul <= space + 1 || nul + 21 > bytes.length) return reject();
    const mode = bytes.subarray(start, space).toString("latin1");
    const rawName = bytes.subarray(space + 1, nul);
    const name = utf8.decode(rawName);
    const id = bytes.subarray(nul + 1, nul + 21).toString("hex");
    const order = rawName.toString("latin1") + (mode === "40000" ? "/" : "");
    const normalized = name
      .normalize("NFKC")
      .toUpperCase()
      .toLowerCase()
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .replace(/[ .]+$/, "");
    if (
      !treeModes.has(mode) ||
      name.includes("/") ||
      !normalized ||
      normalized === ".git" ||
      normalizedNames.has(normalized) ||
      order <= previous ||
      /^0+$/.test(id)
    )
      return reject();
    normalizedNames.add(normalized);
    entries.set(name, { mode, id });
    previous = order;
    start = nul + 21;
  }
  return entries;
}

function passiveDigest(bytes: Buffer) {
  const text = utf8.decode(bytes);
  if (!text.trim() || controlText.test(text.normalize("NFKC"))) return reject();
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    if (line && (!proseLine.test(line) || /^(?:import|export)\b|^[\w-]+[ \t]*:/i.test(line)))
      return reject();
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/** Classify one complete parent-to-child tree change in an integrator-owned bare object store. */
export function classifyR0Documentation(
  gitDir: string,
  baseSha: string,
  headSha: string,
  allowedPaths: readonly string[],
): string | null {
  try {
    if (
      ![baseSha, headSha].every(
        (id) => typeof id === "string" && id.length === 40 && sha1.test(id),
      ) ||
      baseSha === headSha ||
      !Array.isArray(allowedPaths) ||
      allowedPaths.length < 1 ||
      allowedPaths.length > maxPaths
    )
      return null;
    const paths = Array.from(allowedPaths);
    if (
      !paths.every(isR0DocumentPath) ||
      new Set(paths.map((path) => path.toLowerCase())).size !== paths.length
    )
      return null;
    paths.sort();

    const deadline = performance.now() + 5000;
    return withBareObjectView(
      gitDir,
      (view) => {
        let bytesRead = 0;
        let objectCount = 0;
        function read(type: "blob" | "tree" | "commit", id: string) {
          if (++objectCount > 64) return reject();
          const info = gitBytes(
            view,
            ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
            `${id}\n`,
            64,
            deadline,
          );
          const match = /^(blob|tree|commit) ([0-9]+)\n$/.exec(info.toString("latin1"));
          if (!match || match[1] !== type) return reject();
          const size = Number(match[2]);
          bytesRead += size;
          if (
            !Number.isSafeInteger(size) ||
            size > (type === "tree" ? treeLimit : blobLimit) ||
            bytesRead > totalLimit
          )
            return reject();
          const content = gitBytes(
            view,
            ["cat-file", type, id],
            undefined,
            Math.max(1, size),
            deadline,
          );
          const actual = createHash("sha1")
            .update(`${type} ${size}\0`)
            .update(content)
            .digest("hex");
          if (content.length !== size || actual !== id) return reject();
          return content;
        }

        const baseTree = commitTree(read("commit", baseSha));
        const headTree = commitTree(read("commit", headSha), baseSha);
        if (baseTree === headTree) return null;
        const digest = createHash("sha256").update(
          JSON.stringify([rulesVersion, baseSha, headSha, paths]),
        );
        let changes = 0;
        function compareTrees(prefix: string, beforeId: string | undefined, afterId: string) {
          const before = treeEntries(beforeId ? read("tree", beforeId) : Buffer.alloc(0));
          const after = treeEntries(read("tree", afterId));
          const initialCount = changes;
          for (const [name, entry] of after) {
            const old = before.get(name);
            before.delete(name);
            if (old?.id === entry.id && old.mode === entry.mode) continue;
            const path = prefix + name;
            if (old && old.mode !== entry.mode) return reject();
            if (entry.mode === "40000" && paths.some((allowed) => allowed.startsWith(`${path}/`))) {
              compareTrees(`${path}/`, old?.id, entry.id);
            } else {
              if (entry.mode !== "100644" || !paths.includes(path)) return reject();
              const oldDigest = old ? passiveDigest(read("blob", old.id)) : null;
              const newDigest = passiveDigest(read("blob", entry.id));
              digest.update("\n").update(JSON.stringify([path, oldDigest, newDigest]));
              changes++;
            }
          }
          // A removed entry (including a rename) or an empty added tree has no approved prose addition/edit.
          if (before.size || changes === initialCount) return reject();
        }
        compareTrees("", baseTree, headTree);
        return performance.now() < deadline ? digest.digest("hex") : null;
      },
      deadline,
    );
  } catch {
    return null;
  }
}
