import { homedir } from "node:os";
import { redactText } from "../e2/run.mjs";

// redactText (shared with the E2 runner, left as it is) hides header lines and lower-case
// postgres URLs; a receipt tail also needs what it misses. Everything is case-insensitive.
const hidden = [
  [/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[REDACTED]"],
  [/\bbearer\s+[\w.~+/=-]+/gi, "Bearer [REDACTED]"],
  // api_key / token / password ... as `key: v`, `key=v`, `"key": "v"`, `?token=v`, `PGPASSWORD=v`.
  [
    /(api[_-]?key|token|secret|password|passwd|pgpassword|authorization)(\s*["']?\s*[:=]\s*["']?)\S+/gi,
    "$1$2[REDACTED]",
  ],
  [/\b(?:gh[pousr]_|github_pat_)\w{8,}/gi, "[REDACTED]"],
  [/\b(?:sk|glpat)-[\w-]{8,}/gi, "[REDACTED]"],
];

/**
 * The last lines a control printed itself, for a run that failed with no line the failure filter
 * knows: the spawn error, the last 40 lines of stdout, then the last 20 of stderr, so a long
 * stdout cannot push the crash message out. The process logs the control points to are not read.
 * The receipt is committed: secrets are redacted and the home directory reads as `~`.
 */
export function failureTail(run, home = homedir()) {
  const clean = (text) => {
    let safe = redactText(text, []);
    for (const [pattern, replacement] of hidden) safe = safe.replace(pattern, replacement);
    return home.length > 1 ? safe.split(home).join("~") : safe;
  };
  const last = (text, count) =>
    clean(text ?? "")
      .split("\n")
      .filter((line) => line.trim())
      .slice(-count);
  return [run.error && clean(run.error.message), ...last(run.stdout, 40), ...last(run.stderr, 20)]
    .filter(Boolean)
    .map((line) => line.slice(0, 500));
}
