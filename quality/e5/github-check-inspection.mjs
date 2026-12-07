import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { readGithub, validRepositoryName } from "./github-branch-inspection.mjs";

const pageSize = 100;
const fullSha = /^[a-f0-9]{40}$/;
const controlCharacter = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const positiveId = (id) => Number.isSafeInteger(id) && id > 0;

function validRunUrl(value, id, repository, repoId) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (
    url?.origin !== "https://api.github.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return false;
  const path = url.pathname.toLowerCase();
  return (
    path === `/repos/${repository.toLowerCase()}/check-runs/${id}` ||
    path === `/repositories/${repoId}/check-runs/${id}`
  );
}

export function inspectGithubChecks({ repository, sha, requiredChecks = [] }, run = spawnSync) {
  if (
    !validRepositoryName(repository) ||
    typeof sha !== "string" ||
    !fullSha.test(sha) ||
    !Array.isArray(requiredChecks) ||
    requiredChecks.length > 20 ||
    requiredChecks.some(
      (check) =>
        !positiveId(check?.appId) ||
        typeof check.context !== "string" ||
        !check.context.trim() ||
        check.context.length > 255 ||
        controlCharacter.test(check.context),
    ) ||
    new Set(requiredChecks.map(({ context }) => context)).size !== requiredChecks.length
  )
    throw new TypeError("Dépôt, SHA complet et identités de checks valides requis.");

  const report = {
    format: "crewmunk-e5-github-checks/v1",
    checkedAt: new Date().toISOString(),
    target: { repository, sha },
    requiredCount: requiredChecks.length,
  };
  const unknown = (httpStatus, reason) => ({
    ...report,
    status: "INDETERMINATE",
    httpStatus,
    reason,
  });
  const target = readGithub(run, `repos/${repository}`);
  if (target.error) return unknown(target.httpStatus, target.error);
  const repoId = target.body?.id;
  if (
    !positiveId(repoId) ||
    typeof target.body.full_name !== "string" ||
    target.body.full_name.toLowerCase() !== repository.toLowerCase()
  )
    return unknown(target.httpStatus, "unexpected_repository");

  const { httpStatus, error, body, link } = readGithub(
    run,
    `repositories/${repoId}/commits/${sha}/check-runs?filter=all&per_page=${pageSize}`,
  );
  if (error) return unknown(httpStatus, error);
  const runs = body?.check_runs;
  if (!Array.isArray(runs) || !Number.isSafeInteger(body.total_count) || body.total_count < 0)
    return unknown(httpStatus, "invalid_check_page");
  if (link || body.total_count >= pageSize) return unknown(httpStatus, "check_page_limit");
  if (
    runs.length !== body.total_count ||
    runs.some(
      (entry) =>
        !positiveId(entry?.id) ||
        !validRunUrl(entry.url, entry.id, repository, repoId) ||
        entry.head_sha !== sha ||
        typeof entry.name !== "string" ||
        typeof entry.status !== "string" ||
        (entry.conclusion !== null && typeof entry.conclusion !== "string") ||
        (entry.app !== null && !positiveId(entry.app?.id)),
    ) ||
    new Set(runs.map(({ id }) => id)).size !== runs.length
  )
    return unknown(httpStatus, "invalid_check_page");

  const counts = { matched: 0, missingOrWrongApp: 0, ambiguous: 0, incompleteOrUnsuccessful: 0 };
  for (const { context, appId } of requiredChecks) {
    const matching = runs.filter((entry) => entry.name === context && entry.app?.id === appId);
    if (matching.length === 0) counts.missingOrWrongApp++;
    else if (matching.length > 1) counts.ambiguous++;
    else if (matching[0].status === "completed" && matching[0].conclusion === "success")
      counts.matched++;
    else counts.incompleteOrUnsuccessful++;
  }
  let status = "OBSERVED";
  if (requiredChecks.length > 0)
    status = counts.matched === requiredChecks.length ? "CHECKS_MATCHED" : "CHECKS_UNSATISFIED";
  return { ...report, status, httpStatus, observedCount: runs.length, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [repository, sha, ...checks] = process.argv.slice(2);
    const requiredChecks = checks.map((input) => {
      const check = /^([1-9]\d*):(.+)$/u.exec(input);
      if (!check) throw new TypeError();
      return { appId: Number(check[1]), context: check[2] };
    });
    const report = inspectGithubChecks({ repository, sha, requiredChecks });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = ["OBSERVED", "CHECKS_MATCHED"].includes(report.status) ? 0 : 1;
  } catch {
    console.error(
      "Usage : node quality/e5/github-check-inspection.mjs OWNER/REPO SHA_COMPLET [APP_ID:CONTEXTE ...]",
    );
    process.exitCode = 1;
  }
}
